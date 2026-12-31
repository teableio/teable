import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import {
  composeUndoRedoCommands,
  flattenUndoRedoCommands,
  type UndoRedoCommandData,
  type UndoRedoCommandLeafData,
  type UndoRedoFieldSnapshot,
} from '../../ports/UndoRedoStore';
import type { FieldDeletionPreparation } from './FieldDeletionPreparationService';

export type RefreshFieldDeletionInverse = (
  preparation: FieldDeletionPreparation,
  /** Takes the place of the one there: the undo of a redo that wrote its trash row anew. */
  recorded?: UndoRedoCommandData
) => Promise<Result<void, DomainError>>;

/** The command with `change` made to its field snapshots; the same one when that changes none. */
export const mapFieldSnapshots = (
  command: UndoRedoCommandData,
  change: (snapshot: UndoRedoFieldSnapshot) => UndoRedoFieldSnapshot
): UndoRedoCommandData => {
  let changed = false;
  const changeOne = (snapshot: UndoRedoFieldSnapshot): UndoRedoFieldSnapshot => {
    const next = change(snapshot);
    changed ||= next !== snapshot;
    return next;
  };
  const leaves = flattenUndoRedoCommands(command).map((leaf): UndoRedoCommandLeafData => {
    if (leaf.type === 'ApplyFieldSnapshot') {
      return { ...leaf, payload: { ...leaf.payload, snapshot: changeOne(leaf.payload.snapshot) } };
    }
    if (leaf.type === 'ApplyFieldSnapshots') {
      const snapshots = leaf.payload.snapshots.map(changeOne);
      return { ...leaf, payload: { ...leaf.payload, snapshots } };
    }
    return leaf;
  });
  return changed ? composeUndoRedoCommands(leaves) : command;
};

// The grid falls back to a count when deletion clears the explicit boundary.
export const gridFrozenBoundary = (options: unknown): string | number => {
  const grid = options as { frozenFieldId?: string; frozenColumnCount?: number } | undefined;
  return grid?.frozenFieldId || (grid?.frozenColumnCount ?? 1);
};

/** Refresh only the boundary changed by this deletion. Preserve the original values and queries. */
export const withFieldDeletionBoundaries = (
  inverse: UndoRedoCommandData,
  preparation: FieldDeletionPreparation,
  refresh = false
): UndoRedoCommandData => {
  const boundaries = new Map<string, { fieldId: string; after: string | number }>();
  for (const effect of preparation.views) {
    if (!effect.changes.includes('options')) continue;
    const view = preparation.projectedTablesById.get(effect.tableId)?.getViewById(effect.viewId);
    if (!view?.isOk() || view.value.type().toString() !== 'grid') continue;
    boundaries.set(effect.viewId, {
      fieldId: effect.deletedFieldId,
      after: gridFrozenBoundary(view.value.options()),
    });
  }

  if (!refresh && !boundaries.size) return inverse;
  return mapFieldSnapshots(inverse, (snapshot) => {
    let updated = false;
    const views = snapshot.views.map((view) => {
      const boundary = boundaries.get(view.viewId);
      const after = boundary?.fieldId === snapshot.field.id ? boundary.after : undefined;
      if (after === view.frozenBoundaryAfterDelete) return view;
      updated = true;
      return { ...view, frozenBoundaryAfterDelete: after };
    });
    return updated ? { ...snapshot, views } : snapshot;
  });
};
