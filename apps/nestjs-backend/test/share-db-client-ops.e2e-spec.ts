import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { FieldType, HttpErrorCode, IdPrefix } from '@teable/core';
import { enableShareView } from '@teable/openapi';
import type { ITableFullVo } from '@teable/openapi';
import type { Connection } from 'sharedb/lib/client';
import type { ConnectionReceiveRequest } from 'sharedb/lib/sharedb';
import { ShareDbService } from '../src/share-db/share-db.service';
import { createTable, initApp, permanentDeleteTable } from './utils/init-app';

type IReply = { a?: string; c?: string; d?: string; error?: { code?: unknown } };

const KEY = 'shareDbClientOpsPolluted';

/**
 * Writes go through the REST API, and ShareDB 5.2.2 applies a submitted op in memory before the
 * adapter refuses to commit it. A json0 path can be shaped to write onto Object.prototype there, so
 * no op from a client may get that far, whoever sends it and whatever source it names.
 */
describe('ShareDB ops sent by clients (e2e)', () => {
  let app: INestApplication;
  let shareDbService: ShareDbService;
  let ownerCookie: string;
  let table: ITableFullVo;
  let shareId: string;
  const baseId = globalThis.testConfig.baseId;
  const connections: Connection[] = [];

  const connect = (options: { cookie?: string; shareId?: string }) => {
    const query = options.shareId ? `?shareId=${options.shareId}` : '';
    const connection = shareDbService.connect(undefined, {
      url: `ws://localhost:${process.env.PORT}/socket${query}`,
      headers: options.cookie ? { cookie: options.cookie } : {},
    });
    connection.on('error', () => undefined);
    connections.push(connection);
    return connection;
  };

  /** Sends the op as it goes over the wire: the client library would apply it locally first. */
  const sendOp = async (connection: Connection, message: Record<string, unknown>) => {
    const deadline = Date.now() + 5000;
    while (connection.state !== 'connected' && Date.now() < deadline) await sleep(20);
    const { promise, resolve } = Promise.withResolvers<IReply>();
    connection.on('receive', (request: ConnectionReceiveRequest) => {
      const data: IReply | undefined = request.data;
      if (data?.a !== 'op' || data.c !== message.c || data.d !== message.d) return;
      request.data = null;
      resolve(data);
    });
    connection.send({ a: 'op', v: 1, seq: 1, src: 'client', ...message } as never);
    return promise;
  };

  beforeAll(async () => {
    const context = await initApp();
    app = context.app;
    ownerCookie = context.cookie;
    shareDbService = app.get(ShareDbService);
    table = await createTable(baseId, {
      name: 'client ops',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'row' } }],
    });
    shareId = (await enableShareView({ tableId: table.id, viewId: table.defaultViewId! })).data
      .shareId;
  });

  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>)[KEY];
  });

  afterAll(async () => {
    for (const connection of connections) connection.close();
    await permanentDeleteTable(baseId, table.id);
    await app.close();
  });

  const shapedPath = [['__proto__'], KEY];

  it.each([
    ['a collaborator', () => ({ cookie: ownerCookie })],
    ['the visitor of a view share', () => ({ shareId })],
  ])('refuses an op from %s before it is applied', async (_label, credentials) => {
    const reply = await sendOp(connect(credentials()), {
      c: `${IdPrefix.Record}_${table.id}`,
      d: table.records[0].id,
      op: [{ p: shapedPath, oi: 'x' }],
    });

    expect(KEY in {}).toBe(false);
    expect(reply.error?.code).toBe(HttpErrorCode.RESTRICTED_RESOURCE);
  });

  it('refuses an op that names the source of the server', async () => {
    const reply = await sendOp(connect({ cookie: ownerCookie }), {
      c: `${IdPrefix.Field}_${table.id}`,
      d: table.fields[0].id,
      src: '@@v2-projection:client',
      x: { source: '@@v2-projection' },
      op: [{ p: shapedPath, oi: 'x' }],
    });

    expect(KEY in {}).toBe(false);
    expect(reply.error?.code).toBe(HttpErrorCode.RESTRICTED_RESOURCE);
  });
});
