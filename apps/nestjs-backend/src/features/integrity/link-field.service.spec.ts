import { FieldType, Relationship } from '@teable/core';
import { Prisma as DataPrisma } from '@teable/db-data-prisma';
import { describe, expect, it, vi } from 'vitest';
import { LinkFieldIntegrityService } from './link-field.service';

const ordersTable = 'bseTest.orders';
const customerField = 'customer';
const junctionTable = 'bseTest.junction_fldLink';

const linkField = {
  id: 'fldLink',
  name: 'Customer',
  type: FieldType.Link,
  dbFieldName: customerField,
  isMultipleCellValue: true,
  options: {
    relationship: Relationship.ManyMany,
    fkHostTableName: junctionTable,
    selfKeyName: '__fk_self',
    foreignKeyName: '__fk_foreign',
    foreignTableId: 'tblCustomers',
  },
};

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

const checkLinksWith = (dataQueryRawUnsafe: ReturnType<typeof vi.fn>) =>
  new LinkFieldIntegrityService(
    {
      tableMeta: {
        findFirstOrThrow: vi.fn().mockResolvedValue({ name: 'Orders', dbTableName: ordersTable }),
      },
    } as never,
    {
      dataPrismaExecutorForTable: vi
        .fn()
        .mockResolvedValue({ $queryRawUnsafe: dataQueryRawUnsafe }),
    } as never,
    {
      checkColumnExist: vi.fn().mockResolvedValue(true),
      integrityQuery: vi.fn().mockReturnValue({ checkLinks: vi.fn().mockReturnValue('select') }),
    } as never
  ).getIssues('tblOrders', linkField as never);

describe('LinkFieldIntegrityService', () => {
  it('checks link data through the data database', async () => {
    const metaQueryRawUnsafe = vi.fn();
    const dataQueryRawUnsafe = vi.fn().mockResolvedValue([{ id: 'recA' }]);
    const prismaService = {
      tableMeta: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          name: 'Orders',
          dbTableName: ordersTable,
        }),
      },
      $queryRawUnsafe: metaQueryRawUnsafe,
    };
    const dataPrismaService = {
      $queryRawUnsafe: dataQueryRawUnsafe,
    };
    const databaseRouter = {
      dataPrismaExecutorForTable: vi.fn().mockResolvedValue(dataPrismaService),
    };
    const checkLinks = vi.fn().mockReturnValue('select inconsistent links');
    const dbProvider = {
      checkColumnExist: vi.fn().mockResolvedValue(true),
      integrityQuery: vi.fn().mockReturnValue({
        checkLinks,
      }),
    };
    const service = new LinkFieldIntegrityService(
      prismaService as never,
      databaseRouter as never,
      dbProvider as never
    );

    const issues = await service.getIssues('tblOrders', {
      id: 'fldLink',
      name: 'Customer',
      type: FieldType.Link,
      dbFieldName: customerField,
      isMultipleCellValue: true,
      options: {
        relationship: Relationship.ManyMany,
        fkHostTableName: junctionTable,
        selfKeyName: '__fk_self',
        foreignKeyName: '__fk_foreign',
        foreignTableId: 'tblCustomers',
      },
    } as never);

    expect(databaseRouter.dataPrismaExecutorForTable).toHaveBeenCalledWith('tblOrders');
    expect(dbProvider.checkColumnExist).toHaveBeenCalledWith(
      ordersTable,
      customerField,
      dataPrismaService
    );
    expect(dataQueryRawUnsafe).toHaveBeenCalledWith('select inconsistent links');
    expect(metaQueryRawUnsafe).not.toHaveBeenCalled();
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

    await expect(checkLinksWith(vi.fn().mockRejectedValue(error))).rejects.toBe(error);
  });

  it('fixes link data through the data database', async () => {
    const dataExecuteRawUnsafe = vi.fn().mockResolvedValue(1);
    const dataPrismaService = {
      $executeRawUnsafe: dataExecuteRawUnsafe,
    };
    const databaseRouter = {
      dataPrismaExecutorForTable: vi.fn().mockResolvedValue(dataPrismaService),
    };
    const fixLinks = vi.fn().mockReturnValue('update inconsistent links');
    const dbProvider = {
      checkColumnExist: vi.fn().mockResolvedValue(true),
      integrityQuery: vi.fn().mockReturnValue({
        fixLinks,
      }),
    };
    const service = new LinkFieldIntegrityService(
      {} as never,
      databaseRouter as never,
      dbProvider as never
    );

    const result = await (
      service as unknown as {
        fixLinks: (params: {
          recordIds: string[];
          dbTableName: string;
          foreignDbTableName: string;
          fkHostTableName: string;
          lookupDbFieldName: string;
          selfKeyName: string;
          foreignKeyName: string;
          linkDbFieldName: string;
          isMultiValue: boolean;
          routingTableId: string;
        }) => Promise<number>;
      }
    ).fixLinks({
      recordIds: ['recA'],
      dbTableName: ordersTable,
      foreignDbTableName: 'bseTest.customers',
      fkHostTableName: junctionTable,
      lookupDbFieldName: 'name',
      selfKeyName: '__fk_self',
      foreignKeyName: '__fk_foreign',
      linkDbFieldName: customerField,
      isMultiValue: true,
      routingTableId: 'tblOrders',
    });

    expect(databaseRouter.dataPrismaExecutorForTable).toHaveBeenCalledWith('tblOrders');
    expect(dbProvider.checkColumnExist).toHaveBeenCalledWith(
      ordersTable,
      customerField,
      dataPrismaService
    );
    expect(dataExecuteRawUnsafe).toHaveBeenCalledWith('update inconsistent links');
    expect(result).toBe(1);
  });
});
