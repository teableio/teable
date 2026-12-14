import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  PostgresQueryCancelledError,
  runWithPostgresQueryCancellation,
} from '@teable/v2-adapter-db-postgres-pg';
import {
  createComputedOutboxWakeup,
  v2RecordRepositoryPostgresTokens,
  type ComputationTransactionOutcome,
  type ComputedTaskExecutionCancellation,
  type ComputedTaskSettlementObservation,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
  type OutboxTaskClaimEligibility,
} from '@teable/v2-adapter-table-repository-postgres';
import { v2CoreTokens, type DomainError, type ISpan, type ITracer } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { Result } from 'neverthrow';

import {
  DataDbBaseNotFoundError,
  DataDbBindingNotReadyError,
} from '../../../global/data-db-client-manager.service';
import { DataDbHealthService } from '../../space/data-db-health.service';
import { V2ContainerService } from '../v2-container.service';
import { OpenTelemetryTracer } from '../v2-tracer.adapter';
import {
  ComputedOutboxBaseAdmissionService,
  type ComputedOutboxBaseAdmissionPermit,
} from './computed-outbox-base-admission.service';

import { ComputedOutboxTriggerMetrics } from './computed-outbox-trigger.metrics';
import {
  isJobAlreadyExistsError,
  isUnhealthyByodbSentinel,
  nextUnhealthyByodbDefer,
} from './computed-outbox-unhealthy-backoff';
import { IComputedOutboxWakeupAppPublisher } from './computed-outbox-wakeup.publisher';
import type { ComputedOutboxWakeupWire } from './computed-outbox-wakeup.wire';
import { COMPUTED_OUTBOX_WAKEUP_PUBLISHER } from './constants';

const createComputedTaskExecutionCancellation = (
  signal: AbortSignal
): ComputedTaskExecutionCancellation => ({
  signal,
  async runTransaction<T>(
    work: () => Promise<Result<T, DomainError>>
  ): Promise<ComputationTransactionOutcome<T>> {
    try {
      return {
        status: 'completed',
        result: await runWithPostgresQueryCancellation(signal, work),
      };
    } catch (error) {
      if (error instanceof PostgresQueryCancelledError) return { status: 'cancelled', error };
      throw error;
    }
  },
});

/** Handler-local tracer for wake-up spans + W3C carrier restore (no container needed). */
const wakeupTracer = new OpenTelemetryTracer('computed-outbox-wakeup');

export type ComputedOutboxWakeupHandlerOutcome = {
  status: 'processed' | 'noop' | 'deferred' | 'parked';
};

/** Retry a transient claim miss after a short delay. */
const TRANSIENT_DEFER_DELAY_MS = 100;
/** Five consecutive empty eligible claims reach a 1.6s retry interval. */
const MAX_ELIGIBLE_CLAIM_MISSES = 5;
/** Conservative retry for blockers without a deterministic release time. */
const BLOCKED_DEFER_DELAY_MS = 30_000;
// Gated dependent repairs are rejected by the precheck before a writer permit,
// so a short poll is cheaper than the 30s blocked delay while their source
// chain drains; the wakeup itself consumes no writer capacity.
const DEPENDENT_GATE_DEFER_DELAY_MS = 5_000;
/** Bounded stable spread keeps a hot base from retrying every rejected wake-up in lockstep. */
const ADMISSION_DEFER_MIN_MS = 500;
const ADMISSION_DEFER_SPREAD_MS = 1001;

const createDeferredWakeupId = (taskId: string, availableAt: Date, bucketMs?: number): string =>
  `cuwd-${taskId}-${
    bucketMs ? Math.floor(availableAt.getTime() / bucketMs) : availableAt.getTime()
  }`;

const stableAdmissionDeferDelayMs = (baseId: string, taskId: string): number => {
  let hash = 2166136261;
  for (const char of `${baseId}:${taskId}`) {
    hash ^= char.charCodeAt(0); // NOSONAR typescript:S7758 -- the hash is defined over UTF-16 code units; switching to code points would change persisted/compared values
    hash = Math.imul(hash, 16777619);
  }
  return ADMISSION_DEFER_MIN_MS + ((hash >>> 0) % ADMISSION_DEFER_SPREAD_MS);
};

const describeUnknownError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(error);
};

/** Worker errors surface as Error instances or DomainError-shaped plain objects. */
const isLedgerReadOnlyError = (error: unknown): boolean =>
  /in a read-only transaction/i.test(describeUnknownError(error));

const isIndefinitelyPaused = (eligibility: OutboxTaskClaimEligibility): boolean =>
  eligibility.status === 'deferred' &&
  eligibility.reason === 'paused' &&
  eligibility.retryAt === null;

const resolveRelayDueBeforeMs = (wakeup: ComputedOutboxWakeupWire): number | undefined =>
  wakeup.relayDueBeforeMs ??
  (wakeup.eligibleClaimMisses ? Date.parse(wakeup.availableAt) : undefined);

const resolveDeferredWakeup = (
  taskId: string,
  currentWakeupId: string,
  eligibility: Exclude<OutboxTaskClaimEligibility, { status: 'terminal' }>,
  nowMs: number,
  eligibleClaimMisses: number
): { wakeupId: string; availableAt: Date } => {
  const transientRetryAt = new Date(nowMs + TRANSIENT_DEFER_DELAY_MS);
  let availableAt: Date;
  let bucketMs: number | undefined;

  if (eligibility.status === 'eligible') {
    // claimById can miss a row locked by a transaction that commits immediately afterwards.
    const delayMs = TRANSIENT_DEFER_DELAY_MS * 2 ** Math.max(0, eligibleClaimMisses - 1);
    availableAt = new Date(nowMs + delayMs);
    bucketMs = TRANSIENT_DEFER_DELAY_MS;
  } else {
    const { reason, retryAt } = eligibility;
    switch (reason) {
      case 'concurrency': {
        // retryAt is the processing lease expiry, not the expected blocker completion time.
        // Keep a short initial safety retry (100ms) for a freshly blocked sibling, then
        // back off already-deferred retries (`cuwd-${taskId}-...`) to 500ms so long
        // downstream chains do not spin Redis/DB wakeups every 100ms.
        const delayMs = currentWakeupId.startsWith(`cuwd-${taskId}-`)
          ? ADMISSION_DEFER_MIN_MS
          : TRANSIENT_DEFER_DELAY_MS;
        availableAt = new Date(nowMs + delayMs);
        bucketMs = delayMs;
        break;
      }
      case 'not_due':
        // releaseForRetry already chose the safe retry instant (250ms for computed lock misses).
        // Do not inflate it to the old generic two-second claim-race delay.
        availableAt = retryAt && retryAt.getTime() > nowMs ? retryAt : transientRetryAt;
        break;
      case 'active_lease':
        availableAt = new Date(
          Math.max(transientRetryAt.getTime(), retryAt?.getTime() ?? Number.NEGATIVE_INFINITY)
        );
        break;
      case 'paused':
        availableAt = retryAt ?? new Date(nowMs + BLOCKED_DEFER_DELAY_MS);
        break;
      case 'dependent_gate':
        availableAt = new Date(nowMs + DEPENDENT_GATE_DEFER_DELAY_MS);
        break;
    }
  }

  const baseWakeupId = createDeferredWakeupId(taskId, availableAt, bucketMs);
  if (currentWakeupId === baseWakeupId || currentWakeupId.startsWith(`${baseWakeupId}-r`)) {
    availableAt = new Date(Math.max(availableAt.getTime(), nowMs + TRANSIENT_DEFER_DELAY_MS));
    return {
      availableAt,
      wakeupId: `${baseWakeupId}-r${Math.floor(availableAt.getTime() / TRANSIENT_DEFER_DELAY_MS)}`,
    };
  }
  return {
    availableAt,
    wakeupId: baseWakeupId,
  };
};

@Injectable()
export class ComputedOutboxWakeupHandler {
  private readonly logger = new Logger(ComputedOutboxWakeupHandler.name);
  private readonly recordTaskSettlement = (observation: ComputedTaskSettlementObservation) =>
    this.metrics.recordTaskSettlement(observation);

  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly metrics: ComputedOutboxTriggerMetrics,
    @Inject(COMPUTED_OUTBOX_WAKEUP_PUBLISHER)
    private readonly wakeupPublisher: IComputedOutboxWakeupAppPublisher,
    private readonly baseAdmission: ComputedOutboxBaseAdmissionService,
    @Optional() private readonly dataDbHealth?: DataDbHealthService
  ) {}

  async handle(wakeup: ComputedOutboxWakeupWire): Promise<ComputedOutboxWakeupHandlerOutcome> {
    const relayDueBeforeMs = resolveRelayDueBeforeMs(wakeup);
    return this.wakeupPublisher.runAsConsumer(
      () => this.handleAsConsumer(wakeup),
      relayDueBeforeMs == null ? undefined : { baseId: wakeup.baseId, relayDueBeforeMs }
    );
  }

  private async handleAsConsumer(
    wakeup: ComputedOutboxWakeupWire
  ): Promise<ComputedOutboxWakeupHandlerOutcome> {
    const carrier =
      wakeup.traceparent != null
        ? {
            traceparent: wakeup.traceparent,
            ...(wakeup.tracestate ? { tracestate: wakeup.tracestate } : {}),
          }
        : undefined;

    const run = () => this.handleWithSpans(wakeup);
    if (carrier) {
      return wakeupTracer.runWithPropagationCarrier(carrier, run);
    }
    return run();
  }

  private async handleWithSpans(
    wakeup: ComputedOutboxWakeupWire
  ): Promise<ComputedOutboxWakeupHandlerOutcome> {
    const startedAt = performance.now();
    const availableAtMs = new Date(wakeup.availableAt).getTime();
    const emittedAtMs = new Date(wakeup.emittedAt).getTime();
    const nowMs = Date.now();
    const deliveryLagMs = Math.max(0, nowMs - availableAtMs);
    const enqueueToConsumeMs = Number.isFinite(emittedAtMs)
      ? Math.max(0, nowMs - emittedAtMs)
      : undefined;

    this.metrics.recordDeliveryLag(deliveryLagMs);

    const rootSpan = wakeupTracer.startSpan('teable.computed.outbox.wakeup.handle', {
      'outbox.taskId': wakeup.taskId,
      'outbox.baseId': wakeup.baseId,
      'outbox.wakeupId': wakeup.wakeupId,
      'outbox.wakeupCause': wakeup.cause,
      'outbox.hasTraceparent': Boolean(wakeup.traceparent),
      'outbox.deliveryLagMs': deliveryLagMs,
      ...(enqueueToConsumeMs != null ? { 'outbox.enqueueToConsumeMs': enqueueToConsumeMs } : {}),
    });

    const execute = async (): Promise<ComputedOutboxWakeupHandlerOutcome> => {
      const parked = await this.parkIfConnectionUnavailable(wakeup, startedAt, rootSpan);
      if (parked) return parked;

      let admittedOperationStarted = false;
      let admission;
      try {
        const admissionStartedAt = performance.now();
        admission = await this.baseAdmission.runWithPermit(wakeup.baseId, (permit) => {
          admittedOperationStarted = true;
          rootSpan.setAttribute(
            'outbox.admissionWaitMs',
            Math.round(performance.now() - admissionStartedAt)
          );
          rootSpan.setAttribute('outbox.admission', 'admitted');
          return this.handleAdmitted(wakeup, startedAt, permit, rootSpan);
        });
      } catch (error) {
        if (!admittedOperationStarted) {
          this.metrics.recordConsume('error');
          this.metrics.recordExecutionDuration(performance.now() - startedAt, 'error');
        }
        rootSpan.recordError(error instanceof Error ? error.message : String(error));
        throw error;
      }
      if (admission.admitted && admission.value) {
        const { status, outbox } = admission.value;
        const dueBeforeMs = resolveRelayDueBeforeMs(wakeup);
        if (outbox && dueBeforeMs != null) {
          await this.wakeNextPendingTask(outbox, wakeup.baseId, new Date(dueBeforeMs));
        }
        rootSpan.setAttribute('outbox.outcome', status);
        return { status };
      }

      return this.deferForBaseCapacity(wakeup, startedAt, rootSpan, !admission.admitted);
    };

    try {
      return await wakeupTracer.withSpan(rootSpan, execute);
    } finally {
      rootSpan.end();
    }
  }

  private async deferForBaseCapacity(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    rootSpan: ISpan,
    setBaseCapacityReason: boolean
  ): Promise<ComputedOutboxWakeupHandlerOutcome> {
    rootSpan.setAttribute('outbox.admission', 'deferred');
    const deferNowMs = Date.now();
    const deferDelayMs = stableAdmissionDeferDelayMs(wakeup.baseId, wakeup.taskId);
    const availableAt = new Date(deferNowMs + deferDelayMs);
    const baseWakeupId = `cuwd-admit-${wakeup.taskId}-${Math.floor(
      availableAt.getTime() / ADMISSION_DEFER_SPREAD_MS
    )}`;
    const wakeupId =
      wakeup.wakeupId === baseWakeupId || wakeup.wakeupId.startsWith(`${baseWakeupId}-r`)
        ? `${baseWakeupId}-r${Math.floor(deferNowMs / ADMISSION_DEFER_MIN_MS)}`
        : baseWakeupId;
    try {
      await this.wakeupPublisher.publish(
        createComputedOutboxWakeup({
          wakeupId,
          taskId: wakeup.taskId,
          baseId: wakeup.baseId,
          availableAt,
          cause: 'replay',
          eligibleClaimMisses: wakeup.eligibleClaimMisses,
          relayDueBeforeMs: wakeup.relayDueBeforeMs,
          ...(wakeup.traceparent ? { traceparent: wakeup.traceparent } : {}),
          ...(wakeup.tracestate ? { tracestate: wakeup.tracestate } : {}),
        })
      );
    } catch (error) {
      this.metrics.recordConsume('error');
      this.metrics.recordExecutionDuration(performance.now() - startedAt, 'error');
      rootSpan.recordError(error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.metrics.recordConsume('deferred');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'deferred');
    rootSpan.setAttribute('outbox.outcome', 'deferred');
    if (setBaseCapacityReason) rootSpan.setAttribute('outbox.deferReason', 'base_capacity');
    this.logger.debug('computed:outbox:wakeup_admission_deferred', {
      taskId: wakeup.taskId,
      baseId: wakeup.baseId,
      availableAt: availableAt.toISOString(),
    });
    return { status: 'deferred' };
  }

  private async wakeNextPendingTask(
    outbox: IComputedUpdateOutbox,
    baseId: string,
    dueBefore: Date
  ): Promise<void> {
    // Both permits have been released. The sibling re-enters normal admission and keeps
    // its original delayed locator as a safety net if the lookup or publication fails.
    try {
      const next = await outbox.getNextPendingWakeup(baseId, dueBefore);
      if (next.isErr()) throw next.error;
      if (next.value) await this.wakeupPublisher.publish(next.value);
    } catch (error) {
      this.logger.warn({
        msg: 'computed:outbox:successor_wakeup_failed',
        baseId,
        error: describeUnknownError(error),
      });
    }
  }

  private async handleAdmitted(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    permit: ComputedOutboxBaseAdmissionPermit,
    parentSpan: ISpan
  ): Promise<(ComputedOutboxWakeupHandlerOutcome & { outbox?: IComputedUpdateOutbox }) | null> {
    try {
      permit.assertActive();
      const container = await this.v2ContainerService.getContainerForBase(wakeup.baseId);
      const writer = this.v2ContainerService.getComputedWriter(container);
      if (writer.hasWaiters()) {
        parentSpan.setAttribute('outbox.deferReason', 'writer_pool_wait');
        return null;
      }

      // Inspect eligibility before claiming a cluster writer slot so terminal, paused,
      // not_due, or same-seed-table-blocked tasks do not consume writer capacity or open
      // doomed claim transactions.
      const precheckOutbox = container.resolve<IComputedUpdateOutbox>(
        v2RecordRepositoryPostgresTokens.computedUpdateOutbox
      );
      if (typeof precheckOutbox?.getTaskClaimEligibility === 'function') {
        const precheckResult = await precheckOutbox.getTaskClaimEligibility(wakeup.taskId);
        if (!precheckResult.isErr()) {
          permit.assertActive();
          const precheck = precheckResult.value;
          if (!precheck || precheck.status !== 'eligible') {
            return this.settleUnclaimedEligibility({
              wakeup,
              startedAt,
              permit,
              parentSpan,
              eligibility: precheck,
              precheck: true,
            });
          }
        }
      }

      const runWriterOperation = async (writerPermit: ComputedOutboxBaseAdmissionPermit) => {
        const combinedPermit = {
          signal: AbortSignal.any([permit.signal, writerPermit.signal]),
          assertActive: () => {
            permit.assertActive();
            writerPermit.assertActive();
          },
        };
        return this.handleWriterAdmitted(container, wakeup, startedAt, combinedPermit, parentSpan);
      };
      const admission =
        writer.maxConcurrency !== undefined
          ? await this.baseAdmission.runWithWriterPermit(
              wakeup.baseId,
              writer.key,
              runWriterOperation,
              writer.maxConcurrency
            )
          : await this.baseAdmission.runWithWriterPermit(
              wakeup.baseId,
              writer.key,
              runWriterOperation
            );
      if (admission.admitted) {
        return admission.value.status === 'processed'
          ? { ...admission.value, outbox: precheckOutbox }
          : admission.value;
      }
      parentSpan.setAttribute('outbox.deferReason', 'writer_capacity');
      return null;
    } catch (error) {
      return this.handleAdmittedFailure(error, wakeup, startedAt, parentSpan);
    }
  }

  private async handleWriterAdmitted(
    container: DependencyContainer,
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    permit: ComputedOutboxBaseAdmissionPermit,
    parentSpan: ISpan
  ): Promise<ComputedOutboxWakeupHandlerOutcome> {
    const worker = container.resolve<ComputedUpdateWorker>(
      v2RecordRepositoryPostgresTokens.computedUpdateWorker
    );
    const workerId = `computed-queue-${process.pid}`;
    const workerTracer = container.resolve<ITracer>(v2CoreTokens.tracer);
    const cancellation = createComputedTaskExecutionCancellation(permit.signal);
    permit.assertActive();

    const runTaskStartedAt = performance.now();
    let emptyClaim = false;
    const result = await worker.runTaskById({
      taskId: wakeup.taskId,
      workerId,
      tracer: workerTracer,
      yieldAfterTask: true,
      onEmptyClaim: () => {
        emptyClaim = true;
      },
      cancellation,
      recordTaskSettlement: this.recordTaskSettlement,
      // Healthy leases must not be stolen; claimById still reclaims expired processing.
      allowProcessingTakeover: false,
    });
    parentSpan.setAttribute(
      'outbox.runTaskByIdMs',
      Math.round(performance.now() - runTaskStartedAt)
    );
    if (result.isErr()) throw result.error;
    permit.assertActive();

    if (result.value) {
      // Each successor re-enters admission through its durable wakeup.
      this.metrics.recordConsume('processed');
      this.metrics.recordExecutionDuration(performance.now() - startedAt, 'processed');
      return { status: 'processed' };
    }

    parentSpan.setAttribute('outbox.taskClaimed', false);
    permit.assertActive();
    const outbox = container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const eligibilityResult = await outbox.getTaskClaimEligibility(wakeup.taskId);
    if (eligibilityResult.isErr()) throw eligibilityResult.error;
    permit.assertActive();

    return this.settleUnclaimedEligibility({
      wakeup,
      startedAt,
      permit,
      parentSpan,
      eligibility: eligibilityResult.value,
      emptyClaim,
    });
  }

  private async settleUnclaimedEligibility(params: {
    wakeup: ComputedOutboxWakeupWire;
    startedAt: number;
    permit: ComputedOutboxBaseAdmissionPermit;
    parentSpan: ISpan;
    eligibility: OutboxTaskClaimEligibility | null;
    precheck?: boolean;
    emptyClaim?: boolean;
  }): Promise<ComputedOutboxWakeupHandlerOutcome> {
    const { wakeup, startedAt, permit, parentSpan, eligibility, precheck } = params;
    if (!eligibility || eligibility.status === 'terminal') {
      this.metrics.recordConsume('noop');
      this.metrics.recordExecutionDuration(performance.now() - startedAt, 'noop');
      if (precheck) parentSpan.setAttribute('outbox.precheck', 'terminal');
      return { status: 'noop' };
    }

    if (isIndefinitelyPaused(eligibility)) {
      this.metrics.recordConsume('parked');
      this.metrics.recordExecutionDuration(performance.now() - startedAt, 'parked');
      if (precheck) parentSpan.setAttribute('outbox.precheck', 'paused');
      this.logger.debug('computed:outbox:wakeup_parked', {
        taskId: wakeup.taskId,
        baseId: wakeup.baseId,
        reason: 'paused',
      });
      return { status: 'parked' };
    }

    // Finite pauses use the explicit resume time. Other transient misses use a deterministic
    // time bucket so duplicate locators converge without swallowing the next retry cycle.
    const eligibleClaimMisses =
      eligibility.status === 'eligible' && params.emptyClaim
        ? Math.min((wakeup.eligibleClaimMisses ?? 0) + 1, MAX_ELIGIBLE_CLAIM_MISSES)
        : 0;
    const { availableAt, wakeupId } = resolveDeferredWakeup(
      wakeup.taskId,
      wakeup.wakeupId,
      eligibility,
      Date.now(),
      eligibleClaimMisses
    );
    permit.assertActive();
    await this.wakeupPublisher.publish(
      createComputedOutboxWakeup({
        wakeupId,
        taskId: wakeup.taskId,
        baseId: wakeup.baseId,
        availableAt,
        cause: 'replay',
        eligibleClaimMisses,
        relayDueBeforeMs: eligibleClaimMisses
          ? wakeup.relayDueBeforeMs
          : resolveRelayDueBeforeMs(wakeup),
        ...(wakeup.traceparent ? { traceparent: wakeup.traceparent } : {}),
        ...(wakeup.tracestate ? { tracestate: wakeup.tracestate } : {}),
      })
    );
    this.metrics.recordConsume('deferred');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'deferred');
    const reason = eligibility.status === 'deferred' ? eligibility.reason : eligibility.status;
    if (precheck) parentSpan.setAttribute('outbox.precheck', reason);
    parentSpan.setAttribute('outbox.deferReason', reason);
    if (eligibility.status === 'eligible') {
      parentSpan.setAttribute('outbox.eligibleClaimMisses', eligibleClaimMisses);
    }
    this.logger.debug('computed:outbox:wakeup_deferred', {
      taskId: wakeup.taskId,
      baseId: wakeup.baseId,
      eligibility: eligibility.status,
      reason: eligibility.status === 'deferred' ? eligibility.reason : undefined,
      availableAt: availableAt.toISOString(),
    });
    return { status: 'deferred' };
  }

  private async handleAdmittedFailure(
    error: unknown,
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    parentSpan: ISpan
  ): Promise<ComputedOutboxWakeupHandlerOutcome> {
    // Base deletion can outlive its Redis locators. Routing fails before the
    // ledger precheck, so acknowledge only an authoritative missing-base result.
    if (error instanceof DataDbBaseNotFoundError && error.baseId === wakeup.baseId) {
      this.metrics.recordConsume('noop');
      this.metrics.recordExecutionDuration(performance.now() - startedAt, 'noop');
      parentSpan.setAttribute('outbox.precheck', 'base_not_found');
      return { status: 'noop' };
    }
    if (error instanceof DataDbBindingNotReadyError) {
      const outcome = await this.deferBindingNotReady(wakeup, startedAt, parentSpan, error);
      if (outcome) return outcome;
    }
    if (isLedgerReadOnlyError(error)) {
      const outcome = await this.deferReadOnlyLedger(wakeup, startedAt, parentSpan, error);
      if (outcome) return outcome;
    }
    this.metrics.recordConsume('error');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'error');
    parentSpan.recordError(error instanceof Error ? error.message : String(error));
    throw error;
  }

  /**
   * Absorb a read-only-ledger failure into the per-base stepped wake-up.
   * Awaits the health report so sibling tasks in the same wave share
   * `healthChangedAt` and the same jobId. Returns null when the replacement
   * wake-up cannot be published, so the caller falls back to failing the
   * BullMQ job and the task is never silently dropped.
   */
  private async deferReadOnlyLedger(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    parentSpan: ReturnType<ITracer['startSpan']>,
    cause: unknown
  ): Promise<ComputedOutboxWakeupHandlerOutcome | null> {
    await this.dataDbHealth?.reportWriteFailure({
      baseId: wakeup.baseId,
      message: describeUnknownError(cause),
    });
    const snapshot = await this.dataDbHealth?.getHealthSnapshotForBase(wakeup.baseId);
    const availableAt = await this.publishUnhealthyBackoff(wakeup, snapshot?.changedAt ?? null);
    if (!availableAt) return null;
    this.metrics.recordConsume('deferred');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'deferred');
    parentSpan.setAttribute('outbox.outcome', 'deferred');
    parentSpan.setAttribute('outbox.deferReason', 'ledger_readonly');
    this.logger.warn('computed:outbox:ledger_readonly_deferred', {
      taskId: wakeup.taskId,
      baseId: wakeup.baseId,
      availableAt: availableAt.toISOString(),
      error: describeUnknownError(cause),
    });
    return { status: 'deferred' };
  }

  /**
   * Binding-not-ready is not a computed-task failure. Resolving the container
   * throws before the terminal-task precheck, so a throw here used to fail the
   * BullMQ job and the processor republished a 30s replay — filling Redis
   * failed history up to the retention cap with the same already-dead tasks.
   * Defer on the per-base unhealthy sentinel so deliveries converge until the
   * space's data-db binding is ready again.
   */
  private async deferBindingNotReady(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    parentSpan: ReturnType<ITracer['startSpan']>,
    cause: DataDbBindingNotReadyError
  ): Promise<ComputedOutboxWakeupHandlerOutcome | null> {
    const availableAt = await this.publishUnhealthyBackoff(wakeup, null);
    if (!availableAt) return null;
    this.metrics.recordConsume('deferred');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'deferred');
    parentSpan.setAttribute('outbox.outcome', 'deferred');
    parentSpan.setAttribute('outbox.deferReason', 'binding_not_ready');
    this.logger.warn('computed:outbox:binding_not_ready_deferred', {
      taskId: wakeup.taskId,
      baseId: wakeup.baseId,
      spaceId: cause.spaceId,
      availableAt: availableAt.toISOString(),
    });
    return { status: 'deferred' };
  }

  /**
   * Connection-level breaker: once health marks the base's database read-only
   * or unreachable, skip admission and the customer DB. One sentinel per base
   * carries the stepped backoff. A read_only sentinel live-probes so a quota
   * top-up resumes without waiting for the fleet sweep. Unreachable does not
   * dial the pooler — recovery is the sweep + recovered hook.
   */
  private async parkIfConnectionUnavailable(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    parentSpan: ReturnType<ITracer['startSpan']>
  ): Promise<ComputedOutboxWakeupHandlerOutcome | null> {
    if (!this.dataDbHealth) return null;
    const snapshot = await this.dataDbHealth.getHealthSnapshotForBase(wakeup.baseId);
    if (snapshot.state !== 'read_only' && snapshot.state !== 'unreachable') return null;

    if (
      isUnhealthyByodbSentinel(wakeup.wakeupId, wakeup.baseId) &&
      snapshot.state === 'read_only'
    ) {
      const probed = await this.dataDbHealth.probeAndRefreshForBase(wakeup.baseId);
      if (probed !== 'read_only' && probed !== 'unreachable' && probed !== 'untracked') {
        return null;
      }
    }

    return await this.deferForUnavailableConnection(
      wakeup,
      startedAt,
      parentSpan,
      snapshot.state,
      snapshot.changedAt
    );
  }

  /**
   * Breaker variant of the unhealthy defer: driven by cached health, so it
   * neither re-reports nor warns per task.
   */
  private async deferForUnavailableConnection(
    wakeup: ComputedOutboxWakeupWire,
    startedAt: number,
    parentSpan: ReturnType<ITracer['startSpan']>,
    health: 'read_only' | 'unreachable',
    changedAt: Date | null
  ): Promise<ComputedOutboxWakeupHandlerOutcome | null> {
    const availableAt = await this.publishUnhealthyBackoff(wakeup, changedAt);
    if (!availableAt) return null;
    this.metrics.recordConsume('deferred');
    this.metrics.recordExecutionDuration(performance.now() - startedAt, 'deferred');
    parentSpan.setAttribute('outbox.outcome', 'deferred');
    parentSpan.setAttribute('outbox.deferReason', `connection_${health}`);
    this.logger.debug('computed:outbox:connection_unavailable_parked', {
      taskId: wakeup.taskId,
      baseId: wakeup.baseId,
      health,
      availableAt: availableAt.toISOString(),
    });
    return { status: 'deferred' };
  }

  /**
   * Publish the next per-base unhealthy sentinel. Duplicate jobId means another
   * task already scheduled this step — treat as accepted so we do not fall
   * through onto the customer database.
   */
  private async publishUnhealthyBackoff(
    wakeup: ComputedOutboxWakeupWire,
    changedAt: Date | null
  ): Promise<Date | null> {
    const defer = nextUnhealthyByodbDefer(wakeup.baseId, changedAt, Date.now());
    try {
      await this.wakeupPublisher.publish(
        createComputedOutboxWakeup({
          wakeupId: defer.wakeupId,
          taskId: wakeup.taskId,
          baseId: wakeup.baseId,
          availableAt: defer.availableAt,
          cause: 'replay',
          ...(wakeup.traceparent ? { traceparent: wakeup.traceparent } : {}),
          ...(wakeup.tracestate ? { tracestate: wakeup.tracestate } : {}),
        })
      );
      return defer.availableAt;
    } catch (publishError) {
      if (isJobAlreadyExistsError(publishError)) return defer.availableAt;
      this.logger.warn('computed:outbox:ledger_readonly_defer_publish_failed', {
        taskId: wakeup.taskId,
        baseId: wakeup.baseId,
        errorType: publishError instanceof Error ? publishError.name : 'UnknownError',
      });
      return null;
    }
  }
}
