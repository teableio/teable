import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { FieldCreationSideEffectService } from '../application/services/FieldCreationSideEffectService';
import { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableFieldLimitFieldOperationPlugin } from '../application/services/TableFieldLimitFieldOperationPlugin';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type {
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
import type { FormulaField } from '../domain/table/fields/types/FormulaField';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import type { LookupField } from '../domain/table/fields/types/LookupField';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import { ViewName } from '../domain/table/views/ViewName';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import {
  FieldOperationKind,
  FieldOperationTargetKind,
  type IFieldOperationPlugin,
} from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { TableRecordReadModel } from '../ports/TableRecordReadModel';
import type { ITableRepository } from '../ports/TableRepository';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import {
  flattenUndoRedoCommands,
  type UndoRedoApplyFieldSnapshotCommandData,
  type UndoRedoDeleteFieldCommandData,
} from '../ports/UndoRedoStore';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { CreateFieldsCommand } from './CreateFieldsCommand';
import { CreateFieldsHandler } from './CreateFieldsHandler';
import {
  createFieldOperationPluginRunner,
  createTrackedFieldOperationPlugin,
} from './fieldOperationPluginRunnerTestUtils';

const createContext = (windowId?: string): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  ...(windowId ? { windowId } : {}),
});

class InMemoryTableRepository implements ITableRepository {
  tables: Table[] = [];

  async insert(_context: IExecutionContext, table: Table) {
    this.tables.push(table);
    return ok(table);
  }

  async insertMany(_context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.tables.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    if (!match) {
      return err(domainError.notFound({ message: 'Not found' }));
    }
    return ok(match);
  }

  async find(
    _context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    _options?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index === -1) {
      return err(domainError.notFound({ message: 'Not found' }));
    }
    this.tables[index] = table;
    return ok(undefined);
  }

  async restore(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async delete(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  lastMutateSpec: ISpecification<Table, ITableSpecVisitor> | undefined;

  async ensureActorColumns(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }

  async insert(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }

  async insertMany(_context: IExecutionContext, _tables: ReadonlyArray<Table>) {
    return ok(undefined);
  }

  async update(
    _context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ) {
    this.lastMutateSpec = mutateSpec;
    return ok(table);
  }

  async delete(_context: IExecutionContext, _table: Table) {
    return ok(undefined);
  }
}

class FakeEventBus implements IEventBus {
  async publish(_context: IExecutionContext, _event: IDomainEvent) {
    return ok(undefined);
  }

  async publishMany(_context: IExecutionContext, _events: ReadonlyArray<IDomainEvent>) {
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

class TrackingUndoRedoService {
  recordEntryCalls = 0;
  latestEntry: UndoRedoStackEntryInput | undefined;

  async recordEntry(
    _context: IExecutionContext,
    _tableId: TableId,
    entry: UndoRedoStackEntryInput
  ) {
    this.recordEntryCalls += 1;
    this.latestEntry = entry;
    return ok(undefined);
  }

  async appendEntry(
    _context: IExecutionContext,
    _tableId: TableId,
    entry: UndoRedoStackEntryInput
  ) {
    this.recordEntryCalls += 1;
    this.latestEntry = entry;
    return ok(undefined);
  }
}

class CountingTableMapper extends DefaultTableMapper {
  conversions = 0;

  override toDTO(table: Table) {
    this.conversions += 1;
    return super.toDTO(table);
  }
}

const createSnapshotService = (
  records: ReadonlyArray<TableRecordReadModel> = [],
  mapper = new DefaultTableMapper()
) =>
  new FieldUndoRedoSnapshotService(mapper, {
    find: async () => ok({ records, total: records.length }),
    findOne: async () => {
      throw new Error('Snapshot capture must use the projected record query');
    },
    findStream: () => {
      throw new Error('Snapshot capture must use the projected record query');
    },
  });

const buildTable = (params: {
  baseId: string;
  tableId: string;
  tableName: string;
  primaryFieldId: string;
}) =>
  Table.builder()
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

describe('CreateFieldsHandler', () => {
  it('creates multiple formulas that depend on the same same-table field in one batch', async () => {
    const baseId = `bse${'m'.repeat(16)}`;
    const tableId = `tbl${'n'.repeat(16)}`;
    const primaryFieldId = `fld${'o'.repeat(16)}`;
    const numberFieldId = `fld${'p'.repeat(16)}`;
    const formulaAId = `fld${'q'.repeat(16)}`;
    const formulaBId = `fld${'r'.repeat(16)}`;

    const tableRepository = new InMemoryTableRepository();
    const tableSchemaRepository = new FakeTableSchemaRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      tableSchemaRepository,
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      fieldCreationSideEffectService,
      new ForeignTableLoaderService(tableRepository),
      {
        appendEntry: async () => ok(undefined),
      } as unknown as UndoRedoStackService,
      {
        capture: async () =>
          ok({
            field: {
              id: numberFieldId,
              name: 'Snapshot',
              type: 'number',
            },
            views: [],
          }),
      } as unknown as FieldUndoRedoSnapshotService,
      createFieldOperationPluginRunner()
    );

    const hostTable = buildTable({
      baseId,
      tableId,
      tableName: 'Host Table',
      primaryFieldId,
    });
    await tableRepository.insert(createContext(), hostTable);

    const command = CreateFieldsCommand.create({
      baseId,
      tableId,
      fields: [
        {
          id: numberFieldId,
          name: 'Amount',
          type: 'number',
        },
        {
          id: formulaAId,
          name: 'Amount Plus One',
          type: 'formula',
          options: {
            expression: `{${numberFieldId}} + 1`,
          },
        },
        {
          id: formulaBId,
          name: 'Amount Plus Two',
          type: 'formula',
          options: {
            expression: `{${numberFieldId}} + 2`,
          },
        },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    const createdFields = result._unsafeUnwrap().fields;
    expect(createdFields.map((field) => field.id().toString())).toEqual([
      numberFieldId,
      formulaAId,
      formulaBId,
    ]);

    const updatedTable = tableRepository.tables.find((entry) => entry.id().equals(hostTable.id()))!;
    const numberField = updatedTable
      .getField((field) => field.id().equals(FieldId.create(numberFieldId)._unsafeUnwrap()))
      ._unsafeUnwrap();
    expect(numberField.dependents().map((id) => id.toString())).toEqual([formulaAId, formulaBId]);

    const visitCounts = {
      addField: 0,
      addFields: 0,
      updateViewColumnMeta: 0,
    };
    const visitResult = tableSchemaRepository.lastMutateSpec?.accept({
      visit: () => ok(undefined),
      visitTableAddField: () => {
        visitCounts.addField += 1;
        return ok(undefined);
      },
      visitTableAddFields: () => {
        visitCounts.addFields += 1;
        return ok(undefined);
      },
      visitTableUpdateViewColumnMeta: () => {
        visitCounts.updateViewColumnMeta += 1;
        return ok(undefined);
      },
    } as unknown as ITableSpecVisitor<void>);
    expect(visitResult?.isOk()).toBe(true);
    expect(visitCounts).toEqual({
      addField: 0,
      addFields: 1,
      updateViewColumnMeta: 1,
    });
  });

  it('uses Label for omitted batch link displays and preserves explicit displays', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const hostTableId = `tbl${'b'.repeat(16)}`;
    const foreignTableId = `tbl${'c'.repeat(16)}`;
    const primaryId = `fld${'d'.repeat(16)}`;
    const labelId = `fld${'e'.repeat(16)}`;
    const repository = new InMemoryTableRepository();
    repository.tables.push(
      buildTable({
        baseId,
        tableId: hostTableId,
        tableName: 'Host',
        primaryFieldId: `fld${'f'.repeat(16)}`,
      }),
      buildTable({
        baseId,
        tableId: foreignTableId,
        tableName: 'Target',
        primaryFieldId: primaryId,
      })
    );
    const flow = new TableUpdateFlow(
      repository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const handler = new CreateFieldsHandler(
      flow,
      new FieldCreationSideEffectService(flow),
      new ForeignTableLoaderService(repository),
      new TrackingUndoRedoService() as unknown as UndoRedoStackService,
      createSnapshotService(),
      createFieldOperationPluginRunner()
    );
    const labelResult = await handler.handle(
      createContext(),
      CreateFieldsCommand.create({
        baseId,
        tableId: foreignTableId,
        fields: [{ id: labelId, type: 'singleLineText', name: 'Label' }],
      })._unsafeUnwrap()
    );
    expect(labelResult.isOk()).toBe(true);
    const result = await handler.handle(
      createContext(),
      CreateFieldsCommand.create({
        baseId,
        tableId: hostTableId,
        fields: [
          {
            type: 'link',
            name: 'Default display',
            options: { relationship: 'manyOne', foreignTableId, isOneWay: true },
          },
          {
            type: 'link',
            name: 'Explicit display',
            options: {
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: primaryId,
              isOneWay: true,
            },
          },
        ],
      })._unsafeUnwrap()
    );
    const links = result
      ._unsafeUnwrap()
      .fields.filter((field): field is LinkField => field.type().toString() === 'link');
    expect(links.map((field) => field.lookupFieldId().toString())).toEqual([labelId, primaryId]);
  });

  it('creates same-table dependent fields and applies link side effects once', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const hostTableId = `tbl${'b'.repeat(16)}`;
    const foreignTableId = `tbl${'c'.repeat(16)}`;
    const hostPrimaryId = `fld${'d'.repeat(16)}`;
    const foreignPrimaryId = `fld${'e'.repeat(16)}`;
    const linkFieldId = `fld${'f'.repeat(16)}`;
    const lookupFieldId = `fld${'g'.repeat(16)}`;

    const tableRepository = new InMemoryTableRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const { plugin, calls } = createTrackedFieldOperationPlugin([FieldOperationKind.create]);
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      fieldCreationSideEffectService,
      new ForeignTableLoaderService(tableRepository),
      {
        appendEntry: async () => ok(undefined),
      } as unknown as UndoRedoStackService,
      {
        capture: async () => err(domainError.unexpected({ message: 'unreachable' })),
      } as unknown as FieldUndoRedoSnapshotService,
      createFieldOperationPluginRunner([plugin])
    );

    tableRepository.tables.push(
      buildTable({
        baseId,
        tableId: hostTableId,
        tableName: 'Host',
        primaryFieldId: hostPrimaryId,
      }),
      buildTable({
        baseId,
        tableId: foreignTableId,
        tableName: 'Foreign',
        primaryFieldId: foreignPrimaryId,
      })
    );

    const command = CreateFieldsCommand.create({
      baseId,
      tableId: hostTableId,
      fields: [
        {
          id: linkFieldId,
          type: 'link',
          name: 'Projects',
          options: {
            relationship: 'manyMany',
            foreignTableId,
            lookupFieldId: foreignPrimaryId,
          },
        },
        {
          id: lookupFieldId,
          type: 'lookup',
          name: 'Project Name',
          options: {
            linkFieldId,
            foreignTableId,
            lookupFieldId: foreignPrimaryId,
          },
        },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }

    expect(result.value.fields.map((field) => field.id().toString())).toEqual([
      linkFieldId,
      lookupFieldId,
    ]);

    const hostTable = tableRepository.tables.find((table) => table.id().toString() === hostTableId);
    const foreignTable = tableRepository.tables.find(
      (table) => table.id().toString() === foreignTableId
    );
    expect(hostTable).toBeDefined();
    expect(foreignTable).toBeDefined();
    if (!hostTable || !foreignTable) {
      return;
    }

    const lookupField = hostTable.getField(
      (field): field is LookupField => field.id().toString() === lookupFieldId
    );
    expect(lookupField.isOk()).toBe(true);
    expect(
      foreignTable.getFields().filter((field) => field.type().toString() === 'link')
    ).toHaveLength(1);
    expect(calls.prepare).toHaveLength(3);
    expect(calls.guard).toHaveLength(3);
    expect(calls.beforePersist).toHaveLength(3);
    expect(calls.afterCommit).toHaveLength(3);
    const sideEffectPrepare = calls.prepare.filter((call) => call.target.kind === 'sideEffect');
    const directPrepare = calls.prepare.filter((call) => call.target.kind === 'direct');
    expect(directPrepare).toHaveLength(2);
    expect(sideEffectPrepare).toHaveLength(1);
    expect(sideEffectPrepare[0]?.table.id().toString()).toBe(foreignTableId);
    expect(
      calls.beforePersist.filter((call) => call.target.kind === 'sideEffect')[0]?.result
    ).toBeDefined();
  });

  it('creates a rollup with the field of its own table it sums, in either order', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'b'.repeat(16)}`;
    const primaryFieldId = `fld${'c'.repeat(16)}`;
    const linkFieldId = `fld${'d'.repeat(16)}`;
    const tableRepository = new InMemoryTableRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      new ForeignTableLoaderService(tableRepository),
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      createSnapshotService(),
      createFieldOperationPluginRunner()
    );
    tableRepository.tables.push(
      buildTable({ baseId, tableId, tableName: 'Tasks', primaryFieldId })
    );
    const create = async (fields: ReadonlyArray<unknown>) =>
      (
        await handler.handle(
          createContext(),
          CreateFieldsCommand.create({ baseId, tableId, fields })._unsafeUnwrap()
        )
      )
        ._unsafeUnwrap()
        .fields.map((field) => field.id().toString());

    await create([
      {
        id: linkFieldId,
        type: 'link',
        name: 'Subtasks',
        options: {
          relationship: 'manyMany',
          foreignTableId: tableId,
          lookupFieldId: primaryFieldId,
          isOneWay: true,
        },
      },
    ]);
    for (const [index, reverse] of [false, true].entries()) {
      const amountId = `fld${'e'.repeat(15)}${index}`;
      const totalId = `fld${'f'.repeat(15)}${index}`;
      const fields = [
        { id: amountId, type: 'number', name: `Amount ${index}` },
        {
          id: totalId,
          type: 'rollup',
          name: `Total ${index}`,
          options: { expression: 'sum({values})' },
          config: { linkFieldId, foreignTableId: tableId, lookupFieldId: amountId },
        },
      ];
      if (reverse) fields.reverse();
      expect(await create(fields)).toEqual(fields.map((field) => field.id));
    }
  });

  it('records one batch undo/redo entry and resolves same-batch dependencies before creation', async () => {
    const baseId = `bse${'h'.repeat(16)}`;
    const tableId = `tbl${'i'.repeat(16)}`;
    const primaryFieldId = `fld${'j'.repeat(16)}`;
    const numberFieldId = `fld${'k'.repeat(16)}`;
    const formulaFieldId = `fld${'l'.repeat(16)}`;

    const tableRepository = new InMemoryTableRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const fieldCreationSideEffectService = new FieldCreationSideEffectService(tableUpdateFlow);
    const undoRedoService = new TrackingUndoRedoService();
    const mapper = new CountingTableMapper();
    const snapshotService = createSnapshotService(
      [
        {
          id: `rec${'m'.repeat(16)}`,
          fields: { [numberFieldId]: 42 },
          version: 1,
          createdByActorType: null,
          createdByActorId: null,
          lastModifiedByActorType: null,
          lastModifiedByActorId: null,
        },
        {
          id: `rec${'n'.repeat(16)}`,
          fields: {},
          version: 1,
          createdByActorType: null,
          createdByActorId: null,
          lastModifiedByActorType: null,
          lastModifiedByActorId: null,
        },
      ],
      mapper
    );
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      fieldCreationSideEffectService,
      new ForeignTableLoaderService(tableRepository),
      undoRedoService as unknown as UndoRedoStackService,
      snapshotService,
      createFieldOperationPluginRunner()
    );

    tableRepository.tables.push(
      buildTable({
        baseId,
        tableId,
        tableName: 'Host',
        primaryFieldId,
      })
    );

    const command = CreateFieldsCommand.create({
      baseId,
      tableId,
      fields: [
        {
          id: formulaFieldId,
          type: 'formula',
          name: 'Amount',
          options: {
            expression: `{${numberFieldId}}`,
          },
        },
        {
          id: numberFieldId,
          type: 'number',
          name: 'Amount',
        },
      ],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext('win-create-fields'), command);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }

    expect(result.value.fields.map((field) => field.id().toString())).toEqual([
      formulaFieldId,
      numberFieldId,
    ]);
    expect(result.value.fields.map((field) => field.name().toString())).toEqual([
      'Amount 2',
      'Amount',
    ]);
    const createdFormula = result.value.table.getField(
      (field): field is FormulaField => field.id().toString() === formulaFieldId
    );
    expect(createdFormula.isOk()).toBe(true);
    expect(mapper.conversions).toBe(1);
    expect(undoRedoService.recordEntryCalls).toBe(1);

    const undoLeaves = flattenUndoRedoCommands(
      undoRedoService.latestEntry?.undoCommand as never
    ).filter((leaf): leaf is UndoRedoDeleteFieldCommandData => leaf.type === 'DeleteField');
    expect(undoLeaves.map((leaf) => leaf.type)).toEqual(['DeleteField', 'DeleteField']);
    expect(undoLeaves.map((leaf) => leaf.payload.fieldId)).toEqual([formulaFieldId, numberFieldId]);

    const redoLeaves = flattenUndoRedoCommands(
      undoRedoService.latestEntry?.redoCommand as never
    ).filter(
      (leaf): leaf is UndoRedoApplyFieldSnapshotCommandData => leaf.type === 'ApplyFieldSnapshot'
    );
    expect(redoLeaves.map((leaf) => leaf.type)).toEqual([
      'ApplyFieldSnapshot',
      'ApplyFieldSnapshot',
    ]);
    expect(redoLeaves.map((leaf) => leaf.payload.snapshot.field.id)).toEqual([
      numberFieldId,
      formulaFieldId,
    ]);
    const numberSnapshot = redoLeaves[0]!.payload.snapshot;
    const formulaSnapshot = redoLeaves[1]!.payload.snapshot;
    expect(numberSnapshot.field).toMatchObject({
      id: numberFieldId,
      type: 'number',
      name: 'Amount',
    });
    expect(numberSnapshot.records).toEqual([
      { recordId: `rec${'m'.repeat(16)}`, value: 42 },
      { recordId: `rec${'n'.repeat(16)}`, value: null },
    ]);
    expect(formulaSnapshot.field).toMatchObject({
      id: formulaFieldId,
      type: 'formula',
      options: { expression: `{${numberFieldId}}` },
    });
    expect(formulaSnapshot.records).toBeUndefined();
    for (const snapshot of [numberSnapshot, formulaSnapshot]) {
      expect(snapshot.views).toEqual([
        expect.objectContaining({
          viewId: result.value.table.views()[0]!.id().toString(),
          orderedFieldIds: [primaryFieldId, numberFieldId, formulaFieldId],
        }),
      ]);
    }
  });

  it('returns what undoes it without recording that, for a command that wants it so', async () => {
    const [baseId, tableId] = [`bse${'h'.repeat(16)}`, `tbl${'i'.repeat(16)}`];
    const fieldId = `fld${'k'.repeat(16)}`;
    const tableRepository = new InMemoryTableRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const undoRedoService = new TrackingUndoRedoService();
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      new ForeignTableLoaderService(tableRepository),
      undoRedoService as unknown as UndoRedoStackService,
      createSnapshotService(),
      createFieldOperationPluginRunner()
    );
    tableRepository.tables.push(
      buildTable({ baseId, tableId, tableName: 'Host', primaryFieldId: `fld${'j'.repeat(16)}` })
    );
    const command = CreateFieldsCommand.create(
      { baseId, tableId, fields: [{ id: fieldId, type: 'number', name: 'Amount' }] },
      { undoEntry: 'returned' }
    )._unsafeUnwrap();

    const created = await handler.handle(createContext('win-create-fields'), command);

    expect(undoRedoService.recordEntryCalls).toBe(0);
    const { undoCommand, redoCommand } = created._unsafeUnwrap().undoEntry!;
    expect(flattenUndoRedoCommands(undoCommand)).toMatchObject([
      { type: 'DeleteField', payload: { fieldId } },
    ]);
    expect(flattenUndoRedoCommands(redoCommand)).toMatchObject([
      { type: 'ApplyFieldSnapshot', payload: { snapshot: { field: { id: fieldId } } } },
    ]);
  });

  it('restores full view column metadata while ignoring deleted views and keeping defaults for new views', async () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'b'.repeat(16)}`;
    const primaryFieldId = `fld${'c'.repeat(16)}`;
    const restoredFieldId = `fld${'d'.repeat(16)}`;
    const deletedViewId = `viw${'z'.repeat(16)}`;

    const tableRepository = new InMemoryTableRepository();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      new ForeignTableLoaderService(tableRepository),
      new TrackingUndoRedoService() as unknown as UndoRedoStackService,
      createSnapshotService([]),
      createFieldOperationPluginRunner()
    );

    const builder = Table.builder()
      .withId(TableId.create(tableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Restore Meta Table')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(FieldId.create(primaryFieldId)._unsafeUnwrap())
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();
    builder.view().grid().withName(ViewName.create('Grid 2')._unsafeUnwrap()).done();
    const hostTable = builder.build()._unsafeUnwrap();
    const [gridView1] = hostTable.views();
    await tableRepository.insert(createContext(), hostTable);

    const command = CreateFieldsCommand.create(
      {
        baseId,
        tableId,
        fields: [
          {
            id: restoredFieldId,
            type: 'number',
            name: 'Amount',
            dbFieldName: 'amount_restored',
          },
        ],
      },
      {
        restoreColumnMeta: {
          [restoredFieldId]: {
            [gridView1!.id().toString()]: {
              order: 0.5,
              hidden: true,
              width: 240,
              statisticFunc: 'sum',
            },
            [deletedViewId]: {
              order: 9,
              hidden: true,
            },
          },
        },
      }
    )._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    const updatedViews = result.value.table.views();
    const view1Meta = updatedViews[0]!.columnMeta()._unsafeUnwrap().toDto();
    const view2Meta = updatedViews[1]!.columnMeta()._unsafeUnwrap().toDto();

    expect(view1Meta[restoredFieldId]).toEqual({
      order: 0.5,
      hidden: true,
      width: 240,
      statisticFunc: 'sum',
    });
    expect(view2Meta[restoredFieldId]).toEqual(
      expect.objectContaining({
        order: expect.any(Number),
      })
    );
    expect(view2Meta[restoredFieldId]?.hidden).toBeUndefined();
  });

  it('rejects combining columnMeta and restoreColumnMeta options', () => {
    const baseId = `bse${'a'.repeat(16)}`;
    const tableId = `tbl${'b'.repeat(16)}`;
    const fieldId = `fld${'c'.repeat(16)}`;
    const viewId = `viw${'d'.repeat(16)}`;

    const result = CreateFieldsCommand.create(
      {
        baseId,
        tableId,
        fields: [{ id: fieldId, type: 'singleLineText', name: 'Notes' }],
      },
      {
        columnMeta: { [fieldId]: { [viewId]: { order: 1 } } },
        restoreColumnMeta: { [fieldId]: { [viewId]: { order: 1, hidden: true } } },
      }
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('cannot combine');
  });

  it('executes direct FieldOperationPlugin hooks and blocks creation when a direct plugin rejects', async () => {
    const baseId = `bse${'e'.repeat(16)}`;
    const foreignBaseId = `bse${'f'.repeat(16)}`;
    const hostTableId = `tbl${'1'.repeat(16)}`;
    const foreignTableId = `tbl${'2'.repeat(16)}`;
    const hostPrimaryId = `fld${'1'.repeat(16)}`;
    const foreignPrimaryId = `fld${'2'.repeat(16)}`;
    const linkFieldId = `fld${'3'.repeat(16)}`;

    const hostTable = buildTable({
      baseId,
      tableId: hostTableId,
      tableName: 'Host',
      primaryFieldId: hostPrimaryId,
    });
    const foreignTable = buildTable({
      baseId: foreignBaseId,
      tableId: foreignTableId,
      tableName: 'Foreign',
      primaryFieldId: foreignPrimaryId,
    });

    // 1. Direct plugin runs prepare -> guard -> beforePersist -> afterCommit on success
    const tableRepositoryOk = new InMemoryTableRepository();
    await tableRepositoryOk.insert(createContext(), hostTable);
    await tableRepositoryOk.insert(createContext(), foreignTable);
    const tableUpdateFlowOk = new TableUpdateFlow(
      tableRepositoryOk,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const { plugin: trackedPlugin, calls } = createTrackedFieldOperationPlugin(
      [FieldOperationKind.create],
      { name: 'direct-tracker' }
    );
    const handlerOk = new CreateFieldsHandler(
      tableUpdateFlowOk,
      new FieldCreationSideEffectService(tableUpdateFlowOk),
      new ForeignTableLoaderService(tableRepositoryOk),
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(new DefaultTableMapper(), {} as never),
      createFieldOperationPluginRunner([trackedPlugin])
    );

    const command = CreateFieldsCommand.create({
      baseId,
      tableId: hostTableId,
      fields: [
        {
          id: linkFieldId,
          type: 'link',
          name: 'Cross Base Link',
          options: {
            baseId: foreignBaseId,
            relationship: 'manyOne',
            foreignTableId,
            lookupFieldId: foreignPrimaryId,
            isOneWay: true,
          },
        },
      ],
    })._unsafeUnwrap();

    const okResult = await handlerOk.handle(createContext(), command);
    expect(okResult.isOk()).toBe(true);
    expect(
      calls.prepare.filter((call) => call.target.kind === FieldOperationTargetKind.direct)
    ).toHaveLength(1);
    expect(
      calls.guard.filter((call) => call.target.kind === FieldOperationTargetKind.direct)
    ).toHaveLength(1);
    expect(
      calls.beforePersist.filter((call) => call.target.kind === FieldOperationTargetKind.direct)
    ).toEqual([
      expect.objectContaining({
        isTransactionBound: true,
        result: expect.objectContaining({ createdField: expect.anything() }),
      }),
    ]);
    expect(
      calls.afterCommit.filter((call) => call.target.kind === FieldOperationTargetKind.direct)
    ).toEqual([
      expect.objectContaining({
        isTransactionBound: false,
        result: expect.objectContaining({ createdField: expect.anything() }),
      }),
    ]);

    // 2. Direct plugin rejecting in prepare (like CrossBaseLinkAccessFieldOperationPlugin) aborts persist
    const tableRepositoryDenied = new InMemoryTableRepository();
    await tableRepositoryDenied.insert(createContext(), hostTable);
    await tableRepositoryDenied.insert(createContext(), foreignTable);
    const tableUpdateFlowDenied = new TableUpdateFlow(
      tableRepositoryDenied,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const denyForeignReadPlugin: IFieldOperationPlugin<undefined> = {
      name: 'deny-cross-base-read',
      supports: (op) => op === FieldOperationKind.create,
      prepare: (ctx) => {
        if (ctx.target.kind !== FieldOperationTargetKind.direct) return ok(undefined);
        return err(
          domainError.forbidden({
            code: 'cross_base_link.foreign_table_read_forbidden',
            message: 'Foreign base read denied',
          })
        );
      },
    };
    const handlerDenied = new CreateFieldsHandler(
      tableUpdateFlowDenied,
      new FieldCreationSideEffectService(tableUpdateFlowDenied),
      new ForeignTableLoaderService(tableRepositoryDenied),
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(new DefaultTableMapper(), {} as never),
      createFieldOperationPluginRunner([denyForeignReadPlugin])
    );

    const deniedResult = await handlerDenied.handle(createContext(), command);
    expect(deniedResult.isErr()).toBe(true);
    expect(deniedResult._unsafeUnwrapErr().code).toBe(
      'cross_base_link.foreign_table_read_forbidden'
    );
    expect(
      tableRepositoryDenied.tables
        .find((t) => t.id().toString() === hostTableId)!
        .getField((f) => f.id().toString() === linkFieldId)
        .isErr()
    ).toBe(true);
  });

  it('passes the full same-batch candidate table to direct plugins when a batch formula references another batch field', async () => {
    const baseId = `bse${'9'.repeat(16)}`;
    const tableId = `tbl${'9'.repeat(16)}`;
    const primaryId = `fld${'1'.repeat(16)}`;
    const numberFieldId = `fld${'2'.repeat(16)}`;
    const formulaFieldId = `fld${'3'.repeat(16)}`;

    const tableRepository = new InMemoryTableRepository();
    await tableRepository.insert(
      createContext(),
      buildTable({ baseId, tableId, tableName: 'Batch Formula', primaryFieldId: primaryId })
    );
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );

    const seenFormulaCandidateHasRef: boolean[] = [];
    const formulaCandidateCheckPlugin: IFieldOperationPlugin<undefined> = {
      name: 'batch-formula-candidate-check',
      supports: (op) => op === FieldOperationKind.create,
      guard: (ctx) => {
        if (
          ctx.target.kind === FieldOperationTargetKind.direct &&
          ctx.payload.candidateField?.id().toString() === formulaFieldId
        ) {
          const hasBatchNumber = ctx.table
            .getFields()
            .some((field) => field.id().toString() === numberFieldId);
          const hasBatchFormula = ctx.table
            .getFields()
            .some((field) => field.id().toString() === formulaFieldId);
          seenFormulaCandidateHasRef.push(hasBatchNumber && hasBatchFormula);
        }
        return ok(undefined);
      },
    };

    const handler = new CreateFieldsHandler(
      tableUpdateFlow,
      new FieldCreationSideEffectService(tableUpdateFlow),
      new ForeignTableLoaderService(tableRepository),
      { appendEntry: async () => ok(undefined) } as unknown as UndoRedoStackService,
      new FieldUndoRedoSnapshotService(new DefaultTableMapper(), {} as never),
      createFieldOperationPluginRunner([
        formulaCandidateCheckPlugin,
        new TableFieldLimitFieldOperationPlugin(),
      ])
    );

    const context = {
      ...createContext(),
      config: { tableLimits: { tableSchema: { maxFieldsPerTable: 3 } } },
    };
    const result = await handler.handle(
      context,
      CreateFieldsCommand.create({
        baseId,
        tableId,
        fields: [
          { id: numberFieldId, type: 'number', name: 'Value' },
          {
            id: formulaFieldId,
            type: 'formula',
            name: 'Doubled',
            options: { expression: `{${numberFieldId}} * 2` },
          },
        ],
      })._unsafeUnwrap()
    );

    expect(result.isOk()).toBe(true);
    expect(seenFormulaCandidateHasRef).toEqual([true]);

    const overflow = await handler.handle(
      context,
      CreateFieldsCommand.create({
        baseId,
        tableId,
        fields: [{ type: 'singleLineText', name: 'Fourth column' }],
      })._unsafeUnwrap()
    );
    expect(overflow._unsafeUnwrapErr().code).toBe('validation.field.max_column_limit');
  });
});
