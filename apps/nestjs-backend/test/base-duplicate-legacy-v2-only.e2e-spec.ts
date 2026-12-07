import type { INestApplication } from '@nestjs/common';
import type { IFieldVo } from '@teable/core';
import { FieldKeyType, FieldType, Relationship } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IDuplicateBaseProgressEvent,
  IDuplicateBaseRo,
  IDuplicateBaseSSEEvent,
} from '@teable/openapi';
import {
  axios,
  copyBaseShare,
  createBaseShare,
  createField as apiCreateField,
  createSpace,
  createTable as apiCreateTable,
  DUPLICATE_BASE_STREAM,
  duplicateBase,
  getTableList,
  updateBaseShare,
} from '@teable/openapi';
import {
  createBase,
  getFields,
  getRecords,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
} from './utils/init-app';

const duplicateBaseViaSse = async (appUrl: string, cookie: string, params: IDuplicateBaseRo) => {
  const headers = new Headers();
  headers.set('Accept', 'text/event-stream');
  headers.set('Content-Type', 'application/json');
  headers.set('Cookie', cookie);
  const response = await fetch(`${appUrl}/api${DUPLICATE_BASE_STREAM}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  if (!response.ok) {
    throw new Error(`Duplicate SSE failed (${response.status}): ${await response.text()}`);
  }
  const events = (await response.text())
    .split(/\r?\n/)
    .flatMap((line): IDuplicateBaseSSEEvent[] => {
      if (!line.startsWith('data: ')) return [];
      return [JSON.parse(line.slice(6)) as IDuplicateBaseSSEEvent];
    });
  const errorEvent = events.find((event) => event.type === 'error');
  if (errorEvent?.type === 'error') throw new Error(errorEvent.message);
  const doneEvent = events.find((event) => event.type === 'done');
  if (!doneEvent || doneEvent.type !== 'done') {
    throw new Error('Duplicate SSE ended without a done event');
  }
  return {
    result: doneEvent.data,
    progressEvents: events.filter(
      (event): event is IDuplicateBaseProgressEvent => event.type === 'progress'
    ),
    v2Header: response.headers.get('x-teable-v2'),
  };
};

// Legacy bases with v2_enabled=false (and FORCE_V2_ALL=false) may carry
// __fk_* columns, junction_* tables, and legacy __pending_row_order_* columns.
// Base duplicate, duplicate-stream, and base-share copy now route exclusively
// through v2 even when FORCE_V2_ALL=false and the source base has v2_enabled=false.
describe('Base duplicate and share copy of v2_enabled=false legacy bases via v2-only routes (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let previousForceV2All: string | undefined;
  let previousSharedApp: string | undefined;
  let spaceId: string;
  let destSpaceId: string;
  let sourceBaseId: string;
  let targetBaseId: string;
  let shareId: string;
  const createdBaseIds: string[] = [];

  let ordersTableId: string;
  let ordersTableDbName: string;
  let ordersDefaultViewId: string;
  let categoriesTableId: string;
  let tagsTableId: string;
  let ordersTitleField: IFieldVo;
  let categoriesTitleField: IFieldVo;
  let vendorsTitleField: IFieldVo;
  let internalManyOneLinkField: IFieldVo;
  let internalManyManyLinkField: IFieldVo;
  let crossBaseLinkField: IFieldVo;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    // Keep FORCE_V2_ALL=false and mark source/target bases v2Enabled=false so
    // duplicate/share-copy must still route exclusively through v2.
    process.env.FORCE_V2_ALL = 'false';
    previousSharedApp = process.env.E2E_SHARED_APP;
    process.env.E2E_SHARED_APP = '0';

    const appCtx = await initApp();
    app = appCtx.app;
    appUrl = appCtx.appUrl;
    cookie = appCtx.cookie;
    spaceId = globalThis.testConfig.spaceId;

    destSpaceId = (await createSpace({ name: `legacy-dup-dest-space-${Date.now()}` })).data.id;
    targetBaseId = (await createBase({ name: `legacy-dup-vendors-${Date.now()}`, spaceId })).id;
    sourceBaseId = (await createBase({ name: `legacy-dup-orders-${Date.now()}`, spaceId })).id;

    const prisma = app.get(PrismaService);
    await prisma.base.updateMany({
      where: { id: { in: [sourceBaseId, targetBaseId] } },
      data: { v2Enabled: false },
    });
    const baseFlags = await prisma.base.findMany({
      where: { id: { in: [sourceBaseId, targetBaseId] } },
      select: { id: true, v2Enabled: true },
    });
    expect(process.env.FORCE_V2_ALL).toBe('false');
    expect(baseFlags).toHaveLength(2);
    expect(baseFlags.every((base) => base.v2Enabled === false)).toBe(true);

    const vendorsResp = await apiCreateTable(targetBaseId, {
      name: 'Vendors',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: '供应商甲' } }, { fields: { Title: '供应商乙' } }],
    });
    const vendorsTable = vendorsResp.data;
    vendorsTitleField = vendorsTable.fields[0];

    const categoriesResp = await apiCreateTable(sourceBaseId, {
      name: 'Categories',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: '硬件' } }],
    });
    categoriesTableId = categoriesResp.data.id;
    categoriesTitleField = categoriesResp.data.fields[0];

    const tagsResp = await apiCreateTable(sourceBaseId, {
      name: 'Tags',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: '加急' } }, { fields: { Title: '重要' } }],
    });
    tagsTableId = tagsResp.data.id;

    const ordersResp = await apiCreateTable(sourceBaseId, {
      name: 'Orders',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: '订单1' } }, { fields: { Title: '订单2' } }],
    });
    ordersTableId = ordersResp.data.id;
    ordersTableDbName = ordersResp.data.dbTableName;
    ordersDefaultViewId = ordersResp.data.defaultViewId!;
    ordersTitleField = ordersResp.data.fields[0];

    // Add a legacy __pending_row_order_* physical column to prove v2 duplicate ignores it.
    const [ordersSchema, ordersTableName] = ordersTableDbName.split('.');
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${ordersSchema}"."${ordersTableName}" ADD COLUMN "__pending_row_order_${ordersDefaultViewId}" double precision`
    );

    const internalManyOneResp = await apiCreateField(ordersTableId, {
      name: 'Category',
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyOne,
        foreignTableId: categoriesTableId,
      },
    });
    internalManyOneLinkField = internalManyOneResp.data;

    await apiCreateField(ordersTableId, {
      name: 'Category name',
      type: FieldType.SingleLineText,
      isLookup: true,
      lookupOptions: {
        foreignTableId: categoriesTableId,
        linkFieldId: internalManyOneLinkField.id,
        lookupFieldId: categoriesTitleField.id,
      },
    });

    const internalManyManyResp = await apiCreateField(ordersTableId, {
      name: 'Tags',
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyMany,
        foreignTableId: tagsTableId,
      },
    });
    internalManyManyLinkField = internalManyManyResp.data;

    const crossBaseLinkResp = await apiCreateField(ordersTableId, {
      name: 'Vendor',
      type: FieldType.Link,
      options: {
        baseId: targetBaseId,
        relationship: Relationship.ManyOne,
        foreignTableId: vendorsTable.id,
      },
    });
    crossBaseLinkField = crossBaseLinkResp.data;

    await apiCreateField(ordersTableId, {
      name: 'Vendor title',
      type: FieldType.SingleLineText,
      isLookup: true,
      lookupOptions: {
        foreignTableId: vendorsTable.id,
        linkFieldId: crossBaseLinkField.id,
        lookupFieldId: vendorsTitleField.id,
      },
    });

    const vendorRec = (
      await getRecords(vendorsTable.id, { fieldKeyType: FieldKeyType.Id })
    ).records.find((r) => r.fields[vendorsTitleField.id] === '供应商甲')!;
    const categoryRec = (await getRecords(categoriesTableId, { fieldKeyType: FieldKeyType.Id }))
      .records[0]!;
    const tagRecs = (await getRecords(tagsTableId, { fieldKeyType: FieldKeyType.Id })).records;
    const order1 = (
      await getRecords(ordersTableId, { fieldKeyType: FieldKeyType.Id })
    ).records.find((r) => r.fields[ordersTitleField.id] === '订单1')!;

    await axios.patch(`/table/${ordersTableId}/record/${order1.id}`, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [internalManyOneLinkField.id]: { id: categoryRec.id },
          [internalManyManyLinkField.id]: tagRecs.map((t) => ({ id: t.id })),
          [crossBaseLinkField.id]: { id: vendorRec.id },
        },
      },
    });

    const shareResp = await createBaseShare(sourceBaseId, {});
    shareId = shareResp.data.shareId;
    await updateBaseShare(sourceBaseId, shareId, { allowSave: true });
  });

  afterAll(async () => {
    for (const id of [...createdBaseIds, sourceBaseId, targetBaseId]) {
      if (id) await permanentDeleteBase(id).catch(() => undefined);
    }
    if (destSpaceId) {
      await permanentDeleteSpace(destSpaceId).catch(() => undefined);
    }
    await app?.close();
    for (const [key, value] of [
      ['FORCE_V2_ALL', previousForceV2All],
      ['E2E_SHARED_APP', previousSharedApp],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('duplicates a legacy v2_enabled=false base cross-space via v2, downgrading cross-space links while preserving internal links and junctions', async () => {
    const dupResp = await duplicateBase({
      fromBaseId: sourceBaseId,
      spaceId: destSpaceId,
      name: 'Legacy Cross-Space Copy',
      withRecords: true,
    });
    expect(dupResp.status).toBe(201);
    expect(dupResp.headers['x-teable-v2']).toBe('true');
    const copyBaseId = dupResp.data.id;
    createdBaseIds.push(copyBaseId);

    const tables = (await getTableList(copyBaseId)).data;
    const copiedOrders = tables.find((t) => t.name === 'Orders')!;
    const fields = await getFields(copiedOrders.id);
    const titleField = fields.find((f) => f.name === 'Title')!;
    const vendorField = fields.find((f) => f.name === 'Vendor')!;
    const vendorLookupField = fields.find((f) => f.name === 'Vendor title')!;
    const categoryField = fields.find((f) => f.name === 'Category')!;
    const categoryLookupField = fields.find((f) => f.name === 'Category name')!;
    const tagsField = fields.find((f) => f.name === 'Tags')!;

    expect(vendorField.type).toBe(FieldType.SingleLineText);
    expect(vendorLookupField.type).toBe(FieldType.SingleLineText);
    expect(categoryField.type).toBe(FieldType.Link);
    expect(categoryLookupField.isLookup).toBe(true);
    expect(tagsField.type).toBe(FieldType.Link);

    const { records } = await getRecords(copiedOrders.id, { fieldKeyType: FieldKeyType.Id });
    const order1 = records.find((r) => r.fields[titleField.id] === '订单1')!;
    expect(order1.fields[vendorField.id]).toBe('供应商甲');
    expect(order1.fields[vendorLookupField.id]).toBeTruthy();
    expect(order1.fields[categoryField.id]).toMatchObject({ title: '硬件' });
    expect(order1.fields[categoryLookupField.id]).toBe('硬件');
    expect(
      ((order1.fields[tagsField.id] as Array<{ title: string }>) ?? []).map((t) => t.title).sort()
    ).toEqual(['加急', '重要']);

    // Ensure no legacy __pending_row_order_* column or orphan degraded __fk_ column exists.
    const prisma = app.get(PrismaService);
    const [copiedSchema, copiedTableName] = copiedOrders.dbTableName.split('.');
    const cols = await prisma.$queryRawUnsafe<Array<{ columnName: string }>>(
      `SELECT column_name AS "columnName" FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
      copiedSchema,
      copiedTableName
    );
    const colNames = cols.map((c) => c.columnName);
    expect(colNames.some((c) => c.startsWith('__pending_row_order_'))).toBe(false);
    expect(colNames).not.toContain(`__fk_${vendorField.id}`);
  });

  it('duplicates a legacy v2_enabled=false base via duplicate-stream (SSE) through v2', async () => {
    const { result, progressEvents, v2Header } = await duplicateBaseViaSse(appUrl, cookie, {
      fromBaseId: sourceBaseId,
      spaceId: destSpaceId,
      name: 'Legacy Stream Copy',
      withRecords: true,
    });
    expect(v2Header).toBe('true');
    createdBaseIds.push(result.id);
    expect(progressEvents.length).toBeGreaterThan(0);

    const tables = (await getTableList(result.id)).data;
    const copiedOrders = tables.find((t) => t.name === 'Orders')!;
    const fields = await getFields(copiedOrders.id);
    const titleField = fields.find((f) => f.name === 'Title')!;
    const vendorField = fields.find((f) => f.name === 'Vendor')!;
    const categoryField = fields.find((f) => f.name === 'Category')!;
    const { records } = await getRecords(copiedOrders.id, { fieldKeyType: FieldKeyType.Id });
    const order1 = records.find((r) => r.fields[titleField.id] === '订单1')!;
    expect(order1.fields[vendorField.id]).toBe('供应商甲');
    expect(order1.fields[categoryField.id]).toMatchObject({ title: '硬件' });
  });

  it('duplicates a legacy v2_enabled=false base without records (withRecords=false) through v2', async () => {
    const dupResp = await duplicateBase({
      fromBaseId: sourceBaseId,
      spaceId,
      name: 'Legacy Schema Only Copy',
      withRecords: false,
    });
    expect(dupResp.status).toBe(201);
    expect(dupResp.headers['x-teable-v2']).toBe('true');
    createdBaseIds.push(dupResp.data.id);

    const tables = (await getTableList(dupResp.data.id)).data;
    const copiedOrders = tables.find((t) => t.name === 'Orders')!;
    const { records } = await getRecords(copiedOrders.id);
    expect(records).toHaveLength(0);
  });

  it('copies a shared legacy v2_enabled=false base via /share/:shareId/base/copy through v2', async () => {
    const copyResp = await copyBaseShare(shareId, {
      spaceId,
      name: 'Legacy Share Copy',
      withRecords: true,
    });
    expect(copyResp.status).toBe(200);
    expect(copyResp.headers['x-teable-v2']).toBe('true');
    createdBaseIds.push(copyResp.data.id);

    const tables = (await getTableList(copyResp.data.id)).data;
    const copiedOrders = tables.find((t) => t.name === 'Orders')!;
    const fields = await getFields(copiedOrders.id);
    const titleField = fields.find((f) => f.name === 'Title')!;
    const vendorField = fields.find((f) => f.name === 'Vendor')!;
    const categoryField = fields.find((f) => f.name === 'Category')!;

    // Share copy passes allowCrossBase=false even inside the same space.
    expect(vendorField.type).toBe(FieldType.SingleLineText);
    expect(categoryField.type).toBe(FieldType.Link);

    const { records } = await getRecords(copiedOrders.id, { fieldKeyType: FieldKeyType.Id });
    const order1 = records.find((r) => r.fields[titleField.id] === '订单1')!;
    expect(order1.fields[vendorField.id]).toBe('供应商甲');
    expect(order1.fields[categoryField.id]).toMatchObject({ title: '硬件' });
  });
});
