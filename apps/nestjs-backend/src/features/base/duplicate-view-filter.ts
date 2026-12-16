import type { ITableFieldPersistenceDTO, ITableViewPersistenceDTO } from '@teable/v2-core';
import { canonicalViewSymbolOperator } from '@teable/v2-core';

/**
 * How a copy keeps the view conditions on a field it stops computing, whose values it keeps in a
 * plain field (see toDuplicateSnapshotType).
 */
export type CopiedFieldConditions =
  /** A single number or date keeps a field of its kind, so its conditions compare as before. */
  | { readonly kind: 'keep' }
  /** A single string kept as text: the operators it shares with text compare as before. */
  | { readonly kind: 'text'; readonly operators: ReadonlySet<string> }
  /** A boolean kept as the text "true" or "false": its "is" conditions compare those words. */
  | { readonly kind: 'boolean'; readonly uncheckedMatchesEmpty: boolean }
  /** Anything else, such as a link or a list, has no text condition that compares as before. */
  | { readonly kind: 'remove' };

const textOperators: ReadonlySet<string> = new Set([
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'isEmpty',
  'isNotEmpty',
]);
// A lookup matches "is" and "is not" as a list does, regardless of case; text compares exactly.
const lookupTextOperators: ReadonlySet<string> = new Set([
  'contains',
  'doesNotContain',
  'isEmpty',
  'isNotEmpty',
]);
const emptinessOperators: ReadonlySet<string> = new Set(['isEmpty', 'isNotEmpty']);

export const copiedFieldConditions = (
  source: ITableFieldPersistenceDTO,
  copy: ITableFieldPersistenceDTO
): CopiedFieldConditions => {
  if (copy.type === 'number' || copy.type === 'date') return { kind: 'keep' };
  if (source.dbFieldType === 'BOOLEAN') {
    // A checkbox's "is unchecked" also matches an empty cell; a formula's "is false" does not.
    return { kind: 'boolean', uncheckedMatchesEmpty: source.type === 'checkbox' };
  }
  if (source.dbFieldType === 'TEXT') {
    return {
      kind: 'text',
      operators:
        source.isLookup || source.isConditionalLookup ? lookupTextOperators : textOperators,
    };
  }
  return { kind: 'remove' };
};

type FilterGroupKey = 'filterSet' | 'items';
type FilterRecord = Record<string, unknown>;
type ConditionRewrite = { readonly node: unknown } | 'unchanged' | 'removed';

const referencedFieldId = (value: unknown): string | undefined =>
  value != null &&
  typeof value === 'object' &&
  (value as FilterRecord).type === 'field' &&
  typeof (value as FilterRecord).fieldId === 'string'
    ? ((value as FilterRecord).fieldId as string)
    : undefined;

const keepsTextCondition = (
  rule: Extract<CopiedFieldConditions, { kind: 'text' }>,
  operator: unknown,
  value: unknown
) => {
  if (typeof operator !== 'string' || !rule.operators.has(operator)) return false;
  return emptinessOperators.has(operator) ? value == null : typeof value === 'string';
};

// Booleans filter on "is" only; as in v1, "is" without a value means unchecked and "isNot"
// without a value means checked.
const checkedState = (operator: unknown, value: unknown): boolean | undefined => {
  if (operator === 'is' && (value === true || value === false || value == null)) {
    return value === true;
  }
  return operator === 'isNot' && value == null ? true : undefined;
};

const booleanTextCondition = (
  fieldId: string,
  rule: Extract<CopiedFieldConditions, { kind: 'boolean' }>,
  checked: boolean,
  groupKey: FilterGroupKey
) => {
  const is = (text: string) => ({ fieldId, operator: 'is', value: text });
  if (checked) return is('true');
  if (!rule.uncheckedMatchesEmpty) return is('false');
  return {
    conjunction: 'or',
    [groupKey]: [is('false'), { fieldId, operator: 'isEmpty', value: null }],
  };
};

const rewriteCondition = (
  condition: FilterRecord,
  fields: ReadonlyMap<string, CopiedFieldConditions>,
  groupKey: FilterGroupKey
): ConditionRewrite => {
  const fieldId = condition.fieldId as string;
  const rule = fields.get(fieldId);
  const reference = referencedFieldId(condition.value);
  // A comparison with a field whose values no longer compare as before goes too.
  if (reference && (fields.get(reference)?.kind ?? 'keep') !== 'keep') return 'removed';
  if (!rule || rule.kind === 'keep') return 'unchanged';
  if (rule.kind === 'remove') return 'removed';

  const operator =
    condition.isSymbol === true && typeof condition.operator === 'string'
      ? canonicalViewSymbolOperator(condition.operator)
      : condition.operator;
  if (rule.kind === 'text') {
    return keepsTextCondition(rule, operator, condition.value) ? 'unchanged' : 'removed';
  }
  const checked = checkedState(operator, condition.value);
  if (checked === undefined) return 'removed';
  return { node: booleanTextCondition(fieldId, rule, checked, groupKey) };
};

const rewriteFilter = (
  filter: unknown,
  fields: ReadonlyMap<string, CopiedFieldConditions>,
  groupKey: FilterGroupKey
) => {
  let changed = false;
  let removed = false;
  const visit = (node: unknown): unknown => {
    if (node == null || typeof node !== 'object') return node;
    const record = node as FilterRecord;
    const children = record[groupKey];
    if (Array.isArray(children)) {
      const next = children.map(visit).filter((child) => child !== null);
      return next.length ? { ...record, [groupKey]: next } : null;
    }
    if ('not' in record) {
      const inner = visit(record.not);
      return inner === null ? null : { ...record, not: inner };
    }
    if (typeof record.fieldId !== 'string') return node;
    const rewrite = rewriteCondition(record, fields, groupKey);
    if (rewrite === 'unchanged') return node;
    changed = true;
    if (rewrite === 'removed') {
      removed = true;
      return null;
    }
    return rewrite.node;
  };
  const next = visit(filter);
  return { filter: next, changed, removed };
};

/**
 * The view as the copy keeps it, given the fields the copy stops computing. Its filter keeps the
 * conditions that compare as before, rewrites a boolean's into conditions on its text, and loses
 * the rest, which `removedConditions` reports. Both forms of the filter change together: the
 * source filter as stored and its canonical form.
 */
export const rewriteCopiedViewFilter = (
  view: ITableViewPersistenceDTO,
  fields: ReadonlyMap<string, CopiedFieldConditions>
): { readonly view: ITableViewPersistenceDTO; readonly removedConditions: boolean } => {
  const source =
    view.sourceFilter == null ? undefined : rewriteFilter(view.sourceFilter, fields, 'filterSet');
  const canonical =
    view.query?.filter == null ? undefined : rewriteFilter(view.query.filter, fields, 'items');
  if (!source?.changed && !canonical?.changed) return { view, removedConditions: false };

  const next = { ...view };
  if (source?.changed) {
    // A view left without conditions stores no filter, as a new view does.
    if (source.filter == null) delete next.sourceFilter;
    else next.sourceFilter = source.filter;
  }
  if (canonical?.changed && view.query) {
    next.query = {
      ...view.query,
      filter: (canonical.filter ?? null) as NonNullable<
        ITableViewPersistenceDTO['query']
      >['filter'],
    };
  }
  return {
    view: next,
    removedConditions: Boolean(source?.removed || canonical?.removed),
  };
};
