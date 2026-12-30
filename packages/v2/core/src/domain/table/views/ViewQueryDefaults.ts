import { err, ok, type Result } from 'neverthrow';
import { z } from 'zod';

import {
  collectFilterFieldIds,
  recordFilterConditionSchema,
  recordFilterConjunctionSchema,
  type RecordFilter,
  type RecordFilterCondition,
  type RecordFilterNode,
} from '../../../queries/RecordFilterDto';
import { domainError, type DomainError } from '../../shared/DomainError';
import { ValueObject } from '../../shared/ValueObject';
import {
  conditionsOf,
  placesByField,
  withoutConditions,
  withSavedConditions,
  withSavedPlaces,
} from './savedFilterConditions';
import { viewSortItemSchema, type ViewSortItem } from './ViewSort';
import { ViewSourceFilter, type ViewSourceFilterDTO } from './ViewSourceFilter';

const viewGroupItemSchema = z.object({
  fieldId: z.string().min(1),
  order: z.enum(['asc', 'desc']),
});

const viewRecordFilterNodeSchema: z.ZodType<RecordFilterNode> = z.lazy(() =>
  z.union([
    recordFilterConditionSchema,
    z.object({
      conjunction: recordFilterConjunctionSchema,
      items: z.array(viewRecordFilterNodeSchema),
    }),
    z.object({ not: viewRecordFilterNodeSchema }),
  ])
);

export const viewRecordFilterSchema: z.ZodType<RecordFilter> =
  viewRecordFilterNodeSchema.nullable();

const viewQueryDefaultsSchema = z
  .object({
    filter: viewRecordFilterSchema.optional().nullable(),
    sort: z.array(viewSortItemSchema).optional(),
    group: z.array(viewGroupItemSchema).optional(),
    manualSort: z.boolean().optional(),
  })
  .strict();

export type ViewQuerySortItem = ViewSortItem;
export type ViewQueryGroupItem = z.infer<typeof viewGroupItemSchema>;

export type ViewQueryDefaultsDTO = z.infer<typeof viewQueryDefaultsSchema>;

export class ViewQueryDefaults extends ValueObject {
  private constructor(
    private readonly value: ViewQueryDefaultsDTO,
    private readonly sourceFilterValue?: ViewSourceFilter
  ) {
    super();
  }

  static create(
    raw: ViewQueryDefaultsDTO,
    options?: { sourceFilter?: unknown }
  ): Result<ViewQueryDefaults, DomainError> {
    const parsed = viewQueryDefaultsSchema.safeParse(raw ?? {});
    if (!parsed.success)
      return err(
        domainError.validation({
          message: 'Invalid ViewQueryDefaults',
          details: z.formatError(parsed.error),
        })
      );
    const sourceFilterResult = ViewQueryDefaults.parseSourceFilter(options?.sourceFilter);
    if (sourceFilterResult.isErr()) return err(sourceFilterResult.error);
    const canonicalResult = ViewQueryDefaults.withCanonicalSourceFilter(
      parsed.data,
      sourceFilterResult.value
    );
    if (canonicalResult.isErr()) return err(canonicalResult.error);
    return ok(new ViewQueryDefaults(canonicalResult.value, sourceFilterResult.value));
  }

  static rehydrate(
    raw: unknown,
    options?: { sourceFilter?: unknown }
  ): Result<ViewQueryDefaults, DomainError> {
    const parsed = viewQueryDefaultsSchema.safeParse(raw ?? {});
    if (!parsed.success)
      return err(
        domainError.validation({
          message: 'Invalid ViewQueryDefaults',
          details: z.formatError(parsed.error),
        })
      );
    const sourceFilterResult = ViewQueryDefaults.parseSourceFilter(options?.sourceFilter);
    if (sourceFilterResult.isErr()) return err(sourceFilterResult.error);
    const canonicalResult = ViewQueryDefaults.withCanonicalSourceFilter(
      parsed.data,
      sourceFilterResult.value
    );
    if (canonicalResult.isErr()) return err(canonicalResult.error);
    return ok(new ViewQueryDefaults(canonicalResult.value, sourceFilterResult.value));
  }

  static empty(): ViewQueryDefaults {
    return new ViewQueryDefaults({});
  }

  filter(): RecordFilter | null | undefined {
    return this.value.filter;
  }

  sourceFilter(): ViewSourceFilterDTO | null | undefined {
    return this.sourceFilterValue?.toDto();
  }

  sort(): ReadonlyArray<ViewQuerySortItem> | undefined {
    return this.value.sort ? [...this.value.sort] : undefined;
  }

  group(): ReadonlyArray<ViewQueryGroupItem> | undefined {
    return this.value.group ? [...this.value.group] : undefined;
  }

  manualSort(): boolean | undefined {
    return this.value.manualSort;
  }

  toDto(): ViewQueryDefaultsDTO {
    return ViewQueryDefaults.cloneValue(this.value);
  }

  equals(other: ViewQueryDefaults): boolean {
    return (
      ViewQueryDefaults.isSameValue(this.value, other.value) &&
      ((this.sourceFilterValue == null && other.sourceFilterValue == null) ||
        (this.sourceFilterValue != null &&
          other.sourceFilterValue != null &&
          this.sourceFilterValue.equals(other.sourceFilterValue)))
    );
  }

  /** Every field the query names, the ones its filter only compares with included. */
  fieldIds(): ReadonlySet<string> {
    const fieldIds = new Set<string>();
    collectFilterFieldIds(this.value.filter, fieldIds);
    for (const item of [...(this.value.sort ?? []), ...(this.value.group ?? [])]) {
      fieldIds.add(item.fieldId);
    }
    return fieldIds;
  }

  /** The conditions of the filter, whatever the groups they are in. */
  conditions(): ReadonlyArray<RecordFilterCondition> {
    return this.value.filter ? conditionsOf(this.value.filter) : [];
  }

  /** The query without some conditions of its filter; itself when it has none of them. */
  withoutConditions(
    isGone: (condition: RecordFilterCondition) => boolean
  ): Result<ViewQueryDefaults, DomainError> {
    const { filter } = this.value;
    if (!filter || !this.conditions().some(isGone)) return ok(this);
    return ViewQueryDefaults.rehydrate({
      ...this.value,
      filter: withoutConditions(filter, isGone),
    });
  }

  /**
   * What stays of the query once the fields are gone: nothing filters, sorts or groups by them.
   * A condition that only compares with one stays, and is skipped when the view is read.
   */
  withoutFields(isGone: (fieldId: string) => boolean): Result<ViewQueryDefaults, DomainError> {
    const { filter, sort, group, manualSort } = this.value;
    const nextFilter = filter && withoutConditions(filter, ({ fieldId }) => isGone(fieldId));
    const nextSort = sort?.filter((item) => !isGone(item.fieldId));
    const nextGroup = group?.filter((item) => !isGone(item.fieldId));
    const filterChanged = !ViewQueryDefaults.isSameValue(filter, nextFilter);
    return ViewQueryDefaults.rehydrate(
      {
        ...(nextFilter !== undefined ? { filter: nextFilter } : {}),
        ...(nextSort?.length ? { sort: nextSort } : {}),
        ...(nextGroup?.length ? { group: nextGroup } : {}),
        ...(nextSort?.length ? { manualSort: manualSort ?? false } : {}),
      },
      { sourceFilter: filterChanged ? undefined : this.sourceFilter() }
    );
  }

  /**
   * This query with what a saved one says about the fields an undo or redo brings back. About the
   * others it says what it does now: another window can have changed that, or what those fields
   * are. When none has, the query is exactly the saved one.
   *
   * `isAsSaved` tells which fields were there when the query was saved, with values of the type
   * they have now. On one that was not, a saved condition does not fit: a formula can come back
   * with a result of another type. Its place in the sort and the group does not depend on that.
   */
  withSaved(
    saved: ViewQueryDefaults,
    isBack: (fieldId: string) => boolean,
    isAsSaved: (fieldId: string) => boolean = () => true
  ): Result<ViewQueryDefaults, DomainError> {
    const [now, then] = [this.value, saved.value];
    const filter = withSavedConditions(now.filter, then.filter, isBack, isAsSaved);
    const sort = ViewQueryDefaults.withSavedItems(now.sort, then.sort, isBack);
    const group = ViewQueryDefaults.withSavedItems(now.group, then.group, isBack);
    // Whether the sort is manual went with it when it was only by fields that are back.
    const sortStayed = now.sort?.some((item) => !isBack(item.fieldId)) ?? false;
    const sortAsSaved =
      ViewQueryDefaults.isSameValue(sort, then.sort) &&
      (!sortStayed || (now.manualSort ?? false) === (then.manualSort ?? false));
    const sortDropped = !sort && now.sort?.length;
    const manualSort = sortAsSaved ? then.manualSort : sortDropped ? undefined : now.manualSort;
    return ViewQueryDefaults.rehydrate(
      {
        ...(filter !== undefined ? { filter } : {}),
        ...(sort ? { sort: [...sort] } : {}),
        ...(group ? { group: [...group] } : {}),
        ...(manualSort !== undefined ? { manualSort } : {}),
      },
      {
        sourceFilter: ViewQueryDefaults.isSameValue(filter, now.filter)
          ? this.sourceFilter()
          : undefined,
      }
    );
  }

  merge(params: {
    filter?: RecordFilter | null;
    sort?: ReadonlyArray<ViewQuerySortItem>;
    group?: ReadonlyArray<ViewQueryGroupItem>;
  }): ViewQueryDefaults {
    const mergedFilter = ViewQueryDefaults.mergeFilter(this.value.filter, params.filter);
    const mergedSort = ViewQueryDefaults.mergeSort(
      this.value.sort,
      this.value.manualSort,
      params.sort
    );
    const mergedGroup = ViewQueryDefaults.mergeGroup(this.value.group, params.group);
    return new ViewQueryDefaults({
      filter: mergedFilter,
      ...(mergedSort ? { sort: [...mergedSort] } : {}),
      ...(mergedGroup ? { group: [...mergedGroup] } : {}),
      manualSort: this.value.manualSort,
    });
  }

  private static withSavedItems<T extends { fieldId: string }>(
    now: ReadonlyArray<T> | undefined,
    saved: ReadonlyArray<T> | undefined,
    isBack: (fieldId: string) => boolean
  ): ReadonlyArray<T> | undefined {
    const rest = (now ?? []).filter((item) => !isBack(item.fieldId));
    const places = placesByField(rest, saved ?? []);
    const items = withSavedPlaces(
      rest,
      saved ?? [],
      (index) => places.get(index),
      (item) => (isBack(item.fieldId) ? item : null)
    );
    if (items.length) return items;
    if (!saved?.length) return saved;
    return now?.length ? undefined : now;
  }

  private static mergeFilter(
    defaultFilter?: RecordFilter | null,
    queryFilter?: RecordFilter | null
  ): RecordFilter | null | undefined {
    if (queryFilter === null) return null;
    if (queryFilter === undefined) return defaultFilter;
    if (!defaultFilter) return queryFilter;
    return { conjunction: 'and', items: [defaultFilter, queryFilter] };
  }

  private static mergeSort(
    defaultSort?: ReadonlyArray<ViewQuerySortItem>,
    manualSort?: boolean,
    querySort?: ReadonlyArray<ViewQuerySortItem>
  ): ReadonlyArray<ViewQuerySortItem> | undefined {
    if (!defaultSort && !querySort) {
      return undefined;
    }
    if (manualSort && (!querySort || querySort.length === 0)) {
      return [];
    }
    if (!defaultSort || defaultSort.length === 0) {
      return querySort ? [...querySort] : undefined;
    }
    if (!querySort || querySort.length === 0) {
      return [...defaultSort];
    }
    const map = new Map(querySort.map((item) => [item.fieldId, item]));
    defaultSort.forEach((item) => {
      if (!map.has(item.fieldId)) map.set(item.fieldId, item);
    });
    return Array.from(map.values());
  }

  private static mergeGroup(
    defaultGroup?: ReadonlyArray<ViewQueryGroupItem>,
    queryGroup?: ReadonlyArray<ViewQueryGroupItem>
  ): ReadonlyArray<ViewQueryGroupItem> | undefined {
    if (!defaultGroup && !queryGroup) return undefined;
    if (!queryGroup || queryGroup.length === 0) {
      return defaultGroup ? [...defaultGroup] : undefined;
    }
    return [...queryGroup];
  }

  private static cloneValue(value: ViewQueryDefaultsDTO): ViewQueryDefaultsDTO {
    return {
      ...(value.filter !== undefined ? { filter: value.filter } : {}),
      ...(value.sort ? { sort: value.sort.map((item) => ({ ...item })) } : {}),
      ...(value.group ? { group: value.group.map((item) => ({ ...item })) } : {}),
      ...(value.manualSort !== undefined ? { manualSort: value.manualSort } : {}),
    };
  }

  private static isSameValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  private static parseSourceFilter(
    raw: unknown
  ): Result<ViewSourceFilter | undefined, DomainError> {
    if (raw === undefined) return ok(undefined);
    return ViewSourceFilter.create(raw);
  }

  private static withCanonicalSourceFilter(
    value: ViewQueryDefaultsDTO,
    sourceFilter: ViewSourceFilter | undefined
  ): Result<ViewQueryDefaultsDTO, DomainError> {
    if (!sourceFilter) return ok(value);
    const parsed = viewQueryDefaultsSchema.safeParse({
      ...value,
      filter: sourceFilter.toCanonical(),
    });
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid canonical ViewSourceFilter',
          details: z.formatError(parsed.error),
        })
      );
    }
    return ok(parsed.data);
  }
}
