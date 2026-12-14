import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';

import { makePhysicalTableSql, quoteIdentifier } from './helpers';
import type { UnknownPostgresDatabase } from './types';

export const COMPUTED_INDEX_LOCK_NAMESPACE = 'teable.table_query_ops.computed_index';

export type ComputedIndexSpec = {
  readonly schema: string;
  readonly tableName: string;
  readonly keys: ReadonlyArray<string>;
  readonly keyMode?: 'utc_day';
  readonly include: ReadonlyArray<string>;
  readonly notNull: ReadonlyArray<string>;
};

// A B-tree tuple must fit on a page with two peers. Reserve 64 bytes per tuple
// for page overhead, tuple header, null bitmap and heap TID. Average column
// widths and TOAST compression cannot bound future writes.
export async function inspectComputedIndexTarget(
  db: Kysely<UnknownPostgresDatabase>,
  spec: ComputedIndexSpec
) {
  const columns = [...new Set([...spec.keys, ...spec.include])];
  const { rows } = await sql<{
    oid: string;
    pageSize: number;
    name: string;
    width: number | null;
    timestampTz: boolean;
  }>`
    SELECT c.oid::text AS oid, pg_catalog.current_setting('block_size')::int AS "pageSize",
      a.attname AS name, a.atttypid = 'pg_catalog.timestamptz'::regtype AS "timestampTz",
      CASE WHEN a.attlen > 0 THEN a.attlen
        WHEN a.atttypid IN ('pg_catalog.varchar'::regtype, 'pg_catalog.bpchar'::regtype)
          AND a.atttypmod > 4 THEN 4 + 4 * (a.atttypmod - 4)
      END AS width
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = ${spec.schema} AND c.relname = ${spec.tableName}
      AND c.relkind = 'r' AND c.relpersistence = 'p'
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = ANY(${columns}::text[])
  `.execute(db);
  if (!rows.length || rows.length !== columns.length) return undefined;
  const { oid, pageSize } = rows[0];
  const attributes = new Map(rows.map((row) => [row.name, row]));
  // IndexTupleData also has a 13-bit size field on large-block installations.
  let remaining = Math.min(Math.floor(pageSize / 3), 0x1fff) - 64;
  const fits = (column: string, utcDay = false) => {
    const attribute = attributes.get(column);
    if (!attribute || (utcDay && !attribute.timestampTz)) return false;
    const width = utcDay ? 4 : attribute.width;
    if (width == null) return false;
    remaining -= Math.ceil(width / 8) * 8;
    return remaining >= 0;
  };
  if (!spec.keys.every((key) => fits(key, spec.keyMode === 'utc_day'))) {
    return { oid, spec: undefined };
  }
  // An incomplete covering set still needs a heap visit. Re-plan the smaller
  // key-only index instead of storing unused payload on every write.
  const covered = spec.include.every((column) => fits(column));
  return { oid, spec: covered ? spec : { ...spec, include: [] } };
}

const validateIdentifier = (value: string, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 63 ||
    value.includes('\0')
  ) {
    throw new Error(`Computed index ${label} must be a non-empty identifier`);
  }
  return value;
};

const validateSpec = (spec: ComputedIndexSpec): ComputedIndexSpec => {
  validateIdentifier(spec.schema, 'schema');
  validateIdentifier(spec.tableName, 'table');
  if (spec.keys.length === 0) throw new Error('Computed index requires at least one key');
  if (spec.keys.length + spec.include.length > 32) {
    throw new Error('Computed index cannot contain more than 32 key and included columns');
  }
  for (const [label, names] of [
    ['key', spec.keys],
    ['included column', spec.include],
    ['not-null column', spec.notNull],
  ] as const) {
    for (const name of names) validateIdentifier(name, label);
    if (new Set(names).size !== names.length) {
      throw new Error(`Computed index ${label} names must be unique`);
    }
  }
  const keys = new Set(spec.keys);
  if (!spec.keyMode && spec.include.some((column) => keys.has(column))) {
    throw new Error('Computed index key and included columns must be disjoint');
  }
  if (spec.notNull.some((column) => !keys.has(column))) {
    throw new Error('Computed index predicate columns must be key columns');
  }
  return spec;
};

export type ConfirmedComputedIndexPayload = {
  readonly trigger: 'admin_index';
  readonly executionMode: 'manual';
  readonly confirmed: true;
  readonly confirmationKey: string;
  readonly computedFieldId: string;
  readonly computedFieldVersion: number;
  readonly taskId: string;
  readonly computedIndex: ComputedIndexSpec;
};

const computedIndexPayloadSchema = z.object({
  trigger: z.literal('admin_index'),
  executionMode: z.literal('manual'),
  confirmed: z.literal(true),
  confirmationKey: z.string().min(1),
  computedFieldId: z.string().min(1),
  computedFieldVersion: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  computedIndex: z.strictObject({
    schema: z.string(),
    tableName: z.string(),
    keys: z.array(z.string()).max(32),
    keyMode: z.literal('utc_day').optional(),
    include: z.array(z.string()).max(32),
    notNull: z.array(z.string()).max(32),
  }),
});

export const parseComputedIndexPayload = (
  value: unknown
): ConfirmedComputedIndexPayload | undefined => {
  const parsed = computedIndexPayloadSchema.safeParse(value);
  if (!parsed.success) return undefined;
  try {
    validateSpec(parsed.data.computedIndex);
    return parsed.data;
  } catch {
    return undefined;
  }
};
export const computedIndexName = (tableId: string, spec: ComputedIndexSpec): string => {
  validateIdentifier(tableId, 'table id');
  validateSpec(spec);
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        tableId,
        schema: spec.schema,
        tableName: spec.tableName,
        keys: spec.keys,
        keyMode: spec.keyMode,
        include: spec.include,
        notNull: spec.notNull,
      })
    )
    .digest('hex')
    .slice(0, 24);
  return `tqops_computed_${digest}`;
};

export const computedIndexDdl = (
  tableId: string,
  spec: ComputedIndexSpec,
  hypothetical: boolean
): string => {
  validateSpec(spec);
  const indexName = computedIndexName(tableId, spec);
  // Only the expression emitted by the computed lookup compiler is admitted.
  // Never interpolate an expression from a request or a persisted task.
  const keys = spec.keys
    .map((key) =>
      spec.keyMode === 'utc_day'
        ? `((${quoteIdentifier(key)} AT TIME ZONE 'utc')::date)`
        : quoteIdentifier(key)
    )
    .join(', ');
  const include = spec.include.length
    ? ` INCLUDE (${spec.include.map(quoteIdentifier).join(', ')})`
    : '';
  const predicate = spec.notNull.length
    ? ` WHERE ${spec.notNull.map((column) => `${quoteIdentifier(column)} IS NOT NULL`).join(' AND ')}`
    : '';
  return `${hypothetical ? 'CREATE INDEX' : 'CREATE INDEX CONCURRENTLY'} ${quoteIdentifier(indexName)} ON ${makePhysicalTableSql(spec.schema, spec.tableName)} (${keys})${include}${predicate}`;
};
