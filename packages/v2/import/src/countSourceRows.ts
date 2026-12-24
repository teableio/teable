import type { IImportParseResult } from '@teable/v2-core';

/**
 * Counts the rows a source stands for, from the first to the last one it stores, and closes it.
 * Parse with `rowShape: 'stored'`: the rows in between are counted by position, not read.
 */
export async function countSourceRows(
  parsed: IImportParseResult,
  stopAfter = Number.POSITIVE_INFINITY
): Promise<number> {
  const iterator = parsed.rowsAsync
    ? parsed.rowsAsync[Symbol.asyncIterator]()
    : parsed.rows?.[Symbol.iterator]();
  if (!iterator) return parsed.rowCount ?? 0;
  try {
    if (parsed.rowCount != null) return parsed.rowCount;
    let count = 0;
    let previous: number | undefined;
    let next = await iterator.next();
    while (!next.done) {
      const position = parsed.getSourceRowNumber?.(next.value);
      count += Math.max((position ?? 0) - (previous ?? position ?? 0), 1);
      if (count >= stopAfter) return stopAfter;
      previous = position;
      next = await iterator.next();
    }
    return count;
  } finally {
    await iterator.return?.();
  }
}
