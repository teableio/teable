/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type { ISnapshotBase } from '@teable/core';
import { FieldKeyType, FieldType, getRandomString, Relationship, ViewType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  axios,
  BaseNodeResourceType,
  createBaseNode,
  createField,
  deleteBaseNode,
  getRecord,
  getTaskStatusCollection,
  GET_RECORDS_URL,
  GET_ROW_COUNT,
  OPERATION_REDO_STREAM,
  OPERATION_UNDO_STREAM,
  redo,
  undo,
  updateRecord,
  urlBuilder,
  X_CANARY_HEADER,
} from '@teable/openapi';
import type {
  IRecord,
  IRecordsVo,
  IRowCountVo,
  ITableFullVo,
  IUndoRedoStreamDoneEvent,
  IUndoRedoStreamEvent,
} from '@teable/openapi';
import { CountTableRecordsHandler } from '@teable/v2-core';
import { CacheService } from '../src/cache/cache.service';
import { CanaryService } from '../src/features/canary/canary.service';
import {
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { RecordOpenApiV2Service } from '../src/features/record/open-api/record-open-api-v2.service';
import { X_TEABLE_UNDO_REDO_ENGINE_HEADER } from '../src/features/undo-redo/open-api/undo-redo.service';

import {
  createBase,
  createTable,
  initApp,
  permanentDeleteBase,
  permanentDeleteTable,
  updateRecordByApi,
} from './utils/init-app';

const windowIdHeader = 'x-window-id';

const postSseStream = async (
  operation: string,
  tableId: string,
  cookie: string,
  windowId: string
): Promise<{
  status: number;
  headers: Record<string, string | null>;
  events: IUndoRedoStreamEvent[];
}> => {
  const streamUrl = axios.getUri({
    baseURL: axios.defaults.baseURL,
    url: urlBuilder(operation, { tableId }),
  });

  const response = await fetch(streamUrl, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      Cookie: cookie,
      [windowIdHeader]: windowId,
    },
  });

  const events: IUndoRedoStreamEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr || jsonStr === '[DONE]') continue;
      events.push(JSON.parse(jsonStr) as IUndoRedoStreamEvent);
    }
  }

  return {
    status: response.status,
    headers: {
      [X_TEABLE_V2_HEADER]: response.headers.get(X_TEABLE_V2_HEADER),
      [X_TEABLE_V2_REASON_HEADER]: response.headers.get(X_TEABLE_V2_REASON_HEADER),
      [X_TEABLE_V2_FEATURE_HEADER]: response.headers.get(X_TEABLE_V2_FEATURE_HEADER),
      [X_TEABLE_UNDO_REDO_ENGINE_HEADER]: response.headers.get(X_TEABLE_UNDO_REDO_ENGINE_HEADER),
    },
    events,
  };
};

describe('V2 execution headers (T7804 T7805 T8687)', () => {
  let app: INestApplication;
  let cookie: string;
  let table: ITableFullVo;
  let windowId: string;
  let previousWindowId: (typeof axios.defaults.headers.common)[string];

  const baseId = globalThis.testConfig.baseId;

  beforeAll(async () => {
    const appContext = await initApp();
    app = appContext.app;
    cookie = appContext.cookie;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    previousWindowId = axios.defaults.headers.common[windowIdHeader];
    windowId = `win${getRandomString(8)}`;
    axios.defaults.headers.common[windowIdHeader] = windowId;
    table = await createTable(baseId, { name: `v2_headers_${getRandomString(4)}` });
  });

  afterEach(async () => {
    try {
      await permanentDeleteTable(baseId, table.id);
    } finally {
      if (previousWindowId === undefined) {
        delete axios.defaults.headers.common[windowIdHeader];
      } else {
        axios.defaults.headers.common[windowIdHeader] = previousWindowId;
      }
    }
  });

  it('does not attribute task status to either table engine (T7804 T8687)', async () => {
    const response = await getTaskStatusCollection(table.id);

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ fieldMap: {}, cells: [] });
    expect(response.headers[X_TEABLE_V2_HEADER]).toBeUndefined();
    expect(response.headers[X_TEABLE_V2_REASON_HEADER]).toBeUndefined();
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBeUndefined();
  });

  const expectRejectedReadAttribution = async (tableId: string) => {
    const read = vi.spyOn(app.get(RecordOpenApiV2Service), 'getRecords');
    const recordUrl = urlBuilder(GET_RECORDS_URL, { tableId });
    try {
      const rejected = await axios.get(recordUrl, {
        params: { take: -1 },
        validateStatus: () => true,
      });
      expect(rejected.status).toBe(400);
      expect(read).not.toHaveBeenCalled();
      expect(rejected.headers[X_TEABLE_V2_HEADER]).toBeUndefined();
      expect(rejected.headers[X_TEABLE_V2_REASON_HEADER]).toBeUndefined();
      expect(rejected.headers[X_TEABLE_V2_FEATURE_HEADER]).toBeUndefined();

      const invalid = await axios.get(recordUrl, {
        params: { cursor: 'nonempty', skip: 1 },
        validateStatus: () => true,
      });
      expect(invalid.status).toBe(400);
      expect(read).toHaveBeenCalledTimes(1);
      expect(invalid.data.message).toContain('cursor cannot be combined with skip');
      expect(invalid.data.data.domainCode).toBe('validation.invalid_filter');
      expect(invalid.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(invalid.headers[X_TEABLE_V2_REASON_HEADER]).toBe('native_only');
      expect(invalid.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecords');
    } finally {
      read.mockRestore();
    }
  };

  it('only attributes rejected reads that reach the record service (T8687)', async () => {
    await expectRejectedReadAttribution(table.id);
  });

  it('attributes fresh counts, native record and socket reads independently of rollout (T8687)', async () => {
    const base = await createBase({
      spaceId: globalThis.testConfig.spaceId,
      name: `native_v2_headers_${getRandomString(4)}`,
    });
    const prisma = app.get(PrismaService);
    try {
      await prisma.base.update({ where: { id: base.id }, data: { v2Enabled: false } });
      vi.stubEnv('FORCE_V2_ALL', 'false');
      vi.stubEnv('ENABLE_CANARY_FEATURE', 'false');

      // Count and socket cache keys intentionally omit the override. Each run needs a cold key.
      for (const canaryOverride of ['false', 'true', undefined] as const) {
        const created = await createBaseNode(base.id, {
          name: `Native table ${canaryOverride ?? 'default'}`,
          resourceType: BaseNodeResourceType.Table,
          fields: [{ name: 'Title', type: FieldType.SingleLineText }],
          views: [{ name: 'Native grid', type: ViewType.Grid }],
          records: [{ fields: { Title: 'Native row' } }],
        });
        expect(created.headers[X_TEABLE_V2_HEADER]).toBe('true');
        expect(created.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('createTable');
        expect(created.headers[X_TEABLE_V2_REASON_HEADER]).toBe('native_only');

        const tableId = created.data.resourceId;
        const storedBase = await prisma.base.findUniqueOrThrow({
          where: { id: base.id },
          select: { v2Enabled: true },
        });
        expect(storedBase.v2Enabled).toBe(false);
        const recordUrl = urlBuilder(GET_RECORDS_URL, { tableId });
        vi.stubEnv('ENABLE_CANARY_FEATURE', canaryOverride === undefined ? 'false' : 'true');
        const headers = canaryOverride === undefined ? {} : { [X_CANARY_HEADER]: canaryOverride };
        const admission = vi.spyOn(app.get(CanaryService), 'shouldUseV2ForBaseWithReason');
        const count = vi.spyOn(CountTableRecordsHandler.prototype, 'handle');
        try {
          const rowCount = await axios.get<IRowCountVo>(urlBuilder(GET_ROW_COUNT, { tableId }), {
            headers,
          });
          const decision = admission.mock.calls.findIndex(
            ([, feature]) => feature === 'getRowCount'
          );
          expect(decision).toBeGreaterThanOrEqual(0);
          await expect(admission.mock.results[decision].value).resolves.toEqual({
            useV2: canaryOverride === 'true',
            reason: canaryOverride === undefined ? 'disabled' : 'header_override',
          });
          expect(count.mock.calls.map(([, query]) => query.tableId.toString())).toEqual([tableId]);
          expect(rowCount.data.rowCount).toBe(1);
          expect(rowCount.headers[X_TEABLE_V2_HEADER]).toBe('true');
          expect(rowCount.headers[X_TEABLE_V2_REASON_HEADER]).toBe('native_only');
          expect(rowCount.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRowCount');
        } finally {
          count.mockRestore();
          admission.mockRestore();
        }

        if (canaryOverride === undefined) {
          await expectRejectedReadAttribution(tableId);
        }
        const records = await axios.get<IRecordsVo>(recordUrl, { params: { take: 1 }, headers });
        expect(records.data.records.map((record) => record.fields.Title)).toEqual(['Native row']);
        const recordId = records.data.records[0].id;
        const docIds = await axios.post<{ ids: string[] }>(
          `${recordUrl}/socket/doc-ids`,
          { take: 1 },
          { headers }
        );
        expect(docIds.data.ids).toEqual([recordId]);
        const snapshots = await axios.post<ISnapshotBase<IRecord>[]>(
          `${recordUrl}/socket/snapshot-bulk`,
          { ids: [recordId] },
          { headers }
        );
        expect(snapshots.data).toMatchObject([{ id: recordId, type: 'json0' }]);
        for (const response of [records, docIds, snapshots]) {
          expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
          expect(response.headers[X_TEABLE_V2_REASON_HEADER]).toBe('native_only');
          expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecords');
        }
      }

      const folder = await createBaseNode(base.id, {
        name: 'Host-only folder',
        resourceType: BaseNodeResourceType.Folder,
      });
      const deleted = await deleteBaseNode(base.id, folder.data.id);
      expect(deleted.data.resourceType).toBe(BaseNodeResourceType.Folder);
      expect(deleted.headers[X_TEABLE_V2_HEADER]).toBeUndefined();
      expect(deleted.headers[X_TEABLE_V2_REASON_HEADER]).toBeUndefined();
      expect(deleted.headers[X_TEABLE_V2_FEATURE_HEADER]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await permanentDeleteBase(base.id);
    }
  });

  it('undo-stream and redo-stream carry the V2 identification headers (T7805)', async () => {
    const recordId = table.records[0].id;
    const fieldId = table.fields[0].id;
    await updateRecordByApi(table.id, recordId, fieldId, 'new value');

    const undoStream = await postSseStream(OPERATION_UNDO_STREAM, table.id, cookie, windowId);
    expect(undoStream.status).toBe(200);
    expect(undoStream.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(undoStream.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(undoStream.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('undoRedo');
    const undoDone = undoStream.events.find((event) => event.id === 'done') as
      | IUndoRedoStreamDoneEvent
      | undefined;
    expect(undoDone?.status).toBe('fulfilled');
    expect(undoDone?.engine).toBe('v2');

    const redoStream = await postSseStream(OPERATION_REDO_STREAM, table.id, cookie, windowId);
    expect(redoStream.status).toBe(200);
    expect(redoStream.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(redoStream.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(redoStream.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('undoRedo');
    const redoDone = redoStream.events.find((event) => event.id === 'done') as
      | IUndoRedoStreamDoneEvent
      | undefined;
    expect(redoDone?.status).toBe('fulfilled');
    expect(redoDone?.engine).toBe('v2');
  });

  it('records order-only updates and their replay on the v2 engine (T8437)', async () => {
    const [firstRecord, secondRecord] = table.records;

    const writeResponse = await updateRecord(table.id, firstRecord.id, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: {} },
      order: {
        viewId: table.views[0].id,
        anchorId: secondRecord.id,
        position: 'after',
      },
    });
    expect(writeResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(writeResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('updateRecord');
    expect(writeResponse.headers[X_TEABLE_V2_REASON_HEADER]).not.toBe('unsupported_feature');

    const undoResponse = await undo(table.id);
    expect(undoResponse.data.status).toBe('fulfilled');
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(undoResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

    const redoResponse = await redo(table.id);
    expect(redoResponse.data.status).toBe('fulfilled');
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(redoResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
  });

  it('keeps the valid link when a legacy multi-link ID write ends in an empty item', async () => {
    const target = await createTable(baseId, {
      name: 'Legacy link targets',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [{ fields: { Title: 'Target' } }],
    });
    try {
      const { data: link } = await createField(table.id, {
        type: FieldType.Link,
        options: { relationship: Relationship.ManyMany, foreignTableId: target.id },
      });
      const hostId = table.records[0].id;
      const targetId = target.records[0].id;
      vi.stubEnv('FORCE_V2_ALL', 'false');
      vi.stubEnv('ENABLE_CANARY_FEATURE', 'false');
      try {
        const response = await updateRecord(table.id, hostId, {
          fieldKeyType: FieldKeyType.Id,
          typecast: true,
          record: { fields: { [link.id]: `${targetId}, ` } },
        });
        expect(response.headers[X_TEABLE_V2_HEADER]).toBe('false');
        const { data: saved } = await getRecord(table.id, hostId, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(saved.fields[link.id]).toEqual([{ id: targetId, title: 'Target' }]);
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      await permanentDeleteTable(baseId, target.id);
    }
  });

  it('ignores legacy v1 redis undo entries when undo-redo runs on v2 only', async () => {
    const userId = globalThis.testConfig.userId;
    const legacyWindowId = `win${getRandomString(8)}`;
    const undoKey = `operations:undo:${userId}:${table.id}:${legacyWindowId}` as const;
    await app
      .get(CacheService)
      .set(undoKey, [{ name: 'legacy', params: { tableId: table.id } }] as never, 60);

    try {
      const undoResponse = await axios.post(`/table/${table.id}/undo-redo/undo`, undefined, {
        headers: { [windowIdHeader]: legacyWindowId },
      });
      expect(undoResponse.data.status).toBe('empty');
      expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(undoResponse.headers[X_TEABLE_V2_HEADER]).toBeUndefined();
      expect(undoResponse.headers[X_TEABLE_V2_REASON_HEADER]).toBeUndefined();

      const undoStream = await postSseStream(
        OPERATION_UNDO_STREAM,
        table.id,
        cookie,
        legacyWindowId
      );
      expect(undoStream.events).toContainEqual(
        expect.objectContaining({ id: 'done', engine: 'v2', status: 'empty' })
      );
      expect(undoStream.headers[X_TEABLE_V2_HEADER]).toBeNull();
      expect(undoStream.headers[X_TEABLE_V2_REASON_HEADER]).toBeNull();
    } finally {
      await app.get(CacheService).del(undoKey);
    }
  });
});
