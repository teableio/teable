import * as Schema from 'effect/Schema';
import {
  DomainDiagnosticSchema,
  ParsedTeablePayloadSchema,
  digestTeableError,
  domainErrorHttpStatus,
  isNormalizedDomainError,
  normalizeCoreDomainError,
  parseTeableHttpErrorPayload,
  type DigestErrorContext,
  type DomainDiagnostic,
  type ParsedTeablePayload,
} from '../shared/errors';
import {
  CommandIdSchema,
  DomainErrorCategorySchema,
  DomainErrorTagSchema,
  FieldIdSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  NormalizedDomainErrorSchema,
  RecordIdSchema,
  RoleNameSchema,
  isPlainRecord,
  readStr,
  toOptionalCommandId,
  toOptionalRecordId,
  type DomainErrorCategory,
  type DomainErrorTag,
  type NormalizedDomainError,
} from '../shared/primitives';

export {
  DomainDiagnosticSchema,
  DomainErrorCategorySchema,
  DomainErrorTagSchema,
  NormalizedDomainErrorSchema,
  ParsedTeablePayloadSchema,
  digestTeableError,
  domainErrorHttpStatus,
  isNormalizedDomainError,
  normalizeCoreDomainError as normalizeDomainError,
  parseTeableHttpErrorPayload,
  toOptionalCommandId as readOptionalCommandId,
  toOptionalRecordId as readOptionalRecordId,
  type DigestErrorContext,
  type DomainDiagnostic,
  type DomainErrorCategory,
  type DomainErrorTag,
  type NormalizedDomainError,
  type ParsedTeablePayload,
};

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>('UnauthorizedError')(
  'Unauthorized',
  {
    message: Schema.String,
    stage: Schema.optional(Schema.String),
  }
) {
  static readonly httpStatus = 401;
}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>('ForbiddenError')(
  'Forbidden',
  {
    message: Schema.String,
    role: Schema.optional(RoleNameSchema),
    stage: Schema.optional(Schema.String),
  }
) {
  static readonly httpStatus = 403;
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>('NotFoundError')('NotFound', {
  message: Schema.String,
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
}) {
  static readonly httpStatus = 404;
}

export class ValidationError extends Schema.TaggedError<ValidationError>('ValidationError')(
  'ValidationError',
  {
    message: Schema.String,
    field: Schema.optional(Schema.String),
    fieldId: Schema.optional(FieldIdSchema),
    details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }
) {
  static readonly httpStatus = 400;
}

export class InvalidTransitionError extends Schema.TaggedError<InvalidTransitionError>(
  'InvalidTransitionError'
)('InvalidTransition', {
  message: Schema.String,
  command: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
  field: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  allowedFrom: Schema.optional(Schema.Array(Schema.String)),
  to: Schema.optional(Schema.String),
}) {
  static readonly httpStatus = 409;
}

export class InvariantViolationError extends Schema.TaggedError<InvariantViolationError>(
  'InvariantViolationError'
)('InvariantViolation', {
  message: Schema.String,
  invariant: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
  fields: Schema.optional(Schema.Array(Schema.String)),
}) {
  static readonly httpStatus = 409;
}

export class GuardRejectedError extends Schema.TaggedError<GuardRejectedError>(
  'GuardRejectedError'
)('GuardRejected', {
  message: Schema.String,
  command: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
}) {
  static readonly httpStatus = 409;
}

export class ConflictError extends Schema.TaggedError<ConflictError>('ConflictError')('Conflict', {
  message: Schema.String,
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
}) {
  static readonly httpStatus = 409;
}

export class UniqueViolationError extends Schema.TaggedError<UniqueViolationError>(
  'UniqueViolationError'
)('UniqueViolation', {
  message: Schema.String,
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  entity: Schema.optional(Schema.String),
}) {
  static readonly httpStatus = 409;
}

export class NotNullViolationError extends Schema.TaggedError<NotNullViolationError>(
  'NotNullViolationError'
)('NotNullViolation', {
  message: Schema.String,
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  fieldType: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
}) {
  static readonly httpStatus = 400;
}

export class QuotaExceededError extends Schema.TaggedError<QuotaExceededError>(
  'QuotaExceededError'
)('QuotaExceeded', {
  message: Schema.String,
  feature: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Finite),
  current: Schema.optional(Schema.Finite),
}) {
  static readonly httpStatus = 402;
}

export class RateLimitedError extends Schema.TaggedError<RateLimitedError>('RateLimitedError')(
  'RateLimited',
  {
    message: Schema.String,
    retryAfterMs: Schema.optional(NonNegativeIntSchema),
  }
) {
  static readonly httpStatus = 429;
}

export class TimeoutError extends Schema.TaggedError<TimeoutError>('TimeoutError')('Timeout', {
  message: Schema.String,
  durationMs: Schema.optional(NonNegativeAmountSchema),
}) {
  static readonly httpStatus = 504;
}

export class ServiceUnavailableError extends Schema.TaggedError<ServiceUnavailableError>(
  'ServiceUnavailableError'
)('ServiceUnavailable', {
  message: Schema.String,
  service: Schema.optional(Schema.String),
}) {
  static readonly httpStatus = 503;
}

export class DomainCompileError extends Schema.TaggedError<DomainCompileError>(
  'DomainCompileError'
)('DomainCompileError', {
  diagnostics: Schema.Array(DomainDiagnosticSchema),
  message: Schema.String,
}) {
  static readonly httpStatus = 500;

  constructor(
    diagnosticsOrProps:
      | ReadonlyArray<DomainDiagnostic>
      | { readonly diagnostics: ReadonlyArray<DomainDiagnostic>; readonly message?: string }
  ) {
    const diagnostics =
      'diagnostics' in diagnosticsOrProps ? diagnosticsOrProps.diagnostics : diagnosticsOrProps;
    const message =
      'diagnostics' in diagnosticsOrProps && diagnosticsOrProps.message !== undefined
        ? diagnosticsOrProps.message
        : diagnostics.map((d) => `[${d.code}] ${d.path}: ${d.message}`).join('\n');
    super({ diagnostics: [...diagnostics], message });
  }
}

export class DomainServiceError extends Schema.TaggedError<DomainServiceError>(
  'DomainServiceError'
)('DomainServiceError', {
  service: Schema.String,
  message: Schema.String,
}) {
  static readonly httpStatus = 502;

  constructor(
    props: { readonly service: string; readonly message: string },
    options?: { readonly cause?: unknown }
  );
  constructor(service: string, message: string, options?: { readonly cause?: unknown });
  constructor(
    serviceOrProps: string | { readonly service: string; readonly message: string },
    messageOrOpts?: string | { readonly cause?: unknown },
    maybeOpts?: { readonly cause?: unknown }
  ) {
    const isPositional = typeof serviceOrProps === 'string';
    const service = isPositional ? serviceOrProps : serviceOrProps.service;
    const message = isPositional
      ? `[${serviceOrProps}] ${typeof messageOrOpts === 'string' ? messageOrOpts : ''}`
      : serviceOrProps.message;
    const opts = isPositional
      ? maybeOpts
      : typeof messageOrOpts === 'object'
        ? messageOrOpts
        : undefined;
    super({ service, message });
    if (opts?.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: opts.cause,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
}

export class DomainCommandError extends Schema.TaggedError<DomainCommandError>(
  'DomainCommandError'
)('DomainCommandError', {
  message: Schema.String,
  command: Schema.optional(Schema.String),
  commandId: Schema.optional(CommandIdSchema),
  code: Schema.optional(Schema.String),
}) {
  static readonly httpStatus = 400;
}

export class DomainQueryError extends Schema.TaggedError<DomainQueryError>('DomainQueryError')(
  'DomainQueryError',
  {
    message: Schema.String,
    query: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
  }
) {
  static readonly httpStatus = 400;
}

export class HttpStatusError extends Schema.TaggedError<HttpStatusError>('HttpStatusError')(
  'HttpStatusError',
  {
    status: Schema.Int,
    message: Schema.String,
    code: Schema.optional(Schema.String),
    parsedBody: Schema.optional(Schema.Unknown),
    rawBody: Schema.optional(Schema.String),
  }
) {
  static readonly httpStatus = 500;

  constructor(props: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly parsedBody?: unknown;
    readonly rawBody?: string;
  });
  constructor(status: number, messageOrBody: string, parsedBody?: unknown);
  constructor(
    statusOrProps:
      | number
      | {
          readonly status: number;
          readonly message: string;
          readonly code?: string;
          readonly parsedBody?: unknown;
          readonly rawBody?: string;
        },
    messageOrBody?: string,
    parsedBody?: unknown
  ) {
    if (typeof statusOrProps === 'number') {
      const rawBody = messageOrBody ?? '';
      super({
        status: statusOrProps,
        message: rawBody || `HTTP ${statusOrProps}`,
        rawBody,
        ...(parsedBody !== undefined ? { parsedBody } : {}),
      });
    } else {
      super(statusOrProps);
    }
  }

  get httpStatus(): number {
    return this.status;
  }
}

export type DomainRepoError =
  | NotFoundError
  | UniqueViolationError
  | NotNullViolationError
  | ValidationError
  | ConflictError
  | UnauthorizedError
  | ForbiddenError
  | DomainServiceError;

export type DomainCoreError =
  | UnauthorizedError
  | ForbiddenError
  | NotFoundError
  | ValidationError
  | InvalidTransitionError
  | InvariantViolationError
  | GuardRejectedError
  | ConflictError
  | UniqueViolationError
  | NotNullViolationError
  | QuotaExceededError
  | RateLimitedError
  | TimeoutError
  | ServiceUnavailableError
  | DomainCompileError
  | DomainServiceError
  | DomainCommandError
  | DomainQueryError
  | HttpStatusError
  | TeableDomainError;

export function isTeableDomainError(value: unknown): value is TeableDomainError {
  return value instanceof TeableDomainError;
}

export class TeableDomainError extends Schema.Error<TeableDomainError>('TeableDomainError')({
  _tag: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  category: DomainErrorCategorySchema,
  message: Schema.String,
  httpStatus: Schema.Int,
  retryable: Schema.Boolean,
  stage: Schema.optional(Schema.String),
  sourceCode: Schema.optional(Schema.String),
  feature: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Finite),
  current: Schema.optional(Schema.Finite),
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  fieldType: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
  suggestion: Schema.optional(Schema.Array(Schema.String)),
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  normalized: NormalizedDomainErrorSchema,
  teableEndpoint: Schema.optional(Schema.String),
  teableEndpointSource: Schema.optional(Schema.String),
}) {
  readonly status: number;

  constructor(
    normalized: NormalizedDomainError,
    options?: {
      readonly cause?: unknown;
      readonly teableEndpoint?: string;
      readonly teableEndpointSource?: string;
    }
  ) {
    super({
      ...normalized,
      normalized,
      ...(options?.teableEndpoint !== undefined ? { teableEndpoint: options.teableEndpoint } : {}),
      ...(options?.teableEndpointSource !== undefined
        ? { teableEndpointSource: options.teableEndpointSource }
        : {}),
    });
    this.status = normalized.httpStatus;
    if (options?.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }

  toJSON(): NormalizedDomainError {
    return this.normalized;
  }
}

export function toTeableDomainError(err: unknown, context?: DigestErrorContext): TeableDomainError {
  const normalized = digestTeableError(err, context);
  const stamp = isPlainRecord(err) ? err : {};
  const teableEndpoint = readStr(stamp.teableEndpoint);
  const teableEndpointSource = readStr(stamp.teableEndpointSource);
  return new TeableDomainError(normalized, {
    ...(err !== undefined ? { cause: err } : {}),
    ...(teableEndpoint !== undefined ? { teableEndpoint } : {}),
    ...(teableEndpointSource !== undefined ? { teableEndpointSource } : {}),
  });
}
