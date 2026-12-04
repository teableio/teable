import { HttpException, InternalServerErrorException, Logger } from '@nestjs/common';
import { ORPCError } from '@orpc/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureHandledError } from '../../sentry-handled-error';
import { reportV2ServerError } from './v2-orpc-server-error';

vi.mock('../../sentry-handled-error', () => ({ captureHandledError: vi.fn() }));

describe('reportV2ServerError', () => {
  const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  const type = 'v2_orpc.server_error';

  afterEach(() => {
    vi.mocked(captureHandledError).mockClear();
    logged.mockClear();
  });

  it('reports an unmapped error that oRPC turns into a 500', () => {
    const error = new Error('relation "bse.tbl" does not exist');
    reportV2ServerError(error);
    expect(logged).toHaveBeenCalledWith(error.message, error.stack);
    expect(captureHandledError).toHaveBeenCalledWith(error, { type });
  });

  it('reports an HttpException that reached oRPC unconverted, since the client gets a 500', () => {
    const error = new HttpException('missing', 404);
    reportV2ServerError(error);
    expect(captureHandledError).toHaveBeenCalledWith(error, { type });
  });

  it('reports the original error behind a plain 500 wrapper', () => {
    const cause = new InternalServerErrorException('The authorized space is unavailable.');
    reportV2ServerError(new ORPCError('INTERNAL_SERVER_ERROR', { message: 'failed', cause }));
    expect(logged).toHaveBeenCalledWith(cause.message, cause.stack);
    expect(captureHandledError).toHaveBeenCalledWith(cause, { type });
  });

  it('reports a domain 500 as itself, with its cause in the log', () => {
    const cause = new Error('connection terminated');
    const error = new ORPCError('INTERNAL_SERVER_ERROR', {
      message: 'Failed to insert records',
      cause,
      data: { domainCode: 'db.failure', domainTags: ['unexpected'] },
    });
    reportV2ServerError(error);
    expect(logged).toHaveBeenCalledWith(error.message, `${error.stack}\nCaused by: ${cause.stack}`);
    expect(captureHandledError).toHaveBeenCalledWith(error, { type });
  });

  it.each([
    new ORPCError('PAYMENT_REQUIRED', { status: 402 }),
    new ORPCError('CONFLICT'),
    new ORPCError('SERVICE_UNAVAILABLE'),
  ])('leaves mapped non-500 failures alone ($code)', (error) => {
    reportV2ServerError(error);
    expect(logged).not.toHaveBeenCalled();
    expect(captureHandledError).not.toHaveBeenCalled();
  });
});
