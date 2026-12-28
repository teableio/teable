import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  type IForeignTableLoaderService,
  NullForeignTableLoaderService,
} from '../application/services/ForeignTableLoaderService';
import { type IRecordChangedValueDecoratorService } from '../application/services/RecordChangedValueDecoratorService';
import { areRecordFieldValuesEqual } from '../application/services/RecordFieldValueEquality';
import { requireRecordUpdateSnapshot } from '../application/services/RecordMutationSnapshotContract';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { sharedRecordWritePlan } from '../application/services/RecordWriteCoordinationPlan';
import { RecordWritePluginRunner } from '../application/services/RecordWritePluginRunner';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { withRecordWriteCoordination } from '../application/services/withRecordWriteCoordination';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { RecordFieldChangeDTO } from '../domain/table/events/RecordFieldValuesDTO';
import { RecordReordered } from '../domain/table/events/RecordReordered';
import { RecordUpdated } from '../domain/table/events/RecordUpdated';
import { FieldKeyType } from '../domain/table/fields/FieldKeyType';
import { isOmittedComputedEventField } from '../domain/table/fields/fieldPredicates';
import { FieldType } from '../domain/table/fields/FieldType';
import type { FieldKeyMapping } from '../domain/table/records/RecordCreateResult';
import { RecordUpdateResult as SingleRecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import { RecordByIdSpec } from '../domain/table/records/specs/RecordByIdSpec';
import { SetRowOrderValueSpec } from '../domain/table/records/specs/values/SetRowOrderValueSpec';
import { TableRecord } from '../domain/table/records/TableRecord';
import type { Table } from '../domain/table/Table';
import { NoopRecordOrderColumnPreparer } from '../ports/defaults/NoopRecordOrderColumnPreparer';
import { domainWrite, type IDomainWriteTransaction } from '../ports/DomainWriteTransaction';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import type { IRecordOrderCalculator } from '../ports/RecordOrderCalculator';
import type { IRecordOrderColumnPreparer } from '../ports/RecordOrderColumnPreparer';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import * as TableRecordQueryRepositoryPort from '../ports/TableRecordQueryRepository';
import * as TableRecordRepositoryPort from '../ports/TableRecordRepository';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import { composeUndoRedoCommands, createUndoRedoCommand } from '../ports/UndoRedoStore';
import { buildUserAvatarUrl } from '../ports/UserAvatarUrl';
import { toTableRecord } from './shared/toTableRecord';
import { UpdateRecordCommand } from './UpdateRecordCommand';

const buildScopedUpdateForbiddenError = (tableId: string) =>
  domainError.forbidden({
    code: 'record_write_plugin.scope_forbidden',
    message: 'Record write target includes rows outside the allowed scope.',
    details: {
      operation: RecordWriteOperationKind.updateOne,
      tableId,
      requestedRecordCount: 1,
      authorizedRecordCount: 0,
    },
  });

const buildScopedUpdateFieldsForbiddenError = (tableId: string, deniedFieldIds: string[]) =>
  domainError.forbidden({
    code: 'record_write_plugin.update_fields_forbidden',
    message: 'Record write target includes fields outside the allowed scope.',
    details: {
      operation: RecordWriteOperationKind.updateOne,
      tableId,
      deniedFieldIds,
    },
  });

const areFieldValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true;
  }

  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }

  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
};
const isResolvedLinkCellValue = (cellValue: unknown): boolean => {
  if (cellValue == null) {
    return false;
  }

  const values = Array.isArray(cellValue) ? cellValue : [cellValue];
  if (!values.length) {
    return false;
  }

  return values.every(
    (value) =>
      value != null &&
      typeof value === 'object' &&
      typeof (value as { title?: unknown }).title === 'string'
  );
};

export class UpdateRecordResult {
  private constructor(
    readonly record: TableRecord,
    readonly events: ReadonlyArray<IDomainEvent>,
    readonly fieldKeyMapping: FieldKeyMapping,
    readonly computedChanges?: ReadonlyMap<string, unknown>,
    readonly recordActors?: TableRecordRepositoryPort.RecordActorAttribution
  ) {}

  static create(
    record: TableRecord,
    events: ReadonlyArray<IDomainEvent>,
    fieldKeyMapping: FieldKeyMapping = new Map(),
    computedChanges?: ReadonlyMap<string, unknown>,
    recordActors?: TableRecordRepositoryPort.RecordActorAttribution
  ): UpdateRecordResult {
    return new UpdateRecordResult(
      record,
      [...events],
      fieldKeyMapping,
      computedChanges,
      recordActors
    );
  }
}

@injectable()
export class UpdateRecordApplicationService {
  constructor(
    @inject(v2CoreTokens.tableQueryService)
    private readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: TableRecordQueryRepositoryPort.ITableRecordQueryRepository,
    @inject(v2CoreTokens.recordOrderCalculator)
    private readonly recordOrderCalculator: IRecordOrderCalculator,
    @inject(v2CoreTokens.recordMutationSpecResolverService)
    private readonly recordMutationSpecResolver: RecordMutationSpecResolverService,
    @inject(v2CoreTokens.recordChangedValueDecoratorService)
    private readonly recordChangedValueDecoratorService: IRecordChangedValueDecoratorService,
    @inject(v2CoreTokens.recordWritePluginRunner)
    private readonly recordWritePluginRunner: RecordWritePluginRunner,
    @inject(v2CoreTokens.recordWriteSideEffectService)
    private readonly recordWriteSideEffectService: RecordWriteSideEffectService,
    @inject(v2CoreTokens.recordWriteUndoRedoPlanService)
    private readonly recordWriteUndoRedoPlanService: RecordWriteUndoRedoPlanService,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.domainWriteTransaction)
    private readonly domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: IForeignTableLoaderService = new NullForeignTableLoaderService(),
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination(),
    @inject(v2CoreTokens.recordOrderColumnPreparer)
    private readonly orderColumnPreparer: IRecordOrderColumnPreparer = new NoopRecordOrderColumnPreparer()
  ) {}

  @TraceSpan()
  async execute(
    context: ExecutionContextPort.IExecutionContext,
    command: UpdateRecordCommand
  ): Promise<Result<UpdateRecordResult, DomainError>> {
    if (command.order) {
      const table = await this.tableQueryService.getById(context, command.tableId);
      if (table.isErr()) return err(table.error);
      const view = table.value.getView(command.order.viewId);
      if (view.isErr()) return err(view.error);
      const prepared = await this.orderColumnPreparer.prepareOrderColumn(
        context,
        table.value,
        command.order.viewId
      );
      if (prepared.isErr()) return err(prepared.error);
      if (!prepared.value) {
        const orders = await this.recordOrderCalculator.calculateOrders(
          context,
          table.value,
          command.order.viewId,
          command.order.anchorId,
          command.order.position,
          1
        );
        if (orders.isErr()) return err(orders.error);
      }
    }
    return withRecordWriteCoordination({
      context,
      tableId: command.tableId,
      coordination: this.tableSchemaCoordination,
      initialPlan: sharedRecordWritePlan,
      loadTable: () => this.tableQueryService.getById(context, command.tableId),
      planForTable: (table) =>
        this.recordWriteSideEffectService.planCoordination(context, table, {
          hasOrder: false,
          fieldValues: command.fieldValues,
          fieldKeyType: command.fieldKeyType,
          typecast: command.typecast,
        }),
      execute: (table) => this.executeWrite(context, command, table),
    });
  }

  private async executeWrite(
    context: ExecutionContextPort.IExecutionContext,
    command: UpdateRecordCommand,
    table: Table
  ): Promise<Result<UpdateRecordResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<UpdateRecordResult, DomainError>(async function* () {
      const updateRecordSpan = context.tracer?.startSpan('teable.UpdateRecordHandler.updateRecord');
      const resolvedFieldValues = yield* handler.recordWriteSideEffectService.prepareFieldValues(
        table,
        command.fieldValues,
        command.fieldKeyType
      );
      const pluginExecution = yield* await handler.recordWritePluginRunner.prepare({
        kind: RecordWriteOperationKind.updateOne,
        executionContext: context,
        table,
        payload: {
          recordId: command.recordId,
          fieldValues: resolvedFieldValues,
          fieldKeyType: command.fieldKeyType,
          typecast: command.typecast,
        },
        isTransactionBound: false,
      });
      yield* await pluginExecution.guard();
      const pluginRecordSpec = yield* pluginExecution.getRecordSpec();

      // Query the current record after plugin guard passes to capture old values and row order.
      const currentRecordResult = await handler.tableRecordQueryRepository.findOne(
        context,
        table,
        command.recordId,
        { mode: 'stored', includeOrders: true }
      );
      if (currentRecordResult.isErr()) {
        return err(
          await handler.tableQueryService.resolveRecordSchemaError(
            context,
            table,
            currentRecordResult.error
          )
        );
      }
      const currentRecord = currentRecordResult.value;
      const currentRecordEntity = yield* toTableRecord(table, currentRecord);
      if (pluginRecordSpec) {
        if (!pluginRecordSpec.isSatisfiedBy(currentRecordEntity)) {
          return err(buildScopedUpdateForbiddenError(table.id().toString()));
        }
      }
      const allowedFieldIdsForCurrentRecord =
        yield* pluginExecution.getUpdateFieldIdsForRecord(currentRecordEntity);
      if (allowedFieldIdsForCurrentRecord) {
        const deniedFieldIds = [...resolvedFieldValues.keys()].filter(
          (fieldId) => !allowedFieldIdsForCurrentRecord.has(fieldId)
        );
        if (deniedFieldIds.length) {
          return err(buildScopedUpdateFieldsForbiddenError(table.id().toString(), deniedFieldIds));
        }
      }

      // Computed assignments are ignored, but only after checking the record and write scope.
      // Count known computed IDs so unknown fields still reach normal field validation.
      if (!command.order && resolvedFieldValues.size > 0) {
        let computedAssignmentCount = 0;
        for (const field of table.getFields()) {
          if (field.computed().toBoolean() && resolvedFieldValues.has(field.id().toString())) {
            computedAssignmentCount++;
          }
        }
        if (computedAssignmentCount === resolvedFieldValues.size) {
          const fields = { ...currentRecord.fields };
          const fieldKeyMapping: FieldKeyMapping = new Map();
          for (const field of table.getFields()) {
            const fieldId = field.id().toString();
            if (
              fields[fieldId] == null ||
              (field.type().equals(FieldType.link()) && !isResolvedLinkCellValue(fields[fieldId]))
            ) {
              delete fields[fieldId];
            }
            if (command.fieldKeyType !== FieldKeyType.Id) {
              fieldKeyMapping.set(
                fieldId,
                handler.recordWriteSideEffectService.outputFieldKey(field, command.fieldKeyType)
              );
            }
          }
          const record = yield* TableRecord.fromRawFieldValues({
            id: command.recordId.toString(),
            tableId: table.id(),
            fields,
          });
          updateRecordSpan?.end();
          return ok(
            UpdateRecordResult.create(record, [], fieldKeyMapping, undefined, currentRecord)
          );
        }
      }

      const preparedUpdate = yield* await handler.recordWriteSideEffectService.prepareUpdate(
        context,
        table,
        resolvedFieldValues,
        command.typecast,
        handler.recordWriteUndoRedoPlanService
      );
      const tableForUpdate = preparedUpdate.table;
      const tableUpdateResult = preparedUpdate.updateResult;
      const sideEffectUndoRedoPlan = preparedUpdate.undoRedoPlan;

      // A reorder without field values (e.g. gallery card drag sends `fields: {}`)
      // only persists the row order; there is no field mutation to build.
      const isOrderOnly = command.order != null && resolvedFieldValues.size === 0;

      // table.updateRecord internally uses FieldByKeySpec for intelligent field lookup
      // and returns fieldKeyMapping (fieldId -> originalKey)
      const recordUpdateResult = isOrderOnly
        ? undefined
        : yield* tableForUpdate.updateRecord(command.recordId, resolvedFieldValues, {
            typecast: command.typecast,
          });
      const requestFieldKeyMapping: FieldKeyMapping =
        recordUpdateResult?.fieldKeyMapping ?? new Map();
      updateRecordSpan?.end();

      // Resolve values that require external lookups (user/link)
      let mutateSpec = recordUpdateResult?.mutateSpec;
      let updatedRecord =
        recordUpdateResult?.record ??
        (yield* TableRecord.create({
          id: command.recordId,
          tableId: table.id(),
          fieldValues: [],
        }));
      // Undo/redo values come from snapshots persisted by the server before the original
      // write. Re-resolving them would reject historical user references after membership
      // revocation (or account deletion) and would overwrite the stored presentation snapshot.
      // Only the replay service can install this execution context; public writes still resolve.
      const needsResolution =
        mutateSpec != null &&
        !ExecutionContextPort.isUndoRedoReplay(context) &&
        (yield* handler.recordMutationSpecResolver.needsResolution(mutateSpec));
      const retainedUserFieldIds =
        needsResolution && context.config?.retainStoredUsersOnUpdate
          ? tableForUpdate
              .getFields()
              .filter(
                (field) =>
                  field.type().equals(FieldType.user()) &&
                  !field.computed().toBoolean() &&
                  resolvedFieldValues.get(field.id().toString()) != null
              )
              .map((field) => field.id())
          : undefined;
      if (mutateSpec && needsResolution) {
        // Attachment and link resolution keep their normal pre-transaction timing.
        const resolvedSpec = yield* await handler.recordMutationSpecResolver.resolveAndReplace(
          context,
          table.id(),
          mutateSpec,
          retainedUserFieldIds?.length ? { phase: 'non-users' } : undefined
        );
        if (resolvedSpec !== mutateSpec) {
          mutateSpec = resolvedSpec;
          updatedRecord = yield* mutateSpec.mutate(updatedRecord);
        }
      }

      // T7251: create a missing row-order column on the non-tx handle
      // before this request transaction takes table locks. calculateOrders
      // inside the transaction would either hang on CIC or 55P03-fail ADD COLUMN.
      let nextOrder: number | undefined;
      if (command.order) {
        const orderValues = yield* await handler.recordOrderCalculator.calculateOrders(
          context,
          tableForUpdate,
          command.order.viewId,
          command.order.anchorId,
          command.order.position,
          1
        );
        nextOrder = orderValues[0];
      }

      const committedResult = await handler.domainWriteTransaction.execute(
        context,
        async (transactionContext) => {
          return safeTry(async function* () {
            let tableEvents: ReadonlyArray<IDomainEvent> = [];
            if (tableUpdateResult) {
              const tableFlowResult = yield* await handler.tableUpdateFlow.execute(
                transactionContext,
                { table },
                () => ok(tableUpdateResult),
                { publishEvents: false }
              );
              tableEvents = tableFlowResult.events;
            }
            let specToPersist = mutateSpec;
            let recordToPersist = updatedRecord;
            if (specToPersist && retainedUserFieldIds?.length) {
              // Lock and read the exact cell before retaining anything; a concurrent removal
              // between the planning read and persistence must not turn into a re-addition.
              const { records } = yield* await handler.tableRecordQueryRepository.find(
                transactionContext,
                tableForUpdate,
                RecordByIdSpec.create(command.recordId),
                {
                  mode: 'stored',
                  lockForUpdate: true,
                  projectionFieldIds: retainedUserFieldIds,
                }
              );
              const stored = records[0];
              if (!stored) {
                return err(
                  domainError.notFound({ code: 'record.not_found', message: 'Record not found' })
                );
              }
              specToPersist = yield* await handler.recordMutationSpecResolver.resolveAndReplace(
                transactionContext,
                tableForUpdate.id(),
                specToPersist,
                { phase: 'users', storedFields: stored.fields }
              );
              recordToPersist = yield* specToPersist.mutate(recordToPersist);
            }
            yield* await pluginExecution.beforePersist(transactionContext);
            let mutation: TableRecordRepositoryPort.RecordMutationResult = {
              mutationApplied: false,
            };
            if (specToPersist) {
              const fillLinkTitleForeignTables =
                yield* await handler.foreignTableLoaderService.loadForLinkTitleFill(
                  transactionContext,
                  [specToPersist]
                );
              mutation = yield* await handler.tableRecordRepository.updateOne(
                transactionContext,
                tableForUpdate,
                command.recordId,
                specToPersist,
                {
                  ...(fillLinkTitleForeignTables.size > 0
                    ? { fillLinkTitles: true, fillLinkTitleForeignTables }
                    : {}),
                }
              );
            }

            let previousOrder: number | undefined;
            if (command.order && nextOrder !== undefined) {
              const viewId = command.order.viewId;
              const viewIdText = viewId.toString();
              previousOrder = currentRecord.orders?.[viewIdText] ?? currentRecord.autoNumber;
              if (previousOrder !== nextOrder) {
                const orderOnlyRecord = yield* TableRecord.create({
                  id: command.recordId,
                  tableId: table.id(),
                  fieldValues: [],
                });
                const orderUpdate = SingleRecordUpdateResult.create(
                  orderOnlyRecord,
                  new SetRowOrderValueSpec(viewId, nextOrder)
                );
                const persistOrderResult = await handler.tableRecordRepository.updateManyStream(
                  transactionContext,
                  tableForUpdate,
                  (function* () {
                    yield ok([orderUpdate]);
                  })()
                );
                if (persistOrderResult.isErr()) {
                  return err(persistOrderResult.error);
                }
              }
            }

            const noOpCurrentRecord =
              mutation.mutationApplied === false
                ? yield* await handler.tableRecordQueryRepository.findOne(
                    transactionContext,
                    tableForUpdate,
                    command.recordId,
                    { mode: 'stored' }
                  )
                : undefined;

            const changes: RecordFieldChangeDTO[] = [];
            const mutationApplied = mutation.mutationApplied !== false;
            // Shared-lease writers can commit after the pre-read. Compare the
            // repository's before/after images, not the stale planning record.
            const updateSnapshot = mutation.updateSnapshot;
            const previousFieldValues = updateSnapshot?.previous.fields ?? currentRecord.fields;
            const currentFieldValues = updateSnapshot?.current.fields;
            const changedFieldValues = new Map<string, unknown>(
              mutationApplied ? mutation.changedFields : undefined
            );
            const computedFieldIds = new Set(
              tableForUpdate
                .getFields()
                .filter((field) => isOmittedComputedEventField(field))
                .map((field) => field.id().toString())
            );
            for (const fieldId of computedFieldIds) {
              changedFieldValues.delete(fieldId);
            }
            if (mutationApplied) {
              for (const entry of recordToPersist.fields().entries()) {
                const fieldId = entry.fieldId.toString();
                const newValue = entry.value.toValue();
                if (changedFieldValues.has(fieldId) || computedFieldIds.has(fieldId)) {
                  continue;
                }
                if (!areFieldValuesEqual(previousFieldValues[fieldId], newValue)) {
                  changedFieldValues.set(fieldId, newValue);
                }
              }
            }
            if (currentFieldValues) {
              for (const fieldId of changedFieldValues.keys()) {
                // Repository changedFields carries presentation normalization
                // (notably canonical user avatars); the snapshot is the fallback.
                if (
                  !mutation.changedFields?.has(fieldId) &&
                  Object.hasOwn(currentFieldValues, fieldId)
                ) {
                  changedFieldValues.set(fieldId, currentFieldValues[fieldId]);
                }
              }
            }
            // The repository returns requested columns even when only another
            // column changed. Gate events on storage values before attachment
            // signing adds presentation-only URLs; keep all values available
            // to decorate the response.
            const eventFieldIds = new Set<string>();
            for (const [fieldId, value] of changedFieldValues) {
              if (!areRecordFieldValuesEqual(previousFieldValues[fieldId], value)) {
                eventFieldIds.add(fieldId);
              }
            }
            const updatedFieldValues =
              yield* await handler.recordChangedValueDecoratorService.decorateChangedFields(
                tableForUpdate,
                command.recordId.toString(),
                changedFieldValues.size > 0 ? changedFieldValues : undefined,
                previousFieldValues
              );
            for (const [fieldId, newValue] of updatedFieldValues ?? new Map<string, unknown>()) {
              if (!eventFieldIds.has(fieldId) || computedFieldIds.has(fieldId)) {
                continue;
              }
              let oldValue = previousFieldValues[fieldId];
              const field = tableForUpdate.getField(
                (candidate) => candidate.id().toString() === fieldId
              );
              if (field.isOk() && field.value.type().equals(FieldType.user())) {
                // Match query/bulk presentation without replacing the actual
                // before-image's users with either requested or pre-read IDs.
                const withCanonicalAvatar = (value: unknown): unknown => {
                  if (value == null || typeof value !== 'object') return value;
                  const user = value as Record<string, unknown>;
                  if (typeof user.id !== 'string' || user.id.length === 0) return value;
                  const avatarUrl = buildUserAvatarUrl(user.id);
                  return user.avatarUrl === avatarUrl ? value : { ...user, avatarUrl };
                };
                oldValue = Array.isArray(oldValue)
                  ? oldValue.map(withCanonicalAvatar)
                  : withCanonicalAvatar(oldValue);
                if (areFieldValuesEqual(oldValue, newValue)) {
                  continue;
                }
              }
              changes.push({
                fieldId,
                oldValue,
                newValue,
              });
            }

            const oldVersion = updateSnapshot?.oldVersion ?? currentRecord.version;
            const newVersion = updateSnapshot?.newVersion ?? oldVersion + 1;
            const events: IDomainEvent[] = [...tableEvents];
            if (changes.length > 0) {
              events.push(
                RecordUpdated.create({
                  tableId: table.id(),
                  baseId: table.baseId(),
                  recordId: command.recordId,
                  oldVersion,
                  newVersion,
                  changes,
                  source: 'user',
                })
              );
            }

            if (command.order && previousOrder !== nextOrder) {
              events.push(
                RecordReordered.create({
                  tableId: table.id(),
                  baseId: table.baseId(),
                  viewId: command.order.viewId,
                  recordIds: [command.recordId],
                  ordersByRecordId: {
                    [command.recordId.toString()]: nextOrder as number,
                  },
                  previousOrdersByRecordId:
                    previousOrder !== undefined
                      ? {
                          [command.recordId.toString()]: previousOrder,
                        }
                      : {},
                })
              );
            }

            return ok(
              domainWrite.fromEvents(
                {
                  mutation,
                  previousOrder,
                  nextOrder,
                  updatedFieldValues,
                  changes,
                  recordToPersist,
                  noOpCurrentRecord,
                  recordActors: noOpCurrentRecord ?? mutation.recordActors,
                },
                events,
                { tables: [tableForUpdate] }
              )
            );
          });
        }
      );
      if (committedResult.isErr()) {
        return err(
          await handler.tableQueryService.resolveRecordSchemaError(
            context,
            tableForUpdate,
            committedResult.error
          )
        );
      }
      const committed = committedResult.value;

      const mutationResult = committed.value;
      const events = committed.events;

      // Build extended field key mapping that includes all fields (including computed fields)
      // This ensures computed field values can be keyed by field name when fieldKeyType is 'name'
      const extendedFieldKeyMapping = new Map(requestFieldKeyMapping);
      if (command.fieldKeyType !== FieldKeyType.Id) {
        for (const field of table.getFields()) {
          const fieldIdStr = field.id().toString();
          const key = handler.recordWriteSideEffectService.outputFieldKey(
            field,
            command.fieldKeyType
          );
          extendedFieldKeyMapping.set(fieldIdStr, key);
        }
      }

      const orderUndoCommands =
        command.order && mutationResult.previousOrder !== mutationResult.nextOrder
          ? [
              createUndoRedoCommand('ApplyRecordOrders', {
                tableId: table.id().toString(),
                viewId: command.order.viewId.toString(),
                ...(isOrderOnly ? { source: 'recordUpdate' as const } : {}),
                records: [
                  {
                    recordId: command.recordId.toString(),
                    ...(mutationResult.previousOrder !== undefined
                      ? { order: mutationResult.previousOrder }
                      : {}),
                  },
                ],
              }),
            ]
          : [];
      const orderRedoCommands =
        command.order && mutationResult.previousOrder !== mutationResult.nextOrder
          ? [
              createUndoRedoCommand('ApplyRecordOrders', {
                tableId: table.id().toString(),
                viewId: command.order.viewId.toString(),
                ...(isOrderOnly ? { source: 'recordUpdate' as const } : {}),
                records: [
                  {
                    recordId: command.recordId.toString(),
                    ...(mutationResult.nextOrder !== undefined
                      ? { order: mutationResult.nextOrder }
                      : {}),
                  },
                ],
              }),
            ]
          : [];

      if (mutationResult.changes.length > 0) {
        const updateSnapshotResult = requireRecordUpdateSnapshot(
          {
            operation: 'update',
            tableId: table.id().toString(),
            recordId: command.recordId.toString(),
          },
          mutationResult.mutation.updateSnapshot
        );
        if (updateSnapshotResult.isErr()) {
          return err(updateSnapshotResult.error);
        }
        yield* await handler.undoRedoStackService.appendRecordUpdateFromSnapshot(
          toUndoRedoStackAppendContext(context),
          {
            tableId: table.id(),
            recordId: command.recordId,
            snapshot: updateSnapshotResult.value,
            fieldIds: mutationResult.changes.map((change) => change.fieldId),
            undoCommandsAfter: [...sideEffectUndoRedoPlan.undoCommands, ...orderUndoCommands],
            redoCommandsBefore: [...sideEffectUndoRedoPlan.redoCommands, ...orderRedoCommands],
          }
        );
      } else if (
        sideEffectUndoRedoPlan.undoCommands.length > 0 ||
        sideEffectUndoRedoPlan.redoCommands.length > 0 ||
        orderUndoCommands.length > 0 ||
        orderRedoCommands.length > 0
      ) {
        yield* await handler.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          table.id(),
          {
            undoCommand: composeUndoRedoCommands([
              ...sideEffectUndoRedoPlan.undoCommands,
              ...orderUndoCommands,
            ]),
            redoCommand: composeUndoRedoCommands([
              ...sideEffectUndoRedoPlan.redoCommands,
              ...orderRedoCommands,
            ]),
          }
        );
      }
      await pluginExecution.afterCommit();

      const mergedRecord = yield* TableRecord.fromRawFieldValues({
        id: command.recordId.toString(),
        tableId: table.id(),
        fields: {
          ...Object.fromEntries(
            Object.entries(mutationResult.noOpCurrentRecord?.fields ?? currentRecord.fields).filter(
              ([, value]) => value !== null && value !== undefined
            )
          ),
          // No-op mutations have no persisted replacement values. Keep the
          // transaction-current database value rather than replacing it with
          // an id-only typecast request that never reached storage.
          ...(mutationResult.mutation.mutationApplied === false
            ? {}
            : Object.fromEntries(
                mutationResult.recordToPersist
                  .fields()
                  .entries()
                  .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
              )),
          ...(mutationResult.updatedFieldValues
            ? Object.fromEntries(mutationResult.updatedFieldValues)
            : {}),
        },
      });
      const responseFields = Object.fromEntries(
        mergedRecord
          .fields()
          .entries()
          .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
      );
      const changedResponseFieldIds = new Set([
        ...requestFieldKeyMapping.keys(),
        ...(mutationResult.updatedFieldValues?.keys() ?? []),
        ...(mutationResult.mutation.changedFields?.keys() ?? []),
        ...(mutationResult.mutation.computedChanges?.keys() ?? []),
      ]);
      for (const field of tableForUpdate.getFields()) {
        if (!field.type().equals(FieldType.link())) {
          continue;
        }

        const fieldId = field.id().toString();
        if (
          changedResponseFieldIds.has(fieldId) ||
          isResolvedLinkCellValue(responseFields[fieldId])
        ) {
          continue;
        }

        delete responseFields[fieldId];
      }
      const responseRecord = yield* TableRecord.fromRawFieldValues({
        id: command.recordId.toString(),
        tableId: table.id(),
        fields: responseFields,
      });

      return ok(
        UpdateRecordResult.create(
          responseRecord,
          events,
          extendedFieldKeyMapping,
          mutationResult.mutation.computedChanges,
          mutationResult.recordActors
        )
      );
    });
  }
}
