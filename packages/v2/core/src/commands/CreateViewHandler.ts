import { inject, injectable } from '@teable/v2-di';
import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import { ViewOperationPluginRunner } from '../application/services/ViewOperationPluginRunner';
import { ViewPluginCreationService } from '../application/services/ViewPluginCreationService';
import { ViewSharePasswordService } from '../application/services/ViewSharePasswordService';
import { ViewUndoRedoService } from '../application/services/ViewUndoRedoService';
import type { DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { Table as TableAggregate, type Table } from '../domain/table/Table';
import type { ViewId } from '../domain/table/views/ViewId';
import type * as ExecutionContextPort from '../ports/ExecutionContext';
import * as TableRepositoryPort from '../ports/TableRepository';
import { v2CoreTokens } from '../ports/tokens';
import { ViewOperationKind } from '../ports/ViewOperationPlugin';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { CreateViewCommand } from './CreateViewCommand';

export class CreateViewResult {
  private constructor(
    readonly table: Table,
    readonly viewId: ViewId,
    readonly events: ReadonlyArray<IDomainEvent>
  ) {}

  static create(
    table: Table,
    viewId: ViewId,
    events: ReadonlyArray<IDomainEvent>
  ): CreateViewResult {
    return new CreateViewResult(table, viewId, [...events]);
  }
}

@CommandHandler(CreateViewCommand)
@injectable()
export class CreateViewHandler implements ICommandHandler<CreateViewCommand, CreateViewResult> {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.viewOperationPluginRunner)
    private readonly viewOperationPluginRunner: ViewOperationPluginRunner,
    @inject(v2CoreTokens.viewPluginCreationService)
    private readonly viewPluginCreationService: ViewPluginCreationService,
    @inject(v2CoreTokens.viewUndoRedoService)
    private readonly viewUndoRedoService: ViewUndoRedoService,
    @inject(v2CoreTokens.viewSharePasswordService)
    private readonly viewSharePasswordService: ViewSharePasswordService
  ) {}

  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: CreateViewCommand
  ): Promise<Result<CreateViewResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<CreateViewResult, DomainError>(async function* () {
      const tableSpec = yield* TableAggregate.specs().byId(command.tableId).build();
      const table = yield* await handler.tableRepository.findOne(context, tableSpec);
      const prepared = yield* await handler.viewPluginCreationService.prepare(
        context,
        table,
        command.view
      );
      const requested = yield* table.createView(prepared.input);
      const { view: requestedView } = requested;
      const queryDefaults = yield* requestedView.queryDefaults();

      const pluginExecution = yield* await handler.viewOperationPluginRunner.prepare({
        kind: ViewOperationKind.create,
        executionContext: context,
        payload: {
          tableId: table.id().toString(),
          currentViewCount: table.views().length,
          addedViewCount: 1,
          view: {
            name: requestedView.name().toString(),
            description: requestedView.description(),
            isLocked: requestedView.isLocked(),
            enableShare: requestedView.enableShare(),
            shareId: requestedView.shareId(),
            shareMeta: requestedView.shareMeta(),
            ...(command.view.order !== undefined ? { order: command.view.order } : {}),
            columnMeta: (yield* requestedView.columnMeta()).toDto(),
            filter: queryDefaults.filter(),
            sort: queryDefaults.sort(),
            group: queryDefaults.group(),
            options: requestedView.options(),
          },
        },
        isTransactionBound: false,
      });
      yield* await pluginExecution.guard();

      // Checking and hashing a password costs, and answers, so it waits for the plugins.
      const shareMeta = yield* await handler.viewSharePasswordService.forMember(
        undefined,
        prepared.input.shareMeta
      );
      const { view, updateResult: viewUpdateResult } =
        shareMeta?.password === undefined
          ? requested
          : yield* table.createView({ ...prepared.input, shareMeta });
      const installation = handler.viewPluginCreationService.completeInstallation(prepared, view);
      const updateResult = yield* await handler.tableUpdateFlow.execute(
        context,
        { table },
        () => ok(viewUpdateResult),
        installation
          ? {
              hooks: {
                prepare: async (transactionContext) =>
                  handler.viewPluginCreationService
                    .insertInstallation(transactionContext, installation)
                    .then((result) => result.map(() => [] as ReadonlyArray<IDomainEvent>)),
              },
            }
          : undefined
      );
      const snapshot = yield* handler.viewUndoRedoService.capture(
        updateResult.table,
        view.id().toString()
      );
      yield* await handler.viewUndoRedoService.appendCreate(context, updateResult.table, snapshot);
      return ok(CreateViewResult.create(updateResult.table, view.id(), updateResult.events));
    });
  }
}
