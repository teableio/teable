import type ShareDBClass from 'sharedb';
import { omitSharedUserEmails } from '../features/share/omit-shared-user-emails';
import type { ILiveOp } from './view-share-visitor-ops.middleware';

export const registerShareUserEmailFilter = (shareDB: ShareDBClass) => {
  // This runs on fetches, initial query results and snapshots added to a live query.
  shareDB.use('readSnapshots', ({ agent, snapshots }, next) => {
    if (agent?.custom?.shareId || agent?.custom?.baseShareId) {
      for (const snapshot of snapshots) {
        snapshot.data = omitSharedUserEmails(snapshot.data);
      }
    }
    next();
  });

  // ShareDB gives each live recipient a shallow copy of the envelope. Replace only its
  // payloads so old/new cell values (including removals) are scrubbed without altering what
  // regular subscribers or query polling see. The same hook also handles catch-up ops.
  shareDB.use('op', ({ agent, op: payload }, next) => {
    const op = payload as ILiveOp;
    if (op && (agent?.custom?.shareId || agent?.custom?.baseShareId)) {
      if (op.create) op.create = omitSharedUserEmails(op.create);
      if (op.op) op.op = omitSharedUserEmails(op.op);
    }
    next();
  });
};
