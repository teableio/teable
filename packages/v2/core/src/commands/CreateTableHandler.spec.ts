import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { AttachmentValueResolverService } from '../application/services/AttachmentValueResolverService';
import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { LinkTitleResolverService } from '../application/services/LinkTitleResolverService';
import type { IRecordChangedValueDecoratorService } from '../application/services/RecordChangedValueDecoratorService';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { createDefaultTableDataSafetyLimitComposer } from '../application/services/TableDataSafetyLimitComposer';
import { TableDataSafetyLimitTableOperationPlugin } from '../application/services/TableDataSafetyLimitTableOperationPlugin';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import { UserValueResolverService } from '../application/services/UserValueResolverService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { isRecordCreatedEvent } from '../domain/table/events/RecordCreated';
import { isRecordsBatchCreatedEvent } from '../domain/table/events/RecordsBatchCreated';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import type { FormulaField } from '../domain/table/fields/types/FormulaField';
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
import { NoopTableRecordQueryRepository } from '../ports/defaults/NoopTableRecordQueryRepository';
import type { IEventBus } from '../ports/EventBus';
import type {
  IExecutionContext,
  IUnitOfWorkTransaction,
  UnitOfWorkScope,
} from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  BatchRecordMutationResult,
  ITableRecordRepository,
  InsertManyStreamOptions,
  InsertManyStreamResult,
  InsertOptions,
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  RecordMutationResult,
} from '../ports/TableRecordRepository';
import type {
  ITableRepository,
  TableProvisionOperationOptions,
  TableProvisionState,
} from '../ports/TableRepository';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { CreateTableCommand } from './CreateTableCommand';
import { CreateTableHandler } from './CreateTableHandler';
import { createTableOperationPluginRunner } from './tableOperationPluginRunnerTestUtils';

const createContext = (): IExecutionContext => {
  const actorIdResult = ActorId.create('system');
  actorIdResult._unsafeUnwrap();
  actorIdResult._unsafeUnwrap();
  return {
    operationAttribution: startOperationAttribution(),
    actorId: actorIdResult._unsafeUnwrap(),
  };
};

const createTableLimitPluginRunner = (tableRepository: ITableRepository) =>
  createTableOperationPluginRunner([
    new TableDataSafetyLimitTableOperationPlugin(
      tableRepository,
      createDefaultTableDataSafetyLimitComposer()
    ),
  ]);

const createRecordMutationSpecResolver = (tableRepository: ITableRepository) =>
  new RecordMutationSpecResolverService(
    new LinkTitleResolverService(tableRepository, new NoopTableRecordQueryRepository()),
    new AttachmentValueResolverService({
      listAttachmentsByTokens: async () => ok([]),
      listAttachmentsByAttachmentIds: async () => ok([]),
    }),
    new UserValueResolverService({
      listTableUsersByIdentifiers: async () => ok([]),
      listUsersByIdentityPairs: async () => ok([]),
      listUsersByIds: async () => ok([]),
    })
  );

class FakeTableRepository implements ITableRepository {
  inserted: Table[] = [];
  updated: Table[] = [];
  provisionStateChanges: Array<{ tableId: string; state: TableProvisionState }> = [];
  lastContext: IExecutionContext | undefined;
  failInsert: DomainError | undefined;
  failUpdate: DomainError | undefined;
  failFind: DomainError | undefined;
  actorPublications: TableProvisionOperationOptions[] = [];
  beforeActorPublication?: () => void;

  async insert(context: IExecutionContext, table: Table) {
    this.lastContext = context;
    if (this.failInsert) return err(this.failInsert);
    this.inserted.push(table);
    return ok(table);
  }

  async insertMany(context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.lastContext = context;
    if (this.failInsert) return err(this.failInsert);
    this.inserted.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    if (this.failFind) return err(this.failFind);
    const match = this.inserted.find((table) => spec.isSatisfiedBy(table));
    if (!match) return err(domainError.notFound({ message: 'Not found' }));
    return ok(match);
  }

  async find(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    _options?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    if (this.failFind) return err(this.failFind);
    return ok(this.inserted.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    if (this.failUpdate) return err(this.failUpdate);
    const index = this.inserted.findIndex((entry) => entry.id().equals(table.id()));
    if (index === -1) return err(domainError.notFound({ message: 'Not found' }));
    this.inserted[index] = table;
    this.updated.push(table);
    return ok(undefined);
  }

  async delete(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async restore(_context: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const index = this.inserted.findIndex((entry) => entry.id().equals(table.id()));
    if (index < 0) this.inserted.push(table);
    else this.inserted[index] = table;
    return ok(undefined);
  }

  async setProvisionState(
    _context: IExecutionContext,
    table: Table,
    state: TableProvisionState,
    operation?: TableProvisionOperationOptions
  ): Promise<Result<void, DomainError>> {
    this.provisionStateChanges.push({ tableId: table.id().toString(), state });
    if (operation?.publishActorStorageVersion === 1) {
      this.beforeActorPublication?.();
      this.actorPublications.push(operation);
    }
    return ok(undefined);
  }

  async setProvisionStateMany(
    _context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    state: TableProvisionState
  ): Promise<Result<void, DomainError>> {
    for (const table of tables) {
      this.provisionStateChanges.push({ tableId: table.id().toString(), state });
    }
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  async ensureActorColumns() {
    return ok(undefined);
  }

  inserted: Table[] = [];
  lastContext: IExecutionContext | undefined;
  failInsert: DomainError | undefined;
  existingRelations: string[] = [];

  async findExistingRelations(_context: IExecutionContext, tables: ReadonlyArray<Table>) {
    return ok(
      tables
        .map((table) => table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap())
        .filter((name) => this.existingRelations.includes(name))
    );
  }

  async insert(context: IExecutionContext, table: Table) {
    this.lastContext = context;
    if (this.failInsert) return err(this.failInsert);
    this.inserted.push(table);
    return ok(undefined);
  }

  async insertMany(context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.lastContext = context;
    if (this.failInsert) return err(this.failInsert);
    this.inserted.push(...tables);
    return ok(undefined);
  }

  async update(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ) {
    return ok(table);
  }

  async delete(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  inserted: TableRecord[] = [];
  lastContext: IExecutionContext | undefined;
  lastInsertOptions: InsertOptions | undefined;
  insertManyResultFactory?: (
    table: Table,
    records: ReadonlyArray<TableRecord>
  ) => BatchRecordMutationResult;

  async duplicatePhysicalRows(
    _context: IExecutionContext,
    _plan: PhysicalTableDuplicatePlan,
    _targetTable: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    return err(
      domainError.notImplemented({ message: 'Physical duplication is not used by this fixture' })
    );
  }

  async insert(context: IExecutionContext, _table: Table, record: TableRecord) {
    this.lastContext = context;
    this.inserted.push(record);
    return ok({} as RecordMutationResult);
  }

  async insertMany(
    context: IExecutionContext,
    table: Table,
    records: ReadonlyArray<TableRecord>,
    options?: InsertOptions
  ) {
    this.lastContext = context;
    this.lastInsertOptions = options;
    this.inserted.push(...records);
    return ok(this.insertManyResultFactory?.(table, records) ?? {});
  }

  async insertManyStream(
    context: IExecutionContext,
    _table: Table,
    batches: Iterable<ReadonlyArray<TableRecord>> | AsyncIterable<ReadonlyArray<TableRecord>>,
    options?: InsertManyStreamOptions
  ) {
    this.lastContext = context;
    let totalInserted = 0;
    let batchIndex = 0;
    for await (const batch of batches as AsyncIterable<ReadonlyArray<TableRecord>>) {
      this.inserted.push(...batch);
      totalInserted += batch.length;
      options?.onBatchInserted?.({ batchIndex, insertedCount: batch.length, totalInserted });
      batchIndex += 1;
    }
    const result: InsertManyStreamResult = { totalInserted };
    return ok(result);
  }

  async updateOne(
    _context: IExecutionContext,
    _table: Table,
    _recordId: RecordId,
    _mutateSpec: ICellValueSpec
  ) {
    return ok({} as RecordMutationResult);
  }

  async updateMany(
    _context: IExecutionContext,
    _table: Table,
    _spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    _mutateSpec: ICellValueSpec
  ) {
    return ok({ totalUpdated: 0, updatedRecordIds: [], updatedRecords: [] });
  }

  async updateManyStream(
    _context: IExecutionContext,
    _table: Table,
    _batches: Generator<Result<ReadonlyArray<RecordUpdateResult>, DomainError>>
  ): Promise<Result<{ totalUpdated: number; updatedRecords: [] }, DomainError>> {
    return ok({ totalUpdated: 0, updatedRecords: [] });
  }

  async deleteMany(
    _context: IExecutionContext,
    _table: Table,
    _spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ) {
    return ok({});
  }

  async deleteManyStream() {
    return ok({ totalDeleted: 0 });
  }
}

class FakeEventBus implements IEventBus {
  published: IDomainEvent[] = [];
  failPublish: DomainError | undefined;

  async publish(_context: IExecutionContext, event: IDomainEvent) {
    this.published.push(event);
    if (this.failPublish) return err(this.failPublish);
    return ok(undefined);
  }

  async publishMany(_context: IExecutionContext, events: ReadonlyArray<IDomainEvent>) {
    this.published.push(...events);
    if (this.failPublish) return err(this.failPublish);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];
  dataCommitted = false;
  failDataCommit?: DomainError;

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<T, DomainError>> {
    const scope: UnitOfWorkScope = options?.scope ?? 'data';
    const existing = context.transactions?.[scope];
    if (existing) {
      return work({ ...context, transaction: existing });
    }
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction', scope };
    const transactionContext = {
      ...context,
      transaction,
      transactions: {
        ...(context.transactions ?? {}),
        [scope]: transaction,
      },
    };
    this.transactions.push(transactionContext);
    const result = await work(transactionContext);
    if (scope === 'data' && result.isOk()) {
      if (this.failDataCommit) return err(this.failDataCommit);
      this.dataCommitted = true;
    }
    return result;
  }
}

const createCommand = (baseIdSeed: string) => {
  return CreateTableCommand.create({
    baseId: `bse${baseIdSeed.repeat(16)}`,
    name: 'Command Table',
    fields: [{ type: 'singleLineText', name: 'Title', isPrimary: true }],
    views: [{ type: 'grid' }],
  });
};

const createHandlerHarness = (
  recordChangedValueDecoratorService?: IRecordChangedValueDecoratorService
) => {
  const tableRepository = new FakeTableRepository();
  const schemaRepository = new FakeTableSchemaRepository();
  const recordRepository = new FakeTableRecordRepository();
  const eventBus = new FakeEventBus();
  const unitOfWork = new FakeUnitOfWork();
  const tableUpdateFlow = new TableUpdateFlow(
    tableRepository,
    schemaRepository,
    eventBus,
    unitOfWork
  );
  const handler = new CreateTableHandler(
    tableRepository,
    schemaRepository,
    recordRepository,
    new FieldCreationSideEffectService(tableUpdateFlow),
    new ForeignTableLoaderService(tableRepository),
    eventBus,
    unitOfWork,
    createRecordMutationSpecResolver(tableRepository),
    undefined,
    createTableLimitPluginRunner(tableRepository),
    undefined,
    recordChangedValueDecoratorService
  );

  return { handler, tableRepository, schemaRepository, recordRepository, eventBus, unitOfWork };
};

const decoratingRecordChangedValues: IRecordChangedValueDecoratorService = {
  async decorateChangedFields(_table, _recordId, changedFields) {
    return ok(changedFields);
  },
  async decorateChangedFieldsByRecord(_table, changedFieldsByRecord) {
    if (!changedFieldsByRecord) return ok(undefined);
    return ok(
      new Map(
        [...changedFieldsByRecord].map(
          ([recordId, changedFields]) =>
            [
              recordId,
              new Map(
                [...changedFields].map(([fieldId, value]) => [
                  fieldId,
                  `decorated:${String(value)}`,
                ])
              ),
            ] as const
        )
      )
    );
  },
};

describe('CreateTableHandler', () => {
  it('uses created storage for inline rows but publishes only after confirmed data commit', async () => {
    const { handler, tableRepository, recordRepository, unitOfWork } = createHandlerHarness();
    const fieldId = `fld${'p'.repeat(16)}`;
    const command = CreateTableCommand.create({
      baseId: `bse${'p'.repeat(16)}`,
      name: 'Actor creation',
      fields: [{ type: 'singleLineText', id: fieldId, name: 'Title', isPrimary: true }],
      records: [{ fields: { [fieldId]: 'Initial row' } }],
      views: [{ type: 'grid' }],
    })._unsafeUnwrap();
    let sawInitialWrite = false;
    recordRepository.insertManyResultFactory = (table) => {
      expect(table.actorStorageVersion()).toBe(1);
      expect(tableRepository.inserted[0]!.actorStorageVersion()).toBe(0);
      expect(unitOfWork.dataCommitted).toBe(false);
      expect(tableRepository.actorPublications).toEqual([]);
      sawInitialWrite = true;
      return {};
    };
    tableRepository.beforeActorPublication = () => {
      expect(unitOfWork.dataCommitted).toBe(true);
    };

    const result = (await handler.handle(createContext(), command))._unsafeUnwrap();

    expect(sawInitialWrite).toBe(true);
    expect(result.table.actorStorageVersion()).toBe(1);
    expect(tableRepository.actorPublications).toHaveLength(1);
    expect(tableRepository.inserted[0]!.actorStorageVersion()).toBe(0);
  });

  it('does not publish actor capability after a failed data commit', async () => {
    const { handler, tableRepository, unitOfWork, eventBus } = createHandlerHarness();
    unitOfWork.failDataCommit = domainError.infrastructure({ message: 'data commit is unknown' });

    const result = await handler.handle(createContext(), createCommand('q')._unsafeUnwrap());

    expect(result._unsafeUnwrapErr().message).toBe('data commit is unknown');
    expect(tableRepository.actorPublications).toEqual([]);
    expect(tableRepository.inserted[0]!.actorStorageVersion()).toBe(0);
    expect(eventBus.published).toEqual([]);
  });

  it('builds tables and publishes events', async () => {
    const commandResult = createCommand('a');
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);

    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(tableRepository.inserted.length).toBe(1);
    expect(schemaRepository.inserted.length).toBe(1);
    expect(eventBus.published.length).toBeGreaterThan(0);
    expect(unitOfWork.transactions.length).toBe(3);
    expect(unitOfWork.transactions.map((context) => context.transaction?.scope)).toEqual([
      'meta',
      'data',
      'meta',
    ]);
    expect(tableRepository.provisionStateChanges.map(({ state }) => state)).toEqual([
      'pending',
      'ready',
    ]);
    expect(tableRepository.lastContext?.transaction?.kind).toBe('unitOfWorkTransaction');
  });

  it('publishes no record creation event for zero inline records', async () => {
    const { handler, recordRepository, eventBus } = createHandlerHarness();

    const result = await handler.handle(createContext(), createCommand('z')._unsafeUnwrap());
    const created = result._unsafeUnwrap();

    expect(recordRepository.inserted).toHaveLength(0);
    expect(created.events.some(isRecordCreatedEvent)).toBe(false);
    expect(created.events.some(isRecordsBatchCreatedEvent)).toBe(false);
    expect(eventBus.published.some((event) => event.name.toString() === 'TableCreated')).toBe(true);
  });

  it('keeps one inline record as RecordCreated with persisted field changes', async () => {
    const titleFieldId = `fld${'i'.repeat(16)}`;
    const formulaFieldId = `fld${'j'.repeat(16)}`;
    const { handler, recordRepository, eventBus } = createHandlerHarness(
      decoratingRecordChangedValues
    );
    recordRepository.insertManyResultFactory = (table, records) => {
      const recordId = records[0]!.id().toString();
      const viewId = table.views()[0]!.id().toString();
      return {
        changedFieldsByRecord: new Map([[recordId, new Map([[titleFieldId, 'persisted-title']])]]),
        computedChangesByRecord: new Map([[recordId, new Map([[formulaFieldId, 42]])]]),
        recordOrders: new Map([[recordId, { [viewId]: 7 }]]),
      };
    };
    const command = CreateTableCommand.create({
      baseId: `bse${'i'.repeat(16)}`,
      name: 'Single Inline Record',
      fields: [
        { type: 'singleLineText', id: titleFieldId, name: 'Title', isPrimary: true },
        {
          type: 'formula',
          id: formulaFieldId,
          name: 'Computed',
          options: { expression: `{${titleFieldId}}` },
        },
      ],
      records: [{ fields: { [titleFieldId]: 'input-title' } }],
      views: [{ type: 'grid' }],
    })._unsafeUnwrap();

    const result = await handler.handle({ ...createContext(), requestId: 'single-op' }, command);
    const created = result._unsafeUnwrap();
    const recordEvents = created.events.filter(isRecordCreatedEvent);

    expect(created.events[0]?.name.toString()).toBe('TableCreated');
    expect(recordEvents).toHaveLength(1);
    expect(created.events.some(isRecordsBatchCreatedEvent)).toBe(false);
    expect(recordEvents[0]).toMatchObject({
      recordId: recordRepository.inserted[0]!.id(),
      fieldValues: [
        { fieldId: titleFieldId, value: 'decorated:persisted-title' },
        { fieldId: formulaFieldId, value: 42 },
      ],
      source: { type: 'user' },
    });
    expect(recordRepository.lastInsertOptions?.orchestration).toEqual({
      operationId: 'single-op',
      groupId: 'single-op',
      totalRecordCount: 1,
      totalChunkCount: 1,
      chunkIndex: 0,
      scope: 'operation',
    });
    expect(eventBus.published.some((event) => event.name.toString() === 'TableCreated')).toBe(true);
  });

  it('publishes one equivalent RecordsBatchCreated payload for 1,000 inline records', async () => {
    const titleFieldId = `fld${'k'.repeat(16)}`;
    const formulaFieldId = `fld${'m'.repeat(16)}`;
    const inlineRecordCount = 1_000;
    const { handler, recordRepository, eventBus } = createHandlerHarness(
      decoratingRecordChangedValues
    );
    recordRepository.insertManyResultFactory = (table, records) => {
      const viewId = table.views()[0]!.id().toString();
      return {
        changedFieldsByRecord: new Map(
          records.map(
            (record, index) =>
              [record.id().toString(), new Map([[titleFieldId, `persisted-${index}`]])] as const
          )
        ),
        computedChangesByRecord: new Map(
          records.map(
            (record, index) =>
              [record.id().toString(), new Map([[formulaFieldId, index * 2]])] as const
          )
        ),
        recordOrders: new Map(
          records.map((record, index) => [record.id().toString(), { [viewId]: index + 1 }] as const)
        ),
      };
    };
    const command = CreateTableCommand.create({
      baseId: `bse${'k'.repeat(16)}`,
      name: 'Batch Inline Records',
      fields: [
        { type: 'singleLineText', id: titleFieldId, name: 'Title', isPrimary: true },
        {
          type: 'formula',
          id: formulaFieldId,
          name: 'Computed',
          options: { expression: `{${titleFieldId}}` },
        },
      ],
      records: Array.from({ length: inlineRecordCount }, (_, index) => ({
        fields: { [titleFieldId]: `input-${index}` },
      })),
      views: [{ type: 'grid' }],
    })._unsafeUnwrap();

    const result = await handler.handle({ ...createContext(), requestId: 'batch-op' }, command);
    const created = result._unsafeUnwrap();
    const batchEvents = created.events.filter(isRecordsBatchCreatedEvent);
    const viewId = created.table.views()[0]!.id().toString();

    expect(created.events[0]?.name.toString()).toBe('TableCreated');
    expect(created.events.some(isRecordCreatedEvent)).toBe(false);
    expect(batchEvents).toHaveLength(1);
    expect(batchEvents[0]?.records).toEqual(
      recordRepository.inserted.map((record, index) => ({
        recordId: record.id().toString(),
        fields: [
          { fieldId: titleFieldId, value: `decorated:persisted-${index}` },
          { fieldId: formulaFieldId, value: index * 2 },
        ],
        orders: { [viewId]: index + 1 },
      }))
    );
    expect(batchEvents[0]?.source).toEqual({ type: 'user' });
    expect(batchEvents[0]?.orchestration).toEqual({
      operationId: 'batch-op',
      groupId: 'batch-op',
      totalRecordCount: inlineRecordCount,
      totalChunkCount: 1,
      chunkIndex: 0,
      scope: 'operation',
    });
    expect(recordRepository.lastInsertOptions?.orchestration).toEqual(
      batchEvents[0]?.orchestration
    );
    expect(eventBus.published.some((event) => event.name.toString() === 'TableCreated')).toBe(true);
  });

  it('rejects create table when the base already reached the configured table limit', async () => {
    const commandResult = createCommand('n');
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.inserted.push(
      Table.builder()
        .withId(TableId.create(`tbl${'n'.repeat(16)}`)._unsafeUnwrap())
        .withBaseId(commandResult._unsafeUnwrap().baseId)
        .withName(TableName.create('Existing')._unsafeUnwrap())
        .field()
        .singleLineText()
        .withName(FieldName.create('Title')._unsafeUnwrap())
        .primary()
        .done()
        .view()
        .defaultGrid()
        .done()
        .build()
        ._unsafeUnwrap()
    );
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      new FieldCreationSideEffectService(tableUpdateFlow),
      new ForeignTableLoaderService(tableRepository),
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(
      {
        ...createContext(),
        config: { tableLimits: { tableSchema: { maxTablesPerBase: 1 } } },
      },
      commandResult._unsafeUnwrap()
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.tables_per_base_max');
  });

  it('creates records when provided', async () => {
    const nameFieldId = `fld${'r'.repeat(16)}`;
    const commandResult = CreateTableCommand.create({
      baseId: `bse${'d'.repeat(16)}`,
      name: 'Table With Records',
      fields: [{ type: 'singleLineText', id: nameFieldId, name: 'Title', isPrimary: true }],
      records: [{ fields: { [nameFieldId]: 'Alpha' } }, { fields: { [nameFieldId]: 'Beta' } }],
      views: [{ type: 'grid' }],
    });
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);

    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(recordRepository.inserted.length).toBe(2);
    expect(recordRepository.lastContext?.transaction?.kind).toBe('unitOfWorkTransaction');
    expect(recordRepository.lastInsertOptions).toMatchObject({
      allowPendingTableProvisionForComputedUpdates: true,
    });
  });

  it('rejects missing not-null record values before starting the table.create schema operation', async () => {
    const requiredFieldId = `fld${'n'.repeat(16)}`;
    const commandResult = CreateTableCommand.create({
      baseId: `bse${'n'.repeat(16)}`,
      name: 'Required Record Field',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'singleLineText',
          id: requiredFieldId,
          name: 'Required Code',
          notNull: true,
        },
      ],
      records: [{ fields: { Title: 'Row 1' } }],
      views: [{ type: 'grid' }],
    });
    commandResult._unsafeUnwrap();

    const { handler, tableRepository, schemaRepository, recordRepository } = createHandlerHarness();

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'validation.field.not_null',
    });
    expect(tableRepository.inserted).toHaveLength(0);
    expect(schemaRepository.inserted).toHaveLength(0);
    expect(recordRepository.inserted).toHaveLength(0);
    expect(tableRepository.provisionStateChanges).toHaveLength(0);
  });

  it('rejects a table whose relation already exists before starting the table.create schema operation', async () => {
    const baseId = `bse${'r'.repeat(16)}`;
    const commandResult = CreateTableCommand.create({
      baseId,
      name: 'Existing Relation',
      dbTableName: 'junction_existing',
      fields: [{ type: 'singleLineText', name: 'Title', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const { handler, tableRepository, schemaRepository } = createHandlerHarness();
    schemaRepository.existingRelations = [`${baseId}.junction_existing`];

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'validation.table.db_table_name_taken',
    });
    expect(tableRepository.inserted).toHaveLength(0);
    expect(schemaRepository.inserted).toHaveLength(0);
    expect(tableRepository.provisionStateChanges).toHaveLength(0);
  });

  it('resolves formula dependencies and types', async () => {
    const numberFieldId = 'fld1111111111111111';
    const formulaFieldId = 'fld2222222222222222';
    const commandResult = CreateTableCommand.create({
      baseId: `bse${'f'.repeat(16)}`,
      name: 'Formula Table',
      fields: [
        { type: 'number', id: numberFieldId, name: 'Amount' },
        {
          type: 'formula',
          id: formulaFieldId,
          name: 'Total',
          options: { expression: `{${numberFieldId}}` },
        },
      ],
      views: [{ type: 'grid' }],
    });
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);
    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

    const table = result._unsafeUnwrap().table;
    const formulaField = table
      .getFields()
      .find((field) => field.type().toString() === 'formula') as FormulaField | undefined;
    expect(formulaField).toBeDefined();
    if (!formulaField) return;

    expect(formulaField.dependencies().map((id) => id.toString())).toEqual([numberFieldId]);
    const typeResult = formulaField.cellValueType();
    typeResult._unsafeUnwrap();
  });

  it('returns errors from repositories and event bus', async () => {
    const commandResult = createCommand('b');
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.failInsert = domainError.unexpected({ message: 'insert failed' });
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);

    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrapErr();
    expect(result._unsafeUnwrapErr().message).toBe('insert failed');

    tableRepository.failInsert = undefined;
    schemaRepository.failInsert = domainError.unexpected({ message: 'schema failed' });
    const schemaResult = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(schemaResult._unsafeUnwrapErr().message).toBe('schema failed');
    expect(tableRepository.provisionStateChanges.at(-1)?.state).toBe('error');

    schemaRepository.failInsert = undefined;
    eventBus.failPublish = domainError.unexpected({ message: 'publish failed' });
    const publishResult = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(publishResult._unsafeUnwrapErr().message).toBe('publish failed');
  });

  it('deduplicates field names when inputs collide', async () => {
    const commandResult = CreateTableCommand.create({
      baseId: `bse${'c'.repeat(16)}`,
      name: 'Invalid Table',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        { type: 'singleLineText', name: 'Title' },
      ],
      views: [{ type: 'grid' }],
    });
    commandResult._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);

    const handler = new CreateTableHandler(
      tableRepository,
      schemaRepository,
      recordRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
      eventBus,
      unitOfWork,
      createRecordMutationSpecResolver(tableRepository),
      undefined,
      createTableLimitPluginRunner(tableRepository)
    );

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    // CreateTableCommand resolves duplicate names up-front to keep the table valid.
    const table = result._unsafeUnwrap().table;
    expect(table.getFields().map((field) => field.name().toString())).toEqual(['Title', 'Title 2']);
  });

  describe('link fields', () => {
    const buildTable = (params: {
      baseId: string;
      tableId: string;
      tableName: string;
      primaryFieldId: string;
    }) => {
      return Table.builder()
        .withId(TableId.create(params.tableId)._unsafeUnwrap())
        .withBaseId(BaseId.create(params.baseId)._unsafeUnwrap())
        .withName(TableName.create(params.tableName)._unsafeUnwrap())
        .field()
        .singleLineText()
        .withId(FieldId.create(params.primaryFieldId)._unsafeUnwrap())
        .withName(FieldName.create('Name')._unsafeUnwrap())
        .primary()
        .done()
        .view()
        .defaultGrid()
        .done()
        .build()
        ._unsafeUnwrap();
    };

    it('creates symmetric fields for all relationships', async () => {
      const baseId = `bse${'c'.repeat(16)}`;
      const foreignTableId = `tbl${'d'.repeat(16)}`;
      const foreignPrimaryId = `fld${'e'.repeat(16)}`;

      const foreignTable = buildTable({
        baseId,
        tableId: foreignTableId,
        tableName: 'Foreign',
        primaryFieldId: foreignPrimaryId,
      });

      const tableRepository = new FakeTableRepository();
      tableRepository.inserted.push(foreignTable);
      const schemaRepository = new FakeTableSchemaRepository();
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const tableUpdateFlow = new TableUpdateFlow(
        tableRepository,
        schemaRepository,
        eventBus,
        unitOfWork
      );
      const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
      const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);
      const handler = new CreateTableHandler(
        tableRepository,
        schemaRepository,
        recordRepository,
        fieldCreationSideEffectService,
        foreignTableLoaderService,
        eventBus,
        unitOfWork,
        createRecordMutationSpecResolver(tableRepository),
        undefined,
        createTableLimitPluginRunner(tableRepository)
      );

      const relationships = ['oneOne', 'manyMany', 'oneMany', 'manyOne'] as const;
      for (const relationship of relationships) {
        const commandResult = CreateTableCommand.create({
          baseId,
          name: `Link ${relationship}`,
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            {
              type: 'link',
              name: `Link ${relationship}`,
              options: {
                relationship,
                foreignTableId,
                lookupFieldId: foreignPrimaryId,
              },
            },
          ],
          views: [{ type: 'grid' }],
        });
        commandResult._unsafeUnwrap();

        const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
        result._unsafeUnwrap();

        const updatedForeign = tableRepository.inserted.find((table) =>
          table.id().equals(foreignTable.id())
        );
        expect(updatedForeign).toBeDefined();
        if (!updatedForeign) continue;

        const linkFields = updatedForeign
          .getFields()
          .filter((field) => field.type().toString() === 'link');
        expect(linkFields.length).toBeGreaterThan(0);
      }
    });

    it('supports self-referencing links when tableId is provided', async () => {
      const baseId = `bse${'f'.repeat(16)}`;
      const tableId = `tbl${'g'.repeat(16)}`;
      const lookupFieldId = `fld${'h'.repeat(16)}`;

      const tableRepository = new FakeTableRepository();
      const schemaRepository = new FakeTableSchemaRepository();
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const tableUpdateFlow = new TableUpdateFlow(
        tableRepository,
        schemaRepository,
        eventBus,
        unitOfWork
      );
      const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
      const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);
      const handler = new CreateTableHandler(
        tableRepository,
        schemaRepository,
        recordRepository,
        fieldCreationSideEffectService,
        foreignTableLoaderService,
        eventBus,
        unitOfWork,
        createRecordMutationSpecResolver(tableRepository),
        undefined,
        createTableLimitPluginRunner(tableRepository)
      );

      const commandResult = CreateTableCommand.create({
        baseId,
        tableId,
        name: 'Self Link',
        fields: [
          { type: 'singleLineText', name: 'Name', id: lookupFieldId, isPrimary: true },
          {
            type: 'link',
            name: 'Self',
            options: {
              relationship: 'manyMany',
              foreignTableId: tableId,
              lookupFieldId,
            },
          },
        ],
        views: [{ type: 'grid' }],
      });
      commandResult._unsafeUnwrap();

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());

      const created = result._unsafeUnwrap().table;
      expect(created.id().toString()).toBe(tableId);
      const linkFields = created.getFields().filter((field) => field.type().toString() === 'link');
      expect(linkFields.length).toBeGreaterThan(0);

      const stored = tableRepository.inserted.find((table) => table.id().equals(created.id()));
      expect(stored).toBeDefined();
      if (!stored) return;
      expect(stored.getFields().filter((field) => field.type().toString() === 'link')).toHaveLength(
        2
      );
    });
  });
});
