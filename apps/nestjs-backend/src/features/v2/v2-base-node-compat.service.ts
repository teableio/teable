import { Injectable, Logger } from '@nestjs/common';
import { getBaseNodeChannel } from '@teable/core';
import type { IBaseNodePresenceFlushPayload } from '@teable/openapi';
import {
  DurableProjectionHandler,
  SameTxProjectionHandler,
  tableTrashedProjectionCodec,
  tableTrashedMessage,
  domainError,
  err,
  v2CoreTokens,
  type IDurableSubscriptionCatalog,
  type ITransactionalProjectionMessageJournal,
  type IDurableProjectionContext,
  type ProjectionMessageJson,
  ProjectionHandler,
  TableCreated,
  TableDeleted,
  TablePropertiesUpdated,
  TableRenamed,
  TableRestored,
  TableTrashed,
  ok,
  type DomainError,
  type IEventHandler,
  type IExecutionContext,
  type Result,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { ClsService } from 'nestjs-cls';
import { PerformanceCacheService } from '../../performance-cache';
import { generateBaseNodeListCacheKey } from '../../performance-cache/generate-keys';
import { ShareDbService } from '../../share-db/share-db.service';
import type { IClsStore } from '../../types/cls';
import { presenceHandler } from '../base-node/helper';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from './v2-projection-registrar';

type TableTreeEvent =
  | TableCreated
  | TableTrashed
  | TableDeleted
  | TableRestored
  | TableRenamed
  | TablePropertiesUpdated;

// The directory tree shows a table's name and icon too: a rename or an icon change made
// through V2 has to reach it the way the legacy path's ops did, or the app's header keeps
// the old name until the tree is next loaded.
@ProjectionHandler(TableCreated)
@ProjectionHandler(TableTrashed)
@ProjectionHandler(TableDeleted)
@ProjectionHandler(TableRestored)
@ProjectionHandler(TableRenamed)
@ProjectionHandler(TablePropertiesUpdated)
export class V2TableBaseNodeProjection implements IEventHandler<TableTreeEvent> {
  constructor(
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly shareDbService: ShareDbService,
    private readonly cls: ClsService<IClsStore & { ignoreBaseNodeListener?: boolean }>
  ) {}

  async handle(
    _context: IExecutionContext,
    event: TableTreeEvent
  ): Promise<Result<void, DomainError>> {
    const ignoreBaseNodeListener = this.cls.get('ignoreBaseNodeListener');
    if (ignoreBaseNodeListener) {
      return ok(undefined);
    }
    const baseId = event.baseId.toString();
    this.performanceCacheService.del(generateBaseNodeListCacheKey(baseId));

    if (this.shareDbService.shareDbAdapter.closed) {
      return ok(undefined);
    }

    presenceHandler<IBaseNodePresenceFlushPayload>(baseId, this.shareDbService, (presence) => {
      presence.submit({
        event: 'flush',
      });
    });

    return ok(undefined);
  }
}

@SameTxProjectionHandler(TableTrashed, { id: 'table.trash.journal' })
export class TableTrashJournal {
  constructor(
    private readonly catalog: IDurableSubscriptionCatalog,
    private readonly journal: ITransactionalProjectionMessageJournal
  ) {}

  async handle(
    context: IExecutionContext,
    event: TableTrashed
  ): Promise<Result<void, DomainError>> {
    const eventId = context.sameTxProjection?.eventId;
    if (!eventId)
      return err(domainError.invariant({ message: 'Missing table deletion event identity' }));
    const snapshot = this.catalog.snapshot(context);
    if (snapshot.isErr()) return err(snapshot.error);
    const routing = snapshot.value.resolve(event);
    if (routing.isErr()) return err(routing.error);
    const payload = tableTrashedProjectionCodec.encode(event);
    if (payload.isErr()) return err(payload.error);
    return (
      await this.journal.append(context, [
        {
          eventId,
          producerEventName: event.name.toString(),
          messageName: tableTrashedProjectionCodec.messageName,
          schemaVersion: 1,
          payload: payload.value,
          route: tableTrashedProjectionCodec.route(event),
          context: {
            actorId: context.actorId.toString(),
            initiator: context.initiator,
            operationAttribution: context.operationAttribution,
          },
          occurredAt: event.occurredAt.toDate(),
          batchId: eventId,
          batchOrdinal: 0,
          catalogGeneration: snapshot.value.generation,
          requiredConsumers: routing.value.durableTargets,
          mode: routing.value.durableMode,
        },
      ])
    ).map(() => undefined);
  }
}

@DurableProjectionHandler(TableTrashed, 'table.trashed.v1', {
  id: 'table.trash.directory',
  idempotency: 'convergent',
})
export class TableTrashDirectory {
  constructor(
    private readonly cache: PerformanceCacheService,
    private readonly shareDbService: ShareDbService
  ) {}

  async handle(context: IDurableProjectionContext, message: ProjectionMessageJson) {
    const { baseId } = tableTrashedMessage.parse(message);
    await this.cache.del(generateBaseNodeListCacheKey(baseId), { throwOnError: true });
    await this.flushDirectory(baseId, context.leaseSignal);
    return ok({
      kind: 'applied',
      effectReceipt: { kind: 'convergent', identity: context.eventId },
    } as const);
  }

  // The request's immediate flush can be lost after commit. Repeating a flush only
  // asks subscribers to refetch the current tree, including a subsequent restore.
  private async flushDirectory(baseId: string, lease: AbortSignal): Promise<void> {
    lease.throwIfAborted();
    if (this.shareDbService.shareDbAdapter.closed) {
      throw new Error('ShareDB closed before directory flush');
    }
    const channel = getBaseNodeChannel(baseId);
    const connection = this.shareDbService.connect();
    const cleanup = new AbortController();
    try {
      await new Promise<void>((resolve, reject) => {
        lease.addEventListener('abort', () => reject(lease.reason), { signal: cleanup.signal });
        const presence = connection.getPresence(channel).create(channel);
        presence.submit({ event: 'flush' }, (error) => {
          if (error) return reject(new Error(error.message));
          if (lease.aborted) return;
          presence.destroy((error) => (error ? reject(new Error(error.message)) : resolve()));
        });
      });
    } finally {
      cleanup.abort();
      connection.close();
    }
  }
}

@V2ProjectionRegistrar()
@Injectable()
export class V2BaseNodeCompatService implements IV2ProjectionRegistrar {
  private readonly logger = new Logger(V2BaseNodeCompatService.name);

  constructor(
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly shareDbService: ShareDbService,
    private readonly cls: ClsService<IClsStore & { ignoreBaseNodeListener?: boolean }>
  ) {}

  registerProjections(container: DependencyContainer): void {
    this.logger.log('Registering V2 base-node compatibility projections');
    container.registerInstance(
      TableTrashJournal,
      new TableTrashJournal(
        container.resolve(v2CoreTokens.durableSubscriptionCatalog),
        container.resolve(v2CoreTokens.projectionMessageJournal)
      )
    );
    container.registerInstance(
      TableTrashDirectory,
      new TableTrashDirectory(this.performanceCacheService, this.shareDbService)
    );

    container.registerInstance(
      V2TableBaseNodeProjection,
      new V2TableBaseNodeProjection(this.performanceCacheService, this.shareDbService, this.cls)
    );
  }
}
