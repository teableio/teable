import { inject, injectable } from '@teable/v2-di';
import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import type { IFieldTrashRepository } from '../ports/FieldTrashRepository';
import {
  NoopTableSchemaCoordination,
  withTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TeableSpanAttributes } from '../ports/Tracer';
import { TraceSpan } from '../ports/TraceSpan';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import { ConsumeFieldTrashCommand } from './ConsumeFieldTrashCommand';

@CommandHandler(ConsumeFieldTrashCommand)
@injectable()
export class ConsumeFieldTrashHandler implements ICommandHandler<ConsumeFieldTrashCommand, void> {
  constructor(
    @inject(v2CoreTokens.fieldTrashRepository)
    private readonly fieldTrashRepository: IFieldTrashRepository,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination()
  ) {}

  @TraceSpan({
    attributes: (_context, command: ConsumeFieldTrashCommand) => ({
      [TeableSpanAttributes.TABLE_ID]: command.tableId.toString(),
      'teable.undo_redo.command_type': 'ConsumeFieldTrash',
    }),
  })
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: ConsumeFieldTrashCommand
  ): Promise<Result<void, DomainError>> {
    const tableId = command.tableId.toString();
    // A restore validates, writes and consumes the same row under an exclusive lease, which this
    // one keeps out. It must not wait for the recalculation the fields that are back have started:
    // that holds a shared one, for minutes in a large table. Removing a row that is already gone
    // succeeds, so the leaf can run again.
    return withTableSchemaCoordination(
      context,
      this.tableSchemaCoordination,
      [tableId],
      'shared',
      (coordinatedContext) =>
        this.fieldTrashRepository.deleteFieldTrash(coordinatedContext, tableId, command.trashId)
    );
  }
}
