import { getRandomString } from '@teable/v2-core';
import { expect, it } from 'vitest';

import { getSharedTestContext } from './shared/globalTestContext';
import { executeUndo } from './undo-redo/shared/undoRedoE2eTestKit';

const fieldId = () => `fld${getRandomString(16)}`;

it.each(['separate table', 'same table'])(
  'keeps every linked conditional rollup value after recomputation and undo (%s, T16524)',
  async (layout) => {
    const ctx = await getSharedTestContext();
    const { baseId } = ctx;
    const name = fieldId();
    const quantity = fieldId();
    const total = fieldId();
    const link = fieldId();
    const lookup = fieldId();
    const details = await ctx.createTable({
      baseId,
      name: `Details ${layout}`,
      fields: [
        { type: 'singleLineText', id: name, name: 'Name', isPrimary: true },
        { type: 'number', id: quantity, name: 'Quantity' },
      ],
    });
    const [a, b] = await ctx.createRecords(details.id, [
      { fields: { [name]: 'A' } },
      { fields: { [name]: 'B', [quantity]: 2 } },
    ]);
    await ctx.createField({
      baseId,
      tableId: details.id,
      field: {
        type: 'conditionalRollup',
        id: total,
        name: 'Total',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId: details.id,
          lookupFieldId: quantity,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: quantity, operator: 'isNotEmpty', value: null }],
            },
          },
        },
      },
    });
    // A contributes nothing to the sum but still has the same total as B.
    expect((await ctx.listRecords(details.id)).map((row) => row.fields[total])).toEqual([2, 2]);

    const host =
      layout === 'same table'
        ? details
        : await ctx.createTable({
            baseId,
            name: 'Host',
            fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
          });
    await ctx.createField({
      baseId,
      tableId: host.id,
      field: {
        type: 'link',
        id: link,
        name: 'Details',
        options: {
          relationship: 'manyMany',
          isOneWay: true,
          foreignTableId: details.id,
          lookupFieldId: name,
        },
      },
    });
    const hosts = await ctx.createRecords(host.id, [
      { fields: { [link]: [{ id: a.id }] } },
      { fields: { [link]: [{ id: b.id }] } },
      { fields: { [link]: [{ id: a.id }, { id: b.id }] } },
    ]);
    await ctx.createField({
      baseId,
      tableId: host.id,
      field: {
        type: 'lookup',
        id: lookup,
        name: 'Totals',
        options: { linkFieldId: link, foreignTableId: details.id, lookupFieldId: total },
      },
    });
    const values = async () => {
      const rows = await ctx.listRecords(host.id);
      return hosts.map(({ id }) => rows.find((row) => row.id === id)?.fields[lookup]);
    };
    expect(await values()).toEqual([[2], [2], [2, 2]]);
    await ctx.updateRecord(details.id, b.id, { [quantity]: 5 });
    expect(await values()).toEqual([[5], [5], [5, 5]]);

    await ctx.updateRecord(host.id, hosts[0].id, { [link]: null });
    expect((await values())[0] ?? null).toBeNull();
    await ctx.updateRecord(host.id, hosts[0].id, { [link]: [{ id: a.id }] });
    expect(await values()).toEqual([[5], [5], [5, 5]]);

    await ctx.deleteField({ tableId: host.id, fieldId: lookup });
    await executeUndo(ctx, host.id);
    const restored = (await ctx.getTableById(host.id)).fields.find((field) => field.id === lookup);
    expect(restored?.lookupOptions).toMatchObject({ linkFieldId: link, lookupFieldId: total });
    expect(restored?.lookupOptions?.filter).toBeUndefined();
    await ctx.updateRecord(details.id, b.id, { [quantity]: 7 });
    expect(await values()).toEqual([[7], [7], [7, 7]]);
  }
);
