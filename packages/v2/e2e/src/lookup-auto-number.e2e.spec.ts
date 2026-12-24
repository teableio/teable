/* eslint-disable @typescript-eslint/naming-convention */
import { sql } from 'kysely';
import { beforeAll, describe, expect, test } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

let fieldIdCounter = 0;
let tableNameCounter = 0;

const createFieldId = () => {
  const suffix = fieldIdCounter.toString(36).padStart(16, '0');
  fieldIdCounter += 1;
  return `fld${suffix}`;
};

const uniqueTableName = (prefix: string) => {
  tableNameCounter += 1;
  return `${prefix}-${tableNameCounter}-${Date.now()}`;
};

const deleteTableSafe = async (ctx: SharedTestContext, tableId: string | undefined) => {
  if (!tableId) return;
  try {
    await ctx.deleteTable(tableId);
  } catch {
    return undefined;
  }
};

describe('[F21] lookup autoNumber regression', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  test('keeps all auto numbers and filters arrays and legacy scalars in both lookup views', async () => {
    const nameId = createFieldId();
    const numberId = createFieldId();
    const linkId = createFieldId();
    const lookupId = createFieldId();
    const conditionalId = createFieldId();
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: uniqueTableName('SelfLookup'),
      fields: [
        { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
        { type: 'autoNumber', id: numberId, name: 'Number' },
      ],
      views: [{ type: 'grid' }],
    });
    try {
      const target = { baseId: ctx.baseId, tableId: table.id };
      await ctx.createField({
        ...target,
        field: {
          type: 'link',
          id: linkId,
          name: 'Links',
          options: {
            relationship: 'manyMany',
            foreignTableId: table.id,
            lookupFieldId: nameId,
            isOneWay: true,
          },
        },
      });
      const rows = await ctx.createRecords(table.id, [
        { fields: { [nameId]: 'A' } },
        { fields: { [nameId]: 'B' } },
        { fields: { [nameId]: 'C' } },
      ]);
      const links = rows.map(({ id }) => ({ id }));
      for (const row of rows) {
        await ctx.updateRecord(table.id, row.id, { [linkId]: links });
      }
      const source = { foreignTableId: table.id, lookupFieldId: numberId };
      await ctx.createField({
        ...target,
        field: {
          type: 'lookup',
          id: lookupId,
          name: 'Linked numbers',
          options: { ...source, linkFieldId: linkId },
        },
      });
      await ctx.createField({
        ...target,
        field: {
          type: 'conditionalLookup',
          id: conditionalId,
          name: 'Matching numbers',
          options: {
            ...source,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: numberId, operator: 'isNotEmpty' }],
              },
            },
          },
        },
      });
      const records = await ctx.listRecords(table.id);
      expect(records).toHaveLength(3);
      const db = ctx.testContainer.db;
      const viewId = table.views[0]!.id;
      for (const fieldId of [lookupId, conditionalId]) {
        for (const record of records) {
          expect(record.fields[fieldId]).toEqual(expect.arrayContaining([1, 2, 3]));
          expect(record.fields[fieldId]).toHaveLength(3);
        }
        const { db_field_name: column } = await db
          .selectFrom('field')
          .select('db_field_name')
          .where('id', '=', fieldId)
          .executeTakeFirstOrThrow();
        if (!column) throw new Error('Missing lookup column');
        // Keep one current array alongside a legacy scalar and an empty result.
        await sql`UPDATE ${sql.table(`${ctx.baseId}.${table.id}`)}
          SET ${sql.id(column)} = CASE WHEN __id = ${rows[0]!.id} THEN '1'::jsonb ELSE '[]'::jsonb END
          WHERE __id IN (${rows[0]!.id}, ${rows[1]!.id})`.execute(db);
        for (const operator of ['isEmpty', 'isNotEmpty']) {
          const filter = { conjunction: 'and', filterSet: [{ fieldId, operator }] };
          await db
            .updateTable('view')
            .set({ filter: JSON.stringify(filter) })
            .where('id', '=', viewId)
            .execute();
          const visible = await ctx.listRecordsWithoutDrain(table.id, { viewId });
          const expected = operator === 'isEmpty' ? [rows[1]!.id] : [rows[0]!.id, rows[2]!.id];
          expect(visible.map(({ id }) => id).sort()).toEqual(expected.sort());
        }
      }
    } finally {
      await deleteTableSafe(ctx, table.id);
    }
  });

  test('uses the linked record auto number instead of the host row auto number', async () => {
    let sourceTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const sourceNameFieldId = createFieldId();
      const sourceAutoNumberFieldId = createFieldId();
      const sourceNumberFieldId = createFieldId();
      const hostNameFieldId = createFieldId();
      const hostLinkFieldId = createFieldId();
      const hostLookupAutoNumberFieldId = createFieldId();
      const hostLookupNumberFieldId = createFieldId();
      const hostRollupAutoNumberFieldId = createFieldId();

      const sourceTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: uniqueTableName('LookupAutoNumberSource'),
        fields: [
          { type: 'singleLineText', id: sourceNameFieldId, name: 'Name', isPrimary: true },
          { type: 'autoNumber', id: sourceAutoNumberFieldId, name: 'AutoNum' },
          { type: 'number', id: sourceNumberFieldId, name: 'Number' },
        ],
        views: [{ type: 'grid' }],
      });
      sourceTableId = sourceTable.id;

      const hostTable = await ctx.createTable({
        baseId: ctx.baseId,
        name: uniqueTableName('LookupAutoNumberHost'),
        fields: [
          { type: 'singleLineText', id: hostNameFieldId, name: 'Name', isPrimary: true },
          {
            type: 'link',
            id: hostLinkFieldId,
            name: 'Link to Source',
            options: {
              relationship: 'manyMany',
              foreignTableId: sourceTable.id,
              lookupFieldId: sourceNameFieldId,
            },
          },
          {
            type: 'lookup',
            id: hostLookupAutoNumberFieldId,
            name: 'Lookup AutoNum',
            options: {
              linkFieldId: hostLinkFieldId,
              foreignTableId: sourceTable.id,
              lookupFieldId: sourceAutoNumberFieldId,
            },
          },
          {
            type: 'lookup',
            id: hostLookupNumberFieldId,
            name: 'Lookup Number',
            options: {
              linkFieldId: hostLinkFieldId,
              foreignTableId: sourceTable.id,
              lookupFieldId: sourceNumberFieldId,
            },
          },
          {
            type: 'rollup',
            id: hostRollupAutoNumberFieldId,
            name: 'Rollup AutoNum',
            options: { expression: 'sum({values})' },
            config: {
              linkFieldId: hostLinkFieldId,
              foreignTableId: sourceTable.id,
              lookupFieldId: sourceAutoNumberFieldId,
            },
          },
        ],
        views: [{ type: 'grid' }],
      });
      hostTableId = hostTable.id;

      const hostTableMeta = await ctx.getTableById(hostTable.id);
      const lookupAutoNumberField = hostTableMeta.fields.find(
        (field) => field.id === hostLookupAutoNumberFieldId
      );
      expect(lookupAutoNumberField?.type).toBe('autoNumber');
      expect(lookupAutoNumberField?.isLookup).toBe(true);
      expect(lookupAutoNumberField?.options).toEqual({ expression: 'AUTO_NUMBER()' });

      const source1 = await ctx.createRecord(sourceTable.id, {
        [sourceNameFieldId]: 'Record A1',
        [sourceNumberFieldId]: 1,
      });
      const source2 = await ctx.createRecord(sourceTable.id, {
        [sourceNameFieldId]: 'Record A2',
        [sourceNumberFieldId]: 2,
      });
      const source3 = await ctx.createRecord(sourceTable.id, {
        [sourceNameFieldId]: 'Record A3',
        [sourceNumberFieldId]: 3,
      });

      const host1 = await ctx.createRecord(hostTable.id, {
        [hostNameFieldId]: 'Row B1',
        [hostLinkFieldId]: [{ id: source3.id }],
      });
      const host2 = await ctx.createRecord(hostTable.id, {
        [hostNameFieldId]: 'Row B2',
        [hostLinkFieldId]: [{ id: source1.id }],
      });
      const host3 = await ctx.createRecord(hostTable.id, {
        [hostNameFieldId]: 'Row B3',
        [hostLinkFieldId]: [{ id: source2.id }],
      });

      await ctx.drainOutbox();

      const hostRecords = await ctx.listRecordsWithoutDrain(hostTable.id);
      const byId = new Map(hostRecords.map((record) => [record.id, record]));

      expect(byId.get(host1.id)?.fields[hostLookupNumberFieldId]).toEqual([3]);
      expect(byId.get(host2.id)?.fields[hostLookupNumberFieldId]).toEqual([1]);
      expect(byId.get(host3.id)?.fields[hostLookupNumberFieldId]).toEqual([2]);

      expect(byId.get(host1.id)?.fields[hostRollupAutoNumberFieldId]).toBe(3);
      expect(byId.get(host2.id)?.fields[hostRollupAutoNumberFieldId]).toBe(1);
      expect(byId.get(host3.id)?.fields[hostRollupAutoNumberFieldId]).toBe(2);

      expect(byId.get(host1.id)?.fields[hostLookupAutoNumberFieldId]).toEqual([3]);
      expect(byId.get(host2.id)?.fields[hostLookupAutoNumberFieldId]).toEqual([1]);
      expect(byId.get(host3.id)?.fields[hostLookupAutoNumberFieldId]).toEqual([2]);
    } finally {
      await deleteTableSafe(ctx, hostTableId);
      await deleteTableSafe(ctx, sourceTableId);
    }
  });
});
