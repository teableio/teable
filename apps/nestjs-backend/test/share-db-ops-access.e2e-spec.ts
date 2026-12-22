import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType, IdPrefix, ViewType } from '@teable/core';
import {
  createBaseShare,
  deleteBaseShare,
  disableShareView,
  enableShareView,
  getBaseNodeList,
  updateRecord,
  updateTableName,
  updateViewColumnMeta,
  updateViewName,
  updateViewShareMeta,
} from '@teable/openapi';
import type { ITableFullVo } from '@teable/openapi';
import type { Connection } from 'sharedb/lib/client';
import type { ConnectionReceiveRequest } from 'sharedb/lib/sharedb';
import { ShareDbService } from '../src/share-db/share-db.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  createTable,
  createView,
  initApp,
  permanentDeleteTable,
  updateField,
} from './utils/init-app';

type IWireMessage = {
  a?: string;
  id?: unknown;
  c?: string;
  d?: string;
  error?: { code?: string | number; message?: string };
};

const asCookieHeader = (value: unknown) =>
  Array.isArray(value) ? value.join('; ') : String(value ?? '');

const connected = async (connection: Connection) => {
  const deadline = Date.now() + 5000;
  while (connection.state !== 'connected' && Date.now() < deadline) {
    await sleep(20);
  }
  if (connection.state !== 'connected') throw new Error('socket did not connect');
};

/** Sends one wire message and resolves with the server's reply to it. */
const ask = async (connection: Connection, message: IWireMessage & Record<string, unknown>) => {
  await connected(connection);
  const { promise, resolve, reject } = Promise.withResolvers<IWireMessage>();
  const onReceive = (request: ConnectionReceiveRequest) => {
    const data: IWireMessage | undefined = request.data;
    if (data?.a !== message.a) return;
    // A query is answered by its number, a document by its name
    if (message.id === undefined ? data.c !== message.c : data.id !== message.id) return;
    if (message.d !== undefined && data.d !== message.d) return;
    connection.removeListener('receive', onReceive);
    // Answered here: the client library has no document waiting for this reply.
    request.data = null;
    resolve(data);
  };
  connection.on('receive', onReceive);
  connection.send(message as never);
  const timer = setTimeout(() => reject(new Error(`no reply to ${message.a}`)), 8000);
  return promise.finally(() => clearTimeout(timer));
};

const liveOpsFor = (connection: Connection, collection: string, docId: string) => {
  const ops: unknown[] = [];
  connection.on('receive', (request: ConnectionReceiveRequest) => {
    const data: (IWireMessage & { op?: unknown }) | undefined = request.data;
    if (data?.a === 'op' && data.c === collection && data.d === docId) {
      ops.push(data.op);
      request.data = null;
    }
  });
  return ops;
};

// A subscribe that names a version skips the authorized snapshot read: the adapter only
// compares versions, and ShareDB then streams the document's live ops. These cases hold a
// version far ahead of the document, the shape that needs no snapshot at all.
describe('ShareDB ops catch-up access (e2e)', () => {
  let app: INestApplication;
  let shareDbService: ShareDbService;
  let ownerCookie: string;
  let outsiderCookie: string;
  let table: ITableFullVo;
  let otherTable: ITableFullVo;
  let shareId: string;
  let previousForceV2All: string | undefined;
  const baseId = globalThis.testConfig.baseId;
  const connections: Connection[] = [];
  const aheadVersion = 100000;

  const connect = ({
    cookie,
    ...shares
  }: { cookie?: string; shareId?: string; baseShareId?: string } = {}) => {
    const connection = shareDbService.connect(undefined, {
      url: `ws://localhost:${process.env.PORT}/socket?${new URLSearchParams(shares)}`,
      headers: cookie ? { cookie } : {},
    });
    connection.on('error', () => undefined);
    connections.push(connection);
    return connection;
  };

  const subscribeAt = (connection: Connection, collection: string, docId: string) =>
    ask(connection, { a: 's', c: collection, d: docId, v: aheadVersion });

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    const context = await initApp();
    app = context.app;
    ownerCookie = context.cookie;
    shareDbService = app.get(ShareDbService);
    const outsider = await createNewUserAxios({
      email: `ops-access-outsider-${Date.now()}@example.com`,
      password: '12345678',
    });
    outsiderCookie = asCookieHeader(outsider.defaults.headers.Cookie);

    const fields = [{ name: 'Name', type: FieldType.SingleLineText }];
    table = await createTable(baseId, {
      name: 'ops access',
      fields,
      records: [{ fields: { Name: 'row' } }],
    });
    otherTable = await createTable(baseId, {
      name: 'ops access other',
      fields,
      records: [{ fields: { Name: 'row' } }],
    });
    shareId = (await enableShareView({ tableId: table.id, viewId: table.defaultViewId! })).data
      .shareId;
  });

  afterAll(async () => {
    for (const connection of connections) connection.close();
    await permanentDeleteTable(baseId, table.id);
    await permanentDeleteTable(baseId, otherTable.id);
    await app.close();
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
  });

  const recordCollection = () => `${IdPrefix.Record}_${table.id}`;
  const recordId = () => table.records[0].id;

  it('serves a collaborator, who then hears the live ops', async () => {
    const connection = connect({ cookie: ownerCookie });
    const ops = liveOpsFor(connection, recordCollection(), recordId());

    const reply = await subscribeAt(connection, recordCollection(), recordId());
    expect(reply.error).toBeUndefined();

    await updateRecord(table.id, recordId(), {
      fieldKeyType: FieldKeyType.Name,
      record: { fields: { Name: 'heard by the collaborator' } },
    });
    const deadline = Date.now() + 5000;
    while (!ops.length && Date.now() < deadline) await sleep(20);
    expect(ops.length).toBeGreaterThan(0);
  });

  it.each([
    ['a signed-in user who is not a collaborator', () => ({ cookie: outsiderCookie })],
    ['a cookie that is no session', () => ({ cookie: 'not-a-session=1' })],
    ['a connection with no credential', () => ({})],
  ])('refuses %s, who hears nothing afterwards', async (_label, credentials) => {
    const connection = connect(credentials());
    const ops = liveOpsFor(connection, recordCollection(), recordId());

    const reply = await subscribeAt(connection, recordCollection(), recordId());
    expect(reply.error).toBeDefined();

    await updateRecord(table.id, recordId(), {
      fieldKeyType: FieldKeyType.Name,
      record: { fields: { Name: `not heard ${Date.now()}` } },
    });
    await sleep(800);
    expect(ops).toEqual([]);
  });

  it('refuses the same on the bulk path, for fields, views and tables', async () => {
    const connection = connect({ cookie: outsiderCookie });

    const bulk = await ask(connection, {
      a: 'bs',
      c: recordCollection(),
      b: { [recordId()]: aheadVersion },
    });
    expect(bulk.error).toBeDefined();

    for (const [collection, docId] of [
      [`${IdPrefix.Field}_${table.id}`, table.fields[0].id],
      [`${IdPrefix.View}_${table.id}`, table.defaultViewId!],
      [`${IdPrefix.Table}_${baseId}`, table.id],
    ]) {
      const reply = await subscribeAt(connection, collection, docId);
      expect(reply.error, collection).toBeDefined();
    }
  });

  it('keeps a view share to the table it shares', async () => {
    const connection = connect({ shareId });

    const own = await subscribeAt(connection, recordCollection(), recordId());
    expect(own.error).toBeUndefined();

    const other = await subscribeAt(
      connection,
      `${IdPrefix.Record}_${otherTable.id}`,
      otherTable.records[0].id
    );
    expect(other.error).toBeDefined();
  });

  it('does not serve snapshots at a version, to anyone', async () => {
    const connection = connect({ cookie: ownerCookie });

    const reply = await ask(connection, {
      a: 'nf',
      c: `${IdPrefix.Table}_${baseId}`,
      d: table.id,
      v: 1,
    });
    expect(reply.error).toBeDefined();
  });

  describe('a query that reconnects', () => {
    // A client that reconnects names the documents it had, which are not to be taken at its word.
    const resume = (connection: Connection, collection: string, docId: string) =>
      ask(connection, { a: 'qs', id: 1, c: collection, q: {}, r: [[docId, aheadVersion]] });

    const docs = () => [
      { collection: `${IdPrefix.Table}_${baseId}`, docId: table.id },
      { collection: `${IdPrefix.Field}_${table.id}`, docId: table.fields[0].id },
      { collection: `${IdPrefix.View}_${table.id}`, docId: table.defaultViewId! },
      { collection: recordCollection(), docId: recordId() },
    ];

    const editAll = async (name: string) => {
      await updateTableName(baseId, table.id, { name });
      await updateField(table.id, table.fields[0].id, { name });
      await updateViewName(table.id, table.defaultViewId!, { name });
      await updateRecord(table.id, recordId(), {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: name } },
      });
    };

    const resumeAll = (credentials: Parameters<typeof connect>[0]) =>
      Promise.all(
        docs().map(async ({ collection, docId }) => {
          const connection = connect(credentials);
          const ops = liveOpsFor(connection, collection, docId);
          const { error } = await resume(connection, collection, docId);
          return { collection, ops, error };
        })
      );

    it('is refused to a stranger, who hears nothing afterwards', async () => {
      const member = await resumeAll({ cookie: ownerCookie });
      const strangers = [
        ...(await resumeAll({})),
        ...(await resumeAll({ cookie: outsiderCookie })),
      ];
      expect(member.filter(({ error }) => error)).toEqual([]);
      expect(strangers.filter(({ error }) => !error)).toEqual([]);

      await editAll(`resumed ${Date.now()}`);
      await vi.waitFor(() => expect(member.filter(({ ops }) => !ops.length)).toEqual([]), {
        timeout: 8000,
      });
      await sleep(800);
      expect(strangers.filter(({ ops }) => ops.length)).toEqual([]);
    });
  });

  it('keeps a project share of one table to that table', async () => {
    const nodes = (await getBaseNodeList(baseId)).data;
    const { shareId: baseShareId } = (
      await createBaseShare(baseId, {
        nodeId: nodes.find(({ resourceId }) => resourceId === table.id)!.id,
      })
    ).data;
    const tables = `${IdPrefix.Table}_${baseId}`;
    const visitor = connect({ baseShareId });
    const own = liveOpsFor(visitor, tables, table.id);
    const other = liveOpsFor(visitor, tables, otherTable.id);

    expect((await subscribeAt(visitor, tables, table.id)).error).toBeUndefined();
    expect((await subscribeAt(visitor, tables, otherTable.id)).error).toBeDefined();
    const bulk = { a: 'bs', c: tables, b: { [table.id]: 0, [otherTable.id]: 0 } };
    expect((await ask(visitor, bulk)).error).toBeDefined();
    // A fetch is answered, without the ops of the table the share does not cover
    expect((await ask(visitor, { ...bulk, a: 'bf' })).error).toBeUndefined();

    await updateTableName(baseId, otherTable.id, { name: 'renamed out of the share' });
    await updateTableName(baseId, table.id, { name: 'renamed in the share' });
    await vi.waitFor(() => expect(JSON.stringify(own)).toContain('renamed in the share'), {
      timeout: 8000,
    });
    expect(other).toEqual([]);
    await deleteBaseShare(baseId, baseShareId);
  });

  describe('what the visitor of a view share hears', () => {
    let shared: ITableFullVo;
    let sharedShareId: string;
    let shownId: string;
    let hiddenId: string;

    const records = () => `${IdPrefix.Record}_${shared.id}`;
    const row = () => shared.records[0].id;

    const edit = (fields: Record<string, unknown>) =>
      updateRecord(shared.id, row(), { fieldKeyType: FieldKeyType.Id, record: { fields } });

    // The visible edit that follows proves the hidden one has been delivered, or held back.
    const hearBothEdits = async (ops: unknown[], secret: string) => {
      const marker = `marker ${secret}`;
      await edit({ [hiddenId]: secret });
      await edit({ [shownId]: marker });
      await vi.waitFor(() => expect(JSON.stringify(ops)).toContain(marker), { timeout: 8000 });
      return JSON.stringify(ops);
    };

    beforeAll(async () => {
      shared = await createTable(baseId, {
        name: 'shared with a hidden column',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Salary', type: FieldType.SingleLineText },
        ],
        records: [{ fields: { Name: 'Alice', Salary: 'secret at first' } }],
      });
      [shownId, hiddenId] = ['Name', 'Salary'].map(
        (name) => shared.fields.find((field) => field.name === name)!.id
      );
      await updateViewColumnMeta(shared.id, shared.defaultViewId!, [
        { fieldId: hiddenId, columnMeta: { hidden: true } },
      ]);
      sharedShareId = (await enableShareView({ tableId: shared.id, viewId: shared.defaultViewId! }))
        .data.shareId;
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, shared.id);
    });

    it('is the visible columns only, on a document it subscribed to', async () => {
      const visitor = connect({ shareId: sharedShareId });
      const heard = liveOpsFor(visitor, records(), row());
      expect((await subscribeAt(visitor, records(), row())).error).toBeUndefined();

      const member = connect({ cookie: ownerCookie });
      const heardByMember = liveOpsFor(member, records(), row());
      expect((await subscribeAt(member, records(), row())).error).toBeUndefined();

      const ops = await hearBothEdits(heard, 'doc secret');
      expect(ops).not.toContain('secret at first');
      expect(ops).not.toContain(hiddenId);
      expect(ops.replaceAll('marker doc secret', '')).not.toContain('doc secret');
      expect(await hearBothEdits(heardByMember, 'member secret')).toContain(hiddenId);
    });

    it('is the visible columns only, through a query subscription', async () => {
      const visitor = connect({ shareId: sharedShareId });
      await connected(visitor);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const query = visitor.createSubscribeQuery(
        records(),
        { viewId: shared.defaultViewId },
        {},
        (err) => (err ? reject(err) : resolve())
      );
      await promise;
      expect(query.results).toHaveLength(1);
      const [doc] = query.results;
      const heard: unknown[] = [];
      doc.on('op', (op: unknown) => heard.push(op));

      const ops = await hearBothEdits(heard, 'query secret');
      expect(ops).not.toContain(hiddenId);
      expect(JSON.stringify(doc.data)).not.toContain(hiddenId);
      expect(doc.data.fields[shownId]).toBe('marker query secret');
      query.destroy();
    });

    it('follows the view when a column is hidden or shown', async () => {
      const visitor = connect({ shareId: sharedShareId });
      const heard = liveOpsFor(visitor, records(), row());
      const view = `${IdPrefix.View}_${shared.id}`;
      const viewOps = liveOpsFor(visitor, view, shared.defaultViewId!);
      expect((await subscribeAt(visitor, records(), row())).error).toBeUndefined();
      expect((await subscribeAt(visitor, view, shared.defaultViewId!)).error).toBeUndefined();

      const setHidden = async (hidden: boolean) => {
        const before = viewOps.length;
        await updateViewColumnMeta(shared.id, shared.defaultViewId!, [
          { fieldId: hiddenId, columnMeta: { hidden } },
        ]);
        await vi.waitFor(() => expect(viewOps.length).toBeGreaterThan(before), { timeout: 8000 });
      };
      expect(await hearBothEdits(heard, 'still hidden')).not.toContain(hiddenId);
      await setHidden(false);
      expect(await hearBothEdits(heard, 'now shown')).toContain(hiddenId);
      await setHidden(true);
      heard.length = 0;
      expect(await hearBothEdits(heard, 'hidden again')).not.toContain(hiddenId);
    });

    it('ends when the share is turned off', async () => {
      const view = await createView(shared.id, { name: 'shared for now', type: ViewType.Grid });
      const { shareId: endingShareId } = (
        await enableShareView({ tableId: shared.id, viewId: view.id })
      ).data;
      const visitor = connect({ shareId: endingShareId });
      const heard = liveOpsFor(visitor, records(), row());
      const views = `${IdPrefix.View}_${shared.id}`;
      const viewOps = liveOpsFor(visitor, views, view.id);
      expect((await subscribeAt(visitor, records(), row())).error).toBeUndefined();
      expect((await subscribeAt(visitor, views, view.id)).error).toBeUndefined();
      await hearBothEdits(heard, 'while it is shared');

      await disableShareView({ tableId: shared.id, viewId: view.id });
      await vi.waitFor(() => expect(viewOps.length).toBeGreaterThan(0), { timeout: 8000 });
      heard.length = 0;
      await edit({ [shownId]: 'after it ended' });
      await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0), { timeout: 8000 });
      expect(JSON.stringify(heard)).not.toContain('after it ended');
    });

    it('is everything when the share includes hidden columns', async () => {
      const view = await createView(shared.id, { name: 'all columns', type: ViewType.Grid });
      const { shareId: openShareId } = (
        await enableShareView({ tableId: shared.id, viewId: view.id })
      ).data;
      await updateViewColumnMeta(shared.id, view.id, [
        { fieldId: hiddenId, columnMeta: { hidden: true } },
      ]);
      await updateViewShareMeta(shared.id, view.id, {
        includeRecords: true,
        includeHiddenField: true,
      });
      const visitor = connect({ shareId: openShareId });
      const heard = liveOpsFor(visitor, records(), row());
      expect((await subscribeAt(visitor, records(), row())).error).toBeUndefined();
      expect(await hearBothEdits(heard, 'shared on purpose')).toContain(hiddenId);
    });

    it('carries nothing of the hidden columns and of the other views themselves', async () => {
      const other = await createView(shared.id, { name: 'not shared', type: ViewType.Grid });
      const visitor = connect({ shareId: sharedShareId });
      const fields = `${IdPrefix.Field}_${shared.id}`;
      const views = `${IdPrefix.View}_${shared.id}`;
      const fieldOps = liveOpsFor(visitor, fields, hiddenId);
      const viewOps = liveOpsFor(visitor, views, other.id);
      await subscribeAt(visitor, fields, hiddenId);
      await subscribeAt(visitor, views, other.id);

      await updateField(shared.id, hiddenId, { name: 'Renamed salary' });
      await updateViewName(shared.id, other.id, { name: 'Renamed view' });
      await sleep(1500);
      expect(JSON.stringify([fieldOps, viewOps])).not.toContain('Renamed');
    });

    it('is no record at all when the share has none', async () => {
      const form = await createView(shared.id, { name: 'form', type: ViewType.Form });
      const { shareId: formShareId } = (
        await enableShareView({ tableId: shared.id, viewId: form.id })
      ).data;
      const visitor = connect({ shareId: formShareId });
      const heard = liveOpsFor(visitor, records(), row());
      expect((await subscribeAt(visitor, records(), row())).error).toBeDefined();
      await edit({ [shownId]: 'not for the form' });
      await sleep(800);
      expect(heard).toEqual([]);
    });
  });
});
