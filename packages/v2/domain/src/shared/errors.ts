import * as Schema from 'effect/Schema';
import {
  asPlainRecord,
  DomainErrorCategorySchema,
  FieldIdSchema,
  firstFieldId,
  firstNum,
  firstStr,
  isPlainRecord,
  NormalizedDomainErrorSchema,
  readNum,
  readStr,
  readStrArray,
  toOptionalFieldId,
  type DomainErrorCategory,
  type DomainErrorTag,
  type FieldId,
  type NormalizedDomainError,
  type NormalizedDomainErrorPayload,
  type RecordId,
} from './primitives';

export const DomainDiagnosticSchema = Schema.Struct({
  code: Schema.String,
  path: Schema.String,
  message: Schema.String,
});
export type DomainDiagnostic = Schema.Schema.Type<typeof DomainDiagnosticSchema>;

export const ParsedTeablePayloadSchema = Schema.Struct({
  message: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Finite),
  code: Schema.optional(Schema.String),
  domainCode: Schema.optional(Schema.String),
  domainTags: Schema.optional(Schema.Array(Schema.String)),
  feature: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Finite),
  current: Schema.optional(Schema.Finite),
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  fieldType: Schema.optional(Schema.String),
  i18nKey: Schema.optional(Schema.String),
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ParsedTeablePayload = Schema.Schema.Type<typeof ParsedTeablePayloadSchema>;

export type DigestErrorContext = {
  readonly stage?: string;
  readonly entity?: string;
  readonly recordId?: RecordId;
  readonly fallbackTag?: string;
  readonly status?: number;
  readonly body?: unknown;
  readonly method?: string;
  readonly path?: string;
  readonly suggestion?: ReadonlyArray<string>;
};

export class DomainAccessError extends Schema.TaggedError<DomainAccessError>('DomainAccessError')(
  'DomainAccessError',
  {
    kind: Schema.Literals(['Unauthorized', 'Forbidden']),
    message: Schema.String,
  }
) {
  constructor(
    kindOrProps:
      | 'Unauthorized'
      | 'Forbidden'
      | { readonly kind: 'Unauthorized' | 'Forbidden'; readonly message: string },
    messageArg?: string
  ) {
    const kind = typeof kindOrProps === 'string' ? kindOrProps : kindOrProps.kind;
    const message = typeof kindOrProps === 'string' ? (messageArg ?? kind) : kindOrProps.message;
    super({ kind, message });
    Object.defineProperty(this, '_tag', {
      value: kind,
      enumerable: true,
      configurable: true,
    });
  }

  get httpStatus(): 401 | 403 {
    return this.kind === 'Unauthorized' ? 401 : 403;
  }
}

export class DomainValidationError extends Schema.TaggedError<DomainValidationError>(
  'DomainValidationError'
)('ValidationError', {
  message: Schema.String,
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  status: Schema.optional(Schema.Int),
}) {}

export class DomainOperationError extends Schema.TaggedError<DomainOperationError>(
  'DomainOperationError'
)('DomainOperationError', {
  tag: Schema.NonEmptyString,
  message: Schema.String,
  code: Schema.optional(Schema.String),
  category: Schema.optional(DomainErrorCategorySchema),
  httpStatus: Schema.optional(Schema.Int),
  retryable: Schema.optional(Schema.Boolean),
  sourceCode: Schema.optional(Schema.String),
  feature: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Finite),
  current: Schema.optional(Schema.Finite),
  field: Schema.optional(Schema.String),
  fieldId: Schema.optional(FieldIdSchema),
  fieldType: Schema.optional(Schema.String),
  suggestion: Schema.optional(Schema.Array(Schema.String)),
}) {
  constructor(props: {
    readonly tag: string;
    readonly message: string;
    readonly code?: string;
    readonly category?: DomainErrorCategory;
    readonly httpStatus?: number;
    readonly retryable?: boolean;
    readonly sourceCode?: string;
    readonly feature?: string;
    readonly limit?: number;
    readonly current?: number;
    readonly field?: string;
    readonly fieldId?: FieldId;
    readonly fieldType?: string;
    readonly suggestion?: ReadonlyArray<string>;
  }) {
    super(props);
    Object.defineProperty(this, '_tag', {
      value: props.tag,
      enumerable: true,
      configurable: true,
    });
  }
}

export type DomainTaggedFailure = Error & {
  readonly _tag: string;
  readonly code?: string;
  readonly category?: string;
  readonly httpStatus?: number;
  readonly status?: number;
  readonly retryable?: boolean;
};

export type DomainRuntimeError =
  | DomainAccessError
  | DomainValidationError
  | DomainOperationError
  | DomainTaggedFailure;

type TagMeta = {
  readonly code: string;
  readonly category: DomainErrorCategory;
  readonly httpStatus: number;
  readonly retryable: boolean;
};

export const KNOWN_TAG_META: Readonly<Record<string, TagMeta>> = {
  Unauthorized: { code: 'UNAUTHORIZED', category: 'auth', httpStatus: 401, retryable: false },
  Forbidden: { code: 'FORBIDDEN', category: 'permission', httpStatus: 403, retryable: false },
  QuotaExceeded: { code: 'QUOTA_EXCEEDED', category: 'billing', httpStatus: 402, retryable: false },
  CreditLimitExceeded: {
    code: 'CREDIT_LIMIT_EXCEEDED',
    category: 'billing',
    httpStatus: 402,
    retryable: false,
  },
  FeatureUnavailable: {
    code: 'FEATURE_UNAVAILABLE',
    category: 'billing',
    httpStatus: 402,
    retryable: false,
  },
  UserLimitExceeded: {
    code: 'USER_LIMIT_EXCEEDED',
    category: 'billing',
    httpStatus: 402,
    retryable: false,
  },
  ValidationError: {
    code: 'VALIDATION_ERROR',
    category: 'validation',
    httpStatus: 400,
    retryable: false,
  },
  NotNullViolation: {
    code: 'NOT_NULL_VIOLATION',
    category: 'validation',
    httpStatus: 400,
    retryable: false,
  },
  InvalidFieldValue: {
    code: 'INVALID_FIELD_VALUE',
    category: 'validation',
    httpStatus: 400,
    retryable: false,
  },
  UnsupportedMediaType: {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    category: 'validation',
    httpStatus: 415,
    retryable: false,
  },
  PayloadTooLarge: {
    code: 'PAYLOAD_TOO_LARGE',
    category: 'validation',
    httpStatus: 413,
    retryable: false,
  },
  UniqueViolation: {
    code: 'UNIQUE_VIOLATION',
    category: 'conflict',
    httpStatus: 409,
    retryable: false,
  },
  Conflict: { code: 'CONFLICT', category: 'conflict', httpStatus: 409, retryable: false },
  InvalidTransition: {
    code: 'INVALID_TRANSITION',
    category: 'conflict',
    httpStatus: 409,
    retryable: false,
  },
  InvariantViolation: {
    code: 'INVARIANT_VIOLATION',
    category: 'conflict',
    httpStatus: 409,
    retryable: false,
  },
  GuardFailed: { code: 'GUARD_FAILED', category: 'conflict', httpStatus: 409, retryable: false },
  GuardRejected: {
    code: 'GUARD_REJECTED',
    category: 'conflict',
    httpStatus: 409,
    retryable: false,
  },
  NotFound: { code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, retryable: false },
  Rejection: { code: 'REJECTION', category: 'domain', httpStatus: 409, retryable: false },
  RateLimited: { code: 'RATE_LIMITED', category: 'rate_limit', httpStatus: 429, retryable: true },
  Timeout: { code: 'TIMEOUT', category: 'transient', httpStatus: 504, retryable: true },
  ServiceUnavailable: {
    code: 'SERVICE_UNAVAILABLE',
    category: 'transient',
    httpStatus: 503,
    retryable: true,
  },
  NetworkError: {
    code: 'NETWORK_ERROR',
    category: 'transient',
    httpStatus: 503,
    retryable: true,
  },
  InternalError: { code: 'INTERNAL_ERROR', category: 'internal', httpStatus: 500, retryable: true },
  DomainCompileError: {
    code: 'DOMAIN_COMPILE_ERROR',
    category: 'internal',
    httpStatus: 500,
    retryable: false,
  },
  DomainServiceError: {
    code: 'DOMAIN_SERVICE_ERROR',
    category: 'transient',
    httpStatus: 502,
    retryable: true,
  },
  DomainCommandError: {
    code: 'DOMAIN_COMMAND_ERROR',
    category: 'domain',
    httpStatus: 400,
    retryable: false,
  },
  DomainQueryError: {
    code: 'DOMAIN_QUERY_ERROR',
    category: 'domain',
    httpStatus: 400,
    retryable: false,
  },
  HttpStatusError: {
    code: 'HTTP_STATUS_ERROR',
    category: 'transient',
    httpStatus: 500,
    retryable: false,
  },
  DomainError: { code: 'DOMAIN_ERROR', category: 'internal', httpStatus: 500, retryable: false },
};

const SOURCE_CODE_TO_TAG: Readonly<Record<string, DomainErrorTag>> = {
  user_limit_exceeded: 'UserLimitExceeded',
  'validation.field.not_null': 'NotNullViolation',
  'validation.field.unique': 'UniqueViolation',
  unauthorized: 'Unauthorized',
  unauthorized_share: 'Unauthorized',
  APP_HOST_MISSING_SESSION: 'Unauthorized',
  restricted_resource: 'Forbidden',
  forbidden: 'Forbidden',
  not_found: 'NotFound',
  view_not_found: 'NotFound',
  conflict: 'Conflict',
  payload_too_large: 'PayloadTooLarge',
  too_many_requests: 'RateLimited',
  request_timeout: 'Timeout',
  gateway_timeout: 'Timeout',
  database_connection_unavailable: 'ServiceUnavailable',
  'table.provision_pending': 'ServiceUnavailable',
  validation_error: 'ValidationError',
  unprocessable_entity: 'ValidationError',
};

const I18N_KEY_TO_TAG: Readonly<Record<string, DomainErrorTag>> = {
  'httpErrors.custom.recordFieldValueNotNull': 'NotNullViolation',
  'httpErrors.custom.recordFieldValueDuplicate': 'UniqueViolation',
};

const DOMAIN_TAG_TO_TAG: ReadonlyArray<readonly [string, DomainErrorTag]> = [
  ['not-found', 'NotFound'],
  ['conflict', 'Conflict'],
  ['validation', 'ValidationError'],
];

const HTTP_STATUS_TO_TAG: Readonly<Record<number, DomainErrorTag>> = {
  400: 'ValidationError',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'NotFound',
  408: 'Timeout',
  409: 'Conflict',
  413: 'PayloadTooLarge',
  415: 'UnsupportedMediaType',
  422: 'ValidationError',
  429: 'RateLimited',
  460: 'UserLimitExceeded',
  502: 'ServiceUnavailable',
  503: 'ServiceUnavailable',
  504: 'Timeout',
};

const QUOTA_FEATURES = new Set([
  'maxRows',
  'maxSizeAttachments',
  'maxNumSystemSendEmail',
  'maxNumAutomationRuns',
]);

const WRAPPER_ERROR_TAGS = new Set(['DomainCommandError', 'DomainQueryError', 'ClientDomainError']);

const TLS_ERROR_RE = /EPROTO|SSL routines|wrong version number|packet length too long/i;
const TIMEOUT_ERROR_RE = /ETIMEDOUT|ECONNABORTED|AbortError|timed out|timeout exceeded/i;
const NETWORK_ERROR_RE =
  /ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|fetch failed|Network Error|socket hang up/i;
const HTTP_PREFIX_RE = /^(?:Teable HTTP|HTTP)\s+(\d{3})\b/i;
const APP_LOGIN_CONFIG_PREFIX_RE = /^Failed to sync app login-config \((\d{3})\b/i;

function toScreamingSnake(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function dedupeStrings(items: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  if (items.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (item && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function extractRegexStr(text: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(text);
  return m?.[1];
}

function extractRegexNum(text: string, key: string): number | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*(-?\\d+)`).exec(text);
  return m?.[1] ? Number(m[1]) : undefined;
}

function tryParseJsonFragment(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return asPlainRecord(JSON.parse(trimmed));
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace < 0 || lastBrace <= firstBrace) return undefined;
    try {
      return asPlainRecord(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
    } catch {
      return undefined;
    }
  }
}

function parseRegexFallbackPayload(text: string): ParsedTeablePayload {
  const message = extractRegexStr(text, 'message');
  const status = extractRegexNum(text, 'status');
  const code = extractRegexStr(text, 'code');
  const domainCode = extractRegexStr(text, 'domainCode');
  const feature = extractRegexStr(text, 'feature');
  const limit = extractRegexNum(text, 'limit') ?? extractRegexNum(text, 'maxRowCount');
  const current = extractRegexNum(text, 'current');
  const field = extractRegexStr(text, 'fieldName');
  const fieldId = toOptionalFieldId(extractRegexStr(text, 'fieldId'));
  const fieldType = extractRegexStr(text, 'fieldType');
  const i18nKey = extractRegexStr(text, 'i18nKey');

  const hasSignal = Boolean(message || code || domainCode || feature || i18nKey);
  if (!hasSignal) return { message: text };

  return {
    ...(message !== undefined ? { message } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(domainCode !== undefined ? { domainCode } : {}),
    ...(feature !== undefined ? { feature } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(fieldId !== undefined ? { fieldId } : {}),
    ...(fieldType !== undefined ? { fieldType } : {}),
    ...(i18nKey !== undefined ? { i18nKey } : {}),
  };
}

function parseTeableObject(obj: Record<string, unknown>): ParsedTeablePayload {
  const errObj = asPlainRecord(obj.error) ?? obj;
  const dataObj = asPlainRecord(errObj.data) ?? asPlainRecord(obj.data);
  const detailsObj = asPlainRecord(errObj.details) ?? asPlainRecord(dataObj?.details);
  const locObj = asPlainRecord(errObj.localization) ?? asPlainRecord(dataObj?.localization);
  const locCtx = asPlainRecord(locObj?.context);

  const message = firstStr(errObj.message, obj.message);
  const status = firstNum(errObj.status, obj.status);
  const code = firstStr(errObj.code, obj.code);
  const explicitDomainCode = firstStr(dataObj?.domainCode, errObj.domainCode);
  const domainCode = explicitDomainCode ?? (code?.includes('.') ? code : undefined);
  const domainTags =
    readStrArray(dataObj?.domainTags) ?? readStrArray(errObj.tags) ?? readStrArray(obj.tags);
  const feature = firstStr(dataObj?.feature, detailsObj?.feature, errObj.feature);
  const limit = firstNum(dataObj?.limit, detailsObj?.limit, locCtx?.maxRowCount, locCtx?.limit);
  const current = firstNum(dataObj?.current, detailsObj?.current);
  const field = firstStr(
    detailsObj?.fieldName,
    detailsObj?.field,
    locCtx?.fieldName,
    dataObj?.fieldName
  );
  const fieldId = firstFieldId(detailsObj?.fieldId, dataObj?.fieldId);
  const fieldType = firstStr(detailsObj?.fieldType, dataObj?.fieldType);
  const i18nKey = readStr(locObj?.i18nKey);
  const details = detailsObj ?? dataObj;

  return {
    ...(message !== undefined ? { message } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(domainCode !== undefined ? { domainCode } : {}),
    ...(domainTags !== undefined ? { domainTags } : {}),
    ...(feature !== undefined ? { feature } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(fieldId !== undefined ? { fieldId } : {}),
    ...(fieldType !== undefined ? { fieldType } : {}),
    ...(i18nKey !== undefined ? { i18nKey } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

export function parseTeableHttpErrorPayload(raw: unknown): ParsedTeablePayload {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const parsedJson = tryParseJsonFragment(trimmed);
    if (parsedJson) return parseTeableObject(parsedJson);
    return trimmed.includes('{') ? parseRegexFallbackPayload(trimmed) : { message: trimmed };
  }
  return isPlainRecord(raw) ? parseTeableObject(raw) : {};
}

function buildBillingSuggestion(stage?: string, feature?: string, isQuota?: boolean): string[] {
  if (isQuota) {
    if (stage === 'seed' || feature === 'maxRows') {
      return [
        'Pass --skip-seed to finish syncing schema & codegen without inserting seed rows',
        "Raise the space row quota (Admin -> Manual Subscribe or remove unused bases in this space), then re-run 'teable domain sync'",
      ];
    }
    if (feature === 'maxNumAutomationRuns' || stage === 'workflows') {
      return [
        'Pass --skip-workflows to sync without workflows',
        'Upgrade the space subscription to raise the automation run limit',
      ];
    }
    return ['Raise the space quota or upgrade the subscription before retrying'];
  }
  if (stage === 'authority' || feature === 'advancedPermissionsEnable') {
    return [
      'Pass --skip-authority to sync without Enterprise Authority Matrix',
      'Upgrade this space to Business or Enterprise (Admin -> Manual Subscribe) to enable Authority Matrix',
    ];
  }
  if (stage === 'workflows' || stage === 'routines') {
    const flag = stage === 'workflows' ? '--skip-workflows' : '--skip-routines';
    return [
      `Pass ${flag} to sync without ${stage}`,
      `Upgrade the space subscription to enable ${stage}`,
    ];
  }
  return ['Upgrade the space subscription to enable this feature'];
}

function buildStageSuggestions(params: {
  readonly tag: string;
  readonly stage?: string;
  readonly feature?: string;
  readonly fieldType?: string;
  readonly extra?: ReadonlyArray<string>;
}): ReadonlyArray<string> | undefined {
  const list: string[] = [...(params.extra ?? [])];
  if (params.tag === 'QuotaExceeded') {
    list.push(...buildBillingSuggestion(params.stage, params.feature, true));
  } else if (params.tag === 'FeatureUnavailable') {
    list.push(...buildBillingSuggestion(params.stage, params.feature, false));
  } else if (params.tag === 'NotNullViolation' && params.fieldType === 'user') {
    list.push(
      'Make Teable.user() fields Schema.optional(...) and omit them from Seed.dataset (collaborator fields require live user IDs)'
    );
  } else if (params.tag === 'UniqueViolation' && params.stage === 'seed') {
    list.push(
      'Ensure unique field values in Seed.dataset are distinct, or pass --skip-seed if records already exist'
    );
  } else if (params.tag === 'NotFound' && params.stage === 'auth') {
    list.push(
      'Verify the App ID via "teable app list --base-id <baseId>" and pass --app-id <appId> or update TEABLE_APP_ID',
      'Create a new Teable App with "teable app init --base-id <baseId>", or unset TEABLE_APP_ID / pass --skip-auth to generate local auth routes without remote login-config sync'
    );
  } else if (params.tag === 'Unauthorized') {
    list.push("Run 'teable auth login' or verify TEABLE_API_TOKEN / TEABLE_TOKEN");
  } else if (params.tag === 'Forbidden') {
    list.push('Verify your token or account has permission on this base, table, or feature');
  }
  return dedupeStrings(list);
}

function pickPayloadExtras(payload: ParsedTeablePayload, sourceCode?: string) {
  return {
    ...(sourceCode !== undefined ? { sourceCode } : {}),
    ...(payload.feature !== undefined ? { feature: payload.feature } : {}),
    ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
    ...(payload.current !== undefined ? { current: payload.current } : {}),
    ...(payload.field !== undefined ? { field: payload.field } : {}),
    ...(payload.fieldId !== undefined ? { fieldId: payload.fieldId } : {}),
    ...(payload.fieldType !== undefined ? { fieldType: payload.fieldType } : {}),
    ...(payload.details !== undefined ? { details: payload.details } : {}),
  };
}

type FinalizeBase = {
  readonly _tag: string;
  readonly code: string;
  readonly category: DomainErrorCategory;
  readonly message: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly sourceCode?: string;
  readonly feature?: string;
  readonly limit?: number;
  readonly current?: number;
  readonly field?: string;
  readonly fieldId?: FieldId;
  readonly fieldType?: string;
  readonly suggestion?: ReadonlyArray<string>;
  readonly details?: Readonly<Record<string, unknown>>;
};

function finalizeError(base: FinalizeBase, context?: DigestErrorContext): NormalizedDomainError {
  const stage = context?.stage;
  const suggestion = buildStageSuggestions({
    tag: base._tag,
    stage,
    feature: base.feature,
    fieldType: base.fieldType,
    extra: [...(base.suggestion ?? []), ...(context?.suggestion ?? [])],
  });
  return {
    ...base,
    ...(stage !== undefined ? { stage } : {}),
    ...(context?.entity !== undefined ? { entity: context.entity } : {}),
    ...(context?.recordId !== undefined ? { recordId: context.recordId } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
  };
}

function formatQuotaMessage(
  rawMsg: string | undefined,
  status: number,
  limit: number | undefined,
  current: number | undefined
): string {
  const base = rawMsg ?? `Quota exceeded (HTTP ${status})`;
  if (limit !== undefined && current !== undefined && !base.includes(String(limit))) {
    return `${base} (${current} / ${limit})`;
  }
  return base;
}

function isBillingQuotaPayload(payload: ParsedTeablePayload): boolean {
  if (payload.feature !== undefined && QUOTA_FEATURES.has(payload.feature)) return true;
  if (payload.i18nKey !== undefined && /exceedMax.*Limit/i.test(payload.i18nKey)) return true;
  if (payload.limit !== undefined) return true;
  return payload.message !== undefined && /exceed.*maximum|max.*row/i.test(payload.message);
}

function resolveBillingClassification(
  status: number,
  payload: ParsedTeablePayload
): { readonly tag: DomainErrorTag; readonly httpStatus?: number; readonly message?: string } {
  if (payload.code === 'credit_limit_exceeded') return { tag: 'CreditLimitExceeded' };
  if (isBillingQuotaPayload(payload)) {
    return {
      tag: 'QuotaExceeded',
      message: formatQuotaMessage(payload.message, status, payload.limit, payload.current),
    };
  }
  return { tag: 'FeatureUnavailable' };
}

function isBillingHttpTrigger(status: number, code?: string): boolean {
  return status === 402 || code === 'payment_required' || code === 'credit_limit_exceeded';
}

function withOptional422(
  tag: DomainErrorTag,
  status: number,
  requireValidationTag: boolean
): { readonly tag: DomainErrorTag; readonly httpStatus?: number; readonly message?: string } {
  const keep422 = status === 422 && (!requireValidationTag || tag === 'ValidationError');
  return keep422 ? { tag, httpStatus: 422 } : { tag };
}

function resolveHttpClassification(
  status: number,
  payload: ParsedTeablePayload
): { readonly tag: DomainErrorTag; readonly httpStatus?: number; readonly message?: string } {
  if (isBillingHttpTrigger(status, payload.code)) {
    return resolveBillingClassification(status, payload);
  }
  const byI18n = payload.i18nKey ? I18N_KEY_TO_TAG[payload.i18nKey] : undefined;
  if (byI18n) return { tag: byI18n };

  const byCode =
    (payload.domainCode && SOURCE_CODE_TO_TAG[payload.domainCode]) ||
    (payload.code && SOURCE_CODE_TO_TAG[payload.code]);
  if (byCode) return withOptional422(byCode, status, true);

  const tags = payload.domainTags ?? [];
  const byDomainTag = DOMAIN_TAG_TO_TAG.find(([k]) => tags.includes(k))?.[1];
  if (byDomainTag) return { tag: byDomainTag };

  const byStatus = HTTP_STATUS_TO_TAG[status];
  if (byStatus) return withOptional422(byStatus, status, false);
  return { tag: 'InternalError', httpStatus: status >= 500 ? status : 500 };
}

function classifyHttpError(
  status: number,
  payload: ParsedTeablePayload,
  context?: DigestErrorContext
): NormalizedDomainError {
  const resolved = resolveHttpClassification(status, payload);
  const meta = KNOWN_TAG_META[resolved.tag]!;
  const sourceCode = payload.domainCode ?? payload.code;
  const httpStatus = resolved.httpStatus ?? meta.httpStatus;
  const retryable = resolved.tag === 'InternalError' ? status >= 500 : meta.retryable;
  return finalizeError(
    {
      _tag: resolved.tag,
      code: meta.code,
      category: meta.category,
      message: resolved.message ?? payload.message ?? `Request failed with HTTP ${status}`,
      httpStatus,
      retryable,
      ...pickPayloadExtras(payload, sourceCode),
    },
    context
  );
}

function readTaggedRecordExtras(rec: Record<string, unknown>) {
  const sourceCode = readStr(rec.sourceCode);
  const feature = readStr(rec.feature);
  const field = readStr(rec.field);
  const fieldId = toOptionalFieldId(rec.fieldId);
  const fieldType = readStr(rec.fieldType);
  const limit = readNum(rec.limit);
  const current = readNum(rec.current);
  const suggestion = readStrArray(rec.suggestion);
  const details = asPlainRecord(rec.details);
  return {
    ...(sourceCode !== undefined ? { sourceCode } : {}),
    ...(feature !== undefined ? { feature } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(fieldId !== undefined ? { fieldId } : {}),
    ...(fieldType !== undefined ? { fieldType } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(current !== undefined ? { current } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function readCategoryValue(value: unknown): DomainErrorCategory | undefined {
  const str = readStr(value);
  return str && Schema.is(DomainErrorCategorySchema)(str) ? str : undefined;
}

function classifyTaggedObject(
  rec: Record<string, unknown>,
  rawTag: string,
  context?: DigestErrorContext
): NormalizedDomainError {
  const wrappedCode = readStr(rec.code);
  const tag = WRAPPER_ERROR_TAGS.has(rawTag) && wrappedCode ? wrappedCode : rawTag;
  const known = KNOWN_TAG_META[tag];
  const message =
    readStr(rec.message) ??
    (rec instanceof Error ? rec.message : undefined) ??
    `Domain error: ${tag}`;
  const code =
    known?.code ??
    (WRAPPER_ERROR_TAGS.has(rawTag) ? toScreamingSnake(tag) : wrappedCode) ??
    (toScreamingSnake(tag) || 'DOMAIN_ERROR');

  return finalizeError(
    {
      _tag: tag,
      code,
      category: readCategoryValue(rec.category) ?? known?.category ?? 'domain',
      message,
      httpStatus: readNum(rec.httpStatus) ?? known?.httpStatus ?? 409,
      retryable: typeof rec.retryable === 'boolean' ? rec.retryable : (known?.retryable ?? false),
      ...readTaggedRecordExtras(rec),
    },
    context
  );
}

function mergeNormalizedContext(
  norm: NormalizedDomainError,
  context?: DigestErrorContext
): NormalizedDomainError {
  if (!context) return norm;
  const stage = context.stage ?? norm.stage;
  const entity = context.entity ?? norm.entity;
  const recordId = context.recordId ?? norm.recordId;
  const suggestion = buildStageSuggestions({
    tag: norm._tag,
    stage,
    feature: norm.feature,
    fieldType: norm.fieldType,
    extra: [...(norm.suggestion ?? []), ...(context.suggestion ?? [])],
  });
  return {
    ...norm,
    ...(stage !== undefined ? { stage } : {}),
    ...(entity !== undefined ? { entity } : {}),
    ...(recordId !== undefined ? { recordId } : {}),
    ...(suggestion !== undefined ? { suggestion } : {}),
  };
}

function parseEmbeddedHttpStatusAndBody(
  message: string
): { readonly status: number; readonly body: string } | undefined {
  const prefixMatch = HTTP_PREFIX_RE.exec(message) ?? APP_LOGIN_CONFIG_PREFIX_RE.exec(message);
  if (!prefixMatch?.[1]) return undefined;
  const colonIdx = message.indexOf(':', prefixMatch[0].length);
  if (colonIdx < 0) return undefined;
  return { status: Number(prefixMatch[1]), body: message.slice(colonIdx + 1) };
}

function digestNetworkOrTextError(
  message: string,
  errCode: string | undefined,
  context?: DigestErrorContext
): NormalizedDomainError {
  const combined = `${errCode ?? ''} ${message}`;
  if (TLS_ERROR_RE.test(combined)) {
    return finalizeError(
      {
        _tag: 'NetworkError',
        code: 'NETWORK_ERROR',
        category: 'transient',
        message,
        httpStatus: 503,
        retryable: true,
        suggestion: [
          'The endpoint answered without TLS — for a local dev server use http:// rather than https://',
        ],
      },
      context
    );
  }
  if (TIMEOUT_ERROR_RE.test(combined)) {
    return finalizeError(
      {
        _tag: 'Timeout',
        code: 'TIMEOUT',
        category: 'transient',
        message,
        httpStatus: 504,
        retryable: true,
      },
      context
    );
  }
  if (NETWORK_ERROR_RE.test(combined)) {
    return finalizeError(
      {
        _tag: 'NetworkError',
        code: 'NETWORK_ERROR',
        category: 'transient',
        message,
        httpStatus: 503,
        retryable: true,
      },
      context
    );
  }
  const embedded = parseEmbeddedHttpStatusAndBody(message);
  if (embedded) {
    return classifyHttpError(embedded.status, parseTeableHttpErrorPayload(embedded.body), context);
  }
  const trimmed = message.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const parsed = parseTeableHttpErrorPayload(trimmed);
    if (
      parsed.status !== undefined ||
      parsed.code !== undefined ||
      parsed.domainCode !== undefined ||
      parsed.feature !== undefined ||
      parsed.i18nKey !== undefined
    ) {
      return classifyHttpError(parsed.status ?? 500, parsed, context);
    }
    if (parsed.message) {
      return digestNetworkOrTextError(parsed.message, errCode, context);
    }
  }
  const tag = context?.fallbackTag ?? 'DomainError';
  const known = KNOWN_TAG_META[tag];
  return finalizeError(
    {
      _tag: tag,
      code: known?.code ?? (tag === 'DomainError' ? 'INTERNAL_ERROR' : toScreamingSnake(tag)),
      category: known?.category ?? 'internal',
      message,
      httpStatus: known?.httpStatus ?? 500,
      retryable: known?.retryable ?? false,
    },
    context
  );
}

function resolveStatusErrorRaw(err: Record<string, unknown>): unknown {
  if (err.parsedBody !== undefined) return err.parsedBody;
  if (err.rawBody !== undefined) return err.rawBody;
  if (err.body !== undefined) return err.body;
  if (isPlainRecord(err.data) || readStr(err.code) !== undefined) return err;
  return readStr(err.message);
}

function tryDigestHttpLikeError(
  err: Record<string, unknown>,
  context?: DigestErrorContext
): NormalizedDomainError | undefined {
  const resp = asPlainRecord(err.response);
  if (resp && typeof resp.status === 'number') {
    const payload = parseTeableHttpErrorPayload(resp.data);
    return classifyHttpError(
      resp.status,
      { ...payload, message: payload.message ?? readStr(err.message) ?? `HTTP ${resp.status}` },
      context
    );
  }
  if (typeof err.status === 'number') {
    const payload = parseTeableHttpErrorPayload(resolveStatusErrorRaw(err));
    return classifyHttpError(
      err.status,
      { ...payload, message: payload.message ?? readStr(err.message) },
      context
    );
  }
  if (isPlainRecord(err.error) && typeof err.error.message === 'string') {
    const payload = parseTeableHttpErrorPayload(err);
    return classifyHttpError(payload.status ?? 400, payload, context);
  }
  const rawBody = readStr(err.rawBody) ?? readStr(err.body);
  if (rawBody && rawBody.trim().startsWith('{')) {
    const parsedJson = tryParseJsonFragment(rawBody);
    if (parsedJson) {
      const payload = parseTeableObject(parsedJson);
      if (payload.status !== undefined || payload.code !== undefined || payload.domainCode) {
        return classifyHttpError(payload.status ?? 400, payload, context);
      }
    }
  }
  return undefined;
}

function tryDigestRecord(
  rec: Record<string, unknown>,
  context?: DigestErrorContext
): NormalizedDomainError | undefined {
  if (isNormalizedDomainError(rec.normalized)) {
    return mergeNormalizedContext(rec.normalized, context);
  }
  if (
    rec._tag === 'ValidationError' &&
    typeof rec.status === 'number' &&
    !('parsedBody' in rec) &&
    !('rawBody' in rec) &&
    !('body' in rec)
  ) {
    const field = readStr(rec.field);
    const fieldId = toOptionalFieldId(rec.fieldId);
    return finalizeError(
      {
        _tag: 'ValidationError',
        code: 'VALIDATION_ERROR',
        category: 'validation',
        message: readStr(rec.message) ?? 'Validation error',
        httpStatus: rec.status,
        retryable: false,
        ...(field !== undefined ? { field } : {}),
        ...(fieldId !== undefined ? { fieldId } : {}),
      },
      context
    );
  }
  const httpLike = tryDigestHttpLikeError(rec, context);
  if (httpLike) return httpLike;
  const rawTag = readStr(rec.rejectionTag) ?? readStr(rec._tag);
  if (rawTag) {
    return classifyTaggedObject(rec, rawTag, context);
  }
  return undefined;
}

export function isNormalizedDomainError(value: unknown): value is NormalizedDomainError {
  if (!isPlainRecord(value) || value instanceof Error) return false;
  return Schema.is(NormalizedDomainErrorSchema)(value);
}

export function domainErrorHttpStatus(tagOrError: unknown, fallback = 400): number {
  if (typeof tagOrError === 'string') {
    if (!tagOrError) return fallback;
    return KNOWN_TAG_META[tagOrError]?.httpStatus ?? fallback;
  }
  if (!tagOrError) return fallback;
  if (tagOrError instanceof DomainAccessError) return tagOrError.httpStatus;
  if (tagOrError instanceof DomainValidationError) return tagOrError.status ?? 400;
  if (tagOrError instanceof DomainOperationError) {
    return tagOrError.httpStatus ?? KNOWN_TAG_META[tagOrError.tag]?.httpStatus ?? fallback;
  }
  if (isPlainRecord(tagOrError)) {
    const explicit = readNum(tagOrError.httpStatus) ?? readNum(tagOrError.status);
    if (explicit !== undefined && explicit >= 400) return explicit;
    const tag = readStr(tagOrError._tag);
    if (tag) return KNOWN_TAG_META[tag]?.httpStatus ?? fallback;
  }
  return fallback;
}

export function digestTeableError(
  err: unknown,
  context?: DigestErrorContext
): NormalizedDomainError {
  if (err instanceof DomainAccessError) {
    return finalizeError(
      {
        _tag: err.kind,
        code: err.kind === 'Unauthorized' ? 'UNAUTHORIZED' : 'FORBIDDEN',
        category: err.kind === 'Unauthorized' ? 'auth' : 'permission',
        message: err.message,
        httpStatus: err.httpStatus,
        retryable: false,
      },
      context
    );
  }
  if (err instanceof DomainValidationError) {
    return finalizeError(
      {
        _tag: 'ValidationError',
        code: 'VALIDATION_ERROR',
        category: 'validation',
        message: err.message,
        httpStatus: err.status ?? 400,
        retryable: false,
        ...(err.field !== undefined ? { field: err.field } : {}),
        ...(err.fieldId !== undefined ? { fieldId: err.fieldId } : {}),
      },
      context
    );
  }
  if (err instanceof DomainOperationError) {
    const known = KNOWN_TAG_META[err.tag];
    return finalizeError(
      {
        _tag: err.tag,
        code: err.code ?? known?.code ?? (toScreamingSnake(err.tag) || 'DOMAIN_ERROR'),
        category: err.category ?? known?.category ?? 'domain',
        message: err.message,
        httpStatus: err.httpStatus ?? known?.httpStatus ?? 409,
        retryable: err.retryable ?? known?.retryable ?? false,
        ...(err.sourceCode !== undefined ? { sourceCode: err.sourceCode } : {}),
        ...(err.feature !== undefined ? { feature: err.feature } : {}),
        ...(err.limit !== undefined ? { limit: err.limit } : {}),
        ...(err.current !== undefined ? { current: err.current } : {}),
        ...(err.field !== undefined ? { field: err.field } : {}),
        ...(err.fieldId !== undefined ? { fieldId: err.fieldId } : {}),
        ...(err.fieldType !== undefined ? { fieldType: err.fieldType } : {}),
        ...(err.suggestion !== undefined ? { suggestion: err.suggestion } : {}),
      },
      context
    );
  }
  if (isNormalizedDomainError(err)) return mergeNormalizedContext(err, context);

  const rec = asPlainRecord(err);
  if (context?.status !== undefined) {
    const body = context.body ?? (rec ? (rec.parsedBody ?? rec.rawBody ?? rec.body) : undefined);
    return classifyHttpError(context.status, parseTeableHttpErrorPayload(body), context);
  }
  const fromRec = rec ? tryDigestRecord(rec, context) : undefined;
  if (fromRec) return fromRec;

  const message =
    err instanceof Error ? err.message : (readStr(rec?.message) ?? String(err ?? 'Unknown error'));
  return digestNetworkOrTextError(message, readStr(rec?.code), context);
}

export function normalizeCoreDomainError(
  err: unknown,
  fallbackTag = 'DomainError',
  context?: DigestErrorContext
): NormalizedDomainError {
  return digestTeableError(err, {
    ...context,
    ...(context?.fallbackTag === undefined ? { fallbackTag } : {}),
  });
}

export function toNormalizedDomainErrorPayload(
  norm: NormalizedDomainError
): NormalizedDomainErrorPayload {
  return {
    _tag: norm._tag,
    code: norm.code,
    category: norm.category,
    message: norm.message,
    httpStatus: norm.httpStatus,
    retryable: norm.retryable,
    ...(norm.stage !== undefined ? { stage: norm.stage } : {}),
    ...(norm.sourceCode !== undefined ? { sourceCode: norm.sourceCode } : {}),
    ...(norm.feature !== undefined ? { feature: norm.feature } : {}),
    ...(norm.limit !== undefined ? { limit: norm.limit } : {}),
    ...(norm.current !== undefined ? { current: norm.current } : {}),
    ...(norm.field !== undefined ? { field: norm.field } : {}),
    ...(norm.fieldId !== undefined ? { fieldId: norm.fieldId } : {}),
    ...(norm.fieldType !== undefined ? { fieldType: norm.fieldType } : {}),
    ...(norm.suggestion !== undefined ? { suggestion: norm.suggestion } : {}),
  };
}
