import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import {
  canHoldValuesOf,
  type FieldTypeNow,
  type FieldUndoRedoReplayService,
} from '../application/services/FieldUndoRedoReplayService';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { Table } from '../domain/table/Table';
import * as ExecutionContextPort from '../ports/ExecutionContext';
import {
  FIELD_TRASH_VALUES_MISSING,
  fieldTrashValuesMissing,
  type FieldTrashLaterDelete,
  type FieldTrashRecordValues,
  type FieldTrashRestored,
  type FieldTrashRestoreStep,
  type IFieldTrashRepository,
} from '../ports/FieldTrashRepository';
import {
  NoopTableSchemaCoordination,
  withTableSchemaCoordination,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../ports/tokens';
import { TeableSpanAttributes } from '../ports/Tracer';
import { TraceSpan } from '../ports/TraceSpan';
import { fieldSnapshotSchema } from './ApplyFieldSnapshotCommand';
import { ApplyFieldSnapshotsCommand } from './ApplyFieldSnapshotsCommand';
import { CommandHandler, type ICommandHandler } from './CommandHandler';
import {
  extractRestoreFieldColumnMeta,
  toRestoreFieldCreateInput,
} from './RestoreFieldSnapshotInput';

export class ApplyFieldSnapshotsResult {
  /** `table`: after the last field this attempt restored; none when an earlier one did them all. */
  private constructor(readonly table: Table | undefined) {}

  static create(table: Table | undefined): ApplyFieldSnapshotsResult {
    return new ApplyFieldSnapshotsResult(table);
  }
}

type FieldSnapshot = ApplyFieldSnapshotsCommand['snapshots'][number];

/** A field the undo still has something to do for. */
type RestoreTarget = {
  /** What it comes back as. */
  readonly snapshot: FieldSnapshot;
  /** What the row of the undo says is back of it. */
  readonly step: FieldTrashRestored | undefined;
  /** The row with its values, that of a later delete too. None when it has none, or has them. */
  readonly valuesTrashId: string | undefined;
  /** The row of the later delete that it comes back as. */
  readonly laterTrashId?: string;
};

/** Something else brought it back, with all it has in its cells. */
const isBack = (step: FieldTrashRestored | undefined): boolean =>
  step === 'elsewhere' || step === 'cells' || step === 'named';

const otherHalfSchema = fieldSnapshotSchema.pick({ symmetricField: true });
const computedSchema = fieldSnapshotSchema
  .pick({ hasError: true })
  .extend({ isComputed: z.literal(true) });

/**
 * The snapshot of a field that a later delete found as `stored`. What the views filter, sort and
 * group by stays: that is what this delete took out of them.
 */
const asLastDeleted = (
  snapshot: FieldSnapshot,
  stored: unknown
): Result<FieldSnapshot, DomainError> =>
  toRestoreFieldCreateInput(stored).map((field) => {
    const { id } = snapshot.field;
    const columnMeta = extractRestoreFieldColumnMeta([stored])?.[id];
    return {
      ...snapshot,
      field: { ...field, id },
      symmetricField:
        otherHalfSchema.safeParse(stored).data?.symmetricField ?? snapshot.symmetricField,
      views: snapshot.views.map((view) => ({
        ...view,
        columnMeta: columnMeta?.[view.viewId] ?? null,
      })),
      // One with values has no error.
      hasError: computedSchema.safeParse(stored).data?.hasError,
    };
  });

const fieldChanged = (tableId: string, fieldId: string): DomainError =>
  domainError.conflict({
    code: 'undo_redo.field_snapshot_conflict',
    message: 'Field changed after this undo/redo entry was recorded',
    details: { tableId, fieldId },
  });

@CommandHandler(ApplyFieldSnapshotsCommand)
@injectable()
export class ApplyFieldSnapshotsHandler implements ICommandHandler<
  ApplyFieldSnapshotsCommand,
  ApplyFieldSnapshotsResult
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
    attributes: (_context, command: ApplyFieldSnapshotsCommand) => ({
      [TeableSpanAttributes.TABLE_ID]: command.tableId.toString(),
      'teable.undo_redo.command_type': 'ApplyFieldSnapshots',
      'teable.undo_redo.field_count': command.snapshots.length,
    }),
  })
  async handle(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand
  ): Promise<Result<ApplyFieldSnapshotsResult, DomainError>> {
    // The row is read here and consumed by the last leaf of the undo; a restore from the trash
    // validates, writes and consumes the same row.
    return withTableSchemaCoordination(
      context,
      this.tableSchemaCoordination,
      [command.tableId.toString()],
      'exclusive',
      (coordinatedContext) => this.restore(coordinatedContext, command)
    );
  }

  private async restore(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand
  ): Promise<Result<ApplyFieldSnapshotsResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const baseId = command.baseId.toString();
    const tableId = command.tableId.toString();
    return safeTry<ApplyFieldSnapshotsResult, DomainError>(async function* () {
      const restored = yield* await handler.restoredFields(context, command);
      const typesNow = yield* await handler.fieldUndoRedoReplayService.fieldTypes(
        context,
        baseId,
        tableId
      );
      const targets = yield* await handler.targets(context, command, restored, typesNow);
      /** Another window made it a field of another type since it is back. */
      const isConverted = ({ snapshot: { field } }: RestoreTarget): boolean =>
        (typesNow.get(field.id)?.type ?? field.type) !== field.type;
      // It came back without its values, and cannot hold them any more. They stay in the trash: the
      // end of the undo would delete them.
      const conflict = targets.find(({ snapshot: { field }, valuesTrashId, step }) => {
        const typeNow = typesNow.get(field.id);
        return typeNow && valuesTrashId && !step && !canHoldValuesOf(field, typeNow);
      });
      if (conflict) return err(fieldChanged(tableId, conflict.snapshot.field.id));
      // Each field commits on its own, its values after it and with the note that they are back.
      // A retry goes on from there: writing them again would put them over what was written since.
      let table: Table | undefined;
      for (const target of targets) {
        // A converted one stays as the other window made it.
        if (!isConverted(target)) {
          table = yield* await handler.restoreRest(context, command, target, typesNow);
        }
        yield* await handler.markRestored(context, command, target, 'field');
      }
      return ok(ApplyFieldSnapshotsResult.create(table));
    });
  }

  /** The fields there is something to do for. Stops at one that cannot be what it was. */
  private async targets(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand,
    restored: ReadonlyMap<string, FieldTrashRestored>,
    typesNow: ReadonlyMap<string, FieldTypeNow>
  ): Promise<Result<ReadonlyArray<RestoreTarget>, DomainError>> {
    const tableId = command.tableId.toString();
    const laterDeletes = await this.fieldTrashRepository.getFieldTrashLaterDeletes(
      context,
      tableId,
      command.recordValuesTrashId
    );
    if (laterDeletes.isErr()) return err(laterDeletes.error);
    const targets: RestoreTarget[] = [];
    for (const snapshot of command.snapshots) {
      const { id } = snapshot.field;
      const step = restored.get(id);
      if (!typesNow.has(id)) {
        // A conversion of the other half takes a link without a delete, and that keeps its id.
        const isTaken = await this.fieldUndoRedoReplayService.isOtherHalfTaken(
          context,
          snapshot.field
        );
        if (isTaken.isErr()) return err(isTaken.error);
        if (isTaken.value) return err(fieldChanged(tableId, id));
      } else if (step === 'field') {
        continue;
      } else if (isBack(step)) {
        targets.push({ snapshot, step, valuesTrashId: undefined });
        continue;
      }
      const target = this.targetWithValues(command, snapshot, step, laterDeletes.value.get(id));
      if (target.isErr()) return err(target.error);
      targets.push(target.value);
    }
    return ok(targets);
  }

  /**
   * One that came back with its values and was deleted again comes back as the last delete found
   * it, with the cells that were empty then: neither its own values nor its old settings are what
   * was there last. They do not stand in for that where it is lost. Where the field cannot be what
   * that delete found, it has to be undone first.
   */
  private targetWithValues(
    command: ApplyFieldSnapshotsCommand,
    snapshot: FieldSnapshot,
    step: FieldTrashRestored | undefined,
    later: FieldTrashLaterDelete | undefined
  ): Result<RestoreTarget, DomainError> {
    const { id } = snapshot.field;
    if (!later) {
      const valuesTrashId = command.valueFieldIds.has(id) ? command.recordValuesTrashId : undefined;
      return ok({ snapshot, step, valuesTrashId });
    }
    if (!later.trashId) return err(fieldTrashValuesMissing());
    if (!later.field) return err(fieldChanged(command.tableId.toString(), id));
    const isComputed = computedSchema.safeParse(later.field).success;
    return asLastDeleted(snapshot, later.field).map((lastDeleted) => ({
      snapshot: lastDeleted,
      step,
      valuesTrashId: isComputed ? undefined : later.trashId,
      laterTrashId: later.trashId,
    }));
  }

  /** What is still to do for a field, given what the row says is back of it. */
  private async restoreRest(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand,
    target: RestoreTarget,
    typesNow: ReadonlyMap<string, FieldTypeNow>
  ): Promise<Result<Table, DomainError>> {
    const { snapshot, step } = target;
    const { field } = snapshot;
    const tableId = command.tableId.toString();
    if (step && !typesNow.has(field.id)) {
      // It went with its other half. A retry must not take the one created here for the one that
      // was back.
      const noted = await this.fieldTrashRepository.noteDeletedFields(context, [
        { tableId, fieldId: field.id },
      ]);
      if (noted.isErr()) return err(noted.error);
      return this.restoreField(context, command, target, typesNow);
    }
    if (step === 'values') {
      return this.fieldUndoRedoReplayService.replayConstraints(context, {
        baseId: command.baseId.toString(),
        tableId,
        field,
      });
    }
    return step === 'elsewhere' || step === 'named'
      ? this.restoreInViews(context, command, target)
      : this.restoreField(context, command, target, typesNow);
  }

  private async restoreField(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand,
    target: RestoreTarget,
    typesBefore: ReadonlyMap<string, FieldTypeNow>
  ): Promise<Result<Table, DomainError>> {
    const tableId = command.tableId.toString();
    const { snapshot, valuesTrashId } = target;
    const { field } = snapshot;
    // An attempt that failed brought the field back without its values, or another window did: what
    // it has now was written after the delete. Not all of the other half of a link, though: that
    // came back with the link, without the settings of its own.
    const whatStays = field.type === 'link' ? 'cells' : 'field';
    const keeps = typesBefore.has(field.id) ? whatStays : undefined;
    const read: Result<FieldTrashRecordValues | undefined, DomainError> = valuesTrashId
      ? await this.fieldTrashRepository.getFieldTrashRecordValues(
          context,
          tableId,
          valuesTrashId,
          field.id
        )
      : ok(undefined);
    if (read.isErr()) return err(read.error);
    const values = read.value;
    return this.fieldUndoRedoReplayService.replay(context, {
      baseId: command.baseId.toString(),
      tableId,
      snapshot,
      values,
      keeps,
      onValuesWritten: (transactionContext) =>
        this.markRestored(transactionContext, command, target, 'values', values?.laterTrashIds),
    });
  }

  /**
   * What the field came back without elsewhere: the filters, sorts and groups of the views, the
   * grids frozen at it, and for a link that is `named` the settings of its own, such as the records
   * it offers. All else is back, and what became of that since, emptied cells too, was decided in
   * another window.
   */
  private restoreInViews(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand,
    { snapshot, step }: RestoreTarget
  ): Promise<Result<Table, DomainError>> {
    const isNamed = step === 'named';
    const { name: _name, dbFieldName: _column, description: _text, ...settings } = snapshot.field;
    return this.fieldUndoRedoReplayService.replay(context, {
      baseId: command.baseId.toString(),
      tableId: command.tableId.toString(),
      snapshot: {
        ...snapshot,
        field: isNamed ? settings : snapshot.field,
        views: snapshot.views.map(({ viewId, query, frozenBoundaryAfterDelete }) => ({
          viewId,
          query,
          frozenBoundaryAfterDelete,
        })),
      },
      keeps: isNamed ? 'cells' : 'field',
    });
  }

  private markRestored(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand,
    { snapshot, laterTrashId }: RestoreTarget,
    step: FieldTrashRestoreStep,
    laterTrashIds: ReadonlyArray<string> = []
  ): Promise<Result<void, DomainError>> {
    return this.fieldTrashRepository.markFieldTrashFieldRestored(
      context,
      command.tableId.toString(),
      command.recordValuesTrashId,
      snapshot.field.id,
      step,
      laterTrashId ? [laterTrashId, ...laterTrashIds] : laterTrashIds
    );
  }

  private async restoredFields(
    context: ExecutionContextPort.IExecutionContext,
    command: ApplyFieldSnapshotsCommand
  ): Promise<Result<ReadonlyMap<string, FieldTrashRestored>, DomainError>> {
    const read = await this.fieldTrashRepository.getFieldTrashRestoredFields(
      context,
      command.tableId.toString(),
      command.recordValuesTrashId
    );
    // Fields without values can do without the row.
    if (
      read.isErr() &&
      read.error.code === FIELD_TRASH_VALUES_MISSING &&
      command.valueFieldIds.size === 0
    ) {
      return ok(new Map());
    }
    return read;
  }
}
