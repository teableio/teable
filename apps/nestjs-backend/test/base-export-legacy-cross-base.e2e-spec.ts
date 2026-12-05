import { Readable } from 'node:stream';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import type { IAttachmentItem, IFieldVo } from '@teable/core';
import { FieldKeyType, FieldType, Relationship } from '@teable/core';
import type { INotifyVo } from '@teable/openapi';
import {
  axios,
  createField as apiCreateField,
  createTable as apiCreateTable,
  exportBase,
  getTableList,
  importBase,
} from '@teable/openapi';
import csvParser from 'csv-parser';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import * as unzipper from 'unzipper';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { AttachmentsService } from '../src/features/attachments/attachments.service';
import { BASE_IMPORT_DATA_COMPLETE } from '../src/features/base/base-import-completion';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import { createBase, getFields, getRecords, initApp, permanentDeleteBase } from './utils/init-app';

type ExportedStructure = {
  id: string;
  tables: Array<{
    id: string;
    dbTableName: string;
    fields: IFieldVo[];
  }>;
};

// Node 22 runtime API; the backend TS lib target predates its type declaration.
const promiseWithResolvers = Promise as unknown as {
  withResolvers<T>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};

const parseCsv = (buffer: Buffer): Promise<Array<Record<string, string>>> => {
  const { promise, resolve, reject } =
    promiseWithResolvers.withResolvers<Array<Record<string, string>>>();
  const rows: Array<Record<string, string>> = [];
  Readable.from(buffer)
    .pipe(csvParser())
    .on('data', (row: Record<string, string>) => rows.push(row))
    .on('end', () => resolve(rows))
    .on('error', reject);
  return promise;
};

// The fixture only proves the legacy export shape if its writes were served by the v1 engine.
const expectV1Write = (response: { headers: Record<string, unknown> }) => {
  expect(response.headers['x-teable-v2']).toBe('false');
};

// Bases built by the v1 engine keep link data in JSONB columns plus __fk_ columns. The export
// dialog promises cross-base link fields become single line text, so those cells must carry the
// linked titles, not raw JSON, and the __fk_ column must stay out of the CSV.
describe('Base export of v1-built cross-base links (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let previousForceV2All: string | undefined;
  let previousSharedApp: string | undefined;
  let spaceId: string;
  let sourceBaseId: string;
  let targetBaseId: string;
  const importedBaseIds: string[] = [];
  let sourceTableId: string;
  let sourceTableDbName: string;
  let targetTableId: string;
  let sourceTitleField: IFieldVo;
  let targetTitleField: IFieldVo;
  let crossBaseLinkField: IFieldVo;
  let crossBaseLookupField: IFieldVo;
  let reverseLinkField: IFieldVo;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    // v2Enabled=false on the base, no canary routing: table, field, and record writes run v1.
    process.env.FORCE_V2_ALL = 'false';
    // The spec flips a boot-time routing flag, so it needs its own app, not the shared one.
    previousSharedApp = process.env.E2E_SHARED_APP;
    process.env.E2E_SHARED_APP = '0';
    const appCtx = await initApp();
    app = appCtx.app;
    appUrl = appCtx.appUrl;
    spaceId = globalThis.testConfig.spaceId;

    const targetBase = await createBase({
      name: `legacy-cross-base-target-${Date.now()}`,
      spaceId,
    });
    targetBaseId = targetBase.id;
    const sourceBase = await createBase({
      name: `legacy-cross-base-source-${Date.now()}`,
      spaceId,
    });
    sourceBaseId = sourceBase.id;

    const prisma = app.get(PrismaService);
    await prisma.base.updateMany({
      where: { id: { in: [sourceBaseId, targetBaseId] } },
      data: { v2Enabled: false },
    });

    const targetTableResponse = await apiCreateTable(targetBaseId, {
      name: 'Vendors',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: '供应商甲' } }, { fields: { Title: '供应商乙' } }],
    });
    expectV1Write(targetTableResponse);
    const targetTable = targetTableResponse.data;
    targetTableId = targetTable.id;
    targetTitleField = targetTable.fields[0];

    const sourceTableResponse = await apiCreateTable(sourceBaseId, {
      name: 'Orders',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [
        { fields: { Title: '订单1' } },
        { fields: { Title: '订单2' } },
        { fields: { Title: '订单3' } },
      ],
    });
    expectV1Write(sourceTableResponse);
    const sourceTable = sourceTableResponse.data;
    sourceTableId = sourceTable.id;
    sourceTableDbName = sourceTable.dbTableName;
    sourceTitleField = sourceTable.fields[0];

    const crossBaseLinkResponse = await apiCreateField(sourceTable.id, {
      name: 'Vendor',
      type: FieldType.Link,
      options: {
        baseId: targetBaseId,
        relationship: Relationship.ManyOne,
        foreignTableId: targetTable.id,
      },
    });
    expectV1Write(crossBaseLinkResponse);
    crossBaseLinkField = crossBaseLinkResponse.data;

    // A v1 cross-base link stores its FK on the owning table; its absence would mean the
    // fixture was written by v2 and could not prove the legacy export shape.
    const fkColumns = await prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
      `select "column_name" from "information_schema"."columns"
        where "table_schema" = $1 and "table_name" = $2 and "column_name" = $3`,
      sourceTableDbName.split('.')[0],
      sourceTableDbName.split('.').pop(),
      `__fk_${crossBaseLinkField.id}`
    );
    expect(fkColumns).toHaveLength(1);

    const crossBaseLookupResponse = await apiCreateField(sourceTable.id, {
      name: 'Vendor title',
      type: FieldType.SingleLineText,
      isLookup: true,
      lookupOptions: {
        foreignTableId: targetTable.id,
        linkFieldId: crossBaseLinkField.id,
        lookupFieldId: targetTitleField.id,
      },
    });
    expectV1Write(crossBaseLookupResponse);
    crossBaseLookupField = crossBaseLookupResponse.data;

    reverseLinkField = (await getFields(targetTable.id)).find(
      (field) =>
        field.type === FieldType.Link &&
        !field.isLookup &&
        (field.options as unknown as { baseId?: string } | undefined)?.baseId === sourceBaseId
    )!;
    expect(reverseLinkField).toBeDefined();

    // Read by field id: the create-table response keys record fields by name.
    const targetRecords = await getRecords(targetTable.id, { fieldKeyType: FieldKeyType.Id });
    const sourceRecords = await getRecords(sourceTable.id, { fieldKeyType: FieldKeyType.Id });
    const firstVendor = targetRecords.records.find(
      (record) => record.fields[targetTitleField.id] === '供应商甲'
    )!;
    const linkedOrders = sourceRecords.records.filter((record) =>
      ['订单1', '订单2'].includes(record.fields[sourceTitleField.id] as string)
    );
    expect(linkedOrders).toHaveLength(2);
    for (const order of linkedOrders) {
      const updateResponse = await axios.patch(`/table/${sourceTable.id}/record/${order.id}`, {
        record: { fields: { [crossBaseLinkField.id]: { id: firstVendor.id } } },
        fieldKeyType: FieldKeyType.Id,
      });
      expectV1Write(updateResponse);
    }
  });

  afterAll(async () => {
    for (const baseId of [sourceBaseId, targetBaseId, ...importedBaseIds]) {
      if (baseId) await permanentDeleteBase(baseId);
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

  const exportBaseZip = async (baseId: string) => {
    const eventEmitterService = app.get(EventEmitterService);
    const attachmentService = app.get(AttachmentsService);
    const clsService = app.get(ClsService);
    const awaitWithEvent = createAwaitWithEventWithResult<{ previewUrl: string }>(
      eventEmitterService,
      Events.BASE_EXPORT_COMPLETE
    );
    const { previewUrl } = await awaitWithEvent(async () => await exportBase(baseId));
    const notify = await clsService.runWith<Promise<IAttachmentItem>>(
      {
        // eslint-disable-next-line @typescript-eslint/naming-convention
        user: {
          id: globalThis.testConfig.userId,
          name: 'Test User',
          email: 'test@example.com',
          isAdmin: null,
        },
      } as unknown as ClsStore,
      async () => await attachmentService.uploadFromUrl(appUrl + previewUrl)
    );
    const response = await fetch(appUrl + notify.presignedUrl!);
    return { zip: await unzipper.Open.buffer(Buffer.from(await response.arrayBuffer())), notify };
  };

  // The V1 import responds once the structure exists and loads the rows from a queue.
  const importPackage = async (notify: IAttachmentItem) => {
    const { eventEmitter } = app.get(EventEmitterService);
    const [response] = await Promise.all([
      importBase({ notify: { ...(notify as unknown as INotifyVo) }, spaceId }),
      eventEmitter.waitFor(BASE_IMPORT_DATA_COMPLETE, 30_000),
    ]);
    const importedBaseId = response.data.base.id;
    importedBaseIds.push(importedBaseId);
    return importedBaseId;
  };

  it('writes cross-base link, reverse link, and lookup cells as text', async () => {
    const { zip } = await exportBaseZip(sourceBaseId);
    const structure = JSON.parse(
      (await zip.files.find(({ path }) => path === 'structure.json')!.buffer()).toString('utf8')
    ) as ExportedStructure;
    const exportedTable = structure.tables.find(({ id }) => id === sourceTableId)!;
    const exportedLink = exportedTable.fields.find(({ id }) => id === crossBaseLinkField.id)!;
    const exportedLookup = exportedTable.fields.find(({ id }) => id === crossBaseLookupField.id)!;

    expect(exportedLink.type).toBe(FieldType.SingleLineText);
    expect(exportedLink.options).toBeUndefined();
    expect(exportedLookup.type).toBe(FieldType.SingleLineText);
    expect(exportedLookup.lookupOptions).toBeUndefined();

    const toRowByTitle = async (buffer: Buffer, titleDbFieldName: string) => {
      const rows = await parseCsv(buffer);
      return new Map(rows.map((row) => [row[titleDbFieldName], row]));
    };
    const sourceRows = await toRowByTitle(
      await zip.files.find(({ path }) => path === `tables/${sourceTableId}.csv`)!.buffer(),
      sourceTitleField.dbFieldName
    );
    const csvHeaders = Object.keys([...sourceRows.values()][0]!);
    expect(csvHeaders).not.toContain(`__fk_${crossBaseLinkField.id}`);

    expect(sourceRows.get('订单1')?.[exportedLink.dbFieldName]).toBe('供应商甲');
    expect(sourceRows.get('订单1')?.[exportedLookup.dbFieldName]).toBe('供应商甲');
    expect(sourceRows.get('订单3')?.[exportedLink.dbFieldName]).toBe('');

    const extracted = await exportBaseZip(targetBaseId);
    const targetStructure = JSON.parse(
      (await extracted.zip.files.find(({ path }) => path === 'structure.json')!.buffer()).toString(
        'utf8'
      )
    ) as ExportedStructure;
    const targetTable = targetStructure.tables.find(({ id }) => id === targetTableId)!;
    const exportedReverse = targetTable.fields.find(({ id }) => id === reverseLinkField.id)!;
    expect(exportedReverse.type).toBe(FieldType.SingleLineText);
    const targetRows = await toRowByTitle(
      await extracted.zip.files
        .find(({ path }) => path === `tables/${targetTableId}.csv`)!
        .buffer(),
      targetTitleField.dbFieldName
    );
    expect(targetRows.get('供应商甲')?.[exportedReverse.dbFieldName]?.split(', ').sort()).toEqual([
      '订单1',
      '订单2',
    ]);
  });

  it('imports the package back as single line text with the titles intact', async () => {
    const { notify } = await exportBaseZip(sourceBaseId);
    const importedBaseId = await importPackage(notify);

    const tableList = (await getTableList(importedBaseId)).data;
    const importedTable = tableList.find(({ name }) => name === 'Orders')!;
    const fields = await getFields(importedTable.id);
    const importedLink = fields.find(({ name }) => name === 'Vendor')!;
    const importedLookup = fields.find(({ name }) => name === 'Vendor title')!;
    expect(importedLink.type).toBe(FieldType.SingleLineText);
    expect(importedLookup.type).toBe(FieldType.SingleLineText);

    const { records } = await getRecords(importedTable.id, {
      fieldKeyType: FieldKeyType.Id,
    });
    const importedTitleField = fields.find(({ name }) => name === 'Title')!;
    const order1 = records.find((record) => record.fields[importedTitleField.id] === '订单1')!;
    expect(order1.fields[importedLink.id]).toBe('供应商甲');
    expect(order1.fields[importedLookup.id]).toBe('供应商甲');
  });

  it('imports the reverse base as single line text with the orders intact', async () => {
    const { notify } = await exportBaseZip(targetBaseId);
    const importedBaseId = await importPackage(notify);

    const tableList = (await getTableList(importedBaseId)).data;
    const importedTable = tableList.find(({ name }) => name === 'Vendors')!;
    const fields = await getFields(importedTable.id);
    const importedReverse = fields.find(({ name }) => name === reverseLinkField.name)!;
    expect(importedReverse.type).toBe(FieldType.SingleLineText);

    const { records } = await getRecords(importedTable.id, {
      fieldKeyType: FieldKeyType.Id,
    });
    const importedTitleField = fields.find(({ name }) => name === 'Title')!;
    const vendor = records.find((record) => record.fields[importedTitleField.id] === '供应商甲')!;
    expect((vendor.fields[importedReverse.id] as string).split(', ').sort()).toEqual([
      '订单1',
      '订单2',
    ]);
  });
});
