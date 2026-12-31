import { FieldId } from '@teable/v2-core';
import { beforeAll, describe, expect, it } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from '../../../shared/globalTestContext';
import { executeRedo, executeUndo, findFieldId } from '../../shared/undoRedoE2eTestKit';

describe('undo-redo/updateField complex cases (e2e)', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  describe.each(['lookup', 'conditionalLookup'] as const)('%s display options', (type) => {
    it.each([
      {
        kind: 'number',
        source: { type: 'number', options: { formatting: { type: 'decimal', precision: 2 } } },
        original: { type: 'decimal', precision: 1 },
        edited: { type: 'decimal', precision: 4 },
      },
      {
        kind: 'date',
        source: {
          type: 'date',
          options: { formatting: { date: 'YYYY-MM-DD', time: 'None', timeZone: 'utc' } },
        },
        original: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
        edited: { date: 'YYYY-MM-DD', time: 'None', timeZone: 'utc' },
      },
    ] as const)('restores $kind formatting after edits and conversion to text', async (example) => {
      const source = await ctx.createTable({
        baseId: ctx.baseId,
        name: `Source ${type} ${example.kind}`,
        fields: [
          { type: 'singleLineText', name: 'Key', isPrimary: true },
          { ...example.source, name: 'Value' },
        ],
      });
      const foreignTableId = source.id;
      const keyId = findFieldId(source, 'Key');
      const lookupFieldId = findFieldId(source, 'Value');
      const linkFieldId = FieldId.mustGenerate().toString();
      const fieldId = FieldId.mustGenerate().toString();
      const field =
        type === 'lookup'
          ? {
              type,
              isMultipleCellValue: false,
              options: { foreignTableId, lookupFieldId, linkFieldId },
            }
          : {
              type,
              options: {
                foreignTableId,
                lookupFieldId,
                condition: {
                  filter: {
                    conjunction: 'and' as const,
                    filterSet: [{ fieldId: keyId, operator: 'is' as const, value: 'match' }],
                  },
                },
              },
            };
      const original = {
        formatting: example.original,
        ...(type === 'lookup' && example.kind === 'number'
          ? { showAs: { type: 'bar', color: 'blueBright', showValue: true, maxValue: 100 } }
          : {}),
      };
      const host = await ctx.createTable({
        baseId: ctx.baseId,
        name: `Host ${type} ${example.kind}`,
        fields: [
          { type: 'singleLineText', name: 'Name', isPrimary: true },
          {
            type: 'link',
            id: linkFieldId,
            name: 'Source',
            options: {
              foreignTableId,
              relationship: 'manyOne',
              lookupFieldId: keyId,
              isOneWay: true,
            },
          },
          { ...field, id: fieldId, name: 'Result', innerOptions: original },
        ],
      });
      const read = async () =>
        (await ctx.getTableById(host.id)).fields.find((item) => item.id === fieldId);
      const identity = {
        type: example.kind,
        isLookup: true,
        ...(type === 'lookup' ? { isMultipleCellValue: false } : {}),
        [type === 'lookup' ? 'lookupOptions' : 'conditionalLookupOptions']: { lookupFieldId },
      };
      const target = { tableId: host.id, fieldId };
      expect(await read()).toMatchObject({ ...identity, options: original });

      await ctx.updateField({ ...target, field: { type: 'singleLineText' } });
      expect(await read()).toMatchObject({ type: 'singleLineText' });
      await executeUndo(ctx, host.id);
      expect(await read()).toMatchObject({ ...identity, options: original });

      const edited = { formatting: example.edited };
      await ctx.updateField({
        ...target,
        field:
          type === 'lookup'
            ? { type, updateMode: 'full', options: field.options, innerOptions: edited }
            : { type, options: { innerOptions: edited } },
      });
      expect(await read()).toMatchObject({ ...identity, options: edited });
      await executeUndo(ctx, host.id);
      expect(await read()).toMatchObject({ ...identity, options: original });
      await executeRedo(ctx, host.id);
      expect(await read()).toMatchObject({ ...identity, options: edited });

      if (type === 'lookup' && example.kind === 'date') {
        await ctx.updateField({ ...target, field: { name: 'Renamed' } });
        await ctx.updateField({
          tableId: source.id,
          fieldId: lookupFieldId,
          field: { type: 'number', options: { formatting: { type: 'decimal', precision: 2 } } },
        });
        await executeUndo(ctx, host.id);
        expect(await read()).toMatchObject({
          name: 'Result',
          type: 'number',
          isLookup: true,
          options: { formatting: { type: 'decimal', precision: 2 } },
        });
      }
    });
  });

  it('keeps existing and new link titles in sync across lookup format undo and redo', async () => {
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Prices',
      fields: [
        { type: 'singleLineText', name: 'Key', isPrimary: true },
        {
          type: 'number',
          name: 'Price',
          options: { formatting: { type: 'decimal', precision: 2 } },
        },
      ],
    });
    const lookupFieldId = findFieldId(source, 'Price');
    const price = await ctx.createRecord(source.id, { [lookupFieldId]: 42.36 });
    const linkFieldId = FieldId.mustGenerate().toString();
    const fieldId = FieldId.mustGenerate().toString();
    const orders = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Orders',
      fields: [
        { type: 'singleLineText', name: 'Key', isPrimary: true },
        {
          type: 'link',
          id: linkFieldId,
          name: 'Price',
          options: {
            relationship: 'manyOne',
            foreignTableId: source.id,
            lookupFieldId: findFieldId(source, 'Key'),
            isOneWay: true,
          },
        },
        {
          type: 'lookup',
          id: fieldId,
          name: 'Amount',
          isMultipleCellValue: false,
          options: { foreignTableId: source.id, lookupFieldId, linkFieldId },
          innerOptions: { formatting: { type: 'decimal', precision: 1 } },
        },
      ],
    });
    const order = await ctx.createRecord(orders.id, { [linkFieldId]: { id: price.id } });
    await ctx.drainOutbox();
    const shipments = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Shipments',
      fields: [
        { type: 'singleLineText', name: 'Key', isPrimary: true },
        {
          type: 'link',
          name: 'Order',
          options: {
            relationship: 'manyOne',
            foreignTableId: orders.id,
            lookupFieldId: fieldId,
            isOneWay: true,
          },
        },
      ],
    });
    const orderLink = findFieldId(shipments, 'Order');
    const ship = () => ctx.createRecord(shipments.id, { [orderLink]: { id: order.id } });
    const existing = await ship();
    const checkTitles = async (title: string) => {
      const fresh = await ship();
      const rows = await ctx.listRecords(shipments.id);
      for (const id of [existing.id, fresh.id]) {
        expect(rows.find((row) => row.id === id)?.fields[orderLink]).toMatchObject({
          id: order.id,
          title,
        });
      }
    };
    await ctx.updateField({
      tableId: orders.id,
      fieldId,
      field: {
        type: 'lookup',
        innerOptions: { formatting: { type: 'decimal', precision: 4 } },
      },
    });
    await checkTitles('42.3600');
    await executeUndo(ctx, orders.id);
    await checkTitles('42.4');
    await executeRedo(ctx, orders.id);
    await checkTitles('42.3600');
  });
  it('keeps the date array when undoing a multi-value lookup format edit', async () => {
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Lookup date source',
      fields: [
        { type: 'singleLineText', name: 'Key', isPrimary: true },
        { type: 'date', name: 'Date' },
      ],
    });
    const lookupFieldId = findFieldId(source, 'Date');
    const date = '2026-12-01T10:30:00.000Z';
    const match = await ctx.createRecord(source.id, {
      [findFieldId(source, 'Key')]: 'match',
      [lookupFieldId]: date,
    });
    const linkFieldId = FieldId.mustGenerate().toString();
    const fieldId = FieldId.mustGenerate().toString();
    const formatting = { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' };
    const host = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Lookup date array',
      fields: [
        { type: 'singleLineText', name: 'Name', isPrimary: true },
        {
          type: 'link',
          id: linkFieldId,
          name: 'Links',
          options: {
            foreignTableId: source.id,
            relationship: 'manyMany',
            lookupFieldId: findFieldId(source, 'Key'),
            isOneWay: true,
          },
        },
        {
          type: 'lookup',
          id: fieldId,
          name: 'Dates',
          isMultipleCellValue: true,
          options: { foreignTableId: source.id, linkFieldId, lookupFieldId },
          innerOptions: { formatting },
        },
      ],
    });
    await ctx.createRecord(host.id, { [linkFieldId]: [{ id: match.id }] });
    expect((await ctx.listRecords(host.id))[0]?.fields[fieldId]).toEqual([date]);
    await ctx.updateField({
      tableId: host.id,
      fieldId,
      field: { type: 'lookup', innerOptions: { formatting: { ...formatting, time: 'None' } } },
    });
    const edited = await ctx.getTableById(host.id);
    expect(edited.fields.find((item) => item.id === fieldId)).toMatchObject({
      options: { formatting: { time: 'None' } },
    });
    await executeUndo(ctx, host.id);
    const restored = await ctx.getTableById(host.id);
    expect(restored.fields.find((item) => item.id === fieldId)).toMatchObject({
      isMultipleCellValue: true,
      options: { formatting },
    });
    expect((await ctx.listRecords(host.id))[0]?.fields[fieldId]).toEqual([date]);
  });

  it('undoes and redoes select option rename via update field', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Undo E2E UpdateField Option Rename',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'singleSelect',
          name: 'Status',
          options: {
            choices: [{ id: 'opt-open', name: 'Open', color: 'blueBright' }],
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const titleFieldId = table.fields.find((field) => field.isPrimary)?.id ?? '';
    const statusField = table.fields.find((field) => field.name === 'Status');
    const statusFieldId = statusField?.id ?? '';
    const openChoice = (
      statusField?.options as { choices?: Array<{ id: string; name: string; color: string }> }
    )?.choices?.[0];
    if (!openChoice) {
      throw new Error('Missing initial status option');
    }

    const record = await ctx.createRecord(table.id, {
      [titleFieldId]: 'R1',
      [statusFieldId]: 'Open',
    });

    await ctx.updateField({
      baseId: ctx.baseId,
      tableId: table.id,
      fieldId: statusFieldId,
      field: {
        options: {
          choices: [{ ...openChoice, name: 'In Progress' }],
        },
      },
    });

    let updatedTable = await ctx.getTableById(table.id);
    expect(
      (
        (
          updatedTable.fields.find((field) => field.id === statusFieldId)?.options as {
            choices?: Array<{ name: string }>;
          }
        )?.choices ?? []
      ).map((choice) => choice.name)
    ).toEqual(['In Progress']);
    expect(
      (await ctx.listRecords(table.id)).find((item) => item.id === record.id)?.fields[statusFieldId]
    ).toBe('In Progress');

    await executeUndo(ctx, table.id);
    updatedTable = await ctx.getTableById(table.id);
    expect(
      (
        (
          updatedTable.fields.find((field) => field.id === statusFieldId)?.options as {
            choices?: Array<{ name: string }>;
          }
        )?.choices ?? []
      ).map((choice) => choice.name)
    ).toEqual(['Open']);
    expect(
      (await ctx.listRecords(table.id)).find((item) => item.id === record.id)?.fields[statusFieldId]
    ).toBe('Open');

    await executeRedo(ctx, table.id);
    updatedTable = await ctx.getTableById(table.id);
    expect(
      (
        (
          updatedTable.fields.find((field) => field.id === statusFieldId)?.options as {
            choices?: Array<{ name: string }>;
          }
        )?.choices ?? []
      ).map((choice) => choice.name)
    ).toEqual(['In Progress']);
    expect(
      (await ctx.listRecords(table.id)).find((item) => item.id === record.id)?.fields[statusFieldId]
    ).toBe('In Progress');
  });

  it('undoes and redoes field type conversion with multiple record values', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Undo E2E UpdateField Type Conversion',
      fields: [{ type: 'singleLineText', name: 'Title', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const titleFieldId = table.fields.find((field) => field.isPrimary)?.id ?? '';
    const scoreFieldId = `fld${'s'.repeat(16)}`;

    await ctx.createField({
      baseId: ctx.baseId,
      tableId: table.id,
      field: {
        id: scoreFieldId,
        type: 'singleLineText',
        name: 'Score',
      },
    });

    const records = await Promise.all([
      ctx.createRecord(table.id, {
        [titleFieldId]: 'R1',
        [scoreFieldId]: '42',
      }),
      ctx.createRecord(table.id, {
        [titleFieldId]: 'R2',
        [scoreFieldId]: '7',
      }),
      ctx.createRecord(table.id, {
        [titleFieldId]: 'R3',
        [scoreFieldId]: '100',
      }),
    ]);

    await ctx.updateField({
      baseId: ctx.baseId,
      tableId: table.id,
      fieldId: scoreFieldId,
      field: { type: 'number' },
    });

    let listedRecords = await ctx.listRecords(table.id);
    expect(
      records.map(
        (record) => listedRecords.find((item) => item.id === record.id)?.fields[scoreFieldId]
      )
    ).toEqual([42, 7, 100]);

    await executeUndo(ctx, table.id);
    let updatedTable = await ctx.getTableById(table.id);
    expect(updatedTable.fields.find((field) => field.id === scoreFieldId)?.type).toBe(
      'singleLineText'
    );
    listedRecords = await ctx.listRecords(table.id);
    expect(
      records.map(
        (record) => listedRecords.find((item) => item.id === record.id)?.fields[scoreFieldId]
      )
    ).toEqual(['42', '7', '100']);

    await executeRedo(ctx, table.id);
    updatedTable = await ctx.getTableById(table.id);
    expect(updatedTable.fields.find((field) => field.id === scoreFieldId)?.type).toBe('number');
    listedRecords = await ctx.listRecords(table.id);
    expect(
      records.map(
        (record) => listedRecords.find((item) => item.id === record.id)?.fields[scoreFieldId]
      )
    ).toEqual([42, 7, 100]);
  });

  // Value-preserving conversion: the snapshot carries no record values, so
  // undo/redo must restore field meta (type + choices) while every stored
  // cell keeps its text verbatim.
  it('undoes and redoes a singleSelect to text conversion without record snapshots', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Undo E2E UpdateField Select To Text',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'singleSelect',
          name: 'Status',
          options: {
            choices: [
              { id: 'opt-todo', name: 'Todo', color: 'blueBright' },
              { id: 'opt-done', name: 'Done', color: 'greenBright' },
            ],
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const titleFieldId = table.fields.find((field) => field.isPrimary)?.id ?? '';
    const statusFieldId = table.fields.find((field) => field.name === 'Status')?.id ?? '';

    const records = await Promise.all([
      ctx.createRecord(table.id, { [titleFieldId]: 'R1', [statusFieldId]: 'Todo' }),
      ctx.createRecord(table.id, { [titleFieldId]: 'R2', [statusFieldId]: 'Done' }),
      ctx.createRecord(table.id, { [titleFieldId]: 'R3' }),
    ]);
    const expectStatusValues = async (expected: ReadonlyArray<string | null>) => {
      const listedRecords = await ctx.listRecords(table.id);
      expect(
        records.map(
          (record) =>
            listedRecords.find((item) => item.id === record.id)?.fields[statusFieldId] ?? null
        )
      ).toEqual(expected);
    };

    await ctx.updateField({
      baseId: ctx.baseId,
      tableId: table.id,
      fieldId: statusFieldId,
      field: { type: 'singleLineText' },
    });

    let updatedTable = await ctx.getTableById(table.id);
    expect(updatedTable.fields.find((field) => field.id === statusFieldId)?.type).toBe(
      'singleLineText'
    );
    await expectStatusValues(['Todo', 'Done', null]);

    await executeUndo(ctx, table.id);
    updatedTable = await ctx.getTableById(table.id);
    const undoneField = updatedTable.fields.find((field) => field.id === statusFieldId);
    expect(undoneField?.type).toBe('singleSelect');
    expect(
      ((undoneField?.options as { choices?: Array<{ name: string }> })?.choices ?? []).map(
        (choice) => choice.name
      )
    ).toEqual(expect.arrayContaining(['Todo', 'Done']));
    await expectStatusValues(['Todo', 'Done', null]);

    await executeRedo(ctx, table.id);
    updatedTable = await ctx.getTableById(table.id);
    expect(updatedTable.fields.find((field) => field.id === statusFieldId)?.type).toBe(
      'singleLineText'
    );
    await expectStatusValues(['Todo', 'Done', null]);
  });
});
