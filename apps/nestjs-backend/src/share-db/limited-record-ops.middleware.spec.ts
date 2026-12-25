import { ForbiddenException } from '@nestjs/common';
import type { IRecord } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_ENDED } from './access-ended';
import { INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import type { IRecordReadLimits } from './interface';
import {
  asShownBySnapshot,
  createLimitedRecordOpsFilter,
  type IRecordReader,
} from './limited-record-ops.middleware';

const HIDDEN_FIELD: IRecordReadLimits = {
  fields: { fldName: true, fldNote: true, fldSecret: false },
  decidedBy: [],
};
const BY_STATUS: IRecordReadLimits = {
  fields: { fldName: true, fldNote: true, fldStatus: true, fldSecret: false },
  decidedBy: ['fldStatus'],
};

const edit = (fieldId: string, oi: unknown, od?: unknown) => ({ p: ['fields', fieldId], oi, od });

const setup = ({
  limits,
  records = {},
  custom = { cookie: 'session' },
}: {
  limits?: IRecordReadLimits;
  records?: Record<string, Partial<IRecord>>;
  custom?: object;
}) => {
  const reader = {
    limits: vi.fn<IRecordReader['limits']>(async () => limits),
    read: vi.fn<IRecordReader['read']>(
      async (_agent, _collection, ids) =>
        new Map(ids.flatMap((id) => (records[id] ? [[id, { id, ...records[id] } as IRecord]] : [])))
    ),
  };
  const filter = createLimitedRecordOpsFilter(reader);
  const agent = { custom, closed: false };
  /** The same without a copy: whether the op itself is sent, and when. */
  const pass = (op: object, id = 'recOne') =>
    new Promise<boolean>((resolve) => {
      filter({ collection: 'rec_tblOne', id, agent, op }, (error) => resolve(!error));
    });
  /** What the connection is sent of the op, or nothing when it is not sent. */
  const hear = (op: object, id = 'recOne', collection = 'rec_tblOne') =>
    new Promise<object | undefined>((resolve, reject) => {
      const copy = { ...op };
      filter({ collection, id, agent, op: copy }, (error) => {
        if (error && error !== ACCESS_ENDED) return reject(error);
        resolve(error ? undefined : copy);
      });
    });
  return { reader, agent, hear, pass };
};

describe('createLimitedRecordOpsFilter', () => {
  it('sends edits as they are to a connection without limits', async () => {
    const { reader, hear } = setup({});
    const op = { v: 3, op: [edit('fldSecret', 'new', 'old')] };
    expect(await hear(op)).toEqual(op);
    expect(reader.read).not.toHaveBeenCalled();
  });

  it.each([
    ['another collection', {}, 'fld_tblOne'],
    ['the server itself', { [INTERNAL_SHAREDB_CONNECTION]: true }, 'rec_tblOne'],
    ['a view share visitor, who has a filter of their own', { shareId: 'shrView' }, 'rec_tblOne'],
  ])('leaves %s alone', async (_label, custom, collection) => {
    const { reader, hear } = setup({ limits: HIDDEN_FIELD, custom });
    const op = { op: [edit('fldSecret', 'new')] };
    expect(await hear(op, 'recOne', collection)).toEqual(op);
    expect(reader.limits).not.toHaveBeenCalled();
  });

  it('takes hidden fields out, and one it does not know, without reading the record', async () => {
    const { reader, hear } = setup({ limits: HIDDEN_FIELD });
    const name = edit('fldName', 'new', 'old');
    const seen = { p: ['lastModifiedBy'], oi: 'usrOne' };
    const op = { v: 3, op: [name, edit('fldSecret', 's', 'o'), edit('fldLater', 'l'), seen] };
    expect(await hear(op)).toEqual({ v: 3, op: [name, seen] });
    // The version goes on, so the client's copy stays in step
    expect(await hear({ v: 4, op: [edit('fldSecret', 's')] })).toEqual({ v: 4, op: [] });
    expect(
      await hear({
        v: 0,
        create: { data: { id: 'recOne', fields: { fldName: 'n', fldSecret: 's' } } },
      })
    ).toEqual({ v: 0, create: { data: { id: 'recOne', fields: { fldName: 'n' } } } });
    expect(reader.read).not.toHaveBeenCalled();
  });

  describe('when what is shown depends on the record', () => {
    it('sends what the record shows now, and never the value before', async () => {
      const { reader, hear } = setup({
        limits: BY_STATUS,
        records: { recOne: { fields: { fldName: 'shown' } } },
      });
      const op = {
        v: 3,
        op: [
          edit('fldName', 'edited', 'before'),
          edit('fldNote', 'n', 'before'),
          edit('fldSecret', 's'),
        ],
      };
      expect(await hear(op)).toEqual({
        v: 3,
        op: [
          { p: ['fields', 'fldName'], oi: 'shown' },
          { p: ['fields', 'fldNote'], oi: null },
        ],
      });
      expect(reader.read).toHaveBeenCalledWith(
        expect.anything(),
        'rec_tblOne',
        ['recOne'],
        ['fldName', 'fldNote']
      );
    });

    it('sends the whole record once an edit may change what it shows', async () => {
      const { reader, hear } = setup({
        limits: BY_STATUS,
        records: {
          recOne: {
            fields: { fldName: 'n', fldStatus: 'open' },
            permissions: { read: {} },
          } as never,
        },
      });
      expect(await hear({ v: 3, op: [edit('fldStatus', 'open', 'closed')] })).toEqual({
        v: 3,
        op: [
          { p: ['fields', 'fldName'], oi: 'n' },
          { p: ['fields', 'fldNote'], oi: null },
          { p: ['fields', 'fldStatus'], oi: 'open' },
          { p: ['permissions'], oi: { read: {} } },
        ],
      });
      expect(reader.read.mock.calls[0][3]).toBeUndefined();
    });

    it('sends a created record as it is shown', async () => {
      const { hear } = setup({
        limits: BY_STATUS,
        records: { recOne: { fields: { fldName: 'n' } } },
      });
      const create = {
        type: 'json0',
        data: { id: 'recOne', fields: { fldName: 'n', fldNote: 'x' } },
      };
      expect(await hear({ v: 0, create })).toEqual({
        v: 0,
        create: { type: 'json0', data: { id: 'recOne', fields: { fldName: 'n' } } },
      });
    });

    it('does not read for an edit that shows nothing either way', async () => {
      const { reader, hear } = setup({ limits: BY_STATUS });
      expect(await hear({ v: 3, op: [edit('fldSecret', 's')] })).toEqual({ v: 3, op: [] });
      expect(await hear({ v: 4, del: true })).toEqual({ v: 4, del: true });
      expect(reader.read).not.toHaveBeenCalled();
    });

    it('drops an edit whose record is gone or could not be read', async () => {
      const { reader, hear } = setup({ limits: BY_STATUS, records: { recOne: { fields: {} } } });
      expect(await hear({ op: [edit('fldName', 'a')] }, 'recGone')).toBeUndefined();
      reader.read.mockRejectedValueOnce(new Error('down'));
      expect(await hear({ op: [edit('fldName', 'a')] })).toBeUndefined();
      expect(await hear({ op: [edit('fldName', 'a')] })).toBeDefined();
    });

    it('reads for the edits that arrive meanwhile at once, and keeps their order', async () => {
      const { reader, hear } = setup({
        limits: BY_STATUS,
        records: { recOne: { fields: {} }, recTwo: { fields: {} } },
      });
      const order: string[] = [];
      const send = (name: string, id: string, op: object) =>
        hear(op, id).then(() => order.push(name));
      await Promise.all([
        send('first', 'recOne', { op: [edit('fldName', 1)] }),
        send('second', 'recTwo', { op: [edit('fldName', 2)] }),
        send('third', 'recOne', { op: [edit('fldNote', 3)] }),
        send('removal', 'recTwo', { del: true }),
      ]);
      expect(order).toEqual(['first', 'second', 'third', 'removal']);
      expect(reader.read).toHaveBeenCalledTimes(2);
      expect(reader.read.mock.calls[1].slice(2)).toEqual([
        ['recTwo', 'recOne'],
        ['fldName', 'fldNote'],
      ]);
    });

    it('sends what was made from its own snapshot as it is, ahead of the edits it reads for', async () => {
      const { reader, hear, pass } = setup({
        limits: BY_STATUS,
        records: { recOne: { fields: { fldName: 'shown' } } },
      });
      const reading = Promise.withResolvers<ReadonlyMap<string, IRecord>>();
      reader.read.mockReturnValueOnce(reading.promise);
      const order: string[] = [];
      const live = hear({ v: 3, op: [edit('fldName', 'edited')] }).then(() => order.push('live'));
      await vi.waitFor(() => expect(reader.read).toHaveBeenCalledTimes(1));

      const caughtUp = { v: 3, op: [edit('fldName', 'shown'), edit('fldSecret', null)] };
      expect(await pass(asShownBySnapshot(caughtUp))).toBe(true);
      order.push('catch-up');
      expect(caughtUp.op).toHaveLength(2);
      expect(reader.limits).toHaveBeenCalledTimes(1);
      expect(reader.read).toHaveBeenCalledTimes(1);

      reading.resolve(new Map());
      await live;
      expect(order).toEqual(['catch-up', 'live']);
      // Only the op that was marked: a copy of it is cut like any other
      expect(await hear(caughtUp)).toEqual({
        v: 3,
        op: [{ p: ['fields', 'fldName'], oi: 'shown' }],
      });
    });

    it('does not read for a connection that has closed', async () => {
      const { reader, agent, hear } = setup({ limits: BY_STATUS });
      agent.closed = true;
      expect(await hear({ op: [edit('fldName', 'a')] })).toBeUndefined();
      expect(reader.read).not.toHaveBeenCalled();
    });
  });

  describe('when the limits cannot be asked for', () => {
    const name = edit('fldName', 'n');
    const op = { op: [name, edit('fldSecret', 's')] };
    const down = () => Promise.reject(new Error('down'));

    it('goes by those it knew, and sends nothing before it knew any', async () => {
      const { reader, hear } = setup({ limits: HIDDEN_FIELD });
      reader.limits.mockImplementationOnce(down);
      expect(await hear(op)).toBeUndefined();
      expect(await hear(op)).toEqual({ op: [name] });
      reader.limits.mockImplementationOnce(down);
      expect(await hear(op)).toEqual({ op: [name] });
    });

    it('forgets those it knew once the connection is refused', async () => {
      const { reader, hear } = setup({ limits: HIDDEN_FIELD });
      expect(await hear(op)).toEqual({ op: [name] });

      reader.limits.mockRejectedValueOnce(new ForbiddenException());
      expect(await hear(op)).toBeUndefined();
      reader.limits.mockImplementationOnce(down);
      expect(await hear(op)).toBeUndefined();
      expect(await hear(op)).toEqual({ op: [name] });
    });

    it('does not send an edit of a field created since as if the field were hidden', async () => {
      const { reader, hear } = setup({ limits: HIDDEN_FIELD });
      await hear(op);
      const later = { op: [name, edit('fldLater', 'l')] };
      reader.limits.mockImplementation(down);
      expect(await hear(later)).toBeUndefined();
      // Leaves the others that were waiting with it alone
      expect(await Promise.all([hear(op), hear(later), hear(op)])).toEqual([
        { op: [name] },
        undefined,
        { op: [name] },
      ]);

      const fields = { ...HIDDEN_FIELD.fields, fldLater: true };
      reader.limits.mockResolvedValue({ ...HIDDEN_FIELD, fields });
      expect(await hear(later)).toEqual(later);
    });
  });
});
