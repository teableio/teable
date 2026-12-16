import { inject, injectable } from '@teable/v2-di';
import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { FieldUndoRedoReplayService } from '../application/services/FieldUndoRedoReplayService';
import type { DomainError } from '../domain/shared/DomainError';
import type { Table } from '../domain/table/Table';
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
import { ApplyFieldSnapshotCommand } from './ApplyFieldSnapshotCommand';
import { CommandHandler, type ICommandHandler } from './CommandHandler';

export class ApplyFieldSnapshotResult {
  private constructor(readonly table: Table) {}

  static create(table: Table): ApplyFieldSnapshotResult {
    return new ApplyFieldSnapshotResult(table);
  }
}

@CommandHandler(ApplyFieldSnapshotCommand)
@injectable()
export class ApplyFieldSnapshotHandler implements ICommandHandler<
  ApplyFieldSnapshotCommand,
  ApplyFieldSnapshotResult
> {
  constructor(
    @inject(v2CoreTokens.fieldUndoRedoReplayService)
    private readonly fieldUndoRedoReplayService: FieldUndoRedoReplayService,
    @inject(v2CoreTokens.fieldTrashRepository)
    private readonly fieldTrashRepository: IFieldTrashRepository,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination = new NoopTableSchemaCoordination()
  ) {}

  @TraceSpan({
    attributes: (_context, command: ApplyFieldSnapshotCommand) => ({
      [TeableSpanAttributes.TABLE_ID]: command.tableId.toString(),
      [TeableSpanAttributes.FIELD_ID]: command.snapshot.field.id,
      'teable.undo_redo.command_type': 'ApplyFieldSnapshot',
    }),
  })
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotCommand
  ): Promise<Result<ApplyFieldSnapshotResult, DomainError>> {
    // Only the leaf that consumes a trash row competes with a restore's
    // validate/write/consume span. Every leaf's field write takes its own
    // coordination; a value replay that cannot reach a record left by the
    // snapshot fails on its own, independent of the trash row.
    if (!command.trashId) {
      return this.replayFieldSnapshot(context, command);
    }
    return withTableSchemaCoordination(
      context,
      this.tableSchemaCoordination,
      [command.tableId.toString()],
      'exclusive',
      (coordinatedContext) => this.replayFieldSnapshot(coordinatedContext, command)
    );
  }

  private async replayFieldSnapshot(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotCommand
  ): Promise<Result<ApplyFieldSnapshotResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ApplyFieldSnapshotResult, DomainError>(async function* () {
      const table = yield* await handler.fieldUndoRedoReplayService.replay(context, {
        baseId: command.baseId.toString(),
        tableId: command.tableId.toString(),
        snapshot: command.snapshot,
        ...(command.expectedSnapshot ? { expectedSnapshot: command.expectedSnapshot } : {}),
        ...(command.relatedViewQueries ? { relatedViewQueries: command.relatedViewQueries } : {}),
      });
      // The delete wrote this snapshot as a recycle-bin entry. Undo restored the
      // field, so consuming the entry keeps the trash free of a live field.
      if (command.trashId) {
        yield* await handler.fieldTrashRepository.deleteFieldTrash(
          context,
          command.tableId.toString(),
          command.trashId
        );
      }

      return ok(ApplyFieldSnapshotResult.create(table));
    });
  }
}
