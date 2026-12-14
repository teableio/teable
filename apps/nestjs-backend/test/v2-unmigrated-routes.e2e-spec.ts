import type { INestApplication } from '@nestjs/common';
import {
  Colors,
  FieldKeyType,
  FieldType,
  NumberFormattingType,
  Relationship,
  type IFieldVo,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  IdReturnType,
  axios,
  copy,
  copyById,
  enableShareView,
  exportCsvFromTable,
  getCalendarDailyCollection,
  getField,
  getFieldFilterLinkRecords,
  getFields,
  getIdsFromRanges,
  getRecordGetCollaborators,
  getRecordHistory,
  getRecordListHistory,
  getRecordStatus,
  getTableById,
  getTableList,
  updateTableDescription,
  updateField,
  updateTableIcon,
  updateTableName,
  type ITableVo,
} from '@teable/openapi';
import { GetFieldSnapshotsHandler, ListFieldsHandler } from '@teable/v2-core';
import { vi } from 'vitest';

import { thresholdConfig } from '../src/configs/threshold.config';
import {
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { FieldService } from '../src/features/field/field.service';
import { FieldOpenApiService } from '../src/features/field/open-api/field-open-api.service';
import {
  convertField,
  createBase,
  createField,
  createFields,
  createTable,
  deleteField,
  getRecord,
  initApp,
  permanentDeleteBase,
  permanentDeleteTable,
  updateRecord,
} from './utils/init-app';

describe('T6893 remaining table APIs v2 dual-path (e2e)', () => {
  let app: INestApplication;
  let fieldOpenApiService: FieldOpenApiService;
  let tableId: string;
  let fieldId: string;
  let dateFieldId: string;
  let amountFieldId: string;
  let userFieldId: string;
  let amountColumnIndex: number;
  let recordId: string;
  let viewId: string;
  const baseId = globalThis.testConfig.baseId;
  let previousForceV2All: string | undefined;
  let thresholds: { maxCopyCells: number };

  beforeAll(async () => {
    const appContext = await initApp();
    app = appContext.app;
    thresholds = app.get(thresholdConfig.KEY);
    fieldOpenApiService = FieldOpenApiService.prototype;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    const table = await createTable(baseId, {
      name: 't6893_v2_routes',
      fields: [
        { name: 'Title', type: FieldType.SingleLineText },
        { name: 'When', type: FieldType.Date },
        {
          name: 'Amount',
          type: FieldType.Number,
          options: {
            formatting: {
              type: NumberFormattingType.Currency,
              precision: 2,
              symbol: '$',
            },
          },
        },
        {
          name: 'Assignee',
          type: FieldType.User,
          options: { isMultiple: false, shouldNotify: false },
        },
      ],
      records: [
        {
          fields: {
            Title: 'Alpha',
            When: '2026-01-15T00:00:00.000Z',
            Amount: 1234.5,
            Assignee: {
              id: globalThis.testConfig.userId,
              title: globalThis.testConfig.userName,
              email: globalThis.testConfig.email,
            },
          },
        },
      ],
    });
    tableId = table.id;
    fieldId = table.fields[0].id;
    dateFieldId = table.fields[1].id;
    amountFieldId = table.fields[2].id;
    userFieldId = table.fields[3].id;
    amountColumnIndex = table.fields.findIndex((field) => field.id === amountFieldId);
    recordId = table.records[0].id;
    viewId = table.defaultViewId!;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tableId) {
      await permanentDeleteTable(baseId, tableId);
    }
    if (previousForceV2All == null) {
      delete process.env.FORCE_V2_ALL;
    } else {
      process.env.FORCE_V2_ALL = previousForceV2All;
    }
  });

  it('lists and reads fields through v2 without the legacy field open-api service', async () => {
    const legacyList = vi
      .spyOn(fieldOpenApiService, 'getFields')
      .mockRejectedValue(new Error('legacy FieldOpenApiService.getFields must not be used'));

    const listResponse = await getFields(tableId);
    expect(listResponse.data.some((field) => field.id === fieldId)).toBe(true);
    expect(listResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(listResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getFields');
    expect(listResponse.headers[X_TEABLE_V2_REASON_HEADER]).toBe('env_force_v2_all');
    expect(legacyList).not.toHaveBeenCalled();

    const fieldResponse = await getField(tableId, fieldId);
    expect(fieldResponse.data.id).toBe(fieldId);
    expect(fieldResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getFields');
  });

  it('returns the persisted field version from the v2 socket snapshot endpoint', async () => {
    const getSnapshots = () =>
      axios.get<Array<{ id: string; v: number; type: string; data: { id: string; name: string } }>>(
        `/table/${tableId}/field/socket/snapshot-bulk`,
        {
          params: { ids: [fieldId] },
        }
      );
    const before = await getSnapshots();

    await updateField(tableId, fieldId, { name: 'Renamed title' });

    const response = await getSnapshots();

    expect(response.data).toEqual([
      expect.objectContaining({
        id: fieldId,
        v: before.data[0].v + 1,
        type: 'json0',
        data: expect.objectContaining({ id: fieldId, name: 'Renamed title' }),
      }),
    ]);

    const docIds = await axios.get<{ ids: string[] }>(`/table/${tableId}/field/socket/doc-ids`);
    expect(docIds.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getFields');
    expect(docIds.data.ids).toEqual(expect.arrayContaining([fieldId, dateFieldId, amountFieldId]));
  });

  it('hydrates lookup snapshot choices from the source field with one foreign ListFields read', async () => {
    const foreignTable = await createTable(baseId, {
      name: 't7180_lookup_metadata_source',
      fields: [
        { name: 'Title', type: FieldType.SingleLineText },
        {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: { choices: [{ name: 'Before', color: Colors.Blue }] },
        },
      ],
      records: [],
    });
    try {
      const linkField = await createField(tableId, {
        name: 'Metadata source',
        type: FieldType.Link,
        options: { relationship: Relationship.ManyOne, foreignTableId: foreignTable.id },
      });
      const lookupFields = await createFields(
        tableId,
        Array.from({ length: 22 }, (_, index) => ({
          name: `Status lookup ${index}`,
          type: FieldType.SingleSelect,
          isLookup: true,
          lookupOptions: {
            foreignTableId: foreignTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: foreignTable.fields[1].id,
          },
        })),
        app
      );
      const listFields = vi.spyOn(ListFieldsHandler.prototype, 'handle');
      const getFieldSnapshots = vi.spyOn(GetFieldSnapshotsHandler.prototype, 'handle');
      const getSnapshots = () =>
        axios.get<Array<{ id: string; data: IFieldVo }>>(
          `/table/${tableId}/field/socket/snapshot-bulk`,
          { params: { ids: lookupFields.map(({ id }) => id) } }
        );
      const foreignListFieldsCalls = () =>
        listFields.mock.calls.filter(([, query]) => query.tableId.toString() === foreignTable.id);

      const before = await getSnapshots();
      expect(before.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(before.data).toHaveLength(22);
      expect(before.data[0].data.options).toMatchObject({ choices: [{ name: 'Before' }] });
      expect(getFieldSnapshots).toHaveBeenCalled();
      expect(foreignListFieldsCalls()).toHaveLength(1);

      await convertField(foreignTable.id, foreignTable.fields[1].id, {
        type: FieldType.SingleSelect,
        options: { choices: [{ name: 'After', color: Colors.Green }] },
      });
      listFields.mockClear();
      getFieldSnapshots.mockClear();
      const after = await getSnapshots();
      expect(getFieldSnapshots).toHaveBeenCalled();
      expect(foreignListFieldsCalls()).toHaveLength(1);
      expect(after.data[0].data.options).toMatchObject({ choices: [{ name: 'After' }] });
    } finally {
      await permanentDeleteTable(baseId, foreignTable.id);
    }
  });

  it('reads field filter-link records through v2', async () => {
    const foreignTable = await createTable(baseId, {
      name: 't6893_filter_link_foreign',
    });

    try {
      const linkField = await createField(tableId, {
        name: 'Foreign',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: foreignTable.id,
        },
      });

      const response = await getFieldFilterLinkRecords(tableId, linkField.id);
      expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getViewFilterLinkRecords');
      expect(response.data).toEqual([]);
    } finally {
      await permanentDeleteTable(baseId, foreignTable.id);
    }
  });

  it('reads a table through v2 without the legacy table open-api service', async () => {
    const response = await getTableById(baseId, tableId);
    expect(response.data.id).toBe(tableId);
    expect(response.data.name).toBe('t6893_v2_routes');
    expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getTable');
  });

  it('lists and updates table metadata through v2', async () => {
    const listResponse = await getTableList(baseId);
    expect(listResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getTable');
    expect(listResponse.data.map((table) => table.id)).toContain(tableId);

    const nameResponse = await updateTableName(baseId, tableId, { name: 'Renamed table' });
    const descriptionResponse = await updateTableDescription(baseId, tableId, {
      description: 'V2 description',
    });
    const iconResponse = await updateTableIcon(baseId, tableId, { icon: '🧪' });

    expect(nameResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('updateTable');
    expect(descriptionResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('updateTable');
    expect(iconResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('updateTable');

    const response = await getTableById(baseId, tableId);
    expect(response.data).toMatchObject({
      name: 'Renamed table',
      description: 'V2 description',
      icon: '🧪',
    });
  });

  it('lists a healthy table beside a legacy table with no active fields', async () => {
    const prisma = app.get(PrismaService);
    const legacy = await createTable(baseId, {
      name: 'Zulu fieldless table',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [],
    });
    const legacyFieldIds = legacy.fields.map((field) => field.id);
    try {
      // Directory order must differ from both creation order and alphabetical name order.
      await prisma.tableMeta.update({
        where: { id: tableId },
        data: { name: 'Alpha healthy table', order: 20 },
      });
      await prisma.tableMeta.update({
        where: { id: legacy.id },
        data: { order: 10 },
      });
      // Historical metadata can retain a ready table and its view after every field was deleted.
      await prisma.field.updateMany({
        where: { id: { in: legacyFieldIds } },
        data: { deletedTime: new Date() },
      });

      const views = await axios.get(`/table/${tableId}/view`);
      expect(views.status).toBe(200);
      expect(views.data.map((view: { id: string }) => view.id)).toContain(viewId);

      const response = await axios.get<ITableVo[]>(`/base/${baseId}/table`, {
        validateStatus: () => true,
      });
      expect(response.status, JSON.stringify(response.data)).toBe(200);
      expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(
        response.data
          .filter((table) => table.id === tableId || table.id === legacy.id)
          .map(({ id, name, order, defaultViewId }) => ({ id, name, order, defaultViewId }))
      ).toEqual([
        { id: legacy.id, name: legacy.name, order: 10, defaultViewId: legacy.defaultViewId },
        { id: tableId, name: 'Alpha healthy table', order: 20, defaultViewId: viewId },
      ]);
    } finally {
      await prisma.field.updateMany({
        where: { id: { in: legacyFieldIds } },
        data: { deletedTime: null },
      });
      await permanentDeleteTable(baseId, legacy.id);
    }
  });

  it.each([false, true])(
    'T8767 trashes a fieldless table only after its live references are removed (linked=%s)',
    async (linked) => {
      const prisma = app.get(PrismaService);
      const legacy = await createTable(baseId, {
        name: 'Legacy target',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'Retain this title' } }],
      });
      const archivedAt = new Date('2020-01-01T00:00:00Z');
      try {
        const link = linked
          ? await createField(tableId, {
              name: 'Live reference',
              type: FieldType.Link,
              options: {
                relationship: Relationship.ManyOne,
                foreignTableId: legacy.id,
                isOneWay: true,
              },
            })
          : undefined;
        if (link) {
          await updateRecord(tableId, recordId, {
            fieldKeyType: FieldKeyType.Id,
            record: { fields: { [link.id]: { id: legacy.records[0].id } } },
          });
        }
        await prisma.field.updateMany({
          where: { tableId: legacy.id },
          data: { deletedTime: archivedAt },
        });
        const archive = () =>
          axios.delete(`/base/${baseId}/table/${legacy.id}`, { validateStatus: () => true });
        const trashEvent = { baseId, tableId: legacy.id, messageName: 'table.trashed.v1' };
        if (link) {
          const blocked = await archive();
          expect(blocked.status).toBe(409);
          expect(JSON.stringify(blocked.data)).toContain(link.name);
          expect(await prisma.trash.count({ where: { resourceId: legacy.id } })).toBe(0);
          expect(await prisma.domainEventOutbox.count({ where: trashEvent })).toBe(0);
          expect((await getTableList(baseId)).data.map(({ id }) => id)).toContain(legacy.id);
          expect((await getRecord(tableId, recordId)).fields[link.id]).toMatchObject({
            id: legacy.records[0].id,
          });
          await deleteField(tableId, link.id);
        }
        expect((await archive()).status).toBe(200);
        const snapshots = await prisma.tableTrash.findMany({
          where: { tableId: legacy.id, resourceType: 'table' },
        });
        expect(snapshots.map((row) => JSON.parse(row.snapshot))).toEqual([
          expect.objectContaining({ fieldIds: [], viewIds: [legacy.defaultViewId] }),
        ]);
        expect(await prisma.domainEventOutbox.count({ where: trashEvent })).toBe(1);
        const ids = (await getTableList(baseId)).data.map(({ id }) => id);
        expect(ids).not.toContain(legacy.id);
        expect(ids).toContain(tableId);
        expect((await getRecord(tableId, recordId)).fields[fieldId]).toBe('Alpha');
        const trashed = await prisma.trash.findFirstOrThrow({ where: { resourceId: legacy.id } });
        expect(trashed.parentId).toBe(baseId);
        expect(
          (await prisma.field.findUniqueOrThrow({ where: { id: legacy.fields[0].id } })).deletedTime
        ).toEqual(archivedAt);
      } finally {
        await prisma.field.updateMany({
          where: { tableId: legacy.id },
          data: { deletedTime: null },
        });
        await permanentDeleteTable(baseId, legacy.id);
      }
    }
  );

  it.each([true, false])(
    'T8767 preserves a fieldless table and its version history (enabled=%s)',
    async (enabled) => {
      const prisma = app.get(PrismaService);
      const base = await createBase({
        spaceId: globalThis.testConfig.spaceId,
        name: 'Fieldless history',
      });
      try {
        const table = await createTable(base.id, { name: 'Retained table', records: [] });
        await prisma.$executeRaw`INSERT INTO base_vcs_head (base_id, enabled, enabled_barrier_xid)
        VALUES (${base.id}, ${enabled}, pg_current_xact_id())
        ON CONFLICT (base_id) DO UPDATE SET enabled = EXCLUDED.enabled,
          enabled_barrier_xid = EXCLUDED.enabled_barrier_xid`;
        await updateTableName(base.id, table.id, { name: 'Retained by history' });
        await prisma.field.updateMany({
          where: { tableId: table.id },
          data: { deletedTime: new Date() },
        });
        const history = () => prisma.$queryRaw`SELECT seq::text, op_kind FROM base_vcs_change
        WHERE base_id = ${base.id} ORDER BY seq`;
        const before = await history();
        expect(before).toEqual(
          expect.arrayContaining([expect.objectContaining({ op_kind: 'update' })])
        );
        const result = await axios.delete(`/base/${base.id}/table/${table.id}`, {
          validateStatus: () => true,
        });
        expect(result.status, JSON.stringify(result.data)).toBe(409);
        expect(result.data.message).toMatch(/version history/i);
        expect(await prisma.tableMeta.findUniqueOrThrow({ where: { id: table.id } })).toMatchObject(
          {
            deletedTime: null,
            provisionState: 'ready',
          }
        );
        expect(
          await prisma.schemaOperation.count({ where: { tableId: table.id, type: 'table.delete' } })
        ).toBe(0);
        expect(await prisma.trash.count({ where: { resourceId: table.id } })).toBe(0);
        expect(await history()).toEqual(before);
      } finally {
        await prisma.$executeRaw`DELETE FROM base_vcs_head WHERE base_id = ${base.id}`;
        await prisma.field.updateMany({
          where: { table: { baseId: base.id } },
          data: { deletedTime: null },
        });
        await permanentDeleteBase(base.id);
      }
    }
  );

  it('reads table socket snapshots and doc ids through v2', async () => {
    const snapshots = await axios.get<Array<{ id: string; data: { id: string } }>>(
      `/base/${baseId}/table/socket/snapshot-bulk`,
      { params: { ids: [tableId] } }
    );
    expect(snapshots.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getTable');
    expect(snapshots.data).toEqual([
      expect.objectContaining({ id: tableId, data: expect.objectContaining({ id: tableId }) }),
    ]);

    const docIds = await axios.get<{ ids: string[] }>(`/base/${baseId}/table/socket/doc-ids`);
    expect(docIds.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getTable');
    expect(docIds.data.ids).toContain(tableId);
  });

  it.each(['scalar', 'commaSeparated', 'object', 'missing'] as const)(
    'rejects malformed table socket snapshot ids (%s)',
    async (encoding) => {
      const query = {
        scalar: `?ids=${tableId}`,
        commaSeparated: `?ids=${tableId},${tableId}`,
        object: `?ids[table]=${tableId}`,
        missing: '',
      }[encoding];
      const response = await axios.get(`/base/${baseId}/table/socket/snapshot-bulk${query}`, {
        validateStatus: () => true,
      });

      expect(response.status).toBe(400);
    }
  );

  it('reads multiple table socket snapshots through v2', async () => {
    const secondTable = await createTable(baseId, { name: 'Snapshot second table' });
    try {
      const response = await axios.get<Array<{ id: string; data: { id: string } }>>(
        `/base/${baseId}/table/socket/snapshot-bulk`,
        { params: { ids: [tableId, secondTable.id] } }
      );

      expect(response.status).toBe(200);
      expect(response.data.map((snapshot) => snapshot.id).sort()).toEqual(
        [tableId, secondTable.id].sort()
      );
      expect(response.data.map((snapshot) => snapshot.data.id).sort()).toEqual(
        [tableId, secondTable.id].sort()
      );
    } finally {
      await permanentDeleteTable(baseId, secondTable.id);
    }
  });

  it('infers the primary lookup field when creating a cross-base link through v2', async () => {
    const foreignBase = await createBase({
      spaceId: globalThis.testConfig.spaceId,
      name: 't6893_cross_base_target',
    });

    try {
      const foreignTable = await createTable(foreignBase.id, {
        name: 't6893_cross_base_foreign',
      });
      const hostTable = await createTable(baseId, {
        name: 't6893_cross_base_host',
        fields: [
          {
            name: 'Title',
            type: FieldType.SingleLineText,
          },
          {
            name: 'Foreign record',
            type: FieldType.Link,
            options: {
              baseId: foreignBase.id,
              relationship: Relationship.ManyOne,
              foreignTableId: foreignTable.id,
            },
          },
        ],
      });

      try {
        const linkField = hostTable.fields.find((field) => field.name === 'Foreign record');
        expect(linkField?.options).toEqual(
          expect.objectContaining({ lookupFieldId: foreignTable.fields[0].id })
        );
      } finally {
        await permanentDeleteTable(baseId, hostTable.id);
      }
    } finally {
      await permanentDeleteBase(foreignBase.id);
    }
  });

  it('copies a cell through the v2 record read path', async () => {
    const response = await copy(tableId, {
      viewId,
      ranges: [
        [0, 0],
        [0, 0],
      ],
    });
    expect(response.data.content).toContain('Alpha');
    expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('copy');
  });

  it('copies selected ids through the v2 record read path', async () => {
    const response = await copyById(tableId, {
      viewId,
      selection: { recordIds: [recordId], fieldIds: [fieldId] },
    });

    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('copy');
    expect(response.data.content).toContain('Alpha');
  });

  it('resolves selection ranges to record and field ids through v2', async () => {
    const response = await getIdsFromRanges(tableId, {
      viewId,
      ranges: [
        [0, 0],
        [0, 0],
      ],
      returnType: IdReturnType.All,
    });

    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecords');
    expect(response.data.recordIds).toEqual([recordId]);
    expect(response.data.fieldIds).toEqual([fieldId]);
  });

  it('formats copied values through their field definition', async () => {
    const response = await copy(tableId, {
      viewId,
      ranges: [
        [amountColumnIndex, 0],
        [amountColumnIndex, 0],
      ],
    });

    expect(response.data.content).toBe('$1,234.50');
  });

  it('rejects a range copy that exceeds the configured cell limit', async () => {
    const previousMaxCopyCells = thresholds.maxCopyCells;
    thresholds.maxCopyCells = 1;
    try {
      await expect(
        copy(tableId, {
          viewId,
          ranges: [
            [0, 0],
            [1, 0],
          ],
        })
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      thresholds.maxCopyCells = previousMaxCopyCells;
    }
  });

  it('rejects a copy by id that exceeds the configured cell limit', async () => {
    const previousMaxCopyCells = thresholds.maxCopyCells;
    thresholds.maxCopyCells = 1;
    try {
      await expect(
        copyById(tableId, {
          viewId,
          selection: {
            recordIds: [recordId],
            fieldIds: [fieldId, dateFieldId],
          },
        })
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      thresholds.maxCopyCells = previousMaxCopyCells;
    }
  });

  it('reads calendar daily collection through v2 when a view is present', async () => {
    const response = await getCalendarDailyCollection(tableId, {
      viewId,
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-01-31T00:00:00.000Z',
      startDateFieldId: dateFieldId,
      endDateFieldId: dateFieldId,
    });
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getCalendarDailyCollection');
    expect(response.data.countMap).toBeTypeOf('object');
  });

  it('exports CSV through the v2 record query path', async () => {
    const response = await exportCsvFromTable(tableId, {
      projection: [fieldId, amountFieldId],
    });

    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('exportCsv');
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.data).toContain('Title,Amount');
    expect(response.data).toContain('Alpha');
    expect(response.data).toContain('$1,234.50');
  });

  it('reads record status and collaborators through v2 queries', async () => {
    const status = await getRecordStatus(tableId, recordId, { viewId });
    expect(status.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecordStatus');
    expect(status.data).toEqual({ isDeleted: false, isVisible: true });

    const collaborators = await getRecordGetCollaborators(tableId, { fieldId: userFieldId });
    expect(collaborators.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecords');
    expect(collaborators.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: globalThis.testConfig.userId,
          userName: globalThis.testConfig.userName,
          email: globalThis.testConfig.email,
        }),
      ])
    );
  });

  it('attributes record history endpoints to the v2 canary feature', async () => {
    const response = await getRecordHistory(tableId, recordId, {});

    expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecordHistory');
    expect(response.data.historyList).toEqual([]);

    const listResponse = await getRecordListHistory(tableId, {});
    expect(listResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(listResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecordHistory');
    expect(listResponse.data.historyList).toEqual([]);
  });

  it('reads shared record socket snapshots and doc ids through v2', async () => {
    const share = await enableShareView({ tableId, viewId });
    const shareId = share.data.shareId;

    const docIds = await axios.post<{ ids: string[] }>(`/share/${shareId}/socket/record/doc-ids`, {
      take: 10,
    });
    expect(docIds.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getSharedViewRecords');
    expect(docIds.data.ids).toContain(recordId);

    const snapshots = await axios.post<Array<{ id: string; data: { id: string } }>>(
      `/share/${shareId}/socket/record/snapshot-bulk`,
      { ids: [recordId] }
    );
    expect(snapshots.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getSharedViewRecords');
    expect(snapshots.data).toEqual([
      expect.objectContaining({ id: recordId, data: expect.objectContaining({ id: recordId }) }),
    ]);
  });

  it.each([{}, { ids: null }, { ids: 'recUnwrapped' }])(
    'rejects the record socket snapshot body %j',
    async (body) => {
      const share = await enableShareView({ tableId, viewId });
      const urls = [
        `/table/${tableId}/record/socket/snapshot-bulk`,
        `/share/${share.data.shareId}/socket/record/snapshot-bulk`,
      ];
      for (const url of urls) {
        const response = await axios.post(url, body, { validateStatus: () => true });
        expect(response.status).toBe(400);
      }
    }
  );

  it('reads shared field socket snapshots and doc ids through v2', async () => {
    const share = await enableShareView({ tableId, viewId });
    const shareId = share.data.shareId;
    const legacyDocIds = vi
      .spyOn(FieldService.prototype, 'getFieldsByQuery')
      .mockRejectedValue(new Error('legacy FieldService.getFieldsByQuery must not be used'));
    const legacySnapshots = vi
      .spyOn(FieldService.prototype, 'getSnapshotBulk')
      .mockRejectedValue(new Error('legacy FieldService.getSnapshotBulk must not be used'));
    const getFieldSnapshots = vi.spyOn(GetFieldSnapshotsHandler.prototype, 'handle');

    const docIds = await axios.get<{ ids: string[] }>(`/share/${shareId}/socket/field/doc-ids`);
    expect(docIds.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(docIds.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getFields');
    expect(docIds.data.ids).toEqual(expect.arrayContaining([fieldId, dateFieldId, amountFieldId]));

    const snapshots = await axios.get<Array<{ id: string; data: { id: string } }>>(
      `/share/${shareId}/socket/field/snapshot-bulk`,
      { params: { ids: [fieldId] } }
    );
    expect(snapshots.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(snapshots.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getFields');
    expect(snapshots.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: fieldId,
          type: 'json0',
          data: expect.objectContaining({ id: fieldId }),
        }),
      ])
    );
    expect(getFieldSnapshots).toHaveBeenCalled();
    expect(legacyDocIds).not.toHaveBeenCalled();
    expect(legacySnapshots).not.toHaveBeenCalled();
  });
});
