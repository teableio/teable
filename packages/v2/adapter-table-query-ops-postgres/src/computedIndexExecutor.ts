import { domainError, type DomainError } from '@teable/v2-core';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  computedIndexDdl,
  computedIndexName,
  COMPUTED_INDEX_LOCK_NAMESPACE,
  inspectComputedIndexTarget,
  parseComputedIndexPayload,
  type ComputedIndexSpec,
} from './computedIndex';
import { makePhysicalTableSql } from './helpers';
import type { UnknownPostgresDatabase } from './types';

type Db = Kysely<UnknownPostgresDatabase>;

type ExecutionTask = {
  readonly id: string;
  readonly tableId: string;
  readonly baseId: string;
  readonly kind: string;
  readonly status: string;
  readonly payload: unknown;
  readonly lockedBy?: string;
  readonly lockedAt?: Date;
};

const targetChanged = (message: string): DomainError =>
  domainError.conflict({ code: 'table_query_ops.computed_index_target_changed', message });

const nameConflict = () =>
  err(
    domainError.conflict({
      code: 'table_query_ops.computed_index_name_conflict',
      message: 'The index name is occupied by a different or unowned database object',
    })
  );

export const executeComputedIndex = async (
  metaDb: Db,
  dataDb: Db,
  task: ExecutionTask,
  allowManualIndexExecution: boolean
): Promise<Result<unknown, DomainError>> => {
  if (!allowManualIndexExecution) {
    return err(
      domainError.forbidden({
        code: 'table_query_ops.computed_index_not_confirmed',
        message: 'Computed index execution requires the manual worker',
      })
    );
  }
  const payload = parseComputedIndexPayload(task.payload);
  if (task.kind !== 'create_filter_index' || !payload) {
    return err(
      domainError.validation({
        code: 'table_query_ops.invalid_computed_index_payload',
        message: 'Confirmed computed index payload is invalid',
      })
    );
  }
  const ownershipError = domainError.conflict({
    code: 'table_query_ops.task_ownership_conflict',
    message: 'Computed index task execution ownership is no longer held',
  });
  if (task.status !== 'running' || !task.lockedBy || !task.lockedAt) return err(ownershipError);
  const ownsTask = sql`id = ${task.id} AND table_id = ${task.tableId} AND base_id = ${task.baseId}
    AND status = 'running' AND kind = 'create_filter_index'
    AND locked_by = ${task.lockedBy} AND locked_at = ${task.lockedAt}
    AND payload = ${JSON.stringify(task.payload)}::jsonb`;
  const spec = payload.computedIndex;
  try {
    return await withIndexLock(
      metaDb,
      COMPUTED_INDEX_LOCK_NAMESPACE,
      task.tableId,
      async (meta) => {
        const owner = await sql<{ execution_state: unknown }>`
        SELECT execution_state FROM table_query_remediation_task WHERE ${ownsTask}
      `.execute(meta);
        if (!owner.rows[0]) return err(ownershipError);
        const validateTarget = async () => {
          const target = await sql<{ db_table_name: string }>`
          SELECT t.db_table_name FROM table_meta t JOIN field f ON f.table_id = t.id
          WHERE t.id = ${task.tableId} AND t.base_id = ${task.baseId} AND t.deleted_time IS NULL
            AND f.id = ${payload.computedFieldId} AND f.deleted_time IS NULL
            AND f.version = ${payload.computedFieldVersion} AND f.is_computed IS TRUE
            AND (f.is_conditional_lookup IS TRUE OR f.type = 'conditionalLookup')
        `.execute(meta);
          const name = target.rows[0]?.db_table_name;
          return (
            name === `${spec.schema}.${spec.tableName}` ||
            (name !== undefined &&
              !name.includes('.') &&
              spec.schema === task.baseId &&
              name === spec.tableName)
          );
        };
        if (!(await validateTarget())) {
          return err(
            targetChanged('Computed field or its target table changed after confirmation')
          );
        }
        // This data-side lock also fences the DDL if the central connection dies while a routed
        // database is still executing it. Managed databases can use the already pinned session.
        const run = (data: Db) =>
          buildIndex(data, task.tableId, spec, {
            validateTarget,
            state: owner.rows[0].execution_state,
            async saveState(state) {
              const saved = await sql`
            UPDATE table_query_remediation_task SET execution_state = ${JSON.stringify(state)}::jsonb
            WHERE ${ownsTask}
          `.execute(meta);
              return saved.numAffectedRows === 1n;
            },
            ownershipError,
          });
        return dataDb === metaDb
          ? await run(meta)
          : await withIndexLock(
              dataDb,
              `${COMPUTED_INDEX_LOCK_NAMESPACE}.data`,
              `${spec.schema}.${spec.tableName}`,
              run
            );
      }
    );
  } catch {
    return err(
      domainError.infrastructure({
        code: 'table_query_ops.computed_index_build_failed',
        message: 'Computed index execution failed. The worker can retry within its attempt budget.',
      })
    );
  }
};

const withIndexLock = async (
  db: Db,
  namespace: string,
  key: string,
  run: (session: Db) => Promise<Result<unknown, DomainError>>
): Promise<Result<unknown, DomainError>> =>
  db.connection().execute(async (session) => {
    const lock = await sql<{ acquired: boolean }>`SELECT pg_catalog.pg_try_advisory_lock(
    pg_catalog.hashtext(${namespace}), pg_catalog.hashtext(${key})
  ) AS acquired`.execute(session);
    if (!lock.rows[0]?.acquired) {
      return err(
        domainError.conflict({
          code: 'table_query_ops.computed_index_busy',
          message: 'Computed index execution is already in progress for this table',
        })
      );
    }
    try {
      return await run(session);
    } finally {
      await sql`SELECT pg_catalog.pg_advisory_unlock(
      pg_catalog.hashtext(${namespace}), pg_catalog.hashtext(${key}))`.execute(session);
    }
  });

type BuildState = {
  readonly kind: 'computed_index_build';
  readonly targetOid: string;
  readonly indexName: string;
};

type BuildControl = {
  readonly validateTarget: () => Promise<boolean>;
  readonly state: unknown;
  readonly saveState: (state: BuildState | null) => Promise<boolean>;
  readonly ownershipError: DomainError;
};

const isNameCollision = (error: unknown) =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  ['42P07', '42710', '23505'].includes(String(error.code));

const ownsFailedBuild = (state: unknown, journal: BuildState) => {
  const prior = state as Partial<BuildState> | null | undefined;
  return (
    prior?.kind === journal.kind &&
    prior.targetOid === journal.targetOid &&
    prior.indexName === journal.indexName
  );
};

const removeInvalidIndex = async (db: Db, schema: string, indexName: string) => {
  await sql.raw(`DROP INDEX CONCURRENTLY ${makePhysicalTableSql(schema, indexName)}`).execute(db);
};

const createIndex = async (
  db: Db,
  tableId: string,
  spec: ComputedIndexSpec,
  control: BuildControl,
  journal: BuildState
) => {
  const { indexName, targetOid } = journal;
  if (!(await control.validateTarget())) {
    return err(targetChanged('Computed field or its target table changed after confirmation'));
  }
  if (!(await control.saveState(journal))) return err(control.ownershipError);
  try {
    await sql.raw(computedIndexDdl(tableId, spec, false)).execute(db);
  } catch (error) {
    // A separately created object won the namespace race. Revoke cleanup ownership.
    if (isNameCollision(error)) {
      if (!(await control.saveState(null))) return err(control.ownershipError);
      return nameConflict();
    }
    const failed = await inspectIndex(db, spec, targetOid, indexName);
    if (failed?.matches && !failed.ready) await removeInvalidIndex(db, spec.schema, indexName);
    throw error;
  }
  const verified = await inspectIndex(db, spec, targetOid, indexName);
  if (verified?.matches && verified.ready) return ok({ createdOrVerified: true, indexName });
  if (verified?.matches) await removeInvalidIndex(db, spec.schema, indexName);
  if ((await inspectTarget(db, spec)) !== targetOid) {
    return err(targetChanged('Computed index target changed during execution'));
  }
  return err(domainError.infrastructure({ message: 'Computed index did not reach a valid state' }));
};

const buildIndex = async (
  db: Db,
  tableId: string,
  spec: ComputedIndexSpec,
  control: BuildControl
) => {
  const settings = (
    await sql<{ lock_timeout: string; statement_timeout: string }>`
    SELECT pg_catalog.current_setting('lock_timeout') AS lock_timeout,
      pg_catalog.current_setting('statement_timeout') AS statement_timeout
  `.execute(db)
  ).rows[0];
  try {
    await sql`SELECT pg_catalog.set_config('lock_timeout', '1s', false),
      pg_catalog.set_config('statement_timeout', '5min', false)`.execute(db);
    const targetOid = await inspectTarget(db, spec);
    if (!targetOid)
      return err(
        targetChanged(
          'Computed index columns are unavailable or exceed the B-tree tuple size limit'
        )
      );
    const indexName = computedIndexName(tableId, spec);
    const journal: BuildState = { kind: 'computed_index_build', targetOid, indexName };
    const existing = await inspectIndex(db, spec, targetOid, indexName);
    if (existing?.matches && existing.ready) {
      return ok({ createdOrVerified: true, indexName, idempotent: true });
    }
    if (existing) {
      if (!existing.matches || !ownsFailedBuild(control.state, journal)) return nameConflict();
      // Only the task that journaled a vacant name may clean up its interrupted build.
      await removeInvalidIndex(db, spec.schema, indexName);
    }
    return await createIndex(db, tableId, spec, control, journal);
  } finally {
    await sql`SELECT pg_catalog.set_config('lock_timeout', ${settings.lock_timeout}, false),
      pg_catalog.set_config('statement_timeout', ${settings.statement_timeout}, false)`.execute(db);
  }
};

const inspectTarget = async (db: Db, spec: ComputedIndexSpec) => {
  const target = await inspectComputedIndexTarget(db, spec);
  // Never silently narrow an already reviewed task if its column types changed.
  return target?.spec?.include.length === spec.include.length ? target.oid : undefined;
};

const inspectIndex = async (
  db: Db,
  spec: ComputedIndexSpec,
  targetOid: string,
  indexName: string
) => {
  const result = await sql<{ matches: boolean; ready: boolean }>`
    WITH expected AS (
      SELECT ARRAY(
        SELECT CASE WHEN ${spec.keyMode === 'utc_day'}
          THEN format('(((%I AT TIME ZONE ''utc''::text))::date)', col)
          ELSE quote_ident(col) END
        FROM unnest(${spec.keys}::text[]) WITH ORDINALITY AS k(col, pos) ORDER BY pos
      ) || ARRAY(
        SELECT quote_ident(col) FROM unnest(${spec.include}::text[]) WITH ORDINALITY AS a(col, pos) ORDER BY pos
      ) AS attributes,
      (SELECT string_agg(format('%I IS NOT NULL', col), ' AND ' ORDER BY pos)
        FROM unnest(${spec.notNull}::text[]) WITH ORDINALITY AS p(col, pos)) AS predicate
    )
    SELECT (c.relkind = 'i' AND i.indrelid = ${targetOid}::oid AND am.amname = 'btree'
      AND i.indislive AND NOT i.indisunique AND NOT i.indisexclusion
      AND i.indnkeyatts = ${spec.keys.length} AND 0 = ALL(i.indoption)
      AND ARRAY(SELECT pg_catalog.pg_get_indexdef(c.oid, pos, false)
        FROM generate_series(1, i.indnatts) pos ORDER BY pos) = expected.attributes
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid, true) IS NOT DISTINCT FROM expected.predicate
    ) AS matches, (i.indisvalid AND i.indisready) AS ready
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
    LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
    CROSS JOIN expected
    WHERE n.nspname = ${spec.schema} AND c.relname = ${indexName}
  `.execute(db);
  return result.rows[0];
};
