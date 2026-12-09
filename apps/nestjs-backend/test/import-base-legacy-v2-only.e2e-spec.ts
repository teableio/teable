/* eslint-disable @typescript-eslint/naming-convention */
import { Readable } from 'node:stream';
import type { INestApplication } from '@nestjs/common';
import type { IAttachmentItem } from '@teable/core';
import { FieldKeyType, FieldType, Relationship } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { IBaseJson, IImportBaseVo, INotifyVo } from '@teable/openapi';
import { exportBase, getFields, getTableList } from '@teable/openapi';
import archiver from 'archiver';
import { stringify } from 'csv-stringify/sync';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import Papa from 'papaparse';
import * as unzipper from 'unzipper';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { AttachmentsService } from '../src/features/attachments/attachments.service';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import {
  createBase,
  createField,
  createTable,
  getRecords,
  initApp,
  permanentDeleteBase,
  updateRecordByApi,
} from './utils/init-app';

type ArchiveFixture = { structure: IBaseJson; entries: Map<string, Buffer> };

const packFixture = async ({ structure, entries }: ArchiveFixture): Promise<Buffer> => {
  const archive = archiver('zip', { zlib: { level: 0 } });
  const chunks: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<void>((resolve, reject) => {
    archive.on('end', () => resolve());
    archive.on('error', reject);
  });
  for (const [path, bytes] of entries) {
    archive.append(path === 'structure.json' ? JSON.stringify(structure) : bytes, { name: path });
  }
  await archive.finalize();
  await finished;
  return Buffer.concat(chunks);
};

// POST /api/base/import and POST /api/base/import-stream now route exclusively
// through BaseImportV2Service even when FORCE_V2_ALL=false and x-canary=false,
// including archives exported from legacy v2_enabled=false bases carrying
// legacy __pending_row_order_* columns.
describe('Base import of legacy v2_enabled=false .tea archives via v2-only routes (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let previousForceV2All: string | undefined;
  let previousSharedApp: string | undefined;
  let spaceId: string;
  let actorId: string;
  const createdBaseIds: string[] = [];

  let legacyArchiveBytes: Buffer;
  let sourceOrdersTableId: string;
  let sourceCategoriesTableId: string;
  let sourceTagsTableId: string;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'false';
    previousSharedApp = process.env.E2E_SHARED_APP;
    process.env.E2E_SHARED_APP = '0';

    const appCtx = await initApp();
    app = appCtx.app;
    appUrl = appCtx.appUrl;
    cookie = appCtx.cookie;
    spaceId = globalThis.testConfig.spaceId;
    actorId = globalThis.testConfig.userId;

    const source = await createBase({ name: `legacy-import-src-${Date.now()}`, spaceId });
    createdBaseIds.push(source.id);
    await app.get(PrismaService).base.update({
      where: { id: source.id },
      data: { v2Enabled: false },
    });

    const categories = await createTable(source.id, {
      name: 'Categories',
      fields: [
        { name: 'Title', type: FieldType.SingleLineText },
        { name: 'Weight', type: FieldType.Number },
      ],
      records: [{ fields: { Title: 'Hardware', Weight: 5 } }],
    });
    const tags = await createTable(source.id, {
      name: 'Tags',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Urgent' } }, { fields: { Name: 'VIP' } }],
    });
    const orders = await createTable(source.id, {
      name: 'Orders',
      fields: [
        { name: 'Order', type: FieldType.SingleLineText },
        { name: 'Qty', type: FieldType.Number },
      ],
      records: [{ fields: { Order: 'ORD-1', Qty: 3 } }],
    });
    sourceOrdersTableId = orders.id;
    sourceCategoriesTableId = categories.id;
    sourceTagsTableId = tags.id;

    const categoryLink = await createField(orders.id, {
      name: 'Category',
      type: FieldType.Link,
      options: { foreignTableId: categories.id, relationship: Relationship.ManyOne },
    });
    const tagsLink = await createField(orders.id, {
      name: 'Tags',
      type: FieldType.Link,
      options: { foreignTableId: tags.id, relationship: Relationship.ManyMany, isOneWay: false },
    });
    await updateRecordByApi(orders.id, orders.records[0].id, categoryLink.id, {
      id: categories.records[0].id,
    });
    await updateRecordByApi(orders.id, orders.records[0].id, tagsLink.id, [
      { id: tags.records[0].id },
      { id: tags.records[1].id },
    ]);

    const weightLookup = await createField(orders.id, {
      name: 'Category Weight',
      type: FieldType.Number,
      isLookup: true,
      lookupOptions: {
        foreignTableId: categories.id,
        linkFieldId: categoryLink.id,
        lookupFieldId: categories.fields.find((f) => f.name === 'Weight')!.id,
      },
    });
    await createField(orders.id, {
      name: 'Total Weight',
      type: FieldType.Formula,
      options: {
        expression: `{${orders.fields.find((f) => f.name === 'Qty')!.id}} * {${weightLookup.id}}`,
      },
    });

    const awaitExport = createAwaitWithEventWithResult<{ previewUrl: string }>(
      app.get(EventEmitterService),
      Events.BASE_EXPORT_COMPLETE
    );
    const { previewUrl } = await awaitExport(() => exportBase(source.id, { includeData: true }));
    const response = await fetch(appUrl + previewUrl);
    expect(response.ok).toBe(true);
    const directory = await unzipper.Open.buffer(Buffer.from(await response.arrayBuffer()));
    const entries = new Map<string, Buffer>();
    for (const file of directory.files) {
      if (file.type === 'File') entries.set(file.path, await file.buffer());
    }
    const structure = JSON.parse(entries.get('structure.json')!.toString('utf8')) as IBaseJson;

    // Inject a legacy __pending_row_order_* CSV column to verify v2 ignores it cleanly.
    const ordersCsvKey = `tables/${orders.id}.csv`;
    const parsed = Papa.parse<Record<string, string>>(entries.get(ordersCsvKey)!.toString('utf8'), {
      header: true,
      skipEmptyLines: true,
    });
    const columns = [...(parsed.meta.fields ?? []), '__pending_row_order_viwLegacy000000000'];
    const rows = parsed.data.map((row) => ({
      ...row,
      __pending_row_order_viwLegacy000000000: '1',
    }));
    entries.set(ordersCsvKey, Buffer.from(stringify(rows, { header: true, columns })));

    legacyArchiveBytes = await packFixture({ structure, entries });
  }, 120_000);

  afterAll(async () => {
    for (const baseId of createdBaseIds) {
      await permanentDeleteBase(baseId).catch(() => undefined);
    }
    await app?.close();
    if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
    else process.env.FORCE_V2_ALL = previousForceV2All;
    if (previousSharedApp == null) delete process.env.E2E_SHARED_APP;
    else process.env.E2E_SHARED_APP = previousSharedApp;
  });

  const uploadArchive = async (): Promise<IAttachmentItem> =>
    app.get(ClsService).runWith<Promise<IAttachmentItem>>(
      {
        user: {
          id: actorId,
          name: globalThis.testConfig.userName,
          email: globalThis.testConfig.email,
          isAdmin: null,
        },
      } as unknown as ClsStore,
      () =>
        app.get(AttachmentsService).uploadFromStream(Readable.from(legacyArchiveBytes), {
          filename: 'legacy-v1-base.tea',
          contentType: 'application/zip',
          contentLength: legacyArchiveBytes.length,
        })
    );

  const assertImportedBaseContent = async (result: IImportBaseVo) => {
    const tables = (await getTableList(result.base.id)).data;
    expect(tables).toHaveLength(3);
    const importedOrdersId = result.tableIdMap[sourceOrdersTableId];
    const importedCategoriesId = result.tableIdMap[sourceCategoriesTableId];
    const importedTagsId = result.tableIdMap[sourceTagsTableId];
    expect(importedOrdersId).toBeDefined();
    expect(importedCategoriesId).toBeDefined();
    expect(importedTagsId).toBeDefined();

    const orderRecords = await getRecords(importedOrdersId, { fieldKeyType: FieldKeyType.Name });
    expect(orderRecords.records).toHaveLength(1);
    expect(orderRecords.records[0].fields).toMatchObject({
      Order: 'ORD-1',
      Qty: 3,
      Category: { title: 'Hardware' },
      'Category Weight': 5,
      'Total Weight': 15,
    });
    const tagTitles = ((orderRecords.records[0].fields.Tags as Array<{ title: string }>) ?? [])
      .map((item) => item.title)
      .sort();
    expect(tagTitles).toEqual(['Urgent', 'VIP']);

    const tagFields = (await getFields(importedTagsId)).data;
    expect(tagFields.some((f) => f.type === FieldType.Link)).toBe(true);
  };

  it('routes POST /api/base/import through v2 even with FORCE_V2_ALL=false and x-canary=false', async () => {
    const notify = await uploadArchive();
    const response = await fetch(`${appUrl}/api/base/import`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        'x-canary': 'false',
      },
      body: JSON.stringify({ notify: notify as unknown as INotifyVo, spaceId }),
    });
    const result = (await response.json()) as IImportBaseVo;
    if (result.base?.id) createdBaseIds.push(result.base.id);

    expect(response.status, JSON.stringify(result)).toBe(201);
    expect(response.headers.get('x-teable-v2')).toBe('true');
    await assertImportedBaseContent(result);
  }, 120_000);

  it('routes POST /api/base/import-stream through v2 even with FORCE_V2_ALL=false and x-canary=false', async () => {
    const notify = await uploadArchive();
    const response = await fetch(`${appUrl}/api/base/import-stream`, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'content-type': 'application/json',
        cookie,
        'x-canary': 'false',
      },
      body: JSON.stringify({ notify: notify as unknown as INotifyVo, spaceId }),
    });
    expect(response.ok).toBe(true);
    expect(response.headers.get('x-teable-v2')).toBe('true');

    const events = (await response.text())
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data: '))
      .map(
        (line) =>
          JSON.parse(line.slice(6)) as {
            type: string;
            phase?: string;
            data?: IImportBaseVo;
            message?: string;
          }
      );

    expect(events.find((event) => event.type === 'error')).toBeUndefined();
    const phases = events.filter((event) => event.type === 'progress').map((event) => event.phase);
    expect(phases).toContain('importing_v2');
    expect(phases).toContain('structure_created');

    const doneEvent = events.find((event) => event.type === 'done');
    expect(doneEvent?.data).toBeDefined();
    const result = doneEvent!.data!;
    createdBaseIds.push(result.base.id);
    await assertImportedBaseContent(result);
  }, 120_000);
});
