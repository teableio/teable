import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { BaseId } from '../../domain/base/BaseId';
import { ActorId } from '../../domain/shared/ActorId';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { DbTableName } from '../../domain/table/DbTableName';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import { LookupField } from '../../domain/table/fields/types/LookupField';
import { LookupOptions } from '../../domain/table/fields/types/LookupOptions';
import { SingleLineTextField } from '../../domain/table/fields/types/SingleLineTextField';
import type { UpdateLinkConfigSpec } from '../../domain/table/specs/field-updates/UpdateLinkConfigSpec';
import type { UpdateLookupOptionsSpec } from '../../domain/table/specs/field-updates/UpdateLookupOptionsSpec';
import type { Table } from '../../domain/table/Table';
import { Table as TableAggregate } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import type { SchemaOperationRecord } from '../../ports/SchemaOperationRepository';
import type {
  DbTableNameOwner,
  ITableRepository,
  TableProvisionOperationOptions,
  TableProvisionState,
} from '../../ports/TableRepository';
import type { ITableSchemaRepository } from '../../ports/TableSchemaRepository';
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../../ports/UnitOfWork';
import { TableSchemaOperationRepairHandler } from './TableSchemaOperationRepairHandler';

const context = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  requestId: 'repair-run',
});

const createTable = (seed: string, name: string): Table => {
  const baseId = BaseId.create(`bse${seed.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${seed.repeat(16)}`)._unsafeUnwrap();
  const builder = TableAggregate.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create(name)._unsafeUnwrap());
  builder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const operation = (
  table: Table,
  overrides: Partial<SchemaOperationRecord> = {}
): SchemaOperationRecord => ({
  id: 'sgoRepair00000001',
  type: 'table.create',
  status: 'error',
  phase: 'error',
  target: {
    resourceType: 'table',
    resourceId: table.id().toString(),
    baseId: table.baseId().toString(),
    tableId: table.id().toString(),
  },
  payload: {
    tableId: table.id().toString(),
    recordCount: 0,
  },
  idempotencyKey: `repair-op:table:${table.id().toString()}`,
  attempts: 1,
  maxAttempts: 8,
  nextRunAt: new Date('2026-04-28T00:00:00.000Z'),
  lockedAt: null,
  lockedBy: null,
  lastError: 'data phase failed',
  createdTime: new Date('2026-04-28T00:00:00.000Z'),
  createdBy: 'system',
  lastModifiedTime: null,
  lastModifiedBy: null,
  ...overrides,
});

class FakeUnitOfWork implements IUnitOfWork {
  readonly scopes: Array<IUnitOfWorkOptions['scope']> = [];
  private txCounter = 0;

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<T, DomainError>> {
    this.scopes.push(options?.scope);
    this.txCounter += 1;
    return work({
      ...context,
      transaction: { kind: `tx:${options?.scope ?? 'default'}:${this.txCounter}` },
    });
  }
}

class FakeTableRepository implements Partial<ITableRepository> {
  readonly setProvisionState = vi.fn(
    async (
      _: IExecutionContext,
      __: Table,
      ___: TableProvisionState,
      ____?: TableProvisionOperationOptions
    ) => ok(undefined)
  );

  readonly setProvisionStateMany = vi.fn(
    async (
      _: IExecutionContext,
      __: ReadonlyArray<Table>,
      ___: TableProvisionState,
      ____?: TableProvisionOperationOptions
    ) => ok(undefined)
  );

  readonly updateOne = vi.fn(async () => ok(undefined));

  readonly findDbTableNameOwner = vi.fn(
    async (
      _: IExecutionContext,
      __: { dbTableName: string; exceptTableId: string }
    ): Promise<Result<DbTableNameOwner | undefined, DomainError>> => ok(undefined)
  );

  constructor(private readonly tables: ReadonlyArray<Table>) {}

  readonly find = vi.fn(
    async (
      _: IExecutionContext,
      spec: { isSatisfiedBy(table: Table): boolean }
    ): Promise<Result<ReadonlyArray<Table>, DomainError>> =>
      ok(this.tables.filter((table) => spec.isSatisfiedBy(table)))
  );
}

const createHandler = (tables: ReadonlyArray<Table>) => {
  const unitOfWork = new FakeUnitOfWork();
  const tableRepository = new FakeTableRepository(tables);
  const tableSchemaRepository = {
    ensureInsertedMany: vi.fn(async () => ok(undefined)),
    ensurePhysicalTable: vi.fn(async () => ok(undefined)),
    ensureActorColumns: vi.fn(async () => ok(undefined)),
  } as unknown as ITableSchemaRepository;
  const fieldCreationSideEffectService = {
    execute: vi.fn(
      async (_: IExecutionContext, input: { tableState?: ReadonlyMap<string, Table> }) =>
        ok({ events: [], tableState: input.tableState ?? new Map() })
    ),
  };
  const foreignTableLoaderService = {
    load: vi.fn(async (): Promise<Result<ReadonlyArray<Table>, DomainError>> => ok([])),
  };
  const handler = new TableSchemaOperationRepairHandler(
    tableRepository as unknown as ITableRepository,
    tableSchemaRepository,
    fieldCreationSideEffectService as never,
    foreignTableLoaderService as never,
    unitOfWork
  );

  return {
    handler,
    unitOfWork,
    tableRepository,
    tableSchemaRepository,
    fieldCreationSideEffectService,
    foreignTableLoaderService,
  };
};

describe('TableSchemaOperationRepairHandler', () => {
  it('does not publish creation capability when physical actor shape validation fails', async () => {
    const table = createTable('p', 'Invalid actor storage');
    const { handler, tableRepository, tableSchemaRepository } = createHandler([table]);
    vi.mocked(tableSchemaRepository.ensureActorColumns).mockResolvedValueOnce(
      err(domainError.infrastructure({ message: 'Actor column has the wrong type' }))
    );

    const result = await handler.run(context(), operation(table));

    expect(result._unsafeUnwrapErr().message).toBe('Actor column has the wrong type');
    expect(tableRepository.setProvisionState).not.toHaveBeenCalled();
    expect(tableRepository.setProvisionStateMany).not.toHaveBeenCalled();
    expect(table.actorStorageVersion()).toBe(0);
  });

  it('repairs a schema-only table create operation and completes the same operation key', async () => {
    const table = createTable('a', 'Repair Create');
    const { handler, tableRepository, tableSchemaRepository, fieldCreationSideEffectService } =
      createHandler([table]);

    const result = await handler.run(context(), operation(table));

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(fieldCreationSideEffectService.execute).toHaveBeenCalledOnce();
    expect(tableSchemaRepository.ensurePhysicalTable).not.toHaveBeenCalled();
    expect(tableSchemaRepository.ensureActorColumns).toHaveBeenCalledWith(
      expect.any(Object),
      table
    );
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.create',
        publishActorStorageVersion: 1,
      })
    );
  });

  it.each([
    { kind: 'table', id: 'tblOwner00000000000' },
    { kind: 'link', id: 'fldJunction00000000' },
  ] as const)('does not adopt a relation a $kind already stores rows in', async (owner) => {
    const table = createTable('o', 'Owned relation');
    const { handler, tableRepository, tableSchemaRepository } = createHandler([table]);
    tableRepository.findDbTableNameOwner.mockResolvedValueOnce(ok(owner));

    const result = await handler.run(context(), operation(table));

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'schema_operation.repair_not_supported',
      details: expect.objectContaining({ ownerKind: owner.kind, ownerId: owner.id }),
    });
    expect(tableRepository.findDbTableNameOwner).toHaveBeenCalledWith(expect.any(Object), {
      dbTableName: table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap(),
      exceptTableId: table.id().toString(),
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
    expect(tableRepository.setProvisionState).not.toHaveBeenCalled();
  });

  it('repairs a missing-column table update operation classified by its structured failure code', async () => {
    const table = createTable('f', 'Repair Update');
    const {
      handler,
      tableRepository,
      tableSchemaRepository,
      fieldCreationSideEffectService,
      foreignTableLoaderService,
    } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: {
          tableId: table.id().toString(),
        },
        result: {
          tableUpdateFailure: { code: 'db.undefined_column' },
        },
        lastError: 'Failed to update table schema: error: column "Missing_Field" does not exist',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureActorColumns).not.toHaveBeenCalled();
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({ publishActorStorageVersion: undefined })
    );
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(fieldCreationSideEffectService.execute).toHaveBeenCalledOnce();
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.update',
      })
    );
    expect(foreignTableLoaderService.load).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ allowMissing: true })
    );
  });

  it('repairs a payload-less missing-column update instead of settling it as a rollback', async () => {
    const table = createTable('m', 'Payloadless Missing Column');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: null,
        result: {
          tableUpdateFailure: { code: 'transaction.parent_rolled_back' },
        },
        lastError: 'Failed to update table schema: error: column "Amount" does not exist',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
  });

  it('settles a payload-less parent rollback without replaying schema', async () => {
    const table = createTable('n', 'Parent Rollback');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: null,
        result: {
          tableUpdateFailure: { code: 'transaction.parent_rolled_back' },
        },
        lastError: 'Parent transaction rolled back',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'transaction_rollback',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
  });

  it('repairs a legacy missing-column table update that only recorded Postgres prose', async () => {
    const table = createTable('j', 'Legacy Repair Update');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: {
          tableId: table.id().toString(),
        },
        lastError: 'Failed to update table schema: error: column "Missing_Field" does not exist',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
  });

  it('does not repair a missing-column message when the structured failure code says otherwise', async () => {
    const table = createTable('k', 'False Positive Update');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: {
          tableId: table.id().toString(),
        },
        result: {
          tableUpdateFailure: { code: 'infrastructure' },
        },
        lastError:
          'Failed to update table schema: error: invalid input value for enum: column "enum" does not exist',
      })
    );

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'schema_operation.repair_not_supported',
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
  });

  it('repairs an interrupted table update operation that never recorded an error', async () => {
    const table = createTable('i', 'Interrupted Update');
    const { handler, tableRepository, tableSchemaRepository, fieldCreationSideEffectService } =
      createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        status: 'pending',
        phase: 'metadata_pending',
        payload: {
          tableId: table.id().toString(),
        },
        lastError: null,
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(tableRepository.find).toHaveBeenCalledWith(expect.any(Object), expect.anything(), {
      state: 'activeAnyProvision',
    });
    expect(fieldCreationSideEffectService.execute).toHaveBeenCalledOnce();
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.update',
      })
    );
  });

  it('repairs a schema-only duplicate operation and completes the same operation key', async () => {
    const table = createTable('h', 'Repair Duplicate');
    const { handler, tableRepository, tableSchemaRepository, fieldCreationSideEffectService } =
      createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.duplicate',
        status: 'pending',
        phase: 'metadata_pending',
        payload: {
          tableId: table.id().toString(),
        },
        lastError: null,
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(fieldCreationSideEffectService.execute).toHaveBeenCalledOnce();
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.duplicate',
      })
    );
  });

  it('keeps arbitrary table update failures visible without replaying unsafe schema repair', async () => {
    const table = createTable('g', 'Unsafe Update');
    const { handler, tableRepository, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: {
          tableId: table.id().toString(),
        },
        lastError: 'Failed to update table schema: error: cannot cast type jsonb to double',
      })
    );

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'schema_operation.repair_not_supported',
    });
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.update',
        status: 'error',
        phase: 'error',
        lastError: 'Failed to update table schema: error: cannot cast type jsonb to double',
      })
    );
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
  });

  it('settles a payload-less table.update connection timeout as a rolled-back no-op', async () => {
    const table = createTable('t', 'Timeout Update');
    const { handler, tableSchemaRepository, tableRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: null,
        result: {
          tableUpdateFailure: { code: 'unexpected' },
        },
        lastError:
          'Unexpected unit of work error: Error: Connection terminated due to connection timeout',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'transaction_rollback',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
    expect(tableRepository.setProvisionState).not.toHaveBeenCalled();
  });

  it('repairs a payload-less missing-column table.update instead of treating it as a rollback', async () => {
    const table = createTable('u', 'Payloadless Missing Column');
    const { handler, tableSchemaRepository, tableRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.update',
        payload: null,
        result: {
          tableUpdateFailure: { code: 'db.undefined_column' },
        },
        lastError: 'Failed to update table schema: error: column "Amount" does not exist',
      })
    );

    expect(result._unsafeUnwrap()).toEqual({
      result: {
        repaired: 'table_schema',
        tableIds: [table.id().toString()],
      },
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(tableRepository.setProvisionState).toHaveBeenCalledWith(
      expect.any(Object),
      table,
      'ready',
      expect.objectContaining({
        idempotencyKey: `repair-op:table:${table.id().toString()}`,
        operationType: 'table.update',
      })
    );
  });

  it('refuses to repair create operations that need record replay', async () => {
    const table = createTable('b', 'Repair Records');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        payload: {
          tableId: table.id().toString(),
          recordCount: 1,
        },
      })
    );

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'schema_operation.repair_not_supported',
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
  });

  it('recreates missing foreign physical tables during schema-only create repair', async () => {
    const table = createTable('i', 'Child');
    const parent = createTable('j', 'Parent');
    const { handler, tableSchemaRepository, foreignTableLoaderService } = createHandler([table]);
    foreignTableLoaderService.load.mockResolvedValueOnce(ok([parent]));

    const result = await handler.run(context(), operation(table));

    expect(result.isOk()).toBe(true);
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      table,
    ]);
    expect(tableSchemaRepository.ensurePhysicalTable).toHaveBeenCalledWith(
      expect.any(Object),
      parent
    );
    expect(tableSchemaRepository.ensurePhysicalTable).toHaveBeenCalledOnce();
  });

  it('repairs a structure-only DotTea import batch and derives the original operation id', async () => {
    const tableA = createTable('c', 'Import A');
    const tableB = createTable('d', 'Import B');
    const { handler, tableRepository, tableSchemaRepository, fieldCreationSideEffectService } =
      createHandler([tableA, tableB]);

    const result = await handler.run(
      context(),
      operation(tableA, {
        type: 'table.import',
        payload: {
          source: 'dottea',
          tableIds: [tableA.id().toString(), tableB.id().toString()],
          recordCountByTableId: {
            [tableA.id().toString()]: 0,
            [tableB.id().toString()]: 0,
          },
        },
        idempotencyKey: `import-op:table:${tableA.id().toString()}`,
      })
    );

    expect(result._unsafeUnwrap().result).toEqual({
      repaired: 'table_schema',
      tableIds: [tableA.id().toString(), tableB.id().toString()],
    });
    expect(tableSchemaRepository.ensureInsertedMany).toHaveBeenCalledWith(expect.any(Object), [
      tableA,
      tableB,
    ]);
    expect(fieldCreationSideEffectService.execute).toHaveBeenCalledTimes(2);
    expect(tableRepository.setProvisionStateMany).toHaveBeenCalledWith(
      expect.any(Object),
      [tableA, tableB],
      'ready',
      expect.objectContaining({
        operationId: 'import-op',
        operationType: 'table.import',
      })
    );
  });

  it('does not claim CSV import as automatically repairable', async () => {
    const table = createTable('e', 'CSV Import');
    const { handler, tableSchemaRepository } = createHandler([table]);

    const result = await handler.run(
      context(),
      operation(table, {
        type: 'table.import',
        payload: {
          source: 'csv',
          tableId: table.id().toString(),
          recordCount: 0,
        },
      })
    );

    expect(result._unsafeUnwrapErr()).toMatchObject({
      code: 'schema_operation.repair_not_supported',
    });
    expect(tableSchemaRepository.ensureInsertedMany).not.toHaveBeenCalled();
  });

  it('normalizes stale fallback fkHostTableName for manyOne link on legacy host table before DDL replay (T8973)', async () => {
    const baseId = BaseId.create(`bse${'z'.repeat(16)}`)._unsafeUnwrap();
    const hostTableId = TableId.create(`tbl${'y'.repeat(16)}`)._unsafeUnwrap();
    const foreignTableId = TableId.create(`tbl${'x'.repeat(16)}`)._unsafeUnwrap();
    const foreignPrimaryId = FieldId.create(`fld${'w'.repeat(16)}`)._unsafeUnwrap();
    const linkFieldId = FieldId.create(`fld${'v'.repeat(16)}`)._unsafeUnwrap();
    const legacyHostName = `${baseId.toString()}.Legacy_Host_Repair`;

    const foreignBuilder = TableAggregate.builder()
      .withBaseId(baseId)
      .withId(foreignTableId)
      .withName(TableName.create('Foreign')._unsafeUnwrap());
    foreignBuilder
      .field()
      .singleLineText()
      .withId(foreignPrimaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    foreignBuilder.view().defaultGrid().done();
    const foreignTable = foreignBuilder.build()._unsafeUnwrap();

    const staleLink = LinkField.create({
      id: linkFieldId,
      name: FieldName.create('Stale ManyOne')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: foreignPrimaryId.toString(),
        isOneWay: true,
        fkHostTableName: `${baseId.toString()}.${hostTableId.toString()}`,
        selfKeyName: '__id',
        foreignKeyName: `__fk_${linkFieldId.toString()}`,
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const hostBuilder = TableAggregate.builder()
      .withBaseId(baseId)
      .withId(hostTableId)
      .withName(TableName.create('Legacy Host')._unsafeUnwrap())
      .withDbTableName(DbTableName.rehydrate(legacyHostName)._unsafeUnwrap());
    hostBuilder.field().singleLineText().withName(FieldName.create('Name')._unsafeUnwrap()).done();
    hostBuilder.view().defaultGrid().done();
    const hostBase = hostBuilder.build()._unsafeUnwrap();
    const hostTable = TableAggregate.rehydrate({
      id: hostBase.id(),
      baseId: hostBase.baseId(),
      name: hostBase.name(),
      dbTableName: DbTableName.rehydrate(legacyHostName)._unsafeUnwrap(),
      fields: [...hostBase.getFields(), staleLink],
      views: [...hostBase.views()],
      primaryFieldId: hostBase.primaryFieldId(),
    })._unsafeUnwrap();

    const { handler, tableRepository, foreignTableLoaderService } = createHandler([hostTable]);
    foreignTableLoaderService.load.mockResolvedValueOnce(ok([foreignTable]));

    const result = await handler.run(
      context(),
      operation(hostTable, {
        type: 'table.update',
        payload: { tableId: hostTableId.toString() },
        lastError: null,
      })
    );

    expect(result.isOk()).toBe(true);
    expect(staleLink.fkHostTableNameString()._unsafeUnwrap()).toBe(legacyHostName);
    expect(tableRepository.updateOne).toHaveBeenCalledTimes(1);
  });

  it('normalizes an existing reciprocal link and refreshes dependent lookup metadata in the same repair transaction (T8973)', async () => {
    const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
    const hostTableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
    const foreignTableId = TableId.create(`tbl${'c'.repeat(16)}`)._unsafeUnwrap();
    const hostPrimaryId = FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap();
    const foreignPrimaryId = FieldId.create(`fld${'e'.repeat(16)}`)._unsafeUnwrap();
    const linkFieldId = FieldId.create(`fld${'f'.repeat(16)}`)._unsafeUnwrap();
    const reciprocalFieldId = FieldId.create(`fld${'g'.repeat(16)}`)._unsafeUnwrap();
    const resolvedLookupFieldId = FieldId.create(`fld${'h'.repeat(16)}`)._unsafeUnwrap();
    const pendingLookupFieldId = FieldId.create(`fld${'i'.repeat(16)}`)._unsafeUnwrap();
    const legacyHostName = `${baseId.toString()}.Legacy_Host_Reciprocal`;
    const staleHostName = `${baseId.toString()}.${hostTableId.toString()}`;

    const staleHostOneOne = LinkField.create({
      id: linkFieldId,
      name: FieldName.create('Host OneOne')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'oneOne',
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: foreignPrimaryId.toString(),
        isOneWay: false,
        symmetricFieldId: reciprocalFieldId.toString(),
        fkHostTableName: staleHostName,
        selfKeyName: '__id',
        foreignKeyName: `__fk_${linkFieldId.toString()}`,
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const resolvedLookup = LookupField.create({
      id: resolvedLookupFieldId,
      name: FieldName.create('Resolved Lookup')._unsafeUnwrap(),
      innerField: SingleLineTextField.create({
        id: foreignPrimaryId,
        name: FieldName.create('Name')._unsafeUnwrap(),
      })._unsafeUnwrap(),
      lookupOptions: LookupOptions.create({
        linkFieldId: linkFieldId.toString(),
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: foreignPrimaryId.toString(),
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const pendingLookup = LookupField.createPending({
      id: pendingLookupFieldId,
      name: FieldName.create('Pending Lookup')._unsafeUnwrap(),
      lookupOptions: LookupOptions.create({
        linkFieldId: linkFieldId.toString(),
        foreignTableId: foreignTableId.toString(),
        lookupFieldId: foreignPrimaryId.toString(),
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const staleReciprocalOneOne = LinkField.create({
      id: reciprocalFieldId,
      name: FieldName.create('Reciprocal OneOne')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'oneOne',
        foreignTableId: hostTableId.toString(),
        lookupFieldId: hostPrimaryId.toString(),
        isOneWay: false,
        symmetricFieldId: linkFieldId.toString(),
        fkHostTableName: staleHostName,
        selfKeyName: `__fk_${linkFieldId.toString()}`,
        foreignKeyName: '__id',
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const hostBuilder = TableAggregate.builder()
      .withBaseId(baseId)
      .withId(hostTableId)
      .withName(TableName.create('Legacy Host')._unsafeUnwrap())
      .withDbTableName(DbTableName.rehydrate(legacyHostName)._unsafeUnwrap());
    hostBuilder
      .field()
      .singleLineText()
      .withId(hostPrimaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    hostBuilder.view().defaultGrid().done();
    const hostBase = hostBuilder.build()._unsafeUnwrap();
    const hostTable = TableAggregate.rehydrate({
      id: hostBase.id(),
      baseId: hostBase.baseId(),
      name: hostBase.name(),
      dbTableName: DbTableName.rehydrate(legacyHostName)._unsafeUnwrap(),
      fields: [...hostBase.getFields(), staleHostOneOne, resolvedLookup, pendingLookup],
      views: [...hostBase.views()],
      primaryFieldId: hostPrimaryId,
    })._unsafeUnwrap();

    const foreignBuilder = TableAggregate.builder()
      .withBaseId(baseId)
      .withId(foreignTableId)
      .withName(TableName.create('Foreign')._unsafeUnwrap());
    foreignBuilder
      .field()
      .singleLineText()
      .withId(foreignPrimaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    foreignBuilder.view().defaultGrid().done();
    const foreignBase = foreignBuilder.build()._unsafeUnwrap();
    const foreignTable = TableAggregate.rehydrate({
      id: foreignBase.id(),
      baseId: foreignBase.baseId(),
      name: foreignBase.name(),
      dbTableName: foreignBase.dbTableName()._unsafeUnwrap(),
      fields: [...foreignBase.getFields(), staleReciprocalOneOne],
      views: [...foreignBase.views()],
      primaryFieldId: foreignPrimaryId,
    })._unsafeUnwrap();

    const { handler, tableRepository, foreignTableLoaderService } = createHandler([hostTable]);
    foreignTableLoaderService.load.mockResolvedValueOnce(ok([foreignTable]));

    const result = await handler.run(
      context(),
      operation(hostTable, {
        type: 'table.update',
        payload: { tableId: hostTableId.toString() },
        lastError: null,
      })
    );

    expect(result.isOk()).toBe(true);
    expect(staleHostOneOne.fkHostTableNameString()._unsafeUnwrap()).toBe(legacyHostName);
    expect(staleReciprocalOneOne.fkHostTableNameString()._unsafeUnwrap()).toBe(legacyHostName);
    expect(tableRepository.updateOne).toHaveBeenCalledTimes(2);

    const [hostCall, foreignCall] = tableRepository.updateOne.mock.calls as unknown as Array<
      [IExecutionContext, Table, { accept: (visitor: Record<string, unknown>) => unknown }]
    >;
    // Both writes share the same metadata transaction
    expect(hostCall![0].transaction).toBeDefined();
    expect(hostCall![0].transaction).toEqual(foreignCall![0].transaction);

    const hostLinkSpecIds: string[] = [];
    const hostLookupSpecIds: string[] = [];
    hostCall![2].accept({
      visit: () => ok(undefined),
      visitUpdateLinkConfig: (spec: UpdateLinkConfigSpec) => {
        hostLinkSpecIds.push(spec.fieldId().toString());
        return ok(undefined);
      },
      visitUpdateLookupOptions: (spec: UpdateLookupOptionsSpec) => {
        hostLookupSpecIds.push(spec.fieldId().toString());
        return ok(undefined);
      },
    });
    expect(hostLinkSpecIds).toEqual([linkFieldId.toString()]);
    expect(hostLookupSpecIds).toEqual([resolvedLookupFieldId.toString()]);

    const foreignLinkSpecIds: string[] = [];
    foreignCall![2].accept({
      visit: () => ok(undefined),
      visitUpdateLinkConfig: (spec: UpdateLinkConfigSpec) => {
        foreignLinkSpecIds.push(spec.fieldId().toString());
        return ok(undefined);
      },
    });
    expect(foreignLinkSpecIds).toEqual([reciprocalFieldId.toString()]);
  });
});
