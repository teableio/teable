import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { FieldConversionPreparationService } from '../application/services/FieldConversionPreparationService';
import type { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import type { FieldUpdateSideEffectService } from '../application/services/FieldUpdateSideEffectService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableDataSafetyLimitFieldOperationPlugin } from '../application/services/TableDataSafetyLimitFieldOperationPlugin';
import { TableFieldLimitFieldOperationPlugin } from '../application/services/TableFieldLimitFieldOperationPlugin';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type { UndoRedoStackService } from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { FieldUpdated } from '../domain/table/events/FieldUpdated';
import { TableProvisionReady } from '../domain/table/events/TableProvisionReady';
import { DbFieldName } from '../domain/table/fields/DbFieldName';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import { SelectOption } from '../domain/table/fields/types/SelectOption';
import { SingleLineTextField } from '../domain/table/fields/types/SingleLineTextField';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TABLE_FIELD_LIMIT_ERROR_CODE } from '../domain/table/TableFieldLimit';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { IComputedFieldBackfillService } from '../ports/ComputedFieldBackfillService';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRepository, TableUpdatePersistResult } from '../ports/TableRepository';
import {
  createTableSchemaCoordinationLease,
  type ITableSchemaCoordination,
  type TableSchemaCoordinationMode,
} from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import {
  createFieldOperationPluginRunner,
  createTrackedFieldOperationPlugin,
  expectFieldOperationPluginToBeSkipped,
} from './fieldOperationPluginRunnerTestUtils';
import { createNoopUndoRedoStackService } from './undoRedoStackServiceTestUtils';
import { UpdateFieldCommand } from './UpdateFieldCommand';
import { UpdateFieldHandler } from './UpdateFieldHandler';

const createContext = (options?: {
  maxFieldsPerTable?: number;
  tableLimits?: NonNullable<IExecutionContext['config']>['tableLimits'];
  t?: NonNullable<IExecutionContext['$t']>;
}): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  config:
    options?.maxFieldsPerTable == null && !options?.tableLimits
      ? undefined
      : {
          ...(options.tableLimits ? { tableLimits: options.tableLimits } : {}),
          ...(options.maxFieldsPerTable == null
            ? {}
            : {
                tableFields: {
                  maxFieldsPerTable: options.maxFieldsPerTable,
                },
              }),
        },
  $t: options?.t,
});

const noopUndoRedoService = createNoopUndoRedoStackService();

const noopFieldUndoRedoSnapshotService = {
  async capture(_context: IExecutionContext, _table: Table, fieldId: FieldId) {
    return ok({
      field: {
        id: fieldId.toString(),
        name: 'Undo Snapshot',
        type: 'singleLineText',
      },
      views: [],
      records: [],
    });
  },
} as unknown as FieldUndoRedoSnapshotService;

const buildTable = () => {
  const baseId = BaseId.create(`bse${'u'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'v'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Update Fields')._unsafeUnwrap();
  const fieldId = FieldId.create(`fld${'t'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(fieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder.view().defaultGrid().done();

  return {
    table: builder.build()._unsafeUnwrap(),
    baseId,
    tableId,
    fieldId,
  };
};

let generatedFieldCounter = 0;

const createGeneratedField = (name: string) =>
  (() => {
    const field = SingleLineTextField.create({
      id: FieldId.create(
        `fld${(generatedFieldCounter++).toString(36).padStart(16, '0')}`
      )._unsafeUnwrap(),
      name: FieldName.create(name)._unsafeUnwrap(),
    })._unsafeUnwrap();
    field
      .setDbFieldName(DbFieldName.rehydrate(field.id().toString())._unsafeUnwrap())
      ._unsafeUnwrap();
    return field;
  })();

const addTextFields = (table: Table, count: number, prefix: string): Table => {
  let currentTable = table;
  for (let index = 0; index < count; index += 1) {
    currentTable = currentTable
      .update((mutator) => mutator.addField(createGeneratedField(`${prefix} ${index + 1}`)))
      ._unsafeUnwrap().table;
  }
  return currentTable;
};

class FakeTableRepository implements ITableRepository {
  tables: Table[] = [];
  updated: Table[] = [];
  nextUpdateResult: TableUpdatePersistResult | void = undefined;
  onFindOne?: () => void;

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
    this.onFindOne?.();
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
    table: Table,
    ___: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<TableUpdatePersistResult | void, DomainError>> {
    this.updated.push(table);
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index >= 0) {
      this.tables[index] = table;
    }
    return ok(this.nextUpdateResult);
  }

  async restore(_: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index === -1) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  onUpdate?: () => void;
  async ensureActorColumns(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insert(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insertMany(
    _: IExecutionContext,
    __: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async update(
    _: IExecutionContext,
    table: Table,
    ___: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    this.onUpdate?.();
    return ok(table);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeEventBus implements IEventBus {
  published: IDomainEvent[] = [];

  async publish(_: IExecutionContext, event: IDomainEvent): Promise<Result<void, DomainError>> {
    this.published.push(event);
    return ok(undefined);
  }

  async publishMany(
    _: IExecutionContext,
    events: ReadonlyArray<IDomainEvent>
  ): Promise<Result<void, DomainError>> {
    this.published.push(...events);
    return ok(undefined);
  }
}

class RecordingTableSchemaCoordination implements ITableSchemaCoordination {
  readonly acquireCalls: Array<{
    tableIds: ReadonlyArray<string>;
    mode: TableSchemaCoordinationMode;
  }> = [];
  readonly tryAcquireCalls: Array<{
    tableIds: ReadonlyArray<string>;
    mode: TableSchemaCoordinationMode;
  }> = [];
  releaseCount = 0;
  active = false;

  constructor(private readonly failure?: DomainError) {}

  async acquire(
    _context: IExecutionContext,
    tableIds: ReadonlyArray<string>,
    mode: TableSchemaCoordinationMode
  ) {
    this.acquireCalls.push({ tableIds, mode });
    if (this.failure) return err(this.failure);
    this.active = true;
    return ok(
      createTableSchemaCoordinationLease(mode, tableIds, async () => {
        this.active = false;
        this.releaseCount += 1;
      })
    );
  }

  async tryAcquireInTransaction(
    _context: IExecutionContext,
    tableIds: ReadonlyArray<string>,
    mode: TableSchemaCoordinationMode
  ) {
    this.tryAcquireCalls.push({ tableIds, mode });
    if (this.failure) return err(this.failure);
    this.active = true;
    return ok(
      createTableSchemaCoordinationLease(mode, tableIds, async () => {
        this.active = false;
        this.releaseCount += 1;
      })
    );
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

const tableMapper = new DefaultTableMapper();

const createNoopFieldUpdateSideEffectService = () =>
  ({
    async prepare() {
      return ok([]);
    },
    async execute(_context: IExecutionContext, input: { table: Table }) {
      return ok({ specs: [], updatedTable: input.table, events: [] });
    },
  }) as unknown as FieldUpdateSideEffectService;

const createHandlerWithDataSafetyPlugin = (
  tableRepository: FakeTableRepository,
  eventBus = new FakeEventBus()
) =>
  new UpdateFieldHandler(
    new FieldConversionPreparationService(tableRepository, tableMapper, {
      async load() {
        return ok([]);
      },
    } as unknown as ForeignTableLoaderService),
    new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      eventBus,
      new FakeUnitOfWork()
    ),
    createNoopFieldUpdateSideEffectService(),
    createFieldOperationPluginRunner([new TableDataSafetyLimitFieldOperationPlugin()]),
    noopUndoRedoService,
    noopFieldUndoRedoSnapshotService
  );

describe('UpdateFieldHandler', () => {
  it.each([
    { field: {}, allowNoop: true, isNoop: true, isTypeConversion: false },
    {
      field: { type: 'number', updateMode: 'full' as const },
      allowNoop: false,
      isNoop: false,
      isTypeConversion: true,
    },
  ])('executes the same preparation decision for $field', async (fixture) => {
    const { table, tableId, fieldId } = buildTable();
    const repository = new FakeTableRepository();
    repository.tables.push(table);
    const command = UpdateFieldCommand.create(
      { tableId: tableId.toString(), fieldId: fieldId.toString(), field: fixture.field },
      { allowNoop: fixture.allowNoop }
    )._unsafeUnwrap();
    const preparation = vi.spyOn(FieldConversionPreparationService.prototype, 'prepare');
    try {
      const result = await createHandlerWithDataSafetyPlugin(repository).handle(
        createContext(),
        command
      );
      expect(result.isOk()).toBe(true);
      expect(preparation).toHaveBeenCalledOnce();
      const facts = (await preparation.mock.results[0]!.value)._unsafeUnwrap();
      expect(facts).toMatchObject({
        isNoop: fixture.isNoop,
        isTypeConversion: fixture.isTypeConversion,
      });
      expect(result._unsafeUnwrap().table.getFields()[0]!.type().toString()).toBe(
        fixture.isTypeConversion ? 'number' : 'singleLineText'
      );
    } finally {
      preparation.mockRestore();
    }
  });

  it('rejects field updates with oversized descriptions', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([new TableDataSafetyLimitFieldOperationPlugin()]),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        description: 'too long',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({ tableLimits: { displayText: { maxDescriptionLength: 4 } } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.description_max_length');
  });

  it('rejects select updates with too many default values', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([new TableDataSafetyLimitFieldOperationPlugin()]),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        type: 'multipleSelect',
        options: {
          choices: [
            { name: 'A', color: 'red' },
            { name: 'B', color: 'blue' },
          ],
          defaultValue: ['A', 'B'],
        },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({ tableLimits: { fieldOptions: { maxSelectDefaultValues: 1 } } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.select_default_values_max');
  });

  it('allows field updates at configured data safety limit boundaries', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const handler = createHandlerWithDataSafetyPlugin(tableRepository);

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        name: 'Name',
        description: 'Desc',
        type: 'multipleSelect',
        options: {
          choices: [
            { name: 'A', color: 'red' },
            { name: 'B', color: 'blue' },
          ],
          defaultValue: ['A', 'B'],
        },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({
        tableLimits: {
          displayText: { maxNameLength: 4, maxDescriptionLength: 4 },
          fieldOptions: {
            maxBytes: 128,
            maxSelectChoices: 2,
            maxSelectChoiceNameLength: 1,
            maxSelectDefaultValues: 2,
          },
        },
      }),
      command
    );

    expect(result.isOk()).toBe(true);
  });

  it('rejects field updates with oversized names', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const handler = createHandlerWithDataSafetyPlugin(tableRepository);

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        name: 'Too Long',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({ tableLimits: { displayText: { maxNameLength: 4 } } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.name_max_length');
  });

  it('rejects select updates with too many choices or oversized choice names', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const handler = createHandlerWithDataSafetyPlugin(tableRepository);

    const tooManyChoices = await handler.handle(
      createContext({ tableLimits: { fieldOptions: { maxSelectChoices: 1 } } }),
      UpdateFieldCommand.create({
        tableId: tableId.toString(),
        fieldId: fieldId.toString(),
        field: {
          type: 'singleSelect',
          options: {
            choices: [
              { name: 'A', color: 'red' },
              { name: 'B', color: 'blue' },
            ],
          },
        },
      })._unsafeUnwrap()
    );

    expect(tooManyChoices.isErr()).toBe(true);
    expect(tooManyChoices._unsafeUnwrapErr().code).toBe('validation.limit.select_choices_max');

    const oversizedChoiceName = await handler.handle(
      createContext({ tableLimits: { fieldOptions: { maxSelectChoiceNameLength: 1 } } }),
      UpdateFieldCommand.create({
        tableId: tableId.toString(),
        fieldId: fieldId.toString(),
        field: {
          type: 'singleSelect',
          options: {
            choices: [{ name: 'Long', color: 'red' }],
          },
        },
      })._unsafeUnwrap()
    );

    expect(oversizedChoiceName.isErr()).toBe(true);
    expect(oversizedChoiceName._unsafeUnwrapErr().code).toBe(
      'validation.limit.select_choice_name_max_length'
    );
  });

  it('rejects select updates with oversized serialized options', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const handler = createHandlerWithDataSafetyPlugin(tableRepository);

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        type: 'singleSelect',
        options: {
          choices: [{ name: 'A', color: 'red' }],
        },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({ tableLimits: { fieldOptions: { maxBytes: 8 } } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.field_options_max_bytes');
  });

  it('rejects formula updates that exceed the configured length limit', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const handler = createHandlerWithDataSafetyPlugin(tableRepository);

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        type: 'formula',
        options: { expression: "'12345'" },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({ tableLimits: { computed: { maxFormulaLength: 3 } } }),
      command
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.formula_max_length');
  });

  it.each([
    { name: 'rejects a computed rewrite before snapshots or writes', denied: false },
    { name: 'checks field permissions before computed rewrite admission', denied: true },
  ])('$name', async ({ denied }) => {
    const { table, tableId } = buildTable();
    const targetField = createGeneratedField('Secondary');
    const targetTable = table
      .update((mutator) => mutator.addField(targetField))
      ._unsafeUnwrap().table;
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(targetTable);

    const forbidden = domainError.forbidden({ message: 'Field update forbidden' });
    const blocked = domainError.validation({
      code: 'validation.computed_backfill_requires_background',
      message: 'Computed backfill requires background execution',
    });
    const assertCanBackfill = vi.fn<IComputedFieldBackfillService['assertCanBackfill']>(async () =>
      err(blocked)
    );
    const capture = vi.fn(noopFieldUndoRedoSnapshotService.capture);
    const schemaRepository = new FakeTableSchemaRepository();
    const schemaUpdate = vi.spyOn(schemaRepository, 'update');
    const eventBus = new FakeEventBus();
    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      }),
      new TableUpdateFlow(tableRepository, schemaRepository, eventBus, new FakeUnitOfWork()),
      createNoopFieldUpdateSideEffectService(),
      createFieldOperationPluginRunner(
        denied
          ? [
              {
                name: 'deny-field-update',
                supports: (kind) => kind === FieldOperationKind.update,
                guard: () => err(forbidden),
              },
            ]
          : []
      ),
      noopUndoRedoService,
      { capture } as unknown as FieldUndoRedoSnapshotService,
      undefined,
      { assertCanBackfill }
    );

    const result = await handler.handle(
      createContext(),
      UpdateFieldCommand.create({
        tableId: tableId.toString(),
        fieldId: targetField.id().toString(),
        field: { type: 'formula', options: { expression: '1 + 1' } },
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrapErr()).toEqual(denied ? forbidden : blocked);
    expect(capture).not.toHaveBeenCalled();
    expect(tableRepository.updated).toEqual([]);
    expect(schemaUpdate).not.toHaveBeenCalled();
    expect(eventBus.published).toEqual([]);
    if (denied) {
      expect(assertCanBackfill).not.toHaveBeenCalled();
    } else {
      expect(assertCanBackfill).toHaveBeenCalledOnce();
      const { table: projectedTable, field } = assertCanBackfill.mock.calls[0]![1];
      expect(field.type().toString()).toBe('formula');
      const projectedField = projectedTable
        .getField((candidate) => candidate.id().equals(targetField.id()))
        ._unsafeUnwrap();
      expect(projectedField).toBe(field);
    }
  });

  it('does not publish record update events after type conversion', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        type: 'number',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    // a type conversion repairs the physical schema, so the table leaves the
    // pending provision state after the field update itself
    expect(eventBus.published.map((event) => event.constructor)).toEqual([
      FieldUpdated,
      TableProvisionReady,
    ]);
  });

  it('returns an explicit no-op validation error for normal update commands', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        type: 'singleLineText',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe('No changes to apply');
    }
    expect(eventBus.published).toHaveLength(0);
  });

  it('allows no-op update commands when explicitly marked as replay-safe', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create(
      {
        tableId: tableId.toString(),
        fieldId: fieldId.toString(),
        field: {
          type: 'singleLineText',
        },
      },
      {
        allowNoop: true,
      }
    )._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    expect(eventBus.published).toHaveLength(0);
  });

  it('injects sequential field versions into FieldUpdated events from table update flow', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    tableRepository.nextUpdateResult = {
      fieldVersionChanges: [
        {
          fieldId: fieldId.toString(),
          oldVersion: 3,
          newVersion: 4,
        },
        {
          fieldId: fieldId.toString(),
          oldVersion: 4,
          newVersion: 5,
        },
      ],
    };

    const eventBus = new FakeEventBus();

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        name: 'Renamed',
        description: 'Desc',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);

    const fieldEvents = eventBus.published.filter(
      (event): event is FieldUpdated => event instanceof FieldUpdated
    );
    expect(fieldEvents).toHaveLength(2);
    expect(fieldEvents[0]?.oldVersion).toBe(3);
    expect(fieldEvents[0]?.newVersion).toBe(4);
    expect(fieldEvents[1]?.oldVersion).toBe(4);
    expect(fieldEvents[1]?.newVersion).toBe(5);
  });

  it('captures the old field snapshot before preview planning mutates constraints', async () => {
    const { table, tableId } = buildTable();
    const targetField = createGeneratedField('Secondary');
    const tableWithTargetField = table
      .update((mutator) => mutator.addField(targetField))
      ._unsafeUnwrap().table;
    const fieldId = targetField.id();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(tableWithTargetField);

    const capturedUniqueStates: boolean[] = [];
    const snapshotService = {
      async capture(_context: IExecutionContext, sourceTable: Table, sourceFieldId: FieldId) {
        const field = sourceTable.getField((candidate) => candidate.id().equals(sourceFieldId));
        if (field.isErr()) {
          return err(field.error);
        }

        const unique = field.value.unique().toBoolean();
        capturedUniqueStates.push(unique);

        return ok({
          field: {
            id: sourceFieldId.toString(),
            name: field.value.name().toString(),
            type: 'singleLineText',
            unique,
          },
          views: [],
          records: [],
        });
      },
    } as unknown as FieldUndoRedoSnapshotService;

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      snapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        unique: true,
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    expect(capturedUniqueStates).toEqual([false, true]);
  });

  describe('value-preserving conversion snapshots', () => {
    const buildSelectTable = () => {
      const base = buildTable();
      const selectFieldId = FieldId.create(`fld${'s'.repeat(16)}`)._unsafeUnwrap();
      const option = SelectOption.create({ name: 'Open', color: 'blue' })._unsafeUnwrap();
      const withSelect = base.table
        .update((mutator) =>
          mutator.addField(
            (() => {
              const builder = Table.builder()
                .withId(base.tableId)
                .withBaseId(BaseId.create(`bse${'u'.repeat(16)}`)._unsafeUnwrap())
                .withName(TableName.create('tmp')._unsafeUnwrap());
              builder
                .field()
                .singleSelect()
                .withId(selectFieldId)
                .withName(FieldName.create('Status')._unsafeUnwrap())
                .withOptions([option])
                .done();
              builder.view().defaultGrid().done();
              const field = builder
                .build()
                ._unsafeUnwrap()
                .getField((candidate) => candidate.id().equals(selectFieldId))
                ._unsafeUnwrap();
              field
                .setDbFieldName(DbFieldName.rehydrate(selectFieldId.toString())._unsafeUnwrap())
                ._unsafeUnwrap();
              return field;
            })()
          )
        )
        ._unsafeUnwrap().table;
      return { table: withSelect, tableId: base.tableId, selectFieldId };
    };

    const runConversion = async (fieldUpdate: Record<string, unknown>) => {
      const { table, tableId, selectFieldId } = buildSelectTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);

      const capturedIncludeRecords: Array<boolean | undefined> = [];
      const snapshotService = {
        async capture(
          _context: IExecutionContext,
          _table: Table,
          sourceFieldId: FieldId,
          options?: { includeRecords?: boolean }
        ) {
          capturedIncludeRecords.push(options?.includeRecords);
          return ok({
            field: {
              id: sourceFieldId.toString(),
              name: 'Status',
              type: 'singleSelect',
            },
            views: [],
          });
        },
      } as unknown as FieldUndoRedoSnapshotService;

      const handler = new UpdateFieldHandler(
        new FieldConversionPreparationService(tableRepository, tableMapper, {
          async load() {
            return ok([]);
          },
        } as unknown as ForeignTableLoaderService),
        new TableUpdateFlow(
          tableRepository,
          new FakeTableSchemaRepository(),
          new FakeEventBus(),
          new FakeUnitOfWork()
        ),
        {
          async prepare() {
            return ok([]);
          },
          async execute(_context: IExecutionContext, input: { table: Table }) {
            return ok({ specs: [], updatedTable: input.table, events: [] });
          },
        } as unknown as FieldUpdateSideEffectService,
        createFieldOperationPluginRunner(),
        noopUndoRedoService,
        snapshotService
      );

      const command = UpdateFieldCommand.create({
        tableId: tableId.toString(),
        fieldId: selectFieldId.toString(),
        field: fieldUpdate,
      })._unsafeUnwrap();

      const result = await handler.handle(createContext(), command);
      expect(result.isOk()).toBe(true);
      return capturedIncludeRecords;
    };

    it('skips record snapshots when converting singleSelect to text (values preserved)', async () => {
      const captured = await runConversion({ type: 'singleLineText' });
      expect(captured).toEqual([false, false]);
    });

    it('keeps record snapshots when the conversion rewrites values', async () => {
      const captured = await runConversion({ type: 'number' });
      expect(captured).toEqual([true, true]);
    });
  });

  it('returns a validation error when link conversion would exceed the foreign table field limit', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const hostTableId = `tbl${'b'.repeat(16)}`;
    const foreignTableId = `tbl${'c'.repeat(16)}`;
    const hostPrimaryId = `fld${'d'.repeat(16)}`;
    const sourceFieldId = `fld${'e'.repeat(16)}`;
    const foreignPrimaryId = `fld${'f'.repeat(16)}`;

    const hostTable = Table.builder()
      .withId(TableId.create(hostTableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Host')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(FieldId.create(hostPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .singleLineText()
      .withId(FieldId.create(sourceFieldId)._unsafeUnwrap())
      .withName(FieldName.create('Link Source')._unsafeUnwrap())
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();

    const foreignTable = addTextFields(
      Table.builder()
        .withId(TableId.create(foreignTableId)._unsafeUnwrap())
        .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
        .withName(TableName.create('Foreign')._unsafeUnwrap())
        .field()
        .singleLineText()
        .withId(FieldId.create(foreignPrimaryId)._unsafeUnwrap())
        .withName(FieldName.create('Name')._unsafeUnwrap())
        .primary()
        .done()
        .view()
        .defaultGrid()
        .done()
        .build()
        ._unsafeUnwrap(),
      2,
      'Foreign Extra'
    );

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(hostTable, foreignTable);

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(
        tableRepository,
        tableMapper,
        new ForeignTableLoaderService(tableRepository)
      ),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([new TableFieldLimitFieldOperationPlugin()]),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: hostTableId,
      fieldId: sourceFieldId,
      field: {
        type: 'link',
        name: 'Projects',
        options: {
          relationship: 'manyMany',
          foreignTableId,
          lookupFieldId: foreignPrimaryId,
        },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(
      createContext({
        maxFieldsPerTable: 3,
        t: (_key, options) =>
          `limit:${String(options?.maxFieldCount)} table:${String(options?.tableName)}`,
      }),
      command
    );

    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }

    expect(result.error.code).toBe(TABLE_FIELD_LIMIT_ERROR_CODE);
    expect(result.error.message).toBe('Table "Foreign" can have at most 3 fields.');
    expect(result.error.details).toMatchObject({
      tableName: 'Foreign',
      currentFieldCount: 3,
      attemptedFieldCount: 4,
      maxFieldCount: 3,
    });
  });

  it('runs create plugins for reciprocal side-effect targets during link conversion', async () => {
    const baseId = `bse${'g'.repeat(16)}`;
    const hostTableId = `tbl${'h'.repeat(16)}`;
    const foreignTableId = `tbl${'i'.repeat(16)}`;
    const hostPrimaryId = `fld${'j'.repeat(16)}`;
    const sourceFieldId = `fld${'k'.repeat(16)}`;
    const foreignPrimaryId = `fld${'l'.repeat(16)}`;

    const hostTable = Table.builder()
      .withId(TableId.create(hostTableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Host')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(FieldId.create(hostPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .singleLineText()
      .withId(FieldId.create(sourceFieldId)._unsafeUnwrap())
      .withName(FieldName.create('Link Source')._unsafeUnwrap())
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();

    const foreignTable = Table.builder()
      .withId(TableId.create(foreignTableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Foreign')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(FieldId.create(foreignPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(hostTable, foreignTable);
    const { plugin, calls } = createTrackedFieldOperationPlugin([FieldOperationKind.create]);

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(
        tableRepository,
        tableMapper,
        new ForeignTableLoaderService(tableRepository)
      ),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([plugin]),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: hostTableId,
      fieldId: sourceFieldId,
      field: {
        type: 'link',
        name: 'Projects',
        options: {
          relationship: 'manyMany',
          foreignTableId,
          lookupFieldId: foreignPrimaryId,
        },
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(calls.supports).toEqual([FieldOperationKind.update, FieldOperationKind.create]);
    expect(calls.prepare).toHaveLength(1);
    expect(calls.guard).toHaveLength(1);
    expect(calls.beforePersist).toHaveLength(1);
    expect(calls.afterCommit).toHaveLength(1);
    expect(calls.prepare[0]?.kind).toBe(FieldOperationKind.create);
    expect(calls.prepare[0]?.table.id().toString()).toBe(foreignTableId);
    expect(calls.prepare[0]?.target.kind).toBe('sideEffect');
    expect(calls.prepare[0]?.target.sourceOperation).toBe(FieldOperationKind.update);
    expect(calls.prepare[0]?.target.sourceTable.id().toString()).toBe(hostTableId);
  });

  it('skips plugins that do not support update', async () => {
    const { table, tableId, fieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const eventBus = new FakeEventBus();
    const { plugin, calls } = createTrackedFieldOperationPlugin([FieldOperationKind.create]);

    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(tableRepository, tableMapper, {
        async load() {
          return ok([]);
        },
      } as unknown as ForeignTableLoaderService),
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        eventBus,
        new FakeUnitOfWork()
      ),
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([plugin]),
      noopUndoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const command = UpdateFieldCommand.create({
      tableId: tableId.toString(),
      fieldId: fieldId.toString(),
      field: {
        name: 'Renamed',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expectFieldOperationPluginToBeSkipped(calls, FieldOperationKind.update);
  });

  it('vetoes two-way to one-way reciprocal deletion before host persistence', async () => {
    const baseId = `bse${'m'.repeat(16)}`;
    const hostTableId = `tbl${'n'.repeat(16)}`;
    const foreignTableId = `tbl${'o'.repeat(16)}`;
    const hostPrimaryId = `fld${'p'.repeat(16)}`;
    const foreignPrimaryId = `fld${'q'.repeat(16)}`;
    const hostLinkId = `fld${'r'.repeat(16)}`;
    const foreignLinkId = `fld${'s'.repeat(16)}`;
    const base = BaseId.create(baseId)._unsafeUnwrap();

    const hostTable = Table.builder()
      .withId(TableId.create(hostTableId)._unsafeUnwrap())
      .withBaseId(base)
      .withName(TableName.create('Host')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(FieldId.create(hostPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .link()
      .withId(FieldId.create(hostLinkId)._unsafeUnwrap())
      .withName(FieldName.create('Foreign')._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          relationship: 'manyMany',
          foreignTableId,
          lookupFieldId: foreignPrimaryId,
          symmetricFieldId: foreignLinkId,
          isOneWay: false,
          fkHostTableName: 'host_foreign_link',
          selfKeyName: '__fk_host',
          foreignKeyName: '__fk_foreign',
        })._unsafeUnwrap()
      )
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();
    const foreignTable = Table.builder()
      .withId(TableId.create(foreignTableId)._unsafeUnwrap())
      .withBaseId(base)
      .withName(TableName.create('Foreign')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(FieldId.create(foreignPrimaryId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .link()
      .withId(FieldId.create(foreignLinkId)._unsafeUnwrap())
      .withName(FieldName.create('Host')._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          relationship: 'manyMany',
          foreignTableId: hostTableId,
          lookupFieldId: hostPrimaryId,
          symmetricFieldId: hostLinkId,
          isOneWay: false,
          fkHostTableName: 'host_foreign_link',
          selfKeyName: '__fk_foreign',
          foreignKeyName: '__fk_host',
        })._unsafeUnwrap()
      )
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(hostTable, foreignTable);
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    let undoAppendCount = 0;
    const undoRedoService = {
      async appendEntry() {
        undoAppendCount += 1;
        return ok(undefined);
      },
    } as unknown as UndoRedoStackService;
    const handler = new UpdateFieldHandler(
      new FieldConversionPreparationService(
        tableRepository,
        tableMapper,
        new ForeignTableLoaderService(tableRepository)
      ),
      tableUpdateFlow,
      {
        async prepare() {
          return ok([]);
        },
        async execute(_context: IExecutionContext, input: { table: Table }) {
          return ok({ specs: [], updatedTable: input.table, events: [] });
        },
      } as unknown as FieldUpdateSideEffectService,
      createFieldOperationPluginRunner([
        {
          name: 'reciprocal-update-delete-veto',
          supports: (kind) => kind === FieldOperationKind.delete,
          guard: () => err(domainError.forbidden({ message: 'reciprocal delete forbidden' })),
        },
      ]),
      undoRedoService,
      noopFieldUndoRedoSnapshotService
    );

    const result = await handler.handle(
      createContext(),
      UpdateFieldCommand.create({
        tableId: hostTableId,
        fieldId: hostLinkId,
        field: { options: { isOneWay: true } },
      })._unsafeUnwrap()
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('reciprocal delete forbidden');
    expect(tableRepository.updated).toEqual([]);
    const storedHostLink = tableRepository.tables[0]?.getField(
      (field) => field.id().toString() === hostLinkId
    );
    expect(storedHostLink?.isOk()).toBe(true);
    const unchangedHostLink = storedHostLink?._unsafeUnwrap() as LinkField;
    expect(unchangedHostLink.isOneWay()).toBe(false);
    expect(unchangedHostLink.config().toDto()._unsafeUnwrap()).toMatchObject({
      relationship: 'manyMany',
      foreignTableId,
      lookupFieldId: foreignPrimaryId,
      symmetricFieldId: foreignLinkId,
      isOneWay: false,
      fkHostTableName: 'host_foreign_link',
      selfKeyName: '__fk_host',
      foreignKeyName: '__fk_foreign',
    });
    expect(undoAppendCount).toBe(0);
  });

  describe('schema coordination', () => {
    const createHandlerWithCoordination = (
      tableRepository: FakeTableRepository,
      coordination: ITableSchemaCoordination,
      schemaRepository = new FakeTableSchemaRepository()
    ) =>
      new UpdateFieldHandler(
        new FieldConversionPreparationService(tableRepository, tableMapper, {
          async load() {
            return ok([]);
          },
        } as unknown as ForeignTableLoaderService),
        new TableUpdateFlow(
          tableRepository,
          schemaRepository,
          new FakeEventBus(),
          new FakeUnitOfWork()
        ),
        createNoopFieldUpdateSideEffectService(),
        createFieldOperationPluginRunner(),
        noopUndoRedoService,
        noopFieldUndoRedoSnapshotService,
        coordination
      );

    const typeConversionCommand = (tableId: string, fieldId: string) =>
      UpdateFieldCommand.create({
        tableId,
        fieldId,
        field: { type: 'number', updateMode: 'full' },
      })._unsafeUnwrap();

    it('holds an exclusive lease through a value-changing field update', async () => {
      const { table, tableId, fieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const coordination = new RecordingTableSchemaCoordination();
      const schemaRepository = new FakeTableSchemaRepository();
      const readUnderLease: boolean[] = [];
      tableRepository.onFindOne = () => readUnderLease.push(coordination.active);
      schemaRepository.onUpdate = () => expect(coordination.active).toBe(true);

      const result = await createHandlerWithCoordination(
        tableRepository,
        coordination,
        schemaRepository
      ).handle(createContext(), typeConversionCommand(tableId.toString(), fieldId.toString()));

      expect(result.isOk(), JSON.stringify(result)).toBe(true);
      expect(coordination.acquireCalls).toEqual([
        { tableIds: [tableId.toString()], mode: 'exclusive' },
      ]);
      expect(coordination.tryAcquireCalls).toEqual([]);
      expect(readUnderLease.length).toBeGreaterThan(0);
      expect(readUnderLease.every(Boolean)).toBe(true);
      expect(coordination.releaseCount).toBe(1);
    });

    it('takes the lease for a metadata-only rename because it rewrites the metadata row', async () => {
      const { table, tableId, fieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const coordination = new RecordingTableSchemaCoordination();

      const result = await createHandlerWithCoordination(tableRepository, coordination).handle(
        createContext(),
        UpdateFieldCommand.create({
          tableId: tableId.toString(),
          fieldId: fieldId.toString(),
          field: { name: 'Renamed' },
        })._unsafeUnwrap()
      );

      expect(result.isOk(), JSON.stringify(result)).toBe(true);
      expect(coordination.acquireCalls).toEqual([
        { tableIds: [tableId.toString()], mode: 'exclusive' },
      ]);
      expect(coordination.tryAcquireCalls).toEqual([]);
    });

    it('returns busy before persisting when the lease cannot be acquired', async () => {
      const { table, tableId, fieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const coordination = new RecordingTableSchemaCoordination(
        domainError.conflict({
          code: 'schema_coordination.busy',
          message: 'Table schema coordination is waiting for an active operation',
        })
      );

      const result = await createHandlerWithCoordination(tableRepository, coordination).handle(
        createContext(),
        typeConversionCommand(tableId.toString(), fieldId.toString())
      );

      expect(result._unsafeUnwrapErr().code).toBe('schema_coordination.busy');
      expect(tableRepository.updated).toEqual([]);
      expect(coordination.acquireCalls).toHaveLength(1);
      expect(coordination.releaseCount).toBe(0);
    });

    it('uses the transaction-scoped lease for an update inside meta and data transactions', async () => {
      const { table, tableId, fieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const coordination = new RecordingTableSchemaCoordination();
      const context: IExecutionContext = {
        ...createContext(),
        transactions: {
          meta: { kind: 'unitOfWorkTransaction', scope: 'meta' },
          data: { kind: 'unitOfWorkTransaction', scope: 'data' },
        },
      };

      const result = await createHandlerWithCoordination(tableRepository, coordination).handle(
        context,
        typeConversionCommand(tableId.toString(), fieldId.toString())
      );

      expect(result.isOk(), JSON.stringify(result)).toBe(true);
      expect(coordination.acquireCalls).toEqual([]);
      expect(coordination.tryAcquireCalls).toEqual([
        { tableIds: [tableId.toString()], mode: 'exclusive' },
      ]);
    });
  });
});
