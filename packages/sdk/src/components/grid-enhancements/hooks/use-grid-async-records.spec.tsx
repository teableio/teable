import { HttpErrorCode, SortFunc, type IRecord } from '@teable/core';
import type { IGetRecordsRo, IGroupPointsVo } from '@teable/openapi';
import { getSearchMatches, getShareViewSearchMatches } from '@teable/openapi';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareViewContext } from '../../../context/table/ShareViewContext';
import { useFields, usePersonalView, useSearch, useView } from '../../../hooks';
import { useRecords } from '../../../hooks/use-records';
import { useTableListener } from '../../../hooks/use-table-listener';
import { viewportFieldIds } from '../../../utils/column-projection';
import { useGridViewCacheStore } from '../store/useGridViewCacheStore';
import { useGridAsyncRecords } from './use-grid-async-records';

vi.mock('../../../hooks', () => ({
  useSearch: vi.fn(),
  useView: vi.fn(),
  useFields: vi.fn(() => []),
  useTableId: () => 'tblTest',
  usePersonalView: vi.fn(() => ({ isPersonalView: false })),
}));

vi.mock('../../../hooks/use-records', () => ({
  useRecords: vi.fn(),
}));
vi.mock('../../../hooks/use-table-listener', () => ({ useTableListener: vi.fn() }));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getSearchMatches: vi.fn(async () => ({ data: { matches: [], nextSkip: null } })),
  getShareViewSearchMatches: vi.fn(async () => ({ data: { matches: [], nextSkip: null } })),
}));

const mockedUseSearch = vi.mocked(useSearch);
const mockedUseView = vi.mocked(useView);
const mockedUseFields = vi.mocked(useFields);
const mockedUsePersonalView = vi.mocked(usePersonalView);
const mockedUseRecords = vi.mocked(useRecords);

const createRecord = (id: string) => ({ id, fields: {} }) as IRecord;

const wideFields = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `fld${String(i).padStart(2, '0')}`,
  }));

const setupViewportFill = (fieldCount = 40) => {
  const fields = wideFields(fieldCount);
  const fillProjectedRecordFields = vi.fn(async () => true);
  const subscribeProjection = fields.slice(0, 24).map((field) => field.id);
  mockedUseFields.mockReturnValue(fields as never);
  mockedUseRecords.mockReturnValue({
    records: [{ id: 'rec1', fields: {} }],
    extra: undefined,
    fillProjectedRecordFields,
    subscribeProjection,
  } as unknown as ReturnType<typeof useRecords>);
  return {
    fillProjectedRecordFields,
    expectedMissing: (x: number, width: number) =>
      viewportFieldIds({
        orderedVisibleFieldIds: fields.map((field) => field.id),
        startColumnIndex: x,
        columnSpan: width,
        freezeCount: 1,
      }).filter((fieldId) => !subscribeProjection.includes(fieldId)),
  };
};
const mockUseRecordsResult = (
  records: IRecord[],
  extra?: unknown,
  queryScopeKey = 'scope'
): ReturnType<typeof useRecords> =>
  ({
    records,
    extra,
    fillProjectedRecordFields: vi.fn(async () => true),
    subscribeProjection: [],
    queryScopeKey,
  }) as unknown as ReturnType<typeof useRecords>;

describe('useGridAsyncRecords', () => {
  it('uses bounded server cell matches rather than client display-text matching', async () => {
    mockedUseSearch.mockReturnValue({ searchQuery: ['alpha, beta', '', false] } as never);
    mockedUseView.mockReturnValue({ id: 'viwTest' } as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));
    vi.mocked(getSearchMatches).mockResolvedValueOnce({
      data: {
        matches: [{ recordId: 'recA', fieldId: 'fldMulti', index: 1 }],
        nextSkip: null,
        hasMore: false,
        scannedRecordCount: 1,
      },
    } as never);

    const personalScope = {
      filter: { conjunction: 'and', filterSet: [] },
      projection: ['fldMulti'],
      ignoreViewQuery: true,
    } as IGetRecordsRo;
    const { result } = renderHook(() => useGridAsyncRecords(undefined, undefined, personalScope));
    await waitFor(() =>
      expect(result.current.searchHitIndex).toEqual([{ recordId: 'recA', fieldId: 'fldMulti' }])
    );
    expect(getSearchMatches).toHaveBeenCalledWith(
      'tblTest',
      expect.objectContaining({
        filter: personalScope.filter,
        projection: ['fldMulti'],
        ignoreViewQuery: true,
        selectedRecordIds: ['recA'],
        take: 1,
        skip: 0,
      })
    );
  });

  it('retries a denied viewport highlight request and uses the fresh matches', async () => {
    const searchQuery: [string, string, boolean] = ['needle', 'fldName', false];
    const registerDenial = vi.fn();
    const admission = { required: false, attemptKey: 'first', retry: vi.fn(), registerDenial };
    const search = {
      searchQuery,
      admission,
      filteringSearchQuery: undefined,
      setFieldId: vi.fn(),
      setValue: vi.fn(),
      reset: vi.fn(),
      setHideNotMatchRow: vi.fn(),
    };
    mockedUseSearch.mockReturnValue(search);
    mockedUseView.mockReturnValue({ id: 'viwTest' } as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));
    const searchMatches = vi.mocked(getSearchMatches);
    searchMatches.mockClear();
    searchMatches.mockRejectedValueOnce({
      status: 403,
      code: HttpErrorCode.RESTRICTED_RESOURCE,
      data: { feature: 'searchAcceleration', reason: 'search_requires_acceleration' },
    });

    const { result, rerender } = renderHook(() => useGridAsyncRecords());
    await waitFor(() => expect(registerDenial).toHaveBeenCalledTimes(1));
    expect(result.current.searchHitIndex).toBeUndefined();
    expect(searchMatches).toHaveBeenCalledTimes(1);

    searchMatches.mockResolvedValueOnce({
      data: { matches: [{ recordId: 'recA', fieldId: 'fldName', index: 1 }], nextSkip: null },
    } as never);
    mockedUseSearch.mockReturnValue({
      ...search,
      admission: { ...admission, attemptKey: 'retry', retryKey: 'retry' },
    });
    rerender();
    await waitFor(() =>
      expect(result.current.searchHitIndex).toEqual([{ recordId: 'recA', fieldId: 'fldName' }])
    );
    expect(searchMatches).toHaveBeenCalledTimes(2);
    expect(searchMatches.mock.calls[1]).toEqual(searchMatches.mock.calls[0]);
  });

  it('uses the shared view local filter and visible fields for server highlights', async () => {
    const filter = { conjunction: 'and', filterSet: [{ fieldId: 'fldVisible' }] };
    mockedUseSearch.mockReturnValue({ searchQuery: ['alpha', '', false] } as never);
    mockedUseView.mockReturnValue({ id: 'viwTest', filter } as never);
    mockedUseFields.mockReturnValue([{ id: 'fldVisible' }] as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));
    vi.mocked(getShareViewSearchMatches).mockResolvedValueOnce({
      data: {
        matches: [{ recordId: 'recA', fieldId: 'fldVisible', index: 1 }],
        nextSkip: null,
        hasMore: false,
        scannedRecordCount: 1,
      },
    } as never);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ShareViewContext.Provider value={{ shareId: 'shrTest' } as never}>
        {children}
      </ShareViewContext.Provider>
    );

    const { result } = renderHook(() => useGridAsyncRecords(), { wrapper });

    await waitFor(() =>
      expect(result.current.searchHitIndex).toEqual([{ recordId: 'recA', fieldId: 'fldVisible' }])
    );
    expect(getShareViewSearchMatches).toHaveBeenCalledWith(
      'shrTest',
      expect.objectContaining({
        filter,
        projection: ['fldVisible'],
        selectedRecordIds: ['recA'],
      })
    );
  });

  it('refreshes server matches after field formatting changes', async () => {
    let notifySetField: (() => void) | undefined;
    vi.mocked(useTableListener).mockImplementation((_tableId, matches, callback) => {
      expect(matches).toContain('setField');
      notifySetField = () => callback('setField');
    });
    mockedUseSearch.mockReturnValue({ searchQuery: ['1.50', '', false] } as never);
    mockedUseView.mockReturnValue({ id: 'viwTest' } as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));

    renderHook(() => useGridAsyncRecords());
    await waitFor(() => expect(getSearchMatches).toHaveBeenCalledTimes(1));
    act(() => notifySetField?.());
    await waitFor(() => expect(getSearchMatches).toHaveBeenCalledTimes(2));
  });

  it('keeps server matches when a column outside a limited search scope is hidden', async () => {
    mockedUseSearch.mockReturnValue({ searchQuery: ['alpha', 'fldA,fldB', false] } as never);
    mockedUseView.mockReturnValue({ id: 'viwTest', columnMeta: {} } as never);
    mockedUseFields.mockReturnValue([{ id: 'fldA' }, { id: 'fldB' }, { id: 'fldC' }] as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));

    const { rerender } = renderHook(() => useGridAsyncRecords());
    await waitFor(() => expect(getSearchMatches).toHaveBeenCalledTimes(1));

    mockedUseView.mockReturnValue({
      id: 'viwTest',
      columnMeta: { fldC: { hidden: true } },
    } as never);
    mockedUseFields.mockReturnValue([{ id: 'fldA' }, { id: 'fldB' }] as never);
    rerender();
    await act(async () => {});
    expect(getSearchMatches).toHaveBeenCalledTimes(1);

    mockedUseFields.mockReturnValue([{ id: 'fldA' }] as never);
    rerender();
    await waitFor(() => expect(getSearchMatches).toHaveBeenCalledTimes(2));
  });

  it('retries a failed server-match request and restores highlighting', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockedUseSearch.mockReturnValue({ searchQuery: ['alpha', '', false] } as never);
    mockedUseView.mockReturnValue({ id: 'viwTest' } as never);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recA')]));
    vi.mocked(getSearchMatches)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        data: {
          matches: [{ recordId: 'recA', fieldId: 'fldText', index: 1 }],
          nextSkip: null,
          hasMore: false,
          scannedRecordCount: 1,
        },
      } as never);

    const { result } = renderHook(() => useGridAsyncRecords());
    await waitFor(
      () =>
        expect(result.current.searchHitIndex).toEqual([{ recordId: 'recA', fieldId: 'fldText' }]),
      { timeout: 2500 }
    );
    expect(getSearchMatches).toHaveBeenCalledTimes(2);
    consoleError.mockRestore();
  });

  beforeEach(() => {
    mockedUseSearch.mockReturnValue({ searchQuery: undefined } as ReturnType<typeof useSearch>);
    mockedUseView.mockReset();
    mockedUseRecords.mockReset();
    mockedUsePersonalView.mockReturnValue({ isPersonalView: false } as never);
    mockedUseFields.mockReturnValue([] as never);
    vi.mocked(useTableListener).mockReset();
    vi.mocked(getSearchMatches)
      .mockReset()
      .mockResolvedValue({
        data: { matches: [], nextSkip: null, hasMore: false, scannedRecordCount: 0 },
      } as never);
    vi.mocked(getShareViewSearchMatches)
      .mockReset()
      .mockResolvedValue({
        data: { matches: [], nextSkip: null, hasMore: false, scannedRecordCount: 0 },
      } as never);
    useGridViewCacheStore.setState({ cacheMap: {} });
  });

  it('keeps SSR records and group points on the initial render', () => {
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recSsr')]));

    const initGroupPoints = [{ id: 'grpSsr' }] as IGroupPointsVo;
    const { result } = renderHook(() =>
      useGridAsyncRecords([createRecord('recSsr')], undefined, undefined, initGroupPoints)
    );

    expect(result.current.recordMap[0]?.id).toBe('recSsr');
    expect(result.current.groupPoints).toBe(initGroupPoints);
  });

  it('clears stale records and group points when the record query scope changes', async () => {
    let records = [createRecord('recOld')];
    let extra = { groupPoints: [{ id: 'grpOld' }] as IGroupPointsVo };
    let scopeKey = 'scope-old';
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records, extra, scopeKey));

    const initGroupPoints = [{ id: 'grpSsr' }] as IGroupPointsVo;
    const oldQuery = {
      groupBy: [{ fieldId: 'fldOldGroup', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;
    const newQuery = {
      groupBy: [{ fieldId: 'fldNewGroup', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;

    const { result, rerender } = renderHook(
      ({ outerQuery }) => useGridAsyncRecords(undefined, undefined, outerQuery, initGroupPoints),
      { initialProps: { outerQuery: oldQuery } }
    );

    expect(result.current.recordMap[0]?.id).toBe('recOld');
    expect(result.current.groupPoints).toEqual(extra.groupPoints);

    records = [createRecord('recNew')];
    extra = undefined as unknown as typeof extra;
    // a group change re-creates the subscription, which re-delivers on ready
    scopeKey = 'scope-new';
    rerender({ outerQuery: newQuery });

    await waitFor(() => {
      expect(result.current.recordMap).toEqual({});
      expect(result.current.groupPoints).toBeNull();
    });
  });

  it('does not seed a previous visit group structure on a switch back', async () => {
    let currentView = { id: 'viwA', filter: null };
    let records = [createRecord('recA')];
    let extra: { groupPoints: IGroupPointsVo } | undefined = {
      groupPoints: [{ id: 'grpA' }] as IGroupPointsVo,
    };
    // subscription identity follows the view, so every switch re-creates it
    let scopeKey = 'scope-A';
    mockedUseView.mockImplementation(() => currentView as never);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records, extra, scopeKey));

    const queryA = {
      groupBy: [{ fieldId: 'fldA', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;
    const queryB = {
      groupBy: [{ fieldId: 'fldB', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;

    const { result, rerender } = renderHook(
      ({ outerQuery }) => useGridAsyncRecords(undefined, undefined, outerQuery),
      { initialProps: { outerQuery: queryA } }
    );
    expect(result.current.groupPoints).toEqual([{ id: 'grpA' }]);

    currentView = { id: 'viwB', filter: null };
    records = [];
    extra = undefined;
    scopeKey = 'scope-B';
    rerender({ outerQuery: queryB });
    await waitFor(() => expect(result.current.groupPoints).toBeNull());

    // switching back must not resurrect A's last known structure: until the
    // seed or the subscription delivers, the layout stays a placeholder
    currentView = { id: 'viwA', filter: null };
    scopeKey = 'scope-A';
    rerender({ outerQuery: queryA });
    await waitFor(() => expect(result.current.groupPoints).toBeNull());

    extra = { groupPoints: [{ id: 'grpLive' }] as IGroupPointsVo };
    rerender({ outerQuery: queryA });
    await waitFor(() => expect(result.current.groupPoints).toEqual([{ id: 'grpLive' }]));
  });

  it('does not paint a cached structure on a view-query-only switch', async () => {
    let currentView = { id: 'viwA', filter: null };
    const records = [createRecord('recA')];
    mockedUseView.mockImplementation(() => currentView as never);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));

    // both views group by the same field → identical outer query
    const sharedQuery = {
      groupBy: [{ fieldId: 'fldShared', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;

    const { result, rerender } = renderHook(() =>
      useGridAsyncRecords(undefined, undefined, sharedQuery)
    );

    currentView = { id: 'viwB', filter: null };
    rerender();

    await waitFor(() => expect(result.current.groupPoints).toBeNull());
    // the previous view's rows must not survive under the new view either
    expect(result.current.recordMap).toEqual({});
  });

  it('adopts the bootstrap group points together with the seeded rows', async () => {
    let currentView = { id: 'viwA', filter: null };
    let records = [createRecord('recA')];
    let extra: unknown = { groupPoints: [{ id: 'grpA' }] as IGroupPointsVo };
    mockedUseView.mockImplementation(() => currentView as never);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records, extra));

    // both views group by the same field → identical record scope
    const sharedQuery = {
      groupBy: [{ fieldId: 'fldShared', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;

    const { result, rerender } = renderHook(
      ({ initGroupPoints }: { initGroupPoints?: IGroupPointsVo }) =>
        useGridAsyncRecords(undefined, undefined, sharedQuery, initGroupPoints),
      { initialProps: { initGroupPoints: undefined as IGroupPointsVo | undefined } }
    );

    // switch: nothing is known about the target view's layout yet
    currentView = { id: 'viwB', filter: null };
    extra = undefined;
    rerender({ initGroupPoints: undefined });
    await waitFor(() => expect(result.current.groupPoints).toBeNull());
    expect(result.current.recordMap).toEqual({});

    // the seed lands: its rows and its structure belong to the same snapshot
    // and must be adopted together
    const seedGroupPoints = [
      { type: 'group', id: 'grpAlpha', depth: 0, value: 'Alpha', isCollapsed: false },
      { type: 'row', count: 2 },
    ] as unknown as IGroupPointsVo;
    records = [createRecord('recSeed1'), createRecord('recSeed2')];
    rerender({ initGroupPoints: seedGroupPoints });

    await waitFor(() => {
      expect(Object.keys(result.current.recordMap)).toEqual(['0', '1']);
      expect(result.current.recordMap[0]?.id).toBe('recSeed1');
      expect(result.current.recordMap[1]?.id).toBe('recSeed2');
      expect(result.current.groupPoints).toEqual(seedGroupPoints);
    });
  });

  it('never retains another view rows on a same-scope view switch without a seed', async () => {
    let currentView = { id: 'viwA', filter: null };
    let records = [createRecord('recA')];
    mockedUseView.mockImplementation(() => currentView as unknown as ReturnType<typeof useView>);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));

    const { result, rerender } = renderHook(() => useGridAsyncRecords());
    expect(result.current.recordMap[0]?.id).toBe('recA');

    // switch to a never-visited view with the same records scope: the old
    // view's rows must not stay on screen — loading placeholders instead
    currentView = { id: 'viwB', filter: null };
    records = [];
    rerender();

    await waitFor(() => {
      expect(result.current.recordMap).toEqual({});
    });
  });

  it('does not touch the per-view row-count cache when the hook runs with its own initQuery', async () => {
    let currentView = { id: 'viwA', filter: null };
    let records = [createRecord('recEmbedded')];
    mockedUseView.mockImplementation(() => currentView as unknown as ReturnType<typeof useView>);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));

    // stable identity — the hook treats initQuery as a stable input (real
    // callers memoize it); an inline literal would re-trigger query effects
    const embeddedQuery = { take: 50 };
    const { rerender } = renderHook(() => useGridAsyncRecords(undefined, embeddedQuery));

    currentView = { id: 'viwB', filter: null };
    records = [];
    rerender();

    await waitFor(() => {
      expect(useGridViewCacheStore.getState().cacheMap).toEqual({});
    });
  });

  it('remembers and clears group row counts', () => {
    const store = useGridViewCacheStore.getState();
    store.mergeGroupRowCounts('keyA', { grpA: 2 });

    expect(useGridViewCacheStore.getState().cacheMap.keyA?.groupRowCounts).toEqual({ grpA: 2 });

    // a same-view result-set change must drop counts collected under the
    // previous layout
    store.clearGroupRowCounts('keyA');
    expect(useGridViewCacheStore.getState().cacheMap.keyA).toBeUndefined();
  });

  it('drops retained records but keeps the current page when the view filter changes', async () => {
    let records = [createRecord('recA'), createRecord('recStale')];
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));
    mockedUseView.mockReturnValue({ id: 'viwTest', filter: null } as unknown as ReturnType<
      typeof useView
    >);

    const { result, rerender } = renderHook(() => useGridAsyncRecords());

    await waitFor(() => {
      expect(result.current.recordMap[1]?.id).toBe('recStale');
    });

    // the fresh page shrinks to one record; the old second row stays as retained cache
    records = [createRecord('recA')];
    rerender();
    await waitFor(() => {
      expect(result.current.recordMap[0]?.id).toBe('recA');
    });
    expect(result.current.recordMap[1]?.id).toBe('recStale');

    mockedUseView.mockReturnValue({
      id: 'viwTest',
      filter: { conjunction: 'and', filterSet: [] },
    } as unknown as ReturnType<typeof useView>);
    rerender();

    await waitFor(() => {
      expect(result.current.recordMap[1]).toBeUndefined();
    });
    expect(result.current.recordMap[0]?.id).toBe('recA');
  });

  it('clears the current page when hide-not-match search changes', async () => {
    const searchState: {
      filteringSearchQuery: [string, string, boolean] | undefined;
      hideNotMatchRow: boolean;
    } = { filteringSearchQuery: undefined, hideNotMatchRow: true };
    const records = [createRecord('recDefault')];
    mockedUseSearch.mockImplementation(() => searchState as ReturnType<typeof useSearch>);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));
    mockedUseView.mockReturnValue({ id: 'viwTest', filter: null } as unknown as ReturnType<
      typeof useView
    >);

    const { result, rerender } = renderHook(() => useGridAsyncRecords());
    expect(result.current.recordMap[0]?.id).toBe('recDefault');

    searchState.filteringSearchQuery = ['probe', 'fldName', true];
    rerender();

    await waitFor(() => {
      expect(result.current.recordMap).toEqual({});
    });
  });

  it('renders freshly delivered normal rows and groups while the filter search stays denied', () => {
    const searchQuery = ['probe', 'fldName', true] as [string, string, boolean];
    const admission = {
      required: false,
      attemptKey: 'first',
      retry: vi.fn(),
      registerDenial: vi.fn(),
    };
    const search = {
      searchQuery,
      filteringSearchQuery: searchQuery,
      hideNotMatchRow: true,
      admission,
      setFieldId: vi.fn(),
      setValue: vi.fn(),
      reset: vi.fn(),
      setHideNotMatchRow: vi.fn(),
    };
    mockedUseSearch.mockReturnValue(search);
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([], undefined, 'search'));
    const { result, rerender } = renderHook(() => useGridAsyncRecords());

    mockedUseSearch.mockReturnValue({
      ...search,
      filteringSearchQuery: undefined,
      admission: { ...admission, required: true },
    });
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([], undefined, 'normal'));
    rerender();

    const groupPoints = [{ id: 'grpNormal' }] as IGroupPointsVo;
    mockedUseRecords.mockReturnValue(
      mockUseRecordsResult([createRecord('recNormal')], { groupPoints }, 'normal')
    );
    rerender();
    expect(result.current.recordMap[0]?.id).toBe('recNormal');
    expect(result.current.groupPoints).toEqual(groupPoints);
    expect(result.current.searchHitIndex).toBeUndefined();
  });

  it('keeps the current page when hide-not-match is enabled without a search value', async () => {
    const searchState: {
      searchQuery: [string, string, boolean] | undefined;
      hideNotMatchRow: boolean;
    } = { searchQuery: undefined, hideNotMatchRow: false };
    const records = [createRecord('recDefault')];
    mockedUseSearch.mockImplementation(() => searchState as ReturnType<typeof useSearch>);
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records));
    mockedUseView.mockReturnValue({ id: 'viwTest', filter: null } as unknown as ReturnType<
      typeof useView
    >);

    const { result, rerender } = renderHook(() => useGridAsyncRecords());
    expect(result.current.recordMap[0]?.id).toBe('recDefault');

    searchState.hideNotMatchRow = true;
    rerender();

    await waitFor(() => {
      expect(result.current.recordMap[0]?.id).toBe('recDefault');
    });
  });

  it('wipes the cache when the record query scope and the view query change together', async () => {
    const records = [createRecord('recOld')];
    let scopeKey = 'scope-old';
    mockedUseRecords.mockImplementation(() => mockUseRecordsResult(records, undefined, scopeKey));
    mockedUseView.mockReturnValue({ id: 'viwTest', filter: null } as unknown as ReturnType<
      typeof useView
    >);

    const oldQuery = {
      groupBy: [{ fieldId: 'fldOldGroup', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;
    const newQuery = {
      groupBy: [{ fieldId: 'fldNewGroup', order: SortFunc.Asc }],
    } as Pick<IGetRecordsRo, 'groupBy'>;

    const { result, rerender } = renderHook(
      ({ outerQuery }) => useGridAsyncRecords(undefined, undefined, outerQuery),
      { initialProps: { outerQuery: oldQuery } }
    );

    await waitFor(() => {
      expect(result.current.recordMap[0]?.id).toBe('recOld');
    });

    // a group change flips both keys in the same render; the wipe must win,
    // because the re-created subscription is guaranteed to deliver fresh data
    mockedUseView.mockReturnValue({
      id: 'viwTest',
      filter: null,
      group: [{ fieldId: 'fldNewGroup' }],
    } as unknown as ReturnType<typeof useView>);
    scopeKey = 'scope-new';
    rerender({ outerQuery: newQuery });

    await waitFor(() => {
      expect(result.current.recordMap).toEqual({});
    });
  });

  it('keeps the loaded rows when the query props change shape but the subscription is reused', async () => {
    // enabling the personal view re-shapes the records query — explicit
    // ignoreViewQuery/filter/orderBy props instead of the view-id form, plus its
    // own group-points cache slot — while the conditions inlined into the
    // subscription stay the same and the live query is reused. No second ready
    // snapshot is coming, so wiping the rows would leave placeholders that never
    // resolve until a remount (T7486).
    const records = [createRecord('recShared')];
    const extra = { groupPoints: [{ id: 'grpShared' }] as IGroupPointsVo };
    mockedUseRecords.mockReturnValue(mockUseRecordsResult(records, extra, 'shared-scope'));

    const groupBy = [{ fieldId: 'fldGroup', order: SortFunc.Asc }];
    const sharedQuery = { groupBy } as Pick<IGetRecordsRo, 'groupBy'>;
    const personalQuery = {
      ignoreViewQuery: true,
      groupBy,
      projection: ['fldPrimary'],
    } as Pick<IGetRecordsRo, 'groupBy' | 'ignoreViewQuery' | 'projection'>;

    const { result, rerender } = renderHook(
      ({ outerQuery }) => useGridAsyncRecords(undefined, undefined, outerQuery),
      { initialProps: { outerQuery: sharedQuery } }
    );
    expect(result.current.recordMap[0]?.id).toBe('recShared');
    expect(result.current.groupPoints).toEqual(extra.groupPoints);

    mockedUsePersonalView.mockReturnValue({ isPersonalView: true } as never);
    rerender({ outerQuery: personalQuery });

    await waitFor(() => {
      expect(result.current.recordMap[0]?.id).toBe('recShared');
    });
    expect(result.current.groupPoints).toEqual(extra.groupPoints);
  });

  it('wipes and adopts a swapped initQuery for an embedded grid', async () => {
    // an embedded grid (PreviewTable) initializes its window state from
    // initQuery on mount only, so a swapped initQuery must take the wipe path:
    // that reset is what rebuilds the window — and therefore the subscription —
    // from the new query. Keeping the rows here would leave the grid on the
    // previous query's result set.
    const records = [createRecord('recStale')];
    mockedUseRecords.mockReturnValue(mockUseRecordsResult(records, undefined, 'embedded-scope'));

    const { result, rerender } = renderHook(
      ({ initQuery }: { initQuery: IGetRecordsRo }) => useGridAsyncRecords(undefined, initQuery),
      {
        initialProps: {
          initQuery: {
            orderBy: [{ fieldId: 'fldA', order: SortFunc.Asc }],
          } as IGetRecordsRo,
        },
      }
    );

    // scroll the embedded grid off its initial window, so the reset below has
    // to rebuild the window instead of leaving the loaded one in place
    act(() => {
      result.current.onVisibleRegionChanged({ x: 0, y: 2000, width: 5, height: 600 });
    });
    await waitFor(() => {
      expect(result.current.recordsQuery.skip).toBeGreaterThan(0);
    });
    const scrolledWindow = result.current.recordsQuery;

    rerender({
      initQuery: { orderBy: [{ fieldId: 'fldB', order: SortFunc.Asc }] } as IGetRecordsRo,
    });

    await waitFor(() => {
      expect(result.current.recordMap).toEqual({});
      expect(result.current.recordsQuery.orderBy).toEqual([
        { fieldId: 'fldB', order: SortFunc.Asc },
      ]);
    });
    expect(result.current.recordsQuery).not.toEqual(scrolledWindow);
  });

  // shared two-group fixture for the collapse/expand tests below
  type IOuterQuery = Pick<IGetRecordsRo, 'groupBy' | 'collapsedGroupIds'>;
  const GROUP_BY = [{ fieldId: 'fldGroup', order: SortFunc.Asc }];
  const TWO_GROUP_POINTS = [
    { id: 'grpA', type: 0, depth: 0, value: 'A', isCollapsed: false },
    { type: 1, count: 2 },
    { id: 'grpB', type: 0, depth: 0, value: 'B', isCollapsed: false },
    { type: 1, count: 2 },
  ] as IGroupPointsVo;
  const renderTwoGroupGrid = () => {
    mockedUseRecords.mockReturnValue(
      mockUseRecordsResult(
        [
          createRecord('recA1'),
          createRecord('recA2'),
          createRecord('recB1'),
          createRecord('recB2'),
        ],
        { groupPoints: TWO_GROUP_POINTS }
      )
    );
    mockedUseView.mockReturnValue({ id: 'viwTest', filter: null } as unknown as ReturnType<
      typeof useView
    >);
    return renderHook(({ outerQuery }) => useGridAsyncRecords(undefined, undefined, outerQuery), {
      initialProps: { outerQuery: { groupBy: GROUP_BY } as IOuterQuery },
    });
  };

  it('patches the layout in place on a collapse toggle instead of wiping to placeholders', async () => {
    const { result, rerender } = renderTwoGroupGrid();
    expect(result.current.recordMap[3]?.id).toBe('recB2');

    // collapse group A: the layout and loaded rows repaint in place — group B
    // shifts up with its rows, nothing drops to loading placeholders
    rerender({ outerQuery: { groupBy: GROUP_BY, collapsedGroupIds: ['grpA'] } });

    expect(result.current.groupPoints).toEqual([
      { id: 'grpA', type: 0, depth: 0, value: 'A', isCollapsed: true },
      { id: 'grpB', type: 0, depth: 0, value: 'B', isCollapsed: false },
      { type: 1, count: 2 },
    ]);
    expect(result.current.recordMap[0]?.id).toBe('recB1');
    expect(result.current.recordMap[1]?.id).toBe('recB2');
    expect(result.current.recordMap[2]).toBeUndefined();

    // the re-created subscription delivers server truth the patch could not
    // know (a row was added to group B meanwhile): it replaces the patched
    // state entirely
    const freshGroupPoints = [
      { id: 'grpA', type: 0, depth: 0, value: 'A', isCollapsed: true },
      { id: 'grpB', type: 0, depth: 0, value: 'B', isCollapsed: false },
      { type: 1, count: 3 },
    ] as IGroupPointsVo;
    mockedUseRecords.mockReturnValue(
      mockUseRecordsResult([createRecord('recB1'), createRecord('recB2'), createRecord('recB3')], {
        groupPoints: freshGroupPoints,
      })
    );
    rerender({ outerQuery: { groupBy: GROUP_BY, collapsedGroupIds: ['grpA'] } });

    await waitFor(() => {
      expect(result.current.groupPoints).toEqual(freshGroupPoints);
      expect(result.current.recordMap[2]?.id).toBe('recB3');
    });
  });

  it('re-expands a group in place using its cached row count, keeping rows behind it', () => {
    const { result, rerender } = renderTwoGroupGrid();

    // collapse A (its row count is cached from the delivered points), then
    // expand it back before any fresh delivery arrives
    rerender({ outerQuery: { groupBy: GROUP_BY, collapsedGroupIds: ['grpA'] } });
    rerender({ outerQuery: { groupBy: GROUP_BY } });

    // the layout is restored in place: A shows a loading block of its known
    // size while B's rows keep their content at their exact positions
    expect(result.current.groupPoints).toEqual(TWO_GROUP_POINTS);
    expect(result.current.recordMap[0]).toBeUndefined();
    expect(result.current.recordMap[1]).toBeUndefined();
    expect(result.current.recordMap[2]?.id).toBe('recB1');
    expect(result.current.recordMap[3]?.id).toBe('recB2');
  });

  it('does not reuse cached row counts across a view filter change', () => {
    const { result, rerender } = renderTwoGroupGrid();

    rerender({ outerQuery: { groupBy: GROUP_BY, collapsedGroupIds: ['grpA'] } });

    // the view filter changes while A is collapsed: its cached count now
    // describes a different result set and must be dropped
    mockedUseView.mockReturnValue({
      id: 'viwTest',
      filter: { conjunction: 'and', filterSet: [] },
    } as unknown as ReturnType<typeof useView>);
    rerender({ outerQuery: { groupBy: GROUP_BY, collapsedGroupIds: ['grpA'] } });

    rerender({ outerQuery: { groupBy: GROUP_BY } });

    // expanding falls back to loading placeholders instead of placing rows
    // with a count from the pre-filter result set
    expect(result.current.groupPoints).toEqual([
      { id: 'grpA', type: 0, depth: 0, value: 'A', isCollapsed: false },
      { id: 'grpB', type: 0, depth: 0, value: 'B', isCollapsed: false },
      { type: 1, count: 2 },
    ]);
    expect(result.current.recordMap).toEqual({});
  });

  it('does not keep empty cache slots in the loaded record map when loading a later window', async () => {
    mockedUseRecords.mockReturnValue(
      mockUseRecordsResult([createRecord('rec1'), createRecord('rec2')])
    );

    const initQuery = { skip: 3300, take: 300 };
    const { result } = renderHook(() => useGridAsyncRecords(undefined, initQuery));

    await waitFor(() => {
      expect(Object.keys(result.current.recordMap)).toEqual(['3300', '3301']);
    });
  });

  it('does not change the row window when only the column viewport moves', () => {
    mockedUseRecords.mockReturnValue(mockUseRecordsResult([createRecord('recVisible')]));

    const { result, unmount } = renderHook(() => useGridAsyncRecords());
    const skip = result.current.recordsQuery.skip ?? 0;

    act(() => {
      result.current.onVisibleRegionChanged({ x: 12, y: 0, width: 8, height: 20 });
    });

    expect(result.current.recordsQuery.skip).toBe(skip);
    unmount();
  });

  it('does not fill before the grid reports a visible region', async () => {
    const { fillProjectedRecordFields } = setupViewportFill();
    const { unmount } = renderHook(() => useGridAsyncRecords());

    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    });
    expect(fillProjectedRecordFields).not.toHaveBeenCalled();
    unmount();
  });

  it('fills freeze, viewport, and overscan columns for a one-row region', async () => {
    const { fillProjectedRecordFields, expectedMissing } = setupViewportFill();
    const { result, unmount } = renderHook(() => useGridAsyncRecords());

    act(() => {
      result.current.onVisibleRegionChanged({ x: 30, y: 0, width: 5, height: 0 });
    });
    await waitFor(() => {
      expect(fillProjectedRecordFields).toHaveBeenCalledWith(expectedMissing(30, 5));
    });
    unmount();
  });

  it('fills a single visible column when width is 0', async () => {
    const { fillProjectedRecordFields, expectedMissing } = setupViewportFill();
    const { result, unmount } = renderHook(() => useGridAsyncRecords());

    act(() => {
      result.current.onVisibleRegionChanged({ x: 30, y: 0, width: 0, height: 0 });
    });
    await waitFor(() => {
      expect(fillProjectedRecordFields).toHaveBeenCalledWith(expectedMissing(30, 0));
    });
    unmount();
  });

  it('fills later freeze columns that sit outside the subscribe prefix', async () => {
    const fields = wideFields(40);
    const fillProjectedRecordFields = vi.fn(async (_fieldIds: string[]) => true);
    const subscribeProjection = fields.slice(0, 24).map((field) => field.id);
    mockedUseFields.mockReturnValue(fields as never);
    mockedUseView.mockReturnValue({
      id: 'viwTest',
      options: { frozenFieldId: 'fld30' },
    } as never);
    mockedUseRecords.mockReturnValue({
      records: [{ id: 'rec1', fields: {} }],
      extra: undefined,
      fillProjectedRecordFields,
      subscribeProjection,
    } as unknown as ReturnType<typeof useRecords>);

    const { result, unmount } = renderHook(() => useGridAsyncRecords());
    act(() => {
      result.current.onVisibleRegionChanged({ x: 35, y: 0, width: 5, height: 0 });
    });
    await waitFor(() => {
      const filled = fillProjectedRecordFields.mock.calls.flatMap(([fieldIds]) => fieldIds);
      expect(filled).toContain('fld30');
      expect(filled).toContain('fld39');
    });
    unmount();
  });
});
