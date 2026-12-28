import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { HttpError, HttpErrorCode, IdPrefix } from '@teable/core';
import ShareDB from 'sharedb';
import { vi } from 'vitest';
import { RETRY_MS } from './access-ended';
import { authMiddleware, INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import { GlobalModule } from '../global/global.module';
import { RawOpType } from './interface';
import { createLimitedRecordOpsFilter } from './limited-record-ops.middleware';
import { createLiveOpsAccessCheck } from './live-ops-access.middleware';
import { ShareDbAdapter } from './share-db.adapter';
import { ShareDbModule } from './share-db.module';
import { ShareDbService } from './share-db.service';

describe('ShareDb', () => {
  let provider: ShareDbService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, ShareDbModule],
    }).compile();

    provider = module.get<ShareDbService>(ShareDbService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(provider).toBeDefined();
  });

  it('returns empty snapshots for stale query ids missing from snapshot bulk', async () => {
    const cls = {
      get: vi.fn(() => undefined),
      runWith: vi.fn((_store, fn) => fn()),
    };
    const recordService = {
      getSnapshotBulk: vi.fn().mockResolvedValue([
        {
          id: 'recExisting',
          v: 2,
          type: 'json0',
          data: { id: 'recExisting', fields: {} },
        },
      ]),
    };
    const adapter = new ShareDbAdapter(
      cls as never,
      {} as never,
      recordService as never,
      {} as never,
      {} as never,
      {} as never
    );

    const snapshots = await new Promise<
      Record<string, { v: number; type: string | null; data?: unknown }>
    >((resolve, reject) => {
      adapter.getSnapshotBulk(
        `${IdPrefix.Record}_tblTest`,
        ['recExisting', 'recDeleted'],
        undefined,
        { cookie: 'teable-session=test' },
        (error, data) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(data as Record<string, { v: number; type: string | null; data?: unknown }>);
        }
      );
    });

    expect(snapshots.recExisting.v).toBe(2);
    expect(snapshots.recDeleted).toMatchObject({
      v: 0,
      type: null,
      data: undefined,
    });
  });

  // it('create simple document', (done) => {
  //   const randomTitle = `B:${Math.floor(Math.random() * 1000)}`;
  //   const doc = provider.connect().get('books', randomTitle);
  //   doc.create({ title: randomTitle }, function (error) {
  //     if (error) throw error;
  //     doc.submitOp({ p: ['author'], oi: 'George Orwell' }, undefined, (error: unknown) => {
  //       if (error) throw error;
  //       console.log('submit succeed!');
  //       done();
  //     });
  //   });
  // }, 1000);
});

describe('ShareDB internal field snapshot admission', () => {
  const fetchField = async (remote: boolean, userId?: string) => {
    const storedRead = vi.fn().mockResolvedValue([
      {
        id: 'fldInternal',
        name: 'Internal',
        type: 'singleLineText',
        version: 7,
        options: '{}',
        meta: '{"secret":true}',
      },
    ]);
    const nativeRead = vi
      .fn()
      .mockResolvedValue([
        { id: 'fldInternal', v: 8, type: 'json0', data: { id: 'fldInternal', name: 'Authorized' } },
      ]);
    const cls = { get: (key: string) => (key === 'user.id' ? userId : undefined) };
    const adapter = new ShareDbAdapter(
      cls as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      { txClient: () => ({ field: { findMany: storedRead } }) } as never,
      { get: () => ({ getSnapshotBulk: nativeRead }) } as never
    );
    const backend = new ShareDB({ db: adapter });
    authMiddleware(backend);
    const connection = remote
      ? backend.connect(undefined, { headers: {}, url: '/socket' })
      : backend.connect();
    try {
      await vi.waitFor(() => expect(connection.state).toBe('connected'));
      const doc = connection.get('fld_tblInternal', 'fldInternal');
      const fetched = Promise.withResolvers<unknown>();
      doc.fetch((error) => fetched.resolve(error));
      const error = await fetched.promise;
      return { error, data: doc.data, version: doc.version, storedRead, nativeRead };
    } finally {
      connection.close();
      const closed = Promise.withResolvers<void>();
      backend.close(() => closed.resolve());
      await closed.promise;
    }
  };

  it('serves bounded actorless metadata only over the trusted in-process transport', async () => {
    const result = await fetchField(false);
    expect(result.error).toBeFalsy();
    expect(result.version).toBe(7);
    expect(result.data).toMatchObject({ id: 'fldInternal', name: 'Internal' });
    expect(result.data).not.toHaveProperty('meta');
    expect(result.storedRead).toHaveBeenCalledWith({
      where: { tableId: 'tblInternal', id: { in: ['fldInternal'] } },
    });
    expect(result.nativeRead).not.toHaveBeenCalled();
  });

  it('uses the existing CLS actor for trusted internal reads', async () => {
    const result = await fetchField(false, 'usrActual');
    expect(result.error).toBeFalsy();
    expect(result.data).toMatchObject({ name: 'Authorized' });
    expect(result.nativeRead).toHaveBeenCalledWith('tblInternal', ['fldInternal']);
    expect(result.storedRead).not.toHaveBeenCalled();
  });

  it('denies a remote connection with no session or share credentials', async () => {
    const result = await fetchField(true);
    expect(result.error).toBeTruthy();
    expect(result.nativeRead).not.toHaveBeenCalled();
    expect(result.storedRead).not.toHaveBeenCalled();
  });
});

describe('ShareDB ops catch-up authorization', () => {
  const setup = (
    overrides: {
      probe?: (tableId: string, query: { selectedRecordIds?: string[] }) => Promise<unknown>;
      limits?: () => Promise<unknown>;
      sharedTableId?: string;
      shareMeta?: string;
      filter?: string;
    } = {}
  ) => {
    const probe = vi.fn(overrides.probe ?? (() => Promise.resolve({ ids: ['docProbe'] })));
    const limits = vi.fn(overrides.limits ?? (() => Promise.resolve(undefined)));
    const records = vi.fn().mockResolvedValue([{ id: 'recOne', data: { id: 'recOne' } }]);
    const runWith = vi.fn((_store: object, fn: () => unknown) => fn());
    const versionMap = vi.fn().mockResolvedValue({});
    const version = vi.fn().mockResolvedValue({ version: -1, type: RawOpType.Del });
    const readonly = {
      getDocIdsByQuery: probe,
      getReadLimits: limits,
      getSnapshotBulk: records,
      getVersionAndTypeMap: versionMap,
      getVersionAndType: version,
    };
    const {
      sharedTableId,
      shareMeta = JSON.stringify({ includeRecords: true }),
      filter = null,
    } = overrides;
    const findSharedView = vi
      .fn()
      .mockResolvedValue(sharedTableId ? { tableId: sharedTableId, shareMeta, filter } : null);
    const adapter = new ShareDbAdapter(
      { get: () => ({ interactiveQueryAbort: 'of a query' }), runWith } as never,
      readonly as never,
      readonly as never,
      readonly as never,
      readonly as never,
      {} as never,
      undefined,
      { txClient: () => ({ view: { findFirst: findSharedView } }) } as never
    );
    const bulk = (collection: string, options: unknown) => {
      const done = Promise.withResolvers<unknown>();
      adapter.getOpsBulk(collection, { docProbe: 0 }, undefined, options as never, (error) =>
        done.resolve(error)
      );
      return done.promise;
    };
    const single = (collection: string, options: unknown) => {
      const done = Promise.withResolvers<unknown>();
      adapter.getOps(collection, 'docProbe', 0, null, options as never, (error) =>
        done.resolve(error)
      );
      return done.promise;
    };
    const bulkOps = (collection: string, from: Record<string, number>, options: unknown) => {
      const done = Promise.withResolvers<unknown>();
      adapter.getOpsBulk(collection, from, undefined, options as never, (error, data) =>
        done.resolve(error ?? data)
      );
      return done.promise;
    };
    const singleOps = (collection: string, id: string, from: number, options: unknown) => {
      const done = Promise.withResolvers<unknown>();
      adapter.getOps(collection, id, from, null, options as never, (error, data) =>
        done.resolve(error ?? data)
      );
      return done.promise;
    };
    return {
      adapter,
      bulk,
      bulkOps,
      single,
      singleOps,
      probe,
      limits,
      records,
      runWith,
      versionMap,
      version,
      findSharedView,
    };
  };

  const withCookie = () => ({ agentCustom: { cookie: 'session=whatever' } });

  it('refuses a connection that carries no credential, before any read', async () => {
    const { bulk, probe, versionMap } = setup();

    expect(await bulk('fld_tblOther', { agentCustom: {} })).toBeTruthy();
    expect(probe).not.toHaveBeenCalled();
    expect(versionMap).not.toHaveBeenCalled();
  });

  it('refuses a credential the authorized route does not accept, before any read', async () => {
    const { bulk, probe, versionMap } = setup({
      probe: () => Promise.reject(new Error('403')),
    });

    expect(await bulk('fld_tblOther', withCookie())).toBeTruthy();
    expect(probe).toHaveBeenCalledWith('tblOther', {});
    expect(versionMap).not.toHaveBeenCalled();
  });

  it('applies the same check to a single-document catch-up', async () => {
    const { single, version } = setup({ limits: () => Promise.reject(new Error('403')) });

    expect(await single('rec_tblOther', withCookie())).toBeTruthy();
    expect(version).not.toHaveBeenCalled();
  });

  it('applies it to table documents too', async () => {
    const { bulk, probe, versionMap } = setup({
      probe: () => Promise.reject(new Error('403')),
    });

    expect(await bulk('tbl_bseOther', withCookie())).toBeTruthy();
    expect(probe).toHaveBeenCalledWith('bseOther', {});
    expect(versionMap).not.toHaveBeenCalled();
  });

  it('serves a connection the authorized route accepts, asking once per collection', async () => {
    const { bulk, single, probe, limits, versionMap, version } = setup();
    const options = withCookie();

    expect(await bulk('rec_tblOwn', options)).toBeFalsy();
    expect(await single('rec_tblOwn', options)).toBeFalsy();

    expect(limits).toHaveBeenCalledTimes(1);
    expect(limits).toHaveBeenCalledWith('tblOwn');
    expect(probe).not.toHaveBeenCalled();
    expect(versionMap).toHaveBeenCalledWith('tblOwn', ['docProbe']);
    expect(version).toHaveBeenCalledWith('tblOwn', 'docProbe');
  });

  it('serves no ops of a table the connection is not shown, though it reads the others', async () => {
    const { bulkOps, adapter, versionMap, version } = setup({
      probe: () => Promise.resolve({ ids: ['tblShown'] }),
    });
    const options = { agentCustom: { baseShareId: 'shrOneTable' } };

    const ops = await bulkOps('tbl_bseOwn', { tblShown: 5, tblHidden: 0 }, options);
    expect(versionMap).toHaveBeenCalledWith('bseOwn', ['tblShown']);
    expect(ops).toMatchObject({ tblHidden: [] });

    const single = Promise.withResolvers<unknown>();
    adapter.getOps('tbl_bseOwn', 'tblHidden', 0, null, options as never, (error, data) =>
      single.resolve(error ?? data)
    );
    expect(await single.promise).toEqual([]);
    expect(version).not.toHaveBeenCalled();
  });

  it('refuses a subscription to a table the connection is not shown', async () => {
    const { adapter } = setup({ probe: () => Promise.resolve({ ids: ['tblShown'] }) });
    const agent = { custom: { baseShareId: 'shrOneTable' } };

    await expect(
      adapter.assertDocsReadable(agent, 'tbl_bseOwn', ['tblShown'])
    ).resolves.toBeUndefined();
    await expect(
      adapter.assertDocsReadable(agent, 'tbl_bseOwn', ['tblShown', 'tblHidden'])
    ).rejects.toMatchObject({ code: HttpErrorCode.RESTRICTED_RESOURCE });
  });

  it('asks again for a document younger than the answer it keeps', async () => {
    const ids = ['fldOld'];
    const { adapter, probe } = setup({ probe: () => Promise.resolve({ ids: [...ids] }) });
    const agent = { custom: { cookie: 'session=whatever' } };

    await adapter.assertDocsReadable(agent, 'fld_tblOwn', ['fldOld']);
    ids.push('fldNew');
    await expect(
      adapter.assertDocsReadable(agent, 'fld_tblOwn', ['fldNew'])
    ).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('tells a read that is refused from one that could not be checked', async () => {
    const answers = [new HttpError('gone', 403), new HttpError('busy', 503), new Error('no reply')];
    const { adapter } = setup({ limits: () => Promise.reject(answers.shift()) });
    const agent = { custom: { cookie: 'session=whatever' } };
    const ask = () => adapter.assertDocsReadable(agent, 'rec_tblOwn', ['recOne']);

    await expect(ask()).rejects.toMatchObject({ code: HttpErrorCode.RESTRICTED_RESOURCE });
    for (let failure = 0; failure < 2; failure++) {
      await expect(ask()).rejects.toMatchObject({
        code: HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE,
      });
    }
  });

  it('asks again after a refusal', async () => {
    let accept = false;
    const { bulk, limits } = setup({
      limits: () =>
        accept ? Promise.resolve(undefined) : Promise.reject(new HttpError('gone', 403)),
    });
    const options = withCookie();

    expect(await bulk('rec_tblOwn', options)).toBeTruthy();
    accept = true;
    expect(await bulk('rec_tblOwn', options)).toBeFalsy();
    expect(limits).toHaveBeenCalledTimes(2);
  });

  it('asks once for all the catch-ups that arrive while nobody can tell', async () => {
    vi.useFakeTimers();
    try {
      let down = true;
      const { bulk, single, limits, version, versionMap } = setup({
        limits: () => (down ? Promise.reject(new HttpError('busy', 503)) : Promise.resolve()),
      });
      const options = withCookie();

      for (let fetches = 0; fetches < 20; fetches++) {
        const error = await (fetches % 2 ? bulk : single)('rec_tblOwn', options);
        expect(error).toMatchObject({ code: HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE });
        vi.advanceTimersByTime(100);
      }
      expect(limits).toHaveBeenCalledTimes(1);
      expect(version).not.toHaveBeenCalled();
      expect(versionMap).not.toHaveBeenCalled();

      down = false;
      vi.advanceTimersByTime(RETRY_MS);
      expect(await single('rec_tblOwn', options)).toBeFalsy();
      expect(limits).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what is not shown of the records, and asks again for a field it does not know', async () => {
    vi.useFakeTimers();
    try {
      const fields: Record<string, boolean> = { fldOld: true };
      const { adapter, limits } = setup({
        limits: () => Promise.resolve({ fields: { ...fields }, decidedBy: [] }),
      });
      const agent = { custom: { cookie: 'session=whatever' } };
      const ask = (fieldId: string) => adapter.recordReadLimits(agent, 'rec_tblOwn', [fieldId]);

      await adapter.assertDocsReadable(agent, 'rec_tblOwn', ['recOne']);
      vi.advanceTimersByTime(400);
      expect(await ask('fldOld')).toMatchObject({ fields: { fldOld: true } });
      expect(limits).toHaveBeenCalledTimes(1);

      // Not at once for each of the edits, but none is answered without knowing the field
      fields.fldNew = false;
      const answered = vi.fn();
      const asked = ask('fldNew').then(answered);
      await vi.advanceTimersByTimeAsync(599);
      expect(answered).not.toHaveBeenCalled();
      expect(limits).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await asked;
      expect(answered.mock.calls[0][0]).toMatchObject({ fields: { fldNew: false } });
      expect(limits).toHaveBeenCalledTimes(2);

      fields.fldNewer = true;
      vi.advanceTimersByTime(1000);
      expect(await ask('fldNewer')).toMatchObject({ fields: { fldNewer: true } });
      expect(limits).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a limited member', { fields: { fldName: true, fldSecret: false }, decidedBy: [] }, 1],
    ['a member without limits', undefined, 2],
  ])('asks once for all that %s hears while nobody can tell', async (_label, known, heard) => {
    vi.useFakeTimers();
    try {
      let down = false;
      const { adapter, limits } = setup({
        limits: () => (down ? Promise.reject(new HttpError('busy', 503)) : Promise.resolve(known)),
      });
      const agent = { custom: { cookie: 'session=whatever' } };
      const check = createLiveOpsAccessCheck((...args) => adapter.assertDocsReadable(...args));
      const cut = createLimitedRecordOpsFilter({
        limits: (...args) => adapter.recordReadLimits(...args),
        read: (...args) => adapter.readRecordsAs(...args),
      });
      /** How many of the two fields it edits the connection is sent. */
      const hear = async () => {
        const op = { op: ['fldName', 'fldSecret'].map((id) => ({ p: ['fields', id], oi: 'v' })) };
        const context = { agent, collection: 'rec_tblOwn', id: 'recOne', op };
        for (const middleware of [check, cut]) {
          await new Promise<void>((resolve, reject) =>
            middleware(context, (error) => (error ? reject(error) : resolve()))
          );
        }
        return op.op.length;
      };

      expect(await hear()).toBe(heard);
      down = true;
      vi.advanceTimersByTime(60_000);
      limits.mockClear();
      for (let edits = 0; edits < 50; edits++) {
        expect(await hear()).toBe(heard);
        vi.advanceTimersByTime(100);
      }
      expect(limits).toHaveBeenCalledTimes(1);

      down = false;
      vi.advanceTimersByTime(RETRY_MS);
      expect(await hear()).toBe(heard);
      expect(limits).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('what a catch-up carries of a record', () => {
    const byStatus = {
      fields: { fldName: true, fldNote: true, fldStatus: true, fldSecret: false },
      decidedBy: ['fldStatus'],
    };
    /** A row the role hides, of which the snapshot shows the primary field and what may be done. */
    const hiddenRow = (id: string) => ({
      id,
      v: 6,
      type: 'json0',
      data: {
        id,
        fields: { fldName: `name of ${id}` },
        lastModifiedByActorId: null,
        permissions: { update: { fldName: false } },
        undeletable: true,
      },
    });
    const wholeOf = (id: string) => [
      { p: ['fields', 'fldName'], oi: `name of ${id}` },
      { p: ['fields', 'fldNote'], oi: null },
      { p: ['fields', 'fldStatus'], oi: null },
      { p: ['lastModifiedByActorId'], oi: null },
      { p: ['permissions'], oi: { update: { fldName: false } } },
      { p: ['undeletable'], oi: true },
    ];
    /** Runs what the adapter answered through the filter of live edits, as ShareDB does. */
    const hear = async (
      adapter: ShareDbAdapter,
      options: { agentCustom: object },
      ops: object[]
    ) => {
      const cut = createLimitedRecordOpsFilter({
        limits: (...args) => adapter.recordReadLimits(...args),
        read: (...args) => adapter.readRecordsAs(...args),
      });
      const agent = { custom: options.agentCustom, closed: false };
      for (const op of ops) {
        const context = { agent, collection: 'rec_tblOwn', id: 'recOne', op };
        await new Promise<void>((resolve, reject) =>
          cut(context, (error) => (error ? reject(error) : resolve()))
        );
      }
      return ops;
    };

    it('empties what a row no longer shows a limited member, and says what may be done', async () => {
      const { adapter, singleOps, limits, records, version } = setup({
        limits: () => Promise.resolve(byStatus),
      });
      version.mockResolvedValue({ version: 5, type: RawOpType.Edit });
      records.mockResolvedValue([hiddenRow('recOne')]);
      const options = withCookie();

      const ops = (await singleOps('rec_tblOwn', 'recOne', 4, options)) as { op?: unknown }[];
      expect(ops).toMatchObject([{ v: 4 }, { v: 5, op: wholeOf('recOne') }]);
      expect(ops[0]).not.toHaveProperty('op');
      expect(ops[1].op).toHaveLength(wholeOf('recOne').length);

      // It is what the connection's own snapshot shows: sent as it is, without another read
      expect(await hear(adapter, options, ops)).toMatchObject([
        { v: 4 },
        { op: wholeOf('recOne') },
      ]);
      expect(records).toHaveBeenCalledTimes(1);
      expect(limits).toHaveBeenCalledTimes(1);
    });

    it('does the same for many records at once, with one read', async () => {
      const { bulkOps, records, versionMap } = setup({ limits: () => Promise.resolve(byStatus) });
      versionMap.mockResolvedValue({
        recOne: { version: 5, type: RawOpType.Edit },
        recTwo: { version: 0, type: RawOpType.Create },
      });
      records.mockResolvedValue([hiddenRow('recOne'), hiddenRow('recTwo')]);

      const ops = await bulkOps('rec_tblOwn', { recOne: 5, recTwo: 0 }, withCookie());
      expect(ops).toMatchObject({
        recOne: [{ v: 5, op: wholeOf('recOne') }],
        recTwo: [{ v: 0, create: { data: hiddenRow('recTwo').data } }],
      });
      expect(records).toHaveBeenCalledTimes(1);
    });

    it('shows a field the snapshot has though the answer it keeps does not know it', async () => {
      const { singleOps, records, version } = setup({ limits: () => Promise.resolve(byStatus) });
      version.mockResolvedValue({ version: 5, type: RawOpType.Edit });
      records.mockResolvedValue([
        { id: 'recOne', data: { id: 'recOne', fields: { fldName: 'n', fldLater: 'l' } } },
      ]);

      const [{ op }] = (await singleOps('rec_tblOwn', 'recOne', 5, withCookie())) as never[];
      expect(op).toEqual([
        { p: ['fields', 'fldName'], oi: 'n' },
        { p: ['fields', 'fldNote'], oi: null },
        { p: ['fields', 'fldStatus'], oi: null },
        { p: ['fields', 'fldLater'], oi: 'l' },
      ]);
    });

    it('leaves the catch-up of a member without limits as it was', async () => {
      const { adapter, singleOps, records, version } = setup();
      version.mockResolvedValue({ version: 5, type: RawOpType.Edit });
      records.mockResolvedValue([hiddenRow('recOne')]);
      const options = withCookie();

      const ops = (await singleOps('rec_tblOwn', 'recOne', 5, options)) as { op: unknown }[];
      const actors = ['createdByActorType', 'createdByActorId', 'lastModifiedByActorType'];
      const sent = [
        { p: ['fields', 'fldName'], oi: 'name of recOne' },
        ...[...actors, 'lastModifiedByActorId'].map((key) => ({ p: [key], oi: null })),
      ];
      expect(ops).toMatchObject([{ v: 5 }]);
      expect(ops[0].op).toEqual(sent);
      expect(await hear(adapter, options, ops)).toMatchObject([{ op: sent }]);
      expect(records).toHaveBeenCalledTimes(1);
    });
  });

  it('reads records as the connection, whatever becomes of the query it is polling', async () => {
    const { adapter, records, runWith } = setup();
    const agent = { custom: { cookie: 'session=whatever' } };

    const read = await adapter.readRecordsAs(agent, 'rec_tblOwn', ['recOne'], ['fldName']);
    expect([...read]).toEqual([['recOne', { id: 'recOne' }]]);
    expect(records).toHaveBeenCalledWith('tblOwn', ['recOne'], { fldName: true });
    expect(runWith.mock.lastCall?.[0]).toMatchObject({
      cookie: 'session=whatever',
      interactiveQueryAbort: undefined,
    });
  });

  it('keeps a view share to the table it shares', async () => {
    const { bulk, probe, versionMap, findSharedView } = setup({ sharedTableId: 'tblShared' });
    const options = { agentCustom: { shareId: 'shrView' } };

    expect(await bulk('rec_tblOther', options)).toBeTruthy();
    expect(findSharedView).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { shareId: 'shrView', enableShare: true, deletedTime: null },
      })
    );
    expect(probe).not.toHaveBeenCalled();
    expect(versionMap).not.toHaveBeenCalled();

    expect(await bulk('rec_tblShared', options)).toBeFalsy();
    expect(probe).toHaveBeenCalledWith('tblShared', { take: 1 });
  });

  it('keeps a view share to the rows its view shows', async () => {
    const isOpen = { fieldId: 'fldStatus', operator: 'is', value: 'open' };
    const probe = vi.fn(async (_tableId: string, query: { selectedRecordIds?: string[] }) => ({
      ids: (query.selectedRecordIds ?? ['recShown']).filter((id) => id === 'recShown'),
    }));
    const { adapter, bulkOps, runWith, versionMap } = setup({
      sharedTableId: 'tblShared',
      filter: JSON.stringify({ conjunction: 'and', filterSet: [isOpen] }),
      probe,
    });
    const custom = { shareId: 'shrView' };

    await bulkOps('rec_tblShared', { recShown: 9, recOutside: 9 }, { agentCustom: custom });
    expect(versionMap).toHaveBeenCalledWith('tblShared', ['recShown']);
    expect(probe).toHaveBeenLastCalledWith('tblShared', {
      selectedRecordIds: ['recShown', 'recOutside'],
      take: 2,
    });
    // Asked for an edit, so it does not end with the query that is being polled
    expect(runWith.mock.lastCall?.[0]).toMatchObject({ interactiveQueryAbort: undefined });
    await expect(
      adapter.assertDocsShown({ custom }, 'rec_tblShared', ['recOutside'])
    ).rejects.toMatchObject({ code: HttpErrorCode.RESTRICTED_RESOURCE });
    await expect(
      adapter.assertDocsShown({ custom }, 'rec_tblShared', ['recShown'])
    ).resolves.toBeUndefined();
    // Whoever reads the table itself is not kept to the view
    await expect(
      adapter.assertDocsShown({ custom: { cookie: 'session' } }, 'rec_tblShared', ['recOutside'])
    ).resolves.toBeUndefined();
    // Whether the table may be read at all is the same for each of its rows
    await expect(
      adapter.assertDocsReadable({ custom }, 'rec_tblShared', ['recOutside'])
    ).resolves.toBeUndefined();
  });

  it('does not ask row by row when the view leaves none out', async () => {
    const { adapter, probe } = setup({
      sharedTableId: 'tblShared',
      filter: JSON.stringify({ conjunction: 'and', filterSet: [] }),
    });
    const custom = { shareId: 'shrView' };
    await adapter.assertDocsShown({ custom }, 'rec_tblShared', ['recAny']);
    expect(probe.mock.calls).toEqual([['tblShared', { take: 1 }]]);
  });

  it('gives no records to the visitor of a share without them', async () => {
    const { bulk, versionMap } = setup({ sharedTableId: 'tblShared', shareMeta: '{}' });
    const options = { agentCustom: { shareId: 'shrForm' } };

    expect(await bulk('rec_tblShared', options)).toBeTruthy();
    expect(versionMap).not.toHaveBeenCalled();
    expect(await bulk('fld_tblShared', options)).toBeFalsy();
  });

  it('does not ask for the trusted in-process transport', async () => {
    const { bulk, probe, versionMap } = setup();

    expect(
      await bulk('fld_tblAny', { agentCustom: { [INTERNAL_SHAREDB_CONNECTION]: true } })
    ).toBeFalsy();
    expect(probe).not.toHaveBeenCalled();
    expect(versionMap).toHaveBeenCalled();
  });

  it('leaves the submit pipeline, which reads ops without a connection, as it was', async () => {
    const { single, probe, version } = setup();

    expect(await single('rec_tblAny', { metadata: true })).toBeFalsy();
    expect(probe).not.toHaveBeenCalled();
    expect(version).toHaveBeenCalled();
  });
});

describe('ShareDB historic snapshot fetches', () => {
  const fetchAt = async (remote: boolean) => {
    const version = vi.fn().mockResolvedValue({ version: -1, type: RawOpType.Del });
    const readonly = { getVersionAndType: version };
    const adapter = new ShareDbAdapter(
      { get: () => undefined } as never,
      readonly as never,
      readonly as never,
      readonly as never,
      readonly as never,
      {} as never
    );
    const backend = new ShareDB({ db: adapter });
    authMiddleware(backend);
    const connection = remote
      ? backend.connect(undefined, { headers: { cookie: 'session=whatever' }, url: '/socket' })
      : backend.connect();
    try {
      await vi.waitFor(() => expect(connection.state).toBe('connected'));
      const fetched = Promise.withResolvers<unknown>();
      connection.fetchSnapshot('tbl_bseOther', 'tblOther', 1, (error) => fetched.resolve(error));
      return { error: await fetched.promise, version };
    } finally {
      connection.close();
      const closed = Promise.withResolvers<void>();
      backend.close(() => closed.resolve());
      await closed.promise;
    }
  };

  it('refuses a snapshot at a version to a client connection before any read', async () => {
    const { error, version } = await fetchAt(true);

    expect(String((error as Error).message)).toContain('are not served');
    expect(version).not.toHaveBeenCalled();
  });

  it('still lets the trusted in-process transport through to the adapter', async () => {
    const { error, version } = await fetchAt(false);

    // The stub holds no document, so the library answers for itself; what matters is
    // that the request was not refused at the door.
    expect(String((error as Error | undefined)?.message)).not.toContain('are not served');
    expect(version).toHaveBeenCalled();
  });
});
