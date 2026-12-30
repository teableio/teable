import { defaultFormulaSourceBudgetLimits } from '@teable/formula';
import type { TableI18nKey } from '@teable/i18n-keys';
import { err, type Result } from 'neverthrow';
import { v7 as uuidV7 } from 'uuid';

import type { ActorId } from '../domain/shared/ActorId';
import type { IDomainContext, IDomainContextConfig } from '../domain/shared/DomainContext';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { RecordInitiator } from '../domain/shared/RecordInitiator';
import type { TableDataSafetyLimitConfig } from '../domain/shared/TableDataSafetyLimits';
import type { FormulaSourceBudget } from '../domain/table/fields/types/FormulaExpression';
import type { DomainWriteTable } from './DomainWriteTransaction';
import type { ITracer } from './Tracer';

export interface IUnitOfWorkTransactionSavepointHandle {
  commit(): void;
  rollback(): Promise<void> | void;
}

export interface IUnitOfWorkTransaction {
  readonly kind: 'unitOfWorkTransaction';
  readonly scope?: UnitOfWorkScope;
  readonly pending?: boolean;
  readonly committed?: boolean;
  readonly rolledBack?: boolean;
  afterCommit?(handler: UnitOfWorkAfterCommitHandler): void;
  /** A savepoint can roll back while the outer transaction still commits. */
  afterRollback?(handler: (scope?: 'savepoint') => Promise<void> | void): void;
  beginSavepoint?(): IUnitOfWorkTransactionSavepointHandle;
}

export type SameTxHistoryRowBudget = {
  remaining: number;
};

export type SameTxProjectionContext = Readonly<{
  eventId: string;
  tables: ReadonlyMap<string, { id(): { toString(): string } }>;
  previousTables?: ReadonlyMap<string, { id(): { toString(): string } }>;
  historyRowBudget?: SameTxHistoryRowBudget;
}>;

export type UnitOfWorkAfterCommitHandler = () => Promise<void> | void;
export type UnitOfWorkScope = 'meta' | 'data';

export interface IDomainBatchSavepointHandle {
  readonly rollbackReason?: DomainError;
  commit(): void;
  rollback(): void;
}

export interface IDomainBatchTransactionScope {
  readonly scope: UnitOfWorkScope;
  readonly ownerTransaction: IUnitOfWorkTransaction;
  readonly rollbackReason?: DomainError;
  markRollbackOnly(reason: DomainError): void;
  enqueueAfterCommit(task: UnitOfWorkAfterCommitHandler): void;
  beginSavepoint?(): IDomainBatchSavepointHandle;
}

export const isReusableBatchTransactionScope = (
  batchTransaction: IDomainBatchTransactionScope | undefined
): batchTransaction is IDomainBatchTransactionScope => {
  if (!batchTransaction) {
    return false;
  }
  const owner = batchTransaction.ownerTransaction;
  if (owner.pending !== undefined) {
    return owner.pending;
  }
  return !owner.committed && !owner.rolledBack;
};

export const createCrossDatabaseBatchError = (
  batchScope: UnitOfWorkScope,
  requestedScope: UnitOfWorkScope
): DomainError =>
  domainError.invariant({
    code: 'batch.cross_database_not_atomic',
    message: `Batch transaction on ${batchScope} database cannot atomically include ${requestedScope} database operations`,
  });

export const getBatchRollbackError = (context: IExecutionContext): DomainError | undefined =>
  isReusableBatchTransactionScope(context.batchTransaction)
    ? context.batchTransaction.rollbackReason
    : undefined;

export const failBatchResultIfActive = <T>(
  context: IExecutionContext,
  result: Result<T, DomainError>
): Result<T, DomainError> => {
  if (!isReusableBatchTransactionScope(context.batchTransaction)) {
    return result;
  }
  if (result.isErr()) {
    context.batchTransaction.markRollbackOnly(result.error);
    return result;
  }
  if (context.batchTransaction.rollbackReason) {
    return err(context.batchTransaction.rollbackReason);
  }
  return result;
};
export type ExecutionContextBackgroundTask = () => Promise<void> | void;
export type ExecutionContextBackgroundTaskScheduler = (
  task: ExecutionContextBackgroundTask
) => void;

export type IExecutionContextTransactions = Partial<
  Record<UnitOfWorkScope, IUnitOfWorkTransaction>
>;

/**
 * The logical operation a write belongs to. Only an entry point starts one, with
 * startOperationAttribution(); everything downstream carries it unchanged.
 */
export type IOperationAttribution = Readonly<{
  /** UUIDv7 minted together with occurredAt; audit reads its embedded time. */
  operationId: string;
  occurredAt: string;
  action?: string;
  source?: string;
  /** Bounded host provenance carried unchanged across durable delivery. */
  attributes?: Readonly<Record<string, string | boolean>>;
}>;

/** RFC 9562 UUIDv7: the first 48 bits are the Unix epoch milliseconds of `at`. */
export const generateUuidV7 = (at: Date): string => uuidV7({ msecs: at.getTime() });

export const startOperationAttribution = (
  input: Omit<IOperationAttribution, 'operationId' | 'occurredAt'> = {}
): IOperationAttribution => {
  const at = new Date();
  return { ...input, operationId: generateUuidV7(at), occurredAt: at.toISOString() };
};

export interface IExecutionContext {
  actorId: ActorId;
  /** The business initiator, independent from the technical executor in actorId. */
  initiator?: RecordInitiator;
  /** Only host-authorized field names may appear in a delete conflict. */
  visibleDeletionReferenceNames?: (
    fields: ReadonlyArray<{ id: string; tableId: string; name: string }>
  ) => Promise<string[]>;
  operationAttribution: IOperationAttribution;
  abortSignal?: AbortSignal;
  transaction?: IUnitOfWorkTransaction;
  transactions?: IExecutionContextTransactions;
  batchTransaction?: IDomainBatchTransactionScope;
  tracer?: ITracer;
  requestId?: string;
  /** Ownership of the ordered trash action, issued by the table's data database. */
  recordTrashAction?: Readonly<{
    tableId: string;
    id: string;
    token: string;
    sequence: string;
    schema?: string;
    authorizeWrite?: () => Promise<Result<void, DomainError>>;
  }>;
  windowId?: string;
  scheduleBackgroundTask?: ExecutionContextBackgroundTaskScheduler;
  /** Request-local warning accumulator for authorized rich User paste cells. */
  sharedUserPasteSkippedIds?: Set<string>;
  undoRedo?: {
    mode: 'undo' | 'redo' | 'normal';
    operationId?: string;
    /** Filled from DELETE RETURNING for this deletion, including a replayed deletion. */
    deletedFieldReferences?: Map<string, string[]>;
    saveFieldInverse?: () => Promise<Result<void, DomainError>>;
  };
  /** Saved readers to revalidate when recreating fields from trash or undo. */
  fieldReferenceRestore?: {
    tableId: string;
    fieldIds: ReadonlySet<string>;
    dependentFieldIds: ReadonlyArray<string>;
  };
  sameTxProjection?: SameTxProjectionContext;
  /** Available only while the current commit's direct projection delivery is executing. */
  getCommittedTable?: (tableId: string) => DomainWriteTable | undefined;
  config?: {
    formulaSourceBudget?: FormulaSourceBudget;
    /** Read callers holding an external lock must disable provisioning waits. */
    tableProvisionWaitMs?: number;
    tableLimits?: TableDataSafetyLimitConfig;
    /** @deprecated Use `tableLimits.fieldOptions.maxSelectChoices`. */
    selectFieldOptions?: IDomainContextConfig['selectFieldOptions'];
    /** @deprecated Use `tableLimits.tableSchema.maxFieldsPerTable`. */
    tableFields?: IDomainContextConfig['tableFields'];
    /**
     * Host policy for typecast/paste choice creation.
     * `false` rejects writes that would add a choice. Unset means allowed.
     */
    allowSelectOptionAutoCreate?: boolean;
    /** An update may retain users already stored in the same cell without looking them up. */
    retainStoredUsersOnUpdate?: boolean;
  };
  $t?: (key: TableI18nKey, options?: Record<string, unknown>) => string;
}

export const isUndoRedoReplay = (context: Pick<IExecutionContext, 'undoRedo'>): boolean =>
  context.undoRedo?.mode === 'undo' || context.undoRedo?.mode === 'redo';

export const getUnitOfWorkTransaction = (
  context: IExecutionContext | undefined,
  scope: UnitOfWorkScope = 'data'
): IUnitOfWorkTransaction | undefined => {
  const scopedTransaction = context?.transactions?.[scope];
  if (scopedTransaction) {
    return scopedTransaction;
  }

  const activeTransaction = context?.transaction;
  if (!activeTransaction) {
    return undefined;
  }

  if (!activeTransaction.scope || activeTransaction.scope === scope) {
    return activeTransaction;
  }

  return undefined;
};

export const bindUnitOfWorkTransaction = (
  context: IExecutionContext,
  transaction: IUnitOfWorkTransaction
): IExecutionContext => {
  const scope = transaction.scope;
  return {
    ...context,
    transaction,
    transactions: scope
      ? {
          ...context.transactions,
          [scope]: transaction,
        }
      : context.transactions,
  };
};

export const activateUnitOfWorkScope = (
  context: IExecutionContext,
  scope: UnitOfWorkScope
): IExecutionContext => {
  const transaction = getUnitOfWorkTransaction(context, scope);
  if (!transaction) {
    return context;
  }

  return {
    ...context,
    transaction,
    transactions: transaction.scope
      ? {
          ...context.transactions,
          [transaction.scope]: transaction,
        }
      : context.transactions,
  };
};

export const getExecutionContextTranslator = (
  context?: Pick<IExecutionContext, '$t'>
): ((key: string, options?: Record<string, unknown>) => string) | undefined => {
  if (!context?.$t) {
    return undefined;
  }

  return (key: string, options?: Record<string, unknown>) =>
    context.$t?.(key as TableI18nKey, options) ?? key;
};

export const scheduleExecutionContextBackgroundTask = (
  context: IExecutionContext,
  task: ExecutionContextBackgroundTask
): void => {
  if (context.scheduleBackgroundTask) {
    context.scheduleBackgroundTask(task);
    return;
  }

  const timeout = (
    globalThis as {
      setTimeout?: (handler: () => void, timeout: number) => unknown;
    }
  ).setTimeout;
  if (typeof timeout === 'function') {
    const handle = timeout(() => void task(), 0) as { unref?: () => void } | undefined;
    handle?.unref?.();
    return;
  }

  const immediate = (globalThis as { setImmediate?: (handler: () => void) => unknown })
    .setImmediate;
  if (typeof immediate === 'function') {
    const handle = immediate(() => void task()) as { unref?: () => void } | undefined;
    handle?.unref?.();
    return;
  }

  const scheduler = (globalThis as { queueMicrotask?: (task: () => void) => void }).queueMicrotask;
  if (typeof scheduler === 'function') {
    scheduler(() => void task());
    return;
  }

  void task();
};

/** Commands admit new sources even before a DI-backed command bus is available. */
export const getFormulaSourceBudget = (context?: IExecutionContext): FormulaSourceBudget =>
  context?.config?.formulaSourceBudget ?? { ...defaultFormulaSourceBudgetLimits, policyVersion: 1 };

export const getDomainContext = (context?: IExecutionContext): IDomainContext | undefined => {
  const tableLimits = context?.config?.tableLimits;
  const selectFieldOptions = context?.config?.selectFieldOptions;
  const tableFields = context?.config?.tableFields;
  const formulaSourceBudget = context?.config?.formulaSourceBudget;
  if (!context?.$t && !tableLimits && !selectFieldOptions && !tableFields && !formulaSourceBudget) {
    return undefined;
  }

  const translate = getExecutionContextTranslator(context);

  return {
    t: translate,
    config:
      tableLimits || selectFieldOptions || tableFields || formulaSourceBudget
        ? {
            ...(formulaSourceBudget ? { formulaSourceBudget } : {}),
            ...(tableLimits ? { tableLimits } : {}),
            ...(selectFieldOptions ? { selectFieldOptions } : {}),
            ...(tableFields ? { tableFields } : {}),
          }
        : undefined,
  };
};

export const registerAfterCommit = (
  context: IExecutionContext,
  handler: UnitOfWorkAfterCommitHandler
): boolean => {
  if (!context.transaction?.afterCommit) {
    return false;
  }

  context.transaction.afterCommit(handler);
  return true;
};

export const registerAfterRollback = (
  context: IExecutionContext,
  handler: UnitOfWorkAfterCommitHandler
): boolean => {
  if (!context.transaction?.afterRollback) {
    return false;
  }

  context.transaction.afterRollback(handler);
  return true;
};

export const withoutTransaction = (context: IExecutionContext): IExecutionContext => {
  const nextContext: IExecutionContext = { ...context };
  delete nextContext.transaction;
  delete nextContext.transactions;
  delete nextContext.batchTransaction;
  return nextContext;
};
