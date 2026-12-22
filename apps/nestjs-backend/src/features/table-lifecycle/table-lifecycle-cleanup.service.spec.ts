import { ResourceType } from '@teable/openapi';
import { knex as createKnex } from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { TrashEntryService } from '../trash/entry/trash-entry.service';
import { TableLifecycleCleanupService } from './table-lifecycle-cleanup.service';
import { TablePurgeHookRegistry } from './table-purge.hook';

const lifecycleDataKnex = createKnex({ client: 'pg' });

/** Built as Nest builds it: the trash entry owner is injected into a property, on the same Prisma. */
const cleanupService = (...args: ConstructorParameters<typeof TableLifecycleCleanupService>) => {
  const built = new TableLifecycleCleanupService(...args);
  Reflect.set(built, 'trashEntryService', new TrashEntryService(args[0]));
  return built;
};

describe('TableLifecycleCleanupService', () => {
  const createService = () => {
    const prismaClient = {
      tableMeta: {
        findUnique: vi.fn(),
      },
      field: {
        findMany: vi.fn(),
      },
    };
    const prismaService = {
      txClient: vi.fn().mockReturnValue(prismaClient),
      base: { findUnique: vi.fn().mockResolvedValue({ spaceId: 'spc1' }) },
    };
    const databaseRouter = {
      isMetaFallbackForBase: vi.fn().mockResolvedValue(true),
    };
    const tableMutationCacheInvalidator = {
      invalidateDroppedTable: vi.fn().mockResolvedValue(undefined),
    };
    const recordHistoryColdStorage = {
      deleteTablePrefix: vi.fn().mockResolvedValue(undefined),
    };
    const tablePurgeHook = { afterPurge: vi.fn().mockResolvedValue(undefined) };
    const purgeHooks = new TablePurgeHookRegistry();
    purgeHooks.register(tablePurgeHook);

    const service = cleanupService(
      prismaService as never,
      databaseRouter as never,
      {} as never,
      tableMutationCacheInvalidator as never,
      recordHistoryColdStorage as never,
      purgeHooks
    );

    return {
      service,
      prismaService,
      prismaClient,
      tableMutationCacheInvalidator,
      recordHistoryColdStorage,
      tablePurgeHook,
    };
  };

  it('returns undefined from captureNativePurgeState when tableMeta is already absent', async () => {
    const { service, prismaClient } = createService();
    prismaClient.tableMeta.findUnique.mockResolvedValueOnce(null);
    prismaClient.field.findMany.mockResolvedValueOnce([]);

    await expect(service.captureNativePurgeState('tblMissing')).resolves.toBeUndefined();
  });

  it('captures dbTableName and fieldIds when tableMeta exists', async () => {
    const { service, prismaClient } = createService();
    prismaClient.tableMeta.findUnique.mockResolvedValueOnce({ dbTableName: 'bse1.tbl1' });
    prismaClient.field.findMany.mockResolvedValueOnce([{ id: 'fld1' }, { id: 'fld2' }]);

    await expect(service.captureNativePurgeState('tbl1')).resolves.toEqual({
      dbTableName: 'bse1.tbl1',
      fieldIds: ['fld1', 'fld2'],
    });
  });

  it('limits post-commit cleanupAfterNativePurge to cache invalidation and storage', async () => {
    const {
      service,
      prismaClient,
      tableMutationCacheInvalidator,
      recordHistoryColdStorage,
      tablePurgeHook,
    } = createService();

    await service.cleanupAfterNativePurge('bse1', 'tbl1', {
      dbTableName: 'bse1.tbl1',
      fieldIds: ['fld1'],
    });

    expect(tableMutationCacheInvalidator.invalidateDroppedTable).toHaveBeenCalledWith('bse1.tbl1');
    expect(recordHistoryColdStorage.deleteTablePrefix).toHaveBeenCalledWith('tbl1');
    // the base outlives a table purge and tells the space
    expect(tablePurgeHook.afterPurge).toHaveBeenCalledWith({ spaceId: 'spc1', tableIds: ['tbl1'] });
    expect(prismaClient.field.findMany).not.toHaveBeenCalled();
  });

  it('passes the space a base purge read, its base row being gone', async () => {
    const { service, prismaService, tablePurgeHook } = createService();

    await service.cleanupAfterPurge({ baseId: 'bse1', spaceId: 'spc9', tableIds: ['tbl1'] });

    expect(prismaService.base.findUnique).not.toHaveBeenCalled();
    expect(tablePurgeHook.afterPurge).toHaveBeenCalledWith({ spaceId: 'spc9', tableIds: ['tbl1'] });
  });

  it('does not fail a committed purge when the purge hook fails', async () => {
    const { service, recordHistoryColdStorage, tablePurgeHook } = createService();
    tablePurgeHook.afterPurge.mockRejectedValueOnce(new Error('queue down'));

    await expect(
      service.cleanupAfterPurge({ baseId: 'bse1', spaceId: 'spc1', tableIds: ['tbl1', 'tbl2'] })
    ).resolves.toBeUndefined();

    expect(recordHistoryColdStorage.deleteTablePrefix.mock.calls).toEqual([['tbl1'], ['tbl2']]);
  });
});

describe('TableLifecycleCleanupService.cleanTablesRelatedData', () => {
  it('routes metadata cleanup to meta prisma and trash/history cleanup to data prisma', async () => {
    const metaTxClient = {
      field: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      view: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      comment: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      commentSubscription: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      attachmentsTable: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      ops: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      tableMeta: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      trash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
    };
    const dataTxClient = {
      attachmentsTable: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      recordHistory: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      tableTrash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      recordTrash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
    };
    const prismaService = {
      txClient: vi.fn().mockReturnValue(metaTxClient),
    };
    const databaseRouter = {
      dataPrismaForBase: vi.fn().mockResolvedValue(dataTxClient),
      isMetaFallbackForBase: vi.fn().mockResolvedValue(false),
    };

    const service = cleanupService(
      prismaService as never,
      databaseRouter as never,
      {} as never,
      {} as never,
      { deleteTablePrefix: async () => undefined } as never
    );

    await service.cleanTablesRelatedData('bseTest', ['tblA', 'tblB']);

    expect(metaTxClient.field.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(metaTxClient.comment.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(metaTxClient.commentSubscription.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(metaTxClient.trash.deleteMany).toHaveBeenCalledWith({
      where: {
        resourceId: { in: ['tblA', 'tblB'] },
        resourceType: 'table',
      },
    });
    expect(dataTxClient.attachmentsTable.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(dataTxClient.recordHistory.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(dataTxClient.tableTrash.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(dataTxClient.recordTrash.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA', 'tblB'] } },
    });
    expect(databaseRouter.dataPrismaForBase).toHaveBeenCalledWith('bseTest', undefined);
  });

  it('uses the routed data transaction client when requested', async () => {
    const metaTxClient = {
      field: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      view: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      comment: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      commentSubscription: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      attachmentsTable: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      ops: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      tableMeta: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      trash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
    };
    const dataTxClient = {
      attachmentsTable: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      recordHistory: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      tableTrash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
      recordTrash: { deleteMany: vi.fn().mockResolvedValue(undefined) },
    };
    const dataRootClient = {
      txClient: vi.fn().mockReturnValue(dataTxClient),
      attachmentsTable: { deleteMany: vi.fn() },
      recordHistory: { deleteMany: vi.fn() },
      tableTrash: { deleteMany: vi.fn() },
      recordTrash: { deleteMany: vi.fn() },
    };
    const prismaService = {
      txClient: vi.fn().mockReturnValue(metaTxClient),
    };
    const databaseRouter = {
      dataPrismaForBase: vi.fn().mockResolvedValue(dataRootClient),
      isMetaFallbackForBase: vi.fn().mockResolvedValue(false),
    };

    const service = cleanupService(
      prismaService as never,
      databaseRouter as never,
      {} as never,
      {} as never,
      { deleteTablePrefix: async () => undefined } as never
    );

    await service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true });

    expect(databaseRouter.dataPrismaForBase).toHaveBeenCalledWith('bseTest', {
      useTransaction: true,
    });
    expect(dataRootClient.txClient).toHaveBeenCalled();
    expect(dataTxClient.recordHistory.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA'] } },
    });
    expect(dataRootClient.recordHistory.deleteMany).not.toHaveBeenCalled();
  });
});

describe('TableLifecycleCleanupService.dropTables', () => {
  it('loads table metadata from meta prisma and executes physical drops on data prisma', async () => {
    const executeRawUnsafe = vi.fn().mockResolvedValue(undefined);
    const metaTxClient = {
      tableMeta: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'tblA',
            baseId: 'bseTest',
            dbTableName: 'bseTest.tblA',
            version: 3,
            deletedTime: null,
          },
        ]),
      },
    };
    const prismaService = {
      txClient: vi.fn().mockReturnValue(metaTxClient),
    };
    const databaseRouter = {
      dataKnex: () => lifecycleDataKnex,
      executeDataPrismaForTable: vi.fn(async (_tableId: string, sql: string) =>
        executeRawUnsafe(sql)
      ),
    };
    const rawOpStagingService = {
      saveRawOps: vi.fn().mockResolvedValue(undefined),
    };
    const tableMutationCacheInvalidator = {
      invalidateDroppedTable: vi.fn().mockResolvedValue(undefined),
    };

    const service = cleanupService(
      prismaService as never,
      databaseRouter as never,
      rawOpStagingService as never,
      tableMutationCacheInvalidator as never,
      { deleteTablePrefix: async () => undefined } as never
    );

    await service.dropTables(['tblA']);

    expect(metaTxClient.tableMeta.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['tblA'] } },
      select: { dbTableName: true, version: true, id: true, baseId: true, deletedTime: true },
    });
    expect(rawOpStagingService.saveRawOps).toHaveBeenCalledWith('bseTest', 'del', 'tbl', [
      { docId: 'tblA', version: 3 },
    ]);
    expect(executeRawUnsafe).toHaveBeenCalledWith('DROP TABLE IF EXISTS "bseTest"."tblA" CASCADE');
    expect(databaseRouter.executeDataPrismaForTable).toHaveBeenCalledWith(
      'tblA',
      'DROP TABLE IF EXISTS "bseTest"."tblA" CASCADE',
      { useTransaction: true }
    );
    expect(tableMutationCacheInvalidator.invalidateDroppedTable).toHaveBeenCalledWith(
      'bseTest.tblA'
    );
  });

  const buildService = (dropError: Error, { isMetaFallback = true } = {}) => {
    const metaTxClient = {
      tableMeta: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'tblA',
            baseId: 'bseTest',
            dbTableName: 'bseTest.tblA',
            version: 3,
            deletedTime: new Date(),
          },
        ]),
      },
    };
    const databaseRouter = {
      dataKnex: () => lifecycleDataKnex,
      executeDataPrismaForTable: vi.fn().mockRejectedValue(dropError),
      isMetaFallbackForBase: vi.fn().mockResolvedValue(isMetaFallback),
    };
    const tableMutationCacheInvalidator = {
      invalidateDroppedTable: vi.fn().mockResolvedValue(undefined),
    };
    const service = cleanupService(
      { txClient: vi.fn().mockReturnValue(metaTxClient) } as never,
      databaseRouter as never,
      { saveRawOps: vi.fn() } as never,
      tableMutationCacheInvalidator as never,
      { deleteTablePrefix: async () => undefined } as never
    );
    return { service, databaseRouter, tableMutationCacheInvalidator };
  };

  it('tolerates a failed physical drop on a bound (BYODB) data database', async () => {
    const { service, tableMutationCacheInvalidator } = buildService(
      new Error('(ENOTFOUND) tenant/user postgres.abc not found'),
      { isMetaFallback: false }
    );

    await expect(service.dropTables(['tblA'])).resolves.toBeUndefined();
    expect(tableMutationCacheInvalidator.invalidateDroppedTable).toHaveBeenCalledWith(
      'bseTest.tblA'
    );
  });

  it('classifies the drop failure without re-migrating the unreachable database', async () => {
    const { service, databaseRouter } = buildService(
      new Error('(ENOTFOUND) tenant/user postgres.abc not found'),
      { isMetaFallback: false }
    );

    await service.dropTables(['tblA']);

    expect(databaseRouter.isMetaFallbackForBase).toHaveBeenCalledWith('bseTest', {
      useTransaction: true,
    });
  });

  it('rethrows platform data DB errors from the physical drop', async () => {
    const { service } = buildService(
      new Error("Can't reach database server at `db.example.com:5432`")
    );

    await expect(service.dropTables(['tblA'])).rejects.toThrow("Can't reach database server");
  });
});

describe('TableLifecycleCleanupService.cleanTablesRelatedData', () => {
  const buildService = (
    dataDbError?: Error,
    {
      isMetaFallback = false,
      tableTrashError,
    }: { isMetaFallback?: boolean; tableTrashError?: Error } = {}
  ) => {
    const deleteMany = () => vi.fn().mockResolvedValue({ count: 0 });
    const metaTxClient = {
      field: { deleteMany: deleteMany() },
      view: { deleteMany: deleteMany() },
      comment: { deleteMany: deleteMany() },
      commentSubscription: { deleteMany: deleteMany() },
      attachmentsTable: { deleteMany: deleteMany() },
      ops: { deleteMany: deleteMany() },
      tableMeta: { deleteMany: deleteMany() },
      trash: { deleteMany: deleteMany() },
    };
    const dataPrisma = {
      attachmentsTable: { deleteMany: deleteMany() },
      recordHistory: { deleteMany: deleteMany() },
      tableTrash: {
        deleteMany: tableTrashError ? vi.fn().mockRejectedValue(tableTrashError) : deleteMany(),
      },
      recordTrash: { deleteMany: deleteMany() },
    };
    const databaseRouter = {
      dataPrismaForBase: dataDbError
        ? vi.fn().mockRejectedValue(dataDbError)
        : vi.fn().mockResolvedValue(dataPrisma),
      isMetaFallbackForBase: vi.fn().mockResolvedValue(isMetaFallback),
    };
    const service = cleanupService(
      { txClient: vi.fn().mockReturnValue(metaTxClient) } as never,
      databaseRouter as never,
      {} as never,
      {} as never,
      { deleteTablePrefix: async () => undefined } as never
    );
    return { service, databaseRouter, metaTxClient, dataPrisma };
  };

  it('purges record history and trash snapshots on the data database', async () => {
    const { service, dataPrisma, metaTxClient } = buildService();

    await service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true });

    expect(dataPrisma.recordHistory.deleteMany).toHaveBeenCalledWith({
      where: { tableId: { in: ['tblA'] } },
    });
    expect(dataPrisma.tableTrash.deleteMany).toHaveBeenCalled();
    expect(dataPrisma.recordTrash.deleteMany).toHaveBeenCalled();
    expect(metaTxClient.trash.deleteMany).toHaveBeenCalled();
  });

  it('still removes the meta trash row when the bound (BYODB) data database is gone', async () => {
    const { service, metaTxClient, databaseRouter } = buildService(
      new Error('(ENOTFOUND) tenant/user postgres.abc not found'),
      { isMetaFallback: false }
    );

    await expect(
      service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true })
    ).resolves.toBeUndefined();

    expect(metaTxClient.trash.deleteMany).toHaveBeenCalledWith({
      where: { resourceId: { in: ['tblA'] }, resourceType: ResourceType.Table },
    });
    expect(databaseRouter.isMetaFallbackForBase).toHaveBeenCalledWith('bseTest', {
      useTransaction: true,
    });
  });

  it('rethrows platform data DB errors from the related-data cleanup', async () => {
    const { service } = buildService(
      new Error("Can't reach database server at `db.example.com:5432`"),
      { isMetaFallback: true }
    );

    await expect(
      service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true })
    ).rejects.toThrow("Can't reach database server");
  });

  it('keeps purging after swallowing one relation that the bound database never had', async () => {
    const { service, dataPrisma, metaTxClient } = buildService(undefined, {
      isMetaFallback: false,
      tableTrashError: new Error('relation "table_trash" does not exist'),
    });

    await expect(
      service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true })
    ).resolves.toBeUndefined();

    expect(dataPrisma.recordTrash.deleteMany).toHaveBeenCalled();
    expect(metaTxClient.trash.deleteMany).toHaveBeenCalled();
  });

  it('keeps the meta trash row when the cleanup failure is rethrown', async () => {
    const { service, metaTxClient } = buildService(
      new Error("Can't reach database server at `db.example.com:5432`"),
      { isMetaFallback: true }
    );

    await expect(
      service.cleanTablesRelatedData('bseTest', ['tblA'], { useTransaction: true })
    ).rejects.toThrow();

    expect(metaTxClient.trash.deleteMany).not.toHaveBeenCalled();
  });
});
