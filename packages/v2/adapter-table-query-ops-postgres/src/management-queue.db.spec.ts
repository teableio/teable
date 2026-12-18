import { randomUUID } from 'node:crypto';
import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import {
  ActorId,
  BaseId,
  FieldName,
  Table,
  TableId,
  TableName,
  ViewName,
  type DomainError,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  TableQueryRemediationTask,
  type ExecutablePhase1RemediationKind,
  type TableQueryOpsTaskWorkerScope,
} from '@teable/v2-table-query-ops';
import { sql, type Kysely } from 'kysely';
import type { Result } from 'neverthrow';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { computedIndexName, inspectComputedIndexTarget } from './computedIndex';
import { PostgresTableQueryRemediationExecutor } from './executor';
import { ordinaryIndexName } from './ordinaryIndex';
import { PostgresTableQueryRemediationTaskRepository } from './repositories';
import { ensureTableQueryOpsSchema, type TableQueryOpsDatabase } from './schema';
import { PostgresTableSearchVectorSchemaMaintenanceScheduler } from './searchVectorMaintenance';
import type { UnknownPostgresDatabase } from './types';

const connectionString = process.env.PRISMA_DATABASE_URL;
const enabled =
  process.env.TEABLE_V2_RUN_MANAGEMENT_PG_INTEGRATION === '1' ||
  (process.env.GITHUB_ACTIONS === 'true' &&
    /^postgresql:\/\/[^/]+@(?:localhost|127\.0\.0\.1):5432\/teable_test$/.test(
      connectionString ?? ''
    ));
if (enabled && !connectionString)
  throw new Error(
    'Management PG acceptance requires PRISMA_DATABASE_URL pointing to a disposable local PostgreSQL database'
  );
const schema = `t7188_${randomUUID().replaceAll('-', '')}`;
const context = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
};
const queued = (
  id: string,
  tableId: string,
  payload: unknown = {
    trigger: 'admin_search_access_path',
    executionMode: 'manual',
    mode: 'create',
  },
  kind: Parameters<
    typeof TableQueryRemediationTask.createQueued
  >[0]['kind'] = 'create_search_access_path',
  baseId = 'bseExample'
) =>
  TableQueryRemediationTask.createQueued({
    id,
    tableId,
    baseId,
    kind,
    payload,
    now: new Date(),
  })._unsafeUnwrap();

const unwrapTaskResult = <T>(result: Result<T, DomainError>): T => {
  if (result.isErr()) throw new Error(JSON.stringify(result.error));
  return result.value;
};

(enabled ? describe : describe.skip)('management durable task concurrency', () => {
  let admin: Kysely<TableQueryOpsDatabase>;
  let db: Kysely<TableQueryOpsDatabase>;
  let repository: PostgresTableQueryRemediationTaskRepository;
  beforeAll(async () => {
    admin = await createV2PostgresDb<TableQueryOpsDatabase>({
      pg: { connectionString: connectionString!, pool: { max: 1 } },
    });
    await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(admin);
    const url = new URL(connectionString!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    db = await createV2PostgresDb<TableQueryOpsDatabase>({
      pg: { connectionString: url.toString(), pool: { max: 6 } },
    });
    await ensureTableQueryOpsSchema(db);
    await sql`CREATE TABLE table_meta (id text PRIMARY KEY, search_index jsonb,
      base_id text, db_table_name text, deleted_time timestamptz)`.execute(db);
    await sql`CREATE TABLE field (id text PRIMARY KEY, table_id text, type text,
      version integer, is_computed boolean, is_conditional_lookup boolean, deleted_time timestamptz)`.execute(
      db
    );
    await sql`CREATE TABLE base (id text PRIMARY KEY, space_id text NOT NULL)`.execute(db);
    repository = new PostgresTableQueryRemediationTaskRepository(db);
  });
  beforeEach(async () => {
    await db.deleteFrom('table_query_remediation_task').execute();
    await db.deleteFrom('table_query_search_vector_config').execute();
    await db.deleteFrom('table_query_decision_log').execute();
  });
  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await sql`DROP SCHEMA ${sql.id(schema)} CASCADE`.execute(admin);
      await admin.destroy();
    }
  });

  it('returns one durable task for concurrent duplicate submissions and preserves completed result', async () => {
    const task = queued('tqt_duplicate', 'tblExample');
    const results = await Promise.all(
      Array.from({ length: 4 }, () => repository.save(context, task))
    );
    expect(results.map((result) => result._unsafeUnwrap().snapshot().id)).toEqual(
      Array(4).fill('tqt_duplicate')
    );
    expect(await db.selectFrom('table_query_remediation_task').select('id').execute()).toEqual([
      { id: 'tqt_duplicate' },
    ]);
    const running = task.start('worker', new Date())._unsafeUnwrap();
    unwrapTaskResult(await repository.save(context, running));
    unwrapTaskResult(
      await repository.save(
        context,
        running.succeed({ indexName: 'ready_index' }, new Date())._unsafeUnwrap()
      )
    );
    const duplicate = (await repository.save(context, task))._unsafeUnwrap().snapshot();
    expect(duplicate.status).toBe('succeeded');
    expect(duplicate.result).toEqual({ indexName: 'ready_index' });
  });

  it('rejects competing same-table submissions atomically across connections', async () => {
    const results = await Promise.all([
      repository.save(context, queued('tqt_first', 'tblSame')),
      repository.save(context, queued('tqt_second', 'tblSame')),
    ]);
    expect(results.filter((result) => result.isOk())).toHaveLength(1);
    expect(
      results.filter((result) => result.isErr()).map((result) => result._unsafeUnwrapErr().code)
    ).toEqual(['table_query_ops.table_task_conflict']);
  });

  it.each(['rebuild', 'drop'] as const)(
    'admits manual %s over unstarted automatic maintenance only',
    async (mode) => {
      const automatic = queued(
        'tqt_automatic',
        'tblManual',
        { trigger: 'schema_change' },
        'rebuild_search_access_path'
      );
      unwrapTaskResult(await repository.save(context, automatic));
      const manual = queued(
        'tqt_manual',
        'tblManual',
        {
          trigger: 'admin_search_access_path',
          executionMode: 'manual',
          mode,
        },
        mode === 'drop' ? 'drop_search_access_path' : 'rebuild_search_access_path'
      );
      expect(unwrapTaskResult(await repository.save(context, manual)).snapshot().id).toBe(
        'tqt_manual'
      );
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_automatic')).snapshot().status
      ).toBe('cancelled');
    }
  );

  it.each(['reserved', 'started', 'frozen', 'running'] as const)(
    'preserves %s automatic work when manual admission conflicts',
    async (state) => {
      const automatic = queued(
        'tqt_automatic',
        'tblManual',
        { trigger: 'schema_change' },
        'rebuild_search_access_path'
      );
      unwrapTaskResult(await repository.save(context, automatic));
      await db
        .updateTable('table_query_remediation_task')
        .set({
          ...(state === 'reserved' ? { locked_by: 'worker', locked_at: new Date() } : {}),
          ...(state === 'started' ? { attempts: 1 } : {}),
          ...(state === 'frozen' ? { execution_state: { kind: 'search_generation' } } : {}),
          ...(state === 'running' ? { status: 'running' } : {}),
        })
        .where('id', '=', 'tqt_automatic')
        .execute();
      const result = await repository.save(
        context,
        queued(
          'tqt_manual',
          'tblManual',
          {
            trigger: 'admin_search_access_path',
            executionMode: 'manual',
            mode: 'rebuild',
          },
          'rebuild_search_access_path'
        )
      );
      expect(result.isErr() ? result.error.code : undefined).toBe(
        'table_query_ops.table_task_conflict'
      );
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_automatic')).snapshot().status
      ).not.toBe('cancelled');
    }
  );

  it.each(['create_filter_index', 'create_sort_index', 'create_search_access_path'] as const)(
    'does not discard coverage to admit an unrelated %s task',
    async (kind) => {
      const automatic = queued(
        'tqt_automatic',
        'tblManual',
        { trigger: 'schema_change' },
        'rebuild_search_access_path'
      );
      unwrapTaskResult(await repository.save(context, automatic));
      const result = await repository.save(
        context,
        queued(
          'tqt_unrelated',
          'tblManual',
          {
            trigger:
              kind === 'create_search_access_path' ? 'admin_search_access_path' : 'admin_index',
            executionMode: 'manual',
            mode: 'create',
          },
          kind
        )
      );
      expect(result.isErr() ? result.error.code : undefined).toBe(
        'table_query_ops.table_task_conflict'
      );
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_automatic')).snapshot().status
      ).toBe('queued');
    }
  );

  it('bounds global execution and prevents same-table maintenance overlap', async () => {
    await repository.save(context, queued('tqt_a', 'tblA'));
    await repository.saveIfAbsent(context, queued('tqt_a_maintenance', 'tblA'));
    await repository.save(context, queued('tqt_b', 'tblB'));
    await repository.save(context, queued('tqt_c', 'tblC'));
    const claims = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        repository.claimNextAccepted(context, {
          workerId: `worker-${i}`,
          scope: 'all',
          now: new Date(),
          allowedKinds: [],
          allowManualIndexExecution: false,
          allowPolicyIndexExecution: false,
        })
      )
    );
    const tasks = claims
      .map((result) => result._unsafeUnwrap())
      .filter((task) => task !== undefined);
    expect(tasks).toHaveLength(2);
    expect(new Set(tasks.map((task) => task.snapshot().tableId)).size).toBe(2);
    const first = tasks[0].start(tasks[0].snapshot().lockedBy!, new Date())._unsafeUnwrap();
    expect(first.snapshot().lockedAt).toEqual(tasks[0].snapshot().lockedAt);
    unwrapTaskResult(await repository.save(context, first));
    unwrapTaskResult(
      await repository.save(context, first.fail('Real DDL error', new Date())._unsafeUnwrap())
    );
    expect(
      (await repository.findById(context, first.snapshot().id))._unsafeUnwrap().snapshot()
    ).toMatchObject({ status: 'failed', lastError: 'Real DDL error', attempts: 1 });
  });

  const claim = (
    workerId: string,
    now = new Date(),
    scope: TableQueryOpsTaskWorkerScope = 'all',
    allowedKinds: ReadonlyArray<ExecutablePhase1RemediationKind> = []
  ) =>
    repository.claimNextAccepted(context, {
      workerId,
      now,
      scope,
      allowedKinds,
      allowManualIndexExecution: scope === 'manual_search',
      allowAutomaticRepair: true,
      allowAutomaticReclaim: true,
      allowPolicyIndexExecution: false,
    });

  it('persists a permanent failure budget and refuses claims and stale restart snapshots', async () => {
    const task = queued('tqt_terminal', 'tblTerminal');
    unwrapTaskResult(await repository.save(context, task));
    const running = unwrapTaskResult(
      await repository.save(context, task.start('owner', new Date())._unsafeUnwrap())
    );
    const retryableSnapshot = running.fail('transient', new Date())._unsafeUnwrap();
    const terminal = unwrapTaskResult(
      await repository.save(
        context,
        running.fail('target changed', new Date(), false)._unsafeUnwrap()
      )
    );
    expect(terminal.snapshot()).toMatchObject({
      status: 'failed',
      attempts: 1,
      maxAttempts: 1,
      lockedAt: undefined,
    });
    expect(unwrapTaskResult(await claim('next'))).toBeUndefined();
    expect(
      (
        await repository.save(context, retryableSnapshot.start('owner', new Date())._unsafeUnwrap())
      ).isErr()
    ).toBe(true);
    expect(
      (
        await repository.save(context, running.fail('stale overwrite', new Date())._unsafeUnwrap())
      ).isErr()
    ).toBe(true);
    expect(
      unwrapTaskResult(await repository.findById(context, task.snapshot().id)).snapshot()
    ).toMatchObject({ attempts: 1, maxAttempts: 1, lastError: 'target changed' });
  });

  it('never reclaims live long search DDL from its timestamp and fences the departed owner', async () => {
    const task = queued('tqt_orphan', 'tblOrphan');
    unwrapTaskResult(await repository.save(context, task));
    const running = task.start('departed', new Date())._unsafeUnwrap();
    unwrapTaskResult(await repository.save(context, running));
    const stale = new Date(Date.now() - 120_000);
    await db
      .updateTable('table_query_remediation_task')
      .set({ locked_at: stale })
      .where('id', '=', task.snapshot().id)
      .execute();
    const departed = unwrapTaskResult(await repository.findById(context, task.snapshot().id));
    await db.connection().execute(async (session) => {
      await sql`SELECT pg_advisory_lock(hashtext('teable.table_query_ops.search_vector'), hashtext('tblOrphan'))`.execute(
        session
      );
      try {
        expect(
          unwrapTaskResult(await claim('replacement', new Date(), 'manual_search'))
        ).toBeUndefined();
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtext('teable.table_query_ops.search_vector'), hashtext('tblOrphan'))`.execute(
          session
        );
      }
    });
    const recovered = unwrapTaskResult(await claim('replacement', new Date(), 'manual_search'))!;
    expect(recovered.snapshot()).toMatchObject({
      status: 'running',
      attempts: 1,
      lockedBy: 'replacement',
    });
    const resumed = recovered.start('replacement', new Date())._unsafeUnwrap();
    unwrapTaskResult(await repository.save(context, resumed));
    expect(
      (
        await repository.save(
          context,
          departed.succeed({ falseOwner: true }, new Date())._unsafeUnwrap()
        )
      ).isErr()
    ).toBe(true);
    unwrapTaskResult(
      await repository.save(
        context,
        resumed.succeed({ recovered: true }, new Date())._unsafeUnwrap()
      )
    );
    expect(
      unwrapTaskResult(await repository.findById(context, task.snapshot().id)).snapshot().result
    ).toEqual({ recovered: true });
  });

  it.each([
    ['all', 'schema_change', 'rebuild_search_access_path'],
    ['search_maintenance', 'schema_change', 'rebuild_search_access_path'],
    ['all', 'reclaim', 'drop_search_access_path'],
    ['search_maintenance', 'reclaim', 'drop_search_access_path'],
  ] as const)(
    'recovers journal-less %s %s work on its last attempt with live-session fencing',
    async (scope, trigger, kind) => {
      const task = queued(
        'tqt_schema_orphan',
        'tblSchemaOrphan',
        { trigger, ...(trigger === 'reclaim' ? { scopeKey: 'retired' } : {}) },
        kind
      );
      if (trigger === 'reclaim')
        await sql`INSERT INTO table_query_search_vector_config
          (id, base_id, table_id, candidate_key, generated_column_name, index_name,
            field_ids, field_db_names, status, reclaim_drop_after, reclaim_drop_queued_at)
          VALUES ('retired', 'bseExample', 'tblSchemaOrphan', 'retired', 'retired_column',
            'retired_index', '[]'::jsonb, '[]'::jsonb, 'disabled', now() - interval '1 second', now())`.execute(
          db
        );
      unwrapTaskResult(await repository.save(context, task));
      const running = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(task.start('departed', new Date())))
      );
      await db
        .updateTable('table_query_remediation_task')
        .set({
          attempts: running.snapshot().maxAttempts,
          locked_at: new Date(Date.now() - 120_000),
        })
        .where('id', '=', task.snapshot().id)
        .execute();
      const departed = unwrapTaskResult(await repository.findById(context, task.snapshot().id));
      await db.connection().execute(async (session) => {
        await sql`SELECT pg_advisory_lock(hashtext('teable.table_query_ops.search_vector'), hashtext('tblSchemaOrphan'))`.execute(
          session
        );
        try {
          expect(
            unwrapTaskResult(await claim('replacement', new Date(), scope, [kind]))
          ).toBeUndefined();
        } finally {
          await sql`SELECT pg_advisory_unlock(hashtext('teable.table_query_ops.search_vector'), hashtext('tblSchemaOrphan'))`.execute(
            session
          );
        }
      });
      const claimed = unwrapTaskResult(await claim('replacement', new Date(), scope, [kind]))!;
      expect(claimed.snapshot()).toMatchObject({ status: 'running', attempts: 3 });
      const resumed = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(claimed.start('replacement', new Date())))
      );
      const deferred = unwrapTaskResult(
        await repository.save(
          context,
          unwrapTaskResult(resumed.deferMaintenance('Maintenance unavailable', 3, new Date()))
        )
      );
      expect(deferred.snapshot()).toMatchObject({
        status: 'queued',
        attempts: 3,
        maxAttempts: 3,
        resumeAttempt: true,
      });
      expect(deferred.snapshot().lockedAt).toBeUndefined();
      expect(deferred.snapshot().lockedBy).toBeUndefined();
      expect(
        (
          await repository.save(
            context,
            unwrapTaskResult(departed.succeed({ stale: true }, new Date()))
          )
        ).isErr()
      ).toBe(true);
      const reclaimed = unwrapTaskResult(await claim('next-window', new Date(), scope, [kind]))!;
      expect(reclaimed.snapshot().id).toBe(task.snapshot().id);
      const completed = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(reclaimed.start('next-window', new Date())))
      );
      expect(completed.snapshot().attempts).toBe(3);
      unwrapTaskResult(
        await repository.save(
          context,
          unwrapTaskResult(completed.succeed({ recovered: true }, new Date()))
        )
      );
    }
  );

  it('parks abandoned maintenance in shadow without stealing a live session or losing the last attempt', async () => {
    const now = new Date();
    const stale = new Date(now.getTime() - 120_000);
    const journal = { kind: 'search_generation', phase: 'column_ready', indexName: 'candidate' };
    const rebuild = queued(
      'tqt_rebuild',
      'tblRebuild',
      { trigger: 'schema_change' },
      'rebuild_search_access_path'
    );
    const drop = queued(
      'tqt_drop',
      'tblDrop',
      { trigger: 'reclaim', scopeKey: 'retired' },
      'drop_search_access_path',
      'bseOther'
    );
    for (const task of [rebuild, drop]) {
      unwrapTaskResult(await repository.save(context, task));
      unwrapTaskResult(await repository.save(context, unwrapTaskResult(task.start('old', now))));
    }
    await sql`UPDATE table_query_remediation_task SET attempts = max_attempts, locked_at = ${stale},
      execution_state = CASE WHEN id = 'tqt_rebuild' THEN ${JSON.stringify(journal)}::jsonb END`.execute(
      db
    );
    const departed = unwrapTaskResult(await repository.findById(context, 'tqt_rebuild'));
    unwrapTaskResult(await repository.save(context, queued('tqt_other', 'tblOther')));
    const manual = {
      scope: 'manual_search' as const,
      workerId: 'manual',
      now,
      allowedKinds: ['create_search_access_path'] as const,
      allowManualIndexExecution: true,
      allowPolicyIndexExecution: false,
      recoverableMaintenanceKinds: [],
    };
    const completeManual = async (task: TableQueryRemediationTask) => {
      const started = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(task.start(manual.workerId, now)))
      );
      unwrapTaskResult(await repository.save(context, unwrapTaskResult(started.succeed({}, now))));
    };
    // A manual worker's own restricted scope says nothing about the other workers' grants.
    expect(
      unwrapTaskResult(
        await repository.claimNextAccepted(context, {
          ...manual,
          recoverableMaintenanceKinds: ['rebuild_search_access_path', 'drop_search_access_path'],
        })
      )
    ).toBeUndefined();
    await db.transaction().execute(async (session) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('teable.table_query_ops.search_vector'),
        hashtext('tblRebuild'))`.execute(session);
      // Only the abandoned reclaim may release a global slot.
      const other = unwrapTaskResult(await repository.claimNextAccepted(context, manual))!;
      expect(other.snapshot().id).toBe('tqt_other');
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_drop')).snapshot()
      ).toMatchObject({ status: 'queued', attempts: 3, resumeAttempt: true });
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_rebuild')).snapshot()
      ).toEqual(departed.snapshot());
      await completeManual(other);
      unwrapTaskResult(await repository.saveIfAbsent(context, queued('tqt_same', 'tblRebuild')));
      expect(unwrapTaskResult(await repository.claimNextAccepted(context, manual))).toBeUndefined();
    });
    const same = unwrapTaskResult(await repository.claimNextAccepted(context, manual))!;
    expect(same.snapshot().id).toBe('tqt_same');
    await completeManual(same);
    const parked = unwrapTaskResult(await repository.findById(context, 'tqt_rebuild'));
    expect(parked.snapshot()).toMatchObject({
      status: 'queued',
      attempts: 3,
      resumeAttempt: true,
      lockedBy: undefined,
      lockedAt: stale,
      payload: rebuild.snapshot().payload,
    });
    expect(parked.start('old', now).isErr()).toBe(true);
    const staleCompletion = unwrapTaskResult(departed.succeed({}, now));
    expect((await repository.save(context, staleCompletion)).isErr()).toBe(true);
    expect((await repository.save(context, queued('tqt_new', 'tblRebuild'))).isErr()).toBe(true);

    // Even a reclaim that already wrote its retirement receipt must remain resumable.
    await sql`INSERT INTO table_query_search_vector_config
      (id, base_id, table_id, candidate_key, generated_column_name, index_name,
        field_ids, field_db_names, status, last_inspection)
      VALUES ('retired', 'bseOther', 'tblDrop', 'retired', 'retired_column', 'retired_index',
        '[]'::jsonb, '[]'::jsonb, 'disabled', '{"staleReasons":["reclaimed_after_grace"]}'::jsonb)`.execute(
      db
    );
    for (const task of [rebuild, drop]) {
      const resumed = unwrapTaskResult(
        await claim('restored', now, 'search_maintenance', [task.snapshot().kind])
      )!;
      expect(resumed.snapshot().id).toBe(task.snapshot().id);
      const running = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(resumed.start('restored', now)))
      );
      expect(running.snapshot()).toMatchObject({ status: 'running', attempts: 3, maxAttempts: 3 });
    }
    const row = await db
      .selectFrom('table_query_remediation_task')
      .select('execution_state')
      .where('id', '=', 'tqt_rebuild')
      .executeTakeFirstOrThrow();
    expect(row.execution_state).toEqual(journal);
  });

  it.each(['all', 'search_maintenance'] as const)(
    'parks a revoked maintenance grant in %s only after reservation expiry',
    async (scope) => {
      const now = new Date();
      const task = queued(
        'tqt_legacy',
        'tblLegacy',
        { trigger: 'schema_change' },
        'rebuild_search_vector'
      );
      unwrapTaskResult(await repository.save(context, task));
      const running = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(task.start('old', now)))
      );
      const input = {
        scope,
        workerId: 'new',
        now: new Date(now.getTime() + 60_000),
        allowedKinds: scope === 'all' ? [task.snapshot().kind] : [],
        allowAutomaticRepair: scope === 'search_maintenance',
        allowManualIndexExecution: false,
        allowPolicyIndexExecution: false,
      };
      expect(unwrapTaskResult(await repository.claimNextAccepted(context, input))).toBeUndefined();
      expect(unwrapTaskResult(await repository.findById(context, 'tqt_legacy')).snapshot()).toEqual(
        running.snapshot()
      );
      const expired = { ...input, now: new Date(now.getTime() + 60_001) };
      expect(
        unwrapTaskResult(await repository.claimNextAccepted(context, expired))
      ).toBeUndefined();
      expect(
        unwrapTaskResult(await repository.findById(context, 'tqt_legacy')).snapshot()
      ).toMatchObject({
        status: 'queued',
        attempts: 1,
        resumeAttempt: true,
        lockedBy: undefined,
      });
      expect((await repository.save(context, running)).isErr()).toBe(true);
    }
  );

  it('recovers an interrupted last search attempt without taking another capacity slot or recovering generic work', async () => {
    for (const [id, tableId, kind] of [
      ['tqt_last_search', 'tblLastSearch', 'rebuild_search_access_path'],
      ['tqt_generic', 'tblGeneric', 'create_filter_index'],
    ] as const) {
      const task = queued(
        id,
        tableId,
        {
          trigger: kind === 'create_filter_index' ? 'admin_index' : 'admin_search_access_path',
          executionMode: 'manual',
        },
        kind
      );
      unwrapTaskResult(await repository.save(context, task));
      unwrapTaskResult(
        await repository.save(context, task.start('departed', new Date())._unsafeUnwrap())
      );
      await db
        .updateTable('table_query_remediation_task')
        .set({ attempts: 3, locked_at: new Date(Date.now() - 120_000) })
        .where('id', '=', id)
        .execute();
    }
    const recovered = unwrapTaskResult(await claim('replacement'))!;
    expect(recovered.snapshot()).toMatchObject({
      id: 'tqt_last_search',
      status: 'running',
      attempts: 3,
    });
    unwrapTaskResult(
      await repository.save(context, recovered.start('replacement', new Date())._unsafeUnwrap())
    );
    expect(unwrapTaskResult(await claim('another'))).toBeUndefined();
    expect(
      unwrapTaskResult(await repository.findById(context, 'tqt_generic')).snapshot()
    ).toMatchObject({ lockedBy: 'departed', status: 'running' });
  });

  it('keeps the execution journal independent of stale completion snapshots and immutable approval payloads', async () => {
    const task = queued('tqt_journal', 'tblJournal');
    unwrapTaskResult(await repository.save(context, task));
    const running = task.start('owner', new Date())._unsafeUnwrap();
    unwrapTaskResult(await repository.save(context, running));
    const journal = {
      version: 1,
      kind: 'search_generation',
      phase: 'published',
      indexName: 'managed_candidate',
    };
    await db
      .updateTable('table_query_remediation_task')
      .set({ execution_state: JSON.stringify(journal) })
      .where('id', '=', task.snapshot().id)
      .execute();
    unwrapTaskResult(
      await repository.save(context, running.succeed({ receipt: true }, new Date())._unsafeUnwrap())
    );
    const row = await db
      .selectFrom('table_query_remediation_task')
      .selectAll()
      .where('id', '=', task.snapshot().id)
      .executeTakeFirstOrThrow();
    expect(row.execution_state).toEqual(journal);
    expect(row.payload).toEqual(task.snapshot().payload);
    expect(row.result).toEqual({ receipt: true });
  });

  it('bounds the combined key and payload width even on an empty table', async () => {
    await sql`CREATE TABLE width_check (a varchar(400), b varchar(400), c text, d integer)`.execute(
      db
    );
    const inspect = (keys: string[], include: string[]) =>
      inspectComputedIndexTarget(db as unknown as Kysely<UnknownPostgresDatabase>, {
        schema,
        tableName: 'width_check',
        keys,
        include,
        notNull: keys,
      });
    expect((await inspect(['a'], ['d']))?.spec?.include).toEqual(['d']);
    expect((await inspect(['a'], ['b']))?.spec?.include).toEqual([]);
    expect((await inspect(['a', 'b'], []))?.spec).toBeUndefined();
    expect((await inspect(['c'], ['d']))?.spec).toBeUndefined();
  });

  describe('ordinary index execution', () => {
    beforeAll(async () => {
      await sql`CREATE TABLE ordinary_target (a text COLLATE "C", b text)`.execute(db);
      await sql`CREATE TABLE ordinary_other (a text COLLATE "C", b text)`.execute(db);
    });

    const prepare = async (suffix: string, fields: Parameters<typeof ordinaryIndexName>[2]) => {
      const tableId = `tblOrdinary${suffix}`;
      await sql`INSERT INTO table_meta (id, base_id, db_table_name)
        VALUES (${tableId}, 'bseExample', ${`${schema}.ordinary_target`})`.execute(db);
      const task = queued(
        `tqt_ordinary_${suffix}`,
        tableId,
        { trigger: 'admin_index', executionMode: 'manual', indexKind: 'btree', fields },
        'create_sort_index'
      )
        .start('ordinary-worker', new Date())
        ._unsafeUnwrap();
      const executorDb = db as unknown as Kysely<UnknownPostgresDatabase>;
      const executor = new PostgresTableQueryRemediationExecutor(executorDb, executorDb);
      return {
        indexName: ordinaryIndexName(tableId, 'btree', fields),
        run: () => executor.execute(context, { task, allowManualIndexExecution: false }),
      };
    };

    it('creates the reviewed mixed null order and verifies the same definition on retry', async () => {
      const { indexName, run } = await prepare('Mixed', [
        { fieldDbName: 'a', direction: 'asc', nulls: 'first' },
        { fieldDbName: 'b', direction: 'desc', nulls: 'last' },
      ]);
      expect(unwrapTaskResult(await run())).toMatchObject({ createdOrVerified: true, indexName });
      const index = await sql<{ flags: string }>`SELECT indoption::text AS flags
        FROM pg_catalog.pg_index WHERE indexrelid = ${indexName}::regclass`.execute(db);
      expect(index.rows[0]?.flags).toBe('2 1');
      expect(unwrapTaskResult(await run())).toMatchObject({ createdOrVerified: true, indexName });
    });

    it.each([
      ['owner', 'ordinary_other (a)'],
      ['column', 'ordinary_target (b)'],
      ['order', 'ordinary_target (b, a)'],
      ['extra', 'ordinary_target (a, b)'],
      ['include', 'ordinary_target (a) INCLUDE (b)'],
      ['direction', 'ordinary_target (a DESC NULLS LAST)'],
      ['nulls', 'ordinary_target (a NULLS FIRST)'],
      ['method', 'ordinary_target USING hash (a)'],
      ['predicate', 'ordinary_target (a) WHERE a IS NOT NULL'],
      ['expression', 'ordinary_target (lower(a))'],
      ['collation', 'ordinary_target (a COLLATE "POSIX")'],
      ['opclass', 'ordinary_target (a text_pattern_ops)'],
    ])('rejects a same-name %s mismatch without replacing the index', async (suffix, target) => {
      const fields =
        suffix === 'order' ? [{ fieldDbName: 'a' }, { fieldDbName: 'b' }] : [{ fieldDbName: 'a' }];
      const { indexName, run } = await prepare(suffix, fields);
      await sql`CREATE INDEX ${sql.id(indexName)} ON ${sql.raw(target)}`.execute(db);
      const readIndex = async () => {
        const result = await sql<{ oid: string; definition: string }>`
          SELECT ${indexName}::regclass::oid::text AS oid,
            pg_catalog.pg_get_indexdef(${indexName}::regclass) AS definition`.execute(db);
        return result.rows[0];
      };
      const original = await readIndex();
      expect((await run())._unsafeUnwrapErr().code).toBe('table_query_ops.index_name_conflict');
      expect(await readIndex()).toEqual(original);
    });
  });

  it('builds a confirmed covering partial index and verifies it on retry', async () => {
    const spec = {
      schema,
      tableName: 'computed_target',
      keys: ['Date Key', 'other'],
      include: ['value'],
      notNull: ['Date Key', 'other'],
    };
    const tableId = 'tblComputedDdl';
    await sql`CREATE TABLE ${sql.id(schema, spec.tableName)} ("Date Key" date, other integer, value text)`.execute(
      db
    );
    await sql`INSERT INTO table_meta (id, base_id, db_table_name)
      VALUES (${tableId}, 'bseExample', ${`${schema}.${spec.tableName}`})`.execute(db);
    await sql`INSERT INTO field (id, table_id, type, version, is_computed, is_conditional_lookup)
      VALUES ('fldComputedDdl', ${tableId}, 'singleLineText', 1, true, true)`.execute(db);
    const task = queued(
      'tqt_computed_ddl',
      tableId,
      {
        trigger: 'admin_index',
        executionMode: 'manual',
        confirmed: true,
        confirmationKey: 'confirmation-key',
        taskId: 'cuoOriginal',
        computedFieldId: 'fldComputedDdl',
        computedFieldVersion: 1,
        computedIndex: spec,
      },
      'create_filter_index'
    );
    unwrapTaskResult(await repository.save(context, task));
    const claimed = unwrapTaskResult(
      await claim('computed-worker', new Date(), 'manual_search', ['create_filter_index'])
    )!;
    const running = unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(claimed.start('computed-worker', new Date())))
    );
    const executorDb = db as unknown as Kysely<UnknownPostgresDatabase>;
    const executor = new PostgresTableQueryRemediationExecutor(executorDb, executorDb);
    const run = () => executor.execute(context, { task: running, allowManualIndexExecution: true });
    const indexName = computedIndexName(tableId, spec);
    // Reject a previously approved covering column that has become unbounded.
    expect((await run())._unsafeUnwrapErr().code).toBe(
      'table_query_ops.computed_index_target_changed'
    );
    await sql`ALTER TABLE ${sql.id(schema, spec.tableName)} ALTER COLUMN value TYPE varchar(50)`.execute(
      db
    );
    await sql`CREATE INDEX ${sql.id(indexName)} ON ${sql.id(schema, spec.tableName)} ("Date Key" DESC, other)
      INCLUDE (value) WHERE "Date Key" IS NOT NULL AND other IS NOT NULL`.execute(db);
    expect((await run())._unsafeUnwrapErr().code).toBe(
      'table_query_ops.computed_index_name_conflict'
    );
    await sql`DROP INDEX ${sql.id(schema, indexName)}`.execute(db);
    await sql`UPDATE field SET version = 2 WHERE id = 'fldComputedDdl'`.execute(db);
    expect((await run())._unsafeUnwrapErr().code).toBe(
      'table_query_ops.computed_index_target_changed'
    );
    await sql`UPDATE field SET version = 1 WHERE id = 'fldComputedDdl'`.execute(db);
    expect(unwrapTaskResult(await run())).toEqual({ createdOrVerified: true, indexName });
    expect(unwrapTaskResult(await run())).toEqual({
      createdOrVerified: true,
      indexName,
      idempotent: true,
    });
    unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(running.succeed({ indexName }, new Date())))
    );
    expect((await run())._unsafeUnwrapErr().code).toBe('table_query_ops.task_ownership_conflict');
  });

  it('claims only confirmed computed index tasks in the manual scope', async () => {
    const payload = (overrides: Record<string, unknown> = {}) => ({
      trigger: 'admin_index',
      executionMode: 'manual',
      confirmed: true,
      confirmationKey: 'confirmation-key',
      taskId: 'tqt_computed',
      computedFieldId: 'fldComputed',
      computedFieldVersion: 2,
      computedIndex: {
        schema: 'bseExample',
        tableName: 'tblComputed',
        keys: ['condition_date'],
        include: ['result_value'],
        notNull: ['condition_date'],
      },
      ...overrides,
    });
    await repository.save(
      context,
      queued(
        'tqt_unconfirmed_computed',
        'tblComputed',
        payload({ confirmed: false }),
        'create_filter_index'
      )
    );
    await repository.save(
      context,
      queued(
        'tqt_generic_computed',
        'tblComputedGeneric',
        {
          trigger: 'admin_index',
          executionMode: 'manual',
          confirmed: true,
          confirmationKey: 'confirmation-key',
        },
        'create_filter_index'
      )
    );
    await repository.save(
      context,
      queued('tqt_computed', 'tblComputedConfirmed', payload(), 'create_filter_index')
    );
    expect(
      (
        await claim('maintenance', new Date(), 'search_maintenance', ['create_filter_index'])
      )._unsafeUnwrap()
    ).toBeUndefined();
    expect(
      (await claim('manual', new Date(), 'manual_search', ['create_filter_index']))
        ._unsafeUnwrap()
        ?.snapshot().id
    ).toBe('tqt_computed');
  });

  it('fences stale computed reservations with the dedicated advisory lock', async () => {
    const task = queued(
      'tqt_computed_orphan',
      'tblComputedOrphan',
      {
        trigger: 'admin_index',
        executionMode: 'manual',
        confirmed: true,
        confirmationKey: 'confirmation-key',
        taskId: 'tqt_computed_orphan',
        computedFieldId: 'fldComputed',
        computedFieldVersion: 2,
        computedIndex: {
          schema: 'bseExample',
          tableName: 'tblComputedOrphan',
          keys: ['condition_date'],
          include: ['result_value'],
          notNull: ['condition_date'],
        },
      },
      'create_filter_index'
    );
    await repository.save(context, task);
    await db
      .updateTable('table_query_remediation_task')
      .set({
        status: 'running',
        attempts: 1,
        locked_by: 'departed',
        locked_at: new Date(Date.now() - 120_000),
      })
      .where('id', '=', task.snapshot().id)
      .execute();
    await db.connection().execute(async (session) => {
      await sql`SELECT pg_advisory_lock(hashtext('teable.table_query_ops.computed_index'), hashtext('tblComputedOrphan'))`.execute(
        session
      );
      try {
        expect(
          (
            await claim('replacement', new Date(), 'manual_search', ['create_filter_index'])
          )._unsafeUnwrap()
        ).toBeUndefined();
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtext('teable.table_query_ops.computed_index'), hashtext('tblComputedOrphan'))`.execute(
          session
        );
      }
    });
    expect(
      (await claim('replacement', new Date(), 'manual_search', ['create_filter_index']))
        ._unsafeUnwrap()
        ?.snapshot().id
    ).toBe(task.snapshot().id);
  });

  it('claims only explicitly marked modern search tasks in the manual scope', async () => {
    await repository.save(
      context,
      queued('tqt_historical', 'tblHistorical', { trigger: 'admin_search_access_path' })
    );
    await repository.save(
      context,
      queued('tqt_schema', 'tblSchema', { trigger: 'schema_change', executionMode: 'manual' })
    );
    await repository.save(
      context,
      queued(
        'tqt_index',
        'tblIndex',
        { trigger: 'admin_index', executionMode: 'manual' },
        'create_filter_index'
      )
    );
    await repository.save(
      context,
      queued(
        'tqt_legacy',
        'tblLegacy',
        { trigger: 'admin_search_access_path', executionMode: 'manual' },
        'create_search_vector'
      )
    );
    await repository.save(context, queued('tqt_manual', 'tblManual'));
    expect(
      (await claim('manual', new Date(), 'manual_search'))._unsafeUnwrap()?.snapshot().id
    ).toBe('tqt_manual');
    expect((await claim('manual-2', new Date(), 'manual_search'))._unsafeUnwrap()).toBeUndefined();
    expect((await claim('general'))._unsafeUnwrap()?.snapshot().id).not.toBe('tqt_manual');
  });

  it.each(['all', 'search_maintenance'] as const)(
    'fences old schema and reclaim tasks independently in the %s scope',
    async (scope) => {
      const input = {
        scope,
        workerId: 'policy-worker',
        now: new Date(),
        allowedKinds: ['rebuild_search_access_path', 'drop_search_access_path'] as const,
        allowManualIndexExecution: true,
        allowPolicyIndexExecution: true,
      };
      unwrapTaskResult(
        await repository.save(
          context,
          queued(
            'tqt_schema',
            'tblSchema',
            { trigger: 'schema_change' },
            'rebuild_search_access_path'
          )
        )
      );
      unwrapTaskResult(
        await repository.save(
          context,
          queued(
            'tqt_old',
            'tblOld',
            { trigger: 'reclaim', scopeKey: 'old' },
            'drop_search_access_path'
          )
        )
      );
      await sql`INSERT INTO table_query_search_vector_config
        (id, base_id, table_id, candidate_key, generated_column_name, index_name,
         field_ids, field_db_names, status, reclaim_drop_after, reclaim_drop_queued_at)
        VALUES ('old', 'bseExample', 'tblOld', 'old', 'old_column', 'old_index',
          '[]'::jsonb, '[]'::jsonb, 'disabled', now() - interval '1 minute', now())`.execute(db);
      expect(unwrapTaskResult(await repository.claimNextAccepted(context, input))).toBeUndefined();
      const drop = unwrapTaskResult(
        await repository.claimNextAccepted(context, { ...input, allowAutomaticReclaim: true })
      )!;
      expect(drop.snapshot().id).toBe('tqt_old');
      const running = unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(drop.start(input.workerId, input.now)))
      );
      unwrapTaskResult(
        await repository.save(context, unwrapTaskResult(running.succeed({}, input.now)))
      );
      const repair = unwrapTaskResult(
        await repository.claimNextAccepted(context, { ...input, allowAutomaticRepair: true })
      );
      expect(repair?.snapshot().id).toBe('tqt_schema');
    }
  );

  it('dispatches an admin-approved investigation only through the general worker', async () => {
    const task = queued(
      'tqt_investigate',
      'tblReview',
      { trigger: 'admin_index' },
      'manual_investigation'
    );
    unwrapTaskResult(await repository.save(context, task));
    for (const scope of ['manual_search', 'search_maintenance'] as const) {
      const other = await claim('other', new Date(), scope, ['manual_investigation']);
      expect(unwrapTaskResult(other)).toBeUndefined();
    }
    const claimed = unwrapTaskResult(await claim('general'))!;
    expect(claimed.snapshot().id).toBe('tqt_investigate');
    const running = unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(claimed.start('general', new Date())))
    );
    expect(unwrapTaskResult(await claim('replacement'))).toBeUndefined();
    await sql`UPDATE table_query_remediation_task SET locked_at = now() - interval '2 minutes'
      WHERE id = 'tqt_investigate'`.execute(db);
    expect(unwrapTaskResult(await claim('other', new Date(), 'manual_search'))).toBeUndefined();
    const replacement = unwrapTaskResult(await claim('replacement'))!;
    const resumed = unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(replacement.start('replacement', new Date())))
    );
    expect(resumed.snapshot()).toMatchObject({ id: 'tqt_investigate', attempts: 1 });
    expect(
      (await repository.save(context, unwrapTaskResult(running.succeed({}, new Date())))).isErr()
    ).toBe(true);
    const executorDb = db as unknown as Kysely<UnknownPostgresDatabase>;
    const executor = new PostgresTableQueryRemediationExecutor(executorDb, executorDb);
    const result = unwrapTaskResult(
      await executor.execute(context, { task: resumed, allowManualIndexExecution: false })
    );
    expect(result).toEqual({ skipped: true, reason: 'manual investigation task' });
    const completed = unwrapTaskResult(resumed.succeed(result, new Date()));
    unwrapTaskResult(await repository.save(context, completed));
    expect((await repository.save(context, queued('tqt_next', 'tblReview'))).isOk()).toBe(true);
  });

  it('never authorizes ordinary index repair from a search repair grant and policy decision', async () => {
    const task = queued('tqt_repair', 'tblRepair', { kind: 'repair_index' }, 'repair_index');
    unwrapTaskResult(await repository.save(context, task));
    await sql`UPDATE table_query_remediation_task SET recommendation_id = 'repair-rec'
      WHERE id = 'tqt_repair'`.execute(db);
    await sql`INSERT INTO table_query_decision_log
      (id, base_id, table_id, scope_key, action, actor, outcome, reason_codes, recommendation_id,
       would_auto_accept, decided_at)
      VALUES ('repair-grant', 'bseExample', 'tblRepair', 'p', 'auto_accept', 'system_policy',
        'pending', '[]'::jsonb, 'repair-rec', true, now())`.execute(db);
    const claimed = await repository.claimNextAccepted(context, {
      scope: 'all',
      workerId: 'general',
      now: new Date(),
      allowedKinds: ['repair_index'],
      allowAutomaticRepair: true,
      allowManualIndexExecution: true,
      allowPolicyIndexExecution: true,
    });
    expect(unwrapTaskResult(claimed)).toBeUndefined();
  });

  it('requires current policy permission and a pending decision even with manual execution on', async () => {
    const input = {
      scope: 'all' as const,
      workerId: 'advisor-worker',
      now: new Date(),
      allowedKinds: ['create_filter_index'] as const,
      allowManualIndexExecution: true,
      allowPolicyIndexExecution: false,
    };
    unwrapTaskResult(
      await repository.save(context, queued('tqt_policy', 'tblPolicy', {}, 'create_filter_index'))
    );
    await sql`UPDATE table_query_remediation_task SET recommendation_id = 'policy-rec'
      WHERE id = 'tqt_policy'`.execute(db);
    const granted = { ...input, allowPolicyIndexExecution: true };
    expect(unwrapTaskResult(await repository.claimNextAccepted(context, granted))).toBeUndefined();
    await sql`INSERT INTO table_query_decision_log
      (id, base_id, table_id, scope_key, action, actor, outcome, reason_codes, recommendation_id,
       would_auto_accept, decided_at)
      VALUES ('policy-grant', 'bseExample', 'tblPolicy', 'p', 'auto_accept', 'system_policy',
        'pending', '[]'::jsonb, 'policy-rec', true, now())`.execute(db);
    expect(unwrapTaskResult(await repository.claimNextAccepted(context, input))).toBeUndefined();
    expect(
      unwrapTaskResult(await repository.claimNextAccepted(context, granted))?.snapshot().id
    ).toBe('tqt_policy');
  });

  it('serializes same-space schema and reclaim tasks in the search maintenance scope', async () => {
    const kinds = [
      'create_search_access_path',
      'rebuild_search_access_path',
      'drop_search_access_path',
    ] as const;
    await repository.save(
      context,
      queued(
        'tqt_schema_rebuild',
        'tblMaintenanceSchema',
        { trigger: 'schema_change' },
        'rebuild_search_access_path'
      )
    );
    await repository.save(
      context,
      queued(
        'tqt_reclaim_drop',
        'tblMaintenanceReclaim',
        { trigger: 'reclaim', scopeKey: 'retired' },
        'drop_search_access_path'
      )
    );
    await sql`INSERT INTO table_query_search_vector_config
      (id, base_id, table_id, candidate_key, generated_column_name, index_name,
        field_ids, field_db_names, status, reclaim_drop_after, reclaim_drop_queued_at)
      VALUES ('retired', 'bseExample', 'tblMaintenanceReclaim', 'retired', 'retired_column',
        'retired_index', '[]'::jsonb, '[]'::jsonb, 'disabled', now() - interval '1 second', now())`.execute(
      db
    );
    const claimed = await Promise.all([
      claim('maintenance', new Date(), 'search_maintenance', kinds),
      claim('maintenance-2', new Date(), 'search_maintenance', kinds),
    ]);
    const reserved = claimed.map(unwrapTaskResult).filter((task) => task !== undefined);
    expect(reserved).toHaveLength(1);
    const first = reserved[0];
    const running = unwrapTaskResult(
      await repository.save(
        context,
        unwrapTaskResult(first.start(first.snapshot().lockedBy!, new Date()))
      )
    );
    unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(running.succeed({}, new Date())))
    );
    const next = unwrapTaskResult(
      await claim('maintenance-3', new Date(), 'search_maintenance', kinds)
    );
    expect([first.snapshot().id, next?.snapshot().id].sort()).toEqual([
      'tqt_reclaim_drop',
      'tqt_schema_rebuild',
    ]);
  });

  it('leaves admin search and index work to their own scopes', async () => {
    const kinds = [
      'create_search_access_path',
      'rebuild_search_access_path',
      'drop_search_access_path',
    ] as const;
    await repository.save(context, queued('tqt_admin_search', 'tblAdminSearch'));
    await repository.save(
      context,
      queued(
        'tqt_admin_index',
        'tblAdminIndex',
        { trigger: 'admin_index', executionMode: 'manual' },
        'create_filter_index'
      )
    );
    expect(
      (await claim('maintenance', new Date(), 'search_maintenance', kinds))._unsafeUnwrap()
    ).toBeUndefined();
    expect(
      (await claim('manual', new Date(), 'manual_search', kinds))._unsafeUnwrap()?.snapshot().id
    ).toBe('tqt_admin_search');
  });

  it('preserves cancelled history and rejects a delayed unreserved start', async () => {
    const task = queued('tqt_cancel', 'tblCancel');
    await repository.save(context, task);
    const staleStart = task.start('delayed', new Date())._unsafeUnwrap();
    expect(
      (
        await repository.cancelQueued(context, {
          taskId: task.snapshot().id,
          tableId: 'tblWrong',
          now: new Date(),
        })
      ).isErr()
    ).toBe(true);
    const cancelled = unwrapTaskResult(
      await repository.cancelQueued(context, {
        taskId: task.snapshot().id,
        tableId: 'tblCancel',
        now: new Date(),
      })
    ).snapshot();
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      attempts: 0,
      payload: task.snapshot().payload,
    });
    expect((await repository.save(context, staleStart)).isErr()).toBe(true);
    expect((await claim('worker'))._unsafeUnwrap()).toBeUndefined();
    expect((await repository.save(context, task))._unsafeUnwrap().snapshot().status).toBe(
      'cancelled'
    );
    expect((await repository.save(context, queued('tqt_replacement', 'tblCancel'))).isOk()).toBe(
      true
    );
  });

  it('serializes cancellation against a claim without cancelling a live reservation', async () => {
    await repository.save(context, queued('tqt_race', 'tblRace'));
    const [claimed, cancelled] = await Promise.all([
      claim('racing-worker'),
      repository.cancelQueued(context, { taskId: 'tqt_race', tableId: 'tblRace', now: new Date() }),
    ]);
    const task = claimed._unsafeUnwrap();
    expect(Boolean(task)).toBe(cancelled.isErr());
    expect((await repository.findById(context, 'tqt_race'))._unsafeUnwrap().snapshot().status).toBe(
      task ? 'queued' : 'cancelled'
    );
    if (task) {
      const running = unwrapTaskResult(
        await repository.save(context, task.start('racing-worker', new Date())._unsafeUnwrap())
      );
      expect(
        (
          await repository.cancelQueued(context, {
            taskId: 'tqt_race',
            tableId: 'tblRace',
            now: new Date(),
          })
        ).isErr()
      ).toBe(true);
      expect(running.snapshot().status).toBe('running');
    }
  });

  it('rejects stale reservation starts and completions after reclaim', async () => {
    const now = new Date();
    await repository.save(context, queued('tqt_reclaim', 'tblReclaim'));
    const stale = (await claim('old-worker', now))._unsafeUnwrap()!;
    const staleRunning = stale.start('old-worker', now)._unsafeUnwrap();
    const later = new Date(now.getTime() + 60_001);
    const reclaimed = (await claim('new-worker', later))._unsafeUnwrap()!;
    expect((await repository.save(context, staleRunning)).isErr()).toBe(true);
    expect(
      (
        await repository.save(context, staleRunning.fail('old failure', later)._unsafeUnwrap())
      ).isErr()
    ).toBe(true);
    const running = unwrapTaskResult(
      await repository.save(context, reclaimed.start('new-worker', later)._unsafeUnwrap())
    );
    const failed = unwrapTaskResult(
      await repository.save(context, running.fail('real DDL failure', later)._unsafeUnwrap())
    );
    expect(failed.snapshot()).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'real DDL failure',
      lockedAt: undefined,
    });
    const cancelled = unwrapTaskResult(
      await repository.cancelQueued(context, {
        taskId: 'tqt_reclaim',
        tableId: 'tblReclaim',
        now: later,
      })
    );
    expect(cancelled.snapshot()).toMatchObject({
      status: 'cancelled',
      attempts: 1,
      lastError: 'real DDL failure',
    });
    expect(
      (
        await repository.save(context, running.succeed({ stale: true }, later)._unsafeUnwrap())
      ).isErr()
    ).toBe(true);
  });

  it('counts failed reservations against both global and same-table capacity', async () => {
    const now = new Date();
    await repository.save(context, queued('tqt_failed', 'tblFailed'));
    const first = (await claim('worker', now))._unsafeUnwrap()!;
    const failed = (
      await repository.save(
        context,
        first.start('worker', now)._unsafeUnwrap().fail('routing failed', now)._unsafeUnwrap()
      )
    )._unsafeUnwrap();
    expect(failed.snapshot().status).toBe('failed');
    expect((await claim('retry', now))._unsafeUnwrap()?.snapshot().id).toBe('tqt_failed');
    await repository.saveIfAbsent(context, queued('tqt_same', 'tblFailed'));
    expect((await repository.save(context, queued('tqt_competing', 'tblFailed'))).isErr()).toBe(
      true
    );
    await repository.save(context, queued('tqt_other', 'tblOther'));
    await repository.save(context, queued('tqt_third', 'tblThird'));
    expect(['tblOther', 'tblThird']).toContain(
      (await claim('other', now))._unsafeUnwrap()?.snapshot().tableId
    );
    expect((await claim('third', now))._unsafeUnwrap()).toBeUndefined();
  });

  it('does not cancel ordinary index suggestions or terminal tasks', async () => {
    await repository.save(
      context,
      queued('tqt_ordinary', 'tblOrdinary', { trigger: 'admin_index' }, 'create_search_index')
    );
    expect(
      (
        await repository.cancelQueued(context, {
          taskId: 'tqt_ordinary',
          tableId: 'tblOrdinary',
          now: new Date(),
        })
      ).isErr()
    ).toBe(true);
    const task = queued('tqt_complete', 'tblComplete');
    await repository.save(context, task);
    const running = (
      await repository.save(context, task.start('direct-worker', new Date())._unsafeUnwrap())
    )._unsafeUnwrap();
    await repository.save(
      context,
      running.succeed({ indexName: 'ready' }, new Date())._unsafeUnwrap()
    );
    expect(
      (
        await repository.cancelQueued(context, {
          taskId: 'tqt_complete',
          tableId: 'tblComplete',
          now: new Date(),
        })
      ).isErr()
    ).toBe(true);
  });

  it('requeues deferred maintenance without spending attempts or retaining a reservation', async () => {
    const task = queued(
      'tqt_waiting_maintenance',
      'tblWaiting',
      { trigger: 'schema_change' },
      'rebuild_search_access_path'
    );
    unwrapTaskResult(await repository.save(context, task));
    const running = unwrapTaskResult(
      await repository.save(context, unwrapTaskResult(task.start('waiting-worker', new Date())))
    );
    const waiting = unwrapTaskResult(
      TableQueryRemediationTask.rehydrate({
        ...running.snapshot(),
        status: 'queued',
        attempts: 0,
        lastError: 'Search coverage is waiting for its UTC maintenance window',
      })
    );
    const saved = unwrapTaskResult(await repository.save(context, waiting));
    expect(saved.snapshot()).toMatchObject({ status: 'queued', attempts: 0 });
    expect(saved.snapshot().lockedAt).toBeUndefined();
    expect(saved.snapshot().lockedBy).toBeUndefined();
    expect((await repository.save(context, waiting)).isErr()).toBe(true);
    const claimed = unwrapTaskResult(
      await repository.claimNextAccepted(context, {
        workerId: 'next-window-worker',
        scope: 'search_maintenance',
        now: new Date(),
        allowedKinds: ['rebuild_search_access_path'],
        allowAutomaticRepair: true,
        allowManualIndexExecution: false,
        allowPolicyIndexExecution: false,
      })
    );
    expect(claimed?.snapshot().id).toBe(task.snapshot().id);
  });

  it('never coalesces a schema change into a live reservation or cancelled history', async () => {
    const tableId = `tbl${'S'.repeat(16)}`;
    const baseId = `bse${'S'.repeat(16)}`;
    const builder = Table.builder()
      .withId(TableId.create(tableId)._unsafeUnwrap())
      .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
      .withName(TableName.create('Schema maintenance fixture')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().grid().withName(ViewName.create('Grid')._unsafeUnwrap()).done();
    const table = builder.build()._unsafeUnwrap();
    await sql`INSERT INTO table_query_search_vector_config
      (id, base_id, table_id, candidate_key, generated_column_name, index_name, field_ids, field_db_names, status)
      VALUES ('config', ${baseId}, ${tableId}, 'candidate', 'search_document', 'search_index', '[]'::jsonb, '[]'::jsonb, 'ready')`.execute(
      db
    );
    const scheduler = new PostgresTableSearchVectorSchemaMaintenanceScheduler(
      db as unknown as Kysely<UnknownPostgresDatabase>
    );
    const first = (
      await scheduler.schedule(context, { table, reason: 'field_created' })
    )._unsafeUnwrap()!;
    await sql`UPDATE table_query_remediation_task SET kind = 'rebuild_search_vector'
      WHERE id = ${first.taskId}`.execute(db);
    const merged = unwrapTaskResult(
      await scheduler.schedule(context, { table, reason: 'field_created' })
    );
    expect(merged).toMatchObject({ status: 'coalesced', taskId: first.taskId });
    const reserved = (
      await repository.claimNextAccepted(context, {
        workerId: 'schema-worker',
        scope: 'all',
        now: new Date(),
        allowedKinds: ['rebuild_search_access_path'],
        allowAutomaticRepair: true,
        allowManualIndexExecution: false,
        allowPolicyIndexExecution: false,
      })
    )._unsafeUnwrap()!;
    expect(reserved.snapshot()).toMatchObject({
      id: first.taskId,
      kind: 'rebuild_search_access_path',
    });
    const next = (
      await scheduler.schedule(context, { table, reason: 'field_updated' })
    )._unsafeUnwrap()!;
    expect(next).toMatchObject({ status: 'queued' });
    expect(next.taskId).not.toBe(first.taskId);
    expect(
      (await repository.findById(context, first.taskId))._unsafeUnwrap().snapshot().payload
    ).toEqual({
      trigger: 'schema_change',
      reason: 'field_created',
      configKey: 'candidate',
      configScope: 'all_fields',
    });
    expect(
      (
        await repository.cancelQueued(context, { taskId: first.taskId, tableId, now: new Date() })
      ).isErr()
    ).toBe(true);
    const cancelled = unwrapTaskResult(
      await repository.cancelQueued(context, { taskId: next.taskId, tableId, now: new Date() })
    );
    expect(cancelled.snapshot().status).toBe('cancelled');
    const replacement = (
      await scheduler.schedule(context, { table, reason: 'field_deleted' })
    )._unsafeUnwrap()!;
    expect(replacement.status).toBe('queued');
    expect(replacement.taskId).not.toBe(next.taskId);
    await sql`UPDATE table_query_remediation_task SET execution_state = '{"kind":"search_generation"}'::jsonb
      WHERE id = ${replacement.taskId}`.execute(db);
    const afterFrozen = unwrapTaskResult(
      await scheduler.schedule(context, { table, reason: 'field_created' })
    )!;
    expect(afterFrozen.status).toBe('queued');
    expect(afterFrozen.taskId).not.toBe(replacement.taskId);
    await db
      .updateTable('table_query_remediation_task')
      .set({ attempts: 1 })
      .where('id', '=', afterFrozen.taskId)
      .execute();
    const afterStarted = unwrapTaskResult(
      await scheduler.schedule(context, { table, reason: 'field_updated' })
    )!;
    expect(afterStarted.status).toBe('queued');
    expect(afterStarted.taskId).not.toBe(afterFrozen.taskId);
    expect(
      (await repository.findById(context, next.taskId))._unsafeUnwrap().snapshot()
    ).toMatchObject({
      status: 'cancelled',
      payload: { trigger: 'schema_change', reason: 'field_updated' },
    });
  });
});
