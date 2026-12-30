/* eslint-disable @typescript-eslint/naming-convention */
import {
  createFieldErrorResponseSchema,
  createFieldOkResponseSchema,
  createTableOkResponseSchema,
  getTableByIdOkResponseSchema,
  submitRecordOkResponseSchema,
} from '@teable/v2-contract-http';
import type { ITableFieldInput } from '@teable/v2-core';
import {
  CellValueType,
  ROLLUP_FUNCTIONS,
  TABLE_FIELD_LIMIT_ERROR_CODE,
  getRollupFunctionsByCellValueType,
} from '@teable/v2-core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest';
import {
  getSharedTestContext,
  TEST_USER,
  type SharedTestContext,
} from './shared/globalTestContext';

describe('v2 http createField (e2e)', () => {
  const getSearchIndexName = (tableName: string, dbFieldName: string, fieldId: string) => {
    const prefix = 'idx_trgm';
    const maxLen = 63;
    const delimiterLen = 3;
    const maxTableDbNameLen = maxLen - fieldId.length - prefix.length - delimiterLen;
    const tableDbNameLen =
      maxTableDbNameLen < tableName.length ? maxTableDbNameLen : tableName.length;
    const dbFieldNameLen =
      maxTableDbNameLen < tableName.length
        ? 0
        : maxLen - fieldId.length - prefix.length - tableDbNameLen - delimiterLen;
    const abbDbFieldName = dbFieldName.slice(0, dbFieldNameLen);
    return `${prefix}_${tableName.slice(0, tableDbNameLen)}_${abbDbFieldName}_${fieldId}`;
  };

  let ctx: SharedTestContext;
  let tableId: string;
  let tablePrimaryFieldId: string;
  let tablePrimaryDbFieldName: string;
  let foreignTableId: string;
  let foreignPrimaryFieldId: string;
  let fieldIdCounter = 0;

  const createFieldId = () => {
    const suffix = fieldIdCounter.toString(36).padStart(16, '0');
    fieldIdCounter += 1;
    return `fld${suffix}`;
  };

  const getTableById = async (targetTableId: string) => {
    const response = await fetch(
      `${ctx.baseUrl}/tables/get?baseId=${ctx.baseId}&tableId=${targetTableId}`,
      { method: 'GET' }
    );
    expect(response.status).toBe(200);
    const raw = await response.json();
    const parsed = getTableByIdOkResponseSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error(`Failed to get table ${targetTableId}: ${JSON.stringify(raw)}`);
    }
    return parsed.data.data.table;
  };

  const createTable = async (payload: Record<string, unknown>) => {
    const response = await fetch(`${ctx.baseUrl}/tables/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const rawBody = await response.json();
    if (response.status !== 201) {
      throw new Error(`CreateTable failed: ${JSON.stringify(rawBody)}`);
    }
    const parsed = createTableOkResponseSchema.safeParse(rawBody);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error(`Failed to create table: ${JSON.stringify(rawBody)}`);
    }
    expect(response.status).toBe(201);
    return parsed.data.data.table;
  };

  beforeAll(async () => {
    ctx = await getSharedTestContext();

    const createTableResponse = await fetch(`${ctx.baseUrl}/tables/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        name: 'CreateField Table',
        fields: [{ type: 'singleLineText', name: 'Name' }],
      }),
    });

    const rawBody = await createTableResponse.json();
    const parsed = createTableOkResponseSchema.safeParse(rawBody);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) {
      throw new Error('Failed to create seed table');
    }
    tableId = parsed.data.data.table.id;
    const primaryField = parsed.data.data.table.fields.find((field) => field.isPrimary);
    if (!primaryField) {
      throw new Error('Failed to resolve primary field');
    }
    if (typeof primaryField.dbFieldName !== 'string') {
      throw new Error('Failed to resolve primary db field name');
    }
    tablePrimaryFieldId = primaryField.id;
    tablePrimaryDbFieldName = primaryField.dbFieldName;

    const foreignResponse = await fetch(`${ctx.baseUrl}/tables/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        name: 'Foreign Table',
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      }),
    });
    const foreignRaw = await foreignResponse.json();
    const foreignParsed = createTableOkResponseSchema.safeParse(foreignRaw);
    expect(foreignParsed.success).toBe(true);
    if (!foreignParsed.success || !foreignParsed.data.ok) {
      throw new Error('Failed to create foreign table');
    }
    foreignTableId = foreignParsed.data.data.table.id;
    const foreignPrimary = foreignParsed.data.data.table.fields.find((field) => field.isPrimary);
    if (!foreignPrimary) {
      throw new Error('Failed to resolve foreign primary field');
    }
    foreignPrimaryFieldId = foreignPrimary.id;
  });

  afterAll(async () => {
    // Cleanup tables created by this test
    if (tableId) {
      try {
        await ctx.deleteTable(tableId);
      } catch {
        // Ignore cleanup errors
      }
    }
    if (foreignTableId) {
      try {
        await ctx.deleteTable(foreignTableId);
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  describe.each(['lookup', 'conditionalLookup'] as const)(
    '%s button source eligibility',
    (type) => {
      it.each(['create', 'update'] as const)(
        'rejects a button source on %s without persisting changes',
        async (operation) => {
          const nameId = createFieldId();
          const amountId = createFieldId();
          const buttonId = createFieldId();
          const source = await ctx.createTable({
            baseId: ctx.baseId,
            name: 'Source eligibility',
            fields: [
              { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
              { type: 'number', id: amountId, name: 'Amount' },
              {
                type: 'button',
                id: buttonId,
                name: 'Action',
                options: { label: 'Run', color: 'blue' },
              },
            ],
            records: [{ fields: { [nameId]: 'Item', [amountId]: 10 } }],
          });
          expect(source.fields).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: nameId, type: 'singleLineText', isPrimary: true }),
              expect.objectContaining({ id: amountId, type: 'number' }),
              expect.objectContaining({ id: buttonId, type: 'button' }),
            ])
          );
          const host = await ctx.createTable({
            baseId: ctx.baseId,
            name: 'Lookup eligibility',
            fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
          });
          try {
            const linkId = createFieldId();
            await ctx.createField({
              baseId: ctx.baseId,
              tableId: host.id,
              field: {
                type: 'link',
                id: linkId,
                name: 'Source',
                options: {
                  relationship: 'manyMany',
                  foreignTableId: source.id,
                  lookupFieldId: nameId,
                },
              },
            });
            const lookupId = createFieldId();
            const lookupInput = (lookupFieldId: string): ITableFieldInput => {
              const common = { id: lookupId, name: 'Values' };
              const options = { foreignTableId: source.id, lookupFieldId };
              return type === 'lookup'
                ? { ...common, type, options: { ...options, linkFieldId: linkId } }
                : {
                    ...common,
                    type,
                    options: {
                      ...options,
                      condition: {
                        filter: {
                          conjunction: 'and',
                          filterSet: [{ fieldId: amountId, operator: 'isGreater', value: 0 }],
                        },
                      },
                    },
                  };
            };
            if (operation === 'update') {
              await ctx.createField({
                baseId: ctx.baseId,
                tableId: host.id,
                field: lookupInput(amountId),
              });
            }
            const before = await getTableById(host.id);
            expect(before.fields).toContainEqual(
              expect.objectContaining({
                id: linkId,
                type: 'link',
                options: expect.objectContaining({
                  relationship: 'manyMany',
                  foreignTableId: source.id,
                }),
              })
            );
            const response = await fetch(`${ctx.baseUrl}/tables/${operation}Field`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                baseId: ctx.baseId,
                tableId: host.id,
                ...(operation === 'update' ? { fieldId: lookupId } : {}),
                field: lookupInput(buttonId),
              }),
            });
            const body = await response.json();
            expect(response.status, JSON.stringify(body)).toBe(400);
            expect(body).toMatchObject({
              ok: false,
              error: { message: 'Button fields cannot be used as a lookup source' },
            });
            expect((await getTableById(host.id)).fields).toEqual(before.fields);
          } finally {
            await ctx.deleteTable(host.id);
            await ctx.deleteTable(source.id);
          }
        }
      );
    }
  );

  it('persists aiConfig when creating field', async () => {
    const fieldId = createFieldId();
    const aiConfig = {
      type: 'summary',
      modelKey: 'openai@gpt-4o@gpt',
      sourceFieldId: tablePrimaryFieldId,
    };

    const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
        field: {
          id: fieldId,
          type: 'singleLineText',
          name: 'AI Summary',
          aiConfig,
        },
      }),
    });

    expect(response.status).toBe(200);
    const raw = await response.json();
    const parsed = createFieldOkResponseSchema.safeParse(raw);
    expect(parsed.success).toBe(true);

    const row = await ctx.testContainer.db
      .selectFrom('field')
      .select(['id', 'ai_config'])
      .where('id', '=', fieldId)
      .executeTakeFirst();

    expect(row?.id).toBe(fieldId);
    expect(JSON.parse(row?.ai_config ?? 'null')).toEqual(aiConfig);
  });

  describe('T16749: occupied physical columns', () => {
    const createPopulatedTable = async (name: string) => {
      const table = await ctx.createTable({
        baseId: ctx.baseId,
        name,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });
      const record = await ctx.createRecord(table.id, { Name: name });
      return { table, record, ref: sql.id(ctx.baseId, table.id) };
    };

    it.each([
      { type: 'singleLineText', columnType: 'text', value: 'updated' },
      { type: 'longText', columnType: 'text', value: 'updated' },
      { type: 'number', columnType: 'double precision', value: 42 },
      { type: 'date', columnType: 'timestamp with time zone', value: '2026-01-02T00:00:00.000Z' },
    ] as const)(
      'starts a new $type field empty and preserves old values',
      async ({ type, columnType, value }) => {
        const { table, record, ref } = await createPopulatedTable(`Notes${type}`);
        const db = ctx.testContainer.db;
        try {
          await sql`ALTER TABLE ${ref} ADD COLUMN "Notes" text, ADD COLUMN "Notes_2" text`.execute(
            db
          );
          await sql`UPDATE ${ref} SET "Notes" = 'old', "Notes_2" = 'older'`.execute(db);
          const id = createFieldId();
          const updated = await ctx.createField({
            baseId: ctx.baseId,
            tableId: table.id,
            field: { id, name: 'Notes', type },
          });
          expect(updated.fields.find((field) => field.id === id)?.dbFieldName).toBe('Notes_3');
          const [existing] = await ctx.listRecords(table.id);
          expect(existing.fields[id] ?? null).toBeNull();
          await ctx.updateRecord(table.id, record.id, { [id]: value });
          const [written] = await ctx.listRecords(table.id);
          expect(written.fields[id]).toBe(value);
          const { rows } = await sql`
          SELECT "Notes", "Notes_2", pg_typeof("Notes_3")::text AS storage FROM ${ref}
        `.execute(db);
          expect(rows).toEqual([{ Notes: 'old', Notes_2: 'older', storage: columnType }]);
        } finally {
          await ctx.deleteTable(table.id, { mode: 'permanent' });
        }
      }
    );

    it('avoids an occupied explicit column name on a fresh field', async () => {
      const { table, ref } = await createPopulatedTable('ExplicitNotes');
      try {
        await sql`ALTER TABLE ${ref} ADD COLUMN legacy text DEFAULT 'old'`.execute(
          ctx.testContainer.db
        );
        const id = createFieldId();
        const updated = await ctx.createField({
          baseId: ctx.baseId,
          tableId: table.id,
          field: { id, name: 'Notes', type: 'singleLineText', dbFieldName: 'legacy' },
        });
        expect(updated.fields.find((field) => field.id === id)?.dbFieldName).toBe('legacy_2');
        const [record] = await ctx.listRecords(table.id);
        expect(record.fields[id] ?? null).toBeNull();
      } finally {
        await ctx.deleteTable(table.id, { mode: 'permanent' });
      }
    });

    it.each([
      { label: 'text', definition: sql`text DEFAULT 'old'` },
      { label: 'number', definition: sql`numeric DEFAULT 42` },
      { label: 'date', definition: sql`date DEFAULT '2026-01-02'` },
      { label: 'checkbox', definition: sql`boolean DEFAULT true` },
      { label: 'jsonb', definition: sql`jsonb DEFAULT '[{"id":"old"}]'` },
      { label: 'one-way', definition: sql`text DEFAULT 'old'` },
    ])('preserves occupied link columns ($label)', async ({ label, definition }) => {
      const host = await createPopulatedTable('Orders');
      const target = await createPopulatedTable('Customers');
      const db = ctx.testContainer.db;
      const isOneWay = label === 'one-way';
      try {
        await sql`ALTER TABLE ${target.ref} ADD COLUMN "Orders" ${definition}`.execute(db);
        const readOld = async () =>
          (await sql`SELECT "Orders"::text AS original FROM ${target.ref}`.execute(db)).rows;
        const original = await readOld();
        if (label === 'text') {
          await sql`ALTER TABLE ${host.ref} ADD COLUMN "Customer" text DEFAULT 'legacy'`.execute(
            db
          );
        }
        const id = createFieldId();
        const updated = await ctx.createField({
          baseId: ctx.baseId,
          tableId: host.table.id,
          field: {
            id,
            name: 'Customer',
            type: 'link',
            options: {
              relationship: 'manyMany',
              foreignTableId: target.table.id,
              lookupFieldId: target.table.fields[0].id,
              isOneWay,
            },
          },
        });
        expect(updated.fields.find((field) => field.id === id)?.dbFieldName).toBe(
          label === 'text' ? 'Customer_2' : 'Customer'
        );
        const foreign = await getTableById(target.table.id);
        const reverse = foreign.fields.find((field) => field.type === 'link');
        if (isOneWay) expect(reverse).toBeUndefined();
        else expect(reverse).toMatchObject({ name: 'Orders', dbFieldName: 'Orders_2' });
        await ctx.updateRecord(host.table.id, host.record.id, { [id]: [{ id: target.record.id }] });
        const [order] = await ctx.listRecords(host.table.id);
        expect(order.fields[id]).toMatchObject([{ id: target.record.id }]);
        if (reverse) {
          const [customer] = await ctx.listRecords(target.table.id);
          expect(customer.fields[reverse.id]).toMatchObject([{ id: host.record.id }]);
        }
        expect(await readOld()).toEqual(original);
        if (label === 'text') {
          const { rows } = await sql`SELECT "Customer" FROM ${host.ref}`.execute(db);
          expect(rows).toEqual([{ Customer: 'legacy' }]);
        }
      } finally {
        await ctx.deleteTable(host.table.id, { mode: 'permanent' });
        await ctx.deleteTable(target.table.id, { mode: 'permanent' });
      }
    });
  });

  it('backfills existing records when creating required singleSelect with defaultValue', async () => {
    const primaryFieldId = createFieldId();
    const selectFieldId = createFieldId();
    const table = await createTable({
      baseId: ctx.baseId,
      name: 'Required Select Backfill',
      fields: [{ type: 'singleLineText', id: primaryFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    try {
      await ctx.createRecords(table.id, [
        { fields: { [primaryFieldId]: 'Existing A' } },
        { fields: { [primaryFieldId]: 'Existing B' } },
      ]);

      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: table.id,
          field: {
            type: 'singleSelect',
            id: selectFieldId,
            name: '单选',
            dbFieldName: 'Dan_Xuan',
            notNull: true,
            unique: false,
            options: {
              choices: [
                { id: 'choTodo', name: '待开始', color: 'orangeDark1' },
                { id: 'choDoing', name: '进行中', color: 'cyanBright' },
                { id: 'choDone', name: '已完成', color: 'teal' },
              ],
              defaultValue: '待开始',
              preventAutoNewOptions: true,
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed: ${JSON.stringify(rawBody)}`);
      }

      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === selectFieldId);
      expect(created?.notNull).toBe(true);
      expect(created?.options).toMatchObject({ defaultValue: '待开始' });

      const records = await ctx.listRecords(table.id);
      expect(records).toHaveLength(2);
      expect(records.every((record) => record.fields[selectFieldId] === '待开始')).toBe(true);
    } finally {
      await ctx.deleteTable(table.id).catch(() => undefined);
    }
  });

  it('creates required singleSelect with defaultValue on an empty table', async () => {
    const primaryFieldId = createFieldId();
    const selectFieldId = createFieldId();
    const table = await createTable({
      baseId: ctx.baseId,
      name: 'Empty Required Select Default',
      fields: [{ type: 'singleLineText', id: primaryFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    try {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: table.id,
          field: {
            type: 'singleSelect',
            id: selectFieldId,
            name: 'Status',
            notNull: true,
            options: {
              choices: [
                { id: 'choTodo', name: 'Todo', color: 'blue' },
                { id: 'choDone', name: 'Done', color: 'green' },
              ],
              defaultValue: 'Todo',
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed: ${JSON.stringify(rawBody)}`);
      }

      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === selectFieldId);
      expect(created?.notNull).toBe(true);
      expect(created?.options).toMatchObject({ defaultValue: 'Todo' });
    } finally {
      await ctx.deleteTable(table.id).catch(() => undefined);
    }
  });

  it('rejects creating required singleSelect on existing records without defaultValue', async () => {
    const primaryFieldId = createFieldId();
    const selectFieldId = createFieldId();
    const table = await createTable({
      baseId: ctx.baseId,
      name: 'Required Select No Default',
      fields: [{ type: 'singleLineText', id: primaryFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    try {
      await ctx.createRecord(table.id, { [primaryFieldId]: 'Existing' });

      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: table.id,
          field: {
            type: 'singleSelect',
            id: selectFieldId,
            name: 'Status',
            notNull: true,
            options: {
              choices: [
                { id: 'choTodo', name: 'Todo', color: 'blue' },
                { id: 'choDone', name: 'Done', color: 'green' },
              ],
            },
          },
        }),
      });

      const rawBody = await response.json();
      expect(response.status).toBe(400);
      const parsed = createFieldErrorResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || parsed.data.ok) return;
      expect(parsed.data.error.code).toBe('validation.field.required_existing_values');
    } finally {
      await ctx.deleteTable(table.id).catch(() => undefined);
    }
  });

  it('keeps hidden grid view visibility stable when another view adds a field', async () => {
    const titleFieldId = createFieldId();
    const notesFieldId = createFieldId();
    const newFieldId = createFieldId();

    const table = await createTable({
      baseId: ctx.baseId,
      name: 'Hidden View Stability E2E',
      fields: [
        { type: 'singleLineText', id: titleFieldId, name: 'Name', isPrimary: true },
        { type: 'singleLineText', id: notesFieldId, name: 'Notes' },
      ],
      views: [
        { type: 'grid', name: 'View A' },
        { type: 'grid', name: 'View B' },
      ],
    });

    try {
      const viewA = table.views.find((view) => view.name === 'View A');
      const viewB = table.views.find((view) => view.name === 'View B');
      expect(viewA).toBeTruthy();
      expect(viewB).toBeTruthy();
      if (!viewA || !viewB) return;

      const viewAMeta = { ...(viewA.columnMeta as Record<string, { hidden?: boolean }>) };
      viewAMeta[notesFieldId] = {
        ...(viewAMeta[notesFieldId] ?? {}),
        hidden: true,
      };

      await ctx.testContainer.db
        .updateTable('view')
        .set({ column_meta: JSON.stringify(viewAMeta) })
        .where('id', '=', viewA.id)
        .execute();

      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: table.id,
          field: {
            id: newFieldId,
            type: 'singleLineText',
            name: 'Extra',
          },
        }),
      });

      expect(response.status).toBe(200);
      const rawBody = await response.json();
      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const responseTable = parsed.data.data.table;
      const responseViewA = responseTable.views.find((view) => view.id === viewA.id);
      const responseViewB = responseTable.views.find((view) => view.id === viewB.id);
      const responseViewAMeta = responseViewA?.columnMeta as
        | Record<string, { hidden?: boolean }>
        | undefined;
      const responseViewBMeta = responseViewB?.columnMeta as
        | Record<string, { hidden?: boolean }>
        | undefined;

      expect(responseViewAMeta?.[newFieldId]?.hidden).toBe(true);
      expect(responseViewAMeta?.[notesFieldId]?.hidden).toBe(true);
      expect(responseViewBMeta?.[newFieldId]?.hidden).toBeUndefined();

      const fetchedTable = await getTableById(table.id);
      const fetchedViewA = fetchedTable.views.find((view) => view.id === viewA.id);
      const fetchedViewB = fetchedTable.views.find((view) => view.id === viewB.id);
      const fetchedViewAMeta = fetchedViewA?.columnMeta as
        | Record<string, { hidden?: boolean }>
        | undefined;
      const fetchedViewBMeta = fetchedViewB?.columnMeta as
        | Record<string, { hidden?: boolean }>
        | undefined;

      expect(fetchedViewAMeta?.[newFieldId]?.hidden).toBe(true);
      expect(fetchedViewAMeta?.[notesFieldId]?.hidden).toBe(true);
      expect(fetchedViewBMeta?.[newFieldId]?.hidden).toBeUndefined();
    } finally {
      await ctx.deleteTable(table.id).catch(() => undefined);
    }
  });

  describe.each(['form', 'gallery', 'kanban', 'calendar'] as const)(
    '%s field visibility',
    (viewType) => {
      it.each(['grid', 'same-type', 'none'] as const)(
        'keeps new fields out of customized views when created from %s',
        async (source) => {
          const titleFieldId = createFieldId();
          const notesFieldId = createFieldId();
          const newFieldId = createFieldId();
          const table = await createTable({
            baseId: ctx.baseId,
            name: 'New Field Visibility',
            fields: [
              { type: 'singleLineText', id: titleFieldId, name: 'Name', isPrimary: true },
              { type: 'singleLineText', id: notesFieldId, name: 'Notes' },
            ],
            views: [
              { type: 'grid', name: 'Grid' },
              { type: viewType, name: 'Customized' },
              { type: viewType, name: 'All Fields' },
              { type: viewType, name: 'Current' },
            ],
          });

          try {
            const [grid, customized, allFields, current] = table.views;
            for (const view of [customized, current]) {
              const patched = await fetch(`${ctx.baseUrl}/tables/updateViewColumnMeta`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  tableId: table.id,
                  viewId: view.id,
                  columnMeta: [{ fieldId: notesFieldId, columnMeta: { visible: false } }],
                }),
              });
              expect(patched.status).toBe(200);
            }

            await ctx.createField({
              baseId: ctx.baseId,
              tableId: table.id,
              field: { id: newFieldId, type: 'singleLineText', name: 'Additional' },
              ...(source === 'grid' ? { order: { viewId: grid.id, orderIndex: 2 } } : {}),
              ...(source === 'same-type' ? { viewId: current.id } : {}),
            });

            const fetchedTable = await getTableById(table.id);
            const customizedView = fetchedTable.views.find((view) => view.id === customized.id);
            const allFieldsView = fetchedTable.views.find((view) => view.id === allFields.id);
            const currentView = fetchedTable.views.find((view) => view.id === current.id);
            expect(customizedView?.columnMeta?.[newFieldId]?.visible).toBe(false);
            expect(customizedView?.columnMeta?.[notesFieldId]?.visible).toBe(false);
            expect(allFieldsView?.columnMeta?.[newFieldId]?.visible).not.toBe(false);
            if (viewType === 'form') {
              expect(allFieldsView?.columnMeta?.[newFieldId]?.visible).toBe(true);
            }
            if (source === 'same-type') {
              expect(currentView?.columnMeta?.[newFieldId]?.visible).not.toBe(false);
              if (viewType === 'form') {
                expect(currentView?.columnMeta?.[newFieldId]?.visible).toBe(true);
              }
            } else {
              expect(currentView?.columnMeta?.[newFieldId]?.visible).toBe(false);
            }
          } finally {
            await ctx.deleteTable(table.id, { mode: 'permanent' });
          }
        }
      );
    }
  );

  it.each([
    { label: 'no default', field: { type: 'singleLineText' }, visible: true, value: 'Required' },
    {
      label: 'empty text default',
      field: { type: 'singleLineText', options: { defaultValue: '' } },
      visible: true,
      value: 'Required',
    },
    {
      label: 'empty user default',
      field: { type: 'user', options: { defaultValue: [], isMultiple: false } },
      visible: true,
      value: { id: TEST_USER.id, title: TEST_USER.name },
    },
    {
      label: 'unique default',
      field: { type: 'singleLineText', unique: true, options: { defaultValue: 'Default' } },
      visible: true,
      value: 'Distinct',
    },
    {
      label: 'optional unique default',
      field: {
        type: 'singleLineText',
        notNull: false,
        unique: true,
        options: { defaultValue: 'Default' },
      },
      visible: true,
      value: 'Distinct',
    },
    {
      label: 'text default',
      field: { type: 'singleLineText', options: { defaultValue: 'Default' } },
      visible: false,
      value: 'Default',
    },
    {
      label: 'zero default',
      field: { type: 'number', options: { defaultValue: 0 } },
      visible: false,
      value: 0,
    },
  ] as const)(
    'keeps customized forms submittable after adding a constrained field with $label',
    async ({ field, visible, value }) => {
      const titleFieldId = createFieldId();
      const hiddenFieldId = createFieldId();
      const requiredFieldId = createFieldId();
      const table = await createTable({
        baseId: ctx.baseId,
        name: 'Required Field Form Visibility',
        fields: [
          { type: 'singleLineText', id: titleFieldId, name: 'Title', isPrimary: true },
          { type: 'singleLineText', id: hiddenFieldId, name: 'Internal' },
        ],
        views: [
          { type: 'grid', name: 'Grid' },
          { type: 'form', name: 'Form' },
        ],
      });

      try {
        const [grid, form] = table.views;
        const patched = await fetch(`${ctx.baseUrl}/tables/updateViewColumnMeta`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tableId: table.id,
            viewId: form.id,
            columnMeta: [{ fieldId: hiddenFieldId, columnMeta: { visible: false } }],
          }),
        });
        expect(patched.status).toBe(200);
        await ctx.createField({
          baseId: ctx.baseId,
          tableId: table.id,
          viewId: grid.id,
          field: { id: requiredFieldId, name: 'Required', notNull: true, ...field },
        });

        const inputValues = 'unique' in field && field.unique ? [undefined, value] : [value];
        for (const inputValue of inputValues) {
          const response = await fetch(`${ctx.baseUrl}/tables/submitRecord`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tableId: table.id,
              formId: form.id,
              fields: {
                [titleFieldId]: 'Submitted',
                ...(visible && inputValue !== undefined ? { [requiredFieldId]: inputValue } : {}),
              },
            }),
          });
          expect(response.status).toBe(201);
          const submitted = submitRecordOkResponseSchema.parse(await response.json());
          if (typeof inputValue === 'object') {
            expect(submitted.data.record.fields[requiredFieldId]).toMatchObject(inputValue);
          } else {
            expect(submitted.data.record.fields[requiredFieldId]).toBe(inputValue ?? 'Default');
          }
        }
        const fetchedTable = await getTableById(table.id);
        const fetchedForm = fetchedTable.views.find((view) => view.id === form.id);
        expect(fetchedForm?.columnMeta?.[requiredFieldId]?.visible).toBe(visible);
      } finally {
        await ctx.deleteTable(table.id, { mode: 'permanent' });
      }
    }
  );

  it('creates search index for new searchable field when table search indexing is enabled', async () => {
    const trgmAvailable = await sql<{ available: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_opclass
        WHERE opcname = 'gin_trgm_ops'
      ) AS available
    `.execute(ctx.testContainer.db);

    if (!trgmAvailable.rows[0]?.available) {
      await sql
        .raw('CREATE EXTENSION IF NOT EXISTS pg_trgm')
        .execute(ctx.testContainer.db)
        .catch(() => undefined);
    }

    const trgmEnabled = await sql<{ available: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_opclass
        WHERE opcname = 'gin_trgm_ops'
      ) AS available
    `.execute(ctx.testContainer.db);

    if (!trgmEnabled.rows[0]?.available) {
      return;
    }

    const bootstrapIndexName = `idx_trgm_${tableId}_bootstrap`;
    await sql
      .raw(
        `CREATE INDEX IF NOT EXISTS "${bootstrapIndexName}" ON "${ctx.baseId}"."${tableId}" USING gin (("${tablePrimaryDbFieldName}") gin_trgm_ops)`
      )
      .execute(ctx.testContainer.db);

    const fieldId = createFieldId();
    const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
        field: {
          id: fieldId,
          type: 'singleLineText',
          name: 'Searchable Field',
        },
      }),
    });
    const raw = await response.json();
    expect(response.status).toBe(200);
    const parsed = createFieldOkResponseSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) {
      return;
    }

    const created = parsed.data.data.table.fields.find((field) => field.id === fieldId);
    expect(created).toBeTruthy();
    if (!created) {
      return;
    }
    if (typeof created.dbFieldName !== 'string') {
      return;
    }

    const expectedIndexName = getSearchIndexName(tableId, created.dbFieldName, created.id);
    const indexRows = await sql<{ indexname: string }>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = ${ctx.baseId}
        AND tablename = ${tableId}
        AND indexname = ${expectedIndexName}
    `.execute(ctx.testContainer.db);

    expect(indexRows.rows.some((row) => row.indexname === expectedIndexName)).toBe(true);
  });

  it('creates all field types with configured options', async () => {
    const numberFieldId = createFieldId();
    const formulaFieldId = createFieldId();

    const cases = [
      {
        field: {
          type: 'singleLineText',
          id: createFieldId(),
          name: 'Title',
          options: { showAs: { type: 'email' }, defaultValue: 'Hello' },
          notNull: true,
          unique: true,
        },
        expect: {
          type: 'singleLineText',
          options: { showAs: { type: 'email' }, defaultValue: 'Hello' },
          notNull: true,
          unique: true,
        },
      },
      {
        field: {
          type: 'longText',
          id: createFieldId(),
          name: 'Notes',
          options: { defaultValue: 'Details' },
        },
        expect: {
          type: 'longText',
          options: { defaultValue: 'Details' },
        },
      },
      {
        field: {
          type: 'number',
          id: numberFieldId,
          name: 'Amount',
          options: {
            formatting: { type: 'currency', precision: 2, symbol: '$' },
            showAs: { type: 'bar', color: 'red', showValue: true, maxValue: 100 },
            defaultValue: 42,
          },
        },
        expect: {
          type: 'number',
          options: {
            formatting: { type: 'currency', precision: 2, symbol: '$' },
            showAs: { type: 'bar', color: 'red', showValue: true, maxValue: 100 },
            defaultValue: 42,
          },
        },
      },
      {
        field: {
          type: 'autoNumber',
          id: createFieldId(),
          name: 'Auto Number',
        },
        expect: {
          type: 'autoNumber',
          options: { expression: 'AUTO_NUMBER()' },
        },
      },
      {
        field: {
          type: 'rating',
          id: createFieldId(),
          name: 'Priority',
          options: { max: 7, icon: 'star', color: 'yellowBright' },
        },
        expect: {
          type: 'rating',
          options: { max: 7, icon: 'star', color: 'yellowBright' },
        },
      },
      {
        field: {
          type: 'singleSelect',
          id: createFieldId(),
          name: 'Status',
          options: {
            choices: [
              { id: 'opt1', name: 'Todo', color: 'blue' },
              { id: 'opt2', name: 'Done', color: 'green' },
            ],
            defaultValue: 'Todo',
            preventAutoNewOptions: true,
          },
        },
        expect: {
          type: 'singleSelect',
          options: {
            choices: [
              { id: 'opt1', name: 'Todo', color: 'blue' },
              { id: 'opt2', name: 'Done', color: 'green' },
            ],
            defaultValue: 'Todo',
            preventAutoNewOptions: true,
          },
        },
      },
      {
        field: {
          type: 'multipleSelect',
          id: createFieldId(),
          name: 'Tags',
          options: {
            choices: [
              { id: 'opt3', name: 'Alpha', color: 'purple' },
              { id: 'opt4', name: 'Beta', color: 'orange' },
            ],
            defaultValue: ['Alpha', 'Beta'],
          },
        },
        expect: {
          type: 'multipleSelect',
          options: {
            choices: [
              { id: 'opt3', name: 'Alpha', color: 'purple' },
              { id: 'opt4', name: 'Beta', color: 'orange' },
            ],
            defaultValue: ['Alpha', 'Beta'],
          },
        },
      },
      {
        field: {
          type: 'checkbox',
          id: createFieldId(),
          name: 'Approved',
          options: { defaultValue: true },
        },
        expect: {
          type: 'checkbox',
          options: { defaultValue: true },
        },
      },
      {
        field: {
          type: 'attachment',
          id: createFieldId(),
          name: 'Files',
        },
        expect: {
          type: 'attachment',
          options: {},
        },
      },
      {
        field: {
          type: 'date',
          id: createFieldId(),
          name: 'Due',
          options: {
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            defaultValue: 'now',
          },
        },
        expect: {
          type: 'date',
          options: {
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            defaultValue: 'now',
          },
        },
      },
      {
        field: {
          type: 'createdTime',
          id: createFieldId(),
          name: 'Created Time',
          options: {
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
          },
        },
        expect: {
          type: 'createdTime',
          options: {
            expression: 'CREATED_TIME()',
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
          },
        },
      },
      {
        field: {
          type: 'lastModifiedTime',
          id: createFieldId(),
          name: 'Last Modified Time',
          options: {
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            trackedFieldIds: [numberFieldId],
          },
        },
        expect: {
          type: 'lastModifiedTime',
          options: {
            expression: 'LAST_MODIFIED_TIME()',
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            trackedFieldIds: [numberFieldId],
          },
        },
      },
      {
        field: {
          type: 'user',
          id: createFieldId(),
          name: 'Owner',
          options: {
            isMultiple: true,
            shouldNotify: false,
            defaultValue: ['usr1', 'usr2'],
          },
        },
        expect: {
          type: 'user',
          options: {
            isMultiple: true,
            shouldNotify: false,
            defaultValue: ['usr1', 'usr2'],
          },
        },
      },
      {
        field: {
          type: 'createdBy',
          id: createFieldId(),
          name: 'Created By',
        },
        expect: {
          type: 'createdBy',
          options: {},
        },
      },
      {
        field: {
          type: 'lastModifiedBy',
          id: createFieldId(),
          name: 'Last Modified By',
          options: {
            trackedFieldIds: [numberFieldId],
          },
        },
        expect: {
          type: 'lastModifiedBy',
          options: {
            trackedFieldIds: [numberFieldId],
          },
        },
      },
      {
        field: {
          type: 'button',
          id: createFieldId(),
          name: 'Action',
          options: {
            label: 'Run',
            color: 'teal',
            maxCount: 9,
            resetCount: true,
            workflow: { id: 'wfl123', name: 'Flow', isActive: true },
          },
        },
        expect: {
          type: 'button',
          options: {
            label: 'Run',
            color: 'teal',
            maxCount: 9,
            resetCount: true,
            workflow: { id: 'wfl123', name: 'Flow', isActive: true },
          },
        },
      },
      {
        field: {
          type: 'formula',
          id: formulaFieldId,
          name: 'Score',
          options: {
            expression: `{${numberFieldId}} * 2`,
            timeZone: 'utc',
            formatting: { type: 'decimal', precision: 1 },
            showAs: { type: 'bar', color: 'red', showValue: true, maxValue: 100 },
          },
        },
        expect: {
          type: 'formula',
          options: {
            expression: `{${numberFieldId}} * 2`,
            timeZone: 'utc',
            formatting: { type: 'decimal', precision: 1 },
            showAs: { type: 'bar', color: 'red', showValue: true, maxValue: 100 },
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      },
    ];

    for (const entry of cases) {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId,
          field: entry.field,
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed for ${entry.field.type}: ${JSON.stringify(rawBody)}`);
      }
      expect(response.status).toBe(200);
      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const fields = parsed.data.data.table.fields;
      const created = fields.find((f) => f.id === entry.field.id);
      expect(created).toBeTruthy();
      if (!created) return;

      expect(created.type).toBe(entry.expect.type);
      if ('options' in entry.expect) {
        expect(created.options).toEqual(entry.expect.options);
      }
      if ('notNull' in entry.expect) {
        expect(created.notNull).toBe(entry.expect.notNull);
      }
      if ('unique' in entry.expect) {
        expect(created.unique).toBe(entry.expect.unique);
      }
      if (created.type === 'formula') {
        expect(created.cellValueType).toBe(entry.expect.cellValueType);
        expect(created.isMultipleCellValue).toBe(entry.expect.isMultipleCellValue);
      }
    }
  });

  it('rejects notNull/unique for computed fields', async () => {
    const notNullResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
        field: {
          type: 'formula',
          id: createFieldId(),
          name: 'Computed NotNull',
          notNull: true,
          options: { expression: '1' },
        },
      }),
    });
    const notNullRaw = await notNullResponse.json();
    expect(notNullResponse.status).toBe(400);
    const notNullParsed = createFieldErrorResponseSchema.safeParse(notNullRaw);
    expect(notNullParsed.success).toBe(true);
    if (notNullParsed.success) {
      expect(notNullParsed.data.ok).toBe(false);
      expect(notNullParsed.data.error.message).toContain('notNull');
    }

    const uniqueResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId,
        field: {
          type: 'formula',
          id: createFieldId(),
          name: 'Computed Unique',
          unique: true,
          options: { expression: '2' },
        },
      }),
    });
    const uniqueRaw = await uniqueResponse.json();
    expect(uniqueResponse.status).toBe(400);
    const uniqueParsed = createFieldErrorResponseSchema.safeParse(uniqueRaw);
    expect(uniqueParsed.success).toBe(true);
    if (uniqueParsed.success) {
      expect(uniqueParsed.data.ok).toBe(false);
      expect(uniqueParsed.data.error.message).toContain('unique');
    }
  });

  it('returns 400 when creating a field beyond the default field limit', async () => {
    const maxFieldCount = 500;
    const limitedTable = await createTable({
      baseId: ctx.baseId,
      name: `Field Limit ${Date.now()}`,
      fields: Array.from({ length: maxFieldCount }, (_, index) => ({
        id: createFieldId(),
        type: 'singleLineText',
        name: index === 0 ? 'Name' : `Field ${index}`,
        isPrimary: index === 0,
      })),
    });

    try {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: limitedTable.id,
          field: {
            id: createFieldId(),
            type: 'singleLineText',
            name: 'Overflow',
          },
        }),
      });
      const raw = await response.json();

      expect(response.status).toBe(400);
      const parsed = createFieldErrorResponseSchema.safeParse(raw);
      expect(parsed.success).toBe(true);
      if (!parsed.success) {
        return;
      }

      expect(parsed.data.ok).toBe(false);
      expect(parsed.data.error.code).toBe(TABLE_FIELD_LIMIT_ERROR_CODE);
      expect(parsed.data.error.message).toContain(String(maxFieldCount));
      expect(parsed.data.error.details).toMatchObject({
        tableId: limitedTable.id,
        currentFieldCount: maxFieldCount,
        attemptedFieldCount: maxFieldCount + 1,
        maxFieldCount,
      });

      const latestTable = await getTableById(limitedTable.id);
      expect(latestTable.fields).toHaveLength(maxFieldCount);
    } finally {
      await ctx.deleteTable(limitedTable.id).catch(() => undefined);
    }
  });

  describe('link fields', () => {
    const relationshipCases = [
      { relationship: 'oneOne', symmetricRelationship: 'oneOne' },
      { relationship: 'manyMany', symmetricRelationship: 'manyMany' },
      { relationship: 'oneMany', symmetricRelationship: 'manyOne' },
      { relationship: 'manyOne', symmetricRelationship: 'oneMany' },
    ] as const;

    const directionCases = [
      { isOneWay: false, direction: 'two-way', expectSymmetric: true },
      { isOneWay: true, direction: 'one-way', expectSymmetric: false },
    ] as const;

    const targetCases = [{ target: 'foreign' }, { target: 'self' }] as const;

    const linkCases = targetCases.flatMap((targetCase) =>
      directionCases.flatMap((directionCase) =>
        relationshipCases.map((relationshipCase) => ({
          ...relationshipCase,
          ...directionCase,
          target: targetCase.target,
          caseLabel: `${targetCase.target}-${directionCase.direction}-${relationshipCase.relationship}`,
        }))
      )
    );

    test.each(linkCases)('creates link fields for $caseLabel', async (entry) => {
      const linkFieldId = createFieldId();
      const linkForeignTableId = entry.target === 'self' ? tableId : foreignTableId;
      const lookupFieldId = entry.target === 'self' ? tablePrimaryFieldId : foreignPrimaryFieldId;

      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId,
          field: {
            type: 'link',
            id: linkFieldId,
            name: `Link ${entry.relationship} ${entry.direction} ${entry.target} ${linkFieldId}`,
            options: {
              relationship: entry.relationship,
              foreignTableId: linkForeignTableId,
              lookupFieldId,
              isOneWay: entry.isOneWay,
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed for link: ${JSON.stringify(rawBody)}`);
      }
      expect(response.status).toBe(200);

      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === linkFieldId);
      expect(created).toBeTruthy();
      if (!created || created.type !== 'link') return;
      expect(created.options.relationship).toBe(entry.relationship);
      expect(created.options.foreignTableId).toBe(linkForeignTableId);
      expect(created.options.lookupFieldId).toBe(lookupFieldId);
      expect(created.options.isOneWay ?? false).toBe(entry.isOneWay);

      const targetTableId = entry.target === 'self' ? tableId : foreignTableId;
      const targetTable = await getTableById(targetTableId);
      const symmetricLinks = targetTable.fields.filter(
        (field) => field.type === 'link' && field.options.symmetricFieldId === linkFieldId
      ) as Array<{ type: 'link'; options: { relationship: string; foreignTableId: string } }>;

      if (entry.expectSymmetric) {
        expect(symmetricLinks).toHaveLength(1);
        if (symmetricLinks.length === 0) return;
        expect(symmetricLinks[0].options.relationship).toBe(entry.symmetricRelationship);
        expect(symmetricLinks[0].options.foreignTableId).toBe(tableId);
      } else {
        expect(symmetricLinks).toHaveLength(0);
      }
    });

    test.each([
      { labelName: 'Label', explicit: false, expected: 'label' },
      { labelName: 'Other', explicit: false, expected: 'primary' },
      { labelName: 'label', explicit: false, expected: 'primary' },
      { labelName: 'Label', explicit: true, expected: 'primary' },
    ])('resolves link display priority: $labelName, explicit=$explicit', async (entry) => {
      const primaryId = createFieldId();
      const labelId = createFieldId();
      const target = await createTable({
        baseId: ctx.baseId,
        name: 'Link Display Target',
        fields: [
          { id: primaryId, type: 'singleLineText', name: 'Name', isPrimary: true },
          { id: labelId, type: 'singleLineText', name: entry.labelName },
        ],
      });
      const linkId = createFieldId();
      try {
        const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseId: ctx.baseId,
            tableId,
            field: {
              id: linkId,
              type: 'link',
              name: `Display ${linkId}`,
              options: {
                relationship: 'manyOne',
                foreignTableId: target.id,
                ...(entry.explicit ? { lookupFieldId: primaryId } : {}),
              },
            },
          }),
        });
        expect(response.status).toBe(200);
        const parsed = createFieldOkResponseSchema.parse(await response.json());
        if (!parsed.ok) throw new Error('Link creation failed');
        const created = parsed.data.table.fields.find((field) => field.id === linkId);
        expect(created?.type).toBe('link');
        if (created?.type !== 'link') throw new Error('Created link missing');
        expect(created.options.lookupFieldId).toBe(
          entry.expected === 'label' ? labelId : primaryId
        );
        const stored = await getTableById(tableId);
        expect(stored.fields.find((field) => field.id === linkId)).toMatchObject({
          options: { lookupFieldId: entry.expected === 'label' ? labelId : primaryId },
        });
      } finally {
        await ctx.deleteTable(target.id);
      }
    });

    it('does not persist same-base baseId onto symmetric link fields', async () => {
      const linkFieldId = createFieldId();
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId,
          field: {
            type: 'link',
            id: linkFieldId,
            name: `Same Base Link ${linkFieldId}`,
            options: {
              baseId: ctx.baseId,
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed for same-base link: ${JSON.stringify(rawBody)}`);
      }
      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === linkFieldId);
      expect(created).toBeTruthy();
      if (!created || created.type !== 'link') return;

      const symmetricFieldId = created.options.symmetricFieldId;
      expect(typeof symmetricFieldId).toBe('string');
      if (typeof symmetricFieldId !== 'string') return;

      const foreignTable = await getTableById(foreignTableId);
      const symmetric = foreignTable.fields.find((field) => field.id === symmetricFieldId);
      expect(symmetric).toBeTruthy();
      if (!symmetric || symmetric.type !== 'link') return;

      expect(symmetric.options.baseId).toBeUndefined();
    });

    it('works out link storage names and ignores the ones in the request', async () => {
      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: 'Configured Link Host',
        fields: [{ type: 'singleLineText', name: 'Name' }],
      });
      const foreignTable = await createTable({
        baseId: ctx.baseId,
        name: 'Configured Link Foreign',
        fields: [{ type: 'singleLineText', name: 'Name' }],
      });

      try {
        const foreignPrimary = foreignTable.fields.find((field) => field.isPrimary);
        expect(foreignPrimary).toBeTruthy();
        if (!foreignPrimary) return;

        const linkFieldId = createFieldId();
        const symmetricFieldId = createFieldId();

        const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseId: ctx.baseId,
            tableId: hostTable.id,
            field: {
              type: 'link',
              id: linkFieldId,
              name: `Configured Link ${linkFieldId}`,
              options: {
                relationship: 'manyMany',
                foreignTableId: foreignTable.id,
                lookupFieldId: foreignPrimary.id,
                symmetricFieldId,
                fkHostTableName: `${ctx.baseId}.junction_from_request`,
                selfKeyName: '__fk_self_from_request',
                foreignKeyName: '__fk_foreign_from_request',
              },
            },
          }),
        });

        const rawBody = await response.json();
        if (response.status !== 200) {
          throw new Error(`CreateField failed for configured link: ${JSON.stringify(rawBody)}`);
        }
        const parsed = createFieldOkResponseSchema.safeParse(rawBody);
        expect(parsed.success).toBe(true);
        if (!parsed.success || !parsed.data.ok) return;

        const created = parsed.data.data.table.fields.find((field) => field.id === linkFieldId);
        expect(created).toBeTruthy();
        if (!created || created.type !== 'link') return;
        expect(created.options.fkHostTableName).toBe(
          `${ctx.baseId}.junction_${linkFieldId}_${symmetricFieldId}`
        );
        expect(created.options.selfKeyName).toBe(`__fk_${symmetricFieldId}`);
        expect(created.options.foreignKeyName).toBe(`__fk_${linkFieldId}`);

        const hostRecord = await ctx.createRecord(hostTable.id, { Name: 'host-1' });
        const foreignRecord = await ctx.createRecord(foreignTable.id, { Name: 'foreign-1' });
        await ctx.updateRecord(hostTable.id, hostRecord.id, {
          [linkFieldId]: [{ id: foreignRecord.id }],
        });

        const records = await ctx.listRecords(hostTable.id);
        expect(records[0]?.fields?.[linkFieldId]).toEqual([
          { id: foreignRecord.id, title: 'foreign-1' },
        ]);
      } finally {
        await ctx.deleteTable(hostTable.id).catch(() => undefined);
        await ctx.deleteTable(foreignTable.id).catch(() => undefined);
      }
    });

    it('defaults lookupFieldId to foreign primary when omitted', async () => {
      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: 'Default Lookup Host',
        fields: [{ type: 'singleLineText', name: 'Name' }],
      });
      const foreignTable = await createTable({
        baseId: ctx.baseId,
        name: 'Default Lookup Foreign',
        fields: [{ type: 'singleLineText', name: 'Title' }],
      });

      try {
        const hostPrimary = hostTable.fields.find((field) => field.isPrimary);
        const foreignPrimary = foreignTable.fields.find((field) => field.isPrimary);
        expect(hostPrimary).toBeTruthy();
        expect(foreignPrimary).toBeTruthy();
        if (!hostPrimary || !foreignPrimary) return;

        const linkFieldId = createFieldId();
        const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseId: ctx.baseId,
            tableId: hostTable.id,
            field: {
              type: 'link',
              id: linkFieldId,
              name: `Lookup Default ${linkFieldId}`,
              options: {
                relationship: 'manyMany',
                foreignTableId: foreignTable.id,
              },
            },
          }),
        });

        const rawBody = await response.json();
        if (response.status !== 200) {
          throw new Error(`CreateField failed for default lookup: ${JSON.stringify(rawBody)}`);
        }
        const parsed = createFieldOkResponseSchema.safeParse(rawBody);
        expect(parsed.success).toBe(true);
        if (!parsed.success || !parsed.data.ok) return;

        const created = parsed.data.data.table.fields.find((field) => field.id === linkFieldId);
        expect(created).toBeTruthy();
        if (!created || created.type !== 'link') return;
        expect(created.options.lookupFieldId).toBe(foreignPrimary.id);

        const symmetricFieldId = created.options.symmetricFieldId;
        expect(typeof symmetricFieldId).toBe('string');
        if (typeof symmetricFieldId !== 'string') return;

        const foreignTableNext = await getTableById(foreignTable.id);
        const symmetric = foreignTableNext.fields.find((field) => field.id === symmetricFieldId);
        expect(symmetric).toBeTruthy();
        if (!symmetric || symmetric.type !== 'link') return;
        expect(symmetric.options.lookupFieldId).toBe(hostPrimary.id);
      } finally {
        await ctx.deleteTable(hostTable.id).catch(() => undefined);
        await ctx.deleteTable(foreignTable.id).catch(() => undefined);
      }
    });
  });

  describe('rollup fields', () => {
    type FieldTypeLiteral = ITableFieldInput['type'];
    type LookupCellValueType = 'string' | 'number' | 'dateTime' | 'boolean';
    type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number];

    type LookupFieldContext = {
      rollupSourceTableId: string;
    };

    type LookupFieldSpec = {
      type: FieldTypeLiteral;
      label: string;
      id: string;
      name: string;
      cellValueType: LookupCellValueType;
      buildInput: (context: LookupFieldContext) => ITableFieldInput;
    };

    type LookupFieldFactory = () => ReadonlyArray<LookupFieldSpec>;

    const rollupSourcePrimaryFieldId = createFieldId();
    const rollupSourceNumberFieldId = createFieldId();

    const rollupForeignPrimaryFieldId = createFieldId();
    const rollupForeignLongTextFieldId = createFieldId();
    const rollupForeignNumberFieldId = createFieldId();
    const rollupForeignRatingFieldId = createFieldId();
    const rollupForeignSingleSelectFieldId = createFieldId();
    const rollupForeignMultipleSelectFieldId = createFieldId();
    const rollupForeignCheckboxFieldId = createFieldId();
    const rollupForeignAttachmentFieldId = createFieldId();
    const rollupForeignDateFieldId = createFieldId();
    const rollupForeignCreatedTimeFieldId = createFieldId();
    const rollupForeignLastModifiedTimeFieldId = createFieldId();
    const rollupForeignAutoNumberFieldId = createFieldId();
    const rollupForeignUserFieldId = createFieldId();
    const rollupForeignCreatedByFieldId = createFieldId();
    const rollupForeignLastModifiedByFieldId = createFieldId();
    const rollupForeignButtonFieldId = createFieldId();
    const rollupForeignLinkFieldId = createFieldId();
    const rollupForeignRollupFieldId = createFieldId();
    const rollupForeignFormulaNumberFieldId = createFieldId();
    const rollupForeignFormulaStringFieldId = createFieldId();
    const rollupForeignFormulaBooleanFieldId = createFieldId();
    const rollupForeignFormulaDateFieldId = createFieldId();

    const rollupHostPrimaryFieldId = createFieldId();
    const rollupHostLinkFieldId = createFieldId();

    // Map by field type to enforce exhaustive coverage when new types are added.
    const lookupFieldFactories: Record<FieldTypeLiteral, LookupFieldFactory> = {
      singleLineText: () => [
        {
          type: 'singleLineText',
          label: 'singleLineText',
          id: rollupForeignPrimaryFieldId,
          name: 'Lookup Name',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'singleLineText',
            id: rollupForeignPrimaryFieldId,
            name: 'Lookup Name',
            isPrimary: true,
          }),
        },
      ],
      longText: () => [
        {
          type: 'longText',
          label: 'longText',
          id: rollupForeignLongTextFieldId,
          name: 'Lookup Notes',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'longText',
            id: rollupForeignLongTextFieldId,
            name: 'Lookup Notes',
          }),
        },
      ],
      number: () => [
        {
          type: 'number',
          label: 'number',
          id: rollupForeignNumberFieldId,
          name: 'Lookup Amount',
          cellValueType: 'number',
          buildInput: () => ({
            type: 'number',
            id: rollupForeignNumberFieldId,
            name: 'Lookup Amount',
          }),
        },
      ],
      rating: () => [
        {
          type: 'rating',
          label: 'rating',
          id: rollupForeignRatingFieldId,
          name: 'Lookup Rating',
          cellValueType: 'number',
          buildInput: () => ({
            type: 'rating',
            id: rollupForeignRatingFieldId,
            name: 'Lookup Rating',
            options: { max: 5 },
          }),
        },
      ],
      formula: () => [
        {
          type: 'formula',
          label: 'formula:number',
          id: rollupForeignFormulaNumberFieldId,
          name: 'Formula Number',
          cellValueType: 'number',
          buildInput: () => ({
            type: 'formula',
            id: rollupForeignFormulaNumberFieldId,
            name: 'Formula Number',
            options: { expression: `{${rollupForeignNumberFieldId}}` },
          }),
        },
        {
          type: 'formula',
          label: 'formula:string',
          id: rollupForeignFormulaStringFieldId,
          name: 'Formula Text',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'formula',
            id: rollupForeignFormulaStringFieldId,
            name: 'Formula Text',
            options: { expression: `{${rollupForeignPrimaryFieldId}}` },
          }),
        },
        {
          type: 'formula',
          label: 'formula:boolean',
          id: rollupForeignFormulaBooleanFieldId,
          name: 'Formula Boolean',
          cellValueType: 'boolean',
          buildInput: () => ({
            type: 'formula',
            id: rollupForeignFormulaBooleanFieldId,
            name: 'Formula Boolean',
            options: { expression: `{${rollupForeignCheckboxFieldId}}` },
          }),
        },
        {
          type: 'formula',
          label: 'formula:dateTime',
          id: rollupForeignFormulaDateFieldId,
          name: 'Formula Date',
          cellValueType: 'dateTime',
          buildInput: () => ({
            type: 'formula',
            id: rollupForeignFormulaDateFieldId,
            name: 'Formula Date',
            options: { expression: `{${rollupForeignDateFieldId}}` },
          }),
        },
      ],
      rollup: () => [
        {
          type: 'rollup',
          label: 'rollup:number',
          id: rollupForeignRollupFieldId,
          name: 'Lookup Rollup',
          cellValueType: 'number',
          buildInput: (context) => ({
            type: 'rollup',
            id: rollupForeignRollupFieldId,
            name: 'Lookup Rollup',
            options: { expression: 'sum({values})' },
            config: {
              linkFieldId: rollupForeignLinkFieldId,
              foreignTableId: context.rollupSourceTableId,
              lookupFieldId: rollupSourceNumberFieldId,
            },
          }),
        },
      ],
      singleSelect: () => [
        {
          type: 'singleSelect',
          label: 'singleSelect',
          id: rollupForeignSingleSelectFieldId,
          name: 'Lookup Status',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'singleSelect',
            id: rollupForeignSingleSelectFieldId,
            name: 'Lookup Status',
            options: ['Todo', 'Done'],
          }),
        },
      ],
      multipleSelect: () => [
        {
          type: 'multipleSelect',
          label: 'multipleSelect',
          id: rollupForeignMultipleSelectFieldId,
          name: 'Lookup Tags',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'multipleSelect',
            id: rollupForeignMultipleSelectFieldId,
            name: 'Lookup Tags',
            options: ['Alpha', 'Beta'],
          }),
        },
      ],
      checkbox: () => [
        {
          type: 'checkbox',
          label: 'checkbox',
          id: rollupForeignCheckboxFieldId,
          name: 'Lookup Done',
          cellValueType: 'boolean',
          buildInput: () => ({
            type: 'checkbox',
            id: rollupForeignCheckboxFieldId,
            name: 'Lookup Done',
          }),
        },
      ],
      attachment: () => [
        {
          type: 'attachment',
          label: 'attachment',
          id: rollupForeignAttachmentFieldId,
          name: 'Lookup Files',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'attachment',
            id: rollupForeignAttachmentFieldId,
            name: 'Lookup Files',
          }),
        },
      ],
      date: () => [
        {
          type: 'date',
          label: 'date',
          id: rollupForeignDateFieldId,
          name: 'Lookup Date',
          cellValueType: 'dateTime',
          buildInput: () => ({
            type: 'date',
            id: rollupForeignDateFieldId,
            name: 'Lookup Date',
          }),
        },
      ],
      createdTime: () => [
        {
          type: 'createdTime',
          label: 'createdTime',
          id: rollupForeignCreatedTimeFieldId,
          name: 'Lookup Created At',
          cellValueType: 'dateTime',
          buildInput: () => ({
            type: 'createdTime',
            id: rollupForeignCreatedTimeFieldId,
            name: 'Lookup Created At',
          }),
        },
      ],
      lastModifiedTime: () => [
        {
          type: 'lastModifiedTime',
          label: 'lastModifiedTime',
          id: rollupForeignLastModifiedTimeFieldId,
          name: 'Lookup Updated At',
          cellValueType: 'dateTime',
          buildInput: () => ({
            type: 'lastModifiedTime',
            id: rollupForeignLastModifiedTimeFieldId,
            name: 'Lookup Updated At',
          }),
        },
      ],
      autoNumber: () => [
        {
          type: 'autoNumber',
          label: 'autoNumber',
          id: rollupForeignAutoNumberFieldId,
          name: 'Lookup Auto Number',
          cellValueType: 'number',
          buildInput: () => ({
            type: 'autoNumber',
            id: rollupForeignAutoNumberFieldId,
            name: 'Lookup Auto Number',
          }),
        },
      ],
      user: () => [
        {
          type: 'user',
          label: 'user',
          id: rollupForeignUserFieldId,
          name: 'Lookup Owner',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'user',
            id: rollupForeignUserFieldId,
            name: 'Lookup Owner',
            options: { isMultiple: true },
          }),
        },
      ],
      createdBy: () => [
        {
          type: 'createdBy',
          label: 'createdBy',
          id: rollupForeignCreatedByFieldId,
          name: 'Lookup Created By',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'createdBy',
            id: rollupForeignCreatedByFieldId,
            name: 'Lookup Created By',
          }),
        },
      ],
      lastModifiedBy: () => [
        {
          type: 'lastModifiedBy',
          label: 'lastModifiedBy',
          id: rollupForeignLastModifiedByFieldId,
          name: 'Lookup Last Edited By',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'lastModifiedBy',
            id: rollupForeignLastModifiedByFieldId,
            name: 'Lookup Last Edited By',
          }),
        },
      ],
      button: () => [
        {
          type: 'button',
          label: 'button',
          id: rollupForeignButtonFieldId,
          name: 'Lookup Action',
          cellValueType: 'string',
          buildInput: () => ({
            type: 'button',
            id: rollupForeignButtonFieldId,
            name: 'Lookup Action',
          }),
        },
      ],
      link: () => [
        {
          type: 'link',
          label: 'link',
          id: rollupForeignLinkFieldId,
          name: 'Lookup Link',
          cellValueType: 'string',
          buildInput: (context) => ({
            type: 'link',
            id: rollupForeignLinkFieldId,
            name: 'Lookup Link',
            options: {
              relationship: 'manyMany',
              foreignTableId: context.rollupSourceTableId,
              lookupFieldId: rollupSourcePrimaryFieldId,
            },
          }),
        },
      ],
      // Lookup fields cannot be used as rollup source (no nested lookup)
      lookup: () => [],
      // Conditional fields cannot be used as rollup source
      conditionalRollup: () => [],
      conditionalLookup: () => [],
    };

    const lookupFieldSpecs = Object.values(lookupFieldFactories).flatMap((factory) => factory());

    const rollupFunctionSupport: Record<LookupCellValueType, ReadonlySet<RollupFunction>> = {
      string: new Set(getRollupFunctionsByCellValueType(CellValueType.string())),
      number: new Set(getRollupFunctionsByCellValueType(CellValueType.number())),
      dateTime: new Set(getRollupFunctionsByCellValueType(CellValueType.dateTime())),
      boolean: new Set(getRollupFunctionsByCellValueType(CellValueType.boolean())),
    };

    const rollupCases = lookupFieldSpecs.flatMap((lookup) =>
      ROLLUP_FUNCTIONS.map((expression) => ({
        caseLabel: `${lookup.label}-${expression}`,
        lookupLabel: lookup.label,
        lookupFieldId: lookup.id,
        cellValueType: lookup.cellValueType,
        expression,
        expectOk:
          lookup.type !== 'button' && rollupFunctionSupport[lookup.cellValueType].has(expression),
      }))
    );

    let rollupHostTableId: string;
    let rollupForeignTableId: string;

    beforeAll(async () => {
      const sourceTable = await createTable({
        baseId: ctx.baseId,
        name: 'Rollup Source',
        fields: [
          {
            type: 'singleLineText',
            id: rollupSourcePrimaryFieldId,
            name: 'Name',
            isPrimary: true,
          },
          { type: 'number', id: rollupSourceNumberFieldId, name: 'Amount' },
        ],
      });

      const lookupContext: LookupFieldContext = {
        rollupSourceTableId: sourceTable.id,
      };

      const foreignTable = await createTable({
        baseId: ctx.baseId,
        name: 'Rollup Lookup',
        fields: lookupFieldSpecs.map((spec) => spec.buildInput(lookupContext)),
      });
      rollupForeignTableId = foreignTable.id;

      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: 'Rollup Host',
        fields: [
          {
            type: 'singleLineText',
            id: rollupHostPrimaryFieldId,
            name: 'Name',
            isPrimary: true,
          },
        ],
      });
      rollupHostTableId = hostTable.id;

      const linkResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: rollupHostTableId,
          field: {
            type: 'link',
            id: rollupHostLinkFieldId,
            name: 'Lookup Table',
            options: {
              relationship: 'manyMany',
              foreignTableId: rollupForeignTableId,
              lookupFieldId: rollupForeignPrimaryFieldId,
            },
          },
        }),
      });

      const linkRaw = await linkResponse.json();
      if (linkResponse.status !== 200) {
        throw new Error(`CreateField failed for rollup link: ${JSON.stringify(linkRaw)}`);
      }
      const linkParsed = createFieldOkResponseSchema.safeParse(linkRaw);
      expect(linkParsed.success).toBe(true);
      if (!linkParsed.success || !linkParsed.data.ok) {
        throw new Error(`Failed to create rollup link: ${JSON.stringify(linkRaw)}`);
      }
    });

    test.each(rollupCases)('validates rollup create for $caseLabel', async (entry) => {
      const rollupFieldId = createFieldId();
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: rollupHostTableId,
          field: {
            type: 'rollup',
            id: rollupFieldId,
            name: `Rollup ${entry.lookupLabel} ${entry.expression} ${rollupFieldId}`,
            options: { expression: entry.expression },
            config: {
              linkFieldId: rollupHostLinkFieldId,
              foreignTableId: rollupForeignTableId,
              lookupFieldId: entry.lookupFieldId,
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (!entry.expectOk) {
        expect(response.status).toBe(400);
        const parsed = createFieldErrorResponseSchema.safeParse(rawBody);
        expect(parsed.success).toBe(true);
        return;
      }

      if (response.status !== 200) {
        throw new Error(`CreateField failed for rollup: ${JSON.stringify(rawBody)}`);
      }
      expect(response.status).toBe(200);
      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === rollupFieldId);
      expect(created).toBeTruthy();
      if (!created || created.type !== 'rollup') return;
      expect(created.options.expression).toBe(entry.expression);
      expect(created.config.lookupFieldId).toBe(entry.lookupFieldId);
      expect(created.hasError).toBeUndefined();
    });
  });

  describe('lookup fields', () => {
    type FieldTypeLiteral = ITableFieldInput['type'];

    type LookupFieldSpec = {
      type: FieldTypeLiteral;
      label: string;
      id: string;
      name: string;
      expectedCellValueType: string;
      expectedIsMultiple: boolean;
      expectedOptions: Record<string, unknown>;
      buildInput: () => ITableFieldInput;
    };

    type LookupFieldFactory = () => ReadonlyArray<LookupFieldSpec>;

    const lookupForeignPrimaryFieldId = createFieldId();
    const lookupForeignLongTextFieldId = createFieldId();
    const lookupForeignNumberFieldId = createFieldId();
    const lookupForeignRatingFieldId = createFieldId();
    const lookupForeignSingleSelectFieldId = createFieldId();
    const lookupForeignMultipleSelectFieldId = createFieldId();
    const lookupForeignCheckboxFieldId = createFieldId();
    const lookupForeignAttachmentFieldId = createFieldId();
    const lookupForeignDateFieldId = createFieldId();
    const lookupForeignCreatedTimeFieldId = createFieldId();
    const lookupForeignAutoNumberFieldId = createFieldId();
    const lookupForeignUserFieldId = createFieldId();
    const lookupForeignCreatedByFieldId = createFieldId();

    const lookupHostPrimaryFieldId = createFieldId();
    const lookupHostLinkFieldId = createFieldId();

    // Map by field type to test lookup for different inner field types
    const lookupFieldFactories: Partial<Record<FieldTypeLiteral, LookupFieldFactory>> = {
      singleLineText: () => [
        {
          type: 'singleLineText',
          label: 'singleLineText',
          id: lookupForeignPrimaryFieldId,
          name: 'Lookup Name',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: { showAs: { type: 'email' }, defaultValue: 'test@example.com' },
          buildInput: () => ({
            type: 'singleLineText',
            id: lookupForeignPrimaryFieldId,
            name: 'Lookup Name',
            isPrimary: true,
            options: { showAs: { type: 'email' }, defaultValue: 'test@example.com' },
          }),
        },
      ],
      longText: () => [
        {
          type: 'longText',
          label: 'longText',
          id: lookupForeignLongTextFieldId,
          name: 'Lookup Notes',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: { defaultValue: 'Notes content' },
          buildInput: () => ({
            type: 'longText',
            id: lookupForeignLongTextFieldId,
            name: 'Lookup Notes',
            options: { defaultValue: 'Notes content' },
          }),
        },
      ],
      number: () => [
        {
          type: 'number',
          label: 'number',
          id: lookupForeignNumberFieldId,
          name: 'Lookup Amount',
          expectedCellValueType: 'number',
          expectedIsMultiple: true,
          expectedOptions: {
            formatting: { type: 'currency', precision: 2, symbol: '$' },
            defaultValue: 100,
          },
          buildInput: () => ({
            type: 'number',
            id: lookupForeignNumberFieldId,
            name: 'Lookup Amount',
            options: {
              formatting: { type: 'currency', precision: 2, symbol: '$' },
              defaultValue: 100,
            },
          }),
        },
      ],
      rating: () => [
        {
          type: 'rating',
          label: 'rating',
          id: lookupForeignRatingFieldId,
          name: 'Lookup Rating',
          expectedCellValueType: 'number',
          expectedIsMultiple: true,
          expectedOptions: { max: 5, icon: 'heart', color: 'redBright' },
          buildInput: () => ({
            type: 'rating',
            id: lookupForeignRatingFieldId,
            name: 'Lookup Rating',
            options: { max: 5, icon: 'heart', color: 'redBright' },
          }),
        },
      ],
      singleSelect: () => [
        {
          type: 'singleSelect',
          label: 'singleSelect',
          id: lookupForeignSingleSelectFieldId,
          name: 'Lookup Status',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: {
            choices: [
              { id: 'lkp1', name: 'Active', color: 'green' },
              { id: 'lkp2', name: 'Inactive', color: 'gray' },
            ],
            defaultValue: 'Active',
          },
          buildInput: () => ({
            type: 'singleSelect',
            id: lookupForeignSingleSelectFieldId,
            name: 'Lookup Status',
            options: {
              choices: [
                { id: 'lkp1', name: 'Active', color: 'green' },
                { id: 'lkp2', name: 'Inactive', color: 'gray' },
              ],
              defaultValue: 'Active',
            },
          }),
        },
      ],
      multipleSelect: () => [
        {
          type: 'multipleSelect',
          label: 'multipleSelect',
          id: lookupForeignMultipleSelectFieldId,
          name: 'Lookup Tags',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: {
            choices: [
              { id: 'lkp3', name: 'TagA', color: 'purple' },
              { id: 'lkp4', name: 'TagB', color: 'teal' },
            ],
          },
          buildInput: () => ({
            type: 'multipleSelect',
            id: lookupForeignMultipleSelectFieldId,
            name: 'Lookup Tags',
            options: {
              choices: [
                { id: 'lkp3', name: 'TagA', color: 'purple' },
                { id: 'lkp4', name: 'TagB', color: 'teal' },
              ],
            },
          }),
        },
      ],
      checkbox: () => [
        {
          type: 'checkbox',
          label: 'checkbox',
          id: lookupForeignCheckboxFieldId,
          name: 'Lookup Done',
          expectedCellValueType: 'boolean',
          expectedIsMultiple: true,
          expectedOptions: { defaultValue: true },
          buildInput: () => ({
            type: 'checkbox',
            id: lookupForeignCheckboxFieldId,
            name: 'Lookup Done',
            options: { defaultValue: true },
          }),
        },
      ],
      attachment: () => [
        {
          type: 'attachment',
          label: 'attachment',
          id: lookupForeignAttachmentFieldId,
          name: 'Lookup Files',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: {},
          buildInput: () => ({
            type: 'attachment',
            id: lookupForeignAttachmentFieldId,
            name: 'Lookup Files',
          }),
        },
      ],
      date: () => [
        {
          type: 'date',
          label: 'date',
          id: lookupForeignDateFieldId,
          name: 'Lookup Date',
          expectedCellValueType: 'dateTime',
          expectedIsMultiple: true,
          expectedOptions: {
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
          },
          buildInput: () => ({
            type: 'date',
            id: lookupForeignDateFieldId,
            name: 'Lookup Date',
            options: {
              formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            },
          }),
        },
      ],
      createdTime: () => [
        {
          type: 'createdTime',
          label: 'createdTime',
          id: lookupForeignCreatedTimeFieldId,
          name: 'Lookup Created At',
          expectedCellValueType: 'dateTime',
          expectedIsMultiple: true,
          expectedOptions: {
            expression: 'CREATED_TIME()',
            formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
          },
          buildInput: () => ({
            type: 'createdTime',
            id: lookupForeignCreatedTimeFieldId,
            name: 'Lookup Created At',
            options: {
              formatting: { date: 'YYYY-MM-DD', time: 'HH:mm', timeZone: 'utc' },
            },
          }),
        },
      ],
      autoNumber: () => [
        {
          type: 'autoNumber',
          label: 'autoNumber',
          id: lookupForeignAutoNumberFieldId,
          name: 'Lookup Auto Number',
          expectedCellValueType: 'number',
          expectedIsMultiple: true,
          expectedOptions: { expression: 'AUTO_NUMBER()' },
          buildInput: () => ({
            type: 'autoNumber',
            id: lookupForeignAutoNumberFieldId,
            name: 'Lookup Auto Number',
          }),
        },
      ],
      user: () => [
        {
          type: 'user',
          label: 'user',
          id: lookupForeignUserFieldId,
          name: 'Lookup Owner',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: { isMultiple: true, shouldNotify: false },
          buildInput: () => ({
            type: 'user',
            id: lookupForeignUserFieldId,
            name: 'Lookup Owner',
            options: { isMultiple: true, shouldNotify: false },
          }),
        },
      ],
      createdBy: () => [
        {
          type: 'createdBy',
          label: 'createdBy',
          id: lookupForeignCreatedByFieldId,
          name: 'Lookup Created By',
          expectedCellValueType: 'string',
          expectedIsMultiple: true,
          expectedOptions: {},
          buildInput: () => ({
            type: 'createdBy',
            id: lookupForeignCreatedByFieldId,
            name: 'Lookup Created By',
          }),
        },
      ],
    };

    const lookupFieldSpecs = Object.values(lookupFieldFactories).flatMap((factory) =>
      factory ? factory() : []
    );

    type LookupCase = {
      caseLabel: string;
      lookupFieldId: string;
      innerType: FieldTypeLiteral;
      expectedCellValueType: string;
      expectedIsMultiple: boolean;
      expectedOptions: Record<string, unknown>;
    };

    const lookupCases: LookupCase[] = lookupFieldSpecs.map((spec) => ({
      caseLabel: spec.label,
      lookupFieldId: spec.id,
      innerType: spec.type,
      expectedCellValueType: spec.expectedCellValueType,
      expectedIsMultiple: spec.expectedIsMultiple,
      expectedOptions: spec.expectedOptions,
    }));

    let lookupHostTableId: string;
    let lookupForeignTableId: string;

    beforeAll(async () => {
      // Create foreign table with various field types
      const foreignTable = await createTable({
        baseId: ctx.baseId,
        name: 'Lookup Foreign',
        fields: lookupFieldSpecs.map((spec) => spec.buildInput()),
      });
      lookupForeignTableId = foreignTable.id;

      // Create host table
      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: 'Lookup Host',
        fields: [
          {
            type: 'singleLineText',
            id: lookupHostPrimaryFieldId,
            name: 'Name',
            isPrimary: true,
          },
        ],
      });
      lookupHostTableId = hostTable.id;

      // Create link field from host to foreign
      const linkResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'link',
            id: lookupHostLinkFieldId,
            name: 'Link to Foreign',
            options: {
              relationship: 'manyMany',
              foreignTableId: lookupForeignTableId,
              lookupFieldId: lookupForeignPrimaryFieldId,
            },
          },
        }),
      });

      const linkRaw = await linkResponse.json();
      if (linkResponse.status !== 200) {
        throw new Error(`CreateField failed for lookup link: ${JSON.stringify(linkRaw)}`);
      }
      const linkParsed = createFieldOkResponseSchema.safeParse(linkRaw);
      expect(linkParsed.success).toBe(true);
      if (!linkParsed.success || !linkParsed.data.ok) {
        throw new Error(`Failed to create lookup link: ${JSON.stringify(linkRaw)}`);
      }
    });

    test.each(lookupCases)('creates lookup field for $caseLabel inner type', async (entry) => {
      const lookupFieldId = createFieldId();
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'lookup',
            id: lookupFieldId,
            name: `Lookup ${entry.caseLabel} ${lookupFieldId}`,
            options: {
              linkFieldId: lookupHostLinkFieldId,
              foreignTableId: lookupForeignTableId,
              lookupFieldId: entry.lookupFieldId,
            },
          },
        }),
      });

      const rawBody = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed for lookup: ${JSON.stringify(rawBody)}`);
      }
      expect(response.status).toBe(200);

      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((field) => field.id === lookupFieldId);
      expect(created).toBeTruthy();
      if (!created) return;

      // Verify isLookup flag
      expect(created.isLookup).toBe(true);

      // Verify lookupOptions with exact values
      expect(created.lookupOptions).toEqual({
        linkFieldId: lookupHostLinkFieldId,
        foreignTableId: lookupForeignTableId,
        lookupFieldId: entry.lookupFieldId,
      });

      // Verify the inner type matches the expected type
      expect(created.type).toBe(entry.innerType);

      // Verify options match the inner field's expected options
      expect(created.options).toEqual(entry.expectedOptions);
    });

    it('creates nested lookup field (lookup -> lookup -> number)', async () => {
      // Table1: has a number field
      const nestedTable1NumberFieldId = createFieldId();
      const nestedTable1PrimaryFieldId = createFieldId();
      const nestedTable1 = await createTable({
        baseId: ctx.baseId,
        name: 'Nested Lookup Table1',
        fields: [
          { type: 'singleLineText', id: nestedTable1PrimaryFieldId, name: 'Name', isPrimary: true },
          {
            type: 'number',
            id: nestedTable1NumberFieldId,
            name: 'Amount',
            options: { formatting: { type: 'decimal', precision: 2 } },
          },
        ],
      });

      // Table2: links to Table1, has lookup to Table1's number field
      const nestedTable2PrimaryFieldId = createFieldId();
      const nestedTable2 = await createTable({
        baseId: ctx.baseId,
        name: 'Nested Lookup Table2',
        fields: [
          { type: 'singleLineText', id: nestedTable2PrimaryFieldId, name: 'Name', isPrimary: true },
        ],
      });

      const nestedTable2LinkFieldId = createFieldId();
      await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: nestedTable2.id,
          field: {
            type: 'link',
            id: nestedTable2LinkFieldId,
            name: 'Link to Table1',
            options: {
              relationship: 'manyMany',
              foreignTableId: nestedTable1.id,
              lookupFieldId: nestedTable1PrimaryFieldId,
            },
          },
        }),
      });

      const nestedTable2LookupFieldId = createFieldId();
      const table2LookupResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: nestedTable2.id,
          field: {
            type: 'lookup',
            id: nestedTable2LookupFieldId,
            name: 'Lookup Amount from Table1',
            options: {
              linkFieldId: nestedTable2LinkFieldId,
              foreignTableId: nestedTable1.id,
              lookupFieldId: nestedTable1NumberFieldId,
            },
          },
        }),
      });
      expect(table2LookupResponse.status).toBe(200);

      // Table3: links to Table2, has nested lookup to Table2's lookup field
      const nestedTable3PrimaryFieldId = createFieldId();
      const nestedTable3 = await createTable({
        baseId: ctx.baseId,
        name: 'Nested Lookup Table3',
        fields: [
          { type: 'singleLineText', id: nestedTable3PrimaryFieldId, name: 'Name', isPrimary: true },
        ],
      });

      const nestedTable3LinkFieldId = createFieldId();
      await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: nestedTable3.id,
          field: {
            type: 'link',
            id: nestedTable3LinkFieldId,
            name: 'Link to Table2',
            options: {
              relationship: 'manyMany',
              foreignTableId: nestedTable2.id,
              lookupFieldId: nestedTable2PrimaryFieldId,
            },
          },
        }),
      });

      // Create nested lookup: Table3 -> Table2 -> lookup field (which looks up Table1's number)
      const nestedLookupFieldId = createFieldId();
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: nestedTable3.id,
          field: {
            type: 'lookup',
            id: nestedLookupFieldId,
            name: 'Nested Lookup Amount',
            options: {
              linkFieldId: nestedTable3LinkFieldId,
              foreignTableId: nestedTable2.id,
              lookupFieldId: nestedTable2LookupFieldId,
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      const rawBody = await response.json();
      const parsed = createFieldOkResponseSchema.safeParse(rawBody);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) return;

      const created = parsed.data.data.table.fields.find((f) => f.id === nestedLookupFieldId);
      expect(created).toBeTruthy();
      if (!created) return;

      // Verify isLookup flag
      expect(created.isLookup).toBe(true);

      // Verify lookupOptions point to Table2's lookup field
      expect(created.lookupOptions).toEqual({
        linkFieldId: nestedTable3LinkFieldId,
        foreignTableId: nestedTable2.id,
        lookupFieldId: nestedTable2LookupFieldId,
      });

      // Nested lookup should inherit the inner-most field type (number)
      expect(created.type).toBe('number');

      // Options should match the original number field's options
      expect(created.options).toEqual({ formatting: { type: 'decimal', precision: 2 } });
    });

    it('rejects notNull/unique for lookup fields (computed)', async () => {
      const notNullResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'lookup',
            id: createFieldId(),
            name: 'Lookup NotNull',
            notNull: true,
            options: {
              linkFieldId: lookupHostLinkFieldId,
              foreignTableId: lookupForeignTableId,
              lookupFieldId: lookupForeignPrimaryFieldId,
            },
          },
        }),
      });
      // notNull on computed field should be rejected
      expect(notNullResponse.status).not.toBe(200);

      const uniqueResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'lookup',
            id: createFieldId(),
            name: 'Lookup Unique',
            unique: true,
            options: {
              linkFieldId: lookupHostLinkFieldId,
              foreignTableId: lookupForeignTableId,
              lookupFieldId: lookupForeignPrimaryFieldId,
            },
          },
        }),
      });
      // unique on computed field should be rejected
      expect(uniqueResponse.status).not.toBe(200);
    });

    it('rejects invalid linkFieldId', async () => {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'lookup',
            id: createFieldId(),
            name: 'Invalid Link',
            options: {
              linkFieldId: 'fldNonExistent12345',
              foreignTableId: lookupForeignTableId,
              lookupFieldId: lookupForeignPrimaryFieldId,
            },
          },
        }),
      });
      // Invalid linkFieldId should be rejected (400 or 404)
      expect(response.status).not.toBe(200);
    });

    it('rejects invalid lookupFieldId', async () => {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: lookupHostTableId,
          field: {
            type: 'lookup',
            id: createFieldId(),
            name: 'Invalid Lookup Field',
            options: {
              linkFieldId: lookupHostLinkFieldId,
              foreignTableId: lookupForeignTableId,
              lookupFieldId: 'fldNonExistent12345',
            },
          },
        }),
      });
      // Invalid lookupFieldId should be rejected (400 or 404)
      expect(response.status).not.toBe(200);
    });
  });

  it('names symmetric link fields using the host table name', async () => {
    const hostCreateResponse = await fetch(`${ctx.baseUrl}/tables/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        name: 'Projects',
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      }),
    });

    const hostRaw = await hostCreateResponse.json();
    const hostParsed = createTableOkResponseSchema.safeParse(hostRaw);
    expect(hostParsed.success).toBe(true);
    if (!hostParsed.success || !hostParsed.data.ok) {
      throw new Error(`Failed to create host table: ${JSON.stringify(hostRaw)}`);
    }
    const hostTableId = hostParsed.data.data.table.id;
    const hostPrimaryField = hostParsed.data.data.table.fields.find((field) => field.isPrimary);
    if (!hostPrimaryField) {
      throw new Error('Failed to resolve host primary field');
    }

    const foreignCreateResponse = await fetch(`${ctx.baseUrl}/tables/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        name: 'Companies',
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      }),
    });

    const foreignRaw = await foreignCreateResponse.json();
    const foreignParsed = createTableOkResponseSchema.safeParse(foreignRaw);
    expect(foreignParsed.success).toBe(true);
    if (!foreignParsed.success || !foreignParsed.data.ok) {
      throw new Error(`Failed to create foreign table: ${JSON.stringify(foreignRaw)}`);
    }
    const newForeignTableId = foreignParsed.data.data.table.id;
    const foreignPrimaryField = foreignParsed.data.data.table.fields.find(
      (field) => field.isPrimary
    );
    if (!foreignPrimaryField) {
      throw new Error('Failed to resolve foreign primary field');
    }

    const linkFieldId = createFieldId();
    const linkResponse = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId: hostTableId,
        field: {
          type: 'link',
          id: linkFieldId,
          name: 'Company',
          options: {
            relationship: 'manyOne',
            foreignTableId: newForeignTableId,
            lookupFieldId: foreignPrimaryField.id,
          },
        },
      }),
    });

    const linkRaw = await linkResponse.json();
    if (linkResponse.status !== 200) {
      throw new Error(`CreateField failed: ${JSON.stringify(linkRaw)}`);
    }
    expect(linkResponse.status).toBe(200);

    const getResponse = await fetch(
      `${ctx.baseUrl}/tables/get?baseId=${ctx.baseId}&tableId=${newForeignTableId}`,
      { method: 'GET' }
    );
    expect(getResponse.status).toBe(200);
    const getRaw = await getResponse.json();
    const getParsed = getTableByIdOkResponseSchema.safeParse(getRaw);
    expect(getParsed.success).toBe(true);
    if (!getParsed.success || !getParsed.data.ok) return;

    const symmetricField = getParsed.data.data.table.fields.find(
      (field) => field.type === 'link' && field.options.symmetricFieldId === linkFieldId
    );
    expect(symmetricField).toBeDefined();
    if (!symmetricField) return;
    expect(symmetricField.name).toBe('Projects');
  });

  it('rollup can aggregate lookup field values', async () => {
    const table1NumberFieldId = createFieldId();
    const table1PrimaryFieldId = createFieldId();
    const table1 = await createTable({
      baseId: ctx.baseId,
      name: 'Rollup Lookup Table1',
      fields: [
        { type: 'singleLineText', id: table1PrimaryFieldId, name: 'Name', isPrimary: true },
        { type: 'number', id: table1NumberFieldId, name: 'Value' },
      ],
    });

    const table2PrimaryFieldId = createFieldId();
    const table2 = await createTable({
      baseId: ctx.baseId,
      name: 'Rollup Lookup Table2',
      fields: [{ type: 'singleLineText', id: table2PrimaryFieldId, name: 'Name', isPrimary: true }],
    });

    const table2LinkFieldId = createFieldId();
    await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId: table2.id,
        field: {
          type: 'link',
          id: table2LinkFieldId,
          name: 'Link to Table1',
          options: {
            relationship: 'manyMany',
            foreignTableId: table1.id,
            lookupFieldId: table1PrimaryFieldId,
          },
        },
      }),
    });

    const table2LookupFieldId = createFieldId();
    await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId: table2.id,
        field: {
          type: 'lookup',
          id: table2LookupFieldId,
          name: 'Lookup Value',
          options: {
            linkFieldId: table2LinkFieldId,
            foreignTableId: table1.id,
            lookupFieldId: table1NumberFieldId,
          },
        },
      }),
    });

    // Create rollup field that aggregates the lookup field's source (table1.Value)
    // Rollup's lookupFieldId must point to a field in the foreignTable (table1)
    const rollupFieldId = createFieldId();
    const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseId: ctx.baseId,
        tableId: table2.id,
        field: {
          type: 'rollup',
          id: rollupFieldId,
          name: 'Count Lookup Values',
          options: { expression: 'countall({values})' },
          config: {
            linkFieldId: table2LinkFieldId,
            foreignTableId: table1.id,
            lookupFieldId: table1NumberFieldId, // Points to foreign table field
          },
        },
      }),
    });

    expect(response.status).toBe(200);
    const rawBody = await response.json();
    const parsed = createFieldOkResponseSchema.safeParse(rawBody);
    expect(parsed.success).toBe(true);
    if (!parsed.success || !parsed.data.ok) return;

    const created = parsed.data.data.table.fields.find((f) => f.id === rollupFieldId);
    expect(created).toBeTruthy();
    if (!created || created.type !== 'rollup') return;
    expect(created.config.lookupFieldId).toBe(table1NumberFieldId);
  });

  describe('[V1 PARITY] field.e2e-spec.ts create/read coverage', () => {
    const createFieldAndGet = async (
      targetTableId: string,
      field: Record<string, unknown>
    ): Promise<{ id: string; name: string; options?: unknown; type: string; unique?: boolean }> => {
      const fieldId = createFieldId();
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId: targetTableId,
          field: { id: fieldId, ...field },
        }),
      });
      const raw = await response.json();
      if (response.status !== 200) {
        throw new Error(`CreateField failed for ${JSON.stringify(field)}: ${JSON.stringify(raw)}`);
      }
      const parsed = createFieldOkResponseSchema.safeParse(raw);
      expect(parsed.success).toBe(true);
      if (!parsed.success || !parsed.data.ok) {
        throw new Error(`CreateField response invalid: ${JSON.stringify(raw)}`);
      }
      const created = parsed.data.data.table.fields.find((entry) => entry.id === fieldId);
      if (!created) {
        throw new Error(`Created field ${fieldId} missing from response`);
      }
      return created;
    };

    // v1 reference: field.e2e-spec.ts
    //   "should generate default name and options for field" > "basic field" / "formula field"
    it('generates default names for fields created without a name', async () => {
      const table = await createTable({
        baseId: ctx.baseId,
        name: `Default Names ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });

      try {
        const textField = await createFieldAndGet(table.id, { type: 'singleLineText' });
        expect(textField.name).toBe('Label');
        expect(textField.options).toEqual({});

        const numberField = await createFieldAndGet(table.id, { type: 'number' });
        expect(numberField.name).toBe('Number');

        const selectField = await createFieldAndGet(table.id, { type: 'singleSelect' });
        expect(selectField.name).toBe('Select');

        const dateField = await createFieldAndGet(table.id, { type: 'date' });
        expect(dateField.name).toBe('Date');

        const checkboxField = await createFieldAndGet(table.id, { type: 'checkbox' });
        expect(checkboxField.name).toBe('Done');
        expect(checkboxField.options).toEqual({});

        const attachmentField = await createFieldAndGet(table.id, { type: 'attachment' });
        expect(attachmentField.name).toBe('Attachments');
        expect(attachmentField.options).toEqual({});

        const buttonField = await createFieldAndGet(table.id, { type: 'button' });
        expect(buttonField.name).toBe('Button');

        const autoNumberField = await createFieldAndGet(table.id, { type: 'autoNumber' });
        expect(autoNumberField.name).toBe('ID');
        expect(autoNumberField.options).toEqual({ expression: 'AUTO_NUMBER()' });

        const formulaField = await createFieldAndGet(table.id, {
          type: 'formula',
          options: { expression: '"A"' },
        });
        expect(formulaField.name).toBe('Calculation');
        expect(formulaField.options).toMatchObject({ expression: '"A"' });
      } finally {
        await ctx.deleteTable(table.id).catch(() => undefined);
      }
    });

    // v1 behavior (implicit in field create flow): duplicate names are made
    // unique with a numeric suffix instead of failing.
    it('uniquifies duplicated field names with a numeric suffix', async () => {
      const table = await createTable({
        baseId: ctx.baseId,
        name: `Duplicate Names ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });

      try {
        const first = await createFieldAndGet(table.id, {
          type: 'singleLineText',
          name: 'Same Name',
        });
        expect(first.name).toBe('Same Name');

        const second = await createFieldAndGet(table.id, {
          type: 'singleLineText',
          name: 'Same Name',
        });
        expect(second.name).toBe('Same Name 2');

        const third = await createFieldAndGet(table.id, {
          type: 'singleLineText',
          name: 'Same Name',
        });
        expect(third.name).toBe('Same Name 3');
      } finally {
        await ctx.deleteTable(table.id).catch(() => undefined);
      }
    });

    // v1 reference: field.e2e-spec.ts "relational field" >
    // "should generate semantic field name for link and lookup and rollup field"
    it('generates semantic default names for link, lookup and rollup fields', async () => {
      const suffix = Date.now();
      const foreignTable = await createTable({
        baseId: ctx.baseId,
        name: `Semantic Foreign ${suffix}`,
        fields: [{ type: 'singleLineText', name: 'Foreign Title', isPrimary: true }],
      });
      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: `Semantic Host ${suffix}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });

      try {
        const foreignPrimary = foreignTable.fields.find((field) => field.isPrimary);
        expect(foreignPrimary).toBeTruthy();
        if (!foreignPrimary) return;

        const linkField = await createFieldAndGet(hostTable.id, {
          type: 'link',
          options: {
            relationship: 'oneMany',
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimary.id,
          },
        });
        expect(linkField.name).toBe(foreignTable.name);

        const foreignTableAfterLink = await getTableById(foreignTable.id);
        const symmetricField = foreignTableAfterLink.fields.find(
          (field) => field.type === 'link' && field.options.symmetricFieldId === linkField.id
        );
        expect(symmetricField?.name).toBe(hostTable.name);

        const lookupField = await createFieldAndGet(hostTable.id, {
          type: 'lookup',
          options: {
            linkFieldId: linkField.id,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimary.id,
          },
        });
        expect(lookupField.name).toBe(`${foreignPrimary.name} (from ${foreignTable.name})`);

        const rollupField = await createFieldAndGet(hostTable.id, {
          type: 'rollup',
          options: { expression: 'countall({values})' },
          config: {
            linkFieldId: linkField.id,
            foreignTableId: foreignTable.id,
            lookupFieldId: foreignPrimary.id,
          },
        });
        expect(rollupField.name).toBe(`${foreignPrimary.name} Rollup (from ${foreignTable.name})`);
      } finally {
        await ctx.deleteTable(hostTable.id).catch(() => undefined);
        await ctx.deleteTable(foreignTable.id).catch(() => undefined);
      }
    });

    // v1 reference: field.e2e-spec.ts
    //   "creates Date field with custom formatting and timezone without cast errors"
    it('creates Date field with custom formatting and timezone on a table with records', async () => {
      const table = await createTable({
        baseId: ctx.baseId,
        name: `Date Formatting ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });

      try {
        await ctx.createRecords(table.id, [{ fields: {} }, { fields: {} }, { fields: {} }]);

        const dateField = await createFieldAndGet(table.id, {
          type: 'date',
          name: '日期',
          options: {
            formatting: {
              date: 'YYYY-MM-DD',
              time: 'None',
              timeZone: 'Asia/Shanghai',
            },
          },
        });
        expect(dateField.type).toBe('date');
        expect(dateField.options).toEqual({
          formatting: {
            date: 'YYYY-MM-DD',
            time: 'None',
            timeZone: 'Asia/Shanghai',
          },
        });

        await ctx.drainOutbox();
        const records = await ctx.listRecordsWithoutDrain(table.id);
        expect(records).toHaveLength(3);
        for (const record of records) {
          expect(record.fields[dateField.id] ?? null).toBeNull();
        }
      } finally {
        await ctx.deleteTable(table.id).catch(() => undefined);
      }
    });

    it.each(['singleLineText', 'longText', 'number', 'date'] as const)(
      '[V1 PARITY] accepts unique for %s fields',
      async (type) => {
        const created = await createFieldAndGet(tableId, {
          type,
          name: `Unique ${type} ${Date.now()}`,
          unique: true,
        });
        expect(created.unique).toBe(true);
      }
    );

    it('[V1 PARITY] rejects unique for unsupported field types', async () => {
      const hostTable = await createTable({
        baseId: ctx.baseId,
        name: `Unique Matrix ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      });

      try {
        const link = await createFieldAndGet(hostTable.id, {
          type: 'link',
          name: 'Rollup Source',
          options: {
            relationship: 'manyOne',
            foreignTableId,
            lookupFieldId: foreignPrimaryFieldId,
          },
        });
        const fields: Array<Record<string, unknown>> = [
          { type: 'attachment' },
          { type: 'user' },
          { type: 'checkbox' },
          { type: 'singleSelect' },
          { type: 'multipleSelect' },
          { type: 'rating' },
          { type: 'formula', options: { expression: '1' } },
          {
            type: 'link',
            options: {
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
            },
          },
          {
            type: 'lookup',
            options: {
              linkFieldId: link.id,
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
            },
          },
          {
            type: 'rollup',
            options: { expression: 'counta({values})' },
            config: {
              linkFieldId: link.id,
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
            },
          },
          { type: 'createdTime' },
          { type: 'lastModifiedTime' },
          { type: 'autoNumber' },
        ];

        for (const field of fields) {
          const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              baseId: ctx.baseId,
              tableId: hostTable.id,
              field: { id: createFieldId(), name: `Unique ${field.type}`, unique: true, ...field },
            }),
          });
          expect(response.status, `field type ${field.type as string}`).toBe(400);
        }
      } finally {
        await ctx.deleteTable(hostTable.id).catch(() => undefined);
      }
    });

    it('[V1 PARITY] rejects notNull for field types that v1 and v2 both disallow', async () => {
      const link = await createFieldAndGet(tableId, {
        type: 'link',
        name: `Required Matrix Source ${Date.now()}`,
        options: {
          relationship: 'manyOne',
          foreignTableId,
          lookupFieldId: foreignPrimaryFieldId,
        },
      });

      for (const field of [
        { type: 'checkbox' },
        { type: 'formula', options: { expression: '1' } },
        {
          type: 'rollup',
          options: { expression: 'counta({values})' },
          config: {
            linkFieldId: link.id,
            foreignTableId,
            lookupFieldId: foreignPrimaryFieldId,
          },
        },
        { type: 'createdTime' },
        { type: 'lastModifiedTime' },
        { type: 'autoNumber' },
      ]) {
        const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            baseId: ctx.baseId,
            tableId,
            field: { id: createFieldId(), name: `Required ${field.type}`, notNull: true, ...field },
          }),
        });
        expect(response.status, `field type ${field.type}`).toBe(400);
      }
    });

    it('[V2 CONTRACT] accepts notNull for every supported field type on an empty table', async () => {
      const emptyTable = await createTable({
        baseId: ctx.baseId,
        name: `Required Empty Table ${Date.now()}`,
        fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
        views: [{ type: 'grid' }],
      });

      try {
        const fields = [
          { id: createFieldId(), type: 'singleLineText', name: 'Required Text', notNull: true },
          { id: createFieldId(), type: 'longText', name: 'Required Notes', notNull: true },
          { id: createFieldId(), type: 'number', name: 'Required Number', notNull: true },
          {
            id: createFieldId(),
            type: 'singleSelect',
            name: 'Required Status',
            notNull: true,
            options: { choices: [{ id: 'choRequired', name: 'Required', color: 'blue' }] },
          },
          {
            id: createFieldId(),
            type: 'multipleSelect',
            name: 'Required Tags',
            notNull: true,
            options: { choices: [{ id: 'choRequiredTag', name: 'Required', color: 'green' }] },
          },
          {
            id: createFieldId(),
            type: 'user',
            name: 'Required Owner',
            notNull: true,
            options: { isMultiple: false, shouldNotify: false },
          },
          { id: createFieldId(), type: 'date', name: 'Required Date', notNull: true },
          {
            id: createFieldId(),
            type: 'rating',
            name: 'Required Rating',
            notNull: true,
            options: { max: 5, icon: 'star', color: 'yellowBright' },
          },
          { id: createFieldId(), type: 'attachment', name: 'Required Files', notNull: true },
          {
            id: createFieldId(),
            type: 'link',
            name: 'Required Link',
            notNull: true,
            options: {
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
            },
          },
        ] satisfies ITableFieldInput[];

        for (const field of fields) {
          const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ baseId: ctx.baseId, tableId: emptyTable.id, field }),
          });
          const rawBody = await response.json();

          expect(response.status, `${field.type}: ${JSON.stringify(rawBody)}`).toBe(200);
          const parsed = createFieldOkResponseSchema.safeParse(rawBody);
          expect(parsed.success, `${field.type}: ${JSON.stringify(rawBody)}`).toBe(true);
          if (!parsed.success || !parsed.data.ok) continue;

          const created = parsed.data.data.table.fields.find((item) => item.id === field.id);
          expect(created?.notNull, field.type).toBe(true);
        }
      } finally {
        await ctx.deleteTable(emptyTable.id).catch(() => undefined);
      }
    });

    // Regression (T6520): aiConfig is validated against the field type just
    // like in v1 — an attachment field carrying a text-style aiConfig is
    // rejected instead of being stored as an opaque value.
    it('[V1 PARITY] rejects aiConfig on field types that do not support it', async () => {
      const response = await fetch(`${ctx.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId: ctx.baseId,
          tableId,
          field: {
            id: createFieldId(),
            type: 'attachment',
            aiConfig: {
              type: 'summary',
              modelKey: 'openai@gpt-4o@gpt',
              sourceFieldId: tablePrimaryFieldId,
            },
          },
        }),
      });
      expect(response.status).toBe(400);
    });

    // v1 reference: field.e2e-spec.ts "/api/table/{tableId}/field (GET)" and
    // "(GET) with projection" are not portable: the v2 HTTP contract has no
    // standalone field listing endpoint; fields are read through /tables/get,
    // which is covered by getTableById.e2e.spec.ts.
  });
});
