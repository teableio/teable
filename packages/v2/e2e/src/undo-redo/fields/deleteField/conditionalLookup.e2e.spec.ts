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
import { DeleteFieldCommand, getRandomString } from '@teable/v2-core';
import { beforeAll, describe, expect, it } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from '../../../shared/globalTestContext';
import {
  buildUndoRedoContext,
  executeRedo,
  executeUndo,
  getCommandBus,
} from '../../shared/undoRedoE2eTestKit';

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

  it('keeps cross-base conditional lookups reactive after undoing a filter field deletion', async () => {
    const nameId = createFieldId();
    const tagId = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T16586 Source ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
        { type: 'singleLineText', id: tagId, name: 'Tag' },
      ],
      views: [{ type: 'grid' }],
    });
    const first = await ctx.createRecord(source.id, { [nameId]: 'First', [tagId]: 'yes' });
    await ctx.createRecord(source.id, { [nameId]: 'Second', [tagId]: 'yes' });

    const { id: readerBaseId } = await ctx.createBase(`T16586 Base ${getRandomString(6)}`);
    const labelId = createFieldId();
    const lookupId = createFieldId();
    const editedId = createFieldId();
    const lookup = (fieldId: string, value: string) => ({
      type: 'conditionalLookup' as const,
      options: {
        baseId: ctx.baseId,
        foreignTableId: source.id,
        lookupFieldId: nameId,
        condition: {
          filter: {
            conjunction: 'and' as const,
            filterSet: [{ fieldId, operator: 'is' as const, value }],
          },
        },
      },
    });
    const reader = await ctx.createTable({
      baseId: readerBaseId,
      name: `T16586 Reader ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: labelId, name: 'Label', isPrimary: true },
        { id: lookupId, name: 'Matched', ...lookup(tagId, 'yes') },
        { id: editedId, name: 'Edited', ...lookup(tagId, 'yes') },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(reader.id, { [labelId]: 'row' });

    const read = async () =>
      (await ctx.listRecords(reader.id, { baseId: readerBaseId }))[0]!.fields;
    const dependents = async () => {
      const rows = await ctx.testContainer.metaDb
        .selectFrom('reference')
        .select('to_field_id')
        .where('from_field_id', '=', tagId)
        .execute();
      return rows.map((row) => row.to_field_id).sort();
    };
    const checkUpdates = async () => {
      await ctx.updateRecord(source.id, first.id, { [tagId]: 'no' });
      expect((await read())[lookupId]).toEqual(['Second']);
      await ctx.updateRecord(source.id, first.id, { [tagId]: 'yes' });
      const matches = (await read())[lookupId];
      expect(matches).toHaveLength(2);
      expect(matches).toEqual(expect.arrayContaining(['First', 'Second']));
    };

    expect(await dependents()).toEqual([lookupId, editedId].sort());
    await checkUpdates();
    await ctx.deleteField({ tableId: source.id, fieldId: tagId });
    expect(await dependents()).toEqual([]);
    // An independent edit in the reader base must survive undo on the source table.
    await ctx.updateField({
      tableId: reader.id,
      fieldId: editedId,
      field: lookup(nameId, 'First'),
    });
    await executeUndo(ctx, source.id);

    expect(await dependents()).toEqual([lookupId]);
    const restored = await ctx.listRecords(source.id);
    expect(restored.map((row) => row.fields[tagId])).toEqual(['yes', 'yes']);
    expect((await read())[editedId]).toEqual(['First']);
    await checkUpdates();

    // A new reader after an undo must also be captured by the next redo.
    await ctx.deleteField({ tableId: source.id, fieldId: tagId });
    await executeUndo(ctx, source.id);
    const lateId = createFieldId();
    await ctx.createField({
      baseId: readerBaseId,
      tableId: reader.id,
      field: { id: lateId, name: 'Late', ...lookup(tagId, 'yes') },
    });
    await executeRedo(ctx, source.id);
    expect(await dependents()).toEqual([]);
    await executeUndo(ctx, source.id);
    expect(await dependents()).toEqual([lookupId, lateId].sort());
    await ctx.updateRecord(source.id, first.id, { [tagId]: 'no' });
    expect((await read())[lateId]).toEqual(['Second']);
  });

  it('reconnects a cross-base filter only once all its inputs are restored', async () => {
    const name = createFieldId();
    const a = createFieldId();
    const b = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `T16586 Filters ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: name, name: 'Name', isPrimary: true },
        { type: 'singleLineText', id: a, name: 'A' },
        { type: 'singleLineText', id: b, name: 'B' },
      ],
      views: [{ type: 'grid' }],
    });
    const first = await ctx.createRecord(source.id, { [name]: 'First', [a]: 'yes', [b]: 'yes' });
    await ctx.createRecord(source.id, { [name]: 'Second', [a]: 'yes', [b]: 'no' });
    const { id: baseId } = await ctx.createBase(`T16586 Compound ${getRandomString(6)}`);
    const label = createFieldId();
    const lookup = createFieldId();
    const onlyA = createFieldId();
    const reader = await ctx.createTable({
      baseId,
      name: `T16586 Reader ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: label, name: 'Label', isPrimary: true },
        {
          type: 'conditionalLookup',
          id: lookup,
          name: 'Both',
          options: {
            baseId: ctx.baseId,
            foreignTableId: source.id,
            lookupFieldId: name,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [a, b].map((fieldId) => ({
                  fieldId,
                  operator: 'is' as const,
                  value: 'yes',
                })),
              },
            },
          },
        },
        {
          type: 'conditionalLookup',
          id: onlyA,
          name: 'Only A',
          options: {
            baseId: ctx.baseId,
            foreignTableId: source.id,
            lookupFieldId: name,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: a, operator: 'is', value: 'yes' }],
              },
            },
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    await ctx.createRecord(reader.id, { [label]: 'row' });
    const matches = async () => (await ctx.listRecords(reader.id, { baseId }))[0]!.fields[lookup];
    const predicateIds = async () => {
      const rows = await ctx.testContainer.metaDb
        .selectFrom('reference')
        .select('from_field_id')
        .where('to_field_id', '=', lookup)
        .where('from_field_id', 'in', [a, b])
        .execute();
      return rows.map((row) => row.from_field_id).sort();
    };
    expect(await matches()).toEqual(['First']);
    const otherWindow = 't16586-other-window';
    (
      await getCommandBus(ctx).execute(
        buildUndoRedoContext(otherWindow),
        DeleteFieldCommand.create({
          baseId: ctx.baseId,
          tableId: source.id,
          fieldId: b,
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();
    await ctx.deleteField({ tableId: source.id, fieldId: a });
    await executeUndo(ctx, source.id);
    expect(await predicateIds()).toEqual([]);
    expect((await matches()) ?? []).not.toContain('Second');
    expect((await ctx.listRecords(reader.id, { baseId }))[0]!.fields[onlyA]).toHaveLength(2);
    // Redo sees only the single-predicate reader. The deferred one must survive as well.
    await executeRedo(ctx, source.id);
    await executeUndo(ctx, source.id, otherWindow);
    expect(await predicateIds()).toEqual([]);
    await executeUndo(ctx, source.id);
    expect(await predicateIds()).toEqual([a, b].sort());
    expect(await matches()).toEqual(['First']);
    await ctx.updateRecord(source.id, first.id, { [a]: 'no' });
    expect((await matches()) ?? []).toEqual([]);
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
