/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable sonarjs/cognitive-complexity */
import type { INestApplication } from '@nestjs/common';
import {
  Colors,
  FieldKeyType,
  FieldType,
  Me,
  MultiNumberDisplayType,
  Relationship,
  Role,
  SortFunc,
  defaultNumberFormatting,
} from '@teable/core';
import type { IFieldRo, IFieldVo, ISelectFieldOptions, IUserCellValue } from '@teable/core';
import type {
  IRecordsVo,
  IGetRecordsRo,
  IPasteByIdVo,
  IPasteRo,
  IPasteSelectionStreamDoneEvent,
  IPasteVo,
  ITableFullVo,
  IUserMeVo,
} from '@teable/openapi';
import {
  RangeType,
  IdReturnType,
  CLEAR_URL,
  CLEAR_BY_ID_URL,
  CLEAR_BY_ID_STREAM_URL,
  CLEAR_STREAM_URL,
  DELETE_BY_ID_URL,
  DELETE_BY_ID_STREAM_URL,
  DELETE_STREAM_URL,
  DUPLICATE_STREAM_URL,
  DELETE_URL,
  GET_FIELD_LIST,
  GET_RECORDS_URL,
  PASTE_URL,
  PASTE_BY_ID_URL,
  PASTE_BY_ID_STREAM_URL,
  PASTE_STREAM_URL,
  TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER,
  X_CANARY_HEADER,
  axios,
  getIdsFromRanges as apiGetIdsFromRanges,
  copy as apiCopy,
  paste as apiPaste,
  getFields,
  getView,
  deleteSelection,
  clear,
  updateRecordOrders,
  updateViewColumnMeta,
  updateViewFilter,
  updateViewGroup,
  updateViewSort,
  USER_ME,
  UPDATE_USER_NAME,
  createSpace,
  createBase,
  emailSpaceInvitation,
  getRecords,
  temporaryPaste,
  urlBuilder,
} from '@teable/openapi';
import { type IUndoRedoStore, v2CoreTokens } from '@teable/v2-core';
import { RecordOpenApiV2Service } from '../src/features/record/open-api/record-open-api-v2.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  permanentDeleteBase,
  createField,
  getRecord,
  initApp,
  createTable,
  createRecords,
  convertField,
  permanentDeleteTable,
  permanentDeleteSpace,
  updateRecordByApi,
  updateField,
} from './utils/init-app';

describe('OpenAPI SelectionController (e2e)', () => {
  let app: INestApplication;
  let table: ITableFullVo;
  let cookie: string;
  const baseId = globalThis.testConfig.baseId;
  const isForceV2 = process.env.FORCE_V2_ALL === 'true';

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    cookie = appCtx.cookie;
  });

  beforeEach(async () => {
    table = await createTable(baseId, { name: 'table1' });
  });

  afterEach(async () => {
    await permanentDeleteTable(baseId, table.id);
  });

  afterAll(async () => {
    await app.close();
  });

  const pasteWithCanary = async (tableId: string, pasteRo: IPasteRo, useV2: boolean) => {
    return axios.patch<IPasteVo>(
      urlBuilder(PASTE_URL, {
        tableId,
      }),
      pasteRo,
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const getRecordsWithCanary = async (
    tableId: string,
    query: Parameters<typeof getRecords>[1],
    useV2: boolean
  ) => {
    return axios.get<IRecordsVo>(
      urlBuilder(GET_RECORDS_URL, {
        tableId,
      }),
      {
        params: query,
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const clearWithCanary = async (
    tableId: string,
    clearRo: Parameters<typeof clear>[1],
    useV2: boolean
  ) => {
    return axios.patch<null>(
      urlBuilder(CLEAR_URL, {
        tableId,
      }),
      clearRo,
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const deleteWithCanary = async (
    tableId: string,
    deleteRo: Parameters<typeof deleteSelection>[1],
    useV2: boolean
  ) => {
    return axios.delete<{ ids: string[] }>(
      urlBuilder(DELETE_URL, {
        tableId,
      }),
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
        params: {
          ...deleteRo,
          filter: JSON.stringify(deleteRo.filter),
          orderBy: JSON.stringify(deleteRo.orderBy),
          groupBy: JSON.stringify(deleteRo.groupBy),
          ranges: JSON.stringify(deleteRo.ranges),
          collapsedGroupIds: JSON.stringify(deleteRo.collapsedGroupIds),
        },
      }
    );
  };

  const pasteByIdWithCanary = async (tableId: string, pasteRo: unknown, useV2: boolean) => {
    return axios.patch<IPasteByIdVo>(
      urlBuilder(PASTE_BY_ID_URL, {
        tableId,
      }),
      pasteRo,
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const clearByIdWithCanary = async (tableId: string, clearRo: unknown, useV2: boolean) => {
    return axios.patch<null>(
      urlBuilder(CLEAR_BY_ID_URL, {
        tableId,
      }),
      clearRo,
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const deleteByIdWithCanary = async (tableId: string, deleteRo: unknown, useV2: boolean) => {
    return axios.post<{ ids: string[] }>(
      urlBuilder(DELETE_BY_ID_URL, {
        tableId,
      }),
      deleteRo,
      {
        headers: {
          [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        },
      }
    );
  };

  const deleteStreamWithCanary = async (
    tableId: string,
    rangesRo: {
      viewId: string;
      type: RangeType;
      ranges: Array<[number, number]>;
    },
    useV2: boolean,
    windowId?: string
  ) => {
    const streamUrl = axios.getUri({
      baseURL: axios.defaults.baseURL,
      url: urlBuilder(DELETE_STREAM_URL, {
        tableId,
      }),
      params: {
        viewId: rangesRo.viewId,
        type: rangesRo.type,
        ranges: JSON.stringify(rangesRo.ranges),
      },
    });

    const response = await fetch(streamUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Cookie: cookie,
        [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
        ...(windowId ? { 'X-Window-Id': windowId } : {}),
      },
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const progressEvents: Array<{ phase: string; deletedCount: number; totalCount: number }> = [];
    let doneEvent:
      | { id: 'done'; data: { deletedRecordIds: string[] }; deletedCount: number }
      | undefined;
    const errorEvents: Array<{
      id: 'error';
      message: string;
      batchIndex: number;
      phase: string;
      recordIds: string[];
    }> = [];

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
        const event = JSON.parse(jsonStr) as {
          id: string;
          phase?: string;
          deletedCount?: number;
          totalCount?: number;
          message?: string;
          batchIndex?: number;
          recordIds?: string[];
          data?: { deletedRecordIds: string[] };
        };

        if (event.id === 'progress') {
          progressEvents.push({
            phase: event.phase ?? 'preparing',
            deletedCount: event.deletedCount ?? 0,
            totalCount: event.totalCount ?? 0,
          });
        }

        if (event.id === 'done') {
          doneEvent = event as typeof doneEvent;
        }

        if (event.id === 'error') {
          errorEvents.push({
            id: 'error',
            message: event.message ?? '',
            batchIndex: event.batchIndex ?? -1,
            phase: event.phase ?? 'deleting',
            recordIds: event.recordIds ?? [],
          });
        }
      }
    }

    return {
      headers: {
        contentType: response.headers.get('content-type'),
        xAccelBuffering: response.headers.get('x-accel-buffering'),
        xTeableV2: response.headers.get('x-teable-v2'),
        xTeableV2Reason: response.headers.get('x-teable-v2-reason'),
        xTeableV2Feature: response.headers.get('x-teable-v2-feature'),
        link: response.headers.get('link'),
        traceparent: response.headers.get('traceparent'),
      },
      progressEvents,
      doneEvent,
      errorEvents,
    };
  };

  const duplicateStreamWithCanary = async (
    tableId: string,
    rangesRo: {
      viewId: string;
      type: RangeType;
      ranges: Array<[number, number]>;
    },
    useV2: boolean
  ) => {
    const streamUrl = axios.getUri({
      baseURL: axios.defaults.baseURL,
      url: urlBuilder(DUPLICATE_STREAM_URL, {
        tableId,
      }),
      params: {
        viewId: rangesRo.viewId,
        type: rangesRo.type,
        ranges: JSON.stringify(rangesRo.ranges),
      },
    });

    const response = await fetch(streamUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Cookie: cookie,
        [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
      },
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const progressEvents: Array<{ phase: string; duplicatedCount: number; totalCount: number }> =
      [];
    let doneEvent:
      | { id: 'done'; data: { duplicatedRecordIds: string[] }; duplicatedCount: number }
      | undefined;
    const errorEvents: Array<{
      id: 'error';
      message: string;
      batchIndex: number;
      phase: string;
      recordIds: string[];
    }> = [];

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
        const event = JSON.parse(jsonStr) as {
          id: string;
          phase?: string;
          duplicatedCount?: number;
          totalCount?: number;
          message?: string;
          batchIndex?: number;
          recordIds?: string[];
          data?: { duplicatedRecordIds: string[] };
        };

        if (event.id === 'progress') {
          progressEvents.push({
            phase: event.phase ?? 'preparing',
            duplicatedCount: event.duplicatedCount ?? 0,
            totalCount: event.totalCount ?? 0,
          });
        }

        if (event.id === 'done') {
          doneEvent = event as typeof doneEvent;
        }

        if (event.id === 'error') {
          errorEvents.push({
            id: 'error',
            message: event.message ?? '',
            batchIndex: event.batchIndex ?? -1,
            phase: event.phase ?? 'duplicating',
            recordIds: event.recordIds ?? [],
          });
        }
      }
    }

    return {
      progressEvents,
      doneEvent,
      errorEvents,
    };
  };

  const clearStreamWithCanary = async (
    tableId: string,
    rangesRo: {
      viewId: string;
      type: RangeType;
      ranges: Array<[number, number]>;
    },
    useV2: boolean
  ) => {
    const streamUrl = axios.getUri({
      baseURL: axios.defaults.baseURL,
      url: urlBuilder(CLEAR_STREAM_URL, {
        tableId,
      }),
    });

    const response = await fetch(streamUrl, {
      method: 'PATCH',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Cookie: cookie,
        [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
      },
      body: JSON.stringify(rangesRo),
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const progressEvents: Array<{
      phase: string;
      processedCount: number;
      clearedCount: number;
      totalCount: number;
    }> = [];
    let doneEvent:
      | {
          id: 'done';
          processedCount: number;
          clearedCount: number;
          data: { clearedRecordIds: string[] };
        }
      | undefined;
    const errorEvents: Array<{
      id: 'error';
      message: string;
      batchIndex: number;
      phase: string;
      recordIds: string[];
    }> = [];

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
        const event = JSON.parse(jsonStr) as {
          id: string;
          phase?: string;
          processedCount?: number;
          clearedCount?: number;
          totalCount?: number;
          message?: string;
          batchIndex?: number;
          recordIds?: string[];
          data?: { clearedRecordIds: string[] };
        };

        if (event.id === 'progress') {
          progressEvents.push({
            phase: event.phase ?? 'preparing',
            processedCount: event.processedCount ?? 0,
            clearedCount: event.clearedCount ?? 0,
            totalCount: event.totalCount ?? 0,
          });
        }

        if (event.id === 'done') {
          doneEvent = event as typeof doneEvent;
        }

        if (event.id === 'error') {
          errorEvents.push({
            id: 'error',
            message: event.message ?? '',
            batchIndex: event.batchIndex ?? -1,
            phase: event.phase ?? 'clearing',
            recordIds: event.recordIds ?? [],
          });
        }
      }
    }

    return {
      progressEvents,
      doneEvent,
      errorEvents,
    };
  };

  const pasteStreamWithCanary = async (tableId: string, pasteRo: IPasteRo, useV2: boolean) => {
    const streamUrl = axios.getUri({
      baseURL: axios.defaults.baseURL,
      url: urlBuilder(PASTE_STREAM_URL, {
        tableId,
      }),
    });

    const response = await fetch(streamUrl, {
      method: 'PATCH',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Cookie: cookie,
        [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
      },
      body: JSON.stringify(pasteRo),
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const progressEvents: Array<{
      phase: string;
      processedCount: number;
      updatedCount: number;
      createdCount: number;
      totalCount: number;
    }> = [];
    let doneEvent: IPasteSelectionStreamDoneEvent | undefined;
    const errorEvents: Array<{
      id: 'error';
      message: string;
      batchIndex: number;
      phase: string;
      recordIds: string[];
    }> = [];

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
        const event = JSON.parse(jsonStr) as {
          id: string;
          phase?: string;
          processedCount?: number;
          updatedCount?: number;
          createdCount?: number;
          totalCount?: number;
          message?: string;
          batchIndex?: number;
          recordIds?: string[];
          data?: IPasteSelectionStreamDoneEvent['data'];
        };

        if (event.id === 'progress') {
          progressEvents.push({
            phase: event.phase ?? 'preparing',
            processedCount: event.processedCount ?? 0,
            updatedCount: event.updatedCount ?? 0,
            createdCount: event.createdCount ?? 0,
            totalCount: event.totalCount ?? 0,
          });
        }

        if (event.id === 'done') {
          doneEvent = event as typeof doneEvent;
        }

        if (event.id === 'error') {
          errorEvents.push({
            id: 'error',
            message: event.message ?? '',
            batchIndex: event.batchIndex ?? -1,
            phase: event.phase ?? 'pasting',
            recordIds: event.recordIds ?? [],
          });
        }
      }
    }

    return {
      progressEvents,
      doneEvent,
      errorEvents,
    };
  };

  const patchSelectionByIdStreamWithCanary = async <TBody extends object>(
    url: string,
    tableId: string,
    body: TBody,
    useV2: boolean
  ) => {
    const streamUrl = axios.getUri({
      baseURL: axios.defaults.baseURL,
      url: urlBuilder(url, {
        tableId,
      }),
    });

    const response = await fetch(streamUrl, {
      method: 'PATCH',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Cookie: cookie,
        [X_CANARY_HEADER]: useV2 ? 'true' : 'false',
      },
      body: JSON.stringify(body),
    });

    expect(response.ok).toBe(true);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const progressEvents: Array<Record<string, unknown>> = [];
    let doneEvent: Record<string, unknown> | undefined;
    const errorEvents: Array<Record<string, unknown>> = [];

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
        const event = JSON.parse(jsonStr) as Record<string, unknown>;
        if (event.id === 'progress') {
          progressEvents.push(event);
        }
        if (event.id === 'done') {
          doneEvent = event;
        }
        if (event.id === 'error') {
          errorEvents.push(event);
        }
      }
    }

    return {
      progressEvents,
      doneEvent,
      errorEvents,
    };
  };

  describe('getIdsFromRanges', () => {
    it('should return all ids for cell range ', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [
            [0, 0],
            [0, 0],
          ],
          returnType: IdReturnType.All,
        })
      ).data;

      expect(data.recordIds).toHaveLength(1);
      expect(data.fieldIds).toHaveLength(1);
    });

    it('should return all ids for row range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 1]],
          type: RangeType.Rows,
          returnType: IdReturnType.All,
        })
      ).data;

      expect(data.recordIds).toHaveLength(2);
      expect(data.fieldIds).toHaveLength(table.fields.length);
    });

    it('T5266: should batch row range ids past the search index page limit', async () => {
      const bigTable = await createTable(baseId, {
        name: 'range-to-id-big-copy',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: Array.from({ length: 1005 }, (_, index) => ({
          fields: { name: `row-${index}` },
        })),
      });

      try {
        const data = (
          await apiGetIdsFromRanges(bigTable.id, {
            viewId: bigTable.views[0].id,
            ranges: [[0, 1004]],
            type: RangeType.Rows,
            returnType: IdReturnType.RecordId,
          })
        ).data;

        expect(data.recordIds).toHaveLength(1005);
        expect(data.recordIds?.[0]).toBe(bigTable.records[0].id);
        expect(data.recordIds?.[1004]).toBe(bigTable.records[1004].id);
      } finally {
        await permanentDeleteTable(baseId, bigTable.id);
      }
    });

    it('should return all ids for column range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 1]],
          type: RangeType.Columns,
          returnType: IdReturnType.All,
        })
      ).data;

      expect(data.recordIds).toHaveLength(table.records.length);
      expect(data.fieldIds).toHaveLength(2);
    });

    it('should return record ids for cell range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [
            [0, 0],
            [0, 1],
          ],
          returnType: IdReturnType.RecordId,
        })
      ).data;

      expect(data.recordIds).toHaveLength(2);
      expect(data.fieldIds).toBeUndefined();
    });

    it('should return record ids for row range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 1]],
          type: RangeType.Rows,
          returnType: IdReturnType.RecordId,
        })
      ).data;

      expect(data.recordIds).toHaveLength(2);
      expect(data.fieldIds).toBeUndefined();
    });

    it('should return record ids for column range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 0]],
          type: RangeType.Columns,
          returnType: IdReturnType.RecordId,
        })
      ).data;

      expect(data.recordIds).toHaveLength(table.records.length);
      expect(data.fieldIds).toBeUndefined();
    });

    it('should return field ids for cell range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [
            [0, 0],
            [0, 1],
          ],
          returnType: IdReturnType.FieldId,
        })
      ).data;

      expect(data.fieldIds).toHaveLength(1);
      expect(data.recordIds).toBeUndefined();
    });

    it('should return field ids for row range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 1]],
          type: RangeType.Rows,
          returnType: IdReturnType.FieldId,
        })
      ).data;

      expect(data.fieldIds).toHaveLength(table.fields.length);
      expect(data.recordIds).toBeUndefined();
    });

    it('should return record ids for column range', async () => {
      const viewId = table.views[0].id;

      const data = (
        await apiGetIdsFromRanges(table.id, {
          viewId,
          ranges: [[0, 0]],
          type: RangeType.Columns,
          returnType: IdReturnType.FieldId,
        })
      ).data;

      expect(data.fieldIds).toHaveLength(1);
      expect(data.recordIds).toBeUndefined();
    });
  });

  describe('past link records', () => {
    let table1: ITableFullVo;
    let table2: ITableFullVo;
    let table3: ITableFullVo;
    beforeEach(async () => {
      // create tables
      const textFieldRo: IFieldRo = {
        name: 'text field',
        type: FieldType.SingleLineText,
      };

      table1 = await createTable(baseId, {
        name: 'table1',
        fields: [textFieldRo],
        records: [
          { fields: { 'text field': 'table1_1' } },
          { fields: { 'text field': 'table1_2' } },
          { fields: { 'text field': 'table1_3' } },
        ],
      });

      table2 = await createTable(baseId, {
        name: 'table2',
        fields: [textFieldRo],
        records: [
          { fields: { 'text field': 'table2_1' } },
          { fields: { 'text field': 'table2_2' } },
          { fields: { 'text field': 'table2_3' } },
        ],
      });

      table3 = await createTable(baseId, {
        name: 'table3',
        fields: [textFieldRo],
        records: [
          { fields: { 'text field': 'table3' } },
          { fields: { 'text field': 'table3' } },
          { fields: { 'text field': 'table3' } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table1.id);
      await permanentDeleteTable(baseId, table2.id);
    });

    it('should paste 2 manyOne link field in same time', async () => {
      // create link field
      const table1LinkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyOne,
          foreignTableId: table2.id,
        },
      };

      const linkField1 = await createField(table1.id, table1LinkFieldRo);
      const linkField2 = await createField(table1.id, table1LinkFieldRo);

      await apiPaste(table1.id, {
        viewId: table1.views[0].id,
        content: 'table2_1\ttable2_2',
        ranges: [
          [1, 0],
          [1, 0],
        ],
      });

      const record = await getRecord(table1.id, table1.records[0].id);

      expect(record.fields[linkField1.id]).toEqual({
        id: table2.records[0].id,
        title: 'table2_1',
      });
      expect(record.fields[linkField2.id]).toEqual({
        id: table2.records[1].id,
        title: 'table2_2',
      });
    });

    it('should paste 2 oneMany link field in same time', async () => {
      // create link field
      const table1LinkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
        },
      };

      const linkField1 = await createField(table1.id, table1LinkFieldRo);
      const linkField2 = await createField(table1.id, table1LinkFieldRo);

      await apiPaste(table1.id, {
        viewId: table1.views[0].id,
        content: 'table2_1\ttable2_2',
        ranges: [
          [1, 0],
          [1, 0],
        ],
      });

      const record = await getRecord(table1.id, table1.records[0].id);

      expect(record.fields[linkField1.id]).toEqual([
        {
          id: table2.records[0].id,
          title: 'table2_1',
        },
      ]);
      expect(record.fields[linkField2.id]).toEqual([
        {
          id: table2.records[1].id,
          title: 'table2_2',
        },
      ]);
    });

    it('should paste 2 oneMany link field with same value in same time', async () => {
      // create link field
      const table1LinkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table3.id,
        },
      };

      const linkField1 = await createField(table1.id, table1LinkFieldRo);
      const linkField2 = await createField(table1.id, table1LinkFieldRo);

      await apiPaste(table1.id, {
        viewId: table1.views[0].id,
        content: [[{ id: table3.records[0].id }, { id: table3.records[1].id }]],
        ranges: [
          [1, 0],
          [1, 0],
        ],
        header: [linkField1, linkField2],
      });

      const record = await getRecord(table1.id, table1.records[0].id);

      expect(record.fields[linkField1.id]).toEqual([
        {
          id: table3.records[0].id,
          title: 'table3',
        },
      ]);
      expect(record.fields[linkField2.id]).toEqual([
        {
          id: table3.records[1].id,
          title: 'table3',
        },
      ]);
    });

    it('paste link field with same value', async () => {
      const table1LinkFieldRo: IFieldRo = {
        name: 'link field',
        type: FieldType.Link,
        options: {
          relationship: Relationship.OneMany,
          foreignTableId: table2.id,
        },
      };

      const linkField1 = await createField(table1.id, table1LinkFieldRo);

      await apiPaste(table1.id, {
        viewId: table1.views[0].id,
        content: [['table2_1']],
        ranges: [
          [1, 0],
          [1, 0],
        ],
        header: [table1.fields[0]],
      });

      const record = await getRecord(table1.id, table1.records[0].id);

      expect(record.fields[linkField1.id]).toEqual([
        {
          id: table2.records[0].id,
          title: 'table2_1',
        },
      ]);
    });
  });

  describe('api/table/:tableId/selection/clear (PATCH)', () => {
    it('should clear a standalone column without touching other fields', async () => {
      const clearTable = await createTable(baseId, {
        name: 'clear-basic',
        fields: [
          {
            name: 'Status',
            type: FieldType.SingleLineText,
          },
          {
            name: 'Notes',
            type: FieldType.SingleLineText,
          },
        ],
        records: [
          { fields: { Status: 'todo', Notes: 'keep-1' } },
          { fields: { Status: 'doing', Notes: 'keep-2' } },
        ],
      });

      try {
        const viewId = clearTable.views[0].id;
        const statusFieldId = clearTable.fields.find((f) => f.name === 'Status')!.id;
        const notesFieldId = clearTable.fields.find((f) => f.name === 'Notes')!.id;

        await clear(clearTable.id, {
          viewId,
          type: RangeType.Columns,
          ranges: [[0, 0]],
        });

        const { data } = await getRecords(clearTable.id, {
          viewId,
          fieldKeyType: FieldKeyType.Id,
        });

        expect(data.records.map((record) => record.fields[statusFieldId] ?? null)).toEqual([
          null,
          null,
        ]);
        expect(data.records.map((record) => record.fields[notesFieldId])).toEqual([
          'keep-1',
          'keep-2',
        ]);
      } finally {
        await permanentDeleteTable(baseId, clearTable.id);
      }
    });

    it('should refresh formula and lookup dependents after clearing a column', async () => {
      const companyTable = await createTable(baseId, {
        name: 'companies-clear',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'City', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { Name: 'Alpha', City: 'Paris' } },
          { fields: { Name: 'Beta', City: 'Berlin' } },
        ],
      });
      const nameFieldId = companyTable.fields.find((f) => f.name === 'Name')!.id;
      const cityFieldId = companyTable.fields.find((f) => f.name === 'City')!.id;

      const nameFormulaField = await createField(companyTable.id, {
        name: 'Name Tag',
        type: FieldType.Formula,
        options: {
          expression: `IF({${nameFieldId}}, {${nameFieldId}}, "empty")`,
        },
      });
      companyTable.fields.push(nameFormulaField);

      const contactTable = await createTable(baseId, {
        name: 'contacts-clear',
        fields: [{ name: 'Person', type: FieldType.SingleLineText }],
        records: [{ fields: { Person: 'Alice' } }, { fields: { Person: 'Bob' } }],
      });
      const personFieldId = contactTable.fields.find((f) => f.name === 'Person')!.id;

      try {
        const linkField = await createField(contactTable.id, {
          name: 'Company',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyOne,
            foreignTableId: companyTable.id,
          },
        });
        contactTable.fields.push(linkField);

        const companyLookupField = await createField(contactTable.id, {
          name: 'Company Name',
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: companyTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: nameFieldId,
          },
        });
        contactTable.fields.push(companyLookupField);

        await updateRecordByApi(contactTable.id, contactTable.records[0].id, linkField.id, {
          id: companyTable.records[0].id,
        });
        await updateRecordByApi(contactTable.id, contactTable.records[1].id, linkField.id, {
          id: companyTable.records[1].id,
        });

        const companyViewId = companyTable.views[0].id;
        await clear(companyTable.id, {
          viewId: companyViewId,
          type: RangeType.Columns,
          ranges: [[0, 0]],
        });

        const companyRecords = await getRecords(companyTable.id, {
          viewId: companyViewId,
          fieldKeyType: FieldKeyType.Id,
        });
        expect(
          companyRecords.data.records.map((record) => record.fields[nameFieldId] ?? null)
        ).toEqual([null, null]);
        expect(
          companyRecords.data.records.map((record) => record.fields[nameFormulaField.id])
        ).toEqual(['empty', 'empty']);
        expect(companyRecords.data.records.map((record) => record.fields[cityFieldId])).toEqual([
          'Paris',
          'Berlin',
        ]);

        const contactViewId = contactTable.views[0].id;
        const contactRecords = await getRecords(contactTable.id, {
          viewId: contactViewId,
          fieldKeyType: FieldKeyType.Id,
        });
        const lookupValues = contactRecords.data.records.map(
          (record) => record.fields[companyLookupField.id] ?? null
        );
        expect(lookupValues).toEqual([null, null]);
        expect(contactRecords.data.records.map((record) => record.fields[personFieldId])).toEqual([
          'Alice',
          'Bob',
        ]);
      } finally {
        await permanentDeleteTable(baseId, contactTable.id);
        await permanentDeleteTable(baseId, companyTable.id);
      }
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should respect search hidden-row offsets in clear for $label',
      async ({ useV2, v2Header }) => {
        const clearTable = await createTable(baseId, {
          name: `clear-search-${useV2 ? 'v2' : 'v1'}`,
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [
            { fields: { Name: 'Alpha' } },
            { fields: { Name: 'target-one' } },
            { fields: { Name: 'Bravo' } },
            { fields: { Name: 'target-two' } },
            { fields: { Name: 'Charlie' } },
          ],
        });

        try {
          const viewId = clearTable.views[0].id;
          const nameField = clearTable.fields.find((field) => field.name === 'Name')!;

          const clearRes = await clearWithCanary(
            clearTable.id,
            {
              viewId,
              ranges: [
                [0, 0],
                [0, 1],
              ],
              search: ['target', '', true],
            },
            useV2
          );

          expect(clearRes.status).toBe(200);
          expect(clearRes.headers['x-teable-v2']).toBe(v2Header);

          const records = await getRecords(clearTable.id, {
            viewId,
            fieldKeyType: FieldKeyType.Id,
          });

          expect(records.data.records[0].fields[nameField.id]).toBe('Alpha');
          expect(records.data.records[1].fields[nameField.id] ?? null).toBeNull();
          expect(records.data.records[2].fields[nameField.id]).toBe('Bravo');
          expect(records.data.records[3].fields[nameField.id] ?? null).toBeNull();
          expect(records.data.records[4].fields[nameField.id]).toBe('Charlie');
        } finally {
          await permanentDeleteTable(baseId, clearTable.id);
        }
      }
    );

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should clear correct row in $label when ignoreViewQuery+collapsed groups are provided',
      async ({ useV2, v2Header }) => {
        const clearTable = await createTable(baseId, {
          name: `clear-ignore-range-${useV2 ? 'v2' : 'v1'}`,
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
            { name: 'Marker', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Title: 'A-01', Status: 'GroupA', Marker: 'mA01' } },
            { fields: { Title: 'A-02', Status: 'GroupA', Marker: 'mA02' } },
            { fields: { Title: 'B-01', Status: 'GroupB', Marker: 'mB01' } },
            { fields: { Title: 'B-02', Status: 'GroupB', Marker: 'mB02' } },
          ],
        });

        try {
          const viewId = clearTable.views[0].id;
          const titleField = clearTable.fields.find((f) => f.name === 'Title')!;
          const statusField = clearTable.fields.find((f) => f.name === 'Status')!;
          const markerField = clearTable.fields.find((f) => f.name === 'Marker')!;

          await updateViewSort(clearTable.id, viewId, {
            sort: {
              sortObjs: [{ fieldId: titleField.id, order: SortFunc.Desc }],
              manualSort: false,
            },
          });
          await updateViewFilter(clearTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'GroupA',
                },
              ],
            },
          });

          const groupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
          const orderBy = [{ fieldId: titleField.id, order: SortFunc.Asc }] as const;

          const groupedResult = await getRecords(clearTable.id, {
            viewId,
            ignoreViewQuery: true,
            groupBy: [...groupBy],
            orderBy: [...orderBy],
            fieldKeyType: FieldKeyType.Id,
            includeQueryExtra: true,
          });
          const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
            (point) => point.type === 0 && 'id' in point
          );
          expect(firstGroupHeader).toBeDefined();
          const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];

          const clearRes = await clearWithCanary(
            clearTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              ranges: [
                [0, 0],
                [0, 0],
              ],
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: statusField.id,
                    operator: 'isAnyOf',
                    value: ['GroupA', 'GroupB'],
                  },
                ],
              },
              orderBy: [...orderBy],
              groupBy: [...groupBy],
              projection: [markerField.id, statusField.id, titleField.id],
              collapsedGroupIds,
            },
            useV2
          );
          expect(clearRes.status).toBe(200);
          expect(clearRes.headers['x-teable-v2']).toBe(v2Header);

          const allRecords = await getRecords(clearTable.id, {
            fieldKeyType: FieldKeyType.Id,
          });

          const b01 = allRecords.data.records.find(
            (record) => record.fields[titleField.id] === 'B-01'
          );
          const a01 = allRecords.data.records.find(
            (record) => record.fields[titleField.id] === 'A-01'
          );

          expect(b01?.fields[markerField.id] ?? null).toBeNull();
          expect(a01?.fields[markerField.id]).toBe('mA01');
        } finally {
          await permanentDeleteTable(baseId, clearTable.id);
        }
      }
    );
  });

  describe('past expand col formula', () => {
    let table1: ITableFullVo;
    const numberField = {
      name: 'count',
      type: FieldType.Number,
      options: {
        formatting: defaultNumberFormatting,
        showAs: {
          type: MultiNumberDisplayType.Bar,
          color: Colors.Blue,
          showValue: true,
          maxValue: 100,
        },
      },
    };
    beforeEach(async () => {
      // create tables
      const fields: IFieldRo[] = [
        {
          name: 'name',
          type: FieldType.SingleLineText,
        },
        numberField,
      ];

      table1 = await createTable(baseId, {
        name: 'table1',
        fields: fields,
        records: [{ fields: { count: 1 } }, { fields: { count: 2 } }, { fields: { count: 3 } }],
      });

      const numberFieldId = table1.fields.find((f) => f.name === 'count')!.id;
      const formulaField: IFieldRo = {
        type: FieldType.Formula,
        name: 'formula',
        options: {
          expression: `{${numberFieldId}}`,
          formatting: numberField.options.formatting,
          showAs: numberField.options.showAs,
        },
      };
      await createField(table1.id, formulaField);
      await createField(table1.id, {
        type: FieldType.SingleLineText,
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table1.id);
    });

    it('should paste expand col formula', async () => {
      const { content, header } = (
        await apiCopy(table1.id, {
          viewId: table1.views[0].id,
          ranges: [
            [1, 0],
            [2, 3],
          ],
        })
      ).data;
      await apiPaste(table1.id, {
        viewId: table1.views[0].id,
        content,
        header,
        ranges: [
          [3, 0],
          [3, 0],
        ],
      });
      const fields = (await getFields(table1.id, { viewId: table1.views[0].id })).data;
      expect(fields[4].type).toEqual(numberField.type);
      expect(fields[4].options).toEqual(numberField.options);
    });
  });

  describe('paste computed numeric coercion regression (v2)', () => {
    let table1: ITableFullVo;
    let scoreFieldId: string;
    let weightFieldId: string;
    let weightedScoreFieldId: string;

    beforeEach(async () => {
      table1 = await createTable(baseId, {
        name: 'paste-numeric-coercion',
        fields: [
          {
            name: 'Name',
            type: FieldType.SingleLineText,
          },
          {
            name: 'Score',
            type: FieldType.Number,
            options: {
              formatting: defaultNumberFormatting,
            },
          },
          {
            name: 'WeightText',
            type: FieldType.SingleLineText,
          },
        ],
        records: [{ fields: { Name: 'row-1', Score: 10, WeightText: '0.5' } }],
      });

      scoreFieldId = table1.fields.find((field) => field.name === 'Score')!.id;
      weightFieldId = table1.fields.find((field) => field.name === 'WeightText')!.id;

      const weightedScoreField = await createField(table1.id, {
        name: 'WeightedScore',
        type: FieldType.Formula,
        options: {
          expression: `{${scoreFieldId}}*{${weightFieldId}}`,
          formatting: defaultNumberFormatting,
        },
      });

      weightedScoreFieldId = weightedScoreField.id;
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table1.id);
    });

    it('should recompute numeric formula without 500 when pasted text contains multiple numeric fragments in v2', async () => {
      const viewId = table1.views[0].id;

      const res = await pasteWithCanary(
        table1.id,
        {
          viewId,
          projection: [weightFieldId],
          content: '0.4/0.6',
          ranges: [
            [0, 0],
            [0, 0],
          ],
        },
        true
      );

      expect(res.status).toBe(200);
      expect(res.headers['x-teable-v2']).toBe('true');

      const records = await getRecords(table1.id, {
        viewId,
        fieldKeyType: FieldKeyType.Id,
      });

      expect(records.data.records[0].fields[weightFieldId]).toBe('0.4/0.6');
      expect(records.data.records[0].fields[weightedScoreFieldId]).toBeCloseTo(4, 10);
    });
  });

  describe('paste lookup date into date field', () => {
    const itV1Only = isForceV2 ? it.skip : it;

    itV1Only('should paste copied lookup date text into a regular date field', async () => {
      const dateFormatting = {
        date: 'YYYY-MM-DD',
        time: 'None',
        timeZone: 'UTC',
      } as const;

      const sourceTable = await createTable(baseId, {
        name: 'lookup-date-source',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Activity Date',
            type: FieldType.Date,
            options: { formatting: dateFormatting },
          },
        ],
        records: [{ fields: { Name: 'Activity 1', 'Activity Date': '2026-02-15T00:00:00.000Z' } }],
      });

      try {
        const targetDateField = await createField(table.id, {
          name: 'Last Activity Date',
          type: FieldType.Date,
          options: { formatting: dateFormatting },
        });
        table.fields.push(targetDateField);

        const sourceDateFieldId = sourceTable.fields.find(
          (field) => field.name === 'Activity Date'
        )!.id;
        const linkField = await createField(table.id, {
          name: 'Activities',
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneMany,
            foreignTableId: sourceTable.id,
          },
        });
        table.fields.push(linkField);

        const lookupDateField = await createField(table.id, {
          name: 'Date (from Activities)',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: sourceTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: sourceDateFieldId,
          },
          options: {
            formatting: dateFormatting,
          },
        });
        table.fields.push(lookupDateField);

        await updateRecordByApi(table.id, table.records[0].id, linkField.id, [
          { id: sourceTable.records[0].id },
        ]);

        const fields = (await getFields(table.id, { viewId: table.views[0].id })).data;
        const lookupFieldIndex = fields.findIndex((field) => field.id === lookupDateField.id);
        const targetDateFieldIndex = fields.findIndex((field) => field.id === targetDateField.id);

        const { content, header } = (
          await apiCopy(table.id, {
            viewId: table.views[0].id,
            ranges: [
              [lookupFieldIndex, 0],
              [lookupFieldIndex, 0],
            ],
          })
        ).data;

        await apiPaste(table.id, {
          viewId: table.views[0].id,
          content,
          header,
          ranges: [
            [targetDateFieldIndex, 0],
            [targetDateFieldIndex, 0],
          ],
        });

        const record = await getRecord(table.id, table.records[0].id);
        expect(record.fields[targetDateField.id]).toBe('2026-02-15T00:00:00.000Z');
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
      }
    });

    itV1Only(
      'should keep the first date when copied lookup text contains multiple dates',
      async () => {
        const dateFormatting = {
          date: 'YYYY-MM-DD',
          time: 'None',
          timeZone: 'UTC',
        } as const;

        const sourceTable = await createTable(baseId, {
          name: 'lookup-date-source-multiple',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            {
              name: 'Activity Date',
              type: FieldType.Date,
              options: { formatting: dateFormatting },
            },
          ],
          records: [
            { fields: { Name: 'Activity 1', 'Activity Date': '2026-02-15T00:00:00.000Z' } },
            { fields: { Name: 'Activity 2', 'Activity Date': '2026-02-20T00:00:00.000Z' } },
          ],
        });

        try {
          const targetDateField = await createField(table.id, {
            name: 'Last Activity Date',
            type: FieldType.Date,
            options: { formatting: dateFormatting },
          });
          table.fields.push(targetDateField);

          const sourceDateFieldId = sourceTable.fields.find(
            (field) => field.name === 'Activity Date'
          )!.id;
          const linkField = await createField(table.id, {
            name: 'Activities',
            type: FieldType.Link,
            options: {
              relationship: Relationship.OneMany,
              foreignTableId: sourceTable.id,
            },
          });
          table.fields.push(linkField);

          const lookupDateField = await createField(table.id, {
            name: 'Date (from Activities)',
            type: FieldType.Date,
            isLookup: true,
            lookupOptions: {
              foreignTableId: sourceTable.id,
              linkFieldId: linkField.id,
              lookupFieldId: sourceDateFieldId,
            },
            options: {
              formatting: dateFormatting,
            },
          });
          table.fields.push(lookupDateField);

          await updateRecordByApi(table.id, table.records[0].id, linkField.id, [
            { id: sourceTable.records[0].id },
            { id: sourceTable.records[1].id },
          ]);

          const fields = (await getFields(table.id, { viewId: table.views[0].id })).data;
          const lookupFieldIndex = fields.findIndex((field) => field.id === lookupDateField.id);
          const targetDateFieldIndex = fields.findIndex((field) => field.id === targetDateField.id);

          const { content, header } = (
            await apiCopy(table.id, {
              viewId: table.views[0].id,
              ranges: [
                [lookupFieldIndex, 0],
                [lookupFieldIndex, 0],
              ],
            })
          ).data;

          await apiPaste(table.id, {
            viewId: table.views[0].id,
            content,
            header,
            ranges: [
              [targetDateFieldIndex, 0],
              [targetDateFieldIndex, 0],
            ],
          });

          const record = await getRecord(table.id, table.records[0].id);
          expect(record.fields[targetDateField.id]).toBe('2026-02-15T00:00:00.000Z');
        } finally {
          await permanentDeleteTable(baseId, sourceTable.id);
        }
      }
    );

    it('should paste a raw lookup date array into a regular date field in v2', async () => {
      const dateFormatting = {
        date: 'YYYY-MM-DD',
        time: 'None',
        timeZone: 'UTC',
      } as const;

      const sourceTable = await createTable(baseId, {
        name: 'lookup-date-source-v2-single',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Activity Date',
            type: FieldType.Date,
            options: { formatting: dateFormatting },
          },
        ],
        records: [{ fields: { Name: 'Activity 1', 'Activity Date': '2026-02-15T00:00:00.000Z' } }],
      });

      try {
        const targetDateField = await createField(table.id, {
          name: 'Last Activity Date',
          type: FieldType.Date,
          options: { formatting: dateFormatting },
        });
        table.fields.push(targetDateField);

        const sourceDateFieldId = sourceTable.fields.find(
          (field) => field.name === 'Activity Date'
        )!.id;
        const linkField = await createField(table.id, {
          name: 'Activities',
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneMany,
            foreignTableId: sourceTable.id,
          },
        });
        table.fields.push(linkField);

        const lookupDateField = await createField(table.id, {
          name: 'Date (from Activities)',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: sourceTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: sourceDateFieldId,
          },
          options: {
            formatting: dateFormatting,
          },
        });
        table.fields.push(lookupDateField);

        await updateRecordByApi(table.id, table.records[0].id, linkField.id, [
          { id: sourceTable.records[0].id },
        ]);

        const sourceRecord = await getRecord(table.id, table.records[0].id);
        const lookupValue = sourceRecord.fields[lookupDateField.id];
        expect(lookupValue).toEqual(['2026-02-15T00:00:00.000Z']);

        const fields = (await getFields(table.id, { viewId: table.views[0].id })).data;
        const targetDateFieldIndex = fields.findIndex((field) => field.id === targetDateField.id);

        const res = await pasteWithCanary(
          table.id,
          {
            viewId: table.views[0].id,
            content: [[lookupValue]],
            header: [lookupDateField],
            ranges: [
              [targetDateFieldIndex, 0],
              [targetDateFieldIndex, 0],
            ],
          },
          true
        );

        expect(res.status).toBe(200);
        expect(res.headers['x-teable-v2']).toBe('true');

        const record = await getRecord(table.id, table.records[0].id);
        expect(record.fields[targetDateField.id]).toBe('2026-02-15T00:00:00.000Z');
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
      }
    });

    it('should keep the first raw lookup date when pasting multiple lookup dates in v2', async () => {
      const dateFormatting = {
        date: 'YYYY-MM-DD',
        time: 'None',
        timeZone: 'UTC',
      } as const;

      const sourceTable = await createTable(baseId, {
        name: 'lookup-date-source-v2-multiple',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Activity Date',
            type: FieldType.Date,
            options: { formatting: dateFormatting },
          },
        ],
        records: [
          { fields: { Name: 'Activity 1', 'Activity Date': '2026-02-15T00:00:00.000Z' } },
          { fields: { Name: 'Activity 2', 'Activity Date': '2026-02-20T00:00:00.000Z' } },
        ],
      });

      try {
        const targetDateField = await createField(table.id, {
          name: 'Last Activity Date',
          type: FieldType.Date,
          options: { formatting: dateFormatting },
        });
        table.fields.push(targetDateField);

        const sourceDateFieldId = sourceTable.fields.find(
          (field) => field.name === 'Activity Date'
        )!.id;
        const linkField = await createField(table.id, {
          name: 'Activities',
          type: FieldType.Link,
          options: {
            relationship: Relationship.OneMany,
            foreignTableId: sourceTable.id,
          },
        });
        table.fields.push(linkField);

        const lookupDateField = await createField(table.id, {
          name: 'Date (from Activities)',
          type: FieldType.Date,
          isLookup: true,
          lookupOptions: {
            foreignTableId: sourceTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: sourceDateFieldId,
          },
          options: {
            formatting: dateFormatting,
          },
        });
        table.fields.push(lookupDateField);

        await updateRecordByApi(table.id, table.records[0].id, linkField.id, [
          { id: sourceTable.records[0].id },
          { id: sourceTable.records[1].id },
        ]);

        const sourceRecord = await getRecord(table.id, table.records[0].id);
        const lookupValue = sourceRecord.fields[lookupDateField.id];
        expect(lookupValue).toEqual(['2026-02-15T00:00:00.000Z', '2026-02-20T00:00:00.000Z']);

        const fields = (await getFields(table.id, { viewId: table.views[0].id })).data;
        const targetDateFieldIndex = fields.findIndex((field) => field.id === targetDateField.id);

        const res = await pasteWithCanary(
          table.id,
          {
            viewId: table.views[0].id,
            content: [[lookupValue]],
            header: [lookupDateField],
            ranges: [
              [targetDateFieldIndex, 0],
              [targetDateFieldIndex, 0],
            ],
          },
          true
        );

        expect(res.status).toBe(200);
        expect(res.headers['x-teable-v2']).toBe('true');

        const record = await getRecord(table.id, table.records[0].id);
        expect(record.fields[targetDateField.id]).toBe('2026-02-15T00:00:00.000Z');
      } finally {
        await permanentDeleteTable(baseId, sourceTable.id);
      }
    });
  });

  describe('api/table/:tableId/selection/delete (DELETE)', () => {
    let table: ITableFullVo;

    beforeEach(async () => {
      table = await createTable(baseId, {
        name: 'table2',
        fields: [
          {
            name: 'name',
            type: FieldType.SingleLineText,
          },
          {
            name: 'number',
            type: FieldType.Number,
          },
        ],
        records: [
          { fields: { name: 'test', number: 1 } },
          { fields: { name: 'test2', number: 2 } },
          { fields: { name: 'test', number: 1 } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, table.id);
    });

    it('should delete selected data', async () => {
      const viewId = table.views[0].id;
      const result = await deleteSelection(table.id, {
        viewId,
        type: RangeType.Rows,
        ranges: [
          [0, 0],
          [2, 2],
        ],
      });
      expect(result.data.ids).toEqual([table.records[0].id, table.records[2].id]);
    });

    it('should delete selected data with filter', async () => {
      const viewId = table.views[0].id;
      const result = await deleteSelection(table.id, {
        viewId,
        ranges: [
          [0, 0],
          [1, 1],
        ],
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: table.fields[0].id,
              value: 'test',
              operator: 'is',
            },
          ],
        },
      });
      expect(result.data.ids).toEqual([table.records[0].id, table.records[2].id]);
    });

    it('should delete selected data with orderBy', async () => {
      const viewId = table.views[0].id;
      const result = await deleteSelection(table.id, {
        viewId,
        ranges: [
          [0, 0],
          [1, 1],
        ],
        orderBy: [
          {
            fieldId: table.fields[0].id,
            order: SortFunc.Desc,
          },
        ],
      });
      // orderBy selects the rows. The response IDs are in repository delete-capture order.
      const expectedIds = [table.records[1].id, table.records[0].id];
      expect([...result.data.ids].sort((a, b) => Number(a > b) - Number(a < b))).toEqual(
        [...expectedIds].sort((a, b) => Number(a > b) - Number(a < b))
      );
    });

    it('should delete selected data with view filter', async () => {
      const viewId = table.views[0].id;
      await updateViewFilter(table.id, viewId, {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: table.fields[0].id,
              value: 'test',
              operator: 'is',
            },
          ],
        },
      });
      const result = await deleteSelection(table.id, {
        viewId,
        ranges: [
          [0, 0],
          [1, 1],
        ],
      });
      expect(result.data.ids).toEqual([table.records[0].id, table.records[2].id]);
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should delete rows matched by hide-not-match search in $label even when matches are beyond base range',
      async ({ useV2, v2Header }) => {
        const searchTable = await createTable(baseId, {
          name: `search-delete-${useV2 ? 'v2' : 'v1'}`,
          fields: [
            {
              name: 'name',
              type: FieldType.SingleLineText,
            },
          ],
          records: [
            { fields: { name: 'alpha' } },
            { fields: { name: 'beta' } },
            { fields: { name: 'gamma' } },
            { fields: { name: 'target one' } },
            { fields: { name: 'target two' } },
          ],
        });
        try {
          const viewId = searchTable.views[0].id;
          const result = await deleteWithCanary(
            searchTable.id,
            {
              viewId,
              type: RangeType.Rows,
              ranges: [[0, 1]],
              search: ['target', searchTable.fields[0].id, true],
            },
            useV2
          );

          expect(result.status).toBe(200);
          expect(result.headers['x-teable-v2']).toBe(v2Header);
          expect(result.data.ids).toEqual([searchTable.records[3].id, searchTable.records[4].id]);
        } finally {
          await permanentDeleteTable(baseId, searchTable.id);
        }
      }
    );

    it('should delete selection when filter compares text field to lookup-backed formula', async () => {
      await permanentDeleteTable(baseId, table.id);
      table = await createTable(baseId, {
        name: 'orders',
        fields: [
          {
            name: 'Order Number',
            type: FieldType.SingleLineText,
          },
        ],
        records: [
          { fields: { 'Order Number': 'ORD-001' } },
          { fields: { 'Order Number': 'ORD-002' } },
        ],
      });

      const detailTable = await createTable(baseId, {
        name: 'order details',
        fields: [
          {
            name: 'External Number',
            type: FieldType.SingleLineText,
          },
        ],
        records: [
          { fields: { 'External Number': 'ORD-001' } },
          { fields: { 'External Number': 'ORD-002' } },
        ],
      });

      try {
        const orderNumberField = table.fields.find((f) => f.name === 'Order Number')!;
        const externalNumberField = detailTable.fields.find((f) => f.name === 'External Number')!;

        const linkField = await createField(table.id, {
          name: 'Detail Link',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyOne,
            foreignTableId: detailTable.id,
          },
        });

        const lookupField = await createField(table.id, {
          name: 'External Number Lookup',
          type: FieldType.SingleLineText,
          isLookup: true,
          lookupOptions: {
            foreignTableId: detailTable.id,
            linkFieldId: linkField.id,
            lookupFieldId: externalNumberField.id,
          },
        });

        const formulaField = await createField(table.id, {
          name: 'Match Flag',
          type: FieldType.Formula,
          options: {
            expression: `IF({${orderNumberField.id}} = {${lookupField.id}}, "match", "not-match")`,
          },
        });

        await updateRecordByApi(table.id, table.records[0].id, linkField.id, {
          id: detailTable.records[0].id,
        });

        const record = await getRecord(table.id, table.records[0].id);
        expect(record.fields[formulaField.id]).toBe('match');

        const viewId = table.views[0].id;
        const result = await deleteSelection(table.id, {
          viewId,
          ranges: [
            [0, 0],
            [0, 0],
          ],
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: formulaField.id,
                value: 'match',
                operator: 'is',
              },
            ],
          },
        });

        expect(result.status).toBe(200);
        expect(Array.isArray(result.data.ids)).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, detailTable.id);
      }
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should delete correct row in $label when ignoreViewQuery+collapsed groups are provided',
      async ({ useV2, v2Header }) => {
        const deleteTable = await createTable(baseId, {
          name: `delete-ignore-range-${useV2 ? 'v2' : 'v1'}`,
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
          ],
          records: [
            { fields: { Title: 'A-01', Status: 'GroupA' } },
            { fields: { Title: 'A-02', Status: 'GroupA' } },
            { fields: { Title: 'B-01', Status: 'GroupB' } },
            { fields: { Title: 'B-02', Status: 'GroupB' } },
          ],
        });

        try {
          const viewId = deleteTable.views[0].id;
          const titleField = deleteTable.fields.find((f) => f.name === 'Title')!;
          const statusField = deleteTable.fields.find((f) => f.name === 'Status')!;

          await updateViewSort(deleteTable.id, viewId, {
            sort: {
              sortObjs: [{ fieldId: titleField.id, order: SortFunc.Desc }],
              manualSort: false,
            },
          });
          await updateViewFilter(deleteTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'GroupA',
                },
              ],
            },
          });

          const groupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
          const orderBy = [{ fieldId: titleField.id, order: SortFunc.Asc }] as const;

          const groupedResult = await getRecords(deleteTable.id, {
            viewId,
            ignoreViewQuery: true,
            groupBy: [...groupBy],
            orderBy: [...orderBy],
            fieldKeyType: FieldKeyType.Id,
            includeQueryExtra: true,
          });
          const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
            (point) => point.type === 0 && 'id' in point
          );
          expect(firstGroupHeader).toBeDefined();
          const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];

          const deleteRes = await deleteWithCanary(
            deleteTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              ranges: [[0, 0]],
              type: RangeType.Rows,
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: statusField.id,
                    operator: 'isAnyOf',
                    value: ['GroupA', 'GroupB'],
                  },
                ],
              },
              orderBy: [...orderBy],
              groupBy: [...groupBy],
              collapsedGroupIds,
            },
            useV2
          );
          expect(deleteRes.status).toBe(200);
          expect(deleteRes.headers['x-teable-v2']).toBe(v2Header);
          expect(deleteRes.data.ids).toHaveLength(1);

          const recordsAfter = await getRecords(deleteTable.id, {
            fieldKeyType: FieldKeyType.Id,
          });

          expect(
            recordsAfter.data.records.some((record) => record.fields[titleField.id] === 'B-01')
          ).toBe(false);
          expect(
            recordsAfter.data.records.some((record) => record.fields[titleField.id] === 'A-01')
          ).toBe(true);
        } finally {
          await permanentDeleteTable(baseId, deleteTable.id);
        }
      }
    );
  });

  describe('api/table/:tableId/selection id-based mutations', () => {
    const modes = isForceV2
      ? [{ label: 'v2-forced', useV2: true }]
      : [
          { label: 'v1', useV2: false },
          { label: 'v2', useV2: true },
        ];

    it('v2 paste-by-id matches a non-primary link display field', async () => {
      const targets = await createTable(baseId, {
        name: 'Paste display targets',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'Code', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
        ],
        records: [
          { fields: { Title: 'Target A', Code: 'A', Amount: 10 } },
          { fields: { Title: 'Target B', Code: 'B', Amount: 20 } },
          { fields: { Title: 'Target C', Code: 'C', Amount: 30 } },
        ],
      });
      const sources = await createTable(baseId, {
        name: 'Paste display sources',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Target',
            type: FieldType.Link,
            options: {
              relationship: Relationship.ManyOne,
              foreignTableId: targets.id,
              lookupFieldId: targets.fields[0].id,
              isOneWay: true,
            },
          },
          { name: 'Copy source', type: FieldType.SingleLineText },
        ],
        records: [{ fields: { Name: 'Row A', 'Copy source': 'Missing target' } }],
      });
      try {
        const sourceRecordId = sources.records[0].id;
        const targetFieldId = sources.fields[1].id;

        const pasteLink = async (value: string) => {
          await pasteByIdWithCanary(
            sources.id,
            {
              viewId: sources.views[0].id,
              selection: { recordIds: [sourceRecordId], fieldIds: [targetFieldId] },
              content: [[value]],
            },
            true
          );
          const record = await getRecord(sources.id, sourceRecordId);
          return record.fields[targetFieldId] ?? null;
        };

        // While the link displays the foreign primary, a display-column value
        // from another column does not match.
        expect(await pasteLink('A')).toBeNull();

        // Switch "show by" to the non-primary Code column.
        await updateField(sources.id, targetFieldId, {
          options: { lookupFieldId: targets.fields[1].id },
        });
        const fieldsAfterSwitch = (await getFields(sources.id)).data;
        expect(
          fieldsAfterSwitch.find((field) => field.id === targetFieldId)?.options
        ).toMatchObject({ lookupFieldId: targets.fields[1].id });

        // The display value resolves, and the same request still writes its
        // other columns.
        const resolved = await axios.patch(
          urlBuilder(PASTE_BY_ID_URL, { tableId: sources.id }),
          {
            viewId: sources.views[0].id,
            selection: {
              recordIds: [sourceRecordId],
              fieldIds: [sources.fields[0].id, targetFieldId],
            },
            content: [['Changed name', 'A']],
            header: [sources.fields[0], sources.fields[2]],
          },
          { headers: { [X_CANARY_HEADER]: 'true' }, validateStatus: () => true }
        );
        expect(resolved.status).toBe(200);
        expect(resolved.headers['x-teable-v2']).toBe('true');

        let sourceAfter = await getRecord(sources.id, sourceRecordId);
        expect(sourceAfter.fields[sources.fields[0].id]).toBe('Changed name');
        expect(sourceAfter.fields[targetFieldId]).toMatchObject({
          id: targets.records[0].id,
          title: 'A',
        });
        expect((await getRecordsWithCanary(targets.id, {}, true)).data.records).toHaveLength(3);

        // A value that matches no displayed row would need a foreign row this
        // show-by column cannot fill; the paste is refused and writes nothing.
        for (const value of ['Missing target', 'Target A']) {
          const refused = await axios.patch(
            urlBuilder(PASTE_BY_ID_URL, { tableId: sources.id }),
            {
              viewId: sources.views[0].id,
              selection: { recordIds: [sourceRecordId], fieldIds: [targetFieldId] },
              content: [[value]],
            },
            { headers: { [X_CANARY_HEADER]: 'true' }, validateStatus: () => true }
          );
          expect(refused.status).toBe(400);
          expect(refused.data).toMatchObject({
            data: { domainCode: 'paste.link_auto_create_requires_primary_lookup' },
          });
          sourceAfter = await getRecord(sources.id, sourceRecordId);
          expect(sourceAfter.fields[targetFieldId]).toMatchObject({
            id: targets.records[0].id,
            title: 'A',
          });
          expect((await getRecordsWithCanary(targets.id, {}, true)).data.records).toHaveLength(3);
        }

        // Record ids still link, and the cell reports the display value.
        for (const value of [targets.records[0].id, null]) {
          await pasteByIdWithCanary(
            sources.id,
            {
              viewId: sources.views[0].id,
              selection: { recordIds: [sourceRecordId], fieldIds: [targetFieldId] },
              content: [[value]],
            },
            true
          );
          sourceAfter = await getRecord(sources.id, sourceRecordId);
          expect(sourceAfter.fields[targetFieldId] ?? null).toEqual(
            value ? { id: value, title: 'A' } : null
          );
        }

        expect((await getFields(sources.id)).data).toEqual(fieldsAfterSwitch);
      } finally {
        await permanentDeleteTable(baseId, sources.id);
        await permanentDeleteTable(baseId, targets.id);
      }
    });

    it('v2 paste-by-id reserves planned text columns before self-link reciprocal fields', async () => {
      const target = await createTable(baseId, {
        name: 'Paste expansion target',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Row A' } }],
      });
      try {
        const link = await createField(target.id, {
          name: 'Self link',
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: target.id,
            lookupFieldId: target.fields[0].id,
            isOneWay: false,
          },
        });
        const response = await pasteByIdWithCanary(
          target.id,
          {
            viewId: target.views[0].id,
            selection: {
              recordIds: [target.records[0].id],
              fieldIds: [target.fields[0].id],
            },
            content: [['Row A', '', 'Expanded value', 'Tail value']],
            header: [
              target.fields[0],
              link,
              { ...target.fields[0], name: target.name },
              { ...target.fields[0], name: 'Tail' },
            ],
          },
          true
        );
        expect(response.status).toBe(200);
        expect(response.data.createdFieldIds).toHaveLength(3);
        const fields = (await getFields(target.id)).data;
        expect(new Set(fields.map((field) => field.dbFieldName)).size).toBe(fields.length);
        const textFieldId = response.data.createdFieldIds![1];
        const record = await getRecord(target.id, target.records[0].id);
        expect(record.fields[textFieldId]).toBe('Expanded value');
        const view = (await getView(target.id, target.views[0].id)).data;
        const orders = response.data.createdFieldIds!.map((id) => view.columnMeta[id].order);
        expect(orders[0]).toBeLessThan(orders[1]);
        expect(orders[1]).toBeLessThan(orders[2]);
      } finally {
        await permanentDeleteTable(baseId, target.id);
      }
    });

    it.each(modes)(
      'paste-by-id updates explicit record ids in request order ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'A', Status: 'old-a' } },
            { fields: { Name: 'B', Status: 'old-b' } },
            { fields: { Name: 'C', Status: 'old-c' } },
          ],
        });

        try {
          const statusFieldId = idTable.fields.find((field) => field.name === 'Status')!.id;
          await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [idTable.records[2].id, idTable.records[0].id],
                fieldIds: [statusFieldId],
              },
              content: 'new-c\nnew-a',
            },
            useV2
          );

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const fieldsById = Object.fromEntries(
            data.records.map((record) => [record.id, record.fields[statusFieldId]])
          );
          expect(fieldsById[idTable.records[0].id]).toBe('new-a');
          expect(fieldsById[idTable.records[1].id]).toBe('old-b');
          expect(fieldsById[idTable.records[2].id]).toBe('new-c');
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id expands one copied cell across selected records and fields with header ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-expand-one-cell',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'A', Status: 'old-a' } },
            { fields: { Name: 'B', Status: 'old-b' } },
            { fields: { Name: 'C', Status: 'old-c' } },
          ],
        });

        try {
          const [nameField, statusField] = idTable.fields;
          await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: idTable.records.map((record) => record.id),
                fieldIds: [nameField.id, statusField.id],
              },
              content: [['1']],
              header: [nameField],
            },
            useV2
          );

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          data.records.forEach((record) => {
            expect(record.fields[nameField.id]).toBe('1');
            expect(record.fields[statusField.id]).toBe('1');
          });
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id uses explicit target fields for multi-column content and creates extra rows ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-expand-anchor',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Score', type: FieldType.Number },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'Todo', color: Colors.Orange },
                  { name: 'Done', color: Colors.Green },
                ],
              },
            },
          ],
          records: [{ fields: { Name: 'A', Score: 0, Status: 'Todo' } }],
        });

        try {
          const [nameField, scoreField, statusField] = idTable.fields;
          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [idTable.records[0].id],
                fieldIds: [nameField.id, scoreField.id, statusField.id],
              },
              content: [
                ['row-1', 1, 'Done'],
                ['row-2', 2, 'Todo'],
                ['row-3', 3, 'Done'],
              ],
              header: [nameField, scoreField, statusField],
            },
            useV2
          );

          expect(result.data.selection.fieldIds).toEqual([
            nameField.id,
            scoreField.id,
            statusField.id,
          ]);
          expect(result.data.selection.recordIds).toHaveLength(3);
          expect(result.data.selection.recordIds[0]).toBe(idTable.records[0].id);
          expect(result.data.createdRecordIds).toHaveLength(2);
          expect(result.data.pastedRecordIds).toEqual(result.data.selection.recordIds);
          expect(result.data.pastedFieldIds).toEqual(result.data.selection.fieldIds);
          expect(result.data.createdFieldIds).toBeUndefined();
          expect(result.data.skippedAttachments).toEqual([]);

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const fieldsById = Object.fromEntries(
            data.records.map((record) => [record.id, record.fields])
          );
          const [firstRecordId, secondRecordId, thirdRecordId] = result.data.selection
            .recordIds as [string, string, string];

          expect(fieldsById[firstRecordId][nameField.id]).toBe('row-1');
          expect(fieldsById[firstRecordId][scoreField.id]).toBe(1);
          expect(fieldsById[firstRecordId][statusField.id]).toBe('Done');
          expect(fieldsById[secondRecordId][nameField.id]).toBe('row-2');
          expect(fieldsById[secondRecordId][scoreField.id]).toBe(2);
          expect(fieldsById[secondRecordId][statusField.id]).toBe('Todo');
          expect(fieldsById[thirdRecordId][nameField.id]).toBe('row-3');
          expect(fieldsById[thirdRecordId][scoreField.id]).toBe(3);
          expect(fieldsById[thirdRecordId][statusField.id]).toBe('Done');
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id creates overflowing target fields and returns pasted field ids ($label)',
      async ({ useV2 }) => {
        const sourceTable = await createTable(baseId, {
          name: 'paste-by-id-source-fields',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Score', type: FieldType.Number },
            { name: 'Note', type: FieldType.SingleLineText },
          ],
          records: [],
        });
        const targetTable = await createTable(baseId, {
          name: 'paste-by-id-create-fields',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [],
        });

        try {
          const [targetNameField] = targetTable.fields;
          const result = await pasteByIdWithCanary(
            targetTable.id,
            {
              viewId: targetTable.views[0].id,
              selection: {
                recordIds: [],
                fieldIds: [targetNameField.id],
              },
              content: [
                ['row-1', 10, 'note-1'],
                ['row-2', 20, 'note-2'],
              ],
              header: sourceTable.fields,
            },
            useV2
          );

          expect(result.data.createdRecordIds).toHaveLength(2);
          expect(result.data.createdFieldIds).toHaveLength(2);
          expect(result.data.pastedRecordIds).toEqual(result.data.createdRecordIds);
          expect(result.data.pastedFieldIds).toEqual([
            targetNameField.id,
            ...(result.data.createdFieldIds ?? []),
          ]);

          const fieldsAfter = (await getFields(targetTable.id, { viewId: targetTable.views[0].id }))
            .data;
          const createdFieldsById = Object.fromEntries(
            fieldsAfter
              .filter((field) => result.data.createdFieldIds?.includes(field.id))
              .map((field) => [field.id, field])
          );
          const [scoreFieldId, noteFieldId] = result.data.createdFieldIds as [string, string];
          expect(createdFieldsById[scoreFieldId].name).toBe('Score');
          expect(createdFieldsById[scoreFieldId].type).toBe(FieldType.Number);
          expect(createdFieldsById[noteFieldId].name).toBe('Note');

          const { data } = await getRecordsWithCanary(
            targetTable.id,
            { viewId: targetTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const createdRows = data.records.filter((record) =>
            result.data.createdRecordIds?.includes(record.id)
          );
          expect(createdRows.map((record) => record.fields[targetNameField.id])).toEqual([
            'row-1',
            'row-2',
          ]);
          expect(createdRows.map((record) => record.fields[scoreFieldId])).toEqual([10, 20]);
          expect(createdRows.map((record) => record.fields[noteFieldId])).toEqual([
            'note-1',
            'note-2',
          ]);
        } finally {
          await permanentDeleteTable(baseId, targetTable.id);
          await permanentDeleteTable(baseId, sourceTable.id);
        }
      }
    );

    it.each(modes)('paste-by-id returns created select choice ids ($label)', async ({ useV2 }) => {
      const idTable = await createTable(baseId, {
        name: 'paste-by-id-created-choice',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: {
              choices: [{ name: 'Todo', color: Colors.Orange }],
            },
          },
          {
            name: 'Labels',
            type: FieldType.MultipleSelect,
            options: { choices: [{ name: 'Existing', color: Colors.Orange }] },
          },
        ],
        records: [{ fields: { Name: 'A', Status: 'Todo' } }],
      });

      try {
        const [, status, labels] = idTable.fields;
        const selfLink = await createField(idTable.id, {
          name: 'Related',
          type: FieldType.Link,
          options: { foreignTableId: idTable.id, relationship: Relationship.ManyOne },
        });
        const statusLookup = await createField(idTable.id, {
          name: 'Related status',
          type: FieldType.SingleSelect,
          isLookup: true,
          lookupOptions: {
            foreignTableId: idTable.id,
            linkFieldId: selfLink.id,
            lookupFieldId: status.id,
          },
        });
        const selection = {
          recordIds: [idTable.records[0].id],
          fieldIds: [status.id, labels.id, statusLookup.id],
        };
        const paste = (content: string[][]) =>
          pasteByIdWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, selection, content },
            useV2
          );

        const { data, headers } = await paste([
          ['In Progress', 'Existing', ''],
          ['Todo', 'New label', ''],
        ]);
        expect(headers['x-teable-v2']).toBe(String(useV2));
        expect(data.createdRecordIds).toHaveLength(1);
        expect(data.selection).toEqual({
          recordIds: [...selection.recordIds, ...data.createdRecordIds!],
          fieldIds: selection.fieldIds,
        });
        const repeat = await paste([['In Progress', 'New label', '']]);
        expect(repeat.headers['x-teable-v2']).toBe(String(useV2));
        expect(repeat.data.createdChoiceIdsByFieldId).toBeUndefined();

        const { data: fields } = await axios.get<IFieldVo[]>(
          urlBuilder(GET_FIELD_LIST, { tableId: idTable.id }),
          { headers: { [X_CANARY_HEADER]: String(useV2) } }
        );
        const choiceId = (fieldId: string, name: string) => {
          const field = fields.find(({ id }) => id === fieldId)!;
          return (field.options as ISelectFieldOptions).choices.find(
            (choice) => choice.name === name
          )!.id;
        };
        expect(data.createdChoiceIdsByFieldId).toEqual({
          [status.id]: [choiceId(status.id, 'In Progress')],
          [labels.id]: [choiceId(labels.id, 'New label')],
        });
      } finally {
        await permanentDeleteTable(baseId, idTable.id);
      }
    });

    it.each(modes)(
      'paste-by-id create-only keeps Teable paste behavior without filter defaults ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-no-filter-defaults',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
          ],
          records: [],
        });

        try {
          const [nameField, statusField] = idTable.fields;
          await updateViewFilter(idTable.id, idTable.views[0].id, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'Default Status',
                },
              ],
            },
          });

          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [],
                fieldIds: [nameField.id],
              },
              content: [['created-without-default']],
              header: [nameField],
            },
            useV2
          );

          expect(result.data.createdRecordIds).toHaveLength(1);

          const recordsAfter = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const createdRecord = recordsAfter.data.records.find(
            (record) => record.id === result.data.createdRecordIds?.[0]
          );
          expect(createdRecord?.fields[nameField.id]).toBe('created-without-default');
          expect(createdRecord?.fields[statusField.id] ?? null).toBeNull();
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id create-only keeps Teable field default values ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-field-defaults',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleLineText,
              options: { defaultValue: 'Default Status' },
            },
          ],
          records: [],
        });

        try {
          const [nameField, statusField] = idTable.fields;
          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [],
                fieldIds: [nameField.id],
              },
              content: [['created-with-field-default']],
              header: [nameField],
            },
            useV2
          );

          expect(result.data.createdRecordIds).toHaveLength(1);

          const recordsAfter = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const createdRecord = recordsAfter.data.records.find(
            (record) => record.id === result.data.createdRecordIds?.[0]
          );
          expect(createdRecord?.fields[nameField.id]).toBe('created-with-field-default');
          expect(createdRecord?.fields[statusField.id]).toBe('Default Status');
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id treats empty record ids as create-only target ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-empty-record-ids',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'A' } }],
        });

        try {
          const [nameField] = idTable.fields;
          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [],
                fieldIds: [nameField.id],
              },
              content: [['row-1'], ['row-2']],
              header: [nameField],
            },
            useV2
          );

          expect(result.data.createdRecordIds).toHaveLength(2);
          expect(result.data.selection.recordIds).toEqual(result.data.createdRecordIds);

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          expect(data.records.some((record) => record.fields[nameField.id] === 'A')).toBe(true);
          expect(data.records.some((record) => record.fields[nameField.id] === 'row-1')).toBe(true);
          expect(data.records.some((record) => record.fields[nameField.id] === 'row-2')).toBe(true);
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id pastes into a whole selected column with query scope and exclude ids ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-column',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'A', Status: 'old-a' } },
            { fields: { Name: 'B', Status: 'keep-b' } },
            { fields: { Name: 'C', Status: 'old-c' } },
          ],
        });

        try {
          const statusFieldId = idTable.fields.find((field) => field.name === 'Status')!.id;
          await pasteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                fieldIds: [statusFieldId],
                excludeRecordIds: [idTable.records[1].id],
              },
              content: 'new-a\nnew-c',
            },
            useV2
          );

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const fieldsById = Object.fromEntries(
            data.records.map((record) => [record.id, record.fields[statusFieldId]])
          );
          expect(fieldsById[idTable.records[0].id]).toBe('new-a');
          expect(fieldsById[idTable.records[1].id]).toBe('keep-b');
          expect(fieldsById[idTable.records[2].id]).toBe('new-c');
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'clear-by-id clears a whole selected column with query scope and exclude ids ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'clear-by-id',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'A', Status: 'clear-a' } },
            { fields: { Name: 'B', Status: 'keep-b' } },
            { fields: { Name: 'C', Status: 'clear-c' } },
          ],
        });

        try {
          const statusFieldId = idTable.fields.find((field) => field.name === 'Status')!.id;
          await clearByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                fieldIds: [statusFieldId],
                excludeRecordIds: [idTable.records[1].id],
              },
            },
            useV2
          );

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const fieldsById = Object.fromEntries(
            data.records.map((record) => [record.id, record.fields[statusFieldId] ?? null])
          );
          expect(fieldsById[idTable.records[0].id]).toBeNull();
          expect(fieldsById[idTable.records[1].id]).toBe('keep-b');
          expect(fieldsById[idTable.records[2].id]).toBeNull();
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'clear-by-id clears whole selected rows with query field scope ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'clear-by-id-row',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Status', type: FieldType.SingleLineText },
            { name: 'Note', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'A', Status: 'clear-a', Note: 'note-a' } },
            { fields: { Name: 'B', Status: 'keep-b', Note: 'keep-note-b' } },
            { fields: { Name: 'C', Status: 'clear-c', Note: 'note-c' } },
          ],
        });

        try {
          const statusFieldId = idTable.fields.find((field) => field.name === 'Status')!.id;
          const noteFieldId = idTable.fields.find((field) => field.name === 'Note')!.id;
          await clearByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                recordIds: [idTable.records[0].id, idTable.records[2].id],
              },
            },
            useV2
          );

          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const fieldsById = Object.fromEntries(
            data.records.map((record) => [record.id, record.fields])
          );
          expect(fieldsById[idTable.records[0].id][statusFieldId] ?? null).toBeNull();
          expect(fieldsById[idTable.records[0].id][noteFieldId] ?? null).toBeNull();
          expect(fieldsById[idTable.records[1].id][statusFieldId]).toBe('keep-b');
          expect(fieldsById[idTable.records[1].id][noteFieldId]).toBe('keep-note-b');
          expect(fieldsById[idTable.records[2].id][statusFieldId] ?? null).toBeNull();
          expect(fieldsById[idTable.records[2].id][noteFieldId] ?? null).toBeNull();
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'delete-by-id deletes query-selected rows except excluded ids ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'delete-by-id',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [
            { fields: { Name: 'A' } },
            { fields: { Name: 'B' } },
            { fields: { Name: 'C' } },
          ],
        });

        try {
          const result = await deleteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {
                excludeRecordIds: [idTable.records[1].id],
              },
            },
            useV2
          );

          expect(result.data.ids).toEqual([idTable.records[0].id, idTable.records[2].id]);
          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          expect(data.records.map((record) => record.id)).toEqual([idTable.records[1].id]);
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'by-id mutations follow saved view filter and sort for query-scoped rows ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'by-id-saved-view-filter-sort',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Value', type: FieldType.Number },
            { name: 'Marker', type: FieldType.SingleLineText },
            { name: 'Note', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'RecordA', Value: 100, Marker: 'old-a', Note: 'note-a' } },
            { fields: { Name: 'RecordB', Value: 200, Marker: 'old-b', Note: 'note-b' } },
            { fields: { Name: 'RecordC', Value: 300, Marker: 'old-c', Note: 'note-c' } },
            { fields: { Name: 'RecordD', Value: 400, Marker: 'old-d', Note: 'note-d' } },
            { fields: { Name: 'RecordE', Value: 500, Marker: 'old-e', Note: 'note-e' } },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const nameField = idTable.fields.find((field) => field.name === 'Name')!;
          const valueField = idTable.fields.find((field) => field.name === 'Value')!;
          const markerField = idTable.fields.find((field) => field.name === 'Marker')!;
          const noteField = idTable.fields.find((field) => field.name === 'Note')!;

          await updateViewSort(idTable.id, viewId, {
            sort: {
              sortObjs: [{ fieldId: valueField.id, order: SortFunc.Desc }],
              manualSort: false,
            },
          });
          await updateViewFilter(idTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: valueField.id,
                  operator: 'isGreaterEqual',
                  value: 200,
                },
              ],
            },
          });

          const visibleBefore = await getRecordsWithCanary(
            idTable.id,
            { viewId, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          expect(visibleBefore.data.records.map((record) => record.fields[nameField.id])).toEqual([
            'RecordE',
            'RecordD',
            'RecordC',
            'RecordB',
          ]);

          const pasteResult = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId,
              selection: {
                fieldIds: [markerField.id],
              },
              content: 'paste-e\npaste-d\npaste-c\npaste-b',
            },
            useV2
          );
          expect(pasteResult.data.selection.recordIds).toEqual(
            visibleBefore.data.records.map((record) => record.id)
          );

          await clearByIdWithCanary(
            idTable.id,
            {
              viewId,
              selection: {
                fieldIds: [noteField.id],
              },
            },
            useV2
          );

          const recordDId = idTable.records.find((record) => record.fields.Name === 'RecordD')!.id;
          const deleteResult = await deleteByIdWithCanary(
            idTable.id,
            {
              viewId,
              selection: {
                excludeRecordIds: [recordDId],
              },
            },
            useV2
          );
          expect(deleteResult.data.ids).toEqual(
            visibleBefore.data.records
              .filter((record) => record.id !== recordDId)
              .map((record) => record.id)
          );

          const recordsAfter = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const fieldsByName = Object.fromEntries(
            recordsAfter.data.records.map((record) => [record.fields[nameField.id], record.fields])
          );
          expect(Object.keys(fieldsByName)).toEqual(['RecordA', 'RecordD']);
          expect(fieldsByName.RecordA[markerField.id]).toBe('old-a');
          expect(fieldsByName.RecordA[noteField.id]).toBe('note-a');
          expect(fieldsByName.RecordD[markerField.id]).toBe('paste-d');
          expect(fieldsByName.RecordD[noteField.id] ?? null).toBeNull();
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'by-id mutations respect search hide-not-match query scope ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'by-id-search-hide-not-match',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Marker', type: FieldType.SingleLineText },
            { name: 'Note', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Name: 'Alpha', Marker: 'old-alpha', Note: 'note-alpha' } },
            { fields: { Name: 'target-one', Marker: 'old-one', Note: 'note-one' } },
            { fields: { Name: 'Bravo', Marker: 'old-bravo', Note: 'note-bravo' } },
            { fields: { Name: 'target-two', Marker: 'old-two', Note: 'note-two' } },
            { fields: { Name: 'Charlie', Marker: 'old-charlie', Note: 'note-charlie' } },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const nameField = idTable.fields.find((field) => field.name === 'Name')!;
          const markerField = idTable.fields.find((field) => field.name === 'Marker')!;
          const noteField = idTable.fields.find((field) => field.name === 'Note')!;
          const targetTwoId = idTable.records.find((record) => {
            return record.fields.Name === 'target-two';
          })!.id;

          const pasteResult = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId,
              search: ['target', '', true],
              selection: {
                fieldIds: [markerField.id],
              },
              content: 'paste-one\npaste-two',
            },
            useV2
          );
          expect(pasteResult.data.selection.recordIds).toEqual([
            idTable.records[1].id,
            idTable.records[3].id,
          ]);

          await clearByIdWithCanary(
            idTable.id,
            {
              viewId,
              search: ['target', '', true],
              selection: {
                fieldIds: [noteField.id],
              },
            },
            useV2
          );

          const deleteResult = await deleteByIdWithCanary(
            idTable.id,
            {
              viewId,
              search: ['target', '', true],
              selection: {
                excludeRecordIds: [targetTwoId],
              },
            },
            useV2
          );
          expect(deleteResult.data.ids).toEqual([idTable.records[1].id]);

          const recordsAfter = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const fieldsByName = Object.fromEntries(
            recordsAfter.data.records.map((record) => [record.fields[nameField.id], record.fields])
          );
          expect(Object.keys(fieldsByName)).toEqual(['Alpha', 'Bravo', 'target-two', 'Charlie']);
          expect(fieldsByName.Alpha[markerField.id]).toBe('old-alpha');
          expect(fieldsByName.Alpha[noteField.id]).toBe('note-alpha');
          expect(fieldsByName.Bravo[markerField.id]).toBe('old-bravo');
          expect(fieldsByName.Bravo[noteField.id]).toBe('note-bravo');
          expect(fieldsByName['target-two'][markerField.id]).toBe('paste-two');
          expect(fieldsByName['target-two'][noteField.id] ?? null).toBeNull();
          expect(fieldsByName.Charlie[markerField.id]).toBe('old-charlie');
          expect(fieldsByName.Charlie[noteField.id]).toBe('note-charlie');
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id follows saved grouped and sorted view order for query-scoped rows ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-saved-view-matrix',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
            { name: 'Marker', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Title: 'A-01', Status: 'GroupA', Marker: 'old-a01' } },
            { fields: { Title: 'A-02', Status: 'GroupA', Marker: 'old-a02' } },
            { fields: { Title: 'B-01', Status: 'GroupB', Marker: 'old-b01' } },
            { fields: { Title: 'B-02', Status: 'GroupB', Marker: 'old-b02' } },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const titleField = idTable.fields.find((field) => field.name === 'Title')!;
          const statusField = idTable.fields.find((field) => field.name === 'Status')!;
          const markerField = idTable.fields.find((field) => field.name === 'Marker')!;

          await updateViewGroup(idTable.id, viewId, {
            group: [{ fieldId: statusField.id, order: SortFunc.Asc }],
          });
          await updateViewSort(idTable.id, viewId, {
            sort: {
              sortObjs: [{ fieldId: titleField.id, order: SortFunc.Desc }],
              manualSort: false,
            },
          });

          const visibleBefore = await getRecordsWithCanary(
            idTable.id,
            { viewId, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          const visibleTitles = visibleBefore.data.records.map(
            (record) => record.fields[titleField.id] as string
          );
          expect(visibleTitles).toEqual(expect.arrayContaining(['A-01', 'A-02', 'B-01', 'B-02']));
          expect(visibleTitles).toHaveLength(4);

          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId,
              selection: {
                fieldIds: [markerField.id],
              },
              content: visibleTitles.map((title) => `paste-${title.toLowerCase()}`).join('\n'),
            },
            useV2
          );

          expect(result.data.selection.recordIds).toEqual(
            visibleBefore.data.records.map((record) => record.id)
          );
          expect(result.data.selection.fieldIds).toEqual([markerField.id]);

          const allRecords = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const markerByTitle = Object.fromEntries(
            allRecords.data.records.map((record) => [
              record.fields[titleField.id],
              record.fields[markerField.id],
            ])
          );
          visibleTitles.forEach((title) => {
            expect(markerByTitle[title]).toBe(`paste-${title.toLowerCase()}`);
          });
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'paste-by-id follows personal grouped query and collapsed groups for query-scoped rows ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'paste-by-id-personal-view-matrix',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
            { name: 'Marker', type: FieldType.SingleLineText },
          ],
          records: [
            { fields: { Title: 'A-01', Status: 'GroupA', Marker: 'old-a01' } },
            { fields: { Title: 'A-02', Status: 'GroupA', Marker: 'old-a02' } },
            { fields: { Title: 'B-01', Status: 'GroupB', Marker: 'old-b01' } },
            { fields: { Title: 'B-02', Status: 'GroupB', Marker: 'old-b02' } },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const titleField = idTable.fields.find((field) => field.name === 'Title')!;
          const statusField = idTable.fields.find((field) => field.name === 'Status')!;
          const markerField = idTable.fields.find((field) => field.name === 'Marker')!;

          await updateViewSort(idTable.id, viewId, {
            sort: {
              sortObjs: [{ fieldId: titleField.id, order: SortFunc.Desc }],
              manualSort: false,
            },
          });
          await updateViewFilter(idTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'GroupA',
                },
              ],
            },
          });

          const personalFilter: NonNullable<IGetRecordsRo['filter']> = {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: statusField.id,
                operator: 'isAnyOf',
                value: ['GroupA', 'GroupB'],
              },
            ],
          };
          const personalGroupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
          const personalOrderBy = [{ fieldId: titleField.id, order: SortFunc.Asc }] as const;

          const groupedResult = await getRecordsWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              fieldKeyType: FieldKeyType.Id,
              includeQueryExtra: true,
            },
            useV2
          );
          expect(groupedResult.data.records.map((record) => record.fields[titleField.id])).toEqual([
            'A-01',
            'A-02',
            'B-01',
            'B-02',
          ]);
          const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
            (point) => point.type === 0 && 'id' in point
          );
          expect(firstGroupHeader).toBeDefined();
          const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];

          const result = await pasteByIdWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              collapsedGroupIds,
              selection: {
                fieldIds: [markerField.id],
              },
              content: 'paste-b01\npaste-b02',
            },
            useV2
          );

          const allRecords = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const markerByTitle = Object.fromEntries(
            allRecords.data.records.map((record) => [
              record.fields[titleField.id],
              record.fields[markerField.id],
            ])
          );
          expect(result.data.selection.recordIds).toHaveLength(2);
          expect(markerByTitle).toMatchObject({
            'A-01': 'old-a01',
            'A-02': 'old-a02',
            'B-01': 'paste-b01',
            'B-02': 'paste-b02',
          });
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'clear-by-id uses personal projection over saved hidden fields for query-scoped fields ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'clear-by-id-personal-projection-matrix',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
            { name: 'Marker', type: FieldType.SingleLineText },
            { name: 'PersonalOnly', type: FieldType.SingleLineText },
          ],
          records: [
            {
              fields: {
                Title: 'A-01',
                Status: 'GroupA',
                Marker: 'marker-a01',
                PersonalOnly: 'personal-a01',
              },
            },
            {
              fields: {
                Title: 'A-02',
                Status: 'GroupA',
                Marker: 'marker-a02',
                PersonalOnly: 'personal-a02',
              },
            },
            {
              fields: {
                Title: 'B-01',
                Status: 'GroupB',
                Marker: 'marker-b01',
                PersonalOnly: 'personal-b01',
              },
            },
            {
              fields: {
                Title: 'B-02',
                Status: 'GroupB',
                Marker: 'marker-b02',
                PersonalOnly: 'personal-b02',
              },
            },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const titleField = idTable.fields.find((field) => field.name === 'Title')!;
          const statusField = idTable.fields.find((field) => field.name === 'Status')!;
          const markerField = idTable.fields.find((field) => field.name === 'Marker')!;
          const personalField = idTable.fields.find((field) => field.name === 'PersonalOnly')!;

          await updateViewColumnMeta(idTable.id, viewId, [
            {
              fieldId: personalField.id,
              columnMeta: {
                hidden: true,
              },
            },
          ]);
          await updateViewFilter(idTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'GroupA',
                },
              ],
            },
          });

          const personalFilter: NonNullable<IGetRecordsRo['filter']> = {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: statusField.id,
                operator: 'isAnyOf',
                value: ['GroupA', 'GroupB'],
              },
            ],
          };
          const personalGroupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
          const personalOrderBy = [{ fieldId: titleField.id, order: SortFunc.Asc }] as const;
          const personalProjection = [personalField.id, markerField.id];

          const groupedResult = await getRecordsWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              projection: personalProjection,
              fieldKeyType: FieldKeyType.Id,
              includeQueryExtra: true,
            },
            useV2
          );
          const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
            (point) => point.type === 0 && 'id' in point
          );
          expect(firstGroupHeader).toBeDefined();
          const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];

          await clearByIdWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              projection: personalProjection,
              collapsedGroupIds,
              selection: {},
            },
            useV2
          );

          const allRecords = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          const fieldsByTitle = Object.fromEntries(
            allRecords.data.records.map((record) => [record.fields[titleField.id], record.fields])
          );
          expect(fieldsByTitle['A-01'][statusField.id]).toBe('GroupA');
          expect(fieldsByTitle['A-01'][markerField.id]).toBe('marker-a01');
          expect(fieldsByTitle['A-01'][personalField.id]).toBe('personal-a01');
          expect(fieldsByTitle['A-02'][markerField.id]).toBe('marker-a02');
          expect(fieldsByTitle['A-02'][personalField.id]).toBe('personal-a02');
          expect(fieldsByTitle['B-01'][statusField.id]).toBe('GroupB');
          expect(fieldsByTitle['B-01'][markerField.id] ?? null).toBeNull();
          expect(fieldsByTitle['B-01'][personalField.id] ?? null).toBeNull();
          expect(fieldsByTitle['B-02'][markerField.id] ?? null).toBeNull();
          expect(fieldsByTitle['B-02'][personalField.id] ?? null).toBeNull();
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'delete-by-id uses personal grouped query and collapsed groups for query-scoped rows ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'delete-by-id-personal-view-matrix',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            {
              name: 'Status',
              type: FieldType.SingleSelect,
              options: {
                choices: [
                  { name: 'GroupA', color: Colors.Blue },
                  { name: 'GroupB', color: Colors.Green },
                ],
              },
            },
          ],
          records: [
            { fields: { Title: 'A-01', Status: 'GroupA' } },
            { fields: { Title: 'A-02', Status: 'GroupA' } },
            { fields: { Title: 'B-01', Status: 'GroupB' } },
            { fields: { Title: 'B-02', Status: 'GroupB' } },
          ],
        });

        try {
          const viewId = idTable.views[0].id;
          const titleField = idTable.fields.find((field) => field.name === 'Title')!;
          const statusField = idTable.fields.find((field) => field.name === 'Status')!;

          await updateViewFilter(idTable.id, viewId, {
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'is',
                  value: 'GroupA',
                },
              ],
            },
          });

          const personalFilter: NonNullable<IGetRecordsRo['filter']> = {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: statusField.id,
                operator: 'isAnyOf',
                value: ['GroupA', 'GroupB'],
              },
            ],
          };
          const personalGroupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
          const personalOrderBy = [{ fieldId: titleField.id, order: SortFunc.Asc }] as const;
          const groupedResult = await getRecordsWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              fieldKeyType: FieldKeyType.Id,
              includeQueryExtra: true,
            },
            useV2
          );
          const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
            (point) => point.type === 0 && 'id' in point
          );
          expect(firstGroupHeader).toBeDefined();
          const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];
          const b02RecordId = idTable.records.find((record) => {
            return record.fields.Title === 'B-02';
          })!.id;

          const result = await deleteByIdWithCanary(
            idTable.id,
            {
              viewId,
              ignoreViewQuery: true,
              filter: personalFilter,
              groupBy: [...personalGroupBy],
              orderBy: [...personalOrderBy],
              collapsedGroupIds,
              selection: {
                excludeRecordIds: [b02RecordId],
              },
            },
            useV2
          );

          expect(result.data.ids).toHaveLength(1);
          const recordsAfter = await getRecordsWithCanary(
            idTable.id,
            { fieldKeyType: FieldKeyType.Id, ignoreViewQuery: true },
            useV2
          );
          expect(recordsAfter.data.records.map((record) => record.fields[titleField.id])).toEqual([
            'A-01',
            'A-02',
            'B-02',
          ]);
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );

    it.each(modes)(
      'delete-by-id deletes the whole table when using query scope without exclusions ($label)',
      async ({ useV2 }) => {
        const idTable = await createTable(baseId, {
          name: 'delete-by-id-all',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [
            { fields: { Name: 'A' } },
            { fields: { Name: 'B' } },
            { fields: { Name: 'C' } },
          ],
        });

        try {
          const result = await deleteByIdWithCanary(
            idTable.id,
            {
              viewId: idTable.views[0].id,
              selection: {},
            },
            useV2
          );

          expect(result.data.ids).toEqual(idTable.records.map((record) => record.id));
          const { data } = await getRecordsWithCanary(
            idTable.id,
            { viewId: idTable.views[0].id, fieldKeyType: FieldKeyType.Id },
            useV2
          );
          expect(data.records).toHaveLength(0);
        } finally {
          await permanentDeleteTable(baseId, idTable.id);
        }
      }
    );
  });

  describe('api/table/:tableId/selection/delete-stream (SSE)', () => {
    it('restores every record when undo immediately follows a multi-chunk delete stream', async () => {
      const recordCount = 201;
      const streamTable = await createTable(baseId, {
        name: 'delete-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: Array.from({ length: recordCount }, (_, i) => ({
          fields: { name: `stream-${i}`, number: i },
        })),
      });

      try {
        const windowId = `win-${streamTable.id}`;
        const { progressEvents, doneEvent, errorEvents } = await deleteStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, recordCount - 1]],
          },
          true,
          windowId
        );
        expect((await getRecords(streamTable.id)).data.records).toHaveLength(0);
        const undoResponse = await axios.post<string>(
          `/table/${streamTable.id}/undo-redo/undo-stream`,
          undefined,
          {
            headers: { 'X-Window-Id': windowId, [X_CANARY_HEADER]: 'true' },
            responseType: 'text',
          }
        );
        const undoEvents = undoResponse.data
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .map((line) => JSON.parse(line.slice(6)));

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent?.data.deletedRecordIds).toEqual(
          streamTable.records.map((record) => record.id)
        );
        expect(progressEvents.some((event) => event.totalCount === recordCount)).toBe(true);
        expect(progressEvents.some((event) => event.deletedCount === 200)).toBe(true);
        expect(undoEvents.at(-1)).toMatchObject({
          id: 'done',
          status: 'fulfilled',
          engine: 'v2',
          recordRestore: { requested: recordCount, restored: recordCount, permanentlyCleared: 0 },
        });
        const restored = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
          take: recordCount,
        });
        expect(restored.data.records.map((record) => record.id).sort()).toEqual(
          streamTable.records.map((record) => record.id).sort()
        );
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('[Y6532] reset waits for undo across committed chunks and preserves a later delete', async () => {
      const fixture = await createTable(baseId, {
        name: 'Undo admitted before reset',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: Array.from({ length: 202 }, (_, i) => ({ fields: { Title: `row-${i}` } })),
      });
      const tableId = fixture.id;
      const windowId = `win-${tableId}`;
      const container = await app.get(V2ContainerService).getContainerForTable(tableId);
      const store = container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
      const db = await app.get(DataDbClientManager).dataPrismaForTable(tableId);
      const release = Promise.withResolvers<void>();
      const mark = store.markProgress.bind(store);
      const pending: Promise<unknown>[] = [];
      let paused = false;
      const checkpoint = vi
        .spyOn(store, 'markProgress')
        .mockImplementation(async (scope, token, index) => {
          const result = await mark(scope, token, index);
          if (scope.tableId.toString() === tableId && !paused && result.isOk()) {
            paused = true;
            await release.promise;
          }
          return result;
        });
      try {
        const original = fixture.records.slice(0, 201).map(({ id }) => id);
        const stream = { viewId: fixture.views[0].id, type: RangeType.Rows };
        const removed = await deleteStreamWithCanary(
          tableId,
          { ...stream, ranges: [[0, 200]] },
          true,
          windowId
        );
        expect(removed.doneEvent?.data.deletedRecordIds).toEqual(original);
        const undo = axios.post(`/table/${tableId}/undo-redo/undo`, undefined, {
          headers: { 'X-Window-Id': windowId, [X_CANARY_HEADER]: 'true' },
        });
        pending.push(undo);
        await vi.waitFor(() => expect(paused).toBe(true), { timeout: 10000 });
        const resetKey = `reset-${tableId}`;
        const resetOptions = {
          params: { resourceType: 'table', resourceId: tableId },
          headers: { 'Idempotency-Key': resetKey },
        };
        const reset = axios.delete('/trash/reset-items', resetOptions);
        pending.push(reset);
        await vi.waitFor(
          async () => {
            const action = await db.recordTrashAction.findUnique({
              where: { tableId_id: { tableId, id: resetKey } },
            });
            expect(action?.state).toBe('waiting');
          },
          { timeout: 10000 }
        );
        const laterWindow = `later-${tableId}`;
        const last = fixture.records[201]!.id;
        await axios.delete(`/table/${tableId}/record/${last}`, {
          headers: { 'X-Window-Id': laterWindow, [X_CANARY_HEADER]: 'true' },
        });
        release.resolve();
        expect((await undo).data.recordRestore).toMatchObject({
          requested: 201,
          restored: 201,
          permanentlyCleared: 0,
        });
        await reset;
        await axios.delete('/trash/reset-items', resetOptions);
        expect(
          (await getRecords(tableId, { take: 202 })).data.records.map(({ id }) => id).sort()
        ).toEqual([...original].sort());
        const restored = await axios.post(`/table/${tableId}/undo-redo/undo`, undefined, {
          headers: { 'X-Window-Id': laterWindow, [X_CANARY_HEADER]: 'true' },
        });
        expect(restored.data.recordRestore).toMatchObject({
          requested: 1,
          restored: 1,
          permanentlyCleared: 0,
        });
        expect((await getRecord(tableId, last)).id).toBe(last);
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
        checkpoint.mockRestore();
        await permanentDeleteTable(baseId, tableId);
      }
    });

    it('[Y6532] reports permanently cleared records when reset finishes before undo', async () => {
      const fixture = await createTable(baseId, {
        name: 'Ordered trash reset',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'restore candidate' } }, { fields: { Title: 'unaffected' } }],
      });
      try {
        const windowId = `win-${fixture.id}`;
        const { doneEvent } = await deleteStreamWithCanary(
          fixture.id,
          {
            viewId: fixture.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 0]],
          },
          true,
          windowId
        );
        expect(doneEvent?.data.deletedRecordIds).toEqual([fixture.records[0]!.id]);
        const reset = {
          params: { resourceType: 'table', resourceId: fixture.id },
          headers: { 'Idempotency-Key': `reset-${fixture.id}` },
        };
        await axios.delete('/trash/reset-items', reset);
        const result = await axios.post(`/table/${fixture.id}/undo-redo/undo`, undefined, {
          headers: {
            'X-Window-Id': windowId,
            'Idempotency-Key': `undo-${fixture.id}`,
            [X_CANARY_HEADER]: 'true',
          },
        });
        expect(result.data).toMatchObject({
          status: 'unavailable',
          recordRestore: {
            requested: 1,
            restored: 0,
            permanentlyCleared: 1,
            alreadyPresent: 0,
            unknown: 0,
          },
        });
        expect((await getRecords(fixture.id)).data.records.map(({ id }) => id)).toEqual([
          fixture.records[1]!.id,
        ]);
        const later = await deleteStreamWithCanary(
          fixture.id,
          {
            viewId: fixture.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 0]],
          },
          true,
          windowId
        );
        expect(later.doneEvent?.data.deletedRecordIds).toEqual([fixture.records[1]!.id]);
        await axios.delete('/trash/reset-items', reset);
        const retry = await axios.post(`/table/${fixture.id}/undo-redo/undo`, undefined, {
          headers: {
            'X-Window-Id': windowId,
            'Idempotency-Key': `undo-${fixture.id}`,
            [X_CANARY_HEADER]: 'true',
          },
        });
        expect(retry.data).toEqual(result.data);
        const recovered = await axios.post(`/table/${fixture.id}/undo-redo/undo`, undefined, {
          headers: { 'X-Window-Id': windowId, [X_CANARY_HEADER]: 'true' },
        });
        expect(recovered.data.recordRestore).toMatchObject({ restored: 1, permanentlyCleared: 0 });
        expect((await getRecords(fixture.id)).data.records.map(({ id }) => id)).toEqual([
          fixture.records[1]!.id,
        ]);
      } finally {
        await permanentDeleteTable(baseId, fixture.id);
      }
    });

    it('should expose stream response headers for v2 delete', async () => {
      const streamTable = await createTable(baseId, {
        name: 'delete-stream-headers',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: [{ fields: { name: 'stream-headers-1' } }],
      });

      try {
        const { headers } = await deleteStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 0]],
          },
          true
        );

        expect(headers.contentType).toContain('text/event-stream');
        expect(headers.xAccelBuffering).toBe('no');
        expect(headers.xTeableV2).toBe('true');
        expect(headers.xTeableV2Feature).toBe('deleteRecord');
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should allow delete-stream when v2 canary is disabled and fall back to v1 synchronous delete', async () => {
      const streamTable = await createTable(baseId, {
        name: 'delete-stream-v1-fallback',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-v1-1', number: 1 } },
          { fields: { name: 'stream-v1-2', number: 2 } },
          { fields: { name: 'stream-v1-3', number: 3 } },
        ],
      });

      try {
        const { progressEvents, doneEvent, errorEvents } = await deleteStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 2]],
          },
          false
        );

        expect(errorEvents).toHaveLength(0);
        expect(progressEvents.length).toBeGreaterThan(0);
        expect(progressEvents[0]).toMatchObject({
          phase: 'preparing',
          deletedCount: 0,
        });
        expect(progressEvents.at(-1)).toMatchObject({
          totalCount: 3,
        });
        expect(doneEvent?.data.deletedRecordIds).toEqual(
          streamTable.records.map((record) => record.id)
        );
        expect(doneEvent?.deletedCount).toBe(3);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(0);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should keep streaming after chunk error events and still deliver the final done event', async () => {
      const streamTable = await createTable(baseId, {
        name: 'delete-stream-partial-error',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-error-1', number: 1 } },
          { fields: { name: 'stream-error-2', number: 2 } },
          { fields: { name: 'stream-error-3', number: 3 } },
        ],
      });

      const recordOpenApiV2Service = app.get(RecordOpenApiV2Service);
      const deleteByRangeStreamSpy = vi
        .spyOn(recordOpenApiV2Service, 'deleteByRangeStream')
        .mockImplementation(async () => {
          return (async function* () {
            yield {
              id: 'progress',
              phase: 'deleting',
              batchIndex: 0,
              totalCount: 3,
              deletedCount: 1,
              batchDeletedCount: 1,
            };
            yield {
              id: 'error',
              phase: 'deleting',
              batchIndex: 1,
              totalCount: 3,
              deletedCount: 1,
              recordIds: [streamTable.records[1]!.id],
              message: 'chunk 2 failed',
              code: 'unexpected',
            };
            yield {
              id: 'done',
              totalCount: 3,
              deletedCount: 2,
              data: {
                deletedCount: 2,
                deletedRecordIds: [streamTable.records[0]!.id, streamTable.records[2]!.id],
              },
            };
          })();
        });

      try {
        const { progressEvents, doneEvent, errorEvents } = await deleteStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 2]],
          },
          true
        );

        expect(progressEvents).toHaveLength(1);
        expect(errorEvents).toEqual([
          {
            id: 'error',
            message: 'chunk 2 failed',
            batchIndex: 1,
            phase: 'deleting',
            recordIds: [streamTable.records[1]!.id],
          },
        ]);
        expect(doneEvent).toMatchObject({
          id: 'done',
          deletedCount: 2,
          data: {
            deletedRecordIds: [streamTable.records[0]!.id, streamTable.records[2]!.id],
          },
        });
      } finally {
        deleteByRangeStreamSpy.mockRestore();
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });
  });

  describe('api/table/:tableId/selection/clear-stream (SSE)', () => {
    it('should stream v2 clear progress and clear the selected cells', async () => {
      const streamTable = await createTable(baseId, {
        name: 'clear-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-1', number: 1 } },
          { fields: { name: 'stream-2', number: 2 } },
          { fields: { name: 'stream-3', number: 3 } },
        ],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;
        const numberFieldId = streamTable.fields.find((field) => field.name === 'number')!.id;

        const { progressEvents, doneEvent, errorEvents } = await clearStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 2]],
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent?.processedCount).toBe(3);
        expect(doneEvent?.clearedCount).toBe(3);
        expect(progressEvents.some((event) => event.totalCount === 3)).toBe(true);
        expect(progressEvents.some((event) => event.clearedCount > 0)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(3);
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
        expect(recordsAfter.data.records.map((record) => record.fields[numberFieldId])).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should allow clear-stream when v2 canary is disabled and fall back to v1 clear', async () => {
      const streamTable = await createTable(baseId, {
        name: 'clear-stream-v1-fallback',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-v1-1', number: 1 } },
          { fields: { name: 'stream-v1-2', number: 2 } },
        ],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;

        const { progressEvents, doneEvent, errorEvents } = await clearStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 1]],
          },
          false
        );

        expect(errorEvents).toHaveLength(0);
        expect(progressEvents[0]).toMatchObject({
          phase: 'preparing',
          processedCount: 0,
        });
        expect(doneEvent?.processedCount).toBe(2);
        expect(doneEvent?.clearedCount).toBe(2);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          undefined,
          undefined,
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });
  });

  describe('api/table/:tableId/selection/duplicate-stream (SSE)', () => {
    it('should stream v2 duplicate progress and return the duplicated ids', async () => {
      const streamTable = await createTable(baseId, {
        name: 'duplicate-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-1', number: 1 } },
          { fields: { name: 'stream-2', number: 2 } },
        ],
      });

      try {
        const { progressEvents, doneEvent, errorEvents } = await duplicateStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 1]],
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent?.duplicatedCount).toBe(2);
        expect(doneEvent?.data.duplicatedRecordIds).toHaveLength(2);
        expect(progressEvents.some((event) => event.totalCount === 2)).toBe(true);
        expect(progressEvents.some((event) => event.duplicatedCount > 0)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(4);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should allow duplicate-stream when v2 canary is disabled and fall back to v1 duplication', async () => {
      const streamTable = await createTable(baseId, {
        name: 'duplicate-stream-v1-fallback',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-v1-1', number: 1 } },
          { fields: { name: 'stream-v1-2', number: 2 } },
        ],
      });

      try {
        const { progressEvents, doneEvent, errorEvents } = await duplicateStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            type: RangeType.Rows,
            ranges: [[0, 1]],
          },
          false
        );

        expect(errorEvents).toHaveLength(0);
        expect(progressEvents.length).toBeGreaterThan(0);
        expect(progressEvents[0]).toMatchObject({
          phase: 'preparing',
          duplicatedCount: 0,
        });
        expect(doneEvent?.duplicatedCount).toBe(2);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(4);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });
  });

  describe('api/table/:tableId/selection/paste-stream (SSE)', () => {
    it('should stream v2 paste progress and return the created ids', async () => {
      const streamTable = await createTable(baseId, {
        name: 'paste-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'stream-1', number: 1 } },
          { fields: { name: 'stream-2', number: 2 } },
        ],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;

        const { progressEvents, doneEvent, errorEvents } = await pasteStreamWithCanary(
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            ranges: [
              [0, 0],
              [1, 2],
            ],
            content: [
              ['updated-1', 11],
              ['updated-2', 22],
              ['created-3', 33],
            ],
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent?.processedCount).toBe(3);
        expect(doneEvent?.updatedCount).toBe(2);
        expect(doneEvent?.createdCount).toBe(1);
        expect(doneEvent?.data.createdRecordIds).toHaveLength(1);
        expect(progressEvents.some((event) => event.totalCount === 3)).toBe(true);
        expect(progressEvents.some((event) => event.processedCount > 0)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(3);
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          'updated-1',
          'updated-2',
          'created-3',
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('T3238 should not create rows when v2 paste-stream updates records out of the filtered view', async () => {
      const rowCount = 600;
      const createBatchSize = 200;
      const streamTable = await createTable(baseId, {
        name: 'T3238 paste-stream filtered empty rows',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [],
      });

      try {
        const viewId = streamTable.views[0].id;
        const nameFieldId = streamTable.fields.find((field) => field.name === 'Name')!.id;

        for (let offset = 0; offset < rowCount; offset += createBatchSize) {
          await createRecords(streamTable.id, {
            records: Array.from({ length: Math.min(createBatchSize, rowCount - offset) }, () => ({
              fields: {},
            })),
          });
        }

        await updateViewFilter(streamTable.id, viewId, {
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: nameFieldId,
                operator: 'isEmpty',
                value: null,
              },
            ],
          },
        });

        const filteredRecordsBefore = await getRecords(streamTable.id, {
          viewId,
          fieldKeyType: FieldKeyType.Id,
          take: rowCount,
        });
        expect(filteredRecordsBefore.data.records).toHaveLength(rowCount);

        const { progressEvents, doneEvent, errorEvents } = await pasteStreamWithCanary(
          streamTable.id,
          {
            viewId,
            ranges: [
              [0, 0],
              [0, rowCount - 1],
            ],
            content: Array.from({ length: rowCount }, (_, index) => [`T3238-${index}`]),
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent?.processedCount).toBe(rowCount);
        expect(doneEvent?.updatedCount).toBe(rowCount);
        expect(doneEvent?.createdCount).toBe(0);
        expect(doneEvent?.data.createdRecordIds).toHaveLength(0);
        expect(progressEvents.some((event) => event.totalCount === rowCount)).toBe(true);

        const allRecordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
          take: rowCount,
        });
        expect(allRecordsAfter.data.records).toHaveLength(rowCount);
        expect(
          new Set(allRecordsAfter.data.records.map((record) => record.fields[nameFieldId]))
        ).toEqual(new Set(Array.from({ length: rowCount }, (_, index) => `T3238-${index}`)));

        const filteredRecordsAfter = await getRecords(streamTable.id, {
          viewId,
          fieldKeyType: FieldKeyType.Id,
          take: 1,
        });
        expect(filteredRecordsAfter.data.records).toHaveLength(0);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });
  });

  describe('api/table/:tableId/selection/*-by-id-stream (SSE)', () => {
    it('T5268: should preserve leading empty paste rows in by-id stream content', async () => {
      const streamTable = await createTable(baseId, {
        name: 'paste-leading-empty-row',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: [{ fields: { name: 'old-1' } }, { fields: { name: 'old-2' } }],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;

        const { doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          PASTE_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              recordIds: [streamTable.records[0]!.id, streamTable.records[1]!.id],
              fieldIds: [nameFieldId],
            },
            content: '\nnew-2',
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ processedCount: 2, updatedCount: 2 });

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        // Cleared single-line text is stored as null and omitted from the record
        // payload, so the first row reads as undefined rather than ''.
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          undefined,
          'new-2',
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it.each([false, true])(
      'T137 T313: gives rows a by-id paste creates the newRecordFields values (stream=%s)',
      async (stream) => {
        const groupTable = await createTable(baseId, {
          name: 'paste-by-id-new-record-fields',
          fields: [
            { name: 'name', type: FieldType.SingleLineText },
            {
              name: 'type',
              type: FieldType.SingleSelect,
              options: { choices: [{ name: 'A' }, { name: 'B' }] },
            },
          ],
          records: [{ fields: { name: 'a1', type: 'A' } }, { fields: { name: 'b1', type: 'B' } }],
        });

        try {
          const nameFieldId = groupTable.fields.find((field) => field.name === 'name')!.id;
          const typeFieldId = groupTable.fields.find((field) => field.name === 'type')!.id;
          const [a1, b1] = groupTable.records;
          const body = {
            viewId: groupTable.views[0].id,
            selection: { recordIds: [a1.id], fieldIds: [nameFieldId] },
            content: 'x1\nx2\nx3',
            newRecordFields: { [typeFieldId]: 'A', [nameFieldId]: 'ignored' },
          };
          if (stream) {
            const { doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
              PASTE_BY_ID_STREAM_URL,
              groupTable.id,
              body,
              true
            );
            expect(errorEvents).toHaveLength(0);
            expect(doneEvent).toMatchObject({ updatedCount: 1, createdCount: 2 });
          } else {
            const result = await axios.patch(
              urlBuilder(PASTE_BY_ID_URL, { tableId: groupTable.id }),
              body
            );
            expect(result.data.createdRecordIds).toHaveLength(2);
          }

          const { records } = (await getRecords(groupTable.id, { fieldKeyType: FieldKeyType.Id }))
            .data;
          const byName = Object.fromEntries(
            records.map((record) => [record.fields[nameFieldId], record.fields[typeFieldId]])
          );
          // Pasted cells win over newRecordFields, and records past the target are left alone.
          expect(byName).toEqual({ x1: 'A', b1: 'B', x2: 'A', x3: 'A' });
          expect(records.find((record) => record.id === b1.id)?.fields[nameFieldId]).toBe('b1');
        } finally {
          await permanentDeleteTable(baseId, groupTable.id);
        }
      }
    );

    it('T5265: should clear large by-id stream selections without falling back to clear-by-id', async () => {
      const streamTable = await createTable(baseId, {
        name: 'clear-by-id-stream-large',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: Array.from({ length: 205 }, (_, index) => ({
          fields: { name: `row-${index}` },
        })),
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;

        const { progressEvents, doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          CLEAR_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              recordIds: streamTable.records.map((record) => record.id),
              fieldIds: [nameFieldId],
            },
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ processedCount: 205, clearedCount: 205 });
        expect(progressEvents.some((event) => event.totalCount === 205)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(
          recordsAfter.data.records.every((record) => record.fields[nameFieldId] == null)
        ).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('T5267: should delete stream selections after resolving unloaded row ranges to ids', async () => {
      const streamTable = await createTable(baseId, {
        name: 'delete-unloaded-range-stream',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: Array.from({ length: 205 }, (_, index) => ({
          fields: { name: `row-${index}` },
        })),
      });

      try {
        const idsData = (
          await apiGetIdsFromRanges(streamTable.id, {
            viewId: streamTable.views[0].id,
            ranges: [[0, 204]],
            type: RangeType.Rows,
            returnType: IdReturnType.RecordId,
          })
        ).data;

        const { doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          DELETE_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              recordIds: idsData.recordIds,
            },
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ totalCount: 205, deletedCount: 205 });

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records).toHaveLength(0);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should clear only selected cells by record ids and field ids in v2', async () => {
      const streamTable = await createTable(baseId, {
        name: 'clear-by-id-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [
          { fields: { name: 'keep-name-1', number: 1 } },
          { fields: { name: 'clear-name-2', number: 2 } },
          { fields: { name: 'keep-name-3', number: 3 } },
        ],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;
        const numberFieldId = streamTable.fields.find((field) => field.name === 'number')!.id;
        const targetRecordId = streamTable.records[1]!.id;

        const { progressEvents, doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          CLEAR_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              recordIds: [targetRecordId],
              fieldIds: [nameFieldId],
            },
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ processedCount: 1, clearedCount: 1 });
        expect(progressEvents.some((event) => event.totalCount === 1)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          'keep-name-1',
          undefined,
          'keep-name-3',
        ]);
        expect(recordsAfter.data.records.map((record) => record.fields[numberFieldId])).toEqual([
          1, 2, 3,
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should paste multi-column content by explicit target ids and expand rows in v2', async () => {
      const streamTable = await createTable(baseId, {
        name: 'paste-by-id-stream',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
        ],
        records: [{ fields: { name: 'old-1', number: 1 } }],
      });

      try {
        const nameFieldId = streamTable.fields.find((field) => field.name === 'name')!.id;
        const numberFieldId = streamTable.fields.find((field) => field.name === 'number')!.id;

        const { progressEvents, doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          PASTE_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              recordIds: [streamTable.records[0]!.id],
              fieldIds: [nameFieldId, numberFieldId],
            },
            content: [
              ['new-1', 11],
              ['new-2', 22],
              ['new-3', 33],
            ],
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ processedCount: 3, updatedCount: 1, createdCount: 2 });
        expect(progressEvents.some((event) => event.totalCount === 3)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records.map((record) => record.fields[nameFieldId])).toEqual([
          'new-1',
          'new-2',
          'new-3',
        ]);
        expect(recordsAfter.data.records.map((record) => record.fields[numberFieldId])).toEqual([
          11, 22, 33,
        ]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });

    it('should delete all records except excluded ids without sending all row ids in v2', async () => {
      const streamTable = await createTable(baseId, {
        name: 'delete-by-id-stream',
        fields: [{ name: 'name', type: FieldType.SingleLineText }],
        records: [
          { fields: { name: 'delete-1' } },
          { fields: { name: 'keep-2' } },
          { fields: { name: 'delete-3' } },
        ],
      });

      try {
        const keepRecordId = streamTable.records[1]!.id;

        const { progressEvents, doneEvent, errorEvents } = await patchSelectionByIdStreamWithCanary(
          DELETE_BY_ID_STREAM_URL,
          streamTable.id,
          {
            viewId: streamTable.views[0].id,
            selection: {
              allRecords: true,
              excludedRecordIds: [keepRecordId],
            },
          },
          true
        );

        expect(errorEvents).toHaveLength(0);
        expect(doneEvent).toMatchObject({ totalCount: 2, deletedCount: 2 });
        expect(progressEvents.some((event) => event.totalCount === 2)).toBe(true);

        const recordsAfter = await getRecords(streamTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });
        expect(recordsAfter.data.records.map((record) => record.id)).toEqual([keepRecordId]);
      } finally {
        await permanentDeleteTable(baseId, streamTable.id);
      }
    });
  });

  describe('paste user', () => {
    let spaceId: string;
    let baseId: string;
    let tableData: ITableFullVo;
    let user1Info: IUserMeVo;
    let user2Info: IUserMeVo;
    let uninvitedUser: IUserMeVo;
    beforeAll(async () => {
      spaceId = await createSpace({
        name: 'paste-same-name-user',
      }).then((res) => res.data.id);
      baseId = await createBase({
        name: 'paste-same-name-user',
        spaceId,
      }).then((res) => res.data.id);

      const user1 = await createNewUserAxios({
        email: 'paste-same-name-user@test.com',
        password: '12345678',
      });
      user1Info = await user1.get<IUserMeVo>(USER_ME).then((res) => res.data);
      const user2 = await createNewUserAxios({
        email: 'paste-same-name-user2@test.com',
        password: '12345678',
      });
      await user2.patch(UPDATE_USER_NAME, {
        name: 'paste-same-name-user',
      });
      user2Info = await user2.get<IUserMeVo>(USER_ME).then((res) => res.data);
      const outsider = await createNewUserAxios({
        email: 'paste-same-name-uninvited@test.com',
        password: '12345678',
      });
      await outsider.patch(UPDATE_USER_NAME, { name: user1Info.name });
      uninvitedUser = await outsider.get<IUserMeVo>(USER_ME).then((res) => res.data);

      await emailSpaceInvitation({
        spaceId,
        emailSpaceInvitationRo: {
          emails: [user1Info.email, user2Info.email],
          role: Role.Editor,
        },
      });
    });

    beforeEach(async () => {
      tableData = await createTable(baseId, {
        name: 'table3',
        fields: [
          { name: 'name', type: FieldType.SingleLineText },
          { name: 'number', type: FieldType.Number },
          { name: 'user', type: FieldType.User },
          { name: 'users', type: FieldType.User, options: { isMultiple: true } },
        ],
        records: [
          {
            fields: {
              name: '1',
              number: 1,
              user: { id: user1Info.id, title: user1Info.name, email: user1Info.email },
              users: [{ id: user2Info.id, title: user2Info.name, email: user2Info.email }],
            },
          },
          {
            fields: {
              name: '2',
              number: 2,
              user: { id: user2Info.id, title: user2Info.name, email: user2Info.email },
              users: [{ id: user1Info.id, title: user1Info.name, email: user1Info.email }],
            },
          },
          {
            fields: {
              name: '3',
              number: 1,
            },
          },
          {
            fields: {
              name: '4',
              number: 2,
            },
          },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tableData.id);
    });

    afterAll(async () => {
      await permanentDeleteBase(baseId);
      await permanentDeleteSpace(spaceId);
    });

    it('api/table/:tableId/selection/paste (POST) - exist same name user', async () => {
      await apiPaste(tableData.id, {
        viewId: tableData.defaultViewId!,
        content: 'paste-same-name-user',
        ranges: [
          [2, 2],
          [2, 2],
        ],
        header: [tableData.fields[0]],
      });
      const record = await getRecord(tableData.id, tableData.records[2].id);
      expect((record.fields[tableData.fields[2].id] as IUserCellValue)?.title).toBe(
        'paste-same-name-user'
      );
    });

    it('api/table/:tableId/selection/paste (POST) - exist same name user with cell value', async () => {
      await apiPaste(tableData.id, {
        viewId: tableData.defaultViewId!,
        content: [
          [
            {
              id: user2Info.id,
              title: user2Info.name,
              email: user2Info.email,
            },
          ],
          [
            {
              id: user1Info.id,
              title: user1Info.name,
              email: user1Info.email,
            },
          ],
        ],
        ranges: [
          [2, 2],
          [2, 2],
        ],
      });
      const recordsData = await getRecords(tableData.id, {
        viewId: tableData.defaultViewId!,
        skip: 2,
        take: 2,
      }).then((res) => res.data);
      expect(
        recordsData.records.map((r) => (r.fields[tableData.fields[2].name] as IUserCellValue)?.id)
      ).toEqual([user2Info.id, user1Info.id]);
    });

    it.each(['range', 'range-stream', 'by-id', 'by-id-stream'] as const)(
      'skips distinct unavailable shared users without clearing cells or changing other data (%s)',
      async (mode) => {
        const [, numberField, userField, usersField] = tableData.fields;
        const unavailable = { id: uninvitedUser.id, title: uninvitedUser.name };
        const baseRequest = {
          viewId: tableData.defaultViewId!,
          header: [
            numberField,
            { ...userField, sharedUser: true as const },
            { ...usersField, sharedUser: true as const },
          ],
          content: [
            [10, unavailable, [unavailable]],
            [20, null, []],
            [
              30,
              { id: user2Info.id },
              [unavailable, { id: 'usr00000000000000000' }, { id: user1Info.id }],
            ],
          ],
        };
        const rangeRequest: IPasteRo = {
          ...baseRequest,
          ranges: [
            [1, 0],
            [3, 2],
          ],
        };
        const byIdRequest = {
          ...baseRequest,
          selection: {
            recordIds: tableData.records.slice(0, 3).map(({ id }) => id),
            fieldIds: [numberField.id, userField.id, usersField.id],
          },
        };
        switch (mode) {
          case 'range': {
            const { data } = await pasteWithCanary(tableData.id, rangeRequest, true);
            expect(data.skippedUserCount).toBe(2);
            break;
          }
          case 'range-stream': {
            const result = await pasteStreamWithCanary(tableData.id, rangeRequest, true);
            expect(result.errorEvents).toEqual([]);
            expect(result.doneEvent?.data.skippedUserCount).toBe(2);
            break;
          }
          case 'by-id': {
            const { data } = await pasteByIdWithCanary(tableData.id, byIdRequest, true);
            expect(data.skippedUserCount).toBe(2);
            break;
          }
          case 'by-id-stream': {
            const result = await patchSelectionByIdStreamWithCanary(
              PASTE_BY_ID_STREAM_URL,
              tableData.id,
              byIdRequest,
              true
            );
            expect(result.errorEvents).toEqual([]);
            expect(result.doneEvent?.data).toMatchObject({ skippedUserCount: 2 });
            break;
          }
        }
        const records = await getRecords(tableData.id, {
          fieldKeyType: FieldKeyType.Id,
          viewId: tableData.defaultViewId!,
          take: 3,
        });
        expect(records.data.records.map(({ fields }) => fields[numberField.id])).toEqual([
          10, 20, 30,
        ]);
        expect(
          records.data.records.map(({ fields }) => (fields[userField.id] as IUserCellValue)?.id)
        ).toEqual([user1Info.id, undefined, user2Info.id]);
        expect(
          records.data.records.map(
            ({ fields }) =>
              (fields[usersField.id] as IUserCellValue[] | undefined)?.map(({ id }) => id) ?? []
          )
        ).toEqual([[user2Info.id], [], [user1Info.id]]);
      }
    );

    it('pastes shared User lookup identities without falling back to the display name', async () => {
      const userField = tableData.fields[2];
      const { data } = await apiPaste(tableData.id, {
        viewId: tableData.defaultViewId!,
        ranges: [
          [2, 0],
          [2, 0],
        ],
        content: [[[{ id: uninvitedUser.id, title: user2Info.name }, null, { id: user2Info.id }]]],
        header: [
          {
            ...userField,
            isLookup: true,
            isComputed: true,
            isMultipleCellValue: true,
            sharedUser: true,
          },
        ],
      });
      expect(data.skippedUserCount).toBe(1);
      const record = await getRecord(tableData.id, tableData.records[0].id);
      expect((record.fields[userField.id] as IUserCellValue).id).toBe(user2Info.id);
    });

    it('preserves by-id creation defaults when the clipboard user is unavailable', async () => {
      const [, numberField, userField] = tableData.fields;
      const unavailable = { id: uninvitedUser.id, title: user1Info.name };
      const { data } = await pasteByIdWithCanary(
        tableData.id,
        {
          selection: {
            recordIds: [tableData.records[0].id],
            fieldIds: [numberField.id, userField.id],
          },
          header: [numberField, { ...userField, sharedUser: true }],
          content: [
            [10, unavailable],
            [20, unavailable],
          ],
          newRecordFields: { [userField.id]: { id: user2Info.id } },
        },
        true
      );
      expect(data.skippedUserCount).toBe(1);
      expect(data.createdRecordIds).toHaveLength(1);
      const record = await getRecord(tableData.id, data.createdRecordIds![0]!);
      expect(record.fields[numberField.id]).toBe(20);
      expect((record.fields[userField.id] as IUserCellValue).id).toBe(user2Info.id);
    });

    it('leaves a by-id target unchanged when its only pasted cell is unavailable', async () => {
      const userField = tableData.fields[2];
      const recordId = tableData.records[0].id;
      const { data } = await pasteByIdWithCanary(
        tableData.id,
        {
          selection: { recordIds: [recordId], fieldIds: [userField.id] },
          header: [{ ...userField, sharedUser: true }],
          content: [[{ id: uninvitedUser.id, title: uninvitedUser.name }]],
        },
        true
      );
      expect(data.skippedUserCount).toBe(1);
      const record = await getRecord(tableData.id, recordId);
      expect((record.fields[userField.id] as IUserCellValue).id).toBe(user1Info.id);
    });

    it('reports temporary skips without changing the preview array or clearing an unavailable cell', async () => {
      const [, numberField, userField, usersField] = tableData.fields;
      const unavailable = { id: uninvitedUser.id, title: uninvitedUser.name };
      const { data, headers } = await temporaryPaste(tableData.id, {
        ranges: [
          [1, 0],
          [3, 0],
        ],
        viewId: tableData.defaultViewId!,
        header: [
          numberField,
          { ...userField, sharedUser: true },
          { ...usersField, sharedUser: true },
        ],
        content: [[10, unavailable, [unavailable, { id: user1Info.id }]]],
      });
      expect(headers[TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER.toLowerCase()]).toBe('1');
      expect(data).toEqual([
        {
          fields: {
            [numberField.id]: 10,
            [usersField.id]: [expect.objectContaining({ id: user1Info.id })],
          },
        },
      ]);
      const record = await getRecord(tableData.id, tableData.records[0].id);
      expect(record.fields[numberField.id]).toBe(1);
      expect((record.fields[userField.id] as IUserCellValue).id).toBe(user1Info.id);
    });
  });

  it('paste content end with newline', async () => {
    await apiPaste(table.id, {
      viewId: table.defaultViewId!,
      content: 'test\ntest2',
      ranges: [
        [0, 0],
        [0, 0],
      ],
    });
    await apiPaste(table.id, {
      viewId: table.defaultViewId!,
      content: 'test3\n',
      ranges: [
        [0, 0],
        [0, 0],
      ],
    });
    const records = await getRecords(table.id, {
      viewId: table.defaultViewId!,
    });
    expect(records.data.records.map((r) => r.fields[table.fields[0].name])).toEqual([
      'test3',
      'test2',
      undefined,
    ]);
  });

  describe('paste with projection', () => {
    let projectionTable: ITableFullVo;

    beforeEach(async () => {
      // Create a table with 4 fields: A, B, C, D
      projectionTable = await createTable(baseId, {
        name: 'projection-table',
        fields: [
          { name: 'Field A', type: FieldType.SingleLineText },
          { name: 'Field B', type: FieldType.SingleLineText },
          { name: 'Field C', type: FieldType.SingleLineText },
          { name: 'Field D', type: FieldType.SingleLineText },
        ],
        records: [
          { fields: { 'Field A': 'A1', 'Field B': 'B1', 'Field C': 'C1', 'Field D': 'D1' } },
          { fields: { 'Field A': 'A2', 'Field B': 'B2', 'Field C': 'C2', 'Field D': 'D2' } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, projectionTable.id);
    });

    it('should paste correctly when projection order is shuffled', async () => {
      const fieldA = projectionTable.fields.find((f) => f.name === 'Field A')!;
      const fieldB = projectionTable.fields.find((f) => f.name === 'Field B')!;
      const fieldC = projectionTable.fields.find((f) => f.name === 'Field C')!;
      const fieldD = projectionTable.fields.find((f) => f.name === 'Field D')!;

      // Projection order is shuffled: D, B, A (skip C)
      // Original order in table: A, B, C, D
      const projection = [fieldD.id, fieldB.id, fieldA.id];

      // Paste 3 columns of data: should map to D, B, A respectively
      await apiPaste(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        content: 'NewD1\tNewB1\tNewA1',
        ranges: [
          [0, 0],
          [0, 0],
        ],
        projection,
      });

      const recordsData = await getRecords(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      const firstRecord = recordsData.data.records[0];

      // Verify: should update according to projection order
      expect(firstRecord.fields[fieldA.id]).toBe('NewA1'); // projection column 3
      expect(firstRecord.fields[fieldB.id]).toBe('NewB1'); // projection column 2
      expect(firstRecord.fields[fieldC.id]).toBe('C1'); // not in projection, should remain unchanged
      expect(firstRecord.fields[fieldD.id]).toBe('NewD1'); // projection column 1
    });

    it('should paste correctly when projection order is reversed', async () => {
      const fieldA = projectionTable.fields.find((f) => f.name === 'Field A')!;
      const fieldB = projectionTable.fields.find((f) => f.name === 'Field B')!;
      const fieldC = projectionTable.fields.find((f) => f.name === 'Field C')!;
      const fieldD = projectionTable.fields.find((f) => f.name === 'Field D')!;

      // Projection completely reversed: D, C, B, A
      const projection = [fieldD.id, fieldC.id, fieldB.id, fieldA.id];

      // Paste 2x2 data
      await apiPaste(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        content: 'NewD1\tNewC1\nNewD2\tNewC2',
        ranges: [
          [0, 0],
          [1, 1],
        ],
        projection,
      });

      const recordsData = await getRecords(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      // Verify first row: column 0 (index 0) maps to D, column 1 (index 1) maps to C
      const firstRecord = recordsData.data.records[0];
      expect(firstRecord.fields[fieldA.id]).toBe('A1'); // not in paste range, should remain unchanged
      expect(firstRecord.fields[fieldB.id]).toBe('B1'); // not in paste range, should remain unchanged
      expect(firstRecord.fields[fieldC.id]).toBe('NewC1');
      expect(firstRecord.fields[fieldD.id]).toBe('NewD1');

      // Verify second row
      const secondRecord = recordsData.data.records[1];
      expect(secondRecord.fields[fieldA.id]).toBe('A2');
      expect(secondRecord.fields[fieldB.id]).toBe('B2');
      expect(secondRecord.fields[fieldC.id]).toBe('NewC2');
      expect(secondRecord.fields[fieldD.id]).toBe('NewD2');
    });

    it('should paste to correct field when using shuffled projection with column offset', async () => {
      const fieldA = projectionTable.fields.find((f) => f.name === 'Field A')!;
      const fieldB = projectionTable.fields.find((f) => f.name === 'Field B')!;
      const fieldC = projectionTable.fields.find((f) => f.name === 'Field C')!;
      const fieldD = projectionTable.fields.find((f) => f.name === 'Field D')!;

      // Projection shuffled order: C, A, D
      const projection = [fieldC.id, fieldA.id, fieldD.id];

      // Paste to column index 1 (maps to Field A in projection)
      await apiPaste(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        content: 'UpdatedA1',
        ranges: [
          [1, 0],
          [1, 0],
        ],
        projection,
      });

      const recordsData = await getRecords(projectionTable.id, {
        viewId: projectionTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      const firstRecord = recordsData.data.records[0];

      // Field A should be updated (projection index 1)
      expect(firstRecord.fields[fieldA.id]).toBe('UpdatedA1');
      // Other fields should remain unchanged
      expect(firstRecord.fields[fieldB.id]).toBe('B1');
      expect(firstRecord.fields[fieldC.id]).toBe('C1');
      expect(firstRecord.fields[fieldD.id]).toBe('D1');
    });
  });

  describe('paste with orderBy (view row order)', () => {
    /**
     * Critical test for ensuring paste operations target the correct rows
     * when a view has custom sort order.
     *
     * Without the orderBy parameter, paste would use the default __auto_number order,
     * causing updates to go to the wrong records.
     */
    let sortTable: ITableFullVo;

    beforeEach(async () => {
      // Create a table for sort tests with explicit records
      // Creation order: A(100), B(200), C(300), D(400), E(500)
      // Default order (by auto_number): A, B, C, D, E
      // Descending by Value: E(500), D(400), C(300), B(200), A(100)
      sortTable = await createTable(baseId, {
        name: 'sort-paste-table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Value', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'RecordA', Value: 100 } },
          { fields: { Name: 'RecordB', Value: 200 } },
          { fields: { Name: 'RecordC', Value: 300 } },
          { fields: { Name: 'RecordD', Value: 400 } },
          { fields: { Name: 'RecordE', Value: 500 } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, sortTable.id);
    });

    it('should paste to correct rows when orderBy is specified (descending)', async () => {
      /**
       * Test scenario:
       * - Records in creation order: A(100), B(200), C(300), D(400), E(500)
       * - View sorted by Value DESC: E(500), D(400), C(300), B(200), A(100)
       * - Paste "Updated" to row 0 with orderBy=[{fieldId: valueFieldId, order: 'desc'}]
       * - Should update E (first in DESC order), NOT A (first in creation order)
       */
      const nameField = sortTable.fields.find((f) => f.name === 'Name')!;
      const valueField = sortTable.fields.find((f) => f.name === 'Value')!;

      await apiPaste(sortTable.id, {
        viewId: sortTable.views[0].id,
        content: 'SortTestUpdated',
        ranges: [
          [0, 0],
          [0, 0],
        ],
        orderBy: [{ fieldId: valueField.id, order: SortFunc.Desc }],
      });

      // Verify E was updated (not A)
      const records = await getRecords(sortTable.id, {
        viewId: sortTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      const recordE = records.data.records.find((r) => r.fields[valueField.id] === 500);
      const recordA = records.data.records.find((r) => r.fields[valueField.id] === 100);

      expect(recordE?.fields[nameField.id]).toBe('SortTestUpdated');
      expect(recordA?.fields[nameField.id]).toBe('RecordA'); // Should remain unchanged
    });

    it('should paste multiple rows in correct sort order', async () => {
      /**
       * Test scenario:
       * - View sorted by Value DESC: E(500), D(400), C(300), B(200), A(100)
       * - Paste to rows 1-3 with orderBy DESC
       * - Should update D, C, B (rows 1-3 in DESC order)
       */
      const nameField = sortTable.fields.find((f) => f.name === 'Name')!;
      const valueField = sortTable.fields.find((f) => f.name === 'Value')!;

      await apiPaste(sortTable.id, {
        viewId: sortTable.views[0].id,
        content: 'SortRow1\nSortRow2\nSortRow3',
        ranges: [
          [0, 1],
          [0, 3],
        ],
        orderBy: [{ fieldId: valueField.id, order: SortFunc.Desc }],
      });

      // Verify D, C, B were updated in order
      const records = await getRecords(sortTable.id, {
        viewId: sortTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      const recordD = records.data.records.find((r) => r.fields[valueField.id] === 400);
      const recordC = records.data.records.find((r) => r.fields[valueField.id] === 300);
      const recordB = records.data.records.find((r) => r.fields[valueField.id] === 200);
      const recordE = records.data.records.find((r) => r.fields[valueField.id] === 500);
      const recordA = records.data.records.find((r) => r.fields[valueField.id] === 100);

      expect(recordD?.fields[nameField.id]).toBe('SortRow1'); // First in paste range (row 1 in DESC)
      expect(recordC?.fields[nameField.id]).toBe('SortRow2'); // Second in paste range (row 2 in DESC)
      expect(recordB?.fields[nameField.id]).toBe('SortRow3'); // Third in paste range (row 3 in DESC)
      expect(recordE?.fields[nameField.id]).toBe('RecordE'); // Row 0, not in paste range
      expect(recordA?.fields[nameField.id]).toBe('RecordA'); // Row 4, not in paste range
    });

    it('should paste to correct rows with ascending sort', async () => {
      /**
       * Test scenario:
       * - View sorted by Value ASC: A(100), B(200), C(300), D(400), E(500)
       * - This matches creation order, so row 0 should be A
       * - Paste to row 0 with orderBy ASC
       * - Should update A (first in ASC order)
       */
      const nameField = sortTable.fields.find((f) => f.name === 'Name')!;
      const valueField = sortTable.fields.find((f) => f.name === 'Value')!;

      await apiPaste(sortTable.id, {
        viewId: sortTable.views[0].id,
        content: 'AscTestUpdated',
        ranges: [
          [0, 0],
          [0, 0],
        ],
        orderBy: [{ fieldId: valueField.id, order: SortFunc.Asc }],
      });

      const records = await getRecords(sortTable.id, {
        viewId: sortTable.views[0].id,
        fieldKeyType: FieldKeyType.Id,
      });

      const recordA = records.data.records.find((r) => r.fields[valueField.id] === 100);
      const recordE = records.data.records.find((r) => r.fields[valueField.id] === 500);

      expect(recordA?.fields[nameField.id]).toBe('AscTestUpdated');
      expect(recordE?.fields[nameField.id]).toBe('RecordE'); // Should remain unchanged
    });
  });

  describe('paste with sort ties and manual row order (personal view)', () => {
    /**
     * Repro for paste row misalignment under personal views:
     * the grid displays rows via the v1 read path, which always breaks sort
     * ties by the view's manual row order (__row_{viewId}), while v2 range
     * commands broke ties by __auto_number. With duplicate sort values and a
     * manually reordered row, paste targeted a different record than the one
     * displayed at the same offset.
     */
    let tieTable: ITableFullVo;

    beforeEach(async () => {
      // Creation order (auto number): A, B, C tie in group 1; D, E in group 2
      tieTable = await createTable(baseId, {
        name: 'tie-paste-table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Group', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'RecordA', Group: 1 } },
          { fields: { Name: 'RecordB', Group: 1 } },
          { fields: { Name: 'RecordC', Group: 1 } },
          { fields: { Name: 'RecordD', Group: 2 } },
          { fields: { Name: 'RecordE', Group: 2 } },
        ],
      });
      // Make the manual row order differ from creation order within the tied
      // group: move C before A -> view row order: C, A, B, D, E
      await updateRecordOrders(tieTable.id, tieTable.views[0].id, {
        anchorId: tieTable.records[0].id,
        position: 'before',
        recordIds: [tieTable.records[2].id],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, tieTable.id);
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true }]
        : [
            { label: 'v1', useV2: false },
            { label: 'v2', useV2: true },
          ]
    )('should paste into the displayed row when the sort has ties ($label)', async ({ useV2 }) => {
      const nameField = tieTable.fields.find((f) => f.name === 'Name')!;
      const groupField = tieTable.fields.find((f) => f.name === 'Group')!;
      // Mimic a personal view: the client sends its own sort with
      // ignoreViewQuery instead of relying on the saved view config.
      const personalViewQuery = {
        viewId: tieTable.views[0].id,
        ignoreViewQuery: true,
        orderBy: [{ fieldId: groupField.id, order: SortFunc.Asc }],
      };

      // Ground truth: the row order the grid displays (v1 read path breaks
      // the Group=1 tie by manual row order, so RecordC is the first row).
      const displayed = await getRecordsWithCanary(
        tieTable.id,
        { ...personalViewQuery, fieldKeyType: FieldKeyType.Id },
        false
      );
      expect(displayed.data.records[0].fields[nameField.id]).toBe('RecordC');

      // Paste a single cell into the first displayed row (Name column).
      await pasteWithCanary(
        tieTable.id,
        {
          ...personalViewQuery,
          content: 'PastedTop',
          ranges: [
            [0, 0],
            [0, 0],
          ],
        },
        useV2
      );

      const allRecords = await getRecords(tieTable.id, { fieldKeyType: FieldKeyType.Id });
      const recordC = allRecords.data.records.find((r) => r.id === tieTable.records[2].id);
      const recordA = allRecords.data.records.find((r) => r.id === tieTable.records[0].id);

      // The displayed first row (RecordC) must receive the pasted value;
      // RecordA (first by auto number within the tie) must stay unchanged.
      expect(recordC?.fields[nameField.id]).toBe('PastedTop');
      expect(recordA?.fields[nameField.id]).toBe('RecordA');
    });
  });

  describe('paste with view-level sort and filter (no client orderBy)', () => {
    /**
     * Regression test: when the view has a saved sort/filter but the client
     * does NOT send orderBy/filter in the paste request, the paste should
     * still target the correct rows using the view's saved configuration.
     *
     * This tests the v1-to-v2 adapter path where the adapter passes
     * sort:undefined to v2 core, which should then fall back to view defaults.
     */
    let viewSortTable: ITableFullVo;

    beforeEach(async () => {
      viewSortTable = await createTable(baseId, {
        name: 'view-sort-paste-table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Value', type: FieldType.Number },
        ],
        records: [
          { fields: { Name: 'RecordA', Value: 100 } },
          { fields: { Name: 'RecordB', Value: 200 } },
          { fields: { Name: 'RecordC', Value: 300 } },
          { fields: { Name: 'RecordD', Value: 400 } },
          { fields: { Name: 'RecordE', Value: 500 } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, viewSortTable.id);
    });

    it('should paste to correct row when view has sort+filter and client omits orderBy', async () => {
      const nameField = viewSortTable.fields.find((f) => f.name === 'Name')!;
      const valueField = viewSortTable.fields.find((f) => f.name === 'Value')!;
      const viewId = viewSortTable.views[0].id;

      // Set view-level sort: Value DESC
      await updateViewSort(viewSortTable.id, viewId, {
        sort: {
          sortObjs: [{ fieldId: valueField.id, order: SortFunc.Desc }],
          manualSort: false,
        },
      });

      // Set view-level filter: Value >= 200 (filters out RecordA=100)
      await updateViewFilter(viewSortTable.id, viewId, {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: valueField.id,
              value: 200,
              operator: 'isGreaterEqual',
            },
          ],
        },
      });

      // Paste at row 0 WITHOUT orderBy — rely on view defaults
      // Filtered DESC order: E(500), D(400), C(300), B(200)
      // Row 0 should be E(500)
      await apiPaste(viewSortTable.id, {
        viewId,
        content: 'ViewSortUpdated',
        ranges: [
          [0, 0],
          [0, 0],
        ],
        // No orderBy or filter — the view's saved sort/filter should be used
      });

      // Query WITHOUT viewId to see all records (including those filtered out by view)
      const records = await getRecords(viewSortTable.id, {
        fieldKeyType: FieldKeyType.Id,
      });

      const recordE = records.data.records.find((r) => r.fields[valueField.id] === 500);
      const recordA = records.data.records.find((r) => r.fields[valueField.id] === 100);

      // E should be updated (first in DESC among filtered)
      expect(recordE?.fields[nameField.id]).toBe('ViewSortUpdated');
      // A should remain unchanged (filtered out by the view)
      expect(recordA?.fields[nameField.id]).toBe('RecordA');
    });

    it('should paste to correct middle row when view has sort and client omits orderBy', async () => {
      const nameField = viewSortTable.fields.find((f) => f.name === 'Name')!;
      const valueField = viewSortTable.fields.find((f) => f.name === 'Value')!;
      const viewId = viewSortTable.views[0].id;

      // Set view-level sort: Value DESC (no filter this time)
      await updateViewSort(viewSortTable.id, viewId, {
        sort: {
          sortObjs: [{ fieldId: valueField.id, order: SortFunc.Desc }],
          manualSort: false,
        },
      });

      // Paste at row 2 WITHOUT orderBy — rely on view sort
      // DESC order: E(500), D(400), C(300), B(200), A(100)
      // Row 2 should be C(300)
      await apiPaste(viewSortTable.id, {
        viewId,
        content: 'ViewSortMiddle',
        ranges: [
          [0, 2],
          [0, 2],
        ],
        // No orderBy — the view's saved sort should be used
      });

      const records = await getRecords(viewSortTable.id, {
        viewId,
        fieldKeyType: FieldKeyType.Id,
      });

      const recordC = records.data.records.find((r) => r.fields[valueField.id] === 300);

      // C should be updated (row 2 in DESC order)
      expect(recordC?.fields[nameField.id]).toBe('ViewSortMiddle');
    });
  });

  describe('paste with incomplete view filters (v1/v2 parity)', () => {
    let incompleteFilterTable: ITableFullVo;

    beforeEach(async () => {
      incompleteFilterTable = await createTable(baseId, {
        name: 'incomplete-filter-paste-table',
        fields: [
          { name: 'ID', type: FieldType.AutoNumber },
          { name: 'Label', type: FieldType.SingleLineText },
          { name: 'Number', type: FieldType.Number },
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: {
              choices: [
                { name: 'To do', color: Colors.Orange },
                { name: 'In progress', color: Colors.Cyan },
                { name: 'Done', color: Colors.Teal },
              ],
            },
          },
        ],
        records: [
          { fields: { Label: 'row1', Status: 'To do' } },
          { fields: { Label: 'row2' } },
          { fields: { Label: 'row3' } },
          { fields: { Label: 'row4' } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, incompleteFilterTable.id);
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should ignore incomplete non-checkbox view filters before pasting in $label',
      async ({ useV2, v2Header }) => {
        const viewId = incompleteFilterTable.views[0].id;
        const autoNumberField = incompleteFilterTable.fields.find((field) => field.name === 'ID')!;
        const statusField = incompleteFilterTable.fields.find((field) => field.name === 'Status')!;

        await updateViewFilter(incompleteFilterTable.id, viewId, {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: autoNumberField.id, operator: 'is', value: null }],
          },
        });

        const visibleRecords = await getRecordsWithCanary(
          incompleteFilterTable.id,
          {
            viewId,
            fieldKeyType: FieldKeyType.Id,
          },
          useV2
        );
        expect(visibleRecords.data.records).toHaveLength(4);

        const visibleFields = (await getFields(incompleteFilterTable.id, { viewId })).data;
        const statusColumnIndex = visibleFields.findIndex((field) => field.id === statusField.id);
        expect(statusColumnIndex).toBeGreaterThanOrEqual(0);

        const targetRecordId = incompleteFilterTable.records[2].id;
        const res = await pasteWithCanary(
          incompleteFilterTable.id,
          {
            viewId,
            content: [['In progress']],
            ranges: [
              [statusColumnIndex, 2],
              [statusColumnIndex, 2],
            ],
          },
          useV2
        );

        expect(res.status).toBe(200);
        expect(res.headers['x-teable-v2']).toBe(v2Header);

        const afterRecords = await getRecordsWithCanary(
          incompleteFilterTable.id,
          {
            fieldKeyType: FieldKeyType.Id,
          },
          useV2
        );
        expect(afterRecords.data.records).toHaveLength(4);

        const targetRecord = afterRecords.data.records.find(
          (record) => record.id === targetRecordId
        );
        expect(targetRecord?.fields[statusField.id]).toBe('In progress');
      }
    );
  });

  describe('paste with isNoneOf filter and NULL values (production regression)', () => {
    /**
     * Regression test for the production bug where paste targets the wrong record.
     *
     * Production scenario:
     * - A SingleSelect "Status" field with choices ["Open", "InProgress", "Closed"]
     * - Some records have Status = NULL (not set)
     * - View filter: Status isNoneOf ["Closed"]
     * - View sort: Name ASC
     *
     * v1 behavior: `COALESCE(Status, '') NOT IN ('Closed')` — NULL records are INCLUDED
     * v2 bug:      `Status NOT IN ('Closed')` — NULL records are EXCLUDED
     *               (because NULL NOT IN (...) returns NULL which is falsy)
     *
     * The different filtered sets cause row offsets to shift, making paste hit the wrong record.
     */
    let filterTable: ITableFullVo;

    beforeEach(async () => {
      filterTable = await createTable(baseId, {
        name: 'isNoneOf-filter-paste-table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: {
              choices: [
                { name: 'Open', color: Colors.Blue },
                { name: 'InProgress', color: Colors.Yellow },
                { name: 'Closed', color: Colors.Red },
              ],
            },
          },
        ],
        records: [
          { fields: { Name: 'Alpha', Status: 'Open' } },
          { fields: { Name: 'Bravo', Status: null } }, // NULL status — must be included by isNoneOf
          { fields: { Name: 'Charlie', Status: 'InProgress' } },
          { fields: { Name: 'Delta', Status: null } }, // NULL status — must be included by isNoneOf
          { fields: { Name: 'Echo', Status: 'Closed' } }, // This should be excluded by filter
          { fields: { Name: 'Foxtrot', Status: 'Open' } },
        ],
      });
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, filterTable.id);
    });

    it('should include NULL records in isNoneOf filter and paste to correct row', async () => {
      const nameField = filterTable.fields.find((f) => f.name === 'Name')!;
      const statusField = filterTable.fields.find((f) => f.name === 'Status')!;
      const viewId = filterTable.views[0].id;

      // Set view-level sort: Name ASC
      await updateViewSort(filterTable.id, viewId, {
        sort: {
          sortObjs: [{ fieldId: nameField.id, order: SortFunc.Asc }],
          manualSort: false,
        },
      });

      // Set view-level filter: Status isNoneOf ["Closed"]
      await updateViewFilter(filterTable.id, viewId, {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusField.id,
              value: ['Closed'],
              operator: 'isNoneOf',
            },
          ],
        },
      });

      // Verify the filtered+sorted order first
      const beforeRecords = await getRecords(filterTable.id, {
        viewId,
        fieldKeyType: FieldKeyType.Id,
      });

      // Expected ASC order after filtering out "Closed" (Echo):
      // Row 0: Alpha (Open)
      // Row 1: Bravo (NULL) — v1 includes NULL in isNoneOf
      // Row 2: Charlie (InProgress)
      // Row 3: Delta (NULL) — v1 includes NULL in isNoneOf
      // Row 4: Foxtrot (Open)
      expect(beforeRecords.data.records).toHaveLength(5); // 6 - 1 (Closed)
      expect(beforeRecords.data.records[0].fields[nameField.id]).toBe('Alpha');
      expect(beforeRecords.data.records[1].fields[nameField.id]).toBe('Bravo');
      expect(beforeRecords.data.records[2].fields[nameField.id]).toBe('Charlie');
      expect(beforeRecords.data.records[3].fields[nameField.id]).toBe('Delta');
      expect(beforeRecords.data.records[4].fields[nameField.id]).toBe('Foxtrot');

      // Paste at row 3 (Delta, a NULL-status record) WITHOUT client orderBy
      // This is the critical test: if isNoneOf excludes NULLs, the row indices shift
      // and we would incorrectly target a different record
      await apiPaste(filterTable.id, {
        viewId,
        content: 'PastedToDelta',
        ranges: [
          [0, 3],
          [0, 3],
        ],
        // No orderBy or filter — rely on view defaults
      });

      // Re-fetch records without viewId to see all records including filtered ones
      const afterRecords = await getRecords(filterTable.id, {
        fieldKeyType: FieldKeyType.Id,
      });

      // Find all records to check which one was actually updated
      const updatedRecord = afterRecords.data.records.find(
        (r) => r.fields[nameField.id] === 'PastedToDelta'
      );

      // Verify Delta was the one updated (not some other record)
      expect(updatedRecord).toBeDefined();
      // The updated record should have NULL status (was Delta)
      expect(updatedRecord?.fields[statusField.id]).toBeUndefined();

      // Echo (Closed) should remain unchanged — it was filtered out
      const echo = afterRecords.data.records.find((r) => r.fields[statusField.id] === 'Closed');
      expect(echo?.fields[nameField.id]).toBe('Echo');

      // Alpha should remain unchanged
      const alpha = afterRecords.data.records.find(
        (r) => r.fields[statusField.id] === 'Open' && r.fields[nameField.id] !== 'PastedToDelta'
      );
      expect(alpha).toBeDefined();
    });

    it('should paste to first NULL row correctly with isNoneOf filter', async () => {
      const nameField = filterTable.fields.find((f) => f.name === 'Name')!;
      const statusField = filterTable.fields.find((f) => f.name === 'Status')!;
      const viewId = filterTable.views[0].id;

      // Set view-level sort: Name ASC
      await updateViewSort(filterTable.id, viewId, {
        sort: {
          sortObjs: [{ fieldId: nameField.id, order: SortFunc.Asc }],
          manualSort: false,
        },
      });

      // Set view-level filter: Status isNoneOf ["Closed"]
      await updateViewFilter(filterTable.id, viewId, {
        filter: {
          conjunction: 'and',
          filterSet: [
            {
              fieldId: statusField.id,
              value: ['Closed'],
              operator: 'isNoneOf',
            },
          ],
        },
      });

      // Paste at row 1 (Bravo, first NULL-status record)
      await apiPaste(filterTable.id, {
        viewId,
        content: 'PastedToBravo',
        ranges: [
          [0, 1],
          [0, 1],
        ],
      });

      const afterRecords = await getRecords(filterTable.id, {
        viewId,
        fieldKeyType: FieldKeyType.Id,
      });

      // Row 1 in the filtered ASC order should be Bravo (NULL status)
      // After paste, Bravo's Name should be updated
      // Note: since the Name changed, re-sort may change order
      // But we can verify by checking what was at row 1 got updated
      const updatedRecord = afterRecords.data.records.find(
        (r) => r.fields[nameField.id] === 'PastedToBravo'
      );
      expect(updatedRecord).toBeDefined();
      // The updated record should have NULL status (was Bravo)
      expect(updatedRecord?.fields[statusField.id]).toBeUndefined();
    });
  });

  describe('paste with ignoreViewQuery and collapsed groups (v1/v2)', () => {
    let groupedTable: ITableFullVo;

    beforeEach(async () => {
      groupedTable = await createTable(baseId, {
        name: 'ignore-view-query-paste-table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: {
              choices: [
                { name: 'GroupA', color: Colors.Blue },
                { name: 'GroupB', color: Colors.Green },
              ],
            },
          },
        ],
        records: [
          { fields: { Name: 'A-01', Status: 'GroupA' } },
          { fields: { Name: 'A-02', Status: 'GroupA' } },
          { fields: { Name: 'A-03', Status: 'GroupA' } },
          { fields: { Name: 'A-04', Status: 'GroupA' } },
          { fields: { Name: 'A-05', Status: 'GroupA' } },
          { fields: { Name: 'B-01', Status: 'GroupB' } },
          { fields: { Name: 'B-02', Status: 'GroupB' } },
          { fields: { Name: 'B-03', Status: 'GroupB' } },
          { fields: { Name: 'B-04', Status: 'GroupB' } },
          { fields: { Name: 'B-05', Status: 'GroupB' } },
        ],
      });
    });

    describe('paste with search hideNotMatchRow (v1/v2)', () => {
      let searchTable: ITableFullVo;

      beforeEach(async () => {
        searchTable = await createTable(baseId, {
          name: 'search-hide-not-match-paste-table',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText },
            { name: 'Count', type: FieldType.Number },
            { name: 'Notes', type: FieldType.LongText },
          ],
          records: [
            { fields: { Name: 'Alpha', Count: 10 } },
            { fields: { Name: 'target-one', Count: 20 } },
            { fields: { Name: 'Bravo', Count: 30 } },
            { fields: { Name: 'target-two', Count: 40 } },
            { fields: { Name: 'Charlie', Count: 50 } },
          ],
        });
      });

      afterEach(async () => {
        await permanentDeleteTable(baseId, searchTable.id);
      });

      it.each(
        isForceV2
          ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
          : [
              { label: 'v1', useV2: false, v2Header: 'false' },
              { label: 'v2', useV2: true, v2Header: 'true' },
            ]
      )('should respect search hidden-row offsets in $label', async ({ useV2, v2Header }) => {
        const nameField = searchTable.fields.find((field) => field.name === 'Name')!;
        const viewId = searchTable.views[0].id;

        const res = await pasteWithCanary(
          searchTable.id,
          {
            viewId,
            content: 'SearchBridge1\nSearchBridge2',
            ranges: [
              [0, 0],
              [0, 1],
            ],
            search: ['target', '', true],
          },
          useV2
        );

        expect(res.status).toBe(200);
        expect(res.headers['x-teable-v2']).toBe(v2Header);

        const records = await getRecords(searchTable.id, {
          viewId,
          fieldKeyType: FieldKeyType.Id,
        });

        expect(records.data.records[0].fields[nameField.id]).toBe('Alpha');
        expect(records.data.records[1].fields[nameField.id]).toBe('SearchBridge1');
        expect(records.data.records[2].fields[nameField.id]).toBe('Bravo');
        expect(records.data.records[3].fields[nameField.id]).toBe('SearchBridge2');
        expect(records.data.records[4].fields[nameField.id]).toBe('Charlie');
      });

      it.each(
        isForceV2
          ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
          : [
              { label: 'v1', useV2: false, v2Header: 'false' },
              { label: 'v2', useV2: true, v2Header: 'true' },
            ]
      )(
        'should paste to the second physical row in $label when it is also the second visible search hit',
        async ({ useV2, v2Header }) => {
          const adjacentTable = await createTable(baseId, {
            name: `search-adjacent-visible-hit-paste-${Date.now()}`,
            fields: [
              { name: 'Name', type: FieldType.SingleLineText },
              { name: 'Count', type: FieldType.Number },
              { name: 'Notes', type: FieldType.LongText },
            ],
            records: [
              { fields: { Name: '1', Count: 0 } },
              { fields: { Name: '', Count: 1 } },
              { fields: { Name: 'skip-me', Count: 0 } },
            ],
          });

          try {
            const nameField = adjacentTable.fields.find((field) => field.name === 'Name')!;
            const viewId = adjacentTable.views[0].id;

            const res = await pasteWithCanary(
              adjacentTable.id,
              {
                viewId,
                content: 'VisibleSecondRow',
                ranges: [
                  [0, 1],
                  [0, 1],
                ],
                search: ['1', '', true],
              },
              useV2
            );

            expect(res.status).toBe(200);
            expect(res.headers['x-teable-v2']).toBe(v2Header);

            const records = await getRecords(adjacentTable.id, {
              viewId,
              fieldKeyType: FieldKeyType.Id,
            });

            expect(records.data.records[0].fields[nameField.id]).toBe('1');
            expect(records.data.records[1].fields[nameField.id]).toBe('VisibleSecondRow');
            expect(records.data.records[2].fields[nameField.id]).toBe('skip-me');
          } finally {
            await permanentDeleteTable(baseId, adjacentTable.id);
          }
        }
      );
    });

    afterEach(async () => {
      await permanentDeleteTable(baseId, groupedTable.id);
    });

    it.each(
      isForceV2
        ? [{ label: 'v2-forced', useV2: true, v2Header: 'true' }]
        : [
            { label: 'v1', useV2: false, v2Header: 'false' },
            { label: 'v2', useV2: true, v2Header: 'true' },
          ]
    )(
      'should target the correct row in $label when client query overrides view defaults',
      async ({ useV2, v2Header }) => {
        const nameField = groupedTable.fields.find((f) => f.name === 'Name')!;
        const statusField = groupedTable.fields.find((f) => f.name === 'Status')!;
        const viewId = groupedTable.views[0].id;

        // Deliberately keep a conflicting view default sort; request sort must win when ignoreViewQuery=true.
        await updateViewSort(groupedTable.id, viewId, {
          sort: {
            sortObjs: [{ fieldId: nameField.id, order: SortFunc.Desc }],
            manualSort: false,
          },
        });
        await updateViewFilter(groupedTable.id, viewId, {
          filter: {
            conjunction: 'and',
            filterSet: [
              {
                fieldId: statusField.id,
                operator: 'is',
                value: 'GroupA',
              },
            ],
          },
        });

        const groupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
        const orderBy = [{ fieldId: nameField.id, order: SortFunc.Asc }] as const;

        const groupedResult = await getRecords(groupedTable.id, {
          viewId,
          ignoreViewQuery: true,
          groupBy: [...groupBy],
          orderBy: [...orderBy],
          fieldKeyType: FieldKeyType.Id,
          includeQueryExtra: true,
        });

        const firstGroupHeader = groupedResult.data.extra?.groupPoints?.find(
          (point) => point.type === 0 && 'id' in point
        );
        expect(firstGroupHeader).toBeDefined();

        const collapsedGroupIds = [(firstGroupHeader as { id: string }).id];

        const pasteRes = await pasteWithCanary(
          groupedTable.id,
          {
            viewId,
            ignoreViewQuery: true,
            ranges: [
              [0, 0],
              [0, 0],
            ],
            content: 'Pasted-Target',
            filter: {
              conjunction: 'and',
              filterSet: [
                {
                  fieldId: statusField.id,
                  operator: 'isAnyOf',
                  value: ['GroupA', 'GroupB'],
                },
              ],
            },
            orderBy: [...orderBy],
            groupBy: [...groupBy],
            projection: [nameField.id, statusField.id],
            collapsedGroupIds,
          },
          useV2
        );
        expect(pasteRes.status).toBe(200);
        expect(pasteRes.headers['x-teable-v2']).toBe(v2Header);

        const allRecords = await getRecords(groupedTable.id, {
          fieldKeyType: FieldKeyType.Id,
        });

        expect(allRecords.data.records).toHaveLength(10);

        const updated = allRecords.data.records.find((record) => {
          return record.fields[nameField.id] === 'Pasted-Target';
        });
        expect(updated).toBeDefined();
        expect(updated?.fields[statusField.id]).toBe('GroupB');

        // If collapsed groups are ignored, GroupA rows are usually targeted first.
        expect(
          allRecords.data.records.some((record) => record.fields[nameField.id] === 'A-01')
        ).toBe(true);
        expect(
          allRecords.data.records.some((record) => record.fields[nameField.id] === 'B-01')
        ).toBe(false);
      }
    );

    it('T4992 should paste grouped tail rows in v2 when the view filter references Me', async () => {
      const assigneeValue = {
        id: globalThis.testConfig.userId,
        title: globalThis.testConfig.userName,
        email: globalThis.testConfig.email,
      };
      const requiredTable = await createTable(baseId, {
        name: 'T4992 grouped paste required field',
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          {
            name: 'Status',
            type: FieldType.SingleSelect,
            options: {
              choices: [
                { name: 'Need more information', color: Colors.Red },
                { name: 'Added to backlog', color: Colors.Teal },
                { name: 'Entered development workflow', color: Colors.Purple },
                { name: 'Launched', color: Colors.Green },
                { name: 'Closed as completed', color: Colors.Green },
                { name: 'Closed as not planned', color: Colors.Red },
              ],
            },
          },
          { name: 'Assignee', type: FieldType.User },
          { name: 'Email', type: FieldType.SingleLineText },
        ],
        records: [
          ...Array.from({ length: 14 }, (_, index) => ({
            fields: {
              Title: `Blank-${index + 1}`,
              Assignee: assigneeValue,
              Email: `blank-${index + 1}@example.com`,
            },
          })),
          ...Array.from({ length: 3 }, (_, index) => ({
            fields: {
              Title: `Need-${index + 1}`,
              Status: 'Need more information',
              Assignee: assigneeValue,
              Email: `need-${index + 1}@example.com`,
            },
          })),
          ...Array.from({ length: 7 }, (_, index) => ({
            fields: {
              Title: `Backlog-${index + 1}`,
              Status: 'Added to backlog',
              Assignee: assigneeValue,
              Email: `backlog-${index + 1}@example.com`,
            },
          })),
          ...Array.from({ length: 5 }, (_, index) => ({
            fields: {
              Title: `Workflow-${index + 1}`,
              Status: 'Entered development workflow',
              Assignee: assigneeValue,
              Email: `workflow-${index + 1}@example.com`,
            },
          })),
        ],
      });

      try {
        const viewId = requiredTable.views[0].id;
        const statusField = requiredTable.fields.find((field) => field.name === 'Status')!;
        const assigneeField = requiredTable.fields.find((field) => field.name === 'Assignee')!;
        const emailField = requiredTable.fields.find((field) => field.name === 'Email')!;
        await convertField(requiredTable.id, emailField.id, { ...emailField, notNull: true });
        await updateViewFilter(requiredTable.id, viewId, {
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: assigneeField.id, operator: 'is', value: Me },
              {
                fieldId: statusField.id,
                operator: 'isNoneOf',
                value: ['Closed as not planned', 'Closed as completed', 'Launched'],
              },
            ],
          },
        });
        const groupBy = [{ fieldId: statusField.id, order: SortFunc.Asc }] as const;
        await updateViewGroup(requiredTable.id, viewId, { group: [...groupBy] });

        const pasteRes = await pasteWithCanary(
          requiredTable.id,
          {
            viewId,
            content: [['Launched']],
            ranges: [
              [1, 24],
              [1, 28],
            ],
            header: [statusField],
            groupBy: [...groupBy],
          },
          true
        );

        expect(pasteRes.status).toBe(200);
        expect(pasteRes.headers['x-teable-v2']).toBe('true');

        const allRecords = await getRecords(requiredTable.id, {
          fieldKeyType: FieldKeyType.Id,
          take: 100,
        });

        expect(allRecords.data.records).toHaveLength(29);
        const workflowRecords = allRecords.data.records.filter((record) =>
          String(record.fields[requiredTable.fields[0].id] ?? '').startsWith('Workflow-')
        );
        expect(workflowRecords).toHaveLength(5);
        expect(
          workflowRecords.every((record) => record.fields[statusField.id] === 'Launched')
        ).toBe(true);
      } finally {
        await permanentDeleteTable(baseId, requiredTable.id);
      }
    });
  });
});
