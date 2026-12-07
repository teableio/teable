/**
 * Undoing the delete of a formula field restores the field and the
 * conditionalLookup that reads it in separate replay commands. The replay of
 * the conditionalLookup rebuilds the field from its definition, which clears
 * the hasError the delete stored, while its options compare equal. Skipping the
 * self-backfill there left the lookup null after the dependency was restored
 * (T8887). A replay must still refuse that backfill while a field the condition
 * reads is missing, or the computed SQL drops the predicate and writes
 * unfiltered values.
 */
import { getRandomString } from '@teable/v2-core';
import { beforeAll, describe, expect, it } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from '../../../shared/globalTestContext';
import { executeRedo, executeUndo } from '../../shared/undoRedoE2eTestKit';

const createFieldId = () => `fld${getRandomString(16)}`;

describe('undo-redo/deleteField conditionalLookup backfill (e2e)', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  it('refills the conditionalLookup after undoing the delete of its formula dependency', async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8887 Source ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
        {
          type: 'formula',
          id: sourceFormulaId,
          name: 'Upper Name',
          options: { expression: `UPPER({${sourceNameId}})` },
        },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(source.id, { [sourceNameId]: 'omega_tail' });

    const readerLabelId = createFieldId();
    const readerLookupId = createFieldId();
    const reader = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8887 Reader ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: readerLabelId, name: 'Label', isPrimary: true },
        {
          type: 'conditionalLookup',
          id: readerLookupId,
          name: 'Matched',
          options: {
            foreignTableId: source.id,
            lookupFieldId: sourceFormulaId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: sourceNameId, operator: 'is', value: 'omega_tail' }],
              },
            },
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(reader.id, { [readerLabelId]: 'row' });

    const readLookupValue = async () => {
      const records = await ctx.listRecords(reader.id);
      return records[0]?.fields[readerLookupId] ?? null;
    };

    expect(await readLookupValue()).toEqual(['OMEGA_TAIL']);

    await ctx.deleteField({ tableId: source.id, fieldId: sourceFormulaId });
    // The dependent recompute runs while its dependency is gone. The lookup has
    // to be empty here, otherwise the undo assertion would not prove the refill.
    expect(await readLookupValue()).toBeNull();

    await executeUndo(ctx, source.id);

    const sourceRecords = await ctx.listRecords(source.id);
    expect(sourceRecords[0]?.fields[sourceFormulaId]).toBe('OMEGA_TAIL');
    expect(await readLookupValue()).toEqual(['OMEGA_TAIL']);
  });

  it('keeps a filtered lookup empty when a replay cannot resolve its predicate', async () => {
    const sourceNameId = createFieldId();
    const sourceTagId = createFieldId();
    const sourceAmountId = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8887 Tagged Source ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
        { type: 'singleLineText', id: sourceTagId, name: 'Tag' },
        { type: 'number', id: sourceAmountId, name: 'Amount' },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecords(source.id, [
      {
        fields: {
          [sourceNameId]: 'included row',
          [sourceTagId]: 'included',
          [sourceAmountId]: 10,
        },
      },
      {
        fields: {
          [sourceNameId]: 'excluded row',
          [sourceTagId]: 'excluded',
          [sourceAmountId]: 20,
        },
      },
    ]);

    const readerLabelId = createFieldId();
    const readerLookupId = createFieldId();
    const condition = {
      filter: {
        conjunction: 'and' as const,
        filterSet: [{ fieldId: sourceTagId, operator: 'is' as const, value: 'included' }],
      },
    };
    const reader = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T8887 Tagged Reader ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: readerLabelId, name: 'Label', isPrimary: true },
        {
          type: 'conditionalLookup',
          id: readerLookupId,
          name: 'Included Amounts',
          options: {
            foreignTableId: source.id,
            lookupFieldId: sourceAmountId,
            condition,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(reader.id, { [readerLabelId]: 'row' });

    const readLookupValue = async () => {
      const records = await ctx.listRecords(reader.id);
      return records[0]?.fields[readerLookupId] ?? null;
    };

    expect(await readLookupValue()).toEqual([10]);

    await ctx.deleteField({ tableId: source.id, fieldId: sourceTagId });
    expect(await readLookupValue()).toBeNull();

    await ctx.updateField({
      tableId: reader.id,
      fieldId: readerLookupId,
      field: {
        type: 'conditionalLookup',
        options: {
          foreignTableId: source.id,
          lookupFieldId: sourceAmountId,
          condition,
          innerOptions: { formatting: { type: 'decimal', precision: 1 } },
        },
      },
    });

    await executeUndo(ctx, reader.id);
    await executeRedo(ctx, reader.id);

    // Tag is still gone, so the predicate cannot be evaluated. Replaying the
    // formatting update must not backfill the lookup without its filter.
    expect(await readLookupValue()).toBeNull();
  });
});
