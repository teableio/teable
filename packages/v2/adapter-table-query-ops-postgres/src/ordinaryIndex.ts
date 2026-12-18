import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { makePhysicalTableSql, quoteIdentifier } from './helpers';
import type { UnknownPostgresDatabase } from './types';

type IndexField = {
  readonly fieldDbName?: string;
  readonly direction?: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
};

type IndexKey = IndexField & { readonly fieldDbName: string };
type IndexKind = 'btree' | 'gin_trgm';

const nullsFirst = (field: IndexField) =>
  field.nulls === undefined ? field.direction === 'desc' : field.nulls === 'first';

// pg_index.indoption encodes DESC in bit 0 and NULLS FIRST in bit 1.
const orderFlags = (field: IndexField) =>
  (field.direction === 'desc' ? 1 : 0) + (nullsFirst(field) ? 2 : 0);

export const ordinaryIndexName = (
  tableId: string,
  kind: string,
  fields: readonly IndexField[]
): string => {
  const keys = fields.map((field) => [field.fieldDbName, orderFlags(field)]);
  const digest = createHash('sha256')
    .update(JSON.stringify([tableId, kind, keys]))
    .digest('hex')
    .slice(0, 24);
  return `tqops_ordinary_${digest}`;
};

const isIndexKey = (field: IndexField): field is IndexKey =>
  typeof field?.fieldDbName === 'string' &&
  field.fieldDbName.length > 0 &&
  (field.direction === undefined || field.direction === 'asc' || field.direction === 'desc') &&
  (field.nulls === undefined || field.nulls === 'first' || field.nulls === 'last');

const isIndexKeyList = (keys: unknown): keys is readonly IndexKey[] =>
  Array.isArray(keys) && keys.length > 0 && keys.every(isIndexKey);

export const readOrdinaryIndex = (payload: unknown) => {
  if (!payload || typeof payload !== 'object') return;
  const { indexKind, fieldId, fieldDbName, direction, nulls, fields } = payload as IndexField & {
    readonly fieldId?: string;
    readonly indexKind?: IndexKind;
    readonly fields?: unknown;
  };
  if (indexKind !== 'btree' && indexKind !== 'gin_trgm') return;
  const keys = fields === undefined ? [{ fieldId, fieldDbName, direction, nulls }] : fields;
  if (!isIndexKeyList(keys)) return;
  if (indexKind === 'gin_trgm' && (keys.length !== 1 || keys[0]?.direction || keys[0]?.nulls)) {
    return;
  }
  return { indexKind, fieldId, fieldDbName, fields: keys } as const;
};

const indexFieldSql = (field: IndexKey, kind: IndexKind) => {
  const column = quoteIdentifier(field.fieldDbName);
  if (kind === 'gin_trgm') return `${column} gin_trgm_ops`;
  const direction = field.direction === 'desc' ? 'DESC' : 'ASC';
  return `${column} ${direction} NULLS ${nullsFirst(field) ? 'FIRST' : 'LAST'}`;
};

export const createAndVerifyOrdinaryIndex = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: { schema: string; tableName: string },
  indexName: string,
  kind: IndexKind,
  fields: readonly IndexKey[]
): Promise<boolean> => {
  if (kind === 'gin_trgm') await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`.execute(db);
  const method = kind === 'gin_trgm' ? 'gin' : 'btree';
  const table = makePhysicalTableSql(physical.schema, physical.tableName);
  const keys = fields.map((field) => indexFieldSql(field, kind)).join(', ');
  await sql
    .raw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${table} USING ${method} (${keys})`
    )
    .execute(db);

  // IF NOT EXISTS can skip any relation with this name, even on another table.
  const { rows } = await sql<{ column_name: string; flags: number }>`
    SELECT a.attname AS column_name, k.flags
    FROM pg_catalog.pg_class idx
    JOIN pg_catalog.pg_namespace n ON n.oid = idx.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = idx.relam
    JOIN pg_catalog.pg_index i ON i.indexrelid = idx.oid
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid AND t.relnamespace = n.oid
    CROSS JOIN LATERAL unnest(i.indkey::smallint[], i.indoption::smallint[],
      i.indclass::oid[], i.indcollation::oid[]) WITH ORDINALITY
      AS k(attnum, flags, opclass_id, collation_id, ord)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
    JOIN pg_catalog.pg_opclass opc ON opc.oid = k.opclass_id
    WHERE n.nspname = ${physical.schema} AND t.relname = ${physical.tableName}
      AND idx.relname = ${indexName} AND idx.relkind = 'i' AND am.amname = ${method}
      AND i.indisvalid AND i.indisready AND i.indislive
      AND NOT i.indisunique AND NOT i.indisexclusion
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnatts = i.indnkeyatts AND i.indnkeyatts = ${fields.length}
      AND k.collation_id = a.attcollation AND opc.opcmethod = am.oid
      AND CASE WHEN am.amname = 'btree' THEN opc.opcdefault
        ELSE opc.opcname = 'gin_trgm_ops' AND opc.opcnamespace = (
          SELECT extnamespace FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'
        ) END
    ORDER BY k.ord
  `.execute(db);
  return (
    rows.length === fields.length &&
    fields.every((field, position) => {
      const row = rows[position];
      return row?.column_name === field.fieldDbName && row.flags === orderFlags(field);
    })
  );
};
