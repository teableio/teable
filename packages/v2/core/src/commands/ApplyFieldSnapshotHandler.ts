import { inject, injectable } from '@teable/v2-di';
import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  canHoldValuesOf,
  FieldUndoRedoReplayService,
  type FieldTypeNow,
} from '../application/services/FieldUndoRedoReplayService';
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

/**
 * What the redo of a creation adds to a field the table has: the values it was created with, where
 * an attempt that failed left its cells empty. They do not go into a field that cannot hold them.
 */
const snapshotOfKept = (
  { records, ...snapshot }: ApplyFieldSnapshotCommand['snapshot'],
  typeNow: FieldTypeNow
): ApplyFieldSnapshotCommand['snapshot'] => {
  const values = records?.filter(({ value }) => value != null);
  return values?.length && canHoldValuesOf(snapshot.field, typeNow)
    ? { ...snapshot, records: values }
    : snapshot;
};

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
    // Guard the whole validation and replay span against writes on either end of a link.
    const expected = command.expectedSnapshot;
    const target =
      expected?.records?.length && expected.field.type === 'link'
        ? expected.field.options.foreignTableId
        : undefined;
    if (!command.trashId && !target) {
      return this.replayFieldSnapshot(context, command);
    }
    const source = command.tableId.toString();
    return withTableSchemaCoordination(
      context,
      this.tableSchemaCoordination,
      target ? [source, target] : [source],
      'exclusive',
      (coordinatedContext) => this.replayFieldSnapshot(coordinatedContext, command)
    );
  }

  private async replayFieldSnapshot(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotCommand
  ): Promise<Result<ApplyFieldSnapshotResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const baseId = command.baseId.toString();
    const tableId = command.tableId.toString();
    return safeTry<ApplyFieldSnapshotResult, DomainError>(async function* () {
      // Another window can have brought it back, with cells the creation knows nothing of.
      const typeNow = command.isCreationRedo
        ? (yield* await handler.fieldUndoRedoReplayService.fieldTypes(
            context,
            baseId,
            tableId
          )).get(command.snapshot.field.id)
        : undefined;
      const table = yield* await handler.fieldUndoRedoReplayService.replay(context, {
        baseId,
        tableId,
        ...(typeNow
          ? { snapshot: snapshotOfKept(command.snapshot, typeNow), keeps: 'field' }
          : { snapshot: command.snapshot }),
        ...(command.expectedSnapshot ? { expectedSnapshot: command.expectedSnapshot } : {}),
        ...(command.relatedViewQueries ? { relatedViewQueries: command.relatedViewQueries } : {}),
      });
      // The delete wrote this snapshot as a recycle-bin entry. Undo restored the
      // field, so consuming the entry keeps the trash free of a live field.
      if (command.trashId) {
        yield* await handler.fieldTrashRepository.deleteFieldTrash(
          context,
          tableId,
          command.trashId
        );
      }

      return ok(ApplyFieldSnapshotResult.create(table));
    });
  }
}
