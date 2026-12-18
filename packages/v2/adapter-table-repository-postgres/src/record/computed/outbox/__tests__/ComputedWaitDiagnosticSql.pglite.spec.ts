import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { computedReliabilitySchemaSql } from '@teable/v2-postgres-schema';
import { afterEach, describe, expect, it } from 'vitest';

const DIAGNOSTIC_SQL_PATH = fileURLToPath(
  new URL(
    '../../../../../../../../../docs/operations/t16433-computed-wait-diagnostic.sql',
    import.meta.url
  )
);
// The SQL is an internal runbook in the root docs, which the open-source tree does not carry.
// Check for the enterprise backend, not the file, so a moved or renamed file still fails here.
const ENTERPRISE_BACKEND_PATH = fileURLToPath(
  new URL('../../../../../../../../../enterprise/backend-ee', import.meta.url)
);

const renderPsqlScript = (rawSql: string, vars: Record<string, string> = {}): string => {
  const resolved: Record<string, string> = { ...vars };
  const branchStack: boolean[] = [];
  const isActive = () => branchStack.every(Boolean);
  const outLines: string[] = [];

  for (const line of rawSql.split(/\r?\n/)) {
    const trimmed = line.trim();
    const ifMatch = /^\\if\s+:\{\?(\w+)\}$/.exec(trimmed);
    if (ifMatch) {
      branchStack.push(Object.hasOwn(resolved, ifMatch[1]));
      continue;
    }
    if (trimmed === '\\else') {
      if (branchStack.length > 0) {
        branchStack[branchStack.length - 1] = !branchStack[branchStack.length - 1];
      }
      continue;
    }
    if (trimmed === '\\endif') {
      branchStack.pop();
      continue;
    }
    if (trimmed.startsWith('\\set ')) {
      if (isActive()) {
        const setMatch = /^\\set\s+(\w+)\s+(\S.*)$/.exec(trimmed);
        if (setMatch) {
          const [, name, rawValue] = setMatch;
          if (name !== 'ON_ERROR_STOP') {
            const unquoted =
              rawValue.startsWith("'") && rawValue.endsWith("'")
                ? rawValue.slice(1, -1).replaceAll("''", "'")
                : rawValue;
            resolved[name] = unquoted;
          }
        }
      }
      continue;
    }
    if (!isActive() || trimmed.startsWith('\\')) {
      continue;
    }
    const substituted = line.replaceAll(/:'(\w+)'/g, (_, name: string) => {
      const value = resolved[name] ?? '';
      return `'${value.replaceAll("'", "''")}'`;
    });
    outLines.push(substituted);
  }

  return outLines.join('\n');
};

type DiagnosticReport = Record<string, any>;

const extractReport = (
  results: Array<{ rows: Array<Record<string, unknown>> }>
): DiagnosticReport => {
  const row = results.find((entry) => entry.rows?.[0] && 'report' in entry.rows[0])?.rows[0];
  if (!row) {
    throw new Error('Diagnostic SQL did not return a report row');
  }
  const raw = row.report;
  return typeof raw === 'string'
    ? (JSON.parse(raw) as DiagnosticReport)
    : (raw as DiagnosticReport);
};

describe.skipIf(!existsSync(ENTERPRISE_BACKEND_PATH))('t16433-computed-wait-diagnostic.sql', () => {
  const clients: PGlite[] = [];

  const createDb = async () => {
    const db = new PGlite();
    clients.push(db);
    await db.waitReady;
    return db;
  };

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
  });

  it('omits cell values, queue errors and pause reasons from default and focused reports', async () => {
    const db = await createDb();
    const rawSql = readFileSync(DIAGNOSTIC_SQL_PATH, 'utf8');
    const outboxMarker = 'private-outbox@example.invalid';
    const deadLetterMarker = 'PRIVATE_REJECTED_INPUT';
    const pauseMarker = 'private-operator@example.invalid';

    await db.exec(`
      CREATE SCHEMA "bseMixed0000000001";
      CREATE TABLE "bseMixed0000000001"."tblMixedReport001" (
        "__id" text PRIMARY KEY,
        "col_secret" text
      );
      INSERT INTO "bseMixed0000000001"."tblMixedReport001" ("__id", "col_secret")
      VALUES ('rec0001', 'CONFIDENTIAL_CELL_VALUE_DO_NOT_LEAK');

      CREATE TABLE space (
        id text PRIMARY KEY,
        name text,
        deleted_time timestamptz
      );
      CREATE TABLE space_data_db_binding (
        id text PRIMARY KEY,
        space_id text UNIQUE NOT NULL,
        mode text NOT NULL,
        state text NOT NULL
      );
      CREATE TABLE base (
        id text PRIMARY KEY,
        space_id text NOT NULL,
        name text,
        v2_enabled boolean NOT NULL DEFAULT false,
        provision_state text NOT NULL DEFAULT 'ready',
        deleted_time timestamptz
      );
      CREATE TABLE table_meta (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        name text NOT NULL,
        db_table_name text NOT NULL,
        provision_state text NOT NULL DEFAULT 'ready',
        deleted_time timestamptz
      );
      CREATE TABLE field (
        id text PRIMARY KEY,
        table_id text NOT NULL,
        name text NOT NULL,
        type text NOT NULL,
        db_field_type text NOT NULL,
        is_computed boolean,
        is_lookup boolean,
        is_conditional_lookup boolean,
        is_multiple_cell_value boolean,
        is_pending boolean,
        has_error boolean,
        provision_state text DEFAULT 'ready',
        needs_periodic_refresh boolean DEFAULT false,
        refresh_cadence text,
        deleted_time timestamptz
      );
      CREATE TABLE _prisma_migrations (
        id text PRIMARY KEY,
        migration_name text NOT NULL,
        finished_at timestamptz
      );
      CREATE TABLE schema_operation (
        id text PRIMARY KEY,
        type text NOT NULL,
        status text NOT NULL,
        base_id text,
        table_id text
      );
      CREATE TABLE computed_update_outbox (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        worker_lane text NOT NULL DEFAULT 'production',
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        status text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        max_attempts integer NOT NULL DEFAULT 8,
        next_run_at timestamptz NOT NULL,
        locked_at timestamptz,
        last_error text,
        estimated_complexity integer NOT NULL DEFAULT 0,
        stage_depth integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE computed_update_dead_letter (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        worker_lane text NOT NULL DEFAULT 'production',
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        last_error text,
        failed_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE computed_update_pause_scope (
        id text PRIMARY KEY,
        scope_type text NOT NULL,
        scope_id text NOT NULL,
        mode text NOT NULL DEFAULT 'pause',
        table_id text,
        write_policy text NOT NULL DEFAULT 'allow_bounded',
        paused_at timestamptz NOT NULL,
        resume_at timestamptz,
        reason text
      );
      CREATE TABLE computed_update_run_history (
        task_id text PRIMARY KEY,
        base_id text NOT NULL,
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        run_id text NOT NULL,
        origin_run_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
        steps jsonb,
        edges jsonb,
        affected_table_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
        affected_field_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
        source_field_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
        seed_record_count integer NOT NULL DEFAULT 0,
        stage_depth integer NOT NULL DEFAULT 0,
        predecessor_task_id text,
        run_total_steps integer NOT NULL DEFAULT 0,
        run_completed_steps_before integer NOT NULL DEFAULT 0,
        sync_max_level integer,
        estimated_complexity integer NOT NULL DEFAULT 0,
        attempts integer NOT NULL DEFAULT 0,
        outcome text NOT NULL,
        source_changed_at timestamptz,
        enqueued_at timestamptz NOT NULL,
        started_at timestamptz,
        completed_at timestamptz NOT NULL,
        duration_ms integer NOT NULL DEFAULT 0
      );
      CREATE TABLE computed_field_activity (
        field_id text PRIMARY KEY,
        table_id text NOT NULL,
        base_id text NOT NULL,
        status text NOT NULL,
        active_task_count integer NOT NULL DEFAULT 0,
        processing_task_count integer NOT NULL DEFAULT 0,
        queued_at timestamptz,
        started_at timestamptz,
        last_completed_at timestamptz,
        last_duration_ms integer,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE computed_table_activity (
        table_id text PRIMARY KEY,
        base_id text NOT NULL,
        status text NOT NULL,
        calculating_field_count integer NOT NULL DEFAULT 0,
        queued_field_count integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL
      );
      CREATE TABLE computed_task_field_ref (
        task_id text NOT NULL,
        field_id text NOT NULL,
        table_id text NOT NULL,
        base_id text NOT NULL,
        was_processing boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL,
        PRIMARY KEY (task_id, field_id)
      );
      ${computedReliabilitySchemaSql}

      INSERT INTO space (id, name) VALUES ('spcTest00000000001', 'PrivateSpaceName');
      INSERT INTO space_data_db_binding (id, space_id, mode, state)
      VALUES ('bind_1', 'spcTest00000000001', 'default', 'ready');
      INSERT INTO base (id, space_id, name, v2_enabled)
      VALUES
        ('bseMixed0000000001', 'spcTest0000000001', 'PrivateReportName', true),
        ('bseSecond000000002', 'spcTest0000000001', 'PrivateSecondaryName', true);
      INSERT INTO table_meta (id, base_id, name, db_table_name)
      VALUES
        ('tblMixedReport001', 'bseMixed0000000001', 'PrivateTableName', 'bseMixed0000000001.tblMixedReport001'),
        ('tblSecond000000002', 'bseSecond000000002', 'PrivateOtherTable', 'public.other_tbl');
      INSERT INTO field (id, table_id, name, type, db_field_type, is_computed)
      VALUES ('fldFormula00000001', 'tblMixedReport001', 'PrivateFieldName', 'formula', 'TEXT', true);
      INSERT INTO _prisma_migrations (id, migration_name, finished_at)
      VALUES ('m1', '20261213000000_add_computed_pause_field_controls', now());
      INSERT INTO schema_operation (id, type, status, base_id, table_id)
      VALUES ('sop1', 'field_backfill', 'pending', 'bseMixed0000000001', 'tblMixedReport001');

      INSERT INTO computed_update_run_history (
        task_id, base_id, seed_table_id, change_type, run_id, origin_run_ids,
        seed_record_count, stage_depth, estimated_complexity, attempts, outcome,
        source_changed_at, enqueued_at, started_at, completed_at, duration_ms
      ) VALUES
        (
          'cuo_hist_1', 'bseMixed0000000001', 'tblMixedReport001', 'update', 'run1',
          ARRAY['r1', 'r2', 'r3'], 3, 0, 20, 0, 'succeeded',
          now() - interval '66 minutes', now() - interval '65 minutes',
          now() - interval '62 minutes', now() - interval '61 minutes', 400
        ),
        (
          'cuo_hist_2', 'bseSecond000000002', 'tblSecond000000002', 'update', 'run2',
          ARRAY['r4'], 200, 1, 50, 2, 'succeeded',
          now() - interval '65 minutes', now() - interval '64 minutes',
          now() - interval '62 minutes 25 seconds', now() - interval '62 minutes', 1230
        ),
        (
          'cuo_hist_3', 'bseMixed0000000001', 'tblMixedReport001', 'insert', 'run3',
          ARRAY[]::text[], 1, 0, 5, 0, 'succeeded',
          now() - interval '63 minutes', now() - interval '63 minutes',
          now() - interval '62 minutes 55 seconds', now() - interval '62 minutes 50 seconds', 50
        ),
        (
          'cuo_hist_4', 'bseSecond000000002', 'tblSecond000000002', 'update', 'run4',
          ARRAY['r5'], 5, 0, 10, 0, 'succeeded',
          now() - interval '30 minutes', now() - interval '30 minutes',
          now() - interval '29 minutes 50 seconds', now() - interval '29 minutes 45 seconds', 100
        );

      INSERT INTO computed_update_outbox (
        id, base_id, seed_table_id, change_type, status, attempts, next_run_at,
        last_error, created_at, updated_at
      ) VALUES (
        'cuo_live_1', 'bseMixed0000000001', 'tblMixedReport001', 'update', 'pending', 0,
        now() + interval '10 seconds', '${outboxMarker} lock unavailable', now() - interval '2 minutes', now()
      );
      INSERT INTO computed_update_dead_letter (
        id, base_id, seed_table_id, change_type, attempts, last_error, failed_at, created_at, updated_at
      ) VALUES (
        'cuo_dlq_1', 'bseSecond000000002', 'tblSecond000000002', 'update', 8,
        '${deadLetterMarker} field not found', now() - interval '10 minutes', now() - interval '20 minutes', now()
      );
      INSERT INTO computed_update_pause_scope (
        id, scope_type, scope_id, mode, paused_at, resume_at, reason
      ) VALUES (
        'pause_1', 'base', 'bseMixed0000000001', 'pause',
        now() - interval '1 hour', now() - interval '10 minutes', '${pauseMarker} maintenance window'
      );
      INSERT INTO computed_reliability_issue (
        id, task_id, base_id, source_table_id, error, failure_kind, failure_phase, error_code, status
      ) VALUES (
        'cri_1', 'cuo_rel_1', 'bseMixed0000000001', 'tblMixedReport001',
        'code_bug', 'code_bug', 'execute', 'computed.code_bug', 'open'
      );
      INSERT INTO computed_field_activity (
        field_id, table_id, base_id, status, active_task_count, processing_task_count, queued_at, updated_at
      ) VALUES (
        'fldFormula00000001', 'tblMixedReport001', 'bseMixed0000000001', 'queued', 1, 0,
        now() - interval '10 minutes', now()
      );
      INSERT INTO computed_table_activity (
        table_id, base_id, status, calculating_field_count, queued_field_count, updated_at
      ) VALUES (
        'tblMixedReport001', 'bseMixed0000000001', 'calculating', 0, 1, now()
      );
    `);

    const bareReport = extractReport(await db.exec(renderPsqlScript(rawSql)));
    expect(bareReport.meta.issue).toBe('T16433');
    expect(bareReport.schemaSignals.tableAvailability.computed_update_run_history).toBe(true);
    expect(bareReport.runHistorySummary.overall.totalTasks).toBe(4);
    expect(bareReport.runHistorySummary.overall.waitGtThresholdCount).toBe(2);
    expect(bareReport.liveQueueSummary.fieldActivity.orphanActiveFieldCount).toBe(1);
    expect(bareReport.liveQueueSummary.fieldActivity.staleActiveGt5mCount).toBe(1);
    expect(bareReport.liveQueueSummary.reliabilityIssues.groupedCounts[0].failureKind).toBe(
      'code_bug'
    );
    expect(bareReport.focusTargets.focusBase).toBeNull();
    expect(bareReport.focusTargets.focusTable).toBeNull();

    const focusedReport = extractReport(
      await db.exec(
        renderPsqlScript(rawSql, {
          focus_base_id: 'bseMixed0000000001',
          focus_table_id: 'tblMixedReport001',
          secondary_base_id: 'bseSecond000000002',
          build_tag: 'v-test-1',
        })
      )
    );
    for (const report of [bareReport, focusedReport]) {
      const serialized = JSON.stringify(report);
      for (const marker of [
        outboxMarker,
        deadLetterMarker,
        pauseMarker,
        'CONFIDENTIAL_CELL_VALUE_DO_NOT_LEAK',
        'PrivateReportName',
        'PrivateTableName',
        'PrivateFieldName',
      ]) {
        expect(serialized).not.toContain(marker);
      }
      expect(report.liveQueueSummary.outbox.statusCounts).toMatchObject([
        { status: 'pending', count: 1, withErrorCount: 1 },
      ]);
      expect(report.liveQueueSummary.deadLetter.byChangeType).toMatchObject([
        { changeType: 'update', count: 1, withErrorCount: 1 },
      ]);
      expect(report.liveQueueSummary.pauseScopes.scopes[0]).toMatchObject({
        id: 'pause_1',
        expired: true,
      });
    }
    expect(focusedReport.focusTargets.focusBase.liveOutbox.sampleTasks[0]).toMatchObject({
      id: 'cuo_live_1',
      hasError: true,
    });
    expect(focusedReport.focusTargets.secondaryBase.liveDeadLetter.samples[0]).toMatchObject({
      id: 'cuo_dlq_1',
      hasError: true,
    });
    expect(focusedReport.meta.params.buildTag).toBe('v-test-1');
    expect(focusedReport.focusTargets.focusTable.storage.relationExists).toBe(true);
    expect(focusedReport.focusTargets.focusTable.storage.schema).toBe('bseMixed0000000001');
    expect(focusedReport.focusTargets.focusTable.storage.table).toBe('tblMixedReport001');
    expect(
      focusedReport.focusTargets.focusBase.runHistoryBreakdown.overall.waitGtThresholdCount
    ).toBe(1);
    expect(
      focusedReport.focusTargets.secondaryBase.runHistoryBreakdown.overall.waitGtThresholdCount
    ).toBe(1);
    expect(
      focusedReport.runHistorySummary.longestWaitSamples[0].concurrentGlobalTasksDuringWait
    ).toBeGreaterThanOrEqual(2);
  });

  it('degrades cleanly on older schemas missing optional tables and newer columns', async () => {
    const db = await createDb();
    const rawSql = readFileSync(DIAGNOSTIC_SQL_PATH, 'utf8');

    await db.exec(`
      CREATE TABLE base (
        id text PRIMARY KEY,
        space_id text NOT NULL,
        deleted_time timestamptz
      );
      CREATE TABLE table_meta (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        db_table_name text NOT NULL,
        deleted_time timestamptz
      );
      CREATE TABLE field (
        id text PRIMARY KEY,
        table_id text NOT NULL,
        type text NOT NULL,
        db_field_type text NOT NULL,
        is_computed boolean,
        is_lookup boolean,
        deleted_time timestamptz
      );
      CREATE TABLE computed_update_outbox (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        status text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        max_attempts integer NOT NULL DEFAULT 8,
        next_run_at timestamp(3) NOT NULL,
        locked_at timestamp(3),
        last_error text,
        estimated_complexity integer NOT NULL DEFAULT 0,
        created_at timestamp(3) NOT NULL,
        updated_at timestamp(3) NOT NULL
      );
      CREATE TABLE computed_update_pause_scope (
        id text PRIMARY KEY,
        scope_type text NOT NULL,
        scope_id text NOT NULL,
        paused_at timestamp(3) NOT NULL,
        resume_at timestamp(3),
        reason text
      );
      CREATE TABLE computed_update_run_history (
        task_id text PRIMARY KEY,
        base_id text NOT NULL,
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        enqueued_at timestamp(3) NOT NULL,
        started_at timestamp(3),
        completed_at timestamp(3) NOT NULL,
        duration_ms integer NOT NULL DEFAULT 0
      );

      INSERT INTO base (id, space_id) VALUES ('bseLegacy0000000001', 'spcLegacy0000000001');
      INSERT INTO computed_update_pause_scope (id, scope_type, scope_id, paused_at)
      VALUES ('p_legacy', 'base', 'bseLegacy0000000001', (now() AT TIME ZONE 'UTC')::timestamp);
      INSERT INTO computed_update_run_history (
        task_id, base_id, seed_table_id, change_type, attempts, enqueued_at, started_at, completed_at, duration_ms
      ) VALUES (
        'legacy_1', 'bseLegacy0000000001', 'tblLegacy0000000001', 'update', 0,
        ((now() - interval '2 minutes') AT TIME ZONE 'UTC')::timestamp,
        ((now() - interval '30 seconds') AT TIME ZONE 'UTC')::timestamp,
        ((now() - interval '20 seconds') AT TIME ZONE 'UTC')::timestamp,
        10000
      );
    `);

    const report = extractReport(
      await db.exec(
        renderPsqlScript(rawSql, {
          focus_base_id: 'bseLegacy0000000001',
        })
      )
    );
    expect(report.schemaSignals.tableAvailability.computed_reliability_issue).toBe(false);
    expect(report.schemaSignals.tableAvailability.space_data_db_binding).toBe(false);
    expect(report.spaceDataDbSummary.available).toBe(false);
    expect(report.runHistorySummary.overall.totalTasks).toBe(1);
    expect(report.runHistorySummary.overall.waitGtThresholdCount).toBe(1);
    expect(report.focusTargets.focusBase.livePauseScopes.scopes).toHaveLength(1);
  });

  it('preserves UTC wall-clock semantics for Prisma timestamp(3) columns under non-UTC session TimeZone', async () => {
    const db = await createDb();
    const rawSql = readFileSync(DIAGNOSTIC_SQL_PATH, 'utf8');

    await db.exec(`
      SET TIME ZONE 'Asia/Shanghai';

      CREATE TABLE base (
        id text PRIMARY KEY,
        space_id text NOT NULL,
        deleted_time timestamp(3)
      );
      CREATE TABLE table_meta (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        db_table_name text NOT NULL,
        deleted_time timestamp(3)
      );
      CREATE TABLE field (
        id text PRIMARY KEY,
        table_id text NOT NULL,
        type text NOT NULL,
        db_field_type text NOT NULL,
        is_computed boolean,
        is_lookup boolean,
        deleted_time timestamp(3)
      );
      CREATE TABLE computed_update_outbox (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        status text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        max_attempts integer NOT NULL DEFAULT 8,
        next_run_at timestamp(3) NOT NULL,
        locked_at timestamp(3),
        last_error text,
        estimated_complexity integer NOT NULL DEFAULT 0,
        created_at timestamp(3) NOT NULL,
        updated_at timestamp(3) NOT NULL
      );
      CREATE TABLE computed_update_pause_scope (
        id text PRIMARY KEY,
        scope_type text NOT NULL,
        scope_id text NOT NULL,
        paused_at timestamp(3) NOT NULL,
        resume_at timestamp(3),
        reason text
      );
      CREATE TABLE computed_field_activity (
        field_id text PRIMARY KEY,
        table_id text NOT NULL,
        base_id text NOT NULL,
        status text NOT NULL,
        active_task_count integer NOT NULL DEFAULT 0,
        processing_task_count integer NOT NULL DEFAULT 0,
        queued_at timestamp(3),
        started_at timestamp(3),
        last_completed_at timestamp(3),
        last_duration_ms integer,
        updated_at timestamp(3) NOT NULL
      );
      CREATE TABLE computed_update_run_history (
        task_id text PRIMARY KEY,
        base_id text NOT NULL,
        seed_table_id text NOT NULL,
        change_type text NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        enqueued_at timestamp(3) NOT NULL,
        started_at timestamp(3),
        completed_at timestamp(3) NOT NULL,
        duration_ms integer NOT NULL DEFAULT 0
      );
      CREATE TABLE computed_table_activity (
        table_id text PRIMARY KEY,
        base_id text NOT NULL,
        status text NOT NULL,
        calculating_field_count integer NOT NULL DEFAULT 0,
        queued_field_count integer NOT NULL DEFAULT 0,
        updated_at timestamp(3) NOT NULL
      );
      CREATE TABLE computed_reliability_issue (
        id text PRIMARY KEY,
        base_id text NOT NULL,
        status text NOT NULL,
        failure_kind text NOT NULL,
        failure_phase text NOT NULL,
        error_code text NOT NULL,
        occurrences integer NOT NULL DEFAULT 1,
        last_seen_at timestamp(3) NOT NULL
      );

      INSERT INTO base (id, space_id) VALUES ('bseTzTest000000001', 'spcTzTest000000001');
      INSERT INTO table_meta (id, base_id, db_table_name)
      VALUES ('tblTzTest000000001', 'bseTzTest000000001', 'public.tbl_tz_test_0001');
      INSERT INTO field (id, table_id, type, db_field_type, is_computed, is_lookup)
      VALUES ('fldTzTest000000001', 'tblTzTest000000001', 'formula', 'DOUBLE PRECISION', true, false);
      INSERT INTO computed_update_outbox (
        id, base_id, seed_table_id, change_type, status, attempts,
        next_run_at, locked_at, created_at, updated_at
      ) VALUES
        (
          'cuo_proc_fresh', 'bseTzTest000000001', 'tblTzTest000000001', 'update', 'processing', 0,
          ((now() - interval '10 seconds') AT TIME ZONE 'UTC')::timestamp,
          ((now() - interval '10 seconds') AT TIME ZONE 'UTC')::timestamp,
          ((now() - interval '20 seconds') AT TIME ZONE 'UTC')::timestamp,
          (now() AT TIME ZONE 'UTC')::timestamp
        ),
        (
          'cuo_future', 'bseTzTest000000001', 'tblTzTest000000001', 'update', 'pending', 1,
          ((now() + interval '30 seconds') AT TIME ZONE 'UTC')::timestamp,
          NULL,
          ((now() - interval '5 seconds') AT TIME ZONE 'UTC')::timestamp,
          (now() AT TIME ZONE 'UTC')::timestamp
        );
      INSERT INTO computed_update_pause_scope (
        id, scope_type, scope_id, paused_at, resume_at, reason
      ) VALUES (
        'pause_active', 'base', 'bseTzTest000000001',
        ((now() - interval '1 minute') AT TIME ZONE 'UTC')::timestamp,
        ((now() + interval '10 minutes') AT TIME ZONE 'UTC')::timestamp,
        'active pause'
      );
      INSERT INTO computed_field_activity (
        field_id, table_id, base_id, status, active_task_count, processing_task_count,
        queued_at, updated_at
      ) VALUES (
        'fldTzTest000000001', 'tblTzTest000000001', 'bseTzTest000000001', 'queued', 1, 0,
        ((now() - interval '30 seconds') AT TIME ZONE 'UTC')::timestamp,
        (now() AT TIME ZONE 'UTC')::timestamp
      );
      INSERT INTO computed_update_run_history (
        task_id, base_id, seed_table_id, change_type, attempts,
        enqueued_at, started_at, completed_at, duration_ms
      ) VALUES (
        'hist_tz_1', 'bseTzTest000000001', 'tblTzTest000000001', 'update', 0,
        ((now() - interval '150 seconds') AT TIME ZONE 'UTC')::timestamp,
        ((now() - interval '60 seconds') AT TIME ZONE 'UTC')::timestamp,
        ((now() - interval '50 seconds') AT TIME ZONE 'UTC')::timestamp,
        10000
      );
      INSERT INTO computed_table_activity (
        table_id, base_id, status, calculating_field_count, queued_field_count, updated_at
      ) VALUES (
        'tblTzTest000000001', 'bseTzTest000000001', 'calculating', 0, 1,
        ((now() - interval '25 seconds') AT TIME ZONE 'UTC')::timestamp
      );
      INSERT INTO computed_reliability_issue (
        id, base_id, status, failure_kind, failure_phase, error_code, occurrences, last_seen_at
      ) VALUES
        (
          'rel_tz_older', 'bseTzTest000000001', 'open', 'timeout', 'compute', 'STATEMENT_TIMEOUT', 1,
          ((now() - interval '10 minutes') AT TIME ZONE 'UTC')::timestamp
        ),
        (
          'rel_tz_newer', 'bseTzTest000000001', 'open', 'timeout', 'compute', 'STATEMENT_TIMEOUT', 1,
          ((now() - interval '10 seconds') AT TIME ZONE 'UTC')::timestamp
        );
    `);

    const report = extractReport(
      await db.exec(
        renderPsqlScript(rawSql, {
          focus_base_id: 'bseTzTest000000001',
          focus_table_id: 'tblTzTest000000001',
        })
      )
    );
    const hasTzOffset = (value: string) => /(?:Z|[+-]\d{2}(?::\d{2})?)$/i.test(value);
    const baseActive = report.focusTargets.focusBase.liveFieldActivity.activeFields[0];
    const tableFieldActivity = report.focusTargets.focusTable.fields[0].activity;
    const tableActivityRow = report.focusTargets.focusTable.tableActivity.row;
    const relIssue = report.liveQueueSummary.reliabilityIssues.groupedCounts[0];

    expect(report.meta.dbTimezone).toBe('Asia/Shanghai');
    expect(report.schemaSignals.columnTypes.computed_field_activity.available).toBe(true);
    expect(report.schemaSignals.columnTypes.computed_table_activity.available).toBe(true);
    expect(report.liveQueueSummary.outbox.expiredLeaseCount).toBe(0);
    expect(report.liveQueueSummary.outbox.futureScheduledCount).toBe(1);
    expect(report.liveQueueSummary.outbox.statusCounts).toMatchObject([
      { status: 'pending', withErrorCount: 0 },
      { status: 'processing', withErrorCount: 0 },
    ]);
    expect(report.focusTargets.focusBase.liveOutbox.sampleTasks[0].hasError).toBe(false);
    expect(report.liveQueueSummary.pauseScopes.scopes[0].expired).toBe(false);
    expect(report.focusTargets.focusBase.livePauseScopes.scopes[0].expired).toBe(false);
    expect(report.liveQueueSummary.fieldActivity.staleActiveGt5mCount).toBe(0);
    expect(report.runHistorySummary.overall.totalTasks).toBe(1);
    expect(report.runHistorySummary.overall.waitGtThresholdCount).toBe(1);
    expect(report.focusTargets.focusBase.runHistoryBreakdown.overall.waitGtThresholdCount).toBe(1);
    for (const ts of [
      baseActive.queuedAt,
      baseActive.updatedAt,
      tableFieldActivity.queuedAt,
      tableFieldActivity.updatedAt,
      tableActivityRow.updated_at,
      relIssue.latestSeenAt,
    ]) {
      expect(typeof ts).toBe('string');
      expect(hasTzOffset(ts)).toBe(true);
      expect(Math.abs(Date.now() - Date.parse(ts))).toBeLessThan(180_000);
    }
  });
});
