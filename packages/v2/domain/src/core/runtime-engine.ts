import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Ref from 'effect/Ref';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import {
  collectActorIdentityCandidates,
  evaluateDomainAuthz,
  matchesAuthorityMePredicate,
  matchesFilterOperator,
  resolveActorValueRef,
} from '../shared/authz-eval';
import {
  isPlainRecord,
  toNonNegativeAmount,
  toNonNegativeInt,
  toOptionalRecordId,
} from '../shared/primitives';
import { isAuthorityMeToken } from './authority-dsl';
import {
  evaluateEntityInvariants,
  isEntityInvariantDef,
  isRejectionClass,
} from './branded-invariants';
import {
  buildDefaultMockServicesLayer,
  CurrentActor,
  DomainAiService,
  DomainAuthResolver,
  DomainClockService,
  DomainEmailService,
  DomainEventBus,
  DomainHttpService,
  DomainRepository,
  DomainTelemetryService,
  makeInMemoryEventBusLayer,
  type DefaultDomainServices,
  type DefaultMockServicesOverrides,
  type DomainBusEvent,
  type DomainQueryScope,
  type DomainRepositoryListOptions,
  type DomainRepositoryQueryResult,
  type DomainRepositoryShape,
  type DomainStoredRecord,
} from './domain-services';
import type {
  AnySeedDatasetDef,
  CommandDef,
  CommandReplyValue,
  DomainModelDef,
  DomainSeedInput,
  EntityDef,
  PageDef,
  QueryDef,
  QueryRowType,
  WorkflowDef,
} from './dsl';
import { resolveEntityComputedSpecs } from './dsl';
import {
  ConflictError,
  DomainCommandError,
  DomainQueryError,
  DomainServiceError,
  ForbiddenError,
  GuardRejectedError,
  InvalidTransitionError,
  InvariantViolationError,
  NotFoundError,
  UnauthorizedError,
  UniqueViolationError,
  ValidationError,
  type DomainCoreError,
  type DomainRepoError,
} from './errors';
import {
  isComputedConditionalLookupDef,
  isComputedConditionalRollupDef,
  isLogicalFieldValueRef,
  type ComputedConditionalLookupDef,
  type ComputedConditionalRollupDef,
  type NormalizedLogicalCondition,
  type NormalizedLogicalFilterGroup,
  type NormalizedLogicalFilterItem,
} from './extended-fields-dsl';
import {
  isComputedLookupDef,
  isComputedRollupDef,
  isFormulaExpr,
  type ComputedLookupDef,
  type ComputedRollupDef,
  type FormulaExpr,
} from './formula';
import {
  AttachmentIdSchema,
  CommandIdSchema,
  RecordIdSchema,
  UserIdSchema,
  withActorHelpers,
  type DomainActor,
  type DomainAttachmentInput,
  type DomainAttachmentItem,
  type DomainSession,
  type RecordId,
  type UserId,
} from './primitives';
import {
  executeSagaEffect,
  type SagaDef,
  type SagaExecutionResult,
  type SagaRuntimeContext,
} from './saga';
import { compileEntityFieldsFromSchema } from './schema-ast';
import {
  evaluateTransitionGuard,
  isPolicyDef,
  isTransitionCommandDef,
  type PolicyDef,
} from './transition-policy';
import type {
  AuthorityFilterExprIR,
  CompiledAuthzPolicyIR,
  CompiledFieldIR,
  CompiledQueryIR,
  ErrorClass,
  FilterOp,
  QueryAggregateIR,
  QueryPredicateIR,
  TypedCommandDecideContext,
  WorkflowStepIR,
} from './types';
import {
  resolveWorkflowValue,
  resolveWorkflowFactRef,
  evaluateWorkflowConditions,
  resolveWorkflowBody,
  resolveWorkflowKeyValueMap,
  isAppReactiveTrigger,
  workflowEmailOptions,
  runCompiledWorkflowScript,
  type WorkflowScriptRegistry,
  type WorkflowEvalState as SharedWorkflowEvalState,
} from '../shared/workflow';

// ---------------------------------------------------------------------------
// 1. Engine Public Types
// ---------------------------------------------------------------------------

export type DomainEngineError = DomainCoreError | Error;

export type WorkflowExecutionSummary = {
  readonly workflowName: string;
  readonly eventName: string;
  readonly triggerKind: string;
  readonly actions: ReadonlyArray<WorkflowStepIR['kind']>;
  readonly stepCount: number;
};

export type DomainCommandExecutionOutcome<TReply = CommandReplyValue> = {
  readonly command: string;
  readonly value: TReply;
  readonly result: TReply;
  readonly emittedEvents: ReadonlyArray<DomainBusEvent>;
  readonly workflowsFired: ReadonlyArray<WorkflowExecutionSummary>;
  readonly hiddenFields: ReadonlyArray<string>;
};

type WorkflowReactionOutcome = Pick<
  DomainCommandExecutionOutcome,
  'emittedEvents' | 'workflowsFired'
>;

export type DomainQueryExecutionOutcome<TRow = Readonly<Record<string, unknown>>> = {
  readonly query: string;
  readonly rows: ReadonlyArray<TRow>;
  readonly total: number;
  readonly hiddenFields: ReadonlyArray<string>;
};

export type DomainPageLoadOutcome<
  TQueries extends Readonly<Record<string, QueryDef>> = Readonly<Record<string, QueryDef>>,
> = {
  readonly page: string;
  readonly route: string;
  readonly data: string extends keyof TQueries
    ? Readonly<Record<string, DomainQueryExecutionOutcome>>
    : { readonly [K in keyof TQueries]: DomainQueryExecutionOutcome<QueryRowType<TQueries[K]>> };
  readonly hiddenFields: ReadonlyArray<string>;
};

export type InMemoryDomainLayerOptions = {
  readonly seeds?: DomainSeedInput;
  readonly includeModelSeeds?: boolean;
  readonly actor?: DomainSession | null;
  readonly mocks?: DefaultMockServicesOverrides;
  readonly extraLayers?: ReadonlyArray<Layer.Any>;
  readonly attachmentBaseUrl?: string;
};

export type NormalizeCommandReqs<TReqs> = [object] extends [TReqs] ? never : TReqs;

export type DomainModelEngineWorkflowMode = 'all' | 'domainEventsOnly' | 'none';

export type DomainModelEngineOptions = {
  readonly workflowScripts?: WorkflowScriptRegistry;
  readonly workflowExecutionMode?: DomainModelEngineWorkflowMode;
};

export type DomainModelEngine = {
  readonly model: DomainModelDef;
  /** Run an already matched trigger using the same steps and cascade limit as command reactions. */
  readonly executeTriggeredWorkflow: (
    workflow: WorkflowDef,
    triggerRecord: Readonly<Record<string, unknown>>
  ) => Effect.Effect<
    WorkflowReactionOutcome,
    DomainEngineError,
    DomainRepository | CurrentActor | DomainEventBus
  >;
  readonly executeCommand: <
    TReqs = never,
    TInput = unknown,
    TReply = CommandReplyValue,
    TRejects extends string = string,
  >(
    cmdOrName: CommandDef<TReqs, TInput, TReply, TRejects> | string,
    rawInput: unknown
  ) => Effect.Effect<
    DomainCommandExecutionOutcome<TReply>,
    DomainEngineError,
    NormalizeCommandReqs<TReqs> | DomainRepository | DomainEventBus | CurrentActor
  >;
  readonly executeQuery: <
    TInput = unknown,
    TRow = Readonly<Record<string, unknown>>,
    TName extends string = string,
  >(
    queryOrName: QueryDef<TInput, TRow, TName> | string,
    rawParams?: unknown
  ) => Effect.Effect<
    DomainQueryExecutionOutcome<TRow>,
    DomainEngineError,
    DomainRepository | CurrentActor
  >;
  readonly loadPage: <
    TParams = unknown,
    TQueries extends Readonly<Record<string, QueryDef>> = Readonly<Record<string, QueryDef>>,
  >(
    pageOrName: PageDef<TParams, TQueries> | string,
    rawParams?: unknown
  ) => Effect.Effect<
    DomainPageLoadOutcome<TQueries>,
    DomainEngineError,
    DomainRepository | CurrentActor
  >;
  readonly executeSaga: <TInput = unknown, TOutput = unknown, E = unknown, R = never>(
    sagaOrName: SagaDef<TInput, TOutput, E, R, SagaRuntimeContext> | string,
    rawInput: [TInput] extends [never] ? unknown : TInput
  ) => Effect.Effect<
    SagaExecutionResult<TOutput>,
    DomainEngineError,
    NormalizeCommandReqs<R> | CurrentActor
  >;
};

// ---------------------------------------------------------------------------
// 2. Shared Guards, Branded Primitive Constructors & Narrowing Helpers
// ---------------------------------------------------------------------------

const ANONYMOUS_USER_ID: UserId = Schema.decodeUnknownSync(UserIdSchema)('anonymous');
const ANONYMOUS_SESSION: DomainActor = withActorHelpers({
  userId: ANONYMOUS_USER_ID,
  roles: [],
});

const MAX_POLICY_DISPATCH_DEPTH = 16;

const isObjectRecord = isPlainRecord;

function toRecordId(value: string): RecordId {
  return Schema.decodeUnknownSync(RecordIdSchema)(value);
}

function isDomainEngineError(err: unknown): err is DomainEngineError {
  return err instanceof Error || (isObjectRecord(err) && '_tag' in err);
}

function toDomainEngineError(err: unknown): DomainEngineError {
  if (isDomainEngineError(err)) return err;
  return new DomainCommandError({ message: String(err) });
}

function decodeInputWithSchema(
  schema: Schema.Decoder<unknown>,
  rawInput: unknown,
  label: string
): Effect.Effect<Readonly<Record<string, unknown>>, ValidationError> {
  const decoded = Schema.decodeUnknownResult(schema)(rawInput);
  if (Result.isFailure(decoded)) {
    return Effect.fail(
      new ValidationError({
        message: `Invalid ${label}: ${String(decoded.failure)}`,
      })
    );
  }
  return Effect.succeed(
    isObjectRecord(decoded.success) ? decoded.success : { value: decoded.success }
  );
}

function isSchemaEncoderLike(schema: unknown): schema is Schema.Top {
  return Schema.isSchema(schema);
}

function toStoredRecord(value: Record<string, unknown>, id: RecordId): DomainStoredRecord {
  return { ...value, id };
}

function formatIsoNow(
  clockOpt: Option.Option<{ readonly now: () => Effect.Effect<Date, never> }>
): Effect.Effect<string, never> {
  if (Option.isSome(clockOpt)) {
    return Effect.map(clockOpt.value.now(), (d) => d.toISOString());
  }
  return Effect.sync(() => new Date().toISOString());
}

function emitOptionalTrace(
  telemetryOpt: Option.Option<{
    readonly emit: (event: {
      readonly kind:
        | 'command'
        | 'query'
        | 'workflow'
        | 'email'
        | 'http'
        | 'ai'
        | 'clock'
        | 'external'
        | 'story';
      readonly name: string;
      readonly timestamp?: string;
      readonly ok?: boolean;
      readonly durationMs?: number;
      readonly detail?: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<void, never>;
  }>,
  event: {
    readonly kind: 'command' | 'query' | 'workflow';
    readonly name: string;
    readonly ok: boolean;
    readonly durationMs: number;
    readonly detail?: Readonly<Record<string, unknown>>;
  }
): Effect.Effect<void, never> {
  if (Option.isNone(telemetryOpt)) return Effect.void;
  return telemetryOpt.value.emit(event);
}

// ---------------------------------------------------------------------------
// 3. Filter, Link Traversal, Rollup, Conditional & Formula Computation
// ---------------------------------------------------------------------------

export { matchesFilterOperator };

function matchesPredicate(
  record: Readonly<Record<string, unknown>>,
  pred: QueryPredicateIR
): boolean {
  return matchesFilterOperator(record[pred.field], pred.operator, pred.value);
}

export function matchesPredicateList(
  record: Readonly<Record<string, unknown>>,
  predicates: ReadonlyArray<QueryPredicateIR>,
  conjunction: 'and' | 'or' = 'and'
): boolean {
  if (predicates.length === 0) return true;
  return conjunction === 'or'
    ? predicates.some((p) => matchesPredicate(record, p))
    : predicates.every((p) => matchesPredicate(record, p));
}

function isLogicalFilterGroup(
  entry: NormalizedLogicalFilterItem | NormalizedLogicalFilterGroup
): entry is NormalizedLogicalFilterGroup {
  return 'filterSet' in entry && Array.isArray(entry.filterSet);
}

function matchesLogicalFilterGroup(
  record: Readonly<Record<string, unknown>>,
  group: NormalizedLogicalFilterGroup,
  actor?: DomainSession | null,
  hostRecord?: Readonly<Record<string, unknown>>
): boolean {
  if (group.filterSet.length === 0) return true;
  const evalEntry = (
    entry: NormalizedLogicalFilterItem | NormalizedLogicalFilterGroup
  ): boolean => {
    if (isLogicalFilterGroup(entry)) {
      return matchesLogicalFilterGroup(record, entry, actor, hostRecord);
    }
    const expected =
      entry.isSymbol && entry.value === 'Me'
        ? (actor?.userId ?? '')
        : isLogicalFieldValueRef(entry.value)
          ? hostRecord?.[entry.value.field]
          : entry.value;
    return matchesFilterOperator(record[entry.field], entry.operator, expected);
  };
  return group.conjunction === 'or'
    ? group.filterSet.some(evalEntry)
    : group.filterSet.every(evalEntry);
}

function extractLinkIds(raw: unknown): ReadonlyArray<string> {
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => extractLinkIds(item));
  }
  if (isObjectRecord(raw) && typeof raw.id === 'string') {
    return [raw.id];
  }
  return [];
}

function findRelatedRecords(
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>,
  record: Readonly<Record<string, unknown>>,
  spec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  }
): ReadonlyArray<DomainStoredRecord> {
  if (spec.inverseSourceEntity && spec.inverseLinkField) {
    const srcStore = tables.get(spec.inverseSourceEntity);
    if (!srcStore) return [];
    const recId = String(record.id ?? '');
    const linkField = spec.inverseLinkField;
    return Array.from(srcStore.values()).filter((row) =>
      extractLinkIds(row[linkField]).includes(recId)
    );
  }
  const ids = extractLinkIds(record[spec.relationField]);
  if (ids.length === 0) return [];
  const matched: DomainStoredRecord[] = [];
  for (const store of tables.values()) {
    for (const id of ids) {
      const target = store.get(id);
      if (target) matched.push(target);
    }
  }
  return matched;
}

function compareSortValues(a: unknown, b: unknown, order: 'asc' | 'desc'): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return order === 'asc' ? 1 : -1;
  if (b === undefined || b === null) return order === 'asc' ? -1 : 1;
  const cmp =
    typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return order === 'desc' ? -cmp : cmp;
}

function computeRollupValue(expression: string, values: ReadonlyArray<unknown>): unknown {
  const fnMatch = expression.trim().match(/^(\w+)\s*\(/);
  const fnName = (fnMatch?.[1] ?? '').toLowerCase();
  const nums = values.filter((v): v is number => typeof v === 'number');
  switch (fnName) {
    case 'sum':
      return nums.reduce((a, b) => a + b, 0);
    case 'average':
    case 'avg':
      return nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length;
    case 'min':
      return nums.length === 0 ? null : Math.min(...nums);
    case 'max':
      return nums.length === 0 ? null : Math.max(...nums);
    case 'count':
    case 'counta':
      return values.filter((v) => v !== null && v !== undefined && v !== '').length;
    case 'countall':
      return values.length;
    case 'array_join':
      return values.map((v) => String(v ?? '')).join(', ');
    case 'array_unique':
      return Array.from(new Set(values));
    case 'and':
      return values.every(Boolean);
    case 'or':
      return values.some(Boolean);
    default:
      return values.length;
  }
}

export type EntityComputedPlan = {
  readonly formulas: ReadonlyArray<{ readonly field: string; readonly expr: FormulaExpr }>;
  readonly lookups: ReadonlyArray<{ readonly field: string; readonly spec: ComputedLookupDef }>;
  readonly rollups: ReadonlyArray<{ readonly field: string; readonly spec: ComputedRollupDef }>;
  readonly conditionalLookups: ReadonlyArray<{
    readonly field: string;
    readonly spec: ComputedConditionalLookupDef;
  }>;
  readonly conditionalRollups: ReadonlyArray<{
    readonly field: string;
    readonly spec: ComputedConditionalRollupDef;
  }>;
};

function orderFormulasTopologically(
  rawFormulas: ReadonlyArray<{ readonly field: string; readonly expr: FormulaExpr }>
): ReadonlyArray<{ readonly field: string; readonly expr: FormulaExpr }> {
  const formulaMap = new Map(rawFormulas.map((e) => [e.field, e]));
  const ordered: Array<{ readonly field: string; readonly expr: FormulaExpr }> = [];
  const visited = new Set<string>();
  const visit = (name: string) => {
    if (visited.has(name)) return;
    visited.add(name);
    const item = formulaMap.get(name);
    if (!item) return;
    for (const dep of item.expr.referencedFields) {
      if (formulaMap.has(dep)) visit(dep);
    }
    ordered.push(item);
  };
  for (const item of rawFormulas) visit(item.field);
  return ordered;
}

function buildComputedPlans(model: DomainModelDef): ReadonlyMap<string, EntityComputedPlan> {
  const byEntity = new Map<string, EntityComputedPlan>();
  for (const entity of model.entities) {
    const specs = resolveEntityComputedSpecs(entity);
    const rawFormulas: Array<{ readonly field: string; readonly expr: FormulaExpr }> = [];
    const lookups: Array<{ readonly field: string; readonly spec: ComputedLookupDef }> = [];
    const rollups: Array<{ readonly field: string; readonly spec: ComputedRollupDef }> = [];
    const conditionalLookups: Array<{
      readonly field: string;
      readonly spec: ComputedConditionalLookupDef;
    }> = [];
    const conditionalRollups: Array<{
      readonly field: string;
      readonly spec: ComputedConditionalRollupDef;
    }> = [];

    for (const [field, spec] of Object.entries(specs)) {
      if (isFormulaExpr(spec) && spec.evaluate) {
        rawFormulas.push({ field, expr: spec });
      } else if (isComputedLookupDef(spec)) {
        lookups.push({ field, spec });
      } else if (isComputedRollupDef(spec)) {
        rollups.push({ field, spec });
      } else if (isComputedConditionalLookupDef(spec)) {
        conditionalLookups.push({ field, spec });
      } else if (isComputedConditionalRollupDef(spec)) {
        conditionalRollups.push({ field, spec });
      }
    }

    byEntity.set(entity.name, {
      formulas: orderFormulasTopologically(rawFormulas),
      lookups,
      rollups,
      conditionalLookups,
      conditionalRollups,
    });
  }
  return byEntity;
}

function selectConditionMatchingRows(
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>,
  targetEntity: string,
  condition: NormalizedLogicalCondition,
  hostRecord?: Readonly<Record<string, unknown>>
): ReadonlyArray<DomainStoredRecord> {
  const store = tables.get(targetEntity);
  if (!store) return [];
  let matched = Array.from(store.values()).filter((row) =>
    matchesLogicalFilterGroup(row, condition.filter, undefined, hostRecord)
  );
  if (condition.sort) {
    const sortSpec = condition.sort;
    matched = [...matched].sort((a, b) =>
      compareSortValues(a[sortSpec.field], b[sortSpec.field], sortSpec.order)
    );
  }
  if (condition.limit !== undefined) {
    matched = matched.slice(0, condition.limit);
  }
  return matched;
}

function applyFormulasToRecord(
  record: DomainStoredRecord,
  formulas: ReadonlyArray<{ readonly field: string; readonly expr: FormulaExpr }>
): DomainStoredRecord {
  if (formulas.length === 0) return record;
  const next: Record<string, unknown> = { ...record };
  for (const item of formulas) {
    const val = item.expr.evaluate?.(next);
    if (val !== undefined) next[item.field] = val;
  }
  return toStoredRecord(next, record.id);
}

function applyRelationComputedToRecord(
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>,
  record: DomainStoredRecord,
  plan: EntityComputedPlan
): DomainStoredRecord {
  const next: Record<string, unknown> = { ...record };
  for (const item of plan.lookups) {
    const related = findRelatedRecords(tables, next, item.spec);
    const vals = related.map((r) => r[item.spec.targetField]);
    next[item.field] = vals.length <= 1 ? (vals[0] ?? null) : vals;
  }
  for (const item of plan.rollups) {
    const related = findRelatedRecords(tables, next, item.spec);
    const filtered = item.spec.filter
      ? related.filter((row) => matchesLogicalFilterGroup(row, item.spec.filter!, undefined, next))
      : related;
    const vals = filtered.map((r) => r[item.spec.targetField]);
    next[item.field] = computeRollupValue(item.spec.expression, vals);
  }
  for (const item of plan.conditionalLookups) {
    const rows = selectConditionMatchingRows(
      tables,
      item.spec.targetEntity,
      item.spec.condition,
      next
    );
    const rawVals = rows.map((r) => r[item.spec.targetField]);
    const vals = item.spec.isUnique ? Array.from(new Set(rawVals)) : rawVals;
    next[item.field] = vals.length <= 1 ? (vals[0] ?? null) : vals;
  }
  for (const item of plan.conditionalRollups) {
    const rows = selectConditionMatchingRows(
      tables,
      item.spec.targetEntity,
      item.spec.condition,
      next
    );
    const vals = rows.map((r) => r[item.spec.targetField]);
    next[item.field] = computeRollupValue(item.spec.expression, vals);
  }
  return applyFormulasToRecord(toStoredRecord(next, record.id), plan.formulas);
}

function recomputeAllTables(
  tables: Map<string, Map<string, DomainStoredRecord>>,
  plans: ReadonlyMap<string, EntityComputedPlan>
): void {
  for (const [entityName, store] of tables.entries()) {
    const plan = plans.get(entityName);
    if (!plan || plan.formulas.length === 0) continue;
    for (const [id, rec] of store.entries()) {
      store.set(id, applyFormulasToRecord(rec, plan.formulas));
    }
  }
  for (const [entityName, store] of tables.entries()) {
    const plan = plans.get(entityName);
    if (
      !plan ||
      (plan.lookups.length === 0 &&
        plan.rollups.length === 0 &&
        plan.conditionalLookups.length === 0 &&
        plan.conditionalRollups.length === 0)
    ) {
      continue;
    }
    for (const [id, rec] of store.entries()) {
      store.set(id, applyRelationComputedToRecord(tables, rec, plan));
    }
  }
}

// ---------------------------------------------------------------------------
// 4. AuthN / AuthZ / AuthorityMatrix Enforcement
// ---------------------------------------------------------------------------

type ResolvedRecordScope = {
  readonly entity?: string;
  readonly conjunction: 'and' | 'or';
  readonly predicates: ReadonlyArray<QueryPredicateIR>;
  readonly unsatisfied: boolean;
  readonly message?: string;
};

type AuthzEvaluationOutcome = {
  readonly deniedError?: UnauthorizedError | ForbiddenError;
  readonly scopes: ReadonlyArray<ResolvedRecordScope>;
  readonly hiddenFields: ReadonlySet<string>;
};

function collectTargetPolicies(target: {
  readonly auth?: CommandDef['auth'] | PageDef['auth'] | QueryDef['auth'];
  readonly middleware?: CommandDef['middleware'] | PageDef['middleware'] | QueryDef['middleware'];
}): ReadonlyArray<CompiledAuthzPolicyIR> {
  const out: CompiledAuthzPolicyIR[] = [];
  if (target.auth) {
    if (target.auth._kind === 'AuthGuard') {
      const ir = target.auth.toIR();
      if (ir.policies) out.push(...ir.policies);
    } else if (target.auth.policy) {
      out.push(target.auth.policy);
    }
  }
  for (const mw of target.middleware ?? []) {
    if (mw.policy) out.push(mw.policy);
  }
  return out;
}

function formatMissingRoleMessage(
  required: ReadonlyArray<string>,
  actual: ReadonlyArray<string>
): string {
  return `Requires one of roles [${required.join(', ')}], got [${actual.join(', ')}]`;
}

function isAuthorityFilterGroup(expr: AuthorityFilterExprIR): expr is {
  readonly _kind: 'AuthorityFilterGroup';
  readonly conjunction: 'and' | 'or';
  readonly items: ReadonlyArray<AuthorityFilterExprIR>;
} {
  return isObjectRecord(expr) && 'items' in expr && Array.isArray(expr.items);
}

function checkStaticAuthAndRoles(
  target: {
    readonly auth?: CommandDef['auth'] | PageDef['auth'] | QueryDef['auth'];
    readonly middleware?: CommandDef['middleware'] | PageDef['middleware'] | QueryDef['middleware'];
  },
  session: DomainSession | null
): UnauthorizedError | ForbiddenError | undefined {
  const authMode = target.auth
    ? target.auth._kind === 'AuthGuard'
      ? target.auth.mode
      : 'required'
    : undefined;
  const hasMiddlewareAuth = (target.middleware ?? []).some(
    (mw) => (mw.roles && mw.roles.length > 0) || Boolean(mw.policy)
  );
  const requiresAuth = (authMode !== undefined && authMode !== 'public') || hasMiddlewareAuth;

  if (requiresAuth && !session) {
    return new UnauthorizedError({ message: 'Authentication required', stage: 'auth' });
  }

  const roles: ReadonlyArray<string> = session?.roles ?? [];
  if (target.auth?._kind === 'AuthGuard' && target.auth.mode === 'role') {
    const required = target.auth.roles ?? [];
    if (required.length > 0 && !required.some((r) => roles.includes(r))) {
      return new ForbiddenError({
        message: formatMissingRoleMessage(required, roles),
        stage: 'auth',
      });
    }
  }
  for (const mw of target.middleware ?? []) {
    const mwRoles = mw.roles ?? [];
    if (mwRoles.length > 0 && !mwRoles.some((r) => roles.includes(r))) {
      return new ForbiddenError({
        message: formatMissingRoleMessage(mwRoles, roles),
        stage: 'middleware',
      });
    }
  }
  return undefined;
}

function toFilterOp(op: string): FilterOp {
  switch (op) {
    case 'is':
    case 'isNot':
    case 'contains':
    case 'doesNotContain':
    case 'isGreater':
    case 'isGreaterEqual':
    case 'isLess':
    case 'isLessEqual':
    case 'isAnyOf':
    case 'isNoneOf':
    case 'isEmpty':
    case 'isNotEmpty':
      return op;
    default:
      return 'is';
  }
}

function evaluateTargetAuthz(
  target: {
    readonly auth?: CommandDef['auth'] | PageDef['auth'] | QueryDef['auth'];
    readonly middleware?: CommandDef['middleware'] | PageDef['middleware'] | QueryDef['middleware'];
  },
  session: DomainSession | null
): AuthzEvaluationOutcome {
  const staticErr = checkStaticAuthAndRoles(target, session);
  if (staticErr) {
    return { deniedError: staticErr, scopes: [], hiddenFields: new Set<string>() };
  }
  const actor = session ?? ANONYMOUS_SESSION;
  const evaluated = evaluateDomainAuthz(actor, {
    mode: 'public',
    roles: [],
    policies: collectTargetPolicies(target),
  });
  const scopes: ResolvedRecordScope[] = evaluated.recordScopes.map((entry) => ({
    entity: entry.entity,
    conjunction: entry.conjunction,
    predicates: entry.predicates.map((p) => ({
      entity: p.entity ?? entry.entity ?? '',
      field: p.field,
      ...(p.relation ? { relation: p.relation } : {}),
      operator: toFilterOp(p.operator),
      value: p.value,
    })),
    unsatisfied: !entry.satisfied,
    message: entry.message,
  }));
  if (!evaluated.allowed) {
    return {
      deniedError: new ForbiddenError({
        message: evaluated.reason ?? 'Forbidden',
        stage: 'policy',
      }),
      scopes,
      hiddenFields: evaluated.hiddenFields,
    };
  }
  return { scopes, hiddenFields: evaluated.hiddenFields };
}

function matchesAuthorityFilterExpr(
  record: Readonly<Record<string, unknown>>,
  expr: AuthorityFilterExprIR,
  actor: DomainSession
): boolean {
  if (isAuthorityFilterGroup(expr)) {
    return expr.conjunction === 'or'
      ? expr.items.some((item) => matchesAuthorityFilterExpr(record, item, actor))
      : expr.items.every((item) => matchesAuthorityFilterExpr(record, item, actor));
  }
  if (isAuthorityMeToken(expr.value)) {
    return matchesAuthorityMePredicate(record[expr.field], expr.operator, actor);
  }
  const value = resolveActorValueRef(actor, expr.value);
  return matchesFilterOperator(record[expr.field], expr.operator, value);
}

function collectGrantHiddenFields(
  fields: Readonly<Record<string, unknown>> | undefined,
  hiddenFields: Set<string>
): void {
  for (const [fieldName, restriction] of Object.entries(fields ?? {})) {
    const isHidden =
      restriction === 'hidden' ||
      (Array.isArray(restriction) && restriction.includes('record|read'));
    if (isHidden) hiddenFields.add(fieldName);
  }
}

function buildAuthorityGrantPredicates(
  grant: {
    readonly where?: ReadonlyArray<AuthorityFilterExprIR>;
    readonly rowFilter?: AuthorityFilterExprIR;
    readonly conjunction?: 'and' | 'or';
  },
  actor: DomainSession,
  entityName: string
): ReadonlyArray<QueryPredicateIR> {
  const filters: AuthorityFilterExprIR[] = [
    ...(grant.where ?? []),
    ...(grant.rowFilter ? [grant.rowFilter] : []),
  ];
  const resolved: QueryPredicateIR[] = [];
  const candidates = collectActorIdentityCandidates(actor);
  for (const expr of filters) {
    if (!isAuthorityFilterGroup(expr)) {
      if (isAuthorityMeToken(expr.value)) {
        const prefersEmail = /email/i.test(expr.field) && Boolean(actor.email);
        const prefersUserId = /id$/i.test(expr.field) || expr.field === 'createdBy';
        if (expr.operator === 'is' && candidates.length > 1 && !prefersEmail && !prefersUserId) {
          resolved.push({
            entity: entityName,
            field: expr.field,
            operator: 'isAnyOf',
            value: candidates,
          });
        } else if (
          expr.operator === 'isNot' &&
          candidates.length > 1 &&
          !prefersEmail &&
          !prefersUserId
        ) {
          resolved.push({
            entity: entityName,
            field: expr.field,
            operator: 'isNoneOf',
            value: candidates,
          });
        } else {
          resolved.push({
            entity: entityName,
            field: expr.field,
            operator: expr.operator,
            value: prefersEmail && actor.email ? actor.email : actor.userId,
          });
        }
        continue;
      }
      const val = resolveActorValueRef(actor, expr.value);
      resolved.push({
        entity: entityName,
        field: expr.field,
        operator: expr.operator,
        value: val,
      });
    }
  }
  return resolved;
}

function resolveAuthorityMatrixForEntity(
  model: DomainModelDef,
  entityName: string,
  session: DomainSession | null,
  hiddenFields: Set<string>
): {
  readonly scopePredicates: ReadonlyArray<QueryPredicateIR>;
  readonly scopeConjunction: 'and' | 'or';
  readonly rowCheckers: ReadonlyArray<(record: Readonly<Record<string, unknown>>) => boolean>;
} {
  const authority = model.authority;
  if (!authority?.enabled) {
    return { scopePredicates: [], scopeConjunction: 'and', rowCheckers: [] };
  }
  const actor = session ?? ANONYMOUS_SESSION;
  if (authority.admins?.includes(actor.userId) || actor.roles.some((r) => r === 'admin')) {
    return { scopePredicates: [], scopeConjunction: 'and', rowCheckers: [] };
  }

  const matchedRoles = authority.roles.filter(
    (role) =>
      role.enabled !== false &&
      (actor.roles.some((r) => r === role.name) ||
        Boolean(role.users?.includes(actor.userId)) ||
        (actor.roles.length === 0 && authority.defaultRole === role.name))
  );
  const scopePredicates: QueryPredicateIR[] = [];
  const rowCheckers: Array<(record: Readonly<Record<string, unknown>>) => boolean> = [];
  let scopeConjunction: 'and' | 'or' = 'and';

  for (const role of matchedRoles) {
    const entityGrants = role.grants.filter((g) => g.entity === entityName && g.enabled !== false);
    for (const grant of entityGrants) {
      collectGrantHiddenFields(grant.fields, hiddenFields);
      const filters: AuthorityFilterExprIR[] = [
        ...(grant.where ?? []),
        ...(grant.rowFilter ? [grant.rowFilter] : []),
      ];
      if (filters.length > 0) {
        scopeConjunction = grant.conjunction ?? 'and';
        scopePredicates.push(...buildAuthorityGrantPredicates(grant, actor, entityName));
        const conj = grant.conjunction ?? 'and';
        rowCheckers.push((rec) =>
          conj === 'or'
            ? filters.some((f) => matchesAuthorityFilterExpr(rec, f, actor))
            : filters.every((f) => matchesAuthorityFilterExpr(rec, f, actor))
        );
      }
    }
  }
  return { scopePredicates, scopeConjunction, rowCheckers };
}

function matchesScope(
  record: Readonly<Record<string, unknown>>,
  scope: ResolvedRecordScope
): boolean {
  if (scope.unsatisfied) return false;
  return matchesPredicateList(record, scope.predicates, scope.conjunction);
}

// ---------------------------------------------------------------------------
// 5. Entity Invariant Enforcement & Typed Rejection Construction
// ---------------------------------------------------------------------------

function tryConstructErrorClass(
  ctor: ErrorClass,
  props: Readonly<Record<string, unknown>>
): DomainEngineError | undefined {
  try {
    const instance = Reflect.construct(ctor, [props]);
    return isDomainEngineError(instance) ? instance : undefined;
  } catch {
    return undefined;
  }
}

function makeRejectionInstance(
  rejectionCtor: ErrorClass,
  message: string,
  candidate: Readonly<Record<string, unknown>>
): DomainEngineError | undefined {
  const meta = isRejectionClass(rejectionCtor) ? rejectionCtor.rejectionMeta : undefined;
  if (meta) {
    const metaProps: Record<string, unknown> = { message };
    for (const f of meta.fields ?? []) {
      if (f.name === 'message') {
        metaProps.message = message;
      } else if (f.name in candidate && candidate[f.name] !== undefined) {
        metaProps[f.name] = candidate[f.name];
      } else if (f.name.endsWith('Id') && candidate.id !== undefined) {
        metaProps[f.name] = candidate.id;
      }
    }
    const withMsg = tryConstructErrorClass(rejectionCtor, metaProps);
    if (withMsg) return withMsg;
    const withoutMsg = omitIdFromRecord(metaProps);
    if (metaProps.id !== undefined) withoutMsg.id = metaProps.id;
    delete withoutMsg.message;
    const noMsg = tryConstructErrorClass(rejectionCtor, withoutMsg);
    if (noMsg) return noMsg;
  }
  const withCandidateMsg = tryConstructErrorClass(rejectionCtor, { ...candidate, message });
  if (withCandidateMsg) return withCandidateMsg;
  const withCandidateOnly = tryConstructErrorClass(rejectionCtor, candidate);
  if (withCandidateOnly) return withCandidateOnly;
  if (candidate.id !== undefined) {
    const withIdOnly = tryConstructErrorClass(rejectionCtor, { id: candidate.id });
    if (withIdOnly) return withIdOnly;
  }
  return tryConstructErrorClass(rejectionCtor, { message });
}

function checkEntityInvariantsOrFail(
  entity: EntityDef,
  candidate: Readonly<Record<string, unknown>>,
  formulas: ReadonlyArray<{ readonly field: string; readonly expr: FormulaExpr }>
): Effect.Effect<void, DomainEngineError> {
  const invariants = entity.options.invariants ?? [];
  if (invariants.length === 0) return Effect.void;

  const candidateId = toOptionalRecordId(candidate.id);
  const prepared: Record<string, unknown> = { ...candidate };
  if (formulas.length > 0) {
    for (const item of formulas) {
      const val = item.expr.evaluate?.(prepared);
      if (val !== undefined) prepared[item.field] = val;
    }
  }

  const evalResult = evaluateEntityInvariants(invariants, prepared);
  if (evalResult.ok) return Effect.void;

  const matchedDef = invariants.find(
    (inv) => isEntityInvariantDef(inv) && inv.name === evalResult.name
  );
  if (
    matchedDef &&
    isEntityInvariantDef(matchedDef) &&
    matchedDef.rejection &&
    typeof matchedDef.rejection === 'function'
  ) {
    const customErr = makeRejectionInstance(matchedDef.rejection, evalResult.message, prepared);
    if (customErr) return Effect.fail(customErr);
  }

  return Effect.fail(
    new InvariantViolationError({
      message: evalResult.message,
      invariant: evalResult.name,
      entity: entity.name,
      ...(candidateId ? { recordId: candidateId } : {}),
      fields: [...evalResult.fields],
    })
  );
}

// ---------------------------------------------------------------------------
// 6. In-Memory DomainRepository Layer (Ref-backed + Computed + Query Pushdown)
// ---------------------------------------------------------------------------

function resolveSeedRefValue(val: unknown, aliasMap: ReadonlyMap<string, string>): unknown {
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map((item) => resolveSeedRefValue(item, aliasMap));
  if (isObjectRecord(val) && '$ref' in val) {
    const refName = String(val.$ref);
    return aliasMap.get(refName) ?? refName;
  }
  return val;
}

function normalizeSeedEntries(seeds: DomainSeedInput): ReadonlyArray<{
  readonly entityName: string;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}> {
  if (Array.isArray(seeds)) {
    const datasetList: ReadonlyArray<AnySeedDatasetDef> = seeds;
    return datasetList.map((ds) => ({
      entityName: ds.entity.name,
      rows: ds.rows.filter(isObjectRecord),
    }));
  }
  return Object.entries(seeds).map(([entityName, rows]) => ({ entityName, rows }));
}

function buildCleanSeedRow(
  id: RecordId,
  raw: Readonly<Record<string, unknown>>,
  aliasMap: ReadonlyMap<string, string>
): DomainStoredRecord {
  const clean: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(raw)) {
    if (k !== '$id') clean[k] = resolveSeedRefValue(v, aliasMap);
  }
  return toStoredRecord(clean, id);
}

function getOrCreateTableStore(
  tables: Map<string, Map<string, DomainStoredRecord>>,
  entityName: string
): Map<string, DomainStoredRecord> {
  let store = tables.get(entityName);
  if (!store) {
    store = new Map();
    tables.set(entityName, store);
  }
  return store;
}

function resolveQueryPredicateValue(
  pred: QueryPredicateIR,
  params: Readonly<Record<string, unknown>>
): { readonly skip: boolean; readonly predicate: QueryPredicateIR } {
  if (!pred.paramName) return { skip: false, predicate: pred };
  const val = params[pred.paramName];
  if (val === undefined) {
    return { skip: Boolean(pred.optional), predicate: { ...pred, value: undefined } };
  }
  return { skip: false, predicate: { ...pred, value: val } };
}

function matchesQueryPredicate(
  record: Readonly<Record<string, unknown>>,
  pred: QueryPredicateIR,
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>
): boolean {
  if (pred.relation) {
    const related = findRelatedRecords(tables, record, { relationField: pred.relation });
    return related.some((relRec) => matchesPredicate(relRec, pred));
  }
  return matchesPredicate(record, pred);
}

function computeAggregateMetric(
  metric: QueryAggregateIR,
  rows: ReadonlyArray<DomainStoredRecord>,
  params: Readonly<Record<string, unknown>>,
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>
): number | null {
  let targetRows = rows;
  if (metric.filter && metric.filter.length > 0) {
    const metricFilters = metric.filter;
    targetRows = rows.filter((row) =>
      metricFilters.every((rawPred) => {
        const resolved = resolveQueryPredicateValue(rawPred, params);
        return resolved.skip || matchesQueryPredicate(row, resolved.predicate, tables);
      })
    );
  }
  if (metric.func === 'count') {
    if (!metric.field) return targetRows.length;
    const countField = metric.field;
    return targetRows.filter((r) => r[countField] !== null && r[countField] !== undefined).length;
  }
  const metricField = metric.field;
  const nums = targetRows
    .map((r) => (metricField ? r[metricField] : undefined))
    .filter((v): v is number => typeof v === 'number');
  if (nums.length === 0) return metric.func === 'sum' ? 0 : null;
  switch (metric.func) {
    case 'sum':
      return nums.reduce((a, b) => a + b, 0);
    case 'average':
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    case 'min':
      return Math.min(...nums);
    case 'max':
      return Math.max(...nums);
  }
}

function executeAggregateQueryRows(params: {
  readonly queryIr: CompiledQueryIR;
  readonly rows: ReadonlyArray<DomainStoredRecord>;
  readonly hiddenFields: ReadonlySet<string>;
  readonly queryParams: Readonly<Record<string, unknown>>;
  readonly tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>;
}): ReadonlyArray<Readonly<Record<string, unknown>>> {
  const { queryIr, rows, hiddenFields, queryParams, tables } = params;
  const groups = new Map<
    string,
    { readonly keyFields: Record<string, unknown>; readonly rows: DomainStoredRecord[] }
  >();
  for (const row of rows) {
    const keyFields: Record<string, unknown> = {};
    const keyParts: string[] = [];
    for (const grp of queryIr.groupBy) {
      const val = row[grp.field];
      keyParts.push(`${grp.alias}=${String(val)}`);
      if (!hiddenFields.has(grp.field) && !hiddenFields.has(grp.alias)) {
        keyFields[grp.alias] = val;
      }
    }
    const key = keyParts.join('|');
    const existing = groups.get(key) ?? { keyFields, rows: [] };
    existing.rows.push(row);
    groups.set(key, existing);
  }
  if (queryIr.groupBy.length === 0 && groups.size === 0) {
    groups.set('', { keyFields: {}, rows: [] });
  }
  const aggRows = Array.from(groups.values()).map((grp) => {
    const out: Record<string, unknown> = { ...grp.keyFields };
    for (const agg of queryIr.aggregates) {
      if (agg.field && hiddenFields.has(agg.field)) continue;
      out[agg.alias] = computeAggregateMetric(agg, grp.rows, queryParams, tables);
    }
    return out;
  });
  return queryIr.limit !== undefined ? aggRows.slice(0, queryIr.limit) : aggRows;
}

function projectSingleQueryRow(params: {
  readonly row: DomainStoredRecord;
  readonly queryIr: CompiledQueryIR;
  readonly hiddenFields: ReadonlySet<string>;
  readonly tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>;
}): Readonly<Record<string, unknown>> {
  const { row, queryIr, hiddenFields, tables } = params;
  const out: Record<string, unknown> = {};
  if (!hiddenFields.has('id')) {
    out.id = row.id;
  }
  if (queryIr.select.length === 0 && !queryIr.emptySelect) {
    for (const [k, v] of Object.entries(row)) {
      if (!hiddenFields.has(k)) out[k] = v;
    }
    return out;
  }
  for (const sel of queryIr.select) {
    if (hiddenFields.has(sel.field) || hiddenFields.has(sel.alias)) continue;
    if (!sel.relation) {
      out[sel.alias] = row[sel.field];
    } else {
      const related = findRelatedRecords(tables, row, { relationField: sel.relation });
      out[sel.alias] =
        related.length <= 1 ? related[0]?.[sel.field] : related.map((r) => r[sel.field]);
    }
  }
  return out;
}

function checkUniqueConstraints(
  entityFields: ReadonlyArray<CompiledFieldIR>,
  store: ReadonlyMap<string, DomainStoredRecord>,
  candidate: Readonly<Record<string, unknown>>,
  entityName: string,
  excludeId?: string
): UniqueViolationError | undefined {
  for (const f of entityFields) {
    if (!f.unique) continue;
    const val = candidate[f.logicalName];
    if (val === undefined || val === null) continue;
    for (const [existingId, existingRec] of store.entries()) {
      if (excludeId && existingId === excludeId) continue;
      if (existingRec[f.logicalName] === val) {
        return new UniqueViolationError({
          message: `Duplicate value for unique field '${entityName}.${f.logicalName}'`,
          entity: entityName,
          field: f.logicalName,
        });
      }
    }
  }
  return undefined;
}

function cloneTableMap(
  tables: ReadonlyMap<string, Map<string, DomainStoredRecord>>
): Map<string, Map<string, DomainStoredRecord>> {
  const next = new Map<string, Map<string, DomainStoredRecord>>();
  for (const [entityName, store] of tables.entries()) {
    const inner = new Map<string, DomainStoredRecord>();
    for (const [id, rec] of store.entries()) {
      inner.set(id, toStoredRecord({ ...rec }, rec.id));
    }
    next.set(entityName, inner);
  }
  return next;
}

type InMemoryRepoState = {
  readonly tables: Map<string, Map<string, DomainStoredRecord>>;
  readonly nextSeq: number;
};

function buildBrandEntityMap(model: DomainModelDef): ReadonlyMap<string, string> {
  const brandEntityMap = new Map<string, string>();
  for (const entity of model.entities) {
    brandEntityMap.set(`${entity.name}Id`, entity.name);
    brandEntityMap.set(entity.name, entity.name);
  }
  return brandEntityMap;
}

function makeInMemoryDomainRepositoryLayer(
  model: DomainModelDef,
  options: InMemoryDomainLayerOptions
): Layer.Layer<DomainRepository> {
  const plans = buildComputedPlans(model);
  const brandEntityMap = buildBrandEntityMap(model);
  const entityFieldMap = new Map<string, ReadonlyArray<CompiledFieldIR>>();
  for (const entity of model.entities) {
    const compiled = compileEntityFieldsFromSchema(entity.fields, brandEntityMap, entity.name);
    entityFieldMap.set(entity.name, compiled.fields);
  }

  return Layer.effect(
    DomainRepository,
    Effect.gen(function* () {
      const initTables = new Map<string, Map<string, DomainStoredRecord>>();
      for (const entity of model.entities) {
        initTables.set(entity.name, new Map());
      }

      let seq = 1;
      const allocIdSync = (): RecordId => toRecordId(`rec_${seq++}`);

      const seedChunks: DomainSeedInput[] = [];
      if (options.includeModelSeeds !== false && model.seeds) {
        seedChunks.push(model.seeds);
      }
      if (options.seeds) {
        seedChunks.push(options.seeds);
      }
      for (const chunk of seedChunks) {
        const aliasMap = new Map<string, string>();
        const staged: Array<{
          readonly entityName: string;
          readonly id: RecordId;
          readonly raw: Readonly<Record<string, unknown>>;
        }> = [];
        for (const entry of normalizeSeedEntries(chunk)) {
          for (const raw of entry.rows) {
            const alias = typeof raw.$id === 'string' ? raw.$id : undefined;
            const rawId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : alias;
            const id = rawId ? toRecordId(rawId) : allocIdSync();
            if (alias) aliasMap.set(alias, id);
            staged.push({ entityName: entry.entityName, id, raw });
          }
        }
        for (const item of staged) {
          getOrCreateTableStore(initTables, item.entityName).set(
            item.id,
            buildCleanSeedRow(item.id, item.raw, aliasMap)
          );
        }
      }
      recomputeAllTables(initTables, plans);

      const stateRef = yield* Ref.make<InMemoryRepoState>({
        tables: initTables,
        nextSeq: seq,
      });
      const attachmentSeqRef = yield* Ref.make(1);
      const attachmentBaseUrl = options.attachmentBaseUrl ?? 'https://attachments.local.teable';

      const repo: DomainRepositoryShape = {
        load(entityName, id) {
          return Effect.map(Ref.get(stateRef), (state) => {
            const store = state.tables.get(entityName);
            const found = store?.get(String(id));
            return found ? toStoredRecord({ ...found }, found.id) : undefined;
          });
        },

        list(entityName, opts?: DomainRepositoryListOptions) {
          return Effect.map(Ref.get(stateRef), (state) => {
            const store = state.tables.get(entityName);
            let rows: DomainStoredRecord[] = store
              ? Array.from(store.values()).map((r) => toStoredRecord({ ...r }, r.id))
              : [];
            if (opts?.where && opts.where.length > 0) {
              const preds = opts.where;
              rows = rows.filter((r) => matchesPredicateList(r, preds, opts.conjunction));
            }
            if (opts?.sort && opts.sort.length > 0) {
              const sortList = opts.sort;
              rows = [...rows].sort((a, b) => {
                for (const s of sortList) {
                  const cmp = compareSortValues(a[s.field], b[s.field], s.order);
                  if (cmp !== 0) return cmp;
                }
                return 0;
              });
            }
            const offset = opts?.offset ?? 0;
            const end = opts?.limit !== undefined ? offset + opts.limit : undefined;
            return rows.slice(offset, end);
          });
        },

        query(
          queryIr,
          rawParams = {},
          scope?: DomainQueryScope
        ): Effect.Effect<DomainRepositoryQueryResult, DomainRepoError> {
          return Effect.map(Ref.get(stateRef), (state) => {
            const hiddenFields = new Set<string>(scope?.hiddenFields ?? []);
            const sourceStore = state.tables.get(queryIr.fromEntity);
            const rawRows = sourceStore ? Array.from(sourceStore.values()) : [];

            const filtered = rawRows.filter((row) => {
              if (scope?.where && scope.where.length > 0) {
                if (!matchesPredicateList(row, scope.where, scope.conjunction)) return false;
              }
              return queryIr.where.every((rawPred) => {
                const resolved = resolveQueryPredicateValue(rawPred, rawParams);
                return (
                  resolved.skip || matchesQueryPredicate(row, resolved.predicate, state.tables)
                );
              });
            });

            if (queryIr.kind === 'aggregate') {
              const aggRows = executeAggregateQueryRows({
                queryIr,
                rows: filtered,
                hiddenFields,
                queryParams: rawParams,
                tables: state.tables,
              });
              return { rows: aggRows, total: aggRows.length };
            }

            let ordered = filtered;
            if (queryIr.sort.length > 0) {
              ordered = [...filtered].sort((a, b) => {
                for (const s of queryIr.sort) {
                  const cmp = compareSortValues(a[s.field], b[s.field], s.order);
                  if (cmp !== 0) return cmp;
                }
                return 0;
              });
            }
            const total = ordered.length;
            const sliced = queryIr.limit !== undefined ? ordered.slice(0, queryIr.limit) : ordered;
            const projected = sliced.map((row) =>
              projectSingleQueryRow({ row, queryIr, hiddenFields, tables: state.tables })
            );
            return { rows: projected, total };
          });
        },

        insert(entityName, data) {
          return Ref.modify(
            stateRef,
            (
              state
            ): readonly [Result.Result<DomainStoredRecord, DomainRepoError>, InMemoryRepoState] => {
              const rawId =
                typeof data.id === 'string' && data.id.length > 0
                  ? data.id
                  : `rec_${state.nextSeq}`;
              const nextSeq =
                typeof data.id === 'string' && data.id.length > 0
                  ? state.nextSeq
                  : state.nextSeq + 1;
              const idDecoded = Schema.decodeUnknownResult(RecordIdSchema)(rawId);
              if (Result.isFailure(idDecoded)) {
                return [
                  Result.fail(new ValidationError({ message: `Invalid record id '${rawId}'` })),
                  state,
                ];
              }
              const id = idDecoded.success;
              const nextTables = cloneTableMap(state.tables);
              const store = getOrCreateTableStore(nextTables, entityName);
              if (store.has(id)) {
                return [
                  Result.fail(
                    new ConflictError({
                      message: `Record '${id}' already exists on '${entityName}'`,
                      entity: entityName,
                      recordId: id,
                    })
                  ),
                  state,
                ];
              }

              const candidate = toStoredRecord({ ...data, id }, id);
              const uniqueErr = checkUniqueConstraints(
                entityFieldMap.get(entityName) ?? [],
                store,
                candidate,
                entityName
              );
              if (uniqueErr) {
                return [Result.fail(uniqueErr), state];
              }

              store.set(id, candidate);
              recomputeAllTables(nextTables, plans);
              const saved = store.get(id) ?? candidate;
              return [
                Result.succeed(toStoredRecord({ ...saved }, saved.id)),
                { tables: nextTables, nextSeq },
              ];
            }
          ).pipe(
            Effect.flatMap((res) =>
              Result.isSuccess(res) ? Effect.succeed(res.success) : Effect.fail(res.failure)
            )
          );
        },

        patch(entityName, id, patchData) {
          return Ref.modify(
            stateRef,
            (
              state
            ): readonly [Result.Result<DomainStoredRecord, DomainRepoError>, InMemoryRepoState] => {
              const nextTables = cloneTableMap(state.tables);
              const store = nextTables.get(entityName);
              const key = String(id);
              const existing = store?.get(key);
              if (!store || !existing) {
                return [
                  Result.fail(
                    new NotFoundError({
                      message: `${entityName} '${key}' not found`,
                      entity: entityName,
                      ...(toOptionalRecordId(key) ? { recordId: toOptionalRecordId(key) } : {}),
                    })
                  ),
                  state,
                ];
              }
              const updated = toStoredRecord(
                { ...existing, ...patchData, id: existing.id },
                existing.id
              );
              const uniqueErr = checkUniqueConstraints(
                entityFieldMap.get(entityName) ?? [],
                store,
                updated,
                entityName,
                key
              );
              if (uniqueErr) {
                return [Result.fail(uniqueErr), state];
              }
              store.set(key, updated);
              recomputeAllTables(nextTables, plans);
              const saved = store.get(key) ?? updated;
              return [
                Result.succeed(toStoredRecord({ ...saved }, saved.id)),
                { tables: nextTables, nextSeq: state.nextSeq },
              ];
            }
          ).pipe(
            Effect.flatMap((res) =>
              Result.isSuccess(res) ? Effect.succeed(res.success) : Effect.fail(res.failure)
            )
          );
        },

        remove(entityName, id) {
          return Ref.modify(
            stateRef,
            (state): readonly [Result.Result<void, DomainRepoError>, InMemoryRepoState] => {
              const nextTables = cloneTableMap(state.tables);
              const store = nextTables.get(entityName);
              const key = String(id);
              if (!store || !store.has(key)) {
                return [
                  Result.fail(
                    new NotFoundError({
                      message: `${entityName} '${key}' not found`,
                      entity: entityName,
                      ...(toOptionalRecordId(key) ? { recordId: toOptionalRecordId(key) } : {}),
                    })
                  ),
                  state,
                ];
              }
              store.delete(key);
              recomputeAllTables(nextTables, plans);
              return [Result.succeed(undefined), { tables: nextTables, nextSeq: state.nextSeq }];
            }
          ).pipe(
            Effect.flatMap((res) =>
              Result.isSuccess(res) ? Effect.succeed(res.success) : Effect.fail(res.failure)
            )
          );
        },

        uploadAttachment(
          input: DomainAttachmentInput
        ): Effect.Effect<DomainAttachmentItem, DomainRepoError> {
          return Effect.gen(function* () {
            const n = yield* Ref.getAndUpdate(attachmentSeqRef, (cur) => cur + 1);
            const id = input.id ?? Schema.decodeUnknownSync(AttachmentIdSchema)(`att_${n}`);
            const path = input.path ?? `/attachments/${id}/${input.name}`;
            return {
              id,
              name: input.name,
              path,
              token: input.token,
              size: input.size ?? toNonNegativeInt(0),
              mimetype:
                input.mimetype ??
                Schema.decodeUnknownSync(Schema.NonEmptyString)('application/octet-stream'),
              presignedUrl: `${attachmentBaseUrl}${path}`,
            };
          });
        },
      };

      return repo;
    })
  );
}

// ---------------------------------------------------------------------------
// 7. Workflow & Policy Evaluation Engine (Effect-native)
// ---------------------------------------------------------------------------

type WorkflowMutation = {
  readonly entityName: string;
  readonly kind: 'create' | 'update' | 'delete';
  readonly before?: DomainStoredRecord;
  readonly after?: DomainStoredRecord;
};

export type WorkflowStepExecutionOptions = {
  readonly workflowScripts?: WorkflowScriptRegistry;
  readonly dispatchStep?: (
    step: WorkflowStepIR,
    state: WorkflowEvalState
  ) => Effect.Effect<void, DomainEngineError, DomainRepository> | undefined;
  readonly entityByName?: ReadonlyMap<string, EntityDef>;
  readonly plans?: ReadonlyMap<string, EntityComputedPlan>;
  readonly ignoreMissingServices?: boolean;
};

export {
  applyWorkflowPipe,
  resolveWorkflowFactRef,
  resolveWorkflowValue,
  evaluateWorkflowConditions,
} from '../shared/workflow';
export type WorkflowEvalState = Omit<SharedWorkflowEvalState, 'actor'> & {
  readonly actor: DomainSession;
};

function doesWorkflowMatchMutation(wf: WorkflowDef, mut: WorkflowMutation): boolean {
  const ev = wf.event;
  if (ev.entity.name !== mut.entityName) return false;
  if (ev.triggerKind === 'recordCreated') {
    return (
      mut.kind === 'create' &&
      mut.after !== undefined &&
      (!ev.when || matchesPredicateList(mut.after, ev.when, ev.conjunction))
    );
  }
  if (ev.triggerKind === 'recordUpdated') {
    if (mut.kind !== 'update' || !mut.after) return false;
    const afterRec = mut.after;
    if (ev.watchFields && ev.watchFields.length > 0 && mut.before) {
      const beforeRec = mut.before;
      const changed = ev.watchFields.some((f) => beforeRec[f] !== afterRec[f]);
      if (!changed) return false;
    }
    return !ev.when || matchesPredicateList(afterRec, ev.when, ev.conjunction);
  }
  if (ev.triggerKind === 'recordMatches') {
    if ((mut.kind !== 'create' && mut.kind !== 'update') || !mut.after) return false;
    if (!matchesPredicateList(mut.after, ev.when ?? [], ev.conjunction)) return false;
    if (mut.kind === 'create' || !mut.before) return true;
    return !matchesPredicateList(mut.before, ev.when ?? [], ev.conjunction);
  }
  return false;
}

export function executeWorkflowStepEffect(
  step: WorkflowStepIR,
  state: WorkflowEvalState,
  options: WorkflowStepExecutionOptions = {}
): Effect.Effect<void, DomainEngineError, DomainRepository> {
  state.actions.push(step.kind);
  const stepKey = step.alias ?? `step_${state.actions.length}`;
  const { entityByName, plans, ignoreMissingServices } = options;

  const dispatched = options.dispatchStep?.(step, state);
  if (dispatched) return dispatched;
  switch (step.kind) {
    case 'sendEmail':
      return Effect.gen(function* () {
        const emailSvcOpt = yield* Effect.serviceOption(DomainEmailService);
        if (Option.isNone(emailSvcOpt)) {
          if (ignoreMissingServices) return;
          return yield* Effect.fail(
            new DomainServiceError('DomainEmailService', 'DomainEmailService is not provided')
          );
        }
        const res = yield* emailSvcOpt.value.send(workflowEmailOptions(step, state));
        state.stepOutputs.set(stepKey, { messageId: res.messageId, accepted: res.accepted });
      });

    case 'httpRequest':
      return Effect.gen(function* () {
        const httpSvcOpt = yield* Effect.serviceOption(DomainHttpService);
        if (Option.isNone(httpSvcOpt)) {
          if (ignoreMissingServices) return;
          return yield* Effect.fail(
            new DomainServiceError('DomainHttpService', 'DomainHttpService is not provided')
          );
        }
        const url = String(resolveWorkflowValue(step.url, state) ?? '');
        const method = step.method ?? 'GET';
        const headers = resolveWorkflowKeyValueMap(step.headers, state);
        const body = resolveWorkflowBody(step.body, state);
        const res = yield* httpSvcOpt.value.request({
          method,
          url,
          ...(headers ? { headers } : {}),
          ...(body !== undefined ? { body } : {}),
        });
        state.stepOutputs.set(stepKey, { status: res.status, data: res.data, body: res.body });
      });

    case 'aiGenerate':
      return Effect.gen(function* () {
        const aiSvcOpt = yield* Effect.serviceOption(DomainAiService);
        if (Option.isNone(aiSvcOpt)) {
          if (ignoreMissingServices) return;
          return yield* Effect.fail(
            new DomainServiceError('DomainAiService', 'DomainAiService is not provided')
          );
        }
        const prompt = String(resolveWorkflowValue(step.prompt, state) ?? '');
        const res = yield* aiSvcOpt.value.generate({
          prompt,
          ...(step.model ? { model: step.model } : {}),
          ...(step.temperature !== undefined ? { temperature: step.temperature } : {}),
          ...(step.outputType ? { outputType: step.outputType } : {}),
        });
        state.stepOutputs.set(stepKey, { text: res.text, data: res.data });
      });

    case 'getRecords':
      return Effect.gen(function* () {
        const repo = yield* DomainRepository;
        if (!step.targetEntity) {
          state.stepOutputs.set(stepKey, { records: [], count: 0 });
          return;
        }
        const resolvedWhere: QueryPredicateIR[] = (step.where ?? []).map((p) => ({
          ...p,
          value: resolveWorkflowValue(p.value, state),
        }));
        const skipRaw = resolveWorkflowValue(step.skip, state);
        const takeRaw = resolveWorkflowValue(step.take, state);
        const offset = typeof skipRaw === 'number' ? skipRaw : Number(skipRaw ?? 0) || 0;
        const limit = takeRaw !== undefined ? Number(takeRaw) : undefined;
        const rows = yield* repo.list(step.targetEntity, {
          where: resolvedWhere,
          conjunction: step.conjunction,
          offset,
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        });
        state.stepOutputs.set(stepKey, { records: rows, count: rows.length });
      });

    case 'createRecord':
      return Effect.gen(function* () {
        if (!step.targetEntity) return;
        const repo = yield* DomainRepository;
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(step.fields ?? {})) {
          next[k] = resolveWorkflowValue(v, state);
        }
        const targetEntity = entityByName?.get(step.targetEntity);
        if (targetEntity) {
          const plan = plans?.get(targetEntity.name);
          yield* checkEntityInvariantsOrFail(targetEntity, next, plan?.formulas ?? []);
        }
        const saved = yield* repo.insert(step.targetEntity, next);
        state.stepOutputs.set(stepKey, { id: saved.id, fields: saved });
      });

    case 'updateRecord':
      return Effect.gen(function* () {
        if (!step.targetEntity) return;
        const repo = yield* DomainRepository;
        const rawId = resolveWorkflowValue(step.recordId, state) ?? state.triggerRecord.id ?? '';
        const id = String(rawId);
        const existing = yield* repo.load(step.targetEntity, id);
        if (!existing) return;
        const patchObj: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(step.fields ?? {})) {
          patchObj[k] = resolveWorkflowValue(v, state);
        }
        const targetEntity = entityByName?.get(step.targetEntity);
        if (targetEntity) {
          const plan = plans?.get(targetEntity.name);
          yield* checkEntityInvariantsOrFail(
            targetEntity,
            { ...existing, ...patchObj, id: existing.id },
            plan?.formulas ?? []
          );
        }
        const saved = yield* repo.patch(step.targetEntity, id, patchObj);
        state.stepOutputs.set(stepKey, { id: saved.id, fields: saved });
      });

    case 'condition': {
      if (evaluateWorkflowConditions(step.when ?? [], step.match, state)) {
        return executeWorkflowStepsEffect(step.then ?? [], state, options);
      }
      for (const branch of step.elseIf ?? []) {
        if (evaluateWorkflowConditions(branch.when, branch.match, state)) {
          return executeWorkflowStepsEffect(branch.then, state, options);
        }
      }
      if (step.else && step.else.length > 0) {
        return executeWorkflowStepsEffect(step.else, state, options);
      }
      return Effect.void;
    }

    case 'repeat': {
      const rawItems = step.items ? resolveWorkflowFactRef(step.items, state) : [];
      const items = Array.isArray(rawItems) ? rawItems : [];
      return Effect.forEach(
        items,
        (item, idx) =>
          executeWorkflowStepsEffect(
            step.repeatBody ?? [],
            {
              ...state,
              repeatItem: isObjectRecord(item) ? item : { value: item },
              repeatIndex: idx,
            },
            options
          ),
        { discard: true }
      );
    }

    case 'script':
      return Effect.tryPromise({
        try: () => runCompiledWorkflowScript(options.workflowScripts, step, state.triggerRecord),
        catch: toDomainEngineError,
      }).pipe(
        Effect.map((result) => {
          state.stepOutputs.set(stepKey, result);
        })
      );
  }
}

export function executeWorkflowStepsEffect(
  steps: ReadonlyArray<WorkflowStepIR>,
  state: WorkflowEvalState,
  options: WorkflowStepExecutionOptions = {}
): Effect.Effect<void, DomainEngineError, DomainRepository> {
  return Effect.forEach(steps, (step) => executeWorkflowStepEffect(step, state, options), {
    discard: true,
  });
}

// ---------------------------------------------------------------------------
// 8. Unified Domain Model Engine
// ---------------------------------------------------------------------------

function resolveCommandDef(
  model: DomainModelDef,
  cmdOrName: CommandDef | string
): CommandDef | undefined {
  if (typeof cmdOrName !== 'string') return cmdOrName;
  return model.commands.find((c) => c.name === cmdOrName);
}

function resolveQueryDef(
  model: DomainModelDef,
  queryOrName: QueryDef | string
): QueryDef | undefined {
  if (typeof queryOrName !== 'string') return queryOrName;
  return model.queries.find((q) => q.name === queryOrName);
}

function resolvePageDef(model: DomainModelDef, pageOrName: PageDef | string): PageDef | undefined {
  if (typeof pageOrName !== 'string') return pageOrName;
  return model.pages.find((p) => p.name === pageOrName);
}

function resolveSagaDef(model: DomainModelDef, sagaOrName: SagaDef | string): SagaDef | undefined {
  if (typeof sagaOrName !== 'string') return sagaOrName;
  return model.sagas?.find((s) => s.name === sagaOrName);
}

function isSagaDefValue(value: unknown): value is SagaDef {
  return isObjectRecord(value) && value._kind === 'Saga' && typeof value.name === 'string';
}

function toSagaDefLookup<TInput, TOutput, E, R>(
  model: DomainModelDef,
  sagaOrName: SagaDef<TInput, TOutput, E, R, SagaRuntimeContext> | string
): SagaDef<TInput, TOutput, E, R, SagaRuntimeContext> | undefined;
function toSagaDefLookup(model: DomainModelDef, sagaOrName: object | string): object | undefined {
  if (typeof sagaOrName === 'string') {
    return resolveSagaDef(model, sagaOrName);
  }
  return isSagaDefValue(sagaOrName) ? resolveSagaDef(model, sagaOrName) : undefined;
}

function enforceCommandScopesOnRecord(
  scopes: ReadonlyArray<ResolvedRecordScope>,
  authorityCheckers: ReadonlyArray<(rec: Readonly<Record<string, unknown>>) => boolean>,
  entityName: string,
  record: Readonly<Record<string, unknown>>
): ForbiddenError | undefined {
  for (const scope of scopes) {
    if (scope.entity && scope.entity !== entityName) continue;
    if (!matchesScope(record, scope)) {
      return new ForbiddenError({
        message: scope.message ?? `Access denied on ${entityName}`,
        stage: 'scope',
      });
    }
  }
  for (const check of authorityCheckers) {
    if (!check(record)) {
      return new ForbiddenError({
        message: `Authority matrix denied access on ${entityName}`,
        stage: 'authority',
      });
    }
  }
  return undefined;
}

function omitIdFromRecord(rec: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k !== 'id' && v !== undefined) out[k] = v;
  }
  return out;
}

function mergePlainRecords(
  base: Readonly<Record<string, unknown>> | undefined,
  patch: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  return Object.assign({}, base, patch);
}

function normalizeEmittedEventPayload(payload: unknown): Readonly<Record<string, unknown>> {
  return isObjectRecord(payload) ? payload : { value: payload };
}

function isQueryDefValue(value: unknown): value is QueryDef {
  return isObjectRecord(value) && value._kind === 'Query' && typeof value.name === 'string';
}

function resolveTypedQueryDef<TInput, TRow, TName extends string>(
  model: DomainModelDef,
  queryOrName: QueryDef<TInput, TRow, TName> | string
): QueryDef | undefined;
function resolveTypedQueryDef(
  model: DomainModelDef,
  queryOrName: object | string
): QueryDef | undefined {
  if (typeof queryOrName === 'string') {
    return resolveQueryDef(model, queryOrName);
  }
  return isQueryDefValue(queryOrName) ? resolveQueryDef(model, queryOrName) : undefined;
}

function isCommandDefValue(value: unknown): value is CommandDef {
  return isObjectRecord(value) && value._kind === 'Command' && typeof value.name === 'string';
}

function resolveTypedCommandDef<TReqs, TInput, TReply, TRejects extends string>(
  model: DomainModelDef,
  cmdOrName: CommandDef<TReqs, TInput, TReply, TRejects> | string
): CommandDef | undefined;
function resolveTypedCommandDef(
  model: DomainModelDef,
  cmdOrName: object | string
): CommandDef | undefined {
  if (typeof cmdOrName === 'string') {
    return resolveCommandDef(model, cmdOrName);
  }
  return isCommandDefValue(cmdOrName) ? resolveCommandDef(model, cmdOrName) : undefined;
}

function invokeDecideFn<TReqs, TReply = CommandReplyValue>(
  cmd: CommandDef,
  ctx: TypedCommandDecideContext,
  input: unknown
): Effect.Effect<TReply, DomainEngineError, NormalizeCommandReqs<TReqs>>;
function invokeDecideFn(
  cmd: CommandDef,
  ctx: TypedCommandDecideContext,
  input: unknown
): Effect.Effect<CommandReplyValue, DomainEngineError, never> {
  if (!cmd.decide) {
    return Effect.fail(
      new DomainCommandError({
        message: `Command '${cmd.name}' has no decide handler`,
        command: cmd.name,
      })
    );
  }
  return Reflect.apply(cmd.decide, cmd, [ctx, input]);
}

function toTypedCommandReply<TReply>(val: CommandReplyValue): TReply;
function toTypedCommandReply(val: CommandReplyValue): CommandReplyValue {
  return val;
}

function toTypedQueryRows<TRow>(
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>
): ReadonlyArray<TRow>;
function toTypedQueryRows(
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>
): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return rows;
}

function toTypedPageOutcome<TQueries extends Readonly<Record<string, QueryDef>>>(
  outcome: DomainPageLoadOutcome
): DomainPageLoadOutcome<TQueries>;
function toTypedPageOutcome(outcome: DomainPageLoadOutcome): DomainPageLoadOutcome {
  return outcome;
}

type PendingProjectionIncrement = {
  readonly key: Readonly<Record<string, unknown>>;
  readonly increments: Readonly<Record<string, number>>;
};

function applyProjectionsForEvents(
  events: ReadonlyArray<DomainBusEvent>,
  projections: DomainModelDef['projections'],
  repo: DomainRepositoryShape
): Effect.Effect<void, DomainEngineError> {
  if (projections.length === 0 || events.length === 0) return Effect.void;
  return Effect.gen(function* () {
    for (const busEv of events) {
      for (const proj of projections) {
        if (proj.onEvent.name !== busEv.name) continue;
        const pending: PendingProjectionIncrement[] = [];
        const store = {
          upsertIncrement(key: Record<string, unknown>, increments: Record<string, number>) {
            pending.push({ key: { ...key }, increments: { ...increments } });
          },
        };
        proj.apply(store, { ...busEv.payload });
        for (const item of pending) {
          const wherePreds: QueryPredicateIR[] = Object.entries(item.key).map(([field, value]) => ({
            entity: proj.writesTo.name,
            field,
            operator: 'is',
            value,
          }));
          const existingList = yield* repo.list(proj.writesTo.name, { where: wherePreds });
          const existing = existingList.find((row) => matchesPredicateList(row, wherePreds));
          if (existing) {
            const patchObj: Record<string, number> = {};
            for (const [k, delta] of Object.entries(item.increments)) {
              const cur = existing[k];
              patchObj[k] = (typeof cur === 'number' ? cur : 0) + delta;
            }
            yield* repo.patch(proj.writesTo.name, existing.id, patchObj);
          } else {
            const insertObj: Record<string, unknown> = { ...item.key, ...item.increments };
            yield* repo.insert(proj.writesTo.name, insertObj);
          }
        }
      }
    }
  });
}

function wrapDecideLoadFn(
  fn: (
    entityOrName: EntityDef | string,
    id: string
  ) => Effect.Effect<DomainStoredRecord | undefined, DomainRepoError>
): TypedCommandDecideContext['load'];
function wrapDecideLoadFn(fn: object): object {
  return fn;
}

function wrapDecideLoadRecordFn(
  fn: (
    entity: EntityDef,
    id: RecordId
  ) => Effect.Effect<DomainStoredRecord | undefined, DomainRepoError>
): TypedCommandDecideContext['loadRecord'];
function wrapDecideLoadRecordFn(fn: object): object {
  return fn;
}

function wrapDecideInsertFn(
  fn: (
    entityOrName: EntityDef | string,
    record: Record<string, unknown>
  ) => Effect.Effect<DomainStoredRecord, DomainRepoError>
): TypedCommandDecideContext['insert'];
function wrapDecideInsertFn(fn: object): object {
  return fn;
}

function wrapDecidePatchFn(
  fn: (
    entityOrName: EntityDef | string,
    id: string,
    patch: Record<string, unknown>
  ) => Effect.Effect<DomainStoredRecord, DomainRepoError>
): TypedCommandDecideContext['patch'];
function wrapDecidePatchFn(fn: object): object {
  return fn;
}

function wrapDecidePatchRecordFn(
  fn: (
    entity: EntityDef,
    id: RecordId,
    patch: Record<string, unknown>
  ) => Effect.Effect<DomainStoredRecord, DomainRepoError>
): TypedCommandDecideContext['patchRecord'];
function wrapDecidePatchRecordFn(fn: object): object {
  return fn;
}

function wrapDecideRemoveFn(
  fn: (entityOrName: EntityDef | string, id: string) => Effect.Effect<void, DomainRepoError>
): TypedCommandDecideContext['remove'];
function wrapDecideRemoveFn(fn: object): object {
  return fn;
}

function wrapDecideEmitFn(
  fn: (
    eventOrName:
      | string
      | { readonly name: string; readonly channel?: string; readonly entity?: EntityDef },
    payload: unknown
  ) => Effect.Effect<void, never>
): TypedCommandDecideContext['emit'];
function wrapDecideEmitFn(fn: object): object {
  return fn;
}

function collectDeduplicatedPolicies(model: DomainModelDef): ReadonlyArray<PolicyDef> {
  const seen = new Set<object>();
  const out: PolicyDef[] = [];
  for (const p of model.policies ?? []) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  for (const w of model.workflows) {
    if (isPolicyDef(w) && !seen.has(w)) {
      seen.add(w);
      out.push(w);
    }
  }
  return out;
}

function isNonPolicyActiveWorkflow(wf: WorkflowDef): boolean {
  return !isPolicyDef(wf) && wf.active !== false;
}

export function createDomainModelEngine(
  model: DomainModelDef,
  options: DomainModelEngineOptions = {}
): DomainModelEngine {
  const workflowMode = options.workflowExecutionMode ?? 'all';
  const plans = buildComputedPlans(model);
  const entityByName = new Map(model.entities.map((e) => [e.name, e] as const));
  const policies = collectDeduplicatedPolicies(model).filter(
    (policy) =>
      workflowMode === 'all' ||
      (workflowMode === 'domainEventsOnly' &&
        isAppReactiveTrigger(policy.event.triggerKind, true, policy.dispatches))
  );
  const workflows = model.workflows.filter((wf) => {
    if (!isNonPolicyActiveWorkflow(wf)) return false;
    if (workflowMode === 'none') return false;
    if (workflowMode === 'domainEventsOnly') return wf.event.triggerKind === 'domainEvent';
    return true;
  });

  const reactions = [...policies, ...workflows];

  function executeReaction(
    wf: WorkflowDef,
    triggerRecord: Readonly<Record<string, unknown>>,
    depth: number
  ): Effect.Effect<
    WorkflowReactionOutcome,
    DomainEngineError,
    DomainRepository | CurrentActor | DomainEventBus
  > {
    return Effect.gen(function* () {
      const session = yield* CurrentActor;
      const bus = yield* DomainEventBus;
      const actions: WorkflowStepIR['kind'][] = [];
      const state: WorkflowEvalState = {
        triggerRecord,
        actor: withActorHelpers(session ?? ANONYMOUS_SESSION),
        actions,
        stepOutputs: new Map(),
      };
      const emittedEvents: DomainBusEvent[] = [];
      const workflowsFired: WorkflowExecutionSummary[] = [];
      const policy = isPolicyDef(wf) ? wf : undefined;
      if (
        wf.active === false ||
        (policy &&
          (depth >= MAX_POLICY_DISPATCH_DEPTH ||
            !evaluateWorkflowConditions(policy.when ?? [], 'all', state)))
      )
        return { emittedEvents, workflowsFired };
      const dispatches = new Map(policy?.dispatches.map((d) => [d.stepKey, d]));
      yield* executeWorkflowStepsEffect(wf.steps, state, {
        entityByName,
        plans,
        workflowScripts: options.workflowScripts,
        dispatchStep: (step, current) => {
          const dispatch = step.alias && dispatches.get(step.alias);
          if (!dispatch) return undefined;
          const input = Object.fromEntries(
            Object.entries(dispatch.input).map(([name, value]) => [
              name,
              resolveWorkflowValue(value, current),
            ])
          );
          return runCommandAtDepth(dispatch.commandName, input, depth + 1).pipe(
            Effect.provideService(CurrentActor, session),
            Effect.provideService(DomainEventBus, bus),
            Effect.map((outcome) => {
              emittedEvents.push(...outcome.emittedEvents);
              workflowsFired.push(...outcome.workflowsFired);
              const fields = isObjectRecord(outcome.value) ? outcome.value : input;
              current.stepOutputs.set(dispatch.stepKey, { id: fields.id, fields });
            })
          );
        },
      });
      workflowsFired.push({
        workflowName: wf.name,
        eventName: wf.event.name,
        triggerKind: wf.event.triggerKind,
        actions,
        stepCount: actions.length,
      });
      return { emittedEvents, workflowsFired };
    });
  }

  const runCommandAtDepth = <
    TReqs = never,
    TInput = unknown,
    TReply = CommandReplyValue,
    TRejects extends string = string,
  >(
    cmdOrName: CommandDef<TReqs, TInput, TReply, TRejects> | string,
    rawInput: unknown,
    depth: number
  ): Effect.Effect<
    DomainCommandExecutionOutcome<TReply>,
    DomainEngineError,
    NormalizeCommandReqs<TReqs> | DomainRepository | DomainEventBus | CurrentActor
  > =>
    Effect.gen(function* () {
      const cmd = resolveTypedCommandDef<TReqs, TInput, TReply, TRejects>(model, cmdOrName);
      if (!cmd) {
        const missingName = typeof cmdOrName === 'string' ? cmdOrName : '<unknown>';
        return yield* Effect.fail(
          new NotFoundError({ message: `Command '${missingName}' not found` })
        );
      }
      const startedAt = Date.now();
      const repo = yield* DomainRepository;
      const bus = yield* DomainEventBus;
      const session = yield* CurrentActor;
      const clockOpt = yield* Effect.serviceOption(DomainClockService);
      const telemetryOpt = yield* Effect.serviceOption(DomainTelemetryService);

      const authz = evaluateTargetAuthz(cmd, session);
      if (authz.deniedError) {
        return yield* Effect.fail(authz.deniedError);
      }

      const decodedInput: Readonly<Record<string, unknown>> = cmd.input
        ? yield* decodeInputWithSchema(cmd.input, rawInput, `command '${cmd.name}' input`)
        : isObjectRecord(rawInput)
          ? rawInput
          : {};

      const hiddenFields = new Set<string>(authz.hiddenFields);
      const authorityMeta = resolveAuthorityMatrixForEntity(
        model,
        cmd.target.name,
        session,
        hiddenFields
      );

      const mutations: WorkflowMutation[] = [];
      const bufferedEvents: Array<{
        readonly name: string;
        readonly channel?: string;
        readonly entity?: string;
        readonly recordId?: RecordId;
        readonly payload: Readonly<Record<string, unknown>>;
      }> = [];

      const recordIdStr =
        typeof decodedInput.id === 'string' && decodedInput.id.length > 0
          ? decodedInput.id
          : undefined;

      const existingTarget =
        recordIdStr !== undefined ? yield* repo.load(cmd.target.name, recordIdStr) : undefined;

      if (
        (cmd.kind === 'update' || cmd.kind === 'delete' || isTransitionCommandDef(cmd)) &&
        !cmd.decide &&
        existingTarget === undefined
      ) {
        return yield* Effect.fail(
          new NotFoundError({
            message: `${cmd.target.name} '${recordIdStr ?? ''}' not found`,
            entity: cmd.target.name,
            ...(toOptionalRecordId(recordIdStr)
              ? { recordId: toOptionalRecordId(recordIdStr) }
              : {}),
          })
        );
      }

      if (existingTarget) {
        const scopeErr = enforceCommandScopesOnRecord(
          authz.scopes,
          authorityMeta.rowCheckers,
          cmd.target.name,
          existingTarget
        );
        if (scopeErr) return yield* Effect.fail(scopeErr);
      }

      if (isTransitionCommandDef(cmd) && existingTarget) {
        const transCheck = evaluateTransitionGuard(cmd.transitionMeta, existingTarget);
        if (!transCheck.ok) {
          return yield* Effect.fail(
            new InvalidTransitionError({
              message: transCheck.message,
              command: cmd.name,
              entity: cmd.target.name,
              ...(toOptionalRecordId(existingTarget.id) ? { recordId: existingTarget.id } : {}),
              field: cmd.transitionMeta.field,
              ...(typeof transCheck.current === 'string' ? { from: transCheck.current } : {}),
              allowedFrom: [...cmd.transitionMeta.from],
              to: cmd.transitionMeta.to,
            })
          );
        }
      }

      if (cmd.guard && cmd.guard.length > 0 && existingTarget) {
        if (!matchesPredicateList(existingTarget, cmd.guard)) {
          const guardMsg = `Guard rejected command '${cmd.name}' on ${cmd.target.name}`;
          const candidateReject = (cmd.rejects ?? []).find(
            (r) =>
              r.name !== 'InvalidTransitionError' &&
              r.name !== 'InvalidTransition' &&
              r.name !== 'NotFoundError' &&
              r.name !== 'NotFound'
          );
          if (candidateReject) {
            const customErr = makeRejectionInstance(candidateReject, guardMsg, existingTarget);
            if (customErr) return yield* Effect.fail(customErr);
          }
          return yield* Effect.fail(
            new GuardRejectedError({
              message: guardMsg,
              command: cmd.name,
              entity: cmd.target.name,
              recordId: existingTarget.id,
            })
          );
        }
      }

      const actorSession = withActorHelpers(session ?? ANONYMOUS_SESSION);
      const commandResultRef: { value: CommandReplyValue } = { value: undefined };

      if (cmd.decide) {
        let capturedInvariantError: DomainEngineError | undefined;

        const checkAndInsert = (
          targetName: string,
          data: Readonly<Record<string, unknown>>
        ): Effect.Effect<DomainStoredRecord, DomainRepoError> =>
          Effect.gen(function* () {
            const targetEnt = entityByName.get(targetName);
            if (targetEnt) {
              const invErr = yield* Effect.result(
                checkEntityInvariantsOrFail(
                  targetEnt,
                  data,
                  plans.get(targetEnt.name)?.formulas ?? []
                )
              );
              if (Result.isFailure(invErr)) {
                capturedInvariantError = invErr.failure;
                return yield* Effect.fail(
                  invErr.failure instanceof ValidationError
                    ? invErr.failure
                    : new ValidationError({ message: invErr.failure.message })
                );
              }
            }
            const inserted = yield* repo.insert(targetName, data);
            mutations.push({ entityName: targetName, kind: 'create', after: inserted });
            return inserted;
          });

        const checkAndPatch = (
          targetName: string,
          id: string,
          patchObj: Readonly<Record<string, unknown>>
        ): Effect.Effect<DomainStoredRecord, DomainRepoError> =>
          Effect.gen(function* () {
            const before = yield* repo.load(targetName, id);
            const targetEnt = entityByName.get(targetName);
            if (targetEnt && before) {
              const invErr = yield* Effect.result(
                checkEntityInvariantsOrFail(
                  targetEnt,
                  { ...before, ...patchObj, id: before.id },
                  plans.get(targetEnt.name)?.formulas ?? []
                )
              );
              if (Result.isFailure(invErr)) {
                capturedInvariantError = invErr.failure;
                return yield* Effect.fail(
                  invErr.failure instanceof ValidationError
                    ? invErr.failure
                    : new ValidationError({ message: invErr.failure.message })
                );
              }
            }
            const saved = yield* repo.patch(targetName, id, patchObj);
            mutations.push({
              entityName: targetName,
              kind: 'update',
              ...(before ? { before } : {}),
              after: saved,
            });
            return saved;
          });

        const decideCtx: TypedCommandDecideContext = {
          target: cmd.target,
          actor: actorSession,
          hasRole: (roleOrRoles) => actorSession.hasRole(roleOrRoles),
          now: () =>
            Option.isSome(clockOpt) ? clockOpt.value.now() : Effect.sync(() => new Date()),
          load: wrapDecideLoadFn((entityOrName, id) => {
            const name = typeof entityOrName === 'string' ? entityOrName : entityOrName.name;
            return repo.load(name, id);
          }),
          loadRecord: wrapDecideLoadRecordFn((entity, id) => repo.load(entity.name, id)),
          insert: wrapDecideInsertFn((entityOrName, record) => {
            const name = typeof entityOrName === 'string' ? entityOrName : entityOrName.name;
            return checkAndInsert(name, record);
          }),
          patch: wrapDecidePatchFn((entityOrName, id, patch) => {
            const name = typeof entityOrName === 'string' ? entityOrName : entityOrName.name;
            return checkAndPatch(name, id, patch);
          }),
          patchRecord: wrapDecidePatchRecordFn((entity, id, patch) =>
            checkAndPatch(entity.name, id, patch)
          ),
          remove: wrapDecideRemoveFn((entityOrName, id) =>
            Effect.gen(function* () {
              const name = typeof entityOrName === 'string' ? entityOrName : entityOrName.name;
              const before = yield* repo.load(name, id);
              yield* repo.remove(name, id);
              mutations.push({
                entityName: name,
                kind: 'delete',
                ...(before ? { before } : {}),
              });
            })
          ),
          emit: wrapDecideEmitFn((eventOrName, payload) =>
            Effect.sync(() => {
              const evName = typeof eventOrName === 'string' ? eventOrName : eventOrName.name;
              const channel =
                typeof eventOrName === 'string' ? eventOrName : (eventOrName.channel ?? evName);
              const payloadObj = normalizeEmittedEventPayload(payload);
              const payloadRecordId =
                toOptionalRecordId(payloadObj.recordId) ??
                toOptionalRecordId(payloadObj.id) ??
                toOptionalRecordId(recordIdStr);
              bufferedEvents.push({
                name: evName,
                channel,
                entity:
                  typeof eventOrName === 'object' && eventOrName.entity
                    ? eventOrName.entity.name
                    : cmd.target.name,
                ...(payloadRecordId ? { recordId: payloadRecordId } : {}),
                payload: payloadObj,
              });
            })
          ),
        };

        const decideOutcome = yield* Effect.result(
          invokeDecideFn<TReqs>(cmd, decideCtx, decodedInput)
        );
        if (capturedInvariantError) {
          return yield* Effect.fail(capturedInvariantError);
        }
        if (Result.isFailure(decideOutcome)) {
          return yield* Effect.fail(toDomainEngineError(decideOutcome.failure));
        }
        commandResultRef.value = decideOutcome.success;
      } else if (cmd.kind === 'create') {
        const explicitRawId =
          isObjectRecord(rawInput) && typeof rawInput.id === 'string' && rawInput.id.length > 0
            ? rawInput.id
            : undefined;
        const explicitRecordId =
          explicitRawId !== undefined
            ? yield* Effect.mapError(
                Schema.decodeUnknownEffect(RecordIdSchema)(explicitRawId),
                (err) =>
                  new ValidationError({
                    message: `Invalid command '${cmd.name}' id: ${String(err)}`,
                  })
              )
            : undefined;
        const createExtraPatch =
          explicitRecordId !== undefined && decodedInput.id === undefined
            ? mergePlainRecords(cmd.patch, { id: explicitRecordId })
            : cmd.patch;
        const candidateData = mergePlainRecords(decodedInput, createExtraPatch);
        yield* checkEntityInvariantsOrFail(
          cmd.target,
          candidateData,
          plans.get(cmd.target.name)?.formulas ?? []
        );
        const inserted = yield* repo.insert(cmd.target.name, candidateData);
        mutations.push({ entityName: cmd.target.name, kind: 'create', after: inserted });
        commandResultRef.value = inserted;
        for (const ev of cmd.emits ?? []) {
          bufferedEvents.push({
            name: ev.name,
            channel: ev.name,
            entity: cmd.target.name,
            recordId: inserted.id,
            payload: inserted,
          });
        }
      } else if (cmd.kind === 'update') {
        const key = recordIdStr ?? '';
        const mergedPatch = mergePlainRecords(omitIdFromRecord(decodedInput), cmd.patch);
        const candidateData: Record<string, unknown> = existingTarget
          ? { ...existingTarget, ...mergedPatch, id: existingTarget.id }
          : mergedPatch;
        yield* checkEntityInvariantsOrFail(
          cmd.target,
          candidateData,
          plans.get(cmd.target.name)?.formulas ?? []
        );
        const saved = yield* repo.patch(cmd.target.name, key, mergedPatch);
        mutations.push({
          entityName: cmd.target.name,
          kind: 'update',
          ...(existingTarget ? { before: existingTarget } : {}),
          after: saved,
        });
        commandResultRef.value = saved;
        for (const ev of cmd.emits ?? []) {
          bufferedEvents.push({
            name: ev.name,
            channel: ev.name,
            entity: cmd.target.name,
            recordId: saved.id,
            payload: saved,
          });
        }
      } else if (cmd.kind === 'delete') {
        const key = recordIdStr ?? '';
        yield* repo.remove(cmd.target.name, key);
        mutations.push({
          entityName: cmd.target.name,
          kind: 'delete',
          ...(existingTarget ? { before: existingTarget } : {}),
        });
        commandResultRef.value = { deleted: true, id: key };
        for (const ev of cmd.emits ?? []) {
          bufferedEvents.push({
            name: ev.name,
            channel: ev.name,
            entity: cmd.target.name,
            ...(toOptionalRecordId(key) ? { recordId: toOptionalRecordId(key) } : {}),
            payload: existingTarget ?? { id: key },
          });
        }
      } else {
        commandResultRef.value = { ok: true };
      }

      const emittedAt = yield* formatIsoNow(clockOpt);
      const publishedEvents: DomainBusEvent[] = [];
      for (const ev of bufferedEvents) {
        const busEvent: DomainBusEvent = {
          name: ev.name,
          ...(ev.channel ? { channel: ev.channel } : {}),
          ...(ev.entity ? { entity: ev.entity } : {}),
          ...(ev.recordId ? { recordId: ev.recordId } : {}),
          payload: ev.payload,
          emittedAt,
        };
        yield* bus.publish(busEvent);
        publishedEvents.push(busEvent);
      }

      yield* applyProjectionsForEvents(publishedEvents, model.projections, repo);

      const ownEvents = [...publishedEvents];
      const workflowsFired: WorkflowExecutionSummary[] = [];

      for (const wf of reactions) {
        const triggerRecords: Array<Readonly<Record<string, unknown>>> = [];
        if (wf.event.triggerKind === 'domainEvent') {
          for (const ev of ownEvents)
            if (ev.name === wf.event.name) triggerRecords.push(ev.payload);
        } else {
          for (const mut of mutations)
            if (mut.after && doesWorkflowMatchMutation(wf, mut)) triggerRecords.push(mut.after);
        }
        for (const triggerRecord of triggerRecords) {
          const outcome = yield* executeReaction(wf, triggerRecord, depth);
          publishedEvents.push(...outcome.emittedEvents);
          workflowsFired.push(...outcome.workflowsFired);
          if (!isPolicyDef(wf))
            yield* emitOptionalTrace(telemetryOpt, {
              kind: 'workflow',
              name: wf.name,
              ok: true,
              durationMs: Date.now() - startedAt,
              detail: {
                eventName: wf.event.name,
                stepCount: outcome.workflowsFired[0]?.stepCount ?? 0,
              },
            });
        }
      }

      yield* emitOptionalTrace(telemetryOpt, {
        kind: 'command',
        name: cmd.name,
        ok: true,
        durationMs: Date.now() - startedAt,
        detail: {
          targetEntity: cmd.target.name,
          emittedCount: publishedEvents.length,
          workflowsFired: workflowsFired.length,
        },
      });

      const typedReply = toTypedCommandReply<TReply>(commandResultRef.value);
      return {
        command: cmd.name,
        value: typedReply,
        result: typedReply,
        emittedEvents: publishedEvents,
        workflowsFired,
        hiddenFields: Array.from(hiddenFields),
      };
    }).pipe(
      Effect.withSpan(
        `domain.command.${typeof cmdOrName === 'string' ? cmdOrName : cmdOrName.name}`
      )
    );

  const executeQuery = <
    TInput = unknown,
    TRow = Readonly<Record<string, unknown>>,
    TName extends string = string,
  >(
    queryOrName: QueryDef<TInput, TRow, TName> | string,
    rawParams: unknown = {}
  ): Effect.Effect<
    DomainQueryExecutionOutcome<TRow>,
    DomainEngineError,
    DomainRepository | CurrentActor
  > =>
    Effect.gen(function* () {
      const q = resolveTypedQueryDef(model, queryOrName);
      if (!q) {
        const missingName = typeof queryOrName === 'string' ? queryOrName : '<unknown>';
        return yield* Effect.fail(
          new DomainQueryError({ message: `Query '${missingName}' not found`, query: missingName })
        );
      }
      const startedAt = Date.now();
      const repo = yield* DomainRepository;
      const session = yield* CurrentActor;
      const telemetryOpt = yield* Effect.serviceOption(DomainTelemetryService);

      const authz = evaluateTargetAuthz(q, session);
      if (authz.deniedError) {
        return yield* Effect.fail(authz.deniedError);
      }

      const decodedParams: Readonly<Record<string, unknown>> = q.input
        ? yield* decodeInputWithSchema(q.input, rawParams, `query '${q.name}' params`)
        : isObjectRecord(rawParams)
          ? rawParams
          : {};

      const queryIr = q.toIR();
      const hiddenFields = new Set<string>(authz.hiddenFields);
      const authorityScope = resolveAuthorityMatrixForEntity(
        model,
        queryIr.fromEntity,
        session,
        hiddenFields
      );

      const relevantScopes = authz.scopes.filter(
        (s) => !s.entity || s.entity === queryIr.fromEntity
      );
      if (relevantScopes.some((s) => s.unsatisfied)) {
        return {
          query: q.name,
          rows: toTypedQueryRows<TRow>([]),
          total: 0,
          hiddenFields: Array.from(hiddenFields),
        };
      }

      const pushdownPredicates: QueryPredicateIR[] = [
        ...relevantScopes.flatMap((s) => s.predicates),
        ...authorityScope.scopePredicates,
      ];
      const scope: DomainQueryScope = {
        where: pushdownPredicates,
        conjunction: authorityScope.scopeConjunction,
        hiddenFields: Array.from(hiddenFields),
      };

      const repoRes = yield* repo.query(queryIr, decodedParams, scope);
      const filteredRows = repoRes.rows
        .filter((row) => authorityScope.rowCheckers.every((chk) => chk(row)))
        .map((row) => {
          if (hiddenFields.size === 0) return row;
          const clean: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            if (!hiddenFields.has(k)) clean[k] = v;
          }
          return clean;
        });

      yield* emitOptionalTrace(telemetryOpt, {
        kind: 'query',
        name: q.name,
        ok: true,
        durationMs: Date.now() - startedAt,
        detail: { rowCount: filteredRows.length },
      });

      return {
        query: q.name,
        rows: toTypedQueryRows<TRow>(filteredRows),
        total: filteredRows.length,
        hiddenFields: Array.from(hiddenFields),
      };
    }).pipe(
      Effect.withSpan(
        `domain.query.${typeof queryOrName === 'string' ? queryOrName : queryOrName.name}`
      )
    );

  const loadPage = <
    TParams = unknown,
    TQueries extends Readonly<Record<string, QueryDef>> = Readonly<Record<string, QueryDef>>,
  >(
    pageOrName: PageDef<TParams, TQueries> | string,
    rawParams: unknown = {}
  ): Effect.Effect<
    DomainPageLoadOutcome<TQueries>,
    DomainEngineError,
    DomainRepository | CurrentActor
  > =>
    Effect.gen(function* () {
      const page = resolvePageDef(model, pageOrName);
      if (!page) {
        const missingName = typeof pageOrName === 'string' ? pageOrName : '<unknown>';
        return yield* Effect.fail(
          new NotFoundError({ message: `Page '${missingName}' not found` })
        );
      }
      const session = yield* CurrentActor;
      const authz = evaluateTargetAuthz(page, session);
      if (authz.deniedError) {
        return yield* Effect.fail(authz.deniedError);
      }

      const decodedParams: Readonly<Record<string, unknown>> = page.params
        ? yield* decodeInputWithSchema(page.params, rawParams, `page '${page.name}' params`)
        : isObjectRecord(rawParams)
          ? rawParams
          : {};

      const entries = Object.entries(page.queries);
      const queryResults = yield* Effect.all(
        entries.map(([key, qDef]) =>
          Effect.map(executeQuery(qDef, decodedParams), (res) => [key, res] as const)
        ),
        { concurrency: 'unbounded' }
      );

      const data: Record<string, DomainQueryExecutionOutcome> = {};
      const pageHidden = new Set<string>(authz.hiddenFields);
      for (const [key, res] of queryResults) {
        data[key] = res;
        for (const h of res.hiddenFields) pageHidden.add(h);
      }

      return toTypedPageOutcome<TQueries>({
        page: page.name,
        route: page.route,
        data,
        hiddenFields: Array.from(pageHidden),
      });
    }).pipe(
      Effect.withSpan(
        `domain.page.${typeof pageOrName === 'string' ? pageOrName : pageOrName.name}`
      )
    );

  function invokeTypedSagaEffect<TInput, TOutput, E, R>(
    saga: SagaDef<TInput, TOutput, E, R, SagaRuntimeContext>,
    rawInput: [TInput] extends [never] ? unknown : TInput,
    ctx: SagaRuntimeContext
  ): Effect.Effect<SagaExecutionResult<TOutput>, DomainEngineError, NormalizeCommandReqs<R>>;
  function invokeTypedSagaEffect<TInput, TOutput, E, R>(
    saga: SagaDef<TInput, TOutput, E, R, SagaRuntimeContext>,
    rawInput: TInput,
    ctx: SagaRuntimeContext
  ): Effect.Effect<SagaExecutionResult<TOutput>, DomainEngineError, R> {
    return executeSagaEffect(saga, rawInput, ctx);
  }

  const executeSaga = <TInput = unknown, TOutput = unknown, E = unknown, R = never>(
    sagaOrName: SagaDef<TInput, TOutput, E, R, SagaRuntimeContext> | string,
    rawInput: [TInput] extends [never] ? unknown : TInput
  ): Effect.Effect<
    SagaExecutionResult<TOutput>,
    DomainEngineError,
    NormalizeCommandReqs<R> | CurrentActor
  > =>
    Effect.gen(function* () {
      const saga = toSagaDefLookup<TInput, TOutput, E, R>(model, sagaOrName);
      if (!saga) {
        const missingName = typeof sagaOrName === 'string' ? sagaOrName : '<unknown>';
        return yield* Effect.fail(
          new NotFoundError({ message: `Saga '${missingName}' not found` })
        );
      }
      const session = yield* CurrentActor;
      const telemetryOpt = yield* Effect.serviceOption(DomainTelemetryService);
      const commandId = Schema.decodeUnknownSync(CommandIdSchema)(`cmd_saga_${saga.name}`);
      const runtimeCtx: SagaRuntimeContext = {
        ...(session ? { actor: session } : {}),
        commandId,
        onTrace: (event) => {
          if (Option.isSome(telemetryOpt)) {
            Effect.runSync(
              telemetryOpt.value.emit({
                kind: 'command',
                name: event.name,
                ok: event.ok,
                durationMs: event.durationMs,
                detail: event.metadata,
              })
            );
          }
        },
      };
      return yield* invokeTypedSagaEffect(saga, rawInput, runtimeCtx);
    }).pipe(
      Effect.withSpan(
        `domain.saga.${typeof sagaOrName === 'string' ? sagaOrName : sagaOrName.name}`
      )
    );

  return {
    model,
    executeTriggeredWorkflow: (wf, record) =>
      reactions.includes(wf)
        ? executeReaction(wf, record, 0)
        : Effect.succeed({ emittedEvents: [], workflowsFired: [] }),
    executeCommand: (cmdOrName, rawInput) => runCommandAtDepth(cmdOrName, rawInput, 0),
    executeQuery,
    loadPage,
    executeSaga,
  };
}

// ---------------------------------------------------------------------------
// 9. Unified In-Memory Domain Layer Factory
// ---------------------------------------------------------------------------

type FullInMemoryServices =
  | CurrentActor
  | DomainRepository
  | DomainEventBus
  | DomainAuthResolver
  | DefaultDomainServices;

function mergeExtraInMemoryLayers(
  base: Layer.Layer<FullInMemoryServices>,
  extras: ReadonlyArray<Layer.Any>
): Layer.Layer<FullInMemoryServices>;
function mergeExtraInMemoryLayers(
  base: Layer.Layer<FullInMemoryServices>,
  extras: ReadonlyArray<object>
): Layer.Layer<FullInMemoryServices> {
  let combined = base;
  for (const extra of extras) {
    combined = Reflect.apply(Layer.merge, Layer, [combined, extra]);
  }
  return combined;
}

export function createInMemoryDomainLayer(
  model: DomainModelDef,
  options: InMemoryDomainLayerOptions = {}
): Layer.Layer<FullInMemoryServices> {
  const actorSession = options.actor ?? null;
  const mockBundle = buildDefaultMockServicesLayer(options.mocks);
  const baseLayer: Layer.Layer<FullInMemoryServices> = Layer.mergeAll(
    CurrentActor.live(actorSession),
    makeInMemoryDomainRepositoryLayer(model, options),
    makeInMemoryEventBusLayer(),
    DomainAuthResolver.mock(actorSession),
    mockBundle.layer
  );
  if (options.extraLayers && options.extraLayers.length > 0) {
    return mergeExtraInMemoryLayers(baseLayer, options.extraLayers);
  }
  return baseLayer;
}

export { isSchemaEncoderLike, toNonNegativeAmount };
