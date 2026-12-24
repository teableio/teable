import { HttpErrorCode } from '@teable/core';
import ShareDBClass from 'sharedb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomHttpException } from '../custom.exception';
import { ACCESS_ENDED } from './access-ended';
import { INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import { createLiveOpsAccessCheck } from './live-ops-access.middleware';

const REFUSED = new CustomHttpException('no', HttpErrorCode.RESTRICTED_RESOURCE);
const DOWN = new CustomHttpException('down', HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE);

const setup = (custom: object = { cookie: 'session' }) => {
  const assertReadable = vi.fn<
    (agent: unknown, collection: string, ids: string[]) => Promise<void>
  >(() => Promise.resolve());
  const check = createLiveOpsAccessCheck(assertReadable);
  const agent = { custom };
  /** Whether the op is sent on. */
  const hear = (collection: string, id: string, op: object = { op: [] }) =>
    new Promise<boolean>((resolve, reject) =>
      check({ collection, id, agent, op }, (error) => {
        if (error && error !== ACCESS_ENDED) return reject(error);
        resolve(!error);
      })
    );
  return { assertReadable, hear };
};

describe('createLiveOpsAccessCheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks about the document of each edit', async () => {
    const { assertReadable, hear } = setup();
    expect(await hear('fld_tblOne', 'fldOne')).toBe(true);
    expect(assertReadable).toHaveBeenCalledWith({ custom: expect.anything() }, 'fld_tblOne', [
      'fldOne',
    ]);
  });

  it('stops a connection that lost its access, and asks again only after a while', async () => {
    const { assertReadable, hear } = setup();
    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
    assertReadable.mockReset().mockRejectedValue(REFUSED);

    // Every record of the table is settled by one answer
    expect(await hear('rec_tblOne', 'recOne')).toBe(false);
    expect(await hear('rec_tblOne', 'recTwo')).toBe(false);
    expect(assertReadable).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    assertReadable.mockResolvedValue();
    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
  });

  it('settles fields, views and tables one by one', async () => {
    const { assertReadable, hear } = setup();
    assertReadable.mockImplementation((_agent, _collection, [id]) =>
      id === 'fldShown' ? Promise.resolve() : Promise.reject(REFUSED)
    );
    expect(await hear('fld_tblOne', 'fldHidden')).toBe(false);
    expect(await hear('fld_tblOne', 'fldShown')).toBe(true);
  });

  it('gives a connection that was allowed the benefit of the doubt, for a few minutes', async () => {
    const { assertReadable, hear } = setup();
    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
    assertReadable.mockReset().mockRejectedValue(DOWN);

    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
    expect(assertReadable).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5 * 60_000);
    expect(await hear('rec_tblOne', 'recOne')).toBe(false);
  });

  it('gives no benefit of the doubt to a connection that was refused since', async () => {
    const { assertReadable, hear } = setup();
    expect(await hear('rec_tblOne', 'recOne')).toBe(true);
    assertReadable.mockReset().mockRejectedValue(REFUSED);
    vi.advanceTimersByTime(60_000);
    expect(await hear('rec_tblOne', 'recOne')).toBe(false);

    assertReadable.mockReset().mockRejectedValue(DOWN);
    vi.advanceTimersByTime(10_000);
    expect(await hear('rec_tblOne', 'recOne')).toBe(false);
    expect(assertReadable).toHaveBeenCalledTimes(1);
  });

  it('gives a field no benefit of the doubt because of another one', async () => {
    const { assertReadable, hear } = setup();
    assertReadable.mockImplementation((_agent, _collection, [id]) =>
      id === 'fldShown' ? Promise.resolve() : Promise.reject(REFUSED)
    );
    expect(await hear('fld_tblOne', 'fldHidden')).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(await hear('fld_tblOne', 'fldShown')).toBe(true);

    assertReadable.mockReset().mockRejectedValue(DOWN);
    expect(await hear('fld_tblOne', 'fldHidden')).toBe(false);
    expect(await hear('fld_tblOne', 'fldShown')).toBe(true);
  });

  it('sends nothing when nobody can tell and it was never allowed', async () => {
    const { assertReadable, hear } = setup();
    assertReadable.mockRejectedValue(DOWN);
    expect(await hear('rec_tblOne', 'recOne')).toBe(false);
  });

  it('sends deletions without asking', async () => {
    const { assertReadable, hear } = setup();
    expect(await hear('fld_tblOne', 'fldOne', { del: true })).toBe(true);
    expect(assertReadable).not.toHaveBeenCalled();
  });

  it.each([
    ['the server itself', { [INTERNAL_SHAREDB_CONNECTION]: true }, 'rec_tblOne'],
    ['the record picker of a link field', { shareId: 'fldLink', cookie: 'session' }, 'rec_tblOne'],
  ])('leaves alone %s', async (_label, custom, collection) => {
    const { assertReadable, hear } = setup(custom);
    expect(await hear(collection, 'recOne')).toBe(true);
    expect(assertReadable).not.toHaveBeenCalled();
  });

  it.each([
    ['a project share', { shareId: 'shr', baseShareId: 'shrBase' }, 'rec_tblOne'],
    ['the visitor of a view share', { shareId: 'shr' }, 'rec_tblOne'],
    ['a view share visitor hearing about tables', { shareId: 'shr' }, 'tbl_bseOne'],
    [
      'a record picker inside a project share',
      { shareId: 'fldLink', baseShareId: 'shrBase' },
      'rec_tblOne',
    ],
  ])('asks about %s', async (_label, custom, collection) => {
    const { assertReadable, hear } = setup(custom);
    assertReadable.mockRejectedValue(REFUSED);
    expect(await hear(collection, 'one')).toBe(false);
  });
});

describe('ACCESS_ENDED', () => {
  it('is left out of the log, which other errors still reach', async () => {
    const { logger } = ShareDBClass;
    const written = vi.fn();
    vi.resetModules();
    logger.setMethods({ error: written });
    const { ACCESS_ENDED: ended } = await import('./access-ended');

    logger.error('Error sanitizing op', { op: 'content' }, ended);
    expect(written).not.toHaveBeenCalled();
    logger.error('Error sanitizing op', new Error('other'));
    expect(written).toHaveBeenCalledTimes(1);
  });
});
