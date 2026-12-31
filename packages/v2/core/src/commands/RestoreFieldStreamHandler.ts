import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  FieldSnapshotLinkOrders,
  snapshotLinkValue,
} from '../application/services/FieldSnapshotLinkOrders';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { areRecordFieldValuesEqual } from '../application/services/RecordFieldValueEquality';
import {
  createStoredLinkFilter,
  type StoredLinkFilter,
} from '../application/services/storedLinkValues';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
  type UndoRedoStackEntryInput,
} from '../application/services/UndoRedoStackService';
import { domainError, isDomainError, type DomainError } from '../domain/shared/DomainError';
import { OffsetPagination } from '../domain/shared/pagination/OffsetPagination';
import { PageLimit } from '../domain/shared/pagination/PageLimit';
import { PageOffset } from '../domain/shared/pagination/PageOffset';
import { FieldCreated } from '../domain/table/events/FieldCreated';
import type { Field } from '../domain/table/fields/Field';
import { FieldId } from '../domain/table/fields/FieldId';
import { isForeignTableRelatedField } from '../domain/table/fields/ForeignTableRelatedField';
import { ConditionalLookupField } from '../domain/table/fields/types/ConditionalLookupField';
import { ConditionalRollupField } from '../domain/table/fields/types/ConditionalRollupField';
import { FieldCondition } from '../domain/table/fields/types/FieldCondition';
import { FieldNotNull } from '../domain/table/fields/types/FieldNotNull';
import { FieldUnique } from '../domain/table/fields/types/FieldUnique';
import { FormulaField } from '../domain/table/fields/types/FormulaField';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { LookupField } from '../domain/table/fields/types/LookupField';
import { RollupField } from '../domain/table/fields/types/RollupField';
import { LinkForeignTableReferenceVisitor } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import type { UpdateRecordItem } from '../domain/table/methods/records';
import { RecordId } from '../domain/table/records/RecordId';
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import { RecordByIdsSpec } from '../domain/table/records/specs/RecordByIdsSpec';
import { TableRecordCellValue } from '../domain/table/records/TableRecordFields';
import { TableUpdateFieldConstraintsSpec } from '../domain/table/specs/TableUpdateFieldConstraintsSpec';
import { TableUpdateFieldHasErrorSpec } from '../domain/table/specs/TableUpdateFieldHasErrorSpec';
import { Table as TableAggregate } from '../domain/table/Table';
import type { Table } from '../domain/table/Table';
import type { ICommandBus } from '../ports/CommandBus';
import type { IDomainWriteTransaction } from '../ports/DomainWriteTransaction';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import * as FieldTrashRepositoryPort from '../ports/FieldTrashRepository';
import { AsyncIterableQueue } from '../ports/memory/AsyncIterableQueue';
import * as TableRecordQueryRepositoryPort from '../ports/TableRecordQueryRepository';
import * as TableRecordRepositoryPort from '../ports/TableRecordRepository';
import * as TableRepositoryPort from '../ports/TableRepository';
import {
  NoopTableSchemaCoordination,
  withTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import type { ITableFieldInput } from '../schemas/field';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { CreateFieldsCommand } from './CreateFieldsCommand';
import type { CreateFieldsResult } from './CreateFieldsHandler';
import { isComputedFieldType } from './FieldValidation';
import { selfLinkRestores } from './restoreFieldOrder';
import {
  extractDeferredFieldConstraints,
  extractRestoreFieldColumnMeta,
  extractRestoreFieldReferences,
  toRestoreFieldCreateInput,
  type DeferredFieldConstraint,
} from './RestoreFieldSnapshotInput';
import { RestoreFieldStreamCommand } from './RestoreFieldStreamCommand';
import { UpdateRecordsCommand } from './UpdateRecordsCommand';
import type { UpdateRecordsResult } from './UpdateRecordsHandler';

export interface RestoreFieldStreamProgressEvent {
  id: 'progress';
  phase: 'preparing' | 'restoring';
  batchIndex: number;
  totalCount: number;
  processedCount: number;
  updatedCount: number;
}

export interface RestoreFieldStreamDoneEvent {
  id: 'done';
  totalCount: number;
  updatedCount: number;
}

export interface RestoreFieldStreamErrorEvent {
  id: 'error';
  phase: 'preparing' | 'restoring' | 'finalizing';
  batchIndex: number;
  totalCount: number;
  processedCount: number;
  updatedCount: number;
  message: string;
  code?: string;
}

export type RestoreFieldStreamEvent =
  | RestoreFieldStreamProgressEvent
  | RestoreFieldStreamDoneEvent
  | RestoreFieldStreamErrorEvent;

export type RestoreFieldStreamResult = AsyncIterable<RestoreFieldStreamEvent>;

const MAX_RESTORE_FIELD_STREAM_BUFFERED_EVENTS = 64;
const EXISTING_RECORD_QUERY_CHUNK_SIZE = 5000;

/** What is written into the fields that come back, never more than a page of it in memory. */
type RestoreValues = FieldTrashRepositoryPort.FieldTrashRecordPages & {
  readonly recordCount: number;
  /** The fields any of the records has a value of. */
  readonly fieldIds: ReadonlySet<string>;
};

/** What a field with constraints gets: how many values, and for a unique one the different ones. */
type ConstrainedValues = {
  readonly constraint: DeferredFieldConstraint;
  valueCount: number;
  readonly uniqueKeys: Set<string>;
};

type RestorePlan = {
  readonly table: Table;
  readonly trash: FieldTrashRepositoryPort.FieldTrashSnapshot;
  readonly fields: ReadonlyArray<unknown>;
  readonly fieldInputs: ReadonlyArray<ITableFieldInput>;
  readonly resumeRecords: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>;
  readonly values: RestoreValues;
  readonly totalCount: number;
};

type RestoreRecordValuesFailure = {
  readonly error: DomainError;
  readonly batchIndex: number;
  readonly processedCount: number;
  readonly updatedCount: number;
};

type RestoredFieldsOutcome = {
  readonly table: Table;
  readonly createdFields: ReadonlyArray<FieldCreated>;
  readonly restoredFieldIds: ReadonlyArray<string>;
  readonly deferredConstraints: ReadonlyArray<DeferredFieldConstraint>;
  readonly snapshotReferenceFieldIds: ReadonlyArray<string>;
  /** Of the created fields, to record once the restore cannot be taken back any more. */
  readonly undoEntry?: UndoRedoStackEntryInput;
};

const restoredFieldId = (field: unknown): string | undefined =>
  field && typeof field === 'object' && 'id' in field ? String(field.id) : undefined;

const normalizeRestoredCell = (value: unknown, fieldType: string | undefined): unknown => {
  if (value == null) return value;
  if (fieldType === 'link') return snapshotLinkValue(value);
  if (fieldType === 'date') {
    const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
    return Number.isNaN(time) ? value : time;
  }
  if (fieldType === 'user') {
    if (Array.isArray(value)) {
      return value.map((entry) =>
        entry && typeof entry === 'object' && 'id' in entry ? entry.id : entry
      );
    }
    if (typeof value === 'object' && 'id' in value) return value.id;
  }
  return value;
};

@injectable()
export class RestoreFieldStreamApplicationService {
  constructor(
    @inject(v2CoreTokens.tableQueryService)
    private readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.commandBus)
    private readonly commandBus: ICommandBus,
    @inject(v2CoreTokens.fieldTrashRepository)
    private readonly fieldTrashRepository: FieldTrashRepositoryPort.IFieldTrashRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: TableRecordQueryRepositoryPort.ITableRecordQueryRepository,
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: ForeignTableLoaderService,
    @inject(v2CoreTokens.domainWriteTransaction)
    private readonly domainWriteTransaction: Pick<IDomainWriteTransaction, 'withBatchTransaction'>,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: Pick<UndoRedoStackService, 'appendEntry'>,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination()
  ) {}

  createStream(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand
  ): RestoreFieldStreamResult {
    const queue = new AsyncIterableQueue<RestoreFieldStreamEvent>({
      maxBufferedItems: MAX_RESTORE_FIELD_STREAM_BUFFERED_EVENTS,
    });
    void this.runRestoreFieldStream(context, command, queue);
    return queue;
  }

  private async runRestoreFieldStream(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand,
    queue: AsyncIterableQueue<RestoreFieldStreamEvent>
  ): Promise<void> {
    queue.push(this.createProgressEvent('preparing', 0, 0, 0, -1));

    try {
      // One exclusive table lease spans validation, the field and value writes,
      // and the generation-scoped consume. Redo (DeleteFields) and undo replay
      // (ApplyFieldSnapshot) take the same lease, so a row replacement cannot
      // land between the checks and the writes. Acquisition failure performs
      // no write.
      const coordinated = await withTableSchemaCoordination(
        context,
        this.tableSchemaCoordination,
        [command.tableId.toString()],
        'exclusive',
        async (coordinatedContext) => {
          await this.restoreUnderLease(coordinatedContext, command, queue);
          return ok(undefined);
        }
      );
      if (coordinated.isErr()) {
        queue.push(this.createErrorEvent(coordinated.error, 'preparing', -1, 0, 0, 0));
      }
    } catch (error) {
      const domainErr = isDomainError(error)
        ? error
        : domainError.fromUnknown(error, { code: 'restore_field_stream.failed' });
      queue.push(this.createErrorEvent(domainErr, 'restoring', -1, 0, 0, 0));
    } finally {
      queue.close();
    }
  }

  private async restoreUnderLease(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand,
    queue: AsyncIterableQueue<RestoreFieldStreamEvent>
  ): Promise<void> {
    const restorePlanResult = await this.prepareRestorePlan(context, command);
    if (restorePlanResult.isErr()) {
      queue.push(this.createErrorEvent(restorePlanResult.error, 'preparing', -1, 0, 0, 0));
      return;
    }

    try {
      await this.restorePlanned(context, command, restorePlanResult.value, queue);
    } finally {
      await restorePlanResult.value.values.dispose();
    }
  }

  private async restorePlanned(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand,
    plan: RestorePlan,
    queue: AsyncIterableQueue<RestoreFieldStreamEvent>
  ): Promise<void> {
    queue.push(this.createProgressEvent('preparing', plan.totalCount, 0, 0, -1));

    // A redo can recreate this trash row under the same id while the stream waits;
    // write only from the payload this stream read.
    const currentTrashResult = await this.fieldTrashRepository.getFieldTrashSnapshotText(
      context,
      command.tableId.toString(),
      command.trashId
    );
    if (currentTrashResult.isErr()) {
      queue.push(
        this.createErrorEvent(currentTrashResult.error, 'preparing', -1, plan.totalCount, 0, 0)
      );
      return;
    }
    if (currentTrashResult.value !== plan.trash.snapshot) {
      queue.push(
        this.createErrorEvent(
          domainError.conflict({
            message: 'The field trash entry changed while restoring',
            code: 'conflict.restore_field_stream.trash_snapshot_changed',
          }),
          'preparing',
          -1,
          plan.totalCount,
          0,
          0
        )
      );
      return;
    }

    const constraintPrecheckResult = await this.preValidateFieldConstraints(
      context,
      plan.table,
      plan.fields,
      plan.values
    );
    if (constraintPrecheckResult.isErr()) {
      queue.push(
        this.createErrorEvent(
          constraintPrecheckResult.error,
          'preparing',
          -1,
          plan.totalCount,
          0,
          0
        )
      );
      return;
    }

    const restoredOutcomeResult = await this.restoreFields(
      context,
      plan.table,
      plan.fields,
      plan.fieldInputs,
      plan.values.recordCount > 0
    );
    if (restoredOutcomeResult.isErr()) {
      queue.push(
        this.createErrorEvent(restoredOutcomeResult.error, 'preparing', -1, plan.totalCount, 0, 0)
      );
      return;
    }

    const restoredOutcome = restoredOutcomeResult.value;
    const restoreResult = await this.restoreRecordValues(
      context,
      command,
      restoredOutcome.table,
      plan.values,
      queue
    );
    if (restoreResult.isErr()) {
      const rollback = await this.rollbackRestoredFields(context, restoredOutcome.createdFields);
      queue.push(
        this.createErrorEvent(
          rollback.isErr() ? rollback.error : restoreResult.error.error,
          'restoring',
          restoreResult.error.batchIndex,
          plan.totalCount,
          restoreResult.error.processedCount,
          restoreResult.error.updatedCount
        )
      );
      return;
    }

    let latestTable = restoredOutcome.table;
    if (restoredOutcome.deferredConstraints.length > 0) {
      const constraintsResult = await this.applyDeferredConstraints(
        context,
        command,
        restoredOutcome.deferredConstraints
      );
      if (constraintsResult.isErr()) {
        const rollback = await this.rollbackRestoredFields(context, restoredOutcome.createdFields);
        queue.push(
          this.createErrorEvent(
            rollback.isErr() ? rollback.error : constraintsResult.error,
            'finalizing',
            -1,
            plan.totalCount,
            restoreResult.value.updatedCount,
            restoreResult.value.updatedCount
          )
        );
        return;
      }
      latestTable = constraintsResult.value;
    }

    const referenceRestoreResult = await this.restoreDependentReferences(
      context,
      latestTable,
      restoredOutcome.restoredFieldIds,
      restoredOutcome.snapshotReferenceFieldIds
    );
    if (referenceRestoreResult.isErr()) {
      const rollback = await this.rollbackRestoredFields(context, restoredOutcome.createdFields);
      queue.push(
        this.createErrorEvent(
          rollback.isErr() ? rollback.error : referenceRestoreResult.error,
          'finalizing',
          -1,
          plan.totalCount,
          restoreResult.value.updatedCount,
          restoreResult.value.updatedCount
        )
      );
      return;
    }

    const identity = {
      tableId: plan.trash.tableId,
      trashId: plan.trash.trashId,
      generation: plan.trash.generation,
    };
    const filledFieldIds = [
      ...plan.fields.flatMap((field) => restoredFieldId(field) ?? []),
      ...(plan.trash.resumeFields?.keys() ?? []),
    ];
    const deleteResult = plan.resumeRecords.length
      ? await this.domainWriteTransaction.withBatchTransaction(
          context,
          async (tx) => {
            // Complete old cells through the ordinary authorized write path. Commit all
            // resumed batches with the consume so a failed retry leaves no partial progress.
            const locked = await this.prepareResumeRecords(tx, plan.table, plan.trash, true);
            if (locked.isErr()) return err(locked.error);
            for (let i = 0; i < locked.value.length; i += command.batchSize) {
              const batch = locked.value.slice(i, i + command.batchSize);
              const update = UpdateRecordsCommand.create({
                tableId: identity.tableId,
                records: batch,
                fieldKeyType: 'id',
              });
              if (update.isErr()) return err(update.error);
              const result = await this.commandBus.execute<
                UpdateRecordsCommand,
                UpdateRecordsResult
              >(tx, update.value);
              if (result.isErr()) return err(result.error);
              if (result.value.updatedCount !== batch.length) {
                return err(
                  domainError.conflict({
                    message: 'The restore could not complete all checkpoint records',
                  })
                );
              }
            }
            return this.fieldTrashRepository.deleteFieldTrashIfCurrent(
              tx,
              identity,
              filledFieldIds
            );
          },
          { scope: 'data' }
        )
      : await this.fieldTrashRepository.deleteFieldTrashIfCurrent(
          context,
          identity,
          filledFieldIds
        );
    if (deleteResult.isErr()) {
      const rollback = await this.rollbackRestoredFields(context, restoredOutcome.createdFields);
      queue.push(
        this.createErrorEvent(
          rollback.isErr() ? rollback.error : deleteResult.error,
          'finalizing',
          -1,
          plan.totalCount,
          restoreResult.value.updatedCount,
          restoreResult.value.updatedCount
        )
      );
      return;
    }

    const recorded = restoredOutcome.undoEntry
      ? await this.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          command.tableId,
          restoredOutcome.undoEntry
        )
      : ok(undefined);
    const updatedCount = restoreResult.value.updatedCount + plan.resumeRecords.length;
    queue.push(
      recorded.isErr()
        ? this.createErrorEvent(
            recorded.error,
            'finalizing',
            -1,
            plan.totalCount,
            updatedCount,
            updatedCount
          )
        : this.createDoneEvent(plan.totalCount, updatedCount)
    );
  }

  private async prepareRestorePlan(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand
  ): Promise<Result<RestorePlan, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry(async function* () {
      const table = yield* await service.tableQueryService.getById(context, command.tableId);
      const trash = yield* await service.fieldTrashRepository.getFieldTrash(
        context,
        command.tableId.toString(),
        command.trashId
      );
      const liveIds = new Set<string>();
      const liveDbNames = new Set<string>();
      for (const field of table.getFields()) {
        liveIds.add(field.id().toString());
        const dbName = field.dbFieldName().andThen((name) => name.value());
        if (dbName.isOk()) liveDbNames.add(dbName.value);
      }
      const fields = trash.fields.filter(
        (field) =>
          !field || typeof field !== 'object' || !('id' in field) || !liveIds.has(String(field.id))
      );
      if (!fields.length && !trash.resumeFields?.size) {
        return err(
          domainError.conflict({ message: 'All fields in this trash entry already exist' })
        );
      }
      const fieldInputs = yield* service.normalizeRestoreFields(fields, liveDbNames);
      const writableIds = new Set<string>();
      for (const { id, type } of fieldInputs) {
        // Normalize first: legacy lookups have the type of the field they display.
        if (id && type !== 'lookup' && !isComputedFieldType(type)) writableIds.add(id);
      }
      const resumeRecords = yield* await service.prepareResumeRecords(context, table, trash);
      const values = yield* await service.prepareRestoreValues(
        context,
        table,
        trash,
        writableIds,
        command.batchSize
      );
      return ok({
        table,
        trash,
        fields,
        fieldInputs,
        values,
        resumeRecords,
        totalCount: values.recordCount + resumeRecords.length,
      });
    });
  }

  /** The values of the fields in `writableIds`, for the records that still exist. */
  private async prepareRestoreValues(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    trash: FieldTrashRepositoryPort.FieldTrashSnapshot,
    writableIds: ReadonlySet<string>,
    pageSize: number
  ): Promise<Result<RestoreValues, DomainError>> {
    const stored =
      trash.copyRecords && writableIds.size > 0
        ? await trash.copyRecords(pageSize)
        : ok(FieldTrashRepositoryPort.loadedFieldTrashRecords(trash.records, pageSize));
    if (stored.isErr()) return err(stored.error);

    let isPrepared = false;
    try {
      const values = await this.countRestoreValues(context, table, stored.value, writableIds);
      isPrepared = values.isOk();
      return values;
    } finally {
      if (!isPrepared) await stored.value.dispose();
    }
  }

  private async countRestoreValues(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    stored: FieldTrashRepositoryPort.FieldTrashRecordPages,
    writableIds: ReadonlySet<string>
  ): Promise<Result<RestoreValues, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const deletedIds = new Set<string>();
    const pages = async function* (): AsyncGenerator<
      Result<ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>, DomainError>
    > {
      for await (const page of stored.pages()) {
        yield page.map((records) =>
          // Computed values come from field creation/backfill and current dependencies, not trash.
          service
            .compactFieldRestoreRecords(records, writableIds)
            .filter(({ id }) => !deletedIds.has(id))
        );
      }
    };

    let recordCount = 0;
    const fieldIds = new Set<string>();
    for await (const page of pages()) {
      if (page.isErr()) return err(page.error);
      const deleted = await this.findDeletedRecordIds(context, table, page.value);
      if (deleted.isErr()) return err(deleted.error);
      for (const id of deleted.value) deletedIds.add(id);
      recordCount += page.value.length - deleted.value.length;
      for (const { fields } of page.value) {
        for (const fieldId of Object.keys(fields ?? {})) fieldIds.add(fieldId);
      }
    }
    return ok({ recordCount, fieldIds, pages, dispose: () => stored.dispose() });
  }

  private async prepareResumeRecords(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    trash: FieldTrashRepositoryPort.FieldTrashSnapshot,
    lockForUpdate = false
  ): Promise<Result<FieldTrashRepositoryPort.FieldTrashRecordSnapshot[], DomainError>> {
    const pending: FieldTrashRepositoryPort.FieldTrashRecordSnapshot[] = [];
    if (!trash.resumeFields?.size) return ok(pending);
    const writableIds = new Set<string>();
    for (const field of table.getEditableFields()) {
      const id = field.id().toString();
      if (trash.resumeFields.has(id)) writableIds.add(id);
    }
    const candidates = this.compactFieldRestoreRecords(trash.records, writableIds);
    for (let i = 0; i < candidates.length; i += EXISTING_RECORD_QUERY_CHUNK_SIZE) {
      const chunk = candidates.slice(i, i + EXISTING_RECORD_QUERY_CHUNK_SIZE);
      const ids: RecordId[] = [];
      for (const record of chunk) {
        const id = RecordId.forLookup(record.id);
        if (id.isErr()) return err(id.error);
        ids.push(id.value);
      }
      const found = await this.tableRecordQueryRepository.find(
        context,
        table,
        RecordByIdsSpec.create(ids),
        {
          mode: 'stored',
          includeTotal: false,
          lockForUpdate,
          pagination: OffsetPagination.create(
            PageLimit.create(ids.length)._unsafeUnwrap(),
            PageOffset.zero()
          ),
        }
      );
      if (found.isErr()) return err(found.error);
      const stored = new Map(found.value.records.map((record) => [record.id, record.fields]));
      for (const record of chunk) {
        const current = stored.get(record.id);
        if (!current) continue;
        const fields: Record<string, unknown> = {};
        for (const [id, value] of Object.entries(record.fields ?? {})) {
          const checkpoint = trash.resumeFields.get(id)!;
          const cell = current[id];
          if (
            areRecordFieldValuesEqual(
              normalizeRestoredCell(cell, checkpoint.type),
              normalizeRestoredCell(value, checkpoint.type)
            )
          )
            continue;
          if (checkpoint.filledRecordIds.has(record.id) || !this.isEmptyRestoreValue(cell)) {
            return err(
              domainError.conflict({
                message:
                  'The table trash entry has newer cell edits; restore stopped without overwriting them',
              })
            );
          }
          fields[id] = value;
        }
        if (Object.keys(fields).length) pending.push({ id: record.id, fields });
      }
    }
    return ok(pending);
  }

  private async restoreFields(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    rawFields: ReadonlyArray<unknown>,
    fieldInputs: ReadonlyArray<ITableFieldInput>,
    deferConstraints: boolean
  ): Promise<Result<RestoredFieldsOutcome, DomainError>> {
    if (!rawFields.length) {
      return ok({
        table,
        createdFields: [],
        restoredFieldIds: [],
        deferredConstraints: [],
        snapshotReferenceFieldIds: [],
      });
    }

    const deferredConstraints = deferConstraints ? extractDeferredFieldConstraints(rawFields) : [];
    const snapshotReferenceFieldIds = extractRestoreFieldReferences(rawFields);
    const fields = deferredConstraints.length
      ? fieldInputs.map((field) =>
          field.notNull || field.unique
            ? {
                ...field,
                ...(field.notNull ? { notNull: false } : {}),
                ...(field.unique ? { unique: false } : {}),
              }
            : field
        )
      : fieldInputs;

    const restoreColumnMeta = extractRestoreFieldColumnMeta(rawFields);
    const createCommandResult = CreateFieldsCommand.create(
      {
        baseId: table.baseId().toString(),
        tableId: table.id().toString(),
        fields,
      },
      {
        linkStorageMode: 'trustedRehydrate',
        undoEntry: 'returned',
        selfLinkRestores: selfLinkRestores(table, fields, rawFields),
        ...(restoreColumnMeta ? { restoreColumnMeta } : {}),
      }
    );
    if (createCommandResult.isErr()) {
      return err(createCommandResult.error);
    }

    const createContext = snapshotReferenceFieldIds.length
      ? {
          ...context,
          fieldReferenceRestore: {
            tableId: table.id().toString(),
            fieldIds: new Set(fields.flatMap((field) => field.id ?? [])),
            dependentFieldIds: snapshotReferenceFieldIds,
          },
        }
      : context;
    const createResult = await this.commandBus.execute<CreateFieldsCommand, CreateFieldsResult>(
      createContext,
      createCommandResult.value
    );
    if (createResult.isErr()) {
      return err(createResult.error);
    }

    const restoredFieldIds: string[] = [];
    for (const field of createResult.value.fields) {
      restoredFieldIds.push(field.id().toString());
      if (field instanceof LinkField && !field.isOneWay()) {
        const symmetricFieldId = field.symmetricFieldId();
        if (symmetricFieldId) {
          restoredFieldIds.push(symmetricFieldId.toString());
        }
      }
    }

    return ok({
      table: createResult.value.table,
      createdFields: createResult.value.events.filter((event) => event instanceof FieldCreated),
      restoredFieldIds,
      deferredConstraints,
      snapshotReferenceFieldIds,
      undoEntry: createResult.value.undoEntry,
    });
  }

  private async preValidateFieldConstraints(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    rawFields: ReadonlyArray<unknown>,
    values: RestoreValues
  ): Promise<Result<void, DomainError>> {
    const constraints = extractDeferredFieldConstraints(rawFields);
    if (constraints.length === 0) {
      return ok(undefined);
    }

    const fieldNamesById = new Map<string, string>();
    for (const rawField of rawFields) {
      if (
        rawField &&
        typeof rawField === 'object' &&
        !Array.isArray(rawField) &&
        typeof (rawField as Record<string, unknown>).id === 'string' &&
        typeof (rawField as Record<string, unknown>).name === 'string'
      ) {
        fieldNamesById.set(
          (rawField as Record<string, unknown>).id as string,
          (rawField as Record<string, unknown>).name as string
        );
      }
    }

    const needsNotNullCheck = constraints.some((constraint) => constraint.notNull === true);
    let totalTableRecords = 0;
    if (needsNotNullCheck) {
      const limitResult = PageLimit.create(1);
      if (limitResult.isErr()) {
        return err(limitResult.error);
      }
      const totalResult = await this.tableRecordQueryRepository.find(context, table, undefined, {
        mode: 'stored',
        includeTotal: true,
        idsOnly: true,
        pagination: OffsetPagination.create(limitResult.value, PageOffset.zero()),
      });
      if (totalResult.isErr()) {
        return err(totalResult.error);
      }
      totalTableRecords = totalResult.value.total;
    }

    const counted = await this.countConstrainedValues(constraints, values);
    if (counted.isErr()) return err(counted.error);

    for (const { constraint, valueCount, uniqueKeys } of counted.value) {
      const fieldId = constraint.fieldId;
      const fieldName = fieldNamesById.get(fieldId);
      if (constraint.notNull === true && valueCount < totalTableRecords) {
        return err(
          domainError.validation({
            message: fieldName
              ? `Cannot mark field "${fieldName}" as required because existing records contain empty values.`
              : 'Cannot mark this field as required because existing records contain empty values.',
            code: 'validation.field.required_existing_values',
            details: fieldName ? { fieldId, fieldName } : { fieldId },
          })
        );
      }

      if (constraint.unique === true && uniqueKeys.size < valueCount) {
        return err(
          domainError.validation({
            message: fieldName
              ? `Cannot mark field "${fieldName}" as unique because existing records contain duplicate values.`
              : 'Cannot mark this field as unique because existing records contain duplicate values.',
            code: 'validation.field.unique_existing_values',
            details: fieldName ? { fieldId, fieldName } : { fieldId },
          })
        );
      }
    }

    return ok(undefined);
  }

  private async countConstrainedValues(
    constraints: ReadonlyArray<DeferredFieldConstraint>,
    values: RestoreValues
  ): Promise<Result<ReadonlyArray<ConstrainedValues>, DomainError>> {
    const counted = constraints.map((constraint): ConstrainedValues => ({
      constraint,
      valueCount: 0,
      uniqueKeys: new Set(),
    }));
    for await (const page of values.pages()) {
      if (page.isErr()) return err(page.error);
      for (const { fields } of page.value) {
        for (const field of counted) {
          const value = fields?.[field.constraint.fieldId];
          if (this.isEmptyRestoreValue(value)) continue;
          field.valueCount += 1;
          if (field.constraint.unique === true) {
            field.uniqueKeys.add(this.normalizeUniqueConstraintValueKey(value));
          }
        }
      }
    }
    return ok(counted);
  }

  private normalizeUniqueConstraintValueKey(value: unknown): string {
    if (typeof value === 'string') {
      return `s:${value}`;
    }
    if (typeof value === 'number') {
      return `n:${value}`;
    }
    if (typeof value === 'boolean') {
      return `b:${value}`;
    }
    return `j:${JSON.stringify(value)}`;
  }

  private async rollbackRestoredFields(
    context: ExecutionContextPort.IExecutionContext,
    createdFields: ReadonlyArray<FieldCreated>
  ): Promise<Result<void, DomainError>> {
    // A reused symmetric field has no creation event and must survive compensation.
    if (!createdFields.length) return ok(undefined);
    const byTable = new Map<string, FieldCreated[]>();
    for (const event of createdFields) {
      const key = event.tableId.toString();
      const group = byTable.get(key);
      if (group) group.push(event);
      else byTable.set(key, [event]);
    }

    return this.unitOfWork.withTransaction(
      context,
      (metaContext) =>
        this.unitOfWork.withTransaction(
          metaContext,
          async (tx) => {
            for (const group of byTable.values()) {
              const table = await this.tableQueryService.getById(tx, group[0]!.tableId);
              if (table.isErr()) return err(table.error);
              const liveIds = new Set(
                table.value.getFields().map((field) => field.id().toString())
              );
              const remaining = group
                .filter((event) => liveIds.has(event.fieldId.toString()))
                .reverse();
              if (!remaining.length) continue;
              const removed = await this.tableUpdateFlow.execute(
                tx,
                { table: table.value },
                (live) =>
                  live.update((mutator) => {
                    for (const event of remaining) mutator.removeField(event.fieldId);
                    return mutator;
                  })
              );
              if (removed.isErr()) return err(removed.error);
            }
            return ok(undefined);
          },
          { scope: 'data' }
        ),
      { scope: 'meta' }
    );
  }

  private normalizeRestoreFields(
    fields: ReadonlyArray<unknown>,
    liveDbNames: ReadonlySet<string>
  ): Result<ReadonlyArray<ITableFieldInput>, DomainError> {
    const normalized: ITableFieldInput[] = [];
    for (const field of fields) {
      const result = toRestoreFieldCreateInput(field);
      if (result.isErr()) {
        return err(result.error);
      }
      // A replacement can own the old column. Let field creation allocate a free one in that case.
      const input = result.value;
      normalized.push(
        input.dbFieldName && liveDbNames.has(input.dbFieldName)
          ? { ...input, dbFieldName: undefined }
          : input
      );
    }
    return ok(normalized);
  }

  private async applyDeferredConstraints(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand,
    deferredConstraints: ReadonlyArray<DeferredFieldConstraint>
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const latestTable = yield* await service.tableQueryService.getById(context, command.tableId);
      const specs: TableUpdateFieldConstraintsSpec[] = [];

      for (const constraint of deferredConstraints) {
        const fieldId = yield* FieldId.create(constraint.fieldId);
        const currentField = yield* latestTable.getField((field) => field.id().equals(fieldId));
        const dbFieldName = yield* currentField.dbFieldName();
        const targetNotNull =
          constraint.notNull === undefined
            ? currentField.notNull()
            : yield* FieldNotNull.create(constraint.notNull);
        const targetUnique =
          constraint.unique === undefined
            ? currentField.unique()
            : yield* FieldUnique.create(constraint.unique);

        if (
          currentField.notNull().equals(targetNotNull) &&
          currentField.unique().equals(targetUnique)
        ) {
          continue;
        }

        specs.push(
          TableUpdateFieldConstraintsSpec.create({
            fieldId,
            dbFieldName,
            previousNotNull: currentField.notNull(),
            nextNotNull: targetNotNull,
            previousUnique: currentField.unique(),
            nextUnique: targetUnique,
          })
        );
      }

      if (specs.length === 0) {
        return ok(latestTable);
      }

      const updateResult = yield* await service.tableUpdateFlow.execute(
        context,
        { table: latestTable },
        (candidate) => candidate.update((mutator) => mutator.applySpecs(specs)),
        { publishEvents: true }
      );
      return ok(updateResult.table);
    });
  }

  private async restoreDependentReferences(
    context: ExecutionContextPort.IExecutionContext,
    restoredTable: Table,
    restoredFieldIds: ReadonlyArray<string>,
    snapshotReferenceFieldIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    if (restoredFieldIds.length === 0) {
      return ok(undefined);
    }

    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const allTablesSpec = yield* TableAggregate.specs(restoredTable.baseId()).build();
      const baseTables = yield* await service.tableRepository.find(context, allTablesSpec);
      const tablesById = new Map<string, Table>(
        baseTables.map((candidate) => [candidate.id().toString(), candidate] as const)
      );
      tablesById.set(restoredTable.id().toString(), restoredTable);

      const candidateTables = [
        restoredTable,
        ...baseTables.filter((candidate) => !candidate.id().equals(restoredTable.id())),
      ];

      const restoredFieldIdSet = new Set(restoredFieldIds);
      const snapshotReferenceFieldIdSet = new Set(snapshotReferenceFieldIds);
      const externalReferences = new LinkForeignTableReferenceVisitor();
      const crossBaseRefs = [];
      for (const candidateTable of candidateTables) {
        for (const field of candidateTable.getFields()) {
          const fieldId = field.id().toString();
          if (restoredFieldIdSet.has(fieldId)) continue;
          if (!field.hasError().isError() && !snapshotReferenceFieldIdSet.has(fieldId)) continue;
          const refsResult = externalReferences.collect([field]);
          if (refsResult.isErr()) continue;
          for (const ref of refsResult.value) {
            if (!tablesById.has(ref.foreignTableId.toString())) {
              crossBaseRefs.push(ref);
            }
          }
        }
      }

      if (crossBaseRefs.length > 0) {
        const externalTablesResult = await service.foreignTableLoaderService.load(context, {
          references: crossBaseRefs,
          allowMissing: true,
        });
        if (externalTablesResult.isOk()) {
          for (const foreignTable of externalTablesResult.value) {
            if (!tablesById.has(foreignTable.id().toString())) {
              tablesById.set(foreignTable.id().toString(), foreignTable);
            }
          }
        }
      }

      const recoveredFieldIds = new Set<string>(restoredFieldIds);
      const clearedFieldIds = new Set<string>();
      const recoverableByTable = new Map<string, Field[]>();

      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const candidateTable of candidateTables) {
          const candidateTableId = candidateTable.id().toString();
          for (const field of candidateTable.getFields()) {
            const fieldId = field.id().toString();
            if (restoredFieldIdSet.has(fieldId) || clearedFieldIds.has(fieldId)) {
              continue;
            }
            if (!field.hasError().isError() && !snapshotReferenceFieldIdSet.has(fieldId)) {
              continue;
            }

            if (
              !service.canRecoverDependentField(
                candidateTable,
                field,
                tablesById,
                recoveredFieldIds,
                clearedFieldIds
              )
            ) {
              continue;
            }

            clearedFieldIds.add(fieldId);
            recoveredFieldIds.add(fieldId);
            const list = recoverableByTable.get(candidateTableId) ?? [];
            list.push(field);
            recoverableByTable.set(candidateTableId, list);
            progressed = true;
          }
        }
      }

      for (const [targetTableId, fieldsToRecover] of recoverableByTable) {
        const targetTable = tablesById.get(targetTableId);
        if (!targetTable || fieldsToRecover.length === 0) continue;

        const specs = fieldsToRecover.map((field) =>
          TableUpdateFieldHasErrorSpec.clearError(field.id(), field.hasError())
        );
        yield* await service.tableUpdateFlow.execute(
          context,
          { table: targetTable },
          (candidate) => candidate.update((mutator) => mutator.applySpecs(specs)),
          { publishEvents: true }
        );
      }

      return ok(undefined);
    });
  }

  private canRecoverDependentField(
    hostTable: Table,
    field: Field,
    tablesById: ReadonlyMap<string, Table>,
    recoveredFieldIds: ReadonlySet<string>,
    clearedFieldIds: ReadonlySet<string>
  ): boolean {
    const isFieldHealthy = (table: Table, targetFieldId: FieldId): boolean => {
      const target = table.getField((candidate) => candidate.id().equals(targetFieldId));
      if (target.isErr()) return false;
      const targetId = target.value.id().toString();
      return !target.value.hasError().isError() || clearedFieldIds.has(targetId);
    };

    if (field instanceof FormulaField) {
      const refsResult = field.expression().getReferencedFieldIds();
      if (refsResult.isErr() || refsResult.value.length === 0) {
        return false;
      }
      const touchesRecovered = refsResult.value.some((refId) =>
        recoveredFieldIds.has(refId.toString())
      );
      if (!touchesRecovered) {
        return false;
      }
      return refsResult.value.every((refId) => isFieldHealthy(hostTable, refId));
    }

    if (!isForeignTableRelatedField(field)) {
      return false;
    }

    const referencedIds = this.collectForeignRelatedFieldIds(field);
    if (!referencedIds.some((refId) => recoveredFieldIds.has(refId))) {
      return false;
    }

    const foreignTable = tablesById.get(field.foreignTableId().toString());
    if (!foreignTable) {
      return false;
    }

    if (field instanceof LookupField || field instanceof RollupField) {
      if (!isFieldHealthy(hostTable, field.linkFieldId())) {
        return false;
      }
    }

    if (!isFieldHealthy(foreignTable, field.lookupFieldId())) {
      return false;
    }

    const condition = this.getForeignFieldCondition(field);
    if (condition) {
      for (const refId of condition.referencedFieldIds()) {
        const existsOnHost = hostTable.getField((candidate) => candidate.id().equals(refId)).isOk();
        const existsOnForeign = foreignTable
          .getField((candidate) => candidate.id().equals(refId))
          .isOk();
        if (!existsOnHost && !existsOnForeign) {
          return false;
        }
        if (existsOnHost && !isFieldHealthy(hostTable, refId)) {
          return false;
        }
        if (existsOnForeign && !isFieldHealthy(foreignTable, refId)) {
          return false;
        }
      }
      const sortFieldId = condition.sort()?.fieldId();
      if (sortFieldId && !isFieldHealthy(foreignTable, sortFieldId)) {
        return false;
      }
    }

    const validationResult = field.validateForeignTables({
      hostTable,
      foreignTables: [...tablesById.values()],
    });
    return validationResult.isOk();
  }

  private getForeignFieldCondition(
    field: LinkField | LookupField | RollupField | ConditionalLookupField | ConditionalRollupField
  ): FieldCondition | undefined {
    if (field instanceof LookupField) {
      return field.lookupOptions().condition();
    }
    if (field instanceof RollupField) {
      return field.config().condition();
    }
    if (field instanceof ConditionalLookupField) {
      return field.conditionalLookupOptions().condition();
    }
    if (field instanceof ConditionalRollupField) {
      return field.config().condition();
    }
    const filter = field.config().filter();
    if (!filter) {
      return undefined;
    }
    return FieldCondition.create({ filter }).unwrapOr(undefined);
  }

  private collectForeignRelatedFieldIds(
    field: LinkField | LookupField | RollupField | ConditionalLookupField | ConditionalRollupField
  ): ReadonlyArray<string> {
    const ids = new Set<string>();
    ids.add(field.lookupFieldId().toString());
    if (field instanceof LookupField || field instanceof RollupField) {
      ids.add(field.linkFieldId().toString());
    }
    const condition = this.getForeignFieldCondition(field);
    if (condition) {
      for (const refId of condition.referencedFieldIds()) {
        ids.add(refId.toString());
      }
      const sortFieldId = condition.sort()?.fieldId();
      if (sortFieldId) {
        ids.add(sortFieldId.toString());
      }
    }
    return [...ids];
  }

  private async restoreRecordValues(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand,
    table: Table,
    values: RestoreValues,
    queue: AsyncIterableQueue<RestoreFieldStreamEvent>
  ): Promise<Result<{ updatedCount: number }, RestoreRecordValuesFailure>> {
    let updatedCount = 0;
    let processedCount = 0;
    let batchIndex = 0;
    const storedLinks = this.storedLinkFilters(table, values.fieldIds);

    for await (const page of values.pages()) {
      if (page.isErr()) {
        return err({ error: page.error, batchIndex, processedCount, updatedCount });
      }
      const chunk = page.value;
      if (chunk.length === 0) continue;
      const orders = new FieldSnapshotLinkOrders();
      const writable = await this.filterStoredLinks(context, storedLinks, chunk, orders);
      if (writable.isErr()) {
        return err({ error: writable.error, batchIndex, processedCount, updatedCount });
      }
      const batchResult = this.buildUpdateBatch(table, writable.value, command.batchSize);
      if (batchResult.isErr()) {
        return err({ error: batchResult.error, batchIndex, processedCount, updatedCount });
      }

      const streamResult = await this.unitOfWork.withTransaction(
        context,
        async (transactionContext) =>
          this.tableRecordRepository.updateManyStream(transactionContext, table, [batchResult], {
            snapshotLinkOrder: orders.get,
            deferComputedUpdates: command.deferComputedUpdates,
            enqueueDeferredComputedUpdates: command.enqueueDeferredComputedUpdates,
            skipComputedUpdates: command.skipComputedUpdates,
            onBatchUpdated: (progress) => {
              updatedCount += progress.updatedCount;
              processedCount += chunk.length;
              queue.push(
                this.createProgressEvent(
                  'restoring',
                  values.recordCount,
                  processedCount,
                  updatedCount,
                  batchIndex
                )
              );
            },
          })
      );
      if (streamResult.isErr()) {
        return err({ error: streamResult.error, batchIndex, processedCount, updatedCount });
      }

      batchIndex += 1;
    }

    return ok({ updatedCount });
  }

  /** Of the columns that are written; a table can have many other links. */
  private storedLinkFilters(
    table: Table,
    written: ReadonlySet<string>
  ): ReadonlyMap<string, StoredLinkFilter> {
    const filters = new Map<string, StoredLinkFilter>();
    for (const field of table.getFields()) {
      const fieldId = field.id().toString();
      if (!written.has(fieldId)) continue;
      const filter = createStoredLinkFilter(
        { tables: this.tableRepository, records: this.tableRecordQueryRepository },
        field
      );
      if (filter) filters.set(fieldId, filter);
    }
    return filters;
  }

  private async filterStoredLinks(
    context: ExecutionContextPort.IExecutionContext,
    filters: ReadonlyMap<string, StoredLinkFilter>,
    records: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>,
    orders: FieldSnapshotLinkOrders
  ): Promise<
    Result<ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>, DomainError>
  > {
    let result = records;
    for (const [fieldId, filter] of filters) {
      const values = await filter(
        context,
        result.map((record) => {
          const value = record.fields?.[fieldId] ?? null;
          orders.capture(record.id, fieldId, value);
          return value;
        })
      );
      if (values.isErr()) return err(values.error);
      result = result.map((record, index) =>
        record.fields && fieldId in record.fields
          ? { ...record, fields: { ...record.fields, [fieldId]: values.value[index] } }
          : record
      );
    }
    return ok(result);
  }

  /** Of these records, the ids of those the table no longer has. */
  private async findDeletedRecordIds(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    records: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>
  ): Promise<Result<ReadonlyArray<string>, DomainError>> {
    if (records.length === 0) return ok([]);
    const recordIds: RecordId[] = [];
    for (const { id } of records) {
      const recordId = RecordId.forLookup(id);
      if (recordId.isErr()) return err(recordId.error);
      recordIds.push(recordId.value);
    }
    const found = await this.tableRecordQueryRepository.find(
      context,
      table,
      RecordByIdsSpec.create(recordIds),
      { includeTotal: false, mode: 'stored', idsOnly: true }
    );
    if (found.isErr()) return err(found.error);
    const existingIds = new Set(found.value.records.map(({ id }) => id));
    return ok(records.flatMap(({ id }) => (existingIds.has(id) ? [] : [id])));
  }

  private compactFieldRestoreRecords(
    records: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>,
    writableIds: ReadonlySet<string>
  ): ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot> {
    if (!writableIds.size) return [];

    return records.flatMap((record) => {
      const fields = Object.fromEntries(
        Object.entries(record.fields ?? {}).filter(
          ([id, value]) => writableIds.has(id) && !this.isEmptyRestoreValue(value)
        )
      );
      return Object.keys(fields).length ? [{ id: record.id, fields }] : [];
    });
  }

  private isEmptyRestoreValue(value: unknown): boolean {
    return value == null || (Array.isArray(value) && value.length === 0);
  }

  private buildUpdateBatch(
    table: Table,
    batch: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>,
    batchSize: number
  ): Result<ReadonlyArray<RecordUpdateResult>, DomainError> {
    return this.buildUpdateItems(batch).andThen((updates) => {
      const [updateBatch] = table.updateRecordsStream(updates, {
        typecast: false,
        stored: true,
        batchSize,
        maxBatchSize: batchSize,
      });
      return updateBatch ?? ok([]);
    });
  }

  private buildUpdateItems(
    batch: ReadonlyArray<FieldTrashRepositoryPort.FieldTrashRecordSnapshot>
  ): Result<ReadonlyArray<UpdateRecordItem>, DomainError> {
    const updates: UpdateRecordItem[] = [];

    for (const record of batch) {
      const recordId = RecordId.forLookup(record.id);
      if (recordId.isErr()) {
        return err(recordId.error);
      }

      const fieldValues = new Map<string, unknown>();
      for (const [fieldIdRaw, rawValue] of Object.entries(record.fields ?? {})) {
        const fieldId = FieldId.create(fieldIdRaw);
        if (fieldId.isErr()) {
          return err(fieldId.error);
        }

        const cellValue = TableRecordCellValue.create(rawValue);
        if (cellValue.isErr()) {
          return err(cellValue.error);
        }

        fieldValues.set(fieldId.value.toString(), cellValue.value.toValue());
      }

      updates.push({ recordId: recordId.value, fieldValues });
    }

    return ok(updates);
  }

  private createProgressEvent(
    phase: RestoreFieldStreamProgressEvent['phase'],
    totalCount: number,
    processedCount: number,
    updatedCount: number,
    batchIndex: number
  ): RestoreFieldStreamProgressEvent {
    return { id: 'progress', phase, batchIndex, totalCount, processedCount, updatedCount };
  }

  private createDoneEvent(totalCount: number, updatedCount: number): RestoreFieldStreamDoneEvent {
    return { id: 'done', totalCount, updatedCount };
  }

  private createErrorEvent(
    error: DomainError,
    phase: RestoreFieldStreamErrorEvent['phase'],
    batchIndex: number,
    totalCount: number,
    processedCount: number,
    updatedCount: number
  ): RestoreFieldStreamErrorEvent {
    return {
      id: 'error',
      phase,
      batchIndex,
      totalCount,
      processedCount,
      updatedCount,
      message: error.message,
      code: error.code,
    };
  }
}

@CommandHandler(RestoreFieldStreamCommand)
@injectable()
export class RestoreFieldStreamHandler implements ICommandHandler<
  RestoreFieldStreamCommand,
  RestoreFieldStreamResult
> {
  constructor(
    @inject(v2CoreTokens.restoreFieldStreamApplicationService)
    private readonly restoreFieldStreamApplicationService: RestoreFieldStreamApplicationService
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreFieldStreamCommand
  ): Promise<Result<RestoreFieldStreamResult, DomainError>> {
    return ok(this.restoreFieldStreamApplicationService.createStream(context, command));
  }
}
