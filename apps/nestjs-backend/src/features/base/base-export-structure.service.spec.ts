import { ViewType } from '@teable/core';
import type { PrismaService, View } from '@teable/db-main-prisma';
import { PluginPosition } from '@teable/openapi';
import { describe, expect, it, vi } from 'vitest';
import { BaseExportStructureService } from './base-export-structure.service';

describe('BaseExportStructureService', () => {
  // A saved share or an installed template copies this structure into someone else's base.
  it('leaves the share password of a plugin view out of what a copy is made from', async () => {
    const findMany = (rows: unknown[] = []) => ({ findMany: vi.fn().mockResolvedValue(rows) });
    const prismaService = {
      txClient: () => ({
        dashboard: findMany(),
        pluginPanel: findMany(),
        tableMeta: findMany(),
        pluginInstall: findMany([
          { id: 'pin1', pluginId: 'plg1', positionId: 'viw1', name: 'Sheet', storage: null },
        ]),
      }),
    } as unknown as PrismaService;
    const view = {
      id: 'viw1',
      name: 'Sheet',
      type: ViewType.Plugin,
      tableId: 'tbl1',
      shareMeta: JSON.stringify({ includeRecords: true, password: 'plugin-view-pass' }),
    } as View;

    const plugins = await new BaseExportStructureService(prismaService).generatePluginConfig(
      'bse1',
      undefined,
      [view]
    );

    expect(plugins[PluginPosition.View]).toMatchObject([
      { id: 'viw1', shareMeta: { includeRecords: true } },
    ]);
    expect(JSON.stringify(plugins)).not.toContain('plugin-view-pass');
  });
});
