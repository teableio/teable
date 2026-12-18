import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { ExecuteDataQueryResponseDto, IEndpointResult } from '@teable/v2-contract-http';
import {
  executeDataQueryResponseDtoSchema,
  mapDomainErrorToHttpError,
  mapDomainErrorToHttpStatus,
} from '@teable/v2-contract-http';
import { domainError, isDomainError, toError, type DomainError } from '@teable/v2-core';
import type { Response } from 'express';
import { captureHandledError } from '../../sentry-handled-error';

/** Only static public labels cross the Nest authentication/resource-check boundary. */
export const dataQueryHostError = (error: unknown): DomainError => {
  const status = error instanceof HttpException ? error.getStatus() : 500;
  switch (status) {
    case 400:
      return domainError.validation({
        code: 'data_query.invalid_request',
        message: 'Invalid data query request',
        cause: error,
      });
    case 401:
      return domainError.unauthorized({
        code: 'data_query.unauthorized',
        message: 'Authentication required',
        cause: error,
      });
    case 403:
      return domainError.forbidden({
        code: 'data_query.forbidden',
        message: 'Data query access denied',
        cause: error,
      });
    case 404:
      return domainError.notFound({
        code: 'data_query.not_found',
        message: 'Data query resource not found',
        cause: error,
      });
    default:
      return domainError.infrastructure({
        code: 'data_query.execution_failed',
        message: 'Unable to execute data query',
        cause: error,
      });
  }
};

export const dataQueryErrorResponse = (
  error: DomainError
): IEndpointResult<ExecuteDataQueryResponseDto> => ({
  status: mapDomainErrorToHttpStatus(error),
  body: executeDataQueryResponseDtoSchema.parse({
    ok: false,
    error: mapDomainErrorToHttpError(error),
  }),
});

/** A query response and, when it failed, the error behind it. */
export interface IDataQueryRun<T> {
  response: IEndpointResult<T>;
  failure?: unknown;
}

const sqlStatePattern = /^[0-9A-Z]{5}$/;

/**
 * A stack's header holds the whole message, which can span lines and look like frames. Take the
 * frames after it, and none when the header does not end with the current message.
 */
const framesOf = (failure: unknown): string[] => {
  if (!isDomainError(failure) && !(failure instanceof Error)) return [];
  const { stack, message } = failure;
  if (typeof stack !== 'string' || typeof message !== 'string') return [];
  const lines = stack.split('\n');
  const headerLines = message.split('\n').length;
  if (!lines.slice(0, headerLines).join('\n').endsWith(message)) return [];
  return lines.slice(headerLines).filter((line) => /^\s+at /.test(line));
};

/**
 * A failure's message, details and cause can carry driver text, values or table ids, and Sentry
 * groups domain errors by message. Keep its domain code and tags or error type, the public
 * message, its frames and a valid SQLSTATE.
 */
const diagnosticOf = (failure: unknown, message: string): Error => {
  let diagnostic: Error;
  if (isDomainError(failure)) {
    const sqlState = failure.details?.sqlState;
    diagnostic = toError({
      code: failure.code,
      message,
      tags: failure.tags,
      ...(typeof sqlState === 'string' && sqlStatePattern.test(sqlState)
        ? { details: { sqlState } }
        : {}),
    });
  } else {
    diagnostic = new Error(message);
    if (failure instanceof Error) diagnostic.name = failure.name;
  }
  const frames = framesOf(failure);
  if (frames.length > 0)
    diagnostic.stack = [`${diagnostic.name}: ${message}`, ...frames].join('\n');
  return diagnostic;
};

/**
 * The query routes answer their own errors, so their 500s never reach the global exception
 * filter. Only a route reports: other callers handle a failed response themselves.
 */
export const reportDataQueryServerError = (
  response: IEndpointResult<{ ok: true } | { ok: false; error: { code: string; message: string } }>,
  failure?: unknown
): void => {
  if (response.status !== 500 || response.body.ok) return;
  const { code, message } = response.body.error;
  captureHandledError(diagnosticOf(failure ?? domainError.unexpected({ code, message }), message), {
    type: 'v2_data_query.server_error',
  });
};

/** Global authentication guards must return the same envelope as the query use case. */
@Catch()
export class V2DataQueryExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const result = dataQueryErrorResponse(dataQueryHostError(error));
    reportDataQueryServerError(result, error);
    if (response.headersSent) return;
    response.status(result.status).json(result.body);
  }
}
