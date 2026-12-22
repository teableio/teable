import ShareDB from 'sharedb';
import type { Connection } from 'sharedb/lib/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryAgent } from './query-cancellation';
import { registerQueryCancellation } from './query-cancellation';
import { registerQueryReconnectCheck } from './query-reconnect';

interface IWireMessage {
  a: string;
  id?: number;
  d?: string;
  error?: { message: string };
}

/** MemoryDB whose polls wait to be answered, with the ids the caller may read or a refusal. */
class GatedMemoryDB extends ShareDB.MemoryDB {
  readonly polls: ((answer: string[] | Error) => void)[] = [];

  queryPoll(...[, , , callback]: Parameters<ShareDB.MemoryDB['queryPoll']>) {
    this.polls.push((answer) =>
      answer instanceof Error ? callback(answer) : callback(null, answer)
    );
  }
}

const refusal = new Error('refused');

// Records are cancelled by registerQueryCancellation as well, the other types are not.
describe.each(['fld_tblReconnect', 'rec_tblReconnect'])('reconnecting a query on %s', (c) => {
  let db: GatedMemoryDB;
  let backend: ShareDB;
  let server: Connection;
  let client: Connection;
  let received: IWireMessage[];

  const create = (id: string) =>
    new Promise<void>((resolve, reject) =>
      server.get(c, id).create({ n: 0 }, (error) => (error ? reject(error) : resolve()))
    );
  const edit = (id: string) =>
    new Promise<void>((resolve, reject) =>
      server
        .get(c, id)
        .submitOp([{ p: ['n'], na: 1 }], {}, (error) => (error ? reject(error) : resolve()))
    );
  /** Subscribes as a client does that had these documents in its results. */
  const resume = async (...ids: string[]) => {
    client.send({ a: 'qs', id: 1, c, q: {}, r: ids.map((id) => [id, 1]) } as never);
    await vi.waitFor(() => expect(db.polls).toHaveLength(1));
  };
  const reply = () => vi.waitFor(() => received.find(({ a }) => a === 'qs') ?? Promise.reject());
  const heard = () => received.filter(({ a }) => a === 'op').map(({ d }) => d);
  const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
  const subscriptions = () =>
    Object.keys((client as unknown as { agent: QueryAgent }).agent.subscribedQueries);

  beforeEach(async () => {
    db = new GatedMemoryDB();
    backend = new ShareDB({ db });
    registerQueryReconnectCheck(backend);
    registerQueryCancellation(backend);
    server = backend.connect();
    client = backend.connect();
    received = [];
    client.on('receive', (request) => {
      const data = request.data as IWireMessage;
      if (data.a !== 'qs' && data.a !== 'op' && data.a !== 'q') return;
      received.push(structuredClone(data));
      request.data = null;
    });
    await vi.waitFor(() => expect(client.state).toBe('connected'));
    await create('one');
    await create('two');
  });

  afterEach(() => {
    server.close();
    client.close();
    backend.close();
  });

  it('delivers nothing once the query is refused', async () => {
    await resume('one');
    db.polls[0](refusal);
    expect((await reply()).error?.message).toBe('refused');

    await edit('one');
    await settled();
    expect(heard()).toEqual([]);
    expect(subscriptions()).toEqual([]);
    expect(db.polls).toHaveLength(1);
  });

  it('delivers no edit made while the query was being refused', async () => {
    await resume('one');
    await edit('one');
    db.polls[0](refusal);
    await reply();
    await settled();
    expect(heard()).toEqual([]);
  });

  it('delivers an edit made before the query was answered, after the answer', async () => {
    db.pollDebounce = 0;
    await resume('one');
    await edit('one');
    await settled();
    expect(heard()).toEqual([]);

    db.polls[0](['one']);
    expect((await reply()).error).toBeUndefined();
    await vi.waitFor(() => expect(db.polls).toHaveLength(2));
    db.polls[1](['one']);
    await vi.waitFor(() => expect(heard()).toEqual(['one']));
  });

  it('delivers later edits of the documents the server lists, and of no other', async () => {
    db.skipPoll = () => true;
    await resume('one', 'two');
    db.polls[0](['one']);
    await reply();

    await edit('two');
    await edit('one');
    await vi.waitFor(() => expect(heard()).toEqual(['one']));
    expect(subscriptions()).toEqual(['1']);
  });
});
