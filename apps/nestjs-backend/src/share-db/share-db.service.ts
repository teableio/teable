import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { FieldOpBuilder, IdPrefix } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { noop } from 'lodash';
import { ClsService } from 'nestjs-cls';
import type { CreateOp, DeleteOp, EditOp } from 'sharedb';
import ShareDBClass from 'sharedb';
import { CacheConfig, ICacheConfig } from '../configs/cache.config';
import { EventEmitterService } from '../event-emitter/event-emitter.service';
import { PermissionService } from '../features/auth/permission.service';
import { SessionHandleService } from '../features/auth/session/session-handle.service';
import {
  USER_ORGANIZATION_RESOLVER,
  type IUserOrganizationResolver,
} from '../features/auth/user-organization-resolver';
import { PerformanceCacheService } from '../performance-cache';
import type { IClsStore } from '../types/cls';
import { Timing } from '../utils/timing';
import { authMiddleware } from './auth.middleware';
import type { IRawOpMap } from './interface';
import { registerLimitedRecordOpsFilter } from './limited-record-ops.middleware';
import { registerLiveOpsAccessCheck } from './live-ops-access.middleware';
import { RealtimeMetricsService } from './metrics/realtime-metrics.service';
import { registerQueryCancellation } from './query-cancellation';
import { registerQueryReconnectCheck } from './query-reconnect';
import { RepairAttachmentOpService } from './repair-attachment-op/repair-attachment-op.service';
import { registerShareUserEmailFilter } from './share-user-email.middleware';
import { ShareDbAdapter } from './share-db.adapter';
import { registerShareVisitorTaskErrorFilter } from './share-visitor-task-error.middleware';
import { RedisPubSub } from './sharedb-redis.pubsub';
import { createTablePermissionCheck } from './table-permission-check';
import { stripInstructionlessComponents } from './utils';
import { registerVersionedSubscribeCheck } from './versioned-subscribe.middleware';
import {
  createCanReadViewShareConfig,
  registerViewShareConfigFilter,
} from './view-share-config.middleware';
import { registerViewShareVisitorOpsFilter } from './view-share-visitor-ops.middleware';

const v2ProjectionOpSourcePrefix = '@@v2-projection:';
const v2ProjectionSubmitSource = '@@v2-projection';

const hasClientStream = (
  agent: unknown
): agent is { stream: { write?: unknown; send?: unknown } } => {
  if (!agent || typeof agent !== 'object') {
    return false;
  }
  if (!('stream' in agent)) {
    return false;
  }

  const stream = (agent as { stream?: unknown }).stream;
  if (!stream || typeof stream !== 'object') {
    return false;
  }

  return 'write' in stream || 'send' in stream;
};

@Injectable()
export class ShareDbService extends ShareDBClass {
  private readonly logger = new Logger(ShareDbService.name);

  constructor(
    readonly shareDbAdapter: ShareDbAdapter,
    private readonly eventEmitterService: EventEmitterService,
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly repairAttachmentOpService: RepairAttachmentOpService,
    @CacheConfig() private readonly cacheConfig: ICacheConfig,
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly sessionHandleService: SessionHandleService,
    private readonly permissionService: PermissionService,
    @Optional() private readonly realtimeMetrics?: RealtimeMetricsService,
    @Optional()
    @Inject(USER_ORGANIZATION_RESOLVER)
    private readonly userOrganizationResolver?: IUserOrganizationResolver
  ) {
    super({
      presence: true,
      doNotForwardSendPresenceErrorsToClient: true,
      db: shareDbAdapter,
      maxSubmitRetries: 3,
    });

    const { redis } = this.cacheConfig;
    if (!redis.uri) {
      throw new Error('Redis URI is required for the ShareDB pub/sub adapter.');
    }
    this.pubsub = new RedisPubSub({ redisURI: redis.uri });

    registerQueryReconnectCheck(this);
    registerQueryCancellation(this);
    authMiddleware(this, {
      sessionHandleService: this.sessionHandleService,
      permissionService: this.permissionService,
      clsService: this.cls,
      prismaService: this.prismaService,
      userOrganizationResolver: this.userOrganizationResolver,
    });
    registerVersionedSubscribeCheck(this, (agent, collection, ids) =>
      this.shareDbAdapter.assertDocsShown(agent, collection, ids)
    );
    registerLiveOpsAccessCheck(this, (agent, collection, ids) =>
      this.shareDbAdapter.assertDocsReadable(agent, collection, ids)
    );
    registerLimitedRecordOpsFilter(this, {
      limits: (agent, collection, fieldIds) =>
        this.shareDbAdapter.recordReadLimits(agent, collection, fieldIds),
      read: (agent, collection, ids, fieldIds) =>
        this.shareDbAdapter.readRecordsAs(agent, collection, ids, fieldIds),
    });
    registerViewShareConfigFilter(this, createCanReadViewShareConfig(this.prismaService));
    registerViewShareVisitorOpsFilter(
      this,
      (agent, docType, tableId) => this.shareDbAdapter.listReadableDocIds(agent, docType, tableId),
      (agent, tableId, ids) => this.shareDbAdapter.listReadableRecordIds(agent.custom, tableId, ids)
    );
    registerShareVisitorTaskErrorFilter(
      this,
      createTablePermissionCheck(this.prismaService, ({ record }) => record?.['record|update'])
    );
    registerShareUserEmailFilter(this);
    this.use('submit', this.onSubmit);

    // broadcast raw op events to client
    this.prismaService.bindAfterTransaction(async () => {
      // Consume both CLS slots synchronously, before the first await, so a
      // following $tx in the same request can never see or lose them.
      const rawOpMaps = this.cls.get('tx.rawOpMaps');
      this.cls.set('tx.rawOpMaps', undefined);
      const clearCacheKeys = this.cls.get('clearCacheKeys');
      this.cls.set('clearCacheKeys', undefined);

      const ops: IRawOpMap[] = [];
      if (rawOpMaps?.length) {
        ops.push(...rawOpMaps);
      }

      if (ops.length) {
        try {
          await this.updateTableMetaByRawOpMap(rawOpMaps);
          await this.publishOpsMap(rawOpMaps);
          this.eventEmitterService.ops2Event(ops);
        } catch (error) {
          // Not awaited by $tx(): an error here would surface as an unhandled
          // rejection and skip the cache flush below.
          this.logger.error(
            `Failed to broadcast ops after transaction: ${error instanceof Error ? error.message : String(error)}`,
            error instanceof Error ? error.stack : undefined
          );
        }
      }

      // clear cache keys
      if (clearCacheKeys?.length) {
        await Promise.all(clearCacheKeys.map((key) => this.performanceCacheService.del(key)));
      }
    });
  }

  getConnection() {
    return this.connect();
  }

  @Timing()
  private async updateTableMetaByRawOpMap(rawOpMap?: IRawOpMap[]) {
    if (!rawOpMap?.length) {
      return;
    }
    const collection = rawOpMap.flatMap((map) => Object.keys(map));
    const tableIds = collection
      .filter(
        (c) =>
          c.startsWith(IdPrefix.Record) ||
          c.startsWith(IdPrefix.View) ||
          c.startsWith(IdPrefix.Field)
      )
      .map((c) => c.split('_')[1]);

    if (!tableIds.length) {
      return;
    }
    await this.prismaService.txClient().tableMeta.updateMany({
      where: { id: { in: tableIds } },
      data: { lastModifiedTime: new Date().toISOString() },
    });
  }

  @Timing()
  async publishOpsMap(rawOpMaps: IRawOpMap[] | undefined) {
    if (!rawOpMaps?.length) {
      return;
    }
    let publishCount = 0;
    const repairAttachmentContext =
      await this.repairAttachmentOpService.getCollectionsAttachmentsContext(rawOpMaps);
    for (const rawOpMap of rawOpMaps) {
      for (const collection in rawOpMap) {
        const data = rawOpMap[collection];
        for (const docId in data) {
          const rawOp = data[docId] as EditOp | CreateOp | DeleteOp;
          rawOp.c = collection;
          rawOp.d = docId;
          const repairedOp = await this.repairAttachmentOpService.repairAttachmentOp(
            rawOp,
            repairAttachmentContext
          );
          if (this.publishOp(collection, docId, repairedOp)) {
            publishCount++;
          }
        }
      }
    }
    if (publishCount > 0) {
      this.realtimeMetrics?.recordOpsPublished(publishCount);
    }
  }

  // Every subscriber applies a published op verbatim, so a json0 component it
  // cannot read must never leave here (see utils.ts). Returns whether the op
  // went out at all.
  private publishOp(collection: string, docId: string, op: EditOp | CreateOp | DeleteOp): boolean {
    const publishableOp = stripInstructionlessComponents(op);
    if (!publishableOp) {
      this.logger.debug(
        `skip publishing an op without a json0 instruction: ${collection} ${docId}`
      );
      return false;
    }
    this.pubsub.publish([collection, `${collection}.${docId}`], publishableOp, noop);
    if (this.shouldForwardToRecordChannel(publishableOp)) {
      this.forwardToRecordChannel(collection.split('_')[1], publishableOp);
    }
    return true;
  }

  // synthetic ops that only wake record query polling, never doc subscribers
  // (no doc id): import progress and manual row reorder
  publishRecordChannel(tableId: string, rawOp: EditOp | CreateOp | DeleteOp) {
    this.pubsub.publish([`${IdPrefix.Record}_${tableId}`], rawOp, noop);
  }

  // field options shape record query result semantics (e.g. select choice
  // order drives sorting) without emitting record ops, so their changes must
  // wake record query subscriptions; the adapter's skipPoll narrows the
  // fan-out to subscriptions referencing the field. View condition changes
  // are not forwarded: clients inline view conditions into the query and
  // resubscribe on change. Manual row reorder emits a synthetic record op
  // itself (see ViewOpenApiService.publishRowOrderChange)
  private shouldForwardToRecordChannel(rawOp: EditOp | CreateOp | DeleteOp) {
    const fieldKeys = ['options'];
    return rawOp.op?.some((op) =>
      fieldKeys.includes(FieldOpBuilder.editor.setFieldProperty.detect(op)?.key as string)
    );
  }

  private forwardToRecordChannel(tableId: string, rawOp: EditOp | CreateOp | DeleteOp) {
    this.pubsub.publish([`${IdPrefix.Record}_${tableId}`], rawOp, noop);
  }

  private readonly onSubmit = (
    context: ShareDBClass.middleware.SubmitContext,
    next: (err?: unknown) => void
  ) => {
    const submitSource =
      ((context as ShareDBClass.middleware.SubmitContext & { options?: { source?: unknown } })
        .options?.source as unknown) ??
      ((context as ShareDBClass.middleware.SubmitContext & { extra?: { source?: unknown } }).extra
        ?.source as unknown);
    if (submitSource === v2ProjectionSubmitSource) {
      return next();
    }

    const opSource = typeof context.op.src === 'string' ? context.op.src : '';
    if (opSource.startsWith(v2ProjectionOpSourcePrefix)) {
      return next();
    }

    if (!hasClientStream(context.agent)) {
      return next();
    }

    const [docType] = context.collection.split('_');

    if (docType !== IdPrefix.Record || !context.op.op) {
      this.realtimeMetrics?.recordOperationError('invalid_doc_type');
      return next(new Error('only record op can be committed'));
    }
    this.realtimeMetrics?.recordOperationSubmit();
    next();
  };
}
