import type { IExecutionContext } from '@teable/v2-core';

import { TableQueryObservationWindow, type TableQueryObservationWindowSnapshot } from './domain';
import {
  CLUSTER_OBSERVATION_WRITER_ID,
  DEFAULT_OBSERVATION_MIN_REQUEST_COUNT,
  decideObservationPersist,
} from './observationPersistPolicy';
import type { TableQueryObservationBatchSink, TableQueryObservationPublisher } from './ports';

export type BufferedTableQueryObservationPublisherOptions = {
  readonly writerId?: string;
  readonly flushIntervalMs?: number;
  /** Each observation stream has this independent pending-key limit. */
  readonly maxPendingKeys?: number;
  readonly batchSize?: number;
  readonly minRequestCount?: number;
  readonly now?: () => Date;
};

type PendingObservation = {
  readonly context: IExecutionContext;
  readonly observation: TableQueryObservationWindow;
};

type PendingObservationBatch = {
  readonly context: IExecutionContext;
  readonly observations: ReadonlyArray<TableQueryObservationWindow>;
};

const defaultFlushIntervalMs = 10_000;
const defaultMaxPendingKeys = 1_000;
const defaultBatchSize = 100;

export class BufferedTableQueryObservationPublisher implements TableQueryObservationPublisher {
  private readonly writerId: string;
  private readonly flushIntervalMs: number;
  private readonly maxPendingKeys: number;
  private readonly batchSize: number;
  private readonly minRequestCount: number;
  private readonly now: () => Date;
  private readonly managedPending = new Map<string, PendingObservation>();
  private readonly publishedPending = new Map<string, PendingObservation>();
  private nextPending = this.managedPending;

  private flushTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly batchSink: TableQueryObservationBatchSink,
    options: BufferedTableQueryObservationPublisherOptions = {}
  ) {
    this.writerId = options.writerId ?? CLUSTER_OBSERVATION_WRITER_ID;
    this.flushIntervalMs = positiveInteger(
      'flushIntervalMs',
      options.flushIntervalMs ?? defaultFlushIntervalMs
    );
    this.maxPendingKeys = positiveInteger(
      'maxPendingKeys',
      options.maxPendingKeys ?? defaultMaxPendingKeys
    );
    this.batchSize = positiveInteger('batchSize', options.batchSize ?? defaultBatchSize);
    this.minRequestCount = positiveInteger(
      'minRequestCount',
      options.minRequestCount ?? DEFAULT_OBSERVATION_MIN_REQUEST_COUNT
    );
    this.now = options.now ?? (() => new Date());
  }

  publish(context: IExecutionContext, observation: TableQueryObservationWindow): void {
    if (this.stopped) return;

    const key = observationKey(observation);
    const pending = observation.shape().snapshot().publishedQuery
      ? this.publishedPending
      : this.managedPending;
    const current = pending.get(key);
    if (current) {
      pending.set(key, {
        context,
        observation: mergeObservations(current.observation, observation),
      });
    } else {
      if (pending.size >= this.maxPendingKeys) evictColdestPending(pending);
      pending.set(key, { context, observation });
    }

    if (!this.inFlight) this.scheduleFlush();
  }

  flush(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.clearTimer();
    if (this.inFlight) {
      return this.inFlight.then(() => {
        if (this.stopped || !this.hasPending()) return;
        return this.flush();
      });
    }

    const drain = Promise.resolve().then(() => this.drainPending());
    const settled = drain.finally(() => {
      if (this.inFlight === settled) this.inFlight = undefined;
      if (!this.stopped && this.hasPending()) this.scheduleFlush();
    });
    this.inFlight = settled;
    return settled;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    this.managedPending.clear();
    this.publishedPending.clear();
  }

  private hasPending(): boolean {
    return this.managedPending.size > 0 || this.publishedPending.size > 0;
  }

  private scheduleFlush(): void {
    if (this.stopped || this.flushTimer || !this.hasPending()) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private clearTimer(): void {
    if (!this.flushTimer) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private async drainPending(): Promise<void> {
    while (!this.stopped && this.hasPending()) {
      const batch = this.takeNextBatch();
      if (!batch) return;

      try {
        const result = await this.batchSink.recordBatch(batch.context, {
          writerId: this.writerId,
          observations: batch.observations,
        });
        if (result.isErr()) return;
      } catch {
        return;
      }
    }
  }

  private takeNextBatch(): PendingObservationBatch | undefined {
    const preferred = this.nextPending;
    const alternate =
      preferred === this.managedPending ? this.publishedPending : this.managedPending;
    const batch = this.takeBatch(preferred);
    if (!batch) return this.takeBatch(alternate);
    this.nextPending = alternate;
    return batch;
  }

  private takeBatch(pending: Map<string, PendingObservation>): PendingObservationBatch | undefined {
    const observations: TableQueryObservationWindow[] = [];
    let context: IExecutionContext | undefined;
    const now = this.now();

    for (const [key, entry] of pending) {
      const decision = decideObservationPersist(entry.observation, now, this.minRequestCount);
      if (decision === 'keep') continue;
      pending.delete(key);
      if (decision === 'drop') continue;
      context ??= entry.context;
      observations.push(entry.observation);
      if (observations.length >= this.batchSize) break;
    }

    return context && observations.length > 0 ? { context, observations } : undefined;
  }
}

const evictColdestPending = (pending: Map<string, PendingObservation>): void => {
  let coldestKey: string | undefined;
  let coldestRequestCount = Number.POSITIVE_INFINITY;
  for (const [key, entry] of pending) {
    const requestCount = entry.observation.requestCount();
    if (requestCount < coldestRequestCount) {
      coldestKey = key;
      coldestRequestCount = requestCount;
    }
  }
  if (coldestKey) pending.delete(coldestKey);
};

const observationKey = (observation: TableQueryObservationWindow): string => {
  const snapshot = observation.snapshot();
  return [
    snapshot.tableId,
    observation.shape().queryKind(),
    snapshot.shapeHash,
    snapshot.windowStart.toISOString(),
  ].join(':');
};

const mergePublishedEvidence = (
  currentSnapshot: TableQueryObservationWindowSnapshot,
  nextSnapshot: TableQueryObservationWindowSnapshot
) => {
  if (!currentSnapshot.shape.publishedQuery) return undefined;

  const latestPlan =
    (nextSnapshot.publishedQueryPlanObservedAtMs ?? -1) >=
    (currentSnapshot.publishedQueryPlanObservedAtMs ?? -1)
      ? nextSnapshot
      : currentSnapshot;
  let coverageSamples = currentSnapshot.publishedQueryCoverageSamples;
  if (nextSnapshot.publishedQueryCoverageSamples) {
    for (const coverage of ['covered', 'uncovered'] as const) {
      const sample = nextSnapshot.publishedQueryCoverageSamples[coverage];
      if (sample && sample.observedAtMs >= (coverageSamples?.[coverage]?.observedAtMs ?? -1)) {
        coverageSamples = { ...coverageSamples, [coverage]: sample };
      }
    }
  }
  return {
    publishedQueryPlan: latestPlan.publishedQueryPlan,
    publishedQueryPlanObservedAtMs: latestPlan.publishedQueryPlanObservedAtMs,
    publishedQueryCoverageSamples: coverageSamples,
  };
};

const mergeObservations = (
  current: TableQueryObservationWindow,
  next: TableQueryObservationWindow
): TableQueryObservationWindow => {
  const currentSnapshot = current.snapshot();
  const nextSnapshot = next.snapshot();
  const totalDbDurationMs =
    currentSnapshot.totalDbDurationMs == null && nextSnapshot.totalDbDurationMs == null
      ? undefined
      : (currentSnapshot.totalDbDurationMs ?? 0) + (nextSnapshot.totalDbDurationMs ?? 0);
  const maxDbDurationMs =
    currentSnapshot.maxDbDurationMs == null && nextSnapshot.maxDbDurationMs == null
      ? undefined
      : Math.max(currentSnapshot.maxDbDurationMs ?? 0, nextSnapshot.maxDbDurationMs ?? 0);

  return TableQueryObservationWindow.create({
    spaceId: nextSnapshot.spaceId ?? currentSnapshot.spaceId,
    baseId: currentSnapshot.baseId,
    tableId: currentSnapshot.tableId,
    windowStart: currentSnapshot.windowStart,
    windowSizeSeconds: currentSnapshot.windowSizeSeconds,
    shapeHash: currentSnapshot.shapeHash,
    shape: current.shape(),
    requestCount: currentSnapshot.requestCount + nextSnapshot.requestCount,
    slowCount: currentSnapshot.slowCount + nextSnapshot.slowCount,
    timeoutCount: currentSnapshot.timeoutCount + nextSnapshot.timeoutCount,
    dbErrorCount: currentSnapshot.dbErrorCount + nextSnapshot.dbErrorCount,
    totalDurationMs: currentSnapshot.totalDurationMs + nextSnapshot.totalDurationMs,
    maxDurationMs: Math.max(currentSnapshot.maxDurationMs, nextSnapshot.maxDurationMs),
    totalDbDurationMs,
    maxDbDurationMs,
    sqlDiagnostics: nextSnapshot.sqlDiagnostics?.length
      ? nextSnapshot.sqlDiagnostics
      : currentSnapshot.sqlDiagnostics,
    ...mergePublishedEvidence(currentSnapshot, nextSnapshot),
  })._unsafeUnwrap();
};

const positiveInteger = (name: string, value: number): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
};
