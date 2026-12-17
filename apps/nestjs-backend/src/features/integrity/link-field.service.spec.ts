import { ForbiddenException } from '@nestjs/common';
import { CellValueType, DbFieldType, FieldType, Relationship } from '@teable/core';
import { Prisma as DataPrisma } from '@teable/db-data-prisma';
import type { Field } from '@teable/db-main-prisma';
import knex from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KyselyPGlite } from '../../../../../packages/v2/adapter-db-postgres-pglite/src/kyselyPgliteBrowser';
import { PostgresProvider } from '../../db-provider/postgres.provider';
import { LinkFieldIntegrityService } from './link-field.service';

const ordersTable = 'bseTest.orders';
const customerField = 'customer';
const tableId = 'tblOrders';
const field = {
  id: 'fldLink',
  name: 'Customer',
  dbFieldName: customerField,
  isMultipleCellValue: true,
  options: {
    relationship: Relationship.ManyMany,
    fkHostTableName: 'bseTest.junction_fldLink',
    selfKeyName: '__fk_self',
    foreignKeyName: '__fk_foreign',
    foreignTableId: 'tblCustomers',
    lookupFieldId: 'fldCustomerName',
  },
};

const lookupField = {
  id: field.options.lookupFieldId,
  tableId: field.options.foreignTableId,
  name: 'Name',
  type: FieldType.SingleLineText,
  dbFieldName: 'name',
  dbFieldType: DbFieldType.Text,
  cellValueType: CellValueType.String,
  table: { dbTableName: 'bseTest.customers' },
};

const checkboxDisplayField = {
  ...lookupField,
  name: 'Active',
  type: FieldType.Checkbox,
  dbFieldName: 'active',
  dbFieldType: DbFieldType.Boolean,
  cellValueType: CellValueType.Boolean,
};
const primaryField = { ...lookupField, id: 'fldCustomerPrimary', isPrimary: true };

const allowDisplayRead = () => Promise.resolve();

/** A failed raw query of the data database's client, shaped as Prisma 7 reports it. */
const dataQueryError = (sqlState: string, message: string) =>
  new DataPrisma.PrismaClientKnownRequestError(message, {
    code: 'P2010',
    clientVersion: '7.10.1',
    meta: {
      driverAdapterError: {
        cause: { kind: 'postgres', originalCode: sqlState, originalMessage: message },
      },
    },
  });

type DisplayFieldFixture = Partial<Field> &
  Pick<Field, 'id' | 'tableId'> & { table: { dbTableName: string } };

const createService = (
  lookup: DisplayFieldFixture | null = lookupField,
  primary: DisplayFieldFixture | null = null
) => {
  const metaQueryRawUnsafe = vi.fn();
  const data = {
    $queryRawUnsafe: vi.fn().mockResolvedValue([{ id: 'recA' }]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(1),
  };
  const prisma = {
    tableMeta: {
      findFirstOrThrow: vi.fn().mockResolvedValue({ name: 'Orders', dbTableName: ordersTable }),
    },
    field: {
      findFirstOrThrow: vi.fn().mockResolvedValue({
        ...field,
        meta: JSON.stringify({ hasOrderColumn: true }),
        options: JSON.stringify(field.options),
        tableId,
        table: { dbTableName: ordersTable },
      }),
      findFirst: vi.fn(
        async ({ where }: { where: { id?: string; isPrimary?: boolean; tableId: string } }) => {
          const candidate = where.isPrimary ? primary : lookup;
          return candidate?.tableId === where.tableId && (!where.id || where.id === candidate.id)
            ? candidate
            : null;
        }
      ),
    },
    $queryRawUnsafe: metaQueryRawUnsafe,
    $executeRawUnsafe: vi.fn(),
  };
  const router = { dataPrismaExecutorForTable: vi.fn().mockResolvedValue(data) };
  const provider = { checkColumnExist: vi.fn().mockResolvedValue(true) };
  const service = new LinkFieldIntegrityService(
    prisma as never,
    router as never,
    provider as never,
    knex({ client: 'pg' })
  );
  return { service, router, prisma, provider, data };
};

describe('LinkFieldIntegrityService', () => {
  it('checks link data through the routed data database', async () => {
    const { service, router, prisma, provider, data } = createService();
    const issues = await service.getIssues(tableId, field);

    expect(router.dataPrismaExecutorForTable).toHaveBeenCalledWith(tableId);
    expect(provider.checkColumnExist).toHaveBeenCalledWith(ordersTable, customerField, data);
    expect(data.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(issues).toHaveLength(1);
  });

  // Errors of both clients now pass `instanceof Prisma.PrismaClientKnownRequestError`; Prisma
  // 6.2.1 failed the check on any of them, a missing `__id` the caller does not report included.
  it.each([
    ['a missing column', '42703', 'column t1.__id does not exist'],
    ['a missing table', '42P01', 'relation "bseTest.junction_fldLink" does not exist'],
    ['link data it cannot read', '22023', 'cannot extract elements from an object'],
    ['missing permission', '42501', 'permission denied for table orders'],
    ['a cancelled query', '57014', 'canceling statement due to statement timeout'],
  ])('fails on %s instead of reporting no issues', async (_case, sqlState, message) => {
    const error = dataQueryError(sqlState, message);
    const { service, data } = createService();
    data.$queryRawUnsafe.mockRejectedValue(error);

    await expect(service.getIssues(tableId, field)).rejects.toBe(error);
  });

  it('fixes link data through the routed data database', async () => {
    const { service, router, prisma, provider, data } = createService();
    const result = await service.fix(field.id, allowDisplayRead);

    expect(router.dataPrismaExecutorForTable).toHaveBeenCalledWith(tableId);
    expect(provider.checkColumnExist).toHaveBeenCalledWith(ordersTable, customerField, data);
    expect(data.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(result).toMatchObject({ fieldId: field.id, type: 'InvalidLinkReference' });
  });

  it('rejects a missing display field before a caller can clear orphaned relations', async () => {
    const { service, data } = createService(null);

    await expect(service.prepareV2LinkCellRepair(field.id, data, allowDisplayRead)).rejects.toThrow(
      'Restore the linked display field'
    );
    expect(data.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('denies checkbox display repair before accessing data when the primary field is restricted', async () => {
    const { service, provider, data } = createService(checkboxDisplayField, primaryField);
    const assertDisplayRead = async (_tableId: string, fieldId: string) => {
      if (fieldId === primaryField.id) throw new ForbiddenException();
    };

    await expect(service.fix(field.id, assertDisplayRead)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(provider.checkColumnExist).not.toHaveBeenCalled();
    expect(data.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(data.$executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('LinkFieldIntegrityService persisted link values', () => {
  let client: KyselyPGlite['client'];

  const readCell = async () =>
    (await client.query<{ customer: unknown }>('SELECT customer FROM "bseTest".orders')).rows[0]
      .customer;

  const createDataService = (lookup: Partial<Field>, primary?: DisplayFieldFixture) => {
    const { prisma, router, data } = createService({ ...lookupField, ...lookup }, primary);
    data.$queryRawUnsafe.mockImplementation(
      async (statement: string) => (await client.query(statement)).rows
    );
    data.$executeRawUnsafe.mockImplementation(
      async (statement: string, ...values: unknown[]) =>
        (await client.query(statement, values)).affectedRows ?? 0
    );
    const queryBuilder = knex({ client: 'pg' });
    return new LinkFieldIntegrityService(
      prisma as never,
      router as never,
      new PostgresProvider(queryBuilder),
      queryBuilder
    );
  };

  beforeAll(async () => {
    client = (await KyselyPGlite.create('memory://')).client;
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await client.exec(`
      DROP SCHEMA IF EXISTS "bseTest" CASCADE;
      CREATE SCHEMA "bseTest";
      CREATE TABLE "bseTest".orders (__id text PRIMARY KEY, customer jsonb);
      CREATE TABLE "bseTest".customers (
        __id text PRIMARY KEY, name text, score double precision, people jsonb, active boolean
      );
      CREATE TABLE "bseTest"."junction_fldLink" (
        __id serial PRIMARY KEY, __fk_self text, __fk_foreign text, __order double precision
      );
      INSERT INTO "bseTest".orders VALUES ('recOrder', '[{"id":"recOld","title":"Original"}]');
      INSERT INTO "bseTest".customers VALUES
        ('recA', 'A', 0.125, '[{"id":"usrAda","title":"Ada"},{"id":"usrLin","title":"Lin"}]', true),
        ('recB', 'B', 0.5, '[{"id":"usrBo","title":"Bo"}]', false),
        ('recC', 'C', NULL, NULL, NULL);
      INSERT INTO "bseTest"."junction_fldLink" (__fk_self, __fk_foreign, __order) VALUES
        ('recOrder', 'recC', 1), ('recOrder', 'recB', 0), ('recOrder', 'recA', 0);
    `);
  });

  it('rebuilds numeric titles using field formatting and preserves relation order', async () => {
    const service = createDataService({
      type: FieldType.Number,
      cellValueType: CellValueType.Number,
      dbFieldName: 'score',
      dbFieldType: DbFieldType.Real,
      options: JSON.stringify({ formatting: { type: 'percent', precision: 2 } }),
    });

    await service.fix(field.id, allowDisplayRead);

    expect(await readCell()).toEqual([
      { id: 'recB', title: '50.00%' },
      { id: 'recA', title: '12.50%' },
      { id: 'recC' },
    ]);
  });

  it('serializes structured display fields to text in their stored element order', async () => {
    const service = createDataService({
      type: FieldType.User,
      dbFieldName: 'people',
      dbFieldType: DbFieldType.Json,
      isMultipleCellValue: true,
      options: JSON.stringify({ isMultiple: true }),
    });

    await service.fix(field.id, allowDisplayRead);

    expect(await readCell()).toEqual([
      { id: 'recB', title: 'Bo' },
      { id: 'recA', title: 'Ada, Lin' },
      { id: 'recC' },
    ]);
  });

  it('repairs non-string titles even when the linked record IDs match', async () => {
    const service = createDataService({});
    await client.exec(`
      UPDATE "bseTest".orders SET customer = '[{"id":"recB","title":20},{"id":"recA"},{"id":"recC"}]';
    `);

    expect(await service.getIssues(tableId, field)).toEqual([
      expect.objectContaining({ fieldId: field.id, type: 'InvalidLinkReference' }),
    ]);
    await service.fix(field.id, allowDisplayRead);
    expect(await readCell()).toEqual([
      { id: 'recB', title: 'B' },
      { id: 'recA', title: 'A' },
      { id: 'recC', title: 'C' },
    ]);
  });

  it('rebuilds checkbox display titles from the authorized foreign primary field', async () => {
    const service = createDataService(checkboxDisplayField, primaryField);
    const assertDisplayRead =
      vi.fn<(tableId: string, fieldId: string) => Promise<void>>(allowDisplayRead);

    await service.fix(field.id, assertDisplayRead);

    expect(assertDisplayRead).toHaveBeenCalledExactlyOnceWith(
      primaryField.tableId,
      primaryField.id
    );
    expect(await readCell()).toEqual([
      { id: 'recB', title: 'B' },
      { id: 'recA', title: 'A' },
      { id: 'recC', title: 'C' },
    ]);
  });

  it('keeps checkbox lookup titles on the configured display field', async () => {
    const service = createDataService(
      {
        ...checkboxDisplayField,
        dbFieldName: 'active_lookup',
        dbFieldType: DbFieldType.Json,
        isLookup: true,
        isComputed: true,
        isMultipleCellValue: true,
        lookupOptions: JSON.stringify({
          linkFieldId: 'fldRelatedLink',
          lookupFieldId: 'fldRelatedActive',
          foreignTableId: 'tbl0123456789ABCDEF',
        }),
      },
      primaryField
    );
    await client.exec(`
      ALTER TABLE "bseTest".customers ADD COLUMN active_lookup jsonb;
      UPDATE "bseTest".customers SET active_lookup = jsonb_build_array(active)
      WHERE active IS NOT NULL;
    `);
    const assertDisplayRead = async (_tableId: string, fieldId: string) => {
      if (fieldId !== checkboxDisplayField.id) throw new ForbiddenException();
    };

    await service.fix(field.id, assertDisplayRead);

    expect(await readCell()).toEqual([
      { id: 'recB', title: 'false' },
      { id: 'recA', title: 'true' },
      { id: 'recC' },
    ]);
  });

  it('detects existing relations behind a missing payload column during repair preflight', async () => {
    const service = createDataService({});
    await client.exec('ALTER TABLE "bseTest".orders DROP COLUMN customer');

    expect(await service.getIssues(tableId, field)).toEqual([]);
    expect(await service.getIssues(tableId, field, { missingPayloadAsEmpty: true })).toEqual([
      expect.objectContaining({ fieldId: field.id, type: 'InvalidLinkReference' }),
    ]);

    await client.exec('DELETE FROM "bseTest"."junction_fldLink"');
    expect(await service.getIssues(tableId, field, { missingPayloadAsEmpty: true })).toEqual([]);
  });

  it.each([
    ['customers', 'name', 'Restore the linked display field'],
    ['junction_fldLink', '__id', 'Restore the link storage'],
    ['junction_fldLink', '__fk_self', 'Restore the link storage'],
    ['junction_fldLink', '__fk_foreign', 'Restore the link storage'],
    ['junction_fldLink', '__order', 'Restore the link storage'],
  ])('preserves recoverable link values when %s.%s is missing', async (table, column, error) => {
    const service = createDataService({});
    await client.exec(`ALTER TABLE "bseTest"."${table}" DROP COLUMN "${column}"`);

    await expect(service.fix(field.id, allowDisplayRead)).rejects.toThrow(error);
    expect(await readCell()).toEqual([{ id: 'recOld', title: 'Original' }]);
  });
});
