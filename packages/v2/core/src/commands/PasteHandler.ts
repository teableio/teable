/* eslint-disable no-inner-declarations */
import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { FieldOperationPluginRunner } from '../application/services/FieldOperationPluginRunner';
import {
  collectFieldCreationSideEffects,
  prepareFieldOperationSideEffectPlugins,
} from '../application/services/FieldOperationSideEffectPluginSupport';
import {
  type IPasteLinkAutoResolveResult,
  PasteLinkAutoResolveService,
  type ResolvedLinkValueLookupMap,
  type ResolvedLinkValueMap,
} from '../application/services/PasteLinkAutoResolveService';
import {
  PastePreparationService,
  type PasteColumnExpansion,
} from '../application/services/PastePreparationService';
import { areRecordFieldValuesEqual } from '../application/services/RecordFieldValueEquality';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordQueryPluginRunner } from '../application/services/RecordQueryPluginRunner';
import {
  type RecordWritePluginExecution,
  RecordWritePluginRunner,
} from '../application/services/RecordWritePluginRunner';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import { TableQueryService } from '../application/services/TableQueryService';
import {
  TableUpdateFlow,
  type TableUpdateFlowResult,
} from '../application/services/TableUpdateFlow';
import {
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import {
  domainError,
  type DomainError,
  type IDomainErrorLocalization,
} from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { generateUuid } from '../domain/shared/IdGenerator';
import { OffsetPagination } from '../domain/shared/pagination/OffsetPagination';
import { PageLimit } from '../domain/shared/pagination/PageLimit';
import { PageOffset } from '../domain/shared/pagination/PageOffset';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type {
  RecordFieldChangeDTO,
  RecordUpdateDTO,
  RecordValuesDTO,
} from '../domain/table/events/RecordFieldValuesDTO';
import { RecordsBatchCreated } from '../domain/table/events/RecordsBatchCreated';
import { RecordsBatchUpdated } from '../domain/table/events/RecordsBatchUpdated';
import type { Field } from '../domain/table/fields/Field';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldType } from '../domain/table/fields/FieldType';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import type { MultipleSelectField } from '../domain/table/fields/types/MultipleSelectField';
import type { SingleSelectField } from '../domain/table/fields/types/SingleSelectField';
import { normalizeCellDisplayValue } from '../domain/table/fields/visitors/normalizeCellDisplayValue';
import type { RecordWriteSideEffect } from '../domain/table/fields/visitors/RecordWriteSideEffectVisitor';
import { splitSelectTypecastValues } from '../domain/table/fields/visitors/splitSelectTypecastValues';
import type { UpdateRecordItem } from '../domain/table/methods/records';
import { calculateBatchSize } from '../domain/table/methods/records/calculateBatchSize';
import { RecordId } from '../domain/table/records/RecordId';
import { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import { RecordByIdsSpec } from '../domain/table/records/specs/RecordByIdsSpec';
import { type TableRecord } from '../domain/table/records/TableRecord';
import type { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import type { ViewId } from '../domain/table/views/ViewId';
import type { IBatchMutationOrchestration } from '../ports/BatchMutationOrchestration';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import { domainWrite, type IDomainWriteTransaction } from '../ports/DomainWriteTransaction';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import { AsyncIterableQueue } from '../ports/memory/AsyncIterableQueue';
import { RecordQueryOperationKind, type RecordQueryPluginScope } from '../ports/RecordQueryPlugin';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import * as TableRecordQueryRepositoryPort from '../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../ports/TableRecordReadModel';
import * as TableRecordRepositoryPort from '../ports/TableRecordRepository';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import {
  composeUndoRedoCommands,
  createUndoRedoCommand,
  type UndoRedoCommandLeafData,
} from '../ports/UndoRedoStore';
import type { RecordFilter } from '../queries/RecordFilterDto';
import {
  buildRecordConditionSpec,
  buildSanitizedRecordConditionSpec,
  replaceCurrentUserTagInFilter,
} from '../queries/RecordFilterMapper';
import type { RecordSearch } from '../queries/RecordSearch';
import { resolveVisibleRowSearch } from '../queries/RecordSearch';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { PasteCommand, validatePasteExpansion } from './PasteCommand';
import type { PasteGroup, PasteSort, SourceFieldMeta } from './PasteCommand';
import type { NormalizedRanges, RangeType } from './RangeUtils';
import { buildOperationBatchMutation } from './shared/batchMutationOrchestration';
import {
  mergeOrderByWithViewRowTieBreaker,
  resolveGroupByToOrderBy,
  resolveOrderBy,
} from './shared/orderBy';
import {
  DEFAULT_SELECTION_STREAM_BATCH_SIZE,
  resolveSelectionStreamBatchSize,
} from './shared/streamBatchSize';
import { toTableRecord } from './shared/toTableRecord';

export interface PasteResult {
  /** Number of records updated */
  updatedCount: number;
  /** Number of records created */
  createdCount: number;
  /** IDs of created records (in order of creation) */
  createdRecordIds: ReadonlyArray<string>;
}

interface CollectedEventData {
  tableEvents: IDomainEvent[];
  updates: RecordUpdateDTO[];
  createdRecords: RecordValuesDTO[];
  updatedCount: number;
  schemaUndoCommands: UndoRedoCommandLeafData[];
  schemaRedoCommands: UndoRedoCommandLeafData[];
  afterCommitHandlers: Array<() => Promise<void>>;
}

interface CollectedPasteOperations {
  updateOperations: UpdateOperation[];
  createOperations: CreateOperation[];
}

interface PlannedColumnExpansion {
  table: Table;
  newFieldIds: ReadonlyArray<FieldId>;
  linkTitleTableState?: ReadonlyMap<string, Table>;
  apply: (
    context: ExecutionContextPort.IExecutionContext
  ) => Promise<Result<TableUpdateFlowResult, DomainError>>;
  afterCommit: () => Promise<void>;
}

// Call only after expansion.apply succeeds; the foreign map contains successful
// side-effect aggregates from that same transaction, never client-selected IDs.
const getOwnedPendingTableIds = (
  table: Table,
  expansion: PlannedColumnExpansion | undefined
): ReadonlyArray<TableId> | undefined => {
  if (!expansion?.newFieldIds.length) return undefined;
  const tableIds = [table.id()];
  if (expansion.linkTitleTableState) {
    for (const foreignTable of expansion.linkTitleTableState.values()) {
      if (!foreignTable.id().equals(table.id())) tableIds.push(foreignTable.id());
    }
  }
  return tableIds;
};

/** Represents an update operation for an existing record */
interface UpdateOperation {
  type: 'update';
  existingRecord: TableRecordReadModel;
  rowData: ReadonlyArray<unknown>;
  /**
   * Per-record editable columns after plugin scoping. `undefined` means this
   * operation still uses the shared update column set for the paste request.
   */
  editableColumns?: ReadonlyArray<EditableColumn>;
}

/** Represents a create operation for a new record */
interface CreateOperation {
  type: 'create';
  rowData: ReadonlyArray<unknown>;
}

type PasteOperation = UpdateOperation | CreateOperation;

type EditableColumn = {
  fieldId: FieldId;
  columnIndex: number;
};

type ResolvedEditableColumn = {
  field: Field;
  columnIndex: number;
};

type LinkTitleMap = Map<string, Map<string, string>>;

type PendingUpdateEvent = {
  recordId: string;
  oldVersion: number;
  oldValues: Map<string, unknown>;
  newValues: ReadonlyMap<string, unknown>;
};

type PendingCreatedRecord = {
  recordId: string;
  fields: Array<{ fieldId: string; value: unknown }>;
};

type PasteOperationStreamState = {
  iterator: AsyncIterator<Result<PasteOperation, DomainError>>;
  pendingUpdateOperation?: UpdateOperation;
  pendingCreateOperation?: CreateOperation;
  tableForMutations: Table;
  linkTitleTableState?: ReadonlyMap<string, Table>;
  accumulatedSideEffects: RecordWriteSideEffect[];
  resolvedLinkValues: ResolvedLinkValueLookupMap;
  // Caller-given values for every created record (a grouped view's group); pasted cells win.
  newRecordFieldValues?: ReadonlyMap<string, unknown>;
};

type PasteStreamCommandLike = {
  readonly tableId: TableId;
  readonly viewId: ViewId;
  readonly rawRanges: ReadonlyArray<readonly [number, number]>;
  readonly rangeType: RangeType;
  readonly content: ReadonlyArray<ReadonlyArray<unknown>>;
  readonly filter: RecordFilter | undefined;
  readonly updateFilter: RecordFilter | undefined;
  readonly search: RecordSearch | undefined;
  readonly sourceFields: ReadonlyArray<SourceFieldMeta> | undefined;
  readonly typecast: boolean;
  readonly projection: ReadonlyArray<string> | undefined;
  readonly sort: ReadonlyArray<PasteSort> | undefined;
  readonly groupBy: ReadonlyArray<PasteGroup> | undefined;
  readonly ignoreViewQuery: boolean;
  readonly maxPasteCells: number;
  readonly targetRecordIds?: ReadonlyArray<string>;
  readonly excludedTargetRecordIds?: ReadonlyArray<string>;
  readonly targetFieldIds?: ReadonlyArray<string>;
  readonly batchSize?: number;
  readonly newRecordFields?: Readonly<Record<string, unknown>>;
  normalizeRanges(totalRows: number, totalCols: number): NormalizedRanges;
};

type PreparedPasteStreamPlan = {
  readonly persistedTable: Table;
  readonly tableForPaste: Table;
  readonly editableColumns: ReadonlyArray<EditableColumn>;
  readonly plannedColumnExpansion?: PlannedColumnExpansion;
  readonly typecast: boolean;
  readonly operationsStream: AsyncIterable<Result<PasteOperation, DomainError>>;
  readonly totalCount: number;
  readonly updateRecordCount: number;
  readonly createRecordCount: number;
  readonly totalChunkCount: number;
  readonly batchSize: number;
  readonly newRecordFieldIds: ReadonlyArray<FieldId>;
  readonly newRecordFieldValues?: ReadonlyMap<string, unknown>;
};

type PasteChunkPersistResult = {
  readonly table: Table;
  readonly eventData: CollectedEventData;
  readonly updatedCount: number;
  readonly createdCount: number;
  readonly createdRecordIds: ReadonlyArray<string>;
};

export interface PasteStreamProgressEvent {
  id: 'progress';
  phase: 'preparing' | 'pasting';
  batchIndex: number;
  totalCount: number;
  processedCount: number;
  updatedCount: number;
  createdCount: number;
  batchProcessedCount: number;
}

export interface PasteStreamDoneEvent {
  id: 'done';
  totalCount: number;
  processedCount: number;
  updatedCount: number;
  createdCount: number;
  data: {
    updatedCount: number;
    createdCount: number;
    createdRecordIds: string[];
  };
}

export interface PasteStreamErrorEvent {
  id: 'error';
  phase: 'preparing' | 'guarding' | 'pasting' | 'publishing' | 'finalizing';
  batchIndex: number;
  totalCount: number;
  processedCount: number;
  updatedCount: number;
  createdCount: number;
  recordIds: string[];
  message: string;
  code?: string;
  localization?: IDomainErrorLocalization;
}

export type PasteStreamEvent =
  | PasteStreamProgressEvent
  | PasteStreamDoneEvent
  | PasteStreamErrorEvent;

const MAX_PASTE_STREAM_BUFFERED_EVENTS = 64;

@CommandHandler(PasteCommand)
@injectable()
export class PasteHandler implements ICommandHandler<PasteCommand, PasteResult> {
  constructor(
    @inject(v2CoreTokens.tableQueryService)
    protected readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.tableUpdateFlow)
    protected readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.fieldCreationSideEffectService)
    protected readonly fieldCreationSideEffectService: FieldCreationSideEffectService,
    @inject(v2CoreTokens.pastePreparationService)
    protected readonly pastePreparationService: PastePreparationService,
    @inject(v2CoreTokens.tableRecordRepository)
    protected readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    protected readonly tableRecordQueryRepository: TableRecordQueryRepositoryPort.ITableRecordQueryRepository,
    @inject(v2CoreTokens.recordMutationSpecResolverService)
    protected readonly recordMutationSpecResolver: RecordMutationSpecResolverService,
    @inject(v2CoreTokens.pasteLinkAutoResolveService)
    protected readonly pasteLinkAutoResolveService: PasteLinkAutoResolveService,
    @inject(v2CoreTokens.recordWriteSideEffectService)
    protected readonly recordWriteSideEffectService: RecordWriteSideEffectService,
    @inject(v2CoreTokens.recordWriteUndoRedoPlanService)
    protected readonly recordWriteUndoRedoPlanService: RecordWriteUndoRedoPlanService,
    @inject(v2CoreTokens.recordWritePluginRunner)
    protected readonly recordWritePluginRunner: RecordWritePluginRunner,
    @inject(v2CoreTokens.undoRedoService)
    protected readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.domainWriteTransaction)
    protected readonly domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.recordQueryPluginRunner)
    protected readonly recordQueryPluginRunner?: RecordQueryPluginRunner,
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    protected readonly fieldOperationPluginRunner: FieldOperationPluginRunner = new FieldOperationPluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    ),
    @inject(v2CoreTokens.tableSchemaCoordination)
    protected readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination()
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteCommand
  ): Promise<Result<PasteResult, DomainError>> {
    return this.withPasteWriteCoordination(context, command, () =>
      this.executePaste(context, command)
    );
  }

  /** Lock potential originating writes together; link/FK maintenance adds no nested lease. */
  protected async withPasteWriteCoordination<T>(
    context: ExecutionContextPort.IExecutionContext,
    command: Pick<PasteCommand, 'tableId' | 'sourceFields'>,
    execute: () => Promise<Result<T, DomainError>>
  ): Promise<Result<T, DomainError>> {
    const tableIds = new Set([command.tableId.toString()]);
    const collectTargets = (table: Table) => {
      for (const field of table.getFields()) {
        if (field.type().equals(FieldType.link())) {
          tableIds.add((field as LinkField).foreignTableId().toString());
        }
      }
      for (const field of command.sourceFields ?? []) {
        if (field.type !== 'link' || field.isComputed || field.isLookup) continue;
        const foreignId = field.options?.foreignTableId;
        if (typeof foreignId !== 'string') continue;
        const parsed = TableId.create(foreignId);
        if (parsed.isOk()) tableIds.add(parsed.value.toString());
      }
    };
    const discovery = await this.tableQueryService.getById(context, command.tableId);
    if (discovery.isErr()) return err(discovery.error);
    collectTargets(discovery.value);

    for (;;) {
      const targets = [...tableIds].sort();
      const acquired = await this.tableSchemaCoordination.acquire(context, targets, 'exclusive');
      if (acquired.isErr()) return err(acquired.error);
      try {
        const fresh = await this.tableQueryService.getById(context, command.tableId);
        if (fresh.isErr()) return err(fresh.error);
        collectTargets(fresh.value);
        // A concurrent schema edit can introduce another auto-create target.
        // Release the whole set before reacquiring; do not consume any input yet.
        if (tableIds.size !== targets.length) continue;
        return await execute();
      } finally {
        await acquired.value.release();
      }
    }
  }

  private async executePaste(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteCommand
  ): Promise<Result<PasteResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<PasteResult, DomainError>(async function* () {
      const preparation = yield* await handler.pastePreparationService.prepare(context, command, {
        readAuthorization: 'checked',
        resolveReadScope: (table) => handler.resolvePasteReadScope(context, table, command),
        includeSchemaProjection: false,
      });
      const persistedTable = preparation.persistedTable;
      const tableForPaste = preparation.tableForPaste;
      const editableColumns = preparation.editableColumns;
      const plannedColumnExpansion = preparation.columnExpansion
        ? yield* await handler.toPlannedColumnExpansion(context, preparation.columnExpansion)
        : undefined;

      if (editableColumns.length === 0) {
        return ok({ updatedCount: 0, createdCount: 0, createdRecordIds: [] });
      }

      const initialPluginExecution = yield* await handler.recordWritePluginRunner.prepare({
        kind: RecordWriteOperationKind.paste,
        executionContext: context,
        table: persistedTable,
        payload: yield* handler.buildPastePluginPayload(
          command.typecast,
          editableColumns,
          editableColumns,
          preparation.updateOperations,
          preparation.createOperations
        ),
        isTransactionBound: false,
      });
      const writeScope = yield* handler.pastePreparationService.applyWriteScope(
        preparation,
        initialPluginExecution
      );
      const pluginExecution = yield* await handler.recordWritePluginRunner.prepare({
        kind: RecordWriteOperationKind.paste,
        executionContext: context,
        table: persistedTable,
        payload: yield* handler.buildPastePluginPayload(
          command.typecast,
          editableColumns,
          writeScope.createColumns,
          writeScope.updateOperations,
          writeScope.createOperations
        ),
        isTransactionBound: false,
      });
      yield* await pluginExecution.guard();
      const executableUpdateOperations = writeScope.updateOperations;
      const executableCreateOperations = writeScope.createOperations;
      const scopedCreateColumns = writeScope.createColumns;
      if (executableUpdateOperations.length === 0 && executableCreateOperations.length === 0) {
        return ok({ updatedCount: 0, createdCount: 0, createdRecordIds: [] });
      }
      const batchMutation = buildOperationBatchMutation(
        context.requestId,
        executableUpdateOperations.length + executableCreateOperations.length
      );

      // 12. Execute paste within transaction
      const eventData: CollectedEventData = {
        tableEvents: [],
        updates: [],
        createdRecords: [],
        updatedCount: 0,
        schemaUndoCommands: [],
        schemaRedoCommands: [],
        afterCommitHandlers: [],
      };

      const committed = yield* await handler.domainWriteTransaction.execute(
        context,
        async (txContext) => {
          const persistResult = await handler.executePasteStream(
            txContext,
            tableForPaste,
            executableUpdateOperations,
            executableCreateOperations,
            pluginExecution,
            command.typecast,
            editableColumns,
            scopedCreateColumns,
            eventData,
            batchMutation,
            plannedColumnExpansion
          );
          if (persistResult.isErr()) {
            return err(persistResult.error);
          }
          const tableForWrite = persistResult.value;
          return ok(
            domainWrite.fromEvents(
              eventData,
              handler.buildPasteDomainEvents(tableForWrite, eventData, batchMutation),
              { tables: [tableForWrite] }
            )
          );
        }
      );
      const persistedEventData = committed.value;

      const buildUpdateCommand = (recordId: string, fields: Record<string, unknown>) =>
        createUndoRedoCommand('UpdateRecord', {
          tableId: persistedTable.id().toString(),
          recordId,
          fields,
          fieldKeyType: 'id',
          typecast: false,
        });

      const undoCommands: UndoRedoCommandLeafData[] = [];
      const redoCommands: UndoRedoCommandLeafData[] = [];

      if (persistedEventData.createdRecords.length > 0) {
        undoCommands.push(
          createUndoRedoCommand('DeleteRecords', {
            tableId: persistedTable.id().toString(),
            recordIds: persistedEventData.createdRecords.map((record) => record.recordId),
          })
        );
      }

      if (persistedEventData.updates.length > 0) {
        for (const update of persistedEventData.updates) {
          const fields: Record<string, unknown> = {};
          for (const change of update.changes) {
            fields[change.fieldId] = change.oldValue;
          }
          undoCommands.push(buildUpdateCommand(update.recordId, fields));
        }
      }

      if (persistedEventData.updates.length > 0) {
        for (const update of persistedEventData.updates) {
          const fields: Record<string, unknown> = {};
          for (const change of update.changes) {
            fields[change.fieldId] = change.newValue;
          }
          redoCommands.push(buildUpdateCommand(update.recordId, fields));
        }
      }

      if (persistedEventData.createdRecords.length > 0) {
        const restoreRecords = persistedEventData.createdRecords.map((record) => {
          const fields: Record<string, unknown> = {};
          for (const field of record.fields) {
            fields[field.fieldId] = field.value;
          }
          return {
            recordId: record.recordId,
            fields,
            orders: record.orders,
          };
        });

        redoCommands.push(
          createUndoRedoCommand('RestoreRecords', {
            tableId: persistedTable.id().toString(),
            records: restoreRecords,
          })
        );
      }

      if (undoCommands.length > 0 || redoCommands.length > 0) {
        yield* await handler.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          persistedTable.id(),
          {
            undoCommand: composeUndoRedoCommands([
              ...undoCommands,
              ...persistedEventData.schemaUndoCommands,
            ]),
            redoCommand: composeUndoRedoCommands([
              ...persistedEventData.schemaRedoCommands,
              ...redoCommands,
            ]),
          }
        );
      }
      await pluginExecution.afterCommit();
      for (const afterCommitHandler of persistedEventData.afterCommitHandlers) {
        await afterCommitHandler();
      }

      return ok({
        updatedCount: persistedEventData.updatedCount,
        createdCount: persistedEventData.createdRecords.length,
        createdRecordIds: persistedEventData.createdRecords.map((r) => r.recordId),
      });
    });
  }

  private async resolvePasteReadScope(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    command: PasteCommand
  ): Promise<Result<RecordQueryPluginScope | undefined, DomainError>> {
    if (!this.recordQueryPluginRunner) {
      return ok(undefined);
    }
    const prepared = await this.recordQueryPluginRunner.prepare({
      kind: RecordQueryOperationKind.list,
      executionContext: context,
      table,
      payload: {
        viewId: command.viewId.toString(),
        ignoreViewQuery: command.ignoreViewQuery,
        projectionFieldIds: command.projection,
      },
    });
    if (prepared.isErr()) {
      return err(prepared.error);
    }
    const guardResult = await prepared.value.guard();
    if (guardResult.isErr()) {
      return err(guardResult.error);
    }
    return prepared.value.getScope();
  }

  protected async planColumnExpansion(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    params: {
      numColsToExpand: number;
      sourceFields?: ReadonlyArray<SourceFieldMeta>;
    }
  ): Promise<Result<PlannedColumnExpansion, DomainError>> {
    if (params.numColsToExpand <= 0) {
      return ok({
        table,
        newFieldIds: [],
        apply: async () => ok({ table, events: [], postPersistEvents: [] }),
        afterCommit: async () => undefined,
      });
    }
    const prepared = await this.pastePreparationService.prepareColumnExpansion(context, table, {
      fieldInputs: this.pastePreparationService.prepareColumnExpansionInputs({
        columnsToExpand: params.numColsToExpand,
        sourceFields: params.sourceFields,
      }),
    });
    if (prepared.isErr()) return err(prepared.error);
    return this.toPlannedColumnExpansion(context, prepared.value);
  }

  private async toPlannedColumnExpansion(
    context: ExecutionContextPort.IExecutionContext,
    columnExpansion: PasteColumnExpansion
  ): Promise<Result<PlannedColumnExpansion, DomainError>> {
    const handler = this;
    return safeTry<PlannedColumnExpansion, DomainError>(async function* () {
      const applyFields = (current: Table) =>
        current.update((mutator) => {
          let next = mutator;
          for (const field of columnExpansion.newFields) {
            next = next.addField(field, { foreignTables: columnExpansion.foreignTables });
          }
          return next;
        });
      const domainContext = ExecutionContextPort.getDomainContext(context);
      const plannedSideEffects = yield* collectFieldCreationSideEffects(
        columnExpansion.projectedTable,
        columnExpansion.newFields,
        columnExpansion.foreignTables,
        domainContext
      );
      const sideEffectPluginExecution = yield* await prepareFieldOperationSideEffectPlugins({
        runner: handler.fieldOperationPluginRunner,
        executionContext: context,
        sourceOperation: FieldOperationKind.create,
        sourceTable: columnExpansion.originalTable,
        foreignTables: columnExpansion.foreignTables,
        domainContext,
        sideEffects: plannedSideEffects,
      });
      yield* await sideEffectPluginExecution.guard();
      const linkTitleTableState = new Map<string, Table>();

      return ok({
        table: columnExpansion.projectedTable,
        newFieldIds: columnExpansion.newFields.map((field) => field.id()),
        linkTitleTableState,
        afterCommit: () => sideEffectPluginExecution.afterCommit(),
        apply: async (transactionContext: ExecutionContextPort.IExecutionContext) => {
          const result = await handler.tableUpdateFlow.execute(
            transactionContext,
            { table: columnExpansion.originalTable },
            applyFields,
            {
              publishEvents: false,
              hooks: {
                prepare: async (currentContext) => {
                  const beforePersistResult =
                    await sideEffectPluginExecution.beforePersist(currentContext);
                  return beforePersistResult.map(() => []);
                },
                afterPersist: async (currentContext, updatedTable) =>
                  safeTry<ReadonlyArray<IDomainEvent>, DomainError>(async function* () {
                    if (columnExpansion.newFields.length === 0) return ok([]);
                    const sideEffectResult =
                      yield* await handler.fieldCreationSideEffectService.execute(currentContext, {
                        table: updatedTable,
                        fields: columnExpansion.newFields,
                        foreignTables: columnExpansion.foreignTables,
                      });
                    // These are current aggregates written by this operation, not a
                    // general pending-table read exemption or the old prepared snapshots.
                    for (const sideEffect of plannedSideEffects) {
                      const tableId = sideEffect.foreignTable.id().toString();
                      const currentTable = sideEffectResult.tableState.get(tableId);
                      if (!currentTable) {
                        return err(
                          domainError.infrastructure({
                            message: 'Foreign link metadata missing after field creation',
                            details: { tableId },
                          })
                        );
                      }
                      linkTitleTableState.set(tableId, currentTable);
                    }
                    return ok(sideEffectResult.events);
                  }),
              },
            }
          );
          if (result.isOk()) {
            const hostId = result.value.table.id().toString();
            // A reciprocal side effect can have already produced a newer host.
            if (!linkTitleTableState.has(hostId)) {
              linkTitleTableState.set(hostId, result.value.table);
            }
          }
          return result;
        },
      });
    });
  }

  /**
   * Generate paste operations by streaming through existing records.
   * Yields update operations for existing records and create operations for new rows.
   * If updateFilterSpec is provided, records are checked in-memory using spec.isSatisfiedBy();
   * only records that satisfy the spec will be updated.
   */
  protected async *generatePasteOperations(
    existingRecordsStream: AsyncIterable<Result<TableRecordReadModel, DomainError>>,
    content: ReadonlyArray<ReadonlyArray<unknown>>,
    table: Table,
    updateFilterSpec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ): AsyncIterable<Result<PasteOperation, DomainError>> {
    let rowIndex = 0;

    // Stream through existing records - generate update operations
    for await (const recordResult of existingRecordsStream) {
      if (recordResult.isErr()) {
        yield err(recordResult.error);
        return;
      }

      if (rowIndex >= content.length) break;

      const readModel = recordResult.value;

      // Check if this record is allowed to be updated using in-memory spec evaluation
      let canUpdate = true;
      if (updateFilterSpec) {
        const tableRecordResult = toTableRecord(table, readModel);
        if (tableRecordResult.isErr()) {
          yield err(tableRecordResult.error);
          return;
        }
        canUpdate = updateFilterSpec.isSatisfiedBy(tableRecordResult.value);
      }

      if (canUpdate) {
        yield ok({
          type: 'update' as const,
          existingRecord: readModel,
          rowData: content[rowIndex]!,
          editableColumns: undefined,
        });
      }
      // Always increment rowIndex to consume the content row (even if skipping update)
      rowIndex++;
    }

    // Generate create operations for remaining rows
    for (; rowIndex < content.length; rowIndex++) {
      yield ok({
        type: 'create' as const,
        rowData: content[rowIndex]!,
      });
    }
  }

  protected async collectPasteOperations(
    operationsStream: AsyncIterable<Result<PasteOperation, DomainError>>
  ): Promise<Result<CollectedPasteOperations, DomainError>> {
    const updateOperations: UpdateOperation[] = [];
    const createOperations: CreateOperation[] = [];

    for await (const opResult of operationsStream) {
      if (opResult.isErr()) {
        return err(opResult.error);
      }

      if (opResult.value.type === 'update') {
        updateOperations.push(opResult.value);
      } else {
        createOperations.push(opResult.value);
      }
    }

    return ok({ updateOperations, createOperations });
  }

  protected buildPastePluginPayload(
    typecast: boolean,
    // Columns shared by the entire update side of the paste request before per-record scoping.
    updateColumns: ReadonlyArray<EditableColumn>,
    // Columns that remain createable after plugin scoping and field expansion allowances.
    createColumns: ReadonlyArray<EditableColumn>,
    updateOperations: ReadonlyArray<UpdateOperation>,
    createOperations: ReadonlyArray<CreateOperation>,
    newRecordFieldValues?: ReadonlyMap<string, unknown>
  ): Result<
    {
      readonly editableFieldIds: ReadonlyArray<FieldId>;
      readonly updateRecordIds: ReadonlyArray<RecordId>;
      readonly updateRecordsFieldValues: ReadonlyArray<ReadonlyMap<string, unknown>>;
      readonly createRecordsFieldValues: ReadonlyArray<ReadonlyMap<string, unknown>>;
      readonly typecast: boolean;
      readonly updateRecordCount: number;
      readonly createRecordCount: number;
      readonly recordCount: number;
    },
    DomainError
  > {
    const updateRecordIds: RecordId[] = [];
    const updateRecordsFieldValues: ReadonlyMap<string, unknown>[] = [];

    for (const operation of updateOperations) {
      const recordIdResult = RecordId.create(operation.existingRecord.id);
      if (recordIdResult.isErr()) {
        return err(recordIdResult.error);
      }
      updateRecordIds.push(recordIdResult.value);
      const operationEditableColumns = operation.editableColumns ?? updateColumns;
      updateRecordsFieldValues.push(
        this.rowDataToFieldValues(operation.rowData, operationEditableColumns)
      );
    }

    const editableFieldIds = new Map<string, FieldId>();
    for (const operation of updateOperations) {
      for (const column of operation.editableColumns ?? updateColumns) {
        editableFieldIds.set(column.fieldId.toString(), column.fieldId);
      }
    }
    for (const column of createColumns) {
      editableFieldIds.set(column.fieldId.toString(), column.fieldId);
    }

    return ok({
      editableFieldIds: [...editableFieldIds.values()],
      updateRecordIds,
      updateRecordsFieldValues,
      createRecordsFieldValues: createOperations.map((operation) =>
        this.withNewRecordFields(
          newRecordFieldValues,
          this.rowDataToFieldValues(operation.rowData, createColumns)
        )
      ),
      typecast,
      updateRecordCount: updateOperations.length,
      createRecordCount: createOperations.length,
      recordCount: updateOperations.length + createOperations.length,
    });
  }

  protected rowDataToFieldValues(
    rowData: ReadonlyArray<unknown>,
    editableColumns: ReadonlyArray<EditableColumn>
  ): ReadonlyMap<string, unknown> {
    const fieldValues = new Map<string, unknown>();
    for (const column of editableColumns) {
      fieldValues.set(column.fieldId.toString(), rowData[column.columnIndex] ?? null);
    }
    return fieldValues;
  }

  protected withNewRecordFields(
    newRecordFieldValues: ReadonlyMap<string, unknown> | undefined,
    pastedFieldValues: ReadonlyMap<string, unknown>
  ): ReadonlyMap<string, unknown> {
    if (!newRecordFieldValues) return pastedFieldValues;
    return new Map([...newRecordFieldValues, ...pastedFieldValues]);
  }

  protected reconcilePersistedUpdateEvents(
    eventData: CollectedEventData,
    updateResult: TableRecordRepositoryPort.UpdateManyStreamResult
  ): void {
    const persistedRecords = new Map(
      updateResult.updatedRecords.map((record) => [record.recordId.toString(), record])
    );

    const reconciledUpdates: RecordUpdateDTO[] = [];
    for (const update of eventData.updates) {
      const persistedRecord = persistedRecords.get(update.recordId);
      if (!persistedRecord) {
        continue;
      }

      const changes: RecordFieldChangeDTO[] = [];
      for (const change of update.changes) {
        const oldValue = Object.hasOwn(persistedRecord.oldFieldValues, change.fieldId)
          ? persistedRecord.oldFieldValues[change.fieldId]
          : change.oldValue;
        if (areRecordFieldValuesEqual(oldValue, change.newValue)) {
          continue;
        }
        changes.push({ ...change, oldValue });
      }

      if (changes.length === 0) {
        continue;
      }
      reconciledUpdates.push({
        ...update,
        oldVersion: persistedRecord.oldVersion,
        newVersion: persistedRecord.newVersion,
        changes,
      });
    }
    eventData.updates = reconciledUpdates;
  }

  /**
   * Execute paste operations using streaming.
   * Consumes update/create operations lazily and only keeps the current batch in memory.
   */
  protected async executePasteStream(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    updateOperations: ReadonlyArray<UpdateOperation>,
    createOperations: ReadonlyArray<CreateOperation>,
    pluginExecution: RecordWritePluginExecution,
    typecast: boolean,
    updateColumns: ReadonlyArray<EditableColumn>,
    createColumns: ReadonlyArray<EditableColumn>,
    eventData: CollectedEventData,
    orchestration: IBatchMutationOrchestration,
    plannedColumnExpansion?: PlannedColumnExpansion
  ): Promise<Result<Table, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const tracer = context.tracer;
    const executeSpan = tracer?.startSpan('teable.PasteHandler.executePasteStream');

    try {
      const batchSize = calculateBatchSize(table.getFields().length);
      const operationsStream = (async function* (): AsyncGenerator<
        Result<PasteOperation, DomainError>
      > {
        for (const operation of updateOperations) {
          yield ok(operation);
        }

        for (const operation of createOperations) {
          yield ok(operation);
        }
      })();
      const streamState: PasteOperationStreamState = {
        iterator: operationsStream[Symbol.asyncIterator](),
        tableForMutations: table,
        linkTitleTableState: plannedColumnExpansion?.linkTitleTableState,
        accumulatedSideEffects: [],
        resolvedLinkValues: new Map(),
      };
      let persistedTable = table;

      const beforePersistResult = await pluginExecution.beforePersist(context);
      if (beforePersistResult.isErr()) {
        return err(beforePersistResult.error);
      }

      if (plannedColumnExpansion) {
        const columnExpansionResult = await plannedColumnExpansion.apply(context);
        if (columnExpansionResult.isErr()) {
          return err(columnExpansionResult.error);
        }
        persistedTable = columnExpansionResult.value.table;
        streamState.tableForMutations = persistedTable;
        eventData.tableEvents.push(
          ...columnExpansionResult.value.events,
          ...columnExpansionResult.value.postPersistEvents
        );
        eventData.afterCommitHandlers.push(plannedColumnExpansion.afterCommit);
        const fieldExpansionUndoRedoPlan =
          await handler.recordWriteUndoRedoPlanService.captureCreatedFields(
            context,
            persistedTable,
            plannedColumnExpansion.newFieldIds
          );
        if (fieldExpansionUndoRedoPlan.isErr()) {
          return err(fieldExpansionUndoRedoPlan.error);
        }
        eventData.schemaUndoCommands.push(...fieldExpansionUndoRedoPlan.value.undoCommands);
        eventData.schemaRedoCommands.push(...fieldExpansionUndoRedoPlan.value.redoCommands);
      }
      const scopedPendingTableIds = getOwnedPendingTableIds(persistedTable, plannedColumnExpansion);

      if (updateOperations.length > 0) {
        const updateSpan = tracer?.startSpan('teable.PasteHandler.processUpdates');
        try {
          const updateResult = await handler.tableRecordRepository.updateManyStream(
            context,
            persistedTable,
            handler.createResolvedUpdateBatchStream(
              context,
              streamState,
              typecast,
              updateColumns,
              batchSize,
              eventData
            ),
            { orchestration, scopedPendingTableIds }
          );
          if (updateResult.isErr()) {
            return err(updateResult.error);
          }
          eventData.updatedCount = updateResult.value.totalUpdated;
          handler.reconcilePersistedUpdateEvents(eventData, updateResult.value);
        } finally {
          updateSpan?.end();
        }
      }

      if (createOperations.length > 0) {
        // `insertManyStream` invokes `onBatchInserted` after persisting the yielded batch and
        // keeps `batchIndex` aligned with iterable emission order, so we can safely join
        // per-batch created-record metadata back onto record-order snapshots here.
        const createdRecordBatches: PendingCreatedRecord[][] = [];
        const createSpan = tracer?.startSpan('teable.PasteHandler.processCreates');
        try {
          const createResult = await handler.tableRecordRepository.insertManyStream(
            context,
            persistedTable,
            handler.createRecordBatchStream(
              context,
              streamState,
              typecast,
              createColumns,
              batchSize,
              createdRecordBatches,
              eventData
            ),
            {
              orchestration,
              scopedPendingTableIds,
              onBatchInserted: (progress) => {
                const records = createdRecordBatches[progress.batchIndex] ?? [];
                for (const record of records) {
                  eventData.createdRecords.push({
                    recordId: record.recordId,
                    fields: record.fields,
                    orders: progress.recordOrders?.get(record.recordId),
                  });
                }
              },
            }
          );
          if (createResult.isErr()) {
            return err(createResult.error);
          }
        } finally {
          createSpan?.end();
        }
      }

      if (streamState.accumulatedSideEffects.length > 0) {
        // Capture one before/after field snapshot for the entire paste command so undo/redo
        // reverts select-option schema changes atomically even when multiple batches touched
        // the same field.
        const sideEffectUndoRedoPlan =
          await handler.recordWriteUndoRedoPlanService.captureSelectOptionSideEffects(
            context,
            persistedTable,
            streamState.tableForMutations,
            streamState.accumulatedSideEffects
          );
        if (sideEffectUndoRedoPlan.isErr()) {
          return err(sideEffectUndoRedoPlan.error);
        }
        eventData.schemaUndoCommands.push(...sideEffectUndoRedoPlan.value.undoCommands);
        eventData.schemaRedoCommands.push(...sideEffectUndoRedoPlan.value.redoCommands);
      }

      return ok(streamState.tableForMutations);
    } finally {
      executeSpan?.end();
    }
  }

  protected buildPasteDomainEvents(
    table: Table,
    eventData: CollectedEventData,
    orchestration: IBatchMutationOrchestration
  ): ReadonlyArray<IDomainEvent> {
    const events: IDomainEvent[] = [...eventData.tableEvents];
    if (eventData.updates.length > 0) {
      events.push(
        RecordsBatchUpdated.create({
          tableId: table.id(),
          baseId: table.baseId(),
          updates: eventData.updates,
          source: 'user',
          orchestration,
          auditSource: 'paste',
        })
      );
    }
    if (eventData.createdRecords.length > 0) {
      events.push(
        RecordsBatchCreated.create({
          tableId: table.id(),
          baseId: table.baseId(),
          records: eventData.createdRecords,
          orchestration,
          auditSource: 'paste',
        })
      );
    }
    return events;
  }

  protected async *createResolvedUpdateBatchStream(
    context: ExecutionContextPort.IExecutionContext,
    streamState: PasteOperationStreamState,
    typecast: boolean,
    editableColumns: ReadonlyArray<EditableColumn>,
    batchSize: number,
    eventData: CollectedEventData
  ): AsyncGenerator<Result<TableRecordRepositoryPort.UpdateManyStreamBatchInput, DomainError>> {
    while (true) {
      const operationsResult = await this.readNextUpdateChunk(streamState, batchSize);
      if (operationsResult.isErr()) {
        yield err(operationsResult.error);
        return;
      }

      const updateOperations = operationsResult.value;
      if (!updateOperations) {
        return;
      }
      const batchEditableColumns = updateOperations[0]?.editableColumns ?? editableColumns;

      const sideEffectResult = await this.prepareMutationChunk(
        context,
        streamState,
        updateOperations,
        typecast,
        batchEditableColumns,
        eventData
      );
      if (sideEffectResult.isErr()) {
        yield err(sideEffectResult.error);
        return;
      }

      const batchTable = streamState.tableForMutations;
      const resolvedColumnsResult = this.resolveEditableColumns(batchTable, batchEditableColumns);
      if (resolvedColumnsResult.isErr()) {
        yield err(resolvedColumnsResult.error);
        return;
      }
      const resolvedColumns = resolvedColumnsResult.value;
      const resolvedLinkValueMapResult = await this.resolvePasteLinkAutoCreate(
        context,
        typecast,
        batchTable,
        batchEditableColumns,
        updateOperations.map((operation) => operation.rowData),
        streamState.resolvedLinkValues,
        streamState.linkTitleTableState
      );
      if (resolvedLinkValueMapResult.isErr()) {
        yield err(resolvedLinkValueMapResult.error);
        return;
      }
      this.mergeResolvedLinkValues(
        streamState.resolvedLinkValues,
        resolvedLinkValueMapResult.value.resolvedValues
      );
      eventData.tableEvents.push(...resolvedLinkValueMapResult.value.tableEvents);
      eventData.schemaUndoCommands.push(...resolvedLinkValueMapResult.value.undoCommands);
      eventData.schemaRedoCommands.push(...resolvedLinkValueMapResult.value.redoCommands);
      eventData.afterCommitHandlers.push(...resolvedLinkValueMapResult.value.afterCommitHandlers);

      const linkTitleMapResult = typecast
        ? await this.buildLinkTitleMap(
            context,
            resolvedColumns,
            updateOperations,
            streamState.linkTitleTableState
          )
        : ok(new Map());
      if (linkTitleMapResult.isErr()) {
        yield err(linkTitleMapResult.error);
        return;
      }

      const linkTitleMap = linkTitleMapResult.value;
      const resolvedLinkValueMap = streamState.resolvedLinkValues;
      const updateItems: UpdateRecordItem[] = [];
      const pendingUpdateEvents: PendingUpdateEvent[] = [];

      for (const op of updateOperations) {
        const recordId = RecordId.create(op.existingRecord.id);
        if (recordId.isErr()) {
          yield err(recordId.error);
          return;
        }

        const oldValues = new Map<string, unknown>();
        const fieldValues = this.buildUpdateFieldValues(
          resolvedColumns,
          typecast,
          op.rowData,
          (field, rawValue) => {
            const fieldId = field.id().toString();
            oldValues.set(fieldId, op.existingRecord.fields[fieldId]);
            if (!field.type().equals(FieldType.link())) return rawValue;
            return this.hydrateLinkValue(
              rawValue,
              linkTitleMap.get(fieldId),
              resolvedLinkValueMap.get(fieldId)
            );
          }
        );
        if (fieldValues.size === 0) {
          continue;
        }

        updateItems.push({ recordId: recordId.value, fieldValues });
        pendingUpdateEvents.push({
          recordId: op.existingRecord.id,
          oldVersion: op.existingRecord.version,
          oldValues,
          newValues: fieldValues,
        });
      }

      if (context.sharedUserPasteSkippedIds && updateItems.length) {
        const sharedRows = await this.recordMutationSpecResolver.resolveSharedPasteRows(
          context,
          batchTable.id(),
          updateItems.map(({ fieldValues }) => fieldValues)
        );
        if (sharedRows.isErr()) {
          yield err(sharedRows.error);
          return;
        }
        let writeIndex = 0;
        for (const [index, fieldValues] of sharedRows.value.entries()) {
          if (!fieldValues.size) continue;
          updateItems[writeIndex] = { ...updateItems[index]!, fieldValues };
          pendingUpdateEvents[writeIndex] = {
            ...pendingUpdateEvents[index]!,
            newValues: fieldValues,
          };
          writeIndex++;
        }
        updateItems.length = writeIndex;
        pendingUpdateEvents.length = writeIndex;
      }
      if (updateItems.length === 0) {
        continue;
      }

      let resolvedUpdateIndex = 0;
      for (const batchResult of batchTable.updateRecordsStream(updateItems, { typecast })) {
        if (batchResult.isErr()) {
          yield err(batchResult.error);
          return;
        }

        const resolvedBatchResult = await this.resolveUpdateBatch(
          context,
          batchTable.id(),
          batchResult.value
        );
        if (resolvedBatchResult.isErr()) {
          yield err(resolvedBatchResult.error);
          return;
        }

        const resolvedBatch = resolvedBatchResult.value;
        for (const updateResult of resolvedBatch) {
          const pending = pendingUpdateEvents[resolvedUpdateIndex];
          if (!pending) {
            yield err(
              domainError.unexpected({
                code: 'paste.update.event_mismatch',
                message: 'Failed to map paste update event to resolved record update result',
              })
            );
            return;
          }

          const changes: RecordFieldChangeDTO[] = [];
          const resolvedValues = new Map(
            updateResult.record
              .fields()
              .entries()
              .map((entry) => [entry.fieldId.toString(), entry])
          );
          for (const [fieldIdStr, submittedNewValue] of pending.newValues.entries()) {
            const resolvedEntry = resolvedValues.get(fieldIdStr);
            const newValue = resolvedEntry ? resolvedEntry.value.toValue() : submittedNewValue;
            const oldValue = pending.oldValues.get(fieldIdStr);
            if (areRecordFieldValuesEqual(oldValue, newValue)) {
              continue;
            }
            changes.push({ fieldId: fieldIdStr, oldValue, newValue });
          }

          if (changes.length > 0) {
            eventData.updates.push({
              recordId: pending.recordId,
              oldVersion: pending.oldVersion,
              newVersion: pending.oldVersion + 1,
              changes,
            });
          }
          resolvedUpdateIndex += 1;
        }

        yield ok({
          table: batchTable,
          updates: resolvedBatch,
        });
      }
    }
  }

  protected async *createRecordBatchStream(
    context: ExecutionContextPort.IExecutionContext,
    streamState: PasteOperationStreamState,
    typecast: boolean,
    editableColumns: ReadonlyArray<EditableColumn>,
    batchSize: number,
    createdRecordBatches: PendingCreatedRecord[][],
    eventData: CollectedEventData
  ): AsyncGenerator<TableRecordRepositoryPort.InsertManyStreamBatchInput> {
    // `insertManyStream` consumes raw batch inputs rather than `Result`-wrapped yields, so
    // create-path failures must throw to abort the stream. The update path can yield `err(...)`
    // because `updateManyStream` accepts `Result` batches directly.
    while (true) {
      const operationsResult = await this.readNextCreateChunk(streamState, batchSize);
      if (operationsResult.isErr()) {
        throw operationsResult.error;
      }

      const createOperations = operationsResult.value;
      if (!createOperations) {
        return;
      }

      const sideEffectResult = await this.prepareMutationChunk(
        context,
        streamState,
        createOperations,
        typecast,
        editableColumns,
        eventData
      );
      if (sideEffectResult.isErr()) {
        throw sideEffectResult.error;
      }

      const batchTable = streamState.tableForMutations;
      const resolvedColumnsResult = this.resolveEditableColumns(batchTable, editableColumns);
      if (resolvedColumnsResult.isErr()) {
        throw resolvedColumnsResult.error;
      }
      const resolvedColumns = resolvedColumnsResult.value;
      const resolvedLinkValueMapResult = await this.resolvePasteLinkAutoCreate(
        context,
        typecast,
        batchTable,
        editableColumns,
        createOperations.map((operation) => operation.rowData),
        streamState.resolvedLinkValues,
        streamState.linkTitleTableState
      );
      if (resolvedLinkValueMapResult.isErr()) {
        throw resolvedLinkValueMapResult.error;
      }
      this.mergeResolvedLinkValues(
        streamState.resolvedLinkValues,
        resolvedLinkValueMapResult.value.resolvedValues
      );
      eventData.tableEvents.push(...resolvedLinkValueMapResult.value.tableEvents);
      eventData.schemaUndoCommands.push(...resolvedLinkValueMapResult.value.undoCommands);
      eventData.schemaRedoCommands.push(...resolvedLinkValueMapResult.value.redoCommands);
      eventData.afterCommitHandlers.push(...resolvedLinkValueMapResult.value.afterCommitHandlers);

      const linkTitleMapResult = typecast
        ? await this.buildLinkTitleMap(
            context,
            resolvedColumns,
            createOperations,
            streamState.linkTitleTableState
          )
        : ok(new Map());
      if (linkTitleMapResult.isErr()) {
        throw linkTitleMapResult.error;
      }

      const linkTitleMap = linkTitleMapResult.value;
      const resolvedLinkValueMap = streamState.resolvedLinkValues;
      let createFieldValues: ReadonlyArray<ReadonlyMap<string, unknown>> = createOperations.map(
        (op) =>
          this.buildEditableFieldValues(op.rowData, resolvedColumns, (field, rawValue) => {
            if (!field.type().equals(FieldType.link())) return rawValue;
            const fieldId = field.id().toString();
            return this.hydrateLinkValue(
              rawValue,
              linkTitleMap.get(fieldId),
              resolvedLinkValueMap.get(fieldId)
            );
          })
      );
      if (context.sharedUserPasteSkippedIds) {
        const sharedRows = await this.recordMutationSpecResolver.resolveSharedPasteRows(
          context,
          batchTable.id(),
          createFieldValues
        );
        if (sharedRows.isErr()) throw sharedRows.error;
        createFieldValues = sharedRows.value;
      }
      if (streamState.newRecordFieldValues) {
        createFieldValues = createFieldValues.map((values) =>
          this.withNewRecordFields(streamState.newRecordFieldValues, values)
        );
      }

      const createResult = batchTable.createRecords(createFieldValues, {
        typecast,
        emitRecordCreatedEvents: false,
      });
      if (createResult.isErr()) {
        throw createResult.error;
      }

      const resolvedRecordsResult = await this.recordMutationSpecResolver.resolveCreatedRecords(
        context,
        batchTable.id(),
        createResult.value
      );
      if (resolvedRecordsResult.isErr()) {
        throw resolvedRecordsResult.error;
      }

      const { records } = resolvedRecordsResult.value;
      createdRecordBatches.push(
        records.map((record) => ({
          recordId: record.id().toString(),
          fields: record
            .fields()
            .entries()
            .map((entry) => ({ fieldId: entry.fieldId.toString(), value: entry.value.toValue() })),
        }))
      );

      yield {
        table: batchTable,
        records,
      };
    }
  }

  protected async resolveUpdateBatch(
    context: ExecutionContextPort.IExecutionContext,
    tableId: TableId,
    batch: ReadonlyArray<RecordUpdateResult>
  ): Promise<Result<ReadonlyArray<RecordUpdateResult>, DomainError>> {
    const resolveManyResult = await this.recordMutationSpecResolver.resolveAndReplaceMany(
      context,
      tableId,
      batch.map((updateResult) => updateResult.mutateSpec)
    );
    if (resolveManyResult.isErr()) {
      return err(resolveManyResult.error);
    }

    const resolvedBatch: RecordUpdateResult[] = [];
    for (const [index, updateResult] of batch.entries()) {
      const resolvedSpec = resolveManyResult.value[index] ?? updateResult.mutateSpec;
      const resolvedRecord = resolvedSpec.mutate(updateResult.record);
      if (resolvedRecord.isErr()) {
        return err(resolvedRecord.error);
      }
      resolvedBatch.push(
        RecordUpdateResult.create(
          resolvedRecord.value,
          resolvedSpec,
          updateResult.fieldKeyMapping,
          updateResult.events
        )
      );
    }
    return ok(resolvedBatch);
  }

  protected async readNextUpdateChunk(
    streamState: PasteOperationStreamState,
    batchSize: number
  ): Promise<Result<ReadonlyArray<UpdateOperation> | null, DomainError>> {
    if (streamState.pendingCreateOperation) {
      return ok(null);
    }

    const batch: UpdateOperation[] = [];
    let expectedSignature: string | undefined;

    if (streamState.pendingUpdateOperation) {
      batch.push(streamState.pendingUpdateOperation);
      expectedSignature = this.getEditableColumnSignature(
        streamState.pendingUpdateOperation.editableColumns
      );
      streamState.pendingUpdateOperation = undefined;
    }

    while (batch.length < batchSize) {
      const next = await streamState.iterator.next();
      if (next.done) {
        break;
      }

      if (next.value.isErr()) {
        return err(next.value.error);
      }

      const operation = next.value.value;
      if (operation.type === 'create') {
        streamState.pendingCreateOperation = operation;
        break;
      }

      const signature = this.getEditableColumnSignature(operation.editableColumns);
      if (expectedSignature && signature !== expectedSignature) {
        streamState.pendingUpdateOperation = operation;
        break;
      }

      expectedSignature = signature;
      batch.push(operation);
    }

    return ok(batch.length > 0 ? batch : null);
  }

  protected async readNextCreateChunk(
    streamState: PasteOperationStreamState,
    batchSize: number
  ): Promise<Result<ReadonlyArray<CreateOperation> | null, DomainError>> {
    if (streamState.pendingUpdateOperation) {
      return err(
        domainError.unexpected({
          code: 'paste.create_stream.pending_update',
          message: 'Create stream must not start while update operations are still pending',
        })
      );
    }

    const batch: CreateOperation[] = [];

    if (streamState.pendingCreateOperation) {
      batch.push(streamState.pendingCreateOperation);
      streamState.pendingCreateOperation = undefined;
    }

    while (batch.length < batchSize) {
      const next = await streamState.iterator.next();
      if (next.done) {
        break;
      }

      if (next.value.isErr()) {
        return err(next.value.error);
      }

      const operation = next.value.value;
      if (operation.type === 'update') {
        return err(
          domainError.unexpected({
            code: 'paste.create_stream.unexpected_update',
            message: 'Update operations must not appear after create operations in paste stream',
          })
        );
      }

      batch.push(operation);
    }

    return ok(batch.length > 0 ? batch : null);
  }

  /**
   * Group only contiguous update operations with the same scoped columns. In the worst case,
   * alternating per-record permissions can reduce batching to single-row updates.
   */
  private getEditableColumnSignature(
    editableColumns: ReadonlyArray<EditableColumn> | undefined
  ): string {
    return (editableColumns ?? [])
      .map((column) => `${column.fieldId.toString()}:${column.columnIndex}`)
      .join('|');
  }

  protected async prepareMutationChunk(
    context: ExecutionContextPort.IExecutionContext,
    streamState: PasteOperationStreamState,
    operations: ReadonlyArray<PasteOperation>,
    typecast: boolean,
    editableColumns: ReadonlyArray<EditableColumn>,
    eventData: CollectedEventData
  ): Promise<Result<void, DomainError>> {
    if (operations.length === 0) {
      return ok(undefined);
    }

    const currentTable = streamState.tableForMutations;
    const selectOptionFieldValues = operations.map((operation) => {
      const fieldValues = this.rowDataToFieldValues(operation.rowData, editableColumns);
      return operation.type === 'create'
        ? this.withNewRecordFields(streamState.newRecordFieldValues, fieldValues)
        : fieldValues;
    });

    const sideEffectResult = this.recordWriteSideEffectService.execute(
      context,
      currentTable,
      selectOptionFieldValues,
      typecast
    );
    if (sideEffectResult.isErr()) {
      return err(sideEffectResult.error);
    }

    streamState.tableForMutations = sideEffectResult.value.table;
    if (sideEffectResult.value.effects.length > 0) {
      streamState.accumulatedSideEffects.push(...sideEffectResult.value.effects);
    }

    const tableUpdateSpec = sideEffectResult.value.updateResult;
    if (!tableUpdateSpec) {
      return ok(undefined);
    }

    const tableUpdateResult = await this.tableUpdateFlow.execute(
      context,
      { table: currentTable },
      () => ok(tableUpdateSpec),
      { publishEvents: false }
    );
    if (tableUpdateResult.isErr()) {
      return err(tableUpdateResult.error);
    }

    streamState.tableForMutations = tableUpdateResult.value.table;
    eventData.tableEvents.push(...tableUpdateResult.value.events);
    return ok(undefined);
  }

  protected resolveEditableColumns(
    table: Table,
    editableColumns: ReadonlyArray<EditableColumn>
  ): Result<ReadonlyArray<ResolvedEditableColumn>, DomainError> {
    const resolvedColumns: ResolvedEditableColumn[] = [];
    for (const column of editableColumns) {
      const fieldResult = table.getField((field) => field.id().equals(column.fieldId));
      if (fieldResult.isErr()) {
        return err(fieldResult.error);
      }
      resolvedColumns.push({ field: fieldResult.value, columnIndex: column.columnIndex });
    }
    return ok(resolvedColumns);
  }

  protected buildEditableFieldValues(
    rowData: ReadonlyArray<unknown>,
    editableColumns: ReadonlyArray<ResolvedEditableColumn>,
    transform: (field: Field, rawValue: unknown) => unknown
  ): Map<string, unknown> {
    const fieldValues = new Map<string, unknown>();
    for (const column of editableColumns) {
      const fieldId = column.field.id().toString();
      const rawValue = rowData[column.columnIndex] ?? null;
      fieldValues.set(fieldId, transform(column.field, rawValue));
    }
    return fieldValues;
  }

  protected buildUpdateFieldValues(
    editableColumns: ReadonlyArray<ResolvedEditableColumn>,
    typecast: boolean,
    rowData: ReadonlyArray<unknown>,
    transform: (field: Field, rawValue: unknown) => unknown
  ): Map<string, unknown> {
    const fieldValues = new Map<string, unknown>();
    for (const column of editableColumns) {
      const fieldId = column.field.id().toString();
      const rawValue = rowData[column.columnIndex] ?? null;
      if (this.shouldSkipPreventedSelectUpdate(column.field, rawValue, typecast)) {
        continue;
      }
      fieldValues.set(fieldId, transform(column.field, rawValue));
    }
    return fieldValues;
  }

  protected shouldSkipPreventedSelectUpdate(
    field: Field,
    rawValue: unknown,
    typecast: boolean
  ): boolean {
    if (!typecast || rawValue == null) {
      return false;
    }

    const fieldType = field.type();
    const isSingleSelect = fieldType.equals(FieldType.singleSelect());
    const isMultipleSelect = fieldType.equals(FieldType.multipleSelect());
    if (!isSingleSelect && !isMultipleSelect) {
      return false;
    }

    const selectField = field as SingleSelectField | MultipleSelectField;
    if (!selectField.preventAutoNewOptions().toBoolean()) {
      return false;
    }

    const validValues = new Set(
      selectField.selectOptions().map((option) => option.name().toString())
    );

    if (isSingleSelect) {
      const candidate = normalizeCellDisplayValue(rawValue);
      return candidate != null && !validValues.has(candidate);
    }

    const candidates = splitSelectTypecastValues(rawValue);
    return candidates.length > 0 && candidates.some((candidate) => !validValues.has(candidate));
  }

  protected async resolvePasteLinkAutoCreate(
    context: ExecutionContextPort.IExecutionContext,
    typecast: boolean,
    table: Table,
    editableColumns: ReadonlyArray<EditableColumn>,
    rowDataList: ReadonlyArray<ReadonlyArray<unknown>>,
    existingResolvedValues: ResolvedLinkValueLookupMap,
    linkTitleTableState?: ReadonlyMap<string, Table>
  ): Promise<Result<IPasteLinkAutoResolveResult, DomainError>> {
    if (!typecast) {
      return ok(this.createEmptyPasteLinkAutoResolveResult());
    }

    return this.pasteLinkAutoResolveService.resolve(context, {
      table,
      editableColumns,
      rowDataList,
      existingResolvedValues,
      linkTitleTableState,
    });
  }

  protected createEmptyPasteLinkAutoResolveResult(): IPasteLinkAutoResolveResult {
    return {
      resolvedValues: new Map(),
      tableEvents: [],
      undoCommands: [],
      redoCommands: [],
      afterCommitHandlers: [],
    };
  }

  protected mergeResolvedLinkValues(
    target: ResolvedLinkValueLookupMap,
    source: ResolvedLinkValueLookupMap
  ): void {
    for (const [fieldId, valueMap] of source.entries()) {
      const existing = target.get(fieldId);
      if (existing) {
        valueMap.forEach((value, title) => existing.set(title, value));
      } else {
        target.set(fieldId, new Map(valueMap));
      }
    }
  }

  protected hydrateLinkValue(
    value: unknown,
    linkTitleMap: Map<string, string> | undefined,
    resolvedLinkValueMap?: ResolvedLinkValueMap
  ): unknown {
    if (value == null) {
      return value;
    }

    const hydrateItem = (item: unknown): unknown => {
      if (typeof item === 'string') {
        const normalized = item.trim();
        if (!normalized) {
          return item;
        }
        const resolvedLink = resolvedLinkValueMap?.get(normalized);
        if (resolvedLink) {
          return resolvedLink.title
            ? { id: resolvedLink.id, title: resolvedLink.title }
            : { id: resolvedLink.id };
        }
        if (!normalized.startsWith('rec')) return item;
        const title = linkTitleMap?.get(normalized);
        return title ? { id: normalized, title } : { id: normalized };
      }

      if (typeof item === 'object' && item !== null && 'id' in item) {
        const recordId = String((item as { id?: unknown }).id ?? '');
        const existingTitle = (item as { title?: unknown }).title;
        const title =
          typeof existingTitle === 'string'
            ? existingTitle
            : (linkTitleMap?.get(recordId) ?? undefined);
        return title ? { ...(item as Record<string, unknown>), id: recordId, title } : item;
      }

      return item;
    };

    if (typeof value === 'string') {
      const tokens = value
        .split(',')
        .map((token) => token.trim())
        .filter(Boolean);
      if (tokens.length === 0) {
        return value;
      }
      const hydratedTokens = tokens.map((token) => hydrateItem(token));
      const allResolved = hydratedTokens.every(
        (item) => typeof item === 'object' && item !== null && 'id' in item
      );
      if (!allResolved) {
        return value;
      }
      if (tokens.length === 1) {
        return hydratedTokens[0];
      }
      return hydratedTokens;
    }

    if (Array.isArray(value)) {
      const hydratedItems = value.map((item) => hydrateItem(item));
      const allResolved = hydratedItems.every(
        (item) => typeof item === 'object' && item !== null && 'id' in item
      );
      return allResolved ? hydratedItems : value;
    }

    return hydrateItem(value);
  }

  protected async buildLinkTitleMap(
    context: ExecutionContextPort.IExecutionContext,
    editableColumns: ReadonlyArray<ResolvedEditableColumn>,
    operations: ReadonlyArray<PasteOperation>,
    linkTitleTableState?: ReadonlyMap<string, Table>
  ): Promise<Result<LinkTitleMap, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const tracer = context.tracer;
    const span = tracer?.startSpan('teable.PasteHandler.buildLinkTitleMap.inner');
    try {
      return await safeTry<LinkTitleMap, DomainError>(async function* () {
        const linkFields = new Map<string, LinkField>();
        for (const column of editableColumns) {
          const field = column.field;
          if (field.type().equals(FieldType.link())) {
            linkFields.set(field.id().toString(), field as LinkField);
          }
        }

        if (linkFields.size === 0) {
          return ok(new Map());
        }

        const idsByField = new Map<string, Set<string>>();
        for (const op of operations) {
          for (const column of editableColumns) {
            const fieldIdStr = column.field.id().toString();
            if (!linkFields.has(fieldIdStr)) continue;
            const ids = handler.extractLinkIds(op.rowData[column.columnIndex]);
            if (ids.length === 0) continue;
            const set = idsByField.get(fieldIdStr) ?? new Set<string>();
            ids.forEach((id) => set.add(id));
            idsByField.set(fieldIdStr, set);
          }
        }

        if (idsByField.size === 0) {
          return ok(new Map());
        }

        const result = new Map<string, Map<string, string>>();

        for (const [fieldId, ids] of idsByField) {
          const linkField = linkFields.get(fieldId);
          if (!linkField) continue;

          const loadForeignSpan = tracer?.startSpan('teable.PasteHandler.loadForeignTable');
          let foreignTable: Table;
          try {
            foreignTable =
              linkTitleTableState?.get(linkField.foreignTableId().toString()) ??
              (yield* await handler.tableQueryService.getById(context, linkField.foreignTableId()));
          } finally {
            loadForeignSpan?.end();
          }

          const primaryFieldId = foreignTable.primaryFieldId().toString();

          const validRecordIds: RecordId[] = [];
          for (const rawId of ids) {
            const recordIdResult = RecordId.create(rawId);
            if (recordIdResult.isOk()) {
              validRecordIds.push(recordIdResult.value);
            }
          }

          if (validRecordIds.length === 0) {
            continue;
          }

          const spec = RecordByIdsSpec.create(validRecordIds);

          const loadRecordsSpan = tracer?.startSpan('teable.PasteHandler.loadForeignRecords');
          let recordsResult: TableRecordQueryRepositoryPort.ITableRecordQueryResult;
          try {
            recordsResult = yield* await handler.tableRecordQueryRepository.find(
              context,
              foreignTable,
              spec,
              { mode: 'stored' }
            );
          } finally {
            loadRecordsSpan?.end();
          }

          const idToTitle = new Map<string, string>();
          for (const record of recordsResult.records) {
            if (!ids.has(record.id)) continue;
            const title = record.fields[primaryFieldId];
            if (title !== null && title !== undefined) {
              idToTitle.set(record.id, String(title));
            }
          }

          if (idToTitle.size > 0) {
            result.set(fieldId, idToTitle);
          }
        }

        return ok(result);
      });
    } finally {
      span?.end();
    }
  }

  protected extractLinkIds(value: unknown): string[] {
    if (value == null) return [];

    const values = Array.isArray(value) ? value : [value];
    const ids: string[] = [];

    for (const item of values) {
      if (typeof item === 'string') {
        const tokens = item
          .split(',')
          .map((token) => token.trim())
          .filter(Boolean)
          .filter((token) => token.startsWith('rec'));
        ids.push(...tokens);
        continue;
      }

      if (typeof item === 'object' && item !== null && 'id' in item) {
        const recordId = (item as { id?: unknown }).id;
        if (recordId) {
          ids.push(String(recordId));
        }
      }
    }

    return ids;
  }
}

@injectable()
export class PasteStreamApplicationService extends PasteHandler {
  createStream(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteStreamCommandLike
  ): AsyncIterable<PasteStreamEvent> {
    const queue = new AsyncIterableQueue<PasteStreamEvent>({
      maxBufferedItems: MAX_PASTE_STREAM_BUFFERED_EVENTS,
    });
    void this.runPasteStream(context, command, queue);
    return queue;
  }

  private async runPasteStream(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteStreamCommandLike,
    queue: AsyncIterableQueue<PasteStreamEvent>
  ) {
    try {
      const result = await this.withPasteWriteCoordination(context, command, async () => {
        await this.runCoordinatedPasteStream(context, command, queue);
        return ok(undefined);
      });
      if (result.isErr())
        queue.push(
          this.createErrorEvent(result.error, {
            phase: 'preparing',
            batchIndex: -1,
            totalCount: 0,
            processedCount: 0,
            updatedCount: 0,
            createdCount: 0,
            recordIds: [],
          })
        );
    } finally {
      queue.close();
    }
  }

  private async runCoordinatedPasteStream(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteStreamCommandLike,
    queue: AsyncIterableQueue<PasteStreamEvent>
  ) {
    queue.push(this.createProgressEvent('preparing', 0, 0, 0, 0, -1, 0));

    try {
      const planResult = await this.preparePasteStreamPlan(context, command);
      if (planResult.isErr()) {
        queue.push(
          this.createErrorEvent(planResult.error, {
            phase: 'preparing',
            batchIndex: -1,
            totalCount: 0,
            processedCount: 0,
            updatedCount: 0,
            createdCount: 0,
            recordIds: [],
          })
        );
        return;
      }

      const plan = planResult.value;
      queue.push(this.createProgressEvent('preparing', plan.totalCount, 0, 0, 0, -1, 0));

      if (!plan.totalCount) {
        queue.push(
          this.createDoneEvent(
            {
              totalCount: 0,
              processedCount: 0,
              updatedCount: 0,
              createdCount: 0,
              createdRecordIds: [],
            },
            0
          )
        );
        return;
      }

      const operationId = context.requestId ?? generateUuid();
      const operationPluginExecutionResult = await this.recordWritePluginRunner.prepare({
        kind: RecordWriteOperationKind.paste,
        executionContext: context,
        table: plan.persistedTable,
        payload: this.buildOperationPastePluginPayload(
          plan.typecast,
          this.getOperationEditableFieldIds(plan),
          plan.updateRecordCount,
          plan.createRecordCount
        ),
        orchestration: {
          mode: 'stream',
          scope: 'operation',
          operationId,
          totalRecordCount: plan.totalCount,
          totalChunkCount: plan.totalChunkCount,
        },
        isTransactionBound: false,
      });
      if (operationPluginExecutionResult.isErr()) {
        queue.push(
          this.createErrorEvent(operationPluginExecutionResult.error, {
            phase: 'guarding',
            batchIndex: -1,
            totalCount: plan.totalCount,
            processedCount: 0,
            updatedCount: 0,
            createdCount: 0,
            recordIds: [],
          })
        );
        return;
      }
      const operationPluginExecution = operationPluginExecutionResult.value;
      const operationGuardResult = await operationPluginExecution.guard();
      if (operationGuardResult.isErr()) {
        queue.push(
          this.createErrorEvent(operationGuardResult.error, {
            phase: 'guarding',
            batchIndex: -1,
            totalCount: plan.totalCount,
            processedCount: 0,
            updatedCount: 0,
            createdCount: 0,
            recordIds: [],
          })
        );
        return;
      }

      let currentTable = plan.tableForPaste;
      let pendingColumnExpansion = plan.plannedColumnExpansion;
      let processedCount = 0;
      let updatedCount = 0;
      let createdCount = 0;
      const createdRecordIds: string[] = [];
      const iterator = plan.operationsStream[Symbol.asyncIterator]();
      let batchIndex = 0;
      let previousPluginExecution = operationPluginExecution;
      const undoGroup = { groupId: operationId, attempted: false };

      for (;;) {
        const chunkResult = await this.readNextOperationChunk(iterator, plan.batchSize);
        if (chunkResult.isErr()) {
          queue.push(
            this.createErrorEvent(chunkResult.error, {
              phase: 'pasting',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: [],
            })
          );
          break;
        }

        const operations = chunkResult.value;
        if (!operations) {
          break;
        }

        const chunkPluginPayloadResult = this.buildPastePluginPayload(
          plan.typecast,
          plan.editableColumns,
          plan.editableColumns,
          operations.filter(
            (operation): operation is UpdateOperation => operation.type === 'update'
          ),
          operations.filter(
            (operation): operation is CreateOperation => operation.type === 'create'
          ),
          plan.newRecordFieldValues
        );
        if (chunkPluginPayloadResult.isErr()) {
          queue.push(
            this.createErrorEvent(chunkPluginPayloadResult.error, {
              phase: 'guarding',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: [],
            })
          );
          batchIndex += 1;
          continue;
        }

        const chunkPluginExecutionResult = await this.recordWritePluginRunner.prepare(
          {
            kind: RecordWriteOperationKind.paste,
            executionContext: context,
            table: currentTable,
            payload: chunkPluginPayloadResult.value,
            orchestration: {
              mode: 'stream',
              scope: 'chunk',
              operationId,
              totalRecordCount: plan.totalCount,
              totalChunkCount: plan.totalChunkCount,
              chunkIndex: batchIndex,
            },
            isTransactionBound: false,
          },
          { previousExecution: previousPluginExecution }
        );
        if (chunkPluginExecutionResult.isErr()) {
          queue.push(
            this.createErrorEvent(chunkPluginExecutionResult.error, {
              phase: 'guarding',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: chunkPluginPayloadResult.value.updateRecordIds.map((recordId) =>
                recordId.toString()
              ),
            })
          );
          batchIndex += 1;
          continue;
        }

        const guardResult = await chunkPluginExecutionResult.value.guard();
        if (guardResult.isErr()) {
          queue.push(
            this.createErrorEvent(guardResult.error, {
              phase: 'guarding',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: chunkPluginPayloadResult.value.updateRecordIds.map((recordId) =>
                recordId.toString()
              ),
            })
          );
          batchIndex += 1;
          continue;
        }
        previousPluginExecution = chunkPluginExecutionResult.value;

        const chunkPersistResult = await this.executePasteChunk(context, {
          table: currentTable,
          persistedTable: plan.persistedTable,
          editableColumns: plan.editableColumns,
          operations,
          typecast: plan.typecast,
          pluginExecution: chunkPluginExecutionResult.value,
          batchMutation: {
            operationId,
            groupId: operationId,
            totalRecordCount: plan.totalCount,
            totalChunkCount: plan.totalChunkCount,
            chunkIndex: batchIndex,
            scope: 'chunk',
          },
          plannedColumnExpansion: pendingColumnExpansion,
          expandedFieldIds: plan.plannedColumnExpansion?.newFieldIds,
          linkTitleTableState: pendingColumnExpansion?.linkTitleTableState,
          newRecordFieldValues: plan.newRecordFieldValues,
        });
        if (chunkPersistResult.isErr()) {
          queue.push(
            this.createErrorEvent(chunkPersistResult.error, {
              phase: 'pasting',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: chunkPluginPayloadResult.value.updateRecordIds.map((recordId) =>
                recordId.toString()
              ),
            })
          );
          return;
        }

        pendingColumnExpansion = undefined;
        currentTable = chunkPersistResult.value.table;
        processedCount += operations.length;
        updatedCount += chunkPersistResult.value.updatedCount;
        createdCount += chunkPersistResult.value.createdCount;
        createdRecordIds.push(...chunkPersistResult.value.createdRecordIds);
        queue.push(
          this.createProgressEvent(
            'pasting',
            plan.totalCount,
            processedCount,
            updatedCount,
            createdCount,
            batchIndex,
            operations.length
          )
        );

        const undoRedoResult = await this.recordPasteChunkUndoRedoEntry(
          context,
          plan.persistedTable,
          chunkPersistResult.value.eventData,
          undoGroup
        );
        if (undoRedoResult.isErr()) {
          queue.push(
            this.createErrorEvent(undoRedoResult.error, {
              phase: 'finalizing',
              batchIndex,
              totalCount: plan.totalCount,
              processedCount,
              updatedCount,
              createdCount,
              recordIds: [],
            })
          );
        }

        await chunkPluginExecutionResult.value.afterCommit();
        for (const afterCommitHandler of chunkPersistResult.value.eventData.afterCommitHandlers) {
          await afterCommitHandler();
        }
        batchIndex += 1;
      }

      queue.push(
        this.createDoneEvent(
          {
            totalCount: plan.totalCount,
            processedCount,
            updatedCount,
            createdCount,
            createdRecordIds,
          },
          plan.totalCount
        )
      );
    } catch (error) {
      queue.push(
        this.createErrorEvent(
          domainError.fromUnknown(error, {
            code: 'paste_stream.failed',
          }),
          {
            phase: 'pasting',
            batchIndex: -1,
            totalCount: 0,
            processedCount: 0,
            updatedCount: 0,
            createdCount: 0,
            recordIds: [],
          }
        )
      );
    }
  }

  private async preparePasteStreamPlan(
    context: ExecutionContextPort.IExecutionContext,
    command: PasteStreamCommandLike
  ): Promise<Result<PreparedPasteStreamPlan, DomainError>> {
    const persistedTableResult = await this.tableQueryService.getById(context, command.tableId);
    if (persistedTableResult.isErr()) {
      return err(persistedTableResult.error);
    }
    const persistedTable = persistedTableResult.value;
    let tableForPaste = persistedTable;

    let orderedFieldIds = persistedTable.getOrderedVisibleFieldIds(command.viewId.toString(), {
      projection: command.projection,
    });
    if (orderedFieldIds.isErr()) {
      return err(orderedFieldIds.error);
    }

    const viewResult = persistedTable.getView(command.viewId);
    if (viewResult.isErr()) {
      return err(viewResult.error);
    }
    const viewDefaultsResult = viewResult.value.queryDefaults();
    if (viewDefaultsResult.isErr()) {
      return err(viewDefaultsResult.error);
    }

    const mergedDefaults = viewDefaultsResult.value.merge({
      filter: command.filter,
      sort: command.sort,
      group: command.groupBy,
    });
    const effectiveFilter = command.ignoreViewQuery
      ? (command.filter ?? undefined)
      : mergedDefaults.filter();
    const effectiveSort = command.ignoreViewQuery
      ? (command.sort ?? undefined)
      : mergedDefaults.sort();

    const actorResolvedFilter = replaceCurrentUserTagInFilter(
      persistedTable,
      effectiveFilter,
      context.actorId.toString()
    );
    const filterSpecResult = buildSanitizedRecordConditionSpec(persistedTable, actorResolvedFilter);
    if (filterSpecResult.isErr()) {
      return err(filterSpecResult.error);
    }
    const filterSpec = filterSpecResult.value;
    const excludedTargetRecordIdsResult = this.parseTargetRecordIdSet(
      command.excludedTargetRecordIds
    );
    if (excludedTargetRecordIdsResult.isErr()) {
      return err(excludedTargetRecordIdsResult.error);
    }
    const excludedTargetRecordIds = excludedTargetRecordIdsResult.value;

    const visibleRowSearch = resolveVisibleRowSearch(command.search, orderedFieldIds.value);

    const shouldCountTargetRows =
      command.rangeType === 'columns' ||
      command.rangeType === 'rows' ||
      command.targetRecordIds !== undefined;
    let totalRows = 0;
    if (shouldCountTargetRows) {
      const limitResult = PageLimit.create(1);
      if (limitResult.isOk()) {
        const pagination = OffsetPagination.create(limitResult.value, PageOffset.zero());
        const countResult = await this.tableRecordQueryRepository.find(
          context,
          persistedTable,
          filterSpec,
          { mode: 'stored', pagination, search: visibleRowSearch, includeTotal: true }
        );
        if (countResult.isErr()) {
          return err(countResult.error);
        }
        totalRows = countResult.value.total;
      }
    }

    const normalizedRanges = command.normalizeRanges(totalRows, orderedFieldIds.value.length);
    const [[rangeStartCol, startRow], [endCol, endRow]] = normalizedRanges;
    const explicitTargetFieldIdsResult = this.parseTargetFieldIds(command.targetFieldIds);
    if (explicitTargetFieldIdsResult.isErr()) {
      return err(explicitTargetFieldIdsResult.error);
    }
    const explicitTargetFieldIds = explicitTargetFieldIdsResult.value;
    const targetRangeCols = explicitTargetFieldIds?.length ?? endCol - rangeStartCol + 1;
    const targetRangeRows =
      command.targetRecordIds !== undefined
        ? command.targetRecordIds.length
          ? Math.max(command.content.length, command.targetRecordIds.length)
          : totalRows
        : endRow - startRow + 1;
    const effectiveTargetRangeRows =
      command.targetRecordIds !== undefined && !command.targetRecordIds.length
        ? Math.max(0, targetRangeRows - excludedTargetRecordIds.size)
        : targetRangeRows;
    const expansionValidation = validatePasteExpansion(
      command.content,
      effectiveTargetRangeRows,
      targetRangeCols,
      command.maxPasteCells
    );
    if (expansionValidation.isErr()) return err(expansionValidation.error);
    const expandedContent = expandPasteContent(
      command.content,
      effectiveTargetRangeRows,
      targetRangeCols
    );

    if (expandedContent.length === 0 || expandedContent[0]?.length === 0) {
      return ok({
        persistedTable,
        tableForPaste,
        editableColumns: [],
        typecast: command.typecast,
        operationsStream: createEmptyPasteOperationStream(),
        totalCount: 0,
        updateRecordCount: 0,
        createRecordCount: 0,
        totalChunkCount: 0,
        batchSize: command.batchSize ?? 1,
        newRecordFieldIds: [],
      });
    }

    const expandedColCount = expandedContent[0]!.length;
    let targetFieldIds = explicitTargetFieldIds;
    const selectedTargetFieldIds = targetFieldIds;
    const startCol = selectedTargetFieldIds?.length
      ? Math.max(
          orderedFieldIds.value.findIndex((fieldId) => fieldId.equals(selectedTargetFieldIds[0]!)),
          0
        )
      : rangeStartCol;
    const numColsToExpand = selectedTargetFieldIds
      ? Math.max(0, expandedColCount - selectedTargetFieldIds.length)
      : Math.max(0, startCol + expandedColCount - orderedFieldIds.value.length);
    let plannedColumnExpansion: PlannedColumnExpansion | undefined;
    if (numColsToExpand > 0) {
      const expandResult = await this.planColumnExpansion(context, persistedTable, {
        numColsToExpand,
        sourceFields: command.sourceFields,
      });
      if (expandResult.isErr()) {
        return err(expandResult.error);
      }
      plannedColumnExpansion = expandResult.value;
      tableForPaste = expandResult.value.table;
      if (plannedColumnExpansion.newFieldIds.length > 0) {
        orderedFieldIds = ok([...orderedFieldIds.value, ...plannedColumnExpansion.newFieldIds]);
        if (targetFieldIds) {
          targetFieldIds = [...targetFieldIds, ...plannedColumnExpansion.newFieldIds];
        }
      }
    }

    targetFieldIds =
      targetFieldIds ?? orderedFieldIds.value.slice(startCol, startCol + expandedColCount);
    const editableColumns: EditableColumn[] = [];
    targetFieldIds.forEach((fieldId, columnIndex) => {
      const fieldResult = tableForPaste.getField((f) => f.id().equals(fieldId));
      if (fieldResult.isOk() && !fieldResult.value.computed().toBoolean()) {
        editableColumns.push({ fieldId, columnIndex });
      }
    });

    const effectiveGroup = command.ignoreViewQuery
      ? (command.groupBy ?? undefined)
      : mergedDefaults.group();
    const groupByOrderByResult = resolveGroupByToOrderBy(effectiveGroup);
    if (groupByOrderByResult.isErr()) {
      return err(groupByOrderByResult.error);
    }
    const sortOrderByResult = resolveOrderBy(effectiveSort, persistedTable, effectiveGroup);
    if (sortOrderByResult.isErr()) {
      return err(sortOrderByResult.error);
    }
    const orderBy = mergeOrderByWithViewRowTieBreaker(
      groupByOrderByResult.value,
      sortOrderByResult.value,
      command.viewId.toString()
    );

    let updateFilterSpec:
      | ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
      | undefined = undefined;
    if (command.updateFilter) {
      const updateFilterSpecResult = buildRecordConditionSpec(persistedTable, command.updateFilter);
      if (updateFilterSpecResult.isErr()) {
        return err(updateFilterSpecResult.error);
      }
      updateFilterSpec = updateFilterSpecResult.value;
    }

    const rawExistingRecordsStream =
      command.targetRecordIds !== undefined
        ? command.targetRecordIds.length
          ? this.findTargetRecordsByIdsStream(context, persistedTable, command.targetRecordIds)
          : this.tableRecordQueryRepository.findStream(context, persistedTable, filterSpec, {
              mode: 'stored',
              pagination: {
                offset: 0,
                limit: expandedContent.length,
              },
              orderBy,
              search: visibleRowSearch,
            })
        : this.tableRecordQueryRepository.findStream(context, persistedTable, filterSpec, {
            mode: 'stored',
            pagination: {
              offset: startRow,
              limit: expandedContent.length,
            },
            orderBy,
            search: visibleRowSearch,
          });
    const existingRecordsStream = excludedTargetRecordIds.size
      ? this.filterExcludedTargetRecords(rawExistingRecordsStream, excludedTargetRecordIds)
      : rawExistingRecordsStream;

    const operationsStream = this.generatePasteOperations(
      existingRecordsStream,
      expandedContent,
      persistedTable,
      updateFilterSpec
    );
    const collectedOperations = await this.collectPasteOperations(operationsStream);
    if (collectedOperations.isErr()) {
      return err(collectedOperations.error);
    }

    const batchSize = resolveSelectionStreamBatchSize(expandedContent.length, command.batchSize);
    const newRecordFieldsResult = this.resolveNewRecordFields(
      persistedTable,
      command.newRecordFields
    );
    if (newRecordFieldsResult.isErr()) {
      return err(newRecordFieldsResult.error);
    }

    return ok({
      persistedTable,
      tableForPaste,
      editableColumns,
      plannedColumnExpansion,
      typecast: command.typecast,
      operationsStream: createPasteOperationStream([
        ...collectedOperations.value.updateOperations,
        ...collectedOperations.value.createOperations,
      ]),
      totalCount: expandedContent.length,
      updateRecordCount: collectedOperations.value.updateOperations.length,
      createRecordCount: collectedOperations.value.createOperations.length,
      totalChunkCount: Math.max(1, Math.ceil(expandedContent.length / batchSize)),
      batchSize,
      ...newRecordFieldsResult.value,
    });
  }

  // Keeps the caller values a created record can take: fields of this table that are not computed.
  private resolveNewRecordFields(
    table: Table,
    newRecordFields: Readonly<Record<string, unknown>> | undefined
  ): Result<
    {
      newRecordFieldIds: ReadonlyArray<FieldId>;
      newRecordFieldValues?: ReadonlyMap<string, unknown>;
    },
    DomainError
  > {
    const newRecordFieldIds: FieldId[] = [];
    const newRecordFieldValues = new Map<string, unknown>();
    for (const [rawId, value] of Object.entries(newRecordFields ?? {})) {
      const fieldIdResult = FieldId.create(rawId);
      if (fieldIdResult.isErr()) {
        return err(fieldIdResult.error);
      }
      const fieldId = fieldIdResult.value;
      const fieldResult = table.getField((field) => field.id().equals(fieldId));
      if (
        fieldResult.isErr() ||
        fieldResult.value.computed().toBoolean() ||
        fieldResult.value.isProvisionPending()
      ) {
        continue;
      }
      newRecordFieldIds.push(fieldId);
      newRecordFieldValues.set(fieldId.toString(), value);
    }
    return ok({
      newRecordFieldIds,
      newRecordFieldValues: newRecordFieldValues.size ? newRecordFieldValues : undefined,
    });
  }

  private parseTargetFieldIds(
    fieldIds: ReadonlyArray<string> | undefined
  ): Result<ReadonlyArray<FieldId> | undefined, DomainError> {
    if (!fieldIds) {
      return ok(undefined);
    }
    const parsed: FieldId[] = [];
    for (const rawId of fieldIds) {
      const fieldIdResult = FieldId.create(rawId);
      if (fieldIdResult.isErr()) {
        return err(fieldIdResult.error);
      }
      parsed.push(fieldIdResult.value);
    }
    return ok(parsed);
  }

  private parseTargetRecordIdSet(
    recordIds: ReadonlyArray<string> | undefined
  ): Result<ReadonlySet<string>, DomainError> {
    const parsed = new Set<string>();
    for (const rawId of recordIds ?? []) {
      const recordIdResult = RecordId.create(rawId);
      if (recordIdResult.isErr()) {
        return err(recordIdResult.error);
      }
      parsed.add(recordIdResult.value.toString());
    }
    return ok(parsed);
  }

  private async *filterExcludedTargetRecords(
    records: AsyncIterable<Result<TableRecordReadModel, DomainError>>,
    excludedRecordIds: ReadonlySet<string>
  ): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    for await (const recordResult of records) {
      if (recordResult.isErr()) {
        yield recordResult;
        continue;
      }
      if (excludedRecordIds.has(recordResult.value.id)) {
        continue;
      }
      yield recordResult;
    }
  }

  private async *findTargetRecordsByIdsStream(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<string>
  ): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    const parsedRecordIds: RecordId[] = [];
    // SQL IN returns each matching row once, ordered by its first requested position.
    // Deduplicate before slicing so a repeated ID cannot consume a second paste row.
    const seenRecordIds = new Set<string>();
    for (const rawId of recordIds) {
      const recordIdResult = RecordId.create(rawId);
      if (recordIdResult.isErr()) {
        yield err(recordIdResult.error);
        return;
      }
      const recordId = recordIdResult.value;
      const key = recordId.toString();
      if (seenRecordIds.has(key)) continue;
      seenRecordIds.add(key);
      parsedRecordIds.push(recordId);
    }

    for (
      let offset = 0;
      offset < parsedRecordIds.length;
      offset += DEFAULT_SELECTION_STREAM_BATCH_SIZE
    ) {
      const batchIds = parsedRecordIds.slice(offset, offset + DEFAULT_SELECTION_STREAM_BATCH_SIZE);
      const recordsResult = await this.tableRecordQueryRepository.find(
        context,
        table,
        RecordByIdsSpec.create(batchIds),
        { mode: 'stored', recordIdsOrder: batchIds, includeTotal: false }
      );
      if (recordsResult.isErr()) {
        yield err(recordsResult.error);
        return;
      }

      for (const record of recordsResult.value.records) {
        yield ok(record);
      }
    }
  }

  // Created rows also write the caller's newRecordFields, so plugins see them before any chunk.
  private getOperationEditableFieldIds(plan: PreparedPasteStreamPlan): ReadonlyArray<FieldId> {
    const fieldIds = new Map(
      plan.editableColumns.map((column) => [column.fieldId.toString(), column.fieldId])
    );
    if (plan.createRecordCount) {
      for (const fieldId of plan.newRecordFieldIds) fieldIds.set(fieldId.toString(), fieldId);
    }
    return [...fieldIds.values()];
  }

  private buildOperationPastePluginPayload(
    typecast: boolean,
    editableFieldIds: ReadonlyArray<FieldId>,
    updateRecordCount: number,
    createRecordCount: number
  ) {
    return {
      editableFieldIds,
      updateRecordIds: [] as RecordId[],
      updateRecordsFieldValues: [] as ReadonlyMap<string, unknown>[],
      createRecordsFieldValues: [] as ReadonlyMap<string, unknown>[],
      typecast,
      updateRecordCount,
      createRecordCount,
      recordCount: updateRecordCount + createRecordCount,
    };
  }

  private async readNextOperationChunk(
    iterator: AsyncIterator<Result<PasteOperation, DomainError>>,
    batchSize: number
  ): Promise<Result<ReadonlyArray<PasteOperation> | null, DomainError>> {
    const operations: PasteOperation[] = [];

    while (operations.length < batchSize) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }

      if (next.value.isErr()) {
        return err(next.value.error);
      }

      operations.push(next.value.value);
    }

    return ok(operations.length ? operations : null);
  }

  private async executePasteChunk(
    context: ExecutionContextPort.IExecutionContext,
    params: {
      table: Table;
      persistedTable: Table;
      editableColumns: ReadonlyArray<EditableColumn>;
      operations: ReadonlyArray<PasteOperation>;
      typecast: boolean;
      pluginExecution: RecordWritePluginExecution;
      batchMutation: IBatchMutationOrchestration;
      plannedColumnExpansion?: PlannedColumnExpansion;
      expandedFieldIds?: ReadonlyArray<FieldId>;
      linkTitleTableState?: ReadonlyMap<string, Table>;
      newRecordFieldValues?: ReadonlyMap<string, unknown>;
    }
  ): Promise<Result<PasteChunkPersistResult, DomainError>> {
    const chunkEventData: CollectedEventData = {
      tableEvents: [],
      updates: [],
      createdRecords: [],
      updatedCount: 0,
      schemaUndoCommands: [],
      schemaRedoCommands: [],
      afterCommitHandlers: [],
    };

    let operations = params.operations;
    let createColumns = params.editableColumns;
    if (context.sharedUserPasteSkippedIds) {
      const scoped = this.pastePreparationService.applyWriteScope(
        {
          persistedTable: params.persistedTable,
          editableColumns: params.editableColumns,
          updateOperations: operations.filter((op): op is UpdateOperation => op.type === 'update'),
          createOperations: operations.filter((op): op is CreateOperation => op.type === 'create'),
        },
        params.pluginExecution,
        params.expandedFieldIds
      );
      if (scoped.isErr()) return err(scoped.error);
      operations = [...scoped.value.updateOperations, ...scoped.value.createOperations];
      createColumns = scoped.value.createColumns;
    }
    let nextTable = params.table;
    const committed = await this.domainWriteTransaction.execute(context, async (txContext) => {
      const beforePersistResult = await params.pluginExecution.beforePersist(txContext);
      if (beforePersistResult.isErr()) {
        return err(beforePersistResult.error);
      }

      let tableForChunk = params.table;
      if (params.plannedColumnExpansion) {
        const columnExpansionResult = await params.plannedColumnExpansion.apply(txContext);
        if (columnExpansionResult.isErr()) {
          return err(columnExpansionResult.error);
        }
        tableForChunk = columnExpansionResult.value.table;
        chunkEventData.tableEvents.push(
          ...columnExpansionResult.value.events,
          ...columnExpansionResult.value.postPersistEvents
        );
        chunkEventData.afterCommitHandlers.push(params.plannedColumnExpansion.afterCommit);
        const fieldExpansionUndoRedoPlan =
          await this.recordWriteUndoRedoPlanService.captureCreatedFields(
            txContext,
            tableForChunk,
            params.plannedColumnExpansion.newFieldIds
          );
        if (fieldExpansionUndoRedoPlan.isErr()) {
          return err(fieldExpansionUndoRedoPlan.error);
        }
        chunkEventData.schemaUndoCommands.push(...fieldExpansionUndoRedoPlan.value.undoCommands);
        chunkEventData.schemaRedoCommands.push(...fieldExpansionUndoRedoPlan.value.redoCommands);
      }
      const scopedPendingTableIds = getOwnedPendingTableIds(
        tableForChunk,
        params.plannedColumnExpansion
      );

      const streamState: PasteOperationStreamState = {
        iterator: (async function* () {
          for (const operation of operations) {
            yield ok(operation);
          }
        })()[Symbol.asyncIterator](),
        tableForMutations: tableForChunk,
        linkTitleTableState: params.linkTitleTableState,
        accumulatedSideEffects: [],
        resolvedLinkValues: new Map(),
        newRecordFieldValues: params.newRecordFieldValues,
      };

      const hasUpdates = operations.some((operation) => operation.type === 'update');
      const hasCreates = operations.some((operation) => operation.type === 'create');

      if (hasUpdates) {
        const updateResult = await this.tableRecordRepository.updateManyStream(
          txContext,
          streamState.tableForMutations,
          this.createResolvedUpdateBatchStream(
            txContext,
            streamState,
            params.typecast,
            params.editableColumns,
            operations.length,
            chunkEventData
          ),
          { orchestration: params.batchMutation, scopedPendingTableIds }
        );
        if (updateResult.isErr()) {
          return err(updateResult.error);
        }
        chunkEventData.updatedCount = updateResult.value.totalUpdated;
        this.reconcilePersistedUpdateEvents(chunkEventData, updateResult.value);
      }

      if (hasCreates) {
        const createdRecordBatches: PendingCreatedRecord[][] = [];
        const createResult = await this.tableRecordRepository.insertManyStream(
          txContext,
          streamState.tableForMutations,
          this.createRecordBatchStream(
            txContext,
            streamState,
            params.typecast,
            createColumns,
            operations.length,
            createdRecordBatches,
            chunkEventData
          ),
          {
            orchestration: params.batchMutation,
            scopedPendingTableIds,
            onBatchInserted: (progress) => {
              const records = createdRecordBatches[progress.batchIndex] ?? [];
              for (const record of records) {
                chunkEventData.createdRecords.push({
                  recordId: record.recordId,
                  fields: record.fields,
                  orders: progress.recordOrders?.get(record.recordId),
                });
              }
            },
          }
        );
        if (createResult.isErr()) {
          return err(createResult.error);
        }
      }

      if (streamState.accumulatedSideEffects.length > 0) {
        const sideEffectUndoRedoPlan =
          await this.recordWriteUndoRedoPlanService.captureSelectOptionSideEffects(
            txContext,
            tableForChunk,
            streamState.tableForMutations,
            streamState.accumulatedSideEffects
          );
        if (sideEffectUndoRedoPlan.isErr()) {
          return err(sideEffectUndoRedoPlan.error);
        }
        chunkEventData.schemaUndoCommands.push(...sideEffectUndoRedoPlan.value.undoCommands);
        chunkEventData.schemaRedoCommands.push(...sideEffectUndoRedoPlan.value.redoCommands);
      }

      nextTable = streamState.tableForMutations;
      return ok(
        domainWrite.fromEvents(
          {
            table: nextTable,
            eventData: chunkEventData,
            updatedCount: chunkEventData.updatedCount,
            createdCount: chunkEventData.createdRecords.length,
            createdRecordIds: chunkEventData.createdRecords.map((record) => record.recordId),
          },
          this.buildPasteDomainEvents(params.persistedTable, chunkEventData, params.batchMutation),
          { tables: [nextTable] }
        )
      );
    });
    if (committed.isErr()) {
      return err(committed.error);
    }
    return ok(committed.value.value);
  }

  private async recordPasteChunkUndoRedoEntry(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    eventData: CollectedEventData,
    group: { groupId: string; attempted: boolean }
  ): Promise<Result<void, DomainError>> {
    const undoCommands: UndoRedoCommandLeafData[] = [];
    const redoCommands: UndoRedoCommandLeafData[] = [];

    if (eventData.createdRecords.length > 0) {
      undoCommands.push(
        createUndoRedoCommand('DeleteRecords', {
          tableId: table.id().toString(),
          recordIds: eventData.createdRecords.map((record) => record.recordId),
        })
      );

      redoCommands.push(
        createUndoRedoCommand('RestoreRecords', {
          tableId: table.id().toString(),
          records: eventData.createdRecords.map((record) => {
            const fields: Record<string, unknown> = {};
            for (const field of record.fields) {
              fields[field.fieldId] = field.value;
            }

            return {
              recordId: record.recordId,
              fields,
              orders: record.orders,
            };
          }),
        })
      );
    }

    for (const update of eventData.updates) {
      const oldFields: Record<string, unknown> = {};
      const newFields: Record<string, unknown> = {};
      for (const change of update.changes) {
        oldFields[change.fieldId] = change.oldValue;
        newFields[change.fieldId] = change.newValue;
      }

      undoCommands.push(
        createUndoRedoCommand('UpdateRecord', {
          tableId: table.id().toString(),
          recordId: update.recordId,
          fields: oldFields,
          fieldKeyType: 'id',
          typecast: false,
        })
      );
      redoCommands.push(
        createUndoRedoCommand('UpdateRecord', {
          tableId: table.id().toString(),
          recordId: update.recordId,
          fields: newFields,
          fieldKeyType: 'id',
          typecast: false,
        })
      );
    }

    if (
      !undoCommands.length &&
      !redoCommands.length &&
      !eventData.schemaUndoCommands.length &&
      !eventData.schemaRedoCommands.length
    ) {
      return ok(undefined);
    }
    const groupPosition = group.attempted ? 'continue' : 'start';
    group.attempted = true;

    return this.undoRedoStackService.appendEntry(
      toUndoRedoStackAppendContext(context),
      table.id(),
      {
        groupId: group.groupId,
        groupPosition,
        undoCommand: composeUndoRedoCommands([...undoCommands, ...eventData.schemaUndoCommands]),
        redoCommand: composeUndoRedoCommands([...eventData.schemaRedoCommands, ...redoCommands]),
      }
    );
  }

  private createProgressEvent(
    phase: PasteStreamProgressEvent['phase'],
    totalCount: number,
    processedCount: number,
    updatedCount: number,
    createdCount: number,
    batchIndex: number,
    batchProcessedCount: number
  ): PasteStreamProgressEvent {
    return {
      id: 'progress',
      phase,
      batchIndex,
      totalCount,
      processedCount,
      updatedCount,
      createdCount,
      batchProcessedCount,
    };
  }

  private createDoneEvent(
    summary: {
      totalCount: number;
      processedCount: number;
      updatedCount: number;
      createdCount: number;
      createdRecordIds: string[];
    },
    totalCount: number
  ): PasteStreamDoneEvent {
    return {
      id: 'done',
      totalCount,
      processedCount: summary.processedCount,
      updatedCount: summary.updatedCount,
      createdCount: summary.createdCount,
      data: {
        updatedCount: summary.updatedCount,
        createdCount: summary.createdCount,
        createdRecordIds: summary.createdRecordIds,
      },
    };
  }

  private createErrorEvent(
    error: DomainError,
    summary: {
      phase: PasteStreamErrorEvent['phase'];
      batchIndex: number;
      totalCount: number;
      processedCount: number;
      updatedCount: number;
      createdCount: number;
      recordIds: string[];
    }
  ): PasteStreamErrorEvent {
    return {
      id: 'error',
      phase: summary.phase,
      batchIndex: summary.batchIndex,
      totalCount: summary.totalCount,
      processedCount: summary.processedCount,
      updatedCount: summary.updatedCount,
      createdCount: summary.createdCount,
      recordIds: summary.recordIds,
      message: error.message,
      code: error.code,
      ...(error.localization && { localization: error.localization }),
    };
  }
}

/**
 * Expand paste content to fill the target range.
 *
 * If the selection range is an exact multiple of the paste content dimensions,
 * the content is automatically tiled to fill the entire range.
 */
function expandPasteContent(
  content: ReadonlyArray<ReadonlyArray<unknown>>,
  targetRows: number,
  targetCols: number
): ReadonlyArray<ReadonlyArray<unknown>> {
  if (content.length === 0 || content[0]?.length === 0) {
    return content;
  }

  const contentRows = content.length;
  const contentCols = content[0]!.length;

  if (targetRows === contentRows && targetCols === contentCols) {
    return content;
  }

  if (targetRows % contentRows !== 0 || targetCols % contentCols !== 0) {
    return content;
  }

  return Array.from({ length: targetRows }, (_, rowIdx) =>
    Array.from(
      { length: targetCols },
      (_, colIdx) => content[rowIdx % contentRows]![colIdx % contentCols]
    )
  );
}

async function* createEmptyPasteOperationStream(): AsyncIterable<
  Result<PasteOperation, DomainError>
> {
  yield* [];
}

async function* createPasteOperationStream(
  operations: ReadonlyArray<PasteOperation>
): AsyncIterable<Result<PasteOperation, DomainError>> {
  for (const operation of operations) {
    yield ok(operation);
  }
}
