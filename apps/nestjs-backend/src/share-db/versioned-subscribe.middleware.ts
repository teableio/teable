import type ShareDBClass from 'sharedb';

/** Rejects when the connection may not read one of these documents. */
export type IAssertDocsReadable = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
  collection: string,
  ids: string[]
) => Promise<void>;

interface ISubscribeMessage {
  a?: unknown;
  c?: unknown;
  /** The document and the version it is held at, for a single subscription (`s`). */
  d?: unknown;
  v?: unknown;
  /** The versions by document, for a bulk one (`bs`); a list of ids when none is held. */
  b?: unknown;
}

/** The documents a message subscribes to at a version the client says it holds. */
const heldDocIds = ({ a, d, v, b }: ISubscribeMessage): string[] => {
  if (a === 's') return typeof d === 'string' && v != null ? [d] : [];
  if (a === 'bs') return b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : [];
  return [];
};

/**
 * A subscription to a document held at a version reads only the ops since, none when the client
 * is up to date or says so, and then streams the document's live ops. The right to read the
 * collection is settled on that path, but not every document in it has to be readable: a share of
 * one table may ask for the project's tables and is shown that one. Nothing later tells a
 * subscription from a fetch, so the document is settled here.
 */
export const registerVersionedSubscribeCheck = (
  shareDB: ShareDBClass,
  assertReadable: IAssertDocsReadable
) => {
  shareDB.use('receive', ({ agent, data }, next) => {
    const message = data as ISubscribeMessage;
    const ids = heldDocIds(message);
    if (!ids.length || typeof message.c !== 'string') return next();
    assertReadable(agent, message.c, ids).then(
      () => next(),
      (error) => next(error)
    );
  });
};
