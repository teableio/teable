import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  dispatchSameTxEvents,
  publishEventsWithBatchDeferral,
} from '../application/services/dispatchSameTxEvents';
import { FieldOperationPluginRunner } from '../application/services/FieldOperationPluginRunner';
import {
  type FieldOperationSideEffectPluginExecutionSet,
  prepareFieldOperationSideEffectPlugins,
} from '../application/services/FieldOperationSideEffectPluginSupport';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import {
  type IRecordChangedValueDecoratorService,
  NullRecordChangedValueDecoratorService,
} from '../application/services/RecordChangedValueDecoratorService';
import { aggregateRecordCreatedEvents } from '../application/services/recordEventFieldValues';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordWritePluginRunner } from '../application/services/RecordWritePluginRunner';
import { NoopSameTxProjectionDispatcher } from '../application/services/SameTxProjectionDispatcher';
import { TableCreationService } from '../application/services/TableCreationService';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import {
  beginTablesSchemaOperation,
  completeTablesSchemaOperation,
  failTablesSchemaOperation,
} from '../application/services/TableSchemaOperationLifecycleService';
import type { BaseId } from '../domain/base/BaseId';
import type { DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { FieldKeyType } from '../domain/table/fields/FieldKeyType';
import { shareStorageOfReciprocalLinks } from '../domain/table/fields/reciprocalLinks';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import type { Table } from '../domain/table/Table';
import type { TableId } from '../domain/table/TableId';
import type { IBatchMutationOrchestration } from '../ports/BatchMutationOrchestration';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import * as EventBusPort from '../ports/EventBus';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type * as SameTxProjectionDispatcherPort from '../ports/SameTxProjectionDispatcher';
import { TableOperationCreateManySource, TableOperationKind } from '../ports/TableOperationPlugin';
import * as TableRecordRepositoryPort from '../ports/TableRecordRepository';
import * as TableRepositoryPort from '../ports/TableRepository';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { buildTable, type CreateTableRecordSeed } from './CreateTableCommand';
import { CreateTablesCommand } from './CreateTablesCommand';
import { resolveCreateTablesFields } from './resolveCreateTablesFields';
import { buildOperationBatchMutation } from './shared/batchMutationOrchestration';

const sequence = <T>(
  values: ReadonlyArray<Result<T, DomainError>>
): Result<ReadonlyArray<T>, DomainError> =>
  values.reduce<Result<ReadonlyArray<T>, DomainError>>(
    (acc, next) => acc.andThen((arr) => next.map((value) => [...arr, value])),
    ok([])
  );

const uniqueForeignTableReferences = (
  refs: ReadonlyArray<LinkForeignTableReference>
): ReadonlyArray<LinkForeignTableReference> => {
  const unique: LinkForeignTableReference[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const baseKey = ref.baseId ? ref.baseId.toString() : 'local';
    const key = `${baseKey}:${ref.foreignTableId.toString()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
};

const isInternalReference = (
  ref: LinkForeignTableReference,
  baseId: BaseId,
  internalTableIds: ReadonlySet<string>
): boolean => {
  if (ref.baseId && !ref.baseId.equals(baseId)) return false;
  return internalTableIds.has(ref.foreignTableId.toString());
};

type TableWithRecords = {
  tableId: TableId;
  table: Table;
  recordsFieldValues: ReadonlyArray<CreateTableRecordSeed>;
};

/**
 * Extracts record IDs from link field values in the input records.
 * Returns record IDs that the records in this table reference.
 */
const extractReferencedRecordIds = (records: ReadonlyArray<CreateTableRecordSeed>): Set<string> => {
  const referencedIds = new Set<string>();

  for (const record of records) {
    for (const value of record.fieldValues.values()) {
      // Link values can be { id: string } or [{ id: string }]
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item === 'object' && 'id' in item && typeof item.id === 'string') {
              referencedIds.add(item.id);
            }
          }
        } else if ('id' in value && typeof value.id === 'string') {
          referencedIds.add(value.id);
        }
      }
    }
  }

  return referencedIds;
};

/**
 * Extracts record IDs defined in the input records.
 * Returns record IDs that are being created in this table.
 */
const extractDefinedRecordIds = (records: ReadonlyArray<CreateTableRecordSeed>): Set<string> => {
  const definedIds = new Set<string>();

  for (const record of records) {
    if (record.id) {
      definedIds.add(record.id.toString());
    }
  }

  return definedIds;
};

/**
 * Sorts tables by record-level dependencies using topological sort.
 * Tables whose records are referenced by other tables' records should be inserted first.
 */
const sortTablesByRecordDependencies = (
  tablesWithRecords: ReadonlyArray<TableWithRecords>
): ReadonlyArray<TableWithRecords> => {
  // Build a map of record ID -> table index
  const recordIdToTableIndex = new Map<string, number>();
  for (let i = 0; i < tablesWithRecords.length; i++) {
    const definedIds = extractDefinedRecordIds(tablesWithRecords[i]!.recordsFieldValues);
    for (const id of definedIds) {
      recordIdToTableIndex.set(id, i);
    }
  }

  // Build adjacency list for dependencies
  // edge: tableA -> tableB means tableA's records reference tableB's records
  const dependencies: Set<number>[] = tablesWithRecords.map(() => new Set());
  for (let i = 0; i < tablesWithRecords.length; i++) {
    const referencedIds = extractReferencedRecordIds(tablesWithRecords[i]!.recordsFieldValues);
    for (const refId of referencedIds) {
      const depTableIndex = recordIdToTableIndex.get(refId);
      if (depTableIndex !== undefined && depTableIndex !== i) {
        dependencies[i]!.add(depTableIndex);
      }
    }
  }

  // Topological sort using Kahn's algorithm
  const inDegree = tablesWithRecords.map(() => 0);
  for (const deps of dependencies) {
    for (const dep of deps) {
      inDegree[dep]!++;
    }
  }

  // Queue: tables with no incoming edges (no one depends on them for record references)
  const queue: number[] = [];
  for (let i = 0; i < inDegree.length; i++) {
    if (inDegree[i] === 0) {
      queue.push(i);
    }
  }

  // Process in reverse: tables that are depended on should come first
  const sorted: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    for (const dep of dependencies[current]!) {
      inDegree[dep]!--;
      if (inDegree[dep] === 0) {
        queue.push(dep);
      }
    }
  }

  // Reverse to get the correct order (tables that are referenced first)
  sorted.reverse();

  // If there's a cycle, fall back to original order
  if (sorted.length !== tablesWithRecords.length) {
    return tablesWithRecords;
  }

  return sorted.map((index) => tablesWithRecords[index]!);
};

const sortTablesByForeignDependencies = (
  tables: ReadonlyArray<Table>,
  referencesByTable: ReadonlyArray<ReadonlyArray<LinkForeignTableReference>>,
  baseId: BaseId,
  internalTableIds: ReadonlySet<string>
): ReadonlyArray<Table> => {
  const entries = tables.map((table, index) => ({
    table,
    id: table.id().toString(),
    references: referencesByTable[index] ?? [],
  }));
  const idToIndex = new Map(entries.map((entry, index) => [entry.id, index] as const));
  const dependents = entries.map(() => new Set<number>());
  const inDegree = entries.map(() => 0);

  entries.forEach((entry, index) => {
    for (const ref of entry.references) {
      if (!isInternalReference(ref, baseId, internalTableIds)) continue;
      const depIndex = idToIndex.get(ref.foreignTableId.toString());
      if (depIndex === undefined || depIndex === index) continue;
      if (dependents[depIndex]!.has(index)) continue;
      dependents[depIndex]!.add(index);
      inDegree[index]! += 1;
    }
  });

  const queue = entries
    .map((_, index) => (inDegree[index] === 0 ? index : -1))
    .filter((index) => index >= 0);
  const sorted: number[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);
    for (const dependent of dependents[current]!) {
      inDegree[dependent]!--;
      if (inDegree[dependent] === 0) {
        queue.push(dependent);
      }
    }
  }

  if (sorted.length !== entries.length) {
    return tables;
  }

  return sorted.map((index) => entries[index]!.table);
};

export class CreateTablesResult {
  private constructor(
    readonly tables: ReadonlyArray<Table>,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(
    tables: ReadonlyArray<Table>,
    events: ReadonlyArray<IDomainEvent>
  ): CreateTablesResult {
    return new CreateTablesResult([...tables], [...events]);
  }
}

type InitialRecordMutation = {
  mutationResult: TableRecordRepositoryPort.BatchRecordMutationResult;
  decoratedChangedFieldsByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  orchestration: IBatchMutationOrchestration;
};

type TransactionResult = {
  resultTables: ReadonlyArray<Table>;
  ownEvents: ReadonlyArray<IDomainEvent>;
  sideEffectEvents: ReadonlyArray<IDomainEvent>;
};

@CommandHandler(CreateTablesCommand)
@injectable()
export class CreateTablesHandler implements ICommandHandler<
  CreateTablesCommand,
  CreateTablesResult
> {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: TableRecordRepositoryPort.ITableRecordRepository,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: ForeignTableLoaderService,
    @inject(v2CoreTokens.tableCreationService)
    private readonly tableCreationService: TableCreationService,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: EventBusPort.IEventBus,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.recordMutationSpecResolverService)
    private readonly recordMutationSpecResolver: RecordMutationSpecResolverService,
    @inject(v2CoreTokens.recordWritePluginRunner)
    private readonly recordWritePluginRunner: RecordWritePluginRunner = new RecordWritePluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    ),
    @inject(v2CoreTokens.tableOperationPluginRunner)
    private readonly tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    ),
    @inject(v2CoreTokens.fieldOperationPluginRunner)
    private readonly fieldOperationPluginRunner: FieldOperationPluginRunner = new FieldOperationPluginRunner(
      [],
      new NoopLogger(),
      new DefaultTableMapper()
    ),
    @inject(v2CoreTokens.recordChangedValueDecoratorService)
    private readonly recordChangedValueDecoratorService: IRecordChangedValueDecoratorService = new NullRecordChangedValueDecoratorService(),
    @inject(v2CoreTokens.sameTxProjectionDispatcher)
    private readonly sameTxProjectionDispatcher: SameTxProjectionDispatcherPort.ISameTxProjectionDispatcher = new NoopSameTxProjectionDispatcher()
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: CreateTablesCommand
  ): Promise<Result<CreateTablesResult, DomainError>> {
    const poisoned = ExecutionContextPort.getBatchRollbackError(context);
    if (poisoned) {
      return err(poisoned);
    }
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const result = await safeTry<CreateTablesResult, DomainError>(async function* () {
      const tableCommands = command.tables;

      // Collect foreign table references
      const referencesByTable = yield* sequence(
        tableCommands.map((tableCommand) => tableCommand.foreignTableReferences())
      );
      const allReferences = uniqueForeignTableReferences(referencesByTable.flat());
      const internalTableIds = new Set(command.tableIds().map((tableId) => tableId.toString()));
      const externalReferences = allReferences.filter(
        (ref) => !isInternalReference(ref, command.baseId, internalTableIds)
      );

      // Load external/foreign tables
      const externalTables = yield* await handler.foreignTableLoaderService.load(context, {
        // Cross-base references are allowed for external tables.
        // Do not constrain by host baseId here.
        references: externalReferences,
      });

      // Build Table domain objects from commands
      const builtTables = yield* sequence(
        tableCommands.map((tableCommand) =>
          buildTable(tableCommand, { skipFormulaResolution: true })
        )
      );
      yield* shareStorageOfReciprocalLinks(builtTables);
      const tablePluginExecution = yield* await handler.tableOperationPluginRunner.prepare({
        kind: TableOperationKind.createMany,
        executionContext: context,
        payload: {
          baseId: command.baseId,
          source: TableOperationCreateManySource.createTables,
          tables: builtTables.map((table, index) => ({
            baseId: command.baseId,
            tableName: table.name(),
            table,
            fieldCount: table.getFields().length,
            viewCount: table.views().length,
            recordCount: tableCommands[index]?.records.length ?? 0,
            viewNames: table.views().map((view) => view.name().toString()),
          })),
        },
        isTransactionBound: false,
      });
      yield* await tablePluginExecution.guard();
      const recordCountByTableId = Object.fromEntries(
        builtTables.map((table, index) => [
          table.id().toString(),
          tableCommands[index]?.records.length ?? 0,
        ])
      );

      // Validate links, plan symmetric side effects, and resolve multi-hop computed fields.
      const foreignTables = [...externalTables, ...builtTables];
      const tablesForValidation = sortTablesByForeignDependencies(
        builtTables,
        referencesByTable,
        command.baseId,
        internalTableIds
      );
      const domainContext = ExecutionContextPort.getDomainContext(context);
      const resolvedFields = yield* resolveCreateTablesFields({
        tablesForValidation,
        externalTables,
        domainContext,
      });
      const sideEffectPluginExecutions: FieldOperationSideEffectPluginExecutionSet[] = [];
      for (const table of tablesForValidation) {
        const plannedSideEffects =
          resolvedFields.plannedSideEffectsByTable.get(table.id().toString()) ?? [];
        const execution = yield* await prepareFieldOperationSideEffectPlugins({
          runner: handler.fieldOperationPluginRunner,
          executionContext: context,
          sourceOperation: FieldOperationKind.create,
          sourceTable: table,
          foreignTables,
          domainContext,
          sideEffects: plannedSideEffects,
        });
        yield* await execution.guard();
        sideEffectPluginExecutions.push(execution);
      }
      for (let index = 0; index < tableCommands.length; index += 1) {
        const table = builtTables[index];
        const recordsFieldValues = tableCommands[index]?.records ?? [];
        if (table && recordsFieldValues.length > 0) {
          yield* table.createRecords(recordsFieldValues, {
            emitRecordCreatedEvents: false,
          });
        }
      }

      yield* await handler.tableCreationService.ensureRelationsFree(context, builtTables);
      const metadataResult = yield* await handler.unitOfWork.withTransaction(
        context,
        async (metaTransactionContext) =>
          safeTry<ReadonlyArray<Table>, DomainError>(async function* () {
            for (const execution of sideEffectPluginExecutions) {
              yield* await execution.beforePersist(metaTransactionContext);
            }
            const metadataResult = yield* await handler.tableCreationService.persistMetadata(
              metaTransactionContext,
              {
                baseId: command.baseId,
                tables: builtTables,
                externalTables,
                referencesByTable,
              }
            );
            yield* await beginTablesSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              metaTransactionContext,
              metadataResult.persistedTables,
              {
                type: 'table.create_many',
                payload: {
                  baseId: command.baseId.toString(),
                  recordCountByTableId,
                },
              }
            );
            return ok(metadataResult.persistedTables);
          }),
        { scope: 'meta' }
      );

      const initialTables = [...new Set([...builtTables, ...metadataResult])];
      const initialEventsByTable = new Map<Table, ReadonlyArray<IDomainEvent>>(
        initialTables.map((table) => [table, table.pullDomainEvents()])
      );
      const dataResult = await handler.unitOfWork.withTransaction(
        context,
        async (dataTransactionContext) => {
          for (const table of initialTables) {
            table.pullDomainEvents();
          }
          return safeTry<TransactionResult, DomainError>(async function* () {
            const creationResult = yield* await handler.tableCreationService.provisionData(
              dataTransactionContext,
              {
                baseId: command.baseId,
                tables: builtTables,
                externalTables,
                referencesByTable,
                persistedTables: metadataResult,
              }
            );

            const tablesWithRecords: TableWithRecords[] = [];
            for (let index = 0; index < tableCommands.length; index += 1) {
              const initialPersistedTable = creationResult.persistedTables[index];
              const persistedTable =
                (initialPersistedTable
                  ? creationResult.tableState.get(initialPersistedTable.id().toString())
                  : undefined) ?? initialPersistedTable;
              const recordsFieldValues = tableCommands[index]?.records ?? [];
              if (persistedTable && recordsFieldValues.length > 0) {
                tablesWithRecords.push({
                  tableId: persistedTable.id(),
                  table: persistedTable,
                  recordsFieldValues,
                });
              }
            }

            const sortedTablesWithRecords = sortTablesByRecordDependencies(tablesWithRecords);
            const recordMutationsByTableId = new Map<string, InitialRecordMutation>();

            for (const { table: persistedTable, recordsFieldValues } of sortedTablesWithRecords) {
              const pluginExecution = yield* await handler.recordWritePluginRunner.prepare({
                kind: RecordWriteOperationKind.createMany,
                executionContext: dataTransactionContext,
                table: persistedTable,
                payload: {
                  recordsFieldValues: recordsFieldValues.map((record) => record.fieldValues),
                  fieldKeyType: FieldKeyType.Id,
                  typecast: false,
                  recordCount: recordsFieldValues.length,
                },
                isTransactionBound: true,
              });
              yield* await pluginExecution.guard();
              const recordSpan = dataTransactionContext.tracer?.startSpan(
                'teable.CreateTablesHandler.createRecords'
              );
              const { records: createdRecords, mutateSpecs } =
                yield* persistedTable.createRecords(recordsFieldValues);
              const { records } =
                yield* await handler.recordMutationSpecResolver.resolveCreatedRecords(
                  dataTransactionContext,
                  persistedTable.id(),
                  { records: createdRecords, mutateSpecs }
                );
              recordSpan?.end();
              yield* await pluginExecution.beforePersist(dataTransactionContext);
              const orchestration = buildOperationBatchMutation(context.requestId, records.length);
              const mutationResult = yield* await handler.tableRecordRepository.insertMany(
                dataTransactionContext,
                persistedTable,
                records,
                { orchestration, allowPendingTableProvisionForComputedUpdates: true }
              );
              const decoratedChangedFieldsByRecord =
                yield* await handler.recordChangedValueDecoratorService.decorateChangedFieldsByRecord(
                  persistedTable,
                  mutationResult.changedFieldsByRecord
                );
              recordMutationsByTableId.set(persistedTable.id().toString(), {
                mutationResult,
                decoratedChangedFieldsByRecord,
                orchestration,
              });
            }

            const resultTables = creationResult.persistedTables.map(
              (table) => creationResult.tableState.get(table.id().toString()) ?? table
            );
            const ownEventTables = [
              ...new Set([
                ...builtTables,
                ...creationResult.persistedTables,
                ...creationResult.tableState.values(),
              ]),
            ];
            const ownEvents = ownEventTables.flatMap((table) =>
              aggregateRecordCreatedEvents({
                events: [...(initialEventsByTable.get(table) ?? []), ...table.pullDomainEvents()],
                ...recordMutationsByTableId.get(table.id().toString()),
                preserveEventOrder: true,
              })
            );
            yield* await dispatchSameTxEvents(
              dataTransactionContext,
              handler.sameTxProjectionDispatcher,
              ownEvents,
              { tables: resultTables }
            );

            return ok({
              resultTables,
              ownEvents,
              sideEffectEvents: creationResult.sideEffectEvents,
            });
          });
        },
        { scope: 'data' }
      );

      if (dataResult.isErr()) {
        if (context.batchTransaction) {
          return err(dataResult.error);
        }
        yield* await failTablesSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          metadataResult,
          {
            lastError: dataResult.error.message,
            type: 'table.create_many',
            payload: {
              baseId: command.baseId.toString(),
              recordCountByTableId,
            },
          }
        );
        return err(dataResult.error);
      }

      yield* await completeTablesSchemaOperation(
        handler.unitOfWork,
        handler.tableRepository,
        context,
        metadataResult,
        { type: 'table.create_many', publishActorStorageVersion: 1 }
      );

      const events = [...dataResult.value.ownEvents, ...dataResult.value.sideEffectEvents];
      yield* await publishEventsWithBatchDeferral(
        context,
        handler.eventBus,
        events,
        sideEffectPluginExecutions.map((execution) => () => execution.afterCommit())
      );

      return ok(CreateTablesResult.create(dataResult.value.resultTables, events));
    });
    return ExecutionContextPort.failBatchResultIfActive(context, result);
  }
}
