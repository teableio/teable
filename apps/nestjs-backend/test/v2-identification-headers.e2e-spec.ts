/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType, getRandomString, Relationship, ViewType } from '@teable/core';
import {
  axios,
  createField,
  createView,
  getRecord,
  getTaskStatusCollection,
  getRecords,
  getViewList,
  OPERATION_REDO_STREAM,
  OPERATION_UNDO_STREAM,
  redo,
  undo,
  updateRecord,
  urlBuilder,
} from '@teable/openapi';
import type { ITableFullVo, IUndoRedoStreamDoneEvent, IUndoRedoStreamEvent } from '@teable/openapi';
import { CacheService } from '../src/cache/cache.service';
import { OperationName } from '../src/cache/types';

import {
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { X_TEABLE_UNDO_REDO_ENGINE_HEADER } from '../src/features/undo-redo/open-api/undo-redo.service';

import { createTable, initApp, permanentDeleteTable, updateRecordByApi } from './utils/init-app';

/**
 * REQ-V2-01: every table response must carry the V2 identification headers
 * (`x-teable-v2` / `x-teable-v2-reason` / `x-teable-v2-feature`).
 *
 * T7804: `GET /api/table/:tableId/aggregation/task-status-collection` reported
 * `x-teable-v2: false` + reason `no_feature` because the route never registered
 * a V2 feature with the request hub, unlike its aggregation siblings.
 *
 * T7805: `POST /api/table/:tableId/undo-redo/undo-stream` and `/redo-stream`
 * (the routes the grid actually calls for Cmd+Z / Cmd+Shift+Z) carried no V2
 * headers at all, because `UndoRedoController` was never wired to the hub and
 * the SSE response flushes its headers before the handler returns.
 */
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

describe('V2 identification headers for task-status-collection and undo/redo (T7804 T7805)', () => {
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

  it('aggregation/task-status-collection identifies as V2 like its aggregation siblings (T7804)', async () => {
    const response = await getTaskStatusCollection(table.id);

    expect(response.status).toBe(200);
    expect(response.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(response.headers[X_TEABLE_V2_REASON_HEADER]).toBe('env_force_v2_all');
    expect(response.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getTaskStatusCollection');

    // control: the aggregation sibling keeps its own attribution
    const recordResponse = await getRecords(table.id, { take: 1 });
    expect(recordResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect(recordResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('getRecords');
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

  it('attributes historical v1 undo and redo to v1 even on a v2-routed request', async () => {
    const userId = globalThis.testConfig.userId;
    const viewName = `historical v1 view ${getRandomString(4)}`;

    // View creation always runs through v2 now, so a v1-mode request can no
    // longer seed the legacy stack. Create the view under another window and
    // seed the legacy undo entry directly, which is the history an upgrade from
    // an older backend leaves behind. A CreateView replay emits no windowed
    // create/update event, so it cannot race its own stack rewrite.
    const previousWindowId = axios.defaults.headers.common[windowIdHeader];
    axios.defaults.headers.common[windowIdHeader] = `win${getRandomString(8)}`;
    const view = await createView(table.id, { type: ViewType.Grid, name: viewName })
      .then((response) => response.data)
      .finally(() => {
        axios.defaults.headers.common[windowIdHeader] = previousWindowId;
      });
    await app.get(CacheService).set(
      `operations:undo:${userId}:${table.id}:${windowId}`,
      [
        {
          name: OperationName.CreateView,
          params: { tableId: table.id },
          result: { view },
        },
      ],
      60
    );

    const viewIds = async () => (await getViewList(table.id)).data.map(({ id }) => id);

    // The v2 stack has nothing for this window, so the service replays the
    // legacy stack: the response reports that stack, not the canary decision.
    const undoResponse = await undo(table.id);
    expect(undoResponse.data.status).toBe('fulfilled');
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v1');
    expect(undoResponse.headers[X_TEABLE_V2_HEADER]).toBe('false');
    expect(undoResponse.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(undoResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('undoRedo');
    expect(await viewIds()).not.toContain(view.id);

    // Nothing left to replay: no stack replayed, so the canary stamp stays.
    const emptyUndoResponse = await undo(table.id);
    expect(emptyUndoResponse.data.status).toBe('empty');
    expect(emptyUndoResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

    const redoResponse = await redo(table.id);
    expect(redoResponse.data.status).toBe('fulfilled');
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v1');
    expect(redoResponse.headers[X_TEABLE_V2_HEADER]).toBe('false');
    expect(redoResponse.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(redoResponse.headers[X_TEABLE_V2_FEATURE_HEADER]).toBe('undoRedo');
    expect((await getViewList(table.id)).data.find(({ id }) => id === view.id)).toMatchObject({
      id: view.id,
      name: viewName,
      type: ViewType.Grid,
    });

    const undoStream = await postSseStream(OPERATION_UNDO_STREAM, table.id, cookie, windowId);
    expect(undoStream.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v1');
    expect(undoStream.headers[X_TEABLE_V2_HEADER]).toBe('false');
    expect(undoStream.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(undoStream.events).toContainEqual(
      expect.objectContaining({ id: 'done', engine: 'v1', status: 'fulfilled' })
    );
    expect(await viewIds()).not.toContain(view.id);

    const redoStream = await postSseStream(OPERATION_REDO_STREAM, table.id, cookie, windowId);
    expect(redoStream.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v1');
    expect(redoStream.headers[X_TEABLE_V2_HEADER]).toBe('false');
    expect(redoStream.headers[X_TEABLE_V2_REASON_HEADER]).toBe('undo_redo_engine');
    expect(await viewIds()).toContain(view.id);
  });
});
