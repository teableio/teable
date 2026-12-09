import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  dispatchSameTxEvents,
  hasSameTxTargets,
  publishEventsWithBatchDeferral,
} from '../application/services/dispatchSameTxEvents';
import { NoopSameTxProjectionDispatcher } from '../application/services/SameTxProjectionDispatcher';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableOperationPluginRunner } from '../application/services/TableOperationPluginRunner';
import { TableOperationKind } from '../ports/TableOperationPlugin';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { Table } from '../domain/table/Table';
import { TableAddFieldSpec } from '../domain/table/specs/TableAddFieldSpec';
import * as TableSchemaRepositoryPort from '../ports/TableSchemaRepository';
import * as EventBusPort from '../ports/EventBus';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import type * as SameTxProjectionDispatcherPort from '../ports/SameTxProjectionDispatcher';
import * as TableRepositoryPort from '../ports/TableRepository';
import { v2CoreTokens } from '../ports/tokens';
import { TraceSpan } from '../ports/TraceSpan';
import * as UnitOfWorkPort from '../ports/UnitOfWork';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { RestoreTableCommand } from './RestoreTableCommand';

export class RestoreTableResult {
  private constructor(
    readonly table: Table,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(table: Table, events: ReadonlyArray<IDomainEvent>): RestoreTableResult {
    return new RestoreTableResult(table, [...events]);
  }
}

@CommandHandler(RestoreTableCommand)
@injectable()
export class RestoreTableHandler implements ICommandHandler<
  RestoreTableCommand,
  RestoreTableResult
> {
  constructor(
    @inject(v2CoreTokens.tableQueryService)
    private readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.eventBus)
    private readonly eventBus: EventBusPort.IEventBus,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork,
    @inject(v2CoreTokens.tableOperationPluginRunner)
    private readonly tableOperationPluginRunner: TableOperationPluginRunner = new TableOperationPluginRunner(
      [],
      new NoopLogger()
    ),
    @inject(v2CoreTokens.sameTxProjectionDispatcher)
    private readonly sameTxProjectionDispatcher: SameTxProjectionDispatcherPort.ISameTxProjectionDispatcher = new NoopSameTxProjectionDispatcher(),
    @inject(v2CoreTokens.tableSchemaRepository)
    private readonly tableSchemaRepository?: TableSchemaRepositoryPort.ITableSchemaRepository
  ) {}

  @TraceSpan()
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: RestoreTableCommand
  ): Promise<Result<RestoreTableResult, DomainError>> {
    const poisoned = ExecutionContextPort.getBatchRollbackError(context);
    if (poisoned) {
      return err(poisoned);
    }
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const result = await safeTry<RestoreTableResult, DomainError>(async function* () {
      let candidate = await handler.tableQueryService.getDeletedByIdInBase(
        context,
        command.baseId,
        command.tableId
      );
      let repair: TableAddFieldSpec | undefined;
      if (candidate.isErr() && candidate.error.tags.includes('validation')) {
        const spec = yield* Table.specs(command.baseId).byId(command.tableId).build();
        candidate = await handler.tableRepository.findOne(context, spec, {
          state: 'deleted',
          fieldlessRestoreOnly: true,
        });
        if (candidate.isOk()) {
          repair = TableAddFieldSpec.create(yield* candidate.value.primaryField(), {
            requireFreshId: true,
          });
        }
      }
      const table = yield* candidate;
      const admission = yield* await handler.tableOperationPluginRunner.prepare({
        kind: TableOperationKind.restore,
        executionContext: context,
        payload: { baseId: table.baseId(), table },
        isTransactionBound: false,
      });
      yield* await admission.guard();

      const events = yield* await handler.unitOfWork.withTransaction(
        context,
        async (transactionContext) =>
          safeTry<ReadonlyArray<IDomainEvent>, DomainError>(async function* () {
            if (repair) {
              // A second restore or a new trash batch can supersede the snapshot used for admission.
              const spec = yield* Table.specs(command.baseId).byId(command.tableId).build();
              const locked = yield* await handler.tableRepository.findOne(
                transactionContext,
                spec,
                {
                  state: 'deleted',
                  lock: 'forUpdate',
                  fieldlessRestoreOnly: true,
                }
              );
              const currentPrimary = yield* locked.primaryField();
              const expectedColumn = yield* repair.field().dbFieldName();
              const currentColumn = yield* currentPrimary.dbFieldName();
              if (
                !currentPrimary.id().equals(repair.field().id()) ||
                !currentColumn.equals(expectedColumn)
              ) {
                return err(
                  domainError.conflict({
                    message: 'The trash entry changed. Refresh the recycle bin and retry.',
                  })
                );
              }
            }
            const batch = yield* await handler.tableRepository.restore(transactionContext, table);
            if (repair)
              yield* await handler.tableRepository.updateOne(transactionContext, table, repair);
            yield* table.markRestored(batch ? batch.deletedTime : undefined);
            const restoredEvents = table.pullDomainEvents();
            if (repair || hasSameTxTargets(handler.sameTxProjectionDispatcher, restoredEvents)) {
              yield* await handler.unitOfWork.withTransaction(
                transactionContext,
                async (dataTransactionContext) =>
                  safeTry<void, DomainError>(async function* () {
                    if (repair) {
                      if (!handler.tableSchemaRepository)
                        return err(
                          domainError.infrastructure({ message: 'Missing table schema repository' })
                        );
                      yield* await handler.tableSchemaRepository.update(
                        dataTransactionContext,
                        table,
                        repair
                      );
                    }
                    yield* await dispatchSameTxEvents(
                      dataTransactionContext,
                      handler.sameTxProjectionDispatcher,
                      restoredEvents,
                      { tables: [table] }
                    );
                    return ok(undefined);
                  }),
                { scope: 'data', retry: false }
              );
            }
            return ok(restoredEvents);
          }),
        { scope: 'meta' }
      );

      yield* await publishEventsWithBatchDeferral(context, handler.eventBus, events);

      return ok(RestoreTableResult.create(table, events));
    });
    return ExecutionContextPort.failBatchResultIfActive(context, result);
  }
}
