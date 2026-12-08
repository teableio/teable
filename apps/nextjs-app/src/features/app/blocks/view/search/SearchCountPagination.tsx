import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { collectQueryFieldIds, extractFieldIdsFromFilter } from '@teable/core';
import { ChevronRight, ChevronLeft } from '@teable/icons';
import type { ISearchIndexByQueryRo, ISearchIndexVo } from '@teable/openapi';
import {
  getSearchCellCount,
  getSearchIndex,
  getSearchMatches,
  getShareViewSearchCellCount,
  getShareViewSearchIndex,
  getShareViewSearchMatches,
  isSearchAccelerationRequiredError,
} from '@teable/openapi';
import { type GridView } from '@teable/sdk';
import { TablePermissionContext } from '@teable/sdk/context/table-permission/TablePermissionContext';
import {
  useTableId,
  useView,
  useFields,
  useSearch,
  usePersonalView,
  useTableListener,
} from '@teable/sdk/hooks';
import { Spin } from '@teable/ui-lib/base';
import { Button } from '@teable/ui-lib/shadcn';
import { pick, throttle } from 'lodash';
import {
  useEffect,
  useState,
  forwardRef,
  useImperativeHandle,
  useCallback,
  useContext,
  useMemo,
  useRef,
} from 'react';
import { useGridSearchStore } from '../grid/useGridSearchStore';
import type { ISearchButtonProps } from './SearchButton';

enum PageDirection {
  Next = 1,
  Prev = -1,
}

type ISearchMap = Record<number, NonNullable<ISearchIndexVo>[number]>;

const PaginationBuffer = 100;

// A healthy cross-region probe can take ~400ms to first byte plus another
// 350ms for the body and time on the server. Bound the whole HTTP exchange.
const SEARCH_PROBE_TIMEOUT_MS = 2_000;

type ISearchCountPaginationProps = Pick<ISearchButtonProps, 'shareView'>;

export interface ISearchCountPaginationRef {
  nextIndex: () => void;
  prevIndex: () => void;
}

interface PageData {
  data: NonNullable<ISearchIndexVo>;
  nextCursor: number | null;
}

function isAtEndOfSearch(results: ISearchMap, currentIndex: number, isEnd: boolean) {
  if (!isEnd) return false;
  const resultCount = Object.keys(results).length;
  return resultCount === 0 || currentIndex === resultCount;
}

export const SearchCountPagination = forwardRef<
  ISearchCountPaginationRef,
  ISearchCountPaginationProps
>((props: ISearchCountPaginationProps, ref) => {
  const { shareView } = props;
  const { value, searchQuery, hideNotMatchRow, admission, refreshOwner, refreshHighlights } =
    useSearch();
  const tableId = useTableId();
  const { recordReadFilter } = useContext(TablePermissionContext);
  const view = useView() as GridView;
  const fields = useFields();
  const [currentIndex, setCurrentIndex] = useState(1);
  const { gridRef, setSearchCursor } = useGridSearchStore();
  const { isPersonalView, personalViewCommonQuery } = usePersonalView();
  // hit to re-focus after a record-change refetch, so the cursor stays on the
  // same cell instead of resetting to the first hit
  const pendingAnchorRef = useRef<{ recordId: string; fieldId: string } | null>(null);

  const searchProjection = useMemo(
    () => (shareView ? fields.map(({ id }) => id) : personalViewCommonQuery?.projection),
    [fields, personalViewCommonQuery?.projection, shareView]
  );
  const visibleSearchFieldIds = useMemo(
    () => (shareView ? new Set(searchProjection) : undefined),
    [searchProjection, shareView]
  );
  // The visible fields the search covers, in column order (hits are ordered by it). Keying on
  // these instead of the whole columnMeta keeps the hit list when a column outside the search
  // scope is hidden, resized or restyled.
  const searchedFieldIds = useMemo(() => {
    const picked = searchQuery?.[1] ? new Set(searchQuery[1].split(',')) : undefined;
    return fields.map(({ id }) => id).filter((id) => !picked || picked.has(id));
  }, [fields, searchQuery]);
  const searchViewCondition = view ? pick(view, ['sort', 'filter', 'group']) : {};
  const searchScopeKey = JSON.stringify([
    tableId,
    shareView ? view?.shareId : undefined,
    hideNotMatchRow,
    view?.id,
    searchQuery,
    searchViewCondition,
    searchedFieldIds,
    searchProjection,
    personalViewCommonQuery,
    admission?.attemptKey,
  ]);
  const searchScopeRef = useRef(searchScopeKey);
  searchScopeRef.current = searchScopeKey;

  useImperativeHandle(ref, () => ({
    nextIndex: () => {
      switchIndex(PageDirection.Next);
    },
    prevIndex: () => {
      switchIndex(PageDirection.Prev);
    },
  }));

  const viewOrderBy = useMemo(() => {
    return view?.sort?.manualSort === undefined || view?.sort?.manualSort === false
      ? view?.sort?.sortObjs
      : undefined;
  }, [view]);

  const setIndexSelection = useCallback(
    (row: number, cellColumnId: string) => {
      const index = fields.findIndex((f) => f.id === cellColumnId);
      setSearchCursor([index, row - 1]);
      gridRef?.current?.scrollToItem([index, row - 1]);
    },
    [fields, gridRef, setSearchCursor]
  );

  const navigationProjection = hideNotMatchRow
    ? personalViewCommonQuery?.projection
    : searchProjection;
  const queryFn = async ({ pageParam = 0 }) => {
    if (pageParam === null) return { data: [], nextCursor: null };
    const baseQueryRo: ISearchIndexByQueryRo = {
      skip: pageParam,
      take: PaginationBuffer,
      viewId: view?.id,
      orderBy: viewOrderBy,
      search: searchQuery,
      groupBy: view.group,
      ...personalViewCommonQuery,
      filter: isPersonalView
        ? personalViewCommonQuery?.filter
        : (personalViewCommonQuery?.filter ?? view.filter),
      ...(navigationProjection !== undefined && { projection: navigationProjection }),
    };

    if (hideNotMatchRow) {
      const result = shareView
        ? await getShareViewSearchIndex(view.shareId!, baseQueryRo)
        : await getSearchIndex(tableId!, baseQueryRo);
      const hits = Array.isArray(result.data) ? result.data : [];
      const rows = new Set(hits.map((hit) => hit.recordId)).size;
      const navigableHits = shareView
        ? hits.filter(({ fieldId }) => visibleSearchFieldIds?.has(fieldId))
        : hits;
      return {
        data: navigableHits,
        nextCursor: rows === PaginationBuffer ? pageParam + rows : null,
      };
    }

    const searchFn = shareView
      ? (params: ISearchIndexByQueryRo) => getShareViewSearchMatches(view.shareId!, params)
      : (params: ISearchIndexByQueryRo) => getSearchMatches(tableId!, params);

    const { data } = await searchFn(baseQueryRo);
    return { data: data.matches, nextCursor: data.nextSkip } as PageData;
  };

  const { data, error, isFetching, isLoading, isError, fetchNextPage, refetch } = useInfiniteQuery({
    queryKey: ['search_index', shareView, searchScopeKey],
    queryFn,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: 'always',
    enabled: Boolean(searchQuery && tableId && view && !admission?.required),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => {
      return lastPage.nextCursor;
    },
  });
  const {
    data: countData,
    error: countError,
    refetch: refetchCount,
  } = useQuery({
    queryKey: ['search_cell_count', shareView, searchScopeKey],
    queryFn: async () => {
      const filter = isPersonalView
        ? personalViewCommonQuery?.filter
        : (personalViewCommonQuery?.filter ?? view.filter);
      const projection = searchProjection;
      const response = shareView
        ? await getShareViewSearchCellCount(view.shareId!, {
            search: searchQuery,
            filter,
            projection,
          })
        : await getSearchCellCount(tableId!, {
            viewId: view.id,
            search: searchQuery,
            filter,
            projection,
            ignoreViewQuery: personalViewCommonQuery?.ignoreViewQuery,
          });
      return response.data;
    },
    enabled: Boolean(searchQuery && tableId && view && !hideNotMatchRow && !admission?.required),
    refetchOnWindowFocus: false,
  });
  const required = isSearchAccelerationRequiredError(error);
  const countRequired = !hideNotMatchRow && isSearchAccelerationRequiredError(countError);
  const denied = required || countRequired;
  const blocked = denied || admission?.required;
  const registerDenial = admission?.registerDenial;
  useEffect(() => {
    if (denied) registerDenial?.();
  }, [denied, registerDenial]);
  const lastPage = data?.pages.at(-1);
  const isEnd = lastPage != null && lastPage.nextCursor == null;

  const allSearchResults = useMemo(() => {
    const finalResult: ISearchMap = {};
    const result = blocked ? [] : (data?.pages.flatMap((page) => page.data) ?? []);
    result.forEach((result, index) => {
      const indexNumber = index + 1;
      finalResult[indexNumber] = result;
    });
    return finalResult;
  }, [blocked, data?.pages]);

  // mirror of the focused hit so the debounced refetch reads the latest value
  const currentHitRef = useRef<NonNullable<ISearchIndexVo>[number] | undefined>(undefined);
  currentHitRef.current = allSearchResults[currentIndex];

  const switchIndex = (direction: PageDirection) => {
    const newIndex = currentIndex + direction;
    if (isFetching || isLoading || blocked) {
      return;
    }
    pendingAnchorRef.current = null;
    if (newIndex < 1) {
      setCurrentIndex(1);
      return;
    }
    if (Object.values(allSearchResults).length === 0) {
      if (isError) {
        void refetch();
      } else if (!isEnd) {
        void fetchNextPage();
      }
      return;
    }
    if (newIndex > Object.values(allSearchResults)?.length && !isEnd) {
      const scope = searchScopeKey;
      void (async () => {
        let result = await fetchNextPage();
        while (scope === searchScopeRef.current && !result.isError) {
          const pages = result.data?.pages ?? [];
          if (pages.reduce((sum, page) => sum + page.data.length, 0) >= newIndex) {
            setCurrentIndex(newIndex);
            return;
          }
          if (pages.at(-1)?.nextCursor == null) return;
          result = await fetchNextPage();
        }
      })();
      return;
    }
    if (newIndex > Object.values(allSearchResults)?.length && isEnd) {
      return;
    }

    setCurrentIndex(newIndex);
  };

  useEffect(() => {
    pendingAnchorRef.current = null;
    setCurrentIndex(1);
    setSearchCursor(null);
  }, [searchScopeKey, setSearchCursor]);
  useEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (anchor) {
      pendingAnchorRef.current = null;
      const anchorEntry = Object.entries(allSearchResults).find(
        ([, hit]) => hit.recordId === anchor.recordId && hit.fieldId === anchor.fieldId
      );
      const anchorIndex = anchorEntry ? Number(anchorEntry[0]) : 1;
      if (anchorIndex !== currentIndex) {
        setCurrentIndex(anchorIndex);
        return;
      }
    }

    const currentHit = allSearchResults?.[currentIndex];
    if (currentHit) {
      setIndexSelection(currentHit.index, currentHit.fieldId);
    } else {
      setSearchCursor(null);
    }
  }, [currentIndex, allSearchResults, setIndexSelection, setSearchCursor]);

  useEffect(() => {
    if (
      value &&
      !blocked &&
      data &&
      !isFetching &&
      !isError &&
      !isEnd &&
      !Object.keys(allSearchResults).length
    ) {
      void fetchNextPage();
    }
  }, [value, data, isFetching, isError, isEnd, allSearchResults, fetchNextPage, blocked]);

  useEffect(() => {
    if (!value || !refreshOwner || !view) return;
    refreshOwner.current = view.id;
    return () => {
      refreshOwner.current = undefined;
    };
  }, [value, refreshOwner, view]);

  const throttledRefetch = useMemo(
    () =>
      throttle(() => {
        if (blocked) return;
        const currentHit = currentHitRef.current;
        pendingAnchorRef.current = currentHit ? pick(currentHit, ['recordId', 'fieldId']) : null;
        refetch();
        if (!hideNotMatchRow) {
          refetchCount();
          refreshHighlights?.();
        }
      }, 1000),
    [blocked, hideNotMatchRow, refetch, refetchCount, refreshHighlights]
  );

  useEffect(() => () => throttledRefetch.cancel(), [throttledRefetch]);

  const probe = useRef<(changes: string[], signal: AbortSignal) => Promise<boolean>>(
    async () => true
  );
  probe.current = async (changes, signal) => {
    if (!tableId || !searchQuery || !view || !isEnd || !data || isFetching || isError) return true;
    const previous = Object.values(allSearchResults);
    if (previous.length > 100) return true;
    const query = {
      ...personalViewCommonQuery,
      search: searchQuery,
      filter: (isPersonalView ? personalViewCommonQuery?.filter : view.filter) ?? undefined,
      orderBy: viewOrderBy,
      groupBy: view.group ?? undefined,
      projection: navigationProjection,
      take: 1,
      refreshProbe: {
        changes,
        previous: previous.map(({ recordId, fieldId }) => ({ recordId, fieldId })),
      },
    };
    const response = shareView
      ? await getShareViewSearchMatches(view.shareId!, query, { signal })
      : await getSearchMatches(tableId, { ...query, viewId: view.id }, { signal });
    return response.data.refreshRequired !== false;
  };
  const probeQueue = useMemo(() => {
    const changes = new Set<string>();
    let active = true;
    let current: AbortController | undefined;
    const drain = throttle(
      async (): Promise<void> => {
        // The in-flight probe drains the queued receipts in its finally block.
        if (!changes.size || current) return;
        const controller = new AbortController();
        current = controller;
        const deadline = setTimeout(() => controller.abort(), SEARCH_PROBE_TIMEOUT_MS);
        const batch = [...changes];
        changes.clear();
        try {
          if ((batch.length > 32 || (await probe.current(batch, controller.signal))) && active) {
            changes.clear();
            throttledRefetch();
          }
        } catch {
          if (active) {
            changes.clear();
            throttledRefetch();
          }
        } finally {
          clearTimeout(deadline);
          current = undefined;
          if (active && changes.size) void drain();
        }
      },
      250,
      { leading: false }
    );
    return {
      add: (change: string) => {
        if (changes.size <= 32) changes.add(change);
        void drain();
      },
      start: () => {
        active = true;
      },
      stop: () => {
        active = false;
        current?.abort();
        changes.clear();
        drain.cancel();
      },
    };
  }, [searchScopeKey, throttledRefetch]);
  useEffect(() => {
    probeQueue.start();
    return probeQueue.stop;
  }, [probeQueue]);

  useTableListener(
    tableId,
    ['setRecord', 'addRecord', 'deleteRecord', 'addField', 'setField', 'deleteField'],
    (action, payload) => {
      if (!value || blocked) return;
      const dependencies = collectQueryFieldIds({
        filter: (isPersonalView ? personalViewCommonQuery?.filter : view?.filter) ?? undefined,
        orderBy: personalViewCommonQuery?.orderBy ?? viewOrderBy,
        groupBy: personalViewCommonQuery?.groupBy ?? view?.group,
      });
      for (const id of extractFieldIdsFromFilter(recordReadFilter, true)) dependencies?.add(id);
      if (
        action === 'setRecord' &&
        typeof payload?.searchChange === 'string' &&
        Array.isArray(payload.fieldIds) &&
        payload.fieldIds.length &&
        dependencies &&
        !payload.fieldIds.some((id: string) => dependencies.has(id))
      ) {
        probeQueue.add(payload.searchChange);
      } else {
        throttledRefetch();
      }
    }
  );

  return (
    value &&
    !blocked &&
    (isLoading ? (
      <Spin className="size-3 shrink-0" />
    ) : (
      <div className="flex flex-1 shrink-0 items-center gap-0.5 p-0">
        {!hideNotMatchRow && (
          <span className="min-w-8 whitespace-nowrap text-xs tabular-nums" aria-live="polite">
            {allSearchResults[currentIndex] ? currentIndex : 0}/{countData?.matchedCellCount ?? '–'}
          </span>
        )}
        {isFetching && <Spin className="size-3 shrink-0" />}
        <Button
          size={'xs'}
          variant={'ghost'}
          onClick={() => {
            switchIndex(PageDirection.Prev);
          }}
          className="size-5 p-0"
          disabled={isFetching || currentIndex === 1}
        >
          <ChevronLeft className="size-4 shrink-0" />
        </Button>

        <Button
          size={'xs'}
          variant={'ghost'}
          onClick={() => {
            switchIndex(PageDirection.Next);
          }}
          className="size-5 p-0"
          disabled={isFetching || isAtEndOfSearch(allSearchResults, currentIndex, isEnd)}
        >
          <ChevronRight className="size-4 shrink-0" />
        </Button>
      </div>
    ))
  );
});

SearchCountPagination.displayName = 'SearchCountPagination';
