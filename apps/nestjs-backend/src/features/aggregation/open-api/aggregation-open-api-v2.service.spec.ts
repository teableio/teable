import { SortFunc } from '@teable/core';
import {
  AggregateTableRecordsQuery,
  AndSpec,
  AggregateTableRecordsResult,
  CountTableRecordsQuery,
  CountTableRecordsResult,
  FieldId,
  GetCalendarDailyCollectionQuery,
  GetCalendarDailyCollectionResult,
  ListTableRecordsQuery,
  ListTableRecordsResult,
  RecordByIdsSpec,
  RecordId,
  v2CoreTokens,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import { vi } from 'vitest';
import { string2Hash } from '../../../utils';
import { TableQuerySearchVectorRuntimeService } from '../../v2/table-query-search-vector-runtime.service';
import { createSearchIndexTable } from '../../v2/table-query-search-vector-runtime.test-fixture';
import { AggregationOpenApiV2Service } from './aggregation-open-api-v2.service';

describe('AggregationOpenApiV2Service', () => {
  const tableId = `tbl${'t'.repeat(16)}`;
  const viewId = `viw${'v'.repeat(16)}`;
  const fieldId = `fld${'f'.repeat(16)}`;
  const primaryFieldId = FieldId.create(fieldId)._unsafeUnwrap();

  const createFixture = (options?: {
    total?: number;
    aggregateValues?: Parameters<typeof AggregateTableRecordsResult.create>[0];
    aggregateGroups?: Parameters<typeof AggregateTableRecordsResult.create>[1];
    pluginScope?: Record<string, unknown>;
    changedIds?: string[];
    searchMatches?: NonNullable<Parameters<typeof ListTableRecordsResult.create>[5]>;
    records?: Parameters<typeof ListTableRecordsResult.create>[0];
    hasMore?: boolean;
    calendarEntries?: Parameters<typeof GetCalendarDailyCollectionResult.create>[0];
    calendarRecords?: Parameters<typeof GetCalendarDailyCollectionResult.create>[1];
  }) => {
    const queries: unknown[] = [];
    const queryBus = {
      execute: vi.fn(async (_context: unknown, query: unknown) => {
        queries.push(query);
        if (query instanceof ListTableRecordsQuery) {
          return ok(
            ListTableRecordsResult.create(
              options?.records ?? [],
              options?.total ?? 0,
              0,
              1,
              undefined,
              options?.searchMatches,
              undefined,
              undefined,
              options?.hasMore
            )
          );
        }
        if (query instanceof CountTableRecordsQuery) {
          return ok(CountTableRecordsResult.create(options?.total ?? 0));
        }
        if (query instanceof AggregateTableRecordsQuery) {
          return ok(
            AggregateTableRecordsResult.create(
              options?.aggregateValues ?? [],
              options?.aggregateGroups ?? []
            )
          );
        }
        if (query instanceof GetCalendarDailyCollectionQuery) {
          return ok(
            GetCalendarDailyCollectionResult.create(
              options?.calendarEntries ?? [],
              options?.calendarRecords ?? []
            )
          );
        }
        throw new Error('Unexpected query');
      }),
    };
    const pluginRunner = {
      prepare: vi.fn(async () =>
        ok({
          guard: vi.fn(async () => ok(undefined)),
          getScope: vi.fn(() => ok(options?.pluginScope)),
        })
      ),
    };
    const table = createSearchIndexTable(tableId, fieldId);
    const tableRepository = {
      waitForReady: vi.fn(async () => ok(undefined)),
      findOne: vi.fn(async () => ok(table)),
    };
    const hasPluginRunner = options?.pluginScope !== undefined;
    const container = {
      isRegistered: vi.fn((token: unknown) =>
        token === v2CoreTokens.recordQueryPluginRunner ? hasPluginRunner : false
      ),
      resolve: vi.fn((token: unknown) => {
        if (token === v2CoreTokens.recordQueryPluginRunner) return pluginRunner;
        if (token === v2CoreTokens.tableRepository) return tableRepository;
        return queryBus;
      }),
    };
    const getContainerForTable = vi.fn().mockResolvedValue(container);
    const createContext = vi.fn().mockResolvedValue({
      actorId: { toString: () => `usr${'u'.repeat(16)}` },
    });
    const runtime = new TableQuerySearchVectorRuntimeService({ get: () => 'auto' } as never);
    const resolveForRecordSearch = vi.spyOn(runtime, 'resolveForRecordSearch');
    const service = new AggregationOpenApiV2Service(
      { getContainerForTable } as never,
      { createContext } as never,
      { maxGroupPoints: 5_000 } as never,
      runtime,
      { get: vi.fn().mockResolvedValue(options?.changedIds) } as never
    );

    return {
      service,
      queries,
      queryBus,
      getContainerForTable,
      pluginRunner,
      tableRepository,
      resolveForRecordSearch,
    };
  };

  it('passes no-wait through cached query contexts without changing uncached reads', async () => {
    const fixture = createFixture();
    await fixture.service.withProvisionReadyCache(
      tableId,
      async () => null,
      () => fixture.service.getRowCount(tableId, {})
    );
    expect(fixture.tableRepository.waitForReady).toHaveBeenCalledTimes(1);
    expect(fixture.tableRepository.findOne).toHaveBeenLastCalledWith(
      expect.objectContaining({ config: { tableProvisionWaitMs: 0 } }),
      expect.anything(),
      { provisionWaitMs: 0 }
    );
    fixture.tableRepository.findOne.mockClear();
    await fixture.service.getRowCount(tableId, {});
    expect(fixture.tableRepository.findOne).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ config: { tableProvisionWaitMs: 0 } }),
      expect.anything(),
      { provisionWaitMs: undefined }
    );
  });

  it.each(['count', 'aggregation', 'groups', 'search-index'] as const)(
    'resolves the trusted runtime search path for %s',
    async (kind) => {
      const fixture = createFixture();
      const accessPath = {
        kind: 'generated_text',
        searchScope: 'all_fields',
        fieldIds: [primaryFieldId],
        document: {
          generatedColumnName: '__search_document',
          provider: 'pg_trgm',
          coveredFieldIds: [primaryFieldId],
          ready: true,
        },
      };
      const search: [string, string, boolean] = ['order', '', true];
      if (kind === 'count') {
        await fixture.service.getRowCount(tableId, { viewId, search });
      } else if (kind === 'aggregation') {
        await fixture.service.getAggregation(tableId, { viewId, search });
      } else if (kind === 'search-index') {
        await fixture.service.getSearchIndex(tableId, { viewId, search, take: 10 });
      } else {
        await fixture.service.getGroupPoints(tableId, {
          viewId,
          search,
          groupBy: [{ fieldId, order: SortFunc.Asc }],
        });
      }
      const query = fixture.queries.find(
        (item) =>
          item instanceof CountTableRecordsQuery ||
          item instanceof AggregateTableRecordsQuery ||
          item instanceof ListTableRecordsQuery
      );
      expect(query).toHaveProperty('recordSearchAccessPath', expect.objectContaining(accessPath));
      expect(fixture.tableRepository.findOne).toHaveBeenCalledTimes(1);
    }
  );

  it('threads a restricted plugin scope into the native aggregate query', async () => {
    const pluginScope = { fieldMasks: [{}] };
    const fixture = createFixture({ pluginScope });
    await fixture.service.getAggregation(tableId, {
      viewId,
      search: ['order', '', true],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(fixture.pluginRunner.prepare).toHaveBeenCalled();
    expect(aggregateQuery?.queryScope).toBe(pluginScope);
  });

  it('keeps aggregation without a viewId on the native query', async () => {
    const fixture = createFixture();

    await expect(fixture.service.getAggregation(tableId, {})).resolves.toEqual({
      aggregations: [],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.viewId).toBeUndefined();
  });

  it('passes ignoreViewQuery through the native aggregation query', async () => {
    const fixture = createFixture();

    await fixture.service.getAggregation(tableId, { viewId, ignoreViewQuery: true });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.ignoreViewQuery).toBe(true);
  });

  it('passes link-cell filters through the native aggregation query', async () => {
    const fixture = createFixture();
    const hostRecordId = `rec${'r'.repeat(16)}`;

    await fixture.service.getAggregation(tableId, {
      viewId,
      filterLinkCellCandidate: [fieldId, hostRecordId],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.filterLinkCellCandidate).toEqual([fieldId, hostRecordId]);
  });

  it('narrows row-count search to an explicit projection', async () => {
    const fixture = createFixture({ total: 3 });

    await expect(
      fixture.service.getRowCount(tableId, {
        projection: [fieldId],
        search: ['alpha', fieldId, true],
      })
    ).resolves.toEqual({ rowCount: 3 });

    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.projection).toEqual([fieldId]);
    expect(countQuery?.searchFieldScope).toBe('projection');
    expect(countQuery?.search).toEqual(['alpha', fieldId, true]);
  });

  it('threads a restricted record query plugin scope into row counts', async () => {
    const pluginScope = { recordSpec: {} };
    const fixture = createFixture({ total: 7, pluginScope });

    await expect(fixture.service.getRowCount(tableId, { viewId })).resolves.toEqual({
      rowCount: 7,
    });
    expect(fixture.pluginRunner.prepare).toHaveBeenCalled();
    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.queryScope).toBe(pluginScope);
  });

  it('returns null group points without groupBy after the permission guard', async () => {
    const fixture = createFixture({ pluginScope: {} });

    await expect(fixture.service.getGroupPoints(tableId, { viewId })).resolves.toBeNull();
    expect(fixture.pluginRunner.prepare).toHaveBeenCalled();
    expect(fixture.queries.some((query) => query instanceof AggregateTableRecordsQuery)).toBe(
      false
    );
  });

  it('serves row counts through the v2 count query', async () => {
    const fixture = createFixture({ total: 42 });

    await expect(fixture.service.getRowCount(tableId, { viewId })).resolves.toEqual({
      rowCount: 42,
    });
    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.viewId?.toString()).toBe(viewId);
  });

  it('passes link-cell selection into the v2 count query', async () => {
    const fixture = createFixture({ total: 1 });
    const hostRecordId = `rec${'r'.repeat(16)}`;

    await expect(
      fixture.service.getRowCount(tableId, {
        filterLinkCellSelected: [fieldId, hostRecordId],
        selectedRecordIds: [`rec${'x'.repeat(16)}`],
      })
    ).resolves.toEqual({ rowCount: 1 });

    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.filterLinkCellSelected).toEqual([fieldId, hostRecordId]);
    expect(countQuery?.selectedRecordIds).toEqual([`rec${'x'.repeat(16)}`]);
  });

  it('maps aggregation totals and requested fields through the v2 aggregate query', async () => {
    const fixture = createFixture({
      aggregateValues: [
        { fieldId: primaryFieldId, statisticFunc: 'count', value: 3 },
        { fieldId: primaryFieldId, statisticFunc: 'unique', value: 2 },
      ],
    });

    const result = await fixture.service.getAggregation(tableId, {
      viewId,
      field: { count: [fieldId], unique: [fieldId] },
    });

    expect(result).toEqual({
      aggregations: [
        { fieldId, total: { value: 3, aggFunc: 'count' } },
        { fieldId, total: { value: 2, aggFunc: 'unique' } },
      ],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.viewId?.toString()).toBe(viewId);
    expect(aggregateQuery?.fields).toEqual([
      { fieldId, statisticFunc: 'count' },
      { fieldId, statisticFunc: 'unique' },
    ]);
  });

  it('passes selectedRecordIds through native selection aggregation', async () => {
    const fixture = createFixture();
    const selectedRecordId = `rec${'r'.repeat(16)}`;

    await fixture.service.getSelectionAggregation(tableId, {
      viewId,
      skip: 0,
      take: 5,
      selectedRecordIds: [selectedRecordId],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.selectedRecordIds).toEqual([selectedRecordId]);
  });

  it('threads a restricted plugin scope into native selection aggregation', async () => {
    const pluginScope = { fieldMasks: [{}] };
    const fixture = createFixture({ pluginScope });

    await fixture.service.getSelectionAggregation(tableId, {
      viewId,
      skip: 0,
      take: 5,
      field: { sum: [fieldId] },
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(fixture.pluginRunner.prepare).toHaveBeenCalled();
    expect(aggregateQuery?.queryScope).toBe(pluginScope);
  });

  it('maps selection aggregation through a paginated v2 aggregate query', async () => {
    const fixture = createFixture({
      aggregateValues: [{ fieldId: primaryFieldId, statisticFunc: 'sum', value: 50 }],
    });

    const result = await fixture.service.getSelectionAggregation(tableId, {
      viewId,
      skip: 1,
      take: 2,
      field: { sum: [fieldId] },
      orderBy: [{ fieldId, order: SortFunc.Asc, collation: 'zh-pinyin' }],
      groupBy: [{ fieldId, order: SortFunc.Desc }],
    });

    expect(result).toEqual({
      aggregations: [{ fieldId, total: { value: 50, aggFunc: 'sum' } }],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.skip).toBe(1);
    expect(aggregateQuery?.take).toBe(2);
    expect(aggregateQuery?.groupBy).toEqual([{ fieldId, order: SortFunc.Desc }]);
    expect(aggregateQuery?.orderBy).toEqual([
      { fieldId, order: SortFunc.Asc, collation: 'zh-pinyin' },
    ]);
  });

  it('passes collapsed groups through the v2 aggregate query', async () => {
    const fixture = createFixture({
      aggregateValues: [{ fieldId: primaryFieldId, statisticFunc: 'sum', value: 300 }],
    });

    const result = await fixture.service.getSelectionAggregation(tableId, {
      viewId,
      skip: 0,
      take: 5,
      groupBy: [{ fieldId, order: SortFunc.Asc }],
      collapsedGroupIds: ['group-a'],
      field: { sum: [fieldId] },
    });

    expect(result).toEqual({
      aggregations: [{ fieldId, total: { value: 300, aggFunc: 'sum' } }],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.collapsedGroupIds).toEqual(['group-a']);
    expect(aggregateQuery?.groupBy).toEqual([{ fieldId, order: SortFunc.Asc }]);
  });

  it('passes ignoreViewQuery through the v2 aggregate query', async () => {
    const fixture = createFixture({
      aggregateValues: [{ fieldId: primaryFieldId, statisticFunc: 'sum', value: 100 }],
    });

    const result = await fixture.service.getSelectionAggregation(tableId, {
      viewId,
      ignoreViewQuery: true,
      skip: 0,
      take: 5,
      field: { sum: [fieldId] },
    });

    expect(result).toEqual({
      aggregations: [{ fieldId, total: { value: 100, aggFunc: 'sum' } }],
    });
    const aggregateQuery = fixture.queries.find(
      (query): query is AggregateTableRecordsQuery => query instanceof AggregateTableRecordsQuery
    );
    expect(aggregateQuery?.ignoreViewQuery).toBe(true);
  });

  it('maps grouped counts to group points', async () => {
    const firstGroupId = String(string2Hash(`${fieldId}_A`));
    const fixture = createFixture({
      aggregateValues: [
        { fieldId: primaryFieldId, statisticFunc: 'count', value: 3 },
        { fieldId: primaryFieldId, statisticFunc: 'count', value: 2, groupValues: ['A'] },
        { fieldId: primaryFieldId, statisticFunc: 'count', value: 1, groupValues: ['B'] },
      ],
      aggregateGroups: [
        { fieldId: primaryFieldId, fieldType: 'singleLineText', order: SortFunc.Asc },
      ],
    });

    const result = await fixture.service.getGroupPoints(tableId, {
      viewId,
      groupBy: [{ fieldId, order: SortFunc.Asc as never }],
    });

    expect(result?.[0]).toMatchObject({ id: firstGroupId, depth: 0, value: 'A' });
    expect(result).toHaveLength(4);
  });

  it('requires a search tuple before resolving persistence for search count', async () => {
    const fixture = createFixture();

    await expect(fixture.service.getSearchCount(tableId, {})).rejects.toMatchObject({
      status: 400,
    });
    expect(fixture.getContainerForTable).not.toHaveBeenCalled();
  });

  it('serves search counts through the v2 count query and keeps the view filter', async () => {
    const fixture = createFixture({ total: 1 });

    await expect(
      fixture.service.getSearchCount(tableId, {
        viewId,
        search: ['Cup', fieldId, false],
      })
    ).resolves.toEqual({ count: 1 });

    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.viewId?.toString()).toBe(viewId);
    expect(countQuery?.search).toEqual(['Cup', fieldId, true]);
  });

  it('threads a restricted plugin scope for search counts instead of falling back', async () => {
    const fixture = createFixture({ total: 4, pluginScope: { recordSpec: {} } });

    await expect(
      fixture.service.getSearchCount(tableId, { search: ['Cup', fieldId, true] })
    ).resolves.toEqual({ count: 4 });
    expect(fixture.pluginRunner.prepare).toHaveBeenCalled();
    expect(fixture.queryBus.execute).toHaveBeenCalled();
  });

  it('rejects search-index pages larger than 1000 before resolving persistence', async () => {
    const fixture = createFixture();

    await expect(
      fixture.service.getSearchIndex(tableId, {
        take: 1001,
        search: ['Cup', fieldId, true],
      })
    ).rejects.toMatchObject({ status: 400, message: 'The maximum search index result is 1000' });
    expect(fixture.getContainerForTable).not.toHaveBeenCalled();
  });

  it('maps search-index hits and uses matched indexes when hide-not-match is on', async () => {
    const recordId = RecordId.create(`rec${'r'.repeat(16)}`)._unsafeUnwrap();
    const fixture = createFixture({
      searchMatches: [{ index: 1, fieldId: primaryFieldId, recordId }],
    });

    const result = await fixture.service.getSearchIndex(tableId, {
      viewId,
      take: 10,
      search: ['Cup', fieldId, true],
    });
    const listQuery = fixture.queries.find(
      (query): query is ListTableRecordsQuery => query instanceof ListTableRecordsQuery
    );

    expect(result).toEqual([{ index: 1, fieldId, recordId: recordId.toString() }]);
    expect(listQuery?.includeSearchFieldMatches).toBe(true);
    expect(listQuery?.searchIndexMode).toBe('matched');
    expect(listQuery?.search).toEqual(['Cup', fieldId, true]);
  });

  it('uses view-row indexes when hide-not-match is off', async () => {
    const fixture = createFixture();

    await fixture.service.getSearchIndex(tableId, {
      viewId,
      take: 10,
      search: ['Cup', fieldId, false],
    });
    const listQuery = fixture.queries.find(
      (query): query is ListTableRecordsQuery => query instanceof ListTableRecordsQuery
    );
    expect(listQuery?.searchIndexMode).toBe('view');
    expect(listQuery?.search).toEqual(['Cup', fieldId, true]);
  });

  it('treats search-index take 0 as the 1000-row cap', async () => {
    const fixture = createFixture();

    await fixture.service.getSearchIndex(tableId, {
      viewId,
      take: 0,
      search: ['Cup', fieldId, false],
    });
    const listQuery = fixture.queries.find(
      (query): query is ListTableRecordsQuery => query instanceof ListTableRecordsQuery
    );
    expect(listQuery?.pagination.limit().toNumber()).toBe(1000);
  });

  it('returns null when search-index has no matching cells', async () => {
    const fixture = createFixture({ searchMatches: [] });

    await expect(
      fixture.service.getSearchIndex(tableId, {
        take: 10,
        search: ['missing', fieldId, true],
      })
    ).resolves.toBeNull();
  });

  it('narrows search-count to an explicit projection', async () => {
    const fixture = createFixture({ total: 2 });

    await expect(
      fixture.service.getSearchCount(tableId, { search: ['Cup', '', true] }, [fieldId])
    ).resolves.toEqual({ count: 2 });

    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.projection).toEqual([fieldId]);
    expect(countQuery?.searchFieldScope).toBe('projection');
  });

  it('serves exact cell counts without changing row-count mode', async () => {
    const fixture = createFixture({ total: 3 });

    await expect(
      fixture.service.getSearchCellCount(tableId, {
        viewId,
        search: ['Cup', '', true],
        projection: [fieldId],
      })
    ).resolves.toEqual({ matchedCellCount: 3 });

    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );
    expect(countQuery?.countSearchMatches).toBe(true);
    expect(countQuery?.projection).toEqual([fieldId]);
  });

  it('returns no navigation hits when the personal and permitted projections are disjoint', async () => {
    const fixture = createFixture();
    await expect(
      fixture.service.getSearchIndex(
        tableId,
        {
          take: 1,
          search: ['Cup', '', true],
          projection: [fieldId],
        },
        []
      )
    ).resolves.toBeNull();
    expect(fixture.queries).toEqual([]);
  });

  it('preserves an empty host permission projection as a fail-closed search scope', async () => {
    const fixture = createFixture({ total: 0 });

    await fixture.service.getSearchCellCount(tableId, { search: ['Cup', '', true] }, []);
    const countQuery = fixture.queries.find(
      (query): query is CountTableRecordsQuery => query instanceof CountTableRecordsQuery
    );

    expect(countQuery?.projection).toEqual([]);
    expect(countQuery?.searchFieldIds).toBeUndefined();
  });

  it.each([true, false])(
    'intersects a %s-mode candidate probe with the authorized rows',
    async (filterMode) => {
      const changed = RecordId.create(`rec${'x'.repeat(16)}`)._unsafeUnwrap();
      const excluded = `rec${'y'.repeat(16)}`;
      const allowed = RecordByIdsSpec.create([changed]);
      const fixture = createFixture({
        changedIds: [changed.toString()],
        pluginScope: { recordSpec: allowed },
      });
      await fixture.service.getSearchMatches(tableId, {
        viewId,
        take: 1,
        search: ['Cup', '', filterMode],
        filterLinkCellCandidate: fieldId,
        selectedRecordIds: [excluded],
        refreshProbe: { changes: ['test-receipt'], previous: [] },
      });
      const list = fixture.queries.find(
        (q): q is ListTableRecordsQuery => q instanceof ListTableRecordsQuery
      );
      expect(list?.viewId).toBe(viewId);
      expect(list?.filterLinkCellCandidate).toBe(fieldId);
      expect(list?.selectedRecordIds).toEqual([excluded]);
      const scope = list?.queryScope?.recordSpec;
      expect(scope).toBeInstanceOf(AndSpec);
      if (!(scope instanceof AndSpec)) throw new Error('Missing probe intersection');
      expect(scope.leftSpec()).toBe(allowed);
      expect(scope.rightSpec()).toEqual(RecordByIdsSpec.create([changed]));
    }
  );

  it('preserves an empty host permission projection for match scans', async () => {
    const fixture = createFixture();

    await fixture.service.getSearchMatches(tableId, { take: 10, search: ['Cup', '', false] }, []);
    const listQuery = fixture.queries.find(
      (query): query is ListTableRecordsQuery => query instanceof ListTableRecordsQuery
    );

    expect(listQuery?.projection).toEqual([]);
    expect(listQuery?.searchFieldIds).toBeUndefined();
  });

  it('rejects match scans in hide-not-match mode before resolving persistence', async () => {
    const fixture = createFixture();

    await expect(
      fixture.service.getSearchMatches(tableId, {
        take: 10,
        search: ['Cup', '', true],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(fixture.getContainerForTable).not.toHaveBeenCalled();
  });

  const calendarRange = {
    startDate: '2025-01-01',
    endDate: '2025-01-03',
    startDateFieldId: fieldId,
    endDateFieldId: fieldId,
  };

  it.each([
    ['without a viewId', { viewId: undefined, ignoreViewQuery: false }],
    ['with ignoreViewQuery', { viewId, ignoreViewQuery: true }],
  ])('keeps calendar daily collection %s on the native query', async (_label, viewQuery) => {
    const pluginScope = { recordSpec: {} };
    const fixture = createFixture({ pluginScope });

    await expect(
      fixture.service
        .calendarDailyCollectionRead(tableId, { ...viewQuery, ...calendarRange })
        .load()
    ).resolves.toEqual({ countMap: {}, records: [] });
    const calendarQuery = fixture.queries.find(
      (query): query is GetCalendarDailyCollectionQuery =>
        query instanceof GetCalendarDailyCollectionQuery
    );
    expect(calendarQuery?.viewId?.toString()).toBe(viewQuery.viewId);
    expect(calendarQuery?.ignoreViewQuery).toBe(viewQuery.ignoreViewQuery);
    expect(calendarQuery?.queryScope).toBe(pluginScope);
  });

  it('reads the schema of a cached calendar collection without waiting on a pending table', async () => {
    const fixture = createFixture();
    const cached = { countMap: {}, records: [{ id: `rec${'r'.repeat(16)}`, fields: {} }] };

    await expect(
      fixture.service.calendarDailyCollectionRead(tableId, calendarRange).present(cached)
    ).resolves.toEqual(cached);
    expect(fixture.tableRepository.findOne).toHaveBeenCalledTimes(1);
    expect(fixture.tableRepository.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ state: 'activeWithPending' })
    );
  });

  it('maps calendar daily collection countMap and records through the v2 query', async () => {
    const recordId = RecordId.create(`rec${'r'.repeat(16)}`)._unsafeUnwrap();
    const date = '2025-01-01';
    const fixture = createFixture({
      calendarEntries: [{ date, count: 2, recordIds: [recordId] }],
      calendarRecords: [
        {
          id: recordId.toString(),
          fields: { [fieldId]: 'A' },
          version: 1,
          createdByActorType: null,
          createdByActorId: null,
          lastModifiedByActorType: null,
          lastModifiedByActorId: null,
        },
      ],
    });

    const read = fixture.service.calendarDailyCollectionRead(tableId, { viewId, ...calendarRange });
    await expect(read.load().then(read.present)).resolves.toEqual({
      countMap: { [date]: 2 },
      records: [
        {
          id: recordId.toString(),
          fields: { [fieldId]: 'A' },
          version: 1,
          createdByActorType: null,
          createdByActorId: null,
          lastModifiedByActorType: null,
          lastModifiedByActorId: null,
        },
      ],
    });

    // present uses the table load read
    expect(fixture.tableRepository.findOne).toHaveBeenCalledTimes(1);
    const calendarQuery = fixture.queries.find(
      (query): query is GetCalendarDailyCollectionQuery =>
        query instanceof GetCalendarDailyCollectionQuery
    );
    expect(calendarQuery?.viewId?.toString()).toBe(viewId);
    expect(calendarQuery?.startDateFieldId).toBe(fieldId);
    expect(calendarQuery?.endDateFieldId).toBe(fieldId);
  });
});
