import { createHash } from 'node:crypto';
import type { PublishedDataQueryPlan } from '@teable/v2-adapter-table-repository-postgres';
import {
  isRecordFilterDateValue,
  isRecordFilterFieldReferenceValue,
  type IExecutionContext,
  type RecordFilterNode,
  type RecordFilterOperator,
  type RecordFilterValue,
  type RecordQueryPluginScope,
} from '@teable/v2-core';
import {
  bindDataQueryExpressionLegacyFilter,
  type BoundDataQuery,
  type BoundDataQueryPlan,
  type BoundDataQueryPlanField,
  type BoundDataQueryPredicate,
  type DataQuerySortNulls,
  type DataQuerySortOrder,
  type DataQuerySystemField,
} from '@teable/v2-data-query';
import {
  TableQueryObservationWindow,
  TableQueryShape,
  type TableQueryObservationPublisher,
  type TableQueryOrderFieldShape,
  type TableQueryShapeInput,
  type TableQueryPublishedIdentity,
  type TableQueryWhereFieldShape,
} from '@teable/v2-table-query-ops';

export const PUBLISHED_QUERY_OBSERVATION_BUCKET_SECONDS = 300;
const observationBucketMs = PUBLISHED_QUERY_OBSERVATION_BUCKET_SECONDS * 1_000;

export type PublishedQueryRevision = { readonly queryId: string; readonly revision: number };

export type PublishedQueryShape = Omit<
  TableQueryShapeInput,
  'executionShape' | 'publishedQuery'
> & {
  readonly publishedQuery: TableQueryPublishedIdentity;
};
type PredicateShape =
  | ['and' | 'or', PredicateShape[]]
  | ['not', PredicateShape]
  | ['formula' | 'exists']
  | ['field', string, string, string, string?];
type SortShape =
  | ['field' | 'system', string, DataQuerySortOrder, DataQuerySortNulls]
  | ['output', number, DataQuerySortOrder, DataQuerySortNulls];
type BoundFields = ReadonlyMap<string, BoundDataQueryPlanField>;

const systemColumns: Readonly<Record<DataQuerySystemField, string>> = {
  id: '__id',
  createdTime: '__created_time',
  lastModifiedTime: '__last_modified_time',
  autoNumber: '__auto_number',
  version: '__version',
};

// An unchecked checkbox matches both false and NULL, so it cannot fix a B-tree prefix.
const directEqualityFields = {
  singleLineText: true,
  longText: true,
  number: true,
  rating: true,
  autoNumber: true,
};
const directOrderFields = {
  ...directEqualityFields,
  checkbox: true,
  date: true,
  createdTime: true,
  lastModifiedTime: true,
};
const directRangeOperators = {
  isGreater: true,
  isGreaterEqual: true,
  isLess: true,
  isLessEqual: true,
};

const isDirect = (field: BoundDataQueryPlanField | undefined): field is BoundDataQueryPlanField =>
  !!field &&
  field.column !== null &&
  !field.isComputed &&
  !field.isLookupOrConditional &&
  !field.isMultipleCellValue;

function describeFilterOperand(
  value: RecordFilterValue,
  field: BoundDataQueryPlanField | undefined
): string {
  if (isRecordFilterDateValue(value)) return value.mode;
  if (Array.isArray(value)) return 'array';
  // An explicit NULL is a legacy spelling of a boolean checkbox operand.
  return value === null && field?.fieldType !== 'checkbox' ? 'null' : 'scalar';
}

function describeFilterOperator(
  field: BoundDataQueryPlanField | undefined,
  operator: RecordFilterOperator,
  operand: string
): TableQueryWhereFieldShape['operatorFamily'] {
  if (
    operand !== 'scalar' ||
    !isDirect(field) ||
    !Object.hasOwn(directEqualityFields, field.fieldType)
  ) {
    return 'unknown';
  }
  if (operator === 'is') return 'equality';
  return field.cellValueType === 'number' && Object.hasOwn(directRangeOperators, operator)
    ? 'range'
    : 'unknown';
}

function describeBoundFilter(plan: BoundDataQueryPlan, query: BoundDataQuery, fields: BoundFields) {
  let indexable = true;
  const whereFields: TableQueryWhereFieldShape[] = [];
  let andDepth = 0;
  let orDepth = 0;
  let conditionCount = 0;
  const describeFilter = (node: RecordFilterNode, ands: number, ors: number): PredicateShape => {
    if ('items' in node) {
      if (node.conjunction === 'or') indexable = false;
      const nextAnds = ands + Number(node.conjunction === 'and');
      const nextOrs = ors + Number(node.conjunction === 'or');
      andDepth = Math.max(andDepth, nextAnds);
      orDepth = Math.max(orDepth, nextOrs);
      return [node.conjunction, node.items.map((item) => describeFilter(item, nextAnds, nextOrs))];
    }
    if ('not' in node) {
      indexable = false;
      return ['not', describeFilter(node.not, ands, ors)];
    }
    conditionCount++;
    const field = fields.get(node.fieldId);
    const reference = isRecordFilterFieldReferenceValue(node.value) ? node.value : undefined;
    const operand = reference ? 'field' : describeFilterOperand(node.value, field);
    const operatorFamily = describeFilterOperator(field, node.operator, operand);
    if (operatorFamily === 'unknown') indexable = false;
    if (field) {
      whereFields.push({
        fieldId: field.fieldId,
        fieldType: field.fieldType,
        operatorFamily,
        sourceKind: 'direct_field',
      });
    }
    return reference
      ? ['field', node.fieldId, node.operator, operand, reference.fieldId]
      : ['field', node.fieldId, node.operator, operand];
  };
  const describePredicate = (
    predicate: BoundDataQueryPredicate,
    ands: number,
    ors: number
  ): PredicateShape | undefined => {
    switch (predicate.kind) {
      case 'legacy': {
        const bound = bindDataQueryExpressionLegacyFilter(
          predicate.filter,
          query.expressionParameters ?? {}
        );
        if (bound.isErr()) {
          indexable = false;
          return undefined;
        }
        return bound.value ? describeFilter(bound.value, ands, ors) : undefined;
      }
      case 'group': {
        const nextAnds = ands + Number(predicate.conjunction === 'and');
        const nextOrs = ors + Number(predicate.conjunction === 'or');
        const items = predicate.items.flatMap((item) => {
          const shape = describePredicate(item, nextAnds, nextOrs);
          return shape ? [shape] : [];
        });
        if (!items.length) return undefined;
        if (predicate.conjunction === 'or') indexable = false;
        andDepth = Math.max(andDepth, nextAnds);
        orDepth = Math.max(orDepth, nextOrs);
        return [predicate.conjunction, items];
      }
      case 'not': {
        const child = describePredicate(predicate.predicate, ands, ors);
        if (!child) return undefined;
        indexable = false;
        return ['not', child];
      }
      case 'formula':
      case 'exists':
        conditionCount++;
        indexable = false;
        return [predicate.kind];
    }
  };
  const predicate = plan.predicate
    ? describePredicate(plan.predicate, 0, 0)
    : query.filter && describeFilter(query.filter, 0, 0);
  return {
    predicate,
    indexable,
    whereShape: conditionCount
      ? { conditionCount, andDepth, orDepth, fields: whereFields }
      : undefined,
  };
}

function describeBoundSort(
  plan: BoundDataQueryPlan,
  query: BoundDataQuery,
  fields: BoundFields,
  relationExecutor: boolean
) {
  let indexable = true;
  const order: TableQueryOrderFieldShape[] = [];
  const sortShape = query.sort.map((sort): SortShape => {
    const { order: direction } = sort;
    const usesNativeNullOrder = 'alias' in sort && relationExecutor && plan.definitionVersion < 3;
    const nullsFirst = usesNativeNullOrder ? direction === 'desc' : direction === 'asc';
    const nulls = sort.nulls ?? (nullsFirst ? 'first' : 'last');
    if ('alias' in sort) {
      // Aliased sorts may order an expression. Projection position is stable within a revision.
      indexable = false;
      return [
        'output',
        plan.projections.findIndex(({ alias }) => alias === sort.alias),
        direction,
        nulls,
      ];
    }
    if ('system' in sort) {
      order.push({ systemColumn: systemColumns[sort.system], direction, nulls, source: 'sort' });
      return ['system', sort.system, direction, nulls];
    }
    const field = fields.get(sort.fieldId);
    if (!isDirect(field) || !Object.hasOwn(directOrderFields, field.fieldType)) indexable = false;
    order.push({ fieldId: sort.fieldId, direction, nulls, source: 'sort' });
    return ['field', sort.fieldId, direction, nulls];
  });
  order.push({ systemColumn: '__id', direction: 'asc', nulls: 'last', source: 'tieBreaker' });
  return { sortShape, indexable, order };
}

function describePage(query: BoundDataQuery) {
  const limitBucket =
    query.limit <= 25
      ? 'small'
      : query.limit <= 100
        ? 'medium'
        : query.limit <= 500
          ? 'large'
          : 'max';
  const pageMode = query.cursor ? (query.cursor.after ? 'continuation' : 'first') : 'offset';
  const offsetBucket = query.offset === 0 ? 'none' : query.offset <= 1000 ? 'small' : 'large';
  return { limitBucket, pageMode, offsetBucket };
}

/** Only bound structural keys and controlled enums enter the shape. */
export function buildPublishedQueryShape(
  identity: PublishedQueryRevision,
  plan: BoundDataQueryPlan,
  query: BoundDataQuery,
  scope: RecordQueryPluginScope,
  relationExecutor = false
): PublishedQueryShape | undefined {
  if (plan.kind !== 'records' || plan.resultGrain !== 'record' || plan.sources.length || plan.topN)
    return undefined;

  const fields = new Map(plan.root.fields.map((field) => [field.fieldId, field]));
  const filter = describeBoundFilter(plan, query, fields);
  const sort = describeBoundSort(plan, query, fields, relationExecutor);
  const { limitBucket, pageMode, offsetBucket } = describePage(query);
  const indexable =
    query.recordId === undefined && !query.cursor?.after && filter.indexable && sort.indexable;
  const structureHash = createHash('sha256')
    .update(
      JSON.stringify([
        filter.predicate ?? null,
        sort.sortShape,
        query.recordId !== undefined,
        limitBucket,
        pageMode,
        offsetBucket,
        query.includeTotal,
      ])
    )
    .digest('hex');
  return {
    queryKind: 'recordList',
    publishedQuery: {
      queryId: identity.queryId,
      revision: identity.revision,
      structureHash,
      executionScope:
        scope.recordSpec || scope.fieldMasks?.length || scope.readableFieldIds !== undefined
          ? 'restricted'
          : 'unrestricted',
      indexable,
    },
    ...(filter.whereShape && { whereShape: filter.whereShape }),
    orderShape: { fields: sort.order },
  };
}

export function publishPublishedQueryObservation(
  publisher: TableQueryObservationPublisher,
  context: IExecutionContext,
  input: { spaceId: string; baseId: string; tableId: string; shape: PublishedQueryShape },
  durationMs: number,
  completedAt: number,
  sampledPlan?: Promise<PublishedDataQueryPlan | undefined>
): void {
  const publish = (publishedQueryPlan?: PublishedDataQueryPlan) => {
    try {
      const shape = TableQueryShape.create({
        ...input.shape,
        executionShape: { durationMs, timedOut: false },
      });
      if (shape.isErr()) return;
      const window = TableQueryObservationWindow.create({
        spaceId: input.spaceId,
        baseId: input.baseId,
        tableId: input.tableId,
        shape: shape.value,
        windowStart: new Date(Math.floor(completedAt / observationBucketMs) * observationBucketMs),
        windowSizeSeconds: PUBLISHED_QUERY_OBSERVATION_BUCKET_SECONDS,
        requestCount: 1,
        slowCount: durationMs >= 3000 ? 1 : 0,
        timeoutCount: 0,
        dbErrorCount: 0,
        totalDurationMs: durationMs,
        maxDurationMs: durationMs,
        publishedQueryPlan,
        publishedQueryPlanObservedAtMs: publishedQueryPlan ? completedAt : undefined,
      });
      if (window.isOk()) publisher.publish(context, window.value);
    } catch {
      // Observations cannot change the outcome of a query.
    }
  };
  if (sampledPlan) void sampledPlan.then(publish, () => publish());
  else publish();
}
