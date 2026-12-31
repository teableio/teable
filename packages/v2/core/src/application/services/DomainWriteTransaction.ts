import { err, ok, type Result } from 'neverthrow';

import type { BaseId } from '../../domain/base/BaseId';
import type { DomainError } from '../../domain/shared/DomainError';
import { domainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { generateUuid } from '../../domain/shared/IdGenerator';
import { RecordsBatchCreated } from '../../domain/table/events/RecordsBatchCreated';
import type { TableId } from '../../domain/table/TableId';
import type {
  DomainBatchOptions,
  DomainEventSummary,
  DomainWriteStreamCommit,
  DomainWriteStreamOptions,
  IDomainWriteEventWriter,
  DomainWriteCommit,
  DomainWriteDecision,
  DomainWriteDirectDelivery,
  IDomainWriteTransaction,
  DomainWriteTable,
} from '../../ports/DomainWriteTransaction';
import type {
  IDurableSubscriptionCatalog,
  IDurableSubscriptionCatalogSnapshot,
  ProjectionEventRoutingDecision,
} from '../../ports/DurableSubscriptionCatalog';
import {
  getUnitOfWorkTransaction,
  isReusableBatchTransactionScope,
  scheduleExecutionContextBackgroundTask,
  type ExecutionContextBackgroundTask,
  type IExecutionContext,
  withoutTransaction,
} from '../../ports/ExecutionContext';
import type { IImportEventSpool, IImportEventSpoolFactory } from '../../ports/ImportEventSpool';
import type {
  ILegacyEventDispatcher,
  LegacyEventDispatch,
  LegacyEventDispatchReport,
} from '../../ports/LegacyEventDispatcher';
import type { ILogger } from '../../ports/Logger';
import type { BackgroundTaskTracker } from '../../ports/memory/BackgroundTaskTracker';
import type {
  EncodedProjectionMessage,
  IProjectionMessageCodecRegistry,
} from '../../ports/ProjectionMessage';
import type { ISameTxProjectionDispatcher } from '../../ports/SameTxProjectionDispatcher';
import type {
  ITransactionalProjectionMessageJournal,
  ProjectionMessageDraft,
  StoredProjectionMessageContext,
} from '../../ports/TransactionalProjectionMessageJournal';
import type { IUnitOfWork, IUnitOfWorkOptions } from '../../ports/UnitOfWork';
import {
  resolveBatchExecutionScope,
  runWithBatchSavepoint,
  runWithBatchTransaction,
} from './batchTransactionOrchestration';
import { uncataloguedLegacyDirectTargets } from './compileDurableSubscriptionCatalog';
import { recordDispatchedSameTxEvent, wasSameTxEventDispatched } from './dispatchSameTxEvents';
import { ImportRecordBatchTotals } from './ImportRecordBatchTotals';

export type ProjectionMessageIdGenerator = (kind: 'batch' | 'event') => string;

type PlannedWrite = Readonly<{
  messages: ReadonlyArray<ProjectionMessageDraft>;
  awaitDirectDeliveries: ReadonlyArray<LegacyEventDispatch>;
  backgroundDirectDeliveries: ReadonlyArray<LegacyEventDispatch>;
  sameTxEvents: ReadonlyArray<{
    event: IDomainEvent;
    eventId: string;
    targets: ProjectionEventRoutingDecision['sameTxTargets'];
  }>;
}>;

type TransactionCommit<T> = Readonly<{
  value: T;
  events: ReadonlyArray<IDomainEvent>;
  plan: PlannedWrite;
  tables?: ReadonlyMap<string, DomainWriteTable>;
}>;

/** What one attempt of a streamed write has collected. A retry starts over with a new one. */
type CollectedStream = {
  readonly spool: IImportEventSpool;
  readonly recordTotals: ImportRecordBatchTotals;
  readonly tables: Map<string, DomainWriteTable>;
  readonly summaries: DomainEventSummary[];
  awaitTargetCount: number;
  backgroundTargetCount: number;
  commitRequested: boolean;
};

/** A committed stream whose background handlers have not heard of it yet. */
type WaitingDelivery = Readonly<{
  operationId: string;
  byteLength: number;
  /** Tells them and disposes of the spool. A second call waits for the first one. */
  deliver: () => Promise<void>;
}>;

const emptyStream = (spool: IImportEventSpool): CollectedStream => ({
  spool,
  recordTotals: new ImportRecordBatchTotals(),
  tables: new Map(),
  summaries: [],
  awaitTargetCount: 0,
  backgroundTargetCount: 0,
  commitRequested: false,
});

const emptyPlan = (): PlannedWrite => ({
  messages: [],
  awaitDirectDeliveries: [],
  backgroundDirectDeliveries: [],
  sameTxEvents: [],
});

const emptyLegacyDispatchReport = (): LegacyEventDispatchReport => ({
  attemptedTargets: 0,
  failedTargets: 0,
  failureCodes: [],
});

const countTargets = (deliveries: ReadonlyArray<LegacyEventDispatch>): number =>
  deliveries.reduce((total, delivery) => total + delivery.targets.length, 0);

export class DomainWriteTransaction implements IDomainWriteTransaction {
  /** In the order of their commits. */
  private readonly waitingDeliveries = new Set<WaitingDelivery>();

  constructor(
    private readonly unitOfWork: IUnitOfWork,
    private readonly codecRegistry: IProjectionMessageCodecRegistry,
    private readonly subscriptionCatalog: IDurableSubscriptionCatalog,
    private readonly journal: ITransactionalProjectionMessageJournal,
    private readonly legacyDispatcher: ILegacyEventDispatcher,
    private readonly sameTxDispatcher: ISameTxProjectionDispatcher,
    private readonly logger: ILogger,
    private readonly backgroundTasks: BackgroundTaskTracker,
    private readonly generateId: ProjectionMessageIdGenerator = () => generateUuid(),
    private readonly publishedEventLog?: {
      recordPublished?(events: ReadonlyArray<IDomainEvent>): void;
    },
    private readonly importEventSpoolFactory?: IImportEventSpoolFactory
  ) {}

  async withBatchTransaction<T>(
    context: IExecutionContext,
    work: (batchContext: IExecutionContext) => Promise<Result<T, DomainError>>,
    options: DomainBatchOptions = {}
  ): Promise<Result<T, DomainError>> {
    return runWithBatchTransaction({
      unitOfWork: this.unitOfWork,
      context,
      scope: options.scope ?? 'data',
      isolationLevel: options.isolationLevel,
      onRetryExhausted: options.onRetryExhausted,
      work,
      logger: this.logger,
    });
  }

  async execute<T>(
    context: IExecutionContext,
    work: (
      transactionContext: IExecutionContext
    ) => Promise<Result<DomainWriteDecision<T>, DomainError>>,
    options: IUnitOfWorkOptions = {}
  ): Promise<Result<DomainWriteCommit<T>, DomainError>> {
    context = this.freezeContext(context);
    const scope = options.scope ?? 'data';
    const scopeResolution = resolveBatchExecutionScope(context, scope);
    if (scopeResolution.kind === 'error') {
      return err(scopeResolution.error);
    }

    const catalogResult = this.subscriptionCatalog.snapshot(context);
    if (catalogResult.isErr()) {
      if (scopeResolution.kind === 'inBatch') {
        scopeResolution.batchTransaction.markRollbackOnly(catalogResult.error);
      }
      return err(catalogResult.error);
    }
    const catalog = catalogResult.value;

    const runInTransaction = async (
      transactionContext: IExecutionContext
    ): Promise<Result<TransactionCommit<T>, DomainError>> => {
      const transaction = getUnitOfWorkTransaction(transactionContext, scope);
      if (!transaction) {
        return err(
          domainError.infrastructure({
            code: 'domain_event.transaction_required',
            message: `Domain write requires an active ${scope} transaction`,
          })
        );
      }

      const decisionResult = await work(transactionContext);
      if (decisionResult.isErr()) {
        return err(decisionResult.error);
      }
      const decision = decisionResult.value;
      if (decision.kind === 'unchanged') {
        return ok({
          value: decision.value,
          events: [] as ReadonlyArray<IDomainEvent>,
          plan: emptyPlan(),
        });
      }

      const planResult = this.planWrite(transactionContext, decision.events, catalog, scope);
      if (planResult.isErr()) {
        return err(planResult.error);
      }
      const plan = planResult.value;
      const tables = new Map(
        (decision.tables ?? []).map((table) => [table.id().toString(), table])
      );
      const historyRowBudget = { remaining: 200 };

      for (const sameTx of plan.sameTxEvents) {
        if (wasSameTxEventDispatched(transactionContext, sameTx.event)) {
          continue;
        }
        const sameTxResult = await this.sameTxDispatcher.dispatch(
          {
            ...transactionContext,
            sameTxProjection: { eventId: sameTx.eventId, tables, historyRowBudget },
          },
          sameTx.event,
          sameTx.targets
        );
        if (sameTxResult.isErr()) {
          return err(sameTxResult.error);
        }
        recordDispatchedSameTxEvent(transactionContext, sameTx.event);
      }

      if (plan.messages.length > 0) {
        const appendResult = await this.journal.append(transactionContext, plan.messages);
        if (appendResult.isErr()) {
          return err(appendResult.error);
        }
      }

      return ok({ value: decision.value, events: [...decision.events], plan, tables });
    };

    let transactionResult: Result<TransactionCommit<T>, DomainError>;
    if (scopeResolution.kind === 'inBatch') {
      try {
        transactionResult = await runInTransaction(context);
      } catch (error) {
        scopeResolution.batchTransaction.markRollbackOnly(domainError.fromUnknown(error));
        throw error;
      }
    } else {
      transactionResult = await this.unitOfWork.withTransaction<TransactionCommit<T>>(
        context,
        runInTransaction,
        {
          ...options,
          scope,
        }
      );
    }
    if (transactionResult.isErr()) {
      if (scopeResolution.kind === 'inBatch') {
        scopeResolution.batchTransaction.markRollbackOnly(transactionResult.error);
      }
      return err(transactionResult.error);
    }

    const committed = transactionResult.value;
    const dispatchContext = this.backgroundTasks.context(withoutTransaction(context));

    if (scopeResolution.kind === 'inBatch') {
      if (
        committed.events.length > 0 ||
        committed.plan.awaitDirectDeliveries.length > 0 ||
        committed.plan.backgroundDirectDeliveries.length > 0
      ) {
        scopeResolution.batchTransaction.enqueueAfterCommit(async () => {
          await this.deliverPostCommit(dispatchContext, committed);
        });
      }
      return ok({
        status: 'deferred',
        value: committed.value,
        events: committed.events,
      });
    }

    const directDelivery = await this.deliverPostCommit(dispatchContext, committed);
    return ok({
      status: 'committed',
      value: committed.value,
      events: committed.events,
      committed: true,
      directDelivery,
    });
  }

  private async deliverPostCommit<T>(
    dispatchContext: IExecutionContext,
    committed: TransactionCommit<T>
  ): Promise<DomainWriteDirectDelivery> {
    this.publishedEventLog?.recordPublished?.(committed.events);
    const awaited =
      committed.plan.awaitDirectDeliveries.length > 0
        ? await this.dispatchLegacyWithTablesSafely(
            dispatchContext,
            committed.plan.awaitDirectDeliveries,
            committed.tables
          )
        : emptyLegacyDispatchReport();
    const backgroundTargetCount = countTargets(committed.plan.backgroundDirectDeliveries);
    let scheduledTargets = 0;
    let failedToScheduleTargets = 0;
    if (backgroundTargetCount > 0) {
      try {
        scheduleExecutionContextBackgroundTask(dispatchContext, async () => {
          await this.dispatchLegacyWithTablesSafely(
            dispatchContext,
            committed.plan.backgroundDirectDeliveries,
            committed.tables
          );
        });
        scheduledTargets = backgroundTargetCount;
      } catch (error) {
        failedToScheduleTargets = backgroundTargetCount;
        this.logger.error('domain_event:legacy_background_schedule_failed', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
          targetCount: backgroundTargetCount,
          committed: true,
        });
      }
    }

    return {
      awaited,
      background: { scheduledTargets, failedToScheduleTargets },
    };
  }

  async savepoint<T>(
    context: IExecutionContext,
    work: (context: IExecutionContext) => Promise<Result<T, DomainError>>
  ): Promise<Result<T, DomainError>> {
    if (!getUnitOfWorkTransaction(context, 'data')) {
      return err(
        domainError.infrastructure({
          code: 'domain_event.transaction_required',
          message: 'Domain write savepoint requires an active data transaction',
        })
      );
    }

    if (!this.unitOfWork.savepoint) {
      return err(
        domainError.infrastructure({
          code: 'domain_write.savepoint_unsupported',
          message: 'The unit of work does not support savepoints',
        })
      );
    }

    return runWithBatchSavepoint(context, () => this.unitOfWork.savepoint!(context, work));
  }

  async executeStream<T>(
    context: IExecutionContext,
    work: (
      context: IExecutionContext,
      events: IDomainWriteEventWriter
    ) => Promise<Result<T, DomainError>>,
    options: DomainWriteStreamOptions = { scope: 'data' }
  ): Promise<Result<DomainWriteStreamCommit<T>, DomainError>> {
    context = this.freezeContext(context);
    const scope = options.scope ?? 'data';
    if (isReusableBatchTransactionScope(context.batchTransaction)) {
      const streamUnsupported = domainError.infrastructure({
        code: 'domain_event.transaction_owner_required',
        message: `DomainWriteTransaction must own the top-level ${scope} transaction`,
      });
      context.batchTransaction.markRollbackOnly(streamUnsupported);
      return err(streamUnsupported);
    }
    if (getUnitOfWorkTransaction(context, scope)) {
      return err(
        domainError.infrastructure({
          code: 'domain_event.transaction_owner_required',
          message: `DomainWriteTransaction must own the top-level ${scope} transaction`,
        })
      );
    }
    const spoolFactory = this.importEventSpoolFactory;
    if (!spoolFactory) {
      return err(
        domainError.infrastructure({
          code: 'import.event_spool_required',
          message: 'Streaming imports require an external event snapshot spool',
        })
      );
    }
    const catalogResult = this.subscriptionCatalog.snapshot(context);
    if (catalogResult.isErr()) return err(catalogResult.error);
    const catalog = catalogResult.value;
    await this.deliverOverLimit(
      context.operationAttribution.operationId,
      spoolFactory.waitingByteLimit
    );
    const spoolResult = await spoolFactory.create();
    if (spoolResult.isErr()) return err(spoolResult.error);
    let stream = emptyStream(spoolResult.value);
    let attempts = 0;
    let isDeliveredLater = false;
    try {
      const transactionResult = await this.unitOfWork.withTransaction<T>(
        context,
        async (transactionContext) => {
          if (attempts++ > 0) {
            const nextSpool = await spoolFactory.create();
            if (nextSpool.isErr()) return err(nextSpool.error);
            await this.disposeSpool(stream.spool);
            stream = emptyStream(nextSpool.value);
          }
          const { spool, recordTotals, summaries, tables: tableMap } = stream;
          if (!getUnitOfWorkTransaction(transactionContext, scope)) {
            return err(
              domainError.infrastructure({
                code: 'domain_event.transaction_required',
                message: `Domain write requires an active ${scope} transaction`,
              })
            );
          }
          const batchId = this.generateId('batch');
          let ordinal = 0;
          const writer: IDomainWriteEventWriter = {
            append: async (events, tables) => {
              if (events.length === 0) return ok(undefined);
              const stored = await spool.append(events);
              if (stored.isErr()) return err(stored.error);
              recordTotals.observe(events);
              for (const table of tables ?? []) tableMap.set(table.id().toString(), table);
              return ok(undefined);
            },
          };
          const result = await work(transactionContext, writer);
          if (result.isErr()) return err(result.error);

          // The source is complete, so even a one-shot stream now has exact totals.
          // Keep projections and journal writes in this transaction, replaying one batch
          // at a time instead of holding every record until the final count is known.
          for await (const batchResult of spool.read()) {
            if (batchResult.isErr()) return err(batchResult.error);
            const events = batchResult.value.map((event) => recordTotals.finalize(event));
            const planResult = this.planWrite(transactionContext, events, catalog, scope, {
              batchId,
              ordinal,
            });
            if (planResult.isErr()) return err(planResult.error);
            const plan = planResult.value;
            for (const sameTx of plan.sameTxEvents) {
              const projected = await this.sameTxDispatcher.dispatch(
                {
                  ...transactionContext,
                  sameTxProjection: { eventId: sameTx.eventId, tables: tableMap },
                },
                sameTx.event,
                sameTx.targets
              );
              if (projected.isErr()) return err(projected.error);
            }
            if (plan.messages.length > 0) {
              const appended = await this.journal.append(transactionContext, plan.messages);
              if (appended.isErr()) return err(appended.error);
            }
            stream.awaitTargetCount += countTargets(plan.awaitDirectDeliveries);
            stream.backgroundTargetCount += countTargets(plan.backgroundDirectDeliveries);
            ordinal += events.length;
            for (const event of events) {
              summaries.push({
                name: event.name.toString(),
                occurredAt: event.occurredAt.toDate().toISOString(),
              });
            }
          }
          stream.commitRequested = true;
          return result;
        },
        { scope, retry: options.retry ?? false }
      );
      if (transactionResult.isErr()) {
        if (!stream.commitRequested) return err(transactionResult.error);
        // The callback succeeded, but the driver did not acknowledge its commit.
        // The caller must preserve the table until it can establish the outcome.
        const cause = transactionResult.error;
        return err(
          domainError.infrastructure({
            code: 'import.commit_outcome_unknown',
            message: cause.message,
            details: { ...cause.details, commitOutcome: 'unknown' },
            cause,
          })
        );
      }

      let finalizationError: DomainError | undefined;
      if (options.finalizeAfterCommit) {
        try {
          const finalized = await options.finalizeAfterCommit(withoutTransaction(context));
          if (finalized.isErr()) finalizationError = finalized.error;
        } catch (error) {
          finalizationError = domainError.fromUnknown(error, {
            code: 'import.finalization_failed',
          });
        }
      }
      if (finalizationError) {
        const committedError = domainError.infrastructure({
          code: finalizationError.code,
          message: finalizationError.message,
          tags: finalizationError.tags,
          details: { ...finalizationError.details, committed: true },
          cause: finalizationError,
        });
        this.logger.error('domain_event:import_finalization_failed', {
          errorCode: committedError.code,
          committed: true,
        });
        return ok({
          status: 'committed',
          value: transactionResult.value,
          events: stream.summaries,
          committed: true,
          finalizationError: committedError,
          directDelivery: {
            awaited: {
              attemptedTargets: stream.awaitTargetCount,
              failedTargets: stream.awaitTargetCount,
              failureCodes: stream.awaitTargetCount > 0 ? [committedError.code] : [],
            },
            background: {
              scheduledTargets: 0,
              failedToScheduleTargets: stream.backgroundTargetCount,
            },
          },
        });
      }

      let directDelivery: DomainWriteDirectDelivery;
      if (options.deliverInBackground) {
        const { awaited } = await this.replayStream(context, stream, catalog, ['await']);
        isDeliveredLater = this.scheduleStreamReplay(context, stream, catalog);
        const targetCount = stream.backgroundTargetCount;
        directDelivery = {
          awaited,
          background: {
            scheduledTargets: isDeliveredLater ? targetCount : 0,
            failedToScheduleTargets: isDeliveredLater ? 0 : targetCount,
          },
        };
      } else {
        // Match execute's ordering: finish all awaited targets before background targets.
        directDelivery = await this.replayStream(context, stream, catalog, ['await', 'background']);
      }
      return ok({
        status: 'committed',
        value: transactionResult.value,
        events: stream.summaries,
        committed: true,
        directDelivery,
      });
    } catch (error) {
      return err(domainError.fromUnknown(error, { code: 'import.event_transaction_failed' }));
    } finally {
      if (!isDeliveredLater) await this.disposeSpool(stream.spool);
    }
  }

  /** Whether a background task has taken over the spool, to dispose of it when it is done. */
  private scheduleStreamReplay(
    context: IExecutionContext,
    stream: CollectedStream,
    catalog: IDurableSubscriptionCatalogSnapshot
  ): boolean {
    if (stream.backgroundTargetCount === 0) return false;
    let delivered: Promise<void> | undefined;
    const deliverNow = async () => {
      try {
        await this.replayStream(context, stream, catalog, ['background']);
      } finally {
        await this.disposeSpool(stream.spool);
        this.waitingDeliveries.delete(delivery);
      }
    };
    const delivery: WaitingDelivery = {
      operationId: context.operationAttribution.operationId,
      byteLength: stream.spool.byteLength,
      deliver: () => (delivered ??= deliverNow()),
    };
    this.waitingDeliveries.add(delivery);
    try {
      scheduleExecutionContextBackgroundTask(
        this.backgroundTasks.context(withoutTransaction(context)),
        delivery.deliver
      );
      return true;
    } catch (error) {
      this.waitingDeliveries.delete(delivery);
      this.logger.error('domain_event:legacy_background_schedule_failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
        targetCount: stream.backgroundTargetCount,
        committed: true,
      });
      return false;
    }
  }

  /**
   * An undo of many columns commits one stream after another, while their handlers may be slower,
   * or left to a host that calls them only after its response. So that not all of the streams pile
   * up, the operation waits past a limit, and delivers itself what no task has begun with.
   */
  private async deliverOverLimit(operationId: string, limit: number): Promise<void> {
    for (;;) {
      const waiting = [...this.waitingDeliveries].filter(
        (delivery) => delivery.operationId === operationId
      );
      const byteLength = waiting.reduce((total, delivery) => total + delivery.byteLength, 0);
      if (!waiting[0] || byteLength <= limit) return;
      await waiting[0].deliver();
    }
  }

  /** The private spool is replayable, so no pass retains earlier event payloads. */
  private async replayStream(
    context: IExecutionContext,
    stream: CollectedStream,
    catalog: IDurableSubscriptionCatalogSnapshot,
    modes: ReadonlyArray<'await' | 'background'>
  ): Promise<DomainWriteDirectDelivery> {
    const { awaitTargetCount, backgroundTargetCount } = stream;
    const awaited = { attemptedTargets: 0, failedTargets: 0, failureCodes: [] as string[] };
    let scheduledTargets = 0;
    const tasks: ExecutionContextBackgroundTask[] = [];
    const dispatchContext: IExecutionContext = {
      ...withoutTransaction(context),
      // Consumers may schedule automation/task work again. Own and drain those closures
      // before advancing the disk iterator; forwarding to the request queue retains all rows.
      scheduleBackgroundTask: (task) => {
        tasks.push(task);
      },
    };
    let replayError: DomainError | undefined;
    try {
      replay: for (const mode of modes) {
        if ((mode === 'await' ? awaitTargetCount : backgroundTargetCount) === 0) continue;
        for await (const batchResult of stream.spool.read()) {
          if (batchResult.isErr()) {
            replayError = batchResult.error;
            break replay;
          }
          for (const storedEvent of batchResult.value) {
            const event = stream.recordTotals.finalize(storedEvent);
            const routingResult = catalog.resolve(event);
            if (routingResult.isErr()) {
              replayError = routingResult.error;
              break replay;
            }
            const routing = routingResult.value;
            const targets =
              routing.directTargets.length ||
              routing.sameTxTargets.length ||
              routing.durableTargets.length
                ? routing.directTargets
                : uncataloguedLegacyDirectTargets(event);
            const modeTargets = targets.filter((target) => target.dispatchMode === mode);
            if (modeTargets.length === 0) continue;
            const report = await this.dispatchLegacyWithTablesSafely(
              dispatchContext,
              [{ event, targets: modeTargets }],
              stream.tables
            );
            if (mode === 'await') {
              awaited.attemptedTargets += report.attemptedTargets;
              awaited.failedTargets += report.failedTargets;
              for (const code of report.failureCodes) {
                if (!awaited.failureCodes.includes(code)) awaited.failureCodes.push(code);
              }
            } else {
              scheduledTargets += modeTargets.length;
            }
            while (tasks.length > 0) {
              const task = tasks.shift()!;
              try {
                await task();
              } catch (error) {
                this.logger.error('domain_event:legacy_background_task_failed', {
                  errorType: error instanceof Error ? error.name : 'UnknownError',
                  committed: true,
                });
              }
            }
          }
        }
      }
    } catch (error) {
      replayError = domainError.fromUnknown(error, { code: 'import.event_replay_failed' });
    }
    if (replayError) {
      // The data transaction has already committed. Never turn a delivery failure into a
      // failed import (which would invite a duplicate retry or delete the imported table).
      awaited.failedTargets += awaitTargetCount - awaited.attemptedTargets;
      awaited.attemptedTargets = awaitTargetCount;
      awaited.failureCodes.push('import.event_replay_failed');
      this.logger.error('domain_event:import_event_replay_failed', {
        errorCode: replayError.code,
        committed: true,
      });
    }
    return {
      awaited,
      background: {
        scheduledTargets,
        failedToScheduleTargets: backgroundTargetCount - scheduledTargets,
      },
    };
  }

  private async disposeSpool(spool: IImportEventSpool): Promise<void> {
    try {
      await spool.dispose();
    } catch (error) {
      this.logger.error('domain_event:import_event_spool_cleanup_failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }

  private planWrite(
    context: IExecutionContext,
    events: ReadonlyArray<IDomainEvent>,
    catalog: IDurableSubscriptionCatalogSnapshot,
    transactionScope: 'data' | 'meta',
    streamBatch?: Readonly<{ batchId: string; ordinal: number }>
  ): Result<PlannedWrite, DomainError> {
    const messages: ProjectionMessageDraft[] = [];
    const awaitDirectDeliveries: LegacyEventDispatch[] = [];
    const backgroundDirectDeliveries: LegacyEventDispatch[] = [];
    const sameTxEvents: Array<{
      event: IDomainEvent;
      eventId: string;
      targets: ProjectionEventRoutingDecision['sameTxTargets'];
    }> = [];
    const batchId = streamBatch?.batchId ?? this.generateId('batch');

    for (let batchOrdinal = 0; batchOrdinal < events.length; batchOrdinal += 1) {
      const event = events[batchOrdinal]!;
      const eventId = this.generateId('event');
      const routingResult = catalog.resolve(event);
      if (routingResult.isErr()) {
        return err(routingResult.error);
      }
      const routing = routingResult.value;
      const routingValidation = validateRouting(routing);
      if (routingValidation.isErr()) {
        return err(routingValidation.error);
      }

      if (routing.sameTxTargets.length > 0) {
        sameTxEvents.push({ event, eventId, targets: routing.sameTxTargets });
      }
      const cataloguedDirectTargets = routing.directTargets;
      const directTargets =
        cataloguedDirectTargets.length > 0 ||
        routing.sameTxTargets.length > 0 ||
        routing.durableTargets.length > 0
          ? cataloguedDirectTargets
          : uncataloguedLegacyDirectTargets(event);
      if (directTargets.length > 0) {
        const awaitTargets = directTargets.filter((target) => target.dispatchMode === 'await');
        const backgroundTargets = directTargets.filter(
          (target) => target.dispatchMode === 'background'
        );
        if (awaitTargets.length > 0) {
          awaitDirectDeliveries.push({ event, targets: awaitTargets });
        }
        if (backgroundTargets.length > 0) {
          backgroundDirectDeliveries.push({ event, targets: backgroundTargets });
        }
      }

      if (routing.durableTargets.length === 0) {
        continue;
      }

      const encodedResult = this.codecRegistry.encode(event);
      if (encodedResult.isErr()) {
        return err(encodedResult.error);
      }
      const encoded = encodedResult.value;
      const encodedValidation = validateEncodedMessage(encoded, routing, transactionScope);
      if (encodedValidation.isErr()) {
        return err(encodedValidation.error);
      }

      messages.push({
        eventId,
        producerEventName: encoded.producerEventName,
        messageName: encoded.messageName,
        schemaVersion: encoded.schemaVersion,
        payload: encoded.payload,
        route: encoded.route,
        context: snapshotContext(context),
        occurredAt: event.occurredAt.toDate(),
        batchId,
        batchOrdinal: batchOrdinal + (streamBatch?.ordinal ?? 0),
        catalogGeneration: catalog.generation,
        requiredConsumers: routing.durableTargets,
        mode: routing.durableMode,
      });
    }

    return ok({
      messages,
      awaitDirectDeliveries,
      backgroundDirectDeliveries,
      sameTxEvents,
    });
  }

  private freezeContext(context: IExecutionContext): IExecutionContext {
    return {
      ...context,
      // A nested write must not inherit a previous commit's projection snapshot.
      getCommittedTable: undefined,
      ...(context.initiator ? { initiator: Object.freeze({ ...context.initiator }) } : {}),
      operationAttribution: Object.freeze({ ...context.operationAttribution }),
    };
  }

  private async dispatchLegacyWithTablesSafely(
    context: IExecutionContext,
    deliveries: ReadonlyArray<LegacyEventDispatch>,
    tables?: ReadonlyMap<string, DomainWriteTable>
  ): Promise<LegacyEventDispatchReport> {
    let activeTables = tables;
    const deliveryContext: IExecutionContext = {
      ...context,
      getCommittedTable: (tableId) => activeTables?.get(tableId),
    };
    try {
      return await this.dispatchLegacySafely(deliveryContext, deliveries);
    } finally {
      activeTables = undefined;
    }
  }

  private async dispatchLegacySafely(
    context: IExecutionContext,
    deliveries: ReadonlyArray<LegacyEventDispatch>
  ): Promise<LegacyEventDispatchReport> {
    try {
      return await this.legacyDispatcher.dispatch(context, deliveries);
    } catch (error) {
      const targetCount = countTargets(deliveries);
      this.logger.error('domain_event:legacy_dispatch_failed', {
        errorType: error instanceof Error ? error.name : 'UnknownError',
        eventCount: deliveries.length,
        targetCount,
        committed: true,
      });
      return {
        attemptedTargets: targetCount,
        failedTargets: targetCount,
        failureCodes: ['legacy_dispatch.unexpected'],
      };
    }
  }
}

const snapshotContext = (context: IExecutionContext): StoredProjectionMessageContext => ({
  actorId: context.actorId.toString(),
  ...(context.initiator ? { initiator: { ...context.initiator } } : {}),
  operationAttribution: { ...context.operationAttribution },
  ...(context.requestId ? { requestId: context.requestId } : {}),
  ...(context.windowId ? { windowId: context.windowId } : {}),
  ...(context.undoRedo?.mode ? { undoRedoMode: context.undoRedo.mode } : {}),
});

export interface RecordCreateOperationSummary {
  readonly baseId: BaseId;
  readonly tableId: TableId;
  readonly recordCount: number;
  readonly recordIds: ReadonlyArray<string>;
  readonly source?: RecordsBatchCreated['source'];
}

/** Durable operation evidence for physical copies that do not emit full record events. */
export const createRecordCreateOperationProjectionDraft = (
  context: IExecutionContext,
  summary: RecordCreateOperationSummary,
  catalog: IDurableSubscriptionCatalogSnapshot
): Result<ProjectionMessageDraft | undefined, DomainError> => {
  if (!Number.isSafeInteger(summary.recordCount) || summary.recordCount < 0) {
    return err(
      domainError.invariant({
        code: 'record.operation_count_invalid',
        message: 'Invalid inserted record count',
      })
    );
  }
  if (summary.recordCount === 0) return ok(undefined);
  const records = summary.recordIds.slice(0, 200).map((recordId) => ({ recordId, fields: [] }));
  const event = RecordsBatchCreated.create({
    baseId: summary.baseId,
    tableId: summary.tableId,
    records,
    source: summary.source,
  });
  const routing = catalog.resolve(event);
  if (routing.isErr()) return err(routing.error);
  const valid = validateRouting(routing.value);
  if (valid.isErr()) return err(valid.error);
  if (routing.value.durableTargets.length === 0) return ok(undefined);
  if (routing.value.messageName !== 'table.records.batch-created.v1') {
    return err(
      domainError.invariant({
        code: 'projection_message.message_name_mismatch',
        message: 'Record creation summary requires the registered record creation codec',
      })
    );
  }
  return ok({
    eventId: generateUuid(),
    producerEventName: event.name.toString(),
    messageName: routing.value.messageName,
    schemaVersion: 1,
    payload: {
      baseId: summary.baseId.toString(),
      tableId: summary.tableId.toString(),
      records,
      recordCount: summary.recordCount,
      source: event.source,
    },
    route: {
      transactionScope: 'data',
      baseId: summary.baseId.toString(),
      tableId: summary.tableId.toString(),
    },
    context: snapshotContext(context),
    occurredAt: event.occurredAt.toDate(),
    batchId: generateUuid(),
    batchOrdinal: 0,
    catalogGeneration: catalog.generation,
    requiredConsumers: routing.value.durableTargets,
    mode: routing.value.durableMode,
  });
};

const validateRouting = (routing: ProjectionEventRoutingDecision): Result<void, DomainError> => {
  const ids = new Set<string>();
  for (const target of [
    ...routing.sameTxTargets,
    ...routing.durableTargets,
    ...routing.directTargets,
  ]) {
    if (ids.has(target.consumerId)) {
      return err(
        domainError.invariant({
          code: 'projection_message.subscription_catalog_invalid',
          message: `Consumer ${target.consumerId} is classified more than once for ${routing.messageName}`,
        })
      );
    }
    ids.add(target.consumerId);
  }
  return ok(undefined);
};

const validateEncodedMessage = (
  encoded: EncodedProjectionMessage,
  routing: ProjectionEventRoutingDecision,
  transactionScope: 'data' | 'meta'
): Result<void, DomainError> => {
  if (encoded.messageName !== routing.messageName) {
    return err(
      domainError.invariant({
        code: 'projection_message.codec_not_registered',
        message: `Encoded message ${encoded.messageName} does not match catalog ${routing.messageName}`,
      })
    );
  }
  if (encoded.route.transactionScope !== transactionScope) {
    return err(
      domainError.infrastructure({
        code: 'domain_event.transaction_scope_mismatch',
        message: `Encoded route scope ${encoded.route.transactionScope} does not match ${transactionScope}`,
      })
    );
  }
  return ok(undefined);
};
