import { getPostgresTransaction } from '@teable/v2-adapter-db-postgres-shared';
import type { PostgresSqlExecutionDiagnostics } from '@teable/v2-adapter-db-postgres-shared';
import {
  startOperationAttribution,
  ActorId,
  BaseId,
  domainError,
  FieldId,
  hasCode,
  isNotFoundError,
  LinkForeignTableReferenceVisitor,
  NoopSameTxProjectionDispatcher,
  NoopTableSchemaCoordination,
  registerAfterCommit,
  Table,
  TableByIdSpec,
  TableId,
  tableDataSafetyLimitErrors,
  v2CoreTokens,
  RecordsBatchUpdated,
  withoutTransaction,
} from '@teable/v2-core';
import type {
  DomainError,
  Field,
  FieldComputeLastError,
  FieldComputeTarget,
  IExecutionContext,
  IHasher,
  ITableRepository,
  IUnitOfWork,
  ILogger,
  IEventBus,
  ISameTxProjectionDispatcher,
  ITracer,
  ITableSchemaCoordination,
  ITableSchemaCoordinationLease,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import { sql } from 'kysely';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../../di/tokens';
import type { ComputedActivityFieldError } from '../activity/IComputedActivityProjector';
import { toComputedActivityBatch } from '../activity/IComputedActivityProjector';
import {
  hasAllTargetRecordsEdge,
  planTargetFieldIds,
  resolveFieldTargetsFromPlan,
} from '../activity/resolveFieldTargets';
import {
  buildBeforeImageRecordsFromStepChanges,
  mergeBeforeImageRecords,
} from '../ComputedBeforeImageFromChanges';
import { resolveDeferredMatches } from '../ComputedConditionalMatch';
import { collectContinuationFieldIdsFromExecutedSteps } from '../ComputedContinuationFields';
import type { ComputedFieldBackfillService } from '../ComputedFieldBackfillService';
import { computedFieldFingerprint } from '../ComputedFieldFingerprint';
import type {
  ComputedCellLimitRejection,
  ComputedFieldUpdater,
  ComputedUpdateResult,
  StepChangeData,
} from '../ComputedFieldUpdater';
import {
  collapseRecordChangesByRecordId,
  formatComputedCellLimitErrorMessage,
} from '../ComputedFieldUpdater';
import type { ComputedStagePlanSplit } from '../ComputedStagePlanSplitter';
import {
  buildDeferredStagePlan,
  mergeComputedSeedGroups,
  resolveAdaptiveStageBudget,
  shouldClampToOneDependencyLevel,
  splitComputedPlanForStageBudget,
} from '../ComputedStagePlanSplitter';
import type { ComputedStepCost } from '../ComputedStepCost';
import type { ComputedTaskFailureClassification } from '../ComputedTaskFailureClassifier';
import {
  classifyComputedTaskFailure,
  isTableProvisionPendingError,
  normalizeComputedTaskError,
} from '../ComputedTaskFailureClassifier';
import { isComputedUpdateLockUnavailable } from '../ComputedUpdateLock';
import type {
  ComputedSeedGroup,
  ComputedUpdatePlan,
  ComputedUpdatePlanner,
} from '../ComputedUpdatePlanner';
import { splitSeedGroupsForPlan } from '../ComputedUpdatePlanner';
import { createComputedUpdateRun, toRunSpanAttributes } from '../ComputedUpdateRun';
import type { ComputedUpdateRunContext } from '../ComputedUpdateRun';
import { isStructurallyPrunableLinkEdge } from '../ComputedValueGatedPropagation';
import { dispatchComputedSameTxEvents } from '../dispatchComputedSameTxEvents';
import { toErrorLogFields } from '../errorLog';
import type {
  ComputedBeforeImageRecordDto,
  ComputedRealtimeOrchestrationDto,
  ComputedUpdateSeedGroupDto,
  ComputedUpdateOutboxItem,
  ComputedUpdateOutboxTaskInput,
} from '../outbox/ComputedUpdateOutboxPayload';
import {
  buildContinuationPlanHash,
  buildOutboxTaskInput,
  deserializeComputedUpdatePlan,
  normalizeTracePropagationCarrier,
  serializeComputedUpdatePlan,
} from '../outbox/ComputedUpdateOutboxPayload';
import type { ComputedUpdateSeedTaskInput } from '../outbox/ComputedUpdateSeedPayload';
import { buildSeedTaskChunk, deserializeSeedPayload } from '../outbox/ComputedUpdateSeedPayload';
import {
  buildFieldBackfillTaskInput,
  buildSetFieldTriggers,
  mergeStageNotificationTargets,
  takeNextValidBackfillStage,
  type FieldBackfillOutboxTaskInput,
  type FieldBackfillPeriodicRefreshMeta,
  type FieldBackfillStageEntry,
} from '../outbox/FieldBackfillOutboxPayload';
import type {
  AnyOutboxItem,
  ComputedTaskFailureDiagnostics,
  ComputedUpdateOutboxConfig,
  FieldBackfillOutboxItem,
  SeedOutboxItem,
  IComputedUpdateOutbox,
} from '../outbox/IComputedUpdateOutbox';
import { isFieldBackfillOutboxItem, isSeedOutboxItem } from '../outbox/IComputedUpdateOutbox';
import {
  noopComputedUpdatePauseRegistry,
  type IComputedUpdatePauseRegistry,
} from '../pause/IComputedUpdatePauseRegistry';
import {
  noopPeriodicFieldRefreshLifecycleSink,
  type IPeriodicFieldRefreshLifecycleSink,
} from '../PeriodicFieldRefreshLifecycleSink';
import { pushAll } from '../pushAll';

/**
 * Maximum stage depth to prevent cascading update loops.
 * Each time a computed update creates a follow-up task, the stage depth increments.
 * When this limit is reached, no more follow-up tasks are created.
 */
const MAX_STAGE_DEPTH = 50;
// Wakeup-driven cascades chase announced follow-up stages in the same
// invocation; bound the chain length one wakeup may process before handing
// back to the drain loop / later wakeups.
const RUN_TASK_BY_ID_CONTINUATION_BUDGET = 50;
// Soft fairness limit, checked between atomic task transactions only.
const CONTINUATION_TIME_BUDGET_MS = 5000;
// Keep relay chains bounded by both elapsed time and consecutive single-field work.
// A fresh queue claim gets a turn after this many completed single-field tasks.
const SINGLE_FIELD_TASK_FAIRNESS_CAP = 8;
// Batch tuning is local to one worker instance and never changes durable partitions.
const ADAPTIVE_BATCH_TARGET_MS = 250;
const ADAPTIVE_BATCH_GROWTH_FACTOR = 1.25;
const ADAPTIVE_MIN_DIRTY_RECORDS = 2;
const ADAPTIVE_STATE_MAX_ENTRIES = 64;
/**
 * Lock-miss requeues carry no attempt budget (they must not consume retries toward the
 * dead letter), so a task starving on a hot key only surfaces through this warning.
 */
const TASK_REQUEUE_STARVATION_WARN_AGE_MS = 5 * 60 * 1000;
/** Operational-delay warning only; this is not an availability or latency SLO. */
const LONG_CONTINUATION_CHAIN_WARN_ELAPSED_MS = 5 * 60 * 1000;
const TRACE_ORIGIN_RUN_IDS_MAX = 10;
const OWNERSHIP_LOST = 'computed:worker:predecessor_ownership_lost';
const ownershipLost = (): Result<never, DomainError> =>
  err(domainError.conflict({ message: OWNERSHIP_LOST }));

/**
 * Missing physical column (PostgreSQL 42703). Raised when a statement was built
 * from a table snapshot that still listed a field whose column has since been
 * dropped — typically a field deleted while the chunk was in flight.
 */
const isMissingColumnError = (error: DomainError): boolean =>
  hasCode(error, 'db.undefined_column') || /column .+ does not exist/i.test(error.message);

const maxComputedEventLogItems = 10;
const maxComputedEventLogFieldIds = 20;
const maxComputedEventLogRecordIds = 10;

const ASYNC_COMPUTED_EXECUTE_OPTIONS = {
  collectChanges: true,
  lockWait: false,
  isolateOversizedComputedCells: true,
} as const;

const toComputedFieldErrors = (
  rejections: ReadonlyArray<ComputedCellLimitRejection> | undefined,
  fieldErrors?: ReadonlyArray<ComputedActivityFieldError>
): ReadonlyArray<ComputedActivityFieldError> | undefined => {
  if (!rejections?.length) return fieldErrors?.length ? fieldErrors : undefined;
  const byField = new Map<string, FieldComputeLastError>();
  for (const rejection of rejections) {
    if (byField.has(rejection.fieldId)) continue;
    byField.set(rejection.fieldId, {
      code: tableDataSafetyLimitErrors.computedCellValueMaxBytes.code,
      message: formatComputedCellLimitErrorMessage(rejection.attempted, rejection.max),
      context: {
        attempted: rejection.attempted,
        max: rejection.max,
        recordId: rejection.recordId,
        tableId: rejection.tableId,
      },
    });
  }
  for (const entry of fieldErrors ?? []) byField.set(entry.fieldId, entry.error);
  return [...byField.entries()].map(([fieldId, error]) => ({ fieldId, error }));
};

const toRunHistoryPlan = (
  plan: ComputedUpdatePlan,
  costs?: ReadonlyArray<ComputedStepCost>,
  stage: ComputedUpdatePlan = plan
) => {
  const { steps, edges } = serializeComputedUpdatePlan(plan);
  if (!costs) return { steps, edges };
  // Execution can fuse levels or slice a wide plan. Keep the original lineage
  // and attach each actual observation to the logical step that owns that field.
  const byTable = new Map<string, Map<string, ComputedStepCost['cost'][number]>>();
  for (const { tableId, cost } of costs) {
    const fields = byTable.get(tableId) ?? new Map();
    for (const field of cost) fields.set(field.fieldId, field);
    byTable.set(tableId, fields);
  }
  // A split step can contain both deferred and attempted fields. Only an
  // attempted field missing from cost represents a gap in the measurement.
  const attempted =
    stage.steps === plan.steps
      ? undefined
      : new Set(stage.steps.flatMap((step) => step.fieldIds.map((id) => id.toString())));
  return {
    steps: steps.map((step) => {
      const ids = attempted ? step.fieldIds.filter((id) => attempted.has(id)) : step.fieldIds;
      return {
        ...step,
        ...(ids.length < step.fieldIds.length ? { costFieldIds: ids } : {}),
        cost: ids.flatMap((fieldId) => {
          const field = byTable.get(step.tableId)?.get(fieldId);
          return field ? [field] : [];
        }),
      };
    }),
    edges,
  };
};

const settleTerminalCosts = (costs?: ReadonlyArray<ComputedStepCost>): void => {
  for (const step of costs ?? []) for (const field of step.cost) field.requeued = 0;
};

/** Attribute follow-up inputs only where the committed enqueue and the
 * already-returned row evidence prove exact membership for this batch. */
const settleQueuedCosts = (
  result: ComputedUpdateResult,
  task: ComputedUpdateOutboxTaskInput,
  merged: boolean
): void => {
  if (!result.stepCosts?.length) return;
  const measuredTables = new Set(result.stepCosts.map((step) => step.tableId));
  const seedRows = new Map<string, Set<string>>();
  for (const { tableId, recordIds } of task.extraSeedRecords) {
    if (!measuredTables.has(tableId)) continue;
    const rows = seedRows.get(tableId) ?? new Set<string>();
    for (const id of recordIds) rows.add(id);
    seedRows.set(tableId, rows);
  }
  if (task.seedRecordIds.length > 0 && measuredTables.has(task.seedTableId)) {
    const rows = seedRows.get(task.seedTableId) ?? new Set<string>();
    for (const id of task.seedRecordIds) rows.add(id);
    seedRows.set(task.seedTableId, rows);
  }
  const returned = new Map<string, { observed: number; matching: number }>();
  for (const { tableId, recordChanges } of result.changesByStep) {
    // Full-table or merged inputs do not have exact incremental membership.
    const seeds = seedRows.get(tableId);
    if (!seeds?.size || task.seedAllTableIds?.includes(tableId) || merged) continue;
    for (const { recordId, changes } of recordChanges) {
      const matches = seeds.has(recordId);
      for (const { fieldId } of changes) {
        const counts = returned.get(fieldId) ?? { observed: 0, matching: 0 };
        counts.observed++;
        if (matches) counts.matching++;
        returned.set(fieldId, counts);
      }
    }
  }
  for (const { tableId, cost } of result.stepCosts) {
    const seeds = seedRows.get(tableId);
    for (const field of cost) {
      if (field.computed === 0 || (!seeds?.size && !task.seedAllTableIds?.includes(tableId))) {
        field.requeued = 0;
        continue;
      }
      const counts = returned.get(field.fieldId);
      if (counts && (counts.observed === field.computed || counts.matching === seeds?.size)) {
        field.requeued = counts.matching;
      }
    }
  }
};

/** Failed definitions cannot become fresh merely because a later stage was queued. */
const withoutFailedComputedFields = (
  plan: ComputedUpdatePlan,
  result: ComputedUpdateResult
): ComputedUpdatePlan => {
  if (!result.fieldErrors?.length) return plan;
  const failures = new Map(result.fieldErrors.map((entry) => [entry.fieldId, entry]));
  const dependencies = new Map<string, Set<string>>();
  const fieldTables = new Map<string, string>();
  for (const edge of plan.edges) {
    // Legacy provenance cannot prove field-level isolation; retain failure for the target step.
    const targets =
      edge.propagationTargetFieldIds ??
      plan.steps
        .filter((step) => step.tableId.equals(edge.toTableId))
        .flatMap((step) => step.fieldIds);
    for (const source of edge.propagationSourceFieldIds ?? [edge.fromFieldId]) {
      const dependents = dependencies.get(source.toString()) ?? new Set<string>();
      for (const target of targets.length ? targets : [edge.toFieldId]) {
        fieldTables.set(target.toString(), edge.toTableId.toString());
        dependents.add(target.toString());
      }
      dependencies.set(source.toString(), dependents);
    }
  }
  const pending = [...failures.keys()];
  while (pending.length > 0) {
    const source = pending.pop()!;
    for (const fieldId of dependencies.get(source) ?? []) {
      if (failures.has(fieldId)) continue;
      failures.set(fieldId, {
        fieldId,
        error: {
          code: 'computed.update_failed',
          message: 'Computed results have not been updated because a dependency failed',
          context: {
            failedFieldId: source,
            tableId: fieldTables.get(fieldId),
            baseId: plan.baseId.toString(),
          },
        },
      });
      pending.push(fieldId);
    }
  }
  result.fieldErrors = [...failures.values()];
  const retainSteps = (steps: ComputedUpdatePlan['steps']) =>
    steps
      .map((step) => ({
        ...step,
        fieldIds: step.fieldIds.filter((id) => !failures.has(id.toString())),
      }))
      .filter((step) => step.fieldIds.length > 0);
  return {
    ...plan,
    terminalFieldErrors: result.fieldErrors,
    steps: retainSteps(plan.steps),
    edges: plan.edges.filter(
      (edge) =>
        !(edge.propagationSourceFieldIds ?? [edge.fromFieldId]).some((id) =>
          failures.has(id.toString())
        ) &&
        !(edge.propagationTargetFieldIds ?? [edge.toFieldId]).some((id) =>
          failures.has(id.toString())
        )
    ),
    sameTableBatches: plan.sameTableBatches
      .map((batch) => ({ ...batch, steps: retainSteps(batch.steps) }))
      .filter((batch) => batch.steps.length > 0),
  };
};

const sourceFieldIdsOf = (task: AnyOutboxItem): ReadonlyArray<string> | undefined => {
  if (isSeedOutboxItem(task)) {
    return task.changedFieldIds.length ? task.changedFieldIds : undefined;
  }
  if ('sourceFieldIds' in task && task.sourceFieldIds?.length) {
    return task.sourceFieldIds;
  }
  return undefined;
};

const buildFailureDiagnostics = (
  task: AnyOutboxItem,
  error: DomainError,
  failure: ComputedTaskFailureClassification,
  phase: string
): ComputedTaskFailureDiagnostics => {
  const execution = error.details?.postgresSql as PostgresSqlExecutionDiagnostics | undefined;
  const details = error.details
    ? Object.fromEntries(Object.entries(error.details).filter(([key]) => key !== 'postgresSql'))
    : undefined;
  return {
    version: 1,
    failure: {
      code: error.code,
      kind: failure.failureKind,
      reason: failure.failureReason,
      retryable: failure.retryable,
      directDeadLetter: !failure.retryable,
      phase,
      ...(details && Object.keys(details).length > 0 ? { details } : {}),
    },
    task: {
      kind: isFieldBackfillOutboxItem(task)
        ? 'field-backfill'
        : isSeedOutboxItem(task)
          ? 'seed'
          : 'computed',
      runId: task.runId,
      stageDepth: task.stageDepth ?? 0,
      ...(task.predecessorTaskId ? { predecessorTaskId: task.predecessorTaskId } : {}),
      ...(task.sourceChangedAt
        ? {
            sourceChangedAt: task.sourceChangedAt.toISOString(),
            sourceToFailureElapsedMs: Math.max(0, Date.now() - task.sourceChangedAt.getTime()),
          }
        : {}),
    },
    ...(execution ? { execution } : {}),
  };
};

type SeedRecordChunk = {
  seedRecordIds: string[];
  extraSeedRecords: ComputedUpdateSeedGroupDto[];
};

/**
 * A follow-up task announced by a finished task. When the enqueue transaction
 * relay-claimed the continuation, `claimed` carries the ready-to-process item
 * and the queue loop skips the separate claimById round trip.
 */
type ContinuationRef = {
  taskId: string;
  claimed?: AnyOutboxItem;
};

export type ComputationTransactionOutcome<T> =
  | { status: 'completed'; result: Result<T, DomainError> }
  | { status: 'cancelled'; error: Error };

export type ComputedTaskExecutionCancellation = {
  readonly signal: AbortSignal;
  runTransaction<T>(
    work: () => Promise<Result<T, DomainError>>
  ): Promise<ComputationTransactionOutcome<T>>;
};

type TaskFailureOptions = {
  forceDeadLetter?: boolean;
  failure?: ComputedTaskFailureClassification;
  diagnostics?: ComputedTaskFailureDiagnostics;
  remainingTargets?: ReadonlyArray<FieldComputeTarget>;
};

type LoadTaskTableResult =
  | {
      status: 'loaded';
      table: Table;
    }
  | {
      status: 'blocked';
    }
  | {
      status: 'completed';
    };

const countSeedRecordDtos = (
  seedRecordIds: ReadonlyArray<string>,
  extraSeedRecords: ReadonlyArray<ComputedUpdateSeedGroupDto>
): number =>
  seedRecordIds.length + extraSeedRecords.reduce((sum, group) => sum + group.recordIds.length, 0);

const splitSeedRecordDtos = (params: {
  seedTableId: string;
  seedRecordIds: ReadonlyArray<string>;
  extraSeedRecords: ReadonlyArray<ComputedUpdateSeedGroupDto>;
  maxSeedRecordsPerTask: number;
}): SeedRecordChunk[] => {
  const maxSeedRecordsPerTask = Math.max(1, Math.trunc(params.maxSeedRecordsPerTask));
  const totalSeedRecords = countSeedRecordDtos(params.seedRecordIds, params.extraSeedRecords);
  if (totalSeedRecords <= maxSeedRecordsPerTask) return [];

  const chunks: SeedRecordChunk[] = [];
  let current: SeedRecordChunk = { seedRecordIds: [], extraSeedRecords: [] };
  let currentCount = 0;

  const pushCurrent = () => {
    if (currentCount === 0) return;
    chunks.push(current);
    current = { seedRecordIds: [], extraSeedRecords: [] };
    currentCount = 0;
  };

  const appendRecords = (tableId: string, recordIds: ReadonlyArray<string>) => {
    for (const recordId of recordIds) {
      if (currentCount >= maxSeedRecordsPerTask) {
        pushCurrent();
      }

      if (tableId === params.seedTableId) {
        current.seedRecordIds.push(recordId);
      } else {
        let group = current.extraSeedRecords.find((entry) => entry.tableId === tableId);
        if (!group) {
          group = { tableId, recordIds: [] };
          current.extraSeedRecords.push(group);
        }
        group.recordIds.push(recordId);
      }
      currentCount += 1;
    }
  };

  appendRecords(params.seedTableId, params.seedRecordIds);
  for (const group of params.extraSeedRecords) {
    appendRecords(group.tableId, group.recordIds);
  }
  pushCurrent();

  return chunks;
};

const withChunkedPlanHash = (planHash: string, chunkIndex: number, chunkCount: number): string =>
  `${planHash}:chunk:${chunkIndex + 1}/${chunkCount}`;

const filterBeforeImageRecords = (
  beforeImageRecords: ReadonlyArray<ComputedBeforeImageRecordDto> | undefined,
  seedRecordIds: ReadonlyArray<string>
): ComputedBeforeImageRecordDto[] => {
  if (!beforeImageRecords || beforeImageRecords.length === 0 || seedRecordIds.length === 0) {
    return [];
  }
  const seedRecordIdSet = new Set(seedRecordIds);
  return beforeImageRecords.filter((record) => seedRecordIdSet.has(record.recordId));
};

/**
 * Bound how many child tasks fanout-aware seed split may create. Large seed batches
 * (hundreds of ids) already amortize work per task; exploding them into tiny chunks
 * overwhelms outbox drain loops (e2e + workers) without improving parallelism much.
 */
const MAX_FANOUT_CHUNKS = 16;

/**
 * Chunk children carry the chunk ordinal in their plan hash (see
 * `withChunkedPlanHash`). Continuations recompute the hash from their plan, so
 * the marker covers the chunk child itself; a descendant that continues into a
 * later stage only stays unsplit through the (larger) bound below.
 */
const CHUNKED_PLAN_HASH_MARKER = /:chunk:\d+\/\d+/;

/**
 * Effective seed cap for a claimed computed task.
 *
 * - Hard cap: maxSeedRecordsPerTask (existing behavior).
 * - Fanout path: when dirtyStats predicts a large cascade, the plan has no
 *   allTargetRecords edges, and the seed set is still small enough to stay within
 *   MAX_FANOUT_CHUNKS, use fanoutSeedSplitMaxSeeds so small seed sets still split
 *   into parallel chunk planHashes. Never fanout-split allTarget plans — each
 *   child would still full-host-dirty and multiply work.
 */
export const resolveEffectiveMaxSeedRecordsPerTask = (
  task: Pick<
    ComputedUpdateOutboxItem,
    'edges' | 'dirtyStats' | 'seedRecordIds' | 'extraSeedRecords' | 'planHash'
  > &
    Partial<Pick<ComputedUpdateOutboxItem, 'predecessorTaskId' | 'stageDepth' | 'orchestration'>>,
  config: Pick<
    ComputedUpdateOutboxConfig,
    | 'maxSeedRecordsPerTask'
    | 'fanoutDirtyRecordsThreshold'
    | 'fanoutSeedSplitMaxSeeds'
    | 'maxConcurrentProcessingPerSeedTable'
  >
): number => {
  const hardCap = Math.max(1, config.maxSeedRecordsPerTask);
  const fanoutThreshold = config.fanoutDirtyRecordsThreshold;
  if (fanoutThreshold <= 0) return hardCap;

  // Splitting is one-shot at the async chain root: neither a chunk child nor
  // any stage/chunk continuation may re-split across later stages. Do not key
  // this off `orchestration.scope === 'chunk'`, because host chunked writes
  // stamp that metadata on root outbox tasks too.
  if (
    Boolean(task.predecessorTaskId) ||
    (task.stageDepth ?? 0) > 0 ||
    (task.planHash !== undefined &&
      (CHUNKED_PLAN_HASH_MARKER.test(task.planHash) ||
        (task.planHash.includes(':run:') && task.planHash.includes(':from:'))))
  ) {
    return hardCap;
  }

  const hasAllTargetEdge = task.edges.some((edge) => edge.propagationMode === 'allTargetRecords');
  if (hasAllTargetEdge) return hardCap;

  const totalDirty = (task.dirtyStats ?? []).reduce(
    (sum, row) => sum + Math.max(0, Number(row.recordCount) || 0),
    0
  );
  if (totalDirty < fanoutThreshold) return hardCap;

  const seedCount = countSeedRecordDtos(task.seedRecordIds, task.extraSeedRecords);
  if (seedCount < 2) return hardCap;

  const fanoutCap = Math.max(1, config.fanoutSeedSplitMaxSeeds);
  // A seed set large enough to be efficient unsplit stays unsplit: this change
  // only bounds how far a small seed set is chopped.
  if (seedCount > fanoutCap * MAX_FANOUT_CHUNKS) return hardCap;
  // Children share a seed table, so only its processing cap adds parallelism.
  const parallelChunks = Math.max(
    1,
    Math.min(MAX_FANOUT_CHUNKS, Math.trunc(config.maxConcurrentProcessingPerSeedTable) || 1)
  );
  if (parallelChunks === 1) return hardCap;
  const effectiveCap = Math.max(fanoutCap, Math.ceil(seedCount / parallelChunks));

  return Math.min(hardCap, effectiveCap);
};

const SMALL_HOST_TASK_LIMIT = 16;

export const shouldWaitForSmallHostTask = (
  _task: Pick<
    ComputedUpdateOutboxItem,
    'changeType' | 'seedRecordIds' | 'seedAllTableIds' | 'dirtyStats'
  >
): boolean => {
  // Outbox workers must try-lock. A blocking wait deadlocks when the holder is
  // another open transaction (computed-outbox-recovery lock contention).
  return false;
};

// A full scan of a leaf lookup cannot discover another generation through its
// own output. The original source head still drives the scan until it finishes.
const isTerminalSelfLookupStage = (plan: ComputedUpdatePlan): boolean => {
  if (plan.changeType !== 'update' || plan.steps.length !== 1 || plan.edges.length !== 1) {
    return false;
  }
  const [step] = plan.steps;
  const [edge] = plan.edges;
  return (
    edge.terminalSelfLookup === true &&
    edge.propagationMode === 'allTargetRecords' &&
    edge.allTargetRecordsReasons?.length === 1 &&
    edge.allTargetRecordsReasons[0] === 'conditional_filter_field_recomputed' &&
    !edge.linkFieldId &&
    edge.restrictDirtySourceRecordIds === undefined &&
    edge.fromTableId.equals(step.tableId) &&
    edge.toTableId.equals(step.tableId) &&
    step.fieldIds.length === 1 &&
    step.fieldIds[0].equals(edge.toFieldId) &&
    edge.propagationTargetFieldIds?.length === 1 &&
    edge.propagationTargetFieldIds[0].equals(edge.toFieldId) &&
    !!edge.propagationSourceFieldIds?.length &&
    !edge.propagationSourceFieldIds.some((id) => id.equals(edge.toFieldId))
  );
};

const isTableSelfReachable = (
  targetTableKey: string | undefined,
  edges: ReadonlyArray<{ fromTableId: { toString(): string }; toTableId: { toString(): string } }>
): boolean => {
  if (!targetTableKey) return false;
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const fromKey = edge.fromTableId.toString();
    const toKey = edge.toTableId.toString();
    let targets = adjacency.get(fromKey);
    if (!targets) {
      targets = [];
      adjacency.set(fromKey, targets);
    }
    targets.push(toKey);
  }
  const visited = new Set<string>();
  const queue = [...(adjacency.get(targetTableKey) ?? [])];
  for (let index = 0; index < queue.length; index += 1) {
    const next = queue[index]!;
    if (next === targetTableKey) return true;
    if (visited.has(next)) continue;
    visited.add(next);
    const outgoing = adjacency.get(next);
    if (outgoing) queue.push(...outgoing);
  }
  return false;
};

export const shouldSkipOneLevelClamp = (
  plan: Pick<
    ComputedUpdatePlan,
    'changeType' | 'seedAllTableIds' | 'seedTableId' | 'steps' | 'edges'
  >,
  dirtyRecordEstimate: number
): boolean => {
  if (plan.changeType === 'delete') return false;
  if ((plan.seedAllTableIds?.length ?? 0) > 0) return false;
  if (dirtyRecordEstimate <= 0 || dirtyRecordEstimate > SMALL_HOST_TASK_LIMIT) return false;
  if (plan.steps.length === 0) return false;
  const hostTableId = plan.seedTableId.toString();
  if (plan.steps.some((step) => step.tableId.toString() !== hostTableId)) return false;
  // Same-table is not enough: conditional rollup/lookup and link traversal
  // still write other rows. Only a same-record formula chain (no cross-record
  // edges) can share one transaction across levels.
  return !plan.edges.some(
    (edge) =>
      edge.propagationMode === 'linkTraversal' ||
      edge.propagationMode === 'allTargetRecords' ||
      edge.propagationMode === 'conditionalFiltered'
  );
};

/**
 * A chunk's dirty prediction: the parent's per-table stats scaled by the
 * chunk's seed share, falling back to bare seed counts when the parent has no
 * stats. Resetting to seed counts unconditionally (the previous behavior)
 * destroyed the fanout estimate, letting split children of a high-fanout
 * import pass small-insert volume gates the parent correctly failed.
 */
const scaleChunkDirtyStats = (
  task: Pick<ComputedUpdateOutboxItem, 'seedTableId' | 'dirtyStats'>,
  chunk: SeedRecordChunk,
  totalSeedCount: number
): Array<{ tableId: string; recordCount: number }> => {
  const chunkSeedCount = countSeedRecordDtos(chunk.seedRecordIds, chunk.extraSeedRecords);
  const parentStats = (task.dirtyStats ?? []).filter(
    (row) => Math.max(0, Number(row.recordCount) || 0) > 0
  );
  if (parentStats.length === 0 || totalSeedCount <= 0) {
    return [
      ...(chunk.seedRecordIds.length > 0
        ? [{ tableId: task.seedTableId, recordCount: chunk.seedRecordIds.length }]
        : []),
      ...chunk.extraSeedRecords.map((group) => ({
        tableId: group.tableId,
        recordCount: group.recordIds.length,
      })),
    ];
  }
  return parentStats.map((row) => ({
    tableId: row.tableId,
    recordCount: Math.max(
      1,
      Math.ceil((Math.max(0, Number(row.recordCount) || 0) * chunkSeedCount) / totalSeedCount)
    ),
  }));
};

export const splitComputedTaskForSeedRecordLimit = (
  task: ComputedUpdateOutboxItem,
  maxSeedRecordsPerTask: number
): ComputedUpdateOutboxTaskInput[] => {
  if (task.seedAllTableIds && task.seedAllTableIds.length > 0) return [];

  const chunks = splitSeedRecordDtos({
    seedTableId: task.seedTableId,
    seedRecordIds: task.seedRecordIds,
    extraSeedRecords: task.extraSeedRecords,
    maxSeedRecordsPerTask,
  });
  if (chunks.length <= 1) return [];

  const totalSeedCount = countSeedRecordDtos(task.seedRecordIds, task.extraSeedRecords);
  return chunks.map((chunk, index) => ({
    baseId: task.baseId,
    seedTableId: task.seedTableId,
    seedRecordIds: chunk.seedRecordIds,
    extraSeedRecords: chunk.extraSeedRecords,
    beforeImageRecords: filterBeforeImageRecords(task.beforeImageRecords, chunk.seedRecordIds),
    steps: task.steps,
    sameTableBatches: task.sameTableBatches,
    edges: task.edges,
    estimatedComplexity: Math.max(1, Math.ceil(task.estimatedComplexity / chunks.length)),
    changeType: task.changeType,
    runId: task.runId,
    traceparent: task.traceparent,
    tracestate: task.tracestate,
    originRunIds: task.originRunIds,
    runTotalSteps: task.runTotalSteps,
    runCompletedStepsBefore: task.runCompletedStepsBefore,
    stageDepth: task.stageDepth,
    sourceChangedAt: task.sourceChangedAt ?? undefined,
    predecessorTaskId: task.id,
    orchestration: chunkOrchestration(task.orchestration, index, chunks.length),
    planHash: withChunkedPlanHash(task.planHash, index, chunks.length),
    dirtyStats: scaleChunkDirtyStats(task, chunk, totalSeedCount),
    affectedTableIds: task.affectedTableIds,
    affectedFieldIds: task.affectedFieldIds,
    syncMaxLevel: task.syncMaxLevel,
    seedAllCursors: task.seedAllCursors,
  }));
};

export const splitSeedTaskForSeedRecordLimit = (
  task: SeedOutboxItem,
  maxSeedRecordsPerTask: number
): ComputedUpdateSeedTaskInput[] => {
  const chunks = splitSeedRecordDtos({
    seedTableId: task.seedTableId,
    seedRecordIds: task.seedRecordIds,
    extraSeedRecords: task.extraSeedRecords,
    maxSeedRecordsPerTask,
  });
  if (chunks.length <= 1) return [];

  return chunks.map((chunk, index) => buildSeedTaskChunk(task, chunk, index, chunks.length));
};

const chunkOrchestration = (
  orchestration: ComputedRealtimeOrchestrationDto | undefined,
  chunkIndex: number,
  chunkCount: number
): ComputedRealtimeOrchestrationDto | undefined => {
  if (!orchestration) return undefined;
  return {
    ...orchestration,
    totalChunkCount: Math.max(orchestration.totalChunkCount, chunkCount),
    chunkIndex,
    scope: 'chunk',
  };
};

export type ComputedTaskSettlementObservation = {
  taskKind: 'computed' | 'seed' | 'field-backfill';
  sourceToSettlementMs: number;
  continued: boolean;
};

export type RecordComputedTaskSettlement = (observation: ComputedTaskSettlementObservation) => void;

export type ComputedUpdateWorkerParams = {
  workerId: string;
  limit: number;
  actorId?: ActorId;
  tracer?: ITracer;
  /** Request ID for ShareDB src matching (propagated from original request) */
  requestId?: string;
  /** Override preparation-page cap for brokerless outbox draining. */
  maxPreparationPages?: number;
  /** Cancels computation transactions while leaving claim cleanup outside the scope. */
  cancellation?: ComputedTaskExecutionCancellation;
  recordTaskSettlement?: RecordComputedTaskSettlement;
};

export type ComputedUpdateWorkerRunTaskByIdParams = {
  taskId: string;
  workerId: string;
  actorId?: ActorId;
  tracer?: ITracer;
  requestId?: string;
  allowProcessingTakeover?: boolean;
  /** Require a fresh broker admission for each durable successor. */
  yieldAfterTask?: boolean;
  /** Observe a true miss on the requested task, excluding successful preparation pages. */
  onEmptyClaim?: () => void;
  /** Cancels computation transactions while leaving claim cleanup outside the scope. */
  cancellation?: ComputedTaskExecutionCancellation;
  recordTaskSettlement?: RecordComputedTaskSettlement;
};

class ClaimedTaskLeaseManager {
  private readonly taskOwners = new Map<string, string>();
  private readonly lostTaskIds = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private heartbeatPromise: Promise<void> | null = null;

  constructor(
    tasks: ReadonlyArray<AnyOutboxItem>,
    private readonly outbox: IComputedUpdateOutbox,
    private readonly logger: ILogger,
    private readonly heartbeatIntervalMs: number
  ) {
    for (const task of tasks) {
      if (task.lockedBy) {
        this.taskOwners.set(task.id, task.lockedBy);
      }
    }
  }

  start(): void {
    if (this.taskOwners.size === 0 || this.heartbeatIntervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.heartbeat();
    }, this.heartbeatIntervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.heartbeatPromise) {
      await this.heartbeatPromise;
    }
  }

  /** Track a continuation task claimed after the manager started. */
  addTask(task: AnyOutboxItem): void {
    if (task.lockedBy) {
      this.taskOwners.set(task.id, task.lockedBy);
      this.start();
    }
  }

  releaseTask(taskId: string): void {
    this.taskOwners.delete(taskId);
    this.lostTaskIds.delete(taskId);
    if (this.taskOwners.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async ensureTaskActive(taskId: string): Promise<boolean> {
    if (this.lostTaskIds.has(taskId)) return false;
    const leaseOwner = this.taskOwners.get(taskId);
    if (!leaseOwner) return true;

    await this.heartbeat([taskId]);
    return !this.lostTaskIds.has(taskId);
  }

  private async heartbeat(taskIds?: string[]): Promise<void> {
    if (this.taskOwners.size === 0) return;
    if (this.heartbeatPromise) {
      await this.heartbeatPromise;
      if (!taskIds) return;
    }

    this.heartbeatPromise = this.runHeartbeat(taskIds).finally(() => {
      this.heartbeatPromise = null;
    });
    await this.heartbeatPromise;
  }

  private async runHeartbeat(taskIds?: string[]): Promise<void> {
    const groupedTaskIds = this.groupTaskIds(taskIds);
    if (groupedTaskIds.size === 0) return;

    for (const [leaseOwner, ids] of groupedTaskIds) {
      const renewResult = await this.outbox.renewLease({
        taskIds: ids,
        leaseOwner,
      });

      if (renewResult.isErr()) {
        this.logger.warn('computed:worker:lease_renew_failed', {
          leaseOwner,
          taskIds: ids,
          error: renewResult.error.message,
        });
        continue;
      }

      const renewedIds = new Set(renewResult.value);
      const lostIds = ids.filter((id) => !renewedIds.has(id));
      if (lostIds.length === 0) continue;

      for (const lostId of lostIds) {
        this.taskOwners.delete(lostId);
        this.lostTaskIds.add(lostId);
      }

      this.logger.warn('computed:worker:lease_lost', {
        leaseOwner,
        taskIds: lostIds,
      });
    }
  }

  private groupTaskIds(taskIds?: string[]): Map<string, string[]> {
    const grouped = new Map<string, string[]>();
    const ids = taskIds ?? [...this.taskOwners.keys()];

    for (const taskId of ids) {
      const leaseOwner = this.taskOwners.get(taskId);
      if (!leaseOwner) continue;
      const group = grouped.get(leaseOwner) ?? [];
      group.push(taskId);
      grouped.set(leaseOwner, group);
    }

    return grouped;
  }
}

const mergeSeedAllTableIdLists = (
  base: ReadonlyArray<TableId>,
  extraTableIdStrings: ReadonlyArray<string>
): TableId[] => {
  const merged = new Map<string, TableId>(base.map((tableId) => [tableId.toString(), tableId]));
  for (const tableIdString of extraTableIdStrings) {
    if (merged.has(tableIdString)) continue;
    const created = TableId.create(tableIdString);
    if (created.isOk()) merged.set(tableIdString, created.value);
  }
  return [...merged.values()];
};

/**
 * Background worker that processes computed update outbox tasks.
 *
 * Example
 * ```typescript
 * const processed = await worker.runOnce({ workerId: 'worker-1', limit: 10 });
 * ```
 */
/** Exact source provenance is required before narrowing deferred link sources. */
export const deferredValueFrontierFields = (
  deferred: NonNullable<ComputedStagePlanSplit['deferred']>
): Array<{ tableId: string; fieldIds: string[] }> => {
  const sourceTables = [...new Set(deferred.edges.map((edge) => edge.fromTableId.toString()))];
  return sourceTables.flatMap((tableId) => {
    // Same-table deferred work can still read the original X in A=ROUND(X),
    // B=A+X. Its record inputs must never be gated only by A's output.
    if (deferred.steps.some((step) => step.tableId.toString() === tableId)) return [];
    const edges = deferred.edges.filter((edge) => edge.fromTableId.toString() === tableId);
    if (edges.some((edge) => !isStructurallyPrunableLinkEdge(edge))) return [];
    return [
      {
        tableId,
        fieldIds: [
          ...new Set(edges.flatMap((edge) => edge.propagationSourceFieldIds!.map(String))),
        ],
      },
    ];
  });
};

/** Only source tables whose scheduled outputs can gate a proven deferred edge. */
export const stageValueFrontierTableIds = (split: {
  deferred: ComputedStagePlanSplit['deferred'];
  stagePlan: Pick<ComputedUpdatePlan, 'steps'>;
}): string[] =>
  split.deferred
    ? deferredValueFrontierFields(split.deferred)
        .filter((source) =>
          source.fieldIds.every((fieldId) =>
            split.stagePlan.steps.some(
              (step) =>
                step.tableId.toString() === source.tableId &&
                step.fieldIds.some((id) => id.toString() === fieldId)
            )
          )
        )
        .map((source) => source.tableId)
    : [];

@injectable()
export class ComputedUpdateWorker {
  private nextValueFrontierMaintenanceAt = 0;
  private valueFrontierMaintenanceCursor = '';
  private readonly fieldBackfillBatchSizes = new Map<string, number>();
  private readonly fullScanDirtyBudgets = new Map<string, number>();
  constructor(
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutbox)
    private readonly outbox: IComputedUpdateOutbox,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutboxConfig)
    private readonly outboxConfig: ComputedUpdateOutboxConfig,
    @inject(v2RecordRepositoryPostgresTokens.computedFieldUpdater)
    private readonly updater: ComputedFieldUpdater,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePlanner)
    private readonly planner: ComputedUpdatePlanner,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: IUnitOfWork,
    @inject(v2CoreTokens.logger)
    private readonly logger: ILogger,
    @inject(v2CoreTokens.hasher)
    private readonly hasher: IHasher,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository,
    @inject(v2RecordRepositoryPostgresTokens.computedFieldBackfillService)
    private readonly backfillService: ComputedFieldBackfillService,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: IEventBus,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination(),
    @inject(v2CoreTokens.sameTxProjectionDispatcher)
    private readonly sameTxProjectionDispatcher: ISameTxProjectionDispatcher = new NoopSameTxProjectionDispatcher(),
    @inject(v2RecordRepositoryPostgresTokens.periodicFieldRefreshLifecycleSink)
    private readonly periodicRefreshLifecycleSink: IPeriodicFieldRefreshLifecycleSink = noopPeriodicFieldRefreshLifecycleSink,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePauseRegistry)
    private readonly pauseRegistry: IComputedUpdatePauseRegistry = noopComputedUpdatePauseRegistry
  ) {}

  private readAdaptiveBatchSize(
    values: Map<string, number>,
    key: string,
    configured: number
  ): number {
    const existing = values.get(key);
    if (existing === undefined) return configured;
    values.delete(key);
    values.set(key, existing);
    return existing;
  }

  private recordAdaptiveBatchSize(
    values: Map<string, number>,
    key: string,
    configured: number,
    current: number,
    elapsedMs: number
  ): void {
    let next = current;
    if (elapsedMs > ADAPTIVE_BATCH_TARGET_MS) {
      next = Math.max(
        ADAPTIVE_MIN_DIRTY_RECORDS,
        Math.floor((current * ADAPTIVE_BATCH_TARGET_MS) / elapsedMs)
      );
    } else if (elapsedMs <= ADAPTIVE_BATCH_TARGET_MS / 2) {
      next = Math.min(configured, Math.ceil(current * ADAPTIVE_BATCH_GROWTH_FACTOR));
    }
    values.delete(key);
    if (next === configured) return;
    values.set(key, next);
    if (values.size > ADAPTIVE_STATE_MAX_ENTRIES) {
      values.delete(values.keys().next().value!);
    }
  }

  private isRegularFullScanPlan(plan: ComputedUpdatePlan): boolean {
    return (
      hasAllTargetRecordsEdge(plan.edges) ||
      (plan.seedAllTableIds?.length ?? 0) > 0 ||
      (plan.changeType === 'update' &&
        plan.seedRecordIds.length === 0 &&
        plan.extraSeedRecords.length === 0)
    );
  }

  private isSingleFieldFullScanTask(task: AnyOutboxItem): boolean {
    if (isFieldBackfillOutboxItem(task)) return !!task.cursor && task.fieldIds.length === 1;
    if (isSeedOutboxItem(task)) return false;
    return (
      task.steps.length === 1 &&
      task.steps[0]!.fieldIds.length === 1 &&
      (task.edges.some((edge) => edge.propagationMode === 'allTargetRecords') ||
        (task.seedAllTableIds?.length ?? 0) > 0 ||
        (task.changeType === 'update' &&
          task.seedRecordIds.length === 0 &&
          task.extraSeedRecords.length === 0))
    );
  }

  private async releaseTasksForHandoff(
    tasks: ReadonlyArray<AnyOutboxItem>,
    context: IExecutionContext,
    reason: string,
    leaseManager: ClaimedTaskLeaseManager
  ): Promise<void> {
    for (const task of tasks) {
      await this.releaseClaimedTaskForHandoff(task, context, reason);
      leaseManager.releaseTask(task.id);
    }
  }

  private async maintainValueFrontier(context: IExecutionContext): Promise<void> {
    if (Date.now() < this.nextValueFrontierMaintenanceAt) return;
    this.nextValueFrontierMaintenanceAt = Date.now() + 60_000;
    const result = await this.updater.cleanupValueFrontierOrphans(
      context,
      this.valueFrontierMaintenanceCursor
    );
    if (result.isOk()) this.valueFrontierMaintenanceCursor = result.value.afterScope;
    else
      this.logger.warn('computed:value_frontier:cleanup_failed', { message: result.error.message });
  }

  async runOnce(params: ComputedUpdateWorkerParams): Promise<Result<number, DomainError>> {
    const span = params.tracer?.startSpan('teable.worker.runOnce', {
      'worker.id': params.workerId,
      'worker.limit': params.limit,
    });

    const executeRunOnce = async (): Promise<Result<number, DomainError>> => {
      return safeTry<number, DomainError>(
        async function* (this: ComputedUpdateWorker) {
          const actorIdResult = params.actorId ? ok(params.actorId) : ActorId.create('system');
          if (actorIdResult.isErr()) return err(actorIdResult.error);

          const baseContext: IExecutionContext = {
            actorId: actorIdResult.value,
            operationAttribution: startOperationAttribution(),
            tracer: params.tracer,
            requestId: params.requestId,
          };

          await this.maintainValueFrontier(baseContext);

          const claimed = yield* await this.outbox.claimBatch(
            {
              workerId: params.workerId,
              limit: params.limit,
              ...(params.maxPreparationPages !== undefined
                ? { maxPreparationPages: params.maxPreparationPages }
                : {}),
            },
            baseContext
          );

          if (claimed.length === 0) return ok(0);

          this.logger.debug('computed:worker:runOnce:start', {
            claimedTasks: claimed.length,
            taskTypes: claimed.map((t) =>
              isFieldBackfillOutboxItem(t) ? 'backfill' : isSeedOutboxItem(t) ? 'seed' : 'computed'
            ),
          });

          const leaseManager = this.createLeaseManager(claimed);
          leaseManager.start();

          const outcome = await this.processTaskQueue({
            initialTasks: claimed,
            leaseManager,
            workerId: params.workerId,
            actorId: actorIdResult.value,
            tracer: params.tracer,
            requestId: params.requestId,
            cancellation: params.cancellation,
            recordTaskSettlement: params.recordTaskSettlement,
            baseContext,
            continuationBudget: Math.max(params.limit, claimed.length),
          });

          span?.setAttribute('worker.processedCount', outcome.processed);
          return ok(outcome.processed);
        }.bind(this)
      );
    };

    try {
      if (span && params.tracer) {
        return await params.tracer.withSpan(span, executeRunOnce);
      }
      return await executeRunOnce();
    } finally {
      span?.end();
    }
  }

  async runTaskById(
    params: ComputedUpdateWorkerRunTaskByIdParams
  ): Promise<Result<boolean, DomainError>> {
    const span = params.tracer?.startSpan('teable.worker.runTaskById', {
      'worker.id': params.workerId,
      'outbox.taskId': params.taskId,
    });

    const executeRunTaskById = async (): Promise<Result<boolean, DomainError>> => {
      return safeTry<boolean, DomainError>(
        async function* (this: ComputedUpdateWorker) {
          const actorIdResult = params.actorId ? ok(params.actorId) : ActorId.create('system');
          if (actorIdResult.isErr()) return err(actorIdResult.error);

          const context: IExecutionContext = {
            actorId: actorIdResult.value,
            operationAttribution: startOperationAttribution(),
            tracer: params.tracer,
            requestId: params.requestId,
          };

          await this.maintainValueFrontier(context);
          const claimed = yield* await this.outbox.claimById(
            {
              taskId: params.taskId,
              workerId: params.workerId,
              allowProcessingTakeover: params.allowProcessingTakeover ?? false,
              yieldAfterPreparation: params.yieldAfterTask,
              onEmptyClaim: params.onEmptyClaim,
            },
            context
          );

          span?.setAttribute('outbox.taskClaimed', claimed != null);
          if (!claimed) return ok(false);

          const taskKind = isFieldBackfillOutboxItem(claimed)
            ? 'field-backfill'
            : isSeedOutboxItem(claimed)
              ? 'seed'
              : 'computed';
          span?.setAttributes({
            'outbox.baseId': claimed.baseId,
            'outbox.taskKind': taskKind,
            'outbox.taskAgeMs': Math.max(0, Date.now() - claimed.createdAt.getTime()),
            'outbox.attempts': claimed.attempts,
          });

          if (!isFieldBackfillOutboxItem(claimed)) {
            span?.setAttribute('outbox.seedTableId', claimed.seedTableId);
          }

          if (!isFieldBackfillOutboxItem(claimed) && !isSeedOutboxItem(claimed)) {
            span?.setAttributes({
              ...toRunSpanAttributes({
                runId: claimed.runId,
                originRunIds: claimed.originRunIds,
                phase: 'async',
                totalSteps: claimed.runTotalSteps,
                completedStepsBefore: claimed.runCompletedStepsBefore,
                taskId: claimed.id,
              }),
              'computed.stageDepth': claimed.stageDepth ?? 0,
              'computed.stepCount': claimed.steps.length,
              'computed.edgeCount': claimed.edges.length,
              'computed.seedRecordCount': countSeedRecordDtos(
                claimed.seedRecordIds,
                claimed.extraSeedRecords
              ),
              'computed.affectedTableCount': claimed.affectedTableIds.length,
              'computed.affectedFieldCount': claimed.affectedFieldIds.length,
            });
          }

          const leaseManager = this.createLeaseManager([claimed]);
          leaseManager.start();
          // Announced follow-up stages are chased inside the same invocation;
          // wakeup-driven cascades otherwise pay one BullMQ delivery per hop.
          const outcome = await this.processTaskQueue({
            initialTasks: [claimed],
            leaseManager,
            workerId: params.workerId,
            actorId: actorIdResult.value,
            tracer: params.tracer,
            requestId: params.requestId,
            cancellation: params.cancellation,
            recordTaskSettlement: params.recordTaskSettlement,
            baseContext: context,
            continuationBudget: params.yieldAfterTask ? 0 : RUN_TASK_BY_ID_CONTINUATION_BUDGET,
          });
          span?.setAttribute('worker.processedCount', outcome.processed);
          return ok(outcome.firstTaskProcessed);
        }.bind(this)
      );
    };

    try {
      if (span && params.tracer) {
        return await params.tracer.withSpan(span, executeRunTaskById);
      }
      return await executeRunTaskById();
    } finally {
      span?.end();
    }
  }

  /**
   * Process a queue of claimed tasks, chasing announced follow-ups in-place.
   *
   * Cascade stages are strictly sequential: task N enqueues task N+1 on
   * completion, so waiting for the next wakeup delivery (or a claim-scan
   * round) pays a full pipeline hop to rediscover a task this worker just
   * inserted. Claim announced follow-ups directly by id and process them in
   * the same invocation. The enqueue-published wakeup stays as the crash
   * safety net; the terminal pre-check turns it into a cheap noop afterwards.
   */
  private async processTaskQueue(params: {
    initialTasks: ReadonlyArray<AnyOutboxItem>;
    leaseManager: ClaimedTaskLeaseManager;
    workerId: string;
    actorId: ActorId;
    tracer?: ITracer;
    requestId?: string;
    cancellation?: ComputedTaskExecutionCancellation;
    recordTaskSettlement?: RecordComputedTaskSettlement;
    baseContext: IExecutionContext;
    continuationBudget: number;
  }): Promise<{ processed: number; firstTaskProcessed: boolean }> {
    const { leaseManager } = params;
    // Yield only after a committed stage: the continuation and its wakeup are
    // durable by then. Never interrupt an UPDATE or split its settlement commit.
    const continuationDeadline = performance.now() + CONTINUATION_TIME_BUDGET_MS;
    let processed = 0;
    let firstTaskProcessed = false;
    let continuationBudget = params.continuationBudget;
    let isFirst = true;
    let consecutiveSingleFieldTasks = 0;
    let relayFairnessCapReached = false;
    const queue: AnyOutboxItem[] = [...params.initialTasks];

    try {
      while (queue.length > 0) {
        if (params.cancellation?.signal.aborted) {
          // The admission lease is gone: hand every remaining claim back instead
          // of starting transactions that the cancelled scope rejects at once.
          for (const pendingTask of queue.splice(0)) {
            await this.releaseClaimedTaskForHandoff(
              pendingTask,
              params.baseContext,
              'worker_admission_lease_lost'
            );
            leaseManager.releaseTask(pendingTask.id);
          }
          break;
        }
        if (!isFirst && performance.now() >= continuationDeadline) {
          // runOnce can claim several tasks up front. Yield those as well as
          // queued relay continuations, without keeping their processing leases.
          for (const pendingTask of queue.splice(0)) {
            await this.releaseClaimedTaskForHandoff(
              pendingTask,
              params.baseContext,
              'worker_time_budget_exhausted'
            );
            leaseManager.releaseTask(pendingTask.id);
          }
          break;
        }
        let task = queue.shift()!;
        const taskIsFirst = isFirst;
        isFirst = false;
        if (
          consecutiveSingleFieldTasks >= SINGLE_FIELD_TASK_FAIRNESS_CAP &&
          this.isSingleFieldFullScanTask(task)
        ) {
          const nextIndex = queue.findIndex(
            (queuedTask) => !this.isSingleFieldFullScanTask(queuedTask)
          );
          if (nextIndex < 0) {
            await this.releaseTasksForHandoff(
              [task, ...queue.splice(0)],
              params.baseContext,
              'relay_single_field_fairness_cap',
              leaseManager
            );
            break;
          }
          const alternate = queue.splice(nextIndex, 1)[0]!;
          queue.push(task);
          task = alternate;
        }
        if (!(await leaseManager.ensureTaskActive(task.id))) {
          this.logger.warn('computed:worker:task_skipped_lost_lease', {
            taskId: task.id,
            leaseOwner: task.lockedBy ?? null,
          });
          leaseManager.releaseTask(task.id);
          continue;
        }

        const isSingleFieldFullScan = this.isSingleFieldFullScanTask(task);
        const hitSingleFieldCap =
          isSingleFieldFullScan &&
          consecutiveSingleFieldTasks + 1 >= SINGLE_FIELD_TASK_FAIRNESS_CAP;
        const canRelay = continuationBudget > 0 && !relayFairnessCapReached && !hitSingleFieldCap;
        const continuations: ContinuationRef[] = [];
        try {
          const processResult = await this.processClaimedTask(
            task,
            params.actorId,
            params.tracer,
            params.requestId,
            continuations,
            canRelay ? params.workerId : undefined,
            params.recordTaskSettlement,
            params.cancellation
          );
          if (processResult.isErr() && params.cancellation?.signal.aborted) {
            throw processResult.error;
          }
          if (processResult.isOk() && processResult.value) {
            processed += 1;
            if (taskIsFirst) firstTaskProcessed = true;
            consecutiveSingleFieldTasks = isSingleFieldFullScan
              ? consecutiveSingleFieldTasks + 1
              : 0;
            // A queued alternative can break the streak, but must not reopen
            // relay admission for this same invocation.
            relayFairnessCapReached ||= hitSingleFieldCap;
          }
        } finally {
          leaseManager.releaseTask(task.id);
        }

        for (const continuation of continuations) {
          const timeBudgetExhausted = performance.now() >= continuationDeadline;
          const cancelled = params.cancellation?.signal.aborted ?? false;
          if (cancelled || timeBudgetExhausted || !canRelay || continuationBudget <= 0) {
            // A relay-claimed continuation would sit in `processing` until its
            // lease expires; hand it back to the wakeup path right away.
            if (continuation.claimed) {
              await this.releaseClaimedTaskForHandoff(
                continuation.claimed,
                params.baseContext,
                cancelled
                  ? 'relay_claim_admission_lease_lost'
                  : timeBudgetExhausted
                    ? 'relay_claim_continuation_time_budget_exhausted'
                    : relayFairnessCapReached || hitSingleFieldCap
                      ? 'relay_single_field_fairness_cap'
                      : 'relay_claim_continuation_budget_exhausted'
              );
            }
            continue;
          }
          if (continuation.claimed) {
            continuationBudget -= 1;
            leaseManager.addTask(continuation.claimed);
            queue.push(continuation.claimed);
            continue;
          }
          const continuationClaim = await this.outbox.claimById(
            {
              taskId: continuation.taskId,
              workerId: params.workerId,
              allowProcessingTakeover: false,
            },
            params.baseContext
          );
          if (continuationClaim.isErr() || !continuationClaim.value) {
            // Deferred/raced continuations fall back to their wakeups.
            continue;
          }
          continuationBudget -= 1;
          leaseManager.addTask(continuationClaim.value);
          queue.push(continuationClaim.value);
        }
      }
    } finally {
      for (const pendingTask of queue.splice(0)) {
        await this.releaseClaimedTaskForHandoff(
          pendingTask,
          params.baseContext,
          'worker_invocation_stopped'
        );
        leaseManager.releaseTask(pendingTask.id);
      }
      await leaseManager.stop();
    }

    return { processed, firstTaskProcessed };
  }

  /**
   * Return unprocessed claims to `pending` when this invocation exhausts its
   * budget, so wakeups reclaim them immediately
   * instead of waiting out the processing lease.
   */
  private async releaseClaimedTaskForHandoff(
    task: AnyOutboxItem,
    context: IExecutionContext,
    reason: string
  ): Promise<void> {
    try {
      const released = await this.outbox.releaseForRetry(
        { task, reason, retryDelayMs: 0 },
        context
      );
      if (released.isErr()) {
        this.logger.warn('computed:worker:relay_claim_release_failed', {
          taskId: task.id,
          reason,
          error: released.error.message,
        });
      }
    } catch (error) {
      // A failed handoff must not prevent the remaining claims from yielding.
      // The durable row remains recoverable by lease expiry (or is already
      // pending if only an after-commit notification failed). Stop heartbeats
      // on exit rather than extending an unprocessed task's ownership forever.
      this.logger.warn('computed:worker:relay_claim_release_failed', {
        taskId: task.id,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private createLeaseManager(tasks: ReadonlyArray<AnyOutboxItem>): ClaimedTaskLeaseManager {
    return new ClaimedTaskLeaseManager(
      tasks,
      this.outbox,
      this.logger,
      this.outboxConfig.heartbeatIntervalMs
    );
  }

  private async applyTaskStatementTimeout(
    context: IExecutionContext,
    logContext: Record<string, unknown>
  ): Promise<Result<void, DomainError>> {
    const timeoutMs = this.outboxConfig.taskStatementTimeoutMs;
    if (timeoutMs <= 0) return ok(undefined);

    const trx = getPostgresTransaction(context);
    if (!trx) return ok(undefined);

    try {
      await trx.executeQuery(sql.raw(`SET LOCAL statement_timeout = ${timeoutMs}`).compile(trx));
      this.logger.debug('computed:worker:statement_timeout_set', {
        taskStatementTimeoutMs: timeoutMs,
        ...logContext,
      });
      return ok(undefined);
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to set computed task statement timeout: ${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      );
    }
  }

  private async runComputationTransaction<T>(
    cancellation: ComputedTaskExecutionCancellation | undefined,
    work: () => Promise<Result<T, DomainError>>
  ): Promise<ComputationTransactionOutcome<T>> {
    const outcome = cancellation
      ? await cancellation.runTransaction(work)
      : { status: 'completed' as const, result: await work() };
    // Coordination uses raw pg checkouts, outside Kysely's cancellation runner.
    if (
      cancellation?.signal.aborted &&
      outcome.status === 'completed' &&
      outcome.result.isErr() &&
      hasCode(outcome.result.error, 'schema_coordination.cancelled')
    ) {
      const reason: unknown = cancellation.signal.reason;
      return {
        status: 'cancelled',
        error:
          reason instanceof Error ? reason : new Error('Computed schema acquisition cancelled'),
      };
    }
    return outcome;
  }

  private async acquireSharedSchemaLease<P>(
    context: IExecutionContext,
    baseId: BaseId,
    initialTableIds: ReadonlyArray<TableId>,
    signal: AbortSignal | undefined,
    prepare: () => Promise<Result<{ value: P; tableIds: ReadonlyArray<TableId> }, DomainError>>
  ): Promise<Result<{ lease: ITableSchemaCoordinationLease; value: P }, DomainError>> {
    const tableIds = new Map(initialTableIds.map((tableId) => [tableId.toString(), tableId]));
    const readTableIds = new Map(tableIds);

    // Schema reads can discover one more hop of foreign tables. Release an
    // incomplete lease before acquiring the expanded sorted set, so reciprocal
    // schema changes cannot each retain their own table while waiting.
    for (;;) {
      const leaseResult = await this.tableSchemaCoordination.acquire(
        context,
        [...tableIds.keys()],
        'shared',
        signal
      );
      if (leaseResult.isErr()) return err(leaseResult.error);
      const lease = leaseResult.value;
      let retryWithExpandedReadSet = false;
      let retained = false;
      try {
        const prepared = await prepare();
        if (prepared.isErr()) return err(prepared.error);
        for (const tableId of prepared.value.tableIds) {
          const value = tableId.toString();
          readTableIds.set(value, tableId);
          if (tableIds.has(value)) continue;
          tableIds.set(value, tableId);
          retryWithExpandedReadSet = true;
        }
        if (retryWithExpandedReadSet) continue;
        const tablesSpec = Table.specs(baseId)
          .withoutBaseId()
          .byIds([...readTableIds.values()])
          .build();
        if (tablesSpec.isErr()) return err(tablesSpec.error);
        const lockedTables = await this.tableRepository.find(context, tablesSpec.value, {
          state: 'activeWithPending',
        });
        if (lockedTables.isErr()) return err(lockedTables.error);
        const references = new LinkForeignTableReferenceVisitor().collect(
          lockedTables.value.flatMap((table) => table.getFields())
        );
        if (references.isErr()) return err(references.error);
        for (const { foreignTableId: tableId } of references.value) {
          const value = tableId.toString();
          if (tableIds.has(value)) continue;
          tableIds.set(value, tableId);
          retryWithExpandedReadSet = true;
        }
        if (!retryWithExpandedReadSet) {
          if (signal?.aborted) {
            return err(
              domainError.infrastructure({
                code: 'schema_coordination.cancelled',
                message: 'Table schema coordination acquisition cancelled',
              })
            );
          }
          retained = true;
          return ok({ lease, value: prepared.value.value });
        }
      } finally {
        if (!retained) await lease.release();
      }
    }
  }

  private getPlanSchemaTableIds(plan: ComputedUpdatePlan): ReadonlyArray<TableId> {
    const tableIds = new Map<string, TableId>([[plan.seedTableId.toString(), plan.seedTableId]]);
    for (const step of plan.steps) tableIds.set(step.tableId.toString(), step.tableId);
    for (const edge of plan.edges) {
      tableIds.set(edge.fromTableId.toString(), edge.fromTableId);
      tableIds.set(edge.toTableId.toString(), edge.toTableId);
    }
    for (const group of plan.extraSeedRecords)
      tableIds.set(group.tableId.toString(), group.tableId);
    for (const tableId of plan.seedAllTableIds ?? []) tableIds.set(tableId.toString(), tableId);
    return [...tableIds.values()];
  }

  private async runSchemaCoordinatedTransaction<T>(
    context: IExecutionContext,
    plan: ComputedUpdatePlan,
    cancellation: ComputedTaskExecutionCancellation | undefined,
    work: () => Promise<Result<T, DomainError>>
  ): Promise<ComputationTransactionOutcome<T>> {
    return this.runComputationTransaction(cancellation, async () => {
      const leaseResult = await this.acquireSharedSchemaLease(
        context,
        plan.baseId,
        this.getPlanSchemaTableIds(plan),
        cancellation?.signal,
        async () => ok({ value: undefined, tableIds: [] })
      );
      if (leaseResult.isErr()) return err(leaseResult.error);
      try {
        if (cancellation?.signal.aborted) {
          return err(
            domainError.infrastructure({
              code: 'schema_coordination.cancelled',
              message: 'Table schema coordination acquisition cancelled',
            })
          );
        }
        return await work();
      } finally {
        await leaseResult.value.lease.release();
      }
    });
  }

  private async releaseCancelledTask(
    task: AnyOutboxItem,
    context: IExecutionContext,
    error: Error
  ): Promise<Result<boolean, DomainError>> {
    this.logger.warn('computed:worker:transaction_cancelled', {
      taskId: task.id,
      baseId: task.baseId,
      error: error.message,
    });
    const released = await this.releaseTaskForRetry(task, error.message, context, 0);
    if (!released) {
      return err(
        domainError.infrastructure({
          message: `Cancelled computed task ${task.id} could not be released for retry`,
        })
      );
    }
    return ok(false);
  }

  private async processClaimedTask(
    task: AnyOutboxItem,
    actorId: ActorId,
    tracer?: ITracer,
    requestId?: string,
    continuations?: ContinuationRef[],
    relayWorkerId?: string,
    recordTaskSettlement?: RecordComputedTaskSettlement,
    cancellation?: ComputedTaskExecutionCancellation
  ): Promise<Result<boolean, DomainError>> {
    const taskKind = isFieldBackfillOutboxItem(task)
      ? 'field-backfill'
      : isSeedOutboxItem(task)
        ? 'seed'
        : 'computed';
    const stageDepth = task.stageDepth ?? 0;
    const sourceChangedAt = task.sourceChangedAt ?? task.createdAt;
    const durableCarrier = normalizeTracePropagationCarrier(task);

    const processUnderOrigin = async (): Promise<Result<boolean, DomainError>> => {
      const startedAt = performance.now();
      const sourceToSettlementElapsedMs = Math.max(0, Date.now() - sourceChangedAt.getTime());
      const originRunIds = ('originRunIds' in task ? task.originRunIds : undefined) ?? [];
      const originRunIdsSample =
        originRunIds.length > 0
          ? originRunIds.slice(0, TRACE_ORIGIN_RUN_IDS_MAX).join(',')
          : 'none';
      const span = tracer?.startSpan('teable.worker.processClaimedTask', {
        'outbox.taskId': task.id,
        'outbox.taskKind': taskKind,
        'outbox.baseId': task.baseId,
        'outbox.attempts': task.attempts,
        'outbox.taskAgeMs': Math.max(0, Date.now() - task.createdAt.getTime()),
        'computed.runId': task.runId,
        'computed.originRunCount': originRunIds.length,
        'computed.originRunIds': originRunIdsSample,
        'computed.stageDepth': stageDepth,
        'computed.predecessorTaskId': task.predecessorTaskId ?? 'none',
        'computed.sourceChangedAt': sourceChangedAt.toISOString(),
        'computed.sourceToSettlementElapsedMs': sourceToSettlementElapsedMs,
        'computed.hasDurableTraceOrigin': Boolean(durableCarrier),
      });

      if (sourceToSettlementElapsedMs >= LONG_CONTINUATION_CHAIN_WARN_ELAPSED_MS) {
        this.logger.warn('computed:worker:long_continuation_chain', {
          taskId: task.id,
          taskKind,
          runId: task.runId,
          originRunCount: originRunIds.length,
          originRunIds: originRunIdsSample,
          stageDepth,
          predecessorTaskId: task.predecessorTaskId ?? null,
          sourceChangedAt: sourceChangedAt.toISOString(),
          sourceToSettlementElapsedMs,
          warningThresholdMs: LONG_CONTINUATION_CHAIN_WARN_ELAPSED_MS,
        });
      }

      const run = async (): Promise<Result<boolean, DomainError>> => {
        if (isFieldBackfillOutboxItem(task)) {
          return this.processFieldBackfillTask(
            task,
            actorId,
            tracer,
            requestId,
            continuations,
            relayWorkerId,
            cancellation
          );
        }

        if (isSeedOutboxItem(task)) {
          return this.processSeedTask(
            task,
            actorId,
            tracer,
            requestId,
            continuations,
            relayWorkerId,
            cancellation
          );
        }

        return this.processComputedTask(
          task as ComputedUpdateOutboxItem,
          actorId,
          tracer,
          requestId,
          continuations,
          relayWorkerId,
          cancellation
        );
      };

      try {
        const result = span && tracer ? await tracer.withSpan(span, run) : await run();
        span?.setAttribute('outbox.processMs', Math.round(performance.now() - startedAt));
        span?.setAttribute(
          'computed.sourceToSettlementElapsedMs',
          Math.max(0, Date.now() - sourceChangedAt.getTime())
        );
        if (result.isErr()) {
          span?.recordError(result.error.message);
        } else {
          const continued = (continuations?.length ?? 0) > 0;
          span?.setAttribute('outbox.processed', result.value);
          span?.setAttribute('computed.continued', continued);
          if (result.value && recordTaskSettlement) {
            try {
              recordTaskSettlement({
                taskKind,
                sourceToSettlementMs: Math.max(0, Date.now() - sourceChangedAt.getTime()),
                continued,
              });
            } catch (error) {
              this.logger.warn('computed:worker:settlement_observation_failed', {
                taskKind,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
        return result;
      } finally {
        span?.end();
      }
    };

    if (tracer?.runWithPropagationCarrier) {
      return tracer.runWithPropagationCarrier(durableCarrier, processUnderOrigin);
    }
    return processUnderOrigin();
  }

  private async processComputedTask(
    computedTask: ComputedUpdateOutboxItem,
    actorId: ActorId,
    tracer?: ITracer,
    requestId?: string,
    continuations?: ContinuationRef[],
    relayWorkerId?: string,
    cancellation?: ComputedTaskExecutionCancellation
  ): Promise<Result<boolean, DomainError>> {
    const context: IExecutionContext = {
      actorId,
      operationAttribution: startOperationAttribution(),
      tracer,
      requestId,
    };
    const runLogContext = {
      computedRunId: computedTask.runId,
      computedOriginRunIds: computedTask.originRunIds,
      computedTaskId: computedTask.id,
    };
    let failurePhase:
      | 'deserialize_plan'
      | 'set_statement_timeout'
      | 'collect_seed_field_ids'
      | 'collect_seed_table_ids'
      | 'acquire_locks'
      | 'execute_plan'
      | 'publish_events'
      | 'collect_dirty_seed_groups'
      | 'plan_next_stage'
      | 'enqueue_next_stage'
      | 'enqueue_stage_continuation'
      | 'mark_done' = 'deserialize_plan';
    const logTaskFailure = (error: unknown, failure?: ComputedTaskFailureClassification) => {
      this.logger.error('computed:outbox:task_failed', {
        taskId: computedTask.id,
        phase: failurePhase,
        stageDepth: computedTask.stageDepth ?? 0,
        stepCount: computedTask.steps.length,
        edgeCount: computedTask.edges.length,
        seedRecordCount: computedTask.seedRecordIds.length,
        extraSeedGroupCount: computedTask.extraSeedRecords.length,
        affectedFieldCount: computedTask.affectedFieldIds.length,
        ...failure,
        ...toErrorLogFields(error),
        ...runLogContext,
      });
    };

    const splitResult = await this.splitLargeComputedTask(
      computedTask,
      context,
      runLogContext,
      continuations
    );
    if (splitResult.isErr()) {
      if (splitResult.error.message === OWNERSHIP_LOST) return ok(false);
      logTaskFailure(splitResult.error);
      await this.handleTaskFailure(computedTask, splitResult.error.message, context);
      return err(splitResult.error);
    }
    if (splitResult.value) return ok(true);

    const planResult = deserializeComputedUpdatePlan(computedTask);
    if (planResult.isErr()) {
      logTaskFailure(planResult.error);
      await this.handleTaskFailure(computedTask, planResult.error.message, context);
      return err(planResult.error);
    }

    // Original mutation metadata is serialized separately from the plan body.
    // Carry it into partial execution; absent/invalid legacy metadata cannot
    // establish actual-value coverage.
    const sourceFields = (sourceFieldIdsOf(computedTask) ?? []).map((id) => FieldId.create(id));
    if (sourceFields.length && sourceFields.every((field) => field.isOk())) {
      planResult.value.changedFieldIds = sourceFields.map((field) => field._unsafeUnwrap());
    }
    const stageSplit = this.splitPlanForStageBudget(planResult.value, computedTask.dirtyStats);
    const stagePlan = stageSplit.stagePlan;

    const totalSteps =
      computedTask.runTotalSteps > 0
        ? computedTask.runTotalSteps
        : computedTask.runCompletedStepsBefore + computedTask.steps.length;
    const runId = computedTask.runId?.length ? computedTask.runId : undefined;
    const originRunIds = computedTask.originRunIds?.length ? computedTask.originRunIds : undefined;

    failurePhase = 'collect_seed_field_ids';
    const stageFieldIdsResult = collectSeedFieldIds(computedTask);
    if (stageFieldIdsResult.isErr()) {
      logTaskFailure(stageFieldIdsResult.error);
      await this.handleTaskFailure(computedTask, stageFieldIdsResult.error.message, context);
      return err(stageFieldIdsResult.error);
    }

    failurePhase = 'collect_seed_table_ids';
    const stageTableIdsResult = collectSeedTableIds(computedTask);
    if (stageTableIdsResult.isErr()) {
      logTaskFailure(stageTableIdsResult.error);
      await this.handleTaskFailure(computedTask, stageTableIdsResult.error.message, context);
      return err(stageTableIdsResult.error);
    }

    // Continuations announced inside the transaction only become processable
    // once it commits; a rollback would leave relay-claimed refs pointing at
    // rows that never existed.
    const stagedContinuations: ContinuationRef[] = [];
    let remainingTargets: ReadonlyArray<FieldComputeTarget> | undefined;
    const runTransaction = () =>
      this.unitOfWork.withTransaction(context, async (txContext) => {
        failurePhase = 'set_statement_timeout';
        const timeoutResult = await this.applyTaskStatementTimeout(txContext, runLogContext);
        if (timeoutResult.isErr()) return err(timeoutResult.error);

        const run = createComputedUpdateRun({
          runId,
          originRunIds,
          totalSteps,
          completedStepsBefore: computedTask.runCompletedStepsBefore,
          phase: 'async',
          taskId: computedTask.id,
        });

        failurePhase = 'acquire_locks';
        const lockOptions = this.resolveTaskLockOptions(computedTask);
        const lockResult = await this.updater.acquireLocks(stagePlan, txContext, {
          logContext: runLogContext,
          ...lockOptions,
        });
        if (lockResult.isErr()) return err(lockResult.error);

        failurePhase = 'execute_plan';
        const ledgerScopeId = computedTask.ledgerScopeId ?? computedTask.id;
        const stageExecution = await this.runStageWithinDirtyBudget({
          plan: planResult.value,
          initialSplit: stageSplit,
          context: txContext,
          run,
          taskId: computedTask.id,
          ledgerScopeId,
          lockOptions,
          logContext: runLogContext,
        });
        if (stageExecution.isErr()) return err(stageExecution.error);
        const { split: finalSplit, result: stageChanges, selfReferential } = stageExecution.value;

        const events = buildComputedUpdateEvents(
          stageChanges.changesByStep,
          planResult.value.baseId,
          computedTask.orchestration
        );
        if (events.length > 0) {
          failurePhase = 'publish_events';
          const publishRes = await this.publishComputedUpdateEvents(txContext, events, {
            failed: 'computed:worker:events_publish_failed',
            published: 'computed:worker:events_published',
            deferred: 'computed:worker:events_publish_deferred',
            logContext: runLogContext,
          });
          if (publishRes.isErr()) return err(publishRes.error);
        }

        const stageContinuationFieldIdsResult = collectStageContinuationFieldIds(
          planResult.value,
          finalSplit.stagePlan.steps,
          stageChanges.changesByStep,
          computedTask.ledgerScopeId && computedTask.ledgerScopeId !== computedTask.id
            ? (computedTask.partialOutputFieldIds ?? computedTask.affectedFieldIds)
            : [],
          stageChanges.rejectedCells
        );
        if (stageContinuationFieldIdsResult.isErr()) {
          return err(stageContinuationFieldIdsResult.error);
        }
        const stageContinuationFieldIds = stageChanges.fieldErrors?.length
          ? stageContinuationFieldIdsResult.value.filter(
              (id) => !stageChanges.fieldErrors!.some((entry) => entry.fieldId === id.toString())
            )
          : stageContinuationFieldIdsResult.value;

        const settleResult = await this.settleStage({
          task: computedTask,
          plan: planResult.value,
          finalSplit,
          stageChanges,
          continuationFieldIds: stageContinuationFieldIds,
          selfReferential,
          fallbackCollectTableIds: stageTableIdsResult.value,
          runId: run.runId,
          ledgerScopeId,
          originRunIds: [...run.originRunIds],
          runTotalSteps: totalSteps,
          runCompletedStepsBefore: computedTask.runCompletedStepsBefore,
          stageDepth: computedTask.stageDepth ?? 0,
          sourceChangedAt: computedTask.sourceChangedAt,
          orchestration: computedTask.orchestration,
          context: txContext,
          logContext: runLogContext,
          continuations: stagedContinuations,
          relayWorkerId,
          setPhase: (phase) => {
            failurePhase = phase;
          },
        });
        if (settleResult.isErr()) return err(settleResult.error);
        // Cancellation can revoke a claim while this transaction is executing.
        // A false completion must roll back writes, ledger changes and children.
        if (settleResult.value.kind === 'done') {
          return settleResult.value.processed ? ok(true) : ownershipLost();
        }
        const { seedGroups, seedAllTableIds, completedStepsAfter } = settleResult.value;

        failurePhase = 'plan_next_stage';
        const nextPlanResult = (
          await this.planNextStage(
            planResult.value,
            txContext,
            stageContinuationFieldIds,
            seedGroups,
            seedAllTableIds,
            stageChanges.changesByStep
          )
        ).map((plan) => withoutFailedComputedFields(plan, stageChanges));
        if (nextPlanResult.isErr()) return err(nextPlanResult.error);

        const currentStageDepth = computedTask.stageDepth ?? 0;

        let doneValue: boolean;
        if (nextPlanResult.value.steps.length > 0 || nextPlanResult.value.edges.length > 0) {
          if (currentStageDepth >= MAX_STAGE_DEPTH) {
            remainingTargets = resolveFieldTargetsFromPlan(nextPlanResult.value);
            this.logger.warn('computed:worker:max_stage_depth_reached', {
              taskId: computedTask.id,
              stageDepth: currentStageDepth,
              remainingSteps: nextPlanResult.value.steps.length,
              ...runLogContext,
            });

            return err(
              domainError.infrastructure({
                code: 'computed.stage_depth_exhausted',
                message: 'Computation did not finish before the stage depth limit',
                details: {
                  stageDepth: currentStageDepth,
                  remainingStepCount: nextPlanResult.value.steps.length,
                  remainingEdgeCount: nextPlanResult.value.edges.length,
                  remainingPlan: toRunHistoryPlan(nextPlanResult.value),
                },
              })
            );
          } else {
            const nextTotalSteps =
              Math.max(totalSteps, completedStepsAfter) + nextPlanResult.value.steps.length;
            const nextTask = buildOutboxTaskInput({
              plan: nextPlanResult.value,
              dirtyStats: seedGroups.map((group) => ({
                tableId: group.tableId.toString(),
                recordCount: group.recordIds.length,
              })),
              syncMaxLevel: 0,
              hasher: this.hasher,
              runId: run.runId,
              originRunIds: [...run.originRunIds],
              runTotalSteps: nextTotalSteps,
              runCompletedStepsBefore: completedStepsAfter,
              stageDepth: currentStageDepth + 1,
              sourceChangedAt: computedTask.sourceChangedAt,
              predecessorTaskId: computedTask.id,
              sourceFieldIds: computedTask.sourceFieldIds,
              orchestration: computedTask.orchestration,
              traceparent: computedTask.traceparent,
              tracestate: computedTask.tracestate,
            });
            // Do not re-merge a lineage-scoped import/stage continuation by its
            // schema-only hash after completing a stage. Ordinary mutation plans
            // retain their existing cross-task merge behavior.
            if (
              computedTask.planHash.includes(':run:') &&
              computedTask.planHash.includes(':from:')
            ) {
              nextTask.planHash = buildContinuationPlanHash(nextTask.planHash, {
                runId: run.runId,
                stageIndex: completedStepsAfter,
                predecessorTaskId: computedTask.id,
              });
            }

            failurePhase = 'enqueue_next_stage';
            const settled = await this.enqueueContinuationAndMarkDone({
              task: computedTask,
              nextTask,
              context: txContext,
              relayWorkerId,
              fieldErrors: toComputedFieldErrors(
                stageChanges.rejectedCells,
                stageChanges.fieldErrors
              ),
              history: { plan: planResult.value, result: stageChanges },
            });
            if (settled.isErr()) return err(settled.error);
            stagedContinuations.push({
              taskId: settled.value.taskId,
              ...(settled.value.claimed ? { claimed: settled.value.claimed } : {}),
            });
            failurePhase = 'mark_done';
            doneValue = settled.value.done;
          }
        } else {
          failurePhase = 'mark_done';
          settleTerminalCosts(stageChanges.stepCosts);
          const doneResult = await this.markTaskDone(
            computedTask,
            txContext,
            stageChanges.rejectedCells,
            this.toMeasuredRunHistoryPlan(planResult.value, stageChanges),
            stageChanges.fieldErrors
          );
          if (doneResult.isErr()) return err(doneResult.error);
          doneValue = doneResult.value;
        }

        return doneValue ? ok(true) : ownershipLost();
      });
    const transactionOutcome = await this.runSchemaCoordinatedTransaction(
      context,
      planResult.value,
      cancellation,
      runTransaction
    );
    if (transactionOutcome.status === 'cancelled') {
      for (const continuation of stagedContinuations) {
        if (continuation.claimed) {
          await this.releaseClaimedTaskForHandoff(
            continuation.claimed,
            context,
            'relay_claim_transaction_cancelled'
          );
        }
      }
      return this.releaseCancelledTask(computedTask, context, transactionOutcome.error);
    }
    const executeResult = transactionOutcome.result;
    if (executeResult.isOk() && continuations) {
      pushAll(continuations, stagedContinuations);
    }
    if (executeResult.isErr()) {
      if (executeResult.error.message === OWNERSHIP_LOST) return ok(false);
      if (isComputedUpdateLockUnavailable(executeResult.error)) {
        await this.releaseTaskForRetry(
          computedTask,
          executeResult.error.message,
          context,
          this.outboxConfig.lockUnavailableRetryDelayMs
        );
        return ok(false);
      }
      const recovered = await this.recoverFromTableLookupFailure({
        task: computedTask,
        error: executeResult.error,
        context,
        logContext: runLogContext,
        referencedTableIds: [
          planResult.value.seedTableId,
          ...planResult.value.steps.map((step) => step.tableId),
          ...planResult.value.edges.flatMap((edge) => [edge.fromTableId, edge.toTableId]),
          ...(planResult.value.seedAllTableIds ?? []),
        ],
      });
      if (recovered.isErr()) {
        logTaskFailure(recovered.error);
        await this.handleTaskFailure(computedTask, recovered.error.message, context);
        return err(recovered.error);
      }
      if (recovered.value === 'retried') return ok(false);
      if (recovered.value === 'completed') return ok(true);
      if (recovered.value === 'blocked') return ok(false);

      const error = normalizeComputedTaskError(executeResult.error);
      const failure = classifyComputedTaskFailure(error);
      logTaskFailure(error, failure);
      await this.handleTaskFailure(computedTask, error.message, context, {
        forceDeadLetter: !failure.retryable,
        failure,
        diagnostics: buildFailureDiagnostics(computedTask, error, failure, failurePhase),
        remainingTargets,
      });
      return err(error);
    }

    return ok(executeResult.value);
  }

  /**
   * A field deleted while a backfill chunk is in flight drops its physical
   * column underneath a statement built from the pre-delete table snapshot.
   * The chunk then dies on `column ... does not exist` (42703), which the
   * classifier reads as a non-retryable code bug and dead letters on the first
   * attempt — even though the task is simply obsolete: there is no such field
   * to backfill any more. Re-resolve the targets once and finish the chunk when
   * the field is gone.
   *
   * Returns `undefined` when the failure is not a missing column, when the
   * refresh fails, or when at least one target field still exists — the caller
   * then keeps the regular failure handling.
   */
  private async completeBackfillWhenTargetsRemoved(params: {
    task: AnyOutboxItem;
    tableId: TableId;
    attemptedFieldIds: ReadonlyArray<FieldId>;
    error: DomainError;
    context: IExecutionContext;
    runLogContext: Record<string, unknown>;
    complete: () => Promise<Result<boolean, DomainError>>;
  }): Promise<Result<boolean, DomainError> | undefined> {
    if (!isMissingColumnError(params.error)) return undefined;

    const reloaded = await this.tableRepository.findOne(
      params.context,
      TableByIdSpec.create(params.tableId)
    );
    if (reloaded.isErr()) return undefined;

    const reloadedTable = reloaded.value;
    const survivingFieldIds = params.attemptedFieldIds.filter((fieldId) =>
      reloadedTable.getField((field) => field.id().equals(fieldId)).isOk()
    );
    if (survivingFieldIds.length === params.attemptedFieldIds.length) return undefined;

    this.logger.warn('computed:worker:field_backfill_targets_removed', {
      taskId: params.task.id,
      tableId: params.tableId.toString(),
      attemptedFieldIds: params.attemptedFieldIds.map((fieldId) => fieldId.toString()),
      survivingFieldIds: survivingFieldIds.map((fieldId) => fieldId.toString()),
      error: params.error.message,
      ...params.runLogContext,
    });

    if (survivingFieldIds.length > 0) {
      // Partially removed batches keep the regular failure path: the next
      // attempt (or an operator recovery) re-resolves the field list and
      // backfills the surviving fields only.
      return undefined;
    }

    const doneResult = await params.complete();
    if (doneResult.isErr()) return doneResult;
    this.logger.info('computed:worker:field_backfill_targets_removed_completed', {
      taskId: params.task.id,
      tableId: params.tableId.toString(),
      ...params.runLogContext,
    });
    return ok(doneResult.value);
  }

  private toMeasuredRunHistoryPlan(
    plan: ComputedUpdatePlan,
    result: ComputedUpdateResult,
    stage?: ComputedUpdatePlan
  ) {
    return toRunHistoryPlan(
      plan,
      this.outboxConfig.runHistoryEnabled ? (result.stepCosts ?? []) : undefined,
      stage
    );
  }

  private markTaskDone(
    task: AnyOutboxItem,
    context: IExecutionContext,
    rejections?: ReadonlyArray<ComputedCellLimitRejection>,
    runHistoryPlan?: { steps: unknown; edges: unknown },
    failures?: ReadonlyArray<ComputedActivityFieldError>
  ) {
    const fieldErrors = toComputedFieldErrors(rejections, failures);
    return this.outbox.markDone(task, context, {
      ...(fieldErrors?.length ? { fieldErrors } : {}),
      ...(runHistoryPlan ? { runHistoryPlan } : {}),
    });
  }

  /**
   * Enqueue a stage continuation and mark the predecessor task done as one
   * combined activity projection instead of two independent ones. Both outbox
   * calls still run their full lifecycle logic (merge-lock, bypass hash,
   * lease-owner check, deadlock retry, wakeup scheduling) unchanged; only the
   * per-call activity-projector round (lock + load + persist) is deferred and
   * folded into a single projectStageSettlement call covering: the
   * continuation's enqueued refs, its relay-claim (if the worker claimed its
   * own continuation), and the predecessor's completion. This removes ~2 of
   * the 3 lock/load/persist rounds a stage transaction would otherwise pay for
   * activity bookkeeping alone.
   */
  private async enqueueContinuationAndMarkDone(params: {
    task: AnyOutboxItem;
    nextTask: ComputedUpdateOutboxTaskInput;
    context: IExecutionContext;
    relayWorkerId?: string;
    fieldErrors?: ReadonlyArray<ComputedActivityFieldError>;
    history: { plan: ComputedUpdatePlan; result: ComputedUpdateResult };
  }): Promise<
    Result<{ taskId: string; merged: boolean; claimed?: AnyOutboxItem; done: boolean }, DomainError>
  > {
    const { task, nextTask, context, relayWorkerId, fieldErrors } = params;

    const enqueueResult = await this.outbox.enqueueOrMerge(nextTask, context, {
      ...(relayWorkerId
        ? { relayClaim: { workerId: relayWorkerId, predecessorTaskId: task.id } }
        : {}),
      skipActivityProjection: true,
    });
    if (enqueueResult.isErr()) return err(enqueueResult.error);

    settleQueuedCosts(params.history.result, nextTask, enqueueResult.value.merged);
    const doneResult = await this.outbox.markDone(task, context, {
      skipActivityProjection: true,
      runHistoryPlan: this.toMeasuredRunHistoryPlan(params.history.plan, params.history.result),
      ...(fieldErrors?.length ? { fieldErrors } : {}),
    });
    if (doneResult.isErr()) return err(doneResult.error);
    if (!doneResult.value) return ownershipLost();

    const startedAt = task.lockedAt ?? task.createdAt;
    const durationMs =
      startedAt instanceof Date ? Math.max(0, Date.now() - startedAt.getTime()) : undefined;

    const settlementResult = await this.outbox.projectStageSettlement(
      {
        done: {
          taskId: task.id,
          baseId: task.baseId,
          durationMs,
          ...(fieldErrors?.length ? { fieldErrors } : {}),
        },
        ...(enqueueResult.value.pendingActivityEnqueue
          ? { enqueued: enqueueResult.value.pendingActivityEnqueue }
          : {}),
        ...(enqueueResult.value.claimed
          ? {
              claimed: [
                {
                  taskId: enqueueResult.value.claimed.id,
                  baseId: enqueueResult.value.claimed.baseId,
                },
              ],
            }
          : {}),
      },
      context
    );
    if (settlementResult.isErr()) return err(settlementResult.error);

    return ok({
      taskId: enqueueResult.value.taskId,
      merged: enqueueResult.value.merged,
      ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
      done: doneResult.value,
    });
  }

  private async publishComputedUpdateEvents(
    context: IExecutionContext,
    events: ReadonlyArray<RecordsBatchUpdated>,
    logs: {
      failed: string;
      published: string;
      deferred: string;
      logContext: Record<string, unknown>;
    }
  ): Promise<Result<void, DomainError>> {
    const sameTxRes = await dispatchComputedSameTxEvents(
      context,
      this.sameTxProjectionDispatcher,
      events
    );
    if (sameTxRes.isErr()) {
      return err(sameTxRes.error);
    }

    const publish = async () => {
      const publishResult = await this.eventBus.publishMany(withoutTransaction(context), events);
      if (publishResult.isErr()) {
        this.logger.warn(logs.failed, {
          error: publishResult.error.message,
          eventCount: events.length,
          ...logs.logContext,
        });
        return;
      }

      this.logger.info(logs.published, {
        ...buildComputedUpdateEventLogContext(events),
        ...logs.logContext,
      });
    };

    if (registerAfterCommit(context, publish)) {
      this.logger.debug(logs.deferred, {
        eventCount: events.length,
        ...logs.logContext,
      });
      return ok(undefined);
    }

    await publish();
    return ok(undefined);
  }

  private async handleTaskFailure(
    task: AnyOutboxItem,
    message: string,
    context?: IExecutionContext,
    options: TaskFailureOptions = {}
  ): Promise<boolean> {
    return (await this.markTaskFailed(task, message, context, options)).unwrapOr(false);
  }

  /** Within a transaction, return the error from it: part of the failure may be written already. */
  private async markTaskFailed(
    task: AnyOutboxItem,
    message: string,
    context?: IExecutionContext,
    options: TaskFailureOptions = {}
  ): Promise<Result<boolean, DomainError>> {
    const forceDeadLetter = options.forceDeadLetter ?? options.failure?.retryable === false;
    const result = await this.outbox.markFailed(task, message, context, {
      ...options.failure,
      directDeadLetter: forceDeadLetter || undefined,
      diagnostics: options.diagnostics,
      remainingTargets: options.remainingTargets,
    });
    if (result.isErr()) {
      this.logger.warn('computed:outbox:markFailed_failed', {
        taskId: task.id,
        error: result.error.message,
      });
      return result;
    }

    if (!result.value) {
      this.logger.warn('computed:outbox:markFailed_skipped', {
        taskId: task.id,
        leaseOwner: task.lockedBy ?? null,
      });
    }

    return result;
  }

  /**
   * Resolve the computed-lock mode for one task attempt.
   *
   * A fresh task keeps the non-blocking try-lock: overlapping workers requeue
   * instead of stacking waiting transactions. A task that keeps losing the key
   * escalates to a bounded waiting acquire, because a try-lock never queues and
   * a continuous stream of shared covering locks (small request-path updates)
   * can miss it forever — the exclusive cascade/backfill then never runs and the
   * outbox oldest age grows without bound (T8079). PostgreSQL grants a queued
   * waiter ahead of later shared requests, so the escalated attempt breaks the
   * stream instead of waiting behind every new holder.
   */
  private resolveTaskLockOptions(task: AnyOutboxItem): {
    wait: boolean;
    waitTimeoutMs?: number;
  } {
    const escalationAgeMs = this.outboxConfig.lockStarvationEscalationAgeMs;
    const waitTimeoutMs = this.outboxConfig.lockStarvationEscalationWaitMs;
    if (escalationAgeMs <= 0 || waitTimeoutMs <= 0) return { wait: false };
    const createdAt = task.createdAt instanceof Date ? task.createdAt : undefined;
    const taskAgeMs = createdAt ? Date.now() - createdAt.getTime() : undefined;
    if (taskAgeMs === undefined || taskAgeMs < escalationAgeMs) return { wait: false };
    this.logger.debug('computed:worker:lock_wait_escalated', {
      taskId: task.id,
      taskAgeMs,
      waitTimeoutMs,
    });
    return { wait: true, waitTimeoutMs };
  }

  private async releaseTaskForRetry(
    task: AnyOutboxItem,
    reason: string,
    context?: IExecutionContext,
    retryDelayMs?: number
  ): Promise<boolean> {
    const createdAt = task.createdAt instanceof Date ? task.createdAt : undefined;
    const taskAgeMs = createdAt ? Date.now() - createdAt.getTime() : undefined;
    if (taskAgeMs !== undefined && taskAgeMs > TASK_REQUEUE_STARVATION_WARN_AGE_MS) {
      this.logger.warn('computed:worker:task_requeue_starvation', {
        taskId: task.id,
        taskAgeMs,
        reason,
      });
    }
    const result = await this.outbox.releaseForRetry(
      {
        task,
        reason,
        retryDelayMs,
      },
      context
    );
    if (result.isErr()) {
      this.logger.warn('computed:outbox:release_retry_failed', {
        taskId: task.id,
        error: result.error.message,
      });
      return false;
    }

    if (!result.value) {
      this.logger.warn('computed:outbox:release_retry_skipped', {
        taskId: task.id,
        leaseOwner: task.lockedBy ?? null,
      });
      return false;
    }

    this.logger.debug('computed:worker:lock_unavailable_requeued', {
      taskId: task.id,
      reason,
    });
    return true;
  }

  private async loadActiveTableForTask(params: {
    task: AnyOutboxItem;
    tableId: TableId;
    context: IExecutionContext;
    logContext: Record<string, unknown>;
    /** Settles the task when the table is gone. By default it is marked as done. */
    complete?: () => Promise<Result<boolean, DomainError>>;
  }): Promise<Result<LoadTaskTableResult, DomainError>> {
    const tableSpec = TableByIdSpec.create(params.tableId);
    const activeResult = await this.tableRepository.findOne(params.context, tableSpec);
    if (activeResult.isOk()) return ok({ status: 'loaded', table: activeResult.value });
    if (isTableProvisionPendingError(activeResult.error)) return err(activeResult.error);
    if (!isNotFoundError(activeResult.error)) return err(activeResult.error);

    const anyStateResult = await this.tableRepository.findOne(params.context, tableSpec, {
      state: 'all',
    });
    if (anyStateResult.isErr() && !isNotFoundError(anyStateResult.error)) {
      return err(anyStateResult.error);
    }

    // Permanently missing and trash are the same for computation: do not
    // compute, do not defer, do not dead-letter. Downstream skip happens in
    // the updater when the seed table is still live; this path completes a
    // task whose loaded table (typically the seed) is gone or recycled.
    const doneResult = await (params.complete?.() ??
      this.markTaskDone(params.task, params.context));
    if (doneResult.isErr()) return err(doneResult.error);
    if (!doneResult.value) return ok({ status: 'blocked' });

    this.logger.info(
      anyStateResult.isOk()
        ? 'computed:worker:inactive_table_task_completed'
        : 'computed:worker:missing_table_task_completed',
      {
        taskId: params.task.id,
        tableId: params.tableId.toString(),
        ...params.logContext,
      }
    );
    return ok({ status: 'completed' });
  }

  private async recoverFromTableLookupFailure(params: {
    task: AnyOutboxItem;
    error: DomainError;
    context: IExecutionContext;
    logContext: Record<string, unknown>;
    referencedTableIds: ReadonlyArray<TableId>;
  }): Promise<Result<'retried' | 'completed' | 'blocked' | 'unhandled', DomainError>> {
    if (!isTableProvisionPendingError(params.error) && !isNotFoundError(params.error)) {
      return ok('unhandled');
    }

    const requeue = async (reason: string) => {
      await this.releaseTaskForRetry(
        params.task,
        reason,
        params.context,
        this.outboxConfig.lockUnavailableRetryDelayMs
      );
      return ok('retried' as const);
    };

    if (isTableProvisionPendingError(params.error)) {
      return requeue(params.error.message);
    }

    const seen = new Set<string>();
    for (const tableId of params.referencedTableIds) {
      const key = tableId.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      const tableResult = await this.loadActiveTableForTask({
        task: params.task,
        tableId,
        context: params.context,
        logContext: params.logContext,
      });
      if (tableResult.isErr()) {
        if (isTableProvisionPendingError(tableResult.error)) {
          return requeue(tableResult.error.message);
        }
        return err(tableResult.error);
      }
      if (tableResult.value.status === 'completed') return ok('completed');
      if (tableResult.value.status === 'blocked') return ok('blocked');
    }

    // Every referenced table is loadable now. The transactional miss was a
    // provision race (import/schema update), not a deleted table.
    return requeue(params.error.message);
  }

  private async splitLargeComputedTask(
    task: ComputedUpdateOutboxItem,
    context: IExecutionContext,
    logContext: Record<string, unknown>,
    continuations?: ContinuationRef[]
  ): Promise<Result<boolean, DomainError>> {
    const maxSeedRecordsPerTask = resolveEffectiveMaxSeedRecordsPerTask(task, this.outboxConfig);
    const chunks = splitComputedTaskForSeedRecordLimit(task, maxSeedRecordsPerTask);
    if (chunks.length === 0) return ok(false);

    // Keep split children invisible until their parent's claim is settled.
    const split = await this.unitOfWork.withTransaction(context, async (txContext) => {
      const children: ContinuationRef[] = [];
      for (const chunk of chunks) {
        const enqueued = await this.outbox.enqueueOrMerge(chunk, txContext);
        if (enqueued.isErr()) return err(enqueued.error);
        children.push({ taskId: enqueued.value.taskId });
      }
      const done = await this.markTaskDone(task, txContext);
      if (done.isErr()) return err(done.error);
      return done.value ? ok(children) : ownershipLost();
    });
    if (split.isErr()) return err(split.error);
    if (continuations) pushAll(continuations, split.value);

    this.logger.info('computed:worker:large_task_split', {
      taskId: task.id,
      chunkCount: chunks.length,
      seedRecordCount: countSeedRecordDtos(task.seedRecordIds, task.extraSeedRecords),
      maxSeedRecordsPerTask,
      configuredMaxSeedRecordsPerTask: this.outboxConfig.maxSeedRecordsPerTask,
      fanoutDirtyRecordsThreshold: this.outboxConfig.fanoutDirtyRecordsThreshold,
      ...logContext,
    });
    return ok(true);
  }

  private async splitLargeSeedTask(
    task: SeedOutboxItem,
    context: IExecutionContext,
    logContext: Record<string, unknown>
  ): Promise<Result<boolean, DomainError>> {
    const chunks = splitSeedTaskForSeedRecordLimit(task, this.outboxConfig.maxSeedRecordsPerTask);
    if (chunks.length === 0) return ok(false);

    for (const chunk of chunks) {
      const enqueueResult = await this.outbox.enqueueSeedTask(chunk, context);
      if (enqueueResult.isErr()) return err(enqueueResult.error);
    }

    const doneResult = await this.markTaskDone(task, context);
    if (doneResult.isErr()) return err(doneResult.error);
    if (!doneResult.value) return ok(false);

    this.logger.info('computed:worker:large_seed_task_split', {
      taskId: task.id,
      chunkCount: chunks.length,
      seedRecordCount: countSeedRecordDtos(task.seedRecordIds, task.extraSeedRecords),
      maxSeedRecordsPerTask: this.outboxConfig.maxSeedRecordsPerTask,
      ...logContext,
    });
    return ok(true);
  }

  private async notifyPeriodicRefreshCompleted(
    task: FieldBackfillOutboxItem,
    meta: FieldBackfillPeriodicRefreshMeta
  ): Promise<void> {
    try {
      await this.periodicRefreshLifecycleSink.onCompleted({
        ...meta,
        baseId: task.baseId,
        taskId: task.id,
        completedAt: new Date(),
      });
    } catch (error) {
      this.logger.warn('computed:worker:periodic_refresh_lifecycle_complete_failed', {
        taskId: task.id,
        fieldId: meta.sourceFieldId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async notifyPeriodicRefreshFailed(
    task: FieldBackfillOutboxItem,
    message: string
  ): Promise<void> {
    const meta = task.stageChain?.periodicRefresh;
    if (!meta) return;
    try {
      await this.periodicRefreshLifecycleSink.onFailed({
        ...meta,
        baseId: task.baseId,
        taskId: task.id,
        message,
        failedAt: new Date(),
      });
    } catch (error) {
      this.logger.warn('computed:worker:periodic_refresh_lifecycle_fail_failed', {
        taskId: task.id,
        fieldId: meta.sourceFieldId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The task for the next stage of a chain, or undefined when the chain ends with this task. */
  private buildNextStageTask(
    task: FieldBackfillOutboxItem,
    baseId: BaseId,
    notifyTargets: FieldBackfillStageEntry[]
  ): FieldBackfillOutboxTaskInput | undefined {
    if (!task.stageChain) return undefined;
    const { nextStage, remainingStages } = takeNextValidBackfillStage(
      task.stageChain.remainingStages
    );
    if (!nextStage) return undefined;
    return buildFieldBackfillTaskInput({
      baseId: nextStage.baseId ?? baseId,
      tableId: nextStage.tableId,
      fieldIds: nextStage.fieldIds,
      hasher: this.hasher,
      runId: task.runId,
      estimatedRowCount: task.estimatedRowCount,
      stageChain: {
        remainingStages,
        notifyTargets,
        ...(task.stageChain.periodicRefresh
          ? { periodicRefresh: task.stageChain.periodicRefresh }
          : {}),
      },
      sourceChangedAt: task.sourceChangedAt,
      stageDepth: (task.stageDepth ?? 0) + 1,
      predecessorTaskId: task.id,
      ...(task.originRunIds?.length ? { originRunIds: task.originRunIds } : {}),
      traceparent: task.traceparent,
      tracestate: task.tracestate,
    });
  }

  /**
   * Settle a stage that ends without its values: its table or fields are gone, or it failed for
   * good. A periodic refresh ends with it and starts over next time. Other chains go on, because
   * their later stages do not depend on this one alone. The next stage is enqueued in the
   * transaction that settles this one, because nothing else would start it.
   */
  private async settleSkippedStage(params: {
    task: FieldBackfillOutboxItem;
    baseId: BaseId;
    context: IExecutionContext;
    settle: (context: IExecutionContext) => Promise<Result<boolean, DomainError>>;
    continuations?: ContinuationRef[];
  }): Promise<Result<boolean, DomainError>> {
    const { task, baseId, context, settle, continuations } = params;
    const nextStageTask = task.stageChain?.periodicRefresh
      ? undefined
      : this.buildNextStageTask(task, baseId, task.stageChain?.notifyTargets ?? []);
    if (!nextStageTask) return settle(context);

    let nextTaskId: string | undefined;
    const settled = await this.unitOfWork.withTransaction(context, async (txContext) => {
      nextTaskId = undefined;
      const result = await settle(txContext);
      if (result.isErr() || !result.value) return result;
      const enqueued = await this.outbox.enqueueFieldBackfill(nextStageTask, txContext);
      if (enqueued.isErr()) return err(enqueued.error);
      nextTaskId = enqueued.value.taskId;
      return result;
    });
    if (settled.isOk() && nextTaskId) continuations?.push({ taskId: nextTaskId });
    return settled;
  }

  /** Tell whoever waits for a chain that it ended with a skipped stage. */
  private async reportSkippedStage(
    task: FieldBackfillOutboxItem,
    baseId: BaseId,
    reason: string,
    context: IExecutionContext
  ): Promise<void> {
    const { stageChain } = task;
    if (!stageChain) return;
    if (stageChain.periodicRefresh) {
      await this.notifyPeriodicRefreshFailed(task, reason);
      return;
    }
    if (takeNextValidBackfillStage(stageChain.remainingStages).nextStage) return;
    await this.publishStageTargets(task, baseId, stageChain.notifyTargets ?? [], context);
  }

  /** Make open pages reload the fields a finished chain has written. */
  private async publishStageTargets(
    task: FieldBackfillOutboxItem,
    baseId: BaseId,
    targets: ReadonlyArray<FieldBackfillStageEntry>,
    context: IExecutionContext
  ): Promise<void> {
    const triggerEvents = buildSetFieldTriggers(targets, baseId);
    if (triggerEvents.length === 0) return;
    const publishResult = await this.eventBus.publishMany(
      withoutTransaction(context),
      triggerEvents
    );
    if (publishResult.isErr()) {
      this.logger.warn('computed:worker:stage_trigger_failed', {
        taskId: task.id,
        error: publishResult.error.message,
        computedRunId: task.runId,
        computedTaskId: task.id,
        taskType: 'field-backfill',
      });
    }
  }

  /**
   * Process a field backfill task.
   * Loads the table, resolves field IDs, and executes the backfill.
   */
  private async processFieldBackfillTask(
    task: FieldBackfillOutboxItem,
    actorId: ActorId,
    tracer?: ITracer,
    requestId?: string,
    continuations?: ContinuationRef[],
    relayWorkerId?: string,
    cancellation?: ComputedTaskExecutionCancellation
  ): Promise<Result<boolean, DomainError>> {
    const context: IExecutionContext = {
      actorId,
      operationAttribution: startOperationAttribution(),
      tracer,
      requestId,
    };
    const runLogContext = {
      computedRunId: task.runId,
      computedTaskId: task.id,
      taskType: 'field-backfill',
    };

    this.logger.debug('computed:worker:field_backfill_start', {
      taskId: task.id,
      tableId: task.tableId,
      fieldIds: task.fieldIds,
      cursor: task.cursor,
      ...runLogContext,
    });

    // Parse field IDs
    const fieldIdsResult = task.fieldIds.reduce<Result<FieldId[], DomainError>>(
      (acc, fieldId) =>
        acc.andThen((ids) =>
          FieldId.create(fieldId).map((id) => {
            ids.push(id);
            return ids;
          })
        ),
      ok([])
    );
    if (fieldIdsResult.isErr()) {
      this.logger.error('computed:worker:field_backfill_failed', {
        taskId: task.id,
        error: fieldIdsResult.error.message,
        ...runLogContext,
      });
      const marked = await this.handleTaskFailure(task, fieldIdsResult.error.message, context);
      if (marked && task.attempts + 1 >= task.maxAttempts) {
        await this.notifyPeriodicRefreshFailed(task, fieldIdsResult.error.message);
      }
      return err(fieldIdsResult.error);
    }

    // Parse table ID
    const tableIdResult = TableId.create(task.tableId);
    if (tableIdResult.isErr()) {
      this.logger.error('computed:worker:field_backfill_failed', {
        taskId: task.id,
        error: tableIdResult.error.message,
        ...runLogContext,
      });
      const marked = await this.handleTaskFailure(task, tableIdResult.error.message, context);
      if (marked && task.attempts + 1 >= task.maxAttempts) {
        await this.notifyPeriodicRefreshFailed(task, tableIdResult.error.message);
      }
      return err(tableIdResult.error);
    }

    const baseIdResult = BaseId.create(task.baseId);
    if (baseIdResult.isErr()) return err(baseIdResult.error);
    let fieldCount = 0;
    const stagedContinuations: ContinuationRef[] = [];
    let committedNotifyTargets: FieldBackfillStageEntry[] | undefined;
    let committedPeriodicRefreshMeta: FieldBackfillPeriodicRefreshMeta | undefined;
    let skippedStageReason: string | undefined;
    const completeSkippedStage = (stageContinuations?: ContinuationRef[]) =>
      this.settleSkippedStage({
        task,
        baseId: baseIdResult.value,
        context,
        settle: (settleContext) => this.markTaskDone(task, settleContext),
        continuations: stageContinuations,
      });
    const transactionOutcome = await this.runComputationTransaction(cancellation, async () => {
      committedNotifyTargets = undefined;
      committedPeriodicRefreshMeta = undefined;
      skippedStageReason = undefined;
      const pageStartedAt = performance.now();
      const preparedResult = await this.acquireSharedSchemaLease<LoadTaskTableResult>(
        context,
        baseIdResult.value,
        [tableIdResult.value],
        cancellation?.signal,
        async () => {
          const tableResult = await this.loadActiveTableForTask({
            task,
            tableId: tableIdResult.value,
            context,
            logContext: runLogContext,
            complete: () => completeSkippedStage(stagedContinuations),
          });
          return tableResult.map((value) => ({ value, tableIds: [] }));
        }
      );
      if (preparedResult.isErr()) return err(preparedResult.error);
      const { lease, value: prepared } = preparedResult.value;
      try {
        if (prepared.status !== 'loaded') {
          if (prepared.status === 'completed') {
            skippedStageReason = 'Target table unavailable or inactive during backfill';
          }
          return ok(prepared.status === 'completed');
        }
        const table = prepared.table;
        const fieldsToBackfill: Field[] = [];
        for (const fieldId of fieldIdsResult.value) {
          const fieldResult = table.getField((field) => field.id().equals(fieldId));
          if (fieldResult.isOk()) fieldsToBackfill.push(fieldResult.value);
        }
        fieldCount = fieldsToBackfill.length;
        if (fieldCount === 0) {
          this.logger.warn('computed:worker:field_backfill_no_fields', {
            taskId: task.id,
            ...runLogContext,
          });
          skippedStageReason = 'Target fields removed before backfill';
          return await completeSkippedStage(stagedContinuations);
        }
        return await this.unitOfWork.withTransaction(context, async (txContext) => {
          const timeoutResult = await this.applyTaskStatementTimeout(txContext, runLogContext);
          if (timeoutResult.isErr()) return err(timeoutResult.error);

          // Execute sync backfill for all fields. Whoever queued them has left out the
          // two-way one-many links that need no backfill.
          const backfillAdaptiveKey = `${task.baseId}:${task.tableId}:${fieldsToBackfill
            .map((field) => field.id().toString())
            .join(',')}`;
          const configuredBackfillSize = this.outboxConfig.fieldBackfillBatchSize;
          const backfillSize = this.readAdaptiveBatchSize(
            this.fieldBackfillBatchSizes,
            backfillAdaptiveKey,
            configuredBackfillSize
          );
          const backfillStartedAt = performance.now();
          const backfillResult = await this.backfillService.executeSyncMany(txContext, {
            table,
            fields: fieldsToBackfill,
            includeOneManyTwoWay: true,
            recordBatch: {
              cursor: task.cursor,
              size: backfillSize,
            },
          });
          if (backfillResult.isErr()) return err(backfillResult.error);
          const { batch, fields: backfilledFields } = backfillResult.value;
          const backfillElapsedMs = performance.now() - backfillStartedAt;
          if (
            configuredBackfillSize > ADAPTIVE_MIN_DIRTY_RECORDS &&
            batch?.hasMore &&
            batch.recordCount === backfillSize
          ) {
            this.recordAdaptiveBatchSize(
              this.fieldBackfillBatchSizes,
              backfillAdaptiveKey,
              configuredBackfillSize,
              backfillSize,
              // Shrinking pages cannot amortize fixed metadata and compilation costs.
              backfillResult.value.writeDurationMs ?? backfillElapsedMs
            );
          }

          let pendingContinuation: ContinuationRef | undefined;
          let sameTableNextStage = false;
          let stageNotifyTargetsOnCommit: FieldBackfillStageEntry[] | undefined;
          let periodicRefreshMetaOnCommit: FieldBackfillPeriodicRefreshMeta | undefined;
          if (batch?.hasMore && batch.lastRecordId) {
            const continuation = buildFieldBackfillTaskInput({
              baseId: table.baseId(),
              tableId: table.id(),
              fieldIds: fieldsToBackfill.map((field) => field.id()),
              hasher: this.hasher,
              runId: task.runId,
              estimatedRowCount: task.estimatedRowCount,
              cursor: batch.lastRecordId,
              ...(task.stageChain ? { stageChain: task.stageChain } : {}),
              sourceChangedAt: task.sourceChangedAt,
              stageDepth: (task.stageDepth ?? 0) + 1,
              predecessorTaskId: task.id,
              ...(task.originRunIds?.length ? { originRunIds: task.originRunIds } : {}),
              traceparent: task.traceparent,
              tracestate: task.tracestate,
            });
            // Leave slow pages to the durable wakeup so other writers get a turn.
            const yieldPage = performance.now() - pageStartedAt > ADAPTIVE_BATCH_TARGET_MS;
            const enqueueResult = await this.outbox.enqueueFieldBackfill(
              continuation,
              txContext,
              relayWorkerId && !yieldPage
                ? { relayClaim: { workerId: relayWorkerId, predecessorTaskId: task.id } }
                : undefined
            );
            if (enqueueResult.isErr()) return err(enqueueResult.error);
            if (!yieldPage) {
              pendingContinuation = {
                taskId: enqueueResult.value.taskId,
                ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
              };
            }
          } else if (task.stageChain) {
            const accumulatedTargets = mergeStageNotificationTargets(
              task.stageChain.notifyTargets,
              {
                baseId: table.baseId().toString(),
                tableId: table.id().toString(),
                fieldIds: fieldsToBackfill.map((field) => field.id().toString()),
              }
            );
            const nextStageTask = this.buildNextStageTask(task, table.baseId(), accumulatedTargets);
            if (nextStageTask) {
              const enqueueResult = await this.outbox.enqueueFieldBackfill(
                nextStageTask,
                txContext,
                relayWorkerId
                  ? { relayClaim: { workerId: relayWorkerId, predecessorTaskId: task.id } }
                  : undefined
              );
              if (enqueueResult.isErr()) return err(enqueueResult.error);
              sameTableNextStage = nextStageTask.tableId === task.tableId;
              pendingContinuation = {
                taskId: enqueueResult.value.taskId,
                ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
              };
            } else {
              stageNotifyTargetsOnCommit = accumulatedTargets;
              periodicRefreshMetaOnCommit = task.stageChain.periodicRefresh;
            }
          }

          let backfillHistory: { steps: unknown; edges: unknown } | undefined;
          if (this.outboxConfig.runHistoryEnabled && batch && backfilledFields.length) {
            const fieldIds = backfilledFields.map((field) => field.id().toString());
            const { lockedRecordCount } = batch;
            let cost: ComputedStepCost['cost'] = [];
            // Selected ids advance the cursor even when deleted before the lock.
            if (lockedRecordCount !== undefined) {
              const elapsedMs = backfillElapsedMs / fieldIds.length;
              // Cursor continuations start after this batch. A new sweep may overlap it.
              const requeued = sameTableNextStage && lockedRecordCount > 0 ? null : 0;
              const calculationFingerprint =
                lockedRecordCount > 0 && task.fieldIds.length === 1 && backfilledFields.length === 1
                  ? computedFieldFingerprint(backfilledFields[0]!)
                  : undefined;
              cost = fieldIds.map((fieldId) => ({
                fieldId,
                computed: lockedRecordCount,
                changed: null,
                requeued,
                elapsedMs,
                fullScan: true,
                ...(calculationFingerprint ? { calculationFingerprint } : {}),
              }));
            }
            backfillHistory = {
              steps: [{ tableId: task.tableId, level: 0, fieldIds, cost }],
              edges: [],
            };
          }
          const doneResult = await this.markTaskDone(task, txContext, undefined, backfillHistory);
          if (doneResult.isErr()) return doneResult;
          if (!doneResult.value) {
            // Roll back the relay-claimed continuation so another worker cannot
            // process overlapping cursor batches after this lease is lost.
            return ownershipLost();
          }
          if (pendingContinuation) {
            stagedContinuations.push(pendingContinuation);
          }
          committedNotifyTargets = stageNotifyTargetsOnCommit;
          committedPeriodicRefreshMeta = periodicRefreshMetaOnCommit;

          return ok(true);
        });
      } finally {
        await lease.release();
      }
    });
    if (transactionOutcome.status === 'cancelled') {
      committedNotifyTargets = undefined;
      committedPeriodicRefreshMeta = undefined;
      skippedStageReason = undefined;
      for (const continuation of stagedContinuations) {
        if (continuation.claimed) {
          await this.releaseClaimedTaskForHandoff(
            continuation.claimed,
            context,
            'relay_claim_transaction_cancelled'
          );
        }
      }
      return this.releaseCancelledTask(task, context, transactionOutcome.error);
    }
    const executeResult = transactionOutcome.result;
    if (executeResult.isOk() && continuations) pushAll(continuations, stagedContinuations);

    if (executeResult.isErr()) {
      if (executeResult.error.message === OWNERSHIP_LOST) {
        return ok(false);
      }
      const obsoleteCompletion = await this.completeBackfillWhenTargetsRemoved({
        task,
        tableId: tableIdResult.value,
        attemptedFieldIds: fieldIdsResult.value,
        error: executeResult.error,
        context,
        runLogContext,
        complete: () => completeSkippedStage(continuations),
      });
      if (obsoleteCompletion) {
        if (obsoleteCompletion.isOk() && obsoleteCompletion.value) {
          await this.reportSkippedStage(
            task,
            baseIdResult.value,
            'Target fields removed during backfill',
            context
          );
        }
        return obsoleteCompletion;
      }

      const error = normalizeComputedTaskError(executeResult.error);
      const classified = classifyComputedTaskFailure(error);
      // A chunk statement is built from a table snapshot loaded outside its own
      // transaction, so any concurrent schema change can invalidate it — a field
      // deletion (DROP COLUMN commits before the field's metadata delete) or a
      // conversion that drops and recreates a live field's column. Retrying the
      // missing-column failure within the task's attempt budget gives the next
      // attempt a fresh table load: it either succeeds, or resolves the target as
      // gone and completes above. Exhausting the attempts still dead letters with
      // the classifier's label, which is the honest one for a live field whose
      // physical column is missing.
      const missingColumn = isMissingColumnError(error);
      const failure = missingColumn ? { ...classified, retryable: true } : classified;
      const logFailure = missingColumn
        ? this.logger.warn.bind(this.logger)
        : this.logger.error.bind(this.logger);
      logFailure('computed:worker:field_backfill_failed', {
        taskId: task.id,
        error: error.message,
        ...failure,
        ...(missingColumn ? { retryAgainstFreshSnapshot: true } : {}),
        ...runLogContext,
      });
      const isTerminalFailure = !failure.retryable || task.attempts + 1 >= task.maxAttempts;
      const markFailed = (failureContext: IExecutionContext) =>
        this.markTaskFailed(task, error.message, failureContext, {
          forceDeadLetter: !failure.retryable,
          failure,
          diagnostics: buildFailureDiagnostics(task, error, failure, 'execute_backfill'),
        });
      if (!isTerminalFailure) {
        await markFailed(context);
        return err(error);
      }
      const settled = await this.settleSkippedStage({
        task,
        baseId: baseIdResult.value,
        context,
        settle: markFailed,
        continuations,
      });
      if (settled.isErr()) {
        // Nothing was written. After its lease the task is claimed again or, without attempts left,
        // moved to the dead letters together with its later stages.
        this.logger.error('computed:worker:field_backfill_settle_failed', {
          taskId: task.id,
          error: settled.error.message,
          ...runLogContext,
        });
      } else if (settled.value) {
        await this.reportSkippedStage(task, baseIdResult.value, error.message, context);
      }
      return err(error);
    }

    if (skippedStageReason && executeResult.value) {
      await this.reportSkippedStage(task, baseIdResult.value, skippedStageReason, context);
    }

    if (committedNotifyTargets) {
      await this.publishStageTargets(task, baseIdResult.value, committedNotifyTargets, context);
    }

    if (committedPeriodicRefreshMeta) {
      await this.notifyPeriodicRefreshCompleted(task, committedPeriodicRefreshMeta);
    }

    this.logger.debug('computed:worker:field_backfill_done', {
      taskId: task.id,
      tableId: task.tableId,
      fieldCount,
      cursor: task.cursor,
      ...runLogContext,
    });

    return ok(executeResult.value);
  }

  /**
   * Process a seed task.
   * Seed tasks contain minimal trigger information - we compute the full plan here
   * and then execute it.
   */
  private async processSeedTask(
    task: SeedOutboxItem,
    actorId: ActorId,
    tracer?: ITracer,
    requestId?: string,
    continuations?: ContinuationRef[],
    relayWorkerId?: string,
    cancellation?: ComputedTaskExecutionCancellation
  ): Promise<Result<boolean, DomainError>> {
    const context: IExecutionContext = {
      actorId,
      operationAttribution: startOperationAttribution(),
      tracer,
      requestId,
    };
    const runLogContext = {
      computedRunId: task.runId,
      computedTaskId: task.id,
      taskType: 'seed',
    };
    let failurePhase:
      | 'deserialize_seed_payload'
      | 'set_statement_timeout'
      | 'load_seed_table'
      | 'plan_seed'
      | 'project_activity'
      | 'acquire_locks'
      | 'execute_plan'
      | 'publish_events'
      | 'collect_dirty_seed_groups'
      | 'plan_next_stage'
      | 'enqueue_next_stage'
      | 'enqueue_stage_continuation'
      | 'mark_done' = 'deserialize_seed_payload';
    const logSeedFailure = (
      error: unknown,
      logType:
        | 'computed:worker:seed_failed'
        | 'computed:worker:seed_plan_failed' = 'computed:worker:seed_failed',
      failure?: ComputedTaskFailureClassification
    ) => {
      this.logger.error(logType, {
        taskId: task.id,
        phase: failurePhase,
        seedTableId: task.seedTableId,
        seedRecordCount: task.seedRecordIds.length,
        changedFieldCount: task.changedFieldIds.length,
        ...failure,
        ...toErrorLogFields(error),
        ...runLogContext,
      });
    };

    this.logger.debug('computed:worker:seed_start', {
      taskId: task.id,
      seedTableId: task.seedTableId,
      seedRecordCount: task.seedRecordIds.length,
      changedFieldIds: task.changedFieldIds,
      ...runLogContext,
    });

    // Deserialize seed payload to domain objects
    const seedPayloadResult = deserializeSeedPayload(task);
    if (seedPayloadResult.isErr()) {
      logSeedFailure(seedPayloadResult.error);
      await this.handleTaskFailure(task, seedPayloadResult.error.message, context);
      return err(seedPayloadResult.error);
    }

    const splitResult = await this.splitLargeSeedTask(task, context, runLogContext);
    if (splitResult.isErr()) {
      logSeedFailure(splitResult.error);
      await this.handleTaskFailure(task, splitResult.error.message, context);
      return err(splitResult.error);
    }
    if (splitResult.value) return ok(true);

    const seedData = seedPayloadResult.value;

    const baseIdResult = BaseId.create(task.baseId);
    if (baseIdResult.isErr()) return err(baseIdResult.error);
    type PreparedSeed =
      | Exclude<LoadTaskTableResult, { status: 'loaded' }>
      | { status: 'loaded'; plan: ComputedUpdatePlan };
    let stepCount = 0;
    const stagedContinuations: ContinuationRef[] = [];
    const transactionOutcome = await this.runComputationTransaction(cancellation, async () => {
      const preparedResult = await this.acquireSharedSchemaLease<PreparedSeed>(
        context,
        baseIdResult.value,
        [seedData.seedTableId, ...seedData.extraSeedRecords.map((group) => group.tableId)],
        cancellation?.signal,
        async () => {
          failurePhase = 'load_seed_table';
          const tableResult = await this.loadActiveTableForTask({
            task,
            tableId: seedData.seedTableId,
            context,
            logContext: runLogContext,
          });
          if (tableResult.isErr()) return err(tableResult.error);
          if (tableResult.value.status !== 'loaded') {
            return ok({ value: tableResult.value, tableIds: [] });
          }
          const table = tableResult.value.table;
          failurePhase = 'plan_seed';
          const planResult = await this.planner.planStage(
            {
              baseId: table.baseId(),
              seedTableId: table.id(),
              seedRecordIds: seedData.seedRecordIds,
              extraSeedRecords: seedData.extraSeedRecords,
              capturedDeleteLinkFieldIds:
                seedData.changeType === 'delete' ? seedData.capturedDeleteLinkFieldIds : undefined,
              beforeImageRecords: seedData.beforeImageRecords,
              table,
              changedFieldIds: seedData.changedFieldIds,
              changeType: seedData.changeType,
              cyclePolicy: seedData.cyclePolicy,
              impact: seedData.impact,
            },
            context
          );
          return planResult.map((plan) => ({
            value: { status: 'loaded' as const, plan },
            tableIds: this.getPlanSchemaTableIds(plan),
          }));
        }
      );
      if (preparedResult.isErr()) return err(preparedResult.error);
      const { lease, value: prepared } = preparedResult.value;
      try {
        if (prepared.status !== 'loaded') return ok(prepared.status === 'completed');
        const { plan } = prepared;
        stepCount = plan.steps.length;
        const stageSplit = this.splitPlanForStageBudget(plan);
        const stagePlan = stageSplit.stagePlan;
        failurePhase = 'project_activity';
        const batchProgress = toComputedActivityBatch(task.orchestration);
        const activityResult = await this.outbox.registerPlannedTaskActivity(
          {
            taskId: task.id,
            baseId: plan.baseId.toString(),
            targets: resolveFieldTargetsFromPlan(plan),
            metrics: {
              estimatedComplexity: plan.estimatedComplexity,
              estimatedDirtyRecords: countSeedRecordDtos(task.seedRecordIds, task.extraSeedRecords),
              hasAllTargetRecords: hasAllTargetRecordsEdge(plan.edges),
              ...(batchProgress ? { batchProgress } : {}),
            },
          },
          context
        );
        if (activityResult.isErr()) return err(activityResult.error);
        // Release only after commit/rollback and continuation settlement.
        return await this.unitOfWork.withTransaction(context, async (txContext) => {
          failurePhase = 'set_statement_timeout';
          const timeoutResult = await this.applyTaskStatementTimeout(txContext, runLogContext);
          if (timeoutResult.isErr()) return err(timeoutResult.error);

          // Seed rows carry input fields only. Fence the actual outputs after planning,
          // in the transaction that would write them. Never discard the original seed.
          const targetFieldIds = planTargetFieldIds(plan);
          const pause = await this.pauseRegistry.getActiveFieldPause(targetFieldIds, txContext);
          if (pause.isErr()) return err(pause.error);
          if (pause.value) {
            const released = await this.outbox.releaseForRetry(
              {
                task,
                reason: 'field_paused',
                fieldPause: {
                  scopeId: pause.value.scopeId,
                  resumeAt: pause.value.resumeAt,
                  targetFieldIds,
                },
              },
              txContext
            );
            return released.map(() => false);
          }

          const run = createComputedUpdateRun({
            runId: task.runId,
            totalSteps: plan.steps.length,
            completedStepsBefore: 0,
            phase: 'async',
            taskId: task.id,
          });

          failurePhase = 'acquire_locks';
          const lockOptions = this.resolveTaskLockOptions(task);
          const lockResult = await this.updater.acquireLocks(stagePlan, txContext, {
            logContext: runLogContext,
            ...lockOptions,
          });
          if (lockResult.isErr()) return err(lockResult.error);

          failurePhase = 'execute_plan';
          // Seed tasks are always chain roots: their partial continuations carry
          // this scope forward as computed tasks.
          const ledgerScopeId = task.id;
          const stageExecution = await this.runStageWithinDirtyBudget({
            plan,
            initialSplit: stageSplit,
            context: txContext,
            run,
            taskId: task.id,
            ledgerScopeId,
            lockOptions,
            logContext: runLogContext,
          });
          if (stageExecution.isErr()) return err(stageExecution.error);
          const { split: finalSplit, result: stageChanges, selfReferential } = stageExecution.value;

          // Publish events for computed updates
          const events = buildComputedUpdateEvents(
            stageChanges.changesByStep,
            plan.baseId,
            task.orchestration
          );
          if (events.length > 0) {
            failurePhase = 'publish_events';
            const publishRes = await this.publishComputedUpdateEvents(txContext, events, {
              failed: 'computed:worker:seed_events_publish_failed',
              published: 'computed:worker:seed_events_published',
              deferred: 'computed:worker:seed_events_publish_deferred',
              logContext: runLogContext,
            });
            if (publishRes.isErr()) return err(publishRes.error);
          }

          let stageContinuationFieldIds = collectContinuationFieldIdsFromExecutedSteps(
            plan,
            finalSplit.stagePlan.steps,
            stageChanges.changesByStep,
            stageChanges.rejectedCells
          );
          if (stageChanges.fieldErrors?.length)
            stageContinuationFieldIds = stageContinuationFieldIds.filter(
              (id) => !stageChanges.fieldErrors!.some((entry) => entry.fieldId === id.toString())
            );

          const settleResult = await this.settleStage({
            task,
            plan,
            finalSplit,
            stageChanges,
            continuationFieldIds: stageContinuationFieldIds,
            selfReferential,
            runId: run.runId,
            ledgerScopeId,
            originRunIds: [...run.originRunIds],
            runTotalSteps: plan.steps.length,
            runCompletedStepsBefore: 0,
            stageDepth: 0,
            sourceChangedAt: task.sourceChangedAt,
            orchestration: task.orchestration,
            context: txContext,
            logContext: runLogContext,
            continuations: stagedContinuations,
            relayWorkerId,
            setPhase: (phase) => {
              failurePhase = phase;
            },
          });
          if (settleResult.isErr()) return err(settleResult.error);
          if (settleResult.value.kind === 'done') {
            return settleResult.value.processed ? ok(true) : ownershipLost();
          }
          const { seedGroups, seedAllTableIds } = settleResult.value;

          // Plan next stage if needed
          // If there are no cross-record propagation edges, the plan is purely same-record
          // (e.g. same-table formula chains) and should not enqueue follow-up stages.
          if (plan.edges.length === 0) {
            settleTerminalCosts(stageChanges.stepCosts);
            const doneResult = await this.markTaskDone(
              task,
              txContext,
              stageChanges.rejectedCells,
              this.toMeasuredRunHistoryPlan(plan, stageChanges),
              stageChanges.fieldErrors
            );
            if (doneResult.isErr()) return err(doneResult.error);
            return doneResult.value ? ok(true) : ownershipLost();
          }
          failurePhase = 'plan_next_stage';
          const nextPlanResult = (
            await this.planNextStage(
              plan,
              txContext,
              stageContinuationFieldIds,
              seedGroups,
              seedAllTableIds,
              stageChanges.changesByStep
            )
          ).map((nextPlan) => withoutFailedComputedFields(nextPlan, stageChanges));
          if (nextPlanResult.isErr()) return err(nextPlanResult.error);

          // Enqueue next stage if there is more work (steps, or propagation-only edges)
          // Seed tasks start at depth 0, so the first follow-up is depth 1
          if (nextPlanResult.value.steps.length > 0 || nextPlanResult.value.edges.length > 0) {
            const nextTask = buildOutboxTaskInput({
              plan: nextPlanResult.value,
              dirtyStats: seedGroups.map((group) => ({
                tableId: group.tableId.toString(),
                recordCount: group.recordIds.length,
              })),
              syncMaxLevel: 0,
              hasher: this.hasher,
              runId: run.runId,
              originRunIds: [...run.originRunIds],
              runTotalSteps: plan.steps.length + nextPlanResult.value.steps.length,
              runCompletedStepsBefore: plan.steps.length,
              stageDepth: 1,
              sourceChangedAt: task.sourceChangedAt,
              predecessorTaskId: task.id,
              sourceFieldIds: sourceFieldIdsOf(task),
              orchestration: task.orchestration,
              traceparent: task.traceparent,
              tracestate: task.tracestate,
            });
            // Import seed chunks share a schema, but must not coalesce back into an
            // unbounded planned task. Retries of this predecessor keep the same key.
            if (task.changeType === 'insert') {
              nextTask.planHash = buildContinuationPlanHash(nextTask.planHash, {
                runId: run.runId,
                stageIndex: plan.steps.length,
                predecessorTaskId: task.id,
              });
            }

            failurePhase = 'enqueue_next_stage';
            const enqueueResult = await this.outbox.enqueueOrMerge(
              nextTask,
              txContext,
              relayWorkerId
                ? { relayClaim: { workerId: relayWorkerId, predecessorTaskId: task.id } }
                : undefined
            );
            if (enqueueResult.isErr()) return err(enqueueResult.error);
            settleQueuedCosts(stageChanges, nextTask, enqueueResult.value.merged);
            stagedContinuations.push({
              taskId: enqueueResult.value.taskId,
              ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
            });
          } else {
            settleTerminalCosts(stageChanges.stepCosts);
          }

          // Mark seed task as done
          failurePhase = 'mark_done';
          const doneResult = await this.markTaskDone(
            task,
            txContext,
            stageChanges.rejectedCells,
            this.toMeasuredRunHistoryPlan(plan, stageChanges),
            stageChanges.fieldErrors
          );
          if (doneResult.isErr()) return err(doneResult.error);
          return doneResult.value ? ok(true) : ownershipLost();
        });
      } finally {
        await lease.release();
      }
    });
    if (transactionOutcome.status === 'cancelled') {
      for (const continuation of stagedContinuations) {
        if (continuation.claimed) {
          await this.releaseClaimedTaskForHandoff(
            continuation.claimed,
            context,
            'relay_claim_transaction_cancelled'
          );
        }
      }
      return this.releaseCancelledTask(task, context, transactionOutcome.error);
    }
    const executeResult = transactionOutcome.result;

    if (executeResult.isOk() && continuations) {
      pushAll(continuations, stagedContinuations);
    }
    if (executeResult.isErr()) {
      if (executeResult.error.message === OWNERSHIP_LOST) return ok(false);
      if (isComputedUpdateLockUnavailable(executeResult.error)) {
        await this.releaseTaskForRetry(
          task,
          executeResult.error.message,
          context,
          this.outboxConfig.lockUnavailableRetryDelayMs
        );
        return ok(false);
      }
      const recovered = await this.recoverFromTableLookupFailure({
        task,
        error: executeResult.error,
        context,
        logContext: runLogContext,
        referencedTableIds: [seedData.seedTableId],
      });
      if (recovered.isErr()) {
        logSeedFailure(recovered.error, 'computed:worker:seed_failed');
        await this.handleTaskFailure(task, recovered.error.message, context);
        return err(recovered.error);
      }
      if (recovered.value === 'retried') return ok(false);
      if (recovered.value === 'completed') return ok(true);
      if (recovered.value === 'blocked') return ok(false);
      const error = normalizeComputedTaskError(executeResult.error);
      const failure = classifyComputedTaskFailure(error);
      logSeedFailure(error, 'computed:worker:seed_failed', failure);
      await this.handleTaskFailure(task, error.message, context, {
        forceDeadLetter: !failure.retryable,
        failure,
        diagnostics: buildFailureDiagnostics(task, error, failure, failurePhase),
      });
      return err(error);
    }

    if (!executeResult.value) return ok(false);
    this.logger.debug('computed:worker:seed_done', {
      taskId: task.id,
      seedTableId: task.seedTableId,
      stepCount,
      ...runLogContext,
    });

    return ok(executeResult.value);
  }

  private splitPlanForStageBudget(
    plan: ComputedUpdatePlan,
    dirtyStats?: ReadonlyArray<{ recordCount: number }>,
    options?: { forceOneLevelClamp?: boolean }
  ): ComputedStagePlanSplit {
    // Progress belongs to the exact committed floor partition, not today's
    // adaptive/configured budget. Expanding it can skip untouched sibling steps.
    if (plan.partialStageBudget) {
      return splitComputedPlanForStageBudget(plan, plan.partialStageBudget);
    }
    const dirtyRecordEstimate = (dirtyStats ?? []).reduce(
      (sum, group) => sum + Math.max(0, group.recordCount),
      0
    );
    const baseBudget = {
      maxSteps: this.outboxConfig.stageMaxSteps,
      maxFields: this.outboxConfig.stageMaxFields,
      maxEdges: this.outboxConfig.stageMaxEdges,
    };
    const budget = resolveAdaptiveStageBudget(
      baseBudget,
      {
        estimatedComplexity: plan.estimatedComplexity,
        dirtyRecordEstimate,
        hasSeedAllTables: (plan.seedAllTableIds?.length ?? 0) > 0,
      },
      {
        smallRunComplexityThreshold: this.outboxConfig.stageSmallRunComplexityThreshold,
        smallRunBudgetMultiplier: this.outboxConfig.stageSmallRunBudgetMultiplier,
      }
    );
    let maxSteps = budget.maxSteps;
    // One-level-per-transaction stays the default: a partial dirty batch that
    // also writes a dependent level makes stage-wide settlement ambiguous, and
    // skipping the clamp on estimates previously broke delete/import replans
    // (T6648 / PR #2948). Tiny same-record host formula chains (T6706) and
    // explicit-seed linkTraversal updates and small inserts can skip it:
    // abort-mode overflow writes nothing, then forceOneLevelClamp restores the
    // T6609 boundary. Deletes, bulk inserts, seed-all, and non-traversal edges
    // stay clamped so intermediate stage-output collection can still drive replan.
    const skipOneLevelClamp =
      options?.forceOneLevelClamp !== true &&
      (shouldSkipOneLevelClamp(plan, dirtyRecordEstimate) ||
        !shouldClampToOneDependencyLevel(plan, {
          dirtyRecordEstimate,
          stageMaxDirtyRecords: this.outboxConfig.stageMaxDirtyRecords,
        }));
    // Resolve old/new matches before the target can consume the fallback edge,
    // including deployments that have disabled the dirty-record limit.
    if (
      plan.steps.length > 1 &&
      ((!skipOneLevelClamp && this.outboxConfig.stageMaxDirtyRecords > 0) ||
        plan.edges.some((edge) => edge.pendingMatch))
    ) {
      const firstLevel = Math.min(...plan.steps.map((step) => step.level));
      const firstLevelStepCount = plan.steps.filter((step) => step.level === firstLevel).length;
      const hasLaterLevel = plan.steps.some((step) => step.level > firstLevel);
      if (hasLaterLevel) {
        // A partial dirty batch commits only a subset of the current level's
        // records. Executing a dependent level in that same transaction makes
        // its stage-wide settlement ambiguous: earlier batches may have changed
        // an upstream field while only the final batch's downstream values are
        // current. Commit one dependency level completely before the next one.
        maxSteps = maxSteps > 0 ? Math.min(maxSteps, firstLevelStepCount) : firstLevelStepCount;
      }
    }
    return splitComputedPlanForStageBudget(plan, {
      maxSteps,
      maxFields: budget.maxFields,
      maxEdges: budget.maxEdges,
    });
  }

  /**
   * Execute a stage under the dirty-record budget. When propagation aborts over
   * budget (no steps ran), retry with half as many steps until the stage fits.
   * A single-step floor drains records under the same durable partition so a
   * failed field never moves deferred siblings into already-retired record slots.
   */
  private async runStageWithinDirtyBudget(params: {
    plan: ComputedUpdatePlan;
    initialSplit: ComputedStagePlanSplit;
    context: IExecutionContext;
    run: ComputedUpdateRunContext;
    /** Outbox task id executing this stage. */
    taskId?: string;
    /** Stage-ledger scope: the continuation chain's root task id. */
    ledgerScopeId: string;
    /** Lock mode resolved once per task from its outbox age. */
    lockOptions: { wait: boolean; waitTimeoutMs?: number };
    logContext: Record<string, unknown>;
  }): Promise<
    Result<
      {
        split: ComputedStagePlanSplit;
        result: ComputedUpdateResult;
        selfReferential: boolean;
      },
      DomainError
    >
  > {
    let maxDirtyRecords = this.outboxConfig.stageMaxDirtyRecords;
    let split = params.initialSplit;
    // The field/step allowance covers one statement per field, plus one row lock and one
    // version settlement per step. Additional record slices continue in another stage.
    const maxStatements =
      Math.max(
        this.outboxConfig.stageMaxFields,
        split.stagePlan.steps.reduce((count, step) => count + step.fieldIds.length, 0)
      ) +
      2 * Math.max(this.outboxConfig.stageMaxSteps, split.stagePlan.steps.length, 1);
    const shrinkForStatements = (error: DomainError): boolean => {
      if (error.code !== 'computed.statement_budget_exceeded') return false;
      const observed = error.details?.dirtyRecordCount;
      if (typeof observed !== 'number' || !Number.isFinite(observed) || observed < 1) return false;
      const current = maxDirtyRecords > 0 ? Math.min(maxDirtyRecords, observed + 1) : observed + 1;
      const next = Math.max(2, Math.floor(current / 2));
      if (maxDirtyRecords > 0 && next >= maxDirtyRecords) return false;
      maxDirtyRecords = next;
      this.logger.info('computed:worker:stage_statement_budget_shrink', {
        maxDirtyRecords,
        maxStatements,
        ...params.logContext,
      });
      return true;
    };
    const terminalBudgetError = (error: DomainError): DomainError =>
      error.code === 'computed.statement_budget_exceeded'
        ? domainError.infrastructure({
            code: 'computed.resource_limit',
            message: 'Computation cannot fit one record into the stage work budget',
          })
        : error;
    const finishStage = (
      completedSplit: ComputedStagePlanSplit,
      result: ComputedUpdateResult,
      selfReferential: boolean
    ): Result<
      { split: ComputedStagePlanSplit; result: ComputedUpdateResult; selfReferential: boolean },
      DomainError
    > => {
      if (params.plan.terminalFieldErrors?.length) {
        result.fieldErrors = [
          ...new Map(
            [...params.plan.terminalFieldErrors, ...(result.fieldErrors ?? [])].map((entry) => [
              entry.fieldId,
              entry,
            ])
          ).values(),
        ];
      }
      if (result.fieldErrors?.length) {
        withoutFailedComputedFields(params.plan, result);
        if (completedSplit.deferred) {
          const remainder = withoutFailedComputedFields(
            { ...params.plan, ...completedSplit.deferred },
            result
          );
          completedSplit.deferred =
            remainder.steps.length || remainder.edges.length
              ? {
                  steps: remainder.steps,
                  edges: remainder.edges,
                  sameTableBatches: remainder.sameTableBatches,
                }
              : null;
        }
      }
      return ok({ split: completedSplit, result, selfReferential });
    };
    for (;;) {
      const stepCount = split.stagePlan.steps.length;
      const valueFrontier = { tableIds: stageValueFrontierTableIds(split) };
      if (maxDirtyRecords <= 0) {
        const result = await this.updater.execute(split.stagePlan, params.context, params.run, {
          ...ASYNC_COMPUTED_EXECUTE_OPTIONS,
          measureCost: this.outboxConfig.runHistoryEnabled,
          lockWait: params.lockOptions.wait,
          lockWaitTimeoutMs: params.lockOptions.waitTimeoutMs,
          maxStatements,
          valueFrontier,
          // Continuations may still carry stage-ledger state (e.g. after a
          // budget config change); the ledger frontier must drain even
          // unbudgeted.
          ledgerScopeId: params.ledgerScopeId,
        });
        if (result.isErr()) {
          if (shrinkForStatements(result.error)) continue;
          return err(terminalBudgetError(result.error));
        }
        return finishStage(split, result.value, false);
      }

      if (stepCount <= 1) {
        // Floor: batch the single step by target records — a record's computed value
        // depends only on its own sources, so executing a partial dirty set is safe.
        // Potentially recursive plans (the floor table feeds itself) additionally carry
        // this batch's processed rows as next-batch seeds (the frontier), so later
        // generations stay reachable while the exclusion set keeps every batch's
        // budget slots reserved for genuinely-new rows.
        const frontierSourceTableIds = [
          ...new Set(split.stagePlan.steps.map((step) => step.tableId.toString())),
        ].filter((tableKey) => isTableSelfReachable(tableKey, split.stagePlan.edges));
        const selfReferential =
          frontierSourceTableIds.length > 0 && !isTerminalSelfLookupStage(split.stagePlan);
        if (selfReferential) {
          this.logger.info('computed:worker:stage_dirty_budget_floor_self_referential', {
            maxDirtyRecords,
            ...params.logContext,
          });
        }
        // Enter the queue regime before the first partial batch: explicit seeds
        // migrate into the run ledger's frontier queue HEAD, so every batch —
        // including the first — stays inside the shared stageMaxDirtyRecords
        // pool (the batch seeds only the queue's budget-bounded head; retirement
        // follows the consumed-head seq rule). The push is part of the stage
        // transaction: it rolls back with a failed batch and is idempotent on
        // retry via the ledger's primary key.
        const migratedSeedGroups = mergeComputedSeedGroups(
          split.stagePlan.seedRecordIds.length > 0
            ? [
                {
                  tableId: split.stagePlan.seedTableId,
                  recordIds: split.stagePlan.seedRecordIds,
                },
              ]
            : [],
          split.stagePlan.extraSeedRecords
        );
        let floorSplit: ComputedStagePlanSplit = split;
        // New seed-all stages establish the marker before consumption. Never certify
        // an already-partial legacy task from the frontier remaining after retirement.
        if (migratedSeedGroups.length > 0 || !params.plan.partialStageBudget) {
          const pushResult = await this.updater.pushStageLedgerFrontierSeeds(
            params.context,
            params.ledgerScopeId,
            migratedSeedGroups
          );
          if (pushResult.isErr()) return err(pushResult.error);
        }
        if (migratedSeedGroups.length > 0) {
          this.logger.debug('computed:worker:seeds_migrated_to_ledger', {
            ledgerScopeId: params.ledgerScopeId,
            migratedSeedGroups: migratedSeedGroups.map((group) => ({
              tableId: group.tableId.toString(),
              recordIds: group.recordIds.map((recordId) => recordId.toString()),
            })),
            ...params.logContext,
          });
          floorSplit = {
            ...split,
            stagePlan: {
              ...split.stagePlan,
              seedRecordIds: [],
              extraSeedRecords: [],
            },
          };
        }
        // Only the floor's dirty-row limit adapts. Abort-mode probes and the
        // durable partialStageBudget still choose exactly the same plan partition.
        const fullScanAdaptive =
          maxDirtyRecords > ADAPTIVE_MIN_DIRTY_RECORDS && this.isRegularFullScanPlan(params.plan);
        const batchDirtyBudget = fullScanAdaptive
          ? Math.min(
              maxDirtyRecords,
              this.readAdaptiveBatchSize(
                this.fullScanDirtyBudgets,
                params.ledgerScopeId,
                this.outboxConfig.stageMaxDirtyRecords
              )
            )
          : maxDirtyRecords;
        const startedAt = fullScanAdaptive ? performance.now() : 0;
        const result = await this.updater.execute(
          floorSplit.stagePlan,
          params.context,
          params.run,
          {
            ...ASYNC_COMPUTED_EXECUTE_OPTIONS,
            measureCost: this.outboxConfig.runHistoryEnabled,
            lockWait: params.lockOptions.wait,
            lockWaitTimeoutMs: params.lockOptions.waitTimeoutMs,
            maxStatements,
            valueFrontier,
            maxDirtyRecords: batchDirtyBudget,
            dirtyBudgetMode: 'partial' as const,
            ledgerScopeId: params.ledgerScopeId,
            preserveConsumedFrontier: floorSplit.deferred !== null,
            retireIrrelevantFrontier:
              migratedSeedGroups.length > 0 ||
              !params.plan.partialStageBudget ||
              params.ledgerScopeId === params.taskId ||
              split.stagePlan.steps.length < params.initialSplit.stagePlan.steps.length,
          }
        );
        if (result.isErr()) {
          if (shrinkForStatements(result.error)) continue;
          return err(terminalBudgetError(result.error));
        }
        if (fullScanAdaptive && result.value.dirtyBudget?.status === 'partial') {
          this.recordAdaptiveBatchSize(
            this.fullScanDirtyBudgets,
            params.ledgerScopeId,
            this.outboxConfig.stageMaxDirtyRecords,
            batchDirtyBudget,
            performance.now() - startedAt
          );
        }
        return finishStage(floorSplit, result.value, selfReferential);
      }

      const result = await this.updater.execute(split.stagePlan, params.context, params.run, {
        ...ASYNC_COMPUTED_EXECUTE_OPTIONS,
        measureCost: this.outboxConfig.runHistoryEnabled,
        lockWait: params.lockOptions.wait,
        lockWaitTimeoutMs: params.lockOptions.waitTimeoutMs,
        maxStatements,
        valueFrontier,
        maxDirtyRecords,
        dirtyBudgetMode: 'abort',
        ledgerScopeId: params.ledgerScopeId,
      });
      if (result.isErr()) {
        if (shrinkForStatements(result.error)) continue;
        return err(terminalBudgetError(result.error));
      }
      const dirtyBudget = result.value.dirtyBudget;
      if (dirtyBudget?.status !== 'exceeded') {
        return finishStage(split, result.value, false);
      }

      const executedLevels = new Set(split.stagePlan.steps.map((step) => step.level));
      if (executedLevels.size > 1) {
        this.logger.info('computed:worker:stage_dirty_budget_reclamp', {
          stepCount,
          maxDirtyRecords,
          dirtyRecordsAtAbort: dirtyBudget.dirtyRecordsAtAbort,
          ...params.logContext,
        });
        split = this.splitPlanForStageBudget(params.plan, undefined, { forceOneLevelClamp: true });
        continue;
      }

      const shrinkBudget = {
        maxSteps: Math.max(1, Math.floor(stepCount / 2)),
        maxFields: this.outboxConfig.stageMaxFields,
        maxEdges: this.outboxConfig.stageMaxEdges,
      };
      this.logger.info('computed:worker:stage_dirty_budget_shrink', {
        stepCount,
        nextMaxSteps: shrinkBudget.maxSteps,
        maxDirtyRecords,
        dirtyRecordsAtAbort: dirtyBudget.dirtyRecordsAtAbort,
        ...params.logContext,
      });
      split = splitComputedPlanForStageBudget(params.plan, shrinkBudget);
    }
  }

  /**
   * Shared stage settlement for both worker task kinds: collect the stage's dirty
   * outputs and finish partial batches and deferred continuations in place. Returns
   * 'continue' with the merged seed groups when the caller should proceed to its
   * own next-stage planning.
   */
  private async settleStage(params: {
    task: AnyOutboxItem;
    plan: ComputedUpdatePlan;
    finalSplit: ComputedStagePlanSplit;
    stageChanges: ComputedUpdateResult;
    /** Actual output fields accumulated across every partial batch in this stage. */
    continuationFieldIds: ReadonlyArray<FieldId>;
    selfReferential: boolean;
    /** Collect scope when the stage ran whole (no deferral, no partial batch). */
    fallbackCollectTableIds?: ReadonlyArray<TableId>;
    runId: string;
    /** Stage-ledger scope: the continuation chain's root task id. */
    ledgerScopeId: string;
    originRunIds: ReadonlyArray<string>;
    runTotalSteps: number;
    /** Run progress before this stage executed. */
    runCompletedStepsBefore: number;
    stageDepth: number;
    /** Earliest source-mutation time, carried to continuations for lineage. */
    sourceChangedAt?: Date;
    orchestration?: ComputedRealtimeOrchestrationDto;
    context: IExecutionContext;
    logContext: Record<string, unknown>;
    continuations?: ContinuationRef[];
    /** When set, stage continuations are relay-claimed for this worker. */
    relayWorkerId?: string;
    setPhase: (
      phase: 'collect_dirty_seed_groups' | 'enqueue_stage_continuation' | 'mark_done'
    ) => void;
  }): Promise<
    Result<
      | { kind: 'done'; processed: boolean }
      | {
          kind: 'continue';
          seedGroups: ComputedSeedGroup[];
          seedAllTableIds: TableId[];
          completedStepsAfter: number;
        },
      DomainError
    >
  > {
    const { finalSplit, stageChanges, plan } = params;
    const finalStagePlan = finalSplit.stagePlan;
    const partialOutcome =
      stageChanges.dirtyBudget?.status === 'partial' ? stageChanges.dirtyBudget : undefined;
    const completedStepsAfter =
      params.runCompletedStepsBefore + (partialOutcome ? 0 : finalStagePlan.steps.length);

    params.setPhase('collect_dirty_seed_groups');
    // Stage OUTPUT tables: step tables plus propagation target tables. Edge-only
    // stages (orphan-edge continuations) have no steps at all — their outputs
    // live entirely in the edges' target tables, which must still feed the
    // exclusion ledger (partial batches) and the completed-stage collection.
    const stageStepTables = [
      ...new Map([
        ...finalStagePlan.steps.map((step) => [step.tableId.toString(), step.tableId] as const),
        ...finalStagePlan.edges.map((edge) => [edge.toTableId.toString(), edge.toTableId] as const),
      ]).values(),
    ];
    // Whole-table SOURCE progress is tracked by per-table cursors (advanced only
    // when the slice's propagation completed), so the exclusion ledger only ever
    // holds processed TARGET rows from the stage's step tables.
    const propagationTruncated =
      partialOutcome !== undefined &&
      (partialOutcome.truncated === 'propagation' || partialOutcome.truncated === 'both');
    // One lifecycle decision drives frontier retirement AND collection: while
    // deferred edge chunks remain, consumed sources carry forward.
    const settlementMode = finalSplit.deferred !== null ? 'carry-sources' : 'stage-final';

    if (partialOutcome) {
      // The frontier is a seq-ordered queue in the run ledger: each batch seeds
      // only its budget-bounded HEAD. If propagation completed, exactly the
      // consumed head retires; otherwise the queue stays (the head re-seeds next
      // batch and progresses via target exclusions). Settlement is SQL-side —
      // no record ids cross into JS:
      // - self-referential stages append rows NEW this batch (dirty step-table
      //   rows not yet excluded) to the queue tail;
      // - every processed step-table row joins the exclusion ledger.
      const frontierSourceTableIds = params.selfReferential
        ? [...new Set(stageStepTables.map((tableId) => tableId.toString()))].filter((tableKey) =>
            isTableSelfReachable(tableKey, finalSplit.stagePlan.edges)
          )
        : [];
      const ledgerResult = await this.updater.settleStageLedgerPartialBatch(params.context, {
        scopeId: params.ledgerScopeId,
        stepTableIds: stageStepTables,
        appendFrontier: params.selfReferential,
        measureCost: Boolean(stageChanges.stepCosts?.length),
        ...(frontierSourceTableIds.length > 0 ? { frontierSourceTableIds } : {}),
        retireFrontierUpToSeq:
          !propagationTruncated && partialOutcome.frontierMaxSeq !== undefined
            ? partialOutcome.frontierMaxSeq
            : null,
        settlementMode,
      });
      if (ledgerResult.isErr()) return err(ledgerResult.error);
      for (const { tableId, cost } of stageChanges.stepCosts ?? []) {
        const added = ledgerResult.value.newFrontierRowsByTable?.get(tableId) ?? 0;
        const dirty = ledgerResult.value.processedByTable.find((row) => row.tableId === tableId);
        // The final batch can seed deferred steps from this batch's exclusion
        // ledger, even when this batch inserted no frontier rows.
        const maySeedLater =
          finalSplit.deferred &&
          (finalSplit.deferred.steps.some((step) => step.tableId.toString() === tableId) ||
            finalSplit.deferred.edges.some((edge) => edge.fromTableId.toString() === tableId));
        for (const field of cost) {
          // The INSERT's output is a subset of this batch's dirty rows. A
          // complete field evaluation proves that every inserted row was computed.
          if (field.computed === 0 || ledgerResult.value.newFrontierRows === 0) {
            field.requeued = 0;
          } else if (ledgerResult.value.newFrontierRowsByTable) {
            field.requeued = added === 0 || field.computed === dirty?.recordCount ? added : null;
          }
          if (maySeedLater && field.requeued !== field.computed) field.requeued = null;
        }
      }
      // Whole-table seeding progress: cursors advance only once the slice's
      // propagation completed; a truncated slice re-seeds from the old cursor.
      const seedAllCursors = propagationTruncated
        ? plan.seedAllCursors
        : (partialOutcome.seedAllCursors ?? plan.seedAllCursors);
      // Normalize every whole-table-seeded source (explicit seed-all and the
      // implicit schema-update case alike, as reported by the batch itself) to
      // explicit seedAllTableIds: continuations must not re-derive the implicit
      // classification once seeds have migrated into the frontier queue.
      const wholeTableSeedTables = mergeSeedAllTableIdLists(
        plan.seedAllTableIds ?? [],
        partialOutcome.wholeTableSeedTables ?? []
      );
      const finishResult = await this.finishStageWithPartialBatch({
        historyStage: finalStagePlan,
        task: params.task,
        setPhase: params.setPhase,
        plan,
        partialStageBudget: {
          maxSteps: 1,
          maxFields: finalStagePlan.steps.reduce((count, step) => count + step.fieldIds.length, 0),
          maxEdges: finalStagePlan.edges.length,
        },
        continuations: params.continuations,
        relayWorkerId: params.relayWorkerId,
        affectedFieldIds: params.continuationFieldIds.map((fieldId) => fieldId.toString()),
        processedStats: ledgerResult.value.processedByTable,
        ledgerStats: {
          newFrontierRows: ledgerResult.value.newFrontierRows,
          retiredFrontierRows: ledgerResult.value.retiredFrontierRows,
        },
        seedAllTableIds: wholeTableSeedTables,
        seedAllCursors,
        runId: params.runId,
        ledgerScopeId: params.ledgerScopeId,
        originRunIds: params.originRunIds,
        runTotalSteps: params.runTotalSteps,
        runCompletedStepsBefore: completedStepsAfter,
        stageDepth: params.stageDepth,
        sourceChangedAt: params.sourceChangedAt,
        orchestration: params.orchestration,
        context: params.context,
        logContext: params.logContext,
        stageChanges,
        rejectedCells: stageChanges.rejectedCells,
        fieldErrors: stageChanges.fieldErrors,
      });
      if (finishResult.isErr()) return err(finishResult.error);
      return ok({ kind: 'done', processed: finishResult.value });
    }

    // Stage completed. Records processed by earlier partial batches are real
    // dirty outputs of the stage and re-enter follow-up planning as seeds. The
    // collection runs over the union of the dirty temp table and the exclusion
    // ledger WITHOUT materializing it anywhere (no fold back into the
    // transaction), keeping the final batch inside the dirty budget; per-table
    // counts pick seed-all vs exact-id representation and the total exact ids
    // are hard-capped. The stage's ledger state drops with it.
    // Preserve inputs for both deferred edges and same-record steps. A sibling
    // stage can consume a table's migrated seeds without computing that table;
    // same-record dependencies have no edge to retain them before ledger cleanup.
    const deferredSeedTables = finalSplit.deferred
      ? [
          ...new Map([
            ...finalSplit.deferred.edges.map(
              (edge) => [edge.fromTableId.toString(), edge.fromTableId] as const
            ),
            ...finalSplit.deferred.steps.map(
              (step) => [step.tableId.toString(), step.tableId] as const
            ),
          ]).values(),
        ]
      : [];
    const dirtyCollectionTableIds = finalSplit.deferred
      ? [
          ...new Map(
            [...stageStepTables, ...deferredSeedTables].map(
              (tableId) => [tableId.toString(), tableId] as const
            )
          ).values(),
        ]
      : (params.fallbackCollectTableIds ?? stageStepTables);
    const stageStepTableSet = new Set(stageStepTables.map((tableId) => tableId.toString()));
    const stageEdgeTargetTableSet = new Set(
      finalSplit.stagePlan.edges.map((edge) => edge.toTableId.toString())
    );
    const carriedSourceTableIds = finalSplit.deferred
      ? deferredSeedTables
          .map((tableId) => tableId.toString())
          .filter(
            (tableId) => !stageStepTableSet.has(tableId) && !stageEdgeTargetTableSet.has(tableId)
          )
      : [];
    const seedGroupsResult = await this.updater.collectStageOutputSeedGroups(params.context, {
      scopeId: params.ledgerScopeId,
      tableIds: dirtyCollectionTableIds,
      seedAllThreshold: this.outboxConfig.stageSeedAllThreshold || undefined,
      exactIdsTotalCap: this.outboxConfig.stageMaxCollectedSeedIds,
      settlementMode,
      ...(finalSplit.deferred
        ? {
            valueFrontierFields: deferredValueFrontierFields(finalSplit.deferred),
            allowConsumedPruning: true,
            ...(carriedSourceTableIds.length > 0 ? { carriedSourceTableIds } : {}),
          }
        : {}),
    });
    if (seedGroupsResult.isErr()) return err(seedGroupsResult.error);
    const { groups: seedGroups, seedAllTableIds, valuePrunedTableIds } = seedGroupsResult.value;
    const clearResult = await this.updater.clearTaskStageLedger(
      params.context,
      params.ledgerScopeId
    );
    if (clearResult.isErr()) return err(clearResult.error);

    if (finalSplit.deferred) {
      let deferred = finalSplit.deferred;
      let continuationSeeds = seedGroups;
      if (deferred.edges.some((edge) => edge.pendingMatch)) {
        const resolved = await resolveDeferredMatches({
          plan,
          stage: finalStagePlan,
          deferred,
          result: stageChanges,
          context: params.context,
          repository: this.tableRepository,
          limit:
            this.outboxConfig.stageMaxCollectedSeedIds -
            seedGroups.reduce((total, group) => total + group.recordIds.length, 0),
        });
        if (resolved.isErr()) return err(resolved.error);
        if (resolved.value.skip) {
          params.setPhase('mark_done');
          settleTerminalCosts(stageChanges.stepCosts);
          const done = await this.markTaskDone(
            params.task,
            params.context,
            stageChanges.rejectedCells,
            this.toMeasuredRunHistoryPlan(plan, stageChanges, finalStagePlan),
            stageChanges.fieldErrors
          );
          if (done.isErr()) return err(done.error);
          return ok({ kind: 'done', processed: done.value });
        }
        deferred = resolved.value.deferred;
        if (resolved.value.targets.length) {
          continuationSeeds = mergeComputedSeedGroups(seedGroups, resolved.value.targets);
        }
      }
      const finishResult = await this.finishStageWithContinuation({
        historyStage: finalStagePlan,
        task: params.task,
        setPhase: params.setPhase,
        plan: { ...plan, terminalFieldErrors: stageChanges.fieldErrors },
        deferred,
        valuePrunedTableIds,
        seedGroups: continuationSeeds,
        seedAllTableIds,
        runId: params.runId,
        originRunIds: params.originRunIds,
        runTotalSteps: params.runTotalSteps,
        runCompletedStepsBefore: completedStepsAfter,
        stageDepth: params.stageDepth,
        sourceChangedAt: params.sourceChangedAt,
        orchestration: params.orchestration,
        context: params.context,
        logContext: params.logContext,
        continuations: params.continuations,
        relayWorkerId: params.relayWorkerId,
        stageChanges,
        rejectedCells: stageChanges.rejectedCells,
        fieldErrors: stageChanges.fieldErrors,
      });
      if (finishResult.isErr()) return err(finishResult.error);
      return ok({ kind: 'done', processed: finishResult.value });
    }

    return ok({ kind: 'continue', seedGroups, seedAllTableIds, completedStepsAfter });
  }

  /**
   * Shared tail for a partial floor batch: the batch's outputs are already in
   * the run ledger (SQL-side settlement), so the continuation is the same plan
   * with only O(1) durable state — seed-all tables, cursors, and the lineage
   * hash. The step is not complete, so run progress does not advance.
   */
  private async finishStageWithPartialBatch(params: {
    historyStage: ComputedUpdatePlan;
    continuations?: ContinuationRef[];
    /** When set, the continuation is relay-claimed for this worker. */
    relayWorkerId?: string;
    task: AnyOutboxItem;
    setPhase: (phase: 'enqueue_stage_continuation' | 'mark_done') => void;
    plan: ComputedUpdatePlan;
    /** Bounded by schema width; never grows with the stage's record fan-out. */
    partialStageBudget: NonNullable<ComputedUpdatePlan['partialStageBudget']>;
    affectedFieldIds: ReadonlyArray<string>;
    /** Per-table processed counts from the batch's ledger settlement. */
    processedStats: ReadonlyArray<{ tableId: string; recordCount: number }>;
    /** Ledger movement counts, logged for observability. */
    ledgerStats?: { newFrontierRows: number; retiredFrontierRows: number };
    /** Whole-table seed tables, normalized to explicit form on continuations. */
    seedAllTableIds?: ReadonlyArray<TableId>;
    /** Whole-table seeding resume cursors to persist on the continuation. */
    seedAllCursors?: Readonly<Record<string, string>>;
    runId: string;
    /** Stage-ledger scope carried to the continuation so the chain stays keyed. */
    ledgerScopeId: string;
    originRunIds: ReadonlyArray<string>;
    runTotalSteps: number;
    runCompletedStepsBefore: number;
    stageDepth: number;
    /** Earliest source-mutation time, carried to the continuation for lineage. */
    sourceChangedAt?: Date;
    orchestration?: ComputedRealtimeOrchestrationDto;
    context: IExecutionContext;
    logContext: Record<string, unknown>;
    stageChanges: ComputedUpdateResult;
    rejectedCells?: ReadonlyArray<ComputedCellLimitRejection>;
    fieldErrors?: ReadonlyArray<ComputedActivityFieldError>;
  }): Promise<Result<boolean, DomainError>> {
    params.setPhase('enqueue_stage_continuation');
    const seedAllTableIds = params.seedAllTableIds ?? params.plan.seedAllTableIds;
    const continuationPlan: ComputedUpdatePlan = {
      ...params.plan,
      // Keep the original partition: deleting failed fields here could shift
      // deferred same-table fields into this stage's existing exclusion ledger.
      terminalFieldErrors: params.fieldErrors,
      ledgerScopeId: params.ledgerScopeId,
      partialStageBudget: params.partialStageBudget,
      seedAllTableIds: seedAllTableIds && seedAllTableIds.length > 0 ? seedAllTableIds : undefined,
      seedAllCursors: params.seedAllCursors,
      // Explicit seeds live in the ledger queue (or retired with it) on partial
      // batches.
      seedRecordIds: [],
      extraSeedRecords: [],
    };
    const builtTask = buildOutboxTaskInput({
      plan: continuationPlan,
      dirtyStats: [...params.processedStats],
      syncMaxLevel: 0,
      hasher: this.hasher,
      runId: params.runId,
      originRunIds: [...params.originRunIds],
      runTotalSteps: params.runTotalSteps,
      runCompletedStepsBefore: params.runCompletedStepsBefore,
      stageDepth: params.stageDepth,
      sourceChangedAt: params.sourceChangedAt,
      predecessorTaskId: params.task.id,
      orchestration: params.orchestration,
      sourceFieldIds: sourceFieldIdsOf(params.task),
      traceparent: params.task.traceparent,
      tracestate: params.task.tracestate,
    });
    const nextTask = {
      ...builtTask,
      partialOutputFieldIds: params.affectedFieldIds,
      planHash: buildContinuationPlanHash(builtTask.planHash, {
        runId: params.runId,
        stageIndex: params.runCompletedStepsBefore,
        predecessorTaskId: params.task.id,
      }),
    };

    const enqueueResult = await this.outbox.enqueueOrMerge(
      nextTask,
      params.context,
      params.relayWorkerId
        ? { relayClaim: { workerId: params.relayWorkerId, predecessorTaskId: params.task.id } }
        : undefined
    );
    if (enqueueResult.isErr()) return err(enqueueResult.error);
    params.continuations?.push({
      taskId: enqueueResult.value.taskId,
      ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
    });

    this.logger.info('computed:worker:stage_partial_batch_enqueued', {
      continuationTaskId: enqueueResult.value.taskId,
      processedRecordCount: params.processedStats.reduce(
        (sum, group) => sum + group.recordCount,
        0
      ),
      newFrontierRows: params.ledgerStats?.newFrontierRows,
      retiredFrontierRows: params.ledgerStats?.retiredFrontierRows,
      ...params.logContext,
    });

    params.setPhase('mark_done');
    const doneResult = await this.markTaskDone(
      params.task,
      params.context,
      params.rejectedCells,
      this.toMeasuredRunHistoryPlan(params.plan, params.stageChanges, params.historyStage),
      params.fieldErrors
    );
    if (doneResult.isErr()) return err(doneResult.error);
    return ok(doneResult.value);
  }

  /**
   * Shared tail for both worker task kinds: enqueue the stage continuation and mark
   * the current task done inside the caller's transaction. Returns markDone's outcome.
   */
  private async finishStageWithContinuation(
    params: Omit<
      Parameters<ComputedUpdateWorker['enqueueStageContinuation']>[0],
      'predecessorTaskId'
    > & {
      historyStage: ComputedUpdatePlan;
      task: AnyOutboxItem;
      setPhase: (phase: 'enqueue_stage_continuation' | 'mark_done') => void;
      stageChanges: ComputedUpdateResult;
      rejectedCells?: ReadonlyArray<ComputedCellLimitRejection>;
      fieldErrors?: ReadonlyArray<ComputedActivityFieldError>;
    }
  ): Promise<Result<boolean, DomainError>> {
    params.setPhase('enqueue_stage_continuation');
    const continuationResult = await this.enqueueStageContinuation({
      ...params,
      predecessorTaskId: params.task.id,
      sourceFieldIds: sourceFieldIdsOf(params.task),
      traceparent: params.task.traceparent,
      tracestate: params.task.tracestate,
    });
    if (continuationResult.isErr()) return err(continuationResult.error);
    if (continuationResult.value) {
      settleQueuedCosts(
        params.stageChanges,
        continuationResult.value.task,
        continuationResult.value.merged
      );
    } else {
      settleTerminalCosts(params.stageChanges.stepCosts);
    }

    params.setPhase('mark_done');
    const doneResult = await this.markTaskDone(
      params.task,
      params.context,
      params.rejectedCells,
      this.toMeasuredRunHistoryPlan(params.plan, params.stageChanges, params.historyStage),
      params.fieldErrors
    );
    if (doneResult.isErr()) return err(doneResult.error);
    return ok(doneResult.value);
  }

  /**
   * Enqueue the deferred remainder of a budget-split plan as a follow-up outbox task.
   * Must run inside the same transaction that commits the executed stage and marks the
   * current task done, so the continuation exists iff the stage's writes are durable.
   */
  private async enqueueStageContinuation(params: {
    continuations?: ContinuationRef[];
    /** When set, the continuation is relay-claimed for this worker. */
    relayWorkerId?: string;
    plan: ComputedUpdatePlan;
    deferred: NonNullable<ComputedStagePlanSplit['deferred']>;
    valuePrunedTableIds?: ReadonlyArray<string>;
    seedGroups: ReadonlyArray<ComputedSeedGroup>;
    seedAllTableIds: ReadonlyArray<TableId>;
    runId: string;
    originRunIds: ReadonlyArray<string>;
    runTotalSteps: number;
    runCompletedStepsBefore: number;
    stageDepth: number;
    /** Earliest source-mutation time, carried to the continuation for lineage. */
    sourceChangedAt?: Date;
    sourceFieldIds?: ReadonlyArray<string>;
    predecessorTaskId: string;
    orchestration?: ComputedRealtimeOrchestrationDto;
    traceparent?: string;
    tracestate?: string;
    context: IExecutionContext;
    logContext: Record<string, unknown>;
  }): Promise<
    Result<{ task: ComputedUpdateOutboxTaskInput; merged: boolean } | undefined, DomainError>
  > {
    const pruned = new Set(params.valuePrunedTableIds);
    const seedPlan = pruned.size
      ? {
          ...params.plan,
          seedRecordIds: pruned.has(params.plan.seedTableId.toString())
            ? []
            : params.plan.seedRecordIds,
          extraSeedRecords: params.plan.extraSeedRecords.filter(
            (group) => !pruned.has(group.tableId.toString())
          ),
          seedAllTableIds: params.plan.seedAllTableIds?.filter(
            (tableId) => !pruned.has(tableId.toString())
          ),
        }
      : params.plan;
    if (
      pruned.size &&
      !seedPlan.seedRecordIds.length &&
      !seedPlan.extraSeedRecords.some((group) => group.recordIds.length) &&
      !seedPlan.seedAllTableIds?.length &&
      !params.seedGroups.some((group) => group.recordIds.length) &&
      !params.seedAllTableIds.length
    ) {
      // An explicit proof of zero changed sources is not schema initialization.
      // Do not enqueue an empty plan, which historically means seed everything.
      this.logger.info('computed:value_frontier:deferred_no_changed_sources', {
        ...params.logContext,
      });
      return ok(undefined);
    }
    const continuationPlan = buildDeferredStagePlan({
      plan: seedPlan,
      deferred: params.deferred,
      dirtySeedGroups: params.seedGroups,
      dirtySeedAllTableIds: params.seedAllTableIds,
    });

    const builtTask = buildOutboxTaskInput({
      plan: continuationPlan,
      dirtyStats: params.seedGroups.map((group) => ({
        tableId: group.tableId.toString(),
        recordCount: group.recordIds.length,
      })),
      syncMaxLevel: 0,
      hasher: this.hasher,
      runId: params.runId,
      originRunIds: [...params.originRunIds],
      // Field-split stages can execute more step-slices than the original plan
      // counted; keep the total ahead of completed so progress never overflows.
      runTotalSteps: Math.max(
        params.runTotalSteps,
        params.runCompletedStepsBefore + params.deferred.steps.length
      ),
      runCompletedStepsBefore: params.runCompletedStepsBefore,
      stageDepth: params.stageDepth,
      sourceChangedAt: params.sourceChangedAt,
      predecessorTaskId: params.predecessorTaskId,
      sourceFieldIds: params.sourceFieldIds,
      orchestration: params.orchestration,
      traceparent: params.traceparent,
      tracestate: params.tracestate,
    });
    const nextTask = {
      ...builtTask,
      planHash: buildContinuationPlanHash(builtTask.planHash, {
        runId: params.runId,
        stageIndex: params.runCompletedStepsBefore,
        predecessorTaskId: params.predecessorTaskId,
      }),
    };

    const enqueueResult = await this.outbox.enqueueOrMerge(
      nextTask,
      params.context,
      params.relayWorkerId
        ? {
            relayClaim: {
              workerId: params.relayWorkerId,
              predecessorTaskId: params.predecessorTaskId,
            },
          }
        : undefined
    );
    if (enqueueResult.isErr()) return err(enqueueResult.error);
    params.continuations?.push({
      taskId: enqueueResult.value.taskId,
      ...(enqueueResult.value.claimed ? { claimed: enqueueResult.value.claimed } : {}),
    });

    this.logger.info('computed:worker:stage_continuation_enqueued', {
      continuationTaskId: enqueueResult.value.taskId,
      merged: enqueueResult.value.merged,
      executedSteps: params.runCompletedStepsBefore,
      deferredSteps: params.deferred.steps.length,
      deferredEdges: params.deferred.edges.length,
      continuationSeedGroups: continuationPlan.extraSeedRecords.length,
      continuationSeedAllTables: continuationPlan.seedAllTableIds?.length ?? 0,
      ...params.logContext,
    });
    return ok({ task: nextTask, merged: enqueueResult.value.merged });
  }

  private async planNextStage(
    plan: ComputedUpdatePlan,
    context: IExecutionContext,
    seedFieldIds: ReadonlyArray<FieldId>,
    seedGroups: ReadonlyArray<ComputedSeedGroup>,
    seedAllTableIds?: ReadonlyArray<TableId>,
    changesByStep: ReadonlyArray<StepChangeData> = []
  ): Promise<Result<ComputedUpdatePlan, DomainError>> {
    // NOTE: do NOT shortcut on plan.edges being empty. Budget-split stages can
    // execute a step whose outgoing edges were assigned to a SIBLING stage
    // (e.g. a link-title edge classified as orphan because its hosting step
    // lives outside this task), so an edge-less stage's changes may still have
    // cross-record downstream work that only a fresh planner pass can see.
    if (seedFieldIds.length === 0 && (!seedAllTableIds || seedAllTableIds.length === 0))
      return ok({ ...plan, steps: [], edges: [] });

    const seedSplit = splitSeedGroupsForPlan(seedGroups, plan.seedTableId);
    if (!seedSplit && (!seedAllTableIds || seedAllTableIds.length === 0))
      return ok({ ...plan, steps: [], edges: [] });

    // Prefer step-change snapshots for this stage, but always carry forward any
    // before-image already on the plan (e.g. filter-field values from the original
    // user mutation). Dropping them forces conditional edges into allTargetRecords.
    let beforeImageRecords: ComputedUpdatePlan['beforeImageRecords'] = [
      ...(plan.beforeImageRecords ?? []),
    ];
    if (seedSplit && changesByStep.length > 0) {
      const tableSpec = TableByIdSpec.create(seedSplit.seedTableId);
      const tableResult = await this.tableRepository.findOne(context, tableSpec);
      if (tableResult.isErr()) return err(tableResult.error);

      const beforeImageResult = buildBeforeImageRecordsFromStepChanges({
        seedTableId: seedSplit.seedTableId,
        seedRecordIds: seedSplit.seedRecordIds,
        seedFieldIds,
        changesByStep,
        tableById: new Map([[seedSplit.seedTableId.toString(), tableResult.value]]),
      });
      if (beforeImageResult.isErr()) return err(beforeImageResult.error);
      beforeImageRecords = mergeBeforeImageRecords(beforeImageRecords, beforeImageResult.value);
    }

    const startTime = Date.now();
    const result = await this.planner.planStage(
      {
        baseId: plan.baseId,
        seedTableId: seedSplit?.seedTableId ?? plan.seedTableId,
        seedRecordIds: seedSplit?.seedRecordIds ?? [],
        extraSeedRecords: seedSplit?.extraSeedRecords ?? [],
        beforeImageRecords,
        changedFieldIds: seedFieldIds,
        // After the initial insert/delete is processed, subsequent stages should behave like
        // updates. Follow-up stages are recomputing surviving records based on computed-field
        // changes, not replaying the original row deletion/insertion semantics.
        changeType:
          plan.changeType === 'insert' || plan.changeType === 'delete' ? 'update' : plan.changeType,
        cyclePolicy: plan.cyclePolicy,
        impact: {
          valueFieldIds: seedFieldIds,
          linkFieldIds: [],
        },
      },
      context
    );

    const elapsedMs = Date.now() - startTime;
    if (result.isOk() && (elapsedMs > 100 || result.value.steps.length > 0)) {
      this.logger.debug('computed:worker:planNextStage', {
        elapsedMs,
        inputSeedFieldIds: seedFieldIds.length,
        inputSeedGroups: seedGroups.length,
        inputSeedRecords: seedGroups.reduce((acc, g) => acc + g.recordIds.length, 0),
        inputSeedAllTableIds: seedAllTableIds?.length ?? 0,
        outputSteps: result.value.steps.length,
        outputEdges: result.value.edges.length,
        seedTableId: (seedSplit?.seedTableId ?? plan.seedTableId).toString(),
      });
    }

    // Carry seedAllTableIds through to the next plan
    if (result.isOk() && seedAllTableIds && seedAllTableIds.length > 0) {
      return ok({ ...result.value, seedAllTableIds });
    }

    return result;
  }
}

const collectSeedFieldIds = (
  task: ComputedUpdateOutboxItem
): Result<ReadonlyArray<FieldId>, DomainError> => {
  const ids = new Map<string, FieldId>();
  const candidates = task.affectedFieldIds.length ? task.affectedFieldIds : [];

  for (const fieldId of candidates) {
    const parsed = FieldId.create(fieldId);
    if (parsed.isErr()) return err(parsed.error);
    ids.set(parsed.value.toString(), parsed.value);
  }

  if (ids.size > 0) return ok([...ids.values()]);

  for (const step of task.steps) {
    for (const fieldId of step.fieldIds) {
      const parsed = FieldId.create(fieldId);
      if (parsed.isErr()) return err(parsed.error);
      ids.set(parsed.value.toString(), parsed.value);
    }
  }
  if (ids.size === 0) {
    // Edge-only tasks carry no step fields: their propagation targets are the
    // stage's outputs and must still drive downstream planning.
    for (const edge of task.edges) {
      for (const rawFieldId of edge.propagationTargetFieldIds ?? [edge.toFieldId]) {
        const parsed = FieldId.create(rawFieldId);
        if (parsed.isErr()) return err(parsed.error);
        ids.set(parsed.value.toString(), parsed.value);
      }
    }
  }

  return ok([...ids.values()]);
};

/**
 * Union this batch's real outputs with outputs carried by earlier partial
 * batches of the same stage. The set is bounded by schema width and resets
 * when a new stage is planned.
 */
const collectStageContinuationFieldIds = (
  plan: ComputedUpdatePlan,
  executedSteps: ReadonlyArray<ComputedUpdatePlan['steps'][number]>,
  changesByStep: ReadonlyArray<StepChangeData>,
  carriedFieldIds: ReadonlyArray<string>,
  rejectedCells?: ReadonlyArray<ComputedCellLimitRejection>
): Result<ReadonlyArray<FieldId>, DomainError> => {
  const ids = new Map<string, FieldId>();
  for (const rawFieldId of carriedFieldIds) {
    const fieldId = FieldId.create(rawFieldId);
    if (fieldId.isErr()) return err(fieldId.error);
    ids.set(fieldId.value.toString(), fieldId.value);
  }
  for (const fieldId of collectContinuationFieldIdsFromExecutedSteps(
    plan,
    executedSteps,
    changesByStep,
    rejectedCells
  )) {
    ids.set(fieldId.toString(), fieldId);
  }
  return ok([...ids.values()]);
};

const collectSeedTableIds = (
  task: ComputedUpdateOutboxItem
): Result<ReadonlyArray<TableId>, DomainError> => {
  const ids = new Map<string, TableId>();
  const candidates = task.affectedTableIds.length ? task.affectedTableIds : [];

  for (const tableId of candidates) {
    const parsed = TableId.create(tableId);
    if (parsed.isErr()) return err(parsed.error);
    ids.set(parsed.value.toString(), parsed.value);
  }

  for (const step of task.steps) {
    const parsed = TableId.create(step.tableId);
    if (parsed.isErr()) return err(parsed.error);
    ids.set(parsed.value.toString(), parsed.value);
  }
  for (const edge of task.edges) {
    const parsed = TableId.create(edge.toTableId);
    if (parsed.isErr()) return err(parsed.error);
    ids.set(parsed.value.toString(), parsed.value);
  }

  return ok([...ids.values()]);
};

/**
 * Build RecordsBatchUpdated events from step change data.
 * Groups changes by tableId and creates one event per table.
 */
const buildComputedUpdateEvents = (
  changesByStep: ReadonlyArray<StepChangeData>,
  baseId: BaseId,
  orchestration?: ComputedUpdateOutboxItem['orchestration']
): RecordsBatchUpdated[] => {
  if (changesByStep.length === 0) return [];

  // Group changes by tableId
  const changesByTable = new Map<string, StepChangeData['recordChanges']>();
  for (const stepChange of changesByStep) {
    const existing = changesByTable.get(stepChange.tableId) ?? [];
    changesByTable.set(stepChange.tableId, [...existing, ...stepChange.recordChanges]);
  }

  const events: RecordsBatchUpdated[] = [];

  for (const [tableIdStr, recordChanges] of changesByTable) {
    if (recordChanges.length === 0) continue;

    const tableIdResult = TableId.create(tableIdStr);
    if (tableIdResult.isErr()) continue;

    const updates = collapseRecordChangesByRecordId(recordChanges).map((change) => ({
      recordId: change.recordId,
      oldVersion: change.oldVersion,
      newVersion: change.newVersion ?? change.oldVersion + 1,
      changes: change.changes.map((fieldChange) => ({
        fieldId: fieldChange.fieldId,
        oldValue: fieldChange.oldValue,
        newValue: fieldChange.newValue,
      })),
    }));
    if (updates.length === 0) continue;

    events.push(
      RecordsBatchUpdated.create({
        tableId: tableIdResult.value,
        baseId,
        updates,
        source: 'computed',
        orchestration,
      })
    );
  }

  return events;
};

const buildComputedUpdateEventLogContext = (events: ReadonlyArray<RecordsBatchUpdated>) => ({
  eventCount: events.length,
  tableIds: [...new Set(events.map((event) => event.tableId.toString()))],
  events: events.slice(0, maxComputedEventLogItems).map((event) => {
    const fieldIds = [
      ...new Set(event.updates.flatMap((update) => update.changes.map((change) => change.fieldId))),
    ];
    const recordIds = event.updates.map((update) => update.recordId);
    return {
      tableId: event.tableId.toString(),
      recordCount: event.updates.length,
      recordIds: recordIds.slice(0, maxComputedEventLogRecordIds),
      hasMoreRecordIds: recordIds.length > maxComputedEventLogRecordIds,
      fieldIds: fieldIds.slice(0, maxComputedEventLogFieldIds),
      hasMoreFieldIds: fieldIds.length > maxComputedEventLogFieldIds,
    };
  }),
  hasMoreEvents: events.length > maxComputedEventLogItems,
});
