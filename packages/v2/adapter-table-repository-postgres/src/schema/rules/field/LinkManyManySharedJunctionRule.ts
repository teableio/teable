import { domainError, type DomainError, type FieldId, type LinkField } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import type { SchemaRuleContext } from '../context/SchemaRuleContext';
import type {
  ISchemaRule,
  SchemaRuleAutoRepairOptions,
  SchemaRuleAutoRepairResult,
  SchemaRuleManualRepairOptions,
  SchemaRuleManualRepairValues,
  SchemaRuleRepairHint,
  SchemaRuleValidationResult,
  TableSchemaStatementBuilder,
} from '../core/ISchemaRule';
import {
  serializeManualRepairSchema,
  withManualRepairFieldMeta,
  withManualRepairFormMeta,
} from '../core/ManualRepairSchema';
import {
  isRelationVisible,
  quoteIdentifier,
  quoteTableIdentifier,
  type TableIdentifier,
} from '../helpers/StatementBuilders';

export const REPOINTED_LINK_STORAGE_CACHE_KEY = 'repointedLinkStorageByFieldId';
export const REPAIRED_MANY_MANY_TABLE_IDS_CACHE_KEY = 'repairedManyManyTableIds';
export const REPAIRED_MANY_MANY_FIELD_IDS_CACHE_KEY = 'repairedManyManyFieldIds';
export const CHECK_EDGE_DIFF_CACHE_KEY = 'manyManyCheckEdgeDiffByPair';
const ACTIVE_LINK_STORAGE_REFS_CACHE_KEY = 'activeLinkStorageRefsBySchema';
const PENDING_BACKFILLS = 'pendingManyManyBackfills';

export type RepointedLinkStorageOverride = {
  readonly fkHostTableName: string;
  readonly selfKeyName: string;
  readonly foreignKeyName: string;
};

export const getRepointedLinkStorageOverrides = (
  sessionCache?: Map<string, unknown>
): Map<string, RepointedLinkStorageOverride> | undefined => {
  const existing = sessionCache?.get(REPOINTED_LINK_STORAGE_CACHE_KEY);
  return existing instanceof Map
    ? (existing as Map<string, RepointedLinkStorageOverride>)
    : undefined;
};

export const getRepairedManyManyTableIds = (
  sessionCache?: Map<string, unknown>
): Set<string> | undefined => {
  const existing = sessionCache?.get(REPAIRED_MANY_MANY_TABLE_IDS_CACHE_KEY);
  return existing instanceof Set ? (existing as Set<string>) : undefined;
};

export const getRepairedManyManyFieldIds = (
  sessionCache?: Map<string, unknown>
): Set<string> | undefined => {
  const existing = sessionCache?.get(REPAIRED_MANY_MANY_FIELD_IDS_CACHE_KEY);
  return existing instanceof Set ? (existing as Set<string>) : undefined;
};

type PendingBackfills = Map<string, { token: string; pairedFieldId: string }>;

const registerBackfill = (
  cache: Map<string, unknown>,
  current: ParsedFieldSide,
  symmetric: ParsedFieldSide,
  markedFieldId: string,
  token: string
) => {
  const pending: PendingBackfills =
    (cache.get(PENDING_BACKFILLS) as PendingBackfills | undefined) ?? new Map();
  pending.set(markedFieldId, {
    token,
    pairedFieldId: current.id === markedFieldId ? symmetric.id : current.id,
  });
  cache.set(PENDING_BACKFILLS, pending);
  const tables = getRepairedManyManyTableIds(cache) ?? new Set<string>();
  const fields = getRepairedManyManyFieldIds(cache) ?? new Set<string>();
  for (const side of [current, symmetric]) {
    tables.add(side.tableId);
    fields.add(side.id);
  }
  cache.set(REPAIRED_MANY_MANY_TABLE_IDS_CACHE_KEY, tables);
  cache.set(REPAIRED_MANY_MANY_FIELD_IDS_CACHE_KEY, fields);
};

/** Acknowledge only the generation whose link values and dependents were committed. */
export const completeManyManyBackfill = async (
  metaDb: Kysely<V1TeableDatabase>,
  cache: Map<string, unknown>,
  seeds: ReadonlyArray<FieldId>
): Promise<void> => {
  const pending = cache.get(PENDING_BACKFILLS) as PendingBackfills | undefined;
  if (!pending?.size) return;
  // A cross-base pair has only one local seed. The planner expands the symmetric link.
  const seeded = new Set(seeds.map((id) => id.toString()));
  const tokens = sql.join(
    [...pending].map(([id, { token, pairedFieldId }]) => {
      if (!seeded.has(id) && !seeded.has(pairedFieldId)) {
        throw new Error('Cannot complete junction backfill without a link seed');
      }
      return sql`(${id}::text, ${token}::text)`;
    })
  );
  await sql`
    UPDATE field AS f
    SET meta = (f.meta::jsonb - 'pendingManyManyBackfill')::text
    FROM (VALUES ${tokens}) AS completed(id, token)
    WHERE f.id = completed.id AND f.deleted_time IS NULL
      AND f.meta::jsonb ->> 'pendingManyManyBackfill' = completed.token
  `.execute(metaDb);
  pending.clear();
};

type RawLinkOptions = {
  relationship?: string;
  foreignTableId?: string;
  symmetricFieldId?: string;
  isOneWay?: boolean;
  fkHostTableName?: string;
  selfKeyName?: string;
  foreignKeyName?: string;
  [key: string]: unknown;
};

type RawFieldMeta = {
  hasOrderColumn?: boolean;
  [key: string]: unknown;
};

type ParsedFieldSide = {
  readonly id: string;
  readonly tableId: string;
  readonly name: string;
  readonly options: RawLinkOptions;
  readonly meta: RawFieldMeta;
  readonly fkHostTableNameRaw: string;
  readonly hostTable: TableIdentifier;
  readonly selfKeyName: string;
  readonly foreignKeyName: string;
  readonly hasOrderColumn: boolean;
};

type PhysicalJunctionInspection = {
  readonly tableExists: boolean;
  readonly hasKeyColumns: boolean;
  readonly hasOrderColumn: boolean;
};

type EdgeDiffSummary = {
  readonly onlyInCurrent: number;
  readonly onlyInSymmetric: number;
  readonly currentCount: number;
  readonly symmetricCount: number;
  readonly orderMismatch: boolean;
};

type InspectedManyManyPair =
  | { readonly state: 'skip' }
  | { readonly state: 'shared' }
  | {
      readonly state: 'pending_backfill';
      readonly current: ParsedFieldSide;
      readonly symmetric: ParsedFieldSide;
      readonly markedFieldId: string;
      readonly token: string;
    }
  | {
      readonly state: 'same_host_key_mismatch';
      readonly current: ParsedFieldSide;
      readonly symmetric: ParsedFieldSide;
    }
  | {
      readonly state: 'split';
      readonly current: ParsedFieldSide;
      readonly symmetric: ParsedFieldSide;
      readonly currentPhysical: PhysicalJunctionInspection;
      readonly symmetricPhysical: PhysicalJunctionInspection;
      readonly diff?: EdgeDiffSummary;
    };

const hasDamagedJunction = (pair: Extract<InspectedManyManyPair, { state: 'split' }>) =>
  (pair.currentPhysical.tableExists && !pair.currentPhysical.hasKeyColumns) ||
  (pair.symmetricPhysical.tableExists && !pair.symmetricPhysical.hasKeyColumns);

type RepairResolution = 'union' | 'keep_current' | 'keep_symmetric';

const parseJsonRecord = <T extends Record<string, unknown>>(value: unknown): T | null => {
  if (!value) {
    return {} as T;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
    } catch {
      return null;
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as T;
  }
  return null;
};

const parseHostTableName = (
  raw: string,
  defaultSchema: string | null | undefined
): TableIdentifier => {
  const sep = raw.indexOf('.');
  if (sep < 0) {
    return {
      schema: defaultSchema ?? 'public',
      tableName: raw,
    };
  }
  return {
    schema: raw.slice(0, sep),
    tableName: raw.slice(sep + 1),
  };
};

const sameTableIdentifier = (left: TableIdentifier, right: TableIdentifier): boolean =>
  (left.schema ?? 'public') === (right.schema ?? 'public') && left.tableName === right.tableName;

const sortTableIdentifiers = (
  tables: ReadonlyArray<TableIdentifier>
): ReadonlyArray<TableIdentifier> => {
  const deduped = new Map<string, TableIdentifier>();
  for (const t of tables) {
    const schema = t.schema ?? 'public';
    const key = `${schema}\0${t.tableName}`;
    if (!deduped.has(key)) {
      deduped.set(key, { schema, tableName: t.tableName });
    }
  }
  return [...deduped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
};

const computeJunctionEdgeDiff = async (
  db: Kysely<V1TeableDatabase>,
  current: ParsedFieldSide,
  symmetric: ParsedFieldSide,
  currentPhysical: PhysicalJunctionInspection,
  symmetricPhysical: PhysicalJunctionInspection
): Promise<EdgeDiffSummary> => {
  const currentTableSql = sql.raw(quoteTableIdentifier(current.hostTable));
  const symmetricTableSql = sql.raw(quoteTableIdentifier(symmetric.hostTable));
  const curSelfSql = sql.raw(quoteIdentifier(current.selfKeyName));
  const curForeignSql = sql.raw(quoteIdentifier(current.foreignKeyName));
  const symForeignSql = sql.raw(quoteIdentifier(symmetric.foreignKeyName));
  const symSelfSql = sql.raw(quoteIdentifier(symmetric.selfKeyName));
  // Compare positions per record, not raw order values. Ties use insertion order on both sides.
  const forwardOrder = sql.raw(current.hasOrderColumn ? 'ord, __id' : '__id');
  const reverseOrder = sql.raw(symmetric.hasOrderColumn ? 'ord, __id' : '__id');
  const currentOrder = sql.raw(
    currentPhysical.hasOrderColumn ? '__order' : 'NULL::double precision'
  );
  const symmetricOrder = sql.raw(
    symmetricPhysical.hasOrderColumn ? '__order' : 'NULL::double precision'
  );

  const result = await sql<{
    only_in_current: string | number | bigint;
    only_in_symmetric: string | number | bigint;
    current_count: string | number | bigint;
    symmetric_count: string | number | bigint;
    order_mismatch: boolean;
  }>`
    WITH current_pairs AS (
      SELECT DISTINCT ON (${curSelfSql}, ${curForeignSql})
        ${curSelfSql} AS src, ${curForeignSql} AS dst, __id, ${currentOrder} AS ord
      FROM ${currentTableSql}
      WHERE ${curSelfSql} IS NOT NULL AND ${curForeignSql} IS NOT NULL
      ORDER BY ${curSelfSql}, ${curForeignSql}, __id
    ), symmetric_pairs AS (
      SELECT DISTINCT ON (${symForeignSql}, ${symSelfSql})
        ${symForeignSql} AS src, ${symSelfSql} AS dst, __id, ${symmetricOrder} AS ord
      FROM ${symmetricTableSql}
      WHERE ${symForeignSql} IS NOT NULL AND ${symSelfSql} IS NOT NULL
      ORDER BY ${symForeignSql}, ${symSelfSql}, __id
    ), current_edges AS (
      SELECT src, dst,
        row_number() OVER (PARTITION BY src ORDER BY ${forwardOrder}) AS forward_pos,
        row_number() OVER (PARTITION BY dst ORDER BY ${reverseOrder}) AS reverse_pos
      FROM current_pairs
    ), symmetric_edges AS (
      SELECT src, dst,
        row_number() OVER (PARTITION BY src ORDER BY ${forwardOrder}) AS forward_pos,
        row_number() OVER (PARTITION BY dst ORDER BY ${reverseOrder}) AS reverse_pos
      FROM symmetric_pairs
    )
    SELECT
      count(*) FILTER (WHERE s.src IS NULL) AS only_in_current,
      count(*) FILTER (WHERE c.src IS NULL) AS only_in_symmetric,
      count(c.src) AS current_count,
      count(s.src) AS symmetric_count,
      coalesce(bool_or(c.forward_pos <> s.forward_pos OR c.reverse_pos <> s.reverse_pos), false)
        AS order_mismatch
    FROM current_edges c
    FULL OUTER JOIN symmetric_edges s
      ON c.src = s.src AND c.dst = s.dst
  `.execute(db);

  const row = result.rows[0];
  return {
    onlyInCurrent: Number(row?.only_in_current ?? 0),
    onlyInSymmetric: Number(row?.only_in_symmetric ?? 0),
    currentCount: Number(row?.current_count ?? 0),
    symmetricCount: Number(row?.symmetric_count ?? 0),
    orderMismatch: row?.order_mismatch === true,
  };
};

const buildUnionSql = (params: {
  keepSide: ParsedFieldSide;
  dropSide: ParsedFieldSide;
  keepHasOrderColumn: boolean;
  dropHasOrderColumn: boolean;
  keepSourceTable?: TableIdentifier;
  keepForeignTable?: TableIdentifier;
}) => {
  const keepTable = quoteTableIdentifier(params.keepSide.hostTable);
  const dropTable = quoteTableIdentifier(params.dropSide.hostTable);
  const keepSelfCol = quoteIdentifier(params.keepSide.selfKeyName);
  const keepForeignCol = quoteIdentifier(params.keepSide.foreignKeyName);
  const dropMappedSelfCol = quoteIdentifier(params.dropSide.foreignKeyName);
  const dropMappedForeignCol = quoteIdentifier(params.dropSide.selfKeyName);

  const includeOrder = params.keepHasOrderColumn;
  const insertCols = includeOrder
    ? `${keepSelfCol}, ${keepForeignCol}, ${quoteIdentifier('__order')}`
    : `${keepSelfCol}, ${keepForeignCol}`;

  const orderSelect = includeOrder
    ? params.dropHasOrderColumn
      ? `, min(d.${quoteIdentifier('__order')}) AS ${quoteIdentifier('__order')}`
      : `, NULL::double precision AS ${quoteIdentifier('__order')}`
    : '';

  const filters: string[] = [
    `d.${dropMappedSelfCol} IS NOT NULL`,
    `d.${dropMappedForeignCol} IS NOT NULL`,
  ];
  if (params.keepSourceTable) {
    filters.push(
      `EXISTS (SELECT 1 FROM ${quoteTableIdentifier(params.keepSourceTable)} AS src_tbl WHERE src_tbl.${quoteIdentifier('__id')} = d.${dropMappedSelfCol})`
    );
  }
  if (params.keepForeignTable) {
    filters.push(
      `EXISTS (SELECT 1 FROM ${quoteTableIdentifier(params.keepForeignTable)} AS dst_tbl WHERE dst_tbl.${quoteIdentifier('__id')} = d.${dropMappedForeignCol})`
    );
  }
  filters.push(
    `NOT EXISTS (SELECT 1 FROM ${keepTable} AS k WHERE k.${keepSelfCol} = d.${dropMappedSelfCol} AND k.${keepForeignCol} = d.${dropMappedForeignCol})`
  );

  const missing = `FROM ${dropTable} AS d WHERE ${filters.join(' AND ')}`;
  return {
    insert: [
      `INSERT INTO ${keepTable} (${insertCols})`,
      `SELECT d.${dropMappedSelfCol}, d.${dropMappedForeignCol}${orderSelect}`,
      missing,
      `GROUP BY d.${dropMappedSelfCol}, d.${dropMappedForeignCol}`,
    ].join(' '),
    hasMissing: `SELECT EXISTS (SELECT 1 ${missing}) AS missing`,
  };
};

const hasOtherActiveLinkReferencesToTable = async (
  metaDb: Kysely<V1TeableDatabase>,
  dropSide: ParsedFieldSide,
  defaultSchema: string | null | undefined
): Promise<boolean> => {
  const targetPattern = `%${dropSide.hostTable.tableName}%`;
  const rows = await sql<{ id: string; options: unknown }>`
    SELECT id, options
    FROM field
    WHERE deleted_time IS NULL
      AND type = 'link'
      AND (is_lookup IS NULL OR is_lookup = false)
      AND id <> ${dropSide.id}
      AND options IS NOT NULL
      AND options LIKE ${targetPattern}
  `.execute(metaDb);

  for (const row of rows.rows) {
    const parsed = parseJsonRecord<RawLinkOptions>(row.options);
    if (
      !parsed ||
      typeof parsed.fkHostTableName !== 'string' ||
      parsed.fkHostTableName.length === 0
    ) {
      continue;
    }
    const candidateHost = parseHostTableName(parsed.fkHostTableName, defaultSchema);
    if (sameTableIdentifier(candidateHost, dropSide.hostTable)) {
      return true;
    }
  }
  return false;
};

const buildMetadataSwitch = async (
  metaDb: Kysely<V1TeableDatabase>,
  fieldId: string,
  optionsJson: string
) => {
  const colCheck = await sql<{ attname: string }>`
    SELECT attname
    FROM pg_attribute
    WHERE attrelid = to_regclass('field')
      AND attname IN ('version', 'last_modified_time')
      AND attnum > 0
      AND NOT attisdropped
  `.execute(metaDb);
  const fieldCols = new Set(colCheck.rows.map((r) => r.attname));

  const setFragments = [
    sql`options = ${optionsJson}`,
    // Empty link metadata means insertion order. Adding a key alone would default it to ordered.
    sql`meta = ((CASE WHEN meta IS NULL OR meta::jsonb IN ('null'::jsonb, '{}'::jsonb)
      THEN '{"hasOrderColumn":false}'::jsonb ELSE meta::jsonb END)
      || jsonb_build_object('pendingManyManyBackfill', gen_random_uuid()::text))::text`,
  ];
  if (fieldCols.has('version')) {
    setFragments.push(sql`version = coalesce(version, 0) + 1`);
  }
  if (fieldCols.has('last_modified_time')) {
    setFragments.push(sql`last_modified_time = NOW()`);
  }

  return sql<{ token: string }>`
    UPDATE field
    SET ${sql.join(setFragments, sql`, `)}
    WHERE id = ${fieldId}
      AND deleted_time IS NULL
    RETURNING meta::jsonb ->> 'pendingManyManyBackfill' AS token
  `;
};

const ensureCanonicalIndexes = async (
  trx: Kysely<V1TeableDatabase>,
  keepSide: ParsedFieldSide,
  dropTableStillReferenced: boolean
): Promise<void> => {
  const keepSchema = keepSide.hostTable.schema ?? 'public';
  const keepTableSql = quoteTableIdentifier(keepSide.hostTable);
  const keyCols = [keepSide.selfKeyName, keepSide.foreignKeyName];

  for (const col of keyCols) {
    const indexName = `index_${col}`;
    await sql
      .raw(
        `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${keepTableSql} (${quoteIdentifier(col)})`
      )
      .execute(trx);

    if (!dropTableStillReferenced) {
      continue;
    }

    const ownerCheck = await sql<{ tablename: string }>`
      SELECT tablename
      FROM pg_indexes
      WHERE schemaname = ${keepSchema}
        AND indexname = ${indexName}
      LIMIT 1
    `.execute(trx);
    const ownerTable = ownerCheck.rows[0]?.tablename;
    if (ownerTable && ownerTable !== keepSide.hostTable.tableName) {
      const fallbackIndexName = `${indexName}_k`.slice(0, 63);
      await sql
        .raw(
          `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(fallbackIndexName)} ON ${keepTableSql} (${quoteIdentifier(col)})`
        )
        .execute(trx);
    }
  }
};

/**
 * Schema rule validating that two-way many-to-many Link fields share one physical
 * junction table with reciprocal key columns.
 *
 * Pre-PR #4803 V2 `.tea` imports created two separate junction tables
 * (`junction_<A>_<B>` and `junction_<B>_<A>`), causing forward edits and reverse
 * computed reads to diverge silently.
 */
export class LinkManyManySharedJunctionRule implements ISchemaRule {
  readonly id: string;
  readonly description: string;
  readonly dependencies: ReadonlyArray<string>;
  readonly required = true;

  private readonly manualRepairSchema = withManualRepairFormMeta(
    z.object({
      resolution: withManualRepairFieldMeta(z.enum(['union', 'keep_current', 'keep_symmetric']), {
        widget: 'select',
        title: {
          fallback: 'Merge strategy',
        },
        description: {
          fallback:
            'Choose how to reconcile the split junction tables before converging metadata and dropping the redundant table.',
        },
        options: {
          union: {
            value: 'union',
            label: {
              fallback: 'Merge both junction tables (union into canonical junction)',
            },
          },
          keep_current: {
            value: 'keep_current',
            label: {
              fallback: 'Keep current field junction and switch paired field to it',
            },
          },
          keep_symmetric: {
            value: 'keep_symmetric',
            label: {
              fallback: 'Keep paired field junction and switch current field to it',
            },
          },
        },
      }).default('union'),
    }),
    {
      title: {
        fallback: 'Reconcile split many-to-many junction tables',
      },
      description: {
        fallback:
          'This two-way many-to-many link uses two separate junction tables with mismatched or missing rows. Choose which edge set to keep before converging to one shared junction table.',
      },
      submitLabel: {
        fallback: 'Apply manual repair',
      },
    }
  );

  private constructor(
    private readonly field: LinkField,
    private readonly symmetricFieldId: string
  ) {
    this.id = `many_many_shared_junction:${field.id().toString()}`;
    this.dependencies = [`symmetric_field:${field.id().toString()}`];
    this.description = `Shared junction storage for two-way many-to-many link "${field.name().toString()}"`;
  }

  static forField(field: LinkField): LinkManyManySharedJunctionRule | undefined {
    if (field.isOneWay() || field.relationship().toString() !== 'manyMany') {
      return undefined;
    }

    const symmetricFieldId = field.symmetricFieldId();
    if (!symmetricFieldId) {
      return undefined;
    }

    return new LinkManyManySharedJunctionRule(field, symmetricFieldId.toString());
  }

  /**
   * Validation/repair-only rule; normal table/field creation and deletion never emit DDL here.
   */
  up(_ctx: SchemaRuleContext): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return ok([]);
  }

  down(_ctx: SchemaRuleContext): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return ok([]);
  }

  async isValid(ctx: SchemaRuleContext): Promise<Result<SchemaRuleValidationResult, DomainError>> {
    const inspectedResult = await this.inspectPair(ctx);
    if (inspectedResult.isErr()) {
      return err(inspectedResult.error);
    }

    const inspected = inspectedResult.value;
    if (inspected.state === 'skip' || inspected.state === 'shared') {
      return ok({ valid: true });
    }

    if (inspected.state === 'pending_backfill') {
      const pending = ctx.sessionCache?.get(PENDING_BACKFILLS) as PendingBackfills | undefined;
      if (pending?.get(inspected.markedFieldId)?.token === inspected.token) {
        // The current repair stream has already scheduled this generation for backfill.
        return ok({ valid: true });
      }
      const message = 'Junction storage is shared but link and dependent values need backfill.';
      return ok({
        valid: false,
        missing: [message],
        missingItems: [{ code: 'many_many_backfill_pending', message: { fallback: message } }],
      });
    }

    if (inspected.state === 'same_host_key_mismatch') {
      const msg =
        `Link "${inspected.current.name}" (${inspected.current.id}) and paired link "${inspected.symmetric.name}" (${inspected.symmetric.id}) ` +
        `share "${inspected.current.fkHostTableNameRaw}" but do not have reciprocal key columns ` +
        `(${inspected.current.selfKeyName}/${inspected.current.foreignKeyName} vs ${inspected.symmetric.selfKeyName}/${inspected.symmetric.foreignKeyName}).`;
      return ok({
        valid: false,
        missing: [msg],
        missingItems: [
          {
            code: 'many_many_shared_junction_key_mismatch',
            message: {
              fallback: `The shared junction key configuration for "${inspected.current.name}" does not match its paired link.`,
            },
            description: {
              fallback: msg,
            },
          },
        ],
      });
    }

    const { current, symmetric, currentPhysical, symmetricPhysical, diff } = inspected;
    const currentHost = quoteTableIdentifier(current.hostTable);
    const symmetricHost = quoteTableIdentifier(symmetric.hostTable);

    if (hasDamagedJunction(inspected)) {
      const message = `An existing split junction for "${current.name}" is missing required columns. Inspect ${currentHost} and ${symmetricHost} before repair.`;
      return ok({
        valid: false,
        missing: [message],
        missingItems: [
          { code: 'many_many_split_junction_missing_columns', message: { fallback: message } },
        ],
      });
    }

    if (diff) {
      if (diff.onlyInCurrent === 0 && diff.onlyInSymmetric === 0) {
        if (diff.orderMismatch) {
          const message = `The two junctions for "${current.name}" contain the same links in different orders. Choose which order to keep.`;
          return ok({
            valid: false,
            missing: [message],
            missingItems: [
              { code: 'many_many_split_junction_order_mismatch', message: { fallback: message } },
            ],
          });
        }
        const msg =
          `Two-way many-to-many links "${current.name}" (${current.id}) and "${symmetric.name}" (${symmetric.id}) ` +
          `point to separate junction tables (${currentHost} vs ${symmetricHost}) with identical edge sets (${diff.currentCount} links).`;
        return ok({
          valid: false,
          missing: [msg],
          missingItems: [
            {
              code: 'many_many_split_junction_identical',
              message: {
                fallback: `Link "${current.name}" uses a separate junction table from "${symmetric.name}" (${diff.currentCount} matching links).`,
              },
              description: {
                fallback: msg,
              },
            },
          ],
        });
      }

      const msg =
        `Two-way many-to-many links "${current.name}" (${current.id}) and "${symmetric.name}" (${symmetric.id}) ` +
        `point to separate diverged junction tables (${currentHost}: ${diff.currentCount} links, ${diff.onlyInCurrent} only here; ` +
        `${symmetricHost}: ${diff.symmetricCount} links, ${diff.onlyInSymmetric} only there).`;
      return ok({
        valid: false,
        missing: [msg],
        missingItems: [
          {
            code: 'many_many_split_junction_diverged',
            message: {
              fallback: `Split junction tables for "${current.name}" ↔ "${symmetric.name}" have diverged (${diff.onlyInCurrent} current-only, ${diff.onlyInSymmetric} paired-only).`,
            },
            description: {
              fallback: msg,
            },
          },
        ],
      });
    }

    if (
      (currentPhysical.tableExists && currentPhysical.hasKeyColumns) ||
      (symmetricPhysical.tableExists && symmetricPhysical.hasKeyColumns)
    ) {
      const survivingSide =
        currentPhysical.tableExists && currentPhysical.hasKeyColumns ? currentHost : symmetricHost;
      const missingSide =
        currentPhysical.tableExists && currentPhysical.hasKeyColumns ? symmetricHost : currentHost;
      const msg =
        `Two-way many-to-many links "${current.name}" and "${symmetric.name}" point to separate junction tables, ` +
        `and ${missingSide} is missing while ${survivingSide} exists.`;
      return ok({
        valid: false,
        missing: [msg],
        missingItems: [
          {
            code: 'many_many_split_junction_missing_table',
            message: {
              fallback: `Split junction tables for "${current.name}" ↔ "${symmetric.name}" have one missing table (${missingSide}).`,
            },
            description: {
              fallback: msg,
            },
          },
        ],
      });
    }

    const msg =
      `Two-way many-to-many links "${current.name}" and "${symmetric.name}" point to separate junction tables ` +
      `(${currentHost} vs ${symmetricHost}), and neither physical table has usable columns.`;
    return ok({
      valid: false,
      missing: [msg],
      missingItems: [
        {
          code: 'many_many_split_junction_both_missing',
          message: {
            fallback: `Neither split junction table exists for "${current.name}" ↔ "${symmetric.name}".`,
          },
          description: {
            fallback: msg,
          },
        },
      ],
    });
  }

  getRepairHint(
    _ctx: SchemaRuleContext,
    validation: SchemaRuleValidationResult
  ): Result<SchemaRuleRepairHint | undefined, DomainError> {
    const code = validation.missingItems?.[0]?.code;

    if (code === 'many_many_backfill_pending') {
      return ok({
        available: true,
        mode: 'auto',
        reason: { fallback: 'Retry the interrupted link and dependent field backfill.' },
      });
    }

    if (code === 'many_many_split_junction_identical') {
      return ok({
        available: true,
        mode: 'auto',
        reason: {
          fallback: `Automatic repair will converge "${this.field.name().toString()}" and its paired link to one shared canonical junction table.`,
        },
        description: {
          fallback:
            'Both split junction tables contain the exact same link pairs. Repair locks both junction tables, verifies the edge sets remain identical, switches the paired metadata to the canonical junction, drops the redundant table, and backfills caches.',
        },
      });
    }

    if (
      code === 'many_many_split_junction_diverged' ||
      code === 'many_many_split_junction_order_mismatch' ||
      code === 'many_many_split_junction_missing_table'
    ) {
      const schemaResult = serializeManualRepairSchema(this.manualRepairSchema);
      return ok({
        available: schemaResult.isOk(),
        mode: 'manual',
        reason: {
          fallback:
            code === 'many_many_split_junction_missing_table'
              ? `One of the split junction tables for "${this.field.name().toString()}" is missing and needs confirmation before converging metadata.`
              : `The link sets or their order differ. Choose a side to preserve its order, or merge using the canonical junction's order.`,
        },
        description: validation.missingItems?.[0]?.description ?? {
          fallback:
            'Choose whether to merge edges from both junction tables or keep one side before converging metadata and dropping the redundant table.',
        },
        manualRepairSchema: schemaResult.isOk() ? schemaResult.value : undefined,
      });
    }

    return ok({
      available: false,
      mode: 'manual',
      reason: {
        fallback: `Automatic repair is unavailable for the junction storage mismatch on "${this.field.name().toString()}".`,
      },
      description: validation.missingItems?.[0]?.description,
    });
  }

  async autoRepair(
    ctx: SchemaRuleContext,
    options?: SchemaRuleAutoRepairOptions
  ): Promise<Result<SchemaRuleAutoRepairResult | void, DomainError>> {
    const inspectedResult = await this.inspectPair(ctx);
    if (inspectedResult.isErr()) {
      return err(inspectedResult.error);
    }
    const inspected = inspectedResult.value;
    if (inspected.state === 'skip' || inspected.state === 'shared') {
      return ok(undefined);
    }
    if (inspected.state === 'pending_backfill') {
      if (!options?.dryRun && ctx.sessionCache) {
        registerBackfill(
          ctx.sessionCache,
          inspected.current,
          inspected.symmetric,
          inspected.markedFieldId,
          inspected.token
        );
      }
      return ok(undefined);
    }
    if (inspected.state !== 'split') {
      return err(
        domainError.validation({
          message: 'Cannot auto-repair mismatched shared junction keys',
        })
      );
    }
    if (
      !inspected.currentPhysical.tableExists ||
      !inspected.symmetricPhysical.tableExists ||
      !inspected.currentPhysical.hasKeyColumns ||
      !inspected.symmetricPhysical.hasKeyColumns ||
      !inspected.diff ||
      inspected.diff.onlyInCurrent > 0 ||
      inspected.diff.onlyInSymmetric > 0 ||
      inspected.diff.orderMismatch
    ) {
      return err(
        domainError.conflict({
          message:
            'Split junction tables have diverged or are missing physical storage; manual repair strategy is required',
        })
      );
    }

    return this.executeConvergence(ctx, inspected, 'union', {
      requireIdenticalUnderLock: true,
      dryRun: options?.dryRun,
    });
  }

  async manualRepair(
    ctx: SchemaRuleContext,
    values: SchemaRuleManualRepairValues | undefined,
    options?: SchemaRuleManualRepairOptions
  ): Promise<Result<SchemaRuleAutoRepairResult | void, DomainError>> {
    const resolution = values?.resolution;
    if (
      resolution !== 'union' &&
      resolution !== 'keep_current' &&
      resolution !== 'keep_symmetric'
    ) {
      return err(
        domainError.validation({
          message: 'Unsupported manual repair strategy',
          details: { resolution },
        })
      );
    }

    const inspectedResult = await this.inspectPair(ctx);
    if (inspectedResult.isErr()) {
      return err(inspectedResult.error);
    }
    const inspected = inspectedResult.value;
    if (inspected.state === 'skip' || inspected.state === 'shared') {
      return ok(undefined);
    }
    if (inspected.state !== 'split') {
      return err(
        domainError.validation({
          message: 'Cannot manually converge shared junction with mismatched key columns',
        })
      );
    }

    if (hasDamagedJunction(inspected)) {
      return err(
        domainError.validation({ message: 'Cannot merge a junction missing key columns' })
      );
    }
    return this.executeConvergence(ctx, inspected, resolution, {
      requireIdenticalUnderLock: false,
      dryRun: options?.dryRun,
    });
  }

  private async executeConvergence(
    ctx: SchemaRuleContext,
    inspected: Extract<InspectedManyManyPair, { state: 'split' }>,
    resolution: RepairResolution,
    options: { requireIdenticalUnderLock: boolean; dryRun?: boolean }
  ): Promise<Result<SchemaRuleAutoRepairResult, DomainError>> {
    const { current, symmetric, currentPhysical, symmetricPhysical } = inspected;

    let keepSide: ParsedFieldSide;
    let dropSide: ParsedFieldSide;
    let keepPhysical: PhysicalJunctionInspection;
    let dropPhysical: PhysicalJunctionInspection;

    if (resolution === 'keep_current') {
      if (!currentPhysical.tableExists || !currentPhysical.hasKeyColumns) {
        return err(
          domainError.validation({
            message: `Cannot keep current junction ${quoteTableIdentifier(current.hostTable)} because it does not exist with required columns`,
          })
        );
      }
      keepSide = current;
      dropSide = symmetric;
      keepPhysical = currentPhysical;
      dropPhysical = symmetricPhysical;
    } else if (resolution === 'keep_symmetric') {
      if (!symmetricPhysical.tableExists || !symmetricPhysical.hasKeyColumns) {
        return err(
          domainError.validation({
            message: `Cannot keep paired junction ${quoteTableIdentifier(symmetric.hostTable)} because it does not exist with required columns`,
          })
        );
      }
      keepSide = symmetric;
      dropSide = current;
      keepPhysical = symmetricPhysical;
      dropPhysical = currentPhysical;
    } else {
      const currentUsable = currentPhysical.tableExists && currentPhysical.hasKeyColumns;
      const symmetricUsable = symmetricPhysical.tableExists && symmetricPhysical.hasKeyColumns;
      if (!currentUsable && !symmetricUsable) {
        return err(
          domainError.validation({
            message: 'Neither split junction table exists with required columns',
          })
        );
      }
      const pickCurrent = currentUsable && (!symmetricUsable || current.id < symmetric.id);
      keepSide = pickCurrent ? current : symmetric;
      dropSide = pickCurrent ? symmetric : current;
      keepPhysical = pickCurrent ? currentPhysical : symmetricPhysical;
      dropPhysical = pickCurrent ? symmetricPhysical : currentPhysical;
    }

    const [keepSourceTable, keepForeignTable] = await Promise.all([
      this.resolvePhysicalTableIdentifier(ctx, keepSide.tableId),
      this.resolvePhysicalTableIdentifier(
        ctx,
        symmetric.id === keepSide.id ? current.tableId : symmetric.tableId
      ),
    ]);

    const needOrderColumnOnKeep =
      !keepPhysical.hasOrderColumn && (keepSide.hasOrderColumn || dropSide.hasOrderColumn);
    const keepHasOrderAfterAlter = keepPhysical.hasOrderColumn || needOrderColumnOnKeep;

    const dataPreviewSqls: string[] = [];
    if (needOrderColumnOnKeep) {
      dataPreviewSqls.push(
        `ALTER TABLE ${quoteTableIdentifier(keepSide.hostTable)} ADD COLUMN IF NOT EXISTS ${quoteIdentifier('__order')} double precision`
      );
    }
    const union =
      resolution === 'union' && !options.requireIdenticalUnderLock && dropPhysical.tableExists
        ? buildUnionSql({
            keepSide,
            dropSide,
            keepHasOrderColumn: keepHasOrderAfterAlter,
            dropHasOrderColumn: dropPhysical.hasOrderColumn,
            keepSourceTable,
            keepForeignTable,
          })
        : undefined;
    if (union) dataPreviewSqls.push(union.insert);
    const keepTableSql = quoteTableIdentifier(keepSide.hostTable);
    const ensureIndexSqls = [
      `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`index_${keepSide.selfKeyName}`)} ON ${keepTableSql} (${quoteIdentifier(keepSide.selfKeyName)})`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`index_${keepSide.foreignKeyName}`)} ON ${keepTableSql} (${quoteIdentifier(keepSide.foreignKeyName)})`,
    ];

    const newDropOptions: RawLinkOptions = {
      ...dropSide.options,
      fkHostTableName: keepSide.fkHostTableNameRaw,
      selfKeyName: keepSide.foreignKeyName,
      foreignKeyName: keepSide.selfKeyName,
    };

    const switchMetadata = await buildMetadataSwitch(
      ctx.metaDb,
      dropSide.id,
      JSON.stringify(newDropOptions)
    );
    const dropSql = `DROP TABLE IF EXISTS ${quoteTableIdentifier(dropSide.hostTable)} RESTRICT`;
    const tablesToLock = sortTableIdentifiers([
      keepSide.hostTable,
      ...(dropPhysical.tableExists ? [dropSide.hostTable] : []),
    ]);
    const lockSql = `LOCK TABLE ${tablesToLock.map(quoteTableIdentifier).join(', ')} IN ACCESS EXCLUSIVE MODE`;
    const previewStatements: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = [
      { sql: lockSql, parameters: [] },
      ...dataPreviewSqls.map((s) => ({ sql: s, parameters: [] })),
      switchMetadata.compile(ctx.metaDb),
    ];
    if (options.dryRun) {
      if (
        dropPhysical.tableExists &&
        !(await hasOtherActiveLinkReferencesToTable(ctx.metaDb, dropSide, ctx.schema))
      ) {
        previewStatements.push({ sql: dropSql, parameters: [] });
      }
      previewStatements.push(...ensureIndexSqls.map((s) => ({ sql: s, parameters: [] })));
      return ok({ statements: previewStatements });
    }

    // For separate databases, make the union durable before publishing the new mapping.
    // Never replay that INSERT after a writer may have deleted a link from the kept side.
    const separate = ctx.db !== ctx.metaDb;
    const lockAndValidateData = async (trx: Kysely<V1TeableDatabase>) => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
      await sql.raw(lockSql).execute(trx);
      // Edge comparison collapses copies, but rollups count physical rows. Check on
      // every lock acquisition, including both sides of the BYODB commit boundary.
      const self = sql.id(keepSide.selfKeyName);
      const foreign = sql.id(keepSide.foreignKeyName);
      const duplicates = await sql`
        SELECT 1 FROM ${sql.raw(keepTableSql)}
        WHERE ${self} IS NOT NULL AND ${foreign} IS NOT NULL
        GROUP BY ${self}, ${foreign} HAVING count(*) > 1 LIMIT 1
      `.execute(trx);
      if (duplicates.rows.length) {
        throw new Error(
          `Resolve duplicate pairs in ${keepTableSql} and restore pair uniqueness before retrying the repair.`
        );
      }
    };
    let token: string;
    try {
      if (separate && dataPreviewSqls.length) {
        await ctx.db.transaction().execute(async (trx) => {
          await lockAndValidateData(trx);
          for (const stmt of dataPreviewSqls) await sql.raw(stmt).execute(trx);
        });
      }
      token = await ctx.db.transaction().execute(async (trx) => {
        await lockAndValidateData(trx);
        if (options.requireIdenticalUnderLock) {
          const lockedDiff = await computeJunctionEdgeDiff(
            trx,
            current,
            symmetric,
            currentPhysical,
            symmetricPhysical
          );
          if (lockedDiff.onlyInCurrent || lockedDiff.onlyInSymmetric || lockedDiff.orderMismatch) {
            throw new Error('Split junction tables diverged concurrently. Check the pair again.');
          }
        } else if (separate && union) {
          const remaining = await sql.raw<{ missing: boolean }>(union.hasMissing).execute(trx);
          if (remaining.rows[0]?.missing) {
            throw new Error('Split junction tables diverged concurrently. Review the merge again.');
          }
        }
        if (!separate) {
          for (const stmt of dataPreviewSqls) await sql.raw(stmt).execute(trx);
        }

        // Hold the final data locks through metadata commit. A failure in DROP or index
        // creation aborts both callbacks. On an ambiguous outer commit the kept data and
        // pending backfill are already durable, so never repoint to a possibly dropped table.
        const switchAndCleanUp = async (metaTrx: Kysely<V1TeableDatabase>) => {
          if (separate) await sql`SET LOCAL lock_timeout = '5s'`.execute(metaTrx);
          const pair = await sql<{ id: string }>`
            SELECT id FROM field WHERE deleted_time IS NULL AND type = 'link' AND (
              (id = ${keepSide.id} AND options::jsonb = ${JSON.stringify(keepSide.options)}::jsonb)
              OR (id = ${dropSide.id} AND options::jsonb = ${JSON.stringify(dropSide.options)}::jsonb)
            ) ORDER BY id FOR UPDATE NOWAIT
          `.execute(metaTrx);
          if (pair.rows.length !== 2) {
            throw new Error('Split junction metadata changed concurrently. Check the pair again.');
          }
          const switched = await switchMetadata.execute(metaTrx);
          const generation = switched.rows[0]?.token;
          if (!generation) throw new Error('Failed to register junction backfill');
          const referenced = await hasOtherActiveLinkReferencesToTable(
            metaTrx,
            dropSide,
            ctx.schema
          );
          if (dropPhysical.tableExists && !referenced) {
            await sql.raw(dropSql).execute(trx);
            previewStatements.push({ sql: dropSql, parameters: [] });
          }
          await ensureCanonicalIndexes(trx, keepSide, referenced);
          return generation;
        };
        return separate
          ? ctx.metaDb.transaction().execute(switchAndCleanUp)
          : switchAndCleanUp(trx);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('changed concurrently') || message.includes('diverged concurrently')) {
        return err(domainError.conflict({ message }));
      }
      return err(
        domainError.infrastructure({
          message: `Failed to converge junction storage: ${message}`,
          code: 'schema.repair_failed',
          details: {
            fieldId: dropSide.id,
            keepJunction: keepSide.fkHostTableNameRaw,
            dropJunction: dropSide.fkHostTableNameRaw,
          },
        })
      );
    }

    if (ctx.sessionCache) {
      let repointed = getRepointedLinkStorageOverrides(ctx.sessionCache);
      if (!repointed) {
        repointed = new Map<string, RepointedLinkStorageOverride>();
        ctx.sessionCache.set(REPOINTED_LINK_STORAGE_CACHE_KEY, repointed);
      }
      repointed.set(dropSide.id, {
        fkHostTableName: keepSide.fkHostTableNameRaw,
        selfKeyName: keepSide.foreignKeyName,
        foreignKeyName: keepSide.selfKeyName,
      });

      registerBackfill(ctx.sessionCache, current, symmetric, dropSide.id, token);

      const refsCache = ctx.sessionCache.get(ACTIVE_LINK_STORAGE_REFS_CACHE_KEY);
      if (refsCache instanceof Map) {
        refsCache.clear();
      }
    }

    previewStatements.push(...ensureIndexSqls.map((s) => ({ sql: s, parameters: [] })));
    return ok({ statements: previewStatements });
  }

  private async resolvePhysicalTableIdentifier(
    ctx: SchemaRuleContext,
    tableId: string
  ): Promise<TableIdentifier | undefined> {
    if (!(await isRelationVisible(ctx.metaDb, 'table_meta'))) {
      return undefined;
    }

    const result = await sql<{ db_table_name: string | null }>`
      SELECT db_table_name
      FROM table_meta
      WHERE id = ${tableId}
        AND deleted_time IS NULL
      LIMIT 1
    `.execute(ctx.metaDb);

    const dbTableName = result.rows[0]?.db_table_name;
    if (!dbTableName) {
      return undefined;
    }

    const parsed = parseHostTableName(dbTableName, ctx.schema ?? 'public');
    const existsResult = await ctx.introspector.tableExists(parsed.schema, parsed.tableName);
    if (existsResult.isErr() || !existsResult.value) {
      return undefined;
    }
    return parsed;
  }

  private async inspectPhysicalJunction(
    ctx: SchemaRuleContext,
    side: ParsedFieldSide
  ): Promise<Result<PhysicalJunctionInspection, DomainError>> {
    const tableExistsResult = await ctx.introspector.tableExists(
      side.hostTable.schema,
      side.hostTable.tableName
    );
    if (tableExistsResult.isErr()) {
      return err(tableExistsResult.error);
    }
    if (!tableExistsResult.value) {
      return ok({
        tableExists: false,
        hasKeyColumns: false,
        hasOrderColumn: false,
      });
    }

    const [selfColResult, foreignColResult, orderColResult, idColResult] = await Promise.all([
      ctx.introspector.columnExists(
        side.hostTable.schema,
        side.hostTable.tableName,
        side.selfKeyName
      ),
      ctx.introspector.columnExists(
        side.hostTable.schema,
        side.hostTable.tableName,
        side.foreignKeyName
      ),
      ctx.introspector.columnExists(side.hostTable.schema, side.hostTable.tableName, '__order'),
      ctx.introspector.columnExists(side.hostTable.schema, side.hostTable.tableName, '__id'),
    ]);

    if (selfColResult.isErr()) return err(selfColResult.error);
    if (foreignColResult.isErr()) return err(foreignColResult.error);
    if (orderColResult.isErr()) return err(orderColResult.error);
    if (idColResult.isErr()) return err(idColResult.error);

    return ok({
      tableExists: true,
      hasKeyColumns: selfColResult.value && foreignColResult.value && idColResult.value,
      hasOrderColumn: orderColResult.value,
    });
  }

  private async inspectPair(
    ctx: SchemaRuleContext
  ): Promise<Result<InspectedManyManyPair, DomainError>> {
    if (!(await isRelationVisible(ctx.metaDb, 'field'))) {
      return ok({ state: 'skip' });
    }

    const currentFieldId = this.field.id().toString();
    const symmetricFieldId = this.symmetricFieldId;
    if (currentFieldId === symmetricFieldId) {
      return ok({ state: 'skip' });
    }

    const rows = await ctx.metaDb
      .selectFrom('field')
      .select(['id', 'table_id', 'name', 'type', 'options', 'meta'])
      .where('id', 'in', [currentFieldId, symmetricFieldId])
      .where('deleted_time', 'is', null)
      .execute();

    const byId = new Map(rows.map((row) => [row.id, row]));
    const currentRow = byId.get(currentFieldId);
    const symmetricRow = byId.get(symmetricFieldId);
    if (!currentRow || !symmetricRow) {
      return ok({ state: 'skip' });
    }
    if (currentRow.type !== 'link' || symmetricRow.type !== 'link') {
      return ok({ state: 'skip' });
    }

    const currentParsed = this.parseSide(currentRow, ctx.schema);
    const symmetricParsed = this.parseSide(symmetricRow, ctx.schema);
    if (!currentParsed || !symmetricParsed) {
      return ok({ state: 'skip' });
    }

    // Only validate live, mutually-paired two-way manyMany fields.
    if (
      currentParsed.options.isOneWay === true ||
      symmetricParsed.options.isOneWay === true ||
      currentParsed.options.relationship !== 'manyMany' ||
      symmetricParsed.options.relationship !== 'manyMany' ||
      currentParsed.options.symmetricFieldId !== symmetricFieldId ||
      symmetricParsed.options.symmetricFieldId !== currentFieldId
    ) {
      return ok({ state: 'skip' });
    }

    const sameHost = sameTableIdentifier(currentParsed.hostTable, symmetricParsed.hostTable);
    const reciprocalKeys =
      currentParsed.selfKeyName === symmetricParsed.foreignKeyName &&
      currentParsed.foreignKeyName === symmetricParsed.selfKeyName;

    if (sameHost && reciprocalKeys) {
      for (const side of [currentParsed, symmetricParsed]) {
        const token = side.meta.pendingManyManyBackfill;
        if (typeof token === 'string' && token) {
          return ok({
            state: 'pending_backfill',
            current: currentParsed,
            symmetric: symmetricParsed,
            markedFieldId: side.id,
            token,
          });
        }
      }
      return ok({ state: 'shared' });
    }

    if (sameHost) {
      return ok({
        state: 'same_host_key_mismatch',
        current: currentParsed,
        symmetric: symmetricParsed,
      });
    }

    const [currentPhysicalResult, symmetricPhysicalResult] = await Promise.all([
      this.inspectPhysicalJunction(ctx, currentParsed),
      this.inspectPhysicalJunction(ctx, symmetricParsed),
    ]);
    if (currentPhysicalResult.isErr()) return err(currentPhysicalResult.error);
    if (symmetricPhysicalResult.isErr()) return err(symmetricPhysicalResult.error);

    const currentPhysical = currentPhysicalResult.value;
    const symmetricPhysical = symmetricPhysicalResult.value;

    let diff: EdgeDiffSummary | undefined;
    if (
      currentPhysical.tableExists &&
      symmetricPhysical.tableExists &&
      currentPhysical.hasKeyColumns &&
      symmetricPhysical.hasKeyColumns
    ) {
      const checkDiffCacheRaw = ctx.sessionCache?.get(CHECK_EDGE_DIFF_CACHE_KEY);
      const checkDiffCache =
        checkDiffCacheRaw instanceof Map
          ? (checkDiffCacheRaw as Map<string, EdgeDiffSummary>)
          : undefined;
      const cacheKey = `${currentFieldId}:${symmetricFieldId}`;
      const reverseCacheKey = `${symmetricFieldId}:${currentFieldId}`;
      const cached = checkDiffCache?.get(cacheKey);
      const reverseCached = !cached ? checkDiffCache?.get(reverseCacheKey) : undefined;
      if (cached) {
        diff = cached;
      } else if (reverseCached) {
        diff = {
          onlyInCurrent: reverseCached.onlyInSymmetric,
          onlyInSymmetric: reverseCached.onlyInCurrent,
          currentCount: reverseCached.symmetricCount,
          symmetricCount: reverseCached.currentCount,
          orderMismatch: reverseCached.orderMismatch,
        };
      } else {
        try {
          diff = await computeJunctionEdgeDiff(
            ctx.db,
            currentParsed,
            symmetricParsed,
            currentPhysical,
            symmetricPhysical
          );
          checkDiffCache?.set(cacheKey, diff);
        } catch (error) {
          return err(
            domainError.infrastructure({
              message: `Failed to compare split junction tables: ${error instanceof Error ? error.message : String(error)}`,
              code: 'schema.introspection_failed',
              details: {
                currentFieldId,
                symmetricFieldId,
              },
            })
          );
        }
      }
    }

    return ok({
      state: 'split',
      current: currentParsed,
      symmetric: symmetricParsed,
      currentPhysical,
      symmetricPhysical,
      diff,
    });
  }

  private parseSide(
    row: {
      id: string;
      table_id: string;
      name: string;
      options: unknown;
      meta: unknown;
    },
    defaultSchema: string | null
  ): ParsedFieldSide | undefined {
    const options = parseJsonRecord<RawLinkOptions>(row.options);
    if (!options) {
      return undefined;
    }
    const meta = parseJsonRecord<RawFieldMeta>(row.meta) ?? {};
    const fkHostTableNameRaw = options.fkHostTableName;
    const selfKeyName = options.selfKeyName;
    const foreignKeyName = options.foreignKeyName;
    if (
      typeof fkHostTableNameRaw !== 'string' ||
      fkHostTableNameRaw.length === 0 ||
      typeof selfKeyName !== 'string' ||
      selfKeyName.length === 0 ||
      typeof foreignKeyName !== 'string' ||
      foreignKeyName.length === 0
    ) {
      return undefined;
    }

    return {
      id: row.id,
      tableId: row.table_id,
      name: row.name,
      options,
      meta,
      fkHostTableNameRaw,
      hostTable: parseHostTableName(fkHostTableNameRaw, defaultSchema),
      selfKeyName,
      foreignKeyName,
      hasOrderColumn: Object.keys(meta).length > 0 && meta.hasOrderColumn !== false,
    };
  }
}
