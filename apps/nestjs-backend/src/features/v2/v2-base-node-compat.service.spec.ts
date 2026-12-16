import { getBaseNodeChannel } from '@teable/core';
import {
  BaseId,
  type IDurableProjectionContext,
  TableCreated,
  TableDeleted,
  TableId,
  TableName,
  TableRenamed,
  TableRestored,
  TableTrashed,
} from '@teable/v2-core';
import ShareDB from 'sharedb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateBaseNodeListCacheKey } from '../../performance-cache/generate-keys';
import { TableTrashDirectory, V2TableBaseNodeProjection } from './v2-base-node-compat.service';

vi.mock('../../performance-cache', () => ({
  PerformanceCacheService: class PerformanceCacheService {},
}));

vi.mock('../../share-db/share-db.service', () => ({
  ShareDbService: class ShareDbService {},
}));

const createLocalPresence = () => ({
  submit: vi.fn(),
  destroy: vi.fn(),
});

describe('V2TableBaseNodeProjection', () => {
  const baseId = `bse${'a'.repeat(16)}`;
  const tableId = `tbl${'a'.repeat(16)}`;

  const createEvent = (
    factory: typeof TableCreated | typeof TableTrashed | typeof TableDeleted | typeof TableRestored
  ) =>
    factory.create({
      tableId: TableId.create(tableId)._unsafeUnwrap(),
      baseId: BaseId.create(baseId)._unsafeUnwrap(),
      tableName: TableName.create('Test Table')._unsafeUnwrap(),
      fieldIds: [],
      viewIds: [],
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['create', () => createEvent(TableCreated)],
    ['trash', () => createEvent(TableTrashed)],
    ['delete', () => createEvent(TableDeleted)],
    ['restore', () => createEvent(TableRestored)],
    [
      'rename',
      () =>
        TableRenamed.create({
          tableId: TableId.create(tableId)._unsafeUnwrap(),
          baseId: BaseId.create(baseId)._unsafeUnwrap(),
          previousName: TableName.create('Old')._unsafeUnwrap(),
          nextName: TableName.create('New')._unsafeUnwrap(),
        }),
    ],
  ])('invalidates base-node cache and flushes presence on %s', async (_name, buildEvent) => {
    const localPresence = createLocalPresence();
    const performanceCacheService = {
      del: vi.fn(),
    };
    const shareDbService = {
      shareDbAdapter: { closed: false },
      connect: vi.fn().mockReturnValue({
        getPresence: vi.fn().mockReturnValue({
          create: vi.fn().mockReturnValue(localPresence),
        }),
      }),
    };
    const cls = { get: vi.fn().mockReturnValue(false) };

    const projection = new V2TableBaseNodeProjection(
      performanceCacheService as never,
      shareDbService as never,
      cls as never
    );

    const result = await projection.handle({} as never, buildEvent());

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(performanceCacheService.del).toHaveBeenCalledWith(generateBaseNodeListCacheKey(baseId));
    expect(shareDbService.connect).toHaveBeenCalled();
    expect(localPresence.submit).toHaveBeenCalledWith({ event: 'flush' });
    expect(localPresence.destroy).toHaveBeenCalled();
  });

  it('only invalidates cache when sharedb is closed', async () => {
    const performanceCacheService = {
      del: vi.fn(),
    };
    const shareDbService = {
      shareDbAdapter: { closed: true },
      connect: vi.fn(),
    };
    const cls = { get: vi.fn().mockReturnValue(false) };

    const projection = new V2TableBaseNodeProjection(
      performanceCacheService as never,
      shareDbService as never,
      cls as never
    );

    const result = await projection.handle({} as never, createEvent(TableTrashed));

    expect(result._unsafeUnwrap()).toBeUndefined();
    expect(performanceCacheService.del).toHaveBeenCalledWith(generateBaseNodeListCacheKey(baseId));
    expect(shareDbService.connect).not.toHaveBeenCalled();
  });
});

describe('TableTrashDirectory', () => {
  it('retries a failed ShareDB broadcast and flushes an already connected subscriber on replay', async () => {
    const backend = new ShareDB({ presence: true, doNotForwardSendPresenceErrorsToClient: true });
    const subscriber = backend.connect();
    const baseId = `bse${'b'.repeat(16)}`;
    const message = { baseId, tableId: `tbl${'b'.repeat(16)}` };
    const channel = getBaseNodeChannel(baseId);
    const presence = subscriber.getPresence(channel);
    const flushes: unknown[] = [];
    const cache = { del: vi.fn().mockResolvedValue(undefined) };
    const directory = new TableTrashDirectory(
      cache as never,
      {
        shareDbAdapter: { closed: false },
        connect: () => backend.connect(),
      } as never
    );
    const context = {
      eventId: 'trash-event',
      leaseSignal: AbortSignal.timeout(4000),
    } as IDurableProjectionContext;
    try {
      const subscribed = Promise.withResolvers<void>();
      presence.subscribe((error) => (error ? subscribed.reject(error) : subscribed.resolve()));
      await subscribed.promise;
      presence.on('receive', (id, value) => {
        if (id === channel && value) flushes.push(value);
      });
      let rejectBroadcast = true;
      backend.use('receivePresence', (_request, next) => {
        next(rejectBroadcast ? new Error('injected broadcast failure') : undefined);
      });

      await expect(directory.handle(context, message)).rejects.toThrow(
        'injected broadcast failure'
      );
      expect(flushes).toEqual([]);
      rejectBroadcast = false;
      const replay = await directory.handle(context, message);
      expect(replay._unsafeUnwrap()).toMatchObject({ kind: 'applied' });
      await vi.waitFor(() => expect(flushes).toEqual([{ event: 'flush' }]));
      expect(cache.del).toHaveBeenCalledWith(generateBaseNodeListCacheKey(baseId), {
        throwOnError: true,
      });
    } finally {
      subscriber.close();
      const closed = Promise.withResolvers<void>();
      backend.close(() => closed.resolve());
      await closed.promise;
    }
  });
});
