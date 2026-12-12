/* eslint-disable sonarjs/no-duplicate-string */
import { ActorId, RealtimeDocId, startOperationAttribution } from '@teable/v2-core';
import { ok } from 'neverthrow';
import ShareDb from 'sharedb';
import type { Doc } from 'sharedb/lib/client';
import { Connection } from 'sharedb/lib/client';
import type { Socket } from 'sharedb/lib/sharedb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import type { IComputeActivitySignalConfig } from './ComputeActivitySignal';
import { ShareDbBackendPublisher } from './ShareDbBackendPublisher';
import type { IShareDbPresencePublisher } from './ShareDbPresencePublisher';
import type { ShareDbOp } from './ShareDbPublisher';
import type { IShareDbOpPublisher } from './ShareDbPublisher';
import { ShareDbPubSubPublisher } from './ShareDbPubSubPublisher';
import { ShareDbRealtimeEngine } from './ShareDbRealtimeEngine';
import { ShareDbWebSocketServer } from './ShareDbWebSocketServer';

type ShareDbRuntime = {
  backend: ShareDb;
  wsServer: WebSocketServer;
  url: string;
};

type ShareDbSubscription<T> = {
  ready: Promise<void>;
  snapshot: Promise<T>;
  dispose: () => void;
};

type ShareDbClientDoc<T> = {
  ready: Promise<void>;
  doc: Doc<T>;
  dispose: () => void;
};

const startShareDbRuntime = async (): Promise<ShareDbRuntime> => {
  const backend = new ShareDb();
  const wsServer = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/socket' });
  const shareDbWebSocket = new ShareDbWebSocketServer(backend);
  shareDbWebSocket.attach(wsServer);

  const url = await new Promise<string>((resolve, reject) => {
    wsServer.once('listening', () => {
      const address = wsServer.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to resolve ShareDB server address'));
        return;
      }
      resolve(`ws://127.0.0.1:${address.port}/socket`);
    });
    wsServer.once('error', (error: unknown) => {
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });

  return { backend, wsServer, url };
};

const stopShareDbRuntime = async (runtime: ShareDbRuntime | undefined): Promise<void> => {
  if (!runtime) return;
  await new Promise<void>((resolve) => runtime.wsServer.close(() => resolve()));
};

const subscribeShareDbDoc = <T>(params: {
  url: string;
  collection: string;
  docId: string;
  timeoutMs?: number;
}): ShareDbSubscription<T> => {
  const { url, collection, docId, timeoutMs = 5000 } = params;
  const socket = new WebSocket(url);
  const connection = new Connection(socket as unknown as Socket);
  const doc = connection.get(collection, docId) as Doc<T>;

  let settled = false;
  let disposed = false;
  let readyResolved = false;
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;

  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    doc.removeListener('create', onSnapshot);
    doc.removeListener('load', onSnapshot);
    doc.removeListener('error', onError);
    connection.removeListener('error', onError);
    socket.removeListener('error', onError);
    doc.destroy();
    connection.close();
    socket.close();
  };

  const settleError = (error: Error) => {
    if (!readyResolved) {
      readyResolved = true;
      rejectReady(error);
    }
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    dispose();
    rejectSnapshot(error);
  };

  let resolveSnapshot: (value: T) => void;
  let rejectSnapshot: (error: Error) => void;

  const snapshot = new Promise<T>((resolve, reject) => {
    resolveSnapshot = resolve;
    rejectSnapshot = reject;
  });

  const onError = (error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    settleError(err);
  };

  const onSnapshot = () => {
    if (settled) return;
    if (doc.data == null) return;
    if (!readyResolved) {
      readyResolved = true;
      resolveReady();
    }
    settled = true;
    clearTimeout(timeout);
    const data = doc.data as T;
    dispose();
    resolveSnapshot(data);
  };

  const timeout = setTimeout(() => {
    settleError(new Error('ShareDB doc subscribe timed out'));
  }, timeoutMs);

  doc.on('create', onSnapshot);
  doc.on('load', onSnapshot);
  doc.on('error', onError);
  connection.on('error', onError);
  socket.on('error', onError);

  doc.subscribe((error) => {
    if (error) {
      onError(error);
      return;
    }
    if (!readyResolved) {
      readyResolved = true;
      resolveReady();
    }
    onSnapshot();
  });

  return { ready, snapshot, dispose };
};

const createShareDbClientDoc = <T>(params: {
  url: string;
  collection: string;
  docId: string;
  timeoutMs?: number;
}): ShareDbClientDoc<T> => {
  const { url, collection, docId, timeoutMs = 5000 } = params;
  const socket = new WebSocket(url);
  const connection = new Connection(socket as unknown as Socket);
  const doc = connection.get(collection, docId) as Doc<T>;

  let disposed = false;
  let settled = false;

  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;

  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    doc.removeListener('error', onError);
    connection.removeListener('error', onError);
    socket.removeListener('error', onError);
    doc.destroy();
    connection.close();
    socket.close();
  };

  const settleError = (error: Error) => {
    if (!settled) {
      settled = true;
      clearTimeout(timeout);
      rejectReady(error);
    }
    dispose();
  };

  const onError = (error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    settleError(err);
  };

  const timeout = setTimeout(() => {
    settleError(new Error('ShareDB client subscribe timed out'));
  }, timeoutMs);

  doc.on('error', onError);
  connection.on('error', onError);
  socket.on('error', onError);

  doc.subscribe((error) => {
    if (settled) return;
    if (error) {
      onError(error);
      return;
    }
    settled = true;
    clearTimeout(timeout);
    resolveReady();
  });

  return { ready, doc, dispose };
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const submitOp = <T>(doc: Doc<T>, op: unknown): Promise<void> =>
  new Promise((resolve, reject) => {
    doc.submitOp(op as never, undefined, (error) => {
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolve();
    });
  });

const waitNothingPending = <T>(doc: Doc<T>): Promise<void> =>
  new Promise((resolve) => {
    doc.whenNothingPending(() => resolve());
  });

// A remote op bumps doc.version before 'op batch' fires.
const waitVersion = <T>(doc: Doc<T>, version: number): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if ((doc.version ?? 0) < version) return;
      doc.removeListener('op batch', check);
      resolve();
    };
    doc.on('op batch', check);
    check();
  });

const waitNextRemoteOp = <T>(doc: Doc<T>, timeoutMs = 5000): Promise<unknown> =>
  new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      doc.removeListener('op batch', onBatch);
      clearTimeout(timeout);
    };

    const settle = (error?: Error, op?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      resolve(op);
    };

    const onBatch = (op: unknown) => {
      settle(undefined, op);
    };

    const timeout = setTimeout(() => {
      settle(new Error('ShareDB remote op timed out'));
    }, timeoutMs);

    doc.on('op batch', onBatch);
  });

const waitDocDeleted = <T>(doc: Doc<T>, timeoutMs = 5000): Promise<void> =>
  new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      doc.removeListener('del', onDelete);
      doc.removeListener('error', onError);
      clearTimeout(timeout);
    };

    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const onError = (error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      settle(err);
    };

    const onDelete = () => {
      settle();
    };

    const timeout = setTimeout(() => {
      settle(new Error('ShareDB doc delete timed out'));
    }, timeoutMs);

    doc.on('del', onDelete);
    doc.on('error', onError);

    if (doc.type === null) {
      settle();
    }
  });

const computeActivitySignal: IComputeActivitySignalConfig = {
  resolveChannel: (tableId) => `__action_trigger_${tableId}`,
  actionKey: 'computeActivityChanged',
};

const createPresencePublisher = (): IShareDbPresencePublisher => ({
  publish: vi.fn().mockResolvedValue(ok(undefined)),
});

const createEngine = (
  publisher: IShareDbOpPublisher,
  presence: IShareDbPresencePublisher = createPresencePublisher()
): ShareDbRealtimeEngine => new ShareDbRealtimeEngine(publisher, presence, computeActivitySignal);

describe('ShareDbRealtimeEngine', () => {
  let runtime: ShareDbRuntime | undefined;

  beforeAll(async () => {
    runtime = await startShareDbRuntime();
  });

  afterAll(async () => {
    await stopShareDbRuntime(runtime);
  });

  it('notifies the table action-trigger channel with a payload-free signal', async () => {
    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const presence = createPresencePublisher();
    const engine = createEngine({ publish: vi.fn().mockResolvedValue(ok(undefined)) }, presence);

    const result = await engine.notifyTableComputeActivity(
      { operationAttribution: startOperationAttribution(), actorId },
      'tbl_signal'
    );

    expect(result.isOk()).toBe(true);
    expect(presence.publish).toHaveBeenCalledWith('__action_trigger_tbl_signal', [
      { actionKey: 'computeActivityChanged' },
    ]);
  });

  it('delivers create ops to subscribed clients', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const collection = 'tbl_test';
    const documentId = 'doc_1';
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
    const initial = { id: documentId, name: 'Realtime Table' };

    const engine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    const subscription = subscribeShareDbDoc<typeof initial>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await subscription.ready;
      const ensureResult = await engine.ensure(context, docId, initial);
      expect(ensureResult.isOk()).toBe(true);
      if (ensureResult.isErr()) return;

      const snapshot = await subscription.snapshot;
      expect(snapshot).toEqual(initial);
    } finally {
      subscription.dispose();
    }
  });

  it('merges concurrent json0 ops across clients', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const collection = 'tbl_test';
    const documentId = 'doc_ot';
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
    const initial = { title: 'Hi' };

    const engine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    const ensureResult = await engine.ensure(context, docId, initial);
    expect(ensureResult.isOk()).toBe(true);
    if (ensureResult.isErr()) return;

    const clientA = createShareDbClientDoc<{ title: string }>({
      url: runtime.url,
      collection,
      docId: documentId,
    });
    const clientB = createShareDbClientDoc<{ title: string }>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await Promise.all([clientA.ready, clientB.ready]);
      const merged = (clientA.doc.version ?? 0) + 2;

      const opA = [{ p: ['title', 0], si: 'A' }];
      const opB = [{ p: ['title', 2], si: 'B' }];

      await Promise.all([submitOp(clientA.doc, opA), submitOp(clientB.doc, opB)]);
      // An ack only covers a client's own op; wait until each has applied the other's too.
      await Promise.all([waitVersion(clientA.doc, merged), waitVersion(clientB.doc, merged)]);

      expect(clientA.doc.data?.title).toBe('AHiB');
      expect(clientB.doc.data?.title).toBe('AHiB');
    } finally {
      clientA.dispose();
      clientB.dispose();
    }
  });

  it('updates existing object keys via set change', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const collection = 'tbl_test';
    const documentId = 'doc_field_update';
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
    const initial = {
      id: documentId,
      type: 'singleLineText',
      options: {},
    };

    const engine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    const ensureResult = await engine.ensure(context, docId, initial);
    expect(ensureResult.isOk()).toBe(true);
    if (ensureResult.isErr()) return;

    const client = createShareDbClientDoc<typeof initial & { type: string; options: unknown }>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await client.ready;

      const remoteUpdated = waitNextRemoteOp(client.doc);
      const updateResult = await engine.applyChange(context, docId, [
        { type: 'set', path: ['type'], value: 'singleSelect' },
        {
          type: 'set',
          path: ['options'],
          value: { choices: [{ id: 'cho1', name: 'Open', color: 'yellowBright' }] },
        },
      ]);
      expect(updateResult.isOk()).toBe(true);
      if (updateResult.isErr()) return;

      const remoteOp = await remoteUpdated;
      expect(remoteOp).toEqual([
        { p: ['type'], oi: 'singleSelect' },
        {
          p: ['options'],
          oi: { choices: [{ id: 'cho1', name: 'Open', color: 'yellowBright' }] },
        },
      ]);
      expect(client.doc.data).toEqual({
        id: documentId,
        type: 'singleSelect',
        options: { choices: [{ id: 'cho1', name: 'Open', color: 'yellowBright' }] },
      });
    } finally {
      client.dispose();
    }
  });

  it('applies json0 object replace with oi=new and od=old', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const collection = 'tbl_test';
    const documentId = 'doc_replace_semantic';
    const subscription = subscribeShareDbDoc<{ id: string; type: string }>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const engine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();

    const ensureResult = await engine.ensure(context, docId, {
      id: documentId,
      type: 'singleLineText',
    });
    expect(ensureResult.isOk()).toBe(true);
    if (ensureResult.isErr()) return;

    const client = createShareDbClientDoc<{ id: string; type: string }>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await Promise.all([subscription.ready, client.ready]);
      await submitOp(client.doc, [{ p: ['type'], oi: 'singleSelect', od: 'singleLineText' }]);
      await waitNothingPending(client.doc);
      expect(client.doc.data?.type).toBe('singleSelect');
    } finally {
      subscription.dispose();
      client.dispose();
    }
  });

  it('emits od when set change provides oldValue', async () => {
    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const docId = RealtimeDocId.fromParts('fld_tbl_test', 'fld_test')._unsafeUnwrap();

    let publishedOp: unknown;
    const publisher = {
      publish: async (_channels: ReadonlyArray<string>, op: unknown) => {
        publishedOp = op;
        return ok(undefined);
      },
    };
    const engine = createEngine(publisher as unknown as ShareDbBackendPublisher);

    const result = await engine.applyChange(context, docId, {
      type: 'set',
      path: ['type'],
      value: 'singleSelect',
      oldValue: 'singleLineText',
    });

    expect(result.isOk()).toBe(true);
    expect((publishedOp as { op?: unknown[] }).op).toEqual([
      { p: ['type'], oi: 'singleSelect', od: 'singleLineText' },
    ]);
  });

  it('never emits instruction-less ops when a set change carries undefined values', async () => {
    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const docId = RealtimeDocId.fromParts('viw_tbl_test', 'viw_test')._unsafeUnwrap();

    let publishedOp: ShareDbOp | undefined;
    const publisher = {
      publish: async (_channels: ReadonlyArray<string>, op: ShareDbOp) => {
        publishedOp = op;
        return ok(undefined);
      },
    };
    const engine = createEngine(publisher as unknown as ShareDbBackendPublisher);

    const result = await engine.applyChange(context, docId, [
      { type: 'set', path: ['query'], value: {} },
      { type: 'set', path: ['sourceFilter'], value: undefined, oldValue: undefined },
      { type: 'set', path: ['filter'], value: undefined, oldValue: undefined },
    ]);

    expect(result.isOk()).toBe(true);
    // Every component must keep a json0 instruction after JSON serialization,
    // otherwise ot-json0 throws "invalid / missing instruction in op" on apply.
    expect(JSON.parse(JSON.stringify(publishedOp?.op))).toEqual([
      { p: ['query'], oi: {} },
      { p: ['sourceFilter'], oi: null },
      { p: ['filter'], oi: null },
    ]);
  });

  it('publishes an expected-existing ensure to doc subscribers only', async () => {
    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId,
      requestId: 'ensure-request',
    };
    const published: Array<{ channels: ReadonlyArray<string>; op: ShareDbOp }> = [];
    const publisher = {
      publish: async (channels: ReadonlyArray<string>, op: ShareDbOp) => {
        published.push({ channels, op });
        return ok(undefined);
      },
    };
    const engine = createEngine(publisher as unknown as ShareDbBackendPublisher);
    const docId = RealtimeDocId.fromParts('viw_tbl_test', 'viw_test')._unsafeUnwrap();

    (await engine.ensure(context, docId, { id: 'viw_test' }))._unsafeUnwrap();
    (
      await engine.ensure(context, docId, { id: 'viw_test' }, { expectExisting: true })
    )._unsafeUnwrap();
    (await engine.ensure(context, docId, { id: 'viw_test' }, { version: 12 }))._unsafeUnwrap();

    // a genuine create reaches collection query subscriptions and doc subscribers
    expect(published[0]?.channels).toEqual(['viw_tbl_test', 'viw_tbl_test.viw_test']);
    // an existing doc cannot join any collection query, so query pollers stay quiet
    expect(published[1]?.channels).toEqual(['viw_tbl_test.viw_test']);
    expect(published[1]?.op).toMatchObject({ create: { type: 'json0' }, v: 0 });
    expect(published[2]?.channels).toEqual(['viw_tbl_test', 'viw_tbl_test.viw_test']);
    expect(published[2]?.op).toMatchObject({ create: { type: 'json0' }, v: 12 });
  });

  it('publishes collection-only invalidation without a synthetic document', async () => {
    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId,
      requestId: 'manual-sort-request',
    };
    let publishedChannels: ReadonlyArray<string> = [];
    let publishedOp: unknown;
    const publisher = {
      publish: async (channels: ReadonlyArray<string>, op: unknown) => {
        publishedChannels = channels;
        publishedOp = op;
        return ok(undefined);
      },
    };
    const engine = createEngine(publisher as unknown as ShareDbBackendPublisher);

    const result = await engine.invalidateCollection(context, 'rec_tbl_test', {
      type: 'set',
      path: ['fields', '__row_viw_test'],
      value: null,
      oldValue: null,
    });

    expect(result.isOk()).toBe(true);
    expect(publishedChannels).toEqual(['rec_tbl_test']);
    expect(publishedOp).toMatchObject({
      c: 'rec_tbl_test',
      src: '@@v2-projection:manual-sort-request',
      op: [{ p: ['fields', '__row_viw_test'], oi: null, od: null }],
    });
    expect(publishedOp).not.toHaveProperty('d');
  });

  it('delivers delete ops to subscribed clients', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const collection = 'tbl_test';
    const documentId = 'doc_delete';
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
    const initial = { id: documentId, name: 'To Delete' };

    const engine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    const ensureResult = await engine.ensure(context, docId, initial);
    expect(ensureResult.isOk()).toBe(true);
    if (ensureResult.isErr()) return;

    const client = createShareDbClientDoc<typeof initial>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await client.ready;
      const deleted = waitDocDeleted(client.doc);
      const deleteResult = await engine.delete(context, docId);
      expect(deleteResult.isOk()).toBe(true);
      if (deleteResult.isErr()) return;
      await deleted;
      expect(client.doc.type).toBe(null);
      expect(client.doc.data).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it('delivers versioned delete ops after a document update', async () => {
    if (!runtime) throw new Error('Missing ShareDB runtime');

    const actorId = ActorId.create('test-actor')._unsafeUnwrap();
    const context = { operationAttribution: startOperationAttribution(), actorId };
    const collection = 'viw_tbl_test';
    const documentId = 'view_delete_after_update';
    const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
    const initial = { id: documentId, name: 'Updated before delete' };
    const backendEngine = createEngine(new ShareDbBackendPublisher(runtime.backend));
    expect((await backendEngine.ensure(context, docId, initial)).isOk()).toBe(true);

    const client = createShareDbClientDoc<typeof initial>({
      url: runtime.url,
      collection,
      docId: documentId,
    });

    try {
      await client.ready;
      const pubsubEngine = createEngine(new ShareDbPubSubPublisher(runtime.backend.pubsub));
      const updated = waitNextRemoteOp(client.doc);
      expect(
        (
          await pubsubEngine.applyChange(
            context,
            docId,
            { type: 'set', path: ['name'], value: 'Advanced version' },
            { version: 1 }
          )
        ).isOk()
      ).toBe(true);
      await updated;

      const deleted = waitDocDeleted(client.doc, 500);
      expect((await pubsubEngine.delete(context, docId, { version: 2 })).isOk()).toBe(true);
      await deleted;
    } finally {
      client.dispose();
    }
  });

  // Regression: a multi-field update (e.g. an automation setting a text
  // and a date field at once) must land all fields live. Over the pub/sub path each
  // op carries the engine-assigned (src, seq) and version, so two separate ops on one
  // doc collide and ShareDB drops the second. A single batched op is the safe shape.
  describe('multi-field update over the pub/sub broadcast path', () => {
    const setUpExistingDoc = async (documentId: string) => {
      if (!runtime) throw new Error('Missing ShareDB runtime');

      const actorId = ActorId.create('test-actor')._unsafeUnwrap();
      const context = { operationAttribution: startOperationAttribution(), actorId };
      const collection = 'tbl_test';
      const docId = RealtimeDocId.fromParts(collection, documentId)._unsafeUnwrap();
      const initial = { id: documentId, fields: {} as Record<string, unknown> };

      // Create the doc in the backend store so the subscribing client fetches a
      // baseline snapshot at version 1, matching the broadcast op version below.
      const backendEngine = createEngine(new ShareDbBackendPublisher(runtime.backend));
      const ensureResult = await backendEngine.ensure(context, docId, initial);
      expect(ensureResult.isOk()).toBe(true);

      // The projection broadcasts via the pub/sub publisher in production.
      const pubsubEngine = createEngine(new ShareDbPubSubPublisher(runtime.backend.pubsub));

      const client = createShareDbClientDoc<typeof initial>({
        url: runtime.url,
        collection,
        docId: documentId,
      });
      await client.ready;

      return { context, docId, client, pubsubEngine, baselineVersion: 1 };
    };

    it('drops the second field when each field is sent as its own op (reproduces T4621)', async () => {
      const { context, docId, client, pubsubEngine, baselineVersion } =
        await setUpExistingDoc('doc_multifield_bug');

      try {
        const remoteUpdated = waitNextRemoteOp(client.doc);

        // Mirror the buggy projection: one applyChange per field, sharing the same
        // context (same src) and the same version (event.oldVersion).
        const first = await pubsubEngine.applyChange(
          context,
          docId,
          { type: 'set', path: ['fields', 'fldText'], value: 'clicked' },
          { version: baselineVersion }
        );
        const second = await pubsubEngine.applyChange(
          context,
          docId,
          { type: 'set', path: ['fields', 'fldDate'], value: '2026-06-22T08:21:10.614Z' },
          { version: baselineVersion }
        );
        expect(first.isOk()).toBe(true);
        expect(second.isOk()).toBe(true);

        await remoteUpdated;
        // Give the dropped second op time to be processed (and discarded).
        await delay(100);

        expect(client.doc.data?.fields.fldText).toBe('clicked');
        // The bug: the date field never arrives live.
        expect(client.doc.data?.fields.fldDate).toBeUndefined();
      } finally {
        client.dispose();
      }
    });

    it('lands every field when the update is sent as a single batched op (proves the fix)', async () => {
      const { context, docId, client, pubsubEngine, baselineVersion } =
        await setUpExistingDoc('doc_multifield_fixed');

      try {
        const remoteUpdated = waitNextRemoteOp(client.doc);

        const result = await pubsubEngine.applyChange(
          context,
          docId,
          [
            { type: 'set', path: ['fields', 'fldText'], value: 'clicked' },
            { type: 'set', path: ['fields', 'fldDate'], value: '2026-06-22T08:21:10.614Z' },
          ],
          { version: baselineVersion }
        );
        expect(result.isOk()).toBe(true);

        await remoteUpdated;
        await delay(100);

        expect(client.doc.data?.fields.fldText).toBe('clicked');
        expect(client.doc.data?.fields.fldDate).toBe('2026-06-22T08:21:10.614Z');
      } finally {
        client.dispose();
      }
    });
  });
});
