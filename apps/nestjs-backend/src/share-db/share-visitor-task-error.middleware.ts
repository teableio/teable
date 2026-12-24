import { getActionTriggerChannel } from '@teable/core';
import type ShareDBClass from 'sharedb';
import type { IHasTablePermission } from './table-permission-check';

type IAction = { actionKey?: string; payload?: Record<string, unknown> };

type ISendPresenceContext = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any;
  presence: { ch?: string; p?: unknown; [key: string]: unknown };
};

const TABLE_CHANNEL = getActionTriggerChannel('');

const hasTaskError = (action: IAction | null): action is IAction =>
  action?.actionKey === 'taskFailed' && action.payload?.errorMsg !== undefined;

const withoutTaskError = (action: IAction | null) => {
  if (!hasTaskError(action)) return action;
  const { errorMsg: _errorMsg, ...payload } = action.payload!;
  return { ...action, payload };
};

/**
 * Why an AI task of a cell failed is the model provider's own text, meant for whoever can run the
 * task. Everyone who has the table open hears the signal, so to the visitors of a share who cannot
 * edit it goes without the text: they still learn that the task is over.
 */
export const createShareVisitorTaskErrorFilter =
  (canEditRecords: IHasTablePermission) =>
  ({ agent, presence: message }: ISendPresenceContext, next: (err?: unknown) => void) => {
    const { shareId, baseShareId, templateHeader } = agent?.custom ?? {};
    if (!shareId && !baseShareId && !templateHeader) return next();
    const { ch, p: actions } = message;
    if (!ch?.startsWith(TABLE_CHANNEL) || !Array.isArray(actions) || !actions.some(hasTaskError)) {
      return next();
    }
    // The visitor of a view share only reads, whatever else the browser is signed in to
    const allowed =
      shareId && !baseShareId
        ? Promise.resolve(false)
        : canEditRecords(agent, ch.slice(TABLE_CHANNEL.length)).catch(() => false);
    allowed.then((canEdit) => {
      if (canEdit) return next();
      // ShareDB hands the same message to every subscriber and sends that one if this goes on, so
      // the visitor is sent a copy instead and the chain ends here. Nothing waits for its end.
      agent.send({ ...message, p: actions.map(withoutTaskError) });
    });
  };

export const registerShareVisitorTaskErrorFilter = (
  shareDB: ShareDBClass,
  canEditRecords: IHasTablePermission
) => {
  shareDB.use('sendPresence', createShareVisitorTaskErrorFilter(canEditRecords) as never);
};
