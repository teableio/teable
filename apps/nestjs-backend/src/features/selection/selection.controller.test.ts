import type {
  IClearByIdRo,
  IClearSelectionStreamEvent,
  IDeleteByIdRo,
  IDeleteSelectionStreamEvent,
  IDuplicateSelectionStreamEvent,
  IPasteByIdRo,
  IPasteByIdStreamRo,
  IPasteSelectionStreamEvent,
  IRangesRo,
  IPasteRo,
  ISelectionIdsRo,
} from '@teable/openapi';
import { RangeType } from '@teable/openapi';
import type { Response } from 'express';
import type { ClsService } from 'nestjs-cls';
import type { Mocked } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../../types/cls';
import {
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../canary/interceptors/v2-indicator.interceptor';
import type { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import type { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import type { ShareViewScopeService } from '../record/share-view-scope.service';
import { SelectionController } from './selection.controller';

describe('SelectionController', () => {
  let controller: SelectionController;
  let recordOpenApiV2Service: Mocked<
    Pick<
      RecordOpenApiV2Service,
      | 'clearByIdStream'
      | 'clearStream'
      | 'deleteByIdStream'
      | 'deleteByRangeStream'
      | 'deleteRecordsByIds'
      | 'duplicateByRangeStream'
      | 'pasteByIdStream'
      | 'pasteStream'
      | 'resolveRecordIdsBySelection'
      | 'updateRecords'
    >
  >;
  let fieldOpenApiV2Service: Mocked<Pick<FieldOpenApiV2Service, 'getFields'>>;
  let cls: { get: ReturnType<typeof vi.fn> };
  let shareViewScopeService: Mocked<
    Pick<
      ShareViewScopeService,
      'assertPaste' | 'assertPasteById' | 'assertSelectionIdMutation' | 'assertSelectionMutation'
    >
  >;

  const rangesRo: IRangesRo = {
    viewId: 'viwTest',
    type: RangeType.Rows,
    ranges: [[0, 1]],
  };
  const pasteRo: IPasteRo = {
    viewId: 'viwTest',
    ranges: [
      [0, 0],
      [0, 1],
    ],
    content: [['A'], ['B']],
  };

  const createMockSseResponse = () =>
    ({
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn().mockReturnValue(true),
      end: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      flush: vi.fn(),
    }) as unknown as Response & {
      setHeader: ReturnType<typeof vi.fn>;
      flushHeaders: ReturnType<typeof vi.fn>;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      once: ReturnType<typeof vi.fn>;
      off: ReturnType<typeof vi.fn>;
    };

  const collectSseEvents = (response: ReturnType<typeof createMockSseResponse>) => {
    return response.write.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((chunk) => chunk.startsWith('data: '))
      .map((chunk) => JSON.parse(chunk.slice(6).trim()));
  };

  beforeEach(() => {
    recordOpenApiV2Service = {
      clearByIdStream: vi.fn(),
      clearStream: vi.fn(),
      deleteByIdStream: vi.fn(),
      deleteByRangeStream: vi.fn(),
      deleteRecordsByIds: vi.fn(),
      duplicateByRangeStream: vi.fn(),
      pasteByIdStream: vi.fn(),
      pasteStream: vi.fn(),
      resolveRecordIdsBySelection: vi.fn(),
      updateRecords: vi.fn(),
    };
    fieldOpenApiV2Service = {
      getFields: vi.fn(),
    };
    cls = {
      get: vi.fn(),
    };
    shareViewScopeService = {
      assertPaste: vi.fn().mockResolvedValue(undefined),
      assertPasteById: vi.fn().mockResolvedValue(undefined),
      assertSelectionIdMutation: vi.fn().mockResolvedValue(undefined),
      assertSelectionMutation: vi.fn().mockResolvedValue(undefined),
    };

    controller = new SelectionController(
      recordOpenApiV2Service as unknown as RecordOpenApiV2Service,
      fieldOpenApiV2Service as unknown as FieldOpenApiV2Service,
      cls as unknown as ClsService<IClsStore>,
      shareViewScopeService as unknown as ShareViewScopeService,
      { assertSearchAllowed: vi.fn() } as never
    );
  });

  it.each([true, false])('streams v2 clear events with useV2=%s', async (useV2) => {
    cls.get.mockImplementation((key) => {
      const values: Record<string, unknown> = {
        useV2,
        v2Reason: 'canary',
        v2Feature: 'clear',
      };
      return typeof key === 'string' ? values[key] : undefined;
    });
    const response = createMockSseResponse();

    async function* createStream(): AsyncIterable<IClearSelectionStreamEvent> {
      yield {
        id: 'progress',
        phase: 'clearing',
        batchIndex: 0,
        totalCount: 2,
        processedCount: 1,
        clearedCount: 1,
        batchProcessedCount: 1,
        batchClearedCount: 1,
      };
      yield {
        id: 'done',
        totalCount: 2,
        processedCount: 2,
        clearedCount: 2,
        data: {
          clearedCount: 2,
          clearedRecordIds: ['recV21', 'recV22'],
        },
      };
    }

    recordOpenApiV2Service.clearStream.mockResolvedValue(createStream());

    await controller.clearStream('tblV2', rangesRo, 'window-1', response as never);
    const events = collectSseEvents(response);

    expect(recordOpenApiV2Service.clearStream).toHaveBeenCalledWith('tblV2', rangesRo);
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, String(useV2));
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_REASON_HEADER, 'canary');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, 'clear');
    expect(events).toEqual([
      {
        id: 'progress',
        phase: 'clearing',
        batchIndex: 0,
        totalCount: 2,
        processedCount: 1,
        clearedCount: 1,
        batchProcessedCount: 1,
        batchClearedCount: 1,
      },
      {
        id: 'done',
        totalCount: 2,
        processedCount: 2,
        clearedCount: 2,
        data: {
          clearedCount: 2,
          clearedRecordIds: ['recV21', 'recV22'],
        },
      },
    ]);
  });

  it.each([true, false])('streams v2 delete events with useV2=%s', async (useV2) => {
    cls.get.mockImplementation((key) => {
      const values: Record<string, unknown> = {
        useV2,
        v2Reason: 'canary',
        v2Feature: 'deleteRecord',
      };
      return typeof key === 'string' ? values[key] : undefined;
    });
    const response = createMockSseResponse();

    async function* createStream(): AsyncIterable<IDeleteSelectionStreamEvent> {
      yield {
        id: 'progress',
        phase: 'deleting',
        batchIndex: 0,
        totalCount: 2,
        deletedCount: 1,
        batchDeletedCount: 1,
      };
      yield {
        id: 'done',
        totalCount: 2,
        deletedCount: 2,
        data: {
          deletedCount: 2,
          deletedRecordIds: ['recV21', 'recV22'],
        },
      };
    }

    recordOpenApiV2Service.deleteByRangeStream.mockResolvedValue(createStream());

    await controller.deleteStream('tblV2', rangesRo, 'window-1', response as never);
    const events = collectSseEvents(response);

    expect(recordOpenApiV2Service.deleteByRangeStream).toHaveBeenCalledWith('tblV2', rangesRo);
    expect(response.flushHeaders).toHaveBeenCalled();
    expect(response.end).toHaveBeenCalled();
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, String(useV2));
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_REASON_HEADER, 'canary');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, 'deleteRecord');
    expect(events).toEqual([
      {
        id: 'progress',
        phase: 'deleting',
        batchIndex: 0,
        totalCount: 2,
        deletedCount: 1,
        batchDeletedCount: 1,
      },
      {
        id: 'done',
        totalCount: 2,
        deletedCount: 2,
        data: {
          deletedCount: 2,
          deletedRecordIds: ['recV21', 'recV22'],
        },
      },
    ]);
  });

  it('converts stream failures into error events', async () => {
    cls.get.mockImplementation((key) => (key === 'useV2' ? true : undefined));

    async function* createFailingStream(): AsyncIterable<IDeleteSelectionStreamEvent> {
      yield* [];
      throw new Error('stream failed');
    }

    recordOpenApiV2Service.deleteByRangeStream.mockResolvedValue(createFailingStream());
    const response = createMockSseResponse();

    await controller.deleteStream('tblV2', rangesRo, undefined, response as never);
    const events = collectSseEvents(response);

    expect(events).toEqual([
      {
        id: 'error',
        phase: 'deleting',
        batchIndex: -1,
        totalCount: 0,
        deletedCount: 0,
        recordIds: [],
        message: 'stream failed',
      },
    ]);
  });

  it.each([true, false])('streams v2 duplicate events with useV2=%s', async (useV2) => {
    cls.get.mockImplementation((key) => (key === 'useV2' ? useV2 : undefined));

    async function* createStream(): AsyncIterable<IDuplicateSelectionStreamEvent> {
      yield {
        id: 'progress',
        phase: 'duplicating',
        batchIndex: 0,
        totalCount: 2,
        duplicatedCount: 1,
        batchDuplicatedCount: 1,
      };
      yield {
        id: 'done',
        totalCount: 2,
        duplicatedCount: 2,
        data: {
          duplicatedCount: 2,
          duplicatedRecordIds: ['recCopy1', 'recCopy2'],
        },
      };
    }

    recordOpenApiV2Service.duplicateByRangeStream.mockResolvedValue(createStream());
    const response = createMockSseResponse();

    await controller.duplicateStream('tblV2', rangesRo, response as never);
    const events = collectSseEvents(response);

    expect(recordOpenApiV2Service.duplicateByRangeStream).toHaveBeenCalledWith('tblV2', rangesRo);
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, String(useV2));
    expect(events).toEqual([
      {
        id: 'progress',
        phase: 'duplicating',
        batchIndex: 0,
        totalCount: 2,
        duplicatedCount: 1,
        batchDuplicatedCount: 1,
      },
      {
        id: 'done',
        totalCount: 2,
        duplicatedCount: 2,
        data: {
          duplicatedCount: 2,
          duplicatedRecordIds: ['recCopy1', 'recCopy2'],
        },
      },
    ]);
  });

  it.each([true, false])('streams v2 paste events with useV2=%s', async (useV2) => {
    cls.get.mockImplementation((key) => (key === 'useV2' ? useV2 : undefined));

    async function* createStream(): AsyncIterable<IPasteSelectionStreamEvent> {
      yield {
        id: 'progress',
        phase: 'pasting',
        batchIndex: 0,
        totalCount: 2,
        processedCount: 1,
        updatedCount: 1,
        createdCount: 0,
        batchProcessedCount: 1,
      };
      yield {
        id: 'done',
        totalCount: 2,
        processedCount: 2,
        updatedCount: 1,
        createdCount: 1,
        data: {
          updatedCount: 1,
          createdCount: 1,
          createdRecordIds: ['recPaste1'],
        },
      };
    }

    recordOpenApiV2Service.pasteStream.mockResolvedValue(createStream());
    const response = createMockSseResponse();

    const windowId = useV2 ? undefined : 'window-2';
    await controller.pasteStream('tblV2', pasteRo, windowId, response as never);
    const events = collectSseEvents(response);

    expect(recordOpenApiV2Service.pasteStream).toHaveBeenCalledWith('tblV2', pasteRo, {
      windowId,
    });
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, String(useV2));
    expect(events).toEqual([
      {
        id: 'progress',
        phase: 'pasting',
        batchIndex: 0,
        totalCount: 2,
        processedCount: 1,
        updatedCount: 1,
        createdCount: 0,
        batchProcessedCount: 1,
      },
      {
        id: 'done',
        totalCount: 2,
        processedCount: 2,
        updatedCount: 1,
        createdCount: 1,
        data: {
          updatedCount: 1,
          createdCount: 1,
          createdRecordIds: ['recPaste1'],
        },
      },
    ]);
  });
  // Regression guard for the share-view scope bypass: the *-by-id endpoints are
  // id-addressed siblings of the range endpoints and must run the same
  // ShareViewScopeService assertion before touching any record.
  describe('share view scope on the *-by-id endpoints', () => {
    const scopeError = new Error('Record(recOutside) is not writable through share view shrTest');
    const selection = { recordIds: ['recOutside'], fieldIds: ['fldHidden'] };
    const clearByIdRo = { viewId: 'viwTest', selection } as IClearByIdRo;
    const deleteByIdRo = { viewId: 'viwTest', selection } as IDeleteByIdRo;
    const pasteByIdRo = { viewId: 'viwTest', selection, content: 'OVERWRITTEN' } as IPasteByIdRo;
    const selectionIdsRo = {
      viewId: 'viwTest',
      selection: { allRecords: true },
    } as ISelectionIdsRo;
    const pasteByIdStreamRo = {
      ...selectionIdsRo,
      content: 'OVERWRITTEN',
    } as IPasteByIdStreamRo;

    const expectNoMutation = () => {
      expect(recordOpenApiV2Service.updateRecords).not.toHaveBeenCalled();
      expect(recordOpenApiV2Service.deleteRecordsByIds).not.toHaveBeenCalled();
      expect(recordOpenApiV2Service.clearByIdStream).not.toHaveBeenCalled();
      expect(recordOpenApiV2Service.deleteByIdStream).not.toHaveBeenCalled();
      expect(recordOpenApiV2Service.pasteByIdStream).not.toHaveBeenCalled();
    };

    it('asserts the scope on clear-by-id before mutating', async () => {
      shareViewScopeService.assertSelectionIdMutation.mockRejectedValue(scopeError);

      await expect(controller.clearById('tblTest', clearByIdRo, undefined)).rejects.toThrow(
        scopeError
      );
      expect(shareViewScopeService.assertSelectionIdMutation).toHaveBeenCalledWith(
        'tblTest',
        clearByIdRo
      );
      expectNoMutation();
    });

    it('asserts the scope on clear-by-id-stream before mutating', async () => {
      shareViewScopeService.assertSelectionIdMutation.mockRejectedValue(scopeError);
      const response = createMockSseResponse();

      await expect(
        controller.clearByIdStream('tblTest', selectionIdsRo, response as never)
      ).rejects.toThrow(scopeError);
      expect(shareViewScopeService.assertSelectionIdMutation).toHaveBeenCalledWith(
        'tblTest',
        selectionIdsRo
      );
      expectNoMutation();
    });

    it('asserts the scope on delete-by-id before mutating', async () => {
      shareViewScopeService.assertSelectionIdMutation.mockRejectedValue(scopeError);

      await expect(controller.deleteById('tblTest', deleteByIdRo, undefined)).rejects.toThrow(
        scopeError
      );
      expect(shareViewScopeService.assertSelectionIdMutation).toHaveBeenCalledWith(
        'tblTest',
        deleteByIdRo
      );
      expectNoMutation();
    });

    it('asserts the scope on delete-by-id-stream before mutating', async () => {
      shareViewScopeService.assertSelectionIdMutation.mockRejectedValue(scopeError);
      const response = createMockSseResponse();

      await expect(
        controller.deleteByIdStream('tblTest', selectionIdsRo, response as never)
      ).rejects.toThrow(scopeError);
      expect(shareViewScopeService.assertSelectionIdMutation).toHaveBeenCalledWith(
        'tblTest',
        selectionIdsRo
      );
      expectNoMutation();
    });

    it('asserts the scope on paste-by-id before mutating', async () => {
      shareViewScopeService.assertPasteById.mockRejectedValue(scopeError);

      await expect(controller.pasteById('tblTest', pasteByIdRo, undefined)).rejects.toThrow(
        scopeError
      );
      expect(shareViewScopeService.assertPasteById).toHaveBeenCalledWith('tblTest', pasteByIdRo);
      expectNoMutation();
    });

    it('asserts the scope on paste-by-id-stream before mutating', async () => {
      shareViewScopeService.assertPasteById.mockRejectedValue(scopeError);
      const response = createMockSseResponse();

      await expect(
        controller.pasteByIdStream('tblTest', pasteByIdStreamRo, undefined, response as never)
      ).rejects.toThrow(scopeError);
      expect(shareViewScopeService.assertPasteById).toHaveBeenCalledWith(
        'tblTest',
        pasteByIdStreamRo
      );
      expectNoMutation();
    });
  });

  it('uses the v2 by-id delete stream with useV2=false', async () => {
    cls.get.mockImplementation((key) => (key === 'useV2' ? false : undefined));
    async function* createStream(): AsyncIterable<IDeleteSelectionStreamEvent> {
      yield {
        id: 'done',
        totalCount: 2,
        deletedCount: 2,
        data: { deletedCount: 2, deletedRecordIds: ['recV21', 'recV22'] },
      };
    }

    recordOpenApiV2Service.deleteByIdStream.mockResolvedValue(createStream());
    const response = createMockSseResponse();
    const ro: ISelectionIdsRo = { selection: { recordIds: ['recV21', 'recV22'] } };

    await controller.deleteByIdStream('tblV2', ro, response as never, 'window-1');
    const events = collectSseEvents(response);

    expect(recordOpenApiV2Service.deleteByIdStream).toHaveBeenCalledWith('tblV2', ro);
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'false');
    expect(events.at(-1)).toMatchObject({
      id: 'done',
      totalCount: 2,
      deletedCount: 2,
      data: { deletedCount: 2, deletedRecordIds: ['recV21', 'recV22'] },
    });
  });
});
