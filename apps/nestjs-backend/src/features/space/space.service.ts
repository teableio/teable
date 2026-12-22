/* eslint-disable sonarjs/no-duplicate-string */
import { join } from 'node:path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { IRole } from '@teable/core';
import {
  HttpErrorCode,
  Role,
  canManageRole,
  generateIntegrationId,
  generateSpaceId,
  getUniqName,
} from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  ICreateIntegrationRo,
  ICreateSpaceRo,
  IIntegrationItemVo,
  ISpaceSearchRo,
  ISpaceSearchVo,
  ITestLLMRo,
  IUpdateIntegrationRo,
  IUpdateSpaceRo,
} from '@teable/openapi';
import {
  ResourceType,
  TrashType,
  CollaboratorType,
  PrincipalType,
  IntegrationType,
  UploadType,
  isMaskedSecret,
  toBaseRuntime,
} from '@teable/openapi';
import { Knex } from 'knex';
import { keyBy, map } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import { ThresholdConfig, IThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException } from '../../custom.exception';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import { PerformanceCache, PerformanceCacheService } from '../../performance-cache';
import { generateIntegrationCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { AVATAR_OUTPUT_MIMETYPE, AVATAR_SIZE, cropSquareAvatarImage } from '../../utils/avatar';
import { baseDisplayName } from '../../utils/base-name';
import { assertUniqueProviderModels } from '../ai/ai.service';
import { assertAiProviderBaseUrlsAllowed } from '../ai/util';
import StorageAdapter from '../attachments/plugins/adapter';
import { InjectStorageAdapter } from '../attachments/plugins/storage';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { PermissionService } from '../auth/permission.service';
import { BaseService } from '../base/base.service';
import { BaseNodeResourceHandlerRegistry } from '../base-node/resource/base-node-resource-handler.registry';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { queueClearCacheKeys } from '../model/helper';
import { PinService } from '../pin/pin.service';
import { resourceDescriptorOf } from '../resource/resource-descriptor';
import { SettingOpenApiService } from '../setting/open-api/setting-open-api.service';
import { SettingService } from '../setting/setting.service';
import { TrashEntryService } from '../trash/entry/trash-entry.service';
import { LastVisitService } from '../user/last-visit/last-visit.service';
import { normalizeSpaceAIIntegrationConfig } from './ai-integration-config';
import {
  decryptAiIntegrationConfig,
  encryptAiIntegrationConfig,
  unmaskAiIntegrationConfig,
} from './ai-integration-secrets';
import { DataDbBindingService } from './data-db-binding.service';
import { SpaceDataDbMigrationGuardService } from './space-data-db-migration-guard.service';

@Injectable()
export class SpaceService {
  @Optional()
  @Inject(BaseNodeResourceHandlerRegistry)
  protected readonly nodeHandlers?: BaseNodeResourceHandlerRegistry;

  @Inject(TrashEntryService)
  private readonly trashEntryService!: TrashEntryService;

  @Inject(PinService)
  private readonly pinService!: PinService;

  @Inject(LastVisitService)
  private readonly lastVisitService!: LastVisitService;

  constructor(
    protected readonly prismaService: PrismaService,
    protected readonly cls: ClsService<IClsStore>,
    protected readonly baseService: BaseService,
    protected readonly collaboratorService: CollaboratorService,
    protected readonly permissionService: PermissionService,
    protected readonly settingService: SettingService,
    protected readonly settingOpenApiService: SettingOpenApiService,
    protected readonly performanceCacheService: PerformanceCacheService,
    protected readonly dataDbBindingService: DataDbBindingService,
    @ThresholdConfig() protected readonly thresholdConfig: IThresholdConfig,
    @InjectModel('CUSTOM_KNEX') protected readonly knex: Knex,
    @InjectDbProvider() protected readonly dbProvider: IDbProvider,
    @InjectStorageAdapter() protected readonly storageAdapter: StorageAdapter,
    @Optional()
    protected readonly spaceDataDbMigrationGuard?: SpaceDataDbMigrationGuardService
  ) {}

  private async assertSpaceWritable(spaceId: string) {
    await this.spaceDataDbMigrationGuard?.assertSpaceWritable(spaceId);
  }

  protected supportsByodbSpaceCreation() {
    return false;
  }

  protected createOrganizationSpace(
    _space: { id: string; name: string },
    _spaceCreateInput: Prisma.SpaceCreateInput
  ): Promise<void> {
    return Promise.resolve();
  }

  protected async createSpaceByParams(spaceCreateInput: Prisma.SpaceCreateInput) {
    return await this.prismaService.$tx(async (prisma) => {
      const result = await prisma.space.create({
        select: {
          id: true,
          name: true,
        },
        data: spaceCreateInput,
      });
      await this.createOrganizationSpace(result, spaceCreateInput);
      await this.collaboratorService.createSpaceCollaborator({
        collaborators: [
          {
            principalId: spaceCreateInput.createdBy,
            principalType: PrincipalType.User,
          },
        ],
        role: Role.Owner,
        spaceId: result.id,
        // The creator's owner row is implied by the space.create audit row.
        skipAudit: true,
      });
      await this.createDefaultAIIntegration(result.id);
      return result;
    });
  }

  async getSpaceById(spaceId: string) {
    const space = await this.prismaService.space.findFirst({
      select: {
        id: true,
        name: true,
        avatar: true,
      },
      where: {
        id: spaceId,
        deletedTime: null,
      },
    });
    if (!space) {
      throw new CustomHttpException('Space not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.space.notFound',
        },
      });
    }
    const role = await this.permissionService.getRoleBySpaceId(spaceId);
    if (!role) {
      throw new CustomHttpException(
        'You have no permission to access this space',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.space.noPermission',
          },
        }
      );
    }
    return {
      ...space,
      avatar: space.avatar ? getPublicFullStorageUrl(space.avatar) : null,
      role,
    };
  }

  async filterSpaceListWithAccessToken<T extends { id: string; name: string }>(spaceList: T[]) {
    const accessTokenId = this.cls.get('accessTokenId');
    if (!accessTokenId) {
      return spaceList;
    }
    const accessToken = await this.permissionService.getAccessToken(accessTokenId);
    if (accessToken.hasFullAccess) {
      return spaceList;
    }
    if (!accessToken.spaceIds?.length) {
      return [];
    }
    return spaceList.filter((space) => accessToken.spaceIds.includes(space.id));
  }

  async getSpaceList() {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);
    const collaboratorSpaceList = await this.prismaService.collaborator.findMany({
      select: {
        resourceId: true,
        roleName: true,
      },
      where: {
        principalId: { in: [userId, ...(departmentIds || [])] },
        resourceType: CollaboratorType.Space,
      },
    });
    const spaceIds = map(collaboratorSpaceList, 'resourceId') as string[];
    const spaceList = await this.prismaService.space.findMany({
      where: {
        id: { in: spaceIds },
        deletedTime: null,
        isTemplate: null,
      },
      select: { id: true, name: true, avatar: true },
      orderBy: { createdTime: 'asc' },
    });
    const roleMap = collaboratorSpaceList.reduce(
      (acc, curr) => {
        if (
          !acc[curr.resourceId] ||
          canManageRole(curr.roleName as IRole, acc[curr.resourceId].roleName as IRole)
        ) {
          acc[curr.resourceId] = curr;
        }
        return acc;
      },
      {} as Record<string, { roleName: string; resourceId: string }>
    );
    const filteredSpaceList = await this.filterSpaceListWithAccessToken(spaceList);
    return filteredSpaceList.map((space) => ({
      ...space,
      avatar: space.avatar ? getPublicFullStorageUrl(space.avatar) : null,
      role: roleMap[space.id].roleName as IRole,
    }));
  }

  async createSpace(createSpaceRo: ICreateSpaceRo) {
    const userId = this.cls.get('user.id');
    const isAdmin = this.cls.get('user.isAdmin');

    if (!isAdmin) {
      const setting = await this.settingService.getSetting();
      if (setting?.disallowSpaceCreation) {
        throw new CustomHttpException(
          'The current instance disallow space creation by the administrator',
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.space.disallowSpaceCreation',
            },
          }
        );
      }
    }

    const spaceList = await this.prismaService.space.findMany({
      where: { deletedTime: null, createdBy: userId },
      select: { name: true },
    });

    const names = spaceList.map((space) => space.name);
    const uniqName = getUniqName(createSpaceRo.name ?? 'Space', names);

    const spaceId = generateSpaceId();
    if (createSpaceRo.dataDb?.mode === 'byodb' && !this.supportsByodbSpaceCreation()) {
      throw new CustomHttpException(
        'BYODB space creation is only available in Enterprise Edition',
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    return this.dataDbBindingService.withPreparedBindingForNewSpace(
      createSpaceRo.dataDb,
      async (prepared) => {
        const space = await this.createSpaceByParams({
          id: spaceId,
          name: uniqName,
          createdBy: userId,
        });
        await this.dataDbBindingService.createPreparedBindingForNewSpace(spaceId, userId, prepared);
        return space;
      }
    );
  }

  async updateSpace(spaceId: string, updateSpaceRo: IUpdateSpaceRo) {
    await this.assertSpaceWritable(spaceId);
    const userId = this.cls.get('user.id');

    return await this.prismaService.space.update({
      select: {
        id: true,
        name: true,
      },
      data: {
        ...updateSpaceRo,
        lastModifiedBy: userId,
      },
      where: {
        id: spaceId,
        deletedTime: null,
      },
    });
  }

  async updateSpaceAvatar(
    spaceId: string,
    avatarFile: { path: string; mimetype: string; size: number }
  ) {
    await this.assertSpaceWritable(spaceId);
    const userId = this.cls.get('user.id');

    const space = await this.prismaService.space.findFirst({
      select: { id: true },
      where: { id: spaceId, deletedTime: null },
    });
    if (!space) {
      throw new CustomHttpException('Space not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.space.notFound',
        },
      });
    }

    const storagePath = join(StorageAdapter.getDir(UploadType.SpaceAvatar), spaceId);
    const bucket = StorageAdapter.getBucket(UploadType.SpaceAvatar);

    // Crop the image to a square before uploading
    const croppedImageBuffer = await cropSquareAvatarImage(avatarFile.path, AVATAR_SIZE);

    // Upload the cropped image buffer directly
    const { hash } = await this.storageAdapter.uploadFile(bucket, storagePath, croppedImageBuffer, {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Content-Type': AVATAR_OUTPUT_MIMETYPE,
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Cache-Control': StorageAdapter.getCacheControl(UploadType.SpaceAvatar),
    });

    const attachmentInput = {
      hash,
      size: croppedImageBuffer.length,
      mimetype: AVATAR_OUTPUT_MIMETYPE,
      token: spaceId,
      path: storagePath,
    };
    await this.prismaService.txClient().attachments.upsert({
      create: {
        ...attachmentInput,
        createdBy: userId,
      },
      update: attachmentInput,
      where: {
        token: spaceId,
        deletedTime: null,
      },
    });

    // Append a version query so re-uploads bust the browser cache. The storage
    // path itself is stable (one file per space), only the URL string varies.
    await this.prismaService.txClient().space.update({
      data: {
        avatar: `${storagePath}?v=${Date.now()}`,
        lastModifiedBy: userId,
      },
      where: { id: spaceId, deletedTime: null },
    });
  }

  /** Bring a space back from the trash. */
  async restoreSpace(spaceId: string) {
    await this.prismaService.txClient().space.update({
      where: { id: spaceId },
      data: { deletedTime: null },
    });
  }

  async deleteSpace(spaceId: string) {
    await this.assertSpaceWritable(spaceId);
    const userId = this.cls.get('user.id');

    await this.prismaService.$tx(async (prisma) => {
      const deletedTime = new Date();
      await prisma.space
        .update({
          data: {
            deletedTime,
            lastModifiedBy: userId,
          },
          where: {
            id: spaceId,
            deletedTime: null,
          },
        })
        .catch(() => {
          throw new CustomHttpException('Space not found', HttpErrorCode.NOT_FOUND, {
            localization: {
              i18nKey: 'httpErrors.space.notFound',
            },
          });
        });
      await this.trashEntryService.write({
        resourceType: TrashType.Space,
        resourceId: spaceId,
        parentId: null,
        deletedTime,
        deletedBy: userId,
      });
    });
  }

  async getBaseListBySpaceId(spaceId: string) {
    const { spaceIds, roleMap } =
      await this.collaboratorService.getCurrentUserCollaboratorsBaseAndSpaceArray();
    if (!spaceIds.includes(spaceId)) {
      throw new CustomHttpException(
        'You have no permission to access this space',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.space.noPermission',
          },
        }
      );
    }
    const baseList = await this.prismaService.base.findMany({
      select: {
        id: true,
        name: true,
        order: true,
        spaceId: true,
        icon: true,
        createdBy: true,
        lastModifiedTime: true,
        createdTime: true,
        v2Enabled: true,
        runtime: true,
      },
      where: {
        spaceId,
        deletedTime: null,
      },
      orderBy: {
        order: 'asc',
      },
    });

    const baseIds = baseList.map((base) => base.id);

    const [userList, sharedBaseList, baseListWithV2Status] = await Promise.all([
      this.prismaService.user.findMany({
        where: { id: { in: baseList.map((base) => base.createdBy) } },
        select: { id: true, name: true, avatar: true },
      }),
      this.prismaService.baseShare.findMany({
        where: { baseId: { in: baseIds }, nodeId: null, enabled: true },
        select: { baseId: true },
      }),
      this.baseService.enrichBaseListV2Status(baseList),
    ]);
    const userMap = keyBy(userList, 'id');
    const sharedBaseIds = new Set(sharedBaseList.map((s) => s.baseId));

    return baseListWithV2Status.map((base) => {
      const { v2Enabled, runtime, ...baseInfo } = base;
      const role = roleMap[base.id] || roleMap[base.spaceId];
      const createdUser = userMap[base.createdBy];
      return {
        ...baseInfo,
        runtime: toBaseRuntime(runtime),
        role,
        isShared: sharedBaseIds.has(base.id),
        lastModifiedTime: base.lastModifiedTime?.toISOString(),
        createdTime: base.createdTime?.toISOString(),
        createdUser: createdUser
          ? {
              ...createdUser,
              avatar: createdUser.avatar ? getPublicFullStorageUrl(createdUser.avatar) : null,
            }
          : undefined,
      };
    });
  }

  /** What a space search lists: projects, and the edition's node kinds that have a name. */
  private getTableMapping(): Record<string, { table: string; hasIcon?: boolean }> {
    const kinds = [TrashType.Base, ...(this.nodeHandlers?.all() ?? []).map(({ type }) => type)];
    return Object.fromEntries(
      kinds.flatMap((kind) => {
        const table = resourceDescriptorOf(kind)?.dbTable;
        return table?.spaceSearch ? [[kind, { table: table.name, hasIcon: table.hasIcon }]] : [];
      })
    );
  }

  /**
   * Parse cursor in format: {iso_timestamp}_{id}
   */
  private parseCursor(cursor?: string): { timeStr: string; id: string } | null {
    if (!cursor) return null;
    // Find the last underscore to handle IDs that might contain underscores
    const lastUnderscoreIndex = cursor.lastIndexOf('_');
    if (lastUnderscoreIndex === -1) return null;
    const timeStr = cursor.substring(0, lastUnderscoreIndex);
    const id = cursor.substring(lastUnderscoreIndex + 1);
    return { timeStr, id };
  }

  /**
   * Generate cursor from createdTime ISO string and id
   */
  private generateCursor(createdTimeStr: string, id: string): string {
    return `${createdTimeStr}_${id}`;
  }

  protected async prepareSearchVisibilityContext(_baseIds: string[]): Promise<unknown> {
    return undefined;
  }

  protected applySearchVisibilityFilter(
    _resourceType: ResourceType,
    subQuery: Knex.QueryBuilder,
    _visibilityContext: unknown
  ): Knex.QueryBuilder | null {
    return subQuery;
  }

  async search(spaceId: string, query: ISpaceSearchRo): Promise<ISpaceSearchVo> {
    const { search, pageSize = 10, cursor, type: filterType } = query;

    const bases = await this.prismaService.base.findMany({
      where: { spaceId, deletedTime: null },
      select: { id: true, name: true, createdBy: true, spaceId: true },
    });
    const baseMap = keyBy(bases, 'id');
    const baseIds = bases.map((base) => base.id);
    if (baseIds.length === 0) {
      return { list: [], total: 0, nextCursor: null };
    }

    const visibilityContext = await this.prepareSearchVisibilityContext(baseIds);
    const tableMapping = this.getTableMapping();
    const searchableTypes = Object.keys(tableMapping).map((key) => key as ResourceType);
    const typesToSearch = filterType ? [filterType] : searchableTypes;

    const cursorData = this.parseCursor(cursor);

    const buildSubQuery = (resourceType: ResourceType) => {
      const mapping = tableMapping[resourceType];
      if (!mapping) return null;

      const { table, hasIcon } = mapping;
      const isBase = resourceType === ResourceType.Base;

      let subQuery = this.knex(table).select(
        'id',
        'name',
        this.knex.raw('? as type', [resourceType]),
        hasIcon ? this.knex.raw('COALESCE(icon, NULL) as icon') : this.knex.raw('NULL as icon'),
        isBase ? this.knex.raw('id as base_id') : 'base_id',
        'created_by',
        'created_time'
      );

      subQuery = this.dbProvider.searchBuilder(subQuery, [['name', search]]);

      if (isBase) {
        subQuery = subQuery.whereIn('id', baseIds);
      } else {
        subQuery = subQuery.whereIn('base_id', baseIds);
      }

      subQuery = subQuery.whereNull('deleted_time');

      return this.applySearchVisibilityFilter(resourceType, subQuery, visibilityContext);
    };

    const validQueries = typesToSearch
      .map((t) => buildSubQuery(t))
      .filter((q): q is Knex.QueryBuilder => q !== null);

    if (validQueries.length === 0) {
      return { list: [], total: 0, nextCursor: null };
    }

    let unionQuery = validQueries[0];
    for (let i = 1; i < validQueries.length; i++) {
      unionQuery = unionQuery.unionAll(validQueries[i]);
    }

    const isFirstPage = !cursorData;

    const totalCountExpr = isFirstPage
      ? this.knex.raw('COUNT(*) OVER() as total_count')
      : this.knex.raw('0 as total_count');

    let dataQuery = this.knex
      .from(unionQuery.as('combined'))
      .select('*', totalCountExpr)
      .orderBy('created_time', 'desc')
      .orderBy('id', 'desc')
      .limit(pageSize + 1);

    if (cursorData) {
      dataQuery = dataQuery.whereRaw('(created_time, id) < (?, ?)', [
        cursorData.timeStr,
        cursorData.id,
      ]);
    }

    interface ISearchResultRow {
      id: string;
      name: string;
      type: ResourceType;
      icon: string | null;
      // eslint-disable-next-line @typescript-eslint/naming-convention
      base_id: string;
      // eslint-disable-next-line @typescript-eslint/naming-convention
      created_by: string;
      // eslint-disable-next-line @typescript-eslint/naming-convention
      created_time: Date;
      // eslint-disable-next-line @typescript-eslint/naming-convention
      total_count: bigint | number;
    }

    const rows = await this.prismaService.$queryRawUnsafe<ISearchResultRow[]>(dataQuery.toQuery());

    const total = isFirstPage && rows.length > 0 ? Number(rows[0].total_count) : 0;
    const hasMore = rows.length > pageSize;
    const resultsToReturn = hasMore ? rows.slice(0, pageSize) : rows;

    const userIds = resultsToReturn
      .map((row) => row.created_by)
      .filter((id): id is string => id !== null);

    const spaceIdsForBases = [
      ...new Set(
        resultsToReturn
          .filter((row) => row.type === ResourceType.Base)
          .map((row) => baseMap[row.base_id].spaceId)
      ),
    ];
    const { spaceOwnerMap } =
      await this.collaboratorService.buildSpaceOwnerContext(spaceIdsForBases);

    const allUserIds = [...new Set([...userIds, ...spaceOwnerMap.values()])];
    const userList = await this.prismaService.user.findMany({
      where: { id: { in: allUserIds } },
      select: { id: true, name: true, avatar: true },
    });
    const userMap = keyBy(userList, 'id');

    const list = resultsToReturn.map((row) => {
      const base = baseMap[row.base_id];
      // Show the real base creator; only when their user record is unresolvable
      // (e.g. permanently deleted) fall back to a space owner.
      const displayUserId =
        row.type === ResourceType.Base
          ? userMap[row.created_by]
            ? row.created_by
            : spaceOwnerMap.get(base.spaceId)
          : row.created_by;
      const displayUser = displayUserId ? userMap[displayUserId] : undefined;
      return {
        id: row.id,
        name: row.name,
        type: row.type,
        icon: row.icon,
        baseId: row.base_id,
        baseName: base ? baseDisplayName(base.name) : '',
        createdTime: row.created_time.toISOString(),
        createdUser: displayUser
          ? {
              ...displayUser,
              avatar: displayUser.avatar && getPublicFullStorageUrl(displayUser.avatar),
            }
          : undefined,
      };
    });

    const nextCursor =
      hasMore && resultsToReturn.length > 0
        ? this.generateCursor(
            resultsToReturn[resultsToReturn.length - 1].created_time.toISOString(),
            resultsToReturn[resultsToReturn.length - 1].id
          )
        : null;

    return { list, total, nextCursor };
  }

  /**
   * The permanent delete route takes a space still in use too: it goes to the trash first,
   * through the route's own delete, so requests into its projects that come while it is purged
   * are refused, as they are for a space purged from the trash. True when the space is in use
   * and the caller may delete it.
   */
  async mustTrashBeforePermanentDelete(spaceId: string): Promise<boolean> {
    const space = await this.prismaService.space.findUnique({
      where: { id: spaceId },
      select: { deletedTime: true },
    });
    if (!space || space.deletedTime) return false;
    const accessTokenId = this.cls.get('accessTokenId');
    await this.permissionService.validPermissions(spaceId, ['space|delete'], accessTokenId, true);
    return true;
  }

  async permanentDeleteSpace(
    spaceId: string,
    ignorePermissionCheck: boolean = false,
    options?: { force?: boolean }
  ) {
    if (options?.force) {
      await this.spaceDataDbMigrationGuard?.assertSpaceWritable(spaceId, { metadataOnly: true });
    } else {
      await this.assertSpaceWritable(spaceId);
    }
    if (options?.force && ignorePermissionCheck) {
      throw new CustomHttpException(
        'Force removal requires explicit user authorization',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    if (!ignorePermissionCheck) {
      const accessTokenId = this.cls.get('accessTokenId');
      await this.permissionService.validPermissions(spaceId, ['space|delete'], accessTokenId, true);
    }

    const postCommitCleanups: (() => Promise<void>)[] = [];
    await this.prismaService.$tx(
      async (prisma) => {
        // Locked until the purge commits, as a project's purge locks its own row. Only a space in
        // the trash is purged: a restore before the lock wins, one after it waits and then fails.
        const [lockedSpace] = await prisma.$queryRawUnsafe<
          { id: string; deletedTime: Date | null }[]
        >(
          this.knex('space')
            .select('id', { deletedTime: 'deleted_time' })
            .where('id', spaceId)
            .forNoKeyUpdate()
            .toQuery()
        );
        if (!lockedSpace) {
          throw new CustomHttpException('Space not found', HttpErrorCode.NOT_FOUND, {
            localization: { i18nKey: 'httpErrors.space.notFound' },
          });
        }
        if (options?.force) {
          const space = await prisma.space.findUniqueOrThrow({
            where: { id: spaceId },
            select: {
              deletedTime: true,
              dataDbBinding: { select: { mode: true, dataDbConnectionId: true } },
            },
          });
          if (
            !space.deletedTime ||
            space.dataDbBinding?.mode !== 'byodb' ||
            !space.dataDbBinding.dataDbConnectionId
          ) {
            throw new CustomHttpException(
              'Only deleted BYODB spaces can be force removed',
              HttpErrorCode.VALIDATION_ERROR
            );
          }
        }
        if (!lockedSpace.deletedTime) {
          throw new CustomHttpException(
            `Space ${spaceId} is not in the trash`,
            HttpErrorCode.CONFLICT
          );
        }

        // Admit the whole batch before any Base can drop data in a separate database.
        const bases = await prisma.$queryRawUnsafe<{ id: string }[]>(
          this.knex('base')
            .select('id')
            .where('space_id', spaceId)
            .forNoKeyUpdate()
            .skipLocked()
            .toQuery()
        );
        if (bases.length !== (await prisma.base.count({ where: { spaceId } }))) {
          throw new CustomHttpException(
            `Space ${spaceId} has a busy project and cannot be permanently deleted`,
            HttpErrorCode.CONFLICT
          );
        }

        const purgeOptions = {
          skipExternalDataDbCleanup: options?.force,
          deferPostCommitCleanup: (cleanup: () => Promise<void>) =>
            postCommitCleanups.push(cleanup),
        };
        for (const { id } of bases) {
          await this.baseService.permanentDeleteBase(id, ignorePermissionCheck, purgeOptions);
        }

        await this.cleanSpaceRelatedData(spaceId);
      },
      {
        timeout: this.thresholdConfig.bigTransactionTimeout,
      }
    );
    for (const cleanup of postCommitCleanups) {
      await cleanup();
    }
  }

  async cleanSpaceRelatedData(spaceId: string) {
    // Pins and last visits name the space by id alone; its projects took their own.
    await this.pinService.deleteForResources([spaceId]);
    await this.lastVisitService.deleteForResources([spaceId]);

    // delete collaborators for space
    await this.prismaService.txClient().collaborator.deleteMany({
      where: { resourceId: spaceId, resourceType: CollaboratorType.Space },
    });

    // delete invitation for space
    await this.prismaService.txClient().invitation.deleteMany({
      where: { spaceId },
    });

    // delete invitation record for space
    await this.prismaService.txClient().invitationRecord.deleteMany({
      where: { spaceId },
    });

    // delete integrations for space
    await this.prismaService.txClient().integration.deleteMany({
      where: { resourceId: spaceId },
    });

    // delete space
    await this.prismaService.txClient().space.delete({
      where: { id: spaceId },
    });

    // delete trash for space
    await this.trashEntryService.deleteResourceEntries({
      resourceType: TrashType.Space,
      resourceIds: [spaceId],
    });
  }

  @PerformanceCache({
    ttl: 600, // 10 minutes
    keyGenerator: generateIntegrationCacheKey,
    statsType: 'integration',
  })
  private async getStoredIntegrationList(spaceId: string): Promise<IIntegrationItemVo[]> {
    const integrationList = await this.prismaService.integration.findMany({
      where: { resourceId: spaceId },
    });
    return integrationList.map(({ id, config, type, enable, createdTime, lastModifiedTime }) => {
      return {
        id,
        spaceId,
        type: type as IntegrationType,
        enable: enable ?? false,
        config: JSON.parse(config),
        createdTime: createdTime.toISOString(),
        lastModifiedTime: lastModifiedTime?.toISOString(),
      };
    });
  }

  async getIntegrationList(spaceId: string): Promise<IIntegrationItemVo[]> {
    // Secrets stay in the stored (encrypted) shape inside the Redis blob;
    // decrypting after the cache keeps only ciphertext in Redis.
    const integrationList = await this.getStoredIntegrationList(spaceId);
    return integrationList.map((item) => ({
      ...item,
      config: decryptAiIntegrationConfig(item.config, `integration:${item.id}`),
    }));
  }

  /**
   * Stored integration configs hold ciphertext; service results are plaintext (the EE audit
   * diff compares them), and the controller masks them for the API.
   */
  private decryptIntegrationRow<T extends { id: string; config: string }>(row: T): T {
    return {
      ...row,
      config: JSON.stringify(
        decryptAiIntegrationConfig(JSON.parse(row.config), `integration:${row.id}`)
      ),
    };
  }

  async createIntegration(spaceId: string, addIntegrationRo: ICreateIntegrationRo) {
    const { type, enable } = addIntegrationRo;
    let { config } = addIntegrationRo;

    if (type === IntegrationType.AI) {
      // Only the incoming providers: stored ones were vetted when written (or
      // predate the guard and are already refused at fetch time).
      await assertAiProviderBaseUrlsAllowed(config.llmProviders);
      const aiIntegration = await this.prismaService.integration.findFirst({
        where: {
          resourceId: spaceId,
          type: IntegrationType.AI,
        },
      });
      // Merged over the stored config below, so a mask read from the API must not overwrite
      // the secret it stands for.
      config = unmaskAiIntegrationConfig(
        config,
        aiIntegration &&
          decryptAiIntegrationConfig(
            JSON.parse(aiIntegration.config),
            `integration:${aiIntegration.id}`
          )
      );

      if (!aiIntegration) {
        const nextConfig = normalizeSpaceAIIntegrationConfig(config);
        assertUniqueProviderModels(nextConfig.llmProviders);
        const created = await this.prismaService.integration.create({
          data: {
            id: generateIntegrationId(),
            resourceId: spaceId,
            type,
            enable,
            config: JSON.stringify(encryptAiIntegrationConfig(nextConfig)),
          },
        });
        await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
        return this.decryptIntegrationRow(created);
      }

      const { id, enable: originalEnable } = aiIntegration;
      // Merge over the STORED shape (values stay encrypted) — encryption is
      // idempotent on already-prefixed values, so mixed content never
      // double-encrypts, and a stored ciphertext is kept even where new values
      // are stored as they are (the public default root).
      const originalConfig = JSON.parse(aiIntegration.config);
      const nextConfig = normalizeSpaceAIIntegrationConfig({
        ...originalConfig,
        ...config,
        llmProviders: [...originalConfig.llmProviders, ...config.llmProviders],
      });
      assertUniqueProviderModels(nextConfig.llmProviders);

      const updated = await this.prismaService.integration.update({
        where: { id },
        data: {
          config: JSON.stringify(encryptAiIntegrationConfig(nextConfig)),
          enable: enable ?? originalEnable,
        },
      });
      await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
      return this.decryptIntegrationRow(updated);
    }

    const res = await this.prismaService.integration.create({
      data: {
        id: generateIntegrationId(),
        resourceId: spaceId,
        type,
        enable,
        config: JSON.stringify(config),
      },
    });
    await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
    return res;
  }

  private async createDefaultAIIntegration(spaceId: string) {
    const res = await this.prismaService.txClient().integration.create({
      data: {
        id: generateIntegrationId(),
        resourceId: spaceId,
        type: IntegrationType.AI,
        enable: false,
        config: JSON.stringify({
          llmProviders: [],
        }),
      },
    });
    if (this.cls.isActive() && this.cls.get('tx.client')) {
      queueClearCacheKeys(this.cls, [generateIntegrationCacheKey(spaceId)]);
    } else {
      await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
    }
    return res;
  }

  async updateIntegration(
    integrationId: string,
    updateIntegrationRo: IUpdateIntegrationRo,
    spaceId: string
  ) {
    const { enable } = updateIntegrationRo;
    const stored = await this.assertIntegrationInSpace(integrationId, spaceId);
    // The config is replaced whole: the masks a read returned keep their stored secrets.
    const config = updateIntegrationRo.config
      ? normalizeSpaceAIIntegrationConfig(
          unmaskAiIntegrationConfig(
            updateIntegrationRo.config,
            decryptAiIntegrationConfig(JSON.parse(stored.config), `integration:${stored.id}`)
          )
        )
      : undefined;
    if (config) {
      await assertAiProviderBaseUrlsAllowed(config.llmProviders);
    }
    const updateData: Record<string, unknown> = {};
    if (enable != null) {
      updateData.enable = enable;
    }
    if (config) {
      updateData.config = JSON.stringify(encryptAiIntegrationConfig(config));
    }
    const res = await this.prismaService.integration.update({
      where: { id: integrationId, resourceId: spaceId },
      data: updateData,
    });
    await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
    return this.decryptIntegrationRow(res);
  }

  async deleteIntegration(integrationId: string, spaceId: string) {
    await this.assertIntegrationInSpace(integrationId, spaceId);
    await this.prismaService.integration.delete({
      where: { id: integrationId, resourceId: spaceId },
    });
    await this.performanceCacheService.del(generateIntegrationCacheKey(spaceId));
  }

  /**
   * The route authorizes `space|update` on the space in the URL, so the integration must belong to
   * that space — otherwise an id from another space would let the caller rewrite or delete it (and
   * resolve the masks of its keys).
   */
  private async assertIntegrationInSpace(integrationId: string, spaceId: string) {
    const integration = await this.prismaService.integration.findFirst({
      where: { id: integrationId, resourceId: spaceId },
      select: { id: true, config: true },
    });
    if (!integration) {
      throw new CustomHttpException('Integration not found', HttpErrorCode.NOT_FOUND, {
        localization: { i18nKey: 'httpErrors.notFound' },
      });
    }
    return integration;
  }

  async testIntegrationLLM(spaceId: string, testLLMRo: ITestLLMRo) {
    if (!isMaskedSecret(testLLMRo.apiKey)) {
      return await this.settingOpenApiService.testLLM(testLLMRo);
    }
    // A masked key only stands for this space's stored provider of the same type at the same
    // base URL: sent anywhere else, the test would hand the key to a server the caller picks.
    const aiIntegration = await this.prismaService.integration.findFirst({
      where: { resourceId: spaceId, type: IntegrationType.AI },
      select: { id: true, config: true },
    });
    const stored =
      aiIntegration &&
      decryptAiIntegrationConfig(
        JSON.parse(aiIntegration.config),
        `integration:${aiIntegration.id}`
      );
    const [{ apiKey }] = unmaskAiIntegrationConfig(
      { llmProviders: [testLLMRo] },
      stored
    ).llmProviders;
    return await this.settingOpenApiService.testLLM({ ...testLLMRo, apiKey });
  }
}
