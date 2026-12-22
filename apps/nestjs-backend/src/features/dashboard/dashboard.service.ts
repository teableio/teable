/* eslint-disable sonarjs/no-duplicate-string */
import { Injectable } from '@nestjs/common';
import {
  generateDashboardId,
  generatePluginInstallId,
  getUniqName,
  HttpErrorCode,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { BaseNodeResourceType, PluginPosition, TrashType } from '@teable/openapi';
import type {
  IBaseJson,
  ICreateDashboardRo,
  IDashboardInstallPluginRo,
  IDuplicateDashboardInstalledPluginRo,
  IDuplicateDashboardRo,
  IGetDashboardInstallPluginVo,
  IGetDashboardListVo,
  IGetDashboardVo,
  IUpdateLayoutDashboardRo,
  IDashboardLayout,
  IDashboardPluginItem,
} from '@teable/openapi';
import type { Kysely } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { AuditScope } from '../audit/audit-scope';
import { PermissionService } from '../auth/permission.service';
import { replaceStringByMap } from '../base/utils';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { PinService } from '../pin/pin.service';
import { installablePluginWhere } from '../plugin/utils';
import { TrashEntryService } from '../trash/entry/trash-entry.service';

/* eslint-disable @typescript-eslint/naming-convention */
type IDashboardImportTables = {
  dashboard: {
    id: string;
    base_id: string;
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
export class DashboardService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly collaboratorService: CollaboratorService,
    private readonly audit: AuditScope,
    private readonly permissionService: PermissionService,
    private readonly pinService: PinService,
    private readonly trashEntryService: TrashEntryService
  ) {}

  /**
   * Dashboard routes are authorized against the base id, so a node-scoped base
   * share passes the guard for every dashboard of the base. The node restriction
   * is applied here: null means the request is not a node-scoped share.
   */
  private getShareVisibleDashboardIds(baseId: string) {
    return this.permissionService.getBaseShareVisibleResourceIds(
      baseId,
      BaseNodeResourceType.Dashboard
    );
  }

  private async assertDashboardVisibleInShare(baseId: string, dashboardId: string) {
    const visibleIds = await this.getShareVisibleDashboardIds(baseId);
    if (visibleIds && !visibleIds.has(dashboardId)) {
      throw new CustomHttpException(
        `Dashboard ${dashboardId} is not accessible via share`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.permission.notAllowedOperation',
          },
        }
      );
    }
  }

  async getDashboard(baseId: string): Promise<IGetDashboardListVo> {
    const visibleIds = await this.getShareVisibleDashboardIds(baseId);
    return this.prismaService.dashboard.findMany({
      where: {
        deletedTime: null,
        baseId,
        ...(visibleIds ? { id: { in: [...visibleIds] } } : {}),
      },
      select: {
        id: true,
        name: true,
      },
      orderBy: {
        createdTime: 'asc',
      },
    });
  }

  async getDashboardById(baseId: string, id: string): Promise<IGetDashboardVo> {
    await this.assertDashboardVisibleInShare(baseId, id);
    const dashboard = await this.prismaService.dashboard
      .findFirstOrThrow({
        where: {
          deletedTime: null,
          id,
          baseId,
        },
        select: {
          id: true,
          name: true,
          layout: true,
        },
      })
      .catch(() => {
        throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.dashboard.notFound',
          },
        });
      });

    const plugins = await this.prismaService.pluginInstall.findMany({
      where: {
        positionId: dashboard.id,
        position: PluginPosition.Dashboard,
      },
      select: {
        id: true,
        name: true,
        pluginId: true,
        plugin: {
          select: {
            url: true,
          },
        },
      },
    });

    return {
      ...dashboard,
      layout: dashboard.layout ? JSON.parse(dashboard.layout) : undefined,
      pluginMap: plugins.reduce(
        (acc, plugin) => {
          acc[plugin.id] = {
            id: plugin.pluginId,
            pluginInstallId: plugin.id,
            name: plugin.name,
            url: plugin.plugin.url ?? undefined,
          };
          return acc;
        },
        {} as Record<string, IDashboardPluginItem>
      ),
    };
  }

  async createDashboard(baseId: string, dashboard: ICreateDashboardRo) {
    const userId = this.cls.get('user.id');
    return this.prismaService.txClient().dashboard.create({
      data: {
        id: generateDashboardId(),
        baseId,
        name: dashboard.name,
        createdBy: userId,
      },
      select: {
        id: true,
        name: true,
      },
    });
  }

  async renameDashboard(baseId: string, id: string, name: string) {
    return this.prismaService
      .txClient()
      .dashboard.update({
        where: {
          deletedTime: null,
          baseId,
          id,
        },
        data: {
          name,
        },
        select: {
          id: true,
          name: true,
        },
      })
      .catch(() => {
        throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.dashboard.notFound',
          },
        });
      });
  }

  async updateLayout(baseId: string, id: string, layout: IUpdateLayoutDashboardRo['layout']) {
    const ro = await this.prismaService.dashboard
      .update({
        where: {
          deletedTime: null,
          baseId,
          id,
        },
        data: {
          layout: JSON.stringify(layout),
        },
        select: {
          id: true,
          name: true,
          layout: true,
        },
      })
      .catch(() => {
        throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.dashboard.notFound',
          },
        });
      });
    return {
      ...ro,
      layout: ro.layout ? JSON.parse(ro.layout) : undefined,
    };
  }

  /**
   * Moves the dashboard to the trash; `permanent` deletes it for good, from the trash too, with
   * its widgets and trash entry.
   */
  async deleteDashboard(baseId: string, id: string, permanent?: boolean) {
    const count = permanent
      ? await this.permanentDeleteDashboards({ baseId, ids: [id] })
      : await this.trashDashboard(baseId, id);
    if (count === 0) {
      throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.dashboard.notFound',
        },
      });
    }
  }

  /** Moves the dashboard to the trash with its trash entry; returns how many it moved. */
  private async trashDashboard(baseId: string, id: string) {
    const userId = this.cls.get('user.id');
    return this.prismaService.$tx(async (prisma) => {
      const deletedTime = new Date();
      const { count } = await prisma.dashboard.updateMany({
        where: { baseId, id, deletedTime: null },
        data: { deletedTime, lastModifiedBy: userId },
      });
      if (count) {
        await this.trashEntryService.write({
          resourceType: TrashType.Dashboard,
          resourceId: id,
          parentId: baseId,
          deletedTime,
          deletedBy: userId,
        });
      }
      return count;
    });
  }

  /**
   * Deletes dashboards for good, with their widgets and trash entries: those name a dashboard by id
   * without a foreign key, so nothing reaches them once it is gone. Given a base, only what is
   * still in it goes, so a dashboard moved to another base meanwhile stays there; given a base
   * alone, all of its dashboards go, trashed ones included. Returns how many dashboards it deleted.
   */
  async permanentDeleteDashboards(
    scope: { baseId: string; ids?: string[] } | { baseId?: never; ids: string[] }
  ): Promise<number> {
    const { baseId } = scope;
    return this.prismaService.$tx(async (prisma) => {
      const ids =
        scope.ids ??
        (await prisma.dashboard.findMany({ where: { baseId }, select: { id: true } })).map(
          ({ id }) => id
        );
      if (!ids.length) return 0;
      // The dashboards first: a widget being added to one then either lands before the widgets go,
      // or fails on its deleted dashboard and is rolled back.
      const { count } = await prisma.dashboard.deleteMany({ where: { id: { in: ids }, baseId } });
      await prisma.pluginInstall.deleteMany({
        where: { position: PluginPosition.Dashboard, positionId: { in: ids }, baseId },
      });
      // Only the dashboards deleted here: one moved to another base meanwhile keeps its pins.
      const kept =
        count === ids.length
          ? new Set<string>()
          : new Set(
              (
                await prisma.dashboard.findMany({
                  where: { id: { in: ids } },
                  select: { id: true },
                })
              ).map(({ id }) => id)
            );
      await this.pinService.deleteForResources(ids.filter((id) => !kept.has(id)));
      await this.trashEntryService.deleteResourceEntries({
        resourceType: TrashType.Dashboard,
        resourceIds: ids,
        parentId: baseId,
      });
      return count;
    });
  }

  async restoreDashboard(id: string) {
    await this.prismaService.txClient().dashboard.update({
      where: { id },
      data: { deletedTime: null },
    });
  }

  /**
   * Re-home a dashboard and its plugin installs in another project. Plugin
   * storage keeps whatever table ids it references; a chart pointing at a table
   * that stayed behind fails at read time with the plugin token of the new
   * project, which is the documented cold-handling of cross-project references.
   */
  async moveDashboardToBase(sourceBaseId: string, targetBaseId: string, id: string) {
    const prisma = this.prismaService.txClient();
    const updated = await prisma.dashboard.updateMany({
      where: { id, baseId: sourceBaseId, deletedTime: null },
      data: { baseId: targetBaseId, lastModifiedBy: this.cls.get('user.id') },
    });
    if (updated.count === 0) {
      throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.dashboard.notFound',
        },
      });
    }
    await prisma.pluginInstall.updateMany({
      where: { positionId: id, baseId: sourceBaseId },
      data: { baseId: targetBaseId },
    });
  }

  private async validatePluginPublished(_baseId: string, pluginId: string) {
    return this.prismaService.plugin
      .findFirstOrThrow({
        where: {
          id: pluginId,
          ...installablePluginWhere(this.cls.get('user.id')),
        },
      })
      .catch(() => {
        throw new CustomHttpException('Plugin not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.plugin.notFound',
          },
        });
      });
  }

  async installPlugin(baseId: string, id: string, ro: IDashboardInstallPluginRo) {
    const userId = this.cls.get('user.id');
    await this.validatePluginPublished(baseId, ro.pluginId);

    const installed = await this.prismaService.$tx(async () => {
      const newInstallPlugin = await this.prismaService.txClient().pluginInstall.create({
        data: {
          id: generatePluginInstallId(),
          baseId,
          positionId: id,
          position: PluginPosition.Dashboard,
          name: ro.name,
          pluginId: ro.pluginId,
          createdBy: userId,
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
      if (newInstallPlugin.plugin.pluginUser) {
        // invite pluginUser to base, never above the installer's own role
        await this.collaboratorService.addPluginUserToBase(
          baseId,
          newInstallPlugin.plugin.pluginUser
        );
      }

      const dashboard = await this.prismaService.txClient().dashboard.findFirstOrThrow({
        where: {
          deletedTime: null,
          id,
          baseId,
        },
        select: {
          layout: true,
        },
      });
      const layout = dashboard.layout ? (JSON.parse(dashboard.layout) as IDashboardLayout) : [];
      layout.push({
        pluginInstallId: newInstallPlugin.id,
        x: (layout.length * 2) % 12,
        y: Number.MAX_SAFE_INTEGER, // puts it at the bottom
        w: 2,
        h: 2,
      });
      await this.prismaService.txClient().dashboard.update({
        where: {
          deletedTime: null,
          id,
        },
        data: {
          layout: JSON.stringify(layout),
        },
      });
      return {
        id,
        pluginId: newInstallPlugin.pluginId,
        pluginInstallId: newInstallPlugin.id,
        name: ro.name,
      };
    });
    await this.audit.emitAtomic({
      action: 'plugin.install',
      resourceId: installed.pluginInstallId,
      params: {
        pluginId: installed.pluginId,
        name: installed.name,
        location: PluginPosition.Dashboard,
        baseId,
        dashboardId: id,
      },
    });
    return installed;
  }

  private async validateDashboard(baseId: string, dashboardId: string) {
    await this.assertDashboardVisibleInShare(baseId, dashboardId);
    await this.prismaService
      .txClient()
      .dashboard.findFirstOrThrow({
        where: {
          deletedTime: null,
          baseId,
          id: dashboardId,
        },
      })
      .catch(() => {
        throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.dashboard.notFound',
          },
        });
      });
  }

  async removePlugin(baseId: string, dashboardId: string, pluginInstallId: string) {
    const removed = await this.prismaService.$tx(async () => {
      // The dashboard before its widget, the order a permanent delete and a move lock them in:
      // the other way round, removing a widget deadlocks with either.
      await this.prismaService.txClient()
        .$queryRaw`SELECT id FROM dashboard WHERE id = ${dashboardId} AND base_id = ${baseId} FOR UPDATE`;
      const pluginInstall = await this.prismaService
        .txClient()
        .pluginInstall.delete({
          where: {
            id: pluginInstallId,
            baseId,
            positionId: dashboardId,
            position: PluginPosition.Dashboard,
            plugin: installablePluginWhere(this.cls.get('user.id')),
          },
        })
        .catch(() => {
          throw new CustomHttpException('Plugin not found', HttpErrorCode.NOT_FOUND, {
            localization: {
              i18nKey: 'httpErrors.plugin.notFound',
            },
          });
        });
      const dashboard = await this.prismaService.txClient().dashboard.findFirstOrThrow({
        where: {
          deletedTime: null,
          id: dashboardId,
          baseId,
        },
        select: {
          layout: true,
        },
      });
      const layout = dashboard.layout ? (JSON.parse(dashboard.layout) as IDashboardLayout) : [];
      const index = layout.findIndex((item) => item.pluginInstallId === pluginInstallId);
      if (index !== -1) {
        layout.splice(index, 1);
        await this.prismaService.txClient().dashboard.update({
          where: {
            deletedTime: null,
            id: dashboardId,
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
        location: PluginPosition.Dashboard,
        baseId,
        dashboardId,
      },
    });
  }

  private async validateAndGetPluginInstall(
    baseId: string,
    dashboardId: string,
    pluginInstallId: string
  ) {
    await this.validateDashboard(baseId, dashboardId);
    return this.prismaService
      .txClient()
      .pluginInstall.findFirstOrThrow({
        where: {
          id: pluginInstallId,
          baseId,
          positionId: dashboardId,
          position: PluginPosition.Dashboard,
          plugin: installablePluginWhere(this.cls.get('user.id')),
        },
      })
      .catch(() => {
        throw new CustomHttpException('Plugin not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.plugin.notFound',
          },
        });
      });
  }

  async renamePlugin(baseId: string, dashboardId: string, pluginInstallId: string, name: string) {
    return this.prismaService.$tx(async () => {
      await this.validateDashboard(baseId, dashboardId);
      const plugin = await this.validateAndGetPluginInstall(baseId, dashboardId, pluginInstallId);
      await this.prismaService.txClient().pluginInstall.update({
        where: { id: pluginInstallId },
        data: {
          name,
        },
      });
      return {
        id: plugin.pluginId,
        pluginInstallId,
        name,
      };
    });
  }

  async updatePluginStorage(
    baseId: string,
    dashboardId: string,
    pluginInstallId: string,
    storage?: Record<string, unknown>
  ) {
    return this.prismaService.$tx(async () => {
      await this.validateDashboard(baseId, dashboardId);
      await this.validateAndGetPluginInstall(baseId, dashboardId, pluginInstallId);
      const res = await this.prismaService.txClient().pluginInstall.update({
        where: { id: pluginInstallId },
        data: {
          storage: storage ? JSON.stringify(storage) : null,
        },
      });
      return {
        baseId,
        dashboardId,
        pluginInstallId: res.id,
        storage: res.storage ? JSON.parse(res.storage) : undefined,
      };
    });
  }

  async getPluginInstall(
    baseId: string,
    dashboardId: string,
    pluginInstallId: string
  ): Promise<IGetDashboardInstallPluginVo> {
    await this.validateDashboard(baseId, dashboardId);
    const plugin = await this.validateAndGetPluginInstall(baseId, dashboardId, pluginInstallId);
    return {
      name: plugin.name,
      baseId: plugin.baseId,
      pluginId: plugin.pluginId,
      pluginInstallId: plugin.id,
      storage: plugin.storage ? JSON.parse(plugin.storage) : undefined,
    };
  }

  async duplicateDashboard(
    baseId: string,
    dashboardId: string,
    duplicateDashboardRo: IDuplicateDashboardRo
  ) {
    const { name } = duplicateDashboardRo;
    return this.prismaService.$tx(async () => {
      // Held until the copy is written: a permanent delete of the source waits for the copy, or,
      // done first, leaves no dashboard to copy rather than one without its widgets.
      await this.prismaService.txClient()
        .$queryRaw`SELECT id FROM dashboard WHERE id = ${dashboardId} AND base_id = ${baseId} FOR SHARE`;
      const dashboard = (await this.prismaService.txClient().dashboard.findFirst({
        where: {
          deletedTime: null,
          baseId,
          id: dashboardId,
        },
        select: {
          id: true,
          name: true,
          layout: true,
        },
      })) as IBaseJson['plugins'][PluginPosition.Dashboard][number] | null;
      if (!dashboard) {
        throw new CustomHttpException('Dashboard not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.dashboard.notFound',
          },
        });
      }

      const installedPlugins = await this.prismaService.txClient().pluginInstall.findMany({
        where: {
          baseId,
          positionId: dashboardId,
          position: PluginPosition.Dashboard,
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

      dashboard.pluginInstall = installedPlugins.map((plugin) => ({
        ...plugin,
        position: PluginPosition.Dashboard,
        storage: plugin.storage ? JSON.parse(plugin.storage) : {},
      }));

      dashboard.layout = dashboard.layout ? JSON.parse(dashboard.layout) : undefined;

      const dashboardList = await this.prismaService.txClient().dashboard.findMany({
        where: {
          deletedTime: null,
          baseId,
        },
        select: {
          name: true,
        },
      });

      const newName = getUniqName(
        name ?? dashboard.name,
        dashboardList.map((item) => item.name)
      );

      dashboard.name = newName;

      const { dashboardIdMap } = await this.importDashboards(baseId, [dashboard], {}, {});

      const newDashboardId = dashboardIdMap[dashboardId];

      return {
        id: newDashboardId,
        name: newName,
      };
    });
  }

  async importDashboards(
    baseId: string,
    plugins: IBaseJson['plugins'][PluginPosition.Dashboard],
    tableMap: Record<string, string>,
    fieldMap: Record<string, string>
  ) {
    const dashboardMap: Record<string, string> = {};
    const pluginInstallMap: Record<string, string> = {};
    const userId = this.cls.get('user.id');
    const prisma = this.prismaService.txClient();
    const pluginInstalls = plugins.flatMap(({ pluginInstall }) => pluginInstall);

    for (const plugin of plugins) {
      const { id, name } = plugin;
      const newDashBoardId = generateDashboardId();
      await prisma.dashboard.create({
        data: {
          id: newDashBoardId,
          baseId,
          name,
          createdBy: userId,
        },
      });
      dashboardMap[id] = newDashBoardId;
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
          positionId: dashboardMap[positionId],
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
      await prisma.dashboard.update({
        where: { id: dashboardMap[id] },
        data: {
          layout: newLayout,
        },
      });
    }

    return {
      dashboardIdMap: dashboardMap,
    };
  }

  /** importDashboards on the import's own connection, which writes outside the Prisma client. */
  async importDashboardsV2(
    db: Kysely<unknown>,
    baseId: string,
    plugins: IBaseJson['plugins'][PluginPosition.Dashboard],
    tableMap: Record<string, string>,
    fieldMap: Record<string, string>
  ) {
    const dashboardMap: Record<string, string> = {};
    const pluginInstallMap: Record<string, string> = {};
    const userId = this.cls.get('user.id');
    const dashboardDb = db.withTables<IDashboardImportTables>();
    const pluginInstalls = plugins.flatMap(({ pluginInstall }) => pluginInstall);

    for (const plugin of plugins) {
      const { id, name } = plugin;
      const newDashBoardId = generateDashboardId();
      await dashboardDb
        .insertInto('dashboard')
        .values({ id: newDashBoardId, base_id: baseId, name, created_by: userId })
        .execute();
      dashboardMap[id] = newDashBoardId;
    }

    for (const pluginInstall of pluginInstalls) {
      const { id, pluginId, positionId, position, name, storage } = pluginInstall;
      const newPluginInstallId = generatePluginInstallId();
      const newStorage = replaceStringByMap(storage, { tableMap, fieldMap });
      await dashboardDb
        .insertInto('plugin_install')
        .values({
          id: newPluginInstallId,
          created_by: userId,
          base_id: baseId,
          plugin_id: pluginId,
          name,
          position_id: dashboardMap[positionId],
          position,
          storage: newStorage ?? null,
        })
        .execute();
      pluginInstallMap[id] = newPluginInstallId;
    }

    for (const plugin of plugins) {
      const { id, layout } = plugin;
      const newLayout = replaceStringByMap(layout, { pluginInstallMap });
      await dashboardDb
        .updateTable('dashboard')
        .set((eb) => ({
          layout: newLayout ?? null,
          last_modified_by: userId,
          last_modified_time: eb.fn<Date>('now'),
        }))
        .where('id', '=', dashboardMap[id])
        .execute();
    }

    return {
      dashboardIdMap: dashboardMap,
    };
  }

  async duplicateDashboardInstalledPlugin(
    baseId: string,
    dashboardId: string,
    pluginInstallId: string,
    duplicateDashboardInstalledPluginRo: IDuplicateDashboardInstalledPluginRo
  ) {
    return this.prismaService.$tx(async () => {
      const { name } = duplicateDashboardInstalledPluginRo;
      await this.validateDashboard(baseId, dashboardId);
      const installedPlugins = await this.validateAndGetPluginInstall(
        baseId,
        dashboardId,
        pluginInstallId
      );
      const names = await this.prismaService.txClient().pluginInstall.findMany({
        where: {
          baseId,
          positionId: dashboardId,
          position: PluginPosition.Dashboard,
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

      const dashboard = await this.prismaService.txClient().dashboard.findFirstOrThrow({
        where: {
          deletedTime: null,
          baseId,
          id: dashboardId,
        },
        select: {
          layout: true,
        },
      });

      const layout = dashboard.layout ? (JSON.parse(dashboard.layout) as IDashboardLayout) : [];
      const sourceLayout = layout.find((item) => item.pluginInstallId === pluginInstallId);
      layout.push({
        pluginInstallId: newPluginInstallId,
        x: (layout.length * 2) % 12,
        y: Number.MAX_SAFE_INTEGER, // puts it at the bottom
        w: sourceLayout?.w || 2,
        h: sourceLayout?.h || 2,
      });

      await this.prismaService.txClient().dashboard.update({
        where: {
          deletedTime: null,
          id: dashboardId,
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
