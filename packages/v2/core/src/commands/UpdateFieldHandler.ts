import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  type FieldConversionPreparation,
  FieldConversionPreparationService,
} from '../application/services/FieldConversionPreparationService';
import { FieldOperationPluginRunner } from '../application/services/FieldOperationPluginRunner';
import { prepareFieldOperationSideEffectPlugins } from '../application/services/FieldOperationSideEffectPluginSupport';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import {
  FieldUpdateSideEffectService,
  type FieldUpdateSideEffectResult,
} from '../application/services/FieldUpdateSideEffectService';
import { isCompoundLinkTextConversionField } from '../application/services/LinkTextConversionBatch';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { DbFieldName } from '../domain/table/fields/DbFieldName';
import type { Field } from '../domain/table/fields/Field';
import type { FieldId } from '../domain/table/fields/FieldId';
import { ConditionalLookupField } from '../domain/table/fields/types/ConditionalLookupField';
import { ConditionalRollupField } from '../domain/table/fields/types/ConditionalRollupField';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { UpdateLinkRelationshipSpec } from '../domain/table/specs/field-updates/UpdateLinkRelationshipSpec';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { TableUpdateFieldHasErrorSpec } from '../domain/table/specs/TableUpdateFieldHasErrorSpec';
import { TableUpdateFieldTypeSpec } from '../domain/table/specs/TableUpdateFieldTypeSpec';
import type { Table } from '../domain/table/Table';
import type { IComputedFieldBackfillService } from '../ports/ComputedFieldBackfillService';
import { NoopComputedFieldBackfillService } from '../ports/defaults/NoopComputedFieldBackfillService';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import { FieldOperationKind, FieldOperationTargetKind } from '../ports/FieldOperationPlugin';
import {
  NoopTableSchemaCoordination,
  withTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import { createUndoRedoCommand } from '../ports/UndoRedoStore';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { UpdateFieldCommand } from './UpdateFieldCommand';

export class UpdateFieldResult {
  private constructor(
    readonly table: Table,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(table: Table, events: ReadonlyArray<IDomainEvent>): UpdateFieldResult {
    return new UpdateFieldResult(table, [...events]);
  }
}

@CommandHandler(UpdateFieldCommand)
@injectable()
export class UpdateFieldHandler implements ICommandHandler<UpdateFieldCommand, UpdateFieldResult> {
  constructor(
    @inject(v2CoreTokens.fieldConversionPreparationService)
    private readonly fieldConversionPreparationService: FieldConversionPreparationService,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.fieldUpdateSideEffectService)
    private readonly fieldUpdateSideEffectService: FieldUpdateSideEffectService,
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    private readonly fieldOperationPluginRunner: FieldOperationPluginRunner,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.fieldUndoRedoSnapshotService)
    private readonly fieldUndoRedoSnapshotService: FieldUndoRedoSnapshotService,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination(),
    @inject(v2CoreTokens.computedFieldBackfillService)
    private readonly computedFieldBackfillService: Pick<
      IComputedFieldBackfillService,
      'assertCanBackfill'
    > = new NoopComputedFieldBackfillService()
  ) {}

  private isValuePreservingConversion(
    specs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>,
    fieldId: FieldId
  ): boolean {
    const targetFieldId = fieldId.toString();
    return specs.some(
      (spec) =>
        spec instanceof TableUpdateFieldTypeSpec &&
        spec.isValuePreservingConversion() &&
        spec.newField().id().toString() === targetFieldId
    );
  }

  private ensureFieldDbFieldName(
    field: Field,
    fallbackDbFieldName?: string
  ): Result<void, DomainError> {
    if (field.dbFieldName().isOk()) {
      return ok(undefined);
    }

    const candidate = fallbackDbFieldName ?? field.id().toString();
    return DbFieldName.rehydrate(candidate).andThen((dbFieldName) =>
      field.setDbFieldName(dbFieldName)
    );
  }

  private ensureTypeConversionSpecDbFieldNames(
    specs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>,
    fallbackDbFieldName?: string
  ): Result<void, DomainError> {
    for (const spec of specs) {
      if (!(spec instanceof TableUpdateFieldTypeSpec)) {
        continue;
      }

      const oldFieldResult = this.ensureFieldDbFieldName(spec.oldField(), fallbackDbFieldName);
      if (oldFieldResult.isErr()) {
        return err(oldFieldResult.error);
      }

      const newFieldResult = this.ensureFieldDbFieldName(spec.newField(), fallbackDbFieldName);
      if (newFieldResult.isErr()) {
        return err(newFieldResult.error);
      }
    }

    return ok(undefined);
  }

  /**
   * A conditional rollup whose condition still names a deleted field must stay
   * errored when an update rebuilds it. Rebuilding from its definition drops
   * hasError, and the following self-backfill would let the computed SQL drop
   * the unresolvable predicate and persist unfiltered aggregates (T8898).
   */
  private withUnresolvableConditionalRollupErrors(
    specs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>,
    hostTable: Table,
    foreignTables: ReadonlyArray<Table>
  ): ReadonlyArray<ISpecification<Table, ITableSpecVisitor>> {
    const errorSpecs: ISpecification<Table, ITableSpecVisitor>[] = [];
    for (const spec of specs) {
      if (!(spec instanceof TableUpdateFieldTypeSpec)) {
        continue;
      }

      const newField = spec.newField();
      if (!(newField instanceof ConditionalRollupField) || newField.hasError().isError()) {
        continue;
      }

      const foreignTable = foreignTables.find((candidate) =>
        candidate.id().equals(newField.foreignTableId())
      );
      // Unverifiable metadata (for example a cross-base foreign table) keeps the
      // existing behavior instead of blocking a valid recovery.
      if (!foreignTable) {
        continue;
      }

      const referencesResolve = newField.hasResolvableReferences(hostTable, foreignTable);
      // A source conversion that makes the aggregate impossible is an error the
      // rebuild must preserve. Only an already errored field can carry it: a
      // healthy legacy definition keeps computing as before.
      const preservesSourceError =
        !newField.hasSupportedSourceType(foreignTable) && spec.oldField().hasError().isError();
      if (referencesResolve && !preservesSourceError) {
        continue;
      }

      // Keep the error through the canonical transition: setting it also drops
      // the reference rows and any stored value the unfiltered aggregate could
      // otherwise leave behind. A rebuild that skipped it would re-register the
      // rollup, so a later source conversion could revive it while the predicate
      // is still gone.
      errorSpecs.push(TableUpdateFieldHasErrorSpec.setError(newField.id(), newField.hasError()));
    }

    return errorSpecs.length === 0 ? specs : [...specs, ...errorSpecs];
  }

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: UpdateFieldCommand
  ): Promise<Result<UpdateFieldResult, DomainError>> {
    // Every field update persists field metadata from a table snapshot. Even a
    // rename, default-value, or formatting change replaces the stored options
    // row, and a dbFieldName change renames the physical column. Hold the
    // table's exclusive schema lease across the metadata read, DDL, and write
    // so a concurrent record write cannot commit from the previous snapshot.
    // Inside an existing transaction the helper uses its nonblocking
    // transaction-scoped acquisition, so a busy table returns a conflict
    // instead of waiting on a lock the transaction may already be holding.
    return withTableSchemaCoordination(
      context,
      this.tableSchemaCoordination,
      [command.tableId.toString()],
      'exclusive',
      async (coordinatedContext) => {
        const preparation = await this.fieldConversionPreparationService.prepare(
          coordinatedContext,
          command
        );
        if (preparation.isErr()) return err(preparation.error);
        return this.execute(coordinatedContext, command, preparation.value);
      }
    );
  }

  private async execute(
    context: ExecutionContextPort.IExecutionContext,
    command: UpdateFieldCommand,
    preparation: FieldConversionPreparation
  ): Promise<Result<UpdateFieldResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<UpdateFieldResult, DomainError>(async function* () {
      const { table, previousField, foreignTables, plannedSideEffects } = preparation;
      yield* handler.ensureTypeConversionSpecDbFieldNames(preparation.updateSpecs);
      const updateSpecs = handler.withUnresolvableConditionalRollupErrors(
        preparation.updateSpecs,
        table,
        foreignTables
      );
      const hasTypeConversion = preparation.isTypeConversion;
      // A compound ownership move is recovered as one host operation; its fields
      // must not publish independent undo entries or materialize record snapshots.
      const isCompoundConversion = isCompoundLinkTextConversionField(
        context,
        table.id().toString(),
        command.fieldId.toString()
      );
      // Value-preserving conversions (e.g. singleSelect → text) keep every
      // stored cell verbatim, so materializing the whole column into the
      // undo/redo snapshots would be pure waste: replaying the meta change
      // alone restores the field, and the replay path already skips value
      // writes when a snapshot carries no records.
      const includeSnapshotRecords =
        hasTypeConversion && !handler.isValuePreservingConversion(updateSpecs, command.fieldId);
      if (preparation.isNoop) {
        return ok(UpdateFieldResult.create(table, []));
      }

      const basePluginContext = {
        kind: FieldOperationKind.update,
        executionContext: context,
        table,
        target: {
          kind: FieldOperationTargetKind.direct,
          sourceOperation: FieldOperationKind.update,
          sourceTable: table,
        },
        payload: {
          fieldId: command.fieldId,
          fieldUpdate: command.fieldUpdate,
          previousField,
          updateSpecs,
          foreignTables,
          allowNoop: command.allowNoop,
        },
        isTransactionBound: false,
      } as const;
      const pluginExecution =
        yield* await handler.fieldOperationPluginRunner.prepare(basePluginContext);
      const sideEffectPluginExecution = yield* await prepareFieldOperationSideEffectPlugins({
        runner: handler.fieldOperationPluginRunner,
        executionContext: context,
        sourceOperation: FieldOperationKind.update,
        sourceTable: table,
        foreignTables,
        sideEffects: plannedSideEffects,
      });
      yield* await pluginExecution.guard();
      yield* await sideEffectPluginExecution.guard();

      if (preparation.requiresDataRewrite) {
        const projectedTable = preparation.projectedTable;
        const projectedField = yield* projectedTable.getField((field) =>
          field.id().equals(command.fieldId)
        );
        // A same-shape conditional lookup rebuild can update display settings without
        // recomputing cells. Replay that clears a stored error still needs a backfill.
        const isConditionalLookupDisplayUpdate =
          !hasTypeConversion &&
          previousField instanceof ConditionalLookupField &&
          projectedField instanceof ConditionalLookupField &&
          previousField
            .conditionalLookupOptions()
            .equals(projectedField.conditionalLookupOptions()) &&
          !(
            ExecutionContextPort.isUndoRedoReplay(context) &&
            previousField.hasError().isError() &&
            !projectedField.hasError().isError()
          );
        if (
          projectedField.computed().toBoolean() &&
          !projectedField.hasError().isError() &&
          !isConditionalLookupDisplayUpdate &&
          !updateSpecs.some(
            (spec) =>
              spec instanceof TableUpdateFieldHasErrorSpec &&
              spec.fieldId().equals(command.fieldId) &&
              spec.isSettingError()
          )
        ) {
          yield* await handler.computedFieldBackfillService.assertCanBackfill(context, {
            table: projectedTable,
            field: projectedField,
          });
        }
      }

      // A relationship-only change can discard links without changing the field type.
      // Redo repeats the narrowing, but undo needs the original multi-link cells.
      const narrowsCrossTableLinks =
        !hasTypeConversion &&
        Boolean(context.windowId) &&
        !ExecutionContextPort.isUndoRedoReplay(context) &&
        updateSpecs.some(
          (spec) =>
            spec instanceof UpdateLinkRelationshipSpec &&
            spec.fieldId().equals(command.fieldId) &&
            !spec.previousConfig().foreignTableId().equals(table.id()) &&
            spec.previousConfig().foreignTableId().equals(spec.nextConfig().foreignTableId()) &&
            spec.previousRelationship().isMultipleValue() &&
            !spec.nextRelationship().isMultipleValue()
        );
      let oldFieldSnapshot = isCompoundConversion
        ? undefined
        : yield* await handler.fieldUndoRedoSnapshotService.capture(
            context,
            table,
            command.fieldId,
            { includeRecords: includeSnapshotRecords }
          );
      const truncated =
        narrowsCrossTableLinks && oldFieldSnapshot
          ? yield* await handler.fieldUndoRedoSnapshotService.captureMultipleLinks(
              context,
              table,
              previousField
            )
          : undefined;
      if (truncated?.length && oldFieldSnapshot) {
        oldFieldSnapshot = { ...oldFieldSnapshot, records: truncated };
      }

      const relatedViewQueryChanges: Array<
        FieldUpdateSideEffectResult['viewQueryChanges'][number]
      > = [];
      const projectedField = yield* preparation.projectedTable.getField((field) =>
        field.id().equals(command.fieldId)
      );
      let reciprocalTable: Table | undefined;
      if (
        !(previousField instanceof LinkField) &&
        projectedField instanceof LinkField &&
        !projectedField.isOneWay()
      ) {
        const target = projectedField.foreignTableId();
        reciprocalTable = table.id().equals(target)
          ? table
          : foreignTables.find((candidate) => candidate.id().equals(target));
        if (!reciprocalTable) {
          return err(domainError.invariant({ message: 'Missing prepared reciprocal table' }));
        }
      }
      // 6. Execute update flow with the already-loaded table
      const updateResult = yield* await handler.tableUpdateFlow.execute(
        context,
        { table }, // Pass the already-loaded table to avoid reloading
        (tableToUpdate) =>
          tableToUpdate.update((mutator) =>
            mutator.updateField(command.fieldId, updateSpecs, { foreignTables })
          ),
        {
          // The next field in the batch reloads this table before the outer
          // transaction commits, after this field's metadata and DDL are done.
          finalizeWithinTransaction: isCompoundConversion,
          reciprocalTable,
          hooks: {
            prepare: async (transactionContext, updatedTable) =>
              safeTry<ReadonlyArray<IDomainEvent>, DomainError>(async function* () {
                const effectiveUpdatedField = yield* updatedTable.getField((f) =>
                  f.id().equals(command.fieldId)
                );

                const beforePersistResult = await pluginExecution.beforePersist(
                  transactionContext,
                  {
                    ...basePluginContext,
                    executionContext: transactionContext,
                    table: updatedTable,
                    result: {
                      updatedField: effectiveUpdatedField,
                    },
                    isTransactionBound: true,
                  }
                );
                if (beforePersistResult.isErr()) {
                  return err(beforePersistResult.error);
                }

                const sideEffectBeforePersistResult =
                  await sideEffectPluginExecution.beforePersist(transactionContext);
                if (sideEffectBeforePersistResult.isErr()) {
                  return err(sideEffectBeforePersistResult.error);
                }

                const prepareEvents = yield* await handler.fieldUpdateSideEffectService.prepare(
                  transactionContext,
                  {
                    table: updatedTable,
                    updatedField: effectiveUpdatedField,
                    previousField,
                    updateSpecs,
                    foreignTables,
                  }
                );

                return ok([...prepareEvents]);
              }),
            afterPersist: async (transactionContext, updatedTable) =>
              safeTry<{ events: ReadonlyArray<IDomainEvent>; table: Table }, DomainError>(
                async function* () {
                  const effectiveUpdatedField = yield* updatedTable.getField((f) =>
                    f.id().equals(command.fieldId)
                  );

                  const allEvents: IDomainEvent[] = [];
                  const sideEffectResult =
                    yield* await handler.fieldUpdateSideEffectService.execute(transactionContext, {
                      table: updatedTable,
                      updatedField: effectiveUpdatedField,
                      previousField,
                      updateSpecs,
                      foreignTables,
                    });
                  allEvents.push(...sideEffectResult.events);
                  relatedViewQueryChanges.push(
                    ...(sideEffectResult.viewQueryChanges ?? []).filter(
                      ({ previous }) => previous.tableId !== table.id().toString()
                    )
                  );

                  return ok({ events: allEvents, table: sideEffectResult.updatedTable });
                }
              ),
          },
        }
      );

      if (oldFieldSnapshot) {
        const newFieldSnapshot = yield* await handler.fieldUndoRedoSnapshotService.capture(
          context,
          updateResult.table,
          command.fieldId,
          { includeRecords: includeSnapshotRecords }
        );
        // FK and junction conversions have different tie breakers. Read the actual survivor.
        const expectedLinks = truncated?.length
          ? yield* await handler.fieldUndoRedoSnapshotService.captureSurvivingLinks(
              context,
              updateResult.table,
              command.fieldId,
              truncated
            )
          : undefined;
        yield* await handler.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          updateResult.table.id(),
          {
            undoCommand: createUndoRedoCommand(
              hasTypeConversion ? 'ReplayFieldTypeConversion' : 'ApplyFieldSnapshot',
              {
                baseId: table.baseId().toString(),
                tableId: table.id().toString(),
                snapshot: oldFieldSnapshot,
                ...(expectedLinks || relatedViewQueryChanges.length
                  ? { expectedSnapshot: { ...newFieldSnapshot, records: expectedLinks } }
                  : {}),
                ...(relatedViewQueryChanges.length
                  ? {
                      relatedViewQueries: relatedViewQueryChanges.map(({ previous, next }) => ({
                        snapshot: previous,
                        expected: next,
                      })),
                    }
                  : {}),
              }
            ),
            redoCommand: createUndoRedoCommand(
              hasTypeConversion ? 'ReplayFieldTypeConversion' : 'ApplyFieldSnapshot',
              {
                baseId: updateResult.table.baseId().toString(),
                tableId: updateResult.table.id().toString(),
                snapshot: newFieldSnapshot,
                ...(expectedLinks || relatedViewQueryChanges.length
                  ? { expectedSnapshot: { ...oldFieldSnapshot, records: truncated } }
                  : {}),
                ...(relatedViewQueryChanges.length
                  ? {
                      relatedViewQueries: relatedViewQueryChanges.map(({ previous, next }) => ({
                        snapshot: next,
                        expected: previous,
                      })),
                    }
                  : {}),
              }
            ),
          }
        );
      }

      const updatedFieldForPlugin = yield* updateResult.table.getField((f) =>
        f.id().equals(command.fieldId)
      );
      const notifyAfterCommit = async () => {
        const committedContext = ExecutionContextPort.withoutTransaction(context);
        await pluginExecution.afterCommit({
          ...basePluginContext,
          executionContext: committedContext,
          table: updateResult.table,
          result: {
            updatedField: updatedFieldForPlugin,
          },
        });
        await sideEffectPluginExecution.afterCommit(committedContext);
      };
      const metaTransaction = ExecutionContextPort.getUnitOfWorkTransaction(context, 'meta');
      const commitContext = metaTransaction
        ? { ...context, transaction: metaTransaction }
        : context;
      if (!ExecutionContextPort.registerAfterCommit(commitContext, notifyAfterCommit)) {
        await notifyAfterCommit();
      }

      return ok(UpdateFieldResult.create(updateResult.table, updateResult.events));
    });
  }
}
