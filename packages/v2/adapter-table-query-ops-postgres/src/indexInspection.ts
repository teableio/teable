import {
  isManagedSearchIndexName,
  MANAGED_SCOPED_SEARCH_INDEX_PREFIX,
} from '@teable/v2-adapter-db-postgres-shared';
import { type DomainError, type IExecutionContext, type Table } from '@teable/v2-core';
import {
  TableQueryIndexInspection,
  type TableQueryIndexKind,
  type TableQueryShape,
  type TableQueryShapeInput,
  type TableQueryWhereFieldShape,
} from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { getTablePhysicalName, toInfrastructureError } from './helpers';
import {
  inspectPublishedQueryEvidence,
  readPublishedQueryRelationIndexes,
  type PublishedQueryRelationIndexes,
} from './publishedQueryEvidence';
import type { UnknownPostgresDatabase } from './types';

export class PostgresTableQueryIndexInspector {
  constructor(private readonly dataDb: Kysely<UnknownPostgresDatabase>) {}

  inspectPublishedQueryRelation(
    schema: string,
    tableName: string
  ): Promise<PublishedQueryRelationIndexes | undefined> {
    return readPublishedQueryRelationIndexes(this.dataDb, schema, tableName);
  }

  async inspect(
    _context: IExecutionContext,
    table: Table,
    shape: TableQueryShape
  ): Promise<Result<TableQueryIndexInspection, DomainError>> {
    const inspect = await this.forTable(table);
    return inspect.andThen((forShape) => forShape(shape));
  }

  /** Keep one catalog snapshot for a bounded set of shapes in the same analysis. */
  async forTable(
    table: Table,
    includePublished = false
  ): Promise<
    Result<(shape: TableQueryShape) => Result<TableQueryIndexInspection, DomainError>, DomainError>
  > {
    const physical = getTablePhysicalName(table);
    if (physical.isErr()) return err(physical.error);
    try {
      const rows = await sql<IndexKeyRow>`
        SELECT idx.relname AS name, am.amname AS method, a.attname AS "column",
          i.indisvalid AND i.indisready AND i.indislive AS usable,
          i.indpred IS NOT NULL AS partial, opc.opcname AS opclass,
          opc.opcdefault AND k.collation_id = a.attcollation AS standard,
          (k.flags & 1) = 1 AS descending, (k.flags & 2) = 2 AS nulls_first
        FROM pg_catalog.pg_class t
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_catalog.pg_index i ON i.indrelid = t.oid
        JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_catalog.pg_am am ON am.oid = idx.relam
        CROSS JOIN LATERAL unnest(i.indkey::smallint[], i.indoption::smallint[],
          i.indclass::oid[], i.indcollation::oid[]) WITH ORDINALITY
          AS k(attnum, flags, opclass_id, collation_id, ord)
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        JOIN pg_catalog.pg_opclass opc ON opc.oid = k.opclass_id
        WHERE n.nspname = ${physical.value.schema} AND t.relname = ${physical.value.tableName}
          AND k.ord <= i.indnkeyatts
        ORDER BY i.indexrelid, k.ord
      `.execute(this.dataDb);
      const published = includePublished
        ? await this.inspectPublishedQueryRelation(physical.value.schema, physical.value.tableName)
        : undefined;
      return ok(prepareInspection(rows.rows, table, published));
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to inspect table query indexes'));
    }
  }
}

type IndexKeyRow = {
  name: string;
  method: string;
  column: string | null;
  usable: boolean;
  partial: boolean;
  opclass: string;
  standard: boolean | null;
  descending: boolean;
  nulls_first: boolean;
};

const prepareInspection = (
  rows: readonly IndexKeyRow[],
  table: Table,
  published?: PublishedQueryRelationIndexes
) => {
  const indexes = new Map<string, IndexKeyRow[]>();
  for (const row of rows) {
    const existing = indexes.get(row.name);
    if (existing) existing.push(row);
    else indexes.set(row.name, [row]);
  }
  const keys = Array.from(indexes.values());
  const abnormalIndexes = keys
    .filter(([index]) => !index.usable)
    .map(([index]) => ({
      name: index.name,
      reason: 'invalid_index',
    }));
  const resolveField = createFieldResolver(table);
  const generated = collectGeneratedTextIndexes(keys);
  const byField = new Map<string, string>();
  if (published) {
    for (const field of table.getFields()) {
      const id = field.id().toString();
      const column = resolveField(id)?.fieldDbName;
      if (column) byField.set(id, column);
    }
  }
  return (shape: TableQueryShape) => {
    if (shape.snapshot().publishedQuery) {
      const { indexKeys, indexCoverage } = inspectPublishedQueryEvidence(
        published,
        byField,
        shape.snapshot()
      );
      const fields = indexKeys?.map(({ column, direction, nulls }) => ({
        fieldDbName: column,
        direction,
        nulls,
      }));
      const candidate = {
        kind: 'btree' as const,
        accessPath: 'composite' as const,
        fields,
        reason: 'Published query ordering',
      };
      return TableQueryIndexInspection.create({
        state:
          indexCoverage === 'uncovered'
            ? 'missing'
            : indexCoverage === 'covered'
              ? 'ready'
              : 'unknown',
        usefulIndexes: indexCoverage === 'covered' ? [{ ...candidate, valid: true }] : [],
        missingIndexCandidates: indexCoverage === 'uncovered' ? [candidate] : [],
        abnormalIndexes,
      });
    }
    const matches = collectExpectedIndexCandidates(table, shape, resolveField).map((candidate) => ({
      candidate,
      name: keys.find((index) => hasMatchingIndex(index, candidate))?.[0].name,
    }));
    const missingIndexCandidates = matches
      .filter(({ name }) => !name)
      .map(({ candidate }) => candidate);
    const state =
      abnormalIndexes.length > 0
        ? 'invalid'
        : missingIndexCandidates.length > 0
          ? 'missing'
          : 'ready';
    return TableQueryIndexInspection.create({
      state,
      usefulIndexes: [
        ...matches
          .filter(({ name }) => name)
          .map(({ candidate, name }) => ({
            fieldId: candidate.fieldId,
            fieldDbName: candidate.fieldDbName,
            fields: candidate.fields,
            kind: candidate.kind,
            accessPath: candidate.accessPath,
            valid: true,
            name,
          })),
        ...generated,
      ],
      missingIndexCandidates,
      abnormalIndexes,
    });
  };
};

type ExpectedIndexCandidate = {
  readonly fieldId?: string;
  readonly fieldDbName?: string;
  readonly fields: ReadonlyArray<ExpectedIndexField>;
  readonly kind: TableQueryIndexKind;
  readonly accessPath: 'single_field' | 'composite' | 'expression' | 'generated_text';
  readonly reason: string;
};

type ExpectedIndexField = {
  readonly fieldId?: string;
  readonly fieldDbName?: string;
  readonly direction?: 'asc' | 'desc';
  readonly nulls?: 'first' | 'last';
  readonly role?:
    | 'filter'
    | 'sort'
    | 'group'
    | 'search'
    | 'formula_result'
    | 'formula_source'
    | 'formula_expression';
  readonly sourceKind?: 'direct_field' | 'formula_result' | 'formula_source' | 'formula_expression';
  readonly formulaFieldId?: string;
  readonly formulaFunctionNames?: ReadonlyArray<string>;
  readonly formulaSkippedReasons?: ReadonlyArray<string>;
  readonly formulaPredicatePushdown?: {
    readonly supported: boolean;
    readonly operatorFamilies: ReadonlyArray<string>;
    readonly sourceFunctionNames: ReadonlyArray<string>;
    readonly skippedReasons: ReadonlyArray<string>;
  };
};

type FieldResolver = (
  fieldId: string | undefined,
  input?: {
    readonly direction?: 'asc' | 'desc';
    readonly nulls?: 'first' | 'last';
    readonly role?: ExpectedIndexField['role'];
    readonly sourceKind?: ExpectedIndexField['sourceKind'];
    readonly formulaFieldId?: string;
    readonly formulaFunctionNames?: ReadonlyArray<string>;
    readonly formulaSkippedReasons?: ReadonlyArray<string>;
    readonly formulaPredicatePushdown?: ExpectedIndexField['formulaPredicatePushdown'];
  }
) => ExpectedIndexField | undefined;

const collectExpectedIndexCandidates = (
  table: Table,
  shape: TableQueryShape,
  resolveField: FieldResolver
): ReadonlyArray<ExpectedIndexCandidate> => {
  const candidates = new Map<string, ExpectedIndexCandidate>();
  const snapshot = shape.snapshot();
  const btreeFields = collectBtreeAccessPathFields(snapshot, resolveField);
  const compositeFields = snapshot.whereShape?.orDepth
    ? []
    : selectCompositeBtreeFields(btreeFields);

  if (compositeFields.length > 1) {
    addExpectedIndexCandidate(
      candidates,
      compositeFields,
      'btree',
      'Table query shape can use one composite btree index for filter and sort/group access'
    );
  }

  addWhereIndexCandidates(candidates, snapshot, {
    resolveField,
    btreeFilterFields: btreeFields.btreeFilterFields,
    compositeFields,
  });
  addOrderIndexCandidates(candidates, btreeFields.orderFields, compositeFields);
  addSearchIndexCandidates(candidates, table, snapshot, resolveField);
  return [...candidates.values()].filter((candidate) => candidate.fieldDbName);
};

const createFieldResolver = (table: Table): FieldResolver => {
  const fieldsById = new Map(table.getFields().map((field) => [field.id().toString(), field]));
  return (fieldId, input) => {
    if (!fieldId) return;
    const field = fieldsById.get(fieldId);
    if (!field) return;
    const dbFieldName = field.dbFieldName();
    if (dbFieldName.isErr()) return;
    const dbFieldNameValue = dbFieldName.value.value();
    if (dbFieldNameValue.isErr()) return;
    return {
      fieldId,
      fieldDbName: dbFieldNameValue.value,
      direction: input?.direction,
      ...(input?.nulls ? { nulls: input.nulls } : {}),
      role: input?.role,
      sourceKind: input?.sourceKind,
      formulaFieldId: input?.formulaFieldId,
      formulaFunctionNames: input?.formulaFunctionNames,
      formulaSkippedReasons: input?.formulaSkippedReasons,
      formulaPredicatePushdown: input?.formulaPredicatePushdown,
    };
  };
};

const addExpectedIndexCandidate = (
  candidates: Map<string, ExpectedIndexCandidate>,
  fields: ReadonlyArray<ExpectedIndexField | undefined>,
  kind: TableQueryIndexKind,
  reason: string,
  accessPathOverride?: ExpectedIndexCandidate['accessPath']
): void => {
  const resolvedFields = fields.filter((field): field is ExpectedIndexField =>
    Boolean(field?.fieldDbName)
  );
  if (resolvedFields.length === 0) return;
  const firstField = resolvedFields[0];
  const accessPath =
    accessPathOverride ?? (resolvedFields.length > 1 ? 'composite' : 'single_field');
  const key = `${kind}:${accessPath}:${resolvedFields
    .map(
      (field) =>
        `${field.fieldDbName}:${field.direction ?? ''}:${field.role ?? ''}:${
          field.sourceKind ?? ''
        }`
    )
    .join('|')}`;
  candidates.set(key, {
    fieldId: firstField?.fieldId,
    fieldDbName: firstField?.fieldDbName,
    fields: resolvedFields,
    kind,
    accessPath,
    reason,
  });
};

export const collectBtreeAccessPathFields = (
  snapshot: ReturnType<TableQueryShape['snapshot']>,
  resolveField: FieldResolver
) => {
  const btreeFilterFields =
    snapshot.whereShape?.fields
      .filter((field) =>
        ['equality', 'range', 'selection', 'empty', 'link'].includes(field.operatorFamily)
      )
      .map((field) =>
        resolveField(field.fieldId, {
          role: field.sourceKind === 'formula_source' ? 'formula_source' : 'filter',
          sourceKind: field.sourceKind,
          formulaFieldId: field.formula?.formulaFieldId,
          formulaFunctionNames: field.formula?.functionNames,
          formulaSkippedReasons: field.formula?.skippedReasons,
          formulaPredicatePushdown: field.formula?.predicatePushdown,
        })
      )
      .filter((field): field is ExpectedIndexField => Boolean(field?.fieldDbName)) ?? [];
  const equalityFilterFields =
    snapshot.whereShape?.fields
      .filter((field) => ['equality', 'selection', 'link'].includes(field.operatorFamily))
      .map((field) =>
        resolveField(field.fieldId, {
          role: field.sourceKind === 'formula_source' ? 'formula_source' : 'filter',
          sourceKind: field.sourceKind,
          formulaFieldId: field.formula?.formulaFieldId,
          formulaFunctionNames: field.formula?.functionNames,
          formulaSkippedReasons: field.formula?.skippedReasons,
          formulaPredicatePushdown: field.formula?.predicatePushdown,
        })
      )
      .filter((field): field is ExpectedIndexField => Boolean(field?.fieldDbName)) ?? [];
  const rangeFilterFields =
    snapshot.whereShape?.fields
      .filter((field) => field.operatorFamily === 'range')
      .map((field) =>
        resolveField(field.fieldId, {
          role: field.sourceKind === 'formula_source' ? 'formula_source' : 'filter',
          sourceKind: field.sourceKind,
          formulaFieldId: field.formula?.formulaFieldId,
          formulaFunctionNames: field.formula?.functionNames,
          formulaSkippedReasons: field.formula?.skippedReasons,
          formulaPredicatePushdown: field.formula?.predicatePushdown,
        })
      )
      .filter((field): field is ExpectedIndexField => Boolean(field?.fieldDbName)) ?? [];
  const orderShapeFields = snapshot.orderShape?.fields ?? [];
  const explicitOrderFields = orderShapeFields
    .filter((field) => (field.fieldId || field.systemColumn) && field.source !== 'tieBreaker')
    .map((field) =>
      field.fieldId
        ? resolveField(field.fieldId, {
            direction: field.direction,
            nulls: field.nulls,
            role: field.source === 'group' ? 'group' : 'sort',
          })
        : field.systemColumn
          ? {
              fieldDbName: field.systemColumn,
              direction: field.direction,
              ...(field.nulls ? { nulls: field.nulls } : {}),
              role: field.source === 'group' ? 'group' : 'sort',
            }
          : undefined
    )
    .filter((field): field is ExpectedIndexField => Boolean(field?.fieldDbName));
  // Filtered list pages are ordered by the shape's tie-breakers (view row
  // order, then __auto_number). Equality predicates plus that order is what
  // lets one composite btree return the page without scanning, so keep them
  // for list-shaped queries instead of dropping every tie-breaker.
  const includeTieBreakers =
    equalityFilterFields.length > 0 &&
    (snapshot.queryKind === 'filter' ||
      snapshot.queryKind === 'recordList' ||
      snapshot.queryKind === 'sort');
  const tieBreakerOrderFields = includeTieBreakers
    ? orderShapeFields
        .filter((field) => field.source === 'tieBreaker' && field.systemColumn)
        .map((field) => ({
          fieldDbName: field.systemColumn!,
          direction: field.direction,
          role: 'sort' as const,
        }))
    : [];
  const orderFields = [...explicitOrderFields, ...tieBreakerOrderFields];
  return {
    btreeFilterFields,
    equalityFilterFields,
    rangeFilterFields,
    orderFields,
  };
};

type WhereIndexContext = {
  readonly resolveField: FieldResolver;
  readonly btreeFilterFields: ReadonlyArray<ExpectedIndexField>;
  readonly compositeFields: ReadonlyArray<ExpectedIndexField>;
};

const addWhereIndexCandidates = (
  candidates: Map<string, ExpectedIndexCandidate>,
  snapshot: TableQueryShapeInput,
  input: WhereIndexContext
): void => {
  for (const field of snapshot.whereShape?.fields ?? []) {
    addFormulaExpressionIndexCandidate(candidates, field, input.resolveField);
    if (field.operatorFamily === 'text_contains' || field.operatorFamily === 'text_prefix') {
      addTextWhereIndexCandidate(candidates, field, input.resolveField);
    } else if (
      ['equality', 'range', 'selection', 'empty', 'link', 'formula_result'].includes(
        field.operatorFamily
      )
    ) {
      addBtreeWhereIndexCandidate(candidates, field, input);
    }
  }
};

const addTextWhereIndexCandidate = (
  candidates: Map<string, ExpectedIndexCandidate>,
  field: TableQueryWhereFieldShape,
  resolveField: FieldResolver
): void => {
  const contains = field.operatorFamily === 'text_contains';
  const formulaSource = field.sourceKind === 'formula_source';
  const resolved = resolveField(field.fieldId, {
    role: formulaSource ? 'formula_source' : contains ? 'search' : 'filter',
    sourceKind: field.sourceKind,
    formulaFieldId: field.formula?.formulaFieldId,
    formulaFunctionNames: field.formula?.functionNames,
    formulaSkippedReasons: field.formula?.skippedReasons,
    formulaPredicatePushdown: field.formula?.predicatePushdown,
  });
  const reason = formulaSource
    ? contains
      ? 'Formula source text lookup can use trigram index'
      : 'Formula source prefix lookup can use btree index'
    : contains
      ? 'Text contains filter can use trigram index'
      : 'Text prefix filter can use btree index';
  addExpectedIndexCandidate(candidates, [resolved], contains ? 'gin_trgm' : 'btree', reason);
};

const addBtreeWhereIndexCandidate = (
  candidates: Map<string, ExpectedIndexCandidate>,
  field: TableQueryWhereFieldShape,
  input: WhereIndexContext
): void => {
  const role =
    field.sourceKind === 'formula_result' || field.sourceKind === 'formula_expression'
      ? field.sourceKind
      : 'filter';
  const resolved =
    input.btreeFilterFields.find((candidate) => candidate.fieldId === field.fieldId) ??
    input.resolveField(field.fieldId, {
      role,
      sourceKind: field.sourceKind,
      formulaFieldId: field.formula?.formulaFieldId,
      formulaFunctionNames: field.formula?.functionNames,
      formulaSkippedReasons: field.formula?.skippedReasons,
      formulaPredicatePushdown: field.formula?.predicatePushdown,
    });
  if (isCoveredByCompositeCandidate(resolved, input.compositeFields)) return;
  const reason =
    field.sourceKind === 'formula_expression'
      ? 'Formula expression filter can use a validated expression index'
      : field.sourceKind === 'formula_result'
        ? 'Formula result filter can use btree index'
        : 'Filter predicate can use btree index';
  addExpectedIndexCandidate(
    candidates,
    [resolved],
    'btree',
    reason,
    field.sourceKind === 'formula_expression' ? 'expression' : undefined
  );
};

const addFormulaExpressionIndexCandidate = (
  candidates: Map<string, ExpectedIndexCandidate>,
  field: TableQueryWhereFieldShape,
  resolveField: FieldResolver
): void => {
  const formula = field.formula;
  if (!formula?.stable || !formula.sqlTranslatable) return;
  if (!formula.expressionIndexable) return;
  if (!formula.candidateIndexes.includes('btree')) return;
  const resolved = resolveField(formula.formulaFieldId, {
    role: 'formula_expression',
    sourceKind: 'formula_expression',
    formulaFieldId: formula.formulaFieldId,
    formulaFunctionNames: formula.functionNames,
    formulaSkippedReasons: [
      ...formula.skippedReasons,
      ...(formula.expressionIndexSkippedReasons ?? []),
    ],
    formulaPredicatePushdown: formula.predicatePushdown,
  });
  addExpectedIndexCandidate(
    candidates,
    [resolved],
    'btree',
    'Formula field can use a validated expression index',
    'expression'
  );
};

const addOrderIndexCandidates = (
  candidates: Map<string, ExpectedIndexCandidate>,
  orderFields: ReadonlyArray<ExpectedIndexField>,
  compositeFields: ReadonlyArray<ExpectedIndexField>
): void => {
  for (const field of orderFields) {
    if (!isCoveredByCompositeCandidate(field, compositeFields)) {
      addExpectedIndexCandidate(
        candidates,
        [field],
        'btree',
        'Sort or group field can use btree index'
      );
    }
  }
};

const addSearchIndexCandidates = (
  candidates: Map<string, ExpectedIndexCandidate>,
  table: Table,
  snapshot: ReturnType<TableQueryShape['snapshot']>,
  resolveField: FieldResolver
): void => {
  if (!snapshot.searchShape) return;
  if (snapshot.queryKind === 'search' && snapshot.searchShape.allFields) return;
  const selectedFieldIds = new Set(
    [
      ...(snapshot.whereShape?.fields.map((field) => field.fieldId) ?? []),
      ...(snapshot.searchShape.searchedFieldIds ?? []),
    ].filter((fieldId): fieldId is string => Boolean(fieldId))
  );
  const searchFields = snapshot.searchShape.allFields
    ? table.getFields()
    : table.getFields().filter((field) => selectedFieldIds.has(field.id().toString()));
  for (const field of searchFields) {
    addExpectedIndexCandidate(
      candidates,
      [resolveField(field.id().toString(), { role: 'search' })],
      'gin_trgm',
      'Search field can use trigram index'
    );
  }
};

const selectCompositeBtreeFields = (input: {
  readonly equalityFilterFields: ReadonlyArray<ExpectedIndexField>;
  readonly rangeFilterFields: ReadonlyArray<ExpectedIndexField>;
  readonly orderFields: ReadonlyArray<ExpectedIndexField>;
}): ReadonlyArray<ExpectedIndexField> => {
  const fields = [
    ...input.equalityFilterFields,
    ...(input.orderFields.length > 0 ? input.orderFields : input.rangeFilterFields.slice(0, 1)),
  ];
  return dedupeFields(fields).slice(0, 3);
};

const dedupeFields = (
  fields: ReadonlyArray<ExpectedIndexField>
): ReadonlyArray<ExpectedIndexField> => {
  const seen = new Set<string>();
  return fields.filter((field) => {
    const key = field.fieldDbName ?? field.fieldId;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const isCoveredByCompositeCandidate = (
  field: ExpectedIndexField | undefined,
  compositeFields: ReadonlyArray<ExpectedIndexField>
): boolean => {
  if (!field?.fieldDbName || compositeFields.length <= 1) return false;
  return compositeFields.some((candidate) => candidate.fieldDbName === field.fieldDbName);
};

const hasMatchingIndex = (
  keys: readonly IndexKeyRow[],
  candidate: ExpectedIndexCandidate
): boolean => {
  const first = keys[0];
  if (!first.usable || first.partial || candidate.accessPath === 'expression') return false;
  if (candidate.kind === 'gin_trgm') {
    return (
      first.method === 'gin' &&
      keys.some((key) => key.column === candidate.fieldDbName && key.opclass === 'gin_trgm_ops')
    );
  }
  if (first.method !== 'btree') return false;
  return coversBtree(keys, candidate.fields);
};

const coversBtree = (keys: readonly IndexKeyRow[], fields: readonly ExpectedIndexField[]) => {
  // One backwards scan reverses every ordering key. Equality prefixes have no order.
  let reverse: boolean | undefined;
  for (const [i, field] of fields.entries()) {
    const key = keys[i];
    if (!key?.standard || key.column !== field.fieldDbName) return false;
    if (!field.direction) continue;
    const backwards = key.descending !== (field.direction === 'desc');
    const first = field.nulls ? field.nulls === 'first' : field.direction === 'desc';
    if (key.nulls_first !== (first !== backwards) || (reverse != null && reverse !== backwards))
      return false;
    reverse = backwards;
  }
  return true;
};

const collectGeneratedTextIndexes = (indexes: IndexKeyRow[][]) =>
  indexes.flatMap(([key]) => {
    if (
      key.method !== 'gin' ||
      key.partial ||
      !isManagedSearchIndexName(key.name) ||
      key.name.startsWith(MANAGED_SCOPED_SEARCH_INDEX_PREFIX) ||
      !['gin_bigm_ops', 'gin_trgm_ops'].includes(key.opclass)
    )
      return [];
    return [
      {
        kind: key.opclass === 'gin_bigm_ops' ? ('gin_bigm' as const) : ('gin_trgm' as const),
        accessPath: 'generated_text' as const,
        valid: key.usable,
        name: key.name,
      },
    ];
  });
