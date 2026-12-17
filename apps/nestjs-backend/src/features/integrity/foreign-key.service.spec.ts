import { Prisma as DataPrisma } from '@teable/db-data-prisma';
import knex from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { ForeignKeyIntegrityService } from './foreign-key.service';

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

const junctionLink = {
  id: 'fldLink',
  name: 'Customer',
  options: {
    foreignTableId: 'tblCustomers',
    fkHostTableName: 'bseA.junction_fldLink',
    selfKeyName: '__fk_self',
    foreignKeyName: '__fk_foreign',
  },
};

/** A one-way link from Orders to Customers of another base, keyed on the Orders table. */
const crossBaseOneWayLink = {
  id: 'fldLink',
  name: 'Customer',
  options: {
    baseId: 'bseB',
    foreignTableId: 'tblCustomers',
    fkHostTableName: 'bseA.orders',
    selfKeyName: '__id',
    foreignKeyName: '__fk_fldLink',
  },
};

const checkReferencesWith = (
  queryDataPrismaForTable: ReturnType<typeof vi.fn>,
  field: typeof junctionLink = junctionLink
) =>
  new ForeignKeyIntegrityService(
    {
      tableMeta: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'tblOrders', dbTableName: 'bseA.orders' },
          { id: 'tblCustomers', dbTableName: 'bseB.customers' },
        ]),
      },
    } as never,
    { queryDataPrismaForTable } as never,
    knex({ client: 'pg' })
  ).getIssues('tblOrders', field as never);

describe('ForeignKeyIntegrityService', () => {
  it('reports references to missing records', async () => {
    const query = vi.fn().mockResolvedValue([{ exists: 1 }]);

    const issues = await checkReferencesWith(query);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toBe('tblOrders');
    expect(issues).toEqual([
      expect.objectContaining({
        type: 'MissingRecordReference',
        fieldId: 'fldLink',
        message: expect.stringContaining('references to missing records'),
      }),
    ]);
  });

  it('reports a cross-base one-way link to a missing record', async () => {
    const query = vi.fn().mockResolvedValue([{ exists: 1 }]);

    const issues = await checkReferencesWith(query, crossBaseOneWayLink);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toContain('from "bseB"."customers" as "referenced"');
    expect(issues).toEqual([
      expect.objectContaining({
        type: 'MissingRecordReference',
        fieldId: 'fldLink',
      }),
    ]);
  });

  // The caller reports a missing key host table or key column, but not the target table or its
  // `__id`. Prisma 6.2.1 failed the check on them: the catch here never matched an error of the
  // data database's client. The native check now propagates the query error.
  it.each([
    ['the target table', '42P01', 'relation "bseB.customers" does not exist'],
    ['the target __id column', '42703', 'column customers.__id does not exist'],
    ['permission', '42501', 'permission denied for table customers'],
    ['a cancelled query', '57014', 'canceling statement due to statement timeout'],
  ])(
    'fails a cross-base one-way link check on missing %s instead of reporting no issues',
    async (_case, sqlState, message) => {
      const error = dataQueryError(sqlState, message);

      await expect(
        checkReferencesWith(vi.fn().mockRejectedValue(error), crossBaseOneWayLink)
      ).rejects.toBe(error);
    }
  );
});
