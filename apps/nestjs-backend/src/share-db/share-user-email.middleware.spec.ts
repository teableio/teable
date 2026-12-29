import ShareDB from 'sharedb';
import type { Connection } from 'sharedb/lib/client';
import { describe, expect, it, vi } from 'vitest';
import { authMiddleware } from './auth.middleware';
import { registerShareUserEmailFilter } from './share-user-email.middleware';
import { registerViewShareVisitorOpsFilter } from './view-share-visitor-ops.middleware';

const collection = 'rec_tblFixture';
const recordId = 'recFixture';

type IAgent = ShareDB.middleware.ConnectContext['agent'];
interface IWireMessage {
  a?: string;
  d?: string;
  v?: number;
  data?: { d: string; data: unknown }[];
  create?: { data: unknown };
  op?: unknown;
  del?: boolean;
}

const complete = (action: (callback: (error?: unknown) => void) => void) => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  action((error) => (error ? reject(error) : resolve()));
  return promise;
};

const oldIdentity = { id: 'usrOld', title: 'Former member' };
const newIdentity = { id: 'usrNew', title: 'Current member' };
const oldMember = { ...oldIdentity, email: 'old-member@example.test' };
const newMember = { ...newIdentity, email: 'new-member@example.test' };
const contact = 'customer@example.test';
const record = (member: typeof oldIdentity) => ({
  id: recordId,
  fields: { fldShown: [member], fldContact: contact },
});

const memberPath = ['fields', 'fldShown'];
const hiddenEdit = { p: ['fields', 'fldHidden'], oi: 'not visible in the view share' };

const expectOpPayloads = (ops: IWireMessage[], expected: unknown[]) => {
  expect(ops.map(({ v }) => v)).toEqual([0, 1, 2, 3]);
  expect(ops.map(({ create, op, del }) => create?.data ?? op ?? del)).toEqual(expected);
};

describe('ShareDB member emails', () => {
  it('omits them from view, base and node share snapshots and ops without changing member delivery', async () => {
    const backend = new ShareDB();
    authMiddleware(backend);
    registerViewShareVisitorOpsFilter(
      backend,
      async () => ['fldShown', 'fldContact'],
      async () => 'all'
    );
    registerShareUserEmailFilter(backend);
    const author = backend.connect() as Connection;
    const recipients = [
      { url: '/socket?shareId=shrView', shared: true, hidesColumn: true },
      { url: '/socket?baseShareId=shrBase', shared: true, hidesColumn: false },
      { url: '/socket?baseShareId=shrNode', shared: true, hidesColumn: false },
      { url: '/socket', shared: false, hidesColumn: false },
    ].map((recipient) => ({
      ...recipient,
      connection: backend.connect(undefined, {
        headers: { cookie: 'session=fixture' },
        url: recipient.url,
      }) as Connection & { agent: IAgent },
      messages: [] as IWireMessage[],
    }));
    backend.on('send', (agent: IAgent, message: IWireMessage) => {
      recipients
        .find(({ connection }) => connection.agent === agent)
        ?.messages.push(structuredClone(message));
    });

    try {
      await Promise.all(
        recipients.map(({ connection }) =>
          complete((done) => connection.get(collection, recordId).subscribe(done))
        )
      );
      const source = author.get(collection, recordId);
      await complete((done) => source.create(record(oldMember), done));
      await Promise.all(
        recipients.map(({ connection }) =>
          complete((done) => connection.createFetchQuery(collection, {}, {}, done))
        )
      );
      await complete((done) =>
        source.submitOp([{ p: memberPath, oi: [newMember], od: [oldMember] }, hiddenEdit], {}, done)
      );
      await complete((done) =>
        source.submitOp([{ p: [...memberPath, 0], ld: newMember }], {}, done)
      );
      await complete((done) => source.del(done));

      for (const { connection, messages, shared, hidesColumn } of recipients) {
        const previous = shared ? oldIdentity : oldMember;
        const next = shared ? newIdentity : newMember;
        const expected = [
          record(previous),
          [{ p: memberPath, oi: [next], od: [previous] }, ...(hidesColumn ? [] : [hiddenEdit])],
          [{ p: [...memberPath, 0], ld: next }],
          true,
        ];
        const queryRows = messages.find(({ a }) => a === 'qf')?.data;
        expect(queryRows?.find(({ d }) => d === recordId)?.data).toEqual(record(previous));
        await vi.waitFor(() =>
          expectOpPayloads(
            messages.filter(({ a, d }) => a === 'op' && d === recordId),
            expected
          )
        );

        const replay = Promise.withResolvers<IWireMessage[]>();
        backend.getOps(connection.agent, collection, recordId, 0, 4, {}, (error, ops) => {
          if (error) replay.reject(error);
          else replay.resolve(ops);
        });
        expectOpPayloads(await replay.promise, expected);
      }
    } finally {
      recipients.forEach(({ connection }) => connection.close());
      author.close();
      await complete((done) => backend.close(done));
    }
  });
});
