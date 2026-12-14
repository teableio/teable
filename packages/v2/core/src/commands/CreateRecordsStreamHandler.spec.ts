import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { TableQueryService } from '../application/services/TableQueryService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { isRecordsBatchCreatedEvent } from '../domain/table/events/RecordsBatchCreated';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import type { RecordId } from '../domain/table/records/RecordId';
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import type { ICellValueSpec } from '../domain/table/records/specs/values/ICellValueSpecVisitor';
import type { TableRecord } from '../domain/table/records/TableRecord';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import { EventBusDomainWriteTransaction } from '../ports/memory/EventBusDomainWriteTransaction';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  BatchRecordMutationResult,
  ITableRecordRepository,
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  RecordMutationResult,
} from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import { createTableSchemaCoordinationLease } from '../ports/TableSchemaCoordination';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { CreateRecordsStreamCommand } from './CreateRecordsStreamCommand';
import { CreateRecordsStreamHandler } from './CreateRecordsStreamHandler';
import {
  createRecordWritePluginRunner,
  createTrackedRecordWritePlugin,
  expectRecordWritePluginToBeSkipped,
} from './recordWritePluginRunnerTestUtils';

const createContext = (): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return { operationAttribution: startOperationAttribution(), actorId };
};

const createRecordMutationSpecResolver = () =>
  ({
    resolveCreatedRecords: async (
      ...[, , input]: Parameters<RecordMutationSpecResolverService['resolveCreatedRecords']>
    ) => ok(input),
  }) as unknown as RecordMutationSpecResolverService;

const buildTable = () => {
  const baseId = BaseId.create(`bse${'c'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'d'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Stream Table')._unsafeUnwrap();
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

  return { table: builder.build()._unsafeUnwrap(), tableId, textFieldId, numberFieldId };
};

class FakeTableRepository implements ITableRepository {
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

  /**
   * This fake keeps no soft-deleted table rows, so restore re-registers the
   * aggregate by id instead of failing on missing trash state.
   */
  async restore(_: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index >= 0) {
      this.tables[index] = table;
    } else {
      this.tables.push(table);
    }
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  records: TableRecord[] = [];
  lastContext: IExecutionContext | undefined;
  lastTable: Table | undefined;

  async insert(
    _: IExecutionContext,
    __: Table,
    ___: TableRecord
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
  }

  async insertMany(
    _: IExecutionContext,
    __: Table,
    ___: ReadonlyArray<TableRecord>
  ): Promise<Result<BatchRecordMutationResult, DomainError>> {
    return ok({});
  }

  async duplicatePhysicalRows(
    _: IExecutionContext,
    __: PhysicalTableDuplicatePlan,
    ___: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    return err(
      domainError.unexpected({ message: 'duplicatePhysicalRows is not modelled by this fake' })
    );
  }

  async insertManyStream(
    context: IExecutionContext,
    table: Table,
    batches: Iterable<ReadonlyArray<TableRecord>> | AsyncIterable<ReadonlyArray<TableRecord>>
  ): Promise<Result<{ totalInserted: number }, DomainError>> {
    this.lastContext = context;
    this.lastTable = table;
    let totalInserted = 0;
    for await (const batch of batches) {
      this.records.push(...batch);
      totalInserted += batch.length;
    }
    return ok({ totalInserted });
  }

  async updateOne(
    _: IExecutionContext,
    __: Table,
    ___: RecordId,
    ____: ICellValueSpec
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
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
    _: IExecutionContext,
    __: Table,
    ___: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ) {
    return ok({});
  }

  async deleteManyStream(): Promise<Result<{ totalDeleted: number }, DomainError>> {
    return ok({ totalDeleted: 0 });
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
    try {
      return await work(transactionContext);
    } catch (error) {
      return err(domainError.fromUnknown(error));
    }
  }
}

class RecordingRollbackUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];
  rollbacks: IExecutionContext[] = [];

  constructor(private readonly recordRepository: FakeTableRecordRepository) {}

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    const snapshot = [...this.recordRepository.records];
    this.transactions.push(transactionContext);
    try {
      const result = await work(transactionContext);
      if (result.isErr()) {
        this.recordRepository.records = snapshot;
        this.rollbacks.push(transactionContext);
      }
      return result;
    } catch (error) {
      this.recordRepository.records = snapshot;
      this.rollbacks.push(transactionContext);
      return err(domainError.fromUnknown(error));
    }
  }
}

describe('CreateRecordsStreamHandler', () => {
  it.each([0, 1])(
    'holds the create-stream lease while consuming fresh capability %s',
    async (version) => {
      const { table: stale, tableId, textFieldId } = buildTable();
      const fresh = Table.rehydrate({
        id: stale.id(),
        baseId: stale.baseId(),
        name: stale.name(),
        fields: stale.getFields(),
        primaryFieldId: stale.primaryFieldId(),
        views: stale.views(),
        actorStorageVersion: version,
      })._unsafeUnwrap();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(stale);
      const recordRepository = new FakeTableRecordRepository();
      let leased = false;
      const insert = recordRepository.insertManyStream.bind(recordRepository);
      vi.spyOn(recordRepository, 'insertManyStream').mockImplementation(async (...args) => {
        expect(leased).toBe(true);
        const result = await insert(...args);
        expect(leased).toBe(true);
        return result;
      });
      const tracked = createTrackedRecordWritePlugin([RecordWriteOperationKind.createStream]);
      const handler = new CreateRecordsStreamHandler(
        new TableQueryService(tableRepository),
        createRecordMutationSpecResolver(),
        createRecordWritePluginRunner([tracked.plugin]),
        recordRepository,
        new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
        {
          acquire: async (_context, ids, mode) => {
            leased = true;
            tableRepository.tables = [fresh];
            return ok(
              createTableSchemaCoordinationLease(mode, ids, async () => {
                leased = false;
              })
            );
          },
        }
      );
      const command = CreateRecordsStreamCommand.create({
        tableId: tableId.toString(),
        batchSize: 1,
        records: [{ fields: { [textFieldId.toString()]: 'current' } }],
      })._unsafeUnwrap();
      const native = await handler.handle(createContext(), command);
      expect(native._unsafeUnwrap().totalCreated).toBe(1);
      expect(recordRepository.lastTable?.actorStorageVersion()).toBe(version);
      expect(tracked.calls.prepare[0]?.table.actorStorageVersion()).toBe(version);
      expect(leased).toBe(false);
      const before = recordRepository.records.length;
      const app = await handler.handle(
        {
          ...createContext(),
          initiator: { type: 'appUser', id: 'apu_verified' },
        },
        command
      );
      expect(app._unsafeUnwrap().totalCreated).toBe(1);
      expect(recordRepository.records).toHaveLength(before + 1);
      expect(recordRepository.lastTable?.actorStorageVersion()).toBe(version);
      expect(leased).toBe(false);
    }
  );

  it('creates records in batches', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = new CreateRecordsStreamHandler(
      new TableQueryService(tableRepository),
      createRecordMutationSpecResolver(),
      createRecordWritePluginRunner(),
      recordRepository,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    );

    const commandResult = CreateRecordsStreamCommand.create({
      tableId: tableId.toString(),
      batchSize: 2,
      records: [
        { fields: { [textFieldId.toString()]: 'First', [numberFieldId.toString()]: 1 } },
        { fields: { [textFieldId.toString()]: 'Second', [numberFieldId.toString()]: 2 } },
        { fields: { [textFieldId.toString()]: 'Third', [numberFieldId.toString()]: 3 } },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const payload = result._unsafeUnwrap();

    expect(payload.totalCreated).toBe(3);
    expect(recordRepository.records.length).toBe(3);
    expect(recordRepository.lastContext?.transaction?.kind).toBe('unitOfWorkTransaction');
    expect(unitOfWork.transactions.length).toBe(1);
    expect(payload.events).toHaveLength(1);
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(
      expect.objectContaining({
        orchestration: expect.objectContaining({
          totalRecordCount: 3,
          scope: 'chunk',
        }),
        records: expect.arrayContaining([
          expect.objectContaining({
            fields: expect.arrayContaining([expect.objectContaining({ value: 'First' })]),
          }),
        ]),
      })
    );
  });

  it('collects remainder stream-create chunks in one transaction', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = new CreateRecordsStreamHandler(
      new TableQueryService(tableRepository),
      createRecordMutationSpecResolver(),
      createRecordWritePluginRunner(),
      recordRepository,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    );

    const records = Array.from({ length: 201 }, (_, index) => ({
      fields: {
        [textFieldId.toString()]: `row-${index + 1}`,
        [numberFieldId.toString()]: index + 1,
      },
    }));

    const result = await handler.handle(
      createContext(),
      CreateRecordsStreamCommand.create({
        tableId: tableId.toString(),
        batchSize: 100,
        records,
      })._unsafeUnwrap()
    );
    const payload = result._unsafeUnwrap();
    const batchEvents = eventBus.published.filter(isRecordsBatchCreatedEvent);

    expect(payload.totalCreated).toBe(201);
    expect(recordRepository.records).toHaveLength(201);
    expect(unitOfWork.transactions).toHaveLength(1);
    expect(batchEvents.map((event) => event.records.length)).toEqual([100, 100, 1]);
    expect(batchEvents.map((event) => event.orchestration)).toEqual([
      {
        totalRecordCount: 201,
        totalChunkCount: 3,
        chunkIndex: 0,
        scope: 'chunk',
      },
      {
        totalRecordCount: 201,
        totalChunkCount: 3,
        chunkIndex: 1,
        scope: 'chunk',
      },
      {
        totalRecordCount: 201,
        totalChunkCount: 3,
        chunkIndex: 2,
        scope: 'chunk',
      },
    ]);
    expect(payload.events).toEqual(eventBus.published);
  });

  it('skips plugins that do not support createStream', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.createOne]);

    const handler = new CreateRecordsStreamHandler(
      new TableQueryService(tableRepository),
      createRecordMutationSpecResolver(),
      createRecordWritePluginRunner([plugin]),
      recordRepository,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    );

    const command = CreateRecordsStreamCommand.create({
      tableId: tableId.toString(),
      batchSize: 2,
      records: [
        { fields: { [textFieldId.toString()]: 'First', [numberFieldId.toString()]: 1 } },
        { fields: { [textFieldId.toString()]: 'Second', [numberFieldId.toString()]: 2 } },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    result._unsafeUnwrap();

    expectRecordWritePluginToBeSkipped(calls, RecordWriteOperationKind.createStream);
  });

  it('rolls back the stream transaction when a batch contains a valid, invalid and valid row', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new RecordingRollbackUnitOfWork(recordRepository);

    const handler = new CreateRecordsStreamHandler(
      new TableQueryService(tableRepository),
      createRecordMutationSpecResolver(),
      createRecordWritePluginRunner(),
      recordRepository,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    );

    const commandResult = CreateRecordsStreamCommand.create({
      tableId: tableId.toString(),
      batchSize: 3,
      records: [
        { fields: { [numberFieldId.toString()]: 1 } },
        { fields: { [numberFieldId.toString()]: 'bad' } },
        { fields: { [numberFieldId.toString()]: 3 } },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

    expect(result._unsafeUnwrapErr().message).toContain('Invalid value');
    expect(unitOfWork.transactions).toHaveLength(1);
    expect(unitOfWork.rollbacks).toHaveLength(1);
    expect(recordRepository.records).toHaveLength(0);
    expect(eventBus.published).toHaveLength(0);
  });

  it('rolls back earlier batches already written when a later batch fails validation', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new RecordingRollbackUnitOfWork(recordRepository);

    const handler = new CreateRecordsStreamHandler(
      new TableQueryService(tableRepository),
      createRecordMutationSpecResolver(),
      createRecordWritePluginRunner(),
      recordRepository,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    );

    const commandResult = CreateRecordsStreamCommand.create({
      tableId: tableId.toString(),
      batchSize: 2,
      records: [
        { fields: { [numberFieldId.toString()]: 1 } },
        { fields: { [numberFieldId.toString()]: 2 } },
        { fields: { [numberFieldId.toString()]: 'bad' } },
        { fields: { [numberFieldId.toString()]: 4 } },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

    expect(result._unsafeUnwrapErr().message).toContain('Invalid value');
    // The first batch was consumed before the failure, so an empty repository
    // proves the transaction restored it instead of leaking partial progress.
    expect(unitOfWork.rollbacks).toHaveLength(1);
    expect(recordRepository.records).toHaveLength(0);
    expect(eventBus.published).toHaveLength(0);
  });
});
