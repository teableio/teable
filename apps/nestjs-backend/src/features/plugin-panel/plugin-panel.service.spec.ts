/* eslint-disable @typescript-eslint/no-explicit-any */
import type { PrismaService } from '@teable/db-main-prisma';
import { PluginPosition } from '@teable/openapi';
import type { ClsService } from 'nestjs-cls';
import type { IClsStore } from '../../types/cls';
import type { AuditScope } from '../audit/audit-scope';
import type { BaseImportV2Service } from '../base/base-import-v2.service';
import type { CollaboratorService } from '../collaborator/collaborator.service';
import { PluginPanelService } from './plugin-panel.service';

describe('PluginPanelService audit', () => {
  const tableId = 'tblAudit';
  const baseId = 'bseAudit';
  const pluginPanelId = 'plpAudit';
  const pluginId = 'plgAudit';
  const emitAtomic = vi.fn();
  const tx = {
    tableMeta: { findUnique: vi.fn() },
    plugin: { findFirst: vi.fn() },
    pluginInstall: {
      create: vi.fn(),
      delete: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    pluginPanel: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    collaborator: { count: vi.fn() },
  };
  const prismaService = {
    ...tx,
    txClient: () => tx,
    $tx: vi.fn(async (fn: (prisma: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;
  const cls = { get: vi.fn(() => 'usrActor') } as unknown as ClsService<IClsStore>;
  let service: PluginPanelService;

  beforeEach(() => {
    vi.clearAllMocks();
    tx.tableMeta.findUnique.mockResolvedValue({ baseId });
    tx.pluginPanel.findUnique.mockResolvedValue({ layout: null });
    tx.pluginPanel.findFirst.mockResolvedValue({ id: pluginPanelId });
    tx.pluginInstall.findFirst.mockResolvedValue({ id: 'pinAudit' });
    service = new PluginPanelService(
      prismaService,
      cls,
      {} as CollaboratorService,
      {} as BaseImportV2Service,
      { emitAtomic } as unknown as AuditScope
    );
  });

  it('records plugin.install for a panel install', async () => {
    tx.plugin.findFirst.mockResolvedValue({ id: pluginId, name: 'Chart' });
    tx.pluginInstall.create.mockResolvedValue({
      id: 'pinAudit',
      name: 'Chart',
      pluginId,
      plugin: { pluginUser: null },
    });

    await service.installPluginPanel(tableId, pluginPanelId, { pluginId });

    expect(emitAtomic).toHaveBeenCalledWith({
      action: 'plugin.install',
      resourceId: 'pinAudit',
      params: {
        pluginId,
        name: 'Chart',
        location: PluginPosition.Panel,
        baseId,
        tableId,
        pluginPanelId,
      },
    });
  });

  it('writes no row when the install fails', async () => {
    tx.plugin.findFirst.mockResolvedValue(null);

    await expect(
      service.installPluginPanel(tableId, pluginPanelId, { pluginId })
    ).rejects.toThrow();
    expect(emitAtomic).not.toHaveBeenCalled();
  });

  it('records plugin.uninstall with the removed plugin', async () => {
    tx.pluginInstall.delete.mockResolvedValue({ id: 'pinAudit', pluginId, name: 'Chart' });

    await service.removePluginPanelPlugin(tableId, pluginPanelId, 'pinAudit');

    expect(emitAtomic).toHaveBeenCalledWith({
      action: 'plugin.uninstall',
      resourceId: 'pinAudit',
      params: {
        pluginId,
        name: 'Chart',
        location: PluginPosition.Panel,
        baseId,
        tableId,
        pluginPanelId,
      },
    });
  });

  describe('plugin routes of a panel', () => {
    const pluginInstallId = 'pinPanel';
    const panelInstallWhere = {
      id: pluginInstallId,
      baseId,
      position: PluginPosition.Panel,
      positionId: pluginPanelId,
    };

    beforeEach(() => {
      tx.pluginInstall.findFirst.mockResolvedValue({ id: pluginInstallId });
      tx.pluginInstall.findUnique.mockResolvedValue({
        id: pluginInstallId,
        name: 'Chart',
        pluginId: 'plgchart',
        storage: JSON.stringify({ query: { from: tableId } }),
      });
      tx.pluginInstall.update.mockResolvedValue({ id: pluginInstallId, storage: null });
    });

    it('reads only an install placed in a panel of the table', async () => {
      const res = await service.getPluginPanelPlugin(tableId, pluginPanelId, pluginInstallId);

      expect(tx.pluginPanel.findFirst).toHaveBeenCalledWith({
        where: { id: pluginPanelId, tableId },
        select: { id: true },
      });
      expect(tx.pluginInstall.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: panelInstallWhere })
      );
      expect(res.storage).toEqual({ query: { from: tableId } });
    });

    it('does not reach an install when the panel is not of the table', async () => {
      // A view id in the panel slot, or a panel of another table in the base.
      tx.pluginPanel.findFirst.mockResolvedValue(null);

      await expect(
        service.getPluginPanelPlugin(tableId, 'viwNotAPanel', pluginInstallId)
      ).rejects.toThrow('Plugin panel not found');
      await expect(
        service.updatePluginPanelPluginStorage(tableId, 'viwNotAPanel', pluginInstallId, {
          storage: { query: { from: 'tblOther' } },
        })
      ).rejects.toThrow('Plugin panel not found');
      await expect(
        service.renamePluginPanelPlugin(tableId, 'viwNotAPanel', pluginInstallId, { name: 'x' })
      ).rejects.toThrow('Plugin panel not found');
      await expect(
        service.removePluginPanelPlugin(tableId, 'viwNotAPanel', pluginInstallId)
      ).rejects.toThrow('Plugin panel not found');
      expect(tx.pluginInstall.findUnique).not.toHaveBeenCalled();
      expect(tx.pluginInstall.update).not.toHaveBeenCalled();
      expect(tx.pluginInstall.delete).not.toHaveBeenCalled();
      expect(emitAtomic).not.toHaveBeenCalled();
    });

    it('rejects an install that is not in the panel before writing it', async () => {
      // A view's or dashboard's install, or one of another panel, behind a panel of the table.
      tx.pluginInstall.findFirst.mockResolvedValue(null);

      await expect(
        service.updatePluginPanelPluginStorage(tableId, pluginPanelId, 'pinElsewhere', {
          storage: { query: { from: tableId } },
        })
      ).rejects.toThrow('Plugin install not found');
      await expect(
        service.renamePluginPanelPlugin(tableId, pluginPanelId, 'pinElsewhere', { name: 'x' })
      ).rejects.toThrow('Plugin install not found');
      await expect(
        service.removePluginPanelPlugin(tableId, pluginPanelId, 'pinElsewhere')
      ).rejects.toThrow('Plugin install not found');
      expect(tx.pluginInstall.findFirst).toHaveBeenCalledWith({
        where: { ...panelInstallWhere, id: 'pinElsewhere' },
        select: { id: true },
      });
      expect(tx.pluginInstall.update).not.toHaveBeenCalled();
      expect(tx.pluginInstall.delete).not.toHaveBeenCalled();
      expect(emitAtomic).not.toHaveBeenCalled();
    });

    it('writes storage and names only of a panel install', async () => {
      await service.updatePluginPanelPluginStorage(tableId, pluginPanelId, pluginInstallId, {
        storage: { query: { from: tableId } },
      });
      await service.renamePluginPanelPlugin(tableId, pluginPanelId, pluginInstallId, {
        name: 'Renamed',
      });

      expect(tx.pluginInstall.update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ where: panelInstallWhere })
      );
      expect(tx.pluginInstall.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ where: panelInstallWhere })
      );
    });

    it('removes only a panel install', async () => {
      tx.pluginInstall.delete.mockResolvedValue({ id: pluginInstallId, pluginId, name: 'Chart' });

      await service.removePluginPanelPlugin(tableId, pluginPanelId, pluginInstallId);

      expect(tx.pluginInstall.delete).toHaveBeenCalledWith({ where: panelInstallWhere });
    });
  });
});
