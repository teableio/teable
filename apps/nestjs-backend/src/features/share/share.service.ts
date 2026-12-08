/* eslint-disable sonarjs/no-duplicate-string */
import { Injectable } from '@nestjs/common';
import type { IFieldVo, IFilter, IGroup, ISortItem, IViewVo } from '@teable/core';
import { FieldKeyType, HttpErrorCode, ViewType, isAnonymous, mergeFilter } from '@teable/core';
import type {
  IShareViewCalendarDailyCollectionRo,
  ShareViewFormSubmitRo,
  ShareViewGetVo,
  IShareViewRowCountRo,
  IShareViewAggregationsRo,
  IShareViewRecordsRo,
  IShareViewCopyQuery,
  IShareViewGroupPointsRo,
  IAggregationVo,
  IGroupPointsVo,
  IRowCountVo,
  IShareViewLinkRecordsRo,
  IShareViewLinkRecordsVo,
  IRecordsVo,
  IShareViewCollaboratorsRo,
  IShareViewCollaboratorsVo,
  IShareViewSearchCountRo,
  IShareViewSearchIndexRo,
  IShareViewSearchCellCountRo,
  IShareViewSearchMatchesRo,
} from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { convertViewVoAttachmentUrl } from '../../utils/convert-view-vo-attachment-url';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import { ViewOpenApiV2Service } from '../view/open-api/view-open-api-v2.service';
import type { IShareViewInfo } from './share-auth.service';
import { isLinkRecordSelectionQuery, mergeLinkShareFilter } from './share-link-query.util';
import {
  ShareSocketService,
  resolveScopedShareSearch,
  scopeSearchToVisibleFields,
  type IShareQueryFieldRefs,
} from './share-socket.service';
import { SharedViewRecordQueryV2Service } from './shared-view-record-query-v2.service';

export interface IJwtShareInfo {
  shareId: string;
  // sha256 over shareId + password (see hashSharePassword); never the password.
  pwHash: string;
}

// The share GET is the only share endpoint that echoes shareMeta to the visitor.
// The password must never be part of it (GHSA-w677-p6hx-85vw): the guard already
// answers 401 while it is missing, so the client has no use for the value.
const omitSharePassword = <T extends { password?: unknown }>(
  meta: T | undefined
): Omit<T, 'password'> | undefined => {
  if (!meta) return meta;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { password, ...rest } = meta;
  return rest;
};

const resolveShareRecordProjection = (
  fields: IFieldVo[],
  requestedProjection: string[] | undefined,
  keepPrimary: boolean
): string[] => {
  const allFieldIds = fields.map((field) => field.id);
  if (!requestedProjection?.length) return allFieldIds;

  const requestedFieldIds = new Set(requestedProjection);
  const requestedFields = fields.filter((field) => requestedFieldIds.has(field.id));

  // An empty projection means "all fields" downstream, so preserve the bounded
  // share scope when the client requested only hidden or otherwise unreadable fields.
  if (!requestedFields.length) return allFieldIds;
  if (!keepPrimary) return requestedFields.map((field) => field.id);

  return fields
    .filter((field) => field.isPrimary || requestedFieldIds.has(field.id))
    .map((field) => field.id);
};

const withScopedShareSearch = <T extends { search?: IShareQueryFieldRefs['search'] }>(
  query: T,
  visibleFieldIds: string[] | undefined
): T => {
  if (query.search === undefined) return query;
  const search = (scopeSearchToVisibleFields(query.search, visibleFieldIds) ??
    query.search) as T['search'];
  return {
    ...query,
    search,
  };
};

@Injectable()
export class ShareService {
  constructor(
    private readonly fieldOpenApiV2Service: FieldOpenApiV2Service,
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    private readonly shareSocketService: ShareSocketService,
    private readonly viewOpenApiV2Service: ViewOpenApiV2Service,
    private readonly sharedViewRecordQueryV2Service: SharedViewRecordQueryV2Service,
    private readonly cls: ClsService<IClsStore>
  ) {}

  private isShareEditor(shareInfo: IShareViewInfo) {
    const userId = this.cls.get('user.id');
    return Boolean(shareInfo.shareMeta?.allowEdit && userId && !isAnonymous(userId));
  }

  private toPublicShareView(view: IViewVo): IViewVo {
    return convertViewVoAttachmentUrl({
      ...view,
      shareMeta: omitSharePassword(view.shareMeta),
    });
  }

  /**
   * Link picker reads are marked as share-view context, so the normal matrix
   * gates do not run. Carry the target policy resolved by ShareAuthService
   * into the share query instead: drop fields the caller cannot read and
   * retain the target row filter.
   */
  private withoutHiddenTargetFields<T extends { id: string }>(
    shareInfo: IShareViewInfo,
    fields: T[]
  ): T[] {
    const hiddenFieldIds = shareInfo.targetAccess?.hiddenFieldIds;
    if (!hiddenFieldIds?.length) return fields;
    const hidden = new Set(hiddenFieldIds);
    return fields.filter((field) => !hidden.has(field.id));
  }

  private withTargetRowFilter(
    shareInfo: IShareViewInfo,
    filter: IFilter | undefined
  ): IFilter | undefined {
    const rowFilter = shareInfo.targetAccess?.rowFilter;
    return rowFilter ? mergeFilter(filter, rowFilter) : filter;
  }

  private async resolveTargetViewQuery(
    shareInfo: IShareViewInfo,
    viewId: string | undefined,
    baseFilter: IFilter | undefined,
    visibleFieldIds?: string[]
  ): Promise<{
    filter: IFilter | undefined;
    orderBy?: ISortItem[];
    groupBy?: IGroup;
    ignoreViewQuery?: true;
  }> {
    const hiddenFieldIds = shareInfo.targetAccess?.hiddenFieldIds;
    if (!viewId || !hiddenFieldIds?.length) return { filter: baseFilter };
    const targetView = await this.viewOpenApiV2Service.getView(shareInfo.tableId, viewId);
    const hidden = new Set(hiddenFieldIds);
    const visible = visibleFieldIds ? new Set(visibleFieldIds) : undefined;
    const isAllowed = (fieldId: string) => !visible || visible.has(fieldId);
    const manualSort = Boolean(targetView.sort?.manualSort);
    const viewSort = manualSort ? [] : (targetView.sort?.sortObjs ?? []);
    const viewGroup = targetView.group ?? [];
    // Replaying always drops the view id: a cleared manual sort can still leave
    // its row-order ranking as a tie-breaker, which must not leak hidden fields.
    // Keep the owner's saved view filter, but replay it without sort/group keys
    // that the caller cannot read; the native query would otherwise evaluate them.
    return {
      filter: mergeFilter(baseFilter, targetView.filter),
      orderBy: viewSort.length
        ? viewSort.filter((item) => !hidden.has(item.fieldId) && isAllowed(item.fieldId))
        : undefined,
      groupBy: viewGroup.filter((item) => !hidden.has(item.fieldId) && isAllowed(item.fieldId)),
      ignoreViewQuery: true,
    };
  }

  private getRecordsWithViewScope(
    tableId: string,
    recordQuery: Parameters<RecordOpenApiV2Service['getRecords']>[1],
    ignoreViewQuery?: boolean
  ) {
    return ignoreViewQuery
      ? this.recordOpenApiV2Service.getRecords(tableId, recordQuery, {
          filterSource: 'savedView',
        })
      : this.recordOpenApiV2Service.getRecords(tableId, recordQuery);
  }

  private async getInitialShareViewRecords(
    shareInfo: IShareViewInfo,
    viewId: string | undefined,
    filteredFields: IFieldVo[]
  ): Promise<Pick<IRecordsVo, 'records' | 'extra'>> {
    const { tableId, view, linkOptions, shareMeta } = shareInfo;
    if (!shareMeta?.includeRecords || !filteredFields.length) {
      return { records: [] };
    }
    const visibleFieldIds = filteredFields.map((field) => field.id);
    const viewQuery = await this.resolveTargetViewQuery(
      shareInfo,
      viewId,
      linkOptions?.filter,
      visibleFieldIds
    );
    const recordQuery = {
      viewId: viewQuery.ignoreViewQuery ? undefined : viewId,
      skip: 0,
      take: 50,
      filter: this.withTargetRowFilter(shareInfo, viewQuery.filter),
      ...(viewQuery.orderBy ? { orderBy: viewQuery.orderBy } : {}),
      groupBy: viewQuery.groupBy ?? view?.group,
      ...(viewQuery.ignoreViewQuery ? { ignoreViewQuery: true } : {}),
      fieldKeyType: FieldKeyType.Id,
      projection: visibleFieldIds,
    };
    const recordsData = await this.getRecordsWithViewScope(
      tableId,
      recordQuery,
      viewQuery.ignoreViewQuery
    );
    return { records: recordsData.records, extra: recordsData.extra };
  }

  private async getSharePluginExtra(
    tableId: string,
    viewId: string | undefined,
    viewType: ViewType | undefined
  ): Promise<ShareViewGetVo['extra']> {
    if (viewType !== ViewType.Plugin || !viewId) {
      return undefined;
    }
    const pluginInstall = await this.viewOpenApiV2Service.getPluginInstall(tableId, viewId);
    return {
      plugin: {
        pluginId: pluginInstall.pluginId,
        pluginInstallId: pluginInstall.pluginInstallId,
        name: pluginInstall.name,
        storage: pluginInstall.storage,
        url: pluginInstall.url,
      },
    };
  }

  async getShareView(shareInfo: IShareViewInfo): Promise<ShareViewGetVo> {
    const { shareId, tableId, view, linkOptions, shareMeta } = shareInfo;
    const viewId = linkOptions?.filterByViewId ?? view?.id;
    const filteredFields = this.withoutHiddenTargetFields(
      shareInfo,
      await this.getShareVisibleFields(shareInfo)
    );
    const { records, extra: recordsExtra } = await this.getInitialShareViewRecords(
      shareInfo,
      viewId,
      filteredFields
    );
    const pluginExtra = await this.getSharePluginExtra(tableId, viewId, view?.type);
    const extra = pluginExtra ? { ...recordsExtra, ...pluginExtra } : recordsExtra;

    return {
      shareMeta: omitSharePassword(shareMeta),
      shareId,
      tableId,
      viewId,
      view: view ? this.toPublicShareView(view) : undefined,
      fields: filteredFields,
      records,
      extra,
    };
  }

  /**
   * Bound a client-supplied share query to the fields the share exposes (see
   * ShareSocketService.assertQueryFieldsVisible). Every share read path must
   * call this before the query reaches the native record query:
   * the share context carries no authority matrix, so this is the only guard
   * against filter/group/sort/search on hidden columns. Returns the visible
   * field ids, or undefined when the share includes hidden fields.
   */
  async assertShareQueryFieldsVisible(
    shareInfo: IShareViewInfo,
    query: IShareQueryFieldRefs | undefined
  ): Promise<string[] | undefined> {
    return this.shareSocketService.assertQueryFieldsVisible(shareInfo, query);
  }

  async getViewAggregations(
    shareInfo: IShareViewInfo,
    query: IShareViewAggregationsRo = {}
  ): Promise<IAggregationVo> {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query.search && visibleFieldIds && !visibleFieldIds.length) {
      return { aggregations: [] };
    }
    return this.sharedViewRecordQueryV2Service.getAggregations(
      shareInfo,
      withScopedShareSearch(query, visibleFieldIds)
    );
  }

  async getViewRowCount(
    shareInfo: IShareViewInfo,
    query?: IShareViewRowCountRo
  ): Promise<IRowCountVo> {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query?.search && visibleFieldIds && !visibleFieldIds.length) {
      return { rowCount: 0 };
    }
    const scopedQuery = query
      ? await this.shareSocketService.scopeLinkShareSelection(shareInfo, query)
      : query;
    if (query && !scopedQuery) {
      return { rowCount: 0 };
    }
    return this.sharedViewRecordQueryV2Service.getRowCount(
      shareInfo,
      scopedQuery ? withScopedShareSearch(scopedQuery, visibleFieldIds) : scopedQuery
    );
  }

  private buildViewRecordsQuery(
    shareInfo: IShareViewInfo,
    query: IShareViewRecordsRo,
    selectedViewId: string | undefined,
    isLinkSelectionQuery: boolean,
    viewQuery: Awaited<ReturnType<ShareService['resolveTargetViewQuery']>>,
    projection: string[],
    search: IShareViewRecordsRo['search']
  ): Parameters<RecordOpenApiV2Service['getRecords']>[1] {
    return {
      viewId: viewQuery.ignoreViewQuery ? undefined : selectedViewId,
      ignoreViewQuery: isLinkSelectionQuery || viewQuery.ignoreViewQuery || undefined,
      skip: query.skip ?? 0,
      take: query.take ?? 100,
      filter: this.withTargetRowFilter(shareInfo, viewQuery.filter),
      orderBy: query.orderBy?.length ? query.orderBy : viewQuery.orderBy,
      groupBy: query.groupBy?.length ? query.groupBy : (viewQuery.groupBy ?? shareInfo.view?.group),
      fieldKeyType: FieldKeyType.Id,
      projection,
      search,
      filterLinkCellCandidate: query.filterLinkCellCandidate,
      filterLinkCellSelected: query.filterLinkCellSelected,
      selectedRecordIds: query.selectedRecordIds,
    };
  }

  async getViewRecords(
    shareInfo: IShareViewInfo,
    requestQuery: IShareViewRecordsRo = {}
  ): Promise<IRecordsVo> {
    const { tableId, view, linkOptions, shareMeta } = shareInfo;

    if (!shareMeta?.includeRecords) {
      return { records: [] };
    }

    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, requestQuery);
    if (requestQuery.search && visibleFieldIds && !visibleFieldIds.length) {
      return { records: [] };
    }
    const query = await this.shareSocketService.scopeLinkShareSelection(shareInfo, requestQuery);
    if (!query) {
      return { records: [] };
    }
    const viewId = linkOptions?.filterByViewId ?? view?.id;
    const shareVisibleFields = this.withoutHiddenTargetFields(
      shareInfo,
      await this.getShareVisibleFields(shareInfo)
    );
    const projection = resolveShareRecordProjection(
      shareVisibleFields,
      query.projection,
      Boolean(linkOptions)
    );
    // An empty projection reads as "every field" downstream.
    if (!projection.length) {
      return { records: [] };
    }
    const isLinkSelectionQuery = Boolean(linkOptions) && isLinkRecordSelectionQuery(query);
    const selectedViewId = isLinkSelectionQuery ? view?.id : viewId;
    const viewQuery = await this.resolveTargetViewQuery(
      shareInfo,
      selectedViewId,
      isLinkSelectionQuery ? undefined : mergeLinkShareFilter(linkOptions?.filter, query.filter),
      shareVisibleFields.map((field) => field.id)
    );
    const search = resolveScopedShareSearch(
      query.search,
      visibleFieldIds ? shareVisibleFields : undefined
    );
    const recordQuery = this.buildViewRecordsQuery(
      shareInfo,
      query,
      selectedViewId,
      isLinkSelectionQuery,
      viewQuery,
      projection,
      search
    );

    return this.getRecordsWithViewScope(tableId, recordQuery, viewQuery.ignoreViewQuery);
  }

  async formSubmit(shareInfo: IShareViewInfo, shareViewFormSubmitRo: ShareViewFormSubmitRo) {
    const { tableId, view } = shareInfo;
    const { fields, typecast } = shareViewFormSubmitRo;
    if (!view) {
      throw new CustomHttpException('view is required', HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.share.viewRequired',
        },
      });
    }
    if (view.type !== ViewType.Form) {
      throw new CustomHttpException('not allowed to submit', HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.share.notAllowedToSubmit',
        },
      });
    }

    const formSubmitRo = { viewId: view.id, fields, typecast };
    const includeHiddenField = Boolean(view.shareMeta?.includeHiddenField);

    return this.recordOpenApiV2Service.formSubmit(
      tableId,
      formSubmitRo,
      includeHiddenField ? { shareId: shareInfo.shareId } : undefined
    );
  }

  async copy(shareInfo: IShareViewInfo, shareViewCopyRo: IShareViewCopyQuery) {
    if (!shareInfo.shareMeta?.allowCopy && !this.isShareEditor(shareInfo)) {
      throw new CustomHttpException('not allowed to copy', HttpErrorCode.RESTRICTED_RESOURCE, {
        localization: {
          i18nKey: 'httpErrors.share.notAllowedToCopy',
        },
      });
    }
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, shareViewCopyRo);
    if (shareViewCopyRo.search && visibleFieldIds && !visibleFieldIds.length) {
      return { content: '', header: [] };
    }
    return this.sharedViewRecordQueryV2Service.getCopy(
      shareInfo,
      withScopedShareSearch(shareViewCopyRo, visibleFieldIds),
      this.isShareEditor(shareInfo)
    );
  }

  private async getShareVisibleFields(shareInfo: IShareViewInfo): Promise<IFieldVo[]> {
    const { tableId, view, linkOptions, shareMeta } = shareInfo;
    const { filterByViewId, visibleFieldIds } = linkOptions ?? {};
    const viewId = filterByViewId ?? view?.id;
    const fields = await this.fieldOpenApiV2Service.getFields(tableId, {
      viewId,
      filterHidden: Boolean(filterByViewId) || !shareMeta?.includeHiddenField,
    });
    return visibleFieldIds?.length
      ? fields.filter((field) => visibleFieldIds.includes(field.id) || field.isPrimary)
      : fields;
  }

  async getViewLinkRecords(
    shareInfo: IShareViewInfo,
    query: IShareViewLinkRecordsRo
  ): Promise<IShareViewLinkRecordsVo> {
    return this.sharedViewRecordQueryV2Service.getLinkRecords(shareInfo, query);
  }

  async getViewGroupPoints(
    shareInfo: IShareViewInfo,
    query: IShareViewGroupPointsRo = {}
  ): Promise<IGroupPointsVo> {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query.search && visibleFieldIds && !visibleFieldIds.length) {
      return [];
    }
    return this.sharedViewRecordQueryV2Service.getGroupPoints(
      shareInfo,
      withScopedShareSearch(query, visibleFieldIds)
    );
  }

  async getViewCollaborators(
    shareInfo: IShareViewInfo,
    query: IShareViewCollaboratorsRo
  ): Promise<IShareViewCollaboratorsVo> {
    const collaborators = await this.sharedViewRecordQueryV2Service.getCollaborators(
      shareInfo,
      query,
      this.isShareEditor(shareInfo)
    );
    return collaborators.map((collaborator) => ({
      ...collaborator,
      avatar: collaborator.avatar
        ? getPublicFullStorageUrl(collaborator.avatar)
        : collaborator.avatar,
    }));
  }

  async getShareSearchCount(shareInfo: IShareViewInfo, query: IShareViewSearchCountRo) {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query.search && visibleFieldIds && !visibleFieldIds.length) {
      return { count: 0 };
    }
    return this.sharedViewRecordQueryV2Service.getSearchCount(
      shareInfo,
      withScopedShareSearch(query, visibleFieldIds)
    );
  }

  async getShareSearchIndex(shareInfo: IShareViewInfo, query: IShareViewSearchIndexRo) {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query.search && visibleFieldIds && !visibleFieldIds.length) {
      return null;
    }
    return this.sharedViewRecordQueryV2Service.getSearchIndex(
      shareInfo,
      withScopedShareSearch(query, visibleFieldIds)
    );
  }

  async getShareSearchCellCount(shareInfo: IShareViewInfo, query: IShareViewSearchCellCountRo) {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    return this.sharedViewRecordQueryV2Service.getSearchCellCount(
      shareInfo,
      query,
      visibleFieldIds
    );
  }

  async getShareSearchMatches(shareInfo: IShareViewInfo, query: IShareViewSearchMatchesRo) {
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    return this.sharedViewRecordQueryV2Service.getSearchMatches(shareInfo, query, visibleFieldIds);
  }

  async getViewCalendarDailyCollection(
    shareInfo: IShareViewInfo,
    query: IShareViewCalendarDailyCollectionRo
  ) {
    if (!shareInfo.shareMeta?.includeRecords) return { countMap: {}, records: [] };
    const visibleFieldIds = await this.assertShareQueryFieldsVisible(shareInfo, query);
    if (query.search && visibleFieldIds && !visibleFieldIds.length) {
      return { countMap: {}, records: [] };
    }
    return this.sharedViewRecordQueryV2Service.getCalendarDailyCollection(
      shareInfo,
      withScopedShareSearch(query, visibleFieldIds)
    );
  }

  async buttonClick(shareInfo: IShareViewInfo, recordId: string, fieldId: string) {
    const viewId = shareInfo.view?.id;
    if (!viewId) {
      throw new CustomHttpException('Shared view not found', HttpErrorCode.NOT_FOUND);
    }
    const legacyFilterEnforced = !this.cls.get('useV2');
    if (legacyFilterEnforced) {
      // Legacy routing keeps the field-aware snapshot checks; the v2 command's
      // sanitizer can drop or narrow a legacy view condition.
      await this.shareSocketService.validFieldSnapshotPermission(shareInfo, [fieldId]);
      await this.shareSocketService.validRecordSnapshotPermission(shareInfo, [recordId]);
    }
    return this.recordOpenApiV2Service.buttonClick(shareInfo.tableId, recordId, fieldId, {
      viewId,
      includeHiddenFields: Boolean(shareInfo.shareMeta?.includeHiddenField),
      includeRecords: Boolean(shareInfo.shareMeta?.includeRecords),
      viewFilterEnforced: legacyFilterEnforced,
    });
  }
}
