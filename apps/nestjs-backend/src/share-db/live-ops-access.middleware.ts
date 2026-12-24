import { HttpErrorCode, IdPrefix } from '@teable/core';
import type ShareDBClass from 'sharedb';
import { ACCESS_ENDED, DOUBT_MS, RETRY_MS } from './access-ended';
import { INTERNAL_SHAREDB_CONNECTION } from './auth.middleware';
import type { IAssertDocsReadable } from './versioned-subscribe.middleware';
import { isLinkPickerOp } from './view-share-visitor-ops.middleware';

type IOpMiddlewareContext = {
  collection: string;
  id: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any;
  op: { del?: boolean };
};

const REFUSALS: ReadonlySet<unknown> = new Set([
  HttpErrorCode.RESTRICTED_RESOURCE,
  HttpErrorCode.UNAUTHORIZED,
]);

class LiveOpsAccess {
  /** By document, or by table for records, when the connection had access, until it is refused. */
  private readonly allowedAt = new Map<string, number>();
  /** What was decided without an answer, or against the connection, and until when it holds. */
  private readonly settled = new Map<string, { until: number; send: boolean }>();

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly agent: any,
    private readonly assertReadable: IAssertDocsReadable
  ) {}

  async mayHear(collection: string, id: string): Promise<boolean> {
    // The records of a table are readable or not as a whole
    const key = collection.startsWith(`${IdPrefix.Record}_`) ? collection : `${collection}/${id}`;
    const settled = this.settled.get(key);
    if (settled && Date.now() < settled.until) return settled.send;
    try {
      await this.assertReadable(this.agent, collection, [id]);
      this.allowedAt.set(key, Date.now());
      this.settled.delete(key);
      return true;
    } catch (error) {
      const refused = REFUSALS.has((error as { code?: unknown } | undefined)?.code);
      if (refused) this.allowedAt.delete(key);
      const send = !refused && Date.now() - (this.allowedAt.get(key) ?? 0) < DOUBT_MS;
      this.settled.set(key, { until: Date.now() + RETRY_MS, send });
      return send;
    }
  }
}

const LIVE_OPS_ACCESS = Symbol('live ops access');

/**
 * The right to read a document is settled when a connection subscribes to it, after which ShareDB
 * streams every edit for as long as the connection is open. So it is settled again here while
 * edits arrive, with the answer the connection's own reads would get: a collaborator who was
 * removed, a session that ended and a share that was turned off stop hearing within the time that
 * answer is kept.
 *
 * A deletion carries nothing but the document's id and is always sent, because a document that is
 * gone is no longer among the readable ones. The record picker of a link field is left to the
 * filter that cuts its ops down, which ends them as well.
 */
export const createLiveOpsAccessCheck =
  (assertReadable: IAssertDocsReadable) =>
  (context: IOpMiddlewareContext, next: (err?: unknown) => void) => {
    const { agent, collection, id, op } = context;
    const custom = agent?.custom;
    if (!custom || custom[INTERNAL_SHAREDB_CONNECTION] === true) return next();
    if (op?.del || isLinkPickerOp(agent, collection)) return next();
    const access: LiveOpsAccess = (custom[LIVE_OPS_ACCESS] ??= new LiveOpsAccess(
      agent,
      assertReadable
    ));
    access.mayHear(collection, id).then((may) => next(may ? undefined : ACCESS_ENDED), next);
  };

export const registerLiveOpsAccessCheck = (
  shareDB: ShareDBClass,
  assertReadable: IAssertDocsReadable
) => {
  shareDB.use('op', createLiveOpsAccessCheck(assertReadable) as never);
};
