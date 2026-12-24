import type { IQueryBus } from '@teable/v2-core';
import { domainError, err, ok } from '@teable/v2-core';
import { describe, expect, it, vi } from 'vitest';
import { areRecordsLinked, collectLinkPicks } from './link-picks';

const linkFieldId = `fld${'l'.repeat(16)}`;
const tableId = `tbl${'t'.repeat(16)}`;

describe('collectLinkPicks', () => {
  const pick = (cell: unknown, fieldsByTitle?: ReadonlySet<string>) =>
    collectLinkPicks([[[linkFieldId, cell]]], fieldsByTitle).get(linkFieldId);

  it.each([
    [{ id: 'rec1', title: 'Acme' }, ['rec1'], false],
    [[{ id: 'rec1' }, { id: 'rec2' }], ['rec1', 'rec2'], false],
    ['Acme', [], true],
    ['rec1', [], true],
    [['Acme', 'Globex'], [], true],
    [[{ id: 'rec1' }, 'Acme'], ['rec1'], true],
    [{ title: 'Acme' }, [], true],
    [[null], [], true],
  ])('tells ids from titles in %j', (cell, recordIds, byTitle) => {
    expect(pick(cell)).toEqual({ recordIds: new Set(recordIds), byTitle });
  });

  it.each([null, undefined, [], '', '  '])('picks nothing in an emptied cell (%j)', (cell) => {
    expect(pick(cell)).toBeUndefined();
  });

  it('takes an id for a title in a field the write fills by title', () => {
    const cell = [{ id: 'rec1', title: 'Acme' }];
    expect(pick(cell, new Set([linkFieldId]))?.byTitle).toBe(true);
    expect(pick(cell, new Set(['fldOther']))?.byTitle).toBe(false);
  });

  it('gathers the cells of a field over all rows', () => {
    const rows = [
      new Map<string, unknown>([[linkFieldId, [{ id: 'rec1' }]]]),
      new Map<string, unknown>([[linkFieldId, null]]),
      new Map<string, unknown>([[linkFieldId, 'Acme']]),
    ];
    expect(collectLinkPicks(rows).get(linkFieldId)).toEqual({
      recordIds: new Set(['rec1']),
      byTitle: true,
    });
  });
});

describe('areRecordsLinked', () => {
  /** A table whose rows link to the given records; a page holds as many rows as were asked for. */
  const tableOf = (cells: unknown[]) => {
    const execute = vi.fn(
      async (_context: unknown, query: { filter: unknown; pagination: unknown }) => {
        const { value } = query.filter as { value: string[] };
        const rows = cells.filter((cell) =>
          [cell].flat().some((item) => value.includes((item as { id: string }).id))
        );
        return ok({
          records: rows
            .slice(0, value.length)
            .map((cell, index) => ({ id: `row${index}`, fields: { [linkFieldId]: cell } })),
        });
      }
    );
    return {
      execute,
      reader: { queryBus: { execute } as unknown as IQueryBus, context: {} as never },
    };
  };
  const field = { tableId, id: linkFieldId, isMultiple: true };

  it('accepts records that rows of the table link to', async () => {
    const { reader, execute } = tableOf([[{ id: 'rec1' }, { id: 'rec2' }], { id: 'rec3' }]);

    await expect(areRecordsLinked(reader, field, new Set(['rec1', 'rec2', 'rec3']))).resolves.toBe(
      true
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('looks further when one record fills the page', async () => {
    const popular = Array.from({ length: 5 }, () => [{ id: 'rec1' }]);
    const { reader, execute } = tableOf([...popular, [{ id: 'rec2' }]]);

    await expect(areRecordsLinked(reader, field, new Set(['rec1', 'rec2']))).resolves.toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('refuses when any of the records is not linked', async () => {
    const { reader } = tableOf([[{ id: 'rec1' }]]);

    await expect(areRecordsLinked(reader, field, new Set(['rec1', 'recElsewhere']))).resolves.toBe(
      false
    );
  });

  it('does not turn a failed read into an answer', async () => {
    const execute = vi.fn(async () =>
      err(domainError.infrastructure({ message: 'no connection' }))
    );
    const reader = { queryBus: { execute } as unknown as IQueryBus, context: {} as never };

    await expect(areRecordsLinked(reader, field, new Set(['rec1']))).rejects.toThrow(
      'no connection'
    );
  });
});
