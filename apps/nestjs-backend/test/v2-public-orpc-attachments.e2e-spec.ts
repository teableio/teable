import type { INestApplication } from '@nestjs/common';
import type { IAttachmentCellValue } from '@teable/core';
import { FieldKeyType, FieldType, SortFunc } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  enableShareView,
  getCalendarDailyCollection,
  getGroupPoints,
  GroupPointType,
  updateViewShareMeta,
  uploadAttachment,
} from '@teable/openapi';
import {
  createBase,
  createField,
  createRecords,
  createSpace,
  createTable,
  getRecord,
  initApp,
  permanentDeleteSpace,
} from './utils/init-app';
import { requestPublicOrpc, signInPublicHost } from './utils/public-orpc';

/** The CLI and agents read records here; a cell keeps no URL that still opens. */
describe('public oRPC record reads of attachments', () => {
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let spaceId: string;
  let tableId: string;
  let fileFieldId: string;
  let dueFieldId: string;
  let recordId: string;
  let dbTableName: string;
  let shareId: string;

  beforeAll(async () => {
    ({ app, appUrl } = await initApp());
    cookie = await signInPublicHost(appUrl);
    ({ id: spaceId } = await createSpace({ name: 'public orpc attachments' }));
    const { id: baseId } = await createBase({ spaceId, name: 'attachments' });
    const table = await createTable(baseId, {
      name: 'files',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [],
    });
    tableId = table.id;
    dbTableName = table.dbTableName;
    fileFieldId = (await createField(tableId, { name: 'File', type: FieldType.Attachment })).id;
    dueFieldId = (await createField(tableId, { name: 'Due', type: FieldType.Date })).id;
    const created = await createRecords(tableId, {
      fieldKeyType: FieldKeyType.Id,
      records: [
        {
          fields: { [table.fields[0].id]: 'with a file', [dueFieldId]: '2025-01-02T00:00:00.000Z' },
        },
      ],
    });
    recordId = created.records[0].id;
    const uploaded = await uploadAttachment(tableId, recordId, fileFieldId, Buffer.from('file'), {
      filename: 'file.txt',
      contentType: 'text/plain',
    });
    expect(uploaded.status, JSON.stringify(uploaded.data)).toBe(201);
    const viewId = table.views[0].id;
    shareId = (await enableShareView({ tableId, viewId })).data.shareId;
    await updateViewShareMeta(tableId, viewId, { includeRecords: true });
  });

  afterAll(async () => {
    try {
      if (spaceId) await permanentDeleteSpace(spaceId);
    } finally {
      await app?.close();
    }
  });

  const read = async (
    path: string,
    input: Record<string, unknown>,
    method: 'GET' | 'POST' = 'GET'
  ) => {
    const response = await requestPublicOrpc(appUrl, path, input, { headers: { cookie }, method });
    expect(response.status, path).toBe(200);
    return response.json();
  };

  /** Writes the stored cell as an old one keeps it: the URL signed with the file has expired. */
  const storeExpiredCell = async (overrides: Record<string, unknown> = {}) => {
    const prisma = app.get(PrismaService);
    const { dbFieldName } = await prisma.field.findUniqueOrThrow({
      where: { id: fileFieldId },
      select: { dbFieldName: true },
    });
    const [stored] = (await getRecord(tableId, recordId)).fields[
      fileFieldId
    ] as IAttachmentCellValue;
    const expired = JSON.stringify([
      {
        ...stored,
        presignedUrl: 'https://storage.invalid/expired',
        smThumbnailUrl: undefined,
        ...overrides,
      },
    ]);
    const [schemaName, physicalTable] = dbTableName.split('.');
    await prisma.$executeRawUnsafe(
      `UPDATE "${schemaName}"."${physicalTable}" SET "${dbFieldName}" = $1::jsonb WHERE "__id" = $2`,
      expired,
      recordId
    );
  };

  it('signs the attachments as the REST record read does', async () => {
    await storeExpiredCell();

    const rest = await getRecord(tableId, recordId);
    const [file] = rest.fields[fileFieldId] as IAttachmentCellValue;
    expect(file.presignedUrl).toEqual(expect.any(String));
    expect(file.presignedUrl).not.toBe('https://storage.invalid/expired');

    const listed = await read('/tables/listRecords', { tableId });
    const byName = await read('/tables/listRecords', { tableId, fieldKeyType: 'name' });
    const got = await read('/tables/getRecord', { tableId, recordId });

    const signed = [expect.objectContaining({ id: file.id, presignedUrl: file.presignedUrl })];
    expect(listed.data.records[0].fields[fileFieldId]).toEqual(signed);
    expect(byName.data.records[0].fields.File).toEqual(signed);
    expect(got.data.record.fields[fileFieldId]).toEqual(signed);

    const calendar = await getCalendarDailyCollection(tableId, {
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2025-01-03T00:00:00.000Z',
      startDateFieldId: dueFieldId,
      endDateFieldId: dueFieldId,
    });
    expect(calendar.data.records[0]?.fields[fileFieldId]).toEqual(signed);
    const groupPoints = await getGroupPoints(tableId, {
      groupBy: [{ fieldId: fileFieldId, order: SortFunc.Asc }],
    });
    expect(groupPoints.data?.find((point) => point.type === GroupPointType.Header)).toEqual(
      expect.objectContaining({ value: signed })
    );
    const shared = await read('/share/listRecords', { shareId }, 'POST');
    expect(shared.data.records[0].fields[fileFieldId]).toEqual(signed);
    const sharedRecord = await read('/share/getRecord', { shareId, recordId }, 'POST');
    expect(sharedRecord.data.fields[fileFieldId]).toEqual(signed);
  });

  it('signs an attachment whose cell records no mimetype', async () => {
    await storeExpiredCell({ mimetype: '' });

    const got = await read('/tables/getRecord', { tableId, recordId });

    const [file] = got.data.record.fields[fileFieldId];
    expect(file.mimetype).toBe('');
    expect(file.presignedUrl).toEqual(expect.any(String));
    expect(file.presignedUrl).not.toBe('https://storage.invalid/expired');
  });
});
