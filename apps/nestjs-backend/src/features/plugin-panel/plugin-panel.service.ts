/* eslint-disable sonarjs/no-duplicate-string */
import { Injectable } from '@nestjs/common';
import {
  generatePluginInstallId,
  generatePluginPanelId,
  getUniqName,
  HttpErrorCode,
  nullsToUndefined,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { PluginPosition } from '@teable/openapi';
import type {
  IPluginPanelRenameRo,
  IPluginPanelUpdateLayoutRo,
  IPluginPanelCreateRo,
  IPluginPanelInstallRo,
  IDashboardLayout,
  IPluginPanelUpdateStorageRo,
  IPluginPanelPluginItem,
  IDuplicatePluginPanelRo,
  IBaseJson,
  IDuplicatePluginPanelInstalledPluginRo,
} from '@teable/openapi';
import type { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { rowNotFoundAs } from '../../utils/row-not-found';
import { AuditScope } from '../audit/audit-scope';
import { replaceStringByMap } from '../base/utils';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { installablePluginWhere } from '../plugin/utils';

/* eslint-disable @typescript-eslint/naming-convention */
type IPanelImportTables = {
  plugin_panel: {
    id: string;
    table_id: string;
    name: string;
    created_by: string;
    layout: string | null;
    last_modified_by: string | null;
    last_modified_time: Date | null;
  };
  plugin_install: {
    id: string;
    created_by: string;
    base_id: string;
    plugin_id: string;
    name: string;
    position_id: string;
    position: string;
    storage: string | null;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

@Injectable()
export class PluginPanelService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly collaboratorService: CollaboratorService,
    private readonly audit: AuditScope
  ) {}

  createPluginPanel(tableId: string, createPluginPanelRo: IPluginPanelCreateRo) {
    const { name } = createPluginPanelRo;
    return this.prismaService.pluginPanel.create({
      select: {
        id: true,
        name: true,
      },
      data: {
        id: generatePluginPanelId(),
        name,
        tableId,
        createdBy: this.cls.get('user.id'),
      },
    });
  }

  getPluginPanels(tableId: string) {
    return this.prismaService.pluginPanel.findMany({
      where: {
        tableId,
      },
      select: {
        id: true,
        name: true,
      },
    });
  }

  async getPluginPanel(tableId: string, pluginPanelId: string) {
    const panel = await this.prismaService.pluginPanel.findUnique({
      where: {
        id: pluginPanelId,
        tableId,
      },
      select: {
        id: true,
        name: true,
        layout: true,
      },
    });

    if (!panel) {
      throw new CustomHttpException('Plugin panel not found', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.pluginPanel.notFound',
        },
      });
    }

    const plugins = await this.prismaService.pluginInstall.findMany({
      where: {
        position: PluginPosition.Panel,
        positionId: pluginPanelId,
      },
      select: {
        id: true,
        name: true,
        pluginId: true,
        positionId: true,
        plugin: {
          select: {
            url: true,
          },
        },
      },
    });

    return {
      ...panel,
      layout: panel.layout ? JSON.parse(panel.layout) : undefined,
      pluginMap: plugins.reduce(
        (acc, plugin) => {
          acc[plugin.id] = nullsToUndefined({
            id: plugin.pluginId,
            name: plugin.name,
            positionId: plugin.positionId,
            url: plugin.plugin.url,
            pluginInstallId: plugin.id,
          });
          return acc;
        },
        {} as Record<string, IPluginPanelPluginItem>
      ),
    };
  }

  private pluginPanelNotFound() {
    return new CustomHttpException('Plugin panel not found', HttpErrorCode.NOT_FOUND, {
      localization: {
        i18nKey: 'httpErrors.pluginPanel.notFound',
      },
    });
  }

  renamePluginPanel(
    tableId: string,
    pluginPanelId: string,
    renamePluginPanelRo: IPluginPanelRenameRo
  ) {
    const { name } = renamePluginPanelRo;
    return this.prismaService.pluginPanel
      .update({
        where: { id: pluginPanelId, tableId },
        data: { name, lastModifiedBy: this.cls.get('user.id') },
        select: {
          id: true,
          name: true,
        },
      })
      .catch(rowNotFoundAs(() => this.pluginPanelNotFound()));
  }

  deletePluginPanel(tableId: string, pluginPanelId: string) {
    return this.prismaService.pluginPanel
      .delete({
        where: { id: pluginPanelId, tableId },
      })
      .catch(rowNotFoundAs(() => this.pluginPanelNotFound()));
  }

  async updatePluginPanelLayout(
    tableId: string,
    pluginPanelId: string,
    updatePluginPanelLayoutRo: IPluginPanelUpdateLayoutRo
  ) {
    const { layout } = updatePluginPanelLayoutRo;
    const res = await this.prismaService.pluginPanel
      .update({
        where: { id: pluginPanelId, tableId },
        data: { layout: JSON.stringify(layout), lastModifiedBy: this.cls.get('user.id') },
        select: {
          id: true,
          layout: true,
        },
      })
      .catch(rowNotFoundAs(() => this.pluginPanelNotFound()));
    return {
      id: res.id,
      layout: res.layout ? JSON.parse(res.layout) : undefined,
    };
  }

  private async getBaseId(tableId: string) {
    const base = await this.prismaService.tableMeta.findUnique({
      where: {
        id: tableId,
      },
      select: {
        baseId: true,
      },
    });
    if (!base) {
      throw new CustomHttpException('Table not found', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.table.notFound',
        },
      });
    }
    return base.baseId;
  }

  /**
   * The plugin routes of a panel take the panel id and the install id from the path, and the
   * route checks permissions on the table only. An install of a view plugin carries its view id
   * where a panel plugin carries the panel id, so without the position and the table, those
   * routes reach a view plugin's install, or a panel of another table in the base.
   */
  private async getPanelPluginInstallWhere(
    tableId: string,
    pluginPanelId: string,
    pluginInstallId: string
  ) {
    const baseId = await this.getBaseId(tableId);
    const pluginPanel = await this.prismaService.txClient().pluginPanel.findFirst({
      where: { id: pluginPanelId, tableId },
      select: { id: true },
    });
    if (!pluginPanel) {
      throw new CustomHttpException('Plugin panel not found', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.pluginPanel.notFound',
        },
      });
    }
    return {
      baseId,
      where: {
        id: pluginInstallId,
        baseId,
        position: PluginPosition.Panel,
        positionId: pluginPanelId,
      },
    };
  }

  private pluginInstallNotFound() {
    return new CustomHttpException('Plugin install not found', HttpErrorCode.VALIDATION_ERROR, {
      localization: {
        i18nKey: 'httpErrors.pluginInstall.notFound',
      },
    });
  }

  /**
   * The where of a panel's plugin, once that plugin is known to exist. Renaming, updating the
   * storage of or removing an install that is not in the panel is then a 400, not a Prisma
   * "record not found" surfacing as a 500.
   */
  private async getExistingPanelPluginInstallWhere(
    tableId: string,
    pluginPanelId: string,
    pluginInstallId: string
  ) {
    const found = await this.getPanelPluginInstallWhere(tableId, pluginPanelId, pluginInstallId);
    const pluginInstall = await this.prismaService.txClient().pluginInstall.findFirst({
      where: found.where,
      select: { id: true },
    });
    if (!pluginInstall) {
      throw this.pluginInstallNotFound();
    }
    return found;
  }

  async installPluginPanel(
    tableId: string,
    pluginPanelId: string,
    installPluginPanelRo: IPluginPanelInstallRo
  ) {
    const { pluginId, name } = installPluginPanelRo;
    const currentUser = this.cls.get('user.id');
    const baseId = await this.getBaseId(tableId);
    const installed = await this.prismaService.$tx(async (prisma) => {
      const plugin = await prisma.plugin.findFirst({
        where: {
          id: pluginId,
          ...installablePluginWhere(currentUser),
        },
      });
      if (!plugin) {
        throw new CustomHttpException('Plugin not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.plugin.notFound',
          },
        });
      }
      const pluginInstall = await prisma.pluginInstall.create({
        data: {
          id: generatePluginInstallId(),
          pluginId,
          baseId,
          name: name ?? plugin.name,
          position: PluginPosition.Panel,
          positionId: pluginPanelId,
          createdBy: currentUser,
        },
        select: {
          id: true,
          name: true,
          pluginId: true,
          plugin: {
            select: {
              pluginUser: true,
            },
          },
        },
      });
      if (pluginInstall.plugin.pluginUser) {
        // invite pluginUser to base, never above the installer's own role
        await this.collaboratorService.addPluginUserToBase(baseId, pluginInstall.plugin.pluginUser);
      }
      const pluginPanel = await prisma.pluginPanel.findUnique({
        where: {
          id: pluginPanelId,
          tableId,
        },
        select: {
          layout: true,
        },
      });
      if (!pluginPanel) {
        throw new CustomHttpException('Plugin panel not found', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.pluginPanel.notFound',
          },
        });
      }
      const layout = pluginPanel.layout ? (JSON.parse(pluginPanel.layout) as IDashboardLayout) : [];
      layout.push({
        pluginInstallId: pluginInstall.id,
        x: 0,
        y: Number.MAX_SAFE_INTEGER, // puts it at the bottom
        w: 1,
        h: 3,
      });
      await prisma.pluginPanel.update({
        where: { id: pluginPanelId, tableId },
        data: { layout: JSON.stringify(layout) },
      });
      return {
        pluginId: pluginInstall.pluginId,
        name: pluginInstall.name,
        pluginInstallId: pluginInstall.id,
      };
    });
    await this.audit.emitAtomic({
      action: 'plugin.install',
      resourceId: installed.pluginInstallId,
      params: {
        pluginId,
        name: installed.name,
        location: PluginPosition.Panel,
        baseId,
        tableId,
        pluginPanelId,
      },
    });
    return installed;
  }

  async removePluginPanelPlugin(tableId: string, pluginPanelId: string, pluginInstallId: string) {
    const { baseId, where } = await this.getExistingPanelPluginInstallWhere(
      tableId,
      pluginPanelId,
      pluginInstallId
    );
    const removed = await this.prismaService.$tx(async (prisma) => {
      const pluginInstall = await prisma.pluginInstall.delete({ where });

      const pluginPanel = await prisma.pluginPanel.findUnique({
        where: { id: pluginPanelId, tableId },
        select: {
          layout: true,
        },
      });
      if (!pluginPanel) {
        throw new CustomHttpException('Plugin panel not found', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.pluginPanel.notFound',
          },
        });
      }
      const layout = pluginPanel.layout ? (JSON.parse(pluginPanel.layout) as IDashboardLayout) : [];
      const index = layout.findIndex((item) => item.pluginInstallId === pluginInstallId);
      if (index !== -1) {
        layout.splice(index, 1);
        await prisma.pluginPanel.update({
          where: {
            id: pluginPanelId,
          },
          data: {
            layout: JSON.stringify(layout),
          },
        });
      }
      return pluginInstall;
    });
    await this.audit.emitAtomic({
      action: 'plugin.uninstall',
      resourceId: pluginInstallId,
      params: {
        pluginId: removed.pluginId,
        name: removed.name,
        location: PluginPosition.Panel,
        baseId,
        tableId,
        pluginPanelId,
      },
    });
  }

  async renamePluginPanelPlugin(
    tableId: string,
    pluginPanelId: string,
    pluginInstallId: string,
    renamePluginPanelPluginRo: IPluginPanelRenameRo
  ) {
    const { name } = renamePluginPanelPluginRo;
    const { where } = await this.getExistingPanelPluginInstallWhere(
      tableId,
      pluginPanelId,
      pluginInstallId
    );
    await this.prismaService.pluginInstall.update({
      where,
      data: { name, lastModifiedBy: this.cls.get('user.id') },
    });
    return {
      id: pluginInstallId,
      name,
    };
  }

  async updatePluginPanelPluginStorage(
    tableId: string,
    pluginPanelId: string,
    pluginInstallId: string,
    updatePluginPanelPluginStorageRo: IPluginPanelUpdateStorageRo
  ) {
    const { storage } = updatePluginPanelPluginStorageRo;
    const { where } = await this.getExistingPanelPluginInstallWhere(
      tableId,
      pluginPanelId,
      pluginInstallId
    );
    const res = await this.prismaService.pluginInstall.update({
      where,
      data: {
        storage: storage ? JSON.stringify(storage) : null,
        lastModifiedBy: this.cls.get('user.id'),
      },
      select: {
        id: true,
        storage: true,
      },
    });
    return {
      pluginInstallId: res.id,
      tableId,
      pluginPanelId,
      storage: res.storage ? JSON.parse(res.storage) : undefined,
    };
  }

  async getPluginPanelPlugin(tableId: string, pluginPanelId: string, pluginInstallId: string) {
    const { baseId, where } = await this.getPanelPluginInstallWhere(
      tableId,
      pluginPanelId,
      pluginInstallId
    );
    const pluginInstall = await this.prismaService.pluginInstall.findUnique({
      where,
      select: {
        id: true,
        name: true,
        pluginId: true,
        storage: true,
      },
    });
    if (!pluginInstall) {
      throw this.pluginInstallNotFound();
    }
    return {
      baseId,
      name: pluginInstall.name,
      tableId,
      pluginId: pluginInstall.pluginId,
      pluginInstallId: pluginInstall.id,
      storage: pluginInstall.storage ? JSON.parse(pluginInstall.storage) : undefined,
    };
  }

  async duplicatePluginPanel(
    tableId: string,
    pluginPanelId: string,
    duplicatePluginPanelRo: IDuplicatePluginPanelRo
  ) {
    const { name } = duplicatePluginPanelRo;
    const pluginPanel = (await this.prismaService
      .txClient()
      .pluginPanel.findFirstOrThrow({
        where: {
          tableId,
          id: pluginPanelId,
        },
        select: {
          id: true,
          name: true,
          layout: true,
          tableId: true,
        },
      })
      .catch(
        rowNotFoundAs(() => this.pluginPanelNotFound())
      )) as IBaseJson['plugins'][PluginPosition.Panel][number];

    const installedPlugins = await this.prismaService.txClient().pluginInstall.findMany({
      where: {
        positionId: pluginPanelId,
        position: PluginPosition.Panel,
      },
      select: {
        id: true,
        name: true,
        pluginId: true,
        storage: true,
        position: true,
        positionId: true,
      },
    });

    pluginPanel.pluginInstall = installedPlugins.map((plugin) => ({
      ...plugin,
      position: PluginPosition.Panel,
      storage: plugin.storage ? JSON.parse(plugin.storage) : {},
    }));

    pluginPanel.layout = pluginPanel.layout ? JSON.parse(pluginPanel.layout) : undefined;

    const pluginPanelNames = await this.prismaService.txClient().pluginPanel.findMany({
      where: {
        tableId,
      },
      select: {
        name: true,
      },
    });

    const newName = getUniqName(
      name ?? pluginPanel.name,
      pluginPanelNames.map((item) => item.name)
    );

    pluginPanel.name = newName;

    const baseId = await this.getBaseId(tableId);

    return this.prismaService.$tx(async () => {
      const { panelMap } = await this.importPanels(
        baseId,
        [pluginPanel],
        { [tableId]: tableId },
        {}
      );

      const newDashboardId = panelMap[pluginPanelId];

      return {
        id: newDashboardId,
        name: newName,
      };
    });
  }

  async importPanels(
    baseId: string,
    panelPlugins: IBaseJson['plugins'][PluginPosition.Panel],
    tableMap: Record<string, string>,
    fieldMap: Record<string, string>
  ) {
    const panelMap: Record<string, string> = {};
    const pluginInstallMap: Record<string, string> = {};
    const userId = this.cls.get('user.id');
    const prisma = this.prismaService.txClient();
    // Panels whose table is outside the imported scope have no table mapping
    const plugins = panelPlugins.filter(({ tableId }) => tableMap[tableId]);
    const pluginInstalls = plugins.flatMap(({ pluginInstall }) => pluginInstall);

    for (const plugin of plugins) {
      const { id, name, tableId } = plugin;
      const newPluginPanelId = generatePluginPanelId();
      await prisma.pluginPanel.create({
        data: {
          id: newPluginPanelId,
          tableId: tableMap[tableId],
          name,
          createdBy: userId,
        },
      });
      panelMap[id] = newPluginPanelId;
    }

    for (const pluginInstall of pluginInstalls) {
      const { id, pluginId, positionId, position, name, storage } = pluginInstall;
      const newPluginInstallId = generatePluginInstallId();
      const newStorage = replaceStringByMap(storage, { tableMap, fieldMap });
      await prisma.pluginInstall.create({
        data: {
          id: newPluginInstallId,
          createdBy: userId,
          baseId,
          pluginId,
          name,
          positionId: panelMap[positionId],
          position,
          storage: newStorage,
        },
      });
      pluginInstallMap[id] = newPluginInstallId;
    }

    // replace pluginId in layout with new pluginInstallId
    for (const plugin of plugins) {
      const { id, layout } = plugin;
      const newLayout = replaceStringByMap(layout, { pluginInstallMap });
      await prisma.pluginPanel.update({
        where: { id: panelMap[id] },
        data: {
          layout: newLayout,
        },
      });
    }

    return {
      panelMap,
    };
  }

  /** importPanels on the import's own connection, which writes outside the Prisma client. */
  async importPanelsV2(
    db: Kysely<unknown>,
    baseId: string,
    panelPlugins: IBaseJson['plugins'][PluginPosition.Panel],
    tableMap: Record<string, string>,
    fieldMap: Record<string, string>
  ) {
    const panelMap: Record<string, string> = {};
    const pluginInstallMap: Record<string, string> = {};
    const userId = this.cls.get('user.id');
    const panelDb = db.withTables<IPanelImportTables>();
    // Panels whose table is outside the imported scope have no table mapping
    const plugins = panelPlugins.filter(({ tableId }) => tableMap[tableId]);
    const pluginInstalls = plugins.flatMap(({ pluginInstall }) => pluginInstall);

    for (const plugin of plugins) {
      const { id, name, tableId } = plugin;
      const newPluginPanelId = generatePluginPanelId();
      await panelDb
        .insertInto('plugin_panel')
        .values({ id: newPluginPanelId, table_id: tableMap[tableId], name, created_by: userId })
        .execute();
      panelMap[id] = newPluginPanelId;
    }

    for (const pluginInstall of pluginInstalls) {
      const { id, pluginId, positionId, position, name, storage } = pluginInstall;
      const newPluginInstallId = generatePluginInstallId();
      const newStorage = replaceStringByMap(storage, { tableMap, fieldMap });
      await panelDb
        .insertInto('plugin_install')
        .values({
          id: newPluginInstallId,
          created_by: userId,
          base_id: baseId,
          plugin_id: pluginId,
          name,
          position_id: panelMap[positionId],
          position,
          storage: newStorage ?? null,
        })
        .execute();
      pluginInstallMap[id] = newPluginInstallId;
    }

    for (const plugin of plugins) {
      const { id, layout } = plugin;
      const newLayout = replaceStringByMap(layout, { pluginInstallMap });
      await panelDb
        .updateTable('plugin_panel')
        .set((eb) => ({
          layout: newLayout ?? null,
          last_modified_by: userId,
          last_modified_time: eb.fn<Date>('now'),
        }))
        .where('id', '=', panelMap[id])
        .execute();
    }

    return { panelMap };
  }

  async duplicatePluginPanelPlugin(
    tableId: string,
    pluginPanelId: string,
    pluginInstallId: string,
    duplicatePluginPanelInstalledPluginRo: IDuplicatePluginPanelInstalledPluginRo
  ) {
    const baseId = await this.getBaseId(tableId);

    return this.prismaService.$tx(async () => {
      const { name } = duplicatePluginPanelInstalledPluginRo;
      const installedPlugins = await this.prismaService.txClient().pluginInstall.findFirst({
        where: {
          baseId,
          id: pluginInstallId,
          positionId: pluginPanelId,
          position: PluginPosition.Panel,
        },
      });
      if (!installedPlugins) {
        throw new CustomHttpException('Plugin install not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.plugin.notFound',
          },
        });
      }
      const names = await this.prismaService.txClient().pluginInstall.findMany({
        where: {
          baseId,
          positionId: pluginPanelId,
          position: PluginPosition.Panel,
        },
        select: {
          name: true,
        },
      });

      const newName = getUniqName(
        name ?? installedPlugins.name,
        names.map((item) => item.name)
      );

      const newPluginInstallId = generatePluginInstallId();

      await this.prismaService.txClient().pluginInstall.create({
        data: {
          ...installedPlugins,
          id: newPluginInstallId,
          name: newName,
        },
      });

      const pluginPanel = await this.prismaService
        .txClient()
        .pluginPanel.findFirstOrThrow({
          where: {
            tableId,
            id: pluginPanelId,
          },
          select: {
            layout: true,
          },
        })
        .catch(rowNotFoundAs(() => this.pluginPanelNotFound()));

      const layout = pluginPanel.layout ? (JSON.parse(pluginPanel.layout) as IDashboardLayout) : [];

      const sourceLayout = layout.find((item) => item.pluginInstallId === pluginInstallId);
      layout.push({
        pluginInstallId: newPluginInstallId,
        x: (layout.length * 2) % 12,
        y: Number.MAX_SAFE_INTEGER, // puts it at the bottom
        w: sourceLayout?.w || 2,
        h: sourceLayout?.h || 2,
      });

      await this.prismaService.txClient().pluginPanel.update({
        where: {
          id: pluginPanelId,
        },
        data: {
          layout: JSON.stringify(layout),
        },
      });

      return {
        id: newPluginInstallId,
        name: newName,
      };
    });
  }
}
