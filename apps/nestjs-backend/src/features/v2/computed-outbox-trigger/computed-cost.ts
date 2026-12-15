import type {
  ComputedCostOverview,
  ComputedFieldCost,
  ComputedFieldRunCost,
} from '@teable/v2-core';
import type { ComputedCostHistoryRow } from '../../../global/computed-outbox-maintenance-query';

export const COST_WINDOW_MS = 5 * 60_000;
export const COST_HISTORY_LIMIT = 2_048;
const MAX_FIELDS = 100;
const COST_ALERTS_PER_SAMPLE = 100;
const MAX_RUNS_PER_FIELD = 20;
const MAX_PATH_LENGTH = 32;

type Measurement = Pick<ComputedFieldRunCost, 'computed' | 'changed' | 'requeued' | 'elapsedMs'> & {
  fieldId: string;
  fullScan: boolean;
  sourceFieldIds?: string[];
};

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isMeasurement = (value: unknown): value is Measurement => {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Measurement>;
  return (
    typeof item.fieldId === 'string' &&
    item.fieldId.length > 0 &&
    isCount(item.computed) &&
    (item.changed === null || (isCount(item.changed) && item.changed <= item.computed)) &&
    (item.requeued === null || (isCount(item.requeued) && item.requeued <= item.computed)) &&
    typeof item.elapsedMs === 'number' &&
    Number.isFinite(item.elapsedMs) &&
    item.elapsedMs >= 0 &&
    typeof item.fullScan === 'boolean'
  );
};

const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

// Only charge a physical evaluation once. Stop at a fan-in or cycle instead of
// attributing the full cost to every possible upstream branch.
const fieldPath = (parents: Map<string, string | null>, fieldId: string) => {
  const path = [fieldId];
  let parent = parents.get(fieldId);
  while (parent && !path.includes(parent) && path.length < MAX_PATH_LENGTH) {
    path.push(parent);
    parent = parents.get(parent);
  }
  return path.reverse();
};

const classify = (field: ComputedFieldCost) => {
  const { computed, changed, requeued, elapsedMs, fullScanRuns, maxLatencyMs, sourceRows, alerts } =
    field;
  // Require enough real work for ratio alarms. A single delayed run is
  // independently actionable even when its root has aged out of the sample.
  if (computed >= 1_000) {
    if (sourceRows !== null && sourceRows > 0 && computed >= sourceRows * 100)
      alerts.push('amplification');
    if (changed !== null && changed * 100 <= computed) alerts.push('lowYield');
    if (requeued !== null && requeued * 4 >= computed) alerts.push('requeue');
  }
  if (fullScanRuns !== null && fullScanRuns >= 3) alerts.push('fullScans');
  if (elapsedMs >= 60_000) alerts.push('occupancy');
  if (maxLatencyMs !== null && maxLatencyMs >= 60_000) alerts.push('latency');
};

const singleSource = (sources: unknown) => {
  const source = Array.isArray(sources) && sources.length === 1 ? sources[0] : sources;
  return typeof source === 'string' ? source : null;
};

const recordParent = (parents: Map<string, string | null>, to: string, from: string | null) => {
  const previous = parents.get(to);
  parents.set(to, previous === undefined || previous === from ? from : null);
};

const collectParents = (parents: Map<string, string | null>, edges: unknown[]) => {
  for (const edge of edges) {
    if (!Array.isArray(edge)) continue;
    const [sources, targets] = edge;
    const from = singleSource(sources);
    for (const to of Array.isArray(targets) ? targets : [targets]) {
      if (typeof to === 'string') recordParent(parents, to, from);
    }
  }
};

// A merged successor belongs to one physical run but delays every absorbed
// origin. Share its completion evidence without copying the work or the seeds.
type RunTail = { completedMs: number; unfinished: boolean };

// A merged root already counted the union of its seeds. Only origins
// introduced later by a continuation can make that denominator ambiguous.
const countSourceRows = (rows: ComputedCostHistoryRow[]) => {
  if (rows.length === 1) return rows[0].originRunIds === null ? null : rows[0].rootRows;
  let count: number | null = null;
  let rootOrigins: Set<string> | undefined;
  for (const row of rows) {
    if (row.originRunIds === null) return null;
    if (row.rootRows === null) continue;
    count = (count ?? 0) + row.rootRows;
    if (!row.originRunIds?.length) continue;
    rootOrigins ??= new Set<string>();
    for (const id of row.originRunIds) rootOrigins.add(id);
  }
  const shared = rows.some(
    (row) =>
      row.rootRows === null &&
      row.originRunIds?.some((id) => id !== row.runId && !rootOrigins?.has(id))
  );
  return shared ? null : count;
};

const runContext = (rows: ComputedCostHistoryRow[], tail?: RunTail) => {
  let sourceMs: number | null = null;
  let completedMs = tail?.completedMs ?? 0;
  let unfinished = tail?.unfinished ?? false;
  let partial = false;
  const parents = new Map<string, string | null>();
  for (const row of rows) {
    if (row.sourceMs !== null) sourceMs = Math.min(sourceMs ?? row.sourceMs, row.sourceMs);
    completedMs = Math.max(completedMs, row.completedMs);
    const unknownLineage = row.originRunIds === null || row.lineageIncomplete === true;
    unfinished ||= row.unfinished || unknownLineage;
    partial ||= unknownLineage;
    if (Array.isArray(row.edges)) collectParents(parents, row.edges);
    else partial = true;
  }
  const latencyMs =
    !unfinished && sourceMs !== null && completedMs >= sourceMs ? completedMs - sourceMs : null;
  return { sourceRows: countSourceRows(rows), latencyMs, parents, partial };
};

const accumulateStep = (
  fields: Map<string, ComputedFieldCost>,
  measured: Map<ComputedFieldCost, ComputedFieldRunCost>,
  row: ComputedCostHistoryRow,
  tableId: string,
  cost: Measurement
) => {
  const { baseId, runId } = row;
  const key = `${baseId}/${tableId}/${cost.fieldId}`;
  let field = fields.get(key);
  if (!field) {
    field = {
      baseId,
      tableId,
      fieldId: cost.fieldId,
      computed: 0,
      changed: 0,
      requeued: 0,
      sourceRows: 0,
      elapsedMs: 0,
      maxLatencyMs: null,
      fullScanRuns: 0,
      alerts: [],
      runs: [],
    };
    fields.set(key, field);
  }
  let run = measured.get(field);
  if (!run) {
    run = {
      runId,
      path: [],
      computed: 0,
      changed: 0,
      requeued: 0,
      elapsedMs: 0,
      sourceRows: null,
      fullScan: false,
      latencyMs: null,
    };
    measured.set(field, run);
  }
  run.computed += cost.computed;
  run.changed = add(run.changed, cost.changed);
  run.requeued = add(run.requeued, cost.requeued);
  run.elapsedMs += cost.elapsedMs;
  run.fullScan ||= cost.fullScan;
};

type RunMeasurements = {
  fields: Map<string, ComputedFieldCost>;
  measured: Map<ComputedFieldCost, ComputedFieldRunCost>;
  missing: Set<string>;
  missingBatch: boolean;
  parents: Map<string, string | null>;
};

const collectStep = (
  row: ComputedCostHistoryRow,
  step: { tableId?: unknown; costFieldIds?: unknown; fieldIds?: unknown; cost?: unknown },
  run: RunMeasurements
) => {
  if (typeof step?.tableId !== 'string') {
    run.missingBatch = true;
    return false;
  }
  const attempted = step.costFieldIds ?? step.fieldIds;
  const expected = Array.isArray(attempted) ? new Set<string>(attempted) : undefined;
  const costs = Array.isArray(step.cost) ? step.cost : [];
  let complete = costs.length > 0 || expected?.size === 0;
  for (const cost of costs) {
    if (!isMeasurement(cost) || (expected && !expected.delete(cost.fieldId))) {
      complete = false;
      continue;
    }
    if (cost.sourceFieldIds?.length) {
      recordParent(run.parents, cost.fieldId, singleSource(cost.sourceFieldIds));
    }
    accumulateStep(run.fields, run.measured, row, step.tableId, cost);
  }
  if (expected?.size) {
    for (const id of expected) run.missing.add(`${row.baseId}/${step.tableId}/${id}`);
    return false;
  }
  return complete;
};

const collectSteps = (row: ComputedCostHistoryRow, run: RunMeasurements) => {
  if (!Array.isArray(row.steps)) {
    run.missingBatch = true;
    return false;
  }
  let complete = true;
  for (const step of row.steps) {
    if (!collectStep(row, step, run)) complete = false;
  }
  return complete;
};

// Keep confirmed work as a lower bound. Missing batches invalidate ratios
// and prevent us from ruling out a full scan.
const markIncomplete = (value: ComputedFieldCost | ComputedFieldRunCost) => {
  value.sourceRows = null;
  value.changed = null;
  value.requeued = null;
  if ('fullScan' in value) {
    if (!value.fullScan) value.fullScan = null;
  } else if (value.fullScanRuns === 0) {
    value.fullScanRuns = null;
  }
};

const addRunToField = (field: ComputedFieldCost, run: ComputedFieldRunCost) => {
  if (run.latencyMs !== null) {
    field.maxLatencyMs = Math.max(field.maxLatencyMs ?? 0, run.latencyMs);
  }
  field.computed += run.computed;
  field.changed = add(field.changed, run.changed);
  field.requeued = add(field.requeued, run.requeued);
  field.sourceRows = add(field.sourceRows, run.sourceRows);
  field.elapsedMs += run.elapsedMs;
  if (run.fullScan) field.fullScanRuns = (field.fullScanRuns ?? 0) + 1;
};

const aggregateRun = (
  rows: ComputedCostHistoryRow[],
  fields: Map<string, ComputedFieldCost>,
  incompleteFields: Set<string>,
  incompleteBases: Set<string>,
  tail?: RunTail
) => {
  const context = runContext(rows, tail);
  let partial = context.partial;
  const measured = new Map<ComputedFieldCost, ComputedFieldRunCost>();
  const missing = new Set<string>();
  const measurements = { fields, measured, missing, missingBatch: false, parents: context.parents };
  for (const row of rows) {
    if (!collectSteps(row, measurements)) partial = true;
  }
  // A size-capped step payload has no field identity. Its contribution is
  // unknown within this base, but other bases and complete run details stand.
  if (measurements.missingBatch) incompleteBases.add(rows[0].baseId);
  for (const key of missing) incompleteFields.add(key);
  for (const [field, run] of measured) {
    run.sourceRows = context.sourceRows;
    if (
      measurements.missingBatch ||
      missing.has(`${field.baseId}/${field.tableId}/${field.fieldId}`)
    ) {
      markIncomplete(run);
    }
    run.path = fieldPath(context.parents, field.fieldId);
    run.latencyMs = context.latencyMs;
    addRunToField(field, run);
    if (field.runs.length < MAX_RUNS_PER_FIELD) field.runs.push(run);
    else partial = true;
  }
  return partial;
};

const collectRunTails = (row: ComputedCostHistoryRow, tails: Map<string, RunTail>) => {
  if (!row.originRunIds) return;
  const unfinished = row.unfinished || row.lineageIncomplete === true;
  for (const origin of row.originRunIds) {
    if (origin === row.runId) continue;
    const originKey = `${row.baseId}/${origin}`;
    const tail = tails.get(originKey);
    if (tail) {
      tail.completedMs = Math.max(tail.completedMs, row.completedMs);
      tail.unfinished ||= unfinished;
    } else {
      tails.set(originKey, { completedMs: row.completedMs, unfinished });
    }
  }
};

const buildBackfillLinks = (runs: Map<string, ComputedCostHistoryRow[]>) => {
  const links = new Map<string, Set<string>>();
  for (const [key, rows] of runs) {
    for (const row of rows) {
      if (!row.predecessorBaseId || row.predecessorBaseId === row.baseId) continue;
      const parent = `${row.predecessorBaseId}/${row.runId}`;
      if (!links.has(key)) links.set(key, new Set());
      if (!links.has(parent)) links.set(parent, new Set());
      links.get(key)!.add(parent);
      links.get(parent)!.add(key);
    }
  }
  return links;
};

// Share only completion evidence across bases connected by a verified task edge.
// A chain can revisit a base. Visit each base/run once, without recursive SQL.
const linkBackfillTails = (
  runs: Map<string, ComputedCostHistoryRow[]>,
  tails: Map<string, RunTail>
) => {
  const links = buildBackfillLinks(runs);
  for (const start of links.keys()) {
    const chain = new Set([start]);
    const tail = { completedMs: 0, unfinished: false };
    for (const key of chain) {
      const origin = tails.get(key);
      if (origin) {
        tail.completedMs = Math.max(tail.completedMs, origin.completedMs);
        tail.unfinished ||= origin.unfinished;
      }
      for (const row of runs.get(key)!) {
        tail.completedMs = Math.max(tail.completedMs, row.completedMs);
        tail.unfinished ||= row.unfinished || !!row.lineageIncomplete || row.originRunIds === null;
      }
      for (const next of links.get(key)!) chain.add(next);
      links.delete(key);
      tails.set(key, tail);
    }
  }
};

// Input is newest first and unique by the run-history ledger's task primary key.
// Group within a storage target so a migrating tenant cannot join another run.
export const summarizeComputedCosts = (rows: ComputedCostHistoryRow[]): ComputedCostOverview => {
  const runs = new Map<string, ComputedCostHistoryRow[]>();
  const tails = new Map<string, RunTail>();
  let partial = rows.length > COST_HISTORY_LIMIT;
  for (let i = 0; i < Math.min(rows.length, COST_HISTORY_LIMIT); i++) {
    const row = rows[i];
    if (!row.runId) {
      partial = true;
      continue;
    }
    const key = `${row.baseId}/${row.runId}`;
    const group = runs.get(key);
    if (group) group.push(row);
    else runs.set(key, [row]);
    collectRunTails(row, tails);
  }
  linkBackfillTails(runs, tails);
  const fields = new Map<string, ComputedFieldCost>();
  const incompleteFields = new Set<string>();
  const incompleteBases = new Set<string>();
  for (const [key, group] of runs) {
    if (aggregateRun(group, fields, incompleteFields, incompleteBases, tails.get(key)))
      partial = true;
  }
  for (const [key, field] of fields) {
    if (incompleteBases.has(field.baseId) || incompleteFields.has(key)) markIncomplete(field);
    classify(field);
  }
  return { windowMs: COST_WINDOW_MS, fields: [...fields.values()], partial };
};

export type CostAlertCursor = Pick<ComputedFieldCost, 'baseId' | 'tableId' | 'fieldId'>;

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const compareAlertIdentity = (a: CostAlertCursor, b: CostAlertCursor) =>
  compareIds(a.baseId, b.baseId) ||
  compareIds(a.tableId, b.tableId) ||
  compareIds(a.fieldId, b.fieldId);

const selectCostAlerts = (
  fields: ComputedFieldCost[],
  afterAlert?: CostAlertCursor,
  skipAlert?: (field: CostAlertCursor) => boolean
) => {
  // Fields are ranked with all warnings first. Reuse the working array once the
  // overview is copied. Stable sort keeps the highest-ranked sample of each field.
  const firstOrdinary = fields.findIndex((field) => field.alerts.length === 0);
  if (firstOrdinary !== -1) fields.length = firstOrdinary;
  fields.sort(compareAlertIdentity);

  const successor = afterAlert
    ? fields.findIndex((field) => compareAlertIdentity(field, afterAlert) > 0)
    : 0;
  const start = Math.max(successor, 0);
  const alertCandidates: ComputedFieldCost[] = [];
  let previous: ComputedFieldCost | undefined;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[(start + i) % fields.length];
    if (previous && compareAlertIdentity(previous, field) === 0) continue;
    previous = field;
    if (skipAlert?.(field)) continue;
    if (alertCandidates.length === COST_ALERTS_PER_SAMPLE) {
      const { baseId, tableId, fieldId } = alertCandidates[alertCandidates.length - 1];
      return { alertCandidates, nextAlertCursor: { baseId, tableId, fieldId } };
    }
    alertCandidates.push(field);
  }
  // A small or empty sample did not defer warnings. Keep the cursor for the
  // next sample so a partial probe cannot undo progress through a larger set.
  return { alertCandidates, nextAlertCursor: afterAlert };
};

export const combineComputedCosts = (
  samples: Array<ComputedCostOverview | undefined>,
  afterAlert?: CostAlertCursor,
  skipAlert?: (field: CostAlertCursor) => boolean
) => {
  const fields = samples.flatMap((sample) => sample?.fields ?? []);
  fields.sort(
    (a, b) =>
      b.alerts.length - a.alerts.length || b.elapsedMs - a.elapsedMs || b.computed - a.computed
  );
  const overview: ComputedCostOverview = {
    windowMs: COST_WINDOW_MS,
    fields: fields.slice(0, MAX_FIELDS),
    partial: samples.some((sample) => !sample || sample.partial) || fields.length > MAX_FIELDS,
  };
  return { overview, ...selectCostAlerts(fields, afterAlert, skipAlert) };
};
