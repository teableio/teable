import { z } from 'zod';

import {
  defaultTableQueryRiskPolicyConfig,
  SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH,
  TableQueryObservationWindow,
  TableQueryShape,
  type TableQueryObservationWindowSnapshot,
  type TableQueryPublishedPlan,
  type TableQueryRiskReport,
} from './domain';
import { DEFAULT_OBSERVATION_MIN_REQUEST_COUNT } from './observationPersistPolicy';
import type { TableQueryPublishedWorkload } from './ports';

const { largeTableEstimatedRows, slowThresholdMs } = defaultTableQueryRiskPolicyConfig;

// Published counters have a maximum duration but no per-outcome counts. Preserve
// that distinction: max duration can signal slowness without inventing a count.
export const publishedAdvisorObservation = (
  row: TableQueryPublishedWorkload,
  until: Date
): TableQueryObservationWindow | undefined => {
  const shape = TableQueryShape.create(row.shape);
  if (shape.isErr() || !shape.value.snapshot().publishedQuery) return undefined;
  const sample = (plan?: TableQueryPublishedPlan) =>
    plan && {
      plan,
      observedAtMs: plan.sampledAt ? Date.parse(plan.sampledAt) : row.windowStart.getTime(),
    };
  const result = TableQueryObservationWindow.create({
    spaceId: row.spaceId,
    baseId: row.baseId,
    tableId: row.tableId,
    windowStart: row.windowStart,
    windowSizeSeconds: Math.ceil((until.getTime() - row.windowStart.getTime()) / 1000),
    shape: shape.value,
    requestCount: row.requestCount,
    slowCount: 0,
    timeoutCount: 0,
    dbErrorCount: 0,
    totalDurationMs: row.totalDurationMs,
    maxDurationMs: row.maxDurationMs,
    publishedQueryPlan: row.publishedQueryPlan,
    publishedQueryPlanObservedAtMs: sample(row.publishedQueryPlan)?.observedAtMs,
    publishedQueryCoverageSamples: row.publishedQueryPlans && {
      covered: sample(row.publishedQueryPlans.covered),
      uncovered: sample(row.publishedQueryPlans.uncovered),
    },
  });
  return result.isOk() ? result.value : undefined;
};

type WorkloadGroup = {
  key: string;
  representative: TableQueryObservationWindow;
  selected: TableQueryObservationWindowSnapshot;
  start: number;
  end: number;
  requestCount: number;
  slowCount: number;
  timeoutCount: number;
  dbErrorCount: number;
  totalDurationMs: number;
  maxDurationMs: number;
  totalDbDurationMs?: number;
  maxDbDurationMs?: number;
  sequential: boolean;
  heavy: boolean;
};

const workloadGroupKey = (row: TableQueryObservationWindowSnapshot): string | undefined => {
  if (
    row.shapeHash === SEARCH_ACCESS_PATH_RECOMMENDATION_SHAPE_HASH ||
    row.sqlDiagnostics?.some(
      ({ source }) => source === 'saved_view_config' || source === 'relation_field_config'
    )
  ) {
    return undefined;
  }
  return `${row.baseId}:${row.tableId}:${row.shape.queryKind}:${row.shapeHash}`;
};

const compareWorkloadGroups = (a: WorkloadGroup, b: WorkloadGroup): number =>
  b.timeoutCount - a.timeoutCount ||
  Number(b.slowCount > 0 || b.maxDurationMs >= slowThresholdMs) -
    Number(a.slowCount > 0 || a.maxDurationMs >= slowThresholdMs) ||
  Number(b.heavy) - Number(a.heavy) ||
  Number(b.sequential) - Number(a.sequential) ||
  b.slowCount - a.slowCount ||
  b.requestCount - a.requestCount ||
  b.totalDurationMs - a.totalDurationMs ||
  b.maxDurationMs - a.maxDurationMs ||
  (a.key < b.key ? -1 : Number(a.key > b.key));

const addPublishedPlanSignals = (
  group: WorkloadGroup,
  row: TableQueryObservationWindowSnapshot
): void => {
  if (!row.shape.publishedQuery) return;
  for (const plan of [
    row.publishedQueryPlan,
    row.publishedQueryCoverageSamples?.covered?.plan,
    row.publishedQueryCoverageSamples?.uncovered?.plan,
  ]) {
    if (!plan) continue;
    group.sequential ||= plan.scan === 'sequential';
    group.heavy ||=
      (plan.estimatedRows ?? 0) >= largeTableEstimatedRows ||
      (plan.scan === 'sequential' && (plan.estimatedRelationRows ?? 0) >= largeTableEstimatedRows);
  }
};

const addWorkloadObservation = (
  group: WorkloadGroup,
  observation: TableQueryObservationWindow,
  row: TableQueryObservationWindowSnapshot
): void => {
  const start = row.windowStart.getTime();
  if (start > group.selected.windowStart.getTime()) {
    group.selected = row;
    group.representative = observation;
  }
  group.start = Math.min(group.start, start);
  group.end = Math.max(group.end, start + row.windowSizeSeconds * 1000);
  group.requestCount += row.requestCount;
  group.slowCount += row.slowCount;
  group.timeoutCount += row.timeoutCount;
  group.dbErrorCount += row.dbErrorCount;
  group.totalDurationMs += row.totalDurationMs;
  group.maxDurationMs = Math.max(group.maxDurationMs, row.maxDurationMs);
  if (row.totalDbDurationMs !== undefined) {
    group.totalDbDurationMs = (group.totalDbDurationMs ?? 0) + row.totalDbDurationMs;
  }
  if (row.maxDbDurationMs !== undefined) {
    group.maxDbDurationMs = Math.max(group.maxDbDurationMs ?? 0, row.maxDbDurationMs);
  }
  addPublishedPlanSignals(group, row);
};

const rankWorkload = (
  windows: readonly TableQueryObservationWindow[],
  limit: number
): WorkloadGroup[] => {
  if (!Number.isFinite(limit) || limit < 1) return [];
  const groups = new Map<string, WorkloadGroup>();
  for (const observation of windows) {
    const row = observation.snapshot();
    const key = workloadGroupKey(row);
    if (!key) continue;
    const start = row.windowStart.getTime();
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        representative: observation,
        selected: row,
        start,
        end: start,
        requestCount: 0,
        slowCount: 0,
        timeoutCount: 0,
        dbErrorCount: 0,
        totalDurationMs: 0,
        maxDurationMs: 0,
        sequential: false,
        heavy: false,
      };
      groups.set(key, group);
    }
    addWorkloadObservation(group, observation, row);
  }
  const ranked = Array.from(groups.values());
  ranked.sort(compareWorkloadGroups);
  ranked.length = Math.min(ranked.length, Math.floor(limit));
  return ranked;
};

const rankAnalyzerWindows = (windows: readonly TableQueryObservationWindow[]) => {
  const ranked: Array<{ key: string; observation: TableQueryObservationWindow; start: number }> =
    [];
  for (const observation of windows) {
    const row = observation.snapshot();
    if (row.shape.publishedQuery) continue;
    const key = workloadGroupKey(row);
    if (key) ranked.push({ key, observation, start: row.windowStart.getTime() });
  }
  return ranked.sort(
    (a, b) =>
      b.observation.requestCount() - a.observation.requestCount() ||
      b.observation.timeoutCount() - a.observation.timeoutCount() ||
      b.observation.slowCount() - a.observation.slowCount() ||
      b.observation.maxDurationMs() - a.observation.maxDurationMs() ||
      b.start - a.start ||
      a.key.localeCompare(b.key)
  );
};

// The request and latency thresholds are configurable. Discard a window only if
// one real window of the same shape is at least as strong on every policy input.
export const selectAnalyzerWindows = (
  windows: readonly TableQueryObservationWindow[],
  limit: number
): TableQueryObservationWindow[] => {
  const batchSize = Math.floor(limit);
  if (!Number.isFinite(batchSize) || batchSize < 1) return [];
  const byShape = new Map<string, TableQueryObservationWindow[]>();
  const selected: TableQueryObservationWindow[] = [];
  for (const { key, observation } of rankAnalyzerWindows(windows)) {
    // Earlier windows already have at least as many requests by construction.
    const group = byShape.get(key);
    if (
      group?.some(
        (other) =>
          other.timeoutCount() >= observation.timeoutCount() &&
          other.slowCount() >= observation.slowCount() &&
          other.maxDurationMs() >= observation.maxDurationMs()
      )
    ) {
      continue;
    }
    if (group) group.push(observation);
    else byShape.set(key, [observation]);
    selected.push(observation);
    if (selected.length === batchSize) break;
  }
  // The runner upserts an open recommendation per shape. Process quieter windows
  // first so they cannot overwrite a hot report or reopen it after acceptance.
  return selected.reverse();
};

/** Include low-volume shapes at the end: a prior plan or growth may still qualify them. */
export const selectAdvisorWorkload = (
  windows: readonly TableQueryObservationWindow[],
  limit: number
): Array<{ observation: TableQueryObservationWindow; signals: string[] }> =>
  rankWorkload(windows, limit).map((group) => {
    const signals: string[] = [];
    if (group.requestCount >= DEFAULT_OBSERVATION_MIN_REQUEST_COUNT) signals.push('high_frequency');
    if (group.slowCount || group.maxDurationMs >= slowThresholdMs) signals.push('slow_query');
    if (group.timeoutCount) signals.push('timeout');
    if (group.sequential) signals.push('sequential_scan');
    if (group.heavy) signals.push('heavy_scan');
    const observation = TableQueryObservationWindow.create({
      ...group.selected,
      shape: group.representative.shape(),
      sqlDiagnostics: undefined,
      windowStart: new Date(group.start),
      windowSizeSeconds: Math.ceil((group.end - group.start) / 1000),
      requestCount: group.requestCount,
      slowCount: group.slowCount,
      timeoutCount: group.timeoutCount,
      dbErrorCount: group.dbErrorCount,
      totalDurationMs: group.totalDurationMs,
      maxDurationMs: group.maxDurationMs,
      totalDbDurationMs: group.totalDbDurationMs,
      maxDbDurationMs: group.maxDbDurationMs,
    })._unsafeUnwrap();
    return { observation, signals };
  });

const previousReportSchema = z.object({
  baselineEstimatedRows: z.number().nonnegative().optional(),
  physicalStats: z.object({ estimatedRows: z.number().nonnegative().nullable() }),
  planValidation: z
    .object({ status: z.string(), planNodeBefore: z.string().optional() })
    .optional()
    .catch(undefined),
});

export const advisorBaselineRows = (snapshot: unknown): number | undefined => {
  const prior = previousReportSchema.safeParse(snapshot).data;
  return prior?.baselineEstimatedRows ?? prior?.physicalStats.estimatedRows ?? undefined;
};

const sequentialScan = /^(?:Parallel )?Seq Scan$/i;

const hasTableGrowth = (baseline: number | null | undefined, rows: number | null): boolean => {
  if (baseline == null || rows === null) return false;
  if (baseline < largeTableEstimatedRows && rows >= largeTableEstimatedRows) return true;
  return rows - baseline >= 1000 && rows >= baseline * 1.25;
};

/** Only validated baseline plans describe the observed query. Hypothetical after-plans do not. */
export const advisorEvidenceSignals = (
  previousSnapshot: unknown,
  current: TableQueryRiskReport
): string[] => {
  const prior = previousReportSchema.safeParse(previousSnapshot).data;
  const { planValidation, physicalStats } = current.snapshot();
  const signals: string[] = [];
  const rows = physicalStats.estimatedRows;
  const currentPlan = planValidation?.status === 'validated';
  const plan = currentPlan ? planValidation : prior?.planValidation;
  const scanRows = currentPlan ? rows : prior?.physicalStats.estimatedRows;
  if (plan?.status === 'validated' && sequentialScan.test(plan.planNodeBefore ?? '')) {
    signals.push(currentPlan ? 'sequential_scan' : 'prior_sequential_scan');
    if ((scanRows ?? 0) >= largeTableEstimatedRows)
      signals.push(currentPlan ? 'heavy_scan' : 'prior_heavy_scan');
  }
  // Ignore small changes in estimates, except at the risk policy's large-table boundary.
  const baseline = prior?.baselineEstimatedRows ?? prior?.physicalStats.estimatedRows;
  if (hasTableGrowth(baseline, rows)) signals.push('table_growth');
  return signals;
};
