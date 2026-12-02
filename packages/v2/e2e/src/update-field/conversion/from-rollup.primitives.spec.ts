/**
 * E2E: converting a rollup (or conditional rollup) to a basic field must keep
 * the stored rollup cells. Regression for T8831 — the conversion used to drop
 * the column and recreate it empty, so every rollup value became null and any
 * formula reading it fell back to 0.
 */
/* eslint-disable @typescript-eslint/naming-convention */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from '../../shared/globalTestContext';

describe('[T8831] update-field: rollup → basic field keeps values', () => {
  let ctx: SharedTestContext;
  let hostTableId: string;
  let foreignTableId: string;
  let recordId: string;
  let sumToNumberId: string;
  let sumToTextId: string;
  let concatToTextId: string;
  let countToTextId: string;
  let formulaFieldId: string;
  let fieldIdCounter = 0;

  const createFieldId = () => {
    const suffix = fieldIdCounter.toString(36).padStart(16, '0');
    fieldIdCounter += 1;
    return `fld${suffix}`;
  };

  const readCell = async (fieldId: string) => {
    const records = await ctx.listRecords(hostTableId);
    return records.find((record) => record.id === recordId)?.fields[fieldId];
  };

  const createRollup = async (
    name: string,
    expression: string,
    lookupFieldId: string,
    linkFieldId: string
  ) => {
    const fieldId = createFieldId();
    await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTableId,
      field: {
        type: 'rollup',
        id: fieldId,
        name,
        options: { expression },
        config: { linkFieldId, foreignTableId, lookupFieldId },
      },
    });
    return fieldId;
  };

  beforeAll(async () => {
    ctx = await getSharedTestContext();

    const foreignPrimaryFieldId = createFieldId();
    const foreignAmountFieldId = createFieldId();
    const foreignTable = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Rollup Conversion Foreign',
      fields: [
        { type: 'singleLineText', id: foreignPrimaryFieldId, name: 'Name', isPrimary: true },
        { type: 'number', id: foreignAmountFieldId, name: 'Amount' },
      ],
    });
    foreignTableId = foreignTable.id;

    const foreignRecords = await ctx.createRecords(foreignTableId, [
      { fields: { [foreignPrimaryFieldId]: 'e1', [foreignAmountFieldId]: 10 } },
      { fields: { [foreignPrimaryFieldId]: 'e2', [foreignAmountFieldId]: 20 } },
    ]);

    const hostTable = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Rollup Conversion Host',
      fields: [{ type: 'singleLineText', name: 'Host Name', isPrimary: true }],
    });
    hostTableId = hostTable.id;

    const withLink = await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTableId,
      field: {
        type: 'link',
        id: createFieldId(),
        name: 'Foreign Link',
        options: {
          relationship: 'manyMany',
          foreignTableId,
          lookupFieldId: foreignPrimaryFieldId,
          isOneWay: true,
        },
      },
    });
    const linkFieldId = withLink.fields.find((field) => field.name === 'Foreign Link')!.id;

    const hostRecord = await ctx.createRecord(hostTableId, {
      [hostTable.fields.find((field) => field.isPrimary)!.id]: 'p1',
      [linkFieldId]: foreignRecords.map((record) => ({ id: record.id })),
    });
    recordId = hostRecord.id;

    sumToNumberId = await createRollup(
      'sum_to_number',
      'sum({values})',
      foreignAmountFieldId,
      linkFieldId
    );
    sumToTextId = await createRollup(
      'sum_to_text',
      'sum({values})',
      foreignAmountFieldId,
      linkFieldId
    );
    concatToTextId = await createRollup(
      'concat_to_text',
      'concatenate({values})',
      foreignPrimaryFieldId,
      linkFieldId
    );
    countToTextId = await createRollup(
      'count_to_text',
      'countall({values})',
      foreignAmountFieldId,
      linkFieldId
    );

    formulaFieldId = createFieldId();
    await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTableId,
      field: {
        type: 'formula',
        id: formulaFieldId,
        name: 'double_sum',
        options: { expression: `{${sumToNumberId}} * 2` },
      },
    });
  });

  afterAll(async () => {
    if (hostTableId) await ctx.deleteTable(hostTableId).catch(() => undefined);
    if (foreignTableId) await ctx.deleteTable(foreignTableId).catch(() => undefined);
  });

  test('keeps sum/countall/concatenate rollup cells and the dependent formula', async () => {
    expect(await readCell(sumToNumberId)).toBe(30);
    expect(await readCell(sumToTextId)).toBe(30);
    expect(await readCell(concatToTextId)).toBe('e1, e2');
    expect(await readCell(countToTextId)).toBe(2);
    expect(Number(await readCell(formulaFieldId))).toBe(60);

    const convSumNumber = await ctx.updateField({
      tableId: hostTableId,
      fieldId: sumToNumberId,
      field: { type: 'number' },
    });
    const convSumText = await ctx.updateField({
      tableId: hostTableId,
      fieldId: sumToTextId,
      field: { type: 'singleLineText' },
    });
    const convConcatText = await ctx.updateField({
      tableId: hostTableId,
      fieldId: concatToTextId,
      field: { type: 'singleLineText' },
    });
    const convCountText = await ctx.updateField({
      tableId: hostTableId,
      fieldId: countToTextId,
      field: { type: 'singleLineText' },
    });

    expect(convSumNumber.fields.find((field) => field.id === sumToNumberId)?.type).toBe('number');
    expect(convSumText.fields.find((field) => field.id === sumToTextId)?.type).toBe(
      'singleLineText'
    );
    expect(convConcatText.fields.find((field) => field.id === concatToTextId)?.type).toBe(
      'singleLineText'
    );
    expect(convCountText.fields.find((field) => field.id === countToTextId)?.type).toBe(
      'singleLineText'
    );

    expect(await readCell(sumToNumberId)).toBe(30);
    expect(await readCell(sumToTextId)).toBe('30');
    expect(await readCell(concatToTextId)).toBe('e1, e2');
    expect(await readCell(countToTextId)).toBe('2');
    expect(Number(await readCell(formulaFieldId))).toBe(60);
  });
});
