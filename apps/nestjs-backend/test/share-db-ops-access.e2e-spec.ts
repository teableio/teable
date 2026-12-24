import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import {
  FieldKeyType,
  FieldType,
  getActionTriggerChannel,
  IdPrefix,
  Relationship,
  Role,
  ViewType,
} from '@teable/core';
import {
  createBaseShare,
  deleteBaseCollaborator,
  deleteBaseShare,
  deleteView,
  disableShareView,
  emailBaseInvitation,
  enableShareView,
  getBaseNodeList,
  getTrashItems,
  PrincipalType,
  restoreTrash,
  SING_OUT,
  TrashType,
  updateBaseShare,
  updateRecord,
  updateTableName,
  updateViewColumnMeta,
  updateViewName,
  updateViewShareMeta,
  USER_ME,
} from '@teable/openapi';
import type { ITableFullVo, ITrashItemVo } from '@teable/openapi';
import type { Connection } from 'sharedb/lib/client';
import type { ConnectionReceiveRequest } from 'sharedb/lib/sharedb';
import { ShareDbService } from '../src/share-db/share-db.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  convertField,
  createField,
  createTable,
  createView,
  deleteTable,
  initApp,
  permanentDeleteTable,
  updateField,
  updateViewFilter,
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

const aboutOptionsOf = (id: string, tableId: string) => ({
  actionKey: 'setField',
  payload: {
    tableId,
    field: { id, updatedProperties: expect.arrayContaining(['options']) },
  },
});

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

  describe('access that ends while the connection is open', () => {
    const rename = async (name: string) => {
      await updateTableName(baseId, table.id, { name });
      await updateField(table.id, table.fields[0].id, { name });
      await updateRecord(table.id, recordId(), {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: name } },
      });
    };

    /** Subscribes to a table, its field and its row, and collects what is heard of each. */
    const listenToAll = (credentials: Parameters<typeof connect>[0]) =>
      Promise.all(
        [
          [`${IdPrefix.Table}_${baseId}`, table.id],
          [`${IdPrefix.Field}_${table.id}`, table.fields[0].id],
          [recordCollection(), recordId()],
        ].map(async ([collection, docId]) => {
          const connection = connect(credentials);
          const ops = liveOpsFor(connection, collection, docId);
          expect((await subscribeAt(connection, collection, docId)).error).toBeUndefined();
          return ops;
        })
      );

    const joinAsViewer = async (label: string) => {
      const email = `ops-access-${label}-${Date.now()}@example.com`;
      const axios = await createNewUserAxios({ email, password: '12345678' });
      await emailBaseInvitation({
        baseId,
        emailBaseInvitationRo: { emails: [email], role: Role.Viewer },
      });
      const { id } = (await axios.get<{ id: string }>(USER_ME)).data;
      return { axios, id, cookie: asCookieHeader(axios.defaults.headers.Cookie) };
    };

    const hears = (ops: unknown[][], name: string) =>
      ops.map((heard) => JSON.stringify(heard).includes(name));

    afterEach(() => {
      vi.useRealTimers();
    });

    const expectToEnd = async (
      credentials: Parameters<typeof connect>[0],
      end: () => Promise<unknown>
    ) => {
      const owner = await listenToAll({ cookie: ownerCookie });
      const subject = await listenToAll(credentials);
      const before = `before ${Date.now()}`;
      await rename(before);
      await vi.waitFor(() => expect(hears(subject, before)).toEqual([true, true, true]), {
        timeout: 8000,
      });

      await end();
      // The answer a connection got when it subscribed is kept for a minute
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
      const after = `after ${Date.now()}`;
      await rename(after);
      await vi.waitFor(() => expect(hears(owner, after)).toEqual([true, true, true]), {
        timeout: 8000,
      });
      await sleep(800);
      expect(hears(subject, after)).toEqual([false, false, false]);
    };

    it('is no longer heard by a collaborator who was removed', async () => {
      const { id, cookie } = await joinAsViewer('removed');
      await expectToEnd({ cookie }, () =>
        deleteBaseCollaborator({
          baseId,
          deleteBaseCollaboratorRo: { principalId: id, principalType: PrincipalType.User },
        })
      );
    });

    it('is no longer heard by a session that signed out', async () => {
      const { axios, cookie } = await joinAsViewer('signed-out');
      await expectToEnd({ cookie }, () => axios.post(SING_OUT));
    });

    it('is no longer heard through a project share that was turned off', async () => {
      const nodes = (await getBaseNodeList(baseId)).data;
      const { shareId: baseShareId } = (
        await createBaseShare(baseId, {
          nodeId: nodes.find(({ resourceId }) => resourceId === table.id)!.id,
        })
      ).data;
      await expectToEnd({ baseShareId }, () => deleteBaseShare(baseId, baseShareId));
    });

    it.each([
      [
        'was turned off',
        (viewId: string) => disableShareView({ tableId: table.id, viewId }),
        11_000,
        [false, false],
      ],
      [
        'no longer includes records',
        (viewId: string) => updateViewShareMeta(table.id, viewId, { includeRecords: false }),
        61_000,
        [true, false],
      ],
      [
        'was given a password',
        (viewId: string) => updateViewShareMeta(table.id, viewId, { password: 'later on' }),
        11_000,
        [false, false],
      ],
      [
        'belongs to a view that was deleted',
        (viewId: string) => deleteView(table.id, viewId),
        11_000,
        [false, false],
      ],
    ])('is no longer heard through a view share that %s', async (_label, end, within, expected) => {
      const view = await createView(table.id, { name: 'shared', type: ViewType.Grid });
      const { shareId: endingShareId } = (
        await enableShareView({ tableId: table.id, viewId: view.id })
      ).data;
      const heard = await Promise.all(
        [
          [`${IdPrefix.Field}_${table.id}`, table.fields[0].id],
          [recordCollection(), recordId()],
        ].map(async ([collection, docId]) => {
          const visitor = connect({ shareId: endingShareId });
          const ops = liveOpsFor(visitor, collection, docId);
          expect((await subscribeAt(visitor, collection, docId)).error).toBeUndefined();
          return ops;
        })
      );
      const before = `before ${Date.now()}`;
      await rename(before);
      await vi.waitFor(() => expect(hears(heard, before)).toEqual([true, true]), {
        timeout: 8000,
      });

      await end(view.id);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + within });
      heard.forEach((ops) => (ops.length = 0));
      const after = `after ${Date.now()}`;
      await rename(after);
      await sleep(1500);
      // Nothing at all: an op says who made the edit even without its values
      expect(heard.map((ops) => ops.length > 0)).toEqual(expected);
    });
  });

  describe('what the record picker of a link field hears', () => {
    // It names the link field where the visitor of a view share names the share.
    let linkFieldId: string;

    const listen = async (cookie: string) => {
      const picker = connect({ cookie, shareId: linkFieldId });
      await connected(picker);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const query = picker.createSubscribeQuery(recordCollection(), {}, {}, (err) =>
        err ? reject(err) : resolve()
      );
      await promise;
      const heard: unknown[] = [];
      query.results.find(({ id }) => id === recordId())!.on('op', (op: unknown) => heard.push(op));
      return heard;
    };

    const edit = (name: string) =>
      updateRecord(table.id, recordId(), {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: name } },
      });

    beforeAll(async () => {
      const field = await createField(otherTable.id, {
        name: 'Picks',
        type: FieldType.Link,
        options: { relationship: Relationship.ManyMany, foreignTableId: table.id },
      });
      linkFieldId = field.id;
    });

    it('is the edits of the linked table, until the member is removed', async () => {
      const email = `ops-access-picker-${Date.now()}@example.com`;
      const axios = await createNewUserAxios({ email, password: '12345678' });
      await emailBaseInvitation({
        baseId,
        emailBaseInvitationRo: { emails: [email], role: Role.Editor },
      });
      const { id } = (await axios.get<{ id: string }>(USER_ME)).data;
      const heard = await listen(asCookieHeader(axios.defaults.headers.Cookie));
      await edit('picked before');
      await vi.waitFor(() => expect(JSON.stringify(heard)).toContain('picked before'), {
        timeout: 8000,
      });

      await deleteBaseCollaborator({
        baseId,
        deleteBaseCollaboratorRo: { principalId: id, principalType: PrincipalType.User },
      });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
      heard.length = 0;
      await edit('picked after');
      await sleep(1500);
      vi.useRealTimers();
      expect(heard).toEqual([]);
    });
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

    it('is nothing when the query names the share and the connection does not', async () => {
      const stranger = connect();
      const heard = liveOpsFor(stranger, records(), row());
      const share = { shareId: sharedShareId };
      const query = { a: 'qs', id: 1, c: records(), q: {}, o: { ...share, agentCustom: share } };
      expect((await ask(stranger, query)).error).toBeDefined();

      await edit({ [hiddenId]: 'not for a stranger' });
      await edit({ [shownId]: 'not for a stranger either' });
      await sleep(800);
      expect(heard).toEqual([]);
    });

    it('says that a hidden column changed, and not to what', async () => {
      const grade = await createField(shared.id, { name: 'Grade', type: FieldType.SingleLineText });
      await updateViewColumnMeta(shared.id, shared.defaultViewId!, [
        { fieldId: grade.id, columnMeta: { hidden: true } },
      ]);
      const presence = connect({ shareId: sharedShareId }).getPresence(
        getActionTriggerChannel(shared.id)
      );
      const heard: unknown[] = [];
      presence.on('receive', (_id: string, actions: unknown) => heard.push(actions));
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      presence.subscribe((error) => (error ? reject(error) : resolve()));
      await promise;

      await convertField(shared.id, grade.id, {
        type: FieldType.SingleSelect,
        options: { choices: [{ name: 'secret choice' }] },
      });
      // What open pages go by to load the column again
      await vi.waitFor(
        () => expect(heard.flat()).toContainEqual(aboutOptionsOf(grade.id, shared.id)),
        { timeout: 8000 }
      );
      expect(JSON.stringify(heard)).not.toContain('secret choice');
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

      // The change of the view ends it at once, without waiting for a kept answer to expire
      await disableShareView({ tableId: shared.id, viewId: view.id });
      await sleep(800);
      heard.length = 0;
      await edit({ [shownId]: 'after it ended' });
      await sleep(1500);
      expect([heard, viewOps]).toEqual([[], []]);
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

  describe('what the visitor of a filtered view share hears', () => {
    let filtered: ITableFullVo;
    let filteredShareId: string;
    let statusId: string;
    let noteId: string;
    let shownRow: string;
    let otherRow: string;
    let stayingRow: string;

    const records = () => `${IdPrefix.Record}_${filtered.id}`;
    const edit = (recordId: string, fields: Record<string, unknown>) =>
      updateRecord(filtered.id, recordId, { fieldKeyType: FieldKeyType.Id, record: { fields } });

    beforeAll(async () => {
      filtered = await createTable(baseId, {
        name: 'shared with a filter',
        fields: [
          { name: 'Status', type: FieldType.SingleLineText },
          { name: 'Note', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Status: 'open', Note: 'first' } },
          { fields: { Status: 'internal', Note: 'first' } },
          { fields: { Status: 'open', Note: 'first' } },
        ],
      });
      [statusId, noteId] = ['Status', 'Note'].map(
        (name) => filtered.fields.find((field) => field.name === name)!.id
      );
      [shownRow, otherRow, stayingRow] = filtered.records.map(({ id }) => id);
      await updateViewFilter(filtered.id, filtered.defaultViewId!, {
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: statusId, operator: 'is', value: 'open' }],
        },
      });
      filteredShareId = (
        await enableShareView({ tableId: filtered.id, viewId: filtered.defaultViewId! })
      ).data.shareId;
    });

    afterAll(async () => {
      await permanentDeleteTable(baseId, filtered.id);
    });

    it('is nothing of a row the view leaves out', async () => {
      const visitor = connect({ shareId: filteredShareId });
      const shown = liveOpsFor(visitor, records(), shownRow);
      const other = liveOpsFor(visitor, records(), otherRow);

      expect((await subscribeAt(visitor, records(), otherRow)).error).toBeDefined();
      const bulk = { a: 'bs', c: records(), b: { [shownRow]: aheadVersion, [otherRow]: 0 } };
      expect((await ask(visitor, bulk)).error).toBeDefined();
      expect((await subscribeAt(visitor, records(), shownRow)).error).toBeUndefined();

      await edit(otherRow, { [noteId]: 'about an internal row' });
      await edit(shownRow, { [noteId]: 'about an open row' });
      await vi.waitFor(() => expect(JSON.stringify(shown)).toContain('about an open row'), {
        timeout: 8000,
      });
      expect(other).toEqual([]);
    });

    it('goes on for the other rows when one leaves the view', async () => {
      const visitor = connect({ shareId: filteredShareId });
      const left = liveOpsFor(visitor, records(), shownRow);
      const staying = liveOpsFor(visitor, records(), stayingRow);
      for (const id of [shownRow, stayingRow]) {
        expect((await subscribeAt(visitor, records(), id)).error).toBeUndefined();
      }

      await edit(shownRow, { [statusId]: 'gone from the view' });
      await edit(stayingRow, { [noteId]: 'right after the other one left' });
      await vi.waitFor(
        () => expect(JSON.stringify(staying)).toContain('right after the other one left'),
        { timeout: 8000 }
      );
      expect(JSON.stringify(left)).not.toContain('gone from the view');
      await edit(shownRow, { [statusId]: 'open' });
    });

    it('is nothing of a row that left the view, and the whole row once it is back', async () => {
      const visitor = connect({ shareId: filteredShareId });
      const pushed: string[] = [];
      visitor.on('receive', ({ data }: ConnectionReceiveRequest) => {
        pushed.push(JSON.stringify(data));
      });
      const doc = visitor.get(records(), shownRow);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      doc.subscribe((error) => (error ? reject(error) : resolve()));
      await promise;
      await edit(shownRow, { [noteId]: 'still in the view' });
      await vi.waitFor(() => expect(doc.data.fields[noteId]).toBe('still in the view'), {
        timeout: 8000,
      });

      await edit(shownRow, { [statusId]: 'no longer open' });
      await edit(shownRow, { [noteId]: 'written while it was away' });
      await edit(shownRow, { [noteId]: 'ready to be seen' });
      await sleep(1000);
      expect(pushed.join()).not.toMatch(/no longer open|written while it was away|ready to be/);

      await edit(shownRow, { [statusId]: 'open' });
      await vi.waitFor(() => expect(doc.data.fields[noteId]).toBe('ready to be seen'), {
        timeout: 8000,
      });
      expect(doc.data.fields[statusId]).toBe('open');
      await edit(shownRow, { [noteId]: 'live again' });
      await vi.waitFor(() => expect(doc.data.fields[noteId]).toBe('live again'), {
        timeout: 8000,
      });
      expect(pushed.join()).not.toMatch(/no longer open|written while it was away/);
    });
  });

  it('tells why an AI task failed to those who can edit only', async () => {
    const nodeId = (await getBaseNodeList(baseId)).data.find(
      ({ resourceId }) => resourceId === table.id
    )!.id;
    const { shareId: baseShareId } = (await createBaseShare(baseId, { nodeId })).data;
    const channel = getActionTriggerChannel(table.id);
    const listen = async (connection: Connection) => {
      const heard: unknown[] = [];
      const presence = connection.getPresence(channel);
      presence.on('receive', (_id: string, actions: unknown) => heard.push(actions));
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      presence.subscribe((error) => (error ? reject(error) : resolve()));
      await promise;
      return heard;
    };
    const cell = { recordId: recordId(), fieldId: table.fields[0].id };
    const fail = (errorMsg: string) =>
      shareDbService
        .connect()
        .getPresence(channel)
        .create(table.id)
        .submit([{ actionKey: 'taskFailed', payload: { ...cell, errorMsg } }]);
    const told = (errorMsg: string) => [
      { actionKey: 'taskFailed', payload: { ...cell, errorMsg } },
    ];
    const toldThatOnly = [{ actionKey: 'taskFailed', payload: cell }];

    const viewVisitor = await listen(connect({ shareId }));
    const reader = await listen(connect({ baseShareId }));
    const member = await listen(connect({ cookie: ownerCookie }));
    fail('provider says no');
    await vi.waitFor(
      () => {
        expect(member).toEqual([told('provider says no')]);
        expect(viewVisitor).toEqual([toldThatOnly]);
        expect(reader).toEqual([toldThatOnly]);
      },
      { timeout: 8000 }
    );

    await updateBaseShare(baseId, baseShareId, { allowEdit: true });
    const editor = await listen(connect({ baseShareId, cookie: outsiderCookie }));
    fail('provider says no again');
    await vi.waitFor(() => expect(editor).toEqual([told('provider says no again')]), {
      timeout: 8000,
    });
    await deleteBaseShare(baseId, baseShareId);
  });

  it('tells the visitor of a project share that a table is back, without its views', async () => {
    const restored = await createTable(baseId, {
      name: 'back from the trash',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
    });
    const viewId = restored.defaultViewId!;
    const { shareId: viewShareId } = (await enableShareView({ tableId: restored.id, viewId })).data;
    await updateViewShareMeta(restored.id, viewId, {
      includeRecords: true,
      password: 'restored-table-password',
    });
    const { shareId: baseShareId } = (await createBaseShare(baseId, {})).data;
    const visitor = connect({ baseShareId });
    const pushed: string[] = [];
    visitor.on('receive', ({ data }: ConnectionReceiveRequest) => {
      pushed.push(JSON.stringify(data));
    });
    const tables = `${IdPrefix.Table}_${baseId}`;
    const query = visitor.createSubscribeQuery(tables, {});
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    query.on('ready', () => resolve());
    query.on('error', reject);
    await promise;
    const listed = () => query.results.map((doc) => doc.id);
    expect(listed()).toContain(restored.id);
    // The page that has the table open hears about the table itself as well
    const open = connect({ baseShareId });
    const created: unknown[] = [];
    open.on('receive', ({ data }: ConnectionReceiveRequest) => {
      pushed.push(JSON.stringify(data));
      if (data?.create) created.push(data.create);
    });
    expect((await subscribeAt(open, tables, restored.id)).error).toBeUndefined();

    await deleteTable(baseId, restored.id);
    await vi.waitFor(() => expect(listed()).not.toContain(restored.id), { timeout: 8000 });
    const { trashItems } = (
      await getTrashItems({ resourceType: TrashType.Base, resourceId: baseId })
    ).data;
    const entry = (trashItems as ITrashItemVo[]).find((item) => item.resourceId === restored.id)!;
    await restoreTrash(entry.id);
    await vi.waitFor(() => expect(listed()).toContain(restored.id), { timeout: 8000 });
    await vi.waitFor(() => expect(created).toHaveLength(1), { timeout: 8000 });
    expect(JSON.stringify(created)).toContain('back from the trash');
    expect(pushed.join()).not.toContain(viewShareId);
    expect(pushed.join()).not.toContain('password');

    await deleteBaseShare(baseId, baseShareId);
    await permanentDeleteTable(baseId, restored.id);
  });
});
