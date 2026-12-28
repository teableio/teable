import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { CreateFieldCommand } from '../../commands/CreateFieldCommand';
import { UpdateFieldCommand, type IFieldUpdateInput } from '../../commands/UpdateFieldCommand';
import { BaseId } from '../../domain/base/BaseId';
import { domainError, isNotFoundError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { composeAndSpecsOrUndefined } from '../../domain/shared/specification/composeAndSpecs';
import type { RecordFieldChangeDTO } from '../../domain/table/events/RecordFieldValuesDTO';
import { RecordsBatchUpdated } from '../../domain/table/events/RecordsBatchUpdated';
import type { Field } from '../../domain/table/fields/Field';
import { FieldId } from '../../domain/table/fields/FieldId';
import { withoutAttachmentPublicAccess } from '../../domain/table/fields/types/AttachmentPublicAccess';
import { ConditionalRollupField } from '../../domain/table/fields/types/ConditionalRollupField';
import { FieldHasError } from '../../domain/table/fields/types/FieldHasError';
import { FieldNotNull } from '../../domain/table/fields/types/FieldNotNull';
import { FieldUnique } from '../../domain/table/fields/types/FieldUnique';
import type { UpdateRecordItem } from '../../domain/table/methods/records';
import { RecordId } from '../../domain/table/records/RecordId';
import type { RecordUpdateResult } from '../../domain/table/records/RecordUpdateResult';
import { LinkConditionSpec } from '../../domain/table/records/specs/LinkConditionSpec';
import { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import { TableByIdSpec } from '../../domain/table/specs/TableByIdSpec';
import { TableUpdateFieldConstraintsSpec } from '../../domain/table/specs/TableUpdateFieldConstraintsSpec';
import { TableUpdateFieldHasErrorSpec } from '../../domain/table/specs/TableUpdateFieldHasErrorSpec';
import {
  TableUpdateViewColumnMetaSpec,
  type TableViewColumnMetaUpdate,
} from '../../domain/table/specs/TableUpdateViewColumnMetaSpec';
import {
  TableUpdateViewQueryDefaultsSpec,
  type TableViewQueryDefaultsUpdate,
} from '../../domain/table/specs/TableUpdateViewQueryDefaultsSpec';
import { Table as TableAggregate } from '../../domain/table/Table';
import type { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableUpdateResult } from '../../domain/table/TableMutator';
import { validateViewSortCollations } from '../../domain/table/views/validateViewSortCollations';
import { ViewColumnMeta } from '../../domain/table/views/ViewColumnMeta';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';
import * as CommandBusPort from '../../ports/CommandBus';
import { domainWrite, type IDomainWriteTransaction } from '../../ports/DomainWriteTransaction';
import * as ExecutionContextPort from '../../ports/ExecutionContext';
import * as TableRecordQueryRepositoryPort from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import * as TableRecordRepositoryPort from '../../ports/TableRecordRepository';
import * as TableRepositoryPort from '../../ports/TableRepository';
import { v2CoreTokens } from '../../ports/tokens';
import { TeableSpanAttributes } from '../../ports/Tracer';
import { TraceSpan } from '../../ports/TraceSpan';
import type {
  UndoRedoFieldSnapshot,
  UndoRedoFieldViewSnapshot,
  UndoRedoRelatedViewQueryReplay,
} from '../../ports/UndoRedoStore';
import type { IUnitOfWork } from '../../ports/UnitOfWork';
import { gridFrozenBoundary } from './FieldDeletionUndo';
import { FieldUndoRedoSnapshotService } from './FieldUndoRedoSnapshotService';
import { areRecordFieldValuesEqual } from './RecordFieldValueEquality';
import { TableUpdateFlow } from './TableUpdateFlow';
import { listTablesInTransactionScope } from './TableUpdateTransactionScope';

const stripUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedDeep);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (nested === undefined) {
      continue;
    }
    result[key] = stripUndefinedDeep(nested);
  }
  return result;
};

const linkId = (value: unknown) =>
  value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    ? value.id
    : undefined;

const sameLinks = (actual: unknown, expected: unknown): boolean => {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((link, index) => linkId(link) === linkId(actual[index]))
    );
  }
  return linkId(actual) === linkId(expected);
};

/** Field order is represented canonically by orderedFieldIds; persisted numeric gaps are incidental. */
const normalizeFieldSnapshotForConflict = (
  snapshot: UndoRedoFieldSnapshot
): UndoRedoFieldSnapshot => ({
  ...snapshot,
  // Recreating a one-way junction generates a new physical self key on undo.
  field:
    snapshot.field.type === 'link' &&
    snapshot.field.options.isOneWay &&
    (snapshot.field.options.relationship === 'oneMany' ||
      snapshot.field.options.relationship === 'manyMany')
      ? { ...snapshot.field, options: { ...snapshot.field.options, selfKeyName: undefined } }
      : snapshot.field,
  records: undefined,
  views: snapshot.views.map((view) => {
    const { order: _order, ...columnMeta } = view.columnMeta ?? {};
    return { ...view, columnMeta };
  }),
});

const toUpdateFieldInput = (
  field: UndoRedoFieldSnapshot['field'],
  replayOptions?: {
    currentField?: Field;
    deferConstraintEnforcement?: boolean;
  }
): IFieldUpdateInput => {
  const fieldOptions = (() => {
    if (field.type === 'lookup') {
      return {
        ...field.options,
        ...(field.innerOptions ? { innerOptions: field.innerOptions } : {}),
      };
    }

    if (field.type === 'conditionalLookup') {
      return {
        ...field.options,
        ...(field.innerOptions ? { innerOptions: field.innerOptions } : {}),
      };
    }

    // undo and redo turn public links off, never on: switching them on again is for the user.
    // A snapshot saved private has no `isPublic`, and leaving it out would keep the field public.
    if (field.type === 'attachment') {
      return field.options?.isPublic
        ? withoutAttachmentPublicAccess(field).options
        : { ...field.options, isPublic: false };
    }

    return 'options' in field ? field.options : undefined;
  })();

  return stripUndefinedDeep({
    type: field.type,
    ...(field.name !== undefined ? { name: field.name } : {}),
    ...(Object.hasOwn(field, 'description') ? { description: field.description ?? null } : {}),
    ...(field.dbFieldName ? { dbFieldName: field.dbFieldName } : {}),
    ...(!replayOptions?.deferConstraintEnforcement
      ? {
          ...(field.notNull !== undefined ? { notNull: field.notNull } : {}),
          ...(field.unique !== undefined ? { unique: field.unique } : {}),
        }
      : {
          ...(field.notNull !== undefined &&
          replayOptions.currentField?.notNull().toBoolean() &&
          field.notNull !== true
            ? { notNull: false }
            : {}),
          ...(field.unique !== undefined ? { unique: field.unique } : {}),
        }),
    ...(field.aiConfig !== undefined ? { aiConfig: field.aiConfig } : {}),
    ...(fieldOptions ? { options: fieldOptions } : {}),
    ...('config' in field && field.config ? { config: field.config } : {}),
    ...('cellValueType' in field && field.cellValueType
      ? { cellValueType: field.cellValueType }
      : {}),
    ...('isMultipleCellValue' in field && field.isMultipleCellValue !== undefined
      ? { isMultipleCellValue: field.isMultipleCellValue }
      : {}),
    updateMode: 'full',
  }) as IFieldUpdateInput;
};

const toCreateFieldInput = (
  field: UndoRedoFieldSnapshot['field'],
  options?: {
    deferConstraintEnforcement?: boolean;
  }
): UndoRedoFieldSnapshot['field'] =>
  stripUndefinedDeep({
    ...withoutAttachmentPublicAccess(field),
    ...(options?.deferConstraintEnforcement
      ? {
          ...(field.notNull !== undefined ? { notNull: false } : {}),
        }
      : {}),
  }) as UndoRedoFieldSnapshot['field'];

type FieldReplayUpdateEvent = {
  recordId: string;
  oldVersion: number;
  newVersion: number;
  changes: ReadonlyArray<RecordFieldChangeDTO>;
};

type FieldUndoRedoReplayParams = {
  baseId: string;
  tableId: string;
  snapshot: UndoRedoFieldSnapshot;
  expectedSnapshot?: UndoRedoFieldSnapshot;
  relatedViewQueries?: ReadonlyArray<UndoRedoRelatedViewQueryReplay>;
};

@injectable()
export class FieldUndoRedoReplayService {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.commandBus)
    private readonly commandBus: CommandBusPort.ICommandBus,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: TableRecordQueryRepositoryPort.ITableRecordQueryRepository,
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.domainWriteTransaction)
    private readonly domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.fieldUndoRedoSnapshotService)
    private readonly fieldUndoRedoSnapshotService?: FieldUndoRedoSnapshotService,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork?: IUnitOfWork
  ) {}

  @TraceSpan({
    component: 'service',
    attributes: (context, params: { tableId: string; snapshot: UndoRedoFieldSnapshot }) => ({
      [TeableSpanAttributes.TABLE_ID]: params.tableId,
      [TeableSpanAttributes.FIELD_ID]: params.snapshot.field.id,
      'teable.undo_redo.mode': context.undoRedo?.mode ?? 'normal',
      'teable.undo_redo.view_snapshot_count': params.snapshot.views.length,
      'teable.undo_redo.record_value_count': params.snapshot.records?.length ?? 0,
    }),
  })
  async replay(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams
  ): Promise<Result<Table, DomainError>> {
    const first = await this.replayOnce(context, params);
    if (first.isOk() || first.error.code !== 'view.version_conflict') {
      return first;
    }
    // A concurrent metadata write, such as a trash restore creating a sibling field
    // while this field is already live, can bump a view version between the replay's
    // metadata load and its write. Reload the metadata and replay the snapshot once;
    // a second conflict stays terminal.
    return this.replayOnce(context, params);
  }

  private async replayOnce(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const requiresGuardedReplay =
        params.expectedSnapshot !== undefined || Boolean(params.relatedViewQueries?.length);
      let table: Table;
      if (requiresGuardedReplay) {
        if (!service.unitOfWork || !service.fieldUndoRedoSnapshotService) {
          return err(
            domainError.infrastructure({
              message: 'Guarded field undo/redo replay services are not configured',
            })
          );
        }
        table = yield* await service.unitOfWork.withTransaction(
          context,
          async (transactionContext) => {
            const prepared = await service.prepareGuardedReplay(transactionContext, params);
            if (prepared.isErr()) return err(prepared.error);
            return service.replaySnapshot(transactionContext, params);
          },
          { scope: 'meta' }
        );
      } else {
        table = yield* await service.replaySnapshot(context, params);
      }

      if (!params.snapshot.records?.length) return ok(table);

      // Field/view metadata commits together. Record replay retains its existing top-level
      // DomainWriteTransaction owner, rather than trying to publish data events in a borrowed tx.
      const fieldId = yield* FieldId.create(params.snapshot.field.id);
      yield* await service.replayFieldValues(context, {
        table,
        fieldId,
        records: params.snapshot.records,
      });
      const latestTable = yield* await service.loadTable(context, params.baseId, params.tableId);
      return service.applyDeferredConstraints(context, latestTable, fieldId, params.snapshot.field);
    });
  }

  private async replaySnapshot(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const fieldId = yield* FieldId.create(params.snapshot.field.id);
      const table = yield* await service.loadTable(context, params.baseId, params.tableId);
      const currentFieldResult = table.getField((field) => field.id().equals(fieldId));
      const currentField = currentFieldResult.isOk() ? currentFieldResult.value : undefined;
      const deferConstraintEnforcement = Boolean(params.snapshot.records?.length);

      if (currentField) {
        const updateCommand = yield* UpdateFieldCommand.create(
          {
            tableId: params.tableId,
            fieldId: fieldId.toString(),
            field: toUpdateFieldInput(params.snapshot.field, {
              currentField,
              deferConstraintEnforcement,
            }),
          },
          {
            allowNoop: true,
          }
        );
        yield* await service.executeNested(context, updateCommand);
      } else {
        const createCommand = yield* CreateFieldCommand.create(
          {
            baseId: params.baseId,
            tableId: params.tableId,
            field: toCreateFieldInput(params.snapshot.field, {
              deferConstraintEnforcement,
            }),
          },
          { restoreSymmetricField: params.snapshot.symmetricField }
        );
        const { crossBaseDependentFieldIds } = params.snapshot;
        const createContext =
          context.undoRedo && crossBaseDependentFieldIds?.length
            ? {
                ...context,
                undoRedo: {
                  ...context.undoRedo,
                  restoringField: { fieldId: fieldId.toString(), crossBaseDependentFieldIds },
                },
              }
            : context;
        yield* await service.executeNested(createContext, createCommand);
      }

      // This replay owns the preceding schema mutation. With a parent metadata transaction,
      // ready is published only after commit; these reads must see our uncommitted metadata.
      let latestTable = yield* await service.loadTable(context, params.baseId, params.tableId, {
        state: 'activeWithPending',
      });
      latestTable = yield* await service.applyViewSnapshots(
        context,
        latestTable,
        fieldId,
        params.snapshot.views as ReadonlyArray<UndoRedoFieldViewSnapshot>
      );
      latestTable = yield* await service.applyFieldHasErrorSnapshot(
        context,
        latestTable,
        fieldId,
        params.snapshot.hasError
      );

      if (params.relatedViewQueries?.length) {
        yield* await service.applyRelatedViewQueries(context, params.relatedViewQueries);
      }

      return ok(latestTable);
    });
  }
  private async prepareGuardedReplay(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const tableIds = [
        params.tableId,
        ...(params.relatedViewQueries?.map(({ snapshot }) => snapshot.tableId) ?? []),
      ].filter((tableId, index, all) => all.indexOf(tableId) === index);
      tableIds.sort((left, right) => Number(left > right) - Number(left < right));

      const tables = new Map<string, Table>();
      for (const tableId of tableIds) {
        const parsedTableId = yield* TableId.create(tableId);
        const spec = yield* TableAggregate.specs().byId(parsedTableId).build();
        const table = yield* await service.tableRepository.findOne(context, spec, {
          lock: 'forUpdate',
        });
        tables.set(tableId, table);
      }

      const viewIdsByTable = new Map<string, string[]>();
      for (const view of params.expectedSnapshot?.views ?? []) {
        const viewIds = viewIdsByTable.get(params.tableId) ?? [];
        viewIds.push(view.viewId);
        viewIdsByTable.set(params.tableId, viewIds);
      }
      for (const { expected } of params.relatedViewQueries ?? []) {
        const viewIds = viewIdsByTable.get(expected.tableId) ?? [];
        viewIds.push(expected.viewId);
        viewIdsByTable.set(expected.tableId, viewIds);
      }
      if (service.tableRepository.lockViewVersions) {
        for (const tableId of [...viewIdsByTable.keys()].sort()) {
          const table = tables.get(tableId);
          if (!table) continue;
          yield* await service.tableRepository.lockViewVersions(
            context,
            table,
            viewIdsByTable.get(tableId) ?? []
          );
        }
      }

      if (params.expectedSnapshot) {
        const sourceTable = tables.get(params.tableId);
        if (!sourceTable || !service.fieldUndoRedoSnapshotService) {
          return err(
            domainError.infrastructure({ message: 'Source table snapshot is unavailable' })
          );
        }
        const fieldId = yield* FieldId.create(params.expectedSnapshot.field.id);
        const actualSnapshot = yield* await service.fieldUndoRedoSnapshotService.capture(
          context,
          sourceTable,
          fieldId,
          { includeRecords: false }
        );
        const expectedSnapshot = normalizeFieldSnapshotForConflict(params.expectedSnapshot);
        const normalizedActualSnapshot = normalizeFieldSnapshotForConflict(actualSnapshot);
        if (
          JSON.stringify(stripUndefinedDeep(normalizedActualSnapshot)) !==
          JSON.stringify(stripUndefinedDeep(expectedSnapshot))
        ) {
          return err(
            domainError.conflict({
              code: 'undo_redo.field_snapshot_conflict',
              message: 'Field changed after this undo/redo entry was recorded',
              details: { tableId: params.tableId, fieldId: fieldId.toString() },
            })
          );
        }
      }

      const expectedLink = params.expectedSnapshot;
      if (expectedLink?.records?.length && expectedLink.field.type === 'link') {
        const source = tables.get(params.tableId)!;
        const fieldId = yield* FieldId.create(expectedLink.field.id);
        const field = yield* source.getField((candidate) => candidate.id().equals(fieldId));
        const conflict = () =>
          domainError.conflict({
            code: 'undo_redo.field_snapshot_conflict',
            message: 'Linked records changed after this relationship update',
            details: { tableId: params.tableId, fieldId: fieldId.toString() },
          });
        const remaining = new Map(expectedLink.records.map((row) => [row.recordId, row.value]));
        const targets = new Set<string>();
        for (const { value } of params.snapshot.records ?? []) {
          if (Array.isArray(value)) {
            for (const link of value) targets.add(link.id);
          }
        }
        const exclusive =
          params.snapshot.field.type === 'link' &&
          params.snapshot.field.options.relationship === 'oneMany';
        const observed = exclusive ? new Set<string>() : undefined;
        // Undo cannot take a child from another parent. Redo cannot silently truncate
        // a new multi-link cell that was never part of the original undo entry.
        const rows = service.tableRecordQueryRepository.findStream(
          context,
          source,
          LinkConditionSpec.create(field, 'isNotEmpty'),
          {
            mode: targets.size ? 'computed' : 'stored',
            projectionFieldIds: [fieldId],
            pagination: { cursor: undefined, limit: Number.MAX_SAFE_INTEGER },
          }
        );
        for await (const row of rows) {
          if (row.isErr()) return err(row.error);
          const value = row.value.fields[fieldId.toString()];
          const targetId = linkId(value);
          if (observed && targetId) {
            if (observed.has(targetId)) return err(conflict());
            observed.add(targetId);
          }
          if (remaining.has(row.value.id)) {
            if (!sameLinks(value, remaining.get(row.value.id))) return err(conflict());
            remaining.delete(row.value.id);
          } else if (exclusive && targetId && targets.has(targetId)) {
            return err(conflict());
          } else if (!targets.size && Array.isArray(value) && value.length > 1) {
            return err(conflict());
          }
        }
        if (remaining.size) return err(conflict());

        // A discarded target can disappear without changing the surviving link.
        if (targets.size) {
          const target = yield* await service.loadTableById(
            context,
            expectedLink.field.options.foreignTableId
          );
          const targetIds: RecordId[] = [];
          let checked = 0;
          for (const id of targets) {
            targetIds.push(yield* RecordId.create(id));
            if (targetIds.length < 500 && checked + targetIds.length < targets.size) continue;
            const existing = yield* await service.loadFieldValueSnapshotsByRecordId(
              context,
              target,
              target.primaryFieldId(),
              targetIds
            );
            if (existing.size !== targetIds.length) return err(conflict());
            checked += targetIds.length;
            targetIds.length = 0;
          }
        }
      }

      for (const { expected } of params.relatedViewQueries ?? []) {
        const table = tables.get(expected.tableId);
        if (!table) {
          return err(domainError.notFound({ message: `Table not found: ${expected.tableId}` }));
        }
        const view = yield* table.getViewById(expected.viewId);
        const query = yield* view.queryDefaults();
        const actual = {
          tableId: expected.tableId,
          viewId: expected.viewId,
          query: query.toDto(),
          ...(query.sourceFilter() !== undefined ? { sourceFilter: query.sourceFilter() } : {}),
        };
        if (
          JSON.stringify(stripUndefinedDeep(actual)) !==
          JSON.stringify(stripUndefinedDeep(expected))
        ) {
          return err(
            domainError.conflict({
              code: 'undo_redo.view_snapshot_conflict',
              message: 'View query changed after this undo/redo entry was recorded',
              details: { tableId: expected.tableId, viewId: expected.viewId },
            })
          );
        }
      }

      return ok(undefined);
    });
  }

  private async applyRelatedViewQueries(
    context: ExecutionContextPort.IExecutionContext,
    replays: ReadonlyArray<UndoRedoRelatedViewQueryReplay>
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const tableIds = [...new Set(replays.map(({ snapshot }) => snapshot.tableId))].sort();
      for (const tableId of tableIds) {
        const table = yield* await service.loadTableById(context, tableId);
        const updates: TableViewQueryDefaultsUpdate[] = [];
        for (const { snapshot } of replays) {
          if (snapshot.tableId !== tableId) continue;
          const view = yield* table.getViewById(snapshot.viewId);
          const previousQueryDefaults = yield* view.queryDefaults();
          const queryDefaults = yield* ViewQueryDefaults.rehydrate(snapshot.query, {
            sourceFilter: snapshot.sourceFilter,
          });
          yield* validateViewSortCollations(
            table,
            queryDefaults.sort(),
            queryDefaults.group(),
            queryDefaults.manualSort()
          );
          if (previousQueryDefaults.equals(queryDefaults)) continue;
          updates.push({
            viewId: view.id(),
            previousQueryDefaults,
            queryDefaults,
            preserveCanonicalFilter: true,
          });
        }
        if (updates.length === 0) continue;
        const spec = TableUpdateViewQueryDefaultsSpec.create(updates);
        yield* await service.tableUpdateFlow.execute(
          context,
          { table },
          (candidate) => candidate.update((mutator) => mutator.applySpecs([spec])),
          { publishEvents: true }
        );
      }
      return ok(undefined);
    });
  }

  private async executeNested<TCommand extends CommandBusPort.IPublicCommand>(
    context: ExecutionContextPort.IExecutionContext,
    nestedCommand: TCommand
  ): Promise<Result<void, DomainError>> {
    const executeResult = await this.commandBus.execute(context, nestedCommand);
    if (executeResult.isErr()) {
      return err(executeResult.error);
    }
    return ok(undefined);
  }

  private async loadTableById(
    context: ExecutionContextPort.IExecutionContext,
    tableId: string
  ): Promise<Result<Table, DomainError>> {
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) return err(tableIdResult.error);
    const specResult = TableAggregate.specs().byId(tableIdResult.value).build();
    if (specResult.isErr()) return err(specResult.error);
    const tableResult = await this.tableRepository.findOne(context, specResult.value, {
      state: 'activeWithPending',
    });
    if (tableResult.isErr()) {
      if (isNotFoundError(tableResult.error)) {
        return err(domainError.notFound({ message: 'Table not found' }));
      }
      return err(tableResult.error);
    }
    return ok(tableResult.value);
  }

  private async loadTable(
    context: ExecutionContextPort.IExecutionContext,
    baseId: string,
    tableId: string,
    options?: Pick<TableRepositoryPort.TableFindOneOptions, 'state'>
  ): Promise<Result<Table, DomainError>> {
    const baseIdResult = BaseId.create(baseId);
    if (baseIdResult.isErr()) return err(baseIdResult.error);

    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) return err(tableIdResult.error);

    const tableSpecResult = TableAggregate.specs(baseIdResult.value)
      .byId(tableIdResult.value)
      .build();
    if (tableSpecResult.isErr()) {
      return err(tableSpecResult.error);
    }

    const tableResult = await this.tableRepository.findOne(context, tableSpecResult.value, options);
    if (tableResult.isErr()) {
      if (isNotFoundError(tableResult.error)) {
        return err(domainError.notFound({ message: 'Table not found' }));
      }
      return err(tableResult.error);
    }

    return ok(tableResult.value);
  }

  private async applyViewSnapshots(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    viewSnapshots: ReadonlyArray<UndoRedoFieldViewSnapshot>
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const spec = yield* service.buildViewSnapshotSpec(table, fieldId, viewSnapshots);
      if (!spec) {
        return ok(table);
      }

      const updateResult = yield* await service.tableUpdateFlow.execute(
        context,
        { table },
        (candidate) =>
          spec.mutate(candidate).map((updated) => TableUpdateResult.create(updated, spec)),
        { publishEvents: true }
      );

      return ok(updateResult.table);
    });
  }

  private buildViewSnapshotSpec(
    table: Table,
    fieldId: FieldId,
    viewSnapshots: ReadonlyArray<UndoRedoFieldViewSnapshot>
  ) {
    const columnMetaUpdates: Array<TableViewColumnMetaUpdate> = [];
    const queryDefaultsUpdates: Array<TableViewQueryDefaultsUpdate> = [];
    const snapshotsByViewId = new Map<string, UndoRedoFieldViewSnapshot>(
      viewSnapshots.map((snapshot) => [snapshot.viewId, snapshot])
    );

    for (const view of table.views()) {
      const snapshot = snapshotsByViewId.get(view.id().toString());
      if (!snapshot) {
        continue;
      }

      const columnMetaResult = view.columnMeta();
      if (columnMetaResult.isErr()) {
        return err(columnMetaResult.error);
      }

      const currentMeta = columnMetaResult.value.toDto();
      const nextMetaRaw = { ...currentMeta };
      const existingFieldIds = new Set(table.getFields().map((field) => field.id().toString()));

      for (const [index, orderedFieldId] of (snapshot.orderedFieldIds ?? []).entries()) {
        if (!existingFieldIds.has(orderedFieldId)) {
          continue;
        }
        const currentOrderMeta = nextMetaRaw[orderedFieldId];
        nextMetaRaw[orderedFieldId] =
          currentOrderMeta && typeof currentOrderMeta === 'object'
            ? { ...currentOrderMeta, order: index }
            : { order: index };
      }

      const targetFieldId = fieldId.toString();
      const orderedTargetOrder = nextMetaRaw[targetFieldId]?.order;
      if (snapshot.columnMeta === null) {
        const currentOrderMeta = nextMetaRaw[targetFieldId];
        if (
          currentOrderMeta &&
          typeof currentOrderMeta === 'object' &&
          'order' in currentOrderMeta &&
          typeof currentOrderMeta.order === 'number'
        ) {
          nextMetaRaw[targetFieldId] = { order: currentOrderMeta.order };
        } else {
          delete nextMetaRaw[targetFieldId];
        }
      } else if (snapshot.columnMeta !== undefined) {
        const currentMetaForTarget = nextMetaRaw[targetFieldId];
        const restoredMeta =
          currentMetaForTarget && typeof currentMetaForTarget === 'object'
            ? { ...currentMetaForTarget, ...snapshot.columnMeta }
            : snapshot.columnMeta;
        nextMetaRaw[targetFieldId] =
          typeof orderedTargetOrder === 'number'
            ? { ...restoredMeta, order: orderedTargetOrder }
            : restoredMeta;
      }

      // payload construction normalizes gallery visibility when the spec is built
      const nextMetaResult = ViewColumnMeta.create(nextMetaRaw);
      if (nextMetaResult.isErr()) {
        return err(nextMetaResult.error);
      }
      // Keep a boundary moved by another window, and merge only the option deletion changed.
      const previousOptions = view.options() as Record<string, unknown> | undefined;
      const restoreBoundary =
        snapshot.frozenBoundaryAfterDelete !== undefined &&
        view.type().toString() === 'grid' &&
        gridFrozenBoundary(previousOptions) === snapshot.frozenBoundaryAfterDelete;
      columnMetaUpdates.push({
        viewId: view.id(),
        fieldId,
        columnMeta: nextMetaResult.value,
        ...(restoreBoundary
          ? {
              optionsChanged: true,
              previousOptions,
              nextOptions: { ...previousOptions, frozenFieldId: targetFieldId },
            }
          : {}),
      });

      const queryDefaultsResult = ViewQueryDefaults.create(snapshot.query ?? {});
      if (queryDefaultsResult.isErr()) {
        return err(queryDefaultsResult.error);
      }
      const sortValidationResult = validateViewSortCollations(
        table,
        queryDefaultsResult.value.sort(),
        queryDefaultsResult.value.group(),
        queryDefaultsResult.value.manualSort()
      );
      if (sortValidationResult.isErr()) {
        return err(sortValidationResult.error);
      }
      queryDefaultsUpdates.push({
        viewId: view.id(),
        queryDefaults: queryDefaultsResult.value,
      });
    }

    return ok(
      composeAndSpecsOrUndefined([
        ...(columnMetaUpdates.length
          ? [TableUpdateViewColumnMetaSpec.create(table, columnMetaUpdates)]
          : []),
        ...(queryDefaultsUpdates.length
          ? [TableUpdateViewQueryDefaultsSpec.create(queryDefaultsUpdates)]
          : []),
      ])
    );
  }

  private async loadFieldValueSnapshotsByRecordId(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    recordIds: ReadonlyArray<RecordId>
  ): Promise<Result<ReadonlyMap<string, { value: unknown; version: number }>, DomainError>> {
    const fieldIdText = fieldId.toString();
    const snapshots = new Map<string, { value: unknown; version: number }>();

    const recordsStream = this.tableRecordQueryRepository.findStream(
      context,
      table,
      RecordByIdsSpec.create(recordIds),
      {
        mode: 'stored',
        projectionFieldIds: [fieldId],
      }
    );

    for await (const recordResult of recordsStream) {
      if (recordResult.isErr()) {
        return err(recordResult.error);
      }

      const readModel: TableRecordReadModel = recordResult.value;
      snapshots.set(readModel.id, {
        value: Object.hasOwn(readModel.fields, fieldIdText) ? readModel.fields[fieldIdText] : null,
        version: readModel.version,
      });
    }

    return ok(snapshots);
  }

  private buildRecordsBatchUpdatedEvents(
    table: Table,
    updates: ReadonlyArray<FieldReplayUpdateEvent>
  ): ReadonlyArray<IDomainEvent> {
    if (updates.length === 0) {
      return [];
    }

    const events: IDomainEvent[] = [];
    const chunkSize = 500;
    for (let offset = 0; offset < updates.length; offset += chunkSize) {
      events.push(
        RecordsBatchUpdated.create({
          tableId: table.id(),
          baseId: table.baseId(),
          updates: updates.slice(offset, offset + chunkSize),
          source: 'user',
        })
      );
    }

    return events;
  }

  private reconcilePersistedUpdateEvents(
    updates: ReadonlyArray<FieldReplayUpdateEvent>,
    updateResult: TableRecordRepositoryPort.UpdateManyStreamResult
  ): FieldReplayUpdateEvent[] {
    const updatesWithChanges = updates.filter((update) => update.changes.length > 0);
    const persistedRecords = new Map(
      updateResult.updatedRecords.map((record) => [record.recordId.toString(), record])
    );

    const reconciledUpdates: FieldReplayUpdateEvent[] = [];
    for (const update of updatesWithChanges) {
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

    return reconciledUpdates;
  }

  @TraceSpan({
    component: 'service',
    attributes: (
      context,
      params: {
        table: Table;
        fieldId: FieldId;
        records: NonNullable<UndoRedoFieldSnapshot['records']>;
      }
    ) => ({
      [TeableSpanAttributes.TABLE_ID]: params.table.id().toString(),
      [TeableSpanAttributes.FIELD_ID]: params.fieldId.toString(),
      'teable.undo_redo.mode': context.undoRedo?.mode ?? 'normal',
      'teable.undo_redo.record_value_count': params.records.length,
    }),
  })
  private async replayFieldValues(
    context: ExecutionContextPort.IExecutionContext,
    params: {
      table: Table;
      fieldId: FieldId;
      records: NonNullable<UndoRedoFieldSnapshot['records']>;
    }
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const targetRecordIds: RecordId[] = [];
      const targetRecordIdsByText = new Map<string, RecordId>();
      for (const record of params.records) {
        const recordId = yield* RecordId.create(record.recordId);
        targetRecordIds.push(recordId);
        targetRecordIdsByText.set(record.recordId, recordId);
      }

      if (targetRecordIds.length === 0) {
        return ok(undefined);
      }

      const currentSnapshots = yield* await service.loadFieldValueSnapshotsByRecordId(
        context,
        params.table,
        params.fieldId,
        targetRecordIds
      );

      const updateItems: UpdateRecordItem[] = [];
      const pendingUpdates: Array<{
        recordId: string;
        oldVersion: number;
        oldValue: unknown;
      }> = [];

      for (const record of params.records) {
        const currentSnapshot = currentSnapshots.get(record.recordId);
        if (!currentSnapshot) {
          return err(
            domainError.notFound({
              code: 'record.not_found',
              message: 'Record not found',
            })
          );
        }

        if (areRecordFieldValuesEqual(currentSnapshot.value, record.value)) {
          continue;
        }

        const recordId = targetRecordIdsByText.get(record.recordId);
        if (!recordId) {
          return err(
            domainError.notFound({
              code: 'record.not_found',
              message: 'Record not found',
            })
          );
        }

        updateItems.push({
          recordId,
          fieldValues: new Map([[params.fieldId.toString(), record.value]]),
        });
        pendingUpdates.push({
          recordId: record.recordId,
          oldVersion: currentSnapshot.version,
          oldValue: currentSnapshot.value,
        });
      }

      if (updateItems.length === 0) {
        return ok(undefined);
      }

      const updates: FieldReplayUpdateEvent[] = [];
      const batchResults: Array<Result<ReadonlyArray<RecordUpdateResult>, DomainError>> = [];
      let resolvedUpdateIndex = 0;
      const fieldIdText = params.fieldId.toString();
      const updateBatches = params.table.updateRecordsStream(updateItems, { typecast: false });

      for (const batchResult of updateBatches) {
        if (batchResult.isErr()) {
          return err(batchResult.error);
        }

        for (const updateResult of batchResult.value) {
          const pending = pendingUpdates[resolvedUpdateIndex];
          if (!pending) {
            return err(
              domainError.unexpected({
                code: 'undo_redo.field_replay.update_event_mismatch',
                message:
                  'Failed to map field undo/redo replay updates to resolved record update results',
              })
            );
          }

          updates.push({
            recordId: pending.recordId,
            oldVersion: pending.oldVersion,
            newVersion: pending.oldVersion + 1,
            changes: [
              {
                fieldId: fieldIdText,
                oldValue: pending.oldValue,
                newValue: updateResult.record.fields().get(params.fieldId)?.toValue() ?? null,
              },
            ],
          });
          resolvedUpdateIndex += 1;
        }

        batchResults.push(batchResult);
      }

      if (resolvedUpdateIndex !== pendingUpdates.length) {
        return err(
          domainError.unexpected({
            code: 'undo_redo.field_replay.update_count_mismatch',
            message: 'Field undo/redo replay updates did not match the expected record count',
          })
        );
      }

      function* syncBatchesGenerator(): Generator<
        Result<ReadonlyArray<RecordUpdateResult>, DomainError>
      > {
        for (const batch of batchResults) {
          yield batch;
        }
      }

      yield* await service.domainWriteTransaction.execute(context, async (transactionContext) => {
        const persistResult = await service.tableRecordRepository.updateManyStream(
          transactionContext,
          params.table,
          syncBatchesGenerator()
        );
        if (persistResult.isErr()) {
          return err(persistResult.error);
        }
        const events = service.buildRecordsBatchUpdatedEvents(
          params.table,
          service.reconcilePersistedUpdateEvents(updates, persistResult.value)
        );
        return ok(domainWrite.fromEvents(undefined, events));
      });

      return ok(undefined);
    });
  }

  private async applyFieldHasErrorSnapshot(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    hasError: boolean | undefined
  ): Promise<Result<Table, DomainError>> {
    if (hasError === undefined) {
      return ok(table);
    }

    const currentFieldResult = table.getField((field) => field.id().equals(fieldId));
    if (currentFieldResult.isErr()) {
      return err(currentFieldResult.error);
    }

    const currentField = currentFieldResult.value;
    const currentHasError = currentField.hasError();
    const nextHasError = FieldHasError.from(hasError);
    if (currentHasError.equals(nextHasError)) {
      return ok(table);
    }

    if (currentField instanceof ConditionalRollupField) {
      const referenceState = await this.conditionalRollupReferenceState(
        context,
        table,
        currentField
      );
      if (referenceState !== undefined) {
        // A snapshot error belongs to the dependency state it was taken in.
        // Clearing an error while a referenced field is gone would queue a
        // self-backfill whose computed SQL drops the predicate; clearing one
        // whose source type no longer supports the expression would persist a
        // fallback aggregate. Keeping a stale reference error after both checks
        // pass would clear the restored value instead.
        if (
          (!referenceState.resolvable || !referenceState.sourceSupported) &&
          !nextHasError.isError()
        ) {
          return ok(table);
        }
        if (referenceState.resolvable && referenceState.sourceSupported && nextHasError.isError()) {
          return ok(table);
        }
      }
    }

    const spec = TableUpdateFieldHasErrorSpec.create(fieldId, currentHasError, nextHasError);
    const updateResult = await this.tableUpdateFlow.execute(
      context,
      { table },
      (candidate) => candidate.update((mutator) => mutator.applySpecs([spec])),
      { publishEvents: true }
    );
    if (updateResult.isErr()) {
      return err(updateResult.error);
    }

    return ok(updateResult.value.table);
  }

  /**
   * The current reference state of a conditional rollup. Returns undefined when
   * the foreign table cannot be read, so callers keep their previous behavior
   * instead of guessing.
   */
  private async conditionalRollupReferenceState(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    field: ConditionalRollupField
  ): Promise<{ resolvable: boolean; sourceSupported: boolean } | undefined> {
    let foreignTable = listTablesInTransactionScope(context).find((candidate) =>
      candidate.id().equals(field.foreignTableId())
    );
    if (!foreignTable) {
      const result = await this.tableRepository.findOne(
        context,
        TableByIdSpec.create(field.foreignTableId()),
        { state: 'activeWithPending' }
      );
      foreignTable = result.isOk() ? result.value : undefined;
    }
    if (!foreignTable) {
      return undefined;
    }
    return {
      resolvable: field.hasResolvableReferences(table, foreignTable),
      sourceSupported: field.hasSupportedSourceType(foreignTable),
    };
  }

  private async applyDeferredConstraints(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    snapshotField: UndoRedoFieldSnapshot['field']
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const currentField = yield* table.getField((field) => field.id().equals(fieldId));
      const dbFieldName = yield* currentField.dbFieldName();
      const targetNotNull =
        snapshotField.notNull === undefined
          ? currentField.notNull()
          : yield* FieldNotNull.create(snapshotField.notNull);
      const targetUnique =
        snapshotField.unique === undefined
          ? currentField.unique()
          : yield* FieldUnique.create(snapshotField.unique);

      if (
        currentField.notNull().equals(targetNotNull) &&
        currentField.unique().equals(targetUnique)
      ) {
        return ok(table);
      }

      const spec = TableUpdateFieldConstraintsSpec.create({
        fieldId,
        dbFieldName,
        previousNotNull: currentField.notNull(),
        nextNotNull: targetNotNull,
        previousUnique: currentField.unique(),
        nextUnique: targetUnique,
      });

      const updateResult = yield* await service.tableUpdateFlow.execute(
        context,
        { table },
        (candidate) =>
          spec.mutate(candidate).map((updated) => TableUpdateResult.create(updated, spec)),
        { publishEvents: true }
      );

      return ok(updateResult.table);
    });
  }
}
