import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { CreateFieldCommand } from '../../commands/CreateFieldCommand';
import { reconcileComputedSnapshot } from '../../commands/reconcileComputedSnapshot';
import { UpdateFieldCommand, type IFieldUpdateInput } from '../../commands/UpdateFieldCommand';
import { BaseId } from '../../domain/base/BaseId';
import { domainError, isNotFoundError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { composeAndSpecsOrUndefined } from '../../domain/shared/specification/composeAndSpecs';
import type { RecordFieldChangeDTO } from '../../domain/table/events/RecordFieldValuesDTO';
import { RecordsBatchUpdated } from '../../domain/table/events/RecordsBatchUpdated';
import type { Field } from '../../domain/table/fields/Field';
import { FieldId } from '../../domain/table/fields/FieldId';
import { extractLookupDisplayOptionsPatch } from '../../domain/table/fields/lookupFormulaOptions';
import { withoutAttachmentPublicAccess } from '../../domain/table/fields/types/AttachmentPublicAccess';
import { ConditionalLookupField } from '../../domain/table/fields/types/ConditionalLookupField';
import { ConditionalRollupField } from '../../domain/table/fields/types/ConditionalRollupField';
import { FieldHasError } from '../../domain/table/fields/types/FieldHasError';
import { FieldNotNull } from '../../domain/table/fields/types/FieldNotNull';
import { FieldUnique } from '../../domain/table/fields/types/FieldUnique';
import { FormulaField } from '../../domain/table/fields/types/FormulaField';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { RollupField } from '../../domain/table/fields/types/RollupField';
import { UserField } from '../../domain/table/fields/types/UserField';
import {
  createUpdateRecordBuildContext,
  type UpdateRecordBuildContext,
  type UpdateRecordItem,
} from '../../domain/table/methods/records';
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
import {
  FIELD_TRASH_VALUES_PAGE_SIZE,
  type FieldTrashRecordValues,
} from '../../ports/FieldTrashRepository';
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
import {
  fieldsAfterReplay,
  viewColumnMetaAfterReplay,
  viewQueryAfterReplay,
  type FieldsAfterReplay,
} from './fieldReplayViewSettings';
import { FieldSnapshotLinkOrders } from './FieldSnapshotLinkOrders';
import { FieldUndoRedoSnapshotService } from './FieldUndoRedoSnapshotService';
import { areRecordFieldValuesEqual } from './RecordFieldValueEquality';
import { createStoredLinkFilter, type StoredLinkFilter } from './storedLinkValues';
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

/**
 * Field order is represented canonically by orderedFieldIds; persisted numeric gaps are incidental.
 * `conditionKinds` is about the other fields of the table, and entries from before it have none.
 */
const normalizeFieldSnapshotForConflict = (
  snapshot: UndoRedoFieldSnapshot
): UndoRedoFieldSnapshot => ({
  ...snapshot,
  conditionKinds: undefined,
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
  // Only an in-place conditional lookup update rebuilds the inner field from nested options.
  // Regular lookups and conversions resolve it from the source and take display overrides only.
  const updateConditionalLookup =
    field.type === 'conditionalLookup' &&
    replayOptions?.currentField instanceof ConditionalLookupField;
  const innerOptions =
    !updateConditionalLookup && 'innerOptions' in field
      ? extractLookupDisplayOptionsPatch(field.innerOptions)
      : undefined;
  const fieldOptions = (() => {
    if (updateConditionalLookup && field.innerOptions) {
      return { ...field.options, innerOptions: field.innerOptions };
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
    ...(innerOptions ? { innerOptions } : {}),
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

/**
 * All a field lacks of its constraints that an attempt brought back without going on to the end.
 * The others came with the field, and another window can have changed them since.
 */
const constraintsPutOff = ({
  notNull,
}: UndoRedoFieldSnapshot['field']): Pick<UndoRedoFieldSnapshot['field'], 'notNull'> =>
  notNull ? { notNull } : {};

/** The error of a formula is that a field it reads is gone, or has one itself. */
const readsAll = (formula: FormulaField, table: Table): boolean =>
  formula
    .expression()
    .getReferencedFieldIds()
    .map((fieldIds) =>
      fieldIds.every((fieldId) =>
        table
          .getField((field) => field.id().equals(fieldId))
          .match(
            (field) => !field.hasError().isError(),
            () => false
          )
      )
    )
    .unwrapOr(false);

type FieldReplayUpdateEvent = {
  recordId: string;
  oldVersion: number;
  newVersion: number;
  changes: ReadonlyArray<RecordFieldChangeDTO>;
};

/** A column that gets values back. */
type FieldValueTarget = {
  readonly table: Table;
  readonly field: Field;
  readonly keepsWrittenCells: boolean;
  readonly buildContext: UpdateRecordBuildContext;
};

/** What there is to write of some values, given what their cells have now. */
type FieldValueWrites = {
  readonly linkOrders?: FieldSnapshotLinkOrders;
  readonly batches: ReadonlyArray<ReadonlyArray<RecordUpdateResult>>;
  readonly updates: ReadonlyArray<FieldReplayUpdateEvent>;
};

type FieldUndoRedoReplayParams = {
  baseId: string;
  tableId: string;
  snapshot: UndoRedoFieldSnapshot;
  /** The values to write back, where the snapshot does not have them itself. */
  values?: FieldTrashRecordValues;
  expectedSnapshot?: UndoRedoFieldSnapshot;
  relatedViewQueries?: ReadonlyArray<UndoRedoRelatedViewQueryReplay>;
  /**
   * What stays as it is of a field the table has, with what other windows changed since it is back.
   * `cells`: values go only into the cells that have none. `field`: that, and all else of the
   * field, with what the filters, sorts and groups of a view say about it.
   */
  keeps?: 'cells' | 'field';
  /** Runs in the transaction that writes the values, when there are any to write. */
  onValuesWritten?: (
    transactionContext: ExecutionContextPort.IExecutionContext
  ) => Promise<Result<void, DomainError>>;
};

const hasValues = ({ values, snapshot }: FieldUndoRedoReplayParams): boolean =>
  values?.hasValues ?? Boolean(snapshot.records?.length);

/**
 * The table as the replay found it, kept for its retry, which finds the changes of the first, and
 * whether that wrote the values.
 */
type ReplayStart = { table?: Table; valuesWritten?: boolean };

/** `isMultipleUser`: a user field with a list in each cell instead of one user. */
export type FieldTypeNow = { readonly type: string; readonly isMultipleUser: boolean };

/**
 * Whether the values a snapshot has of a field can go into it as it is now. Those of a link can
 * either way: they are written the way it holds them.
 */
export const canHoldValuesOf = (
  field: UndoRedoFieldSnapshot['field'],
  now: FieldTypeNow
): boolean =>
  now.type === field.type &&
  (field.type !== 'user' || now.isMultipleUser === Boolean(field.options?.isMultiple));

const isEmptyCell = (value: unknown): boolean =>
  value == null || (Array.isArray(value) && value.length === 0);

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

  /** The type of each field the table has now, by id. */
  async fieldTypes(
    context: ExecutionContextPort.IExecutionContext,
    baseId: string,
    tableId: string
  ): Promise<Result<ReadonlyMap<string, FieldTypeNow>, DomainError>> {
    const table = await this.loadTable(context, baseId, tableId);
    return table.map(
      (loaded) =>
        new Map(
          loaded.getFields().map((field) => [
            field.id().toString(),
            {
              type: field.type().toString(),
              isMultipleUser: field instanceof UserField && field.multiplicity().toBoolean(),
            },
          ])
        )
    );
  }

  /** Whether the other half of a link cannot come with it: another field has its id by now. */
  async isOtherHalfTaken(
    context: ExecutionContextPort.IExecutionContext,
    field: UndoRedoFieldSnapshot['field']
  ): Promise<Result<boolean, DomainError>> {
    if (field.type !== 'link' || !field.options.symmetricFieldId) return ok(false);
    const { foreignTableId, symmetricFieldId } = field.options;
    const foreignTable = await this.loadTableById(context, foreignTableId);
    return foreignTable.map((table) => {
      const other = table.getFields().find((each) => each.id().toString() === symmetricFieldId);
      const isOtherHalf =
        other instanceof LinkField &&
        !other.isOneWay() &&
        other.symmetricFieldId()?.toString() === field.id;
      return other !== undefined && !isOtherHalf;
    });
  }

  /** What a replay does last, for a field whose values an earlier one wrote. */
  async replayConstraints(
    context: ExecutionContextPort.IExecutionContext,
    params: { baseId: string; tableId: string; field: UndoRedoFieldSnapshot['field'] }
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const fieldId = yield* FieldId.create(params.field.id);
      const table = yield* await service.loadTable(context, params.baseId, params.tableId);
      // Another window can have deleted it since.
      if (table.getField((field) => field.id().equals(fieldId)).isErr()) return ok(table);
      return service.applyDeferredConstraints(
        context,
        table,
        fieldId,
        constraintsPutOff(params.field)
      );
    });
  }

  @TraceSpan({
    component: 'service',
    attributes: (context, { tableId, snapshot, values }: FieldUndoRedoReplayParams) => ({
      [TeableSpanAttributes.TABLE_ID]: tableId,
      [TeableSpanAttributes.FIELD_ID]: snapshot.field.id,
      'teable.undo_redo.mode': context.undoRedo?.mode ?? 'normal',
      'teable.undo_redo.view_snapshot_count': snapshot.views.length,
      // Nobody has counted those that are read by pages.
      ...(values ? {} : { 'teable.undo_redo.record_value_count': snapshot.records?.length ?? 0 }),
    }),
  })
  async replay(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams
  ): Promise<Result<Table, DomainError>> {
    const start: ReplayStart = {};
    const first = await this.replayOnce(context, params, start);
    if (first.isOk() || first.error.code !== 'view.version_conflict') {
      return first;
    }
    // A concurrent metadata write, such as a trash restore creating a sibling field
    // while this field is already live, can bump a view version between the replay's
    // metadata load and its write. Reload the metadata and replay the snapshot once;
    // a second conflict stays terminal.
    return this.replayOnce(context, params, start);
  }

  private async replayOnce(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams,
    start: ReplayStart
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
            return service.replaySnapshot(transactionContext, params, start);
          },
          { scope: 'meta' }
        );
      } else {
        table = yield* await service.replaySnapshot(context, params, start);
      }

      if (!hasValues(params)) return ok(table);

      // Field/view metadata commits together. Record replay retains its existing top-level
      // DomainWriteTransaction owner, rather than trying to publish data events in a borrowed tx.
      const fieldId = yield* FieldId.create(params.snapshot.field.id);
      if (!start.valuesWritten) {
        const { values, onValuesWritten } = params;
        const column = {
          // As loaded: a table with changes made to it does not say whether other tables read it,
          // and the fields there that do would not follow the values.
          table: yield* await service.loadTable(context, params.baseId, params.tableId),
          fieldId,
          keepsWrittenCells: params.keeps !== undefined,
          onValuesWritten,
        };
        yield* values
          ? await service.replayFieldValuePages(context, { ...column, values })
          : await service.replayFieldValues(context, {
              ...column,
              records: params.snapshot.records ?? [],
            });
        start.valuesWritten = true;
      }
      const latestTable = yield* await service.loadTable(context, params.baseId, params.tableId);
      const { field } = params.snapshot;
      return service.applyDeferredConstraints(
        context,
        latestTable,
        fieldId,
        params.keeps === 'field' ? constraintsPutOff(field) : field
      );
    });
  }

  private async replaySnapshot(
    context: ExecutionContextPort.IExecutionContext,
    params: FieldUndoRedoReplayParams,
    start: ReplayStart
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const fieldId = yield* FieldId.create(params.snapshot.field.id);
      const table = yield* await service.loadTable(context, params.baseId, params.tableId);
      start.table ??= table;
      const currentFieldResult = table.getField((field) => field.id().equals(fieldId));
      const currentField = currentFieldResult.isOk() ? currentFieldResult.value : undefined;
      const deferConstraintEnforcement = hasValues(params);

      const isKept = currentField !== undefined && params.keeps === 'field';
      if (currentField && !isKept) {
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
      } else if (!currentField) {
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
                fieldReferenceRestore: {
                  tableId: params.tableId,
                  fieldIds: new Set([fieldId.toString()]),
                  dependentFieldIds: crossBaseDependentFieldIds,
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
        params.snapshot.views as ReadonlyArray<UndoRedoFieldViewSnapshot>,
        {
          ...fieldsAfterReplay(start.table, latestTable, fieldId, params.snapshot.conditionKinds),
          isKept,
        }
      );
      // Whether a field that stays as it is has an error depends on what it reads now.
      if (!isKept) {
        latestTable = yield* await service.applyFieldHasErrorSnapshot(
          context,
          latestTable,
          fieldId,
          params.snapshot
        );
      }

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
            targetIds.push(yield* RecordId.forLookup(id));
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
    viewSnapshots: ReadonlyArray<UndoRedoFieldViewSnapshot>,
    fields: FieldsAfterReplay
  ): Promise<Result<Table, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Table, DomainError>(async function* () {
      const spec = yield* service.buildViewSnapshotSpec(table, fieldId, viewSnapshots, fields);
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
    viewSnapshots: ReadonlyArray<UndoRedoFieldViewSnapshot>,
    fields: FieldsAfterReplay
  ) {
    const columnMetaUpdates: Array<TableViewColumnMetaUpdate> = [];
    const queryDefaultsUpdates: Array<TableViewQueryDefaultsUpdate> = [];
    const snapshotsByViewId = new Map<string, UndoRedoFieldViewSnapshot>(
      viewSnapshots.map((snapshot) => [snapshot.viewId, snapshot])
    );

    for (const view of table.views()) {
      const snapshot = snapshotsByViewId.get(view.id().toString());
      const queryResult = view
        .queryDefaults()
        .andThen((now) =>
          viewQueryAfterReplay(table, fields, now, snapshot).map((next) => ({ now, next }))
        );
      if (queryResult.isErr()) {
        return err(queryResult.error);
      }
      const { now, next } = queryResult.value;
      if (snapshot || next !== now) {
        queryDefaultsUpdates.push({ viewId: view.id(), queryDefaults: next });
      }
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
      if (snapshot.columnMeta === null && !fields.isKept) {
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
      } else if (snapshot.columnMeta) {
        const currentMetaForTarget = nextMetaRaw[targetFieldId];
        const savedMeta = viewColumnMetaAfterReplay(table, fields, fieldId, snapshot.columnMeta);
        const restoredMeta = {
          // A view that hides columns hides new ones too, which the saved settings do not contradict.
          ...(fields.isCreated ? {} : currentMetaForTarget),
          ...savedMeta,
          ...(fields.isKept ? currentMetaForTarget : {}),
        };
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
        // A full batch is followed by a query for the next one, which a page of values never has.
        batchSize: FIELD_TRASH_VALUES_PAGE_SIZE + 1,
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
    const totalChunkCount = Math.ceil(updates.length / chunkSize);
    for (let chunkIndex = 0; chunkIndex < totalChunkCount; chunkIndex++) {
      const chunk = updates.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize);
      const totals = { totalRecordCount: updates.length, totalChunkCount };
      events.push(this.buildRecordsBatchUpdatedEvent(table, chunk, chunkIndex, totals));
    }

    return events;
  }

  private buildRecordsBatchUpdatedEvent(
    table: Table,
    updates: ReadonlyArray<FieldReplayUpdateEvent>,
    chunkIndex: number,
    totals: { totalRecordCount: number; totalChunkCount: number }
  ): RecordsBatchUpdated {
    return RecordsBatchUpdated.create({
      tableId: table.id(),
      baseId: table.baseId(),
      updates,
      source: 'user',
      // A long column refreshes the table once, like a large paste, instead of sending every
      // record on its own. No operation id: automations would merge their runs by it.
      orchestration: { ...totals, chunkIndex, scope: 'chunk' },
    });
  }

  private reconcilePersistedUpdateEvents(
    updates: ReadonlyArray<FieldReplayUpdateEvent>,
    updatedRecords: TableRecordRepositoryPort.UpdateManyStreamResult['updatedRecords']
  ): FieldReplayUpdateEvent[] {
    const updatesWithChanges = updates.filter((update) => update.changes.length > 0);
    const persistedRecords = new Map(
      updatedRecords.map((record) => [record.recordId.toString(), record])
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

  private fieldValueTarget(params: {
    table: Table;
    fieldId: FieldId;
    keepsWrittenCells: boolean;
  }): Result<FieldValueTarget, DomainError> {
    const { table, fieldId, keepsWrittenCells } = params;
    return table
      .getField((candidate) => candidate.id().equals(fieldId))
      .map((field) => ({
        table,
        field,
        keepsWrittenCells,
        buildContext: createUpdateRecordBuildContext(table),
      }));
  }

  /** One for each time the column is written: see {@link createStoredLinkFilter}. */
  private storedLinkFilter({
    table,
    field,
    keepsWrittenCells,
  }: FieldValueTarget): StoredLinkFilter | undefined {
    return createStoredLinkFilter(
      { tables: this.tableRepository, records: this.tableRecordQueryRepository },
      field,
      keepsWrittenCells ? table : undefined
    );
  }

  private async planFieldValues(
    context: ExecutionContextPort.IExecutionContext,
    { table, field, keepsWrittenCells, buildContext }: FieldValueTarget,
    stored: NonNullable<UndoRedoFieldSnapshot['records']>,
    storedLinks: StoredLinkFilter | undefined
  ): Promise<Result<FieldValueWrites, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<FieldValueWrites, DomainError>(async function* () {
      const fieldId = field.id();
      const fieldIdText = fieldId.toString();
      const targetRecordIds: RecordId[] = [];
      const targetRecordIdsByText = new Map<string, RecordId>();
      for (const record of stored) {
        const recordId = yield* RecordId.forLookup(record.recordId);
        targetRecordIds.push(recordId);
        targetRecordIdsByText.set(record.recordId, recordId);
      }

      if (targetRecordIds.length === 0) {
        return ok({ batches: [], updates: [] });
      }

      const currentSnapshots = yield* await service.loadFieldValueSnapshotsByRecordId(
        context,
        table,
        fieldId,
        targetRecordIds
      );

      // Another window can have deleted a record since. The others still get their values back.
      const records = stored.filter((record) => currentSnapshots.has(record.recordId));
      const linkOrders = storedLinks ? new FieldSnapshotLinkOrders() : undefined;
      const storedValues = records.map((record) => {
        linkOrders?.capture(record.recordId, fieldIdText, record.value);
        return record.value;
      });
      const values = storedLinks ? yield* await storedLinks(context, storedValues) : storedValues;
      const updateItems: UpdateRecordItem[] = [];
      const pendingUpdates: Array<{
        recordId: string;
        oldVersion: number;
        oldValue: unknown;
      }> = [];

      for (const [index, record] of records.entries()) {
        const value = values[index] ?? null;
        const currentSnapshot = currentSnapshots.get(record.recordId);
        const recordId = targetRecordIdsByText.get(record.recordId);
        if (!currentSnapshot || !recordId) {
          return err(
            domainError.notFound({
              code: 'record.not_found',
              message: 'Record not found',
            })
          );
        }

        if (areRecordFieldValuesEqual(currentSnapshot.value, value)) {
          continue;
        }
        if (keepsWrittenCells && !isEmptyCell(currentSnapshot.value)) continue;

        updateItems.push({
          recordId,
          fieldValues: new Map([[fieldIdText, value]]),
        });
        pendingUpdates.push({
          recordId: record.recordId,
          oldVersion: currentSnapshot.version,
          oldValue: currentSnapshot.value,
        });
      }

      const updates: FieldReplayUpdateEvent[] = [];
      const batches: Array<ReadonlyArray<RecordUpdateResult>> = [];
      let resolvedUpdateIndex = 0;
      const updateBatches = table.updateRecordsStream(updateItems, {
        typecast: false,
        stored: true,
        buildContext,
      });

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
                newValue: updateResult.record.fields().get(fieldId)?.toValue() ?? null,
              },
            ],
          });
          resolvedUpdateIndex += 1;
        }

        batches.push(batchResult.value);
      }

      if (resolvedUpdateIndex !== pendingUpdates.length) {
        return err(
          domainError.unexpected({
            code: 'undo_redo.field_replay.update_count_mismatch',
            message: 'Field undo/redo replay updates did not match the expected record count',
          })
        );
      }

      return ok({ batches, updates, linkOrders });
    });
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
      keepsWrittenCells: boolean;
    } & Pick<FieldUndoRedoReplayParams, 'onValuesWritten'>
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const target = yield* service.fieldValueTarget(params);
      const { batches, updates, linkOrders } = yield* await service.planFieldValues(
        context,
        target,
        params.records,
        service.storedLinkFilter(target)
      );
      if (updates.length === 0) {
        return ok(undefined);
      }

      yield* await service.domainWriteTransaction.execute(context, async (transactionContext) => {
        const persistResult = await service.tableRecordRepository.updateManyStream(
          transactionContext,
          params.table,
          batches.map((batch) => ok(batch)),
          linkOrders ? { snapshotLinkOrder: linkOrders.get } : undefined
        );
        if (persistResult.isErr()) {
          return err(persistResult.error);
        }
        const noted = await params.onValuesWritten?.(transactionContext);
        if (noted?.isErr()) return err(noted.error);
        const events = service.buildRecordsBatchUpdatedEvents(
          params.table,
          service.reconcilePersistedUpdateEvents(updates, persistResult.value.updatedRecords)
        );
        return ok(domainWrite.fromEvents(undefined, events));
      });

      return ok(undefined);
    });
  }

  /**
   * The same in one transaction too, but never with more than a page of the values in memory: each
   * page is written, and what others have to hear of it stored, before the next one is read.
   */
  @TraceSpan({
    component: 'service',
    attributes: (context, params: { table: Table; fieldId: FieldId }) => ({
      [TeableSpanAttributes.TABLE_ID]: params.table.id().toString(),
      [TeableSpanAttributes.FIELD_ID]: params.fieldId.toString(),
      'teable.undo_redo.mode': context.undoRedo?.mode ?? 'normal',
    }),
  })
  private async replayFieldValuePages(
    context: ExecutionContextPort.IExecutionContext,
    params: {
      table: Table;
      fieldId: FieldId;
      values: FieldTrashRecordValues;
      keepsWrittenCells: boolean;
    } & Pick<FieldUndoRedoReplayParams, 'onValuesWritten'>
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const target = yield* service.fieldValueTarget(params);
      yield* await service.domainWriteTransaction.executeStream<void>(
        context,
        async (transactionContext, events) => {
          const storedLinks = service.storedLinkFilter(target);
          let pageOrders: FieldSnapshotLinkOrders | undefined;
          let hasUpdates = false;
          let chunkIndex = 0;
          let written: TableRecordRepositoryPort.UpdateManyStreamResult['updatedRecords'][number][] =
            [];

          async function* writePages(): AsyncGenerator<
            Result<ReadonlyArray<RecordUpdateResult>, DomainError>
          > {
            for await (const page of params.values.pages(transactionContext)) {
              if (page.isErr()) return yield err(page.error);
              const planned = await service.planFieldValues(
                transactionContext,
                target,
                page.value,
                storedLinks
              );
              if (planned.isErr()) return yield err(planned.error);
              hasUpdates ||= planned.value.updates.length > 0;

              written = [];
              // The repository has written a batch when it asks for the next.
              pageOrders = planned.value.linkOrders;
              for (const batch of planned.value.batches) yield ok(batch);
              pageOrders = undefined;

              const updates = service.reconcilePersistedUpdateEvents(
                planned.value.updates,
                written
              );
              if (updates.length === 0) continue;
              // The transaction replaces the totals once the last page is there.
              const totals = { totalRecordCount: 0, totalChunkCount: 0 };
              const stored = await events.append([
                service.buildRecordsBatchUpdatedEvent(params.table, updates, chunkIndex++, totals),
              ]);
              if (stored.isErr()) return yield err(stored.error);
            }
          }

          const persistResult = await service.tableRecordRepository.updateManyStream(
            transactionContext,
            params.table,
            writePages(),
            {
              unbounded: true,
              snapshotLinkOrder: storedLinks ? (...ids) => pageOrders?.get(...ids) : undefined,
              onBatchUpdated: ({ updatedRecords }) => void written.push(...updatedRecords),
            }
          );
          if (persistResult.isErr()) return err(persistResult.error);
          const noted = hasUpdates ? await params.onValuesWritten?.(transactionContext) : undefined;
          return noted ?? ok(undefined);
        },
        // As without pages: a deadlock tries again, and nobody waits for automations.
        { retry: true, deliverInBackground: true }
      );
      return ok(undefined);
    });
  }

  private async applyFieldHasErrorSnapshot(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    snapshot: UndoRedoFieldSnapshot
  ): Promise<Result<Table, DomainError>> {
    const { hasError } = snapshot;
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

    if (
      currentField instanceof FormulaField &&
      nextHasError.isError() &&
      readsAll(currentField, table)
    ) {
      return ok(table);
    }

    if (currentField instanceof RollupField || currentField instanceof ConditionalRollupField) {
      // A stale error from a deleted dependency can clear when it returns. A newly
      // incompatible aggregate must stay in error even if the snapshot was healthy.
      const foreign = await this.rollupSourceTable(context, table, currentField);
      if (foreign) {
        const resolved =
          currentField instanceof ConditionalRollupField
            ? currentField.hasResolvableReferences(table, foreign)
            : currentField
                .linkField(table)
                .map((link) => link.foreignTableId().equals(foreign.id()))
                .unwrapOr(false) &&
              foreign.getField((field) => field.id().equals(currentField.lookupFieldId())).isOk();
        const live = reconcileComputedSnapshot(snapshot.field, table, [foreign], context);
        if (live.isErr()) return err(live.error);
        if ((!resolved || Boolean(live.value.rollupError)) === currentHasError.isError())
          return ok(table);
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

  private async rollupSourceTable(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    field: RollupField | ConditionalRollupField
  ): Promise<Table | undefined> {
    if (table.id().equals(field.foreignTableId())) return table;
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
    return foreignTable;
  }

  private async applyDeferredConstraints(
    context: ExecutionContextPort.IExecutionContext,
    table: Table,
    fieldId: FieldId,
    snapshotField: Pick<UndoRedoFieldSnapshot['field'], 'notNull' | 'unique'>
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
