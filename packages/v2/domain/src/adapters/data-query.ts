import {
  generateAppQueryArtifacts,
  parseDataQueryManifest,
  serializeDataQueryManifest,
  type DataQueryAggregateEntry,
  type DataQueryAggregateV4,
  type DataQueryDefinitionInput,
  type DataQueryFieldProjectionV2,
  type DataQueryFilter,
  type DataQueryFilterLeaf,
  type DataQueryManifest,
  type DataQueryParameterDefinition,
  type DataQueryPredicateV5,
  type DataQueryRecordsProjection,
  type DataQueryRelation,
  type DataQueryRelationStatistic,
  type DataQueryRelationV3,
  type DataQuerySort,
} from '@teable/v2-data-query';
import type {
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledQueryIR,
  DomainBindings,
  DomainDiagnostic,
  EntityBinding,
  QueryParamIR,
  QueryPredicateIR,
} from '../core/types';
import { preAllocateDomainIds } from './v2-shared';

export type EmittedDataQueryArtifacts = {
  readonly manifest: DataQueryManifest;
  readonly yaml: string;
  readonly clientTs: string;
  readonly definitions: Readonly<Record<string, DataQueryDefinitionInput>>;
};

type RelationSpecMap = Record<
  string,
  { linkFieldId: string; tableId: string; filter?: DataQueryFilter }
>;

function toNonEmptyTuple<T>(items: ReadonlyArray<T>, label: string): [T, ...T[]] {
  const [first, ...rest] = items;
  if (first === undefined) {
    throw new Error(`${label} requires at least one item`);
  }
  return [first, ...rest];
}

function normalizeFilterLiteral(value: unknown): string | number | boolean | null {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return value;
  }
  return String(value ?? '');
}

function buildFilterLeafFromFieldId(
  fieldId: string,
  p: QueryPredicateIR,
  paramMap: ReadonlyMap<string, QueryParamIR>
): DataQueryFilterLeaf {
  const isOptional = Boolean(p.optional || (p.paramName && paramMap.get(p.paramName)?.optional));
  return {
    fieldId,
    operator: p.operator,
    value: p.paramName
      ? ({ type: 'parameter', name: p.paramName } as const)
      : normalizeFilterLiteral(p.value),
    ...(isOptional ? { optional: true } : {}),
  };
}

function toFilterLeaf(
  p: QueryPredicateIR,
  bindings: DomainBindings,
  paramMap: ReadonlyMap<string, QueryParamIR>
): DataQueryFilterLeaf {
  const fieldId = bindings.entities[p.entity]?.fields[p.field];
  if (!fieldId) throw new Error(`Unknown bound field '${p.entity}.${p.field}' in query filter`);
  return buildFilterLeafFromFieldId(fieldId, p, paramMap);
}

function buildMetricFilter(
  filterPredicates: ReadonlyArray<QueryPredicateIR> | undefined,
  binding: EntityBinding,
  entityName: string,
  paramMap: ReadonlyMap<string, QueryParamIR>
): DataQueryFilter | undefined {
  if (!filterPredicates || filterPredicates.length === 0) return undefined;
  const leaves: DataQueryFilterLeaf[] = filterPredicates.map((p) => {
    const fieldId = binding.fields[p.field];
    if (!fieldId) {
      throw new Error(`Unknown bound field '${entityName}.${p.field}' in metric filter`);
    }
    return buildFilterLeafFromFieldId(fieldId, p, paramMap);
  });
  return leaves.length === 1 ? leaves[0] : { conjunction: 'and' as const, items: leaves };
}

function ensureRelationEntry(
  relations: RelationSpecMap,
  relationName: string,
  targetEntity: string,
  rootEntityName: string,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  queryName: string
): EntityBinding {
  const relFieldId = rootBinding.fields[relationName];
  const targetBinding = bindings.entities[targetEntity];
  if (!relFieldId || !targetBinding) {
    throw new Error(`Invalid relation '${relationName}' on '${rootEntityName}' in '${queryName}'`);
  }
  if (!relations[relationName]) {
    relations[relationName] = { linkFieldId: relFieldId, tableId: targetBinding.tableId };
  }
  return targetBinding;
}

function buildFilterAndRelations(
  q: CompiledQueryIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap,
  paramMap: ReadonlyMap<string, QueryParamIR>
): {
  readonly v12Filter: DataQueryFilter | undefined;
  readonly v5Filter: DataQueryPredicateV5 | undefined;
  readonly hasRelationWhere: boolean;
} {
  const v12RootItems: DataQueryFilter[] = [];
  const v5RootItems: DataQueryPredicateV5[] = [];
  const relationBuckets = new Map<string, DataQueryFilterLeaf[]>();

  for (const p of q.where) {
    const leaf = toFilterLeaf(p, bindings, paramMap);
    if (!p.relation) {
      v12RootItems.push(leaf);
      v5RootItems.push(leaf);
      continue;
    }
    ensureRelationEntry(
      relations,
      p.relation,
      p.entity,
      q.fromEntity,
      rootBinding,
      bindings,
      q.name
    );
    const list = relationBuckets.get(p.relation) ?? [];
    list.push(leaf);
    relationBuckets.set(p.relation, list);
  }

  for (const [relName, items] of relationBuckets) {
    relations[relName]!.filter = items.length === 1 ? items[0] : { conjunction: 'and', items };
    v5RootItems.push({ relation: relName, quantifier: 'any' });
  }

  return {
    v12Filter:
      v12RootItems.length > 0 ? { conjunction: 'and' as const, items: v12RootItems } : undefined,
    v5Filter:
      v5RootItems.length > 0 ? { conjunction: 'and' as const, items: v5RootItems } : undefined,
    hasRelationWhere: relationBuckets.size > 0,
  };
}

function buildSortItems(
  q: CompiledQueryIR,
  rootEntity: CompiledEntityIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap
): DataQuerySort[] | undefined {
  if (q.sort.length === 0) return undefined;
  return q.sort.map((s) => {
    if (s.relation) {
      const linkField = rootEntity.fields.find((f) => f.logicalName === s.relation);
      const targetName = linkField?.link?.targetEntity;
      if (!targetName) {
        throw new Error(`Unknown relation sort '${s.relation}.${s.field}' in query '${q.name}'`);
      }
      const targetBinding = ensureRelationEntry(
        relations,
        s.relation,
        targetName,
        q.fromEntity,
        rootBinding,
        bindings,
        q.name
      );
      const targetFieldId = targetBinding.fields[s.field];
      if (!targetFieldId) {
        throw new Error(`Unknown relation sort '${s.relation}.${s.field}' in query '${q.name}'`);
      }
      return { source: s.relation, fieldId: targetFieldId, order: s.order };
    }
    const fieldId = rootBinding.fields[s.field];
    if (!fieldId) throw new Error(`Unknown sort field '${q.fromEntity}.${s.field}' in '${q.name}'`);
    return { fieldId, order: s.order };
  });
}

function buildRecordsSelect(
  q: CompiledQueryIR,
  rootEntity: CompiledEntityIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap
): [DataQueryRecordsProjection, ...DataQueryRecordsProjection[]] {
  const selectItems: DataQueryRecordsProjection[] = q.select.map((s) => {
    if (s.relation) {
      const targetBinding = ensureRelationEntry(
        relations,
        s.relation,
        s.entity,
        q.fromEntity,
        rootBinding,
        bindings,
        q.name
      );
      const targetFieldId = targetBinding.fields[s.field];
      if (!targetFieldId) {
        throw new Error(`Invalid relation '${s.relation}.${s.field}' in query '${q.name}'`);
      }
      return { source: s.relation, fieldId: targetFieldId, alias: s.alias };
    }
    const fieldId = rootBinding.fields[s.field];
    if (!fieldId)
      throw new Error(`Unknown field '${q.fromEntity}.${s.field}' in query '${q.name}'`);
    return { fieldId, alias: s.alias };
  });

  if (selectItems.length === 0) {
    selectItems.push({ fieldId: rootBinding.primaryFieldId, alias: rootEntity.primaryFieldName });
  }
  if (!selectItems.some((item) => item.alias === 'id')) {
    selectItems.unshift({ system: 'id', alias: 'id' });
  }
  return toNonEmptyTuple(selectItems, `Query '${q.name}' select`);
}

function resolveAggregateRelationBinding(params: {
  readonly q: CompiledQueryIR;
  readonly rootEntity: CompiledEntityIR;
  readonly rootBinding: EntityBinding;
  readonly bindings: DomainBindings;
  readonly relations: RelationSpecMap;
  readonly relationName: string;
  readonly entityHint?: string;
}): { readonly targetName: string; readonly targetBinding: EntityBinding } {
  const { q, rootEntity, rootBinding, bindings, relations, relationName, entityHint } = params;
  const targetName =
    entityHint ?? rootEntity.fields.find((f) => f.logicalName === relationName)?.link?.targetEntity;
  if (!targetName) {
    throw new Error(`Invalid relation '${relationName}' on '${q.fromEntity}' in '${q.name}'`);
  }
  const targetBinding = ensureRelationEntry(
    relations,
    relationName,
    targetName,
    q.fromEntity,
    rootBinding,
    bindings,
    q.name
  );
  return { targetName, targetBinding };
}

function buildAggregateGroupBy(
  q: CompiledQueryIR,
  rootEntity: CompiledEntityIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap
): DataQueryFieldProjectionV2[] {
  return q.groupBy.map((g) => {
    if (g.relation) {
      const { targetName, targetBinding } = resolveAggregateRelationBinding({
        q,
        rootEntity,
        rootBinding,
        bindings,
        relations,
        relationName: g.relation,
        entityHint: g.entity,
      });
      const fieldId = targetBinding.fields[g.field];
      if (!fieldId) {
        throw new Error(`Unknown bound groupBy field '${targetName}.${g.field}' in '${q.name}'`);
      }
      return { source: g.relation, fieldId, alias: g.alias };
    }
    const fieldId = rootBinding.fields[g.field];
    if (!fieldId) {
      throw new Error(`Unknown bound groupBy field '${q.fromEntity}.${g.field}' in '${q.name}'`);
    }
    return { fieldId, alias: g.alias };
  });
}

function toRelationStat(
  func: CompiledQueryIR['aggregates'][number]['func']
): DataQueryRelationStatistic {
  return func;
}

function buildAggregateMetrics(
  q: CompiledQueryIR,
  rootEntity: CompiledEntityIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap,
  paramMap: ReadonlyMap<string, QueryParamIR>
): [DataQueryAggregateV4, ...DataQueryAggregateV4[]] {
  const metrics: DataQueryAggregateV4[] = q.aggregates.map((agg) => {
    if (agg.relation) {
      const { targetName, targetBinding } = resolveAggregateRelationBinding({
        q,
        rootEntity,
        rootBinding,
        bindings,
        relations,
        relationName: agg.relation,
        entityHint: agg.entity,
      });
      const metricFilter = buildMetricFilter(agg.filter, targetBinding, targetName, paramMap);
      const fieldId =
        agg.field && agg.func !== 'count' ? targetBinding.fields[agg.field] : undefined;
      if (agg.field && agg.func !== 'count' && !fieldId) {
        throw new Error(`Unknown aggregate field '${targetName}.${agg.field}'`);
      }
      return {
        source: agg.relation,
        ...(fieldId ? { fieldId } : {}),
        statisticFunc: toRelationStat(agg.func),
        alias: agg.alias,
        ...(metricFilter ? { filter: metricFilter } : {}),
      };
    }
    const fieldId = agg.field ? rootBinding.fields[agg.field] : rootBinding.primaryFieldId;
    if (!fieldId) throw new Error(`Unknown aggregate field '${q.fromEntity}.${agg.field}'`);
    const metricFilter = buildMetricFilter(agg.filter, rootBinding, q.fromEntity, paramMap);
    return {
      fieldId,
      statisticFunc: agg.func,
      alias: agg.alias,
      ...(metricFilter ? { filter: metricFilter } : {}),
    };
  });
  return toNonEmptyTuple(metrics, `Query '${q.name}' aggregates`);
}

function buildSimpleAggregateMetrics(
  q: CompiledQueryIR,
  rootEntity: CompiledEntityIR,
  rootBinding: EntityBinding,
  bindings: DomainBindings,
  relations: RelationSpecMap
): [DataQueryAggregateEntry, ...DataQueryAggregateEntry[]] {
  const entries: DataQueryAggregateEntry[] = q.aggregates.map((agg) => {
    if (agg.relation) {
      const { targetName, targetBinding } = resolveAggregateRelationBinding({
        q,
        rootEntity,
        rootBinding,
        bindings,
        relations,
        relationName: agg.relation,
        entityHint: agg.entity,
      });
      const fieldId =
        agg.field && agg.func !== 'count' ? targetBinding.fields[agg.field] : undefined;
      if (agg.field && agg.func !== 'count' && !fieldId) {
        throw new Error(`Unknown aggregate field '${targetName}.${agg.field}'`);
      }
      return {
        source: agg.relation,
        ...(fieldId ? { fieldId } : {}),
        statisticFunc: toRelationStat(agg.func),
        alias: agg.alias,
      };
    }
    const fieldId = agg.field ? rootBinding.fields[agg.field] : rootBinding.primaryFieldId;
    if (!fieldId) throw new Error(`Unknown aggregate field '${q.fromEntity}.${agg.field}'`);
    return {
      fieldId,
      statisticFunc: agg.func,
      alias: agg.alias,
    };
  });
  return toNonEmptyTuple(entries, `Query '${q.name}' aggregates`);
}

function collectUsedParameters(
  q: CompiledQueryIR
): Record<string, DataQueryParameterDefinition> | undefined {
  const referencedParams = new Set(
    [...q.where, ...q.aggregates.flatMap((a) => a.filter ?? [])]
      .map((w) => w.paramName)
      .filter((name): name is string => Boolean(name))
  );
  const usedParams = q.params.filter((p) => referencedParams.has(p.name));
  return usedParams.length > 0
    ? Object.fromEntries(usedParams.map((p) => [p.name, { type: p.type }]))
    : undefined;
}

function buildCommonQueryFields(params: {
  readonly rootBinding: EntityBinding;
  readonly parameters: Record<string, DataQueryParameterDefinition> | undefined;
  readonly sort: DataQuerySort[] | undefined;
  readonly q: CompiledQueryIR;
}) {
  const { rootBinding, parameters, sort, q } = params;
  return {
    tableId: rootBinding.tableId,
    ...(parameters ? { parameters } : {}),
    ...(sort ? { sort } : {}),
    ...(q.limit ? { page: { limit: q.limit } } : {}),
  };
}

function toRelationsV3(
  relations: RelationSpecMap
): Record<string, DataQueryRelationV3> | undefined {
  if (Object.keys(relations).length === 0) return undefined;
  return relations;
}

function toRelationsV2(relations: RelationSpecMap): Record<string, DataQueryRelation> | undefined {
  if (Object.keys(relations).length === 0) return undefined;
  return relations;
}

function buildAggregateDefinition(params: {
  readonly q: CompiledQueryIR;
  readonly rootEntity: CompiledEntityIR;
  readonly rootBinding: EntityBinding;
  readonly bindings: DomainBindings;
  readonly relations: RelationSpecMap;
  readonly paramMap: ReadonlyMap<string, QueryParamIR>;
  readonly parameters: Record<string, DataQueryParameterDefinition> | undefined;
  readonly v12Filter: DataQueryFilter | undefined;
  readonly v5Filter: DataQueryPredicateV5 | undefined;
  readonly sort: DataQuerySort[] | undefined;
  readonly hasRelationWhere: boolean;
}): DataQueryDefinitionInput {
  const {
    q,
    rootEntity,
    rootBinding,
    bindings,
    relations,
    paramMap,
    parameters,
    v12Filter,
    v5Filter,
    sort,
    hasRelationWhere,
  } = params;
  const groupBy = buildAggregateGroupBy(q, rootEntity, rootBinding, bindings, relations);
  const aggregates = buildAggregateMetrics(
    q,
    rootEntity,
    rootBinding,
    bindings,
    relations,
    paramMap
  );
  const hasMetricFilter = q.aggregates.some((a) => Boolean(a.filter && a.filter.length > 0));
  const common = buildCommonQueryFields({ rootBinding, parameters, sort, q });
  const relV3 = toRelationsV3(relations);
  const relV2 = toRelationsV2(relations);

  if (hasRelationWhere) {
    return {
      ...common,
      version: 5,
      ...(v5Filter ? { filter: v5Filter } : {}),
      ...(relV3 ? { relations: relV3 } : {}),
      kind: 'aggregate',
      ...(groupBy.length > 0 ? { groupBy } : {}),
      aggregates,
    } satisfies DataQueryDefinitionInput;
  }
  if (hasMetricFilter) {
    return {
      ...common,
      version: 4,
      ...(v12Filter ? { filter: v12Filter } : {}),
      ...(relV3 ? { relations: relV3 } : {}),
      kind: 'aggregate',
      ...(groupBy.length > 0 ? { groupBy } : {}),
      aggregates,
    } satisfies DataQueryDefinitionInput;
  }
  const simpleAggregates = buildSimpleAggregateMetrics(
    q,
    rootEntity,
    rootBinding,
    bindings,
    relations
  );
  if (relV2) {
    return {
      ...common,
      version: 2,
      ...(v12Filter ? { filter: v12Filter } : {}),
      relations: relV2,
      kind: 'aggregate',
      ...(groupBy.length > 0 ? { groupBy } : {}),
      aggregates: simpleAggregates,
    } satisfies DataQueryDefinitionInput;
  }
  return {
    ...common,
    version: 1,
    ...(v12Filter ? { filter: v12Filter } : {}),
    kind: 'aggregate',
    ...(groupBy.length > 0 ? { groupBy } : {}),
    aggregates: simpleAggregates,
  } satisfies DataQueryDefinitionInput;
}

function buildQueryDefinition(
  q: CompiledQueryIR,
  ir: CompiledDomainIR,
  bindings: DomainBindings
): DataQueryDefinitionInput {
  const rootEntity = ir.entities.find((e) => e.name === q.fromEntity);
  const rootBinding = bindings.entities[q.fromEntity];
  if (!rootEntity || !rootBinding) throw new Error(`Unknown bound entity '${q.fromEntity}'`);

  const relations: RelationSpecMap = {};
  const paramMap = new Map(q.params.map((p) => [p.name, p]));
  const selectItems =
    q.kind === 'records'
      ? buildRecordsSelect(q, rootEntity, rootBinding, bindings, relations)
      : undefined;
  const { v12Filter, v5Filter, hasRelationWhere } = buildFilterAndRelations(
    q,
    rootBinding,
    bindings,
    relations,
    paramMap
  );
  const sort = buildSortItems(q, rootEntity, rootBinding, bindings, relations);
  const parameters = collectUsedParameters(q);

  if (q.kind === 'records') {
    const common = buildCommonQueryFields({ rootBinding, parameters, sort, q });
    const relV3 = toRelationsV3(relations);
    const relV2 = toRelationsV2(relations);
    if (hasRelationWhere) {
      return {
        ...common,
        version: 5,
        ...(v5Filter ? { filter: v5Filter } : {}),
        ...(relV3 ? { relations: relV3 } : {}),
        kind: 'records',
        select: selectItems!,
      } satisfies DataQueryDefinitionInput;
    }
    if (relV2) {
      return {
        ...common,
        version: 2,
        ...(v12Filter ? { filter: v12Filter } : {}),
        relations: relV2,
        kind: 'records',
        select: selectItems!,
      } satisfies DataQueryDefinitionInput;
    }
    return {
      ...common,
      version: 1,
      ...(v12Filter ? { filter: v12Filter } : {}),
      kind: 'records',
      select: selectItems!,
    } satisfies DataQueryDefinitionInput;
  }

  return buildAggregateDefinition({
    q,
    rootEntity,
    rootBinding,
    bindings,
    relations,
    paramMap,
    parameters,
    v12Filter,
    v5Filter,
    sort,
    hasRelationWhere,
  });
}

export function emitDataQueryManifest(
  ir: CompiledDomainIR,
  bindings: DomainBindings
): EmittedDataQueryArtifacts {
  const definitions: Record<string, DataQueryDefinitionInput> = {};
  const manifestQueries: Record<
    string,
    { mode: 'structured'; definition: DataQueryDefinitionInput }
  > = {};

  for (const q of ir.queries) {
    const def = buildQueryDefinition(q, ir, bindings);
    definitions[q.name] = def;
    manifestQueries[q.name] = { mode: 'structured', definition: def };
  }

  const parsed = parseDataQueryManifest({ schemaVersion: 1, queries: manifestQueries });
  if (parsed.isErr()) throw new Error(`Invalid DataQueryManifest: ${parsed.error.message}`);

  const yaml = serializeDataQueryManifest(parsed.value);
  const clientRes = generateAppQueryArtifacts(parsed.value);
  if (clientRes.isErr())
    throw new Error(`generateAppQueryArtifacts failed: ${clientRes.error.message}`);

  return { manifest: parsed.value, yaml, clientTs: clientRes.value.module, definitions };
}

/** Dry-validates all compiled queries against DataQueryManifest schemas using synthetic IDs. */
export function validateDomainDataQueries(ir: CompiledDomainIR): ReadonlyArray<DomainDiagnostic> {
  if (ir.queries.length === 0) return [];
  const preAlloc = preAllocateDomainIds(ir);
  const syntheticBindings: DomainBindings = {
    modelName: ir.modelName,
    entities: Object.fromEntries(
      ir.entities.map((e) => {
        const entry = preAlloc.get(e.name)!;
        return [
          e.name,
          {
            tableId: entry.tableId,
            primaryFieldId: entry.primaryFieldId,
            writeMode: e.writeMode,
            fields: entry.fieldIds,
            fieldMeta: Object.fromEntries(
              e.fields.map((f) => [
                f.logicalName,
                {
                  type: f.type,
                  ...(f.choices ? { choices: f.choices } : {}),
                  ...(f.formula ? { formulaExpression: f.formula.expression } : {}),
                },
              ])
            ),
            views: {},
          },
        ];
      })
    ),
    queries: {},
    workflows: {},
    routines: {},
  };
  try {
    emitDataQueryManifest(ir, syntheticBindings);
    return [];
  } catch (err) {
    return [
      {
        code: 'INVALID_DATA_QUERY_MANIFEST',
        path: 'Query',
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}
