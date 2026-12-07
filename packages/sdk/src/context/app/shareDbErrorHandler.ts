import { ErrorCodeToStatusMap, HttpError, HttpErrorCode } from '@teable/core';
import { SEARCH_REQUIRES_ACCELERATION } from '@teable/openapi';
import type { ILocaleFunction } from './i18n';
import { errorRequestHandler } from './queryClient';
import { isTableProvisionPending } from './tableProvisionError';

type ShareDbReceiveData = {
  error?: unknown;
};

const ignoreErrorCodes = [HttpErrorCode.VIEW_NOT_FOUND];
const ignoreErrorMessages = ['Computed activity aggregate is private'];
const httpErrorCodes = new Set<string>(Object.values(HttpErrorCode));

const isHttpErrorCode = (code: unknown): code is HttpErrorCode =>
  typeof code === 'string' && httpErrorCodes.has(code);

export const toShareDbHttpError = (error: unknown): HttpError => {
  if (error instanceof HttpError) {
    return error;
  }

  if (error && typeof error === 'object') {
    const raw = error as {
      message?: string;
      code?: unknown;
      data?: Record<string, unknown>;
      status?: number;
    };
    if (isTableProvisionPending(raw)) {
      return new HttpError(
        {
          message: raw.message ?? 'Error',
          code: HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE,
          data: { ...raw.data, domainCode: 'table.provision_pending' },
        },
        503
      );
    }
    const code = isHttpErrorCode(raw.code) ? raw.code : HttpErrorCode.INTERNAL_SERVER_ERROR;
    const status = typeof raw.status === 'number' ? raw.status : ErrorCodeToStatusMap[code];
    return new HttpError(
      {
        message: raw.message ?? 'Error',
        code,
        data: raw.data,
      },
      status
    );
  }

  return new HttpError(String(error ?? 'Error'), 500);
};

export const handleShareDbError = (error: unknown, t?: ILocaleFunction) => {
  // The active ShareDB query reports the actionable, attempt-scoped denial.
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === SEARCH_REQUIRES_ACCELERATION
  ) {
    return;
  }

  const httpError = toShareDbHttpError(error);

  if (httpError.code === HttpErrorCode.UNAUTHORIZED_SHARE) {
    window.location.reload();
    return;
  }

  if (
    ignoreErrorCodes.includes(httpError.code) ||
    ignoreErrorMessages.includes(httpError.message)
  ) {
    return;
  }

  errorRequestHandler(httpError, t);
};

export const handleShareDbReceive = (
  request: { data?: ShareDbReceiveData },
  t?: ILocaleFunction
) => {
  const data = request.data;
  if (!data?.error) {
    return;
  }
  handleShareDbError(data.error, t);
};
