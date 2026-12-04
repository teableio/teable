import type * as Brand from 'effect/Brand';
import type * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import {
  Authority,
  createAuthorizeGuard,
  createAuthorizeMiddleware,
  isAuthActorValueRef,
  isAuthorityMeToken,
  normalizeAuthActorValueRef,
  normalizeAuthorityMeToken,
  resolveAuthorityRoleNames,
  type AuthorityMatrixDef,
  type AuthorityRoleDef,
  type AuthorityRoleRef,
  type AuthzPolicyGuard,
  type AuthzPolicyMiddleware,
  type AuthzPolicySpec,
} from './authority-dsl';
import {
  entityId,
  isRejectionClass,
  makeEntityIdSchema,
  type EntityId,
  type EntityIdSchema,
  type EntityInvariantDef,
  type RejectionClass,
} from './branded-invariants';
import type { AnyExternalServiceDef } from './domain-services';
import type {
  ConflictError,
  DomainCommandError,
  DomainCoreError,
  DomainServiceError,
  ForbiddenError,
  GuardRejectedError,
  InvalidTransitionError,
  InvariantViolationError,
  NotFoundError,
  NotNullViolationError,
  QuotaExceededError,
  RateLimitedError,
  ServiceUnavailableError,
  TimeoutError,
  UnauthorizedError,
  UniqueViolationError,
  ValidationError,
} from './errors';
import {
  calendarView,
  formView,
  galleryView,
  gridView,
  isWritableFieldIR,
  kanbanView,
  type CalendarViewSpec,
  type ComputedConditionalLookupDef,
  type ComputedConditionalRollupDef,
  type FormViewSpec,
  type GalleryViewSpec,
  type GridViewSpec,
  type IsReadOnlyFieldSchema,
  type ReadOnlyFieldSchema,
  type RichViewDef,
} from './extended-fields-dsl';
import {
  makeNumericBinaryFromField,
  type ComputedFieldSpec,
  type ComputedLookupDef,
  type ComputedRollupDef,
  type FormulaExpr,
} from './formula';
import type {
  DashboardDef,
  FolderDef,
  IntegrationUseDef,
  QueryLibraryDef,
  SecretRefDef,
} from './platform-assets-dsl';
import {
  Artifact,
  Tree,
  type AnyTreeNodeRef,
  type ArtifactDef,
  type TreeDef,
  type TreeMountableResource,
  type TreeNodeRef,
} from './tree-dsl';
import type { SagaDef } from './saga';
import {
  compileEntityFieldsFromSchema,
  extractBrandFromSchema,
  extractEntityIdBrand,
  extractQueryParamsFromStruct,
  extractTypedStructFields,
} from './schema-ast';
import type { DeclarativeStoryDef } from './story-bdd';
import {
  defineTransitionCommand,
  isPolicyDef,
  type PolicyDef,
  type TransitionCommandDef,
  type TransitionCommandSpec,
} from './transition-policy';
import type {
  AggregateFunc,
  AuthAccessMode,
  AuthProviderKind,
  BuiltinCommandRejectTag,
  CommandDecideContext,
  CompiledApiIR,
  CompiledAuthGuardIR,
  CompiledAuthIdentityIR,
  CompiledAuthzPolicyIR,
  CompiledCommandIR,
  CompiledEventIR,
  CompiledPageIR,
  CompiledProjectionIR,
  CompiledQueryIR,
  CompiledRoutineIR,
  CompiledScheduledTriggerIR,
  CompiledWorkflowIR,
  EntityLike,
  EntityPatchType,
  EntityRecordId,
  EntityRecordType,
  ErrorClass,
  ErrorClassInstance,
  EventDefLike,
  ExtractRejectTags,
  FieldRef,
  FilterOp,
  MetricFilterOptions,
  NormalizedAuthProviderKind,
  PageSubscriptionIR,
  ParamRef,
  QueryAggregateIR,
  QueryParamIR,
  QueryPredicateIR,
  QuerySelectIR,
  RealtimeTransportKind,
  RemovalPolicy,
  RoutinePromptExprIR,
  RoutinePromptPartIR,
  ScheduledTimingIR,
  TeableViewKind,
  TeableWriteMode,
  TypedCommandDecideContext,
  WorkflowStepIR,
  WorkflowValueIR,
} from './types';
import type { RecordId } from './primitives';
import {
  createRoutinePromptContext,
  isRoutinePromptExpr,
  isWorkflowFactRef,
  normalizeFactRefIR,
  normalizeWorkflowValue,
  renderFallbackRoutinePrompt,
  traceWorkflowEffect,
  type ButtonClickEventOpts,
  type ButtonClickTriggerIR,
  type ConnectorEventSpec,
  type ConnectorEventTriggerIR,
  type EmailReceivedEventSpec,
  type EmailReceivedTriggerIR,
  type FormSubmittedTriggerIR,
  type RoutinePromptContext,
  type WebhookEventSpec,
  type WebhookTriggerIR,
  type WorkflowBranchOutcome,
  type WorkflowRunContext,
  type WorkflowRunFn,
  type WorkflowValueInput,
} from './workflow-dsl';

export {
  Artifact,
  Tree,
  type AnyTreeNodeRef,
  type ArtifactDef,
  type ErrorClass,
  type TreeDef,
  type TreeMountableResource,
  type TreeNodeRef,
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isParamRef(value: unknown): value is ParamRef {
  return isObjectRecord(value) && value._kind === 'ParamRef';
}

function makeFieldMathMethods<T>(
  ref: FieldRef<T>
): Pick<FieldRef<T>, 'add' | 'sub' | 'mul' | 'div'>;
function makeFieldMathMethods(ref: FieldRef<number>): object {
  return {
    add: (other: Parameters<FieldRef<number>['add']>[0]) =>
      makeNumericBinaryFromField(ref, '+', other),
    sub: (other: Parameters<FieldRef<number>['sub']>[0]) =>
      makeNumericBinaryFromField(ref, '-', other),
    mul: (other: Parameters<FieldRef<number>['mul']>[0]) =>
      makeNumericBinaryFromField(ref, '*', other),
    div: (other: Parameters<FieldRef<number>['div']>[0]) =>
      makeNumericBinaryFromField(ref, '/', other),
  };
}

function makeFieldRef<T = unknown>(
  entity: string,
  field: string,
  relation?: string,
  inverseMeta?: { readonly inverseSourceEntity: string; readonly inverseLinkField: string }
): FieldRef<T> {
  const pred = (operator: FilterOp, value?: unknown): QueryPredicateIR => ({
    entity,
    field,
    ...(relation ? { relation } : {}),
    operator,
    ...(value !== undefined ? { value } : {}),
  });

  const paramPred = (
    operator: FilterOp,
    paramName: string,
    optional = false
  ): QueryPredicateIR => ({
    entity,
    field,
    ...(relation ? { relation } : {}),
    operator,
    paramName,
    optional,
  });

  const normalizePredicateValue = (value: unknown): unknown => {
    if (isWorkflowFactRef(value)) return normalizeFactRefIR(value);
    if (isAuthorityMeToken(value)) return normalizeAuthorityMeToken(value);
    if (isAuthActorValueRef(value)) return normalizeAuthActorValueRef(value);
    return value;
  };

  const cmp = (op: FilterOp, value: unknown): QueryPredicateIR =>
    isParamRef(value)
      ? paramPred(op, value.name, value.optional)
      : pred(op, normalizePredicateValue(value));

  const metric = <TFunc extends AggregateFunc>(func: TFunc, opts?: MetricFilterOptions) => ({
    func,
    field,
    ...(relation ? { relation, entity } : {}),
    ...(opts?.where?.length ? { filter: opts.where } : {}),
  });

  const baseRef: Omit<FieldRef<T>, 'add' | 'sub' | 'mul' | 'div'> = {
    __entity: entity,
    __field: field,
    ...(relation ? { __relation: relation } : {}),
    ...(inverseMeta
      ? {
          __inverseSourceEntity: inverseMeta.inverseSourceEntity,
          __inverseLinkField: inverseMeta.inverseLinkField,
        }
      : {}),
    eq: (value) => cmp('is', value),
    neq: (value) => cmp('isNot', value),
    gt: (value) => cmp('isGreater', value),
    gte: (value) => cmp('isGreaterEqual', value),
    lt: (value) => cmp('isLess', value),
    lte: (value) => cmp('isLessEqual', value),
    contains: (value) => cmp('contains', value),
    doesNotContain: (value) => cmp('doesNotContain', value),
    in: (values) => pred('isAnyOf', [...values]),
    notIn: (values) => pred('isNoneOf', [...values]),
    isEmpty: () => pred('isEmpty', null),
    isNotEmpty: () => pred('isNotEmpty', null),
    eqParam: (paramName, optional = false) => paramPred('is', paramName, optional),
    neqParam: (paramName, optional = false) => paramPred('isNot', paramName, optional),
    containsParam: (paramName, optional = false) => paramPred('contains', paramName, optional),
    doesNotContainParam: (paramName, optional = false) =>
      paramPred('doesNotContain', paramName, optional),
    gteParam: (paramName, optional = false) => paramPred('isGreaterEqual', paramName, optional),
    lteParam: (paramName, optional = false) => paramPred('isLessEqual', paramName, optional),
    sum: (opts) => metric('sum', opts),
    avg: (opts) => metric('average', opts),
    average: (opts) => metric('average', opts),
    min: (opts) => metric('min', opts),
    max: (opts) => metric('max', opts),
    count: (opts) => metric('count', opts),
  };

  const placeholderRef = createPlaceholderFieldRef<T>(baseRef);
  const mathMethods = makeFieldMathMethods(placeholderRef);
  return Object.assign(placeholderRef, mathMethods);
}

function createPlaceholderFieldRef<T>(
  baseRef: Omit<FieldRef<T>, 'add' | 'sub' | 'mul' | 'div'>
): FieldRef<T>;
function createPlaceholderFieldRef(baseRef: object): object {
  return { ...baseRef };
}

export type ViewConfigEntry<AllowedFields extends string = string> =
  | TeableViewKind
  | { readonly _kind?: never; readonly type: TeableViewKind; readonly groupBy?: AllowedFields }
  | { readonly _kind?: never; readonly type: 'calendar'; readonly __viewRefFields?: never }
  | RichViewDef<AllowedFields>;

export type ViewConfigMap<AllowedFields extends string = string> = Readonly<
  Record<string, ViewConfigEntry<AllowedFields>>
>;

export type EntityOptions<
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
  ViewFields extends string = keyof F & string,
> = {
  readonly displayName?: string;
  readonly writeMode?: TeableWriteMode;
  readonly removalPolicy?: RemovalPolicy;
  readonly renamedFrom?: string;
  readonly description?: string;
  readonly views?:
    | ViewConfigMap<ViewFields>
    | ((f: FieldRefs<F, true>) => ViewConfigMap<ViewFields>);
  readonly invariants?:
    | ReadonlyArray<EntityInvariantDef>
    | ((f: FieldRefs<F>) => ReadonlyArray<EntityInvariantDef>);
};

export type ResolvedEntityOptions = {
  readonly displayName?: string;
  readonly writeMode?: TeableWriteMode;
  readonly removalPolicy?: RemovalPolicy;
  readonly renamedFrom?: string;
  readonly description?: string;
  readonly views?: ViewConfigMap;
  readonly invariants?: ReadonlyArray<EntityInvariantDef>;
};

export type FieldRefs<F extends Record<string, Schema.Top>, WithKey extends boolean = false> = {
  readonly [K in keyof F & string]: WithKey extends true
    ? FieldRef<Schema.Schema.Type<F[K]>> & {
        readonly __key?: K;
        readonly __valueBrand?: { readonly val: Schema.Schema.Type<F[K]> };
      }
    : FieldRef<Schema.Schema.Type<F[K]>> & {
        readonly __valueBrand?: { readonly val: Schema.Schema.Type<F[K]> };
      };
};

export type InferComputedFieldValue<Spec> =
  Spec extends FormulaExpr<infer T>
    ? T
    : Spec extends ComputedLookupDef<infer T>
      ? T
      : Spec extends ComputedRollupDef<infer T>
        ? T
        : Spec extends ComputedConditionalRollupDef<infer T>
          ? T
          : Spec extends ComputedConditionalLookupDef<infer T>
            ? T
            : unknown;

export type ComputedFieldsSchema<C extends Record<string, ComputedFieldSpec>> = {
  readonly [K in keyof C]: ReadOnlyFieldSchema<Schema.Schema<InferComputedFieldValue<C[K]>>>;
};

export type ResolveEntityIdSchema<
  Name extends string,
  F extends Record<string, Schema.Top>,
> = string extends Name
  ? Schema.Top
  : 'id' extends keyof F
    ? Schema.Schema.Type<F['id']> extends Brand.Brand<string>
      ? F['id']
      : EntityIdSchema<Name>
    : EntityIdSchema<Name>;

export type EntityDef<
  Name extends string = string,
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
  IdSchema extends Schema.Top = Schema.Top,
> = {
  readonly _kind: 'Entity';
  readonly __baseUid: symbol;
  readonly name: Name;
  readonly id: IdSchema;
  readonly idSchema: IdSchema;
  readonly fields: F;
  readonly options: ResolvedEntityOptions;
  readonly f: FieldRefs<F, true>;
  readonly computedBuilders?: ReadonlyArray<() => Record<string, ComputedFieldSpec>>;
  via<Target extends EntityLike>(
    relationField: keyof F & string,
    target: Target
  ): FieldRefs<Target['fields']>;
  from<Source extends EntityLike, FK extends keyof Source['fields'] & string>(
    source: Source,
    foreignKey: FK
  ): FieldRefs<Source['fields']>;
  computed<C extends Record<string, ComputedFieldSpec>>(
    builder: (f: FieldRefs<F, true>, e: EntityDef<Name, F, IdSchema>) => C,
    opts?: Pick<EntityOptions<F & ComputedFieldsSchema<NoInfer<C>>>, 'views'>
  ): EntityDef<Name, F & ComputedFieldsSchema<C>, IdSchema>;
};

export function resolveEntityComputedSpecs(entity: EntityDef): Record<string, ComputedFieldSpec> {
  const merged: Record<string, ComputedFieldSpec> = {};
  for (const thunk of entity.computedBuilders ?? []) {
    Object.assign(merged, thunk());
  }
  return merged;
}

type TaggedComputedThunk = (() => Record<string, ComputedFieldSpec>) & {
  __computedUid?: symbol;
};

function createDynamicFieldRefProxy<
  F extends Record<string, Schema.Top>,
  WithKey extends boolean = false,
>(
  entityName: string,
  relation?: string,
  inverseMeta?: { readonly inverseSourceEntity: string; readonly inverseLinkField: string }
): FieldRefs<F, WithKey>;
function createDynamicFieldRefProxy(
  entityName: string,
  relation?: string,
  inverseMeta?: { readonly inverseSourceEntity: string; readonly inverseLinkField: string }
): object {
  const target: Record<string, FieldRef<unknown>> = {};
  return new Proxy(target, {
    get(_t, prop) {
      if (typeof prop === 'string') {
        return makeFieldRef(entityName, prop, relation, inverseMeta);
      }
      return undefined;
    },
  });
}

function resolveEntityIdSchemaTyped<Name extends string, F extends Record<string, Schema.Top>>(
  name: Name,
  fields: F
): ResolveEntityIdSchema<Name, F>;
function resolveEntityIdSchemaTyped(name: string, fields: Record<string, Schema.Top>): Schema.Top {
  return fields.id && extractBrandFromSchema(fields.id) ? fields.id : makeEntityIdSchema(name);
}

function extendFieldsType<
  F extends Record<string, Schema.Top>,
  C extends Record<string, ComputedFieldSpec>,
>(fields: F): F & ComputedFieldsSchema<C>;
function extendFieldsType(fields: Record<string, Schema.Top>): Record<string, Schema.Top> {
  return fields;
}

function buildEntityDef<
  Name extends string,
  F extends Record<string, Schema.Top>,
  IdSchema extends Schema.Top = ResolveEntityIdSchema<Name, F>,
>(
  name: Name,
  fields: F,
  options: ResolvedEntityOptions,
  computedBuilders: ReadonlyArray<TaggedComputedThunk>,
  baseUid: symbol,
  resolvedIdSchema?: IdSchema
): EntityDef<Name, F, IdSchema> {
  const f = createDynamicFieldRefProxy<F, true>(name);

  function via<Target extends EntityLike>(relationField: keyof F & string, target: Target) {
    return createDynamicFieldRefProxy<Target['fields']>(target.name, relationField);
  }

  function from<Source extends EntityLike, FK extends keyof Source['fields'] & string>(
    source: Source,
    foreignKey: FK
  ) {
    return createDynamicFieldRefProxy<Source['fields']>(source.name, foreignKey, {
      inverseSourceEntity: source.name,
      inverseLinkField: foreignKey,
    });
  }

  const idSchemaValue: IdSchema =
    resolvedIdSchema ?? toResolvedIdSchema<IdSchema>(resolveEntityIdSchemaTyped(name, fields));

  const self: EntityDef<Name, F, IdSchema> = {
    _kind: 'Entity',
    __baseUid: baseUid,
    name,
    id: idSchemaValue,
    idSchema: idSchemaValue,
    fields,
    options,
    f,
    computedBuilders,
    via,
    from,
    computed<C extends Record<string, ComputedFieldSpec>>(
      builder: (fArg: FieldRefs<F, true>, eArg: EntityDef<Name, F, IdSchema>) => C,
      opts?: Pick<EntityOptions<F & ComputedFieldsSchema<NoInfer<C>>>, 'views'>
    ): EntityDef<Name, F & ComputedFieldsSchema<C>, IdSchema> {
      const thunk: TaggedComputedThunk = () => builder(f, self);
      thunk.__computedUid = Symbol('computed');
      const views =
        typeof opts?.views === 'function'
          ? opts.views(createDynamicFieldRefProxy<F & ComputedFieldsSchema<C>, true>(name))
          : opts?.views;
      const nextBuilders = [...computedBuilders, thunk];
      return buildEntityDef<Name, F & ComputedFieldsSchema<C>, IdSchema>(
        name,
        extendFieldsType<F, C>(fields),
        views ? { ...options, views: { ...options.views, ...views } } : options,
        nextBuilders,
        baseUid,
        idSchemaValue
      );
    },
  };

  return self;
}

function toResolvedIdSchema<S extends Schema.Top>(schema: Schema.Top): S;
function toResolvedIdSchema(schema: Schema.Top): Schema.Top {
  return schema;
}

export type EntityComputedOptions<
  Name extends string = string,
  F extends Record<string, Schema.Top> = Record<string, Schema.Top>,
  C extends Record<string, ComputedFieldSpec> = Record<string, ComputedFieldSpec>,
> = EntityOptions<F, (keyof F & string) | (keyof C & string)> & {
  readonly computed: (
    f: FieldRefs<F, true>,
    e: EntityDef<Name, F, ResolveEntityIdSchema<Name, F>>
  ) => C;
};

function unwrapEntityFields<F extends Record<string, Schema.Top>>(
  fieldsOrStruct: F | Schema.Struct<F>
): F;
function unwrapEntityFields(fieldsOrStruct: unknown): unknown {
  if (Schema.isSchema(fieldsOrStruct) && 'fields' in fieldsOrStruct) {
    return fieldsOrStruct.fields;
  }
  return fieldsOrStruct;
}

export function Entity<
  Name extends string,
  F extends Record<string, Schema.Top>,
  C extends Record<string, ComputedFieldSpec>,
>(
  name: Name,
  fields: Schema.Struct<F>,
  options: EntityComputedOptions<Name, F, C>
): EntityDef<Name, F & ComputedFieldsSchema<C>, ResolveEntityIdSchema<Name, F>>;
export function Entity<
  Name extends string,
  F extends Record<string, Schema.Top>,
  C extends Record<string, ComputedFieldSpec>,
>(
  name: Name,
  fields: F,
  options: EntityComputedOptions<Name, F, C>
): EntityDef<Name, F & ComputedFieldsSchema<C>, ResolveEntityIdSchema<Name, F>>;
export function Entity<Name extends string, F extends Record<string, Schema.Top>>(
  name: Name,
  fields: Schema.Struct<F>,
  options?: EntityOptions<F>
): EntityDef<Name, F, ResolveEntityIdSchema<Name, F>>;
export function Entity<Name extends string, F extends Record<string, Schema.Top>>(
  name: Name,
  fields: F,
  options?: EntityOptions<F>
): EntityDef<Name, F, ResolveEntityIdSchema<Name, F>>;
export function Entity<Name extends string, F extends Record<string, Schema.Top>>(
  name: Name,
  fieldsOrStruct: F | Schema.Struct<F>,
  options: EntityOptions<F> & {
    readonly computed?: (
      f: FieldRefs<F, true>,
      e: EntityDef<Name, F, ResolveEntityIdSchema<Name, F>>
    ) => Record<string, ComputedFieldSpec>;
  } = {}
): object {
  const fields = unwrapEntityFields(fieldsOrStruct);
  const baseF = createDynamicFieldRefProxy<F, true>(name);
  const resolvedViews = typeof options.views === 'function' ? options.views(baseF) : options.views;
  const resolvedInvariants =
    typeof options.invariants === 'function' ? options.invariants(baseF) : options.invariants;
  const resolvedOptions: ResolvedEntityOptions = {
    displayName: options.displayName,
    writeMode: options.writeMode,
    removalPolicy: options.removalPolicy,
    renamedFrom: options.renamedFrom,
    description: options.description,
    views: resolvedViews,
    ...(resolvedInvariants && resolvedInvariants.length > 0
      ? { invariants: [...resolvedInvariants] }
      : {}),
  };
  const baseDef = buildEntityDef(name, fields, resolvedOptions, [], Symbol(name));
  return typeof options.computed === 'function' ? baseDef.computed(options.computed) : baseDef;
}

export const view = {
  grid: gridView,
  kanban: kanbanView,
  calendar: calendarView,
  gallery: galleryView,
  form: formView,
} as const;

export type MiddlewareDef = {
  readonly _kind: 'Middleware';
  readonly name: string;
  readonly roles: ReadonlyArray<string>;
  readonly policy?: CompiledAuthzPolicyIR;
};

export type MiddlewareLike = MiddlewareDef | AuthzPolicyGuard;

export const Middleware = {
  role(name: string, roles: ReadonlyArray<AuthorityRoleRef>): MiddlewareDef {
    return { _kind: 'Middleware', name, roles: resolveAuthorityRoleNames(roles) };
  },
  authorize<
    I extends AuthIdentityDef | undefined = undefined,
    E extends EntityDef | undefined = undefined,
  >(name: string, spec: AuthzPolicySpec<I, E>): AuthzPolicyMiddleware {
    return createAuthorizeMiddleware(name, spec);
  },
} as const;

export type AuthIdentitySpec<P extends EntityDef = EntityDef> = {
  readonly providers: ReadonlyArray<AuthProviderKind>;
  readonly profile?: P;
  readonly emailField?:
    | (keyof P['fields'] & string)
    | FieldRef<string>
    | FieldRef<string | undefined>;
  readonly roleField?:
    | (keyof P['fields'] & string)
    | FieldRef<string>
    | FieldRef<string | undefined>;
  readonly nameField?:
    | (keyof P['fields'] & string)
    | FieldRef<string>
    | FieldRef<string | undefined>;
  readonly avatarField?: (keyof P['fields'] & string) | FieldRef<unknown>;
  readonly attribution?: ReadonlyArray<EntityDef>;
  readonly access?: {
    readonly mode: AuthAccessMode;
    readonly domains?: ReadonlyArray<string>;
  };
};

export type AuthIdentityDef<P extends EntityDef = EntityDef> = {
  readonly _kind: 'AuthIdentity';
  readonly providers: ReadonlyArray<AuthProviderKind>;
  readonly profile?: P;
  readonly emailField?: string;
  readonly roleField?: string;
  readonly nameField?: string;
  readonly avatarField?: string;
  readonly attribution: ReadonlyArray<EntityDef>;
  readonly access?: {
    readonly mode: AuthAccessMode;
    readonly domains?: ReadonlyArray<string>;
  };
  readonly toIR: () => CompiledAuthIdentityIR;
};

export type AuthGuard = {
  readonly _kind: 'AuthGuard';
  readonly mode: 'public' | 'required' | 'role';
  readonly identity?: AuthIdentityDef;
  readonly roles?: ReadonlyArray<string>;
  readonly policy?: CompiledAuthzPolicyIR;
  readonly toIR: () => CompiledAuthGuardIR;
};

export type AuthGuardLike = AuthGuard | AuthzPolicyMiddleware;

function normalizeAuthProvider(provider: AuthProviderKind): NormalizedAuthProviderKind {
  return provider === 'emailOtp' ? 'email-otp' : provider;
}

function compileAuthGuard(guard: AuthGuardLike): CompiledAuthGuardIR {
  if (guard._kind === 'AuthGuard') {
    return guard.toIR();
  }
  const roles = guard.roles.length > 0 ? [...guard.roles] : undefined;
  return {
    mode: roles ? 'role' : 'required',
    ...(roles ? { roles } : {}),
    ...(guard.identity ? { identity: guard.identity.toIR() } : {}),
    ...(guard.policy ? { policies: [guard.policy] } : {}),
  };
}

function resolveFieldNameRef(field: string | FieldRef<unknown> | undefined): string | undefined {
  if (!field) return undefined;
  return typeof field === 'string' ? field : field.__field;
}

export const Auth = {
  identity<P extends EntityDef = EntityDef>(spec: AuthIdentitySpec<P>): AuthIdentityDef<P> {
    const attribution = spec.attribution ?? [];
    const emailField = resolveFieldNameRef(spec.emailField);
    const roleField = resolveFieldNameRef(spec.roleField);
    const nameField = resolveFieldNameRef(spec.nameField);
    const avatarField = resolveFieldNameRef(spec.avatarField);
    const toIR = (): CompiledAuthIdentityIR => ({
      providers: spec.providers.map(normalizeAuthProvider),
      ...(spec.profile ? { profileEntity: spec.profile.name } : {}),
      ...(emailField ? { emailField } : {}),
      ...(roleField ? { roleField } : {}),
      ...(nameField ? { nameField } : {}),
      ...(avatarField ? { avatarField } : {}),
      attributionEntities: attribution.map((e) => e.name),
      ...(spec.access ? { access: spec.access } : {}),
    });
    return {
      _kind: 'AuthIdentity',
      providers: spec.providers,
      profile: spec.profile,
      emailField,
      roleField,
      nameField,
      avatarField,
      attribution,
      access: spec.access,
      toIR,
    };
  },

  public(): AuthGuard {
    return {
      _kind: 'AuthGuard',
      mode: 'public',
      toIR: () => ({ mode: 'public' }),
    };
  },

  required(identity: AuthIdentityDef): AuthGuard {
    return {
      _kind: 'AuthGuard',
      mode: 'required',
      identity,
      toIR: () => ({ mode: 'required', identity: identity.toIR() }),
    };
  },

  role(identity: AuthIdentityDef, roles: ReadonlyArray<AuthorityRoleRef>): AuthGuard {
    const resolved = resolveAuthorityRoleNames(roles);
    return {
      _kind: 'AuthGuard',
      mode: 'role',
      identity,
      roles: resolved,
      toIR: () => ({ mode: 'role', roles: [...resolved], identity: identity.toIR() }),
    };
  },

  authorize<
    I extends AuthIdentityDef | undefined = undefined,
    E extends EntityDef | undefined = undefined,
  >(name: string, spec: AuthzPolicySpec<I, E>): AuthzPolicyGuard {
    return createAuthorizeGuard(name, spec);
  },
} as const;

export type QueryAggregateMetricSpec = {
  readonly func: AggregateFunc;
  readonly field?: string;
  readonly relation?: string;
  readonly entity?: string;
  readonly filter?: ReadonlyArray<QueryPredicateIR>;
};

export type TypedFieldRef<T = unknown, K extends string = string> = FieldRef<T> & {
  readonly __key?: K;
};

export type SelectEntry =
  | TypedFieldRef<unknown, string>
  | { readonly ref: TypedFieldRef<unknown, string>; readonly alias: string };

type SimplifyRecord<T> = { readonly [K in keyof T]: T[K] };

type InferQueryInput<S extends Schema.Decoder<unknown> | undefined> = [S] extends [
  Schema.Decoder<unknown>,
]
  ? Schema.Schema.Type<S>
  : Record<string, never>;

type InferFieldRefValue<Ref> = Ref extends { readonly __valueBrand?: { readonly val: infer V } }
  ? V
  : Ref extends FieldRef<infer V>
    ? V
    : never;

type InferSelectPair<Entry> = Entry extends {
  readonly ref: infer Ref extends FieldRef;
  readonly alias: infer A extends string;
}
  ? string extends A
    ? never
    : { readonly key: A; readonly value: InferFieldRefValue<Ref> }
  : Entry extends {
        readonly __valueBrand?: { readonly val: infer V };
        readonly __key?: infer K extends string;
      }
    ? string extends K
      ? never
      : { readonly key: K; readonly value: V }
    : Entry extends FieldRef<infer V> & { readonly __key?: infer K extends string }
      ? string extends K
        ? never
        : { readonly key: K; readonly value: V }
      : never;

type HasUntypedSelectEntry<Entry> = Entry extends unknown
  ? [InferSelectPair<Entry>] extends [never]
    ? true
    : false
  : false;

type SelectPairsToRow<Pairs extends { readonly key: string; readonly value: unknown }> = {
  readonly [P in Pairs as P['key']]: P['value'];
};

export type InferSelectRow<TSelect extends ReadonlyArray<SelectEntry>> = [TSelect[number]] extends [
  never,
]
  ? Readonly<Record<string, never>>
  : true extends HasUntypedSelectEntry<TSelect[number]>
    ? Readonly<Record<string, unknown>>
    : [InferSelectPair<TSelect[number]>] extends [
          infer Pairs extends { readonly key: string; readonly value: unknown },
        ]
      ? SelectPairsToRow<Pairs>
      : Readonly<Record<string, unknown>>;

export type AggregateMetricValue<M> = M extends { readonly func: 'min' | 'max' }
  ? M extends { readonly _valueType?: infer V }
    ? V | null
    : number | string | Date | null
  : number;

type InferAggregateMetricsRow<TMetrics extends Readonly<Record<string, QueryAggregateMetricSpec>>> =
  string extends keyof TMetrics
    ? Readonly<Record<string, unknown>>
    : { readonly [K in keyof TMetrics & string]: AggregateMetricValue<TMetrics[K]> };

export type InferAggregateRow<
  TGroupBy extends ReadonlyArray<SelectEntry>,
  TMetrics extends Readonly<Record<string, QueryAggregateMetricSpec>>,
> = [TGroupBy[number]] extends [never]
  ? InferAggregateMetricsRow<TMetrics>
  : string extends keyof TMetrics
    ? Readonly<Record<string, unknown>>
    : true extends HasUntypedSelectEntry<TGroupBy[number]>
      ? Readonly<Record<string, unknown>>
      : [InferSelectPair<TGroupBy[number]>] extends [
            infer Pairs extends { readonly key: string; readonly value: unknown },
          ]
        ? SimplifyRecord<SelectPairsToRow<Pairs> & InferAggregateMetricsRow<TMetrics>>
        : Readonly<Record<string, unknown>>;

export type QueryDef<
  TInput = unknown,
  TRow = Readonly<Record<string, unknown>>,
  TName extends string = string,
> = {
  readonly _kind: 'Query';
  readonly name: TName;
  readonly kind: 'records' | 'aggregate';
  readonly from: EntityDef;
  readonly input?: Schema.Decoder<unknown>;
  readonly select?: ReadonlyArray<FieldRef | { readonly ref: FieldRef; readonly alias: string }>;
  readonly emptySelect?: boolean;
  readonly where?: ReadonlyArray<QueryPredicateIR>;
  readonly groupBy?: ReadonlyArray<FieldRef | { readonly ref: FieldRef; readonly alias: string }>;
  readonly aggregates?: Readonly<Record<string, QueryAggregateMetricSpec>>;
  readonly sort?: ReadonlyArray<{ readonly field: FieldRef; readonly order: 'asc' | 'desc' }>;
  readonly limit?: number;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
  readonly auth?: AuthGuardLike;
  readonly waitsFor?: ReadonlyArray<ProjectionDef>;
  readonly _inputType?: TInput;
  readonly _rowType?: TRow;
  readonly toIR: () => CompiledQueryIR;
};

export type QueryInputType<Q> =
  Q extends QueryDef<infer TInput, unknown, string> ? TInput : unknown;

export type QueryRowType<Q> =
  Q extends QueryDef<unknown, infer TRow, string> ? TRow : Readonly<Record<string, unknown>>;

export type QueryNameType<Q> = Q extends QueryDef<unknown, unknown, infer TName> ? TName : string;

export const count = (
  opts?: MetricFilterOptions
): { readonly func: 'count'; readonly filter?: ReadonlyArray<QueryPredicateIR> } => ({
  func: 'count',
  ...(opts?.where?.length ? { filter: opts.where } : {}),
});

function mapSelectEntries(
  entries: ReadonlyArray<SelectEntry> | undefined
): ReadonlyArray<QuerySelectIR> {
  if (!entries) return [];
  return entries.map((entry) => {
    if ('ref' in entry) {
      return {
        entity: entry.ref.__entity,
        field: entry.ref.__field,
        ...(entry.ref.__relation ? { relation: entry.ref.__relation } : {}),
        alias: entry.alias,
      };
    }
    return {
      entity: entry.__entity,
      field: entry.__field,
      ...(entry.__relation ? { relation: entry.__relation } : {}),
      alias: entry.__relation ? `${entry.__relation}_${entry.__field}` : entry.__field,
    };
  });
}

function mapGroupEntries(
  entries: ReadonlyArray<SelectEntry> | undefined
): CompiledQueryIR['groupBy'] {
  if (!entries) return [];
  return entries.map((entry) => {
    const refObj = 'ref' in entry ? entry.ref : entry;
    const alias =
      'ref' in entry
        ? entry.alias
        : refObj.__relation
          ? `${refObj.__relation}_${refObj.__field}`
          : refObj.__field;
    return {
      field: refObj.__field,
      alias,
      ...(refObj.__relation ? { relation: refObj.__relation, entity: refObj.__entity } : {}),
    };
  });
}

function buildQueryParams(input?: Schema.Decoder<unknown>): CompiledQueryIR['params'] {
  if (!input) return [];
  return extractQueryParamsFromStruct(input);
}

function collectMiddlewareRoles(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).flatMap((m) => (m.roles ? [...m.roles] : []));
}

function collectMiddlewareNames(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).map((m) => m.name);
}

function collectMiddlewarePolicies(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<CompiledAuthzPolicyIR> {
  const policies: CompiledAuthzPolicyIR[] = [];
  for (const m of middleware ?? []) {
    if (m.policy) policies.push(m.policy);
  }
  return policies;
}

export type ParamRefsFromInput<S> = [S] extends [Schema.Decoder<unknown>]
  ? Schema.Schema.Type<S> extends infer Rec
    ? { readonly [K in keyof Rec & string]: ParamRef<Rec[K]> }
    : Record<string, ParamRef<unknown>>
  : Record<string, never>;

function makeParamRefs<S extends Schema.Decoder<unknown> | undefined>(
  input: S
): ParamRefsFromInput<S>;
function makeParamRefs(input: Schema.Decoder<unknown> | undefined): object {
  const compiled = buildQueryParams(input);
  const byName = new Map(compiled.map((cp) => [cp.name, cp]));
  const base: Record<string, ParamRef<unknown>> = {};
  return new Proxy(base, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const meta = byName.get(prop);
      return {
        _kind: 'ParamRef',
        name: prop,
        optional: meta?.optional ?? false,
      } satisfies ParamRef;
    },
  });
}

function buildAllEntitySelect(entity: EntityDef): ReadonlyArray<FieldRef> {
  const idBrand = extractEntityIdBrand(entity.fields);
  const seen = new Set<string>();
  const refs: FieldRef[] = [];
  for (const key of Object.keys(entity.fields)) {
    if (key === 'id' && idBrand) continue;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(makeFieldRef(entity.name, key));
    }
  }
  for (const key of Object.keys(resolveEntityComputedSpecs(entity))) {
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(makeFieldRef(entity.name, key));
    }
  }
  return refs;
}

function normalizeWherePredicates(
  predicates: ReadonlyArray<QueryPredicateIR>,
  params: ReadonlyArray<QueryParamIR>
): ReadonlyArray<QueryPredicateIR> {
  const optionalParams = new Set(params.filter((p) => p.optional).map((p) => p.name));
  return predicates.map((p) =>
    p.paramName && optionalParams.has(p.paramName) && !p.optional ? { ...p, optional: true } : p
  );
}

function buildQueryMapFromEntities<TMap extends Record<string, EntityDef>>(
  entities: TMap,
  opts?: {
    readonly limit?: number;
    readonly auth?: AuthGuardLike;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
  }
): {
  readonly [K in keyof TMap & string]: QueryDef<
    Record<string, never>,
    EntityRecordType<TMap[K]['fields'], TMap[K]['name']>,
    K
  >;
};
function buildQueryMapFromEntities(
  entities: Record<string, EntityDef>,
  opts?: {
    readonly limit?: number;
    readonly auth?: AuthGuardLike;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
  }
): object {
  const limit = opts?.limit ?? 200;
  const out: Record<string, QueryDef> = {};
  for (const [key, entity] of Object.entries(entities)) {
    out[key] = Query.records(key, {
      from: entity,
      limit,
      ...(opts?.auth ? { auth: opts.auth } : {}),
      ...(opts?.middleware ? { middleware: opts.middleware } : {}),
    });
  }
  return out;
}

function recordsQuery<
  E extends EntityDef,
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TName extends string = string,
>(
  name: TName,
  spec: {
    readonly from: E;
    readonly input?: S;
    readonly select?: undefined;
    readonly where?: (
      f: E['f'],
      entity: E,
      p: ParamRefsFromInput<S>
    ) => QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
    readonly sort?: (
      f: E['f'],
      entity: E
    ) => ReadonlyArray<{ readonly field: FieldRef; readonly order: 'asc' | 'desc' }>;
    readonly limit?: number;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
    readonly auth?: AuthGuardLike;
    readonly waitsFor?: ReadonlyArray<ProjectionDef>;
  }
): QueryDef<InferQueryInput<S>, EntityRecordType<E['fields'], E['name']>, TName>;
function recordsQuery<
  E extends EntityDef,
  S extends Schema.Decoder<unknown> | undefined = undefined,
  const TSelect extends ReadonlyArray<SelectEntry> = ReadonlyArray<SelectEntry>,
  TName extends string = string,
>(
  name: TName,
  spec: {
    readonly from: E;
    readonly input?: S;
    readonly select: (f: E['f'], entity: E) => TSelect;
    readonly where?: (
      f: E['f'],
      entity: E,
      p: ParamRefsFromInput<S>
    ) => QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
    readonly sort?: (
      f: E['f'],
      entity: E
    ) => ReadonlyArray<{ readonly field: FieldRef; readonly order: 'asc' | 'desc' }>;
    readonly limit?: number;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
    readonly auth?: AuthGuardLike;
    readonly waitsFor?: ReadonlyArray<ProjectionDef>;
  }
): QueryDef<InferQueryInput<S>, InferSelectRow<TSelect>, TName>;
function recordsQuery<
  E extends EntityDef,
  S extends Schema.Decoder<unknown> | undefined = undefined,
>(
  name: string,
  spec: {
    readonly from: E;
    readonly input?: S;
    readonly select?: (f: E['f'], entity: E) => ReadonlyArray<SelectEntry>;
    readonly where?: (
      f: E['f'],
      entity: E,
      p: ParamRefsFromInput<S>
    ) => QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
    readonly sort?: (
      f: E['f'],
      entity: E
    ) => ReadonlyArray<{ readonly field: FieldRef; readonly order: 'asc' | 'desc' }>;
    readonly limit?: number;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
    readonly auth?: AuthGuardLike;
    readonly waitsFor?: ReadonlyArray<ProjectionDef>;
  }
): QueryDef {
  const compiledParams = buildQueryParams(spec.input);
  const paramRefs = makeParamRefs(spec.input);
  const hasExplicitSelect = typeof spec.select === 'function';
  const select = hasExplicitSelect
    ? spec.select!(spec.from.f, spec.from)
    : buildAllEntitySelect(spec.from);
  const emptySelect = hasExplicitSelect && select.length === 0;
  const rawWhereRes = spec.where ? spec.where(spec.from.f, spec.from, paramRefs) : [];
  const rawWhere = Array.isArray(rawWhereRes) ? rawWhereRes : [rawWhereRes];
  const where = normalizeWherePredicates(rawWhere, compiledParams);
  const sort = spec.sort ? spec.sort(spec.from.f, spec.from) : [];
  const middlewareRoles = collectMiddlewareRoles(spec.middleware);
  const middlewarePolicies = collectMiddlewarePolicies(spec.middleware);
  return {
    _kind: 'Query',
    name,
    kind: 'records',
    from: spec.from,
    input: spec.input,
    select,
    ...(emptySelect ? { emptySelect: true } : {}),
    where,
    sort,
    limit: spec.limit,
    middleware: spec.middleware,
    auth: spec.auth,
    waitsFor: spec.waitsFor,
    toIR: () => ({
      name,
      kind: 'records',
      fromEntity: spec.from.name,
      params: compiledParams,
      select: mapSelectEntries(select),
      where,
      groupBy: [],
      aggregates: [],
      sort: sort.map((s) => ({
        field: s.field.__field,
        ...(s.field.__relation ? { relation: s.field.__relation } : {}),
        order: s.order,
      })),
      limit: spec.limit,
      middleware: collectMiddlewareNames(spec.middleware),
      ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
      ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
      ...(spec.auth ? { auth: compileAuthGuard(spec.auth) } : {}),
      waitsFor: (spec.waitsFor ?? []).map((p) => p.name),
      ...(emptySelect ? { emptySelect: true } : {}),
    }),
  };
}

export const Query = {
  records: recordsQuery,

  all<TMap extends Record<string, EntityDef>>(
    entities: TMap,
    opts?: {
      readonly limit?: number;
      readonly auth?: AuthGuardLike;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
    }
  ): {
    readonly [K in keyof TMap & string]: QueryDef<
      Record<string, never>,
      EntityRecordType<TMap[K]['fields'], TMap[K]['name']>,
      K
    >;
  } {
    return buildQueryMapFromEntities(entities, opts);
  },

  aggregate<
    E extends EntityDef,
    S extends Schema.Decoder<unknown> | undefined = undefined,
    const TGroupBy extends ReadonlyArray<SelectEntry> = readonly [],
    TMetrics extends Readonly<Record<string, QueryAggregateMetricSpec>> = Readonly<
      Record<string, QueryAggregateMetricSpec>
    >,
    TName extends string = string,
  >(
    name: TName,
    spec: {
      readonly from: E;
      readonly input?: S;
      readonly where?: (
        f: E['f'],
        entity: E,
        p: ParamRefsFromInput<S>
      ) => QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
      readonly groupBy?: (f: E['f'], entity: E) => TGroupBy;
      readonly metrics: (f: E['f'], entity: E, p: ParamRefsFromInput<S>) => TMetrics;
      readonly limit?: number;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
      readonly auth?: AuthGuardLike;
      readonly waitsFor?: ReadonlyArray<ProjectionDef>;
    }
  ): QueryDef<InferQueryInput<S>, InferAggregateRow<TGroupBy, TMetrics>, TName> {
    const compiledParams = buildQueryParams(spec.input);
    const paramRefs = makeParamRefs(spec.input);
    const rawWhereRes = spec.where ? spec.where(spec.from.f, spec.from, paramRefs) : [];
    const rawWhere = Array.isArray(rawWhereRes) ? rawWhereRes : [rawWhereRes];
    const where = normalizeWherePredicates(rawWhere, compiledParams);
    const groupBy = spec.groupBy ? spec.groupBy(spec.from.f, spec.from) : [];
    const metrics = spec.metrics(spec.from.f, spec.from, paramRefs);
    const aggregates: ReadonlyArray<QueryAggregateIR> = Object.entries(metrics).map(
      ([alias, m]) => ({
        alias,
        func: m.func,
        ...(m.field ? { field: m.field } : {}),
        ...(m.relation ? { relation: m.relation } : {}),
        ...(m.entity ? { entity: m.entity } : {}),
        ...(m.filter?.length ? { filter: normalizeWherePredicates(m.filter, compiledParams) } : {}),
      })
    );
    const middlewareRoles = collectMiddlewareRoles(spec.middleware);
    const middlewarePolicies = collectMiddlewarePolicies(spec.middleware);
    return {
      _kind: 'Query',
      name,
      kind: 'aggregate',
      from: spec.from,
      input: spec.input,
      where,
      groupBy,
      aggregates: metrics,
      limit: spec.limit,
      middleware: spec.middleware,
      auth: spec.auth,
      waitsFor: spec.waitsFor,
      toIR: () => ({
        name,
        kind: 'aggregate',
        fromEntity: spec.from.name,
        params: compiledParams,
        select: [],
        where,
        groupBy: mapGroupEntries(groupBy),
        aggregates,
        sort: [],
        ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
        middleware: collectMiddlewareNames(spec.middleware),
        ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
        ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
        ...(spec.auth ? { auth: compileAuthGuard(spec.auth) } : {}),
        waitsFor: (spec.waitsFor ?? []).map((p) => p.name),
      }),
    };
  },
} as const;

// ---------------------------------------------------------------------------
// Commands & Events
// ---------------------------------------------------------------------------

export type BuiltinDomainRejection =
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
  | DomainServiceError
  | DomainCommandError;

export type AllowedCommandErrors<
  TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
> = [TRejects] extends [ReadonlyArray<ErrorClass>]
  ? BuiltinDomainRejection | ErrorClassInstance<TRejects[number]>
  : BuiltinDomainRejection;

export type CommandReplyValue =
  | object
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | void;

export type CommandDecideFn<
  TInput = unknown,
  TReply = CommandReplyValue,
  TError extends DomainCoreError | Error = DomainCoreError | Error,
  TReqs = never,
  TEntity extends EntityLike = EntityLike,
  TEvents extends ReadonlyArray<EventDefLike> | undefined = undefined,
> = (
  ctx: TypedCommandDecideContext<TEntity, TEvents>,
  input: TInput
) => Effect.Effect<TReply, TError, TReqs>;

export type StoredCommandDecideFn = {
  bivarianceHack(
    ctx: CommandDecideContext,
    input: never
  ): Effect.Effect<CommandReplyValue, DomainCoreError | Error, object>;
}['bivarianceHack'];

type IsOptionalCreateSchema<S extends Schema.Top> = S extends {
  readonly '~type.optional': 'optional';
}
  ? true
  : [undefined] extends [Schema.Schema.Type<S>]
    ? true
    : false;

type WritableCreateKeys<F extends Record<string, Schema.Top>> = {
  [K in keyof F & string]: K extends 'id'
    ? never
    : IsReadOnlyFieldSchema<F[K]> extends true
      ? never
      : K;
}[keyof F & string];

type RequiredCreateKeys<F extends Record<string, Schema.Top>> = {
  [K in WritableCreateKeys<F>]: IsOptionalCreateSchema<F[K]> extends true ? never : K;
}[WritableCreateKeys<F>];

type OptionalCreateKeys<F extends Record<string, Schema.Top>> = Exclude<
  WritableCreateKeys<F>,
  RequiredCreateKeys<F>
>;

export type EntityCreateInput<E extends EntityLike = EntityLike> = string extends keyof E['fields']
  ? Record<string, unknown>
  : SimplifyRecord<
      {
        readonly [K in RequiredCreateKeys<E['fields']>]: Schema.Schema.Type<E['fields'][K]>;
      } & {
        readonly [K in OptionalCreateKeys<E['fields']>]?: Schema.Schema.Type<E['fields'][K]>;
      } & {
        readonly id?: EntityRecordId<E['fields'], E['name']>;
      }
    >;

export type CommandDef<
  TReqs = object,
  TInput = unknown,
  TReply = CommandReplyValue,
  TRejects extends string = string,
> = {
  readonly _kind: 'Command';
  readonly name: string;
  readonly kind: 'create' | 'update' | 'delete' | 'custom';
  readonly target: EntityDef;
  readonly input?: Schema.Decoder<unknown>;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
  readonly auth?: AuthGuardLike;
  readonly rejects?: ReadonlyArray<ErrorClass>;
  readonly emits?: ReadonlyArray<EventDef>;
  readonly guard?: ReadonlyArray<QueryPredicateIR>;
  readonly patch?: Readonly<Record<string, unknown>>;
  readonly decide?: StoredCommandDecideFn;
  readonly _reqs?: TReqs;
  readonly _inputType?: TInput;
  readonly _replyType?: TReply;
  readonly _rejectTags?: TRejects;
  readonly toIR: () => CompiledCommandIR;
};

export type CommandInputType<C> =
  C extends CommandDef<unknown, infer TInput, unknown, string> ? TInput : unknown;

export type CommandReplyType<C> =
  C extends CommandDef<unknown, unknown, infer TReply, string> ? TReply : CommandReplyValue;

export type CommandRejectsType<C> =
  C extends CommandDef<unknown, unknown, unknown, infer TRejects> ? TRejects : string;

function toStoredDecideFn(decide: unknown): StoredCommandDecideFn | undefined;
function toStoredDecideFn(decide: unknown): unknown {
  return decide;
}

function buildCommandIR(params: {
  readonly name: string;
  readonly kind: CompiledCommandIR['kind'];
  readonly target: EntityDef;
  readonly input?: Schema.Decoder<unknown>;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
  readonly auth?: AuthGuardLike;
  readonly rejects?: ReadonlyArray<ErrorClass>;
  readonly emits?: ReadonlyArray<EventDef>;
  readonly guard?: ReadonlyArray<QueryPredicateIR>;
  readonly patch?: Readonly<Record<string, unknown>>;
  readonly hasDecideHandler: boolean;
}): CompiledCommandIR {
  const middlewareRoles = collectMiddlewareRoles(params.middleware);
  const middlewarePolicies = collectMiddlewarePolicies(params.middleware);
  const inputFields = params.input ? extractTypedStructFields(params.input) : undefined;
  const emits =
    params.emits && params.emits.length > 0 ? params.emits.map((e) => e.name) : undefined;
  return {
    name: params.name,
    kind: params.kind,
    targetEntity: params.target.name,
    middleware: collectMiddlewareNames(params.middleware),
    ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
    ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
    ...(params.auth ? { auth: compileAuthGuard(params.auth) } : {}),
    rejects: (params.rejects ?? []).map((r) => r.name),
    ...(params.guard ? { guard: params.guard } : {}),
    ...(params.patch ? { patch: params.patch } : {}),
    hasDecideHandler: params.hasDecideHandler,
    inputSchema: params.input,
    ...(inputFields ? { inputFields } : {}),
    ...(emits ? { emits } : {}),
  };
}

function toOptionalStructField(field: Schema.Top): Schema.Top {
  if (SchemaAST.isOptional(field.ast)) {
    return field;
  }
  return Schema.optional(field);
}

function toPascalSuffix(raw: string): string {
  const parts = raw.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const joined = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return joined || 'Entity';
}

function toCamelPrefix(raw: string): string {
  const pascal = toPascalSuffix(raw);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function toSchemaDecoder(schema: Schema.Top): Schema.Decoder<unknown>;
function toSchemaDecoder(schema: Schema.Top): object {
  return schema;
}

function isExternalEntityDef(entity: EntityDef): boolean {
  return 'ownership' in entity && entity.ownership === 'external';
}

function deriveCrudInputSchemas<E extends EntityDef>(
  entity: E
): {
  readonly createInput: Schema.Decoder<EntityCreateInput<E>>;
  readonly updateInput: Schema.Decoder<{ readonly id: EntityId<E> } & EntityPatchType<E['fields']>>;
  readonly deleteInput: Schema.Decoder<{ readonly id: EntityId<E> }>;
};
function deriveCrudInputSchemas(entity: EntityDef): {
  readonly createInput: Schema.Decoder<unknown>;
  readonly updateInput: Schema.Decoder<unknown>;
  readonly deleteInput: Schema.Decoder<unknown>;
} {
  const idSchema = entity.id ?? entity.idSchema ?? entityId(entity);
  if (isExternalEntityDef(entity)) {
    return {
      createInput: toSchemaDecoder(Schema.Struct({})),
      updateInput: toSchemaDecoder(Schema.Struct({ id: idSchema })),
      deleteInput: toSchemaDecoder(Schema.Struct({ id: idSchema })),
    };
  }
  const compiled = compileEntityFieldsFromSchema(entity.fields, new Map(), entity.name);
  const createFields: Record<string, Schema.Top> = {};
  const updateFields: Record<string, Schema.Top> = { id: idSchema };

  for (const fieldIr of compiled.fields) {
    if (!isWritableFieldIR(fieldIr)) {
      continue;
    }
    const rawField = entity.fields[fieldIr.logicalName];
    if (!rawField) continue;
    createFields[fieldIr.logicalName] = rawField;
    if (fieldIr.logicalName !== 'id') {
      updateFields[fieldIr.logicalName] = toOptionalStructField(rawField);
    }
  }

  return {
    createInput: toSchemaDecoder(Schema.Struct(createFields)),
    updateInput: toSchemaDecoder(Schema.Struct(updateFields)),
    deleteInput: toSchemaDecoder(Schema.Struct({ id: idSchema })),
  };
}

function resolveDeleteInputSchema(
  explicit: Schema.Decoder<unknown> | undefined,
  target: EntityDef
): Schema.Decoder<unknown> {
  return explicit ?? toSchemaDecoder(Schema.Struct({ id: entityId(target) }));
}

function deleteCommand<
  E extends EntityDef,
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TEvents extends ReadonlyArray<EventDef> | undefined = undefined,
  TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
  TReply extends CommandReplyValue = { readonly id: EntityId<E>; readonly deleted: boolean },
  TReqs = never,
>(
  name: string,
  spec: {
    readonly target: E;
    readonly input?: S;
    readonly guard?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
    readonly auth?: AuthGuardLike;
    readonly rejects?: TRejects;
    readonly emits?: TEvents;
    readonly decide?: (
      ctx: TypedCommandDecideContext<E, TEvents>,
      input: [S] extends [Schema.Decoder<unknown>]
        ? Schema.Schema.Type<S>
        : { readonly id: EntityId<E> }
    ) => Effect.Effect<TReply, AllowedCommandErrors<TRejects>, TReqs>;
  }
): CommandDef<
  TReqs,
  [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : { readonly id: EntityId<E> },
  TReply,
  ExtractRejectTags<TRejects>
> {
  const inputSchema = resolveDeleteInputSchema(spec.input, spec.target);
  const rawGuard = spec.guard ? spec.guard(spec.target.f) : undefined;
  const guard = rawGuard ? (Array.isArray(rawGuard) ? rawGuard : [rawGuard]) : undefined;
  return {
    _kind: 'Command',
    name,
    kind: 'delete',
    target: spec.target,
    input: inputSchema,
    middleware: spec.middleware,
    auth: spec.auth,
    rejects: spec.rejects,
    emits: spec.emits,
    guard,
    decide: toStoredDecideFn(spec.decide),
    toIR: () =>
      buildCommandIR({
        name,
        kind: 'delete',
        target: spec.target,
        input: inputSchema,
        middleware: spec.middleware,
        auth: spec.auth,
        rejects: spec.rejects,
        emits: spec.emits,
        guard,
        hasDecideHandler: Boolean(spec.decide),
      }),
  };
}

export const Command = {
  create<
    E extends EntityDef,
    S extends Schema.Decoder<unknown> | undefined = undefined,
    TEvents extends ReadonlyArray<EventDef> | undefined = undefined,
    TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
    TReply extends CommandReplyValue = EntityRecordType<E['fields'], E['name']>,
    TReqs = never,
  >(
    name: string,
    spec: {
      readonly target: E;
      readonly input?: S;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
      readonly auth?: AuthGuardLike;
      readonly rejects?: TRejects;
      readonly emits?: TEvents;
      readonly decide?: (
        ctx: TypedCommandDecideContext<E, TEvents>,
        input: [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : EntityCreateInput<E>
      ) => Effect.Effect<TReply, AllowedCommandErrors<TRejects>, TReqs>;
    }
  ): CommandDef<
    TReqs,
    [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : EntityCreateInput<E>,
    TReply,
    ExtractRejectTags<TRejects>
  > {
    return {
      _kind: 'Command',
      name,
      kind: 'create',
      target: spec.target,
      input: spec.input,
      middleware: spec.middleware,
      auth: spec.auth,
      rejects: spec.rejects,
      emits: spec.emits,
      decide: toStoredDecideFn(spec.decide),
      toIR: () =>
        buildCommandIR({
          name,
          kind: 'create',
          target: spec.target,
          input: spec.input,
          middleware: spec.middleware,
          auth: spec.auth,
          rejects: spec.rejects,
          emits: spec.emits,
          hasDecideHandler: Boolean(spec.decide),
        }),
    };
  },

  update<
    E extends EntityDef,
    S extends Schema.Decoder<unknown> | undefined = undefined,
    TEvents extends ReadonlyArray<EventDef> | undefined = undefined,
    TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
    TReply extends CommandReplyValue = EntityRecordType<E['fields'], E['name']>,
    TReqs = never,
  >(
    name: string,
    spec: {
      readonly target: E;
      readonly input?: S;
      readonly guard?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
      readonly patch?: EntityPatchType<E['fields']>;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
      readonly auth?: AuthGuardLike;
      readonly rejects?: TRejects;
      readonly emits?: TEvents;
      readonly decide?: (
        ctx: TypedCommandDecideContext<E, TEvents>,
        input: [S] extends [Schema.Decoder<unknown>]
          ? Schema.Schema.Type<S>
          : { readonly id: EntityId<E> } & EntityPatchType<E['fields']>
      ) => Effect.Effect<TReply, AllowedCommandErrors<TRejects>, TReqs>;
    }
  ): CommandDef<
    TReqs,
    [S] extends [Schema.Decoder<unknown>]
      ? Schema.Schema.Type<S>
      : { readonly id: EntityId<E> } & EntityPatchType<E['fields']>,
    TReply,
    ExtractRejectTags<TRejects>
  > {
    const rawGuard = spec.guard ? spec.guard(spec.target.f) : undefined;
    const guard = rawGuard ? (Array.isArray(rawGuard) ? rawGuard : [rawGuard]) : undefined;
    return {
      _kind: 'Command',
      name,
      kind: 'update',
      target: spec.target,
      input: spec.input,
      middleware: spec.middleware,
      auth: spec.auth,
      rejects: spec.rejects,
      emits: spec.emits,
      guard,
      patch: spec.patch,
      decide: toStoredDecideFn(spec.decide),
      toIR: () =>
        buildCommandIR({
          name,
          kind: 'update',
          target: spec.target,
          input: spec.input,
          middleware: spec.middleware,
          auth: spec.auth,
          rejects: spec.rejects,
          emits: spec.emits,
          guard,
          patch: spec.patch,
          hasDecideHandler: Boolean(spec.decide),
        }),
    };
  },

  delete: deleteCommand,
  remove: deleteCommand,

  transition<
    E extends EntityDef,
    K extends keyof E['fields'] & string,
    S extends Schema.Decoder<unknown> | undefined = undefined,
    TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
  >(
    name: string,
    spec: TransitionCommandSpec<E, K, S, TRejects>
  ): TransitionCommandDef<
    never,
    [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : { readonly id: EntityId<E> },
    EntityRecordType<E['fields'], E['name']>,
    ExtractRejectTags<TRejects, 'InvalidTransition'>
  > {
    return defineTransitionCommand(name, spec, { buildCommandIR });
  },

  crud<E extends EntityDef>(
    entity: E,
    opts?: {
      readonly prefix?: string;
      readonly auth?: AuthGuardLike;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
    }
  ): {
    readonly create: CommandDef<
      never,
      EntityCreateInput<E>,
      EntityRecordType<E['fields'], E['name']>,
      BuiltinCommandRejectTag
    >;
    readonly update: CommandDef<
      never,
      { readonly id: EntityId<E> } & EntityPatchType<E['fields']>,
      EntityRecordType<E['fields'], E['name']>,
      BuiltinCommandRejectTag
    >;
    readonly delete: CommandDef<
      never,
      { readonly id: EntityId<E> },
      { readonly id: EntityId<E>; readonly deleted: boolean },
      BuiltinCommandRejectTag
    >;
  } {
    const entitySuffix = toPascalSuffix(entity.name);
    const prefix = opts?.prefix ? toCamelPrefix(opts.prefix) : '';
    const createName = prefix ? `${prefix}Create${entitySuffix}` : `create${entitySuffix}`;
    const updateName = prefix ? `${prefix}Update${entitySuffix}` : `update${entitySuffix}`;
    const deleteName = prefix ? `${prefix}Delete${entitySuffix}` : `delete${entitySuffix}`;
    const { createInput, updateInput, deleteInput } = deriveCrudInputSchemas(entity);
    const commonOpts = {
      target: entity,
      ...(opts?.auth ? { auth: opts.auth } : {}),
      ...(opts?.middleware ? { middleware: opts.middleware } : {}),
    };
    return {
      create: Command.create(createName, { ...commonOpts, input: createInput }),
      update: Command.update(updateName, { ...commonOpts, input: updateInput }),
      delete: Command.delete(deleteName, { ...commonOpts, input: deleteInput }),
    };
  },

  custom<
    E extends EntityDef,
    S extends Schema.Decoder<unknown> | undefined = undefined,
    TEvents extends ReadonlyArray<EventDef> | undefined = undefined,
    TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
    TReply extends CommandReplyValue = CommandReplyValue,
    TReqs = never,
  >(
    name: string,
    spec: {
      readonly target: E;
      readonly input?: S;
      readonly middleware?: ReadonlyArray<MiddlewareLike>;
      readonly auth?: AuthGuardLike;
      readonly rejects?: TRejects;
      readonly emits?: TEvents;
      readonly decide: (
        ctx: TypedCommandDecideContext<E, TEvents>,
        input: [S] extends [Schema.Decoder<unknown>]
          ? Schema.Schema.Type<S>
          : Record<string, unknown>
      ) => Effect.Effect<TReply, AllowedCommandErrors<TRejects>, TReqs>;
    }
  ): CommandDef<
    TReqs,
    [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : Record<string, unknown>,
    TReply,
    ExtractRejectTags<TRejects>
  > {
    return {
      _kind: 'Command',
      name,
      kind: 'custom',
      target: spec.target,
      input: spec.input,
      middleware: spec.middleware,
      auth: spec.auth,
      rejects: spec.rejects,
      emits: spec.emits,
      decide: toStoredDecideFn(spec.decide),
      toIR: () =>
        buildCommandIR({
          name,
          kind: 'custom',
          target: spec.target,
          input: spec.input,
          middleware: spec.middleware,
          auth: spec.auth,
          rejects: spec.rejects,
          emits: spec.emits,
          hasDecideHandler: true,
        }),
    };
  },
} as const;

export type EventDef<
  E extends EntityDef = EntityDef,
  Name extends string = string,
  TPayload = Record<string, unknown>,
> = EventDefLike<Name, TPayload> & {
  readonly triggerKind: CompiledEventIR['triggerKind'];
  readonly entity: E;
  readonly when?: ReadonlyArray<QueryPredicateIR>;
  readonly conjunction?: 'and' | 'or';
  readonly watchFields?: ReadonlyArray<string>;
  readonly schedule?: CompiledScheduledTriggerIR;
  readonly buttonClick?: ButtonClickTriggerIR;
  readonly formSubmitted?: FormSubmittedTriggerIR;
  readonly webhook?: WebhookTriggerIR;
  readonly connectorEvent?: ConnectorEventTriggerIR;
  readonly emailReceived?: EmailReceivedTriggerIR;
  readonly toIR: () => CompiledEventIR;
};

const EMPTY_SCHEDULE_ENTITY = Entity('__Schedule__', {});

function normalizePredicatesList(
  raw: ReadonlyArray<QueryPredicateIR> | QueryPredicateIR | undefined
): ReadonlyArray<QueryPredicateIR> | undefined {
  if (!raw) return undefined;
  if ('field' in raw && 'operator' in raw) return [raw];
  return raw;
}

function toTypedEventPayloadSchema<P>(
  payload: Schema.Decoder<unknown> | undefined
): Schema.Decoder<P> | undefined;
function toTypedEventPayloadSchema(
  payload: Schema.Decoder<unknown> | undefined
): Schema.Decoder<unknown> | undefined {
  return payload;
}

export const Event = {
  recordCreated<E extends EntityDef, Name extends string = string>(
    name: Name,
    entity: E,
    opts?: {
      readonly filter?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
      readonly conjunction?: 'and' | 'or';
    }
  ): EventDef<E, Name> {
    const when = opts?.filter ? normalizePredicatesList(opts.filter(entity.f)) : undefined;
    return {
      _kind: 'Event',
      name,
      triggerKind: 'recordCreated',
      entity,
      ...(when ? { when } : {}),
      ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      toIR: () => ({
        name,
        triggerKind: 'recordCreated',
        entity: entity.name,
        ...(when ? { when } : {}),
        ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      }),
    };
  },
  recordUpdated<E extends EntityDef, Name extends string = string>(
    name: Name,
    entity: E,
    opts?: {
      readonly watch?: (f: E['f']) => ReadonlyArray<FieldRef<unknown>> | FieldRef<unknown>;
      readonly filter?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
      readonly conjunction?: 'and' | 'or';
    }
  ): EventDef<E, Name> {
    const rawWatch = opts?.watch ? opts.watch(entity.f) : undefined;
    const watchFields = rawWatch
      ? (Array.isArray(rawWatch) ? rawWatch : [rawWatch]).map((r) => r.__field)
      : undefined;
    const when = opts?.filter ? normalizePredicatesList(opts.filter(entity.f)) : undefined;
    return {
      _kind: 'Event',
      name,
      triggerKind: 'recordUpdated',
      entity,
      ...(when ? { when } : {}),
      ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      ...(watchFields ? { watchFields } : {}),
      toIR: () => ({
        name,
        triggerKind: 'recordUpdated',
        entity: entity.name,
        ...(when ? { when } : {}),
        ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
        ...(watchFields ? { watchFields } : {}),
      }),
    };
  },
  recordMatches<E extends EntityDef, Name extends string = string>(
    name: Name,
    entity: E,
    when: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR,
    opts?: { readonly conjunction?: 'and' | 'or' }
  ): EventDef<E, Name> {
    const list = normalizePredicatesList(when(entity.f)) ?? [];
    return {
      _kind: 'Event',
      name,
      triggerKind: 'recordMatches',
      entity,
      when: list,
      ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      toIR: () => ({
        name,
        triggerKind: 'recordMatches',
        entity: entity.name,
        when: list,
        ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      }),
    };
  },
  scheduled<Name extends string = string>(
    name: Name,
    spec: {
      readonly cron?: string;
      readonly timing?: ScheduledTimingIR;
      readonly timezone?: string;
      readonly starting?: string;
      readonly ending?: string;
    }
  ): EventDef<EntityDef, Name> {
    const schedule: CompiledScheduledTriggerIR = {
      ...(spec.cron ? { cron: spec.cron } : {}),
      ...(spec.timing ? { timing: spec.timing } : {}),
      ...(spec.timezone ? { timezone: spec.timezone } : {}),
      ...(spec.starting ? { starting: spec.starting } : {}),
      ...(spec.ending ? { ending: spec.ending } : {}),
    };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'scheduledTime',
      entity: EMPTY_SCHEDULE_ENTITY,
      schedule,
      toIR: () => ({
        name,
        triggerKind: 'scheduledTime',
        entity: '',
        schedule,
      }),
    };
  },
  buttonClick<E extends EntityDef, Name extends string = string>(
    name: Name,
    entity: E,
    buttonField: (keyof E['fields'] & string) | FieldRef<unknown>,
    opts?: ButtonClickEventOpts<E>
  ): EventDef<E, Name> {
    const fieldName = typeof buttonField === 'string' ? buttonField : buttonField.__field;
    const when = opts?.filter ? normalizePredicatesList(opts.filter(entity.f)) : undefined;
    const buttonClickMeta: ButtonClickTriggerIR = { buttonField: fieldName };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'buttonClick',
      entity,
      ...(when ? { when } : {}),
      ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
      watchFields: [fieldName],
      buttonClick: buttonClickMeta,
      toIR: () => ({
        name,
        triggerKind: 'buttonClick',
        entity: entity.name,
        ...(when ? { when } : {}),
        ...(opts?.conjunction ? { conjunction: opts.conjunction } : {}),
        watchFields: [fieldName],
        buttonClick: buttonClickMeta,
      }),
    };
  },
  formSubmitted<E extends EntityDef, Name extends string = string>(
    name: Name,
    entity: E,
    formViewName: string
  ): EventDef<E, Name> {
    const formSubmittedMeta: FormSubmittedTriggerIR = { formView: formViewName };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'formSubmitted',
      entity,
      formSubmitted: formSubmittedMeta,
      toIR: () => ({
        name,
        triggerKind: 'formSubmitted',
        entity: entity.name,
        formSubmitted: formSubmittedMeta,
      }),
    };
  },
  webhook<Name extends string = string>(
    name: Name,
    opts?: WebhookEventSpec
  ): EventDef<EntityDef, Name> {
    const payload = opts?.payloadSchema
      ? Schema.isSchema(opts.payloadSchema)
        ? extractTypedStructFields(toSchemaDecoder(opts.payloadSchema))
        : [...opts.payloadSchema]
      : undefined;
    const webhookMeta: WebhookTriggerIR = {
      authorizationType: opts?.secret ? 'bearer' : 'none',
      ...(opts?.secret ? { secret: opts.secret } : {}),
      ...(payload ? { payload } : {}),
      ...(opts?.response ? { response: opts.response } : {}),
    };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'webhook',
      entity: EMPTY_SCHEDULE_ENTITY,
      webhook: webhookMeta,
      toIR: () => ({
        name,
        triggerKind: 'webhook',
        entity: '',
        ...(payload ? { payload } : {}),
        webhook: webhookMeta,
      }),
    };
  },
  connectorEvent<Name extends string = string>(
    name: Name,
    spec: ConnectorEventSpec
  ): EventDef<EntityDef, Name> {
    const connectorMeta: ConnectorEventTriggerIR = {
      toolkit: spec.toolkit,
      eventType: spec.eventType,
      ...(spec.alias ? { alias: spec.alias } : {}),
      ...(spec.filter ? { filter: { ...spec.filter } } : {}),
      ...(spec.eventConfig ? { eventConfig: { ...spec.eventConfig } } : {}),
    };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'connectorEvent',
      entity: EMPTY_SCHEDULE_ENTITY,
      connectorEvent: connectorMeta,
      toIR: () => ({
        name,
        triggerKind: 'connectorEvent',
        entity: '',
        connectorEvent: connectorMeta,
      }),
    };
  },
  emailReceived<Name extends string = string>(
    name: Name,
    opts?: EmailReceivedEventSpec
  ): EventDef<EntityDef, Name> {
    const emailMeta: EmailReceivedTriggerIR = {
      ...(opts?.filter ? { filter: { ...opts.filter } } : {}),
      ...(opts?.connection ? { connection: { ...opts.connection } } : {}),
      ...(opts?.mailbox ? { mailbox: opts.mailbox } : {}),
      ...(opts?.pollIntervalMinutes !== undefined
        ? { pollIntervalMinutes: opts.pollIntervalMinutes }
        : {}),
    };
    return {
      _kind: 'Event',
      name,
      triggerKind: 'emailReceived',
      entity: EMPTY_SCHEDULE_ENTITY,
      emailReceived: emailMeta,
      toIR: () => ({
        name,
        triggerKind: 'emailReceived',
        entity: '',
        emailReceived: emailMeta,
      }),
    };
  },
  domain<
    E extends EntityDef,
    Name extends string = string,
    P extends Schema.Decoder<unknown> | undefined = undefined,
  >(
    name: Name,
    entity: E,
    payload?: P
  ): EventDef<
    E,
    Name,
    P extends Schema.Decoder<unknown> ? Schema.Schema.Type<P> : Record<string, unknown>
  > {
    const payloadFields = payload ? extractTypedStructFields(payload) : undefined;
    const typedSchema =
      toTypedEventPayloadSchema<
        P extends Schema.Decoder<unknown> ? Schema.Schema.Type<P> : Record<string, unknown>
      >(payload);
    return {
      _kind: 'Event',
      name,
      triggerKind: 'domainEvent',
      entity,
      ...(typedSchema ? { payloadSchema: typedSchema } : {}),
      toIR: () => ({
        name,
        triggerKind: 'domainEvent',
        entity: entity.name,
        channel: name,
        ...(payloadFields ? { payload: payloadFields } : {}),
      }),
    };
  },
} as const;

export type WorkflowDef<E extends EntityDef = EntityDef> = {
  readonly _kind: 'Workflow';
  readonly name: string;
  readonly event: EventDef<E>;
  readonly description?: string;
  readonly active?: boolean;
  readonly run?: WorkflowRunFn<E>;
  readonly steps: ReadonlyArray<WorkflowStepIR>;
  readonly emits?: ReadonlyArray<EventDef>;
  readonly async?: boolean;
  readonly toIR: () => CompiledWorkflowIR;
};

function normalizeRecordFieldsToIR(
  fields: Readonly<Record<string, unknown>>
): Readonly<Record<string, WorkflowValueIR | null>> {
  const out: Record<string, WorkflowValueIR | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    const norm = normalizeWorkflowValue(v);
    if (norm !== undefined) out[k] = norm;
  }
  return out;
}

export const Workflow = {
  on<E extends EntityDef>(
    name: string,
    event: EventDef<E>,
    runOrSteps: WorkflowRunFn<E> | ReadonlyArray<WorkflowStepIR>,
    options?: {
      readonly description?: string;
      readonly active?: boolean;
      readonly emits?: ReadonlyArray<EventDef>;
      readonly async?: boolean;
    }
  ): WorkflowDef<E> {
    const isRunFn = typeof runOrSteps === 'function';
    const isNonEntityTrigger =
      event.triggerKind === 'scheduledTime' ||
      event.triggerKind === 'webhook' ||
      event.triggerKind === 'connectorEvent' ||
      event.triggerKind === 'emailReceived';
    const traced = isRunFn
      ? traceWorkflowEffect({
          triggerKind: event.triggerKind,
          entity: isNonEntityTrigger ? undefined : event.entity,
          run: runOrSteps,
        })
      : undefined;
    const steps: ReadonlyArray<WorkflowStepIR> = traced ? traced.steps : isRunFn ? [] : runOrSteps;
    const emits =
      options?.emits && options.emits.length > 0 ? options.emits.map((e) => e.name) : undefined;
    return {
      _kind: 'Workflow',
      name,
      event,
      ...(options?.description ? { description: options.description } : {}),
      ...(options?.active !== undefined ? { active: options.active } : {}),
      ...(isRunFn ? { run: runOrSteps } : {}),
      steps,
      emits: options?.emits,
      async: options?.async,
      toIR: () => ({
        name,
        event: event.name,
        ...(options?.description ? { description: options.description } : {}),
        ...(options?.active !== undefined ? { active: options.active } : {}),
        ...(isRunFn ? { hasRunHandler: true } : {}),
        ...(traced?.error ? { traceError: traced.error } : {}),
        steps,
        ...(emits ? { emits } : {}),
        ...(options?.async !== undefined ? { async: options.async } : {}),
      }),
    };
  },
  define<E extends EntityDef>(
    name: string,
    spec: {
      readonly on: EventDef<E>;
      readonly description?: string;
      readonly active?: boolean;
      readonly run?: {
        bivarianceHack(ctx: WorkflowRunContext<E>): Effect.Effect<WorkflowBranchOutcome, never>;
      }['bivarianceHack'];
      readonly steps?: ReadonlyArray<WorkflowStepIR>;
      readonly emits?: ReadonlyArray<EventDef>;
      readonly async?: boolean;
    }
  ): WorkflowDef<E> {
    const runOrSteps = spec.run ?? spec.steps ?? [];
    return Workflow.on(name, spec.on, runOrSteps, {
      description: spec.description,
      active: spec.active,
      emits: spec.emits,
      async: spec.async,
    });
  },
  sendEmail(opts: {
    readonly to?: WorkflowValueInput<string>;
    readonly cc?: WorkflowValueInput<string>;
    readonly bcc?: WorkflowValueInput<string>;
    readonly sender?: WorkflowValueInput<string>;
    readonly senderName?: WorkflowValueInput<string>;
    readonly replyTo?: WorkflowValueInput<string>;
    readonly subject: WorkflowValueInput<string>;
    readonly body?: WorkflowValueInput<string>;
  }): WorkflowStepIR {
    const to = normalizeWorkflowValue(opts.to);
    const cc = normalizeWorkflowValue(opts.cc);
    const bcc = normalizeWorkflowValue(opts.bcc);
    const sender = normalizeWorkflowValue(opts.sender);
    const senderName = normalizeWorkflowValue(opts.senderName);
    const replyTo = normalizeWorkflowValue(opts.replyTo);
    const subject = normalizeWorkflowValue(opts.subject);
    const body = normalizeWorkflowValue(opts.body);
    return {
      kind: 'sendEmail',
      ...(to !== undefined ? { to } : {}),
      ...(cc !== undefined ? { cc } : {}),
      ...(bcc !== undefined ? { bcc } : {}),
      ...(sender !== undefined ? { sender } : {}),
      ...(senderName !== undefined ? { senderName } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(subject !== undefined ? { subject } : {}),
      ...(body !== undefined ? { body } : {}),
    };
  },
  createRecord<E extends EntityDef>(
    target: E,
    fields: Readonly<{ [K in keyof E['fields'] & string]?: unknown }>
  ): WorkflowStepIR {
    return {
      kind: 'createRecord',
      targetEntity: target.name,
      fields: normalizeRecordFieldsToIR(fields),
    };
  },
  updateRecord<E extends EntityDef>(
    target: E,
    fields: Readonly<{ [K in keyof E['fields'] & string]?: unknown }>
  ): WorkflowStepIR {
    return {
      kind: 'updateRecord',
      targetEntity: target.name,
      fields: normalizeRecordFieldsToIR(fields),
    };
  },
  httpRequest(opts: { readonly url: string; readonly method?: string }): WorkflowStepIR {
    return { kind: 'httpRequest', ...opts };
  },
  script(code: string): WorkflowStepIR {
    return { kind: 'script', script: code };
  },
} as const;

export type RoutineDef = {
  readonly _kind: 'Routine';
  readonly name: string;
  readonly cron?: string;
  readonly rrules?: ReadonlyArray<string>;
  readonly timezone?: string;
  readonly starting?: string;
  readonly ending?: string;
  readonly chatMode?: 'new' | 'continue';
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'max';
  readonly active?: boolean;
  readonly reads: ReadonlyArray<QueryDef>;
  readonly commands?: ReadonlyArray<CommandDef>;
  readonly goal: string;
  readonly goalParts?: ReadonlyArray<RoutinePromptPartIR>;
  readonly toIR: () => CompiledRoutineIR;
};

export const Routine = {
  schedule(
    name: string,
    spec: {
      readonly cron?: string;
      readonly rrules?: ReadonlyArray<string>;
      readonly timezone?: string;
      readonly starting?: string;
      readonly ending?: string;
      readonly chatMode?: 'new' | 'continue';
      readonly model?: string;
      readonly effort?: 'low' | 'medium' | 'high' | 'max';
      readonly active?: boolean;
      readonly reads?: ReadonlyArray<QueryDef>;
      readonly commands?: ReadonlyArray<CommandDef>;
      readonly goal: string | ((ctx: RoutinePromptContext) => string | RoutinePromptExprIR);
    }
  ): RoutineDef {
    const reads = spec.reads ?? [];
    let resolvedGoal: string;
    let goalParts: ReadonlyArray<RoutinePromptPartIR> | undefined;
    if (typeof spec.goal === 'function') {
      const evaluated = spec.goal(createRoutinePromptContext());
      if (isRoutinePromptExpr(evaluated)) {
        goalParts = evaluated.parts;
        resolvedGoal = renderFallbackRoutinePrompt(evaluated.parts);
      } else {
        resolvedGoal = String(evaluated);
      }
    } else {
      resolvedGoal = spec.goal;
    }
    return {
      _kind: 'Routine',
      name,
      ...(spec.cron ? { cron: spec.cron } : {}),
      ...(spec.rrules ? { rrules: spec.rrules } : {}),
      ...(spec.timezone ? { timezone: spec.timezone } : {}),
      ...(spec.starting ? { starting: spec.starting } : {}),
      ...(spec.ending ? { ending: spec.ending } : {}),
      ...(spec.chatMode ? { chatMode: spec.chatMode } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(spec.active !== undefined ? { active: spec.active } : {}),
      reads,
      commands: spec.commands,
      goal: resolvedGoal,
      ...(goalParts ? { goalParts } : {}),
      toIR: () => ({
        name,
        ...(spec.cron ? { cron: spec.cron } : {}),
        ...(spec.rrules ? { rrules: spec.rrules } : {}),
        ...(spec.timezone ? { timezone: spec.timezone } : {}),
        ...(spec.starting ? { starting: spec.starting } : {}),
        ...(spec.ending ? { ending: spec.ending } : {}),
        ...(spec.chatMode ? { chatMode: spec.chatMode } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.effort ? { effort: spec.effort } : {}),
        ...(spec.active !== undefined ? { active: spec.active } : {}),
        reads: reads.map((q) => q.name),
        commands: (spec.commands ?? []).map((c) => c.name),
        goal: resolvedGoal,
        ...(goalParts ? { goalParts } : {}),
      }),
    };
  },
} as const;

export type ProjectionDef = {
  readonly _kind: 'Projection';
  readonly name: string;
  readonly version: number;
  readonly onEvent: EventDef;
  readonly writesTo: EntityDef;
  readonly apply: (
    store: {
      upsertIncrement: (key: Record<string, unknown>, increments: Record<string, number>) => void;
    },
    payload: Record<string, unknown>
  ) => void;
  readonly toIR: () => CompiledProjectionIR;
};

export const Projection = {
  on(
    name: string,
    spec: {
      readonly onEvent: EventDef;
      readonly writesTo: EntityDef;
      readonly version?: number;
      readonly apply: ProjectionDef['apply'];
    }
  ): ProjectionDef {
    const version = spec.version ?? 1;
    return {
      _kind: 'Projection',
      name,
      version,
      onEvent: spec.onEvent,
      writesTo: spec.writesTo,
      apply: spec.apply,
      toIR: () => ({
        name,
        version,
        onEvent: spec.onEvent.name,
        writesTo: spec.writesTo.name,
      }),
    };
  },
} as const;

export type ApiDef = {
  readonly _kind: 'Api';
  readonly name: string;
  readonly queries: ReadonlyArray<QueryDef>;
  readonly commands: ReadonlyArray<CommandDef>;
  readonly auth?: AuthGuardLike;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
  readonly toIR: () => CompiledApiIR;
};

export function Api(
  name: string,
  spec: {
    readonly queries?: ReadonlyArray<QueryDef>;
    readonly commands?: ReadonlyArray<CommandDef>;
    readonly auth?: AuthGuardLike;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
  }
): ApiDef {
  const queries = spec.queries ?? [];
  const commands = spec.commands ?? [];
  const middlewarePolicies = collectMiddlewarePolicies(spec.middleware);
  return {
    _kind: 'Api',
    name,
    queries,
    commands,
    auth: spec.auth,
    middleware: spec.middleware,
    toIR: () => ({
      name,
      queries: queries.map((q) => q.name),
      commands: commands.map((c) => c.name),
      ...(spec.auth ? { auth: compileAuthGuard(spec.auth) } : {}),
      ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
    }),
  };
}

type SeedSymbolicKey = Schema.Schema.Type<typeof Schema.NonEmptyString>;

export type SeedLinkValue =
  | RecordId
  | SeedSymbolicKey
  | { readonly $ref: string; readonly $entity?: string }
  | { readonly id: RecordId | SeedSymbolicKey };

type RelaxSeedBrand<T> =
  T extends Brand.Brand<string>
    ? T extends number
      ? number
      : T extends string
        ? string
        : T extends boolean
          ? boolean
          : T
    : T;

type RelaxSeedDate<T> = [Extract<T, Date | Brand.Brand<'IsoDateTime'>>] extends [never]
  ? never
  : Date | string;

export type SeedFieldValue<T> =
  | T
  | RelaxSeedBrand<T>
  | RelaxSeedDate<T>
  | SeedLinkValue
  | ReadonlyArray<SeedLinkValue>;

export type IsSeedOptionalField<S extends Schema.Top> =
  IsReadOnlyFieldSchema<S> extends true
    ? true
    : S extends { readonly '~type.optional': 'optional' }
      ? true
      : [undefined] extends [Schema.Schema.Type<S>]
        ? true
        : [null] extends [Schema.Schema.Type<S>]
          ? true
          : [boolean] extends [Schema.Schema.Type<S>]
            ? true
            : false;

export type RequiredSeedKeys<F extends Record<string, Schema.Top>> = {
  [K in keyof F & string]: K extends 'id'
    ? never
    : IsSeedOptionalField<F[K]> extends true
      ? never
      : K;
}[keyof F & string];

export type OptionalSeedKeys<F extends Record<string, Schema.Top>> = Exclude<
  keyof F & string,
  RequiredSeedKeys<F> | 'id'
>;

type SimplifySeedRow<T> = { [K in keyof T]: T[K] };

type ConcreteSeedRowInput<
  F extends Record<string, Schema.Top>,
  Name extends string = string,
> = SimplifySeedRow<
  {
    readonly $id?: SeedSymbolicKey;
    readonly id?: EntityId<Name> | RecordId;
  } & {
    readonly [K in RequiredSeedKeys<F>]: SeedFieldValue<Schema.Schema.Type<F[K]>>;
  } & {
    readonly [K in OptionalSeedKeys<F>]?: SeedFieldValue<Schema.Schema.Type<F[K]>>;
  }
>;

export type SeedRowInput<E extends EntityLike = EntityLike> = string extends keyof E['fields']
  ? {
      readonly $id?: SeedSymbolicKey;
      readonly id?: EntityId<E> | RecordId;
      readonly [key: string]: unknown;
    }
  : ConcreteSeedRowInput<E['fields'], E['name']>;

export type SeedDatasetDef<E extends EntityLike = EntityLike> = {
  readonly _kind: 'SeedDataset';
  readonly entity: E;
  readonly rows: ReadonlyArray<SeedRowInput<E>>;
};

export type AnySeedDatasetDef = {
  readonly _kind: 'SeedDataset';
  readonly entity: EntityLike;
  readonly rows: ReadonlyArray<object>;
};

export type DomainSeedInput =
  | ReadonlyArray<AnySeedDatasetDef>
  | Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>;

export const Seed = {
  entity<E extends EntityLike>(entity: E, rows: ReadonlyArray<SeedRowInput<E>>): SeedDatasetDef<E> {
    return { _kind: 'SeedDataset', entity, rows };
  },
  dataset(entries: DomainSeedInput): DomainSeedInput {
    return entries;
  },
  ref(
    ref: string,
    entity?: EntityLike | string
  ): { readonly $ref: string; readonly $entity?: string } {
    return {
      $ref: ref,
      ...(entity ? { $entity: typeof entity === 'string' ? entity : entity.name } : {}),
    };
  },
} as const;

export type PageSubscriptionSpec =
  | EventDef
  | WorkflowDef
  | {
      readonly on: EventDef | WorkflowDef;
      readonly transport?: RealtimeTransportKind;
      readonly invalidates?: ReadonlyArray<QueryDef | string>;
    };

export type PageDef<
  TParams = unknown,
  TQueries extends Readonly<Record<string, QueryDef>> = Readonly<Record<string, QueryDef>>,
> = {
  readonly _kind: 'Page';
  readonly name: string;
  readonly route: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly defaultView?: 'auto' | 'table' | 'kanban';
  readonly primaryEntity?: string;
  readonly params?: Schema.Decoder<unknown>;
  readonly auth?: AuthGuardLike;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
  readonly queries: TQueries;
  readonly actions: Readonly<Record<string, CommandDef>>;
  readonly subscriptions: Readonly<Record<string, PageSubscriptionSpec>>;
  readonly _paramsType?: TParams;
  readonly toIR: () => CompiledPageIR;
};

export type PageParamsType<P> =
  P extends PageDef<infer TParams, Readonly<Record<string, QueryDef>>> ? TParams : unknown;

export type PageQueriesType<P> =
  P extends PageDef<unknown, infer TQueries> ? TQueries : Readonly<Record<string, QueryDef>>;

function resolvePageQueries<TQueries extends Readonly<Record<string, QueryDef>>>(
  queries: TQueries | undefined
): TQueries;
function resolvePageQueries(
  queries: Readonly<Record<string, QueryDef>> | undefined
): Readonly<Record<string, QueryDef>> {
  return queries ?? {};
}

function buildPageSubscriptionIR(alias: string, spec: PageSubscriptionSpec): PageSubscriptionIR {
  const isWrapped = 'on' in spec;
  const target = isWrapped ? spec.on : spec;
  const sourceKind = target._kind === 'Workflow' ? 'workflow' : 'event';
  const transport = (isWrapped ? spec.transport : undefined) ?? 'sse';
  const invalidates = isWrapped
    ? (spec.invalidates ?? []).map((q) => (typeof q === 'string' ? q : q.name))
    : [];
  return {
    alias,
    sourceKind,
    sourceName: target.name,
    channel: `${sourceKind}:${target.name}`,
    transport,
    invalidates,
  };
}

export function Page<
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TQueries extends Readonly<Record<string, QueryDef>> = Readonly<Record<string, never>>,
>(
  name: string,
  spec: {
    readonly route: string;
    readonly title?: string;
    readonly subtitle?: string;
    readonly defaultView?: 'auto' | 'table' | 'kanban';
    readonly primaryEntity?: string | EntityDef;
    readonly params?: S;
    readonly auth?: AuthGuardLike;
    readonly middleware?: ReadonlyArray<MiddlewareLike>;
    readonly queries?: TQueries;
    readonly actions?: Readonly<Record<string, CommandDef>>;
    readonly subscriptions?: Readonly<Record<string, PageSubscriptionSpec>>;
  }
): PageDef<
  [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : Record<string, never>,
  TQueries
> {
  const queries = resolvePageQueries(spec.queries);
  const actions = spec.actions ?? {};
  const subscriptions = spec.subscriptions ?? {};
  const primaryEntity =
    typeof spec.primaryEntity === 'string' ? spec.primaryEntity : spec.primaryEntity?.name;
  const middlewareRoles = collectMiddlewareRoles(spec.middleware);
  const middlewarePolicies = collectMiddlewarePolicies(spec.middleware);
  return {
    _kind: 'Page',
    name,
    route: spec.route,
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    ...(spec.subtitle !== undefined ? { subtitle: spec.subtitle } : {}),
    ...(spec.defaultView !== undefined ? { defaultView: spec.defaultView } : {}),
    ...(primaryEntity !== undefined ? { primaryEntity } : {}),
    params: spec.params,
    auth: spec.auth,
    middleware: spec.middleware,
    queries,
    actions,
    subscriptions,
    toIR: () => ({
      name,
      route: spec.route,
      ...(spec.title !== undefined ? { title: spec.title } : {}),
      ...(spec.subtitle !== undefined ? { subtitle: spec.subtitle } : {}),
      ...(spec.defaultView !== undefined ? { defaultView: spec.defaultView } : {}),
      ...(primaryEntity !== undefined ? { primaryEntity } : {}),
      params: buildQueryParams(spec.params),
      ...(spec.auth ? { auth: compileAuthGuard(spec.auth) } : {}),
      middleware: collectMiddlewareNames(spec.middleware),
      ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
      ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
      queries: Object.entries(queries).map(([alias, q]) => ({ alias, queryName: q.name })),
      actions: Object.entries(actions).map(([alias, c]) => ({ alias, commandName: c.name })),
      subscriptions: Object.entries(subscriptions).map(([alias, entry]) =>
        buildPageSubscriptionIR(alias, entry)
      ),
    }),
  };
}

export type DomainModuleDef = {
  readonly _kind: 'Module';
  readonly name: string;
  readonly modules: ReadonlyArray<DomainModuleDef>;
  readonly entities: ReadonlyArray<EntityDef>;
  readonly queries: ReadonlyArray<QueryDef>;
  readonly commands: ReadonlyArray<CommandDef>;
  readonly events: ReadonlyArray<EventDef>;
  readonly workflows: ReadonlyArray<WorkflowDef>;
  readonly routines: ReadonlyArray<RoutineDef>;
  readonly projections: ReadonlyArray<ProjectionDef>;
  readonly pages: ReadonlyArray<PageDef>;
  readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
  readonly folders?: ReadonlyArray<FolderDef>;
  readonly trees?: ReadonlyArray<TreeDef>;
  readonly artifacts?: ReadonlyArray<ArtifactDef>;
  readonly dashboards?: ReadonlyArray<DashboardDef>;
  readonly secrets?: ReadonlyArray<SecretRefDef>;
  readonly integrations?: ReadonlyArray<IntegrationUseDef>;
  readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
  readonly policies?: ReadonlyArray<PolicyDef>;
  readonly sagas?: ReadonlyArray<SagaDef>;
  readonly rejections?: ReadonlyArray<RejectionClass>;
  readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
  readonly authority?: AuthorityMatrixDef;
  readonly authorityRoles?: ReadonlyArray<AuthorityRoleDef>;
  readonly seeds?: DomainSeedInput;
};

function pickOptionalPlatformAssets(spec: {
  readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
  readonly queryLibrary?: ReadonlyArray<QueryLibraryDef>;
  readonly folders?: ReadonlyArray<FolderDef>;
  readonly trees?: ReadonlyArray<TreeDef>;
  readonly tree?: TreeDef;
  readonly artifacts?: ReadonlyArray<ArtifactDef>;
  readonly dashboards?: ReadonlyArray<DashboardDef>;
  readonly secrets?: ReadonlyArray<SecretRefDef>;
  readonly integrations?: ReadonlyArray<IntegrationUseDef>;
  readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
  readonly policies?: ReadonlyArray<PolicyDef>;
  readonly sagas?: ReadonlyArray<SagaDef>;
  readonly rejections?: ReadonlyArray<RejectionClass>;
  readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
}) {
  const queryLibraries = [...(spec.queryLibraries ?? []), ...(spec.queryLibrary ?? [])];
  const trees = [...(spec.trees ?? []), ...(spec.tree ? [spec.tree] : [])];
  return {
    ...(queryLibraries.length > 0 ? { queryLibraries } : {}),
    ...(spec.folders?.length ? { folders: spec.folders } : {}),
    ...(trees.length > 0 ? { trees } : {}),
    ...(spec.artifacts?.length ? { artifacts: spec.artifacts } : {}),
    ...(spec.dashboards?.length ? { dashboards: spec.dashboards } : {}),
    ...(spec.secrets?.length ? { secrets: spec.secrets } : {}),
    ...(spec.integrations?.length ? { integrations: spec.integrations } : {}),
    ...(spec.externalServices?.length ? { externalServices: spec.externalServices } : {}),
    ...(spec.policies?.length ? { policies: spec.policies } : {}),
    ...(spec.sagas?.length ? { sagas: spec.sagas } : {}),
    ...(spec.rejections?.length ? { rejections: spec.rejections } : {}),
    ...(spec.stories?.length ? { stories: spec.stories } : {}),
  };
}

export function Module(
  name: string,
  spec: {
    readonly modules?: ReadonlyArray<DomainModuleDef>;
    readonly entities?: ReadonlyArray<EntityDef>;
    readonly queries?: ReadonlyArray<QueryDef>;
    readonly commands?: ReadonlyArray<CommandDef>;
    readonly events?: ReadonlyArray<EventDef>;
    readonly workflows?: ReadonlyArray<WorkflowDef>;
    readonly routines?: ReadonlyArray<RoutineDef>;
    readonly projections?: ReadonlyArray<ProjectionDef>;
    readonly pages?: ReadonlyArray<PageDef>;
    readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
    readonly queryLibrary?: ReadonlyArray<QueryLibraryDef>;
    readonly folders?: ReadonlyArray<FolderDef>;
    readonly trees?: ReadonlyArray<TreeDef>;
    readonly tree?: TreeDef;
    readonly artifacts?: ReadonlyArray<ArtifactDef>;
    readonly dashboards?: ReadonlyArray<DashboardDef>;
    readonly secrets?: ReadonlyArray<SecretRefDef>;
    readonly integrations?: ReadonlyArray<IntegrationUseDef>;
    readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
    readonly policies?: ReadonlyArray<PolicyDef>;
    readonly sagas?: ReadonlyArray<SagaDef>;
    readonly rejections?: ReadonlyArray<RejectionClass>;
    readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
    readonly authority?: AuthorityMatrixDef;
    readonly authorityRoles?: ReadonlyArray<AuthorityRoleDef>;
    readonly seeds?: DomainSeedInput;
  }
): DomainModuleDef {
  return {
    _kind: 'Module',
    name,
    modules: spec.modules ?? [],
    entities: spec.entities ?? [],
    queries: spec.queries ?? [],
    commands: spec.commands ?? [],
    events: spec.events ?? [],
    workflows: spec.workflows ?? [],
    routines: spec.routines ?? [],
    projections: spec.projections ?? [],
    pages: spec.pages ?? [],
    ...pickOptionalPlatformAssets(spec),
    authority: spec.authority,
    authorityRoles: spec.authorityRoles,
    seeds: spec.seeds,
  };
}

export type DomainModelDef = {
  readonly _kind: 'Model';
  readonly name: string;
  readonly moduleNames: ReadonlyArray<string>;
  readonly entities: ReadonlyArray<EntityDef>;
  readonly queries: ReadonlyArray<QueryDef>;
  readonly commands: ReadonlyArray<CommandDef>;
  readonly events: ReadonlyArray<EventDef>;
  readonly workflows: ReadonlyArray<WorkflowDef>;
  readonly routines: ReadonlyArray<RoutineDef>;
  readonly projections: ReadonlyArray<ProjectionDef>;
  readonly pages: ReadonlyArray<PageDef>;
  readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
  readonly folders?: ReadonlyArray<FolderDef>;
  readonly trees?: ReadonlyArray<TreeDef>;
  readonly artifacts?: ReadonlyArray<ArtifactDef>;
  readonly dashboards?: ReadonlyArray<DashboardDef>;
  readonly secrets?: ReadonlyArray<SecretRefDef>;
  readonly integrations?: ReadonlyArray<IntegrationUseDef>;
  readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
  readonly policies?: ReadonlyArray<PolicyDef>;
  readonly sagas?: ReadonlyArray<SagaDef>;
  readonly rejections?: ReadonlyArray<RejectionClass>;
  readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
  readonly api?: ApiDef;
  readonly auth?: AuthIdentityDef;
  readonly authority?: AuthorityMatrixDef;
  readonly seeds?: DomainSeedInput;
};

type FlattenedModelBuckets = {
  readonly moduleNames: string[];
  readonly entities: EntityDef[];
  readonly queries: QueryDef[];
  readonly commands: CommandDef[];
  readonly events: EventDef[];
  readonly workflows: WorkflowDef[];
  readonly routines: RoutineDef[];
  readonly projections: ProjectionDef[];
  readonly pages: PageDef[];
  readonly queryLibraries: QueryLibraryDef[];
  readonly folders: FolderDef[];
  readonly trees: TreeDef[];
  readonly artifacts: ArtifactDef[];
  readonly dashboards: DashboardDef[];
  readonly secrets: SecretRefDef[];
  readonly integrations: IntegrationUseDef[];
  readonly externalServices: AnyExternalServiceDef[];
  readonly policies: PolicyDef[];
  readonly sagas: SagaDef[];
  readonly rejections: RejectionClass[];
  readonly stories: DeclarativeStoryDef[];
  readonly authorityRoles: AuthorityRoleDef[];
  authority?: AuthorityMatrixDef;
  readonly seedChunks: DomainSeedInput[];
};

function appendUniqueRefs<T>(target: T[], seen: Set<T>, items: ReadonlyArray<T>): void {
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      target.push(item);
    }
  }
}

function appendSeedRecordRows(
  target: Record<string, Record<string, unknown>[]>,
  entityName: string,
  rows: ReadonlyArray<Record<string, unknown>>
): void {
  target[entityName] ??= [];
  target[entityName]!.push(...rows);
}

function isAnySeedDatasetDef(val: unknown): val is AnySeedDatasetDef {
  return (
    isObjectRecord(val) &&
    val._kind === 'SeedDataset' &&
    isObjectRecord(val.entity) &&
    typeof val.entity.name === 'string' &&
    Array.isArray(val.rows)
  );
}

function mergeDomainSeeds(chunks: ReadonlyArray<DomainSeedInput>): DomainSeedInput | undefined {
  if (chunks.length === 0) return undefined;
  const merged: Record<string, Record<string, unknown>[]> = {};
  for (const chunk of chunks) {
    if (Array.isArray(chunk)) {
      for (const ds of chunk) {
        if (isAnySeedDatasetDef(ds)) {
          const rows = ds.rows.filter(isObjectRecord);
          appendSeedRecordRows(merged, ds.entity.name, rows);
        }
      }
      continue;
    }
    if (isObjectRecord(chunk)) {
      for (const [entityName, rows] of Object.entries(chunk)) {
        if (Array.isArray(rows)) {
          appendSeedRecordRows(merged, entityName, rows.filter(isObjectRecord));
        }
      }
    }
  }
  return merged;
}

function flattenDomainSources(
  modules: ReadonlyArray<DomainModuleDef>,
  root: {
    readonly entities: ReadonlyArray<EntityDef>;
    readonly queries: ReadonlyArray<QueryDef>;
    readonly commands: ReadonlyArray<CommandDef>;
    readonly events: ReadonlyArray<EventDef>;
    readonly workflows: ReadonlyArray<WorkflowDef>;
    readonly routines: ReadonlyArray<RoutineDef>;
    readonly projections: ReadonlyArray<ProjectionDef>;
    readonly pages: ReadonlyArray<PageDef>;
    readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
    readonly folders?: ReadonlyArray<FolderDef>;
    readonly trees?: ReadonlyArray<TreeDef>;
    readonly artifacts?: ReadonlyArray<ArtifactDef>;
    readonly dashboards?: ReadonlyArray<DashboardDef>;
    readonly secrets?: ReadonlyArray<SecretRefDef>;
    readonly integrations?: ReadonlyArray<IntegrationUseDef>;
    readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
    readonly policies?: ReadonlyArray<PolicyDef>;
    readonly sagas?: ReadonlyArray<SagaDef>;
    readonly rejections?: ReadonlyArray<RejectionClass>;
    readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
    readonly authority?: AuthorityMatrixDef;
    readonly authorityRoles?: ReadonlyArray<AuthorityRoleDef>;
    readonly seeds?: DomainSeedInput;
  }
): FlattenedModelBuckets & { readonly mergedSeeds?: DomainSeedInput } {
  const buckets: FlattenedModelBuckets = {
    moduleNames: [],
    entities: [],
    queries: [],
    commands: [],
    events: [],
    workflows: [],
    routines: [],
    projections: [],
    pages: [],
    queryLibraries: [],
    folders: [],
    trees: [],
    artifacts: [],
    dashboards: [],
    secrets: [],
    integrations: [],
    externalServices: [],
    policies: [],
    sagas: [],
    rejections: [],
    stories: [],
    authorityRoles: [],
    seedChunks: [],
  };
  const seenModules = new Set<DomainModuleDef>();
  const seen = {
    e: new Set<EntityDef>(),
    q: new Set<QueryDef>(),
    c: new Set<CommandDef>(),
    ev: new Set<EventDef>(),
    w: new Set<WorkflowDef>(),
    r: new Set<RoutineDef>(),
    p: new Set<ProjectionDef>(),
    pg: new Set<PageDef>(),
    ql: new Set<QueryLibraryDef>(),
    fl: new Set<FolderDef>(),
    tr: new Set<TreeDef>(),
    art: new Set<ArtifactDef>(),
    db: new Set<DashboardDef>(),
    sc: new Set<SecretRefDef>(),
    ig: new Set<IntegrationUseDef>(),
    es: new Set<AnyExternalServiceDef>(),
    pol: new Set<PolicyDef>(),
    sg: new Set<SagaDef>(),
    rej: new Set<RejectionClass>(),
    st: new Set<DeclarativeStoryDef>(),
    ar: new Set<AuthorityRoleDef>(),
  };

  const addSource = (src: typeof root) => {
    appendUniqueRefs(buckets.entities, seen.e, src.entities);
    appendUniqueRefs(buckets.queries, seen.q, src.queries);
    appendUniqueRefs(buckets.commands, seen.c, src.commands);
    appendUniqueRefs(buckets.events, seen.ev, src.events);
    appendUniqueRefs(buckets.workflows, seen.w, src.workflows);
    const workflowPolicies = src.workflows.filter((wf): wf is PolicyDef => isPolicyDef(wf));
    if (workflowPolicies.length > 0) appendUniqueRefs(buckets.policies, seen.pol, workflowPolicies);
    if (src.policies) {
      appendUniqueRefs(buckets.policies, seen.pol, src.policies);
      appendUniqueRefs(buckets.workflows, seen.w, src.policies);
    }
    if (src.sagas) appendUniqueRefs(buckets.sagas, seen.sg, src.sagas);
    if (src.rejections) appendUniqueRefs(buckets.rejections, seen.rej, src.rejections);
    if (src.stories) appendUniqueRefs(buckets.stories, seen.st, src.stories);
    appendUniqueRefs(buckets.routines, seen.r, src.routines);
    appendUniqueRefs(buckets.projections, seen.p, src.projections);
    appendUniqueRefs(buckets.pages, seen.pg, src.pages);
    if (src.queryLibraries) appendUniqueRefs(buckets.queryLibraries, seen.ql, src.queryLibraries);
    if (src.folders) appendUniqueRefs(buckets.folders, seen.fl, src.folders);
    if (src.trees) appendUniqueRefs(buckets.trees, seen.tr, src.trees);
    if (src.artifacts) appendUniqueRefs(buckets.artifacts, seen.art, src.artifacts);
    if (src.dashboards) appendUniqueRefs(buckets.dashboards, seen.db, src.dashboards);
    if (src.secrets) appendUniqueRefs(buckets.secrets, seen.sc, src.secrets);
    if (src.integrations) appendUniqueRefs(buckets.integrations, seen.ig, src.integrations);
    if (src.externalServices) {
      appendUniqueRefs(buckets.externalServices, seen.es, src.externalServices);
      const boundIntegrations = src.externalServices
        .map((svc) => svc.integration)
        .filter((integ): integ is IntegrationUseDef => Boolean(integ));
      if (boundIntegrations.length > 0) {
        appendUniqueRefs(buckets.integrations, seen.ig, boundIntegrations);
      }
    }
    if (src.authorityRoles) appendUniqueRefs(buckets.authorityRoles, seen.ar, src.authorityRoles);
    if (src.authority) buckets.authority ??= src.authority;
    if (src.seeds) buckets.seedChunks.push(src.seeds);
  };

  const visitModule = (mod: DomainModuleDef) => {
    if (seenModules.has(mod)) return;
    seenModules.add(mod);
    for (const child of mod.modules) visitModule(child);
    buckets.moduleNames.push(mod.name);
    addSource(mod);
  };

  for (const mod of modules) visitModule(mod);
  addSource(root);
  return { ...buckets, mergedSeeds: mergeDomainSeeds(buckets.seedChunks) };
}

function resolveFlattenedAuthority(
  explicit: AuthorityMatrixDef | undefined,
  flat: FlattenedModelBuckets
): AuthorityMatrixDef | undefined {
  if (explicit) return explicit;
  if (flat.authority) return flat.authority;
  if (flat.authorityRoles.length > 0) {
    return Authority.matrix({ enabled: true, roles: flat.authorityRoles });
  }
  return undefined;
}

function pickFlattenedOptionalModelFields(flat: FlattenedModelBuckets) {
  return {
    ...(flat.queryLibraries.length > 0 ? { queryLibraries: flat.queryLibraries } : {}),
    ...(flat.folders.length > 0 ? { folders: flat.folders } : {}),
    ...(flat.trees.length > 0 ? { trees: flat.trees } : {}),
    ...(flat.artifacts.length > 0 ? { artifacts: flat.artifacts } : {}),
    ...(flat.dashboards.length > 0 ? { dashboards: flat.dashboards } : {}),
    ...(flat.secrets.length > 0 ? { secrets: flat.secrets } : {}),
    ...(flat.integrations.length > 0 ? { integrations: flat.integrations } : {}),
    ...(flat.externalServices.length > 0 ? { externalServices: flat.externalServices } : {}),
    ...(flat.policies.length > 0 ? { policies: flat.policies } : {}),
    ...(flat.sagas.length > 0 ? { sagas: flat.sagas } : {}),
    ...(flat.rejections.length > 0 ? { rejections: flat.rejections } : {}),
    ...(flat.stories.length > 0 ? { stories: flat.stories } : {}),
  };
}

export function Model(
  name: string,
  spec: {
    readonly modules?: ReadonlyArray<DomainModuleDef>;
    readonly entities?: ReadonlyArray<EntityDef>;
    readonly queries?: ReadonlyArray<QueryDef>;
    readonly commands?: ReadonlyArray<CommandDef>;
    readonly events?: ReadonlyArray<EventDef>;
    readonly workflows?: ReadonlyArray<WorkflowDef>;
    readonly routines?: ReadonlyArray<RoutineDef>;
    readonly projections?: ReadonlyArray<ProjectionDef>;
    readonly pages?: ReadonlyArray<PageDef>;
    readonly queryLibraries?: ReadonlyArray<QueryLibraryDef>;
    readonly queryLibrary?: ReadonlyArray<QueryLibraryDef>;
    readonly folders?: ReadonlyArray<FolderDef>;
    readonly trees?: ReadonlyArray<TreeDef>;
    readonly tree?: TreeDef;
    readonly artifacts?: ReadonlyArray<ArtifactDef>;
    readonly dashboards?: ReadonlyArray<DashboardDef>;
    readonly secrets?: ReadonlyArray<SecretRefDef>;
    readonly integrations?: ReadonlyArray<IntegrationUseDef>;
    readonly externalServices?: ReadonlyArray<AnyExternalServiceDef>;
    readonly policies?: ReadonlyArray<PolicyDef>;
    readonly sagas?: ReadonlyArray<SagaDef>;
    readonly rejections?: ReadonlyArray<RejectionClass>;
    readonly stories?: ReadonlyArray<DeclarativeStoryDef>;
    readonly api?: ApiDef;
    readonly auth?: AuthIdentityDef;
    readonly authority?: AuthorityMatrixDef;
    readonly authorityRoles?: ReadonlyArray<AuthorityRoleDef>;
    readonly seeds?: DomainSeedInput;
  }
): DomainModelDef {
  const flat = flattenDomainSources(spec.modules ?? [], {
    entities: spec.entities ?? [],
    queries: spec.queries ?? [],
    commands: spec.commands ?? [],
    events: spec.events ?? [],
    workflows: spec.workflows ?? [],
    routines: spec.routines ?? [],
    projections: spec.projections ?? [],
    pages: spec.pages ?? [],
    ...pickOptionalPlatformAssets(spec),
    authority: spec.authority,
    authorityRoles: spec.authorityRoles,
    seeds: spec.seeds,
  });
  const authority = resolveFlattenedAuthority(spec.authority, flat);
  return {
    _kind: 'Model',
    name,
    moduleNames: flat.moduleNames,
    entities: flat.entities,
    queries: flat.queries,
    commands: flat.commands,
    events: flat.events,
    workflows: flat.workflows,
    routines: flat.routines,
    projections: flat.projections,
    pages: flat.pages,
    ...pickFlattenedOptionalModelFields(flat),
    api: spec.api,
    auth: spec.auth,
    ...(authority ? { authority } : {}),
    seeds: flat.mergedSeeds,
  };
}

function readTaggedThunkId(raw: () => Record<string, ComputedFieldSpec>): symbol {
  if ('__computedUid' in raw && typeof raw.__computedUid === 'symbol') {
    return raw.__computedUid;
  }
  return Symbol('anon');
}

function mergeRefinedEntities(entities: ReadonlyArray<EntityDef>): EntityDef[] {
  const orderedUids: symbol[] = [];
  const baseByUid = new Map<symbol, EntityDef>();
  const viewsByUid = new Map<symbol, ViewConfigMap>();
  const thunksByUid = new Map<symbol, TaggedComputedThunk[]>();
  const seenThunkIds = new Map<symbol, Set<symbol>>();

  for (const entity of entities) {
    const uid = entity.__baseUid;
    if (!baseByUid.has(uid)) {
      orderedUids.push(uid);
      baseByUid.set(uid, entity);
      thunksByUid.set(uid, []);
      seenThunkIds.set(uid, new Set());
    }
    if (entity.options.views)
      viewsByUid.set(uid, { ...viewsByUid.get(uid), ...entity.options.views });
    const list = thunksByUid.get(uid)!;
    const seen = seenThunkIds.get(uid)!;
    for (const raw of entity.computedBuilders ?? []) {
      const cid = readTaggedThunkId(raw);
      if (!seen.has(cid)) {
        seen.add(cid);
        list.push(raw);
      }
    }
  }

  return orderedUids.map((uid) => {
    const base = baseByUid.get(uid)!;
    const mergedThunks = thunksByUid.get(uid)!;
    const views = viewsByUid.get(uid);
    return !views && mergedThunks.length === (base.computedBuilders?.length ?? 0)
      ? base
      : buildEntityDef(
          base.name,
          base.fields,
          { ...base.options, views },
          mergedThunks,
          uid,
          base.idSchema
        );
  });
}

type AssembledSeenSets = {
  readonly modules: Set<DomainModuleDef>;
  readonly entities: Set<EntityDef>;
  readonly queries: Set<QueryDef>;
  readonly commands: Set<CommandDef>;
  readonly events: Set<EventDef>;
  readonly workflows: Set<WorkflowDef>;
  readonly routines: Set<RoutineDef>;
  readonly projections: Set<ProjectionDef>;
  readonly pages: Set<PageDef>;
  readonly queryLibraries: Set<QueryLibraryDef>;
  readonly folders: Set<FolderDef>;
  readonly trees: Set<TreeDef>;
  readonly artifacts: Set<ArtifactDef>;
  readonly dashboards: Set<DashboardDef>;
  readonly secrets: Set<SecretRefDef>;
  readonly integrations: Set<IntegrationUseDef>;
  readonly externalServices: Set<AnyExternalServiceDef>;
  readonly policies: Set<PolicyDef>;
  readonly sagas: Set<SagaDef>;
  readonly rejections: Set<RejectionClass>;
  readonly stories: Set<DeclarativeStoryDef>;
  readonly authorityRoles: Set<AuthorityRoleDef>;
  readonly seedDatasets: Set<AnySeedDatasetDef>;
  readonly seedObjects: Set<object>;
};

type AssembledExportBuckets = {
  readonly modules: DomainModuleDef[];
  readonly entities: EntityDef[];
  readonly queries: QueryDef[];
  readonly commands: CommandDef[];
  readonly events: EventDef[];
  readonly workflows: WorkflowDef[];
  readonly routines: RoutineDef[];
  readonly projections: ProjectionDef[];
  readonly pages: PageDef[];
  readonly queryLibraries: QueryLibraryDef[];
  readonly folders: FolderDef[];
  readonly trees: TreeDef[];
  readonly artifacts: ArtifactDef[];
  readonly dashboards: DashboardDef[];
  readonly secrets: SecretRefDef[];
  readonly integrations: IntegrationUseDef[];
  readonly externalServices: AnyExternalServiceDef[];
  readonly policies: PolicyDef[];
  readonly sagas: SagaDef[];
  readonly rejections: RejectionClass[];
  readonly stories: DeclarativeStoryDef[];
  readonly authorityRoles: AuthorityRoleDef[];
  readonly seedChunks: DomainSeedInput[];
  api?: ApiDef;
  auth?: AuthIdentityDef;
  authority?: AuthorityMatrixDef;
  readonly seen: AssembledSeenSets;
};

function createAssembledExportBuckets(): AssembledExportBuckets {
  return {
    modules: [],
    entities: [],
    queries: [],
    commands: [],
    events: [],
    workflows: [],
    routines: [],
    projections: [],
    pages: [],
    queryLibraries: [],
    folders: [],
    trees: [],
    artifacts: [],
    dashboards: [],
    secrets: [],
    integrations: [],
    externalServices: [],
    policies: [],
    sagas: [],
    rejections: [],
    stories: [],
    authorityRoles: [],
    seedChunks: [],
    seen: {
      modules: new Set<DomainModuleDef>(),
      entities: new Set<EntityDef>(),
      queries: new Set<QueryDef>(),
      commands: new Set<CommandDef>(),
      events: new Set<EventDef>(),
      workflows: new Set<WorkflowDef>(),
      routines: new Set<RoutineDef>(),
      projections: new Set<ProjectionDef>(),
      pages: new Set<PageDef>(),
      queryLibraries: new Set<QueryLibraryDef>(),
      folders: new Set<FolderDef>(),
      trees: new Set<TreeDef>(),
      artifacts: new Set<ArtifactDef>(),
      dashboards: new Set<DashboardDef>(),
      secrets: new Set<SecretRefDef>(),
      integrations: new Set<IntegrationUseDef>(),
      externalServices: new Set<AnyExternalServiceDef>(),
      policies: new Set<PolicyDef>(),
      sagas: new Set<SagaDef>(),
      rejections: new Set<RejectionClass>(),
      stories: new Set<DeclarativeStoryDef>(),
      authorityRoles: new Set<AuthorityRoleDef>(),
      seedDatasets: new Set<AnySeedDatasetDef>(),
      seedObjects: new Set<object>(),
    },
  };
}

function appendUniqueRef<T>(target: T[], seen: Set<T>, item: T): void {
  if (!seen.has(item)) {
    seen.add(item);
    target.push(item);
  }
}

function registerSeedDataset(ds: AnySeedDatasetDef, b: AssembledExportBuckets): void {
  if (!b.seen.seedDatasets.has(ds)) {
    b.seen.seedDatasets.add(ds);
    b.seedChunks.push([ds]);
  }
}

function registerDomainSeedInput(val: DomainSeedInput, b: AssembledExportBuckets): void {
  if (Array.isArray(val)) {
    for (const ds of val) {
      if (isAnySeedDatasetDef(ds)) {
        registerSeedDataset(ds, b);
      }
    }
    return;
  }
  if (isObjectRecord(val) && !b.seen.seedObjects.has(val)) {
    b.seen.seedObjects.add(val);
    b.seedChunks.push(val);
  }
}

function registerPageDef(page: PageDef, b: AssembledExportBuckets): void {
  appendUniqueRef(b.pages, b.seen.pages, page);
  for (const q of Object.values(page.queries)) {
    if (isObjectRecord(q) && q._kind === 'Query') {
      appendUniqueRef(b.queries, b.seen.queries, q);
    }
  }
  for (const cmd of Object.values(page.actions)) {
    if (isObjectRecord(cmd) && cmd._kind === 'Command') {
      appendUniqueRef(b.commands, b.seen.commands, cmd);
    }
  }
}

function toTypedBucketItem<T>(val: object): T;
function toTypedBucketItem(val: object): object {
  return val;
}

function handlePrimaryBucketKind(kind: string, val: object, b: AssembledExportBuckets): boolean {
  switch (kind) {
    case 'Module':
      appendUniqueRef(b.modules, b.seen.modules, toTypedBucketItem<DomainModuleDef>(val));
      return true;
    case 'Entity':
      appendUniqueRef(b.entities, b.seen.entities, toTypedBucketItem<EntityDef>(val));
      return true;
    case 'Query':
      appendUniqueRef(b.queries, b.seen.queries, toTypedBucketItem<QueryDef>(val));
      return true;
    case 'Command':
      appendUniqueRef(b.commands, b.seen.commands, toTypedBucketItem<CommandDef>(val));
      return true;
    case 'Event':
      appendUniqueRef(b.events, b.seen.events, toTypedBucketItem<EventDef>(val));
      return true;
    case 'Workflow': {
      const wf = toTypedBucketItem<WorkflowDef>(val);
      appendUniqueRef(b.workflows, b.seen.workflows, wf);
      if (isPolicyDef(wf)) appendUniqueRef(b.policies, b.seen.policies, wf);
      return true;
    }
    case 'Routine':
      appendUniqueRef(b.routines, b.seen.routines, toTypedBucketItem<RoutineDef>(val));
      return true;
    case 'Projection':
      appendUniqueRef(b.projections, b.seen.projections, toTypedBucketItem<ProjectionDef>(val));
      return true;
    case 'Page':
      registerPageDef(toTypedBucketItem<PageDef>(val), b);
      return true;
    case 'SeedDataset':
      if (isAnySeedDatasetDef(val)) registerSeedDataset(val, b);
      return true;
    default:
      return false;
  }
}

function handleAssetAndAuthBucketKind(kind: string, val: object, b: AssembledExportBuckets): void {
  switch (kind) {
    case 'QueryLibrary':
      appendUniqueRef(
        b.queryLibraries,
        b.seen.queryLibraries,
        toTypedBucketItem<QueryLibraryDef>(val)
      );
      return;
    case 'Folder':
      appendUniqueRef(b.folders, b.seen.folders, toTypedBucketItem<FolderDef>(val));
      return;
    case 'Tree':
      appendUniqueRef(b.trees, b.seen.trees, toTypedBucketItem<TreeDef>(val));
      return;
    case 'Artifact':
      appendUniqueRef(b.artifacts, b.seen.artifacts, toTypedBucketItem<ArtifactDef>(val));
      return;
    case 'Dashboard':
      appendUniqueRef(b.dashboards, b.seen.dashboards, toTypedBucketItem<DashboardDef>(val));
      return;
    case 'SecretRef':
      appendUniqueRef(b.secrets, b.seen.secrets, toTypedBucketItem<SecretRefDef>(val));
      return;
    case 'IntegrationUse':
      appendUniqueRef(
        b.integrations,
        b.seen.integrations,
        toTypedBucketItem<IntegrationUseDef>(val)
      );
      return;
    case 'ExternalService':
      appendUniqueRef(
        b.externalServices,
        b.seen.externalServices,
        toTypedBucketItem<AnyExternalServiceDef>(val)
      );
      return;
    case 'Saga':
      appendUniqueRef(b.sagas, b.seen.sagas, toTypedBucketItem<SagaDef>(val));
      return;
    case 'DeclarativeStory':
      appendUniqueRef(b.stories, b.seen.stories, toTypedBucketItem<DeclarativeStoryDef>(val));
      return;
    case 'AuthorityMatrix':
      b.authority ??= toTypedBucketItem<AuthorityMatrixDef>(val);
      return;
    case 'AuthorityRole':
      appendUniqueRef(
        b.authorityRoles,
        b.seen.authorityRoles,
        toTypedBucketItem<AuthorityRoleDef>(val)
      );
      return;
    case 'Api':
      b.api ??= toTypedBucketItem<ApiDef>(val);
      return;
    case 'AuthIdentity':
      b.auth ??= toTypedBucketItem<AuthIdentityDef>(val);
      return;
    default:
      return;
  }
}

function routeBucketItem(kind: string, val: object, b: AssembledExportBuckets): void {
  if (!handlePrimaryBucketKind(kind, val, b)) {
    handleAssetAndAuthBucketKind(kind, val, b);
  }
}

function isPlainRecordObject(val: object): val is Record<string, unknown> {
  if (Schema.isSchema(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function collectPlainRecordEntries(
  record: Record<string, unknown>,
  b: AssembledExportBuckets,
  visited: WeakSet<object>
): void {
  for (const [key, nested] of Object.entries(record)) {
    if (key === 'seeds' && isValidDomainSeedInput(nested)) {
      registerDomainSeedInput(nested, b);
      continue;
    }
    collectNestedDomainExports(nested, b, visited);
  }
}

function collectNestedDomainExports(
  val: unknown,
  b: AssembledExportBuckets,
  visited: WeakSet<object>
): void {
  if (isRejectionClass(val)) {
    appendUniqueRef(b.rejections, b.seen.rejections, val);
    return;
  }
  if (!val || typeof val !== 'object' || visited.has(val)) return;
  visited.add(val);
  if (Schema.isSchema(val)) return;
  if (Array.isArray(val)) {
    for (const item of val) collectNestedDomainExports(item, b, visited);
    return;
  }
  if ('_kind' in val && typeof val._kind === 'string') {
    routeBucketItem(val._kind, val, b);
    return;
  }
  if (isPlainRecordObject(val)) {
    collectPlainRecordEntries(val, b, visited);
  }
}

function collectExportValue(
  val: unknown,
  b: AssembledExportBuckets,
  visited: WeakSet<object> = new WeakSet<object>()
): void {
  collectNestedDomainExports(val, b, visited);
}

function isPlainSeedRow(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val) && isPlainRecordObject(val);
}

function isValidDomainSeedInput(val: unknown): val is DomainSeedInput {
  if (Array.isArray(val)) {
    return val.length > 0 && val.every(isAnySeedDatasetDef);
  }
  if (!val || typeof val !== 'object') return false;
  if ('_kind' in val && typeof val._kind === 'string') return false;
  if (!isPlainRecordObject(val)) return false;
  const entries = Object.entries(val);
  return (
    entries.length > 0 &&
    entries.every(([, rows]) => Array.isArray(rows) && rows.every(isPlainSeedRow))
  );
}

function collectAssembleItem(
  item: unknown,
  b: AssembledExportBuckets,
  visited: WeakSet<object>
): void {
  if (isRejectionClass(item)) {
    collectExportValue(item, b, visited);
    return;
  }
  if (!item || typeof item !== 'object' || visited.has(item)) return;
  visited.add(item);
  if (Schema.isSchema(item)) return;
  if (Array.isArray(item)) {
    for (const entry of item) collectAssembleItem(entry, b, visited);
    return;
  }
  if ('_kind' in item && typeof item._kind === 'string') {
    routeBucketItem(item._kind, item, b);
    return;
  }
  if (isPlainRecordObject(item)) {
    collectPlainRecordEntries(item, b, visited);
  }
}

export type DomainAssembleItem =
  | DomainModuleDef
  | EntityDef
  | QueryDef
  | CommandDef
  | EventDef
  | WorkflowDef
  | RoutineDef
  | ProjectionDef
  | PageDef
  | QueryLibraryDef
  | FolderDef
  | TreeDef
  | ArtifactDef
  | DashboardDef
  | SecretRefDef
  | IntegrationUseDef
  | AnyExternalServiceDef
  | PolicyDef
  | SagaDef
  | RejectionClass
  | DeclarativeStoryDef
  | AuthorityMatrixDef
  | AuthorityRoleDef
  | ApiDef
  | AuthIdentityDef
  | AnySeedDatasetDef
  | Readonly<Record<string, unknown>>
  | object;

export function assembleModel(
  name: string,
  items: ReadonlyArray<DomainAssembleItem>
): DomainModelDef;
export function assembleModel(
  name: string,
  ...items: ReadonlyArray<DomainAssembleItem>
): DomainModelDef;
export function assembleModel(
  name: string,
  ...args: ReadonlyArray<DomainAssembleItem | ReadonlyArray<DomainAssembleItem>>
): DomainModelDef {
  const b = createAssembledExportBuckets();
  const firstArg = args[0];
  const items: ReadonlyArray<unknown> =
    args.length === 1 && Array.isArray(firstArg) ? firstArg : args;
  const visited = new WeakSet<object>();
  for (const item of items) {
    collectAssembleItem(item, b, visited);
  }
  const flat = flattenDomainSources(b.modules, {
    entities: b.entities,
    queries: b.queries,
    commands: b.commands,
    events: b.events,
    workflows: b.workflows,
    routines: b.routines,
    projections: b.projections,
    pages: b.pages,
    queryLibraries: b.queryLibraries,
    folders: b.folders,
    trees: b.trees,
    artifacts: b.artifacts,
    dashboards: b.dashboards,
    secrets: b.secrets,
    integrations: b.integrations,
    externalServices: b.externalServices,
    policies: b.policies,
    sagas: b.sagas,
    rejections: b.rejections,
    stories: b.stories,
    authority: b.authority,
    authorityRoles: b.authorityRoles,
    seeds: mergeDomainSeeds(b.seedChunks),
  });
  const authority = resolveFlattenedAuthority(b.authority, flat);
  return {
    _kind: 'Model',
    name,
    moduleNames: flat.moduleNames,
    entities: mergeRefinedEntities(flat.entities),
    queries: flat.queries,
    commands: flat.commands,
    events: flat.events,
    workflows: flat.workflows,
    routines: flat.routines,
    projections: flat.projections,
    pages: flat.pages,
    ...(flat.queryLibraries.length > 0 ? { queryLibraries: flat.queryLibraries } : {}),
    ...(flat.folders.length > 0 ? { folders: flat.folders } : {}),
    ...(flat.trees.length > 0 ? { trees: flat.trees } : {}),
    ...(flat.artifacts.length > 0 ? { artifacts: flat.artifacts } : {}),
    ...(flat.dashboards.length > 0 ? { dashboards: flat.dashboards } : {}),
    ...(flat.secrets.length > 0 ? { secrets: flat.secrets } : {}),
    ...(flat.integrations.length > 0 ? { integrations: flat.integrations } : {}),
    ...(flat.externalServices.length > 0 ? { externalServices: flat.externalServices } : {}),
    ...(flat.policies.length > 0 ? { policies: flat.policies } : {}),
    ...(flat.sagas.length > 0 ? { sagas: flat.sagas } : {}),
    ...(flat.rejections.length > 0 ? { rejections: flat.rejections } : {}),
    ...(flat.stories.length > 0 ? { stories: flat.stories } : {}),
    api: b.api,
    auth: b.auth,
    ...(authority ? { authority } : {}),
    seeds: flat.mergedSeeds,
  };
}
