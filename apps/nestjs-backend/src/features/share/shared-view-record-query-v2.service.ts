import { Injectable, Optional } from '@nestjs/common';
import { FieldKeyType, HttpErrorCode, mergeFilter } from '@teable/core';
import type { IFieldVo } from '@teable/core';
import type {
  IAggregationVo,
  IGroupPointsVo,
  IRowCountVo,
  ISearchCountRo,
  ISearchCountVo,
  ISearchCellCountRo,
  ISearchCellCountVo,
  ISearchIndexByQueryRo,
  ISearchIndexVo,
  ISearchMatchesRo,
  ISearchMatchesVo,
  IShareViewRowCountRo,
  IShareViewAggregationsRo,
  IShareViewGroupPointsRo,
  IShareViewCalendarDailyCollectionRo,
  ICalendarDailyCollectionVo,
  IShareViewLinkRecordsRo,
  IShareViewLinkRecordsVo,
  IShareViewCollaboratorsRo,
  IShareViewCollaboratorsVo,
  IShareViewCopyQuery,
  ICopyVo,
} from '@teable/openapi';
import {
  mapDomainErrorToHttpError,
  mapDomainErrorToHttpStatus,
  mapFieldToDto,
  mapTableRecordToDto,
} from '@teable/v2-contract-http';
import {
  AggregateTableRecordsQuery,
  CountTableRecordsQuery,
  type AggregateTableRecordsResult,
  GetCalendarDailyCollectionQuery,
  type GetCalendarDailyCollectionResult,
  GetViewLinkRecordsQuery,
  type GetViewLinkRecordsResult,
  GetViewCollaboratorsQuery,
  type GetViewCollaboratorsResult,
  GetViewSelectionCopyQuery,
  FieldClipboardValueVisitor,
  stringifyClipboardRows,
  type GetViewSelectionCopyResult,
  type CountTableRecordsResult,
  RecordByIdsSpec,
  RecordId,
  ListTableRecordsQuery,
  type ListTableRecordsResult,
  MAX_RECORDS_LIMIT,
  type IQueryBus,
  type ITableRepository,
  type Table,
  TableByIdSpec,
  TableId,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { CacheService } from '../../cache/cache.service';
import type { ICacheStore } from '../../cache/types';
import { type IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException, getDefaultCodeByStatus } from '../../custom.exception';
import {
  mapAggregationResult,
  mapGroupPointsResult,
  normalizeLegacyFilterViaQueryBus,
} from '../aggregation/open-api/aggregation-v2-result.mapper';
import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import { buildRawCopyContent } from '../selection/raw-copy-content';
import {
  presentGroupPointAttachments,
  presentRecordReadAttachments,
} from '../v2/present-read-attachments';
import { checkSearchRefresh } from '../v2/search-refresh';
import { TableQuerySearchVectorRuntimeService } from '../v2/table-query-search-vector-runtime.service';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../v2/v2-execution-context.factory';
import type { IShareViewInfo } from './share-auth.service';
import { isLinkRecordSelectionQuery, mergeLinkShareFilter } from './share-link-query.util';

@Injectable()
export class SharedViewRecordQueryV2Service {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly v2ContextFactory: V2ExecutionContextFactory,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig,
    private readonly cacheService: CacheService<ICacheStore>,
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    @Optional()
    private readonly tableQuerySearchVectorRuntimeService?: TableQuerySearchVectorRuntimeService
  ) {}

  async getAggregations(
    shareInfo: IShareViewInfo,
    query: IShareViewAggregationsRo = {}
  ): Promise<IAggregationVo> {
    if (!shareInfo.shareMeta?.includeRecords) return { aggregations: [] };
    const viewId = shareInfo.view?.id;
    if (!viewId) {
      throw new CustomHttpException('Shared view not found', HttpErrorCode.NOT_FOUND);
    }

    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const requestedFields = query.field
      ? Object.entries(query.field).flatMap(([statisticFunc, fieldIds]) =>
          fieldIds.map((fieldId) => ({ fieldId, statisticFunc }))
        )
      : undefined;
    const fields = requestedFields?.length ? requestedFields : undefined;
    const recordSearchAccessPath =
      this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
        table,
        search: query.search,
      });
    const aggregationQuery = AggregateTableRecordsQuery.create(
      {
        tableId,
        viewId,
        filter,
        search: query.search,
        fields,
        groupBy: query.groupBy,
        includeHiddenFields: Boolean(shareInfo.shareMeta.includeHiddenField),
      },
      { maxGroupPoints: this.thresholdConfig.maxGroupPoints, recordSearchAccessPath, table }
    );
    if (aggregationQuery.isErr()) this.throwDomainError(aggregationQuery.error);
    const result = await queryBus.execute<AggregateTableRecordsQuery, AggregateTableRecordsResult>(
      context,
      aggregationQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return mapAggregationResult(result.value);
  }

  async getGroupPoints(
    shareInfo: IShareViewInfo,
    query: IShareViewGroupPointsRo = {}
  ): Promise<IGroupPointsVo> {
    if (!shareInfo.shareMeta?.includeRecords) return [];
    const viewId = shareInfo.view?.id;
    if (!viewId) return null;
    const groupBy = query.groupBy?.slice(0, 3);
    if (!groupBy?.length) return [];

    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const recordSearchAccessPath =
      this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
        table,
        search: query.search,
      });
    const aggregationQuery = AggregateTableRecordsQuery.create(
      {
        tableId,
        viewId,
        filter,
        search: query.search,
        fields: [{ fieldId: groupBy[0].fieldId, statisticFunc: 'count' }],
        groupBy,
        includeHiddenFields: Boolean(shareInfo.shareMeta.includeHiddenField),
      },
      { maxGroupPoints: this.thresholdConfig.maxGroupPoints, recordSearchAccessPath, table }
    );
    if (aggregationQuery.isErr()) this.throwDomainError(aggregationQuery.error);
    const result = await queryBus.execute<AggregateTableRecordsQuery, AggregateTableRecordsResult>(
      context,
      aggregationQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return presentGroupPointAttachments(
      table,
      mapGroupPointsResult(result.value, new Set(query.collapsedGroupIds)),
      result.value.groupBy.map((group) => group.fieldId.toString()),
      container
    );
  }

  async getCalendarDailyCollection(
    shareInfo: IShareViewInfo,
    query: IShareViewCalendarDailyCollectionRo
  ): Promise<ICalendarDailyCollectionVo> {
    if (!shareInfo.shareMeta?.includeRecords) return { countMap: {}, records: [] };
    const viewId = shareInfo.view?.id;
    if (!viewId) {
      throw new CustomHttpException('Shared view not found', HttpErrorCode.NOT_FOUND);
    }

    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const calendarQuery = GetCalendarDailyCollectionQuery.create(
      {
        tableId,
        viewId,
        startDate: query.startDate,
        endDate: query.endDate,
        startDateFieldId: query.startDateFieldId,
        endDateFieldId: query.endDateFieldId,
        filter,
        search: query.search,
        includeHiddenFields: Boolean(shareInfo.shareMeta.includeHiddenField),
      },
      { table }
    );
    if (calendarQuery.isErr()) this.throwDomainError(calendarQuery.error);
    const result = await queryBus.execute<
      GetCalendarDailyCollectionQuery,
      GetCalendarDailyCollectionResult
    >(context, calendarQuery.value);
    if (result.isErr()) this.throwDomainError(result.error);

    const records = result.value.records.map((record) => {
      const dto = mapTableRecordToDto(record);
      if (dto.isErr()) this.throwDomainError(dto.error);
      return dto.value;
    });
    return {
      countMap: { ...result.value.countMap },
      records: await presentRecordReadAttachments(table, records, FieldKeyType.Id, container),
    };
  }

  async getLinkRecords(
    shareInfo: IShareViewInfo,
    query: IShareViewLinkRecordsRo
  ): Promise<IShareViewLinkRecordsVo> {
    const viewId = shareInfo.view?.id;
    if (!viewId) {
      throw new CustomHttpException('Shared view not found', HttpErrorCode.NOT_FOUND);
    }

    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const planQuery = GetViewLinkRecordsQuery.create({
      tableId,
      viewId,
      fieldId: query.fieldId,
      requestType: query.type,
      includeHiddenFields: Boolean(shareInfo.shareMeta?.includeHiddenField),
      // Never list foreign records linked only from host rows the shared view hides.
      applySourceViewFilter: true,
      includeRecords: Boolean(shareInfo.shareMeta?.includeRecords),
      search: query.search,
      take: query.take ?? 100,
      skip: query.skip ?? 0,
    });
    if (planQuery.isErr()) this.throwDomainError(planQuery.error);

    const planResult = await queryBus.execute<GetViewLinkRecordsQuery, GetViewLinkRecordsResult>(
      context,
      planQuery.value
    );
    if (planResult.isErr()) this.throwDomainError(planResult.error);
    return [...planResult.value.records];
  }

  async getCollaborators(
    shareInfo: IShareViewInfo,
    query: IShareViewCollaboratorsRo,
    canReadAllCollaborators: boolean
  ): Promise<IShareViewCollaboratorsVo> {
    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const collaboratorsQuery = GetViewCollaboratorsQuery.create({
      tableId,
      viewId: shareInfo.view?.id,
      fieldId: query.fieldId,
      includeHiddenFields: Boolean(shareInfo.shareMeta?.includeHiddenField),
      canReadAllCollaborators,
      includeRecords: Boolean(shareInfo.shareMeta?.includeRecords),
      search: query.search,
      take: query.take ?? 50,
      skip: query.skip ?? 0,
    });
    if (collaboratorsQuery.isErr()) this.throwDomainError(collaboratorsQuery.error);
    const result = await queryBus.execute<GetViewCollaboratorsQuery, GetViewCollaboratorsResult>(
      context,
      collaboratorsQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return [...result.value.collaborators];
  }

  async getCopy(
    shareInfo: IShareViewInfo,
    query: IShareViewCopyQuery,
    canCopyAsEditor: boolean
  ): Promise<ICopyVo> {
    const viewId = shareInfo.view?.id;
    if (!viewId) {
      throw new CustomHttpException('Shared view not found', HttpErrorCode.NOT_FOUND);
    }

    const { tableId } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context
    );
    const collapsedGroupIds = await this.resolveCopyCollapsedGroupIds(query);
    const copyQuery = GetViewSelectionCopyQuery.create(
      {
        tableId,
        viewId,
        canCopyAsEditor,
        ranges: query.ranges,
        type: query.type,
        projection: query.projection,
        filter,
        orderBy: query.orderBy,
        groupBy: query.groupBy,
        search: query.search,
        collapsedGroupIds,
      },
      {
        maxCopyCells: this.thresholdConfig.maxCopyCells,
        maxGroupPoints: this.thresholdConfig.maxGroupPoints,
      }
    );
    if (copyQuery.isErr()) this.throwDomainError(copyQuery.error);
    const result = await queryBus.execute<GetViewSelectionCopyQuery, GetViewSelectionCopyResult>(
      context,
      copyQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);

    const header: IFieldVo[] = result.value.fields.map((field) => {
      const fieldDto = mapFieldToDto(field, result.value.primaryFieldId);
      if (fieldDto.isErr()) this.throwDomainError(fieldDto.error);
      return fieldDto.value as IFieldVo;
    });
    const userFields = result.value.fields.filter((field) => field.type().toString() === 'user');
    if (!userFields.length || !result.value.sourceRecords.length) {
      return { content: result.value.content, header };
    }
    const records = await this.recordOpenApiV2Service.hydrateSelectedUserCells(
      tableId,
      container,
      result.value.sourceRecords,
      userFields.map((field) => field.id().toString())
    );
    const rows = records.map((record) =>
      result.value.fields.map((field) => {
        const formatted = field.accept(
          new FieldClipboardValueVisitor(record.fields[field.id().toString()])
        );
        if (formatted.isErr()) this.throwDomainError(formatted.error);
        return formatted.value;
      })
    );
    const rawContent = buildRawCopyContent(records, header, rows);
    return { content: stringifyClipboardRows(rows), header, ...(rawContent ? { rawContent } : {}) };
  }

  private async resolveCopyCollapsedGroupIds(
    query: IShareViewCopyQuery
  ): Promise<ReadonlyArray<string> | undefined> {
    if (!query.queryId) return query.collapsedGroupIds;

    const cache = await this.cacheService.get(`query-params:${query.queryId}`);
    if (!cache) return query.collapsedGroupIds;
    const nestedQueryParams =
      cache.queryParams != null &&
      typeof cache.queryParams === 'object' &&
      !Array.isArray(cache.queryParams)
        ? (cache.queryParams as Record<string, unknown>)
        : undefined;
    const collapsedGroupIds = (nestedQueryParams ?? cache).collapsedGroupIds;
    return Array.isArray(collapsedGroupIds) &&
      collapsedGroupIds.every((groupId): groupId is string => typeof groupId === 'string')
      ? collapsedGroupIds
      : query.collapsedGroupIds;
  }

  async getSearchCount(shareInfo: IShareViewInfo, query: ISearchCountRo): Promise<ISearchCountVo> {
    if (!query.search) {
      throw new CustomHttpException('Search query is required', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.aggregation.searchQueryRequired',
        },
      });
    }

    const [searchValue, searchFieldKeys] = query.search;
    const result = await this.getRowCount(shareInfo, {
      filter: query.filter,
      search: [searchValue, searchFieldKeys ?? '', true],
    });
    return { count: result.rowCount };
  }

  async getSearchCellCount(
    shareInfo: IShareViewInfo,
    query: ISearchCellCountRo,
    projection: string[] | undefined
  ): Promise<ISearchCellCountVo> {
    if (!query.search) {
      throw new CustomHttpException('Search query is required', HttpErrorCode.VALIDATION_ERROR);
    }
    if (!shareInfo.shareMeta?.includeRecords) return { matchedCellCount: 0 };

    const { tableId, view } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const viewId = view?.id;
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const [searchValue, searchFieldKeys] = query.search;
    const finalProjection = this.resolveShareSearchFieldIds(
      table,
      viewId,
      projection,
      query.projection
    );
    const countQuery = CountTableRecordsQuery.create(
      {
        tableId,
        fieldKeyType: FieldKeyType.Id,
        viewId,
        filter,
        search: [searchValue, searchFieldKeys ?? '', true],
        projection: finalProjection,
      },
      {
        countSearchMatches: true,
        searchFieldScope: 'projection',
        searchFieldIds: finalProjection,
        table,
        recordSearchAccessPath: this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
          table,
          search: query.search,
        }),
      }
    );
    if (countQuery.isErr()) this.throwDomainError(countQuery.error);
    const result = await queryBus.execute<CountTableRecordsQuery, CountTableRecordsResult>(
      context,
      countQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return { matchedCellCount: result.value.count };
  }

  async getSearchIndex(
    shareInfo: IShareViewInfo,
    query: ISearchIndexByQueryRo
  ): Promise<ISearchIndexVo> {
    return this.readSearchIndex(shareInfo, query);
  }

  private async readSearchIndex(
    shareInfo: IShareViewInfo,
    query: ISearchIndexByQueryRo,
    recordScope?: RecordByIdsSpec
  ): Promise<ISearchIndexVo> {
    const [searchValue, searchFieldKeys, hideNotMatchRow] = this.validateSearchIndexQuery(query);
    if (!shareInfo.shareMeta?.includeRecords) return null;

    const { tableId, view } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const sort = this.mergeGroupByIntoSort(query.groupBy, query.orderBy);
    const listQuery = ListTableRecordsQuery.create(
      {
        tableId,
        fieldKeyType: FieldKeyType.Id,
        limit: query.take > 0 ? query.take : MAX_RECORDS_LIMIT,
        offset: query.skip ?? 0,
        includeTotal: false,
        search: [searchValue, searchFieldKeys ?? '', true],
        viewId: view?.id,
        filter,
        sort,
        groupBy: query.groupBy?.map((item) => item.fieldId),
        projection: query.projection,
        filterLinkCellSelected: query.filterLinkCellSelected,
        filterLinkCellCandidate: query.filterLinkCellCandidate,
        selectedRecordIds: query.selectedRecordIds,
      },
      {
        queryScope: recordScope ? { recordSpec: recordScope } : undefined,
        includeSearchFieldMatches: true,
        searchIndexMode: hideNotMatchRow ? 'matched' : 'view',
        table,
        recordSearchAccessPath: this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
          table,
          search: query.search,
        }),
      }
    );
    if (listQuery.isErr()) this.throwDomainError(listQuery.error);
    const result = await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(
      context,
      listQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return this.mapSearchIndexResult(result.value.searchMatches);
  }

  async getSearchMatches(
    shareInfo: IShareViewInfo,
    query: ISearchMatchesRo,
    projection: string[] | undefined
  ): Promise<ISearchMatchesVo> {
    if (query.refreshProbe) {
      const { refreshProbe, ...search } = query;
      return checkSearchRefresh(this.cacheService, shareInfo.tableId, refreshProbe, async (ids) => {
        const scopedIds = ids.map((id) => {
          const parsed = RecordId.forLookup(id);
          if (parsed.isErr()) this.throwDomainError(parsed.error);
          return parsed.value;
        });
        const recordScope = RecordByIdsSpec.create(scopedIds);
        const bounded = { ...search, skip: 0, take: ids.length };
        if (search.search?.[2]) {
          if (projection && !projection.length) return [];
          const [term, selected] = search.search;
          const allowed = projection && new Set(projection);
          const fields = selected
            ? selected.split(',').filter((id) => !allowed || allowed.has(id))
            : projection;
          if (fields && !fields.length) return [];
          return this.readSearchIndex(
            shareInfo,
            {
              ...bounded,
              search: [term, fields?.join(',') ?? '', true],
            },
            recordScope
          );
        }
        return (await this.readSearchMatches(shareInfo, bounded, projection, recordScope)).matches;
      });
    }
    return this.readSearchMatches(shareInfo, query, projection);
  }

  private async readSearchMatches(
    shareInfo: IShareViewInfo,
    query: ISearchMatchesRo,
    projection: string[] | undefined,
    recordScope?: RecordByIdsSpec
  ): Promise<ISearchMatchesVo> {
    if (query.search?.[2] === true) {
      throw new CustomHttpException(
        'Search matches scan only supports show-all search mode',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    const [searchValue, searchFieldKeys] = this.validateSearchIndexQuery(query);
    if (!shareInfo.shareMeta?.includeRecords) {
      return { matches: [], scannedRecordCount: 0, nextSkip: null, hasMore: false };
    }

    const { tableId, view } = shareInfo;
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);
    const viewId = view?.id;
    const filter = await this.normalizeFilter(
      tableId,
      query.filter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );
    const finalProjection = this.resolveShareSearchFieldIds(
      table,
      viewId,
      projection,
      query.projection
    );
    const sort = [...(query.groupBy ?? []), ...(query.orderBy ?? [])].map((item) => ({
      fieldId: item.fieldId,
      order: item.order,
    }));
    const listQuery = ListTableRecordsQuery.create(
      {
        tableId,
        fieldKeyType: FieldKeyType.Id,
        limit: query.take > 0 ? query.take : MAX_RECORDS_LIMIT,
        offset: query.skip ?? 0,
        includeTotal: false,
        search: [searchValue, searchFieldKeys ?? '', true],
        viewId,
        filter,
        sort: sort.length ? sort : undefined,
        groupBy: query.groupBy?.map((item) => item.fieldId),
        projection: finalProjection,
        filterLinkCellSelected: query.filterLinkCellSelected,
        filterLinkCellCandidate: query.filterLinkCellCandidate,
        selectedRecordIds: query.selectedRecordIds,
      },
      {
        queryScope: recordScope ? { recordSpec: recordScope } : undefined,
        includeSearchFieldMatches: true,
        searchIndexMode: 'view',
        searchFieldScope: 'projection',
        applySearchRowFilter: true,
        searchFieldIds: finalProjection,
        table,
        recordSearchAccessPath: this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
          table,
          search: query.search,
        }),
      }
    );
    if (listQuery.isErr()) this.throwDomainError(listQuery.error);
    const result = await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(
      context,
      listQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    const matches = (result.value.searchMatches ?? []).map((match) => ({
      index: match.index,
      fieldId: match.fieldId.toString(),
      recordId: match.recordId.toString(),
    }));
    const scannedRecordCount = result.value.records.length;
    const hasMore = result.value.hasMore === true;
    return {
      matches,
      scannedRecordCount,
      hasMore,
      nextSkip: hasMore ? (query.skip ?? 0) + scannedRecordCount : null,
    };
  }

  private resolveShareSearchFieldIds(
    table: Table,
    viewId: string | undefined,
    allowedFieldIds: ReadonlyArray<string> | undefined,
    requestedFieldIds: ReadonlyArray<string> | undefined
  ): string[] {
    let orderedFieldIds = table.fieldIds();
    if (viewId) {
      const ordered = table.getOrderedVisibleFieldIds(viewId, {
        // `undefined` means the share explicitly exposes hidden fields.
        includeHiddenFields: allowedFieldIds === undefined,
      });
      if (ordered.isErr()) this.throwDomainError(ordered.error);
      orderedFieldIds = ordered.value;
    }

    const allowed = allowedFieldIds ? new Set(allowedFieldIds) : undefined;
    const requested = requestedFieldIds ? new Set(requestedFieldIds) : undefined;
    return orderedFieldIds
      .map((fieldId) => fieldId.toString())
      .filter(
        (fieldId) =>
          (allowed === undefined || allowed.has(fieldId)) &&
          (requested === undefined || requested.has(fieldId))
      );
  }

  private validateSearchIndexQuery(query: ISearchIndexByQueryRo) {
    if (query.take > 1000) {
      throw new CustomHttpException(
        'The maximum search index result is 1000',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.aggregation.maxSearchIndexResult',
          },
        }
      );
    }
    if (!query.search) {
      throw new CustomHttpException('Search query is required', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.aggregation.searchQueryRequired',
        },
      });
    }
    return query.search;
  }

  /**
   * Group order stays authoritative, but explicit sort metadata must survive
   * deduplication so core can reject unsupported grouped collations.
   */
  private mergeGroupByIntoSort(
    groupBy: ISearchIndexByQueryRo['groupBy'],
    orderBy: ISearchIndexByQueryRo['orderBy']
  ): ISearchIndexByQueryRo['orderBy'] {
    const merged: NonNullable<ISearchIndexByQueryRo['orderBy']> = [
      ...(groupBy ?? []),
      ...(orderBy ?? []),
    ];
    if (!merged.length) return undefined;

    const deduplicated: NonNullable<ISearchIndexByQueryRo['orderBy']> = [];
    const indexesByFieldId = new Map<string, number>();
    for (const item of merged) {
      const existingIndex = indexesByFieldId.get(item.fieldId);
      if (existingIndex === undefined) {
        indexesByFieldId.set(item.fieldId, deduplicated.length);
        deduplicated.push(item);
        continue;
      }

      if (item.collation !== undefined && deduplicated[existingIndex]?.collation === undefined) {
        deduplicated[existingIndex] = {
          ...deduplicated[existingIndex]!,
          collation: item.collation,
        };
      }
    }

    return deduplicated;
  }

  private mapSearchIndexResult(matches: ListTableRecordsResult['searchMatches']): ISearchIndexVo {
    if (!matches?.length) return null;
    return matches.map((match) => ({
      index: match.index,
      fieldId: match.fieldId.toString(),
      recordId: match.recordId.toString(),
    }));
  }

  async getRowCount(
    shareInfo: IShareViewInfo,
    query: IShareViewRowCountRo = {}
  ): Promise<IRowCountVo> {
    const { tableId, view, linkOptions, shareMeta } = shareInfo;
    if (!shareMeta?.includeRecords) {
      return { rowCount: 0 };
    }

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const table = await this.loadTable(tableId, container, context);

    const isLinkSelectionQuery = Boolean(linkOptions) && isLinkRecordSelectionQuery(query);
    const viewId = isLinkSelectionQuery ? view?.id : (linkOptions?.filterByViewId ?? view?.id);
    const targetFilter = shareInfo.targetAccess?.rowFilter;
    const rawFilter = isLinkSelectionQuery
      ? targetFilter
      : mergeFilter(mergeLinkShareFilter(linkOptions?.filter, query.filter), targetFilter);
    const filter = await this.normalizeFilter(
      tableId,
      rawFilter,
      context.actorId.toString(),
      queryBus,
      context,
      table
    );

    const recordSearchAccessPath =
      this.tableQuerySearchVectorRuntimeService?.resolveForRecordSearch({
        table,
        search: query.search,
      });
    const countQuery = CountTableRecordsQuery.create(
      {
        tableId,
        fieldKeyType: FieldKeyType.Id,
        ...(viewId ? { viewId } : {}),
        ...(isLinkSelectionQuery ? { ignoreViewQuery: true } : {}),
        ...(filter ? { filter } : {}),
        ...(query.search ? { search: query.search } : {}),
        ...(query.filterLinkCellSelected
          ? { filterLinkCellSelected: query.filterLinkCellSelected }
          : {}),
        ...(query.filterLinkCellCandidate
          ? { filterLinkCellCandidate: query.filterLinkCellCandidate }
          : {}),
        ...(query.selectedRecordIds?.length ? { selectedRecordIds: query.selectedRecordIds } : {}),
      },
      { recordSearchAccessPath, table }
    );
    if (countQuery.isErr()) this.throwDomainError(countQuery.error);
    const result = await queryBus.execute<CountTableRecordsQuery, CountTableRecordsResult>(
      context,
      countQuery.value
    );
    if (result.isErr()) this.throwDomainError(result.error);
    return { rowCount: result.value.count };
  }

  private async loadTable(
    tableId: string,
    container: DependencyContainer,
    context: Parameters<IQueryBus['execute']>[0]
  ): Promise<Table> {
    const id = TableId.create(tableId);
    if (id.isErr()) this.throwDomainError(id.error);
    const repository = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const result = await repository.findOne(context, TableByIdSpec.create(id.value));
    if (result.isErr()) this.throwDomainError(result.error);
    return result.value;
  }

  private async normalizeFilter(
    tableId: string,
    rawFilter: unknown,
    actorId: string,
    queryBus: IQueryBus,
    context: Parameters<IQueryBus['execute']>[0],
    table?: Table
  ) {
    return normalizeLegacyFilterViaQueryBus(tableId, rawFilter, actorId, queryBus, context, table);
  }

  private throwDomainError(error: Parameters<typeof mapDomainErrorToHttpError>[0]): never {
    this.throwV2Error(mapDomainErrorToHttpError(error), mapDomainErrorToHttpStatus(error));
  }

  private throwV2Error(
    error: {
      code: string;
      message: string;
      tags?: ReadonlyArray<string>;
      details?: Readonly<Record<string, unknown>>;
    },
    status: number
  ): never {
    throw new CustomHttpException(error.message, getDefaultCodeByStatus(status), {
      domainCode: error.code,
      domainTags: error.tags,
      details: error.details,
    });
  }
}
