import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import {
  BadRequestException,
  Catch,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
  NotFoundException,
  NotImplementedException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { metrics, trace, SpanStatusCode } from '@opentelemetry/api';
import * as Sentry from '@sentry/nestjs';
import { HttpErrorCode } from '@teable/core';
import type { Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';
import type { ILoggerConfig } from '../configs/logger.config';
import {
  CustomHttpException,
  getDefaultCodeByStatus,
  TemplateAppTokenNotAllowedException,
  VcsEndpointHttpException,
} from '../custom.exception';
import {
  getV2Attribution,
  getV2AttributionLogContext,
  getV2AttributionSpanAttributes,
  setV2AttributionHeaders,
  setV2AttributionOnSentryScope,
} from '../features/canary/v2-attribution';
import { ColdStorageUnavailableError } from '../features/cold-archive/cold-errors';
import { resolveBoolean } from '../features/v2/v2-config-parsers';
import { dataQueryErrorResponse, dataQueryHostError } from '../features/v2/v2-data-query-http';
import { classifyDataDbRuntimeError } from '../global/data-db-runtime-error';
import type { IDataDbRuntimeErrorClassification } from '../global/data-db-runtime-error';
import type { IClsStore } from '../types/cls';
import { exceptionParse } from '../utils/exception-parse';

const dataDbRuntimeErrorCounter = metrics
  .getMeter('teable-observability')
  .createCounter('teable.data_db.runtime_errors', {
    description: 'Runtime errors from an external data database bound to a space',
  });
const dataDbOtelAttribute = {
  mode: 'teable.data_db.mode',
  errorCode: 'teable.data_db.error_code',
  connectionId: 'teable.data_db.connection_id',
  urlFingerprint: 'teable.data_db.url_fingerprint',
  host: 'teable.data_db.host',
  database: 'teable.data_db.database',
  internalSchema: 'teable.data_db.internal_schema',
  retryable: 'teable.data_db.retryable',
  userActionable: 'teable.data_db.user_actionable',
} as const;

/**
 * An http-errors error that is the client's fault and whose message is safe to show, such as
 * body-parser's 413 for an oversized body. Express raises it before routing, outside any Nest
 * exception type.
 */
const isExposedClientHttpError = (
  exception: unknown
): exception is Error & { status: number; expose: true } => {
  if (!(exception instanceof Error)) return false;
  const { status, statusCode, expose } = exception as {
    status?: unknown;
    statusCode?: unknown;
    expose?: unknown;
  };
  return (
    expose === true &&
    typeof status === 'number' &&
    status === statusCode &&
    status >= 400 &&
    status < 500
  );
};

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  constructor(
    private readonly configService: ConfigService,
    @Optional() @Inject(ClsService) private readonly cls?: ClsService<IClsStore>
  ) {}

  catch(exception: Error | HttpException, host: ArgumentsHost) {
    const { enableGlobalErrorLogging } = this.configService.getOrThrow<ILoggerConfig>('logger');

    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    // Express parsing runs before controller filters. Nest wraps its SyntaxError in a
    // BadRequestException whose message can contain request data: never observe that error.
    if (
      exception instanceof BadRequestException &&
      request.method === 'POST' &&
      /^\/api\/v2\/queries\/(?:execute|validate)\/?$/i.test(request.path) &&
      (resolveBoolean(this.configService.get('V2_DATA_QUERY_ENABLED'), false) ||
        resolveBoolean(this.configService.get('V2_DATA_QUERY_EXECUTE_ENABLED'), false))
    ) {
      const safeException = new BadRequestException('Invalid data query request');
      const result = dataQueryErrorResponse(dataQueryHostError(safeException));
      this.annotateActiveSpan(safeException, result.status);
      if (response.headersSent) return;
      return response.status(result.status).json(result.body);
    }
    const dataDbContext = this.getDataDbContext();
    const dataDbError = dataDbContext ? classifyDataDbRuntimeError(exception) : null;

    // The response may already be completed upstream (e.g. a guard issued a
    // redirect and returned false, or a streamed reply failed midway). Any
    // further header/body write would itself throw ERR_HTTP_HEADERS_SENT.
    const responseWritable = !response.headersSent;

    if (responseWritable) {
      setV2AttributionHeaders(response, getV2Attribution(this.cls));
    }
    // The span, Sentry and the response all go by the status the client receives.
    const reply = this.reply(exception, dataDbError, dataDbContext);
    this.annotateActiveSpan(exception, reply.status, dataDbError);
    this.recordDataDbMetric(dataDbError);
    this.captureException(exception, reply.status, dataDbError);

    this.logCaughtException(exception, request, enableGlobalErrorLogging);
    if (!responseWritable) {
      return;
    }
    return response.status(reply.status).json(reply.body);
  }

  private reply(
    exception: Error | HttpException,
    dataDbError: IDataDbRuntimeErrorClassification | null,
    dataDbContext: IClsStore['dataDb']
  ): { status: number; body: unknown } {
    if (exception instanceof VcsEndpointHttpException) {
      return { status: exception.getStatus(), body: exception.getResponse() };
    }
    if (exception instanceof TemplateAppTokenNotAllowedException) {
      return { status: exception.getStatus(), body: { message: exception.message } };
    }
    // reaches here only from cold reads that had no local degradation left
    if (exception instanceof ColdStorageUnavailableError) {
      return {
        status: 503,
        body: {
          message: 'Archived data is temporarily unavailable; please retry.',
          status: 503,
          code: HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE,
        },
      };
    }
    if (dataDbError) {
      const httpError = this.dataDbHttpError(dataDbError);
      return {
        status: httpError.status,
        body: {
          ...httpError,
          data: {
            dataDb: {
              code: dataDbError.code,
              retryable: dataDbError.retryable,
              userActionable: dataDbError.userActionable,
              connectionId: dataDbContext?.connectionId,
              urlFingerprint: dataDbContext?.urlFingerprint,
              displayHost: dataDbContext?.displayHost,
              displayDatabase: dataDbContext?.displayDatabase,
              internalSchema: dataDbContext?.internalSchema,
            },
          },
        },
      };
    }
    // exceptionParse answers any error that is not an HttpException with 500, and a
    // CustomHttpException takes its status from an error code, which 415 does not have.
    if (isExposedClientHttpError(exception)) {
      const { status } = exception;
      return {
        status,
        body: { message: exception.message, status, code: getDefaultCodeByStatus(status) },
      };
    }
    const customHttpException = exceptionParse(exception);
    const status = customHttpException.getStatus();
    return {
      status,
      body: {
        message: customHttpException.message,
        status: status,
        code: customHttpException.code,
        data: customHttpException.data,
      },
    };
  }

  private dataDbHttpError(error: IDataDbRuntimeErrorClassification) {
    const missingObject =
      error.code === 'data_db.relation_missing' || error.code === 'data_db.schema_missing';
    return {
      status: missingObject ? HttpStatus.INTERNAL_SERVER_ERROR : HttpStatus.SERVICE_UNAVAILABLE,
      code: missingObject
        ? HttpErrorCode.INTERNAL_SERVER_ERROR
        : HttpErrorCode.DATABASE_CONNECTION_UNAVAILABLE,
      message: missingObject
        ? error.message
        : 'The data database bound to this space is currently unavailable. Please check the external database connection and try again.',
    };
  }

  private captureException(
    exception: Error | HttpException,
    status: number,
    dataDbError?: IDataDbRuntimeErrorClassification | null
  ) {
    if (status < 500) return;

    Sentry.withScope((scope) => {
      this.setSentryContext(scope);
      this.setSentryDataDbContext(scope, dataDbError);
      Sentry.captureException(exception, {
        mechanism: { handled: false, type: 'auto.function.nestjs.exception_captured' },
      });
    });
  }

  private setSentryContext(scope: Sentry.Scope) {
    scope.setUser(null);
    if (!this.cls) return;

    try {
      const userId = this.cls.get('user.id');
      if (userId && userId !== 'aiRobot') {
        const email = this.cls.get('user.email');
        scope.setUser({ id: userId, email });
      }

      const spaceId = this.cls.get('spaceId');
      if (spaceId) {
        scope.setTag('space.id', spaceId);
      }
      setV2AttributionOnSentryScope(scope, getV2Attribution(this.cls));
    } catch {
      // CLS may not be active (e.g., non-HTTP contexts)
    }
  }

  private setSentryDataDbContext(
    scope: Sentry.Scope,
    dataDbError?: IDataDbRuntimeErrorClassification | null
  ) {
    const dataDbContext = this.getDataDbContext();
    if (!dataDbContext || !dataDbError) return;

    scope.setTag('data_db.mode', dataDbContext.mode);
    scope.setTag('data_db.error_code', dataDbError.code);
    scope.setTag('data_db.connection_id', dataDbContext.connectionId);
    scope.setTag('data_db.host', dataDbContext.displayHost ?? 'unknown');
    scope.setTag('data_db.database', dataDbContext.displayDatabase ?? 'unknown');
    scope.setTag('data_db.internal_schema', dataDbContext.internalSchema ?? 'unknown');
    scope.setContext('data_db', {
      ...dataDbContext,
      errorCode: dataDbError.code,
      driverCode: dataDbError.driverCode,
      retryable: dataDbError.retryable,
      userActionable: dataDbError.userActionable,
    });
  }

  private annotateActiveSpan(
    exception: Error | HttpException,
    status: number,
    dataDbError?: IDataDbRuntimeErrorClassification | null
  ) {
    const span = trace.getActiveSpan();
    if (!span) return;

    // NestInstrumentation is disabled (see tracing.ts) and RouteTracingInterceptor never
    // runs for what a guard or pipe rejects, so this filter is the only place left that
    // still sees a thrown exception with the request span active.
    span.recordException(exception);
    // Only 5xx is the server failing. Marking 4xx would multiply the APM error rate and
    // promote every routine 404 into a full-detail trace export.
    if (status >= 500) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: dataDbError?.code ?? exception.message,
      });
    }

    const v2Attributes = getV2AttributionSpanAttributes(getV2Attribution(this.cls));
    if (Object.keys(v2Attributes).length) {
      span.setAttributes(v2Attributes);
    }

    const dataDbContext = this.getDataDbContext();
    if (!dataDbContext || !dataDbError) return;

    span.setAttributes({
      [dataDbOtelAttribute.mode]: dataDbContext.mode,
      [dataDbOtelAttribute.errorCode]: dataDbError.code,
      [dataDbOtelAttribute.connectionId]: dataDbContext.connectionId,
      [dataDbOtelAttribute.urlFingerprint]: dataDbContext.urlFingerprint ?? '',
      [dataDbOtelAttribute.host]: dataDbContext.displayHost ?? '',
      [dataDbOtelAttribute.database]: dataDbContext.displayDatabase ?? '',
      [dataDbOtelAttribute.internalSchema]: dataDbContext.internalSchema ?? '',
      [dataDbOtelAttribute.retryable]: dataDbError.retryable,
      [dataDbOtelAttribute.userActionable]: dataDbError.userActionable,
    });
  }

  private recordDataDbMetric(dataDbError?: IDataDbRuntimeErrorClassification | null) {
    if (!dataDbError) return;

    dataDbRuntimeErrorCounter.add(1, {
      [dataDbOtelAttribute.errorCode]: dataDbError.code,
      [dataDbOtelAttribute.retryable]: dataDbError.retryable,
      [dataDbOtelAttribute.userActionable]: dataDbError.userActionable,
    });
  }

  private getDataDbContext() {
    try {
      return this.cls?.get('dataDb');
    } catch {
      return undefined;
    }
  }

  private logCaughtException(
    exception: Error | HttpException,
    request: Request,
    enableGlobalErrorLogging: boolean
  ) {
    if (this.isExpectedDataPrWorkingCopyUnavailable(exception) && !enableGlobalErrorLogging) {
      this.logger.warn({
        url: request?.url,
        message: exception.message,
        code: 'data_pr_working_copy_unavailable',
      });
      return;
    }
    if (enableGlobalErrorLogging || !this.isClientRejection(exception)) {
      this.logError(exception, request);
    }
  }

  private isExpectedDataPrWorkingCopyUnavailable(exception: unknown): boolean {
    return (
      exception instanceof HttpException &&
      exception.getStatus() === HttpStatus.CONFLICT &&
      (exception as { code?: unknown }).code === 'data_pr_working_copy_unavailable'
    );
  }

  /** A request the server refused on purpose: the client's to fix, not a fault to error-log. */
  private isClientRejection(exception: Error | HttpException) {
    return (
      exception instanceof BadRequestException ||
      // a localized 400 or 404 is the same client rejection, just with translatable copy
      (exception instanceof CustomHttpException && [400, 404].includes(exception.getStatus())) ||
      exception instanceof UnauthorizedException ||
      exception instanceof ForbiddenException ||
      exception instanceof NotFoundException ||
      exception instanceof NotImplementedException ||
      // a rate limit refusing a client over its quota is the limiter working; the
      // limiter logs who it refused, and at one request a second this line alone
      // multiplied the error log
      (exception instanceof HttpException && exception.getStatus() === HttpStatus.TOO_MANY_REQUESTS)
    );
  }

  protected logError(exception: Error, request: Request) {
    const dataDbContext = this.getDataDbContext();
    const dataDbError = dataDbContext ? classifyDataDbRuntimeError(exception) : null;
    const v2 = getV2AttributionLogContext(getV2Attribution(this.cls));
    this.logger.error(
      {
        url: request?.url,
        message: exception.message,
        v2,
        dataDb: dataDbError
          ? {
              code: dataDbError.code,
              connectionId: dataDbContext?.connectionId,
              urlFingerprint: dataDbContext?.urlFingerprint,
              displayHost: dataDbContext?.displayHost,
              displayDatabase: dataDbContext?.displayDatabase,
              internalSchema: dataDbContext?.internalSchema,
            }
          : undefined,
      },
      exception.stack
    );
  }
}
