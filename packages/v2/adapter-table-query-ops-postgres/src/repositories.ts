import { randomUUID } from 'node:crypto';
import { domainError, type DomainError, type IExecutionContext, type Table } from '@teable/v2-core';
import {
  TablePhysicalStats,
  TableQueryDecisionLogEntry,
  TableQueryObservationWindow,
  TableQueryRecommendation,
  TableQueryRemediationTask,
  TableQueryShape,
  tableQueryPublishedPlanSchema,
  type TableQueryObservationBatchSink,
  type TableQueryObservationReader,
  type TableQueryPublishedWorkload,
  type TableQueryPublishedWorkloadInput,
  type TableQueryRemediationTaskRepository,
  type TableQuerySearchHeatByTable,
  type TableQuerySqlDiagnostic,
} from '@teable/v2-table-query-ops';
import type { Insertable, Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { COMPUTED_INDEX_LOCK_NAMESPACE } from './computedIndex';
import { getTablePhysicalName, toInfrastructureError } from './helpers';
import type { TableQueryObservationDatabase, TableQueryOpsDatabase } from './schema';
import type { UnknownPostgresDatabase } from './types';

const toJsonb = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;

const automaticMaintenanceKinds = [
  'rebuild_search_access_path',
  'rebuild_search_vector',
  'drop_search_access_path',
] as const;

const computedIndexTask = sql<boolean>`(kind = 'create_filter_index'
  AND payload->>'trigger' = 'admin_index' AND payload->>'executionMode' = 'manual'
  AND jsonb_typeof(payload->'computedIndex') = 'object'
  AND payload->'confirmed' = 'true'::jsonb
  AND jsonb_typeof(payload->'confirmationKey') = 'string'
  AND length(payload->>'confirmationKey') > 0)`;

export type PostgresTableQueryObservationRepositoryOptions = {
  readonly lockTimeoutMs?: number;
  readonly directWriterId?: string;
  readonly readStatementTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
};

const defaultObservationRepositoryOptions = {
  lockTimeoutMs: 250,
  readStatementTimeoutMs: 2_000,
  statementTimeoutMs: 500,
} as const;
const PHYSICAL_STATS_STATEMENT_TIMEOUT_MS = 2_000;
const OBSERVATION_PRUNE_BATCH_SIZE = 1_000;
const PUBLISHED_OBSERVATION_PRUNE_MAX_BATCHES = 10;

type TableQueryObservationRow = Omit<
  TableQueryObservationDatabase['table_query_observation_shard'],
  'writer_id'
>;

type TableQueryPublishedObservationRow = Insertable<
  TableQueryObservationDatabase['table_query_published_observation_shard']
>;

const compareText = (left: string, right: string): number =>
  left < right ? -1 : Number(left > right);

// Writers can share a shard. Acquire row locks in the same primary-key order on every process.
const comparePublishedObservationKeys = (
  left: TableQueryPublishedObservationRow,
  right: TableQueryPublishedObservationRow
): number =>
  compareText(left.base_id, right.base_id) ||
  compareText(left.table_id, right.table_id) ||
  compareText(left.shape_hash, right.shape_hash) ||
  left.window_start.getTime() - right.window_start.getTime() ||
  compareText(left.writer_id, right.writer_id);

const toPublishedObservationRow = (
  observation: TableQueryObservationWindow,
  writerId: string
): TableQueryPublishedObservationRow | undefined => {
  const identity = observation.shape().snapshot().publishedQuery;
  if (!identity) return undefined;

  const snapshot = observation.snapshot();
  const coverage = snapshot.publishedQueryCoverageSamples;
  return {
    space_id: snapshot.spaceId ?? null,
    base_id: snapshot.baseId,
    table_id: snapshot.tableId,
    query_id: identity.queryId,
    revision: identity.revision,
    shape_hash: snapshot.shapeHash,
    window_start: snapshot.windowStart,
    writer_id: writerId,
    request_count: snapshot.requestCount,
    total_duration_ms: snapshot.totalDurationMs,
    max_duration_ms: snapshot.maxDurationMs,
    shape: toJsonb(snapshot.shape),
    plan: snapshot.publishedQueryPlan ? toJsonb(snapshot.publishedQueryPlan) : null,
    plan_observed_at_ms: snapshot.publishedQueryPlanObservedAtMs ?? null,
    covered_plan: coverage?.covered ? toJsonb(coverage.covered) : null,
    uncovered_plan: coverage?.uncovered ? toJsonb(coverage.uncovered) : null,
  };
};

type PublishedWorkloadRow = {
  space_id: string | null;
  base_id: string;
  table_id: string;
  shape_hash: string;
  shape: unknown;
  published_query_plan: unknown;
  covered_plan: unknown;
  uncovered_plan: unknown;
  request_count: string | number;
  total_duration_ms: number;
  max_duration_ms: number;
  window_start: Date;
};

const readPublishedPlan = (value: unknown) => {
  const parsed = tableQueryPublishedPlanSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const rowToPublishedWorkload = (
  row: PublishedWorkloadRow
): Result<TableQueryPublishedWorkload | undefined, DomainError> => {
  const shapeResult = TableQueryShape.create(row.shape);
  if (shapeResult.isErr()) return err(shapeResult.error);
  const shape = shapeResult.value.snapshot();
  const publishedQuery = shape.publishedQuery;
  if (!publishedQuery) return ok(undefined);

  const covered = readPublishedPlan(row.covered_plan);
  const uncovered = readPublishedPlan(row.uncovered_plan);
  return ok({
    spaceId: row.space_id ?? undefined,
    baseId: row.base_id,
    tableId: row.table_id,
    queryId: publishedQuery.queryId,
    revision: publishedQuery.revision,
    shapeHash: row.shape_hash,
    shape: { ...shape, publishedQuery },
    requestCount: Number(row.request_count),
    totalDurationMs: Number(row.total_duration_ms),
    maxDurationMs: Number(row.max_duration_ms),
    windowStart: new Date(row.window_start),
    publishedQueryPlan: readPublishedPlan(row.published_query_plan),
    publishedQueryPlans: covered || uncovered ? { covered, uncovered } : undefined,
  });
};

export class PostgresTableQueryObservationRepository
  implements TableQueryObservationBatchSink, TableQueryObservationReader
{
  private readonly lockTimeoutMs: number;
  private readonly statementTimeoutMs: number;
  private readonly readStatementTimeoutMs: number;
  private readonly directWriterId: string;

  constructor(
    private readonly db: Kysely<TableQueryObservationDatabase>,
    options: PostgresTableQueryObservationRepositoryOptions = {}
  ) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? defaultObservationRepositoryOptions.lockTimeoutMs;
    this.statementTimeoutMs =
      options.statementTimeoutMs ?? defaultObservationRepositoryOptions.statementTimeoutMs;
    this.readStatementTimeoutMs =
      options.readStatementTimeoutMs ?? defaultObservationRepositoryOptions.readStatementTimeoutMs;
    this.directWriterId = options.directWriterId ?? `direct:${randomUUID()}`;
  }

  async record(
    context: IExecutionContext,
    observation: TableQueryObservationWindow
  ): Promise<Result<void, DomainError>> {
    return this.recordBatch(context, {
      writerId: this.directWriterId,
      observations: [observation],
    });
  }

  async recordBatch(
    _context: IExecutionContext,
    input: {
      readonly writerId: string;
      readonly observations: ReadonlyArray<TableQueryObservationWindow>;
    }
  ): Promise<Result<void, DomainError>> {
    if (input.observations.length === 0) return ok(undefined);
    try {
      const published: TableQueryPublishedObservationRow[] = [];
      const managed: TableQueryObservationWindow[] = [];
      for (const observation of input.observations) {
        const row = toPublishedObservationRow(observation, input.writerId);
        if (row) published.push(row);
        else managed.push(observation);
      }
      const writes = await Promise.allSettled([
        managed.length > 0 ? this.recordManagedBatch(input.writerId, managed) : undefined,
        published.length > 0
          ? this.recordPublishedBatch(published.sort(comparePublishedObservationKeys))
          : undefined,
      ]);
      for (const write of writes) {
        if (write.status === 'rejected') throw write.reason;
      }
      return ok(undefined);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to record table query observation batch'));
    }
  }

  private async recordManagedBatch(
    writerId: string,
    observations: ReadonlyArray<TableQueryObservationWindow>
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await sql`
        SELECT
          set_config('lock_timeout', ${`${this.lockTimeoutMs}ms`}, true),
          set_config('statement_timeout', ${`${this.statementTimeoutMs}ms`}, true)
      `.execute(trx);
      await trx
        .insertInto('table_query_observation_shard')
        .values(
          observations.map((observation) => {
            const snapshot = observation.snapshot();
            const queryKind = observation.shape().queryKind();
            const diagnostics = snapshot.sqlDiagnostics?.map((item) =>
              item.sampled
                ? item
                : {
                    source: item.source,
                    statementKind: item.statementKind,
                    fingerprint: item.fingerprint,
                    parameterCount: item.parameterCount,
                    sampled: false,
                  }
            );
            return {
              space_id: snapshot.spaceId ?? null,
              base_id: snapshot.baseId,
              table_id: snapshot.tableId,
              query_kind: queryKind,
              shape_hash: snapshot.shapeHash,
              window_start: snapshot.windowStart,
              writer_id: writerId,
              window_size_seconds: snapshot.windowSizeSeconds,
              request_count: snapshot.requestCount,
              slow_count: snapshot.slowCount,
              timeout_count: snapshot.timeoutCount,
              db_error_count: snapshot.dbErrorCount,
              total_duration_ms: snapshot.totalDurationMs,
              max_duration_ms: snapshot.maxDurationMs,
              total_db_duration_ms: snapshot.totalDbDurationMs ?? null,
              max_db_duration_ms: snapshot.maxDbDurationMs ?? null,
              shape: toJsonb(snapshot.shape),
              sql_diagnostics: diagnostics?.length ? toJsonb(diagnostics) : null,
            };
          })
        )
        .onConflict((oc) =>
          oc
            .columns(['table_id', 'query_kind', 'shape_hash', 'window_start', 'writer_id'])
            .doUpdateSet({
              request_count: sql`table_query_observation_shard.request_count + excluded.request_count`,
              slow_count: sql`table_query_observation_shard.slow_count + excluded.slow_count`,
              timeout_count: sql`table_query_observation_shard.timeout_count + excluded.timeout_count`,
              db_error_count: sql`table_query_observation_shard.db_error_count + excluded.db_error_count`,
              total_duration_ms: sql`table_query_observation_shard.total_duration_ms + excluded.total_duration_ms`,
              max_duration_ms: sql`greatest(table_query_observation_shard.max_duration_ms, excluded.max_duration_ms)`,
              total_db_duration_ms: sql`CASE
                WHEN table_query_observation_shard.total_db_duration_ms IS NULL
                  AND excluded.total_db_duration_ms IS NULL THEN NULL
                ELSE coalesce(table_query_observation_shard.total_db_duration_ms, 0)
                  + coalesce(excluded.total_db_duration_ms, 0)
              END`,
              max_db_duration_ms: sql`CASE
                WHEN table_query_observation_shard.max_db_duration_ms IS NULL
                  AND excluded.max_db_duration_ms IS NULL THEN NULL
                ELSE greatest(
                  coalesce(table_query_observation_shard.max_db_duration_ms, 0),
                  coalesce(excluded.max_db_duration_ms, 0)
                )
              END`,
              sql_diagnostics: sql`CASE
                WHEN table_query_observation_shard.sql_diagnostics @? '$[*] ? (@.sampled == true)'
                  AND NOT coalesce(excluded.sql_diagnostics @? '$[*] ? (@.sampled == true)', false)
                THEN table_query_observation_shard.sql_diagnostics
                ELSE coalesce(excluded.sql_diagnostics, table_query_observation_shard.sql_diagnostics)
              END`,
              last_modified_time: sql`now()`,
            })
        )
        .execute();
    });
  }

  private async recordPublishedBatch(
    observations: ReadonlyArray<TableQueryPublishedObservationRow>
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await sql`
        SELECT
          set_config('lock_timeout', ${`${this.lockTimeoutMs}ms`}, true),
          set_config('statement_timeout', ${`${this.statementTimeoutMs}ms`}, true)
      `.execute(trx);
      await trx
        .insertInto('table_query_published_observation_shard')
        .values(observations)
        .onConflict((oc) =>
          oc
            .columns(['base_id', 'table_id', 'shape_hash', 'window_start', 'writer_id'])
            .doUpdateSet({
              request_count: sql`table_query_published_observation_shard.request_count + excluded.request_count`,
              total_duration_ms: sql`table_query_published_observation_shard.total_duration_ms + excluded.total_duration_ms`,
              max_duration_ms: sql`greatest(table_query_published_observation_shard.max_duration_ms, excluded.max_duration_ms)`,
              plan: sql`CASE
                WHEN excluded.plan_observed_at_ms >=
                  coalesce(table_query_published_observation_shard.plan_observed_at_ms, -1)
                THEN excluded.plan
                ELSE table_query_published_observation_shard.plan
              END`,
              plan_observed_at_ms: sql`greatest(
                table_query_published_observation_shard.plan_observed_at_ms,
                excluded.plan_observed_at_ms
              )`,
              covered_plan: sql`CASE
                WHEN (excluded.covered_plan->>'observedAtMs')::bigint >=
                  coalesce((table_query_published_observation_shard.covered_plan->>'observedAtMs')::bigint, -1)
                THEN excluded.covered_plan
                ELSE table_query_published_observation_shard.covered_plan
              END`,
              uncovered_plan: sql`CASE
                WHEN (excluded.uncovered_plan->>'observedAtMs')::bigint >=
                  coalesce((table_query_published_observation_shard.uncovered_plan->>'observedAtMs')::bigint, -1)
                THEN excluded.uncovered_plan
                ELSE table_query_published_observation_shard.uncovered_plan
              END`,
            })
        )
        .execute();
    });
  }

  async pruneBefore(before: Date, signal?: AbortSignal): Promise<Result<number, DomainError>> {
    const managed = await this.pruneObservationShard(
      'table_query_observation_shard',
      before,
      signal
    );
    const published = await this.pruneObservationShard(
      'table_query_published_observation_shard',
      before,
      signal
    );
    if (managed.isErr()) return err(managed.error);
    if (published.isErr()) return err(published.error);
    return ok(managed.value + published.value);
  }

  private async pruneObservationShard(
    table: 'table_query_observation_shard' | 'table_query_published_observation_shard',
    before: Date,
    signal?: AbortSignal
  ): Promise<Result<number, DomainError>> {
    const managed = table === 'table_query_observation_shard';
    const lockKey = managed
      ? 'teable:table_query_observation:prune'
      : 'teable:table_query_published_observation:prune';
    const batchLimit = managed ? Number.POSITIVE_INFINITY : PUBLISHED_OBSERVATION_PRUNE_MAX_BATCHES;
    try {
      let total = 0;
      while (!signal?.aborted) {
        const count = await this.pruneObservationPass(table, before, lockKey, batchLimit, signal);
        total += count;
        if (count < batchLimit * OBSERVATION_PRUNE_BATCH_SIZE) break;
      }
      return ok(total);
    } catch (error) {
      return err(
        toInfrastructureError(
          error,
          managed
            ? 'Failed to prune managed observation shards'
            : 'Failed to prune published observation shards'
        )
      );
    }
  }

  private async pruneObservationPass(
    table: 'table_query_observation_shard' | 'table_query_published_observation_shard',
    before: Date,
    lockKey: string,
    batchLimit: number,
    signal?: AbortSignal
  ): Promise<number> {
    return this.db.connection().execute(async (lockedDb) => {
      if (signal?.aborted) return 0;
      const lock = await sql<{ acquired: boolean }>`
        SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) AS acquired
      `.execute(lockedDb);
      if (!lock.rows[0]?.acquired) return 0;

      try {
        let total = 0;
        for (let i = 0; i < batchLimit && !signal?.aborted; i++) {
          const count = await this.pruneObservationBatch(lockedDb, table, before);
          total += count;
          if (count < OBSERVATION_PRUNE_BATCH_SIZE) break;
        }
        return total;
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(lockedDb);
      }
    });
  }

  private async pruneObservationBatch(
    lockedDb: Kysely<TableQueryObservationDatabase>,
    table: 'table_query_observation_shard' | 'table_query_published_observation_shard',
    before: Date
  ): Promise<number> {
    const latestSearchGuard =
      table === 'table_query_observation_shard'
        ? sql`AND (
            target.query_kind <> 'search'
            OR EXISTS (
              SELECT 1
              FROM table_query_observation_shard AS newer
              WHERE newer.table_id = target.table_id
                AND newer.query_kind = 'search'
                AND newer.window_start > target.window_start
            )
          )`
        : sql``;
    return lockedDb.transaction().execute(async (trx) => {
      await sql`
        SELECT
          set_config('lock_timeout', ${`${this.lockTimeoutMs}ms`}, true),
          set_config('statement_timeout', ${`${Math.max(this.statementTimeoutMs, 2_000)}ms`}, true)
      `.execute(trx);
      const batch = await sql<{ deleted_count: string | number }>`
        WITH candidates AS (
          SELECT target.ctid
          FROM ${sql.table(table)} AS target
          WHERE target.window_start < ${before}
            ${latestSearchGuard}
          ORDER BY target.window_start ASC
          LIMIT ${OBSERVATION_PRUNE_BATCH_SIZE}
          FOR UPDATE OF target SKIP LOCKED
        ), deleted AS (
          DELETE FROM ${sql.table(table)} AS target
          USING candidates
          WHERE target.ctid = candidates.ctid
          RETURNING 1
        )
        SELECT count(*) AS deleted_count FROM deleted
      `.execute(trx);
      return Number(batch.rows[0]?.deleted_count ?? 0);
    });
  }

  async findRecent(
    _context: IExecutionContext,
    input: { readonly since: Date; readonly limit: number; readonly tableId?: string }
  ): Promise<Result<ReadonlyArray<TableQueryObservationWindow>, DomainError>> {
    try {
      const tableFilter = input.tableId ? sql`AND table_id = ${input.tableId}` : sql``;
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`
          SELECT set_config('statement_timeout', ${`${this.readStatementTimeoutMs}ms`}, true)
        `.execute(trx);
        return sql<TableQueryObservationRow>`
          SELECT
            (array_agg(space_id ORDER BY writer_id)
              FILTER (WHERE space_id IS NOT NULL))[1] AS space_id,
            (array_agg(base_id ORDER BY writer_id))[1] AS base_id,
            table_id,
            query_kind,
            shape_hash,
            window_start,
            (array_agg(window_size_seconds ORDER BY writer_id))[1] AS window_size_seconds,
            SUM(request_count) AS request_count,
            SUM(slow_count) AS slow_count,
            SUM(timeout_count) AS timeout_count,
            SUM(db_error_count) AS db_error_count,
            SUM(total_duration_ms) AS total_duration_ms,
            MAX(max_duration_ms) AS max_duration_ms,
            SUM(total_db_duration_ms) AS total_db_duration_ms,
            MAX(max_db_duration_ms) AS max_db_duration_ms,
            (array_agg(shape ORDER BY writer_id))[1] AS shape,
            (array_agg(sql_diagnostics ORDER BY writer_id)
              FILTER (WHERE sql_diagnostics IS NOT NULL))[1] AS sql_diagnostics,
            MIN(created_time) AS created_time,
            MAX(last_modified_time) AS last_modified_time
          FROM table_query_observation_shard
          WHERE window_start >= ${input.since}
            ${tableFilter}
          GROUP BY table_id, query_kind, shape_hash, window_start
          ORDER BY window_start DESC
          LIMIT ${input.limit}
        `.execute(trx);
      });
      const windows: TableQueryObservationWindow[] = [];
      for (const row of result.rows) {
        const observation = rowToObservation(row);
        if (observation.isErr()) return err(observation.error);
        windows.push(observation.value);
      }
      return ok(windows);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to read table query observations'));
    }
  }

  async findPublishedQueryWorkload(
    _context: IExecutionContext,
    input: TableQueryPublishedWorkloadInput
  ): Promise<Result<ReadonlyArray<TableQueryPublishedWorkload>, DomainError>> {
    try {
      const tableFilter = input.tableId ? sql`AND table_id = ${input.tableId}` : sql``;
      const rankOrder =
        input.sortBy === 'requestCount'
          ? sql`request_count DESC, total_duration_ms DESC`
          : sql`total_duration_ms DESC, request_count DESC`;
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`
          SELECT set_config('statement_timeout', ${`${this.readStatementTimeoutMs}ms`}, true)
        `.execute(trx);
        return sql<PublishedWorkloadRow>`
          SELECT
            space_id,
            base_id,
            table_id,
            shape_hash,
            (array_agg(shape ORDER BY window_start DESC, writer_id))[1] AS shape,
            (array_agg(plan ORDER BY plan_observed_at_ms DESC NULLS LAST, window_start DESC, writer_id)
              FILTER (WHERE plan IS NOT NULL))[1] AS published_query_plan,
            (array_agg(covered_plan->'plan'
              ORDER BY (covered_plan->>'observedAtMs')::bigint DESC, window_start DESC, writer_id)
              FILTER (WHERE covered_plan IS NOT NULL))[1] AS covered_plan,
            (array_agg(uncovered_plan->'plan'
              ORDER BY (uncovered_plan->>'observedAtMs')::bigint DESC, window_start DESC, writer_id)
              FILTER (WHERE uncovered_plan IS NOT NULL))[1] AS uncovered_plan,
            SUM(request_count) AS request_count,
            SUM(total_duration_ms) AS total_duration_ms,
            MAX(max_duration_ms) AS max_duration_ms,
            MAX(window_start) AS window_start
          FROM table_query_published_observation_shard
          WHERE base_id = ${input.baseId}
            ${tableFilter}
            AND window_start >= ${input.since}
            AND window_start < ${input.until}
          GROUP BY space_id, base_id, table_id, query_id, revision, shape_hash
          HAVING SUM(request_count) > 0
          ORDER BY ${rankOrder}, table_id, shape_hash, space_id
          LIMIT ${input.limit}
        `.execute(trx);
      });
      const workload: TableQueryPublishedWorkload[] = [];
      for (const row of result.rows) {
        const item = rowToPublishedWorkload(row);
        if (item.isErr()) return err(item.error);
        if (item.value) workload.push(item.value);
      }
      return ok(workload);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '42P01') {
        return err(
          domainError.infrastructure({
            code: 'published_query.observation_table_missing',
            message: 'Published query observation storage has not been initialized',
          })
        );
      }
      return err(toInfrastructureError(error, 'Failed to rank published query workload'));
    }
  }

  async findSearchHeatByTable(
    _context: IExecutionContext,
    input: {
      readonly since: Date;
      readonly minSlowCount: number;
      readonly limit: number;
      readonly wideSearchFields: number;
    }
  ): Promise<Result<ReadonlyArray<TableQuerySearchHeatByTable>, DomainError>> {
    try {
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`
          SELECT set_config('statement_timeout', ${`${this.readStatementTimeoutMs}ms`}, true)
        `.execute(trx);
        return sql<{
          space_id: string | null;
          base_id: string | null;
          table_id: string;
          request_count: number | string;
          slow_count: number | string;
          timeout_count: number | string;
          db_error_count: number | string;
          total_duration_ms: number | string;
          max_duration_ms: number | string;
          window_start: Date | string;
          window_size_seconds: number | string;
          field_count: number | string | null;
          all_fields: boolean | null;
        }>`
          SELECT
            (array_agg(space_id ORDER BY writer_id)
              FILTER (WHERE space_id IS NOT NULL))[1] AS space_id,
            (array_agg(base_id ORDER BY writer_id)
              FILTER (WHERE base_id IS NOT NULL))[1] AS base_id,
            table_id,
            SUM(request_count) AS request_count,
            SUM(slow_count) AS slow_count,
            SUM(timeout_count) AS timeout_count,
            SUM(db_error_count) AS db_error_count,
            SUM(total_duration_ms) AS total_duration_ms,
            MAX(max_duration_ms) AS max_duration_ms,
            MAX(window_start) AS window_start,
            MAX(window_size_seconds) AS window_size_seconds,
            COALESCE(MAX((shape->'searchShape'->>'fieldCount')::int), 0) AS field_count,
            COALESCE(BOOL_OR((shape->'searchShape'->>'allFields')::boolean), false) AS all_fields
          FROM table_query_observation_shard
          WHERE window_start >= ${input.since}
            AND query_kind = 'search'
            AND (
              COALESCE((shape->'searchShape'->>'allFields')::boolean, false)
              OR COALESCE((shape->'searchShape'->>'fieldCount')::int, 0) >= ${input.wideSearchFields}
            )
          GROUP BY table_id
          HAVING SUM(slow_count) >= ${input.minSlowCount}
          ORDER BY SUM(slow_count) DESC, SUM(total_duration_ms) DESC
          LIMIT ${input.limit}
        `.execute(trx);
      });
      return ok(
        result.rows.flatMap((row) => {
          const baseId = row.base_id;
          if (!baseId) return [];
          const requestCount = Number(row.request_count);
          const slowCount = Number(row.slow_count);
          const timeoutCount = Number(row.timeout_count);
          const windowSizeSeconds = Number(row.window_size_seconds);
          if (!Number.isFinite(requestCount) || requestCount < 1) return [];
          if (!Number.isFinite(windowSizeSeconds) || windowSizeSeconds < 1) return [];
          if (slowCount > requestCount || timeoutCount > requestCount) return [];
          return [
            {
              ...(row.space_id ? { spaceId: row.space_id } : {}),
              baseId,
              tableId: row.table_id,
              requestCount,
              slowCount,
              timeoutCount,
              dbErrorCount: Number(row.db_error_count),
              totalDurationMs: Number(row.total_duration_ms),
              maxDurationMs: Number(row.max_duration_ms),
              windowStart: new Date(row.window_start),
              windowSizeSeconds,
              fieldCount: Number(row.field_count ?? 0),
              allFields: Boolean(row.all_fields),
            },
          ];
        })
      );
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to read table query search heat'));
    }
  }
}

export class PostgresTablePhysicalStatsReader {
  constructor(private readonly dataDb: Kysely<UnknownPostgresDatabase>) {}

  async read(
    _context: IExecutionContext,
    table: Table
  ): Promise<Result<TablePhysicalStats, DomainError>> {
    const physical = getTablePhysicalName(table);
    if (physical.isErr()) return err(physical.error);
    try {
      const result = await this.dataDb.transaction().execute(async (trx) => {
        await sql`
          SELECT set_config('statement_timeout', ${`${PHYSICAL_STATS_STATEMENT_TIMEOUT_MS}ms`}, true)
        `.execute(trx);
        return sql<{
          estimated_rows: string | number | null;
          total_bytes: string | number | null;
        }>`
          SELECT
            c.reltuples AS estimated_rows,
            coalesce(c.relpages, 0)::bigint * current_setting('block_size')::bigint AS total_bytes
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${physical.value.schema}
            AND c.relname = ${physical.value.tableName}
          LIMIT 1
        `.execute(trx);
      });
      const row = result.rows[0];
      if (!row) {
        return err(domainError.notFound({ message: 'Physical table stats not found' }));
      }
      const estimatedRows = Number(row.estimated_rows);
      const totalBytes = Number(row.total_bytes);
      return TablePhysicalStats.create({
        estimatedRows: Number.isFinite(estimatedRows) && estimatedRows >= 0 ? estimatedRows : null,
        totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0,
      });
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to read table physical stats'));
    }
  }
}

export class PostgresTableQueryRecommendationRepository {
  constructor(private readonly db: Kysely<TableQueryOpsDatabase>) {}

  async findOpenByShape(
    _context: IExecutionContext,
    input: { readonly tableId: string; readonly shapeHash: string; readonly policyVersion: string }
  ): Promise<Result<TableQueryRecommendation | undefined, DomainError>> {
    try {
      const row = await this.db
        .selectFrom('table_query_recommendation')
        .selectAll()
        .where('table_id', '=', input.tableId)
        .where('shape_hash', '=', input.shapeHash)
        .where('policy_version', '=', input.policyVersion)
        .where('status', '=', 'open')
        .executeTakeFirst();
      return row ? rowToRecommendation(row).map((item) => item) : ok(undefined);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to find open table query recommendation'));
    }
  }

  async findById(
    _context: IExecutionContext,
    id: string
  ): Promise<Result<TableQueryRecommendation, DomainError>> {
    try {
      const row = await this.db
        .selectFrom('table_query_recommendation')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) return err(domainError.notFound({ message: 'Recommendation not found' }));
      return rowToRecommendation(row);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to find table query recommendation'));
    }
  }

  async save(
    _context: IExecutionContext,
    recommendation: TableQueryRecommendation
  ): Promise<Result<TableQueryRecommendation, DomainError>> {
    const snapshot = recommendation.snapshot();
    const values = {
      id: snapshot.id,
      space_id: snapshot.spaceId ?? null,
      base_id: snapshot.baseId,
      table_id: snapshot.tableId,
      shape_hash: snapshot.shapeHash,
      policy_version: snapshot.policyVersion,
      status: snapshot.status,
      risk_level: snapshot.riskLevel,
      risk_score: snapshot.riskScore,
      reason_codes: toJsonb(snapshot.reasonCodes),
      remediation_candidates: toJsonb(snapshot.remediationCandidates),
      snapshot: toJsonb(snapshot.snapshot),
      created_time: snapshot.createdTime,
      last_modified_time: snapshot.lastModifiedTime ?? null,
    };
    const updateValues = {
      status: snapshot.status,
      risk_level: snapshot.riskLevel,
      risk_score: snapshot.riskScore,
      reason_codes: toJsonb(snapshot.reasonCodes),
      remediation_candidates: toJsonb(snapshot.remediationCandidates),
      snapshot: toJsonb(snapshot.snapshot),
      last_modified_time: snapshot.lastModifiedTime ?? new Date(),
    };
    try {
      const row =
        snapshot.status === 'open'
          ? await this.db
              .insertInto('table_query_recommendation')
              .values(values)
              .onConflict((oc) =>
                oc
                  .columns(['table_id', 'shape_hash', 'policy_version'])
                  .where('status', '=', 'open')
                  .doUpdateSet(updateValues)
              )
              .returningAll()
              .executeTakeFirstOrThrow()
          : await this.db
              .insertInto('table_query_recommendation')
              .values(values)
              .onConflict((oc) => oc.column('id').doUpdateSet(updateValues))
              .returningAll()
              .executeTakeFirstOrThrow();
      return rowToRecommendation(row);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to save table query recommendation'));
    }
  }
}

export class PostgresTableQueryDecisionLogRepository {
  constructor(private readonly db: Kysely<TableQueryOpsDatabase>) {}

  async save(
    _context: IExecutionContext,
    entry: TableQueryDecisionLogEntry
  ): Promise<Result<TableQueryDecisionLogEntry, DomainError>> {
    const snapshot = entry.snapshot();
    const updateValues = {
      outcome: snapshot.outcome,
      reason_codes: toJsonb(snapshot.reasonCodes),
      cooldown_until: snapshot.cooldownUntil ?? null,
      last_modified_time: snapshot.lastModifiedTime ?? new Date(),
    };
    try {
      const row = await this.db
        .insertInto('table_query_decision_log')
        .values({
          id: snapshot.id,
          base_id: snapshot.baseId,
          table_id: snapshot.tableId,
          scope_key: snapshot.scopeKey,
          action: snapshot.action,
          actor: snapshot.actor,
          outcome: snapshot.outcome,
          reason_codes: toJsonb(snapshot.reasonCodes),
          recommendation_id: snapshot.recommendationId ?? null,
          would_auto_accept: snapshot.wouldAutoAccept,
          cooldown_until: snapshot.cooldownUntil ?? null,
          decided_at: snapshot.decidedAt,
          last_modified_time: snapshot.lastModifiedTime ?? null,
        })
        .onConflict((oc) => oc.column('id').doUpdateSet(updateValues))
        .returningAll()
        .executeTakeFirstOrThrow();
      return rowToDecisionLogEntry(row);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to save table query decision log entry'));
    }
  }

  async findRecentByScope(
    _context: IExecutionContext,
    input: { readonly tableId: string; readonly scopeKey: string; readonly limit: number }
  ): Promise<Result<ReadonlyArray<TableQueryDecisionLogEntry>, DomainError>> {
    try {
      const rows = await this.db
        .selectFrom('table_query_decision_log')
        .selectAll()
        .where('table_id', '=', input.tableId)
        .where('scope_key', '=', input.scopeKey)
        .orderBy('decided_at', 'desc')
        .limit(input.limit)
        .execute();
      const entries: TableQueryDecisionLogEntry[] = [];
      for (const row of rows) {
        const entry = rowToDecisionLogEntry(row);
        if (entry.isErr()) return err(entry.error);
        entries.push(entry.value);
      }
      return ok(entries);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to load table query decision log entries'));
    }
  }

  async findLatestByRecommendation(
    _context: IExecutionContext,
    input: { readonly recommendationId: string }
  ): Promise<Result<TableQueryDecisionLogEntry | undefined, DomainError>> {
    try {
      const row = await this.db
        .selectFrom('table_query_decision_log')
        .selectAll()
        .where('recommendation_id', '=', input.recommendationId)
        .orderBy('decided_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (!row) return ok(undefined);
      return rowToDecisionLogEntry(row);
    } catch (error) {
      return err(
        toInfrastructureError(error, 'Failed to load latest table query decision log entry')
      );
    }
  }
}

export class PostgresTableQueryRemediationTaskRepository {
  private nextLegacyCoverageScan = 0;

  constructor(private readonly db: Kysely<TableQueryOpsDatabase>) {}

  async findById(
    _context: IExecutionContext,
    id: string
  ): Promise<Result<TableQueryRemediationTask, DomainError>> {
    try {
      const row = await this.db
        .selectFrom('table_query_remediation_task')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) return err(domainError.notFound({ message: 'Remediation task not found' }));
      return rowToTask(row);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to find table query remediation task'));
    }
  }

  async save(
    _context: IExecutionContext,
    task: TableQueryRemediationTask
  ): Promise<Result<TableQueryRemediationTask, DomainError>> {
    const snapshot = task.snapshot();
    try {
      return await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended('table-query-ops:claim', 0))`.execute(
          trx
        );
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`table-query-ops:submit:${snapshot.tableId}`}, 0))`.execute(
          trx
        );
        return snapshot.status === 'queued' && snapshot.attempts === 0 && !snapshot.lockedBy
          ? this.saveQueued(trx, task)
          : this.saveExecutionTransition(trx, task);
      });
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to save table query remediation task'));
    }
  }

  private async saveQueued(
    trx: Kysely<TableQueryOpsDatabase>,
    task: TableQueryRemediationTask
  ): Promise<Result<TableQueryRemediationTask, DomainError>> {
    const snapshot = task.snapshot();
    const existing = await trx
      .selectFrom('table_query_remediation_task')
      .selectAll()
      .where((eb) =>
        snapshot.recommendationId
          ? eb.or([
              eb('id', '=', snapshot.id),
              eb('recommendation_id', '=', snapshot.recommendationId),
            ])
          : eb('id', '=', snapshot.id)
      )
      .executeTakeFirst();
    if (existing) return rowToTask(existing);
    const payload = snapshot.payload as {
      trigger?: string;
      executionMode?: string;
      mode?: string;
    } | null;
    const manualSearch =
      payload?.trigger === 'admin_search_access_path' &&
      payload.executionMode === 'manual' &&
      ((snapshot.kind === 'rebuild_search_access_path' && payload.mode === 'rebuild') ||
        (snapshot.kind === 'drop_search_access_path' && payload.mode === 'drop'));
    if (manualSearch) {
      await sql`SELECT pg_advisory_xact_lock(
        hashtext('teable.table_query_ops.search_vector_maintenance'), hashtext(${snapshot.tableId}::text))`.execute(
        trx
      );
    }
    const activeTasks = await trx
      .selectFrom('table_query_remediation_task')
      .selectAll()
      .where('table_id', '=', snapshot.tableId)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['queued', 'running']),
          eb.and([
            eb('status', '=', 'failed'),
            eb('locked_at', '>=', sql<Date>`now() - interval '60 seconds'`),
          ]),
        ])
      )
      .where(sql<boolean>`NOT (kind = 'drop_search_access_path' AND payload->>'trigger' IS NOT DISTINCT FROM 'reclaim'
        AND status = 'queued' AND locked_at IS NULL AND locked_by IS NULL AND NOT EXISTS (
          SELECT 1 FROM table_query_search_vector_config config
          WHERE config.table_id = table_query_remediation_task.table_id
            AND config.candidate_key = table_query_remediation_task.payload->>'scopeKey'
            AND config.status = 'disabled' AND config.reclaim_drop_after <= now()
            AND config.reclaim_drop_queued_at IS NOT NULL
        ))`)
      .execute();
    const superseded = activeTasks.filter(
      (row) =>
        manualSearch &&
        row.status === 'queued' &&
        row.attempts === 0 &&
        row.locked_at === null &&
        row.locked_by === null &&
        row.execution_state === null &&
        ['rebuild_search_access_path', 'rebuild_search_vector'].includes(row.kind) &&
        (row.payload as { trigger?: string } | null)?.trigger === 'schema_change'
    );
    const active = activeTasks.find((row) => !superseded.includes(row));
    if (active)
      return err(
        domainError.conflict({
          code: 'table_query_ops.table_task_conflict',
          message: `Table already has an active task: ${active.id}`,
          localization: {
            i18nKey: 'httpErrors.tableQueryOps.tableTaskConflict',
            context: { taskId: active.id },
          },
        })
      );
    if (superseded.length) {
      await trx
        .updateTable('table_query_remediation_task')
        .set({ status: 'cancelled', last_modified_time: snapshot.createdTime })
        .where(
          'id',
          'in',
          superseded.map((row) => row.id)
        )
        .execute();
    }
    await trx
      .insertInto('table_query_remediation_task')
      .values({
        id: snapshot.id,
        recommendation_id: snapshot.recommendationId ?? null,
        base_id: snapshot.baseId,
        table_id: snapshot.tableId,
        kind: snapshot.kind,
        status: snapshot.status,
        payload: toJsonb(snapshot.payload),
        result: snapshot.result == null ? null : toJsonb(snapshot.result),
        attempts: snapshot.attempts,
        max_attempts: snapshot.maxAttempts,
        resume_attempt: snapshot.resumeAttempt ?? false,
        locked_at: snapshot.lockedAt ?? null,
        locked_by: snapshot.lockedBy ?? null,
        last_error: snapshot.lastError ?? null,
        created_time: snapshot.createdTime,
        last_modified_time: snapshot.lastModifiedTime ?? null,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    return ok(task);
  }

  private async saveExecutionTransition(
    trx: Kysely<TableQueryOpsDatabase>,
    task: TableQueryRemediationTask
  ): Promise<Result<TableQueryRemediationTask, DomainError>> {
    const snapshot = task.snapshot();
    const isStarting = snapshot.status === 'running';
    const isDeferred = snapshot.status === 'queued';
    if (
      !isStarting &&
      !isDeferred &&
      snapshot.status !== 'succeeded' &&
      snapshot.status !== 'failed'
    ) {
      return err(domainError.conflict({ message: 'Use cancelQueued to cancel a task' }));
    }
    if (!snapshot.lockedBy || !snapshot.lockedAt) {
      return err(domainError.conflict({ message: 'Task execution ownership is required' }));
    }
    const executionTime = snapshot.lastModifiedTime ?? new Date();
    const reservationCutoff = new Date(Date.now() - 60_000);
    const owned = sql`locked_by = ${snapshot.lockedBy} AND locked_at = ${snapshot.lockedAt}`;
    const priorState = isStarting
      ? sql`((status IN ('queued', 'failed')
          AND ((attempts = ${snapshot.attempts - 1} AND NOT resume_attempt AND attempts < max_attempts) OR
            (status = 'queued'
              AND ((payload->>'trigger' = 'schema_change'
                AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector'))
                OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim'))
              AND resume_attempt AND attempts > 0 AND attempts = ${snapshot.attempts}))
          AND (${owned} OR (locked_by IS NULL AND locked_at IS NULL)))
          OR (status = 'running' AND attempts = ${snapshot.attempts} AND ${owned}
            AND (kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector')
              OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim')
              OR (kind = 'manual_investigation' AND payload->>'trigger' = 'admin_index')
              OR ${computedIndexTask})))
          AND ${snapshot.lockedAt}::timestamptz >= ${reservationCutoff}::timestamptz`
      : isDeferred
        ? sql`(${owned}) AND status = 'running'
            AND attempts BETWEEN ${snapshot.attempts} AND ${snapshot.attempts + 1}
            AND ((kind IN ('rebuild_search_access_path', 'rebuild_search_vector') AND payload->>'trigger' = 'schema_change')
              OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim'))
            AND ${snapshot.resumeAttempt ?? false} = (attempts > 0 AND attempts = ${snapshot.attempts})`
        : sql`(${owned}) AND (
          (status = 'running' AND attempts = ${snapshot.attempts})
          OR (${snapshot.status === 'failed'} AND status IN ('queued', 'failed')
            AND locked_at >= ${reservationCutoff}
            AND ((attempts = ${snapshot.attempts - 1} AND NOT resume_attempt)
              OR (status = 'queued' AND resume_attempt AND attempts > 0
                AND attempts = ${snapshot.attempts}
                AND ((payload->>'trigger' = 'schema_change'
                  AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector'))
                  OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim')))))
        )`;
    const capacity = isStarting
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM table_query_remediation_task AS active
          WHERE active.id <> ${snapshot.id} AND active.table_id = ${snapshot.tableId}
            AND (active.status = 'running' OR (active.status IN ('queued', 'failed')
              AND active.locked_at >= ${reservationCutoff}))
        ) AND (SELECT count(*) FROM table_query_remediation_task AS active
          WHERE active.id <> ${snapshot.id}
            AND (active.status = 'running' OR (active.status IN ('queued', 'failed')
              AND active.locked_at >= ${reservationCutoff}))) < 2
        AND (NOT ((${(snapshot.payload as { trigger?: string } | null)?.trigger ?? null} IS NOT DISTINCT FROM 'schema_change'
            AND ${snapshot.kind} IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector'))
          OR (${snapshot.kind} = 'drop_search_access_path' AND ${(snapshot.payload as { trigger?: string } | null)?.trigger ?? null} IS NOT DISTINCT FROM 'reclaim'))
          OR NOT EXISTS (
            SELECT 1 FROM table_query_remediation_task AS active
            WHERE active.id <> ${snapshot.id}
              AND coalesce((SELECT space_id FROM base WHERE id = active.base_id), active.base_id) =
                coalesce((SELECT space_id FROM base WHERE id = ${snapshot.baseId}), ${snapshot.baseId})
              AND (active.status = 'running' OR (active.status IN ('queued', 'failed')
                AND active.locked_at >= ${reservationCutoff}))
          ))`
      : sql``;
    const updated = await sql<TableQueryOpsDatabase['table_query_remediation_task']>`
      UPDATE table_query_remediation_task
      SET status = ${snapshot.status},
          result = ${snapshot.result == null ? null : toJsonb(snapshot.result)},
          attempts = ${snapshot.attempts},
          resume_attempt = ${snapshot.resumeAttempt ?? false},
          max_attempts = LEAST(max_attempts, ${snapshot.maxAttempts}),
          locked_at = ${isStarting ? snapshot.lockedAt : null},
          locked_by = ${isStarting ? snapshot.lockedBy : null},
          last_error = ${snapshot.lastError ?? null},
          last_modified_time = ${executionTime}
      WHERE id = ${snapshot.id} AND table_id = ${snapshot.tableId}
        AND (${priorState}) ${capacity}
      RETURNING *
    `.execute(trx);
    const row = updated.rows[0];
    return row
      ? rowToTask(row)
      : err(
          domainError.conflict({
            code: 'table_query_ops.task_ownership_conflict',
            message: 'Task changed or its execution reservation is no longer owned',
          })
        );
  }

  async saveIfAbsent(
    _context: IExecutionContext,
    task: TableQueryRemediationTask
  ): Promise<Result<boolean, DomainError>> {
    const snapshot = task.snapshot();
    try {
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended('table-query-ops:claim', 0))`.execute(
          trx
        );
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`table-query-ops:submit:${snapshot.tableId}`}, 0))`.execute(
          trx
        );
        return trx
          .insertInto('table_query_remediation_task')
          .values({
            id: snapshot.id,
            recommendation_id: snapshot.recommendationId ?? null,
            base_id: snapshot.baseId,
            table_id: snapshot.tableId,
            kind: snapshot.kind,
            status: snapshot.status,
            payload: toJsonb(snapshot.payload),
            result: snapshot.result == null ? null : toJsonb(snapshot.result),
            attempts: snapshot.attempts,
            max_attempts: snapshot.maxAttempts,
            resume_attempt: snapshot.resumeAttempt ?? false,
            locked_at: snapshot.lockedAt ?? null,
            locked_by: snapshot.lockedBy ?? null,
            last_error: snapshot.lastError ?? null,
            created_time: snapshot.createdTime,
            last_modified_time: snapshot.lastModifiedTime ?? null,
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .executeTakeFirst();
      });
      return ok(Number(result.numInsertedOrUpdatedRows ?? 0) === 1);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to save table query remediation task'));
    }
  }

  async cancelQueued(
    _context: IExecutionContext,
    input: { readonly taskId: string; readonly tableId: string; readonly now: Date }
  ): Promise<Result<TableQueryRemediationTask, DomainError>> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended('table-query-ops:claim', 0))`.execute(
          trx
        );
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`table-query-ops:submit:${input.tableId}`}, 0))`.execute(
          trx
        );
        const row = await trx
          .selectFrom('table_query_remediation_task')
          .selectAll()
          .where('id', '=', input.taskId)
          .where('table_id', '=', input.tableId)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return err(domainError.notFound({ message: 'Remediation task not found' }));
        if (
          ![
            'create_search_access_path',
            'rebuild_search_access_path',
            'drop_search_access_path',
            'create_search_vector',
            'rebuild_search_vector',
          ].includes(row.kind)
        ) {
          return err(
            domainError.conflict({ message: 'Only search access path tasks can be cancelled' })
          );
        }
        const task = rowToTask(row);
        if (task.isErr()) return err(task.error);
        const cancelled = task.value.cancel(input.now);
        if (cancelled.isErr()) return err(cancelled.error);
        await trx
          .updateTable('table_query_remediation_task')
          .set({
            status: 'cancelled',
            locked_at: null,
            locked_by: null,
            last_modified_time: input.now,
          })
          .where('id', '=', input.taskId)
          .execute();
        return ok(cancelled.value);
      });
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to cancel table query remediation task'));
    }
  }

  async claimNextAccepted(
    _context: IExecutionContext,
    input: Parameters<TableQueryRemediationTaskRepository['claimNextAccepted']>[1]
  ): Promise<Result<TableQueryRemediationTask | undefined, DomainError>> {
    const general = input.scope === 'all';
    const repair = input.scope !== 'manual_search' && input.allowAutomaticRepair === true;
    const reclaim = input.scope !== 'manual_search' && input.allowAutomaticReclaim === true;
    const reservationCutoff = new Date(input.now.getTime() - 60_000);
    const disabledMaintenance = automaticMaintenanceKinds.filter((kind) => {
      // A manual-only poll cannot infer fleet permissions from its own restricted scope.
      if (input.scope === 'manual_search')
        return input.recoverableMaintenanceKinds?.includes(kind) === false;
      const granted = kind === 'drop_search_access_path' ? reclaim : repair;
      return !granted || !input.allowedKinds.includes(kind);
    });
    try {
      const result = await this.db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended('table-query-ops:claim', 0))`.execute(
          trx
        );
        if (disabledMaintenance.length) {
          // Park before counting slots. The expired timestamp fences delayed starts by ID
          // until a newly authorized claim replaces it. Keep the charged attempt and journal.
          await sql`
            UPDATE table_query_remediation_task
            SET status = 'queued', resume_attempt = true, locked_by = NULL,
                last_modified_time = ${input.now}
            WHERE id IN (
              SELECT id FROM table_query_remediation_task
              WHERE status = 'running' AND attempts > 0 AND locked_at < ${reservationCutoff}
                AND kind = ANY(${disabledMaintenance}::text[])
                AND payload->>'trigger' = CASE WHEN kind = 'drop_search_access_path'
                  THEN 'reclaim' ELSE 'schema_change' END
                AND pg_try_advisory_xact_lock(
                  hashtext('teable.table_query_ops.search_vector'), hashtext(table_id))
              FOR UPDATE SKIP LOCKED
            )
          `.execute(trx);
        }
        const claimed = await sql<TableQueryOpsDatabase['table_query_remediation_task']>`
        UPDATE table_query_remediation_task
        SET locked_by = ${input.workerId},
            locked_at = ${input.now},
            last_modified_time = ${input.now}
        WHERE id = (
          SELECT id
          FROM table_query_remediation_task
          WHERE (status IN ('queued', 'failed') OR (
              status = 'running'
              AND ((kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector')
                AND (execution_state IS NOT NULL OR payload->>'trigger' = 'schema_change'
                  OR (payload ->> 'trigger' = 'admin_search_access_path' AND payload ->> 'executionMode' = 'manual')))
                OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim')
                OR (kind = 'manual_investigation' AND payload->>'trigger' = 'admin_index')
                OR ${computedIndexTask})
            ))
            -- Re-evaluate grants for queued jobs, retries and abandoned running jobs alike.
            -- Manual permission never authorizes a historical, unmarked policy task.
            AND CASE
              WHEN payload ? 'computedIndex' THEN
                ${input.scope === 'manual_search' && input.allowManualIndexExecution && input.allowedKinds.includes('create_filter_index')}
                AND ${computedIndexTask}
              WHEN payload->>'trigger' = 'admin_search_access_path' THEN
                ${input.scope !== 'search_maintenance'} AND payload->>'executionMode' = 'manual'
                AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'drop_search_access_path')
              WHEN payload->>'trigger' = 'admin_index' THEN
                ${general} AND kind IN ('create_filter_index', 'create_sort_index', 'create_search_index',
                  'repair_index', 'manual_investigation')
              WHEN payload->>'trigger' = 'schema_change' THEN
                ${repair} AND kind IN ('rebuild_search_access_path', 'rebuild_search_vector')
                AND kind = ANY(${input.allowedKinds}::text[])
              WHEN payload->>'trigger' = 'reclaim' THEN
                ${reclaim} AND kind = 'drop_search_access_path' AND kind = ANY(${input.allowedKinds}::text[])
              ELSE ${general} AND payload->>'trigger' IS NULL
                AND kind = ANY(${input.allowedKinds}::text[])
                AND ${input.allowPolicyIndexExecution} AND kind IN
                  ('create_search_index', 'create_filter_index', 'create_sort_index', 'create_search_vector')
                AND EXISTS (
                  SELECT 1 FROM table_query_decision_log AS decision
                  WHERE decision.recommendation_id = table_query_remediation_task.recommendation_id
                    AND decision.table_id = table_query_remediation_task.table_id
                    AND decision.actor = 'system_policy'
                    AND decision.action = 'auto_accept'
                    AND decision.outcome = 'pending'
                )
            END
            AND (payload->>'trigger' IS DISTINCT FROM 'reclaim' OR (
              kind = 'drop_search_access_path' AND EXISTS (
                SELECT 1 FROM table_query_search_vector_config config
                WHERE config.table_id = table_query_remediation_task.table_id
                  AND config.candidate_key = table_query_remediation_task.payload->>'scopeKey'
                  AND config.status = 'disabled' AND (
                    (config.reclaim_drop_after <= ${input.now} AND config.reclaim_drop_queued_at IS NOT NULL)
                    OR ((table_query_remediation_task.status = 'running'
                        OR (table_query_remediation_task.status = 'queued'
                          AND table_query_remediation_task.resume_attempt
                          AND table_query_remediation_task.attempts > 0))
                      AND config.reclaim_drop_after IS NULL AND config.serving_snapshot IS NULL
                      AND config.last_inspection->'staleReasons' @> '["reclaimed_after_grace"]'::jsonb)
                  )
                  AND ((config.serving_snapshot IS NULL AND config.reclaim_drop_after IS NULL
                    AND config.last_inspection->'staleReasons' @> '["reclaimed_after_grace"]'::jsonb)
                    OR NOT EXISTS (SELECT 1 FROM table_meta serving
                    WHERE serving.id = config.table_id AND (
                      serving.search_index->>'definitionKey' = config.candidate_key
                      OR ((config.generated_column_name IS NULL
                        OR serving.search_index->>'indexName' = config.index_name
                        OR serving.search_index->>'generatedColumnName' = config.generated_column_name
                        OR serving.search_index->'document'->>'indexName' = config.index_name
                        OR serving.search_index->'document'->>'generatedColumnName' = config.generated_column_name)
                        AND (config.serving_snapshot->'residual'->>'indexName' IS NULL
                          OR serving.search_index->'residual'->>'indexName' = config.serving_snapshot->'residual'->>'indexName')))))
              )
            ))
            AND NOT EXISTS (
              SELECT 1 FROM table_query_remediation_task AS active
              WHERE active.table_id = table_query_remediation_task.table_id
                AND active.id <> table_query_remediation_task.id
                AND (active.status = 'running' OR (active.status IN ('queued', 'failed') AND active.locked_at >= ${reservationCutoff}))
            )
            AND (SELECT count(*) FROM table_query_remediation_task AS active
              WHERE active.id <> table_query_remediation_task.id
                AND (active.status = 'running' OR (active.status IN ('queued', 'failed') AND active.locked_at >= ${reservationCutoff}))) < 2
            AND (NOT ((payload->>'trigger' IS NOT DISTINCT FROM 'schema_change'
                AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector'))
              OR (kind = 'drop_search_access_path' AND payload->>'trigger' IS NOT DISTINCT FROM 'reclaim'))
              OR NOT EXISTS (
                SELECT 1 FROM table_query_remediation_task AS active
                WHERE active.id <> table_query_remediation_task.id
                  AND coalesce((SELECT space_id FROM base WHERE id = active.base_id), active.base_id) =
                    coalesce((SELECT space_id FROM base WHERE id = table_query_remediation_task.base_id), table_query_remediation_task.base_id)
                  AND (active.status = 'running' OR (active.status IN ('queued', 'failed')
                    AND active.locked_at >= ${reservationCutoff}))
              ))
            AND (attempts < max_attempts OR status = 'running' OR
              (status = 'queued' AND resume_attempt AND attempts > 0
                AND ((payload->>'trigger' = 'schema_change'
                  AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector'))
                  OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim'))))
            AND (locked_at IS NULL OR locked_at < ${reservationCutoff})
            AND (status <> 'running' OR pg_try_advisory_xact_lock(
              hashtext(CASE WHEN ${computedIndexTask} THEN ${COMPUTED_INDEX_LOCK_NAMESPACE}
                ELSE 'teable.table_query_ops.search_vector' END), hashtext(table_id)))
          ORDER BY CASE WHEN payload->>'trigger' = 'schema_change'
              OR (kind = 'drop_search_access_path' AND payload->>'trigger' = 'reclaim')
            THEN coalesce(last_modified_time, created_time) ELSE created_time END ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        RETURNING *
        `.execute(trx);
        // Scan at most once per 30 seconds per repository, only when no task was
        // claimed. One exhausted legacy task is made resumable per idle scan.
        if (repair && !claimed.rows.length && input.now.getTime() >= this.nextLegacyCoverageScan) {
          await sql`
            UPDATE table_query_remediation_task AS task
            SET status = 'queued', resume_attempt = true,
                payload = jsonb_set(task.payload, '{legacyConnectionRecovery}', 'true'::jsonb),
                last_modified_time = ${input.now}
            WHERE task.id = (
              SELECT failed.id FROM table_query_remediation_task AS failed
              WHERE failed.status = 'failed' AND failed.attempts >= failed.max_attempts
                AND failed.attempts > 0 AND failed.locked_at IS NULL AND failed.locked_by IS NULL
                AND failed.kind IN ('rebuild_search_access_path', 'rebuild_search_vector')
                AND failed.kind = ANY(${input.allowedKinds})
                AND failed.payload->>'trigger' = 'schema_change'
                AND failed.payload->>'legacyConnectionRecovery' IS NULL
                AND failed.last_error ~ '^(connect ECONNREFUSED [^;]+|database "[^"]+" is not currently accepting connections|timeout exceeded when trying to connect)(; task-owned search cleanup failed: (connect ECONNREFUSED [^;]+|database "[^"]+" is not currently accepting connections|timeout exceeded when trying to connect))?$'
                AND EXISTS (SELECT 1 FROM table_query_search_vector_config AS config
                  JOIN table_meta AS meta ON meta.id = config.table_id AND meta.deleted_time IS NULL
                  WHERE config.table_id = failed.table_id AND config.status = 'rebuild_pending'
                    AND config.candidate_key = failed.payload->>'configKey'
                    AND config.search_scope = failed.payload->>'configScope')
                AND NOT EXISTS (SELECT 1 FROM table_query_remediation_task AS active
                  WHERE active.table_id = failed.table_id AND active.id <> failed.id
                    AND active.status IN ('queued', 'running'))
              ORDER BY failed.kind, failed.created_time, failed.id
              FOR UPDATE SKIP LOCKED LIMIT 1
            )
          `.execute(trx);
          this.nextLegacyCoverageScan = input.now.getTime() + 30_000;
        }
        return claimed;
      });
      const row = result.rows[0];
      if (!row) return ok(undefined);
      return rowToTask(row);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to claim table query remediation task'));
    }
  }
}

export class PostgresTableQueryOpsLeaseRepository {
  constructor(private readonly db: Kysely<TableQueryOpsDatabase>) {}

  async acquire(
    _context: IExecutionContext,
    input: {
      readonly leaseKey: string;
      readonly ownerId: string;
      readonly ttlMs: number;
      readonly now: Date;
    }
  ): Promise<Result<boolean, DomainError>> {
    try {
      const expiresAt = new Date(input.now.getTime() + input.ttlMs);
      const result = await sql<{ lease_key: string }>`
        INSERT INTO table_query_ops_lease (lease_key, owner_id, expires_at, updated_time)
        VALUES (${input.leaseKey}, ${input.ownerId}, ${expiresAt}, ${input.now})
        ON CONFLICT (lease_key) DO UPDATE
        SET owner_id = excluded.owner_id,
            expires_at = excluded.expires_at,
            updated_time = excluded.updated_time
        WHERE table_query_ops_lease.expires_at <= ${input.now}
           OR table_query_ops_lease.owner_id = ${input.ownerId}
        RETURNING lease_key
      `.execute(this.db);
      return ok(result.rows.length > 0);
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to acquire table query ops lease'));
    }
  }
}

const rowToObservation = (
  row: TableQueryObservationRow
): Result<TableQueryObservationWindow, DomainError> => {
  const shape = TableQueryShape.create(row.shape);
  if (shape.isErr()) return err(shape.error);
  return TableQueryObservationWindow.create({
    spaceId: row.space_id ?? undefined,
    baseId: row.base_id,
    tableId: row.table_id,
    windowStart: row.window_start,
    windowSizeSeconds: Number(row.window_size_seconds),
    shapeHash: row.shape_hash,
    shape: shape.value,
    requestCount: Number(row.request_count),
    slowCount: Number(row.slow_count),
    timeoutCount: Number(row.timeout_count),
    dbErrorCount: Number(row.db_error_count),
    totalDurationMs: Number(row.total_duration_ms),
    maxDurationMs: Number(row.max_duration_ms),
    totalDbDurationMs:
      row.total_db_duration_ms === null ? undefined : Number(row.total_db_duration_ms),
    maxDbDurationMs: row.max_db_duration_ms === null ? undefined : Number(row.max_db_duration_ms),
    sqlDiagnostics: toSqlDiagnostics(row.sql_diagnostics),
  });
};

const toSqlDiagnostics = (value: unknown): ReadonlyArray<TableQuerySqlDiagnostic> | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is TableQuerySqlDiagnostic => {
    if (!item || typeof item !== 'object') {
      return false;
    }
    const diagnostic = item as Partial<TableQuerySqlDiagnostic>;
    return (
      typeof diagnostic.source === 'string' &&
      typeof diagnostic.statementKind === 'string' &&
      typeof diagnostic.fingerprint === 'string' &&
      typeof diagnostic.parameterCount === 'number' &&
      typeof diagnostic.sampled === 'boolean' &&
      (diagnostic.normalizedSql === undefined || typeof diagnostic.normalizedSql === 'string')
    );
  });
};

const rowToRecommendation = (
  row: TableQueryOpsDatabase['table_query_recommendation']
): Result<TableQueryRecommendation, DomainError> =>
  TableQueryRecommendation.rehydrate({
    id: row.id,
    spaceId: row.space_id ?? undefined,
    baseId: row.base_id,
    tableId: row.table_id,
    shapeHash: row.shape_hash,
    policyVersion: row.policy_version,
    status: row.status as never,
    riskLevel: row.risk_level as never,
    riskScore: row.risk_score,
    reasonCodes: row.reason_codes as never,
    remediationCandidates: row.remediation_candidates as never,
    snapshot: row.snapshot,
    createdTime: row.created_time ?? new Date(0),
    lastModifiedTime: row.last_modified_time ?? undefined,
  });

const rowToDecisionLogEntry = (
  row: TableQueryOpsDatabase['table_query_decision_log']
): Result<TableQueryDecisionLogEntry, DomainError> =>
  TableQueryDecisionLogEntry.rehydrate({
    id: row.id,
    baseId: row.base_id,
    tableId: row.table_id,
    scopeKey: row.scope_key,
    action: row.action as never,
    actor: row.actor as never,
    outcome: row.outcome as never,
    reasonCodes: row.reason_codes as never,
    recommendationId: row.recommendation_id ?? undefined,
    wouldAutoAccept: row.would_auto_accept,
    cooldownUntil: row.cooldown_until ?? undefined,
    decidedAt: row.decided_at,
    lastModifiedTime: row.last_modified_time ?? undefined,
  });

const rowToTask = (
  row: TableQueryOpsDatabase['table_query_remediation_task']
): Result<TableQueryRemediationTask, DomainError> =>
  TableQueryRemediationTask.rehydrate({
    id: row.id,
    recommendationId: row.recommendation_id ?? undefined,
    baseId: row.base_id,
    tableId: row.table_id,
    kind: row.kind as never,
    status: row.status as never,
    payload: row.payload,
    result: row.result ?? undefined,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    resumeAttempt: row.resume_attempt ?? false,
    lockedAt: row.locked_at ?? undefined,
    lockedBy: row.locked_by ?? undefined,
    lastError: row.last_error ?? undefined,
    createdTime: row.created_time ?? new Date(0),
    lastModifiedTime: row.last_modified_time ?? undefined,
  });
