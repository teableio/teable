import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  AuthzConditionMetaSchema,
  AuthzPredicateMetaSchema,
  isPlainRecord,
  readPropStr,
  type AuthGuardMeta,
  type AuthzConditionMeta,
  type AuthzPolicyMeta,
  type AuthzPredicateMeta,
  type AuthzRuleMeta,
  type DomainSessionLike,
  type EvaluatedAuthzResult,
  type EvaluatedAuthzScopeEntry,
  type EvaluatedAuthzScopePredicate,
} from './primitives';

export function isPlatformAuthDisabled(): boolean {
  const proc = Reflect.get(globalThis, 'process');
  if (!isPlainRecord(proc)) return false;
  const env = proc['env'];
  if (!isPlainRecord(env)) return false;
  if (
    typeof env['NEXT_PUBLIC_AUTH_PROVIDERS'] === 'string' &&
    env['NEXT_PUBLIC_AUTH_PROVIDERS'].trim() === ''
  ) {
    return true;
  }
  return (
    env['DISABLE_AUTH'] === 'true' ||
    env['TEABLE_DOMAIN_DISABLE_AUTH'] === 'true' ||
    env['NEXT_PUBLIC_TEABLE_DOMAIN_DISABLE_AUTH'] === 'true'
  );
}

export function matchesFilterOperator(
  actual: unknown,
  operator: string,
  expected: unknown
): boolean {
  if (operator === 'in') {
    return Array.isArray(expected) && expected.includes(actual);
  }
  if (operator === 'notIn') {
    return Array.isArray(expected) && !expected.includes(actual);
  }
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
      return (
        actual === null ||
        actual === undefined ||
        actual === '' ||
        (Array.isArray(actual) && actual.length === 0)
      );
    case 'isNotEmpty':
      return (
        actual !== null &&
        actual !== undefined &&
        actual !== '' &&
        (!Array.isArray(actual) || actual.length > 0)
      );
    case 'isAnyOf':
      return Array.isArray(expected) && expected.includes(actual);
    case 'isNoneOf':
      return Array.isArray(expected) && !expected.includes(actual);
    case 'hasAnyOf':
      return (
        Array.isArray(actual) &&
        Array.isArray(expected) &&
        actual.some((item) => expected.includes(item))
      );
    case 'hasAllOf':
      return (
        Array.isArray(actual) &&
        Array.isArray(expected) &&
        expected.every((item) => actual.includes(item))
      );
    case 'hasNoneOf':
      return (
        Array.isArray(actual) &&
        Array.isArray(expected) &&
        !actual.some((item) => expected.includes(item))
      );
    case 'isExactly':
      return (
        Array.isArray(actual) &&
        Array.isArray(expected) &&
        actual.length === expected.length &&
        expected.every((item) => actual.includes(item))
      );
    case 'isNotExactly':
      return (
        Array.isArray(actual) &&
        Array.isArray(expected) &&
        !(actual.length === expected.length && expected.every((item) => actual.includes(item)))
      );
    default:
      return false;
  }
}

export function collectActorIdentityCandidates(actor: DomainSessionLike): ReadonlyArray<string> {
  const out: string[] = [];
  if (actor.userId) out.push(actor.userId);
  if (actor.email && !out.includes(actor.email)) out.push(actor.email);
  return out;
}

export function extractCollaboratorValues(value: unknown): ReadonlyArray<unknown> {
  if (isPlainRecord(value)) {
    const extracted: unknown[] = [];
    if ('id' in value && value['id'] !== undefined) extracted.push(value['id']);
    if ('email' in value && value['email'] !== undefined) extracted.push(value['email']);
    if ('title' in value && value['title'] !== undefined) extracted.push(value['title']);
    if (extracted.length > 0) return extracted;
  }
  return [value];
}

export function matchesAuthorityMePredicate(
  actual: unknown,
  operator: string,
  actor: DomainSessionLike
): boolean {
  if (operator === 'isEmpty' || operator === 'isNotEmpty') {
    return matchesFilterOperator(actual, operator, undefined);
  }
  const candidates = collectActorIdentityCandidates(actor);
  if (candidates.length === 0) return false;

  const isNegative =
    operator === 'isNot' ||
    operator === 'isNoneOf' ||
    operator === 'hasNoneOf' ||
    operator === 'doesNotContain';

  const normalizedOp =
    operator === 'isAnyOf' || operator === 'hasAnyOf' || operator === 'in'
      ? 'is'
      : operator === 'isNoneOf' || operator === 'hasNoneOf'
        ? 'isNot'
        : operator;

  const items = Array.isArray(actual) ? actual : [actual];
  if (isNegative) {
    if (Array.isArray(actual) && actual.length === 0) return true;
    return items.every((item) =>
      extractCollaboratorValues(item).every((val) =>
        candidates.every((cand) => matchesFilterOperator(val, normalizedOp, cand))
      )
    );
  }
  return items.some((item) =>
    extractCollaboratorValues(item).some((val) =>
      candidates.some((cand) => matchesFilterOperator(val, normalizedOp, cand))
    )
  );
}

export function getActorFieldValue(
  actor: DomainSessionLike,
  source: 'actorAttr' | 'profileField' | 'userId' | 'email',
  field?: string
): unknown {
  if (source === 'userId') return actor.userId;
  if (source === 'email') return actor.email ?? undefined;
  if (source === 'profileField') {
    if (field && actor.profile && field in actor.profile) {
      return actor.profile[field];
    }
    if (field === 'userId') return actor.userId;
    if (field === 'email') return actor.email ?? undefined;
    if (field === 'name') return actor.name ?? undefined;
    if (field === 'roles') return actor.roles;
    return undefined;
  }
  if (field === 'userId') return actor.userId;
  if (field === 'email') return actor.email ?? undefined;
  if (field === 'name') return actor.name ?? undefined;
  if (field === 'roles') return actor.roles;
  if (field && actor.profile && field in actor.profile) {
    return actor.profile[field];
  }
  return undefined;
}

function isEmptyAuthzVal(actual: unknown): boolean {
  if (actual === null || actual === undefined) return true;
  if (typeof actual === 'string') return actual.trim().length === 0;
  if (Array.isArray(actual)) return actual.length === 0;
  return false;
}

function matchesActorOperator(actual: unknown, operator: string, expected: unknown): boolean {
  if (operator === 'isSet' || operator === 'isNotEmpty') {
    return !isEmptyAuthzVal(actual);
  }
  if (operator === 'isNotSet' || operator === 'isEmpty') {
    return isEmptyAuthzVal(actual);
  }
  if (operator === 'is') {
    if (Array.isArray(actual)) return actual.includes(expected);
    return actual === expected;
  }
  if (operator === 'isNot') {
    if (Array.isArray(actual)) return !actual.includes(expected);
    return actual !== expected;
  }
  if (operator === 'in' || operator === 'isAnyOf') {
    const arr = Array.isArray(expected) ? expected : [expected];
    if (Array.isArray(actual)) return actual.some((v) => arr.includes(v));
    return arr.includes(actual);
  }
  if (operator === 'notIn' || operator === 'isNoneOf') {
    const arr = Array.isArray(expected) ? expected : [expected];
    if (Array.isArray(actual)) return !actual.some((v) => arr.includes(v));
    return !arr.includes(actual);
  }
  if (operator === 'contains') {
    if (Array.isArray(actual)) return actual.includes(expected);
    return matchesFilterOperator(actual, operator, expected);
  }
  if (operator === 'doesNotContain') {
    if (Array.isArray(actual)) return !actual.includes(expected);
    return matchesFilterOperator(actual, operator, expected);
  }
  return matchesFilterOperator(actual, operator, expected);
}

export function resolveActorValueRef(actor: DomainSessionLike, value: unknown): unknown {
  if (!isPlainRecord(value) || value['_kind'] !== 'AuthActorValueRef') {
    return value;
  }
  const source = readPropStr(value, 'source');
  if (source === 'userId') return actor.userId;
  if (source === 'email') return actor.email ?? undefined;
  if (source === 'name') return actor.name ?? undefined;
  if (source === 'roles') return actor.roles;
  if (source === 'profileField') {
    const field = readPropStr(value, 'field');
    return field && actor.profile ? actor.profile[field] : undefined;
  }
  return undefined;
}

function matchesCollaboratorScalar(actual: unknown, expected: string): boolean {
  if (typeof actual === 'string') {
    return actual === expected;
  }
  if (Array.isArray(actual)) {
    return actual.some((item) => matchesCollaboratorScalar(item, expected));
  }
  if (isPlainRecord(actual)) {
    return (
      actual['id'] === expected || actual['email'] === expected || actual['title'] === expected
    );
  }
  return false;
}

export function matchesAuthzRecordScope(
  actor: DomainSessionLike,
  cond: AuthzConditionMeta,
  record: Readonly<Record<string, unknown>>
): boolean {
  if (cond.kind !== 'recordField' || !cond.recordField) return true;
  const actorVal =
    cond.actorSource === 'userId'
      ? actor.userId
      : cond.actorSource === 'email'
        ? actor.email
        : cond.actorField
          ? getActorFieldValue(actor, 'profileField', cond.actorField)
          : actor.userId;
  if (typeof actorVal !== 'string' || actorVal.length === 0) {
    return false;
  }
  return matchesCollaboratorScalar(record[cond.recordField], actorVal);
}

function isAuthzConditionMeta(value: unknown): value is AuthzConditionMeta {
  return Option.isSome(Schema.decodeUnknownOption(AuthzConditionMetaSchema)(value));
}

function isAuthzPredicateMeta(value: unknown): value is AuthzPredicateMeta {
  return Option.isSome(Schema.decodeUnknownOption(AuthzPredicateMetaSchema)(value));
}

function evaluateAuthzCondition(
  actor: DomainSessionLike,
  cond: AuthzConditionMeta,
  record?: Readonly<Record<string, unknown>>
): boolean {
  if (cond.kind === 'role' || cond.kind === 'hasRole') {
    const roles = cond.roles ?? [];
    if (roles.length === 0) return true;
    return roles.some((role) => actor.roles.includes(role));
  }
  if (cond.kind === 'actorField' && cond.operator) {
    const actual = getActorFieldValue(actor, cond.source ?? 'profileField', cond.field);
    return matchesActorOperator(actual, cond.operator, cond.value);
  }
  if (cond.kind === 'recordField') {
    if (!record) return true;
    return matchesAuthzRecordScope(actor, cond, record);
  }
  return false;
}

function parsePredicateChildren(childrenJson: string): ReadonlyArray<unknown> {
  try {
    const parsed: unknown = JSON.parse(childrenJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function evaluatePredicateNode(
  actor: DomainSessionLike,
  node: AuthzConditionMeta | AuthzPredicateMeta,
  record?: Readonly<Record<string, unknown>>
): boolean {
  if (isAuthzPredicateMeta(node)) {
    const children = parsePredicateChildren(node.childrenJson);
    const evalChild = (child: unknown): boolean => {
      if (isAuthzPredicateMeta(child) || isAuthzConditionMeta(child)) {
        return evaluatePredicateNode(actor, child, record);
      }
      return false;
    };
    if (node.kind === 'not') {
      return children.length > 0 ? !evalChild(children[0]) : true;
    }
    if (node.kind === 'any') {
      return children.some(evalChild);
    }
    return children.every(evalChild);
  }
  return evaluateAuthzCondition(actor, node, record);
}

function evaluateRecordPredicate(
  actor: DomainSessionLike,
  rawPred: unknown,
  record?: Readonly<Record<string, unknown>>
): boolean {
  if (!record || !isPlainRecord(rawPred)) return true;
  const field = readPropStr(rawPred, 'field');
  const operator = readPropStr(rawPred, 'operator') ?? 'is';
  if (!field) return true;
  const actual = record[field];
  const expected = resolveActorValueRef(actor, rawPred['value']);
  if (operator === 'is') {
    if (Array.isArray(actual)) {
      return actual.some((item) =>
        isPlainRecord(item)
          ? item['id'] === expected || item['email'] === expected || item['title'] === expected
          : item === expected
      );
    }
    if (isPlainRecord(actual)) {
      return (
        actual['id'] === expected || actual['email'] === expected || actual['title'] === expected
      );
    }
    return actual === expected;
  }
  if (operator === 'isNot') return actual !== expected;
  if (operator === 'in') {
    const list = Array.isArray(expected) ? expected : [expected];
    return list.includes(actual);
  }
  if (operator === 'includes') {
    if (Array.isArray(actual)) return actual.includes(expected);
    if (typeof actual === 'string' && typeof expected === 'string') {
      return actual.includes(expected);
    }
    return false;
  }
  return matchesFilterOperator(actual, operator, expected);
}

function resolvePolicyScopeEntry(
  actor: DomainSessionLike,
  policy: AuthzPolicyMeta,
  rule: AuthzRuleMeta
): EvaluatedAuthzScopeEntry {
  let satisfied = true;
  const predicates: Array<EvaluatedAuthzScopePredicate> = [];
  for (const rawPred of rule.predicates ?? []) {
    if (!isPlainRecord(rawPred)) continue;
    const field = readPropStr(rawPred, 'field');
    if (!field) continue;
    const operator = readPropStr(rawPred, 'operator') ?? 'is';
    const entity = readPropStr(rawPred, 'entity');
    const relation = readPropStr(rawPred, 'relation');
    const expected = resolveActorValueRef(actor, rawPred['value']);
    if (
      isPlainRecord(rawPred['value']) &&
      rawPred['value']['_kind'] === 'AuthActorValueRef' &&
      (expected === undefined || expected === null) &&
      operator !== 'isEmpty' &&
      operator !== 'isNotEmpty'
    ) {
      satisfied = false;
    }
    predicates.push({
      ...(entity ? { entity } : {}),
      ...(relation ? { relation } : {}),
      field,
      operator,
      value: expected,
    });
  }
  return {
    entity: rule.entity ?? policy.targetEntity,
    conjunction: rule.conjunction ?? 'and',
    predicates,
    satisfied,
    message: rule.message,
  };
}

function evaluateAuthzRule(
  actor: DomainSessionLike,
  rule: AuthzRuleMeta,
  record?: Readonly<Record<string, unknown>>
): boolean {
  if (rule.kind === 'requireRecord') {
    if (!record) return true;
    const predicates = rule.predicates ?? [];
    const conds = rule.conditions ?? [];
    const checkPreds =
      rule.conjunction === 'or'
        ? predicates.some((pred) => evaluateRecordPredicate(actor, pred, record))
        : predicates.every((pred) => evaluateRecordPredicate(actor, pred, record));
    return checkPreds && conds.every((cond) => evaluateAuthzCondition(actor, cond, record));
  }
  if (rule.predicate) {
    return evaluatePredicateNode(actor, rule.predicate, record);
  }
  return (rule.conditions ?? []).every((cond) => evaluateAuthzCondition(actor, cond, record));
}

export function evaluateDomainAuthz(
  actor: DomainSessionLike,
  guard: AuthGuardMeta,
  record?: Readonly<Record<string, unknown>>
): EvaluatedAuthzResult {
  const hiddenFields = new Set<string>();
  const recordScopes: Array<EvaluatedAuthzScopeEntry> = [];
  if (guard.mode === 'role' && guard.roles.length > 0) {
    const hasRole = guard.roles.some((role) => actor.roles.includes(role));
    if (!hasRole) {
      return {
        allowed: false,
        reason: `Requires role: ${guard.roles.join(', ')}`,
        hiddenFields,
        recordScopes,
      };
    }
  }
  const policies = guard.policies ?? [];
  for (const policy of policies) {
    for (const rule of policy.rules) {
      if (rule.kind === 'hideFields') {
        for (const f of rule.fields ?? []) hiddenFields.add(f);
        continue;
      }
      if (rule.kind === 'allowIf') {
        if (evaluateAuthzRule(actor, rule, record)) {
          break;
        }
        continue;
      }
      if (rule.kind === 'forbidIf') {
        if (evaluateAuthzRule(actor, rule, record)) {
          return {
            allowed: false,
            reason: rule.message ?? `Forbidden by policy '${policy.name}'`,
            hiddenFields,
            recordScopes,
          };
        }
        continue;
      }
      if (rule.kind === 'requireRole') {
        const roles = rule.roles ?? [];
        if (!roles.some((r) => actor.roles.includes(r))) {
          return {
            allowed: false,
            reason: rule.message ?? `Requires one of roles: [${roles.join(', ')}]`,
            hiddenFields,
            recordScopes,
          };
        }
        continue;
      }
      if (rule.kind === 'requireActor') {
        if (!evaluateAuthzRule(actor, rule, record)) {
          return {
            allowed: false,
            reason: rule.message ?? `Forbidden by policy '${policy.name}'`,
            hiddenFields,
            recordScopes,
          };
        }
        continue;
      }
      if (rule.kind === 'requireRecord') {
        const scopeEntry = resolvePolicyScopeEntry(actor, policy, rule);
        recordScopes.push(scopeEntry);
        if (record && !evaluateAuthzRule(actor, rule, record)) {
          return {
            allowed: false,
            reason: rule.message ?? `Not permitted by policy '${policy.name}'`,
            hiddenFields,
            recordScopes,
          };
        }
      }
    }
  }
  return { allowed: true, hiddenFields, recordScopes };
}
