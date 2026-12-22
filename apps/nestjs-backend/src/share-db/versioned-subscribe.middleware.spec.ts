import ShareDB from 'sharedb';
import type { Connection } from 'sharedb/lib/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerVersionedSubscribeCheck } from './versioned-subscribe.middleware';

describe('subscribing to a document held at a version', () => {
  const c = 'tbl_bseProject';
  let backend: ShareDB;
  let client: Connection;
  const assertReadable = vi.fn(async (_agent: unknown, _collection: string, ids: string[]) => {
    if (ids.includes('tblHidden')) throw new Error('not yours');
  });

  const ask = (message: Record<string, unknown>) =>
    new Promise<{ error?: { message: string } }>((resolve) => {
      client.on('receive', (request) => {
        if (request.data?.a !== message.a) return;
        const { data } = request;
        request.data = null;
        resolve(data as never);
      });
      client.send(message as never);
    });

  beforeEach(async () => {
    assertReadable.mockClear();
    backend = new ShareDB();
    registerVersionedSubscribeCheck(backend, assertReadable);
    client = backend.connect();
    await vi.waitFor(() => expect(client.state).toBe('connected'));
  });

  afterEach(() => {
    client.close();
    backend.close();
  });

  it.each([
    ['one', { a: 's', c, d: 'tblHidden', v: 0 }],
    ['several', { a: 'bs', c, b: { tblShown: 0, tblHidden: 0 } }],
  ])('refuses %s the connection may not read', async (_label, message) => {
    expect((await ask(message)).error?.message).toBe('not yours');
  });

  it('serves the documents it may', async () => {
    expect((await ask({ a: 'bs', c, b: { tblShown: 0 } })).error).toBeUndefined();
    expect(assertReadable).toHaveBeenCalledWith(expect.anything(), c, ['tblShown']);
  });

  it.each([
    ['a subscription that reads the snapshot', { a: 's', c, d: 'tblHidden' }],
    ['a bulk one', { a: 'bs', c, b: ['tblHidden'] }],
    ['a fetch', { a: 'f', c, d: 'tblHidden', v: 0 }],
  ])('leaves %s to the read it makes', async (_label, message) => {
    await ask(message);
    expect(assertReadable).not.toHaveBeenCalled();
  });
});
