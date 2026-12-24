import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_ENDED } from './access-ended';
import {
  createViewShareVisitorOpsFilter,
  type IListReadableDocIds,
  type IListReadableRecordIds,
  type ILiveOp,
} from './view-share-visitor-ops.middleware';

const editOp = (fieldId: string, v = 4): ILiveOp => ({
  v,
  op: [{ p: ['fields', fieldId], oi: 'new', od: 'old' }],
});

const setup = (
  listReadable: IListReadableDocIds,
  custom: object = { shareId: 'shrFixture' },
  listReadableRecords: IListReadableRecordIds = async () => 'all'
) => {
  const filter = createViewShareVisitorOpsFilter(listReadable, listReadableRecords);
  const agent = { custom };
  return async (collection: string, op: ILiveOp, id = 'recFixture') => {
    await new Promise<void>((resolve, reject) =>
      filter({ collection, id, agent, op }, (err) => (err ? reject(err) : resolve()))
    );
    return op;
  };
};

describe('createViewShareVisitorOpsFilter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the values of hidden fields and keeps the version and the visible ones', async () => {
    const send = setup(vi.fn().mockResolvedValue(['fldShown']));
    const op: ILiveOp = {
      v: 4,
      src: 'source',
      op: [
        { p: ['fields', 'fldHidden'], oi: 'secret', od: 'old secret' },
        { p: ['fields', 'fldShown'], oi: 'shown' },
        { p: ['lastModifiedTime'], oi: '2026-12-03' },
      ],
    };
    const edits = op.op;
    expect(await send('rec_tblFixture', op)).toEqual({
      v: 4,
      src: 'source',
      op: [
        { p: ['fields', 'fldShown'], oi: 'shown' },
        { p: ['lastModifiedTime'], oi: '2026-12-03' },
      ],
    });
    // Shared with the other subscribers of the document.
    expect(edits).toHaveLength(3);
  });

  it('still sends an op that only edits hidden fields, empty, so the version moves on', async () => {
    const send = setup(vi.fn().mockResolvedValue(['fldShown']));
    expect(await send('rec_tblFixture', editOp('fldHidden'))).toEqual({ v: 4, op: [] });
  });

  it('trims a created record the same way', async () => {
    const send = setup(vi.fn().mockResolvedValue(['fldShown']));
    const data = { id: 'recFixture', fields: { fldShown: 1, fldHidden: 2 } };
    expect(await send('rec_tblFixture', { v: 0, create: { type: 'json0', data } })).toEqual({
      v: 0,
      create: { type: 'json0', data: { id: 'recFixture', fields: { fldShown: 1 } } },
    });
    expect(data.fields).toEqual({ fldShown: 1, fldHidden: 2 });
  });

  it('sends no value when it cannot tell what the share shows', async () => {
    const send = setup(vi.fn().mockRejectedValue(new Error('down')));
    expect((await send('rec_tblFixture', editOp('fldShown'))).op).toEqual([]);
  });

  it('sends nothing once the share refuses, and asks again only after a while', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const listReadable = vi.fn<IListReadableDocIds>().mockResolvedValueOnce(['fldShown']);
    const send = setup(listReadable);
    expect(await send('rec_tblFixture', editOp('fldShown'))).toEqual(editOp('fldShown'));

    vi.advanceTimersByTime(10_000);
    // Neither who made an edit nor an empty op
    const author: ILiveOp = { v: 5, op: [{ p: ['lastModifiedByActorId'], oi: 'usrMember' }] };
    for (const op of [author, editOp('fldShown'), editOp('fldHidden')]) {
      await expect(send('rec_tblFixture', op)).rejects.toBe(ACCESS_ENDED);
      vi.advanceTimersByTime(2_000);
    }
    expect(listReadable).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    listReadable.mockResolvedValue(['fldShown']);
    expect(await send('rec_tblFixture', editOp('fldShown'))).toEqual(editOp('fldShown'));
  });

  it('sends deletions, also after the share ended', async () => {
    const send = setup(vi.fn().mockResolvedValue(undefined));
    const gone = (): ILiveOp => ({ v: 7, del: true });
    expect(await send('rec_tblFixture', gone())).toEqual(gone());
    expect(await send('viw_tblFixture', gone(), 'viwShared')).toEqual(gone());
  });

  it.each([
    ['a member', { cookie: 'session' }],
    ['a project share', { shareId: 'shrFixture', baseShareId: 'shrBase' }],
    ['an internal connection', {}],
  ])('leaves %s alone and asks nothing', async (_label, custom) => {
    const listReadable = vi.fn();
    const send = setup(listReadable, custom);
    expect(await send('rec_tblFixture', editOp('fldHidden'))).toEqual(editOp('fldHidden'));
    expect(listReadable).not.toHaveBeenCalled();
  });

  it('empties ops on fields and views the share does not expose', async () => {
    const send = setup(
      vi.fn(async (_agent, docType) => (docType === 'fld' ? ['fldShown'] : ['viwShared']))
    );
    const rename = (): ILiveOp => ({ v: 2, op: [{ p: ['name'], oi: 'Renamed' }] });
    expect((await send('fld_tblFixture', rename(), 'fldHidden')).op).toEqual([]);
    expect((await send('viw_tblFixture', rename(), 'viwOther')).op).toEqual([]);
    expect(await send('fld_tblFixture', rename(), 'fldShown')).toEqual(rename());
    expect(await send('viw_tblFixture', rename(), 'viwShared')).toEqual(rename());
  });

  it('keeps the answer for a while, but asks about a field it does not cover', async () => {
    const readable = ['fldShown'];
    const listReadable = vi.fn(async () => [...readable]);
    const send = setup(listReadable);
    await send('rec_tblFixture', editOp('fldShown'));
    await send('rec_tblFixture', editOp('fldShown'));
    expect(listReadable).toHaveBeenCalledTimes(1);

    readable.push('fldNew');
    vi.advanceTimersByTime(2_000);
    expect(await send('rec_tblFixture', editOp('fldNew'))).toEqual(editOp('fldNew'));
    expect(listReadable).toHaveBeenCalledTimes(2);

    // Edits to a hidden column: not in a burst, and not again once it was refused.
    await send('rec_tblFixture', editOp('fldHidden'));
    expect(listReadable).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2_000);
    await send('rec_tblFixture', editOp('fldHidden'));
    expect(listReadable).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(2_000);
    expect((await send('rec_tblFixture', editOp('fldHidden'))).op).toEqual([]);
    expect(listReadable).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(10_000);
    await send('rec_tblFixture', editOp('fldShown'));
    expect(listReadable).toHaveBeenCalledTimes(4);
  });

  it('does not ask for every op when the answers are slow', async () => {
    const listReadable = vi.fn(async () => {
      vi.advanceTimersByTime(5_000);
      return ['fldShown'];
    });
    const send = setup(listReadable);
    for (const fieldId of ['fldHidden1', 'fldHidden2', 'fldHidden3']) {
      expect((await send('rec_tblFixture', editOp(fieldId))).op).toEqual([]);
    }
    expect(listReadable).toHaveBeenCalledTimes(1);
  });

  it('asks again soon after it could not get an answer', async () => {
    const listReadable = vi
      .fn<IListReadableDocIds>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(['fldShown']);
    const send = setup(listReadable);
    expect((await send('rec_tblFixture', editOp('fldShown'))).op).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect((await send('rec_tblFixture', editOp('fldShown'))).op).toHaveLength(1);
  });

  it('asks again as soon as the shared view changes', async () => {
    let readable = ['fldShown', 'fldSoonHidden'];
    const send = setup(
      vi.fn(async (_agent, docType) => (docType === 'fld' ? readable : ['viwShared']))
    );
    expect((await send('rec_tblFixture', editOp('fldSoonHidden'))).op).toHaveLength(1);

    readable = ['fldShown'];
    await send(
      'viw_tblFixture',
      { v: 3, op: [{ p: ['columnMeta', 'fldSoonHidden'], oi: { hidden: true } }] },
      'viwShared'
    );
    expect((await send('rec_tblFixture', editOp('fldSoonHidden'))).op).toEqual([]);
  });

  it('keeps ops in order while the first one waits for the answer', async () => {
    const asked = Promise.withResolvers<string[]>();
    const filter = createViewShareVisitorOpsFilter(
      () => asked.promise,
      async () => 'all'
    );
    const agent = { custom: { shareId: 'shrFixture' } };
    const sent: unknown[] = [];
    const queue = (op: ILiveOp) =>
      filter({ collection: 'rec_tblFixture', id: 'recFixture', agent, op }, () => sent.push(op.v));
    queue(editOp('fldShown', 1));
    queue({ v: 2, op: [{ p: ['lastModifiedTime'], oi: 'now' }] });
    asked.resolve(['fldShown']);
    await vi.waitFor(() => expect(sent).toEqual([1, 2]));
  });
});

describe('the rows a view share leaves out', () => {
  const liveOp = (value: unknown, v: number): ILiveOp => ({
    v,
    src: `source ${v}`,
    op: [{ p: ['fields', 'fldShown'], oi: value, od: 'old' }],
  });
  const showing = (rows: string[] | 'all') => {
    const listRecords = vi.fn<IListReadableRecordIds>(async (_agent, _tableId, ids) =>
      rows === 'all' ? rows : ids.filter((id) => rows.includes(id))
    );
    const send = setup(async () => ['fldShown'], { shareId: 'shrFixture' }, listRecords);
    return { listRecords, send };
  };

  // What a cell held before is left out
  const shownOp = (value: unknown, v: number): ILiveOp => ({
    ...liveOp(value, v),
    op: [{ p: ['fields', 'fldShown'], oi: value, od: null }],
  });

  it('withholds the edits of a row outside the view, as ops a client skips', async () => {
    const { send } = showing(['recShown']);
    expect(await send('rec_tblFixture', liveOp('secret', 4), 'recOutside')).toEqual({
      v: -1,
      src: 'source 4',
      op: [],
    });
    expect(await send('rec_tblFixture', liveOp('shown', 4), 'recShown')).toEqual(
      shownOp('shown', 4)
    );
    const data = { id: 'recOutside', name: 'secret', fields: { fldShown: 'secret' } };
    const created = await send(
      'rec_tblFixture',
      { v: 0, create: { type: 'json0', data } },
      'recOutside'
    );
    expect(created).toEqual({ v: -1, create: { type: 'json0', data: {} } });
  });

  it('follows a row out of the view and back into it', async () => {
    const rows = ['recFixture'];
    const { send } = showing(rows);
    expect(await send('rec_tblFixture', liveOp('open', 4))).toEqual(shownOp('open', 4));
    rows.length = 0;
    expect(await send('rec_tblFixture', liveOp('archived', 5))).toMatchObject({ v: -1, op: [] });
    rows.push('recFixture');
    expect(await send('rec_tblFixture', liveOp('open again', 6))).toEqual(shownOp('open again', 6));
  });

  it('sends a deletion without asking', async () => {
    const { listRecords, send } = showing([]);
    expect(await send('rec_tblFixture', { v: 4, del: true })).toEqual({ v: 4, del: true });
    expect(listRecords).not.toHaveBeenCalled();
  });

  it('asks about the rows of all the waiting edits together', async () => {
    const { listRecords, send } = showing(['rec1', 'rec3']);
    const sent = await Promise.all(
      ['rec1', 'rec2', 'rec3', 'rec4'].map((id) => send('rec_tblFixture', liveOp(id, 4), id))
    );
    expect(sent.map(({ op }) => op?.length)).toEqual([1, 0, 1, 0]);
    expect(listRecords.mock.calls.map(([, , ids]) => ids)).toEqual([
      ['rec1', 'rec2', 'rec3', 'rec4'],
    ]);
    // An answer from before an edit says nothing about the row after it
    await send('rec_tblFixture', liveOp('again', 5), 'rec1');
    expect(listRecords).toHaveBeenCalledTimes(2);
  });

  it('asks once in a while when the view leaves no row out, and after the view changed', async () => {
    const { listRecords, send } = showing('all');
    await send('rec_tblFixture', liveOp('one', 4));
    await send('rec_tblFixture', liveOp('two', 5));
    expect(listRecords).toHaveBeenCalledTimes(1);
    await send('viw_tblFixture', { v: 2, op: [{ p: ['filter'], oi: null }] }, 'viwShared');
    await send('rec_tblFixture', liveOp('three', 6));
    expect(listRecords).toHaveBeenCalledTimes(2);
  });

  it('sends nothing when it cannot tell', async () => {
    const down = async () => Promise.reject(new Error('down'));
    const send = setup(async () => ['fldShown'], { shareId: 'shrFixture' }, down);
    expect((await send('rec_tblFixture', liveOp('secret', 4))).op).toEqual([]);
  });
});
