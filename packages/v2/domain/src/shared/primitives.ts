import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

// ---------------------------------------------------------------------------
// 1. Narrowing & Primitive Guard Helpers (Cast-Free)
// ---------------------------------------------------------------------------

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

export function readStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function readBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function readPropStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

export function readPropNonEmptyStr(obj: Record<string, unknown>, key: string): string | undefined {
  return readStr(obj[key]);
}

export function readPropNum(obj: Record<string, unknown>, key: string): number | undefined {
  return readNum(obj[key]);
}

export function readPropBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  return readBool(obj[key]);
}

export function readPropStrArr(
  obj: Record<string, unknown>,
  key: string
): ReadonlyArray<string> | undefined {
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const out: Array<string> = [];
  for (const item of val) {
    if (typeof item === 'string') out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

export function firstStr(...values: ReadonlyArray<unknown>): string | undefined {
  for (const v of values) {
    const s = readStr(v);
    if (s !== undefined) return s;
  }
  return undefined;
}

export function firstNum(...values: ReadonlyArray<unknown>): number | undefined {
  for (const v of values) {
    const n = readNum(v);
    if (n !== undefined) return n;
  }
  return undefined;
}

export function readStrArray(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : undefined;
}

// ---------------------------------------------------------------------------
// 2. Branded ID & Semantic Primitive Schemas + Sync Decoders
// ---------------------------------------------------------------------------

export const RecordIdSchema = Schema.NonEmptyString.pipe(Schema.brand('RecordId'));
export type RecordId = Schema.Schema.Type<typeof RecordIdSchema>;
export const decodeRecordId = Schema.decodeUnknownSync(RecordIdSchema);

export const TableIdSchema = Schema.NonEmptyString.pipe(Schema.brand('TableId'));
export type TableId = Schema.Schema.Type<typeof TableIdSchema>;
export const decodeTableId = Schema.decodeUnknownSync(TableIdSchema);

export const FieldIdSchema = Schema.NonEmptyString.pipe(Schema.brand('FieldId'));
export type FieldId = Schema.Schema.Type<typeof FieldIdSchema>;
export const decodeFieldId = Schema.decodeUnknownSync(FieldIdSchema);

export const BaseIdSchema = Schema.NonEmptyString.pipe(Schema.brand('BaseId'));
export type BaseId = Schema.Schema.Type<typeof BaseIdSchema>;
export const decodeBaseId = Schema.decodeUnknownSync(BaseIdSchema);

export const SpaceIdSchema = Schema.NonEmptyString.pipe(Schema.brand('SpaceId'));
export type SpaceId = Schema.Schema.Type<typeof SpaceIdSchema>;
export const decodeSpaceId = Schema.decodeUnknownSync(SpaceIdSchema);

export const UserIdSchema = Schema.NonEmptyString.pipe(Schema.brand('UserId'));
export type UserId = Schema.Schema.Type<typeof UserIdSchema>;
export const decodeUserId = Schema.decodeUnknownSync(UserIdSchema);

export const AttachmentIdSchema = Schema.NonEmptyString.pipe(Schema.brand('AttachmentId'));
export type AttachmentId = Schema.Schema.Type<typeof AttachmentIdSchema>;
export const decodeAttachmentId = Schema.decodeUnknownSync(AttachmentIdSchema);

export const SessionIdSchema = Schema.NonEmptyString.pipe(Schema.brand('SessionId'));
export type SessionId = Schema.Schema.Type<typeof SessionIdSchema>;
export const decodeSessionId = Schema.decodeUnknownSync(SessionIdSchema);

export const CommandIdSchema = Schema.NonEmptyString.pipe(Schema.brand('CommandId'));
export type CommandId = Schema.Schema.Type<typeof CommandIdSchema>;
export const decodeCommandId = Schema.decodeUnknownSync(CommandIdSchema);

export const IdentityIdSchema = Schema.NonEmptyString.pipe(Schema.brand('IdentityId'));
export type IdentityId = Schema.Schema.Type<typeof IdentityIdSchema>;
export const decodeIdentityId = Schema.decodeUnknownSync(IdentityIdSchema);

export const PrincipalIdSchema = Schema.NonEmptyString.pipe(Schema.brand('PrincipalId'));
export type PrincipalId = Schema.Schema.Type<typeof PrincipalIdSchema>;
export const decodePrincipalId = Schema.decodeUnknownSync(PrincipalIdSchema);

export const EntityNameSchema = Schema.NonEmptyString.pipe(Schema.brand('EntityName'));
export type EntityName = Schema.Schema.Type<typeof EntityNameSchema>;
export const decodeEntityName = Schema.decodeUnknownSync(EntityNameSchema);

export const EmailSchema = Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)).pipe(
  Schema.brand('Email')
);
export type Email = Schema.Schema.Type<typeof EmailSchema>;
export const decodeEmail = Schema.decodeUnknownSync(EmailSchema);

export const RoleNameSchema = Schema.NonEmptyString.pipe(Schema.brand('RoleName'));
export type RoleName = Schema.Schema.Type<typeof RoleNameSchema>;
export const decodeRoleName = Schema.decodeUnknownSync(RoleNameSchema);

export const NonNegativeAmountSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand('NonNegativeAmount')
);
export type NonNegativeAmount = Schema.Schema.Type<typeof NonNegativeAmountSchema>;

export const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand('PositiveInt')
);
export type PositiveInt = Schema.Schema.Type<typeof PositiveIntSchema>;

export const NonNegativeIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand('NonNegativeInt')
);
export type NonNegativeInt = Schema.Schema.Type<typeof NonNegativeIntSchema>;

export const IsoDateTimeSchema = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/)
).pipe(Schema.brand('IsoDateTime'));
export type IsoDateTime = Schema.Schema.Type<typeof IsoDateTimeSchema>;
export const decodeIsoDateTime = Schema.decodeUnknownSync(IsoDateTimeSchema);

export function toOptionalRecordId(value: unknown): RecordId | undefined {
  const s = readStr(value);
  if (s === undefined) return undefined;
  const decoded = Schema.decodeUnknownResult(RecordIdSchema)(s);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
}

export function toOptionalFieldId(value: unknown): FieldId | undefined {
  const s = readStr(value);
  if (s === undefined) return undefined;
  const decoded = Schema.decodeUnknownOption(FieldIdSchema)(s);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

export function toOptionalCommandId(value: unknown): CommandId | undefined {
  const s = readStr(value);
  if (s === undefined) return undefined;
  const decoded = Schema.decodeUnknownOption(CommandIdSchema)(s);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

export function firstFieldId(...values: ReadonlyArray<unknown>): FieldId | undefined {
  for (const v of values) {
    const id = toOptionalFieldId(v);
    if (id !== undefined) return id;
  }
  return undefined;
}

export function toNonNegativeAmount(value: number): NonNegativeAmount {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return Schema.decodeUnknownSync(NonNegativeAmountSchema)(safe);
}

export function toNonNegativeInt(value: number): NonNegativeInt {
  const safe = Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
  return Schema.decodeUnknownSync(NonNegativeIntSchema)(safe);
}

// ---------------------------------------------------------------------------
// 3. Shared Boundary Schemas & Domain Types
// ---------------------------------------------------------------------------

export type DomainRecord = Readonly<Record<string, unknown>>;

export type DomainCommandOutput =
  | Readonly<Record<string, unknown>>
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<unknown>
  | void;

export type DomainSessionLike = {
  readonly userId: UserId;
  readonly roles: ReadonlyArray<string>;
  readonly email?: string | null;
  readonly name?: string | null;
  readonly profile?: Readonly<Record<string, unknown>>;
};

const ActorRoleLabelSchema = Schema.String;
type ActorRoleLabel = Schema.Schema.Type<typeof ActorRoleLabelSchema>;
const ActorRoleNamedRefSchema = Schema.Struct({
  name: ActorRoleLabelSchema,
});
type ActorRoleNamedRef = Schema.Schema.Type<typeof ActorRoleNamedRefSchema>;

export type ActorRoleCheckInput =
  | ActorRoleLabel
  | ActorRoleNamedRef
  | ReadonlyArray<ActorRoleLabel | ActorRoleNamedRef>;

function isActorRoleList(
  value: ActorRoleCheckInput
): value is ReadonlyArray<ActorRoleLabel | ActorRoleNamedRef> {
  return Array.isArray(value);
}

function resolveActorRoleCheckName(role: ActorRoleLabel | ActorRoleNamedRef): string {
  return typeof role === 'string' ? role : role.name;
}

export function hasActorRole(
  roles: ReadonlyArray<string> | undefined,
  roleOrRoles: ActorRoleCheckInput
): boolean {
  if (!roles || roles.length === 0) return false;
  if (isActorRoleList(roleOrRoles)) {
    return roleOrRoles.some((role) => roles.includes(resolveActorRoleCheckName(role)));
  }
  return roles.includes(resolveActorRoleCheckName(roleOrRoles));
}

export type WithActorHelpers<TSession extends DomainSessionLike> = TSession & {
  readonly hasRole: (roleOrRoles: ActorRoleCheckInput) => boolean;
};

export function withActorHelpers<TSession extends DomainSessionLike>(
  session: TSession
): WithActorHelpers<TSession>;
export function withActorHelpers<TSession extends DomainSessionLike>(
  session: TSession | null
): WithActorHelpers<TSession> | null;
export function withActorHelpers<TSession extends DomainSessionLike>(
  session: TSession | null
): WithActorHelpers<TSession> | null {
  if (!session) return null;
  const roles = session.roles;
  return {
    ...session,
    hasRole: (roleOrRoles: ActorRoleCheckInput): boolean => hasActorRole(roles, roleOrRoles),
  };
}

export const DomainSessionSchema = Schema.Struct({
  userId: UserIdSchema,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  roles: Schema.Array(Schema.String),
  profile: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type DomainSession = Schema.Schema.Type<typeof DomainSessionSchema>;

export const decodeDomainSession = Schema.decodeUnknownSync(DomainSessionSchema);
export const decodeDomainSessionOption = Schema.decodeUnknownOption(DomainSessionSchema);
export const decodeDomainSessionEffect = Schema.decodeUnknownEffect(DomainSessionSchema);

export function makeDomainSession(raw: {
  readonly userId: string;
  readonly email?: string | null;
  readonly name?: string | null;
  readonly roles: ReadonlyArray<string>;
  readonly profile?: Readonly<Record<string, unknown>>;
}): DomainSession {
  return decodeDomainSession(raw);
}

export const CoreDomainSessionSchema = Schema.Struct({
  userId: UserIdSchema,
  roles: Schema.Array(RoleNameSchema),
  email: Schema.optional(EmailSchema),
  profile: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  principalId: Schema.optional(PrincipalIdSchema),
  recordId: Schema.optional(RecordIdSchema),
  identityId: Schema.optional(IdentityIdSchema),
  provider: Schema.optional(Schema.NonEmptyString),
  sessionId: Schema.optional(SessionIdSchema),
  isPreview: Schema.optional(Schema.Boolean),
});
export type CoreDomainSession = Schema.Schema.Type<typeof CoreDomainSessionSchema>;
export type CoreDomainActor = WithActorHelpers<CoreDomainSession>;

export const DomainErrorTagSchema = Schema.Literals([
  'Unauthorized',
  'Forbidden',
  'QuotaExceeded',
  'CreditLimitExceeded',
  'FeatureUnavailable',
  'UserLimitExceeded',
  'ValidationError',
  'NotNullViolation',
  'UniqueViolation',
  'InvalidFieldValue',
  'UnsupportedMediaType',
  'Conflict',
  'PayloadTooLarge',
  'NotFound',
  'InvalidTransition',
  'InvariantViolation',
  'GuardFailed',
  'GuardRejected',
  'Rejection',
  'RateLimited',
  'Timeout',
  'ServiceUnavailable',
  'NetworkError',
  'InternalError',
  'DomainCompileError',
  'DomainServiceError',
  'DomainCommandError',
  'DomainQueryError',
  'HttpStatusError',
  'DomainError',
]);
export type DomainErrorTag = Schema.Schema.Type<typeof DomainErrorTagSchema>;

export const DomainErrorCategorySchema = Schema.Literals([
  'auth',
  'permission',
  'billing',
  'validation',
  'conflict',
  'not_found',
  'domain',
  'rate_limit',
  'transient',
  'internal',
]);
export type DomainErrorCategory = Schema.Schema.Type<typeof DomainErrorCategorySchema>;

const normalizedDomainErrorBaseFields = {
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
  suggestion: Schema.optional(Schema.Array(Schema.String)),
};

export const NormalizedDomainErrorPayloadSchema = Schema.Struct(normalizedDomainErrorBaseFields);
export type NormalizedDomainErrorPayloadBase = Schema.Schema.Type<
  typeof NormalizedDomainErrorPayloadSchema
>;

export type NormalizedDomainErrorPayload<TError extends string = string> = Omit<
  NormalizedDomainErrorPayloadBase,
  '_tag'
> & {
  readonly _tag: TError;
};

export const NormalizedDomainErrorSchema = Schema.Struct({
  ...normalizedDomainErrorBaseFields,
  entity: Schema.optional(Schema.String),
  recordId: Schema.optional(RecordIdSchema),
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type NormalizedDomainError = Schema.Schema.Type<typeof NormalizedDomainErrorSchema>;

export type DomainActionResult<TData = DomainCommandOutput, TError extends string = string> =
  | { readonly ok: true; readonly data: TData; readonly error?: undefined }
  | {
      readonly ok: false;
      readonly data?: undefined;
      readonly error: NormalizedDomainErrorPayload<TError>;
    };

export const DomainCommandReceiptSchema = Schema.Struct({
  commandId: CommandIdSchema,
  commandName: Schema.NonEmptyString,
  targetEntity: EntityNameSchema,
  recordId: Schema.optional(RecordIdSchema),
  version: NonNegativeIntSchema,
  committedAt: IsoDateTimeSchema,
  data: Schema.Unknown,
});
export type DomainCommandReceiptBase = Schema.Schema.Type<typeof DomainCommandReceiptSchema>;
export type DomainCommandReceipt<TData = DomainCommandOutput> = Omit<
  DomainCommandReceiptBase,
  'data'
> & {
  readonly data: TData;
};

export const DomainTraceKindSchema = Schema.Literals(['query', 'command', 'saga', 'policy']);
export type DomainTraceKind = Schema.Schema.Type<typeof DomainTraceKindSchema>;

export const DomainTraceEventSchema = Schema.Struct({
  kind: DomainTraceKindSchema,
  name: Schema.NonEmptyString,
  durationMs: NonNegativeAmountSchema,
  ok: Schema.Boolean,
  errorTag: Schema.optional(Schema.NonEmptyString),
  commandId: Schema.optional(CommandIdSchema),
  actorUserId: Schema.optional(UserIdSchema),
  recordId: Schema.optional(RecordIdSchema),
  stepCount: Schema.optional(NonNegativeIntSchema),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type DomainTraceEvent = Schema.Schema.Type<typeof DomainTraceEventSchema>;

export const AuthzConditionMetaSchema = Schema.Struct({
  kind: Schema.Literals(['role', 'hasRole', 'actorField', 'recordField']),
  roles: Schema.optional(Schema.Array(Schema.String)),
  source: Schema.optional(Schema.Literals(['actorAttr', 'profileField', 'userId', 'email'])),
  field: Schema.optional(Schema.String),
  operator: Schema.optional(
    Schema.Literals([
      'is',
      'isNot',
      'in',
      'notIn',
      'isAnyOf',
      'isNoneOf',
      'isGreater',
      'isGreaterEqual',
      'isLess',
      'isLessEqual',
      'contains',
      'doesNotContain',
      'isEmpty',
      'isNotEmpty',
      'isSet',
      'isNotSet',
    ])
  ),
  value: Schema.optional(Schema.Unknown),
  actorSource: Schema.optional(Schema.Literals(['userId', 'email', 'profileField'])),
  actorField: Schema.optional(Schema.String),
  recordField: Schema.optional(Schema.String),
  recordMatch: Schema.optional(Schema.Literals(['equals', 'includes'])),
});
export type AuthzConditionMeta = Schema.Schema.Type<typeof AuthzConditionMetaSchema>;

export const AuthzPredicateMetaSchema = Schema.Struct({
  kind: Schema.Literals(['all', 'any', 'not']),
  childrenJson: Schema.String,
});
export type AuthzPredicateMeta = Schema.Schema.Type<typeof AuthzPredicateMetaSchema>;

export const AuthzRuleMetaSchema = Schema.Struct({
  kind: Schema.Literals([
    'allowIf',
    'forbidIf',
    'requireRole',
    'requireActor',
    'requireRecord',
    'hideFields',
  ]),
  conditions: Schema.optional(Schema.Array(AuthzConditionMetaSchema)),
  roles: Schema.optional(Schema.Array(Schema.String)),
  fields: Schema.optional(Schema.Array(Schema.String)),
  entity: Schema.optional(Schema.String),
  conjunction: Schema.optional(Schema.Literals(['and', 'or'])),
  predicate: Schema.optional(AuthzPredicateMetaSchema),
  predicates: Schema.optional(Schema.Array(Schema.Unknown)),
  message: Schema.optional(Schema.String),
});
export type AuthzRuleMeta = Schema.Schema.Type<typeof AuthzRuleMetaSchema>;

export const AuthzPolicyMetaSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  targetEntity: Schema.optional(Schema.String),
  rules: Schema.Array(AuthzRuleMetaSchema),
});
export type AuthzPolicyMeta = Schema.Schema.Type<typeof AuthzPolicyMetaSchema>;

export const AuthGuardMetaSchema = Schema.Struct({
  mode: Schema.Literals(['public', 'required', 'role']),
  roles: Schema.Array(Schema.String),
  policies: Schema.optional(Schema.Array(AuthzPolicyMetaSchema)),
});
export type AuthGuardMeta = Schema.Schema.Type<typeof AuthGuardMetaSchema>;

export const ResolvedAuthzRecordScopeSchema = Schema.Struct({
  allowed: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  principalField: Schema.optional(Schema.String),
  principalId: Schema.optional(PrincipalIdSchema),
  principalEmail: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  recordFilter: Schema.optional(
    Schema.Struct({
      field: Schema.String,
      operator: Schema.Literals(['equals', 'includes']),
      value: Schema.String,
    })
  ),
  rowPredicate: Schema.optional(Schema.Unknown),
});
export type ResolvedAuthzRecordScope = Schema.Schema.Type<typeof ResolvedAuthzRecordScopeSchema>;

export type EvaluatedAuthzScopePredicate = {
  readonly entity?: string;
  readonly relation?: string;
  readonly field: string;
  readonly operator: string;
  readonly value?: unknown;
};

export type EvaluatedAuthzScopeEntry = {
  readonly entity?: string;
  readonly conjunction: 'and' | 'or';
  readonly predicates: ReadonlyArray<EvaluatedAuthzScopePredicate>;
  readonly satisfied: boolean;
  readonly message?: string;
};

export type EvaluatedAuthzResult = {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly hiddenFields: ReadonlySet<string>;
  readonly recordScopes: ReadonlyArray<EvaluatedAuthzScopeEntry>;
};

export const AttachmentFieldSpecSchema = Schema.Struct({
  accept: Schema.optional(Schema.Array(Schema.String)),
  maxSizeMb: Schema.optional(Schema.Finite),
  maxFiles: Schema.optional(Schema.Int),
});
export type AttachmentFieldSpec = Schema.Schema.Type<typeof AttachmentFieldSpecSchema>;

export const DomainAttachmentItemSchema = Schema.Struct({
  id: AttachmentIdSchema,
  name: Schema.NonEmptyString,
  path: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  size: Schema.Finite,
  mimetype: Schema.NonEmptyString,
  presignedUrl: Schema.optional(Schema.String),
  smThumbnailUrl: Schema.optional(Schema.String),
  lgThumbnailUrl: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  width: Schema.optional(Schema.Finite),
  height: Schema.optional(Schema.Finite),
});
export type DomainAttachmentItem = Schema.Schema.Type<typeof DomainAttachmentItemSchema>;

export const CoreDomainAttachmentItemSchema = Schema.Struct({
  id: AttachmentIdSchema,
  name: Schema.NonEmptyString,
  path: Schema.String,
  token: Schema.NonEmptyString,
  size: NonNegativeIntSchema,
  mimetype: Schema.NonEmptyString,
  presignedUrl: Schema.optional(Schema.String),
  width: Schema.optional(PositiveIntSchema),
  height: Schema.optional(PositiveIntSchema),
  smThumbnailUrl: Schema.optional(Schema.String),
  lgThumbnailUrl: Schema.optional(Schema.String),
});
export type CoreDomainAttachmentItem = Schema.Schema.Type<typeof CoreDomainAttachmentItemSchema>;

export const DomainAttachmentInputSchema = Schema.Struct({
  id: Schema.optional(AttachmentIdSchema),
  name: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Finite),
  mimetype: Schema.optional(Schema.String),
});
export type DomainAttachmentInput = Schema.Schema.Type<typeof DomainAttachmentInputSchema>;

export const CoreDomainAttachmentInputSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
  id: Schema.optional(AttachmentIdSchema),
  size: Schema.optional(NonNegativeIntSchema),
  mimetype: Schema.optional(Schema.NonEmptyString),
  path: Schema.optional(Schema.String),
});
export type CoreDomainAttachmentInput = Schema.Schema.Type<typeof CoreDomainAttachmentInputSchema>;

export const DomainAttachmentUploadMetaSchema = Schema.Struct({
  tableId: TableIdSchema,
  baseId: Schema.optional(BaseIdSchema),
  fieldId: FieldIdSchema,
  recordId: Schema.optional(RecordIdSchema),
  name: Schema.NonEmptyString,
  filename: Schema.optional(Schema.NonEmptyString),
  contentType: Schema.NonEmptyString,
});
export type DomainAttachmentUploadMeta = Schema.Schema.Type<
  typeof DomainAttachmentUploadMetaSchema
>;

export type DomainAttachmentUploadBytes = {
  readonly bytes: Uint8Array | ArrayBuffer;
};

export type DomainAttachmentUploadInput = DomainAttachmentUploadMeta & DomainAttachmentUploadBytes;

export type DomainEventChannel = string;
export type DomainEventMap = Record<string, unknown>;
export type DomainEventListener = (payload: DomainRecord | unknown) => void;

export type DomainEventBus = {
  readonly publish: (channel: DomainEventChannel, payload: DomainRecord) => void;
  readonly subscribe: (channel: DomainEventChannel, listener: DomainEventListener) => () => void;
};

export type DomainObserver = {
  readonly onTrace?: (event: DomainTraceEvent) => void;
};
