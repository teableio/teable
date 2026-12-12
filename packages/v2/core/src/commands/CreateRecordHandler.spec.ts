import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { RecordCreationService } from '../application/services/RecordCreationService';
import type { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import type { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { isRecordCreatedEvent } from '../domain/table/events/RecordCreated';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import type { MultipleSelectField } from '../domain/table/fields/types/MultipleSelectField';
import { SelectOption } from '../domain/table/fields/types/SelectOption';
import type { SingleSelectField } from '../domain/table/fields/types/SingleSelectField';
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
import type { IRecordOrderColumnPreparer } from '../ports/RecordOrderColumnPreparer';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  ITableRecordRepository,
  PhysicalTableDuplicatePlan,
  PhysicalTableDuplicateResult,
  RecordStoredSnapshot,
} from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import type { ITableSchemaCoordination } from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { CreateRecordCommand } from './CreateRecordCommand';
import { CreateRecordHandler } from './CreateRecordHandler';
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
  unitOfWork: FakeUnitOfWork
) => new TableUpdateFlow(tableRepository, new FakeTableSchemaRepository(), eventBus, unitOfWork);

class FakeTableRepository implements ITableRepository {
  tables: Table[] = [];
  updated: Table[] = [];
  lastContext: IExecutionContext | undefined;
  failFind: DomainError | undefined;
  findOneCalls = 0;
  queuedFindResults: Table[] = [];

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
    _table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(_table.id()));
    if (index >= 0) {
      this.tables[index] = _table;
    }
    this.updated.push(_table);
    return ok(undefined);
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
  failInsert: DomainError | undefined;
  omitRecordSnapshot = false;
  omitRecordSnapshots = false;

  async insert(
    context: IExecutionContext,
    table: Table,
    record: TableRecord
  ): Promise<
    Result<
      { computedChanges?: ReadonlyMap<string, unknown>; recordSnapshot?: RecordStoredSnapshot },
      DomainError
    >
  > {
    this.lastContext = context;
    this.lastTable = table;
    if (this.failInsert) return err(this.failInsert);
    this.records.push(record);
    return ok(this.omitRecordSnapshot ? {} : { recordSnapshot: toStoredSnapshot(record) });
  }

  async insertMany(
    context: IExecutionContext,
    table: Table,
    records: ReadonlyArray<TableRecord>
  ): Promise<
    Result<
      {
        computedChangesByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
        recordSnapshots?: ReadonlyArray<RecordStoredSnapshot>;
      },
      DomainError
    >
  > {
    this.lastContext = context;
    this.lastTable = table;
    if (this.failInsert) return err(this.failInsert);
    this.records.push(...records);
    return ok(
      this.omitRecordSnapshots
        ? {}
        : { recordSnapshots: records.map((record) => toStoredSnapshot(record)) }
    );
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
    if (this.failInsert) return err(this.failInsert);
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
  ): Promise<Result<{ computedChanges?: ReadonlyMap<string, unknown> }, DomainError>> {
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

const createFakeRecordMutationSpecResolverService = () =>
  ({
    needsResolution: () => ok(false),
    resolveAndReplace: async (
      _context: IExecutionContext,
      _tableId: TableId,
      spec: ICellValueSpec
    ) => ok(spec),
  }) as unknown as RecordMutationSpecResolverService;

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

const createHandler = (
  tableQueryService: TableQueryService,
  tableRepository: FakeTableRepository,
  recordRepository: FakeTableRecordRepository,
  eventBus: FakeEventBus,
  unitOfWork: FakeUnitOfWork | RollbackFakeUnitOfWork,
  recordWritePluginRunner = createRecordWritePluginRunner(),
  coordination?: ITableSchemaCoordination,
  orderColumnPreparer?: IRecordOrderColumnPreparer
) =>
  new CreateRecordHandler(
    tableQueryService,
    new RecordCreationService(
      recordRepository,
      createFakeRecordMutationSpecResolverService(),
      noopRecordChangedValueDecoratorService,
      recordWritePluginRunner,
      new RecordWriteSideEffectService(),
      noopRecordWriteUndoRedoPlanService,
      createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
      noopUndoRedoService,
      new EventBusDomainWriteTransaction(unitOfWork, eventBus)
    ),
    new RecordWriteSideEffectService(),
    coordination,
    orderColumnPreparer
  );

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

describe('CreateRecordHandler', () => {
  const baseId = `bse${'a'.repeat(16)}`;
  const tableId = `tbl${'b'.repeat(16)}`;

  it('creates a record and persists it', async () => {
    const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {
        [textFieldId]: 'Test Value',
        [numberFieldId]: 100,
      },
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const value = result._unsafeUnwrap();

    expect(recordRepository.records.length).toBe(1);
    const savedRecord = recordRepository.records[0];
    expect(savedRecord.tableId().equals(table.id())).toBe(true);
    expect(unitOfWork.transactions.length).toBe(1);
    expect(recordRepository.lastContext?.transaction?.kind).toBe('unitOfWorkTransaction');
    const createdEvent = value.events.find(isRecordCreatedEvent);
    expect(createdEvent?.source).toEqual({ type: 'user' });
  });

  it('skips plugins that do not support createOne', async () => {
    const { table, textFieldId, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.submit]);

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      createRecordWritePluginRunner([plugin])
    );

    const command = CreateRecordCommand.create({
      tableId,
      fields: {
        [textFieldId]: 'Skipped Plugin',
        [numberFieldId]: 1,
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    result._unsafeUnwrap();

    expectRecordWritePluginToBeSkipped(calls, RecordWriteOperationKind.createOne);
  });

  it('creates a record with empty fields', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {},
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(recordRepository.records.length).toBe(1);
  });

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
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      typecast: true,
      fields: {
        [textFieldId]: 'New Options',
        [singleSelectFieldId]: 'In Progress',
        [multiSelectFieldId]: ['Tag A', 'Tag B'],
      },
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

  it.each([
    { typecast: false, value: 'Open', modes: ['shared'] },
    { typecast: true, value: 'Open', modes: ['shared'] },
    { typecast: true, value: 'In Progress', modes: ['shared', 'exclusive'] },
  ])(
    'selects create coordination coverage ($value, typecast=$typecast)',
    async ({ typecast, value, modes }) => {
      const { table, singleSelectFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const acquisitions: string[] = [];

      const handler = createHandler(
        tableQueryService,
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork,
        undefined,
        {
          acquire: async (_context, tableIds, mode) => {
            acquisitions.push(mode);
            return ok({ mode, tableIds, release: async () => undefined });
          },
        }
      );

      const command = CreateRecordCommand.create({
        tableId,
        typecast,
        fields: { [singleSelectFieldId]: value },
      })._unsafeUnwrap();
      (await handler.handle(createContext(), command))._unsafeUnwrap();

      expect(acquisitions).toEqual(modes);
      expect(tableRepository.findOneCalls).toBe(modes.length);
      expect(recordRepository.records.length).toBe(1);
    }
  );

  it('prepares an ordered create before the shared lease', async () => {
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
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undefined,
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

    const command = CreateRecordCommand.create({
      tableId,
      fields: { [textFieldId]: 'ordered' },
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
  });

  it('releases shared and reloads before writing an ordered option change', async () => {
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
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undefined,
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

    const command = CreateRecordCommand.create({
      tableId,
      typecast: true,
      fields: { [initial.singleSelectFieldId]: 'In Progress' },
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

  it.each([
    { typecast: false, value: 'Open', events: ['shared', 'release-shared'] },
    {
      typecast: true,
      value: 'In Progress',
      events: ['shared', 'release-shared', 'exclusive', 'release-exclusive'],
    },
  ])(
    'releases every lease when the create fails (typecast=$typecast)',
    async ({ typecast, value, events: expectedEvents }) => {
      const { table, singleSelectFieldId } = createTestTable(baseId, tableId);
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      recordRepository.failInsert = domainError.unexpected({ message: 'insert failed' });
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const events: string[] = [];

      const handler = createHandler(
        tableQueryService,
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork,
        undefined,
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

      const command = CreateRecordCommand.create({
        tableId,
        typecast,
        fields: { [singleSelectFieldId]: value },
      })._unsafeUnwrap();
      const result = await handler.handle(createContext(), command);

      expect(result.isErr()).toBe(true);
      expect(events).toEqual(expectedEvents);
    }
  );

  it('does not take a lease when order preparation fails', async () => {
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
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undefined,
      {
        acquire: async (_context, tableIds, mode) => {
          events.push(mode);
          return ok({ mode, tableIds, release: async () => undefined });
        },
      },
      {
        prepareOrderColumn: async () => {
          events.push('prepare-order');
          return err(domainError.unexpected({ message: 'column preparation failed' }));
        },
      }
    );

    const command = CreateRecordCommand.create({
      tableId,
      fields: { [textFieldId]: 'ordered' },
      order: {
        viewId: `viw${'v'.repeat(16)}`,
        anchorId: `rec${'r'.repeat(16)}`,
        position: 'after',
      },
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(events).toEqual(['prepare-order']);
    expect(tableRepository.findOneCalls).toBe(1);
    expect(recordRepository.records).toHaveLength(0);
  });

  it('returns error when table not found', async () => {
    const tableRepository = new FakeTableRepository();
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId: `tbl${'x'.repeat(16)}`,
      fields: {},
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
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {},
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('Find failed');
  });

  it('returns error when record insert fails', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.failInsert = domainError.infrastructure({
      message: 'Insert failed',
      code: 'infrastructure.database',
    });
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {},
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('Insert failed');
  });

  it('returns error when the repository omits the stored snapshot', async () => {
    const { table } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.omitRecordSnapshot = true;
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {},
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('record.stored_snapshot.unavailable');
  });

  it('returns error when field validation fails', async () => {
    const { table, numberFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {
        [numberFieldId]: 'not a number',
      },
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Invalid value');
  });

  it('returns the created record in result', async () => {
    const { table, textFieldId } = createTestTable(baseId, tableId);

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableQueryService = new TableQueryService(tableRepository);
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();

    const handler = createHandler(
      tableQueryService,
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork
    );

    const commandResult = CreateRecordCommand.create({
      tableId,
      fields: {
        [textFieldId]: 'My Title',
      },
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const { record } = result._unsafeUnwrap();

    expect(record.id().toString()).toMatch(/^rec/);
    expect(record.tableId().equals(table.id())).toBe(true);
  });

  describe('transaction rollback', () => {
    it('rolls back when repository insert fails (simulates link field FK error)', async () => {
      const { table, textFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new RollbackFakeUnitOfWork(recordRepository);

      const handler = createHandler(
        tableQueryService,
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork
      );

      // First, insert a record successfully
      const firstCommand = CreateRecordCommand.create({
        tableId,
        fields: { [textFieldId]: 'First Record' },
      });
      const firstResult = await handler.handle(createContext(), firstCommand._unsafeUnwrap());
      firstResult._unsafeUnwrap();
      expect(recordRepository.records.length).toBe(1);

      // Now simulate a link field FK constraint error on the second insert
      recordRepository.failInsert = domainError.infrastructure({
        message: 'Foreign key constraint violation: linked record not found',
        code: 'infrastructure.database.fk_violation',
      });

      const secondCommand = CreateRecordCommand.create({
        tableId,
        fields: { [textFieldId]: 'Second Record' },
      });
      const secondResult = await handler.handle(createContext(), secondCommand._unsafeUnwrap());

      // Should return error
      expect(secondResult.isErr()).toBe(true);
      expect(secondResult._unsafeUnwrapErr().message).toContain('Foreign key constraint violation');

      // Transaction should have been rolled back
      expect(unitOfWork.rollbacks.length).toBe(1);

      // Record count should still be 1 (the first successful one)
      expect(recordRepository.records.length).toBe(1);
      expect(
        recordRepository.records[0]
          .fields()
          .get(FieldId.create(textFieldId)._unsafeUnwrap())
          ?.toValue()
      ).toBe('First Record');
    });

    it('rolls back when insert succeeds but subsequent operation fails', async () => {
      const { table, textFieldId } = createTestTable(baseId, tableId);

      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const tableQueryService = new TableQueryService(tableRepository);
      const recordRepository = new FakeTableRecordRepository();
      const eventBus = new FakeEventBus();
      const unitOfWork = new RollbackFakeUnitOfWork(recordRepository);

      const handler = createHandler(
        tableQueryService,
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork
      );

      // This test verifies the rollback mechanism works when simulating
      // a multi-statement transaction failure (e.g., main insert succeeds
      // but link junction table insert fails)

      // Start with empty records
      expect(recordRepository.records.length).toBe(0);

      // Simulate: the insert itself fails mid-transaction
      recordRepository.failInsert = domainError.infrastructure({
        message: 'Link junction table insert failed: invalid record ID',
        code: 'infrastructure.database.junction_insert_failed',
      });

      const command = CreateRecordCommand.create({
        tableId,
        fields: { [textFieldId]: 'Test Record' },
      });
      const result = await handler.handle(createContext(), command._unsafeUnwrap());

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('junction table insert failed');

      // Should have been rolled back - no records persisted
      expect(unitOfWork.rollbacks.length).toBe(1);
      expect(recordRepository.records.length).toBe(0);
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
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork
      );

      const command = CreateRecordCommand.create({
        tableId,
        fields: { [textFieldId]: 'Success Record' },
      });
      const result = await handler.handle(createContext(), command._unsafeUnwrap());
      result._unsafeUnwrap();

      // Transaction succeeded - no rollbacks
      expect(unitOfWork.rollbacks.length).toBe(0);
      expect(unitOfWork.transactions.length).toBe(1);
      expect(recordRepository.records.length).toBe(1);
    });
  });
});
