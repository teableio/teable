import { domainError, v2CoreTokens, type IExecutionContext } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { AnalyzeAndRecommendTableQueryCommand } from './application';
import { TableQueryDecisionPolicy } from './decisionPolicy';
import { TableQueryObservationWindow, TableQueryRemediationTask, TableQueryShape } from './domain';
import {
  reclaimDropTaskId,
  runReclaimSweepOnce,
  runSearchAccessPathRecommendSweepOnce,
  startTableQueryOpsTaskWorkerIfEnabled,
  startTableQueryOpsAnalyzerIfEnabled,
  startTableQueryOpsManualSearchTaskWorker,
  TableQueryOpsExecutionUnavailableError,
} from './runners';
import { v2TableOpsTokens } from './tokens';

const NOW = new Date('2026-08-21T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

describe('runReclaimSweepOnce', () => {
  const reclaimWorker = {
    enabled: true,
    allowAutomaticReclaim: true,
    allowedKinds: ['drop_search_access_path'],
  };

  it.each([
    { ...reclaimWorker, enabled: false },
    { ...reclaimWorker, allowAutomaticReclaim: false },
    { ...reclaimWorker, allowAutomaticReclaim: undefined },
    { ...reclaimWorker, scope: 'manual_search' },
    { ...reclaimWorker, allowedKinds: ['rebuild_search_access_path'] },
  ])('does not sample or disable any access path without a reclaim grant (%j)', async (config) => {
    const listCandidates = vi.fn().mockResolvedValue(ok([]));
    const values = new Map<symbol, unknown>([
      [v2TableOpsTokens.taskWorkerConfig, config],
      [v2TableOpsTokens.searchAccessPathReclaimSource, { listCandidates }],
      [v2TableOpsTokens.decisionPolicy, new TableQueryDecisionPolicy()],
    ]);
    const container = {
      isRegistered: (token: symbol) => values.has(token),
      resolve: (token: symbol) => values.get(token),
    } as DependencyContainer;
    await runReclaimSweepOnce(
      container,
      {} as IExecutionContext,
      { now: () => NOW },
      undefined,
      'worker'
    );
    expect(listCandidates).not.toHaveBeenCalled();
  });

  it('uses one task id per grace epoch', () => {
    const firstEpoch = new Date('2026-08-20T00:00:00.000Z');
    const secondEpoch = new Date('2026-09-20T00:00:00.000Z');

    expect(reclaimDropTaskId('tblReclaim', 'search:all', firstEpoch)).toBe(
      reclaimDropTaskId('tblReclaim', 'search:all', firstEpoch)
    );
    expect(reclaimDropTaskId('tblReclaim', 'search:all', firstEpoch)).not.toBe(
      reclaimDropTaskId('tblReclaim', 'search:all', secondEpoch)
    );
  });

  it('disables an eligible access path for the grace period without queuing a drop', async () => {
    const beginGrace = vi.fn().mockResolvedValue(ok(true));
    const taskSave = vi.fn();
    const source = {
      listCandidates: vi.fn().mockResolvedValue(
        ok([
          {
            phase: 'active',
            tableId: 'tblReclaim',
            baseId: 'bseReclaim',
            scopeKey: 'search:all',
            configVersion: '11',
            accessPathReadyAt: new Date(NOW.getTime() - 60 * DAY_MS),
            lastSearchActivityAt: new Date(NOW.getTime() - 45 * DAY_MS),
            indexScanDelta: 0,
          },
        ])
      ),
      beginGrace,
      claimDueDrop: vi.fn(),
      releaseDueDrop: vi.fn(),
    };
    const decisionLogRepository = {
      findRecentByScope: vi.fn().mockResolvedValue(ok([])),
      save: vi.fn(async (_context, entry) => ok(entry)),
    };
    const values = new Map<symbol, unknown>([
      [v2TableOpsTokens.taskWorkerConfig, reclaimWorker],
      [v2TableOpsTokens.searchAccessPathReclaimSource, source],
      [v2TableOpsTokens.decisionPolicy, new TableQueryDecisionPolicy()],
      [v2TableOpsTokens.decisionLogRepository, decisionLogRepository],
      [v2TableOpsTokens.taskRepository, { saveIfAbsent: taskSave }],
    ]);
    const container = {
      isRegistered: (token: symbol) => values.has(token),
      resolve: (token: symbol) => values.get(token),
    } as DependencyContainer;

    await runReclaimSweepOnce(
      container,
      {} as IExecutionContext,
      { now: () => NOW },
      undefined,
      'worker-1'
    );

    expect(beginGrace).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tableId: 'tblReclaim',
        scopeKey: 'search:all',
        expectedVersion: '11',
        dropAfter: new Date(NOW.getTime() + 7 * DAY_MS),
      })
    );
    expect(taskSave).not.toHaveBeenCalled();
    expect(decisionLogRepository.save.mock.calls[0][1].snapshot().outcome).toBe('executed');
  });

  it('queues a physical drop only after a due grace row is claimed', async () => {
    const claimDueDrop = vi.fn().mockResolvedValue(ok(true));
    const taskSave = vi.fn().mockResolvedValue(ok(true));
    const source = {
      listCandidates: vi.fn().mockResolvedValue(
        ok([
          {
            phase: 'drop_due',
            tableId: 'tblReclaim',
            baseId: 'bseReclaim',
            scopeKey: 'search:all',
            configVersion: '12',
            accessPathReadyAt: new Date(NOW.getTime() - 67 * DAY_MS),
            dropAfter: new Date(NOW.getTime() - DAY_MS),
          },
        ])
      ),
      beginGrace: vi.fn(),
      claimDueDrop,
      releaseDueDrop: vi.fn(),
    };
    const values = new Map<symbol, unknown>([
      [v2TableOpsTokens.taskWorkerConfig, reclaimWorker],
      [v2TableOpsTokens.searchAccessPathReclaimSource, source],
      [v2TableOpsTokens.decisionPolicy, new TableQueryDecisionPolicy()],
      [
        v2TableOpsTokens.decisionLogRepository,
        { findRecentByScope: vi.fn().mockResolvedValue(ok([])), save: vi.fn() },
      ],
      [v2TableOpsTokens.taskRepository, { saveIfAbsent: taskSave }],
    ]);
    const container = {
      isRegistered: (token: symbol) => values.has(token),
      resolve: (token: symbol) => values.get(token),
    } as DependencyContainer;

    await runReclaimSweepOnce(
      container,
      {} as IExecutionContext,
      { now: () => NOW },
      undefined,
      'worker-1'
    );

    expect(claimDueDrop).toHaveBeenCalledOnce();
    expect(taskSave).toHaveBeenCalledOnce();
    expect(taskSave.mock.calls[0][1].snapshot()).toMatchObject({
      id: reclaimDropTaskId('tblReclaim', 'search:all', new Date(NOW.getTime() - DAY_MS)),
      kind: 'drop_search_access_path',
      payload: { trigger: 'reclaim', scopeKey: 'search:all' },
    });
  });
});

describe('runSearchAccessPathRecommendSweepOnce', () => {
  const wideHeat = {
    baseId: 'bse-1',
    tableId: 'tbl-wide',
    requestCount: 20,
    slowCount: 8,
    timeoutCount: 1,
    dbErrorCount: 0,
    totalDurationMs: 80_000,
    maxDurationMs: 18_000,
    windowStart: NOW,
    windowSizeSeconds: 300,
    fieldCount: 40,
    allFields: true,
  };

  it('analyzes wide all-field search heat', async () => {
    const findSearchHeatByTable = vi.fn().mockResolvedValue(ok([wideHeat]));
    const execute = vi.fn().mockResolvedValue(ok({}));
    const container = {
      isRegistered: (token: symbol) => token === v2TableOpsTokens.observationReader,
      resolve: (token: symbol) => {
        if (token === v2TableOpsTokens.observationReader) {
          return { findSearchHeatByTable };
        }
        if (token === v2TableOpsTokens.clock) {
          return { now: () => NOW };
        }
        if (token === v2CoreTokens.commandBus) {
          return { execute };
        }
        throw new Error(`unexpected token ${String(token)}`);
      },
    } as DependencyContainer;

    await runSearchAccessPathRecommendSweepOnce(container, {} as IExecutionContext);

    expect(findSearchHeatByTable).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ wideSearchFields: 30, minSlowCount: 5, limit: 10 })
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]?.observation.tableId()).toBe('tbl-wide');
    expect(execute.mock.calls[0]?.[1]?.observation.snapshot().windowSizeSeconds).toBe(86_400);
    expect(execute.mock.calls[0]?.[1]?.observation.snapshot().windowStart).toEqual(
      new Date(NOW.getTime() - 24 * 60 * 60 * 1000)
    );
  });

  it('skips the sweep when another worker holds the recommend lease', async () => {
    const findSearchHeatByTable = vi.fn();
    const acquire = vi.fn().mockResolvedValue(ok(false));
    const container = {
      isRegistered: (token: symbol) =>
        token === v2TableOpsTokens.observationReader || token === v2TableOpsTokens.leaseRepository,
      resolve: (token: symbol) => {
        if (token === v2TableOpsTokens.observationReader) {
          return { findSearchHeatByTable };
        }
        if (token === v2TableOpsTokens.clock) {
          return { now: () => NOW };
        }
        if (token === v2TableOpsTokens.leaseRepository) {
          return { acquire };
        }
        throw new Error(`unexpected token ${String(token)}`);
      },
    } as DependencyContainer;

    await runSearchAccessPathRecommendSweepOnce(container, {} as IExecutionContext);

    expect(acquire).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        leaseKey: 'table-query-ops-search-access-path-recommend-sweep',
        ttlMs: 60 * 60 * 1000,
      })
    );
    expect(findSearchHeatByTable).not.toHaveBeenCalled();
  });
});

describe('table-scoped task routing', () => {
  it('persists a failed task when its target database cannot be resolved', async () => {
    const queued = TableQueryRemediationTask.createQueued({
      tableId: 'tblRoutingTarget',
      baseId: 'bseRoutingTarget',
      kind: 'create_search_access_path',
      payload: {},
      now: NOW,
    })._unsafeUnwrap();
    let stored = queued;
    const claimNextAccepted = vi.fn().mockResolvedValue(ok(queued));
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.taskWorkerConfig,
        {
          enabled: true,
          intervalMs: 60_000,
          workerId: 'routing-test',
          allowManualIndexExecution: true,
        },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [
        v2TableOpsTokens.taskRepository,
        {
          claimNextAccepted,
          save: async (_context: IExecutionContext, task: TableQueryRemediationTask) => {
            stored = task;
            return ok(undefined);
          },
        },
      ],
    ]);
    const container = {
      isRegistered: () => false,
      resolve: (token: symbol) => values.get(token),
    } as unknown as DependencyContainer;
    const handle = startTableQueryOpsTaskWorkerIfEnabled(
      container,
      {} as IExecutionContext,
      async () => {
        throw new Error('Target database is unavailable');
      }
    );
    try {
      await vi.waitFor(() =>
        expect(stored.snapshot()).toMatchObject({
          status: 'failed',
          attempts: 1,
          lastError: expect.stringContaining('Target database is unavailable'),
        })
      );
      expect(claimNextAccepted).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ scope: 'all', workerId: 'routing-test' })
      );
    } finally {
      handle?.stop();
    }
  });

  it('keeps typed route outages bounded for manual search tasks', async () => {
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblManualRouting',
      baseId: 'bseManualRouting',
      kind: 'rebuild_search_access_path',
      payload: { trigger: 'admin_search_access_path', executionMode: 'manual' },
      now: NOW,
    })._unsafeUnwrap();
    const save = vi.fn(async (_context: IExecutionContext, saved: TableQueryRemediationTask) =>
      ok(saved)
    );
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.taskWorkerConfig,
        {
          enabled: true,
          intervalMs: 60_000,
          workerId: 'manual-routing',
          scope: 'manual_search',
          allowManualIndexExecution: true,
        },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2TableOpsTokens.taskRepository, { claimNextAccepted: async () => ok(task), save }],
    ]);
    const container = {
      isRegistered: () => false,
      resolve: (token: symbol) => values.get(token),
    } as unknown as DependencyContainer;
    const handle = startTableQueryOpsTaskWorkerIfEnabled(
      container,
      {} as IExecutionContext,
      async () => {
        throw new TableQueryOpsExecutionUnavailableError(new Error('Connection refused'));
      }
    );
    try {
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save.mock.calls[0][1].snapshot()).toMatchObject({ status: 'failed', attempts: 1 });
    } finally {
      handle?.stop();
    }
  });

  it.each(['running', 'deferred'] as const)(
    'reports a failed %s save during route outage deferral',
    async (failedSave) => {
      const task = TableQueryRemediationTask.createQueued({
        tableId: 'tblFailedRouteSave',
        baseId: 'bseFailedRouteSave',
        kind: 'rebuild_search_access_path',
        payload: { trigger: 'schema_change' },
        now: NOW,
      })._unsafeUnwrap();
      const failure = domainError.conflict({ message: 'Task reservation no longer owned' });
      const save = vi.fn(async (_context: IExecutionContext, saved: TableQueryRemediationTask) =>
        (saved.snapshot().status === 'running') === (failedSave === 'running')
          ? err(failure)
          : ok(saved)
      );
      const warn = vi.fn();
      const values = new Map<symbol, unknown>([
        [
          v2TableOpsTokens.taskWorkerConfig,
          {
            enabled: true,
            intervalMs: 60_000,
            workerId: 'failed-route-save',
            scope: 'search_maintenance',
            allowManualIndexExecution: false,
          },
        ],
        [v2TableOpsTokens.clock, { now: () => NOW }],
        [v2CoreTokens.logger, { warn }],
        [v2TableOpsTokens.taskRepository, { claimNextAccepted: async () => ok(task), save }],
      ]);
      const container = {
        isRegistered: (token: symbol) => token === v2CoreTokens.logger,
        resolve: (token: symbol) => values.get(token),
      } as unknown as DependencyContainer;
      const handle = startTableQueryOpsTaskWorkerIfEnabled(
        container,
        {} as IExecutionContext,
        async () => {
          throw new TableQueryOpsExecutionUnavailableError(new Error('Connection refused'));
        }
      );
      try {
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledWith(
            'Table query ops task worker failed to persist routed task',
            { taskId: task.snapshot().id, error: failure.message }
          )
        );
        expect(save).toHaveBeenCalledTimes(failedSave === 'running' ? 1 : 2);
      } finally {
        handle?.stop();
      }
    }
  );

  it('runs authorized reclaim without starting workload analysis from the worker', async () => {
    const listCandidates = vi.fn().mockResolvedValue(ok([]));
    const findSearchHeatByTable = vi.fn().mockResolvedValue(ok([]));
    const claimNextAccepted = vi.fn().mockResolvedValue(ok(undefined));
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.taskWorkerConfig,
        {
          enabled: true,
          workerId: 'reclaim-worker',
          intervalMs: 60_000,
          allowManualIndexExecution: false,
          allowPolicyIndexExecution: false,
          allowAutomaticReclaim: true,
          allowedKinds: ['drop_search_access_path'],
        },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2TableOpsTokens.decisionPolicy, new TableQueryDecisionPolicy()],
      [v2TableOpsTokens.decisionLogRepository, {}],
      [v2TableOpsTokens.observationReader, { findSearchHeatByTable }],
      [v2TableOpsTokens.searchAccessPathReclaimSource, { listCandidates }],
      [v2TableOpsTokens.taskRepository, { claimNextAccepted }],
    ]);
    const container = {
      isRegistered: (token: symbol) => values.has(token),
      resolve: (token: symbol) => values.get(token),
    } as DependencyContainer;
    const handle = startTableQueryOpsTaskWorkerIfEnabled(container, {} as IExecutionContext);
    try {
      await vi.waitFor(() => expect(claimNextAccepted).toHaveBeenCalledOnce());
      expect(listCandidates).toHaveBeenCalledOnce();
      expect(findSearchHeatByTable).not.toHaveBeenCalled();
    } finally {
      handle?.stop();
    }
  });

  it('claims the configured search maintenance scope without reading observations', async () => {
    const claimNextAccepted = vi.fn().mockResolvedValue(ok(null));
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.taskWorkerConfig,
        {
          enabled: true,
          intervalMs: 60_000,
          workerId: 'maintenance-test',
          allowManualIndexExecution: false,
          allowPolicyIndexExecution: false,
          allowedKinds: [
            'create_search_access_path',
            'rebuild_search_access_path',
            'drop_search_access_path',
          ],
          scope: 'search_maintenance',
        },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2TableOpsTokens.taskRepository, { claimNextAccepted }],
    ]);
    const resolved: symbol[] = [];
    const container = {
      isRegistered: () => false,
      resolve: (token: symbol) => {
        resolved.push(token);
        if (!values.has(token)) throw new Error(`Unexpected token: ${String(token)}`);
        return values.get(token);
      },
    } as unknown as DependencyContainer;
    const handle = startTableQueryOpsTaskWorkerIfEnabled(container, {} as IExecutionContext);
    try {
      await vi.waitFor(() =>
        expect(claimNextAccepted).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ scope: 'search_maintenance', workerId: 'maintenance-test' })
        )
      );
      expect(resolved).not.toContain(v2TableOpsTokens.observationReader);
    } finally {
      handle?.stop();
    }
  });
});

describe('startTableQueryOpsManualSearchTaskWorker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const createManualRunnerContainer = (
    claimNextAccepted: Mock,
    scope?: 'search_maintenance',
    allowManualIndexExecution = true,
    maintenance?: {
      enabled: boolean;
      allowAutomaticRepair: boolean;
      allowAutomaticReclaim: boolean;
      allowedKinds: string[];
    }
  ) => {
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.taskWorkerConfig,
        {
          enabled: false,
          intervalMs: 60_000,
          workerId: 'task-worker',
          allowManualIndexExecution,
          allowPolicyIndexExecution: false,
          allowedKinds: ['manual_investigation', 'create_filter_index'],
          scope,
          ...maintenance,
        },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2TableOpsTokens.taskRepository, { claimNextAccepted }],
    ]);
    const resolve = vi.fn((token: symbol) => {
      if (!values.has(token)) throw new Error(`Unexpected token: ${String(token)}`);
      return values.get(token);
    });
    return {
      container: { isRegistered: () => false, resolve } as unknown as DependencyContainer,
      resolve,
    };
  };

  it.each(['search_maintenance', 'manual_disabled'] as const)(
    'keeps computed indexes out of %s deployments',
    async (mode) => {
      vi.useFakeTimers();
      const claim = vi.fn().mockResolvedValue(ok(null));
      const { container } = createManualRunnerContainer(
        claim,
        mode === 'search_maintenance' ? mode : undefined,
        mode !== 'manual_disabled'
      );
      const handle = startTableQueryOpsManualSearchTaskWorker(container, {} as IExecutionContext);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(claim.mock.calls[0][1].allowedKinds).not.toContain('create_filter_index');
      } finally {
        handle.stop();
      }
    }
  );

  it.each([
    [true, true, false, ['rebuild_search_vector']],
    [true, false, true, ['drop_search_access_path']],
    [true, false, false, []],
    [false, true, true, []],
  ] as const)(
    'separates deployment recovery from manual claims (enabled=%s repair=%s reclaim=%s)',
    async (enabled, allowAutomaticRepair, allowAutomaticReclaim, expected) => {
      vi.useFakeTimers();
      const claim = vi.fn().mockResolvedValue(ok(null));
      const { container } = createManualRunnerContainer(claim, undefined, true, {
        enabled,
        allowAutomaticRepair,
        allowAutomaticReclaim,
        allowedKinds: ['create_filter_index', 'rebuild_search_vector', 'drop_search_access_path'],
      });
      const handle = startTableQueryOpsManualSearchTaskWorker(container, {} as IExecutionContext);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(claim.mock.calls[0][1]).toMatchObject({
          scope: 'manual_search',
          allowAutomaticRepair: false,
          allowAutomaticReclaim: false,
          recoverableMaintenanceKinds: expected,
        });
      } finally {
        handle.stop();
      }
    }
  );

  it('claims manual admin jobs immediately even when the general worker is disabled', async () => {
    vi.useFakeTimers();
    const claimNextAccepted = vi.fn().mockResolvedValue(ok(null));
    const { container, resolve } = createManualRunnerContainer(claimNextAccepted);
    const context = {} as IExecutionContext;
    const handle = startTableQueryOpsManualSearchTaskWorker(container, context);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(claimNextAccepted).toHaveBeenCalledExactlyOnceWith(context, {
        scope: 'manual_search',
        workerId: 'task-worker:manual-search',
        now: NOW,
        allowManualIndexExecution: true,
        allowPolicyIndexExecution: false,
        allowAutomaticRepair: false,
        allowAutomaticReclaim: false,
        recoverableMaintenanceKinds: [],
        allowedKinds: [
          'create_search_access_path',
          'rebuild_search_access_path',
          'drop_search_access_path',
          'create_filter_index',
        ],
      });
      expect(resolve).not.toHaveBeenCalledWith(v2TableOpsTokens.observationReader);
      expect(resolve).not.toHaveBeenCalledWith(v2TableOpsTokens.searchAccessPathReclaimSource);
    } finally {
      handle.stop();
    }
  });

  it('routes a recovered queued job to its table container and context', async () => {
    vi.useFakeTimers();
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblManualTarget',
      baseId: 'bseManualTarget',
      kind: 'rebuild_search_access_path',
      payload: { trigger: 'admin_search_access_path', executionMode: 'manual' },
      now: NOW,
    })._unsafeUnwrap();
    const claimNextAccepted = vi.fn().mockResolvedValue(ok(task));
    const { container } = createManualRunnerContainer(claimNextAccepted);
    const targetContext = {} as IExecutionContext;
    const execute = vi.fn().mockResolvedValue(ok(undefined));
    const targetContainer = {
      resolve: vi.fn(() => ({ execute })),
    } as unknown as DependencyContainer;
    const resolveExecution = vi.fn().mockResolvedValue({
      container: targetContainer,
      context: targetContext,
    });
    const handle = startTableQueryOpsManualSearchTaskWorker(
      container,
      {} as IExecutionContext,
      resolveExecution
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(resolveExecution).toHaveBeenCalledExactlyOnceWith('tblManualTarget');
      expect(targetContainer.resolve).toHaveBeenCalledWith(v2CoreTokens.commandBus);
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        targetContext,
        expect.objectContaining({
          taskId: task.snapshot().id,
          allowManualIndexExecution: true,
          workerId: 'task-worker:manual-search',
        })
      );
    } finally {
      handle.stop();
    }
  });

  it('polls within one second without overlapping claims and stops when disposed', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const claimNextAccepted = vi.fn(async () => {
      await gate.promise;
      return ok(null);
    });
    const { container } = createManualRunnerContainer(claimNextAccepted);
    const handle = startTableQueryOpsManualSearchTaskWorker(container, {} as IExecutionContext);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claimNextAccepted).toHaveBeenCalledTimes(1);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(claimNextAccepted).toHaveBeenCalledTimes(2);
      handle.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claimNextAccepted).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      handle.stop();
    }
  });
});

describe('startTableQueryOpsAnalyzerIfEnabled', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rechecks the managed shape on later ticks without combining windows for acceptance', async () => {
    vi.useFakeTimers();
    const observation = (offset: number, requestCount = 4, published = false) =>
      TableQueryObservationWindow.create({
        baseId: 'bseTest',
        tableId: 'tblTest',
        windowStart: new Date(NOW.getTime() - offset),
        windowSizeSeconds: 300,
        shape: TableQueryShape.create({
          queryKind: 'filter',
          executionShape: { durationMs: 20, timedOut: false },
          publishedQuery: published ? { queryId: 'qlb0123456789abcdef', revision: 1 } : undefined,
        })._unsafeUnwrap(),
        requestCount,
        slowCount: 0,
        timeoutCount: offset === 300_000 ? 1 : 0,
        dbErrorCount: 0,
        totalDurationMs: requestCount * 20,
        maxDurationMs: 20,
      })._unsafeUnwrap();
    const timedOut = observation(300_000);
    const windows = [observation(0, 200, true), timedOut, observation(0), observation(600_000)];
    const execute = vi.fn().mockResolvedValue(ok({}));
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.analyzerConfig,
        { enabled: true, intervalMs: 60_000, lookbackMs: 900_000, batchSize: 4, workerId: 'one' },
      ],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2TableOpsTokens.observationReader, { findRecent: async () => ok(windows) }],
      [v2CoreTokens.commandBus, { execute }],
    ]);
    const container = {
      isRegistered: () => false,
      resolve: (token: symbol) => values.get(token),
    } as unknown as DependencyContainer;
    const handle = startTableQueryOpsAnalyzerIfEnabled(container, {} as IExecutionContext);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0][1].observation).toBe(timedOut);

      const hot = observation(0, 10);
      windows[2] = hot;
      await vi.advanceTimersByTimeAsync(60_000);
      const analyzed = execute.mock.calls.map(([, command]) => {
        expect(command).toBeInstanceOf(AnalyzeAndRecommendTableQueryCommand);
        return command.observation;
      });
      expect(analyzed).toEqual([timedOut, timedOut, hot]);
    } finally {
      handle?.stop();
    }
  });

  it('does not overlap analyzer ticks while a run is in flight', async () => {
    vi.useFakeTimers();
    const findRecentGate = Promise.withResolvers<unknown>();
    const findRecent = vi.fn(() => findRecentGate.promise);
    const values = new Map<symbol, unknown>([
      [
        v2TableOpsTokens.analyzerConfig,
        {
          enabled: true,
          intervalMs: 60_000,
          lookbackMs: 15 * 60_000,
          batchSize: 100,
          workerId: 'analyzer-1',
        },
      ],
      [v2TableOpsTokens.observationReader, { findRecent }],
      [v2TableOpsTokens.clock, { now: () => NOW }],
      [v2CoreTokens.commandBus, { execute: vi.fn() }],
    ]);
    const container = {
      isRegistered: () => false,
      resolve: (token: symbol) => {
        const value = values.get(token);
        if (value === undefined) {
          throw new Error(`unregistered ${String(token)}`);
        }
        return value;
      },
    } as unknown as DependencyContainer;

    const handle = startTableQueryOpsAnalyzerIfEnabled(container, {} as IExecutionContext);
    await Promise.resolve();
    expect(findRecent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(findRecent).toHaveBeenCalledTimes(1);

    findRecentGate.resolve(ok([]));
    await Promise.resolve();
    handle?.stop();
  });
});
