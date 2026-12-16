import type { Field, Table } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { expressionBuilder, sql, type Kysely } from 'kysely';

import { resolveTableSql } from '../../shared/sqlIdentifiers';
import { computedFieldFingerprint } from './ComputedFieldFingerprint';
import {
  buildComputedTaskNotPausedCondition,
  computedDatabaseTimestamp,
  computedScheduleTimestamp,
} from './pause/ComputedUpdatePauseRegistry';
import { COMPUTED_UPDATE_PAUSE_SCOPE_TABLE } from './pause/IComputedUpdatePauseRegistry';

const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY_ROWS = 128;
const MIN_HISTORY_SAMPLES = 3;

const pauseEb = expressionBuilder<Record<string, Record<string, unknown>>>();
const backfillNotPaused = buildComputedTaskNotPausedCondition(
  pauseEb,
  'backfill',
  computedDatabaseTimestamp,
  { includeSpaceScope: false }
);
const activeSpacePauses = pauseEb
  .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
  .select(sql<number>`1`.as('one'))
  .where('scope_type', '=', 'space')
  .where((eb) =>
    eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedDatabaseTimestamp)])
  );

type FieldCostSample = { computed: unknown; elapsed: unknown; check_space_pause: boolean };

/** Estimate the time spent recalculating the host field from observed batch throughput. */
export const readFieldDuration = async (
  db: Kysely<V1TeableDatabase>,
  table: Table,
  field: Field,
  rows: number,
  metaDb: Kysely<V1TeableDatabase> = db
): Promise<{ min: number; max: number } | undefined> => {
  if (!Number.isSafeInteger(rows) || rows <= 0) return undefined;
  const target = table
    .getField((candidate) => candidate.id().equals(field.id()))
    .unwrapOr(undefined);
  if (!target?.type().equals(field.type())) return undefined;
  const fingerprint = computedFieldFingerprint(field);
  if (fingerprint === undefined) return undefined;

  const baseId = table.baseId().toString();
  const tableId = table.id().toString();
  const fieldId = field.id().toString();
  const history = resolveTableSql(db, 'computed_update_run_history');
  const outbox = resolveTableSql(db, 'computed_update_outbox');
  const cutoff = computedScheduleTimestamp(-HISTORY_WINDOW_MS);
  // As in the worker, read leases from the data DB and resolve their scope in metadata.
  const spaceLookup = metaDb.selectFrom('base').select('space_id').where('id', '=', baseId);
  const splitMetadata = metaDb !== db;
  // An active lease could belong to the base if the metadata mapping is missing.
  const matchingSpace = sql<boolean>`coalesce(scope_id = ${spaceLookup}, true)`;
  const spaceNotPaused = splitMetadata
    ? sql<boolean>`true`
    : pauseEb.not(pauseEb.exists(activeSpacePauses.where(matchingSpace)));
  const checkSpacePause = splitMetadata ? pauseEb.exists(activeSpacePauses) : sql<boolean>`false`;
  // Bound history by the base/completion index before inspecting field and step data.
  // The queue stores live tasks, and other seed tables in the same base can share worker
  // slots or target this table. Any row leaves contention ambiguous. The base prefix of
  // the outbox's base/seed index makes this a first-match probe in the same snapshot.
  // Pass the host-only task shape to the worker's routed pause predicate.
  const result = await sql<FieldCostSample>`
    WITH recent AS MATERIALIZED (
      SELECT seed_table_id, change_type, outcome, attempts, affected_table_ids,
             affected_field_ids, steps, edges, started_at, completed_at
      FROM ${history}
      WHERE base_id = ${baseId}
        AND completed_at BETWEEN ${cutoff} AND ${computedDatabaseTimestamp}
        AND NOT EXISTS (SELECT 1 FROM ${outbox} WHERE base_id = ${baseId})
        AND ${spaceNotPaused}
        AND EXISTS (
          SELECT 1 FROM (VALUES (
            ${baseId}::text, ${tableId}::text, ARRAY[${fieldId}]::text[], 'field-backfill'::text,
            NULL::text[], NULL::jsonb, NULL::text, NULL::jsonb, NULL::jsonb
          )) AS backfill(base_id, seed_table_id, affected_field_ids, change_type,
                         affected_table_ids, dirty_stats, id, steps, edges)
          WHERE ${backfillNotPaused}
        )
      ORDER BY completed_at DESC
      LIMIT ${MAX_HISTORY_ROWS}
    ), matching_costs AS (
      SELECT CASE WHEN outcome = 'succeeded' AND attempts = 0
        AND started_at BETWEEN ${cutoff} AND completed_at
        AND affected_table_ids = ARRAY[${tableId}]::text[]
        AND affected_field_ids = ARRAY[${fieldId}]::text[]
        AND edges = '[]'::jsonb
        AND jsonb_typeof(steps) = 'array' AND steps -> 1 IS NULL
        AND steps #>> '{0,tableId}' = ${tableId}
        AND steps #> '{0,fieldIds}' = jsonb_build_array(${fieldId}::text)
        AND jsonb_typeof(steps #> '{0,cost}') = 'array' AND steps #> '{0,cost,1}' IS NULL
        AND steps #>> '{0,cost,0,fieldId}' = ${fieldId}
        AND steps #> '{0,cost,0,fullScan}' = 'true'::jsonb
        THEN steps #> '{0,cost,0}' END AS cost
      FROM recent
      WHERE seed_table_id = ${tableId} AND change_type = 'field-backfill'
        AND affected_field_ids @> ARRAY[${fieldId}]::text[]
        AND steps #> '{0,cost,0,calculationFingerprint}' = to_jsonb(${fingerprint}::text)
    )
    SELECT cost -> 'computed' AS computed, cost -> 'elapsedMs' AS elapsed,
           ${checkSpacePause} AS check_space_pause
    FROM matching_costs
  `.execute(db);
  if (result.rows.length < MIN_HISTORY_SAMPLES) return undefined;

  // The worker measures a batch around executeSyncMany. For a singleton field,
  // computed is the number of rows processed and elapsedMs is actual host work.
  // A multi-field batch only records apportioned time, so its sample is rejected above.
  let fastest = Infinity;
  let slowest = 0;
  for (const { computed, elapsed } of result.rows) {
    if (
      typeof computed !== 'number' ||
      !Number.isSafeInteger(computed) ||
      computed <= 0 ||
      typeof elapsed !== 'number' ||
      !Number.isFinite(elapsed) ||
      elapsed <= 0
    ) {
      return undefined;
    }
    const duration = (elapsed * rows) / computed;
    fastest = Math.min(fastest, duration);
    slowest = Math.max(slowest, duration);
  }
  const min = Math.floor(fastest);
  const max = Math.ceil(slowest);
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= 0) return undefined;

  if (result.rows[0]?.check_space_pause) {
    const spaceId = (await spaceLookup.executeTakeFirst())?.space_id;
    if (spaceId == null) return undefined;
    const paused = pauseEb.exists(activeSpacePauses.where('scope_id', '=', spaceId));
    const status = await sql<{ paused: boolean }>`SELECT ${paused} AS paused`.execute(db);
    if (status.rows[0]?.paused !== false) return undefined;
  }
  return { min, max };
};
