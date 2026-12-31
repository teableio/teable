import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import {
  FieldOperationPluginRunner,
  type FieldOperationPluginExecution,
} from '../application/services/FieldOperationPluginRunner';
import {
  collectFieldCreationSideEffects,
  type FieldOperationSideEffect,
  type FieldOperationSideEffectPluginExecutionSet,
  prepareFieldOperationSideEffectPlugins,
} from '../application/services/FieldOperationSideEffectPluginSupport';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import {
  toUndoRedoStackAppendContext,
  UndoRedoStackService,
  type UndoRedoStackEntryInput,
} from '../application/services/UndoRedoStackService';
import type { IDomainContext } from '../domain/shared/DomainContext';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { DbFieldName } from '../domain/table/fields/DbFieldName';
import type { Field } from '../domain/table/fields/Field';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldHasError } from '../domain/table/fields/types/FieldHasError';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { restoreSymmetricColumn } from '../domain/table/fields/visitors/FieldCreationSideEffectVisitor';
import { ForeignTable } from '../domain/table/ForeignTable';
import { TableAddFieldSpec } from '../domain/table/specs/TableAddFieldSpec';
import {
  TableUpdateViewColumnMetaSpec,
  type TableViewColumnMetaUpdate,
} from '../domain/table/specs/TableUpdateViewColumnMetaSpec';
import type { Table } from '../domain/table/Table';
import type { TableFieldAppender } from '../domain/table/TableFieldAppender';
import type { TableUpdateResult } from '../domain/table/TableMutator';
import { ViewColumnMeta } from '../domain/table/views/ViewColumnMeta';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type IFieldOperationCreateContext,
} from '../ports/FieldOperationPlugin';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import {
  composeUndoRedoCommands,
  createUndoRedoCommand,
  type UndoRedoFieldSnapshot,
} from '../ports/UndoRedoStore';
import type { ResolvedTableFieldInput } from '../schemas/field';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { CreateFieldsCommand } from './CreateFieldsCommand';
import { reconcileComputedSnapshot } from './reconcileComputedSnapshot';
import { parseTableFieldSpec, resolveTableFieldInputName } from './TableFieldSpecs';
import { withFieldCreationCoordination } from './withFieldCreationCoordination';

type PlannedField = {
  inputIndex: number;
  field: Field;
  reciprocal?: LinkField;
  resolvedInput: ResolvedTableFieldInput;
};

type CreatedPlannedField = {
  field: Field;
  resolvedInput: ResolvedTableFieldInput;
};

type BuildBatchUpdateResult = {
  updateResult: TableUpdateResult;
  reciprocalEffects: ReadonlyArray<FieldOperationSideEffect>;
  createdFieldsInCreationOrder: ReadonlyArray<Field>;
  createdFieldsInInputOrder: ReadonlyArray<Field>;
  createdPlannedFieldsInInputOrder: ReadonlyArray<CreatedPlannedField>;
};

type PreparedDirectPluginExecution = {
  readonly execution: FieldOperationPluginExecution;
  readonly afterCommitContext: IFieldOperationCreateContext;
};

export class CreateFieldsResult {
  private constructor(
    readonly table: Table,
    readonly fields: ReadonlyArray<Field>,
    readonly events: ReadonlyArray<IDomainEvent>,
    /** Not recorded yet, for a command that has it returned. */
    readonly undoEntry: UndoRedoStackEntryInput | undefined
  ) {}

  static create(
    table: Table,
    fields: ReadonlyArray<Field>,
    events: ReadonlyArray<IDomainEvent>,
    undoEntry?: UndoRedoStackEntryInput
  ): CreateFieldsResult {
    return new CreateFieldsResult(table, [...fields], [...events], undoEntry);
  }
}

@CommandHandler(CreateFieldsCommand)
@injectable()
export class CreateFieldsHandler implements ICommandHandler<
  CreateFieldsCommand,
  CreateFieldsResult
> {
  constructor(
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.fieldCreationSideEffectService)
    private readonly fieldCreationSideEffectService: FieldCreationSideEffectService,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: ForeignTableLoaderService,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.fieldUndoRedoSnapshotService)
    private readonly fieldUndoRedoSnapshotService: FieldUndoRedoSnapshotService,
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    private readonly fieldOperationPluginRunner: FieldOperationPluginRunner,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination()
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: CreateFieldsCommand
  ): Promise<Result<CreateFieldsResult, DomainError>> {
    return withFieldCreationCoordination(
      context,
      command.tableId,
      this.tableSchemaCoordination,
      () => this.execute(context, command)
    );
  }

  private async execute(
    context: ExecutionContextPort.IExecutionContext,
    command: CreateFieldsCommand
  ): Promise<Result<CreateFieldsResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<CreateFieldsResult, DomainError>(async function* () {
      const foreignTableReferences = yield* command.foreignTableReferences();
      const foreignTables = yield* await handler.foreignTableLoaderService.load(context, {
        references: foreignTableReferences,
      });
      const domainContext = ExecutionContextPort.getDomainContext(context);

      let createdFieldsInCreationOrder: ReadonlyArray<Field> = [];
      let createdFieldsInInputOrder: ReadonlyArray<Field> = [];
      let createdPlannedFieldsInInputOrder: ReadonlyArray<CreatedPlannedField> = [];
      let sourceTable: Table | undefined;
      let reciprocalEffects: ReadonlyArray<FieldOperationSideEffect> = [];
      let restoreSnapshots: ReadonlyArray<UndoRedoFieldSnapshot> | undefined;
      let directPluginExecutions: PreparedDirectPluginExecution[] = [];
      let sideEffectPluginExecution: FieldOperationSideEffectPluginExecutionSet | undefined;

      const updateResult = yield* await handler.tableUpdateFlow.execute(
        context,
        { baseId: command.baseId, tableId: command.tableId },
        (table) => {
          sourceTable = table;
          const batchUpdateResult = handler.buildBatchUpdate(
            table,
            command,
            foreignTables,
            context,
            domainContext
          );
          if (batchUpdateResult.isErr()) {
            return err(batchUpdateResult.error);
          }
          reciprocalEffects = batchUpdateResult.value.reciprocalEffects;
          createdFieldsInCreationOrder = batchUpdateResult.value.createdFieldsInCreationOrder;
          createdFieldsInInputOrder = batchUpdateResult.value.createdFieldsInInputOrder;
          createdPlannedFieldsInInputOrder =
            batchUpdateResult.value.createdPlannedFieldsInInputOrder;
          return ok(batchUpdateResult.value.updateResult);
        },
        {
          hooks: {
            prepare: async (transactionContext, updatedTable) => {
              directPluginExecutions = [];
              sideEffectPluginExecution = undefined;
              if (!createdFieldsInCreationOrder.length || !sourceTable) {
                return ok([]);
              }

              for (const created of createdPlannedFieldsInInputOrder) {
                const basePluginContext: IFieldOperationCreateContext = {
                  kind: FieldOperationKind.create,
                  executionContext: context,
                  table: updatedTable,
                  target: {
                    kind: FieldOperationTargetKind.direct,
                    sourceOperation: FieldOperationKind.create,
                    sourceTable,
                  },
                  payload: {
                    field: created.resolvedInput,
                    candidateField: created.field,
                    foreignTables,
                    domainContext,
                  },
                  isTransactionBound: false,
                };
                const directExecutionResult =
                  await handler.fieldOperationPluginRunner.prepare(basePluginContext);
                if (directExecutionResult.isErr()) return err(directExecutionResult.error);
                const directGuardResult = await directExecutionResult.value.guard();
                if (directGuardResult.isErr()) return err(directGuardResult.error);
                const directBeforePersistResult = await directExecutionResult.value.beforePersist(
                  transactionContext,
                  {
                    ...basePluginContext,
                    executionContext: transactionContext,
                    table: updatedTable,
                    result: {
                      createdField: created.field,
                    },
                    isTransactionBound: true,
                  }
                );
                if (directBeforePersistResult.isErr()) return err(directBeforePersistResult.error);
                directPluginExecutions.push({
                  execution: directExecutionResult.value,
                  afterCommitContext: {
                    ...basePluginContext,
                    table: updatedTable,
                    result: {
                      createdField: created.field,
                    },
                    isTransactionBound: false,
                  },
                });
              }

              const plannedSideEffects = collectFieldCreationSideEffects(
                updatedTable,
                command.columnMeta ? createdFieldsInInputOrder : createdFieldsInCreationOrder,
                foreignTables,
                domainContext,
                command.columnMeta ? {} : undefined
              );
              if (plannedSideEffects.isErr()) return err(plannedSideEffects.error);
              const executionResult = await prepareFieldOperationSideEffectPlugins({
                runner: handler.fieldOperationPluginRunner,
                executionContext: context,
                sourceOperation: FieldOperationKind.create,
                sourceTable,
                foreignTables,
                domainContext,
                // The normal collector skips a reciprocal already present in the updated table.
                // It still needs the same side-effect guards as one created after persistence.
                sideEffects: reciprocalEffects.length
                  ? [...reciprocalEffects, ...plannedSideEffects.value]
                  : plannedSideEffects.value,
              });
              if (executionResult.isErr()) return err(executionResult.error);
              sideEffectPluginExecution = executionResult.value;
              const guardResult = await sideEffectPluginExecution.guard();
              if (guardResult.isErr()) return err(guardResult.error);
              const beforePersistResult =
                await sideEffectPluginExecution.beforePersist(transactionContext);
              if (beforePersistResult.isErr()) return err(beforePersistResult.error);

              const previewResult = await handler.fieldCreationSideEffectService.preview({
                table: updatedTable,
                fields: command.columnMeta
                  ? createdFieldsInInputOrder
                  : createdFieldsInCreationOrder,
                foreignTables,
                domainContext,
                newFieldColumnMeta: command.columnMeta ? {} : undefined,
              });

              return previewResult.map(() => []);
            },
            afterPersist: async (transactionContext, updatedTable) =>
              safeTry<ReadonlyArray<IDomainEvent>, DomainError>(async function* () {
                if (!createdFieldsInCreationOrder.length) {
                  return ok([]);
                }

                const sideEffectResult =
                  yield* await handler.fieldCreationSideEffectService.execute(transactionContext, {
                    table: updatedTable,
                    fields: command.columnMeta
                      ? createdFieldsInInputOrder
                      : createdFieldsInCreationOrder,
                    foreignTables,
                    domainContext,
                    newFieldColumnMeta: command.columnMeta ? {} : undefined,
                  });

                if (command.selfLinkRestores && handler.shouldCaptureUndoRedo(context)) {
                  // Only definitions exist at this point. Capture them before commit so an error
                  // cannot strand the restored fields, without scanning unfilled record columns.
                  restoreSnapshots = yield* await handler.fieldUndoRedoSnapshotService.captureMany(
                    transactionContext,
                    updatedTable,
                    createdFieldsInCreationOrder.map((field) => field.id()),
                    { includeRecords: false, tablesBeforeDeletionById: sideEffectResult.tableState }
                  );
                }
                return ok(sideEffectResult.events);
              }),
          },
        }
      );
      for (const directExecution of directPluginExecutions) {
        await directExecution.execution.afterCommit(directExecution.afterCommitContext);
      }
      await sideEffectPluginExecution?.afterCommit();

      if (!createdFieldsInCreationOrder.length) {
        return err(domainError.unexpected({ message: 'Fields not created' }));
      }

      let undoEntry: UndoRedoStackEntryInput | undefined;
      if (handler.shouldCaptureUndoRedo(context)) {
        const snapshots =
          restoreSnapshots ??
          (yield* await handler.fieldUndoRedoSnapshotService.captureMany(
            context,
            updateResult.table,
            createdFieldsInCreationOrder.map((field) => field.id())
          ));

        const undoCommands = [...createdFieldsInCreationOrder].reverse().map((field) =>
          createUndoRedoCommand('DeleteField', {
            baseId: command.baseId.toString(),
            tableId: command.tableId.toString(),
            fieldId: field.id().toString(),
          })
        );
        const redoCommands = snapshots.map((snapshot) =>
          createUndoRedoCommand('ApplyFieldSnapshot', {
            baseId: command.baseId.toString(),
            tableId: command.tableId.toString(),
            snapshot,
          })
        );

        undoEntry = {
          undoCommand: composeUndoRedoCommands(undoCommands),
          redoCommand: composeUndoRedoCommands(redoCommands),
        };
      }
      if (undoEntry && !command.returnsUndoEntry) {
        yield* await handler.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          updateResult.table.id(),
          undoEntry
        );
      }

      return ok(
        CreateFieldsResult.create(
          updateResult.table,
          createdFieldsInInputOrder,
          updateResult.events,
          command.returnsUndoEntry ? undoEntry : undefined
        )
      );
    });
  }

  private shouldCaptureUndoRedo(context: ExecutionContextPort.IExecutionContext): boolean {
    return Boolean(context.windowId) && context.undoRedo?.mode == null;
  }

  private buildBatchUpdate(
    table: Table,
    command: CreateFieldsCommand,
    foreignTables: ReadonlyArray<Table>,
    context: ExecutionContextPort.IExecutionContext,
    domainContext?: IDomainContext
  ): Result<BuildBatchUpdateResult, DomainError> {
    const plannedFieldsResult = this.planFields(table, command, foreignTables, context);
    if (plannedFieldsResult.isErr()) {
      return err(plannedFieldsResult.error);
    }

    const columnMetaSpecResult = this.buildColumnMetaSpec(table, command);
    if (columnMetaSpecResult.isErr()) return err(columnMetaSpecResult.error);

    const additions: Field[] = [];
    const reciprocalEffects: FieldOperationSideEffect[] = [];
    for (const { field, reciprocal } of plannedFieldsResult.value) {
      additions.push(field);
      if (reciprocal) {
        additions.push(reciprocal);
        reciprocalEffects.push({
          foreignTable: table,
          mutateSpec: TableAddFieldSpec.create(reciprocal, { domainContext }),
        });
      }
    }
    let restoreColumnMetaError: DomainError | undefined;
    const updateResult = table.update((mutator) => {
      mutator.addFields(additions, { foreignTables, domainContext });
      if (columnMetaSpecResult.value) {
        mutator.applySpecs([columnMetaSpecResult.value]);
      } else if (command.restoreColumnMeta || command.selfLinkRestores) {
        const restoreSpecResult = this.buildRestoreColumnMetaSpec(mutator.currentTable(), command);
        if (restoreSpecResult.isErr()) {
          restoreColumnMetaError = restoreSpecResult.error;
        } else if (restoreSpecResult.value) {
          mutator.applySpecs([restoreSpecResult.value]);
        }
      }
      return mutator;
    });
    if (updateResult.isErr()) {
      return err(updateResult.error);
    }
    if (restoreColumnMetaError) {
      return err(restoreColumnMetaError);
    }

    return this.resolveCreatedFields(updateResult.value.table, plannedFieldsResult.value).map(
      ({ creationOrder, inputOrder, plannedInputOrder }) => ({
        updateResult: updateResult.value,
        reciprocalEffects,
        createdFieldsInCreationOrder: creationOrder,
        createdFieldsInInputOrder: inputOrder,
        createdPlannedFieldsInInputOrder: plannedInputOrder,
      })
    );
  }

  private buildRestoreColumnMetaSpec(
    table: Table,
    command: CreateFieldsCommand
  ): Result<TableUpdateViewColumnMetaSpec | undefined, DomainError> {
    const explicit = Object.entries(command.restoreColumnMeta ?? {});
    const reciprocal = Object.entries(command.selfLinkRestores ?? {});

    return safeTry(function* () {
      const updates: TableViewColumnMetaUpdate[] = [];
      for (const view of table.views()) {
        const viewIdKey = view.id().toString();
        const raw = (yield* view.columnMeta()).toDto();
        const updatedFieldIds: FieldId[] = [];

        for (const [fieldIdKey, views] of explicit) {
          const savedEntry = views[viewIdKey];
          if (!savedEntry) {
            continue;
          }
          const fieldId = yield* FieldId.create(fieldIdKey);
          const defaultOrder = raw[fieldIdKey]?.order;
          raw[fieldIdKey] =
            savedEntry.order === undefined && typeof defaultOrder === 'number'
              ? { ...savedEntry, order: defaultOrder }
              : { ...savedEntry };
          updatedFieldIds.push(fieldId);
        }

        for (const [id, restore] of reciprocal) {
          const saved = restore.views.find((entry) => entry.viewId === viewIdKey);
          if (!saved) continue;
          restoreSymmetricColumn(table, raw, id, saved);
          updatedFieldIds.push(yield* FieldId.create(id));
        }

        if (updatedFieldIds.length === 0) {
          continue;
        }

        const columnMeta = yield* ViewColumnMeta.create(raw);
        for (const fieldId of updatedFieldIds) {
          updates.push({ viewId: view.id(), fieldId, columnMeta });
        }
      }

      if (updates.length === 0) {
        return ok(undefined);
      }

      return ok(TableUpdateViewColumnMetaSpec.create(table, updates));
    });
  }

  private buildColumnMetaSpec(
    table: Table,
    command: CreateFieldsCommand
  ): Result<TableUpdateViewColumnMetaSpec | undefined, DomainError> {
    const explicitColumnMeta = command.columnMeta;
    if (!explicitColumnMeta) return ok(undefined);

    return safeTry(function* () {
      const views = table.views();
      const viewIds = new Set(views.map((view) => view.id().toString()));
      const fieldIds = yield* command.explicitFieldIds();
      if (
        fieldIds.length !== command.fields.length ||
        Object.keys(explicitColumnMeta).length !== fieldIds.length
      ) {
        return err(
          domainError.validation({ message: 'Column metadata must cover every batch field' })
        );
      }
      for (const fieldId of fieldIds) {
        const entries = explicitColumnMeta[fieldId.toString()];
        if (
          !entries ||
          Object.keys(entries).length !== viewIds.size ||
          Object.keys(entries).some((viewId) => !viewIds.has(viewId))
        ) {
          return err(
            domainError.validation({ message: 'Column metadata must cover every table view' })
          );
        }
      }

      const updates: TableViewColumnMetaUpdate[] = [];
      for (const view of views) {
        // Replace entries, rather than merging native inherited visibility. Starting
        // from the original view also leaves unrelated sparse metadata untouched.
        const raw = (yield* view.columnMeta()).toDto();
        for (const fieldId of fieldIds) {
          raw[fieldId.toString()] = explicitColumnMeta[fieldId.toString()]![view.id().toString()]!;
        }
        const columnMeta = yield* ViewColumnMeta.create(raw);
        for (const fieldId of fieldIds) {
          updates.push({ viewId: view.id(), fieldId, columnMeta });
        }
      }
      return ok(TableUpdateViewColumnMetaSpec.create(table, updates));
    });
  }

  private planFields(
    table: Table,
    command: CreateFieldsCommand,
    foreignTables: ReadonlyArray<Table>,
    context: ExecutionContextPort.IExecutionContext
  ): Result<ReadonlyArray<PlannedField>, DomainError> {
    let currentTable = table;
    const fieldAppender = table.createFieldAppender({ foreignTables });
    const remaining = command.fields.map((field, inputIndex) => ({ field, inputIndex }));
    const planned: PlannedField[] = [];

    while (remaining.length > 0) {
      let progressed = false;
      let deferredError: DomainError | undefined;

      for (let index = 0; index < remaining.length;) {
        const current = remaining[index]!;
        const attemptResult = this.tryPlanField(
          currentTable,
          fieldAppender,
          current.field,
          command,
          foreignTables,
          context
        );

        if (attemptResult.isErr()) {
          deferredError ??= attemptResult.error;
          index += 1;
          continue;
        }

        currentTable = attemptResult.value.table;
        const { field, resolvedInput } = attemptResult.value;
        const item: PlannedField = { inputIndex: current.inputIndex, field, resolvedInput };
        if (
          command.selfLinkRestores &&
          field instanceof LinkField &&
          field.foreignTableId().equals(table.id())
        ) {
          const id = field.symmetricFieldId()?.toString();
          const saved = id && command.selfLinkRestores[id];
          if (saved) {
            const other = field.buildSymmetricField({
              hostTable: currentTable,
              foreignTable: ForeignTable.from(currentTable),
              name: saved.name,
            });
            if (other.isErr()) return err(other.error);
            const named = this.applyDbFieldName(other.value, saved.dbFieldName);
            if (named.isErr()) return err(named.error);
            const described = other.value.setDescription(saved.description ?? null);
            if (described.isErr()) return err(described.error);
            const appended = fieldAppender.append(other.value);
            if (appended.isErr()) return err(appended.error);
            currentTable = appended.value;
            item.reciprocal = other.value;
          }
        }
        planned.push(item);
        remaining.splice(index, 1);
        progressed = true;
      }

      if (!progressed) {
        return err(
          deferredError ??
            domainError.validation({
              message: 'Unable to resolve CreateFieldsCommand dependencies',
            })
        );
      }
    }

    return ok(planned);
  }

  private tryPlanField(
    table: Table,
    fieldAppender: TableFieldAppender,
    fieldInput: CreateFieldsCommand['fields'][number],
    command: CreateFieldsCommand,
    foreignTables: ReadonlyArray<Table>,
    context: ExecutionContextPort.IExecutionContext
  ): Result<{ table: Table; field: Field; resolvedInput: ResolvedTableFieldInput }, DomainError> {
    const existingNames = table.getFields().map((field) => field.name().toString());
    return resolveTableFieldInputName(fieldInput, existingNames, {
      t: context.$t,
      hostTable: table,
      foreignTables,
    }).andThen((resolved) => {
      const populated = this.populateLinkLookupFieldId(resolved, foreignTables);
      const snapshot =
        command.linkStorageMode === 'trustedRehydrate' ||
        ExecutionContextPort.isUndoRedoReplay(context)
          ? reconcileComputedSnapshot(populated, table, foreignTables, context)
          : undefined;
      if (snapshot && snapshot.isErr()) return err(snapshot.error);
      const normalized = snapshot?.value.input ?? populated;
      return parseTableFieldSpec(normalized, {
        isPrimary: false,
        executionContext: context,
        linkStorageMode: command.linkStorageMode,
        hostTable: table,
        foreignTables,
      })
        .andThen((spec) => spec.createField({ baseId: command.baseId, tableId: command.tableId }))
        .andThen((field) => {
          if (snapshot?.value.rollupError) field.setHasError(FieldHasError.error());
          return this.applyDbFieldName(field, normalized.dbFieldName);
        })
        .andThen((field) =>
          fieldAppender.append(field).andThen((nextTable) =>
            nextTable
              .getField((candidate) => candidate.id().equals(field.id()))
              .map((createdField) => ({
                table: nextTable,
                field: createdField,
                resolvedInput: normalized,
              }))
          )
        );
    });
  }

  private resolveCreatedFields(
    table: Table,
    plannedFields: ReadonlyArray<PlannedField>
  ): Result<
    {
      creationOrder: ReadonlyArray<Field>;
      inputOrder: ReadonlyArray<Field>;
      plannedInputOrder: ReadonlyArray<CreatedPlannedField>;
    },
    DomainError
  > {
    const creationOrder: Field[] = [];
    for (const plannedField of plannedFields) {
      const fieldResult = table.getField((field) => field.id().equals(plannedField.field.id()));
      if (fieldResult.isErr()) {
        return err(fieldResult.error);
      }
      creationOrder.push(fieldResult.value);
    }

    const sortedByInput = [...plannedFields].sort(
      (left, right) => left.inputIndex - right.inputIndex
    );
    const inputOrderFields: Field[] = [];
    const plannedInputOrder: CreatedPlannedField[] = [];
    for (const plannedField of sortedByInput) {
      const fieldResult = table.getField((field) => field.id().equals(plannedField.field.id()));
      if (fieldResult.isErr()) {
        return err(fieldResult.error);
      }
      inputOrderFields.push(fieldResult.value);
      plannedInputOrder.push({
        field: fieldResult.value,
        resolvedInput: plannedField.resolvedInput,
      });
    }

    return ok({
      creationOrder,
      inputOrder: inputOrderFields,
      plannedInputOrder,
    });
  }

  private populateLinkLookupFieldId(
    field: ResolvedTableFieldInput,
    foreignTables: ReadonlyArray<Table>
  ): ResolvedTableFieldInput {
    if (field.type !== 'link' || field.options.lookupFieldId != null) {
      return field;
    }

    const foreignTable = foreignTables.find(
      (table) => table.id().toString() === field.options.foreignTableId
    );
    if (!foreignTable) {
      return field;
    }

    return {
      ...field,
      options: {
        ...field.options,
        lookupFieldId: (
          foreignTable
            .getFields()
            .find((candidate) => candidate.name().toString() === 'Label')
            ?.id() ?? foreignTable.primaryFieldId()
        ).toString(),
      },
    };
  }

  private applyDbFieldName(
    field: Field,
    rawDbFieldName: string | undefined
  ): Result<Field, DomainError> {
    if (!rawDbFieldName) {
      return ok(field);
    }

    return DbFieldName.rehydrate(rawDbFieldName).andThen((dbFieldName) => {
      const existingDbFieldNameResult = field.dbFieldName().andThen((value) => value.value());

      if (existingDbFieldNameResult.isErr()) {
        return field.setDbFieldName(dbFieldName).map(() => field);
      }

      if (existingDbFieldNameResult.value === rawDbFieldName) {
        return ok(field);
      }

      return field.renameDbFieldName(dbFieldName).map(() => field);
    });
  }
}
