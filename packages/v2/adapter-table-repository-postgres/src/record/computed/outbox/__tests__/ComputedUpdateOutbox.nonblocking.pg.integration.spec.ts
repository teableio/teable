import { readFile } from 'node:fs/promises';

import { createV2PostgresDb, hasPgDefault, loadPg } from '@teable/v2-adapter-db-postgres-pg';
import { PostgresUnitOfWorkTransaction } from '@teable/v2-adapter-db-postgres-shared';
import { ActorId, bindUnitOfWorkTransaction, startOperationAttribution } from '@teable/v2-core';
import type { ILogger } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { CompiledQuery, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  computedTimestampAsInstant,
  ComputedUpdatePauseRegistry,
} from '../../pause/ComputedUpdatePauseRegistry';
import { ComputedUpdateOutbox } from '../ComputedUpdateOutbox';
import type { ComputedUpdateOutboxTaskInput } from '../ComputedUpdateOutboxPayload';
import type { ComputedUpdateSeedTaskInput } from '../ComputedUpdateSeedPayload';
import {
  defaultComputedUpdateOutboxConfig,
  isSeedOutboxItem,
  isFieldBackfillOutboxItem,
} from '../IComputedUpdateOutbox';

/**
 * Proof tests for the non-blocking outbox lock behavior. They require a real Postgres
 * with two independent sessions: a holder session pins an advisory lock inside an open
 * transaction while the subject session runs enqueue/claim/release. With the previous
 * blocking pg_advisory_xact_lock implementation every one of these calls would hang
 * until the holder commits (i.e. the test would time out); the try-lock implementation
 * must return within milliseconds while the lock is STILL held.
 *
 * Run with:
 *   TZ=UTC TEABLE_V2_RUN_OUTBOX_LOCK_INTEGRATION=1 \
 *   PRISMA_DATABASE_URL=postgresql://user:pass@host:5432/db \
 *   pnpm --filter @teable/v2-adapter-table-repository-postgres exec vitest run \
 *     src/record/computed/outbox/__tests__/ComputedUpdateOutbox.nonblocking.pg.integration.spec.ts
 */
const runIntegration = process.env.TEABLE_V2_RUN_OUTBOX_LOCK_INTEGRATION === '1';
const adminDatabaseUrl = process.env.PRISMA_DATABASE_URL;
if (runIntegration && !adminDatabaseUrl) {
  throw new Error('TEABLE_V2_RUN_OUTBOX_LOCK_INTEGRATION=1 requires PRISMA_DATABASE_URL');
}
const describeNonBlocking = runIntegration ? describe : describe.skip;

/** Generous ceiling: non-blocking calls finish in milliseconds; blocking ones never do. */
const NON_BLOCKING_CEILING_MS = 3_000;

const unwrap = <T, E extends { message: string }>(result: {
  isErr(): boolean;
  _unsafeUnwrap(): T;
  _unsafeUnwrapErr(): E;
}): T => {
  if (result.isErr()) {
    throw new Error(`Expected Ok, got Err: ${result._unsafeUnwrapErr().message}`);
  }
  return result._unsafeUnwrap();
};

const BASE_ID = `bse${'a'.repeat(16)}`;
const SPACE_ID = `spc${'s'.repeat(16)}`;
const SEED_TABLE_ID = `tbl${'b'.repeat(16)}`;
const FIELD_ID = `fld${'c'.repeat(16)}`;

const createLogger = (): ILogger => ({
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child: () => createLogger(),
  scope: () => createLogger(),
});

const createTaskInput = (planHash: string): ComputedUpdateOutboxTaskInput => ({
  baseId: BASE_ID,
  seedTableId: SEED_TABLE_ID,
  seedRecordIds: ['rec1'],
  extraSeedRecords: [],
  beforeImageRecords: [],
  steps: [{ level: 0, tableId: SEED_TABLE_ID, fieldIds: [FIELD_ID] }],
  sameTableBatches: [
    {
      tableId: SEED_TABLE_ID,
      steps: [{ level: 0, tableId: SEED_TABLE_ID, fieldIds: [FIELD_ID] }],
      minLevel: 0,
      maxLevel: 0,
    },
  ],
  edges: [],
  estimatedComplexity: 1,
  changeType: 'update',
  planHash,
  dirtyStats: [{ tableId: SEED_TABLE_ID, recordCount: 1 }],
  runId: `run-${planHash}`,
  originRunIds: [],
  runTotalSteps: 1,
  runCompletedStepsBefore: 0,
  affectedTableIds: [SEED_TABLE_ID],
  affectedFieldIds: [FIELD_ID],
  syncMaxLevel: 0,
});

const buildMergeLockKey = (planHash: string): string =>
  `v2:outbox:${BASE_ID}:${SEED_TABLE_ID}:${planHash}:update`;

/**
 * Pin an advisory xact lock in an open transaction on `db` until the returned
 * release callback is invoked. Resolves only after the lock is actually held.
 */
const holdAdvisoryLock = async (
  db: Kysely<V1TeableDatabase>,
  key: string
): Promise<() => Promise<void>> => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markAcquired!: () => void;
  const acquired = new Promise<void>((resolve) => {
    markAcquired = resolve;
  });
  const holder = db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(
      ('x' || substr(md5(${key}), 1, 16))::bit(64)::bigint
    ), 'holder' as lock_scope_test_holder`.execute(trx);
    markAcquired();
    await released;
  });
  await acquired;
  return async () => {
    release();
    await holder;
  };
};

const createFrozenClockDb = async (connectionString: string, getClock: () => Date) => {
  const pg = await loadPg();
  const Pool = pg.Pool ?? (hasPgDefault(pg) ? pg.default.Pool : undefined);
  if (!Pool) throw new Error('Missing pg.Pool');
  const pool = new Pool({ connectionString });
  const rewrite = (query: unknown) => {
    const frozen = `timestamptz '${getClock().toISOString()}'`;
    if (typeof query === 'string') return query.replaceAll('statement_timestamp()', frozen);
    if (query && typeof query === 'object' && 'text' in query && typeof query.text === 'string') {
      return { ...query, text: query.text.replaceAll('statement_timestamp()', frozen) };
    }
    return query;
  };
  const origQuery = pool.query.bind(pool);
  pool.query = ((q: unknown, ...rest: unknown[]) =>
    (origQuery as (...args: unknown[]) => unknown)(rewrite(q), ...rest)) as typeof pool.query;
  const origConnect = pool.connect.bind(pool);
  pool.connect = (async (...args: unknown[]) => {
    const client = await (origConnect as (...a: unknown[]) => Promise<Record<string, unknown>>)(
      ...args
    );
    if (!client.__clockPatched) {
      client.__clockPatched = true;
      const origClientQuery = (client.query as (...a: unknown[]) => unknown).bind(client);
      client.query = (q: unknown, ...rest: unknown[]) => origClientQuery(rewrite(q), ...rest);
    }
    return client;
  }) as typeof pool.connect;
  const frozenDb = await createV2PostgresDb<V1TeableDatabase>(
    { pg: { connectionString } },
    { pool }
  );
  return {
    db: frozenDb,
    destroy: async () => {
      await frozenDb.destroy();
      await pool.end();
    },
  };
};

describeNonBlocking('ComputedUpdateOutbox non-blocking locks (pg integration)', () => {
  const tempDbName = `outbox_lock_it_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  let tempConnectionString: string;
  let adminDb: Kysely<V1TeableDatabase>;
  let db: Kysely<V1TeableDatabase>;
  let holderDb: Kysely<V1TeableDatabase>;
  let nonUtcDb: Kysely<V1TeableDatabase>;
  let outbox: ComputedUpdateOutbox;

  beforeAll(async () => {
    adminDb = await createV2PostgresDb<V1TeableDatabase>({
      pg: { connectionString: adminDatabaseUrl! },
    });
    await sql.raw(`create database "${tempDbName}"`).execute(adminDb);

    const tempUrl = new URL(adminDatabaseUrl!);
    tempUrl.pathname = `/${tempDbName}`;
    tempConnectionString = tempUrl.toString();
    db = await createV2PostgresDb<V1TeableDatabase>({
      pg: { connectionString: tempConnectionString },
    });
    holderDb = await createV2PostgresDb<V1TeableDatabase>({
      pg: { connectionString: tempConnectionString },
    });
    tempUrl.searchParams.set('options', '-c timezone=Asia/Singapore');
    nonUtcDb = await createV2PostgresDb<V1TeableDatabase>({
      pg: { connectionString: tempUrl.toString() },
    });
    const timestamp = sql`timestamp(3)`;
    const utcNow = sql`(now() at time zone 'UTC')`;

    await db.schema
      .createTable('space')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('name', 'text')
      .execute();
    await db.schema
      .createTable('space_data_db_binding')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('space_id', 'text', (col) => col.notNull())
      .addColumn('mode', 'text', (col) => col.notNull())
      .addColumn('state', 'text', (col) => col.notNull())
      .execute();
    await db.schema
      .createTable('base')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('space_id', 'text', (col) => col.notNull())
      .addColumn('name', 'text')
      .execute();
    await db.schema
      .createTable('table_meta')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('base_id', 'text', (col) => col.notNull())
      .addColumn('name', 'text')
      .addColumn('deleted_time', 'timestamptz')
      .execute();
    await sql`create table field (id text primary key, table_id text not null, name text, deleted_time timestamptz)`.execute(
      db
    );
    await sql`insert into field (id, table_id, name) values (${FIELD_ID}, ${SEED_TABLE_ID}, 'Total')`.execute(
      db
    );
    await db.schema
      .createTable('computed_update_outbox')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('worker_lane', 'text', (col) => col.notNull().defaultTo('production'))
      .addColumn('base_id', 'text', (col) => col.notNull())
      .addColumn('seed_table_id', 'text', (col) => col.notNull())
      .addColumn('seed_record_ids', sql`jsonb`)
      .addColumn('change_type', 'text', (col) => col.notNull())
      .addColumn('steps', sql`jsonb`)
      .addColumn('edges', sql`jsonb`)
      .addColumn('status', 'text', (col) => col.notNull())
      .addColumn('attempts', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('max_attempts', 'integer', (col) => col.notNull().defaultTo(8))
      .addColumn('next_run_at', timestamp, (col) => col.notNull().defaultTo(utcNow))
      .addColumn('locked_at', timestamp)
      .addColumn('locked_by', 'text')
      .addColumn('last_error', 'text')
      .addColumn('estimated_complexity', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('plan_hash', 'text', (col) => col.notNull())
      .addColumn('dirty_stats', sql`jsonb`)
      .addColumn('affected_table_ids', sql`text[]`, (col) =>
        col.notNull().defaultTo(sql`ARRAY[]::text[]`)
      )
      .addColumn('affected_field_ids', sql`text[]`, (col) =>
        col.notNull().defaultTo(sql`ARRAY[]::text[]`)
      )
      .addColumn('sync_max_level', 'integer')
      .addColumn('run_id', 'text', (col) => col.notNull())
      .addColumn('origin_run_ids', sql`text[]`, (col) =>
        col.notNull().defaultTo(sql`ARRAY[]::text[]`)
      )
      .addColumn('run_total_steps', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('run_completed_steps_before', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('source_changed_at', timestamp)
      .addColumn('stage_depth', 'integer', (col) => col.notNull().defaultTo(0))
      .addColumn('predecessor_task_id', 'text')
      .addColumn('created_at', timestamp, (col) => col.notNull().defaultTo(utcNow))
      .addColumn('updated_at', timestamp, (col) => col.notNull().defaultTo(utcNow))
      .execute();
    await db.schema
      .createTable('computed_update_dead_letter')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('worker_lane', 'text', (col) => col.notNull().defaultTo('production'))
      .addColumn('base_id', 'text', (col) => col.notNull())
      .addColumn('seed_table_id', 'text', (col) => col.notNull())
      .addColumn('change_type', 'text', (col) => col.notNull())
      .addColumn('run_id', 'text', (col) => col.notNull())
      .addColumn('origin_run_ids', sql`text[]`, (col) =>
        col.notNull().defaultTo(sql`ARRAY[]::text[]`)
      )
      .addColumn('predecessor_task_id', 'text')
      .execute();
    await db.schema
      .createTable('computed_update_outbox_seed')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('task_id', 'text', (col) => col.notNull())
      .addColumn('table_id', 'text', (col) => col.notNull())
      .addColumn('record_id', 'text', (col) => col.notNull())
      .execute();
    await sql`
      CREATE UNIQUE INDEX "computed_update_outbox_seed_task_id_table_id_record_id_key"
      ON "computed_update_outbox_seed"("task_id", "table_id", "record_id")
    `.execute(db);

    await db.schema
      .createTable('computed_update_stage_ledger')
      .ifNotExists()
      .addColumn('scope_id', 'text', (col) => col.notNull())
      .addColumn('kind', 'text', (col) => col.notNull())
      .addColumn('table_id', 'text', (col) => col.notNull())
      .addColumn('record_id', 'text', (col) => col.notNull())
      .addColumn('seq', 'bigint', (col) => col.notNull().defaultTo(0))
      .addPrimaryKeyConstraint('computed_update_stage_ledger_pkey', [
        'scope_id',
        'kind',
        'table_id',
        'record_id',
      ])
      .execute();
    await db.schema
      .createTable('computed_update_change_frontier')
      .addColumn('scope_id', 'text', (col) => col.notNull())
      .addColumn('kind', 'text', (col) => col.notNull())
      .addColumn('table_id', 'text', (col) => col.notNull())
      .addColumn('record_id', 'text', (col) => col.notNull())
      .addColumn('field_id', 'text', (col) => col.notNull())
      .addPrimaryKeyConstraint('computed_update_change_frontier_pkey', [
        'scope_id',
        'kind',
        'table_id',
        'record_id',
        'field_id',
      ])
      .execute();
    await sql`
      CREATE UNIQUE INDEX "computed_update_outbox_pending_unique_idx"
      ON "computed_update_outbox"("base_id", "seed_table_id", "plan_hash", "change_type")
      WHERE "status" = 'pending'
    `.execute(db);
    await db.schema
      .createTable('computed_update_pause_scope')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('scope_type', 'text', (col) => col.notNull())
      .addColumn('scope_id', 'text', (col) => col.notNull())
      .addColumn('paused_at', timestamp, (col) => col.notNull().defaultTo(utcNow))
      .addColumn('paused_by', 'text')
      .addColumn('resume_at', timestamp)
      .addColumn('reason', 'text')
      .addCheckConstraint(
        'computed_update_pause_scope_scope_type_check',
        sql`scope_type in ('space', 'base', 'table')`
      )
      .addColumn('write_policy', 'text', (col) => col.notNull().defaultTo('allow_bounded'))
      .addColumn('updated_at', timestamp, (col) => col.notNull().defaultTo(utcNow))
      .addColumn('updated_by', 'text')
      .execute();

    // Upgrade the original tenant constraint, then exercise the real control API.
    const migration = await readFile(
      new URL(
        '../../../../../../../db-data-prisma/prisma/migrations/20261213000000_add_computed_pause_field_controls/migration.sql',
        import.meta.url
      ),
      'utf8'
    );
    await db.executeQuery(CompiledQuery.raw(migration));
    const historyMigration = await readFile(
      new URL(
        '../../../../../../../db-data-prisma/prisma/migrations/20260823080000_add_computed_outbox_lineage_and_run_history/migration.sql',
        import.meta.url
      ),
      'utf8'
    );
    await db.executeQuery(CompiledQuery.raw(historyMigration));
    await sql`create unique index pause_scope_key on computed_update_pause_scope (scope_type, scope_id)`.execute(
      db
    );

    outbox = new ComputedUpdateOutbox(
      db,
      { ...defaultComputedUpdateOutboxConfig, seedInlineLimit: 0 },
      createLogger(),
      db
    );
  }, 60_000);

  afterAll(async () => {
    await nonUtcDb?.destroy();
    await holderDb?.destroy();
    await db?.destroy();
    if (adminDb) {
      await sql.raw(`drop database if exists "${tempDbName}" with (force)`).execute(adminDb);
      await adminDb.destroy();
    }
  });

  beforeEach(async () => {
    await db.deleteFrom('computed_update_run_history').execute();
    await sql`delete from computed_update_pause_scope`.execute(db);
    await db.deleteFrom('computed_update_change_frontier').execute();
    await db.deleteFrom('computed_update_stage_ledger').execute();
    await db.deleteFrom('computed_update_outbox_seed').execute();
    await db.deleteFrom('computed_update_outbox').execute();
    await db.deleteFrom('table_meta').execute();
    await db.deleteFrom('base').execute();
    await db.deleteFrom('space').execute();
    // The fixture creates only the routing columns of the metadata tables.
    await sql`insert into space (id, name) values (${SPACE_ID}, 'Space')`.execute(db);
    await sql`insert into base (id, space_id, name) values (${BASE_ID}, ${SPACE_ID}, 'Base')`.execute(
      db
    );
    await sql`insert into table_meta (id, base_id, name) values (${SEED_TABLE_ID}, ${BASE_ID}, 'Seed')`.execute(
      db
    );
  });

  it('Y7325 revokes a running claim and restores the original seed only for the current lease', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('running')));
    const active = unwrap(await outbox.claimById({ taskId, workerId: 'old-worker' }))!;
    const pause = unwrap(await registry.pauseScope({ scopeType: 'field', scopeId: FIELD_ID }));
    const held = unwrap(await registry.cancelField({ fieldId: FIELD_ID }));
    expect(held).toMatchObject({ parkedTaskCount: 1, lease: { mode: 'cancel', resumeAt: null } });
    expect(unwrap(await outbox.markDone(active))).toBe(false);
    expect(unwrap(await registry.releaseLease({ leaseId: pause.id }))).toBe(false);
    expect(
      unwrap(
        await outbox.claimById({ taskId, workerId: 'too-early', allowProcessingTakeover: true })
      )
    ).toBeNull();
    expect(unwrap(await registry.releaseLease({ leaseId: held.lease.id }))).toBe(true);
    const resumed = unwrap(await outbox.claimById({ taskId, workerId: 'new-worker' }));
    expect(resumed).toMatchObject({ id: taskId, seedRecordIds: ['rec1'], runId: active.runId });
  });

  it.each([-1, 1])(
    'Y7325 uses database time with application clock offset %i',
    async (direction) => {
      const clockOutbox = new ComputedUpdateOutbox(
        nonUtcDb,
        {
          ...defaultComputedUpdateOutboxConfig,
          runHistoryRetentionMs: 0,
          baseBackoffMs: 60_000,
        },
        createLogger()
      );
      const registry = new ComputedUpdatePauseRegistry(nonUtcDb, createLogger());
      const readDatabaseClock = async () => {
        const { rows } = await sql<{ now: Date; zone: string }>`
        select statement_timestamp()::timestamptz(3) as now, current_setting('TimeZone') as zone
      `.execute(nonUtcDb);
        expect(rows[0].zone).toBe('Asia/Singapore');
        return rows[0].now.getTime();
      };
      const beforeEnqueue = await readDatabaseClock();

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(beforeEnqueue + direction * 10 * 60_000);
        const { taskId } = unwrap(await clockOutbox.enqueueOrMerge(createTaskInput('clock-skew')));
        expect(unwrap(await clockOutbox.getTaskClaimEligibility(taskId))).toEqual({
          status: 'eligible',
        });
        const scope = { scopeType: 'field', scopeId: FIELD_ID } as const;
        const pause = unwrap(await registry.pauseScope(scope));
        expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toMatchObject({
          id: pause.id,
          active: true,
        });
        expect(unwrap(await clockOutbox.claimById({ taskId, workerId: 'paused' }))).toBeNull();
        const { lease } = unwrap(await registry.cancelField({ fieldId: FIELD_ID }));
        expect(unwrap(await registry.releaseLease({ leaseId: lease.id }))).toBe(true);
        expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toBeNull();
        const wake = unwrap(await clockOutbox.getNextPendingWakeup(BASE_ID));
        expect(wake).toMatchObject({ taskId });
        expect(wake!.relayDueBeforeMs).toBeGreaterThanOrEqual(beforeEnqueue);

        const task = unwrap(await clockOutbox.claimById({ taskId, workerId: 'after-release' }))!;
        expect(task.id).toBe(taskId);
        expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toMatchObject({
          status: 'deferred',
          reason: 'active_lease',
        });
        const beforeHeartbeat = await readDatabaseClock();
        expect(task.lockedAt!.getTime()).toBeGreaterThanOrEqual(beforeEnqueue);
        expect(task.lockedAt!.getTime()).toBeLessThanOrEqual(beforeHeartbeat);
        expect(
          unwrap(await clockOutbox.renewLease({ taskIds: [taskId], leaseOwner: task.lockedBy! }))
        ).toEqual([taskId]);
        expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toMatchObject({
          status: 'deferred',
          reason: 'active_lease',
        });
        expect(unwrap(await outbox.claimById({ taskId, workerId: 'competing' }))).toBeNull();
        expect(unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 1 }))).toEqual([]);
        const heartbeat = await db
          .selectFrom('computed_update_outbox')
          .select(computedTimestampAsInstant(sql.ref('locked_at')).as('locked_at'))
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow();
        expect(heartbeat.locked_at!.getTime()).toBeGreaterThanOrEqual(beforeHeartbeat);
        expect(heartbeat.locked_at!.getTime()).toBeLessThanOrEqual(await readDatabaseClock());

        expect(
          unwrap(await clockOutbox.releaseForRetry({ task, reason: 'lock busy', retryDelayMs: 0 }))
        ).toBe(true);
        expect(unwrap(await clockOutbox.getTaskClaimEligibility(taskId))).toEqual({
          status: 'eligible',
        });
        const beforeRetry = await readDatabaseClock();
        const reclaimed = unwrap(await clockOutbox.claimById({ taskId, workerId: 'released' }))!;
        expect(unwrap(await clockOutbox.markFailed(reclaimed, 'transient failure'))).toBe(true);
        const retry = await db
          .selectFrom('computed_update_outbox')
          .select([
            computedTimestampAsInstant(sql.ref('next_run_at')).as('next_run_at'),
            computedTimestampAsInstant(sql.ref('updated_at')).as('updated_at'),
          ])
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow();
        expect(retry.updated_at.getTime()).toBeGreaterThanOrEqual(beforeRetry);
        expect(retry.updated_at.getTime()).toBeLessThanOrEqual(await readDatabaseClock());
        const retryDelay = retry.next_run_at.getTime() - retry.updated_at.getTime();
        expect(retryDelay).toBeGreaterThanOrEqual(30_000);
        expect(retryDelay).toBeLessThan(90_000);
        expect(unwrap(await clockOutbox.getTaskClaimEligibility(taskId))).toEqual({
          status: 'deferred',
          reason: 'not_due',
          retryAt: retry.next_run_at,
        });
        // Make the retry due without waiting or overriding the next claim's clock.
        await db
          .updateTable('computed_update_outbox')
          .set({ next_run_at: sql<Date>`updated_at` })
          .where('id', '=', taskId)
          .execute();
        const retried = unwrap(await clockOutbox.claimById({ taskId, workerId: 'retry' }))!;
        expect(
          unwrap(await clockOutbox.renewLease({ taskIds: [taskId], leaseOwner: retried.lockedBy! }))
        ).toEqual([taskId]);
        expect(unwrap(await clockOutbox.markDone(retried))).toBe(true);
        const history = await db
          .selectFrom('computed_update_run_history')
          .select([
            computedTimestampAsInstant(sql.ref('enqueued_at')).as('enqueued_at'),
            computedTimestampAsInstant(sql.ref('started_at')).as('started_at'),
            computedTimestampAsInstant(sql.ref('completed_at')).as('completed_at'),
            'duration_ms',
          ])
          .where('task_id', '=', taskId)
          .executeTakeFirstOrThrow();
        expect(history.enqueued_at.getTime()).toBeGreaterThanOrEqual(beforeEnqueue);
        expect(history.enqueued_at.getTime()).toBeLessThanOrEqual(history.started_at!.getTime());
        expect(history.started_at).toEqual(retried.lockedAt);
        expect(history.completed_at.getTime()).toBeGreaterThanOrEqual(
          history.started_at!.getTime()
        );
        expect(history.completed_at.getTime()).toBeLessThanOrEqual(await readDatabaseClock());
        expect(history.duration_ms).toBe(
          history.completed_at.getTime() - history.started_at!.getTime()
        );
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('T8990 same-zone renewed owner stays exclusive through the second 01:00 hour', async () => {
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('lease-clock-param')));
    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: new Date(0) })
      .where('id', '=', taskId)
      .execute();
    const first = unwrap(
      await outbox.claimById({
        taskId,
        workerId: 'first',
        now: new Date('2026-11-01T09:00:10Z'),
      })
    )!;
    expect(first.id).toBe(taskId);
    const heartbeat = new Date('2026-11-01T09:00:30Z');
    expect(
      unwrap(
        await outbox.renewLease({
          taskIds: [taskId],
          leaseOwner: first.lockedBy!,
          now: heartbeat,
        })
      )
    ).toEqual([taskId]);
    const other = new ComputedUpdateOutbox(
      holderDb,
      defaultComputedUpdateOutboxConfig,
      createLogger(),
      holderDb
    );
    const second = unwrap(
      await other.claimById({
        taskId,
        workerId: 'other',
        now: new Date(heartbeat.getTime() + 5000),
      })
    );
    expect(second?.id ?? null).toBeNull();
    expect(
      unwrap(
        await other.claimBatch({
          workerId: 'batch-other',
          limit: 1,
          now: new Date(heartbeat.getTime() + 5000),
        })
      )
    ).toEqual([]);
    const expired = unwrap(
      await other.claimById({
        taskId,
        workerId: 'after-lease',
        now: new Date(
          heartbeat.getTime() + defaultComputedUpdateOutboxConfig.processingLeaseMs + 5000
        ),
      })
    );
    expect(expired?.id).toBe(taskId);
  });

  it('T8990 keeps field pauses and existing UTC holds monotonic across fall-back', async () => {
    let clock = new Date('2026-11-01T08:58:00.000Z');
    const primary = await createFrozenClockDb(tempConnectionString, () => clock);
    const peer = await createFrozenClockDb(tempConnectionString, () => clock);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const setClock = (iso: string) => {
        clock = new Date(iso);
        vi.setSystemTime(clock);
      };
      setClock('2026-11-01T08:58:00.000Z');
      const primaryOutbox = new ComputedUpdateOutbox(
        primary.db,
        { ...defaultComputedUpdateOutboxConfig, seedInlineLimit: 0 },
        createLogger(),
        primary.db
      );
      const peerOutbox = new ComputedUpdateOutbox(
        peer.db,
        { ...defaultComputedUpdateOutboxConfig, seedInlineLimit: 0 },
        createLogger(),
        peer.db
      );
      const registry = new ComputedUpdatePauseRegistry(primary.db, createLogger());

      const { taskId } = unwrap(await primaryOutbox.enqueueOrMerge(createTaskInput('dst-pause')));
      const pause = unwrap(
        await registry.pauseScope({
          scopeType: 'field',
          scopeId: FIELD_ID,
          durationMs: 5 * 60_000,
        })
      );
      const expectedResumeAt = new Date('2026-11-01T09:03:00.000Z');
      expect(pause.resumeAt).toEqual(expectedResumeAt);

      // Five seconds into the hold: still 01:58:05 PDT, while resumeAt is 01:03:00 PST (09:03Z).
      setClock('2026-11-01T08:58:05.000Z');
      expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toMatchObject({
        id: pause.id,
        active: true,
        resumeAt: expectedResumeAt,
      });
      expect(unwrap(await peerOutbox.getTaskClaimEligibility(taskId))).toEqual({
        status: 'deferred',
        reason: 'paused',
        retryAt: expectedResumeAt,
      });
      expect(unwrap(await peerOutbox.getNextPendingWakeup(BASE_ID))).toBeNull();
      expect(unwrap(await peerOutbox.claimById({ taskId, workerId: 'paused-by-id' }))).toBeNull();
      expect(unwrap(await peerOutbox.claimBatch({ workerId: 'paused-batch', limit: 1 }))).toEqual(
        []
      );

      // Existing UTC pause row (as written by Prisma / TZ=UTC workers) stays active through 09:00:35Z.
      setClock('2026-11-01T09:00:35.000Z');
      expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toMatchObject({
        id: pause.id,
        active: true,
        resumeAt: expectedResumeAt,
      });
      expect(unwrap(await peerOutbox.claimById({ taskId, workerId: 'still-paused' }))).toBeNull();

      // Once 09:03Z passes, the hold expires and the task becomes claimable.
      setClock('2026-11-01T09:03:01.000Z');
      expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toBeNull();
      expect(unwrap(await peerOutbox.getNextPendingWakeup(BASE_ID))).toMatchObject({ taskId });
      const claimedAfterPause = unwrap(
        await primaryOutbox.claimById({ taskId, workerId: 'after-pause' })
      )!;
      expect(claimedAfterPause.id).toBe(taskId);
      expect(unwrap(await primaryOutbox.markDone(claimedAfterPause))).toBe(true);
    } finally {
      vi.useRealTimers();
      await peer.destroy();
      await primary.destroy();
    }
  });

  it('T8990 keeps SQL-clock heartbeats and UTC leases exclusive across fall-back', async () => {
    let clock = new Date('2026-11-01T09:00:10.000Z');
    const primary = await createFrozenClockDb(tempConnectionString, () => clock);
    const peer = await createFrozenClockDb(tempConnectionString, () => clock);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const setClock = (iso: string) => {
        clock = new Date(iso);
        vi.setSystemTime(clock);
      };
      setClock('2026-11-01T09:00:10.000Z');
      const primaryOutbox = new ComputedUpdateOutbox(
        primary.db,
        { ...defaultComputedUpdateOutboxConfig, seedInlineLimit: 0 },
        createLogger(),
        primary.db
      );
      const peerOutbox = new ComputedUpdateOutbox(
        peer.db,
        { ...defaultComputedUpdateOutboxConfig, seedInlineLimit: 0 },
        createLogger(),
        peer.db
      );

      // SQL-clock heartbeat (without explicit `now`) during the second 01:00 hour (09:00:30Z).
      const { taskId: leaseTaskId } = unwrap(
        await primaryOutbox.enqueueOrMerge(createTaskInput('dst-sql-heartbeat'))
      );
      const owner = unwrap(await primaryOutbox.claimById({ taskId: leaseTaskId, workerId: 'w1' }))!;
      expect(owner.lockedAt).toEqual(new Date('2026-11-01T09:00:10.000Z'));

      setClock('2026-11-01T09:00:30.000Z');
      expect(
        unwrap(
          await primaryOutbox.renewLease({ taskIds: [leaseTaskId], leaseOwner: owner.lockedBy! })
        )
      ).toEqual([leaseTaskId]);

      setClock('2026-11-01T09:00:35.000Z');
      expect(unwrap(await peerOutbox.getTaskClaimEligibility(leaseTaskId))).toEqual({
        status: 'deferred',
        reason: 'active_lease',
        retryAt: new Date(
          new Date('2026-11-01T09:00:30.000Z').getTime() +
            defaultComputedUpdateOutboxConfig.processingLeaseMs
        ),
      });
      expect(
        unwrap(await peerOutbox.claimById({ taskId: leaseTaskId, workerId: 'w2' }))
      ).toBeNull();
      expect(unwrap(await peerOutbox.claimBatch({ workerId: 'w2-batch', limit: 1 }))).toEqual([]);

      // Existing UTC processing row stored directly in SQL stays protected until its lease expires.
      await sql`
        update computed_update_outbox
        set locked_at = timestamp '2026-11-01 09:00:30.000'
        where id = ${leaseTaskId}
      `.execute(primary.db);
      expect(
        unwrap(await peerOutbox.claimById({ taskId: leaseTaskId, workerId: 'w3' }))
      ).toBeNull();

      setClock('2026-11-01T09:02:35.000Z');
      const reclaimed = unwrap(
        await peerOutbox.claimById({ taskId: leaseTaskId, workerId: 'w3-reclaim' })
      );
      expect(reclaimed?.id).toBe(leaseTaskId);
    } finally {
      vi.useRealTimers();
      await peer.destroy();
      await primary.destroy();
    }
  });

  it('Y7325 rejects replacing a 60-minute field pause with a 5-minute pause', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('long-field-pause')));
    const { taskId: retryTaskId } = unwrap(
      await outbox.enqueueOrMerge(createTaskInput('later-retry'))
    );
    const scope = { scopeType: 'field', scopeId: FIELD_ID } as const;
    const minute = 60_000;
    const original = unwrap(await registry.pauseScope({ ...scope, durationMs: 60 * minute }));
    const retryAt = new Date(original.pausedAt.getTime() + 90 * minute);
    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: retryAt, last_error: 'Transient failure' })
      .where('id', '=', retryTaskId)
      .execute();

    const replacement = await registry.pauseScope({ ...scope, durationMs: 5 * minute });
    expect(replacement._unsafeUnwrapErr().code).toBe('computed.field_pause_cannot_shorten');
    expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toMatchObject({
      id: original.id,
      resumeAt: original.resumeAt,
    });
    expect(
      unwrap(
        await outbox.claimById({
          taskId,
          workerId: 'before-original-expiry',
          now: new Date(original.pausedAt.getTime() + 6 * minute),
        })
      )
    ).toBeNull();
    const now = original.resumeAt!;
    const due = unwrap(await outbox.claimById({ taskId, workerId: 'at-expiry', now }));
    expect(due).toMatchObject({ id: taskId });
    expect(unwrap(await outbox.markDone(due!))).toBe(true);
    expect(
      unwrap(await outbox.claimById({ taskId: retryTaskId, workerId: 'before-retry', now }))
    ).toBeNull();
    expect(
      unwrap(await outbox.claimById({ taskId: retryTaskId, workerId: 'at-retry', now: retryAt }))
    ).toMatchObject({ id: retryTaskId });
  });

  it('Y7325 fences the old lease after resuming and pausing for less time', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('pause-again')));
    const scope = { scopeType: 'field', scopeId: FIELD_ID } as const;
    const original = unwrap(await registry.pauseScope({ ...scope, durationMs: 60 * 60_000 }));
    expect(unwrap(await registry.releaseLease({ leaseId: original.id }))).toBe(true);

    const shorter = unwrap(await registry.pauseScope({ ...scope, durationMs: 5 * 60_000 }));
    expect(unwrap(await registry.releaseLease({ leaseId: original.id }))).toBe(false);
    const expiry = shorter.pausedAt.getTime() + 5 * 60_000;
    const claim = (now: number) =>
      outbox.claimById({ taskId, workerId: 'after-repause', now: new Date(now) });
    expect(unwrap(await claim(expiry - 1))).toBeNull();
    expect(unwrap(await claim(expiry))).toMatchObject({ id: taskId, seedRecordIds: ['rec1'] });
  });

  it.each([15, 90])(
    'Y7325 retains a %i-minute retry across release and a shorter pause',
    async (minutes) => {
      const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
      const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('retry-deadline')));
      const retryAt = new Date(Date.now() + minutes * 60_000);
      await db
        .updateTable('computed_update_outbox')
        .set({ next_run_at: retryAt, last_error: 'Transient failure' })
        .where('id', '=', taskId)
        .execute();
      const scope = { scopeType: 'field', scopeId: FIELD_ID } as const;
      const original = unwrap(await registry.pauseScope({ ...scope, durationMs: 60 * 60_000 }));
      expect(unwrap(await registry.releaseLease({ leaseId: original.id }))).toBe(true);
      unwrap(await registry.pauseScope({ ...scope, durationMs: 5 * 60_000 }));
      const claim = (now: Date) => outbox.claimById({ taskId, workerId: 'retry', now });
      expect(unwrap(await claim(new Date(retryAt.getTime() - 1)))).toBeNull();
      expect(unwrap(await claim(retryAt))).toMatchObject({ id: taskId });
    }
  );

  it('Y7325 fences pre-upgrade partial work without overwriting its changed outputs', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('legacy-partial')));
    await db
      .updateTable('computed_update_outbox')
      .set({
        affected_field_ids: [],
        dirty_stats: sql`dirty_stats || '{"ledgerScopeId":"prior-task","partialStageBudget":{"maxSteps":1,"maxFields":1,"maxEdges":1}}'::jsonb`,
      })
      .where('id', '=', taskId)
      .execute();
    const { lease, parkedTaskCount } = unwrap(await registry.cancelField({ fieldId: FIELD_ID }));
    expect(parkedTaskCount).toBe(1);
    const claim = { taskId, workerId: 'legacy', allowProcessingTakeover: true };
    expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toMatchObject({
      status: 'deferred',
      reason: 'paused',
      retryAt: null,
    });
    expect(unwrap(await outbox.claimById(claim))).toBeNull();
    expect(unwrap(await registry.releaseLease({ leaseId: lease.id }))).toBe(true);
    expect(unwrap(await outbox.claimById(claim))).toMatchObject({
      id: taskId,
      affectedFieldIds: [],
      ledgerScopeId: 'prior-task',
    });
  });

  it('Y7325 excludes legacy edge targets from batch claims and rejects mixed cancellation', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const other = `fld${'d'.repeat(16)}`;
    const lease = unwrap(await registry.pauseScope({ scopeType: 'field', scopeId: FIELD_ID }));
    const { taskId } = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('legacy-edge'),
        affectedFieldIds: [other],
        steps: [{ level: 0, tableId: SEED_TABLE_ID, fieldIds: [other] }],
        sameTableBatches: undefined,
        edges: [
          {
            fromTableId: SEED_TABLE_ID,
            toTableId: SEED_TABLE_ID,
            fromFieldId: other,
            toFieldId: other,
            propagationTargetFieldIds: [other, FIELD_ID],
            order: 0,
          },
        ],
        ledgerScopeId: 'older-owner',
        partialStageBudget: { maxSteps: 1, maxFields: 2, maxEdges: 1 },
      })
    );
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))).toBeNull();
    expect(unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 1 }))).toEqual([]);
    const cancellation = await registry.cancelField({ fieldId: FIELD_ID });
    expect(cancellation._unsafeUnwrapErr().code).toBe('computed.field_cancel_unsafe');
    expect(unwrap(await registry.releaseLease({ leaseId: lease.id }))).toBe(true);
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))).toMatchObject({ taskId });
  });

  it('Y7325 checks mixed tasks in the routed tenant schema before cancellation', async () => {
    await sql`create schema tenant_controls`.execute(db);
    await sql`create table tenant_controls.computed_update_outbox
      (like public.computed_update_outbox including all)`.execute(db);
    await sql`create table tenant_controls.computed_update_pause_scope
      (like public.computed_update_pause_scope including all)`.execute(db);
    const registry = new ComputedUpdatePauseRegistry(
      db.withSchema('tenant_controls'),
      createLogger(),
      db
    );
    await sql`insert into tenant_controls.computed_update_outbox
      (id, base_id, seed_table_id, change_type, status, plan_hash, run_id, affected_field_ids)
      values ('mixed', ${BASE_ID}, ${SEED_TABLE_ID}, 'update', 'pending', 'tenant', 'tenant',
        array[${FIELD_ID}, 'other'])`.execute(db);
    expect((await registry.cancelField({ fieldId: FIELD_ID }))._unsafeUnwrapErr().code).toBe(
      'computed.field_cancel_unsafe'
    );
    expect(unwrap(await registry.getActiveFieldPause([FIELD_ID]))).toBeNull();
  });

  it('Y7325 keeps a legacy parked seed fenced without assuming it has one output', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const { taskId } = unwrap(await outbox.enqueueOrMerge(createTaskInput('legacy-seed')));
    await db
      .updateTable('computed_update_outbox')
      .set({
        change_type: 'seed',
        affected_field_ids: [],
        dirty_stats: sql`jsonb_build_object('pausedFieldId', ${FIELD_ID}::text)`,
      })
      .where('id', '=', taskId)
      .execute();
    const lease = unwrap(await registry.pauseScope({ scopeType: 'field', scopeId: FIELD_ID }));
    expect((await registry.cancelField({ fieldId: FIELD_ID }))._unsafeUnwrapErr().code).toBe(
      'computed.field_cancel_unsafe'
    );
    expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toMatchObject({
      reason: 'paused',
    });
    expect(unwrap(await registry.releaseLease({ leaseId: lease.id }))).toBe(true);
    expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toEqual({ status: 'eligible' });
  });

  it('Y7325 leaves mixed work claimable when cancellation cannot isolate the field', async () => {
    const registry = new ComputedUpdatePauseRegistry(holderDb, createLogger());
    const fields = [FIELD_ID, `fld${'d'.repeat(16)}`];
    const { taskId } = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('mixed'),
        affectedFieldIds: fields,
        steps: [{ level: 0, tableId: SEED_TABLE_ID, fieldIds: fields }],
        sameTableBatches: undefined,
      })
    );
    const cancellation = await registry.cancelField({ fieldId: FIELD_ID });
    expect(cancellation._unsafeUnwrapErr().code).toBe('computed.field_cancel_unsafe');
    expect(unwrap(await registry.getActiveFieldPause(fields))).toBeNull();
    expect(unwrap(await outbox.claimById({ taskId, workerId: 'mixed' }))).toMatchObject({
      id: taskId,
      affectedFieldIds: fields,
    });
  });

  it('still merges duplicate enqueues when the merge lock is free', async () => {
    const first = await outbox.enqueueOrMerge(createTaskInput('plan-free'));
    const second = await outbox.enqueueOrMerge(createTaskInput('plan-free'));

    expect(unwrap(first).merged).toBe(false);
    expect(unwrap(second).merged).toBe(true);
    expect(unwrap(second).taskId).toBe(unwrap(first).taskId);
    const claimed = await outbox.claimBatch({
      workerId: 'merge-worker',
      limit: 10,
    });
    expect(unwrap(claimed)).toMatchObject([
      { sameTableBatches: createTaskInput('plan-free').sameTableBatches },
    ]);
  });

  it('enqueues without waiting while another session holds the merge lock', async () => {
    const releaseLock = await holdAdvisoryLock(holderDb, buildMergeLockKey('plan-contended'));
    try {
      const startedAt = performance.now();
      const result = await outbox.enqueueOrMerge(createTaskInput('plan-contended'));
      const elapsedMs = performance.now() - startedAt;

      // The holder transaction is still open here: a blocking implementation
      // could not have returned yet.
      expect(elapsedMs).toBeLessThan(NON_BLOCKING_CEILING_MS);
      expect(unwrap(result).merged).toBe(false);

      const row = await db
        .selectFrom('computed_update_outbox')
        .select(['plan_hash', 'status'])
        .where('id', '=', unwrap(result).taskId)
        .executeTakeFirstOrThrow();
      expect(String(row.plan_hash)).toContain('plan-contended:nolock:');
      expect(row.status).toBe('pending');
    } finally {
      await releaseLock();
    }
  });

  it('T8158 locks only one family survivor while preserving every fragment seed', async () => {
    const planHash = 'survivor-lock-bound';
    const releaseMergeLock = await holdAdvisoryLock(holderDb, buildMergeLockKey(planHash));
    try {
      for (let index = 0; index < 4; index++) {
        unwrap(
          await outbox.enqueueOrMerge({
            ...createTaskInput(planHash),
            seedRecordIds: [`fragment-${index}`],
          })
        );
      }
    } finally {
      await releaseMergeLock();
    }
    const fragments = await db
      .selectFrom('computed_update_outbox')
      .select('id')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    expect(fragments).toHaveLength(4);
    const merged = Promise.withResolvers<string>();
    const releaseTransaction = Promise.withResolvers<void>();
    const transaction = db.transaction().execute(async (trx) => {
      try {
        const context = bindUnitOfWorkTransaction(
          {
            operationAttribution: startOperationAttribution(),
            actorId: unwrap(ActorId.create('test')),
          },
          new PostgresUnitOfWorkTransaction(trx, 'data')
        );
        const result = unwrap(
          await outbox.enqueueOrMerge(
            {
              ...createTaskInput(planHash),
              seedRecordIds: ['incoming'],
            },
            context
          )
        );
        expect(result.merged).toBe(true);
        merged.resolve(result.taskId);
        await releaseTransaction.promise;
      } catch (error) {
        merged.reject(error);
        throw error;
      }
    });
    const survivorId = await merged.promise;
    const freeSiblingIds: string[] = [];
    try {
      expect(survivorId).toBe(fragments[0]!.id);
      // Observe the chosen row's actual PostgreSQL lock from an independent session.
      await expect(
        holderDb.transaction().execute(async (trx) => {
          await sql`SELECT id FROM computed_update_outbox WHERE id = ${survivorId}
          FOR UPDATE NOWAIT`.execute(trx);
        })
      ).rejects.toMatchObject({ code: '55P03' });
      for (const sibling of fragments.slice(1)) {
        try {
          await holderDb.transaction().execute(async (trx) => {
            await sql`SELECT id FROM computed_update_outbox WHERE id = ${sibling.id}
              FOR UPDATE NOWAIT`.execute(trx);
          });
          freeSiblingIds.push(sibling.id);
        } catch (error) {
          // Report a bound violation after releasing the subject transaction;
          // unexpected PostgreSQL failures must not masquerade as lock evidence.
          expect(error).toMatchObject({ code: '55P03' });
        }
      }
    } finally {
      releaseTransaction.resolve();
      await transaction;
    }
    expect(freeSiblingIds, 'only the selected survivor may be row-locked').toEqual(
      fragments.slice(1).map((fragment) => fragment.id)
    );
    const [claimed] = unwrap(await outbox.claimBatch({ workerId: 'lock-bound-drain', limit: 1 }));
    if (!claimed || isFieldBackfillOutboxItem(claimed)) throw new Error('Expected seed union');
    expect(new Set(claimed.seedRecordIds)).toEqual(
      new Set(['fragment-0', 'fragment-1', 'fragment-2', 'fragment-3', 'incoming'])
    );
  });

  it('T8158 consolidates durable contention fragments before claim without losing seeds', async () => {
    const planHash = 'fragment-convergence';
    const extraTableId = `tbl${'e'.repeat(16)}`;
    const releaseLock = await holdAdvisoryLock(holderDb, buildMergeLockKey(planHash));
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          outbox.enqueueOrMerge({
            ...createTaskInput(planHash),
            seedRecordIds: [`rec-${index}`, 'rec-shared'],
            extraSeedRecords: [{ tableId: extraTableId, recordIds: [`extra-${index}`] }],
            affectedFieldIds: [FIELD_ID, `fld${String(index).repeat(16)}`],
          })
        )
      );
      results.forEach(unwrap);
      const fragments = await db.selectFrom('computed_update_outbox').selectAll().execute();
      expect(fragments).toHaveLength(8);
      expect(new Set(fragments.map((row) => row.plan_hash)).size).toBe(8);
      expect(fragments.every((row) => row.plan_hash.startsWith(`${planHash}:nolock:cnm`))).toBe(
        true
      );
    } finally {
      await releaseLock();
    }

    const [claimed] = unwrap(await outbox.claimBatch({ workerId: 'consolidator', limit: 1 }));
    expect(claimed).toBeDefined();
    if (!claimed || isSeedOutboxItem(claimed) || isFieldBackfillOutboxItem(claimed)) {
      throw new Error('Expected planned computed task');
    }
    expect(await db.selectFrom('computed_update_outbox').select('id').execute()).toHaveLength(1);
    expect(new Set(claimed!.seedRecordIds)).toEqual(
      new Set(['rec-shared', ...Array.from({ length: 8 }, (_, index) => `rec-${index}`)])
    );
    expect(claimed!.extraSeedRecords).toEqual([
      {
        tableId: extraTableId,
        recordIds: expect.arrayContaining(
          Array.from({ length: 8 }, (_, index) => `extra-${index}`)
        ),
      },
    ]);
    expect(new Set(claimed.affectedFieldIds)).toEqual(
      new Set([
        FIELD_ID,
        ...Array.from({ length: 8 }, (_, index) => `fld${String(index).repeat(16)}`),
      ])
    );
    // The persisted uniqueness escape hatch remains, even on the survivor.
    expect(claimed!.planHash).toContain(':nolock:cnm');
  });

  it('T8163 admits old expensive work in deterministic rounds under sustained same-family arrivals', async () => {
    const fairOutbox = new ComputedUpdateOutbox(
      db,
      {
        ...defaultComputedUpdateOutboxConfig,
        seedInlineLimit: 0,
        maxSeedRecordsPerTask: 1,
      },
      createLogger(),
      db
    );
    const now = new Date('2030-01-01T00:00:00Z');
    const enqueueFragment = async (recordId: string, age: number, complexity: number) => {
      const release = await holdAdvisoryLock(holderDb, buildMergeLockKey('hot-family'));
      let taskId: string;
      try {
        taskId = unwrap(
          await fairOutbox.enqueueOrMerge({
            ...createTaskInput('hot-family'),
            seedRecordIds: [recordId],
            estimatedComplexity: complexity,
          })
        ).taskId;
      } finally {
        await release();
      }
      await db
        .updateTable('computed_update_outbox')
        .set({
          created_at: new Date(now.getTime() + age),
          next_run_at: now,
        })
        .where('id', '=', taskId)
        .execute();
    };
    await enqueueFragment('older-cheap', -60_000, 1);
    await enqueueFragment('old-expensive', -45_000, 1000);
    const served: string[] = [];
    for (let round = 0; round < 4; round++) {
      // Each round commits another bypass fragment of the *same* logical plan.
      // The seed bound prevents unlimited coalescing from hiding admission order.
      await enqueueFragment(`arrival-${round}`, round * 1000, 1);
      const tasks = unwrap(
        await fairOutbox.claimBatch({
          workerId: 'fair-worker',
          limit: 1,
          now: new Date(now.getTime() + round * 1000),
        })
      );
      expect(tasks).toHaveLength(1);
      if (!tasks[0] || isFieldBackfillOutboxItem(tasks[0])) throw new Error('Expected seeded task');
      served.push(...tasks[0]!.seedRecordIds);
      expect(unwrap(await fairOutbox.markDone(tasks[0]!))).toBe(true);
    }
    // Oldest eligible work first, not "all expensive work first"; continuing
    // cheaper arrivals cannot push the old expensive task past the second round.
    expect(served).toEqual(['older-cheap', 'old-expensive', 'arrival-0', 'arrival-1']);
  });

  it('skips the claim round without waiting while another session holds the global claim lock', async () => {
    await outbox.enqueueOrMerge(createTaskInput('plan-claim'));

    const releaseLock = await holdAdvisoryLock(holderDb, 'v2:outbox:claim:global');
    try {
      const startedAt = performance.now();
      const claimed = await outbox.claimBatch({
        workerId: 'it-worker',
        limit: 10,
      });
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(NON_BLOCKING_CEILING_MS);
      expect(unwrap(claimed)).toHaveLength(0);

      const row = await db
        .selectFrom('computed_update_outbox')
        .select(['status', 'locked_by'])
        .executeTakeFirstOrThrow();
      expect(row.status).toBe('pending');
      expect(row.locked_by).toBeNull();
    } finally {
      await releaseLock();
    }

    const claimedAfterRelease = await outbox.claimBatch({
      workerId: 'it-worker',
      limit: 10,
    });
    expect(unwrap(claimedAfterRelease)).toHaveLength(1);
  });

  it('T8677 relays one due sibling in the same base and lane past locked and deferred rows', async () => {
    const traceparent = '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01';
    const enqueue = async (
      planHash: string,
      overrides: Partial<ComputedUpdateOutboxTaskInput> = {}
    ) => unwrap(await outbox.enqueueOrMerge({ ...createTaskInput(planHash), ...overrides })).taskId;
    const locked = await enqueue('locked');
    const future = await enqueue('future');
    const otherLane = await enqueue('other-lane');
    await enqueue('other-base', { baseId: `bse${'e'.repeat(16)}` });
    const pausedTableId = `tbl${'p'.repeat(16)}`;
    await enqueue('paused', { affectedTableIds: [pausedTableId] });
    const ready = await enqueue('ready', { traceparent });
    await db
      .updateTable('computed_update_outbox')
      .set({ worker_lane: 'other' })
      .where('id', '=', otherLane)
      .execute();
    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: new Date(Date.now() + 60_000) })
      .where('id', '=', future)
      .execute();
    await sql`insert into computed_update_pause_scope (id, scope_type, scope_id)
      values ('relay-pause', 'table', ${pausedTableId})`.execute(db);
    const dueBefore = new Date();

    await holderDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom('computed_update_outbox')
        .select('id')
        .where('id', '=', locked)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const candidate = unwrap(await outbox.getNextPendingWakeup(BASE_ID, dueBefore));
      expect(candidate).toMatchObject({
        baseId: BASE_ID,
        taskId: ready,
        cause: 'replay',
        traceparent,
      });
      expect(candidate!.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID, dueBefore))?.wakeupId).toBe(
        candidate!.wakeupId
      );
      expect(unwrap(await outbox.markDone(ready))).toBe(true);
      expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID, dueBefore))).toBeNull();
    });
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID, dueBefore))?.taskId).toBe(locked);
  });

  it('drains the contended siblings after overlapping handoffs without waking a new stage', async () => {
    const earlier = unwrap(await outbox.enqueueOrMerge(createTaskInput('earlier'))).taskId;
    const later = unwrap(await outbox.enqueueOrMerge(createTaskInput('later'))).taskId;
    const newStage = unwrap(await outbox.enqueueOrMerge(createTaskInput('new-stage'))).taskId;
    const dueBefore = new Date(Date.now() - 2_000);
    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: dueBefore })
      .where('id', 'in', [earlier, later])
      .execute();
    const locators = await Promise.all([
      outbox.getNextPendingWakeup(BASE_ID, dueBefore),
      outbox.getNextPendingWakeup(BASE_ID, dueBefore),
    ]);
    const completed = new Set<string>();
    const pending = locators.map((result) => unwrap(result));
    while (pending.length) {
      const locator = pending.shift();
      if (!locator) continue;
      const task = unwrap(await outbox.claimById({ taskId: locator.taskId, workerId: 'relay' }));
      if (!task) continue;
      expect(completed.has(task.id)).toBe(false);
      expect(task.id).not.toBe(newStage);
      expect(unwrap(await outbox.markDone(task))).toBe(true);
      completed.add(task.id);
      pending.push(unwrap(await outbox.getNextPendingWakeup(BASE_ID, dueBefore)));
    }
    expect(completed).toEqual(new Set([earlier, later]));
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID, new Date()))?.taskId).toBe(newStage);
  });

  it('T8677 distinguishes consecutive empty eligible claims from committed preparation on PostgreSQL', async () => {
    const paged = new ComputedUpdateOutbox(
      db,
      {
        ...defaultComputedUpdateOutboxConfig,
        seedInlineLimit: 0,
        maxSeedRecordsPerTask: 2,
        stageMaxDirtyRecords: 2,
      },
      createLogger(),
      db
    );
    const seeds = ['rec1', 'rec2', 'rec3', 'rec4', 'rec5'];
    const { taskId } = unwrap(
      await paged.enqueueOrMerge({
        ...createTaskInput('T8677-paged-claim'),
        seedRecordIds: seeds,
        stageDepth: 1,
        runTotalSteps: 2,
        runCompletedStepsBefore: 1,
      })
    );
    const onEmptyClaim = vi.fn();
    const claim = { taskId, workerId: 'broker', onEmptyClaim, yieldAfterPreparation: true };
    const release = await holdAdvisoryLock(holderDb, `v2:outbox:claim:base:${BASE_ID}`);
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(unwrap(await paged.claimById(claim))).toBeNull();
        expect(onEmptyClaim).toHaveBeenCalledTimes(attempt);
        expect(unwrap(await paged.getTaskClaimEligibility(taskId))).toEqual({ status: 'eligible' });
      }
    } finally {
      await release();
    }

    expect(unwrap(await paged.claimById(claim))).toBeNull();
    expect(onEmptyClaim).toHaveBeenCalledTimes(3);
    expect(
      await db
        .selectFrom('computed_update_outbox_seed')
        .select('record_id')
        .where('task_id', '=', taskId)
        .orderBy('record_id')
        .execute()
    ).toEqual([{ record_id: 'rec3' }, { record_id: 'rec4' }, { record_id: 'rec5' }]);
    const claimed = unwrap(await paged.claimById({ ...claim, yieldAfterPreparation: false }));
    expect(claimed).toMatchObject({ id: taskId, status: 'processing' });
    expect(onEmptyClaim).toHaveBeenCalledTimes(3);
    expect(
      await db
        .selectFrom('computed_update_stage_ledger')
        .select('record_id')
        .where('scope_id', '=', taskId)
        .where('kind', '=', 'frontier')
        .orderBy('record_id')
        .execute()
    ).toEqual(seeds.map((record_id) => ({ record_id })));
  });

  it('releases a task for retry without waiting while the merge lock is held elsewhere', async () => {
    await outbox.enqueueOrMerge(createTaskInput('plan-retry'));
    const claimed = await outbox.claimBatch({
      workerId: 'it-worker',
      limit: 10,
    });
    const task = unwrap(claimed)[0];
    expect(task).toBeDefined();

    const releaseLock = await holdAdvisoryLock(holderDb, buildMergeLockKey('plan-retry'));
    try {
      const startedAt = performance.now();
      const released = await outbox.releaseForRetry({
        task,
        reason: 'lock busy',
        retryDelayMs: 250,
      });
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(NON_BLOCKING_CEILING_MS);
      expect(unwrap(released)).toBe(true);

      const row = await db
        .selectFrom('computed_update_outbox')
        .select(['status', 'plan_hash', 'next_run_at', 'updated_at'])
        .where('id', '=', task.id)
        .executeTakeFirstOrThrow();
      expect(row.status).toBe('pending');
      expect(String(row.plan_hash)).toContain('plan-retry:nolock:');
      // Requeue delay carries jitter across [0.5x, 1.5x) of retryDelayMs.
      const delayMs =
        new Date(row.next_run_at as Date).getTime() - new Date(row.updated_at as Date).getTime();
      expect(delayMs).toBeGreaterThanOrEqual(125);
      expect(delayMs).toBeLessThan(375);
    } finally {
      await releaseLock();
    }
  });

  it.each([
    ['release', true],
    ['failure', true],
    ['release', false],
    ['failure', false],
  ] as const)(
    'Y7325 isolates %s from another conditional run (first has pending match: %s)',
    async (mode, firstPending) => {
      const input = (runId: string, pending: boolean): ComputedUpdateOutboxTaskInput => ({
        ...createTaskInput('conditional-retry'),
        runId,
        seedRecordIds: [runId],
        beforeImageRecords: [{ recordId: runId, fieldValuesByDbName: { code: runId } }],
        edges: pending
          ? [
              {
                fromTableId: SEED_TABLE_ID,
                toTableId: SEED_TABLE_ID,
                fromFieldId: FIELD_ID,
                toFieldId: FIELD_ID,
                order: 0,
                propagationMode: 'allTargetRecords',
                propagationSourceFieldIds: [FIELD_ID],
                propagationTargetFieldIds: [FIELD_ID],
                pendingMatch: { filterDto: {}, inputFieldIds: [FIELD_ID], seedChange: 'filter' },
              },
            ]
          : [],
      });
      const a = input('first', firstPending);
      const b = input('second', true);
      const first = unwrap(await outbox.enqueueOrMerge(a));
      const claim = (taskId: string) =>
        outbox.claimById({ taskId, workerId: 'retry', now: new Date(Date.now() + 600_000) });
      const active = unwrap(await outbox.claimById({ taskId: first.taskId, workerId: 'active' }))!;
      const second = unwrap(await outbox.enqueueOrMerge(b));
      const result =
        mode === 'failure'
          ? await outbox.markFailed(active, 'retry')
          : await outbox.releaseForRetry({ task: active, reason: 'lock busy' });
      expect(unwrap(result)).toBe(true);
      const retried = unwrap(await claim(first.taskId))!;
      expect(retried).toMatchObject({ runId: a.runId, beforeImageRecords: a.beforeImageRecords });
      expect(unwrap(await outbox.markDone(retried))).toBe(true);
      expect(unwrap(await claim(second.taskId))).toMatchObject({
        runId: b.runId,
        beforeImageRecords: b.beforeImageRecords,
      });
    }
  );

  it('keeps the oldest enqueue time when a lock-miss retry merges into a newer pending task', async () => {
    const enqueued = unwrap(await outbox.enqueueOrMerge(createTaskInput('plan-age')));
    const oldestCreatedAt = new Date(Date.now() - 10 * 60 * 1000);
    await db
      .updateTable('computed_update_outbox')
      .set({ created_at: oldestCreatedAt })
      .where('id', '=', enqueued.taskId)
      .execute();

    const claimed = unwrap(await outbox.claimBatch({ workerId: 'it-worker', limit: 1 }));
    const task = claimed[0];
    expect(task).toBeDefined();
    // The driver round-trips timestamptz at second precision; compare seconds.
    const seconds = (value: Date | string) => Math.floor(new Date(value).getTime() / 1000);
    expect(seconds(task!.createdAt as Date)).toBe(seconds(oldestCreatedAt));

    // A newer pending task with the same hash appears while the first one is
    // processing; the lock-miss retry merges into it.
    await outbox.enqueueOrMerge(createTaskInput('plan-age'));
    const newerPending = await db
      .selectFrom('computed_update_outbox')
      .select(['id', 'created_at'])
      .where('status', '=', 'pending')
      .executeTakeFirstOrThrow();
    expect(String(newerPending.id)).not.toBe(task!.id);
    expect(seconds(newerPending.created_at as Date)).toBeGreaterThan(seconds(oldestCreatedAt));

    const released = unwrap(
      await outbox.releaseForRetry({
        task: task!,
        reason: 'Computed update lock unavailable: lock-key',
        retryDelayMs: 250,
      })
    );
    expect(released).toBe(true);

    // The surviving row keeps the age of the task that actually waited, so an
    // age-based escalation cannot be reset by every merge (T8079).
    const merged = await db
      .selectFrom('computed_update_outbox')
      .select(['id', 'status', 'created_at'])
      .where('id', '=', String(newerPending.id))
      .executeTakeFirstOrThrow();
    expect(merged.status).toBe('pending');
    expect(seconds(merged.created_at as Date)).toBe(seconds(oldestCreatedAt));
  });

  it('T8158 preserves spilled seed metadata across enqueue, retry and rollback', async () => {
    const seed = (recordId: string, fieldId: string): ComputedUpdateSeedTaskInput => ({
      taskType: 'seed',
      baseId: BASE_ID,
      seedTableId: SEED_TABLE_ID,
      seedRecordIds: [recordId],
      extraSeedRecords: [{ tableId: SEED_TABLE_ID, recordIds: ['shared'] }],
      beforeImageRecords: [{ recordId: 'shared', fieldValuesByDbName: { [fieldId]: recordId } }],
      changedFieldIds: [fieldId],
      changeType: 'update',
      planHash: 'seed-family',
      runId: recordId,
    });
    const release = await holdAdvisoryLock(
      holderDb,
      `v2:outbox:${BASE_ID}:${SEED_TABLE_ID}:seed-family:seed`
    );
    let firstId: string;
    try {
      firstId = unwrap(await outbox.enqueueSeedTask(seed('first', FIELD_ID))).taskId;
      unwrap(await outbox.enqueueSeedTask(seed('second', 'second-field')));
    } finally {
      await release();
    }
    const merged = unwrap(await outbox.enqueueSeedTask(seed('third', 'third-field')));
    expect(merged.merged).toBe(true);
    expect(merged.taskId).toBe(firstId);
    const before = await db
      .selectFrom('computed_update_outbox_seed')
      .selectAll()
      .orderBy('id')
      .execute();
    await expect(
      db.transaction().execute(async (trx) => {
        const context = bindUnitOfWorkTransaction(
          {
            operationAttribution: startOperationAttribution(),
            actorId: unwrap(ActorId.create('test')),
          },
          new PostgresUnitOfWorkTransaction(trx, 'data')
        );
        const claimed = unwrap(
          await outbox.claimById({ taskId: firstId, workerId: 'rollback' }, context)
        );
        expect(claimed && isSeedOutboxItem(claimed)).toBe(true);
        if (!claimed || !isSeedOutboxItem(claimed)) throw new Error('Expected seed task');
        expect(new Set(claimed.seedRecordIds)).toEqual(
          new Set(['first', 'second', 'third', 'shared'])
        );
        throw new Error('abort consolidated claim');
      })
    ).rejects.toThrow('abort consolidated claim');
    expect(
      await db.selectFrom('computed_update_outbox_seed').selectAll().orderBy('id').execute()
    ).toEqual(before);
    expect(await db.selectFrom('computed_update_outbox').select('id').execute()).toHaveLength(2);

    const claimed = unwrap(await outbox.claimById({ taskId: firstId, workerId: 'seed-worker' }));
    if (!claimed || !isSeedOutboxItem(claimed)) throw new Error('Expected seed task');
    expect(new Set(claimed.changedFieldIds)).toEqual(
      new Set([FIELD_ID, 'second-field', 'third-field'])
    );
    expect(claimed.beforeImageRecords).toEqual([
      {
        recordId: 'shared',
        incompleteConditionalHistory: true,
        fieldValuesByDbName: {
          [FIELD_ID]: 'first',
          'second-field': 'second',
          'third-field': 'third',
        },
      },
    ]);
    const pending = unwrap(await outbox.enqueueSeedTask(seed('fourth', 'fourth-field')));
    expect(pending.taskId).not.toBe(claimed.id); // Processing rows never merge on enqueue.
    const retryNow = new Date('2030-01-01T00:00:00Z');
    expect(
      unwrap(
        await outbox.releaseForRetry({
          task: claimed,
          reason: 'lock busy',
          now: retryNow,
          retryDelayMs: 10_000,
        })
      )
    ).toBe(true);
    const survivor = await db
      .selectFrom('computed_update_outbox')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(survivor.id).toBe(pending.taskId);
    expect(new Date(survivor.next_run_at).getTime()).toBeGreaterThanOrEqual(
      retryNow.getTime() + 5000
    );
    unwrap(await outbox.enqueueSeedTask(seed('fifth', 'fifth-field')));
    expect(
      unwrap(
        await outbox.claimBatch({
          workerId: 'early',
          limit: 1,
          now: retryNow,
        })
      )
    ).toHaveLength(0);
    const [retried] = unwrap(
      await outbox.claimBatch({
        workerId: 'due',
        limit: 1,
        now: new Date(survivor.next_run_at),
      })
    );
    if (!retried || !isSeedOutboxItem(retried)) throw new Error('Expected retried seed task');
    expect(new Set(retried.seedRecordIds)).toEqual(
      new Set(['first', 'second', 'third', 'fourth', 'fifth', 'shared'])
    );
  });

  it('T8158 keeps replay, continuation, lane and ledger ownership outside consolidation', async () => {
    const release = await holdAdvisoryLock(holderDb, buildMergeLockKey('isolated-family'));
    let ordinaryId: string;
    let ledgerId: string;
    let frontierId: string;
    try {
      ordinaryId = unwrap(
        await outbox.enqueueOrMerge({
          ...createTaskInput('isolated-family'),
          seedRecordIds: ['ordinary'],
        })
      ).taskId;
      ledgerId = unwrap(
        await outbox.enqueueOrMerge({
          ...createTaskInput('isolated-family'),
          seedRecordIds: ['ledger'],
        })
      ).taskId;
      frontierId = unwrap(
        await outbox.enqueueOrMerge({
          ...createTaskInput('isolated-family'),
          seedRecordIds: ['frontier-only'],
        })
      ).taskId;
    } finally {
      await release();
    }
    await db
      .insertInto('computed_update_stage_ledger')
      .values({
        scope_id: ledgerId,
        kind: 'frontier',
        table_id: SEED_TABLE_ID,
        record_id: 'frontier',
        seq: 1,
      })
      .execute();
    await db
      .insertInto('computed_update_change_frontier')
      .values({
        scope_id: frontierId,
        kind: 'changed',
        table_id: SEED_TABLE_ID,
        record_id: 'frontier-only',
        field_id: FIELD_ID,
      })
      .execute();
    const replay = unwrap(
      await outbox.enqueueOrMerge(createTaskInput('isolated-family:nolock:replay_archived'))
    );
    const continuation = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('isolated-family:run:other:stage:1:from:predecessor'),
        ledgerScopeId: 'other-root',
      })
    );
    const laneOutbox = new ComputedUpdateOutbox(
      db,
      { ...defaultComputedUpdateOutboxConfig, workerLane: 'canary' },
      createLogger(),
      db
    );
    const lane = unwrap(await laneOutbox.enqueueOrMerge(createTaskInput('isolated-family')));
    const claimed = unwrap(await outbox.claimById({ taskId: ordinaryId, workerId: 'isolated' }));
    expect(claimed && !isFieldBackfillOutboxItem(claimed) && claimed.seedRecordIds).toEqual([
      'ordinary',
    ]);
    const remaining = await db.selectFrom('computed_update_outbox').select('id').execute();
    expect(new Set(remaining.map((row) => row.id))).toEqual(
      new Set([ordinaryId, ledgerId, frontierId, replay.taskId, continuation.taskId, lane.taskId])
    );
    expect(
      await db
        .selectFrom('computed_update_stage_ledger')
        .select('record_id')
        .where('scope_id', '=', ledgerId)
        .execute()
    ).toEqual([{ record_id: 'frontier' }]);
    expect(
      await db
        .selectFrom('computed_update_change_frontier')
        .select('record_id')
        .where('scope_id', '=', frontierId)
        .execute()
    ).toEqual([{ record_id: 'frontier-only' }]);
    const newMutation = unwrap(await outbox.enqueueOrMerge(createTaskInput('isolated-family')));
    expect(newMutation.merged).toBe(false);
    expect(newMutation.taskId).not.toBe(ledgerId);
  });

  it('T8158 protects exact-hash checkpoint roots and merges compatible explicit roots', async () => {
    const root = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('exact-checkpoint-family'),
        seedRecordIds: ['root-seed'],
      })
    );
    await db
      .insertInto('computed_update_stage_ledger')
      .values({
        scope_id: root.taskId,
        kind: 'frontier',
        table_id: SEED_TABLE_ID,
        record_id: 'root-seed',
        seq: 1,
      })
      .execute();
    await db
      .insertInto('computed_update_change_frontier')
      .values({
        scope_id: root.taskId,
        kind: 'changed',
        table_id: SEED_TABLE_ID,
        record_id: 'root-seed',
        field_id: FIELD_ID,
      })
      .execute();
    const ordinary = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('exact-checkpoint-family'),
        seedRecordIds: ['ordinary-seed'],
      })
    );
    expect(ordinary.merged).toBe(false);
    expect(ordinary.taskId).not.toBe(root.taskId);
    const rows = await db
      .selectFrom('computed_update_outbox')
      .select(['id', 'plan_hash'])
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === ordinary.taskId)?.plan_hash).toContain(':nolock:cnm');
    for (const table of [
      'computed_update_stage_ledger',
      'computed_update_change_frontier',
    ] as const) {
      expect(
        await db.selectFrom(table).select('record_id').where('scope_id', '=', root.taskId).execute()
      ).toEqual([{ record_id: 'root-seed' }]);
    }
    const protectedRoot = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('compatible-checkpoint-family'),
        ledgerScopeId: 'compatible-root',
        seedRecordIds: ['first'],
      })
    );
    const sameRoot = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('compatible-checkpoint-family'),
        ledgerScopeId: 'compatible-root',
        seedRecordIds: ['second'],
      })
    );
    expect(sameRoot).toEqual({ taskId: protectedRoot.taskId, merged: true });
    const claimed = unwrap(
      await outbox.claimById({ taskId: protectedRoot.taskId, workerId: 'compatible-root' })
    );
    if (!claimed || isFieldBackfillOutboxItem(claimed) || isSeedOutboxItem(claimed))
      throw new Error('Expected planned task');
    expect(new Set(claimed.seedRecordIds)).toEqual(new Set(['first', 'second']));
    expect(claimed.ledgerScopeId).toBe('compatible-root');
  });

  it('T8158 does not merge cursor-only metadata into another implicit checkpoint root', async () => {
    const budget = { maxSteps: 1, maxFields: 1, maxEdges: 0 };
    const task = {
      ...createTaskInput('implicit-budget-family'),
      partialStageBudget: budget,
    };
    const root = unwrap(await outbox.enqueueOrMerge(task));
    await db
      .insertInto('computed_update_stage_ledger')
      .values({
        scope_id: root.taskId,
        kind: 'frontier',
        table_id: SEED_TABLE_ID,
        record_id: 'owned-root-record',
        seq: 1,
      })
      .execute();

    const incoming = unwrap(await outbox.enqueueOrMerge({ ...task, seedRecordIds: ['new-work'] }));

    expect(incoming.merged).toBe(false);
    expect(incoming.taskId).not.toBe(root.taskId);
    expect(
      await db
        .selectFrom('computed_update_stage_ledger')
        .select('record_id')
        .where('scope_id', '=', root.taskId)
        .execute()
    ).toEqual([{ record_id: 'owned-root-record' }]);
  });

  it('T8158 concurrent batch and by-ID claims neither duplicate nor lose fragment changes', async () => {
    const release = await holdAdvisoryLock(holderDb, buildMergeLockKey('claim-race'));
    const taskIds: string[] = [];
    try {
      const enqueued = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          outbox.enqueueOrMerge({
            ...createTaskInput('claim-race'),
            seedRecordIds: [`race-${index}`],
          })
        )
      );
      taskIds.push(...enqueued.map((result) => unwrap(result).taskId));
    } finally {
      await release();
    }
    const [batch, byId] = await Promise.all([
      outbox.claimBatch({ workerId: 'batch-race', limit: 1 }),
      outbox.claimById({ workerId: 'id-race', taskId: taskIds[7]! }),
    ]);
    const claimed = [...unwrap(batch), ...[unwrap(byId)].filter((task) => task !== null)];
    const served: string[] = [];
    for (const task of claimed) {
      if (isFieldBackfillOutboxItem(task)) throw new Error('Unexpected backfill');
      served.push(...task.seedRecordIds);
      expect(unwrap(await outbox.markDone(task))).toBe(true);
    }
    for (let round = 0; round < 8; round++) {
      const tasks = unwrap(await outbox.claimBatch({ workerId: 'drain-race', limit: 1 }));
      if (!tasks.length) break;
      for (const task of tasks) {
        if (isFieldBackfillOutboxItem(task)) throw new Error('Unexpected backfill');
        served.push(...task.seedRecordIds);
        expect(unwrap(await outbox.markDone(task))).toBe(true);
      }
    }
    expect(served.sort()).toEqual(Array.from({ length: 8 }, (_, index) => `race-${index}`));
    expect(await db.selectFrom('computed_update_outbox').select('id').execute()).toHaveLength(0);
  });

  it('T8158 limits each consolidation page and drains every remaining fragment', async () => {
    const release = await holdAdvisoryLock(holderDb, buildMergeLockKey('bounded-family'));
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          outbox.enqueueOrMerge({
            ...createTaskInput('bounded-family'),
            seedRecordIds: [`bounded-${index}`],
          })
        )
      );
      results.forEach(unwrap);
    } finally {
      await release();
    }
    const served: string[] = [];
    for (let round = 0; round < 2; round++) {
      const [task] = unwrap(await outbox.claimBatch({ workerId: 'bounded-worker', limit: 1 }));
      if (!task || isFieldBackfillOutboxItem(task)) throw new Error('Expected bounded seed union');
      expect(task.seedRecordIds).toHaveLength(round === 0 ? 33 : 7);
      served.push(...task.seedRecordIds);
      expect(unwrap(await outbox.markDone(task))).toBe(true);
    }
    expect(served.sort()).toEqual(
      Array.from({ length: 40 }, (_, index) => `bounded-${index}`).sort()
    );
    expect(await db.selectFrom('computed_update_outbox').select('id').execute()).toHaveLength(0);
  });

  it('keeps distinct backfill field sets and independent cursors', async () => {
    const backfillFieldId = `fld${'d'.repeat(16)}`;
    const release = await holdAdvisoryLock(
      holderDb,
      `v2:outbox:${BASE_ID}:${SEED_TABLE_ID}:backfill-family:field-backfill`
    );
    let cursorId: string;
    try {
      for (const fieldId of [FIELD_ID, backfillFieldId]) {
        unwrap(
          await outbox.enqueueFieldBackfill({
            taskType: 'field-backfill',
            baseId: BASE_ID,
            tableId: SEED_TABLE_ID,
            fieldIds: [fieldId],
            runId: fieldId,
            planHash: 'backfill-family',
          })
        );
      }
      cursorId = unwrap(
        await outbox.enqueueFieldBackfill({
          taskType: 'field-backfill',
          baseId: BASE_ID,
          tableId: SEED_TABLE_ID,
          fieldIds: [FIELD_ID],
          runId: 'cursor',
          planHash: 'backfill-family',
          cursor: 'rec-cursor',
        })
      ).taskId;
    } finally {
      await release();
    }
    const [task] = unwrap(await outbox.claimBatch({ workerId: 'backfill-worker', limit: 1 }));
    if (!task || !isFieldBackfillOutboxItem(task)) throw new Error('Expected backfill');
    expect(task.fieldIds).toHaveLength(1);
    expect(unwrap(await outbox.markDone(task))).toBe(true);
    const cursor = unwrap(await outbox.claimById({ workerId: 'cursor-worker', taskId: cursorId }));
    expect(cursor && isFieldBackfillOutboxItem(cursor) && cursor.cursor).toBe('rec-cursor');
  });

  const allTargetTask = (): ComputedUpdateOutboxTaskInput => {
    const trigger = `fld${'e'.repeat(16)}`;
    return {
      ...createTaskInput('all-target'),
      edges: [
        {
          fromTableId: SEED_TABLE_ID,
          toTableId: SEED_TABLE_ID,
          fromFieldId: trigger,
          toFieldId: FIELD_ID,
          propagationTargetFieldIds: [FIELD_ID],
          propagationSourceFieldIds: [trigger],
          propagationMode: 'allTargetRecords',
          allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
          order: 0,
        },
      ],
    };
  };

  it('serializes fallback scans without merging different before-images of the same row', async () => {
    const config = { ...defaultComputedUpdateOutboxConfig, maxConcurrentProcessingPerSeedTable: 3 };
    const writer = new ComputedUpdateOutbox(db, config, createLogger());
    const competing = new ComputedUpdateOutbox(holderDb, config, createLogger());
    const task = allTargetTask();
    const plain = unwrap(await writer.enqueueOrMerge(task));
    const snapshot = (group: string) => ({
      ...task,
      runId: `write-${group}`,
      beforeImageRecords: [{ recordId: 'rec1', fieldValuesByDbName: { group } }],
    });
    const first = unwrap(await writer.enqueueOrMerge(snapshot('A')));
    const second = unwrap(await writer.enqueueOrMerge(snapshot('B')));
    expect(first.taskId).not.toBe(plain.taskId);
    expect(second.taskId).not.toBe(first.taskId);
    const claim = (taskId: string) => competing.claimById({ taskId, workerId: 'snapshot' });
    const active = unwrap(await writer.claimById({ taskId: plain.taskId, workerId: 'plain' }))!;
    expect(unwrap(await claim(first.taskId))).toBeNull();
    expect(unwrap(await writer.markDone(active))).toBe(true);
    const a = unwrap(await claim(first.taskId))!;
    expect(a).toMatchObject({
      runId: 'write-A',
      beforeImageRecords: snapshot('A').beforeImageRecords,
    });
    expect(unwrap(await writer.claimBatch({ workerId: 'other', limit: 3 }))).toEqual([]);
    expect(unwrap(await competing.markDone(a))).toBe(true);
    const b = unwrap(await claim(second.taskId))!;
    expect(b).toMatchObject({
      runId: 'write-B',
      beforeImageRecords: snapshot('B').beforeImageRecords,
    });
    expect(unwrap(await competing.markDone(b))).toBe(true);
  });

  it('coalesces writes during an active all-target scan behind its partial continuation', async () => {
    const competing = new ComputedUpdateOutbox(
      holderDb,
      { ...defaultComputedUpdateOutboxConfig, maxConcurrentProcessingPerSeedTable: 3 },
      createLogger()
    );
    const outbox = new ComputedUpdateOutbox(
      db,
      { ...defaultComputedUpdateOutboxConfig, maxConcurrentProcessingPerSeedTable: 3 },
      createLogger()
    );
    const task = allTargetTask();
    const first = unwrap(await outbox.enqueueOrMerge(task));
    const active = unwrap(await outbox.claimById({ workerId: 'first', taskId: first.taskId }))!;
    const partial = await db.transaction().execute(async (trx) => {
      const context = bindUnitOfWorkTransaction(
        {
          actorId: ActorId.create('system')._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        },
        new PostgresUnitOfWorkTransaction(trx, 'data')
      );
      const result = unwrap(
        await outbox.enqueueOrMerge(
          {
            ...task,
            seedRecordIds: [],
            predecessorTaskId: active.id,
            ledgerScopeId: active.id,
            seedAllCursors: { [SEED_TABLE_ID]: 'rec-cursor' },
            partialStageBudget: { maxSteps: 1, maxFields: 1, maxEdges: 1 },
            planHash: `${task.planHash}:run:${task.runId}:stage:0:from:${active.id}`,
          },
          context,
          { relayClaim: { workerId: 'first', predecessorTaskId: active.id } }
        )
      );
      expect(unwrap(await outbox.markDone(active, context))).toBe(true);
      return result;
    });
    expect(partial.claimed).toMatchObject({
      id: partial.taskId,
      seedAllCursors: { [SEED_TABLE_ID]: 'rec-cursor' },
    });

    // Hold the first enqueue open. The competing user transaction must commit
    // independently, with both durable inputs folded into one later scan.
    const freshId = await db.transaction().execute(async (trx) => {
      const context = bindUnitOfWorkTransaction(
        {
          actorId: ActorId.create('system')._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        },
        new PostgresUnitOfWorkTransaction(trx, 'data')
      );
      const a = unwrap(
        await outbox.enqueueOrMerge(
          { ...task, runId: 'write-a', seedRecordIds: ['rec-already-scanned'] },
          context
        )
      );
      const started = performance.now();
      const b = unwrap(
        await competing.enqueueOrMerge({
          ...task,
          runId: 'write-b',
          seedRecordIds: ['rec-other-source'],
        })
      );
      expect(performance.now() - started).toBeLessThan(NON_BLOCKING_CEILING_MS);
      expect(a.taskId).not.toBe(b.taskId);
      return a.taskId;
    });
    expect(freshId).not.toBe(partial.taskId);
    const [batch, targeted] = await Promise.all([
      outbox.claimBatch({ workerId: 'batch', limit: 3 }),
      competing.claimById({ workerId: 'by-id', taskId: freshId, allowProcessingTakeover: true }),
    ]);
    expect(unwrap(batch)).toEqual([]);
    expect(unwrap(targeted)).toBeNull();
    expect(unwrap(await outbox.markDone(partial.claimed!))).toBe(true);

    const replay = unwrap(await competing.claimById({ workerId: 'replay', taskId: freshId }));
    if (!replay || isFieldBackfillOutboxItem(replay) || isSeedOutboxItem(replay)) {
      throw new Error('Expected fresh planned scan');
    }
    expect(replay.seedAllCursors).toBeUndefined();
    expect(replay.ledgerScopeId).toBeUndefined();
    expect(replay.seedRecordIds.slice().sort()).toEqual([
      'rec-already-scanned',
      'rec-other-source',
    ]);
    expect(new Set([replay.runId, ...replay.originRunIds])).toEqual(
      new Set(['write-a', 'write-b'])
    );
    expect(unwrap(await outbox.markDone(replay))).toBe(true);
    expect(unwrap(await competing.claimBatch({ workerId: 'extra', limit: 3 }))).toEqual([]);
  });

  it('serializes a backfill and an all-target scan of the same output across seed tables', async () => {
    const competing = new ComputedUpdateOutbox(
      holderDb,
      defaultComputedUpdateOutboxConfig,
      createLogger()
    );
    const otherSeedTableId = `tbl${'d'.repeat(16)}`;
    const sourceFieldId = `fld${'e'.repeat(16)}`;
    await sql`insert into table_meta (id, base_id, name) values (${otherSeedTableId}, ${BASE_ID}, 'Other seed')`.execute(
      db
    );

    const backfill = unwrap(
      await outbox.enqueueFieldBackfill({
        taskType: 'field-backfill',
        baseId: BASE_ID,
        tableId: SEED_TABLE_ID,
        fieldIds: [FIELD_ID],
        planHash: 'backfill-scan',
        runId: 'backfill-scan',
      })
    );
    const active = unwrap(
      await outbox.claimById({ workerId: 'backfill', taskId: backfill.taskId })
    );
    if (!active || !isFieldBackfillOutboxItem(active)) throw new Error('Expected claimed backfill');

    const planned = unwrap(
      await competing.enqueueOrMerge({
        ...createTaskInput('cross-table-all-target'),
        seedTableId: otherSeedTableId,
        edges: [
          {
            fromTableId: otherSeedTableId,
            toTableId: SEED_TABLE_ID,
            fromFieldId: sourceFieldId,
            toFieldId: FIELD_ID,
            propagationTargetFieldIds: [FIELD_ID],
            propagationSourceFieldIds: [sourceFieldId],
            propagationMode: 'allTargetRecords',
            allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
            order: 0,
          },
        ],
      })
    );
    const dueBefore = new Date();
    expect(unwrap(await competing.getNextPendingWakeup(BASE_ID, dueBefore))).toBeNull();
    expect(
      unwrap(
        await competing.claimById({
          workerId: 'planned-targeted',
          taskId: planned.taskId,
          allowProcessingTakeover: true,
        })
      )
    ).toBeNull();
    expect(unwrap(await competing.claimBatch({ workerId: 'planned-batch', limit: 1 }))).toEqual([]);

    expect(unwrap(await outbox.markDone(active))).toBe(true);
    expect(unwrap(await competing.getNextPendingWakeup(BASE_ID, dueBefore))?.taskId).toBe(
      planned.taskId
    );
    const [unblocked] = unwrap(await competing.claimBatch({ workerId: 'planned-batch', limit: 1 }));
    expect(unblocked).toMatchObject({ id: planned.taskId, seedTableId: otherSeedTableId });
  });

  it('Y7325 leaves every expired owner intact when a third scan is locked', async () => {
    const ids: string[] = [];
    for (const generation of ['a', 'b', 'c']) {
      const { taskId } = unwrap(
        await outbox.enqueueOrMerge({
          ...allTargetTask(),
          beforeImageRecords: [{ recordId: 'rec1', fieldValuesByDbName: { group: generation } }],
        })
      );
      ids.push(taskId);
      await sql`update computed_update_outbox set status = 'processing', locked_by = ${generation},
        locked_at = 'epoch', dirty_stats = jsonb_set(dirty_stats, '{fullScan}',
          dirty_stats->'fullScan' || jsonb_build_object('started', true, 'generation', ${generation}::text))
        where id = ${taskId}`.execute(db);
    }
    await holderDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom('computed_update_outbox')
        .select('id')
        .where('id', '=', ids[2]!)
        .forUpdate()
        .execute();
      expect(unwrap(await outbox.claimById({ taskId: ids[0]!, workerId: 'targeted' }))).toBeNull();
      expect(unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 1 }))).toEqual([]);
      const owners = await trx
        .selectFrom('computed_update_outbox')
        .select('locked_by')
        .orderBy('locked_by')
        .execute();
      expect(owners.map((row) => row.locked_by)).toEqual(['a', 'b', 'c']);
    });
    for (const id of ids) {
      const [claimed] = unwrap(await outbox.claimBatch({ workerId: 'reclaim', limit: 1 }));
      expect(claimed).toMatchObject({ id, attempts: 1 });
      expect(unwrap(await outbox.markDone(claimed!))).toBe(true);
    }
  });

  it.each(['targeted', 'batch'])(
    'Y7325 recovers two expired scan owners by generation with a %s claim',
    async (mode) => {
      const backfill = unwrap(
        await outbox.enqueueFieldBackfill({
          taskType: 'field-backfill',
          baseId: BASE_ID,
          tableId: SEED_TABLE_ID,
          fieldIds: [FIELD_ID],
          planHash: 'stale-backfill',
          runId: 'stale-backfill',
        })
      );
      const source = `tbl${'d'.repeat(16)}`;
      const field = `fld${'e'.repeat(16)}`;
      await sql`insert into table_meta (id, base_id, name) values (${source}, ${BASE_ID}, 'Source')`.execute(
        db
      );
      const plan = unwrap(
        await outbox.enqueueOrMerge({
          ...createTaskInput('stale-all-target'),
          seedTableId: source,
          edges: [
            {
              fromTableId: source,
              toTableId: SEED_TABLE_ID,
              fromFieldId: field,
              toFieldId: FIELD_ID,
              propagationTargetFieldIds: [FIELD_ID],
              propagationSourceFieldIds: [field],
              propagationMode: 'allTargetRecords',
              allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
              order: 0,
            },
          ],
        })
      );
      // The later generation has the oldest heartbeat and would fill a one-row reclaim page.
      await sql`update computed_update_outbox set status = 'processing', locked_by = 'old',
        locked_at = case when id = ${backfill.taskId} then timestamp '2001-01-01' else timestamp '2000-01-01' end,
        dirty_stats = jsonb_set(dirty_stats, '{fullScan}', dirty_stats->'fullScan' ||
          jsonb_build_object('started', true, 'generation', case when id = ${backfill.taskId} then 'a' else 'b' end))
      `.execute(db);
      const claim = (taskId: string) => outbox.claimById({ taskId, workerId: 'targeted' });
      const competing = new ComputedUpdateOutbox(
        holderDb,
        defaultComputedUpdateOutboxConfig,
        createLogger()
      );
      expect(unwrap(await outbox.getTaskClaimEligibility(backfill.taskId))).toEqual({
        status: 'eligible',
      });
      expect(unwrap(await outbox.getTaskClaimEligibility(plan.taskId))).toMatchObject({
        reason: 'concurrency',
      });
      expect(unwrap(await claim(plan.taskId))).toBeNull();
      const first =
        mode === 'batch'
          ? unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 1 }))[0]
          : unwrap(await claim(backfill.taskId));
      expect(first).toMatchObject({ id: backfill.taskId, attempts: 1 });
      expect(
        unwrap(await competing.renewLease({ taskIds: [plan.taskId], leaseOwner: 'old' }))
      ).toEqual([]);
      expect(unwrap(await claim(plan.taskId))).toBeNull();
      expect(unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 1 }))).toEqual([]);
      const cursor = unwrap(
        await outbox.enqueueFieldBackfill({
          taskType: 'field-backfill',
          baseId: BASE_ID,
          tableId: SEED_TABLE_ID,
          fieldIds: [FIELD_ID],
          planHash: 'stale-backfill-cursor',
          runId: 'stale-backfill',
          predecessorTaskId: first!.id,
          cursor: 'rec-cursor',
        })
      );
      expect(unwrap(await outbox.markDone(first!))).toBe(true);
      expect(unwrap(await claim(plan.taskId))).toBeNull();
      expect(unwrap(await competing.getNextPendingWakeup(BASE_ID))?.taskId).toBe(cursor.taskId);
      const [next] = unwrap(await competing.claimBatch({ workerId: 'cursor', limit: 1 }));
      expect(next).toMatchObject({ id: cursor.taskId, cursor: 'rec-cursor' });
      expect(unwrap(await competing.markDone(next!))).toBe(true);
      const second = unwrap(await claim(plan.taskId));
      expect(second).toMatchObject({ id: plan.taskId, attempts: 1 });
      expect(unwrap(await outbox.markDone(second!))).toBe(true);
    }
  );

  it('drains previously started scan generations in order across an upgrade', async () => {
    const otherSeedTableId = `tbl${'d'.repeat(16)}`;
    const sourceFieldId = `fld${'e'.repeat(16)}`;
    await sql`insert into table_meta (id, base_id, name) values (${otherSeedTableId}, ${BASE_ID}, 'Other seed')`.execute(
      db
    );

    const backfill = {
      taskType: 'field-backfill' as const,
      baseId: BASE_ID,
      tableId: SEED_TABLE_ID,
      fieldIds: [FIELD_ID],
      planHash: 'upgrade-backfill',
      runId: 'upgrade-backfill',
    };
    const root = unwrap(await outbox.enqueueFieldBackfill(backfill));
    // These fixture IDs sort before and after any generated scan ID respectively.
    const rootId = 'cuo-upgrade-backfill-root';
    const cursorId = 'cuo~upgrade-backfill-cursor';
    await db
      .updateTable('computed_update_outbox')
      .set({ id: rootId })
      .where('id', '=', root.taskId)
      .execute();
    const active = unwrap(await outbox.claimById({ workerId: 'backfill', taskId: rootId }));
    if (!active || !isFieldBackfillOutboxItem(active)) throw new Error('Expected claimed backfill');
    const cursor = unwrap(
      await outbox.enqueueFieldBackfill({
        ...backfill,
        predecessorTaskId: active.id,
        planHash: 'upgrade-backfill-cursor',
        cursor: 'rec-cursor',
      })
    );
    await db
      .updateTable('computed_update_outbox')
      .set({ id: cursorId })
      .where('id', '=', cursor.taskId)
      .execute();
    expect(unwrap(await outbox.markDone(active))).toBe(true);
    const planned = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('upgrade-all-target'),
        seedTableId: otherSeedTableId,
        edges: [
          {
            fromTableId: otherSeedTableId,
            toTableId: SEED_TABLE_ID,
            fromFieldId: sourceFieldId,
            toFieldId: FIELD_ID,
            propagationTargetFieldIds: [FIELD_ID],
            propagationSourceFieldIds: [sourceFieldId],
            propagationMode: 'allTargetRecords',
            allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
            order: 0,
          },
        ],
      })
    );
    const fresh = unwrap(
      await outbox.enqueueFieldBackfill({ ...backfill, runId: 'upgrade-fresh' })
    );

    // Both scan families could have started on older workers. Stage the
    // plan's stale claim alongside the real backfill cursor.
    const dueAt = new Date(0);
    const retryAt = new Date('2100-01-01T00:00:00Z');
    await db
      .updateTable('computed_update_outbox')
      .set({
        status: 'processing',
        locked_at: dueAt,
        locked_by: 'previous-worker',
        dirty_stats: sql`jsonb_set(dirty_stats, '{fullScan}',
          (dirty_stats->'fullScan') || jsonb_build_object('started', true, 'generation', id))`,
      })
      .where('id', '=', planned.taskId)
      .execute();
    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: dueAt })
      .where('id', '=', cursorId)
      .execute();
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))).toBeNull();
    expect(unwrap(await outbox.claimById({ workerId: 'targeted', taskId: cursorId }))).toBeNull();
    const reclaimed = unwrap(await outbox.claimBatch({ workerId: 'reclaim', limit: 3 }));
    expect(reclaimed.map((item) => item.id)).toEqual([planned.taskId]);
    expect(unwrap(await outbox.markFailed(reclaimed[0]!, 'retry'))).toBe(true);

    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: dueAt })
      .where('id', 'in', [planned.taskId, fresh.taskId])
      .execute();
    await db
      .updateTable('computed_update_outbox')
      .set({ attempts: 1, next_run_at: retryAt })
      .where('id', '=', cursorId)
      .execute();

    expect(unwrap(await outbox.getTaskClaimEligibility(cursorId))).toEqual({
      status: 'deferred',
      reason: 'not_due',
      retryAt,
    });
    for (const taskId of [planned.taskId, fresh.taskId]) {
      expect(unwrap(await outbox.getTaskClaimEligibility(taskId))).toEqual({
        status: 'deferred',
        reason: 'concurrency',
        retryAt,
      });
      expect(unwrap(await outbox.claimById({ workerId: 'targeted', taskId }))).toBeNull();
    }
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))).toBeNull();
    expect(unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 3 }))).toEqual([]);

    await db
      .updateTable('computed_update_outbox')
      .set({ next_run_at: dueAt })
      .where('id', '=', cursorId)
      .execute();
    expect(unwrap(await outbox.getTaskClaimEligibility(cursorId))).toEqual({ status: 'eligible' });
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))?.taskId).toBe(cursorId);
    const claimed = unwrap(await outbox.claimBatch({ workerId: 'batch', limit: 3 }));
    expect(claimed.map((item) => item.id)).toEqual([cursorId]);
    expect(claimed[0]).toMatchObject({ cursor: 'rec-cursor' });
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))).toBeNull();
    expect(
      unwrap(
        await outbox.claimById({
          workerId: 'targeted',
          taskId: planned.taskId,
          allowProcessingTakeover: true,
        })
      )
    ).toBeNull();
    expect(unwrap(await outbox.markDone(claimed[0]!))).toBe(true);

    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))?.taskId).toBe(planned.taskId);
    const second = unwrap(await outbox.claimById({ workerId: 'targeted', taskId: planned.taskId }));
    expect(second).toMatchObject({ id: planned.taskId, seedTableId: otherSeedTableId });
    expect(unwrap(await outbox.markDone(second!))).toBe(true);
    expect(unwrap(await outbox.getNextPendingWakeup(BASE_ID))?.taskId).toBe(fresh.taskId);
    const next = unwrap(await outbox.claimById({ workerId: 'targeted', taskId: fresh.taskId }));
    expect(next).toMatchObject({ id: fresh.taskId, runId: 'upgrade-fresh' });
  });

  it('holds a fresh backfill across cursor handoff and failure retry', async () => {
    const task = {
      taskType: 'field-backfill' as const,
      baseId: BASE_ID,
      tableId: SEED_TABLE_ID,
      fieldIds: [FIELD_ID],
      planHash: 'root-backfill',
      runId: 'backfill-root',
    };
    const first = unwrap(await outbox.enqueueFieldBackfill(task));
    const active = unwrap(await outbox.claimById({ workerId: 'backfill', taskId: first.taskId }))!;
    const fresh = unwrap(await outbox.enqueueFieldBackfill({ ...task, runId: 'write-a' }));
    const coalesced = unwrap(await outbox.enqueueFieldBackfill({ ...task, runId: 'write-b' }));
    expect(coalesced).toMatchObject({ taskId: fresh.taskId, merged: true });

    const cursorId = await db.transaction().execute(async (trx) => {
      const context = bindUnitOfWorkTransaction(
        {
          actorId: ActorId.create('system')._unsafeUnwrap(),
          operationAttribution: startOperationAttribution(),
        },
        new PostgresUnitOfWorkTransaction(trx, 'data')
      );
      const next = unwrap(
        await outbox.enqueueFieldBackfill(
          {
            ...task,
            predecessorTaskId: first.taskId,
            planHash: 'cursor-backfill',
            cursor: 'rec-cursor',
          },
          context
        )
      );
      expect(unwrap(await outbox.markDone(active, context))).toBe(true);
      return next.taskId;
    });
    expect(unwrap(await outbox.claimById({ workerId: 'fresh', taskId: fresh.taskId }))).toBeNull();
    const cursor = unwrap(await outbox.claimById({ workerId: 'cursor', taskId: cursorId }))!;
    expect(cursor).toMatchObject({ cursor: 'rec-cursor' });
    expect(unwrap(await outbox.markFailed(cursor, 'retry'))).toBe(true);
    expect(unwrap(await outbox.claimById({ workerId: 'fresh', taskId: fresh.taskId }))).toBeNull();
    expect(unwrap(await outbox.markDone(cursorId))).toBe(true);
    const replay = unwrap(await outbox.claimById({ workerId: 'fresh', taskId: fresh.taskId }));
    expect(replay).toMatchObject({ id: fresh.taskId, runId: 'write-a', originRunIds: ['write-b'] });
    expect(replay && isFieldBackfillOutboxItem(replay) && replay.cursor).toBeUndefined();
  });

  it('T8163 never age-promotes a retry before next_run_at even after fresh family merges', async () => {
    const now = new Date('2030-01-01T00:00:00Z');
    const first = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('retry-fairness'),
        seedRecordIds: ['old'],
        estimatedComplexity: 1000,
      })
    );
    await db
      .updateTable('computed_update_outbox')
      .set({
        created_at: new Date(now.getTime() - 120_000),
      })
      .where('id', '=', first.taskId)
      .execute();
    const processing = unwrap(
      await outbox.claimById({
        taskId: first.taskId,
        workerId: 'retry-owner',
        now,
      })
    );
    if (!processing) throw new Error('Expected claimed retry owner');
    const pending = unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('retry-fairness'),
        seedRecordIds: ['pending'],
      })
    );
    await db
      .updateTable('computed_update_outbox')
      .set({ created_at: new Date(now.getTime() - 10_000) })
      .where('id', '=', pending.taskId)
      .execute();
    expect(
      unwrap(
        await outbox.releaseForRetry({
          task: processing,
          reason: 'computed lock busy',
          retryDelayMs: 10_000,
          now,
        })
      )
    ).toBe(true);
    const row = await db
      .selectFrom('computed_update_outbox')
      .selectAll()
      .where('id', '=', pending.taskId)
      .executeTakeFirstOrThrow();
    const due = new Date(row.next_run_at);
    expect(due.getTime()).toBeGreaterThanOrEqual(now.getTime() + 5000);
    unwrap(
      await outbox.enqueueOrMerge({
        ...createTaskInput('retry-fairness'),
        seedRecordIds: ['fresh'],
      })
    );
    expect(
      unwrap(
        await outbox.claimBatch({
          workerId: 'too-early',
          limit: 1,
          now: new Date(due.getTime() - 1),
        })
      )
    ).toHaveLength(0);
    const [task] = unwrap(await outbox.claimBatch({ workerId: 'eligible', limit: 1, now: due }));
    if (!task || isFieldBackfillOutboxItem(task)) throw new Error('Expected eligible seed union');
    expect(new Set(task.seedRecordIds)).toEqual(new Set(['old', 'pending', 'fresh']));
    expect(task.createdAt).toEqual(new Date(now.getTime() - 120_000));
  });

  it('T8677 measures the successor lookup against 20,000 pending rows across 20 bases', async () => {
    // Claim-relevant indexes shared by the main and tenant migrations. The fixture already
    // has the primary key and pending unique index. Main-only partial claim indexes stay out.
    for (const index of [
      sql`CREATE INDEX IF NOT EXISTS computed_update_outbox_status_next_run_at_idx
        ON computed_update_outbox (status, next_run_at)`,
      sql`CREATE INDEX IF NOT EXISTS computed_update_outbox_base_id_seed_table_id_idx
        ON computed_update_outbox (base_id, seed_table_id)`,
      sql`CREATE INDEX IF NOT EXISTS computed_update_outbox_worker_lane_status_next_run_at_idx
        ON computed_update_outbox (worker_lane, status, next_run_at)`,
      sql`CREATE UNIQUE INDEX IF NOT EXISTS computed_update_pause_scope_scope_type_scope_id_key
        ON computed_update_pause_scope (scope_type, scope_id)`,
      sql`CREATE INDEX IF NOT EXISTS computed_update_pause_scope_resume_at_idx
        ON computed_update_pause_scope (resume_at)`,
    ]) {
      await index.execute(db);
    }

    // Each base has 1,000 interleaved rows. The other 19 bases each have 100 due rows
    // older than the target. Both searches must distinguish competing work from a successor.
    await sql`INSERT INTO computed_update_outbox
      (id, base_id, seed_table_id, change_type, status, next_run_at, plan_hash, run_id)
      SELECT 'task-' || n,
        CASE WHEN n % 20 = 0 THEN ${BASE_ID} ELSE 'base-' || (n % 20) END,
        CASE WHEN n % 20 = 0 THEN ${SEED_TABLE_ID} ELSE 'seed-' || (n % 20) END,
        'update', 'pending',
        CASE WHEN n % 200 BETWEEN 1 AND 19 THEN now() - interval '2 days'
          ELSE now() + interval '1 day' END,
        'plan-' || n, 'run-' || n
      FROM generate_series(1, 20000) AS series(n)`.execute(db);
    type PlanNode = {
      'Node Type': string;
      'Relation Name'?: string;
      'Index Name'?: string;
      'Actual Rows': number;
      'Actual Loops': number;
      'Rows Removed by Filter'?: number;
      'Rows Removed by Index Recheck'?: number;
      'Shared Hit Blocks': number;
      'Shared Read Blocks': number;
      Plans?: PlanNode[];
    };
    const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];
    const profiles = [];
    for (const selectedBaseDueRows of [0, 1]) {
      if (selectedBaseDueRows === 1) {
        await sql`UPDATE computed_update_outbox SET next_run_at = now() - interval '1 day'
          WHERE id = 'task-20000'`.execute(db);
      }
      await sql`ANALYZE computed_update_outbox`.execute(db);

      const capture = vi.spyOn(db.getExecutor(), 'executeQuery');
      let query: CompiledQuery;
      try {
        const successor = unwrap(await outbox.getNextPendingWakeup(BASE_ID, new Date()));
        expect(successor?.taskId ?? null).toBe(selectedBaseDueRows ? 'task-20000' : null);
        expect(capture.mock.calls).toHaveLength(1);
        query = capture.mock.calls[0][0];
      } finally {
        capture.mockRestore();
      }
      const explained = await db.executeQuery<{
        'QUERY PLAN': { Plan: PlanNode; 'Execution Time': number }[];
      }>(
        CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${query.sql}`, [
          ...query.parameters,
        ])
      );
      const report = explained.rows[0]['QUERY PLAN'][0];
      const nodes = flatten(report.Plan).map((node) => ({
        type: node['Node Type'],
        relation: node['Relation Name'],
        index: node['Index Name'],
        loops: node['Actual Loops'],
        rows: node['Actual Rows'],
        filtered: node['Rows Removed by Filter'] ?? 0,
        rechecked: node['Rows Removed by Index Recheck'] ?? 0,
        hitBlocks: node['Shared Hit Blocks'],
        readBlocks: node['Shared Read Blocks'],
      }));
      // Include processing-count subplans and bitmap index entries even if their heap scan
      // returns nothing. Buffers at the root are inclusive and must only be counted once.
      const outboxAccesses = nodes.filter(
        (node) =>
          node.relation === 'computed_update_outbox' ||
          node.index?.startsWith('computed_update_outbox_')
      );
      const scanWork = outboxAccesses.reduce(
        (total, node) => total + node.loops * (node.rows + node.filtered + node.rechecked),
        0
      );
      const sharedBlocks = report.Plan['Shared Hit Blocks'] + report.Plan['Shared Read Blocks'];
      const profile = { selectedBaseDueRows, scanWork, sharedBlocks };
      const evidence = {
        ...profile,
        pending: 20000,
        bases: 20,
        otherBaseDueRows: 1900,
        executionMs: report['Execution Time'],
        nodes,
      };
      process.stdout.write(`T8677_WAKEUP_PLAN ${JSON.stringify(evidence)}\n`);
      expect(report.Plan['Actual Rows']).toBe(selectedBaseDueRows);
      expect(outboxAccesses.some((node) => node.loops > 0)).toBe(true);
      profiles.push(profile);
    }
    // Reject backlog-wide scans or repeated probes without pinning a PG version's plan
    // or elapsed time. This budget applies only to this measured distribution.
    for (const profile of profiles) {
      expect(profile.scanWork, JSON.stringify(profile)).toBeLessThan(5000);
      expect(profile.sharedBlocks, JSON.stringify(profile)).toBeLessThan(5000);
    }
  }, 60_000);
});
