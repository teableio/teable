import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  type FieldDeletionPreparation,
  FieldDeletionPreparationService,
} from '../application/services/FieldDeletionPreparationService';
import { FieldDeletionSideEffectService } from '../application/services/FieldDeletionSideEffectService';
import { withFieldDeletionBoundaries } from '../application/services/FieldDeletionUndo';
import {
  FieldOperationPluginRunner,
  type FieldOperationPluginExecution,
} from '../application/services/FieldOperationPluginRunner';
import { prepareFieldOperationSideEffectPlugins } from '../application/services/FieldOperationSideEffectPluginSupport';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  shouldAppendUndoRedoEntry,
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { Field } from '../domain/table/fields/Field';
import type { Table } from '../domain/table/Table';
import { Table as TableAggregate } from '../domain/table/Table';
import { NoopFieldTrashRepository } from '../ports/defaults/NoopFieldTrashRepository';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import {
  requireRecordValuesTrashId,
  type IFieldDeleteSnapshotSink,
  type IFieldDeleteSnapshotSinkCompletion,
} from '../ports/FieldDeleteSnapshotSink';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type IFieldOperationDeleteContext,
} from '../ports/FieldOperationPlugin';
import type { IFieldTrashRepository } from '../ports/FieldTrashRepository';
import type { ITableRepository } from '../ports/TableRepository';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import {
  composeUndoRedoCommands,
  createUndoRedoCommand,
  type UndoRedoCommandData,
  type UndoRedoCommandLeafData,
  type UndoRedoFieldSnapshot,
} from '../ports/UndoRedoStore';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { DeleteFieldsCommand } from './DeleteFieldsCommand';
import { undoFromFieldTrash } from './fieldTrashUndo';
import { sourcesFirst } from './restoreFieldOrder';
import { withFieldDeletionCoordination } from './withFieldDeletionCoordination';

export class DeleteFieldsResult {
  private constructor(
    readonly table: Table,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(table: Table, events: ReadonlyArray<IDomainEvent>): DeleteFieldsResult {
    return new DeleteFieldsResult(table, [...events]);
  }
}

@CommandHandler(DeleteFieldsCommand)
@injectable()
export class DeleteFieldsHandler implements ICommandHandler<
  DeleteFieldsCommand,
  DeleteFieldsResult
> {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.fieldDeletionSideEffectService)
    private readonly fieldDeletionSideEffectService: FieldDeletionSideEffectService,
    @inject(v2CoreTokens.fieldDeletionPreparationService)
    private readonly fieldDeletionPreparationService: FieldDeletionPreparationService,
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    private readonly fieldOperationPluginRunner: FieldOperationPluginRunner,
    @inject(v2CoreTokens.fieldUndoRedoSnapshotService)
    private readonly fieldUndoRedoSnapshotService: FieldUndoRedoSnapshotService,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.fieldDeleteSnapshotSink)
    private readonly fieldDeleteSnapshotSink: IFieldDeleteSnapshotSink,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination(),
    @inject(v2CoreTokens.fieldTrashRepository)
    private readonly fieldTrashRepository: IFieldTrashRepository = new NoopFieldTrashRepository()
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: DeleteFieldsCommand
  ): Promise<Result<DeleteFieldsResult, DomainError>> {
    return withFieldDeletionCoordination(
      context,
      command.tableId,
      this.tableSchemaCoordination,
      () => this.execute(context, command)
    );
  }

  private async execute(
    context: ExecutionContextPort.IExecutionContext,
    command: DeleteFieldsCommand
  ): Promise<Result<DeleteFieldsResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<DeleteFieldsResult, DomainError>(async function* () {
      const events: IDomainEvent[] = [];

      const tableSpec = yield* TableAggregate.specs(command.baseId).byId(command.tableId).build();
      const initialTable = yield* await handler.tableRepository.findOne(context, tableSpec);
      const { fieldIds, trashId: replayTrashId } = command;
      const isReplay = ExecutionContextPort.isUndoRedoReplay(context);
      if (replayTrashId && (context.undoRedo?.mode !== 'redo' || !context.undoRedo.operationId)) {
        return err(
          domainError.validation({ message: 'Field trash replay requires a redo operation' })
        );
      }
      const hasCommittedDataPhase = replayTrashId
        ? (transactionContext: ExecutionContextPort.IExecutionContext) =>
            handler.fieldDeleteSnapshotSink.hasCompletedReplay?.(
              transactionContext,
              command.tableId.toString(),
              replayTrashId
            ) ?? Promise.resolve(ok(false))
        : undefined;
      const dataPhaseCommitted = hasCommittedDataPhase
        ? yield* await hasCommittedDataPhase(context)
        : false;
      const fieldsById = new Map<string, Field>();
      for (const field of initialTable.getFields()) {
        fieldsById.set(field.id().toString(), field);
      }
      const targetFields: Field[] = [];
      for (const fieldId of fieldIds) {
        const field = fieldsById.get(fieldId.toString());
        if (field) targetFields.push(field);
      }
      if (targetFields.length !== fieldIds.length) {
        if (targetFields.length === 0 && dataPhaseCommitted) {
          return ok(DeleteFieldsResult.create(initialTable, []));
        }
        return err(domainError.notFound({ message: 'Field not found' }));
      }
      const preparation = yield* await handler.fieldDeletionPreparationService.prepare(
        context,
        {
          baseId: command.baseId,
          tableId: command.tableId,
          fieldIds,
        },
        { table: initialTable }
      );

      const usesSnapshotSink = !dataPhaseCommitted && (!isReplay || Boolean(replayTrashId));
      // The sink copies the values inside the database; reading them here would hold every
      // deleted column in memory.
      const valuesInTrash =
        usesSnapshotSink && handler.fieldDeleteSnapshotSink.storesRecordValues === true;
      // In the order an undo creates them in: each after the fields it is computed from.
      const targetSnapshots = usesSnapshotSink
        ? sourcesFirst(
            yield* await handler.fieldUndoRedoSnapshotService.captureMany(
              context,
              initialTable,
              fieldIds,
              {
                includeRecords: !valuesInTrash,
                tablesBeforeDeletionById: preparation.tablesBeforeDeletionById,
              }
            ),
            (snapshot) => snapshot.field
          )
        : [];
      let fieldDeleteSnapshotCompletion: IFieldDeleteSnapshotSinkCompletion | undefined;
      if (usesSnapshotSink) {
        fieldDeleteSnapshotCompletion = yield* await handler.fieldDeleteSnapshotSink.prepare(
          context,
          {
            baseId: command.baseId.toString(),
            tableId: command.tableId.toString(),
            fieldIds: fieldIds.map((id) => id.toString()),
            trashId: replayTrashId,
            copyRecordValues: valuesInTrash,
            // Without an undo entry nothing reads the row once it has left the trash.
            undoReadsTrash: isReplay
              ? command.undoReadsTrash
              : valuesInTrash && shouldAppendUndoRedoEntry(toUndoRedoStackAppendContext(context)),
            ...(isReplay && command.undoHoldSeconds
              ? { undoHoldSeconds: command.undoHoldSeconds }
              : {}),
            snapshots: targetSnapshots.map((snapshot) => ({
              table: initialTable,
              snapshot,
            })),
          }
        );
      }
      const recordValuesTrashId = valuesInTrash
        ? yield* requireRecordValuesTrashId(fieldDeleteSnapshotCompletion)
        : undefined;
      if (replayTrashId && !dataPhaseCommitted && !fieldDeleteSnapshotCompletion) {
        return err(
          domainError.invariant({ message: 'Field trash replay requires snapshot storage' })
        );
      }

      // The undo of a redo brings back what the redo deleted, as another window may have left it
      // since the first delete, so where it reads the row that this delete writes it is recorded
      // anew. Which fields have values there, and what fits them, is known only now.
      const recordInverse =
        usesSnapshotSink && command.undoReadsTrash ? command.refreshInverse : undefined;
      const undoTrashId = isReplay ? recordInverse && replayTrashId : recordValuesTrashId;
      const relatedUndoLeaves: UndoRedoCommandLeafData[] = [];
      if (!isReplay || recordInverse) {
        const relatedUndoSnapshots = yield* await handler.captureRelatedUndoSnapshots(
          context,
          preparation
        );
        const targetFieldIds = new Set(targetSnapshots.map((snapshot) => snapshot.field.id));
        const relatedUndoSnapshotKeys = new Set<string>();
        for (const relatedSnapshot of relatedUndoSnapshots) {
          const snapshotFieldId = relatedSnapshot.snapshot.field.id;
          if (targetFieldIds.has(snapshotFieldId)) continue;
          const snapshotKey = `${relatedSnapshot.baseId}:${relatedSnapshot.tableId}:${snapshotFieldId}`;
          if (relatedUndoSnapshotKeys.has(snapshotKey)) continue;
          relatedUndoSnapshotKeys.add(snapshotKey);
          relatedUndoLeaves.push(
            createUndoRedoCommand('ApplyFieldSnapshot', {
              baseId: relatedSnapshot.baseId,
              tableId: relatedSnapshot.tableId,
              snapshot: relatedSnapshot.snapshot,
            })
          );
        }
      }

      const scope = { baseId: command.baseId.toString(), tableId: command.tableId.toString() };
      const undoOf = (snapshots: ReadonlyArray<UndoRedoFieldSnapshot>): UndoRedoCommandData => {
        if (undoTrashId) {
          return undoFromFieldTrash({
            ...scope,
            trashId: undoTrashId,
            fields: targetFields,
            snapshots,
            relatedLeaves: relatedUndoLeaves,
          });
        }
        const trashId = fieldDeleteSnapshotCompletion?.trashId;
        return composeUndoRedoCommands([
          ...snapshots.map((snapshot, index) =>
            createUndoRedoCommand('ApplyFieldSnapshot', {
              ...scope,
              snapshot,
              // Consume the shared trash row only once, after restoring the last target.
              ...(trashId && index === snapshots.length - 1 ? { trashId } : {}),
            })
          ),
          ...relatedUndoLeaves,
        ]);
      };

      const foreignTables = preparation.foreignTables;
      const plannedSideEffects = preparation.sideEffects.sideEffects;
      const sideEffectPluginExecution = yield* await prepareFieldOperationSideEffectPlugins({
        runner: handler.fieldOperationPluginRunner,
        executionContext: context,
        sourceOperation: FieldOperationKind.delete,
        sourceTable: initialTable,
        foreignTables,
        sideEffects: plannedSideEffects,
      });

      const batchFieldIds = Object.freeze([...command.fieldIds]);
      const symmetricFieldIds = preparation.symmetricTargets.length
        ? Object.freeze(preparation.symmetricTargets.map(({ fieldId }) => fieldId))
        : undefined;
      const pluginContexts: IFieldOperationDeleteContext[] = targetFields.map((targetField) => ({
        kind: FieldOperationKind.delete,
        executionContext: context,
        table: initialTable,
        target: {
          kind: FieldOperationTargetKind.direct,
          sourceOperation: FieldOperationKind.delete,
          sourceTable: initialTable,
        },
        payload: {
          fieldId: targetField.id(),
          batchFieldIds,
          symmetricFieldIds,
          targetField,
          foreignTables,
          skipUndoRedo: true,
        },
        isTransactionBound: false,
      }));

      const pluginExecutions: FieldOperationPluginExecution[] = [];
      for (const pluginContext of pluginContexts) {
        const pluginExecution =
          yield* await handler.fieldOperationPluginRunner.prepare(pluginContext);
        yield* await pluginExecution.guard();
        pluginExecutions.push(pluginExecution);
      }
      yield* await sideEffectPluginExecution.guard();

      // A metadata retry can see a new boundary even when the data snapshot already committed.
      if (command.refreshInverse && !recordInverse) {
        yield* await command.refreshInverse(preparation);
      }
      const deletedFieldReferences =
        context.undoRedo?.deletedFieldReferences ?? new Map<string, string[]>();
      const updateResult = yield* await handler.tableUpdateFlow.execute(
        isReplay ? context : { ...context, undoRedo: { mode: 'normal', deletedFieldReferences } },
        { table: initialTable },
        (candidate) =>
          candidate.update((mutator) => {
            let nextMutator = mutator;
            for (const fieldId of fieldIds) {
              nextMutator = nextMutator.removeField(fieldId, isReplay && !replayTrashId);
            }
            return nextMutator;
          }),
        {
          hasCommittedDataPhase,
          hooks: {
            prepare: async (transactionContext, updatedTable, _mutateSpec, metadataOnly) => {
              if (dataPhaseCommitted && !metadataOnly) {
                return err(
                  domainError.invariant({ message: 'Field trash replay snapshot is missing' })
                );
              }
              for (const [index, pluginExecution] of pluginExecutions.entries()) {
                const beforePersistResult = await pluginExecution.beforePersist(
                  transactionContext,
                  {
                    ...pluginContexts[index]!,
                    executionContext: transactionContext,
                    table: updatedTable,
                    result: {
                      deletedField: targetFields[index]!,
                    },
                    isTransactionBound: true,
                  }
                );
                if (beforePersistResult.isErr()) {
                  return err(beforePersistResult.error);
                }
              }
              const sideEffectBeforePersistResult =
                await sideEffectPluginExecution.beforePersist(transactionContext);
              if (sideEffectBeforePersistResult.isErr()) {
                return err(sideEffectBeforePersistResult.error);
              }
              return ok([]);
            },
            beforeSchemaUpdate: async (transactionContext) => {
              const noted = await handler.fieldTrashRepository.noteDeletedFields(
                transactionContext,
                [...preparation.directTargets, ...preparation.symmetricTargets],
                fieldDeleteSnapshotCompletion?.trashId
              );
              if (noted.isErr()) return err(noted.error);
              const completed = fieldDeleteSnapshotCompletion
                ? await fieldDeleteSnapshotCompletion.complete(transactionContext, noted.value)
                : ok(undefined);
              // Before the commit: a lost reservation or a failing store aborts the delete.
              return completed.isOk() && recordInverse
                ? recordInverse(preparation, undoOf(targetSnapshots))
                : completed;
            },
            afterPersist: async (
              transactionContext,
              updatedTable,
              _mutateSpec,
              metadataOnly = false
            ) =>
              safeTry<{ events: ReadonlyArray<IDomainEvent>; table: Table }, DomainError>(
                async function* () {
                  const sideEffectResult =
                    yield* await handler.fieldDeletionSideEffectService.execute(
                      transactionContext,
                      {
                        table: updatedTable,
                        fields: targetFields,
                        foreignTables,
                      },
                      preparation.sideEffects,
                      metadataOnly
                    );

                  const cleanupResult = yield* await handler.executeDeletionEntityCleanups(
                    transactionContext,
                    updatedTable,
                    sideEffectResult.appliedDeletions,
                    preparation,
                    metadataOnly
                  );
                  const cleanupEvents: IDomainEvent[] = [...cleanupResult.events];
                  if (context.undoRedo?.saveFieldInverse) {
                    yield* await context.undoRedo.saveFieldInverse();
                  }

                  return ok({
                    events: [...sideEffectResult.events, ...cleanupEvents],
                    table: cleanupResult.sourceTable,
                  });
                }
              ),
          },
        }
      );

      if (!isReplay) {
        const trashId = fieldDeleteSnapshotCompletion?.trashId;
        // Redo replays the bulk delete so every target snapshot is captured before any
        // field is removed; per-field leaves lose reciprocal self-link fields.
        const redoCommand = createUndoRedoCommand('DeleteFields', {
          ...scope,
          fieldIds: fieldIds.map((fieldId) => fieldId.toString()),
          ...(trashId ? { trashId } : {}),
          ...(recordValuesTrashId ? { undoReadsTrash: true } : {}),
          ...(recordValuesTrashId && fieldDeleteSnapshotCompletion?.undoHoldSeconds
            ? { undoHoldSeconds: fieldDeleteSnapshotCompletion.undoHoldSeconds }
            : {}),
        });
        yield* await handler.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          updateResult.table.id(),
          {
            undoCommand: withFieldDeletionBoundaries(
              undoOf(
                targetSnapshots.map((snapshot) => {
                  const dependents = deletedFieldReferences.get(snapshot.field.id);
                  return dependents
                    ? { ...snapshot, crossBaseDependentFieldIds: dependents }
                    : snapshot;
                })
              ),
              preparation
            ),
            redoCommand,
          }
        );
      }

      events.push(...updateResult.events);

      for (const [index, pluginExecution] of pluginExecutions.entries()) {
        await pluginExecution.afterCommit({
          ...pluginContexts[index]!,
          table: updateResult.table,
          result: {
            deletedField: targetFields[index]!,
          },
        });
      }
      await sideEffectPluginExecution.afterCommit();

      return ok(DeleteFieldsResult.create(updateResult.table, events));
    });
  }

  private async executeDeletionEntityCleanups(
    context: ExecutionContextPort.IExecutionContext,
    sourceTable: Table,
    appliedDeletions: ReadonlyArray<{ readonly table: Table; readonly deletedField: Field }>,
    preparation: FieldDeletionPreparation,
    metadataOnly: boolean
  ): Promise<
    Result<
      { readonly sourceTable: Table; readonly events: ReadonlyArray<IDomainEvent> },
      DomainError
    >
  > {
    const handler = this;
    return safeTry(async function* () {
      const tablesById = new Map(preparation.tablesBeforeDeletionById);
      tablesById.set(sourceTable.id().toString(), sourceTable);
      for (const appliedDeletion of appliedDeletions) {
        tablesById.set(appliedDeletion.table.id().toString(), appliedDeletion.table);
      }
      const events: IDomainEvent[] = [];
      for (const cleanup of preparation.cleanup) {
        const table = tablesById.get(cleanup.tableId);
        if (!table) {
          return err(
            domainError.notFound({
              code: 'field.delete.cleanup_table_missing',
              message: 'Field deletion cleanup table not found',
            })
          );
        }
        const updateResult = yield* await handler.tableUpdateFlow.execute(
          context,
          { table },
          (candidate) => candidate.update((mutator) => mutator.applySpecs([cleanup.spec])),
          { publishEvents: false, metadataOnly }
        );
        tablesById.set(cleanup.tableId, updateResult.table);
        events.push(...updateResult.events, ...updateResult.postPersistEvents);
      }
      return ok({
        sourceTable: tablesById.get(sourceTable.id().toString()) ?? sourceTable,
        events,
      });
    });
  }

  private async captureRelatedUndoSnapshots(
    context: ExecutionContextPort.IExecutionContext,
    preparation: FieldDeletionPreparation
  ): Promise<
    Result<
      ReadonlyArray<{
        baseId: string;
        tableId: string;
        snapshot: UndoRedoFieldSnapshot;
      }>,
      DomainError
    >
  > {
    const handler = this;
    return safeTry(async function* () {
      const relatedSnapshots: Array<{
        baseId: string;
        tableId: string;
        snapshot: UndoRedoFieldSnapshot;
      }> = [];
      const captured = new Set<string>();
      for (const effect of preparation.snapshotFields) {
        const key = `${effect.tableId}:${effect.fieldId}`;
        if (captured.has(key)) continue;
        captured.add(key);
        const table = preparation.tablesBeforeDeletionById.get(effect.tableId);
        if (!table) {
          return err(
            domainError.notFound({
              code: 'field.delete.snapshot_table_missing',
              message: 'Field deletion snapshot table not found',
            })
          );
        }
        const field = yield* table.getField(
          (candidate) => candidate.id().toString() === effect.fieldId
        );
        const snapshot = yield* await handler.fieldUndoRedoSnapshotService.capture(
          context,
          table,
          field.id(),
          { includeRecords: false }
        );
        relatedSnapshots.push({
          baseId: table.baseId().toString(),
          tableId: effect.tableId,
          snapshot,
        });
      }
      return ok(relatedSnapshots);
    });
  }
}
