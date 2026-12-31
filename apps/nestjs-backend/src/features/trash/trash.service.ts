/* eslint-disable sonarjs/no-duplicate-string */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { Action, FieldType, IFieldVo, IRecord } from '@teable/core';
import { getActionTriggerChannel, HttpErrorCode, IdPrefix, Role } from '@teable/core';
import type { DataPrismaService } from '@teable/db-data-prisma';
import { getMetaDatabaseUrl } from '@teable/db-data-prisma';
import { Prisma, PrismaService } from '@teable/db-main-prisma';
import type {
  IDeleteTrashQuery,
  IGetTrashItemRecordsQuery,
  IGetTrashItemRecordsVo,
  IRestoreFieldTrashStreamEvent,
  IResetTrashItemsRo,
  IRestoreTrashVo,
  IResourceMapVo,
  ITrashItemRecordVo,
  ITrashItemsRo,
  ITrashItemVo,
  ITrashRo,
  ITrashVo,
  V2Feature,
} from '@teable/openapi';
import { CollaboratorType, ResourceType, TableTrashType, TrashType } from '@teable/openapi';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  v2ShareDbTokens,
  type IShareDbPresencePublisher,
} from '@teable/v2-adapter-realtime-sharedb';
import {
  runOrderedTrashAction,
  fenceTrashBatch,
  RECORD_TRASH_MEMBER_SNAPSHOT,
  TrashAuthorizationLost,
  type TrashActionFence,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  ActorId,
  DELETED_RECORD_TRASH_MARKER_SNAPSHOT,
  RECORD_REMOVAL_REASON,
  RestoreFieldStreamCommand,
  RestoreRecordsStreamCommand,
  TableId,
  v2CoreTokens,
} from '@teable/v2-core';
import type {
  IUndoRedoStore,
  ICommandBus,
  RestoreFieldStreamResult,
  RestoreRecordInput,
  RestoreRecordsStreamResult,
  Table,
  TableQueryService,
} from '@teable/v2-core';
import { Knex } from 'knex';
import type { Kysely } from 'kysely';
import { chunk, keyBy } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException } from '../../custom.exception';
import { DistributedLockService } from '../../distributed-lock/distributed-lock.service';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { META_KNEX } from '../../global/knex';
import type { IPerformanceCacheStore } from '../../performance-cache';
import { PerformanceCacheService } from '../../performance-cache';
import { generateBaseNodeListCacheKey } from '../../performance-cache/generate-keys';
import type { IClsStore } from '../../types/cls';
import { baseDisplayName } from '../../utils/base-name';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { AuditScope } from '../audit/audit-scope';
import { PermissionService } from '../auth/permission.service';
import {
  type IUserOrganizationResolver,
  USER_ORGANIZATION_RESOLVER,
} from '../auth/user-organization-resolver';
import { BaseNodeService } from '../base-node/base-node.service';
import { PROJECT_NODE_LOCK_TTL_SECONDS, projectNodeLockName } from '../base-node/project-node-lock';
import { CanaryService, type IV2Decision } from '../canary/canary.service';
import { collaboratorHeldBy } from '../collaborator/collaborator-principals';
import { RecordCommentCleanupService } from '../comment/record-comment-cleanup.service';
import type { IFieldInstance } from '../field/model/factory';
import { createFieldInstanceByRaw } from '../field/model/factory';
import { CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN } from '../record/cross-base-link-access.service';
import {
  RecordRestoreNativeService,
  toV2RestoreRecord,
  type IRestorableRecordSnapshot,
} from '../record/open-api/record-restore-native.service';
import { SYMMETRIC_FIELD_PERMISSION_FORBIDDEN } from '../record/symmetric-field-permission.field-operation.plugin';
import type { IColdRemovalRow } from '../record-removal-cold/part-codec';
import type { IRemovalColdBoundary } from '../record-removal-cold/record-removal-cold-read.service';
import {
  decodeRemovalColdCursor,
  encodeRemovalColdCursor,
  RecordRemovalColdReadService,
} from '../record-removal-cold/record-removal-cold-read.service';
import { RecordRemovalColdStorageService } from '../record-removal-cold/record-removal-cold-storage.service';
import {
  isTombstonedAt,
  RecordRemovalTombstoneService,
} from '../record-removal-cold/record-removal-tombstone.service';
import {
  RESOURCE_DESCRIPTORS,
  ResourceLevel,
  ResourceScopeTarget,
  resourceDescriptorOf,
} from '../resource/resource-descriptor';
import { SpaceDataDbMigrationGuardService } from '../space/space-data-db-migration-guard.service';
import { SpaceService } from '../space/space.service';
import type { TrustedRetentionCapability } from '../table-lifecycle/trusted-retention-context.service';
import { TrustedRetentionContextService } from '../table-lifecycle/trusted-retention-context.service';
import { finishReadyUndo } from '../undo-redo/open-api/finish-ready-undo';
import {
  type IUndoRedoPermissionResolver,
  UNDO_REDO_PERMISSION_RESOLVER,
} from '../undo-redo/undo-redo-permission';
import { UserService } from '../user/user.service';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../v2/v2-execution-context.factory';
import { ViewOpenApiV2Service } from '../view/open-api/view-open-api-v2.service';
import { FieldTrashUndoCleanupService } from './cleanup/field-trash-undo-cleanup.service';
import { sweepUnderTableLease } from './cleanup/sweep-under-table-lease';
import {
  DELETE_EMPTIED_FIELD_TRASH_SQL,
  DELETE_FIELD_TRASH_RECORDS_SQL,
  FIELD_TRASH_GENERATION_SQL,
  FIELD_TRASH_RECORD_TABLE,
  FIELD_TRASH_RECORD_VALUES_KEY,
  FIELD_TRASH_UNDO_READS_KEY,
  FIELD_TRASH_UNDO_TYPE,
  fieldTrashRecordWritesEnabled,
  fieldTrashUndoHoldSeconds,
  HOLD_EMPTIED_FIELD_TRASH_SQL,
  MARK_EMPTIED_FIELD_REDO_SQL,
  SWEEP_HELD_FIELD_TRASH_SQL,
} from './field-trash-record';
import { recordTrashResetLockKey } from './record-trash-row';
import type { IRecordsRestoreHook } from './records-restore.hook';
import { RECORDS_RESTORE_HOOK } from './records-restore.hook';
import type {
  ITrashFlow,
  ITrashResourceHandler,
  ITrashResourceItem,
} from './resource/trash-resource-handler';
import { TrashResourceHandlerRegistry } from './resource/trash-resource-handler.registry';
import { resolveV2TrashRecordDisplayName } from './v2-trash-record-name';

// A single trash item can reference tens of thousands of resource ids (bulk record deletion),
// while postgres prepared statements accept at most 32767 bind variables per query.
const IN_CHUNK = 5000;
/** Rows of `table_trash` that are not entries of the trash: nothing lists or empties them. */
const HIDDEN_TABLE_TRASH_TYPES = ['deleteLinkRecovery', FIELD_TRASH_UNDO_TYPE];
/** Rejects such a row, so a restore by id answers as it does for an id it cannot find. */
const assertTableTrashEntry = <T extends { resourceType: string }>(row: T): T => {
  if (HIDDEN_TABLE_TRASH_TYPES.includes(row.resourceType)) {
    throw new Error(`Table trash row of type ${row.resourceType} is not an entry`);
  }
  return row;
};

// Table and link recovery snapshots share this store but are not table trash items.
const TABLE_TRASH_ITEM_TYPES = Object.values(TableTrashType);

// The list only previews the first few resources of each trash item (name resolution
// included); the full set is paged through the item records endpoint.
const TABLE_TRASH_RESOURCE_PREVIEW_LIMIT = 20;

// A member-backed preview only shows members whose snapshot already exists: a batch
// whose projection failed must not hide rows that later batches already projected. Page
// the deletion order in bounded chunks so one list page never scans a whole head.
const TABLE_TRASH_MEMBER_PREVIEW_PAGE = 200;
const TABLE_TRASH_MEMBER_PREVIEW_SCAN_LIMIT = 2000;

const TRASH_RECORD_DEFAULT_TAKE = 50;

// Emptying a base's or a table's trash; also the operation the purged items' own rows join.
const TRASH_RESET_ACTION = 'trash.reset';

// Hot-zone scan budget for LEGACY trash items (rows predating the operation_id column):
// the walk filters item membership app-side, so a busy table could make one page scan far
// more rows than it serves — cap the work and hand back a resume cursor instead.
const TRASH_HOT_SCAN_BATCH = 1000;
const TRASH_HOT_MAX_SCANNED = 5000;

// Exclusive (created_time, id) resume point for table trash and hot trash-item records.
// Record pages that reach cold storage switch to the cold reader's `rms1:` cursor.
const TRASH_HOT_CURSOR_PREFIX = 'rth1:';

const encodeTrashHotCursor = (k: Date, id: string): string =>
  TRASH_HOT_CURSOR_PREFIX +
  Buffer.from(JSON.stringify({ k: k.toISOString(), id })).toString('base64url');

const decodeTrashHotCursor = (cursor: string): { k: Date; id: string } | undefined => {
  if (!cursor.startsWith(TRASH_HOT_CURSOR_PREFIX)) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(cursor.slice(TRASH_HOT_CURSOR_PREFIX.length), 'base64url').toString()
    ) as { k: string; id: string };
    const k = new Date(payload.k);
    if (Number.isNaN(k.getTime()) || typeof payload.id !== 'string') return undefined;
    return { k, id: payload.id };
  } catch {
    return undefined;
  }
};

type ITrashRecordHotRow = {
  id: string;
  recordId: string;
  snapshot: string;
  createdTime: Date;
  createdBy: string;
  recordCreatedTime: Date | null;
  recordCreatedBy: string | null;
  recordLastModifiedTime: Date | null;
  recordLastModifiedBy: string | null;
};

const maxDefinedDate = (a?: Date, b?: Date): Date | undefined => {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
};

type IRestoreProgressInput = {
  phase: 'preparing' | 'restoring';
  batchIndex: number;
  totalCount?: number;
  processedCount?: number;
  restoredCount?: number;
  updatedCount?: number;
};

type IRestoreDoneInput = {
  totalCount?: number;
  restoredCount?: number;
  updatedCount?: number;
};

type IRestoreErrorInput = {
  phase: 'preparing' | 'restoring' | 'finalizing';
  message: string;
  batchIndex?: number;
  totalCount?: number;
  processedCount?: number;
  restoredCount?: number;
  updatedCount?: number;
  code?: string;
};

type IRestoreTrashStreamEvent =
  | (IRestoreProgressInput & {
      id: 'progress';
      resourceType: ResourceType;
      totalCount: number;
      processedCount: number;
      restoredCount: number;
      updatedCount: number;
    })
  | {
      id: 'done';
      resourceType: ResourceType;
      totalCount: number;
      restoredCount: number;
      updatedCount: number;
    }
  | (IRestoreErrorInput & {
      id: 'error';
      resourceType: ResourceType;
      batchIndex: number;
      totalCount: number;
      processedCount: number;
      restoredCount: number;
      updatedCount: number;
    });

type ITableTrashDelegate = {
  findMany<TArgs>(args: TArgs): Promise<
    Array<{
      id: string;
      tableId: string;
      resourceType: string;
      snapshot: string;
      createdBy: string;
      createdTime: Date;
    }>
  >;
  findUnique: DataPrismaService['tableTrash']['findUnique'];
  findFirst<TArgs>(args: TArgs): Promise<{
    id: string;
    resourceType: string;
    snapshot: string;
    createdTime: Date;
  } | null>;
  findUniqueOrThrow<TArgs>(args: TArgs): Promise<{
    tableId: string;
    resourceType: string;
    snapshot: string;
    createdTime: Date;
  }>;
  updateMany: DataPrismaService['tableTrash']['updateMany'];
  delete<TArgs>(args: TArgs): Promise<unknown>;
  deleteMany: DataPrismaService['tableTrash']['deleteMany'];
};

type IRecordTrashDelegate = {
  findMany<TArgs>(args: TArgs): Promise<
    Array<{
      id: string;
      recordId: string;
      snapshot: string;
      createdTime: Date;
      createdBy: string;
      recordCreatedTime: Date | null;
      recordCreatedBy: string | null;
      recordLastModifiedTime: Date | null;
      recordLastModifiedBy: string | null;
    }>
  >;
  deleteMany<TArgs>(args: TArgs): Promise<unknown>;
};

type ITrashDataPrisma = Pick<DataPrismaService, '$queryRaw' | '$executeRaw'> & {
  tableTrash: ITableTrashDelegate;
  recordTrash: IRecordTrashDelegate;
  attachmentsTable: Pick<DataPrismaService['attachmentsTable'], 'deleteMany'>;
  recordTrashMember: DataPrismaService['recordTrashMember'];
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>;
};

export type IGetTrashItemsOptions = {
  // Hide table-trash rows created before this instant (plan read window); rows are hidden,
  // never deleted.
  createdTimeAfter?: Date;
};

type IScopedTrashDataPrisma = ITrashDataPrisma & {
  txClient?: () => ITrashDataPrisma;
  $tx?: <T>(
    fn: (prisma: ITrashDataPrisma) => Promise<T>,
    options?: { timeout?: number }
  ) => Promise<T>;
  $transaction?: <T>(
    fn: (prisma: ITrashDataPrisma) => Promise<T>,
    options?: { timeout?: number }
  ) => Promise<T>;
};

/** The scopes browsing or emptying a project's trash always takes, whatever it holds. */
const BROWSE_TRASH_SCOPES: Action[] = Object.values(RESOURCE_DESCRIPTORS)
  .filter((descriptor) => descriptor.requiredToBrowseTrash)
  .map((descriptor) => descriptor.actions.delete);

/** The descriptor of a kind a project holds; undefined for a space, a project or an unknown type. */
const nodeDescriptorOf = (type: string) => {
  const descriptor = resourceDescriptorOf(type);
  return descriptor?.level === ResourceLevel.Node ? descriptor : undefined;
};

/** A field entry of the trash that a reset found and may remove. */
interface IEmptiedFieldTrashHead {
  id: string;
  generation: string;
  fieldIds: string[];
  undoReadsValues: boolean;
  valuesCopied: boolean;
  replayOperationId?: string;
}

const toId = ({ id }: { id: string }) => id;

@Injectable()
export class TrashService {
  private readonly logger = new Logger(TrashService.name);
  @Inject(AuditScope) protected readonly audit!: AuditScope;
  @Optional()
  @Inject(USER_ORGANIZATION_RESOLVER)
  private readonly userOrganization?: IUserOrganizationResolver;
  @Optional()
  @Inject(UNDO_REDO_PERMISSION_RESOLVER)
  private readonly replayPermission?: IUndoRedoPermissionResolver;
  @Optional()
  @Inject(TrashResourceHandlerRegistry)
  protected readonly resourceHandlers?: TrashResourceHandlerRegistry;
  @Optional()
  @Inject(DistributedLockService)
  private readonly distributedLockService?: DistributedLockService;
  @Inject(FieldTrashUndoCleanupService)
  private readonly fieldTrashUndoCleanup!: FieldTrashUndoCleanupService;
  @Inject(BaseNodeService) private readonly baseNodeService!: BaseNodeService;
  @Inject(ViewOpenApiV2Service) private readonly viewOpenApiV2Service!: ViewOpenApiV2Service;
  @Inject(TrustedRetentionContextService)
  private readonly trustedRetentionContextService!: TrustedRetentionContextService;
  @Optional()
  @Inject(RECORDS_RESTORE_HOOK)
  private readonly recordsRestoreHook?: IRecordsRestoreHook;

  constructor(
    protected readonly performanceCacheService: PerformanceCacheService<IPerformanceCacheStore>,
    protected readonly prismaService: PrismaService,
    protected readonly cls: ClsService<IClsStore>,
    protected readonly userService: UserService,
    protected readonly permissionService: PermissionService,
    protected readonly spaceService: SpaceService,
    protected readonly recordRestoreService: RecordRestoreNativeService,
    protected readonly v2ContainerService: V2ContainerService,
    protected readonly v2ExecutionContextFactory: V2ExecutionContextFactory,
    protected readonly canaryService: CanaryService,
    protected readonly dataDbClientManager: DataDbClientManager,
    protected readonly recordRemovalTombstoneService: RecordRemovalTombstoneService,
    protected readonly recordRemovalColdStorageService: RecordRemovalColdStorageService,
    protected readonly recordRemovalColdReadService: RecordRemovalColdReadService,
    protected readonly recordCommentCleanupService: RecordCommentCleanupService,
    @ThresholdConfig() protected readonly thresholdConfig: IThresholdConfig,
    @InjectModel(META_KNEX) protected readonly knex: Knex,
    @Optional()
    protected readonly spaceDataDbMigrationGuard?: SpaceDataDbMigrationGuardService
  ) {}

  private async assertSpaceWritable(spaceId: string) {
    await this.spaceDataDbMigrationGuard?.assertSpaceWritable(spaceId);
  }

  private async assertBaseWritable(baseId: string) {
    await this.spaceDataDbMigrationGuard?.assertBaseWritable(baseId);
  }

  private async assertTableWritable(tableId: string) {
    await this.spaceDataDbMigrationGuard?.assertTableWritable(tableId);
  }

  /**
   * The project a trash row belongs to. A resource trashed with its folder names the folder
   * as its parent, not the project.
   */
  protected async resolveTrashBaseId(parentId: string | null | undefined) {
    if (!parentId?.startsWith(IdPrefix.BaseNodeFolder)) return parentId ?? null;
    const folder = await this.prismaService.txClient().baseNodeFolder.findUnique({
      where: { id: parentId },
      select: { baseId: true },
    });
    return folder?.baseId ?? null;
  }

  /**
   * Whether the resource a trash row names is in use, not deleted: the row is then stale (its
   * resource restored meanwhile, or a folder delete stopped before deleting it). What a resource
   * itself says wins over its row: such a resource is never purged, and its row just goes.
   */
  protected async isTrashResourceLive(trash: { resourceType: string; resourceId: string }) {
    const live = await this.liveTrashResourceIds(trash.resourceType, [trash.resourceId]);
    return live.has(trash.resourceId);
  }

  /** isTrashResourceLive for many resources of one type, in one query. */
  protected async liveTrashResourceIds(
    resourceType: string,
    resourceIds: string[]
  ): Promise<Set<string>> {
    return (await this.trashHandlerOf(resourceType)?.findLiveIds(resourceIds)) ?? new Set();
  }

  /**
   * Whether a purge finds nothing to purge behind a trash row: its resource is in use (see
   * isTrashResourceLive) or already gone. The row just goes.
   */
  protected async isTrashRowStale(trash: { resourceType: string; resourceId: string }) {
    const stale = await this.staleTrashResourceIds(trash.resourceType, [trash.resourceId]);
    return stale.has(trash.resourceId);
  }

  /** isTrashRowStale for many resources of one type. */
  protected async staleTrashResourceIds(
    resourceType: string,
    resourceIds: string[]
  ): Promise<Set<string>> {
    const handler = this.trashHandlerOf(resourceType);
    if (!handler) return new Set();
    const live = await handler.findLiveIds(resourceIds);
    const existing = await handler.findExistingIds(resourceIds);
    return new Set(resourceIds.filter((id) => live.has(id) || !existing.has(id)));
  }

  /**
   * Restoring or purging what a project's trash holds takes the lock its folder deletes run under
   * (BaseNodeService.withFolderDeleteLock): neither lands in the middle of a folder delete, and a
   * restore and a purge of the same rows do not run into each other.
   */
  private async withProjectTrashLock<T>(
    trash: { resourceType: string; parentId: string | null } | null,
    task: () => Promise<T>
  ): Promise<T> {
    const baseId =
      trash && nodeDescriptorOf(trash.resourceType)
        ? await this.resolveTrashBaseId(trash.parentId)
        : null;
    return this.withProjectLock(baseId, task);
  }

  private async withProjectLock<T>(baseId: string | null, task: () => Promise<T>): Promise<T> {
    if (!baseId || !this.distributedLockService) return task();
    let result!: T;
    const ran = await this.distributedLockService.runExclusive(
      projectNodeLockName(baseId),
      PROJECT_NODE_LOCK_TTL_SECONDS,
      async () => {
        result = await task();
      }
    );
    if (!ran) {
      throw new CustomHttpException(
        `A folder delete or another trash operation in project ${baseId} is in progress`,
        HttpErrorCode.CONFLICT,
        { localization: { i18nKey: 'httpErrors.baseNode.projectBusy' } }
      );
    }
    return result;
  }

  private async assertTrashResourceWritable(
    resourceType: TrashType,
    resourceId: string,
    parentId?: string | null
  ) {
    const handler = this.trashHandlerOf(resourceType);
    switch (resourceDescriptorOf(resourceType)?.level) {
      case ResourceLevel.Space:
        return await this.assertSpaceWritable(resourceId);
      case ResourceLevel.Base:
        return await this.assertBaseWritable(resourceId);
      case ResourceLevel.Node: {
        const baseId =
          (await this.resolveTrashBaseId(parentId)) ?? (await handler?.findBaseId(resourceId));
        if (baseId) await this.assertBaseWritable(baseId);
        return;
      }
    }
  }

  /**
   * A purge is held by the project its resource lives in. Project purges used to leave the
   * resources already in their trash behind: when the project a trash row names is gone, the
   * resource's own project is checked instead, and the purge goes on if that is the one gone.
   */
  private async assertTrashResourcePurgeable(
    resourceType: TrashType,
    resourceId: string,
    parentId?: string | null
  ) {
    await this.assertTrashResourceWritable(resourceType, resourceId, parentId).catch(
      async (error) => {
        const notFound =
          error instanceof CustomHttpException && error.code === HttpErrorCode.NOT_FOUND;
        const ownBaseId = notFound
          ? await this.trashHandlerOf(resourceType)?.findBaseId(resourceId)
          : null;
        if (!ownBaseId) throw error;
        if (ownBaseId !== (await this.resolveTrashBaseId(parentId))) {
          await this.assertBaseWritable(ownBaseId);
        }
      }
    );
  }

  /** The handler of a kind; undefined for a type the edition does not know. */
  private trashHandlerOf(type: string): ITrashResourceHandler | undefined {
    return this.resourceHandlers?.get(type);
  }

  private trashHandlerOrThrow(type: string): ITrashResourceHandler {
    const handler = this.trashHandlerOf(type);
    if (handler) return handler;
    throw new CustomHttpException(`Invalid resource type ${type}`, HttpErrorCode.VALIDATION_ERROR, {
      localization: { i18nKey: 'httpErrors.trash.invalidResourceType' },
    });
  }

  /** The trash's own handling of one entry, lent to a kind whose entry brings others along. */
  private trashFlow(
    ignorePermissionCheck = false,
    retentionCapability?: TrustedRetentionCapability
  ): ITrashFlow {
    return {
      ignorePermissionCheck,
      isLive: (item) => this.isTrashResourceLive(item),
      restoreItem: async (item) => {
        await this.restoreResource(item);
        return Boolean(this.trashHandlerOf(item.resourceType)?.ownsRestoreTransaction?.());
      },
      purgeItem: (item) =>
        this.purgeContainedItem(item, ignorePermissionCheck, retentionCapability),
      describe: (item) => this.describeTrashItemSafely(item),
      auditPermanentDelete: (item, described) => this.auditTrashPermanentDelete(item, described),
    };
  }

  private getTrashDataPrismaExecutor(prisma: IScopedTrashDataPrisma): ITrashDataPrisma {
    return prisma.txClient?.() ?? prisma;
  }

  private async trashDataPrismaForTable(tableId: string): Promise<IScopedTrashDataPrisma> {
    return (await this.dataDbClientManager.dataPrismaForTable(tableId, {
      useTransaction: true,
    })) as IScopedTrashDataPrisma;
  }

  // Full-typed executor for the tombstone service (the narrow ITrashDataPrisma
  // view has no recordRemovalTombstone delegate); the tombstone table lives in
  // the same data db as record_trash.
  private async trashTombstoneClientForTable(tableId: string): Promise<DataPrismaService> {
    const prisma = (await this.dataDbClientManager.dataPrismaForTable(tableId, {
      useTransaction: true,
    })) as DataPrismaService;
    return (prisma.txClient?.() ?? prisma) as DataPrismaService;
  }

  private async trashDataPrismaTransactionForTable<T>(
    tableId: string,
    fn: (prisma: ITrashDataPrisma) => Promise<T>
  ): Promise<T> {
    const prisma = await this.trashDataPrismaForTable(tableId);

    if (prisma.$tx) {
      return await prisma.$tx(fn, {
        timeout: this.thresholdConfig.bigTransactionTimeout,
      });
    }

    if (prisma.$transaction) {
      return await prisma.$transaction(fn, {
        timeout: this.thresholdConfig.bigTransactionTimeout,
      });
    }

    return await fn(this.getTrashDataPrismaExecutor(prisma));
  }

  async getAuthorizedSpacesAndBases() {
    const userId = this.cls.get('user.id');
    const departmentIds = this.cls.get('organization.departments')?.map((d) => d.id);

    const collaborators = await this.prismaService.txClient().collaborator.findMany({
      where: {
        ...collaboratorHeldBy(userId, departmentIds),
        roleName: { in: [Role.Owner, Role.Creator] },
      },
      select: {
        resourceId: true,
        resourceType: true,
      },
    });

    const baseIds = new Set<string>();
    const spaceIds = new Set<string>();

    collaborators.forEach(({ resourceId, resourceType }) => {
      if (resourceType === CollaboratorType.Base) baseIds.add(resourceId);
      if (resourceType === CollaboratorType.Space) spaceIds.add(resourceId);
    });
    const bases = await this.prismaService.base.findMany({
      where: {
        NOT: { provisionState: 'pending', deletedTime: { not: null } },
        OR: [{ spaceId: { in: Array.from(spaceIds) } }, { id: { in: Array.from(baseIds) } }],
      },
      select: {
        id: true,
        name: true,
        spaceId: true,
        space: {
          select: {
            name: true,
          },
        },
      },
    });
    const spaces = await this.prismaService.space.findMany({
      where: { id: { in: Array.from(spaceIds) } },
      select: { id: true, name: true, avatar: true },
    });

    return {
      spaces,
      bases,
    };
  }

  async getTrash(trashRo: ITrashRo) {
    const { resourceType, spaceId } = trashRo;

    switch (resourceType) {
      case TrashType.Space:
        return await this.getSpaceTrash();
      case TrashType.Base:
        return await this.getBaseTrash(spaceId);
      default:
        throw new CustomHttpException(
          `Invalid resource type ${resourceType}`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.trash.invalidResourceType',
            },
          }
        );
    }
  }

  private async getSpaceTrash() {
    const { spaces } = await this.getAuthorizedSpacesAndBases();
    const spaceIds = spaces.map((space) => space.id);
    const spaceIdMap = keyBy(spaces, 'id');
    const list = await this.prismaService.trash.findMany({
      where: { resourceId: { in: spaceIds } },
      orderBy: { deletedTime: 'desc' },
    });
    const byodbBindings = await this.prismaService.spaceDataDbBinding.findMany({
      where: {
        spaceId: { in: list.map(({ resourceId }) => resourceId) },
        mode: 'byodb',
        dataDbConnectionId: { not: null },
      },
      select: { spaceId: true },
    });
    const byodbSpaceIds = new Set(byodbBindings.map(({ spaceId }) => spaceId));

    const trashItems: ITrashItemVo[] = [];
    const deletedBySet: Set<string> = new Set();
    const resourceMap: IResourceMapVo = {};

    list.forEach((item) => {
      const { id, resourceId, resourceType, deletedTime, deletedBy } = item;

      trashItems.push({
        id,
        resourceId,
        resourceType: resourceType as TrashType,
        deletedTime: deletedTime.toISOString(),
        deletedBy,
        isByodb: byodbSpaceIds.has(resourceId),
      });
      const { name, avatar } = spaceIdMap[resourceId];
      resourceMap[resourceId] = {
        id: resourceId,
        name,
        avatar: avatar ? getPublicFullStorageUrl(avatar) : null,
      };
      deletedBySet.add(deletedBy);
    });

    const userList = await this.userService.getUserInfoList(Array.from(deletedBySet));

    return {
      trashItems,
      resourceMap,
      userMap: keyBy(userList, 'id'),
      nextCursor: null,
    };
  }

  private async getBaseTrash(spaceId?: string) {
    const { bases } = await this.getAuthorizedSpacesAndBases();
    const authorizedBaseIds = bases.map((base) => base.id);
    const authorizedBaseSpaceIds = bases.map((base) => base.spaceId);
    const baseIdMap = keyBy(bases, 'id');

    const trashedSpaces = await this.prismaService.trash.findMany({
      where: {
        resourceType: TrashType.Space,
        resourceId: { in: authorizedBaseSpaceIds },
      },
      select: { resourceId: true },
    });
    const list = await this.prismaService.trash.findMany({
      where: {
        parentId: {
          notIn: trashedSpaces.map((space) => space.resourceId),
          in: spaceId ? [spaceId] : undefined,
        },
        resourceId: { in: authorizedBaseIds },
        resourceType: TrashType.Base,
      },
      orderBy: [{ deletedTime: 'desc' }, { id: 'desc' }],
    });

    const trashItems: ITrashItemVo[] = [];
    const deletedBySet: Set<string> = new Set();
    const resourceMap: IResourceMapVo = {};

    list.forEach((item) => {
      const { id, resourceId, resourceType, deletedTime, deletedBy } = item;

      trashItems.push({
        id,
        resourceId,
        resourceType: resourceType as TrashType,
        deletedTime: deletedTime.toISOString(),
        deletedBy,
      });
      deletedBySet.add(deletedBy);

      const baseInfo = baseIdMap[resourceId];
      resourceMap[resourceId] = {
        id: resourceId,
        spaceId: baseInfo.spaceId,
        name: baseDisplayName(baseInfo.name),
      };
      resourceMap[baseInfo.spaceId] = {
        id: baseInfo.spaceId,
        name: baseInfo.space.name,
      };
    });
    const userList = await this.userService.getUserInfoList(Array.from(deletedBySet));

    return {
      trashItems,
      resourceMap,
      userMap: keyBy(userList, 'id'),
      nextCursor: null,
    };
  }

  async getTrashItems(
    trashItemsRo: ITrashItemsRo,
    options?: IGetTrashItemsOptions
  ): Promise<ITrashVo> {
    const { resourceType } = trashItemsRo;

    switch (resourceType) {
      case TrashType.Base:
        return await this.getBaseTrashItems(trashItemsRo);
      case TrashType.Table:
        return await this.getTableTrashItems(trashItemsRo, options);
      case TrashType.Folder:
        return await this.getFolderTrashItems(trashItemsRo);
      default:
        throw new CustomHttpException(
          `Invalid resource type ${resourceType}`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.trash.invalidResourceType',
            },
          }
        );
    }
  }

  private async getV2TableDomain(tableId: string): Promise<Table | null> {
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      return null;
    }

    try {
      const container = await this.v2ContainerService.getContainerForTable(tableId);
      const tableQueryService = container.resolve<TableQueryService>(
        v2CoreTokens.tableQueryService
      );
      const queryContext = await this.v2ExecutionContextFactory.createContext(container);
      const tableResult = await tableQueryService.getById(queryContext, tableIdResult.value);

      return tableResult.isOk() ? tableResult.value : null;
    } catch {
      return null;
    }
  }

  private async getRecordTrashResourceMap(
    tableId: string,
    recordList: Array<{ recordId: string; snapshot: string }>
  ): Promise<IResourceMapVo> {
    const cache = { loaded: false, table: null as Table | null };
    const resourceMap: IResourceMapVo = {};

    for (const { recordId, snapshot } of recordList) {
      if (snapshot === DELETED_RECORD_TRASH_MARKER_SNAPSHOT) {
        continue;
      }

      const parsedSnapshot = JSON.parse(snapshot) as {
        id?: string;
        name?: string;
        fields?: Record<string, unknown>;
      };

      const name = await this.resolveRecordTrashName(tableId, recordId, parsedSnapshot, cache);
      resourceMap[recordId] = { id: recordId, name };
    }

    return resourceMap;
  }

  private async getCachedV2Table(
    tableId: string,
    cache: { loaded: boolean; table: Table | null }
  ): Promise<Table | null> {
    if (!cache.loaded) {
      cache.table = await this.getV2TableDomain(tableId);
      cache.loaded = true;
    }

    return cache.table;
  }

  private async resolveRecordTrashName(
    tableId: string,
    recordId: string,
    parsedSnapshot: { id?: string; name?: string; fields?: Record<string, unknown> },
    cache: { loaded: boolean; table: Table | null }
  ): Promise<string> {
    const snapshotName = typeof parsedSnapshot.name === 'string' ? parsedSnapshot.name.trim() : '';
    if (snapshotName) {
      return snapshotName;
    }

    if (
      parsedSnapshot.fields == null ||
      typeof parsedSnapshot.fields !== 'object' ||
      Array.isArray(parsedSnapshot.fields)
    ) {
      return '';
    }

    const table = await this.getCachedV2Table(tableId, cache);
    if (!table) {
      return '';
    }

    const nameResult = resolveV2TrashRecordDisplayName(table, {
      id: parsedSnapshot.id ?? recordId,
      fields: parsedSnapshot.fields,
    });

    return nameResult.isOk() ? (nameResult.value ?? '') : '';
  }

  async getResourceMapByIds(
    resourceType: TableTrashType,
    resourceIds: string[],
    tableId: string
  ): Promise<IResourceMapVo> {
    switch (resourceType) {
      case TableTrashType.View: {
        const views = (
          await Promise.all(
            chunk(resourceIds, IN_CHUNK).map((ids) =>
              this.prismaService.view.findMany({
                where: { id: { in: ids }, deletedTime: { not: null } },
                select: {
                  id: true,
                  name: true,
                  type: true,
                },
              })
            )
          )
        ).flat();
        return keyBy(views, 'id');
      }
      case TableTrashType.Field: {
        const fields = (
          await Promise.all(
            chunk(resourceIds, IN_CHUNK).map((ids) =>
              this.prismaService.field.findMany({
                where: { tableId, id: { in: ids }, deletedTime: { not: null } },
                select: {
                  id: true,
                  name: true,
                  type: true,
                  options: true,
                  isLookup: true,
                  isConditionalLookup: true,
                },
              })
            )
          )
        ).flat();
        return fields.reduce((acc, { id, name, type, options, isLookup, isConditionalLookup }) => {
          acc[id] = {
            id,
            name,
            type: type as FieldType,
            options: options ? JSON.parse(options) : undefined,
            isLookup,
            isConditionalLookup,
          };
          return acc;
        }, {} as IResourceMapVo);
      }
      case TableTrashType.Record: {
        const dataPrisma = this.getTrashDataPrismaExecutor(
          await this.trashDataPrismaForTable(tableId)
        );
        const recordList = (
          await Promise.all(
            chunk(resourceIds, IN_CHUNK).map((ids) =>
              dataPrisma.recordTrash.findMany({
                where: { tableId, recordId: { in: ids }, reason: RECORD_REMOVAL_REASON.Deleted },
                select: {
                  recordId: true,
                  snapshot: true,
                },
              })
            )
          )
        ).flat();

        return await this.getRecordTrashResourceMap(tableId, recordList);
      }
      default:
        throw new CustomHttpException(
          `Invalid resource type ${resourceType}`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.trash.invalidResourceType',
            },
          }
        );
    }
  }

  // Member-backed heads keep only ids in record_trash_member, and projection writes their
  // snapshots batch by batch. Preview only ids that already have a snapshot from this
  // deletion, in deletion order, so a failed or never-run batch cannot hide the rows other
  // batches projected, and stale snapshots from an earlier delete cannot expose the item.
  private async projectRecordMemberPreview(
    dataPrisma: ITrashDataPrisma,
    tableId: string,
    operationId: string
  ): Promise<string[]> {
    // record_trash rows carry the creating command's operation id, which the head may
    // store with an 'opr' prefix. Match both spellings, like the projection lock does.
    const operationIds = operationId.startsWith('opr')
      ? [operationId, operationId.slice(3)]
      : [operationId];
    const preview: string[] = [];
    let skip = 0;
    while (
      preview.length < TABLE_TRASH_RESOURCE_PREVIEW_LIMIT &&
      skip < TABLE_TRASH_MEMBER_PREVIEW_SCAN_LIMIT
    ) {
      const members = await dataPrisma.recordTrashMember.findMany({
        where: { operationId },
        select: { recordId: true },
        orderBy: [{ createdTime: 'asc' }, { recordId: 'asc' }],
        skip,
        take: TABLE_TRASH_MEMBER_PREVIEW_PAGE,
      });
      if (members.length === 0) {
        break;
      }
      skip += members.length;
      const memberIds = members.map((member) => member.recordId);
      const projected = new Set(
        (
          await dataPrisma.recordTrash.findMany({
            where: {
              tableId,
              recordId: { in: memberIds },
              reason: RECORD_REMOVAL_REASON.Deleted,
              operationId: { in: operationIds },
            },
            select: { recordId: true, snapshot: true },
          })
        )
          // The list's name map skips deleted markers, so the preview must too.
          .filter((row) => row.snapshot !== DELETED_RECORD_TRASH_MARKER_SNAPSHOT)
          .map((row) => row.recordId)
      );
      preview.push(...memberIds.filter((recordId) => projected.has(recordId)));
    }
    if (preview.length > 0) {
      return preview.slice(0, TABLE_TRASH_RESOURCE_PREVIEW_LIMIT);
    }

    // Nothing projected within the scan bound. If any member of this deletion has a
    // snapshot, list the earliest projected members instead of hiding restorable rows.
    // Eligibility is applied in the query, and members are ordered before the limit so
    // ineligible rows cannot fill the preview.
    const projectedIds = Array.from(
      new Set(
        (
          await dataPrisma.recordTrash.findMany({
            where: {
              tableId,
              reason: RECORD_REMOVAL_REASON.Deleted,
              operationId: { in: operationIds },
              snapshot: { not: DELETED_RECORD_TRASH_MARKER_SNAPSHOT },
            },
            select: { recordId: true },
          })
        ).map(({ recordId }) => recordId)
      )
    );
    if (projectedIds.length === 0) {
      return [];
    }
    // Keep every stage inside the bind-parameter budget: order each chunk in the
    // database, keep its top rows, and repeat on the merged candidates.
    let candidateIds = projectedIds;
    while (candidateIds.length > IN_CHUNK) {
      const ranked = await Promise.all(
        chunk(candidateIds, IN_CHUNK).map((chunkIds) =>
          dataPrisma.recordTrashMember.findMany({
            where: { operationId, recordId: { in: chunkIds } },
            select: { recordId: true },
            orderBy: [{ createdTime: 'asc' }, { recordId: 'asc' }],
            take: TABLE_TRASH_RESOURCE_PREVIEW_LIMIT,
          })
        )
      );
      candidateIds = Array.from(new Set(ranked.flat().map(({ recordId }) => recordId)));
    }
    if (candidateIds.length === 0) {
      return [];
    }
    // Re-read the candidates so the database applies the same ordering and collation.
    const ordered = await dataPrisma.recordTrashMember.findMany({
      where: { operationId, recordId: { in: candidateIds } },
      select: { recordId: true },
      orderBy: [{ createdTime: 'asc' }, { recordId: 'asc' }],
      take: TABLE_TRASH_RESOURCE_PREVIEW_LIMIT,
    });
    return ordered.map(({ recordId }) => recordId);
  }

  async getTableTrashItems(
    trashItemsRo: ITrashItemsRo,
    options?: IGetTrashItemsOptions
  ): Promise<ITrashVo> {
    const {
      resourceId: tableId,
      cursor,
      pageSize = 20,
      resourceTypes,
      deletedBy,
      deletedTimeStart,
      deletedTimeEnd,
    } = trashItemsRo;
    const accessTokenId = this.cls.get('accessTokenId');
    let nextCursor: typeof cursor | undefined = undefined;

    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_read'],
      accessTokenId,
      true
    );

    // Plan read window (EE) and the user's deleted-time filter combine to the later bound;
    // rows outside the window stay stored but are hidden from the list.
    const createdTimeGte = maxDefinedDate(
      options?.createdTimeAfter,
      deletedTimeStart ? new Date(deletedTimeStart) : undefined
    );
    const createdTimeLte = deletedTimeEnd ? new Date(deletedTimeEnd) : undefined;

    const dataPrisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    const position = cursor ? decodeTrashHotCursor(cursor) : undefined;
    const list = await dataPrisma.tableTrash.findMany({
      where: {
        tableId,
        resourceType: { in: resourceTypes?.length ? resourceTypes : TABLE_TRASH_ITEM_TYPES },
        ...(position
          ? {
              OR: [
                { createdTime: { lt: position.k } },
                { createdTime: position.k, id: { lt: position.id } },
              ],
            }
          : {}),
        ...(deletedBy?.length ? { createdBy: { in: deletedBy } } : {}),
        ...(createdTimeGte || createdTimeLte
          ? {
              createdTime: {
                ...(createdTimeGte ? { gte: createdTimeGte } : {}),
                ...(createdTimeLte ? { lte: createdTimeLte } : {}),
              },
            }
          : {}),
      },
      select: {
        id: true,
        snapshot: true,
        resourceType: true,
        createdBy: true,
        createdTime: true,
      },
      take: pageSize + 1,
      cursor: cursor && !position ? { id: cursor } : undefined,
      orderBy: [{ createdTime: 'desc' }, { id: 'desc' }],
    });

    if (list.length > pageSize) {
      list.pop();
      const last = list[list.length - 1]!;
      nextCursor = encodeTrashHotCursor(last.createdTime, last.id);
    }

    const deletedResourceMap: Record<
      TableTrashType.View | TableTrashType.Field | TableTrashType.Record,
      string[]
    > = {
      [TableTrashType.View]: [],
      [TableTrashType.Field]: [],
      [TableTrashType.Record]: [],
    };
    const deletedBySet: Set<string> = new Set();
    const fieldIds = new Set<string>();
    const parsedItems = list.map((item) => {
      const parsedSnapshot = JSON.parse(item.snapshot);
      const resourceType = item.resourceType as TableTrashType;
      const resourceIds: string[] =
        resourceType === TableTrashType.Field
          ? (parsedSnapshot.fields as IFieldVo[]).map(({ id }) => id)
          : parsedSnapshot;
      if (resourceType === TableTrashType.Field) {
        for (const id of resourceIds) fieldIds.add(id);
      }
      return { item, resourceType, resourceIds };
    });
    // Resolve membership before truncating a legacy batch. Only visible fields need full metadata.
    const tombstones = new Set<string>();
    for (const ids of chunk([...fieldIds], IN_CHUNK)) {
      const fields = await this.prismaService.field.findMany({
        where: { tableId, id: { in: ids }, deletedTime: { not: null } },
        select: { id: true },
      });
      for (const { id } of fields) tombstones.add(id);
    }
    const trashItems = (
      await Promise.all(
        parsedItems.map(async ({ item, resourceType, resourceIds }) => {
          const { id, snapshot, createdBy, createdTime } = item;

          if (resourceType === TableTrashType.Field) {
            const ids = resourceIds.filter((fieldId) => tombstones.has(fieldId));
            if (!ids.length) return [];
            deletedBySet.add(createdBy);
            const previewIds = ids.slice(0, TABLE_TRASH_RESOURCE_PREVIEW_LIMIT);
            deletedResourceMap[resourceType].push(...previewIds);
            return [
              {
                id,
                resourceType,
                deletedTime: createdTime.toISOString(),
                deletedBy: createdBy,
                resourceIds: previewIds,
                totalResourceCount: ids.length,
              },
            ];
          }

          deletedBySet.add(createdBy);
          const memberBacked =
            resourceType === TableTrashType.Record && snapshot === RECORD_TRASH_MEMBER_SNAPSHOT;
          const [previewResourceIds, totalResourceCount] = memberBacked
            ? await Promise.all([
                this.projectRecordMemberPreview(dataPrisma, tableId, id),
                dataPrisma.recordTrashMember.count({ where: { operationId: id } }),
              ])
            : ([
                resourceIds.slice(0, TABLE_TRASH_RESOURCE_PREVIEW_LIMIT),
                resourceIds.length,
              ] as const);
          deletedResourceMap[resourceType].push(...previewResourceIds);

          return [
            {
              id,
              resourceType,
              deletedTime: createdTime.toISOString(),
              deletedBy: createdBy,
              resourceIds: previewResourceIds,
              totalResourceCount,
            },
          ];
        })
      )
    ).flat();

    const resourceMap: IResourceMapVo = {};

    for (const [type, ids] of Object.entries(deletedResourceMap)) {
      if (ids.length > 0) {
        const resources = await this.getResourceMapByIds(type as TableTrashType, ids, tableId);
        Object.assign(resourceMap, resources);
      }
    }

    const userList = await this.userService.getUserInfoList(Array.from(deletedBySet));
    // Older deletes could commit the index before the snapshots. Only show previews
    // with real snapshots. Member previews already exclude missing snapshots.
    const readyTrashItems = trashItems.filter((item) => {
      if (item.resourceType !== TableTrashType.Record) {
        return true;
      }
      return (
        item.resourceIds.length > 0 &&
        item.resourceIds.every((resourceId) => resourceMap[resourceId] != null)
      );
    });

    return {
      trashItems: readyTrashItems,
      resourceMap,
      userMap: keyBy(userList, 'id'),
      nextCursor,
    };
  }

  async getTableTrashItemRecords(
    trashId: string,
    query: IGetTrashItemRecordsQuery,
    options?: IGetTrashItemsOptions
  ): Promise<IGetTrashItemRecordsVo> {
    const { tableId, cursor, take = TRASH_RECORD_DEFAULT_TAKE } = query;
    const accessTokenId = this.cls.get('accessTokenId');

    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_read'],
      accessTokenId,
      true
    );

    const dataPrisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    const [trashItem, fieldInstances] = await Promise.all([
      this.loadRecordTrashItem(dataPrisma, trashId, tableId, options),
      this.prismaService
        .txClient()
        .field.findMany({ where: { tableId, deletedTime: null } })
        .then((fields) => fields.map(createFieldInstanceByRaw)),
    ]);

    const legacyIds =
      trashItem.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT
        ? undefined
        : new Set(JSON.parse(trashItem.snapshot) as string[]);
    const candidateMembers = legacyIds
      ? undefined
      : async (ids: string[]) => {
          const members = await dataPrisma.recordTrashMember.findMany({
            where: { operationId: trashId, recordId: { in: ids } },
            select: { recordId: true },
          });
          return new Set(members.map((row) => row.recordId));
        };

    // Dual-zone cursor, mirroring the archive list merge: while pages come from PG the
    // cursor is the rth1: keyset form; once a page is served (even partially) from cold
    // parts it becomes the cold reader's rms1: cursor, which skips PG entirely.
    const coldCursor = cursor ? decodeRemovalColdCursor(cursor) : undefined;
    const hotCursor = cursor && !coldCursor ? decodeTrashHotCursor(cursor) : undefined;
    if (cursor && !coldCursor && !hotCursor) {
      throw new CustomHttpException('Invalid trash records cursor', HttpErrorCode.VALIDATION_ERROR);
    }

    let hotRows: ITrashRecordHotRow[] = [];
    let nextCursor: string | null = null;
    let boundary: IRemovalColdBoundary | undefined = coldCursor?.boundary;
    let fillFromCold = Boolean(coldCursor);
    if (!coldCursor) {
      const hot = await this.collectHotTrashItemRecords({
        dataPrisma,
        trashId,
        tableId,
        itemCreatedTime: trashItem.createdTime,
        legacyIds,
        candidateMembers,
        query,
        take,
        hotCursor,
      });
      hotRows = hot.rows;
      if (hot.nextCursor) {
        nextCursor = hot.nextCursor;
      } else {
        fillFromCold = true;
        boundary = hot.boundary;
      }
    }

    let coldRows: IColdRemovalRow[] = [];
    if (fillFromCold) {
      ({ coldRows, nextCursor } = await this.fillTrashItemColdPage({
        tableId,
        legacyIds,
        candidateMembers,
        trashId,
        itemCreatedTime: trashItem.createdTime,
        query,
        pageSize: take,
        hotRows,
        boundary,
      }));
    }

    const items = hotRows.map((row) => this.buildTrashItemRecordVo(row, fieldInstances));
    // cold rows are already predicate-filtered and ordered after the PG zone; their
    // time dims are the flusher's canonical ISO strings
    for (const row of coldRows) {
      items.push({
        id: row.id,
        recordId: row.recordId,
        record: this.normalizeTrashRecordSnapshot(
          fieldInstances,
          JSON.parse(row.snapshot) as IRecord
        ),
        deletedTime: row.removedTime,
        deletedBy: row.removedBy,
        recordCreatedTime: row.recordCreatedTime ?? null,
        recordCreatedBy: row.recordCreatedBy ?? null,
        recordLastModifiedTime: row.recordLastModifiedTime ?? null,
        recordLastModifiedBy: row.recordLastModifiedBy ?? null,
      });
    }

    const userList = await this.userService.getUserInfoList(
      Array.from(this.collectTrashRecordUserIds(items))
    );

    return {
      items,
      userMap: keyBy(userList, 'id'),
      nextCursor,
    };
  }

  // Hot (PG) zone of one trash-item records page, keyset-ordered by
  // (created_time DESC, id DESC). Items whose rows carry operation_id read straight off
  // the operation-scoped partial index; LEGACY items (rows predating the column) walk the
  // table's deleted timeline and filter item membership app-side under a scan budget.
  // Latest-wins per record id holds within one request via `servedRecordIds`; a duplicate
  // pair split across pages can only exist in the transient window between a restore and
  // its row cleanup — the same accepted edge the pre-merge implementation carried.
  private async collectHotTrashItemRecords(params: {
    dataPrisma: ITrashDataPrisma;
    trashId: string;
    tableId: string;
    itemCreatedTime: Date;
    legacyIds?: Set<string>;
    candidateMembers?: (ids: string[]) => Promise<Set<string>>;
    query: IGetTrashItemRecordsQuery;
    take: number;
    hotCursor?: { k: Date; id: string };
  }): Promise<{
    rows: ITrashRecordHotRow[];
    nextCursor: string | null;
    boundary?: IRemovalColdBoundary;
  }> {
    const {
      dataPrisma,
      trashId,
      tableId,
      itemCreatedTime,
      legacyIds,
      candidateMembers,
      query,
      take,
    } = params;
    const probe = await dataPrisma.recordTrash.findMany({
      where: { tableId, operationId: trashId, reason: RECORD_REMOVAL_REASON.Deleted },
      select: { id: true },
      take: 1,
    });
    const usesOperationId = !legacyIds || probe.length > 0;
    const filters = this.buildTrashRecordSnapshotFilters(query);

    const rows: ITrashRecordHotRow[] = [];
    const servedRecordIds = new Set<string>();
    let position = params.hotCursor;
    let scanned = 0;
    let exhausted = false;

    while (rows.length <= take && !exhausted && scanned < TRASH_HOT_MAX_SCANNED) {
      const batchTake = usesOperationId ? take + 1 - rows.length : TRASH_HOT_SCAN_BATCH;
      const batch = (await dataPrisma.recordTrash.findMany({
        where: {
          tableId,
          reason: RECORD_REMOVAL_REASON.Deleted,
          ...(usesOperationId ? { operationId: trashId } : {}),
          ...filters,
          ...this.buildHotTrashKeysetWhere(itemCreatedTime, position),
        },
        select: {
          id: true,
          recordId: true,
          snapshot: true,
          createdTime: true,
          createdBy: true,
          recordCreatedTime: true,
          recordCreatedBy: true,
          recordLastModifiedTime: true,
          recordLastModifiedBy: true,
        },
        orderBy: [{ createdTime: 'desc' }, { id: 'desc' }],
        take: batchTake,
      })) as ITrashRecordHotRow[];

      scanned += batch.length;
      if (batch.length) {
        const idSet = legacyIds ?? (await candidateMembers!(batch.map((row) => row.recordId)));
        this.collectHotTrashBatch({ batch, take, idSet, servedRecordIds, rows });
      }
      if (batch.length < batchTake) {
        exhausted = true;
      } else {
        const last = batch[batch.length - 1];
        position = { k: last.createdTime, id: last.id };
      }
    }

    return this.resolveHotTrashPageOutcome({
      rows,
      take,
      exhausted,
      position,
      hotCursor: params.hotCursor,
    });
  }

  // Keyset predicate of the hot walk: an exclusive (created_time, id) resume point, or —
  // from the top — only snapshots that belong to this trash item, not rows written by a
  // later delete of the same record ids.
  private buildHotTrashKeysetWhere(itemCreatedTime: Date, position?: { k: Date; id: string }) {
    return position
      ? {
          OR: [
            { createdTime: { lt: position.k } },
            { createdTime: position.k, id: { lt: position.id } },
          ],
        }
      : { createdTime: { lte: itemCreatedTime } };
  }

  private collectHotTrashBatch(params: {
    batch: ITrashRecordHotRow[];
    take: number;
    idSet: Set<string>;
    servedRecordIds: Set<string>;
    rows: ITrashRecordHotRow[];
  }): void {
    const { batch, take, idSet, servedRecordIds, rows } = params;
    for (const row of batch) {
      if (rows.length > take) return;
      if (!idSet.has(row.recordId) || servedRecordIds.has(row.recordId)) continue;
      servedRecordIds.add(row.recordId);
      rows.push(row);
    }
  }

  private resolveHotTrashPageOutcome(params: {
    rows: ITrashRecordHotRow[];
    take: number;
    exhausted: boolean;
    position?: { k: Date; id: string };
    hotCursor?: { k: Date; id: string };
  }): { rows: ITrashRecordHotRow[]; nextCursor: string | null; boundary?: IRemovalColdBoundary } {
    const { rows, take, exhausted, position, hotCursor } = params;
    if (rows.length > take) {
      rows.pop();
      const last = rows[rows.length - 1];
      return { rows, nextCursor: encodeTrashHotCursor(last.createdTime, last.id) };
    }
    if (!exhausted) {
      // scan budget hit before the page filled: a partial page with a resume point at
      // the last scanned row — every request makes progress
      return {
        rows,
        nextCursor: position ? encodeTrashHotCursor(position.k, position.id) : null,
      };
    }
    // hot zone exhausted: cold continues strictly after the last served row (or the
    // incoming resume point when this request served nothing)
    const lastServed = rows[rows.length - 1];
    const boundary = lastServed
      ? { k: lastServed.createdTime.toISOString(), id: lastServed.id }
      : hotCursor
        ? { k: hotCursor.k.toISOString(), id: hotCursor.id }
        : undefined;
    return { rows, nextCursor: null, boundary };
  }

  // Cold continuation of one trash-item records page: shortfall fill from the deleted/
  // parts (or the seam cursor when PG filled the page exactly) plus the S3 degradation
  // rule, mirroring the archive list merge.
  private async fillTrashItemColdPage(params: {
    tableId: string;
    legacyIds?: Set<string>;
    candidateMembers?: (ids: string[]) => Promise<Set<string>>;
    trashId: string;
    itemCreatedTime: Date;
    query: IGetTrashItemRecordsQuery;
    pageSize: number;
    hotRows: ITrashRecordHotRow[];
    boundary?: IRemovalColdBoundary;
  }): Promise<{ coldRows: IColdRemovalRow[]; nextCursor: string | null }> {
    const {
      tableId,
      legacyIds,
      candidateMembers,
      trashId,
      itemCreatedTime,
      query,
      pageSize,
      hotRows,
      boundary,
    } = params;
    const shortfall = pageSize - hotRows.length;
    // seeded with the hot page ids: rows already sunk to parts but not yet deleted from
    // the buffer exist in both stores and must not be served twice
    const seenIds = new Set(hotRows.map((row) => row.id));
    try {
      if (shortfall <= 0) {
        // hot rows filled the page exactly: hand out a seam cursor instead of probing S3
        // now — the next request serves the (possibly empty) cold tail
        return { coldRows: [], nextCursor: encodeRemovalColdCursor(boundary) };
      }
      const tombstoneClient = await this.trashTombstoneClientForTable(tableId);
      const cold = await this.recordRemovalColdReadService.collectArchivedRows({
        tableId,
        reason: RECORD_REMOVAL_REASON.Deleted,
        limit: shortfall,
        orderBy: 'removedTime',
        direction: 'desc',
        boundary,
        filters: {
          // rows of this item share the item's delete instant; later re-deletes of the
          // same record ids carry newer removedTimes and stay out
          removedTimeEnd: itemCreatedTime.toISOString(),
          recordCreatedBys: query.recordCreatedBy,
          recordCreatedTimeStart: query.recordCreatedTimeStart,
          recordCreatedTimeEnd: query.recordCreatedTimeEnd,
        },
        // item membership: rows of other delete operations in the same month do not
        // count toward the page
        rowPredicate: legacyIds
          ? (row) => legacyIds.has(row.recordId)
          : (row) => row.operationId === trashId,
        filterCandidateIds: candidateMembers,
        filterCandidateRows: async (rows) => {
          const marks = await this.recordRemovalTombstoneService.loadTombstonedRecordIds(
            tombstoneClient,
            tableId,
            tombstoneClient,
            rows.map((row) => row.recordId)
          );
          return rows.filter(
            (row) => !isTombstonedAt(marks, row.recordId, row.removedTime, row.operationId)
          );
        },
        seenIds,
      });
      return { coldRows: cold.rows, nextCursor: cold.nextCursor };
    } catch (error) {
      // an S3 outage/timeout must not take the hot rows down with it: degrade to the hot
      // rows plus a retryable cold cursor pinned at the boundary. Only an entirely empty
      // response propagates the failure, mirroring the archive merge.
      if (!(error instanceof ServiceUnavailableException) || hotRows.length === 0) {
        throw error;
      }
      return { coldRows: [], nextCursor: encodeRemovalColdCursor(boundary) };
    }
  }

  // Cold fallback for a trash-item restore: ids with no PG snapshot row may have sunk
  // past the flush horizon. Latest cold row per id, tombstone-filtered, and bounded to
  // rows belonging to THIS item (removedTime <= the item's delete instant) — a record
  // individually restored and re-deleted later owns a newer cold row that must stay
  // untouched. The read service throws ServiceUnavailable past its S3 budget and that
  // propagates deliberately: restore stays all-or-nothing per request (a partial scan
  // could restore a stale snapshot); retries progress through the part byte cache.
  private async lookupColdTrashRows(
    tableId: string,
    recordIds: string[],
    itemCreatedTime: Date,
    operationId?: string
  ): Promise<IColdRemovalRow[]> {
    const client = await this.trashTombstoneClientForTable(tableId);
    const tombstones = await this.recordRemovalTombstoneService.loadTombstonedRecordIds(
      client,
      tableId,
      client,
      recordIds
    );
    const found = await this.recordRemovalColdReadService.lookupArchivedRowsByRecordIds({
      tableId,
      reason: RECORD_REMOVAL_REASON.Deleted,
      recordIds,
      isTombstoned: (id, time, operation) => isTombstonedAt(tombstones, id, time, operation),
    });
    const itemTimeIso = itemCreatedTime.toISOString();
    return [...found.values()].filter(
      (row) => row.removedTime <= itemTimeIso && (!operationId || row.operationId === operationId)
    );
  }

  private buildTrashRecordSnapshotFilters(query: IGetTrashItemRecordsQuery) {
    const { recordCreatedBy, recordCreatedTimeStart, recordCreatedTimeEnd } = query;
    return {
      ...(recordCreatedBy?.length ? { recordCreatedBy: { in: recordCreatedBy } } : {}),
      ...(recordCreatedTimeStart || recordCreatedTimeEnd
        ? {
            recordCreatedTime: {
              ...(recordCreatedTimeStart ? { gte: new Date(recordCreatedTimeStart) } : {}),
              ...(recordCreatedTimeEnd ? { lte: new Date(recordCreatedTimeEnd) } : {}),
            },
          }
        : {}),
    };
  }

  private async consumeRestoredTrashMembers(
    prisma: ITrashDataPrisma,
    trashId: string,
    originSnapshot: string,
    restoredIds: string[]
  ): Promise<void> {
    if (originSnapshot === RECORD_TRASH_MEMBER_SNAPSHOT) {
      // Lock the header before consuming children, in the same order as projection and delete.
      const head = await prisma.tableTrash.updateMany({
        where: { id: trashId, snapshot: originSnapshot },
        data: { snapshot: originSnapshot },
      });
      if (!head.count) return;
      for (const ids of chunk(restoredIds, IN_CHUNK)) {
        await prisma.recordTrashMember.deleteMany({
          where: { operationId: trashId, recordId: { in: ids } },
        });
      }
      await prisma.tableTrash.deleteMany({ where: { id: trashId, members: { none: {} } } });
      return;
    }
    const restored = new Set(restoredIds);
    let snapshot = originSnapshot;
    for (;;) {
      const previous = JSON.parse(snapshot) as string[];
      const remaining = previous.filter((id) => !restored.has(id));
      if (remaining.length === previous.length) return;
      const where = { id: trashId, snapshot };
      const changed = remaining.length
        ? await prisma.tableTrash.updateMany({
            where,
            data: { snapshot: JSON.stringify(remaining) },
          })
        : await prisma.tableTrash.deleteMany({ where });
      if (changed.count) return;
      const current = await prisma.tableTrash.findUnique({
        where: { id: trashId },
        select: { snapshot: true },
      });
      if (!current) return;
      snapshot = current.snapshot;
    }
  }

  private async recordTrashIds(
    dataPrisma: ITrashDataPrisma,
    operationId: string,
    snapshot: string
  ): Promise<string[]> {
    if (snapshot !== RECORD_TRASH_MEMBER_SNAPSHOT) return JSON.parse(snapshot) as string[];
    const members = await dataPrisma.recordTrashMember.findMany({
      where: { operationId },
      select: { recordId: true },
      orderBy: { recordId: 'asc' },
    });
    return members.map(({ recordId }) => recordId);
  }

  private async loadRecordTrashItem(
    dataPrisma: ITrashDataPrisma,
    trashId: string,
    tableId: string,
    options?: IGetTrashItemsOptions
  ) {
    const trashItem = await dataPrisma.tableTrash.findFirst({
      where: {
        id: trashId,
        tableId,
        resourceType: { notIn: HIDDEN_TABLE_TRASH_TYPES },
        // Plan read window (EE): items hidden from the list are hidden from the detail too.
        ...(options?.createdTimeAfter ? { createdTime: { gte: options.createdTimeAfter } } : {}),
      },
      select: {
        id: true,
        resourceType: true,
        snapshot: true,
        createdTime: true,
      },
    });

    if (!trashItem) {
      throw new CustomHttpException(
        `The table trash ${trashId} not found`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: {
            i18nKey: 'httpErrors.trash.tableNotFound',
          },
        }
      );
    }

    if (trashItem.resourceType !== TableTrashType.Record) {
      throw new CustomHttpException(
        `Invalid resource type ${trashItem.resourceType}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.trash.invalidResourceType',
          },
        }
      );
    }

    return trashItem;
  }

  private buildTrashItemRecordVo(
    row: ITrashRecordHotRow,
    fieldInstances: IFieldInstance[]
  ): ITrashItemRecordVo {
    return {
      id: row.id,
      recordId: row.recordId,
      record: this.normalizeTrashRecordSnapshot(
        fieldInstances,
        JSON.parse(row.snapshot) as IRecord
      ),
      deletedTime: row.createdTime.toISOString(),
      deletedBy: row.createdBy,
      recordCreatedTime: row.recordCreatedTime?.toISOString() ?? null,
      recordCreatedBy: row.recordCreatedBy ?? null,
      recordLastModifiedTime: row.recordLastModifiedTime?.toISOString() ?? null,
      recordLastModifiedBy: row.recordLastModifiedBy ?? null,
    };
  }

  private collectTrashRecordUserIds(items: ITrashItemRecordVo[]): Set<string> {
    const userIds = new Set<string>();
    for (const item of items) {
      userIds.add(item.deletedBy);
      if (item.recordCreatedBy) {
        userIds.add(item.recordCreatedBy);
      }
      if (item.recordLastModifiedBy) {
        userIds.add(item.recordLastModifiedBy);
      }
    }
    return userIds;
  }

  // Deletion snapshots differ by engine: v1 stores normalized cell values while v2 stores
  // raw db column values. convertDBValue2CellValue is idempotent on normalized values, so
  // it is applied unconditionally; a field that fails to convert keeps its snapshot value.
  private normalizeTrashRecordSnapshot(fieldInstances: IFieldInstance[], record: IRecord): IRecord {
    const fields: IRecord['fields'] = { ...record.fields };
    for (const field of fieldInstances) {
      if (!(field.id in fields)) {
        continue;
      }
      try {
        fields[field.id] = field.convertDBValue2CellValue(fields[field.id] as never);
      } catch {
        // Keep the snapshot value; the client tolerates unknown shapes.
      }
    }
    return { ...record, fields };
  }

  protected async getBaseTrashResourceList(
    baseId: string
  ): Promise<{ id: string; name: string }[]> {
    const lists = await Promise.all(
      this.projectTrashHandlers().map((handler) => handler.listTrashed(baseId))
    );
    return lists.flat();
  }

  /** The handlers of the kinds a project holds. */
  private projectTrashHandlers(): ITrashResourceHandler[] {
    return (this.resourceHandlers?.all() ?? []).filter((handler) => nodeDescriptorOf(handler.type));
  }

  /** The trashed resources of a project that hold others (its folders), by id. */
  private async trashedContainerIds(baseId: string) {
    const containers = this.projectTrashHandlers().filter((handler) => handler.purgeEmptied);
    const lists = await Promise.all(containers.map((handler) => handler.listTrashed(baseId)));
    return lists.flat().map(({ id }) => id);
  }

  async getBaseTrashItems(trashItemsRo: ITrashItemsRo): Promise<ITrashVo> {
    return this.listTrashItemsUnder(trashItemsRo.resourceId, trashItemsRo);
  }

  /** What a trashed folder holds, one level down. */
  async getFolderTrashItems(trashItemsRo: ITrashItemsRo): Promise<ITrashVo> {
    const baseId = await this.resolveTrashBaseId(trashItemsRo.resourceId);
    if (!baseId) {
      throw new CustomHttpException(
        `The folder ${trashItemsRo.resourceId} not found`,
        HttpErrorCode.NOT_FOUND,
        { localization: { i18nKey: 'httpErrors.trash.notFound' } }
      );
    }
    return this.listTrashItemsUnder(baseId, trashItemsRo);
  }

  private async listTrashItemsUnder(
    baseId: string,
    trashItemsRo: ITrashItemsRo
  ): Promise<ITrashVo> {
    const { resourceId: parentId, cursor, pageSize = 20 } = trashItemsRo;
    let nextCursor: string | null | undefined = undefined;

    const accessTokenId = this.cls.get('accessTokenId');
    await this.permissionService.validPermissions(baseId, BROWSE_TRASH_SCOPES, accessTokenId, true);

    const trashItems: ITrashItemVo[] = [];
    const deletedBySet: Set<string> = new Set();
    const resourceList = await this.getBaseTrashResourceList(baseId);
    const resourceMap: IResourceMapVo = keyBy(resourceList, 'id');

    const list = await this.prismaService.trash.findMany({
      where: {
        parentId,
      },
      take: pageSize + 1,
      cursor: cursor ? { id: cursor } : undefined,
      // A folder delete gives all its rows one time: the id keeps pages from repeating them.
      orderBy: [{ deletedTime: 'desc' }, { id: 'desc' }],
    });

    if (list.length > pageSize) {
      const nextItem = list.pop();
      nextCursor = nextItem?.id;
    }

    list.forEach((item) => {
      const { id, resourceId, resourceType, deletedTime, deletedBy } = item;
      // The map holds the project's deleted resources: a row naming one still in use is stale
      // (a folder delete stopped before deleting it), and restoring or purging it would only drop it.
      if (!resourceMap[resourceId]) return;

      trashItems.push({
        id,
        resourceId,
        resourceType: resourceType as TrashType,
        deletedTime: deletedTime.toISOString(),
        deletedBy,
      });
      deletedBySet.add(deletedBy);
    });
    const userList = await this.userService.getUserInfoList(Array.from(deletedBySet));

    return {
      trashItems,
      resourceMap,
      userMap: keyBy(userList, 'id'),
      nextCursor: nextCursor ?? null,
    };
  }

  private async assertParentNotTrashed(parentId: string | null) {
    if (!parentId) {
      return;
    }

    // Use recursive CTE to check if any parent in the hierarchy is trashed
    const query = this.knex
      .withRecursive('parent_chain', (qb) => {
        // Base case: check if the immediate parent is in trash
        qb.select('resource_id', 'parent_id')
          .from('trash')
          .where('resource_id', parentId)
          .unionAll((qb) => {
            // Recursive case: traverse up the parent hierarchy
            qb.select('t.resource_id', 't.parent_id')
              .from('trash as t')
              .join('parent_chain as pc', 't.resource_id', 'pc.parent_id')
              .whereNotNull('pc.parent_id');
          });
      })
      .select('resource_id')
      .from('parent_chain')
      .limit(1)
      .toQuery();

    const result = await this.prismaService.$queryRawUnsafe<{ resourceId: string }[]>(query);
    if (result.length > 0) {
      throw new CustomHttpException(
        'Unable to restore this resource because its parent is also in trash',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.trash.parentBaseTrashed',
          },
        }
      );
    }
  }

  /** Restores a resource through its kind's handler, under its descriptor's scope. */
  private async restoreWithHandler(handler: ITrashResourceHandler, resourceId: string) {
    const { actions, restoreOn, nodeEvents, level } = RESOURCE_DESCRIPTORS[handler.type];
    const accessTokenId = this.cls.get('accessTokenId');
    const checkScope = (on: string) =>
      this.permissionService.validPermissions(on, [actions.create], accessTokenId, true);
    if (restoreOn === ResourceScopeTarget.Resource) await checkScope(resourceId);
    // A space is in no project; any other resource is in one, or is one.
    const baseId = level === ResourceLevel.Space ? null : await handler.findBaseId(resourceId);
    if (level !== ResourceLevel.Space && !baseId) {
      throw new CustomHttpException(
        `The ${handler.type} ${resourceId} not found`,
        HttpErrorCode.NOT_FOUND,
        { localization: { i18nKey: handler.notFoundI18nKey } }
      );
    }
    if (baseId && restoreOn === ResourceScopeTarget.Base) await checkScope(baseId);
    // A node it left behind goes first: the restore gives it a new one (a v2 table's as it runs).
    if (baseId && nodeEvents) {
      await this.baseNodeService.deleteResourceNodes(baseId, {
        resourceType: handler.type,
        resourceId,
      });
    }
    const contents = await handler.restore(baseId, resourceId, this.trashFlow());
    if (baseId) this.performanceCacheService.del(generateBaseNodeListCacheKey(baseId));
    return contents ?? [];
  }

  async getRestoreTableV2Decision(
    trashId: string
  ): Promise<(IV2Decision & { baseId: string; tableId: string }) | undefined> {
    if (trashId.startsWith(IdPrefix.Operation)) {
      return undefined;
    }

    const trash = await this.prismaService.txClient().trash.findUnique({
      where: { id: trashId },
      select: {
        resourceId: true,
        resourceType: true,
        parentId: true,
      },
    });

    if (!trash || ![TrashType.Table, TrashType.Folder].includes(trash.resourceType as TrashType)) {
      return undefined;
    }

    // A folder restores its tables under the project-wide decision.
    const baseId = await this.resolveTrashBaseId(
      trash.resourceType === TrashType.Folder ? trash.resourceId : trash.parentId
    );
    if (!baseId) {
      return { useV2: false, reason: 'disabled', baseId: '', tableId: trash.resourceId };
    }

    const base = await this.prismaService.txClient().base.findUnique({
      where: { id: baseId, deletedTime: null },
      select: { spaceId: true, v2Enabled: true },
    });

    if (!base?.spaceId) {
      return { useV2: false, reason: 'disabled', baseId, tableId: trash.resourceId };
    }

    const decision = await this.canaryService.shouldUseV2ForBaseWithReason(base, 'restoreTable');
    return {
      ...decision,
      baseId,
      tableId: trash.resourceId,
    };
  }

  async getRestoreTableResourceV2Decision(
    trashId: string,
    routedTableId?: string
  ): Promise<
    | (IV2Decision & {
        tableId: string;
        resourceType: TableTrashType;
        feature: V2Feature;
      })
    | undefined
  > {
    if (!trashId.startsWith(IdPrefix.Operation) || !routedTableId) {
      return undefined;
    }

    const lookupDataPrisma = this.getTrashDataPrismaExecutor(
      await this.trashDataPrismaForTable(routedTableId)
    );
    const tableTrash = await lookupDataPrisma.tableTrash
      .findUniqueOrThrow({
        where: { id: trashId },
        select: {
          tableId: true,
          resourceType: true,
        },
      })
      .catch(() => undefined);

    if (!tableTrash) {
      return undefined;
    }

    const feature = this.getRestoreTableResourceV2Feature(
      tableTrash.resourceType as TableTrashType
    );
    if (!feature) {
      return undefined;
    }

    const table = await this.prismaService.txClient().tableMeta.findFirst({
      where: { id: tableTrash.tableId, deletedTime: null },
      select: {
        base: {
          select: {
            spaceId: true,
            v2Enabled: true,
          },
        },
      },
    });

    if (!table?.base?.spaceId) {
      return {
        useV2: false,
        reason: 'disabled',
        tableId: tableTrash.tableId,
        resourceType: tableTrash.resourceType as TableTrashType,
        feature,
      };
    }

    const decision = await this.canaryService.shouldUseV2ForBaseWithReason(table.base, feature);
    return {
      ...decision,
      tableId: tableTrash.tableId,
      resourceType: tableTrash.resourceType as TableTrashType,
      feature,
    };
  }

  private getRestoreTableResourceV2Feature(resourceType: TableTrashType): V2Feature | undefined {
    switch (resourceType) {
      case TableTrashType.View:
        return 'createView';
      case TableTrashType.Field:
        return 'createField';
      case TableTrashType.Record:
        return 'createRecord';
      default:
        return undefined;
    }
  }

  async restoreTableResourceV2(trashId: string, routedTableId?: string) {
    const decision = await this.getRestoreTableResourceV2Decision(trashId, routedTableId);
    if (!decision?.useV2) {
      return await this.restoreTableResourceLegacy(trashId, routedTableId);
    }

    switch (decision.resourceType) {
      case TableTrashType.View:
        return await this.restoreViewTableResourceV2(trashId, decision.tableId, routedTableId);
      case TableTrashType.Field:
        return await this.restoreFieldTableResourceV2(trashId, routedTableId);
      case TableTrashType.Record:
        for await (const event of this.restoreRecordTableResourceV2Stream(trashId, routedTableId)) {
          if (event.id === 'error') {
            throw this.restoreStreamException(event);
          }
        }
        return;
      default:
        throw new CustomHttpException(
          `Invalid resource type ${decision.resourceType}`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.trash.invalidResourceType',
            },
          }
        );
    }
  }

  private async restoreViewTableResourceV2(
    trashId: string,
    tableId: string,
    routedTableId?: string
  ): Promise<void> {
    if (routedTableId && routedTableId !== tableId) {
      await this.assertTableWritable(routedTableId);
    }
    await this.assertTableWritable(tableId);
    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_update'],
      this.cls.get('accessTokenId'),
      true
    );
    const dataPrisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    const trash = await dataPrisma.tableTrash.findUnique({ where: { id: trashId } });
    if (!trash || trash.tableId !== tableId || trash.resourceType !== TableTrashType.View) {
      throw new CustomHttpException(
        `The table trash ${trashId} not found`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: { i18nKey: 'httpErrors.trash.tableNotFound' },
        }
      );
    }
    const viewIds = JSON.parse(trash.snapshot) as string[];
    await this.viewOpenApiV2Service.restoreView(tableId, viewIds[0]);
    await dataPrisma.tableTrash.delete({ where: { id: trashId } });
  }

  /**
   * The restore stream reports a plugin denial as an error event, so the code
   * is the only status signal left; keep a denied foreign table a 403 instead
   * of collapsing it into the generic 500.
   */
  private restoreStreamException(event: { message: string; code?: string }) {
    if (
      event.code === CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN ||
      event.code === 'authority_matrix.record_create_forbidden' ||
      event.code === 'authority_matrix.record_create_fields_forbidden'
    ) {
      return new CustomHttpException(event.message, HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.permission.notAllowedOperation',
        },
      });
    }
    return new CustomHttpException(event.message, HttpErrorCode.INTERNAL_SERVER_ERROR);
  }

  private restoreFieldStreamException(event: { message: string; code?: string }) {
    if (
      event.code === CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN ||
      event.code === SYMMETRIC_FIELD_PERMISSION_FORBIDDEN ||
      event.code === 'authority_matrix.field_operation_forbidden' ||
      event.code === 'forbidden' ||
      event.code?.startsWith('forbidden.')
    ) {
      return new CustomHttpException(event.message, HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.permission.notAllowedOperation',
        },
      });
    }
    if (event.code === 'restore_field_stream.trash_not_found') {
      return new CustomHttpException(event.message, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.trash.tableNotFound',
        },
      });
    }
    if (
      event.code === 'conflict' ||
      event.code?.startsWith('conflict.') ||
      event.code?.startsWith('schema_coordination.')
    ) {
      return new CustomHttpException(event.message, HttpErrorCode.CONFLICT, {
        localization: {
          i18nKey: 'httpErrors.baseNode.projectBusy',
        },
      });
    }
    if (
      event.code === 'restore_field_stream.invalid_resource_type' ||
      event.code === 'restore_field_stream.invalid_trash_id' ||
      event.code === 'restore_field_stream.invalid_snapshot' ||
      event.code === 'restore_field_stream.invalid_snapshot_json' ||
      event.code === 'restore_field_stream.invalid_field_snapshot' ||
      event.code === 'restore_field_stream.invalid_field_create_input'
    ) {
      return new CustomHttpException(event.message, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey:
            event.code === 'restore_field_stream.invalid_resource_type'
              ? 'httpErrors.trash.invalidResourceType'
              : 'httpErrors.trash.restoreFieldInvalidSnapshot',
        },
      });
    }
    if (
      event.code === 'cross_base_link.cross_space_target_forbidden' ||
      event.code?.startsWith('validation.')
    ) {
      return new CustomHttpException(event.message, HttpErrorCode.VALIDATION_ERROR);
    }
    return new CustomHttpException(event.message, HttpErrorCode.INTERNAL_SERVER_ERROR);
  }

  private async consumeRestoreFieldStream(
    stream: AsyncIterable<IRestoreFieldTrashStreamEvent>
  ): Promise<void> {
    for await (const event of stream) {
      if (event.id === 'error') {
        throw this.restoreFieldStreamException(event);
      }
    }
  }

  private async restoreFieldTableResourceV2(trashId: string, routedTableId?: string) {
    await this.consumeRestoreFieldStream(
      this.restoreFieldTableResourceV2Stream(trashId, routedTableId)
    );
  }

  private async *executeRestoreFieldTableResourceV2Stream(
    trashId: string,
    tableId: string
  ): AsyncGenerator<IRestoreFieldTrashStreamEvent> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const context = await this.v2ExecutionContextFactory.createContext(container);
    const commandResult = RestoreFieldStreamCommand.create({
      tableId,
      trashId,
    });
    if (commandResult.isErr()) {
      yield {
        id: 'error',
        phase: 'preparing',
        batchIndex: -1,
        totalCount: 0,
        processedCount: 0,
        updatedCount: 0,
        message: commandResult.error.message,
        code: commandResult.error.code,
      };
      return;
    }

    // Read before the restore: the trash row is gone once the field is back.
    const trashed = await this.prismaService.trash.findUnique({
      where: { id: trashId },
      select: { resourceId: true },
    });
    const result = await commandBus.execute<RestoreFieldStreamCommand, RestoreFieldStreamResult>(
      context,
      commandResult.value
    );
    if (result.isErr()) {
      yield {
        id: 'error',
        phase: 'restoring',
        batchIndex: -1,
        totalCount: 0,
        processedCount: 0,
        updatedCount: 0,
        message: result.error.message,
        code: result.error.code,
      };
      return;
    }

    let hasError = false;
    for await (const event of result.value) {
      if (event.id === 'error') {
        hasError = true;
      }
      yield event;
    }
    if (hasError) {
      return;
    }
    // The v2 restore command has no audit projection: a field coming back is a schema change.
    await this.audit.emitAtomic({
      action: 'table.field.restore',
      resourceId: trashed?.resourceId ?? tableId,
      params: { tableId, trashId },
    });
  }

  async *restoreFieldTableResourceV2Stream(
    trashId: string,
    routedTableId?: string
  ): AsyncGenerator<IRestoreFieldTrashStreamEvent> {
    if (!routedTableId) {
      yield {
        id: 'error',
        phase: 'preparing',
        batchIndex: -1,
        totalCount: 0,
        processedCount: 0,
        updatedCount: 0,
        message: `Table id is required to restore table trash ${trashId}`,
      };
      return;
    }

    // Same gate as the record restore sibling: the non-stream `restore/:trashId`
    // route reaches this generator without a route-level permission check.
    await this.assertTableWritable(routedTableId);
    await this.permissionService.validPermissions(
      routedTableId,
      ['table|trash_update'],
      this.cls.get('accessTokenId'),
      true
    );

    yield* this.executeRestoreFieldTableResourceV2Stream(trashId, routedTableId);
  }

  private async *restoreRecordTableResourceV2Stream(
    trashId: string,
    routedTableId?: string
  ): AsyncGenerator<IRestoreTrashStreamEvent> {
    const accessTokenId = this.cls.get('accessTokenId');
    if (!routedTableId) {
      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: 'preparing',
        message: `Table id is required to restore table trash ${trashId}`,
      });
      return;
    }

    await this.assertTableWritable(routedTableId);
    const lookupDataPrisma = this.getTrashDataPrismaExecutor(
      await this.trashDataPrismaForTable(routedTableId)
    );
    const {
      tableId,
      resourceType,
      snapshot: originSnapshot,
      createdTime,
    } = await lookupDataPrisma.tableTrash
      .findUniqueOrThrow({
        where: { id: trashId },
        select: {
          tableId: true,
          resourceType: true,
          snapshot: true,
          createdTime: true,
        },
      })
      .then(assertTableTrashEntry)
      .catch(() => {
        throw new CustomHttpException(
          `The table trash ${trashId} not found`,
          HttpErrorCode.NOT_FOUND,
          {
            localization: {
              i18nKey: 'httpErrors.trash.tableNotFound',
            },
          }
        );
      });
    if (tableId !== routedTableId) {
      await this.assertTableWritable(tableId);
    }

    if (resourceType !== TableTrashType.Record) {
      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: 'preparing',
        message: `Invalid resource type ${resourceType}`,
      });
      return;
    }

    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_update'],
      accessTokenId,
      true
    );

    const recordIds = await this.recordTrashIds(lookupDataPrisma, trashId, originSnapshot);
    const recordTrashRows = (
      await Promise.all(
        chunk(recordIds, IN_CHUNK).map((ids) =>
          lookupDataPrisma.recordTrash.findMany({
            where: {
              tableId,
              recordId: { in: ids },
              reason: RECORD_REMOVAL_REASON.Deleted,
              ...(originSnapshot === RECORD_TRASH_MEMBER_SNAPSHOT ? { operationId: trashId } : {}),
            },
            select: {
              id: true,
              recordId: true,
              snapshot: true,
              createdTime: true,
            },
            orderBy: [{ recordId: 'asc' }, { createdTime: 'desc' }, { id: 'desc' }],
          })
        )
      )
    ).flat();
    const { matched: matchedRecordTrashRows, missingIds } = this.pickHotRecordTrashRowsForRestore(
      recordIds,
      recordTrashRows,
      createdTime
    );
    // Cold fallback: ids with no PG snapshot row may have sunk past the flush horizon.
    const coldTrashRows = missingIds.length
      ? await this.lookupColdTrashRows(
          tableId,
          missingIds,
          createdTime,
          originSnapshot === RECORD_TRASH_MEMBER_SNAPSHOT ? trashId : undefined
        )
      : [];
    const readyRows = [...matchedRecordTrashRows, ...coldTrashRows].filter(({ snapshot }) =>
      this.isReadyRecordTrashSnapshot(snapshot)
    );
    if (recordIds.length > 0 && readyRows.length === 0) {
      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: 'preparing',
        message: `The trash ${trashId} snapshots are not ready`,
      });
      return;
    }
    const parsedSnapshots = readyRows.map(
      ({ snapshot }) => JSON.parse(snapshot) as IRestorableRecordSnapshot
    );
    const snapshots = parsedSnapshots.length
      ? await this.recordRestoreService.stripDanglingLinks(tableId, parsedSnapshots)
      : parsedSnapshots;
    const records = snapshots.map(toV2RestoreRecord);
    const trustedCreatedActorsByRecordId = new Map(
      snapshots.map(
        (snapshot) =>
          [
            snapshot.id,
            snapshot.createdByActorType && snapshot.createdByActorId
              ? { type: snapshot.createdByActorType, id: snapshot.createdByActorId }
              : null,
          ] as const
      )
    );

    yield this.createRestoreProgressEvent(ResourceType.Record, {
      phase: 'preparing',
      batchIndex: -1,
      totalCount: records.length,
    });

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const presence = container.resolve<IShareDbPresencePublisher>(v2ShareDbTokens.presence);
    const context = await this.v2ExecutionContextFactory.createContext(container);
    const commandResult = RestoreRecordsStreamCommand.create(
      {
        tableId,
        records: this.createRestoreRecordInputStream(records),
      },
      { trustedCreatedActorsByRecordId }
    );
    if (commandResult.isErr()) {
      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: 'preparing',
        message: commandResult.error.message,
        code: commandResult.error.code,
      });
      return;
    }

    const result = await commandBus.execute<
      RestoreRecordsStreamCommand,
      RestoreRecordsStreamResult
    >(context, commandResult.value);
    if (result.isErr()) {
      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: 'restoring',
        message: result.error.message,
        code: result.error.code,
      });
      return;
    }

    const restoredCount = yield* this.consumeRecordRestoreStream(
      result.value,
      presence,
      tableId,
      records.length
    );
    if (restoredCount === undefined) return;

    await this.trashDataPrismaTransactionForTable(tableId, async (prisma) => {
      await this.consumeRestoredTrashMembers(
        prisma,
        trashId,
        originSnapshot,
        readyRows.map((row) => row.recordId)
      );
      await prisma.recordTrash.deleteMany({
        where: { id: { in: matchedRecordTrashRows.map(({ id }) => id) } },
      });
    });

    // Cold-copy suppression: a trash row already uploaded to a cold part (flush
    // overlap window) outlives the deleteMany above and would resurface in merged
    // reads once the buffer drains; cold-fetched rows have no PG row at all and rely
    // on the marker alone. Marked only after the restore succeeded, matching the
    // archive restore ordering.
    await this.recordRemovalTombstoneService.markRestored(
      await this.trashTombstoneClientForTable(tableId),
      tableId,
      [...matchedRecordTrashRows, ...coldTrashRows].map(({ recordId }) => recordId)
    );

    await this.recordsRestoreHook
      ?.afterRestore({ tableId, recordIds: readyRows.map(({ recordId }) => recordId) })
      .catch((error) =>
        this.logger.warn(`records restore hook failed for table ${tableId}: ${error}`)
      );

    yield this.createRestoreDoneEvent(ResourceType.Record, {
      totalCount: records.length,
      restoredCount,
    });
  }

  private async *consumeRecordRestoreStream(
    stream: RestoreRecordsStreamResult,
    presence: IShareDbPresencePublisher,
    tableId: string,
    totalCount: number
  ): AsyncGenerator<IRestoreTrashStreamEvent, number | undefined> {
    for await (const event of stream) {
      if (event.id === 'progress') {
        yield this.createRestoreProgressEvent(ResourceType.Record, {
          phase: 'restoring',
          batchIndex: event.batchIndex,
          totalCount,
          processedCount: event.totalInserted,
          restoredCount: event.totalInserted,
        });
        continue;
      }

      // Streamed restores commit batches without per-record realtime ops. Refresh once,
      // including when a later batch fails after earlier rows have committed.
      const restoredCount = event.id === 'done' ? event.restoredCount : event.totalInserted;
      if (restoredCount > 0) await this.notifyRecordsRestored(presence, tableId);
      if (event.id === 'done') return restoredCount;

      yield this.createRestoreErrorEvent(ResourceType.Record, {
        phase: event.phase,
        batchIndex: event.batchIndex,
        totalCount,
        processedCount: restoredCount,
        restoredCount,
        message: event.message,
        code: event.code,
      });
      return undefined;
    }
    return undefined;
  }

  private async notifyRecordsRestored(presence: IShareDbPresencePublisher, tableId: string) {
    try {
      const result = await presence.publish(getActionTriggerChannel(tableId), [
        { actionKey: 'addRecord', payload: { tableId, skipRealtime: true } },
      ]);
      if (result.isErr()) this.logger.warn(result.error.message);
    } catch (error) {
      // A transport failure must not prevent trash cleanup after the data commit.
      this.logger.warn(`Failed to notify subscribers of restored records in ${tableId}: ${error}`);
    }
  }

  private createRestoreRecordInputStream(
    records: ReadonlyArray<RestoreRecordInput>
  ): AsyncIterable<RestoreRecordInput> {
    return (async function* () {
      for (const record of records) {
        yield record;
      }
    })();
  }

  private createRestoreProgressEvent(
    resourceType: ResourceType,
    event: IRestoreProgressInput
  ): IRestoreTrashStreamEvent {
    return {
      id: 'progress',
      phase: event.phase,
      resourceType,
      batchIndex: event.batchIndex,
      totalCount: event.totalCount ?? 0,
      processedCount: event.processedCount ?? 0,
      restoredCount: event.restoredCount ?? 0,
      updatedCount: event.updatedCount ?? 0,
    };
  }

  private createRestoreDoneEvent(
    resourceType: ResourceType,
    event: IRestoreDoneInput = {}
  ): IRestoreTrashStreamEvent {
    return {
      id: 'done',
      resourceType,
      totalCount: event.totalCount ?? 0,
      restoredCount: event.restoredCount ?? 0,
      updatedCount: event.updatedCount ?? 0,
    };
  }

  private createRestoreErrorEvent(
    resourceType: ResourceType,
    event: IRestoreErrorInput
  ): IRestoreTrashStreamEvent {
    return {
      id: 'error',
      phase: event.phase,
      resourceType,
      batchIndex: event.batchIndex ?? -1,
      totalCount: event.totalCount ?? 0,
      processedCount: event.processedCount ?? 0,
      restoredCount: event.restoredCount ?? 0,
      updatedCount: event.updatedCount ?? 0,
      message: event.message,
      ...(event.code ? { code: event.code } : {}),
    };
  }

  private isReadyRecordTrashSnapshot(snapshot: string): boolean {
    return snapshot !== DELETED_RECORD_TRASH_MARKER_SNAPSHOT;
  }

  private pickHotRecordTrashRowsForRestore<
    T extends { recordId: string; createdTime: Date; snapshot: string },
  >(
    recordIds: readonly string[],
    recordTrashRows: readonly T[],
    trashCreatedTime: Date
  ): { matched: T[]; missingIds: string[] } {
    const latestAtOrBefore = new Map<string, T>();
    const latestAnyReady = new Map<string, T>();
    for (const row of recordTrashRows) {
      if (!latestAnyReady.has(row.recordId) && this.isReadyRecordTrashSnapshot(row.snapshot)) {
        latestAnyReady.set(row.recordId, row);
      }
      if (
        row.createdTime <= trashCreatedTime &&
        !latestAtOrBefore.has(row.recordId) &&
        this.isReadyRecordTrashSnapshot(row.snapshot)
      ) {
        latestAtOrBefore.set(row.recordId, row);
      }
    }
    // Delete commits table_trash first; recycle-bin JSON can land afterwards with a
    // later created_time. Fall back to those later rows only when nothing in the
    // original time window is ready.
    const useLaterSnapshots =
      recordIds.every((recordId) => latestAtOrBefore.get(recordId) == null) &&
      recordIds.some((recordId) => latestAnyReady.has(recordId));
    const source = useLaterSnapshots ? latestAnyReady : latestAtOrBefore;
    const matched = recordIds
      .map((recordId) => source.get(recordId))
      .filter((row): row is T => row != null);
    const missingIds = recordIds.filter((recordId) => source.get(recordId) == null);
    return { matched, missingIds };
  }

  private assertRecordTrashSnapshotsReady(
    trashId: string,
    recordIds: readonly string[],
    readyRows: readonly unknown[]
  ): void {
    if (recordIds.length > 0 && readyRows.length === 0) {
      throw new CustomHttpException(
        `The trash ${trashId} snapshots are not ready`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.trash.notFound',
          },
        }
      );
    }
  }

  /** Restores a resource; what a kind that holds others brought back with it comes back too. */
  private async restoreResource(trash: { resourceType: TrashType; resourceId: string }) {
    const { resourceType, resourceId } = trash;
    await this.assertTrashResourceWritable(resourceType, resourceId);
    return this.restoreWithHandler(this.trashHandlerOrThrow(resourceType), resourceId);
  }

  /**
   * Anything in the trash can be restored on its own, a resource or folder trashed with its
   * folder included. Only the project above has to be out of the trash.
   */
  private async assertRestorableParent(parentId: string | null) {
    return this.assertParentNotTrashed(await this.resolveTrashBaseId(parentId));
  }

  /** Purges an entry held by another (in a trashed folder), written as its own purge would be. */
  private async purgeContainedItem(
    item: ITrashResourceItem & { id: string },
    ignore: boolean,
    retentionCapability?: TrustedRetentionCapability
  ) {
    if (await this.isTrashRowStale(item)) {
      await this.prismaService.trash.deleteMany({ where: { id: item.id } });
      return;
    }
    // The retention sweep (ignore) has no user to attribute the purge to.
    const described = ignore ? undefined : await this.describeTrashItemSafely(item);
    await this.deleteResource(item, ignore, retentionCapability);
    if (!ignore) await this.auditTrashPermanentDelete(item, described);
  }

  async restoreTableResource(trashId: string, routedTableId?: string) {
    return this.restoreTableResourceV2(trashId, routedTableId);
  }

  private async restoreTableResourceLegacy(trashId: string, routedTableId?: string) {
    const accessTokenId = this.cls.get('accessTokenId');
    if (!routedTableId) {
      throw new CustomHttpException(
        `Table id is required to restore table trash ${trashId}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.trash.tableNotFound',
          },
        }
      );
    }
    await this.assertTableWritable(routedTableId);
    const lookupDataPrisma = this.getTrashDataPrismaExecutor(
      await this.trashDataPrismaForTable(routedTableId)
    );

    const {
      tableId,
      resourceType,
      snapshot: originSnapshot,
      createdTime,
    } = await lookupDataPrisma.tableTrash
      .findUniqueOrThrow({
        where: { id: trashId },
        select: {
          tableId: true,
          resourceType: true,
          snapshot: true,
          createdTime: true,
        },
      })
      .then(assertTableTrashEntry)
      .catch(() => {
        throw new CustomHttpException(
          `The table trash ${trashId} not found`,
          HttpErrorCode.NOT_FOUND,
          {
            localization: {
              i18nKey: 'httpErrors.trash.tableNotFound',
            },
          }
        );
      });
    if (tableId !== routedTableId) {
      await this.assertTableWritable(tableId);
    }
    const dataPrisma = routedTableId
      ? lookupDataPrisma
      : this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));

    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_update'],
      accessTokenId,
      true
    );

    const snapshot = JSON.parse(originSnapshot);

    // A redo can recreate this row under the same id while this restore waits; restore
    // only from the generation read above and consume only that generation.
    const currentTrash = await lookupDataPrisma.tableTrash.findUnique({
      where: { id: trashId },
      select: { snapshot: true },
    });
    if (!currentTrash || currentTrash.snapshot !== originSnapshot) {
      throw new CustomHttpException(
        'The table trash entry changed while restoring',
        HttpErrorCode.CONFLICT,
        {
          localization: {
            i18nKey: 'httpErrors.baseNode.projectBusy',
          },
        }
      );
    }

    switch (resourceType) {
      case TableTrashType.View: {
        const [viewId] = snapshot as string[];
        try {
          await this.viewOpenApiV2Service.restoreView(tableId, viewId);
        } catch (error) {
          if (
            error instanceof CustomHttpException &&
            (error.data?.domainCode === 'view.not_found' ||
              error.data?.domainCode === 'view.already_exists')
          ) {
            throw new CustomHttpException(
              `View not found with id: ${viewId} and tableId: ${tableId}`,
              HttpErrorCode.NOT_FOUND,
              { localization: { i18nKey: 'httpErrors.view.notFound' } }
            );
          }
          throw error;
        }
        break;
      }
      case TableTrashType.Field: {
        await this.consumeRestoreFieldStream(
          this.executeRestoreFieldTableResourceV2Stream(trashId, tableId)
        );
        return;
      }
      case TableTrashType.Record: {
        const recordIds = await this.recordTrashIds(dataPrisma, trashId, originSnapshot);
        const recordTrashRows = (
          await Promise.all(
            chunk(recordIds, IN_CHUNK).map((ids) =>
              dataPrisma.recordTrash.findMany({
                where: {
                  tableId,
                  recordId: { in: ids },
                  reason: RECORD_REMOVAL_REASON.Deleted,
                  ...(originSnapshot === RECORD_TRASH_MEMBER_SNAPSHOT
                    ? { operationId: trashId }
                    : {}),
                },
                select: {
                  id: true,
                  recordId: true,
                  snapshot: true,
                  createdTime: true,
                },
                orderBy: [{ recordId: 'asc' }, { createdTime: 'desc' }, { id: 'desc' }],
              })
            )
          )
        ).flat();

        const { matched: matchedRecordTrashRows, missingIds } =
          this.pickHotRecordTrashRowsForRestore(recordIds, recordTrashRows, createdTime);
        // Cold fallback: ids with no PG snapshot row may have sunk past the flush horizon.
        const coldTrashRows = missingIds.length
          ? await this.lookupColdTrashRows(
              tableId,
              missingIds,
              createdTime,
              originSnapshot === RECORD_TRASH_MEMBER_SNAPSHOT ? trashId : undefined
            )
          : [];
        const readyRows = [...matchedRecordTrashRows, ...coldTrashRows].filter(({ snapshot }) =>
          this.isReadyRecordTrashSnapshot(snapshot)
        );
        this.assertRecordTrashSnapshotsReady(trashId, recordIds, readyRows);
        const records = readyRows.map(
          ({ snapshot }) => JSON.parse(snapshot) as IRestorableRecordSnapshot
        );

        await this.recordRestoreService.restoreRecordSnapshots(tableId, records);
        await this.trashDataPrismaTransactionForTable(tableId, async (prisma) => {
          await this.consumeRestoredTrashMembers(
            prisma,
            trashId,
            originSnapshot,
            readyRows.map((row) => row.recordId)
          );
          await prisma.recordTrash.deleteMany({
            where: { id: { in: matchedRecordTrashRows.map(({ id }) => id) } },
          });
        });
        // Cold-copy suppression, same rule as the stream restore path above.
        await this.recordRemovalTombstoneService.markRestored(
          await this.trashTombstoneClientForTable(tableId),
          tableId,
          [...matchedRecordTrashRows, ...coldTrashRows].map(({ recordId }) => recordId)
        );
        return;
      }
      default:
        throw new CustomHttpException(
          `Invalid resource type ${resourceType}`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.trash.invalidResourceType',
            },
          }
        );
    }

    await dataPrisma.tableTrash.deleteMany({
      where: { id: trashId, snapshot: originSnapshot },
    });
  }

  // Lets EE guards inspect what a table-trash operation restores (e.g. row-quota checks
  // only apply to record restores) without duplicating the data-db routing.
  async getTableTrashResourceType(trashId: string, tableId: string): Promise<string> {
    const prisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    // Routing selects a database, not the table whose permission was checked.
    const item = await prisma.tableTrash.findFirst({
      where: { id: trashId, tableId },
      select: { resourceType: true },
    });
    if (!item) {
      throw new CustomHttpException(
        `The table trash ${trashId} not found`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: { i18nKey: 'httpErrors.trash.tableNotFound' },
        }
      );
    }
    return item.resourceType;
  }

  async restoreTrash(trashId: string, tableId?: string): Promise<IRestoreTrashVo> {
    const decision = trashId.startsWith(IdPrefix.Operation)
      ? await this.getRestoreTableResourceV2Decision(trashId, tableId)
      : await this.getRestoreTableV2Decision(trashId);
    // A table, alone or in a folder, is restored as the decision left in the context says.
    if (decision) this.cls.set('useV2', decision.useV2);
    if (decision?.useV2 && 'resourceType' in decision) {
      await this.restoreTableResourceV2(trashId, tableId);
      return { restored: [] };
    }
    if (trashId.startsWith(IdPrefix.Operation)) {
      await this.restoreTableResource(trashId, tableId);
      return { restored: [] };
    }

    const row = await this.prismaService.trash.findUnique({
      where: { id: trashId },
      select: { resourceType: true, parentId: true },
    });
    // A restore that commits on its own connection runs outside a transaction waiting for it.
    const restore = () => this.restoreTrashEntry(trashId);
    const restored = await this.withProjectTrashLock(row, () =>
      row && this.trashHandlerOf(row.resourceType)?.ownsRestoreTransaction?.()
        ? restore()
        : this.prismaService.$tx(restore)
    );
    if (!restored) return { restored: [] };
    const items = [restored.trash, ...restored.contents];
    for (const item of items) {
      await this.auditTrashRestore(item, await this.describeTrashItemSafely(item));
    }
    return {
      restored: items.map(({ resourceType, resourceId }) => ({ resourceType, resourceId })),
    };
  }

  private async restoreTrashEntry(trashId: string) {
    const prisma = this.prismaService.txClient();
    const trash = await prisma.trash
      .findUniqueOrThrow({
        where: { id: trashId },
        select: {
          id: true,
          resourceId: true,
          resourceType: true,
          parentId: true,
          deletedTime: true,
        },
      })
      .catch(() => {
        throw new CustomHttpException(`The trash ${trashId} not found`, HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.trash.notFound',
          },
        });
      });

    // A stale row restores nothing: its resource is already in use.
    if (await this.isTrashResourceLive(trash)) {
      await prisma.trash.deleteMany({ where: { id: trashId, deletedTime: trash.deletedTime } });
      return undefined;
    }
    await this.assertRestorableParent(trash.parentId);
    await this.assertTrashResourceWritable(
      trash.resourceType as TrashType,
      trash.resourceId,
      trash.parentId
    );
    const item = {
      id: trash.id,
      resourceType: trash.resourceType as TrashType,
      resourceId: trash.resourceId,
      parentId: trash.parentId,
    };
    // What a folder brings back, each written as its own restore would be.
    const contents = await this.restoreResource(item);
    await prisma.trash.deleteMany({ where: { id: trashId, deletedTime: trash.deletedTime } });
    return { trash: item, contents };
  }

  // Audit lookups never fail the operation they describe.
  private async describeTrashItemSafely(trash: ITrashResourceItem) {
    return this.describeTrashItem(trash).catch(() => undefined);
  }

  /** Name and scope columns of a trashed item for its audit row, read while the resource exists. */
  protected async describeTrashItem(
    trash: ITrashResourceItem
  ): Promise<Record<string, unknown> | undefined> {
    return this.trashHandlerOf(trash.resourceType)?.describe(trash);
  }

  /**
   * The restore row, once the restore committed, for a kind whose restore emits nothing (its
   * handler names the action). A table's comes from its re-emitted TABLE_CREATE (v1) or
   * TableRestored (v2).
   */
  protected async auditTrashRestore(
    trash: ITrashResourceItem,
    described: Record<string, unknown> | undefined
  ): Promise<void> {
    const action = this.trashHandlerOf(trash.resourceType)?.auditActions.restore;
    if (!action) return;
    const params = { ...described, ...(trash.id ? { trashId: trash.id } : {}) };
    await this.audit.emitAtomic({ action, resourceId: trash.resourceId, params });
  }

  /**
   * The permanent delete from the trash, distinct from the soft delete that put it there. A kind
   * whose service writes its own row for every entry point (a table, a routine) names no action.
   */
  protected async auditTrashPermanentDelete(
    trash: ITrashResourceItem,
    described: Record<string, unknown> | undefined,
    extra?: Record<string, unknown>
  ): Promise<void> {
    const action = this.trashHandlerOf(trash.resourceType)?.auditActions.permanentDelete;
    if (!action) return;
    const params = { ...described, ...(trash.id ? { trashId: trash.id } : {}), ...extra };
    await this.audit.emitAtomic({ action, resourceId: trash.resourceId, params });
  }

  /** Purges what a project's trash holds but its folders, kind by kind. */
  protected async resetBaseTrashResource(resetTrashItemsRo: IResetTrashItemsRo) {
    const { resourceId } = resetTrashItemsRo;
    const accessTokenId = this.cls.get('accessTokenId');
    const handlers = this.projectTrashHandlers();
    const trashedByHandler = await Promise.all(
      handlers.map((handler) => handler.listTrashed(resourceId))
    );
    // Purging what the trash holds of a kind takes what purging one of it does.
    const scopes = new Set<Action>(BROWSE_TRASH_SCOPES);
    handlers.forEach((handler, index) => {
      if (trashedByHandler[index].length) {
        scopes.add(RESOURCE_DESCRIPTORS[handler.type].actions.delete);
      }
    });
    await this.permissionService.validPermissions(resourceId, [...scopes], accessTokenId, true);

    // In the order the edition lists its handlers, tables first; folders go after, emptied.
    const flow = this.trashFlow();
    for (const [index, handler] of handlers.entries()) {
      const ids = trashedByHandler[index].map(({ id }) => id);
      if (ids.length && !handler.purgeEmptied) await handler.purge(resourceId, ids, flow);
    }
  }

  /**
   * What an emptied trash still lists under these parents names resources in use (a folder delete
   * stopped before deleting them) or already gone: the entries go, the resources stay.
   */
  private async dropStaleTrash(parentIds: string[]) {
    const rows = await this.prismaService.trash.findMany({
      where: { parentId: { in: parentIds } },
      select: { id: true, resourceType: true, resourceId: true },
    });
    const stale: string[] = [];
    for (const type of new Set(rows.map((row) => row.resourceType))) {
      const ofType = rows.filter((row) => row.resourceType === type);
      const staleIds = await this.staleTrashResourceIds(
        type,
        ofType.map((row) => row.resourceId)
      );
      stale.push(...ofType.filter((row) => staleIds.has(row.resourceId)).map((row) => row.id));
    }
    if (stale.length) await this.prismaService.trash.deleteMany({ where: { id: { in: stale } } });
  }

  async resetTrashItems(resetTrashItemsRo: IResetTrashItemsRo) {
    const { resourceId, resourceType } = resetTrashItemsRo;

    if (![TrashType.Base, TrashType.Table].includes(resourceType)) {
      throw new CustomHttpException(
        `Invalid resource type ${resourceType}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.trash.invalidResourceType',
          },
        }
      );
    }

    // A table's reset empties the trash inside it (records, fields, views): the table is written.
    if (resourceType === TrashType.Table) await this.assertTableWritable(resourceId);
    else await this.assertTrashResourceWritable(resourceType, resourceId);

    // One `trash.reset` row with what was purged; the rows the purge writes on its own (a table's or
    // a routine's permanent delete) join its operation.
    return this.audit.withOperation({ rootAction: TRASH_RESET_ACTION, resourceId }, async () => {
      if (resourceType === TrashType.Base) {
        let counts: Record<string, number> | undefined;
        await this.withProjectLock(resourceId, async () => {
          counts = await this.countBaseTrashItems(resourceId).catch(() => undefined);
          await this.resetBaseTrashResource(resetTrashItemsRo);
          const containerIds = await this.trashedContainerIds(resourceId);
          // The folders go last, once all they held is purged (the edition's resources too): a
          // purge that fails before then leaves their entries where the trash shows them.
          for (const handler of this.projectTrashHandlers()) {
            await handler.purgeEmptied?.(resourceId);
          }
          await this.dropStaleTrash([resourceId, ...containerIds]);
        });
        await this.auditTrashReset(resourceId, { resourceType, baseId: resourceId }, counts);
      }

      if (resourceType === TrashType.Table) {
        const counts = await this.resetTableTrashItems(resourceId);
        await this.auditTrashReset(resourceId, { resourceType, tableId: resourceId }, counts);
        return counts;
      }
    });
  }

  /**
   * What a base's trash holds, per resource type, before it is emptied: the contents of its
   * trashed folders included, as the reset purges those too.
   */
  private async countBaseTrashItems(baseId: string): Promise<Record<string, number>> {
    const containerIds = await this.trashedContainerIds(baseId);
    const items = await this.prismaService.trash.findMany({
      where: { parentId: { in: [baseId, ...containerIds] } },
      select: { resourceType: true },
    });
    const counts: Record<string, number> = {};
    for (const { resourceType } of items) {
      counts[resourceType] = (counts[resourceType] ?? 0) + 1;
    }
    return counts;
  }

  // An empty trash purges nothing, so it writes nothing (unknown counts still write the row).
  private async auditTrashReset(
    resourceId: string,
    scope: Record<string, unknown>,
    counts: Record<string, number> | undefined
  ) {
    if (counts && !Object.values(counts).some((count) => count > 0)) return;
    await this.audit.emitAtomic({
      action: TRASH_RESET_ACTION,
      resourceId,
      params: { ...scope, ...(counts ? { counts } : {}) },
    });
  }

  private async resetTableTrashItems(
    tableId: string
  ): Promise<{ view: number; field: number; record: number }> {
    const accessTokenId = this.cls.get('accessTokenId');
    await this.permissionService.validPermissions(
      tableId,
      ['table|trash_reset'],
      accessTokenId,
      true
    );

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const db = container.resolve<Kysely<Record<string, never>>>(v2DataDbTokens.db);
    const id = this.cls.get('trashActionId') ?? randomUUID();
    const resetActor = this.cls.get('user.id');
    const issued = accessTokenId
      ? await this.permissionService.undoCredentialFingerprint(resetActor, accessTokenId)
      : null;
    if (accessTokenId && !issued)
      throw new CustomHttpException('Reset authorization expired', HttpErrorCode.UNAUTHORIZED);
    const authorizeReset = async () => {
      if (
        accessTokenId &&
        (await this.permissionService.undoCredentialFingerprint(resetActor, accessTokenId)) !==
          issued
      )
        throw new TrashAuthorizationLost('Reset authorization expired');
      try {
        const organization = await this.userOrganization?.getUserOrganization(resetActor, true);
        await this.cls.runWith(
          {
            ...this.cls.get(),
            organization: organization ?? undefined,
            dataLoaderCache: undefined,
          },
          async () => {
            await this.permissionService.validPermissions(
              tableId,
              ['table|trash_reset'],
              accessTokenId,
              true
            );
            const actions = await this.replayPermission?.resolveTableActions(tableId);
            if (actions && !actions.includes('table|trash_reset'))
              throw new TrashAuthorizationLost('Reset permission revoked');
          }
        );
      } catch (error) {
        if (error instanceof CustomHttpException && [401, 403].includes(error.getStatus()))
          throw new TrashAuthorizationLost('Reset permission revoked');
        throw error;
      }
    };
    try {
      return await runOrderedTrashAction(
        db,
        {
          tableId,
          id,
          actorId: this.cls.get('user.id'),
          kind: 'reset',
          waitSignal: this.cls.get('requestAbortSignal'),
          credential:
            accessTokenId && issued ? { tokenId: accessTokenId, fingerprint: issued } : undefined,
          schema: container.resolve<{ pg: { schema?: string } }>(v2DataDbTokens.config).pg.schema,
        },
        async (action) => {
          await this.clearAdmittedTableTrash(action, authorizeReset);
          return db.transaction().execute(async (tx) => {
            await fenceTrashBatch(tx, action);
            return this.finishConsumedResetPages(action);
          });
        },
        async (actorId, tokenId, required) => {
          const fingerprint = tokenId
            ? await this.permissionService.undoCredentialFingerprint(actorId, tokenId)
            : true;
          if (!fingerprint) return null;
          const user = await this.prismaService.user.findFirst({
            where: { id: actorId, deletedTime: null, deactivatedTime: null },
            select: { id: true, name: true, email: true, isAdmin: true },
          });
          if (!user) return null;
          const organization = await this.userOrganization?.getUserOrganization(actorId, true);
          // Isolate the read-only permission lookup from the reset caller and all its CLS caches.
          return this.cls.runWith(
            { user, accessTokenId: tokenId ?? undefined, organization } as IClsStore,
            async () => {
              try {
                const allowed =
                  (await this.replayPermission?.resolveTableActions(tableId)) ??
                  (await this.permissionService.getPermissions(tableId, tokenId ?? undefined));
                return required.every((action) => allowed.some((a) => a === action))
                  ? fingerprint
                  : null;
              } catch (error) {
                if (error instanceof CustomHttpException && [401, 403].includes(error.getStatus()))
                  return null;
                throw error;
              }
            }
          );
        },
        (revoked) => this.finishConsumedResetPages(revoked),
        async (actor, windowId, revision, reservation, entryCount) => {
          const scope = {
            actorId: ActorId.create(actor)._unsafeUnwrap(),
            tableId: TableId.create(tableId)._unsafeUnwrap(),
            windowId,
          };
          await finishReadyUndo(
            container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore),
            scope,
            revision,
            reservation,
            entryCount
          );
        }
      );
    } catch (error) {
      if (error instanceof TrashAuthorizationLost)
        throw new CustomHttpException(error.message, HttpErrorCode.RESTRICTED_RESOURCE);
      throw error;
    }
  }

  private parseStoredFieldTombstones(
    value: unknown
  ): Map<string, { deletedTime: string; version: number }> {
    const tombstones = new Map<string, { deletedTime: string; version: number }>();
    if (!Array.isArray(value)) return tombstones;
    for (const row of value) {
      if (!row || typeof row !== 'object') continue;
      const { id, deletedTime, version } = row as {
        id?: unknown;
        deletedTime?: unknown;
        version?: unknown;
      };
      if (
        typeof id === 'string' &&
        typeof deletedTime === 'string' &&
        typeof version === 'number'
      ) {
        tombstones.set(id, { deletedTime, version });
      }
    }
    return tombstones;
  }

  private async captureResetFieldTombstones(
    tableId: string,
    actionId: string
  ): Promise<Map<string, { deletedTime: string; version: number }>> {
    const dataPrisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    const [stored] = await dataPrisma.$queryRawUnsafe<Array<{ fieldTombstones: unknown }>>(
      `SELECT result->'fieldTombstones' AS "fieldTombstones" FROM record_trash_action
       WHERE table_id = $1 AND id = $2`,
      tableId,
      actionId
    );
    if (Array.isArray(stored?.fieldTombstones)) {
      return this.parseStoredFieldTombstones(stored.fieldTombstones);
    }
    const rows = await this.prismaService.field.findMany({
      where: { tableId, deletedTime: { not: null } },
      select: { id: true, deletedTime: true, version: true },
    });
    const tombstones = rows.map(({ id, deletedTime, version }) => ({
      id,
      deletedTime: deletedTime!.toISOString(),
      version,
    }));
    await dataPrisma.$executeRawUnsafe(
      `UPDATE record_trash_action
       SET result = coalesce(result, '{}'::jsonb) ||
         jsonb_build_object('fieldTombstones', $3::jsonb)
       WHERE table_id = $1 AND id = $2`,
      tableId,
      actionId,
      JSON.stringify(tombstones)
    );
    return new Map(
      tombstones.map(({ id, deletedTime, version }) => [id, { deletedTime, version }])
    );
  }

  private async clearAdmittedTableTrash(
    action: TrashActionFence,
    authorizeReset: () => Promise<void>
  ) {
    const { tableId } = action;
    // Observe field tombstones before consuming any field trash snapshot so a newer
    // deletion cannot be purged under an older generation.
    const fieldTombstones = await this.captureResetFieldTombstones(tableId, action.id);
    // Start with a short transaction. Grow subsequent pages of a large generation while
    // retaining a bounded write and a fresh authorization check before each commit.
    let pageSize = 500;
    let more = true;
    while (more) {
      more = await this.trashDataPrismaTransactionForTable(tableId, async (prisma) => {
        const owner = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT id FROM record_trash_action WHERE table_id = $1 AND id = $2
         AND fence = $3 AND state = 'running' FOR UPDATE`,
          tableId,
          action.id,
          action.token
        );
        if (!owner.length) throw new Error('Reset ownership changed');
        await prisma.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          recordTrashResetLockKey(tableId)
        );
        const [target] = await prisma.$queryRawUnsafe<Array<{ deletionId: string }>>(
          `SELECT deletion_id AS "deletionId" FROM record_trash_receipt WHERE table_id = $1 AND action_id = $2
           AND outcome = 'resetTarget' ORDER BY deletion_id LIMIT 1 FOR UPDATE`,
          tableId,
          action.id
        );
        if (!target) {
          await authorizeReset();
          // A legacy marker may acquire an operation id after admission. Its physical id
          // is immutable, so only the already-captured row and its now-known head qualify.
          const changed = await prisma.$executeRawUnsafe(
            `WITH page AS MATERIALIZED (
               SELECT record_id FROM record_trash_receipt WHERE table_id = $1 AND action_id = $2
                 AND outcome = 'legacySnapshot' AND deletion_id = '' ORDER BY record_id LIMIT 500
             ), removed AS (
               DELETE FROM record_trash s USING page p WHERE s.id = p.record_id AND s.table_id = $1
                 AND s.reason = 'deleted' RETURNING s.operation_id, s.record_id
             ), admitted AS (
               INSERT INTO record_trash_receipt(table_id, action_id, deletion_id, record_id, outcome)
               SELECT $1, $2, CASE WHEN left(operation_id,3) = 'opr' THEN operation_id ELSE 'opr' || operation_id END,
                 '', 'resetTarget' FROM removed WHERE operation_id IS NOT NULL ON CONFLICT DO NOTHING
             ) UPDATE record_trash_receipt SET outcome = 'legacySnapshotConsumed' WHERE table_id = $1
               AND action_id = $2 AND deletion_id = '' AND record_id IN (SELECT record_id FROM page)`,
            tableId,
            action.id
          );
          return changed > 0;
        }
        const id = target.deletionId;
        const [head] = await prisma.$queryRawUnsafe<
          Array<{
            resourceType: string;
            snapshot: string;
            members: boolean;
            createdTime: Date | string;
          }>
        >(
          `SELECT resource_type AS "resourceType", snapshot = $3 AS members,
             CASE WHEN resource_type <> $4 THEN snapshot ELSE '' END AS snapshot,
             created_time AS "createdTime"
           FROM table_trash
           WHERE id = $1 AND table_id = $2 AND resource_type <> ALL($5::text[]) FOR UPDATE`,
          id,
          tableId,
          RECORD_TRASH_MEMBER_SNAPSHOT,
          TableTrashType.Record,
          HIDDEN_TABLE_TRASH_TYPES
        );
        // A projection can hold the advisory or head lock through a permission change.
        await authorizeReset();
        const remaining = await this.consumeResetPage(
          prisma,
          action,
          id,
          head,
          pageSize,
          fieldTombstones
        );
        if (!remaining) {
          if (head?.resourceType === TableTrashType.Field) {
            // Field snapshots are removed only after metadata cleanup proves they are not
            // needed for a retained generation or a pending redo recovery.
            await prisma.$executeRawUnsafe(
              `UPDATE record_trash_action
               SET result = coalesce(result, '{}'::jsonb) ||
                 jsonb_build_object('fieldHeads',
                   coalesce(result->'fieldHeads', '[]'::jsonb) || $3::jsonb)
               WHERE table_id = $1 AND id = $2`,
              tableId,
              action.id,
              JSON.stringify([{ id, createdTime: new Date(head.createdTime).toISOString() }])
            );
          } else if (head) {
            await prisma.tableTrash.deleteMany({
              where: { id, tableId, resourceType: { notIn: HIDDEN_TABLE_TRASH_TYPES } },
            });
          }
          await prisma.$executeRawUnsafe(
            `UPDATE record_trash_receipt SET outcome = 'resetTargetConsumed' WHERE table_id = $1
             AND action_id = $2 AND deletion_id = $3 AND record_id = ''`,
            tableId,
            action.id,
            id
          );
        }
        return true;
      });
      pageSize = IN_CHUNK;
    }
  }

  private async consumeResetPage(
    prisma: ITrashDataPrisma,
    action: TrashActionFence,
    id: string,
    head:
      | {
          resourceType: string;
          snapshot: string;
          members: boolean;
          createdTime: Date | string;
        }
      | undefined,
    pageSize: number,
    fieldTombstones: ReadonlyMap<string, { deletedTime: string; version: number }>
  ): Promise<boolean> {
    if (!head || head.resourceType === TableTrashType.Record) {
      const source = !head ? 'markers' : head.members ? 'members' : 'json';
      return this.consumeRecordResetPage(prisma, action, id, source, pageSize);
    }
    const snapshot = JSON.parse(head.snapshot);
    if (head.resourceType === TableTrashType.Field) {
      const fieldIds = (snapshot.fields as IFieldVo[])
        .map((field) => field.id)
        .filter((fieldId) => fieldTombstones.has(fieldId));
      for (const ids of chunk(fieldIds, IN_CHUNK)) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO record_trash_receipt(table_id, action_id, deletion_id, record_id, outcome)
           SELECT $1, $2, $3, member, 'clearedField' FROM unnest($4::text[]) member
           ON CONFLICT DO NOTHING`,
          action.tableId,
          action.id,
          id,
          ids
        );
      }
      return false;
    }
    const entries = snapshot as string[];
    const page = entries.slice(0, pageSize);
    if (entries.length > pageSize) {
      const rest = entries.slice(pageSize);
      await prisma.$executeRawUnsafe(
        'UPDATE table_trash SET snapshot = $2 WHERE id = $1',
        id,
        JSON.stringify(rest)
      );
    }
    if (page.length) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO record_trash_receipt(table_id, action_id, deletion_id, record_id, outcome)
         SELECT $1, $2, $3, member, 'clearedView' FROM unnest($4::text[]) member ON CONFLICT DO NOTHING`,
        action.tableId,
        action.id,
        id,
        page
      );
    }
    return entries.length > pageSize;
  }

  private async consumeRecordResetPage(
    prisma: ITrashDataPrisma,
    action: TrashActionFence,
    deletionId: string,
    source: 'members' | 'json' | 'markers',
    pageSize: number
  ): Promise<boolean> {
    // The caller holds the fence and head locks. Select physical tuples once, then feed
    // only the rows actually removed to both the receipt writer and marker cleanup.
    const pages = {
      members: `page AS (
        DELETE FROM record_trash_member WHERE ctid = ANY(ARRAY(
          SELECT ctid FROM record_trash_member WHERE operation_id = $3 AND table_id = $1
          ORDER BY record_id LIMIT $5
        )) RETURNING record_id
      )`,
      // Older writers could commit attributed markers before projecting a head.
      markers: `page AS (
        DELETE FROM record_trash WHERE ctid = ANY(ARRAY(
          SELECT ctid FROM record_trash WHERE table_id = $1 AND reason = 'deleted'
            AND operation_id IN ($3, $4) ORDER BY id LIMIT $5
        )) RETURNING record_id
      )`,
      // Keep the unconsumed suffix restorable if permission is lost between pages.
      json: `ids AS MATERIALIZED (
        SELECT ARRAY(SELECT json_array_elements_text(snapshot::json)) AS items
        FROM table_trash WHERE table_id = $1 AND id = $3
      ), tail AS (
        UPDATE table_trash SET snapshot = array_to_json(ids.items[($5::int + 1):])::text
        FROM ids WHERE table_id = $1 AND id = $3 AND cardinality(ids.items) > $5
      ), page AS MATERIALIZED (
        SELECT unnest(items[1:$5::int]) AS record_id FROM ids
      )`,
    };
    // Keep the (table_id, record_id) probe parameterized by each page row. OFFSET 0
    // prevents flattening and pushing the reason predicate into the probe: on fresh
    // deletions stale statistics can otherwise favor a table-wide partial index scan.
    const removeMarkers = `removed AS (
      DELETE FROM record_trash WHERE ctid = ANY(ARRAY(
        SELECT marker.ctid FROM page p
        CROSS JOIN LATERAL (
          SELECT t.ctid, t.reason, t.operation_id FROM record_trash t
          WHERE t.table_id = $1 AND t.record_id = p.record_id OFFSET 0
        ) marker
        WHERE marker.reason = 'deleted' AND marker.operation_id IN ($3, $4)
      ))
    ),`;
    const more =
      source === 'json'
        ? '(SELECT cardinality(items) > $5 FROM ids)'
        : '(SELECT count(*) = $5 FROM page)';
    const [result] = await prisma.$queryRawUnsafe<Array<{ remaining: boolean }>>(
      `WITH ${pages[source]}, ${source === 'markers' ? '' : removeMarkers}
       written AS (
         INSERT INTO record_trash_receipt(table_id, action_id, deletion_id, record_id, outcome)
         SELECT $1, $2, $3, record_id, 'cleared' FROM page ORDER BY record_id ON CONFLICT DO NOTHING
       ) SELECT ${more} AS remaining`,
      action.tableId,
      action.id,
      deletionId,
      deletionId.startsWith('opr') ? deletionId.slice(3) : deletionId,
      pageSize
    );
    return result.remaining;
  }

  async finishConsumedResetPages(action: Pick<TrashActionFence, 'tableId' | 'id'>) {
    const { tableId } = action;
    const dataPrisma = this.getTrashDataPrismaExecutor(await this.trashDataPrismaForTable(tableId));
    const [actionState] = await dataPrisma.$queryRawUnsafe<
      Array<{ fieldTombstones: unknown; fieldHeads: unknown }>
    >(
      `SELECT result->'fieldTombstones' AS "fieldTombstones",
         result->'fieldHeads' AS "fieldHeads"
       FROM record_trash_action WHERE table_id = $1 AND id = $2`,
      tableId,
      action.id
    );
    const fieldTombstones = this.parseStoredFieldTombstones(actionState?.fieldTombstones);
    const observedFieldHeads = Array.isArray(actionState?.fieldHeads)
      ? (actionState.fieldHeads as unknown[]).flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const { id, createdTime } = entry as { id?: unknown; createdTime?: unknown };
          return typeof id === 'string' && typeof createdTime === 'string'
            ? [{ id, createdTime }]
            : [];
        })
      : [];
    // Once the fenced pages have committed, count each record once across generations.
    // Keep IDs in the data DB unless the metadata DB actually has cleanup work.
    const [recordsOnly] = await dataPrisma.$queryRawUnsafe<Array<{ total: number }>>(
      `SELECT count(DISTINCT record_id)::int AS total FROM record_trash_receipt
       WHERE table_id = $1 AND action_id = $2 AND record_id > ''
         AND outcome IN ('cleared', 'clearedField', 'clearedView')
       HAVING bool_and(outcome = 'cleared')`,
      tableId,
      action.id
    );
    if (recordsOnly) {
      const [metadata] = await this.prismaService.txClient().$queryRaw<{ present: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM ops WHERE collection = ${tableId})
            OR EXISTS (SELECT 1 FROM comment WHERE table_id = ${tableId})
            OR EXISTS (SELECT 1 FROM comment_subscription WHERE table_id = ${tableId}) AS present`;
      if (!metadata.present) {
        await this.cleanupFieldTrashHeads(action, dataPrisma, observedFieldHeads);
        return { view: 0, field: 0, record: recordsOnly.total };
      }
    }
    const counts = { view: 0, field: 0, record: 0 };
    let cursor = '';
    for (;;) {
      const consumed = await dataPrisma.$queryRawUnsafe<
        Array<{ record_id: string; outcome: string }>
      >(
        `SELECT DISTINCT ON (record_id) record_id, outcome FROM record_trash_receipt
         WHERE table_id = $1 AND action_id = $2 AND record_id > $3
           AND outcome IN ('cleared', 'clearedField', 'clearedView') ORDER BY record_id LIMIT $4`,
        tableId,
        action.id,
        cursor,
        IN_CHUNK
      );
      if (!consumed.length) break;
      cursor = consumed[consumed.length - 1]!.record_id;
      const page = await this.cleanResetMetadata(action, consumed, fieldTombstones, dataPrisma);
      counts.view += page.view;
      counts.field += page.field;
      counts.record += page.record;
    }
    await this.cleanupFieldTrashHeads(action, dataPrisma, observedFieldHeads);
    return counts;
  }

  private async cleanupFieldTrashHeads(
    action: Pick<TrashActionFence, 'tableId' | 'id'>,
    dataPrisma: ITrashDataPrisma,
    observedHeads: ReadonlyArray<{ id: string; createdTime: string }>
  ) {
    const { tableId } = action;
    const holdSeconds = fieldTrashUndoHoldSeconds(this.thresholdConfig.undoExpirationTime);
    // Entries held for an undo, past the time an undo of them can exist. Their own jobs remove
    // them too, so while the fields of the table change this leaves them to those.
    await sweepUnderTableLease(this.v2ContainerService, tableId, () =>
      this.trashDataPrismaTransactionForTable(tableId, (prisma) =>
        prisma.$executeRawUnsafe(
          SWEEP_HELD_FIELD_TRASH_SQL,
          tableId,
          FIELD_TRASH_UNDO_TYPE,
          holdSeconds
        )
      )
    );
    if (!observedHeads.length) return;
    const expectedById = new Map(observedHeads.map(({ id, createdTime }) => [id, createdTime]));
    const heads: IEmptiedFieldTrashHead[] = [];
    for (const ids of chunk([...expectedById.keys()], IN_CHUNK)) {
      const rows = await dataPrisma.$queryRawUnsafe<
        Array<{ id: string; generation: string; snapshot: string; createdTime: Date | string }>
      >(
        `SELECT id, ${FIELD_TRASH_GENERATION_SQL} AS generation, snapshot,
           created_time AS "createdTime" FROM table_trash
         WHERE table_id = $1 AND resource_type = $2 AND id = ANY($3::text[])`,
        tableId,
        TableTrashType.Field,
        ids
      );
      for (const row of rows) {
        if (new Date(row.createdTime).toISOString() !== expectedById.get(row.id)) continue;
        const parsed = JSON.parse(row.snapshot) as {
          fields?: Array<{ id?: string }>;
          [FIELD_TRASH_UNDO_READS_KEY]?: unknown;
          [FIELD_TRASH_RECORD_VALUES_KEY]?: unknown;
          replayOperationId?: unknown;
        };
        const fieldIds = (parsed.fields ?? []).flatMap((field) =>
          typeof field?.id === 'string' ? [field.id] : []
        );
        heads.push({
          id: row.id,
          generation: row.generation,
          fieldIds,
          undoReadsValues: parsed[FIELD_TRASH_UNDO_READS_KEY] === true,
          valuesCopied: parsed[FIELD_TRASH_RECORD_VALUES_KEY] === FIELD_TRASH_RECORD_TABLE,
          ...(typeof parsed.replayOperationId === 'string'
            ? { replayOperationId: parsed.replayOperationId }
            : {}),
        });
      }
    }
    if (!heads.length) return;
    const candidateFieldIds = new Set<string>();
    for (const { fieldIds } of heads) {
      for (const id of fieldIds) candidateFieldIds.add(id);
    }
    const missing = new Set(candidateFieldIds);
    const remaining = new Set<string>();
    for (const ids of chunk([...candidateFieldIds], IN_CHUNK)) {
      const fields = await this.prismaService.field.findMany({
        where: { tableId, id: { in: ids } },
        select: { id: true, deletedTime: true },
      });
      for (const { id, deletedTime } of fields) {
        missing.delete(id);
        if (deletedTime !== null) remaining.add(id);
      }
    }
    if (missing.size) {
      const { isMetaFallback } = await this.dataDbClientManager.getDataDatabaseForTable(tableId);
      if (!isMetaFallback) {
        for (const ids of chunk([...missing], IN_CHUNK)) {
          await this.trashDataPrismaTransactionForTable(tableId, async (prisma) => {
            await prisma.attachmentsTable.deleteMany({
              where: { tableId, fieldId: { in: ids } },
            });
          });
        }
      }
    }
    const emptied = heads.filter(({ fieldIds, replayOperationId }) => {
      if (fieldIds.some((id) => remaining.has(id))) return false;
      // A redo that committed its data phase but rolled back metadata leaves live fields.
      // Keep that snapshot until the retry consumes it: it is the only copy of the values.
      // An absent field is missing, not live, so a later reset may still purge the row.
      return !(replayOperationId && fieldIds.some((id) => !missing.has(id)));
    });
    if (emptied.length) await this.removeEmptiedFieldTrash(tableId, emptied, holdSeconds);
  }

  /**
   * Removes the emptied field entries from the trash. The undo entry of a delete whose values
   * were copied holds the id of the row, not the values: such a row leaves the trash but stays
   * for as long as that entry can live. So does one that has the last values for the undo of an
   * earlier delete. While copies are written, the row of a redo whose undo carries the values stays
   * too, without them, as the mark a retry of the redo looks for when the undo history did not hear
   * that it ran; with writes off no such mark is hidden, as an instance that does not know such rows
   * may still run. The delete at the end takes the rest. A row written since it was read stays as it
   * is: it is another delete, that a redo put there.
   */
  private async removeEmptiedFieldTrash(
    tableId: string,
    emptied: ReadonlyArray<IEmptiedFieldTrashHead>,
    holdSeconds: number
  ) {
    const marked = fieldTrashRecordWritesEnabled()
      ? emptied.filter((head) => !head.undoReadsValues && head.replayOperationId)
      : [];
    const asRead = (heads: ReadonlyArray<IEmptiedFieldTrashHead>) =>
      [
        tableId,
        TableTrashType.Field,
        heads.map(toId),
        heads.map(({ generation }) => generation),
      ] as const;
    let longestHold = 0;
    await this.trashDataPrismaTransactionForTable(tableId, async (prisma) => {
      const keep = async (statement: string, heads: ReadonlyArray<IEmptiedFieldTrashHead>) => {
        const keptIds = new Set<string>();
        for (const page of chunk(heads, IN_CHUNK)) {
          const rows = await prisma.$queryRawUnsafe<Array<{ id: string; holdSeconds: number }>>(
            statement,
            ...asRead(page),
            FIELD_TRASH_UNDO_TYPE,
            holdSeconds
          );
          for (const row of rows) {
            keptIds.add(row.id);
            longestHold = Math.max(longestHold, row.holdSeconds);
          }
        }
        return keptIds;
      };
      await keep(
        HOLD_EMPTIED_FIELD_TRASH_SQL,
        emptied.filter((head) => head.undoReadsValues)
      );
      const markedIds = await keep(MARK_EMPTIED_FIELD_REDO_SQL, marked);
      const copied = marked.filter(({ id, valuesCopied }) => valuesCopied && markedIds.has(id));
      for (const ids of chunk(copied.map(toId), IN_CHUNK)) {
        await prisma.$executeRawUnsafe(DELETE_FIELD_TRASH_RECORDS_SQL, ids);
      }
      for (const page of chunk(emptied, IN_CHUNK)) {
        await prisma.$executeRawUnsafe(DELETE_EMPTIED_FIELD_TRASH_SQL, ...asRead(page));
      }
    });
    if (longestHold) this.fieldTrashUndoCleanup.schedule(tableId, longestHold);
  }

  private async cleanResetMetadata(
    action: Pick<TrashActionFence, 'tableId' | 'id'>,
    consumed: Array<{ record_id: string; outcome: string }>,
    fieldTombstones: ReadonlyMap<string, { deletedTime: string; version: number }>,
    dataPrisma: ITrashDataPrisma
  ) {
    const { tableId } = action;
    // The data transaction can have committed before a metadata or attachment cleanup failed.
    // Replay those idempotent operations from its receipts, even after the heads are gone.
    const ids = (kind: string) =>
      consumed.filter((r) => r.outcome === kind).map((r) => r.record_id);
    const deletedViewIds = ids('clearedView');
    const deletedFieldIds = ids('clearedField');
    const deletedRecordIds = ids('cleared');
    const txOptions = { timeout: this.thresholdConfig.bigTransactionTimeout };
    const outcome = await this.prismaService.$tx(async (prisma) => {
      if (deletedViewIds.length) {
        await prisma.view.deleteMany({ where: { id: { in: deletedViewIds } } });
      }
      const purgedFieldIds: string[] = [];
      const alreadyMissingFieldIds: string[] = [];
      const retainedFieldIds: string[] = [];
      if (deletedFieldIds.length) {
        const schema = new URL(getMetaDatabaseUrl()).searchParams.get('schema') || 'public';
        const metaSchema = Prisma.raw(`"${schema.replaceAll('"', '""')}"`);
        const currentById = new Map<
          string,
          { id: string; deletedTime: Date | null; version: number }
        >();
        for (const batch of chunk(deletedFieldIds, IN_CHUNK)) {
          const rows = await prisma.field.findMany({
            where: { tableId, id: { in: batch } },
            select: { id: true, deletedTime: true, version: true },
          });
          for (const row of rows) currentById.set(row.id, row);
        }
        const deletableTombstones: Array<{
          id: string;
          deletedTime: string;
          version: number;
        }> = [];
        for (const fieldId of deletedFieldIds) {
          const observed = fieldTombstones.get(fieldId);
          const current = currentById.get(fieldId);
          if (!current) {
            alreadyMissingFieldIds.push(fieldId);
            continue;
          }
          if (
            !observed ||
            current.deletedTime == null ||
            current.deletedTime.toISOString() !== observed.deletedTime ||
            current.version !== observed.version
          ) {
            retainedFieldIds.push(fieldId);
            continue;
          }
          deletableTombstones.push({ id: fieldId, ...observed });
        }
        for (const batch of chunk(deletableTombstones, IN_CHUNK)) {
          const generations = batch.map(
            ({ id, deletedTime, version }) =>
              Prisma.sql`(${id}::text, ${deletedTime}::timestamp, ${version}::int)`
          );
          const purged = await prisma.$queryRaw<{ id: string }[]>`
              DELETE FROM ${metaSchema}."field" AS field
              USING (VALUES ${Prisma.join(generations)}) AS observed(id, deleted_time, version)
              WHERE field.table_id = ${tableId} AND field.id = observed.id
                AND field.deleted_time = observed.deleted_time AND field.version = observed.version
              RETURNING field.id`;
          purgedFieldIds.push(...purged.map(({ id }) => id));
        }
        const purgedSet = new Set(purgedFieldIds);
        for (const { id } of deletableTombstones) {
          if (!purgedSet.has(id)) retainedFieldIds.push(id);
        }
        if (purgedFieldIds.length) {
          await prisma.taskReference.deleteMany({
            where: {
              OR: [{ fromFieldId: { in: purgedFieldIds } }, { toFieldId: { in: purgedFieldIds } }],
            },
          });
          // Legacy attachment refs live on the metadata route and share this commit.
          await prisma.attachmentsTable.deleteMany({
            where: { tableId, fieldId: { in: purgedFieldIds } },
          });
        }
      }
      const cleanedFieldIds = [...purgedFieldIds, ...alreadyMissingFieldIds];
      const opDocIds = [...deletedViewIds, ...cleanedFieldIds, ...deletedRecordIds];
      for (const docIds of chunk(opDocIds, IN_CHUNK)) {
        await prisma.ops.deleteMany({
          where: { collection: tableId, docId: { in: docIds } },
        });
      }
      return { purgedFieldIds, alreadyMissingFieldIds, retainedFieldIds };
    }, txOptions);
    if (outcome.retainedFieldIds.length) {
      for (const ids of chunk(outcome.retainedFieldIds, IN_CHUNK)) {
        await dataPrisma.$executeRawUnsafe(
          `UPDATE record_trash_receipt SET outcome = 'retainedField'
           WHERE table_id = $1 AND action_id = $2 AND outcome = 'clearedField'
             AND record_id = ANY($3::text[])`,
          tableId,
          action.id,
          ids
        );
      }
    }
    if (deletedFieldIds.length) {
      const cleanupFieldIds = [...outcome.purgedFieldIds, ...outcome.alreadyMissingFieldIds];
      if (cleanupFieldIds.length) {
        const { isMetaFallback } = await this.dataDbClientManager.getDataDatabaseForTable(tableId);
        if (!isMetaFallback) {
          try {
            for (const ids of chunk(cleanupFieldIds, IN_CHUNK)) {
              await this.trashDataPrismaTransactionForTable(tableId, async (dataTx) => {
                await dataTx.attachmentsTable.deleteMany({
                  where: { tableId, fieldId: { in: ids } },
                });
              });
            }
          } catch (error) {
            if (outcome.purgedFieldIds.length) {
              await this.auditTrashReset(
                tableId,
                { resourceType: TrashType.Table, tableId },
                { view: 0, field: outcome.purgedFieldIds.length, record: 0 }
              );
            }
            throw error;
          }
        }
      }
    }
    // Comments were kept while the records sat in the recycle bin so a restore brings
    // them back. The purge runs last: a failure before the trash rows are deleted must
    // leave restorable records with their threads intact, and a failure here only
    // leaves orphans the comment API already hides.
    await this.recordCommentCleanupService.purgeRecordComments(tableId, deletedRecordIds);
    return {
      view: deletedViewIds.length,
      field: outcome.purgedFieldIds.length + outcome.alreadyMissingFieldIds.length,
      record: deletedRecordIds.length,
    };
  }

  async delete(
    trashId: string,
    ignorePermissionCheck = false,
    query?: IDeleteTrashQuery,
    retentionCapability?: TrustedRetentionCapability
  ): Promise<void> {
    if (retentionCapability && ignorePermissionCheck) {
      return this.trustedRetentionContextService.run(retentionCapability, trashId, () =>
        this.deleteAdmitted(trashId, true, query, retentionCapability)
      );
    }
    if (ignorePermissionCheck || retentionCapability) {
      throw new CustomHttpException(
        'Retention cleanup requires an admitted expired-trash capability',
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    return this.deleteAdmitted(trashId, false, query);
  }

  private async deleteAdmitted(
    trashId: string,
    ignorePermissionCheck: boolean,
    query?: IDeleteTrashQuery,
    retentionCapability?: TrustedRetentionCapability
  ): Promise<void> {
    if (query?.force) {
      if (ignorePermissionCheck) {
        throw new CustomHttpException(
          'Force removal requires explicit user authorization',
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      const trash = await this.prismaService.trash.findUnique({ where: { id: trashId } });
      if (!trash) {
        throw new CustomHttpException(`The trash ${trashId} not found`, HttpErrorCode.NOT_FOUND, {
          localization: { i18nKey: 'httpErrors.trash.notFound' },
        });
      }
      if (trash.resourceType !== TrashType.Space) {
        throw new CustomHttpException(
          'Only deleted BYODB spaces can be force removed',
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      const item = { ...trash, resourceType: TrashType.Space };
      const described = await this.describeTrashItemSafely(item);
      await this.spaceService.permanentDeleteSpace(trash.resourceId, false, { force: true });
      await this.auditTrashPermanentDelete(item, described, { force: true });
      return;
    }

    const trash = await this.prismaService.trash
      .findUniqueOrThrow({
        where: { id: trashId },
      })
      .catch(() => {
        throw new CustomHttpException(`The trash ${trashId} not found`, HttpErrorCode.NOT_FOUND, {
          localization: {
            i18nKey: 'httpErrors.trash.notFound',
          },
        });
      });

    const item = { ...trash, resourceType: trash.resourceType as TrashType };
    // The retention sweep (ignorePermissionCheck) has no user to attribute the purge to.
    const described = ignorePermissionCheck ? undefined : await this.describeTrashItemSafely(item);
    const purged = await this.withProjectTrashLock(item, async () => {
      // Read again under the lock: a restore may have taken the row meanwhile.
      const current = await this.prismaService.trash.findUnique({ where: { id: trashId } });
      if (!current) {
        throw new CustomHttpException(`The trash ${trashId} not found`, HttpErrorCode.NOT_FOUND, {
          localization: { i18nKey: 'httpErrors.trash.notFound' },
        });
      }
      const currentItem = { ...current, resourceType: current.resourceType as TrashType };
      const purge = async () => {
        if (await this.isTrashRowStale(currentItem)) {
          await this.prismaService.trash.deleteMany({ where: { id: trashId } });
          return false;
        }
        await this.deleteResource(currentItem, ignorePermissionCheck, retentionCapability);
        return true;
      };
      if (retentionCapability) {
        await this.trustedRetentionContextService.revalidateActive(retentionCapability, trashId);
      }
      return purge();
    });
    if (purged && !ignorePermissionCheck) {
      await this.auditTrashPermanentDelete(item, described);
    }
  }

  private assertRetentionCapability(capability?: TrustedRetentionCapability): void {
    if (!capability) {
      throw new CustomHttpException(
        'Retention cleanup requires an admitted expired-trash capability',
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    this.trustedRetentionContextService.assertActive(capability);
  }

  async deleteResource(
    trash: {
      resourceType: TrashType;
      resourceId: string;
      parentId?: string | null;
    },
    ignorePermissionCheck = false,
    retentionCapability?: TrustedRetentionCapability
  ): Promise<void> {
    if (ignorePermissionCheck) this.assertRetentionCapability(retentionCapability);
    const { resourceType, resourceId, parentId } = trash;
    await this.assertTrashResourcePurgeable(resourceType, resourceId, parentId);
    const handler = this.trashHandlerOrThrow(resourceType);
    await this.purgeWithHandler(
      handler,
      resourceId,
      parentId,
      ignorePermissionCheck,
      retentionCapability
    );
  }

  /**
   * Purges a resource through its kind's handler. One a project holds is checked here, under its
   * descriptor's scope; a space's or project's service checks its own.
   */
  private async purgeWithHandler(
    handler: ITrashResourceHandler,
    resourceId: string,
    parentId: string | null | undefined,
    ignorePermissionCheck: boolean,
    retentionCapability?: TrustedRetentionCapability
  ) {
    const flow = this.trashFlow(ignorePermissionCheck, retentionCapability);
    const { level } = RESOURCE_DESCRIPTORS[handler.type];
    if (level !== ResourceLevel.Node) {
      await handler.purge(level === ResourceLevel.Base ? resourceId : null, [resourceId], flow);
      return;
    }
    // An item inside a trashed folder has the folder as its parent.
    const baseId = await this.resolveTrashBaseId(parentId);
    if (!baseId) {
      throw new CustomHttpException(
        `Project ID is required for deleting ${handler.type} resources`,
        HttpErrorCode.VALIDATION_ERROR,
        { localization: { i18nKey: 'httpErrors.trash.parentNotFound' } }
      );
    }
    if (!ignorePermissionCheck) {
      const accessTokenId = this.cls.get('accessTokenId');
      await this.permissionService.validPermissions(
        baseId,
        [RESOURCE_DESCRIPTORS[handler.type].actions.delete],
        accessTokenId,
        true
      );
    }
    await handler.purge(baseId, [resourceId], flow);
  }
}
