import { HttpException, HttpStatus } from '@nestjs/common';
import { HttpError } from '@teable/core';
import ShareDBClass from 'sharedb';

// What was decided against a connection, or without an answer, is not asked about again for this
// long, however much arrives meanwhile.
export const RETRY_MS = 10_000;
// When nobody can tell, say because the database is busy, a connection that was allowed a moment
// ago goes on for at most this long: its page would otherwise show stale values.
export const DOUBT_MS = 5 * 60_000;

/** Whether a read failed because it is not allowed, rather than because something is down. */
export const isRefusal = (error: unknown): boolean => {
  let status: number | undefined;
  if (error instanceof HttpException) status = error.getStatus();
  if (error instanceof HttpError) status = error.status;
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== HttpStatus.REQUEST_TIMEOUT &&
    status !== HttpStatus.TOO_MANY_REQUESTS
  );
};

/**
 * Given to ShareDB for a message a connection may no longer hear, so that it is not sent. ShareDB
 * logs what it does not send, content included, and a connection that stays open would add a line
 * for every edit: this one is expected and is left out.
 */
export const ACCESS_ENDED = new Error('The connection no longer has access');

const { error: logError } = ShareDBClass.logger;
ShareDBClass.logger.setMethods({
  error: (...args) => {
    if (!args.includes(ACCESS_ENDED)) logError(...args);
  },
});
