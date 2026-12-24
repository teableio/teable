import { getActionTriggerChannel } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import { createShareVisitorTaskErrorFilter } from './share-visitor-task-error.middleware';

const cell = { recordId: 'recFixture', fieldId: 'fldFixture' };
const failure = () => ({
  a: 'p',
  ch: getActionTriggerChannel('tblFixture'),
  id: 'tblFixture',
  p: [
    { actionKey: 'taskFailed', payload: { ...cell, errorMsg: 'from the provider' } },
    { actionKey: 'setRecord', payload: { fieldIds: ['fldFixture'] } },
  ],
});

const hear = async (custom: object, canEdit = vi.fn(async () => false), message = failure()) => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const agent = { custom, send: resolve };
  createShareVisitorTaskErrorFilter(canEdit)({ agent, presence: message }, () => resolve(message));
  return { heard: await promise, message, canEdit };
};

describe('createShareVisitorTaskErrorFilter', () => {
  const withoutText = {
    ...failure(),
    p: [{ actionKey: 'taskFailed', payload: cell }, failure().p[1]],
  };

  it('tells the visitor of a view share that a task failed, and not why', async () => {
    const { heard, message, canEdit } = await hear({ shareId: 'shrFixture', cookie: 'session' });
    expect(heard).toEqual(withoutText);
    // The other subscribers are sent this same object
    expect(message).toEqual(failure());
    expect(canEdit).not.toHaveBeenCalled();
  });

  it('goes by the right to edit for the visitor of a project share', async () => {
    const custom = { baseShareId: 'shrProject' };
    expect((await hear(custom)).heard).toEqual(withoutText);
    const editing = await hear(
      custom,
      vi.fn(async () => true)
    );
    expect(editing.heard).toBe(editing.message);
    expect(editing.canEdit).toHaveBeenCalledWith(expect.anything(), 'tblFixture');
  });

  it('leaves the text out when it cannot tell', async () => {
    const down = vi.fn(async () => Promise.reject(new Error('down')));
    expect((await hear({ baseShareId: 'shrProject' }, down)).heard).toEqual(withoutText);
  });

  it('leaves members and other messages alone', async () => {
    const member = await hear({ cookie: 'session' });
    expect(member.heard).toBe(member.message);
    const others = [
      { ...failure(), ch: '__col_user_tblFixture' },
      { ...failure(), p: [failure().p[1]] },
      { ...failure(), p: null as never },
    ];
    for (const other of others) {
      const { heard, canEdit } = await hear({ shareId: 'shrFixture' }, undefined, other);
      expect(heard).toBe(other);
      expect(canEdit).not.toHaveBeenCalled();
    }
  });
});
