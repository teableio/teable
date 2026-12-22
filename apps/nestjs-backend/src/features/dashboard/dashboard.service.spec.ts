import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { HttpErrorCode } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import { PluginPosition, TrashType } from '@teable/openapi';
import type { ClsService } from 'nestjs-cls';
import { GlobalModule } from '../../global/global.module';
import type { IClsStore } from '../../types/cls';
import type { AuditScope } from '../audit/audit-scope';
import type { PermissionService } from '../auth/permission.service';
import type { CollaboratorService } from '../collaborator/collaborator.service';
import type { PinService } from '../pin/pin.service';
import { TrashEntryService } from '../trash/entry/trash-entry.service';
import { DashboardModule } from './dashboard.module';
import { DashboardService } from './dashboard.service';

describe('DashboardService', () => {
  let service: DashboardService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, DashboardModule],
    }).compile();

    service = module.get<DashboardService>(DashboardService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('DashboardService audit', () => {
  const baseId = 'bseAudit';
  const dashboardId = 'dshAudit';
  const pluginId = 'plgAudit';
  const emitAtomic = vi.fn();
  const tx = {
    $queryRaw: vi.fn(),
    plugin: { findFirstOrThrow: vi.fn() },
    pluginInstall: { create: vi.fn(), delete: vi.fn() },
    dashboard: { findFirstOrThrow: vi.fn(), update: vi.fn() },
    collaborator: { count: vi.fn() },
  };
  const prismaService = {
    ...tx,
    txClient: () => tx,
    $tx: vi.fn(async (fn: (prisma: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const cls = { get: vi.fn(() => 'usrActor') } as unknown as ClsService<IClsStore>;
  let service: DashboardService;

  beforeEach(() => {
    vi.clearAllMocks();
    tx.dashboard.findFirstOrThrow.mockResolvedValue({ layout: null });
    service = new DashboardService(
      prismaService,
      cls,
      {} as CollaboratorService,
      { emitAtomic } as unknown as AuditScope,
      {} as PermissionService,
      {} as PinService,
      {} as TrashEntryService
    );
  });

  it('records plugin.install for a dashboard install', async () => {
    tx.plugin.findFirstOrThrow.mockResolvedValue({ id: pluginId });
    tx.pluginInstall.create.mockResolvedValue({
      id: 'pinAudit',
      name: 'Chart',
      pluginId,
      plugin: { pluginUser: null },
    });

    await service.installPlugin(baseId, dashboardId, { pluginId, name: 'Chart' });

    expect(emitAtomic).toHaveBeenCalledWith({
      action: 'plugin.install',
      resourceId: 'pinAudit',
      params: {
        pluginId,
        name: 'Chart',
        location: PluginPosition.Dashboard,
        baseId,
        dashboardId,
      },
    });
  });

  it('records plugin.uninstall with the removed plugin', async () => {
    tx.pluginInstall.delete.mockResolvedValue({ id: 'pinAudit', pluginId, name: 'Chart' });

    await service.removePlugin(baseId, dashboardId, 'pinAudit');

    expect(emitAtomic).toHaveBeenCalledWith({
      action: 'plugin.uninstall',
      resourceId: 'pinAudit',
      params: {
        pluginId,
        name: 'Chart',
        location: PluginPosition.Dashboard,
        baseId,
        dashboardId,
      },
    });
  });

  it('writes no row when the plugin to remove is not found', async () => {
    tx.pluginInstall.delete.mockRejectedValue(new Error('Record to delete does not exist'));

    await expect(service.removePlugin(baseId, dashboardId, 'pinMissing')).rejects.toMatchObject({
      message: 'Plugin not found',
    });
    expect(emitAtomic).not.toHaveBeenCalled();
  });
});

describe('DashboardService permanent delete', () => {
  const tx = {
    dashboard: { findMany: vi.fn(), deleteMany: vi.fn() },
    pluginInstall: { deleteMany: vi.fn() },
    trash: { deleteMany: vi.fn() },
  };
  const pinService = { deleteForResources: vi.fn() };
  const prismaService = {
    txClient: () => tx,
    $tx: vi.fn(async (fn: (prisma: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const service = new DashboardService(
    prismaService,
    {} as ClsService<IClsStore>,
    {} as CollaboratorService,
    {} as AuditScope,
    {} as PermissionService,
    pinService as unknown as PinService,
    new TrashEntryService(prismaService)
  );

  it('deletes nothing outside its base, and reports a dashboard no longer in it as not found', async () => {
    tx.dashboard.deleteMany.mockResolvedValue({ count: 0 });
    // It was moved to another base: it still exists there.
    tx.dashboard.findMany.mockResolvedValue([{ id: 'dsh1' }]);

    await expect(service.deleteDashboard('bse1', 'dsh1', true)).rejects.toMatchObject({
      code: HttpErrorCode.NOT_FOUND,
    });
    expect(tx.dashboard.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['dsh1'] }, baseId: 'bse1' },
    });
    expect(tx.pluginInstall.deleteMany).toHaveBeenCalledWith({
      where: { position: PluginPosition.Dashboard, positionId: { in: ['dsh1'] }, baseId: 'bse1' },
    });
    expect(tx.trash.deleteMany).toHaveBeenCalledWith({
      where: { resourceType: TrashType.Dashboard, resourceId: { in: ['dsh1'] }, parentId: 'bse1' },
    });
    expect(pinService.deleteForResources).toHaveBeenLastCalledWith([]);
  });

  it('purges every dashboard of a base, trashed ones included, before their widgets', async () => {
    tx.dashboard.findMany.mockResolvedValue([{ id: 'dsh1' }, { id: 'dsh2' }]);
    tx.dashboard.deleteMany.mockResolvedValue({ count: 2 });

    await expect(service.permanentDeleteDashboards({ baseId: 'bse1' })).resolves.toBe(2);

    const dashboardIds = { in: ['dsh1', 'dsh2'] };
    expect(tx.dashboard.findMany).toHaveBeenCalledWith({
      where: { baseId: 'bse1' },
      select: { id: true },
    });
    expect(tx.dashboard.deleteMany).toHaveBeenLastCalledWith({
      where: { id: dashboardIds, baseId: 'bse1' },
    });
    expect(tx.pluginInstall.deleteMany).toHaveBeenLastCalledWith({
      where: { position: PluginPosition.Dashboard, positionId: dashboardIds, baseId: 'bse1' },
    });
    expect(tx.trash.deleteMany).toHaveBeenLastCalledWith({
      where: { resourceType: TrashType.Dashboard, resourceId: dashboardIds, parentId: 'bse1' },
    });
    expect(pinService.deleteForResources).toHaveBeenLastCalledWith(['dsh1', 'dsh2']);
    expect(tx.dashboard.deleteMany.mock.invocationCallOrder.at(-1)).toBeLessThan(
      tx.pluginInstall.deleteMany.mock.invocationCallOrder.at(-1)!
    );
  });
});

describe('DashboardService beside a permanent delete', () => {
  let inTransaction = false;
  const tx = {
    $queryRaw: vi.fn(),
    dashboard: {
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    pluginInstall: { delete: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  };
  const prismaService = {
    txClient: () => tx,
    $tx: vi.fn(async (fn: (prisma: typeof tx) => unknown) => {
      inTransaction = true;
      try {
        return await fn(tx);
      } finally {
        inTransaction = false;
      }
    }),
  } as unknown as PrismaService;
  const service = new DashboardService(
    prismaService,
    { get: vi.fn(() => 'usrActor') } as unknown as ClsService<IClsStore>,
    {} as CollaboratorService,
    { emitAtomic: vi.fn() } as unknown as AuditScope,
    {} as PermissionService,
    {} as PinService,
    {} as TrashEntryService
  );
  const lockStatement = () => (tx.$queryRaw.mock.calls[0][0] as string[]).join('?');
  const firstCall = (fn: { mock: { invocationCallOrder: number[] } }) =>
    fn.mock.invocationCallOrder[0];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('locks the dashboard before deleting a widget of it', async () => {
    tx.pluginInstall.delete.mockResolvedValue({ id: 'pin1', pluginId: 'plg1', name: 'Chart' });
    tx.dashboard.findFirstOrThrow.mockResolvedValue({ layout: null });

    await service.removePlugin('bse1', 'dsh1', 'pin1');

    expect(lockStatement()).toContain('FOR UPDATE');
    expect(firstCall(tx.$queryRaw)).toBeLessThan(firstCall(tx.pluginInstall.delete));
  });

  it('copies a dashboard read under a lock held until the copy is written', async () => {
    const readInTransaction: boolean[] = [];
    tx.dashboard.findFirst.mockImplementation(async () => {
      readInTransaction.push(inTransaction);
      return { id: 'dsh1', name: 'Sales', layout: null };
    });
    tx.pluginInstall.findMany.mockImplementation(async () => {
      readInTransaction.push(inTransaction);
      return [];
    });
    tx.dashboard.findMany.mockResolvedValue([]);

    await service.duplicateDashboard('bse1', 'dsh1', {});

    expect(lockStatement()).toContain('FOR SHARE');
    expect(readInTransaction).toEqual([true, true]);
    expect(firstCall(tx.$queryRaw)).toBeLessThan(firstCall(tx.dashboard.findFirst));
    expect(firstCall(tx.dashboard.findFirst)).toBeLessThan(firstCall(tx.pluginInstall.findMany));
    expect(tx.dashboard.create).toHaveBeenCalledTimes(1);
  });

  it('reports a copy whose source is gone as not found', async () => {
    tx.dashboard.findFirst.mockResolvedValue(null);

    await expect(service.duplicateDashboard('bse1', 'dsh1', {})).rejects.toMatchObject({
      code: HttpErrorCode.NOT_FOUND,
    });
    expect(tx.dashboard.create).not.toHaveBeenCalled();
  });

  it('passes on a failed read of the source as it is', async () => {
    const failure = new Error("Can't reach database server");
    tx.dashboard.findFirst.mockRejectedValue(failure);

    await expect(service.duplicateDashboard('bse1', 'dsh1', {})).rejects.toBe(failure);
    expect(tx.dashboard.create).not.toHaveBeenCalled();
  });
});
