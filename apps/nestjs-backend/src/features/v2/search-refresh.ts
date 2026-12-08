import { randomUUID } from 'node:crypto';
import type { ISearchMatchesRo, ISearchMatchesVo, ISearchIndexVo } from '@teable/openapi';
import type { CacheService } from '../../cache/cache.service';

// Only an opaque receipt goes on table-wide presence. Never send the edited record's
// identity or before/after values to observers who may not be allowed to read it.
export async function recordSearchChange(
  cache: CacheService | undefined,
  tableId: string,
  recordIds: string[]
): Promise<{ searchChange?: string }> {
  if (!cache || !recordIds.length || recordIds.length > 32) return {};
  const token = randomUUID();
  try {
    await cache.setDetail(`search-change:${tableId}:${token}`, recordIds, 15);
    return { searchChange: token };
  } catch {
    // On cache failure the observer takes the ordinary refresh path.
    return {};
  }
}

export async function checkSearchRefresh(
  cache: CacheService | undefined,
  tableId: string,
  probe: NonNullable<ISearchMatchesRo['refreshProbe']>,
  readMatches: (recordIds: string[]) => Promise<ISearchIndexVo>
): Promise<ISearchMatchesVo> {
  const result = (refreshRequired: boolean) => ({
    refreshRequired,
    matches: [],
    hasMore: false,
    nextSkip: null,
    scannedRecordCount: 0,
  });
  if (!cache) return result(true);
  const changes = await Promise.all(
    probe.changes.map((id) => cache.get(`search-change:${tableId}:${id}`).catch(() => undefined))
  );
  if (changes.some((ids) => !ids)) return result(true);
  if (changes.reduce((n, ids) => n + (ids?.length ?? 0), probe.previous.length) > 256) {
    return result(true);
  }
  // Include every supplied former hit, even if it did not change. Otherwise comparing
  // client-supplied IDs to the private receipt would reveal which hidden row was edited.
  const ids = new Set(probe.previous.map((m) => m.recordId));
  for (const chunk of changes) {
    for (const id of chunk ?? []) ids.add(id);
  }
  const matches = (await readMatches([...ids])) ?? [];
  if (matches.length !== probe.previous.length) return result(true);
  const previous = new Set(probe.previous.map((m) => JSON.stringify([m.recordId, m.fieldId])));
  return result(matches.some((m) => !previous.has(JSON.stringify([m.recordId, m.fieldId]))));
}
