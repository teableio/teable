import {
  COMPUTED_SLOW_BATCH_MS,
  type ComputedAnomalyFocus,
  type ComputedAnomalyProbeCursors,
  type ComputedAnomalyProbeRow,
} from '../../../global/computed-outbox-maintenance-query';
import type {
  DataDbClientManager,
  IComputedOutboxMaintenanceTarget,
} from '../../../global/data-db-client-manager.service';
import { mapWithConcurrency } from '../../../utils/map-with-concurrency';

export type ComputedAnomalyReason =
  | 'source_lag'
  | 'slow_batches'
  | 'timeouts'
  | 'stalled'
  | 'full_table'
  | 'dead_letter';

export type ComputedAnomaly = {
  spaceId?: string;
  baseId: string;
  tableId: string;
  fieldId?: string;
  taskId: string;
  runId?: string;
  changeType: string;
  severity: 'warning' | 'critical';
  reasons: ComputedAnomalyReason[];
  sourceLagSeconds: number;
  avgBatchMs?: number;
  slowBatches: number;
  timeouts: number;
  completedStages?: number;
  completedSteps?: number;
  totalSteps?: number;
  taskCount: number;
  status: string;
  lastProgressAt?: string;
};

export type ComputedAnomalyReadResult = {
  rows: ComputedAnomaly[];
  truncated: boolean;
  unavailable: boolean;
};

type MonitorCursor = ComputedAnomalyProbeCursors & {
  fullTableRuns?: Array<[string, string[]]>;
};
export type ComputedAnomalyMonitorCursors = Map<string, MonitorCursor>;
export type ComputedAnomalyMonitorPage = ComputedAnomalyReadResult & {
  nextCursors: ComputedAnomalyMonitorCursors;
};

type Reader = Pick<
  DataDbClientManager,
  | 'listComputedOutboxMaintenanceTargets'
  | 'getDataDatabaseForTablePreviewReadOnly'
  | 'readComputedAnomalyProbe'
>;
type Scope = { tableId: string; fieldId?: string };
type Evidence = Scope & { tasks: ComputedAnomalyProbeRow[] };
const PROBE_LIMIT = 500;
const RESULT_LIMIT = 500;
const STALLED_MS = 5 * 60_000;
const LARGE_FULL_TABLE_COMPLEXITY = 100;

// A field may occur at several levels of one plan. Counting it twice turns a
// single timeout or a single slow batch into a false alert.
const scopes = (row: ComputedAnomalyProbeRow, tableId?: string): Scope[] => {
  const pairs = new Map<string, Scope>();
  const add = (table: string, fields: unknown) => {
    if (tableId && table !== tableId) return;
    if (Array.isArray(fields) && fields.length) {
      for (const fieldId of fields) {
        if (typeof fieldId === 'string' && fieldId) pairs.set(fieldId, { tableId: table, fieldId });
      }
    } else pairs.set(table, { tableId: table });
  };
  if (Array.isArray(row.steps) && row.steps.length) {
    for (const step of row.steps) {
      if (typeof step?.tableId === 'string') add(step.tableId, step.fieldIds);
    }
  } else if (row.affectedTableIds?.length === 1) {
    add(row.affectedTableIds[0], row.affectedFieldIds);
  } else {
    // Legacy multi-table arrays do not establish which fields belong together.
    add(row.seedTableId, undefined);
  }
  return [...pairs.values()];
};

const timestamp = (value: Date | string | null) => {
  if (value === null) return 0;
  return (value instanceof Date ? value.getTime() : Date.parse(value)) || 0;
};

const recentBatches = (tasks: ComputedAnomalyProbeRow[]) => {
  const history = tasks
    .filter((row) => row.sourceKind === 'history' && row.status === 'succeeded')
    .sort((a, b) => timestamp(b.progressAt) - timestamp(a.progressAt));
  const latestByRun = new Map<string, number>();
  let slowBatches = 0;
  for (const row of history) {
    if (row.runId && !latestByRun.has(row.runId))
      latestByRun.set(row.runId, timestamp(row.progressAt));
    if (Number(row.durationMs) > COMPUTED_SLOW_BATCH_MS) slowBatches++;
  }
  const consecutiveSlow =
    history.length >= 3 &&
    history.slice(0, 3).every((row) => Number(row.durationMs) > COMPUTED_SLOW_BATCH_MS);

  return { history, latestByRun, slowBatches, consecutiveSlow };
};

const fullTableEvidence = (tasks: ComputedAnomalyProbeRow[], priorRuns?: string[]) => {
  const runs = new Set(priorRuns);
  let repeated: ComputedAnomalyProbeRow | undefined;
  for (const row of tasks) {
    if (!row.fullTable) continue;
    // Backfill complexity is an estimated row count. Other plans use work units.
    const threshold = row.changeType === 'field-backfill' ? 50_000 : LARGE_FULL_TABLE_COMPLEXITY;
    if (Number(row.estimatedComplexity) >= threshold) return row;
    if (!repeated) {
      runs.add(row.runId || row.taskId);
      if (runs.size >= 3) repeated = row;
    }
  }
  return repeated;
};

const lastProgressAt = (row: ComputedAnomalyProbeRow, latestByRun: Map<string, number>) => {
  const progress = timestamp(row.progressAt);
  if (row.sourceKind === 'dead') return progress;
  return Math.max(progress, latestByRun.get(row.runId ?? '') ?? 0);
};

const latestFailure = (
  previous: ComputedAnomalyProbeRow | undefined,
  row: ComputedAnomalyProbeRow
) => (previous && timestamp(previous.progressAt) >= timestamp(row.progressAt) ? previous : row);

const olderChange = (active: ComputedAnomalyProbeRow | undefined, row: ComputedAnomalyProbeRow) => {
  if (!active) return row;
  const changed = timestamp(row.sourceChangedAt);
  return changed && changed < (timestamp(active.sourceChangedAt) || Infinity) ? row : active;
};

const outstandingWork = (
  tasks: ComputedAnomalyProbeRow[],
  latestByRun: Map<string, number>,
  now: number
) => {
  let oldestSource = now;
  let timeouts = 0;
  let lagging: ComputedAnomalyProbeRow | undefined;
  let timedOut: ComputedAnomalyProbeRow | undefined;
  let stalled: ComputedAnomalyProbeRow | undefined;
  let oldestProgress = now - STALLED_MS;
  let maxActiveTimeouts = 1;
  let dead: ComputedAnomalyProbeRow | undefined;
  for (const row of tasks) {
    if (row.sourceKind === 'history') continue;
    const changed = timestamp(row.sourceChangedAt);
    if (changed) oldestSource = Math.min(changed, oldestSource);
    const rowTimeouts = Number(row.statementTimeouts ?? 0);
    timeouts = Math.max(timeouts, rowTimeouts);
    if (row.sourceKind === 'dead') {
      dead = latestFailure(dead, row);
      continue;
    }
    const lastProgress = lastProgressAt(row, latestByRun);
    if (lastProgress > 0 && lastProgress <= oldestProgress) {
      oldestProgress = lastProgress;
      stalled = row;
    }
    if (rowTimeouts > maxActiveTimeouts) {
      maxActiveTimeouts = rowTimeouts;
      timedOut = row;
    }
    lagging = olderChange(lagging, row);
  }
  return {
    lagging,
    timedOut,
    dead,
    sourceLagSeconds: Math.floor((now - oldestSource) / 1000),
    timeouts,
    stalled,
  };
};

const baselineDuration = (history: ComputedAnomalyProbeRow[], source: ComputedAnomalyProbeRow) => {
  if (!source.runId) return undefined;
  // Keep the baseline comparable with the post-build sample. Other runs may
  // explain a field-level alert, but are not a baseline for this run.
  let duration = 0;
  let count = 0;
  for (const row of history) {
    if (row.runId !== source.runId || !Number(row.durationMs)) continue;
    duration += Number(row.durationMs);
    if (++count === 3) break;
  }
  return count ? Math.round(duration / count) : undefined;
};

const taskProgress = (source: ComputedAnomalyProbeRow) => {
  // A cursor backfill keeps a single plan step open across committed batches.
  if (source.changeType === 'field-backfill') {
    return { completedStages: source.stageDepth + Number(source.sourceKind === 'history') };
  }
  return {
    completedSteps: source.completedSteps == null ? undefined : Number(source.completedSteps),
    totalSteps: source.totalSteps == null ? undefined : Number(source.totalSteps),
  };
};

const crossRunFullTablePrior = (
  tasks: ComputedAnomalyProbeRow[],
  excludedRuns: ReadonlySet<string>,
  prior?: string[]
): string[] | undefined => {
  const runs = new Set(prior);
  for (const row of tasks) {
    if (!row.fullTable) continue;
    const run = row.runId || row.taskId;
    if (!excludedRuns.has(run)) runs.add(run);
  }
  return runs.size ? [...runs] : undefined;
};

const anomalyReasons = (flags: {
  dead: ComputedAnomalyProbeRow | undefined;
  sourceLagSeconds: number;
  consecutiveSlow: boolean;
  timeouts: number;
  stalled: ComputedAnomalyProbeRow | undefined;
  fullTable: ComputedAnomalyProbeRow | undefined;
}): ComputedAnomalyReason[] => {
  const reasons: ComputedAnomalyReason[] = [];
  if (flags.dead) reasons.push('dead_letter');
  if (flags.sourceLagSeconds >= 120) reasons.push('source_lag');
  if (flags.consecutiveSlow) reasons.push('slow_batches');
  if (flags.timeouts >= 2) reasons.push('timeouts');
  if (flags.stalled) reasons.push('stalled');
  if (flags.fullTable) reasons.push('full_table');
  return reasons;
};

const classifyScoped = (
  { tableId, fieldId, tasks }: Evidence,
  targetTasks: ComputedAnomalyProbeRow[],
  fullTablePrior: string[] | undefined,
  now: number
): ComputedAnomaly | undefined => {
  if (!targetTasks.length) return undefined;
  const { history, latestByRun, slowBatches, consecutiveSlow } = recentBatches(tasks);
  const { lagging, timedOut, dead, sourceLagSeconds, timeouts, stalled } = outstandingWork(
    targetTasks,
    latestByRun,
    now
  );
  const targetIds = new Set(targetTasks.map((row) => row.taskId));
  const slow =
    consecutiveSlow && history[0] && targetIds.has(history[0].taskId) ? history[0] : undefined;
  const delayed = sourceLagSeconds >= 120 ? lagging : undefined;
  const fullTable = fullTableEvidence(targetTasks, fullTablePrior);
  // Pick evidence for a critical reason before warning-only evidence. The task,
  // progress and baseline must all describe the same run the link opens.
  const critical =
    dead ?? timedOut ?? stalled ?? (sourceLagSeconds >= 300 ? delayed : undefined) ?? slow;
  const source = critical ?? delayed ?? fullTable;
  if (!source) return undefined;
  const reasons = anomalyReasons({
    dead,
    sourceLagSeconds,
    consecutiveSlow,
    timeouts,
    stalled,
    fullTable,
  });
  const progress = lastProgressAt(source, latestByRun);
  return {
    spaceId: source.spaceId,
    baseId: source.baseId,
    tableId,
    fieldId,
    taskId: source.taskId,
    runId: source.runId || undefined,
    changeType: source.changeType,
    severity: critical ? 'critical' : 'warning',
    reasons,
    sourceLagSeconds,
    slowBatches,
    timeouts,
    avgBatchMs: baselineDuration(history, source),
    ...taskProgress(source),
    taskCount: targetTasks.length,
    status: source.status,
    lastProgressAt: progress ? new Date(progress).toISOString() : undefined,
  };
};

const classify = (
  group: Evidence,
  now: number,
  priorRuns?: string[]
): ComputedAnomaly | undefined => classifyScoped(group, group.tasks, priorRuns, now);

export async function readComputedAnomalies(
  manager: Reader,
  {
    tableId,
    taskId,
    fieldId,
    changeType,
  }: {
    tableId?: string;
    taskId?: string;
    fieldId?: string | null;
    changeType?: string;
  } = {}
): Promise<ComputedAnomalyReadResult> {
  const focus =
    tableId && (taskId || fieldId !== undefined || changeType)
      ? { taskId, fieldId, changeType }
      : undefined;
  const { nextCursors: _, ...result } = await readAnomalyEvidence(
    manager,
    tableId,
    undefined,
    focus
  );
  return result;
}

export async function readComputedAnomalyMonitorPage(
  manager: Reader,
  cursors: ReadonlyMap<string, MonitorCursor> = new Map()
): Promise<ComputedAnomalyMonitorPage> {
  return readAnomalyEvidence(manager, undefined, cursors);
}

function addEvidence(
  groups: Map<string, Evidence>,
  row: ComputedAnomalyProbeRow,
  scopeList: Scope[]
) {
  for (const scope of scopeList) {
    const key = `${row.baseId}:${scope.tableId}:${scope.fieldId ?? ''}:${row.changeType}`;
    const group = groups.get(key);
    if (group) group.tasks.push(row);
    else groups.set(key, { ...scope, tasks: [row] });
  }
}

const filterScopes = (
  pairs: Scope[],
  changeType: string,
  focus?: ComputedAnomalyFocus
): Scope[] => {
  if (focus?.changeType && changeType !== focus.changeType) return [];
  if (focus?.fieldId === undefined) return pairs;
  const targetFieldId = focus.fieldId ?? undefined;
  return pairs.filter((scope) => scope.fieldId === targetFieldId);
};

const focusRunKey = (
  baseId: string,
  tableId: string,
  fieldId: string | undefined,
  changeType: string,
  runId: string
) => `${baseId}:${tableId}:${fieldId ?? ''}:${changeType}:${runId}`;

const addTaskFocusRuns = (
  runs: Set<string>,
  row: ComputedAnomalyProbeRow,
  tableId: string | undefined,
  focus: ComputedAnomalyFocus
) => {
  if (!row.runId || row.taskId !== focus.taskId) return;
  for (const scope of filterScopes(scopes(row, tableId), row.changeType, focus)) {
    runs.add(focusRunKey(row.baseId, scope.tableId, scope.fieldId, row.changeType, row.runId));
  }
};

const addSqlFocusFields = (
  runs: Set<string>,
  row: ComputedAnomalyProbeRow,
  tableId: string | undefined,
  focus: ComputedAnomalyFocus
) => {
  if (!row.runId || !tableId || !Array.isArray(row.focusFields)) return;
  if (focus.changeType && row.changeType !== focus.changeType) return;
  for (const matchedField of row.focusFields) {
    const normalized = matchedField ?? undefined;
    if (focus.fieldId !== undefined && normalized !== (focus.fieldId ?? undefined)) continue;
    runs.add(focusRunKey(row.baseId, tableId, normalized, row.changeType, row.runId));
  }
};

const resolveFocusedRuns = (
  rows: ComputedAnomalyProbeRow[],
  tableId: string | undefined,
  focus: ComputedAnomalyFocus | undefined
): Set<string> => {
  const runs = new Set<string>();
  if (!focus?.taskId) return runs;
  for (const row of rows) {
    addTaskFocusRuns(runs, row, tableId, focus);
    addSqlFocusFields(runs, row, tableId, focus);
  }
  return runs;
};

function groupProbeRows(
  rows: ComputedAnomalyProbeRow[],
  monitor: boolean,
  tableId?: string,
  focus?: ComputedAnomalyFocus
) {
  const next: ComputedAnomalyProbeCursors = {};
  const last: ComputedAnomalyProbeCursors = {};
  const groups = new Map<string, Evidence>();
  const counts = { active: 0, history: 0, dead: 0 };
  const cutoff = monitor ? PROBE_LIMIT + 1 : PROBE_LIMIT;
  let truncated = false;
  for (const row of rows) {
    const pairs = filterScopes(scopes(row, tableId), row.changeType, focus);
    if (!monitor && !pairs.length) continue;
    const kind = row.sourceKind;
    const count = ++counts[kind];
    if (count >= cutoff) truncated = true;
    // Only active and dead pages have a cursor. History can also include
    // field-specific streaks beyond the newest samples.
    if (kind !== 'history' && count === PROBE_LIMIT) last[kind] = row.taskId;
    if (kind !== 'history' && count > PROBE_LIMIT) {
      next[kind] = last[kind];
      continue;
    }
    if (pairs.length) addEvidence(groups, row, pairs);
  }
  return { groups, next, truncated };
}

function collectActiveRuns(tasks: ComputedAnomalyProbeRow[], prior?: string[]) {
  let runs: string[] | undefined;
  for (const row of tasks) {
    if (!row.fullTable || row.sourceKind !== 'active') continue;
    const run = row.runId || row.taskId;
    if ((runs ?? prior)?.includes(run)) continue;
    runs ??= prior ? [...prior] : [];
    runs.push(run);
    if (runs.length === 2) break;
  }
  return runs;
}

const matchesGroupFocusRun = (
  group: Evidence,
  focusedRuns: ReadonlySet<string> | undefined,
  row: Pick<ComputedAnomalyProbeRow, 'baseId' | 'changeType' | 'runId'>
) =>
  Boolean(
    row.runId &&
    focusedRuns?.has(
      focusRunKey(row.baseId, group.tableId, group.fieldId, row.changeType, row.runId)
    )
  );

const classifySelectedTask = (
  group: Evidence,
  selected: ComputedAnomalyProbeRow,
  now: number,
  prior?: string[]
): ComputedAnomaly | undefined => {
  const selectedRun = new Set([selected.runId || selected.taskId]);
  return classifyScoped(
    group,
    [selected],
    crossRunFullTablePrior(group.tasks, selectedRun, prior),
    now
  );
};

const classifyContinuationTasks = (
  group: Evidence,
  now: number,
  prior: string[] | undefined,
  focusedRuns: ReadonlySet<string> | undefined
): ComputedAnomaly | undefined => {
  if (!focusedRuns?.size) return undefined;
  const continuationTasks = group.tasks.filter(
    (row) => row.sourceKind !== 'history' && matchesGroupFocusRun(group, focusedRuns, row)
  );
  if (!continuationTasks.length) return undefined;
  const continuationRuns = new Set(continuationTasks.map((row) => row.runId || row.taskId));
  const continuation = classifyScoped(
    group,
    continuationTasks,
    crossRunFullTablePrior(group.tasks, continuationRuns, prior),
    now
  );
  if (
    continuation &&
    matchesGroupFocusRun(group, focusedRuns, {
      ...continuation,
      runId: continuation.runId ?? null,
    })
  ) {
    return continuation;
  }
  return undefined;
};

const findFocusedFinding = (
  group: Evidence,
  selected: ComputedAnomalyProbeRow | undefined,
  taskId: string,
  now: number,
  prior: string[] | undefined,
  focusedRuns: ReadonlySet<string> | undefined
): ComputedAnomaly | undefined => {
  const linked = selected ? classifySelectedTask(group, selected, now, prior) : undefined;
  return linked?.taskId === taskId
    ? linked
    : classifyContinuationTasks(group, now, prior, focusedRuns);
};

const resolveExtraFocusFinding = (
  group: Evidence,
  anomaly: ComputedAnomaly,
  selected: ComputedAnomalyProbeRow | undefined,
  taskId: string,
  now: number,
  prior: string[] | undefined,
  focusedRuns: ReadonlySet<string> | undefined
): ComputedAnomaly | undefined => {
  const anomalyMatchesFocus = matchesGroupFocusRun(group, focusedRuns, {
    ...anomaly,
    runId: anomaly.runId ?? null,
  });
  if (anomalyMatchesFocus && anomaly.status !== 'succeeded' && selected?.sourceKind === 'history') {
    return undefined;
  }
  const linked = selected ? classifySelectedTask(group, selected, now, prior) : undefined;
  if (linked?.taskId === taskId) return linked;
  if (anomalyMatchesFocus) return undefined;
  return classifyContinuationTasks(group, now, prior, focusedRuns);
};

function collectFindings(
  findings: ComputedAnomaly[],
  group: Evidence,
  now: number,
  prior?: string[],
  focus?: ComputedAnomalyFocus,
  focusedRuns?: ReadonlySet<string>
) {
  if (focus?.fieldId !== undefined && group.fieldId !== (focus.fieldId ?? undefined)) return;
  const selected = focus?.taskId
    ? group.tasks.find((row) => row.taskId === focus.taskId)
    : undefined;

  if (focus?.taskId && focus.fieldId !== undefined) {
    const targeted = findFocusedFinding(group, selected, focus.taskId, now, prior, focusedRuns);
    if (targeted) findings.push(targeted);
    return;
  }

  const anomaly = classify(group, now, prior);
  if (!anomaly) return;
  findings.push(anomaly);
  // A different run can outrank the linked incident. Preserve cross-run
  // full_table evidence while keeping lag, progress, and baseline on the target run.
  if (!focus?.taskId || anomaly.taskId === focus.taskId) return;
  const extra = resolveExtraFocusFinding(
    group,
    anomaly,
    selected,
    focus.taskId,
    now,
    prior,
    focusedRuns
  );
  if (extra) findings.push(extra);
}

// Only two distinct runs per scope are needed for a later page to establish a
// third. Keep active work for one sweep only. History is sampled on every page.
function classifyPage(
  groups: Map<string, Evidence>,
  now: number,
  next: MonitorCursor,
  after?: MonitorCursor,
  focus?: ComputedAnomalyFocus,
  focusedRuns?: ReadonlySet<string>
) {
  const findings: ComputedAnomaly[] = [];
  const carried = next.active || after?.fullTableRuns ? new Map(after?.fullTableRuns) : undefined;
  for (const [key, group] of groups) {
    const prior = carried?.get(key);
    collectFindings(findings, group, now, prior, focus, focusedRuns);
    if (!next.active || !carried || prior?.length === 2) continue;
    if (!prior && carried.size >= 2 * PROBE_LIMIT) continue;
    const runs = collectActiveRuns(group.tasks, prior);
    if (runs) carried.set(key, runs);
  }
  if (next.active && carried?.size) next.fullTableRuns = [...carried];
  return findings;
}

async function readAnomalyEvidence(
  manager: Reader,
  tableId?: string,
  cursors?: ReadonlyMap<string, MonitorCursor>,
  focus?: ComputedAnomalyFocus
): Promise<ComputedAnomalyMonitorPage> {
  const nextCursors: ComputedAnomalyMonitorCursors = new Map();
  let targets: ReadonlyArray<IComputedOutboxMaintenanceTarget>;
  try {
    targets = await manager.listComputedOutboxMaintenanceTargets();
    if (tableId) {
      const route = await manager.getDataDatabaseForTablePreviewReadOnly(tableId);
      const target =
        route &&
        targets.find((item) =>
          route.isMetaFallback
            ? item.isMetaFallback
            : item.cacheKey === route.cacheKey && item.internalSchema === route.internalSchema
        );
      if (!target) return { rows: [], truncated: false, unavailable: true, nextCursors };
      targets = [target];
    }
  } catch {
    return {
      rows: [],
      truncated: false,
      unavailable: true,
      nextCursors: new Map(cursors),
    };
  }

  let unavailable = false;
  let truncated = false;
  const now = Date.now();
  const focusedRuns = new Set<string>();
  const results = await mapWithConcurrency(targets, 4, async (target) => {
    const targetKey = JSON.stringify([target.cacheKey, target.internalSchema]);
    const after = cursors?.get(targetKey);
    let rows: ComputedAnomalyProbeRow[];
    try {
      if (cursors) {
        rows = await manager.readComputedAnomalyProbe(
          target,
          undefined,
          PROBE_LIMIT + 1,
          after ?? {}
        );
      } else if (focus) {
        rows = await manager.readComputedAnomalyProbe(
          target,
          tableId,
          PROBE_LIMIT,
          undefined,
          focus
        );
      } else {
        rows = await manager.readComputedAnomalyProbe(target, tableId, PROBE_LIMIT);
      }
    } catch {
      if (after) nextCursors.set(targetKey, after);
      unavailable = true;
      return [];
    }
    const targetFocusedRuns = resolveFocusedRuns(rows, tableId, focus);
    for (const runKey of targetFocusedRuns) focusedRuns.add(runKey);
    const {
      groups,
      next,
      truncated: partial,
    } = groupProbeRows(rows, Boolean(cursors), tableId, focus);
    if (after || partial) truncated = true;
    const findings = classifyPage(groups, now, next, after, focus, targetFocusedRuns);
    if (next.active || next.dead) nextCursors.set(targetKey, next);
    return findings;
  });
  const focusPriority = (row: ComputedAnomaly) => {
    if (!focus?.taskId) return 0;
    if (row.taskId === focus.taskId) return 2;
    if (
      row.runId &&
      focusedRuns.has(focusRunKey(row.baseId, row.tableId, row.fieldId, row.changeType, row.runId))
    ) {
      return 1;
    }
    return 0;
  };
  const rows = results.flat().sort((a, b) => {
    if (focus?.taskId) {
      const priority = focusPriority(b) - focusPriority(a);
      if (priority) return priority;
    }
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    return b.sourceLagSeconds - a.sourceLagSeconds || a.taskId.localeCompare(b.taskId);
  });
  if (!cursors && focus?.fieldId === undefined && rows.length > RESULT_LIMIT) {
    truncated = true;
    rows.length = RESULT_LIMIT;
  }
  return { rows, truncated, unavailable, nextCursors };
}
