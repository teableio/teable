import { Logger } from '@nestjs/common';
import { ORPCError } from '@orpc/server';
import { captureHandledError } from '../../sentry-handled-error';

const logger = new Logger('V2Orpc');

// oRPC encodes anything that is not an ORPCError as a 500.
const statusOf = (error: unknown): number => (error instanceof ORPCError ? error.status : 500);

// A domain failure is reported as itself: it carries the domain code and its creation-site
// stack. A plain wrapper is reported through the error it wraps.
const reportedError = (error: unknown): unknown => {
  if (!(error instanceof ORPCError) || error.cause === undefined) return error;
  const data = error.data as { domainCode?: unknown } | undefined;
  return typeof data?.domainCode === 'string' ? error : error.cause;
};

/**
 * oRPC encodes procedure failures itself, so they never reach Nest's exception filter.
 * Report the ones that become a plain 500.
 */
export const reportV2ServerError = (error: unknown): void => {
  if (statusOf(error) !== 500) return;
  const reported = reportedError(error);
  if (reported instanceof Error) {
    const cause = reported.cause instanceof Error ? `\nCaused by: ${reported.cause.stack}` : '';
    logger.error(reported.message, `${reported.stack}${cause}`);
  } else {
    logger.error(String(reported));
  }
  captureHandledError(reported, { type: 'v2_orpc.server_error' });
};
