import type { DotTeaFieldInput, DotTeaTableInput, NormalizedDotTeaField } from '@teable/v2-core';
import {
  CellValueMultiplicity,
  CellValueType,
  FormulaExpression,
  isRollupFunctionSupportedForCellValueType,
  RollupExpression,
  textConditionOperatorSchema,
} from '@teable/v2-core';

type Entry = { raw: DotTeaFieldInput; fields: NormalizedDotTeaField[]; index: number };
type Predicate = { lhs: string; operator: unknown; rhs?: string; value: unknown };
type FormulaNode = { expression: FormulaExpression; refs: readonly string[] };
type RollupNode = { target: string; expression: RollupExpression };
type ValueTypeSnapshot = { cellValueType: string; isMultipleCellValue: boolean };

type DependencyState = {
  entries: Map<string, Entry>;
  subscribers: Map<string, (() => void)[]>;
  conditionSubscribers: Map<string, (() => void)[]>;
  text: Set<string>;
  converted: Set<string>;
  pending: string[];
  conditionPending: string[];
  pendingCursor: number;
  conditionCursor: number;
  conditions: Map<string, Predicate[]>;
  formulas: Map<string, FormulaNode>;
  lookups: Map<string, string>;
  rollups: Map<string, RollupNode>;
  retyped: Set<string>;
  effectiveTypes: Map<string, ValueTypeSnapshot>;
};

function extractPredicateRhs(node: object, value: unknown): string | undefined {
  if (
    value &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'field' &&
    'fieldId' in value &&
    typeof value.fieldId === 'string'
  ) {
    return value.fieldId;
  }
  if ('isSymbol' in node && node.isSymbol === true && typeof value === 'string') {
    return value;
  }
  return undefined;
}

function readPredicateNode(node: object): Predicate | undefined {
  if (!('fieldId' in node) || typeof node.fieldId !== 'string' || !('operator' in node))
    return undefined;
  const value = 'value' in node ? node.value : undefined;
  return {
    lhs: node.fieldId,
    operator: node.operator,
    rhs: extractPredicateRhs(node, value),
    value,
  };
}

function predicates(filter: unknown): Predicate[] {
  const result: Predicate[] = [];
  const pending = [filter];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if ('filterSet' in node && Array.isArray(node.filterSet)) {
      pending.push(...node.filterSet);
      continue;
    }
    const predicate = readPredicateNode(node);
    if (predicate) result.push(predicate);
  }
  return result;
}

function subscribeTo(map: Map<string, (() => void)[]>, id: string, check: () => void) {
  const list = map.get(id);
  if (list) list.push(check);
  else map.set(id, [check]);
}

function convertField(state: DependencyState, id: string): boolean {
  if (state.text.has(id)) return false;
  const { fields, index } = state.entries.get(id)!;
  const field = fields[index];
  fields[index] = {
    id,
    name: field.name,
    dbFieldName: field.dbFieldName,
    type: 'singleLineText',
    isPrimary: field.isPrimary,
    description: field.description,
    notNull: field.notNull,
    unique: field.unique,
    aiConfig: field.aiConfig,
  };
  state.text.add(id);
  state.converted.add(id);
  state.pending.push(id);
  return true;
}

function recordRetypedField(state: DependencyState, id: string, next: ValueTypeSnapshot): boolean {
  const prev = state.effectiveTypes.get(id);
  if (
    state.retyped.has(id) &&
    prev?.cellValueType === next.cellValueType &&
    prev.isMultipleCellValue === next.isMultipleCellValue
  ) {
    return false;
  }
  state.retyped.add(id);
  state.effectiveTypes.set(id, next);
  state.conditionPending.push(id);
  return true;
}

function readEffectiveType(state: DependencyState, id: string): ValueTypeSnapshot | undefined {
  if (state.text.has(id)) return { cellValueType: 'string', isMultipleCellValue: false };
  const recorded = state.effectiveTypes.get(id);
  if (recorded) return recorded;
  const entry = state.entries.get(id);
  if (!entry) return undefined;
  const field = entry.fields[entry.index];
  const cellValueType = field.cellValueType ?? entry.raw.cellValueType;
  if (!cellValueType) return undefined;
  return {
    cellValueType,
    isMultipleCellValue: Boolean(field.isMultipleCellValue ?? entry.raw.isMultipleCellValue),
  };
}

function resolveInputValueTypes(
  refs: readonly string[],
  fields: NormalizedDotTeaField[],
  state: DependencyState
) {
  const types = [];
  for (const ref of refs) {
    const input = state.entries.get(ref);
    if (!input || input.fields !== fields) return undefined;
    const isText = state.text.has(ref);
    const snapshot = readEffectiveType(state, ref);
    if (!snapshot) return undefined;
    const inputType = CellValueType.create(snapshot.cellValueType);
    if (inputType.isErr()) return undefined;
    types.push({
      id: ref,
      valueType: {
        cellValueType: inputType.value,
        isMultipleCellValue:
          !isText && snapshot.isMultipleCellValue
            ? CellValueMultiplicity.multiple()
            : CellValueMultiplicity.single(),
      },
    });
  }
  return types;
}

function stripIncompatibleDisplayOptions(
  field: NormalizedDotTeaField,
  prevType: string | undefined,
  nextType: string
) {
  const options = { ...field.options };
  if (nextType !== prevType) {
    delete options.formatting;
    delete options.showAs;
  }
  return options;
}

function propagateLookupRetype(id: string, target: string, state: DependencyState): boolean {
  if (state.converted.has(id) || !state.retyped.has(target)) return false;
  const targetType = readEffectiveType(state, target);
  if (!targetType) return false;
  const { raw, fields, index } = state.entries.get(id)!;
  const field = fields[index];
  const prev = state.effectiveTypes.get(id) ?? {
    cellValueType: raw.cellValueType ?? targetType.cellValueType,
    isMultipleCellValue: Boolean(field.isMultipleCellValue ?? raw.isMultipleCellValue),
  };
  const nextMultiple = prev.isMultipleCellValue || targetType.isMultipleCellValue;
  if (
    targetType.cellValueType === prev.cellValueType &&
    nextMultiple === prev.isMultipleCellValue
  ) {
    return false;
  }
  if (nextMultiple !== Boolean(field.isMultipleCellValue ?? raw.isMultipleCellValue)) {
    fields[index] = { ...field, isMultipleCellValue: nextMultiple };
  }
  return recordRetypedField(state, id, {
    cellValueType: targetType.cellValueType,
    isMultipleCellValue: nextMultiple,
  });
}

function propagateRollupRetype(
  id: string,
  { target, expression }: RollupNode,
  state: DependencyState
): boolean {
  if (state.converted.has(id) || (!state.text.has(target) && !state.retyped.has(target)))
    return false;
  const targetSnapshot = readEffectiveType(state, target);
  if (!targetSnapshot) return false;
  const targetType = CellValueType.create(targetSnapshot.cellValueType);
  if (targetType.isErr()) return false;
  if (!isRollupFunctionSupportedForCellValueType(expression.toString(), targetType.value)) {
    return convertField(state, id);
  }
  const inferred = expression.getParsedValueType({
    cellValueType: targetType.value,
    isMultipleCellValue: targetSnapshot.isMultipleCellValue
      ? CellValueMultiplicity.multiple()
      : CellValueMultiplicity.single(),
  });
  if (inferred.isErr()) return false;
  const { raw, fields, index } = state.entries.get(id)!;
  const field = fields[index];
  const cellValueType = inferred.value.cellValueType.toString();
  const isMultipleCellValue = inferred.value.isMultipleCellValue.toBoolean();
  const prev = readEffectiveType(state, id);
  if (prev?.cellValueType === cellValueType && prev.isMultipleCellValue === isMultipleCellValue) {
    return false;
  }
  const options = stripIncompatibleDisplayOptions(
    field,
    field.cellValueType ?? raw.cellValueType,
    cellValueType
  );
  fields[index] = { ...field, options, cellValueType, isMultipleCellValue };
  return recordRetypedField(state, id, { cellValueType, isMultipleCellValue });
}

function propagateFormulaRetype(
  id: string,
  { expression, refs }: FormulaNode,
  state: DependencyState
): boolean {
  if (state.converted.has(id)) return false;
  const { raw, fields, index } = state.entries.get(id)!;
  if (!raw.cellValueType || !refs.some((ref) => state.text.has(ref) || state.retyped.has(ref)))
    return false;
  const types = resolveInputValueTypes(refs, fields, state);
  if (!types) return false;
  const inferred = expression.getParsedValueType(types);
  if (inferred.isErr()) return false;
  const cellValueType = inferred.value.cellValueType.toString();
  const isMultipleCellValue = inferred.value.isMultipleCellValue.toBoolean();
  const prev = readEffectiveType(state, id);
  if (prev?.cellValueType === cellValueType && prev.isMultipleCellValue === isMultipleCellValue) {
    return false;
  }
  const field = fields[index];
  const options = stripIncompatibleDisplayOptions(
    field,
    field.cellValueType ?? raw.cellValueType,
    cellValueType
  );
  fields[index] = { ...field, options, cellValueType, isMultipleCellValue };
  return recordRetypedField(state, id, { cellValueType, isMultipleCellValue });
}

function addGraphEdge(dependents: Map<string, string[]>, upstream: string, downstream: string) {
  const children = dependents.get(upstream);
  if (children) children.push(downstream);
  else dependents.set(upstream, [downstream]);
}

function collectFieldInputs(
  id: string,
  fields: NormalizedDotTeaField[],
  state: DependencyState
): Set<string> {
  const inputs = new Set<string>();
  if (state.converted.has(id)) return inputs;
  for (const ref of state.formulas.get(id)?.refs ?? []) {
    if (state.entries.get(ref)?.fields === fields) inputs.add(ref);
  }
  const target = state.lookups.get(id) ?? state.rollups.get(id)?.target;
  if (target && state.entries.has(target)) inputs.add(target);
  for (const { lhs, rhs } of state.conditions.get(id) ?? []) {
    if (state.entries.has(lhs)) inputs.add(lhs);
    if (rhs && state.entries.has(rhs)) inputs.add(rhs);
  }
  return inputs;
}

function buildDependencyGraph(state: DependencyState) {
  const dependents = new Map<string, string[]>();
  const unsettled = new Map<string, number>();
  const ready: string[] = [];
  for (const [id, { fields }] of state.entries) {
    const inputs = collectFieldInputs(id, fields, state);
    for (const input of inputs) addGraphEdge(dependents, input, id);
    if (inputs.size) unsettled.set(id, inputs.size);
    else ready.push(id);
  }
  return { dependents, unsettled, ready };
}

function propagateNodeRetype(id: string, state: DependencyState): boolean {
  const lookupTarget = state.lookups.get(id);
  if (lookupTarget) return propagateLookupRetype(id, lookupTarget, state);
  const rollupNode = state.rollups.get(id);
  if (rollupNode) return propagateRollupRetype(id, rollupNode, state);
  const formula = state.formulas.get(id);
  return formula ? propagateFormulaRetype(id, formula, state) : false;
}

function hasFieldPredicateMismatch(id: string, state: DependencyState): boolean {
  for (const { lhs, rhs } of state.conditions.get(id) ?? []) {
    const touched =
      state.text.has(lhs) ||
      state.text.has(rhs!) ||
      state.retyped.has(lhs) ||
      state.retyped.has(rhs!);
    if (rhs && touched && isStringComparable(state, lhs) !== isStringComparable(state, rhs)) {
      return true;
    }
  }
  return false;
}

// A predicate can change its consumer's type, just like a lookup or formula input.
// Settle all of those edges before letting a dependent compare its operands.
function settleFieldTypes(state: DependencyState) {
  const { dependents, unsettled, ready } = buildDependencyGraph(state);
  for (const id of ready) {
    if (!state.converted.has(id)) {
      if (hasFieldPredicateMismatch(id, state)) convertField(state, id);
      else propagateNodeRetype(id, state);
      flushPendingSubscribers(state);
    }
    for (const child of dependents.get(id) ?? []) {
      const count = unsettled.get(child)! - 1;
      if (count === 0) ready.push(child);
      else unsettled.set(child, count);
    }
  }
  return ready.length === state.entries.size;
}

function isConvertedTextField(raw: DotTeaFieldInput): boolean {
  return Boolean(
    raw.exportedAsText || raw.type !== 'singleLineText' || raw.isLookup || raw.isConditionalLookup
  );
}

function addTextField(
  state: DependencyState,
  id: string,
  raw: DotTeaFieldInput,
  onlyFromConvertedFields: boolean
) {
  const converted = isConvertedTextField(raw);
  if (!converted && onlyFromConvertedFields) return;
  state.text.add(id);
  if (converted) state.converted.add(id);
  state.pending.push(id);
}

function collectEntries(
  tables: readonly DotTeaTableInput[],
  fieldsByTable: NormalizedDotTeaField[][],
  state: DependencyState,
  onlyFromConvertedFields: boolean
) {
  for (const [t, table] of tables.entries()) {
    const fields = fieldsByTable[t];
    for (const [index, raw] of table.fields.entries()) {
      if (!raw.id) continue;
      state.entries.set(raw.id, { raw, fields, index });
      if (fields[index].type === 'singleLineText') {
        addTextField(state, raw.id, raw, onlyFromConvertedFields);
      }
    }
  }
}

function isStringComparable(state: DependencyState, id: string): boolean {
  if (state.text.has(id)) return true;
  const retyped = state.effectiveTypes.get(id);
  if (retyped) return retyped.cellValueType === 'string';
  const raw = state.entries.get(id)?.raw;
  return (
    raw?.cellValueType === 'string' &&
    !['link', 'user', 'createdBy', 'lastModifiedBy', 'attachment'].includes(raw.type)
  );
}

function isEffectiveString(state: DependencyState, id: string): boolean {
  return state.text.has(id) || state.effectiveTypes.get(id)?.cellValueType === 'string';
}

function isInvalidTextPredicate(operator: unknown, value: unknown, rhs?: string): boolean {
  if (!textConditionOperatorSchema.safeParse(operator).success) return true;
  if (operator === 'isEmpty' || operator === 'isNotEmpty') return false;
  if (value == null) return true;
  return !rhs && typeof value !== 'string';
}

function extractFieldConditionFilter(field: NormalizedDotTeaField): unknown {
  if (field.type === 'lookup') return field.options?.filter;
  if (field.type === 'rollup') return field.config?.filter;
  if (field.type !== 'conditionalLookup' && field.type !== 'conditionalRollup') return undefined;
  const config = field.type === 'conditionalLookup' ? field.options : field.config;
  const condition = config?.condition;
  return condition && typeof condition === 'object' && 'filter' in condition
    ? condition.filter
    : undefined;
}

function registerConditionSubscribers(
  state: DependencyState,
  id: string,
  field: NormalizedDotTeaField,
  convert: () => void
) {
  const filter = extractFieldConditionFilter(field);
  if (!filter) return;
  const terms = predicates(filter);
  state.conditions.set(id, terms);
  for (const { lhs, rhs, operator, value } of terms) {
    const check = () => {
      if (isEffectiveString(state, lhs) && isInvalidTextPredicate(operator, value, rhs)) {
        convert();
      }
    };
    subscribeTo(state.conditionSubscribers, lhs, check);
    if (rhs) subscribeTo(state.conditionSubscribers, rhs, check);
  }
}

function registerFormulaSubscribers(
  state: DependencyState,
  id: string,
  field: NormalizedDotTeaField,
  fields: NormalizedDotTeaField[],
  convert: () => void
) {
  const parsed = FormulaExpression.create(field.options?.expression);
  if (parsed.isErr()) return;
  const refs = parsed.value.getReferencedIdentifiers();
  if (refs.isErr()) return;
  state.formulas.set(id, { expression: parsed.value, refs: refs.value });
  for (const ref of refs.value) {
    if (state.entries.get(ref)?.fields === fields) {
      subscribeTo(state.subscribers, ref, () => {
        if (state.converted.has(ref)) convert();
      });
    }
  }
}

function registerLookupSubscribers(
  state: DependencyState,
  id: string,
  raw: DotTeaFieldInput,
  field: NormalizedDotTeaField,
  convert: () => void
) {
  const target = field.options?.lookupFieldId;
  if (typeof target !== 'string') return;
  state.lookups.set(id, target);
  subscribeTo(state.subscribers, target, () => {
    if (state.converted.has(target) || raw.type !== 'singleLineText') convert();
  });
}

function registerRollupSubscribers(
  state: DependencyState,
  id: string,
  field: NormalizedDotTeaField,
  convert: () => void
) {
  const target = field.config?.lookupFieldId;
  if (typeof target !== 'string') return;
  const parsed = RollupExpression.create(field.options?.expression);
  if (parsed.isOk()) state.rollups.set(id, { target, expression: parsed.value });
  subscribeTo(state.subscribers, target, () => {
    if (state.converted.has(target)) convert();
  });
}

function registerFieldSubscribers(state: DependencyState) {
  for (const [id, { raw, fields, index }] of state.entries) {
    const field = fields[index];
    const convert = () => convertField(state, id);
    if (field.type === 'lookup' || field.type === 'conditionalLookup') {
      registerLookupSubscribers(state, id, raw, field, convert);
    } else if (field.type === 'rollup' || field.type === 'conditionalRollup') {
      registerRollupSubscribers(state, id, field, convert);
    } else if (field.type === 'formula') {
      registerFormulaSubscribers(state, id, field, fields, convert);
    }
    registerConditionSubscribers(state, id, field, convert);
  }
}

function flushSubscriberMap(
  ids: readonly string[],
  cursor: number,
  notify: (id: string) => void
): number {
  while (cursor < ids.length) notify(ids[cursor++]);
  return cursor;
}

function flushPendingSubscribers(state: DependencyState) {
  while (
    state.pendingCursor < state.pending.length ||
    state.conditionCursor < state.conditionPending.length
  ) {
    state.pendingCursor = flushSubscriberMap(state.pending, state.pendingCursor, (id) => {
      for (const check of state.subscribers.get(id) ?? []) check();
      for (const check of state.conditionSubscribers.get(id) ?? []) check();
    });
    state.conditionCursor = flushSubscriberMap(
      state.conditionPending,
      state.conditionCursor,
      (id) => {
        for (const check of state.conditionSubscribers.get(id) ?? []) check();
      }
    );
  }
}

/**
 * Resolve archive dependencies once, draining structural conversions before comparing field operands.
 *
 * With `onlyFromConvertedFields`, only fields converted to text start the walk: a text field the
 * source already had is taken as consistent with the fields computed from it, as in a copy of a
 * live base, whose other fields already compute as they are.
 */
export function normalizeImportedFieldDependencies(
  tables: readonly DotTeaTableInput[],
  fieldsByTable: NormalizedDotTeaField[][],
  { onlyFromConvertedFields = false }: { onlyFromConvertedFields?: boolean } = {}
) {
  const state: DependencyState = {
    entries: new Map(),
    subscribers: new Map(),
    conditionSubscribers: new Map(),
    text: new Set(),
    converted: new Set(),
    pending: [],
    conditionPending: [],
    pendingCursor: 0,
    conditionCursor: 0,
    conditions: new Map(),
    formulas: new Map(),
    lookups: new Map(),
    rollups: new Map(),
    retyped: new Set(),
    effectiveTypes: new Map(),
  };
  collectEntries(tables, fieldsByTable, state, onlyFromConvertedFields);
  registerFieldSubscribers(state);
  flushPendingSubscribers(state);
  // A structural conversion may break a cycle in a partially disconnected archive.
  // Rebuild only if the dependency walk left nodes behind and a new conversion occurred.
  for (;;) {
    const before = state.converted.size;
    if (settleFieldTypes(state) || state.converted.size === before) break;
  }
}
