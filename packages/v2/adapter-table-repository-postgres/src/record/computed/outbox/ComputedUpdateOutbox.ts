import { createHash } from 'node:crypto';
import {
  getPostgresTransaction,
  randomIntBelow,
  resolvePostgresDbOrTx,
  PostgresUnitOfWorkTransaction,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  startOperationAttribution,
  ActorId,
  BaseId,
  bindUnitOfWorkTransaction,
  ComputedActivityBatchChanged,
  domainError,
  type DomainError,
  generatePrefixedId,
  getUnitOfWorkTransaction,
  type IEventBus,
  type IExecutionContext,
  type ILogger,
  registerAfterCommit,
  v2CoreTokens,
  withoutTransaction,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type Transaction,
} from 'kysely';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type {
  ComputedReliabilityRuntimeConfig,
  ComputedRuntimeConfig,
} from '../../../config/runtimeConfig';
import { defaultComputedRuntimeConfig } from '../../../config/runtimeConfig';
import { resolveTableSql } from '../../../shared/sqlIdentifiers';
import { v2RecordRepositoryPostgresTokens } from '../../di/tokens';
import type { DynamicDB } from '../../query-builder';
import {
  noopComputedActivityProjector,
  toComputedActivityBatch,
  type ComputedActivityFieldError,
  type ComputedActivityProjectionResult,
  type ComputedActivityStageSettlementParams,
  type IComputedActivityProjector,
} from '../activity/IComputedActivityProjector';
import {
  hasAllTargetRecordsEdge,
  resolveFieldTargetsFromOutboxItem,
  sumDirtyRecordCount,
} from '../activity/resolveFieldTargets';
import { CHANGE_FRONTIER_TABLE } from '../ComputedChangeFrontier';
import type { DirtyRecordStats } from '../ComputedFieldUpdater';
import { clearStageLedger, compactStageLedgerWhenEmpty } from '../ComputedStageLedger';
import { toErrorLogFields } from '../errorLog';
import {
  buildComputedTaskNotPausedCondition,
  computedDatabaseInstant,
  computedDatabaseTimestamp as claimClock,
  computedScheduleInstant,
  computedScheduleTimestamp,
  computedTimestampAsInstant,
  tryAcquireFieldClaimFence,
} from '../pause/ComputedUpdatePauseRegistry';
import { fieldControlIds } from '../pause/fieldControlIds';
import { COMPUTED_UPDATE_PAUSE_SCOPE_TABLE } from '../pause/IComputedUpdatePauseRegistry';
import { isComputedReliabilityEnabled } from '../reliability/config';
import { PostgresComputedReliabilityStore } from '../reliability/PostgresComputedReliabilityStore';
import { archiveComputedRerunSeeds } from './ComputedDeadLetterSeeds';
import {
  createComputedOutboxWakeup,
  type ComputedOutboxWakeup,
  noopComputedOutboxWakeupPublisher,
  type ComputedOutboxWakeupCause,
  type IComputedOutboxWakeupPublisher,
} from './ComputedOutboxWakeup';
import type {
  ComputedRealtimeOrchestrationDto,
  ComputedUpdateOutboxItem,
  ComputedUpdateOutboxTaskInput,
} from './ComputedUpdateOutboxPayload';
import {
  mergeBeforeImageRecordDtos,
  mergeComputedRealtimeOrchestration,
  normalizeTracePropagationCarrier,
  parseTracePropagationCarrier,
} from './ComputedUpdateOutboxPayload';
import type { ComputedUpdateSeedTaskInput } from './ComputedUpdateSeedPayload';
import { buildSeedTaskChunk, mergeSeedPayloads } from './ComputedUpdateSeedPayload';
import { DEPENDENT_REPAIR_PLAN_HASH_PREFIX } from './FieldBackfillOutboxPayload';
import type {
  FieldBackfillOutboxTaskInput,
  FieldBackfillPeriodicRefreshMeta,
  FieldBackfillStageChain,
  FieldBackfillStageEntry,
} from './FieldBackfillOutboxPayload';
import {
  defaultComputedUpdateOutboxConfig,
  DEFAULT_COMPUTED_WORKER_LANE,
  isFieldBackfillOutboxItem,
  isSeedOutboxItem,
} from './IComputedUpdateOutbox';
import type {
  OutboxTaskClaimEligibility,
  IComputedUpdateOutbox,
  ClaimBatchParams,
  ClaimByIdParams,
  RenewLeaseParams,
  ReleaseForRetryParams,
  ComputedUpdateOutboxConfig,
  AnyOutboxItem,
  EnqueueOrMergeOptions,
  EnqueueOrMergeOutcome,
  FieldBackfillOutboxItem,
  SeedOutboxItem,
  RegisterPlannedTaskActivityParams,
  MarkDoneOptions,
  MarkFailedOptions,
  PendingActivityEnqueue,
} from './IComputedUpdateOutbox';

const OUTBOX_TABLE = 'computed_update_outbox';
const OUTBOX_SEED_TABLE = 'computed_update_outbox_seed';
const DEAD_LETTER_TABLE = 'computed_update_dead_letter';
const RUN_HISTORY_TABLE = 'computed_update_run_history';
/** Opportunistic run-history prune runs at most this often per outbox instance. */
const RUN_HISTORY_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
/** Expired rows removed per DELETE. */
const RUN_HISTORY_PRUNE_BATCH_SIZE = 10_000;
/** Max DELETE batches per prune tick (500k rows). */
const RUN_HISTORY_PRUNE_MAX_BATCHES = 50;
/** Wall-clock budget for one prune tick. */
const RUN_HISTORY_PRUNE_TIME_BUDGET_MS = 2_000;
const STAGE_LEDGER_TABLE = 'computed_update_stage_ledger';
/** Opportunistic stage-ledger compaction runs at most this often per outbox instance. */
const STAGE_LEDGER_COMPACT_INTERVAL_MS = 5 * 60 * 1000;
const PENDING_SEED_UNIQUE_INDEX = 'computed_update_outbox_pending_unique_idx';
const SPACE_DATA_DB_BINDING_TABLE = 'space_data_db_binding';

/**
 * The shared container (data db === meta db) claims from the instance-wide
 * outbox. Once a space is bound to an external data database, the physical
 * tables the shared container can reach are an orphaned pre-switch copy —
 * executing that space's tasks here would read and write stale data. Fence
 * them out entirely; the space's own container serves its outbox.
 */
export const buildComputedTaskNotForeignBoundCondition = (
  eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
  alias: string
) =>
  eb.not(
    eb.exists(
      eb
        .selectFrom(`${SPACE_DATA_DB_BINDING_TABLE} as sdb`)
        .innerJoin('base as fbb', (join) => join.onRef('fbb.id', '=', `${alias}.base_id`))
        .select(sql<number>`1`.as('one'))
        .whereRef('sdb.space_id', '=', 'fbb.space_id')
        .where('sdb.mode', '!=', 'default')
    )
  );

const DEFAULT_STATUS = 'pending';
const PROCESSING_STATUS = 'processing';

const leaseCutoff = (leaseMs: number) => computedScheduleTimestamp(-leaseMs);

const outboxInstantColumns = (alias?: string) => {
  const ref = (column: string) => sql.ref(alias ? `${alias}.${column}` : column);
  return [
    computedTimestampAsInstant(ref('next_run_at')).as('next_run_at_instant'),
    computedTimestampAsInstant(ref('locked_at')).as('locked_at_instant'),
    computedTimestampAsInstant(ref('source_changed_at')).as('source_changed_at_instant'),
    computedTimestampAsInstant(ref('created_at')).as('created_at_instant'),
    computedTimestampAsInstant(ref('updated_at')).as('updated_at_instant'),
  ];
};

const readOutboxTimestamp = (
  row: OutboxRow,
  column: 'next_run_at' | 'locked_at' | 'source_changed_at' | 'created_at' | 'updated_at'
): Date | undefined => parseDateColumn(row[`${column}_instant`] ?? row[column]);

const readRetryClock = async (trx: Kysely<DynamicDB>): Promise<Date | string> => {
  const row = await trx
    .selectNoFrom(computedDatabaseInstant.as('retry_now'))
    .executeTakeFirstOrThrow();
  return row.retry_now;
};

// Recorded on tasks dead-lettered at claim time: the previous execution died
// without a graceful markFailed (OOM kill / SIGKILL), so the lease expiry is
// the only observable evidence of the failure.
const STALE_LEASE_EXHAUSTED_ERROR =
  'processing lease expired after ungraceful worker exit; retry budget exhausted';
const OUTBOX_ID_PREFIX = 'cuo';
const OUTBOX_ID_BODY_LENGTH = 16;
const OUTBOX_SEED_ID_PREFIX = 'cus';
const OUTBOX_SEED_ID_BODY_LENGTH = 16;
const OUTBOX_CLAIM_ID_PREFIX = 'cuc';
const OUTBOX_CLAIM_ID_BODY_LENGTH = 10;
const OUTBOX_CLAIM_ADVISORY_LOCK_KEY = 'v2:outbox:claim:global';
/** Fresh work keeps the throughput heuristic; aged due work receives FIFO service. */
const PENDING_FAIRNESS_AGE_MS = 30_000;

/** Change type for field backfill tasks (stored in change_type column) */
const FIELD_BACKFILL_CHANGE_TYPE = 'field-backfill';

/** Change type for seed tasks (stored in change_type column) */
const SEED_CHANGE_TYPE = 'seed';

const createOutboxId = (): string => generatePrefixedId(OUTBOX_ID_PREFIX, OUTBOX_ID_BODY_LENGTH);
const createOutboxSeedId = (): string =>
  generatePrefixedId(OUTBOX_SEED_ID_PREFIX, OUTBOX_SEED_ID_BODY_LENGTH);
const createClaimOwner = (workerId: string): string =>
  `${workerId}:${generatePrefixedId(OUTBOX_CLAIM_ID_PREFIX, OUTBOX_CLAIM_ID_BODY_LENGTH)}`;

export type OutboxRow = Record<string, unknown>;

const getClaimLockScope = (row: OutboxRow): string =>
  `${String(row.base_id)}:${String(row.seed_table_id)}`;

export const dedupeClaimRowsByScope = <T extends OutboxRow>(
  rows: ReadonlyArray<T>,
  perScopeLimit = 1
): T[] => {
  const counts = new Map<string, number>();
  const selected: T[] = [];

  for (const row of rows) {
    const scope = getClaimLockScope(row);
    const count = counts.get(scope) ?? 0;
    if (count >= perScopeLimit) continue;
    counts.set(scope, count + 1);
    selected.push(row);
  }

  return selected;
};

// Task-terminal transactions (markDone / releaseForRetry) mix outbox row locks
// with blocking activity-table advisory locks; concurrent completions can
// deadlock across those resource types. PostgreSQL resolves the deadlock by
// aborting one transaction — retrying the aborted side from scratch succeeds
// and, critically, keeps the task from being stranded in `processing` until
// its lease expires.
const DEADLOCK_RETRY_ATTEMPTS = 2;
const DEADLOCK_RETRY_DELAY_MS = 50;

const isDeadlockDomainError = (error: DomainError): boolean => {
  const details = error.details as { error?: unknown } | undefined;
  return `${error.message} ${String(details?.error ?? '')}`.includes('deadlock detected');
};

const runWithDeadlockRetry = async <T>(
  operation: () => Promise<Result<T, DomainError>>,
  onRetry: (error: DomainError, attempt: number) => void
): Promise<Result<T, DomainError>> => {
  let result = await operation();
  for (let attempt = 1; attempt <= DEADLOCK_RETRY_ATTEMPTS; attempt++) {
    if (!result.isErr() || !isDeadlockDomainError(result.error)) return result;
    onRetry(result.error, attempt);
    await new Promise((resolve) => setTimeout(resolve, DEADLOCK_RETRY_DELAY_MS * attempt));
    result = await operation();
  }
  return result;
};

const buildProcessingConcurrencyCondition = (
  eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
  alias: string,
  reclaimBefore: Date | ReturnType<typeof leaseCutoff>,
  config: ComputedUpdateOutboxConfig
) => {
  const activeForBase = eb
    .selectFrom(`${OUTBOX_TABLE} as active`)
    .select(({ fn }) => fn.countAll<number>().as('count'))
    .where('active.status', '=', 'processing')
    .where('active.locked_at', 'is not', null)
    .where('active.locked_at', '>', computedScheduleInstant(reclaimBefore))
    .whereRef('active.base_id', '=', `${alias}.base_id`);
  const activeForSeedTable = activeForBase.whereRef(
    'active.seed_table_id',
    '=',
    `${alias}.seed_table_id`
  );

  return sql<boolean>`
    (${activeForBase}) < ${config.maxConcurrentProcessingPerBase}
    and (${activeForSeedTable}) < ${config.maxConcurrentProcessingPerSeedTable}
  `;
};

type SeedRecord = {
  tableId: string;
  recordId: string;
};

type SeedGroup = {
  tableId: string;
  recordIds: string[];
};

type SeedRow = {
  task_id: string;
  table_id: string;
  record_id: string;
};

type RunInTransactionOptions = {
  logger?: ILogger;
  operation?: string;
  logContext?: Record<string, unknown>;
};

type OutboxClaimDeferral = Extract<OutboxTaskClaimEligibility, { status: 'deferred' }>;
type ActivityEnqueueOutcome = {
  taskId: string;
  merged: boolean;
  activity: ComputedActivityProjectionResult | null;
  /** Set when a relay claim succeeded inside the enqueue transaction. */
  claimed?: AnyOutboxItem;
  claimActivity?: ComputedActivityProjectionResult | null;
  /** Set when the caller requested `skipActivityProjection` and targets exist. */
  pendingActivityEnqueue?: PendingActivityEnqueue;
};

type MarkDoneOutcome = {
  done: boolean;
  activity?: ComputedActivityProjectionResult | null;
};

/**
 * Persist computed update tasks for background processing (outbox pattern).
 *
 * Example
 * ```typescript
 * const result = await outbox.enqueueOrMerge(task, context);
 * if (result.isOk()) {
 *   const claimed = await outbox.claimBatch({ workerId: 'worker-1', limit: 10 });
 * }
 * ```
 */
@injectable()
export class ComputedUpdateOutbox implements IComputedUpdateOutbox {
  private pendingSeedUniqueIndexAvailable?: boolean;
  private runHistoryTableAvailable?: boolean;
  /**
   * Undefined until a claim path first proves the archive table exists. Legacy or
   * synthetic data schemas may lack it; on the first missing-relation error the
   * operation retries with the live-row gate only and future calls skip the
   * archive join. Production schemas always have it, so their query count is
   * unchanged.
   */
  private deadLetterGateSupported?: boolean;
  private lastRunHistoryPruneAtMs = 0;
  private lastStageLedgerCompactAtMs = 0;
  // A streamed write keeps its first locked merge target, including a contention
  // bypass row. Only task IDs are retained; spilled record IDs stay in Postgres.
  private readonly seedTasksByTransaction = new WeakMap<object, Map<string, string>>();
  private readonly lanePlanHashPrefix: string;

  constructor(
    @inject(v2RecordRepositoryPostgresTokens.db)
    private readonly db: Kysely<V1TeableDatabase>,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutboxConfig)
    private readonly config: ComputedUpdateOutboxConfig = defaultComputedUpdateOutboxConfig,
    @inject(v2CoreTokens.logger)
    private readonly logger: ILogger,
    @inject(v2RecordRepositoryPostgresTokens.metaDb)
    private readonly metaDb: Kysely<V1TeableDatabase> = db,
    @inject(v2RecordRepositoryPostgresTokens.computedOutboxWakeupPublisher)
    private readonly wakeupPublisher: IComputedOutboxWakeupPublisher = noopComputedOutboxWakeupPublisher,
    @inject(v2RecordRepositoryPostgresTokens.computedActivityProjector)
    private readonly activityProjector: IComputedActivityProjector = noopComputedActivityProjector,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: IEventBus | null = null,
    @inject(v2RecordRepositoryPostgresTokens.computedRuntimeConfig)
    runtime: ComputedRuntimeConfig = defaultComputedRuntimeConfig
  ) {
    this.reliability = runtime.reliability ?? {};
    // Keep the existing unique index / ON CONFLICT contract usable during an additive rollout.
    this.lanePlanHashPrefix =
      config.workerLane === DEFAULT_COMPUTED_WORKER_LANE
        ? ''
        : `lane:${encodeURIComponent(config.workerLane)}:`;
  }

  private readonly reliability: ComputedReliabilityRuntimeConfig;

  private scopeTaskToLane<T extends { planHash: string }>(task: T): T {
    if (!this.lanePlanHashPrefix || task.planHash.startsWith(this.lanePlanHashPrefix)) return task;
    return { ...task, planHash: `${this.lanePlanHashPrefix}${task.planHash}` };
  }

  private withTraceOrigin<
    T extends {
      traceparent?: string;
      tracestate?: string;
      predecessorTaskId?: string;
    },
  >(task: T, context?: IExecutionContext, captureFreshOrigin = true): T {
    // A source clock also belongs to fresh mutations. Only lineage/identity or
    // an explicit internal preservation boundary identifies existing work.
    const freshMutation =
      captureFreshOrigin &&
      !task.predecessorTaskId &&
      !('id' in task) &&
      task.traceparent === undefined;
    const carrier =
      normalizeTracePropagationCarrier(task) ??
      (freshMutation
        ? normalizeTracePropagationCarrier(context?.tracer?.capturePropagationCarrier?.())
        : undefined);
    const { traceparent: _traceparent, tracestate: _tracestate, ...payload } = task;
    return { ...payload, ...carrier } as T;
  }

  private resolvePublishContext(context?: IExecutionContext): IExecutionContext {
    if (context?.actorId) return context;
    const actorId = ActorId.create('system');
    return {
      actorId: actorId.isOk() ? actorId.value : (undefined as never),
      operationAttribution: startOperationAttribution(),
    };
  }

  private async publishActivityChanged(
    projection: ComputedActivityProjectionResult | null | undefined,
    context?: IExecutionContext
  ): Promise<void> {
    if (!projection || !this.eventBus) return;
    if (projection.fields.length === 0 && projection.tables.length === 0) return;

    const baseIdResult = BaseId.create(projection.baseId);
    if (baseIdResult.isErr()) return;
    const event = ComputedActivityBatchChanged.create({
      baseId: baseIdResult.value,
      fields: projection.fields,
      tables: projection.tables,
    });
    const publishContext = this.resolvePublishContext(context);

    const publish = async () => {
      try {
        const result = await this.eventBus!.publish(publishContext, event);
        if (result.isErr()) {
          this.logger.warn('computed:activity:event_publish_failed', {
            baseId: projection.baseId,
            fieldCount: projection.fields.length,
            error: result.error.message,
          });
        }
      } catch (error) {
        this.logger.warn('computed:activity:event_publish_failed', {
          baseId: projection.baseId,
          fieldCount: projection.fields.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    const transaction = getUnitOfWorkTransaction(context, 'data');
    if (transaction) {
      if (context && registerAfterCommit(context, publish)) return;
      this.logger.warn('computed:activity:event_publish_skipped_without_after_commit_hook', {
        baseId: projection.baseId,
        fieldCount: projection.fields.length,
      });
      return;
    }
    await publish();
  }

  /**
   * Pure derivation of an outbox item's enqueue projection input (targets +
   * metrics). Shared by projectEnqueuedItem's normal path and the
   * skipActivityProjection path, which still needs this to populate
   * `pendingActivityEnqueue` for a caller-driven combined projection.
   */
  private resolveEnqueueProjectionInput(params: {
    taskId: string;
    baseId: string;
    item: AnyOutboxItem;
  }): Result<PendingActivityEnqueue | null, DomainError> {
    const targetsResult = resolveFieldTargetsFromOutboxItem(params.item);
    if (targetsResult.isErr()) return err(targetsResult.error);
    const targets = targetsResult.value;
    if (targets.length === 0) return ok(null);

    const estimatedComplexity =
      'estimatedComplexity' in params.item && typeof params.item.estimatedComplexity === 'number'
        ? params.item.estimatedComplexity
        : isFieldBackfillOutboxItem(params.item)
          ? (params.item.estimatedRowCount ?? params.item.fieldIds.length)
          : isSeedOutboxItem(params.item)
            ? params.item.seedRecordIds.length
            : 1;

    const estimatedDirtyRecords = isFieldBackfillOutboxItem(params.item)
      ? (params.item.estimatedRowCount ?? 0)
      : isSeedOutboxItem(params.item)
        ? params.item.seedRecordIds.length
        : sumDirtyRecordCount(
            'dirtyStats' in params.item
              ? (params.item.dirtyStats as ReadonlyArray<{ recordCount?: number }> | undefined)
              : undefined
          );

    const hasAllTargets = isFieldBackfillOutboxItem(params.item)
      ? true
      : isSeedOutboxItem(params.item)
        ? false
        : hasAllTargetRecordsEdge(
            'edges' in params.item
              ? (params.item.edges as ReadonlyArray<{ propagationMode?: string }> | undefined)
              : undefined
          );

    const batchProgress = toComputedActivityBatch(
      'orchestration' in params.item ? params.item.orchestration : undefined
    );

    return ok({
      taskId: params.taskId,
      baseId: params.baseId,
      targets,
      metrics: {
        estimatedComplexity: Math.max(0, Math.trunc(estimatedComplexity)),
        estimatedDirtyRecords: Math.max(0, Math.trunc(estimatedDirtyRecords)),
        hasAllTargetRecords: hasAllTargets,
        ...(batchProgress ? { batchProgress } : {}),
      },
    });
  }

  private async projectEnqueuedItem(
    params: {
      taskId: string;
      baseId: string;
      item: AnyOutboxItem;
      now: Date;
      trx: unknown;
      /**
       * Skip the actual onTaskEnqueued round; return the resolved input as
       * `pendingActivityEnqueue` instead so the caller can fold it into a
       * combined projection later in the same transaction.
       */
      skipActivityProjection?: boolean;
    },
    context?: IExecutionContext
  ): Promise<
    Result<
      {
        activity: ComputedActivityProjectionResult | null;
        pendingActivityEnqueue?: PendingActivityEnqueue;
      },
      DomainError
    >
  > {
    const inputResult = this.resolveEnqueueProjectionInput(params);
    if (inputResult.isErr()) return err(inputResult.error);
    const input = inputResult.value;
    if (!input) return ok({ activity: null });

    if (params.skipActivityProjection) {
      return ok({ activity: null, pendingActivityEnqueue: input });
    }

    const result = await this.activityProjector.onTaskEnqueued(
      {
        taskId: input.taskId,
        baseId: input.baseId,
        targets: input.targets,
        metrics: input.metrics,
        now: params.now,
        trx: params.trx,
      },
      context
    );
    if (result.isErr()) return err(result.error);
    return ok({ activity: result.value });
  }

  async registerPlannedTaskActivity(
    params: RegisterPlannedTaskActivityParams,
    context?: IExecutionContext
  ): Promise<Result<void, DomainError>> {
    if (params.targets.length === 0) return ok(undefined);

    const now = params.now ?? new Date();
    const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
    const result = await runInTransaction<{
      enqueued: ComputedActivityProjectionResult | null;
      claimed: ComputedActivityProjectionResult | null;
    }>(
      db,
      context,
      async (trx) => {
        const enqueuedResult = await this.activityProjector.onTaskEnqueued(
          {
            taskId: params.taskId,
            baseId: params.baseId,
            targets: params.targets,
            metrics: params.metrics,
            now,
            trx,
          },
          context
        );
        if (enqueuedResult.isErr()) return err(enqueuedResult.error);

        const claimedResult = await this.activityProjector.onTasksClaimed(
          {
            tasks: [{ taskId: params.taskId, baseId: params.baseId }],
            now,
            trx,
          },
          context
        );
        if (claimedResult.isErr()) return err(claimedResult.error);

        return ok({
          enqueued: enqueuedResult.value,
          claimed: claimedResult.value,
        });
      },
      {
        logger: this.logger,
        operation: 'register_planned_task_activity',
        logContext: { taskId: params.taskId, baseId: params.baseId },
      }
    );
    if (result.isErr()) return err(result.error);

    await this.publishActivityChanged(result.value.enqueued, context);
    await this.publishActivityChanged(result.value.claimed, context);
    return ok(undefined);
  }

  private async scheduleWakeup(
    params: {
      taskId: string;
      baseId: string;
      availableAt?: Date;
      cause: ComputedOutboxWakeupCause;
      wakeupId?: string;
      traceparent?: string;
      tracestate?: string;
    },
    context?: IExecutionContext
  ): Promise<void> {
    // Enqueue already captured a fresh origin; existing unknown origins stay unknown.
    const carrier = normalizeTracePropagationCarrier(params);
    const wakeup = createComputedOutboxWakeup({
      taskId: params.taskId,
      baseId: params.baseId,
      ...(params.availableAt ? { availableAt: params.availableAt } : {}),
      cause: params.cause,
      ...(params.wakeupId ? { wakeupId: params.wakeupId } : {}),
      ...(carrier?.traceparent ? { traceparent: carrier.traceparent } : {}),
      ...(carrier?.tracestate ? { tracestate: carrier.tracestate } : {}),
    });

    const publishSafely = async (afterCommit: boolean) => {
      const run = async () => {
        const span = context?.tracer?.startSpan('teable.outbox.scheduleWakeup.publish', {
          'outbox.taskId': wakeup.taskId,
          'outbox.baseId': wakeup.baseId,
          'outbox.wakeupId': wakeup.wakeupId,
          'outbox.wakeupCause': wakeup.cause,
          'outbox.hasTraceparent': Boolean(wakeup.traceparent),
          'outbox.afterCommit': afterCommit,
        });
        const publishWork = async () => {
          try {
            const outcome = await this.wakeupPublisher.publish(wakeup);
            span?.setAttribute('outbox.publishStatus', outcome.status);
            if (outcome.status === 'disabled') return;
            this.logger.debug('computed:outbox:wakeup_published', {
              taskId: wakeup.taskId,
              baseId: wakeup.baseId,
              wakeupId: wakeup.wakeupId,
              availableAt: wakeup.availableAt,
              cause: wakeup.cause,
              hasTraceparent: Boolean(wakeup.traceparent),
            });
          } catch (error) {
            span?.recordError(error instanceof Error ? error.message : String(error));
            this.wakeupPublisher.recordSkip?.('publish_failed');
            this.logger.warn('computed:outbox:wakeup_publish_failed', {
              taskId: wakeup.taskId,
              baseId: wakeup.baseId,
              wakeupId: wakeup.wakeupId,
              cause: wakeup.cause,
              ...toErrorLogFields(error),
            });
          }
        };

        try {
          if (span && context?.tracer) {
            await context.tracer.withSpan(span, publishWork);
          } else {
            await publishWork();
          }
        } finally {
          span?.end();
        }
      };

      // afterCommit may leave the request ALS; re-enter the captured parent when available.
      if (carrier && context?.tracer?.runWithPropagationCarrier) {
        await context.tracer.runWithPropagationCarrier(carrier, run);
        return;
      }
      await run();
    };

    const transaction = getUnitOfWorkTransaction(context, 'data');
    if (transaction) {
      if (transaction.afterCommit) {
        transaction.afterCommit(() => publishSafely(true));
      } else {
        this.wakeupPublisher.recordSkip?.('no_after_commit');
        this.logger.warn('computed:outbox:wakeup_skipped_without_after_commit_hook', {
          taskId: wakeup.taskId,
          baseId: wakeup.baseId,
          wakeupId: wakeup.wakeupId,
          cause: wakeup.cause,
        });
      }
      return;
    }

    await publishSafely(false);
  }

  async enqueueOrMerge(
    input: ComputedUpdateOutboxTaskInput,
    context?: IExecutionContext,
    options?: EnqueueOrMergeOptions
  ): Promise<Result<EnqueueOrMergeOutcome, DomainError>> {
    const task = this.scopeTaskToLane(this.withTraceOrigin(input, context));
    const span = context?.tracer?.startSpan('teable.outbox.enqueueOrMerge', {
      'outbox.baseId': task.baseId,
      'outbox.seedTableId': task.seedTableId,
      'outbox.changeType': task.changeType,
      'outbox.relayClaimRequested': Boolean(options?.relayClaim),
    });

    const executeEnqueue = async (): Promise<Result<ActivityEnqueueOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;

      return runInTransaction<ActivityEnqueueOutcome>(
        db,
        context,
        async (trx) => {
          const fullScan = await this.resolveFullScanState(trx, task);
          // Try-lock only: losing the merge race must never park the caller's (often the
          // user's write) transaction behind another enqueuer. Losers insert a fresh task
          // under a bypass plan hash instead; recomputes are idempotent.
          const mergeLockAcquired =
            !fullScan &&
            (await tryAcquireOutboxAdvisoryLock(
              trx,
              buildOutboxLockKey({
                baseId: task.baseId,
                seedTableId: task.seedTableId,
                planHash: task.planHash,
                changeType: task.changeType,
              }),
              'merge'
            ));
          const existing = fullScan
            ? await this.findFreshFullScan(trx, task.baseId, task.seedTableId, fullScan)
            : mergeLockAcquired
              ? await trx
                  .selectFrom(OUTBOX_TABLE)
                  .selectAll()
                  .select(outboxInstantColumns())
                  .where('base_id', '=', task.baseId)
                  .where('worker_lane', '=', this.config.workerLane)
                  .where('seed_table_id', '=', task.seedTableId)
                  .where((eb) => buildPendingMergeFamilyCondition(eb, task.planHash, task))
                  .where('change_type', '=', task.changeType)
                  .where('status', '=', DEFAULT_STATUS)
                  .orderBy('created_at')
                  .orderBy('id')
                  .limit(1)
                  .forUpdate()
                  .executeTakeFirst()
              : undefined;

          if (!existing) {
            const effectiveTask = fullScan
              ? { ...task, planHash: fullScanPlanHash(task.planHash, fullScan) }
              : !mergeLockAcquired ||
                  (await this.isPendingPlanIdentityOccupied(trx, {
                    baseId: task.baseId,
                    seedTableId: task.seedTableId,
                    planHash: task.planHash,
                    changeType: task.changeType,
                  }))
                ? { ...task, planHash: uniquifyPlanHash(task.planHash) }
                : task;
            if (effectiveTask !== task) {
              this.logger.debug('computed:outbox:merge_lock_busy_bypass_insert', {
                baseId: task.baseId,
                seedTableId: task.seedTableId,
                planHash: effectiveTask.planHash,
              });
            }
            const taskId = await this.insertOutbox(trx, effectiveTask, claimClock, fullScan);
            const verified = await this.verifyOutboxTaskPersisted(trx, {
              taskId,
              planHash: effectiveTask.planHash,
              merged: false,
              phase: 'insert',
              baseId: task.baseId,
              seedTableId: task.seedTableId,
              changeType: task.changeType,
            });
            if (verified.isErr()) return err(verified.error);
            const now = verified.value;
            const projected = await this.projectEnqueuedItem(
              {
                taskId,
                baseId: task.baseId,
                item: {
                  ...effectiveTask,
                  id: taskId,
                  status: 'pending',
                  attempts: 0,
                  maxAttempts: this.config.maxAttempts,
                  nextRunAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
                now,
                trx,
                skipActivityProjection: options?.skipActivityProjection,
              },
              context
            );
            if (projected.isErr()) return err(projected.error);
            if (options?.relayClaim) {
              const relayResult = await this.tryRelayClaimInserted(
                trx,
                {
                  taskId,
                  task: effectiveTask,
                  fullScan,
                  relayClaim: options.relayClaim,
                  skipActivityProjection: options?.skipActivityProjection,
                },
                context
              );
              if (relayResult.isErr()) return err(relayResult.error);
              if (relayResult.value) {
                return ok({
                  taskId,
                  merged: false,
                  activity: projected.value.activity,
                  claimed: relayResult.value.claimed,
                  claimActivity: relayResult.value.activity,
                  pendingActivityEnqueue: projected.value.pendingActivityEnqueue,
                });
              }
            }
            return ok({
              taskId,
              merged: false,
              activity: projected.value.activity,
              pendingActivityEnqueue: projected.value.pendingActivityEnqueue,
            });
          }

          const { taskId, merged } = await this.mergeComputedTask(trx, existing, task, claimClock);
          const verified = await this.verifyOutboxTaskPersisted(trx, {
            taskId,
            planHash: task.planHash,
            merged,
            phase: 'merge',
            baseId: task.baseId,
            seedTableId: task.seedTableId,
            changeType: task.changeType,
          });
          if (verified.isErr()) return err(verified.error);
          const now = verified.value;
          const projected = await this.projectEnqueuedItem(
            {
              taskId,
              baseId: task.baseId,
              item: {
                ...task,
                id: taskId,
                status: 'pending',
                attempts: 0,
                maxAttempts: this.config.maxAttempts,
                nextRunAt: now,
                createdAt: now,
                updatedAt: now,
              },
              now,
              trx,
              skipActivityProjection: options?.skipActivityProjection,
            },
            context
          );
          if (projected.isErr()) return err(projected.error);

          return ok({
            taskId,
            merged,
            activity: projected.value.activity,
            pendingActivityEnqueue: projected.value.pendingActivityEnqueue,
          });
        },
        {
          logger: this.logger,
          operation: 'enqueue_or_merge',
          logContext: {
            baseId: task.baseId,
            seedTableId: task.seedTableId,
            changeType: task.changeType,
          },
        }
      );
    };

    try {
      let result: Result<ActivityEnqueueOutcome, DomainError>;
      if (span && context?.tracer) {
        result = await context.tracer.withSpan(span, executeEnqueue);
      } else {
        result = await executeEnqueue();
      }
      if (result.isErr()) return err(result.error);
      await this.publishActivityChanged(result.value.activity, context);
      await this.publishActivityChanged(result.value.claimActivity, context);
      span?.setAttribute('outbox.relayClaimed', Boolean(result.value.claimed));
      // The wakeup stays scheduled even for relay-claimed continuations: it is
      // the crash safety net, and the terminal/active-lease pre-check turns it
      // into a cheap noop when the relay chain stays healthy.
      await this.scheduleWakeup(
        {
          taskId: result.value.taskId,
          baseId: task.baseId,
          cause: result.value.merged ? 'merged' : 'created',
          traceparent: task.traceparent,
          tracestate: task.tracestate,
        },
        context
      );
      return ok({
        taskId: result.value.taskId,
        merged: result.value.merged,
        ...(result.value.claimed ? { claimed: result.value.claimed } : {}),
        ...(result.value.pendingActivityEnqueue
          ? { pendingActivityEnqueue: result.value.pendingActivityEnqueue }
          : {}),
      });
    } finally {
      span?.end();
    }
  }

  /**
   * Claim a continuation freshly inserted by this transaction for the enqueuing
   * worker, so the cascade hop skips the separate relay claim transaction
   * (locator + base advisory lock + FOR UPDATE + deferral checks + seed reload).
   *
   * Deferral checks are preserved where they can change mid-cascade (pause,
   * concurrency caps). The foreign-bound check is intentionally skipped: the
   * predecessor task just executed on this container's outbox, and any binding
   * change lands via pause/discard flows whose checks the wakeup safety net
   * still runs after lease expiry.
   */
  private async tryRelayClaimInserted(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    params: {
      taskId: string;
      task: Pick<
        ComputedUpdateOutboxTaskInput,
        'baseId' | 'seedTableId' | 'affectedTableIds' | 'affectedFieldIds'
      >;
      fullScan?: FullScanState;
      relayClaim: NonNullable<EnqueueOrMergeOptions['relayClaim']>;
      /**
       * Skip the onTasksClaimed round; the caller (which also skipped
       * onTaskEnqueued) is responsible for marking `taskId` as claimed via a
       * combined projectStageSettlement call in the same transaction. The
       * outbox row's processing flip and the re-read below still run
       * unconditionally.
       */
      skipActivityProjection?: boolean;
    },
    context?: IExecutionContext
  ): Promise<
    Result<
      {
        claimed: AnyOutboxItem;
        activity: ComputedActivityProjectionResult | null;
      } | null,
      DomainError
    >
  > {
    if (!this.config.continuationRelayClaimEnabled) return ok(null);
    const { taskId, task, relayClaim } = params;

    if (!(await tryAcquireFieldClaimFence(trx, task.affectedFieldIds))) return ok(null);
    const pauseProbeRow: OutboxRow = {
      base_id: task.baseId,
      seed_table_id: task.seedTableId,
      affected_table_ids: task.affectedTableIds,
      control_field_ids: task.affectedFieldIds,
    };
    const pauseRetryAt = await this.getPauseRetryAt(trx, pauseProbeRow, claimClock, context);
    if (pauseRetryAt !== undefined) return ok(null);

    // Concurrency caps are re-read per call so runtime overrides keep applying.
    // The predecessor is excluded: it is deleted by markDone in this same
    // transaction, so the hand-off keeps the committed active count unchanged.
    const reclaimBefore = leaseCutoff(this.config.processingLeaseMs);
    const activeRows = (await trx
      .selectFrom(OUTBOX_TABLE)
      .select(['seed_table_id'])
      .where('status', '=', 'processing')
      .where('locked_at', 'is not', null)
      .where('locked_at', '>', reclaimBefore)
      .where('base_id', '=', task.baseId)
      .where('id', '!=', relayClaim.predecessorTaskId)
      .execute()) as Array<{ seed_table_id: unknown }>;
    const sameSeedCount = activeRows.filter(
      (row) => String(row.seed_table_id) === task.seedTableId
    ).length;
    if (
      activeRows.length >= this.config.maxConcurrentProcessingPerBase ||
      sameSeedCount >= this.config.maxConcurrentProcessingPerSeedTable
    ) {
      return ok(null);
    }

    if (
      params.fullScan &&
      !(await this.admitFullScan(
        trx,
        {
          id: taskId,
          base_id: task.baseId,
          seed_table_id: task.seedTableId,
          dirty_stats: { fullScan: params.fullScan },
        },
        undefined,
        relayClaim.predecessorTaskId
      ))
    ) {
      return ok(null);
    }

    const claimOwner = createClaimOwner(relayClaim.workerId);
    const relayRow = await trx
      .updateTable(OUTBOX_TABLE)
      .set({
        status: 'processing',
        locked_at: claimClock,
        locked_by: claimOwner,
        updated_at: claimClock,
        ...(params.fullScan ? { dirty_stats: startFullScanSql } : {}),
      })
      .where('id', '=', taskId)
      .where((eb) =>
        eb.or([
          eb('seed_record_ids', 'is not', null),
          eb.not(
            eb.exists(
              eb
                .selectFrom(OUTBOX_SEED_TABLE)
                .select(sql<number>`1`.as('one'))
                .where('task_id', '=', taskId)
                .offset(Math.max(1, Math.trunc(this.config.maxSeedRecordsPerTask)))
                .limit(1)
            )
          ),
        ])
      )
      .returningAll()
      .returning(outboxInstantColumns())
      .executeTakeFirst();
    // Only oversized spilled inputs need preparation in separate transactions.
    if (!relayRow) return ok(null);

    const seedMap = await this.loadSeedRecords(trx, [relayRow]);
    const claimed = toAnyOutboxItem(relayRow as OutboxRow, seedMap.get(taskId) ?? []);

    if (params.skipActivityProjection) {
      return ok({ claimed, activity: null });
    }

    const activityResult = await this.activityProjector.onTasksClaimed(
      {
        tasks: [{ taskId, baseId: task.baseId }],
        now: claimed.lockedAt!,
        trx,
      },
      context
    );
    if (activityResult.isErr()) return err(activityResult.error);

    return ok({ claimed, activity: activityResult.value });
  }

  async enqueueFieldBackfill(
    input: FieldBackfillOutboxTaskInput,
    context?: IExecutionContext,
    options?: Pick<EnqueueOrMergeOptions, 'relayClaim'>
  ): Promise<
    Result<{ taskId: string; merged: boolean; claimed?: AnyOutboxItem | null }, DomainError>
  > {
    const task = this.scopeTaskToLane(this.withTraceOrigin(input, context));
    const span = context?.tracer?.startSpan('teable.outbox.enqueueFieldBackfill', {
      'outbox.baseId': task.baseId,
      'outbox.tableId': task.tableId,
      'outbox.fieldCount': task.fieldIds.length,
      'outbox.relayClaimRequested': Boolean(options?.relayClaim),
    });

    const executeEnqueue = async (): Promise<Result<ActivityEnqueueOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;

      return runInTransaction<ActivityEnqueueOutcome>(
        db,
        context,
        async (trx) => {
          const fullScan = await this.resolveFullScanState(trx, task);
          const identity = {
            baseId: task.baseId,
            seedTableId: task.tableId,
            planHash: task.planHash,
            changeType: FIELD_BACKFILL_CHANGE_TYPE,
          };
          const mergeLockAcquired =
            !fullScan &&
            (await tryAcquireOutboxAdvisoryLock(trx, buildOutboxLockKey(identity), 'merge'));
          const existing = fullScan
            ? await this.findFreshFullScan(trx, task.baseId, task.tableId, fullScan)
            : mergeLockAcquired
              ? await trx
                  .selectFrom(OUTBOX_TABLE)
                  .selectAll()
                  .select(outboxInstantColumns())
                  .where('base_id', '=', task.baseId)
                  .where('worker_lane', '=', this.config.workerLane)
                  .where('seed_table_id', '=', task.tableId)
                  .where((eb) => buildPendingMergeFamilyCondition(eb, task.planHash, task))
                  .where('change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
                  .where('status', '=', DEFAULT_STATUS)
                  .orderBy('created_at')
                  .orderBy('id')
                  .limit(1)
                  .forUpdate()
                  .executeTakeFirst()
              : undefined;

          if (!existing) {
            const effectiveTask = fullScan
              ? { ...task, planHash: fullScanPlanHash(task.planHash, fullScan) }
              : !mergeLockAcquired || (await this.isPendingPlanIdentityOccupied(trx, identity))
                ? { ...task, planHash: uniquifyPlanHash(task.planHash) }
                : task;
            if (effectiveTask !== task) {
              this.logger.debug('computed:outbox:backfill_merge_lock_busy_bypass_insert', {
                baseId: task.baseId,
                tableId: task.tableId,
                planHash: effectiveTask.planHash,
              });
            }
            const taskId = await this.insertFieldBackfill(trx, effectiveTask, claimClock, fullScan);
            const verified = await this.verifyOutboxTaskPersisted(trx, {
              taskId,
              planHash: effectiveTask.planHash,
              merged: false,
              phase: 'backfill_insert',
              baseId: task.baseId,
              seedTableId: task.tableId,
              changeType: FIELD_BACKFILL_CHANGE_TYPE,
            });
            if (verified.isErr()) return err(verified.error);
            const now = verified.value;
            const projected = await this.projectEnqueuedItem(
              {
                taskId,
                baseId: task.baseId,
                item: {
                  ...effectiveTask,
                  id: taskId,
                  status: 'pending',
                  attempts: 0,
                  maxAttempts: this.config.maxAttempts,
                  nextRunAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
                now,
                trx,
              },
              context
            );
            if (projected.isErr()) return err(projected.error);
            if (options?.relayClaim) {
              const relayResult = await this.tryRelayClaimInserted(
                trx,
                {
                  taskId,
                  task: {
                    baseId: task.baseId,
                    seedTableId: task.tableId,
                    affectedTableIds: [task.tableId],
                    affectedFieldIds: task.fieldIds,
                  },
                  fullScan,
                  relayClaim: options.relayClaim,
                },
                context
              );
              if (relayResult.isErr()) return err(relayResult.error);
              if (relayResult.value) {
                return ok({
                  taskId,
                  merged: false,
                  activity: projected.value.activity,
                  claimed: relayResult.value.claimed,
                  claimActivity: relayResult.value.activity,
                });
              }
            }
            return ok({
              taskId,
              merged: false,
              activity: projected.value.activity,
            });
          }

          // Merge field IDs with existing task
          const taskId = String(existing.id);
          const existingFieldIds = parseStringArray(existing.affected_field_ids);
          const mergedFieldIds = [...new Set([...existingFieldIds, ...task.fieldIds])];

          const mergedSourceChangedAt = minDate(
            readOutboxTimestamp(existing, 'source_changed_at'),
            task.sourceChangedAt
          );
          const updated = await trx
            .updateTable(OUTBOX_TABLE)
            .set({
              affected_field_ids: mergedFieldIds,
              origin_run_ids: mergeOriginRunIds(parseStringArray(existing.origin_run_ids), [
                String(task.runId),
                ...(task.originRunIds ?? []),
              ]),
              source_changed_at: mergedSourceChangedAt
                ? computedScheduleInstant(mergedSourceChangedAt)
                : claimClock,
              ...(fullScan && {
                estimated_complexity: sql`greatest(estimated_complexity, ${task.estimatedRowCount ?? 0})`,
              }),
              updated_at: claimClock,
            })
            .where('id', '=', taskId)
            .returning('id')
            .execute();

          let mergedTaskId = taskId;
          let backfillMerged = true;
          if (updated.length === 0) {
            // See mergeComputedTask: never silently drop the caller's field ids
            // if the locked target row vanished out from under us.
            this.logger.error('computed:outbox:merge_update_affected_zero_rows', {
              taskId,
              baseId: task.baseId,
              tableId: task.tableId,
              planHash: task.planHash,
            });
            const fallbackTask = {
              ...task,
              planHash: uniquifyPlanHash(task.planHash),
            };
            mergedTaskId = await this.insertFieldBackfill(trx, fallbackTask, claimClock, fullScan);
            backfillMerged = false;
          } else {
            this.logger.debug('computed:outbox:field_backfill_merged', {
              taskId,
              fieldIds: mergedFieldIds,
            });
          }

          const verifiedMerge = await this.verifyOutboxTaskPersisted(trx, {
            taskId: mergedTaskId,
            planHash: task.planHash,
            merged: backfillMerged,
            phase: 'backfill_merge',
            baseId: task.baseId,
            seedTableId: task.tableId,
            changeType: FIELD_BACKFILL_CHANGE_TYPE,
          });
          if (verifiedMerge.isErr()) return err(verifiedMerge.error);
          const now = verifiedMerge.value;
          const projected = await this.projectEnqueuedItem(
            {
              taskId: mergedTaskId,
              baseId: task.baseId,
              item: {
                ...task,
                fieldIds: mergedFieldIds,
                id: mergedTaskId,
                status: 'pending',
                attempts: 0,
                maxAttempts: this.config.maxAttempts,
                nextRunAt: now,
                createdAt: now,
                updatedAt: now,
              },
              now,
              trx,
            },
            context
          );
          if (projected.isErr()) return err(projected.error);

          return ok({
            taskId: mergedTaskId,
            merged: backfillMerged,
            activity: projected.value.activity,
          });
        },
        {
          logger: this.logger,
          operation: 'enqueue_field_backfill',
          logContext: {
            baseId: task.baseId,
            tableId: task.tableId,
            changeType: FIELD_BACKFILL_CHANGE_TYPE,
          },
        }
      );
    };

    try {
      let result: Result<ActivityEnqueueOutcome, DomainError>;
      if (span && context?.tracer) {
        result = await context.tracer.withSpan(span, executeEnqueue);
      } else {
        result = await executeEnqueue();
      }
      if (result.isErr()) return err(result.error);
      await this.publishActivityChanged(result.value.activity, context);
      await this.publishActivityChanged(result.value.claimActivity, context);
      span?.setAttribute('outbox.relayClaimed', Boolean(result.value.claimed));
      await this.scheduleWakeup(
        {
          taskId: result.value.taskId,
          baseId: task.baseId,
          cause: result.value.merged ? 'merged' : 'created',
          traceparent: task.traceparent,
          tracestate: task.tracestate,
        },
        context
      );
      return ok({
        taskId: result.value.taskId,
        merged: result.value.merged,
        ...(result.value.claimed ? { claimed: result.value.claimed } : {}),
      });
    } finally {
      span?.end();
    }
  }

  async enqueueSeedTask(
    task: ComputedUpdateSeedTaskInput,
    context?: IExecutionContext
  ): Promise<Result<{ taskId: string; merged: boolean }, DomainError>> {
    return this.enqueueSeedTaskInternal(task, context);
  }

  private async enqueueSeedTaskInternal(
    input: ComputedUpdateSeedTaskInput,
    context?: IExecutionContext,
    notify = true,
    captureFreshOrigin = true
  ): Promise<Result<{ taskId: string; merged: boolean }, DomainError>> {
    const task = this.scopeTaskToLane(this.withTraceOrigin(input, context, captureFreshOrigin));
    const transaction = notify ? getPostgresTransaction(context) : null;
    const seedKey = JSON.stringify([task.baseId, task.seedTableId, task.planHash, task.changeType]);
    const ownedTaskId = transaction
      ? this.seedTasksByTransaction.get(transaction)?.get(seedKey)
      : undefined;
    const span = context?.tracer?.startSpan('teable.outbox.enqueueSeedTask', {
      'outbox.baseId': task.baseId,
      'outbox.seedTableId': task.seedTableId,
      'outbox.changeType': task.changeType,
      'outbox.seedCount': task.seedRecordIds.length,
    });

    const executeEnqueue = async (): Promise<Result<ActivityEnqueueOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;

      return runInTransaction<ActivityEnqueueOutcome>(
        db,
        context,
        async (trx) => {
          const ownedTask = ownedTaskId
            ? await trx
                .selectFrom(OUTBOX_TABLE)
                .selectAll()
                .select(outboxInstantColumns())
                .where('id', '=', ownedTaskId)
                .where('worker_lane', '=', this.config.workerLane)
                .where('status', '=', DEFAULT_STATUS)
                .forUpdate()
                .executeTakeFirst()
            : undefined;
          // Try-lock only; see enqueueOrMerge for the bypass-insert rationale. The bypass
          // plan hash also keeps the insert clear of the pending-unique index.
          const mergeLockAcquired =
            ownedTask != null ||
            (await tryAcquireOutboxAdvisoryLock(
              trx,
              buildOutboxLockKey({
                baseId: task.baseId,
                seedTableId: task.seedTableId,
                planHash: task.planHash,
                changeType: SEED_CHANGE_TYPE,
              }),
              'merge'
            ));
          if (!mergeLockAcquired) {
            const bypassTask = {
              ...task,
              planHash: uniquifyPlanHash(task.planHash),
            };
            this.logger.debug('computed:outbox:seed_merge_lock_busy_bypass_insert', {
              baseId: task.baseId,
              seedTableId: task.seedTableId,
              planHash: bypassTask.planHash,
            });
            const taskId = await this.insertSeedTask(trx, bypassTask, claimClock);
            if (!taskId) {
              return err(
                domainError.infrastructure({
                  message: 'Failed to insert seed task under bypass plan hash',
                })
              );
            }
            const verifiedBypass = await this.verifyOutboxTaskPersisted(trx, {
              taskId,
              planHash: bypassTask.planHash,
              merged: false,
              phase: 'seed_bypass_insert',
              baseId: task.baseId,
              seedTableId: task.seedTableId,
              changeType: SEED_CHANGE_TYPE,
            });
            if (verifiedBypass.isErr()) return err(verifiedBypass.error);
            const now = verifiedBypass.value;
            const projected = await this.projectEnqueuedItem(
              {
                taskId,
                baseId: task.baseId,
                item: {
                  ...bypassTask,
                  id: taskId,
                  status: 'pending',
                  attempts: 0,
                  maxAttempts: this.config.maxAttempts,
                  nextRunAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
                now,
                trx,
              },
              context
            );
            if (projected.isErr()) return err(projected.error);
            return ok({
              taskId,
              merged: false,
              activity: projected.value.activity,
            });
          }

          const existing = ownedTask ?? (await this.findPendingSeedTask(trx, task));

          if (!existing) {
            const identityOccupied = await this.isPendingPlanIdentityOccupied(trx, {
              baseId: task.baseId,
              seedTableId: task.seedTableId,
              planHash: task.planHash,
              changeType: SEED_CHANGE_TYPE,
            });
            const effectiveTask = identityOccupied
              ? { ...task, planHash: uniquifyPlanHash(task.planHash) }
              : task;
            const taskId = await this.insertSeedTask(trx, effectiveTask, claimClock);
            if (taskId) {
              const verifiedInsert = await this.verifyOutboxTaskPersisted(trx, {
                taskId,
                planHash: effectiveTask.planHash,
                merged: false,
                phase: 'seed_insert',
                baseId: task.baseId,
                seedTableId: task.seedTableId,
                changeType: SEED_CHANGE_TYPE,
              });
              if (verifiedInsert.isErr()) return err(verifiedInsert.error);
              const now = verifiedInsert.value;
              const projected = await this.projectEnqueuedItem(
                {
                  taskId,
                  baseId: task.baseId,
                  item: {
                    ...effectiveTask,
                    id: taskId,
                    status: 'pending',
                    attempts: 0,
                    maxAttempts: this.config.maxAttempts,
                    nextRunAt: now,
                    createdAt: now,
                    updatedAt: now,
                  },
                  now,
                  trx,
                },
                context
              );
              if (projected.isErr()) return err(projected.error);
              return ok({
                taskId,
                merged: false,
                activity: projected.value.activity,
              });
            }

            const conflicted = await this.findPendingSeedTask(trx, task);
            if (!conflicted) {
              return err(
                domainError.infrastructure({
                  message: 'Failed to merge seed task after pending outbox conflict',
                })
              );
            }

            const { taskId: mergedTaskId, merged: conflictMerged } = await this.mergeSeedTask(
              trx,
              conflicted,
              task,
              claimClock
            );
            const verifiedConflictMerge = await this.verifyOutboxTaskPersisted(trx, {
              taskId: mergedTaskId,
              planHash: task.planHash,
              merged: conflictMerged,
              phase: 'seed_conflict_merge',
              baseId: task.baseId,
              seedTableId: task.seedTableId,
              changeType: SEED_CHANGE_TYPE,
            });
            if (verifiedConflictMerge.isErr()) return err(verifiedConflictMerge.error);
            const now = verifiedConflictMerge.value;
            const projected = await this.projectEnqueuedItem(
              {
                taskId: mergedTaskId,
                baseId: task.baseId,
                item: {
                  ...task,
                  id: mergedTaskId,
                  status: 'pending',
                  attempts: 0,
                  maxAttempts: this.config.maxAttempts,
                  nextRunAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
                now,
                trx,
              },
              context
            );
            if (projected.isErr()) return err(projected.error);
            return ok({
              taskId: mergedTaskId,
              merged: conflictMerged,
              activity: projected.value.activity,
            });
          }

          const { taskId, merged } = await this.mergeSeedTask(trx, existing, task, claimClock);
          const verifiedMerge = await this.verifyOutboxTaskPersisted(trx, {
            taskId,
            planHash: task.planHash,
            merged,
            phase: 'seed_merge',
            baseId: task.baseId,
            seedTableId: task.seedTableId,
            changeType: SEED_CHANGE_TYPE,
          });
          if (verifiedMerge.isErr()) return err(verifiedMerge.error);
          const now = verifiedMerge.value;
          const projected = await this.projectEnqueuedItem(
            {
              taskId,
              baseId: task.baseId,
              item: {
                ...task,
                id: taskId,
                status: 'pending',
                attempts: 0,
                maxAttempts: this.config.maxAttempts,
                nextRunAt: now,
                createdAt: now,
                updatedAt: now,
              },
              now,
              trx,
            },
            context
          );
          if (projected.isErr()) return err(projected.error);
          return ok({ taskId, merged, activity: projected.value.activity });
        },
        {
          logger: this.logger,
          operation: 'enqueue_seed',
          logContext: {
            baseId: task.baseId,
            seedTableId: task.seedTableId,
            changeType: SEED_CHANGE_TYPE,
          },
        }
      );
    };

    try {
      let result: Result<ActivityEnqueueOutcome, DomainError>;
      if (span && context?.tracer) {
        result = await context.tracer.withSpan(span, executeEnqueue);
      } else {
        result = await executeEnqueue();
      }
      if (result.isErr()) return err(result.error);
      await this.publishActivityChanged(result.value.activity, context);
      let shouldNotify = notify;
      if (transaction) {
        let tasks = this.seedTasksByTransaction.get(transaction);
        if (!tasks) {
          tasks = new Map();
          this.seedTasksByTransaction.set(transaction, tasks);
        }
        shouldNotify = tasks.get(seedKey) !== result.value.taskId;
        tasks.set(seedKey, result.value.taskId);
      }
      if (shouldNotify) {
        await this.scheduleWakeup(
          {
            taskId: result.value.taskId,
            baseId: task.baseId,
            cause: result.value.merged ? 'merged' : 'created',
            traceparent: task.traceparent,
            tracestate: task.tracestate,
          },
          context
        );
      }
      return ok({ taskId: result.value.taskId, merged: result.value.merged });
    } finally {
      span?.end();
    }
  }

  private async resolveFullScanState(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: ComputedUpdateOutboxTaskInput | FieldBackfillOutboxTaskInput
  ): Promise<FullScanState | undefined> {
    const family = classifyFreshFullScan(task);
    const backfill = 'taskType' in task;
    // Cursor/exclusion continuations keep the parent's generation. A new plan
    // discovered after settling a stage has its own coverage and starts fresh.
    if (task.predecessorTaskId && (backfill ? task.cursor : task.partialStageBudget)) {
      const parent = await trx
        .selectFrom(OUTBOX_TABLE)
        .select('dirty_stats')
        .where('id', '=', task.predecessorTaskId)
        .where('base_id', '=', task.baseId)
        .where('worker_lane', '=', this.config.workerLane)
        .where('status', '=', PROCESSING_STATUS)
        .executeTakeFirst();
      const active = parseFullScanState(parent?.dirty_stats);
      if (active?.started) return active;
    }
    return family;
  }

  private async findFreshFullScan(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    baseId: string,
    seedTableId: string,
    scan: FullScanState
  ): Promise<OutboxRow | undefined> {
    if (scan.started) return undefined;
    // Never wait behind another writer. Concurrent inserts have independent
    // identities and are consolidated under the claim fence before execution.
    return trx
      .selectFrom(OUTBOX_TABLE)
      .selectAll()
      .select(outboxInstantColumns())
      .where('base_id', '=', baseId)
      .where('worker_lane', '=', this.config.workerLane)
      .where('seed_table_id', '=', seedTableId)
      .where('status', '=', DEFAULT_STATUS)
      .where(sql<boolean>`dirty_stats->'fullScan'->>'family' = ${scan.family}`)
      .where(sql<boolean>`dirty_stats->'fullScan'->>'started' is null`)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
  }

  private fullScanAvailableCondition(
    eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
    reclaimBefore?: Date
  ) {
    // Match the claim fence by output scope, including scans from different merge families.
    return eb.or([
      sql<boolean>`o.dirty_stats->'fullScan' is null`,
      eb.not(
        eb.exists(
          eb
            .selectFrom(`${OUTBOX_TABLE} as scan_blocker`)
            .select(sql<number>`1`.as('one'))
            .whereRef('scan_blocker.base_id', '=', 'o.base_id')
            .whereRef('scan_blocker.worker_lane', '=', 'o.worker_lane')
            .whereRef('scan_blocker.id', '!=', 'o.id')
            .where('scan_blocker.status', 'in', [DEFAULT_STATUS, PROCESSING_STATUS])
            .where(
              buildFullScanBlockerCondition(
                sql<string>`o.dirty_stats->'fullScan'->>'scope'`,
                sql<string | null>`o.dirty_stats->'fullScan'->>'generation'`,
                reclaimBefore
                  ? {
                      before: reclaimBefore,
                      id: sql<string>`o.id`,
                      fenced: sql<boolean>`o.locked_by is null`,
                    }
                  : undefined
              )
            )
        )
      ),
    ]);
  }

  private fullScanBlockers(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    scan: FullScanState,
    reclaimBefore?: Date,
    predecessorId?: string
  ) {
    const relayPredecessorId = scan.started ? predecessorId : undefined;
    const owner = relayPredecessorId
      ? 'relay'
      : row.status === PROCESSING_STATUS && reclaimBefore
        ? { before: reclaimBefore, id: String(row.id), fenced: row.locked_by == null }
        : undefined;
    const blockers = db
      .selectFrom(`${OUTBOX_TABLE} as scan_blocker`)
      .where('scan_blocker.base_id', '=', String(row.base_id))
      .where('scan_blocker.worker_lane', '=', this.config.workerLane)
      .where('scan_blocker.id', '!=', String(row.id))
      .where('scan_blocker.status', 'in', [DEFAULT_STATUS, PROCESSING_STATUS])
      .where(buildFullScanBlockerCondition(scan.scope, scan.generation ?? null, owner));
    return relayPredecessorId
      ? blockers.where('scan_blocker.id', '!=', relayPredecessorId)
      : blockers;
  }

  private async admitFullScan(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    reclaimBefore?: Date,
    predecessorId?: string
  ): Promise<boolean> {
    const scan = parseFullScanState(row.dirty_stats);
    if (!scan) return true;
    const acquired = await tryAcquireOutboxAdvisoryLock(
      trx,
      `v2:outbox:full-claim:${this.config.workerLane}:${String(row.base_id)}:${scan.scope}`,
      'claim_base'
    );
    // Batch, targeted, takeover and relay claims use the same lock. Re-read
    // blockers after locking so competing transactions cannot both admit work.
    if (!acquired) return false;
    const blocker = await this.fullScanBlockers(trx, row, scan, reclaimBefore, predecessorId)
      .select(sql<number>`1`.as('one'))
      .limit(1)
      .executeTakeFirst();
    return !blocker;
  }

  // Called under the scope lock after all other claim gates have passed. Lock
  // every stale peer before revoking any token. A missed heartbeat or settlement
  // lock must leave the whole scope untouched so the next attempt can retry.
  private async fenceExpiredScanPeers(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    reclaimBefore: Date
  ): Promise<boolean> {
    if (row.locked_by == null) return true;
    const scan = parseFullScanState(row.dirty_stats);
    if (!scan) return true;
    const peers = trx
      .selectFrom(OUTBOX_TABLE)
      .select('id')
      .where('worker_lane', '=', this.config.workerLane)
      .where('base_id', '=', String(row.base_id))
      .where('id', '!=', String(row.id))
      .where('status', '=', PROCESSING_STATUS)
      .where('locked_by', 'is not', null)
      .where(sql<boolean>`dirty_stats->'fullScan'->>'scope' = ${scan.scope}`)
      .where(sql<boolean>`dirty_stats->'fullScan'->>'started' = 'true'`);
    const locked = await peers
      .where(
        sql<boolean>`(locked_at is null or locked_at <= ${computedScheduleInstant(reclaimBefore)})`
      )
      .forUpdate()
      .skipLocked()
      .execute();
    const ids = locked.map((peer) => String(peer.id));
    const busy = await (ids.length ? peers.where('id', 'not in', ids) : peers)
      .limit(1)
      .executeTakeFirst();
    if (busy) return false;
    if (ids.length) {
      // Processing status preserves attempt accounting and exhaustion on reclaim.
      await trx
        .updateTable(OUTBOX_TABLE)
        .set({ locked_by: null, locked_at: null })
        .where('id', 'in', ids)
        .execute();
    }
    return true;
  }

  private async isPendingPlanIdentityOccupied(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    params: { baseId: string; seedTableId: string; planHash: string; changeType: string }
  ): Promise<boolean> {
    const row = await trx
      .selectFrom(OUTBOX_TABLE)
      .select(sql<number>`1`.as('one'))
      .where('base_id', '=', params.baseId)
      .where('worker_lane', '=', this.config.workerLane)
      .where('seed_table_id', '=', params.seedTableId)
      .where('plan_hash', '=', params.planHash)
      .where('change_type', '=', params.changeType)
      .where('status', '=', DEFAULT_STATUS)
      .executeTakeFirst();
    return row != null;
  }

  /**
   * Final gate check on the row that will actually be claimed. Pending-family
   * consolidation runs after the claim query filtered candidates and can merge
   * rows into the survivor, so the hold is re-evaluated on the final row.
   */
  private async isDependentRepairHeld(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow
  ): Promise<boolean> {
    if (!String(row.plan_hash).includes(DEPENDENT_REPAIR_PLAN_HASH_PREFIX)) return false;
    const held = await trx
      .selectFrom(`${OUTBOX_TABLE} as o`)
      .select(sql<number>`1`.as('one'))
      .where('o.id', '=', String(row.id))
      .where((eb) => eb.not(this.dependentRepairReadyCondition(eb)))
      .executeTakeFirst();
    return held != null;
  }

  /** Coalesce only locked, due pending siblings; never hydrate an unbounded ledger. */
  private async consolidatePendingFamily(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    now: Date,
    selectedIds: string[],
    context?: IExecutionContext
  ): Promise<Result<OutboxRow, DomainError>> {
    const fullScan = parseFullScanState(row.dirty_stats);
    if (
      row.status !== DEFAULT_STATUS ||
      fullScan?.started ||
      hasPendingMatch(parseJsonArray<ComputedUpdateOutboxTaskInput['edges'][number]>(row.edges)) ||
      String(row.plan_hash).includes(DEPENDENT_REPAIR_PLAN_HASH_PREFIX) ||
      hasProtectedMergeState((parseJsonValue(row.dirty_stats) ?? {}) as object)
    ) {
      return ok(row);
    }
    const taskId = String(row.id);
    const acquired = await tryAcquireOutboxAdvisoryLock(
      trx,
      buildOutboxLockKey({
        baseId: String(row.base_id),
        seedTableId: String(row.seed_table_id),
        planHash: String(row.plan_hash),
        changeType: String(row.change_type),
      }),
      'merge'
    );
    if (!acquired) return ok(row);

    // The survivor may already be locked by a batch/by-ID claim. Never wait for
    // sibling locks: an enqueuer may own one while waiting for this survivor.
    const siblings = await trx
      .selectFrom(OUTBOX_TABLE)
      .selectAll()
      .select(outboxInstantColumns())
      .where('base_id', '=', String(row.base_id))
      .where('worker_lane', '=', this.config.workerLane)
      .where('seed_table_id', '=', String(row.seed_table_id))
      .where('change_type', '=', String(row.change_type))
      .where((eb) =>
        fullScan
          ? sql<boolean>`dirty_stats->'fullScan'->>'family' = ${fullScan.family} and dirty_stats->'fullScan'->>'started' is null`
          : buildPendingMergeFamilyCondition(eb, String(row.plan_hash))
      )
      .where('status', '=', DEFAULT_STATUS)
      .where('next_run_at', '<=', computedScheduleInstant(now))
      .where('id', 'not in', [taskId, ...selectedIds])
      .orderBy('created_at')
      .orderBy('id')
      .limit(32)
      .forUpdate()
      .skipLocked()
      .execute();
    if (siblings.length === 0) return ok(row);

    const ids = [taskId, ...siblings.map((sibling) => String(sibling.id))];
    // A legacy implicit ledger root can have durable frontier/exclusions even
    // without ledgerScopeId in its payload. It must retain its own task identity.
    const protectedScopes = await Promise.all(
      [STAGE_LEDGER_TABLE, CHANGE_FRONTIER_TABLE].map((table) =>
        trx.selectFrom(table).select('scope_id').where('scope_id', 'in', ids).distinct().execute()
      )
    );
    const protectedIds = new Set(
      protectedScopes.flatMap((roots) => roots.map((root) => String(root.scope_id)))
    );
    if (protectedIds.has(taskId)) return ok(row);
    const counts = await trx
      .selectFrom(OUTBOX_SEED_TABLE)
      .select(['task_id', sql<number>`count(*)::integer`.as('count')])
      .where('task_id', 'in', ids)
      .groupBy('task_id')
      .execute();
    const seedCounts = new Map(counts.map((count) => [String(count.task_id), Number(count.count)]));
    const countSeeds = (candidate: OutboxRow) =>
      candidate.seed_record_ids === null
        ? (seedCounts.get(String(candidate.id)) ?? 0)
        : countSeedRecords(
            parseSeedGroups(candidate.seed_record_ids, String(candidate.seed_table_id))
          );
    let seedCount = countSeeds(row);
    const maxSeeds = Math.max(1, Math.trunc(this.config.maxSeedRecordsPerTask));
    for (const sibling of siblings) {
      if (
        protectedIds.has(String(sibling.id)) ||
        hasProtectedMergeState((parseJsonValue(sibling.dirty_stats) ?? {}) as object)
      )
        continue;
      const siblingCount = countSeeds(sibling);
      // Conservative sum (before dedupe) bounds both hydration and merge work.
      if (seedCount + siblingCount > maxSeeds) continue;
      const seedMap = await this.loadSeedRecords(trx, [sibling]);
      const incoming = toAnyOutboxItem(sibling, seedMap.get(String(sibling.id)) ?? []);
      const siblingCreatedAt = readOutboxTimestamp(sibling, 'created_at')!;
      const rowCreatedAt = readOutboxTimestamp(row, 'created_at')!;
      const siblingSourceChangedAt = readOutboxTimestamp(sibling, 'source_changed_at');
      const siblingNextRunAt = readOutboxTimestamp(sibling, 'next_run_at')!;
      const sourceFirst = siblingCreatedAt.getTime() < rowCreatedAt.getTime();
      // Seed merging owns its history, including markers for missing intermediate images.
      const beforeImages = isSeedOutboxItem(incoming)
        ? undefined
        : mergeBeforeImageRecordDtos(
            parseBeforeImageRecordDtos(sourceFirst ? sibling.dirty_stats : row.dirty_stats),
            parseBeforeImageRecordDtos(sourceFirst ? row.dirty_stats : sibling.dirty_stats)
          );
      const merged = await this.mergeRetryTaskIntoPending(trx, row, incoming, now);
      if (!merged.merged || merged.taskId !== taskId) {
        return err(
          domainError.infrastructure({
            message: 'Lost pending family consolidation survivor',
          })
        );
      }
      row = await trx
        .updateTable(OUTBOX_TABLE)
        .set({
          created_at: sql`LEAST(created_at, ${computedScheduleInstant(siblingCreatedAt)})`,
          source_changed_at: siblingSourceChangedAt
            ? sql`LEAST(source_changed_at, ${computedScheduleInstant(siblingSourceChangedAt)})`
            : sql`source_changed_at`,
          next_run_at: sql`LEAST(next_run_at, ${computedScheduleInstant(siblingNextRunAt)})`,
          ...(beforeImages
            ? {
                dirty_stats: sql`jsonb_set(coalesce(dirty_stats, '{}'::jsonb), '{beforeImageRecords}', ${JSON.stringify(beforeImages)}::jsonb)`,
              }
            : {}),
          origin_run_ids: [
            ...new Set([
              ...parseStringArray(row.origin_run_ids),
              ...parseStringArray(sibling.origin_run_ids),
              String(sibling.run_id),
            ]),
          ],
        })
        .where('id', '=', taskId)
        .where('status', '=', DEFAULT_STATUS)
        .returningAll()
        .returning(outboxInstantColumns())
        .executeTakeFirstOrThrow();
      // Transfer field activity before removing the donor's queued references.
      const mergedSeeds = await this.loadSeedRecords(trx, [row]);
      const projected = await this.projectEnqueuedItem(
        {
          taskId,
          baseId: String(row.base_id),
          item: toAnyOutboxItem(row, mergedSeeds.get(taskId) ?? []),
          now,
          trx,
        },
        context
      );
      if (projected.isErr()) return err(projected.error);
      const retired = await this.activityProjector.onTaskDone(
        {
          taskId: String(sibling.id),
          baseId: String(sibling.base_id),
          now,
          trx,
        },
        context
      );
      if (retired.isErr()) return err(retired.error);
      await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', String(sibling.id)).execute();
      await trx
        .deleteFrom(OUTBOX_TABLE)
        .where('id', '=', String(sibling.id))
        .where('status', '=', DEFAULT_STATUS)
        .execute();
      seedCount += siblingCount;
    }
    return ok(row);
  }

  private async boundSeedTaskForClaim(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    now: Date,
    afterCommit: Array<() => Promise<void>>,
    context?: IExecutionContext,
    publishPreparationWakeup = true
  ): Promise<Result<OutboxRow | null, DomainError>> {
    const metadata = parseJsonValue(row.dirty_stats);
    const maxSeeds = Math.max(1, Math.trunc(this.config.maxSeedRecordsPerTask));
    if (
      row.seed_record_ids === null &&
      ['insert', 'update', 'delete'].includes(String(row.change_type)) &&
      metadata &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata)
    ) {
      const restoring = 'plannedRerun' in metadata && metadata.plannedRerun === true;
      const preparing = 'preparingFrontier' in metadata && metadata.preparingFrontier === true;
      const scopeId = String(row.id);
      const seeds = resolveTableSql(trx, OUTBOX_SEED_TABLE);
      const large =
        !restoring &&
        !preparing &&
        !hasProtectedMergeState(metadata) &&
        this.config.stageMaxDirtyRecords > 0 &&
        (
          await sql`select 1 from ${seeds} where task_id=${scopeId}
          limit 1 offset ${maxSeeds}`.execute(trx)
        ).rows.length > 0;
      if (restoring || preparing || large) {
        // The locked task owns both tables. Move one page per claim transaction,
        // preserving replay membership even after the executor retires its frontier.
        // Older consumers finish plannedRerun with positive row_number() values.
        // Reserve negative seq for our pages so their seq-based retirement cannot
        // discard an unprocessed row sharing a sequence number after a takeover.
        const ledger = resolveTableSql(trx, STAGE_LEDGER_TABLE);
        const pageSize =
          this.config.stageMaxDirtyRecords > 0
            ? Math.min(maxSeeds, this.config.stageMaxDirtyRecords)
            : maxSeeds;
        // Freeze the complete explicit input count before the first page moves.
        // Old plannedRerun writers used positive row_number(); paged writers use
        // negative seq. Generated rerun-source copies use the default seq of 0.
        const recordedCount = parseSeedRecordCount(metadata);
        const frozenCount = recordedCount ?? (await countTaskSeedInputs(trx, scopeId));
        await sql`with page as (
          select table_id, record_id from ${seeds} where task_id=${scopeId}
          order by table_id, record_id limit ${pageSize}
        ), moved as (
          delete from ${seeds} s using page p where s.task_id=${scopeId}
            and (s.table_id,s.record_id)=(p.table_id,p.record_id) returning s.table_id,s.record_id
        ), numbered as (
          select table_id, record_id,
            least(coalesce((select min(seq) from ${ledger}
              where scope_id=${scopeId} and kind='frontier'),0),0) -
            row_number() over (order by table_id,record_id) as seq
          from moved
        ), inserted as (
          insert into ${ledger}(scope_id,kind,table_id,record_id,seq)
            select ${scopeId},kind,table_id,record_id,seq from numbered
            cross join (values ('frontier'),('rerun-source')) as kinds(kind)
            on conflict do nothing
            returning 1
        ) select 1`.execute(trx);
        // Capture is complete across the ledger and remaining durable seeds even
        // if this process dies after the page commits but before the next claim.
        await sql`insert into ${ledger}(scope_id,kind,table_id,record_id)
          values(${scopeId},'rerun-input-v1','','') on conflict do nothing`.execute(trx);
        const planMetadata = { ...metadata } as Record<string, unknown>;
        delete planMetadata.plannedRerun;
        delete planMetadata.preparingFrontier;
        const budget = parsePartialStageBudget(metadata) ?? {
          maxSteps: 1,
          maxFields: this.config.stageMaxFields,
          maxEdges: this.config.stageMaxEdges,
        };
        const progress = {
          ...planMetadata,
          ledgerScopeId: scopeId,
          partialStageBudget: budget,
          seedRecordCount: frozenCount,
        };
        const remaining =
          await sql`select 1 from ${seeds} where task_id=${scopeId} limit 1`.execute(trx);
        const currentPlanHash = String(row.plan_hash ?? '');
        const frontierPrefix = `frontier:${scopeId}:`;
        if (remaining.rows.length) {
          const frontierPlanHash = currentPlanHash.startsWith(frontierPrefix)
            ? currentPlanHash
            : `${frontierPrefix}${currentPlanHash}`;
          await trx
            .updateTable(OUTBOX_TABLE)
            .set({
              status: DEFAULT_STATUS,
              locked_at: null,
              locked_by: null,
              next_run_at: computedScheduleInstant(now),
              plan_hash: frontierPlanHash,
              dirty_stats: toJsonValue({
                ...progress,
                preparingFrontier: true,
                plannedRerun: true,
              }),
            })
            .where('id', '=', scopeId)
            .execute();
          // Broker admissions re-arm through their eligibility handler. Other
          // callers retain an after-commit wakeup if they exit between pages.
          if (publishPreparationWakeup) {
            const publishContext = withoutTransaction(this.resolvePublishContext(context));
            afterCommit.push(() =>
              this.scheduleWakeup(
                {
                  taskId: scopeId,
                  baseId: String(row.base_id),
                  cause: 'replay',
                  wakeupId: `cuwd-prep-${scopeId}-${Math.floor(now.getTime() / 1000)}`,
                  ...parseTracePropagationCarrier(metadata),
                },
                publishContext
              )
            );
          }
          return ok(null);
        }
        const restoredPlanHash = currentPlanHash.startsWith(frontierPrefix)
          ? currentPlanHash.slice(frontierPrefix.length)
          : undefined;
        const dirtyStats = toJsonValue(progress);
        await trx
          .updateTable(OUTBOX_TABLE)
          .set({
            seed_record_ids: toJsonValue([]),
            dirty_stats: dirtyStats,
            ...(restoredPlanHash !== undefined ? { plan_hash: restoredPlanHash } : {}),
          })
          .where('id', '=', scopeId)
          .execute();
        return ok({
          ...row,
          seed_record_ids: [],
          dirty_stats: dirtyStats,
          ...(restoredPlanHash !== undefined ? { plan_hash: restoredPlanHash } : {}),
        });
      }
    }
    // Freeze fully prepared legacy rows before execution clears their ledger.
    // The task-owned marker distinguishes explicit input membership from other scopes.
    if (
      Array.isArray(row.seed_record_ids) &&
      row.seed_record_ids.length === 0 &&
      metadata &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      parseSeedRecordCount(metadata) === undefined &&
      parseLedgerScopeId(metadata) === String(row.id)
    ) {
      const recoveredCount = await countTaskSeedInputs(trx, String(row.id));
      const dirtyStats = toJsonValue({ ...metadata, seedRecordCount: recoveredCount });
      await trx
        .updateTable(OUTBOX_TABLE)
        .set({ dirty_stats: dirtyStats })
        .where('id', '=', String(row.id))
        .execute();
      return ok({ ...row, dirty_stats: dirtyStats });
    }
    if (row.change_type !== SEED_CHANGE_TYPE || row.seed_record_ids !== null) return ok(row);
    const count = await trx
      .selectFrom(OUTBOX_SEED_TABLE)
      .select(sql<number>`count(*)::integer`.as('count'))
      .where('task_id', '=', String(row.id))
      .executeTakeFirstOrThrow();
    if (count.count <= maxSeeds) return ok(row);

    // Use the existing worker chunk payload and enqueue/merge contract, but page
    // the ledger before deserializing it. A single transaction owns the parent,
    // every child enqueue, and parent completion; a failed split rolls them all back.
    const task = toSeedOutboxItem(row, []);
    const chunkCount = Math.ceil(count.count / maxSeeds);
    const transaction = new PostgresUnitOfWorkTransaction(trx as Transaction<DynamicDB>, 'data');
    const splitContext = bindUnitOfWorkTransaction(
      this.resolvePublishContext(context),
      transaction
    );
    let firstTaskId: string | undefined;
    let cursor: { rank: number; tableId: string; recordId: string } | undefined;
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
      const rank = sql<number>`case when table_id = ${task.seedTableId} then 0 else 1 end`;
      let query = trx
        .selectFrom(OUTBOX_SEED_TABLE)
        .select(['table_id', 'record_id'])
        .where('task_id', '=', task.id);
      if (cursor) {
        query = query.where(
          sql<boolean>`(${rank}, table_id, record_id) > (${cursor.rank}, ${cursor.tableId}, ${cursor.recordId})`
        );
      }
      const seeds = await query
        .orderBy(rank)
        .orderBy('table_id')
        .orderBy('record_id')
        .limit(maxSeeds)
        .execute();
      const groups: SeedGroup[] = [];
      for (const seed of seeds) {
        const tableId = String(seed.table_id);
        const recordId = String(seed.record_id);
        const last = groups[groups.length - 1];
        if (last?.tableId === tableId) last.recordIds.push(recordId);
        else groups.push({ tableId, recordIds: [recordId] });
        cursor = {
          rank: tableId === task.seedTableId ? 0 : 1,
          tableId,
          recordId,
        };
      }
      const enqueued = await this.enqueueSeedTaskInternal(
        buildSeedTaskChunk(task, splitSeedGroups(task.seedTableId, groups), chunkIndex, chunkCount),
        splitContext,
        false,
        false
      );
      if (enqueued.isErr()) return err(enqueued.error);
      firstTaskId ??= enqueued.value.taskId;
    }

    const done = await this.markDoneInternal(task, splitContext, undefined, count.count);
    if (done.isErr()) return err(done.error);
    if (!done.value || !firstTaskId)
      return err(
        domainError.infrastructure({
          message: 'Lost seed task ownership while splitting its ledger',
        })
      );

    const { baseId, seedTableId, planHash } = task;
    const publishContext = withoutTransaction(this.resolvePublishContext(context));
    afterCommit.push(async () => {
      await transaction.runAfterCommitHandlers();
      await this.publishSeedChunkWakeups(baseId, seedTableId, `${planHash}:chunk:`, publishContext);
    });

    const nowSql = computedScheduleInstant(now);
    const first = await trx
      .updateTable(OUTBOX_TABLE)
      .set({
        status: 'processing',
        locked_at: nowSql,
        locked_by: row.locked_by,
        updated_at: nowSql,
      })
      .where('id', '=', firstTaskId)
      .where('status', '=', DEFAULT_STATUS)
      .returningAll()
      .returning(outboxInstantColumns())
      .executeTakeFirstOrThrow();
    // A concurrent source may already have merged into this chunk. Its own
    // pending row is locked by enqueueSeedTask; bound that union as well.
    return this.boundSeedTaskForClaim(trx, first as OutboxRow, now, afterCommit, context);
  }

  private async publishSeedChunkWakeups(
    baseId: string,
    seedTableId: string,
    hashPrefix: string,
    context: IExecutionContext
  ): Promise<void> {
    let cursor: string | undefined;
    let hasMore = true;
    while (hasMore) {
      let query = this.db
        .selectFrom(OUTBOX_TABLE)
        .select(['id', computedTimestampAsInstant(sql.ref('next_run_at')).as('next_run_at')])
        .where('base_id', '=', baseId)
        .where('worker_lane', '=', this.config.workerLane)
        .where('seed_table_id', '=', seedTableId)
        .where('status', '=', DEFAULT_STATUS)
        .where(sql<boolean>`starts_with(plan_hash, ${hashPrefix})`);
      if (cursor) query = query.where('id', '>', cursor);
      const tasks = await query.orderBy('id').limit(100).execute();
      hasMore = tasks.length === 100;
      for (const task of tasks) {
        await this.scheduleWakeup(
          {
            taskId: task.id,
            baseId,
            availableAt: new Date(task.next_run_at),
            cause: 'created',
          },
          context
        );
        cursor = task.id;
      }
    }
  }

  private claimScopeAvailable(
    eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
    now: Date | typeof claimClock
  ) {
    const includeSpaceScope = this.db === this.metaDb;
    const notPaused = buildComputedTaskNotPausedCondition(eb, 'o', now, { includeSpaceScope });
    return includeSpaceScope
      ? eb.and([
          notPaused,
          buildComputedTaskNotForeignBoundCondition(eb, 'o'),
          this.dependentRepairReadyCondition(eb),
        ])
      : eb.and([notPaused, this.dependentRepairReadyCondition(eb)]);
  }

  async getNextPendingWakeup(
    baseId: string,
    dueBefore?: Date
  ): Promise<Result<ComputedOutboxWakeup | null, DomainError>> {
    return this.withDeadLetterGateFallback(() =>
      this.executeGetNextPendingWakeup(baseId, dueBefore)
    );
  }

  private async executeGetNextPendingWakeup(
    baseId: string,
    dueBefore?: Date
  ): Promise<Result<ComputedOutboxWakeup | null, DomainError>> {
    try {
      const db = this.db as unknown as Kysely<DynamicDB>;
      const reclaimBefore = leaseCutoff(this.config.processingLeaseMs);
      const candidate = await db
        .selectFrom(`${OUTBOX_TABLE} as o`)
        .select(['o.id', 'o.base_id', computedDatabaseInstant.as('claim_now')])
        .select([
          sql<string | null>`o.dirty_stats ->> 'traceparent'`.as('traceparent'),
          sql<string | null>`o.dirty_stats ->> 'tracestate'`.as('tracestate'),
        ])
        .where('o.base_id', '=', baseId)
        .where('o.worker_lane', '=', this.config.workerLane)
        .where('o.status', '=', DEFAULT_STATUS)
        // Let the column type determine how PostgreSQL interprets each bound.
        .where('o.next_run_at', '<=', claimClock)
        .$if(dueBefore != null, (qb) =>
          qb.where('o.next_run_at', '<=', computedScheduleInstant(dueBefore!))
        )
        .where((eb) => this.claimScopeAvailable(eb, claimClock))
        .where((eb) => this.fullScanAvailableCondition(eb))
        .where((eb) => buildProcessingConcurrencyCondition(eb, 'o', reclaimBefore, this.config))
        .orderBy('o.next_run_at', 'asc')
        .orderBy('o.id', 'asc')
        .limit(1)
        .forUpdate('o')
        .skipLocked()
        .executeTakeFirst();
      if (!candidate) return ok(null);
      const now = new Date(candidate.claim_now);
      // A space pause covers every candidate for this base in a split database.
      if (
        this.db !== this.metaDb &&
        !(await this.filterRowsPausedBySpace(db, [candidate], now)).length
      ) {
        return ok(null);
      }
      const taskId = String(candidate.id);
      return ok(
        createComputedOutboxWakeup({
          baseId,
          taskId,
          wakeupId: `cuwp-${taskId}`,
          relayDueBeforeMs: (dueBefore ?? now).getTime(),
          cause: 'replay',
          ...parseTracePropagationCarrier(candidate),
        })
      );
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to locate next pending task for ${baseId}: ${describeError(error)}`,
        })
      );
    }
  }

  async claimBatch(
    params: ClaimBatchParams,
    context?: IExecutionContext
  ): Promise<Result<ReadonlyArray<AnyOutboxItem>, DomainError>> {
    return this.withDeadLetterGateFallback(() => this.executeClaimBatch(params, context));
  }

  private async executeClaimBatch(
    params: ClaimBatchParams,
    context?: IExecutionContext
  ): Promise<Result<ReadonlyArray<AnyOutboxItem>, DomainError>> {
    const span = context?.tracer?.startSpan('teable.outbox.claimBatch', {
      'outbox.workerId': params.workerId,
      'outbox.limit': params.limit,
    });

    type ClaimBatchResult = {
      tasks: ReadonlyArray<AnyOutboxItem>;
      activity: ComputedActivityProjectionResult | null;
      deadLetterActivities: ReadonlyArray<ComputedActivityProjectionResult | null>;
      afterCommit?: Array<() => Promise<void>>;
      preparationProgress?: boolean;
    };
    const executeClaim = async (): Promise<Result<ClaimBatchResult, DomainError>> => {
      const reclaimLimit = Math.min(params.limit, this.config.reclaimBatchSize);
      const claimOwner = createClaimOwner(params.workerId);
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const includeSpaceScopeInSql = this.db === this.metaDb;

      // Emptiness probe outside the claim transaction: the drain loop's
      // terminating round and idle polls otherwise pay BEGIN + advisory lock +
      // two locked scans + COMMIT to learn there is nothing claimable. The
      // probe ignores pause/concurrency filters on purpose — it may report
      // work that the full round then filters out, never the reverse. Built on
      // the query builder (not raw sql) so withSchema table rewriting applies.
      const probeNow = computedScheduleInstant(params.now ?? claimClock);
      const probeReclaimBefore = params.now
        ? computedScheduleInstant(new Date(params.now.getTime() - this.config.processingLeaseMs))
        : leaseCutoff(this.config.processingLeaseMs);
      const probe = await db
        .selectNoFrom((eb) => [
          computedDatabaseInstant.as('claim_now'),
          eb
            .exists(
              eb
                .selectFrom(OUTBOX_TABLE)
                .select(sql<number>`1`.as('one'))
                .where('status', '=', DEFAULT_STATUS)
                .where('worker_lane', '=', this.config.workerLane)
                .where('next_run_at', '<=', probeNow)
            )
            .as('pending'),
          eb
            .exists(
              eb
                .selectFrom(OUTBOX_TABLE)
                .select(sql<number>`1`.as('one'))
                .where('status', '=', 'processing')
                .where('worker_lane', '=', this.config.workerLane)
                .where(sql<boolean>`("locked_at" is null or "locked_at" <= ${probeReclaimBefore})`)
            )
            .as('stale'),
        ])
        .executeTakeFirst();
      if (!probe?.pending && !probe?.stale) {
        return ok({ tasks: [], activity: null, deadLetterActivities: [] });
      }

      const now = params.now ?? new Date(probe.claim_now);
      const reclaimBefore = new Date(now.getTime() - this.config.processingLeaseMs);
      const nowSql = computedScheduleInstant(now);
      const reclaimBeforeSql = computedScheduleInstant(reclaimBefore);
      return runInTransaction<ClaimBatchResult>(
        db,
        context,
        async (trx) => {
          // Try-or-skip: another node inside a claim round means work is being drained;
          // parking every worker's claim behind one holder is how a single stuck claim
          // transaction stalls the whole fleet. Pending tasks are re-driven by their own
          // wakeups and the periodic redrive sweep.
          const claimLockAcquired = await tryAcquireOutboxAdvisoryLock(
            trx,
            OUTBOX_CLAIM_ADVISORY_LOCK_KEY,
            'claim_global'
          );
          if (!claimLockAcquired) {
            this.logger.debug('computed:outbox:claim_skipped_lock_busy', {
              workerId: params.workerId,
            });
            return ok({ tasks: [], activity: null, deadLetterActivities: [] });
          }
          const staleRows =
            reclaimLimit > 0
              ? await trx
                  .selectFrom(`${OUTBOX_TABLE} as o`)
                  .selectAll('o')
                  .select([
                    ...outboxInstantColumns('o'),
                    fieldControlIds('o').as('control_field_ids'),
                  ])
                  .where('o.status', '=', 'processing')
                  .where('o.worker_lane', '=', this.config.workerLane)
                  .where(sql<boolean>`("locked_at" is null or "locked_at" <= ${reclaimBeforeSql})`)
                  .where((eb) => this.claimScopeAvailable(eb, nowSql))
                  // A blocked generation must not occupy the entire reclaim page.
                  .where((eb) => this.fullScanAvailableCondition(eb, reclaimBefore))
                  .orderBy('locked_at', 'asc')
                  .orderBy('created_at', 'asc')
                  .limit(reclaimLimit)
                  .forUpdate()
                  .skipLocked()
                  .execute()
              : [];

          // An expired lease with no graceful markFailed means the previous run
          // died mid-task (OOM kill / SIGKILL). Charge the lost attempt at
          // reclaim — the only point where the crash is observable — so a
          // poison task cannot crash-loop below max_attempts forever. Tasks
          // whose budget is already spent are retired to the dead letter here
          // instead of being replayed.
          let exhaustedStale = staleRows.filter(
            (row) => Number(row.attempts) + 1 >= Number(row.max_attempts)
          );
          if (exhaustedStale.length > 0 && !includeSpaceScopeInSql) {
            // Space-scope pauses are JS-filtered in split data/meta mode; a
            // paused task must stay parked, not get dead-lettered.
            exhaustedStale = await this.filterRowsPausedBySpace(trx, exhaustedStale, now, context);
          }
          const retryableStale = staleRows.filter(
            (row) => Number(row.attempts) + 1 < Number(row.max_attempts)
          );

          const deadLetterActivities: (ComputedActivityProjectionResult | null)[] = [];
          if (exhaustedStale.length > 0) {
            const exhaustedSeedMap = await this.loadSeedRecords(trx, exhaustedStale);
            for (const row of exhaustedStale) {
              const task = toAnyOutboxItem(row, exhaustedSeedMap.get(String(row.id)) ?? []);
              const nextAttempts = Number(row.attempts) + 1;
              const terminalActivity = await this.moveToDeadLetterInTrx(
                trx,
                task,
                {
                  nextAttempts,
                  error: STALE_LEASE_EXHAUSTED_ERROR,
                  now,
                  opsStatementTimeouts: 0,
                },
                context
              );
              if (terminalActivity.isErr()) return err(terminalActivity.error);
              deadLetterActivities.push(terminalActivity.value);
              this.logger.warn('computed:outbox:dead_letter', {
                taskId: String(row.id),
                error: STALE_LEASE_EXHAUSTED_ERROR,
                attempts: nextAttempts,
                maxAttempts: Number(row.max_attempts),
                failureKind: 'stale_lease_exhausted',
              });
            }
          }

          const remaining = Math.max(params.limit - retryableStale.length, 0);
          const fairnessCutoffSql = computedScheduleInstant(
            new Date(now.getTime() - PENDING_FAIRNESS_AGE_MS)
          );
          const pendingRows =
            remaining > 0
              ? await trx
                  .selectFrom(`${OUTBOX_TABLE} as o`)
                  .selectAll('o')
                  .select([
                    ...outboxInstantColumns('o'),
                    fieldControlIds('o').as('control_field_ids'),
                  ])
                  .where('o.status', '=', DEFAULT_STATUS)
                  .where('o.worker_lane', '=', this.config.workerLane)
                  .where('o.next_run_at', '<=', nowSql)
                  .where((eb) => this.claimScopeAvailable(eb, nowSql))
                  .where((eb) => this.fullScanAvailableCondition(eb))
                  .where((eb) =>
                    buildProcessingConcurrencyCondition(eb, 'o', reclaimBefore, this.config)
                  )
                  // Promotion is by age, not complexity. Fresh work retains the
                  // lightweight-first heuristic, but cannot overtake aged due
                  // work forever. next_run_at remains an eligibility fence.
                  .orderBy(
                    sql`case when o.created_at <= ${fairnessCutoffSql} then o.created_at else null end`,
                    'asc'
                  )
                  .orderBy('o.estimated_complexity', 'asc')
                  .orderBy('o.next_run_at', 'asc')
                  .orderBy('o.created_at', 'asc')
                  .orderBy('o.id', 'asc')
                  .limit(remaining)
                  .forUpdate()
                  .skipLocked()
                  .execute()
              : [];

          // One worker executes its claims serially, so taking up to the
          // per-seed-table cap per scope in one round halves the claim rounds
          // a drain needs; filterRowsByConcurrency still enforces both caps
          // cumulatively against rows already processing.
          const candidateRows = dedupeClaimRowsByScope(
            [...retryableStale, ...pendingRows],
            Math.max(1, this.config.maxConcurrentProcessingPerSeedTable)
          );
          const unpausedRows = includeSpaceScopeInSql
            ? candidateRows
            : await this.filterRowsPausedBySpace(trx, candidateRows, now, context);
          const availableRows: OutboxRow[] = [];
          const selectedFullScans = new Set<string>();
          for (const row of unpausedRows) {
            const fullScan = parseFullScanState(row.dirty_stats);
            if (fullScan) {
              const key = `${String(row.base_id)}:${fullScan.scope}`;
              if (
                selectedFullScans.has(key) ||
                !(await this.admitFullScan(trx, row, reclaimBefore))
              ) {
                continue;
              }
              selectedFullScans.add(key);
            }
            availableRows.push(row);
          }
          let rows = await this.filterRowsByConcurrency(trx, availableRows, reclaimBefore);
          const fencedRows: OutboxRow[] = [];
          for (const row of rows) {
            if (await tryAcquireFieldClaimFence(trx, parseStringArray(row.control_field_ids))) {
              fencedRows.push(row);
            }
          }
          rows = fencedRows;
          if (rows.length === 0) return ok({ tasks: [], activity: null, deadLetterActivities });

          const selectedIds = rows.map((row) => String(row.id));
          for (let index = 0; index < rows.length; index++) {
            const consolidated = await this.consolidatePendingFamily(
              trx,
              rows[index]!,
              now,
              selectedIds,
              context
            );
            if (consolidated.isErr()) return err(consolidated.error);
            rows[index] = consolidated.value;
          }
          const blockedIds = new Set<string>();
          for (const row of rows) {
            if (
              (await this.isDependentRepairHeld(trx, row)) ||
              (row.status === PROCESSING_STATUS &&
                !(await this.fenceExpiredScanPeers(trx, row, reclaimBefore)))
            )
              blockedIds.add(String(row.id));
          }
          if (blockedIds.size > 0) {
            rows = rows.filter((row) => !blockedIds.has(String(row.id)));
          }
          if (rows.length === 0) return ok({ tasks: [], activity: null, deadLetterActivities });

          const reclaimedIdSet = new Set(retryableStale.map((row) => String(row.id)));
          const ids = rows.map((row) => String(row.id));
          const freshIds = ids.filter((id) => !reclaimedIdSet.has(id));
          const reclaimedIds = ids.filter((id) => reclaimedIdSet.has(id));
          if (freshIds.length > 0) {
            await trx
              .updateTable(OUTBOX_TABLE)
              .set({
                status: 'processing',
                locked_at: nowSql,
                locked_by: claimOwner,
                updated_at: nowSql,
                ...(selectedFullScans.size
                  ? {
                      dirty_stats: sql`case when dirty_stats ? 'fullScan' then ${startFullScanSql} else dirty_stats end`,
                    }
                  : {}),
              })
              .where('id', 'in', freshIds)
              .execute();
          }
          let reclaimedStats: Map<string, unknown> | undefined;
          if (reclaimedIds.length > 0) {
            const reclaimed = await trx
              .updateTable(OUTBOX_TABLE)
              .set({
                status: 'processing',
                locked_at: nowSql,
                locked_by: claimOwner,
                updated_at: nowSql,
                attempts: sql<number>`"attempts" + 1`,
                dirty_stats: resetClaimTimeouts,
              })
              .where('id', 'in', reclaimedIds)
              .returning(['id', 'dirty_stats'])
              .execute();
            reclaimedStats = new Map(reclaimed.map((item) => [String(item.id), item.dirty_stats]));
          }

          const afterCommit: Array<() => Promise<void>> = [];
          const boundedRows: OutboxRow[] = [];
          for (const row of rows) {
            const bounded = await this.boundSeedTaskForClaim(
              trx,
              {
                ...row,
                dirty_stats: reclaimedIdSet.has(String(row.id))
                  ? reclaimedStats!.get(String(row.id))
                  : startedFullScanMetadata(row),
                status: 'processing',
                attempts: reclaimedIdSet.has(String(row.id))
                  ? Number(row.attempts) + 1
                  : row.attempts,
                locked_at: now,
                locked_at_instant: now,
                locked_by: claimOwner,
                updated_at: now,
                updated_at_instant: now,
              },
              now,
              afterCommit,
              context
            );
            if (bounded.isErr()) return err(bounded.error);
            if (bounded.value) boundedRows.push(bounded.value);
          }
          const seedMap = await this.loadSeedRecords(trx, boundedRows);
          const tasks = boundedRows.map((row) =>
            toAnyOutboxItem(row, seedMap.get(String(row.id)) ?? [])
          );

          const activityResult = await this.activityProjector.onTasksClaimed(
            {
              tasks: tasks.map((task) => ({
                taskId: task.id,
                baseId: task.baseId,
              })),
              now,
              trx,
            },
            context
          );
          if (activityResult.isErr()) return err(activityResult.error);

          this.logger.debug('computed:outbox:claimed', {
            workerId: params.workerId,
            leaseOwner: claimOwner,
            claimedCount: rows.length,
            pendingCount: pendingRows.length,
            reclaimedCount: reclaimedIds.length,
            taskIds: ids,
          });

          if (reclaimedIds.length > 0) {
            this.logger.warn('computed:outbox:stale_processing_reclaimed', {
              workerId: params.workerId,
              leaseOwner: claimOwner,
              reclaimedCount: reclaimedIds.length,
              processingLeaseMs: this.config.processingLeaseMs,
              reclaimBefore,
              taskIds: reclaimedIds,
            });
          }

          return ok({
            tasks,
            activity: activityResult.value,
            deadLetterActivities,
            afterCommit,
            preparationProgress: boundedRows.length < rows.length,
          });
        },
        {
          logger: this.logger,
          operation: 'claim_batch',
          logContext: { workerId: params.workerId, limit: params.limit },
        }
      );
    };

    try {
      const transaction = getUnitOfWorkTransaction(context, 'data');
      const maxPreparationPages =
        params.maxPreparationPages === undefined
          ? 32
          : params.maxPreparationPages === Number.POSITIVE_INFINITY
            ? Number.POSITIVE_INFINITY
            : Number.isFinite(params.maxPreparationPages)
              ? Math.max(1, Math.trunc(params.maxPreparationPages))
              : 32;
      for (let preparationPages = 0; ;) {
        const result =
          span && context?.tracer
            ? await context.tracer.withSpan(span, executeClaim)
            : await executeClaim();
        if (result.isErr()) return err(result.error);
        await this.publishActivityChanged(result.value.activity, context);
        for (const deadLetterActivity of result.value.deadLetterActivities) {
          await this.publishActivityChanged(deadLetterActivity, context);
        }
        for (const notify of result.value.afterCommit ?? []) {
          if (transaction?.afterCommit) transaction.afterCommit(notify);
          else if (!transaction) await notify();
        }
        // A preparation page is progress, not an empty queue. Each next round
        // commits separately and repeats normal fairness/concurrency selection.
        // Never turn a caller-owned transaction into an unbounded drain.
        preparationPages += 1;
        if (
          result.value.tasks.length ||
          !result.value.preparationProgress ||
          preparationPages >= maxPreparationPages ||
          getPostgresTransaction(context)
        ) {
          return ok(result.value.tasks);
        }
      }
    } finally {
      span?.end();
    }
  }

  private async filterRowsPausedBySpace<Row extends OutboxRow>(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    rows: ReadonlyArray<Row>,
    now: Date,
    context?: IExecutionContext
  ): Promise<Row[]> {
    if (rows.length === 0) return [];

    const pausedSpaceRows = (await db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .select('scope_id')
      .where('scope_type', '=', 'space')
      .where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedScheduleInstant(now))])
      )
      .execute()) as Array<{ scope_id: string }>;

    const pausedSpaceIds = new Set(pausedSpaceRows.map((row) => String(row.scope_id)));
    if (pausedSpaceIds.size === 0) return [...rows];

    const baseIds = [...new Set(rows.map((row) => String(row.base_id)))];
    if (baseIds.length === 0) return [...rows];

    const metaDb = resolvePostgresDbOrTx(
      this.metaDb,
      context,
      'meta'
    ) as unknown as Kysely<DynamicDB>;
    const baseRows = (await metaDb
      .selectFrom('base')
      .select(['id', 'space_id'])
      .where('id', 'in', baseIds)
      .execute()) as Array<{ id: string; space_id: string | null }>;

    const pausedBaseIds = new Set(
      baseRows
        .filter((row) => row.space_id != null && pausedSpaceIds.has(String(row.space_id)))
        .map((row) => String(row.id))
    );

    return rows.filter((row) => !pausedBaseIds.has(String(row.base_id)));
  }

  private async filterRowsByConcurrency(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    rows: ReadonlyArray<OutboxRow>,
    reclaimBefore: Date
  ): Promise<OutboxRow[]> {
    if (rows.length === 0) return [];

    const baseIds = [...new Set(rows.map((row) => String(row.base_id)))];
    const activeRows = (await db
      .selectFrom(OUTBOX_TABLE)
      .select(['base_id', 'seed_table_id'])
      .where('status', '=', 'processing')
      .where('locked_at', 'is not', null)
      .where('locked_at', '>', computedScheduleInstant(reclaimBefore))
      .where('base_id', 'in', baseIds)
      .execute()) as OutboxRow[];

    const activeByBase = new Map<string, number>();
    const activeBySeed = new Map<string, number>();
    for (const row of activeRows) {
      const baseId = String(row.base_id);
      const seedScope = getClaimLockScope(row);
      activeByBase.set(baseId, (activeByBase.get(baseId) ?? 0) + 1);
      activeBySeed.set(seedScope, (activeBySeed.get(seedScope) ?? 0) + 1);
    }

    const selected: OutboxRow[] = [];
    for (const row of rows) {
      const baseId = String(row.base_id);
      const seedScope = getClaimLockScope(row);
      const baseCount = activeByBase.get(baseId) ?? 0;
      const seedCount = activeBySeed.get(seedScope) ?? 0;
      if (
        baseCount >= this.config.maxConcurrentProcessingPerBase ||
        seedCount >= this.config.maxConcurrentProcessingPerSeedTable
      ) {
        continue;
      }
      selected.push(row);
      activeByBase.set(baseId, baseCount + 1);
      activeBySeed.set(seedScope, seedCount + 1);
    }
    return selected;
  }

  async claimById(
    params: ClaimByIdParams,
    context?: IExecutionContext
  ): Promise<Result<AnyOutboxItem | null, DomainError>> {
    return this.withDeadLetterGateFallback(() => this.executeClaimById(params, context));
  }

  private async executeClaimById(
    params: ClaimByIdParams,
    context?: IExecutionContext
  ): Promise<Result<AnyOutboxItem | null, DomainError>> {
    const span = context?.tracer?.startSpan('teable.outbox.claimById', {
      'outbox.taskId': params.taskId,
      'outbox.workerId': params.workerId,
    });

    type ClaimByIdResult = {
      task: AnyOutboxItem | null;
      activity: ComputedActivityProjectionResult | null;
      afterCommit?: Array<() => Promise<void>>;
      preparationProgress?: boolean;
    } | null;
    const executeClaim = async (): Promise<Result<ClaimByIdResult, DomainError>> => {
      const claimOwner = createClaimOwner(params.workerId);
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;

      return runInTransaction<ClaimByIdResult>(
        db,
        context,
        async (trx) => {
          if (!params.allowProcessingTakeover) {
            const locator = await trx
              .selectFrom(`${OUTBOX_TABLE} as o`)
              .select('o.base_id')
              .where('o.id', '=', params.taskId)
              .where('o.worker_lane', '=', this.config.workerLane)
              .where('o.status', 'in', [DEFAULT_STATUS, 'processing'])
              .where((eb) => this.dependentRepairReadyCondition(eb))
              .executeTakeFirst();
            if (!locator) return ok(null);

            // BullMQ locators are best-effort hints. Never queue sessions behind a busy base;
            // the handler will re-arm this durable task after a fast miss.
            const acquired = await tryAcquireOutboxAdvisoryLock(
              trx,
              `v2:outbox:claim:base:${String(locator.base_id)}`,
              'claim_base'
            );
            if (!acquired) return ok(null);
          }

          const candidate = await trx
            .selectFrom(`${OUTBOX_TABLE} as o`)
            .selectAll('o')
            .select([
              ...outboxInstantColumns('o'),
              computedDatabaseInstant.as('claim_now'),
              fieldControlIds('o').as('control_field_ids'),
            ])
            .where('o.id', '=', params.taskId)
            .where('o.worker_lane', '=', this.config.workerLane)
            .where('o.status', 'in', [DEFAULT_STATUS, 'processing'])
            .$if(Boolean(params.allowProcessingTakeover), (qb) =>
              qb.where((eb) => this.dependentRepairReadyCondition(eb))
            )
            .forUpdate()
            .skipLocked()
            .executeTakeFirst();
          if (!candidate) return ok(null);
          const now = params.now ?? new Date(candidate.claim_now);
          const reclaimBefore = new Date(now.getTime() - this.config.processingLeaseMs);
          if (params.allowProcessingTakeover) {
            if ((await this.getPauseRetryAt(trx, candidate, now, context)) !== undefined) {
              return ok(null);
            }
          } else if (await this.getClaimDeferral(trx, candidate, now, reclaimBefore, context)) {
            return ok(null);
          }
          let row: OutboxRow = candidate;
          if (!(await this.admitFullScan(trx, row, reclaimBefore))) return ok(null);
          if (!(await tryAcquireFieldClaimFence(trx, parseStringArray(row.control_field_ids)))) {
            return ok(null);
          }

          const consolidated = await this.consolidatePendingFamily(trx, row, now, [], context);
          if (consolidated.isErr()) return err(consolidated.error);
          row = consolidated.value;
          if (await this.isDependentRepairHeld(trx, row)) return ok(null);

          // Taking over a lease that expired without a graceful markFailed
          // means the previous run died mid-task (OOM kill / SIGKILL): charge
          // the lost attempt, and retire the task to the dead letter when the
          // retry budget is spent instead of replaying the crash. A takeover of
          // a live lease (continuation relay) is a deliberate handover and
          // burns no attempt.
          const rowLockedAt = readOutboxTimestamp(row, 'locked_at');
          const leaseExpired =
            String(row.status) === 'processing' &&
            (rowLockedAt == null || rowLockedAt.getTime() <= reclaimBefore.getTime());
          const nextAttempts = leaseExpired ? Number(row.attempts) + 1 : Number(row.attempts);
          if (leaseExpired && nextAttempts >= Number(row.max_attempts)) {
            const deadSeedMap = await this.loadSeedRecords(trx, [row]);
            const task = toAnyOutboxItem(row, deadSeedMap.get(String(row.id)) ?? []);
            const terminalActivity = await this.moveToDeadLetterInTrx(
              trx,
              task,
              {
                nextAttempts,
                error: STALE_LEASE_EXHAUSTED_ERROR,
                now,
                opsStatementTimeouts: 0,
              },
              context
            );
            if (terminalActivity.isErr()) return err(terminalActivity.error);
            this.logger.warn('computed:outbox:dead_letter', {
              taskId: params.taskId,
              error: STALE_LEASE_EXHAUSTED_ERROR,
              attempts: nextAttempts,
              maxAttempts: Number(row.max_attempts),
              failureKind: 'stale_lease_exhausted',
            });
            return ok({ task: null, activity: terminalActivity.value });
          }

          if (
            row.status === PROCESSING_STATUS &&
            !(await this.fenceExpiredScanPeers(trx, row, reclaimBefore))
          ) {
            return ok(null);
          }
          const nowSql = computedScheduleInstant(now);
          const claim = trx
            .updateTable(OUTBOX_TABLE)
            .set({
              status: 'processing',
              attempts: nextAttempts,
              locked_at: nowSql,
              locked_by: claimOwner,
              updated_at: nowSql,
              ...(leaseExpired
                ? { dirty_stats: resetClaimTimeouts }
                : parseFullScanState(row.dirty_stats)
                  ? { dirty_stats: startFullScanSql }
                  : {}),
            })
            .where('id', '=', params.taskId)
            .where('status', '=', String(row.status));
          const reclaimed = leaseExpired
            ? await claim.returning('dirty_stats').executeTakeFirstOrThrow()
            : undefined;
          if (!leaseExpired) await claim.execute();

          const claimedRow = {
            ...row,
            dirty_stats: reclaimed ? reclaimed.dirty_stats : startedFullScanMetadata(row),
            status: 'processing',
            attempts: nextAttempts,
            locked_at: now,
            locked_at_instant: now,
            locked_by: claimOwner,
            updated_at: now,
            updated_at_instant: now,
          };
          const afterCommit: Array<() => Promise<void>> = [];
          const bounded = await this.boundSeedTaskForClaim(
            trx,
            claimedRow,
            now,
            afterCommit,
            context,
            !params.yieldAfterPreparation
          );
          if (bounded.isErr()) return err(bounded.error);
          if (!bounded.value) {
            return ok({ task: null, activity: null, afterCommit, preparationProgress: true });
          }
          const seedMap = await this.loadSeedRecords(trx, [bounded.value]);

          if (String(row.status) === 'processing') {
            this.logger.warn('computed:outbox:processing_taken_over', {
              taskId: params.taskId,
              workerId: params.workerId,
              previousLeaseOwner: row.locked_by ? String(row.locked_by) : null,
              newLeaseOwner: claimOwner,
              leaseExpired,
              attempts: nextAttempts,
            });
          }

          const claimed = toAnyOutboxItem(
            bounded.value,
            seedMap.get(String(bounded.value.id)) ?? []
          );
          const activityResult = await this.activityProjector.onTasksClaimed(
            {
              tasks: [
                {
                  taskId: claimed.id,
                  baseId: claimed.baseId,
                },
              ],
              now,
              trx,
            },
            context
          );
          if (activityResult.isErr()) return err(activityResult.error);
          return ok({
            task: claimed,
            activity: activityResult.value,
            afterCommit,
          });
        },
        {
          logger: this.logger,
          operation: 'claim_by_id',
          logContext: { workerId: params.workerId, taskId: params.taskId },
        }
      );
    };

    try {
      const transaction = getUnitOfWorkTransaction(context, 'data');
      for (;;) {
        const result =
          span && context?.tracer
            ? await context.tracer.withSpan(span, executeClaim)
            : await executeClaim();
        if (result.isErr()) return err(result.error);
        if (!result.value) {
          params.onEmptyClaim?.();
          return ok(null);
        }
        await this.publishActivityChanged(result.value.activity, context);
        for (const notify of result.value.afterCommit ?? []) {
          if (transaction?.afterCommit) transaction.afterCommit(notify);
          else if (!transaction) await notify();
        }
        if (
          !result.value.preparationProgress ||
          params.yieldAfterPreparation ||
          getPostgresTransaction(context)
        )
          return ok(result.value.task);
      }
    } finally {
      span?.end();
    }
  }

  async getTaskClaimEligibility(
    taskId: string,
    context?: IExecutionContext
  ): Promise<Result<OutboxTaskClaimEligibility | null, DomainError>> {
    return this.withDeadLetterGateFallback(() =>
      this.executeGetTaskClaimEligibility(taskId, context)
    );
  }

  private async executeGetTaskClaimEligibility(
    taskId: string,
    context?: IExecutionContext
  ): Promise<Result<OutboxTaskClaimEligibility | null, DomainError>> {
    try {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const row = await db
        .selectFrom(OUTBOX_TABLE)
        .select([
          computedDatabaseInstant.as('claim_now'),
          'id',
          'status',
          computedTimestampAsInstant(sql.ref('next_run_at')).as('next_run_at'),
          computedTimestampAsInstant(sql.ref('locked_at')).as('locked_at'),
          'locked_by',
          'base_id',
          'seed_table_id',
          'affected_table_ids',
          fieldControlIds().as('control_field_ids'),
          'change_type',
          'plan_hash',
          'dirty_stats',
        ])
        .where('id', '=', taskId)
        .where('worker_lane', '=', this.config.workerLane)
        .executeTakeFirst();
      if (!row) return ok(null);

      const status = String(row.status);
      if (status === 'done' || status === 'dead') return ok({ status: 'terminal' });
      if (status !== DEFAULT_STATUS && status !== 'processing') return ok(null);

      const now = new Date(row.claim_now);
      const reclaimBefore = new Date(now.getTime() - this.config.processingLeaseMs);
      const deferral = await this.getClaimDeferral(db, row, now, reclaimBefore, context);
      return ok(deferral ?? { status: 'eligible' });
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to inspect outbox task claim eligibility for ${taskId}: ${describeError(error)}`,
        })
      );
    }
  }

  private async getClaimDeferral(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    now: Date,
    reclaimBefore: Date,
    context?: IExecutionContext
  ): Promise<OutboxClaimDeferral | null> {
    const status = String(row.status);
    if (status === 'processing' && (row.locked_at_instant ?? row.locked_at) != null) {
      const lockedAt = readOutboxTimestamp(row, 'locked_at')!;
      if (lockedAt.getTime() > reclaimBefore.getTime()) {
        return {
          status: 'deferred',
          reason: 'active_lease',
          retryAt: new Date(lockedAt.getTime() + this.config.processingLeaseMs),
        };
      }
    }

    if (this.db === this.metaDb && (await this.isTaskForeignBound(db, row))) {
      // Same indefinite parking as a permanent pause: this container must never
      // execute a task whose space's data lives in an external database.
      return { status: 'deferred', reason: 'paused', retryAt: null };
    }

    // Pause before not_due: a paused scope defers next_run_at to the lease's
    // resumeAt, so the actionable explanation is the pause, not the schedule.
    const pauseRetryAt = await this.getPauseRetryAt(db, row, now, context);
    if (pauseRetryAt !== undefined) {
      return { status: 'deferred', reason: 'paused', retryAt: pauseRetryAt };
    }

    // A gated dependent repair must not consume writer permits or open a claim
    // transaction that is guaranteed to return null. Wakeup handlers ask for
    // eligibility before admission, so the hold belongs in this check too.
    if (await this.isDependentRepairHeld(db, row)) {
      return { status: 'deferred', reason: 'dependent_gate', retryAt: null };
    }

    if (status === DEFAULT_STATUS) {
      const nextRunAt = readOutboxTimestamp(row, 'next_run_at')!;
      if (nextRunAt.getTime() > now.getTime()) {
        return { status: 'deferred', reason: 'not_due', retryAt: nextRunAt };
      }
    }

    const scan = parseFullScanState(row.dirty_stats);
    const scanBlocker = scan
      ? await this.fullScanBlockers(db, row, scan, reclaimBefore)
          .select([
            computedTimestampAsInstant(sql.ref('scan_blocker.locked_at')).as('locked_at'),
            computedTimestampAsInstant(sql.ref('scan_blocker.next_run_at')).as('next_run_at'),
          ])
          .orderBy(sql<boolean>`scan_blocker.status = 'processing'`, 'desc')
          .orderBy(scanBlockerGeneration)
          .orderBy('scan_blocker.id')
          .limit(1)
          .executeTakeFirst()
      : undefined;
    if (scanBlocker) {
      const lockedAt = parseDateColumn(scanBlocker.locked_at);
      const retryAt = lockedAt
        ? new Date(lockedAt.getTime() + this.config.processingLeaseMs)
        : parseDateColumn(scanBlocker.next_run_at);
      return {
        status: 'deferred',
        reason: 'concurrency',
        retryAt: new Date(Math.max(now.getTime() + 500, retryAt?.getTime() ?? 0)),
      };
    }

    const concurrencyRetryAt = await this.getConcurrencyRetryAt(db, row, reclaimBefore);
    if (concurrencyRetryAt !== undefined) {
      return {
        status: 'deferred',
        reason: 'concurrency',
        retryAt: concurrencyRetryAt,
      };
    }

    return null;
  }

  private async isTaskForeignBound(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow
  ): Promise<boolean> {
    const base = (await db
      .selectFrom('base')
      .select('space_id')
      .where('id', '=', String(row.base_id))
      .executeTakeFirst()) as { space_id: string | null } | undefined;
    if (base?.space_id == null) return false;
    const bound = await db
      .selectFrom(SPACE_DATA_DB_BINDING_TABLE)
      .select(sql<number>`1`.as('one'))
      .where('space_id', '=', String(base.space_id))
      .where('mode', '!=', 'default')
      .executeTakeFirst();
    return bound != null;
  }

  private async getPauseRetryAt(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    now: Date | typeof claimClock,
    context?: IExecutionContext
  ): Promise<Date | null | undefined> {
    const activePauses = (await db
      .selectFrom(COMPUTED_UPDATE_PAUSE_SCOPE_TABLE)
      .select([
        'scope_type',
        'scope_id',
        computedTimestampAsInstant(sql.ref('resume_at')).as('resume_at'),
      ])
      .where((eb) =>
        eb.or([eb('resume_at', 'is', null), eb('resume_at', '>', computedScheduleInstant(now))])
      )
      .execute()) as Array<{
      scope_type: string;
      scope_id: string;
      resume_at: Date | string | null;
    }>;
    if (activePauses.length === 0) return undefined;

    const tableIds = new Set<string>([
      String(row.seed_table_id),
      ...((row.affected_table_ids as string[] | null) ?? []).map(String),
    ]);
    const fieldIds = new Set(parseStringArray(row.control_field_ids));
    let spaceId: string | null = null;
    if (activePauses.some((pause) => pause.scope_type === 'space')) {
      const metaDb = resolvePostgresDbOrTx(
        this.metaDb,
        context,
        'meta'
      ) as unknown as Kysely<DynamicDB>;
      const base = (await metaDb
        .selectFrom('base')
        .select('space_id')
        .where('id', '=', String(row.base_id))
        .executeTakeFirst()) as { space_id: string | null } | undefined;
      spaceId = base?.space_id == null ? null : String(base.space_id);
    }

    const matching = activePauses.filter(
      (pause) =>
        (pause.scope_type === 'base' && pause.scope_id === String(row.base_id)) ||
        (pause.scope_type === 'table' && tableIds.has(pause.scope_id)) ||
        (pause.scope_type === 'field' && fieldIds.has(pause.scope_id)) ||
        (pause.scope_type === 'space' && spaceId != null && pause.scope_id === spaceId)
    );
    if (matching.length === 0) return undefined;
    if (matching.some((pause) => pause.resume_at == null)) return null;
    return new Date(
      Math.max(...matching.map((pause) => new Date(pause.resume_at as Date | string).getTime()))
    );
  }

  private async getConcurrencyRetryAt(
    db: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: OutboxRow,
    reclaimBefore: Date
  ): Promise<Date | undefined> {
    const activeRows = (await db
      .selectFrom(OUTBOX_TABLE)
      .select([
        'base_id',
        'seed_table_id',
        computedTimestampAsInstant(sql.ref('locked_at')).as('locked_at'),
      ])
      .where('status', '=', 'processing')
      .where('locked_at', 'is not', null)
      .where('locked_at', '>', computedScheduleInstant(reclaimBefore))
      .where('base_id', '=', String(row.base_id))
      .execute()) as OutboxRow[];
    const sameSeedRows = activeRows.filter(
      (active) => String(active.seed_table_id) === String(row.seed_table_id)
    );
    const baseBlocked = activeRows.length >= this.config.maxConcurrentProcessingPerBase;
    const seedBlocked = sameSeedRows.length >= this.config.maxConcurrentProcessingPerSeedTable;
    if (!baseBlocked && !seedBlocked) return undefined;

    const blockers = [...(baseBlocked ? activeRows : []), ...(seedBlocked ? sameSeedRows : [])];
    return new Date(
      Math.max(
        ...blockers.map(
          (active) =>
            new Date(active.locked_at as Date | string).getTime() + this.config.processingLeaseMs
        )
      )
    );
  }

  async renewLease(
    params: RenewLeaseParams,
    context?: IExecutionContext
  ): Promise<Result<ReadonlyArray<string>, DomainError>> {
    const taskIds = [...new Set(params.taskIds)].filter(Boolean);
    if (taskIds.length === 0) return ok([]);

    const span = context?.tracer?.startSpan('teable.outbox.renewLease', {
      'outbox.taskCount': taskIds.length,
      'outbox.leaseOwner': params.leaseOwner,
    });

    const executeRenew = async (): Promise<Result<ReadonlyArray<string>, DomainError>> => {
      const now = computedScheduleInstant(params.now ?? claimClock);
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      return runInTransaction(
        db,
        context,
        async (trx) => {
          const renewed = await trx
            .updateTable(OUTBOX_TABLE)
            .set({
              locked_at: now,
              updated_at: now,
            })
            .where('id', 'in', taskIds)
            .where('worker_lane', '=', this.config.workerLane)
            .where('status', '=', 'processing')
            .where('locked_by', '=', params.leaseOwner)
            .returning('id')
            .execute();

          return ok(renewed.map((row) => String(row.id)));
        },
        {
          logger: this.logger,
          operation: 'renew_lease',
          logContext: { taskIds, leaseOwner: params.leaseOwner },
        }
      );
    };

    try {
      if (span && context?.tracer) {
        return await context.tracer.withSpan(span, executeRenew);
      }
      return await executeRenew();
    } finally {
      span?.end();
    }
  }

  async markDone(
    taskOrId: AnyOutboxItem | string,
    context?: IExecutionContext,
    options?: MarkDoneOptions
  ): Promise<Result<boolean, DomainError>> {
    return this.markDoneInternal(taskOrId, context, options);
  }

  private async markDoneInternal(
    taskOrId: AnyOutboxItem | string,
    context?: IExecutionContext,
    options?: MarkDoneOptions,
    seedRecordCount?: number
  ): Promise<Result<boolean, DomainError>> {
    const taskId = typeof taskOrId === 'string' ? taskOrId : taskOrId.id;
    const leaseOwner = typeof taskOrId === 'string' ? null : (taskOrId.lockedBy ?? null);
    const skipActivityProjection = options?.skipActivityProjection ?? false;
    const fieldErrors = options?.fieldErrors;
    const span = context?.tracer?.startSpan('teable.outbox.markDone', {
      'outbox.taskId': taskId,
    });

    const executeMarkDone = async (): Promise<Result<MarkDoneOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      return runInTransaction<MarkDoneOutcome>(
        db,
        context,
        async (trx) => {
          const deleteTask = trx
            .deleteFrom(OUTBOX_TABLE)
            .where('id', '=', taskId)
            .where('worker_lane', '=', this.config.workerLane);
          const deleted = await (
            leaseOwner
              ? deleteTask.where('status', '=', 'processing').where('locked_by', '=', leaseOwner)
              : deleteTask
          )
            .returningAll()
            .returning([...outboxInstantColumns(), computedDatabaseInstant.as('completed_at')])
            .executeTakeFirst();

          if (!deleted) {
            if (leaseOwner) {
              this.logger.warn('computed:outbox:markDone_skipped_owner_mismatch', {
                taskId,
                leaseOwner,
              });
              // Lease lost: do not touch activity here; the new owner owns the task lifecycle.
              return ok({ done: false as const });
            }

            const foreignTask = await trx
              .selectFrom(OUTBOX_TABLE)
              .select('id')
              .where('id', '=', taskId)
              .executeTakeFirst();
            if (foreignTask) return ok({ done: false as const });

            // Task row already gone (crash/reclaim/manual cleanup). Still drop any leftover
            // activity refs so the UI cannot stay queued forever with no outbox work. The
            // caller never requests skipActivityProjection on this string-id path (it has no
            // combined projection to fold into), but honor it defensively if it ever does.
            if (skipActivityProjection) return ok({ done: false as const });
            const baseId = typeof taskOrId === 'string' ? undefined : taskOrId.baseId;
            const activityResult = await this.activityProjector.onTaskDone(
              {
                taskId,
                baseId,
                now: new Date(),
                trx,
                ...(fieldErrors?.length ? { fieldErrors } : {}),
              },
              context
            );
            if (activityResult.isErr()) return err(activityResult.error);
            return ok({ done: false as const, activity: activityResult.value });
          }

          const completedAt = parseDateColumn(deleted.completed_at)!;
          await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();

          if (isComputedReliabilityEnabled(String(deleted.base_id), this.reliability)) {
            const baseId = String(deleted.base_id);
            const taskForTargets =
              typeof taskOrId === 'string' ? toOutboxItem(deleted, []) : taskOrId;
            const targets = resolveFieldTargetsFromOutboxItem(taskForTargets);
            const failedFieldIds = new Set((fieldErrors ?? []).map((item) => item.fieldId));
            const succeededTargets = targets.isOk()
              ? targets.value
                  .filter((target) => !failedFieldIds.has(target.fieldId.toString()))
                  .map((target) => ({
                    tableId: target.tableId.toString(),
                    fieldId: target.fieldId.toString(),
                  }))
              : [];
            await new PostgresComputedReliabilityStore(trx).settleCompletedTask({
              ...(fieldErrors?.length
                ? {
                    failure: {
                      taskId,
                      baseId,
                      sourceTableId: String(deleted.seed_table_id),
                      error: fieldErrors.map((item) => item.error.message).join('; '),
                      errorCode: fieldErrors.length === 1 ? fieldErrors[0].error.code : undefined,
                      fieldIds: fieldErrors.map((item) => item.fieldId),
                      targets: fieldErrors.flatMap((item) => {
                        const tableId = item.error.context?.tableId;
                        return typeof tableId === 'string'
                          ? [{ tableId, fieldId: item.fieldId }]
                          : [];
                      }),
                    },
                  }
                : {}),
              success: { baseId, succeededTargets },
            });
          }

          await this.insertRunHistory(
            trx,
            deleted,
            typeof taskOrId === 'string' ? null : taskOrId,
            completedAt,
            options,
            seedRecordCount
          );

          if (skipActivityProjection) {
            // The caller (already holding this same transaction) folds this task's
            // completion into a combined projectStageSettlement call alongside its
            // own enqueueOrMerge — see ComputedUpdateWorker's stage settlement.
            return ok({ done: true as const });
          }

          const baseId = typeof taskOrId === 'string' ? undefined : taskOrId.baseId;
          const startedAt =
            typeof taskOrId === 'string'
              ? undefined
              : (taskOrId.lockedAt ?? taskOrId.createdAt ?? undefined);
          const durationMs = startedAt
            ? Math.max(0, completedAt.getTime() - startedAt.getTime())
            : undefined;
          const activityResult = await this.activityProjector.onTaskDone(
            {
              taskId,
              baseId,
              durationMs,
              now: completedAt,
              trx,
              ...(fieldErrors?.length ? { fieldErrors } : {}),
            },
            context
          );
          if (activityResult.isErr()) return err(activityResult.error);

          return ok({ done: true as const, activity: activityResult.value });
        },
        {
          logger: this.logger,
          operation: 'mark_done',
          logContext: { taskId, leaseOwner },
        }
      );
    };

    try {
      const run = async (): Promise<Result<MarkDoneOutcome, DomainError>> =>
        span && context?.tracer
          ? await context.tracer.withSpan(span, executeMarkDone)
          : await executeMarkDone();
      const result = await runWithDeadlockRetry(run, (error, attempt) => {
        this.logger.warn('computed:outbox:mark_done_deadlock_retry', {
          taskId,
          attempt,
          error: error.message,
        });
      });
      if (result.isErr()) return err(result.error);
      if (result.value.activity) {
        await this.publishActivityChanged(result.value.activity, context);
      }
      if (result.value.done) {
        // Outside the caller's transaction on purpose: pruning is bounded
        // housekeeping that must never extend or fail a task completion.
        void this.maybePruneRunHistory();
        void this.maybeCompactStageLedger();
      }
      return ok(result.value.done);
    } finally {
      span?.end();
    }
  }

  /**
   * Record a completed task into the run-history ledger inside the markDone
   * transaction. Guarded by a cached table-existence probe so a fleet whose
   * data-db migration has not landed yet degrades to "no ledger" instead of
   * failing completions.
   */
  private async insertRunHistory(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    row: Record<string, unknown>,
    taskItem: AnyOutboxItem | null,
    now: Date,
    options?: MarkDoneOptions,
    seedRecordCount?: number
  ): Promise<void> {
    if (!this.config.runHistoryEnabled) return;
    if (!(await this.hasRunHistoryTable(trx))) return;

    const changeType = String(row.change_type);
    const enqueuedAt = readOutboxTimestamp(row, 'created_at') ?? now;
    // Heartbeats renew the persisted lock; the claimed item keeps the attempt start.
    const startedAt =
      (taskItem?.lockedAt instanceof Date ? taskItem.lockedAt : undefined) ??
      readOutboxTimestamp(row, 'locked_at') ??
      null;
    const sourceChangedAt = readOutboxTimestamp(row, 'source_changed_at') ?? null;
    const durationMs = startedAt ? Math.max(0, now.getTime() - startedAt.getTime()) : 0;
    const affectedFieldIds = parseStringArray(row.affected_field_ids);
    const plan = resolveRunHistoryPlan(row, taskItem, options?.runHistoryPlan);
    const resolvedSeedRecordCount = seedRecordCount ?? countSeedRecordsForHistory(row, taskItem);

    await trx
      .insertInto(RUN_HISTORY_TABLE)
      .values({
        task_id: String(row.id),
        base_id: String(row.base_id),
        seed_table_id: String(row.seed_table_id),
        change_type: changeType,
        run_id: String(row.run_id ?? ''),
        origin_run_ids: parseStringArray(row.origin_run_ids),
        steps: toJsonValue(plan.steps),
        edges: toJsonValue(plan.edges),
        affected_table_ids: parseStringArray(row.affected_table_ids),
        affected_field_ids: affectedFieldIds,
        // Seed rows: trigger fields are affected_field_ids. Planned leftovers
        // carry the run's original mutation field ids in dirty_stats (schema-wide).
        source_field_ids:
          changeType === SEED_CHANGE_TYPE
            ? affectedFieldIds
            : (parseSourceFieldIds(row.dirty_stats) ?? []),
        seed_record_count: resolvedSeedRecordCount,
        stage_depth: Number(row.stage_depth ?? 0),
        predecessor_task_id: row.predecessor_task_id ? String(row.predecessor_task_id) : null,
        run_total_steps: Number(row.run_total_steps ?? 0),
        run_completed_steps_before: Number(row.run_completed_steps_before ?? 0),
        sync_max_level: row.sync_max_level === null ? null : Number(row.sync_max_level ?? 0),
        estimated_complexity: Number(row.estimated_complexity ?? 0),
        attempts: Number(row.attempts ?? 0),
        outcome: 'succeeded',
        source_changed_at: sourceChangedAt ? computedScheduleInstant(sourceChangedAt) : null,
        enqueued_at: computedScheduleInstant(enqueuedAt),
        started_at: startedAt ? computedScheduleInstant(startedAt) : null,
        completed_at: computedScheduleInstant(now),
        duration_ms: durationMs,
      })
      .onConflict((oc) => oc.column('task_id').doNothing())
      .execute();
  }

  private async hasRunHistoryTable(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>
  ): Promise<boolean> {
    if (typeof this.runHistoryTableAvailable === 'boolean') {
      return this.runHistoryTableAvailable;
    }

    try {
      const result = await sql<{ exists: boolean }>`
        select exists (
          select 1
          from information_schema.tables
          where table_schema = current_schema()
            and table_name = ${RUN_HISTORY_TABLE}
        ) as "exists"
      `.execute(trx);
      const exists = Boolean(result.rows[0]?.exists);
      this.runHistoryTableAvailable = exists;
      return exists;
    } catch (error) {
      this.logger.debug('computed:outbox:run_history_table_probe_failed', {
        error: toErrorLogFields(error),
      });
      this.runHistoryTableAvailable = false;
      return false;
    }
  }

  /**
   * Opportunistically prune expired run-history rows. At most one bounded
   * multi-batch pass per RUN_HISTORY_PRUNE_INTERVAL_MS per outbox instance,
   * on its own connection so it never joins (or delays) a task transaction.
   */
  private async maybePruneRunHistory(): Promise<void> {
    if (!this.config.runHistoryEnabled || this.config.runHistoryRetentionMs <= 0) return;
    if (this.runHistoryTableAvailable !== true) return;
    const nowMs = Date.now();
    if (nowMs - this.lastRunHistoryPruneAtMs < RUN_HISTORY_PRUNE_INTERVAL_MS) return;
    this.lastRunHistoryPruneAtMs = nowMs;

    try {
      const cutoff = leaseCutoff(this.config.runHistoryRetentionMs);
      const db = this.db as unknown as Kysely<DynamicDB>;
      const deadline = nowMs + RUN_HISTORY_PRUNE_TIME_BUDGET_MS;
      let pruned = 0;
      for (let batch = 0; batch < RUN_HISTORY_PRUNE_MAX_BATCHES; batch += 1) {
        if (Date.now() >= deadline) break;
        const expired = db
          .selectFrom(RUN_HISTORY_TABLE)
          .select('task_id')
          .where('completed_at', '<', cutoff)
          .limit(RUN_HISTORY_PRUNE_BATCH_SIZE);
        const result = await db
          .deleteFrom(RUN_HISTORY_TABLE)
          .where('task_id', 'in', expired)
          .executeTakeFirst();
        const deleted = Number(result?.numDeletedRows ?? 0);
        pruned += deleted;
        if (deleted < RUN_HISTORY_PRUNE_BATCH_SIZE) break;
      }
      if (pruned > 0) {
        this.logger.debug('computed:outbox:run_history_pruned', { pruned });
      }
    } catch (error) {
      this.logger.warn('computed:outbox:run_history_prune_failed', {
        error: toErrorLogFields(error),
      });
    }
  }

  /**
   * Opportunistically reset the durable stage ledger's file while no scope
   * holds state, at most once per interval per outbox instance and on its own
   * connection. An emptied ledger keeps the btree high-water mark of the
   * largest churn wave forever otherwise: PostgreSQL recycles emptied pages
   * only inside the existing index file, so without this the space of a
   * finished peak is never returned. Compaction is best-effort housekeeping —
   * a scope holding the ledger makes the attempt skip, and the next tick
   * retries.
   */
  private async maybeCompactStageLedger(): Promise<void> {
    if (!this.config.stageLedgerCompactionEnabled) return;
    const nowMs = Date.now();
    if (nowMs - this.lastStageLedgerCompactAtMs < STAGE_LEDGER_COMPACT_INTERVAL_MS) return;
    this.lastStageLedgerCompactAtMs = nowMs;

    // Housekeeping is fire-and-forget: an unexpected throw here would surface
    // as an unhandled rejection instead of a failed task, so every failure
    // stays inside this method.
    try {
      const db = this.db as unknown as Kysely<DynamicDB>;
      const result = await compactStageLedgerWhenEmpty(db, {
        minBytes: this.config.stageLedgerCompactionMinBytes,
      });
      if (result.isErr()) {
        this.logger.warn('computed:outbox:stage_ledger_compaction_failed', {
          error: toErrorLogFields(result.error),
        });
        return;
      }
      if (result.value.compacted) {
        this.logger.debug('computed:outbox:stage_ledger_compacted', {
          bytesBefore: result.value.bytesBefore,
        });
        return;
      }
      if (result.value.skipped) {
        this.logger.debug('computed:outbox:stage_ledger_compaction_skipped', {
          bytesBefore: result.value.bytesBefore,
          reason: result.value.skipped,
        });
      }
    } catch (error) {
      this.logger.warn('computed:outbox:stage_ledger_compaction_failed', {
        error: toErrorLogFields(error),
      });
    }
  }

  /**
   * Combined activity projection tail for one stage transaction. Call after
   * enqueueOrMerge and markDone both ran with `skipActivityProjection: true`
   * in the same transaction: this folds the completed task, its continuation,
   * and its relay-claim into one lock round / load / persist instead of the
   * three independent rounds those calls would otherwise each pay.
   */
  async projectStageSettlement(
    params: ComputedActivityStageSettlementParams,
    context?: IExecutionContext
  ): Promise<Result<ComputedActivityProjectionResult | null, DomainError>> {
    const span = context?.tracer?.startSpan('teable.outbox.projectStageSettlement', {
      'outbox.doneTaskId': params.done.taskId,
      'outbox.enqueuedTaskId': params.enqueued?.taskId ?? '',
      'outbox.claimedTaskCount': params.claimed?.length ?? 0,
    });

    const executeProject = async (): Promise<
      Result<ComputedActivityProjectionResult | null, DomainError>
    > => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      return runInTransaction(
        db,
        context,
        async (trx) => this.activityProjector.projectStageSettlement({ ...params, trx }, context),
        {
          logger: this.logger,
          operation: 'project_stage_settlement',
          logContext: {
            doneTaskId: params.done.taskId,
            enqueuedTaskId: params.enqueued?.taskId,
          },
        }
      );
    };

    try {
      const result =
        span && context?.tracer
          ? await context.tracer.withSpan(span, executeProject)
          : await executeProject();
      if (result.isErr()) return err(result.error);
      await this.publishActivityChanged(result.value, context);
      return ok(result.value);
    } finally {
      span?.end();
    }
  }

  async discardBySeedTable(
    params: { baseId: string; seedTableId: string },
    context?: IExecutionContext
  ): Promise<
    Result<
      {
        discardedTaskIds: ReadonlyArray<string>;
        discardedDeadLetterTaskIds: ReadonlyArray<string>;
      },
      DomainError
    >
  > {
    const { baseId, seedTableId } = params;
    type DiscardOutcome = {
      taskIds: string[];
      deadLetterTaskIds: string[];
      activity?: ComputedActivityProjectionResult | null;
    };
    const executeDiscard = async (): Promise<Result<DiscardOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      return runInTransaction<DiscardOutcome>(
        db,
        context,
        async (trx) => {
          const now = new Date();
          const deleted = await trx
            .deleteFrom(OUTBOX_TABLE)
            .where('base_id', '=', baseId)
            .where('seed_table_id', '=', seedTableId)
            .where('status', '=', DEFAULT_STATUS)
            // A stage of a chain stays for the worker. It skips the stage, goes on with the later
            // ones and reports how the chain ended.
            .where(sql<boolean>`${sql.ref('dirty_stats')} -> 'periodicRefreshStageChain' is null`)
            .returning(['id', 'dirty_stats'])
            .execute();
          // Dead letters seeded from the dropped table can only be replayed into
          // "Table not found" — purge them in the same transaction as the drop.
          // The archive guard admits a delete only from the transaction that
          // authorized exactly these rows; scope the marker to this table so a
          // concurrent archive in the same base still fails closed.
          await trx
            .updateTable(DEAD_LETTER_TABLE)
            .set({ delete_authorized_txid: sql`txid_current()` })
            .where('base_id', '=', baseId)
            .where('seed_table_id', '=', seedTableId)
            .execute();
          const deadDeleted = await trx
            .deleteFrom(DEAD_LETTER_TABLE)
            .where('base_id', '=', baseId)
            .where('seed_table_id', '=', seedTableId)
            .returning(['id'])
            .execute();
          const deadLetterTaskIds = deadDeleted.map((row) => String(row.id));

          if (deleted.length === 0) return ok({ taskIds: [], deadLetterTaskIds });

          const taskIds = deleted.map((row) => String(row.id));
          const ledgerScopeIds = [
            ...new Set(deleted.map((row) => parseLedgerScopeId(row.dirty_stats) ?? String(row.id))),
          ];
          await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', 'in', taskIds).execute();
          await trx
            .deleteFrom(STAGE_LEDGER_TABLE)
            .where('scope_id', 'in', ledgerScopeIds)
            .execute();

          let activity: ComputedActivityProjectionResult | null = null;
          for (const taskId of taskIds) {
            const activityResult = await this.activityProjector.onTaskDone(
              { taskId, baseId, now, trx },
              context
            );
            if (activityResult.isErr()) return err(activityResult.error);
            activity = activityResult.value ?? activity;
          }

          return ok({ taskIds, deadLetterTaskIds, activity });
        },
        {
          logger: this.logger,
          operation: 'discard_by_seed_table',
          logContext: { baseId, seedTableId },
        }
      );
    };

    const result = await runWithDeadlockRetry(executeDiscard, (error, attempt) => {
      this.logger.warn('computed:outbox:discard_pending_deadlock_retry', {
        baseId,
        seedTableId,
        attempt,
        error: error.message,
      });
    });
    if (result.isErr()) return err(result.error);
    if (result.value.taskIds.length > 0 || result.value.deadLetterTaskIds.length > 0) {
      this.logger.info('computed:outbox:pending_discarded_for_deleted_table', {
        baseId,
        seedTableId,
        discardedCount: result.value.taskIds.length,
        discardedDeadLetterCount: result.value.deadLetterTaskIds.length,
      });
      await this.publishActivityChanged(result.value.activity, context);
    }
    return ok({
      discardedTaskIds: result.value.taskIds,
      discardedDeadLetterTaskIds: result.value.deadLetterTaskIds,
    });
  }

  /**
   * Drop queued or in-flight field-backfill work for fields that were just
   * removed.
   *
   * A field-backfill task's payload *is* its target field list, and dropping a
   * field drops its physical column. Any backfill chunk that outlives the field
   * therefore fails deterministically on `column ... does not exist` (42703),
   * which is classified as a non-retryable computed code bug — so it dead
   * letters immediately and also strands an anomaly that a recovery can only
   * replay into the same failure.
   *
   * Tasks that also target surviving fields keep their remaining targets.
   * Chunks that a worker is already running are discarded too when all of their
   * targets are gone: the column they write no longer exists, and with the
   * outbox row deleted the worker's later markFailed/markDone is skipped (the
   * lease owner mismatch path), so the failed chunk can no longer be recorded
   * as an anomaly. That is why this method, unlike `discardBySeedTable` (where
   * a dropped table self-heals through `table.not_found`), does not spare
   * processing rows. The stages of a chain stay in any case, so that the worker can
   * go on with the later ones and report how the chain ended.
   *
   * Errors surface to the caller, including the deadlock path that
   * `runWithDeadlockRetry` cannot retry inside a caller-provided transaction, so
   * a losing discard can still fail the schema change that triggered it. It is
   * cleanup rather than load-bearing work: a chunk that survives it retries a
   * missing-column failure against a fresh table snapshot and completes once the
   * target is gone.
   */
  async discardFieldBackfills(
    params: {
      baseId: string;
      seedTableId: string;
      fieldIds: ReadonlyArray<string>;
    },
    context?: IExecutionContext
  ): Promise<
    Result<
      {
        discardedTaskIds: ReadonlyArray<string>;
        trimmedTaskIds: ReadonlyArray<string>;
        discardedDeadLetterTaskIds: ReadonlyArray<string>;
      },
      DomainError
    >
  > {
    const { baseId, seedTableId } = params;
    const removedFieldIds = new Set(params.fieldIds.map((fieldId) => String(fieldId)));
    type DiscardFieldBackfillOutcome = {
      taskIds: string[];
      trimmedTaskIds: string[];
      deadLetterTaskIds: string[];
      activity?: ComputedActivityProjectionResult | null;
    };

    if (removedFieldIds.size === 0) {
      return ok({
        discardedTaskIds: [],
        trimmedTaskIds: [],
        discardedDeadLetterTaskIds: [],
      });
    }

    const executeDiscard = async (): Promise<Result<DiscardFieldBackfillOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      return runInTransaction<DiscardFieldBackfillOutcome>(
        db,
        context,
        async (trx) => {
          const now = new Date();
          const removedFieldIdList = [...removedFieldIds];
          // Narrow both scans to rows that touch a removed field: the array
          // overlap keeps the row locks of the FOR UPDATE below off unrelated
          // queued chunks of the table, which matters for long backfill chains.
          const candidates = await trx
            .selectFrom(OUTBOX_TABLE)
            .select(['id', 'status', 'affected_field_ids', 'dirty_stats'])
            .where('base_id', '=', baseId)
            .where('seed_table_id', '=', seedTableId)
            .where('change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
            .where('status', 'in', [DEFAULT_STATUS, PROCESSING_STATUS])
            .where(
              sql<boolean>`${sql.ref('affected_field_ids')} && ${sql.val(removedFieldIdList)}::text[]`
            )
            .forUpdate()
            .execute();

          const taskIds: string[] = [];
          const trimmedTaskIds: string[] = [];
          const ledgerScopeIds: string[] = [];
          for (const row of candidates) {
            const targets = parseStringArray(row.affected_field_ids);
            if (targets.length === 0) continue;
            const survivors = targets.filter((fieldId) => !removedFieldIds.has(fieldId));
            if (survivors.length === targets.length) continue;

            const taskId = String(row.id);
            if (survivors.length > 0) {
              // Never rewrite a chunk that a worker is already running; it keeps
              // its lease and re-resolves the field list on the next attempt.
              if (row.status !== DEFAULT_STATUS) continue;
              // plan_hash intentionally stays the pre-trim hash: it is historical
              // from here on (the payload no longer matches it, so a later enqueue
              // of the removed field set will not merge into this row). Recomputing
              // it needs the hasher that only the enqueue path has.
              await trx
                .updateTable(OUTBOX_TABLE)
                .set({
                  affected_field_ids: survivors,
                  updated_at: computedScheduleInstant(now),
                })
                .where('id', '=', taskId)
                .where('status', '=', DEFAULT_STATUS)
                .execute();
              trimmedTaskIds.push(taskId);
              continue;
            }
            // The worker skips a stage without fields, as when its table is gone.
            if (parseFieldBackfillStageChain(row.dirty_stats)) continue;

            taskIds.push(taskId);
            ledgerScopeIds.push(parseLedgerScopeId(row.dirty_stats) ?? taskId);
          }

          // Dead letters of the removed target can only replay into the same
          // missing-column failure, so purge them in the same transaction.
          const deadLetters = await trx
            .selectFrom(DEAD_LETTER_TABLE)
            .select(['id', 'affected_field_ids'])
            .where('base_id', '=', baseId)
            .where('seed_table_id', '=', seedTableId)
            .where('change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
            .where(
              sql<boolean>`${sql.ref('affected_field_ids')} && ${sql.val(removedFieldIdList)}::text[]`
            )
            .execute();
          const deadLetterTaskIds = deadLetters
            .filter((row) => {
              const targets = parseStringArray(row.affected_field_ids);
              return targets.length > 0 && targets.every((fieldId) => removedFieldIds.has(fieldId));
            })
            .map((row) => String(row.id));

          if (taskIds.length > 0) {
            await trx.deleteFrom(OUTBOX_TABLE).where('id', 'in', taskIds).execute();
            await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', 'in', taskIds).execute();
            if (ledgerScopeIds.length > 0) {
              await trx
                .deleteFrom(STAGE_LEDGER_TABLE)
                .where('scope_id', 'in', [...new Set(ledgerScopeIds)])
                .execute();
            }
          }
          if (deadLetterTaskIds.length > 0) {
            await trx.deleteFrom(DEAD_LETTER_TABLE).where('id', 'in', deadLetterTaskIds).execute();
          }

          let activity: ComputedActivityProjectionResult | null = null;
          for (const taskId of taskIds) {
            const activityResult = await this.activityProjector.onTaskDone(
              { taskId, baseId, now, trx },
              context
            );
            if (activityResult.isErr()) return err(activityResult.error);
            activity = activityResult.value ?? activity;
          }

          return ok({ taskIds, trimmedTaskIds, deadLetterTaskIds, activity });
        },
        {
          logger: this.logger,
          operation: 'discard_field_backfills',
          logContext: { baseId, seedTableId, fieldCount: removedFieldIds.size },
        }
      );
    };

    const result = await runWithDeadlockRetry(executeDiscard, (error, attempt) => {
      this.logger.warn('computed:outbox:discard_field_backfills_deadlock_retry', {
        baseId,
        seedTableId,
        attempt,
        error: error.message,
      });
    });
    if (result.isErr()) return err(result.error);
    if (
      result.value.taskIds.length > 0 ||
      result.value.trimmedTaskIds.length > 0 ||
      result.value.deadLetterTaskIds.length > 0
    ) {
      this.logger.info('computed:outbox:field_backfills_discarded_for_deleted_fields', {
        baseId,
        seedTableId,
        fieldIds: [...removedFieldIds],
        discardedCount: result.value.taskIds.length,
        trimmedCount: result.value.trimmedTaskIds.length,
        discardedDeadLetterCount: result.value.deadLetterTaskIds.length,
      });
      await this.publishActivityChanged(result.value.activity, context);
    }
    return ok({
      discardedTaskIds: result.value.taskIds,
      trimmedTaskIds: result.value.trimmedTaskIds,
      discardedDeadLetterTaskIds: result.value.deadLetterTaskIds,
    });
  }

  /**
   * The outstanding field-backfill rows that already recompute one of the
   * given fields. Undo uses every run among them to order a restored dependent
   * field behind all deferred work on the columns it reads (T8884).
   */
  async findOutstandingFieldBackfillTask(
    params: { baseId: string; tableId: string; fieldIds: ReadonlyArray<string> },
    context?: IExecutionContext
  ): Promise<Result<{ taskIds: string[]; runIds: string[] } | null, DomainError>> {
    const fieldIds = [...new Set(params.fieldIds.map((fieldId) => String(fieldId)))].filter(
      Boolean
    );
    if (fieldIds.length === 0) return ok(null);
    try {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const rows = await db
        .selectFrom(OUTBOX_TABLE)
        .select(['id', 'run_id', 'origin_run_ids'])
        .where('base_id', '=', params.baseId)
        .where('worker_lane', '=', this.config.workerLane)
        .where('seed_table_id', '=', params.tableId)
        .where('change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
        .where('status', 'in', [DEFAULT_STATUS, PROCESSING_STATUS])
        .where(sql<boolean>`${sql.ref('affected_field_ids')} && ${sql.val(fieldIds)}::text[]`)
        .orderBy('created_at')
        .execute();

      // A source that already exhausted its retries lives only in the archive.
      // A repair queued after that point must still discover it, otherwise the
      // repair is ungated and runs on the partially rebuilt column.
      let archiveRows: typeof rows = [];
      if (this.deadLetterGateSupported !== false) {
        try {
          archiveRows = await db
            .selectFrom(DEAD_LETTER_TABLE)
            .select(['id', 'run_id', 'origin_run_ids'])
            .where('base_id', '=', params.baseId)
            .where('worker_lane', '=', this.config.workerLane)
            .where('seed_table_id', '=', params.tableId)
            .where('change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
            .where(sql<boolean>`${sql.ref('affected_field_ids')} && ${sql.val(fieldIds)}::text[]`)
            .orderBy('created_at')
            .execute();
        } catch (error) {
          const archiveError = toUnexpectedOutboxError(error);
          if (isMissingDeadLetterTableError(archiveError)) {
            this.deadLetterGateSupported = false;
            this.logger.warn('computed:outbox:dead_letter_gate_unavailable', {
              error: archiveError.message,
            });
          } else {
            return err(archiveError);
          }
        }
      }

      const outstandingRows = [...rows, ...archiveRows];
      if (outstandingRows.length === 0) return ok(null);
      return ok({
        taskIds: outstandingRows.map((row) => String(row.id)),
        runIds: [
          ...new Set(
            outstandingRows.flatMap((row) => [
              String(row.run_id),
              ...parseStringArray(row.origin_run_ids),
            ])
          ),
        ],
      });
    } catch (error) {
      return err(toUnexpectedOutboxError(error));
    }
  }

  /**
   * A repair waits for the source backfill runs observed when it was queued.
   * Every cursor batch of a source chain inherits its `run_id`, and the worker
   * inserts each continuation in the transaction that removes the finished
   * batch row, so matching a run never sees a gap between batches (T8884).
   * Capturing explicit runs (instead of columns or timestamps) keeps the wait
   * graph acyclic: a run only ever names rows that already existed, dependent
   * repairs never merge, and a run absorbed by a dedupe merge stays matchable
   * through origin_run_ids. Unrelated refresh runs cannot starve the repair.
   * Rows queued before this gate existed carry no gate runs and keep the
   * predecessor-row hold they were admitted under.
   */
  /**
   * Retry a gate-dependent claim once without the archive join when the data DB
   * predates computed_update_dead_letter. No probe query runs on schemas that
   * have it, so measured claim paths keep their single-statement shape.
   */
  private async withDeadLetterGateFallback<T>(
    run: () => Promise<Result<T, DomainError>>
  ): Promise<Result<T, DomainError>> {
    if (this.deadLetterGateSupported === false) return run();
    const result = await run();
    if (result.isErr() && isMissingDeadLetterTableError(result.error)) {
      this.deadLetterGateSupported = false;
      this.logger.warn('computed:outbox:dead_letter_gate_unavailable', {
        error: result.error.message,
      });
      return run();
    }
    return result;
  }

  private dependentRepairReadyCondition(eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>) {
    const includeDeadLetterGate = this.deadLetterGateSupported !== false;
    const heldBySourceChain = eb.and([
      eb('o.plan_hash', 'like', `%${DEPENDENT_REPAIR_PLAN_HASH_PREFIX}%`),
      eb.or([
        eb.exists(
          eb
            .selectFrom(`${OUTBOX_TABLE} as p`)
            .select(sql<number>`1`.as('one'))
            .whereRef('p.base_id', '=', 'o.base_id')
            .whereRef('p.worker_lane', '=', 'o.worker_lane')
            .whereRef('p.id', '<>', 'o.id')
            .where('p.status', 'in', [DEFAULT_STATUS, PROCESSING_STATUS])
            .where(
              sql<boolean>`(
              (
                (coalesce(o.dirty_stats, '{}'::jsonb) ? 'dependentGateRunIds')
                and p.change_type = ${FIELD_BACKFILL_CHANGE_TYPE}
                and (
                  p.run_id = any(
                    array(select jsonb_array_elements_text(o.dirty_stats -> 'dependentGateRunIds'))
                  )
                  or p.origin_run_ids && array(
                    select jsonb_array_elements_text(o.dirty_stats -> 'dependentGateRunIds')
                  )
                )
              )
              or (
                not (coalesce(o.dirty_stats, '{}'::jsonb) ? 'dependentGateRunIds')
                and p.id = o.predecessor_task_id
              )
            )`
            )
        ),
        // A terminally failed source chain leaves the live outbox for the dead-letter
        // archive. Its rows did not finish, so dependents must stay held; the replay
        // path records the archived chain ids in origin_run_ids (and keeps the gate
        // runs on a recovered repair), which keeps the hold through the new chain.
        includeDeadLetterGate
          ? eb.exists(
              eb
                .selectFrom(`${DEAD_LETTER_TABLE} as d`)
                .select(sql<number>`1`.as('one'))
                .whereRef('d.base_id', '=', 'o.base_id')
                .whereRef('d.worker_lane', '=', 'o.worker_lane')
                .where('d.change_type', '=', FIELD_BACKFILL_CHANGE_TYPE)
                .where(
                  sql<boolean>`(
                    (
                      (coalesce(o.dirty_stats, '{}'::jsonb) ? 'dependentGateRunIds')
                      and (
                        d.run_id = any(
                          array(select jsonb_array_elements_text(o.dirty_stats -> 'dependentGateRunIds'))
                        )
                        or d.origin_run_ids && array(
                          select jsonb_array_elements_text(o.dirty_stats -> 'dependentGateRunIds')
                        )
                      )
                    )
                    or (
                      not (coalesce(o.dirty_stats, '{}'::jsonb) ? 'dependentGateRunIds')
                      and d.id = o.predecessor_task_id
                    )
                  )`
                )
            )
          : eb.val(false),
      ]),
    ]);
    return eb.not(heldBySourceChain);
  }

  async releaseForRetry(
    params: ReleaseForRetryParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>> {
    const span = context?.tracer?.startSpan('teable.outbox.releaseForRetry', {
      'outbox.taskId': params.task.id,
    });

    type ReleaseOutcome = {
      released: boolean;
      taskId?: string;
      availableAt?: Date;
      activity?: ComputedActivityProjectionResult | null;
    };
    const executeRelease = async (): Promise<Result<ReleaseOutcome, DomainError>> => {
      const { fieldPause } = params;
      const leaseOwner = params.task.lockedBy ?? null;
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const lockKey = buildOutboxLockKey({
        baseId: params.task.baseId,
        seedTableId: getOutboxRowSeedTableId(params.task),
        planHash: params.task.planHash,
        changeType: getOutboxRowChangeType(params.task),
      });

      return runInTransaction<ReleaseOutcome>(
        db,
        context,
        async (trx) => {
          let fullScan: FullScanState | undefined;
          let retryNow: Date | string | undefined;
          // Try-lock only: a busy merge key just skips merge-into-pending; the row is
          // re-released under a bypass plan hash so the pending-unique index cannot
          // collide with a twin we did not inspect.
          const mergeLockAcquired =
            !fieldPause && (await tryAcquireOutboxAdvisoryLock(trx, lockKey, 'merge'));

          if (leaseOwner) {
            const ownedRow = await trx
              .selectFrom(OUTBOX_TABLE)
              .select(['dirty_stats', computedDatabaseInstant.as('retry_now')])
              .where('id', '=', params.task.id)
              .where('worker_lane', '=', this.config.workerLane)
              .where('status', '=', 'processing')
              .where('locked_by', '=', leaseOwner)
              .forUpdate()
              .executeTakeFirst();

            if (!ownedRow) {
              this.logger.warn('computed:outbox:release_retry_skipped_owner_mismatch', {
                taskId: params.task.id,
                leaseOwner,
              });
              return ok({ released: false });
            }
            fullScan = parseFullScanState(ownedRow.dirty_stats);
            retryNow = ownedRow.retry_now;
          }

          const now = params.now ?? new Date(retryNow ?? (await readRetryClock(trx)));
          const nextRunAt = fieldPause
            ? (fieldPause.resumeAt ?? new Date('9999-01-01T00:00:00.000Z'))
            : new Date(
                now.getTime() +
                  applyRetryJitter(
                    Math.max(0, Math.trunc(params.retryDelayMs ?? this.config.baseBackoffMs))
                  )
              );

          // A backfill retry before its first cursor owns no committed output.
          // A fresh sibling can absorb its run IDs, keeping dependent repairs
          // gated. Never fold an advanced cursor or a staged scan into it.
          const retryFamily =
            fullScan &&
            isFieldBackfillOutboxItem(params.task) &&
            !params.task.cursor &&
            fullScan.generation === params.task.id
              ? fullScan.family
              : undefined;
          let pending: OutboxRow | undefined;
          if (mergeLockAcquired && (!fullScan || retryFamily)) {
            const candidates = trx
              .selectFrom(OUTBOX_TABLE)
              .selectAll()
              .select(outboxInstantColumns())
              .where('base_id', '=', params.task.baseId)
              .where('worker_lane', '=', this.config.workerLane)
              .where('seed_table_id', '=', getOutboxRowSeedTableId(params.task))
              .where('change_type', '=', getOutboxRowChangeType(params.task))
              .where('status', '=', DEFAULT_STATUS)
              .orderBy('created_at')
              .orderBy('id')
              .limit(1);
            pending = await (
              retryFamily
                ? candidates
                    .where(
                      sql<boolean>`dirty_stats->'fullScan'->>'family' = ${retryFamily} and dirty_stats->'fullScan'->>'started' is null`
                    )
                    .forUpdate()
                    .skipLocked()
                : candidates
                    .where((eb) =>
                      buildPendingMergeFamilyCondition(eb, params.task.planHash, params.task)
                    )
                    .forUpdate()
            ).executeTakeFirst();
          }

          if (pending && String(pending.id) !== params.task.id) {
            const { taskId: mergedTaskId, merged: retryMerged } =
              await this.mergeRetryTaskIntoPending(trx, pending, params.task, now);
            // The pending row may be newer than the task that just lost the
            // lock; keep the oldest enqueue time so an age-based escalation
            // (T8079) still recognizes work that keeps circulating on retries.
            const taskCreatedAt =
              params.task.createdAt instanceof Date ? params.task.createdAt : now;
            await trx
              .updateTable(OUTBOX_TABLE)
              .set({
                created_at: sql`LEAST(created_at, ${computedScheduleInstant(taskCreatedAt)})`,
                next_run_at: sql`GREATEST(next_run_at, ${computedScheduleInstant(nextRunAt)})`,
              })
              .where('id', '=', mergedTaskId)
              .execute();
            // Verify the merge target survived before we delete the retrying
            // task's own row below: never delete the only durable copy of this
            // task's dirty data on the strength of a merge we have not confirmed
            // actually landed.
            const verifiedRetryMerge = await this.verifyOutboxTaskPersisted(trx, {
              taskId: mergedTaskId,
              planHash: params.task.planHash,
              merged: retryMerged,
              phase: 'release_retry_merge',
              baseId: params.task.baseId,
              seedTableId: getOutboxRowSeedTableId(params.task),
              changeType: getOutboxRowChangeType(params.task),
            });
            if (verifiedRetryMerge.isErr()) return err(verifiedRetryMerge.error);
            const removed = await this.deleteOwnedProcessingTask(trx, params.task.id, leaseOwner);
            if (!removed) {
              this.logger.warn('computed:outbox:release_retry_skipped_owner_mismatch', {
                taskId: params.task.id,
                leaseOwner,
              });
              return ok({ released: false });
            }

            // Processing task is gone; drop its activity refs (pending already owns its own).
            const dropActivity = await this.activityProjector.onTaskDone(
              {
                taskId: params.task.id,
                baseId: params.task.baseId,
                now,
                trx,
              },
              context
            );
            if (dropActivity.isErr()) return err(dropActivity.error);

            this.logger.debug('computed:outbox:release_retry_merged_pending', {
              taskId: params.task.id,
              mergedTaskId,
              reason: params.reason,
              nextRunAt,
            });

            const pendingNextRunAt = readOutboxTimestamp(pending, 'next_run_at')!;
            return ok({
              released: true,
              taskId: mergedTaskId,
              availableAt: new Date(Math.max(nextRunAt.getTime(), pendingNextRunAt.getTime())),
              activity: dropActivity.value,
            });
          }

          await trx
            .updateTable(OUTBOX_TABLE)
            .set({
              status: DEFAULT_STATUS,
              ...(fieldPause
                ? {
                    // Keep the parked seed outside its old merge family. Later edits
                    // may target different fields, and must not erase the wakeup key.
                    plan_hash: `paused:${params.task.id}`,
                    dirty_stats: sql`coalesce(dirty_stats, '{}'::jsonb) || jsonb_build_object(
                      'pausedFieldId', ${fieldPause.scopeId}::text,
                      'pausedTargetFieldIds', ${sql.val(fieldPause.targetFieldIds)}::text[]
                    )`,
                  }
                : { plan_hash: uniquifyPlanHash(params.task.planHash) }),
              next_run_at: computedScheduleInstant(nextRunAt),
              last_error: fieldPause ? null : params.reason,
              locked_at: null,
              locked_by: null,
              updated_at: computedScheduleInstant(now),
            })
            .where('id', '=', params.task.id)
            .where('worker_lane', '=', this.config.workerLane)
            .execute();

          const retryActivity = await this.activityProjector.onTaskFailed(
            {
              taskId: params.task.id,
              baseId: params.task.baseId,
              error: { message: params.reason },
              terminal: false,
              now,
              trx,
            },
            context
          );
          if (retryActivity.isErr()) return err(retryActivity.error);

          this.logger.debug('computed:outbox:released_for_retry', {
            taskId: params.task.id,
            reason: params.reason,
            nextRunAt,
          });

          return ok({
            released: true,
            taskId: params.task.id,
            availableAt: fieldPause?.resumeAt === null ? undefined : nextRunAt,
            activity: retryActivity.value,
          });
        },
        {
          logger: this.logger,
          operation: 'release_for_retry',
          logContext: { taskId: params.task.id, leaseOwner },
        }
      );
    };

    try {
      const run = async (): Promise<Result<ReleaseOutcome, DomainError>> =>
        span && context?.tracer
          ? await context.tracer.withSpan(span, executeRelease)
          : await executeRelease();
      const result = await runWithDeadlockRetry(run, (error, attempt) => {
        this.logger.warn('computed:outbox:release_retry_deadlock_retry', {
          taskId: params.task.id,
          attempt,
          error: error.message,
        });
      });
      if (result.isErr()) return err(result.error);
      if (result.value.released) {
        await this.publishActivityChanged(result.value.activity, context);
      }
      if (result.value.released && result.value.taskId && result.value.availableAt) {
        await this.scheduleWakeup(
          {
            taskId: result.value.taskId,
            baseId: params.task.baseId,
            availableAt: result.value.availableAt,
            cause: 'retry',
            traceparent: params.task.traceparent,
            tracestate: params.task.tracestate,
          },
          context
        );
      }
      return ok(result.value.released);
    } finally {
      span?.end();
    }
  }

  async markFailed(
    task: AnyOutboxItem,
    error: string,
    context?: IExecutionContext,
    options: MarkFailedOptions = {}
  ): Promise<Result<boolean, DomainError>> {
    const failureSpanAttributes: Record<string, string | boolean> = {};
    if (options.failureKind) failureSpanAttributes['outbox.failure.kind'] = options.failureKind;
    if (options.failureReason) {
      failureSpanAttributes['outbox.failure.reason'] = options.failureReason;
    }
    if (options.retryable !== undefined) {
      failureSpanAttributes['outbox.failure.retryable'] = options.retryable;
    }
    if (options.directDeadLetter !== undefined) {
      failureSpanAttributes['outbox.deadLetter.direct'] = options.directDeadLetter;
    }

    const span = context?.tracer?.startSpan('teable.outbox.markFailed', {
      'outbox.taskId': task.id,
      'outbox.attempts': task.attempts,
      'outbox.maxAttempts': task.maxAttempts,
      ...failureSpanAttributes,
    });
    span?.recordError(error);

    const failureLogFields = buildFailureLogFields(task, options);

    type MarkFailedOutcome = {
      updated: boolean;
      retryAt?: Date;
      activity?: ComputedActivityProjectionResult | null;
    };
    const executeMarkFailed = async (): Promise<Result<MarkFailedOutcome, DomainError>> => {
      const db = resolvePostgresDbOrTx(this.db, context) as unknown as Kysely<DynamicDB>;
      const nextAttempts = task.attempts + 1;
      const leaseOwner = task.lockedBy ?? null;

      return runInTransaction<MarkFailedOutcome>(
        db,
        context,
        async (trx) => {
          const terminal = options.directDeadLetter === true || nextAttempts >= task.maxAttempts;
          const timedOut = options.failureKind === 'statement_timeout';
          let ownership = trx
            .selectFrom(OUTBOX_TABLE)
            .where('id', '=', task.id)
            .where('worker_lane', '=', this.config.workerLane);
          if (leaseOwner) {
            ownership = ownership
              .where('status', '=', 'processing')
              .where('locked_by', '=', leaseOwner);
          }
          const ownedRow = await ownership
            .select(computedDatabaseInstant.as('retry_now'))
            .$if(timedOut, (query) => query.select(['dirty_stats', 'last_error']))
            .forUpdate()
            .executeTakeFirst();
          if (!ownedRow) {
            this.logger.warn('computed:outbox:markFailed_skipped_owner_mismatch', {
              taskId: task.id,
              leaseOwner,
            });
            return ok({ updated: false });
          }

          const now = new Date(ownedRow.retry_now);
          // A different failure or lease takeover ends the task's timeout streak.
          const stats = timedOut ? parseJsonValue(ownedRow.dirty_stats) : undefined;
          const opsStatementTimeouts = timedOut
            ? parseStatementTimeouts(stats, ownedRow.last_error) + 1
            : 0;
          if (terminal) {
            const terminalActivity = await this.moveToDeadLetterInTrx(
              trx,
              task,
              {
                nextAttempts,
                error,
                now,
                diagnostics: options.diagnostics,
                failureKind: options.failureKind,
                opsStatementTimeouts,
                remainingTargets: options.remainingTargets,
              },
              context
            );
            if (terminalActivity.isErr()) return err(terminalActivity.error);

            span?.setAttribute('outbox.deadLetter', true);
            this.logger.warn('computed:outbox:dead_letter', {
              taskId: task.id,
              error,
              attempts: nextAttempts,
              maxAttempts: task.maxAttempts,
              ...failureLogFields,
            });
            return ok({ updated: true, activity: terminalActivity.value });
          }

          const delay = applyRetryJitter(
            Math.min(this.config.baseBackoffMs * 2 ** (nextAttempts - 1), this.config.maxBackoffMs)
          );
          const nextRunAt = new Date(now.getTime() + delay);

          await trx
            .updateTable(OUTBOX_TABLE)
            .set({
              status: DEFAULT_STATUS,
              attempts: nextAttempts,
              // An incompatible pending run can own the original key while this task runs.
              plan_hash: uniquifyPlanHash(task.planHash),
              next_run_at: computedScheduleInstant(nextRunAt),
              last_error: error,
              dirty_stats: timedOut
                ? toJsonValue({
                    ...(Array.isArray(stats) ? { dirtyStats: stats } : (stats as object)),
                    opsStatementTimeouts,
                  })
                : clearStatementTimeouts,
              locked_at: null,
              locked_by: null,
              updated_at: computedScheduleInstant(now),
            })
            .where('id', '=', task.id)
            .where('worker_lane', '=', this.config.workerLane)
            .execute();

          const retryActivity = await this.activityProjector.onTaskFailed(
            {
              taskId: task.id,
              baseId: task.baseId,
              error: { message: error },
              terminal: false,
              now,
              trx,
            },
            context
          );
          if (retryActivity.isErr()) return err(retryActivity.error);

          span?.setAttribute('outbox.retryScheduled', true);
          this.logger.warn('computed:outbox:retry_scheduled', {
            taskId: task.id,
            attempts: nextAttempts,
            nextRunAt,
            ...failureLogFields,
          });

          return ok({
            updated: true,
            retryAt: nextRunAt,
            activity: retryActivity.value,
          });
        },
        {
          logger: this.logger,
          operation: 'mark_failed',
          logContext: { taskId: task.id, leaseOwner, attempts: task.attempts },
        }
      );
    };

    try {
      let result: Result<MarkFailedOutcome, DomainError>;
      if (span && context?.tracer) {
        result = await context.tracer.withSpan(span, executeMarkFailed);
      } else {
        result = await executeMarkFailed();
      }
      if (result.isErr()) return err(result.error);
      if (result.value.updated) {
        await this.publishActivityChanged(result.value.activity, context);
      }
      if (result.value.updated && result.value.retryAt) {
        await this.scheduleWakeup(
          {
            taskId: task.id,
            baseId: task.baseId,
            availableAt: result.value.retryAt,
            cause: 'retry',
            traceparent: task.traceparent,
            tracestate: task.tracestate,
          },
          context
        );
      }
      return ok(result.value.updated);
    } finally {
      span?.end();
    }
  }

  /**
   * Move a task to the dead-letter table inside the caller's transaction:
   * insert the dead-letter row, drop the outbox/seed rows and the chain's
   * durable stage-ledger state, and project the terminal failure. Shared by
   * markFailed and the claim paths that retire crash-looping tasks whose
   * lease expired with an exhausted retry budget.
   */
  private async moveToDeadLetterInTrx(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: AnyOutboxItem,
    params: {
      nextAttempts: number;
      error: string;
      now: Date;
      diagnostics?: MarkFailedOptions['diagnostics'];
      opsStatementTimeouts: number;
      failureKind?: string;
      remainingTargets?: MarkFailedOptions['remainingTargets'];
    },
    context?: IExecutionContext
  ): Promise<Result<ComputedActivityProjectionResult | null, DomainError>> {
    const { nextAttempts, error, now, diagnostics } = params;
    const isBackfill = isFieldBackfillItem(task);
    const isSeed = isSeedItem(task);
    if (params.remainingTargets?.length) {
      // Register undispatched work under the same owned task before releasing its refs.
      // The terminal event then marks every unresolved field, including other tables.
      const registered = await this.activityProjector.onTaskEnqueued(
        {
          taskId: task.id,
          baseId: task.baseId,
          targets: params.remainingTargets,
          metrics: {
            estimatedComplexity: 0,
            estimatedDirtyRecords: 0,
            hasAllTargetRecords: false,
          },
          now,
          trx,
        },
        context
      );
      if (registered.isErr()) return err(registered.error);
    }

    // Build dead letter values based on task type
    const deadLetterValues = buildDeadLetterValues(task, {
      isBackfill,
      isSeed,
      nextAttempts,
      error,
      now,
      diagnostics,
      opsStatementTimeouts: params.opsStatementTimeouts || undefined,
    });

    await trx
      .insertInto(DEAD_LETTER_TABLE)
      .values({ ...deadLetterValues, worker_lane: this.config.workerLane })
      .execute();
    if (!isFieldBackfillOutboxItem(task) && !isSeedOutboxItem(task)) {
      const rerunInputs = await archiveComputedRerunSeeds(trx, task, buildSeedGroupsFromTask(task));
      const archivedStats = parseJsonValue(deadLetterValues.dirty_stats) as Record<string, unknown>;
      await trx
        .updateTable(DEAD_LETTER_TABLE)
        .set({
          seed_record_ids: rerunInputs ? null : deadLetterValues.seed_record_ids,
          dirty_stats: toJsonValue({
            ...archivedStats,
            rerunInputs: rerunInputs ?? { version: 1, complete: false },
          }),
        })
        .where('id', '=', task.id)
        .execute();
    }
    if (isComputedReliabilityEnabled(task.baseId, this.reliability)) {
      // The legacy resolver guesses the seed table for affected fields when steps
      // are missing. Durable evidence must only use explicit placements or refs.
      const hasExplicitTargets =
        isFieldBackfillOutboxItem(task) || (!isSeedOutboxItem(task) && task.steps.length > 0);
      const targets = hasExplicitTargets ? resolveFieldTargetsFromOutboxItem(task) : ok([]);
      await new PostgresComputedReliabilityStore(trx).recordFailure({
        taskId: task.id,
        baseId: task.baseId,
        sourceTableId: isFieldBackfillOutboxItem(task) ? task.tableId : task.seedTableId,
        error,
        errorCode: diagnostics?.failure.code,
        failureKind: diagnostics?.failure.kind ?? params.failureKind,
        failurePhase: diagnostics?.failure.phase,
        targets: targets.isOk()
          ? [...targets.value, ...(params.remainingTargets ?? [])].map((target) => ({
              tableId: target.tableId.toString(),
              fieldId: target.fieldId.toString(),
            }))
          : [],
      });
    }

    await trx
      .deleteFrom(OUTBOX_TABLE)
      .where('id', '=', task.id)
      .where('worker_lane', '=', this.config.workerLane)
      .execute();
    await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', task.id).execute();
    // A dead-lettered task ends its continuation chain. Drop both the processed-target
    // exclusion ledger and the output-value frontier under the chain root scope; leaving
    // either behind would make a later fresh rerun inherit stale progress evidence.
    const ledgerScopeId =
      (!isBackfill && !isSeed && (task as ComputedUpdateOutboxItem).ledgerScopeId) || task.id;
    const clearedLedger = await clearStageLedger(trx, ledgerScopeId);
    if (clearedLedger.isErr()) return err(clearedLedger.error);

    const terminalActivity = await this.activityProjector.onTaskFailed(
      {
        taskId: task.id,
        baseId: task.baseId,
        error: {
          message: error,
          code: diagnostics?.failure.code,
          context: diagnostics?.failure.details,
        },
        terminal: true,
        now,
        trx,
      },
      context
    );
    if (terminalActivity.isErr()) return err(terminalActivity.error);
    return ok(terminalActivity.value);
  }

  private get computedSeedInlineLimit(): number {
    return this.config.stageMaxDirtyRecords > 0
      ? Math.min(this.config.seedInlineLimit, Math.max(1, this.config.maxSeedRecordsPerTask))
      : this.config.seedInlineLimit;
  }

  private async insertOutbox(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: ComputedUpdateOutboxTaskInput,
    now: Date | typeof claimClock,
    fullScan?: FullScanState
  ): Promise<string> {
    const seedAllTableIds = task.seedAllTableIds ?? [];
    const seedAllSet = new Set(seedAllTableIds);
    // Whole-table scans cannot replace deleted sources needed by before-images.
    if (task.beforeImageRecords.length > 0) seedAllSet.delete(task.seedTableId);
    const seedGroups = buildSeedGroupsFromTask(task).filter((g) => !seedAllSet.has(g.tableId));
    const seedCount = countSeedRecords(seedGroups);
    const newTaskId = createOutboxId();
    // A fresh, bounded delete continuation already has its complete stage input in memory.
    // Initialize the same durable checkpoint a paged claim would finish constructing.
    const initializeFrontier =
      task.changeType === 'delete' &&
      Boolean(task.predecessorTaskId) &&
      !hasProtectedMergeState(task) &&
      this.config.stageMaxDirtyRecords > 0 &&
      seedCount > this.config.maxSeedRecordsPerTask &&
      seedCount <= this.config.stageMaxCollectedSeedIds;
    const inlineSeeds = initializeFrontier ? [] : seedGroups;
    const useSeedTable = !initializeFrontier && seedCount > this.computedSeedInlineLimit;

    const nowSql = computedScheduleInstant(now);
    const sourceChangedAtSql = task.sourceChangedAt
      ? computedScheduleInstant(task.sourceChangedAt)
      : nowSql;
    const record = await trx
      .insertInto(OUTBOX_TABLE)
      .values({
        id: newTaskId,
        base_id: task.baseId,
        worker_lane: this.config.workerLane,
        seed_table_id: task.seedTableId,
        seed_record_ids: useSeedTable ? null : toJsonValue(inlineSeeds),
        change_type: task.changeType,
        steps: toJsonValue(task.steps),
        edges: toJsonValue(task.edges),
        status: DEFAULT_STATUS,
        attempts: 0,
        max_attempts: this.config.maxAttempts,
        next_run_at: nowSql,
        locked_at: null,
        locked_by: null,
        last_error: null,
        estimated_complexity: task.estimatedComplexity,
        plan_hash: task.planHash,
        dirty_stats: toJsonValue({
          dirtyStats: task.dirtyStats,
          beforeImageRecords: task.beforeImageRecords,
          seedAllTableIds: seedAllTableIds.length > 0 ? seedAllTableIds : undefined,
          sameTableBatches: task.sameTableBatches,
          orchestration: task.orchestration,
          seedAllCursors:
            task.seedAllCursors && Object.keys(task.seedAllCursors).length > 0
              ? task.seedAllCursors
              : undefined,
          seedRecordCount: initializeFrontier ? seedCount : undefined,
          ledgerScopeId: initializeFrontier ? newTaskId : task.ledgerScopeId,
          partialStageBudget: initializeFrontier
            ? {
                maxSteps: 1,
                maxFields: this.config.stageMaxFields,
                maxEdges: this.config.stageMaxEdges,
              }
            : task.partialStageBudget,
          terminalFieldErrors: task.terminalFieldErrors,
          partialOutputFieldIds: task.partialOutputFieldIds,
          fullScan,
          sourceFieldIds: task.sourceFieldIds?.length ? [...task.sourceFieldIds] : undefined,
          traceparent: task.traceparent,
          tracestate: task.tracestate,
        }),
        run_id: task.runId,
        origin_run_ids: task.originRunIds,
        run_total_steps: task.runTotalSteps,
        run_completed_steps_before: task.runCompletedStepsBefore,
        affected_table_ids: task.affectedTableIds,
        affected_field_ids: task.affectedFieldIds,
        sync_max_level: task.syncMaxLevel,
        source_changed_at: sourceChangedAtSql,
        stage_depth: task.stageDepth ?? 0,
        predecessor_task_id: task.predecessorTaskId ?? null,
        created_at: nowSql,
        updated_at: nowSql,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const taskId = String(record.id);

    if (initializeFrontier) {
      const tableIds: string[] = [];
      const recordIds: string[] = [];
      for (const group of seedGroups) {
        for (const recordId of group.recordIds) {
          tableIds.push(group.tableId);
          recordIds.push(recordId);
        }
      }
      const ledger = resolveTableSql(trx, STAGE_LEDGER_TABLE);
      await sql`insert into ${ledger} (scope_id, kind, table_id, record_id, seq)
        select ${taskId}, kinds.kind, input.table_id, input.record_id, input.seq
        from (
          select table_id, record_id, -row_number() over (order by table_id, record_id) as seq
          from unnest(${tableIds}::text[], ${recordIds}::text[]) as seeds(table_id, record_id)
        ) as input cross join (values ('frontier'), ('rerun-source')) as kinds(kind)
        union all select ${taskId}, 'rerun-input-v1', '', '', 0`.execute(trx);
    } else if (useSeedTable) {
      await this.upsertSeedRows(trx, taskId, flattenSeedGroups(seedGroups));
    }

    return taskId;
  }

  /**
   * Defense in depth against a silent enqueue loss: verify the task row the
   * caller believes it just inserted/merged is actually visible in this same
   * transaction before it commits. The merge/insert paths above hold a row
   * lock (or write inside a single statement) for their whole lifetime, so
   * this should never fire from the code as written today — but if a future
   * change (or an as-yet-unproven race) ever breaks that invariant, silently
   * returning `ok(...)` for a row that was never durably written is exactly
   * the class of bug T6648 chased: a cascade continuation vanishes with no
   * error, no dead letter, and no trace. Fail loudly and let the transaction
   * abort/retry instead.
   */
  private async verifyOutboxTaskPersisted(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    params: {
      taskId: string;
      planHash: string;
      merged: boolean;
      phase: string;
      baseId: string;
      seedTableId: string;
      changeType: string;
    }
  ): Promise<Result<Date, DomainError>> {
    const row = await trx
      .selectFrom(OUTBOX_TABLE)
      .select(computedTimestampAsInstant(sql.ref('updated_at')).as('updated_at'))
      .where('id', '=', params.taskId)
      .executeTakeFirst();
    if (row) return ok(parseDateColumn(row.updated_at)!);

    this.logger.error('computed:outbox:enqueue_lost', {
      taskId: params.taskId,
      planHash: params.planHash,
      merged: params.merged,
      phase: params.phase,
      baseId: params.baseId,
      seedTableId: params.seedTableId,
      changeType: params.changeType,
    });
    return err(
      domainError.infrastructure({
        message: `computed outbox enqueue lost: taskId=${params.taskId} did not persist (phase=${params.phase}, merged=${params.merged})`,
      })
    );
  }

  private async mergeComputedTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    existing: OutboxRow,
    task: ComputedUpdateOutboxTaskInput,
    now: Date | typeof claimClock
  ): Promise<{ taskId: string; merged: boolean }> {
    const taskId = String(existing.id);
    const seedAllTableIds = mergeSeedAllTableIds(
      parseSeedAllTableIds(existing.dirty_stats),
      task.seedAllTableIds
    );
    const mergedBeforeImageRecords = mergeBeforeImageRecordDtos(
      parseBeforeImageRecordDtos(existing.dirty_stats),
      task.beforeImageRecords
    );
    const seedAllSet = new Set(seedAllTableIds ?? []);
    if (mergedBeforeImageRecords.length > 0) seedAllSet.delete(task.seedTableId);
    const incomingSeedGroups = buildSeedGroupsFromTask(task).filter(
      (g) => !seedAllSet.has(g.tableId)
    );
    const existingSeedGroups = (await this.loadSeedGroups(trx, existing)).filter(
      (g) => !seedAllSet.has(g.tableId)
    );
    const mergedSeedGroups = mergeSeedGroups(existingSeedGroups, incomingSeedGroups);
    const mergedDirtyStats = mergeDirtyStats(
      parseDirtyStats(existing.dirty_stats),
      task.dirtyStats
    );
    const mergedOrchestration = mergeComputedRealtimeOrchestration(
      parseRealtimeOrchestration(existing.dirty_stats),
      task.orchestration
    );
    const mergedOriginRunIds = mergeOriginRunIds(
      parseStringArray(existing.origin_run_ids),
      parseFullScanState(existing.dirty_stats)
        ? [task.runId, ...task.originRunIds].filter((id) => id !== existing.run_id)
        : task.originRunIds
    );
    const existingRunId = existing.run_id ? String(existing.run_id) : null;
    const mergedRunId = existingRunId ?? task.runId;
    const mergedSourceChangedAt = minDate(
      readOutboxTimestamp(existing, 'source_changed_at'),
      task.sourceChangedAt
    );

    const seedInlineLimit = this.computedSeedInlineLimit;
    const mergedSeedCount = countSeedRecords(mergedSeedGroups);
    const existingSeedRecordCount = parseSeedRecordCount(existing.dirty_stats);
    const useSeedTable = existing.seed_record_ids === null || mergedSeedCount > seedInlineLimit;

    if (useSeedTable) {
      await this.upsertSeedRows(trx, taskId, flattenSeedGroups(mergedSeedGroups));
    } else {
      await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();
    }

    const updated = await trx
      .updateTable(OUTBOX_TABLE)
      .set({
        seed_record_ids: useSeedTable ? null : toJsonValue(mergedSeedGroups),
        dirty_stats: toJsonValue({
          opsStatementTimeouts: parseStatementTimeouts(existing.dirty_stats) || undefined,
          ...(parseTracePropagationCarrier(existing.dirty_stats) ??
            normalizeTracePropagationCarrier(task)),
          dirtyStats: mergedDirtyStats,
          beforeImageRecords: mergedBeforeImageRecords,
          seedAllTableIds:
            seedAllTableIds && seedAllTableIds.length > 0 ? seedAllTableIds : undefined,
          orchestration: mergedOrchestration,
          sameTableBatches: task.sameTableBatches ?? parseSameTableBatchDtos(existing.dirty_stats),
          // A recorded count belongs to a ledger-backed row whose inline seeds
          // were replaced by the ledger. Same-scope continuations are the only
          // merges it accepts and they carry no new seeds, so the recorded
          // count is preserved rather than added to mergedSeedCount.
          seedRecordCount: existingSeedRecordCount,
          seedAllCursors: mergeSeedAllCursors(
            parseSeedAllCursors(existing.dirty_stats),
            task.seedAllCursors
          ),
          ledgerScopeId: task.ledgerScopeId ?? parseLedgerScopeId(existing.dirty_stats),
          partialStageBudget:
            task.partialStageBudget ?? parsePartialStageBudget(existing.dirty_stats),
          terminalFieldErrors:
            task.terminalFieldErrors ?? parseTerminalFieldErrors(existing.dirty_stats),
          partialOutputFieldIds: mergePartialOutputs(existing, task),
          fullScan: parseFullScanState(existing.dirty_stats),
          sourceFieldIds: mergeSourceFieldIds(
            parseSourceFieldIds(existing.dirty_stats),
            task.sourceFieldIds
          ),
        }),
        run_id: mergedRunId,
        origin_run_ids: mergedOriginRunIds,
        run_total_steps: Math.max(Number(existing.run_total_steps ?? 0), task.runTotalSteps),
        run_completed_steps_before: Math.max(
          Number(existing.run_completed_steps_before ?? 0),
          task.runCompletedStepsBefore
        ),
        estimated_complexity: Math.max(
          Number(existing.estimated_complexity ?? 0),
          task.estimatedComplexity
        ),
        sync_max_level: Math.max(Number(existing.sync_max_level ?? 0), task.syncMaxLevel),
        // Lineage: keep the earliest source mutation and the deepest stage so
        // end-to-end latency never shrinks and the cascade-depth guard stays
        // conservative across merges.
        source_changed_at: mergedSourceChangedAt
          ? computedScheduleInstant(mergedSourceChangedAt)
          : computedScheduleInstant(now),
        stage_depth: Math.max(Number(existing.stage_depth ?? 0), task.stageDepth ?? 0),
        predecessor_task_id:
          (existing.predecessor_task_id ? String(existing.predecessor_task_id) : null) ??
          task.predecessorTaskId ??
          null,
        affected_table_ids: [
          ...new Set([...parseStringArray(existing.affected_table_ids), ...task.affectedTableIds]),
        ],
        affected_field_ids: [
          ...new Set([...parseStringArray(existing.affected_field_ids), ...task.affectedFieldIds]),
        ],
        updated_at: computedScheduleInstant(now),
      })
      .where('id', '=', taskId)
      .returning('id')
      .execute();

    if (updated.length === 0) {
      // The row we just selected `FOR UPDATE` (and have held locked for this
      // whole method) vanished before our own UPDATE landed. Nothing in the
      // code today should be able to produce this — the lock is held across
      // every await between the SELECT and here — but silently treating this
      // as a successful merge would drop the caller's dirty data on the floor
      // exactly like the T6648 symptom. Clean up the seed rows we just wrote
      // against the now-nonexistent task id, and fall back to a fresh insert
      // under a bypass plan hash so the dirty data is never lost, trading one
      // redundant (idempotent) recompute for correctness.
      this.logger.error('computed:outbox:merge_update_affected_zero_rows', {
        taskId,
        baseId: task.baseId,
        seedTableId: task.seedTableId,
        planHash: task.planHash,
      });
      await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();
      const fallbackTask = {
        ...task,
        planHash: uniquifyPlanHash(task.planHash),
      };
      const insertedId = await this.insertOutbox(
        trx,
        fallbackTask,
        now,
        parseFullScanState(existing.dirty_stats)
      );
      return { taskId: insertedId, merged: false };
    }

    this.logger.debug('computed:outbox:merged', {
      taskId,
      seedCount: mergedSeedCount,
      runId: mergedRunId,
      originRunIds: mergedOriginRunIds,
    });

    return { taskId, merged: true };
  }

  private async mergeRetryTaskIntoPending(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    pending: OutboxRow,
    task: AnyOutboxItem,
    now: Date
  ): Promise<{ taskId: string; merged: boolean }> {
    if (isSeedOutboxItem(task)) {
      const pendingCreatedAt = readOutboxTimestamp(pending, 'created_at')!;
      const incomingFirst = task.createdAt.getTime() < pendingCreatedAt.getTime();
      return this.mergeSeedTask(trx, pending, seedOutboxItemToTaskInput(task), now, incomingFirst);
    }

    if (isFieldBackfillOutboxItem(task)) {
      return this.mergeFieldBackfillRetryTask(trx, pending, task, now);
    }

    return this.mergeComputedTask(trx, pending, computedOutboxItemToTaskInput(task), now);
  }

  private async mergeFieldBackfillRetryTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    existing: OutboxRow,
    task: FieldBackfillOutboxItem,
    now: Date
  ): Promise<{ taskId: string; merged: boolean }> {
    const taskId = String(existing.id);
    const mergedFieldIds = [
      ...new Set([...parseStringArray(existing.affected_field_ids), ...task.fieldIds]),
    ];
    const mergedSourceChangedAt = minDate(
      readOutboxTimestamp(existing, 'source_changed_at'),
      task.sourceChangedAt
    );

    const updated = await trx
      .updateTable(OUTBOX_TABLE)
      .set({
        affected_field_ids: mergedFieldIds,
        origin_run_ids: mergeOriginRunIds(parseStringArray(existing.origin_run_ids), [
          String(task.runId),
          ...(task.originRunIds ?? []),
        ]),
        source_changed_at: mergedSourceChangedAt
          ? computedScheduleInstant(mergedSourceChangedAt)
          : computedScheduleInstant(now),
        estimated_complexity: Math.max(
          Number(existing.estimated_complexity ?? 0),
          task.estimatedRowCount ?? 0
        ),
        updated_at: computedScheduleInstant(now),
      })
      .where('id', '=', taskId)
      .returning('id')
      .execute();

    if (updated.length === 0) {
      // See mergeComputedTask: never silently drop the caller's field-backfill
      // request if the locked target row vanished out from under us.
      this.logger.error('computed:outbox:merge_update_affected_zero_rows', {
        taskId,
        baseId: task.baseId,
        tableId: task.tableId,
        planHash: task.planHash,
      });
      const fallbackTask = {
        ...task,
        planHash: uniquifyPlanHash(task.planHash),
      };
      const insertedId = await this.insertFieldBackfill(trx, fallbackTask, now);
      return { taskId: insertedId, merged: false };
    }

    return { taskId, merged: true };
  }

  private async deleteOwnedProcessingTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    taskId: string,
    leaseOwner: string | null
  ): Promise<boolean> {
    const query = trx
      .deleteFrom(OUTBOX_TABLE)
      .where('id', '=', taskId)
      .where('worker_lane', '=', this.config.workerLane)
      .where('status', '=', 'processing');
    const deleted = await (leaseOwner ? query.where('locked_by', '=', leaseOwner) : query)
      .returning('id')
      .execute();

    if (deleted.length === 0) return false;

    await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();
    return true;
  }

  private async loadSeedGroups(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    existing: OutboxRow
  ): Promise<SeedGroup[]> {
    const inlineGroups = parseSeedGroups(existing.seed_record_ids, String(existing.seed_table_id));

    if (existing.seed_record_ids !== null) return inlineGroups;

    const storedGroups = await this.loadSeedRecordsForTask(trx, String(existing.id));
    return mergeSeedGroups(inlineGroups, storedGroups);
  }

  private async loadSeedRecords(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    rows: OutboxRow[]
  ): Promise<Map<string, SeedGroup[]>> {
    const needsSeed = rows
      .filter((row) => row.seed_record_ids === null)
      .map((row) => String(row.id));

    if (needsSeed.length === 0) return new Map();

    const seedRows = await trx
      .selectFrom(OUTBOX_SEED_TABLE)
      .select(['task_id', 'table_id', 'record_id'])
      .where('task_id', 'in', needsSeed)
      .execute();

    const map = new Map<string, SeedGroup[]>();
    for (const row of seedRows as SeedRow[]) {
      const groups = map.get(row.task_id) ?? [];
      map.set(row.task_id, groups);
      const group = groups.find((entry) => entry.tableId === row.table_id);
      if (group) {
        group.recordIds.push(row.record_id);
      } else {
        groups.push({ tableId: row.table_id, recordIds: [row.record_id] });
      }
    }
    return map;
  }

  private async loadSeedRecordsForTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    taskId: string
  ): Promise<SeedGroup[]> {
    const seedRows = await trx
      .selectFrom(OUTBOX_SEED_TABLE)
      .select(['task_id', 'table_id', 'record_id'])
      .where('task_id', '=', taskId)
      .execute();

    const groups: SeedGroup[] = [];
    for (const row of seedRows as SeedRow[]) {
      const group = groups.find((entry) => entry.tableId === row.table_id);
      if (group) {
        group.recordIds.push(row.record_id);
      } else {
        groups.push({ tableId: row.table_id, recordIds: [row.record_id] });
      }
    }
    return groups;
  }

  private async upsertSeedRows(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    taskId: string,
    seeds: SeedRecord[]
  ): Promise<void> {
    if (seeds.length === 0) return;

    const sortedSeeds = [...seeds].sort((left, right) => {
      const tableOrder = left.tableId.localeCompare(right.tableId);
      if (tableOrder !== 0) return tableOrder;
      return left.recordId.localeCompare(right.recordId);
    });

    const rows = sortedSeeds.map((record) => ({
      id: createOutboxSeedId(),
      task_id: taskId,
      table_id: record.tableId,
      record_id: record.recordId,
    }));

    const batchSize = 500;
    for (let i = 0; i < rows.length; i += batchSize) {
      await trx
        .insertInto(OUTBOX_SEED_TABLE)
        .values(rows.slice(i, i + batchSize))
        .onConflict((oc) => oc.columns(['task_id', 'table_id', 'record_id']).doNothing())
        .execute();
    }
  }

  private async insertFieldBackfill(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: FieldBackfillOutboxTaskInput,
    now: Date | typeof claimClock,
    fullScan?: FullScanState
  ): Promise<string> {
    const nowSql = computedScheduleInstant(now);
    const sourceChangedAtSql = task.sourceChangedAt
      ? computedScheduleInstant(task.sourceChangedAt)
      : nowSql;
    const record = await trx
      .insertInto(OUTBOX_TABLE)
      .values({
        id: createOutboxId(),
        base_id: task.baseId,
        worker_lane: this.config.workerLane,
        seed_table_id: task.tableId,
        seed_record_ids: null,
        change_type: FIELD_BACKFILL_CHANGE_TYPE,
        steps: toJsonValue([]),
        edges: toJsonValue([]),
        status: DEFAULT_STATUS,
        attempts: 0,
        max_attempts: this.config.maxAttempts,
        next_run_at: nowSql,
        locked_at: null,
        locked_by: null,
        last_error: null,
        estimated_complexity: task.estimatedRowCount ?? 0,
        plan_hash: task.planHash,
        dirty_stats: toJsonValue({
          fieldBackfillCursor: task.cursor,
          fullScan,
          ...(task.stageChain ? { periodicRefreshStageChain: task.stageChain } : {}),
          ...(task.dependentGateRunIds?.length
            ? { dependentGateRunIds: task.dependentGateRunIds }
            : {}),
          traceparent: task.traceparent,
          tracestate: task.tracestate,
        }),
        run_id: task.runId,
        origin_run_ids: task.originRunIds ?? [],
        run_total_steps: 1,
        run_completed_steps_before: 0,
        affected_table_ids: [task.tableId],
        affected_field_ids: task.fieldIds,
        sync_max_level: 0,
        source_changed_at: sourceChangedAtSql,
        stage_depth: task.stageDepth ?? 0,
        predecessor_task_id: task.predecessorTaskId ?? null,
        created_at: nowSql,
        updated_at: nowSql,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const taskId = String(record.id);

    this.logger.debug('computed:outbox:field_backfill_created', {
      taskId,
      tableId: task.tableId,
      fieldIds: task.fieldIds,
      runId: task.runId,
    });

    return taskId;
  }

  private async findPendingSeedTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: ComputedUpdateSeedTaskInput
  ): Promise<OutboxRow | undefined> {
    return await trx
      .selectFrom(OUTBOX_TABLE)
      .selectAll()
      .select(outboxInstantColumns())
      .where('base_id', '=', task.baseId)
      .where('worker_lane', '=', this.config.workerLane)
      .where('seed_table_id', '=', task.seedTableId)
      .where((eb) => buildPendingMergeFamilyCondition(eb, task.planHash, task))
      .where('change_type', '=', SEED_CHANGE_TYPE)
      .where('status', '=', DEFAULT_STATUS)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
  }

  private async mergeSeedTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    existing: OutboxRow,
    task: ComputedUpdateSeedTaskInput,
    now: Date | typeof claimClock,
    incomingFirst = false
  ): Promise<{ taskId: string; merged: boolean }> {
    const taskId = String(existing.id);
    const existingPayload = parseSeedPayloadFromRow(existing);
    const mergedPayload = incomingFirst
      ? mergeSeedPayloads(task, existingPayload)
      : mergeSeedPayloads(existingPayload, task);
    const mergedSeedGroups = buildSeedGroupsFromSeedPayload(mergedPayload);
    const mergedSeedCount = countSeedRecords(mergedSeedGroups);
    // NULL marks a durable spill. Never demote it back to inline based on the
    // incoming batch alone: parseSeedPayloadFromRow intentionally does not load
    // the old seed rows. Appending the bounded incoming groups preserves them.
    const useSeedTable =
      existing.seed_record_ids === null || mergedSeedCount > this.config.seedInlineLimit;

    if (useSeedTable) {
      await this.upsertSeedRows(trx, taskId, flattenSeedGroups(mergedSeedGroups));
    } else {
      await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();
    }

    // The incoming mutation's row never materializes, so accumulate its run id
    // into origin_run_ids — otherwise every merged-away mutation loses its
    // request → task correlation (only the first enqueuer's run_id survives).
    const existingSeedRunId = existing.run_id ? String(existing.run_id) : null;
    const mergedSeedOriginRunIds = mergeOriginRunIds(
      parseStringArray(existing.origin_run_ids),
      task.runId && task.runId !== existingSeedRunId ? [task.runId] : []
    );
    const mergedSourceChangedAt = minDate(
      readOutboxTimestamp(existing, 'source_changed_at'),
      task.sourceChangedAt
    );

    const updated = await trx
      .updateTable(OUTBOX_TABLE)
      .set({
        seed_record_ids: useSeedTable ? null : toJsonValue(mergedSeedGroups),
        affected_field_ids: mergedPayload.changedFieldIds,
        dirty_stats: toJsonValue({
          opsStatementTimeouts: parseStatementTimeouts(existing.dirty_stats) || undefined,
          ...(parseTracePropagationCarrier(existing.dirty_stats) ??
            normalizeTracePropagationCarrier(task)),
          changeType: mergedPayload.changeType,
          impact: mergedPayload.impact ?? null,
          beforeImageRecords: mergedPayload.beforeImageRecords,
          capturedDeleteLinkFieldIds: mergedPayload.capturedDeleteLinkFieldIds,
          orchestration: mergedPayload.orchestration,
        }),
        origin_run_ids: mergedSeedOriginRunIds,
        source_changed_at: mergedSourceChangedAt
          ? computedScheduleInstant(mergedSourceChangedAt)
          : computedScheduleInstant(now),
        updated_at: computedScheduleInstant(now),
      })
      .where('id', '=', taskId)
      .returning('id')
      .execute();

    if (updated.length === 0) {
      // See mergeComputedTask: never silently drop the caller's seed dirty
      // data if the locked target row vanished out from under us.
      this.logger.error('computed:outbox:merge_update_affected_zero_rows', {
        taskId,
        baseId: task.baseId,
        seedTableId: task.seedTableId,
        planHash: task.planHash,
      });
      await trx.deleteFrom(OUTBOX_SEED_TABLE).where('task_id', '=', taskId).execute();
      const fallbackTask = {
        ...task,
        planHash: uniquifyPlanHash(task.planHash),
      };
      const insertedId = await this.insertSeedTask(trx, fallbackTask, now);
      if (!insertedId) {
        throw new Error(
          `Failed to recover lost seed merge under bypass plan hash for taskId=${taskId}`
        );
      }
      return { taskId: insertedId, merged: false };
    }

    this.logger.debug('computed:outbox:seed_merged', {
      taskId,
      seedCount: mergedSeedCount,
      changedFieldIds: mergedPayload.changedFieldIds,
    });

    return { taskId, merged: true };
  }

  private async insertSeedTask(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
    task: ComputedUpdateSeedTaskInput,
    now: Date | typeof claimClock
  ): Promise<string | null> {
    const seedGroups = buildSeedGroupsFromSeedPayload(task);
    const seedCount = countSeedRecords(seedGroups);
    const useSeedTable = seedCount > this.config.seedInlineLimit;
    const nowSql = computedScheduleInstant(now);
    const sourceChangedAtSql = task.sourceChangedAt
      ? computedScheduleInstant(task.sourceChangedAt)
      : nowSql;
    const values = {
      id: createOutboxId(),
      base_id: task.baseId,
      worker_lane: this.config.workerLane,
      seed_table_id: task.seedTableId,
      seed_record_ids: useSeedTable ? null : toJsonValue(seedGroups),
      change_type: SEED_CHANGE_TYPE,
      steps: toJsonValue([]), // Seed tasks don't have pre-computed steps
      edges: toJsonValue([]), // Seed tasks don't have pre-computed edges
      status: DEFAULT_STATUS,
      attempts: 0,
      max_attempts: this.config.maxAttempts,
      next_run_at: nowSql,
      locked_at: null,
      locked_by: null,
      last_error: null,
      estimated_complexity: seedCount,
      plan_hash: task.planHash,
      // Store seed meta in dirty_stats column (repurposed for seed tasks).
      // This preserves the real changeType ('insert' | 'update' | 'delete') which is
      // required by the planner (e.g. delete optimizations).
      dirty_stats: toJsonValue({
        changeType: task.changeType,
        impact: task.impact ?? null,
        beforeImageRecords: task.beforeImageRecords,
        capturedDeleteLinkFieldIds: task.capturedDeleteLinkFieldIds,
        orchestration: task.orchestration,
        traceparent: task.traceparent,
        tracestate: task.tracestate,
      }),
      run_id: task.runId,
      origin_run_ids: [],
      run_total_steps: 0, // Will be computed by worker
      run_completed_steps_before: 0,
      affected_table_ids: [task.seedTableId],
      affected_field_ids: task.changedFieldIds,
      sync_max_level: 0,
      // Seed tasks are enqueued inside the mutating transaction, so `now` IS
      // the source-change time this lineage chain traces back to (chunk
      // re-enqueues carry the original time instead).
      source_changed_at: sourceChangedAtSql,
      stage_depth: task.stageDepth ?? 0,
      predecessor_task_id: task.predecessorTaskId ?? null,
      created_at: nowSql,
      updated_at: nowSql,
    };

    const record = (await this.hasPendingSeedUniqueIndex(trx))
      ? await trx
          .insertInto(OUTBOX_TABLE)
          .values(values)
          .onConflict((oc) =>
            oc
              .columns(['base_id', 'seed_table_id', 'plan_hash', 'change_type'])
              .where('status', '=', DEFAULT_STATUS)
              .doNothing()
          )
          .returning('id')
          .executeTakeFirst()
      : await trx.insertInto(OUTBOX_TABLE).values(values).returning('id').executeTakeFirstOrThrow();

    if (!record) {
      this.logger.debug('computed:outbox:seed_insert_conflicted', {
        baseId: task.baseId,
        seedTableId: task.seedTableId,
        changedFieldIds: task.changedFieldIds,
        runId: task.runId,
      });
      return null;
    }

    const taskId = String(record.id);

    if (useSeedTable) {
      await this.upsertSeedRows(trx, taskId, flattenSeedGroups(seedGroups));
    }

    this.logger.debug('computed:outbox:seed_created', {
      taskId,
      baseId: task.baseId,
      seedTableId: task.seedTableId,
      seedCount,
      changedFieldIds: task.changedFieldIds,
      runId: task.runId,
    });

    return taskId;
  }

  private async hasPendingSeedUniqueIndex(
    trx: Kysely<DynamicDB> | Transaction<DynamicDB>
  ): Promise<boolean> {
    if (typeof this.pendingSeedUniqueIndexAvailable === 'boolean') {
      return this.pendingSeedUniqueIndexAvailable;
    }

    try {
      const result = await sql<{ exists: boolean }>`
        select exists (
          select 1
          from pg_indexes
          where schemaname = current_schema()
            and indexname = ${PENDING_SEED_UNIQUE_INDEX}
        ) as "exists"
      `.execute(trx);
      const exists = Boolean(result.rows[0]?.exists);
      this.pendingSeedUniqueIndexAvailable = exists;
      return exists;
    } catch (error) {
      this.logger.debug('computed:outbox:pending_seed_unique_index_probe_failed', {
        error: toErrorLogFields(error),
      });
      this.pendingSeedUniqueIndexAvailable = false;
      return false;
    }
  }
}

const toOutboxItem = (
  row: OutboxRow,
  seedGroupsFromTable: SeedGroup[]
): ComputedUpdateOutboxItem => {
  const seedTableId = String(row.seed_table_id);
  const inlineSeedGroups = parseSeedGroups(row.seed_record_ids, seedTableId);
  const seedGroups = mergeSeedGroups(inlineSeedGroups, seedGroupsFromTable);
  const { seedRecordIds, extraSeedRecords } = splitSeedGroups(seedTableId, seedGroups);

  return {
    id: String(row.id),
    baseId: String(row.base_id),
    seedTableId,
    seedRecordIds,
    extraSeedRecords,
    beforeImageRecords: parseBeforeImageRecordDtos(row.dirty_stats),
    steps: parseJsonArray(row.steps) ?? [],
    sameTableBatches: parseSameTableBatchDtos(row.dirty_stats),
    edges: parseJsonArray(row.edges) ?? [],
    estimatedComplexity: Number(row.estimated_complexity ?? 0),
    changeType: String(row.change_type) as ComputedUpdateOutboxItem['changeType'],
    planHash: String(row.plan_hash),
    dirtyStats: parseDirtyStats(row.dirty_stats),
    seedAllTableIds: parseSeedAllTableIds(row.dirty_stats),
    seedAllCursors: parseSeedAllCursors(row.dirty_stats),
    ledgerScopeId: parseLedgerScopeId(row.dirty_stats),
    partialStageBudget: parsePartialStageBudget(row.dirty_stats),
    terminalFieldErrors: parseTerminalFieldErrors(row.dirty_stats),
    partialOutputFieldIds: parsePartialOutputs(row.dirty_stats),
    orchestration: parseRealtimeOrchestration(row.dirty_stats),
    sourceFieldIds: parseSourceFieldIds(row.dirty_stats),
    ...(parseTracePropagationCarrier(row.dirty_stats) ?? {}),
    runId: String(row.run_id ?? ''),
    originRunIds: parseStringArray(row.origin_run_ids),
    runTotalSteps: Number(row.run_total_steps ?? 0),
    runCompletedStepsBefore: Number(row.run_completed_steps_before ?? 0),
    syncMaxLevel: Number(row.sync_max_level ?? 0),
    stageDepth: Number(row.stage_depth ?? 0),
    sourceChangedAt: readOutboxTimestamp(row, 'source_changed_at'),
    predecessorTaskId: row.predecessor_task_id ? String(row.predecessor_task_id) : undefined,
    affectedTableIds: parseStringArray(row.affected_table_ids),
    affectedFieldIds: parseStringArray(row.affected_field_ids),
    status: String(row.status) as ComputedUpdateOutboxItem['status'],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
    nextRunAt: readOutboxTimestamp(row, 'next_run_at')!,
    lockedAt: readOutboxTimestamp(row, 'locked_at') ?? null,
    lockedBy: row.locked_by ? String(row.locked_by) : null,
    createdAt: readOutboxTimestamp(row, 'created_at')!,
    updatedAt: readOutboxTimestamp(row, 'updated_at')!,
  };
};

const parseJsonValue = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const parseJsonArray = <T>(value: unknown): T[] | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed)) return parsed as T[];
  return undefined;
};

const toJsonValue = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
};

const parseStringArray = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map(String);
  return [];
};

const parseDateColumn = (value: unknown): Date | undefined => {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
};

const minDate = (a: Date | undefined, b: Date | undefined): Date | undefined => {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
};

const clearStatementTimeouts = sql`case when dirty_stats->'opsStatementTimeouts' is not null
  then dirty_stats - 'opsStatementTimeouts' else dirty_stats end`;

// Keep the last error for diagnostics, but distinguish a takeover from an old
// worker that stored a timeout in last_error before counters were introduced.
const resetClaimTimeouts = sql`case when last_error ~* 'statement timeout|statement_timeout'
  then (case when jsonb_typeof(dirty_stats) = 'array'
    then jsonb_build_object('dirtyStats', dirty_stats) else coalesce(dirty_stats, '{}'::jsonb) end)
      || '{"opsStatementTimeouts":0}'::jsonb
  else ${clearStatementTimeouts} end`;

const parseStatementTimeouts = (value: unknown, lastError?: unknown): number => {
  const stats = parseJsonValue(value) as { opsStatementTimeouts?: unknown } | null;
  const count = stats?.opsStatementTimeouts;
  if (
    count == null &&
    typeof lastError === 'string' &&
    /statement timeout|statement_timeout/i.test(lastError)
  )
    return 1;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
};

const parseDirtyStats = (value: unknown): ReadonlyArray<DirtyRecordStats> | undefined => {
  const parsed = parseJsonValue(value);
  // Rolling upgrade compatibility: older rows store dirty_stats as the raw stats array,
  // while newer rows store an object with { dirtyStats, beforeImageRecords }.
  const rawStats =
    Array.isArray(parsed) || parsed == null || typeof parsed !== 'object'
      ? parsed
      : (parsed as { dirtyStats?: unknown }).dirtyStats;
  if (!Array.isArray(rawStats)) return undefined;
  return rawStats
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const entry = item as { tableId?: unknown; recordCount?: unknown };
      if (typeof entry.tableId !== 'string') return null;
      return {
        tableId: entry.tableId,
        recordCount: Number(entry.recordCount ?? 0),
      };
    })
    .filter((item): item is DirtyRecordStats => item !== null);
};

// An empty list proves no earlier output changed. Missing metadata is a
// legacy continuation that carried its outputs in affected_field_ids.
const parsePartialOutputs = (value: unknown): string[] | undefined => {
  const parsed = parseJsonValue(value) as { partialOutputFieldIds?: unknown } | null;
  return Array.isArray(parsed?.partialOutputFieldIds)
    ? parseStringArray(parsed.partialOutputFieldIds)
    : undefined;
};

const mergePartialOutputs = (existing: OutboxRow, task: ComputedUpdateOutboxTaskInput) => {
  if (!task.partialStageBudget) return undefined;
  const previous = parsePartialOutputs(existing.dirty_stats);
  if (!previous && !task.partialOutputFieldIds) return undefined;
  return [
    ...new Set([
      ...(previous ?? parseStringArray(existing.affected_field_ids)),
      ...(task.partialOutputFieldIds ?? task.affectedFieldIds),
    ]),
  ];
};

const parseSourceFieldIds = (value: unknown): string[] | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const raw = (parsed as { sourceFieldIds?: unknown }).sourceFieldIds;
  if (!Array.isArray(raw)) return undefined;
  const ids = raw.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length ? ids : undefined;
};

const mergeSourceFieldIds = (
  existing: ReadonlyArray<string> | undefined,
  incoming: ReadonlyArray<string> | undefined
): string[] | undefined => {
  if (!existing?.length && !incoming?.length) return undefined;
  return [...new Set([...(existing ?? []), ...(incoming ?? [])])];
};

const parseBeforeImageRecordDtos = (
  value: unknown
): ComputedUpdateOutboxItem['beforeImageRecords'] => {
  const parsed = parseJsonValue(value);
  // Rolling upgrade compatibility: old rows have no before-image payload, so raw array
  // dirty_stats should decode to [] here instead of being treated as malformed data.
  const rawRecords =
    Array.isArray(parsed) || parsed == null || typeof parsed !== 'object'
      ? parsed
      : (parsed as { beforeImageRecords?: unknown }).beforeImageRecords;
  if (!Array.isArray(rawRecords)) return [];

  return rawRecords
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const record = item as {
        recordId?: unknown;
        fieldValuesByDbName?: unknown;
        incompleteConditionalHistory?: unknown;
      };
      if (typeof record.recordId !== 'string') return null;
      if (!record.fieldValuesByDbName || typeof record.fieldValuesByDbName !== 'object') {
        return null;
      }
      return {
        recordId: record.recordId,
        ...(record.incompleteConditionalHistory === true
          ? { incompleteConditionalHistory: true as const }
          : {}),
        fieldValuesByDbName: {
          ...(record.fieldValuesByDbName as Record<string, unknown>),
        },
      };
    })
    .filter(
      (item): item is ComputedUpdateOutboxItem['beforeImageRecords'][number] => item !== null
    );
};

const parseSameTableBatchDtos = (value: unknown): ComputedUpdateOutboxItem['sameTableBatches'] => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { sameTableBatches?: unknown }).sameTableBatches;
  if (!Array.isArray(raw)) return undefined;
  return raw as ComputedUpdateOutboxItem['sameTableBatches'];
};

/**
 * Keep the furthest per-table cursor (cursors are ascending record-id
 * watermarks) so a retry-merge never rewinds whole-table seeding progress.
 */
const mergeSeedAllCursors = (
  existing: Record<string, string> | undefined,
  incoming: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined => {
  if (!existing && !incoming) return undefined;
  const merged: Record<string, string> = { ...existing };
  for (const [tableId, cursor] of Object.entries(incoming ?? {})) {
    const current = merged[tableId];
    merged[tableId] = current === undefined || cursor > current ? cursor : current;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const parseSeedRecordCount = (value: unknown): number | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  if (!('seedRecordCount' in parsed)) return undefined;
  const raw = parsed.seedRecordCount;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const numeric = Number(raw);
    return Number.isSafeInteger(numeric) ? numeric : undefined;
  }
  return undefined;
};

const parseLedgerScopeId = (value: unknown): string | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { ledgerScopeId?: unknown }).ledgerScopeId;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
};

const parsePartialStageBudget = (
  value: unknown
): ComputedUpdateOutboxTaskInput['partialStageBudget'] => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object' || !('partialStageBudget' in parsed)) return undefined;
  const raw = parsed.partialStageBudget;
  if (!raw || typeof raw !== 'object') return undefined;
  if (!('maxSteps' in raw) || !('maxFields' in raw) || !('maxEdges' in raw)) return undefined;
  const { maxSteps, maxFields, maxEdges } = raw;
  if (
    typeof maxSteps !== 'number' ||
    !Number.isInteger(maxSteps) ||
    maxSteps !== 1 ||
    typeof maxFields !== 'number' ||
    !Number.isInteger(maxFields) ||
    maxFields < 0 ||
    typeof maxEdges !== 'number' ||
    !Number.isInteger(maxEdges) ||
    maxEdges < 0
  )
    return undefined;
  return { maxSteps, maxFields, maxEdges };
};

const parseTerminalFieldErrors = (
  value: unknown
): ComputedUpdateOutboxTaskInput['terminalFieldErrors'] => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object' || !('terminalFieldErrors' in parsed)) return undefined;
  return parseJsonArray<ComputedActivityFieldError>(parsed.terminalFieldErrors);
};

const parseSeedAllCursors = (value: unknown): Record<string, string> | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { seedAllCursors?: unknown }).seedAllCursors;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const cursors: Record<string, string> = {};
  for (const [tableId, recordId] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof recordId === 'string') cursors[tableId] = recordId;
  }
  return Object.keys(cursors).length > 0 ? cursors : undefined;
};

const parseSeedAllTableIds = (value: unknown): string[] | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { seedAllTableIds?: unknown }).seedAllTableIds;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === 'string');
};

const parseRealtimeOrchestration = (
  value: unknown
): ComputedRealtimeOrchestrationDto | undefined => {
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed) || parsed == null || typeof parsed !== 'object') return undefined;
  const raw = (parsed as { orchestration?: unknown }).orchestration;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const orchestration = raw as {
    operationId?: unknown;
    groupId?: unknown;
    totalRecordCount?: unknown;
    totalChunkCount?: unknown;
    chunkIndex?: unknown;
    scope?: unknown;
  };

  if (
    typeof orchestration.totalRecordCount !== 'number' ||
    typeof orchestration.totalChunkCount !== 'number' ||
    typeof orchestration.chunkIndex !== 'number' ||
    (orchestration.scope !== 'operation' && orchestration.scope !== 'chunk')
  ) {
    return undefined;
  }

  return {
    ...(typeof orchestration.operationId === 'string'
      ? { operationId: orchestration.operationId }
      : {}),
    ...(typeof orchestration.groupId === 'string' ? { groupId: orchestration.groupId } : {}),
    totalRecordCount: orchestration.totalRecordCount,
    totalChunkCount: orchestration.totalChunkCount,
    chunkIndex: orchestration.chunkIndex,
    scope: orchestration.scope,
  };
};

const parseSeedGroups = (value: unknown, seedTableId: string): SeedGroup[] => {
  const parsed = parseJsonValue(value);
  if (!Array.isArray(parsed)) return [];

  const groups = new Map<string, Set<string>>();

  for (const item of parsed) {
    if (typeof item === 'string') {
      const set = groups.get(seedTableId) ?? new Set<string>();
      set.add(item);
      groups.set(seedTableId, set);
      continue;
    }

    if (!item || typeof item !== 'object') continue;

    const recordId = (item as { recordId?: unknown }).recordId;
    const recordIds = (item as { recordIds?: unknown }).recordIds;
    const tableId = String((item as { tableId?: unknown }).tableId ?? seedTableId);

    if (Array.isArray(recordIds)) {
      const set = groups.get(tableId) ?? new Set<string>();
      for (const id of recordIds) {
        set.add(String(id));
      }
      groups.set(tableId, set);
      continue;
    }

    if (recordId !== undefined && recordId !== null) {
      const set = groups.get(tableId) ?? new Set<string>();
      set.add(String(recordId));
      groups.set(tableId, set);
    }
  }

  return [...groups.entries()].map(([tableId, recordIds]) => ({
    tableId,
    recordIds: [...recordIds],
  }));
};

const mergeSeedGroups = (...groups: SeedGroup[][]): SeedGroup[] => {
  const merged = new Map<string, Set<string>>();

  for (const groupList of groups) {
    for (const group of groupList) {
      if (!group || group.recordIds.length === 0) continue;
      const set = merged.get(group.tableId) ?? new Set<string>();
      for (const recordId of group.recordIds) {
        set.add(recordId);
      }
      merged.set(group.tableId, set);
    }
  }

  return [...merged.entries()].map(([tableId, recordIds]) => ({
    tableId,
    recordIds: [...recordIds],
  }));
};

const splitSeedGroups = (
  seedTableId: string,
  groups: SeedGroup[]
): { seedRecordIds: string[]; extraSeedRecords: SeedGroup[] } => {
  const seedRecordIds: string[] = [];
  const extraSeedRecords: SeedGroup[] = [];

  for (const group of groups) {
    if (group.tableId === seedTableId) {
      for (const id of group.recordIds) seedRecordIds.push(id);
    } else {
      extraSeedRecords.push(group);
    }
  }

  return { seedRecordIds, extraSeedRecords };
};

const buildSeedGroupsFromTask = (task: ComputedUpdateOutboxTaskInput): SeedGroup[] => {
  const baseGroup: SeedGroup = {
    tableId: task.seedTableId,
    recordIds: task.seedRecordIds,
  };

  return mergeSeedGroups([baseGroup], task.extraSeedRecords ?? []);
};

const getOutboxRowSeedTableId = (task: AnyOutboxItem): string =>
  isFieldBackfillOutboxItem(task) ? task.tableId : task.seedTableId;

const getOutboxRowChangeType = (task: AnyOutboxItem): string => {
  if (isFieldBackfillOutboxItem(task)) return FIELD_BACKFILL_CHANGE_TYPE;
  if (isSeedOutboxItem(task)) return SEED_CHANGE_TYPE;
  return task.changeType;
};

const computedOutboxItemToTaskInput = (
  task: ComputedUpdateOutboxItem
): ComputedUpdateOutboxTaskInput => ({
  baseId: task.baseId,
  seedTableId: task.seedTableId,
  seedRecordIds: task.seedRecordIds,
  extraSeedRecords: task.extraSeedRecords,
  beforeImageRecords: task.beforeImageRecords,
  steps: task.steps,
  edges: task.edges,
  sameTableBatches: task.sameTableBatches,
  estimatedComplexity: task.estimatedComplexity,
  changeType: task.changeType,
  runId: task.runId,
  originRunIds: task.originRunIds,
  runTotalSteps: task.runTotalSteps,
  runCompletedStepsBefore: task.runCompletedStepsBefore,
  stageDepth: task.stageDepth,
  sourceChangedAt: task.sourceChangedAt,
  predecessorTaskId: task.predecessorTaskId,
  sourceFieldIds: task.sourceFieldIds,
  orchestration: task.orchestration,
  traceparent: task.traceparent,
  tracestate: task.tracestate,
  planHash: task.planHash,
  dirtyStats: task.dirtyStats,
  affectedTableIds: task.affectedTableIds,
  affectedFieldIds: task.affectedFieldIds,
  syncMaxLevel: task.syncMaxLevel,
  // Durable continuation state must survive a retry-merge into a same-hash
  // pending task: whole-table seed markers, seeding cursors, and the stage
  // ledger scope. Dropping any of them would silently rewind or lose progress.
  seedAllTableIds: task.seedAllTableIds,
  seedAllCursors: task.seedAllCursors,
  ledgerScopeId: task.ledgerScopeId,
  partialStageBudget: task.partialStageBudget,
  partialOutputFieldIds: task.partialOutputFieldIds,
  terminalFieldErrors: task.terminalFieldErrors,
});

const seedOutboxItemToTaskInput = (task: SeedOutboxItem): ComputedUpdateSeedTaskInput => ({
  taskType: 'seed',
  baseId: task.baseId,
  seedTableId: task.seedTableId,
  seedRecordIds: task.seedRecordIds,
  extraSeedRecords: task.extraSeedRecords,
  capturedDeleteLinkFieldIds: task.capturedDeleteLinkFieldIds,
  beforeImageRecords: task.beforeImageRecords,
  changedFieldIds: task.changedFieldIds,
  changeType: task.changeType,
  impact: task.impact,
  orchestration: task.orchestration,
  traceparent: task.traceparent,
  tracestate: task.tracestate,
  runId: task.runId,
  sourceChangedAt: task.sourceChangedAt,
  stageDepth: task.stageDepth,
  predecessorTaskId: task.predecessorTaskId,
  planHash: task.planHash,
});

const mergeSeedAllTableIds = (
  existing: string[] | undefined,
  incoming: string[] | undefined
): string[] | undefined => {
  if (!existing?.length && !incoming?.length) return undefined;
  const set = new Set<string>();
  for (const id of existing ?? []) set.add(id);
  for (const id of incoming ?? []) set.add(id);
  return Array.from(set);
};

const flattenSeedGroups = (groups: SeedGroup[]): SeedRecord[] => {
  const seeds: SeedRecord[] = [];
  for (const group of groups) {
    for (const recordId of group.recordIds) {
      seeds.push({ tableId: group.tableId, recordId });
    }
  }
  return seeds;
};

const countSeedRecords = (groups: SeedGroup[]): number => {
  return groups.reduce((sum, group) => sum + group.recordIds.length, 0);
};

const mergeDirtyStats = (
  existing: ReadonlyArray<DirtyRecordStats> | undefined,
  incoming: ReadonlyArray<DirtyRecordStats> | undefined
): ReadonlyArray<DirtyRecordStats> | undefined => {
  if (!existing && !incoming) return undefined;
  const map = new Map<string, number>();
  for (const stat of existing ?? []) {
    map.set(stat.tableId, (map.get(stat.tableId) ?? 0) + stat.recordCount);
  }
  for (const stat of incoming ?? []) {
    map.set(stat.tableId, (map.get(stat.tableId) ?? 0) + stat.recordCount);
  }
  return [...map.entries()].map(([tableId, recordCount]) => ({
    tableId,
    recordCount,
  }));
};

const mergeOriginRunIds = (existing: string[], incoming: string[]): string[] => {
  const merged = new Set<string>();
  for (const id of existing) merged.add(id);
  for (const id of incoming) merged.add(id);
  return [...merged];
};

class OutboxAbort extends Error {
  constructor(readonly error: DomainError) {
    super(error.message);
    this.name = 'OutboxAbort';
  }
}

const OUTBOX_TX_MAX_RETRIES = 10;

const runInTransaction = async <T>(
  db: Kysely<DynamicDB>,
  context: IExecutionContext | undefined,
  fn: (trx: Kysely<DynamicDB> | Transaction<DynamicDB>) => Promise<Result<T, DomainError>>,
  options?: RunInTransactionOptions
): Promise<Result<T, DomainError>> => {
  const hasTransaction = Boolean(getPostgresTransaction(context));
  let attempt = 0;
  let lastUnexpectedError: unknown;

  while (!hasTransaction || attempt === 0) {
    try {
      if (hasTransaction) {
        const result = await fn(db as Transaction<DynamicDB>);
        if (result.isErr()) throw new OutboxAbort(result.error);
        return result;
      }

      return await db.transaction().execute(async (trx) => {
        const result = await fn(trx);
        if (result.isErr()) throw new OutboxAbort(result.error);
        return result;
      });
    } catch (error) {
      if (error instanceof OutboxAbort) return err(error.error);
      const retryable =
        !hasTransaction && isRetryableTransactionError(error) && attempt < OUTBOX_TX_MAX_RETRIES;
      if (retryable) {
        const delayMs = backoffMs(attempt);
        attempt += 1;
        await sleep(delayMs);
        continue;
      }
      options?.logger?.error('computed:outbox:transaction_unexpected_error', {
        operation: options?.operation,
        hasTransaction,
        attempt,
        ...options?.logContext,
        ...toErrorLogFields(error),
      });
      lastUnexpectedError = error;
      break;
    }
  }

  return err(
    domainError.infrastructure({
      message: `Outbox transaction failed: ${describeError(lastUnexpectedError)}`,
    })
  );
};

const sleep = async (ms: number): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
};

const backoffMs = (attempt: number): number => {
  const base = 5 * 2 ** attempt;
  const jitter = randomIntBelow(10);
  return base + jitter;
};

const isRetryableTransactionError = (error: unknown): boolean => {
  const message = describeError(error).toLowerCase();
  const isOutboxUniqueViolation =
    (message.includes('duplicate key value') || message.includes('unique constraint failed')) &&
    message.includes('computed_update_outbox');
  return (
    isOutboxUniqueViolation ||
    message.includes('current transaction is aborted') ||
    message.includes('deadlock') ||
    message.includes('could not serialize access') ||
    message.includes('serialization failure')
  );
};

const buildOutboxLockKey = (params: {
  baseId: string;
  seedTableId: string;
  planHash: string;
  changeType: string;
}): string =>
  `v2:outbox:${params.baseId}:${params.seedTableId}:${logicalPlanHash(params.planHash)}:${params.changeType}`;

type OutboxAdvisoryLockScope = 'merge' | 'claim_global' | 'claim_base';

// The trailing constant column splits pg_stat_statements/PI fingerprints per lock scope:
// queryid ignores comments and constant values, but jumbles constant types and target
// arity, and aliases stay visible in the normalized query text. Computed locks keep the
// single-column shape (see ComputedUpdateLock), so each scope's waits are attributable.
export const buildTryOutboxAdvisoryLockQuery = <DB>(
  db: Kysely<DB> | Transaction<DB>,
  key: string,
  scope: OutboxAdvisoryLockScope
) => {
  switch (scope) {
    case 'merge':
      return sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(
        ('x' || substr(md5(${key}), 1, 16))::bit(64)::bigint
      ) as locked, 'outbox_merge' as lock_scope`.compile(db);
    case 'claim_global':
      return sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(
        ('x' || substr(md5(${key}), 1, 16))::bit(64)::bigint
      ) as locked, 1 as lock_scope_outbox_claim_global`.compile(db);
    case 'claim_base':
      return sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(
        ('x' || substr(md5(${key}), 1, 16))::bit(64)::bigint
      ) as locked, true as lock_scope_outbox_claim_base`.compile(db);
  }
};

const tryAcquireOutboxAdvisoryLock = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  key: string,
  scope: OutboxAdvisoryLockScope
): Promise<boolean> => {
  const result = await db.executeQuery(buildTryOutboxAdvisoryLockQuery(db, key, scope));
  return result.rows[0]?.locked === true;
};

const NO_MERGE_PLAN_HASH_MARKER = ':nolock:';

/**
 * Bypass plan hash for enqueues that lost the merge try-lock. A unique suffix keeps the
 * insert clear of the pending-unique index while the family lock is busy. A later
 * enqueue or bounded claim consolidation can absorb this independently durable work.
 */
const uniquifyPlanHash = (planHash: string): string => {
  const base = logicalPlanHash(planHash);
  return `${base}${NO_MERGE_PLAN_HASH_MARKER}${generatePrefixedId('cnm', 8)}`;
};

// Only generated contention suffixes belong to the original merge family.
// Recovery replay identities and continuation/chunk lineage remain independent.
const CONTENTION_SUFFIX = ':nolock:cnm[A-Za-z0-9]{8}$';
const CONTENTION_SUFFIX_PATTERN = new RegExp(CONTENTION_SUFFIX);
const logicalPlanHash = (planHash: string): string =>
  planHash.replace(CONTENTION_SUFFIX_PATTERN, '');

type FullScanState = {
  family: string;
  scope: string;
  started?: true;
  generation?: string;
};

const scanBlockerGeneration = sql<string>`
  (scan_blocker.dirty_stats->'fullScan'->>'generation') collate "C"
`;

// Previous workers could start separate merge families for the same output.
// Order their pending work by generation, which survives cursor handoffs and
// retries. A higher-priority retry reserves the scope even before it is due.
// A processing owner (including relay/reclaim) must be able to finish before
// handing the scope to any pending contender.
const buildFullScanBlockerCondition = (
  scope: string | RawBuilder<string>,
  generation: string | RawBuilder<string | null> | null,
  owner?:
    | 'relay'
    | { before: Date; id: string | RawBuilder<string>; fenced: boolean | RawBuilder<boolean> }
) => {
  const processing = sql<boolean>`scan_blocker.status = 'processing'`;
  const owned = sql<boolean>`(${processing} and scan_blocker.locked_by is not null)`;
  let blocks = owned;
  if (!owner) {
    blocks = sql<boolean>`(
      ${owned}
      or (${generation})::text is null
      or ${scanBlockerGeneration} < (${generation})
    )`;
  } else if (owner !== 'relay') {
    // A fenced generation waits like a pending cursor until the winner finishes.
    const earlier = sql<boolean>`(coalesce(${scanBlockerGeneration}, scan_blocker.id), scan_blocker.id collate "C")
         < (coalesce(${generation}::text, ${owner.id}::text), ${owner.id}::text)`;
    blocks = sql<boolean>`(case when ${owner.fenced} then ${owned} or ${earlier}
      else ${owned} and (scan_blocker.locked_at > ${computedScheduleInstant(owner.before)} or ${earlier}) end)`;
  }
  return sql<boolean>`
    scan_blocker.dirty_stats->'fullScan'->>'scope' = ${scope}
    and scan_blocker.dirty_stats->'fullScan'->>'started' = 'true'
    and ${blocks}
  `;
};

const parseFullScanState = (metadata: unknown): FullScanState | undefined => {
  const scan = (parseJsonValue(metadata) as { fullScan?: FullScanState } | null)?.fullScan;
  return scan && typeof scan.family === 'string' && typeof scan.scope === 'string'
    ? scan
    : undefined;
};

const startFullScanSql = sql`jsonb_set(
  dirty_stats, '{fullScan}', (dirty_stats->'fullScan') || jsonb_build_object(
    'started', true, 'generation', coalesce(dirty_stats->'fullScan'->>'generation', id)
  )
)`;

const hasPendingMatch = (edges?: ComputedUpdateOutboxTaskInput['edges']): boolean =>
  edges?.some((edge) => edge.pendingMatch != null) === true;

const fullScanPlanHash = (planHash: string, scan: FullScanState): string =>
  uniquifyPlanHash(scan.started ? planHash : `${planHash}:full-scan-v1:${scan.family}`);

// The preparation path rewrites metadata while the locked row is still in
// memory. Its input must include the start marker written by the claim.
const startedFullScanMetadata = (row: OutboxRow): unknown => {
  const scan = parseFullScanState(row.dirty_stats);
  if (!scan || scan.started) return row.dirty_stats;
  return {
    ...(parseJsonValue(row.dirty_stats) as object),
    fullScan: { ...scan, started: true, generation: String(row.id) },
  };
};

const fullScanDigest = (shape: unknown): string =>
  createHash('sha256').update(JSON.stringify(shape)).digest('hex');

/** Scope controls admission. Only scans with interchangeable inputs share a family. */
const classifyFreshFullScan = (
  task: ComputedUpdateOutboxTaskInput | FieldBackfillOutboxTaskInput
): FullScanState | undefined => {
  if (hasProtectedMergeState(task) || task.planHash.includes(DEPENDENT_REPAIR_PLAN_HASH_PREFIX))
    return undefined;
  if ('taskType' in task) {
    if (!task.fieldIds.length || task.stageChain || task.dependentGateRunIds?.length)
      return undefined;
    const scope = fullScanDigest([task.tableId, [...new Set(task.fieldIds)].sort()]);
    return { scope, family: fullScanDigest(['backfill', scope, logicalPlanHash(task.planHash)]) };
  }

  if (
    task.changeType !== 'update' ||
    task.steps.length !== 1 ||
    task.terminalFieldErrors?.length ||
    task.orchestration ||
    task.planHash.includes(':chunk:')
  )
    return undefined;
  const [step] = task.steps;
  const fields = new Set(step.fieldIds);
  if (
    !fields.size ||
    task.affectedTableIds.length !== 1 ||
    task.affectedTableIds[0] !== step.tableId ||
    task.affectedFieldIds.length !== fields.size ||
    !task.affectedFieldIds.every((id) => fields.has(id))
  )
    return undefined;

  const wholeSeedTables = task.seedAllTableIds ?? [];
  const hasRecordSeeds = task.seedRecordIds.length > 0 || task.extraSeedRecords.length > 0;
  if (task.edges.length === 0) {
    const explicit = wholeSeedTables.length === 1 && wholeSeedTables[0] === step.tableId;
    const implicit =
      !hasRecordSeeds && !wholeSeedTables.length && task.seedTableId === step.tableId;
    if (!explicit && !implicit) return undefined;
  } else {
    const covered = new Set<string>();
    for (const edge of task.edges) {
      if (
        edge.propagationMode !== 'allTargetRecords' ||
        edge.toTableId !== step.tableId ||
        !edge.propagationTargetFieldIds?.length ||
        !edge.propagationTargetFieldIds.includes(edge.toFieldId) ||
        !edge.propagationSourceFieldIds?.includes(edge.fromFieldId) ||
        edge.filterCondition ||
        edge.pendingMatch ||
        edge.linkFieldId ||
        edge.restrictDirtySourceRecordIds !== undefined
      )
        return undefined;
      edge.propagationTargetFieldIds.forEach((id) => covered.add(id));
    }
    if (covered.size !== fields.size || ![...fields].every((id) => covered.has(id)))
      return undefined;
  }

  const scope = fullScanDigest([step.tableId, [...fields].sort()]);
  // Overflow can leave a full-target edge with the old values of a specific write.
  // Serialize by output, but never fold its snapshot into another scan at enqueue or claim.
  if (task.beforeImageRecords.length) return { scope, family: createOutboxId() };
  // The payload hash covers plan steps and edge semantics. Keep opaque
  // versions/recovery identities and only remove the worker's lineage suffix.
  const version = logicalPlanHash(task.planHash).replace(/:run:[^:]+:stage:\d+:from:[^:]+$/, '');
  return {
    scope,
    family: fullScanDigest([
      'plan',
      version,
      task.seedTableId,
      step,
      task.edges,
      task.sameTableBatches ?? [],
      [...new Set(wholeSeedTables)].sort(),
    ]),
  };
};

const hasProtectedMergeState = (task: object): boolean => {
  const state = task as Record<string, unknown>;
  return (
    state.ledgerScopeId != null ||
    state.seedAllCursors != null ||
    state.partialStageBudget != null ||
    state.cursor != null ||
    state.fieldBackfillCursor != null
  );
};

const buildPendingMergeFamilyCondition = (
  eb: ExpressionBuilder<DynamicDB, keyof DynamicDB>,
  planHash: string,
  incoming?: object
) => {
  const state = (incoming ?? {}) as Record<string, unknown>;
  // A dependent repair carries its own gate and never merges: merging would
  // either drop a run from the gate or hand its wait to another row's identity.
  const candidateIsNotDependentRepair = eb.and([
    eb.not(eb('plan_hash', 'like', `%${DEPENDENT_REPAIR_PLAN_HASH_PREFIX}%`)),
    sql<boolean>`not coalesce(dirty_stats ? 'fullScan', false)`,
    ...(hasPendingMatch(state.edges as ComputedUpdateOutboxTaskInput['edges'] | undefined) &&
    typeof state.runId === 'string'
      ? [eb('run_id', '=', state.runId)]
      : [sql<boolean>`not coalesce(jsonb_path_exists(edges, '$[*].pendingMatch'), false)`]),
  ]);
  // Runs absorbed by a merge are recorded in origin_run_ids, which the
  // dependent-repair gate also matches, so dedupe keeps every gate alive.
  const candidateHasNoCheckpoint = eb.and([
    sql<boolean>`not (coalesce(dirty_stats, '{}'::jsonb) ?| array[
      'ledgerScopeId', 'seedAllCursors', 'partialStageBudget', 'fieldBackfillCursor'
    ])`,
    eb.not(
      eb.exists(
        eb
          .selectFrom(STAGE_LEDGER_TABLE)
          .select(sql<number>`1`.as('one'))
          .whereRef('scope_id', '=', 'computed_update_outbox.id')
      )
    ),
    eb.not(
      eb.exists(
        eb
          .selectFrom(CHANGE_FRONTIER_TABLE)
          .select(sql<number>`1`.as('one'))
          .whereRef('scope_id', '=', 'computed_update_outbox.id')
      )
    ),
  ]);

  if (hasProtectedMergeState(state)) {
    const compatible = {
      ledgerScopeId: state.ledgerScopeId ?? null,
      seedAllCursors: state.seedAllCursors ?? null,
      partialStageBudget: state.partialStageBudget ?? null,
      fieldBackfillCursor: state.cursor ?? state.fieldBackfillCursor ?? null,
    };
    const noImplicitRootOwnedByCandidate = eb.and([
      eb.not(
        eb.exists(
          eb
            .selectFrom(STAGE_LEDGER_TABLE)
            .select(sql<number>`1`.as('one'))
            .whereRef('scope_id', '=', 'computed_update_outbox.id')
        )
      ),
      eb.not(
        eb.exists(
          eb
            .selectFrom(CHANGE_FRONTIER_TABLE)
            .select(sql<number>`1`.as('one'))
            .whereRef('scope_id', '=', 'computed_update_outbox.id')
        )
      ),
    ]);
    const candidateHasSameCheckpoint = eb.and([
      sql<boolean>`coalesce(dirty_stats -> 'ledgerScopeId', 'null'::jsonb) = ${JSON.stringify(compatible.ledgerScopeId)}::jsonb`,
      sql<boolean>`coalesce(dirty_stats -> 'seedAllCursors', 'null'::jsonb) = ${JSON.stringify(compatible.seedAllCursors)}::jsonb`,
      sql<boolean>`coalesce(dirty_stats -> 'partialStageBudget', 'null'::jsonb) = ${JSON.stringify(compatible.partialStageBudget)}::jsonb`,
      sql<boolean>`coalesce(dirty_stats -> 'fieldBackfillCursor', 'null'::jsonb) = ${JSON.stringify(compatible.fieldBackfillCursor)}::jsonb`,
      // A null explicit root cannot prove ownership of a candidate's implicit
      // stage-ledger/change-frontier rows; only an explicit matching root may.
      ...(compatible.ledgerScopeId === null ? [noImplicitRootOwnedByCandidate] : []),
    ]);
    return eb.and([
      candidateIsNotDependentRepair,
      eb('plan_hash', '=', planHash),
      eb.or([candidateHasNoCheckpoint, candidateHasSameCheckpoint]),
    ]);
  }

  return eb.and([
    candidateIsNotDependentRepair,
    eb.or([
      eb('plan_hash', '=', planHash),
      sql<boolean>`regexp_replace(plan_hash, ${CONTENTION_SUFFIX}, '') = ${logicalPlanHash(planHash)}`,
    ]),
    candidateHasNoCheckpoint,
  ]);
};

/** Spread retries across [0.5x, 1.5x) so same-key losers do not wake in lockstep. */
const applyRetryJitter = (delayMs: number): number =>
  Math.floor(delayMs * (0.5 + randomIntBelow(1_000_000) / 1_000_000));

const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message ? `${error.name}: ${error.message}` : error.name;
  if (typeof error === 'string') return error;
  try {
    const json = JSON.stringify(error);
    return json ?? String(error);
  } catch {
    return String(error);
  }
};

/**
 * Convert a database row to the appropriate outbox item type based on change_type.
 */
const toAnyOutboxItem = (row: OutboxRow, seedGroupsFromTable: SeedGroup[]): AnyOutboxItem => {
  const changeType = String(row.change_type);

  if (changeType === FIELD_BACKFILL_CHANGE_TYPE) {
    return toFieldBackfillOutboxItem(row);
  }

  if (changeType === SEED_CHANGE_TYPE) {
    return toSeedOutboxItem(row, seedGroupsFromTable);
  }

  return toOutboxItem(row, seedGroupsFromTable);
};

/**
 * Convert a database row to a FieldBackfillOutboxItem.
 */
const toFieldBackfillOutboxItem = (row: OutboxRow): FieldBackfillOutboxItem => {
  const stageChain = parseFieldBackfillStageChain(row.dirty_stats);
  return {
    taskType: 'field-backfill',
    id: String(row.id),
    baseId: String(row.base_id),
    tableId: String(row.seed_table_id),
    fieldIds: parseStringArray(row.affected_field_ids),
    estimatedRowCount: Number(row.estimated_complexity ?? 0),
    cursor: parseFieldBackfillCursor(row.dirty_stats),
    ...(stageChain ? { stageChain } : {}),
    ...(parseTracePropagationCarrier(row.dirty_stats) ?? {}),
    runId: String(row.run_id ?? ''),
    planHash: String(row.plan_hash),
    status: String(row.status) as FieldBackfillOutboxItem['status'],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
    nextRunAt: readOutboxTimestamp(row, 'next_run_at')!,
    lockedAt: readOutboxTimestamp(row, 'locked_at') ?? null,
    lockedBy: row.locked_by ? String(row.locked_by) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    sourceChangedAt: readOutboxTimestamp(row, 'source_changed_at'),
    stageDepth: Number(row.stage_depth ?? 0),
    predecessorTaskId: row.predecessor_task_id ? String(row.predecessor_task_id) : undefined,
    originRunIds: parseStringArray(row.origin_run_ids),
    ...(() => {
      const gateRunIds = parseDependentGateRunIds(row.dirty_stats);
      return gateRunIds.length ? { dependentGateRunIds: gateRunIds } : {};
    })(),
    createdAt: readOutboxTimestamp(row, 'created_at')!,
    updatedAt: readOutboxTimestamp(row, 'updated_at')!,
  };
};

/**
 * Check if an outbox item is a field backfill task.
 */
const isFieldBackfillItem = (task: AnyOutboxItem): task is FieldBackfillOutboxItem => {
  return (task as FieldBackfillOutboxItem).taskType === 'field-backfill';
};

const parseFieldBackfillCursor = (value: unknown): string | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object') return undefined;
  const cursor = (parsed as { fieldBackfillCursor?: unknown }).fieldBackfillCursor;
  return typeof cursor === 'string' && cursor.length > 0 ? cursor : undefined;
};

const parseDependentGateRunIds = (value: unknown): string[] => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object') return [];
  const gateRunIds = (parsed as { dependentGateRunIds?: unknown }).dependentGateRunIds;
  return Array.isArray(gateRunIds)
    ? gateRunIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
};

const parseStageEntries = (raw: unknown): FieldBackfillStageEntry[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const entries: FieldBackfillStageEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as { tableId?: unknown; fieldIds?: unknown; baseId?: unknown };
    if (typeof candidate.tableId !== 'string' || !candidate.tableId) continue;
    if (!Array.isArray(candidate.fieldIds)) continue;
    const fieldIds = candidate.fieldIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
    if (fieldIds.length === 0) continue;
    const { baseId } = candidate;
    entries.push({
      tableId: candidate.tableId,
      fieldIds,
      ...(typeof baseId === 'string' && baseId ? { baseId } : {}),
    });
  }
  return entries;
};

const parseFieldBackfillPeriodicRefreshMeta = (
  raw: unknown
): FieldBackfillPeriodicRefreshMeta | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  const {
    sourceFieldId,
    sourceTableId,
    rangeHash,
    localDate,
    timeZone,
    containsNowPrecision,
    triggeredAtIso,
  } = raw as Partial<Record<keyof FieldBackfillPeriodicRefreshMeta, unknown>>;
  if (
    typeof sourceFieldId !== 'string' ||
    typeof sourceTableId !== 'string' ||
    typeof rangeHash !== 'string' ||
    typeof localDate !== 'string' ||
    typeof timeZone !== 'string' ||
    typeof containsNowPrecision !== 'boolean' ||
    typeof triggeredAtIso !== 'string'
  ) {
    return undefined;
  }

  return {
    sourceFieldId,
    sourceTableId,
    rangeHash,
    localDate,
    timeZone,
    containsNowPrecision,
    triggeredAtIso,
  };
};

const parseFieldBackfillStageChain = (value: unknown): FieldBackfillStageChain | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object') return undefined;
  const rawChain = (parsed as { periodicRefreshStageChain?: unknown }).periodicRefreshStageChain;
  if (!rawChain || typeof rawChain !== 'object') return undefined;
  const chainObj = rawChain as {
    remainingStages?: unknown;
    notifyTargets?: unknown;
    periodicRefresh?: unknown;
  };
  const remainingStages = parseStageEntries(chainObj.remainingStages);
  if (!remainingStages) return undefined;
  const notifyTargets = parseStageEntries(chainObj.notifyTargets);
  const periodicRefresh = parseFieldBackfillPeriodicRefreshMeta(chainObj.periodicRefresh);
  return {
    remainingStages,
    ...(notifyTargets ? { notifyTargets } : {}),
    ...(periodicRefresh ? { periodicRefresh } : {}),
  };
};

/**
 * Convert a database row to a SeedOutboxItem.
 */
const toSeedOutboxItem = (row: OutboxRow, seedGroupsFromTable: SeedGroup[]): SeedOutboxItem => {
  const seedTableId = String(row.seed_table_id);
  const inlineSeedGroups = parseSeedGroups(row.seed_record_ids, seedTableId);
  const seedGroups = mergeSeedGroups(inlineSeedGroups, seedGroupsFromTable);
  const { seedRecordIds, extraSeedRecords } = splitSeedGroups(seedTableId, seedGroups);

  // Parse seed meta from dirty_stats column (repurposed for seed tasks)
  const impact = parseSeedImpact(row.dirty_stats);
  const changeType = parseSeedChangeType(row.dirty_stats) ?? 'update';

  return {
    taskType: 'seed',
    id: String(row.id),
    baseId: String(row.base_id),
    seedTableId,
    seedRecordIds,
    extraSeedRecords,
    capturedDeleteLinkFieldIds: parseCapturedDeleteLinkFieldIds(row.dirty_stats),
    beforeImageRecords: parseBeforeImageRecordDtos(row.dirty_stats),
    changedFieldIds: parseStringArray(row.affected_field_ids),
    changeType,
    impact,
    orchestration: parseRealtimeOrchestration(row.dirty_stats),
    ...(parseTracePropagationCarrier(row.dirty_stats) ?? {}),
    runId: String(row.run_id ?? ''),
    planHash: String(row.plan_hash),
    status: String(row.status) as SeedOutboxItem['status'],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
    nextRunAt: readOutboxTimestamp(row, 'next_run_at')!,
    lockedAt: readOutboxTimestamp(row, 'locked_at') ?? null,
    lockedBy: row.locked_by ? String(row.locked_by) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    sourceChangedAt: readOutboxTimestamp(row, 'source_changed_at'),
    stageDepth: Number(row.stage_depth ?? 0),
    predecessorTaskId: row.predecessor_task_id ? String(row.predecessor_task_id) : undefined,
    createdAt: readOutboxTimestamp(row, 'created_at')!,
    updatedAt: readOutboxTimestamp(row, 'updated_at')!,
  };
};

/**
 * Parse seed payload from database row for merging.
 */
const parseSeedPayloadFromRow = (row: OutboxRow): ComputedUpdateSeedTaskInput => {
  const seedTableId = String(row.seed_table_id);
  const inlineSeedGroups = parseSeedGroups(row.seed_record_ids, seedTableId);
  const { seedRecordIds, extraSeedRecords } = splitSeedGroups(seedTableId, inlineSeedGroups);

  return {
    taskType: 'seed',
    baseId: String(row.base_id),
    seedTableId,
    seedRecordIds,
    extraSeedRecords,
    capturedDeleteLinkFieldIds: parseCapturedDeleteLinkFieldIds(row.dirty_stats),
    beforeImageRecords: parseBeforeImageRecordDtos(row.dirty_stats),
    changedFieldIds: parseStringArray(row.affected_field_ids),
    changeType: parseSeedChangeType(row.dirty_stats) ?? 'update',
    impact: parseSeedImpact(row.dirty_stats),
    orchestration: parseRealtimeOrchestration(row.dirty_stats),
    ...(parseTracePropagationCarrier(row.dirty_stats) ?? {}),
    runId: String(row.run_id ?? ''),
    sourceChangedAt: readOutboxTimestamp(row, 'source_changed_at'),
    stageDepth: Number(row.stage_depth ?? 0),
    predecessorTaskId: row.predecessor_task_id ? String(row.predecessor_task_id) : undefined,
    planHash: String(row.plan_hash),
  };
};

const parseCapturedDeleteLinkFieldIds = (value: unknown): string[] | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object' || !('capturedDeleteLinkFieldIds' in parsed))
    return undefined;
  const ids = parsed.capturedDeleteLinkFieldIds;
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : undefined;
};

/**
 * Parse seed impact from dirty_stats column.
 */
const parseSeedImpact = (
  value: unknown
): { valueFieldIds: string[]; linkFieldIds: string[] } | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object') return undefined;
  // New format: { changeType, impact: { valueFieldIds, linkFieldIds } }
  // Old format: { valueFieldIds, linkFieldIds }
  const meta = parsed as { impact?: unknown };
  const inner = meta.impact && typeof meta.impact === 'object' ? meta.impact : parsed;
  const impact = inner as { valueFieldIds?: unknown; linkFieldIds?: unknown };
  if (!Array.isArray(impact.valueFieldIds) && !Array.isArray(impact.linkFieldIds)) return undefined;
  return {
    valueFieldIds: Array.isArray(impact.valueFieldIds) ? impact.valueFieldIds.map(String) : [],
    linkFieldIds: Array.isArray(impact.linkFieldIds) ? impact.linkFieldIds.map(String) : [],
  };
};

const parseSeedChangeType = (value: unknown): 'insert' | 'update' | 'delete' | undefined => {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== 'object') return undefined;
  const meta = parsed as { changeType?: unknown };
  const changeType = meta.changeType;
  if (changeType === 'insert' || changeType === 'update' || changeType === 'delete') {
    return changeType;
  }
  return undefined;
};

/**
 * Build seed groups from seed payload.
 */
const buildSeedGroupsFromSeedPayload = (
  task:
    | ComputedUpdateSeedTaskInput
    | {
        seedTableId: string;
        seedRecordIds: string[];
        extraSeedRecords: SeedGroup[];
      }
): SeedGroup[] => {
  const baseGroup: SeedGroup = {
    tableId: task.seedTableId,
    recordIds: task.seedRecordIds,
  };

  return mergeSeedGroups([baseGroup], task.extraSeedRecords ?? []);
};

/**
 * Check if an outbox item is a seed task.
 */
const isSeedItem = (task: AnyOutboxItem): task is SeedOutboxItem => {
  return (task as SeedOutboxItem).taskType === 'seed';
};

const resolveRunHistoryPlan = (
  row: Record<string, unknown>,
  taskItem: AnyOutboxItem | null,
  optionPlan: { steps: unknown; edges: unknown } | undefined
): { steps: unknown; edges: unknown } => {
  // Persist this task's own slice. Continuations used to store empty
  // steps/edges and rely on the seed row; when the chain lookup misses
  // that root the admin graph is a pile of disconnected nodes.
  if (optionPlan) return optionPlan;
  if (
    taskItem &&
    'steps' in taskItem &&
    Array.isArray(taskItem.steps) &&
    (taskItem.steps.length > 0 ||
      ('edges' in taskItem && Array.isArray(taskItem.edges) && taskItem.edges.length > 0))
  ) {
    return {
      steps: taskItem.steps,
      edges: 'edges' in taskItem ? taskItem.edges : [],
    };
  }
  return {
    steps: parseJsonArray(row.steps) ?? [],
    edges: parseJsonArray(row.edges) ?? [],
  };
};

/**
 * Seed-record count for the run-history ledger. Normal tasks count their inline
 * or hydrated inputs. Tasks whose input was replaced by the stage ledger carry
 * the captured count in dirty_stats before completion, because the worker
 * clears that task's stage ledger first.
 */
const countSeedRecordsForHistory = (
  row: Record<string, unknown>,
  taskItem: AnyOutboxItem | null
): number => {
  if (taskItem && isFieldBackfillItem(taskItem)) return 0;
  if (taskItem && isSeedItem(taskItem)) {
    return countSeedRecords(buildSeedGroupsFromSeedPayload(taskItem));
  }
  const recorded = parseSeedRecordCount(row.dirty_stats);
  if (recorded !== undefined) return recorded;
  const inline = parseSeedGroups(row.seed_record_ids, String(row.seed_table_id));
  const inlineCount = countSeedRecords(inline);
  if (inlineCount > 0) return inlineCount;
  if (taskItem) return countSeedRecords(buildSeedGroupsFromTask(taskItem));
  return 0;
};

/** Freeze a task's explicit input membership once, excluding generated ledger rows. */
const countTaskSeedInputs = async (
  trx: Kysely<DynamicDB> | Transaction<DynamicDB>,
  taskId: string
): Promise<number> => {
  const ledger = resolveTableSql(trx, STAGE_LEDGER_TABLE);
  const seeds = resolveTableSql(trx, OUTBOX_SEED_TABLE);
  const result = await sql<{ count: string }>`with marker as (
    select 1 from ${ledger}
    where scope_id=${taskId} and kind='rerun-input-v1' limit 1
  ), explicit_inputs as (
    select table_id, record_id from ${ledger}
    where scope_id=${taskId} and kind='rerun-source' and seq <> 0
      and exists(select 1 from marker)
    union
    select table_id, record_id from ${seeds} where task_id=${taskId}
  ) select count(*)::text as count from explicit_inputs`.execute(trx);
  return Number(result.rows[0]?.count ?? 0);
};

const buildFailureLogFields = (
  task: AnyOutboxItem,
  options: MarkFailedOptions
): Record<string, unknown> => {
  const sourceChangedAt = task.sourceChangedAt;
  return {
    baseId: task.baseId,
    seedTableId: 'seedTableId' in task ? task.seedTableId : null,
    tableId: 'tableId' in task ? task.tableId : null,
    taskType: isFieldBackfillItem(task) ? 'field-backfill' : isSeedItem(task) ? 'seed' : 'computed',
    runId: task.runId,
    stageDepth: 'stageDepth' in task ? (task.stageDepth ?? 0) : 0,
    predecessorTaskId: 'predecessorTaskId' in task ? (task.predecessorTaskId ?? null) : null,
    sourceChangedAt: sourceChangedAt?.toISOString() ?? null,
    sourceToFailureElapsedMs: sourceChangedAt
      ? Math.max(0, Date.now() - sourceChangedAt.getTime())
      : null,
    ...(options.failureKind ? { failureKind: options.failureKind } : {}),
    ...(options.failureReason ? { failureReason: options.failureReason } : {}),
    ...(options.retryable !== undefined ? { retryable: options.retryable } : {}),
    ...(options.directDeadLetter !== undefined
      ? { directDeadLetter: options.directDeadLetter }
      : {}),
  };
};

/**
 * Build dead letter table values based on task type.
 */
const buildDeadLetterValues = (
  task: AnyOutboxItem,
  params: {
    isBackfill: boolean;
    isSeed: boolean;
    opsStatementTimeouts?: number;
    nextAttempts: number;
    error: string;
    now: Date;
    diagnostics?: MarkFailedOptions['diagnostics'];
  }
): Record<string, unknown> => {
  const { isBackfill, isSeed, nextAttempts, error, now, diagnostics } = params;

  // Common fields for all task types
  const common = {
    id: task.id,
    base_id: task.baseId,
    status: 'dead',
    attempts: nextAttempts,
    max_attempts: task.maxAttempts,
    next_run_at: computedScheduleInstant(task.nextRunAt),
    locked_at: task.lockedAt ? computedScheduleInstant(task.lockedAt) : null,
    locked_by: task.lockedBy ?? null,
    last_error: error,
    trace_data: diagnostics ? toJsonValue(diagnostics) : null,
    plan_hash: task.planHash,
    run_id: task.runId,
    source_changed_at: task.sourceChangedAt ? computedScheduleInstant(task.sourceChangedAt) : null,
    stage_depth: task.stageDepth ?? 0,
    predecessor_task_id: task.predecessorTaskId ?? (null as string | null),
    failed_at: computedScheduleInstant(now),
    created_at: computedScheduleInstant(task.createdAt),
    updated_at: computedScheduleInstant(now),
  };

  if (isBackfill) {
    const backfillTask = task as FieldBackfillOutboxItem;
    return {
      ...common,
      seed_table_id: backfillTask.tableId,
      seed_record_ids: null,
      change_type: FIELD_BACKFILL_CHANGE_TYPE,
      steps: toJsonValue([]),
      edges: toJsonValue([]),
      estimated_complexity: backfillTask.estimatedRowCount ?? 0,
      dirty_stats: toJsonValue({
        opsStatementTimeouts: params.opsStatementTimeouts,
        fieldBackfillCursor: backfillTask.cursor,
        ...(backfillTask.stageChain ? { periodicRefreshStageChain: backfillTask.stageChain } : {}),
        ...(backfillTask.dependentGateRunIds?.length
          ? { dependentGateRunIds: backfillTask.dependentGateRunIds }
          : {}),
        traceparent: backfillTask.traceparent,
        tracestate: backfillTask.tracestate,
      }),
      // Keep merge provenance: a dead-lettered continuation may be the only row
      // that still carries a run absorbed by an earlier dedupe merge.
      origin_run_ids: backfillTask.originRunIds ?? [],
      run_total_steps: 1,
      run_completed_steps_before: 0,
      affected_table_ids: [backfillTask.tableId],
      affected_field_ids: backfillTask.fieldIds,
      sync_max_level: 0,
    };
  }

  if (isSeed) {
    const seedTask = task as SeedOutboxItem;
    return {
      ...common,
      seed_table_id: seedTask.seedTableId,
      seed_record_ids: toJsonValue(buildSeedGroupsFromSeedPayload(seedTask)),
      change_type: SEED_CHANGE_TYPE,
      steps: toJsonValue([]),
      edges: toJsonValue([]),
      estimated_complexity: seedTask.seedRecordIds.length,
      dirty_stats: toJsonValue({
        opsStatementTimeouts: params.opsStatementTimeouts,
        changeType: seedTask.changeType,
        impact: seedTask.impact ?? null,
        beforeImageRecords: seedTask.beforeImageRecords,
        capturedDeleteLinkFieldIds: seedTask.capturedDeleteLinkFieldIds,
        orchestration: seedTask.orchestration,
        traceparent: seedTask.traceparent,
        tracestate: seedTask.tracestate,
      }),
      origin_run_ids: [],
      run_total_steps: 0,
      run_completed_steps_before: 0,
      affected_table_ids: [seedTask.seedTableId],
      affected_field_ids: seedTask.changedFieldIds,
      sync_max_level: 0,
    };
  }

  // ComputedUpdateOutboxItem
  const computedTask = task as ComputedUpdateOutboxItem;
  return {
    ...common,
    stage_depth: computedTask.stageDepth ?? 0,
    predecessor_task_id: computedTask.predecessorTaskId ?? null,
    seed_table_id: computedTask.seedTableId,
    seed_record_ids: toJsonValue(buildSeedGroupsFromTask(computedTask)),
    change_type: computedTask.changeType,
    steps: toJsonValue(computedTask.steps),
    edges: toJsonValue(computedTask.edges),
    estimated_complexity: computedTask.estimatedComplexity,
    dirty_stats: toJsonValue({
      opsStatementTimeouts: params.opsStatementTimeouts,
      dirtyStats: computedTask.dirtyStats,
      beforeImageRecords: computedTask.beforeImageRecords,
      orchestration: computedTask.orchestration,
      sameTableBatches: computedTask.sameTableBatches,
      seedAllTableIds: computedTask.seedAllTableIds,
      sourceFieldIds: computedTask.sourceFieldIds,
      traceparent: computedTask.traceparent,
      tracestate: computedTask.tracestate,
    }),
    origin_run_ids: computedTask.originRunIds,
    run_total_steps: computedTask.runTotalSteps,
    run_completed_steps_before: computedTask.runCompletedStepsBefore,
    affected_table_ids: computedTask.affectedTableIds,
    affected_field_ids: computedTask.affectedFieldIds,
    sync_max_level: computedTask.syncMaxLevel,
  };
};

const toUnexpectedOutboxError = (error: unknown): DomainError =>
  domainError.infrastructure({
    message: `Field backfill stage update failed: ${
      error instanceof Error ? error.message : String(error)
    }`,
  });

const isMissingDeadLetterTableError = (error: DomainError): boolean => {
  const message = error.message ?? '';
  return message.includes('computed_update_dead_letter') && message.includes('does not exist');
};
