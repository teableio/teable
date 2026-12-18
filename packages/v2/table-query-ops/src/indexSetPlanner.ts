export type TableQueryOpsIndexNextAction =
  | 'ready_for_confirmation'
  | 'no_index_change'
  | 'candidate_not_recommended'
  | 'needs_plan_validation'
  | 'manual_investigation';

export interface IndexSetPlannerField {
  readonly fieldId?: string;
  readonly fieldDbName?: string;
  readonly direction?: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
  readonly role?: string;
  readonly sourceKind?: 'direct_field' | 'formula_result' | 'formula_source' | 'formula_expression';
  readonly formulaFieldId?: string;
  readonly formulaFunctionNames?: readonly string[];
  readonly formulaSkippedReasons?: readonly string[];
  readonly formulaPredicatePushdown?: {
    readonly supported: boolean;
    readonly operatorFamilies: readonly string[];
    readonly sourceFunctionNames: readonly string[];
    readonly skippedReasons: readonly string[];
  };
}

export interface IndexSetPlannerCandidate {
  readonly candidateId: string;
  readonly tableId?: string;
  readonly requestCount?: number;
  readonly totalDurationMs?: number;
  /** Traffic represented by the explained query when coverage includes other sources. */
  readonly validatedRequestCount?: number;
  readonly validatedDurationMs?: number;
  readonly estimatedBytes?: number;
  readonly indexName?: string;
  readonly indexKind: string;
  readonly accessPath: string;
  readonly indexStructure: string;
  readonly fields: readonly IndexSetPlannerField[];
  readonly coveredSourceIds: readonly string[];
  readonly coveredQueryKinds: readonly string[];
  readonly coveredShapeHashes: readonly string[];
  readonly reasonCodes: readonly string[];
  readonly riskLevels: readonly string[];
  readonly explainStatus?: 'validated' | 'skipped' | 'failed';
  readonly explainCostBefore?: number;
  readonly explainCostAfter?: number;
  readonly explainCostDelta?: number;
  readonly explainCostDeltaPct?: number;
  readonly plannerUsedIndex?: boolean;
  readonly nextAction?: string;
}

export interface IndexSetPlannerOptions {
  readonly minCostImprovementPct?: number;
  readonly minAbsoluteCostImprovement?: number;
  readonly lowCostBeforeThreshold?: number;
}

export interface RecommendedIndexSetItem extends IndexSetPlannerCandidate {
  readonly nextAction: TableQueryOpsIndexNextAction;
  readonly coveredCandidateIds: readonly string[];
  readonly rejectedCandidateIds: readonly string[];
}

export interface RejectedIndexCandidate {
  readonly candidate: IndexSetPlannerCandidate;
  readonly nextAction: TableQueryOpsIndexNextAction;
  readonly rejectionReason: string;
  readonly coveredByCandidateId?: string;
}

export interface RecommendedIndexSet {
  readonly recommendedIndexSet: readonly RecommendedIndexSetItem[];
  readonly rejectedCandidates: readonly RejectedIndexCandidate[];
}

const DEFAULT_MIN_COST_IMPROVEMENT_PCT = 20;
const DEFAULT_MIN_ABSOLUTE_COST_IMPROVEMENT = 1;
const DEFAULT_LOW_COST_BEFORE_THRESHOLD = 5;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

type IndexIdentity = Pick<
  IndexSetPlannerCandidate,
  'tableId' | 'indexKind' | 'accessPath' | 'fields'
>;

const fieldIdentity = (field: IndexSetPlannerField) => {
  const pushdown = field.formulaPredicatePushdown;
  return [
    field.fieldId,
    field.fieldDbName,
    field.direction,
    field.nulls,
    field.role,
    field.sourceKind,
    field.formulaFieldId,
    field.formulaFunctionNames?.slice().sort(),
    field.formulaSkippedReasons?.slice().sort(),
    pushdown?.supported,
    pushdown?.operatorFamilies.slice().sort(),
    pushdown?.sourceFunctionNames.slice().sort(),
    pushdown?.skippedReasons.slice().sort(),
  ];
};

// Use the same ordered, table-scoped identity before and after plan validation. Display
// strings can contain separators and reasons, and cannot establish index equivalence.
export const indexCandidateKey = (candidate: IndexIdentity): string =>
  JSON.stringify([
    candidate.tableId,
    candidate.indexKind,
    candidate.accessPath,
    candidate.fields.map(fieldIdentity),
  ]);

export const planUsesIndex = (plan: unknown, indexName: string): boolean => {
  if (!indexName) return false;
  if (Array.isArray(plan)) return plan.some((item) => planUsesIndex(item, indexName));
  if (!plan || typeof plan !== 'object') return false;
  const node = plan as Record<string, unknown>;
  return (
    node['Index Name'] === indexName ||
    planUsesIndex(node.Plan, indexName) ||
    planUsesIndex(node.Plans, indexName)
  );
};

const costDelta = (candidate: IndexSetPlannerCandidate): number | undefined => {
  if (isFiniteNumber(candidate.explainCostBefore) && isFiniteNumber(candidate.explainCostAfter)) {
    return candidate.explainCostAfter - candidate.explainCostBefore;
  }
  return candidate.explainCostDelta;
};

const costDeltaPct = (candidate: IndexSetPlannerCandidate): number | undefined => {
  const delta = costDelta(candidate);
  if (!isFiniteNumber(delta) || !isFiniteNumber(candidate.explainCostBefore)) return undefined;
  if (candidate.explainCostBefore <= 0) return undefined;
  return Number(((delta / candidate.explainCostBefore) * 100).toFixed(2));
};

const classifyCandidate = (
  candidate: IndexSetPlannerCandidate,
  options: Required<IndexSetPlannerOptions>
): { readonly nextAction: TableQueryOpsIndexNextAction; readonly reason?: string } => {
  if (candidate.nextAction === 'no_index_change') {
    return { nextAction: 'no_index_change', reason: 'existing_index_sufficient' };
  }

  if (candidate.explainStatus !== 'validated') {
    return {
      nextAction:
        candidate.explainStatus === 'failed' ? 'manual_investigation' : 'needs_plan_validation',
      reason:
        candidate.explainStatus === 'failed' ? 'plan_validation_failed' : 'plan_validation_missing',
    };
  }

  if (candidate.plannerUsedIndex === undefined) {
    return { nextAction: 'needs_plan_validation', reason: 'plan_validation_missing' };
  }
  if (candidate.plannerUsedIndex !== true) {
    return { nextAction: 'candidate_not_recommended', reason: 'planner_did_not_use_index' };
  }

  const before = candidate.explainCostBefore;
  const delta = costDelta(candidate);
  const deltaPct = costDeltaPct(candidate);
  if (!isFiniteNumber(before) || !isFiniteNumber(delta) || !isFiniteNumber(deltaPct)) {
    return { nextAction: 'needs_plan_validation', reason: 'plan_cost_missing' };
  }
  if (delta >= 0 || -delta > before) {
    return { nextAction: 'candidate_not_recommended', reason: 'cost_not_improved' };
  }

  const absoluteImprovement = Math.abs(delta);
  const relativeImprovement = Math.abs(deltaPct);
  if (
    before <= options.lowCostBeforeThreshold &&
    absoluteImprovement < options.minAbsoluteCostImprovement
  ) {
    return { nextAction: 'manual_investigation', reason: 'low_absolute_cost_improvement' };
  }
  if (relativeImprovement < options.minCostImprovementPct) {
    return { nextAction: 'manual_investigation', reason: 'low_relative_cost_improvement' };
  }
  return { nextAction: 'ready_for_confirmation' };
};

const nonNegative = (value: number | undefined): number | undefined =>
  isFiniteNumber(value) && value >= 0 ? value : undefined;

// Relative review priority only. Weight per-execution savings by frequency, then use
// average latency as a damped signal to avoid counting the same requests twice.
export const indexPriorityScore = (candidate: IndexSetPlannerCandidate): number => {
  if (
    candidate.explainStatus !== 'validated' ||
    candidate.plannerUsedIndex !== true ||
    candidate.nextAction === 'no_index_change' ||
    !isFiniteNumber(candidate.explainCostBefore) ||
    candidate.explainCostBefore <= 0
  ) {
    return 0;
  }
  const delta = costDelta(candidate);
  if (!isFiniteNumber(delta) || delta >= 0 || -delta > candidate.explainCostBefore) return 0;
  const requests = nonNegative(candidate.validatedRequestCount ?? candidate.requestCount) ?? 1;
  if (!requests) return 0;
  const duration = nonNegative(candidate.validatedDurationMs ?? candidate.totalDurationMs);
  const latencyWeight = duration === undefined ? 1 : 1 + Math.log1p(duration / requests / 1000);

  // Wider keys and expression evaluation increase write work. Reserve a storage
  // penalty for an unknown estimate without reporting invented bytes to callers.
  const bytes = nonNegative(candidate.estimatedBytes);
  const storageCost = bytes === undefined ? 2 : 1 + Math.log2(1 + bytes / (1024 * 1024)) / 8;
  const writeCost = 1 + Math.max(0, candidate.fields.length - 1) / 4;
  const cpuCost = candidate.accessPath === 'expression' || candidate.indexKind !== 'btree' ? 2 : 1;
  return (-delta * requests * latencyWeight) / (storageCost * writeCost * cpuCost);
};

const compareCandidates = (
  left: IndexSetPlannerCandidate,
  right: IndexSetPlannerCandidate
): number =>
  indexPriorityScore(right) - indexPriorityScore(left) ||
  (costDeltaPct(left) ?? 0) - (costDeltaPct(right) ?? 0) ||
  right.coveredSourceIds.length - left.coveredSourceIds.length ||
  left.candidateId.localeCompare(right.candidateId) ||
  (left.tableId ?? '').localeCompare(right.tableId ?? '');

const mergeCoverage = (
  winner: IndexSetPlannerCandidate,
  covered: readonly IndexSetPlannerCandidate[]
): RecommendedIndexSetItem => {
  if (!covered.length) {
    return {
      ...winner,
      nextAction: 'ready_for_confirmation',
      coveredCandidateIds: [winner.candidateId],
      rejectedCandidateIds: [],
    };
  }
  const group = [winner, ...covered];
  const union = (
    key:
      | 'coveredSourceIds'
      | 'coveredQueryKinds'
      | 'coveredShapeHashes'
      | 'reasonCodes'
      | 'riskLevels'
  ) => [...new Set(group.flatMap((item) => item[key]))].sort();

  // A shape can generate several candidate indexes. Only sum disjoint observations,
  // retaining a lower bound when aggregate windows overlap or lack shape evidence.
  const workload = (metric: 'requestCount' | 'totalDurationMs') => {
    const shapes = new Set<string>();
    let sum = 0;
    let largest: number | undefined;
    for (const item of group) {
      const value = nonNegative(item[metric]);
      if (value === undefined) continue;
      largest = Math.max(largest ?? 0, value);
      if (!item.coveredShapeHashes.length || item.coveredShapeHashes.some((s) => shapes.has(s))) {
        continue;
      }
      sum += value;
      for (const shape of item.coveredShapeHashes) shapes.add(shape);
    }
    return largest === undefined ? undefined : Math.max(largest, sum);
  };
  const rejectedCandidateIds = covered.map((item) => item.candidateId);
  // An exact duplicate can supply a missing estimate. A shorter prefix cannot.
  const estimatedBytes = group.find(
    (item) =>
      item.fields.length === winner.fields.length && nonNegative(item.estimatedBytes) != null
  )?.estimatedBytes;
  return {
    ...winner,
    estimatedBytes,
    nextAction: 'ready_for_confirmation',
    coveredCandidateIds: [winner.candidateId, ...rejectedCandidateIds],
    rejectedCandidateIds,
    coveredSourceIds: union('coveredSourceIds'),
    coveredQueryKinds: union('coveredQueryKinds'),
    coveredShapeHashes: union('coveredShapeHashes'),
    reasonCodes: union('reasonCodes'),
    riskLevels: union('riskLevels'),
    requestCount: workload('requestCount'),
    totalDurationMs: workload('totalDurationMs'),
    // Merging coverage does not validate the winning plan for the other queries.
    validatedRequestCount: winner.validatedRequestCount ?? winner.requestCount ?? 1,
    validatedDurationMs: winner.validatedDurationMs ?? winner.totalDurationMs ?? 0,
  };
};

type CandidateGroups = Map<string, IndexSetPlannerCandidate[]>;

const groupReadyCandidates = (
  candidates: readonly IndexSetPlannerCandidate[],
  options: Required<IndexSetPlannerOptions>,
  rejected: RejectedIndexCandidate[]
): CandidateGroups => {
  const readyGroups: CandidateGroups = new Map();

  for (const candidate of candidates) {
    const classification = classifyCandidate(candidate, options);
    if (classification.nextAction !== 'ready_for_confirmation') {
      rejected.push({
        candidate,
        nextAction: classification.nextAction,
        rejectionReason: classification.reason ?? classification.nextAction,
      });
      continue;
    }
    const identifiable =
      candidate.fields.length > 0 &&
      candidate.fields.every((field) => field.fieldDbName || field.fieldId);
    const key = identifiable ? indexCandidateKey(candidate) : `unresolved:${readyGroups.size}`;
    const group = readyGroups.get(key);
    if (group) group.push(candidate);
    else readyGroups.set(key, [candidate]);
  }

  return readyGroups;
};

const registerCoveredPrefixes = (
  group: IndexSetPlannerCandidate[],
  readyGroups: CandidateGroups,
  winners: CandidateGroups
): void => {
  const winner = group[0];
  if (
    winner.indexKind !== 'btree' ||
    winner.accessPath !== 'composite' ||
    winner.fields.some(
      (field) => field.sourceKind === 'formula_expression' || field.role === 'formula_expression'
    )
  ) {
    return;
  }
  for (let length = 1; length < winner.fields.length; length++) {
    const prefix = indexCandidateKey({
      tableId: winner.tableId,
      indexKind: winner.indexKind,
      accessPath: length === 1 ? 'single_field' : 'composite',
      fields: winner.fields.slice(0, length),
    });
    if (!readyGroups.has(prefix)) continue;
    const previous = winners.get(prefix);
    if (!previous || compareCandidates(winner, previous[0]) < 0) winners.set(prefix, group);
  }
};

const mergeCoveredPrefixes = (readyGroups: CandidateGroups): void => {
  // Only a validated, useful composite may subsume a validated left prefix. Process
  // longest keys first so chains point directly to a surviving recommendation.
  const groups = [...readyGroups.entries()];
  for (const [, group] of groups) group.sort(compareCandidates);
  groups.sort(([, a], [, b]) => b[0].fields.length - a[0].fields.length);
  const winners: CandidateGroups = new Map();
  for (const [key, group] of groups) {
    if (key.startsWith('unresolved:')) continue;
    const covering = winners.get(key);
    if (covering) {
      covering.push(...group);
      readyGroups.delete(key);
      continue;
    }
    registerCoveredPrefixes(group, readyGroups, winners);
  }
};

export const planRecommendedIndexSet = (
  candidates: readonly IndexSetPlannerCandidate[],
  inputOptions: IndexSetPlannerOptions = {}
): RecommendedIndexSet => {
  const options: Required<IndexSetPlannerOptions> = {
    minCostImprovementPct: inputOptions.minCostImprovementPct ?? DEFAULT_MIN_COST_IMPROVEMENT_PCT,
    minAbsoluteCostImprovement:
      inputOptions.minAbsoluteCostImprovement ?? DEFAULT_MIN_ABSOLUTE_COST_IMPROVEMENT,
    lowCostBeforeThreshold:
      inputOptions.lowCostBeforeThreshold ?? DEFAULT_LOW_COST_BEFORE_THRESHOLD,
  };
  const rejected: RejectedIndexCandidate[] = [];
  const readyGroups = groupReadyCandidates(candidates, options, rejected);
  mergeCoveredPrefixes(readyGroups);

  const recommended: RecommendedIndexSetItem[] = [];
  for (const [winner, ...covered] of readyGroups.values()) {
    covered.sort(compareCandidates);
    for (const candidate of covered) {
      rejected.push({
        candidate,
        nextAction: 'candidate_not_recommended',
        rejectionReason: 'covered_by_better_index_candidate',
        coveredByCandidateId: winner.candidateId,
      });
    }
    recommended.push(mergeCoverage(winner, covered));
  }

  return {
    recommendedIndexSet: recommended.sort(compareCandidates),
    rejectedCandidates: rejected.sort((left, right) =>
      left.candidate.candidateId.localeCompare(right.candidate.candidateId)
    ),
  };
};
