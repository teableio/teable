import { expect, it } from 'vitest';
import { getSharedTestContext } from './shared/globalTestContext';

it('saves invalid patterns and clears only their REGEXP_REPLACE results', async () => {
  const ctx = await getSharedTestContext();
  const patternId = 'fldRegexPattern0001';
  const resultId = 'fldRegexResult00001';
  const literalId = 'fldRegexLiteral0001';
  const table = await ctx.createTable({
    baseId: ctx.baseId,
    name: 'Invalid regular expressions',
    fields: [
      { type: 'singleLineText', id: patternId, name: 'Pattern', isPrimary: true },
      {
        type: 'formula',
        id: resultId,
        name: 'Replacement',
        options: { expression: `REGEXP_REPLACE("abc", {${patternId}}, "x")` },
      },
      {
        type: 'formula',
        id: literalId,
        name: 'Invalid literal',
        options: { expression: 'REGEXP_REPLACE("abc", "(", "x")' },
      },
    ],
    views: [{ type: 'grid' }],
  });
  const cases = new Map<string, string | null>([
    ['(', null],
    ['[', null],
    ['[0-9', null],
    ['*', null],
    ['a{2,1}', null],
    ['(?<n>a)', null],
    ['[ac]', 'xbx'],
    ['b', 'axc'],
  ]);
  await ctx.createRecords(
    table.id,
    Array.from(cases.keys(), (pattern) => ({ fields: { [patternId]: pattern } }))
  );
  const readRows = async () => {
    await ctx.drainOutbox();
    return ctx.listRecords(table.id);
  };
  const rows = await readRows();
  const byPattern = new Map(rows.map((row) => [row.fields[patternId], row]));
  expect(byPattern.size).toBe(cases.size);
  for (const [pattern, expected] of cases) {
    const row = byPattern.get(pattern);
    expect(row, pattern).toBeDefined();
    expect(row?.fields[literalId] ?? null).toBeNull();
    expect(row?.fields[resultId] ?? null, pattern).toBe(expected);
  }

  const record = byPattern.get('b')!;
  await ctx.updateRecord(table.id, record.id, { [patternId]: '(' });
  const readUpdated = async () => (await readRows()).find((row) => row.id === record.id)?.fields;
  const updated = await readUpdated();
  expect(updated?.[patternId]).toBe('(');
  expect(updated?.[resultId] ?? null).toBeNull();
  await ctx.updateRecord(table.id, record.id, { [patternId]: 'b' });
  expect((await readUpdated())?.[resultId]).toBe('axc');
}, 30000);
