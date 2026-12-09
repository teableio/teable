import { createHash } from 'node:crypto';
import type { TableQueryPublishedPlan, TableQueryShapeInput } from '@teable/v2-table-query-ops';
import { sql, type Kysely } from 'kysely';

type PublishedShape = Pick<TableQueryShapeInput, 'publishedQuery' | 'whereShape' | 'orderShape'>;

type IndexKey = {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
  readonly nulls: 'first' | 'last';
};

type IndexRequirement = {
  readonly keys: readonly IndexKey[];
  readonly equalityKeyCount: number;
};

type RelationIndexKey = {
  readonly relation_identity: string;
  readonly index_name: string | null;
  readonly column_name: string | null;
  readonly default_semantics: boolean | null;
  readonly is_desc: boolean | null;
  readonly nulls_first: boolean | null;
};

export type PublishedQueryRelationIndexes = {
  readonly relationIdentity: string;
  readonly indexes: ReadonlyMap<string, readonly RelationIndexKey[]>;
};

export async function readPublishedQueryRelationIndexes<DB>(
  db: Kysely<DB>,
  schema: string,
  tableName: string
): Promise<PublishedQueryRelationIndexes | undefined> {
  const result = await sql<RelationIndexKey>`
    SELECT pg_catalog.json_build_array(pg_catalog.current_database(),
        pg_catalog.inet_server_addr()::text, pg_catalog.inet_server_port(),
        t.oid::text, n.nspname, t.relname)::text AS relation_identity,
      idx.relname AS index_name, a.attname AS column_name,
      opc.opcdefault AND keys.key_collation = a.attcollation AS default_semantics,
      (keys.key_flags & 1) = 1 AS is_desc, (keys.key_flags & 2) = 2 AS nulls_first
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    LEFT JOIN pg_catalog.pg_index i ON i.indrelid = t.oid AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indpred IS NULL
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_class idx JOIN pg_catalog.pg_am am ON am.oid = idx.relam
        WHERE idx.oid = i.indexrelid AND am.amname = 'btree'
      )
    LEFT JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    LEFT JOIN LATERAL unnest(
      i.indkey::smallint[], i.indoption::smallint[], i.indclass::oid[], i.indcollation::oid[]
    ) WITH ORDINALITY AS keys(attnum, key_flags, opclass, key_collation, ord)
      ON keys.ord <= i.indnkeyatts
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = keys.attnum
    LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = keys.opclass
    WHERE n.nspname = ${schema} AND t.relname = ${tableName} AND t.relkind = 'r'
      AND NOT t.relrowsecurity
    ORDER BY i.indexrelid, keys.ord
  `.execute(db);
  const first = result.rows[0];
  if (!first) return;
  const indexes = new Map<string, RelationIndexKey[]>();
  for (const row of result.rows) {
    if (!row.index_name) continue;
    const keys = indexes.get(row.index_name);
    if (keys) keys.push(row);
    else indexes.set(row.index_name, [row]);
  }
  return { relationIdentity: first.relation_identity, indexes };
}

function hasIndexableScope(shape: PublishedShape): boolean {
  return (
    shape.publishedQuery?.indexable === true &&
    shape.publishedQuery.executionScope === 'unrestricted'
  );
}

function resolvePredicateKeys(
  columnsByFieldId: ReadonlyMap<string, string | null>,
  where: PublishedShape['whereShape']
) {
  if (where?.orDepth) return;
  const equalities = new Set<string>();
  const ranges = new Set<string>();
  for (const field of where?.fields ?? []) {
    const column = columnsByFieldId.get(field.fieldId);
    if (!column || field.sourceKind !== 'direct_field') return;
    if (field.operatorFamily === 'equality') equalities.add(column);
    else if (field.operatorFamily === 'range') ranges.add(column);
    else return;
  }
  for (const column of equalities) ranges.delete(column);
  return { equalities, ranges };
}

function resolveOrderKeys(
  columnsByFieldId: ReadonlyMap<string, string | null>,
  sorts: PublishedShape['orderShape'],
  equalities: ReadonlySet<string>
): IndexKey[] | undefined {
  const order: IndexKey[] = [];
  const orderedColumns = new Set(equalities);
  for (const field of sorts?.fields ?? []) {
    const column = field.fieldId ? columnsByFieldId.get(field.fieldId) : field.systemColumn;
    if (
      !column ||
      (field.source !== 'sort' && !(column === '__id' && field.source === 'tieBreaker'))
    )
      return;
    if (orderedColumns.has(column)) continue;
    if (!field.nulls) return;
    order.push({ column, direction: field.direction, nulls: field.nulls });
    orderedColumns.add(column);
  }
  if (!orderedColumns.has('__id')) order.push({ column: '__id', direction: 'asc', nulls: 'last' });
  return order;
}

function indexRequirement(
  columnsByFieldId: ReadonlyMap<string, string | null>,
  shape: PublishedShape
): IndexRequirement | undefined {
  const predicates = resolvePredicateKeys(columnsByFieldId, shape.whereShape);
  if (!predicates) return;
  const { equalities, ranges } = predicates;
  const order = resolveOrderKeys(columnsByFieldId, shape.orderShape, equalities);
  if (!order) return;
  // A range can bound a B-tree scan only if earlier keys are equality-constrained.
  // An incompatible range and order do not have one provable covering prefix.
  if (ranges.size > 1 || (ranges.size === 1 && !ranges.has(order[0]?.column ?? ''))) return;
  const keys = [
    ...Array.from(equalities)
      .sort()
      .map((column): IndexKey => ({ column, direction: 'asc', nulls: 'last' })),
    ...order,
  ];
  return keys.length <= 32 ? { keys, equalityKeyCount: equalities.size } : undefined;
}

function candidateSignature(
  inventory: PublishedQueryRelationIndexes,
  requirement: IndexRequirement
) {
  return createHash('sha256')
    .update(JSON.stringify([inventory.relationIdentity, requirement.keys]))
    .digest('hex');
}

export async function inspectMatchingPublishedQueryIndexes<DB>(
  db: Kysely<DB>,
  schema: string,
  tableName: string,
  columnsByFieldId: ReadonlyMap<string, string | null>,
  shape: PublishedShape
): Promise<{ matchingIndexNames: readonly string[]; candidateSignature: string } | undefined> {
  if (!hasIndexableScope(shape)) return;
  const requirement = indexRequirement(columnsByFieldId, shape);
  if (!requirement) return;
  const inventory = await readPublishedQueryRelationIndexes(db, schema, tableName);
  if (!inventory) return;
  return {
    matchingIndexNames: matchingIndexes(inventory, requirement),
    candidateSignature: candidateSignature(inventory, requirement),
  };
}

function matchingIndexes(
  inventory: PublishedQueryRelationIndexes,
  requirement: IndexRequirement
): string[] {
  const matches: string[] = [];
  for (const [name, keys] of inventory.indexes) {
    if (covers(keys, requirement)) matches.push(name);
  }
  return matches;
}

export function inspectPublishedQueryEvidence(
  inventory: PublishedQueryRelationIndexes | undefined,
  columnsByFieldId: ReadonlyMap<string, string | null>,
  shape: PublishedShape,
  plan?: TableQueryPublishedPlan
): {
  readonly indexCoverage: 'covered' | 'uncovered' | 'unknown' | 'ineligible';
  readonly indexKeys?: readonly IndexKey[];
  readonly candidateSignature?: string;
  readonly selectivity?: {
    readonly estimatedRows: number;
    readonly estimatedRelationRows: number;
    readonly estimatedFraction: number;
  };
  readonly planEvidence?: TableQueryPublishedPlan;
} {
  return {
    ...inspectPublishedQueryCoverage(inventory, columnsByFieldId, shape),
    ...summarizePublishedQueryPlan(shape, plan),
  };
}

function inspectPublishedQueryCoverage(
  inventory: PublishedQueryRelationIndexes | undefined,
  columnsByFieldId: ReadonlyMap<string, string | null>,
  shape: PublishedShape
) {
  if (!hasIndexableScope(shape)) return { indexCoverage: 'ineligible' } as const;
  const missingColumn =
    shape.whereShape?.fields.some(({ fieldId }) => !columnsByFieldId.get(fieldId)) ||
    shape.orderShape?.fields.some(({ fieldId }) => fieldId && !columnsByFieldId.get(fieldId));
  if (missingColumn) return { indexCoverage: 'unknown' } as const;
  const requirement = indexRequirement(columnsByFieldId, shape);
  if (!requirement) return { indexCoverage: 'ineligible' } as const;
  if (!inventory) return { indexCoverage: 'unknown' } as const;
  const covered = matchingIndexes(inventory, requirement).length > 0;
  return {
    indexCoverage: covered ? 'covered' : 'uncovered',
    indexKeys: requirement.keys,
    candidateSignature: candidateSignature(inventory, requirement),
  } as const;
}

export function summarizePublishedQueryPlan(shape: PublishedShape, plan?: TableQueryPublishedPlan) {
  const planEvidence = plan?.scope === shape.publishedQuery?.executionScope ? plan : undefined;
  const estimatedRows = planEvidence?.estimatedRows;
  const estimatedRelationRows = planEvidence?.estimatedRelationRows;
  const selectivity =
    estimatedRows !== undefined && estimatedRelationRows && estimatedRows <= estimatedRelationRows
      ? {
          estimatedRows,
          estimatedRelationRows,
          estimatedFraction: estimatedRows / estimatedRelationRows,
        }
      : undefined;
  return {
    ...(selectivity ? { selectivity } : {}),
    ...(planEvidence ? { planEvidence } : {}),
  };
}

function covers(index: readonly RelationIndexKey[], requirement: IndexRequirement): boolean {
  const { keys, equalityKeyCount } = requirement;
  if (index.length < keys.length) return false;
  const equalityColumns = new Set(keys.slice(0, equalityKeyCount).map(({ column }) => column));
  let forward = true;
  let backward = true;
  for (let offset = 0; offset < keys.length; offset++) {
    const actual = index[offset];
    const expected = keys[offset];
    if (!actual?.default_semantics || !actual.column_name || !expected) return false;
    if (offset < equalityKeyCount) {
      if (!equalityColumns.delete(actual.column_name)) return false;
      continue;
    }
    if (actual.column_name !== expected.column) return false;
    const directionMatches = actual.is_desc === (expected.direction === 'desc');
    const nullsMatch = actual.nulls_first === (expected.nulls === 'first');
    forward &&= directionMatches && nullsMatch;
    backward &&= !directionMatches && !nullsMatch;
  }
  return forward || backward;
}
