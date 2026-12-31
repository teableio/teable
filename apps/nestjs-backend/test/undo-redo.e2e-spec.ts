/* eslint-disable sonarjs/no-duplicate-string */
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type {
  IButtonFieldCellValue,
  IFieldRo,
  IFieldVo,
  ILinkFieldOptions,
  IRollupFieldOptions,
} from '@teable/core';
import {
  CellValueType,
  Colors,
  DbFieldType,
  FieldKeyType,
  FieldType,
  getRandomString,
  Relationship,
  Role,
  SortFunc,
  ViewType,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  axios,
  buttonClick,
  buttonReset,
  clear,
  convertField,
  copy,
  createField,
  createRecords,
  CREATE_RECORD,
  CREATE_VIEW,
  createView,
  DELETE_FIELD,
  deleteBaseCollaborator,
  deleteField,
  deleteFields,
  deleteRecord,
  deleteRecords,
  DELETE_RECORD_URL,
  DUPLICATE_URL,
  emailBaseInvitation,
  OPERATION_REDO,
  OPERATION_UNDO,
  PrincipalType,
  updateBaseCollaborator,
  UPDATE_RECORD,
  urlBuilder,
  USER_ME,
  deleteSelection,
  deleteSelectionStream,
  deleteView,
  disableShareView,
  duplicateView,
  duplicateSelectionStream,
  getField,
  getFields,
  getRecord,
  getRecords,
  getTrashItemRecords,
  getTrashItems,
  getViewInstallPlugin,
  ResourceType,
  getView,
  getViewList,
  getShareView,
  installViewPlugin,
  paste,
  RangeType,
  redo,
  enableShareView,
  undo,
  updateField,
  updateRecord,
  updateRecordOrders,
  updateRecords,
  updateViewColumnMeta,
  updateViewDescription,
  updateViewFilter,
  updateViewGroup,
  updateViewOptions,
  updateViewName,
  updateViewOrder,
  updateViewSort,
  updateViewShareMeta,
  manualSortView,
  refreshViewShareId,
  resetTrashItems,
  restoreTrash,
  RESTORE_TRASH,
  X_CANARY_HEADER,
  ensureUndoRedoWindowIdHeader,
} from '@teable/openapi';
import type { ITableFullVo, IUndoVo, IUserMeVo } from '@teable/openapi';
import {
  domainError,
  ok,
  v2CoreTokens,
  ViewOperationPluginRunner,
  type IUndoRedoStore,
} from '@teable/v2-core';
import type { AxiosInstance } from 'axios';
import type { Job, Queue } from 'bullmq';
import { err } from 'neverthrow';
import { onTestFinished } from 'vitest';
import { CacheService } from '../src/cache/cache.service';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { CanaryService } from '../src/features/canary/canary.service';
import { X_TEABLE_V2_HEADER } from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { SymmetricFieldTargetSchemaCapabilityProvider } from '../src/features/field-reference-admission/symmetric-field-target-schema-capability.service';
import { FieldTrashUndoCleanupProcessor } from '../src/features/trash/cleanup/field-trash-undo-cleanup.processor';
import {
  FIELD_TRASH_UNDO_CLEANUP_QUEUE,
  type IFieldTrashUndoCleanupJob,
} from '../src/features/trash/cleanup/field-trash-undo-cleanup.service';
import { TrashService } from '../src/features/trash/trash.service';
import { V2FieldTrashRepository } from '../src/features/trash/v2-table-trash.service';
import {
  buildLegacyRedoKey,
  buildUndoRedoEnginePreferenceKey,
} from '../src/features/undo-redo/open-api/undo-redo-engine-preference';
import { X_TEABLE_UNDO_REDO_ENGINE_HEADER } from '../src/features/undo-redo/open-api/undo-redo.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { getError } from './utils/get-error';
import { initApp, permanentDeleteTable, createTable, updateRecordByApi } from './utils/init-app';

const isForceV2 = process.env.FORCE_V2_ALL === 'true';
const canRunCanaryV2 =
  process.env.FORCE_V2_ALL === 'true' || process.env.ENABLE_CANARY_FEATURE === 'true';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForTableTrashCount = async (tableId: string, expectedCount: number, maxRetries = 100) => {
  for (let i = 0; i < maxRetries; i++) {
    const result = await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table });
    if (result.data.trashItems.length === expectedCount) {
      return result;
    }
    await sleep(100);
  }

  return await getTrashItems({ resourceId: tableId, resourceType: ResourceType.Table });
};
const waitForViewVisibility = async (
  tableId: string,
  viewId: string,
  visible: boolean,
  maxRetries = 100
) => {
  for (let i = 0; i < maxRetries; i++) {
    const views = (await getViewList(tableId)).data;
    const view = views.find((v) => v.id === viewId);
    if (Boolean(view) === visible) {
      return view;
    }
    await sleep(100);
  }

  return (await getViewList(tableId)).data.find((v) => v.id === viewId);
};

describe('Undo Redo (e2e)', () => {
  let app: INestApplication;
  let cookie: string;
  let table: ITableFullVo;
  let eventEmitterService: EventEmitterService;
  let awaitWithEvent: <T>(fn: () => Promise<T>) => Promise<T>;
  let windowId: string;
  const baseId = globalThis.testConfig.baseId;
  const windowIdHeader = 'X-Window-Id';

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    cookie = appCtx.cookie;
    eventEmitterService = app.get(EventEmitterService);
    windowId = 'win' + getRandomString(8);
    ensureUndoRedoWindowIdHeader(windowId);
    // Undo/redo is v2-only and no longer emits v1 OPERATION_PUSH events.
    awaitWithEvent = async <T>(action: () => Promise<T>) => await action();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    table = await createTable(baseId, { name: 'table1' });
  });

  afterEach(async () => {
    await permanentDeleteTable(baseId, table.id);
  });

  it('should undo / redo create records', async () => {
    await createField(table.id, { type: FieldType.CreatedTime });
    await createField(table.id, { type: FieldType.LastModifiedTime });

    const createRecordsRes = await createRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [table.fields[0].id]: 'record1' } }],
      order: {
        viewId: table.views[0].id,
        anchorId: table.records[0].id,
        position: 'after',
      },
    });
    const expectedUndoRedoEngine = 'v2';
    const record1 = createRecordsRes.data.records[0];

    const allRecords = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecords.data.records).toHaveLength(4);

    const undoRes = await undo(table.id);
    expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedUndoRedoEngine);

    const allRecordsAfterUndo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecordsAfterUndo.data.records).toHaveLength(3);
    expect(allRecordsAfterUndo.data.records.find((r) => r.id === record1.id)).toBeUndefined();

    const redoRes = await redo(table.id);
    expect(redoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedUndoRedoEngine);

    const allRecordsAfterRedo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecordsAfterRedo.data.records).toHaveLength(4);

    // back to index 1
    expect(allRecordsAfterRedo.data.records[1]).toMatchObject(record1);

    await updateRecord(table.id, record1.id, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [table.fields[0].id]: 'new value' } },
    });
  });

  it.skipIf(!canRunCanaryV2)(
    'creates one undo entry per v2 create or duplicate and restores view order',
    async () => {
      const { id: tableId } = table;
      const viewId = table.views[0].id;
      const config = {
        headers: { [windowIdHeader]: 'win' + getRandomString(8), [X_CANARY_HEADER]: 'true' },
      };
      const orderedIds = async () =>
        (await getRecords(tableId, { viewId })).data.records.map((r) => r.id);
      const original = await orderedIds();
      const order = { viewId, anchorId: original[0], position: 'after' };
      const emitted = vi.spyOn(eventEmitterService, 'emitAsync');
      onTestFinished(() => {
        emitted.mockRestore();
      });

      const created = await axios.post(
        urlBuilder(CREATE_RECORD, { tableId }),
        {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [table.fields[0].id]: 'inserted' } }],
          order,
        },
        config
      );
      expect(created.headers[X_TEABLE_V2_HEADER]).toBe('true');
      const createdId: string = created.data.records[0].id;
      const duplicate = await axios.post(
        urlBuilder(DUPLICATE_URL, { tableId, recordId: createdId }),
        { ...order, anchorId: createdId },
        config
      );
      expect(duplicate.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(emitted.mock.calls.map(([name]) => name)).not.toContain(
        Events.OPERATION_RECORDS_CREATE
      );
      const duplicateId: string = duplicate.data.id;
      const afterCreate = [original[0], createdId, ...original.slice(1)];
      const afterDuplicate = [original[0], createdId, duplicateId, ...original.slice(1)];
      expect(await orderedIds()).toEqual(afterDuplicate);

      const replay = async (route: typeof OPERATION_UNDO | typeof OPERATION_REDO) =>
        (await axios.post<IUndoVo>(urlBuilder(route, { tableId }), undefined, config)).data.status;
      expect(await replay(OPERATION_UNDO)).toBe('fulfilled');
      expect(await orderedIds()).toEqual(afterCreate);
      expect(await replay(OPERATION_UNDO)).toBe('fulfilled');
      expect(await orderedIds()).toEqual(original);
      expect(await replay(OPERATION_UNDO)).toBe('empty');
      expect(await replay(OPERATION_REDO)).toBe('fulfilled');
      expect(await orderedIds()).toEqual(afterCreate);
      expect(await replay(OPERATION_REDO)).toBe('fulfilled');
      expect(await orderedIds()).toEqual(afterDuplicate);
    }
  );

  // A v1-routed legacy base still runs the v2 handlers, which capture their own
  // undo entry. The controller-level v1 event must not add a second one, or the
  // stale entry survives until the v2 stack empties and later undo calls fail.
  it('records one undo entry per record and view created on a v1-routed base', async () => {
    const route = vi
      .spyOn(app.get(CanaryService), 'shouldUseV2ForBaseWithReason')
      .mockResolvedValue({ useV2: false, reason: 'disabled' });
    onTestFinished(() => route.mockRestore());

    const tableId = table.id;
    const viewId = table.views[0].id;
    const window = 'win' + getRandomString(8);
    const config = {
      headers: { [windowIdHeader]: window, [X_CANARY_HEADER]: 'false' },
    };

    const created = await axios.post(
      urlBuilder(CREATE_RECORD, { tableId }),
      {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: {} }],
        order: { viewId, anchorId: table.records[0].id, position: 'after' },
      },
      config
    );
    expect(created.headers[X_TEABLE_V2_HEADER]).toBe('false');
    const createdId: string = created.data.records[0].id;

    const userId = globalThis.testConfig.userId;
    const cache = app.get(CacheService);
    const redoKey = buildLegacyRedoKey(userId, tableId, window);
    const engineKey = buildUndoRedoEnginePreferenceKey(userId, tableId, window);
    await cache.set(redoKey, [], 60);
    await cache.set(engineKey, 'v1', 60);

    const view = await axios.post(
      urlBuilder(CREATE_VIEW, { tableId }),
      { name: 'legacy undo view', type: ViewType.Grid },
      config
    );
    expect(view.headers[X_TEABLE_V2_HEADER]).toBe('false');
    const createdViewId: string = view.data.id;
    // The new view branches history, so the window's legacy redo and engine
    // preference must not outlive it.
    expect(await cache.get(redoKey)).toBeUndefined();
    expect(await cache.get(engineKey)).toBeUndefined();

    const replay = async (route: typeof OPERATION_UNDO | typeof OPERATION_REDO) =>
      (await axios.post<IUndoVo>(urlBuilder(route, { tableId }), undefined, config)).data.status;

    expect(await replay(OPERATION_UNDO)).toBe('fulfilled');
    expect((await getViewList(tableId)).data.some(({ id }) => id === createdViewId)).toBe(false);
    expect(await replay(OPERATION_UNDO)).toBe('fulfilled');
    expect(
      (await getRecords(tableId, { viewId })).data.records.some(({ id }) => id === createdId)
    ).toBe(false);
    expect(
      await app.get(CacheService).get(`operations:undo:${userId}:${tableId}:${window}`)
    ).toBeUndefined();
    // The stale v1 create entries used to fail both of these replays.
    expect(await replay(OPERATION_UNDO)).toBe('empty');
    expect(await replay(OPERATION_UNDO)).toBe('empty');

    expect(await replay(OPERATION_REDO)).toBe('fulfilled');
    expect(
      (await getRecords(tableId, { viewId })).data.records.some(({ id }) => id === createdId)
    ).toBe(true);
    expect(await replay(OPERATION_REDO)).toBe('fulfilled');
    expect((await getViewList(tableId)).data.some(({ id }) => id === createdViewId)).toBe(true);
  });

  it.skipIf(!isForceV2)('should undo / redo a v2 Button click', async () => {
    const button = (
      await createField(table.id, {
        type: FieldType.Button,
        options: {
          label: 'Run',
          color: Colors.Teal,
          workflow: {
            id: `wfl${'b'.repeat(16)}`,
            name: 'Run',
            isActive: true,
          },
        },
      })
    ).data;
    const recordId = table.records[0].id;

    const clickResponse = await buttonClick(table.id, recordId, button.id);
    expect(clickResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
    expect((clickResponse.data.record.fields[button.id] as IButtonFieldCellValue).count).toBe(1);

    const undoResponse = await undo(table.id);
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(undoResponse.data).toMatchObject({ status: 'fulfilled' });

    const redoResponse = await redo(table.id);
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(redoResponse.data).toMatchObject({ status: 'fulfilled' });

    const clickAfterRedo = await buttonClick(table.id, recordId, button.id);
    expect((clickAfterRedo.data.record.fields[button.id] as IButtonFieldCellValue).count).toBe(2);

    await undo(table.id);
    await undo(table.id);

    const clickAfterUndo = await buttonClick(table.id, recordId, button.id);
    expect((clickAfterUndo.data.record.fields[button.id] as IButtonFieldCellValue).count).toBe(1);
  });

  it.skipIf(!isForceV2)('should undo / redo a v2 Button reset', async () => {
    const button = (
      await createField(table.id, {
        type: FieldType.Button,
        options: {
          label: 'Run',
          color: Colors.Teal,
          resetCount: true,
          workflow: {
            id: `wfl${'c'.repeat(16)}`,
            name: 'Run',
            isActive: true,
          },
        },
      })
    ).data;
    const recordId = table.records[0].id;

    await buttonClick(table.id, recordId, button.id);
    const resetResponse = await buttonReset(table.id, recordId, button.id);
    expect(resetResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

    const undoReset = await undo(table.id);
    expect(undoReset.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(undoReset.data).toMatchObject({ status: 'fulfilled' });

    const redoReset = await redo(table.id);
    expect(redoReset.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect(redoReset.data).toMatchObject({ status: 'fulfilled' });

    const clickAfterRedo = await buttonClick(table.id, recordId, button.id);
    expect((clickAfterRedo.data.record.fields[button.id] as IButtonFieldCellValue).count).toBe(1);

    await undo(table.id);
    await undo(table.id);

    const clickAfterUndo = await buttonClick(table.id, recordId, button.id);
    expect((clickAfterUndo.data.record.fields[button.id] as IButtonFieldCellValue).count).toBe(2);
  });

  it('should undo / redo delete record', async () => {
    await awaitWithEvent(() => createField(table.id, { type: FieldType.CreatedTime }));
    await awaitWithEvent(() => createField(table.id, { type: FieldType.LastModifiedTime }));

    // index 1
    const record1 = (
      await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [table.fields[0].id]: 'record1' } }],
        order: {
          viewId: table.views[0].id,
          anchorId: table.records[0].id,
          position: 'after',
        },
      })
    ).data.records[0];

    await awaitWithEvent(() => deleteRecord(table.id, record1.id));

    const allRecords = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    // 4 -> 3
    expect(allRecords.data.records).toHaveLength(3);

    await undo(table.id);

    const allRecordsAfterUndo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    // 3 -> 4
    expect(allRecordsAfterUndo.data.records).toHaveLength(4);
    // back to index 1
    expect(allRecordsAfterUndo.data.records[1]).toMatchObject(record1);

    await redo(table.id);

    const allRecordsAfterRedo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecordsAfterRedo.data.records).toHaveLength(3);
    expect(allRecordsAfterRedo.data.records.find((r) => r.id === record1.id)).toBeUndefined();
  });

  it('should undo / redo delete selection records', async () => {
    await awaitWithEvent(() => createField(table.id, { type: FieldType.CreatedTime }));
    await awaitWithEvent(() => createField(table.id, { type: FieldType.LastModifiedTime }));

    // index 1
    const record1 = (
      await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [table.fields[0].id]: 'record1' } }],
        order: {
          viewId: table.views[0].id,
          anchorId: table.records[0].id,
          position: 'after',
        },
      })
    ).data.records[0];

    // delete index 1
    await awaitWithEvent(() =>
      deleteSelection(table.id, {
        viewId: table.views[0].id,
        ranges: [
          [0, 1],
          [1, 1],
        ],
      })
    );

    const allRecords = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });

    expect(allRecords.data.records.find((r) => r.id === record1.id)).toBeUndefined();

    // 4 -> 3
    expect(allRecords.data.records).toHaveLength(3);

    await undo(table.id);

    const allRecordsAfterUndo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    // 3 -> 4
    expect(allRecordsAfterUndo.data.records).toHaveLength(4);
    // back to index 1
    expect(allRecordsAfterUndo.data.records[1]).toMatchObject(record1);

    await redo(table.id);

    const allRecordsAfterRedo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecordsAfterRedo.data.records).toHaveLength(3);
    expect(allRecordsAfterRedo.data.records.find((r) => r.id === record1.id)).toBeUndefined();
  });

  it.skipIf(!canRunCanaryV2)(
    'should undo streamed delete selection with the same window undo stack',
    async () => {
      const previousWindowId = windowId;
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      const streamWindowId = 'win' + getRandomString(8);

      windowId = streamWindowId;
      axios.defaults.headers.common[windowIdHeader] = streamWindowId;
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';

      try {
        const record1 = (
          await createRecords(table.id, {
            fieldKeyType: FieldKeyType.Id,
            records: [{ fields: { [table.fields[0].id]: 'record1-stream' } }],
            order: {
              viewId: table.views[0].id,
              anchorId: table.records[0].id,
              position: 'after',
            },
          })
        ).data.records[0];

        const deleteResult = await deleteSelectionStream(
          table.id,
          {
            viewId: table.views[0].id,
            type: RangeType.Rows,
            ranges: [[1, 1]],
          },
          {
            headers: {
              Cookie: cookie,
            },
          }
        );

        expect(deleteResult.data.ids).toEqual([record1.id]);

        const allRecords = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: table.views[0].id,
        });
        expect(allRecords.data.records.find((r) => r.id === record1.id)).toBeUndefined();

        const undoRes = await undo(table.id);
        expect(undoRes.data.status).toEqual('fulfilled');
        expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');

        const allRecordsAfterUndo = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: table.views[0].id,
        });
        expect(allRecordsAfterUndo.data.records.find((r) => r.id === record1.id)).toBeDefined();
      } finally {
        windowId = previousWindowId;
        if (previousCanaryHeader == null) {
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        } else {
          axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
        }
        axios.defaults.headers.common[windowIdHeader] = previousWindowId;
      }
    }
  );

  it.skipIf(!canRunCanaryV2)(
    'should undo streamed duplicate selection with the same window undo stack',
    async () => {
      const previousWindowId = windowId;
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      const streamWindowId = 'win' + getRandomString(8);

      windowId = streamWindowId;
      axios.defaults.headers.common[windowIdHeader] = streamWindowId;
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';

      try {
        const beforeRecords = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: table.views[0].id,
        });

        const duplicateResult = await duplicateSelectionStream(
          table.id,
          {
            viewId: table.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 1]],
          },
          {
            headers: {
              Cookie: cookie,
            },
          }
        );

        expect(duplicateResult.errors).toHaveLength(0);
        expect(duplicateResult.done.duplicatedCount).toBe(2);

        const allRecords = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: table.views[0].id,
        });
        expect(allRecords.data.records).toHaveLength(beforeRecords.data.records.length + 2);

        const undoRes = await undo(table.id);
        expect(undoRes.data.status).toEqual('fulfilled');
        expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');

        const allRecordsAfterUndo = await getRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: table.views[0].id,
        });
        expect(allRecordsAfterUndo.data.records).toHaveLength(beforeRecords.data.records.length);
        expect(
          allRecordsAfterUndo.data.records.some((record) =>
            duplicateResult.done.data.duplicatedRecordIds.includes(record.id)
          )
        ).toBe(false);
      } finally {
        windowId = previousWindowId;
        if (previousCanaryHeader == null) {
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        } else {
          axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
        }
        axios.defaults.headers.common[windowIdHeader] = previousWindowId;
      }
    }
  );

  it.skipIf(!canRunCanaryV2)(
    'should remove v2 record trash after undo restores deleted records',
    async () => {
      const constrainedTable = await createTable(baseId, {
        name: `undo-trash-${getRandomString(6)}`,
        fields: [{ type: FieldType.SingleLineText, name: 'Title', isPrimary: true }],
        records: [],
      });
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';

      try {
        const titleFieldId = constrainedTable.fields.find((field) => field.name === 'Title')?.id;
        expect(titleFieldId).toBeTruthy();
        if (!titleFieldId) {
          return;
        }

        const created = await createRecords(constrainedTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [titleFieldId]: `trash-undo-${getRandomString(6)}` } }],
        });
        expect(created.headers[X_TEABLE_V2_HEADER]).toBe('true');
        const recordId = created.data.records[0].id;

        const deleteRes = await deleteRecord(constrainedTable.id, recordId);
        expect(deleteRes.headers[X_TEABLE_V2_HEADER]).toBe('true');

        const trashAfterDelete = await waitForTableTrashCount(constrainedTable.id, 1);
        expect(trashAfterDelete.data.trashItems).toHaveLength(1);

        const undoRes = await undo(constrainedTable.id);
        expect(undoRes.data.status).toEqual('fulfilled');
        expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');

        const trashAfterUndo = await waitForTableTrashCount(constrainedTable.id, 0);
        expect(trashAfterUndo.data.trashItems).toHaveLength(0);
      } finally {
        if (previousCanaryHeader == null) {
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        } else {
          axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
        }
        await permanentDeleteTable(baseId, constrainedTable.id);
      }
    }
  );

  it('should undo / redo delete multiple records', async () => {
    await awaitWithEvent(() => createField(table.id, { type: FieldType.CreatedTime }));
    await awaitWithEvent(() => createField(table.id, { type: FieldType.LastModifiedTime }));

    // index 1
    const record1 = (
      await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [table.fields[0].id]: 'record1' } }],
        order: {
          viewId: table.views[0].id,
          anchorId: table.records[0].id,
          position: 'after',
        },
      })
    ).data.records[0];

    // delete index 1
    await awaitWithEvent(() => deleteRecords(table.id, [record1.id]));

    const allRecords = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });

    expect(allRecords.data.records.find((r) => r.id === record1.id)).toBeUndefined();

    // 4 -> 3
    expect(allRecords.data.records).toHaveLength(3);

    await undo(table.id);

    const allRecordsAfterUndo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    // 3 -> 4
    expect(allRecordsAfterUndo.data.records).toHaveLength(4);
    // back to index 1
    expect(allRecordsAfterUndo.data.records[1]).toMatchObject(record1);

    await redo(table.id);

    const allRecordsAfterRedo = await getRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: table.views[0].id,
    });
    expect(allRecordsAfterRedo.data.records).toHaveLength(3);
    expect(allRecordsAfterRedo.data.records.find((r) => r.id === record1.id)).toBeUndefined();
  });

  it('should undo / redo update record', async () => {
    await awaitWithEvent(() => createField(table.id, { type: FieldType.CreatedTime }));
    await awaitWithEvent(() => createField(table.id, { type: FieldType.LastModifiedTime }));

    await awaitWithEvent(() =>
      updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: 'A' } },
      })
    );

    const updatedRecord = (
      await awaitWithEvent(() =>
        updateRecord(table.id, table.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [table.fields[0].id]: 'B' } },
        })
      )
    ).data;

    expect(updatedRecord.fields[table.fields[0].id]).toEqual('B');

    await undo(table.id);

    const updatedRecordAfter = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfter.fields[table.fields[0].id]).toEqual('A');

    await undo(table.id);

    const updatedRecordAfter2 = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfter2.fields[table.fields[0].id]).toBeUndefined();

    await redo(table.id);

    const updatedRecordAfterRedo = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfterRedo.fields[table.fields[0].id]).toEqual('A');

    await redo(table.id);

    const updatedRecordAfterRedo2 = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfterRedo2.fields[table.fields[0].id]).toEqual('B');
  });

  it('should undo / redo clear records', async () => {
    await awaitWithEvent(() =>
      updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: 'A' } },
      })
    );

    await awaitWithEvent(() =>
      clear(table.id, {
        viewId: table.views[0].id,
        ranges: [
          [0, 0],
          [1, 0],
        ],
      })
    );

    const record = await getRecord(table.id, table.records[0].id, {
      fieldKeyType: FieldKeyType.Id,
    });

    expect(record.data.fields[table.fields[0].id]).toBeUndefined();

    await undo(table.id);

    const updatedRecordAfter = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfter.fields[table.fields[0].id]).toEqual('A');

    await redo(table.id);

    const updatedRecordAfterRedo = (
      await getRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;

    expect(updatedRecordAfterRedo.fields[table.fields[0].id]).toBeUndefined();
  });

  it('should undo / redo update record value with order', async () => {
    // update and move 0 to 2
    const recordId = table.records[0].id;
    await awaitWithEvent(() =>
      updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [table.fields[0].id]: 'A' } },
        order: {
          viewId: table.views[0].id,
          anchorId: table.records[2].id,
          position: 'after',
        },
      })
    );

    const records = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(records.records[2].fields[table.fields[0].id]).toEqual('A');

    await undo(table.id);

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[0].id).toEqual(recordId);
    expect(recordsAfterUndo.records[0].fields[table.fields[0].id]).toBeUndefined();

    await redo(table.id);

    const recordsAfterRedo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterRedo.records[2].fields[table.fields[0].id]).toEqual('A');
  });

  it('records and undoes the next edit in the same window after a partial undo fails (T16589)', async () => {
    const recordId = table.records[0].id;
    const fieldId = table.fields[0].id;
    const view = (await createView(table.id, { type: ViewType.Grid, name: 'Temporary order' }))
      .data;
    const writeValue = (value: string) => ({
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [fieldId]: value } },
    });
    const byFieldId = { fieldKeyType: FieldKeyType.Id };
    await updateRecord(table.id, recordId, writeValue('Before move'));
    await updateRecord(table.id, recordId, {
      ...writeValue('After move'),
      order: { viewId: view.id, anchorId: table.records[2].id, position: 'after' },
    });
    await axios.delete(`/table/${table.id}/view/${view.id}`, {
      headers: { [windowIdHeader]: 'win' + getRandomString(8) },
    });

    // The cell update commits, but the next replay leaf cannot reorder the deleted view.
    expect((await undo(table.id)).data.status).toBe('failed');
    const partiallyUndone = (await getRecord(table.id, recordId, byFieldId)).data;
    expect(partiallyUndone.fields[fieldId]).toBe('Before move');

    const edit = await updateRecord(table.id, recordId, writeValue('After failure'));
    expect(edit.data.fields[fieldId]).toBe('After failure');
    expect((await undo(table.id)).data.status).toBe('fulfilled');
    const undone = (await getRecord(table.id, recordId, byFieldId)).data;
    expect(undone.fields[fieldId]).toBe('Before move');
  });

  it('should undo / redo update record order in view', async () => {
    // update and move 0 to 2
    const recordId = table.records[0].id;
    await awaitWithEvent(() =>
      updateRecordOrders(table.id, table.views[0].id, {
        anchorId: table.records[2].id,
        position: 'after',
        recordIds: [table.records[0].id],
      })
    );

    const records = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(records.records[2].id).toEqual(recordId);

    await undo(table.id);

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[0].id).toEqual(recordId);

    await redo(table.id);

    const recordsAfterRedo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterRedo.records[2].id).toEqual(recordId);
  });

  it('restores the frozen boundary and tied column order on repeated delete undo', async () => {
    const viewId = table.views[0].id;
    const [primary, left, right] = table.fields;
    await updateViewColumnMeta(table.id, viewId, [
      { fieldId: left.id, columnMeta: { order: 5 } },
      { fieldId: right.id, columnMeta: { order: 5 } },
    ]);
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: left.id } });
    const readOrder = async () => (await getFields(table.id, { viewId })).data.map((f) => f.id);
    const originalOrder = await readOrder();
    expect(originalOrder).toEqual([primary.id, left.id, right.id]);

    await deleteField(table.id, left.id);
    for (let cycle = 0; cycle < 2; cycle++) {
      if (cycle) await redo(table.id);
      expect((await getView(table.id, viewId)).data.options).toMatchObject({
        frozenFieldId: primary.id,
      });
      await undo(table.id);
      expect((await getView(table.id, viewId)).data.options).toMatchObject({
        frozenFieldId: left.id,
      });
      expect(await readOrder()).toEqual(originalOrder);
    }
  });

  it('restores a cleared first-column boundary without reverting later view options', async () => {
    const viewId = table.views[0].id;
    const fieldId = table.fields[1].id;
    await updateViewColumnMeta(table.id, viewId, [{ fieldId, columnMeta: { order: -1 } }]);
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: fieldId } });
    await deleteField(table.id, fieldId);
    await axios.patch(
      `/table/${table.id}/view/${viewId}/options`,
      { options: { rowHeight: 'tall' } },
      { headers: { [windowIdHeader]: 'win' + getRandomString(8) } }
    );
    expect((await getView(table.id, viewId)).data.options).not.toHaveProperty('frozenFieldId');
    await undo(table.id);
    expect((await getView(table.id, viewId)).data.options).toMatchObject({
      frozenFieldId: fieldId,
      rowHeight: 'tall',
    });
  });

  it('keeps a freeze count set after deletion cleared the boundary', async () => {
    const viewId = table.views[0].id;
    const fieldId = table.fields[1].id;
    await updateViewColumnMeta(table.id, viewId, [{ fieldId, columnMeta: { order: -1 } }]);
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: fieldId } });
    await deleteField(table.id, fieldId);
    await axios.patch(
      `/table/${table.id}/view/${viewId}/options`,
      { options: { frozenColumnCount: 2 } },
      { headers: { [windowIdHeader]: 'win' + getRandomString(8) } }
    );
    expect((await undo(table.id)).data.status).toBe('fulfilled');
    const options = (await getView(table.id, viewId)).data.options;
    expect(options).toMatchObject({ frozenColumnCount: 2 });
    expect(options).not.toHaveProperty('frozenFieldId');
  });

  it.each(['single', 'bulk'])('preserves a freeze moved before %s redo', async (mode) => {
    const viewId = table.views[0].id;
    const [primary, left, right] = table.fields;
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: right.id } });
    if (mode === 'single') await deleteField(table.id, right.id);
    else await deleteFields(table.id, [left.id, right.id]);
    expect((await undo(table.id)).data.status).toBe('fulfilled');
    const chosen = mode === 'single' ? left.id : primary.id;
    await axios.patch(
      `/table/${table.id}/view/${viewId}/options`,
      { options: { frozenFieldId: chosen } },
      { headers: { [windowIdHeader]: 'win' + getRandomString(8) } }
    );
    expect((await redo(table.id)).data.status).toBe('fulfilled');
    expect((await undo(table.id)).data.status).toBe('fulfilled');
    expect((await getView(table.id, viewId)).data.options).toMatchObject({ frozenFieldId: chosen });
  });

  it('keeps a new frozen boundary chosen in another window after deletion', async () => {
    const viewId = table.views[0].id;
    const [, deleted, replacement] = table.fields;
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: deleted.id } });
    await deleteField(table.id, deleted.id);
    await axios.patch(
      `/table/${table.id}/view/${viewId}/options`,
      { options: { frozenFieldId: replacement.id, rowHeight: 'tall' } },
      { headers: { [windowIdHeader]: 'win' + getRandomString(8) } }
    );
    await undo(table.id);
    expect((await getView(table.id, viewId)).data.options).toMatchObject({
      frozenFieldId: replacement.id,
      rowHeight: 'tall',
    });
    expect((await getField(table.id, deleted.id)).data.id).toBe(deleted.id);
  });

  it('restores a frozen boundary deleted together with its predecessor', async () => {
    const viewId = table.views[0].id;
    const [primary, previous, frozen] = table.fields;
    await updateViewOptions(table.id, viewId, { options: { frozenFieldId: frozen.id } });
    await deleteFields(table.id, [previous.id, frozen.id]);
    expect((await getView(table.id, viewId)).data.options).toMatchObject({
      frozenFieldId: primary.id,
    });
    await undo(table.id);
    expect((await getView(table.id, viewId)).data.options).toMatchObject({
      frozenFieldId: frozen.id,
    });
  });

  it('should undo / redo delete field', async () => {
    // update and move 0 to 2
    const fieldId = table.fields[1].id;
    // Record update and field create/delete run through the v2 handlers
    // regardless of the feature flag and emit no v1 OPERATION_PUSH event.
    await updateRecord(table.id, table.records[0].id, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [table.fields[1].id]: 666 } },
    });

    await deleteField(table.id, fieldId);

    const fields = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fields.length).toEqual(2);

    await undo(table.id);

    const fieldsAfterUndo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterUndo[1].id).toEqual(fieldId);

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[0].fields[fieldId]).toEqual(666);

    await redo(table.id);

    const fieldsAfterRedo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterRedo.length).toEqual(2);
  });

  it.skipIf(!canRunCanaryV2)(
    'should undo / redo delete field with not-null and unique constraints',
    async () => {
      const constrainedTable = await createTable(baseId, {
        name: `undo-constrained-${getRandomString(6)}`,
        fields: [{ type: FieldType.SingleLineText, name: 'Title', isPrimary: true }],
        records: [],
      });
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';

      try {
        const titleFieldId = constrainedTable.fields.find((field) => field.name === 'Title')?.id;
        const createCodeFieldRes = await createField(constrainedTable.id, {
          type: FieldType.SingleLineText,
          name: 'Code',
          notNull: true,
          unique: true,
        });
        expect(createCodeFieldRes.headers[X_TEABLE_V2_HEADER]).toBe('true');
        const codeField = createCodeFieldRes.data;
        const codeFieldId = codeField.id;

        expect(titleFieldId).toBeTruthy();
        expect(codeFieldId).toBeTruthy();
        if (!titleFieldId || !codeFieldId) {
          return;
        }

        await createRecords(constrainedTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              fields: {
                [titleFieldId]: 'Alpha',
                [codeFieldId]: 'CODE-001',
              },
            },
            {
              fields: {
                [titleFieldId]: 'Beta',
                [codeFieldId]: 'CODE-002',
              },
            },
          ],
        });

        const deleteFieldRes = await deleteField(constrainedTable.id, codeFieldId);
        expect(deleteFieldRes.headers[X_TEABLE_V2_HEADER]).toBe('true');

        const fieldsAfterDelete = (
          await getFields(constrainedTable.id, {
            viewId: constrainedTable.views[0].id,
          })
        ).data;
        expect(fieldsAfterDelete.some((field) => field.id === codeFieldId)).toBe(false);

        const undoRes = await undo(constrainedTable.id);
        expect(undoRes.data.status).toEqual('fulfilled');
        expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');

        const restoredField = (await getField(constrainedTable.id, codeFieldId)).data;
        expect(restoredField.notNull).toBe(true);
        expect(restoredField.unique).toBe(true);

        const recordsAfterUndo = (
          await getRecords(constrainedTable.id, {
            fieldKeyType: FieldKeyType.Id,
            viewId: constrainedTable.views[0].id,
          })
        ).data;
        expect(recordsAfterUndo.records[0].fields[codeFieldId]).toEqual('CODE-001');
        expect(recordsAfterUndo.records[1].fields[codeFieldId]).toEqual('CODE-002');

        const redoRes = await redo(constrainedTable.id);
        expect(redoRes.data.status).toEqual('fulfilled');
        expect(redoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');

        const fieldsAfterRedo = (
          await getFields(constrainedTable.id, {
            viewId: constrainedTable.views[0].id,
          })
        ).data;
        expect(fieldsAfterRedo.some((field) => field.id === codeFieldId)).toBe(false);
      } finally {
        if (previousCanaryHeader == null) {
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        } else {
          axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
        }
        await permanentDeleteTable(baseId, constrainedTable.id);
      }
    }
  );

  it('should undo / redo create field', async () => {
    const field = await awaitWithEvent(() =>
      createField(table.id, {
        type: FieldType.SingleLineText,
        order: {
          viewId: table.views[0].id,
          orderIndex: 0.5,
        },
      })
    );
    const fieldId = field.data.id;

    const fields = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fields[1].id).toEqual(fieldId);

    await undo(table.id);

    const fieldsAfterUndo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterUndo.length).toEqual(3);

    await redo(table.id);

    const fieldsAfterRedo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterRedo[1].id).toEqual(fieldId);
  });

  it('should undo / redo delete multiple fields', async () => {
    const fieldId = table.fields[1].id;
    // Record update and field create/delete run through the v2 handlers
    // regardless of the feature flag and emit no v1 OPERATION_PUSH event.
    await updateRecord(table.id, table.records[0].id, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [table.fields[1].id]: 666 } },
    });

    const formulaField = (
      await createField(table.id, {
        type: FieldType.Formula,
        options: {
          expression: `{${table.fields[1].id}}`,
        },
      })
    ).data;

    // delete 1 3
    await deleteFields(table.id, [fieldId, formulaField.id]);
    const [originalBatch] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
    expect(originalBatch).toMatchObject({
      resourceIds: expect.arrayContaining([fieldId, formulaField.id]),
    });
    const prisma = app.get(PrismaService);

    const fields = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fields.length).toEqual(2);

    const result = await undo(table.id);
    expect(result.data.status).toEqual('fulfilled');
    await expect(
      prisma.tableTrash.findUnique({ where: { id: originalBatch!.id } })
    ).resolves.toBeNull();
    expect((await waitForTableTrashCount(table.id, 0)).data.trashItems).toHaveLength(0);

    // get back 1 3
    const fieldsAfterUndo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterUndo[1].id).toEqual(fieldId);
    expect(fieldsAfterUndo[3].id).toEqual(formulaField.id);
    expect(fieldsAfterUndo[3].hasError).toBeFalsy();

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[0].fields[fieldId]).toEqual(666);

    expect((await redo(table.id)).data.status).toBe('fulfilled');
    const trashAfterRedo = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
    expect(trashAfterRedo).toHaveLength(1);
    expect(trashAfterRedo[0]).toMatchObject({
      resourceIds: expect.arrayContaining([fieldId, formulaField.id]),
    });
    await expect(prisma.tableTrash.count({ where: { tableId: table.id } })).resolves.toBe(1);

    const fieldsAfterRedo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterRedo.length).toEqual(2);
  });

  describe('a deleted field whose values are in their own table', () => {
    const valuesOf = async (fieldId: string) =>
      (await getRecords(table.id, { fieldKeyType: FieldKeyType.Id })).data.records.map(
        (record) => record.fields[fieldId] ?? null
      );

    beforeEach(() => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('is restored with its values by undo and kept again by redo', async () => {
      const prisma = app.get(PrismaService);
      const fieldId = table.fields[1].id;
      const recordId = table.records[0].id;
      const copies = () =>
        prisma.$queryRaw<{ recordId: string; fields: Record<string, unknown> }[]>`
          SELECT record_id AS "recordId", fields FROM field_trash_record
          WHERE table_id = ${table.id}
        `;
      const copied = [{ recordId, fields: { [fieldId]: 666 } }];
      const formulaField = (
        await createField(table.id, {
          type: FieldType.Formula,
          options: { expression: `{${fieldId}}` },
        })
      ).data;
      await updateRecord(table.id, recordId, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [fieldId]: 666 } },
      });

      await deleteFields(table.id, [fieldId, formulaField.id]);
      expect(await copies()).toEqual(copied);

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await valuesOf(fieldId)).toEqual([666, null, null]);
      expect(await prisma.tableTrash.count({ where: { tableId: table.id } })).toBe(0);
      expect(await copies()).toEqual([]);

      expect((await redo(table.id)).data.status).toBe('fulfilled');
      expect(await copies()).toEqual(copied);

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await valuesOf(fieldId)).toEqual([666, null, null]);
      expect(await copies()).toEqual([]);
    });

    const emptyTrash = () =>
      resetTrashItems({ resourceType: ResourceType.Table, resourceId: table.id });
    /** The entries emptied from the trash that wait for an undo, with their age moved on. */
    const heldTrash = async (olderBySeconds = 0) => {
      const prisma = app.get(PrismaService);
      await prisma.$executeRaw`
        UPDATE table_trash SET created_time = created_time - ${olderBySeconds} * interval '1 second'
        WHERE table_id = ${table.id} AND resource_type = 'fieldUndoValues'
      `;
      return prisma.tableTrash.findMany({
        where: { tableId: table.id },
        select: { id: true, resourceType: true },
      });
    };

    it('undoes a delete emptied from the trash, and the changes before it', async () => {
      const [primary, deleted] = table.fields;
      const original = (await valuesOf(primary!.id))[0];
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [primary!.id]: 'after', [deleted!.id]: 777 } },
      });
      await deleteField(table.id, deleted!.id);
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
      await emptyTrash();

      // Out of the trash, and it stays for the undo when the trash is emptied again.
      const held = [{ id: trash!.id, resourceType: 'fieldUndoValues' }];
      expect((await waitForTableTrashCount(table.id, 0)).data.trashItems).toEqual([]);
      expect(await heldTrash()).toEqual(held);
      await expect(restoreTrash(trash!.id, table.id)).rejects.toMatchObject({ status: 404 });
      await expect(getTrashItemRecords(trash!.id, { tableId: table.id })).rejects.toMatchObject({
        status: 404,
      });
      await emptyTrash();
      expect(await heldTrash()).toEqual(held);

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await valuesOf(deleted!.id)).toEqual([777, null, null]);
      expect(await heldTrash()).toEqual([]);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect((await valuesOf(primary!.id))[0]).toBe(original);

      expect((await redo(table.id)).data.status).toBe('fulfilled');
      expect((await redo(table.id)).data.status).toBe('fulfilled');
      expect((await waitForTableTrashCount(table.id, 1)).data.trashItems).toHaveLength(1);
    });

    // An undo waits for the emptying, a restore by hand and a redo do not. The redo writes its entry
    // under the id of the one that is being emptied.
    it('leaves a delete in the trash that was restored and redone while that was emptied', async () => {
      const deleted = table.fields[1]!;
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [deleted.id]: 777 } },
      });
      await deleteField(table.id, deleted.id);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      // The redo runs, but the history does not hear of it.
      const container = await app.get(V2ContainerService).getContainerForTable(table.id);
      const progress = vi
        .spyOn(container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore), 'markProgress')
        .mockResolvedValueOnce(err(domainError.unexpected({ message: 'progress lost' })));
      onTestFinished(() => progress.mockRestore());
      expect((await redo(table.id)).data.status).toBe('failed');
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;

      const service = TrashService.prototype as unknown as {
        removeEmptiedFieldTrash: (...args: unknown[]) => Promise<void>;
      };
      const remove = service.removeEmptiedFieldTrash;
      const removing = vi
        .spyOn(service, 'removeEmptiedFieldTrash')
        .mockImplementationOnce(async function (this: unknown, ...args) {
          await axios.post(urlBuilder(RESTORE_TRASH, { trashId: trash!.id }), undefined, {
            headers: { [windowIdHeader]: 'win' + getRandomString(8) },
            params: { tableId: table.id },
          });
          expect(await valuesOf(deleted.id)).toEqual([777, null, null]);
          expect((await redo(table.id)).data.status).toBe('fulfilled');
          await remove.apply(this, args);
        });
      onTestFinished(() => removing.mockRestore());

      await emptyTrash();
      expect(removing).toHaveBeenCalledTimes(1);
      expect(await heldTrash()).toEqual([{ id: trash!.id, resourceType: 'field' }]);
      await restoreTrash(trash!.id, table.id);
      expect(await valuesOf(deleted.id)).toEqual([777, null, null]);
    });

    it('keeps a cell emptied in a field another window restored while the trash was emptied', async () => {
      const deleted = table.fields[1]!;
      await updateRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [777, 888].map((value, i) => ({
          id: table.records[i]!.id,
          fields: { [deleted.id]: value },
        })),
      });
      await deleteField(table.id, deleted.id);
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
      const held = [{ id: trash!.id, resourceType: 'fieldUndoValues' }];

      // The field and its values are back, the restore has yet to take the entry out of the trash.
      const consume = V2FieldTrashRepository.prototype.deleteFieldTrashIfCurrent;
      const consuming = vi
        .spyOn(V2FieldTrashRepository.prototype, 'deleteFieldTrashIfCurrent')
        .mockImplementationOnce(async function (this: V2FieldTrashRepository, ...args) {
          expect(await valuesOf(deleted.id)).toEqual([777, 888, null]);
          await emptyTrash();
          expect(await heldTrash()).toEqual(held);
          return consume.apply(this, args);
        });
      onTestFinished(() => consuming.mockRestore());
      const headers = { [windowIdHeader]: 'win' + getRandomString(8) };
      await axios.post(urlBuilder(RESTORE_TRASH, { trashId: trash!.id }), undefined, {
        headers,
        params: { tableId: table.id },
      });
      expect(consuming).toHaveBeenCalledTimes(1);
      expect(await heldTrash()).toEqual(held);
      await axios.patch(
        urlBuilder(UPDATE_RECORD, { tableId: table.id, recordId: table.records[0].id }),
        { fieldKeyType: FieldKeyType.Id, record: { fields: { [deleted.id]: null } } },
        { headers }
      );

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await valuesOf(deleted.id)).toEqual([null, 888, null]);
      expect(await heldTrash()).toEqual([]);
    });

    it('ends the history at an emptied delete once its values are gone', async () => {
      const [primary, deleted] = table.fields;
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [primary!.id]: 'after', [deleted!.id]: 777 } },
      });
      await deleteField(table.id, deleted!.id);
      await waitForTableTrashCount(table.id, 1);
      await emptyTrash();
      // Past the life of any undo entry, the next emptying takes them.
      expect(await heldTrash(2 * 86400)).toHaveLength(1);
      await emptyTrash();
      expect(await heldTrash()).toEqual([]);
      const fields = (await getFields(table.id)).data.map((field) => field.id);

      expect((await undo(table.id)).data).toMatchObject({
        status: 'failed',
        errorCode: 'undo_redo.field_trash_values_missing',
        errorLocalization: { i18nKey: 'httpErrors.undoRedo.fieldTrashValuesMissing' },
      });
      expect((await valuesOf(primary!.id))[0]).toBe('after');

      // Older edits were made while the table had the field, so the history ends here.
      expect((await undo(table.id)).data.status).toBe('empty');
      expect((await redo(table.id)).data.status).toBe('empty');
      expect((await valuesOf(primary!.id))[0]).toBe('after');
      expect((await getFields(table.id)).data.map((field) => field.id)).toEqual(fields);
    });

    // The undo keeps reading the trash entry, whatever format the redo writes into it.
    it.each(['emptied from', 'restored from'])(
      'undoes a delete that was redone with the writes off and then %s the trash',
      async (how) => {
        const [primary, deleted] = table.fields;
        const original = (await valuesOf(primary!.id))[0];
        await updateRecord(table.id, table.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [primary!.id]: 'after', [deleted!.id]: 777 } },
        });
        await deleteField(table.id, deleted!.id);
        expect((await undo(table.id)).data.status).toBe('fulfilled');
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
        expect((await redo(table.id)).data.status).toBe('fulfilled');
        const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;

        if (how === 'emptied from') await emptyTrash();
        else {
          await restoreTrash(trash!.id, table.id);
          // Takes the restored field away again; the next undo is the one of the delete.
          expect((await undo(table.id)).data.status).toBe('fulfilled');
        }
        expect(await heldTrash()).toEqual([{ id: trash!.id, resourceType: 'fieldUndoValues' }]);

        expect((await undo(table.id)).data.status).toBe('fulfilled');
        expect(await valuesOf(deleted!.id)).toEqual([777, null, null]);
        expect(await heldTrash()).toEqual([]);
        expect((await undo(table.id)).data.status).toBe('fulfilled');
        expect((await valuesOf(primary!.id))[0]).toBe(original);
      }
    );

    // Its undo carries the values. Emptied, the entry stays as the mark that the redo ran, for a
    // retry that did not hear of it, and the copy the redo made goes.
    it('keeps a mark without values of a delete redone with the writes on and then emptied', async () => {
      const prisma = app.get(PrismaService);
      const deleted = table.fields[1]!;
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [deleted.id]: 777 } },
      });
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
      await deleteField(table.id, deleted.id);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
      expect((await redo(table.id)).data.status).toBe('fulfilled');
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
      const copies = () =>
        prisma.$queryRaw<unknown[]>`SELECT 1 FROM field_trash_record WHERE table_id = ${table.id}`;
      expect(await copies()).toHaveLength(1);

      await emptyTrash();
      expect(await heldTrash()).toEqual([{ id: trash!.id, resourceType: 'fieldUndoValues' }]);
      const { snapshot } = await prisma.tableTrash.findUniqueOrThrow({
        where: { id: trash!.id },
        select: { snapshot: true },
      });
      expect(JSON.parse(snapshot)).toEqual(
        expect.not.objectContaining({
          records: expect.anything(),
          recordValues: expect.anything(),
        })
      );
      expect(JSON.parse(snapshot)).toMatchObject({
        replayOperationId: expect.any(String),
        fields: [{ id: deleted.id }],
      });
      expect(await copies()).toEqual([]);

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await valuesOf(deleted.id)).toEqual([777, null, null]);
      expect(await heldTrash()).toEqual([]);
    });

    it.each(['emptied from', 'restored from'])(
      'removes the values of a field %s the trash once no undo can read them',
      async (how) => {
        const prisma = app.get(PrismaService);
        const deleted = table.fields[1]!;
        await updateRecord(table.id, table.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [deleted.id]: 777 } },
        });
        await deleteField(table.id, deleted.id);
        const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
        if (how === 'emptied from') await emptyTrash();
        else await restoreTrash(trash!.id, table.id);

        const queue = app.get<Queue<IFieldTrashUndoCleanupJob>>(
          getQueueToken(FIELD_TRASH_UNDO_CLEANUP_QUEUE),
          { strict: false }
        );
        const booked = async () =>
          (await queue.getDelayed()).filter((job) => job.data.tableId === table.id);
        await vi.waitFor(async () => expect(await booked()).toHaveLength(1));
        const [job] = await booked();
        const hours = job!.opts.delay! / 3_600_000;
        expect(hours).toBeGreaterThan(24);
        expect(hours).toBeLessThan(24.2);

        expect(await heldTrash(2 * 86400)).toHaveLength(1);
        await job!.promote();
        await vi.waitFor(async () => expect(await heldTrash()).toEqual([]), { timeout: 10_000 });
        const copies = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM field_trash_record WHERE table_id = ${table.id}
        `;
        expect(copies).toEqual([]);
      }
    );

    it('keeps the values that an undo has yet to read when their time is up meanwhile', async () => {
      const deleted = [
        table.fields[1]!,
        (await createField(table.id, { type: FieldType.Number })).data,
      ];
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: Object.fromEntries(deleted.map(({ id }, index) => [id, 777 + index])) },
      });
      await deleteFields(
        table.id,
        deleted.map(({ id }) => id)
      );
      await waitForTableTrashCount(table.id, 1);
      await emptyTrash();

      // Each field is restored on its own. The first one is back when the job comes.
      const processor = app.get(FieldTrashUndoCleanupProcessor, { strict: false });
      const job = { data: { tableId: table.id } } as Job<IFieldTrashUndoCleanupJob>;
      const note = V2FieldTrashRepository.prototype.markFieldTrashFieldRestored;
      const cleanups: unknown[] = [];
      const noting = vi
        .spyOn(V2FieldTrashRepository.prototype, 'markFieldTrashFieldRestored')
        .mockImplementation(async function (this: V2FieldTrashRepository, ...args) {
          const noted = await note.apply(this, args);
          if (args[4] === 'field' && !cleanups.length) {
            expect(await heldTrash(2 * 86400)).toHaveLength(1);
            cleanups.push(await processor.process(job).catch((error: Error) => error.message));
          }
          return noted;
        });
      onTestFinished(() => noting.mockRestore());

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(cleanups).toEqual([expect.stringContaining('schema')]);
      expect(await valuesOf(deleted[0]!.id)).toEqual([777, null, null]);
      expect(await valuesOf(deleted[1]!.id)).toEqual([778, null, null]);
      expect(await heldTrash()).toEqual([]);
      expect(await processor.process(job)).toBe(0);
    });

    // Undoing a restore removes the field without a trash entry, so the values the undo of
    // the delete reads must outlive the restore.
    it('undoes a restore from the trash, then the delete, with the values', async () => {
      const [primary, deleted] = table.fields;
      const firstRow = async () => {
        const fields = (await getFields(table.id)).data.map((field) => field.id);
        return [
          (await valuesOf(primary!.id))[0],
          fields.includes(deleted!.id) ? (await valuesOf(deleted!.id))[0] : 'no field',
        ];
      };
      const original = await firstRow();
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [primary!.id]: 'edited', [deleted!.id]: 777 } },
      });
      await deleteField(table.id, deleted!.id);
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
      await restoreTrash(trash!.id, table.id);
      expect(await firstRow()).toEqual(['edited', 777]);
      expect((await waitForTableTrashCount(table.id, 0)).data.trashItems).toEqual([]);
      expect(await heldTrash()).toEqual([{ id: trash!.id, resourceType: 'fieldUndoValues' }]);

      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await firstRow()).toEqual(['edited', 'no field']);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await firstRow()).toEqual(['edited', 777]);
      expect(await heldTrash()).toEqual([]);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect(await firstRow()).toEqual(original);
    });

    it('goes on to older changes when another window restored the field and the values are gone', async () => {
      const [primary, deleted] = table.fields;
      const original = (await valuesOf(primary!.id))[0];
      await updateRecord(table.id, table.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [primary!.id]: 'edited', [deleted!.id]: 777 } },
      });
      await deleteField(table.id, deleted!.id);
      const [trash] = (await waitForTableTrashCount(table.id, 1)).data.trashItems;
      await axios.post(`/trash/restore/${trash!.id}`, undefined, {
        headers: { [windowIdHeader]: 'win' + getRandomString(8) },
        params: { tableId: table.id },
      });
      expect(await heldTrash(2 * 86400)).toHaveLength(1);
      await emptyTrash();
      expect(await heldTrash()).toEqual([]);

      expect((await undo(table.id)).data).toMatchObject({
        status: 'failed',
        errorCode: 'undo_redo.field_trash_values_missing',
      });
      expect((await valuesOf(deleted!.id))[0]).toBe(777);
      expect((await undo(table.id)).data.status).toBe('fulfilled');
      expect((await valuesOf(primary!.id))[0]).toBe(original);
    });

    // A view that names a field the table does not have cannot be read.
    it('leaves out of a view the pinyin sort of a text another window deleted, until it is back', async () => {
      const { id: tableId, defaultViewId: viewId, records } = table;
      const text = (await createField(tableId, { type: FieldType.SingleLineText })).data.id;
      const [zhang, li, wang] = records.map(({ id }) => id);
      await updateRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: ['张', '李', '王'].map((name, i) => ({
          id: records[i]!.id,
          fields: { [text]: name },
        })),
      });
      await updateViewSort(tableId, viewId!, {
        sort: { sortObjs: [{ fieldId: text, order: SortFunc.Asc, collation: 'zh-pinyin' }] },
      });
      const listed = async () =>
        (await getRecords(tableId, { viewId })).data.records.map(({ id }) => id);
      expect(await listed()).toEqual([li, wang, zhang]);

      await deleteField(tableId, table.fields[1]!.id);
      const otherWindow = { headers: { [windowIdHeader]: 'win' + getRandomString(8) } };
      await axios.delete(urlBuilder(DELETE_FIELD, { tableId, fieldId: text }), otherWindow);
      expect((await undo(tableId)).data.status).toBe('fulfilled');
      expect(await listed()).toEqual([zhang, li, wang]);
      await updateViewGroup(tableId, viewId!, {
        group: [{ fieldId: table.fields[0]!.id, order: SortFunc.Asc }],
      });

      const undone = await axios.post(
        urlBuilder(OPERATION_UNDO, { tableId }),
        undefined,
        otherWindow
      );
      expect(undone.data.status).toBe('fulfilled');
      expect((await getView(tableId, viewId!)).data.sort).toMatchObject({
        sortObjs: [{ fieldId: text, order: SortFunc.Asc, collation: 'zh-pinyin' }],
      });
      expect(await listed()).toEqual([li, wang, zhang]);
    });

    it.each([
      ['formula', 'number'],
      ['number', 'formula'],
    ])(
      'drops a %s and %s delete before writing once its emptied values are gone',
      async (first, second) => {
        const [primary, number] = table.fields;
        const recordId = table.records[0].id;
        const formula = (
          await createField(table.id, {
            type: FieldType.Formula,
            options: { expression: '1+1' },
          })
        ).data;
        await updateRecord(table.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [number!.id]: 666, [primary!.id]: 'kept' } },
        });
        const ids: Record<string, string> = { formula: formula.id, number: number!.id };
        await deleteFields(table.id, [ids[first]!, ids[second]!]);
        await waitForTableTrashCount(table.id, 1);
        await emptyTrash();
        await heldTrash(2 * 86400);
        await emptyTrash();
        const fields = (await getFields(table.id)).data.map((field) => field.id);

        expect((await undo(table.id)).data).toMatchObject({
          status: 'failed',
          errorCode: 'undo_redo.field_trash_values_missing',
        });
        expect((await getFields(table.id)).data.map((field) => field.id)).toEqual(fields);

        expect((await undo(table.id)).data.status).toBe('empty');
        expect((await valuesOf(primary!.id))[0]).toBe('kept');
      }
    );
  });

  it('should undo / redo convert field to formula field', async () => {
    const tableId = table.id;
    const fieldId = table.fields[1].id;
    const recordId = table.records[0].id;
    const res = await awaitWithEvent(() =>
      updateRecord(tableId, recordId, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: { [fieldId]: 666 } },
      })
    );
    expect(res.data.fields[fieldId]).toEqual(666);

    await awaitWithEvent(() =>
      convertField(tableId, fieldId, {
        type: FieldType.Formula,
        options: {
          expression: `1+1`,
        },
      })
    );
    const recordAfterConvert = (
      await getRecord(tableId, recordId, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;
    expect(recordAfterConvert.fields[fieldId]).toEqual(2);

    await undo(tableId);
    const recordAfterUndo = (
      await getRecord(tableId, recordId, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;
    expect(recordAfterUndo.fields[fieldId]).toEqual(666);

    await redo(tableId);
    const recordAfterRedo = (
      await getRecord(tableId, recordId, {
        fieldKeyType: FieldKeyType.Id,
      })
    ).data;
    expect(recordAfterRedo.fields[fieldId]).toEqual(2);
  });

  it('should undo / redo delete field with outgoing references', async () => {
    // update and move 0 to 2
    const fieldId = table.fields[1].id;
    // Record update and field create/delete run through the v2 handlers
    // regardless of the feature flag and emit no v1 OPERATION_PUSH event.
    await updateRecord(table.id, table.records[0].id, {
      fieldKeyType: FieldKeyType.Id,
      record: { fields: { [table.fields[1].id]: 666 } },
    });

    const formulaField = await createField(table.id, {
      type: FieldType.Formula,
      options: {
        expression: `{${table.fields[1].id}}`,
      },
    });

    await deleteField(table.id, fieldId);

    const fields = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fields.length).toEqual(3);
    expect(fields[2].hasError).toBeTruthy();

    await undo(table.id);

    const fieldsAfterUndo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterUndo[1].id).toEqual(fieldId);
    expect(fieldsAfterUndo[3].id).toEqual(formulaField.data.id);
    expect(fieldsAfterUndo[3].hasError).toBeFalsy();

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[0].fields[fieldId]).toEqual(666);

    await redo(table.id);

    const fieldsAfterRedo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(fieldsAfterRedo.length).toEqual(3);
  });

  it('should undo / redo paste simple selection', async () => {
    await updateRecords(table.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [
        {
          id: table.records[0].id,
          fields: { [table.fields[0].id]: 'A', [table.fields[1].id]: 1 },
        },
      ],
    });

    const { content, header } = (
      await copy(table.id, {
        viewId: table.views[0].id,
        ranges: [
          [0, 0],
          [0, 0],
        ],
      })
    ).data;

    await awaitWithEvent(() =>
      paste(table.id, {
        viewId: table.views[0].id,
        content,
        header,
        ranges: [
          [0, 1],
          [0, 1],
        ],
      })
    );

    const records = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(records.records[1].fields[table.fields[0].id]).toEqual('A');

    await undo(table.id);

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[1].fields[table.fields[0].id]).toBeUndefined();

    await redo(table.id);

    const recordsAfterRedo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterRedo.records[1].fields[table.fields[0].id]).toEqual('A');
  });

  it('should undo / redo paste expanding selection', async () => {
    await awaitWithEvent(() =>
      updateRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [
          {
            id: table.records[0].id,
            fields: { [table.fields[0].id]: 'A', [table.fields[1].id]: 1 },
          },
          {
            id: table.records[1].id,
            fields: { [table.fields[0].id]: 'B', [table.fields[1].id]: 2 },
          },
        ],
      })
    );

    const { content, header } = (
      await copy(table.id, {
        viewId: table.views[0].id,
        ranges: [
          [0, 0],
          [1, 1],
        ],
      })
    ).data;

    await awaitWithEvent(() =>
      paste(table.id, {
        viewId: table.views[0].id,
        content,
        header,
        ranges: [
          [2, 2],
          [2, 2],
        ],
      })
    );

    const records = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;
    const fields = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(records.records[2].fields[fields[2].id]).toEqual('A');
    expect(records.records[2].fields[fields[3].id]).toEqual(1);
    expect(records.records[3].fields[fields[2].id]).toEqual('B');
    expect(records.records[3].fields[fields[3].id]).toEqual(2);

    await undo(table.id);

    const recordsAfterUndo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    const fieldsAfterUndo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterUndo.records[2].fields[fieldsAfterUndo[2].id]).toBeUndefined();
    expect(recordsAfterUndo.records.length).toEqual(3);
    expect(fieldsAfterUndo.length).toEqual(3);

    await redo(table.id);

    const recordsAfterRedo = (
      await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: table.views[0].id,
      })
    ).data;

    const fieldsAfterRedo = (
      await getFields(table.id, {
        viewId: table.views[0].id,
      })
    ).data;

    expect(recordsAfterRedo.records[2].fields[fieldsAfterRedo[2].id]).toEqual('A');
    expect(recordsAfterRedo.records[2].fields[fieldsAfterRedo[3].id]).toEqual(1);
    expect(recordsAfterRedo.records[3].fields[fieldsAfterRedo[2].id]).toEqual('B');
    expect(recordsAfterRedo.records[3].fields[fieldsAfterRedo[3].id]).toEqual(2);
  });

  it('should undo / redo create view', async () => {
    const createResponse = await createView(table.id, {
      type: ViewType.Grid,
      name: 'view1',
    });
    const view = createResponse.data;
    const expectedEngine = 'v2';

    const undoRes = await undo(table.id);
    expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const viewsAfterUndo = (await getViewList(table.id)).data;
    expect(viewsAfterUndo.find((v) => v.id === view.id)).toBeUndefined();

    const redoRes = await redo(table.id);
    expect(redoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const viewsAfterRedo = (await getViewList(table.id)).data;
    expect(viewsAfterRedo.find((v) => v.id === view.id)).toMatchObject({
      id: view.id,
      name: view.name,
      type: view.type,
    });
  });

  it.skipIf(!isForceV2)(
    'should undo / redo Plugin View install with the same installation identity',
    async () => {
      const installResponse = await installViewPlugin(table.id, {
        name: 'Undo plugin',
        pluginId: 'plgsheetform',
      });
      const installed = installResponse.data;

      expect(installResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');
      await expect(getViewInstallPlugin(table.id, installed.viewId)).resolves.toMatchObject({
        data: {
          pluginId: 'plgsheetform',
          pluginInstallId: installed.pluginInstallId,
          name: 'Undo plugin',
        },
      });

      const undoResponse = await undo(table.id);
      expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(await waitForViewVisibility(table.id, installed.viewId, false, 300)).toBeUndefined();
      await expect(getViewInstallPlugin(table.id, installed.viewId)).rejects.toThrow();

      const redoResponse = await redo(table.id);
      expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(await waitForViewVisibility(table.id, installed.viewId, true, 300)).toMatchObject({
        id: installed.viewId,
        name: 'Undo plugin',
        type: ViewType.Plugin,
      });
      await expect(getViewInstallPlugin(table.id, installed.viewId)).resolves.toMatchObject({
        data: {
          pluginId: 'plgsheetform',
          pluginInstallId: installed.pluginInstallId,
          name: 'Undo plugin',
        },
      });
    }
  );

  it.skipIf(!isForceV2)(
    'should undo / redo duplicate view with the same View identity',
    async () => {
      const source = table.views[0];
      const duplicateResponse = await duplicateView(table.id, source.id);
      const duplicated = duplicateResponse.data;
      const expectedEngine = 'v2';

      const undoResponse = await undo(table.id);
      expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);
      expect(await waitForViewVisibility(table.id, duplicated.id, false, 300)).toBeUndefined();

      const redoResponse = await redo(table.id);
      expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);
      expect(await waitForViewVisibility(table.id, duplicated.id, true, 300)).toMatchObject({
        id: duplicated.id,
        name: duplicated.name,
        type: duplicated.type,
        columnMeta: duplicated.columnMeta,
      });
    }
  );

  it('should undo / redo delete view', async () => {
    const view = (
      await createView(table.id, {
        type: ViewType.Grid,
        name: 'view1',
      })
    ).data;

    await deleteView(table.id, view.id);
    const expectedEngine = 'v2';

    const undoResponse = await undo(table.id);
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    expect(await waitForViewVisibility(table.id, view.id, true, 300)).toMatchObject({
      id: view.id,
      name: view.name,
      type: view.type,
    });

    const redoResponse = await redo(table.id);
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    expect(await waitForViewVisibility(table.id, view.id, false, 300)).toBeUndefined();
  });

  it.skipIf(!isForceV2)(
    'keeps a self-link edit committed between undo admission and persistence (T8770)',
    async () => {
      const view = (await createView(table.id, { type: ViewType.Grid, name: 'Original scope' }))
        .data;
      const replacement = table.views[0].id;
      const options = { relationship: Relationship.ManyMany, foreignTableId: table.id };
      const field = (
        await createField(table.id, {
          type: FieldType.Link,
          name: 'Scoped self link',
          options: { ...options, filterByViewId: view.id },
        })
      ).data;
      const otherWindow = { headers: { [windowIdHeader]: 'win' + getRandomString(8) } };
      await deleteView(table.id, view.id);
      const prepare = ViewOperationPluginRunner.prototype.prepare;
      const admission = vi
        .spyOn(ViewOperationPluginRunner.prototype, 'prepare')
        .mockImplementation(async function (this: ViewOperationPluginRunner, context) {
          if (
            context.kind === 'create' &&
            context.payload.source === 'snapshotRestore' &&
            context.payload.tableId === table.id
          ) {
            await axios.put(
              `/table/${table.id}/field/${field.id}/convert`,
              {
                type: FieldType.Link,
                options: { ...options, filterByViewId: replacement },
              },
              otherWindow
            );
          }
          return prepare.call(this, context);
        });
      try {
        expect((await undo(table.id)).data.status).toBe('fulfilled');
      } finally {
        admission.mockRestore();
      }
      expect((await getView(table.id, view.id)).data.id).toBe(view.id);
      expect((await getField(table.id, field.id)).data.options).toMatchObject({
        filterByViewId: replacement,
      });
      await axios.put(
        `/table/${table.id}/field/${field.id}/convert`,
        {
          type: FieldType.Link,
          options: { ...options, filterByViewId: view.id },
        },
        otherWindow
      );
      expect((await getField(table.id, field.id)).data.options).toMatchObject({
        filterByViewId: view.id,
      });
    }
  );

  it.skipIf(!isForceV2)(
    'rolls back a multi-owner view undo on field permission denial and retries the entry (T8770)',
    async () => {
      const foreign = await createTable(baseId, { name: 'Second field owner' });
      try {
        const view = (await createView(table.id, { type: ViewType.Grid, name: 'Scoped' })).data;
        const options = {
          relationship: Relationship.ManyMany,
          foreignTableId: table.id,
          filterByViewId: view.id,
        };
        const owners = [table.id, foreign.id];
        const links: { owner: string; id: string }[] = [];
        for (const owner of owners) {
          const field = (
            await createField(owner, { type: FieldType.Link, name: 'Scoped link', options })
          ).data;
          links.push({ owner, id: field.id });
        }
        await deleteView(table.id, view.id);
        const capability = app.get(SymmetricFieldTargetSchemaCapabilityProvider);
        const check = capability.canManageTargetSchema.bind(capability);
        const checked: string[] = [];
        const denySecond = vi
          .spyOn(capability, 'canManageTargetSchema')
          .mockImplementation(async (...args) => {
            const owner = args[0].id().toString();
            checked.push(owner);
            return checked.length === 2 ? ok(false) : check(...args);
          });
        try {
          expect((await undo(table.id)).data.status).toBe('failed');
        } finally {
          denySecond.mockRestore();
        }
        expect(checked.sort()).toEqual([...owners].sort());
        expect((await getViewList(table.id)).data.some((current) => current.id === view.id)).toBe(
          false
        );
        for (const link of links) {
          expect((await getField(link.owner, link.id)).data.options).toMatchObject({
            filterByViewId: null,
          });
        }
        expect((await undo(table.id)).data.status).toBe('fulfilled');
        for (const link of links) {
          expect((await getField(link.owner, link.id)).data.options).toMatchObject({
            filterByViewId: view.id,
          });
        }
      } finally {
        await permanentDeleteTable(baseId, foreign.id);
      }
    }
  );

  it.skipIf(!isForceV2)(
    'restores the view-scoped link candidates after undoing view deletion (T8770)',
    async () => {
      const target = await createTable(baseId, {
        name: 'Candidate records',
        fields: [{ name: 'Title', type: FieldType.SingleLineText, isPrimary: true }],
        records: [{ fields: { Title: 'Included' } }, { fields: { Title: 'Excluded' } }],
      });
      try {
        const view = (await createView(target.id, { type: ViewType.Grid, name: 'Included only' }))
          .data;
        await updateViewFilter(target.id, view.id, {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: target.fields[0].id, operator: 'is', value: 'Included' }],
          },
        });
        const options = { relationship: Relationship.ManyMany, foreignTableId: target.id };
        const scoped = (
          await createField(table.id, {
            name: 'Scoped',
            type: FieldType.Link,
            options: { ...options, filterByViewId: view.id },
          })
        ).data;
        const control = (
          await createField(table.id, { name: 'Unrestricted', type: FieldType.Link, options })
        ).data;
        const self = (
          await createField(target.id, {
            name: 'Scoped self link',
            type: FieldType.Link,
            options: { ...options, filterByViewId: view.id },
          })
        ).data;
        const candidates = async (fieldId: string) =>
          (await getRecords(target.id, { filterLinkCellCandidate: fieldId })).data.records
            .map((r) => r.id)
            .sort();
        const scope = async () =>
          ((await getField(table.id, scoped.id)).data.options as ILinkFieldOptions).filterByViewId;
        const all = target.records.map((r) => r.id).sort();
        const included = [target.records[0].id];
        expect(await candidates(scoped.id)).toEqual(included);
        expect(await candidates(control.id)).toEqual(all);

        await deleteView(target.id, view.id);
        expect(await scope()).toBeNull();
        expect(await candidates(scoped.id)).toEqual(all);
        expect((await undo(target.id)).data.status).toBe('fulfilled');
        expect((await getView(target.id, view.id)).data.id).toBe(view.id);
        expect(await scope()).toBe(view.id);
        expect(await candidates(scoped.id)).toEqual(included);
        expect((await getField(target.id, self.id)).data.options).toMatchObject({
          filterByViewId: view.id,
        });
        expect(await candidates(self.id)).toEqual(included);
        expect(await candidates(control.id)).toEqual(all);
        const otherWindow = { headers: { [windowIdHeader]: 'win' + getRandomString(8) } };
        const later = (
          await axios.post<IFieldVo>(
            `/table/${table.id}/field`,
            {
              name: 'Scoped in another window',
              type: FieldType.Link,
              options: { ...options, filterByViewId: view.id },
            },
            otherWindow
          )
        ).data;
        expect((await redo(target.id)).data.status).toBe('fulfilled');
        expect(await scope()).toBeNull();
        expect(await candidates(scoped.id)).toEqual(all);
        expect(await candidates(later.id)).toEqual(all);
        const other = (
          await axios.post<{ id: string }>(
            `/table/${target.id}/view`,
            {
              type: ViewType.Grid,
              name: 'Replacement scope',
            },
            otherWindow
          )
        ).data;
        await axios.put(
          `/table/${table.id}/field/${scoped.id}/convert`,
          {
            type: FieldType.Link,
            options: { ...options, filterByViewId: other.id },
          },
          otherWindow
        );
        expect((await undo(target.id)).data.status).toBe('fulfilled');
        expect(await scope()).toBe(other.id);
        expect((await getField(table.id, later.id)).data.options).toMatchObject({
          filterByViewId: view.id,
        });
        expect(await candidates(later.id)).toEqual(included);
        expect(await candidates(self.id)).toEqual(included);
        expect(await candidates(control.id)).toEqual(all);
      } finally {
        await permanentDeleteTable(baseId, target.id);
      }
    }
  );

  it.skipIf(!isForceV2)(
    'should never revive a revoked share credential through delete snapshot replay',
    async () => {
      const view = (
        await createView(table.id, {
          type: ViewType.Grid,
          name: 'Shared delete replay',
        })
      ).data;
      const enabled = await enableShareView({ tableId: table.id, viewId: view.id });
      const revokedShareId = enabled.data.shareId;

      expect(enabled.headers[X_TEABLE_V2_HEADER]).toBe('true');
      await expect(getShareView(revokedShareId)).resolves.toBeDefined();

      const deleted = await deleteView(table.id, view.id);
      expect(deleted.headers[X_TEABLE_V2_HEADER]).toBe('true');
      await expect(getShareView(revokedShareId)).rejects.toThrow();

      const firstUndo = await undo(table.id);
      expect(firstUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      const firstRestore = (await getView(table.id, view.id)).data;
      expect(firstRestore.enableShare).not.toBe(true);
      expect(firstRestore.shareId).toBeUndefined();
      await expect(getShareView(revokedShareId)).rejects.toThrow();

      // Restored snapshots are deliberately unshared, so refresh cannot rotate
      // the revoked credential and must leave the delete redo entry intact.
      await expect(refreshViewShareId(table.id, view.id)).rejects.toThrow();

      const redoDelete = await redo(table.id);
      expect(redoDelete.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      expect(await waitForViewVisibility(table.id, view.id, false, 300)).toBeUndefined();

      const secondUndo = await undo(table.id);
      expect(secondUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      const secondRestore = (await getView(table.id, view.id)).data;
      expect(secondRestore.enableShare).not.toBe(true);
      expect(secondRestore.shareId).toBeUndefined();
      await expect(getShareView(revokedShareId)).rejects.toThrow();
    }
  );

  it('should undo / redo update view property', async () => {
    // name
    const view = table.views[0];
    await awaitWithEvent(() => updateViewName(table.id, view.id, { name: 'newName' }));
    const renameEngine = 'v2';

    const renameUndo = await undo(table.id);
    expect(renameUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(renameEngine);

    expect((await getView(table.id, view.id)).data.name).toEqual(view.name);

    const renameRedo = await redo(table.id);
    expect(renameRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(renameEngine);

    expect((await getView(table.id, view.id)).data.name).toEqual('newName');

    // description
    await awaitWithEvent(() =>
      updateViewDescription(table.id, view.id, { description: 'newName' })
    );
    const descriptionEngine = 'v2';

    const descriptionUndo = await undo(table.id);
    expect(descriptionUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(descriptionEngine);

    expect((await getView(table.id, view.id)).data.description).toEqual(view.description);

    const descriptionRedo = await redo(table.id);
    expect(descriptionRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(descriptionEngine);

    expect((await getView(table.id, view.id)).data.description).toEqual('newName');

    // filter
    await awaitWithEvent(() =>
      updateViewFilter(table.id, view.id, {
        filter: {
          filterSet: [
            {
              fieldId: table.fields![0].id,
              value: 'text',
              operator: 'is',
            },
          ],
          conjunction: 'and',
        },
      })
    );
    const filterEngine = 'v2';

    const filterUndo = await undo(table.id);
    expect(filterUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(filterEngine);

    expect((await getView(table.id, view.id)).data.filter).toEqual(view.filter);

    const filterRedo = await redo(table.id);
    expect(filterRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(filterEngine);

    expect((await getView(table.id, view.id)).data.filter).toEqual({
      filterSet: [
        {
          fieldId: table.fields![0].id,
          value: 'text',
          operator: 'is',
        },
      ],
      conjunction: 'and',
    });

    // sort
    const sort = {
      sortObjs: [{ fieldId: table.fields![0].id, order: SortFunc.Desc }],
      manualSort: false,
    };
    await awaitWithEvent(() => updateViewSort(table.id, view.id, { sort }));
    const sortEngine = 'v2';

    const sortUndo = await undo(table.id);
    expect(sortUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(sortEngine);
    expect((await getView(table.id, view.id)).data.sort).toEqual(view.sort);

    const sortRedo = await redo(table.id);
    expect(sortRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(sortEngine);
    expect((await getView(table.id, view.id)).data.sort).toEqual(sort);

    // group
    const group = [{ fieldId: table.fields![0].id, order: SortFunc.Asc }];
    await awaitWithEvent(() => updateViewGroup(table.id, view.id, { group }));
    const groupEngine = 'v2';

    const groupUndo = await undo(table.id);
    expect(groupUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(groupEngine);
    expect((await getView(table.id, view.id)).data.group).toEqual(view.group);

    const groupRedo = await redo(table.id);
    expect(groupRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(groupEngine);
    expect((await getView(table.id, view.id)).data.group).toEqual(group);

    // options
    const options = { rowHeight: 'tall' as const, fieldNameDisplayLines: 2 };
    await awaitWithEvent(() => updateViewOptions(table.id, view.id, { options }));
    const optionsEngine = 'v2';

    const optionsUndo = await undo(table.id);
    expect(optionsUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(optionsEngine);
    expect((await getView(table.id, view.id)).data.options).toEqual(view.options);

    const optionsRedo = await redo(table.id);
    expect(optionsRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(optionsEngine);
    expect((await getView(table.id, view.id)).data.options).toEqual(options);
  });

  // v1 share-meta updates never registered an undo operation (no window id on
  // that path), so this half of the contract only exists on the v2 engine.
  it.skipIf(!isForceV2)(
    'should undo / redo view share metadata through the v2 engine',
    async () => {
      const view = table.views[0];
      const shareMeta = { allowCopy: true, submit: { requireLogin: true } };
      const shareMetaResponse = await updateViewShareMeta(table.id, view.id, shareMeta);
      expect(shareMetaResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

      const shareMetaUndo = await undo(table.id);
      expect(shareMetaUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      const afterUndo = (await getView(table.id, view.id)).data;
      expect(afterUndo.shareMeta).toEqual(view.shareMeta);
      expect(afterUndo.shareId).toBe(view.shareId);
      expect(afterUndo.enableShare).toBe(view.enableShare);

      const shareMetaRedo = await redo(table.id);
      expect(shareMetaRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
      const afterRedo = (await getView(table.id, view.id)).data;
      expect(afterRedo.shareMeta).toEqual(shareMeta);
      expect(afterRedo.shareId).toBe(view.shareId);
      expect(afterRedo.enableShare).toBe(view.enableShare);
    }
  );

  describe.skipIf(!isForceV2)('share configuration replay keeps the current lifecycle', () => {
    it.each(['active', 'disabled'] as const)(
      'roundtrips configuration on a %s link',
      async (state) => {
        const viewId = table.views[0].id;
        await enableShareView({ tableId: table.id, viewId });
        if (state === 'disabled') await disableShareView({ tableId: table.id, viewId });
        const before = (await getView(table.id, viewId)).data;
        const shareMeta = { ...before.shareMeta, allowCopy: false, includeRecords: false };
        const updated = await updateViewShareMeta(table.id, viewId, shareMeta);
        expect(updated.headers[X_TEABLE_V2_HEADER]).toBe('true');

        const undone = await undo(table.id);
        expect(undone.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
        const afterUndo = (await getView(table.id, viewId)).data;
        expect(afterUndo.shareMeta).toEqual(before.shareMeta);
        expect(afterUndo.shareId).toBe(before.shareId);
        expect(afterUndo.enableShare).toBe(before.enableShare);

        const redone = await redo(table.id);
        expect(redone.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
        const afterRedo = (await getView(table.id, viewId)).data;
        expect(afterRedo.shareMeta).toEqual(shareMeta);
        expect(afterRedo.shareId).toBe(before.shareId);
        expect(afterRedo.enableShare).toBe(before.enableShare);
        if (state === 'disabled') {
          await expect(getShareView(before.shareId!)).rejects.toThrow();
        }
      }
    );
  });

  // v1 manual sort never registered an undo operation, so this half of the
  // contract only exists on the v2 engine.
  it.skipIf(!isForceV2)('should undo / redo view manual sort through the v2 engine', async () => {
    const view = table.views[0];
    const sort = {
      sortObjs: [{ fieldId: table.fields![0].id, order: SortFunc.Desc }],
      manualSort: false,
    };
    await updateViewSort(table.id, view.id, { sort });

    const manualSortResponse = await manualSortView(table.id, view.id, {
      sortObjs: [{ fieldId: table.fields![0].id, order: SortFunc.Asc }],
    });
    expect(manualSortResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

    const manualSortUndo = await undo(table.id);
    expect(manualSortUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect((await getView(table.id, view.id)).data.sort).toEqual(sort);

    const manualSortRedo = await redo(table.id);
    expect(manualSortRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect((await getView(table.id, view.id)).data.sort).toEqual({
      sortObjs: [{ fieldId: table.fields![0].id, order: SortFunc.Asc }],
      manualSort: true,
    });
  });

  it('should undo / redo v2 View share lifecycle without restoring revoked credentials', async () => {
    // This case asserts the v2 share lifecycle chain end to end; pin the env so
    // the default CI lane cannot route it to v1.
    const previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    onTestFinished(() => {
      if (previousForceV2All == null) delete process.env.FORCE_V2_ALL;
      else process.env.FORCE_V2_ALL = previousForceV2All;
    });
    const view = table.views[0];
    const enableResponse = await enableShareView({ tableId: table.id, viewId: view.id });
    const firstShareId = enableResponse.data.shareId;
    expect(enableResponse.headers[X_TEABLE_V2_HEADER]).toBe('true');

    const enableUndo = await undo(table.id);
    expect(enableUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    const afterEnableUndo = (await getView(table.id, view.id)).data;
    expect(afterEnableUndo.enableShare).not.toBe(true);
    expect(afterEnableUndo.shareId).toBe(firstShareId);
    await expect(getShareView(firstShareId)).rejects.toThrow();

    const enableRedo = await redo(table.id);
    expect(enableRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    const afterEnableRedo = (await getView(table.id, view.id)).data;
    expect(afterEnableRedo.enableShare).toBe(true);
    expect(afterEnableRedo.shareId).not.toBe(firstShareId);
    await expect(getShareView(firstShareId)).rejects.toThrow();

    const disabledShareId = afterEnableRedo.shareId!;
    await disableShareView({ tableId: table.id, viewId: view.id });
    await expect(getShareView(disabledShareId)).rejects.toThrow();

    const disableUndo = await undo(table.id);
    expect(disableUndo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    const afterDisableUndo = (await getView(table.id, view.id)).data;
    expect(afterDisableUndo.enableShare).toBe(true);
    expect(afterDisableUndo.shareId).not.toBe(disabledShareId);
    await expect(getShareView(disabledShareId)).rejects.toThrow();

    const disableRedo = await redo(table.id);
    expect(disableRedo.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
    expect((await getView(table.id, view.id)).data.enableShare).not.toBe(true);
  });

  it('should undo / redo update view column meta', async () => {
    const view = table.views[0];
    await awaitWithEvent(() =>
      updateViewColumnMeta(table.id, view.id, [
        {
          fieldId: table.fields[1].id,
          columnMeta: {
            order: 10,
          },
        },
      ])
    );
    const expectedEngine = 'v2';

    const fields = (await getFields(table.id, { viewId: view.id })).data;

    expect(fields[2].id).toEqual(table.fields[1].id);

    const undoResponse = await undo(table.id);
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const fieldsAfterUndo = (await getFields(table.id, { viewId: view.id })).data;

    expect(fieldsAfterUndo[1].id).toEqual(table.fields[1].id);

    const redoResponse = await redo(table.id);
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const fieldsAfterRedo = (await getFields(table.id, { viewId: view.id })).data;

    expect(fieldsAfterRedo[2].id).toEqual(table.fields[1].id);
  });

  it('should undo / redo update view order', async () => {
    const view = table.views[0];
    const view1 = (
      await createView(table.id, {
        type: ViewType.Grid,
        name: 'view1',
      })
    ).data;

    await updateViewOrder(table.id, view.id, {
      anchorId: view1.id,
      position: 'after',
    });
    const expectedEngine = 'v2';

    const undoResponse = await undo(table.id);
    expect(undoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const viewsAfterUndo = (await getViewList(table.id)).data;
    expect(viewsAfterUndo[0].id).equal(view.id);

    const redoResponse = await redo(table.id);
    expect(redoResponse.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);

    const viewsAfterRedo = (await getViewList(table.id)).data;
    expect(viewsAfterRedo[1].id).equal(view.id);
  });

  describe('modify field constraint', () => {
    it('should undo modify field constraint', async () => {
      await awaitWithEvent(() =>
        convertField(table.id, table.fields[0].id, {
          ...table.fields[0],
          unique: true,
        })
      );

      await expect(
        updateRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              id: table.records[0].id,
              fields: { [table.fields[0].id]: 'A' },
            },
            {
              id: table.records[1].id,
              fields: { [table.fields[0].id]: 'A' },
            },
          ],
        })
      ).rejects.toThrowError();

      await undo(table.id);

      await updateRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [
          {
            id: table.records[0].id,
            fields: { [table.fields[0].id]: 'A' },
          },
          {
            id: table.records[1].id,
            fields: { [table.fields[0].id]: 'A' },
          },
        ],
      });
    });

    it('should redo modify field constraint', async () => {
      await awaitWithEvent(() =>
        convertField(table.id, table.fields[0].id, {
          ...table.fields[0],
          unique: true,
        })
      );

      await undo(table.id);
      await redo(table.id);

      await expect(
        updateRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [
            {
              id: table.records[0].id,
              fields: { [table.fields[0].id]: 'A' },
            },
            {
              id: table.records[1].id,
              fields: { [table.fields[0].id]: 'A' },
            },
          ],
        })
      ).rejects.toThrowError();
    });
  });

  describe('link related', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;
    let table3: ITableFullVo;
    const refField1Ro: IFieldRo = {
      type: FieldType.SingleLineText,
    };

    const refField2Ro: IFieldRo = {
      type: FieldType.Number,
    };

    let refField1: IFieldVo;
    let refField2: IFieldVo;

    beforeEach(async () => {
      table1 = await createTable(baseId, { name: 'table1' });
      table2 = await createTable(baseId, { name: 'table2' });
      table3 = await createTable(baseId, { name: 'table3' });

      refField1 = (await createField(table1.id, refField1Ro)).data;
      refField2 = (await createField(table1.id, refField2Ro)).data;

      await updateRecordByApi(table1.id, table1.records[0].id, refField1.id, 'x');
      await updateRecordByApi(table1.id, table1.records[1].id, refField1.id, 'y');

      await updateRecordByApi(table1.id, table1.records[0].id, refField2.id, 1);
      await updateRecordByApi(table1.id, table1.records[1].id, refField2.id, 2);
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
      await permanentDeleteTable(baseId, table3.id);
    });

    it.each(['single', 'bulk with a stale text column'] as const)(
      'restores the original reciprocal column on undo of a two-way link deletion (%s)',
      async (scenario) => {
        const link = (
          await createField(table1.id, {
            type: FieldType.Link,
            options: { relationship: Relationship.ManyOne, foreignTableId: table2.id },
          })
        ).data;
        const otherId = (link.options as ILinkFieldOptions).symmetricFieldId!;
        const defaultColumn = (await getField(table2.id, otherId)).data.dbFieldName;
        const adjacent =
          scenario === 'single'
            ? undefined
            : (
                await createField(table1.id, {
                  type: FieldType.Link,
                  name: 'Second link',
                  options: { relationship: Relationship.ManyOne, foreignTableId: table2.id },
                })
              ).data;
        await updateField(table2.id, otherId, {
          name: 'Assigned projects',
          dbFieldName: 'assigned_projects',
        });
        const grid = table2.views[0];
        const hidden = (await createView(table2.id, { type: ViewType.Grid, name: 'Hidden links' }))
          .data;
        await updateViewColumnMeta(table2.id, grid.id, [
          { fieldId: otherId, columnMeta: { order: 0.5, width: 217, hidden: false } },
          { fieldId: table2.fields[2].id, columnMeta: { hidden: true } },
        ]);
        const prisma = app.get(PrismaService);
        // A view restored by another window can retain metadata for a deleted column.
        // Fractional neighbours must keep their order when the link is removed.
        const hiddenMeta = (await getView(table2.id, hidden.id)).data.columnMeta;
        await prisma.view.update({
          where: { id: hidden.id },
          data: {
            columnMeta: JSON.stringify({
              ...hiddenMeta,
              [`fld${getRandomString(16)}`]: { order: 0.25 },
              [table2.fields[1].id]: { order: 1 },
              ...(adjacent
                ? {
                    [(adjacent.options as ILinkFieldOptions).symmetricFieldId!]: { order: 1.125 },
                  }
                : {}),
              [otherId]: { order: 1.25, hidden: true, width: 136 },
              [table2.fields[2].id]: { order: 1.5 },
            }),
          },
        });
        await updateRecordByApi(table1.id, table1.records[0].id, link.id, {
          id: table2.records[0].id,
        });
        const columnOrder = async (viewId: string) => {
          const { columnMeta } = (await getView(table2.id, viewId)).data;
          return Object.keys(columnMeta).sort((a, b) => columnMeta[a].order - columnMeta[b].order);
        };
        const before = await columnOrder(grid.id);
        const hiddenBefore = await columnOrder(hidden.id);
        expect(before[1]).toBe(otherId);
        expect(hiddenBefore.at(-2)).toBe(otherId);
        const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
        const physical = table2.dbTableName.split('.').map(quote).join('.');
        if (!adjacent) {
          await deleteField(table1.id, link.id);
        } else {
          // A legacy text column without a live field is invisible to generated-name selection.
          await prisma.$executeRawUnsafe(
            `ALTER TABLE ${physical} ADD COLUMN ${quote(defaultColumn)} text DEFAULT 'legacy'`
          );
          await deleteFields(table1.id, [link.id, adjacent.id]);
        }
        expect(await columnOrder(grid.id)).not.toContain(otherId);
        expect(await columnOrder(hidden.id)).toEqual(table2.fields.map(({ id }) => id));
        expect((await getFields(table1.id)).data.map(({ id }) => id)).not.toContain(link.id);
        const result = await undo(table1.id);
        expect(result.data.status).toBe('fulfilled');
        expect(result.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe('v2');
        expect((await getField(table2.id, otherId)).data).toMatchObject({
          name: 'Assigned projects',
          dbFieldName: 'assigned_projects',
          options: { symmetricFieldId: link.id },
        });
        expect(await columnOrder(grid.id)).toEqual(before);
        expect(await columnOrder(hidden.id)).toEqual(hiddenBefore);
        expect((await getView(table2.id, grid.id)).data.columnMeta[otherId]).toMatchObject({
          width: 217,
          hidden: false,
        });
        expect((await getView(table2.id, hidden.id)).data.columnMeta[otherId]).toMatchObject({
          width: 136,
          hidden: true,
        });
        const record = await getRecord(table1.id, table1.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(record.data.fields[link.id]).toMatchObject({ id: table2.records[0].id });
        const reciprocal = await getRecord(table2.id, table2.records[0].id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(reciprocal.data.fields[otherId]).toMatchObject([{ id: table1.records[0].id }]);
        if (scenario !== 'single') {
          const rows = await prisma.$queryRawUnsafe<{ value: string }[]>(
            `SELECT ${quote(defaultColumn)} AS value FROM ${physical} LIMIT 1`
          );
          expect(rows).toEqual([{ value: 'legacy' }]);
        }
      }
    );

    it('uses the surviving neighbour and preserves sparse reciprocal view metadata', async () => {
      // Avoid the default 'Label' name, which CreateFieldHandler prefers as the link lookupFieldId;
      // deleting the lookup title field before undo would legitimately fail link restoration.
      const previous = (
        await createField(table2.id, {
          type: FieldType.SingleLineText,
          name: 'Previous neighbour',
        })
      ).data;
      const link = (
        await createField(table1.id, {
          type: FieldType.Link,
          options: { relationship: Relationship.ManyOne, foreignTableId: table2.id },
        })
      ).data;
      const otherId = (link.options as ILinkFieldOptions).symmetricFieldId!;
      const gridId = table2.views[0].id;
      await updateViewColumnMeta(table2.id, gridId, [
        { fieldId: previous.id, columnMeta: { order: 0.5 } },
        { fieldId: otherId, columnMeta: { order: 0.75 } },
      ]);
      const sparse = (await createView(table2.id, { type: ViewType.Grid, name: 'Sparse' })).data;
      const [primary, missing, widthOnly] = table2.fields;
      const prisma = app.get(PrismaService);
      await prisma.view.update({
        where: { id: sparse.id },
        data: {
          columnMeta: JSON.stringify({
            [primary.id]: { order: 0 },
            [widthOnly.id]: { width: 149 },
            [otherId]: { order: 1, width: 210 },
          }),
        },
      });
      const before = (await getFields(table2.id, { viewId: gridId })).data.map(({ id }) => id);
      expect(before).toEqual([primary.id, previous.id, otherId, missing.id, widthOnly.id]);
      await deleteField(table1.id, link.id);
      await axios.delete(`/table/${table2.id}/field/${previous.id}`, {
        headers: { [windowIdHeader]: 'win' + getRandomString(8) },
      });
      expect((await undo(table1.id)).data.status).toBe('fulfilled');
      const grid = (await getFields(table2.id, { viewId: gridId })).data;
      expect(grid.map(({ id }) => id)).toEqual(before.filter((id) => id !== previous.id));
      const stored = await prisma.view.findUniqueOrThrow({
        where: { id: sparse.id },
        select: { columnMeta: true },
      });
      const columns = JSON.parse(stored.columnMeta!);
      expect(columns).not.toHaveProperty(missing.id);
      expect(columns[widthOnly.id]).toEqual({ width: 149 });
      expect(columns[otherId]).toMatchObject({ order: 1, width: 210 });
    });

    it('reports a conflict without touching a text column occupying the saved link name', async () => {
      const link = (
        await createField(table1.id, {
          type: FieldType.Link,
          options: { relationship: Relationship.ManyOne, foreignTableId: table2.id },
        })
      ).data;
      const otherId = (link.options as ILinkFieldOptions).symmetricFieldId!;
      await updateField(table2.id, otherId, { dbFieldName: 'assigned_projects' });
      await deleteField(table1.id, link.id);
      const prisma = app.get(PrismaService);
      const physical = table2.dbTableName
        .split('.')
        .map((s) => `"${s.replaceAll('"', '""')}"`)
        .join('.');
      await prisma.$executeRawUnsafe(
        `ALTER TABLE ${physical} ADD COLUMN assigned_projects text DEFAULT 'retained'`
      );
      expect((await undo(table1.id)).data).toMatchObject({
        status: 'failed',
        errorCode: 'field.link_column_conflict',
      });
      expect(
        await prisma.$queryRawUnsafe(`SELECT assigned_projects FROM ${physical} LIMIT 1`)
      ).toEqual([{ assigned_projects: 'retained' }]);
      await prisma.$executeRawUnsafe(`ALTER TABLE ${physical} DROP COLUMN assigned_projects`);
      expect((await undo(table1.id)).data.status).toBe('fulfilled');
      expect((await getField(table2.id, otherId)).data.dbFieldName).toBe('assigned_projects');
    });

    it('should undo / redo delete record with link', async () => {
      const linkFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table2.id,
        },
      };

      const linkField = (await createField(table1.id, linkFieldRo)).data;

      await updateRecordByApi(table1.id, table1.records[0].id, linkField.id, {
        id: table2.records[0].id,
      });

      await deleteRecord(table1.id, table1.records[0].id);

      await undo(table1.id);

      const recordAfterUndo = (
        await getRecord(table1.id, table1.records[0].id, { fieldKeyType: FieldKeyType.Id })
      ).data;
      expect(recordAfterUndo.fields[linkField.id]).toMatchObject({
        id: table2.records[0].id,
      });

      await redo(table1.id);

      const recordsAfterRedo = (
        await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id, viewId: table1.views[0].id })
      ).data;
      expect(recordsAfterRedo.records.length).toEqual(2);
    });

    it('should undo / redo convert link to single line text', async () => {
      const sourceFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table2.id,
        },
      };

      const newFieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
      };

      // set primary key in table2
      await updateRecordByApi(table2.id, table2.records[0].id, table2.fields[0].id, 'B1');

      const sourceLinkField = (await createField(table1.id, sourceFieldRo)).data;

      await updateRecordByApi(table1.id, table1.records[0].id, sourceLinkField.id, {
        id: table2.records[0].id,
      });

      const newLinkField = (
        await awaitWithEvent(() => convertField(table1.id, sourceLinkField.id, newFieldRo))
      ).data;

      await undo(table1.id);

      const newLinkFieldAfterUndo = (await getField(table1.id, newLinkField.id)).data;
      const { meta: _sourceLinkMeta, ...sourceLinkWithoutMeta } = sourceLinkField;
      expect(newLinkFieldAfterUndo).toMatchObject(sourceLinkWithoutMeta);

      // make sure records has been updated
      const recordsAfterUndo = (await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id }))
        .data;
      expect(recordsAfterUndo.records[0].fields[newLinkFieldAfterUndo.id]).toEqual({
        id: table2.records[0].id,
        title: 'B1',
      });

      await redo(table1.id);

      const newLinkFieldAfterRedo = (await getField(table1.id, newLinkField.id)).data;

      const { meta: _newLinkMeta, ...newLinkWithoutMeta } = newLinkField;
      expect(newLinkFieldAfterRedo).toMatchObject(newLinkWithoutMeta);

      // make sure records has been updated
      const recordsAfterRedo = (await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id }))
        .data;
      expect(recordsAfterRedo.records[0].fields[newLinkFieldAfterRedo.id]).toEqual('B1');
    });

    it('should undo / redo convert link when convert link from one table to another', async () => {
      const sourceFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table2.id,
        },
      };

      const newFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table3.id,
        },
      };

      // set primary key in table2
      await updateRecordByApi(table2.id, table2.records[0].id, table2.fields[0].id, 'B1');
      // set primary key in table3
      await updateRecordByApi(table3.id, table3.records[0].id, table3.fields[0].id, 'C1');

      const sourceLinkField = (await createField(table1.id, sourceFieldRo)).data;

      const lookupFieldRo: IFieldRo = {
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          linkFieldId: sourceLinkField.id,
        },
      };
      const sourceLookupField = (await awaitWithEvent(() => createField(table1.id, lookupFieldRo)))
        .data;

      const formulaLinkFieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${sourceLinkField.id}}`,
        },
      };
      const formulaLookupFieldRo: IFieldRo = {
        type: FieldType.Formula,
        options: {
          expression: `{${sourceLookupField.id}}`,
        },
      };

      const sourceFormulaLinkField = (
        await awaitWithEvent(() => createField(table1.id, formulaLinkFieldRo))
      ).data;
      const sourceFormulaLookupField = (
        await awaitWithEvent(() => createField(table1.id, formulaLookupFieldRo))
      ).data;

      await updateRecordByApi(table1.id, table1.records[0].id, sourceLinkField.id, {
        id: table2.records[0].id,
      });

      // make sure records has been updated
      const { records: rs } = (await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id })).data;
      expect(rs[0].fields[sourceLinkField.id]).toEqual({ id: table2.records[0].id, title: 'B1' });
      expect(rs[0].fields[sourceLookupField.id]).toEqual('B1');
      expect(rs[0].fields[sourceFormulaLinkField.id]).toEqual('B1');
      expect(rs[0].fields[sourceFormulaLookupField.id]).toEqual('B1');

      const newLinkField = (
        await awaitWithEvent(() => convertField(table1.id, sourceLinkField.id, newFieldRo))
      ).data;

      const { meta: _sourceLinkMeta2, ...sourceLinkWithoutMeta } = sourceLinkField;
      const { meta: _newLinkMeta2, ...newLinkWithoutMeta } = newLinkField;

      await undo(table1.id);

      const newLinkFieldAfterUndo = (await getField(table1.id, newLinkField.id)).data;

      expect(newLinkFieldAfterUndo).toMatchObject(sourceLinkWithoutMeta);
      const targetLookupFieldAfterUndo = (await getField(table1.id, sourceLookupField.id)).data;
      expect(targetLookupFieldAfterUndo.hasError).toBeUndefined();

      await redo(table1.id);

      const newLinkFieldAfterRedo = (await getField(table1.id, newLinkField.id)).data;

      expect(newLinkFieldAfterRedo).toMatchObject(newLinkWithoutMeta);

      await updateRecordByApi(table1.id, table1.records[0].id, newLinkFieldAfterRedo.id, {
        id: table3.records[0].id,
      });

      const targetLookupField = (await getField(table1.id, sourceLookupField.id)).data;
      const targetFormulaLinkField = (await getField(table1.id, sourceFormulaLinkField.id)).data;
      const targetFormulaLookupField = (await getField(table1.id, sourceFormulaLookupField.id))
        .data;

      expect(targetLookupField.hasError).toBeTruthy();
      expect(targetFormulaLinkField.hasError).toBeUndefined();
      expect(targetFormulaLookupField.hasError).toBeUndefined();

      // make sure records has been updated
      const { records } = (await getRecords(table1.id, { fieldKeyType: FieldKeyType.Id })).data;
      expect(records[0].fields[newLinkFieldAfterRedo.id]).toEqual({
        id: table3.records[0].id,
        title: 'C1',
      });
      // Lookup becomes errored after link converted to another table;
      // in base-table query path (no view cache), it resolves to undefined
      expect(records[0].fields[targetLookupField.id]).toBeUndefined();
      // Formula on link should still resolve with the new link
      expect(records[0].fields[targetFormulaLinkField.id]).toEqual('C1');
      // Formula on lookup should also be undefined when lookup is errored
      expect(records[0].fields[targetFormulaLookupField.id]).toBeUndefined();
    });

    it('should undo / redo convert two-way to one-way link', async () => {
      const sourceFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
        },
      };

      const newFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: true,
        },
      };

      const sourceField = (await createField(table1.id, sourceFieldRo)).data;

      await convertField(table1.id, sourceField.id, newFieldRo);

      await undo(table1.id);

      const fieldAfterUndo = (await getField(table1.id, sourceField.id)).data;

      expect(fieldAfterUndo).toMatchObject({
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Json,
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          isOneWay: false,
        },
      });

      await redo(table1.id);

      const fieldAfterRedo = (await getField(table1.id, sourceField.id)).data;

      expect(fieldAfterRedo).toMatchObject({
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Json,
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          isOneWay: true,
        },
      });

      const symmetricFieldId = (fieldAfterRedo.options as ILinkFieldOptions).symmetricFieldId;
      expect(symmetricFieldId).toBeUndefined();
    });

    // Skip for now since it's flaky
    it.skip('should undo / redo convert one-way link to two-way link', async () => {
      const sourceFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: true,
        },
      };

      const newFieldRo: IFieldRo = {
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          isOneWay: false,
        },
      };

      // set primary key in table2
      await updateRecordByApi(table2.id, table2.records[0].id, table2.fields[0].id, 'x');
      await updateRecordByApi(table2.id, table2.records[1].id, table2.fields[0].id, 'y');
      await updateRecordByApi(table2.id, table2.records[2].id, table2.fields[0].id, 'zzz');

      const sourceField = (await createField(table1.id, sourceFieldRo)).data;
      await updateRecordByApi(table1.id, table1.records[0].id, sourceField.id, [
        { id: table2.records[0].id },
        { id: table2.records[1].id },
      ]);

      await createField(table1.id, {
        type: FieldType.SingleLineText,
        isLookup: true,
        lookupOptions: {
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          linkFieldId: sourceField.id,
        },
      });
      await createField(table1.id, {
        type: FieldType.Rollup,
        options: {
          expression: `count({values})`,
          formatting: {
            precision: 2,
            type: 'decimal',
          },
        } as IRollupFieldOptions,
        lookupOptions: {
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          linkFieldId: sourceField.id,
        },
      });

      await convertField(table1.id, sourceField.id, newFieldRo);

      await undo(table1.id);
      const fieldAfterUndo = (await getField(table1.id, sourceField.id)).data;

      expect(fieldAfterUndo).toMatchObject({
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Json,
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          isOneWay: true,
        },
      });

      // perform redo
      await redo(table1.id);
      const fieldAfterRedo = (await getField(table1.id, sourceField.id)).data;

      expect(fieldAfterRedo).toMatchObject({
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Json,
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
          lookupFieldId: table2.fields[0].id,
          isOneWay: false,
        },
      });

      const symmetricFieldId = (fieldAfterRedo.options as ILinkFieldOptions).symmetricFieldId;
      expect(symmetricFieldId).toBeDefined();

      const symmetricField = (await getField(table2.id, symmetricFieldId as string)).data;

      expect(symmetricField).toMatchObject({
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Json,
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table1.id,
          lookupFieldId: table1.fields[0].id,
        },
      });

      const { records } = (await getRecords(table2.id, { fieldKeyType: FieldKeyType.Id })).data;
      expect(records[0].fields[symmetricField.id]).toMatchObject({ id: table1.records[0].id });
      expect(records[1].fields[symmetricField.id]).toMatchObject({ id: table1.records[0].id });
    });
  });

  // GHSA-v4g3-8wc4-7m74: the undo/redo routes only need table|read, but a
  // replay writes whatever the entry carries. A collaborator downgraded after
  // the original write must not be able to re-apply it through their stack.
  describe('permission gate', () => {
    const editorEmail = 'undo-redo-editor@example.com';
    const editorWindowId = 'win' + getRandomString(8);
    let editorAxios: AxiosInstance;
    let editorId: string;

    const setEditorRole = (role: Role) =>
      updateBaseCollaborator({
        baseId,
        updateBaseCollaborateRo: { principalId: editorId, principalType: PrincipalType.User, role },
      });
    const editorUndo = () =>
      editorAxios.post<IUndoVo>(urlBuilder(OPERATION_UNDO, { tableId: table.id }), undefined, {
        headers: { [windowIdHeader]: editorWindowId },
      });
    const hasRecord = async (recordId: string) => {
      const { records } = (await getRecords(table.id, { fieldKeyType: FieldKeyType.Id })).data;
      return records.some((record) => record.id === recordId);
    };

    beforeAll(async () => {
      editorAxios = await createNewUserAxios({ email: editorEmail, password: '12345678' });
      editorId = (await editorAxios.get<IUserMeVo>(USER_ME)).data.id;
      // Tolerate a collaborator left behind by an aborted run; the role reset
      // below puts them where this suite expects them anyway.
      await getError(() =>
        emailBaseInvitation({
          baseId,
          emailBaseInvitationRo: { emails: [editorEmail], role: Role.Editor },
        })
      );
      await setEditorRole(Role.Editor);
    });

    afterAll(async () => {
      await deleteBaseCollaborator({
        baseId,
        deleteBaseCollaboratorRo: { principalId: editorId, principalType: PrincipalType.User },
      });
    });

    it('refuses to replay a delete after the caller became a viewer, without consuming the entry', async () => {
      const recordId = table.records[0].id;
      await awaitWithEvent(() =>
        editorAxios.delete(urlBuilder(DELETE_RECORD_URL, { tableId: table.id, recordId }), {
          headers: { [windowIdHeader]: editorWindowId },
        })
      );
      const expectedEngine = 'v2';
      expect(await hasRecord(recordId)).toBe(false);

      await setEditorRole(Role.Viewer);

      const refused = await getError(editorUndo);
      expect(refused?.status).toBe(403);
      expect(await hasRecord(recordId)).toBe(false);

      // Back to editor: the refused entry is still on top of the stack.
      await setEditorRole(Role.Editor);

      const undoRes = await editorUndo();
      expect(undoRes.headers[X_TEABLE_UNDO_REDO_ENGINE_HEADER]).toBe(expectedEngine);
      expect(undoRes.data).toMatchObject({ status: 'fulfilled' });
      expect(await hasRecord(recordId)).toBe(true);
    });
  });
});
