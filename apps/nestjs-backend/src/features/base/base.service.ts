import { forwardRef, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  ActionPrefix,
  actionPrefixMap,
  FieldType,
  generateBaseId,
  getPermissions,
  HttpErrorCode,
  Role,
  generateTemplateId,
} from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import {
  BASE_RUNTIME_NEXT,
  CollaboratorType,
  CreateRecordAction,
  BaseDuplicateMode,
  UploadType,
  IDuplicateBaseRo,
  ICreateBaseFromTemplateRo,
  LastVisitResourceType,
  ShortLinkType,
  toBaseRuntime,
  TrashType,
} from '@teable/openapi';
import type {
  IBaseErdVo,
  ICreateBaseFromTemplateVo,
  ICreateBaseRo,
  ICrossSpaceAffectedField,
  IGetBasePermissionVo,
  IMoveBaseCheckVo,
  IMoveBaseRo,
  IMoveBaseVo,
  IPublishBaseRo,
  IUpdateBaseRo,
  IUpdateOrderRo,
} from '@teable/openapi';
import type { V1TeableDatabase } from '@teable/v2-adapter-repository-postgres';
import type { IExecutionContext } from '@teable/v2-core';
import { Knex } from 'knex';
import { CompiledQuery, sql, type Transaction } from 'kysely';
import { isNumber, keyBy, pick } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException } from '../../custom.exception';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events } from '../../event-emitter/events';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { handleBestEffortDataDbDropError } from '../../global/data-db-runtime-error';
import { PerformanceCacheService } from '../../performance-cache';
import {
  generateTemplateCacheKeyByBaseId,
  generateTemplatePermalinkCacheKey,
} from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { baseDisplayName } from '../../utils/base-name';
import { getMaxLevelRole } from '../../utils/get-max-level-role';
import { getBaseCached } from '../../utils/meta-ancestry-cache';
import { updateOrder } from '../../utils/update-order';
import { AttachmentsStorageService } from '../attachments/attachments-storage.service';
import { ATTACHMENT_LG_THUMBNAIL_HEIGHT } from '../attachments/constant';
import StorageAdapter from '../attachments/plugins/adapter';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { AuditScope } from '../audit/audit-scope';
import { Audit } from '../audit/audit.decorator';
import { isAdminSession } from '../auth/admin-session';
import { PermissionService } from '../auth/permission.service';
import { buildBaseNodeDefaultUrl } from '../base-node/base-node-url.helper';
import { BaseNodeService } from '../base-node/base-node.service';
import { BaseNodeFolderService } from '../base-node/folder/base-node-folder.service';
import { BaseShareService } from '../base-share/base-share.service';
import { CanaryService } from '../canary';
import type { IV2Decision } from '../canary';
import { collaboratorHeldBy } from '../collaborator/collaborator-principals';
import { CollaboratorService } from '../collaborator/collaborator.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { InvitationService } from '../invitation/invitation.service';
import { firstPublishHistory, liveTemplateWhere } from '../model/template';
import { PinService } from '../pin/pin.service';
import { PluginService } from '../plugin/plugin.service';
import { ShortLinkService } from '../short-link/short-link.service';
import { invalidateSearchIndexesForDataDbRouting } from '../space/search-index-routing-invalidation';
import { SpaceDataDbMigrationGuardService } from '../space/space-data-db-migration-guard.service';
import { CrossSpaceLinkCleanupService } from '../table-lifecycle/cross-space-link-cleanup.service';
import { TableLifecycleCleanupService } from '../table-lifecycle/table-lifecycle-cleanup.service';
import { ProvisionAttemptService } from '../table-provision/provision-attempt.service';
import { ensureTemplateSlug } from '../template/template-slug';
import {
  lockTemplateSnapshotSwap,
  retireTemplateSnapshot,
  withStagedTemplateSnapshot,
} from '../template/template-snapshot.helper';
import { TrashEntryService } from '../trash/entry/trash-entry.service';
import { LastVisitService } from '../user/last-visit/last-visit.service';
import { auditBaseCreated } from './base-create-audit';
import { BaseDataDbMoveService } from './base-data-db-move.service';
import { BaseDuplicateV2Service } from './base-duplicate-v2.service';
import { BaseErdService } from './base-erd.service';
import type { BaseImportProgressCallback } from './base-import-contract';
import {
  computeCrossSpaceFieldLevels,
  extractForeignTableId,
  isCrossSpaceReferenceAllowed,
  sortByConversionDepth,
} from './cross-space-detection.util';
import { replaceDefaultUrl } from './utils';

// Publishing a base as a public template (the owner's "publish to template center").
const BASE_PUBLISH_ACTION = 'base.publish';

type IDataPrismaExecutor = {
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>;
};

type IBaseListV2Source = {
  spaceId: string;
  v2Enabled?: boolean | null;
};

type IBaseListV2Context = {
  spaceDecisionMap: Map<string, IV2Decision>;
  canarySpaceMap: Map<string, boolean>;
};

type IBaseListV2Info = {
  isCanary?: boolean;
  v2Status: IV2Decision;
};

type IDataPrismaScopedClient = IDataPrismaExecutor & {
  txClient?: () => IDataPrismaExecutor;
};

@Injectable()
export class BaseService {
  // Property injection, not a constructor slot: EE subclasses inherit the
  // parent's positional inject tokens by index, so a new constructor param
  // would overwrite one of their own dependencies.
  @Optional()
  @Inject(ProvisionAttemptService)
  protected provisionAttemptService?: ProvisionAttemptService;

  private readonly logger = new Logger(BaseService.name);

  @Inject(PerformanceCacheService)
  private readonly performanceCacheService!: PerformanceCacheService;

  @Inject(DashboardService)
  private readonly dashboardService!: DashboardService;

  @Inject(ShortLinkService)
  private readonly shortLinkService!: ShortLinkService;

  @Inject(TrashEntryService)
  private readonly trashEntryService!: TrashEntryService;

  @Inject(PinService)
  private readonly pinService!: PinService;

  @Inject(LastVisitService)
  private readonly lastVisitService!: LastVisitService;

  @Inject(BaseShareService)
  private readonly baseShareService!: BaseShareService;

  @Inject(PluginService)
  private readonly pluginService!: PluginService;

  @InjectModel('CUSTOM_KNEX')
  private readonly knex!: Knex;
  @Inject(BaseNodeFolderService)
  private readonly baseNodeFolderService!: BaseNodeFolderService;
  @Inject(BaseNodeService)
  private readonly baseNodeService!: BaseNodeService;
  @Inject(InvitationService)
  private readonly invitationService!: InvitationService;

  constructor(
    private readonly prismaService: PrismaService,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly cls: ClsService<IClsStore>,
    private readonly collaboratorService: CollaboratorService,
    private readonly baseDuplicateV2Service: BaseDuplicateV2Service,
    private readonly permissionService: PermissionService,
    private readonly tableLifecycleCleanupService: TableLifecycleCleanupService,
    private readonly baseErdService: BaseErdService,
    private readonly attachmentsStorageService: AttachmentsStorageService,
    private readonly canaryService: CanaryService,
    private readonly crossSpaceLinkCleanupService: CrossSpaceLinkCleanupService,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig,
    // Explicit @Inject after consecutive token-based @Inject decorators (SWC fails
    // to emit design:paramtypes metadata for plain class types in this position).
    @Inject(AuditScope) private readonly audit: AuditScope,
    @Inject(EventEmitterService) private readonly eventEmitterService: EventEmitterService,
    @Optional()
    @Inject(SpaceDataDbMigrationGuardService)
    private readonly spaceDataDbMigrationGuard?: SpaceDataDbMigrationGuardService,
    @Optional()
    @Inject(forwardRef(() => BaseDataDbMoveService))
    private readonly baseDataDbMoveService?: BaseDataDbMoveService
  ) {}

  private getDataPrismaExecutor(prisma: IDataPrismaScopedClient): IDataPrismaExecutor {
    return prisma.txClient?.() ?? prisma;
  }

  private async assertSpaceWritable(spaceId: string) {
    await this.spaceDataDbMigrationGuard?.assertSpaceWritable(spaceId);
  }

  private async buildBaseListV2Context(baseList: IBaseListV2Source[]) {
    const spaceIds = [...new Set(baseList.map((base) => base.spaceId))];
    const [spaceDecisionEntries, canarySpaceEntries] = await Promise.all([
      Promise.all(
        spaceIds.map(async (spaceId) => {
          return [
            spaceId,
            await this.canaryService.shouldUseV2WithReason(spaceId, 'getRecords'),
          ] as const;
        })
      ),
      Promise.all(
        spaceIds.map(async (spaceId) => {
          return [spaceId, await this.canaryService.isSpaceInCanary(spaceId)] as const;
        })
      ),
    ]);

    return {
      spaceDecisionMap: new Map(spaceDecisionEntries),
      canarySpaceMap: new Map(canarySpaceEntries),
    };
  }

  private getBaseListV2Info(base: IBaseListV2Source, context: IBaseListV2Context): IBaseListV2Info {
    return {
      isCanary: context.canarySpaceMap.get(base.spaceId) || undefined,
      v2Status: base.v2Enabled
        ? { useV2: true, reason: 'new_base' }
        : (context.spaceDecisionMap.get(base.spaceId) ?? {
            useV2: false,
            reason: 'feature_not_enabled',
          }),
    };
  }

  async enrichBaseListV2Status<T extends IBaseListV2Source>(
    baseList: T[]
  ): Promise<Array<T & IBaseListV2Info>> {
    if (!baseList.length) {
      return [];
    }

    const context = await this.buildBaseListV2Context(baseList);
    return baseList.map((base) => ({
      ...base,
      ...this.getBaseListV2Info(base, context),
    }));
  }

  protected async assertBaseWritable(baseId: string) {
    await this.spaceDataDbMigrationGuard?.assertBaseWritable(baseId);
  }

  private async getRoleByBaseId(baseId: string, spaceId: string) {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);

    const collaborators = await this.prismaService.collaborator.findMany({
      where: {
        resourceId: { in: [baseId, spaceId] },
        ...collaboratorHeldBy(userId, departmentIds),
      },
    });

    if (!collaborators.length) {
      throw new CustomHttpException('Cannot access project', HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.base.cannotAccess',
          context: {
            baseId,
          },
        },
      });
    }
    const role = getMaxLevelRole(collaborators);
    // On equal roles prefer the space row: findMany is unordered, and consumers
    // gate space-level features on collaboratorType (a space Creator who is
    // also a base Creator must not randomly read as base-only).
    const collaborator =
      collaborators.find((c) => c.roleName === role && c.resourceType === CollaboratorType.Space) ??
      collaborators.find((c) => c.roleName === role);
    return {
      role: role,
      collaboratorType: collaborator?.resourceType as CollaboratorType,
    };
  }

  async canPickSpaceUsers(baseId: string) {
    if (
      this.cls.get('accessTokenId') ||
      this.cls.get('tempAuthBaseId') ||
      this.cls.get('baseScopedUserToken') ||
      this.cls.get('template') ||
      this.cls.get('baseShareId') ||
      this.cls.get('shareViewId')
    ) {
      return false;
    }
    const base = await getBaseCached(this.cls, this.prismaService.txClient(), baseId);
    if (!base) return false;
    const role = await this.permissionService.getRoleBySpaceId(base.spaceId);
    return Boolean(role && getPermissions(role).includes('space|read'));
  }

  async getBaseById(baseId: string) {
    const base = await this.prismaService.base
      .findFirstOrThrow({
        select: {
          id: true,
          name: true,
          icon: true,
          spaceId: true,
          v2Enabled: true,
          createdBy: true,
          runtime: true,
        },
        where: {
          id: baseId,
          deletedTime: null,
        },
      })
      .catch(() => {
        throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.base.notFound',
          },
        });
      });
    const template = await this.cls.get('template');
    const baseShare = await this.cls.get('baseShare');
    const { role, collaboratorType } =
      template || baseShare
        ? { role: Role.Viewer, collaboratorType: CollaboratorType.Base }
        : await this.getRoleByBaseId(baseId, base.spaceId);

    const [v2Status, isCanary] = await Promise.all([
      this.canaryService.shouldUseV2ForBaseWithReason(base, 'getRecords'),
      this.canaryService.isSpaceInCanary(base.spaceId),
    ]);

    return {
      id: base.id,
      name: base.name,
      icon: base.icon,
      spaceId: base.spaceId,
      createdBy: base.createdBy,
      role,
      collaboratorType,
      template:
        template?.baseId === baseId
          ? { id: template.id, headers: this.permissionService.generateTemplateHeader(template.id) }
          : undefined,
      isCanary: isCanary || undefined,
      v2Status,
      runtime: toBaseRuntime(base.runtime),
    };
  }

  /**
   * The bases a personal access token is allowed to see, as a query condition.
   * The token's resource access range (spaceIds/baseIds) is a hard boundary:
   * `base|read_all` only says the token may read bases, not which ones. Mirrors
   * SpaceService.filterSpaceListWithAccessToken so the base list and space list
   * enforce the token range consistently. `undefined` for user (non-token) requests
   * and full-access tokens; `null` when the token reaches no base at all.
   */
  private async getAccessTokenBaseScope(): Promise<Prisma.BaseWhereInput | null | undefined> {
    const accessTokenId = this.cls.get('accessTokenId');
    if (!accessTokenId) {
      return undefined;
    }
    const accessToken = await this.permissionService.getAccessToken(accessTokenId);
    if (accessToken.hasFullAccess) {
      return undefined;
    }
    const spaceIds = accessToken.spaceIds ?? [];
    const baseIds = accessToken.baseIds ?? [];
    if (spaceIds.length === 0 && baseIds.length === 0) {
      return null;
    }
    return { OR: [{ id: { in: baseIds } }, { spaceId: { in: spaceIds } }] };
  }

  /**
   * Bases the caller can reach. `spaceId`/`search` narrow and `skip`/`take` page the list in
   * the query itself, so a page never loads the whole accessible set.
   */
  async getAllBaseList(options?: {
    spaceId?: string;
    search?: string;
    skip?: number;
    take?: number;
  }) {
    const search = options?.search?.trim();
    const paged = options?.skip !== undefined || options?.take !== undefined;
    const tokenScope = await this.getAccessTokenBaseScope();
    if (tokenScope === null) {
      return [];
    }
    const { spaceIds, baseIds, roleMap } =
      await this.collaboratorService.getCurrentUserCollaboratorsBaseAndSpaceArray();
    const baseList = await this.prismaService.base.findMany({
      select: {
        id: true,
        name: true,
        order: true,
        spaceId: true,
        icon: true,
        createdBy: true,
        createdTime: true,
        lastModifiedTime: true,
        v2Enabled: true,
        runtime: true,
      },
      where: {
        deletedTime: null,
        OR: [{ id: { in: baseIds } }, { spaceId: { in: spaceIds }, space: { deletedTime: null } }],
        ...(options?.spaceId ? { spaceId: options.spaceId } : {}),
        AND: [
          ...(tokenScope ? [tokenScope] : []),
          ...(search
            ? [
                {
                  OR: [
                    { name: { contains: search, mode: 'insensitive' as const } },
                    { id: { contains: search, mode: 'insensitive' as const } },
                  ],
                },
              ]
            : []),
        ],
      },
      // `id` breaks ties so consecutive pages neither repeat nor skip a base.
      orderBy: paged
        ? [{ spaceId: 'asc' }, { order: 'asc' }, { id: 'asc' }]
        : [{ spaceId: 'asc' }, { order: 'asc' }],
      ...(options?.skip !== undefined ? { skip: options.skip } : {}),
      ...(options?.take !== undefined ? { take: options.take } : {}),
    });

    if (!baseList.length) {
      return [];
    }

    const baseSpaceIds = [...new Set(baseList.map((base) => base.spaceId))];
    const { spaceOwnerMap } = await this.collaboratorService.buildSpaceOwnerContext(baseSpaceIds);

    const allBaseIds = baseList.map((base) => base.id);
    const allUserIds = [
      ...new Set([...baseList.map((base) => base.createdBy), ...spaceOwnerMap.values()]),
    ];
    const [userList, sharedBaseList, baseListWithV2Status] = await Promise.all([
      this.prismaService.user.findMany({
        where: { id: { in: allUserIds } },
        select: { id: true, name: true, avatar: true },
      }),
      this.prismaService.baseShare.findMany({
        where: { baseId: { in: allBaseIds }, nodeId: null, enabled: true },
        select: { baseId: true },
      }),
      this.enrichBaseListV2Status(baseList),
    ]);

    const userMap = keyBy(userList, 'id');
    const sharedBaseIds = new Set(sharedBaseList.map((s) => s.baseId));

    return baseListWithV2Status.map((base) => {
      const { v2Enabled, runtime, ...baseInfo } = base;
      // Show the real base creator; only when their user record is unresolvable
      // (e.g. permanently deleted) fall back to a space owner.
      const displayUserId = userMap[base.createdBy]
        ? base.createdBy
        : spaceOwnerMap.get(base.spaceId);
      const displayUser = displayUserId ? userMap[displayUserId] : undefined;

      return {
        ...baseInfo,
        runtime: toBaseRuntime(runtime),
        role: roleMap[base.id] || roleMap[base.spaceId],
        isShared: sharedBaseIds.has(base.id),
        lastModifiedTime: base.lastModifiedTime?.toISOString(),
        createdTime: base.createdTime?.toISOString(),
        createdUser: displayUser
          ? {
              ...displayUser,
              avatar: displayUser.avatar && getPublicFullStorageUrl(displayUser.avatar),
            }
          : undefined,
      };
    });
  }

  private async getMaxOrder(spaceId: string) {
    const spaceAggregate = await this.prismaService.base.aggregate({
      where: { spaceId, deletedTime: null },
      _max: { order: true },
    });
    return spaceAggregate._max.order || 0;
  }

  async createBase(
    createBaseRo: ICreateBaseRo,
    execution?: {
      onAllocated?: (baseId: string) => void;
      /** Where the new base runs; only a new, empty project may run anywhere but here. */
      runtime?: typeof BASE_RUNTIME_NEXT;
    }
  ) {
    const userId = this.cls.get('user.id');
    const { name, spaceId, icon } = createBaseRo;
    await this.assertSpaceWritable(spaceId);
    const order = (await this.getMaxOrder(spaceId)) + 1;

    const allocatedBaseId = generateBaseId();
    const provisionAttemptStartedTime = await this.provisionAttemptService?.begin(
      'base',
      allocatedBaseId
    );
    const base = await this.prismaService.base.create({
      data: {
        id: allocatedBaseId,
        // NULL = nobody has named this base yet; clients render a localized placeholder
        name: name?.trim() || null,
        spaceId,
        order,
        icon,
        v2Enabled: true,
        createdBy: userId,
        provisionState: ProvisionState.pending,
        runtime: execution?.runtime,
      },
      select: {
        id: true,
        name: true,
        icon: true,
        spaceId: true,
        runtime: true,
      },
    });
    execution?.onAllocated?.(base.id);

    try {
      // A writer that missed its lease (paused past the confirmation window) no
      // longer owns the attempt and must not create the schema: the row may
      // already have been converged to `error`.
      if (provisionAttemptStartedTime) {
        const owned = await this.provisionAttemptService?.assertLease(
          'base',
          base.id,
          provisionAttemptStartedTime
        );
        if (owned === false) {
          throw new Error(`Provisioning lease was lost before creating base ${base.id}`);
        }
      }
      const sqlList = this.dbProvider.createSchema(base.id);
      if (sqlList) {
        const dataPrisma = await this.dataDbClientManager.dataPrismaForSpace(spaceId, {
          useTransaction: true,
        });
        for (const sql of sqlList) {
          await dataPrisma.$executeRawUnsafe(sql);
        }
      }

      await this.prismaService.base.update({
        where: { id: base.id },
        data: {
          provisionState: ProvisionState.ready,
          lastModifiedBy: userId,
        },
      });
      if (provisionAttemptStartedTime) {
        await this.provisionAttemptService?.clear('base', base.id, provisionAttemptStartedTime);
      }
    } catch (error) {
      let recorded = false;
      try {
        await this.prismaService.base.update({
          where: { id: base.id },
          data: {
            provisionState: ProvisionState.error,
            lastModifiedBy: userId,
          },
        });
        recorded = true;
      } finally {
        // The request is over either way, so it must stop renewing. The
        // attempt is only released when the failure was recorded: otherwise it
        // is the evidence a later sweep needs to converge the pending row.
        if (provisionAttemptStartedTime) {
          if (recorded) {
            await this.provisionAttemptService?.clear('base', base.id, provisionAttemptStartedTime);
          } else {
            this.provisionAttemptService?.abandon('base', base.id, provisionAttemptStartedTime);
          }
        }
      }
      throw error;
    }

    await this.markBaseVisited(base.id, spaceId);
    return { ...base, runtime: toBaseRuntime(base.runtime) };
  }
  /** Bring a base back from the trash; the trash checks first that it may come back. */
  async restoreBase(baseId: string) {
    await this.prismaService.txClient().base.update({
      where: { id: baseId, provisionState: { not: 'pending' } },
      data: { deletedTime: null },
    });
  }

  /** Compensates only a host-owned allocation after native table cleanup has completed. */
  async cleanupAllocatedBase(baseId: string): Promise<void> {
    if (await this.prismaService.tableMeta.count({ where: { baseId } })) {
      throw new Error('Cannot clean allocated base while native tables remain');
    }
    const schemaSql = this.dbProvider.dropSchema(baseId);
    if (schemaSql) {
      const scopedDataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
        useTransaction: true,
      });
      await this.getDataPrismaExecutor(scopedDataPrisma).$executeRawUnsafe(schemaSql);
    }
    await this.purgeComputedOutboxForBase(baseId, []);
    await this.prismaService.$tx(async () => this.cleanBaseRelatedData(baseId));
  }

  async updateBase(baseId: string, updateBaseRo: IUpdateBaseRo) {
    await this.assertBaseWritable(baseId);
    const userId = this.cls.get('user.id');

    return this.prismaService.base.update({
      data: {
        ...updateBaseRo,
        // A cleared name goes back to "unnamed" rather than being stored as an empty string
        ...(updateBaseRo.name !== undefined ? { name: updateBaseRo.name?.trim() || null } : {}),
        lastModifiedBy: userId,
      },
      select: {
        id: true,
        name: true,
        spaceId: true,
        icon: true,
      },
      where: {
        id: baseId,
        deletedTime: null,
      },
    });
  }

  async shuffle(spaceId: string) {
    await this.assertSpaceWritable(spaceId);
    const bases = await this.prismaService.base.findMany({
      where: { spaceId, deletedTime: null },
      select: { id: true },
      orderBy: { order: 'asc' },
    });

    this.logger.log(`lucky base shuffle! ${spaceId}`, 'shuffle');

    await this.prismaService.$tx(async (prisma) => {
      for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        await prisma.base.update({
          data: { order: i },
          where: { id: base.id },
        });
      }
    });
  }

  async updateOrder(baseId: string, orderRo: IUpdateOrderRo) {
    await this.assertBaseWritable(baseId);
    const { anchorId, position } = orderRo;

    const base = await this.prismaService.base
      .findFirstOrThrow({
        select: { spaceId: true, order: true, id: true },
        where: { id: baseId, deletedTime: null },
      })
      .catch(() => {
        throw new CustomHttpException('Project not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.base.notFound',
          },
        });
      });

    const anchorBase = await this.prismaService.base
      .findFirstOrThrow({
        select: { order: true, id: true },
        where: { spaceId: base.spaceId, id: anchorId, deletedTime: null },
      })
      .catch(() => {
        throw new CustomHttpException('Anchor project not found', HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.base.anchorNotFound',
            context: {
              anchorId,
            },
          },
        });
      });

    await updateOrder({
      query: base.spaceId,
      position,
      item: base,
      anchorItem: anchorBase,
      getNextItem: async (whereOrder, align) => {
        return this.prismaService.base.findFirst({
          select: { order: true, id: true },
          where: {
            spaceId: base.spaceId,
            deletedTime: null,
            order: whereOrder,
          },
          orderBy: { order: align },
        });
      },
      update: async (_, id, data) => {
        await this.prismaService.base.update({
          data: { order: data.newOrder },
          where: { id },
        });
      },
      shuffle: this.shuffle.bind(this),
    });
  }

  /** Moves the project to the trash. */
  async deleteBase(baseId: string) {
    await this.assertBaseWritable(baseId);
    const userId = this.cls.get('user.id');

    // in the caller's transaction when there is one, so an edition can add to the move
    await this.prismaService.$tx(async (prisma) => {
      const deletedTime = new Date();
      const { spaceId } = await prisma.base.update({
        data: { deletedTime, lastModifiedBy: userId, provisionState: ProvisionState.deleting },
        where: { id: baseId, deletedTime: null },
        select: { spaceId: true },
      });
      await this.trashEntryService.write({
        resourceType: TrashType.Base,
        resourceId: baseId,
        parentId: spaceId,
        deletedTime,
        deletedBy: userId,
      });
    });
  }

  /**
   * Removes a project this request made but could not finish, such as a failed import or template
   * copy: it goes to the trash, then is purged. When the purge fails it stays in the trash, and the
   * retention cleanup purges it later.
   */
  async discardUnfinishedBase(baseId: string) {
    await this.deleteBase(baseId);
    await this.permanentDeleteBase(baseId, false, { requireTrashed: true }).catch((error) =>
      this.logger.warn(`Unfinished project ${baseId} stays in the trash: ${error}`)
    );
  }

  /**
   * The permanent delete route takes a project still in use too: it goes to the trash first,
   * through the route's own delete, so requests that come while it is purged are refused, as they
   * are for a project purged from the trash. True when the project is in use and the caller may
   * delete it.
   */
  async mustTrashBeforePermanentDelete(baseId: string): Promise<boolean> {
    const base = await this.prismaService.base.findUnique({
      where: { id: baseId },
      select: { deletedTime: true },
    });
    if (!base || base.deletedTime) return false;
    const accessTokenId = this.cls.get('accessTokenId');
    await this.permissionService.validPermissions(baseId, ['base|delete'], accessTokenId, true);
    return true;
  }

  protected async assertDuplicateBaseAdmission(duplicateBaseRo: IDuplicateBaseRo): Promise<void> {
    const { fromBaseId, spaceId, baseId } = duplicateBaseRo;
    await this.assertBaseWritable(fromBaseId);
    await this.assertSpaceWritable(spaceId);
    await this.checkBaseUpdatePermission(fromBaseId);
    await this.checkBaseCreatePermission(spaceId);

    if (!baseId) return;
    await this.assertBaseWritable(baseId);
    await this.checkBaseUpdatePermission(baseId);
    const destination = await this.prismaService.base.findFirst({
      where: { id: baseId, spaceId, deletedTime: null },
      select: { id: true },
    });
    if (!destination) {
      throw new CustomHttpException(
        'The destination project does not belong to the selected space',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
  }

  /**
   * Read-only host checks for base duplication preview. The execution context
   * is supplied per request while authorization continues to use the live CLS
   * identity and access-token state; neither is retained on a singleton.
   */
  async previewDuplicateBaseV2(
    _context: IExecutionContext,
    duplicateBaseRo: IDuplicateBaseRo
  ): Promise<IV2Decision> {
    await this.assertDuplicateBaseAdmission(duplicateBaseRo);
    return { useV2: true, reason: 'native_only' };
  }

  @Audit({
    rootAction: CreateRecordAction.BaseDuplicate,
    resourceId: (ro: IDuplicateBaseRo) => ro.fromBaseId,
    params: (ro: IDuplicateBaseRo) => ro as unknown as Record<string, unknown>,
  })
  async duplicateBaseV2(duplicateBaseRo: IDuplicateBaseRo) {
    const { fromBaseId, spaceId } = duplicateBaseRo;
    await this.assertDuplicateBaseAdmission(duplicateBaseRo);

    this.logger.log(`base-duplicate-service-v2: Start to duplicating base: ${fromBaseId}`);

    const result = await this.baseDuplicateV2Service.duplicateBase(duplicateBaseRo);
    // Terminal signal: subscribers (and e2e tests) poll on this event so they wake
    // up only after the duplicate is fully committed.
    this.eventEmitterService.emit(Events.BASE_DUPLICATE_COMPLETE, {
      baseId: result.base.id,
      fromBaseId,
    });
    await this.markBaseVisited(result.base.id, spaceId);
    return result.base;
  }

  /**
   * The duplicate-stream route (v2): same `base.duplicate` operation as duplicateBaseV2, and, as the
   * route answers over SSE with no controller BASE_CREATE event, the new base's `base.create` row.
   * (The operation is opened by hand: a decorated method would need its callback type at runtime.)
   */
  async duplicateBaseV2WithProgress(
    duplicateBaseRo: IDuplicateBaseRo,
    onProgress?: BaseImportProgressCallback
  ) {
    return this.audit.withOperation(
      {
        rootAction: CreateRecordAction.BaseDuplicate,
        resourceId: duplicateBaseRo.fromBaseId,
        params: duplicateBaseRo as unknown as Record<string, unknown>,
      },
      () => this.runDuplicateBaseV2WithProgress(duplicateBaseRo, onProgress)
    );
  }

  private async runDuplicateBaseV2WithProgress(
    duplicateBaseRo: IDuplicateBaseRo,
    onProgress?: BaseImportProgressCallback
  ) {
    const { fromBaseId, spaceId } = duplicateBaseRo;
    await this.assertDuplicateBaseAdmission(duplicateBaseRo);

    this.logger.log(`base-duplicate-service-v2: Start to duplicating base stream: ${fromBaseId}`);

    const result = await this.baseDuplicateV2Service.duplicateBase(
      duplicateBaseRo,
      true,
      BaseDuplicateMode.Normal,
      onProgress
    );
    await auditBaseCreated(this.audit, result.base);
    this.eventEmitterService.emit(Events.BASE_DUPLICATE_COMPLETE, {
      baseId: result.base.id,
      fromBaseId,
    });
    await this.markBaseVisited(result.base.id, spaceId);
    return result;
  }

  protected async markBaseVisited(baseId: string, spaceId: string) {
    const userId = this.cls.get('user.id');
    if (!userId) return;
    await this.prismaService
      .txClient()
      .userLastVisit.upsert({
        where: {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          userId_resourceType_resourceId: {
            userId,
            resourceType: LastVisitResourceType.Base,
            resourceId: baseId,
          },
        },
        update: { lastVisitTime: new Date().toISOString() },
        create: {
          userId,
          resourceType: LastVisitResourceType.Base,
          resourceId: baseId,
          parentResourceId: spaceId,
          lastVisitTime: new Date().toISOString(),
        },
      })
      .catch((error) => {
        this.logger.warn(`Failed to seed last-visit for base ${baseId}: ${error}`);
      });
  }

  private async checkBaseUpdatePermission(baseId: string) {
    // First check if the user has the base read permission
    await this.permissionService.validPermissions(baseId, ['base|update']);

    // Then check the token permissions if the request was made with a token
    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      await this.permissionService.validPermissions(baseId, ['base|update'], accessTokenId);
    }
  }

  /** Whoever may export a project may read its records, but a token only if it was granted that. */
  async assertCanExportRecords(baseId: string) {
    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      await this.permissionService.validPermissions(baseId, ['record|read'], accessTokenId);
    }
  }

  private async checkBaseCreatePermission(spaceId: string) {
    await this.permissionService.validPermissions(spaceId, ['base|create']);

    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      await this.permissionService.validPermissions(spaceId, ['base|create'], accessTokenId);
    }
  }

  async createBaseFromTemplate(
    createBaseFromTemplateRo: ICreateBaseFromTemplateRo
  ): Promise<ICreateBaseFromTemplateVo> {
    const { spaceId, templateId, withRecords, baseId } = createBaseFromTemplateRo;
    await this.assertSpaceWritable(spaceId);
    if (baseId) {
      await this.assertBaseWritable(baseId);
    }
    // A draft is its admins' to try, from their own session; anyone else copies what was published.
    const template = await this.prismaService.template.findFirst({
      where: {
        id: templateId,
        ...(isAdminSession(this.cls) ? {} : liveTemplateWhere()),
      },
      select: {
        snapshot: true,
        name: true,
        publishInfo: true,
        version: true,
      },
    });

    if (baseId) {
      // check the base update permission
      await this.checkBaseUpdatePermission(baseId);

      const base = await this.prismaService.base.findUniqueOrThrow({
        where: { id: baseId, deletedTime: null },
        select: {
          spaceId: true,
        },
      });

      if (base.spaceId !== spaceId) {
        throw new CustomHttpException(
          'BaseId and spaceId mismatch',
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.base.baseAndSpaceMismatch',
              context: {
                baseId,
                spaceId,
              },
            },
          }
        );
      }
    }

    const { baseId: fromBaseId = '' } = template?.snapshot ? JSON.parse(template.snapshot) : {};

    if (!template || !fromBaseId) {
      throw new CustomHttpException('Template not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.base.templateNotFound',
          context: {
            templateId,
          },
        },
      });
    }

    return await this.runTemplateApply(
      createBaseFromTemplateRo,
      template,
      fromBaseId,
      spaceId,
      withRecords ?? true,
      baseId,
      templateId
    );
  }

  @Audit({
    rootAction: CreateRecordAction.TemplateApply,
    resourceId: (
      _ro: ICreateBaseFromTemplateRo,
      _template: unknown,
      fromBaseId: string,
      _spaceId: string,
      _withRecords: boolean,
      baseId: string | undefined
    ) => baseId ?? fromBaseId,
    params: (ro: ICreateBaseFromTemplateRo) => ro as unknown as Record<string, unknown>,
  })
  private async runTemplateApply(
    createBaseFromTemplateRo: ICreateBaseFromTemplateRo,
    template: { name: string | null; publishInfo: unknown; version: number },
    fromBaseId: string,
    spaceId: string,
    withRecords: boolean,
    baseId: string | undefined,
    templateId: string
  ) {
    // The native copy runs independently; an existing-base install commits its host resources,
    // target properties and usage increment together after the native command has succeeded.
    const hooks: { afterCommit?: () => Promise<void> } = {};
    const res = await this.baseDuplicateV2Service.duplicateBase(
      {
        name: template.name!,
        fromBaseId,
        spaceId,
        withRecords,
        baseId,
        timeZone: createBaseFromTemplateRo.timeZone,
      },
      false,
      BaseDuplicateMode.ApplyTemplate,
      undefined,
      async (copy) => {
        const afterCommit = await this.afterTemplateApply(createBaseFromTemplateRo, copy, {
          id: templateId,
          name: template.name,
          version: template.version,
        });
        if (afterCommit) hooks.afterCommit = afterCommit;
        await this.prismaService.txClient().template.update({
          where: { id: templateId },
          data: { usageCount: { increment: 1 } },
        });
      }
    );

    await hooks.afterCommit?.();

    const publishInfo = template.publishInfo as { defaultUrl?: string } | null;
    const defaultUrl = publishInfo?.defaultUrl;
    const result = defaultUrl
      ? {
          ...res.base,
          defaultUrl: replaceDefaultUrl(defaultUrl, {
            ...this.getUrlMap(res as unknown as Record<string, string>),
            baseMap: { [fromBaseId]: res.base.id },
          }),
        }
      : res.base;
    // Terminal signal: see BASE_DUPLICATE_COMPLETE note above for semantics.
    this.eventEmitterService.emit(Events.BASE_TEMPLATE_APPLY_COMPLETE, {
      baseId: result.id,
      templateId,
      fromBaseId,
    });
    await this.markBaseVisited(result.id, spaceId);
    return result;
  }

  /** Record edition metadata in the host transaction; return any work that must wait for commit. */
  protected async afterTemplateApply(
    _ro: ICreateBaseFromTemplateRo,
    _copy: Awaited<ReturnType<BaseDuplicateV2Service['duplicateBase']>>,
    _template: { id: string; name: string | null; version: number }
  ): Promise<void | (() => Promise<void>)> {
    // Community does not maintain enterprise template installation records.
  }

  protected getUrlMap(res: Record<string, string>) {
    const maps = pick(res, ['tableIdMap', 'viewIdMap', 'dashboardIdMap']);
    return {
      ...maps,
    } as unknown as Record<string, Record<string, string>>;
  }

  async getPermission() {
    const permissions = this.cls.get('permissions');
    return [
      ...actionPrefixMap[ActionPrefix.Table],
      ...actionPrefixMap[ActionPrefix.Base],
      ...actionPrefixMap[ActionPrefix.Automation],
      ...actionPrefixMap[ActionPrefix.Routine],
      ...actionPrefixMap[ActionPrefix.App],
      ...actionPrefixMap[ActionPrefix.TableRecordHistory],
    ].reduce((acc, action) => {
      acc[action] = permissions.includes(action);
      return acc;
    }, {} as IGetBasePermissionVo);
  }

  async permanentDeleteBase(
    baseId: string,
    ignorePermissionCheck: boolean = false,
    options?: {
      skipExternalDataDbCleanup?: boolean;
      deferPostCommitCleanup?: (cleanup: () => Promise<void>) => void;
      /** Purges only a project in the trash: a restore before the lock wins. */
      requireTrashed?: boolean;
    }
  ) {
    if (!options?.skipExternalDataDbCleanup) await this.assertBaseWritable(baseId);
    if (!ignorePermissionCheck) {
      const accessTokenId = this.cls.get('accessTokenId');
      await this.permissionService.validPermissions(baseId, ['base|delete'], accessTokenId, true);
    }

    let purgedTableIds: string[] = [];
    let purgedSpaceId = '';
    let purgedShareIds: string[] = [];
    const result = await this.prismaService.$tx(
      async (prisma) => {
        // Keep the Base route available until this purge commits. A competing purge
        // must not reach physical cleanup while the owner holds this row lock.
        const [lockedBase] = await prisma.$queryRawUnsafe<
          { id: string; spaceId: string; deletedTime: Date | null }[]
        >(
          this.knex('base')
            .select('id', { spaceId: 'space_id', deletedTime: 'deleted_time' })
            .where('id', baseId)
            .forNoKeyUpdate()
            .skipLocked()
            .toQuery()
        );
        if (!lockedBase) {
          const base = await prisma.base.findUnique({
            where: { id: baseId },
            select: { id: true },
          });
          if (!base) {
            throw new CustomHttpException(`Project ${baseId} not found`, HttpErrorCode.NOT_FOUND, {
              localization: { i18nKey: 'httpErrors.base.notFound' },
            });
          }
          throw new CustomHttpException(
            `Project ${baseId} is busy and cannot be permanently deleted`,
            HttpErrorCode.CONFLICT
          );
        }
        if (options?.requireTrashed && !lockedBase.deletedTime) {
          throw new CustomHttpException(
            `Project ${baseId} is not in the trash`,
            HttpErrorCode.CONFLICT
          );
        }

        // Only an explicitly forced, validated BYODB space supplies this option.
        // Resolve from metadata before any client acquisition: that would migrate/connect.
        const skipDataDbCleanup =
          options?.skipExternalDataDbCleanup &&
          !(await this.dataDbClientManager.isMetaFallbackForBase(baseId, {
            useTransaction: true,
          }));
        if (options?.skipExternalDataDbCleanup) {
          await this.spaceDataDbMigrationGuard?.assertBaseWritable(baseId, {
            metadataOnly: Boolean(skipDataDbCleanup),
          });
        }
        const tables = await prisma.tableMeta.findMany({
          where: { baseId },
          select: { id: true },
        });
        const tableIds = tables.map(({ id }) => id);
        purgedTableIds = tableIds;
        purgedSpaceId = lockedBase.spaceId;
        // Pins and last visits name the project, its tables and their views by id alone.
        const views = await prisma.view.findMany({
          where: { tableId: { in: tableIds } },
          select: { id: true },
        });
        await this.pinService.deleteForResources([
          baseId,
          ...tableIds,
          ...views.map(({ id }) => id),
        ]);
        await this.lastVisitService.deleteForResources([baseId, ...tableIds]);

        if (!skipDataDbCleanup) {
          await this.dropBase(baseId, tableIds);
          await this.purgeComputedOutboxForBase(baseId, tableIds);
        }
        await this.tableLifecycleCleanupService.cleanReferenceFieldIds(tableIds);
        await this.tableLifecycleCleanupService.cleanTaskRelatedData(tableIds);
        await this.tableLifecycleCleanupService.cleanTablesRelatedData(
          baseId,
          tableIds,
          { useTransaction: true },
          skipDataDbCleanup ? options : undefined
        );
        await this.cleanBaseRelatedData(baseId);
        purgedShareIds = await this.baseShareService.deleteProjectShares(baseId);
      },
      {
        timeout: this.thresholdConfig.bigTransactionTimeout,
      }
    );
    if (purgedShareIds.length) {
      // The share ids are gone for good, so their short links are dead too.
      const markShortLinks = async () => {
        for (const shareId of purgedShareIds) {
          await this.shortLinkService.markDeletedByResource(ShortLinkType.BaseShare, shareId);
        }
      };
      if (options?.deferPostCommitCleanup) {
        options.deferPostCommitCleanup(markShortLinks);
      } else {
        await markShortLinks();
      }
    }
    if (purgedTableIds.length) {
      const cleanup = () =>
        this.tableLifecycleCleanupService.cleanupAfterPurge({
          baseId,
          spaceId: purgedSpaceId,
          tableIds: purgedTableIds,
        });
      // Space purges reuse their outer transaction. Only its owner can run this after commit.
      if (options?.deferPostCommitCleanup) {
        options.deferPostCommitCleanup(cleanup);
      } else {
        await cleanup();
      }
    }
    return result;
  }

  private async cleanRelativeNodesData(baseId: string) {
    await this.baseNodeService.deleteAllNodes(baseId);
    await this.baseNodeFolderService.permanentDeleteBaseFolders(baseId);
  }

  async dropBase(baseId: string, tableIds: string[]) {
    const sql = this.dbProvider.dropSchema(baseId);
    if (!sql) {
      await this.tableLifecycleCleanupService.dropTables(tableIds);
      return;
    }
    // Resolve routing while the metadata transaction is still usable: platform
    // DDL errors abort it, so a routing query in catch would hide the SQL error.
    const isMetaFallback = await this.dataDbClientManager.isMetaFallbackForBase(baseId, {
      useTransaction: true,
    });
    try {
      const scopedDataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
        useTransaction: true,
      });
      const dataExecutor = this.getDataPrismaExecutor(scopedDataPrisma);
      await dataExecutor.$executeRawUnsafe(sql);
      const escapedBaseId = baseId.replaceAll("'", "''");
      await dataExecutor.$executeRawUnsafe(
        `DO $$ BEGIN IF to_regclass('"__auto_number_counter"') IS NOT NULL THEN DELETE FROM "__auto_number_counter" WHERE split_part("table_name", '.', 1) = '${escapedBaseId}'; END IF; END $$`
      );
    } catch (error) {
      handleBestEffortDataDbDropError({
        error,
        isMetaFallback,
        logger: this.logger,
        target: `schema for base ${baseId}`,
      });
    }
  }

  async dropBaseTable(tableIds: string[]) {
    await this.tableLifecycleCleanupService.dropTables(tableIds);
  }

  /**
   * The computed outbox ledger (pending tasks, dead letters, pause scopes,
   * activity projections) lives in shared tables on the base's data database,
   * outside the schema that dropBase removes. Purge it explicitly: a leftover
   * pending task replays into a "Table not found" dead letter, and a leftover
   * dead letter sits on the admin anomaly page forever with nothing left to
   * recover (T6634).
   */
  async purgeComputedOutboxForBase(baseId: string, tableIds: string[]) {
    try {
      const scopedDataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
        useTransaction: true,
      });
      const executor = this.getDataPrismaExecutor(scopedDataPrisma);
      const byBaseStatements = [
        `delete from "computed_update_outbox_seed" where "task_id" in (select "id" from "computed_update_outbox" where "base_id" = $1)`,
        `delete from "computed_update_change_frontier" where "scope_id" in (select coalesce(case when jsonb_typeof("dirty_stats") = 'object' then "dirty_stats"->>'ledgerScopeId' end, "id") from "computed_update_outbox" where "base_id" = $1)`,
        `delete from "computed_update_stage_ledger" where "scope_id" in (select coalesce(case when jsonb_typeof("dirty_stats") = 'object' then "dirty_stats"->>'ledgerScopeId' end, "id") from "computed_update_outbox" where "base_id" = $1)`,
        `delete from "computed_update_outbox" where "base_id" = $1`,
        // The archived dead-letter guard admits deletion only when authorization
        // and deletion happen in one transaction; the helper performs both.
        `select "computed_outbox_discard_base"(array[$1]::text[])`,
        `delete from "computed_update_run_history" where "base_id" = $1`,
        `delete from "computed_task_field_ref" where "base_id" = $1`,
        `delete from "computed_field_activity" where "base_id" = $1`,
        `delete from "computed_table_activity" where "base_id" = $1`,
      ];
      for (const statement of byBaseStatements) {
        await executor.$executeRawUnsafe(statement, baseId);
      }
      await executor.$executeRawUnsafe(
        `delete from "computed_update_pause_scope"
          where ("scope_type" = 'base' and "scope_id" = $1)
             or ("scope_type" = 'table' and "scope_id" in (select jsonb_array_elements_text($2::jsonb)))
             or ("scope_type" = 'field' and "table_id" in (select jsonb_array_elements_text($2::jsonb)))`,
        baseId,
        JSON.stringify(tableIds)
      );
    } catch (error) {
      handleBestEffortDataDbDropError({
        error,
        isMetaFallback: await this.dataDbClientManager.isMetaFallbackForBase(baseId, {
          useTransaction: true,
        }),
        logger: this.logger,
        target: `computed outbox ledger for base ${baseId}`,
      });
    }
  }

  async cleanBaseRelatedData(baseId: string) {
    await this.collaboratorService.deleteAllBaseCollaborators(baseId);
    await this.invitationService.deleteBaseInvitations(baseId);

    // delete base
    await this.prismaService.txClient().base.delete({
      where: { id: baseId },
    });

    // delete trash for base
    await this.trashEntryService.deleteResourceEntries({
      resourceType: TrashType.Base,
      resourceIds: [baseId],
    });

    // Its dashboards, trashed ones included: once the base is gone nothing else purges them.
    await this.dashboardService.permanentDeleteDashboards({ baseId });
    await this.pluginService.deleteProjectInstalls(baseId);

    await this.cleanRelativeNodesData(baseId);
  }

  async moveBase(baseId: string, moveBaseRo: IMoveBaseRo): Promise<IMoveBaseVo> {
    const { spaceId: targetSpaceId } = moveBaseRo;
    await this.assertBaseWritable(baseId);
    await this.assertSpaceWritable(targetSpaceId);
    // check if has the permission to create base in the target space
    await this.checkBaseCreatePermission(targetSpaceId);
    const source = await this.prismaService.base.findUnique({
      where: { id: baseId },
      select: { name: true, spaceId: true, runtime: true },
    });

    // A teable-next project keeps its data in Cloudflare DO SQLite, not in a Postgres data DB.
    const dataDbCheck =
      source?.runtime === BASE_RUNTIME_NEXT
        ? undefined
        : await this.baseDataDbMoveService?.resolveDataDbCheck(baseId, targetSpaceId);
    if (dataDbCheck?.requiresPhysicalMove) {
      if (!this.baseDataDbMoveService) {
        throw new CustomHttpException(
          'Cross data-database project move is not available',
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      const job = await this.baseDataDbMoveService.startPhysicalMove(baseId, targetSpaceId);
      await this.auditMoveBase(baseId, source, targetSpaceId, job);
      return job;
    }

    await this.applyMetaMoveBase(baseId, targetSpaceId);
    await this.auditMoveBase(baseId, source, targetSpaceId);
    return {};
  }

  /**
   * One `base.move` row per request. Moving a base changes who can reach it (the target space's
   * members, not the source's), so both spaces are kept; the row is scoped to the source space it
   * left. A cross data-database move is a job: the row records that it was started (`jobId`).
   */
  private async auditMoveBase(
    baseId: string,
    source: { name: string | null; spaceId: string } | null,
    toSpaceId: string,
    job?: IMoveBaseVo
  ) {
    await this.audit.emitAtomic({
      action: 'base.move',
      resourceId: baseId,
      params: {
        baseId,
        ...(source ? { spaceId: source.spaceId } : {}),
        name: source ? baseDisplayName(source.name) : undefined,
        fromSpaceId: source?.spaceId ?? null,
        toSpaceId,
        ...(job?.jobId ? { dataDbMoveJobId: job.jobId } : {}),
      },
    });
  }

  /**
   * Meta-only ownership transfer + cross-space link conversion.
   * Safe only when source and target spaces share the same data database,
   * or after physical base schema/shared rows have already been copied.
   */
  async applyMetaMoveBase(
    baseId: string,
    targetSpaceId: string,
    options?: { dataDbChanged: boolean; beforeDataDbSwitch?: () => Promise<void> }
  ) {
    const { affected, levels } = await this.computeMoveBaseCrossSpaceImpact(baseId, targetSpaceId);
    // Deepest-first: dependent lookup/rollup fields convert first via the
    // regular convertField path so their values are snapshotted by
    // cellValue2String before the upstream Link is downgraded. The Link
    // fields themselves (level 0) then go through convertCrossSpaceLinkToText,
    // which skips the destructive linkToOther cleanup so the symmetric
    // partner in the other base survives and can be converted independently
    // (preserving its own values).
    const conversionOrder = sortByConversionDepth(affected, levels);

    try {
      await this.crossSpaceLinkCleanupService.withConversions(
        baseId,
        conversionOrder,
        async (_context, metaDb) => {
          if (options?.dataDbChanged) {
            await options.beforeDataDbSwitch?.();
            await invalidateSearchIndexesForDataDbRouting(
              {
                $queryRawUnsafe: async <T>(query: string, ...values: unknown[]) => {
                  const result = await metaDb.executeQuery(CompiledQuery.raw(query, values));
                  return result.rows as T;
                },
                $executeRawUnsafe: async (query: string, ...values: unknown[]) => {
                  const result = await metaDb.executeQuery(CompiledQuery.raw(query, values));
                  return Number(result.numAffectedRows ?? 0);
                },
              },
              { baseId }
            );
          }
          await sql`update "base" set "space_id" = ${targetSpaceId} where "id" = ${baseId}`.execute(
            metaDb
          );
          await sql`delete from "user_base_order" where "base_id" = ${baseId}`.execute(metaDb);
          await this.afterMetaMoveBase(baseId, targetSpaceId, metaDb);
        }
      );
    } catch (error) {
      this.logger.error(
        `[cross-space] move-base failed: baseId=${baseId} targetSpaceId=${targetSpaceId} affected=${affected.length} error=${(error as Error).message}`
      );
      throw error;
    }

    // Field conversion, orphan storage cleanup and host ownership changed in one native UoW.
  }

  // Edition hook: runs inside the move transaction, after base.spaceId is updated.
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  protected async afterMetaMoveBase(
    _baseId: string,
    _targetSpaceId: string,
    _metaDb: Transaction<V1TeableDatabase>
  ): Promise<void> {}

  async previewMoveBaseCrossSpace(
    baseId: string,
    targetSpaceId: string
  ): Promise<ICrossSpaceAffectedField[]> {
    return (await this.computeMoveBaseCrossSpaceImpact(baseId, targetSpaceId)).affected;
  }

  async checkMoveBase(baseId: string, targetSpaceId: string): Promise<IMoveBaseCheckVo> {
    // The answer describes the target space too, so it takes the permission the move itself needs
    await this.checkBaseCreatePermission(targetSpaceId);
    const source = await this.prismaService.base.findUnique({
      where: { id: baseId },
      select: { runtime: true },
    });
    if (source?.runtime === BASE_RUNTIME_NEXT) {
      return { affectedFields: [] };
    }
    const [affectedFields, dataDb] = await Promise.all([
      this.previewMoveBaseCrossSpace(baseId, targetSpaceId),
      this.baseDataDbMoveService?.resolveDataDbCheck(baseId, targetSpaceId),
    ]);
    return {
      affectedFields,
      ...(dataDb ? { dataDb } : {}),
    };
  }

  async getBaseDataDbMoveJob(baseId: string, jobId: string) {
    if (!this.baseDataDbMoveService) {
      throw new CustomHttpException(
        'Cross data-database project move is not available',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    return this.baseDataDbMoveService.getJobStatus(baseId, jobId);
  }

  async cancelBaseDataDbMoveJob(baseId: string, jobId: string) {
    if (!this.baseDataDbMoveService) {
      throw new CustomHttpException(
        'Cross data-database project move is not available',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    return this.baseDataDbMoveService.cancelJob(baseId, jobId);
  }

  async retryBaseDataDbMoveJob(baseId: string, jobId: string) {
    if (!this.baseDataDbMoveService) {
      throw new CustomHttpException(
        'Cross data-database project move is not available',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    return this.baseDataDbMoveService.retryJob(baseId, jobId);
  }

  private async computeMoveBaseCrossSpaceImpact(
    baseId: string,
    targetSpaceId: string
  ): Promise<{ affected: ICrossSpaceAffectedField[]; levels: Map<string, number> }> {
    if (isCrossSpaceReferenceAllowed()) return { affected: [], levels: new Map() };
    const prisma = this.prismaService.txClient();

    const movingBase = await prisma.base.findUniqueOrThrow({
      where: { id: baseId },
      select: { id: true, name: true, spaceId: true },
    });

    const myTables = await prisma.tableMeta.findMany({
      where: { baseId, deletedTime: null },
      select: { id: true, name: true },
    });
    if (!myTables.length) return { affected: [], levels: new Map() };
    const myTableIds = myTables.map((t) => t.id);
    const myTableNameMap = new Map(myTables.map((t) => [t.id, t.name]));
    const myTableSet = new Set(myTableIds);

    const fieldSelect = {
      id: true,
      name: true,
      type: true,
      tableId: true,
      isLookup: true,
      isConditionalLookup: true,
      options: true,
      lookupOptions: true,
    } as const;

    // ---- Outgoing: fields in my tables whose foreignTable lives in a different
    // space than the move destination. Closure (direct + lookup/rollup chains)
    // is handled by computeCrossSpaceFieldLevels.
    const outgoingFields = await prisma.field.findMany({
      where: { tableId: { in: myTableIds }, deletedTime: null },
      select: fieldSelect,
    });

    const outgoingForeignIds = [
      ...new Set(
        outgoingFields
          .map((f) => extractForeignTableId(f))
          .filter((ft): ft is string => !!ft && !myTableSet.has(ft))
      ),
    ];
    const outgoingForeignSpaceMap = outgoingForeignIds.length
      ? new Map(
          (
            await prisma.tableMeta.findMany({
              where: { id: { in: outgoingForeignIds }, deletedTime: null },
              select: { id: true, base: { select: { spaceId: true } } },
            })
          ).map((t) => [t.id, t.base.spaceId])
        )
      : new Map<string, string>();

    const outgoingLevels = computeCrossSpaceFieldLevels({
      fields: outgoingFields,
      isForeignInternal: (ft) => myTableSet.has(ft),
      isForeignCrossSpace: (ft) => {
        const s = outgoingForeignSpaceMap.get(ft);
        return Boolean(s && s !== targetSpaceId);
      },
    });

    // ---- Incoming: fields in OTHER tables (outside this base) whose
    // foreignTable points at one of my tables, but only when the source-side
    // base is not already in the destination space.
    const incomingDirect = await prisma.field.findMany({
      where: {
        tableId: { notIn: myTableIds },
        deletedTime: null,
        OR: [
          { type: FieldType.Link, isLookup: null },
          { isLookup: true, isConditionalLookup: true },
          { type: FieldType.ConditionalRollup },
        ],
      },
      select: fieldSelect,
    });
    const incomingSourceTableIds = [
      ...new Set(
        incomingDirect.flatMap((f) => {
          const ft = extractForeignTableId(f);
          return ft && myTableSet.has(ft) ? [f.tableId] : [];
        })
      ),
    ];
    const incomingSourceTables = incomingSourceTableIds.length
      ? await prisma.tableMeta.findMany({
          where: { id: { in: incomingSourceTableIds }, deletedTime: null },
          select: {
            id: true,
            name: true,
            base: { select: { id: true, name: true, spaceId: true } },
          },
        })
      : [];
    const crossSpaceSourceTables = incomingSourceTables.filter(
      (t) => t.base.spaceId !== targetSpaceId
    );
    const crossSpaceSourceTableMap = new Map(crossSpaceSourceTables.map((t) => [t.id, t]));

    const incomingFields = crossSpaceSourceTableMap.size
      ? await prisma.field.findMany({
          where: {
            tableId: { in: Array.from(crossSpaceSourceTableMap.keys()) },
            deletedTime: null,
          },
          select: fieldSelect,
        })
      : [];
    const incomingLevels = computeCrossSpaceFieldLevels({
      fields: incomingFields,
      isForeignCrossSpace: (ft) => myTableSet.has(ft),
    });

    const affected: ICrossSpaceAffectedField[] = [];
    for (const f of outgoingFields) {
      if (!outgoingLevels.has(f.id)) continue;
      affected.push({
        fieldId: f.id,
        fieldName: f.name,
        type: f.type,
        tableId: f.tableId,
        tableName: myTableNameMap.get(f.tableId) ?? '',
        baseId: movingBase.id,
        baseName: baseDisplayName(movingBase.name),
        reason: 'direct_link',
      });
    }
    for (const f of incomingFields) {
      if (!incomingLevels.has(f.id)) continue;
      const t = crossSpaceSourceTableMap.get(f.tableId);
      if (!t) continue;
      affected.push({
        fieldId: f.id,
        fieldName: f.name,
        type: f.type,
        tableId: f.tableId,
        tableName: t.name,
        baseId: t.base.id,
        baseName: baseDisplayName(t.base.name),
        reason: 'incoming_link',
      });
    }
    // FieldIds are globally unique, so outgoing/incoming maps cannot collide.
    const levels = new Map<string, number>([...outgoingLevels, ...incomingLevels]);
    return { affected, levels };
  }

  async generateBaseErd(baseId: string): Promise<IBaseErdVo> {
    return await this.baseErdService.generateBaseErd(baseId);
  }

  /**
   * Stage a native snapshot under base.publish, then atomically publish its pointer.
   * A failed copy leaves the previous published snapshot untouched.
   */
  async publishBase(baseId: string, publishBaseRo: IPublishBaseRo) {
    await this.assertBaseWritable(baseId);
    return this.audit.withOperation({ rootAction: BASE_PUBLISH_ACTION, resourceId: baseId }, () =>
      this.publishBaseInOperation(baseId, publishBaseRo)
    );
  }

  private async publishBaseInOperation(baseId: string, publishBaseRo: IPublishBaseRo) {
    const { title, description, cover, nodes, includeData } = publishBaseRo;
    // Stage a complete native snapshot before touching the currently published version.
    const snapshot = await this.createSnapshot(baseId, nodes, includeData);
    return withStagedTemplateSnapshot(
      this.prismaService,
      baseId,
      snapshot.baseId,
      this.cls.get('user.id'),
      async () => {
        const snapshotActiveNodeId = publishBaseRo.defaultActiveNodeId
          ? (snapshot.nodeIdMap[publishBaseRo.defaultActiveNodeId] ?? null)
          : null;
        const defaultUrl = await buildBaseNodeDefaultUrl(
          this.prismaService.txClient(),
          snapshot.baseId,
          snapshotActiveNodeId
        );
        const publishInfo = {
          nodes,
          includeData,
          defaultActiveNodeId: publishBaseRo.defaultActiveNodeId,
          snapshotActiveNodeId,
          defaultUrl,
        };
        if (cover) {
          const thumbnails = await this.cropTemplateCoverImage(cover);
          if (thumbnails?.lgThumbnailPath && thumbnails.smThumbnailPath) {
            cover.thumbnailPath = {
              lg: thumbnails.lgThumbnailPath,
              sm: thumbnails.smThumbnailPath,
            };
          }
        }

        let oldSnapshotBaseId: string | undefined;
        let republished = false;
        const result = await this.prismaService.$tx(
          async (prisma) => {
            await lockTemplateSnapshotSwap(prisma, baseId);
            const template = await prisma.template.findFirst({
              where: { baseId },
              select: { id: true, snapshot: true, version: true, history: true, slug: true },
            });
            let templateId: string;
            if (template) {
              if (template.snapshot) {
                const previousSnapshot = JSON.parse(template.snapshot);
                oldSnapshotBaseId = previousSnapshot.baseId;
              }
              await prisma.template.update({
                where: { id: template.id },
                data: {
                  name: title,
                  description,
                  cover: cover ? JSON.stringify(cover) : undefined,
                  snapshot: JSON.stringify({
                    baseId: snapshot.baseId,
                    snapshotTime: new Date().toISOString(),
                    spaceId: snapshot.spaceId,
                    name: snapshot.name,
                  }),
                  publishInfo,
                  ...(template.history
                    ? {}
                    : {
                        history: firstPublishHistory(
                          template.version
                        ) as unknown as Prisma.InputJsonValue,
                      }),
                  lastModifiedBy: this.cls.get('user.id'),
                },
              });
              templateId = template.id;
              republished = true;
              await ensureTemplateSlug(prisma, {
                id: templateId,
                name: title,
                slug: template.slug,
              });
              if (oldSnapshotBaseId) {
                await retireTemplateSnapshot(prisma, oldSnapshotBaseId, this.cls.get('user.id'));
              }
            } else {
              const template = await this.createTemplateBySnapshot(
                baseId,
                snapshot,
                publishBaseRo,
                publishInfo
              );
              templateId = template.id;
              await ensureTemplateSlug(prisma, { id: templateId, name: title, slug: null });
            }
            return {
              baseId: snapshot.baseId,
              defaultUrl,
              permalink: `/t/${templateId}`,
              templateId,
            };
          },
          { timeout: this.thresholdConfig.bigTransactionTimeout }
        );
        return { result, defaultUrl, oldSnapshotBaseId, republished };
      },
      (error) => this.logger.error(`Failed to retire staged snapshot ${snapshot.baseId}`, error)
    ).then(async ({ result, defaultUrl, oldSnapshotBaseId, republished }) => {
      await Promise.all([
        this.performanceCacheService.del(generateTemplatePermalinkCacheKey(result.templateId)),
        ...[baseId, snapshot.baseId, ...(oldSnapshotBaseId ? [oldSnapshotBaseId] : [])].map((id) =>
          this.performanceCacheService.del(generateTemplateCacheKeyByBaseId(id))
        ),
      ]);
      await this.audit.emitAtomic({
        action: BASE_PUBLISH_ACTION,
        resourceId: baseId,
        params: {
          baseId,
          templateId: result.templateId,
          snapshotBaseId: snapshot.baseId,
          title,
          includeData: includeData ?? true,
          ...(nodes ? { nodeCount: nodes.length } : {}),
          ...(republished ? { republished } : {}),
        },
      });
      return { baseId: result.baseId, defaultUrl, permalink: result.permalink };
    });
  }

  protected async createSnapshot(baseId: string, nodes?: string[], includeData?: boolean) {
    const prisma = this.prismaService.txClient();
    const { id: templateSpaceId } = await prisma.space.findFirstOrThrow({
      where: {
        isTemplate: true,
        deletedTime: null,
      },
      select: {
        id: true,
      },
    });
    const base = await prisma.base.findUniqueOrThrow({
      where: { id: baseId, deletedTime: null },
      select: {
        name: true,
      },
    });

    const {
      base: { id, spaceId, name },
      nodeIdMap,
      tableIdMap,
      fieldIdMap,
      viewIdMap,
      appIdMap,
      workflowIdMap,
      dashboardIdMap,
    } = await this.baseDuplicateV2Service.duplicateBase(
      {
        fromBaseId: baseId,
        spaceId: templateSpaceId,
        withRecords: includeData ?? true,
        // the snapshot keeps the source name; an unnamed source gets the placeholder
        name: baseDisplayName(base.name),
        nodes,
      },
      false,
      BaseDuplicateMode.CreateTemplate
    );

    return {
      baseId: id,
      spaceId,
      name: baseDisplayName(name),
      nodeIdMap,
      // Source-to-snapshot ids, for submission data that names resources of the project.
      idMaps: { tableIdMap, fieldIdMap, viewIdMap, appIdMap, workflowIdMap, dashboardIdMap },
    };
  }

  /**
   * Generate thumbnail for template cover image
   * Template only has one cover image, so we generate thumbnail synchronously (no queue needed)
   */
  protected async cropTemplateCoverImage(cover: {
    path: string;
    mimetype?: string;
    height?: number;
  }) {
    const { path, mimetype, height } = cover;

    // Only process images with height info
    if (!mimetype?.startsWith('image/') || !height) {
      return;
    }

    // Only generate thumbnail if the image is larger than the thumbnail size
    if (height <= ATTACHMENT_LG_THUMBNAIL_HEIGHT) {
      return;
    }

    try {
      const bucket = StorageAdapter.getBucket(UploadType.Template);
      const result = await this.attachmentsStorageService.cropTableImage(bucket, path, height);
      const { lgThumbnailPath, smThumbnailPath } = result;
      this.logger.log(`Template cover thumbnail generated for path: ${path}`);
      return {
        lgThumbnailPath,
        smThumbnailPath,
      };
    } catch (error) {
      // Log error but don't fail the publish operation
      this.logger.error(`Failed to generate template cover thumbnail: ${(error as Error).message}`);
    }
  }

  private async createTemplateBySnapshot(
    sourceBaseId: string,
    snapshot: {
      baseId: string;
      spaceId: string;
      name: string;
      nodeIdMap: Record<string, string>;
    },
    publishBaseRo: IPublishBaseRo,
    publishInfo: {
      nodes?: string[];
      includeData?: boolean;
      defaultActiveNodeId?: string | null;
      snapshotActiveNodeId: string | null;
      defaultUrl: string | null;
    }
  ) {
    const { title, description, cover } = publishBaseRo;
    const prisma = this.prismaService.txClient();
    const templateId = generateTemplateId();
    const { baseId, spaceId, name } = snapshot;

    const order = await this.prismaService.template.aggregate({
      _max: {
        order: true,
      },
    });

    const userId = this.cls.get('user.id');

    const finalOrder = isNumber(order._max.order) ? order._max.order + 1 : 1;

    return await prisma.template.create({
      data: {
        id: templateId,
        name: title,
        description,
        cover: cover ? JSON.stringify(cover) : undefined,
        createdBy: userId,
        order: finalOrder,
        isPublished: true,
        history: firstPublishHistory(1) as unknown as Prisma.InputJsonValue,
        baseId: sourceBaseId,
        snapshot: JSON.stringify({
          baseId: baseId,
          snapshotTime: new Date().toISOString(),
          spaceId,
          name,
        }),
        publishInfo,
      },
      select: {
        id: true,
      },
    });
  }
}
