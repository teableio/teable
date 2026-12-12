import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { ActorId } from '../../domain/shared/ActorId';
import { domainError } from '../../domain/shared/DomainError';
import { DbFieldName } from '../../domain/table/fields/DbFieldName';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import { MemoryTableRepository } from '../../ports/memory/MemoryTableRepository';
import type { ITableRepository } from '../../ports/TableRepository';
import { TableQueryService } from './TableQueryService';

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

describe('TableQueryService', () => {
  it('returns tables by id', async () => {
    const table = buildTable('a', 'b');
    const repo = new MemoryTableRepository();
    const service = new TableQueryService(repo);
    const context = createContext();

    await repo.insert(context, table);
    const result = await service.getById(context, table.id());

    expect(result._unsafeUnwrap().id().toString()).toBe(table.id().toString());
  });

  it('returns not found when missing', async () => {
    const repo = new MemoryTableRepository();
    const service = new TableQueryService(repo);
    const context = createContext();
    const tableId = TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap();

    const result = await service.getById(context, tableId);

    expect(result._unsafeUnwrapErr().code).toBe('table.not_found');
  });

  it('scopes lookup to the base', async () => {
    const table = buildTable('a', 'c');
    const repo = new MemoryTableRepository();
    const service = new TableQueryService(repo);
    const context = createContext();

    await repo.insert(context, table);
    const otherBaseId = BaseId.create(`bse${'b'.repeat(16)}`)._unsafeUnwrap();
    const result = await service.getByIdInBase(context, otherBaseId, table.id());

    expect(result._unsafeUnwrapErr().code).toBe('table.not_found');
  });

  it('checks existence without errors', async () => {
    const table = buildTable('c', 'd');
    const repo = new MemoryTableRepository();
    const service = new TableQueryService(repo);
    const context = createContext();

    await repo.insert(context, table);
    const found = await service.exists(context, table.id());
    const missing = await service.exists(
      context,
      TableId.create(`tbl${'e'.repeat(16)}`)._unsafeUnwrap()
    );

    expect(found._unsafeUnwrap()).toBe(true);
    expect(missing._unsafeUnwrap()).toBe(false);
  });

  it('loads deleted tables by id within the base', async () => {
    const table = buildTable('d', 'e');
    const context = createContext();
    const repository: ITableRepository = {
      insert: async () => err(domainError.notImplemented({ message: 'insert failed' })),
      insertMany: async () => err(domainError.notImplemented({ message: 'insert many failed' })),
      findOne: async (_context, spec, options) => {
        if (options?.state !== 'deleted') {
          return err(domainError.notFound({ message: 'Not found' }));
        }
        return spec.isSatisfiedBy(table)
          ? ok(table)
          : err(domainError.notFound({ message: 'Not found' }));
      },
      find: async () => ok([]),
      updateOne: async () => err(domainError.notImplemented({ message: 'update failed' })),
      restore: async () => err(domainError.notImplemented({ message: 'restore failed' })),
      delete: async () => err(domainError.notImplemented({ message: 'delete failed' })),
    };

    const service = new TableQueryService(repository);

    const result = await service.getDeletedByIdInBase(context, table.baseId(), table.id());

    expect(result._unsafeUnwrap().id().toString()).toBe(table.id().toString());
  });

  it('returns unexpected errors from the repository', async () => {
    const repository: ITableRepository = {
      insert: async () => err(domainError.unexpected({ message: 'insert failed' })),
      insertMany: async () => err(domainError.unexpected({ message: 'insert failed' })),
      findOne: async () => err(domainError.unexpected({ message: 'lookup failed' })),
      find: async () => err(domainError.unexpected({ message: 'lookup failed' })),
      updateOne: async () => err(domainError.unexpected({ message: 'update failed' })),
      restore: async () => err(domainError.unexpected({ message: 'restore failed' })),
      delete: async () => err(domainError.unexpected({ message: 'delete failed' })),
    };

    const service = new TableQueryService(repository);
    const context = createContext();
    const tableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();

    const result = await service.getById(context, tableId);

    expect(result._unsafeUnwrapErr().message).toBe('lookup failed');
  });
});

it('preserves pending across getById, getByIdInBase and exists, even for legacy tags', async () => {
  const table = buildTable('a', 'b');
  const repo = new MemoryTableRepository();
  const service = new TableQueryService(repo);
  for (const factory of [domainError.infrastructure, domainError.notFound]) {
    const pending = factory({
      code: 'table.provision_pending',
      message: 'Table schema is updating (provision_state=pending)',
    });
    vi.spyOn(repo, 'findOne').mockResolvedValue(err(pending));
    for (const result of [
      await service.getById(createContext(), table.id()),
      await service.getByIdInBase(createContext(), table.baseId(), table.id()),
      await service.exists(createContext(), table.id()),
    ]) {
      expect(result._unsafeUnwrapErr()).toBe(pending);
    }
  }
});

type SchemaFieldSpec = {
  id: string;
  name: string;
  dbFieldName: string;
  primary?: boolean;
};

const schemaFieldId = (seed: string) => `fld${seed.repeat(16)}`;

const buildSchemaTable = (fields: ReadonlyArray<SchemaFieldSpec>): Table => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const builder = Table.builder()
    .withId(tableId)
    .withBaseId(baseId)
    .withName(TableName.create('Records')._unsafeUnwrap());

  for (const spec of fields) {
    const fieldBuilder = builder
      .field()
      .singleLineText()
      .withId(FieldId.create(spec.id)._unsafeUnwrap())
      .withName(FieldName.create(spec.name)._unsafeUnwrap());
    if (spec.primary) fieldBuilder.primary();
    fieldBuilder.done();
  }

  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap();
  for (const spec of fields) {
    const field = table.getFields().find((candidate) => candidate.id().toString() === spec.id);
    if (!field) throw new Error(`Missing field ${spec.id}`);
    field.setDbFieldName(DbFieldName.rehydrate(spec.dbFieldName)._unsafeUnwrap())._unsafeUnwrap();
  }
  return table;
};

const createSchemaRepository = () => {
  const findOne = vi.fn<ITableRepository['findOne']>();
  const repository: ITableRepository = {
    insert: vi.fn(async () => err(domainError.notImplemented({ message: 'insert' }))),
    insertMany: vi.fn(async () => err(domainError.notImplemented({ message: 'insertMany' }))),
    findOne,
    find: vi.fn(async () => err(domainError.notImplemented({ message: 'find' }))),
    updateOne: vi.fn(async () => err(domainError.notImplemented({ message: 'updateOne' }))),
    restore: vi.fn(async () => err(domainError.notImplemented({ message: 'restore' }))),
    delete: vi.fn(async () => err(domainError.notImplemented({ message: 'delete' }))),
  };
  return { repository, findOne };
};

const undefinedColumnError = (details: Record<string, unknown>) =>
  domainError.infrastructure({
    code: 'db.undefined_column',
    message: 'column does not exist',
    details: { pgCode: '42703', ...details },
  });

describe('TableQueryService.resolveRecordSchemaError', () => {
  const primaryFieldId = schemaFieldId('a');

  it('reports a deleted field as record.schema_changed', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const reloaded = buildSchemaTable([
      { id: schemaFieldId('b'), name: 'Replacement', dbFieldName: 'replacement', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(ok(reloaded));
    const service = new TableQueryService(repository);

    const resolved = await service.resolveRecordSchemaError(
      createContext(),
      table,
      undefinedColumnError({
        column: 'title',
        table: table.id().toString(),
        schema: table.baseId().toString(),
      })
    );

    expect(resolved.code).toBe('record.schema_changed');
    expect(resolved.tags).toEqual(['conflict']);
    expect(resolved.details).toEqual({
      tableId: table.id().toString(),
      fieldId: primaryFieldId,
    });
    expect(findOne).toHaveBeenCalledTimes(1);
    expect(findOne.mock.calls[0][1].isSatisfiedBy(table)).toBe(true);
    expect(findOne.mock.calls[0][2]).toEqual({ state: 'activeWithPending' });
  });

  it('reports a renamed db field name as record.schema_changed', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const reloaded = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title_renamed', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(ok(reloaded));
    const service = new TableQueryService(repository);

    const resolved = await service.resolveRecordSchemaError(
      createContext(),
      table,
      undefinedColumnError({ column: 'title' })
    );

    expect(resolved.code).toBe('record.schema_changed');
    expect(resolved.details).toEqual({
      tableId: table.id().toString(),
      fieldId: primaryFieldId,
    });
  });

  it('reports a recreated field with a new id but the same db field name as record.schema_changed', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const recreatedFieldId = schemaFieldId('c');
    const reloaded = buildSchemaTable([
      { id: recreatedFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(ok(reloaded));
    const service = new TableQueryService(repository);

    const resolved = await service.resolveRecordSchemaError(
      createContext(),
      table,
      undefinedColumnError({ column: 'title' })
    );

    expect(resolved.code).toBe('record.schema_changed');
    expect(resolved.details).toEqual({
      tableId: table.id().toString(),
      fieldId: primaryFieldId,
    });
  });

  it('preserves the original error when the field id and db field name are unchanged', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const reloaded = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(ok(reloaded));
    const service = new TableQueryService(repository);
    const originalError = undefinedColumnError({ column: 'title' });

    const resolved = await service.resolveRecordSchemaError(createContext(), table, originalError);

    expect(resolved).toBe(originalError);
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  const guardCases: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['a non-42703 pg code', { pgCode: '23505', column: 'title' }],
    ['a missing pg code', { pgCode: undefined, column: 'title' }],
    ['a non-string column', { pgCode: '42703', column: 42 }],
    ['an unknown physical column', { pgCode: '42703', column: 'unknown_column' }],
  ];

  it.each(guardCases)(
    'preserves the original error for %s without reloading metadata',
    async (_label, details) => {
      const table = buildSchemaTable([
        { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
      ]);
      const { repository, findOne } = createSchemaRepository();
      const service = new TableQueryService(repository);
      const originalError = undefinedColumnError(details);

      const resolved = await service.resolveRecordSchemaError(
        createContext(),
        table,
        originalError
      );

      expect(resolved).toBe(originalError);
      expect(findOne).not.toHaveBeenCalled();
    }
  );

  const mismatchCases: ReadonlyArray<[string, Record<string, unknown>]> = [
    ['a mismatched pg table', { table: 'tbl_not_this_table' }],
    ['a mismatched pg schema', { schema: 'public' }],
  ];

  it.each(mismatchCases)(
    'preserves the original error for %s without reloading metadata',
    async (_label, details) => {
      const table = buildSchemaTable([
        { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
      ]);
      const { repository, findOne } = createSchemaRepository();
      const service = new TableQueryService(repository);
      const originalError = undefinedColumnError({ column: 'title', ...details });

      const resolved = await service.resolveRecordSchemaError(
        createContext(),
        table,
        originalError
      );

      expect(resolved).toBe(originalError);
      expect(findOne).not.toHaveBeenCalled();
    }
  );

  it('preserves the original error when metadata reload fails', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(
      err(
        domainError.infrastructure({
          code: 'infrastructure.database.lookup_failed',
          message: 'lookup failed',
        })
      )
    );
    const service = new TableQueryService(repository);
    const originalError = undefinedColumnError({ column: 'title' });

    const resolved = await service.resolveRecordSchemaError(createContext(), table, originalError);

    expect(resolved).toBe(originalError);
  });

  it('strips the caller transaction from the diagnostic reload', async () => {
    const table = buildSchemaTable([
      { id: primaryFieldId, name: 'Title', dbFieldName: 'title', primary: true },
    ]);
    const reloaded = buildSchemaTable([
      { id: schemaFieldId('d'), name: 'Replacement', dbFieldName: 'replacement', primary: true },
    ]);
    const { repository, findOne } = createSchemaRepository();
    findOne.mockResolvedValue(ok(reloaded));
    const service = new TableQueryService(repository);
    const context: IExecutionContext = {
      ...createContext(),
      transaction: { kind: 'unitOfWorkTransaction' },
      transactions: { data: { kind: 'unitOfWorkTransaction' } },
    };

    const resolved = await service.resolveRecordSchemaError(
      context,
      table,
      undefinedColumnError({ column: 'title' })
    );

    expect(resolved.code).toBe('record.schema_changed');
    const reloadContext = findOne.mock.calls[0][0];
    expect(reloadContext.actorId).toBe(context.actorId);
    expect('transaction' in reloadContext).toBe(false);
    expect('transactions' in reloadContext).toBe(false);
    expect(context.transaction).toBeDefined();
  });
});
