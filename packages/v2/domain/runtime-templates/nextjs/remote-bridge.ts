/**
 * Pure Effect v4 (`effect@4.1.5`) remote Teable repository bridge & Layer builders.
 *
 * Replaces plain `Error` throws, `{ _tag }` literal throws, `as` casts, `interface`s,
 * and module-level mutable fallback cache with Schema.TaggedError, Effect Ref,
 * Layer, and ManagedRuntime.
 */

import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import {
  AnonymousDomainAuthLayer,
  type AuthGuardMeta,
  type DomainAppServices,
  type DomainAttachmentItem,
  type DomainAttachmentUploadInput,
  DomainAuthService,
  type DomainCommandOutput,
  DomainErrorCategorySchema,
  type DomainEventBusService,
  type DomainModelHooksService,
  type DomainObserverService,
  type DomainPromiseRepositoryAdapter,
  type DomainRecord,
  DomainRepositoryService,
  type DomainRepositoryShape,
  type DomainEntityListOptions,
  type DomainRuntimeError,
  type DomainSession,
  DomainAccessError,
  DomainOperationError,
  evaluateDomainAuthz,
  type EvaluatedAuthzScopeEntry,
  type EvaluatedAuthzScopePredicate,
  FieldIdSchema,
  isPlatformAuthDisabled,
  makeDomainAppLayer,
  makeDomainAuthLayer,
  NoopDomainModelHooksLayer,
  normalizeDomainError,
  type RecordId,
  RecordIdSchema,
  decodeAttachmentId,
} from './runtime';

// ---------------------------------------------------------------------------
// 1. Config & Structural Metadata Types (zero `interface`)
// ---------------------------------------------------------------------------

export type AppEnvironment = 'development' | 'preview' | 'production' | 'test';

export type RemoteEntityBinding = {
  readonly tableId: string;
  readonly baseId?: string;
  readonly fields: Readonly<Record<string, string>>;
};

export type RemoteQueryFilterMeta = {
  readonly field?: string;
  readonly fieldId?: string;
  readonly operator?: string;
  readonly value?: unknown;
};

export type RemoteQuerySortMeta = {
  readonly field?: string;
  readonly fieldId?: string;
  readonly order?: 'asc' | 'desc';
  readonly direction?: 'asc' | 'desc';
  readonly source?: string;
};

export type RemoteQueryRelationMeta = {
  readonly field?: string;
  readonly targetEntity?: string;
  readonly targetTableId?: string;
  readonly many?: boolean;
  readonly linkFieldId?: string;
  readonly tableId?: string;
  readonly filter?: unknown;
};

export type RemoteQuerySelectItemMeta = {
  readonly system?: string;
  readonly fieldId?: string;
  readonly field?: string;
  readonly alias?: string;
  readonly source?: string;
};

export type RemoteQueryGroupByMeta = {
  readonly field?: string;
  readonly fieldId?: string;
  readonly alias?: string;
  readonly source?: string;
};

export type RemoteQueryMetricMeta = {
  readonly name?: string;
  readonly alias?: string;
  readonly op?: string;
  readonly statisticFunc?: string;
  readonly field?: string;
  readonly fieldId?: string;
  readonly source?: string;
  readonly filter?: unknown;
};

export type RemoteQueryMeta = {
  readonly tableId?: string;
  readonly entity?: string;
  readonly kind?: 'records' | 'aggregate' | string;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly page?: Readonly<Record<string, unknown>>;
  readonly select?: ReadonlyArray<string | RemoteQuerySelectItemMeta>;
  readonly filter?: unknown;
  readonly filters?: ReadonlyArray<RemoteQueryFilterMeta>;
  readonly sort?: ReadonlyArray<RemoteQuerySortMeta>;
  readonly limit?: number;
  readonly take?: number;
  readonly offset?: number;
  readonly groupBy?: ReadonlyArray<string | RemoteQueryGroupByMeta>;
  readonly metrics?: ReadonlyArray<RemoteQueryMetricMeta>;
  readonly aggregates?: ReadonlyArray<RemoteQueryMetricMeta>;
  readonly relations?: Readonly<Record<string, RemoteQueryRelationMeta>>;
  readonly authzGuard?: AuthGuardMeta;
};

export type RemoteGuardPredicate = {
  readonly field?: string;
  readonly operator?: string;
  readonly value?: unknown;
  readonly rejectionTag?: string;
  readonly message?: string;
};

export type RemoteCommandMeta = {
  readonly requiresDecideHandler?: boolean;
  readonly kind?: 'create' | 'update' | 'delete' | 'transition' | 'custom' | string;
  readonly targetEntity?: string;
  readonly tableId?: string;
  readonly stateField?: string;
  readonly from?: string | ReadonlyArray<string>;
  readonly to?: string;
  readonly rejectionTag?: string;
  readonly rejects?: ReadonlyArray<string>;
  readonly patch?: Readonly<Record<string, unknown>>;
  readonly transition?: {
    readonly field?: string;
    readonly from?: string | ReadonlyArray<string>;
    readonly to?: string;
  };
  readonly guard?: RemoteGuardPredicate | ReadonlyArray<RemoteGuardPredicate>;
  readonly fieldMap?: Readonly<Record<string, string>>;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly authzGuard?: AuthGuardMeta;
};

export type RemoteEntityMeta = {
  readonly fields?: Readonly<
    Record<
      string,
      {
        readonly type?: string;
        readonly fieldId?: string;
      }
    >
  >;
};

export const RemoteInvariantCompareRuleSchema = Schema.Struct({
  fieldA: Schema.String,
  op: Schema.Literals(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']),
  fieldB: Schema.String,
  nullBehavior: Schema.optional(Schema.Literals(['skip', 'fail'])),
});
export type RemoteInvariantCompareRule = Schema.Schema.Type<
  typeof RemoteInvariantCompareRuleSchema
>;

export type RemoteInvariantMeta = {
  readonly name?: string;
  readonly entity?: string;
  readonly field?: string;
  readonly operator?: string;
  readonly value?: unknown;
  readonly fields?: ReadonlyArray<string>;
  readonly compare?: RemoteInvariantCompareRule;
  readonly rejectionTag?: string;
  readonly message?: string;
  readonly check?: (candidate: DomainRecord) => boolean;
};

export type RemoteAuthzScopeMeta = {
  readonly entity: string;
  readonly field: string;
  readonly actorSource?: 'userId' | 'email' | 'profileField';
  readonly actorField?: string;
};

export type RemoteTeableBridgeConfig = {
  readonly endpoint?: string;
  readonly baseUrl?: string;
  readonly token?: string;
  readonly apiToken?: string;
  readonly baseId?: string;
  readonly defaultLimit?: number;
  readonly fetch?: typeof fetch;
  readonly fetchImpl?: typeof fetch;
  readonly entities: Readonly<Record<string, RemoteEntityBinding>>;
  readonly queries?: Readonly<Record<string, RemoteQueryMeta>>;
  readonly queryDefinitions?: Readonly<Record<string, RemoteQueryMeta>>;
  readonly queryEntities?: Readonly<Record<string, string>>;
  readonly queryLinkAliases?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly queryScalarComputedAliases?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly commands: Readonly<Record<string, RemoteCommandMeta>>;
  readonly entityMeta?: Readonly<Record<string, RemoteEntityMeta>>;
  readonly invariants?: ReadonlyArray<RemoteInvariantMeta>;
  readonly entityInvariants?: Readonly<Record<string, ReadonlyArray<RemoteInvariantMeta>>>;
  readonly hasAuth?: boolean;
  readonly requireSession?: boolean;
  readonly publicQueries?: ReadonlyArray<string>;
  readonly publicCommands?: ReadonlyArray<string>;
  readonly getSession?: () => Promise<DomainSession | null>;
  readonly getSessionToken?: () => Promise<string | undefined>;
  readonly queryGuards?: Readonly<Record<string, AuthGuardMeta>>;
  readonly queryAuthGuards?: Readonly<Record<string, AuthGuardMeta>>;
  readonly commandGuards?: Readonly<Record<string, AuthGuardMeta>>;
  readonly commandAuthGuards?: Readonly<Record<string, AuthGuardMeta>>;
  readonly authzScopes?: Readonly<Record<string, ReadonlyArray<RemoteAuthzScopeMeta>>>;
  readonly entityIdempotencyKeys?: Readonly<Record<string, string>>;
  readonly computedWaitMs?: number;
  readonly allowAnonymousV2QueryFallback?: boolean;
};

export type TeableRemoteBridgeConfig = RemoteTeableBridgeConfig;

// ---------------------------------------------------------------------------
// 2. Schema.TaggedError Classes (zero plain Error extends / raw literal throw)
// ---------------------------------------------------------------------------

function toOptionalRecordId(raw: string | undefined): RecordId | undefined {
  if (!raw) return undefined;
  const opt = Schema.decodeUnknownOption(RecordIdSchema)(raw);
  return Option.isSome(opt) ? opt.value : undefined;
}

export class HttpStatusError extends Schema.TaggedError<HttpStatusError>('HttpStatusError')(
  'HttpStatusError',
  {
    status: Schema.Int,
    rawBody: Schema.String,
    method: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    message: Schema.String,
    code: Schema.optional(Schema.NonEmptyString),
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
  }
) {
  constructor(status: number, body: string, method?: string, path?: string) {
    const normalized = normalizeDomainError({ status, rawBody: body }, 'HttpStatusError');
    super({
      status,
      rawBody: body,
      method,
      path,
      message: normalized.message,
      code: normalized.code,
      category: normalized.category,
      httpStatus: normalized.httpStatus || status,
      retryable: normalized.retryable,
      sourceCode: normalized.sourceCode,
      feature: normalized.feature,
      limit: normalized.limit,
      current: normalized.current,
      field: normalized.field,
      fieldId: normalized.fieldId,
      fieldType: normalized.fieldType,
    });
    Object.defineProperty(this, '_tag', {
      value: normalized._tag,
      enumerable: true,
      configurable: true,
    });
  }
}

export class RemoteBridgeConfigError extends Schema.TaggedError<RemoteBridgeConfigError>(
  'RemoteBridgeConfigError'
)('RemoteBridgeConfigError', {
  message: Schema.String,
  code: Schema.NonEmptyString,
  httpStatus: Schema.Int,
}) {
  constructor(message: string) {
    super({ message, code: 'CONFIGURATION_ERROR', httpStatus: 500 });
  }
}

export class InvalidTransitionError extends Schema.TaggedError<InvalidTransitionError>(
  'InvalidTransitionError'
)('InvalidTransition', {
  command: Schema.String,
  entity: Schema.String,
  recordId: Schema.optional(RecordIdSchema),
  field: Schema.String,
  current: Schema.optional(Schema.String),
  from: Schema.String,
  to: Schema.String,
  message: Schema.String,
  httpStatus: Schema.Int,
}) {
  constructor(props: {
    readonly command: string;
    readonly entity: string;
    readonly recordId?: string;
    readonly field: string;
    readonly current?: string;
    readonly from: string;
    readonly to: string;
    readonly message?: string;
  }) {
    const msg =
      props.message ??
      `Cannot transition ${props.entity}.${props.field} from "${props.current ?? 'unknown'}" to "${props.to}" (expected ${props.from})`;
    super({
      command: props.command,
      entity: props.entity,
      recordId: toOptionalRecordId(props.recordId),
      field: props.field,
      current: props.current,
      from: props.from,
      to: props.to,
      message: msg,
      httpStatus: 409,
    });
  }
}

export class InvariantViolationError extends Schema.TaggedError<InvariantViolationError>(
  'InvariantViolationError'
)('InvariantViolation', {
  rejectionTag: Schema.optional(Schema.String),
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
  message: Schema.String,
  httpStatus: Schema.Int,
}) {
  constructor(props: {
    readonly rejectionTag?: string;
    readonly entity?: string;
    readonly recordId?: string;
    readonly message: string;
  }) {
    super({
      rejectionTag: props.rejectionTag,
      entity: props.entity,
      recordId: toOptionalRecordId(props.recordId),
      message: props.message,
      httpStatus: 409,
    });
    Object.defineProperty(this, '_tag', {
      value: props.rejectionTag || 'InvariantViolation',
      enumerable: true,
      configurable: true,
    });
  }
}

export class GuardRejectedError extends Schema.TaggedError<GuardRejectedError>(
  'GuardRejectedError'
)('GuardRejected', {
  rejectionTag: Schema.optional(Schema.String),
  command: Schema.String,
  entity: Schema.String,
  recordId: Schema.optional(RecordIdSchema),
  message: Schema.String,
  httpStatus: Schema.Int,
}) {
  constructor(props: {
    readonly rejectionTag?: string;
    readonly command: string;
    readonly entity: string;
    readonly recordId?: string;
    readonly message: string;
  }) {
    super({
      rejectionTag: props.rejectionTag,
      command: props.command,
      entity: props.entity,
      recordId: toOptionalRecordId(props.recordId),
      message: props.message,
      httpStatus: 409,
    });
    Object.defineProperty(this, '_tag', {
      value: props.rejectionTag || 'GuardRejected',
      enumerable: true,
      configurable: true,
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Pure Environment, Header, Value & Timing Utilities
// ---------------------------------------------------------------------------

const ANONYMOUS_V2_FALLBACK_TTL_MS = 5 * 60 * 1000;

export function clearAnonymousV2QueryFallbackCache(): void {
  // Fallback cache is now scoped per Layer / Bridge instance via Effect Ref.
}

export function readEnv(name: string): string | undefined {
  const proc = Reflect.get(globalThis, 'process');
  if (!isRec(proc)) return undefined;
  const env = proc['env'];
  if (!isRec(env)) return undefined;
  const val = env[name];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

export function resolveAppEnvironment(override?: string): 'development' | 'production' {
  if (override) {
    const normalized = override.trim().toLowerCase();
    return normalized === 'development' || normalized === 'dev' ? 'development' : 'production';
  }
  return readEnv('TEABLE_PREVIEW') === '1' ||
    readEnv('NEXT_PUBLIC_TEABLE_PREVIEW') === '1' ||
    readEnv('NODE_ENV') === 'development'
    ? 'development'
    : 'production';
}

export function isOpaqueAppSessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const trimmed = token.trim();
  return trimmed.startsWith('aps_') || trimmed.startsWith('apv_');
}

export function buildRemoteHeaders(options?: {
  readonly token?: string;
  readonly sessionToken?: string;
  readonly environment?: string;
  readonly json?: boolean;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (options?.json !== false) {
    headers['Content-Type'] = 'application/json';
  }
  const rawSessionToken = options?.sessionToken?.trim() || undefined;
  const rawToken = options?.token?.trim() || undefined;
  const opaqueSession = isOpaqueAppSessionToken(rawSessionToken)
    ? rawSessionToken
    : isOpaqueAppSessionToken(rawToken)
      ? rawToken
      : undefined;
  const bearerToken =
    rawSessionToken && !isOpaqueAppSessionToken(rawSessionToken)
      ? rawSessionToken
      : rawToken && !isOpaqueAppSessionToken(rawToken)
        ? rawToken
        : undefined;
  if (bearerToken) {
    headers['Authorization'] = bearerToken.startsWith('Bearer ')
      ? bearerToken
      : `Bearer ${bearerToken}`;
  }
  if (opaqueSession) {
    headers['Cookie'] = `teable_app_session=${opaqueSession}`;
    headers['X-Teable-App-Session'] = opaqueSession;
    headers['x-teable-app-environment'] = resolveAppEnvironment(options?.environment);
  }
  if (options?.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers[k] = v;
    }
  }
  return headers;
}

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

function readNum(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function readTitleField(item: unknown): string | undefined {
  if (!isRec(item)) return undefined;
  const title = item['title'];
  return title !== null && title !== undefined ? String(title) : undefined;
}

export function unwrapLinkLabel(raw: unknown): string | ReadonlyArray<string> | undefined {
  if (!Array.isArray(raw)) return readTitleField(raw);
  const labels: Array<string> = [];
  for (const item of raw) {
    const label = readTitleField(item);
    if (label !== undefined) labels.push(label);
  }
  return labels.length > 0 ? labels : undefined;
}

export function unwrapScalarVal(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.length === 0 ? null : raw[0];
  }
  if (isRec(raw) && !('title' in raw) && !('id' in raw) && 'value' in raw) {
    return raw['value'];
  }
  return raw;
}

export function unwrapLinkVal(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => (isRec(item) && typeof item['id'] === 'string' ? item['id'] : item));
  }
  if (isRec(raw) && typeof raw['id'] === 'string') {
    return raw['id'];
  }
  return raw;
}

export function waitForComputedConsistency(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toArrayBuffer(bytes: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) {
    return bytes.slice(0);
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

// ---------------------------------------------------------------------------
// 4. Internal HTTP & Domain Evaluation Helpers (Effect-Native, Cast-Free)
// ---------------------------------------------------------------------------

function resolveEndpoint(
  config: RemoteTeableBridgeConfig
): Effect.Effect<string, RemoteBridgeConfigError> {
  const raw =
    config.endpoint ??
    config.baseUrl ??
    readEnv('TEABLE_ENDPOINT') ??
    readEnv('TEABLE_BASE_URL') ??
    readEnv('NEXT_PUBLIC_TEABLE_URL');
  if (!raw || !raw.trim()) {
    return Effect.fail(
      new RemoteBridgeConfigError(
        'Teable remote endpoint is missing (set TEABLE_ENDPOINT or config.endpoint)'
      )
    );
  }
  return Effect.succeed(raw.trim().replace(/\/+$/, ''));
}

function resolveFetchImpl(config: RemoteTeableBridgeConfig): typeof fetch {
  return config.fetch ?? config.fetchImpl ?? globalThis.fetch;
}

function resolveStaticToken(config: RemoteTeableBridgeConfig): string | undefined {
  return (
    config.token ??
    config.apiToken ??
    readEnv('TEABLE_TOKEN') ??
    readEnv('TEABLE_API_TOKEN') ??
    readEnv('TEABLE_APP_TOKEN') ??
    readEnv('TEABLE_PAT')
  );
}

const RemoteJsonValueSchema = Schema.Union([
  Schema.Record(Schema.String, Schema.Unknown),
  Schema.Array(Schema.Unknown),
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);
type RemoteJsonValue = Schema.Schema.Type<typeof RemoteJsonValueSchema>;

function toRemoteJsonValue(raw: unknown): RemoteJsonValue {
  if (raw === null) return null;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'boolean') return raw;
  if (Array.isArray(raw)) return raw;
  if (isRec(raw)) return raw;
  return {};
}

function fetchJsonEffect(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Effect.Effect<RemoteJsonValue, HttpStatusError | DomainOperationError> {
  return Effect.tryPromise({
    try: async () => {
      const response = await fetchImpl(url, init);
      const text = await response.text();
      if (!response.ok) {
        throw new HttpStatusError(response.status, text, init.method ?? 'GET', url);
      }
      if (!text.trim()) return {};
      try {
        const parsed: unknown = JSON.parse(text);
        return toRemoteJsonValue(parsed);
      } catch {
        return { text };
      }
    },
    catch: (err) => {
      if (err instanceof HttpStatusError) return err;
      return new DomainOperationError({
        tag: 'NetworkError',
        code: 'NETWORK_ERROR',
        category: 'transient',
        httpStatus: 503,
        retryable: true,
        message: err instanceof Error ? err.message : 'Remote request failed',
      });
    },
  });
}

function mapRawRecordToEntity(
  raw: Record<string, unknown>,
  binding: RemoteEntityBinding
): DomainRecord {
  const reverseFields = new Map<string, string>();
  for (const [propName, fieldId] of Object.entries(binding.fields)) {
    reverseFields.set(fieldId, propName);
  }
  const fieldsObj = isRec(raw['fields']) ? raw['fields'] : {};
  const mapped: Record<string, unknown> = {};
  if (typeof raw['id'] === 'string') {
    mapped['id'] = raw['id'];
  }
  for (const [k, v] of Object.entries(fieldsObj)) {
    const propName = reverseFields.get(k) ?? k;
    mapped[propName] = v;
  }
  return mapped;
}

function mapEntityInputToFieldIds(
  input: Readonly<Record<string, unknown>>,
  binding: RemoteEntityBinding
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'id' || v === undefined) continue;
    const fieldId = binding.fields[k] ?? k;
    out[fieldId] = v;
  }
  return out;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(unwrapLinkLabel(a) ?? a).localeCompare(String(unwrapLinkLabel(b) ?? b));
}

function matchesFilterOp(actual: unknown, operator: string, expected: unknown): boolean {
  const left = unwrapScalarVal(actual);
  switch (operator) {
    case 'eq':
    case 'is':
    case 'equals':
      return (
        left === expected ||
        unwrapLinkVal(actual) === expected ||
        unwrapLinkLabel(actual) === expected
      );
    case 'neq':
    case 'isNot':
      return (
        left !== expected &&
        unwrapLinkVal(actual) !== expected &&
        unwrapLinkLabel(actual) !== expected
      );
    case 'gt':
    case 'isGreater':
      return Number(left) > Number(expected);
    case 'gte':
    case 'isGreaterEqual':
      return Number(left) >= Number(expected);
    case 'lt':
    case 'isLess':
      return Number(left) < Number(expected);
    case 'lte':
    case 'isLessEqual':
      return Number(left) <= Number(expected);
    case 'in':
    case 'isAnyOf': {
      const list = Array.isArray(expected) ? expected : [expected];
      const linkVal = unwrapLinkVal(actual);
      return Array.isArray(linkVal)
        ? linkVal.some((item) => list.includes(item))
        : list.includes(left) || list.includes(linkVal) || list.includes(unwrapLinkLabel(actual));
    }
    case 'isNoneOf': {
      const list = Array.isArray(expected) ? expected : [expected];
      const linkVal = unwrapLinkVal(actual);
      return Array.isArray(linkVal)
        ? !linkVal.some((item) => list.includes(item))
        : !list.includes(left) &&
            !list.includes(linkVal) &&
            !list.includes(unwrapLinkLabel(actual));
    }
    case 'contains':
    case 'includes':
      return String(unwrapLinkLabel(actual) ?? left ?? '')
        .toLowerCase()
        .includes(String(expected ?? '').toLowerCase());
    case 'doesNotContain':
      return !String(unwrapLinkLabel(actual) ?? left ?? '')
        .toLowerCase()
        .includes(String(expected ?? '').toLowerCase());
    case 'isSet':
    case 'isNotEmpty':
      return actual !== null && actual !== undefined && actual !== '';
    case 'isNotSet':
    case 'isEmpty':
      return actual === null || actual === undefined || actual === '';
    default:
      return true;
  }
}

function evaluateSimpleOperator(actual: unknown, operator: string, expected: unknown): boolean {
  return matchesFilterOp(actual, operator, expected);
}

const ISO_INVARIANT_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const INVARIANT_ORDERING_OPS = new Set(['gt', 'gte', 'lt', 'lte']);

function tryParseInvariantDateMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? undefined : ms;
  }
  if (typeof value === 'string' && ISO_INVARIANT_DATE_RE.test(value.trim())) {
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

function applyInvariantCompareOp(
  op: RemoteInvariantCompareRule['op'],
  a: number | string,
  b: number | string
): boolean {
  switch (op) {
    case 'eq':
      return a === b;
    case 'neq':
      return a !== b;
    case 'gt':
      return a > b;
    case 'gte':
      return a >= b;
    case 'lt':
      return a < b;
    case 'lte':
      return a <= b;
  }
}

function evaluateBridgeNullishCompare(
  rule: RemoteInvariantCompareRule,
  a: unknown,
  b: unknown
): boolean {
  if (rule.nullBehavior === 'fail') return false;
  if (rule.nullBehavior === 'skip' || INVARIANT_ORDERING_OPS.has(rule.op)) return true;
  return rule.op === 'eq' ? a === b : a !== b;
}

function evaluateBridgeCompareRule(
  rule: RemoteInvariantCompareRule,
  record: Readonly<Record<string, unknown>>
): boolean {
  const a = record[rule.fieldA];
  const b = record[rule.fieldB];
  if (a === null || a === undefined || b === null || b === undefined) {
    return evaluateBridgeNullishCompare(rule, a, b);
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return !Number.isNaN(a) && !Number.isNaN(b) && applyInvariantCompareOp(rule.op, a, b);
  }
  const aMs = tryParseInvariantDateMs(a);
  const bMs = tryParseInvariantDateMs(b);
  if (aMs !== undefined && bMs !== undefined) return applyInvariantCompareOp(rule.op, aMs, bMs);
  if (typeof a === 'string' && typeof b === 'string') return applyInvariantCompareOp(rule.op, a, b);
  return rule.op === 'eq' ? a === b : rule.op === 'neq' ? a !== b : false;
}

function collectEntityInvariants(
  config: RemoteTeableBridgeConfig,
  entityName: string
): ReadonlyArray<RemoteInvariantMeta> {
  const byEntity = config.entityInvariants?.[entityName] ?? [];
  const flat = (config.invariants ?? []).filter((inv) => !inv.entity || inv.entity === entityName);
  if (byEntity.length === 0) return flat;
  if (flat.length === 0) return byEntity;
  return [...byEntity, ...flat];
}

function assertBridgeEntityInvariantsEffect(
  config: RemoteTeableBridgeConfig,
  entityName: string,
  candidate: DomainRecord,
  recordId?: string
): Effect.Effect<void, InvariantViolationError> {
  const invariants = collectEntityInvariants(config, entityName);
  if (invariants.length === 0) return Effect.void;
  for (const inv of invariants) {
    const ok = inv.check
      ? inv.check(candidate)
      : inv.compare
        ? evaluateBridgeCompareRule(inv.compare, candidate)
        : inv.field
          ? evaluateSimpleOperator(candidate[inv.field], inv.operator ?? 'is', inv.value)
          : true;
    if (!ok) {
      return Effect.fail(
        new InvariantViolationError({
          rejectionTag: inv.rejectionTag,
          entity: entityName,
          recordId,
          message: inv.message ?? `Invariant "${inv.name ?? 'rule'}" failed on ${entityName}`,
        })
      );
    }
  }
  return Effect.void;
}

function resolveFilterParamValue(
  value: unknown,
  params: Readonly<Record<string, unknown>> | undefined
): { readonly resolved: unknown; readonly missing: boolean } {
  if (isRec(value)) {
    if (value['type'] === 'parameter' && typeof value['name'] === 'string') {
      const val = params?.[value['name']];
      return { resolved: val, missing: val === undefined || val === null || val === '' };
    }
    if (typeof value['param'] === 'string') {
      const val = params?.[value['param']];
      return { resolved: val, missing: val === undefined || val === null || val === '' };
    }
  }
  return { resolved: value, missing: false };
}

function matchesQueryFilterNode(
  row: DomainRecord,
  node: unknown,
  params: Readonly<Record<string, unknown>> | undefined,
  fieldById: ReadonlyMap<string, string>
): boolean {
  if (!isRec(node)) return true;
  if ('conjunction' in node && Array.isArray(node['items'])) {
    const items = node['items'];
    return node['conjunction'] === 'or'
      ? items.some((item) => matchesQueryFilterNode(row, item, params, fieldById))
      : items.every((item) => matchesQueryFilterNode(row, item, params, fieldById));
  }
  if (typeof node['relation'] === 'string') {
    const relVal = row[node['relation']];
    return relVal !== null && relVal !== undefined && (!Array.isArray(relVal) || relVal.length > 0);
  }
  const rawField = readStr(node, 'field');
  const rawFieldId = readStr(node, 'fieldId');
  const propName = rawField ?? (rawFieldId ? (fieldById.get(rawFieldId) ?? rawFieldId) : undefined);
  if (!propName) return true;
  const { resolved, missing } = resolveFilterParamValue(node['value'], params);
  if (node['optional'] === true && missing) return true;
  const op = readStr(node, 'operator') ?? 'is';
  return matchesFilterOp(row[propName], op, resolved);
}

function executeInMemoryQueryPlan(
  rows: ReadonlyArray<DomainRecord>,
  meta: RemoteQueryMeta | undefined,
  params: Readonly<Record<string, unknown>> | undefined,
  binding: RemoteEntityBinding | undefined,
  defaultLimit: number
): ReadonlyArray<DomainRecord> {
  const fieldById = new Map<string, string>();
  if (binding) {
    for (const [name, fid] of Object.entries(binding.fields)) {
      fieldById.set(fid, name);
    }
  }

  let filtered = [...rows];
  if (meta?.filter) {
    filtered = filtered.filter((row) =>
      matchesQueryFilterNode(row, meta.filter, params, fieldById)
    );
  }
  if (meta?.filters && meta.filters.length > 0) {
    filtered = filtered.filter((row) =>
      meta.filters!.every((f) => {
        const propName =
          f.field ?? (f.fieldId ? (fieldById.get(f.fieldId) ?? f.fieldId) : undefined);
        if (!propName) return true;
        const { resolved } = resolveFilterParamValue(f.value, params);
        return matchesFilterOp(row[propName], f.operator ?? 'is', resolved);
      })
    );
  }

  if (meta?.sort && meta.sort.length > 0) {
    filtered.sort((a, b) => {
      for (const s of meta.sort!) {
        const propName =
          s.field ?? (s.fieldId ? (fieldById.get(s.fieldId) ?? s.fieldId) : undefined);
        if (!propName) continue;
        const cmp = compareValues(a[propName], b[propName]);
        if (cmp !== 0) {
          const dir = s.order ?? s.direction ?? 'asc';
          return dir === 'desc' ? -cmp : cmp;
        }
      }
      return 0;
    });
  }

  if (meta?.kind === 'aggregate') {
    const rawGroupBy = meta.groupBy ?? [];
    const resolvedGroups: Array<{ readonly src: string; readonly out: string }> = [];
    for (const g of rawGroupBy) {
      if (typeof g === 'string') {
        resolvedGroups.push({ src: g, out: g });
      } else {
        const src = g.field ?? (g.fieldId ? (fieldById.get(g.fieldId) ?? g.fieldId) : undefined);
        const out = g.alias ?? src;
        if (src && out) resolvedGroups.push({ src, out });
      }
    }
    const metrics = meta.metrics ?? meta.aggregates ?? [{ name: 'count', op: 'count' }];
    const buckets = new Map<string, Array<DomainRecord>>();
    if (resolvedGroups.length === 0) {
      buckets.set('__all__', filtered);
    } else {
      for (const row of filtered) {
        const keyParts = resolvedGroups.map((g) =>
          String(unwrapLinkLabel(row[g.src]) ?? row[g.src] ?? '')
        );
        const key = JSON.stringify(keyParts);
        const bucket = buckets.get(key) ?? [];
        bucket.push(row);
        buckets.set(key, bucket);
      }
    }
    const aggRows: Array<DomainRecord> = [];
    for (const [, bucketRows] of buckets) {
      const out: Record<string, unknown> = {};
      if (resolvedGroups.length > 0 && bucketRows[0]) {
        for (const g of resolvedGroups) {
          out[g.out] = bucketRows[0][g.src];
        }
      }
      for (const m of metrics) {
        const outKey = m.alias ?? m.name ?? 'count';
        const op = m.op ?? m.statisticFunc ?? 'count';
        const metricRows = m.filter
          ? bucketRows.filter((r) => matchesQueryFilterNode(r, m.filter, params, fieldById))
          : bucketRows;
        const targetField =
          m.field ?? (m.fieldId ? (fieldById.get(m.fieldId) ?? m.fieldId) : undefined);
        if (op === 'count') {
          out[outKey] = metricRows.length;
        } else if (targetField) {
          const nums: Array<number> = [];
          for (const r of metricRows) {
            const v = r[targetField];
            if (typeof v === 'number' && Number.isFinite(v)) nums.push(v);
          }
          if (op === 'sum') out[outKey] = nums.length > 0 ? nums.reduce((acc, n) => acc + n, 0) : 0;
          else if (op === 'avg' || op === 'average') {
            out[outKey] = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
          } else if (op === 'min') out[outKey] = nums.length > 0 ? Math.min(...nums) : null;
          else if (op === 'max') out[outKey] = nums.length > 0 ? Math.max(...nums) : null;
        }
      }
      aggRows.push(out);
    }
    return aggRows;
  }

  const pageLimit = meta?.page ? readNum(meta.page, 'limit') : undefined;
  const pageOffset = meta?.page ? readNum(meta.page, 'offset') : undefined;
  const offset =
    (typeof params?.['offset'] === 'number' ? params['offset'] : undefined) ??
    pageOffset ??
    meta?.offset ??
    0;
  const limit =
    (typeof params?.['limit'] === 'number' ? params['limit'] : undefined) ??
    (typeof params?.['take'] === 'number' ? params['take'] : undefined) ??
    pageLimit ??
    meta?.limit ??
    meta?.take ??
    defaultLimit;
  const sliced = filtered.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(0, limit));

  if (meta?.select && meta.select.length > 0) {
    return sliced.map((row) => {
      const out: Record<string, unknown> = {};
      for (const sel of meta.select!) {
        if (typeof sel === 'string') {
          out[sel] = row[sel];
        } else if (sel.system) {
          const outKey = sel.alias ?? sel.system;
          out[outKey] = row[sel.system];
        } else {
          const srcName =
            sel.field ?? (sel.fieldId ? (fieldById.get(sel.fieldId) ?? sel.fieldId) : undefined);
          const outKey = sel.alias ?? srcName;
          if (srcName && outKey) {
            out[outKey] = row[srcName];
          }
        }
      }
      return out;
    });
  }

  return sliced;
}

function formatSearchableCellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(formatSearchableCellValue).join(' ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function parseOverrideInt(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const parsed = Number(v.trim());
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  return undefined;
}

function parseRecordOverrideKey(
  k: string,
  v: unknown,
  declared: Readonly<Record<string, unknown>>
):
  | { readonly kind: 'limit' | 'offset'; readonly value: number }
  | { readonly kind: 'search'; readonly value: string }
  | null {
  if (k in declared) return null;
  if (k === 'limit') {
    const n = parseOverrideInt(v);
    if (n !== undefined) return { kind: 'limit', value: Math.max(1, Math.min(500, n)) };
  }
  if (k === 'offset') {
    const n = parseOverrideInt(v);
    if (n !== undefined) return { kind: 'offset', value: Math.max(0, n) };
  }
  if (k === 'search' && typeof v === 'string') {
    const trimmed = v.trim();
    if (trimmed.length > 0) return { kind: 'search', value: trimmed.toLowerCase() };
  }
  return null;
}

function extractRecordsQueryOverrides(
  definition: RemoteQueryMeta | Record<string, unknown>,
  rawParams?: Readonly<Record<string, unknown>>
): {
  readonly definition: RemoteQueryMeta | Record<string, unknown>;
  readonly cleanParams: Readonly<Record<string, unknown>> | undefined;
  readonly search?: string;
} {
  if (!rawParams) return { definition, cleanParams: undefined };
  const cleanEntries = Object.entries(rawParams).filter(([, v]) => v !== undefined);
  if (cleanEntries.length === 0) return { definition, cleanParams: undefined };
  if (definition.kind !== 'records') {
    return { definition, cleanParams: Object.fromEntries(cleanEntries) };
  }
  const declared = isRec(definition.parameters) ? definition.parameters : {};
  const nextParams: Record<string, unknown> = {};
  const pageOverrides: Record<string, number> = {};
  let searchOverride: string | undefined;

  for (const [k, v] of cleanEntries) {
    const parsed = parseRecordOverrideKey(k, v, declared);
    if (!parsed) {
      nextParams[k] = v;
    } else if (parsed.kind === 'search') {
      searchOverride = parsed.value;
    } else {
      pageOverrides[parsed.kind] = parsed.value;
    }
  }

  const existingPage = isRec(definition.page) ? definition.page : undefined;
  const nextDefinition =
    Object.keys(pageOverrides).length > 0
      ? Object.assign({}, definition, { page: Object.assign({}, existingPage, pageOverrides) })
      : definition;
  return {
    definition: nextDefinition,
    cleanParams: Object.keys(nextParams).length > 0 ? nextParams : undefined,
    ...(searchOverride !== undefined ? { search: searchOverride } : {}),
  };
}

function filterRowsBySearch(
  rows: ReadonlyArray<DomainRecord>,
  needle: string | undefined
): ReadonlyArray<DomainRecord> {
  if (!needle) return rows;
  return rows.filter((row) =>
    Object.entries(row).some(
      ([k, v]) => k !== 'id' && formatSearchableCellValue(v).toLowerCase().includes(needle)
    )
  );
}

function normalizeQueryRow(
  row: DomainRecord,
  linkAliases: ReadonlyArray<string>,
  scalarAliases: ReadonlyArray<string>
): DomainRecord {
  const rec: Record<string, unknown> = Object.assign({}, row);
  for (const alias of linkAliases) {
    if (alias in rec && rec[alias] !== undefined) {
      const label = unwrapLinkLabel(rec[alias]);
      if (label !== undefined && !(`${alias}Label` in rec)) {
        rec[`${alias}Label`] = label;
      }
      rec[alias] = unwrapLinkVal(rec[alias]);
    }
  }
  for (const alias of scalarAliases) {
    if (alias in rec && rec[alias] !== undefined) {
      rec[alias] = unwrapScalarVal(rec[alias]);
    }
  }
  return rec;
}

function redactRowHiddenFields(row: DomainRecord, hiddenFields: ReadonlySet<string>): DomainRecord {
  if (hiddenFields.size === 0) return row;
  const out: Record<string, unknown> = Object.assign({}, row);
  for (const key of hiddenFields) {
    delete out[key];
  }
  return out;
}

function normalizeQueryRows(
  rows: ReadonlyArray<DomainRecord>,
  linkAliases: ReadonlyArray<string>,
  scalarAliases: ReadonlyArray<string>,
  hiddenFields: ReadonlySet<string>
): ReadonlyArray<DomainRecord> {
  if (linkAliases.length === 0 && scalarAliases.length === 0 && hiddenFields.size === 0) {
    return rows;
  }
  return rows.map((row) => {
    const normalized =
      linkAliases.length === 0 && scalarAliases.length === 0
        ? row
        : normalizeQueryRow(row, linkAliases, scalarAliases);
    return redactRowHiddenFields(normalized, hiddenFields);
  });
}

function buildQueryFilterItem(
  entBinding: RemoteEntityBinding | undefined,
  pred: EvaluatedAuthzScopePredicate
): Effect.Effect<Record<string, unknown>, DomainAccessError> {
  const fieldId = entBinding?.fields[pred.field];
  if (!fieldId) {
    return Effect.fail(
      new DomainAccessError(
        'Forbidden',
        `Missing bound field '${pred.field}' for AuthZ record scope`
      )
    );
  }
  return Effect.succeed({
    fieldId,
    operator: pred.operator,
    value: pred.value ?? null,
  });
}

function applyAuthzFilterToQueryDefinition(params: {
  readonly definition: RemoteQueryMeta | Record<string, unknown>;
  readonly fromEntity: string | undefined;
  readonly entities: Readonly<Record<string, RemoteEntityBinding>>;
  readonly scopes: ReadonlyArray<EvaluatedAuthzScopeEntry>;
}): Effect.Effect<RemoteQueryMeta | Record<string, unknown>, DomainAccessError> {
  return Effect.gen(function* () {
    const { definition, fromEntity, entities, scopes } = params;
    const scopeFilters: Array<Record<string, unknown>> = [];
    for (const scope of scopes) {
      if (scope.predicates.length === 0) continue;
      const entityName = scope.entity ?? fromEntity;
      const entBinding = entityName ? entities[entityName] : undefined;
      const items: Array<Record<string, unknown>> = [];
      for (const pred of scope.predicates) {
        items.push(yield* buildQueryFilterItem(entBinding, pred));
      }
      scopeFilters.push(
        items.length === 1 && items[0] ? items[0] : { conjunction: scope.conjunction, items }
      );
    }
    if (scopeFilters.length === 0) return definition;
    const rawFilter = 'filter' in definition ? definition.filter : undefined;
    const existingFilter = isRec(rawFilter) ? rawFilter : undefined;
    const combinedFilter = existingFilter
      ? { conjunction: 'and', items: [existingFilter, ...scopeFilters] }
      : scopeFilters.length === 1 && scopeFilters[0]
        ? scopeFilters[0]
        : { conjunction: 'and', items: scopeFilters };
    return Object.assign({}, definition, { filter: combinedFilter });
  });
}

function getQueryGuard(
  config: RemoteTeableBridgeConfig,
  queryName: string,
  meta: RemoteQueryMeta | undefined
): AuthGuardMeta | undefined {
  return meta?.authzGuard ?? config.queryAuthGuards?.[queryName] ?? config.queryGuards?.[queryName];
}

function getCommandGuard(
  config: RemoteTeableBridgeConfig,
  commandName: string,
  meta: RemoteCommandMeta | undefined
): AuthGuardMeta | undefined {
  return (
    meta?.authzGuard ??
    config.commandAuthGuards?.[commandName] ??
    config.commandGuards?.[commandName]
  );
}

function resolveEntityBindingForQuery(
  config: RemoteTeableBridgeConfig,
  queryName: string,
  meta: RemoteQueryMeta | undefined
): { readonly entityName?: string; readonly binding?: RemoteEntityBinding } {
  const mappedEntity = meta?.entity ?? config.queryEntities?.[queryName];
  if (mappedEntity && config.entities[mappedEntity]) {
    return { entityName: mappedEntity, binding: config.entities[mappedEntity] };
  }
  if (meta?.tableId) {
    for (const [entName, b] of Object.entries(config.entities)) {
      if (b.tableId === meta.tableId) {
        return { entityName: entName, binding: b };
      }
    }
  }
  return {};
}

function checkAuthzScopesForRecord(
  config: RemoteTeableBridgeConfig,
  entityName: string,
  actor: DomainSession | null,
  record: DomainRecord
): Effect.Effect<void, DomainAccessError> {
  const scopes = config.authzScopes?.[entityName];
  if (!scopes || scopes.length === 0) return Effect.void;
  if (!actor) {
    return Effect.fail(new DomainAccessError('Unauthorized', 'Authentication required'));
  }
  for (const scope of scopes) {
    const actorVal =
      scope.actorSource === 'email'
        ? actor.email
        : scope.actorSource === 'profileField' && scope.actorField && actor.profile
          ? actor.profile[scope.actorField]
          : actor.userId;
    const recordVal = record[scope.field];
    const matches =
      typeof recordVal === 'string'
        ? recordVal === actorVal
        : Array.isArray(recordVal)
          ? recordVal.some((v) =>
              isRec(v) ? v['id'] === actorVal || v['email'] === actorVal : v === actorVal
            )
          : isRec(recordVal)
            ? recordVal['id'] === actorVal || recordVal['email'] === actorVal
            : false;
    if (!matches) {
      return Effect.fail(
        new DomainAccessError('Forbidden', `Record scope denied on ${entityName}.${scope.field}`)
      );
    }
  }
  return Effect.void;
}

function fetchEntityRecordsEffect(
  config: RemoteTeableBridgeConfig,
  endpoint: string,
  token: string | undefined,
  binding: RemoteEntityBinding,
  take = 1000,
  sessionToken?: string,
  options?: DomainEntityListOptions
): Effect.Effect<ReadonlyArray<DomainRecord>, HttpStatusError | DomainOperationError> {
  const fetchImpl = resolveFetchImpl(config);
  const params = new URLSearchParams();
  params.set('fieldKeyType', 'id');
  params.set('take', String(take));
  const fieldId = (field: string) => binding.fields[field] ?? field;
  if (options?.where?.length)
    params.set(
      'filter',
      JSON.stringify({
        conjunction: options.conjunction ?? 'and',
        filterSet: options.where.map((p) => ({
          fieldId: fieldId(p.field),
          operator: p.operator,
          value: p.value ?? null,
        })),
      })
    );
  if (options?.sort?.length)
    params.set(
      'orderBy',
      JSON.stringify(options.sort.map((s) => ({ fieldId: fieldId(s.field), order: s.order })))
    );
  if (options?.offset) params.set('skip', String(options.offset));
  const url =
    endpoint + '/api/table/' + encodeURIComponent(binding.tableId) + '/record?' + params.toString();
  return fetchJsonEffect(fetchImpl, url, {
    method: 'GET',
    headers: buildRemoteHeaders({ token, sessionToken, json: false }),
  }).pipe(
    Effect.map((raw) => {
      if (!isRec(raw) || !Array.isArray(raw['records'])) return [];
      return raw['records'].filter(isRec).map((rec) => mapRawRecordToEntity(rec, binding));
    })
  );
}

function fetchSingleRecordEffect(
  config: RemoteTeableBridgeConfig,
  endpoint: string,
  token: string | undefined,
  binding: RemoteEntityBinding,
  recordId: string,
  sessionToken?: string
): Effect.Effect<DomainRecord, HttpStatusError | DomainOperationError> {
  const fetchImpl = resolveFetchImpl(config);
  const url = `${endpoint}/api/table/${encodeURIComponent(binding.tableId)}/record/${encodeURIComponent(recordId)}?fieldKeyType=id`;
  return fetchJsonEffect(fetchImpl, url, {
    method: 'GET',
    headers: buildRemoteHeaders({ token, sessionToken, json: false }),
  }).pipe(Effect.map((raw) => (isRec(raw) ? mapRawRecordToEntity(raw, binding) : {})));
}

// ---------------------------------------------------------------------------
// 5. Public Pure List Helper & Repository Layer Builder
// ---------------------------------------------------------------------------

export async function listRemoteEntityRecords(
  config: RemoteTeableBridgeConfig,
  entityName: string,
  options?: DomainEntityListOptions
): Promise<ReadonlyArray<DomainRecord>> {
  const binding = config.entities[entityName];
  if (!binding) {
    throw new RemoteBridgeConfigError(`Unknown entity binding "${entityName}"`);
  }
  const eff = Effect.gen(function* () {
    const endpoint = yield* resolveEndpoint(config);
    const sessionToken = config.getSessionToken
      ? yield* Effect.tryPromise({
          try: () => config.getSessionToken!(),
          catch: () => undefined,
        }).pipe(Effect.catch(() => Effect.succeed(undefined)))
      : undefined;
    const token = resolveStaticToken(config);
    return yield* fetchEntityRecordsEffect(
      config,
      endpoint,
      token,
      binding,
      options?.take ?? options?.limit ?? config.defaultLimit ?? 1000,
      sessionToken,
      options
    );
  });
  const exit = await Effect.runPromiseExit(eff);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const errOpt = Cause.findErrorOption(exit.cause);
  throw Option.isSome(errOpt) ? errOpt.value : Cause.squash(exit.cause);
}

function buildRepositoryShapeWithCache(
  config: RemoteTeableBridgeConfig,
  fallbackCacheRef: Ref.Ref<Map<string, number>>
): DomainRepositoryShape {
  const fetchImpl = resolveFetchImpl(config);
  const allQueries = config.queries ?? config.queryDefinitions ?? {};
  const defaultLimit = config.defaultLimit ?? 1000;

  const resolveActiveAuth = (
    actorOverride?: DomainSession | null
  ): Effect.Effect<
    { readonly actor: DomainSession | null; readonly sessionToken: string | undefined },
    DomainAccessError
  > =>
    Effect.gen(function* () {
      const authOpt = yield* Effect.serviceOption(DomainAuthService);
      let sessionToken: string | undefined;
      if (Option.isSome(authOpt)) {
        sessionToken = yield* authOpt.value.resolveSessionToken();
      } else if (config.getSessionToken) {
        sessionToken = yield* Effect.tryPromise({
          try: () => config.getSessionToken!(),
          catch: () => undefined,
        }).pipe(Effect.catch(() => Effect.succeed(undefined)));
      }
      if (actorOverride !== undefined) {
        return { actor: actorOverride, sessionToken };
      }
      if (Option.isSome(authOpt)) {
        const actor = yield* authOpt.value.resolveSession();
        return { actor, sessionToken };
      }
      if (config.getSession) {
        const actor = yield* Effect.tryPromise({
          try: () => config.getSession!(),
          catch: (err) =>
            err instanceof DomainAccessError
              ? err
              : new DomainAccessError(
                  'Unauthorized',
                  err instanceof Error ? err.message : 'Unauthorized'
                ),
        });
        return { actor, sessionToken };
      }
      return { actor: null, sessionToken };
    });

  const executeQuery = (
    queryName: string,
    params?: Readonly<Record<string, unknown>>,
    actorOverride?: DomainSession | null
  ): Effect.Effect<ReadonlyArray<DomainRecord>, DomainRuntimeError> =>
    Effect.gen(function* () {
      const endpoint = yield* resolveEndpoint(config);
      const queryMeta = allQueries[queryName];
      const { entityName, binding } = resolveEntityBindingForQuery(config, queryName, queryMeta);
      const queryGuard = getQueryGuard(config, queryName, queryMeta);
      const isPublicQuery =
        queryGuard?.mode === 'public' ||
        (config.publicQueries?.includes(queryName) ?? false) ||
        (!queryGuard && !config.hasAuth);

      const { actor, sessionToken } = yield* resolveActiveAuth(actorOverride);
      let hiddenFields: ReadonlySet<string> = new Set();
      let relevantScopes: ReadonlyArray<EvaluatedAuthzScopeEntry> = [];
      if (queryGuard && queryGuard.mode !== 'public' && !isPlatformAuthDisabled()) {
        if (!actor) {
          return yield* Effect.fail(
            new DomainAccessError('Unauthorized', 'Authentication required')
          );
        }
      }
      if (queryGuard && actor) {
        const authz = evaluateDomainAuthz(actor, queryGuard);
        if (queryGuard.mode !== 'public' && !authz.allowed && !isPlatformAuthDisabled()) {
          return yield* Effect.fail(
            new DomainAccessError('Forbidden', authz.reason ?? 'Forbidden')
          );
        }
        hiddenFields = authz.hiddenFields;
        relevantScopes = authz.recordScopes.filter(
          (s) => !entityName || !s.entity || s.entity === entityName
        );
        if (relevantScopes.some((s) => !s.satisfied)) {
          return [];
        }
      }

      const linkAliases = config.queryLinkAliases?.[queryName] ?? [];
      const scalarAliases = config.queryScalarComputedAliases?.[queryName] ?? [];

      const token = resolveStaticToken(config);
      const canUseAnonFallback =
        (isPublicQuery || isPlatformAuthDisabled()) &&
        !isOpaqueAppSessionToken(sessionToken) &&
        !sessionToken &&
        config.allowAnonymousV2QueryFallback !== false &&
        Boolean(binding ?? queryMeta?.tableId);

      const cacheMap = yield* Ref.get(fallbackCacheRef);
      const cachedUntil = cacheMap.get(endpoint);
      const hasFreshFallbackCache =
        canUseAnonFallback && cachedUntil !== undefined && cachedUntil > Date.now();

      const targetBinding: RemoteEntityBinding | undefined =
        binding ?? (queryMeta?.tableId ? { tableId: queryMeta.tableId, fields: {} } : undefined);

      const runV1Fallback = (): Effect.Effect<ReadonlyArray<DomainRecord>, DomainRuntimeError> =>
        Effect.gen(function* () {
          if (!targetBinding) {
            return yield* Effect.fail(
              new RemoteBridgeConfigError(`Missing tableId/binding for query "${queryName}"`)
            );
          }
          const rawRows = yield* fetchEntityRecordsEffect(
            config,
            endpoint,
            token,
            targetBinding,
            defaultLimit,
            sessionToken
          );
          const scopedRows: Array<DomainRecord> = [];
          for (const row of rawRows) {
            if (queryGuard && actor) {
              const authz = evaluateDomainAuthz(actor, queryGuard, row);
              if (!authz.allowed) continue;
            }
            if (entityName && config.authzScopes?.[entityName] && actor) {
              const exitScope = yield* Effect.exit(
                checkAuthzScopesForRecord(config, entityName, actor, row)
              );
              if (Exit.isFailure(exitScope)) continue;
            }
            scopedRows.push(row);
          }
          return executeInMemoryQueryPlan(
            scopedRows,
            queryMeta,
            params,
            targetBinding,
            defaultLimit
          );
        });

      const v2BaseDef: RemoteQueryMeta | Record<string, unknown> = queryMeta ?? { queryName };
      const overrides = extractRecordsQueryOverrides(v2BaseDef, params);
      const effectiveDefinition =
        relevantScopes.length > 0
          ? yield* applyAuthzFilterToQueryDefinition({
              definition: overrides.definition,
              fromEntity: entityName,
              entities: config.entities,
              scopes: relevantScopes,
            })
          : overrides.definition;

      if (hasFreshFallbackCache) {
        const rows = yield* runV1Fallback();
        return filterRowsBySearch(
          normalizeQueryRows(rows, linkAliases, scalarAliases, hiddenFields),
          overrides.search
        );
      }

      const v2Url = `${endpoint}/api/v2/queries/execute`;
      const v2Body: Record<string, unknown> = {
        definition: effectiveDefinition,
        ...(overrides.cleanParams && Object.keys(overrides.cleanParams).length > 0
          ? { parameters: overrides.cleanParams }
          : {}),
        ...(config.baseId ? { baseId: config.baseId } : {}),
      };
      const v2Exit = yield* Effect.exit(
        fetchJsonEffect(fetchImpl, v2Url, {
          method: 'POST',
          headers: buildRemoteHeaders({ token, sessionToken }),
          body: JSON.stringify(v2Body),
        })
      );

      if (Exit.isSuccess(v2Exit)) {
        const resObj = isRec(v2Exit.value) ? v2Exit.value : {};
        if (resObj['ok'] === false) {
          const errObj = isRec(resObj['error']) ? resObj['error'] : resObj;
          const norm = normalizeDomainError(
            readStr(errObj, 'message') ? { error: errObj } : { message: 'Query failed' },
            'QueryFailed'
          );
          return yield* Effect.fail(
            new DomainOperationError({
              tag: norm._tag,
              code: norm.code,
              category: norm.category,
              httpStatus: norm.httpStatus,
              retryable: norm.retryable,
              message: norm.message,
            })
          );
        }
        const dataObj = isRec(resObj['data']) ? resObj['data'] : undefined;
        const rawRows =
          dataObj && Array.isArray(dataObj['rows'])
            ? dataObj['rows']
            : Array.isArray(resObj['rows'])
              ? resObj['rows']
              : Array.isArray(resObj['data'])
                ? resObj['data']
                : [];
        return filterRowsBySearch(
          normalizeQueryRows(rawRows.filter(isRec), linkAliases, scalarAliases, hiddenFields),
          overrides.search
        );
      }

      const errOpt = Cause.findErrorOption(v2Exit.cause);
      const err = Option.isSome(errOpt) ? errOpt.value : Cause.squash(v2Exit.cause);
      const status = err instanceof HttpStatusError ? err.status : undefined;

      if (canUseAnonFallback && (status === 401 || status === 404)) {
        yield* Ref.update(fallbackCacheRef, (prev) => {
          const next = new Map(prev);
          next.set(endpoint, Date.now() + ANONYMOUS_V2_FALLBACK_TTL_MS);
          return next;
        });
        const fallbackRows = yield* runV1Fallback();
        return filterRowsBySearch(
          normalizeQueryRows(fallbackRows, linkAliases, scalarAliases, hiddenFields),
          overrides.search
        );
      }

      return yield* Effect.fail(
        err instanceof HttpStatusError || err instanceof DomainOperationError
          ? err
          : new DomainOperationError({
              tag: 'QueryFailed',
              message: err instanceof Error ? err.message : 'Query execution failed',
            })
      );
    });

  const executeCommand = (
    commandName: string,
    input: Readonly<Record<string, unknown>>,
    actor: DomainSession | null,
    cmdMeta = config.commands[commandName]
  ): Effect.Effect<DomainCommandOutput, DomainRuntimeError> =>
    Effect.gen(function* () {
      const endpoint = yield* resolveEndpoint(config);
      if (!cmdMeta) {
        return yield* Effect.fail(new RemoteBridgeConfigError(`Unknown command "${commandName}"`));
      }
      if (cmdMeta.requiresDecideHandler)
        return yield* Effect.fail(
          new RemoteBridgeConfigError(
            'Command ' +
              commandName +
              ' requires its decide handler. Generate with domainImportPath or provide a custom command handler.'
          )
        );
      const entityName = cmdMeta.targetEntity;
      const binding = entityName ? config.entities[entityName] : undefined;
      if (!entityName || !binding) {
        return yield* Effect.fail(
          new RemoteBridgeConfigError(
            `Missing entity binding for command "${commandName}" (${entityName ?? 'unknown'})`
          )
        );
      }

      const { sessionToken } = yield* resolveActiveAuth(actor);
      const token = resolveStaticToken(config);
      const cmdGuard = getCommandGuard(config, commandName, cmdMeta);
      if (cmdGuard && cmdGuard.mode !== 'public') {
        if (!actor) {
          return yield* Effect.fail(
            new DomainAccessError('Unauthorized', 'Authentication required')
          );
        }
        const preAuthz = evaluateDomainAuthz(actor, cmdGuard);
        if (!preAuthz.allowed) {
          return yield* Effect.fail(
            new DomainAccessError('Forbidden', preAuthz.reason ?? 'Forbidden')
          );
        }
      }

      const kind = cmdMeta.kind ?? 'custom';
      const rawId = typeof input['id'] === 'string' ? input['id'] : undefined;
      const guardPredicates: ReadonlyArray<RemoteGuardPredicate> = Array.isArray(cmdMeta.guard)
        ? cmdMeta.guard
        : cmdMeta.guard
          ? [cmdMeta.guard]
          : [];
      const hasBusinessGuard = guardPredicates.length > 0;
      const hasTransition = Boolean(cmdMeta.transition) || kind === 'transition';
      const entityInvs = collectEntityInvariants(config, entityName);
      const patchedInput: DomainRecord = Object.assign({}, cmdMeta.patch, cmdMeta.defaults, input);
      const needsCurrentForInvariants =
        kind !== 'create' &&
        kind !== 'delete' &&
        entityInvs.some((inv) => {
          if (inv.check) return true;
          if (inv.compare) {
            return !(inv.compare.fieldA in patchedInput) || !(inv.compare.fieldB in patchedInput);
          }
          if (inv.fields && inv.fields.some((f) => !(f in patchedInput))) return true;
          if (inv.field && !(inv.field in patchedInput)) return true;
          return false;
        });
      const hasCmdAuthz = Boolean(
        cmdGuard && (cmdGuard.mode !== 'public' || Boolean(cmdGuard.policies?.length))
      );
      const hasScopes = Boolean(config.authzScopes?.[entityName]?.length);
      let existingRecord: DomainRecord | undefined;

      if (kind === 'create') {
        if (cmdGuard && actor) {
          const recAuthz = evaluateDomainAuthz(actor, cmdGuard, patchedInput);
          if (!recAuthz.allowed) {
            return yield* Effect.fail(
              new DomainAccessError('Forbidden', recAuthz.reason ?? 'Forbidden')
            );
          }
        }
        if (hasScopes) {
          yield* checkAuthzScopesForRecord(config, entityName, actor, patchedInput);
        }
      } else if (
        rawId &&
        (hasBusinessGuard || hasTransition || hasCmdAuthz || hasScopes || needsCurrentForInvariants)
      ) {
        existingRecord = yield* fetchSingleRecordEffect(
          config,
          endpoint,
          token,
          binding,
          rawId,
          sessionToken
        );
        if (cmdGuard && actor) {
          const recAuthz = evaluateDomainAuthz(actor, cmdGuard, existingRecord);
          if (!recAuthz.allowed) {
            return yield* Effect.fail(
              new DomainAccessError('Forbidden', recAuthz.reason ?? 'Forbidden')
            );
          }
        }
        yield* checkAuthzScopesForRecord(config, entityName, actor, existingRecord);
      }

      if (hasTransition) {
        const stateField = cmdMeta.transition?.field ?? cmdMeta.stateField ?? 'status';
        const fromSpec = cmdMeta.transition?.from ?? cmdMeta.from;
        const toState = cmdMeta.transition?.to ?? cmdMeta.to ?? '';
        const currentVal = existingRecord ? existingRecord[stateField] : undefined;
        const currentStr =
          currentVal !== undefined && currentVal !== null ? String(currentVal) : '';
        if (fromSpec !== undefined) {
          const allowedFrom = Array.isArray(fromSpec) ? fromSpec : [fromSpec];
          if (!allowedFrom.includes(currentStr)) {
            return yield* Effect.fail(
              new InvalidTransitionError({
                command: commandName,
                entity: entityName,
                recordId: rawId,
                field: stateField,
                current: currentStr,
                from: allowedFrom.join(' | '),
                to: toState,
              })
            );
          }
        }
      }

      if (hasBusinessGuard) {
        const guardTarget: DomainRecord = existingRecord ?? patchedInput;
        for (const pred of guardPredicates) {
          const field = pred.field;
          const operator = pred.operator ?? 'is';
          if (field && !evaluateSimpleOperator(guardTarget[field], operator, pred.value)) {
            return yield* Effect.fail(
              new GuardRejectedError({
                rejectionTag: pred.rejectionTag ?? cmdMeta.rejectionTag ?? cmdMeta.rejects?.[0],
                command: commandName,
                entity: entityName,
                recordId: rawId,
                message:
                  pred.message ??
                  `Command "${commandName}" guard rejected on ${entityName}.${field}`,
              })
            );
          }
        }
      }

      if (kind !== 'delete' && entityInvs.length > 0) {
        const candidate: DomainRecord = Object.assign({}, existingRecord, patchedInput);
        yield* assertBridgeEntityInvariantsEffect(config, entityName, candidate, rawId);
      }

      let output: DomainCommandOutput;
      if (kind === 'delete') {
        if (!rawId) {
          return yield* Effect.fail(
            new RemoteBridgeConfigError(`Command "${commandName}" requires "id"`)
          );
        }
        const url = `${endpoint}/api/table/${encodeURIComponent(binding.tableId)}/record/${encodeURIComponent(rawId)}`;
        yield* fetchJsonEffect(fetchImpl, url, {
          method: 'DELETE',
          headers: buildRemoteHeaders({ token, sessionToken, json: false }),
        });
        output = { id: rawId, deleted: true };
      } else if (kind === 'create') {
        const idempField = config.entityIdempotencyKeys?.[entityName];
        if (idempField && patchedInput[idempField] !== undefined) {
          const existingList = yield* fetchEntityRecordsEffect(
            config,
            endpoint,
            token,
            binding,
            defaultLimit,
            sessionToken
          );
          const dup = existingList.find((row) => row[idempField] === patchedInput[idempField]);
          if (dup) {
            return dup;
          }
        }
        const payloadFields = mapEntityInputToFieldIds(patchedInput, binding);
        const url = `${endpoint}/api/table/${encodeURIComponent(binding.tableId)}/record`;
        const createdRaw = yield* fetchJsonEffect(fetchImpl, url, {
          method: 'POST',
          headers: buildRemoteHeaders({ token, sessionToken }),
          body: JSON.stringify({
            fieldKeyType: 'id',
            typecast: true,
            records: [{ fields: payloadFields }],
          }),
        });
        const recObj =
          isRec(createdRaw) &&
          Array.isArray(createdRaw['records']) &&
          isRec(createdRaw['records'][0])
            ? createdRaw['records'][0]
            : isRec(createdRaw)
              ? createdRaw
              : {};
        output = mapRawRecordToEntity(recObj, binding);
      } else {
        if (!rawId) {
          return yield* Effect.fail(
            new RemoteBridgeConfigError(`Command "${commandName}" requires "id"`)
          );
        }
        const patchObj: Record<string, unknown> = Object.assign({}, patchedInput);
        if (hasTransition) {
          const stateField = cmdMeta.transition?.field ?? cmdMeta.stateField ?? 'status';
          const toState = cmdMeta.transition?.to ?? cmdMeta.to;
          if (toState !== undefined) {
            patchObj[stateField] = toState;
          }
        }
        const payloadFields = mapEntityInputToFieldIds(patchObj, binding);
        const url = `${endpoint}/api/table/${encodeURIComponent(binding.tableId)}/record/${encodeURIComponent(rawId)}`;
        const updatedRaw = yield* fetchJsonEffect(fetchImpl, url, {
          method: 'PATCH',
          headers: buildRemoteHeaders({ token, sessionToken }),
          body: JSON.stringify({
            fieldKeyType: 'id',
            typecast: true,
            record: { fields: payloadFields },
          }),
        });
        output = isRec(updatedRaw) ? mapRawRecordToEntity(updatedRaw, binding) : {};
      }

      if (config.computedWaitMs && config.computedWaitMs > 0) {
        yield* Effect.sleep(`${config.computedWaitMs} millis`);
      }

      return output;
    });

  const uploadAttachment = (
    input: DomainAttachmentUploadInput
  ): Effect.Effect<DomainAttachmentItem, DomainRuntimeError> =>
    Effect.gen(function* () {
      const endpoint = yield* resolveEndpoint(config);
      const { sessionToken } = yield* resolveActiveAuth(undefined);
      const token = resolveStaticToken(config);
      const fileName = input.name || input.filename || 'upload.bin';

      if (input.recordId && input.fieldId) {
        const url = `${endpoint}/api/table/${encodeURIComponent(input.tableId)}/record/${encodeURIComponent(input.recordId)}/${encodeURIComponent(input.fieldId)}/uploadAttachment`;
        const formData = new FormData();
        const blob = new Blob([toArrayBuffer(input.bytes)], { type: input.contentType });
        formData.append('file', blob, fileName);
        const headers = buildRemoteHeaders({ token, sessionToken, json: false });
        const raw = yield* fetchJsonEffect(fetchImpl, url, {
          method: 'POST',
          headers,
          body: formData,
        });
        const fieldsObj = isRec(raw) && isRec(raw['fields']) ? raw['fields'] : {};
        const rawFieldArr = fieldsObj[input.fieldId];
        const arr = Array.isArray(rawFieldArr) ? rawFieldArr : [];
        const matched =
          arr.find((item) => isRec(item) && item['name'] === fileName) ?? arr[arr.length - 1];
        if (!isRec(matched)) {
          return yield* Effect.fail(
            new DomainOperationError({
              tag: 'AttachmentUploadError',
              message: 'Teable record uploadAttachment response omitted attachment item',
              httpStatus: 500,
            })
          );
        }
        return {
          id: decodeAttachmentId(readStr(matched, 'id') ?? `att_${Date.now()}`),
          name: readStr(matched, 'name') ?? fileName,
          ...(readStr(matched, 'path') !== undefined ? { path: readStr(matched, 'path') } : {}),
          ...(readStr(matched, 'token') !== undefined ? { token: readStr(matched, 'token') } : {}),
          size: readNum(matched, 'size') ?? input.bytes.byteLength,
          mimetype: readStr(matched, 'mimetype') ?? input.contentType,
          ...(readStr(matched, 'presignedUrl') !== undefined
            ? { presignedUrl: readStr(matched, 'presignedUrl') }
            : {}),
          ...(readStr(matched, 'smThumbnailUrl') !== undefined
            ? { smThumbnailUrl: readStr(matched, 'smThumbnailUrl') }
            : {}),
          ...(readStr(matched, 'lgThumbnailUrl') !== undefined
            ? { lgThumbnailUrl: readStr(matched, 'lgThumbnailUrl') }
            : {}),
          ...(readNum(matched, 'width') !== undefined ? { width: readNum(matched, 'width') } : {}),
          ...(readNum(matched, 'height') !== undefined
            ? { height: readNum(matched, 'height') }
            : {}),
        };
      }

      const baseId = input.baseId ?? config.baseId;
      const sigRaw = yield* fetchJsonEffect(fetchImpl, `${endpoint}/api/attachments/signature`, {
        method: 'POST',
        headers: buildRemoteHeaders({ token, sessionToken }),
        body: JSON.stringify({
          contentType: input.contentType,
          contentLength: input.bytes.byteLength,
          type: 1,
          ...(baseId ? { baseId } : {}),
        }),
      });
      const sigObj = isRec(sigRaw) ? sigRaw : {};
      const uploadPath = readStr(sigObj, 'url');
      const uploadToken = readStr(sigObj, 'token');
      const uploadMethod = readStr(sigObj, 'uploadMethod') ?? 'PUT';
      if (!uploadPath || !uploadToken) {
        return yield* Effect.fail(
          new DomainOperationError({
            tag: 'AttachmentUploadError',
            message: 'Teable signature endpoint omitted upload url or token',
            httpStatus: 500,
          })
        );
      }
      const uploadUrl = uploadPath.startsWith('http') ? uploadPath : `${endpoint}${uploadPath}`;
      const sigHeaders: Record<string, string> = {};
      if (isRec(sigObj['requestHeaders'])) {
        for (const [hk, hv] of Object.entries(sigObj['requestHeaders'])) {
          if (typeof hv === 'string') sigHeaders[hk] = hv;
        }
      }
      yield* fetchJsonEffect(fetchImpl, uploadUrl, {
        method: uploadMethod,
        headers: sigHeaders,
        body: toArrayBuffer(input.bytes),
      });

      const notifyUrl = `${endpoint}/api/attachments/notify/${encodeURIComponent(uploadToken)}?filename=${encodeURIComponent(fileName)}`;
      const notifyRaw = yield* fetchJsonEffect(fetchImpl, notifyUrl, {
        method: 'POST',
        headers: buildRemoteHeaders({ token, sessionToken, json: false }),
      });
      const notifyObj = isRec(notifyRaw) ? notifyRaw : {};
      const finalToken = readStr(notifyObj, 'token') ?? uploadToken;
      return {
        id: decodeAttachmentId(readStr(notifyObj, 'id') ?? `att_${finalToken.slice(0, 12)}`),
        name: fileName,
        ...(readStr(notifyObj, 'path') !== undefined ? { path: readStr(notifyObj, 'path') } : {}),
        token: finalToken,
        size: readNum(notifyObj, 'size') ?? input.bytes.byteLength,
        mimetype: readStr(notifyObj, 'mimetype') ?? input.contentType,
        ...(readStr(notifyObj, 'presignedUrl') !== undefined
          ? { presignedUrl: readStr(notifyObj, 'presignedUrl') }
          : {}),
        ...(readStr(notifyObj, 'smThumbnailUrl') !== undefined
          ? { smThumbnailUrl: readStr(notifyObj, 'smThumbnailUrl') }
          : {}),
        ...(readStr(notifyObj, 'lgThumbnailUrl') !== undefined
          ? { lgThumbnailUrl: readStr(notifyObj, 'lgThumbnailUrl') }
          : {}),
        ...(readNum(notifyObj, 'width') !== undefined
          ? { width: readNum(notifyObj, 'width') }
          : {}),
        ...(readNum(notifyObj, 'height') !== undefined
          ? { height: readNum(notifyObj, 'height') }
          : {}),
      };
    });

  const mutateEntity = (
    kind: 'create' | 'update' | 'delete',
    entity: string,
    input: DomainRecord
  ) =>
    Effect.gen(function* () {
      const { actor } = yield* resolveActiveAuth();
      const row = yield* executeCommand(kind + ':' + entity, input, actor, {
        kind,
        targetEntity: entity,
      });
      if (!isRec(row))
        return yield* Effect.fail(
          new RemoteBridgeConfigError('Expected record from ' + kind + ' ' + entity)
        );
      return row;
    });
  return {
    executeQuery,
    executeCommand,
    createEntityRecord: (entity, fields) => mutateEntity('create', entity, fields),
    updateEntityRecord: (entity, id, fields) => mutateEntity('update', entity, { ...fields, id }),
    deleteEntityRecord: (entity, id) => mutateEntity('delete', entity, { id }).pipe(Effect.asVoid),
    uploadAttachment,
    listEntityRecords: (entityName, options) =>
      Effect.gen(function* () {
        const endpoint = yield* resolveEndpoint(config);
        const binding = config.entities[entityName];
        if (!binding) {
          return yield* Effect.fail(
            new RemoteBridgeConfigError(`Unknown entity binding "${entityName}"`)
          );
        }
        const { sessionToken } = yield* resolveActiveAuth(undefined);
        const token = resolveStaticToken(config);
        return yield* fetchEntityRecordsEffect(
          config,
          endpoint,
          token,
          binding,
          options?.take ?? options?.limit ?? defaultLimit,
          sessionToken,
          options
        );
      }),
    getEntityRecord: (entityName, id) =>
      Effect.gen(function* () {
        const endpoint = yield* resolveEndpoint(config);
        const binding = config.entities[entityName];
        if (!binding) {
          return yield* Effect.fail(
            new RemoteBridgeConfigError(`Unknown entity binding "${entityName}"`)
          );
        }
        const { sessionToken } = yield* resolveActiveAuth(undefined);
        const token = resolveStaticToken(config);
        return yield* fetchSingleRecordEffect(config, endpoint, token, binding, id, sessionToken);
      }),
  };
}

// ---------------------------------------------------------------------------
// 6. Layer & Managed Bridge Exports
// ---------------------------------------------------------------------------

export function makeRemoteTeableRepositoryLayer(
  config: RemoteTeableBridgeConfig
): Layer.Layer<DomainRepositoryService> {
  return Layer.effect(
    DomainRepositoryService,
    Effect.gen(function* () {
      const cacheRef = yield* Ref.make(new Map<string, number>());
      return buildRepositoryShapeWithCache(config, cacheRef);
    })
  );
}

export type RemoteTeableAppLayerServiceOverrides<
  EAuth = never,
  EBus = never,
  EObs = never,
  EHooks = never,
> = {
  readonly authLayer?: Layer.Layer<DomainAuthService, EAuth>;
  readonly eventBusLayer?: Layer.Layer<DomainEventBusService, EBus>;
  readonly observerLayer?: Layer.Layer<DomainObserverService, EObs>;
  readonly modelHooksLayer?: Layer.Layer<DomainModelHooksService, EHooks>;
};

export type RemoteTeableAppLayerOptions<
  EAuth = never,
  EBus = never,
  EObs = never,
  EHooks = never,
> = RemoteTeableBridgeConfig & RemoteTeableAppLayerServiceOverrides<EAuth, EBus, EObs, EHooks>;

export function makeRemoteTeableAppLayer<EAuth = never, EBus = never, EObs = never>(
  config: Omit<RemoteTeableAppLayerOptions<EAuth, EBus, EObs, never>, 'modelHooksLayer'> & {
    readonly modelHooksLayer?: undefined;
  },
  overrides?: Omit<
    RemoteTeableAppLayerServiceOverrides<EAuth, EBus, EObs, never>,
    'modelHooksLayer'
  > & {
    readonly modelHooksLayer?: undefined;
  }
): Layer.Layer<DomainAppServices, EAuth | EBus | EObs>;
export function makeRemoteTeableAppLayer<EAuth = never, EBus = never, EObs = never, EHooks = never>(
  config: RemoteTeableAppLayerOptions<EAuth, EBus, EObs, EHooks>,
  overrides?: RemoteTeableAppLayerServiceOverrides<EAuth, EBus, EObs, EHooks>
): Layer.Layer<DomainAppServices | DomainModelHooksService, EAuth | EBus | EObs | EHooks>;
export function makeRemoteTeableAppLayer<EAuth = never, EBus = never, EObs = never, EHooks = never>(
  config: RemoteTeableAppLayerOptions<EAuth, EBus, EObs, EHooks>,
  overrides?: RemoteTeableAppLayerServiceOverrides<EAuth, EBus, EObs, EHooks>
): Layer.Layer<DomainAppServices | DomainModelHooksService, EAuth | EBus | EObs | EHooks> {
  const repositoryLayer = makeRemoteTeableRepositoryLayer(config);
  const authLayer =
    overrides?.authLayer ??
    config.authLayer ??
    (config.getSession || config.getSessionToken
      ? makeDomainAuthLayer({
          getSession: config.getSession ?? (async () => null),
          getSessionToken: config.getSessionToken,
          isCustomResolver: Boolean(config.getSession),
        })
      : AnonymousDomainAuthLayer);

  return makeDomainAppLayer({
    repositoryLayer,
    authLayer,
    eventBusLayer: overrides?.eventBusLayer ?? config.eventBusLayer,
    observerLayer: overrides?.observerLayer ?? config.observerLayer,
    modelHooksLayer:
      overrides?.modelHooksLayer ?? config.modelHooksLayer ?? NoopDomainModelHooksLayer,
  });
}

export function createTeableRemoteBridge(
  config: RemoteTeableBridgeConfig
): DomainPromiseRepositoryAdapter {
  const cacheRef = Effect.runSync(Ref.make(new Map<string, number>()));
  const shape = buildRepositoryShapeWithCache(config, cacheRef);
  const authLayer =
    config.getSession || config.getSessionToken
      ? makeDomainAuthLayer({
          getSession: config.getSession ?? (async () => null),
          getSessionToken: config.getSessionToken,
          isCustomResolver: Boolean(config.getSession),
        })
      : AnonymousDomainAuthLayer;

  async function runWithShape<A, E>(eff: Effect.Effect<A, E, DomainAuthService>): Promise<A> {
    const exit = await Effect.runPromiseExit(eff.pipe(Effect.provide(authLayer)));
    if (Exit.isSuccess(exit)) {
      return exit.value;
    }
    const errOpt = Cause.findErrorOption(exit.cause);
    throw Option.isSome(errOpt) ? errOpt.value : Cause.squash(exit.cause);
  }

  return {
    getSession: () => (config.getSession ? config.getSession() : Promise.resolve(null)),
    getSessionToken: config.getSessionToken,
    executeQuery: (
      queryName: string,
      params?: Readonly<Record<string, unknown>>,
      actor?: DomainSession | null
    ) => runWithShape(shape.executeQuery(queryName, params, actor).pipe(Effect.provide(authLayer))),
    executeCommand: (
      commandName: string,
      input: Readonly<Record<string, unknown>>,
      actor: DomainSession | null
    ) =>
      runWithShape(shape.executeCommand(commandName, input, actor).pipe(Effect.provide(authLayer))),
    createEntityRecord: shape.createEntityRecord
      ? (entityName, fields) => runWithShape(shape.createEntityRecord!(entityName, fields))
      : undefined,
    updateEntityRecord: shape.updateEntityRecord
      ? (entityName, id, fields) => runWithShape(shape.updateEntityRecord!(entityName, id, fields))
      : undefined,
    deleteEntityRecord: shape.deleteEntityRecord
      ? (entityName, id) => runWithShape(shape.deleteEntityRecord!(entityName, id))
      : undefined,
    uploadAttachment: shape.uploadAttachment
      ? (input) => runWithShape(shape.uploadAttachment!(input).pipe(Effect.provide(authLayer)))
      : undefined,
    listEntityRecords: shape.listEntityRecords
      ? (entityName, options) =>
          runWithShape(
            shape.listEntityRecords!(entityName, options).pipe(Effect.provide(authLayer))
          )
      : undefined,
    getEntityRecord: shape.getEntityRecord
      ? (entityName, id) =>
          runWithShape(shape.getEntityRecord!(entityName, id).pipe(Effect.provide(authLayer)))
      : undefined,
  };
}
