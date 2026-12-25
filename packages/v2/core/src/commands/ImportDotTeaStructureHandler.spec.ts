import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import type {
  TableCreationServiceInput,
  TableCreationServiceResult,
} from '../application/services/TableCreationService';
import {
  StaticTableDataSafetyLimitPlugin,
  TableDataSafetyLimitComposer,
} from '../application/services/TableDataSafetyLimitComposer';
import { TableDataSafetyLimitTableOperationPlugin } from '../application/services/TableDataSafetyLimitTableOperationPlugin';
import { ActorId } from '../domain/shared/ActorId';
import { domainError } from '../domain/shared/DomainError';
import type { DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { LookupField } from '../domain/table/fields/types/LookupField';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import type { Table } from '../domain/table/Table';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type {
  DotTeaStructure,
  IDotTeaParser,
  NormalizedDotTeaStructure,
} from '../ports/DotTeaParser';
import type { IEventBus } from '../ports/EventBus';
import type {
  IExecutionContext,
  IUnitOfWorkTransaction,
  UnitOfWorkScope,
} from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type FieldOperationPluginContext,
  type IFieldOperationPlugin,
} from '../ports/FieldOperationPlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  ITableRepository,
  TableProvisionOperationOptions,
  TableProvisionState,
} from '../ports/TableRepository';
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { createFieldOperationPluginRunner } from './fieldOperationPluginRunnerTestUtils';
import { ImportDotTeaStructureCommand } from './ImportDotTeaStructureCommand';
import { ImportDotTeaStructureHandler } from './ImportDotTeaStructureHandler';
import { createTableOperationPluginRunner } from './tableOperationPluginRunnerTestUtils';

const baseId = `bse${'d'.repeat(16)}`;

const createContext = (): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return { operationAttribution: startOperationAttribution(), actorId };
};

class FakeDotTeaParser implements IDotTeaParser {
  constructor(private readonly normalized: Result<NormalizedDotTeaStructure, DomainError>) {}

  async parseStructure(): Promise<Result<DotTeaStructure, DomainError>> {
    return err({
      code: 'not_implemented',
      message: 'not implemented',
      tags: ['not-implemented'],
      toString: () => 'not implemented',
    });
  }

  async parseNormalizedStructure(): Promise<Result<NormalizedDotTeaStructure, DomainError>> {
    return this.normalized;
  }
}

class FakeForeignTableLoaderService {
  async load() {
    return ok([]);
  }
}

class FakeTableRepository implements ITableRepository {
  provisionStateChanges: Array<{ tableId: string; state: TableProvisionState }> = [];
  actorPublications: TableProvisionOperationOptions[] = [];

  async insert(_: IExecutionContext, table: Table) {
    return ok(table);
  }

  async insertMany(_: IExecutionContext, tables: ReadonlyArray<Table>) {
    return ok([...tables]);
  }

  async findOne(
    _: IExecutionContext,
    __: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    return err({
      code: 'not_implemented',
      message: 'not implemented',
      tags: ['not-implemented'],
      toString: () => 'not implemented',
    });
  }

  async find(
    _: IExecutionContext,
    __: ISpecification<Table, ITableSpecVisitor>,
    ___?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok([]);
  }

  async updateOne() {
    return ok(undefined);
  }

  async restore() {
    return ok(undefined);
  }

  async delete() {
    return ok(undefined);
  }

  async setProvisionState(
    _: IExecutionContext,
    table: Table,
    state: TableProvisionState
  ): Promise<Result<void, DomainError>> {
    this.provisionStateChanges.push({ tableId: table.id().toString(), state });
    return ok(undefined);
  }

  async setProvisionStateMany(
    _: IExecutionContext,
    tables: ReadonlyArray<Table>,
    state: TableProvisionState,
    operation?: TableProvisionOperationOptions
  ): Promise<Result<void, DomainError>> {
    if (operation?.publishActorStorageVersion === 1) this.actorPublications.push(operation);
    for (const table of tables) {
      this.provisionStateChanges.push({ tableId: table.id().toString(), state });
    }
    return ok(undefined);
  }
}

class FakeTableCreationService {
  lastInput: TableCreationServiceInput | undefined;

  async persistMetadata(
    _: IExecutionContext,
    input: TableCreationServiceInput
  ): Promise<Result<{ persistedTables: ReadonlyArray<Table> }, DomainError>> {
    this.lastInput = input;
    return ok({ persistedTables: input.tables });
  }

  async provisionData(
    _: IExecutionContext,
    input: TableCreationServiceInput & { persistedTables: ReadonlyArray<Table> }
  ): Promise<Result<TableCreationServiceResult, DomainError>> {
    this.lastInput = input;
    const tableState = new Map<string, Table>();
    for (const table of input.persistedTables) {
      tableState.set(table.id().toString(), table);
    }
    return ok({
      persistedTables: input.persistedTables,
      tableState,
      sideEffectEvents: [],
    });
  }

  async execute(
    context: IExecutionContext,
    input: TableCreationServiceInput
  ): Promise<Result<TableCreationServiceResult, DomainError>> {
    const persisted = await this.persistMetadata(context, input);
    if (persisted.isErr()) {
      return err(persisted.error);
    }
    return this.provisionData(context, {
      ...input,
      persistedTables: persisted.value.persistedTables,
    });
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
  calls = 0;
  scopes: UnitOfWorkScope[] = [];

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<T, DomainError>> {
    this.calls += 1;
    const scope: UnitOfWorkScope = options?.scope ?? 'data';
    this.scopes.push(scope);
    const existing = context.transactions?.[scope];
    if (existing) {
      return work({ ...context, transaction: existing });
    }
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction', scope };
    return work({
      ...context,
      transaction,
      transactions: {
        ...(context.transactions ?? {}),
        [scope]: transaction,
      },
    });
  }
}

describe('ImportDotTeaStructureHandler', () => {
  it('allows empty-table bases so callers can restore non-table extras', async () => {
    const parser = new FakeDotTeaParser(ok({ tables: [] }));
    const tableRepository = new FakeTableRepository();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      tableRepository,
      new FakeTableCreationService() as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().tables).toEqual([]);
    expect(result._unsafeUnwrap().tableIdMap).toEqual({});
    expect(result._unsafeUnwrap().fieldIdMap).toEqual({});
    expect(result._unsafeUnwrap().viewIdMap).toEqual({});
  });

  it('preserves field description when building imported tables', async () => {
    const tableId = `tbl${'t'.repeat(16)}`;
    const fieldId = `fld${'f'.repeat(16)}`;
    const viewId = `viw${'v'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        id: `bse${'s'.repeat(16)}`,
        tables: [
          {
            id: tableId,
            name: 'Products',
            fields: [
              {
                id: fieldId,
                name: 'Name',
                type: 'singleLineText',
                description: 'field description from .tea',
                isPrimary: true,
              },
            ],
            views: [{ id: viewId, type: 'grid', name: 'Grid' }],
          },
        ],
      })
    );

    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);

    const importedField = tableCreationService.lastInput?.tables[0]?.getFields()[0];
    expect(importedField?.description()).toBe('field description from .tea');
  });

  it('remaps aiConfig field references to the imported field ids', async () => {
    const tableId = `tbl${'t'.repeat(16)}`;
    const sourcePrimaryFieldId = `fld${'p'.repeat(16)}`;
    const sourceClassifyFieldId = `fld${'c'.repeat(16)}`;
    const sourcePromptFieldId = `fld${'q'.repeat(16)}`;
    const viewId = `viw${'v'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        id: `bse${'s'.repeat(16)}`,
        tables: [
          {
            id: tableId,
            name: 'Inbox',
            fields: [
              {
                id: sourcePrimaryFieldId,
                name: 'Comment',
                type: 'singleLineText',
                isPrimary: true,
              },
              {
                id: sourceClassifyFieldId,
                name: 'Sentiment',
                type: 'singleLineText',
                aiConfig: {
                  type: 'classification',
                  modelKey: 'test-e2e',
                  sourceFieldId: sourcePrimaryFieldId,
                },
              },
              {
                id: sourcePromptFieldId,
                name: 'Reply draft',
                type: 'longText',
                aiConfig: {
                  type: 'customization',
                  modelKey: 'test-e2e',
                  prompt: `Reply to {${sourcePrimaryFieldId}} politely`,
                },
              },
            ],
            views: [{ id: viewId, type: 'grid', name: 'Grid' }],
          },
        ],
      })
    );

    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);

    const { fieldIdMap } = result._unsafeUnwrap();
    const targetPrimaryFieldId = fieldIdMap[sourcePrimaryFieldId];
    expect(targetPrimaryFieldId).toBeDefined();
    expect(targetPrimaryFieldId).not.toBe(sourcePrimaryFieldId);

    const fields = tableCreationService.lastInput?.tables[0]?.getFields() ?? [];
    const classifyField = fields.find((field) => field.name().toString() === 'Sentiment');
    const promptField = fields.find((field) => field.name().toString() === 'Reply draft');

    expect(classifyField?.aiConfig()).toEqual({
      type: 'classification',
      modelKey: 'test-e2e',
      sourceFieldId: targetPrimaryFieldId,
    });
    expect(promptField?.aiConfig()).toEqual({
      type: 'customization',
      modelKey: 'test-e2e',
      prompt: `Reply to {${targetPrimaryFieldId}} politely`,
    });
  });

  it('imports tables and publishes events', async () => {
    const tableId = `tbl${'t'.repeat(16)}`;
    const fieldId = `fld${'f'.repeat(16)}`;
    const viewId = `viw${'v'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        id: `bse${'s'.repeat(16)}`,
        tables: [
          {
            id: tableId,
            name: 'Products',
            fields: [
              {
                id: fieldId,
                name: 'Name',
                type: 'singleLineText',
                isPrimary: true,
              },
            ],
            views: [{ id: viewId, type: 'grid', name: 'Grid' }],
          },
        ],
      })
    );

    const tableCreationService = new FakeTableCreationService();
    const eventBus = new FakeEventBus();
    const tableRepository = new FakeTableRepository();

    const unitOfWork = new FakeUnitOfWork();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      tableRepository,
      tableCreationService as never,
      eventBus,
      unitOfWork
    );

    const progressEvents: unknown[] = [];
    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
      onProgress: (event) => progressEvents.push(event),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);

    const value = result._unsafeUnwrap();
    expect(value.tables).toHaveLength(1);
    expect(value.tables[0]?.id).not.toBe(tableId);
    expect(value.tableIdMap[tableId]).toBe(value.tables[0]?.id);
    expect(value.fieldIdMap[fieldId]).toBeDefined();
    expect(value.viewIdMap[viewId]).toBeDefined();
    expect(value.tables[0]?.name).toBe('Products');
    expect(eventBus.published.length).toBeGreaterThan(0);
    expect(tableCreationService.lastInput?.tables).toHaveLength(1);
    expect(tableCreationService.lastInput?.tables[0]?.id().toString()).toBe(value.tables[0]?.id);
    expect(unitOfWork.scopes).toEqual(['meta', 'meta', 'data', 'meta']);
    expect(tableRepository.actorPublications).toEqual([
      expect.objectContaining({ operationType: 'table.import', publishActorStorageVersion: 1 }),
    ]);
    expect(tableRepository.provisionStateChanges.map(({ state }) => state)).toEqual([
      'pending',
      'ready',
    ]);
    expect(progressEvents).toEqual([
      {
        phase: 'table_structure_started',
        tableId: value.tables[0]?.id,
        tableName: 'Products',
        tableIndex: 1,
        totalTables: 1,
      },
      {
        phase: 'table_structure_validating',
      },
      {
        phase: 'table_structure_committing',
      },
      {
        phase: 'table_structure_done',
        tableId: value.tables[0]?.id,
        tableName: 'Products',
        tableIndex: 1,
        totalTables: 1,
      },
    ]);
  });

  it('uses scoped meta/data transactions when not committing in one large transaction', async () => {
    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            name: 'Products',
            fields: [{ name: 'Name', type: 'singleLineText', isPrimary: true }],
          },
        ],
      })
    );
    const unitOfWork = new FakeUnitOfWork();
    const tableRepository = new FakeTableRepository();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      tableRepository,
      new FakeTableCreationService() as never,
      new FakeEventBus(),
      unitOfWork
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
      commitInSingleTransaction: false,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(unitOfWork.scopes).toEqual(['meta', 'meta', 'data', 'meta']);
    expect(tableRepository.provisionStateChanges.map(({ state }) => state)).toEqual([
      'pending',
      'ready',
    ]);
  });

  it('generates fresh target ids when importing the same structure repeatedly', async () => {
    const tableId = `tbl${'t'.repeat(16)}`;
    const fieldId = `fld${'f'.repeat(16)}`;
    const viewId = `viw${'v'.repeat(16)}`;
    const otherId = `fld${'o'.repeat(16)}`;
    const filterFor = (table: string, left: string, right: string) => ({
      conjunction: 'and',
      filterSet: [
        { fieldId: left, operator: 'is', value: fieldId },
        {
          conjunction: 'or',
          filterSet: [
            {
              fieldId: left,
              operator: 'isNot',
              value: { type: 'field', fieldId: right, tableId: table },
            },
            { fieldId: right, operator: 'isEmpty', value: null },
          ],
        },
      ],
    });
    const parser = new FakeDotTeaParser(
      ok({
        id: `bse${'s'.repeat(16)}`,
        tables: [
          {
            id: tableId,
            name: 'Products',
            fields: [
              { id: fieldId, name: 'Name', type: 'singleLineText', isPrimary: true },
              { id: otherId, name: 'Other', type: 'singleLineText' },
            ],
            views: [
              {
                id: viewId,
                type: 'grid',
                name: 'Grid',
                filter: filterFor(tableId, fieldId, otherId),
              },
              { type: 'grid', name: 'All', filter: null },
              {
                type: 'grid',
                name: 'Converted',
                filter: {
                  conjunction: 'and',
                  filterSet: [
                    {
                      conjunction: 'or',
                      filterSet: [
                        { fieldId: otherId, operator: 'isAnyOf', value: ['rec1'] },
                        { fieldId: otherId, operator: 'is', value: false },
                      ],
                    },
                    { fieldId, operator: 'isNotEmpty', value: null },
                  ],
                },
              },
              {
                type: 'grid',
                name: 'Named',
                filter: {
                  not: {
                    conjunction: 'or',
                    items: [{ fieldId, operator: 'isEmpty', value: null }],
                  },
                },
              },
            ],
          },
        ],
      })
    );

    const tableRepository = new FakeTableRepository();
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      tableRepository,
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const first = await handler.handle(createContext(), command);
    const second = await handler.handle(createContext(), command);

    expect(first.isOk()).toBe(true);
    expect(second.isOk()).toBe(true);

    const firstValue = first._unsafeUnwrap();
    const secondValue = second._unsafeUnwrap();
    expect(firstValue.tables[0]?.id).not.toBe(secondValue.tables[0]?.id);
    expect(firstValue.tableIdMap[tableId]).toBe(firstValue.tables[0]?.id);
    expect(secondValue.tableIdMap[tableId]).toBe(secondValue.tables[0]?.id);
    expect(firstValue.tableIdMap[tableId]).not.toBe(secondValue.tableIdMap[tableId]);
    expect(firstValue.fieldIdMap[fieldId]).not.toBe(secondValue.fieldIdMap[fieldId]);
    expect(firstValue.viewIdMap[viewId]).not.toBe(secondValue.viewIdMap[viewId]);
    const [filtered, all, converted, named] = tableCreationService.lastInput!.tables[0]!.views();
    expect(filtered!.queryDefaults()._unsafeUnwrap().sourceFilter()).toEqual(
      filterFor(
        secondValue.tableIdMap[tableId]!,
        secondValue.fieldIdMap[fieldId]!,
        secondValue.fieldIdMap[otherId]!
      )
    );
    expect(all!.queryDefaults()._unsafeUnwrap().filter()).toBeUndefined();
    expect(converted!.queryDefaults()._unsafeUnwrap().sourceFilter()).toEqual({
      conjunction: 'and',
      filterSet: [
        { fieldId: secondValue.fieldIdMap[fieldId], operator: 'isNotEmpty', value: null },
      ],
    });
    expect(named!.queryDefaults()._unsafeUnwrap().filter()).toEqual({
      not: {
        conjunction: 'or',
        items: [{ fieldId: secondValue.fieldIdMap[fieldId], operator: 'isEmpty', value: null }],
      },
    });
  });

  it('rejects a view filter comparing a field from another table before persistence', async () => {
    const fieldId = `fld${'f'.repeat(16)}`;
    const filter = {
      conjunction: 'and',
      filterSet: [
        {
          fieldId,
          operator: 'is',
          value: { type: 'field', fieldId, tableId: `tbl${'x'.repeat(16)}` },
        },
      ],
    };
    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            id: `tbl${'t'.repeat(16)}`,
            name: 'Products',
            fields: [{ id: fieldId, name: 'Name', type: 'singleLineText', isPrimary: true }],
            views: [{ type: 'grid', name: 'Grid', filter }],
          },
        ],
      })
    );
    const creation = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      creation as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);
    expect(result._unsafeUnwrapErr().tags).toContain('validation');
    expect(creation.lastInput).toBeUndefined();
  });

  it('runs table operation safety limits for imported structures', async () => {
    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            name: 'Products',
            fields: [
              { name: 'Name', type: 'singleLineText', isPrimary: true },
              { name: 'Sku', type: 'singleLineText' },
            ],
          },
        ],
      })
    );
    const tableRepository = new FakeTableRepository();
    const tableCreationService = new FakeTableCreationService();
    const tableOperationPluginRunner = createTableOperationPluginRunner([
      new TableDataSafetyLimitTableOperationPlugin(
        tableRepository,
        new TableDataSafetyLimitComposer([
          new StaticTableDataSafetyLimitPlugin({
            tableSchema: {
              maxFieldsPerTable: 1,
            },
          }),
        ])
      ),
    ]);
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      tableRepository,
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      tableOperationPluginRunner
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('validation.limit.fields_per_table_max');
    expect(tableCreationService.lastInput).toBeUndefined();
  });

  describe('select choice limit', () => {
    const importSelectField = async (
      type: 'singleSelect' | 'multipleSelect',
      choiceCount: number,
      maxSelectChoices?: number
    ) => {
      const parser = new FakeDotTeaParser(
        ok({
          tables: [
            {
              name: 'Customers',
              fields: [
                { name: 'Name', type: 'singleLineText', isPrimary: true },
                { name: 'Tier', type, options: { choices: [{ name: 'Gold', color: 'blue' }] } },
              ],
            },
            {
              name: 'Products',
              fields: [
                { name: 'Name', type: 'singleLineText', isPrimary: true },
                {
                  name: 'Sku',
                  type,
                  options: {
                    choices: Array.from({ length: choiceCount }, (_, index) => ({
                      name: `SKU ${index}`,
                      color: 'blue',
                    })),
                  },
                },
              ],
            },
          ],
        })
      );
      const handler = new ImportDotTeaStructureHandler(
        parser,
        new FakeForeignTableLoaderService() as never,
        new FakeTableRepository(),
        new FakeTableCreationService() as never,
        new FakeEventBus(),
        new FakeUnitOfWork()
      );
      const command = ImportDotTeaStructureCommand.createFromBuffer({
        baseId,
        dotTeaData: new Uint8Array([1]),
      })._unsafeUnwrap();
      const context: IExecutionContext = maxSelectChoices
        ? { ...createContext(), config: { tableLimits: { fieldOptions: { maxSelectChoices } } } }
        : createContext();
      return handler.handle(context, command);
    };

    it.each(['singleSelect', 'multipleSelect'] as const)(
      'names the table and the %s field that is over the limit',
      async (type) => {
        const error = (await importSelectField(type, 1001))._unsafeUnwrapErr();

        expect(error.code).toBe('validation.field.select_options_limit');
        expect(error.message).toBe(
          'Table "Products", field "Sku": Select field options cannot exceed 1000 choices'
        );
        expect(error.localization).toEqual({
          i18nKey: 'httpErrors.import.selectChoicesMax',
          context: { tableName: 'Products', fieldName: 'Sku', max: 1000 },
        });
      }
    );

    it('imports the same field once the configured limit allows it', async () => {
      expect((await importSelectField('singleSelect', 1001, 1001)).isOk()).toBe(true);
    });
  });

  it('authorizes reciprocal fields created by the import through field operation plugins', async () => {
    const sourceTableId = `tbl${'a'.repeat(16)}`;
    const targetTableId = `tbl${'b'.repeat(16)}`;
    const targetFieldId = `fld${'c'.repeat(16)}`;
    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            id: sourceTableId,
            name: 'Source',
            fields: [
              { name: 'Name', type: 'singleLineText', isPrimary: true },
              {
                name: 'Link',
                type: 'link',
                options: {
                  relationship: 'manyMany',
                  foreignTableId: targetTableId,
                  lookupFieldId: targetFieldId,
                  isOneWay: false,
                },
              },
            ],
          },
          {
            id: targetTableId,
            name: 'Target',
            fields: [{ id: targetFieldId, name: 'Name', type: 'singleLineText', isPrimary: true }],
          },
        ],
      })
    );
    const denyPlugin: IFieldOperationPlugin = {
      name: 'deny-side-effect-field',
      supports: (operation) => operation === FieldOperationKind.create,
      async prepare(context: FieldOperationPluginContext) {
        if (context.target.kind !== FieldOperationTargetKind.sideEffect) {
          return ok(undefined);
        }
        return ok({ denied: true });
      },
      // The production EE plugin decides in `guard`, not in `prepare`.
      async guard(context: FieldOperationPluginContext) {
        if (context.target.kind !== FieldOperationTargetKind.sideEffect) {
          return ok(undefined);
        }
        return err(
          domainError.forbidden({
            code: 'test.side_effect_field_denied',
            message: 'side effect field denied',
          })
        );
      },
    };
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      undefined,
      createFieldOperationPluginRunner([denyPlugin])
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    // The import creates the symmetric field of a two-way Link in the linked
    // table, so the field-operation plugins must vet it before anything persists.
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('test.side_effect_field_denied');
    expect(tableCreationService.lastInput).toBeUndefined();
  });

  it('derives single-value multiplicity for lookup fields over manyOne links when isMultipleCellValue is omitted', async () => {
    const sourceTableId = `tbl${'a'.repeat(16)}`;
    const targetTableId = `tbl${'b'.repeat(16)}`;
    const linkFieldId = `fld${'l'.repeat(16)}`;
    const lookupFieldId = `fld${'k'.repeat(16)}`;
    const targetPrimaryId = `fld${'p'.repeat(16)}`;
    const targetNumberId = `fld${'n'.repeat(16)}`;
    const hostNumberId = `fld${'h'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            id: sourceTableId,
            name: 'Source',
            fields: [
              { name: 'Name', type: 'singleLineText', isPrimary: true },
              {
                id: linkFieldId,
                name: 'Parent',
                type: 'link',
                options: {
                  relationship: 'manyOne',
                  foreignTableId: targetTableId,
                  lookupFieldId: targetPrimaryId,
                  isOneWay: true,
                },
              },
              {
                id: lookupFieldId,
                name: 'Parent Score',
                type: 'lookup',
                options: {
                  linkFieldId,
                  foreignTableId: targetTableId,
                  lookupFieldId: targetNumberId,
                  filter: {
                    conjunction: 'and',
                    filterSet: [
                      {
                        fieldId: targetNumberId,
                        operator: '=',
                        isSymbol: true,
                        value: hostNumberId,
                      },
                    ],
                  },
                },
              },
              { id: hostNumberId, name: 'Expected Score', type: 'number' },
            ],
          },
          {
            id: targetTableId,
            name: 'Target',
            fields: [
              { id: targetPrimaryId, name: 'Name', type: 'singleLineText', isPrimary: true },
              { id: targetNumberId, name: 'Score', type: 'number' },
            ],
          },
        ],
      })
    );
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    const createdSource = tableCreationService.lastInput?.tables.find(
      (table) => table.name().toString() === 'Source'
    );
    const createdLookup = createdSource
      ?.getFields()
      .find((field) => field.name().toString() === 'Parent Score');
    expect(createdLookup).toBeInstanceOf(LookupField);
    if (!(createdLookup instanceof LookupField)) {
      throw new Error('Expected created lookup field');
    }
    expect(createdLookup.isMultipleCellValue()._unsafeUnwrap().isMultiple()).toBe(false);
    const { fieldIdMap } = result._unsafeUnwrap();
    expect(createdLookup.lookupOptionsDto().filter).toMatchObject({
      filterSet: [
        {
          fieldId: fieldIdMap[targetNumberId],
          operator: 'is',
          value: { type: 'field', fieldId: fieldIdMap[hostNumberId] },
        },
      ],
    });
  });

  it('converges single-value multiplicity for nested same-table lookups regardless of field order', async () => {
    const tableId = `tbl${'s'.repeat(16)}`;
    const linkFieldId = `fld${'l'.repeat(16)}`;
    const outerLookupId = `fld${'o'.repeat(16)}`;
    const innerLookupId = `fld${'i'.repeat(16)}`;
    const primaryFieldId = `fld${'p'.repeat(16)}`;
    const numberFieldId = `fld${'n'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        tables: [
          {
            id: tableId,
            name: 'SelfNested',
            fields: [
              { id: primaryFieldId, name: 'Name', type: 'singleLineText', isPrimary: true },
              { id: numberFieldId, name: 'Score', type: 'number' },
              {
                id: linkFieldId,
                name: 'Parent',
                type: 'link',
                options: {
                  relationship: 'manyOne',
                  foreignTableId: tableId,
                  lookupFieldId: primaryFieldId,
                  isOneWay: true,
                },
              },
              {
                id: outerLookupId,
                name: 'Grandparent Score',
                type: 'lookup',
                options: {
                  linkFieldId,
                  foreignTableId: tableId,
                  lookupFieldId: innerLookupId,
                },
              },
              {
                id: innerLookupId,
                name: 'Parent Score',
                type: 'lookup',
                options: {
                  linkFieldId,
                  foreignTableId: tableId,
                  lookupFieldId: numberFieldId,
                },
              },
            ],
          },
        ],
      })
    );
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    const createdTable = tableCreationService.lastInput?.tables[0];
    const outerLookup = createdTable
      ?.getFields()
      .find((field) => field.name().toString() === 'Grandparent Score');
    const innerLookup = createdTable
      ?.getFields()
      .find((field) => field.name().toString() === 'Parent Score');
    expect(outerLookup).toBeInstanceOf(LookupField);
    expect(innerLookup).toBeInstanceOf(LookupField);
    expect((innerLookup as LookupField).isMultipleCellValue()._unsafeUnwrap().isMultiple()).toBe(
      false
    );
    expect((outerLookup as LookupField).isMultipleCellValue()._unsafeUnwrap().isMultiple()).toBe(
      false
    );
  });

  it('works out the storage names of a link instead of reading them from the archive', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'s'.repeat(16)}`;
    const titleId = `fld${'0'.repeat(16)}`;
    const manyOneId = `fld${'1'.repeat(16)}`;
    const oneWayId = `fld${'2'.repeat(16)}`;
    const unpairedId = `fld${'3'.repeat(16)}`;
    const link = (id: string, options: Record<string, unknown>) => ({
      id,
      name: id,
      type: 'link' as const,
      options: {
        foreignTableId: tableId,
        lookupFieldId: titleId,
        fkHostTableName: `bse${'x'.repeat(16)}.tbl${'x'.repeat(16)}`,
        selfKeyName: 'self_from_archive',
        foreignKeyName: 'foreign_from_archive',
        ...options,
      },
    });
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      new FakeDotTeaParser(
        ok({
          id: `bse${'o'.repeat(16)}`,
          tables: [
            {
              id: tableId,
              name: 'Links',
              fields: [
                { id: titleId, name: 'Name', type: 'singleLineText', isPrimary: true },
                link(manyOneId, { relationship: 'manyOne', isOneWay: true }),
                link(oneWayId, { relationship: 'manyMany', isOneWay: true }),
                link(unpairedId, {
                  relationship: 'manyMany',
                  symmetricFieldId: `fld${'4'.repeat(16)}`,
                }),
              ],
            },
          ],
        })
      ),
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const { fieldIdMap, tableIdMap } = (
      await handler.handle(createContext(), command)
    )._unsafeUnwrap();
    const storageOf = (id: string) => {
      const field = tableCreationService.lastInput?.tables[0]
        ?.getFields()
        .find((candidate) => candidate.id().toString() === fieldIdMap[id]) as LinkField;
      return {
        host: field.fkHostTableNameString()._unsafeUnwrap(),
        self: field.selfKeyNameString()._unsafeUnwrap(),
        foreign: field.foreignKeyNameString()._unsafeUnwrap(),
      };
    };

    expect(storageOf(manyOneId)).toEqual({
      host: `${baseId}.${tableIdMap[tableId]}`,
      self: '__id',
      foreign: `__fk_${fieldIdMap[manyOneId]}`,
    });
    for (const id of [oneWayId, unpairedId]) {
      expect(storageOf(id)).toEqual({
        host: expect.stringContaining(`${baseId}.junction_${fieldIdMap[id]}`),
        self: expect.stringMatching(/^__fk_/),
        foreign: `__fk_${fieldIdMap[id]}`,
      });
    }
  });

  it('pairs reciprocal two-way oneOne links onto one hosting FK column while preserving host direction', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'s'.repeat(16)}`;
    const titleId = `fld${'0'.repeat(16)}`;
    const forwardId = `fld${'z'.repeat(16)}`;
    const reverseId = `fld${'a'.repeat(16)}`;

    const parser = new FakeDotTeaParser(
      ok({
        id: `bse${'o'.repeat(16)}`,
        tables: [
          {
            id: tableId,
            name: 'Self OneOne',
            fields: [
              { id: titleId, name: 'Name', type: 'singleLineText', isPrimary: true },
              {
                id: reverseId,
                name: 'Reverse',
                type: 'link',
                options: {
                  relationship: 'oneOne',
                  foreignTableId: tableId,
                  lookupFieldId: titleId,
                  isOneWay: false,
                  symmetricFieldId: forwardId,
                  fkHostTableName: `bse${'o'.repeat(16)}.${tableId}`,
                  selfKeyName: `__fk_${forwardId}`,
                  foreignKeyName: '__id',
                },
              },
              {
                id: forwardId,
                name: 'Forward',
                type: 'link',
                options: {
                  relationship: 'oneOne',
                  foreignTableId: tableId,
                  lookupFieldId: titleId,
                  isOneWay: false,
                  symmetricFieldId: reverseId,
                  fkHostTableName: `bse${'o'.repeat(16)}.${tableId}`,
                  selfKeyName: '__id',
                  foreignKeyName: `__fk_${forwardId}`,
                },
              },
            ],
          },
        ],
      })
    );
    const tableCreationService = new FakeTableCreationService();
    const handler = new ImportDotTeaStructureHandler(
      parser,
      new FakeForeignTableLoaderService() as never,
      new FakeTableRepository(),
      tableCreationService as never,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const command = ImportDotTeaStructureCommand.createFromBuffer({
      baseId,
      dotTeaData: new Uint8Array([1]),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error(result.error.message);

    const createdTable = tableCreationService.lastInput?.tables[0];
    const mappedTableId = result.value.tableIdMap[tableId];
    const mappedForwardId = result.value.fieldIdMap[forwardId];
    const mappedReverseId = result.value.fieldIdMap[reverseId];
    const forwardField = createdTable
      ?.getFields()
      .find((field) => field.id().toString() === mappedForwardId);
    const reverseField = createdTable
      ?.getFields()
      .find((field) => field.id().toString() === mappedReverseId);

    expect(forwardField).toBeInstanceOf(LinkField);
    expect(reverseField).toBeInstanceOf(LinkField);
    expect((forwardField as LinkField).fkHostTableNameString()._unsafeUnwrap()).toBe(
      `${baseId}.${mappedTableId}`
    );
    expect((forwardField as LinkField).selfKeyNameString()._unsafeUnwrap()).toBe('__id');
    expect((forwardField as LinkField).foreignKeyNameString()._unsafeUnwrap()).toBe(
      `__fk_${mappedForwardId}`
    );
    expect((reverseField as LinkField).fkHostTableNameString()._unsafeUnwrap()).toBe(
      `${baseId}.${mappedTableId}`
    );
    expect((reverseField as LinkField).selfKeyNameString()._unsafeUnwrap()).toBe(
      `__fk_${mappedForwardId}`
    );
    expect((reverseField as LinkField).foreignKeyNameString()._unsafeUnwrap()).toBe('__id');
  });
});
