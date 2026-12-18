import {
  v2CoreTokens,
  type DomainError,
  type ICommandBus,
  type IExecutionContext,
  type ILogger,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { Result } from 'neverthrow';
import {
  AnalyzeAndRecommendTableQueryCommand,
  DecideTableQueryRecommendationCommand,
  RunTableQueryRemediationTaskCommand,
  type AnalyzeAndRecommendTableQueryResult,
} from './application';
import { TableQueryDecisionLogEntry, type TableQueryDecisionPolicy } from './decisionPolicy';
import {
  defaultTableQueryRiskPolicyConfig,
  SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH,
  stableHash,
  TableQueryObservationWindow,
  TableQueryRemediationTask,
  TableQueryShape,
  type TableQueryRiskPolicy,
} from './domain';
import type {
  TableQueryDecisionLogRepository,
  TableQueryObservationReader,
  TableQueryOpsAnalyzerConfig,
  TableQueryOpsClock,
  TableQueryOpsLeaseRepository,
  TableQueryOpsTaskWorkerConfig,
  TableQueryOpsTaskWorkerScope,
  TableQueryRemediationTaskRepository,
  TableQuerySearchHeatByTable,
  TableSearchAccessPathReclaimCandidate,
  TableSearchAccessPathReclaimSource,
} from './ports';
import { v2TableOpsTokens } from './tokens';
import { selectAnalyzerWindows } from './workloadAdvisor';

export type TableQueryOpsRunnerHandle = {
  readonly stop: () => void;
};

export type TableQueryOpsExecutionResolver = (
  tableId: string
) => Promise<{ container: DependencyContainer; context: IExecutionContext }>;

/** The host could not acquire a connection to the task's current database route. */
export class TableQueryOpsExecutionUnavailableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'TableQueryOpsExecutionUnavailableError';
  }
}

const startExclusiveInterval = (
  intervalMs: number,
  run: () => Promise<void>
): TableQueryOpsRunnerHandle => {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void run().finally(() => {
      running = false;
    });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return { stop: () => clearInterval(timer) };
};

// The second slot is maintenance-only; manual execution stays serial.
const startTaskInterval = (
  intervalMs: number,
  maxConcurrent: number,
  run: (slot: number) => Promise<void>,
  logger: ILogger | undefined
): TableQueryOpsRunnerHandle => {
  const slots = Array.from({ length: maxConcurrent }, () => false);
  let stopped = false;
  const tick = () => {
    const slot = slots.indexOf(false);
    if (stopped || slot < 0) return;
    slots[slot] = true;
    void Promise.resolve()
      .then(() => (stopped ? undefined : run(slot)))
      .catch((error: unknown) => {
        logger?.warn('Table query ops task worker failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        slots[slot] = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
};

export const startTableQueryOpsAnalyzerIfEnabled = (
  container: DependencyContainer,
  context: IExecutionContext,
  resolveExecution?: TableQueryOpsExecutionResolver
): TableQueryOpsRunnerHandle | undefined => {
  const config = container.resolve<TableQueryOpsAnalyzerConfig>(v2TableOpsTokens.analyzerConfig);
  if (!config.enabled) return undefined;
  return startExclusiveInterval(config.intervalMs, () =>
    runAnalyzerOnce(container, context, config, resolveExecution)
  );
};

export const startTableQueryOpsTaskWorkerIfEnabled = (
  container: DependencyContainer,
  context: IExecutionContext,
  resolveExecution?: TableQueryOpsExecutionResolver
): TableQueryOpsRunnerHandle | undefined => {
  const config = container.resolve<TableQueryOpsTaskWorkerConfig>(
    v2TableOpsTokens.taskWorkerConfig
  );
  if (!config.enabled) return undefined;
  return startTaskInterval(
    config.intervalMs,
    config.scope === 'manual_search' ? 1 : 2,
    (slot) =>
      runTaskWorkerOnce(
        container,
        context,
        config,
        slot === 1 && (config.scope ?? 'all') === 'all'
          ? 'search_maintenance'
          : (config.scope ?? 'all'),
        resolveExecution
      ),
    resolveOptionalLogger(container)
  );
};

export const canExecuteComputedIndex = (config: TableQueryOpsTaskWorkerConfig): boolean =>
  config.scope !== 'search_maintenance' &&
  config.allowManualIndexExecution &&
  config.allowedKinds.includes('create_filter_index');

/** Handles confirmed search and computed-index jobs without enabling automatic sweeps. */
export const startTableQueryOpsManualSearchTaskWorker = (
  container: DependencyContainer,
  context: IExecutionContext,
  resolveExecution?: TableQueryOpsExecutionResolver
): TableQueryOpsRunnerHandle => {
  const workerConfig = container.resolve<TableQueryOpsTaskWorkerConfig>(
    v2TableOpsTokens.taskWorkerConfig
  );
  const recoverableMaintenanceKinds =
    workerConfig.enabled && workerConfig.scope !== 'manual_search'
      ? workerConfig.allowedKinds.filter(
          (kind) =>
            (workerConfig.allowAutomaticRepair &&
              (kind === 'rebuild_search_access_path' || kind === 'rebuild_search_vector')) ||
            (workerConfig.allowAutomaticReclaim && kind === 'drop_search_access_path')
        )
      : [];
  const config: TableQueryOpsTaskWorkerConfig = {
    ...workerConfig,
    enabled: true,
    // Confirmed one-click jobs must not wait for the slower automatic worker cadence.
    intervalMs: Math.min(workerConfig.intervalMs, 1_000),
    workerId: `${workerConfig.workerId}:manual-search`,
    allowManualIndexExecution: true,
    allowPolicyIndexExecution: false,
    allowAutomaticRepair: false,
    allowAutomaticReclaim: false,
    allowedKinds: [
      'create_search_access_path',
      'rebuild_search_access_path',
      'drop_search_access_path',
      ...(canExecuteComputedIndex(workerConfig) ? (['create_filter_index'] as const) : []),
    ],
  };
  return startTaskInterval(
    config.intervalMs,
    1,
    () =>
      runTaskWorkerOnce(
        container,
        context,
        config,
        'manual_search',
        resolveExecution,
        recoverableMaintenanceKinds
      ),
    resolveOptionalLogger(container)
  );
};

const runAnalyzerOnce = async (
  container: DependencyContainer,
  context: IExecutionContext,
  config: TableQueryOpsAnalyzerConfig,
  resolveExecution?: TableQueryOpsExecutionResolver
): Promise<void> => {
  const logger = resolveOptionalLogger(container);
  const leaseRepository = resolveOptionalLeaseRepository(container);
  const clock = container.resolve<TableQueryOpsClock>(v2TableOpsTokens.clock);
  const acquired = await leaseRepository?.acquire(context, {
    leaseKey: 'table-query-ops-analyzer',
    ownerId: config.workerId,
    ttlMs: config.intervalMs,
    now: clock.now(),
  });
  if (acquired && (acquired.isErr() || acquired.value === false)) return;
  const reader = container.resolve<TableQueryObservationReader>(v2TableOpsTokens.observationReader);
  const windows = await reader.findRecent(context, {
    since: new Date(clock.now().getTime() - config.lookbackMs),
    limit: config.batchSize,
  });
  if (windows.isErr()) {
    logger?.warn('Table query ops analyzer failed to read observations', {
      error: windows.error.message,
    });
    return;
  }
  for (const observation of selectAnalyzerWindows(windows.value, config.batchSize)) {
    let target: { container: DependencyContainer; context: IExecutionContext };
    try {
      target = resolveExecution
        ? await resolveExecution(observation.tableId())
        : { container, context };
    } catch (error) {
      logger?.warn('Table query ops could not route observation', {
        tableId: observation.tableId(),
        error: String(error),
      });
      continue;
    }
    const commandBus = target.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const result = await commandBus.execute<
      AnalyzeAndRecommendTableQueryCommand,
      AnalyzeAndRecommendTableQueryResult
    >(target.context, new AnalyzeAndRecommendTableQueryCommand(observation));
    if (result.isErr()) {
      logger?.warn('Table query ops analyzer failed to analyze observation', {
        error: result.error.message,
        tableId: observation.tableId(),
      });
      continue;
    }
    const { report, recommendation } = result.value;
    if (!recommendation) continue;
    const decided = await commandBus.execute(
      target.context,
      new DecideTableQueryRecommendationCommand(recommendation, report)
    );
    if (decided.isErr()) {
      logger?.warn('Table query ops analyzer failed to decide on recommendation', {
        error: decided.error.message,
        tableId: observation.tableId(),
        recommendationId: recommendation.snapshot().id,
      });
    }
  }

  await runSearchAccessPathRecommendSweepOnce(container, context);
};

/** Reclaim thresholds are 30-day scale; sweeping more than daily is pure waste. */
const RECLAIM_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Reclaims idle search access paths: for every ready config past the minimum hold
 * with no observed search traffic and zero index scans over the idle window, queue a
 * drop task. The policy enforces every guard; unknown usage evidence never reclaims.
 */
export const runReclaimSweepOnce = async (
  container: DependencyContainer,
  context: IExecutionContext,
  clock: TableQueryOpsClock,
  logger: ILogger | undefined,
  workerId: string
): Promise<void> => {
  if (!container.isRegistered(v2TableOpsTokens.searchAccessPathReclaimSource)) return;
  if (!container.isRegistered(v2TableOpsTokens.taskWorkerConfig)) return;
  const config = container.resolve<TableQueryOpsTaskWorkerConfig>(
    v2TableOpsTokens.taskWorkerConfig
  );
  if (
    !config.enabled ||
    !config.allowAutomaticReclaim ||
    config.scope === 'manual_search' ||
    !config.allowedKinds.includes('drop_search_access_path')
  ) {
    return;
  }
  const leaseRepository = resolveOptionalLeaseRepository(container);
  if (leaseRepository) {
    const leaseNow = clock.now();
    // Unique owner per attempt: the lease's same-owner renewal path would let a
    // single worker re-acquire every analyzer tick, defeating the daily cadence.
    const acquired = await leaseRepository.acquire(context, {
      leaseKey: 'table-query-ops-reclaim-sweep',
      ownerId: `${workerId}:${leaseNow.getTime()}`,
      ttlMs: RECLAIM_SWEEP_INTERVAL_MS,
      now: leaseNow,
    });
    if (acquired.isErr() || acquired.value === false) return;
  }
  const reclaimSource = container.resolve<TableSearchAccessPathReclaimSource>(
    v2TableOpsTokens.searchAccessPathReclaimSource
  );
  const decisionPolicy = container.resolve<TableQueryDecisionPolicy>(
    v2TableOpsTokens.decisionPolicy
  );
  const decisionLogRepository = container.resolve<TableQueryDecisionLogRepository>(
    v2TableOpsTokens.decisionLogRepository
  );
  const taskRepository = container.resolve<TableQueryRemediationTaskRepository>(
    v2TableOpsTokens.taskRepository
  );
  const now = clock.now();
  const thresholds = decisionPolicy.reclaimConfig();
  const candidates = await reclaimSource.listCandidates(context, {
    now,
    minHoldMs: thresholds.reclaimMinHoldMs,
    idleMs: thresholds.reclaimIdleMs,
  });
  if (candidates.isErr()) {
    logger?.warn('Table query ops reclaim sweep failed to list candidates', {
      error: candidates.error.message,
    });
    return;
  }
  for (const candidate of candidates.value) {
    await reclaimOneCandidate(
      {
        context,
        now,
        decisionPolicy,
        decisionLogRepository,
        taskRepository,
        reclaimSource,
        logger,
      },
      candidate
    );
  }
};

type ReclaimCandidateDeps = {
  readonly context: IExecutionContext;
  readonly now: Date;
  readonly decisionPolicy: TableQueryDecisionPolicy;
  readonly decisionLogRepository: TableQueryDecisionLogRepository;
  readonly taskRepository: TableQueryRemediationTaskRepository;
  readonly reclaimSource: TableSearchAccessPathReclaimSource;
  readonly logger: ILogger | undefined;
};

export const reclaimDropTaskId = (tableId: string, scopeKey: string, dropAfter: Date): string =>
  `tqt_reclaim_${tableId}_${dropAfter.getTime()}_${stableHash(scopeKey)}`;

const queueDueReclaimDrop = async (
  deps: ReclaimCandidateDeps,
  candidate: Extract<TableSearchAccessPathReclaimCandidate, { readonly phase: 'drop_due' }>
): Promise<void> => {
  const claimed = await deps.reclaimSource.claimDueDrop(deps.context, {
    tableId: candidate.tableId,
    scopeKey: candidate.scopeKey,
    now: deps.now,
  });
  if (claimed.isErr() || !claimed.value) return;
  const task = TableQueryRemediationTask.createQueued({
    id: reclaimDropTaskId(candidate.tableId, candidate.scopeKey, candidate.dropAfter),
    tableId: candidate.tableId,
    baseId: candidate.baseId,
    kind: 'drop_search_access_path',
    payload: { trigger: 'reclaim', scopeKey: candidate.scopeKey },
    now: deps.now,
  });
  if (task.isErr()) {
    await deps.reclaimSource.releaseDueDrop(deps.context, candidate);
    return;
  }
  const saved = await deps.taskRepository.saveIfAbsent(deps.context, task.value);
  if (saved.isOk()) {
    if (!saved.value) {
      deps.logger?.debug('Table query ops reclaim drop task already exists', {
        taskId: task.value.snapshot().id,
        tableId: candidate.tableId,
      });
    }
    return;
  }
  await deps.reclaimSource.releaseDueDrop(deps.context, candidate);
  deps.logger?.warn('Table query ops reclaim sweep failed to queue drop task', {
    error: saved.error.message,
    tableId: candidate.tableId,
  });
};

const reclaimOneCandidate = async (
  deps: ReclaimCandidateDeps,
  candidate: TableSearchAccessPathReclaimCandidate
): Promise<void> => {
  const { context, now } = deps;
  if (candidate.phase === 'drop_due') {
    await queueDueReclaimDrop(deps, candidate);
    return;
  }
  const history = await deps.decisionLogRepository.findRecentByScope(context, {
    tableId: candidate.tableId,
    scopeKey: candidate.scopeKey,
    limit: 20,
  });
  if (history.isErr()) return;
  const decision = deps.decisionPolicy.evaluateReclaim({
    now,
    scopeKey: candidate.scopeKey,
    accessPathReadyAt: candidate.accessPathReadyAt,
    ...(candidate.lastSearchActivityAt
      ? { lastSearchActivityAt: candidate.lastSearchActivityAt }
      : {}),
    ...(candidate.indexScanDelta !== undefined ? { indexScanDelta: candidate.indexScanDelta } : {}),
    history: history.value.map((entry) => entry.snapshot()),
  });
  if (decision.isErr() || decision.value.action !== 'reclaim') return;
  const dropAfter = decision.value.cooldownUntil;
  if (!dropAfter) return;
  const beganGrace = await deps.reclaimSource.beginGrace(context, {
    tableId: candidate.tableId,
    scopeKey: candidate.scopeKey,
    expectedVersion: candidate.configVersion,
    disabledAt: now,
    dropAfter,
  });
  if (beganGrace.isErr() || !beganGrace.value) return;
  const entry = TableQueryDecisionLogEntry.create({
    baseId: candidate.baseId,
    tableId: candidate.tableId,
    scopeKey: candidate.scopeKey,
    decision: decision.value,
    actor: 'system_policy',
    now,
  });
  if (entry.isOk()) {
    const executed = entry.value.withOutcome('executed', now);
    if (executed.isOk()) {
      await deps.decisionLogRepository.save(context, executed.value);
    }
  }
};

const SEARCH_ACCESS_PATH_SWEEP_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const SEARCH_ACCESS_PATH_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SEARCH_ACCESS_PATH_SWEEP_MIN_SLOW_COUNT = 5;
const SEARCH_ACCESS_PATH_SWEEP_LIMIT = 10;

export const runSearchAccessPathRecommendSweepOnce = async (
  container: DependencyContainer,
  context: IExecutionContext
): Promise<void> => {
  const logger = resolveOptionalLogger(container);
  if (!container.isRegistered(v2TableOpsTokens.observationReader)) return;
  const clock = container.resolve<TableQueryOpsClock>(v2TableOpsTokens.clock);
  const leaseRepository = resolveOptionalLeaseRepository(container);
  const leaseNow = clock.now();
  const leaseOwnerId = `search-access-path-recommend:${leaseNow.getTime()}`;
  if (leaseRepository) {
    const acquired = await leaseRepository.acquire(context, {
      leaseKey: 'table-query-ops-search-access-path-recommend-sweep',
      ownerId: leaseOwnerId,
      ttlMs: SEARCH_ACCESS_PATH_SWEEP_INTERVAL_MS,
      now: leaseNow,
    });
    if (acquired.isErr() || acquired.value === false) return;
  }
  const reader = container.resolve<TableQueryObservationReader>(v2TableOpsTokens.observationReader);
  const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
  const wideSearchFields = container.isRegistered(v2TableOpsTokens.riskPolicy)
    ? container.resolve<TableQueryRiskPolicy>(v2TableOpsTokens.riskPolicy).wideSearchFields()
    : defaultTableQueryRiskPolicyConfig.wideSearchFields;
  const heat = await reader.findSearchHeatByTable(context, {
    since: new Date(clock.now().getTime() - SEARCH_ACCESS_PATH_SWEEP_LOOKBACK_MS),
    minSlowCount: SEARCH_ACCESS_PATH_SWEEP_MIN_SLOW_COUNT,
    limit: SEARCH_ACCESS_PATH_SWEEP_LIMIT,
    wideSearchFields,
  });
  if (heat.isErr()) {
    logger?.warn('Table query ops search access-path sweep failed to read heat', {
      error: heat.error.message,
    });
    if (leaseRepository) {
      await leaseRepository.acquire(context, {
        leaseKey: 'table-query-ops-search-access-path-recommend-sweep',
        ownerId: leaseOwnerId,
        ttlMs: 1,
        now: clock.now(),
      });
    }
    return;
  }
  for (const row of heat.value) {
    const observation = observationFromSearchHeat(row, clock.now());
    if (!observation) continue;
    const result = await commandBus.execute(
      context,
      new AnalyzeAndRecommendTableQueryCommand(observation)
    );
    if (result.isErr()) {
      logger?.warn('Table query ops search access-path sweep failed to recommend', {
        error: result.error.message,
        tableId: row.tableId,
      });
    }
  }
};

const observationFromSearchHeat = (heat: TableQuerySearchHeatByTable, now: Date) => {
  const shape = TableQueryShape.create({
    queryKind: 'search',
    searchShape: {
      fieldCount: heat.fieldCount,
      allFields: heat.allFields,
      valueLengthBucket: 'medium',
    },
    executionShape: {
      durationMs: heat.maxDurationMs,
      timedOut: heat.timeoutCount > 0,
    },
  });
  if (shape.isErr()) return undefined;
  const observation = TableQueryObservationWindow.create({
    ...(heat.spaceId ? { spaceId: heat.spaceId } : {}),
    baseId: heat.baseId,
    tableId: heat.tableId,
    windowStart: new Date(now.getTime() - SEARCH_ACCESS_PATH_SWEEP_LOOKBACK_MS),
    windowSizeSeconds: SEARCH_ACCESS_PATH_SWEEP_LOOKBACK_MS / 1000,
    shapeHash: SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH,
    shape: shape.value,
    requestCount: heat.requestCount,
    slowCount: heat.slowCount,
    timeoutCount: heat.timeoutCount,
    dbErrorCount: heat.dbErrorCount,
    totalDurationMs: heat.totalDurationMs,
    maxDurationMs: heat.maxDurationMs,
  });
  return observation.isOk() ? observation.value : undefined;
};

const runTaskWorkerOnce = async (
  container: DependencyContainer,
  context: IExecutionContext,
  config: TableQueryOpsTaskWorkerConfig,
  scope: TableQueryOpsTaskWorkerScope,
  resolveExecution?: TableQueryOpsExecutionResolver,
  recoverableMaintenanceKinds?: TableQueryOpsTaskWorkerConfig['allowedKinds']
): Promise<void> => {
  const logger = resolveOptionalLogger(container);
  const clock = container.resolve<TableQueryOpsClock>(v2TableOpsTokens.clock);
  if (scope === 'all' && config.allowAutomaticReclaim) {
    void runReclaimSweepOnce(container, context, clock, logger, config.workerId).catch(
      (error: unknown) => {
        logger?.warn('Table query ops reclaim sweep failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    );
  }
  const taskRepository = container.resolve<TableQueryRemediationTaskRepository>(
    v2TableOpsTokens.taskRepository
  );
  const claimed = await taskRepository.claimNextAccepted(context, {
    scope,
    workerId: config.workerId,
    now: clock.now(),
    allowedKinds: config.allowedKinds,
    allowManualIndexExecution: config.allowManualIndexExecution,
    allowPolicyIndexExecution: config.allowPolicyIndexExecution,
    allowAutomaticRepair: config.allowAutomaticRepair === true,
    allowAutomaticReclaim: config.allowAutomaticReclaim === true,
    ...(recoverableMaintenanceKinds ? { recoverableMaintenanceKinds } : {}),
  });
  if (claimed.isErr()) {
    logger?.warn('Table query ops task worker failed to claim task', {
      error: claimed.error.message,
    });
    return;
  }
  if (!claimed.value) return;
  let target: { container: DependencyContainer; context: IExecutionContext };
  try {
    target = resolveExecution
      ? await resolveExecution(claimed.value.snapshot().tableId)
      : { container, context };
  } catch (error) {
    return recordRoutingFailure(
      context,
      taskRepository,
      claimed.value,
      config.workerId,
      clock,
      logger,
      error
    );
  }
  const commandBus = target.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
  const result = await commandBus.execute(
    target.context,
    new RunTableQueryRemediationTaskCommand(
      claimed.value.snapshot().id,
      config.allowManualIndexExecution || config.allowPolicyIndexExecution,
      config.workerId
    )
  );
  if (result.isErr()) {
    logger?.warn('Table query ops task worker failed to run task', {
      error: result.error.message,
      taskId: claimed.value.snapshot().id,
    });
  }
};

const recordRoutingFailure = async (
  context: IExecutionContext,
  taskRepository: TableQueryRemediationTaskRepository,
  claimed: TableQueryRemediationTask,
  workerId: string,
  clock: TableQueryOpsClock,
  logger: ILogger | undefined,
  error: unknown
): Promise<void> => {
  const task = claimed.snapshot();
  const started = claimed.start(workerId, clock.now());
  if (started.isErr()) {
    logger?.warn('Table query ops task worker failed to start routed task', {
      taskId: task.id,
      error: started.error.message,
    });
    return;
  }
  const trigger = (task.payload as { trigger?: string } | null)?.trigger;
  const maintenance =
    ((task.kind === 'rebuild_search_access_path' || task.kind === 'rebuild_search_vector') &&
      trigger === 'schema_change') ||
    (task.kind === 'drop_search_access_path' && trigger === 'reclaim');
  const diagnostic = `Task routing failed: ${String(error)}`;
  let transition: Result<TableQueryRemediationTask, DomainError>;
  if (maintenance && error instanceof TableQueryOpsExecutionUnavailableError) {
    // Deferred saves are fenced against the stored running reservation, including
    // fresh tasks whose refunded attempt count returns to zero.
    const running = await taskRepository.save(context, started.value);
    if (running.isErr()) {
      logger?.warn('Table query ops task worker failed to persist routed task', {
        taskId: task.id,
        error: running.error.message,
      });
      return;
    }
    transition = running.value.deferMaintenance(diagnostic, task.attempts, clock.now());
  } else {
    transition = started.value.fail(diagnostic, clock.now());
  }
  if (transition.isErr()) {
    logger?.warn('Table query ops task worker failed to transition routed task', {
      taskId: task.id,
      error: transition.error.message,
    });
    return;
  }
  const saved = await taskRepository.save(context, transition.value);
  if (saved.isErr()) {
    logger?.warn('Table query ops task worker failed to persist routed task', {
      taskId: task.id,
      error: saved.error.message,
    });
  }
};

const resolveOptionalLogger = (container: DependencyContainer): ILogger | undefined =>
  container.isRegistered(v2CoreTokens.logger)
    ? container.resolve<ILogger>(v2CoreTokens.logger)
    : undefined;

const resolveOptionalLeaseRepository = (
  container: DependencyContainer
): TableQueryOpsLeaseRepository | undefined =>
  container.isRegistered(v2TableOpsTokens.leaseRepository)
    ? container.resolve<TableQueryOpsLeaseRepository>(v2TableOpsTokens.leaseRepository)
    : undefined;
