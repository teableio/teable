import { inject, injectable } from '@teable/v2-di';
import type { Result } from 'neverthrow';
import { err, ok, safeTry } from 'neverthrow';

import type { TableUpdateCommand } from '../../commands/TableUpdateCommand';
import type { BaseId } from '../../domain/base/BaseId';
import {
  domainError,
  isConflictError,
  isInvariantError,
  isNotFoundError,
  isValidationError,
  type DomainError,
} from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { flattenAndSpecs } from '../../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import { FieldOptionsAdded } from '../../domain/table/events/FieldOptionsAdded';
import { FieldUpdated } from '../../domain/table/events/FieldUpdated';
import { TableProvisionReady } from '../../domain/table/events/TableProvisionReady';
import { ViewColumnMetaUpdated } from '../../domain/table/events/ViewColumnMetaUpdated';
import { ViewCreated } from '../../domain/table/events/ViewCreated';
import { ViewDeleted } from '../../domain/table/events/ViewDeleted';
import { ViewDescriptionUpdated } from '../../domain/table/events/ViewDescriptionUpdated';
import { ViewFilterUpdated } from '../../domain/table/events/ViewFilterUpdated';
import { ViewGroupUpdated } from '../../domain/table/events/ViewGroupUpdated';
import { ViewLockedUpdated } from '../../domain/table/events/ViewLockedUpdated';
import { ViewOptionsUpdated } from '../../domain/table/events/ViewOptionsUpdated';
import { ViewOrderUpdated } from '../../domain/table/events/ViewOrderUpdated';
import { ViewRenamed } from '../../domain/table/events/ViewRenamed';
import { ViewShareDisabled } from '../../domain/table/events/ViewShareDisabled';
import { ViewShareEnabled } from '../../domain/table/events/ViewShareEnabled';
import { ViewShareIdRefreshed } from '../../domain/table/events/ViewShareIdRefreshed';
import { ViewShareMetaUpdated } from '../../domain/table/events/ViewShareMetaUpdated';
import { ViewSortUpdated } from '../../domain/table/events/ViewSortUpdated';
import {
  RemoveSymmetricLinkFieldSpec,
  UpdateLinkConfigSpec,
  UpdateLinkRelationshipSpec,
} from '../../domain/table/specs/field-updates';
import type { ITableSpecVisitor } from '../../domain/table/specs/ITableSpecVisitor';
import { TableAddFieldSpec } from '../../domain/table/specs/TableAddFieldSpec';
import { TableAddFieldsSpec } from '../../domain/table/specs/TableAddFieldsSpec';
import { TableAddViewSpec } from '../../domain/table/specs/TableAddViewSpec';
import { TableDuplicateFieldSpec } from '../../domain/table/specs/TableDuplicateFieldSpec';
import { TableRemoveFieldSpec } from '../../domain/table/specs/TableRemoveFieldSpec';
import { TableUpdateFieldConstraintsSpec } from '../../domain/table/specs/TableUpdateFieldConstraintsSpec';
import { TableUpdateFieldDbFieldNameSpec } from '../../domain/table/specs/TableUpdateFieldDbFieldNameSpec';
import { TableUpdateFieldTypeSpec } from '../../domain/table/specs/TableUpdateFieldTypeSpec';
import { viewIdsNeedingRowOrderStorage } from '../../domain/table/specs/viewRowOrderStorage';
import type { Table } from '../../domain/table/Table';
import { Table as TableAggregate } from '../../domain/table/Table';
import type { TableId } from '../../domain/table/TableId';
import type { TableUpdateResult } from '../../domain/table/TableMutator';
import type { View } from '../../domain/table/views/View';
import { ViewVersion } from '../../domain/table/views/ViewVersion';
import { NoopLogger } from '../../ports/defaults/NoopLogger';
import * as EventBusPort from '../../ports/EventBus';
import {
  activateUnitOfWorkScope,
  failBatchResultIfActive,
  getBatchRollbackError,
  getUnitOfWorkTransaction,
  registerAfterCommit,
  withoutTransaction,
  type IExecutionContext,
} from '../../ports/ExecutionContext';
import * as LoggerPort from '../../ports/Logger';
import type * as SameTxProjectionDispatcherPort from '../../ports/SameTxProjectionDispatcher';
import * as TableRepositoryPort from '../../ports/TableRepository';
import * as TableSchemaRepositoryPort from '../../ports/TableSchemaRepository';
import { v2CoreTokens } from '../../ports/tokens';
import * as UnitOfWorkPort from '../../ports/UnitOfWork';
import {
  dispatchSameTxEvents,
  hasSameTxTargets,
  publishEventsWithBatchDeferral,
} from './dispatchSameTxEvents';
import { NoopSameTxProjectionDispatcher } from './SameTxProjectionDispatcher';
import {
  beginTableSchemaOperation,
  completeTableSchemaOperation,
  failRecoverableTableSchemaOperation,
} from './TableSchemaOperationLifecycleService';
import {
  abortTableUpdateTransactionScope,
  enterTableUpdateTransactionScope,
  flushTableUpdateTransactionScope,
  recordLatestTableInTransactionScope,
} from './TableUpdateTransactionScope';

type TableUpdateMutate = (table: Table) => Result<TableUpdateResult, DomainError>;
type TableUpdateFlowHook = (
  context: IExecutionContext,
  table: Table,
  mutateSpec: ISpecification<Table, ITableSpecVisitor>,
  metadataOnly?: boolean
) => Promise<Result<TableUpdateFlowHookResult | ReadonlyArray<IDomainEvent>, DomainError>>;

type TableUpdateFlowHookResult = {
  events: ReadonlyArray<IDomainEvent>;
  table?: Table;
};

type TableUpdateTarget =
  | {
      table: Table;
    }
  | TableUpdateCommand
  | {
      baseId?: BaseId;
      tableId: TableId;
    };

type TableUpdateFlowOptions = {
  // Defers mutation events, not the provision-ready completion notification.
  publishEvents?: boolean;
  hooks?: TableUpdateFlowHooks;
  /** The prepare hook creates a reciprocal field before the host conversion. */
  reciprocalTable?: Table;
  /** Complete provision state before returning instead of using a parent transaction callback. */
  finalizeWithinTransaction?: boolean;
  /** Admission runs before mutation and any row-order/schema side effects. */
  beforeMutate?: (table: Table) => Promise<Result<void, DomainError>>;
  /** A durable marker for this update, rechecked on each metadata transaction attempt. */
  hasCommittedDataPhase?: (context: IExecutionContext) => Promise<Result<boolean, DomainError>>;
  /** Inherit the committed data phase of the enclosing update. */
  metadataOnly?: boolean;
};

type TableUpdateFlowHooks = {
  // These hooks are for command/application side effects only. Repository-owned
  // post-persist work must stay behind the repository method boundary and flow
  // back out as aggregate domain events on the returned table.
  prepare?: TableUpdateFlowHook;
  /**
   * Runs in the data transaction before the physical schema changes, so it still sees the
   * columns the update drops. A metadata-only attempt has no data phase and skips it.
   */
  beforeSchemaUpdate?: (context: IExecutionContext) => Promise<Result<void, DomainError>>;
  afterPersist?: TableUpdateFlowHook;
};

export type TableUpdateFlowResult = {
  table: Table;
  events: ReadonlyArray<IDomainEvent>;
  postPersistEvents: ReadonlyArray<IDomainEvent>;
};

const normalizeHookResult = (
  result: TableUpdateFlowHookResult | ReadonlyArray<IDomainEvent>
): TableUpdateFlowHookResult => {
  if ('events' in result) {
    return {
      events: result.events,
      table: result.table,
    };
  }
  return { events: result };
};

const shouldFailSchemaOperation = (error: DomainError): boolean => {
  return !isValidationError(error) && !isConflictError(error) && !isInvariantError(error);
};

const mayRequirePhysicalSchemaRepair = (
  mutateSpec: ISpecification<Table, ITableSpecVisitor>
): boolean =>
  flattenAndSpecs(mutateSpec).some((spec) => {
    if (
      spec instanceof TableAddFieldSpec ||
      spec instanceof TableAddFieldsSpec ||
      (spec instanceof TableAddViewSpec && spec.view().type().toString() === 'grid') ||
      spec instanceof TableDuplicateFieldSpec ||
      spec instanceof TableRemoveFieldSpec ||
      spec instanceof TableUpdateFieldDbFieldNameSpec ||
      spec instanceof TableUpdateFieldConstraintsSpec ||
      spec instanceof UpdateLinkRelationshipSpec ||
      spec instanceof RemoveSymmetricLinkFieldSpec
    ) {
      return true;
    }

    if (spec instanceof UpdateLinkConfigSpec) {
      return spec.isRelationshipChanging() || spec.isOneWayChanging();
    }

    return spec instanceof TableUpdateFieldTypeSpec && spec.isTypeConversion();
  });

@injectable()
// Application service: wraps transactional table updates, persistence, schema changes, and events.
// Mutations are provided by domain code; this class only orchestrates ports.
export class TableUpdateFlow {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableSchemaRepository)
    private readonly tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: EventBusPort.IEventBus,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.logger)
    private readonly logger: LoggerPort.ILogger = new NoopLogger(),
    @inject(v2CoreTokens.sameTxProjectionDispatcher)
    private readonly sameTxProjectionDispatcher: SameTxProjectionDispatcherPort.ISameTxProjectionDispatcher = new NoopSameTxProjectionDispatcher()
  ) {}

  async execute(
    context: IExecutionContext,
    target: TableUpdateTarget,
    mutate: TableUpdateMutate,
    options?: TableUpdateFlowOptions
  ): Promise<Result<TableUpdateFlowResult, DomainError>> {
    const poisoned = getBatchRollbackError(context);
    if (poisoned) {
      return err(poisoned);
    }
    const publishEvents = options?.publishEvents ?? true;
    const finalizeWithinTransaction = options?.finalizeWithinTransaction ?? false;
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const flowResult = await safeTry<TableUpdateFlowResult, DomainError>(async function* () {
      const table = yield* await handler.resolveTable(context, target);
      if (options?.beforeMutate) yield* await options.beforeMutate(table);

      const span = context.tracer?.startSpan('teable.TableUpdateFlow.mutate');
      const updated = yield* mutate(table);
      span?.end();

      const baseTable = updated.table;
      const hostEvents = baseTable.pullDomainEvents();
      let latestTable = baseTable;
      let events: IDomainEvent[] = [...hostEvents];
      let postPersistEvents: IDomainEvent[] = [];

      const mutateSpec = updated.mutateSpec;
      const requiresPhysicalSchemaRepair = mayRequirePhysicalSchemaRepair(mutateSpec);
      const rowOrderViewIds = viewIdsNeedingRowOrderStorage(mutateSpec);
      if (rowOrderViewIds.length > 0 && handler.tableSchemaRepository.prepareViewRowOrderStorage) {
        yield* await handler.tableSchemaRepository.prepareViewRowOrderStorage(
          context,
          baseTable,
          rowOrderViewIds
        );
      }

      let transactionContextRef: IExecutionContext | undefined;
      let schemaOperationStarted = false;
      let tableMetadataPersisted = false;
      const viewVersionRollbackLog: Array<{ view: View; previous: ViewVersion | undefined }> = [];
      const restoreBumpedViewVersions = (): void => {
        for (let i = viewVersionRollbackLog.length - 1; i >= 0; i -= 1) {
          const entry = viewVersionRollbackLog[i]!;
          entry.view.restoreVersion(entry.previous);
        }
        viewVersionRollbackLog.length = 0;
      };

      const transactionResult = await handler.withUpdateTransaction(
        context,
        table,
        options?.reciprocalTable,
        async (metaTransactionContext) => {
          restoreBumpedViewVersions();
          if (transactionContextRef) {
            abortTableUpdateTransactionScope(transactionContextRef);
          }
          schemaOperationStarted = false;
          tableMetadataPersisted = false;
          transactionContextRef = metaTransactionContext;

          let attemptTable = baseTable;
          // Drop any events leaked onto baseTable by an earlier rolled-back attempt.
          attemptTable.pullDomainEvents();
          const attemptHostEvents: IDomainEvent[] = [...hostEvents];
          let attemptNormalizedOwnEvents: ReadonlyArray<IDomainEvent> = [];
          const attemptAfterPersistHookEvents: IDomainEvent[] = [];
          const attemptPostPersistEvents: IDomainEvent[] = [];
          let attemptPersistResult: TableRepositoryPort.TableUpdatePersistResult | void = undefined;

          const metaRollbackTx =
            getUnitOfWorkTransaction(metaTransactionContext, 'meta') ??
            metaTransactionContext.transaction;
          metaRollbackTx?.afterRollback?.(() => {
            restoreBumpedViewVersions();
          });

          return safeTry<void, DomainError>(async function* () {
            enterTableUpdateTransactionScope(metaTransactionContext);
            const metadataOnly =
              options?.metadataOnly === true ||
              (options?.hasCommittedDataPhase
                ? yield* await options.hasCommittedDataPhase(metaTransactionContext)
                : false);

            if (options?.hooks?.prepare) {
              const prepareHookResult = yield* await options.hooks.prepare(
                metaTransactionContext,
                attemptTable,
                mutateSpec,
                metadataOnly
              );
              const normalizedResult = normalizeHookResult(prepareHookResult);
              attemptHostEvents.push(...normalizedResult.events);
              attemptTable = normalizedResult.table ?? attemptTable;
            }

            // Commit pending with the meta transaction, not before it. An
            // aborted formula/field create used to leave provision_state=
            // pending after rollback, hiding the table from lists and
            // direct reads until schema-op repair (T7114).
            yield* await beginTableSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              metaTransactionContext,
              attemptTable,
              {
                type: 'table.update',
                state: requiresPhysicalSchemaRepair ? 'pending' : 'ready',
                status: 'pending',
              }
            );
            schemaOperationStarted = true;

            attemptPersistResult = yield* await handler.tableRepository.updateOne(
              metaTransactionContext,
              attemptTable,
              mutateSpec
            );
            handler.applyPersistedViewVersions(
              attemptTable,
              attemptPersistResult,
              viewVersionRollbackLog
            );
            tableMetadataPersisted = true;
            const persistSchemaAndHooks = async (transactionContext: IExecutionContext) => {
              transactionContextRef = transactionContext;
              return safeTry<void, DomainError>(async function* () {
                const schemaRepository = handler.tableSchemaRepository;
                if (metadataOnly) {
                  if (!schemaRepository.updateMetadataAfterDataCommit) {
                    return err(
                      domainError.invariant({ message: 'Schema metadata recovery is unsupported' })
                    );
                  }
                  attemptTable = yield* await schemaRepository.updateMetadataAfterDataCommit(
                    transactionContext,
                    attemptTable,
                    mutateSpec
                  );
                } else {
                  if (options?.hooks?.beforeSchemaUpdate) {
                    yield* await options.hooks.beforeSchemaUpdate(transactionContext);
                  }
                  attemptTable = yield* await schemaRepository.update(
                    transactionContext,
                    attemptTable,
                    mutateSpec
                  );
                }
                recordLatestTableInTransactionScope(transactionContext, attemptTable);
                attemptPostPersistEvents.push(...attemptTable.pullDomainEvents());

                attemptNormalizedOwnEvents = handler.attachPersistedEventVersions(
                  attemptHostEvents,
                  attemptPersistResult
                );
                const schemaEvents = [...attemptNormalizedOwnEvents, ...attemptPostPersistEvents];
                if (!metadataOnly) {
                  yield* await dispatchSameTxEvents(
                    transactionContext,
                    handler.sameTxProjectionDispatcher,
                    schemaEvents,
                    { tables: [attemptTable], previousTables: [table] }
                  );
                } else if (hasSameTxTargets(handler.sameTxProjectionDispatcher, schemaEvents)) {
                  return err(
                    domainError.invariant({
                      message:
                        'Cannot recover schema metadata with unscoped transactional projections',
                    })
                  );
                }

                if (options?.hooks?.afterPersist) {
                  const afterPersistHookResult = yield* await options.hooks.afterPersist(
                    transactionContext,
                    attemptTable,
                    mutateSpec,
                    metadataOnly
                  );
                  const normalizedResult = normalizeHookResult(afterPersistHookResult);
                  attemptAfterPersistHookEvents.push(...normalizedResult.events);
                  attemptTable = normalizedResult.table ?? attemptTable;
                  recordLatestTableInTransactionScope(transactionContext, attemptTable);
                }

                yield* await flushTableUpdateTransactionScope(transactionContext);
                return ok(undefined);
              });
            };
            if (metadataOnly) {
              yield* await persistSchemaAndHooks(metaTransactionContext);
            } else {
              // A data after-commit callback can fail after the marker is durable.
              // Retry from the metadata boundary so nested metadata writes start fresh.
              yield* await handler.unitOfWork.withTransaction(
                metaTransactionContext,
                persistSchemaAndHooks,
                { scope: 'data', ...(options?.hasCommittedDataPhase ? { retry: false } : {}) }
              );
            }
            latestTable = attemptTable;
            events = [...attemptNormalizedOwnEvents, ...attemptAfterPersistHookEvents];
            postPersistEvents = attemptPostPersistEvents;
            return ok(undefined);
          });
        }
      );
      if (transactionResult.isErr()) {
        restoreBumpedViewVersions();
        if (transactionContextRef) {
          abortTableUpdateTransactionScope(transactionContextRef);
        }
        if (context.batchTransaction) {
          return err(transactionResult.error);
        }
        if (schemaOperationStarted && shouldFailSchemaOperation(transactionResult.error)) {
          await (tableMetadataPersisted
            ? failRecoverableTableSchemaOperation(
                handler.unitOfWork,
                handler.tableRepository,
                context,
                latestTable,
                {
                  lastError: transactionResult.error.message,
                  type: 'table.update',
                  result: {
                    // Structured failure classification for the schema operation
                    // repair gate; never parse lastError prose when this is set.
                    tableUpdateFailure: {
                      code: transactionResult.error.code,
                    },
                  },
                }
              )
            : completeTableSchemaOperation(
                handler.unitOfWork,
                handler.tableRepository,
                context,
                latestTable,
                {
                  type: 'table.update',
                  result: {
                    nonRepairableFailure: transactionResult.error.message,
                  },
                }
              ));
        } else if (schemaOperationStarted && requiresPhysicalSchemaRepair) {
          await completeTableSchemaOperation(
            handler.unitOfWork,
            handler.tableRepository,
            context,
            latestTable,
            {
              type: 'table.update',
              result: {
                nonRepairableFailure: transactionResult.error.message,
              },
            }
          );
        }
        // Preserve the original failure; the operation-state write can fail when
        // a reused transaction has already been aborted by the data phase.
        return err(transactionResult.error);
      }

      // Table list queries exclude pending tables, so once a physical schema
      // change finishes the Table document is re-ensured to put the table back
      // for any subscriber whose list polled during the pending window.
      const provisionReadyEvents = (): IDomainEvent[] =>
        requiresPhysicalSchemaRepair
          ? [
              TableProvisionReady.create({
                tableId: latestTable.id(),
                baseId: latestTable.baseId(),
              }),
            ]
          : [];
      const finalizeReady = async (): Promise<void> => {
        const committedContext = withoutTransaction(context);
        const readyResult = await completeTableSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          committedContext,
          latestTable,
          { type: 'table.update' }
        );
        if (readyResult.isErr()) {
          throw new Error(readyResult.error.message);
        }
        const readyEvents = provisionReadyEvents();
        if (readyEvents.length > 0) {
          await handler.publishReadyEvents(committedContext, latestTable, readyEvents);
        }
      };
      const normalizedEvents = events;

      if (context.batchTransaction) {
        yield* await completeTableSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          latestTable,
          { type: 'table.update' }
        );
        const readyEvents = provisionReadyEvents();
        const batchEvents = publishEvents ? [...normalizedEvents, ...postPersistEvents] : [];
        yield* await publishEventsWithBatchDeferral(
          context,
          handler.eventBus,
          batchEvents,
          readyEvents.length > 0
            ? () =>
                handler.publishReadyEvents(withoutTransaction(context), latestTable, readyEvents)
            : undefined
        );
        return ok({ table: latestTable, events: normalizedEvents, postPersistEvents });
      }

      const metaTransaction = getUnitOfWorkTransaction(context, 'meta');
      const commitContext = metaTransaction
        ? { ...context, transaction: metaTransaction }
        : context;
      const rollbackTransaction = metaTransaction?.afterRollback
        ? metaTransaction
        : context.transaction;
      let readyEventsAfterCommit = false;
      if (!finalizeWithinTransaction && registerAfterCommit(commitContext, finalizeReady)) {
        readyEventsAfterCommit = true;
      } else {
        yield* await completeTableSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          latestTable,
          { type: 'table.update' }
        );
      }

      const parentDataTransaction = getUnitOfWorkTransaction(context, 'data');
      rollbackTransaction?.afterRollback?.(async () => {
        // A nested reciprocal change that rolled back in both databases left
        // no independently committed schema to repair.
        if (metaTransaction && parentDataTransaction?.rolledBack) return;
        const rollbackContext = withoutTransaction(context);
        const operationResult = requiresPhysicalSchemaRepair
          ? await failRecoverableTableSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              rollbackContext,
              latestTable,
              {
                lastError: 'Parent transaction rolled back',
                type: 'table.update',
                result: {
                  tableUpdateFailure: {
                    code: 'transaction.parent_rolled_back',
                  },
                },
              }
            )
          : await completeTableSchemaOperation(
              handler.unitOfWork,
              handler.tableRepository,
              rollbackContext,
              latestTable,
              {
                type: 'table.update',
                result: {
                  nonRepairableFailure: 'Parent transaction rolled back',
                },
              }
            );
        if (operationResult.isErr()) {
          throw new Error(operationResult.error.message);
        }
      });

      if (publishEvents) {
        const publishMutationEvents = async (
          publishContext: IExecutionContext
        ): Promise<Result<void, DomainError>> => {
          if (normalizedEvents.length > 0) {
            const result = await handler.eventBus.publishMany(publishContext, normalizedEvents);
            if (result.isErr()) return err(result.error);
          }
          if (postPersistEvents.length > 0) {
            return handler.eventBus.publishMany(publishContext, postPersistEvents);
          }
          return ok(undefined);
        };
        // A parent metadata transaction still owns these rows and their pending/ready lifecycle.
        // Its ready callback is registered above; projections must observe committed, ready tables.
        if (
          !registerAfterCommit(commitContext, async () => {
            const result = await publishMutationEvents(withoutTransaction(context));
            if (result.isErr()) throw new Error(result.error.message);
          })
        ) {
          yield* await publishMutationEvents(context);
        }
      }
      const readyEvents = readyEventsAfterCommit ? [] : provisionReadyEvents();
      if (readyEvents.length > 0) {
        const publishReadyEvents = () =>
          handler.publishReadyEvents(withoutTransaction(context), latestTable, readyEvents);
        if (!registerAfterCommit(commitContext, publishReadyEvents)) {
          await publishReadyEvents();
        }
      }
      return ok({ table: latestTable, events: normalizedEvents, postPersistEvents });
    });
    return failBatchResultIfActive(context, flowResult);
  }

  private withUpdateTransaction(
    context: IExecutionContext,
    table: Table,
    reciprocalTable: Table | undefined,
    work: UnitOfWorkPort.UnitOfWorkOperation<void>
  ) {
    if (!reciprocalTable) {
      return this.unitOfWork.withTransaction(context, work, { scope: 'meta' });
    }
    const singleDatabase = this.unitOfWork.usesSinglePhysicalDatabase?.();
    if (singleDatabase === undefined && !this.tableRepository.tryLockSchemaUpdates) {
      return this.unitOfWork.withTransaction(context, work, { scope: 'meta' });
    }
    // Opposite conversions hold disjoint host leases. Reserve both roots and
    // validate both snapshots before prepare can write either reciprocal field.
    return this.unitOfWork.withTransaction(
      context,
      async (meta) => {
        if (!this.tableRepository.tryLockSchemaUpdates) {
          return err(
            domainError.invariant({ message: 'Reciprocal conversions require metadata locking' })
          );
        }
        const locked = await this.tableRepository.tryLockSchemaUpdates(meta, {
          kind: 'conversion',
          host: table,
          reciprocal: reciprocalTable,
        });
        if (locked.isErr()) return err(locked.error);
        if (singleDatabase !== false) return work(meta);
        // On split databases prepare and the host must share one data transaction.
        return this.unitOfWork.withTransaction(
          meta,
          (data) => work(activateUnitOfWorkScope(data, 'meta')),
          { scope: 'data', retry: false }
        );
      },
      {
        scope: 'meta',
        // Only the single-database owner knows both metadata and DDL rolled back.
        onRetryExhausted: singleDatabase
          ? (cause) =>
              domainError.conflict({
                code: 'schema_coordination.busy',
                message: 'A related table is busy. Retry the field change.',
                cause,
              })
          : undefined,
      }
    );
  }

  private async publishReadyEvents(
    context: IExecutionContext,
    table: Table,
    events: ReadonlyArray<IDomainEvent>
  ): Promise<void> {
    // Ready state is committed. A failed realtime projection must not report
    // the persisted mutation as failed and trigger a duplicate caller retry.
    try {
      const result = await this.eventBus.publishMany(context, events);
      if (result.isOk()) return;
      this.logger.error('table:update:ready_projection_failed', {
        tableId: table.id().toString(),
        error: result.error,
      });
    } catch (error) {
      this.logger.error('table:update:ready_projection_failed', {
        tableId: table.id().toString(),
        error,
      });
    }
  }

  /**
   * The persisted view versions advanced during this update; sync the aggregate
   * instance we return so a follow-up update reusing it (e.g. dependent-field
   * cleanup after a field delete) does not fail the optimistic view-version
   * guard with a stale expectation.
   */
  private applyPersistedViewVersions(
    table: Table,
    persistResult: TableRepositoryPort.TableUpdatePersistResult | void,
    rollbackLog?: Array<{ view: View; previous: ViewVersion | undefined }>
  ): void {
    for (const change of persistResult?.viewVersionChanges ?? []) {
      const viewResult = table.getViewById(change.viewId);
      if (viewResult.isErr()) continue;
      const versionResult = ViewVersion.rehydrate(change.newVersion);
      if (versionResult.isErr()) continue;
      const view = viewResult.value;
      if (rollbackLog) {
        const previousResult = view.version();
        rollbackLog.push({
          view,
          previous: previousResult.isOk() ? previousResult.value : undefined,
        });
      }
      view.advanceVersion(versionResult.value);
    }
  }

  private attachPersistedEventVersions(
    events: ReadonlyArray<IDomainEvent>,
    persistResult: TableRepositoryPort.TableUpdatePersistResult | void
  ): ReadonlyArray<IDomainEvent> {
    const fieldVersionChanges = persistResult?.fieldVersionChanges;
    const viewVersionChanges = persistResult?.viewVersionChanges;
    if (!events.length || (!fieldVersionChanges?.length && !viewVersionChanges?.length)) {
      return events;
    }

    const queueByFieldId = new Map<string, Array<TableRepositoryPort.FieldVersionChange>>();
    for (const change of fieldVersionChanges ?? []) {
      const queue = queueByFieldId.get(change.fieldId) ?? [];
      queue.push(change);
      queueByFieldId.set(change.fieldId, queue);
    }

    const queueByViewId = new Map<string, Array<TableRepositoryPort.ViewVersionChange>>();
    for (const change of viewVersionChanges ?? []) {
      const queue = queueByViewId.get(change.viewId) ?? [];
      queue.push(change);
      queueByViewId.set(change.viewId, queue);
    }

    let activeQueryVersion:
      | {
          viewId: string;
          rank: number;
          change: TableRepositoryPort.ViewVersionChange;
        }
      | undefined;

    const queryEventRank = (event: IDomainEvent): number | undefined => {
      if (event instanceof ViewFilterUpdated) return 0;
      if (event instanceof ViewGroupUpdated) return 1;
      if (event instanceof ViewSortUpdated) return 2;
      return undefined;
    };

    const takeViewVersion = (
      viewId: string,
      rank?: number
    ): TableRepositoryPort.ViewVersionChange | undefined => {
      if (
        rank !== undefined &&
        activeQueryVersion?.viewId === viewId &&
        rank > activeQueryVersion.rank
      ) {
        activeQueryVersion.rank = rank;
        return activeQueryVersion.change;
      }

      const change = queueByViewId.get(viewId)?.shift();
      activeQueryVersion =
        rank !== undefined && change !== undefined ? { viewId, rank, change } : undefined;
      return change;
    };

    return events.map((event) => {
      const queryRank = queryEventRank(event);
      if (queryRank === undefined) {
        activeQueryVersion = undefined;
      }

      if (event instanceof FieldUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }

        const fieldId = event.fieldId.toString();
        const queue = queueByFieldId.get(fieldId);
        const versionChange = queue?.shift();
        if (!versionChange) {
          return event;
        }

        return FieldUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          fieldId: event.fieldId,
          updatedProperties: event.updatedProperties,
          changes: event.changes,
          propertySemantics: event.propertySemantics,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof FieldOptionsAdded) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }

        const fieldId = event.fieldId.toString();
        const queue = queueByFieldId.get(fieldId);
        const versionChange = queue?.shift();
        if (!versionChange) {
          return event;
        }

        return FieldOptionsAdded.create({
          tableId: event.tableId,
          baseId: event.baseId,
          fieldId: event.fieldId,
          options: event.options,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewColumnMetaUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }

        const viewId = event.viewId.toString();
        const queue = queueByViewId.get(viewId);
        const versionChange = queue?.shift();
        if (!versionChange) {
          return event;
        }

        return ViewColumnMetaUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          fieldId: event.fieldId,
          fieldInColumnMeta: event.fieldInColumnMeta,
          changes: event.changes,
          optionsChange: event.optionsChange,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewCreated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewCreated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }
      if (event instanceof ViewDeleted) {
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (event.oldVersion != null || !versionChange) return event;
        return ViewDeleted.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          oldVersion: versionChange.oldVersion,
        });
      }

      if (event instanceof ViewRenamed) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewRenamed.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousName: event.previousName,
          nextName: event.nextName,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewDescriptionUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewDescriptionUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousDescription: event.previousDescription,
          nextDescription: event.nextDescription,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewFilterUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const versionChange = takeViewVersion(event.viewId.toString(), queryRank);
        if (!versionChange) return event;
        return ViewFilterUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousFilter: event.previousFilter,
          nextFilter: event.nextFilter,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewSortUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const versionChange = takeViewVersion(event.viewId.toString(), queryRank);
        if (!versionChange) return event;
        return ViewSortUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousSort: event.previousSort,
          nextSort: event.nextSort,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewGroupUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const versionChange = takeViewVersion(event.viewId.toString(), queryRank);
        if (!versionChange) return event;
        return ViewGroupUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousGroup: event.previousGroup,
          nextGroup: event.nextGroup,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewOptionsUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewOptionsUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousOptions: event.previousOptions,
          nextOptions: event.nextOptions,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewShareMetaUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewShareMetaUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousShareMeta: event.previousShareMeta,
          nextShareMeta: event.nextShareMeta,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewShareIdRefreshed) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewShareIdRefreshed.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousShareId: event.previousShareId,
          nextShareId: event.nextShareId,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewShareEnabled) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewShareEnabled.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          shareId: event.shareId,
          shareMeta: event.shareMeta,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewShareDisabled) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewShareDisabled.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousShareId: event.previousShareId,
          shareMeta: event.shareMeta,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewLockedUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewLockedUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousIsLocked: event.previousIsLocked,
          nextIsLocked: event.nextIsLocked,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      if (event instanceof ViewOrderUpdated) {
        if (event.oldVersion != null && event.newVersion != null) {
          return event;
        }
        const queue = queueByViewId.get(event.viewId.toString());
        const versionChange = queue?.shift();
        if (!versionChange) return event;
        return ViewOrderUpdated.create({
          tableId: event.tableId,
          baseId: event.baseId,
          viewId: event.viewId,
          previousOrder: event.previousOrder,
          nextOrder: event.nextOrder,
          oldVersion: versionChange.oldVersion,
          newVersion: versionChange.newVersion,
        });
      }

      return event;
    });
  }

  private async resolveTable(
    context: IExecutionContext,
    target: TableUpdateTarget
  ): Promise<Result<Table, DomainError>> {
    if ('table' in target) return ok(target.table);

    const tableRepository = this.tableRepository;
    const result = await safeTry<Table, DomainError>(async function* () {
      // baseId is optional - can query by tableId alone
      const whereSpec = yield* TableAggregate.specs(target.baseId).byId(target.tableId).build();
      const tableResult = await tableRepository.findOne(context, whereSpec);
      if (tableResult.isErr()) {
        if (isNotFoundError(tableResult.error)) {
          return err(
            domainError.notFound({
              code: 'table.not_found',
              message: 'Table not found',
            })
          );
        }
        return err(tableResult.error);
      }
      return ok(tableResult.value);
    });
    return result;
  }
}
