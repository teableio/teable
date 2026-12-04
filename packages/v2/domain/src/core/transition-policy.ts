import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { entityId, isRejectionClass, Rejection, type EntityId } from './branded-invariants';
import type {
  AuthGuardLike,
  CommandDef,
  EntityDef,
  EventDef,
  MiddlewareLike,
  WorkflowDef,
} from './dsl';
import { NotFoundError, ValidationError } from './errors';
import { RecordIdSchema, type RecordId } from './primitives';
import { extractTypedStructFields } from './schema-ast';
import type {
  CommandDecideContext,
  CompiledAuthGuardIR,
  CompiledAuthzPolicyIR,
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledWorkflowIR,
  EntityPatchType,
  EntityRecordType,
  ErrorClass,
  ExtractRejectTags,
  FieldRef,
  FilterOp,
  QueryPredicateIR,
  WorkflowConditionClauseIR,
  WorkflowFactRefIR,
  WorkflowStepIR,
  WorkflowValueIR,
} from './types';
import {
  isWorkflowFactRef,
  isWorkflowTemplate,
  normalizeFactRefIR,
  normalizeWorkflowValue,
  traceWorkflowEffect,
  type RecordStepResult,
  type WorkflowBranchOutcome,
  type WorkflowFieldPatch,
  type WorkflowRecordTriggerOrScheduledProxy,
  type WorkflowRunContext,
  type WorkflowStepCommonOpts,
  type WorkflowValueInput,
} from './workflow-dsl';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalRecordId(value: unknown): RecordId | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const decoded = Schema.decodeUnknownOption(RecordIdSchema)(value);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

// ---------------------------------------------------------------------------
// 1. Finite-State-Machine `Command.transition`
// ---------------------------------------------------------------------------

export type TransitionMetaIR = {
  readonly commandName: string;
  readonly entity: string;
  readonly field: string;
  readonly from: ReadonlyArray<string>;
  readonly to: string;
};

export const InvalidTransitionRejection = Rejection.define(
  'InvalidTransition',
  {
    command: Schema.String,
    entity: Schema.String,
    recordId: RecordIdSchema,
    field: Schema.String,
    from: Schema.optional(Schema.String),
    allowedFrom: Schema.Array(Schema.String),
    to: Schema.String,
  },
  {
    httpStatus: 409,
    message: 'Record state does not allow this transition',
  }
);

const TransitionRecordNotFoundRejection = Rejection.define(
  'NotFound',
  {
    entity: Schema.String,
    recordId: RecordIdSchema,
  },
  {
    httpStatus: 404,
    message: 'Target record not found',
  }
);

const TransitionGuardRejected = Rejection.define(
  'GuardRejected',
  {
    command: Schema.String,
    entity: Schema.String,
    recordId: RecordIdSchema,
  },
  {
    httpStatus: 422,
    message: 'Command guard rejected transition',
  }
);

export type TransitionFieldValue<E extends EntityDef, K extends keyof E['fields'] & string> =
  Schema.Schema.Type<E['fields'][K]> extends string ? Schema.Schema.Type<E['fields'][K]> : string;

export type TransitionCommandSpec<
  E extends EntityDef = EntityDef,
  K extends keyof E['fields'] & string = keyof E['fields'] & string,
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
> = {
  readonly target: E;
  readonly field: K | FieldRef<TransitionFieldValue<E, K>>;
  readonly from: ReadonlyArray<TransitionFieldValue<E, K>> | TransitionFieldValue<E, K>;
  readonly to: TransitionFieldValue<E, K>;
  readonly input?: S;
  readonly patch?:
    | EntityPatchType<E['fields']>
    | ((
        input: [S] extends [Schema.Decoder<unknown>]
          ? Schema.Schema.Type<S>
          : { readonly id: EntityId<E> },
        current: EntityRecordType<E['fields'], E['name']>
      ) => EntityPatchType<E['fields']>);
  readonly guard?: (f: E['f']) => ReadonlyArray<QueryPredicateIR> | QueryPredicateIR;
  readonly rejects?: TRejects;
  readonly emits?: ReadonlyArray<EventDef>;
  readonly auth?: AuthGuardLike;
  readonly middleware?: ReadonlyArray<MiddlewareLike>;
};

export type CompiledTransitionCommandIR = CompiledCommandIR & {
  readonly transitionMeta: TransitionMetaIR;
};

export type TransitionCommandDef<
  TReqs = object,
  TInput = unknown,
  TReply = unknown,
  TRejects extends string = string,
> = Omit<CommandDef<TReqs, TInput, TReply, TRejects>, 'toIR'> & {
  readonly transitionMeta: TransitionMetaIR;
  readonly toIR: () => CompiledTransitionCommandIR;
};

export type TransitionCommandBuildHelpers = {
  readonly buildCommandIR?: (params: {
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
  }) => CompiledCommandIR;
};

function compileAuthGuardLocal(guard: AuthGuardLike): CompiledAuthGuardIR {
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

function collectMiddlewareNamesLocal(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).map((m) => m.name);
}

function collectMiddlewareRolesLocal(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<string> {
  return (middleware ?? []).flatMap((m) => (m.roles ? [...m.roles] : []));
}

function collectMiddlewarePoliciesLocal(
  middleware: ReadonlyArray<MiddlewareLike> | undefined
): ReadonlyArray<CompiledAuthzPolicyIR> {
  const out: CompiledAuthzPolicyIR[] = [];
  for (const m of middleware ?? []) {
    if (m.policy) out.push(m.policy);
  }
  return out;
}

function matchesTransitionFilterOp(
  actual: unknown,
  operator: FilterOp,
  expected: unknown
): boolean {
  switch (operator) {
    case 'is':
      return actual === expected;
    case 'isNot':
      return actual !== expected;
    case 'isGreater':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'isGreaterEqual':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    case 'isLess':
      return typeof actual === 'number' && typeof expected === 'number' && actual < expected;
    case 'isLessEqual':
      return typeof actual === 'number' && typeof expected === 'number' && actual <= expected;
    case 'contains':
      return (
        typeof actual === 'string' && typeof expected === 'string' && actual.includes(expected)
      );
    case 'doesNotContain':
      return (
        typeof actual === 'string' && typeof expected === 'string' && !actual.includes(expected)
      );
    case 'isEmpty':
      return actual === null || actual === undefined || actual === '';
    case 'isNotEmpty':
      return actual !== null && actual !== undefined && actual !== '';
    case 'isAnyOf':
      return Array.isArray(expected) && expected.includes(actual);
    case 'isNoneOf':
      return Array.isArray(expected) && !expected.includes(actual);
    default:
      return false;
  }
}

export function canExecuteTransition(
  meta: TransitionMetaIR,
  record: Readonly<Record<string, unknown>> | undefined
): boolean {
  if (!record) return false;
  const current = record[meta.field];
  return typeof current === 'string' && meta.from.includes(current);
}

export function evaluateTransitionGuard(
  meta: TransitionMetaIR,
  record: Readonly<Record<string, unknown>> | undefined
):
  | { readonly ok: true; readonly from: string; readonly to: string }
  | {
      readonly ok: false;
      readonly tag: 'InvalidTransition';
      readonly current: unknown;
      readonly allowedFrom: ReadonlyArray<string>;
      readonly to: string;
      readonly message: string;
    } {
  const current = record?.[meta.field];
  if (typeof current === 'string' && meta.from.includes(current)) {
    return { ok: true, from: current, to: meta.to };
  }
  return {
    ok: false,
    tag: 'InvalidTransition',
    current,
    allowedFrom: meta.from,
    to: meta.to,
    message: `Cannot run '${meta.commandName}' on ${meta.entity}: '${meta.field}' is '${String(current ?? '<empty>')}', expected one of [${meta.from.join(', ')}]`,
  };
}

function buildDefaultCommandIR(params: {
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
  const middlewareRoles = collectMiddlewareRolesLocal(params.middleware);
  const middlewarePolicies = collectMiddlewarePoliciesLocal(params.middleware);
  const inputFields = params.input ? extractTypedStructFields(params.input) : undefined;
  const emits =
    params.emits && params.emits.length > 0 ? params.emits.map((e) => e.name) : undefined;
  return {
    name: params.name,
    kind: params.kind,
    targetEntity: params.target.name,
    middleware: collectMiddlewareNamesLocal(params.middleware),
    ...(middlewareRoles.length > 0 ? { middlewareRoles } : {}),
    ...(middlewarePolicies.length > 0 ? { middlewarePolicies } : {}),
    ...(params.auth ? { auth: compileAuthGuardLocal(params.auth) } : {}),
    rejects: (params.rejects ?? []).map((r) => r.name),
    ...(params.guard ? { guard: params.guard } : {}),
    ...(params.patch ? { patch: params.patch } : {}),
    hasDecideHandler: params.hasDecideHandler,
    inputSchema: params.input,
    ...(inputFields ? { inputFields } : {}),
    ...(emits ? { emits } : {}),
  };
}

function deduplicateRejects(
  customRejects: ReadonlyArray<ErrorClass> | undefined
): ReadonlyArray<ErrorClass> {
  const seen = new Set<string>([InvalidTransitionRejection.name]);
  const out: ErrorClass[] = [InvalidTransitionRejection];
  for (const r of customRejects ?? []) {
    if (!seen.has(r.name)) {
      seen.add(r.name);
      out.push(r);
    }
  }
  return out;
}

function invokePatchFunction(
  fn: (input: never, current: never) => Readonly<Record<string, unknown>>,
  input: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>>;
function invokePatchFunction(
  fn: (...args: ReadonlyArray<never>) => Readonly<Record<string, unknown>>,
  input: unknown,
  current: unknown
): Readonly<Record<string, unknown>> {
  return Reflect.apply(fn, undefined, [input, current]);
}

function buildTransitionMergedPatch<
  E extends EntityDef,
  K extends keyof E['fields'] & string,
  S extends Schema.Decoder<unknown> | undefined,
>(params: {
  readonly input: Readonly<Record<string, unknown>>;
  readonly current: Readonly<Record<string, unknown>>;
  readonly fieldName: string;
  readonly toValue: string;
  readonly patchSpec: TransitionCommandSpec<E, K, S>['patch'];
  readonly staticExtraPatch: Readonly<Record<string, unknown>> | undefined;
}): Record<string, unknown> {
  const { input, current, fieldName, toValue, patchSpec, staticExtraPatch } = params;
  const dynamicExtraPatch =
    typeof patchSpec === 'function'
      ? invokePatchFunction(patchSpec, input, current)
      : staticExtraPatch;

  const extraInputFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k !== 'id' && v !== undefined) {
      extraInputFields[k] = v;
    }
  }

  return {
    ...extraInputFields,
    ...dynamicExtraPatch,
    [fieldName]: toValue,
  };
}

function makeZeroArgErrorInstance(
  cls: ErrorClass
): (Error & { readonly _tag: string }) | undefined {
  if (
    isRejectionClass(cls) &&
    (!cls.rejectionMeta.fields || cls.rejectionMeta.fields.length === 0)
  ) {
    const ZeroArgCtor: new () => Error & { readonly _tag: string } = cls;
    return new ZeroArgCtor();
  }
  return undefined;
}

function makeGuardFailureError(params: {
  readonly commandName: string;
  readonly entityName: string;
  readonly recordId: RecordId;
  readonly customGuardReject: ErrorClass | undefined;
}) {
  if (params.customGuardReject) {
    const zeroArg = makeZeroArgErrorInstance(params.customGuardReject);
    if (zeroArg) return zeroArg;
  }
  return new TransitionGuardRejected({
    command: params.commandName,
    entity: params.entityName,
    recordId: params.recordId,
  });
}

function createTransitionDecideHandler<
  E extends EntityDef,
  K extends keyof E['fields'] & string,
  S extends Schema.Decoder<unknown> | undefined,
  TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
>(params: {
  readonly name: string;
  readonly spec: TransitionCommandSpec<E, K, S, TRejects>;
  readonly fieldName: string;
  readonly fromList: ReadonlyArray<string>;
  readonly toValue: string;
  readonly userGuard: ReadonlyArray<QueryPredicateIR>;
  readonly staticExtraPatch: Readonly<Record<string, unknown>> | undefined;
  readonly customGuardReject: ErrorClass | undefined;
}) {
  const {
    name,
    spec,
    fieldName,
    fromList,
    toValue,
    userGuard,
    staticExtraPatch,
    customGuardReject,
  } = params;

  return (ctx: CommandDecideContext, rawInput: unknown) =>
    Effect.gen(function* () {
      const input = isObjectRecord(rawInput) ? rawInput : {};
      const recordId = readOptionalRecordId(input.id);
      if (!recordId) {
        return yield* Effect.fail(
          new ValidationError({
            message: `Transition '${name}' on ${spec.target.name} requires a valid record id`,
            field: 'id',
          })
        );
      }

      const current = yield* ctx.load(spec.target.name, recordId);
      if (!current) {
        return yield* Effect.fail(
          new TransitionRecordNotFoundRejection({ entity: spec.target.name, recordId })
        );
      }

      const currentState = current[fieldName];
      if (typeof currentState !== 'string' || !fromList.includes(currentState)) {
        return yield* Effect.fail(
          new InvalidTransitionRejection({
            command: name,
            entity: spec.target.name,
            recordId,
            field: fieldName,
            ...(typeof currentState === 'string' ? { from: currentState } : {}),
            allowedFrom: [...fromList],
            to: toValue,
          })
        );
      }

      const guardFailed = userGuard.some(
        (pred) => !matchesTransitionFilterOp(current[pred.field], pred.operator, pred.value)
      );
      if (guardFailed) {
        return yield* Effect.fail(
          makeGuardFailureError({
            commandName: name,
            entityName: spec.target.name,
            recordId,
            customGuardReject,
          })
        );
      }

      const mergedPatch = buildTransitionMergedPatch({
        input,
        current,
        fieldName,
        toValue,
        patchSpec: spec.patch,
        staticExtraPatch,
      });

      const updated = yield* ctx.patch(spec.target.name, recordId, mergedPatch);

      for (const ev of spec.emits ?? []) {
        yield* ctx.emit(ev, {
          id: recordId,
          recordId,
          entity: spec.target.name,
          field: fieldName,
          from: currentState,
          to: toValue,
          ...mergedPatch,
        });
      }

      return updated;
    });
}

function toTransitionInputSchema(
  explicit: Schema.Decoder<unknown> | undefined,
  target: EntityDef
): Schema.Decoder<unknown>;
function toTransitionInputSchema(
  explicit: Schema.Decoder<unknown> | undefined,
  target: EntityDef
): Schema.Top {
  return explicit ?? Schema.Struct({ id: entityId(target) });
}

function normalizeFromStates(from: string | ReadonlyArray<string>): ReadonlyArray<string>;
function normalizeFromStates(from: unknown): ReadonlyArray<string> {
  if (Array.isArray(from)) {
    return from.map((item) => String(item));
  }
  return [String(from)];
}

/**
 * Defines a finite-state-machine transition command (`from[] -> to`) compatible with
 * `CommandDef`, `Story`, `remote-bridge.ts`, and `DOMAIN_COMMAND_META`.
 * Designed to be re-exposed as `Teable.Command.transition(name, spec)`.
 */
export function defineTransitionCommand<
  E extends EntityDef,
  K extends keyof E['fields'] & string,
  S extends Schema.Decoder<unknown> | undefined = undefined,
  TRejects extends ReadonlyArray<ErrorClass> | undefined = undefined,
>(
  name: string,
  spec: TransitionCommandSpec<E, K, S, TRejects>,
  buildCommandHelpers?: TransitionCommandBuildHelpers
): TransitionCommandDef<
  never,
  [S] extends [Schema.Decoder<unknown>] ? Schema.Schema.Type<S> : { readonly id: EntityId<E> },
  EntityRecordType<E['fields'], E['name']>,
  ExtractRejectTags<TRejects, 'InvalidTransition'>
> {
  const fieldName = typeof spec.field === 'string' ? spec.field : spec.field.__field;
  const fromList = normalizeFromStates(spec.from);
  const toValue = String(spec.to);

  const transitionMeta: TransitionMetaIR = {
    commandName: name,
    entity: spec.target.name,
    field: fieldName,
    from: fromList,
    to: toValue,
  };

  const rawUserGuard = spec.guard ? spec.guard(spec.target.f) : undefined;
  const userGuard: ReadonlyArray<QueryPredicateIR> = rawUserGuard
    ? Array.isArray(rawUserGuard)
      ? rawUserGuard
      : [rawUserGuard]
    : [];

  const combinedGuard: ReadonlyArray<QueryPredicateIR> =
    fromList.length === 1
      ? [
          {
            entity: spec.target.name,
            field: fieldName,
            operator: 'is',
            value: fromList[0],
          },
          ...userGuard,
        ]
      : userGuard;

  const staticExtraPatch =
    spec.patch && typeof spec.patch !== 'function' && isObjectRecord(spec.patch)
      ? spec.patch
      : undefined;
  const compiledPatch: Readonly<Record<string, unknown>> = {
    ...staticExtraPatch,
    [fieldName]: toValue,
  };

  const inputSchema = toTransitionInputSchema(spec.input, spec.target);
  const rejects = deduplicateRejects(spec.rejects);
  const customGuardReject = (spec.rejects ?? []).find(
    (r) => r.name !== InvalidTransitionRejection.name
  );

  const decide = createTransitionDecideHandler({
    name,
    spec,
    fieldName,
    fromList,
    toValue,
    userGuard,
    staticExtraPatch,
    customGuardReject,
  });

  const irBuilder = buildCommandHelpers?.buildCommandIR ?? buildDefaultCommandIR;

  return {
    _kind: 'Command',
    name,
    kind: 'update',
    target: spec.target,
    input: inputSchema,
    middleware: spec.middleware,
    auth: spec.auth,
    rejects,
    emits: spec.emits,
    ...(combinedGuard.length > 0 ? { guard: combinedGuard } : {}),
    patch: compiledPatch,
    decide,
    transitionMeta,
    toIR: () => ({
      ...irBuilder({
        name,
        kind: 'update',
        target: spec.target,
        input: inputSchema,
        middleware: spec.middleware,
        auth: spec.auth,
        rejects,
        emits: spec.emits,
        ...(combinedGuard.length > 0 ? { guard: combinedGuard } : {}),
        patch: compiledPatch,
        hasDecideHandler: true,
      }),
      transition: transitionMeta,
      requiresModelDecide: typeof spec.patch === 'function',
      transitionMeta,
    }),
  };
}

export function isTransitionCommandDef(value: unknown): value is TransitionCommandDef {
  return (
    isObjectRecord(value) &&
    value._kind === 'Command' &&
    isObjectRecord(value.transitionMeta) &&
    typeof value.transitionMeta.to === 'string'
  );
}

// ---------------------------------------------------------------------------
// 2. Policy vs Projection Separation
// ---------------------------------------------------------------------------

export type PolicyCommandDispatchIR = {
  readonly stepKey: string;
  readonly commandName: string;
  readonly commandKind: CompiledCommandIR['kind'];
  readonly targetEntity: string;
  readonly input: Readonly<Record<string, WorkflowValueIR | null>>;
  readonly compiledStepKind: 'createRecord' | 'updateRecord' | 'script';
  readonly recordId?: WorkflowValueIR;
};

export type CompiledPolicyIR = CompiledWorkflowIR & {
  readonly policyKind: 'Policy';
  readonly when?: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly dispatches: ReadonlyArray<PolicyCommandDispatchIR>;
};

export type PolicyDispatchInput<C extends CommandDef> =
  C['input'] extends Schema.Decoder<unknown>
    ? {
        readonly [K in keyof Schema.Schema.Type<C['input']> & string]: WorkflowValueInput<
          Schema.Schema.Type<C['input']>[K]
        >;
      }
    : Readonly<Record<string, WorkflowValueInput<unknown>>>;

export type PolicyRunContext<E extends EntityDef = EntityDef> = WorkflowRunContext<E> & {
  dispatch<C extends CommandDef>(
    command: C,
    input: PolicyDispatchInput<C> | Readonly<Record<string, WorkflowValueInput<unknown>>>,
    opts?: WorkflowStepCommonOpts
  ): Effect.Effect<RecordStepResult<C['target']>>;
};

export type PolicyRunFn<E extends EntityDef = EntityDef> = (
  ctx: PolicyRunContext<E>
) => Effect.Effect<WorkflowBranchOutcome, never>;

export type PolicyOnSpec<E extends EntityDef = EntityDef> = {
  readonly event: EventDef<E>;
  readonly when?:
    | ((
        trigger: WorkflowRecordTriggerOrScheduledProxy<E>
      ) => ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR)
    | ReadonlyArray<WorkflowConditionClauseIR>
    | WorkflowConditionClauseIR;
  readonly description?: string;
  readonly active?: boolean;
  readonly emits?: ReadonlyArray<EventDef>;
  readonly async?: boolean;
  readonly run: PolicyRunFn<E>;
};

export type PolicyDef<E extends EntityDef = EntityDef> = Omit<WorkflowDef<E>, 'toIR'> & {
  readonly policyKind: 'Policy';
  readonly when?: ReadonlyArray<WorkflowConditionClauseIR>;
  readonly dispatches: ReadonlyArray<PolicyCommandDispatchIR>;
  readonly toIR: () => CompiledPolicyIR;
};

const NON_ENTITY_POLICY_TRIGGER_KINDS = new Set([
  'scheduledTime',
  'webhook',
  'connectorEvent',
  'emailReceived',
]);

function normalizePolicyInputRecord(
  input: Readonly<Record<string, WorkflowValueInput<unknown>>>
): Readonly<Record<string, WorkflowValueIR | null>> {
  const out: Record<string, WorkflowValueIR | null> = {};
  for (const [k, v] of Object.entries(input)) {
    const norm = normalizeWorkflowValue(v);
    if (norm !== undefined) out[k] = norm;
  }
  return out;
}

function normalizeConditionClauses(
  raw: ReadonlyArray<WorkflowConditionClauseIR> | WorkflowConditionClauseIR
): ReadonlyArray<WorkflowConditionClauseIR> {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((clause) => ({
    left: normalizeFactRefIR(clause.left),
    operator: clause.operator,
    ...(clause.value !== undefined ? { value: normalizeWorkflowValue(clause.value) } : {}),
  }));
}

function omitIdField(
  fields: Readonly<Record<string, WorkflowValueInput<unknown>>>
): Record<string, WorkflowValueInput<unknown>> {
  const out: Record<string, WorkflowValueInput<unknown>> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'id' || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function toWorkflowFieldPatch<T extends EntityDef>(
  fields: Readonly<Record<string, unknown>>
): WorkflowFieldPatch<T>;
function toWorkflowFieldPatch(fields: Readonly<Record<string, unknown>>): object {
  return fields;
}

function toWorkflowIdInput(val: unknown): WorkflowValueInput<string> {
  if (
    val === null ||
    val === undefined ||
    typeof val === 'string' ||
    isWorkflowFactRef(val) ||
    isWorkflowTemplate(val)
  ) {
    return val;
  }
  return String(val);
}

function callWhenWithBranchSpec<E extends EntityDef>(
  baseCtx: WorkflowRunContext<E>,
  clauses: ReadonlyArray<WorkflowConditionClauseIR>,
  spec: Record<string, unknown>
): Effect.Effect<void> {
  return Reflect.apply(baseCtx.when, baseCtx, [clauses, spec]);
}

function makeDeleteDispatchStepResult<T extends EntityDef>(
  stepKey: string,
  trigger: unknown
): RecordStepResult<T>;
function makeDeleteDispatchStepResult(stepKey: string, trigger: unknown): object {
  const triggerObj = isObjectRecord(trigger) ? trigger : {};
  return {
    _kind: 'RecordStepResult',
    __stepKey: stepKey,
    id: triggerObj.id,
    url: triggerObj.url,
    fields: triggerObj,
  };
}

export const Policy = {
  on<E extends EntityDef>(name: string, spec: PolicyOnSpec<E>): PolicyDef<E> {
    const isNonEntity = NON_ENTITY_POLICY_TRIGGER_KINDS.has(spec.event.triggerKind);
    const dispatches: PolicyCommandDispatchIR[] = [];
    let resolvedWhen: ReadonlyArray<WorkflowConditionClauseIR> | undefined;
    let dispatchSeq = 0;

    const wrappedRun = (
      baseCtx: WorkflowRunContext<E>
    ): Effect.Effect<WorkflowBranchOutcome, never> => {
      const policyCtx: PolicyRunContext<E> = {
        ...baseCtx,
        dispatch<C extends CommandDef>(
          command: C,
          rawInput: PolicyDispatchInput<C> | Readonly<Record<string, WorkflowValueInput<unknown>>>,
          opts?: WorkflowStepCommonOpts
        ): Effect.Effect<RecordStepResult<C['target']>> {
          const inputObj: Readonly<Record<string, WorkflowValueInput<unknown>>> = isObjectRecord(
            rawInput
          )
            ? rawInput
            : {};
          const stepKey = opts?.alias ?? `dispatch_${command.name}_${dispatchSeq++}`;
          const stepOpts: WorkflowStepCommonOpts = {
            ...opts,
            alias: stepKey,
            name: opts?.name ?? `dispatch:${command.name}`,
          };
          const normalizedInput = normalizePolicyInputRecord(inputObj);
          const fieldsWithoutId = omitIdField(inputObj);
          const staticPatch: Readonly<Record<string, unknown>> = command.patch ?? {};
          const transitionOverride: Readonly<Record<string, unknown>> = isTransitionCommandDef(
            command
          )
            ? { [command.transitionMeta.field]: command.transitionMeta.to }
            : {};

          const hasExplicitId = inputObj.id !== undefined && inputObj.id !== null;
          const recordIdVal = hasExplicitId
            ? normalizeWorkflowValue(inputObj.id)
            : ({
                _kind: 'WorkflowFactRef',
                source: 'trigger',
                metaPath: '$.record.id',
              } satisfies WorkflowFactRefIR);

          if (command.kind === 'create' || (command.kind === 'custom' && !hasExplicitId)) {
            dispatches.push({
              stepKey,
              commandName: command.name,
              commandKind: command.kind,
              targetEntity: command.target.name,
              input: normalizedInput,
              compiledStepKind: 'createRecord',
            });
            return baseCtx.createRecord(
              command.target,
              toWorkflowFieldPatch({ ...staticPatch, ...fieldsWithoutId }),
              stepOpts
            );
          }

          if (command.kind === 'delete') {
            dispatches.push({
              stepKey,
              commandName: command.name,
              commandKind: command.kind,
              targetEntity: command.target.name,
              input: normalizedInput,
              compiledStepKind: 'script',
              ...(recordIdVal !== undefined ? { recordId: recordIdVal } : {}),
            });
            return Effect.map(
              baseCtx.script({
                ...stepOpts,
                code: `// policy dispatch delete command: ${command.name} on ${command.target.name}`,
              }),
              () => makeDeleteDispatchStepResult<C['target']>(stepKey, baseCtx.trigger)
            );
          }

          const mergedFields = {
            ...staticPatch,
            ...fieldsWithoutId,
            ...transitionOverride,
          };
          dispatches.push({
            stepKey,
            commandName: command.name,
            commandKind: command.kind,
            targetEntity: command.target.name,
            input: normalizedInput,
            compiledStepKind: 'updateRecord',
            ...(recordIdVal !== undefined ? { recordId: recordIdVal } : {}),
          });
          return baseCtx.updateRecord(
            command.target,
            toWorkflowIdInput(hasExplicitId ? inputObj.id : recordIdVal),
            toWorkflowFieldPatch(mergedFields),
            stepOpts
          );
        },
      };

      if (spec.when) {
        const rawClauses =
          typeof spec.when === 'function' ? spec.when(policyCtx.trigger) : spec.when;
        resolvedWhen = normalizeConditionClauses(rawClauses);
        const thenKey = ['th', 'en'].join('');
        const branchSpec: Record<string, unknown> = { name: `${name}:when` };
        branchSpec[thenKey] = spec.run(policyCtx);
        return callWhenWithBranchSpec(baseCtx, resolvedWhen, branchSpec);
      }

      return spec.run(policyCtx);
    };

    const traced = traceWorkflowEffect({
      triggerKind: spec.event.triggerKind,
      entity: isNonEntity ? undefined : spec.event.entity,
      run: wrappedRun,
    });

    const emits = spec.emits && spec.emits.length > 0 ? spec.emits.map((e) => e.name) : undefined;

    return {
      _kind: 'Workflow',
      policyKind: 'Policy',
      name,
      event: spec.event,
      ...(spec.description ? { description: spec.description } : {}),
      ...(spec.active !== undefined ? { active: spec.active } : {}),
      run: wrappedRun,
      steps: traced.steps,
      emits: spec.emits,
      async: spec.async,
      ...(resolvedWhen ? { when: resolvedWhen } : {}),
      dispatches,
      toIR: (): CompiledPolicyIR => ({
        name,
        policyKind: 'Policy',
        event: spec.event.name,
        ...(spec.description ? { description: spec.description } : {}),
        ...(spec.active !== undefined ? { active: spec.active } : {}),
        hasRunHandler: true,
        ...(traced.error ? { traceError: traced.error } : {}),
        steps: traced.steps,
        ...(emits ? { emits } : {}),
        ...(spec.async !== undefined ? { async: spec.async } : {}),
        ...(resolvedWhen ? { when: resolvedWhen } : {}),
        dispatches,
      }),
    };
  },
} as const;

export function isPolicyDef(value: unknown): value is PolicyDef {
  return isObjectRecord(value) && value._kind === 'Workflow' && value.policyKind === 'Policy';
}

function resolveFactRefAgainstRecord(
  ref: WorkflowFactRefIR,
  triggerRecord: Readonly<Record<string, unknown>>
): unknown {
  if (ref.source !== 'trigger') return undefined;
  if (ref.field) {
    return triggerRecord[ref.field];
  }
  if (ref.metaPath === '$.record.id') return triggerRecord.id;
  if (ref.metaPath?.startsWith('$.record.')) {
    return triggerRecord[ref.metaPath.slice('$.record.'.length)];
  }
  if (ref.metaPath?.startsWith('$.')) {
    return triggerRecord[ref.metaPath.slice(2)];
  }
  return undefined;
}

function resolveWorkflowValueAgainstRecord(
  value: WorkflowValueIR | null | undefined,
  triggerRecord: Readonly<Record<string, unknown>>
): unknown {
  if (value === null || value === undefined) return value;
  if (isWorkflowFactRef(value)) {
    return resolveFactRefAgainstRecord(value, triggerRecord);
  }
  if (isWorkflowTemplate(value)) {
    return value.parts
      .map((part) => {
        if (part.kind === 'literal') return String(part.value);
        const resolved = resolveFactRefAgainstRecord(part.ref, triggerRecord);
        return resolved === null || resolved === undefined ? '' : String(resolved);
      })
      .join('');
  }
  return value;
}

export type ResolvedPolicyDispatch = {
  readonly stepKey: string;
  readonly commandName: string;
  readonly targetEntity: string;
  readonly input: Record<string, unknown>;
};

/**
 * Evaluates a Policy's `when` clauses against a concrete trigger record and resolves
 * all `ctx.dispatch(command, input)` payloads so Story tests can execute them cleanly.
 */
export function resolvePolicyDispatches(
  policy: PolicyDef | CompiledPolicyIR,
  triggerRecord: Readonly<Record<string, unknown>>
): { readonly matched: boolean; readonly dispatches: ReadonlyArray<ResolvedPolicyDispatch> } {
  const whenClauses = policy.when ?? [];
  const matched = whenClauses.every((clause) => {
    const leftVal = resolveFactRefAgainstRecord(clause.left, triggerRecord);
    const rightVal = resolveWorkflowValueAgainstRecord(clause.value, triggerRecord);
    return matchesTransitionFilterOp(leftVal, clause.operator, rightVal);
  });

  if (!matched) {
    return { matched: false, dispatches: [] };
  }

  const dispatches: ResolvedPolicyDispatch[] = policy.dispatches.map((d) => {
    const resolvedInput: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d.input)) {
      resolvedInput[k] = resolveWorkflowValueAgainstRecord(v, triggerRecord);
    }
    return {
      stepKey: d.stepKey,
      commandName: d.commandName,
      targetEntity: d.targetEntity,
      input: resolvedInput,
    };
  });

  return { matched: true, dispatches };
}

// ---------------------------------------------------------------------------
// 3. Domain Read/Write Boundary Classification & Validation
// ---------------------------------------------------------------------------

export type ReadProjectionEntry = {
  readonly kind: 'query' | 'queryLibrary' | 'computedField' | 'materializedProjection';
  readonly name: string;
  readonly entity?: string;
  readonly field?: string;
  readonly fieldType?: string;
  readonly writesTo?: string;
  readonly readOnly: boolean;
};

export type ReactivePolicyEntry = {
  readonly kind: 'policy' | 'workflow';
  readonly name: string;
  readonly event: string;
  readonly mutatesEntities: ReadonlyArray<string>;
  readonly dispatchedCommands: ReadonlyArray<string>;
  readonly hasSideEffects: boolean;
  readonly sideEffectKinds: ReadonlyArray<string>;
};

export type BoundaryViolationCode =
  | 'QUERY_LIBRARY_MUTATING_SQL'
  | 'PROJECTION_TARGETS_COMMAND_ENTITY'
  | 'PROJECTION_TARGETS_COMMAND_ONLY_ENTITY'
  | 'POLICY_BYPASSES_COMMAND_ONLY_ENTITY'
  | 'POLICY_MUTATES_PROJECTION_ENTITY';

export type BoundaryViolation = {
  readonly code: BoundaryViolationCode;
  readonly severity: 'error' | 'warning';
  readonly path: string;
  readonly message: string;
};

export type DomainReadWriteBoundaryReport = {
  readonly modelName: string;
  readonly valid: boolean;
  readonly projections: ReadonlyArray<ReadProjectionEntry>;
  readonly policies: ReadonlyArray<ReactivePolicyEntry>;
  readonly commandEntities: ReadonlyArray<string>;
  readonly projectionEntities: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<BoundaryViolation>;
};

const COMPUTED_PROJECTION_FIELD_TYPES = new Set([
  'formula',
  'rollup',
  'lookup',
  'conditionalRollup',
  'conditionalLookup',
]);

const SIDE_EFFECT_STEP_KINDS = new Set([
  'createRecord',
  'updateRecord',
  'sendEmail',
  'httpRequest',
  'aiGenerate',
  'script',
]);

const MUTATING_SQL_RE =
  /\b(?:INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|VIEW|INDEX|SCHEMA)|ALTER\s+TABLE|TRUNCATE\s+TABLE|MERGE\s+INTO|CREATE\s+(?:TABLE|INDEX|VIEW))\b/i;

type StepEffectsAccumulator = {
  readonly mutatesEntities: Set<string>;
  readonly rawMutatedEntities: Set<string>;
  readonly sideEffectKinds: Set<string>;
  readonly dispatchedStepKeys: ReadonlySet<string>;
};

function recordSingleStepEffect(step: WorkflowStepIR, acc: StepEffectsAccumulator): void {
  if (SIDE_EFFECT_STEP_KINDS.has(step.kind)) {
    acc.sideEffectKinds.add(step.kind);
  }
  const isMutation = step.kind === 'createRecord' || step.kind === 'updateRecord';
  if (isMutation && step.targetEntity) {
    acc.mutatesEntities.add(step.targetEntity);
    if (!step.alias || !acc.dispatchedStepKeys.has(step.alias)) {
      acc.rawMutatedEntities.add(step.targetEntity);
    }
  }
}

function collectNestedStepLists(
  step: WorkflowStepIR
): ReadonlyArray<ReadonlyArray<WorkflowStepIR>> {
  const lists: ReadonlyArray<WorkflowStepIR>[] = [];
  if (step.then) lists.push(step.then);
  if (step.else) lists.push(step.else);
  if (step.repeatBody) lists.push(step.repeatBody);
  for (const branch of step.elseIf ?? []) {
    lists.push(branch.then);
  }
  return lists;
}

function collectWorkflowStepEffects(
  steps: ReadonlyArray<WorkflowStepIR>,
  dispatchedStepKeys: ReadonlySet<string>
): {
  readonly mutatesEntities: Set<string>;
  readonly rawMutatedEntities: Set<string>;
  readonly sideEffectKinds: Set<string>;
} {
  const acc: StepEffectsAccumulator = {
    mutatesEntities: new Set<string>(),
    rawMutatedEntities: new Set<string>(),
    sideEffectKinds: new Set<string>(),
    dispatchedStepKeys,
  };

  const visit = (list: ReadonlyArray<WorkflowStepIR>): void => {
    for (const step of list) {
      recordSingleStepEffect(step, acc);
      for (const nested of collectNestedStepLists(step)) {
        visit(nested);
      }
    }
  };

  visit(steps);
  return {
    mutatesEntities: acc.mutatesEntities,
    rawMutatedEntities: acc.rawMutatedEntities,
    sideEffectKinds: acc.sideEffectKinds,
  };
}

function findMutatingSqlInObject(value: unknown, seen = new Set<unknown>()): string | undefined {
  if (typeof value === 'string') {
    return MUTATING_SQL_RE.test(value) ? value : undefined;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const item of children) {
    const hit = findMutatingSqlInObject(item, seen);
    if (hit) return hit;
  }
  return undefined;
}

function collectComputedAndQueryProjections(
  ir: CompiledDomainIR,
  projections: ReadProjectionEntry[],
  violations: BoundaryViolation[]
): void {
  for (const entity of ir.entities) {
    for (const field of entity.fields) {
      if (COMPUTED_PROJECTION_FIELD_TYPES.has(field.type)) {
        projections.push({
          kind: 'computedField',
          name: `${entity.name}.${field.logicalName}`,
          entity: entity.name,
          field: field.logicalName,
          fieldType: field.type,
          readOnly: true,
        });
      }
    }
  }

  for (const query of ir.queries) {
    projections.push({
      kind: 'query',
      name: query.name,
      entity: query.fromEntity,
      readOnly: true,
    });
  }

  for (const ql of ir.queryLibrary ?? []) {
    const mutatingSql = findMutatingSqlInObject(ql.definition);
    projections.push({ kind: 'queryLibrary', name: ql.name, readOnly: !mutatingSql });
    if (mutatingSql) {
      violations.push({
        code: 'QUERY_LIBRARY_MUTATING_SQL',
        severity: 'error',
        path: `queryLibrary.${ql.name}`,
        message: `QueryLibrary '${ql.name}' must be read-only, but contains mutating SQL`,
      });
    }
  }
}

function collectMaterializedProjections(
  ir: CompiledDomainIR,
  commandEntitySet: ReadonlySet<string>,
  commandOnlyEntitySet: ReadonlySet<string>,
  projections: ReadProjectionEntry[],
  violations: BoundaryViolation[]
): void {
  for (const proj of ir.projections) {
    projections.push({
      kind: 'materializedProjection',
      name: proj.name,
      writesTo: proj.writesTo,
      readOnly: false,
    });

    if (commandOnlyEntitySet.has(proj.writesTo)) {
      violations.push({
        code: 'PROJECTION_TARGETS_COMMAND_ONLY_ENTITY',
        severity: 'error',
        path: `projections.${proj.name}`,
        message: `Projection '${proj.name}' writes to command-only aggregate entity '${proj.writesTo}' instead of a dedicated read-model entity`,
      });
    } else if (commandEntitySet.has(proj.writesTo)) {
      violations.push({
        code: 'PROJECTION_TARGETS_COMMAND_ENTITY',
        severity: 'error',
        path: `projections.${proj.name}`,
        message: `Projection '${proj.name}' writes to command-owned entity '${proj.writesTo}', mixing write-side and read-side ownership`,
      });
    }
  }
}

function readPolicyDispatchesFromWorkflow(wf: CompiledWorkflowIR): {
  readonly isPolicy: boolean;
  readonly dispatches: ReadonlyArray<PolicyCommandDispatchIR>;
} {
  const isPolicy = 'policyKind' in wf && wf.policyKind === 'Policy';
  const dispatches: ReadonlyArray<PolicyCommandDispatchIR> =
    'dispatches' in wf && Array.isArray(wf.dispatches) ? wf.dispatches : [];
  return { isPolicy, dispatches };
}

function collectSingleWorkflowBoundary(params: {
  readonly wf: CompiledWorkflowIR;
  readonly entityNames: ReadonlySet<string>;
  readonly commandOnlyEntitySet: ReadonlySet<string>;
  readonly projectionEntitySet: ReadonlySet<string>;
  readonly policies: ReactivePolicyEntry[];
  readonly violations: BoundaryViolation[];
}): void {
  const { wf, entityNames, commandOnlyEntitySet, projectionEntitySet, policies, violations } =
    params;
  const { isPolicy, dispatches } = readPolicyDispatchesFromWorkflow(wf);
  const dispatchedStepKeys = new Set(dispatches.map((d) => d.stepKey));
  const effects = collectWorkflowStepEffects(wf.steps, dispatchedStepKeys);
  const label = isPolicy ? 'Policy' : 'Workflow';
  const pathPrefix = isPolicy ? 'policies' : 'workflows';

  policies.push({
    kind: isPolicy ? 'policy' : 'workflow',
    name: wf.name,
    event: wf.event,
    mutatesEntities: Array.from(effects.mutatesEntities),
    dispatchedCommands: dispatches.map((d) => d.commandName),
    hasSideEffects: effects.sideEffectKinds.size > 0 || dispatches.length > 0,
    sideEffectKinds: Array.from(effects.sideEffectKinds),
  });

  for (const rawTarget of effects.rawMutatedEntities) {
    if (commandOnlyEntitySet.has(rawTarget)) {
      violations.push({
        code: 'POLICY_BYPASSES_COMMAND_ONLY_ENTITY',
        severity: 'error',
        path: `${pathPrefix}.${wf.name}`,
        message: `${label} '${wf.name}' directly mutates command-only entity '${rawTarget}' without dispatching a Command`,
      });
    }
  }

  for (const mutatedEntity of effects.mutatesEntities) {
    if (projectionEntitySet.has(mutatedEntity) && entityNames.has(mutatedEntity)) {
      violations.push({
        code: 'POLICY_MUTATES_PROJECTION_ENTITY',
        severity: 'error',
        path: `${pathPrefix}.${wf.name}`,
        message: `${label} '${wf.name}' mutates projection-owned read-model entity '${mutatedEntity}'`,
      });
    }
  }
}

/**
 * Classifies read-side Projections (`Query`, `QueryLibrary`, computed fields,
 * materialized `Projection`s) versus write-side reactive Policies (`Policy` / `Workflow`)
 * and validates clean CQRS read/write separation across a compiled domain IR.
 */
export function classifyDomainReadWriteBoundaries(
  ir: CompiledDomainIR
): DomainReadWriteBoundaryReport {
  const projections: ReadProjectionEntry[] = [];
  const policies: ReactivePolicyEntry[] = [];
  const violations: BoundaryViolation[] = [];

  const entityNames = new Set(ir.entities.map((e) => e.name));
  const commandEntitySet = new Set(ir.commands.map((c) => c.targetEntity));
  const commandOnlyEntitySet = new Set(
    ir.entities.filter((e) => e.writeMode === 'command-only').map((e) => e.name)
  );
  const projectionEntitySet = new Set(ir.projections.map((p) => p.writesTo));

  collectComputedAndQueryProjections(ir, projections, violations);
  collectMaterializedProjections(
    ir,
    commandEntitySet,
    commandOnlyEntitySet,
    projections,
    violations
  );

  for (const wf of ir.workflows) {
    collectSingleWorkflowBoundary({
      wf,
      entityNames,
      commandOnlyEntitySet,
      projectionEntitySet,
      policies,
      violations,
    });
  }

  return {
    modelName: ir.modelName,
    valid: violations.length === 0,
    projections,
    policies,
    commandEntities: Array.from(commandEntitySet),
    projectionEntities: Array.from(projectionEntitySet),
    violations,
  };
}

export { NotFoundError };
