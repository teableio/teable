import type { IUndoRedoStore, UndoScope } from '@teable/v2-core';

export async function finishReadyUndo(
  store: IUndoRedoStore,
  scope: UndoScope,
  revision: number | null,
  reservation: string | null,
  entryCount: number
) {
  if (!store.finishReadyUndo) throw new Error('Undo store cannot reconcile a durable checkpoint');
  const result = await store.finishReadyUndo(scope, revision, reservation, entryCount);
  if (result.isErr()) throw new Error(result.error.message);
}
