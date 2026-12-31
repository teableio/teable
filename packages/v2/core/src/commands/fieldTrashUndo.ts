import type { Field } from '../domain/table/fields/Field';
import {
  composeUndoRedoCommands,
  createUndoRedoCommand,
  type UndoRedoCommandData,
  type UndoRedoCommandLeafData,
  type UndoRedoFieldSnapshot,
} from '../ports/UndoRedoStore';

/** The undo of a field delete that reads the values from the trash row the delete wrote. */
export const undoFromFieldTrash = (input: {
  readonly baseId: string;
  readonly tableId: string;
  readonly trashId: string;
  readonly fields: ReadonlyArray<Field>;
  /** Of `fields`, in the order they come back in. */
  readonly snapshots: ReadonlyArray<UndoRedoFieldSnapshot>;
  /** Mends the fields left behind that read a deleted one. */
  readonly relatedLeaves: ReadonlyArray<UndoRedoCommandLeafData>;
}): UndoRedoCommandData => {
  const { baseId, tableId, trashId } = input;
  const conditionKinds = input.snapshots[0]?.conditionKinds;
  return composeUndoRedoCommands([
    createUndoRedoCommand('ApplyFieldSnapshots', {
      baseId,
      tableId,
      // The row has the values, inline or copied.
      snapshots: input.snapshots.map(
        ({ records: _records, conditionKinds: _conditionKinds, ...snapshot }) => snapshot
      ),
      ...(conditionKinds ? { conditionKinds } : {}),
      recordValuesTrashId: trashId,
      // A computed field has none there.
      valueFieldIds: input.fields
        .filter((field) => !field.computed().toBoolean())
        .map((field) => field.id().toString()),
    }),
    ...input.relatedLeaves,
    // Last: an undo that starts over, its progress lost after a later leaf failed, still finds
    // the row, and in it which fields are back.
    createUndoRedoCommand('ConsumeFieldTrash', { tableId, trashId }),
  ]);
};
