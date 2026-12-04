export type DomainPatchEdit = {
  readonly search: string;
  readonly replace: string;
};

export type DomainPatchResult = {
  readonly ok: boolean;
  readonly source?: string;
  readonly appliedCount: number;
  readonly errors: ReadonlyArray<string>;
};

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + Math.max(1, needle.length);
  }
  return count;
}

function applySingleEdit(
  current: string,
  edit: DomainPatchEdit,
  index: number
): { readonly ok: true; readonly next: string } | { readonly ok: false; readonly error: string } {
  if (!edit.search) {
    return { ok: false, error: `Edit #${index + 1}: search string cannot be empty` };
  }
  const occurrences = countOccurrences(current, edit.search);
  if (occurrences === 0) {
    return {
      ok: false,
      error: `Edit #${index + 1}: search text not found (${JSON.stringify(edit.search.slice(0, 80))})`,
    };
  }
  if (occurrences > 1) {
    return {
      ok: false,
      error: `Edit #${index + 1}: search text matched ${occurrences} times; include more surrounding context`,
    };
  }
  const idx = current.indexOf(edit.search);
  const next = `${current.slice(0, idx)}${edit.replace}${current.slice(idx + edit.search.length)}`;
  return { ok: true, next };
}

/** Applies exact, unambiguous search/replace edits sequentially to domain source text. */
export function applyDomainSourcePatch(
  source: string,
  edits: ReadonlyArray<DomainPatchEdit>
): DomainPatchResult {
  if (edits.length === 0) {
    return {
      ok: false,
      appliedCount: 0,
      errors: ['Patch requires at least one edit in edits[]'],
    };
  }
  let current = source;
  let appliedCount = 0;
  for (let i = 0; i < edits.length; i += 1) {
    const res = applySingleEdit(current, edits[i]!, i);
    if (!res.ok) {
      return { ok: false, appliedCount, errors: [res.error] };
    }
    current = res.next;
    appliedCount += 1;
  }
  return { ok: true, source: current, appliedCount, errors: [] };
}
