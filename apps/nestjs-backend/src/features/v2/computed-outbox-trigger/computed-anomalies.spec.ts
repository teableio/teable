import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComputedAnomalyProbeRow } from '../../../global/computed-outbox-maintenance-query';
import type { IComputedOutboxMaintenanceTarget } from '../../../global/data-db-client-manager.service';
import { readComputedAnomalies, readComputedAnomalyMonitorPage } from './computed-anomalies';

const now = new Date('2026-12-10T00:00:00Z');
const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const primary: IComputedOutboxMaintenanceTarget = {
  storage: 'default',
  cacheKey: 'meta-fallback',
  isMetaFallback: true,
  url: 'primary',
};
const tenant: IComputedOutboxMaintenanceTarget = {
  storage: 'byodb',
  cacheKey: 'tenant',
  isMetaFallback: false,
  url: 'tenant',
  internalSchema: 'private',
};
const current: ComputedAnomalyProbeRow = {
  sourceKind: 'active',
  taskId: 'live',
  baseId: 'base',
  seedTableId: 'table',
  changeType: 'field-backfill',
  runId: 'run',
  status: 'processing',
  sourceChangedAt: ago(10),
  progressAt: ago(1),
  estimatedComplexity: 1,
  stageDepth: 75,
  completedSteps: 0,
  totalSteps: 1,
  affectedTableIds: ['table'],
  affectedFieldIds: ['field'],
  steps: [],
  statementTimeouts: 0,
  fullTable: false,
  durationMs: null,
};
const batch = (seconds: number, durationMs: number): ComputedAnomalyProbeRow => ({
  ...current,
  sourceKind: 'history',
  taskId: `batch-${seconds}`,
  status: 'succeeded',
  progressAt: ago(seconds),
  durationMs,
});
const scan = (...rows: ComputedAnomalyProbeRow[]) =>
  readComputedAnomalies({
    listComputedOutboxMaintenanceTargets: async () => [primary],
    getDataDatabaseForTablePreviewReadOnly: async () => primary,
    readComputedAnomalyProbe: async () => rows,
  });

describe('computed anomaly detection', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [119, undefined],
    [120, 'warning'],
    [299, 'warning'],
    [300, 'critical'],
  ] as const)(
    'uses the original change age at %i seconds even after requeue',
    async (seconds, severity) => {
      const { rows } = await scan({ ...current, status: 'pending', sourceChangedAt: ago(seconds) });
      if (!severity) expect(rows).toEqual([]);
      else
        expect(rows).toMatchObject([
          { severity, sourceLagSeconds: seconds, reasons: ['source_lag'] },
        ]);
    }
  );

  it('keeps the active run, rejects unrelated progress and compares only its committed samples', async () => {
    const { rows } = await scan(
      { ...current, progressAt: ago(370), sourceChangedAt: ago(6767), statementTimeouts: '2' },
      batch(345, 23000),
      batch(350, 24000),
      { ...batch(1, 62000), runId: 'other' }
    );
    expect(rows).toMatchObject([
      {
        taskId: 'live',
        runId: 'run',
        severity: 'critical',
        sourceLagSeconds: 6767,
        avgBatchMs: 23500,
        slowBatches: 3,
        timeouts: 2,
        reasons: ['source_lag', 'slow_batches', 'timeouts', 'stalled'],
        lastProgressAt: ago(345).toISOString(),
        completedStages: 75,
      },
    ]);
    expect(rows[0].totalSteps).toBeUndefined();
  });

  it('resets slow streak and stalls on effective progress, never alerts solely from old source times in history', async () => {
    const { rows } = await scan(
      { ...current, progressAt: ago(301) },
      batch(1, 15000),
      batch(2, 17000),
      batch(3, 19000),
      { ...batch(4, 21000), sourceChangedAt: ago(4050) }
    );
    expect(rows).toEqual([]);
  });

  it('distinguishes a single timeout from a repeated one across several steps of one task', async () => {
    const step = { tableId: 'table', fieldIds: ['field'] };
    const task = { ...current, statementTimeouts: 1, steps: [step, step] };
    expect((await scan(task)).rows).toEqual([]);
    expect((await scan(task, { ...task, taskId: 'second' })).rows).toEqual([]);
    expect((await scan({ ...task, statementTimeouts: 2 })).rows).toMatchObject([
      { taskCount: 1, timeouts: 2, reasons: ['timeouts'] },
    ]);
  });

  it('requires repeated or high-complexity full-table work and immediately surfaces dead letters', async () => {
    const full = { ...current, fullTable: true };
    expect((await scan(full, { ...batch(1, 100), estimatedComplexity: 200000 })).rows).toEqual([]);
    expect((await scan({ ...full, estimatedComplexity: 118123 })).rows).toMatchObject([
      { reasons: ['full_table'] },
    ]);
    expect(
      (
        await scan(
          full,
          { ...batch(1, 100), fullTable: true },
          { ...batch(2, 200), fullTable: true }
        )
      ).rows
    ).toEqual([]);
    expect(
      (
        await scan(
          full,
          { ...batch(1, 100), runId: 'a', fullTable: true },
          { ...batch(2, 200), runId: 'b', fullTable: true }
        )
      ).rows
    ).toMatchObject([{ reasons: ['full_table'] }]);
    expect((await scan({ ...current, sourceKind: 'dead', status: 'dead' })).rows).toMatchObject([
      { severity: 'critical', reasons: ['dead_letter'] },
    ]);
  });

  it('recognizes distinct full-table runs across active pages only within the same sweep', async () => {
    const full = { ...current, fullTable: true };
    const first = [
      { ...full, taskId: 'first', runId: 'a' },
      { ...full, taskId: 'second', runId: 'b' },
      ...Array.from({ length: 498 }, (_, i) => ({
        ...current,
        taskId: `other-${i}`,
        affectedFieldIds: ['other'],
      })),
    ];
    const last = { ...full, taskId: 'third', runId: 'c' };
    const probe = vi
      .fn()
      .mockResolvedValueOnce([...first, last])
      .mockResolvedValueOnce([last])
      .mockResolvedValueOnce([last]);
    const manager = {
      listComputedOutboxMaintenanceTargets: async () => [primary],
      getDataDatabaseForTablePreviewReadOnly: async () => primary,
      readComputedAnomalyProbe: probe,
    };
    const page = await readComputedAnomalyMonitorPage(manager);
    expect(page.rows).toEqual([]);
    const end = await readComputedAnomalyMonitorPage(manager, page.nextCursors);
    expect(end.rows).toMatchObject([
      { taskId: 'third', reasons: ['full_table'], severity: 'warning' },
    ]);
    expect((await readComputedAnomalyMonitorPage(manager, end.nextCursors)).rows).toEqual([]);
  });

  it('uses dead-letter evidence for links and baselines when a healthy continuation is active', async () => {
    const dead = {
      ...current,
      sourceKind: 'dead' as const,
      taskId: 'dead-task',
      runId: 'dead-run',
      status: 'dead',
      progressAt: ago(20),
      sourceChangedAt: ago(900),
      statementTimeouts: 2,
      stageDepth: 42,
    };
    const active = {
      ...current,
      taskId: 'fresh-task',
      runId: 'fresh-run',
      sourceChangedAt: ago(10),
      progressAt: ago(1),
      statementTimeouts: 0,
    };
    const { rows } = await scan(
      dead,
      active,
      { ...batch(5, 7000), runId: 'dead-run' },
      { ...batch(6, 9000), runId: 'dead-run' }
    );
    expect(rows).toMatchObject([
      {
        taskId: 'dead-task',
        runId: 'dead-run',
        status: 'dead',
        severity: 'critical',
        reasons: ['dead_letter', 'source_lag', 'timeouts'],
        avgBatchMs: 8000,
        completedStages: 42,
        lastProgressAt: ago(20).toISOString(),
      },
    ]);
  });

  it('links the active task that timed out instead of an unrelated older task', async () => {
    const { rows } = await scan(
      { ...current, taskId: 'old-task', runId: 'old-run', sourceChangedAt: ago(900) },
      {
        ...current,
        taskId: 'timeout-task',
        runId: 'timeout-run',
        sourceChangedAt: ago(10),
        statementTimeouts: 2,
      }
    );
    expect(rows).toMatchObject([{ taskId: 'timeout-task', runId: 'timeout-run' }]);
  });

  it('links the stalled run even if another run has an older source change', async () => {
    const { rows } = await scan(
      { ...current, sourceChangedAt: ago(200) },
      {
        ...current,
        taskId: 'stalled-task',
        runId: 'stalled-run',
        progressAt: ago(301),
      },
      batch(2, 8000),
      { ...batch(350, 20000), runId: 'stalled-run' }
    );
    expect(rows).toMatchObject([
      {
        taskId: 'stalled-task',
        runId: 'stalled-run',
        severity: 'critical',
        reasons: ['source_lag', 'stalled'],
        avgBatchMs: 20000,
        lastProgressAt: ago(301).toISOString(),
      },
    ]);
  });

  it('links the batch establishing a slow streak when the active task is healthy', async () => {
    const { rows } = await scan(
      current,
      { ...batch(2, 17000), runId: 'slow-run' },
      { ...batch(3, 18000), runId: 'slow-run' },
      { ...batch(4, 19000), runId: 'slow-run' }
    );
    expect(rows).toMatchObject([
      {
        taskId: 'batch-2',
        runId: 'slow-run',
        status: 'succeeded',
        severity: 'critical',
        reasons: ['slow_batches'],
        avgBatchMs: 18000,
        lastProgressAt: ago(2).toISOString(),
      },
    ]);
  });

  it('returns only the selected target and its own field pair from a cross-table plan', async () => {
    const probe = vi.fn().mockResolvedValue([
      {
        ...current,
        statementTimeouts: 2,
        steps: [
          { tableId: 'other', fieldIds: ['wrong'] },
          { tableId: 'table', fieldIds: ['right'] },
        ],
      },
    ]);
    const manager = {
      listComputedOutboxMaintenanceTargets: async () => [primary, tenant],
      getDataDatabaseForTablePreviewReadOnly: async () => tenant,
      readComputedAnomalyProbe: probe,
    };
    expect((await readComputedAnomalies(manager, { tableId: 'table' })).rows).toMatchObject([
      { tableId: 'table', fieldId: 'right' },
    ]);
    expect(probe).toHaveBeenCalledExactlyOnceWith(tenant, 'table', 500);
    const changed = {
      ...manager,
      getDataDatabaseForTablePreviewReadOnly: async () => ({ ...tenant, internalSchema: 'other' }),
    };
    expect(await readComputedAnomalies(changed, { tableId: 'table' })).toMatchObject({
      unavailable: true,
      rows: [],
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('preserves visible results through a tenant outage and distinguishes per-source truncation', async () => {
    const history = Array.from({ length: 499 }, (_, i) => batch(i, 500));
    const task = { ...current, statementTimeouts: 2 };
    expect((await scan(...history, task)).truncated).toBe(false);
    expect((await scan(...history, batch(500, 500), task)).truncated).toBe(true);
    const result = await readComputedAnomalies({
      listComputedOutboxMaintenanceTargets: async () => [primary, tenant],
      getDataDatabaseForTablePreviewReadOnly: async () => null,
      readComputedAnomalyProbe: async (target) => {
        if (target === tenant) throw new Error('offline');
        return [task];
      },
    });
    expect(result).toMatchObject({
      unavailable: true,
      rows: [{ taskId: 'live' }],
    });
  });

  it('retains same-run continuation B via old link list(tableId, A) under 500 dead letters and excludes unrelated runs', async () => {
    const dead = Array.from({ length: 500 }, (_, i) => ({
      ...current,
      sourceKind: 'dead' as const,
      status: 'dead',
      taskId: `dead-${i}`,
      runId: `dead-run-${i}`,
      affectedFieldIds: [`other-${i}`],
      sourceChangedAt: ago(3600),
      progressAt: ago(600),
    }));
    const continuation = {
      ...current,
      taskId: 'B',
      runId: 'runA',
      sourceChangedAt: ago(301),
      affectedFieldIds: ['fldTarget'],
    };
    const unrelated = {
      ...current,
      taskId: 'C',
      runId: 'runOther',
      sourceChangedAt: ago(400),
      affectedFieldIds: ['fldTarget'],
    };
    const completedA = {
      ...batch(600, 22000),
      taskId: 'A',
      runId: 'runA',
      affectedFieldIds: ['fldTarget'],
    };
    const manager = {
      listComputedOutboxMaintenanceTargets: async () => [primary],
      getDataDatabaseForTablePreviewReadOnly: async () => primary,
      readComputedAnomalyProbe: async () => [...dead, unrelated, continuation, completedA],
    };
    const detail = await readComputedAnomalies(manager, {
      tableId: 'table',
      taskId: 'A',
    });
    expect(detail.rows).toHaveLength(500);
    expect(detail.rows[0]).toMatchObject({
      taskId: 'B',
      runId: 'runA',
      avgBatchMs: 22000,
    });

    const targeted = await readComputedAnomalies(manager, {
      tableId: 'table',
      fieldId: 'fldTarget',
      taskId: 'A',
    });
    expect(targeted.rows).toHaveLength(1);
    expect(targeted.rows[0]).toMatchObject({ taskId: 'B', runId: 'runA' });

    const tableScoped = await readComputedAnomalies(
      {
        ...manager,
        readComputedAnomalyProbe: async () => [
          ...dead,
          { ...continuation, affectedFieldIds: null, focusFields: [null] },
        ],
      },
      { tableId: 'table', taskId: 'A' }
    );
    expect(tableScoped.rows[0]).toMatchObject({
      taskId: 'B',
      fieldId: undefined,
    });

    const largeCompletedA = {
      ...batch(60, 22000),
      taskId: 'largeA',
      runId: 'runLarge',
      fullTable: true,
      estimatedComplexity: 60_000,
      affectedFieldIds: ['fldTarget'],
    };
    const largeActiveB = {
      ...current,
      taskId: 'largeB',
      runId: 'runLarge',
      fullTable: true,
      estimatedComplexity: 60_000,
      sourceChangedAt: ago(301),
      affectedFieldIds: ['fldTarget'],
    };
    const largeRotated = await readComputedAnomalies(
      {
        ...manager,
        readComputedAnomalyProbe: async () => [largeActiveB, largeCompletedA],
      },
      { tableId: 'table', taskId: 'largeA' }
    );
    expect(largeRotated.rows).toHaveLength(1);
    expect(largeRotated.rows[0]).toMatchObject({
      taskId: 'largeB',
      runId: 'runLarge',
    });
  });

  it('preserves cross-run full-table evidence when focusing a specific task across 3 or 4 runs', async () => {
    const full = {
      ...current,
      fullTable: true,
      sourceChangedAt: ago(10),
      estimatedComplexity: 20000,
    };
    const h1 = {
      ...batch(30, 4000),
      taskId: 'h1',
      runId: 'run1',
      fullTable: true,
      estimatedComplexity: 20000,
    };
    const h2 = {
      ...batch(20, 7000),
      taskId: 'h2',
      runId: 'run2',
      fullTable: true,
      estimatedComplexity: 20000,
    };
    const q3 = { ...full, taskId: 'q3', runId: 'run3', status: 'pending' };
    const manager = {
      listComputedOutboxMaintenanceTargets: async () => [primary],
      getDataDatabaseForTablePreviewReadOnly: async () => primary,
      readComputedAnomalyProbe: async () => [q3, h2, h1],
    };
    const listed = await readComputedAnomalies(manager, { tableId: 'table' });
    const shown = listed.rows[0];
    expect(shown).toMatchObject({ reasons: ['full_table'] });
    const analyzed = await readComputedAnomalies(manager, {
      tableId: 'table',
      fieldId: 'field',
      taskId: shown.taskId,
    });
    expect(analyzed.rows).toMatchObject([
      {
        taskId: shown.taskId,
        runId: shown.runId,
        reasons: ['full_table'],
        avgBatchMs: shown.avgBatchMs,
      },
    ]);

    // With 3 prior runs plus a 4th full-table run, fullTableEvidence must still match (>= 3).
    const q4 = { ...full, taskId: 'q4', runId: 'run4', status: 'pending' };
    const fourRuns = await readComputedAnomalies(
      {
        ...manager,
        readComputedAnomalyProbe: async () => [
          q4,
          q3,
          h2,
          h1,
          {
            ...current,
            taskId: 'healthy',
            runId: 'run5',
            fullTable: false,
            sourceChangedAt: ago(5),
          },
        ],
      },
      { tableId: 'table', fieldId: 'field', taskId: 'q4' }
    );
    expect(fourRuns.rows).toMatchObject([{ taskId: 'q4', runId: 'run4', reasons: ['full_table'] }]);
    const healthy = await readComputedAnomalies(
      {
        ...manager,
        readComputedAnomalyProbe: async () => [
          q4,
          q3,
          h2,
          h1,
          {
            ...current,
            taskId: 'healthy',
            runId: 'run5',
            fullTable: false,
            sourceChangedAt: ago(5),
          },
        ],
      },
      { tableId: 'table', fieldId: 'field', taskId: 'healthy' }
    );
    expect(healthy.rows).toEqual([]);
  });

  it('filters unrelated fields and changeTypes without marking a scoped read as truncated', async () => {
    const others = Array.from({ length: 500 }, (_, i) => ({
      ...batch(i + 1, 100),
      taskId: `other-${i}`,
      affectedFieldIds: ['otherField'],
    }));
    const wrongChangeType = Array.from({ length: 500 }, (_, i) => ({
      ...batch(i + 1, 100),
      taskId: `upd-${i}`,
      changeType: 'update',
    }));
    const manager = {
      listComputedOutboxMaintenanceTargets: async () => [primary],
      getDataDatabaseForTablePreviewReadOnly: async () => primary,
      readComputedAnomalyProbe: async () => [...others, ...wrongChangeType, batch(2, 100)],
    };
    const scoped = await readComputedAnomalies(manager, {
      tableId: 'table',
      fieldId: 'field',
      changeType: 'field-backfill',
    });
    expect(scoped).toMatchObject({
      rows: [],
      truncated: false,
      unavailable: false,
    });
  });

  it('retains the monitor lookahead cursor when a raw page includes rows without valid scopes', async () => {
    const pageRows = [
      ...Array.from({ length: 499 }, (_, i) => ({
        ...current,
        taskId: `active-${i}`,
        affectedFieldIds: [`fld-${i}`],
      })),
      { ...current, taskId: 'empty-scope-500', steps: [{}] },
      { ...current, taskId: 'lookahead-501', affectedFieldIds: ['fld-501'] },
    ];
    const page = await readComputedAnomalyMonitorPage({
      listComputedOutboxMaintenanceTargets: async () => [primary],
      getDataDatabaseForTablePreviewReadOnly: async () => primary,
      readComputedAnomalyProbe: async () => pageRows,
    });
    expect(page.truncated).toBe(true);
    expect(
      page.nextCursors.get(JSON.stringify([primary.cacheKey, primary.internalSchema]))
    ).toMatchObject({
      active: 'empty-scope-500',
    });
  });
});
