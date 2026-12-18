import {
  analyzeFormulaIndexability,
  type DomainError,
  FieldId,
  FieldType,
  type FormulaField,
  type Table,
} from '@teable/v2-core';
import { type Result } from 'neverthrow';

import {
  TableQueryShapeFactory,
  type TableQueryAggregationShape,
  type TableQueryExecutionShape,
  type TableQueryFormulaAccessPathShape,
  type TableQueryOperatorFamily,
  type TableQueryOrderFieldShape,
  type TableQueryRelationShape,
  type TableQueryShape,
} from './domain';

export type QueryConfigShapeInput = {
  readonly table: Table;
  readonly filter?: unknown;
  readonly sort?: unknown;
  readonly group?: unknown;
  readonly storedRecordOrder?: boolean;
  readonly relationShape?: TableQueryRelationShape;
  readonly executionShape?: TableQueryExecutionShape;
};

export type ParsedFilterLeaf = {
  readonly fieldId: string;
  readonly operator: string;
  readonly isFieldReference?: boolean;
  readonly hostFieldId?: string;
};

export type ParsedFilterStats = {
  readonly conditionCount: number;
  readonly andDepth: number;
  readonly orDepth: number;
  readonly leaves: ReadonlyArray<ParsedFilterLeaf>;
};

export const buildQueryConfigShape = (
  input: QueryConfigShapeInput
): Result<TableQueryShape | undefined, DomainError> => {
  const filterStats = parseFilterStats(input.filter);
  const sortFields = parseSortFields(input.sort, 'sort', input.storedRecordOrder);
  const groupFields = parseGroupFields(input.group, input.storedRecordOrder);

  if (!filterStats && sortFields.length === 0 && groupFields.length === 0) {
    return input.relationShape
      ? buildShape(input.table, undefined, [], input.relationShape, input.executionShape)
      : TableQueryShapeFactory.fromQuery({
          table: input.table,
          queryKind: 'recordList',
          executionShape: input.executionShape ?? {
            durationMs: 0,
            timedOut: false,
            resultCountBucket: 'none',
          },
        }).map(() => undefined);
  }

  return buildShape(
    input.table,
    filterStats,
    [...sortFields, ...groupFields],
    input.relationShape,
    input.executionShape
  );
};

export const buildShape = (
  table: Table,
  filterStats: ParsedFilterStats | undefined,
  orderFields: ReadonlyArray<TableQueryOrderFieldShape>,
  relationShape: TableQueryRelationShape | undefined,
  executionShape: TableQueryExecutionShape | undefined
): Result<TableQueryShape, DomainError> => {
  const fieldsById = new Map(table.getFields().map((field) => [field.id().toString(), field]));
  const whereFields = (filterStats?.leaves ?? [])
    .filter((leaf) => fieldsById.has(leaf.fieldId))
    .map((leaf) => {
      const fieldId = FieldId.create(leaf.fieldId);
      if (fieldId.isErr()) return undefined;
      const field = fieldsById.get(leaf.fieldId);
      const formula = field?.type().equals(FieldType.formula())
        ? buildFormulaAccessPathShape(field as FormulaField)
        : undefined;
      const formulaSourceFieldId =
        formula?.sourceKind === 'formula_source' && formula.referencedFieldIds.length === 1
          ? formula.referencedFieldIds[0]
          : undefined;
      const effectiveFieldId = formulaSourceFieldId
        ? FieldId.create(formulaSourceFieldId)
        : fieldId;
      if (effectiveFieldId.isErr()) return undefined;
      const operatorFamily = toFormulaAwareOperatorFamily(
        toOperatorFamily(leaf.operator, leaf.isFieldReference),
        formula
      );
      return {
        fieldId: effectiveFieldId.value,
        operatorFamily,
        ...(formula
          ? {
              sourceKind:
                formula.sourceKind === 'formula_source'
                  ? 'formula_source'
                  : formula.sourceKind === 'formula_expression'
                    ? 'formula_expression'
                    : 'formula_result',
            }
          : {}),
        ...(formula ? { formula } : {}),
      };
    })
    .filter(
      (
        field
      ): field is {
        fieldId: FieldId;
        operatorFamily: TableQueryOperatorFamily;
        sourceKind?: 'direct_field' | 'formula_result' | 'formula_source' | 'formula_expression';
        formula?: TableQueryFormulaAccessPathShape;
      } => Boolean(field)
    );
  const orderBy = orderFields.flatMap((field) => {
    const fieldId = field.fieldId && fieldsById.get(field.fieldId)?.id();
    if (!fieldId) return [];
    return [{ fieldId, direction: field.direction, nulls: field.nulls, source: field.source }];
  });

  const aggregationShape = orderBy.some((field) => field.source === 'group')
    ? ({
        groupFieldCount: orderBy.filter((field) => field.source === 'group').length,
        metricCount: 0,
        hasFilter: Boolean(filterStats),
      } satisfies TableQueryAggregationShape)
    : undefined;

  return TableQueryShapeFactory.fromQuery({
    table,
    queryKind: relationShape
      ? 'relation'
      : filterStats
        ? 'filter'
        : orderBy.some((field) => field.source === 'group')
          ? 'group'
          : 'sort',
    whereShape: filterStats
      ? {
          conditionCount: filterStats.conditionCount,
          andDepth: filterStats.andDepth,
          orDepth: filterStats.orDepth,
          fields: whereFields,
        }
      : undefined,
    orderBy,
    aggregationShape,
    relationShape,
    executionShape: executionShape ?? {
      durationMs: 0,
      timedOut: false,
      resultCountBucket: 'none',
    },
  });
};

export const parseFilterStats = (
  value: unknown,
  selfRelation = false
): ParsedFilterStats | undefined => {
  const root = parseJsonObject(value);
  if (!root) return undefined;
  const leaves: ParsedFilterLeaf[] = [];

  const walk = (
    node: unknown,
    depth: { readonly andDepth: number; readonly orDepth: number }
  ): { readonly andDepth: number; readonly orDepth: number } => {
    if (!node || typeof node !== 'object') return depth;
    const item = node as Record<string, unknown>;
    const leaf = parseFilterLeaf(item, selfRelation);
    if (leaf) {
      leaves.push(leaf);
      return depth;
    }
    if (!Array.isArray(item.filterSet)) return depth;
    const conjunction = item.conjunction === 'or' ? 'or' : 'and';
    const nextDepth = {
      andDepth: conjunction === 'and' ? depth.andDepth + 1 : depth.andDepth,
      orDepth: conjunction === 'or' ? depth.orDepth + 1 : depth.orDepth,
    };
    return item.filterSet.reduce(
      (maxDepth, child) => {
        const childDepth = walk(child, nextDepth);
        return {
          andDepth: Math.max(maxDepth.andDepth, childDepth.andDepth),
          orDepth: Math.max(maxDepth.orDepth, childDepth.orDepth),
        };
      },
      { andDepth: nextDepth.andDepth, orDepth: nextDepth.orDepth }
    );
  };

  const depth = walk(root, { andDepth: 0, orDepth: 0 });
  return leaves.length
    ? {
        conditionCount: leaves.length,
        andDepth: depth.andDepth,
        orDepth: depth.orDepth,
        leaves,
      }
    : undefined;
};

const parseFilterLeaf = (
  item: Record<string, unknown>,
  selfRelation: boolean
): ParsedFilterLeaf | undefined => {
  const { fieldId, operator } = item;
  if (typeof fieldId !== 'string' || typeof operator !== 'string') return undefined;
  // FieldCondition swaps only explicit references on a self-table lookup.
  const reference = conditionalReference(item);
  const swap = selfRelation && reference !== undefined;
  return {
    fieldId: swap ? reference : fieldId,
    hostFieldId: swap ? fieldId : reference,
    operator,
    isFieldReference: item.isSymbol === true || containsFieldReference(item.value),
  };
};

// The record builders apply V1 null ordering only to nullable keys.
export const recordOrderNulls = (
  direction: 'asc' | 'desc',
  systemColumn?: string
): 'first' | 'last' | undefined => {
  if (systemColumn === '__id' || systemColumn === '__auto_number' || systemColumn === '__version') {
    return undefined;
  }
  return direction === 'asc' ? 'first' : 'last';
};

const parseOrderFields = (
  items: ReadonlyArray<unknown>,
  source: 'sort' | 'group',
  storedRecordOrder: boolean
): ReadonlyArray<TableQueryOrderFieldShape> => {
  const fields: TableQueryOrderFieldShape[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.fieldId !== 'string') continue;
    const direction = entry.order === 'desc' ? 'desc' : 'asc';
    const explicit = entry.nulls === 'first' || entry.nulls === 'last' ? entry.nulls : undefined;
    const nulls = storedRecordOrder ? recordOrderNulls(direction) : explicit;
    fields.push({ fieldId: entry.fieldId, direction, nulls, source });
  }
  return fields;
};

export const parseSortFields = (
  value: unknown,
  source: 'sort',
  storedRecordOrder = false
): ReadonlyArray<TableQueryOrderFieldShape> => {
  const root = parseJsonObject(value);
  if (!root) return [];
  const sortObjects = Array.isArray(root.sortObjs) ? root.sortObjs : [root];
  return parseOrderFields(sortObjects, source, storedRecordOrder);
};

export const parseGroupFields = (
  value: unknown,
  storedRecordOrder = false
): ReadonlyArray<TableQueryOrderFieldShape> =>
  parseOrderFields(parseJsonArray(value) ?? [], 'group', storedRecordOrder);

const parseJsonObject = (value: unknown): Record<string, unknown> | undefined => {
  if (!value) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const parseJsonArray = (value: unknown): unknown[] | undefined => {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const conditionalReference = (item: Record<string, unknown>): string | undefined => {
  const value = item.value;
  if (item.isSymbol === true && typeof value === 'string') return value;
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
  return undefined;
};

const containsFieldReference = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsFieldReference);
  const record = value as Record<string, unknown>;
  return (
    typeof record.fieldId === 'string' ||
    typeof record.field === 'string' ||
    Object.values(record).some(containsFieldReference)
  );
};

const buildFormulaAccessPathShape = (
  field: FormulaField
): TableQueryFormulaAccessPathShape | undefined => {
  const analysis = analyzeFormulaIndexability(field.expression());
  if (analysis.isErr()) {
    return {
      formulaFieldId: field.id().toString(),
      referencedFieldIds: [],
      functionNames: [],
      stable: false,
      sourceKind: 'formula_result',
      operatorFamilies: [],
      candidateIndexes: [],
      skippedReasons: ['formula_parse_failed'],
      expressionIndexable: false,
      expressionIndexSkippedReasons: ['formula_parse_failed'],
      sqlTranslatable: false,
    };
  }
  return {
    formulaFieldId: field.id().toString(),
    referencedFieldIds: analysis.value.referencedFieldIds,
    functionNames: analysis.value.functions.map((item) => item.name),
    stable: analysis.value.stable,
    sourceKind: analysis.value.sourceKind,
    operatorFamilies: analysis.value.operatorFamilies,
    candidateIndexes: analysis.value.candidateIndexes,
    skippedReasons: analysis.value.skippedReasons,
    expressionIndexable: analysis.value.expressionIndexable,
    expressionIndexSkippedReasons: analysis.value.expressionIndexSkippedReasons,
    ...(analysis.value.predicatePushdown
      ? {
          predicatePushdown: {
            supported: analysis.value.predicatePushdown.supported,
            operatorFamilies: analysis.value.predicatePushdown.operatorFamilies,
            sourceFunctionNames: analysis.value.predicatePushdown.sourceFunctionNames,
            skippedReasons: analysis.value.predicatePushdown.skippedReasons,
          },
        }
      : {}),
    sqlTranslatable: analysis.value.stable,
  };
};

const toFormulaAwareOperatorFamily = (
  operatorFamily: TableQueryOperatorFamily,
  formula: TableQueryFormulaAccessPathShape | undefined
): TableQueryOperatorFamily => {
  if (!formula || operatorFamily === 'unknown' || operatorFamily === 'empty') return operatorFamily;
  if (!formula.stable || formula.sourceKind !== 'formula_source') return 'formula_result';
  const predicateFamilies = formula.predicatePushdown?.supported
    ? formula.predicatePushdown.operatorFamilies
    : [];
  if (predicateFamilies.includes('text_contains')) return 'text_contains';
  if (predicateFamilies.includes('text_prefix')) return 'text_prefix';
  if (predicateFamilies.includes('equality')) return 'equality';
  if (predicateFamilies.includes('range')) return 'range';
  if (formula.operatorFamilies.includes('text_contains')) return 'text_contains';
  if (formula.operatorFamilies.includes('text_prefix')) return 'text_prefix';
  if (operatorFamily === 'equality' || operatorFamily === 'range') return operatorFamily;
  return 'formula_result';
};

export const toOperatorFamily = (
  operator: string,
  isFieldReference: boolean | undefined
): TableQueryOperatorFamily => {
  switch (operator) {
    case 'contains':
    case 'LIKE':
      return 'text_contains';
    case 'startsWith':
    case 'starts_with':
    case 'STARTS_WITH':
      return 'text_prefix';
    case 'isGreater':
    case 'isGreaterEqual':
    case 'isLess':
    case 'isLessEqual':
    case 'isBefore':
    case 'isAfter':
    case 'isOnOrBefore':
    case 'isOnOrAfter':
    case '>':
    case '>=':
    case '<':
    case '<=':
      return 'range';
    case 'isEmpty':
    case 'isNotEmpty':
      return 'empty';
    case 'hasAnyOf':
    case 'hasAllOf':
    case 'isAnyOf':
      return 'selection';
    case 'is':
    case '=':
    case 'eq':
      // Only field-reference equality constrains a join key.
      return isFieldReference ? 'link' : 'equality';
    default:
      return 'unknown';
  }
};
