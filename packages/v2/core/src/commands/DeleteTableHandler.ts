import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { isPublicAttachment } from '../application/services/applyAttachmentPublicLinks';
import {
  dispatchSameTxEvents,
  publishEventsWithBatchDeferral,
} from '../application/services/dispatchSameTxEvents';
import { NoopSameTxProjectionDispatcher } from '../application/services/SameTxProjectionDispatcher';
import type {
  ITableDeletionPreparationService,
  TableDeletionPreparation,
} from '../application/services/TableDeletionPreparationService';
import { TableDeletionSideEffectService } from '../application/services/TableDeletionSideEffectService';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import {
  beginTableSchemaOperation,
  completeTableSchemaOperation,
  failRecoverableTableSchemaOperation,
  failTableSchemaOperation,
} from '../application/services/TableSchemaOperationLifecycleService';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { composeAndSpecs } from '../domain/shared/specification/composeAndSpecs';
import { TableDeleted } from '../domain/table/events/TableDeleted';
import { TableTrashed } from '../domain/table/events/TableTrashed';
import type { FieldlessTrashTarget } from '../domain/table/FieldlessTrashTarget';
import { AttachmentPublicAccess } from '../domain/table/fields/types/AttachmentPublicAccess';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { UpdateAttachmentPublicAccessSpec } from '../domain/table/specs/field-updates/UpdateAttachmentPublicAccessSpec';
import type { Table } from '../domain/table/Table';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import * as EventBusPort from '../ports/EventBus';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import * as LoggerPort from '../ports/Logger';
import type * as SameTxProjectionDispatcherPort from '../ports/SameTxProjectionDispatcher';
import { TableOperationKind } from '../ports/TableOperationPlugin';
import * as TableRepositoryPort from '../ports/TableRepository';
import {
  NoopTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import * as TableSchemaRepositoryPort from '../ports/TableSchemaRepository';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { DeleteTableCommand } from './DeleteTableCommand';

const TABLE_DELETION_LEASE_WAIT_MS = 5_000;

/**
 * A table moved to the trash keeps no public links: its attachment fields lose the switch before
 * it goes, in the same transaction, so it comes back private for the user to publish again. The
 * field versions move on, but no FieldUpdated goes out: once committed the table is in the trash,
 * where no page shows it and the realtime projection cannot load it; TableTrashed tells them. It
 * cannot run through the table update flow either, whose schema operation would replace the
 * deletion's.
 */
const turnOffPublicAccess = async (
  context: ExecutionContextPort.IExecutionContext,
  tableRepository: TableRepositoryPort.ITableRepository,
  table: Table
): Promise<Result<void, DomainError>> =>
  safeTry(async function* () {
    const specs = table
      .getFields()
      .filter(isPublicAttachment)
      .map((field) =>
        UpdateAttachmentPublicAccessSpec.create(
          field.id(),
          field.publicAccess(),
          AttachmentPublicAccess.disabled()
        )
      );
    if (!specs.length) return ok(undefined);
    const spec = yield* composeAndSpecs(specs);
    const updated = yield* spec.mutate(table);
    yield* await tableRepository.updateOne(context, updated, spec);
    return ok(undefined);
  });

/**
 * Decides a retry of a table still marked `deleting`:
 * - a pre-upgrade intent records no `deletionId`; the retry is as safe as before this
 *   change and is the documented exit from a stuck table;
 * - a newer intent with no data-commit receipt means its data transaction rolled back,
 *   so the intent is marked dead and the retry starts a fresh deletion;
 * - an intent with a receipt committed its data, so the conflict stands for manual
 *   reconciliation.
 */
const recoverInterruptedDeletion = async (
  unitOfWork: UnitOfWorkPort.IUnitOfWork,
  tableRepository: TableRepositoryPort.ITableRepository,
  tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
  context: ExecutionContextPort.IExecutionContext,
  table: Table
): Promise<Result<void, DomainError>> => {
  const readIntent = tableRepository.getInterruptedTableDeletion;
  if (!readIntent) return ok(undefined);
  const intentResult = await readIntent.call(tableRepository, context, table);
  if (intentResult.isErr()) return err(intentResult.error);
  const intent = intentResult.value;
  if (!intent) return ok(undefined);

  if (intent.deletionId) {
    const conflict = domainError.conflict({
      code: 'table.delete_outcome_unknown',
      message: 'An earlier table deletion requires reconciliation',
    });
    const hasEvidence = tableSchemaRepository.hasDeletionCommitEvidence;
    if (!hasEvidence) return err(conflict);
    const evidenceResult = await hasEvidence.call(
      tableSchemaRepository,
      context,
      table,
      intent.deletionId
    );
    if (evidenceResult.isErr()) return err(evidenceResult.error);
    if (evidenceResult.value) return err(conflict);
  }

  return failRecoverableTableSchemaOperation(unitOfWork, tableRepository, context, table, {
    type: 'table.delete',
    ...(intent.operationId ? { operationId: intent.operationId } : {}),
    ...(intent.idempotencyKey ? { idempotencyKey: intent.idempotencyKey } : {}),
    status: 'dead',
    nextRunAt: new Date(),
    lastError: 'Retried an interrupted table deletion whose data transaction did not commit',
  });
};

export class DeleteTableResult {
  private constructor(
    readonly table: Table | FieldlessTrashTarget,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(
    table: Table | FieldlessTrashTarget,
    events: ReadonlyArray<IDomainEvent>
  ): DeleteTableResult {
    return new DeleteTableResult(table, [...events]);
  }
}

@CommandHandler(DeleteTableCommand)
@injectable()
export class DeleteTableHandler implements ICommandHandler<DeleteTableCommand, DeleteTableResult> {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableSchemaRepository)
    private readonly tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
    @inject(v2CoreTokens.tableDeletionSideEffectService)
    private readonly tableDeletionSideEffectService: TableDeletionSideEffectService,
    @inject(v2CoreTokens.tableDeletionPreparationService)
    private readonly tableDeletionPreparationService: ITableDeletionPreparationService,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: EventBusPort.IEventBus,
    @inject(v2CoreTokens.logger)
    private readonly logger: LoggerPort.ILogger,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination(),
    @inject(v2CoreTokens.tableOperationPluginRunner)
    private readonly tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    ),
    @inject(v2CoreTokens.sameTxProjectionDispatcher)
    private readonly sameTxProjectionDispatcher: SameTxProjectionDispatcherPort.ISameTxProjectionDispatcher = new NoopSameTxProjectionDispatcher()
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: DeleteTableCommand
  ): Promise<Result<DeleteTableResult, DomainError>> {
    const poisoned = ExecutionContextPort.getBatchRollbackError(context);
    if (poisoned) {
      return err(poisoned);
    }
    const logger = this.logger.scope('command', { name: DeleteTableHandler.name }).child({
      baseId: command.baseId.toString(),
      tableId: command.tableId.toString(),
      mode: command.mode,
    });
    logger.debug('DeleteTableHandler.start', {
      actorId: context.actorId.toString(),
    });

    const abort = new AbortController();
    let resolveDeadline!: (value: undefined) => void;
    const deadline = new Promise<undefined>((resolve) => {
      resolveDeadline = resolve;
    });
    const timeout = setTimeout(() => {
      abort.abort();
      resolveDeadline(undefined);
    }, TABLE_DELETION_LEASE_WAIT_MS);
    const busy = () =>
      err(
        domainError.conflict({
          code: 'schema_coordination.busy',
          message: 'Table deletion is waiting for an active schema operation; retry the request',
        })
      );
    let tableIds = [command.tableId.toString()];
    try {
      while (true) {
        const leaseResult = await this.tableSchemaCoordination.acquire(
          context,
          tableIds,
          'exclusive',
          abort.signal
        );
        if (abort.signal.aborted) {
          if (leaseResult.isOk()) await leaseResult.value.release();
          return busy();
        }
        if (leaseResult.isErr()) return err(leaseResult.error);
        const lease = leaseResult.value;
        try {
          // Preparation only reads metadata and projects detached aggregates. Discard its late
          // result on expiry; it must never retain this lease or enter the mutation path later.
          const preparationResult = await Promise.race([
            this.tableDeletionPreparationService.prepare(context, command),
            deadline,
          ]);
          if (!preparationResult || abort.signal.aborted) return busy();
          if (preparationResult.isErr()) {
            return err(preparationResult.error);
          }
          const preparation = preparationResult.value;
          const expandedTableIds = Array.from(
            new Set([
              ...tableIds,
              ...preparation.sideEffects.candidatePlans.map(({ sourceTable }) =>
                sourceTable.id().toString()
              ),
            ])
          ).sort();
          if (expandedTableIds.some((tableId) => !lease.tableIds.includes(tableId))) {
            // Release the incomplete set before reacquiring: reciprocal deletions must not each
            // retain their own table while waiting for the other. Reprepare after every expansion.
            tableIds = expandedTableIds;
            continue;
          }
          if (abort.signal.aborted) return busy();
          clearTimeout(timeout);
          return await this.execute(context, preparation, logger);
        } finally {
          await lease.release();
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  private async execute(
    context: ExecutionContextPort.IExecutionContext,
    preparation: TableDeletionPreparation,
    logger: LoggerPort.ILogger
  ): Promise<Result<DeleteTableResult, DomainError>> {
    const tableRepository = this.tableRepository;
    const tableSchemaRepository = this.tableSchemaRepository;
    const tableDeletionSideEffectService = this.tableDeletionSideEffectService;
    const unitOfWork = this.unitOfWork;
    const eventBus = this.eventBus;
    const tableOperationPluginRunner = this.tableOperationPluginRunner;
    const sameTxProjectionDispatcher = this.sameTxProjectionDispatcher;
    const result = await safeTry<DeleteTableResult, DomainError>(async function* () {
      // Authorize the target before exposing any information about blockers.
      const table = preparation.table;
      const admission = yield* await tableOperationPluginRunner.prepare({
        kind: TableOperationKind.delete,
        executionContext: context,
        payload: { baseId: table.baseId(), table, mode: preparation.mode },
        isTransactionBound: false,
      });
      yield* await admission.guard();
      const blocker = preparation.blockers[0];
      if (blocker) {
        const names =
          preparation.fieldless && context.visibleDeletionReferenceNames
            ? await context.visibleDeletionReferenceNames(preparation.references)
            : [];
        return err(
          domainError.conflict({
            code: blocker.code,
            message: names.length ? `${blocker.message} (${names.join(', ')})` : blocker.message,
          })
        );
      }
      const sideEffectEvents: IDomainEvent[] = [];
      const sideEffectPostPersistEvents: IDomainEvent[] = [];
      const ownEvents: IDomainEvent[] = [];
      const deletionId = crypto.randomUUID();
      const soft = preparation.mode === 'soft';
      const shared =
        soft && !preparation.fieldless && unitOfWork.usesSinglePhysicalDatabase?.() === true;
      // A retry must not start a second deletion behind an outcome it cannot see, but it
      // must not strand a table whose interrupted data transaction never committed either.
      if (soft && !preparation.fieldless)
        yield* await recoverInterruptedDeletion(
          unitOfWork,
          tableRepository,
          tableSchemaRepository,
          context,
          preparation.table
        );
      const beginDelete = (transactionContext: ExecutionContextPort.IExecutionContext) =>
        beginTableSchemaOperation(unitOfWork, tableRepository, transactionContext, table, {
          type: 'table.delete',
          phase: 'deleting',
          state: 'deleting',
          payload: { mode: preparation.mode, deletionId },
        });
      // A fieldless table has no physical schema changes. Its trash row, metadata and
      // history admission belong to one transaction, including a concurrent enrollment.
      // A split commit can leave the two databases inconsistent. Keep the intent
      // outside the business transaction so an interrupted request remains identifiable.
      if (!preparation.fieldless && !shared) yield* await beginDelete(context);
      let dataWorkReturned = false;
      let dataPhaseCompleted = false;
      const deleteResult = await unitOfWork.withTransaction(
        context,
        async (metaTransactionContext) =>
          safeTry<void, DomainError>(async function* () {
            if (shared) yield* await beginDelete(metaTransactionContext);
            if (preparation.fieldless && preparation.mode === 'permanent') {
              const lookup = tableRepository.findFieldlessTrashTarget;
              if (!lookup)
                return err(
                  domainError.infrastructure({ message: 'Fieldless table lookup unavailable' })
                );
              const current = yield* await lookup.call(
                tableRepository,
                metaTransactionContext,
                table.baseId(),
                table.id(),
                { state: 'trashed', lock: 'forUpdate' }
              );
              if (
                !current?.table.deletedTime ||
                current.references.length ||
                current.table.deletedTime.getTime() !== preparation.table.deletedTime?.getTime() ||
                current.table.dbTableName !== preparation.table.dbTableName
              ) {
                return err(
                  domainError.conflict({
                    message: 'Trash item changed. Refresh the recycle bin and retry.',
                  })
                );
              }
            }
            yield* await unitOfWork.withTransaction(
              metaTransactionContext,
              async (dataTransactionContext) =>
                safeTry<void, DomainError>(async function* () {
                  let tableEvents: ReadonlyArray<IDomainEvent>;
                  if (preparation.fieldless) {
                    const target = {
                      tableId: table.id(),
                      baseId: table.baseId(),
                      tableName: table.name(),
                      fieldIds: [],
                      viewIds: preparation.table.viewIds,
                    };
                    if (preparation.mode === 'permanent') {
                      yield* await tableSchemaRepository.delete(
                        dataTransactionContext,
                        preparation.table,
                        { mode: 'permanent' }
                      );
                      tableEvents = [TableDeleted.create({ ...target, sourceState: 'trashed' })];
                    } else {
                      tableEvents = [TableTrashed.create(target)];
                    }
                  } else {
                    const aggregate = preparation.table;
                    if (soft) {
                      const fields = shared
                        ? []
                        : preparation.sideEffects.candidatePlans.flatMap(({ sourceTable }) =>
                            sourceTable
                              .getFields()
                              .filter(
                                (field): field is LinkField =>
                                  field instanceof LinkField &&
                                  field.foreignTableId().equals(table.id())
                              )
                          );
                      // Capture split-database receipts and edges before side effects convert the links.
                      yield* await tableSchemaRepository.delete(dataTransactionContext, aggregate, {
                        mode: 'soft',
                        ...(shared ? {} : { linkRecovery: { operationId: deletionId, fields } }),
                      });
                    }
                    const sideEffectResult =
                      yield* await tableDeletionSideEffectService.executePrepared(
                        dataTransactionContext,
                        preparation.sideEffects
                      );
                    sideEffectEvents.push(...sideEffectResult.events);
                    sideEffectPostPersistEvents.push(...sideEffectResult.postPersistEvents);
                    if (preparation.mode === 'soft') {
                      yield* await turnOffPublicAccess(
                        metaTransactionContext,
                        tableRepository,
                        aggregate
                      );
                    }
                    if (preparation.mode === 'permanent') {
                      yield* await tableSchemaRepository.delete(dataTransactionContext, aggregate, {
                        mode: 'permanent',
                      });
                      yield* aggregate.markDeleted({ sourceState: preparation.sourceState });
                    } else {
                      yield* aggregate.markTrashed();
                    }
                    tableEvents = aggregate.pullDomainEvents();
                  }
                  ownEvents.push(...tableEvents);
                  const hints = preparation.fieldless
                    ? undefined
                    : { previousTables: [preparation.table] };
                  if (!soft) {
                    yield* await dispatchSameTxEvents(
                      dataTransactionContext,
                      sameTxProjectionDispatcher,
                      tableEvents,
                      hints
                    );
                  }
                  // Stage the target metadata delete before an independent data transaction may
                  // commit. Same-database adapters share one transaction; split adapters return a
                  // metadata SQL failure while the relation conversion can still roll back.
                  yield* await tableRepository.delete(metaTransactionContext, table, {
                    mode: preparation.mode,
                  });
                  if (soft) {
                    yield* await dispatchSameTxEvents(
                      dataTransactionContext,
                      sameTxProjectionDispatcher,
                      tableEvents,
                      hints
                    );
                  }
                  if (soft && !preparation.fieldless) {
                    // Stage the metadata receipt while the data transaction is still open.
                    // A failure here rolls the data side back instead of committing it
                    // without a receipt, which would leave converted links behind a
                    // `deleting` table.
                    yield* await completeTableSchemaOperation(
                      unitOfWork,
                      tableRepository,
                      dataTransactionContext,
                      table,
                      { type: 'table.delete' }
                    );
                  }
                  dataWorkReturned = true;
                  return ok(undefined);
                }),
              { scope: 'data', retry: false }
            );
            dataPhaseCompleted = true;
            return ok(undefined);
          }),
        { scope: 'meta', retry: false }
      );
      if (deleteResult.isErr()) {
        if (
          context.batchTransaction ||
          preparation.fieldless ||
          shared ||
          (soft && dataWorkReturned)
        ) {
          return err(deleteResult.error);
        }
        const failure = { type: 'table.delete', lastError: deleteResult.error.message } as const;
        const failResult = dataPhaseCompleted
          ? await failTableSchemaOperation(unitOfWork, tableRepository, context, table, failure)
          : await failRecoverableTableSchemaOperation(
              unitOfWork,
              tableRepository,
              context,
              preparation.table,
              {
                ...failure,
                status: 'dead',
                nextRunAt: new Date(),
              }
            );
        if (failResult.isErr()) {
          logger.warn('DeleteTableHandler.failStateUpdateFailed', {
            error: failResult.error.message,
            originalError: deleteResult.error.message,
          });
        }
        return err(deleteResult.error);
      }
      if (!soft && !preparation.fieldless) {
        yield* await completeTableSchemaOperation(unitOfWork, tableRepository, context, table, {
          type: 'table.delete',
        });
      }
      const responseEvents = [...sideEffectEvents, ...ownEvents];
      yield* await publishEventsWithBatchDeferral(context, eventBus, [
        ...responseEvents,
        ...sideEffectPostPersistEvents,
      ]);
      return ok(DeleteTableResult.create(table, responseEvents));
    });
    if (result.isOk()) {
      logger.debug('DeleteTableHandler.success', {
        eventCount: result.value.events.length,
      });
    }
    return ExecutionContextPort.failBatchResultIfActive(context, result);
  }
}
