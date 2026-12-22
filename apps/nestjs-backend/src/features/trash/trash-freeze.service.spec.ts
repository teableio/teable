import { HttpErrorCode } from '@teable/core';
import { TableTrashType, TrashType } from '@teable/openapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomHttpException } from '../../custom.exception';
import { BaseTrashHandler } from '../base/base.trash-handler';
import { BaseNodeFolderService } from '../base-node/folder/base-node-folder.service';
import { FolderTrashHandler } from '../base-node/folder/folder.trash-handler';
import { DashboardService } from '../dashboard/dashboard.service';
import { DashboardTrashHandler } from '../dashboard/dashboard.trash-handler';
import { SpaceTrashHandler } from '../space/space.trash-handler';
import { TableTrashHandler } from '../table/table.trash-handler';
import { TrashEntryService } from './entry/trash-entry.service';
import { TrashResourceHandlerRegistry } from './resource/trash-resource-handler.registry';
import { TrashService } from './trash.service';

describe('TrashService write freeze', () => {
  const freezeError = new CustomHttpException(
    'Space data database migration is in progress',
    HttpErrorCode.CONFLICT,
    {
      errorCode: 'SPACE_DATA_DB_MIGRATING',
      migrationJobId: 'sdmjxxx',
    }
  );
  const txClient = {
    trash: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      deleteMany: vi.fn(),
    },
    dashboard: {
      findUnique: vi.fn(),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    pluginInstall: { deleteMany: vi.fn() },
  };
  const prismaService = {
    $tx: vi.fn(async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)),
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    txClient: vi.fn(() => txClient),
    // The restore reads the row once before its transaction, to know which project to lock.
    trash: { findUnique: vi.fn(() => txClient.trash.findUniqueOrThrow()) },
  };
  const dataDbClientManager = {
    dataPrismaForTable: vi.fn(),
  };
  const spaceService = {
    permanentDeleteSpace: vi.fn(),
  };
  const baseService = {
    permanentDeleteBase: vi.fn(),
  };
  const tableOpenApiV2Service = {
    permanentDeleteTables: vi.fn(),
    restoreTable: vi.fn(),
  };
  const migrationGuard = {
    assertSpaceWritable: vi.fn(),
    assertBaseWritable: vi.fn(),
    assertTableWritable: vi.fn(),
  };

  const service = () => {
    const created = new TrashService(
      { del: vi.fn() } as never,
      prismaService as never,
      { get: vi.fn().mockReturnValue('usrxxx') } as never,
      {} as never,
      { validPermissions: vi.fn() } as never,
      spaceService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      dataDbClientManager as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      migrationGuard as never
    );
    (created as unknown as { resourceHandlers: unknown }).resourceHandlers =
      new TrashResourceHandlerRegistry([
        new TableTrashHandler(prismaService as never, tableOpenApiV2Service as never),
        new DashboardTrashHandler(
          prismaService as never,
          new DashboardService(
            prismaService as never,
            {} as never,
            {} as never,
            {} as never,
            {} as never,
            { deleteForResources: vi.fn() } as never,
            new TrashEntryService(prismaService as never)
          )
        ),
        new FolderTrashHandler(
          prismaService as never,
          { get: vi.fn() } as never,
          {} as never,
          new BaseNodeFolderService(
            prismaService as never,
            { get: vi.fn() } as never,
            new TrashEntryService(prismaService as never)
          ),
          {} as never
        ),
        new SpaceTrashHandler(prismaService as never, spaceService as never),
        new BaseTrashHandler(prismaService as never, baseService as never),
      ]);
    return created;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    migrationGuard.assertSpaceWritable.mockRejectedValue(freezeError);
    migrationGuard.assertBaseWritable.mockRejectedValue(freezeError);
    migrationGuard.assertTableWritable.mockRejectedValue(freezeError);
    const trash = {
      id: 'trhxxx',
      resourceId: 'bsexxx',
      resourceType: TrashType.Base,
      parentId: null,
    };
    txClient.trash.findUnique.mockResolvedValue(trash);
    txClient.trash.findUniqueOrThrow.mockResolvedValue(trash);
  });

  it('rejects meta trash restore before restoring or deleting trash metadata', async () => {
    await expect(service().restoreTrash('trhxxx')).rejects.toBe(freezeError);

    expect(migrationGuard.assertBaseWritable).toHaveBeenCalledWith('bsexxx');
    expect(baseService.permanentDeleteBase).not.toHaveBeenCalled();
    expect(tableOpenApiV2Service.restoreTable).not.toHaveBeenCalled();
    expect(txClient.trash.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects data-plane table trash restore before reading target table trash rows', async () => {
    await expect(service().restoreTableResource('optrhxxx', 'tblxxx')).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblxxx');
    expect(dataDbClientManager.dataPrismaForTable).not.toHaveBeenCalled();
  });

  it('rejects trash reset before resetting table trash rows', async () => {
    await expect(
      service().resetTrashItems({ resourceType: TrashType.Table, resourceId: 'tblxxx' })
    ).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblxxx');
    expect(dataDbClientManager.dataPrismaForTable).not.toHaveBeenCalled();
  });

  it('rejects permanent delete before deleting base or table resources', async () => {
    await expect(
      service().deleteResource({
        resourceType: TrashType.Table,
        resourceId: 'tblxxx',
        parentId: 'bsexxx',
      })
    ).rejects.toBe(freezeError);
    await expect(
      service().deleteResource({ resourceType: TrashType.Base, resourceId: 'bsexxx' })
    ).rejects.toBe(freezeError);

    expect(migrationGuard.assertBaseWritable).toHaveBeenCalledWith('bsexxx');
    expect(tableOpenApiV2Service.permanentDeleteTables).not.toHaveBeenCalled();
    expect(baseService.permanentDeleteBase).not.toHaveBeenCalled();
  });

  it('rejects restoring table-scoped trash snapshots before field, view, or record writes', async () => {
    const tableTrash = {
      tableId: 'tblxxx',
      resourceType: TableTrashType.Field,
      snapshot: JSON.stringify([{ id: 'fldxxx' }]),
      createdTime: new Date(),
    };
    dataDbClientManager.dataPrismaForTable.mockResolvedValue({
      tableTrash: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(tableTrash),
        delete: vi.fn(),
      },
      recordTrash: {
        findMany: vi.fn(),
        deleteMany: vi.fn(),
      },
    });

    await expect(service().restoreTableResource('optrhxxx', 'tblxxx')).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblxxx');
    expect(dataDbClientManager.dataPrismaForTable).not.toHaveBeenCalled();
  });

  describe('purging an entry whose project is gone', () => {
    const trash = { resourceType: TrashType.Dashboard, resourceId: 'dshxxx', parentId: 'bsegone' };

    beforeEach(() => {
      migrationGuard.assertBaseWritable.mockImplementation(async (baseId: string) => {
        if (baseId !== 'bsegone') throw freezeError;
        throw new CustomHttpException(`Project ${baseId} not found`, HttpErrorCode.NOT_FOUND);
      });
    });

    it('purges a resource left behind by its own project', async () => {
      txClient.dashboard.findUnique.mockResolvedValue({ baseId: 'bsegone' });

      await service().deleteResource(trash);

      expect(txClient.dashboard.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['dshxxx'] } },
      });
    });

    it('refuses one whose resource is gone as well', async () => {
      txClient.dashboard.findUnique.mockResolvedValue(null);

      await expect(service().deleteResource(trash)).rejects.toMatchObject({
        code: HttpErrorCode.NOT_FOUND,
      });
      expect(txClient.dashboard.deleteMany).not.toHaveBeenCalled();
    });

    it('holds one whose resource lives in another project to that project', async () => {
      txClient.dashboard.findUnique.mockResolvedValue({ baseId: 'bselive' });

      await expect(service().deleteResource(trash)).rejects.toBe(freezeError);
      expect(migrationGuard.assertBaseWritable).toHaveBeenCalledWith('bselive');
      expect(txClient.dashboard.deleteMany).not.toHaveBeenCalled();
    });
  });
});
