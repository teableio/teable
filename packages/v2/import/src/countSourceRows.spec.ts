import { describe, expect, it } from 'vitest';

import { countSourceRows } from './countSourceRows';

const streamedRows = (positions?: number[]) => {
  const rows = [['a'], ['b'], ['c']];
  const read: string[] = [];
  let closed = false;
  async function* rowsAsync() {
    try {
      for (const row of rows) {
        read.push(row[0]);
        yield row;
      }
    } finally {
      closed = true;
    }
  }
  return {
    parsed: {
      headers: ['Name'],
      rowsAsync: rowsAsync(),
      getSourceRowNumber: positions
        ? (row: ReadonlyArray<unknown>) => positions[rows.findIndex((item) => item === row)]
        : undefined,
    },
    read,
    isClosed: () => closed,
  };
};

describe('countSourceRows', () => {
  it('counts the rows between two stored ones by their positions', async () => {
    const { parsed, isClosed } = streamedRows([2, 5, 1048576]);
    expect(await countSourceRows(parsed)).toBe(1048575);
    expect(isClosed()).toBe(true);
  });

  it('stops reading and closes the source once the limit is reached', async () => {
    const { parsed, read, isClosed } = streamedRows([1, 900, 1000]);
    expect(await countSourceRows(parsed, 100)).toBe(100);
    expect(read).toEqual(['a', 'b']);
    expect(isClosed()).toBe(true);
  });

  it('counts one by one when the source does not tell positions', async () => {
    expect(await countSourceRows(streamedRows().parsed)).toBe(3);
    expect(await countSourceRows({ headers: ['Name'], rows: [['a'], ['b']] })).toBe(2);
    expect(await countSourceRows({ headers: [] })).toBe(0);
  });

  it('takes the count the source already knows', async () => {
    const { parsed, read } = streamedRows([1, 2, 3]);
    expect(await countSourceRows({ ...parsed, rowCount: 7 })).toBe(7);
    expect(read).toEqual([]);
  });
});
