import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import type { IExecutionContext } from './ExecutionContext';
import type { LegacyEventDispatchReport } from './LegacyEventDispatcher';
import type { IUnitOfWorkOptions } from './UnitOfWork';

export type NonEmptyDomainEvents = readonly [IDomainEvent, ...ReadonlyArray<IDomainEvent>];

export type DomainWriteTable = Readonly<{
  id(): { toString(): string };
}>;

export type DomainWriteExtras = Readonly<{
  tables?: ReadonlyArray<DomainWriteTable>;
}>;

export type DomainWriteDecision<T> =
  | Readonly<{
      kind: 'changed';
      value: T;
      events: NonEmptyDomainEvents;
      tables?: ReadonlyArray<DomainWriteTable>;
    }>
  | Readonly<{
      kind: 'unchanged';
      value: T;
    }>;

export type DomainWriteDirectDelivery = Readonly<{
  awaited: LegacyEventDispatchReport;
  background: Readonly<{
    scheduledTargets: number;
    failedToScheduleTargets: number;
  }>;
}>;

export type DomainWriteCommitted<T> = Readonly<{
  status: 'committed';
  value: T;
  events: ReadonlyArray<IDomainEvent>;
  committed: true;
  directDelivery: DomainWriteDirectDelivery;
}>;

export type DomainWriteDeferred<T> = Readonly<{
  status: 'deferred';
  value: T;
  events: ReadonlyArray<IDomainEvent>;
  committed?: never;
  directDelivery?: never;
}>;

export type DomainWriteCommit<T> = DomainWriteCommitted<T> | DomainWriteDeferred<T>;

export type DomainBatchOptions = Readonly<
  Pick<IUnitOfWorkOptions, 'scope' | 'isolationLevel' | 'onRetryExhausted'>
>;

/** Public event metadata; deliberately not an IDomainEvent or a replayable snapshot. */
export type DomainEventSummary = Readonly<{ name: string; occurredAt: string }>;

export type DomainWriteStreamCommit<T> = Omit<DomainWriteCommitted<T>, 'events'> &
  Readonly<{
    events: ReadonlyArray<DomainEventSummary>;
    /** Data committed, but delivery was withheld because finalization failed. */
    finalizationError?: DomainError;
  }>;

export interface IDomainWriteEventWriter {
  append(
    events: ReadonlyArray<IDomainEvent>,
    tables?: ReadonlyArray<DomainWriteTable>
  ): Promise<Result<void, DomainError>>;
}

export interface DomainWriteStreamOptions extends IUnitOfWorkOptions {
  /** Off unless set: an import cannot read its source twice. `work` runs again from its start. */
  retry?: boolean;
  /**
   * Returns once the data is committed, like `execute`, and delivers to background handlers from a
   * task of its own. Otherwise they are awaited too.
   */
  deliverInBackground?: boolean;
  /** Runs without a transaction after data commit and before any direct event delivery. */
  finalizeAfterCommit?(context: IExecutionContext): Promise<Result<void, DomainError>>;
}

export interface IDomainWriteTransaction {
  executeStream<T>(
    context: IExecutionContext,
    work: (
      transactionContext: IExecutionContext,
      events: IDomainWriteEventWriter
    ) => Promise<Result<T, DomainError>>,
    options?: DomainWriteStreamOptions
  ): Promise<Result<DomainWriteStreamCommit<T>, DomainError>>;

  execute<T>(
    context: IExecutionContext,
    work: (
      transactionContext: IExecutionContext
    ) => Promise<Result<DomainWriteDecision<T>, DomainError>>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<DomainWriteCommit<T>, DomainError>>;

  withBatchTransaction<T>(
    context: IExecutionContext,
    work: (batchContext: IExecutionContext) => Promise<Result<T, DomainError>>,
    options?: DomainBatchOptions
  ): Promise<Result<T, DomainError>>;

  /**
   * Runs `work` inside a savepoint of the active data transaction.
   *
   * A failed `work` is rolled back to the savepoint so the caller can keep using
   * the transaction afterwards (PostgreSQL aborts the whole transaction after an
   * error, which would turn every later statement into 25P02). Callers must not
   * use this to swallow arbitrary failures: only errors the caller deliberately
   * recovers from belong here.
   */
  savepoint<T>(
    context: IExecutionContext,
    work: (context: IExecutionContext) => Promise<Result<T, DomainError>>
  ): Promise<Result<T, DomainError>>;
}

export const domainWrite = {
  changed<T>(
    value: T,
    events: NonEmptyDomainEvents,
    extras?: DomainWriteExtras
  ): DomainWriteDecision<T> {
    return { kind: 'changed', value, events, tables: extras?.tables };
  },
  unchanged<T>(value: T): DomainWriteDecision<T> {
    return { kind: 'unchanged', value };
  },
  fromEvents<T>(
    value: T,
    events: ReadonlyArray<IDomainEvent>,
    extras?: DomainWriteExtras
  ): DomainWriteDecision<T> {
    if (events.length === 0) {
      return domainWrite.unchanged(value);
    }
    return domainWrite.changed(value, events as NonEmptyDomainEvents, extras);
  },
};
