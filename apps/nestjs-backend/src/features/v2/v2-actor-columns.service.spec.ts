import { AsyncLocalStorage } from 'node:async_hooks';
import { ForbiddenException } from '@nestjs/common';
import { APP_ROBOT_ID } from '@teable/core';
import { ActorId, ok, v2CoreTokens } from '@teable/v2-core';
import { ClsService } from 'nestjs-cls';
import { describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../../types/cls';
import { publishActorColumnsMetadata } from './v2-actor-columns-registration';
import { assertPlatformOperatorActor, V2ActorColumnsService } from './v2-actor-columns.service';

type AuthContext = Partial<Pick<IClsStore, 'user' | 'appId' | 'tempAuthBaseId' | 'accessTokenId'>>;
const operator: IClsStore['user'] = {
  id: 'usrOperator',
  name: 'Operator',
  email: 'operator@example.test',
};

const fixture = (values: AuthContext) => {
  const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
  const prisma = { tableMeta: { findFirst: vi.fn() } };
  const operations = { list: vi.fn().mockResolvedValue(ok({ items: [], total: 0 })) };
  const container = {
    resolve: vi.fn((token) => {
      if (token === v2CoreTokens.schemaOperationRepository) return operations;
      throw new Error('Unexpected dependency in operator status fixture');
    }),
  };
  const containers = { getContainer: vi.fn().mockResolvedValue(container) };
  const contexts = {
    createContext: vi
      .fn()
      .mockResolvedValue({ actorId: ActorId.create(operator.id)._unsafeUnwrap() }),
  };
  const audit = { withOperation: vi.fn(), emitAtomic: vi.fn() };
  const service = new V2ActorColumnsService(
    prisma as never,
    containers as never,
    contexts as never,
    { getDataDatabaseForBase: vi.fn() } as never,
    { assertTableWritable: vi.fn() } as never,
    cls,
    audit as never,
    { get: vi.fn() } as never,
    { publishOpsMap: vi.fn() } as never
  );
  const run = <T>(work: () => T) =>
    cls.run(() => {
      // Match the authenticated strategy's nested CLS store; dotted keys are only
      // selectors for cls.get/set, never literal properties in runWith's store.
      if (values.user) cls.set('user', values.user);
      if (values.appId) cls.set('appId', values.appId);
      if (values.tempAuthBaseId) cls.set('tempAuthBaseId', values.tempAuthBaseId);
      if (values.accessTokenId) cls.set('accessTokenId', values.accessTokenId);
      return work();
    });
  return { cls, prisma, service, containers, operations, run };
};

describe('V2ActorColumnsService platform operator guard', () => {
  it.each<[string, AuthContext]>([
    ['app internal call', { user: operator, appId: 'app123' }],
    ['app token robot', { user: { ...operator, id: APP_ROBOT_ID }, tempAuthBaseId: 'bse123' }],
    ['temporary app auth', { user: operator, tempAuthBaseId: 'bse123' }],
    ['anonymous', { user: { ...operator, id: 'anonymous' } }],
    ['missing session', {}],
  ])('rejects %s even when generic table|update is granted', (_label, values) => {
    const { cls, run } = fixture(values);
    expect(() => run(() => assertPlatformOperatorActor(cls))).toThrow(ForbiddenException);
  });

  it.each<[string, AuthContext]>([
    ['platform session', { user: operator }],
    ['platform PAT', { user: operator, accessTokenId: 'actToken' }],
  ])('allows %s through the actual service ready path', async (_label, values) => {
    const { service, prisma, operations, run } = fixture(values);
    prisma.tableMeta.findFirst.mockResolvedValue({ actorStorageVersion: 1 });
    await expect(run(() => service.enable('bse123', 'tbl123'))).resolves.toMatchObject({
      tableId: 'tbl123',
      actorStorageVersion: 1,
      state: 'ready',
    });
    expect(prisma.tableMeta.findFirst).toHaveBeenCalledOnce();
    expect(operations.list).toHaveBeenCalledOnce();
  });

  it.each([0, 1])(
    'denies a verified App caller at capability version %i before any work',
    async (version) => {
      const appContexts: AuthContext[] = [
        { user: { ...operator, id: APP_ROBOT_ID }, appId: 'app123', tempAuthBaseId: 'bse123' },
        { user: operator, appId: 'app123' },
      ];
      for (const values of appContexts) {
        const { service, prisma, containers, run } = fixture(values);
        prisma.tableMeta.findFirst.mockResolvedValue({ actorStorageVersion: version });
        await expect(run(() => service.enable('bse123', 'tbl123'))).rejects.toBeInstanceOf(
          ForbiddenException
        );
        expect(prisma.tableMeta.findFirst).not.toHaveBeenCalled();
        expect(containers.getContainer).not.toHaveBeenCalled();
      }
    }
  );
});

describe('native actor columns metadata publication', () => {
  it('publishes the committed capability and optimistic version directly to ShareDB', async () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const shareDb = { publishOpsMap: vi.fn().mockResolvedValue(undefined) };
    await cls.run(async () => {
      cls.set('tx', {});
      await publishActorColumnsMetadata(shareDb as never, cls, {
        baseId: 'bseOwn',
        tableId: 'tblOwn',
        tableVersion: 7,
      });
      expect(cls.get('tx.rawOpMaps')).toBeUndefined();
    });
    expect(shareDb.publishOpsMap).toHaveBeenCalledExactlyOnceWith([
      {
        ['tbl_bseOwn']: {
          tblOwn: {
            src: 'unknown',
            seq: 1,
            m: { ts: expect.any(Number) },
            v: 7,
            op: [
              { p: ['actorStorageVersion'], od: 0, oi: 1 },
              { p: ['version'], od: 7, oi: 8 },
            ],
          },
        },
      },
    ]);
  });

  it('retains failed publication as a retryable error for the operation owner', async () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const failure = new Error('ShareDB unavailable');
    const shareDb = { publishOpsMap: vi.fn().mockRejectedValue(failure) };
    await expect(
      cls.run(() =>
        publishActorColumnsMetadata(shareDb as never, cls, {
          baseId: 'bseOwn',
          tableId: 'tblOwn',
          tableVersion: 7,
        })
      )
    ).rejects.toBe(failure);
  });
});

describe('V2ActorColumnsService.enqueueForSystem', () => {
  const systemFixture = () => {
    const cls = new ClsService<IClsStore>(new AsyncLocalStorage());
    const prisma = {
      tableMeta: {
        findFirst: vi.fn().mockResolvedValue({ actorStorageVersion: 0 }),
      },
    };
    const target = {
      baseId: 'bseSys',
      tableId: 'tblSys',
      dbTableName: 'public.tbl_sys',
      connectionId: null,
      internalSchema: null,
      storageEpoch: 'epoch-1',
      tableVersion: 3,
      runtimeRouteKey: 'route-1',
    };
    const operations = {
      list: vi.fn().mockResolvedValue(ok({ items: [], total: 0 })),
      getActorColumnsTarget: vi.fn().mockResolvedValue(ok(target)),
      enqueueActorColumns: vi.fn().mockResolvedValue(
        ok({
          id: 'sgoSys1',
          type: 'table.actor_columns.enable',
          status: 'pending',
          phase: 'pending',
          attempts: 0,
          maxAttempts: 8,
          nextRunAt: new Date(),
          lastError: null,
        })
      ),
    };
    const container = {
      resolve: vi.fn((token) => {
        if (token === v2CoreTokens.schemaOperationRepository) return operations;
        throw new Error('Unexpected dependency in system enqueue fixture');
      }),
    };
    const containers = {
      getContainer: vi.fn().mockResolvedValue(container),
      getContainerForBase: vi.fn().mockResolvedValue(container),
    };
    const observedClsSnapshots: Array<{
      userId: unknown;
      appId: unknown;
      tempAuthBaseId: unknown;
      recordInitiator: unknown;
    }> = [];
    const contexts = {
      createContext: vi.fn(async () => {
        observedClsSnapshots.push({
          userId: cls.get('user.id'),
          appId: cls.get('appId'),
          tempAuthBaseId: cls.get('tempAuthBaseId'),
          recordInitiator: cls.get('recordInitiator'),
        });
        return { actorId: ActorId.create(cls.get('user.id') ?? 'system')._unsafeUnwrap() };
      }),
    };
    const databases = {
      getDataDatabaseForBase: vi.fn().mockResolvedValue({
        url: 'postgresql://localhost/test',
        connectionId: null,
        internalSchema: null,
      }),
    };
    const migrationGuard = { assertTableWritable: vi.fn().mockResolvedValue(undefined) };
    const audit = { withOperation: vi.fn(), emitAtomic: vi.fn() };
    const service = new V2ActorColumnsService(
      prisma as never,
      containers as never,
      contexts as never,
      databases as never,
      migrationGuard as never,
      cls,
      audit as never,
      { get: vi.fn() } as never,
      { publishOpsMap: vi.fn() } as never
    );
    return {
      cls,
      prisma,
      operations,
      containers,
      contexts,
      databases,
      migrationGuard,
      audit,
      service,
      observedClsSnapshots,
    };
  };

  it('runs in a clean system CLS scope, coalesces 60s bursts, and does not trigger @Audit', async () => {
    const f = systemFixture();
    await f.cls.run(async () => {
      f.cls.set('user', { id: APP_ROBOT_ID, name: 'App Robot', email: '' });
      f.cls.set('appId', 'appCaller');
      f.cls.set('tempAuthBaseId', 'bseSys');
      f.cls.set('recordInitiator', { type: 'appUser', id: 'apuCaller' });

      await Promise.all([
        f.service.enqueueForSystem('bseSys', 'tblSys'),
        f.service.enqueueForSystem('bseSys', 'tblSys'),
        f.service.enqueueForSystem('bseSys', 'tblSys'),
      ]);

      // Outer request CLS remains untouched.
      expect(f.cls.get('appId')).toBe('appCaller');
      expect(f.cls.get('recordInitiator')).toEqual({ type: 'appUser', id: 'apuCaller' });
    });

    expect(f.prisma.tableMeta.findFirst).toHaveBeenCalledOnce();
    expect(f.containers.getContainer).not.toHaveBeenCalled();
    expect(f.containers.getContainerForBase).toHaveBeenCalledExactlyOnceWith('bseSys');
    expect(f.operations.list).not.toHaveBeenCalled();
    expect(f.operations.enqueueActorColumns).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ baseId: 'bseSys', tableId: 'tblSys' }),
      { preserveFailed: true }
    );
    expect(f.audit.withOperation).not.toHaveBeenCalled();
    expect(f.audit.emitAtomic).not.toHaveBeenCalled();
    expect(f.observedClsSnapshots.length).toBe(1);
    expect(f.observedClsSnapshots[0]).toEqual({
      userId: 'system',
      appId: undefined,
      tempAuthBaseId: undefined,
      recordInitiator: undefined,
    });
  });

  it('caches confirmed actorStorageVersion 1 tables beyond the 60s cooldown without re-querying', async () => {
    vi.useFakeTimers();
    try {
      const f = systemFixture();
      f.prisma.tableMeta.findFirst.mockResolvedValue({ actorStorageVersion: 1 });
      await f.service.enqueueForSystem('bseSys', 'tblAlreadyEnabled');
      expect(f.prisma.tableMeta.findFirst).toHaveBeenCalledOnce();
      expect(f.containers.getContainer).not.toHaveBeenCalled();
      expect(f.containers.getContainerForBase).not.toHaveBeenCalled();
      expect(f.operations.enqueueActorColumns).not.toHaveBeenCalled();

      // Advance well past the 60s cooldown; confirmed version-1 tables stay cached in the bounded LRU.
      vi.advanceTimersByTime(60 * 60 * 1000);
      await f.service.enqueueForSystem('bseSys', 'tblAlreadyEnabled');
      expect(f.prisma.tableMeta.findFirst).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('swallows infrastructure/migration errors without rejecting the caller', async () => {
    const f = systemFixture();
    f.migrationGuard.assertTableWritable.mockRejectedValueOnce(
      new Error('postgres://secret-dsn-must-not-leak migration active')
    );
    const warn = vi.spyOn(f.service['logger'], 'warn').mockImplementation(() => undefined);
    await expect(f.service.enqueueForSystem('bseSys', 'tblFail')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('secret-dsn-must-not-leak');
  });
});
