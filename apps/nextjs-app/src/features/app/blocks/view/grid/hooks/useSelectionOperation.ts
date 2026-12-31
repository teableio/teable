/* eslint-disable sonarjs/no-duplicate-string */
import type { UseMutateAsyncFunction } from '@tanstack/react-query';
import { useMutation } from '@tanstack/react-query';
import {
  FieldType,
  fieldVoSchema,
  extractFieldIdsFromFilter,
  HttpErrorCode,
  parseClipboardText,
  type HttpError,
} from '@teable/core';
import type {
  ICopyVo,
  IClearSelectionStreamDoneEvent,
  IClearSelectionStreamErrorEvent,
  IClearSelectionStreamProgressEvent,
  IDeleteSelectionStreamDoneEvent,
  IDeleteSelectionStreamErrorEvent,
  IDeleteSelectionStreamProgressEvent,
  IDuplicateSelectionStreamDoneEvent,
  IDuplicateSelectionStreamErrorEvent,
  IDuplicateSelectionStreamProgressEvent,
  IClearByIdRo,
  IPasteByIdRo,
  IDeleteByIdRo,
  ICopyByIdRo,
  IGroupPointsVo,
  IPasteByIdStreamRo,
  IPasteSelectionStreamDoneEvent,
  IPasteSelectionStreamErrorEvent,
  IPasteSelectionStreamProgressEvent,
  IPasteRo,
  IRangesRo,
  ISelectionIdsRo,
  IShareViewRecordsRo,
  ITemporaryPasteRo,
  ITemporaryPasteVo,
} from '@teable/openapi';
import {
  archiveRecords as archiveRecordsApi,
  archiveRecordsStream,
  BASE_SHARE_ID_HEADER,
  SHARE_VIEW_ID_HEADER,
  MAX_ARCHIVE_RECORDS_PER_REQUEST,
  clearById,
  clearSelectionByIdStream,
  copy,
  copyById,
  deleteSelectionByIdStream,
  duplicateSelectionStream,
  ensureUndoRedoWindowIdHeader,
  getIdsFromRanges,
  getShareViewRecordIds,
  getShareViewVersion,
  IdReturnType,
  pasteById,
  pasteSelectionByIdStream,
  RangeType,
  saveQueryParams,
  shareViewCopy,
  TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER,
  temporaryPaste,
} from '@teable/openapi';
import type { CombinedSelection, IRecordIndexMap } from '@teable/sdk';
import {
  collectRelevantFieldIds,
  useBaseId,
  useFields,
  useSearch,
  useTableId,
  useTableListener,
  resolveRecordOrderBy,
  useView,
  useViewId,
  usePersonalView,
  getHttpErrorMessage,
  redirectToUnauthenticatedAuth,
  getLocalizationMessage,
  LARGE_QUERY_THRESHOLD,
  SelectionRegionType,
  useRowCount,
} from '@teable/sdk';
import {
  extractUsageLimitReason,
  getUsageLimitTriggerFromError,
  UsageLimitModalType,
  UsageLimitTrigger,
  useUsageLimitModalStore,
} from '@teable/sdk/components/billing/store';
import {
  AppContext,
  FieldContext,
  ShareViewContext,
  TablePermissionContext,
} from '@teable/sdk/context';
import { useConfirm } from '@teable/ui-lib/base';
import { toast } from '@teable/ui-lib/shadcn/ui/sonner';
import type { AxiosResponse } from 'axios';
import { useTranslation } from 'next-i18next';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useShareContext } from '@/features/app/context/ShareContext';
import { isHTTPS, isLocalhost } from '@/features/app/utils';
import { serializerCellValueHtml, serializerHtml } from '@/features/app/utils/clipboard';
import { tableConfig } from '@/features/i18n/table.config';
import {
  getEffectCellCount,
  getEffectRows,
  getGroupLastRowIndex,
  selectionIncludesEditableField,
  selectionCoverAttachments,
  shouldUseClearSelectionStream,
  shouldUseDeleteSelectionStream,
  shouldUseDuplicateSelectionStream,
  shouldUsePasteSelectionStream,
} from '../utils';
import {
  ClipboardTypes,
  copyHandler,
  filePasteHandler,
  getCellPasteInfo,
  rangeTypes,
  textPasteHandlerWithData,
} from '../utils/copyAndPaste';
import { getSyncCopyData } from '../utils/getSyncCopyData';
import { resolveGridSelectionForChat } from '../utils/gridSelectionChat';
import {
  buildSelectionViewQuery,
  buildSharedViewCopyRequest,
  getSelectionGroupBy,
} from '../utils/selectionViewQuery';
import { useSyncSelectionStore } from './useSelectionStore';

const clearToastId = 'clearToastId';
const archiveToastId = 'archiveToastId';
const temporaryPasteCountHeader = TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER.toLowerCase();

// Mirrors the global axios interceptor (queryClient.tsx): stream/SSE requests bypass it, so
// usage-limit responses must open the upgrade modal here instead of surfacing raw errors.
const handleUsageLimitError = (error: unknown): boolean => {
  const { status, code } = error as HttpError;
  if (status !== 402) return false;
  useUsageLimitModalStore.setState({
    modalType:
      code === HttpErrorCode.CREDIT_LIMIT_EXCEEDED
        ? UsageLimitModalType.CreditInsufficient
        : UsageLimitModalType.Upgrade,
    modalOpen: true,
    reason: extractUsageLimitReason(error),
    trigger: getUsageLimitTriggerFromError(UsageLimitTrigger.Server402, error),
  });
  return true;
};

const appendSharedPage = (
  recordIds: string[],
  ids: string[],
  skip: number,
  overlap: number,
  recordMap: IRecordIndexMap,
  assertStableSelection: (stable: boolean) => void
) => {
  assertStableSelection(!overlap || ids[0] === recordIds.at(-1));
  for (let index = overlap; index < ids.length; index++) {
    const loaded = recordMap[skip + index]?.id;
    assertStableSelection(!loaded || loaded === ids[index]);
    recordIds.push(ids[index]);
  }
};

// Overlap pages by one ID to catch offset shifts even before a live change arrives.
const loadSharedRecordIds = async (
  shareId: string,
  viewId: string,
  ranges: [number, number][],
  rowCount: number | null | undefined,
  query: IShareViewRecordsRo,
  recordMap: IRecordIndexMap,
  hasChanged: () => boolean,
  changedMessage: string
) => {
  const assertStableSelection = (stable: boolean) => {
    if (!stable) throw new Error(changedMessage);
  };
  // Equal page boundaries cannot detect a saved filter, sort or group changing later rows.
  const paged = ranges.length > 1 || ranges.some(([start, end]) => end - start >= 1000);
  const version = paged ? await getShareViewVersion(shareId, viewId) : undefined;
  if (paged) {
    assertStableSelection(version != null);
    assertStableSelection(!hasChanged());
  }
  const recordIds: string[] = [];
  for (const [start, end] of ranges) {
    let next = start;
    while (next <= end) {
      const overlap = next === start ? 0 : 1;
      const skip = next - overlap;
      // RowCountProvider may still have the previous filter's count. Read the full target.
      const take = Math.min(1000, end - skip + 1);
      const {
        data: { ids },
      } = await getShareViewRecordIds(shareId, { ...query, skip, take });
      // A stale count and a concurrent append look identical. Never silently switch
      // between overwriting and inserting when the observed boundary disagrees.
      assertStableSelection(rowCount != null && ids.length === Math.min(take, rowCount - skip));
      assertStableSelection(!hasChanged());
      appendSharedPage(recordIds, ids, skip, overlap, recordMap, assertStableSelection);
      next = skip + ids.length;
      if (ids.length < take) break;
    }
  }
  if (paged) {
    const current = await getShareViewVersion(shareId, viewId);
    assertStableSelection(current === version && !hasChanged());
  }
  assertStableSelection(new Set(recordIds).size === recordIds.length);
  return recordIds;
};

const getPasteContentColumnCount = (content: IPasteByIdRo['content']) => {
  if (Array.isArray(content)) {
    return content.reduce((max, row) => Math.max(max, row.length), 0);
  }

  return content
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .reduce((max, row) => Math.max(max, row.length ? row.split('\t').length : 0), 0);
};

type StreamDialogStatus = 'running' | 'success' | 'partial' | 'error';
type StreamDialogMode = 'confirm' | 'progress';
type PendingDeleteSelection = {
  deleteRo: IDeleteByIdRo;
  totalCount: number;
};
type PendingClearSelection = {
  clearRo: IClearByIdRo;
  totalCount: number;
};
type PendingDuplicateSelection = {
  duplicateRo: IRangesRo;
  totalCount: number;
};
type PendingPasteSelection = {
  pasteRo: IPasteByIdRo;
  totalCount: number;
};
type PasteSelectionRequestOptions = {
  affectedRows: number;
  updateTemporaryData?: (records: ITemporaryPasteVo) => void | Promise<void>;
};

const readPasteInput = (e: React.ClipboardEvent, selectionRows: number, temporary: boolean) => {
  const { files, types } = e.clipboardData;
  const hasHtml = types.includes(ClipboardTypes.html);
  const hasTextType = types.includes(ClipboardTypes.text);
  const html = hasHtml ? e.clipboardData.getData(ClipboardTypes.html) : '';
  const text = hasTextType ? e.clipboardData.getData(ClipboardTypes.text) : '';
  const htmlRows = hasHtml ? (getCellPasteInfo(e).cellValues?.length ?? 0) : 0;
  const confirmationRows = Math.max(selectionRows, htmlRows);
  const contentRows = hasHtml ? htmlRows : parseClipboardText(text).length;
  const affectedRows = Math.max(selectionRows, contentRows);
  return {
    clipboard: {
      hasTextType,
      html,
      text,
      hasHtml,
      files: Array.from(files) as unknown as FileList,
    },
    confirmationRows,
    affectedRows,
    // Temporary rows use their own confirmation flow after preparation.
    shouldUsePasteStream: shouldUsePasteSelectionStream(
      temporary ? confirmationRows : affectedRows
    ),
  };
};

const toSelectionIdsRo = (selectionRo: IClearByIdRo | IDeleteByIdRo): ISelectionIdsRo => {
  const { selection, ...query } = selectionRo;
  return {
    ...query,
    selection: {
      ...(selection.recordIds != null ? { recordIds: selection.recordIds } : { allRecords: true }),
      ...(selection.excludeRecordIds?.length
        ? { excludedRecordIds: selection.excludeRecordIds }
        : {}),
      ...('fieldIds' in selection && selection.fieldIds?.length
        ? { fieldIds: selection.fieldIds }
        : {}),
    },
  };
};

const toPasteByIdStreamRo = (pasteRo: IPasteByIdRo): IPasteByIdStreamRo => {
  const { content, header, newRecordFields, ...selectionRo } = pasteRo;
  return {
    ...toSelectionIdsRo(selectionRo),
    content,
    header,
    newRecordFields,
  };
};

export const useSelectionOperation = (props?: {
  collapsedGroupIds?: string[];
  groupPoints?: IGroupPointsVo | null;
  // Field values for the records a paste creates past the row at rowIndex
  getNewRecordFields?: (rowIndex: number) => Record<string, unknown>;
  copyReq?: UseMutateAsyncFunction<AxiosResponse<ICopyVo>, unknown, IRangesRo, unknown>;
}) => {
  const { collapsedGroupIds, groupPoints, getNewRecordFields, copyReq } = props || {};
  // Read at paste time: the grid rebuilds this callback on every render.
  const getNewRecordFieldsRef = useRef(getNewRecordFields);
  getNewRecordFieldsRef.current = getNewRecordFields;
  const baseId = useBaseId();
  const tableId = useTableId();
  const viewId = useViewId();
  const {
    shareId: shareViewId,
    tableId: shareTableId,
    view: storedView,
  } = useContext(ShareViewContext);
  const { shareId } = useShareContext();
  const baseShareId = useContext(AppContext)?.baseShareId;
  // Native fetch skips the axios interceptor. Use the page share, since a nested
  // link view can replace the SDK's shareId with a field id.
  const getStreamHeaders = useCallback(() => {
    const headers: Record<string, string> = { 'X-Window-Id': ensureUndoRedoWindowIdHeader() };
    if (baseShareId) {
      headers[BASE_SHARE_ID_HEADER] = baseShareId;
    } else if (shareId) {
      headers[SHARE_VIEW_ID_HEADER] = shareId;
    }
    return headers;
  }, [baseShareId, shareId]);
  const fields = useFields();
  const view = useView();
  const { searchQuery, filteringSearchQuery, admission } = useSearch();
  const search = admission?.required ? undefined : searchQuery;
  const { personalViewCommonQuery } = usePersonalView();
  const rowCount = useRowCount();
  const { recordReadFilter } = useContext(TablePermissionContext);
  const shareRevision = useRef(0);
  useTableListener(shareTableId, ['addRecord', 'deleteRecord', 'setRecord'], (action, payload) => {
    // Missing field information is unknown, and an empty list can mean a row reorder.
    const changed = payload?.fieldIds;
    if (action === 'setRecord' && Array.isArray(changed) && changed.length) {
      const relevant = collectRelevantFieldIds({
        queryFilter: view?.filter,
        viewFilter: storedView?.filter ?? undefined,
        search: filteringSearchQuery,
        orderBy: view?.sort?.sortObjs,
        groupBy: view?.group,
        extraFieldIds: [
          ...(storedView?.sort?.sortObjs.map(({ fieldId }) => fieldId) ?? []),
          ...extractFieldIdsFromFilter(recordReadFilter, true),
        ],
      });
      if (relevant && !changed.some((id) => relevant.has(id))) return;
    }
    shareRevision.current++;
  });

  // Parameters for retrieving selected records in plugins
  useSyncSelectionStore({
    groupBy: view?.group,
    personalViewCommonQuery,
    collapsedGroupIds,
    search,
    fields,
  });

  const { t } = useTranslation(tableConfig.i18nNamespaces);
  const [clearProgress, setClearProgress] = useState<IClearSelectionStreamProgressEvent | null>(
    null
  );
  const [clearSummary, setClearSummary] = useState<IClearSelectionStreamDoneEvent | null>(null);
  const [clearErrors, setClearErrors] = useState<IClearSelectionStreamErrorEvent[]>([]);
  const [clearProgressStatus, setClearProgressStatus] = useState<StreamDialogStatus | null>(null);
  const [isClearProgressOpen, setIsClearProgressOpen] = useState(false);
  const [clearDialogMode, setClearDialogMode] = useState<StreamDialogMode | null>(null);
  const [pendingClearSelection, setPendingClearSelection] = useState<PendingClearSelection | null>(
    null
  );
  const deleteStreamAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  // Claim the dialog synchronously, before another clipboard event can start an ID lookup.
  const activePaste = useRef<'preparing' | PendingPasteSelection | 'running' | null>(null);
  const preparingPasteToast = useRef<string | number | null>(null);
  const dismissPreparingPaste = useCallback(() => {
    if (activePaste.current === 'preparing') activePaste.current = null;
    if (preparingPasteToast.current == null) return;
    toast.dismiss(preparingPasteToast.current);
    preparingPasteToast.current = null;
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      // Do not abort already-confirmed deletes when the user switches tables or
      // leaves the view; only suppress React state updates after unmount.
      isMountedRef.current = false;
      dismissPreparingPaste();
    };
  }, [dismissPreparingPaste]);
  const [deleteProgress, setDeleteProgress] = useState<IDeleteSelectionStreamProgressEvent | null>(
    null
  );
  const [deleteSummary, setDeleteSummary] = useState<IDeleteSelectionStreamDoneEvent | null>(null);
  const [deleteErrors, setDeleteErrors] = useState<IDeleteSelectionStreamErrorEvent[]>([]);
  const [deleteProgressStatus, setDeleteProgressStatus] = useState<StreamDialogStatus | null>(null);
  const [isDeleteProgressOpen, setIsDeleteProgressOpen] = useState(false);
  const [deleteDialogMode, setDeleteDialogMode] = useState<StreamDialogMode | null>(null);
  const [pendingDeleteSelection, setPendingDeleteSelection] =
    useState<PendingDeleteSelection | null>(null);
  const [duplicateProgress, setDuplicateProgress] =
    useState<IDuplicateSelectionStreamProgressEvent | null>(null);
  const [duplicateSummary, setDuplicateSummary] =
    useState<IDuplicateSelectionStreamDoneEvent | null>(null);
  const [duplicateErrors, setDuplicateErrors] = useState<IDuplicateSelectionStreamErrorEvent[]>([]);
  const [duplicateProgressStatus, setDuplicateProgressStatus] = useState<StreamDialogStatus | null>(
    null
  );
  const [isDuplicateProgressOpen, setIsDuplicateProgressOpen] = useState(false);
  const [duplicateDialogMode, setDuplicateDialogMode] = useState<StreamDialogMode | null>(null);
  const [pendingDuplicateSelection, setPendingDuplicateSelection] =
    useState<PendingDuplicateSelection | null>(null);
  const [pasteProgress, setPasteProgress] = useState<IPasteSelectionStreamProgressEvent | null>(
    null
  );
  const [pasteSummary, setPasteSummary] = useState<IPasteSelectionStreamDoneEvent | null>(null);
  const [pasteErrors, setPasteErrors] = useState<IPasteSelectionStreamErrorEvent[]>([]);
  const [pasteProgressStatus, setPasteProgressStatus] = useState<StreamDialogStatus | null>(null);
  const [isPasteProgressOpen, setIsPasteProgressOpen] = useState(false);
  const [pasteDialogMode, setPasteDialogMode] = useState<StreamDialogMode | null>(null);
  const [pendingPasteSelection, setPendingPasteSelection] = useState<PendingPasteSelection | null>(
    null
  );
  const streamedPasteSkippedUserCount = useRef<number | undefined>(undefined);

  const closeDeleteProgressDialog = useCallback(() => {
    setIsDeleteProgressOpen(false);
    setDeleteProgress(null);
    setDeleteSummary(null);
    setDeleteErrors([]);
    setDeleteProgressStatus(null);
    setDeleteDialogMode(null);
    setPendingDeleteSelection(null);
  }, []);

  const closeClearProgressDialog = useCallback(() => {
    setIsClearProgressOpen(false);
    setClearProgress(null);
    setClearSummary(null);
    setClearErrors([]);
    setClearProgressStatus(null);
    setClearDialogMode(null);
    setPendingClearSelection(null);
  }, []);

  const closeDuplicateProgressDialog = useCallback(() => {
    setIsDuplicateProgressOpen(false);
    setDuplicateProgress(null);
    setDuplicateSummary(null);
    setDuplicateErrors([]);
    setDuplicateProgressStatus(null);
    setDuplicateDialogMode(null);
    setPendingDuplicateSelection(null);
  }, []);

  const closePasteProgressDialog = useCallback(() => {
    if (activePaste.current !== pendingPasteSelection) return;
    activePaste.current = null;
    setIsPasteProgressOpen(false);
    setPasteProgress(null);
    setPasteSummary(null);
    setPasteErrors([]);
    setPasteProgressStatus(null);
    setPasteDialogMode(null);
    setPendingPasteSelection(null);
  }, [pendingPasteSelection]);

  const ensureDeleteProgressDialogError = useCallback(
    (message: string) => {
      setDeleteDialogMode('progress');
      setDeleteProgressStatus('error');
      setDeleteErrors((previous) =>
        previous.length
          ? previous
          : [
              {
                id: 'error',
                phase: 'deleting',
                batchIndex: -1,
                totalCount: deleteProgress?.totalCount ?? 0,
                deletedCount: deleteSummary?.deletedCount ?? deleteProgress?.deletedCount ?? 0,
                recordIds: [],
                message,
              },
            ]
      );
      setIsDeleteProgressOpen(true);
    },
    [deleteProgress?.deletedCount, deleteProgress?.totalCount, deleteSummary?.deletedCount]
  );

  const ensureClearProgressDialogError = useCallback(
    (message: string) => {
      setClearDialogMode('progress');
      setClearProgressStatus('error');
      setClearErrors((previous) =>
        previous.length
          ? previous
          : [
              {
                id: 'error',
                phase: 'clearing',
                batchIndex: -1,
                totalCount: clearProgress?.totalCount ?? 0,
                processedCount: clearSummary?.processedCount ?? clearProgress?.processedCount ?? 0,
                clearedCount: clearSummary?.clearedCount ?? clearProgress?.clearedCount ?? 0,
                recordIds: [],
                message,
              },
            ]
      );
      setIsClearProgressOpen(true);
    },
    [
      clearProgress?.clearedCount,
      clearProgress?.processedCount,
      clearProgress?.totalCount,
      clearSummary?.clearedCount,
      clearSummary?.processedCount,
    ]
  );

  const openDeleteConfirmationDialog = useCallback(
    (deleteRo: IDeleteByIdRo, totalCount: number) => {
      setDeleteProgress(null);
      setDeleteSummary(null);
      setDeleteErrors([]);
      setDeleteProgressStatus(null);
      setPendingDeleteSelection({ deleteRo, totalCount });
      setDeleteDialogMode('confirm');
      setIsDeleteProgressOpen(true);
    },
    []
  );

  const openClearConfirmationDialog = useCallback((clearRo: IClearByIdRo, totalCount: number) => {
    setClearProgress(null);
    setClearSummary(null);
    setClearErrors([]);
    setClearProgressStatus(null);
    setPendingClearSelection({ clearRo, totalCount });
    setClearDialogMode('confirm');
    setIsClearProgressOpen(true);
  }, []);

  const ensureDuplicateProgressDialogError = useCallback(
    (message: string) => {
      setDuplicateDialogMode('progress');
      setDuplicateProgressStatus('error');
      setDuplicateErrors((previous) =>
        previous.length
          ? previous
          : [
              {
                id: 'error',
                phase: 'duplicating',
                batchIndex: -1,
                totalCount: duplicateProgress?.totalCount ?? 0,
                duplicatedCount:
                  duplicateSummary?.duplicatedCount ?? duplicateProgress?.duplicatedCount ?? 0,
                recordIds: [],
                message,
              },
            ]
      );
      setIsDuplicateProgressOpen(true);
    },
    [
      duplicateProgress?.duplicatedCount,
      duplicateProgress?.totalCount,
      duplicateSummary?.duplicatedCount,
    ]
  );

  const openDuplicateConfirmationDialog = useCallback(
    (duplicateRo: IRangesRo, totalCount: number) => {
      setDuplicateProgress(null);
      setDuplicateSummary(null);
      setDuplicateErrors([]);
      setDuplicateProgressStatus(null);
      setPendingDuplicateSelection({ duplicateRo, totalCount });
      setDuplicateDialogMode('confirm');
      setIsDuplicateProgressOpen(true);
    },
    []
  );

  const ensurePasteProgressDialogError = useCallback(
    (message: string) => {
      setPasteDialogMode('progress');
      setPasteProgressStatus('error');
      setPasteErrors((previous) =>
        previous.length
          ? previous
          : [
              {
                id: 'error',
                phase: 'pasting',
                batchIndex: -1,
                totalCount: pasteProgress?.totalCount ?? 0,
                processedCount: pasteSummary?.processedCount ?? pasteProgress?.processedCount ?? 0,
                updatedCount: pasteSummary?.updatedCount ?? pasteProgress?.updatedCount ?? 0,
                createdCount: pasteSummary?.createdCount ?? pasteProgress?.createdCount ?? 0,
                recordIds: [],
                message,
              },
            ]
      );
      setIsPasteProgressOpen(true);
    },
    [
      pasteProgress?.createdCount,
      pasteProgress?.processedCount,
      pasteProgress?.totalCount,
      pasteProgress?.updatedCount,
      pasteSummary?.createdCount,
      pasteSummary?.processedCount,
      pasteSummary?.updatedCount,
    ]
  );

  const openPasteConfirmationDialog = useCallback((pasteRo: IPasteByIdRo, totalCount: number) => {
    if (activePaste.current !== 'preparing') return;
    setPasteProgress(null);
    setPasteSummary(null);
    setPasteErrors([]);
    setPasteProgressStatus(null);
    const pending = { pasteRo, totalCount };
    activePaste.current = pending;
    setPendingPasteSelection(pending);
    setPasteDialogMode('confirm');
    setIsPasteProgressOpen(true);
  }, []);

  const viewGroup = view?.group;
  const visibleFieldIds = useMemo(() => fields.map(({ id }) => id), [fields]);
  const selectionViewQuery = useMemo(
    () => buildSelectionViewQuery({ personalViewCommonQuery, visibleFieldIds }),
    [personalViewCommonQuery, visibleFieldIds]
  );
  const groupBy = useMemo(
    () => getSelectionGroupBy({ selectionViewQuery, viewGroup }),
    [selectionViewQuery, viewGroup]
  );

  const buildSelectionRequest = useCallback(
    async (rangesRo: IRangesRo) => {
      const { collapsedGroupIds: _originalCollapsedGroupIds, ...rest } = rangesRo;
      const params = {
        ...rest,
        ...selectionViewQuery,
        viewId,
        groupBy,
        search,
      };

      if (collapsedGroupIds && collapsedGroupIds.length > LARGE_QUERY_THRESHOLD) {
        const { data } = await saveQueryParams({ params: { collapsedGroupIds } });
        return {
          ...params,
          queryId: data.queryId,
        };
      }

      return {
        ...params,
        collapsedGroupIds,
      };
    },
    [collapsedGroupIds, groupBy, search, selectionViewQuery, viewId]
  );

  const buildSelectionQueryRequest = useCallback(async () => {
    const params = {
      ...selectionViewQuery,
      viewId,
      groupBy,
      search,
    };

    if (collapsedGroupIds && collapsedGroupIds.length > LARGE_QUERY_THRESHOLD) {
      const { data } = await saveQueryParams({ params: { collapsedGroupIds } });
      return {
        ...params,
        queryId: data.queryId,
      };
    }

    return {
      ...params,
      collapsedGroupIds,
    };
  }, [collapsedGroupIds, groupBy, search, selectionViewQuery, viewId]);

  const getSelectedFieldIds = useCallback(
    (selection: CombinedSelection) => {
      const selectFieldIdsByColumnRanges = (ranges: [number, number][]) =>
        ranges.flatMap(([startCol, endCol]) =>
          fields.slice(startCol, endCol + 1).map((field) => field.id)
        );

      if (selection.type === SelectionRegionType.Columns) {
        return selectFieldIdsByColumnRanges(selection.serialize() as [number, number][]);
      }

      if (selection.type === SelectionRegionType.Cells) {
        const [[startCol], [endCol]] = selection.serialize();
        return fields.slice(startCol, endCol + 1).map((field) => field.id);
      }

      return fields.map((field) => field.id);
    },
    [fields]
  );

  const getPasteTargetFieldIds = useCallback(
    (selection: CombinedSelection, content: IPasteByIdRo['content']) => {
      if (selection.type === SelectionRegionType.Rows) {
        return fields.map((field) => field.id);
      }

      const contentColumnCount = getPasteContentColumnCount(content);
      const getFieldsFromStartColumn = (startCol: number, selectedColumnCount: number) => {
        const targetColumnCount = Math.max(selectedColumnCount, contentColumnCount);
        return fields.slice(startCol, startCol + targetColumnCount).map((field) => field.id);
      };

      if (selection.type === SelectionRegionType.Columns) {
        const [[startCol, endCol]] = selection.serialize() as [number, number][];
        return getFieldsFromStartColumn(startCol, endCol - startCol + 1);
      }

      if (selection.type === SelectionRegionType.Cells) {
        const [[startCol], [endCol]] = selection.serialize();
        return getFieldsFromStartColumn(startCol, endCol - startCol + 1);
      }

      return fields.map((field) => field.id);
    },
    [fields]
  );

  const areAllFieldsSelected = useCallback(
    (fieldIds: string[]) => {
      if (!fields.length || fieldIds.length < fields.length) {
        return false;
      }

      const selectedFieldIds = new Set(fieldIds);
      return fields.every((field) => selectedFieldIds.has(field.id));
    },
    [fields]
  );

  const isViewShare = Boolean(shareViewId && !baseShareId);
  const getRecordIdsFromLoadedRows = useCallback(
    (ranges: [number, number][], recordMap: IRecordIndexMap) => {
      const recordIds: string[] = [];
      for (const [startRow, endRow] of ranges) {
        for (let rowIndex = startRow; rowIndex <= endRow; rowIndex++) {
          const recordId = recordMap[rowIndex]?.id;
          // A share must verify its actual end before treating missing rows as inserts.
          if (!recordId && !isViewShare && rowCount != null && rowIndex >= rowCount) {
            continue;
          }
          if (!recordId) {
            return;
          }
          recordIds.push(recordId);
        }
      }
      return recordIds;
    },
    [isViewShare, rowCount]
  );

  const getExcludeRecordIdsForAllRowsSelection = useCallback(
    (ranges: [number, number][], recordMap: IRecordIndexMap) => {
      if (rowCount == null || rowCount <= 0) {
        return;
      }

      let nextSelectedRow = 0;
      const excludeRecordIds: string[] = [];
      for (const [startRow, endRow] of ranges) {
        for (let rowIndex = nextSelectedRow; rowIndex < startRow; rowIndex++) {
          const recordId = recordMap[rowIndex]?.id;
          if (!recordId) {
            return;
          }
          excludeRecordIds.push(recordId);
        }
        nextSelectedRow = endRow + 1;
      }

      for (let rowIndex = nextSelectedRow; rowIndex < rowCount; rowIndex++) {
        const recordId = recordMap[rowIndex]?.id;
        if (!recordId) {
          return;
        }
        excludeRecordIds.push(recordId);
      }

      return excludeRecordIds;
    },
    [rowCount]
  );

  const buildSelectionFieldIds = useCallback(
    (selection: CombinedSelection, fieldIds: string[], includeFieldSelection: boolean) => {
      if (
        !includeFieldSelection ||
        selection.type === SelectionRegionType.Rows ||
        areAllFieldsSelected(fieldIds)
      ) {
        return {};
      }

      return {
        fieldIds,
      };
    },
    [areAllFieldsSelected]
  );

  const getSelectionRowRanges = useCallback(
    (selection: CombinedSelection, ranges: IRangesRo['ranges']) => {
      if (selection.type === SelectionRegionType.Rows) {
        return ranges as [number, number][];
      }

      return [[ranges[0][1], ranges[1][1]]] as [number, number][];
    },
    []
  );

  const getPasteSelectionRowRanges = useCallback(
    (selection: CombinedSelection, targetRowCount: number) => {
      if (selection.type !== SelectionRegionType.Cells) {
        return;
      }

      const ranges = selection.serialize();
      const startRow = ranges[0][1];
      const endRow = startRow + Math.max(targetRowCount, 1) - 1;
      // Rows pasted past the selection stay in the group it ends in: the backend
      // creates the rest instead of overwriting the next groups
      const groupLastRow = getGroupLastRowIndex(groupPoints, ranges[1][1]);

      return [[startRow, Math.min(endRow, groupLastRow ?? endRow)]] as [number, number][];
    },
    [groupPoints]
  );

  const allFields = useContext(FieldContext)?.fields;
  const loadShareSelection = useCallback(
    (rowRanges: [number, number][], recordMap: IRecordIndexMap, cancelOnUnmount = false) => {
      if (!shareViewId || !viewId || tableId !== shareTableId) {
        throw new Error('Selection does not belong to the shared table');
      }
      const revision = shareRevision.current;
      const readable = allFields?.length
        ? new Set(
            allFields.filter((field) => field.canReadFieldRecord !== false).map(({ id }) => id)
          )
        : undefined;
      return loadSharedRecordIds(
        shareViewId,
        viewId,
        rowRanges,
        rowCount,
        {
          filter: view?.filter,
          orderBy: resolveRecordOrderBy(
            view?.sort,
            storedView?.id === viewId ? storedView?.sort : undefined,
            readable
          ),
          groupBy: view?.group,
          collapsedGroupIds,
          search: filteringSearchQuery,
          includeQueryExtra: false,
        },
        recordMap,
        () => (cancelOnUnmount && !isMountedRef.current) || revision !== shareRevision.current,
        t('table:table.actionTips.sharedRowsChanged')
      );
    },
    [
      allFields,
      collapsedGroupIds,
      filteringSearchQuery,
      rowCount,
      shareTableId,
      shareViewId,
      storedView,
      t,
      tableId,
      view,
      viewId,
    ]
  );

  const buildSelectionRecordIds = useCallback(
    async (
      selection: CombinedSelection,
      ranges: IRangesRo['ranges'],
      recordMap: IRecordIndexMap,
      options?: {
        rowRanges?: [number, number][];
        allowQueryScope?: boolean;
        cancelOnUnmount?: boolean;
      }
    ): Promise<IDeleteByIdRo['selection']> => {
      const rowRanges = options?.rowRanges ?? getSelectionRowRanges(selection, ranges);
      const selectedRowCount = rowRanges.reduce(
        (acc, [startRow, endRow]) => acc + endRow - startRow + 1,
        0
      );
      const allowQueryScope = options?.allowQueryScope ?? true;
      const isRowsSelectionWithExclusions =
        allowQueryScope &&
        rowCount != null &&
        selectedRowCount < rowCount &&
        selectedRowCount > rowCount / 2;

      if (isRowsSelectionWithExclusions) {
        const excludeRecordIds = getExcludeRecordIdsForAllRowsSelection(rowRanges, recordMap);
        if (excludeRecordIds) {
          return {
            excludeRecordIds,
          };
        }
      }

      if (allowQueryScope && rowCount != null && selectedRowCount >= rowCount) {
        return {};
      }

      const loadedRecordIds = getRecordIdsFromLoadedRows(rowRanges, recordMap);
      if (loadedRecordIds) {
        return {
          recordIds: loadedRecordIds,
        };
      }

      if (!tableId) {
        throw new Error('Selected record ids are not loaded yet');
      }

      // The table range endpoint is unavailable to view shares. The share binds its own
      // view and applies the visitor's current filter and ordering within that scope.
      if (isViewShare) {
        return {
          recordIds: await loadShareSelection(rowRanges, recordMap, options?.cancelOnUnmount),
        };
      }

      const type = rangeTypes[selection.type];
      const rangesRo = await buildSelectionRequest(
        options?.rowRanges
          ? {
              ranges: options.rowRanges,
              type: RangeType.Rows,
            }
          : {
              ranges,
              ...(type ? { type } : {}),
            }
      );
      const { data } = await getIdsFromRanges(tableId, {
        ...rangesRo,
        returnType: IdReturnType.RecordId,
      });

      return {
        recordIds: data.recordIds ?? [],
      };
    },
    [
      buildSelectionRequest,
      getExcludeRecordIdsForAllRowsSelection,
      getRecordIdsFromLoadedRows,
      getSelectionRowRanges,
      isViewShare,
      loadShareSelection,
      rowCount,
      tableId,
    ]
  );

  const resolveSelectionForChat = useCallback(
    (
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      visibleRowCount: number | null | undefined = rowCount,
      tableName?: string
    ) => {
      if (!tableId) throw new Error('Selection contains no records');
      return resolveGridSelectionForChat(selection, {
        tableId,
        viewId,
        tableName,
        rowCount: visibleRowCount,
        fields,
        recordMap,
        // Mutation requests may use all/exclusion shortcuts. A reference must materialize
        // every selected ID, including columns, under the same view/search/group query.
        loadRecordIds: async (rowRanges) =>
          (
            await buildSelectionRecordIds(
              selection,
              selection.ranges,
              {},
              {
                rowRanges,
                allowQueryScope: false,
              }
            )
          ).recordIds ?? [],
      });
    },
    [buildSelectionRecordIds, fields, rowCount, tableId, viewId]
  );

  const buildSelectionIdRequest = useCallback(
    async (
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      options?: {
        fieldIds?: string[];
        includeFieldSelection?: boolean;
        rowRanges?: [number, number][];
        allowQueryScope?: boolean;
        cancelOnUnmount?: boolean;
      }
    ) => {
      const ranges = selection.serialize();
      const selectionQueryRequest = await buildSelectionQueryRequest();
      const fieldIds = options?.fieldIds ?? getSelectedFieldIds(selection);
      const includeFieldSelection = options?.includeFieldSelection ?? true;
      const selectionFieldIds = buildSelectionFieldIds(selection, fieldIds, includeFieldSelection);

      if (selection.type === SelectionRegionType.Columns) {
        return {
          ...selectionQueryRequest,
          selection: selectionFieldIds,
        };
      }

      const selectionRecordIds = await buildSelectionRecordIds(selection, ranges, recordMap, {
        rowRanges: options?.rowRanges,
        allowQueryScope: options?.allowQueryScope,
        cancelOnUnmount: options?.cancelOnUnmount,
      });

      return {
        ...selectionQueryRequest,
        selection: {
          ...selectionRecordIds,
          ...selectionFieldIds,
        },
      };
    },
    [
      buildSelectionFieldIds,
      buildSelectionQueryRequest,
      buildSelectionRecordIds,
      getSelectedFieldIds,
    ]
  );

  const buildPasteSelectionIdRequest = useCallback(
    async (
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      fieldIds: string[],
      { affectedRows, updateTemporaryData }: PasteSelectionRequestOptions
    ) => {
      const rowRanges = getPasteSelectionRowRanges(selection, affectedRows);
      const request = await buildSelectionIdRequest(selection, recordMap, {
        fieldIds,
        rowRanges,
        allowQueryScope: !rowRanges,
        cancelOnUnmount: !updateTemporaryData && shouldUsePasteSelectionStream(affectedRows),
      });
      const targetRanges =
        rowRanges ?? (selection.type === SelectionRegionType.Rows ? selection.ranges : undefined);
      if (!targetRanges) return request;

      // The rows past the target are created, taking the values of the last target row.
      const targetRowCount = targetRanges.reduce((acc, [start, end]) => acc + end - start + 1, 0);
      const lastTargetRow = Math.max(...targetRanges.map(([, end]) => end));
      const newRecordFields =
        affectedRows > targetRowCount ? getNewRecordFieldsRef.current?.(lastTargetRow) : undefined;
      return newRecordFields && Object.keys(newRecordFields).length
        ? { ...request, newRecordFields }
        : request;
    },
    [buildSelectionIdRequest, getPasteSelectionRowRanges]
  );

  const buildCopySelectionIdRequest = useCallback(
    async (selection: CombinedSelection, recordMap: IRecordIndexMap): Promise<ICopyByIdRo> => {
      try {
        return (await buildSelectionIdRequest(selection, recordMap, {
          includeFieldSelection: true,
        })) as ICopyByIdRo;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'Selected record ids are not loaded yet'
        ) {
          throw error;
        }
        const ranges = selection.serialize();
        const type = rangeTypes[selection.type];
        const rangesRo = await buildSelectionRequest({
          ranges,
          ...(type ? { type } : {}),
        });
        const { data } = await getIdsFromRanges(tableId!, {
          ...rangesRo,
          returnType: IdReturnType.RecordId,
        });
        const { ranges: _ranges, type: _type, ...selectionQueryRequest } = rangesRo;
        const fieldIds = getSelectedFieldIds(selection);
        const selectionFieldIds = buildSelectionFieldIds(selection, fieldIds, true);

        return {
          ...selectionQueryRequest,
          selection: {
            recordIds: data.recordIds ?? [],
            ...selectionFieldIds,
          },
        };
      }
    },
    [
      buildSelectionFieldIds,
      buildSelectionIdRequest,
      buildSelectionRequest,
      getSelectedFieldIds,
      tableId,
    ]
  );

  const { mutateAsync: defaultCopyReq } = useMutation({
    mutationFn: async (copyRo: IRangesRo) => {
      const { collapsedGroupIds: _originalCollapsedGroupIds, ...rest } = copyRo;
      const params = {
        ...rest,
        ...selectionViewQuery,
        viewId,
        groupBy,
        search,
      };
      if (collapsedGroupIds && collapsedGroupIds.length > LARGE_QUERY_THRESHOLD) {
        const { data } = await saveQueryParams({ params: { collapsedGroupIds } });
        return copy(tableId!, { ...params, queryId: data.queryId });
      }
      return copy(tableId!, { ...params, collapsedGroupIds });
    },
    meta: {
      preventGlobalError: true,
    },
  });

  const { mutateAsync: defaultCopyByIdReq } = useMutation({
    mutationFn: async (copyRo: ICopyByIdRo) => copyById(tableId!, copyRo),
    meta: {
      preventGlobalError: true,
    },
  });

  const { mutateAsync: pasteReq } = useMutation({
    mutationFn: (pasteRo: IPasteByIdRo) => pasteById(tableId!, pasteRo),
    meta: {
      preventGlobalError: true,
    },
  });

  const { mutateAsync: temporaryPasteReq } = useMutation({
    mutationFn: (temporaryPasteRo: ITemporaryPasteRo) =>
      temporaryPaste(tableId!, { ...temporaryPasteRo, ...selectionViewQuery, viewId }),
    meta: {
      preventGlobalError: true,
    },
  });

  const { mutateAsync: clearReq } = useMutation({
    mutationFn: (clearRo: IClearByIdRo) => clearById(tableId!, clearRo),
    onError: () => {
      toast.dismiss(clearToastId);
    },
  });

  const copyRequest = copyReq || defaultCopyReq;

  const checkCopyAndPasteEnvironment = useCallback(() => {
    // not support http
    if (!isLocalhost() && !isHTTPS()) {
      toast.error(t('table:table.actionTips.copyAndPasteEnvironment'));
      return false;
    }
    // browser not support clipboard
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      toast.error(t('table:table.actionTips.copyAndPasteBrowser'));
      return false;
    }
    return true;
  }, [t]);

  const doCopy = useCallback(
    async (
      selection: CombinedSelection,
      getCopyData?: () => Promise<ICopyVo>,
      recordMap?: IRecordIndexMap
    ) => {
      if (!checkCopyAndPasteEnvironment()) return;
      if (!viewId || !tableId) return;

      const id = toast.loading(t('table:table.actionTips.copying'));

      const getCopyDataDefault = async () => {
        const ranges = selection.serialize();
        const type = rangeTypes[selection.type];
        const copyRo = { ranges, ...(type ? { type } : {}) };
        if (copyReq) {
          return (await copyRequest(copyRo)).data;
        }
        const sharedCopyRequest = shareViewId
          ? buildSharedViewCopyRequest({
              shareViewId,
              rangesRo: await buildSelectionRequest(copyRo),
              proxyView: view,
              visibleFieldIds,
            })
          : undefined;
        if (sharedCopyRequest) {
          return (await shareViewCopy(sharedCopyRequest.shareId, sharedCopyRequest.query)).data;
        }
        return (
          await defaultCopyByIdReq(await buildCopySelectionIdRequest(selection, recordMap ?? {}))
        ).data;
      };

      const getCopyDataInner = getCopyData ?? getCopyDataDefault;

      try {
        await copyHandler(getCopyDataInner);
        toast.success(t('table:table.actionTips.copySuccessful'), { id });
      } catch (e) {
        const error = e as Error;
        const hasFocus = document.hasFocus();
        let errorMessage = error.message;
        if (!hasFocus) {
          errorMessage = t('table:table.actionTips.copyError.noFocus');
        }
        toast.error(t('table:table.actionTips.copyFailed'), {
          description: errorMessage,
          id,
        });
        console.error('Copy error: ', error);
      }
    },
    [
      buildCopySelectionIdRequest,
      buildSelectionRequest,
      checkCopyAndPasteEnvironment,
      copyReq,
      copyRequest,
      defaultCopyByIdReq,
      shareViewId,
      tableId,
      t,
      viewId,
      view,
      visibleFieldIds,
    ]
  );

  const { confirm } = useConfirm();

  const showPasteSuccess = useCallback(
    (count = 0, toastId?: string | number | null) => {
      if (toastId == null && count <= 0) return;
      toast.success(t('table:table.actionTips.pasteSuccessful'), {
        ...(toastId != null ? { id: toastId } : {}),
        ...(count > 0
          ? { description: t('table:table.actionTips.pasteSkippedMembers', { count }) }
          : {}),
      });
    },
    [t]
  );

  useEffect(() => {
    // Outside live regions are hidden from assistive technology while the progress modal is open.
    if (isPasteProgressOpen || streamedPasteSkippedUserCount.current == null) return;
    const count = streamedPasteSkippedUserCount.current;
    streamedPasteSkippedUserCount.current = undefined;
    showPasteSuccess(count);
  }, [isPasteProgressOpen, showPasteSuccess]);

  const executePasteSelectionRequest = useCallback(
    async (
      pasteRo: IPasteByIdRo,
      totalCount: number,
      updateTemporaryData?: PasteSelectionRequestOptions['updateTemporaryData'],
      temporaryRanges?: IPasteRo['ranges']
    ) => {
      if (updateTemporaryData) {
        const res = await temporaryPasteReq({
          content: pasteRo.content,
          ranges: temporaryRanges ?? [
            [0, 0],
            [0, 0],
          ],
          header: pasteRo.header,
        });
        await updateTemporaryData(res.data);
        return Number(res.headers[temporaryPasteCountHeader]) || undefined;
      }

      if (shouldUsePasteSelectionStream(totalCount)) {
        openPasteConfirmationDialog(pasteRo, totalCount);
        return;
      }

      const { data } = await pasteReq(pasteRo);
      return data.skippedUserCount;
    },
    [openPasteConfirmationDialog, pasteReq, temporaryPasteReq]
  );

  const handleFilePasteSelection = useCallback(
    async (
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      files: FileList,
      options: PasteSelectionRequestOptions
    ) => {
      const { affectedRows, updateTemporaryData } = options;
      const isSelectionCoverAttachments = selectionCoverAttachments(selection, fields);
      if (!isSelectionCoverAttachments) {
        throw new Error(t('table:table.actionTips.pasteFileFailed'));
      }

      await filePasteHandler({
        files,
        fields,
        selection,
        recordMap,
        baseId,
        requestPaste: async (content, type, ranges) => {
          const header = [fieldVoSchema.parse(fields.find((f) => f.type === FieldType.Attachment))];
          const pasteRo = {
            ...(await buildPasteSelectionIdRequest(selection, recordMap, [header[0].id], options)),
            content,
            header,
          } as IPasteByIdRo;
          await executePasteSelectionRequest(pasteRo, affectedRows, updateTemporaryData, ranges);
        },
      });
    },
    [baseId, buildPasteSelectionIdRequest, executePasteSelectionRequest, fields, t]
  );

  const handleTextPasteSelection = useCallback(
    async (
      clipboard: { html: string; text: string; hasHtml: boolean },
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      options: PasteSelectionRequestOptions
    ) => {
      const { affectedRows, updateTemporaryData } = options;
      return textPasteHandlerWithData(
        clipboard,
        selection,
        async (content, type, ranges, header) => {
          if (!content) {
            return;
          }
          const fieldIds = getPasteTargetFieldIds(selection, content);
          const pasteRo = {
            ...(await buildPasteSelectionIdRequest(selection, recordMap, fieldIds, options)),
            content,
            header,
          } as IPasteByIdRo;
          return executePasteSelectionRequest(pasteRo, affectedRows, updateTemporaryData, ranges);
        }
      );
    },
    [buildPasteSelectionIdRequest, executePasteSelectionRequest, getPasteTargetFieldIds]
  );

  const confirmPasteSelectionIfNeeded = useCallback(
    async (affectedRows: number) => {
      if (affectedRows < 10) {
        return true;
      }

      return confirm({
        title: t('table:table.actionTips.pasteConfirmTitle'),
        description: t('table:table.actionTips.pasteConfirmDescription', {
          recordCount: affectedRows,
        }),
        confirmText: t('table:table.actionTips.paste'),
        cancelText: t('common:actions.cancel'),
        confirmButtonVariant: 'destructive',
        autoFocusConfirm: true,
      });
    },
    [confirm, t]
  );

  const performPasteSelection = useCallback(
    async (
      params: {
        hasTextType: boolean;
        html: string;
        text: string;
        hasHtml: boolean;
        files: FileList;
      },
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      options: PasteSelectionRequestOptions
    ) => {
      if (params.files.length > 0 && !params.hasTextType) {
        await handleFilePasteSelection(selection, recordMap, params.files, options);
        return;
      }

      return handleTextPasteSelection(
        { html: params.html, text: params.text, hasHtml: params.hasHtml },
        selection,
        recordMap,
        options
      );
    },
    [handleFilePasteSelection, handleTextPasteSelection]
  );

  const handlePasteRequestError = useCallback(
    (e: unknown, toastId: string | number | null) => {
      const error = e as HttpError;
      if (handleUsageLimitError(error)) {
        if (toastId) toast.dismiss(toastId);
        return;
      }
      const description = getHttpErrorMessage(error, t, 'sdk');
      toast.error(t('table:table.actionTips.pasteFailed'), {
        description,
        ...(toastId ? { id: toastId } : {}),
      });
      console.error('Paste error: ', error);
    },
    [t]
  );

  const doPaste = useCallback(
    async (
      e: React.ClipboardEvent,
      selection: CombinedSelection,
      recordMap: IRecordIndexMap,
      updateTemporaryData?: PasteSelectionRequestOptions['updateTemporaryData']
    ) => {
      if (!viewId || !tableId || activePaste.current) return;

      if (!selectionIncludesEditableField(selection, fields)) {
        toast.error(t('table:table.actionTips.pasteFailed'), {
          description: t('table:table.actionTips.pasteNoEditableFields', {
            defaultValue: 'The selected fields are read-only and cannot be pasted into.',
          }),
        });
        return;
      }

      const { clipboard, confirmationRows, affectedRows, shouldUsePasteStream } = readPasteInput(
        e,
        getEffectRows(selection, rowCount),
        Boolean(updateTemporaryData)
      );

      if (!shouldUsePasteStream && !(await confirmPasteSelectionIfNeeded(confirmationRows))) return;

      const stream = shouldUsePasteStream && !updateTemporaryData;
      if (stream) activePaste.current = 'preparing';
      if (stream && isViewShare) {
        preparingPasteToast.current = toast.loading(
          t('table:table.actionTips.pasteStream.preparing')
        );
      }

      const toastId = shouldUsePasteStream
        ? null
        : toast.loading(t('table:table.actionTips.pasting'));

      try {
        const skippedUserCount = await performPasteSelection(clipboard, selection, recordMap, {
          affectedRows,
          updateTemporaryData,
        });
        showPasteSuccess(skippedUserCount, toastId);
      } catch (e) {
        if (!stream || isMountedRef.current) handlePasteRequestError(e, toastId);
      } finally {
        if (stream) dismissPreparingPaste();
      }
    },
    [
      viewId,
      tableId,
      fields,
      rowCount,
      t,
      isViewShare,
      dismissPreparingPaste,
      confirmPasteSelectionIfNeeded,
      performPasteSelection,
      showPasteSuccess,
      handlePasteRequestError,
    ]
  );

  const doFill = useCallback(
    async (args: Pick<IPasteByIdStreamRo, 'content' | 'header' | 'selection'>) => {
      if (!tableId || !viewId) return;
      const toastId = toast.loading(t('table:table.actionTips.filling'));
      try {
        await pasteSelectionByIdStream(
          tableId,
          {
            ...args,
            ...selectionViewQuery,
            viewId,
            groupBy,
            collapsedGroupIds,
            search,
          },
          { headers: getStreamHeaders() }
        );
        toast.success(t('table:table.actionTips.fillSuccessful'), { id: toastId });
      } catch (e) {
        const error = e as HttpError;
        if (handleUsageLimitError(error)) {
          toast.dismiss(toastId);
          return;
        }
        const description = getHttpErrorMessage(error, t, 'sdk');
        toast.error(t('table:table.actionTips.fillFailed'), {
          description,
          id: toastId,
        });
        console.error('Fill error: ', error);
      }
    },
    [collapsedGroupIds, getStreamHeaders, groupBy, search, selectionViewQuery, tableId, t, viewId]
  );

  const doClear = useCallback(
    async (selection: CombinedSelection, recordMap?: IRecordIndexMap) => {
      if (!viewId || !tableId) return;

      const effectRows = getEffectRows(selection, rowCount);
      const effectCells = getEffectCellCount(selection, fields, rowCount);
      let clearRo: IClearByIdRo;
      try {
        clearRo = await buildSelectionIdRequest(selection, recordMap ?? {}, {
          includeFieldSelection: true,
        });
      } catch (error) {
        toast.error(t('table:table.actionTips.clearFailed'), {
          description: getHttpErrorMessage(error, t, 'sdk'),
        });
        return;
      }

      if (shouldUseClearSelectionStream(selection, rowCount)) {
        openClearConfirmationDialog(clearRo, effectRows);
        return;
      }

      if (effectRows >= 10 && effectCells) {
        const confirmed = await confirm({
          title: t('table:table.actionTips.clearConfirmTitle'),
          description: t('table:table.actionTips.clearConfirmDescription', {
            cellCount: effectCells,
            rowCount: effectRows,
          }),
          confirmText: t('table:table.actionTips.clear'),
          cancelText: t('common:actions.cancel'),
          confirmButtonVariant: 'destructive',
        });
        if (!confirmed) return;
      }

      const toastId = toast.loading(t('table:table.actionTips.clearing'), { id: clearToastId });
      await clearReq(clearRo);

      toast.success(t('table:table.actionTips.clearSuccessful'), { id: toastId });
    },
    [
      viewId,
      tableId,
      rowCount,
      fields,
      buildSelectionIdRequest,
      openClearConfirmationDialog,
      t,
      clearReq,
      confirm,
    ]
  );

  const runDeleteSelectionStream = useCallback(
    async (deleteRo: IDeleteByIdRo, totalCount: number) => {
      if (!tableId) {
        return false;
      }

      setDeleteDialogMode('progress');
      setDeleteErrors([]);
      setDeleteSummary(null);
      setDeleteProgressStatus('running');
      setDeleteProgress({
        id: 'progress',
        phase: 'preparing',
        batchIndex: -1,
        totalCount,
        deletedCount: 0,
        batchDeletedCount: 0,
      });
      setIsDeleteProgressOpen(true);

      deleteStreamAbortRef.current?.abort();
      const controller = new AbortController();
      deleteStreamAbortRef.current = controller;

      try {
        const streamResult = await deleteSelectionByIdStream(tableId, toSelectionIdsRo(deleteRo), {
          signal: controller.signal,
          headers: getStreamHeaders(),
          onProgress: (progress) => {
            if (!isMountedRef.current) return;
            setDeleteProgress(progress);
            setDeleteProgressStatus('running');
            setIsDeleteProgressOpen(true);
          },
          onError: (error) => {
            if (!isMountedRef.current) return;
            setDeleteErrors((previous) => [...previous, error]);
            setIsDeleteProgressOpen(true);
          },
        });

        if (isMountedRef.current) {
          setDeleteSummary(streamResult.done);
          setDeleteProgressStatus(streamResult.errors.length ? 'partial' : 'success');
        }

        return streamResult.errors.length > 0;
      } finally {
        if (deleteStreamAbortRef.current === controller) {
          deleteStreamAbortRef.current = null;
        }
      }
    },
    [getStreamHeaders, tableId]
  );

  const runClearSelectionStream = useCallback(
    async (clearRo: IClearByIdRo, totalCount: number) => {
      if (!tableId) {
        return false;
      }

      setClearDialogMode('progress');
      setClearErrors([]);
      setClearSummary(null);
      setClearProgressStatus('running');
      setClearProgress({
        id: 'progress',
        phase: 'preparing',
        batchIndex: -1,
        totalCount,
        processedCount: 0,
        clearedCount: 0,
        batchProcessedCount: 0,
        batchClearedCount: 0,
      });
      setIsClearProgressOpen(true);

      const streamResult = await clearSelectionByIdStream(tableId, toSelectionIdsRo(clearRo), {
        headers: getStreamHeaders(),
        onProgress: (progress) => {
          setClearProgress(progress);
          setClearProgressStatus('running');
          setIsClearProgressOpen(true);
        },
        onError: (error) => {
          setClearErrors((previous) => [...previous, error]);
          setIsClearProgressOpen(true);
        },
      });

      setClearSummary(streamResult.done);
      setClearProgressStatus(streamResult.errors.length ? 'partial' : 'success');

      return streamResult.errors.length > 0;
    },
    [getStreamHeaders, tableId]
  );

  const confirmDeleteSelection = useCallback(async () => {
    if (!pendingDeleteSelection) {
      return;
    }

    const { deleteRo, totalCount } = pendingDeleteSelection;

    setPendingDeleteSelection(null);

    try {
      const hasPartialErrors = await runDeleteSelectionStream(deleteRo, totalCount);
      if (hasPartialErrors) {
        return;
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }
      if ((error as Partial<HttpError> | undefined)?.status === 401) {
        redirectToUnauthenticatedAuth();
        return;
      }
      if (!isMountedRef.current) {
        return;
      }
      const description =
        getHttpErrorMessage(error as HttpError, t, 'sdk') ||
        (error instanceof Error ? error.message : 'Unknown error');
      ensureDeleteProgressDialogError(description);
      console.error('Delete error: ', error);
    }
  }, [ensureDeleteProgressDialogError, pendingDeleteSelection, runDeleteSelectionStream, t]);

  const confirmClearSelection = useCallback(async () => {
    if (!pendingClearSelection) {
      return;
    }

    const { clearRo, totalCount } = pendingClearSelection;
    setPendingClearSelection(null);

    try {
      await runClearSelectionStream(clearRo, totalCount);
    } catch (error) {
      const description =
        getHttpErrorMessage(error as HttpError, t, 'sdk') ||
        (error instanceof Error ? error.message : 'Unknown error');
      ensureClearProgressDialogError(description);
      console.error('Clear error: ', error);
    }
  }, [ensureClearProgressDialogError, pendingClearSelection, runClearSelectionStream, t]);

  const runDuplicateSelectionStream = useCallback(
    async (duplicateRo: IRangesRo, totalCount: number) => {
      if (!tableId) {
        return false;
      }

      setDuplicateDialogMode('progress');
      setDuplicateErrors([]);
      setDuplicateSummary(null);
      setDuplicateProgressStatus('running');
      setDuplicateProgress({
        id: 'progress',
        phase: 'preparing',
        batchIndex: -1,
        totalCount,
        duplicatedCount: 0,
        batchDuplicatedCount: 0,
      });
      setIsDuplicateProgressOpen(true);

      const streamResult = await duplicateSelectionStream(
        tableId,
        await buildSelectionRequest(duplicateRo),
        {
          headers: getStreamHeaders(),
          onProgress: (progress) => {
            setDuplicateProgress(progress);
            setDuplicateProgressStatus('running');
            setIsDuplicateProgressOpen(true);
          },
          onError: (error) => {
            setDuplicateErrors((previous) => [...previous, error]);
            setIsDuplicateProgressOpen(true);
          },
        }
      );

      setDuplicateSummary(streamResult.done);
      setDuplicateProgressStatus(streamResult.errors.length ? 'partial' : 'success');

      if (streamResult.errors.length) {
        return true;
      }

      return false;
    },
    [buildSelectionRequest, getStreamHeaders, tableId]
  );

  const runPasteSelectionStream = useCallback(
    async (pasteRo: IPasteByIdRo, totalCount: number) => {
      if (!tableId) {
        return false;
      }

      setPasteDialogMode('progress');
      setPasteErrors([]);
      setPasteSummary(null);
      setPasteProgressStatus('running');
      setPasteProgress({
        id: 'progress',
        phase: 'preparing',
        batchIndex: -1,
        totalCount,
        processedCount: 0,
        updatedCount: 0,
        createdCount: 0,
        batchProcessedCount: 0,
      });
      setIsPasteProgressOpen(true);

      const streamResult = await pasteSelectionByIdStream(tableId, toPasteByIdStreamRo(pasteRo), {
        headers: getStreamHeaders(),
        onProgress: (progress) => {
          setPasteProgress(progress);
          setPasteProgressStatus('running');
          setIsPasteProgressOpen(true);
        },
        onError: (error) => {
          setPasteErrors((previous) => [...previous, error]);
          setIsPasteProgressOpen(true);
        },
      });

      setPasteSummary(streamResult.done);
      setPasteProgressStatus(streamResult.errors.length ? 'partial' : 'success');
      if (!streamResult.errors.length) {
        streamedPasteSkippedUserCount.current = streamResult.done.data.skippedUserCount;
      }

      return streamResult.errors.length > 0;
    },
    [getStreamHeaders, tableId]
  );

  const confirmDuplicateSelection = useCallback(async () => {
    if (!pendingDuplicateSelection) {
      return;
    }

    const { duplicateRo, totalCount } = pendingDuplicateSelection;

    setPendingDuplicateSelection(null);

    try {
      const hasPartialErrors = await runDuplicateSelectionStream(duplicateRo, totalCount);
      if (hasPartialErrors) {
        return;
      }
    } catch (error) {
      if (handleUsageLimitError(error)) {
        setIsDuplicateProgressOpen(false);
        console.error('Duplicate error: ', error);
        return;
      }
      const description =
        getHttpErrorMessage(error as HttpError, t, 'sdk') ||
        (error instanceof Error ? error.message : 'Unknown error');
      ensureDuplicateProgressDialogError(description);
      console.error('Duplicate error: ', error);
    }
  }, [
    ensureDuplicateProgressDialogError,
    pendingDuplicateSelection,
    runDuplicateSelectionStream,
    t,
  ]);

  const confirmPasteSelection = useCallback(async () => {
    if (!pendingPasteSelection || activePaste.current !== pendingPasteSelection) {
      return;
    }

    const { pasteRo, totalCount } = pendingPasteSelection;
    activePaste.current = 'running';
    setPendingPasteSelection(null);

    try {
      await runPasteSelectionStream(pasteRo, totalCount);
    } catch (error) {
      if (handleUsageLimitError(error)) {
        setIsPasteProgressOpen(false);
        console.error('Paste error: ', error);
        return;
      }
      const description =
        getHttpErrorMessage(error as HttpError, t, 'sdk') ||
        (error instanceof Error ? error.message : 'Unknown error');
      ensurePasteProgressDialogError(description);
      console.error('Paste error: ', error);
    } finally {
      activePaste.current = null;
    }
  }, [ensurePasteProgressDialogError, pendingPasteSelection, runPasteSelectionStream, t]);

  const runLightweightDeleteSelectionStream = useCallback(
    async (deleteRo: IDeleteByIdRo, currentToastId: string) => {
      if (!tableId) return;
      const toastId = toast.loading(t('table:table.actionTips.deleting'), {
        id: currentToastId,
      });
      const streamResult = await deleteSelectionByIdStream(tableId, toSelectionIdsRo(deleteRo), {
        headers: getStreamHeaders(),
      });
      if (streamResult.errors.length) {
        const firstError = streamResult.errors[0]!;
        const localized = firstError.localization
          ? getLocalizationMessage(firstError.localization, t as never, 'sdk')
          : undefined;
        toast.error(localized || firstError.message || 'Unknown error', { id: toastId });
        return;
      }
      toast.success(t('table:table.actionTips.deleteSuccessful'), { id: toastId });
    },
    [getStreamHeaders, tableId, t]
  );

  const doDelete = useCallback(
    async (selection: CombinedSelection, recordMap?: IRecordIndexMap) => {
      if (!viewId || !tableId) return;
      const currentToastId = `deleteToast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const deleteRo = (await buildSelectionIdRequest(selection, recordMap ?? {}, {
          includeFieldSelection: false,
        })) as IDeleteByIdRo;

        if (shouldUseDeleteSelectionStream(selection, rowCount)) {
          openDeleteConfirmationDialog(deleteRo, getEffectRows(selection, rowCount));
          return;
        }
        await runLightweightDeleteSelectionStream(deleteRo, currentToastId);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          toast.dismiss(currentToastId);
          return;
        }
        if ((error as Partial<HttpError> | undefined)?.status === 401) {
          toast.dismiss(currentToastId);
          redirectToUnauthenticatedAuth();
          return;
        }
        if (handleUsageLimitError(error)) {
          toast.dismiss(currentToastId);
          return;
        }
        const description =
          getHttpErrorMessage(error as HttpError, t, 'sdk') ||
          (error instanceof Error ? error.message : 'Unknown error');
        toast.error(description, { id: currentToastId });
        console.error('Delete error: ', error);
      }
    },
    [
      buildSelectionIdRequest,
      openDeleteConfirmationDialog,
      rowCount,
      runLightweightDeleteSelectionStream,
      tableId,
      t,
      viewId,
    ]
  );

  const doArchive = useCallback(
    async (selection: CombinedSelection, recordMap?: IRecordIndexMap) => {
      if (!viewId || !tableId) return;
      try {
        // The archive API takes explicit record ids, so resolve the selection without
        // query-scope shortcuts (allRecords / exclusions).
        const archiveRo = (await buildSelectionIdRequest(selection, recordMap ?? {}, {
          includeFieldSelection: false,
          allowQueryScope: false,
        })) as { selection?: { recordIds?: string[] } };
        const recordIds = archiveRo.selection?.recordIds;
        if (!recordIds?.length) return;

        const toastId = toast.loading(t('table:table.actionTips.archiving'), {
          id: archiveToastId,
        });
        if (recordIds.length <= MAX_ARCHIVE_RECORDS_PER_REQUEST) {
          await archiveRecordsApi(tableId, { recordIds });
        } else {
          await archiveRecordsStream(
            tableId,
            { recordIds },
            {
              headers: getStreamHeaders(),
              onProgress: (event) => {
                toast.loading(
                  `${t('table:table.actionTips.archiving')} ${event.archivedCount}/${event.totalCount}`,
                  { id: toastId }
                );
              },
            }
          );
        }
        toast.success(t('table:table.actionTips.archiveSuccessful'), { id: toastId });
      } catch (error) {
        if (handleUsageLimitError(error)) {
          toast.dismiss(archiveToastId);
          return;
        }
        const description =
          getHttpErrorMessage(error as HttpError, t, 'sdk') ||
          (error instanceof Error ? error.message : 'Unknown error');
        toast.error(description, { id: archiveToastId });
        console.error('Archive error: ', error);
      }
    },
    [buildSelectionIdRequest, getStreamHeaders, tableId, t, viewId]
  );

  const doDuplicate = useCallback(
    async (selection: CombinedSelection) => {
      if (!viewId || !tableId) return;

      const duplicateRo = {
        ranges: selection.serialize(),
        ...(rangeTypes[selection.type] ? { type: rangeTypes[selection.type] } : {}),
      } satisfies IRangesRo;
      const totalCount = getEffectRows(selection, rowCount);

      try {
        if (shouldUseDuplicateSelectionStream(selection, rowCount)) {
          openDuplicateConfirmationDialog(duplicateRo, totalCount);
          return;
        }

        const hasPartialErrors = await runDuplicateSelectionStream(duplicateRo, totalCount);
        if (hasPartialErrors) {
          return;
        }
      } catch (error) {
        if (handleUsageLimitError(error)) {
          setIsDuplicateProgressOpen(false);
          console.error('Duplicate error: ', error);
          return;
        }
        const description =
          getHttpErrorMessage(error as HttpError, t, 'sdk') ||
          (error instanceof Error ? error.message : 'Unknown error');
        ensureDuplicateProgressDialogError(description);
        console.error('Duplicate error: ', error);
      }
    },
    [
      ensureDuplicateProgressDialogError,
      openDuplicateConfirmationDialog,
      rowCount,
      runDuplicateSelectionStream,
      tableId,
      t,
      viewId,
    ]
  );

  const doSyncCopy = useCallback(
    (
      e: React.ClipboardEvent,
      params:
        | {
            selection: CombinedSelection;
            recordMap: IRecordIndexMap;
            rowCount: number;
          }
        | { getCopyData: () => ICopyVo }
    ) => {
      const toastId = toast.loading(t('table:table.actionTips.copying'));
      try {
        if ('getCopyData' in params) {
          const { content, header, rawContent } = params.getCopyData();
          e.clipboardData.setData(ClipboardTypes.text, content);
          e.clipboardData.setData(
            ClipboardTypes.html,
            rawContent
              ? serializerCellValueHtml(rawContent, header, content)
              : serializerHtml(content, header)
          );
        } else if ('recordMap' in params && 'selection' in params) {
          const { recordMap, selection, rowCount } = params;
          const res = getSyncCopyData({ recordMap, fields, selection, rowCount });
          e.clipboardData.setData(ClipboardTypes.text, res.content);
          e.clipboardData.setData(
            ClipboardTypes.html,
            serializerCellValueHtml(res.rawContent, res.headers)
          );
        } else {
          toast.error(t('table:table.actionTips.copyFailed'), {
            description: 'Unsupported selection type',
            id: toastId,
          });
          return;
        }
        e.preventDefault();
        toast.success(t('table:table.actionTips.copySuccessful'), { id: toastId });
      } catch (e) {
        const error = e as Error;
        toast.error(t('table:table.actionTips.copyFailed'), {
          description: error.message,
          id: toastId,
        });
        console.error('Sync copy error: ', error);
      }
    },
    [fields, t]
  );

  return {
    resolveSelectionForChat,
    copy: doCopy,
    paste: doPaste,
    clear: doClear,
    deleteRecords: doDelete,
    archiveRecords: doArchive,
    duplicateRecords: doDuplicate,
    clearProgress,
    clearSummary,
    clearErrors,
    clearProgressStatus,
    clearDialogMode,
    clearConfirmRecordCount: pendingClearSelection?.totalCount ?? 0,
    isClearProgressOpen,
    closeClearProgressDialog,
    confirmClearSelection,
    deleteProgress,
    deleteSummary,
    deleteErrors,
    deleteProgressStatus,
    deleteDialogMode,
    deleteConfirmRecordCount: pendingDeleteSelection?.totalCount ?? 0,
    isDeleteProgressOpen,
    closeDeleteProgressDialog,
    confirmDeleteSelection,
    duplicateProgress,
    duplicateSummary,
    duplicateErrors,
    duplicateProgressStatus,
    duplicateDialogMode,
    duplicateConfirmRecordCount: pendingDuplicateSelection?.totalCount ?? 0,
    isDuplicateProgressOpen,
    closeDuplicateProgressDialog,
    confirmDuplicateSelection,
    pasteProgress,
    pasteSummary,
    pasteErrors,
    pasteProgressStatus,
    pasteDialogMode,
    pasteConfirmRecordCount: pendingPasteSelection?.totalCount ?? 0,
    isPasteProgressOpen,
    closePasteProgressDialog,
    confirmPasteSelection,
    syncCopy: doSyncCopy,
    fill: doFill,
  };
};
