import type { IFilter, IRecord, ISort } from '@teable/core';
import {
  IdPrefix,
  mergeWithDefaultFilter,
  mergeWithDefaultSort,
  stripSortByReadableFieldIds,
} from '@teable/core';
import type { IGetRecordsRo } from '@teable/openapi';
import { keyBy } from 'lodash';
import { useCallback, useContext, useMemo } from 'react';
import type { Doc } from 'sharedb/lib/client';
import { ShareViewContext } from '../context/table/ShareViewContext';
import { TablePermissionContext } from '../context/table-permission';
import { useInstances, makeQueryScopeKey } from '../context/use-instances';
import { createRecordInstance, recordInstanceFieldMap } from '../model';
import {
  frozenFieldIdsFromView,
  resolveRecordSubscribeProjection,
} from '../utils/column-projection';
import { useDeepCompareMemoize } from './use-deep-compare-memoize';
import { useFields } from './use-fields';
import { useSearch } from './use-search';
import { useTableId } from './use-table-id';
import { useView } from './use-view';
import { useViewId } from './use-view-id';

// Keep coordinate-based selection reads and the live grid on the same tie-breakers.
export const resolveRecordOrderBy = (
  viewSort: ISort | undefined,
  shareViewSort: ISort | undefined,
  readableFieldIds: ReadonlySet<string> | undefined,
  orderBy?: IGetRecordsRo['orderBy']
) => {
  const visitor = stripSortByReadableFieldIds(viewSort, readableFieldIds);
  const stored = stripSortByReadableFieldIds(shareViewSort, readableFieldIds);
  return mergeWithDefaultSort(
    stored ? JSON.stringify(stored) : undefined,
    mergeWithDefaultSort(visitor ? JSON.stringify(visitor) : undefined, orderBy)
  );
};

export const useRecords = (
  query?: IGetRecordsRo,
  initData?: IRecord[],
  options?: { sparseColumnFill?: boolean }
) => {
  const tableId = useTableId();

  const viewId = useViewId();

  const fields = useFields();
  const allFields = useFields({ withHidden: true, withDenied: true });

  // Fields whose records the current user may return; undefined until fields
  // load. Saved filters must remain in the subscription because the server
  // evaluates response-hidden authority fields through masks and skipPoll must
  // keep every filter dependency. Saved sorts still drop fields unavailable
  // to the client; explicit query sort/filter remains server-authoritative.
  // canReadFieldRecord === undefined means no authority-matrix restriction.
  const readableFieldIds = useMemo(
    () =>
      allFields.length
        ? new Set(
            allFields.filter((field) => field.canReadFieldRecord !== false).map(({ id }) => id)
          )
        : undefined,
    [allFields]
  );

  const { filteringSearchQuery, admission } = useSearch();

  const { recordReadFilter } = useContext(TablePermissionContext);
  const view = useView();

  // Sparse subscribe projection is Grid-only: Gallery/Kanban have no viewport
  // fill, so truncating them drops cells (cover fields, extra columns).
  // Explicit projection keeps hidden-but-readable fields the caller asked for.
  const orderedVisibleFieldIds = fields.map((field) => field.id);
  const requestedProjection = query?.projection;
  const viewOptions = view?.options as
    | { frozenFieldId?: string; frozenColumnCount?: number }
    | undefined;
  const subscribeProjection = useDeepCompareMemoize(
    resolveRecordSubscribeProjection({
      sparseColumnFill: options?.sparseColumnFill === true,
      requestedProjection,
      orderedVisibleFieldIds,
      frozenFieldIds: frozenFieldIdsFromView({
        orderedVisibleFieldIds,
        frozenFieldId: viewOptions?.frozenFieldId,
        frozenColumnCount: viewOptions?.frozenColumnCount,
      }),
      primaryFieldId: fields.find((field) => field.isPrimary)?.id,
      readableFieldIds,
    })
  ) as string[];

  // the subscription identity must follow the condition content, not the view
  // instance identity, which changes on every view op
  const viewFilter = useDeepCompareMemoize(view?.filter ?? null) as IFilter | null;
  const viewSort = useDeepCompareMemoize(view?.sort ?? null) as ISort | null;

  // in share the proxied view carries only the visitor's local filter/sort
  // (ShareViewProxy nulls the stored ones), yet the shared view's stored
  // conditions still constrain the server result — inline them too, so the
  // query semantics and the server-side skipPoll field analysis stay correct
  const { view: shareServerView } = useContext(ShareViewContext);
  const shareView = shareServerView?.id === viewId ? shareServerView : undefined;
  const shareViewFilter = useDeepCompareMemoize(shareView?.filter ?? null) as IFilter | null;
  const shareViewSort = useDeepCompareMemoize(shareView?.sort ?? null) as ISort | null;

  const queryParams = useMemo(() => {
    const base = {
      search: filteringSearchQuery,
      // advisory copy of the user's authority-matrix read filter: row
      // visibility depends on it, so the server-side skipPoll must treat its
      // referenced fields as relevant to this subscription
      recordReadFilter,
      viewId,
      ...query,
      type: IdPrefix.Record,
    };
    if (query?.ignoreViewQuery) {
      return {
        ...base,
        projection:
          requestedProjection && requestedProjection.length === 0 ? [] : subscribeProjection,
      };
    }
    // inline the view filter/sort (the same merge the server applies to a
    // plain viewId query) and set ignoreViewQuery, so the server-side skipPoll
    // can tell which fields the subscription depends on. viewId still rides
    // along: the server reads it for the view's manual row order, permission
    // wrapping and hidden-field exclusion, which cannot be inlined
    return {
      ...base,
      ignoreViewQuery: true,
      filter: mergeWithDefaultFilter(
        shareViewFilter ? JSON.stringify(shareViewFilter) : undefined,
        mergeWithDefaultFilter(viewFilter ? JSON.stringify(viewFilter) : undefined, query?.filter)
      ),
      orderBy: resolveRecordOrderBy(viewSort, shareViewSort, readableFieldIds, query?.orderBy),
      // search still uses view-visible fields server-side (searchFieldScope).
      // this projection is the subscribe snapshot allow-list, not the viewport.
      projection:
        requestedProjection && requestedProjection.length === 0 ? [] : subscribeProjection,
    };
  }, [
    query,
    filteringSearchQuery,
    recordReadFilter,
    viewId,
    viewFilter,
    viewSort,
    shareViewFilter,
    shareViewSort,
    subscribeProjection,
    requestedProjection,
    readableFieldIds,
  ]);
  const factory = useCallback(
    (record: IRecord, doc?: Doc<IRecord>) => {
      const instance = createRecordInstance(record, doc);
      if (!doc) {
        // doc-less (seeded) instance: stash the table id so cell edits can
        // still resolve their REST endpoint before the subscription doc arrives
        instance.tableId = tableId;
      }
      return instance;
    },
    [tableId]
  );

  const attemptKey =
    filteringSearchQuery && queryParams.search === filteringSearchQuery
      ? admission?.attemptKey
      : undefined;
  const { instances, extra, fillProjectedRecordFields } = useInstances({
    collection: `${IdPrefix.Record}_${tableId}`,
    factory,
    queryParams,
    initData,
    searchAttemptKey: attemptKey,
    onSearchDenial: attemptKey ? admission?.registerDenial : undefined,
  });
  // Identity of the live record subscription. A query params object that
  // normalizes to this same key reuses the running ShareDB query, so the server
  // pushes no second `ready` snapshot — consumers that reset local state on a
  // query change must compare this key, not the params object.
  const queryScopeKey = useMemo(
    () => makeQueryScopeKey(`${IdPrefix.Record}_${tableId}`, queryParams, attemptKey),
    [tableId, queryParams, attemptKey]
  );
  // A new pagination query changes the fill callback before its subscription
  // delivers. Do not make the grid treat those previous-window rows as new data.
  const records = useMemo(() => {
    const fieldMap = keyBy(fields, 'id');
    return instances.map((instance) => recordInstanceFieldMap(instance, fieldMap));
  }, [instances, fields]);

  return useMemo(() => {
    return {
      records,
      extra,
      fillProjectedRecordFields,
      subscribeProjection,
      queryScopeKey,
    };
  }, [records, extra, fillProjectedRecordFields, subscribeProjection, queryScopeKey]);
};
