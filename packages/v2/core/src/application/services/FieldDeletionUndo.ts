import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import {
  composeUndoRedoCommands,
  flattenUndoRedoCommands,
  type UndoRedoCommandData,
} from '../../ports/UndoRedoStore';
import type { FieldDeletionPreparation } from './FieldDeletionPreparationService';

export type RefreshFieldDeletionInverse = (
  preparation: FieldDeletionPreparation
) => Promise<Result<void, DomainError>>;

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
  let changed = false;
  const leaves = flattenUndoRedoCommands(inverse).map((leaf) => {
    if (leaf.type !== 'ApplyFieldSnapshot') return leaf;
    const { snapshot } = leaf.payload;
    let updated = false;
    const views = snapshot.views.map((view) => {
      const boundary = boundaries.get(view.viewId);
      const after = boundary?.fieldId === snapshot.field.id ? boundary.after : undefined;
      if (after === view.frozenBoundaryAfterDelete) return view;
      updated = true;
      return { ...view, frozenBoundaryAfterDelete: after };
    });
    if (!updated) return leaf;
    changed = true;
    return { ...leaf, payload: { ...leaf.payload, snapshot: { ...snapshot, views } } };
  });
  return changed ? composeUndoRedoCommands(leaves) : inverse;
};
