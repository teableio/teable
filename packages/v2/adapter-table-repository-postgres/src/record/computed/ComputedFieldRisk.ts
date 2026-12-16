import {
  ConditionalLookupField,
  FormulaField,
  type ConditionalRollupField,
  type Field,
  type FieldCondition,
  type IFilterItemDTO,
  type Table,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';

import { resolveTableSql } from '../../shared/sqlIdentifiers';
import { computedScheduleTimestamp } from './pause/ComputedUpdatePauseRegistry';

export type ComputationRiskReason =
  | 'largeSelfLookup'
  | 'formulaKey'
  | 'sortedRange'
  | 'missingIndex'
  | 'frequentWrites'
  | 'deepDependency'
  | 'dependencyCycle'
  | 'largeBackfill';

type ComputationRiskLevel = 'medium' | 'high' | 'critical';

export type FieldComputationRisk = {
  reasons: ComputationRiskReason[];
  rowCount?: number;
  strategy: 'bounded' | 'standard';
  impact?: {
    level: ComputationRiskLevel;
    execution: 'sync' | 'background' | 'blocked';
    recalculationRows?: number;
    affectedTables?: number;
    downstreamFields?: number;
    durationMs?: { min: number; max: number };
  };
};

export const LARGE_CONDITIONAL_TABLE_ROWS = 1000;
const BUSY_CONDITIONAL_TABLE_ROWS = 250;
const LARGE_SELF_MATCH_ROWS = 100_000;
const LARGE_BACKFILL_ROWS = 10_000;
export const CRITICAL_BACKFILL_ROWS = 100_000;
const RECENT_HISTORY_LIMIT = 128;
const FREQUENT_WRITE_RUNS = 10;
const DEEP_DEPENDENCY_EDGES = 6;
const MAX_DEPENDENCY_FIELDS = 256;
const RANGE_OPERATORS = [
  'isGreater',
  'isGreaterEqual',
  'isLess',
  'isLessEqual',
  'isBefore',
  'isAfter',
  'isOnOrBefore',
  'isOnOrAfter',
];

export function computationRiskLevel(risk: FieldComputationRisk): ComputationRiskLevel {
  if ((risk.rowCount ?? 0) >= CRITICAL_BACKFILL_ROWS || risk.reasons.includes('dependencyCycle'))
    return 'critical';
  return risk.reasons.length === 1 && risk.reasons[0] === 'largeBackfill' ? 'medium' : 'high';
}

export const isFieldRiskCandidate = (type: string): boolean =>
  ['formula', 'lookup', 'rollup', 'conditionalLookup', 'conditionalRollup'].includes(type);

type ConditionalReference = {
  tableId: string;
  fieldId: string;
  condition: FieldCondition;
};

const conditionalReference = (field: Field): ConditionalReference | undefined => {
  if (field instanceof ConditionalLookupField) {
    return {
      tableId: field.foreignTableId().toString(),
      fieldId: field.lookupFieldId().toString(),
      condition: field.conditionalLookupOptions().condition(),
    };
  }
  if (field.type().toString() === 'conditionalRollup' && 'config' in field) {
    const rollup = field as ConditionalRollupField;
    return {
      tableId: rollup.foreignTableId().toString(),
      fieldId: rollup.lookupFieldId().toString(),
      condition: rollup.config().condition(),
    };
  }
};

export const conditionalRiskSourceTableId = (field: Field): string | undefined =>
  conditionalReference(field)?.tableId;

const getReferenceId = (item: Pick<IFilterItemDTO, 'isSymbol' | 'value'>) => {
  const { value } = item;
  if (item.isSymbol && typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'type' in value && value.type === 'field') {
    if ('fieldId' in value && typeof value.fieldId === 'string') return value.fieldId;
  }
};

type ConditionalShape = {
  formulaKey: boolean;
  sortedRange: boolean;
  correlated: boolean;
  equalityColumns: string[];
  hostFieldIds: Set<string>;
  sourceFieldIds: Set<string>;
};

// These scalar operands compile to a bare foreign column in field equality.
// A btree on a formula, JSON/array path, or unsupported operator cannot prove coverage.
const scalarEqualityType = (field: Field): string | undefined => {
  const type = field.type().toString();
  if (type === 'singleLineText' || type === 'longText') return 'string';
  if (type === 'number' || type === 'rating') return 'number';
  if (type === 'checkbox') return 'boolean';
};

const conditionShape = (
  condition: FieldCondition,
  hostFields: ReadonlyMap<string, Field>,
  sourceFields: ReadonlyMap<string, Field>,
  self: boolean
): ConditionalShape => {
  const result: ConditionalShape = {
    formulaKey: false,
    sortedRange: false,
    correlated: false,
    equalityColumns: [],
    hostFieldIds: new Set(),
    sourceFieldIds: new Set(),
  };
  const filter = condition.toDto().filter;
  const flatAnd = filter?.conjunction === 'and' && !filter.filterSet.some((f) => 'filterSet' in f);
  const sort = condition.sort();
  const sortField = sort && sourceFields.get(sort.fieldId().toString());
  if (sortField) result.sourceFieldIds.add(sortField.id().toString());
  for (const item of condition.filterItems()) {
    const ref = getReferenceId(item);
    if (!ref) continue;
    // The SQL visitor swaps field-reference operands in self-table conditions.
    const source = sourceFields.get(self ? ref : item.fieldId.toString());
    const host = hostFields.get(self ? item.fieldId.toString() : ref);
    if (!host || !source) continue;
    result.correlated = true;
    result.hostFieldIds.add(host.id().toString());
    result.sourceFieldIds.add(source.id().toString());
    if (host instanceof FormulaField) {
      for (const id of host.expression().getReferencedFieldIds().unwrapOr([])) {
        if (hostFields.has(id.toString())) result.hostFieldIds.add(id.toString());
      }
    }
    if (source instanceof FormulaField) {
      for (const id of source.expression().getReferencedFieldIds().unwrapOr([])) {
        if (sourceFields.has(id.toString())) result.sourceFieldIds.add(id.toString());
      }
    }
    if (RANGE_OPERATORS.includes(item.operator) && sortField) {
      result.sortedRange = true;
    }
    result.formulaKey ||= host instanceof FormulaField || source instanceof FormulaField;
    if (item.operator !== 'is') continue;
    const scalar = scalarEqualityType(source);
    const scalarFormulaHost =
      host instanceof FormulaField &&
      host
        .isMultipleCellValue()
        .map((value) => !value.toBoolean())
        .unwrapOr(false) &&
      host
        .cellValueType()
        .map((value) => value.toString() === scalar)
        .unwrapOr(false);
    if (!flatAnd || !scalar || (scalar !== scalarEqualityType(host) && !scalarFormulaHost))
      continue;
    const key = source
      .dbFieldName()
      .andThen((name) => name.value())
      .unwrapOr(undefined);
    if (key) result.equalityColumns.push(key);
  }
  return result;
};

type FieldGraph = Map<string, { field: Field; tableId: string }>;

// Search only concrete, loaded dependencies. A missing field or cutoff cannot
// establish a cycle. The root replaces its persisted version for convert plans.
const assessDependencyChain = (root: Field, graph: FieldGraph, rootTableId: string) => {
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  let cycle = false;
  let visited = 0;
  let deep = false;
  const visit = (id: string, depth: number): number => {
    if (visiting.has(id)) {
      cycle = true;
      return 0;
    }
    const cached = depths.get(id);
    if (cached !== undefined) {
      deep ||= depth + cached >= DEEP_DEPENDENCY_EDGES;
      return cached;
    }
    const entry = graph.get(id);
    if (!entry || visited >= MAX_DEPENDENCY_FIELDS) return 0;
    deep ||= depth >= DEEP_DEPENDENCY_EDGES;
    visited++;
    visiting.add(id);
    const { field, tableId } = entry;
    const conditional = conditionalReference(field);
    const refs = new Set(
      (field instanceof FormulaField
        ? field.expression().getReferencedFieldIds().unwrapOr([])
        : field.dependencies()
      ).map(String)
    );
    if (conditional) {
      refs.clear();
      refs.add(conditional.fieldId);
      for (const ref of conditional.condition.referencedFieldIds()) refs.add(String(ref));
      const sort = conditional.condition.sort();
      if (sort) refs.add(sort.fieldId().toString());
    }
    let longest = 0;
    for (const ref of refs) {
      const next = graph.get(ref);
      if (!next || (next.tableId !== tableId && next.tableId !== conditional?.tableId)) continue;
      longest = Math.max(longest, 1 + visit(ref, depth + 1));
    }
    visiting.delete(id);
    depths.set(id, longest);
    return longest;
  };
  const rootId = root.id().toString();
  graph.set(rootId, { field: root, tableId: rootTableId });
  visit(rootId, 0);
  return { cycle, deep };
};

export const readFieldRiskIndexCoverage = async (
  db: Kysely<V1TeableDatabase>,
  table: Table,
  columns: readonly string[]
): Promise<boolean | undefined> => {
  const location = table.dbTableName().andThen((name) => name.split({ defaultSchema: 'public' }));
  if (location.isErr() || !columns.length) return undefined;
  const { schema, tableName } = location.value;
  const { rows } = await sql<{ covered: boolean | null; ambiguous: boolean | null }>`
    SELECT
      bool_or(i.indpred IS NULL AND op.opcdefault
        AND i.indcollation[0] = a.attcollation) AS covered,
      bool_or(i.indpred IS NOT NULL OR NOT op.opcdefault
        OR i.indcollation[0] <> a.attcollation) FILTER (WHERE op.oid IS NOT NULL) AS ambiguous
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN LATERAL (
      SELECT pi.*
      FROM pg_index pi
      JOIN pg_class ci ON ci.oid = pi.indexrelid
      JOIN pg_am am ON am.oid = ci.relam
      WHERE pi.indrelid = c.oid AND am.amname IN ('btree', 'hash')
        AND pi.indisvalid AND pi.indisready AND pi.indislive AND NOT pi.indcheckxmin
    ) i ON true
    LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
    LEFT JOIN pg_opclass op ON op.oid = i.indclass[0] AND a.attname IN (${sql.join(columns)})
    WHERE n.nspname = ${schema ?? 'public'} AND c.relname = ${tableName}
    GROUP BY c.oid
  `.execute(db);
  const index = rows[0];
  if (!index) return undefined;
  if (index.covered) return true;
  // A partial index/opclass could serve a narrower predicate than we inspect.
  return index.ambiguous ? undefined : false;
};

/** Catalog reads are independent of table size. */
export const estimateFieldRiskRowCount = async (
  db: Kysely<V1TeableDatabase>,
  table: Table
): Promise<number | undefined> => {
  const location = table.dbTableName().andThen((name) => name.split({ defaultSchema: 'public' }));
  if (location.isErr()) return undefined;
  const { schema, tableName } = location.value;
  const { rows } = await sql<{ estimated_row_count: number | string | null }>`
    SELECT CASE WHEN c.reltuples >= 0 OR s.n_live_tup > 0
        THEN GREATEST(c.reltuples, s.n_live_tup)::float8 END AS estimated_row_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
    WHERE n.nspname = ${schema ?? 'public'} AND c.relname = ${tableName}
      AND c.relkind IN ('r', 'p')
  `.execute(db);
  const row = rows[0];
  if (!row) return undefined;
  const rawEstimate = row.estimated_row_count;
  const estimate = rawEstimate == null ? undefined : Math.ceil(Number(rawEstimate));
  return estimate !== undefined && Number.isSafeInteger(estimate) && estimate >= 0
    ? estimate
    : undefined;
};

/** A count equal to the limit is a lower bound. Newly loaded rows can be absent from catalog estimates. */
export const countFieldRiskRowsUpTo = async (
  db: Kysely<V1TeableDatabase>,
  table: Table,
  limit: number
): Promise<number | undefined> => {
  const location = table.dbTableName().andThen((name) => name.split({ defaultSchema: 'public' }));
  if (location.isErr()) return undefined;
  const { schema, tableName } = location.value;
  const { rows } = await sql<{ row_count: number }>`
    SELECT count(*)::int AS row_count
    FROM (SELECT 1 FROM ${sql.id(schema ?? 'public', tableName)} LIMIT ${limit}) AS bounded_rows
  `.execute(db);
  return rows[0]?.row_count;
};

/** Positive evidence only. History omits writes that never entered the computed queue. */
export const readFrequentFieldWrites = async (
  db: Kysely<V1TeableDatabase>,
  table: Table,
  fieldIds: ReadonlySet<string>
): Promise<boolean> => {
  const history = resolveTableSql(db, 'computed_update_run_history');
  const cutoff = computedScheduleTimestamp(-300_000);
  const { rows } = await sql<{ frequent: boolean }>`
    SELECT count(DISTINCT run_id) >= ${FREQUENT_WRITE_RUNS} AS frequent
    FROM (
      SELECT run_id, seed_table_id, source_changed_at, source_field_ids, seed_record_count, change_type
      FROM ${history}
      WHERE base_id = ${table.baseId().toString()}
        AND completed_at >= ${cutoff}
      ORDER BY completed_at DESC
      LIMIT ${RECENT_HISTORY_LIMIT}
    ) AS recent
    WHERE seed_table_id = ${table.id().toString()} AND run_id <> ''
      AND source_changed_at >= ${cutoff}
      AND seed_record_count > 0
      AND change_type <> 'field-backfill'
      AND source_field_ids && ARRAY[${sql.join([...fieldIds])}]::text[]
  `.execute(db);
  return rows[0]?.frequent === true;
};

export const assessFieldComputationRisk = async (input: {
  table: Table;
  field: Field;
  sourceTable?: Table;
  strategy: FieldComputationRisk['strategy'];
  hybridRowLimit?: number;
  criticalOnly?: boolean;
  estimateRowCount: (table: Table) => Promise<number | undefined>;
  readIndexCoverage: (
    table: Table,
    equalityColumns: readonly string[]
  ) => Promise<boolean | undefined>;
  readFrequentWrites?: (
    table: Table,
    fieldIds: ReadonlySet<string>
  ) => Promise<boolean | undefined>;
}): Promise<FieldComputationRisk | undefined> => {
  const { table, field, strategy, estimateRowCount, readIndexCoverage, readFrequentWrites } = input;
  if (!isFieldRiskCandidate(field.type().toString()) || !field.computed().toBoolean()) return;
  const tableId = table.id().toString();
  const hostFields = new Map(table.getFields().map((item) => [item.id().toString(), item]));
  const graph: FieldGraph = new Map(
    [...hostFields].map(([id, item]) => [id, { field: item, tableId }])
  );
  const conditional = conditionalReference(field);
  const self = conditional?.tableId === tableId;
  const source = self ? table : input.sourceTable;
  const sourceFields =
    source && !self
      ? new Map(source.getFields().map((item) => [item.id().toString(), item]))
      : hostFields;
  if (source && !self) {
    for (const [id, item] of sourceFields)
      graph.set(id, { field: item, tableId: source.id().toString() });
  }
  const { cycle, deep } = assessDependencyChain(field, graph, tableId);
  if (input.criticalOnly && cycle) return { reasons: ['dependencyCycle'], strategy };
  const rowCount = await estimateRowCount(table);
  if (input.criticalOnly) {
    if ((rowCount ?? 0) >= CRITICAL_BACKFILL_ROWS)
      return { reasons: ['largeBackfill'], strategy, rowCount };
    return undefined;
  }
  const shape =
    (rowCount ?? 0) >= BUSY_CONDITIONAL_TABLE_ROWS &&
    conditional &&
    source?.id().toString() === conditional.tableId &&
    sourceFields.has(conditional.fieldId)
      ? conditionShape(conditional.condition, hostFields, sourceFields, self)
      : undefined;

  const reasons: ComputationRiskReason[] = [];
  if (shape?.correlated && source) {
    if (conditional) shape.sourceFieldIds.add(conditional.fieldId);
    const large =
      (rowCount ?? 0) >= LARGE_CONDITIONAL_TABLE_ROWS &&
      (self || ((await estimateRowCount(source)) ?? 0) >= LARGE_CONDITIONAL_TABLE_ROWS);
    const coverage = shape.equalityColumns.length
      ? await readIndexCoverage(source, shape.equalityColumns)
      : undefined;
    const missingIndex = coverage === false;
    const costlyMatch = shape.formulaKey || shape.sortedRange || missingIndex;
    const veryLargeSelfMatch = self && (rowCount ?? 0) >= LARGE_SELF_MATCH_ROWS;
    const busy =
      readFrequentWrites !== undefined &&
      (costlyMatch || large) &&
      (self
        ? await readFrequentWrites(
            source,
            new Set([...shape.hostFieldIds, ...shape.sourceFieldIds])
          )
        : (await readFrequentWrites(source, shape.sourceFieldIds)) ||
          (await readFrequentWrites(table, shape.hostFieldIds)));
    if (veryLargeSelfMatch || (large && costlyMatch) || busy) {
      if (self && large) reasons.push('largeSelfLookup');
      if (shape.formulaKey) reasons.push('formulaKey');
      if (shape.sortedRange) reasons.push('sortedRange');
      if (missingIndex) reasons.push('missingIndex');
      if (busy) reasons.push('frequentWrites');
    }
  }
  if (deep && !cycle && (rowCount ?? 0) >= LARGE_CONDITIONAL_TABLE_ROWS)
    reasons.push('deepDependency');
  if (cycle) reasons.push('dependencyCycle');
  const largeBackfillRows = Math.min(
    input.hybridRowLimit ?? LARGE_BACKFILL_ROWS,
    LARGE_BACKFILL_ROWS
  );
  if (!reasons.length && (rowCount ?? 0) >= largeBackfillRows) reasons.push('largeBackfill');
  return reasons.length > 0
    ? { reasons, strategy, ...(rowCount === undefined ? {} : { rowCount }) }
    : undefined;
};
