import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { RecordBulkDeleteService } from '../application/services/RecordBulkDeleteService';
import type { RecordWritePluginRunner } from '../application/services/RecordWritePluginRunner';
import { TableQueryService } from '../application/services/TableQueryService';
import type { UndoRedoStackService } from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { AndSpec } from '../domain/shared/specification/AndSpec';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { RecordsDeleted } from '../domain/table/events/RecordsDeleted';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import type { RecordId } from '../domain/table/records/RecordId';
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import { RecordByIdsSpec } from '../domain/table/records/specs/RecordByIdsSpec';
import type { ICellValueSpec } from '../domain/table/records/specs/values/ICellValueSpecVisitor';
import type { TableRecord } from '../domain/table/records/TableRecord';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import {
  scheduleExecutionContextBackgroundTask,
  startOperationAttribution,
} from '../ports/ExecutionContext';
import { EventBusDomainWriteTransaction } from '../ports/memory/EventBusDomainWriteTransaction';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  ITableRecordQueryRepository,
  ITableRecordQueryOptions,
  ITableRecordQueryResult,
  ITableRecordQueryStreamOptions,
} from '../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../ports/TableRecordReadModel';
import type {
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  ITableRecordRepository,
  RecordMutationResult,
  BatchRecordMutationResult,
  RecordStoredSnapshot,
} from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import { NoopTableSchemaCoordination } from '../ports/TableSchemaCoordination';
import type { ISpan, ITracer, SpanAttributes } from '../ports/Tracer';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { DeleteRecordsCommand } from './DeleteRecordsCommand';
import { DeleteRecordsHandler } from './DeleteRecordsHandler';
import {
  createRecordWritePluginRunner,
  createTrackedRecordWritePlugin,
  expectRecordWritePluginToBeSkipped,
} from './recordWritePluginRunnerTestUtils';
import { createNoopUndoRedoStackService } from './undoRedoStackServiceTestUtils';

const createContext = (): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return { operationAttribution: startOperationAttribution(), actorId };
};

const noopUndoRedoService = createNoopUndoRedoStackService();

const toStoredSnapshots = (
  records: ReadonlyArray<TableRecordReadModel>
): RecordStoredSnapshot[] => {
  return records.map((record) => ({
    recordId: record.id,
    fields: record.fields,
  }));
};

const buildTable = () => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Records Table')._unsafeUnwrap();
  const textFieldId = FieldId.create(`fld${'t'.repeat(16)}`)._unsafeUnwrap();
  const numberFieldId = FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(textFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .number()
    .withId(numberFieldId)
    .withName(FieldName.create('Amount')._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();

  return { table: builder.build()._unsafeUnwrap(), baseId, tableId, textFieldId, numberFieldId };
};

class FakeTableRepository implements ITableRepository {
  async restore(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    throw new Error('Unexpected restore in this test');
  }

  tables: Table[] = [];

  async insert(_: IExecutionContext, table: Table): Promise<Result<Table, DomainError>> {
    this.tables.push(table);
    return ok(table);
  }

  async insertMany(
    _: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    this.tables.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    _: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    if (!match) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(match);
  }

  async find(
    _: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    __?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _: IExecutionContext,
    __: Table,
    ___: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  async duplicatePhysicalRows(
    _context: IExecutionContext,
    _plan: PhysicalTableDuplicatePlan,
    _targetTable: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    throw new Error('Unexpected duplicatePhysicalRows in this test');
  }

  lastContext: IExecutionContext | undefined;
  lastTable: Table | undefined;
  lastSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined;
  failDelete: DomainError | undefined;
  deletedRecords: RecordStoredSnapshot[] = [];

  async insert(
    _: IExecutionContext,
    __: Table,
    ___: TableRecord
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({ computedChanges: undefined });
  }

  async insertMany(
    _: IExecutionContext,
    __: Table,
    ___: ReadonlyArray<TableRecord>
  ): Promise<Result<BatchRecordMutationResult, DomainError>> {
    return ok({});
  }

  async insertManyStream(
    _: IExecutionContext,
    __: Table,
    ___: Iterable<ReadonlyArray<TableRecord>>
  ): Promise<Result<{ totalInserted: number }, DomainError>> {
    return ok({ totalInserted: 0 });
  }

  async updateOne(
    _: IExecutionContext,
    __: Table,
    ___: RecordId,
    ____: ICellValueSpec
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({ computedChanges: undefined });
  }

  async updateMany(
    _: IExecutionContext,
    __: Table,
    ___: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    ____: ICellValueSpec
  ) {
    return ok({ totalUpdated: 0, updatedRecordIds: [], updatedRecords: [] });
  }

  async updateManyStream(
    _: IExecutionContext,
    __: Table,
    ___: Generator<Result<ReadonlyArray<RecordUpdateResult>, DomainError>>
  ): Promise<Result<{ totalUpdated: number; updatedRecords: [] }, DomainError>> {
    return ok({ totalUpdated: 0, updatedRecords: [] });
  }

  async deleteMany(
    context: IExecutionContext,
    table: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ): Promise<Result<{ deletedRecords?: ReadonlyArray<RecordStoredSnapshot> }, DomainError>> {
    this.lastContext = context;
    this.lastTable = table;
    this.lastSpec = spec;
    if (this.failDelete) return err(this.failDelete);
    return ok(this.deletedRecords.length > 0 ? { deletedRecords: [...this.deletedRecords] } : {});
  }

  async deleteManyStream(
    ..._args: Parameters<ITableRecordRepository['deleteManyStream']>
  ): Promise<Result<{ totalDeleted: number }, DomainError>> {
    throw new Error('Unexpected deleteManyStream in this test');
  }
}

class FakeEventBus implements IEventBus {
  published: IDomainEvent[] = [];

  async publish(_: IExecutionContext, event: IDomainEvent) {
    this.published.push(event);
    return ok(undefined);
  }

  async publishMany(_: IExecutionContext, events: ReadonlyArray<IDomainEvent>) {
    this.published.push(...events);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    this.transactions.push(transactionContext);
    return work(transactionContext);
  }
}

class FakeTableRecordQueryRepository implements ITableRecordQueryRepository {
  records: TableRecordReadModel[] = [];
  responses: ITableRecordQueryResult[] = [];
  findCalls = 0;

  async find(
    _context: IExecutionContext,
    _table: Table,
    _spec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    _options?: ITableRecordQueryOptions
  ): Promise<Result<ITableRecordQueryResult, DomainError>> {
    this.findCalls += 1;
    if (this.responses.length > 0) {
      return ok(this.responses.shift()!);
    }
    return ok({ records: this.records, total: this.records.length });
  }

  async findOne(
    _context: IExecutionContext,
    _table: Table,
    _recordId: RecordId,
    _options?: Pick<ITableRecordQueryOptions, 'mode'>
  ): Promise<Result<TableRecordReadModel, DomainError>> {
    const record = this.records[0];
    if (!record) return err(domainError.notFound({ message: 'Record not found' }));
    return ok(record);
  }

  async *findStream(
    _context: IExecutionContext,
    _table: Table,
    _spec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    _options?: ITableRecordQueryStreamOptions
  ): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    for (const record of this.records) {
      yield ok(record);
    }
  }
}

const createDeleteHandler = (
  tableQueryService: TableQueryService,
  recordWritePluginRunner: RecordWritePluginRunner,
  recordRepository: ITableRecordRepository,
  queryRepository: ITableRecordQueryRepository,
  eventBus: IEventBus = new FakeEventBus()
) => {
  const domainWriteTransaction = new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus);
  return new DeleteRecordsHandler(
    tableQueryService,
    recordWritePluginRunner,
    recordRepository,
    queryRepository,
    noopUndoRedoService,
    domainWriteTransaction,
    new RecordBulkDeleteService(
      recordWritePluginRunner,
      recordRepository,
      queryRepository,
      noopUndoRedoService,
      domainWriteTransaction,
      new NoopTableSchemaCoordination(),
      tableQueryService
    )
  );
};

describe('DeleteRecordsHandler', () => {
  it('deletes records and publishes event with record snapshots', async () => {
    const { table, tableId, textFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'a'.repeat(16)}`,
        fields: { [textFieldId.toString()]: 'Record A' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'b'.repeat(16)}`,
        fields: { [textFieldId.toString()]: 'Record B' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.deletedRecords = toStoredSnapshots(queryRepository.records);
    const eventBus = new FakeEventBus();

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner(),
      recordRepository,
      queryRepository,
      eventBus
    );

    const commandResult = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [`rec${'a'.repeat(16)}`, `rec${'b'.repeat(16)}`],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const payload = result._unsafeUnwrap();
    expect(payload.deletedRecordIds).toHaveLength(2);
    expect(payload.events.some((event) => event instanceof RecordsDeleted)).toBe(true);

    // Verify record snapshots are included in the event
    const deletedEvent = payload.events.find(
      (event): event is RecordsDeleted => event instanceof RecordsDeleted
    );
    expect(deletedEvent?.recordSnapshots).toHaveLength(2);
    expect(deletedEvent?.recordSnapshots[0].id).toBe(`rec${'a'.repeat(16)}`);
    expect(deletedEvent?.recordSnapshots[0].fields).toEqual({
      [textFieldId.toString()]: 'Record A',
    });
    expect(deletedEvent?.recordSnapshots[0].displayName).toBe('Record A');
  });

  it('skips plugins that do not support deleteMany', async () => {
    const { table, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'c'.repeat(16)}`,
        fields: { title: 'Record C' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.deletedRecords = toStoredSnapshots(queryRepository.records);
    const eventBus = new FakeEventBus();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.createOne]);

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner([plugin]),
      recordRepository,
      queryRepository,
      eventBus
    );

    const command = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [`rec${'c'.repeat(16)}`],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    result._unsafeUnwrap();

    expectRecordWritePluginToBeSkipped(calls, RecordWriteOperationKind.deleteMany);
  });

  it('uses RecordByIdsSpec for large recordIds deletion to avoid deep OR spec trees', async () => {
    const { table, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordCount = 12000;
    const recordIds = Array.from(
      { length: recordCount },
      (_, idx) => `rec${idx.toString(36).padStart(16, '0').slice(-16)}`
    );

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = recordIds.map((id, idx) => ({
      id,
      fields: { title: `Record ${idx}` },
      version: 1,
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    }));

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.deletedRecords = toStoredSnapshots(queryRepository.records);
    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner(),
      recordRepository,
      queryRepository,
      new FakeEventBus()
    );

    const commandResult = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds,
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const payload = result._unsafeUnwrap();

    expect(payload.deletedRecordIds).toHaveLength(recordCount);
    expect(recordRepository.lastSpec).toBeInstanceOf(RecordByIdsSpec);
  });

  it('returns empty result when delete reports not found before any rows are removed', async () => {
    const { table, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.failDelete = domainError.notFound({ message: 'Record missing' });
    const eventBus = new FakeEventBus();

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner(),
      recordRepository,
      new FakeTableRecordQueryRepository(),
      eventBus
    );

    const commandResult = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [`rec${'c'.repeat(16)}`],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().deletedRecordIds).toEqual([]);
    expect(eventBus.published).toHaveLength(0);
  });

  it('returns error when delete fails', async () => {
    const { table, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.failDelete = domainError.unexpected({ message: 'delete failed' });

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner(),
      recordRepository,
      new FakeTableRecordQueryRepository(),
      new FakeEventBus()
    );

    const commandResult = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [`rec${'d'.repeat(16)}`],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result._unsafeUnwrapErr().message).toBe('delete failed');
  });

  it('deletes successfully when repository delete snapshot is missing for scoped delete', async () => {
    const { table, tableId } = buildTable();
    const recordId = `rec${'m'.repeat(16)}`;
    const scopedSpec = {
      isSatisfiedBy: () => true,
      mutate: (candidate: TableRecord) => ok(candidate),
      accept: () => ok(undefined),
    } satisfies ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.responses = [
      {
        records: [{ id: recordId, fields: {} }] as TableRecordReadModel[],
        total: 1,
      },
    ];

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner([
        {
          name: 'scoped-delete',
          supports: (operation: RecordWriteOperationKind) =>
            operation === RecordWriteOperationKind.deleteMany,
          scope: () => ok({ recordSpec: scopedSpec }),
        },
      ]),
      new FakeTableRecordRepository(),
      queryRepository,
      new FakeEventBus()
    );

    const command = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [recordId],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().deletedRecordIds).toEqual([recordId]);
  });

  it('deletes successfully when repository delete snapshot is missing for unscoped delete', async () => {
    const { table, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner(),
      new FakeTableRecordRepository(),
      new FakeTableRecordQueryRepository(),
      new FakeEventBus()
    );

    const command = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [`rec${'u'.repeat(16)}`],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().deletedRecordIds).toEqual([`rec${'u'.repeat(16)}`]);
  });

  it('rejects explicit deletions when existing rows fall outside plugin scope', async () => {
    const { table, tableId } = buildTable();
    const recordId = `rec${'p'.repeat(16)}`;
    const scopedSpec = {
      isSatisfiedBy: () => false,
      mutate: (candidate: TableRecord) => ok(candidate),
      accept: () => ok(undefined),
    } satisfies ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.responses = [
      {
        records: [{ id: recordId, fields: {} }] as TableRecordReadModel[],
        total: 1,
      },
    ];
    const plugin = {
      name: 'scoped-delete',
      supports: (operation: RecordWriteOperationKind) =>
        operation === RecordWriteOperationKind.deleteMany,
      scope: () => ok({ recordSpec: scopedSpec }),
    };

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();

    const handler = createDeleteHandler(
      new TableQueryService(tableRepository),
      createRecordWritePluginRunner([plugin]),
      recordRepository,
      queryRepository,
      eventBus
    );

    const command = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      recordIds: [recordId],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'record_write_plugin.scope_forbidden',
      tags: ['forbidden'],
    });
    expect(queryRepository.findCalls).toBe(1);
    // The rejected delete must not reach the repository or publish events.
    expect(recordRepository.lastSpec).toBeUndefined();
    expect(recordRepository.deletedRecords).toHaveLength(0);
    expect(eventBus.published).toHaveLength(0);
  });
});

describe('DeleteRecordsHandler batched conditional delete', () => {
  const records = ['a', 'b', 'c'].map((letter) => ({
    id: `rec${letter.repeat(16)}`,
    fields: {},
    version: 1,
    createdByActorType: 'user' as const,
    createdByActorId: `usr${letter.repeat(16)}`,
    lastModifiedByActorType: null,
    lastModifiedByActorId: null,
  }));

  const setup = (
    yieldResults: Array<Result<boolean, DomainError>>,
    eventBus: IEventBus = new FakeEventBus()
  ) => {
    const { table, tableId, textFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const changedTable = buildTable().table;
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = records;
    const recordRepository = new FakeTableRecordRepository();
    // Each batch deletes the ids it targets: the left side of `ids AND recheck`.
    const deleteTables: Table[] = [];
    recordRepository.deleteMany = async (_context, deleteTable, spec) => {
      deleteTables.push(deleteTable);
      const idsSpec = spec instanceof AndSpec ? spec.leftSpec() : spec;
      const ids = idsSpec instanceof RecordByIdsSpec ? idsSpec.recordIds() : [];
      return ok({
        deletedRecords: records
          .filter((record) => ids.some((id) => id.toString() === record.id))
          .map((record) => ({
            recordId: record.id,
            fields: record.fields,
            createdByActorType: record.createdByActorType,
            createdByActorId: record.createdByActorId,
          })),
      });
    };
    const undoEntries: Array<ReadonlyArray<Record<string, unknown>>> = [];
    const undoRedoService = {
      appendRecordDelete: async (
        _context: unknown,
        params: { deletedRecords: ReadonlyArray<Record<string, unknown>> }
      ) => {
        undoEntries.push(params.deletedRecords);
        return ok(undefined);
      },
    } as unknown as UndoRedoStackService;
    const coordination = new NoopTableSchemaCoordination();
    coordination.yieldToPendingSchemaChanges = async () => {
      const result = yieldResults.shift() ?? ok(false);
      if (result.isOk() && result.value) tableRepository.tables = [changedTable];
      return result;
    };
    const tableQueryService = new TableQueryService(tableRepository);
    const runner = createRecordWritePluginRunner();
    const domainWriteTransaction = new EventBusDomainWriteTransaction(
      new FakeUnitOfWork(),
      eventBus
    );
    const handler = new DeleteRecordsHandler(
      tableQueryService,
      runner,
      recordRepository,
      queryRepository,
      undoRedoService,
      domainWriteTransaction,
      new RecordBulkDeleteService(
        runner,
        recordRepository,
        queryRepository,
        undoRedoService,
        domainWriteTransaction,
        coordination,
        tableQueryService,
        { batchSize: 1 }
      )
    );
    const command = DeleteRecordsCommand.create({
      tableId: tableId.toString(),
      filter: { fieldId: textFieldId.toString(), operator: 'isNotEmpty', value: null },
    })._unsafeUnwrap();
    return { handler, command, changedTable, deleteTables, undoEntries };
  };

  it('reloads the table after a schema change ran between batches', async () => {
    const { handler, command, changedTable, deleteTables, undoEntries } = setup([ok(true)]);

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrap().deletedRecordIds).toEqual(records.map((record) => record.id));
    expect(deleteTables.map((used) => used === changedTable)).toEqual([false, true, true]);
    // Undo keeps who created each record, as a delete in one transaction does.
    expect(undoEntries.flat().map((entry) => entry.createdByActorId)).toEqual(
      records.map((record) => record.createdByActorId)
    );
  });

  it('stops at a failed yield and reports the rows already deleted', async () => {
    const { handler, command, deleteTables } = setup([
      ok(false),
      err(domainError.conflict({ code: 'schema_coordination.busy', message: 'busy' })),
    ]);

    const result = await handler.handle(createContext(), command);

    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe('schema_coordination.busy');
    expect(error.details).toMatchObject({ deletedCount: 2 });
    expect(deleteTables).toHaveLength(2);
  });

  it('traces each batch transaction apart from the trash writes it defers', async () => {
    const tracer = new SpanStackTracer();
    const deferredTaskSpanStacks: string[][] = [];
    // Stands in for the RecordsDeleted handler that schedules the trash projection.
    const eventBus: IEventBus = {
      publish: async () => ok(undefined),
      publishMany: async (context) => {
        scheduleExecutionContextBackgroundTask(context, () => {
          deferredTaskSpanStacks.push([...tracer.activeSpanNames]);
        });
        return ok(undefined);
      },
    };
    const { handler, command } = setup([], eventBus);

    const result = await handler.handle({ ...createContext(), tracer }, command);

    expect(result._unsafeUnwrap().deletedRecordIds).toHaveLength(3);
    const batchSpans = tracer.spans.filter(
      (span) => span.name === 'teable.RecordBulkDeleteService.deleteBatch'
    );
    expect(batchSpans.map((span) => span.attributes)).toEqual(
      [0, 1, 2].map((batchIndex) =>
        expect.objectContaining({
          'teable.batch_index': batchIndex,
          'teable.chunk_record_count': 1,
          'teable.total_record_count': 3,
        })
      )
    );
    expect(deferredTaskSpanStacks).toHaveLength(3);
    for (const stack of deferredTaskSpanStacks) {
      expect(stack).toContain('teable.RecordBulkDeleteService.drainBatchBackgroundTasks');
      expect(stack).not.toContain('teable.RecordBulkDeleteService.deleteBatch');
    }
  });
});

/** Tracks which spans are open while work runs; the flow under test is sequential. */
class SpanStackTracer implements ITracer {
  readonly spans: Array<{ name: string; attributes?: SpanAttributes }> = [];
  readonly activeSpanNames: string[] = [];
  private readonly spanNames = new WeakMap<ISpan, string>();

  startSpan(name: string, attributes?: SpanAttributes): ISpan {
    this.spans.push({ name, attributes });
    const span: ISpan = {
      setAttribute: () => undefined,
      setAttributes: () => undefined,
      recordError: () => undefined,
      end: () => undefined,
    };
    this.spanNames.set(span, name);
    return span;
  }

  async withSpan<T>(span: ISpan, callback: () => Promise<T>): Promise<T> {
    this.activeSpanNames.push(this.spanNames.get(span) ?? 'unknown');
    try {
      return await callback();
    } finally {
      this.activeSpanNames.pop();
    }
  }

  getActiveSpan(): ISpan | undefined {
    return undefined;
  }
}
