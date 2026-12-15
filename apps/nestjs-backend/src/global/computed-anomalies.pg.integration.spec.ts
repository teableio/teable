import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  v2RecordRepositoryPostgresTokens,
  type IComputedUpdateOutbox,
} from '@teable/v2-adapter-table-repository-postgres';
import { getRandomString } from '@teable/v2-core';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '../../../../packages/v2/container-node-test/src';
import {
  readComputedAnomalies,
  readComputedAnomalyMonitorPage,
} from '../features/v2/computed-outbox-trigger/computed-anomalies';
import { ComputedAnomalyNotificationService } from '../features/v2/computed-outbox-trigger/computed-anomaly-notification.service';
import { summarizeComputedCosts } from '../features/v2/computed-outbox-trigger/computed-cost';
import {
  DataDbClientManager,
  type IComputedOutboxMaintenanceTarget,
} from './data-db-client-manager.service';

describe.runIf(process.env.TEABLE_V2_RUN_PG_INTEGRATION === '1')(
  'computed anomaly database routing',
  () => {
    const schema = `probe_${randomUUID().replaceAll('-', '')}`;
    let pool: Pool;
    let target: IComputedOutboxMaintenanceTarget;
    const manager = new DataDbClientManager(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );

    beforeAll(async () => {
      const url = new URL(
        process.env.TEABLE_V2_TEST_DATABASE_URL ?? process.env.PRISMA_DATABASE_URL!
      );
      url.searchParams.set('options', `-c search_path=${schema}`);
      pool = new Pool({ connectionString: url.href, max: 1 });
      target = {
        storage: 'default',
        url: url.href,
        cacheKey: 'meta-fallback',
        isMetaFallback: true,
      };
      await pool.query(`CREATE SCHEMA ${schema};
      CREATE TABLE base (id text, space_id text);
      CREATE TABLE space_data_db_binding (space_id text, mode text);
      INSERT INTO base VALUES ('local', 'one'), ('routed', 'two');
      INSERT INTO space_data_db_binding VALUES ('two', 'byodb');
      CREATE TABLE computed_update_outbox (
        id text, base_id text, seed_table_id text, change_type text DEFAULT 'field-backfill',
        run_id text DEFAULT 'run', status text DEFAULT 'processing', source_changed_at timestamp DEFAULT now() - interval '10 minutes',
        stage_depth int DEFAULT 75,
        created_at timestamp DEFAULT now() - interval '6 minutes', updated_at timestamp DEFAULT now(),
        locked_at timestamp DEFAULT now(), next_run_at timestamp DEFAULT now(), attempts int DEFAULT 3,
        estimated_complexity int DEFAULT 118123, run_completed_steps_before int DEFAULT 0, run_total_steps int DEFAULT 1,
        affected_table_ids text[], affected_field_ids text[] DEFAULT ARRAY['field'],
        steps jsonb DEFAULT '[]', edges jsonb DEFAULT '[]', dirty_stats jsonb DEFAULT '{"opsStatementTimeouts":2,"beforeImageRecords":["private-record"]}',
        last_error text DEFAULT 'private-error', worker_lane text DEFAULT 'production'
      );
      CREATE TABLE computed_update_dead_letter (LIKE computed_update_outbox INCLUDING DEFAULTS, failed_at timestamp DEFAULT now(), trace_data jsonb);
      CREATE TABLE computed_update_run_history (
        task_id text, base_id text, seed_table_id text, change_type text DEFAULT 'field-backfill', run_id text DEFAULT 'run',
        stage_depth int DEFAULT 74,
        source_changed_at timestamp DEFAULT now() - interval '10 minutes', completed_at timestamp DEFAULT now(), started_at timestamp DEFAULT now() - interval '20 seconds',
        duration_ms int DEFAULT 20000, outcome text DEFAULT 'succeeded', estimated_complexity int DEFAULT 118123,
        run_completed_steps_before int DEFAULT 0, run_total_steps int DEFAULT 1, affected_table_ids text[],
        affected_field_ids text[] DEFAULT ARRAY['field'], steps jsonb DEFAULT '[]', edges jsonb DEFAULT '[]'
      );
      INSERT INTO computed_update_outbox (id, base_id, seed_table_id) VALUES ('live', 'local', 'target'), ('moved', 'routed', 'target'), ('unrelated','local','other');
      INSERT INTO computed_update_dead_letter (id, base_id, seed_table_id) VALUES ('dead', 'local', 'target'), ('moved-dead', 'routed', 'target');
      INSERT INTO computed_update_run_history (task_id, base_id, seed_table_id, completed_at) VALUES
        ('recent','local','target',now()), ('moved-recent','routed','target',now()), ('old','local','target',now() - interval '1 day');`);
    });
    afterAll(async () => {
      await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool?.end();
    });

    describe('persisted outbox evidence', () => {
      const runtimeSchema = `${schema}_outbox`;
      let runtime: IV2NodeTestContainer;
      let outbox: IComputedUpdateOutbox;
      let baseId: string;
      let route: IComputedOutboxMaintenanceTarget;
      beforeAll(async () => {
        await pool.query(`CREATE SCHEMA ${runtimeSchema}`);
        const url = new URL(target.url);
        url.searchParams.set('options', `-c search_path=${runtimeSchema},public`);
        runtime = await createV2NodeTestContainer({
          connectionString: url.href,
          seedBase: false,
          computedUpdate: { hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' } },
        });
        baseId = runtime.baseId.toString();
        outbox = runtime.container.resolve<IComputedUpdateOutbox>(
          v2RecordRepositoryPostgresTokens.computedUpdateOutbox
        );
        route = {
          storage: 'byodb',
          cacheKey: runtimeSchema,
          url: runtime.connectionString,
          internalSchema: runtimeSchema,
          isMetaFallback: false,
          baseSpaceMapping: [{ baseId, spaceId: 'one' }],
        };
      }, 30000);
      afterAll(async () => {
        await runtime?.dispose();
        await pool.query(`DROP SCHEMA IF EXISTS ${runtimeSchema} CASCADE`);
      });

      const readTable = async (tableId: string) => {
        const result = await readComputedAnomalies(
          {
            listComputedOutboxMaintenanceTargets: async () => [route],
            getDataDatabaseForTablePreviewReadOnly: async () => route,
            readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
          },
          { tableId }
        );
        expect(result.unavailable).toBe(false);
        return result.rows;
      };

      it.each(['seed', 'field-backfill'] as const)(
        'still warns about a 180-second-old %s after retry merges it into new work',
        async (kind) => {
          const tableId = `tbl${getRandomString(16)}`;
          const fieldId = `fld${getRandomString(16)}`;
          const planHash = getRandomString(16);
          const enqueue = async (sourceChangedAt: Date) => {
            const common = {
              baseId,
              planHash,
              sourceChangedAt,
              runId: `cur${getRandomString(16)}`,
            };
            const result =
              kind === 'seed'
                ? await outbox.enqueueSeedTask({
                    ...common,
                    taskType: 'seed',
                    seedTableId: tableId,
                    seedRecordIds: [`rec${getRandomString(16)}`],
                    extraSeedRecords: [],
                    beforeImageRecords: [],
                    changedFieldIds: [fieldId],
                    changeType: 'update',
                  })
                : await outbox.enqueueFieldBackfill({
                    ...common,
                    taskType: 'field-backfill',
                    tableId,
                    fieldIds: [fieldId],
                    estimatedRowCount: 20,
                  });
            return result._unsafeUnwrap().taskId;
          };
          const taskId = await enqueue(new Date(Date.now() - 180_000));
          const task = (await outbox.claimById({ taskId, workerId: 'merge' }))._unsafeUnwrap();
          if (!task) throw new Error('Expected to claim the original task');
          const pending = await enqueue(new Date());
          expect((await outbox.releaseForRetry({ task, reason: 'lock' }))._unsafeUnwrap()).toBe(
            true
          );
          const rows = await readTable(tableId);
          expect(rows).toMatchObject([
            { taskId: pending, severity: 'warning', reasons: ['source_lag'], taskCount: 1 },
          ]);
          expect(rows[0].sourceLagSeconds).toBeGreaterThanOrEqual(180);
        }
      );

      it('alerts on three 35-second batches even with a heartbeat at 30 seconds', async () => {
        const tableId = `tbl${getRandomString(16)}`;
        const fieldId = `fld${getRandomString(16)}`;
        const runId = `cur${getRandomString(16)}`;
        const claimTimes: Date[] = [];
        for (let batch = 0; batch < 3; batch++) {
          const { taskId } = (
            await outbox.enqueueFieldBackfill({
              taskType: 'field-backfill',
              baseId,
              tableId,
              fieldIds: [fieldId],
              runId,
              planHash: getRandomString(16),
              estimatedRowCount: 20,
            })
          )._unsafeUnwrap();
          // Completion uses the database clock. Make the task due before the simulated claim.
          const { rows } = await pool.query<{ claimed: Date }>(
            `UPDATE ${runtimeSchema}.computed_update_outbox SET next_run_at = 'epoch'
             WHERE id = $1 RETURNING statement_timestamp()::timestamptz(3) - interval '35 seconds' AS claimed`,
            [taskId]
          );
          const now = rows[0].claimed;
          claimTimes.push(now);
          const task = (
            await outbox.claimById({ taskId, workerId: 'worker', now })
          )._unsafeUnwrap();
          if (!task?.lockedBy) throw new Error('Expected a leased batch');
          expect(
            (
              await outbox.renewLease({
                taskIds: [taskId],
                leaseOwner: task.lockedBy,
                now: new Date(now.getTime() + 30_000),
              })
            )._unsafeUnwrap()
          ).toEqual([taskId]);
          expect((await outbox.markDone(task))._unsafeUnwrap()).toBe(true);
        }
        // Index-effect sampling uses started_at to exclude batches already in flight.
        const history = await pool.query(
          `SELECT started_at, completed_at, duration_ms FROM ${runtimeSchema}.computed_update_run_history
           WHERE run_id = $1 ORDER BY completed_at`,
          [runId]
        );
        expect(history.rows.map((row) => row.started_at)).toEqual(claimTimes);
        const durations = history.rows.map((row, index) => {
          const elapsed = row.completed_at.getTime() - claimTimes[index].getTime();
          expect(elapsed).toBeGreaterThanOrEqual(35_000);
          expect(row.duration_ms).toBe(elapsed);
          return elapsed;
        });
        expect(await readTable(tableId)).toMatchObject([
          {
            runId,
            fieldId,
            severity: 'critical',
            reasons: ['slow_batches'],
            slowBatches: 3,
            avgBatchMs: Math.round(durations.reduce((sum, duration) => sum + duration, 0) / 3),
          },
        ]);

        // The same completed batches must remain visible to the cost monitor only on this route.
        const costs = await manager.inspectComputedCostHistory(route, 300_000, 10);
        const batches = costs.filter((row) => row.runId === runId);
        expect(batches).toHaveLength(3);
        for (const batch of batches) {
          expect(batch).toMatchObject({ baseId, unfinished: false, lineageIncomplete: false });
        }
        const unmapped = { ...route, baseSpaceMapping: [] };
        expect(await manager.inspectComputedCostHistory(unmapped, 300_000, 10)).toEqual([]);
      });

      it('withholds latency on overflowing lineage and linked backfills while retaining measured work', async () => {
        const overflowRoute = {
          ...route,
          baseSpaceMapping: ['root', 'bridge', 'hot', 'ordinary'].map((baseId) => ({
            baseId,
            spaceId: 'one',
          })),
        };
        await pool.query(`
          INSERT INTO ${runtimeSchema}.computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, predecessor_task_id, stage_depth,
             origin_run_ids, source_changed_at, completed_at, enqueued_at, outcome, steps, edges)
          SELECT task_id, base_id, 'orders', change_type, run_id, predecessor, depth,
            origins, date_trunc('second', now()) - interval '2 minutes',
            date_trunc('second', now()) - interval '1 minute', now() - interval '2 minutes',
            'succeeded', jsonb_build_array(jsonb_build_object(
              'tableId', 'orders', 'fieldIds', array[run_id], 'cost', jsonb_build_array(
                jsonb_build_object('fieldId', run_id, 'computed', 7, 'changed', 3, 'requeued', 0,
                  'elapsedMs', 100, 'fullScan', false)))), '[]'
          FROM (VALUES
            ('backfill-root', 'root', 'backfill', 'field-backfill', NULL, 0, '{}'::text[]),
            ('backfill-bridge', 'bridge', 'backfill', 'field-backfill', 'backfill-root', 1, '{}'),
            ('backfill-hot', 'hot', 'backfill', 'field-backfill', 'backfill-bridge', 2, '{}'),
            ('backfill-unrelated', 'ordinary', 'backfill', 'field-backfill', NULL, 0, '{}'),
            ('update-merged', 'hot', 'merged', 'update', NULL, 0, '{absorbed}'),
            ('update-absorbed', 'hot', 'absorbed', 'update', NULL, 0, '{}')
          ) h(task_id, base_id, run_id, change_type, predecessor, depth, origins);
          INSERT INTO ${runtimeSchema}.computed_update_outbox
            (id, base_id, seed_table_id, change_type, run_id, status, plan_hash, origin_run_ids)
          SELECT run_id, 'hot', 'orders', 'update', run_id, 'pending', run_id, '{}'
          FROM (SELECT 'filler-' || n AS run_id FROM generate_series(1, 1023) n) q;
          INSERT INTO ${runtimeSchema}.computed_update_outbox
            (id, base_id, seed_table_id, change_type, run_id, status, plan_hash, origin_run_ids)
          VALUES ('pending-merged', 'hot', 'orders', 'update', 'merged', 'pending', 'merged', '{absorbed}');
        `);
        const readCost = async () => {
          const rows = await manager.inspectComputedCostHistory(overflowRoute, 300_000, 10);
          const { partial, fields } = summarizeComputedCosts(rows);
          return {
            partial,
            fields: new Map(
              fields.map(({ baseId, fieldId, computed, maxLatencyMs }) => [
                `${baseId}/${fieldId}`,
                { computed, maxLatencyMs },
              ])
            ),
          };
        };
        expect(await readCost()).toEqual({
          partial: false,
          fields: new Map([
            ['root/backfill', { computed: 7, maxLatencyMs: 60_000 }],
            ['bridge/backfill', { computed: 7, maxLatencyMs: 60_000 }],
            ['hot/backfill', { computed: 7, maxLatencyMs: 60_000 }],
            ['ordinary/backfill', { computed: 7, maxLatencyMs: 60_000 }],
            ['hot/merged', { computed: 7, maxLatencyMs: null }],
            ['hot/absorbed', { computed: 7, maxLatencyMs: null }],
          ]),
        });
        await pool.query(`
          INSERT INTO ${runtimeSchema}.computed_update_outbox
            (id, base_id, seed_table_id, change_type, run_id, status, plan_hash)
          VALUES ('overflow', 'hot', 'orders', 'update', 'overflow', 'pending', 'overflow');
        `);
        expect(await readCost()).toEqual({
          partial: true,
          fields: new Map([
            ['root/backfill', { computed: 7, maxLatencyMs: null }],
            ['bridge/backfill', { computed: 7, maxLatencyMs: null }],
            ['hot/backfill', { computed: 7, maxLatencyMs: null }],
            ['ordinary/backfill', { computed: 7, maxLatencyMs: 60_000 }],
            ['hot/merged', { computed: 7, maxLatencyMs: null }],
            ['hot/absorbed', { computed: 7, maxLatencyMs: null }],
          ]),
        });
      });
    });

    it('excludes tenant copies and unrelated or expired samples from a default table read', async () => {
      const rows = await manager.readComputedAnomalyProbe(target, 'target');
      expect(rows.map((row) => row.taskId).sort()).toEqual(['dead', 'live', 'recent']);
      expect(rows.find((row) => row.sourceKind === 'history')).toMatchObject({
        durationMs: 20000,
        baseId: 'local',
        spaceId: 'one',
        stageDepth: 74,
      });
      expect(rows.find((row) => row.sourceKind === 'active')).toMatchObject({ stageDepth: 75 });
      expect(JSON.stringify(rows)).not.toMatch(/private-record|private-error/);
    });

    it('detects all-target edges and legacy timeouts without returning private SQL or filter data', async () => {
      await pool.query(`INSERT INTO computed_update_outbox
      (id, base_id, seed_table_id, change_type, steps, edges, dirty_stats, last_error) VALUES
      ('edge', 'local', 'origin', 'update', '[{"tableId":"linked","fieldIds":["f"],"literal":"private-value"}]',
        '[{"propagationMode":"allTargetRecords","filterCondition":"private-filter"}]',
        '{"seedAllTableIds":[]}', 'canceling statement due to statement timeout: private-query'),
      ('ordinary', 'local', 'linked', 'update', '[]', '[]', '{"seedAllTableIds":[],"seedAllCursors":{}}', 'deadlock')`);
      const rows = await manager.readComputedAnomalyProbe(target, 'linked');
      expect(rows.find((row) => row.taskId === 'edge')).toMatchObject({
        fullTable: true,
        statementTimeouts: 1,
        steps: [{ tableId: 'linked', fieldIds: ['f'] }],
      });
      expect(rows.find((row) => row.taskId === 'ordinary')).toMatchObject({
        fullTable: false,
        statementTimeouts: 0,
      });
      expect(JSON.stringify(rows)).not.toContain('private-');
    });

    it('checks the latest three batches per field even behind 500 faster successes', async () => {
      const route: IComputedOutboxMaintenanceTarget = {
        ...target,
        storage: 'byodb',
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'history', spaceId: 'three' }],
      };
      const reader = {
        listComputedOutboxMaintenanceTargets: async () => [route],
        getDataDatabaseForTablePreviewReadOnly: async () => route,
        readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
      };
      await pool.query(`INSERT INTO computed_update_run_history
        (task_id, base_id, seed_table_id, completed_at, steps, estimated_complexity)
        SELECT 'slow-' || i, 'history', 'origin', (now() at time zone 'UTC') - i * interval '1 minute',
          '[{"tableId":"slow","fieldIds":["tracked","other"]},{"tableId":"slow","fieldIds":["tracked"]}]', 1
        FROM generate_series(1,3) i;
        INSERT INTO computed_update_run_history
        (task_id, base_id, seed_table_id, completed_at, affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
        VALUES ('break', 'history', 'slow', (now() at time zone 'UTC') - interval '90 seconds', ARRAY['slow'], ARRAY['other'], 100, 1);
        INSERT INTO computed_update_run_history
        (task_id, base_id, seed_table_id, completed_at, duration_ms, estimated_complexity)
        SELECT 'fast-' || i, 'history', 'busy', now() at time zone 'UTC', 100, 1 FROM generate_series(1,500) i`);
      const page = await readComputedAnomalyMonitorPage(reader);
      expect(page.unavailable).toBe(false);
      expect(page.rows).toMatchObject([
        {
          tableId: 'slow',
          fieldId: 'tracked',
          taskId: 'slow-1',
          severity: 'critical',
          reasons: ['slow_batches'],
          slowBatches: 3,
          avgBatchMs: 20000,
        },
      ]);
      await pool.query(`INSERT INTO computed_update_run_history
        (task_id, base_id, seed_table_id, completed_at, affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
        VALUES ('new-fast', 'history', 'slow', now() at time zone 'UTC', ARRAY['slow'], ARRAY['tracked'], 15000, 1)`);
      expect(await readComputedAnomalyMonitorPage(reader)).toMatchObject({
        rows: [],
        unavailable: false,
      });
    });

    it('discovers new critical work behind a full console and advances across SQL pages', async () => {
      const route: IComputedOutboxMaintenanceTarget = {
        storage: 'byodb',
        cacheKey: 'busy',
        url: target.url,
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'busy', spaceId: 'three' }],
      };
      const reader = {
        listComputedOutboxMaintenanceTargets: async () => [route],
        getDataDatabaseForTablePreviewReadOnly: async () => route,
        readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
      };
      // Bind dates like the outbox writer. Server and worker time zones may differ.
      const now = new Date();
      await pool.query(
        `INSERT INTO computed_update_dead_letter
          (id, base_id, seed_table_id, affected_table_ids, affected_field_ids, source_changed_at)
        SELECT 'dead-' || i, 'busy', 'backlog', ARRAY['backlog'], ARRAY['old-' || i], $1::timestamp - interval '1 hour'
        FROM generate_series(1,500) i`,
        [now]
      );
      await pool.query(
        `INSERT INTO computed_update_outbox
          (id, base_id, seed_table_id, affected_table_ids, affected_field_ids, source_changed_at,
           created_at, estimated_complexity, dirty_stats)
        VALUES ('z-delayed', 'busy', 'backlog', ARRAY['backlog'], ARRAY['late'], $1::timestamp - interval '301 seconds',
                $1, 1, '{}')`,
        [now]
      );
      const consolePage = await readComputedAnomalies(reader);
      expect(consolePage.truncated).toBe(true);
      expect(consolePage.rows).toHaveLength(500);
      expect(consolePage.rows.every((row) => row.status === 'dead')).toBe(true);
      const delayed = expect.objectContaining({
        taskId: 'z-delayed',
        severity: 'critical',
        reasons: ['source_lag'],
      });
      expect((await readComputedAnomalyMonitorPage(reader)).rows).toContainEqual(delayed);
      const link = { tableId: 'backlog', taskId: 'z-delayed' };
      const detail = await readComputedAnomalies(reader, link);
      expect(detail.rows[0]).toEqual(delayed);
      expect(detail.rows).toHaveLength(500);
      expect(detail.truncated).toBe(true);

      // Fill the active SQL page too. Leaving both backlogs in place must not
      // pin subsequent samples to the same first 500 tasks.
      await pool.query(
        `INSERT INTO computed_update_outbox
        (id, base_id, seed_table_id, affected_table_ids, affected_field_ids, source_changed_at)
        SELECT 'a-' || i, 'busy', 'backlog', ARRAY['backlog'], ARRAY['active-' || i], $1::timestamp - interval '20 minutes'
        FROM generate_series(1,500) i`,
        [now]
      );
      // The linked task is now outside both SQL and display limits.
      expect((await readComputedAnomalies(reader, link)).rows[0]).toEqual(delayed);
      const analysis = await readComputedAnomalies(reader, { ...link, fieldId: 'late' });
      expect(analysis).toMatchObject({ rows: [delayed], unavailable: false, truncated: false });
      expect((await readComputedAnomalies(reader, { ...link, fieldId: 'unknown' })).rows).toEqual(
        []
      );
      expect((await readComputedAnomalies(reader, { ...link, tableId: 'other' })).rows).toEqual([]);
      const first = await readComputedAnomalyMonitorPage(reader);
      expect(first.rows).not.toContainEqual(delayed);
      const second = await readComputedAnomalyMonitorPage(reader, first.nextCursors);
      expect(second.rows).toContainEqual(delayed);
      const wrapped = await readComputedAnomalyMonitorPage(reader, second.nextCursors);
      expect(wrapped.rows).toContainEqual(expect.objectContaining({ taskId: 'a-1' }));

      await pool.query(`UPDATE computed_update_outbox SET run_id = 'other', affected_field_ids = ARRAY['late']
        WHERE base_id = 'busy' AND id LIKE 'a-%';
        INSERT INTO computed_update_run_history
        (task_id, base_id, seed_table_id, affected_table_ids, affected_field_ids, estimated_complexity)
        VALUES ('previous', 'busy', 'backlog', ARRAY['backlog'], ARRAY['late'], 1)`);
      // The competing run now outranks the linked task on the same field.
      const focused = await readComputedAnomalies(reader, link);
      expect(focused.rows[0]).toEqual(delayed);
      expect(focused.rows[0]).toMatchObject({ runId: 'run', avgBatchMs: 20000 });
      const continuation = await readComputedAnomalies(reader, {
        tableId: 'backlog',
        fieldId: 'late',
        taskId: 'previous',
      });
      expect(continuation).toMatchObject({ rows: [delayed], unavailable: false });
    });

    it('limits a tenant probe to the internal schema and its mapped bases', async () => {
      const url = new URL(target.url);
      url.searchParams.delete('options');
      const tenant: IComputedOutboxMaintenanceTarget = {
        storage: 'byodb',
        url: url.href,
        cacheKey: 'tenant',
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'routed', spaceId: 'two' }],
      };
      const rows = await manager.readComputedAnomalyProbe(tenant);
      expect(rows.map((row) => row.taskId).sort()).toEqual(['moved', 'moved-dead', 'moved-recent']);
      expect(rows.map((row) => row.spaceId)).toEqual(['two', 'two', 'two']);
      expect(
        await manager.readComputedAnomalyProbe({
          ...tenant,
          baseSpaceMapping: [],
        })
      ).toEqual([]);
    });

    it('preserves same-run continuation B (with and without fieldId) on old link list(tableId, A) under 500 dead letters', async () => {
      const route: IComputedOutboxMaintenanceTarget = {
        storage: 'byodb',
        cacheKey: 'repro1',
        url: target.url,
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'repro1', spaceId: 's1' }],
      };
      const reader = {
        listComputedOutboxMaintenanceTargets: async () => [route],
        getDataDatabaseForTablePreviewReadOnly: async () => route,
        readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
      };
      const now = new Date();
      await pool.query(
        `INSERT INTO computed_update_dead_letter
          (id, base_id, seed_table_id, affected_table_ids, affected_field_ids, source_changed_at, failed_at)
        SELECT 'r1-dead-' || i, 'repro1', 'tblR1', ARRAY['tblR1'], ARRAY['old-' || i],
          $1::timestamp - interval '1 hour', $1::timestamp - interval '10 minutes'
        FROM generate_series(1,500) i`,
        [now]
      );
      // Task A (delayed 301s) completed > 15m ago (outside history_rows window) and rotated to same-run B.
      await pool.query(
        `INSERT INTO computed_update_run_history
          (task_id, base_id, seed_table_id, change_type, run_id, source_changed_at, completed_at,
           affected_table_ids, affected_field_ids, estimated_complexity, duration_ms)
        VALUES
          ('taskA', 'repro1', 'tblR1', 'field-backfill', 'runR1', $1::timestamp - interval '301 seconds',
           $1::timestamp - interval '20 minutes', ARRAY['tblR1'], ARRAY['fldR1'], 1, 22000),
          ('taskTblA', 'repro1', 'tblR1', 'update', 'runTblR1', $1::timestamp - interval '301 seconds',
           $1::timestamp - interval '20 minutes', ARRAY['tblR1'], NULL, 1, 18000)`,
        [now]
      );
      await pool.query(
        `INSERT INTO computed_update_outbox
          (id, base_id, seed_table_id, change_type, run_id, source_changed_at, created_at,
           affected_table_ids, affected_field_ids, estimated_complexity, dirty_stats)
        VALUES
          ('taskB', 'repro1', 'tblR1', 'field-backfill', 'runR1', $1::timestamp - interval '301 seconds',
           $1, ARRAY['tblR1'], ARRAY['fldR1'], 1, '{}'),
          ('taskUnrelatedRun', 'repro1', 'tblR1', 'field-backfill', 'runOther', $1::timestamp - interval '400 seconds',
           $1, ARRAY['tblR1'], ARRAY['fldR1'], 1, '{}'),
          ('taskWrongChangeType', 'repro1', 'tblR1', 'update', 'runR1', $1::timestamp - interval '400 seconds',
           $1, ARRAY['tblR1'], ARRAY['fldR1'], 1, '{}'),
          ('taskWrongField', 'repro1', 'tblR1', 'field-backfill', 'runR1', $1::timestamp - interval '400 seconds',
           $1, ARRAY['tblR1'], ARRAY['fldWrong'], 1, '{}'),
          ('taskTblB', 'repro1', 'tblR1', 'update', 'runTblR1', $1::timestamp - interval '301 seconds',
           $1, ARRAY['tblR1'], NULL, 1, '{}'),
          ('taskTblWrongRun', 'repro1', 'tblR1', 'update', 'runTblOther', $1::timestamp - interval '400 seconds',
           $1, ARRAY['tblR1'], NULL, 1, '{}')`,
        [now]
      );
      const detail = await readComputedAnomalies(reader, {
        tableId: 'tblR1',
        taskId: 'taskA',
      });
      expect(detail.rows).toHaveLength(500);
      expect(detail.rows[0]).toMatchObject({
        taskId: 'taskB',
        runId: 'runR1',
        fieldId: 'fldR1',
        changeType: 'field-backfill',
        severity: 'critical',
      });
      // Targeted analysis by fieldId excludes unrelated runs.
      const targeted = await readComputedAnomalies(reader, {
        tableId: 'tblR1',
        fieldId: 'fldR1',
        taskId: 'taskA',
      });
      expect(targeted.rows).toHaveLength(1);
      expect(targeted.rows[0]).toMatchObject({
        taskId: 'taskB',
        runId: 'runR1',
      });

      // Table-level detail without fieldId resolves same-run B and excludes unrelated runs/fields.
      const tableLevelDetail = await readComputedAnomalies(reader, {
        tableId: 'tblR1',
        taskId: 'taskTblA',
      });
      expect(tableLevelDetail.rows).toHaveLength(500);
      expect(tableLevelDetail.rows[0]).toMatchObject({
        taskId: 'taskTblB',
        runId: 'runTblR1',
        fieldId: undefined,
        changeType: 'update',
        severity: 'critical',
      });
    });

    it('preserves cross-run full_table evidence for immediate analyze after 2 succeeded + 1 queued backfills', async () => {
      const route: IComputedOutboxMaintenanceTarget = {
        storage: 'byodb',
        cacheKey: 'repro2',
        url: target.url,
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'repro2', spaceId: 's2' }],
      };
      const reader = {
        listComputedOutboxMaintenanceTargets: async () => [route],
        getDataDatabaseForTablePreviewReadOnly: async () => route,
        readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
      };
      const now = new Date();
      await pool.query(
        `INSERT INTO computed_update_run_history
          (task_id, base_id, seed_table_id, change_type, run_id, source_changed_at, completed_at,
           affected_table_ids, affected_field_ids, estimated_complexity, duration_ms)
        VALUES
          ('ft-h1', 'repro2', 'tblR2', 'field-backfill', 'ft-run-1', $1::timestamp - interval '60 seconds',
           $1::timestamp - interval '40 seconds', ARRAY['tblR2'], ARRAY['fldR2'], 20000, 4000),
          ('ft-h2', 'repro2', 'tblR2', 'field-backfill', 'ft-run-2', $1::timestamp - interval '30 seconds',
           $1::timestamp - interval '10 seconds', ARRAY['tblR2'], ARRAY['fldR2'], 20000, 7000)`,
        [now]
      );
      await pool.query(
        `INSERT INTO computed_update_outbox
          (id, base_id, seed_table_id, change_type, run_id, status, source_changed_at, created_at,
           affected_table_ids, affected_field_ids, estimated_complexity, dirty_stats)
        VALUES
          ('ft-q3', 'repro2', 'tblR2', 'field-backfill', 'ft-run-3', 'pending', $1::timestamp - interval '5 seconds',
           $1, ARRAY['tblR2'], ARRAY['fldR2'], 20000, '{}'),
          ('ft-healthy', 'repro2', 'tblR2', 'update', 'ft-run-4', 'pending', $1::timestamp - interval '5 seconds',
           $1, ARRAY['tblR2'], ARRAY['fldR2'], 20, '{}')`,
        [now]
      );
      const monitor = await readComputedAnomalyMonitorPage(reader);
      const tableDetail = await readComputedAnomalies(reader, {
        tableId: 'tblR2',
      });
      const shown = tableDetail.rows[0];
      expect(monitor.rows).toContainEqual(
        expect.objectContaining({
          tableId: 'tblR2',
          fieldId: 'fldR2',
          reasons: ['full_table'],
        })
      );
      expect(shown).toMatchObject({
        fieldId: 'fldR2',
        reasons: ['full_table'],
      });

      const analyzed = await readComputedAnomalies(reader, {
        tableId: 'tblR2',
        fieldId: 'fldR2',
        taskId: shown.taskId,
      });
      expect(analyzed.rows).toHaveLength(1);
      expect(analyzed.rows[0]).toMatchObject({
        taskId: shown.taskId,
        runId: shown.runId,
        reasons: ['full_table'],
        avgBatchMs: shown.avgBatchMs,
      });

      // An unrelated non-full-table task on the same field must not borrow full_table status.
      const healthy = await readComputedAnomalies(reader, {
        tableId: 'tblR2',
        fieldId: 'fldR2',
        taskId: 'ft-healthy',
      });
      expect(healthy.rows).toEqual([]);
    });

    it('opens, recovers, and re-opens within cooldown on slow->fast->slow behind 501 other-field successes', async () => {
      const route: IComputedOutboxMaintenanceTarget = {
        storage: 'byodb',
        cacheKey: 'repro3',
        url: target.url,
        isMetaFallback: false,
        internalSchema: schema,
        baseSpaceMapping: [{ baseId: 'repro3', spaceId: 's3' }],
      };
      const reader = {
        listComputedOutboxMaintenanceTargets: async () => [route],
        getDataDatabaseForTablePreviewReadOnly: async () => route,
        readComputedAnomalyProbe: manager.readComputedAnomalyProbe.bind(manager),
      };
      const prefix = randomUUID();
      const redis = process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET
        ? new Redis({
            path: process.env.TEABLE_COMPUTED_TEST_REDIS_SOCKET,
            maxRetriesPerRequest: 1,
          })
        : undefined;
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      try {
        vi.stubEnv('BACKEND_QUEUE_PREFIX', prefix);
        const service = new ComputedAnomalyNotificationService(
          { publicOrigin: 'https://example.test' },
          redis ? ({ client: Promise.resolve(redis) } as never) : undefined
        );
        const sample = () =>
          service.sample((tableId, cursors, scope) =>
            tableId
              ? readComputedAnomalies(reader, {
                  tableId,
                  ...(scope
                    ? {
                        fieldId: scope.fieldId ?? null,
                        changeType: scope.changeType,
                      }
                    : {}),
                })
              : readComputedAnomalyMonitorPage(reader, cursors)
          );
        const now = Date.now();
        await pool.query(
          `INSERT INTO computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, completed_at,
             affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
          SELECT 'r3-other-' || i, 'repro3', 'tblR3', 'field-backfill', 'r3-other',
            $1::timestamp at time zone 'UTC',
            ARRAY['tblR3'], ARRAY['fldOther'], 100, 1
          FROM generate_series(1,501) i`,
          [new Date(now - 10_000)]
        );
        await pool.query(
          `INSERT INTO computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, completed_at,
             affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
          SELECT 'r3-slow1-' || i, 'repro3', 'tblR3', 'field-backfill', 'r3-run1',
            ($1::timestamp at time zone 'UTC') + i * interval '1 second',
            ARRAY['tblR3'], ARRAY['fldTracked'], 20000, 1
          FROM generate_series(1,3) i`,
          [new Date(now - 9_000)]
        );
        await sample();
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            transition: 'opened',
            fieldId: 'fldTracked',
          })
        );

        await pool.query(
          `INSERT INTO computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, completed_at,
             affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
          VALUES ('r3-fast', 'repro3', 'tblR3', 'field-backfill', 'r3-run2',
            $1::timestamp at time zone 'UTC',
            ARRAY['tblR3'], ARRAY['fldTracked'], 100, 1)`,
          [new Date(now - 4_000)]
        );
        await sample();
        expect(logSpy).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            transition: 'recovered',
            fieldId: 'fldTracked',
          })
        );

        await pool.query(
          `INSERT INTO computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, completed_at,
             affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
          SELECT 'r3-slow2-' || i, 'repro3', 'tblR3', 'field-backfill', 'r3-run3',
            ($1::timestamp at time zone 'UTC') + i * interval '1 second',
            ARRAY['tblR3'], ARRAY['fldTracked'], 20000, 1
          FROM generate_series(1,3) i`,
          [new Date(now - 3_000)]
        );
        await sample();
        expect(errorSpy).toHaveBeenCalledTimes(2);
        expect(errorSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            transition: 'opened',
            fieldId: 'fldTracked',
          })
        );

        // Sampling again within cooldown deduplicates rather than reopening.
        await sample();
        expect(errorSpy).toHaveBeenCalledTimes(2);

        // If the tracked field itself fills its 500-row sample limit, recovery must NOT trigger.
        await pool.query(
          `INSERT INTO computed_update_run_history
            (task_id, base_id, seed_table_id, change_type, run_id, completed_at,
             affected_table_ids, affected_field_ids, duration_ms, estimated_complexity)
          SELECT 'r3-fill-' || i, 'repro3', 'tblR3', 'field-backfill', 'r3-run4',
            $1::timestamp at time zone 'UTC',
            ARRAY['tblR3'], ARRAY['fldTracked'], 100, 1
          FROM generate_series(1,500) i`,
          [new Date(now - 1_000)]
        );
        await sample();
        expect(logSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
        logSpy.mockRestore();
        vi.unstubAllEnvs();
        if (redis) {
          await redis.del(
            ...['lease', 'active', 'cursor', 'pending'].map(
              (key) => `{${prefix}:computed-anomalies}:${key}`
            )
          );
          redis.disconnect();
        }
      }
    });
  }
);
