import type { Action } from '@teable/core';
import { flattenUndoRedoCommands } from '@teable/v2-core';
import type { UndoEntry, UndoRedoCommandLeafData } from '@teable/v2-core';

export type IUndoRedoReplayMode = 'undo' | 'redo';

/**
 * Optional edition hook (enterprise: authority matrix). When a table's write
 * permissions are not decided by the caller's base role, the provider returns
 * the caller's current effective actions on that table — already narrowed by
 * the access-token scope — and the replay gate checks against that set.
 * Returning `undefined` means the base role governs, and the default check
 * (PermissionService.validPermissions) applies.
 */
export const UNDO_REDO_PERMISSION_RESOLVER = 'UNDO_REDO_PERMISSION_RESOLVER';

export interface IUndoRedoPermissionResolver {
  resolveTableActions(tableId: string): Promise<Action[] | undefined>;
}

// The undo/redo routes only require `table|read`: the stack itself is the
// caller's own history. What a replay WRITES, however, is whatever the entry
// carries, so the replay must be gated by the permissions those writes need
// at replay time — a collaborator downgraded after the original write must
// not be able to re-apply it through the stack. This helper returns the
// actions a replay needs, or `null` when the entry contains something this
// mapping does not know (callers fail closed on `null`).

const unique = (actions: Action[]): Action[] => [...new Set(actions)];

// `ApplyFieldSnapshot` / `ApplyViewSnapshot` are used both to bring back a
// deleted field/view and to revert an in-place change. The direction is
// visible in the entry's other side: when the opposite command deletes the
// same id, replaying the snapshot (re)creates it.
const recreatesField = (
  leaf: Extract<UndoRedoCommandLeafData, { type: 'ApplyFieldSnapshot' }>,
  opposite: ReadonlyArray<UndoRedoCommandLeafData>
) =>
  opposite.some(
    (other) =>
      (other.type === 'DeleteField' &&
        other.payload.tableId === leaf.payload.tableId &&
        other.payload.fieldId === leaf.payload.snapshot.field.id) ||
      (other.type === 'DeleteFields' &&
        other.payload.tableId === leaf.payload.tableId &&
        other.payload.fieldIds.includes(leaf.payload.snapshot.field.id))
  );

const recreatesView = (
  leaf: Extract<UndoRedoCommandLeafData, { type: 'ApplyViewSnapshot' }>,
  opposite: ReadonlyArray<UndoRedoCommandLeafData>
) =>
  opposite.some(
    (other) => other.type === 'DeleteView' && other.payload.viewId === leaf.payload.snapshot.id
  );

const v2LeafActions = (
  leaf: UndoRedoCommandLeafData,
  opposite: ReadonlyArray<UndoRedoCommandLeafData>
): Action[] | null => {
  switch (leaf.type) {
    case 'UpdateRecord':
    case 'UpdateRecords':
    case 'SetButtonValue':
      return ['record|update'];
    case 'DeleteRecords':
      return ['record|delete'];
    case 'RestoreRecords':
      return ['record|create'];
    // Same reasoning as the v1 ArchiveRecords entry: reversing one's own
    // archive is part of the archive capability.
    case 'ArchiveRecords':
    case 'RestoreArchivedRecords':
      return ['record|archive'];
    case 'ApplyRecordOrders':
      return [leaf.payload.source === 'recordUpdate' ? 'record|update' : 'view|update'];
    case 'DeleteField':
      return ['field|delete'];
    case 'DeleteFields':
      return ['field|delete'];
    case 'ApplyFieldSnapshot':
      return [recreatesField(leaf, opposite) ? 'field|create' : 'field|update'];
    // Only the undo of a field delete writes it.
    case 'ApplyFieldSnapshots':
      return ['field|create'];
    // Follows the snapshots that brought the deleted fields back.
    case 'ConsumeFieldTrash':
      return ['field|create'];
    case 'ReplayFieldTypeConversion':
      return ['field|update'];
    case 'DeleteView':
      return ['view|delete'];
    case 'ApplyViewSnapshot':
      return [recreatesView(leaf, opposite) ? 'view|create' : 'view|update'];
    // Mirror POST /view/:viewId/enable-share and disable-share.
    case 'EnableViewShare':
    case 'DisableViewShare':
      return ['view|share'];
    default: {
      const unhandled: never = leaf;
      void unhandled;
      return null;
    }
  }
};

/**
 * Actions a v2 stack entry needs to be replayed in the given direction: the
 * union over every leaf of the command that will run (`undoCommand` for undo,
 * `redoCommand` for redo).
 */
export const getV2UndoRedoRequiredActions = (
  entry: Pick<UndoEntry, 'undoCommand' | 'redoCommand'>,
  mode: IUndoRedoReplayMode
): Action[] | null => {
  const replayed = flattenUndoRedoCommands(mode === 'undo' ? entry.undoCommand : entry.redoCommand);
  const opposite = flattenUndoRedoCommands(mode === 'undo' ? entry.redoCommand : entry.undoCommand);
  const actions: Action[] = [];
  for (const leaf of replayed) {
    const leafActions = v2LeafActions(leaf, opposite);
    if (!leafActions) {
      return null;
    }
    actions.push(...leafActions);
  }
  return unique(actions);
};
