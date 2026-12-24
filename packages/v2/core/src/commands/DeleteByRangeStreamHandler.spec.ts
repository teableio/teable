import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { DeleteByRangeApplicationService } from '../application/services/DeleteByRangeApplicationService';
import { RecordBulkDeleteService } from '../application/services/RecordBulkDeleteService';
import { TableQueryService } from '../application/services/TableQueryService';
import type {
  RecordDeleteUndoRedoInput,
  UndoRedoStackEntryInput,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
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
import { startOperationAttribution } from '../ports/ExecutionContext';
import { EventBusDomainWriteTransaction } from '../ports/memory/EventBusDomainWriteTransaction';
import type { IRecordWritePlugin } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  ITableRecordQueryRepository,
  ITableRecordQueryOptions,
  ITableRecordQueryResult,
  ITableRecordQueryStreamOptions,
} from '../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../ports/TableRecordReadModel';
import type {
  BatchRecordMutationResult,
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  ITableRecordRepository,
  RecordMutationResult,
  RecordStoredSnapshot,
} from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import type { ISpan, ITracer, SpanAttributes } from '../ports/Tracer';
import { createUndoRedoCommand, type UndoEntryGroupInput } from '../ports/UndoRedoStore';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { DeleteByRangeStreamCommand } from './DeleteByRangeStreamCommand';
import { DeleteByRangeStreamHandler } from './DeleteByRangeStreamHandler';
import {
  createRecordWritePluginRunner,
  createTrackedRecordWritePlugin,
} from './recordWritePluginRunnerTestUtils';

class FakeSpan implements ISpan {
  end = () => undefined;
  recordError = (_message: string) => undefined;
  setAttribute = (_key: string, _value: string | number | boolean) => undefined;
  setAttributes = (_attributes: SpanAttributes) => undefined;
}

class FakeTracer implements ITracer {
  readonly spans: Array<{ name: string; attributes?: SpanAttributes }> = [];

  startSpan(name: string, attributes?: SpanAttributes): ISpan {
    this.spans.push({ name, attributes });
    return new FakeSpan();
  }

  async withSpan<T>(_span: ISpan, callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  getActiveSpan(): ISpan | undefined {
    return undefined;
  }
}

const createContext = (tracer?: ITracer): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return {
    operationAttribution: startOperationAttribution(),
    actorId,
    requestId: 'req-delete-stream-test',
    tracer,
  };
};

const buildTable = () => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Records Table')._unsafeUnwrap();
  const textFieldId = FieldId.create(`fld${'t'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(textFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder.view().defaultGrid().done();

  const table = builder.build()._unsafeUnwrap();

  return { table, tableId, viewId: table.views()[0].id().toString() };
};

const buildRecordReadModel = (index: number): TableRecordReadModel => ({
  id: `rec${index.toString(36).padStart(16, '0').slice(-16)}`,
  fields: { title: `Record ${index}` },
  version: 1,
  createdByActorType: null,
  createdByActorId: null,
  lastModifiedByActorType: null,
  lastModifiedByActorId: null,
});

class FakeTableRepository implements ITableRepository {
  async restore(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    throw new Error('Unexpected restore in this test');
  }

  tables: Table[] = [];
  findOneCallCount = 0;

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
    this.findOneCallCount += 1;
    const table = this.tables.find((item) => spec.isSatisfiedBy(item));
    return table ? ok(table) : err(domainError.notFound({ message: 'Table not found' }));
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

  failDeleteByBatchIndex = new Map<number, DomainError>();
  deleteContexts: Array<IExecutionContext> = [];
  deleteRecordIdsByBatch: string[][] = [];
  deleteTables: Table[] = [];

  constructor(private readonly queryRepository?: FakeTableRecordQueryRepository) {}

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

  async insertManyStream(): Promise<Result<{ totalInserted: number }, DomainError>> {
    return ok({ totalInserted: 0 });
  }

  async updateOne(
    _: IExecutionContext,
    __: Table,
    ___: RecordId,
    ____: ICellValueSpec
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
  }

  async updateMany() {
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
    this.deleteContexts.push(context);
    this.deleteTables.push(table);

    const matchingIds =
      spec instanceof RecordByIdsSpec
        ? spec.recordIds().map((recordId) => recordId.toString())
        : [];
    const matchingIdSet = new Set(matchingIds);
    this.deleteRecordIdsByBatch.push(matchingIds);

    const batchIndex = this.deleteRecordIdsByBatch.length - 1;
    const failure = this.failDeleteByBatchIndex.get(batchIndex);
    if (failure) {
      return err(failure);
    }

    if (this.queryRepository) {
      const deletedRecords = this.queryRepository.records
        .filter((record) => matchingIdSet.has(record.id))
        .map((record) => toStoredSnapshot(record));
      this.queryRepository.records = this.queryRepository.records.filter(
        (record) => !matchingIdSet.has(record.id)
      );
      this.queryRepository.total = this.queryRepository.records.length;
      return ok(deletedRecords.length > 0 ? { deletedRecords } : {});
    }
    return ok({});
  }

  async deleteManyStream(
    ..._args: Parameters<ITableRecordRepository['deleteManyStream']>
  ): Promise<Result<{ totalDeleted: number }, DomainError>> {
    throw new Error('Unexpected deleteManyStream in this test');
  }
}

class FakeTableRecordQueryRepository implements ITableRecordQueryRepository {
  records: TableRecordReadModel[] = [];
  total = 0;
  findCalls: Array<{
    spec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;
    options?: ITableRecordQueryOptions;
  }> = [];

  async find(
    _context: IExecutionContext,
    _table: Table,
    spec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    options?: ITableRecordQueryOptions
  ): Promise<Result<ITableRecordQueryResult, DomainError>> {
    this.findCalls.push({ spec, options });
    const scopedRecords =
      spec instanceof RecordByIdsSpec
        ? this.records.filter((record) =>
            spec.recordIds().some((recordId) => recordId.toString() === record.id)
          )
        : this.records;
    const orderedRecords = options?.recordIdsOrder?.length
      ? options.recordIdsOrder
          .map((recordId) => scopedRecords.find((record) => record.id === recordId.toString()))
          .filter((record): record is TableRecordReadModel => Boolean(record))
      : scopedRecords;
    const offset = options?.pagination?.offset()?.toNumber() ?? 0;
    const limit = options?.pagination?.limit()?.toNumber() ?? orderedRecords.length;
    const pageRecords = orderedRecords.slice(offset, offset + limit);
    return ok({
      records: pageRecords,
      total:
        options?.includeTotal === false ? pageRecords.length : this.total || orderedRecords.length,
    });
  }

  async findOne(): Promise<Result<TableRecordReadModel, DomainError>> {
    return err(domainError.notFound({ message: 'Record not found' }));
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

const toStoredSnapshot = (record: TableRecordReadModel): RecordStoredSnapshot => ({
  recordId: record.id,
  fields: record.fields,
  ...(record.orders ? { orders: record.orders } : {}),
  ...(record.autoNumber !== undefined ? { autoNumber: record.autoNumber } : {}),
  ...(record.createdTime ? { createdTime: record.createdTime } : {}),
  ...(record.createdBy ? { createdBy: record.createdBy } : {}),
  ...(record.lastModifiedTime ? { lastModifiedTime: record.lastModifiedTime } : {}),
  ...(record.lastModifiedBy ? { lastModifiedBy: record.lastModifiedBy } : {}),
});

class FakeEventBus implements IEventBus {
  events: IDomainEvent[] = [];
  publishManyCalls: Array<ReadonlyArray<IDomainEvent>> = [];
  failPublishByCallIndex = new Map<number, DomainError>();

  async publish(_: IExecutionContext, event: IDomainEvent) {
    this.events.push(event);
    return ok(undefined);
  }

  async publishMany(_: IExecutionContext, events: ReadonlyArray<IDomainEvent>) {
    const callIndex = this.publishManyCalls.length;
    this.publishManyCalls.push(events);
    const failure = this.failPublishByCallIndex.get(callIndex);
    if (failure) {
      return err(failure);
    }
    this.events.push(...events);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    return work({ ...context, transaction });
  }
}

class FakeUndoRedoService {
  recordEntryCalls: Array<{
    context: IExecutionContext;
    tableId: string;
    entry: UndoRedoStackEntryInput;
  }> = [];
  deletedRecordCounts: number[] = [];
  failFirst = false;

  async recordEntry(context: IExecutionContext, tableId: TableId, entry: UndoRedoStackEntryInput) {
    this.recordEntryCalls.push({
      context,
      tableId: tableId.toString(),
      entry,
    });
    return this.failFirst && this.recordEntryCalls.length === 1
      ? err(domainError.conflict({ message: 'recording failed' }))
      : ok(undefined);
  }

  async recordDelete(context: IExecutionContext, params: RecordDeleteUndoRedoInput) {
    this.deletedRecordCounts.push(params.deletedRecords.length);
    const group: UndoEntryGroupInput =
      params.groupId !== undefined
        ? { groupId: params.groupId, groupPosition: params.groupPosition }
        : {};
    return this.recordEntry(context, params.tableId, {
      ...group,
      undoCommand: createUndoRedoCommand('RestoreRecords', {
        tableId: params.tableId.toString(),
        records: [...params.deletedRecords],
      }),
      redoCommand: createUndoRedoCommand('DeleteRecords', {
        tableId: params.tableId.toString(),
        recordIds: [
          ...(params.deletedRecordIds ?? params.deletedRecords.map((record) => record.recordId)),
        ],
      }),
    });
  }

  async appendEntry(context: IExecutionContext, tableId: TableId, entry: UndoRedoStackEntryInput) {
    return this.recordEntry(context, tableId, entry);
  }

  async appendRecordDelete(context: IExecutionContext, params: RecordDeleteUndoRedoInput) {
    return this.recordDelete(context, params);
  }
}

const createHandler = (args: {
  tableRepository: FakeTableRepository;
  queryRepository: FakeTableRecordQueryRepository;
  recordRepository?: FakeTableRecordRepository;
  eventBus?: FakeEventBus;
  undoRedoService?: FakeUndoRedoService;
  plugins?: Parameters<typeof createRecordWritePluginRunner>[0];
  coordination?: ITableSchemaCoordination;
}) => {
  const eventBus = args.eventBus ?? new FakeEventBus();
  const undoRedoService = args.undoRedoService ?? new FakeUndoRedoService();
  const applicationService = new DeleteByRangeApplicationService(
    new TableQueryService(args.tableRepository),
    args.queryRepository,
    new RecordBulkDeleteService(
      createRecordWritePluginRunner(args.plugins),
      args.recordRepository ?? new FakeTableRecordRepository(args.queryRepository),
      args.queryRepository,
      undoRedoService as unknown as UndoRedoStackService,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      args.coordination ?? new NoopTableSchemaCoordination(),
      new TableQueryService(args.tableRepository)
    )
  );

  return { handler: new DeleteByRangeStreamHandler(applicationService), eventBus, undoRedoService };
};

describe('DeleteByRangeStreamHandler', () => {
  it('does not restart the group after its first undo recording attempt fails', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = ['a', 'b'].map((letter) => ({
      id: `rec${letter.repeat(16)}`,
      fields: { title: letter },
      version: 1,
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    }));
    queryRepository.total = 2;
    const undoRedoService = new FakeUndoRedoService();
    undoRedoService.failFirst = true;
    const { handler } = createHandler({ tableRepository, queryRepository, undoRedoService });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 1]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();
    const stream = (await handler.handle(createContext(), command))._unsafeUnwrap();
    const events = [];
    for await (const event of stream) events.push(event);
    expect(undoRedoService.recordEntryCalls.map((call) => call.entry.groupPosition)).toEqual([
      'start',
      'continue',
    ]);
    expect(events.filter((event) => event.id === 'error')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ id: 'done', deletedCount: 2 });
  });

  it('lets queued schema changes run before every chunk but the first, then reloads the table', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    // The table as a schema change that runs before the second chunk leaves it.
    const changedTable = buildTable().table;
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = ['a', 'b', 'c'].map((letter) => ({
      id: `rec${letter.repeat(16)}`,
      fields: { title: letter },
      version: 1,
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    }));
    queryRepository.total = 3;
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    // How many chunks were already deleted at each yield.
    const deletedChunksAtYield: number[] = [];
    const coordination = new NoopTableSchemaCoordination();
    coordination.yieldToPendingSchemaChanges = async () => {
      deletedChunksAtYield.push(recordRepository.deleteRecordIdsByBatch.length);
      const waited = deletedChunksAtYield.length === 1;
      if (waited) tableRepository.tables = [changedTable];
      return ok(waited);
    };
    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      coordination,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 2]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    for await (const event of result._unsafeUnwrap()) {
      expect(event.id).not.toBe('error');
    }

    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(3);
    expect(deletedChunksAtYield).toEqual([1, 2]);
    // Only a yield that waited reloads; later chunks keep the reloaded table.
    expect(recordRepository.deleteTables.map((used) => used === changedTable)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('streams progress events and a final done event', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'a'.repeat(16)}`,
        fields: { title: 'Record A' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'b'.repeat(16)}`,
        fields: { title: 'Record B' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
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
    queryRepository.total = 3;
    const originalRecordIds = queryRepository.records.map((record) => record.id);
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();
    const { plugin, calls } = createTrackedRecordWritePlugin(['deleteMany']);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      eventBus,
      undoRedoService,
      plugins: [plugin],
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 2]],
      type: 'rows',
      batchSize: 2,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.map((event) => event.id)).toEqual([
      'progress',
      'progress',
      'progress',
      'progress',
      'done',
    ]);
    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 3,
      deletedCount: 3,
      data: { deletedRecordIds: originalRecordIds },
    });
    expect(tableRepository.findOneCallCount).toBe(1);
    expect(recordRepository.deleteRecordIdsByBatch).toEqual([
      [originalRecordIds[0], originalRecordIds[1]],
      [originalRecordIds[2]],
    ]);
    expect(
      new Set(recordRepository.deleteContexts.map((context) => context.transaction)).size
    ).toBe(2);
    const chunkLoadCalls = queryRepository.findCalls.filter(
      (call) => call.spec instanceof RecordByIdsSpec
    );
    expect(chunkLoadCalls).toHaveLength(2);
    expect(
      chunkLoadCalls.map((call) =>
        call.options?.projectionFieldIds?.map((fieldId) => fieldId.toString())
      )
    ).toEqual([[], []]);
    expect(eventBus.publishManyCalls).toHaveLength(2);
    expect(undoRedoService.recordEntryCalls).toHaveLength(2);
    expect(undoRedoService.recordEntryCalls.map((call) => call.entry.groupPosition)).toEqual([
      'start',
      'continue',
    ]);
    expect(undoRedoService.recordEntryCalls[0]?.entry).toHaveProperty(
      'undoCommand.payload.records.length',
      2
    );
    expect(undoRedoService.recordEntryCalls[1]?.entry).toHaveProperty(
      'undoCommand.payload.records.length',
      1
    );
    expect(calls.prepare).toHaveLength(3);
    expect(calls.guard).toHaveLength(3);
    expect(calls.beforePersist).toHaveLength(2);
    expect(calls.afterCommit).toHaveLength(2);
    expect(
      calls.prepare.map((call) => {
        if (call.kind !== 'deleteMany') throw new Error('Expected deleteMany context');
        return call.payload.recordCount;
      })
    ).toEqual([3, 2, 1]);
    expect(calls.prepareStates).toEqual([undefined, undefined, undefined]);
    expect(calls.prepare.map((call) => call.orchestration)).toEqual([
      {
        mode: 'stream',
        scope: 'operation',
        operationId: 'req-delete-stream-test',
        totalRecordCount: 3,
        totalChunkCount: 2,
      },
      {
        mode: 'stream',
        scope: 'chunk',
        operationId: 'req-delete-stream-test',
        totalRecordCount: 3,
        totalChunkCount: 2,
        chunkIndex: 0,
      },
      {
        mode: 'stream',
        scope: 'chunk',
        operationId: 'req-delete-stream-test',
        totalRecordCount: 3,
        totalChunkCount: 2,
        chunkIndex: 1,
      },
    ]);
  });

  it('allows an operation-only plugin to reuse cached state across chunks', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'a'.repeat(16)}`,
        fields: { title: 'Record A' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'b'.repeat(16)}`,
        fields: { title: 'Record B' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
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
    queryRepository.total = 3;
    const heavyPrepareScopes: string[] = [];
    const seenPreviousStates: unknown[] = [];
    const guardStates: unknown[] = [];
    const plugin: IRecordWritePlugin = {
      name: 'operation-only-delete-plugin',
      supports: () => true,
      prepare(context, previousPreparedState) {
        seenPreviousStates.push(previousPreparedState);
        if (context.orchestration?.scope === 'operation') {
          heavyPrepareScopes.push('operation');
          return ok({ cached: 'delete-policy' });
        }

        return ok(previousPreparedState);
      },
      guard(_context, preparedState) {
        guardStates.push(preparedState);
        return ok(undefined);
      },
      beforePersist() {
        return ok(undefined);
      },
      afterCommit() {
        return ok(undefined);
      },
    };

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      plugins: [plugin],
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 2]],
      type: 'rows',
      batchSize: 2,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    for await (const event of result._unsafeUnwrap()) {
      void event.id;
      // exhaust stream
    }

    expect(heavyPrepareScopes).toEqual(['operation']);
    expect(seenPreviousStates).toEqual([
      undefined,
      { cached: 'delete-policy' },
      { cached: 'delete-policy' },
    ]);
    expect(guardStates).toEqual([
      { cached: 'delete-policy' },
      { cached: 'delete-policy' },
      { cached: 'delete-policy' },
    ]);
  });

  it('emits dedicated trace spans for delete chunk phases', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [buildRecordReadModel(0)];
    queryRepository.total = 1;
    const tracer = new FakeTracer();

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(tracer), command);
    for await (const event of result._unsafeUnwrap()) {
      void event.id;
      // exhaust stream
    }

    expect(tracer.spans.map((span) => span.name)).toEqual(
      expect.arrayContaining([
        'teable.DeleteByRangeApplicationService.prepareDeleteStreamPlan',
        'teable.DeleteByRangeApplicationService.prepareDeleteStreamPlugins',
        'teable.DeleteByRangeApplicationService.loadDeleteChunk',
        'teable.DeleteByRangeApplicationService.prepareDeleteChunkPlugins',
        'teable.DeleteByRangeApplicationService.validateDeleteChunkPluginScope',
        'teable.DeleteByRangeApplicationService.deleteChunk',
        'teable.DeleteByRangeApplicationService.recordDeleteChunkUndoRedo',
      ])
    );
  });

  it('preserves the explicit delete stream batch-size guard', () => {
    const { tableId, viewId } = buildTable();
    const input = {
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
    } as const;

    const maximum = DeleteByRangeStreamCommand.create({ ...input, batchSize: 1_000 });
    const aboveMaximum = DeleteByRangeStreamCommand.create({ ...input, batchSize: 1_001 });

    expect(maximum.isOk()).toBe(true);
    expect(maximum._unsafeUnwrap().batchSize).toBe(1_000);
    expect(aboveMaximum.isErr()).toBe(true);
  });

  it.each([
    { totalCount: 1_000, expectedChunkCount: 5 },
    { totalCount: 2_000, expectedChunkCount: 10 },
  ])(
    'deletes $totalCount records in $expectedChunkCount default 200 chunk lifecycles',
    async ({ totalCount, expectedChunkCount }) => {
      const { table, tableId, viewId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const queryRepository = new FakeTableRecordQueryRepository();
      queryRepository.records = Array.from({ length: totalCount }, (_, index) =>
        buildRecordReadModel(index)
      );
      queryRepository.total = queryRepository.records.length;
      const recordRepository = new FakeTableRecordRepository(queryRepository);
      const eventBus = new FakeEventBus();
      const undoRedoService = new FakeUndoRedoService();
      const { plugin, calls } = createTrackedRecordWritePlugin(['deleteMany']);

      const { handler } = createHandler({
        tableRepository,
        queryRepository,
        recordRepository,
        eventBus,
        undoRedoService,
        plugins: [plugin],
      });
      const command = DeleteByRangeStreamCommand.create({
        tableId: tableId.toString(),
        viewId,
        ranges: [[0, totalCount - 1]],
        type: 'rows',
      })._unsafeUnwrap();

      const result = await handler.handle(createContext(), command);
      const events = [];
      for await (const event of result._unsafeUnwrap()) {
        events.push(event);
      }

      expect(events.at(-1)).toMatchObject({
        id: 'done',
        totalCount,
        deletedCount: totalCount,
      });
      expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(expectedChunkCount);
      expect(recordRepository.deleteRecordIdsByBatch.map((recordIds) => recordIds.length)).toEqual(
        Array.from({ length: expectedChunkCount }, () => 200)
      );
      expect(recordRepository.deleteContexts).toHaveLength(expectedChunkCount);
      expect(
        new Set(recordRepository.deleteContexts.map((context) => context.transaction)).size
      ).toBe(expectedChunkCount);
      expect(eventBus.publishManyCalls).toHaveLength(expectedChunkCount);
      expect(undoRedoService.recordEntryCalls).toHaveLength(expectedChunkCount);
      expect(undoRedoService.deletedRecordCounts).toEqual(
        Array.from({ length: expectedChunkCount }, () => 200)
      );
      expect(calls.prepare).toHaveLength(expectedChunkCount + 1);
      expect(
        calls.prepare.map((call) => {
          if (call.kind !== 'deleteMany') throw new Error('Expected deleteMany context');
          return call.payload.recordCount;
        })
      ).toEqual([totalCount, ...Array.from({ length: expectedChunkCount }, () => 200)]);
      expect(calls.guard).toHaveLength(expectedChunkCount + 1);
      expect(calls.beforePersist).toHaveLength(expectedChunkCount);
      expect(calls.afterCommit).toHaveLength(expectedChunkCount);
      expect(calls.prepare[0]?.orchestration).toMatchObject({
        scope: 'operation',
        totalRecordCount: totalCount,
        totalChunkCount: expectedChunkCount,
      });
      expect(calls.prepare.slice(1).map((call) => call.orchestration?.chunkIndex)).toEqual(
        Array.from({ length: expectedChunkCount }, (_, index) => index)
      );
    }
  );

  it('keeps small delete streams (<= 200 rows) in a single default chunk', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = Array.from({ length: 200 }, (_, index) =>
      buildRecordReadModel(index)
    );
    queryRepository.total = queryRepository.records.length;
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      eventBus,
      undoRedoService,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 199]],
      type: 'rows',
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 200,
      deletedCount: 200,
    });
    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(1);
    expect(recordRepository.deleteRecordIdsByBatch[0]).toHaveLength(200);
    const chunkReadCall = queryRepository.findCalls.at(-1);
    expect(chunkReadCall?.options?.projectionFieldIds).toEqual([]);
    expect(chunkReadCall?.options?.includeTotal).toBe(false);
    expect(eventBus.publishManyCalls).toHaveLength(1);
    expect(undoRedoService.recordEntryCalls).toHaveLength(1);
  });

  it('deletes all scoped records except excluded ids across chunks', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      buildRecordReadModel(0),
      buildRecordReadModel(1),
      { ...buildRecordReadModel(2), id: 'legacy.imported-2' },
      buildRecordReadModel(3),
    ];
    queryRepository.total = queryRepository.records.length;
    const [firstRecord, excludedRecord, middleRecord, lastRecord] = queryRepository.records;
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      targetRecordIds: [],
      excludedTargetRecordIds: [excludedRecord!.id],
      batchSize: 2,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 3,
      deletedCount: 3,
      data: {
        deletedRecordIds: [firstRecord!.id, middleRecord!.id, lastRecord!.id],
      },
    });
    expect(recordRepository.deleteRecordIdsByBatch).toEqual([
      [firstRecord!.id, middleRecord!.id],
      [lastRecord!.id],
    ]);
    expect(queryRepository.records.map((record) => record.id)).toEqual([excludedRecord!.id]);
  });

  it('keeps descending multi-range ordering and continues after an explicit-size chunk fails', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = Array.from({ length: 6 }, (_, index) => buildRecordReadModel(index));
    queryRepository.total = queryRepository.records.length;
    const originalRecordIds = queryRepository.records.map((record) => record.id);
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    recordRepository.failDeleteByBatchIndex.set(
      1,
      domainError.unexpected({ message: 'delete failed' })
    );
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      eventBus,
      undoRedoService,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [
        [0, 1],
        [4, 5],
      ],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(recordRepository.deleteRecordIdsByBatch).toEqual([
      [originalRecordIds[4]],
      [originalRecordIds[5]],
      [originalRecordIds[0]],
      [originalRecordIds[1]],
    ]);
    expect(events.map((event) => event.id)).toEqual([
      'progress',
      'progress',
      'progress',
      'error',
      'progress',
      'progress',
      'done',
    ]);
    expect(events.find((event) => event.id === 'error')).toMatchObject({
      id: 'error',
      phase: 'deleting',
      batchIndex: 1,
      totalCount: 4,
      deletedCount: 1,
      recordIds: [originalRecordIds[5]],
      message: 'delete failed',
    });
    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 4,
      deletedCount: 3,
      data: {
        deletedRecordIds: [originalRecordIds[4], originalRecordIds[0], originalRecordIds[1]],
      },
    });
    expect(eventBus.publishManyCalls).toHaveLength(3);
    expect(undoRedoService.recordEntryCalls).toHaveLength(3);
    expect(queryRepository.records.map((record) => record.id)).toEqual([
      originalRecordIds[2],
      originalRecordIds[3],
      originalRecordIds[5],
    ]);
  });

  it('emits a zero-result done event and skips undo when every chunk fails', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'a'.repeat(16)}`,
        fields: { title: 'Record A' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
      {
        id: `rec${'b'.repeat(16)}`,
        fields: { title: 'Record B' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    queryRepository.total = 2;

    const recordRepository = new FakeTableRecordRepository(queryRepository);
    recordRepository.failDeleteByBatchIndex.set(
      0,
      domainError.unexpected({ message: 'first chunk failed' })
    );
    recordRepository.failDeleteByBatchIndex.set(
      1,
      domainError.unexpected({ message: 'second chunk failed' })
    );
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      eventBus,
      undoRedoService,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 1]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.map((event) => event.id)).toEqual([
      'progress',
      'progress',
      'error',
      'error',
      'done',
    ]);
    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 2,
      deletedCount: 0,
      data: {
        deletedCount: 0,
        deletedRecordIds: [],
      },
    });
    expect(eventBus.publishManyCalls).toHaveLength(0);
    expect(undoRedoService.recordEntryCalls).toHaveLength(0);
  });

  it('keeps the successful delete result when event publish fails', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: `rec${'a'.repeat(16)}`,
        fields: { title: 'Record A' },
        version: 1,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    queryRepository.total = 1;
    const originalRecordId = queryRepository.records[0]!.id;

    const recordRepository = new FakeTableRecordRepository(queryRepository);
    const eventBus = new FakeEventBus();
    eventBus.failPublishByCallIndex.set(0, domainError.unexpected({ message: 'publish failed' }));
    const undoRedoService = new FakeUndoRedoService();

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
      eventBus,
      undoRedoService,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.map((event) => event.id)).toEqual(['progress', 'progress', 'progress', 'done']);
    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 1,
      deletedCount: 1,
      data: {
        deletedCount: 1,
        deletedRecordIds: [originalRecordId],
      },
    });
    expect(eventBus.publishManyCalls).toHaveLength(1);
    expect(undoRedoService.recordEntryCalls).toHaveLength(1);
  });

  it('pulls chunks lazily (backpressure), drains background tasks synchronously, and respects abortSignal', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = Array.from({ length: 4 }, (_, index) => buildRecordReadModel(index));
    queryRepository.total = 4;

    const drainedBatches: number[] = [];
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    const origDeleteMany = recordRepository.deleteMany.bind(recordRepository);
    recordRepository.deleteMany = async (ctx, t, spec) => {
      const idx = recordRepository.deleteRecordIdsByBatch.length;
      ctx.scheduleBackgroundTask?.(async () => {
        drainedBatches.push(idx);
      });
      return origDeleteMany(ctx, t, spec);
    };

    const abortController = new AbortController();
    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 3]],
      type: 'rows',
      batchSize: 1,
    })._unsafeUnwrap();

    const result = await handler.handle(
      { ...createContext(), abortSignal: abortController.signal },
      command
    );
    const iterator = result._unsafeUnwrap()[Symbol.asyncIterator]();

    const ev0 = await iterator.next(); // preparing (0)
    expect(ev0.value?.id).toBe('progress');
    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(0);

    const ev1 = await iterator.next(); // preparing (4)
    expect(ev1.value).toMatchObject({ id: 'progress', phase: 'preparing', totalCount: 4 });
    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(0);

    const ev2 = await iterator.next(); // chunk 0 progress — chunk 1 must NOT have started!
    expect(ev2.value).toMatchObject({ id: 'progress', phase: 'deleting', batchIndex: 0 });
    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(1);
    expect(drainedBatches).toEqual([0]);

    // Disconnect client before pulling chunk 1
    abortController.abort();
    const ev3 = await iterator.next();
    expect(ev3.done).toBe(true);
    expect(recordRepository.deleteRecordIdsByBatch).toHaveLength(1);
  });

  it('caps done.data.deletedRecordIds at 5,000 while keeping deletedCount exact', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = Array.from({ length: 5_100 }, (_, index) =>
      buildRecordReadModel(index)
    );
    queryRepository.total = 5_100;
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 5_099]],
      type: 'rows',
      batchSize: 1_000,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    const doneEvent = events.at(-1);
    expect(doneEvent).toMatchObject({
      id: 'done',
      totalCount: 5_100,
      deletedCount: 5_100,
    });
    if (doneEvent?.id === 'done') {
      expect(doneEvent.data.deletedCount).toBe(5_100);
      expect(doneEvent.data.deletedRecordIds).toHaveLength(5_000);
    }
  });

  it('deletes zero rows when targetRecordIds is empty without selectAllRecords', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [buildRecordReadModel(0), buildRecordReadModel(1)];
    queryRepository.total = 2;
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      targetRecordIds: [],
      selectAllRecords: false,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 0,
      deletedCount: 0,
      data: { deletedCount: 0, deletedRecordIds: [] },
    });
    expect(recordRepository.deleteRecordIdsByBatch).toEqual([]);
    expect(queryRepository.records).toHaveLength(2);
  });

  it('deletes all scoped rows when selectAllRecords is true and targetRecordIds is empty', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [buildRecordReadModel(0), buildRecordReadModel(1)];
    queryRepository.total = 2;
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      targetRecordIds: [],
      selectAllRecords: true,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 2,
      deletedCount: 2,
    });
    expect(queryRepository.records).toHaveLength(0);
  });

  it('merges overlapping row ranges so dynamic range deletes never shift and remove unselected rows', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = Array.from({ length: 6 }, (_, index) => buildRecordReadModel(index));
    queryRepository.total = 6;
    const originalIds = queryRepository.records.map((record) => record.id);
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [
        [0, 2],
        [1, 3],
      ],
      type: 'rows',
      batchSize: 2,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 4,
      deletedCount: 4,
      data: {
        deletedCount: 4,
        deletedRecordIds: originalIds.slice(0, 4),
      },
    });
    expect(queryRepository.records.map((record) => record.id)).toEqual(originalIds.slice(4));
  });

  it('does not skip selectAllRecords deletion when excludedTargetRecordIds hold non-matching ids', async () => {
    const { table, tableId, viewId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [buildRecordReadModel(0), buildRecordReadModel(1)];
    queryRepository.total = 2;
    const recordRepository = new FakeTableRecordRepository(queryRepository);

    const { handler } = createHandler({
      tableRepository,
      queryRepository,
      recordRepository,
    });
    const command = DeleteByRangeStreamCommand.create({
      tableId: tableId.toString(),
      viewId,
      ranges: [[0, 0]],
      type: 'rows',
      targetRecordIds: [],
      selectAllRecords: true,
      excludedTargetRecordIds: [`rec${'z'.repeat(16)}`, `rec${'y'.repeat(16)}`],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const events = [];
    for await (const event of result._unsafeUnwrap()) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 2,
      deletedCount: 2,
    });
    expect(queryRepository.records).toHaveLength(0);
  });
});
