import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { ActorId } from '../../domain/shared/ActorId';
import { domainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { FieldName } from '../../domain/table/fields/FieldName';
import type { LinkForeignTableReference } from '../../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import type { ITableRepository } from '../../ports/TableRepository';
import type {
  ITableSchemaRepository,
  TableSchemaInsertManyOptions,
} from '../../ports/TableSchemaRepository';
import { TableCreationService, withCreatedTableActorStorage } from './TableCreationService';

const createContext = (): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return { operationAttribution: startOperationAttribution(), actorId };
};

const buildTable = (baseSeed: string, tableSeed: string) => {
  const baseId = BaseId.create(`bse${baseSeed.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${tableSeed.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create(`Table ${tableSeed}`)._unsafeUnwrap();
  const fieldName = FieldName.create('Title')._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder.field().singleLineText().withName(fieldName).primary().done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

class FakeTableRepository implements ITableRepository {
  inserted: Table[] = [];

  async insert(_context: IExecutionContext, table: Table) {
    this.inserted.push(table);
    return ok(table);
  }

  async insertMany(_context: IExecutionContext, tables: ReadonlyArray<Table>) {
    this.inserted.push(...tables);
    return ok([...tables]);
  }

  async findOne() {
    return err(domainError.notFound({ message: 'not found' }));
  }

  async find() {
    return err(domainError.notFound({ message: 'not found' }));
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
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  async ensureActorColumns() {
    return ok(undefined);
  }

  inserted: Table[] = [];
  insertManyOptions: Array<TableSchemaInsertManyOptions | undefined> = [];

  async insert(_context: IExecutionContext, table: Table) {
    this.inserted.push(table);
    return ok(undefined);
  }

  async insertMany(
    _context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    options?: TableSchemaInsertManyOptions
  ) {
    this.inserted.push(...tables);
    this.insertManyOptions.push(options);
    return ok(undefined);
  }

  async update(_context: IExecutionContext, table: Table) {
    return ok(table);
  }

  async delete() {
    return ok(undefined);
  }
}

class FakeFieldCreationSideEffectService {
  calls: Array<{ table: Table; foreignTables: ReadonlyArray<Table> }> = [];

  async execute(
    _context: IExecutionContext,
    input: {
      table: Table;
      foreignTables: ReadonlyArray<Table>;
      tableState: ReadonlyMap<string, Table>;
      fields: ReadonlyArray<unknown>;
    }
  ) {
    this.calls.push({ table: input.table, foreignTables: input.foreignTables });
    return ok({ events: [] as IDomainEvent[], tableState: new Map(input.tableState) });
  }
}

describe('TableCreationService', () => {
  it('keeps source capability immutable and transfers pending creation events to the local table', () => {
    const source = buildTable('p', 'p');
    const created = withCreatedTableActorStorage(source)._unsafeUnwrap();

    expect(source.actorStorageVersion()).toBe(0);
    expect(created.actorStorageVersion()).toBe(1);
    expect(created.id().equals(source.id())).toBe(true);
    expect(source.pullDomainEvents()).toEqual([]);
    expect(created.pullDomainEvents().map((event) => event.name.toString())).toEqual([
      'TableCreated',
    ]);
  });

  it('returns empty results when no tables', async () => {
    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const sideEffectService = new FakeFieldCreationSideEffectService();
    const service = new TableCreationService(
      tableRepository,
      schemaRepository,
      sideEffectService as never
    );

    const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
    const externalTable = buildTable('a', 'b');

    const result = await service.execute(createContext(), {
      baseId,
      tables: [],
      externalTables: [externalTable],
      referencesByTable: [],
    });

    const payload = result._unsafeUnwrap();
    expect(payload.persistedTables).toHaveLength(0);
    expect(payload.tableState.get(externalTable.id().toString())).toBeDefined();
    expect(tableRepository.inserted).toHaveLength(0);
    expect(schemaRepository.inserted).toHaveLength(0);
    expect(sideEffectService.calls).toHaveLength(0);
  });

  it('sorts table inserts by foreign dependencies', async () => {
    const tableA = buildTable('c', 'a');
    const tableB = buildTable('c', 'b');
    const referencesByTable: ReadonlyArray<ReadonlyArray<LinkForeignTableReference>> = [
      [{ foreignTableId: tableA.id() }],
      [],
    ];

    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const sideEffectService = new FakeFieldCreationSideEffectService();
    const service = new TableCreationService(
      tableRepository,
      schemaRepository,
      sideEffectService as never
    );

    const result = await service.execute(createContext(), {
      baseId: tableA.baseId(),
      tables: [tableB, tableA],
      externalTables: [],
      referencesByTable,
    });

    const payload = result._unsafeUnwrap();
    expect(tableRepository.inserted[0]?.id().equals(tableA.id())).toBe(true);
    expect(tableRepository.inserted[1]?.id().equals(tableB.id())).toBe(true);
    expect(payload.persistedTables[0]?.id().equals(tableB.id())).toBe(true);
    expect(payload.persistedTables[1]?.id().equals(tableA.id())).toBe(true);
    expect(sideEffectService.calls).toHaveLength(2);
    expect(tableRepository.inserted.map((table) => table.actorStorageVersion())).toEqual([0, 0]);
    expect(schemaRepository.inserted.map((table) => table.actorStorageVersion())).toEqual([0, 0]);
    expect(payload.persistedTables.map((table) => table.actorStorageVersion())).toEqual([1, 1]);
    expect([...payload.tableState.values()].map((table) => table.actorStorageVersion())).toEqual([
      1, 1,
    ]);
  });

  it('passes external and persisted tables as known schema locations', async () => {
    const table = buildTable('d', 'a');
    const externalTable = buildTable('d', 'b');
    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const sideEffectService = new FakeFieldCreationSideEffectService();
    const service = new TableCreationService(
      tableRepository,
      schemaRepository,
      sideEffectService as never
    );

    const result = await service.execute(createContext(), {
      baseId: table.baseId(),
      tables: [table],
      externalTables: [externalTable],
      referencesByTable: [[]],
    });

    expect(result.isOk()).toBe(true);
    expect(
      schemaRepository.insertManyOptions[0]?.knownTables?.map((t) => t.id().toString())
    ).toEqual([externalTable.id().toString(), table.id().toString()]);
  });

  it('passes schema optimization options to schema repository', async () => {
    const table = buildTable('e', 'a');
    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const sideEffectService = new FakeFieldCreationSideEffectService();
    const service = new TableCreationService(
      tableRepository,
      schemaRepository,
      sideEffectService as never
    );

    const result = await service.execute(createContext(), {
      baseId: table.baseId(),
      tables: [table],
      externalTables: [],
      referencesByTable: [[]],
      schemaOptions: {
        optimizeForEmptyTables: true,
        skipUndoCaptureSetup: true,
      },
    });

    expect(result.isOk()).toBe(true);
    expect(schemaRepository.insertManyOptions[0]?.optimizeForEmptyTables).toBe(true);
    expect(schemaRepository.insertManyOptions[0]?.skipUndoCaptureSetup).toBe(true);
  });

  it('skips field creation side effects when requested', async () => {
    const table = buildTable('f', 'a');
    const externalTable = buildTable('f', 'b');
    const tableRepository = new FakeTableRepository();
    const schemaRepository = new FakeTableSchemaRepository();
    const sideEffectService = new FakeFieldCreationSideEffectService();
    const service = new TableCreationService(
      tableRepository,
      schemaRepository,
      sideEffectService as never
    );

    const result = await service.execute(createContext(), {
      baseId: table.baseId(),
      tables: [table],
      externalTables: [externalTable],
      referencesByTable: [[]],
      sideEffectOptions: {
        skipFieldCreationSideEffects: true,
      },
    });

    const payload = result._unsafeUnwrap();
    expect(sideEffectService.calls).toHaveLength(0);
    expect(payload.sideEffectEvents).toEqual([]);
    expect(payload.tableState.get(externalTable.id().toString())).toBe(externalTable);
    const created = payload.tableState.get(table.id().toString())!;
    expect(created.id().equals(table.id())).toBe(true);
    expect(created.actorStorageVersion()).toBe(1);
    expect(table.actorStorageVersion()).toBe(0);
    expect(created.getFields().map((field) => field.id().toString())).toEqual(
      table.getFields().map((field) => field.id().toString())
    );
    expect(created.pullDomainEvents().map((event) => event.name.toString())).toEqual([
      'TableCreated',
    ]);
    expect(table.pullDomainEvents()).toEqual([]);
  });
});
