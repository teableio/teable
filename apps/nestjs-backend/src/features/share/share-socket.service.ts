import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { HttpErrorCode, isFieldReferenceValue, mergeFilter } from '@teable/core';
import type {
  IFieldVo,
  IFilter,
  IFilterItem,
  IGroup,
  ISortItem,
  IGetFieldsQuery,
} from '@teable/core';
import type { IGetRecordsRo, IShareViewRecordsRo } from '@teable/openapi';
import { isSearchAccelerationRequiredError } from '@teable/openapi';
import { difference, isEqual } from 'lodash';
import { CustomHttpException } from '../../custom.exception';
import { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import { SearchAdmissionService } from '../search-admission/search-admission.service';
import { ViewOpenApiV2Service } from '../view/open-api/view-open-api-v2.service';
import { omitSharePassword } from '../view/view-share-config';
import type { IShareViewInfo } from './share-auth.service';
import { isLinkRecordSelectionQuery, mergeLinkShareFilter } from './share-link-query.util';

// The client-supplied parts of a share read that can name fields.
type IShareSearch = NonNullable<IGetRecordsRo['search']>;

// The parts of a share read that pick already-linked or explicitly chosen records.
export type ILinkSelectionQuery = Pick<
  IShareViewRecordsRo,
  'filterLinkCellSelected' | 'filterLinkCellCandidate' | 'selectedRecordIds'
>;

export interface IShareQueryFieldRefs {
  filter?: IFilter | null;
  groupBy?: IGroup | null;
  orderBy?: ISortItem[] | null;
  search?: IShareSearch;
  filterLinkCellSelected?: ILinkSelectionQuery['filterLinkCellSelected'];
  filterLinkCellCandidate?: ILinkSelectionQuery['filterLinkCellCandidate'];
}

// Bound field-less searches (search[1] empty/omitted) to share-visible columns so
// view shares and link shares with restricted visibleFieldIds cannot probe hidden fields.
export const scopeSearchToVisibleFields = (
  search: IShareSearch | undefined,
  visibleFieldIds: string[] | undefined
): IShareSearch | undefined => {
  if (!search || search[1] || !visibleFieldIds) return search;
  if (!visibleFieldIds.length) return undefined;
  const fieldKeys = visibleFieldIds.join(',');
  return search[2] === undefined ? [search[0], fieldKeys] : [search[0], fieldKeys, search[2]];
};

const resolveExplicitSearchFieldIds = (
  fieldKey: string,
  visibleFields: ReadonlyArray<Pick<IFieldVo, 'id' | 'name'>>
): string => {
  const idSet = new Set(visibleFields.map((field) => field.id));
  const idByName = new Map(visibleFields.map((field) => [field.name, field.id]));
  const seen = new Set<string>();
  const mapped: string[] = [];

  for (const rawKey of fieldKey.split(',')) {
    const key = rawKey.trim();
    if (!key) continue;
    const canonicalId = idSet.has(key) ? key : (idByName.get(key) ?? key);
    if (seen.has(canonicalId)) continue;
    seen.add(canonicalId);
    mapped.push(canonicalId);
  }

  return (mapped.length ? mapped : visibleFields.map((field) => field.id)).join(',');
};

// Preserve explicit visible column IDs/names (canonicalized to field IDs) while
// expanding field-less searches across all share-visible columns.
export const resolveScopedShareSearch = (
  search: IShareSearch | undefined,
  visibleFields: ReadonlyArray<Pick<IFieldVo, 'id' | 'name'>> | undefined
): IShareSearch | undefined => {
  if (!search) return undefined;
  if (!visibleFields) return search;
  if (!visibleFields.length) return undefined;

  const resolvedKeys = search[1]
    ? resolveExplicitSearchFieldIds(search[1], visibleFields)
    : visibleFields.map((field) => field.id).join(',');
  return search[2] === undefined ? [search[0], resolvedKeys] : [search[0], resolvedKeys, search[2]];
};

const collectFilterItems = (filter: IFilter | null | undefined): IFilterItem[] => {
  if (!filter) return [];
  const items: IFilterItem[] = [];
  const traverse = (node: IFilter | IFilterItem) => {
    if (node && 'fieldId' in node) {
      items.push(node);
    } else if (node && 'filterSet' in node) {
      node.filterSet.forEach((child) => traverse(child));
    }
  };
  traverse(filter);
  return items;
};

const filterItemFieldIds = (item: IFilterItem): string[] => {
  const fieldIds = [item.fieldId];
  const { value } = item;
  if (isFieldReferenceValue(value)) {
    fieldIds.push(value.fieldId);
  } else if (Array.isArray(value)) {
    value.forEach((entry) => {
      if (isFieldReferenceValue(entry)) fieldIds.push(entry.fieldId);
    });
  }
  return fieldIds;
};

const linkFilterFieldId = (
  linkFilter: NonNullable<ILinkSelectionQuery['filterLinkCellSelected']>
): string => (Array.isArray(linkFilter) ? linkFilter[0] : linkFilter);

const linkFilterFieldIds = (query: IShareQueryFieldRefs | undefined): string[] =>
  [query?.filterLinkCellSelected, query?.filterLinkCellCandidate].flatMap((linkFilter) =>
    linkFilter ? [linkFilterFieldId(linkFilter)] : []
  );

@Injectable()
export class ShareSocketService {
  constructor(
    private readonly viewOpenApiV2Service: ViewOpenApiV2Service,
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    private readonly fieldOpenApiV2Service: FieldOpenApiV2Service,
    private readonly searchAdmissionService: SearchAdmissionService
  ) {}

  async getViewDocIdsByQuery(shareInfo: IShareViewInfo) {
    const { tableId, view } = shareInfo;
    if (!view) {
      throw new CustomHttpException('View not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.view.notFound',
        },
      });
    }
    await this.viewOpenApiV2Service.getView(tableId, view.id);
    return { ids: [view.id] };
  }

  async getViewSnapshotBulk(shareInfo: IShareViewInfo, ids: string[]) {
    const { tableId, view } = shareInfo;
    if (!view) {
      throw new CustomHttpException('View not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.view.notFound',
        },
      });
    }

    if (ids.length > 1 || ids[0] !== view.id) {
      throw new CustomHttpException(
        'View permission not allowed: read',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.shareSocket.viewPermissionNotAllowed',
          },
        }
      );
    }
    const snapshots = await this.viewOpenApiV2Service.getSnapshotBulk(tableId, [view.id]);
    return snapshots.map((snapshot) =>
      snapshot.data?.shareMeta
        ? {
            ...snapshot,
            data: { ...snapshot.data, shareMeta: omitSharePassword(snapshot.data.shareMeta) },
          }
        : snapshot
    );
  }

  // The fields a share visitor may read: the view's non-hidden fields (or, for a
  // link share, its configured visibleFieldIds plus the primary field).
  async getShareVisibleFields(
    shareInfo: IShareViewInfo,
    query: IGetFieldsQuery = {}
  ): Promise<IFieldVo[]> {
    const { tableId, view, linkOptions } = shareInfo;
    const { filterByViewId, visibleFieldIds } = linkOptions ?? {};
    const viewId = filterByViewId ?? view?.id;
    const filterHidden = Boolean(filterByViewId) || !view?.shareMeta?.includeHiddenField;
    const fields = await this.fieldOpenApiV2Service.getFields(tableId, {
      ...query,
      viewId,
      filterHidden,
    });

    const visible = visibleFieldIds?.length
      ? fields.filter((field) => visibleFieldIds.includes(field.id) || field.isPrimary)
      : fields;
    const hiddenFieldIds = shareInfo.targetAccess?.hiddenFieldIds;
    if (!hiddenFieldIds?.length) return visible;
    const hidden = new Set(hiddenFieldIds);
    return visible.filter((field) => !hidden.has(field.id));
  }

  async getFieldDocIdsByQuery(shareInfo: IShareViewInfo, query: IGetFieldsQuery = {}) {
    const fields = await this.getShareVisibleFields(shareInfo, query);
    return { ids: fields.map((field) => field.id) };
  }

  /**
   * Reject client-supplied conditions that name a field the share does not expose
   * (GHSA-q8r5-c6qq-98fw, GHSA-c3j8-p5q3-pg2q). A filter, group, sort or search on a
   * hidden column never projects the column, but the resulting row counts, group
   * headers and orderings still reveal its values. Conditions the owner saved on the
   * shared view itself stay allowed: the share page inlines the view's own filter,
   * sort and group into the queries it sends.
   *
   * Returns the visible field ids, or undefined when the share exposes every field.
   */
  async assertQueryFieldsVisible(
    shareInfo: IShareViewInfo,
    query: IShareQueryFieldRefs | undefined
  ): Promise<string[] | undefined> {
    const visibleFields = await this.validateAndResolveVisibleFields(shareInfo, query);
    return visibleFields?.map((field) => field.id);
  }

  private async validateAndResolveVisibleFields(
    shareInfo: IShareViewInfo,
    query: IShareQueryFieldRefs | undefined
  ): Promise<IFieldVo[] | undefined> {
    const { view, linkOptions, shareMeta } = shareInfo;
    const showsEveryField = Boolean(shareMeta?.includeHiddenField) && !linkOptions;
    // A link filter tells which records a link field links to, so on a view share it may name only
    // a field the share shows, which leaves out the fields of other tables that link here. The link
    // picker reads through the link field's own share; scopeLinkShareSelection bounds that one.
    const linkFieldIds = linkOptions ? [] : linkFilterFieldIds(query);
    const visibleFields =
      showsEveryField && !linkFieldIds.length ? [] : await this.getShareVisibleFields(shareInfo);
    const visibleFieldIds = visibleFields.map((field) => field.id);
    const visible = new Set(visibleFieldIds);
    const isVisible = (fieldId: string) => visible.has(fieldId);
    if (!linkFieldIds.every(isVisible)) this.throwFieldHidden();

    if (showsEveryField) {
      await this.assertSharedSearchAllowed(shareInfo, query);
      return undefined;
    }
    if (!query) {
      return visibleFields;
    }

    const ownFilterItems = collectFilterItems(view?.filter);
    collectFilterItems(query.filter).forEach((item) => {
      if (filterItemFieldIds(item).every(isVisible)) return;
      // the owner's own condition, echoed back by the share page
      if (ownFilterItems.some((own) => isEqual(own, item))) return;
      this.throwFieldHidden();
    });

    const ownGroupFieldIds = new Set((view?.group ?? []).map((item) => item.fieldId));
    (query.groupBy ?? []).forEach(({ fieldId }) => {
      if (!isVisible(fieldId) && !ownGroupFieldIds.has(fieldId)) this.throwFieldHidden();
    });

    const ownSortFieldIds = new Set((view?.sort?.sortObjs ?? []).map((item) => item.fieldId));
    (query.orderBy ?? []).forEach(({ fieldId }) => {
      if (!isVisible(fieldId) && !ownSortFieldIds.has(fieldId)) this.throwFieldHidden();
    });

    const searchFieldKeys = query.search?.[1];
    if (searchFieldKeys) {
      const visibleNames = new Set(visibleFields.map((field) => field.name));
      searchFieldKeys.split(',').forEach((key) => {
        if (!isVisible(key) && !visibleNames.has(key)) this.throwFieldHidden();
      });
    }
    if (visibleFieldIds.length) {
      await this.assertSharedSearchAllowed(shareInfo, query);
    }

    return visibleFields;
  }

  private async assertSharedSearchAllowed(
    { tableId, shareMeta }: IShareViewInfo,
    query: IShareQueryFieldRefs | undefined
  ): Promise<void> {
    if (!shareMeta?.includeRecords || !query?.search?.[0]) return;
    try {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    } catch (error) {
      if (
        error instanceof CustomHttpException &&
        isSearchAccelerationRequiredError({
          status: error.getStatus(),
          code: error.code,
          data: error.data,
        })
      ) {
        throw error;
      }
      throw new ServiceUnavailableException('Search is temporarily unavailable', { cause: error });
    }
  }

  private throwFieldHidden(): never {
    throw new CustomHttpException(
      'field is hidden, not allowed',
      HttpErrorCode.RESTRICTED_RESOURCE,
      {
        localization: {
          i18nKey: 'httpErrors.share.fieldHiddenNotAllowed',
        },
      }
    );
  }

  async getFieldSnapshotBulk(shareInfo: IShareViewInfo, ids: string[]) {
    const { tableId } = shareInfo;
    await this.validFieldSnapshotPermission(shareInfo, ids);
    const { ids: fieldIds } = await this.getFieldDocIdsByQuery(shareInfo);
    return this.fieldOpenApiV2Service.getSnapshotBulk(tableId, fieldIds);
  }

  async validFieldSnapshotPermission(shareInfo: IShareViewInfo, ids: string[]) {
    const { ids: fieldIds } = await this.getFieldDocIdsByQuery(shareInfo);
    const unPermissionIds = difference(ids, fieldIds);
    if (unPermissionIds.length) {
      throw new CustomHttpException(
        `Field(${unPermissionIds.join(',')}) permission not allowed: read`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.shareSocket.fieldPermissionNotAllowed',
          },
        }
      );
    }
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
    return {
      filter: mergeFilter(baseFilter, targetView.filter),
      orderBy: viewSort.length
        ? viewSort.filter((item) => !hidden.has(item.fieldId) && isAllowed(item.fieldId))
        : undefined,
      groupBy: viewGroup.filter((item) => !hidden.has(item.fieldId) && isAllowed(item.fieldId)),
      ignoreViewQuery: true,
    };
  }

  private executeSocketDocIdsQuery(
    tableId: string,
    viewId: string | undefined,
    scopedQuery: IShareViewRecordsRo,
    viewQuery: Awaited<ReturnType<ShareSocketService['resolveTargetViewQuery']>>,
    visibleFields: ReadonlyArray<Pick<IFieldVo, 'id' | 'name'>> | undefined,
    projection: string[] | undefined
  ) {
    const search = resolveScopedShareSearch(scopedQuery.search, visibleFields);
    const recordQuery = {
      ...scopedQuery,
      ...(scopedQuery.search !== undefined ? { search } : {}),
      viewId: viewQuery.ignoreViewQuery ? undefined : viewId,
      ...(viewQuery.ignoreViewQuery ? { ignoreViewQuery: true } : {}),
      ...(viewQuery.orderBy && !scopedQuery.orderBy?.length ? { orderBy: viewQuery.orderBy } : {}),
      ...(viewQuery.groupBy && !scopedQuery.groupBy?.length ? { groupBy: viewQuery.groupBy } : {}),
      filter: viewQuery.filter,
      projection,
    };

    return viewQuery.ignoreViewQuery
      ? this.recordOpenApiV2Service.getSocketDocIds(tableId, recordQuery, {
          filterSource: 'savedView',
        })
      : this.recordOpenApiV2Service.getSocketDocIds(tableId, recordQuery);
  }

  async getRecordDocIdsByQuery(
    shareInfo: IShareViewInfo,
    query: IShareViewRecordsRo,
    _useQueryModel = true
  ) {
    const { tableId, view, linkOptions, shareMeta } = shareInfo;

    if (!shareMeta?.includeRecords) {
      return { ids: [] };
    }

    // viewId/ignoreViewQuery are not part of IShareViewRecordsRo, so the view
    // scope set below cannot be dropped by the caller.
    const visibleFields = await this.validateAndResolveVisibleFields(shareInfo, query);
    const scopedQuery = await this.scopeLinkShareSelection(shareInfo, query);
    if (!scopedQuery || (scopedQuery.search && visibleFields && !visibleFields.length)) {
      return { ids: [] };
    }

    const { id } = view ?? {};
    const { filterByViewId } = linkOptions ?? {};
    // Queries that load already-linked records (filterLinkCellSelected or explicit
    // selectedRecordIds) must return them in full, even when they fall outside the link
    // field's view scope. The view scope/filter only constrains the candidate list. T4864.
    // scopeLinkShareSelection has already kept them to the records the share exposes.
    const isLinkSelectionQuery = Boolean(linkOptions) && isLinkRecordSelectionQuery(scopedQuery);
    const viewId = isLinkSelectionQuery ? id : (filterByViewId ?? id);
    const viewQuery = await this.resolveTargetViewQuery(
      shareInfo,
      viewId,
      mergeFilter(
        isLinkSelectionQuery
          ? undefined
          : mergeLinkShareFilter(linkOptions?.filter, scopedQuery.filter),
        shareInfo.targetAccess?.rowFilter
      ),
      visibleFields?.map((field) => field.id)
    );
    const projection = linkOptions
      ? (await this.getFieldDocIdsByQuery(shareInfo, scopedQuery)).ids
      : scopedQuery.projection;

    return this.executeSocketDocIdsQuery(
      tableId,
      viewId,
      scopedQuery,
      viewQuery,
      visibleFields,
      projection
    );
  }

  async getRecordSnapshotBulk(
    shareInfo: IShareViewInfo,
    ids: string[],
    _useQueryModel: boolean,
    projection?: { [fieldNameOrId: string]: boolean }
  ) {
    const { tableId, view } = shareInfo;
    await this.validRecordSnapshotPermission(shareInfo, ids);
    const { ids: allowedFieldIds } = await this.getFieldDocIdsByQuery(shareInfo);
    // An empty projection means "every field" downstream; a share that exposes no
    // field at all must not fall through to that.
    if (!allowedFieldIds.length) {
      return [];
    }
    const allowedFieldIdSet = new Set(allowedFieldIds);
    const requestedFieldIds = projection
      ? Object.entries(projection)
          .filter(([, included]) => included)
          .map(([fieldId]) => fieldId)
      : [];
    // Requesting only fields outside the share must not filter down to an empty
    // projection, which also reads as "every field"; fall back to the share's fields.
    const requestedVisibleFieldIds = requestedFieldIds.filter((fieldId) =>
      allowedFieldIdSet.has(fieldId)
    );
    const projectedFieldIds = requestedVisibleFieldIds.length
      ? requestedVisibleFieldIds
      : allowedFieldIds;
    const safeProjection = Object.fromEntries(projectedFieldIds.map((fieldId) => [fieldId, true]));
    const result = await this.recordOpenApiV2Service.getSocketSnapshotBulk(
      tableId,
      ids,
      safeProjection
    );
    if (shareInfo.targetAccess?.rowFilter) {
      // Re-check admission on the fetched id set: the pre-check and the snapshot
      // read are separate queries, and the target row filter must still hold.
      const diff = await this.recordOpenApiV2Service.getDiffIdsByIdAndFilter(
        tableId,
        ids,
        mergeFilter(view?.filter, shareInfo.targetAccess.rowFilter)
      );
      if (diff.length) {
        throw this.recordNotAllowed(`Record(${diff.join(',')}) permission not allowed: read`);
      }
    }
    return result;
  }

  async validRecordSnapshotPermission(shareInfo: IShareViewInfo, ids: string[]) {
    const { tableId, shareMeta, view, linkOptions } = shareInfo;
    if (!shareMeta?.includeRecords) {
      throw this.recordNotAllowed(`Record(${ids.join(',')}) permission not allowed: read`);
    }
    // A link-field share has no view; its rows are bounded by the link scope and target row filter.
    const diff = linkOptions
      ? await this.getLinkShareHiddenRecordIds(shareInfo, ids)
      : await this.recordOpenApiV2Service.getDiffIdsByIdAndFilter(
          tableId,
          ids,
          mergeFilter(view?.filter, shareInfo.targetAccess?.rowFilter)
        );
    if (diff.length) {
      throw this.recordNotAllowed(`Record(${diff.join(',')}) permission not allowed: read`);
    }
  }

  /**
   * A link-field share exposes the records in the link field's scope (the view it
   * filters by and its own filter), and the records the field already links to, which
   * keep showing after they leave that scope (T4864). Target authority matrix row filters
   * remain authoritative even for already-linked rows.
   */
  async getLinkShareHiddenRecordIds(shareInfo: IShareViewInfo, ids: string[]): Promise<string[]> {
    const { tableId, linkOptions } = shareInfo;
    if (!linkOptions || !ids.length) return [];
    const targetFilter = shareInfo.targetAccess?.rowFilter;
    const targetHidden = targetFilter
      ? await this.recordOpenApiV2Service.getDiffIdsByIdAndFilter(tableId, ids, targetFilter)
      : [];
    const candidateIds = targetHidden.length ? difference(ids, targetHidden) : ids;
    if (!candidateIds.length) return targetHidden;
    const outOfScope = await this.recordOpenApiV2Service.getDiffIdsByIdAndFilter(
      tableId,
      candidateIds,
      linkOptions.filter,
      { viewId: linkOptions.filterByViewId ?? undefined }
    );
    if (!outOfScope.length) return targetHidden;
    const linkHidden = await this.recordOpenApiV2Service.getDiffIdsByIdAndFilter(
      tableId,
      outOfScope,
      undefined,
      {
        filterLinkCellSelected: this.getLinkShareFieldId(shareInfo),
      }
    );
    return targetHidden.length ? [...targetHidden, ...linkHidden] : linkHidden;
  }

  /**
   * On a link-field share, link filters may only name the share's own link field: another
   * field's candidates or links would reveal that field's links and filter. Selection
   * queries skip the link scope so already-linked records keep showing (T4864); keep them
   * to what the share exposes: the records its own link field links to, or, for explicit
   * ids, the ones getLinkShareHiddenRecordIds lets through. Returns undefined when none of
   * the requested records is exposed.
   */
  async scopeLinkShareSelection<T extends ILinkSelectionQuery>(
    shareInfo: IShareViewInfo,
    query: T
  ): Promise<T | undefined> {
    if (query.filterLinkCellCandidate && query.filterLinkCellSelected) {
      throw new CustomHttpException(
        'filterLinkCellSelected and filterLinkCellCandidate can not be set at the same time',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    if (!shareInfo.linkOptions) return query;
    this.assertOwnLinkField(shareInfo, query.filterLinkCellCandidate);
    this.assertOwnLinkField(shareInfo, query.filterLinkCellSelected);
    // With selectedRecordIds as well, filterLinkCellSelected returns only the linked ones.
    if (!isLinkRecordSelectionQuery(query) || query.filterLinkCellSelected) return query;

    const ids = query.selectedRecordIds ?? [];
    const hidden = await this.getLinkShareHiddenRecordIds(shareInfo, ids);
    if (!hidden.length) return query;
    const exposed = difference(ids, hidden);
    return exposed.length ? { ...query, selectedRecordIds: exposed } : undefined;
  }

  private getLinkShareFieldId(shareInfo: IShareViewInfo) {
    return shareInfo.linkFieldId ?? shareInfo.shareId;
  }

  private assertOwnLinkField(
    shareInfo: IShareViewInfo,
    linkFilter: ILinkSelectionQuery['filterLinkCellSelected']
  ) {
    if (!linkFilter) return;
    const fieldId = linkFilterFieldId(linkFilter);
    if (fieldId !== this.getLinkShareFieldId(shareInfo)) {
      throw this.recordNotAllowed(`Link field ${fieldId} is not readable through this share`);
    }
  }

  private recordNotAllowed(message: string) {
    return new CustomHttpException(message, HttpErrorCode.RESTRICTED_RESOURCE, {
      localization: {
        i18nKey: 'httpErrors.shareSocket.recordPermissionNotAllowed',
      },
    });
  }
}
