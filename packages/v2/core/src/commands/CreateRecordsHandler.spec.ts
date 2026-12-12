import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { AttachmentValueResolverService } from '../application/services/AttachmentValueResolverService';
import { LinkTitleResolverService } from '../application/services/LinkTitleResolverService';
import { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import type { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import { TableDataSafetyLimitRecordWritePlugin } from '../application/services/TableDataSafetyLimitRecordWritePlugin';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type { UndoRedoStackService } from '../application/services/UndoRedoStackService';
import { UserValueResolverService } from '../application/services/UserValueResolverService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { FieldOptionsAdded } from '../domain/table/events/FieldOptionsAdded';
import { isRecordsBatchCreatedEvent } from '../domain/table/events/RecordsBatchCreated';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import type { MultipleSelectField } from '../domain/table/fields/types/MultipleSelectField';
import { SelectOption } from '../domain/table/fields/types/SelectOption';
import type { SingleSelectField } from '../domain/table/fields/types/SingleSelectField';
import { UserMultiplicity } from '../domain/table/fields/types/UserMultiplicity';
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
import type { IAttachmentLookupService } from '../ports/AttachmentLookupService';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import { EventBusDomainWriteTransaction } from '../ports/memory/EventBusDomainWriteTransaction';
import type { IRecordOrderCalculator } from '../ports/RecordOrderCalculator';
import type { IRecordOrderColumnPreparer } from '../ports/RecordOrderColumnPreparer';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRecordQueryRepository } from '../ports/TableRecordQueryRepository';
import type {
  BatchRecordMutationResult,
  ITableRecordRepository,
  InsertOptions,
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  RecordMutationResult,
  RecordActorAttribution,
  RecordStoredSnapshot,
} from '../ports/TableRecordRepository';
import type { ITableRepository, TableUpdatePersistResult } from '../ports/TableRepository';
import type { ITableSchemaCoordination } from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import type { IUserLookupService } from '../ports/UserLookupService';
import { CreateRecordsCommand } from './CreateRecordsCommand';
import { CreateRecordsHandler } from './CreateRecordsHandler';
import {
  createRecordWritePluginRunner,
  createTrackedRecordWritePlugin,
  expectRecordWritePluginToBeSkipped,
} from './recordWritePluginRunnerTestUtils';
import { createNoopUndoRedoStackService } from './undoRedoStackServiceTestUtils';

const createContext = (): IExecutionContext => {
  const actorIdResult = ActorId.create('system');
  return {
    operationAttribution: startOperationAttribution(),
    actorId: actorIdResult._unsafeUnwrap(),
  };
};

const createContextWithTableLimits = (
  tableLimits: NonNullable<IExecutionContext['config']>['tableLimits']
): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  config: { tableLimits },
});

const noopUndoRedoService = createNoopUndoRedoStackService();

const noopRecordWriteUndoRedoPlanService = {
  captureSelectOptionSideEffects: async () => ok({ undoCommands: [], redoCommands: [] }),
} as unknown as RecordWriteUndoRedoPlanService;

const noopRecordChangedValueDecoratorService = {
  decorateChangedFields: async (
    _table: Table,
    _recordId: string,
    changedFields?: ReadonlyMap<string, unknown>
  ) => ok(changedFields),
  decorateChangedFieldsByRecord: async (
    _table: Table,
    changedFieldsByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>
  ) => ok(changedFieldsByRecord),
};

const createTableUpdateFlow = (
  tableRepository: FakeTableRepository,
  eventBus: FakeEventBus,
  unitOfWork: IUnitOfWork
) => new TableUpdateFlow(tableRepository, new FakeTableSchemaRepository(), eventBus, unitOfWork);

const createHandler = (
  tableQueryService: TableQueryService,
  recordRepository: ITableRecordRepository,
  recordMutationSpecResolver: RecordMutationSpecResolverService,
  recordWritePluginRunner = createRecordWritePluginRunner(),
  tableUpdateFlow: TableUpdateFlow,
  eventBus: IEventBus,
  undoRedoStackService: UndoRedoStackService,
  unitOfWork: IUnitOfWork,
  coordination?: ITableSchemaCoordination,
  orderColumnPreparer?: IRecordOrderColumnPreparer,
  recordOrderCalculator?: IRecordOrderCalculator
) =>
  new CreateRecordsHandler(
    tableQueryService,
    recordRepository,
    recordMutationSpecResolver,
    noopRecordChangedValueDecoratorService,
    recordWritePluginRunner,
    new RecordWriteSideEffectService(),
    noopRecordWriteUndoRedoPlanService,
    tableUpdateFlow,
    new EventBusDomainWriteTransaction(unitOfWork, eventBus),
    undoRedoStackService,
    undefined,
    recordOrderCalculator,
    coordination,
    orderColumnPreparer
  );

class FakeTableRepository implements ITableRepository {
  tables: Table[] = [];
  updated: Table[] = [];
  lastContext: IExecutionContext | undefined;
  failFind: DomainError | undefined;
  findOneCalls = 0;
  queuedFindResults: Table[] = [];
  updateResult?: TableUpdatePersistResult;

  async insert(_context: IExecutionContext, table: Table) {
    this.tables.push(table);
    return ok(table);
  }

  async insertMany(_context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.tables.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    this.lastContext = context;
    this.findOneCalls++;
    if (this.failFind) return err(this.failFind);
    const queued = this.queuedFindResults.shift();
    if (queued) return ok(queued);
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    if (!match) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(match);
  }

  async find(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    _options?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    if (this.failFind) return err(this.failFind);
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<TableUpdatePersistResult | void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index >= 0) {
      this.tables[index] = table;
    }
    this.updated.push(table);
    return ok(this.updateResult);
  }

  /**
   * This fake keeps no soft-deleted table rows, so restore re-registers the
   * aggregate by id instead of failing on missing trash state.
   */
  async restore(_context: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index >= 0) {
      this.tables[index] = table;
    } else {
      this.tables.push(table);
    }
    return ok(undefined);
  }

  async delete(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  async ensureActorColumns(
    _context: IExecutionContext,
    _table: Table
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insert(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insertMany(
    _context: IExecutionContext,
    _tables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async update(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    return ok(table);
  }

  async delete(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  records: TableRecord[] = [];
  lastContext: IExecutionContext | undefined;
  lastTable: Table | undefined;
  lastInsertManyOptions: InsertOptions | undefined;
  failInsert: DomainError | undefined;
  failInsertMany: DomainError | undefined;
  omitRecordSnapshot = false;
  omitRecordSnapshots = false;
  recordActors?: RecordActorAttribution;

  async insert(
    context: IExecutionContext,
    table: Table,
    record: TableRecord
  ): Promise<Result<RecordMutationResult, DomainError>> {
    this.lastContext = context;
    this.lastTable = table;
    if (this.failInsert) return err(this.failInsert);
    this.records.push(record);
    return ok(this.omitRecordSnapshot ? {} : { recordSnapshot: toStoredSnapshot(record) });
  }

  async insertMany(
    context: IExecutionContext,
    table: Table,
    records: ReadonlyArray<TableRecord>,
    options?: InsertOptions
  ): Promise<Result<BatchRecordMutationResult, DomainError>> {
    this.lastContext = context;
    this.lastTable = table;
    this.lastInsertManyOptions = options;
    if (this.failInsertMany) return err(this.failInsertMany);
    this.records.push(...records);
    return ok({
      ...(this.omitRecordSnapshots
        ? {}
        : { recordSnapshots: records.map((record) => toStoredSnapshot(record)) }),
      ...(this.recordActors
        ? {
            recordActorsByRecord: new Map(
              records.map((record) => [record.id().toString(), this.recordActors!])
            ),
          }
        : {}),
    });
  }

  async duplicatePhysicalRows(
    _context: IExecutionContext,
    _plan: PhysicalTableDuplicatePlan,
    _targetTable: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    return err(
      domainError.unexpected({ message: 'duplicatePhysicalRows is not modelled by this fake' })
    );
  }

  async insertManyStream(
    context: IExecutionContext,
    table: Table,
    batches: Iterable<ReadonlyArray<TableRecord>>,
    options?: {
      onBatchInserted?: (info: {
        batchIndex: number;
        insertedCount: number;
        totalInserted: number;
      }) => void;
    }
  ): Promise<Result<{ totalInserted: number }, DomainError>> {
    this.lastContext = context;
    this.lastTable = table;
    if (this.failInsertMany) return err(this.failInsertMany);
    let totalInserted = 0;
    let batchIndex = 0;
    for (const batch of batches) {
      this.records.push(...batch);
      totalInserted += batch.length;
      options?.onBatchInserted?.({ batchIndex, insertedCount: batch.length, totalInserted });
      batchIndex++;
    }
    return ok({ totalInserted });
  }

  async updateOne(
    _context: IExecutionContext,
    _table: Table,
    _recordId: RecordId,
    _mutateSpec: ICellValueSpec
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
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

  async deleteManyStream(): Promise<Result<{ totalDeleted: number }, DomainError>> {
    return ok({ totalDeleted: 0 });
  }
}

const toStoredSnapshot = (record: TableRecord): RecordStoredSnapshot => {
  const fields: Record<string, unknown> = {};
  for (const entry of record.fields().entries()) {
    fields[entry.fieldId.toString()] = entry.value.toValue();
  }

  return {
    recordId: record.id().toString(),
    fields,
  };
};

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
  rollbacks: IExecutionContext[] = [];

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    this.transactions.push(transactionContext);
    const result = await work(transactionContext);
    if (result.isErr()) {
      this.rollbacks.push(transactionContext);
    }
    return result;
  }
}

/**
 * A FakeUnitOfWork that simulates real rollback behavior:
 * - On error, rolls back by restoring the record repository state.
 */
class RollbackFakeUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];
  rollbacks: IExecutionContext[] = [];
  private recordRepository: FakeTableRecordRepository;

  constructor(recordRepository: FakeTableRecordRepository) {
    this.recordRepository = recordRepository;
  }

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    this.transactions.push(transactionContext);

    // Snapshot before transaction
    const snapshotRecords = [...this.recordRepository.records];

    const result = await work(transactionContext);
    if (result.isErr()) {
      // Rollback: restore the snapshot
      this.rollbacks.push(transactionContext);
      this.recordRepository.records = snapshotRecords;
    }
    return result;
  }
}

const createNativeRecordMutationSpecResolver = (
  tableRepository: ITableRepository,
  lookups: {
    findRecords?: ITableRecordQueryRepository['find'];
    userLookupService?: IUserLookupService;
  } = {}
) => {
  const recordQueryRepository: ITableRecordQueryRepository = {
    find:
      lookups.findRecords ??
      (async () => {
        throw new Error('Unexpected link-title query in native bulk-create fixture');
      }),
    findOne: async () => {
      throw new Error('Unexpected link-record query in native bulk-create fixture');
    },
    findStream: () => {
      throw new Error('Unexpected link-record stream in native bulk-create fixture');
    },
  };
  const attachmentLookupService: IAttachmentLookupService = {
    listAttachmentsByTokens: async () => {
      throw new Error('Unexpected attachment-token lookup in native bulk-create fixture');
    },
    listAttachmentsByAttachmentIds: async () => {
      throw new Error('Unexpected attachment-id lookup in native bulk-create fixture');
    },
  };
  const userLookupService: IUserLookupService = {
    listTableUsersByIdentifiers: async () => {
      throw new Error('Unexpected user-identifier lookup in native bulk-create fixture');
    },
    listUsersByIdentityPairs: async () => {
      throw new Error('Unexpected user-identity lookup in native bulk-create fixture');
    },
    listUsersByIds: async () => {
      throw new Error('Unexpected user-id lookup in native bulk-create fixture');
    },
    ...lookups.userLookupService,
  };
  return new RecordMutationSpecResolverService(
    new LinkTitleResolverService(tableRepository, recordQueryRepository),
    new AttachmentValueResolverService(attachmentLookupService),
    new UserValueResolverService(userLookupService)
  );
};

const createTestTable = (baseId: string, tableId: string) => {
  const baseIdResult = BaseId.create(baseId);
  const tableIdResult = TableId.create(tableId);
  const tableNameResult = TableName.create('Test Table');
  const textFieldId = FieldId.create(`fld${'t'.repeat(16)}`);
  const numberFieldId = FieldId.create(`fld${'n'.repeat(16)}`);
  const singleSelectFieldId = FieldId.create(`fld${'s'.repeat(16)}`);
  const multiSelectFieldId = FieldId.create(`fld${'m'.repeat(16)}`);
  const openOption = SelectOption.create({ name: 'Open', color: 'blue' })._unsafeUnwrap();
  const tagOption = SelectOption.create({ name: 'Tag A', color: 'green' })._unsafeUnwrap();

  const builder = Table.builder()
    .withId(tableIdResult._unsafeUnwrap())
    .withBaseId(baseIdResult._unsafeUnwrap())
    .withName(tableNameResult._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(textFieldId._unsafeUnwrap())
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .number()
    .withId(numberFieldId._unsafeUnwrap())
    .withName(FieldName.create('Amount')._unsafeUnwrap())
    .done();
  builder
    .field()
    .singleSelect()
    .withId(singleSelectFieldId._unsafeUnwrap())
    .withName(FieldName.create('Status')._unsafeUnwrap())
    .withOptions([openOption])
    .done();
  builder
    .field()
    .multipleSelect()
    .withId(multiSelectFieldId._unsafeUnwrap())
    .withName(FieldName.create('Tags')._unsafeUnwrap())
    .withOptions([tagOption])
    .done();
  builder.view().defaultGrid().done();

  return {
    table: builder.build()._unsafeUnwrap(),
    textFieldId: textFieldId._unsafeUnwrap().toString(),
    numberFieldId: numberFieldId._unsafeUnwrap().toString(),
    singleSelectFieldId: singleSelectFieldId._unsafeUnwrap().toString(),
    multiSelectFieldId: multiSelectFieldId._unsafeUnwrap().toString(),
  };
};

describe('CreateRecordsHandler', () => {
  const baseId = `bse${'a'.repeat(16)}`;
  const tableId = `tbl${'b'.repeat(16)}`;

  it('creates multiple records and persists them', async () => {
    const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const actors: RecordActorAttribution = {
      createdByActorType: 'appUser',
      createdByActorId: 'apu_created',
      lastModifiedByActorType: 'appUser',
      lastModifiedByActorId: 'apu_created',
    };
    recordRepository.recordActors = actors;
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [
        {
          fields: {
            [textFieldId]: 'First Record',
            [numberFieldId]: 100,
          },
        },
        {
          fields: {
            [textFieldId]: 'Second Record',
            [numberFieldId]: 200,
          },
        },
        {
          fields: {
            [textFieldId]: 'Third Record',
            [numberFieldId]: 300,
          },
        },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(recordRepository.records.length).toBe(3);
    expect(unitOfWork.transactions.length).toBe(1);
    expect(recordRepository.lastContext?.transaction?.kind).toBe('unitOfWorkTransaction');
    expect(result._unsafeUnwrap().recordActorsByRecord?.size).toBe(3);
    for (const record of result._unsafeUnwrap().records) {
      expect(result._unsafeUnwrap().recordActorsByRecord?.get(record.id().toString())).toEqual(
        actors
      );
    }

    // Verify all records belong to the table
    for (const record of recordRepository.records) {
      expect(record.tableId().equals(table.id())).toBe(true);
    }
  });

  it('rejects record mutations with too many records', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner([new TableDataSafetyLimitRecordWritePlugin()]),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'First' } }, { fields: { [textFieldId]: 'Second' } }],
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContextWithTableLimits({ recordValues: { maxRecordsPerMutation: 1 } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.records_per_mutation_max');
    expect(recordRepository.records).toHaveLength(0);
  });

  it('allows record mutations at the configured record count boundary', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner([new TableDataSafetyLimitRecordWritePlugin()]),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'First' } }, { fields: { [textFieldId]: 'Second' } }],
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContextWithTableLimits({ recordValues: { maxRecordsPerMutation: 2 } }),
      command
    );

    expect(result.isOk()).toBe(true);
    expect(recordRepository.records).toHaveLength(2);
  });

  it('rejects record mutations with oversized cell values', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner([new TableDataSafetyLimitRecordWritePlugin()]),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'oversized' } }],
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContextWithTableLimits({ recordValues: { maxCellValueBytes: 4 } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.cell_value_max_bytes');
    expect(recordRepository.records).toHaveLength(0);
  });

  it('rejects record mutations whose serialized field values exceed the configured byte limit', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner([new TableDataSafetyLimitRecordWritePlugin()]),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'oversized-record' } }],
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContextWithTableLimits({
        recordValues: { maxCellValueBytes: 1_000, maxRecordFieldsBytes: 4 },
      }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.record_fields_max_bytes');
    expect(recordRepository.records).toHaveLength(0);
  });

  it('skips plugins that do not support createMany', async () => {
    const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.createOne]);

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner([plugin]),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [
        {
          fields: {
            [textFieldId]: 'First',
            [numberFieldId]: 1,
          },
        },
        {
          fields: {
            [textFieldId]: 'Second',
            [numberFieldId]: 2,
          },
        },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle({ ...createContext(), requestId: 'req-123' }, command);
    result._unsafeUnwrap();

    expectRecordWritePluginToBeSkipped(calls, RecordWriteOperationKind.createMany);
  });

  it('creates a single record via records array', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [
        {
          fields: {
            [textFieldId]: 'Single Record',
          },
        },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(recordRepository.records.length).toBe(1);
  });

  it('creates records with empty fields', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: {} }, { fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(recordRepository.records.length).toBe(2);
  });

  it('aggregates record created events with operation orchestration metadata', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'A' } }, { fields: { [textFieldId]: 'B' } }],
    })._unsafeUnwrap();

    const result = await handler.handle({ ...createContext(), requestId: 'req-123' }, command);
    result._unsafeUnwrap();

    const publishedBatchEvent = eventBus.published.find(isRecordsBatchCreatedEvent);

    expect(publishedBatchEvent?.orchestration).toEqual({
      operationId: 'req-123',
      groupId: 'req-123',
      totalRecordCount: 2,
      totalChunkCount: 1,
      chunkIndex: 0,
      scope: 'operation',
    });
    expect(recordRepository.lastInsertManyOptions?.orchestration).toEqual({
      operationId: 'req-123',
      groupId: 'req-123',
      totalRecordCount: 2,
      totalChunkCount: 1,
      chunkIndex: 0,
      scope: 'operation',
    });
  });

  it('publishes batch created events with an explicit recordDuplicate source', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const command = CreateRecordsCommand.create(
      {
        tableId,
        records: [{ fields: { [textFieldId]: 'A' } }, { fields: { [textFieldId]: 'B' } }],
      },
      { source: { type: 'recordDuplicate' } }
    )._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    result._unsafeUnwrap();

    const publishedBatchEvent = eventBus.published.find(isRecordsBatchCreatedEvent);
    expect(publishedBatchEvent?.source).toEqual({ type: 'recordDuplicate' });
  });

  it('returns error when table not found', async () => {
    const tableRepository = new FakeTableRepository();
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId: `tbl${'x'.repeat(16)}`,
      records: [{ fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('not found');
  });

  it('returns error when repository find fails', async () => {
    const tableRepository = new FakeTableRepository();
    tableRepository.failFind = domainError.unexpected({ message: 'Find failed' });
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('Find failed');
  });

  it('returns error when insertMany fails', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.failInsertMany = domainError.infrastructure({
      message: 'InsertMany failed',
      code: 'infrastructure.database',
    });
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: {} }, { fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('InsertMany failed');
  });

  it('returns error when the repository omits stored snapshots', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.omitRecordSnapshots = true;
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('record.stored_snapshot.unavailable');
  });

  it('returns error when field validation fails for any record', async () => {
    const { table, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    // Second record has invalid number value
    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [
        { fields: { [numberFieldId]: 100 } },
        { fields: { [numberFieldId]: 'not a number' } }, // Invalid
        { fields: { [numberFieldId]: 300 } },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Invalid value');
  });

  it('returns all created records in result', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [
        { fields: { [textFieldId]: 'Record A' } },
        { fields: { [textFieldId]: 'Record B' } },
      ],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const { records } = result._unsafeUnwrap();

    expect(records.length).toBe(2);
    for (const record of records) {
      expect(record.id().toString()).toMatch(/^rec/);
      expect(record.tableId().equals(table.id())).toBe(true);
    }
  });

  it('generates unique IDs for each record', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );

    const commandResult = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: {} }, { fields: {} }, { fields: {} }, { fields: {} }, { fields: {} }],
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const { records } = result._unsafeUnwrap();

    const ids = new Set(records.map((r) => r.id().toString()));
    expect(ids.size).toBe(5); // All IDs should be unique
  });

  describe('transaction rollback', () => {
    it('rolls back when insertMany fails', async () => {
      const { table, textFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new RollbackFakeUnitOfWork(recordRepository);

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      // First, insert records successfully
      const firstCommand = CreateRecordsCommand.create({
        tableId,
        records: [{ fields: { [textFieldId]: 'First Batch Record' } }],
      });
      const firstResult = await handler.handle(createContext(), firstCommand._unsafeUnwrap());
      firstResult._unsafeUnwrap();
      expect(recordRepository.records.length).toBe(1);

      // Now simulate insertMany failure on second batch
      recordRepository.failInsertMany = domainError.infrastructure({
        message: 'Batch insert failed: FK constraint violation',
        code: 'infrastructure.database.batch_insert_failed',
      });

      const secondCommand = CreateRecordsCommand.create({
        tableId,
        records: [
          { fields: { [textFieldId]: 'Second Batch Record 1' } },
          { fields: { [textFieldId]: 'Second Batch Record 2' } },
        ],
      });
      const secondResult = await handler.handle(createContext(), secondCommand._unsafeUnwrap());

      // Should return error
      expect(secondResult.isErr()).toBe(true);
      expect(secondResult._unsafeUnwrapErr().message).toContain('Batch insert failed');

      // Transaction should have been rolled back
      expect(unitOfWork.rollbacks.length).toBe(1);

      // Record count should still be 1 (the first successful batch)
      expect(recordRepository.records.length).toBe(1);
    });

    it('does not roll back when transaction succeeds', async () => {
      const { table, textFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new RollbackFakeUnitOfWork(recordRepository);

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      const command = CreateRecordsCommand.create({
        tableId,
        records: [
          { fields: { [textFieldId]: 'Success Record 1' } },
          { fields: { [textFieldId]: 'Success Record 2' } },
        ],
      });
      const result = await handler.handle(createContext(), command._unsafeUnwrap());
      result._unsafeUnwrap();

      // Transaction succeeded - no rollbacks
      expect(unitOfWork.rollbacks.length).toBe(0);
      expect(unitOfWork.transactions.length).toBe(1);
      expect(recordRepository.records.length).toBe(2);
    });
  });

  describe('field key mapping', () => {
    it('returns fieldKeyMapping using fieldId when input uses fieldId', async () => {
      const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      const commandResult = CreateRecordsCommand.create({
        tableId,
        records: [
          {
            fields: {
              [textFieldId]: 'Test Record',
              [numberFieldId]: 100,
            },
          },
        ],
      });

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
      const { fieldKeyMapping } = result._unsafeUnwrap();

      // fieldKeyMapping should map fieldId -> original input key (which is fieldId)
      expect(fieldKeyMapping.get(textFieldId)).toBe(textFieldId);
      expect(fieldKeyMapping.get(numberFieldId)).toBe(numberFieldId);
    });

    it('returns fieldKeyMapping using fieldName when input uses fieldName', async () => {
      const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      // Use fieldName as key instead of fieldId
      const commandResult = CreateRecordsCommand.create({
        tableId,
        records: [
          {
            fields: {
              Title: 'Test Record',
              Amount: 100,
            },
          },
        ],
      });

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
      const { fieldKeyMapping } = result._unsafeUnwrap();

      // fieldKeyMapping should map fieldId -> original input key (which is fieldName)
      expect(fieldKeyMapping.get(textFieldId)).toBe('Title');
      expect(fieldKeyMapping.get(numberFieldId)).toBe('Amount');
    });

    it('returns fieldKeyMapping with mixed keys', async () => {
      const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      // Mix fieldId and fieldName
      const commandResult = CreateRecordsCommand.create({
        tableId,
        records: [
          {
            fields: {
              Title: 'Test Record', // Use fieldName
              [numberFieldId]: 100, // Use fieldId
            },
          },
        ],
      });

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
      const { fieldKeyMapping } = result._unsafeUnwrap();

      // fieldKeyMapping should preserve original input keys
      expect(fieldKeyMapping.get(textFieldId)).toBe('Title');
      expect(fieldKeyMapping.get(numberFieldId)).toBe(numberFieldId);
    });

    it('returns error when field key is not found', async () => {
      const { table, textFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      const commandResult = CreateRecordsCommand.create({
        tableId,
        records: [
          {
            fields: {
              [textFieldId]: 'Valid',
              UnknownField: 'Should fail',
            },
          },
        ],
      });

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().code).toBe('field.not_found');
    });
  });

  it('resolves structured user values with typecast disabled', async () => {
    const userFieldId = FieldId.create(`fld${'u'.repeat(16)}`)._unsafeUnwrap();
    const builder = Table.builder()
      .withId(TableId.create(tableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Sources')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .user()
      .withId(userFieldId)
      .withName(FieldName.create('Assignee')._unsafeUnwrap())
      .withMultiplicity(UserMultiplicity.single())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const userId = 'usr-1';
    const resolver = createNativeRecordMutationSpecResolver(tableRepository, {
      userLookupService: {
        listTableUsersByIdentifiers: async (lookupTableId, identifiers) => {
          expect(lookupTableId).toBe(tableId);
          expect(identifiers).toEqual([userId]);
          return ok([{ id: userId, name: 'Alice', email: 'alice@example.com' }]);
        },
        listUsersByIds: async (ids) => {
          expect(ids).toEqual([]);
          return ok([]);
        },
        listUsersByIdentityPairs: async (pairs) => {
          expect(pairs).toEqual([]);
          return ok([]);
        },
      },
    });
    const handler = createHandler(
      new TableQueryService(tableRepository),
      recordRepository,
      resolver,
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork
    );
    const userKey = userFieldId.toString();
    const command = CreateRecordsCommand.create({
      tableId,
      typecast: false,
      records: [{ fields: { [userKey]: { id: userId } } }],
    })._unsafeUnwrap();

    (await handler.handle(createContext(), command))._unsafeUnwrap();

    expect(recordRepository.records.map(toStoredSnapshot)).toMatchObject([
      { fields: { [userKey]: { id: userId, title: 'Alice' } } },
    ]);
  });

  describe('typecast', () => {
    it('auto creates select options when typecast is enabled', async () => {
      const { table, textFieldId, singleSelectFieldId, multiSelectFieldId } = createTestTable(
        baseId,
        tableId
      );

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      const commandResult = CreateRecordsCommand.create({
        tableId,
        typecast: true,
        records: [
          {
            fields: {
              [textFieldId]: 'Option Seed',
              [singleSelectFieldId]: 'In Progress',
              [multiSelectFieldId]: ['Tag A', 'Tag B'],
            },
          },
        ],
      });

      const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
      result._unsafeUnwrap();

      expect(tableRepository.updated.length).toBe(1);
      const updatedTable = tableRepository.updated[0];
      if (!updatedTable) {
        throw new Error('Expected updated table');
      }

      const singleField = updatedTable
        .getField((field) => field.id().toString() === singleSelectFieldId)
        ._unsafeUnwrap() as SingleSelectField;
      const singleNames = singleField.selectOptions().map((option) => option.name().toString());
      expect(singleNames).toContain('In Progress');

      const multiField = updatedTable
        .getField((field) => field.id().toString() === multiSelectFieldId)
        ._unsafeUnwrap() as MultipleSelectField;
      const multiNames = multiField.selectOptions().map((option) => option.name().toString());
      expect(multiNames).toContain('Tag B');
    });

    it('creates records without auto-created select options whose names exceed the configured limit', async () => {
      const { table, textFieldId, singleSelectFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();

      const handler = createHandler(
        tableQueryService,
        recordRepository,
        createNativeRecordMutationSpecResolver(tableRepository),
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );

      const longChoiceName = 'A'.repeat(101);
      const commandResult = CreateRecordsCommand.create({
        tableId,
        typecast: true,
        records: [
          {
            fields: {
              [textFieldId]: 'Option Seed',
              [singleSelectFieldId]: longChoiceName,
            },
          },
        ],
      });

      const result = await handler.handle(
        createContextWithTableLimits({ fieldOptions: { maxSelectChoiceNameLength: 100 } }),
        commandResult._unsafeUnwrap()
      );

      expect(result.isOk()).toBe(true);
      expect(recordRepository.records).toHaveLength(1);
      expect(tableRepository.updated).toHaveLength(0);
    });

    it('reads distinct foreign record IDs once across a batch of link strings', async () => {
      const { table: foreignTable } = createTestTable(baseId, `tbl${'f'.repeat(16)}`);
      const titleFieldId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
      const linkFieldId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
      const builder = Table.builder()
        .withId(TableId.create(tableId)._unsafeUnwrap())
        .withBaseId(foreignTable.baseId())
        .withName(TableName.create('Sources')._unsafeUnwrap());
      builder
        .field()
        .singleLineText()
        .withId(titleFieldId)
        .withName(FieldName.create('Title')._unsafeUnwrap())
        .primary()
        .done();
      builder
        .field()
        .link()
        .withId(linkFieldId)
        .withName(FieldName.create('Target')._unsafeUnwrap())
        .withConfig(
          LinkFieldConfig.create({
            relationship: 'manyOne',
            foreignTableId: foreignTable.id().toString(),
            lookupFieldId: foreignTable.primaryFieldId().toString(),
            isOneWay: true,
          })._unsafeUnwrap()
        )
        .done();
      builder.view().defaultGrid().done();
      const table = builder.build()._unsafeUnwrap();

      const firstId = `rec${'a'.repeat(16)}`;
      const secondId = `rec${'b'.repeat(16)}`;
      const targetTitles = new Map([
        [firstId, 'Alpha'],
        [secondId, 'Beta'],
      ]);
      const idReads: string[][] = [];
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table, foreignTable);
      const resolver = createNativeRecordMutationSpecResolver(tableRepository, {
        findRecords: async (_context, queriedTable, spec) => {
          expect(queriedTable).toBe(foreignTable);
          if (!(spec instanceof RecordByIdsSpec)) throw new Error('Expected a foreign ID query');
          const ids = spec.recordIds().map(String);
          idReads.push(ids);
          const records = ids
            .filter((id) => targetTitles.has(id))
            .map((id) => ({
              id,
              fields: { [foreignTable.primaryFieldId().toString()]: targetTitles.get(id) },
              version: 1,
              createdByActorType: null,
              createdByActorId: null,
              lastModifiedByActorType: null,
              lastModifiedByActorId: null,
            }));
          return ok({ records, total: records.length });
        },
      });
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const handler = createHandler(
        new TableQueryService(tableRepository),
        recordRepository,
        resolver,
        createRecordWritePluginRunner(),
        createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
        eventBus,
        noopUndoRedoService,
        unitOfWork
      );
      const titleKey = titleFieldId.toString();
      const linkKey = linkFieldId.toString();
      const directLink = { id: firstId, title: 'Supplied title' };
      const command = CreateRecordsCommand.create({
        tableId,
        typecast: true,
        records: [
          { fields: { [titleKey]: 'First', [linkKey]: firstId } },
          { fields: { [titleKey]: 'Direct', [linkKey]: directLink } },
          { fields: { [titleKey]: 'Second', [linkKey]: secondId } },
          { fields: { [titleKey]: 'Repeated', [linkKey]: firstId } },
        ],
      })._unsafeUnwrap();

      const { records } = (await handler.handle(createContext(), command))._unsafeUnwrap();

      expect(idReads).toEqual([[firstId, secondId]]);
      expect(recordRepository.records).toEqual(records);
      expect(records.map((record) => toStoredSnapshot(record).fields)).toEqual([
        { [titleKey]: 'First', [linkKey]: { id: firstId, title: 'Alpha' } },
        { [titleKey]: 'Direct', [linkKey]: directLink },
        { [titleKey]: 'Second', [linkKey]: { id: secondId, title: 'Beta' } },
        { [titleKey]: 'Repeated', [linkKey]: { id: firstId, title: 'Alpha' } },
      ]);
    });
  });

  it('prepares an ordered bulk create before the shared lease', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const events: string[] = [];

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork,
      {
        acquire: async (_context, tableIds, mode) => {
          events.push(mode);
          return ok({
            mode,
            tableIds,
            release: async () => {
              events.push(`release-${mode}`);
            },
          });
        },
      },
      {
        prepareOrderColumn: async () => {
          events.push('prepare-order');
          return ok(true);
        },
      }
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'a' } }, { fields: { [textFieldId]: 'b' } }],
      order: {
        viewId: `viw${'v'.repeat(16)}`,
        anchorId: `rec${'r'.repeat(16)}`,
        position: 'after',
      },
    })._unsafeUnwrap();
    (await handler.handle(createContext(), command))._unsafeUnwrap();

    expect(events).toEqual(['prepare-order', 'shared', 'release-shared']);
    expect(tableRepository.findOneCalls).toBe(2);
    expect(recordRepository.lastTable).toBe(table);
    expect(recordRepository.lastInsertManyOptions?.order).toBeDefined();
    expect(recordRepository.records).toHaveLength(2);
  });

  it('keeps legacy order preparation when the preparer does not own the column', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);
    const leases: string[] = [];
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const calculated: string[] = [];

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork,
      {
        acquire: async (_context, tableIds, mode) => {
          leases.push(mode);
          return ok({ mode, tableIds, release: async () => undefined });
        },
      },
      { prepareOrderColumn: async () => ok(false) },
      {
        calculateOrders: async () => {
          calculated.push('legacy');
          return ok([1, 2]);
        },
      }
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'a' } }, { fields: { [textFieldId]: 'b' } }],
      order: {
        viewId: `viw${'v'.repeat(16)}`,
        anchorId: `rec${'r'.repeat(16)}`,
        position: 'after',
      },
    })._unsafeUnwrap();
    (await handler.handle(createContext(), command))._unsafeUnwrap();

    expect(leases).toEqual([]);
    expect(calculated).toEqual(['legacy']);
  });

  it('releases shared and reloads before an ordered bulk option change', async () => {
    const initial = createTestTable(baseId, tableId);
    const reloaded = createTestTable(baseId, tableId);
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(initial.table);
    tableRepository.queuedFindResults.push(initial.table, reloaded.table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const events: string[] = [];

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork,
      {
        acquire: async (_context, tableIds, mode) => {
          events.push(mode);
          return ok({
            mode,
            tableIds,
            release: async () => {
              events.push(`release-${mode}`);
            },
          });
        },
      },
      {
        prepareOrderColumn: async () => {
          events.push('prepare-order');
          return ok(true);
        },
      }
    );

    const command = CreateRecordsCommand.create({
      tableId,
      typecast: true,
      records: [{ fields: { [initial.singleSelectFieldId]: 'In Progress' } }],
      order: {
        viewId: `viw${'v'.repeat(16)}`,
        anchorId: `rec${'r'.repeat(16)}`,
        position: 'after',
      },
    })._unsafeUnwrap();
    (await handler.handle(createContext(), command))._unsafeUnwrap();

    expect(events).toEqual([
      'prepare-order',
      'shared',
      'release-shared',
      'exclusive',
      'release-exclusive',
    ]);
    expect(tableRepository.findOneCalls).toBe(3);
    expect(recordRepository.records).toHaveLength(1);
    const updated = tableRepository.updated[0];
    expect(updated).toBeDefined();
    const statusField = updated
      .getField((field) => field.id().toString() === initial.singleSelectFieldId)
      ._unsafeUnwrap() as SingleSelectField;
    expect(statusField.selectOptions().map((option) => option.name().toString())).toContain(
      'In Progress'
    );
  });

  it('widens bulk create probe errors to exclusive and releases both leases', async () => {
    const { table } = createTestTable(baseId, tableId);
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const events: string[] = [];

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork,
      {
        acquire: async (_context, tableIds, mode) => {
          events.push(mode);
          return ok({
            mode,
            tableIds,
            release: async () => {
              events.push(`release-${mode}`);
            },
          });
        },
      }
    );

    const command = CreateRecordsCommand.create({
      tableId,
      fieldKeyType: 'name',
      typecast: true,
      records: [{ fields: { Status: 'In Progress' } }, { fields: { Missing: 'value' } }],
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(events).toEqual(['shared', 'release-shared', 'exclusive', 'release-exclusive']);
    expect(tableRepository.findOneCalls).toBe(2);
    expect(recordRepository.lastInsertManyOptions).toBeUndefined();
  });

  it('releases the shared lease when a bulk create write fails', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.failInsertMany = domainError.unexpected({ message: 'insert failed' });
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const events: string[] = [];

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      eventBus,
      noopUndoRedoService,
      unitOfWork,
      {
        acquire: async (_context, tableIds, mode) => {
          events.push(mode);
          return ok({
            mode,
            tableIds,
            release: async () => {
              events.push(`release-${mode}`);
            },
          });
        },
      }
    );

    const command = CreateRecordsCommand.create({
      tableId,
      records: [{ fields: { [textFieldId]: 'a' } }],
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(events).toEqual(['shared', 'release-shared']);
    expect(tableRepository.findOneCalls).toBe(1);
  });

  it('re-emits batch and side-effect events when DomainWriteTransaction retries after COMMIT-time abort', async () => {
    const { table, singleSelectFieldId, textFieldId } = createTestTable(baseId, tableId);
    const tableRepository = new FakeTableRepository();
    tableRepository.updateResult = {
      fieldVersionChanges: [{ fieldId: singleSelectFieldId, oldVersion: 7, newVersion: 8 }],
    };
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();

    // Simulate a transaction manager whose Attempt 1 fails AFTER the work callback
    // has already drained table.pullDomainEvents() (i.e. a COMMIT-time 40001/40P01).
    let attempts = 0;
    const commitRetryUnitOfWork: IUnitOfWork = {
      async withTransaction<T>(
        context: IExecutionContext,
        work: UnitOfWorkOperation<T>
      ): Promise<Result<T, DomainError>> {
        if (context.transaction) {
          return work(context);
        }
        while (true) {
          attempts += 1;
          const afterRollbackHandlers: Array<() => Promise<void> | void> = [];
          const afterCommitHandlers: Array<() => Promise<void> | void> = [];
          const transaction: IUnitOfWorkTransaction = {
            kind: 'unitOfWorkTransaction',
            scope: 'data',
            afterCommit(fn) {
              afterCommitHandlers.push(fn);
            },
            afterRollback(fn) {
              afterRollbackHandlers.push(fn);
            },
          };
          const workResult = await work({ ...context, transaction });
          if (attempts === 1) {
            for (const fn of afterRollbackHandlers) {
              await fn();
            }
            continue;
          }
          if (workResult.isOk()) {
            for (const fn of afterCommitHandlers) {
              await fn();
            }
          }
          return workResult;
        }
      },
    };

    const handler = createHandler(
      tableQueryService,
      recordRepository,
      createNativeRecordMutationSpecResolver(tableRepository),
      createRecordWritePluginRunner(),
      createTableUpdateFlow(tableRepository, eventBus, commitRetryUnitOfWork),
      eventBus,
      noopUndoRedoService,
      commitRetryUnitOfWork
    );

    const command = CreateRecordsCommand.create({
      tableId,
      typecast: true,
      records: [
        {
          fields: {
            [textFieldId]: 'Committed after retry 1',
            [singleSelectFieldId]: 'Retry Choice',
          },
        },
        {
          fields: {
            [textFieldId]: 'Committed after retry 2',
            [singleSelectFieldId]: 'Retry Choice',
          },
        },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(attempts).toBe(2);
    const value = result._unsafeUnwrap();
    expect(value.events.some(isRecordsBatchCreatedEvent)).toBe(true);
    expect(eventBus.published.filter(isRecordsBatchCreatedEvent)).toHaveLength(1);
    const optionEvents = eventBus.published.filter((event) => event instanceof FieldOptionsAdded);
    expect(optionEvents).toEqual([expect.objectContaining({ oldVersion: 7, newVersion: 8 })]);
    expect(value.events.filter((event) => event instanceof FieldOptionsAdded)).toEqual(
      optionEvents
    );
  });
});
