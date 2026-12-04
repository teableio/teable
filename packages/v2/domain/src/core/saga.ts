import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Ref from 'effect/Ref';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import type { DomainCoreError } from './errors';
import {
  CommandIdSchema,
  EmailSchema,
  NonNegativeAmountSchema,
  NonNegativeIntSchema,
  RoleNameSchema,
  UserIdSchema,
  type CommandId,
  type DomainSession,
  type NonNegativeAmount,
  type NonNegativeInt,
  type UserId,
} from './primitives';
import { extractTypedStructFields } from './schema-ast';
import type {
  AuthActorConditionIR,
  CompiledAuthGuardIR,
  CompiledAuthzPolicyIR,
  ErrorClass,
  FilterOp,
  TypedStructFieldIR,
} from './types';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const SagaActorSchema = Schema.Struct({
  userId: UserIdSchema,
  roles: Schema.Array(RoleNameSchema),
  email: Schema.optional(EmailSchema),
  profile: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type SagaActor = Schema.Schema.Type<typeof SagaActorSchema>;

export const SagaTracePayloadSchema = Schema.Struct({
  kind: Schema.Literal('saga'),
  name: Schema.NonEmptyString,
  durationMs: NonNegativeAmountSchema,
  ok: Schema.Boolean,
  errorTag: Schema.optional(Schema.String),
  commandId: Schema.optional(CommandIdSchema),
  actorUserId: Schema.optional(UserIdSchema),
  stepCount: Schema.optional(NonNegativeIntSchema),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type SagaTracePayload = Schema.Schema.Type<typeof SagaTracePayloadSchema>;

export const SagaStepReceiptSchema = Schema.Struct({
  step: Schema.NonEmptyString,
  result: Schema.Unknown,
  durationMs: NonNegativeAmountSchema,
});
export type SagaStepReceiptBase = Schema.Schema.Type<typeof SagaStepReceiptSchema>;
export type SagaStepReceipt<TResult = unknown> = Omit<SagaStepReceiptBase, 'result'> & {
  readonly result: TResult;
};

export const SagaCompensationErrorSchema = Schema.Struct({
  step: Schema.NonEmptyString,
  errorTag: Schema.String,
  errorMessage: Schema.String,
});
export type SagaCompensationError = Schema.Schema.Type<typeof SagaCompensationErrorSchema>;

export type SagaRuntimeContext = {
  readonly actor?: DomainSession | SagaActor | null;
  readonly commandId?: CommandId;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly onTrace?: (event: SagaTracePayload) => void;
  readonly [key: string]: unknown;
};

export type SagaAllowedError = DomainCoreError | Error;

export type SagaStepOutcome<A, E = DomainCoreError | Error, R = never> = Effect.Effect<A, E, R>;

export type SagaStepDef<
  TInput = unknown,
  TResult = unknown,
  TState extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
  E = DomainCoreError | Error,
  R = never,
> = {
  readonly name: string;
  readonly execute: (ctx: TCtx, input: TInput, state: TState) => Effect.Effect<TResult, E, R>;
  readonly compensate?: (
    ctx: TCtx,
    stepResult: TResult,
    input: TInput,
    state: TState
  ) => Effect.Effect<void, E, R>;
};

export type SagaStepContext<TCtx extends SagaRuntimeContext = SagaRuntimeContext> = TCtx & {
  readonly state: Readonly<Record<string, unknown>>;
  step<TResult, E = DomainCoreError | Error, R = never>(
    stepName: string,
    execEff:
      | Effect.Effect<TResult, E, R>
      | ((ctx: SagaStepContext<TCtx>) => Effect.Effect<TResult, E, R>),
    compensateFn?: (stepResult: TResult, ctx: SagaStepContext<TCtx>) => Effect.Effect<void, E, R>
  ): Effect.Effect<TResult, E, R>;
};

export type SagaRunFn<
  TInput = unknown,
  TOutput = unknown,
  E = DomainCoreError | Error,
  R = never,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
> = (ctx: SagaStepContext<TCtx>, input: TInput) => Effect.Effect<TOutput, E, R>;

export type SagaRejectSpec =
  | ErrorClass
  | { readonly name: string; readonly rejectionMeta?: { readonly tag: string } }
  | string;

export type SagaSuccessResult<TOutput = unknown> = {
  readonly ok: true;
  readonly output: TOutput;
  readonly completedSteps: ReadonlyArray<string>;
  readonly receipts: ReadonlyArray<SagaStepReceipt>;
};

export type SagaFailureResult = {
  readonly ok: false;
  readonly failedStep: string;
  readonly errorTag: string;
  readonly errorMessage: string;
  readonly completedSteps: ReadonlyArray<string>;
  readonly compensatedSteps: ReadonlyArray<string>;
  readonly compensationErrors: ReadonlyArray<SagaCompensationError>;
};

export type SagaExecutionResult<TOutput = unknown> = SagaSuccessResult<TOutput> | SagaFailureResult;
export type SagaResult<TOutput = unknown> = SagaExecutionResult<TOutput>;

export type CompiledSagaStepIR = {
  readonly name: string;
  readonly hasCompensation: boolean;
};

export type CompiledSagaIR = {
  readonly name: string;
  readonly mode: 'steps' | 'run';
  readonly steps: ReadonlyArray<CompiledSagaStepIR>;
  readonly auth?: CompiledAuthGuardIR;
  readonly middleware: ReadonlyArray<string>;
  readonly middlewareRoles?: ReadonlyArray<string>;
  readonly middlewarePolicies?: ReadonlyArray<CompiledAuthzPolicyIR>;
  readonly rejects: ReadonlyArray<string>;
  readonly inputFields?: ReadonlyArray<TypedStructFieldIR>;
};

export type SagaAuthGuardLike =
  | {
      readonly _kind: 'AuthGuard';
      readonly mode: 'public' | 'required' | 'role';
      readonly roles?: ReadonlyArray<string>;
      readonly toIR: () => CompiledAuthGuardIR;
    }
  | {
      readonly _kind: 'AuthzPolicyGuard';
      readonly name: string;
      readonly roles: ReadonlyArray<string>;
      readonly identity?: { readonly toIR: () => CompiledAuthGuardIR['identity'] };
      readonly policy?: CompiledAuthzPolicyIR;
    };

export type SagaMiddlewareLike =
  | {
      readonly _kind: 'Middleware';
      readonly name: string;
      readonly roles: ReadonlyArray<string>;
      readonly policy?: CompiledAuthzPolicyIR;
    }
  | {
      readonly _kind: 'AuthzPolicyMiddleware';
      readonly name: string;
      readonly roles: ReadonlyArray<string>;
      readonly policy?: CompiledAuthzPolicyIR;
    };

export type SagaSpec<
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TOutput = unknown,
  E = DomainCoreError | Error,
  R = never,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
  TInput = S extends Schema.Decoder<unknown> ? Schema.Schema.Type<S> : unknown,
> = {
  readonly input?: S;
  readonly auth?: SagaAuthGuardLike;
  readonly middleware?: ReadonlyArray<SagaMiddlewareLike>;
  readonly rejects?: ReadonlyArray<SagaRejectSpec>;
  readonly steps?: ReadonlyArray<
    SagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
  >;
  readonly run?: SagaRunFn<TInput, TOutput, E, R, TCtx>;
  readonly finalize?: (state: Readonly<Record<string, unknown>>, input: TInput) => TOutput;
};

export type SagaDef<
  TInput = never,
  TOutput = unknown,
  E = unknown,
  R = object,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
> = {
  readonly _kind: 'Saga';
  readonly name: string;
  readonly input?: Schema.Decoder<unknown>;
  readonly auth?: SagaAuthGuardLike;
  readonly middleware?: ReadonlyArray<SagaMiddlewareLike>;
  readonly rejects?: ReadonlyArray<SagaRejectSpec>;
  readonly steps?: ReadonlyArray<
    SagaStepDef<TInput, unknown, Readonly<Record<string, unknown>>, TCtx, E, R>
  >;
  readonly run?: SagaRunFn<TInput, TOutput, E, R, TCtx>;
  readonly finalize?: (state: Readonly<Record<string, unknown>>, input: TInput) => TOutput;
  readonly toIR: () => CompiledSagaIR;
};

type AnySagaDef = {
  readonly _kind: 'Saga';
  readonly name: string;
  readonly input?: Schema.Decoder<unknown>;
  readonly auth?: SagaAuthGuardLike;
  readonly middleware?: ReadonlyArray<SagaMiddlewareLike>;
  readonly rejects?: ReadonlyArray<SagaRejectSpec>;
  readonly steps?: ReadonlyArray<{
    readonly name: string;
    readonly compensate?: unknown;
  }>;
  readonly run?: unknown;
};

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function toNonNegativeAmount(value: number): NonNegativeAmount {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return NonNegativeAmountSchema.make(safe);
}

function toNonNegativeInt(value: number): NonNegativeInt {
  const safe = Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  return NonNegativeIntSchema.make(safe);
}

function toOptionalUserId(value: string | undefined): UserId | undefined {
  if (!value) return undefined;
  const decoded = Schema.decodeUnknownOption(UserIdSchema)(value);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

function compileSagaAuthGuard(guard: SagaAuthGuardLike): CompiledAuthGuardIR {
  if (guard._kind === 'AuthGuard') {
    return guard.toIR();
  }
  const roles = guard.roles.length > 0 ? [...guard.roles] : undefined;
  const identityIr = guard.identity?.toIR();
  return {
    mode: roles ? 'role' : 'required',
    ...(roles ? { roles } : {}),
    ...(identityIr ? { identity: identityIr } : {}),
    ...(guard.policy ? { policies: [guard.policy] } : {}),
  };
}

function resolveRejectTag(spec: SagaRejectSpec): string {
  if (typeof spec === 'string') return spec;
  if ('rejectionMeta' in spec && spec.rejectionMeta?.tag) {
    return spec.rejectionMeta.tag;
  }
  return spec.name;
}

function collectMiddlewareNames(
  middleware: ReadonlyArray<SagaMiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).map((mw) => mw.name);
}

function collectMiddlewareRoles(
  middleware: ReadonlyArray<SagaMiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).flatMap((mw) => (mw.roles ? [...mw.roles] : []));
}

function collectMiddlewarePolicies(
  middleware: ReadonlyArray<SagaMiddlewareLike> | undefined
): ReadonlyArray<CompiledAuthzPolicyIR> {
  const policies: CompiledAuthzPolicyIR[] = [];
  for (const mw of middleware ?? []) {
    if (mw.policy) policies.push(mw.policy);
  }
  return policies;
}

export function isSagaDef(value: unknown): value is SagaDef {
  return isObjectRecord(value) && value._kind === 'Saga';
}

export function compileSagaIR(saga: AnySagaDef): CompiledSagaIR {
  const mode: 'steps' | 'run' = saga.run ? 'run' : 'steps';
  const steps: ReadonlyArray<CompiledSagaStepIR> = (saga.steps ?? []).map((step) => ({
    name: step.name,
    hasCompensation: typeof step.compensate === 'function',
  }));
  const middlewareRoles = collectMiddlewareRoles(saga.middleware);
  const middlewarePolicies = collectMiddlewarePolicies(saga.middleware);
  const inputFields = saga.input ? extractTypedStructFields(saga.input) : undefined;
  return {
    name: saga.name,
    mode,
    steps,
    ...(saga.auth ? { auth: compileSagaAuthGuard(saga.auth) } : {}),
    middleware: collectMiddlewareNames(saga.middleware),
    ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
    ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
    rejects: (saga.rejects ?? []).map(resolveRejectTag),
    ...(inputFields ? { inputFields } : {}),
  };
}

export const Saga = {
  define<
    S extends Schema.Decoder<unknown> | undefined = undefined,
    TOutput = unknown,
    E = DomainCoreError | Error,
    R = never,
    TCtx extends SagaRuntimeContext = SagaRuntimeContext,
    TInput = S extends Schema.Decoder<unknown> ? Schema.Schema.Type<S> : unknown,
  >(
    name: string,
    spec: SagaSpec<S, TOutput, E, R, TCtx, TInput>
  ): SagaDef<TInput, TOutput, E, R, TCtx> {
    const def: SagaDef<TInput, TOutput, E, R, TCtx> = {
      _kind: 'Saga',
      name,
      ...(spec.input ? { input: spec.input } : {}),
      ...(spec.auth ? { auth: spec.auth } : {}),
      ...(spec.middleware ? { middleware: [...spec.middleware] } : {}),
      ...(spec.rejects ? { rejects: [...spec.rejects] } : {}),
      ...(spec.steps ? { steps: [...spec.steps] } : {}),
      ...(spec.run ? { run: spec.run } : {}),
      ...(spec.finalize ? { finalize: spec.finalize } : {}),
      toIR: () => compileSagaIR(def),
    };
    return def;
  },
} as const;

function isEmptyAuthValue(actual: unknown): boolean {
  return (
    actual === null ||
    actual === undefined ||
    actual === '' ||
    (Array.isArray(actual) && actual.length === 0)
  );
}

function matchesNumericOp(actual: unknown, operator: FilterOp, expected: unknown): boolean {
  if (typeof actual !== 'number' || typeof expected !== 'number') return false;
  if (operator === 'isGreater') return actual > expected;
  if (operator === 'isGreaterEqual') return actual >= expected;
  if (operator === 'isLess') return actual < expected;
  return actual <= expected;
}

function matchesContainsOp(actual: unknown, expected: unknown, negate: boolean): boolean {
  const matched = Array.isArray(actual)
    ? actual.includes(expected)
    : typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected);
  return negate ? !matched : matched;
}

function matchesAuthOperator(
  actual: unknown,
  operator: FilterOp | 'in',
  expected: unknown
): boolean {
  switch (operator) {
    case 'in':
      return Array.isArray(expected) && expected.includes(actual);
    case 'is':
      return actual === expected;
    case 'isNot':
      return actual !== expected;
    case 'isGreater':
    case 'isGreaterEqual':
    case 'isLess':
    case 'isLessEqual':
      return matchesNumericOp(actual, operator, expected);
    case 'contains':
      return matchesContainsOp(actual, expected, false);
    case 'doesNotContain':
      return matchesContainsOp(actual, expected, true);
    case 'isEmpty':
      return isEmptyAuthValue(actual);
    case 'isNotEmpty':
      return !isEmptyAuthValue(actual);
    case 'isAnyOf':
      return Array.isArray(expected) && expected.includes(actual);
    case 'isNoneOf':
      return Array.isArray(expected) && !expected.includes(actual);
    default:
      return false;
  }
}

function readActorField(
  actor: DomainSession | SagaActor,
  source: 'userId' | 'email' | 'profileField',
  field?: string
): unknown {
  if (source === 'userId') return actor.userId;
  if (source === 'email') return actor.email;
  return field ? actor.profile?.[field] : undefined;
}

function matchesActorCondition(
  actor: DomainSession | SagaActor,
  cond: AuthActorConditionIR
): boolean {
  if (cond.kind === 'hasRole') {
    return cond.roles.some((role) => actor.roles.some((r) => r === role));
  }
  const actual = readActorField(actor, cond.source, cond.field);
  return matchesAuthOperator(actual, cond.operator, cond.value);
}

type AuthCheckFailure = {
  readonly errorTag: 'Unauthorized' | 'Forbidden';
  readonly errorMessage: string;
};

function evaluateSagaPolicyRule(
  policyName: string,
  rule: CompiledAuthzPolicyIR['rules'][number],
  actor: DomainSession | SagaActor
): { readonly stop: boolean; readonly failure?: AuthCheckFailure } {
  switch (rule.kind) {
    case 'allowIf':
      return { stop: rule.conditions.every((cond) => matchesActorCondition(actor, cond)) };
    case 'forbidIf':
      return rule.conditions.every((cond) => matchesActorCondition(actor, cond))
        ? {
            stop: true,
            failure: {
              errorTag: 'Forbidden',
              errorMessage: rule.message ?? `Forbidden by policy '${policyName}'`,
            },
          }
        : { stop: false };
    case 'requireRole':
      return !rule.roles.some((role) => actor.roles.some((r) => r === role))
        ? {
            stop: true,
            failure: {
              errorTag: 'Forbidden',
              errorMessage: rule.message ?? `Requires one of roles: [${rule.roles.join(', ')}]`,
            },
          }
        : { stop: false };
    case 'requireActor':
      return !rule.conditions.every((cond) => matchesActorCondition(actor, cond))
        ? {
            stop: true,
            failure: {
              errorTag: 'Forbidden',
              errorMessage: rule.message ?? `Forbidden by policy '${policyName}'`,
            },
          }
        : { stop: false };
    default:
      return { stop: false };
  }
}

function evaluateSagaPolicy(
  policy: CompiledAuthzPolicyIR,
  actor: DomainSession | SagaActor
): AuthCheckFailure | undefined {
  for (const rule of policy.rules) {
    const res = evaluateSagaPolicyRule(policy.name, rule, actor);
    if (res.stop) return res.failure;
  }
  return undefined;
}

function collectSagaPolicies(
  auth: SagaAuthGuardLike | undefined,
  middleware: ReadonlyArray<SagaMiddlewareLike> | undefined
): ReadonlyArray<CompiledAuthzPolicyIR> {
  const policies: CompiledAuthzPolicyIR[] = [];
  if (auth) {
    if (auth._kind === 'AuthGuard') {
      const compiled = auth.toIR();
      if (compiled.policies) policies.push(...compiled.policies);
    } else if (auth.policy) {
      policies.push(auth.policy);
    }
  }
  for (const mw of middleware ?? []) {
    if (mw.policy) policies.push(mw.policy);
  }
  return policies;
}

function resolveAuthGuardRoles(
  auth: SagaAuthGuardLike | undefined
): ReadonlyArray<string> | undefined {
  if (!auth) return undefined;
  if (auth._kind === 'AuthGuard') {
    return auth.mode === 'role' && auth.roles?.length ? auth.roles : undefined;
  }
  return auth.roles.length > 0 ? auth.roles : undefined;
}

function collectStaticRoleGroups(
  auth: SagaAuthGuardLike | undefined,
  middleware: ReadonlyArray<SagaMiddlewareLike> | undefined
): ReadonlyArray<ReadonlyArray<string>> {
  const groups: ReadonlyArray<string>[] = [];
  const authRoles = resolveAuthGuardRoles(auth);
  if (authRoles) {
    groups.push(authRoles);
  }
  for (const mw of middleware ?? []) {
    if (mw.roles && mw.roles.length > 0) {
      groups.push(mw.roles);
    }
  }
  return groups;
}

function checkSagaAuthorization(
  saga: AnySagaDef,
  actor: DomainSession | SagaActor | null | undefined
): AuthCheckFailure | undefined {
  const policies = collectSagaPolicies(saga.auth, saga.middleware);
  const roleGroups = collectStaticRoleGroups(saga.auth, saga.middleware);
  const authMode = saga.auth
    ? saga.auth._kind === 'AuthGuard'
      ? saga.auth.mode
      : 'required'
    : undefined;
  const requiresAuth =
    (authMode !== undefined && authMode !== 'public') ||
    policies.length > 0 ||
    roleGroups.length > 0;

  if (!requiresAuth) return undefined;
  if (!actor || !actor.userId) {
    return { errorTag: 'Unauthorized', errorMessage: 'Authentication required' };
  }
  for (const requiredRoles of roleGroups) {
    if (!requiredRoles.some((role) => actor.roles.some((r) => r === role))) {
      return {
        errorTag: 'Forbidden',
        errorMessage: `Requires one of roles: [${requiredRoles.join(', ')}]`,
      };
    }
  }
  for (const policy of policies) {
    const denied = evaluateSagaPolicy(policy, actor);
    if (denied) return denied;
  }
  return undefined;
}

function resolveErrorTag(err: object, fallbackTag: string): string {
  if ('_tag' in err && typeof err._tag === 'string' && err._tag.length > 0) {
    return err._tag;
  }
  if ('code' in err && typeof err.code === 'string' && err.code.length > 0) {
    return err.code;
  }
  if (err instanceof Error && typeof err.name === 'string' && err.name && err.name !== 'Error') {
    return err.name;
  }
  return fallbackTag;
}

function resolveErrorMessage(err: object): string {
  if ('message' in err && typeof err.message === 'string' && err.message.length > 0) {
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function extractSagaError(
  err: unknown,
  fallbackTag = 'SagaError'
): { readonly errorTag: string; readonly errorMessage: string } {
  if (err && typeof err === 'object') {
    return {
      errorTag: resolveErrorTag(err, fallbackTag),
      errorMessage: resolveErrorMessage(err),
    };
  }
  return { errorTag: fallbackTag, errorMessage: String(err) };
}

function extractCauseError(
  cause: Cause.Cause<unknown>,
  fallbackTag = 'SagaError'
): { readonly errorTag: string; readonly errorMessage: string } {
  const found = Cause.findErrorOption(cause);
  const underlying = Option.isSome(found) ? found.value : Cause.squash(cause);
  return extractSagaError(underlying, fallbackTag);
}

type TrackedSagaStep<E, R> = {
  readonly name: string;
  readonly result: unknown;
  readonly durationMs: NonNegativeAmount;
  readonly compensate?: () => Effect.Effect<void, E, R>;
};

function runLifoCompensationsEffect<E, R>(
  completed: ReadonlyArray<TrackedSagaStep<E, R>>
): Effect.Effect<
  {
    readonly compensatedSteps: ReadonlyArray<string>;
    readonly compensationErrors: ReadonlyArray<SagaCompensationError>;
  },
  never,
  R
> {
  return Effect.gen(function* () {
    const compensatedSteps: string[] = [];
    const compensationErrors: SagaCompensationError[] = [];
    for (let i = completed.length - 1; i >= 0; i -= 1) {
      const entry = completed[i]!;
      if (!entry.compensate) continue;
      const compEff = entry.compensate();
      const outcome = yield* Effect.matchCause(compEff, {
        onFailure: (cause) => ({
          ok: false as const,
          ...extractCauseError(cause, 'CompensationError'),
        }),
        onSuccess: () => ({ ok: true as const }),
      });
      if (outcome.ok) {
        compensatedSteps.push(entry.name);
      } else {
        compensationErrors.push({
          step: entry.name,
          errorTag: outcome.errorTag,
          errorMessage: outcome.errorMessage,
        });
      }
    }
    return { compensatedSteps, compensationErrors };
  });
}

function emitSafeSagaTrace(
  runtimeCtx: SagaRuntimeContext | undefined,
  payload: SagaTracePayload
): void {
  if (!runtimeCtx?.onTrace) return;
  try {
    runtimeCtx.onTrace(payload);
  } catch {
    // Observer errors must never break Saga execution
  }
}

function buildSagaReceipts<E, R>(
  completed: ReadonlyArray<TrackedSagaStep<E, R>>
): ReadonlyArray<SagaStepReceipt> {
  return completed.map((entry) => ({
    step: entry.name,
    result: entry.result,
    durationMs: entry.durationMs,
  }));
}

function finalizeSagaOutput<TInput, TOutput, E, R, TCtx extends SagaRuntimeContext>(
  saga: SagaDef<TInput, TOutput, E, R, TCtx>,
  completed: ReadonlyArray<TrackedSagaStep<E, R>>,
  state: Readonly<Record<string, unknown>>,
  resolvedInput: TInput
): TOutput;
function finalizeSagaOutput(
  saga: {
    readonly finalize?: (state: Readonly<Record<string, unknown>>, input: unknown) => unknown;
  },
  completed: ReadonlyArray<TrackedSagaStep<unknown, unknown>>,
  state: Readonly<Record<string, unknown>>,
  resolvedInput: unknown
): unknown {
  if (saga.finalize) {
    return saga.finalize({ ...state }, resolvedInput);
  }
  return completed.length > 0 ? completed[completed.length - 1]!.result : undefined;
}

function executeDeclarativeStepsEffect<TInput, TOutput, E, R, TCtx extends SagaRuntimeContext>(
  saga: SagaDef<TInput, TOutput, E, R, TCtx>,
  resolvedInput: TInput,
  ctx: TCtx
): Effect.Effect<SagaExecutionResult<TOutput>, never, R> {
  return Effect.gen(function* () {
    const steps = saga.steps ?? [];
    const state: Record<string, unknown> = {};
    const completedRef = yield* Ref.make<Array<TrackedSagaStep<E, R>>>([]);
    const failedStepRef = yield* Ref.make<string>('steps');

    const runAllSteps = Effect.gen(function* () {
      for (const step of steps) {
        yield* Ref.set(failedStepRef, step.name);
        const stepStarted = nowMs();
        const stepResult = yield* step.execute(ctx, resolvedInput, { ...state });
        state[step.name] = stepResult;
        const snapshotAfterStep = { ...state };
        yield* Ref.update(completedRef, (prev) => [
          ...prev,
          {
            name: step.name,
            result: stepResult,
            durationMs: toNonNegativeAmount(nowMs() - stepStarted),
            compensate: step.compensate
              ? () => step.compensate!(ctx, stepResult, resolvedInput, snapshotAfterStep)
              : undefined,
          },
        ]);
      }
      const completed = yield* Ref.get(completedRef);
      const output = finalizeSagaOutput(saga, completed, state, resolvedInput);
      return {
        ok: true as const,
        output,
        completedSteps: completed.map((c) => c.name),
        receipts: buildSagaReceipts(completed),
      } satisfies SagaSuccessResult<TOutput>;
    });

    return yield* Effect.matchCauseEffect(runAllSteps, {
      onFailure: (cause) =>
        Effect.gen(function* () {
          const completed = yield* Ref.get(completedRef);
          const failedStep = yield* Ref.get(failedStepRef);
          const rollback = yield* runLifoCompensationsEffect(completed);
          const errInfo = extractCauseError(cause);
          return {
            ok: false as const,
            failedStep,
            errorTag: errInfo.errorTag,
            errorMessage: errInfo.errorMessage,
            completedSteps: completed.map((c) => c.name),
            compensatedSteps: rollback.compensatedSteps,
            compensationErrors: rollback.compensationErrors,
          } satisfies SagaFailureResult;
        }),
      onSuccess: (res) => Effect.succeed(res),
    });
  });
}

function executeRunFnEffect<TInput, TOutput, E, R, TCtx extends SagaRuntimeContext>(
  saga: SagaDef<TInput, TOutput, E, R, TCtx>,
  resolvedInput: TInput,
  ctx: TCtx
): Effect.Effect<SagaExecutionResult<TOutput>, never, R> {
  return Effect.gen(function* () {
    const state: Record<string, unknown> = {};
    const completedRef = yield* Ref.make<Array<TrackedSagaStep<E, R>>>([]);
    const failedStepRef = yield* Ref.make<string>('run');

    const stepCtx: SagaStepContext<TCtx> = {
      ...ctx,
      state,
      step<TResult, EStep = DomainCoreError | Error, RStep = never>(
        stepName: string,
        execEff:
          | Effect.Effect<TResult, EStep, RStep>
          | ((c: SagaStepContext<TCtx>) => Effect.Effect<TResult, EStep, RStep>),
        compensateFn?: (
          stepResult: TResult,
          c: SagaStepContext<TCtx>
        ) => Effect.Effect<void, EStep, RStep>
      ): Effect.Effect<TResult, EStep, RStep> {
        return Effect.gen(function* () {
          const stepStarted = nowMs();
          yield* Ref.set(failedStepRef, stepName);
          const eff = typeof execEff === 'function' ? execEff(stepCtx) : execEff;
          const stepResult = yield* eff;
          yield* Ref.set(failedStepRef, 'run');
          state[stepName] = stepResult;
          const recordStep: TrackedSagaStep<E, R> = {
            name: stepName,
            result: stepResult,
            durationMs: toNonNegativeAmount(nowMs() - stepStarted),
            compensate: compensateFn
              ? (): Effect.Effect<void, E, R> =>
                  toGenericCompensate(compensateFn(stepResult, stepCtx))
              : undefined,
          };
          yield* Ref.update(completedRef, (prev) => [...prev, recordStep]);
          return stepResult;
        });
      },
    };

    const runProgram = saga.run!(stepCtx, resolvedInput);
    return yield* Effect.matchCauseEffect(runProgram, {
      onFailure: (cause) =>
        Effect.gen(function* () {
          const completed = yield* Ref.get(completedRef);
          const failedStep = yield* Ref.get(failedStepRef);
          const rollback = yield* runLifoCompensationsEffect(completed);
          const errInfo = extractCauseError(cause);
          return {
            ok: false as const,
            failedStep,
            errorTag: errInfo.errorTag,
            errorMessage: errInfo.errorMessage,
            completedSteps: completed.map((c) => c.name),
            compensatedSteps: rollback.compensatedSteps,
            compensationErrors: rollback.compensationErrors,
          } satisfies SagaFailureResult;
        }),
      onSuccess: (output) =>
        Effect.map(Ref.get(completedRef), (completed) => ({
          ok: true as const,
          output,
          completedSteps: completed.map((c) => c.name),
          receipts: buildSagaReceipts(completed),
        })),
    });
  });
}

function toGenericCompensate<EIn, RIn, EOut, ROut>(
  eff: Effect.Effect<void, EIn, RIn>
): Effect.Effect<void, EOut, ROut>;
function toGenericCompensate<EIn, RIn>(eff: Effect.Effect<void, EIn, RIn>): unknown {
  return eff;
}

function failPrecondition(
  failedStep: 'auth' | 'input',
  errorTag: string,
  errorMessage: string
): SagaFailureResult {
  return {
    ok: false,
    failedStep,
    errorTag,
    errorMessage,
    completedSteps: [],
    compensatedSteps: [],
    compensationErrors: [],
  };
}

function decodeSagaInputValue<TInput>(
  schema: Schema.Decoder<unknown>,
  input: TInput
): Result.Result<TInput, string>;
function decodeSagaInputValue(
  schema: Schema.Decoder<unknown>,
  input: unknown
): Result.Result<unknown, string> {
  const decoded = Schema.decodeUnknownResult(schema)(input);
  return Result.mapError(decoded, (failure) => String(failure));
}

function resolveRuntimeContext<TCtx extends SagaRuntimeContext>(runtimeCtx: TCtx | undefined): TCtx;
function resolveRuntimeContext(runtimeCtx: SagaRuntimeContext | undefined): object {
  return runtimeCtx ?? {};
}

export function executeSagaEffect<
  TInput = unknown,
  TOutput = unknown,
  E = DomainCoreError | Error,
  R = never,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
>(
  saga: SagaDef<TInput, TOutput, E, R, TCtx>,
  input: TInput,
  runtimeCtx?: TCtx
): Effect.Effect<SagaExecutionResult<TOutput>, never, R> {
  return Effect.gen(function* () {
    const startedAt = nowMs();
    const ctx = resolveRuntimeContext(runtimeCtx);
    const finish = (result: SagaExecutionResult<TOutput>): SagaExecutionResult<TOutput> => {
      const actorUserId = toOptionalUserId(ctx.actor?.userId);
      emitSafeSagaTrace(ctx, {
        kind: 'saga',
        name: saga.name,
        durationMs: toNonNegativeAmount(nowMs() - startedAt),
        ok: result.ok,
        ...(!result.ok ? { errorTag: result.errorTag } : {}),
        ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
        ...(actorUserId ? { actorUserId } : {}),
        stepCount: toNonNegativeInt(result.completedSteps.length),
        ...(ctx.metadata ? { metadata: ctx.metadata } : {}),
      });
      return result;
    };

    const authFailure = checkSagaAuthorization(saga, ctx.actor);
    if (authFailure) {
      return finish(failPrecondition('auth', authFailure.errorTag, authFailure.errorMessage));
    }

    let resolvedInput: TInput = input;
    if (saga.input) {
      const decoded = decodeSagaInputValue(saga.input, input);
      if (Result.isFailure(decoded)) {
        return finish(failPrecondition('input', 'ValidationError', decoded.failure));
      }
      resolvedInput = decoded.success;
    }

    const result = saga.run
      ? yield* executeRunFnEffect(saga, resolvedInput, ctx)
      : yield* executeDeclarativeStepsEffect(saga, resolvedInput, ctx);
    return finish(result);
  }).pipe(Effect.withSpan(`saga.${saga.name}`));
}

export function executeSaga<
  TInput = unknown,
  TOutput = unknown,
  E = DomainCoreError | Error,
  TCtx extends SagaRuntimeContext = SagaRuntimeContext,
>(
  saga: SagaDef<TInput, TOutput, E, never, TCtx>,
  input: TInput,
  runtimeCtx?: TCtx
): Promise<SagaExecutionResult<TOutput>> {
  return Effect.runPromise(executeSagaEffect(saga, input, runtimeCtx));
}
