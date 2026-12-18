import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

const valueFieldId = 'fldInvalidNumVal001';
const nameFieldId = 'fldInvalidNumName01';

/** `expected` is the result for -4, which PostgreSQL rejects in all of these functions. */
const formulas = [
  {
    id: 'fldInvalidNumSqrt01',
    name: 'Sqrt',
    expression: `SQRT({${valueFieldId}})`,
    expected: null,
  },
  {
    id: 'fldInvalidNumLog001',
    name: 'Log',
    expression: `LOG({${valueFieldId}}, 2)`,
    expected: null,
  },
  {
    id: 'fldInvalidNumPower1',
    name: 'Power',
    expression: `POWER({${valueFieldId}}, 0.5)`,
    expected: null,
  },
  {
    id: 'fldInvalidNumMid001',
    name: 'Mid',
    expression: `MID("banana", 1, {${valueFieldId}})`,
    expected: '',
  },
  {
    id: 'fldInvalidNumRepl01',
    name: 'Replace',
    expression: `REPLACE("banana", {${valueFieldId}}, 1, "x")`,
    expected: 'xbanana',
  },
];

describe('v2 formulas with numeric arguments PostgreSQL would reject (e2e)', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  }, 30000);

  const expectFormulaResults = async (tableId: string, recordId: string) => {
    const record = (await ctx.listRecords(tableId)).find((item) => item.id === recordId);
    expect(record?.fields[valueFieldId]).toBe(-4);
    for (const formula of formulas) {
      expect(record?.fields[formula.id] ?? null, formula.name).toBe(formula.expected);
    }
  };

  it('saves the record, and adds the formulas to a table that has such a value', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'v2 formula invalid numeric arguments',
      fields: [
        { type: 'singleLineText', id: nameFieldId, name: 'Name', isPrimary: true },
        { type: 'number', id: valueFieldId, name: 'Value' },
      ],
      views: [{ type: 'grid' }],
    });
    const existing = await ctx.createRecord(table.id, { [valueFieldId]: -4 });

    for (const { id, name, expression } of formulas) {
      await ctx.createField({
        baseId: ctx.baseId,
        tableId: table.id,
        field: { type: 'formula', id, name, options: { expression } },
      });
    }
    await ctx.drainOutbox();
    await expectFormulaResults(table.id, existing.id);

    const inserted = await ctx.createRecord(table.id, { [valueFieldId]: -4 });
    const updated = await ctx.createRecord(table.id, { [valueFieldId]: 4 });
    await ctx.updateRecord(table.id, updated.id, { [valueFieldId]: -4 });
    await ctx.drainOutbox();
    await expectFormulaResults(table.id, inserted.id);
    await expectFormulaResults(table.id, updated.id);
  });
});
