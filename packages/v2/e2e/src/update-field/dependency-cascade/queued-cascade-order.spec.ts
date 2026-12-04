/**
 * A field change backfills its dependents table by table. A backfill of several fields, or of a
 * large table, goes through the outbox and runs after the change has committed. The tables that
 * read from it have to wait for it, or they keep values from before the change (T8826).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createStandaloneExecutionContext } from '@teable/v2-container-node-test';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import { getRandomString } from '@teable/v2-core';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createE2eTestContainer } from '../../shared/createE2eTestContainer';
import { createE2eRequestClient } from '../../shared/globalTestContext';

const createFieldId = () => `fld${getRandomString(16)}`;

const createContext = async () => {
  const testContainer = await createE2eTestContainer({
    // One record per batch, so that a stage is not over after its first batch.
    computedUpdate: { outboxConfig: { fieldBackfillBatchSize: 1 } },
  });
  const executionContext = await createStandaloneExecutionContext(testContainer);
  const app = express();
  app.use(
    createV2ExpressRouter({
      createContainer: () => testContainer.container,
      createExecutionContext: () => executionContext,
    })
  );
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  // Draining the outbox takes longer than the idle timeout of a connection fetch may reuse.
  server.keepAliveTimeout = 0;
  const baseId = testContainer.baseId.toString();
  const drainOutbox = async () => {
    await testContainer.processOutbox();
  };
  return {
    baseId,
    drainOutbox,
    ...createE2eRequestClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      baseId,
      drainOutbox,
    }),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await testContainer.dispose();
    },
  };
};

type TableRef = { tableId: string; nameId: string; recordIds: string[] };

describe('update-field: dependents of a queued backfill', () => {
  let ctx: Awaited<ReturnType<typeof createContext>>;

  beforeAll(async () => {
    ctx = await createContext();
  }, 120_000);

  afterAll(() => ctx?.close());

  /** A table whose `count` records read `lookupFieldId` from one source record each. */
  const createReader = async (name: string, source: TableRef, lookupFieldId: string) => {
    const [nameId, linkId, lookupId] = [createFieldId(), createFieldId(), createFieldId()];
    const { id: tableId } = await ctx.createTable({
      baseId: ctx.baseId,
      name,
      fields: [
        { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
        {
          type: 'link',
          id: linkId,
          name: 'Source',
          options: {
            relationship: 'manyOne',
            foreignTableId: source.tableId,
            lookupFieldId: source.nameId,
          },
        },
        {
          type: 'lookup',
          id: lookupId,
          name: 'Value',
          options: { linkFieldId: linkId, foreignTableId: source.tableId, lookupFieldId },
        },
      ],
    });
    const records = await ctx.createRecords(
      tableId,
      source.recordIds.map((id) => ({ fields: { [nameId]: name, [linkId]: { id } } }))
    );
    const recordIds = records.map((record) => record.id);
    return { tableId, nameId, recordIds, lookupId };
  };

  const readCells = async (table: TableRef, fieldId: string) => {
    const records = await ctx.listRecords(table.tableId);
    return table.recordIds.map((id) => records.find((record) => record.id === id)?.fields[fieldId]);
  };

  /** Products whose code is a formula that two more formulas follow. */
  const createProducts = async () => {
    const [nameId, codeId, labelId, barcodeId] = Array.from({ length: 4 }, createFieldId);
    const { id: tableId } = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Products',
      fields: [
        { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
        {
          type: 'formula',
          id: codeId,
          name: 'Code',
          options: { expression: `UPPER({${nameId}})` },
        },
        {
          type: 'formula',
          id: labelId,
          name: 'Label',
          options: { expression: `CONCATENATE({${codeId}}, "-label")` },
        },
        {
          type: 'formula',
          id: barcodeId,
          name: 'Barcode',
          options: { expression: `CONCATENATE({${codeId}}, "-barcode")` },
        },
      ],
    });
    const records = await ctx.createRecords(
      tableId,
      ['One', 'Two', 'Three'].map((name) => ({ fields: { [nameId!]: name } }))
    );
    return {
      tableId,
      nameId: nameId!,
      labelId: labelId!,
      barcodeId: barcodeId!,
      recordIds: records.map((record) => record.id),
      useLowerCase: () =>
        ctx.updateField({
          tableId,
          fieldId: codeId!,
          field: { type: 'formula', options: { expression: `LOWER({${nameId}})` } },
        }),
    };
  };

  it('updates the tables behind it in order', async () => {
    const products = await createProducts();
    const orders = await createReader('Orders', products, products.labelId);
    const shipments = await createReader('Shipments', orders, orders.lookupId);
    const returns = await createReader('Returns', products, products.barcodeId);
    expect(await readCells(shipments, shipments.lookupId)).toEqual([
      ['ONE-label'],
      ['TWO-label'],
      ['THREE-label'],
    ]);

    await products.useLowerCase();

    const labels = [['one-label'], ['two-label'], ['three-label']];
    expect(await readCells(orders, orders.lookupId)).toEqual(labels);
    expect(await readCells(shipments, shipments.lookupId)).toEqual(labels);
    expect(await readCells(returns, returns.lookupId)).toEqual([
      ['one-barcode'],
      ['two-barcode'],
      ['three-barcode'],
    ]);
  });

  it('goes on when a table is deleted before its turn', async () => {
    const products = await createProducts();
    const readers = [
      await createReader('Orders', products, products.labelId),
      await createReader('Returns', products, products.labelId),
    ];
    await ctx.drainOutbox();
    // Tables that do not read from each other take their turns in the order of their ids.
    const [deleted, kept] = readers.sort((a, b) => a.tableId.localeCompare(b.tableId));

    await products.useLowerCase();
    await ctx.deleteTable(deleted!.tableId);

    expect(await readCells(kept!, kept!.lookupId)).toEqual([
      ['one-label'],
      ['two-label'],
      ['three-label'],
    ]);
  });

  it.each([
    { from: 'number', to: 'singleLineText', value: 12, converted: '12.00' },
    { from: 'singleLineText', to: 'number', value: '12', converted: 12 },
  ] as const)('converts $from to $to in the tables behind it', async (conversion) => {
    const { from, to, value, converted } = conversion;
    const [nameId, amountId, sameId, textId] = Array.from({ length: 4 }, createFieldId);
    const { id: tableId } = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Amounts',
      fields: [
        { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
        { type: from, id: amountId, name: 'Amount' },
        {
          type: 'formula',
          id: sameId,
          name: 'Same',
          options: { expression: `{${amountId}}` },
        },
        {
          type: 'formula',
          id: textId,
          name: 'Text',
          options: { expression: `CONCATENATE({${amountId}}, "!")` },
        },
      ],
    });
    const record = await ctx.createRecord(tableId, { [nameId!]: 'Amount', [amountId!]: value });
    const amounts = { tableId, nameId: nameId!, recordIds: [record.id] };
    const orders = await createReader('Orders', amounts, sameId!);
    const shipments = await createReader('Shipments', orders, orders.lookupId);
    expect(await readCells(shipments, shipments.lookupId)).toEqual([[value]]);

    await ctx.updateField({ tableId, fieldId: amountId!, field: { type: to } });

    expect(await readCells(amounts, sameId!)).toEqual([converted]);
    expect(await readCells(orders, orders.lookupId)).toEqual([[converted]]);
    expect(await readCells(shipments, shipments.lookupId)).toEqual([[converted]]);
  });

  it('updates the titles of two-way links that are queued with another field', async () => {
    const [titleId, nameId] = [createFieldId(), createFieldId()];
    const { id: tableId } = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Items',
      fields: [
        {
          type: 'formula',
          id: titleId,
          name: 'Title',
          options: { expression: `UPPER({${nameId}})` },
          isPrimary: true,
        },
        { type: 'singleLineText', id: nameId, name: 'Name' },
      ],
    });
    const [boxNameId, itemsId, titlesId] = [createFieldId(), createFieldId(), createFieldId()];
    const boxes = await ctx.createTable({
      baseId: ctx.baseId,
      name: 'Boxes',
      fields: [
        { type: 'singleLineText', id: boxNameId, name: 'Name', isPrimary: true },
        {
          type: 'link',
          id: itemsId,
          name: 'Items',
          options: { relationship: 'oneMany', foreignTableId: tableId, lookupFieldId: titleId },
        },
        {
          type: 'lookup',
          id: titlesId,
          name: 'Titles',
          options: { linkFieldId: itemsId, foreignTableId: tableId, lookupFieldId: titleId },
        },
      ],
    });
    const item = await ctx.createRecord(tableId, { [nameId]: 'Cup' });
    const box = await ctx.createRecord(boxes.id, {
      [boxNameId]: 'Box',
      [itemsId]: [{ id: item.id }],
    });
    await ctx.drainOutbox();

    await ctx.updateField({
      tableId,
      fieldId: titleId,
      field: { type: 'formula', options: { expression: `LOWER({${nameId}})` } },
    });

    const records = await ctx.listRecords(boxes.id);
    const { fields } = records.find((record) => record.id === box.id)!;
    expect(fields[titlesId]).toEqual(['cup']);
    expect(fields[itemsId]).toEqual([{ id: item.id, title: 'cup' }]);
  });
});
