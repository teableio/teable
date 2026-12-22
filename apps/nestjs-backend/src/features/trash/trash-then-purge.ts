/**
 * Permanently deletes a project or space the way the trash does: one still in use goes to the
 * trash first, so writes after that are refused, then the purge runs.
 * - Another delete that trashed it first is no failure: the purge takes it from the trash.
 * - When the purge fails after this call trashed it, it stays in the trash and `onLeftInTrash`
 *   does what the delete route would have done, unless it was restored meanwhile or that cannot
 *   be told.
 */
export async function trashThenPurge(steps: {
  inUse: () => Promise<boolean>;
  trash: () => Promise<unknown>;
  purge: () => Promise<unknown>;
  onLeftInTrash: () => void;
}): Promise<void> {
  const { inUse, trash, purge, onLeftInTrash } = steps;
  const trashedHere =
    (await inUse()) &&
    (await trash().then(
      () => true,
      async (error) => {
        if (await inUse().catch(() => true)) throw error;
        return false;
      }
    ));
  try {
    await purge();
  } catch (error) {
    if (trashedHere && !(await inUse().catch(() => true))) onLeftInTrash();
    throw error;
  }
}
