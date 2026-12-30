import { Injectable } from '@nestjs/common';
import type {
  Action,
  BasePermission,
  ExcludeAction,
  FieldAction,
  IRole,
  RecordAction,
  TableAction,
  ViewAction,
} from '@teable/core';
import {
  ActionPrefix,
  actionPrefixMap,
  getBasePermission,
  getPermissionMap,
  HttpErrorCode,
  TemplateRolePermission,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITablePermissionVo } from '@teable/openapi';
import { pick } from 'lodash';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { getMaxLevelRole } from '../../utils/get-max-level-role';
import { getBaseCached } from '../../utils/meta-ancestry-cache';
import { PermissionService } from '../auth/permission.service';
import { collaboratorHeldBy } from '../collaborator/collaborator-principals';

@Injectable()
export class TablePermissionService {
  constructor(
    private readonly cls: ClsService<IClsStore>,
    private readonly prismaService: PrismaService,
    private readonly permissionService: PermissionService
  ) {}

  async getProjectionTableIds(_baseId: string): Promise<string[] | undefined> {
    const shareViewId = this.cls.get('shareViewId');
    if (shareViewId) {
      return this.getViewQueryWithSharePermission();
    }
  }

  protected async getViewQueryWithSharePermission() {
    return [];
  }

  async getTablePermissionMapByBaseId(
    baseId: string,
    tableIds?: string[]
  ): Promise<Record<string, Record<ExcludeAction<TableAction, 'table|create'>, boolean>>> {
    if (this.cls.get('template')) {
      return this.getTablePermissionMapByPermissions(baseId, TemplateRolePermission, tableIds);
    }
    // Handle base share access - use same read-only permissions as template
    if (this.cls.get('baseShare')) {
      return this.getTablePermissionMapByPermissions(baseId, TemplateRolePermission, tableIds);
    }
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    const base = await getBaseCached(this.cls, this.prismaService.txClient(), baseId);
    if (!base) {
      throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.base.notFound',
        },
      });
    }
    const collaborators = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        resourceId: { in: [baseId, base.spaceId] },
      },
    });
    if (collaborators.length === 0) {
      throw new CustomHttpException('Collaborator not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.collaborator.notFound',
        },
      });
    }
    const roleName = getMaxLevelRole(collaborators);
    return this.getTablePermissionMapByPermissions(baseId, getPermissionMap(roleName), tableIds);
  }

  private async getTablePermissionMapByPermissions(
    baseId: string,
    permissions: Record<Action, boolean>,
    tableIds?: string[]
  ) {
    const tables = await this.prismaService.txClient().tableMeta.findMany({
      where: { baseId, deletedTime: null, id: { in: tableIds } },
    });
    return tables.reduce(
      (acc, table) => {
        acc[table.id] = pick(
          permissions,
          actionPrefixMap[ActionPrefix.Table].filter(
            (action) => action !== 'table|create'
          ) as ExcludeAction<TableAction, 'table|create'>[]
        );
        return acc;
      },
      {} as Record<string, Record<ExcludeAction<TableAction, 'table|create'>, boolean>>
    );
  }

  async getPermission(baseId: string, tableId: string): Promise<ITablePermissionVo> {
    const baseShare = this.cls.get('baseShare');
    if (this.cls.get('template') || this.cls.get('template.baseId') === baseId) {
      return this.getPermissionByPermissionMap(
        TemplateRolePermission as Record<BasePermission, boolean>
      );
    }
    if (baseShare?.baseId === baseId) {
      const clsPermissions = new Set(this.cls.get('permissions'));
      // Build permission map from CLS permissions (already curated by permission service)
      const permissionMap = { ...TemplateRolePermission } as Record<BasePermission, boolean>;
      for (const perm of Object.keys(permissionMap) as BasePermission[]) {
        if (clsPermissions.has(perm)) {
          permissionMap[perm as BasePermission] = true;
        }
      }
      return this.getPermissionByPermissionMap(permissionMap);
    }
    // A user can hold a role on the base (personally or through a department)
    // and a higher one on the space at the same time. Request authorization
    // (PermissionService.getPermissionByBaseId) grants the union of both, so
    // the table permission map must derive from the highest role as well,
    // otherwise the UI renders a department's viewer grant as read-only while
    // the space owner is actually allowed to write.
    const { spaceId } = await this.permissionService.getUpperIdByBaseId(baseId);
    const baseRole = await this.permissionService.getRoleByBaseId(baseId);
    const spaceRole = await this.permissionService.getRoleBySpaceId(spaceId);
    const roles = [baseRole, spaceRole].filter((r): r is IRole => Boolean(r));
    const role = roles.length ? getMaxLevelRole(roles.map((roleName) => ({ roleName }))) : null;
    if (!role) {
      throw new CustomHttpException(`Role not found`, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.role.notFound',
        },
      });
    }
    return this.getPermissionByRole(tableId, role);
  }

  private async getPermissionByPermissionMap(permissionMap: Record<BasePermission, boolean>) {
    const tablePermission = actionPrefixMap[ActionPrefix.Table].reduce(
      (acc, action) => {
        acc[action] = permissionMap[action];
        return acc;
      },
      {} as Record<TableAction, boolean>
    );
    const viewPermission = actionPrefixMap[ActionPrefix.View].reduce(
      (acc, action) => {
        acc[action] = permissionMap[action];
        return acc;
      },
      {} as Record<ViewAction, boolean>
    );

    const recordPermission = actionPrefixMap[ActionPrefix.Record].reduce(
      (acc, action) => {
        acc[action] = permissionMap[action];
        return acc;
      },
      {} as Record<RecordAction, boolean>
    );

    const fieldPermission = actionPrefixMap[ActionPrefix.Field].reduce(
      (acc, action) => {
        acc[action] = permissionMap[action];
        return acc;
      },
      {} as Record<FieldAction, boolean>
    );

    return {
      table: tablePermission,
      field: fieldPermission,
      record: recordPermission,
      view: viewPermission,
    };
  }

  async getPermissionByRole(_tableId: string, role: IRole) {
    const permissionMap = getBasePermission(role);
    return this.getPermissionByPermissionMap(permissionMap);
  }
}
