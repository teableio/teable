import {
  ConditionalLookupField,
  FieldType,
  LookupField,
  type ConditionalRollupField,
  type DomainError,
  type Field,
  type FieldConditionDTO,
  type LinkField,
  type Table,
} from '@teable/v2-core';
import { err, ok, type Result } from 'neverthrow';

import {
  TableQueryObservationWindow,
  type TableQueryRelationKind,
  type TableQueryRelationShape,
} from './domain';
import {
  buildShape,
  parseFilterStats,
  parseSortFields,
  type ParsedFilterLeaf,
} from './queryConfigShape';

export type RelationFieldConfigObservationInput = {
  readonly sourceTable: Table;
  readonly targetTable: Table;
  readonly fieldId: string;
  readonly spaceId?: string;
  readonly now: Date;
};

type RelationConfig = {
  readonly relationKind: TableQueryRelationKind;
  readonly targetTableId: string;
  readonly targetBaseId?: string;
  readonly targetLookupFieldId: string;
  readonly condition?: FieldConditionDTO;
  readonly filterByViewId?: string;
};

export const buildRelationFieldConfigObservation = (
  input: RelationFieldConfigObservationInput
): Result<TableQueryObservationWindow | undefined, DomainError> => {
  const field = input.sourceTable
    .getFields()
    .find((candidate) => candidate.id().toString() === input.fieldId);
  if (!field || field.hasError().toBoolean() || field.isProvisionPending()) return ok(undefined);

  const relation = extractRelationConfig(field);
  const targetTableId = input.targetTable.id().toString();
  const sourceTableId = input.sourceTable.id().toString();
  if (
    !relation ||
    relation.targetTableId !== targetTableId ||
    (relation.targetBaseId && relation.targetBaseId !== input.targetTable.baseId().toString())
  ) {
    return ok(undefined);
  }

  const target = parseRelationTarget(input, relation);
  if (!target) return ok(undefined);
  const { filterStats, sortFields } = target;

  const relationShape: TableQueryRelationShape = {
    relationKind: relation.relationKind,
    sourceTableId,
    targetTableId,
    sourceFieldId: input.fieldId,
    targetLookupFieldId: relation.targetLookupFieldId,
    fieldReferenceCount: filterStats?.leaves.filter((leaf) => leaf.isFieldReference).length ?? 0,
    hasTargetFilter: Boolean(filterStats),
    hasTargetSort: sortFields.length > 0,
    limitBucket: bucketLimit(relation.condition?.limit),
  };

  const shape = buildShape(input.targetTable, filterStats, sortFields, relationShape, undefined);
  if (shape.isErr()) return err(shape.error);

  return TableQueryObservationWindow.create({
    spaceId: input.spaceId,
    baseId: input.targetTable.baseId().toString(),
    tableId: input.targetTable.id().toString(),
    windowStart: floorDate(input.now, 300_000),
    windowSizeSeconds: 300,
    shape: shape.value,
    requestCount: 1,
    slowCount: 0,
    timeoutCount: 0,
    dbErrorCount: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
    sqlDiagnostics: [
      {
        source: 'relation_field_config',
        statementKind: 'RELATION_FIELD_CONFIG',
        fingerprint: `relation_field_config:${relation.relationKind}:${sourceTableId}:${input.fieldId}:${shape.value.shapeHash()}`,
        parameterCount: 0,
        sampled: false,
      },
    ],
  });
};

function parseRelationTarget(input: RelationFieldConfigObservationInput, relation: RelationConfig) {
  const viewConfig = readTargetViewConfig(input.targetTable, relation.filterByViewId);
  if (!viewConfig) return undefined;
  const filter = mergeFilters(relation.condition?.filter, viewConfig.filter);
  const sort = relation.condition?.sort ?? viewConfig.sort;
  const selfRelation =
    input.sourceTable.id().equals(input.targetTable.id()) && relation.relationKind !== 'link';
  const filterStats = parseFilterStats(filter, selfRelation);
  const sortFields = parseSortFields(sort, 'sort');
  if (!filterStats && !sortFields.length) return undefined;
  const targetFields = availableFields(input.targetTable);
  if (!targetFields.has(relation.targetLookupFieldId)) return undefined;
  if (sortFields.some((item) => !item.fieldId || !targetFields.has(item.fieldId))) {
    return undefined;
  }
  if (
    filterStats &&
    !hasFilterFields(
      filterStats.leaves,
      targetFields,
      input.sourceTable,
      selfRelation || relation.relationKind === 'link'
    )
  ) {
    return undefined;
  }
  return { filterStats, sortFields };
}

function availableFields(table: Table) {
  const fields = new Set<string>();
  for (const field of table.getFields()) {
    if (!field.hasError().toBoolean() && !field.isProvisionPending()) {
      fields.add(field.id().toString());
    }
  }
  return fields;
}

function hasFilterFields(
  leaves: ReadonlyArray<ParsedFilterLeaf>,
  targetFields: Set<string>,
  sourceTable: Table,
  referencesTarget: boolean
) {
  // Link candidate filters run on the target without a separate host. Legacy
  // filters can reference the physical record ID on either side of a comparison.
  let hostFields = referencesTarget ? targetFields : undefined;
  for (const leaf of leaves) {
    if (leaf.fieldId !== '__id' && !targetFields.has(leaf.fieldId)) return false;
    if (!leaf.hostFieldId || leaf.hostFieldId === '__id') continue;
    hostFields ??= availableFields(sourceTable);
    if (!hostFields.has(leaf.hostFieldId)) return false;
  }
  return true;
}

const extractRelationConfig = (field: Field): RelationConfig | undefined => {
  if (field instanceof LookupField) {
    if (field.isPending()) return undefined;
    const options = field.lookupOptions();
    return {
      relationKind: 'lookup',
      targetTableId: options.foreignTableId().toString(),
      targetLookupFieldId: options.lookupFieldId().toString(),
      condition: options.condition()?.toDto(),
    };
  }
  if (field.type().equals(FieldType.link())) {
    const config = (field as LinkField).config();
    return {
      relationKind: 'link',
      targetTableId: config.foreignTableId().toString(),
      targetBaseId: config.baseId()?.toString(),
      targetLookupFieldId: config.lookupFieldId().toString(),
      condition: { filter: config.filter() },
      filterByViewId: config.filterByViewId()?.toString(),
    };
  }
  const lookup = field instanceof ConditionalLookupField;
  if (lookup && field.isPending()) return undefined;
  if (!lookup && !field.type().equals(FieldType.conditionalRollup())) return undefined;
  const config = lookup
    ? field.conditionalLookupOptions()
    : (field as ConditionalRollupField).config();
  return {
    relationKind: lookup ? 'conditional_lookup' : 'conditional_rollup',
    targetTableId: config.foreignTableId().toString(),
    targetBaseId: config.baseId()?.toString(),
    targetLookupFieldId: config.lookupFieldId().toString(),
    condition: config.condition().toDto(),
  };
};

const readTargetViewConfig = (
  targetTable: Table,
  viewId: string | null | undefined
): { readonly filter?: unknown; readonly sort?: unknown } | undefined => {
  if (!viewId) return {};
  const view = targetTable.getViewById(viewId);
  if (view.isErr()) return undefined;
  const defaults = view.value.queryDefaults();
  if (defaults.isErr()) return undefined;
  return {
    filter: defaults.value.filter(),
    sort: defaults.value.sort(),
  };
};

const mergeFilters = (left: unknown, right: unknown): unknown => {
  const leftFilter = normalizeFilter(left);
  const rightFilter = normalizeFilter(right);
  if (!leftFilter) return rightFilter;
  if (!rightFilter) return leftFilter;
  return {
    conjunction: 'and',
    filterSet: [leftFilter, rightFilter],
  };
};

const normalizeFilter = (filter: unknown): Record<string, unknown> | undefined => {
  if (!filter) return undefined;
  if (typeof filter === 'object' && !Array.isArray(filter))
    return filter as Record<string, unknown>;
  if (typeof filter !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(filter);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const bucketLimit = (limit: number | undefined): 'none' | 'small' | 'medium' | 'large' => {
  if (!limit) return 'none';
  if (limit <= 10) return 'small';
  if (limit <= 100) return 'medium';
  return 'large';
};

const floorDate = (date: Date, windowMs: number): Date =>
  new Date(Math.floor(date.getTime() / windowMs) * windowMs);
