import {
  CellValueMultiplicity,
  CellValueType,
  FormulaExpression,
  LinkRelationship,
  RollupExpression,
  isRollupFunctionSupportedForCellValueType,
  type FieldValueType,
} from '@teable/v2-core';
import * as Effect from 'effect/Effect';
import {
  isAuthActorValueRef,
  isAuthorityFilterGroup,
  type AuthorityFilterExprIR,
} from './authority-dsl';
import {
  compileInvariantIR,
  evaluateEntityInvariants,
  extractRejectionMeta,
  isRejectionClass,
  resolveEntityIdBrandName,
  type CompiledInvariantIR,
  type RejectionMeta,
} from './branded-invariants';
import { compileCronToRrules, compileCronToScheduleTiming } from './cron';
import { resolveEntityComputedSpecs, type DomainModelDef, type EntityDef } from './dsl';
import {
  extractLogicalFilterFieldNames,
  isComputedConditionalLookupDef,
  isComputedConditionalRollupDef,
  isLogicalFieldValueRef,
  isRichViewDef,
  isWritableFieldIR,
  type NormalizedLogicalFilterGroup,
  type NormalizedLogicalFilterItem,
  type RichViewDef,
} from './extended-fields-dsl';
import { isExternalEntity, type CrossBaseDependencyIR } from './external-entity';
import { isComputedLookupDef, isComputedRollupDef, isFormulaExpr } from './formula';
import { compileSagaIR } from './saga';
import {
  compileEntityFieldsFromSchema,
  extractBrandFromSchema,
  extractEntityIdBrand,
} from './schema-ast';
import type { DeclarativeStoryDef, StoryStepDef } from './story-bdd';
import { isPolicyDef, isTransitionCommandDef, type CompiledPolicyIR } from './transition-policy';
import {
  collectTreeSubtreeNodes,
  isArtifactDef,
  type CompiledArtifactIR,
  type CompiledTreeIR,
  type CompiledTreeNodeIR,
  type TreeDef,
} from './tree-dsl';
import {
  DomainCompileError,
  type AuthActorConditionIR,
  type AuthorityTableGrantIR,
  type AuthzPolicyRuleIR,
  type CompiledAuthGuardIR,
  type CompiledAuthIdentityIR,
  type CompiledAuthorityMatrixIR,
  type CompiledAuthorityRoleIR,
  type CompiledAuthzPolicyIR,
  type CompiledCommandIR,
  type CompiledDomainIR,
  type CompiledEntityIR,
  type CompiledEventIR,
  type CompiledExternalOperationBindingIR,
  type CompiledExternalOperationIR,
  type CompiledExternalServiceIR,
  type CompiledExternalServiceIntegrationIR,
  type CompiledFieldIR,
  type CompiledPageIR,
  type CompiledQueryIR,
  type CompiledRoutineIR,
  type CompiledStoryMetaIR,
  type CompiledStoryStepSummaryIR,
  type CompiledWorkflowIR,
  type DomainDiagnostic,
  type QueryAggregateIR,
  type QueryPredicateIR,
  type RoutinePromptPartIR,
  type TeableViewDef,
  type WorkflowFactRefIR,
  type WorkflowStepIR,
  type WorkflowValueIR,
} from './types';
import { isWorkflowFactRef, isWorkflowTemplate } from './workflow-dsl';

function isPluralConventionMatch(entityName: string, relationFieldName: string): boolean {
  const eLower = entityName.toLowerCase();
  const relLower = relationFieldName.toLowerCase();
  if (relLower === `${eLower}s` || relLower === `${eLower}es`) return true;
  if (eLower.endsWith('y') && relLower === `${eLower.slice(0, -1)}ies`) return true;
  return false;
}

export type InverseRelationResolution =
  | {
      readonly kind: 'found';
      readonly entity: CompiledEntityIR;
      readonly field: CompiledFieldIR;
    }
  | { readonly kind: 'ambiguous' }
  | { readonly kind: 'not_found' };

export function resolveInverseRelationMatch(
  hostEntityName: string,
  relationFieldName: string,
  entities: ReadonlyArray<CompiledEntityIR>
): InverseRelationResolution {
  const incomingLinks: Array<{
    readonly entity: CompiledEntityIR;
    readonly field: CompiledFieldIR;
  }> = [];
  for (const other of entities) {
    for (const f of other.fields) {
      if (f.link?.targetEntity === hostEntityName && !f.link.isOneWay) {
        incomingLinks.push({ entity: other, field: f });
      }
    }
  }

  const exactMatches = incomingLinks.filter(
    ({ field }) => field.link?.inverseName === relationFieldName
  );
  if (exactMatches.length === 1) {
    return { kind: 'found', entity: exactMatches[0]!.entity, field: exactMatches[0]!.field };
  }
  if (exactMatches.length > 1) return { kind: 'ambiguous' };

  const conventionMatches = incomingLinks.filter(
    ({ entity, field }) =>
      !field.link?.inverseName && isPluralConventionMatch(entity.name, relationFieldName)
  );
  if (conventionMatches.length === 1) {
    return {
      kind: 'found',
      entity: conventionMatches[0]!.entity,
      field: conventionMatches[0]!.field,
    };
  }
  if (conventionMatches.length > 1) return { kind: 'ambiguous' };
  return { kind: 'not_found' };
}

function resolveEntityIdMeta(entity: EntityDef): {
  readonly idBrand: string;
  readonly idFieldName?: string;
} {
  const explicit = extractEntityIdBrand(entity.fields);
  if (explicit) {
    return { idBrand: explicit.brandName, idFieldName: explicit.idFieldName };
  }
  const schemaBrand =
    extractBrandFromSchema(entity.idSchema) ??
    ('id' in entity ? extractBrandFromSchema(entity.id) : undefined);
  return { idBrand: schemaBrand ?? resolveEntityIdBrandName(entity.name) };
}

function buildBrandMap(
  entities: ReadonlyArray<EntityDef>,
  diagnostics: DomainDiagnostic[]
): Map<string, string> {
  const map = new Map<string, string>();
  const seenNames = new Set<string>();
  for (const entity of entities) {
    if (seenNames.has(entity.name)) {
      diagnostics.push({
        code: 'DUPLICATE_ENTITY',
        path: entity.name,
        message: `Duplicate entity '${entity.name}'`,
      });
      continue;
    }
    seenNames.add(entity.name);
    const idMeta = resolveEntityIdMeta(entity);
    if (!map.has(idMeta.idBrand)) {
      map.set(idMeta.idBrand, entity.name);
    }
  }
  return map;
}

function collectRichViewFieldRefs(raw: RichViewDef): ReadonlyArray<string> {
  const refs: string[] = [];
  const push = (field: string | null | undefined) => {
    if (field) refs.push(field);
  };
  if (raw.filter) refs.push(...extractLogicalFilterFieldNames(raw.filter));
  for (const s of raw.sort?.sortObjs ?? []) push(s.field);
  for (const g of raw.group ?? []) push(g.field);
  for (const h of raw.hiddenFields ?? []) push(h);
  if (raw.type === 'grid') push(raw.gridOptions?.frozenField);
  if (raw.type === 'kanban') {
    push(raw.kanbanOptions?.coverField);
  }
  if (raw.type === 'calendar') {
    push(raw.calendarOptions.startDateField);
    push(raw.calendarOptions.endDateField);
    push(raw.calendarOptions.titleField);
    if (raw.calendarOptions.colorConfig?.type === 'field') {
      push(raw.calendarOptions.colorConfig.field);
    }
  }
  if (raw.type === 'gallery') push(raw.galleryOptions?.coverField);
  return refs;
}

function buildRichViewSharedFields(raw: RichViewDef): Partial<TeableViewDef> {
  return {
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.isLocked !== undefined ? { isLocked: raw.isLocked } : {}),
    ...(raw.filter ? { filter: raw.filter } : {}),
    ...(raw.sort ? { sort: raw.sort } : {}),
    ...(raw.group ? { group: raw.group } : {}),
    ...(raw.hiddenFields ? { hiddenFields: raw.hiddenFields } : {}),
    ...(raw.share ? { share: raw.share } : {}),
  };
}

function buildKanbanViewTypeFields(
  raw: Extract<RichViewDef, { readonly type: 'kanban' }>
): Partial<TeableViewDef> {
  const groupBy = raw.kanbanOptions?.stackField ?? raw.groupBy;
  const coverField = raw.kanbanOptions?.coverField;
  return {
    ...(groupBy ? { groupBy } : {}),
    ...(coverField !== undefined ? { coverField } : {}),
    ...(raw.kanbanOptions ? { kanbanOptions: raw.kanbanOptions } : {}),
  };
}

function buildCalendarViewTypeFields(
  raw: Extract<RichViewDef, { readonly type: 'calendar' }>
): Partial<TeableViewDef> {
  const cal = raw.calendarOptions;
  return {
    startDateField: cal.startDateField,
    ...(cal.endDateField !== undefined ? { endDateField: cal.endDateField } : {}),
    ...(cal.titleField !== undefined ? { titleField: cal.titleField } : {}),
    calendarOptions: cal,
  };
}

function buildRichViewTypeFields(raw: RichViewDef): Partial<TeableViewDef> {
  switch (raw.type) {
    case 'grid':
      return raw.gridOptions ? { gridOptions: raw.gridOptions } : {};
    case 'kanban':
      return buildKanbanViewTypeFields(raw);
    case 'calendar':
      return buildCalendarViewTypeFields(raw);
    case 'gallery':
      return {
        ...(raw.galleryOptions?.coverField !== undefined
          ? { coverField: raw.galleryOptions.coverField }
          : {}),
        ...(raw.galleryOptions ? { galleryOptions: raw.galleryOptions } : {}),
      };
    case 'form':
      return {
        ...(raw.title !== undefined ? { title: raw.title } : {}),
        ...(raw.formOptions ? { formOptions: raw.formOptions } : {}),
      };
  }
}

function buildRichViewDef(viewName: string, raw: RichViewDef): TeableViewDef {
  return {
    name: viewName,
    type: raw.type,
    ...buildRichViewSharedFields(raw),
    ...buildRichViewTypeFields(raw),
  };
}

function hasRichGridOverrides(v: TeableViewDef): boolean {
  return Boolean(
    v.description !== undefined ||
    v.isLocked !== undefined ||
    v.filter ||
    v.sort ||
    v.group ||
    v.hiddenFields ||
    v.share ||
    v.gridOptions
  );
}

function extractViewGroupBy(
  raw: NonNullable<EntityDef['options']['views']>[string]
): string | undefined {
  if (typeof raw === 'string') return undefined;
  if (!isRichViewDef(raw)) return 'groupBy' in raw ? raw.groupBy : undefined;
  return raw.type === 'kanban' ? (raw.kanbanOptions?.stackField ?? raw.groupBy) : undefined;
}

function validateViewFilterOperators(
  entityName: string,
  viewName: string,
  filter: NormalizedLogicalFilterGroup | undefined,
  fieldMap: ReadonlyMap<string, CompiledFieldIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (!filter) return;
  const visit = (node: NormalizedLogicalFilterGroup | NormalizedLogicalFilterItem): void => {
    if ('filterSet' in node) {
      for (const child of node.filterSet) visit(child);
      return;
    }
    const field = fieldMap.get(node.field);
    if (
      field?.type === 'checkbox' &&
      node.operator === 'isNot' &&
      node.value !== null &&
      node.value !== undefined
    ) {
      diagnostics.push({
        code: 'INVALID_VIEW_FILTER_OPERATOR',
        path: `${entityName}.views.${viewName}`,
        message: `View '${viewName}' uses unsupported operator 'isNot' on checkbox field '${node.field}'; use { field: '${node.field}', operator: 'is', value: ${node.value === true ? 'false' : 'true'} } instead.`,
      });
    }
  };
  visit(filter);
}

function validateRichViewFieldRefs(
  entityName: string,
  viewName: string,
  raw: RichViewDef,
  fieldMap: ReadonlyMap<string, CompiledFieldIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const refField of collectRichViewFieldRefs(raw)) {
    if (!fieldMap.has(refField)) {
      diagnostics.push({
        code: 'UNKNOWN_VIEW_FIELD',
        path: `${entityName}.views.${viewName}`,
        message: `View '${viewName}' references unknown field '${refField}'`,
      });
    }
  }
  validateViewFilterOperators(entityName, viewName, raw.filter, fieldMap, diagnostics);
}

function compileSingleView(params: {
  readonly entityName: string;
  readonly viewName: string;
  readonly raw: NonNullable<EntityDef['options']['views']>[string];
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly result: TeableViewDef[];
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { entityName, viewName, raw, fieldMap, result, diagnostics } = params;
  const viewType = typeof raw === 'string' ? raw : raw.type;
  const groupBy = extractViewGroupBy(raw);
  if (groupBy && !fieldMap.has(groupBy)) {
    diagnostics.push({
      code: 'UNKNOWN_VIEW_GROUP_FIELD',
      path: `${entityName}.views.${viewName}`,
      message: `View groupBy references unknown field '${groupBy}'`,
    });
  }
  const isDefaultGrid = viewName.toLowerCase() === 'grid' && viewType === 'grid';
  if (isRichViewDef(raw)) {
    validateRichViewFieldRefs(entityName, viewName, raw, fieldMap, diagnostics);
    const compiledRich = buildRichViewDef(viewName, raw);
    if (isDefaultGrid) {
      if (hasRichGridOverrides(compiledRich)) result[0] = compiledRich;
      return;
    }
    result.push(compiledRich);
    return;
  }
  if (!isDefaultGrid) {
    result.push({ name: viewName, type: viewType, ...(groupBy ? { groupBy } : {}) });
  }
}

function compileViews(
  entity: EntityDef,
  fieldMap: ReadonlyMap<string, CompiledFieldIR>,
  diagnostics: DomainDiagnostic[]
): TeableViewDef[] {
  const result: TeableViewDef[] = [{ name: 'Grid', type: 'grid' }];
  for (const [viewName, raw] of Object.entries(entity.options.views ?? {})) {
    compileSingleView({
      entityName: entity.name,
      viewName,
      raw,
      fieldMap,
      result,
      diagnostics,
    });
  }
  return result;
}

function topologicalEntityOrder(entities: ReadonlyArray<CompiledEntityIR>): ReadonlyArray<string> {
  const deps = new Map<string, Set<string>>();
  for (const e of entities) {
    const s = new Set<string>();
    for (const f of e.fields) {
      if (f.link && f.link.targetEntity !== e.name) s.add(f.link.targetEntity);
    }
    deps.set(e.name, s);
  }
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (name: string) => {
    if (visited.has(name) || visiting.has(name)) return;
    visiting.add(name);
    for (const dep of deps.get(name) ?? []) visit(dep);
    visiting.delete(name);
    visited.add(name);
    ordered.push(name);
  };
  for (const e of entities) visit(e.name);
  return ordered;
}

const UNSUPPORTED_FORMULA_HINTS: Readonly<Record<string, string>> = {
  IS_EMPTY:
    "Unsupported formula function 'IS_EMPTY()'; use COUNTA({field}) = 0 or {field} = BLANK() instead",
  ISBLANK:
    "Unsupported formula function 'ISBLANK()'; use COUNTA({field}) = 0 or {field} = BLANK() instead",
  IS_BLANK:
    "Unsupported formula function 'IS_BLANK()'; use COUNTA({field}) = 0 or {field} = BLANK() instead",
  COALESCE: "Unsupported formula function 'COALESCE()'; use IF({field}, {field}, fallback) instead",
  IFNULL: "Unsupported formula function 'IFNULL()'; use IF({field}, {field}, fallback) instead",
  ISNULL: "Unsupported formula function 'ISNULL()'; use IF({field}, {field}, fallback) instead",
  NVL: "Unsupported formula function 'NVL()'; use IF({field}, {field}, fallback) instead",
  CONCAT: "Unsupported formula function 'CONCAT()'; use CONCATENATE(...) instead",
  AVG: "Unsupported formula function 'AVG()'; use AVERAGE(...) instead",
  DATEDIFF:
    "Unsupported formula function 'DATEDIFF()'; use DATETIME_DIFF(end, start, unit) instead",
  DATEADD: "Unsupported formula function 'DATEADD()'; use DATE_ADD(date, count, unit) instead",
};

const NUMBER_FIELD_KINDS = new Set<string>(['number', 'rating', 'autoNumber']);
const DATE_FIELD_KINDS = new Set<string>(['date', 'createdTime', 'lastModifiedTime']);
const MULTI_STRING_FIELD_KINDS = new Set<string>(['multipleSelect', 'attachment']);

const FALLBACK_FIELD_VALUE_TYPE: FieldValueType = {
  cellValueType: CellValueType.string(),
  isMultipleCellValue: CellValueMultiplicity.single(),
};

function toBaseFieldValueType(field: CompiledFieldIR): FieldValueType {
  if (NUMBER_FIELD_KINDS.has(field.type)) {
    return {
      cellValueType: CellValueType.number(),
      isMultipleCellValue: CellValueMultiplicity.single(),
    };
  }
  if (field.type === 'checkbox') {
    return {
      cellValueType: CellValueType.boolean(),
      isMultipleCellValue: CellValueMultiplicity.single(),
    };
  }
  if (DATE_FIELD_KINDS.has(field.type)) {
    return {
      cellValueType: CellValueType.dateTime(),
      isMultipleCellValue: CellValueMultiplicity.single(),
    };
  }
  if (MULTI_STRING_FIELD_KINDS.has(field.type)) {
    return {
      cellValueType: CellValueType.string(),
      isMultipleCellValue: CellValueMultiplicity.multiple(),
    };
  }
  if (field.type === 'user') {
    return {
      cellValueType: CellValueType.string(),
      isMultipleCellValue: field.userIsMultiple
        ? CellValueMultiplicity.multiple()
        : CellValueMultiplicity.single(),
    };
  }
  if (field.type === 'link') {
    const rel = field.link ? LinkRelationship.create(field.link.relationship) : undefined;
    const isMulti = rel?.isOk() ? rel.value.isMultipleValue() : false;
    return {
      cellValueType: CellValueType.string(),
      isMultipleCellValue: isMulti
        ? CellValueMultiplicity.multiple()
        : CellValueMultiplicity.single(),
    };
  }
  return FALLBACK_FIELD_VALUE_TYPE;
}

type InferredValueType = NonNullable<CompiledFieldIR['inferredValueType']>;

function toInferredValueType(vt: FieldValueType | undefined): InferredValueType {
  if (!vt) return 'unknown';
  const kind = vt.cellValueType.toString();
  const multi = vt.isMultipleCellValue.isMultiple();
  if (kind === 'dateTime' && !multi) return 'date';
  if (kind === 'number') return multi ? 'number[]' : 'number';
  if (kind === 'string') return multi ? 'string[]' : 'string';
  if (kind === 'boolean' && !multi) return 'boolean';
  return 'unknown';
}

function validateLinkTarget(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (field.link && !entityLookup.has(field.link.targetEntity)) {
    diagnostics.push({
      code: 'UNKNOWN_LINK_TARGET',
      path: `${entity.name}.${field.logicalName}`,
      message: `Link references unknown entity '${field.link.targetEntity}'`,
    });
  }
}

function validateAttachmentField(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  diagnostics: DomainDiagnostic[]
): void {
  if (field.type !== 'attachment' || !field.attachment) return;
  const { maxFiles, maxSizeMb } = field.attachment;
  const path = `${entity.name}.${field.logicalName}`;
  if (maxFiles !== undefined && (!Number.isInteger(maxFiles) || maxFiles < 1)) {
    diagnostics.push({
      code: 'INVALID_ATTACHMENT_SPEC',
      path,
      message: `Attachment field '${path}' maxFiles must be an integer >= 1 (received ${String(maxFiles)})`,
    });
  }
  if (maxSizeMb !== undefined && (!Number.isFinite(maxSizeMb) || maxSizeMb <= 0)) {
    diagnostics.push({
      code: 'INVALID_ATTACHMENT_SPEC',
      path,
      message: `Attachment field '${path}' maxSizeMb must be > 0 (received ${String(maxSizeMb)})`,
    });
  }
}

type RelationTargetInfo = {
  readonly targetEntity: CompiledEntityIR;
  readonly isMany: boolean;
};

function linkIsMany(link: CompiledFieldIR['link'] | undefined, reverse: boolean): boolean {
  if (!link) return false;
  const rel = LinkRelationship.create(link.relationship);
  if (rel.isErr()) return false;
  return reverse ? rel.value.reverse().isMultipleValue() : rel.value.isMultipleValue();
}

function findExplicitInverseSource(params: {
  readonly entityName: string;
  readonly inverseSourceEntity: string;
  readonly inverseLinkField: string;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly path: string;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): RelationTargetInfo | undefined {
  const srcEntity = params.entityLookup.get(params.inverseSourceEntity);
  const linkField = srcEntity?.fields.find((tf) => tf.logicalName === params.inverseLinkField);
  if (!srcEntity || !linkField?.link || linkField.link.targetEntity !== params.entityName) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_FIELD',
        path: params.path,
        message: `Typed inverse link '${params.inverseSourceEntity}.${params.inverseLinkField}' does not target '${params.entityName}'`,
      });
    }
    return undefined;
  }
  return { targetEntity: srcEntity, isMany: linkIsMany(linkField.link, true) };
}

function findRelationLinkSource(params: {
  readonly entity: CompiledEntityIR;
  readonly relSpec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  };
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly path: string;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): RelationTargetInfo | undefined {
  const { entity, relSpec, fieldMap, entities, entityLookup, path, diagnostics, shouldDiagnose } =
    params;
  const directLink = fieldMap.get(relSpec.relationField);
  if (directLink?.link && !relSpec.inverseSourceEntity) {
    const target = entityLookup.get(directLink.link.targetEntity);
    return target
      ? { targetEntity: target, isMany: linkIsMany(directLink.link, false) }
      : undefined;
  }

  if (relSpec.inverseSourceEntity && relSpec.inverseLinkField) {
    return findExplicitInverseSource({
      entityName: entity.name,
      inverseSourceEntity: relSpec.inverseSourceEntity,
      inverseLinkField: relSpec.inverseLinkField,
      entityLookup,
      path,
      diagnostics,
      shouldDiagnose,
    });
  }

  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, entities);
  if (resolved.kind !== 'found' || !resolved.field.link) {
    if (shouldDiagnose) {
      diagnostics.push({
        code: 'UNKNOWN_RELATION_FIELD',
        path,
        message: `Rollup/Lookup relation '${relSpec.relationField}' could not resolve unique link on '${entity.name}'`,
      });
    }
    return undefined;
  }
  return { targetEntity: resolved.entity, isMany: linkIsMany(resolved.field.link, true) };
}

function resolveRelationTargetInfo(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): RelationTargetInfo | undefined {
  const relSpec = params.field.rollup ?? params.field.lookup;
  if (!relSpec) return undefined;
  const path = `${params.entity.name}.${params.field.logicalName}`;
  const found = findRelationLinkSource({
    entity: params.entity,
    relSpec,
    fieldMap: params.fieldMap,
    entities: params.entities,
    entityLookup: params.entityLookup,
    path,
    diagnostics: params.diagnostics,
    shouldDiagnose: params.shouldDiagnose,
  });
  if (!found) return undefined;
  if (!found.targetEntity.fields.some((tf) => tf.logicalName === relSpec.targetField)) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_TARGET_FIELD',
        path,
        message: `Target field '${relSpec.targetField}' missing on '${found.targetEntity.name}'`,
      });
    }
    return undefined;
  }
  return found;
}

function pushUnsupportedOrInvalidFormula(
  path: string,
  errorMessage: string,
  diagnostics: DomainDiagnostic[]
): void {
  const fnMatch = errorMessage.match(/Function name (\w+) is not found/i);
  if (fnMatch) {
    const upper = fnMatch[1]!.toUpperCase();
    diagnostics.push({
      code: 'UNSUPPORTED_FORMULA_FUNCTION',
      path,
      message: UNSUPPORTED_FORMULA_HINTS[upper] ?? errorMessage,
    });
    return;
  }
  diagnostics.push({ code: 'INVALID_FORMULA_SYNTAX', path, message: errorMessage });
}

function reportMissingFormulaRefs(params: {
  readonly entity: CompiledEntityIR;
  readonly path: string;
  readonly refs: ReadonlyArray<string>;
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): boolean {
  let hasMissing = false;
  for (const ref of params.refs) {
    if (!params.fieldMap.has(ref)) {
      hasMissing = true;
      if (params.shouldDiagnose) {
        params.diagnostics.push({
          code: 'UNKNOWN_FORMULA_REFERENCE',
          path: params.path,
          message: `Formula references unknown field '{${ref}}' on '${params.entity.name}'`,
        });
      }
    }
  }
  return hasMissing;
}

function validateAndResolveFormulaField(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly resolveField: (ent: CompiledEntityIR, name: string) => FieldValueType | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): FieldValueType | undefined {
  const formulaSpec = params.field.formula;
  if (!formulaSpec) return undefined;
  const path = `${params.entity.name}.${params.field.logicalName}`;
  if (formulaSpec.hasRawBraces && params.shouldDiagnose) {
    params.diagnostics.push({
      code: 'RAW_FORMULA_FIELD_REF',
      path,
      message:
        'Use typed template interpolation (${f.fieldName}) inside Teable.expr`...` instead of raw {fieldName} strings',
    });
  }

  const exprRes = FormulaExpression.create(formulaSpec.expression);
  if (exprRes.isErr()) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INVALID_FORMULA_SYNTAX',
        path,
        message: exprRes.error.message,
      });
    }
    reportMissingFormulaRefs({
      entity: params.entity,
      path,
      refs: formulaSpec.referencedFields,
      fieldMap: params.fieldMap,
      diagnostics: params.diagnostics,
      shouldDiagnose: params.shouldDiagnose,
    });
    return undefined;
  }

  const refsRes = exprRes.value.getReferencedIdentifiers();
  if (refsRes.isErr()) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INVALID_FORMULA_SYNTAX',
        path,
        message: refsRes.error.message,
      });
    }
    reportMissingFormulaRefs({
      entity: params.entity,
      path,
      refs: formulaSpec.referencedFields,
      fieldMap: params.fieldMap,
      diagnostics: params.diagnostics,
      shouldDiagnose: params.shouldDiagnose,
    });
    return undefined;
  }

  const allRefs = Array.from(new Set([...formulaSpec.referencedFields, ...refsRes.value]));
  const hasMissing = reportMissingFormulaRefs({
    entity: params.entity,
    path,
    refs: allRefs,
    fieldMap: params.fieldMap,
    diagnostics: params.diagnostics,
    shouldDiagnose: params.shouldDiagnose,
  });
  if (hasMissing) return undefined;

  const deps = allRefs.map((ref) => ({
    id: ref,
    valueType: params.resolveField(params.entity, ref) ?? FALLBACK_FIELD_VALUE_TYPE,
  }));
  const typeRes = exprRes.value.getParsedValueType(deps);
  if (typeRes.isErr()) {
    if (params.shouldDiagnose) {
      pushUnsupportedOrInvalidFormula(path, typeRes.error.message, params.diagnostics);
    }
    return undefined;
  }
  return typeRes.value;
}

function validateRollupFilterGroup(params: {
  readonly path: string;
  readonly group: NormalizedLogicalFilterGroup;
  readonly targetEntity: CompiledEntityIR;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const targetFields = new Map(params.targetEntity.fields.map((f) => [f.logicalName, f]));
  const visit = (node: NormalizedLogicalFilterGroup['filterSet'][number]): void => {
    if ('filterSet' in node) {
      for (const child of node.filterSet) visit(child);
      return;
    }
    const fieldMeta = targetFields.get(node.field);
    if (!fieldMeta) {
      params.diagnostics.push({
        code: 'UNKNOWN_ROLLUP_FILTER_FIELD',
        path: params.path,
        message: `Rollup filter references unknown field '${params.targetEntity.name}.${node.field}'`,
      });
      return;
    }
    if (!fieldMeta.choices || isLogicalFieldValueRef(node.value)) return;
    const values = Array.isArray(node.value) ? node.value : [node.value];
    for (const v of values) {
      if (typeof v === 'string' && !fieldMeta.choices.includes(v)) {
        params.diagnostics.push({
          code: 'INVALID_SELECT_VALUE',
          path: `${params.path}.filter.${node.field}`,
          message: `'${v}' not in [${fieldMeta.choices.join(', ')}]`,
        });
      }
    }
  };
  visit(params.group);
}

function validateAndResolveRollupField(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly resolveField: (ent: CompiledEntityIR, name: string) => FieldValueType | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): FieldValueType | undefined {
  const rollupSpec = params.field.rollup;
  if (!rollupSpec) return undefined;
  const path = `${params.entity.name}.${params.field.logicalName}`;
  const relInfo = resolveRelationTargetInfo(params);
  const rollupExprRes = RollupExpression.create(rollupSpec.expression);
  if (rollupExprRes.isErr()) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INVALID_ROLLUP_EXPRESSION',
        path,
        message: `Invalid rollup expression '${rollupSpec.expression}': ${rollupExprRes.error.message}`,
      });
    }
    return undefined;
  }
  if (!relInfo) return undefined;
  if (rollupSpec.filter && params.shouldDiagnose) {
    validateRollupFilterGroup({
      path,
      group: rollupSpec.filter,
      targetEntity: relInfo.targetEntity,
      diagnostics: params.diagnostics,
    });
  }
  const targetVt = params.resolveField(relInfo.targetEntity, rollupSpec.targetField);
  if (!targetVt) return undefined;
  if (
    !isRollupFunctionSupportedForCellValueType(
      rollupExprRes.value.toString(),
      targetVt.cellValueType
    )
  ) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INCOMPATIBLE_ROLLUP_FIELD_TYPE',
        path,
        message: `Rollup '${rollupExprRes.value.toString()}' is not supported for field '${relInfo.targetEntity.name}.${rollupSpec.targetField}' of type '${targetVt.cellValueType.toString()}'`,
      });
    }
    return undefined;
  }
  const parsedRes = rollupExprRes.value.getParsedValueType({
    cellValueType: targetVt.cellValueType,
    isMultipleCellValue: CellValueMultiplicity.multiple(),
  });
  if (parsedRes.isErr()) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INVALID_ROLLUP_EXPRESSION',
        path,
        message: parsedRes.error.message,
      });
    }
    return undefined;
  }
  return parsedRes.value;
}

function validateAndResolveLookupField(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly fieldMap: ReadonlyMap<string, CompiledFieldIR>;
  readonly entities: ReadonlyArray<CompiledEntityIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly resolveField: (ent: CompiledEntityIR, name: string) => FieldValueType | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): FieldValueType | undefined {
  const lookupSpec = params.field.lookup;
  if (!lookupSpec) return undefined;
  const relInfo = resolveRelationTargetInfo(params);
  if (!relInfo) return undefined;
  const targetVt = params.resolveField(relInfo.targetEntity, lookupSpec.targetField);
  if (!targetVt) return undefined;
  const isMulti = targetVt.isMultipleCellValue.isMultiple() || relInfo.isMany;
  return {
    cellValueType: targetVt.cellValueType,
    isMultipleCellValue: isMulti
      ? CellValueMultiplicity.multiple()
      : CellValueMultiplicity.single(),
  };
}

function validateAndResolveConditionalRollupField(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly resolveField: (ent: CompiledEntityIR, name: string) => FieldValueType | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): FieldValueType | undefined {
  const spec = params.field.conditionalRollup;
  if (!spec) return undefined;
  const path = `${params.entity.name}.${params.field.logicalName}`;
  const targetEntity = params.entityLookup.get(spec.targetEntity);
  if (!targetEntity) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_FIELD',
        path,
        message: `Conditional rollup targets unknown entity '${spec.targetEntity}'`,
      });
    }
    return undefined;
  }
  const targetField = targetEntity.fields.find((f) => f.logicalName === spec.targetField);
  if (!targetField) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_TARGET_FIELD',
        path,
        message: `Target field '${spec.targetField}' missing on '${targetEntity.name}'`,
      });
    }
    return undefined;
  }
  const rollupExprRes = RollupExpression.create(spec.expression);
  if (rollupExprRes.isErr()) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'INVALID_ROLLUP_EXPRESSION',
        path,
        message: `Invalid conditional rollup expression '${spec.expression}': ${rollupExprRes.error.message}`,
      });
    }
    return undefined;
  }
  const targetVt = params.resolveField(targetEntity, spec.targetField);
  if (!targetVt) return undefined;
  const parsedRes = rollupExprRes.value.getParsedValueType({
    cellValueType: targetVt.cellValueType,
    isMultipleCellValue: CellValueMultiplicity.multiple(),
  });
  return parsedRes.isOk() ? parsedRes.value : undefined;
}

function validateAndResolveConditionalLookupField(params: {
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly resolveField: (ent: CompiledEntityIR, name: string) => FieldValueType | undefined;
  readonly diagnostics: DomainDiagnostic[];
  readonly shouldDiagnose: boolean;
}): FieldValueType | undefined {
  const spec = params.field.conditionalLookup;
  if (!spec) return undefined;
  const path = `${params.entity.name}.${params.field.logicalName}`;
  const targetEntity = params.entityLookup.get(spec.targetEntity);
  if (!targetEntity) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_FIELD',
        path,
        message: `Conditional lookup targets unknown entity '${spec.targetEntity}'`,
      });
    }
    return undefined;
  }
  const targetField = targetEntity.fields.find((f) => f.logicalName === spec.targetField);
  if (!targetField) {
    if (params.shouldDiagnose) {
      params.diagnostics.push({
        code: 'UNKNOWN_RELATION_TARGET_FIELD',
        path,
        message: `Target field '${spec.targetField}' missing on '${targetEntity.name}'`,
      });
    }
    return undefined;
  }
  const targetVt = params.resolveField(targetEntity, spec.targetField);
  if (!targetVt) return undefined;
  return {
    cellValueType: targetVt.cellValueType,
    isMultipleCellValue: spec.isUnique
      ? targetVt.isMultipleCellValue
      : CellValueMultiplicity.multiple(),
  };
}

function isComputedFieldType(type: CompiledFieldIR['type']): boolean {
  return (
    type === 'formula' ||
    type === 'rollup' ||
    type === 'lookup' ||
    type === 'conditionalRollup' ||
    type === 'conditionalLookup'
  );
}

function createComputedFieldResolver(
  entities: ReadonlyArray<CompiledEntityIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): {
  readonly validateAll: () => void;
  readonly resolve: (entity: CompiledEntityIR, fieldName: string) => FieldValueType | undefined;
} {
  const cache = new Map<string, FieldValueType | undefined>();
  const diagnosed = new Set<string>();
  const visiting = new Set<string>();
  const fieldMaps = new Map(
    entities.map((e) => [e.name, new Map(e.fields.map((f) => [f.logicalName, f]))])
  );

  const dispatchComputedField = (
    entity: CompiledEntityIR,
    field: CompiledFieldIR,
    shouldDiagnose: boolean
  ): FieldValueType | undefined => {
    const fieldMap = fieldMaps.get(entity.name)!;
    if (field.type === 'formula') {
      return validateAndResolveFormulaField({
        entity,
        field,
        fieldMap,
        resolveField: resolve,
        diagnostics,
        shouldDiagnose,
      });
    }
    if (field.type === 'rollup') {
      return validateAndResolveRollupField({
        entity,
        field,
        fieldMap,
        entities,
        entityLookup,
        resolveField: resolve,
        diagnostics,
        shouldDiagnose,
      });
    }
    if (field.type === 'conditionalRollup') {
      return validateAndResolveConditionalRollupField({
        entity,
        field,
        entityLookup,
        resolveField: resolve,
        diagnostics,
        shouldDiagnose,
      });
    }
    if (field.type === 'conditionalLookup') {
      return validateAndResolveConditionalLookupField({
        entity,
        field,
        entityLookup,
        resolveField: resolve,
        diagnostics,
        shouldDiagnose,
      });
    }
    return validateAndResolveLookupField({
      entity,
      field,
      fieldMap,
      entities,
      entityLookup,
      resolveField: resolve,
      diagnostics,
      shouldDiagnose,
    });
  };

  const resolve = (entity: CompiledEntityIR, fieldName: string): FieldValueType | undefined => {
    const field = fieldMaps.get(entity.name)?.get(fieldName);
    if (!field) return undefined;
    if (!isComputedFieldType(field.type)) {
      return toBaseFieldValueType(field);
    }
    const key = `${entity.name}.${field.logicalName}`;
    if (cache.has(key)) return cache.get(key);
    if (visiting.has(key)) return undefined;

    const shouldDiagnose = !diagnosed.has(key);
    diagnosed.add(key);
    visiting.add(key);
    try {
      const result = dispatchComputedField(entity, field, shouldDiagnose);
      cache.set(key, result);
      return result;
    } finally {
      visiting.delete(key);
    }
  };

  const validateAll = () => {
    for (const entity of entities) {
      for (const f of entity.fields) {
        validateLinkTarget(entity, f, entityLookup, diagnostics);
        validateAttachmentField(entity, f, diagnostics);
        if (isComputedFieldType(f.type)) {
          resolve(entity, f.logicalName);
        }
      }
    }
  };

  return { validateAll, resolve };
}

function validateQuerySelect(
  q: CompiledQueryIR,
  rootName: string,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const s of q.select) {
    const tf = entityLookup.get(s.entity)?.fields.find((f) => f.logicalName === s.field);
    if (!tf) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_FIELD',
        path: `Query.${q.name}.select`,
        message: `Unknown '${s.entity}.${s.field}'`,
      });
    }
    if (s.relation && !rootFields.get(s.relation)?.link) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_RELATION',
        path: `Query.${q.name}.select`,
        message: `Relation '${s.relation}' is not a Link on '${rootName}'`,
      });
    }
  }
}

function isFieldRefOrFormulaValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const entityVal = Object.getOwnPropertyDescriptor(value, '__entity')?.value;
  const fieldVal = Object.getOwnPropertyDescriptor(value, '__field')?.value;
  const kindVal = Object.getOwnPropertyDescriptor(value, '_kind')?.value;
  return (
    (typeof entityVal === 'string' && typeof fieldVal === 'string') || kindVal === 'FormulaExpr'
  );
}

function validateMembershipPredicateValue(params: {
  readonly path: string;
  readonly entityName: string;
  readonly predicate: QueryPredicateIR;
  readonly fieldMeta: CompiledFieldIR;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { path, entityName, predicate: pred, fieldMeta, diagnostics } = params;
  if (!Array.isArray(pred.value) || pred.value.length === 0) {
    diagnostics.push({
      code: 'INVALID_FILTER_VALUE',
      path: `${path}.${pred.field}`,
      message: `Operator '${pred.operator}' on '${entityName}.${pred.field}' requires a non-empty array of values.`,
    });
    return;
  }
  if (!fieldMeta.choices) return;
  for (const item of pred.value) {
    if (typeof item === 'string' && !fieldMeta.choices.includes(item)) {
      diagnostics.push({
        code: 'INVALID_SELECT_VALUE',
        path: `${path}.${pred.field}`,
        message: `'${item}' not in [${fieldMeta.choices.join(', ')}]`,
      });
    }
  }
}

function validatePredicateValueDiagnostics(params: {
  readonly path: string;
  readonly entityName: string;
  readonly predicate: QueryPredicateIR;
  readonly fieldMeta: CompiledFieldIR;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { path, entityName, predicate: pred, fieldMeta, diagnostics } = params;
  if (isFieldRefOrFormulaValue(pred.value)) {
    diagnostics.push({
      code: 'UNSUPPORTED_FIELD_COMPARISON_IN_FILTER',
      path: `${path}.${pred.field}`,
      message: `Filter predicate on '${entityName}.${pred.field}' cannot compare against another field or Formula directly. Define a computed field (e.g. Teable.Formula.if(f.stock.lte(f.threshold), 1, 0)) and filter on that computed field instead.`,
    });
    return;
  }
  if (pred.operator === 'isAnyOf' || pred.operator === 'isNoneOf') {
    validateMembershipPredicateValue(params);
    return;
  }
  if (
    fieldMeta.choices &&
    typeof pred.value === 'string' &&
    !fieldMeta.choices.includes(pred.value)
  ) {
    diagnostics.push({
      code: 'INVALID_SELECT_VALUE',
      path: `${path}.${pred.field}`,
      message: `'${pred.value}' not in [${fieldMeta.choices.join(', ')}]`,
    });
  }
}

function validateQueryWhere(
  q: CompiledQueryIR,
  rootName: string,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  const paramNames = new Set(q.params.map((p) => p.name));
  for (const w of q.where) {
    if (w.relation && !rootFields.get(w.relation)?.link) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_RELATION',
        path: `Query.${q.name}.where`,
        message: `Relation '${w.relation}' is not a Link on '${rootName}'`,
      });
    }
    if (w.paramName && !paramNames.has(w.paramName)) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_PARAM',
        path: `Query.${q.name}.where`,
        message: `Parameter '${w.paramName}' is not declared in query input schema`,
      });
    }
    const f = entityLookup.get(w.entity)?.fields.find((tf) => tf.logicalName === w.field);
    if (!f) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_FILTER_FIELD',
        path: `Query.${q.name}.where`,
        message: `Unknown '${w.entity}.${w.field}'`,
      });
    } else {
      validatePredicateValueDiagnostics({
        path: `Query.${q.name}.where`,
        entityName: w.entity,
        predicate: w,
        fieldMeta: f,
        diagnostics,
      });
    }
  }
}

function validateSingleQuerySort(
  q: CompiledQueryIR,
  sortItem: CompiledQueryIR['sort'][number],
  root: CompiledEntityIR,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (!sortItem.relation) {
    if (!rootFields.has(sortItem.field)) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_SORT_FIELD',
        path: `Query.${q.name}.sort`,
        message: `Unknown '${root.name}.${sortItem.field}'`,
      });
    }
    return;
  }
  const rel = rootFields.get(sortItem.relation)?.link;
  const target = rel ? entityLookup.get(rel.targetEntity) : undefined;
  if (!rel || !target?.fields.some((f) => f.logicalName === sortItem.field)) {
    diagnostics.push({
      code: 'UNKNOWN_QUERY_SORT_FIELD',
      path: `Query.${q.name}.sort`,
      message: `Unknown relation sort '${sortItem.relation}.${sortItem.field}'`,
    });
  }
}

function validateSingleQueryGroupBy(
  q: CompiledQueryIR,
  g: CompiledQueryIR['groupBy'][number],
  root: CompiledEntityIR,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (!g.relation) {
    if (!rootFields.has(g.field)) {
      diagnostics.push({
        code: 'UNKNOWN_GROUP_FIELD',
        path: `Query.${q.name}.groupBy`,
        message: `Unknown '${root.name}.${g.field}'`,
      });
    }
    return;
  }
  const rel = rootFields.get(g.relation)?.link;
  const target = rel ? entityLookup.get(rel.targetEntity) : undefined;
  if (!rel || !target) {
    diagnostics.push({
      code: 'UNKNOWN_QUERY_RELATION',
      path: `Query.${q.name}.groupBy`,
      message: `Relation '${g.relation}' is not a Link on '${root.name}'`,
    });
    return;
  }
  if (!target.fields.some((f) => f.logicalName === g.field)) {
    diagnostics.push({
      code: 'UNKNOWN_GROUP_FIELD',
      path: `Query.${q.name}.groupBy`,
      message: `Unknown '${target.name}.${g.field}' via relation '${g.relation}'`,
    });
  }
}

function validateMetricLocalFilters(
  q: CompiledQueryIR,
  metricEntity: CompiledEntityIR,
  metricRelation: string | undefined,
  filters: ReadonlyArray<QueryPredicateIR>,
  paramNames: ReadonlySet<string>,
  diagnostics: DomainDiagnostic[]
): void {
  const entityFields = new Map(metricEntity.fields.map((f) => [f.logicalName, f]));
  for (const p of filters) {
    if (p.relation && p.relation !== metricRelation) {
      diagnostics.push({
        code: 'INVALID_METRIC_FILTER',
        path: `Query.${q.name}.metrics`,
        message: `Metric filter cannot traverse nested relation '${p.relation}'`,
      });
      continue;
    }
    if (p.entity !== metricEntity.name) {
      diagnostics.push({
        code: 'INVALID_METRIC_FILTER',
        path: `Query.${q.name}.metrics`,
        message: `Metric filter predicate references '${p.entity}.${p.field}', expected '${metricEntity.name}'`,
      });
      continue;
    }
    if (p.paramName && !paramNames.has(p.paramName)) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_PARAM',
        path: `Query.${q.name}.metrics`,
        message: `Parameter '${p.paramName}' is not declared in query input schema`,
      });
    }
    const f = entityFields.get(p.field);
    if (!f) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_FILTER_FIELD',
        path: `Query.${q.name}.metrics`,
        message: `Unknown '${metricEntity.name}.${p.field}'`,
      });
    } else if (f.choices && typeof p.value === 'string' && !f.choices.includes(p.value)) {
      diagnostics.push({
        code: 'INVALID_SELECT_VALUE',
        path: `Query.${q.name}.metrics.${p.field}`,
        message: `'${p.value}' not in [${f.choices.join(', ')}]`,
      });
    }
  }
}

function validateSingleQueryAggregate(
  q: CompiledQueryIR,
  a: QueryAggregateIR,
  root: CompiledEntityIR,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  paramNames: ReadonlySet<string>,
  diagnostics: DomainDiagnostic[]
): void {
  let metricEntity: CompiledEntityIR | undefined = root;
  if (a.relation) {
    const rel = rootFields.get(a.relation)?.link;
    const target = rel ? entityLookup.get(rel.targetEntity) : undefined;
    if (!rel || !target) {
      diagnostics.push({
        code: 'UNKNOWN_QUERY_RELATION',
        path: `Query.${q.name}.metrics`,
        message: `Relation '${a.relation}' is not a Link on '${root.name}'`,
      });
      return;
    }
    if (a.field && !target.fields.some((f) => f.logicalName === a.field)) {
      diagnostics.push({
        code: 'UNKNOWN_AGGREGATE_FIELD',
        path: `Query.${q.name}.metrics`,
        message: `Unknown '${target.name}.${a.field}'`,
      });
    }
    metricEntity = target;
  } else if (a.field && !rootFields.has(a.field)) {
    diagnostics.push({
      code: 'UNKNOWN_AGGREGATE_FIELD',
      path: `Query.${q.name}.metrics`,
      message: `Unknown '${root.name}.${a.field}'`,
    });
  }
  if (a.filter && a.filter.length > 0) {
    validateMetricLocalFilters(q, metricEntity, a.relation, a.filter, paramNames, diagnostics);
  }
}

function validateQuerySortAndMetrics(
  q: CompiledQueryIR,
  root: CompiledEntityIR,
  rootFields: ReadonlyMap<string, CompiledFieldIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const s of q.sort) {
    validateSingleQuerySort(q, s, root, rootFields, entityLookup, diagnostics);
  }
  for (const g of q.groupBy) {
    validateSingleQueryGroupBy(q, g, root, rootFields, entityLookup, diagnostics);
  }
  const paramNames = new Set(q.params.map((p) => p.name));
  for (const a of q.aggregates) {
    validateSingleQueryAggregate(q, a, root, rootFields, entityLookup, paramNames, diagnostics);
  }
}

const MAX_DATA_QUERY_RELATIONS = 4;

function collectRelationsFrom(
  items: ReadonlyArray<{ readonly relation?: string }>,
  target: Set<string>
): void {
  for (const item of items) {
    if (item.relation) target.add(item.relation);
  }
}

function validateQueryRelationCount(q: CompiledQueryIR, diagnostics: DomainDiagnostic[]): void {
  const relations = new Set<string>();
  collectRelationsFrom(q.select, relations);
  collectRelationsFrom(q.where, relations);
  collectRelationsFrom(q.sort, relations);
  collectRelationsFrom(q.groupBy, relations);
  collectRelationsFrom(q.aggregates, relations);
  if (relations.size > MAX_DATA_QUERY_RELATIONS) {
    diagnostics.push({
      code: 'TOO_MANY_QUERY_RELATIONS',
      path: `Query.${q.name}`,
      message: `A query may declare at most ${MAX_DATA_QUERY_RELATIONS} relations (found ${relations.size}); promote extra single-hop fields to lookup fields on '${q.fromEntity}'`,
    });
  }
}

function validateQuery(
  q: CompiledQueryIR,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (q.emptySelect) {
    diagnostics.push({
      code: 'EMPTY_QUERY_SELECT',
      path: q.name,
      message: `Query '${q.name}' select() returned 0 fields (avoid Object.values(f) on a Proxy; omit select to include all fields or return [f.field1, ...])`,
    });
  }
  const root = entityLookup.get(q.fromEntity);
  if (!root) {
    diagnostics.push({
      code: 'UNKNOWN_QUERY_ENTITY',
      path: `Query.${q.name}`,
      message: `Unknown entity '${q.fromEntity}'`,
    });
    return;
  }
  const rootFields = new Map(root.fields.map((f) => [f.logicalName, f]));
  validateQueryRelationCount(q, diagnostics);
  validateQuerySelect(q, root.name, rootFields, entityLookup, diagnostics);
  validateQueryWhere(q, root.name, rootFields, entityLookup, diagnostics);
  validateQuerySortAndMetrics(q, root, rootFields, entityLookup, diagnostics);
}

function validateCommand(
  cmd: CompiledCommandIR,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  const target = entityLookup.get(cmd.targetEntity);
  if (!target) {
    diagnostics.push({
      code: 'UNKNOWN_COMMAND_TARGET',
      path: `Command.${cmd.name}`,
      message: `Unknown entity '${cmd.targetEntity}'`,
    });
    return;
  }
  for (const g of cmd.guard ?? []) {
    const f = target.fields.find((tf) => tf.logicalName === g.field);
    if (!f)
      diagnostics.push({
        code: 'UNKNOWN_COMMAND_GUARD_FIELD',
        path: `Command.${cmd.name}.guard`,
        message: `Unknown '${target.name}.${g.field}'`,
      });
    else if (f.choices && typeof g.value === 'string' && !f.choices.includes(g.value)) {
      diagnostics.push({
        code: 'INVALID_SELECT_VALUE',
        path: `Command.${cmd.name}.guard.${g.field}`,
        message: `'${g.value}' not in [${f.choices.join(', ')}]`,
      });
    }
  }
}

function collectPredicatesDiagnostics(params: {
  readonly path: string;
  readonly entityName: string;
  readonly predicates: ReadonlyArray<QueryPredicateIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
  readonly onFactRef?: (ref: WorkflowFactRefIR) => void;
}): void {
  const { path, entityName, predicates, entityLookup, diagnostics, onFactRef } = params;
  const target = entityLookup.get(entityName);
  if (!target) {
    diagnostics.push({ code: 'UNKNOWN_ENTITY', path, message: `Unknown entity '${entityName}'` });
    return;
  }
  const fieldsMap = new Map(target.fields.map((f) => [f.logicalName, f]));
  for (const p of predicates) {
    const f = fieldsMap.get(p.field);
    if (!f) {
      diagnostics.push({
        code: 'UNKNOWN_PREDICATE_FIELD',
        path,
        message: `Unknown field '${entityName}.${p.field}'`,
      });
      continue;
    }
    if (isWorkflowFactRef(p.value)) {
      onFactRef?.(p.value);
    } else {
      validatePredicateValueDiagnostics({
        path,
        entityName,
        predicate: p,
        fieldMeta: f,
        diagnostics,
      });
    }
  }
}

function validateScheduledEvent(
  ev: CompiledEventIR,
  path: string,
  diagnostics: DomainDiagnostic[]
): void {
  if (!ev.schedule?.timing && !ev.schedule?.cron) {
    diagnostics.push({
      code: 'INVALID_EVENT_SCHEDULE',
      path,
      message: `Scheduled event '${ev.name}' requires either 'cron' or 'timing'`,
    });
    return;
  }
  if (ev.schedule.cron && !ev.schedule.timing) {
    const compiled = compileCronToScheduleTiming(ev.schedule.cron);
    if (!compiled.ok) {
      diagnostics.push({ code: 'INVALID_EVENT_SCHEDULE', path, message: compiled.error });
    }
  }
}

const ENTITYLESS_TRIGGER_KINDS = new Set(['webhook', 'connectorEvent', 'emailReceived']);

function validateSingleEntityEvent(
  ev: CompiledEventIR,
  path: string,
  target: CompiledEntityIR,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  const fieldSet = new Set(target.fields.map((f) => f.logicalName));
  for (const wfField of ev.watchFields ?? []) {
    if (!fieldSet.has(wfField)) {
      diagnostics.push({
        code: 'UNKNOWN_EVENT_WATCH_FIELD',
        path,
        message: `Unknown watch field '${ev.entity}.${wfField}'`,
      });
    }
  }
  if (
    ev.triggerKind === 'buttonClick' &&
    ev.buttonClick?.buttonField &&
    !fieldSet.has(ev.buttonClick.buttonField)
  ) {
    diagnostics.push({
      code: 'UNKNOWN_EVENT_WATCH_FIELD',
      path,
      message: `Unknown button field '${ev.entity}.${ev.buttonClick.buttonField}'`,
    });
  }
  if (
    ev.triggerKind === 'formSubmitted' &&
    ev.formSubmitted?.formView &&
    !target.views.some((v) => v.name === ev.formSubmitted!.formView)
  ) {
    diagnostics.push({
      code: 'UNKNOWN_EVENT_VIEW',
      path,
      message: `Unknown form view '${ev.entity}.${ev.formSubmitted.formView}'`,
    });
  }
  if (ev.when && ev.when.length > 0) {
    collectPredicatesDiagnostics({
      path,
      entityName: ev.entity,
      predicates: ev.when,
      entityLookup,
      diagnostics,
    });
  }
}

function validateEvents(
  eventsMap: ReadonlyMap<string, CompiledEventIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const ev of eventsMap.values()) {
    const path = `Event.${ev.name}`;
    if (ev.triggerKind === 'scheduledTime') {
      validateScheduledEvent(ev, path, diagnostics);
      continue;
    }
    if (ENTITYLESS_TRIGGER_KINDS.has(ev.triggerKind)) continue;
    const target = entityLookup.get(ev.entity);
    if (!target) {
      diagnostics.push({
        code: 'UNKNOWN_EVENT_ENTITY',
        path,
        message: `Unknown entity '${ev.entity}'`,
      });
      continue;
    }
    validateSingleEntityEvent(ev, path, target, entityLookup, diagnostics);
  }
}

function checkEntityFieldExists(params: {
  readonly ent: CompiledEntityIR | undefined;
  readonly field: string;
  readonly path: string;
  readonly notFoundMessage: string;
  readonly missingEntityMessage: string;
  readonly missingEntityCode: string;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const {
    ent,
    field,
    path,
    notFoundMessage,
    missingEntityMessage,
    missingEntityCode,
    diagnostics,
  } = params;
  if (!ent) {
    diagnostics.push({ code: missingEntityCode, path, message: missingEntityMessage });
    return;
  }
  if (!ent.fields.some((f) => f.logicalName === field)) {
    diagnostics.push({ code: 'UNKNOWN_WORKFLOW_FIELD', path, message: notFoundMessage });
  }
}

function validateWorkflowFactRef(params: {
  readonly path: string;
  readonly ref: WorkflowFactRefIR;
  readonly triggerEntity?: CompiledEntityIR;
  readonly stepEntities: ReadonlyMap<string, CompiledEntityIR | undefined>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { path, ref, triggerEntity, stepEntities, entityLookup, diagnostics } = params;
  if (ref.source === 'trigger' && ref.field) {
    const ent = (ref.entity ? entityLookup.get(ref.entity) : undefined) ?? triggerEntity;
    checkEntityFieldExists({
      ent,
      field: ref.field,
      path,
      missingEntityCode: 'UNKNOWN_WORKFLOW_ENTITY',
      missingEntityMessage: `Trigger reference uses unknown entity '${ref.entity ?? ''}'`,
      notFoundMessage: `Unknown trigger field '${ent?.name}.${ref.field}'`,
      diagnostics,
    });
    return;
  }
  if (ref.source !== 'step') return;
  if (!ref.stepKey || !stepEntities.has(ref.stepKey)) {
    diagnostics.push({
      code: 'UNKNOWN_WORKFLOW_STEP_REF',
      path,
      message: `Workflow references unknown or later step '${ref.stepKey ?? ''}'`,
    });
    return;
  }
  if (!ref.field) return;
  const ent =
    (ref.entity ? entityLookup.get(ref.entity) : undefined) ?? stepEntities.get(ref.stepKey);
  if (ent && !ent.fields.some((f) => f.logicalName === ref.field)) {
    diagnostics.push({
      code: 'UNKNOWN_WORKFLOW_FIELD',
      path,
      message: `Unknown step field '${ent.name}.${ref.field}' on step '${ref.stepKey}'`,
    });
  }
}

function validateWorkflowValue(params: {
  readonly path: string;
  readonly value: WorkflowValueIR | null | undefined;
  readonly triggerEntity?: CompiledEntityIR;
  readonly stepEntities: ReadonlyMap<string, CompiledEntityIR | undefined>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { value } = params;
  if (!value || typeof value !== 'object') return;
  if (isWorkflowFactRef(value)) {
    validateWorkflowFactRef({ ...params, ref: value });
    return;
  }
  if (isWorkflowTemplate(value)) {
    for (const part of value.parts) {
      if (part.kind === 'fact') validateWorkflowFactRef({ ...params, ref: part.ref });
    }
  }
}

function hasNonEmptyWorkflowValue(val: WorkflowValueIR | undefined): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (isWorkflowTemplate(val)) return val.parts.length > 0;
  return true;
}

function isKeyValueBodyList(
  value: unknown
): value is ReadonlyArray<{ readonly key: WorkflowValueIR; readonly value: WorkflowValueIR }> {
  return Array.isArray(value);
}

type WorkflowStepValidationContext = {
  readonly wfName: string;
  readonly stepPath: string;
  readonly step: WorkflowStepIR;
  readonly triggerEntity?: CompiledEntityIR;
  readonly stepEntities: Map<string, CompiledEntityIR | undefined>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
  readonly checkValue: (val: WorkflowValueIR | null | undefined) => void;
  readonly checkFact: (ref: WorkflowFactRefIR | undefined) => void;
};

function validateSendEmailStep(ctx: WorkflowStepValidationContext): void {
  const { wfName, stepPath, step, diagnostics, checkValue } = ctx;
  if (!hasNonEmptyWorkflowValue(step.to) && !hasNonEmptyWorkflowValue(step.bcc)) {
    diagnostics.push({
      code: 'INVALID_WORKFLOW_SEND_EMAIL',
      path: stepPath,
      message: `Workflow sendEmail step in '${wfName}' requires 'to' or 'bcc'`,
    });
  }
  if (!hasNonEmptyWorkflowValue(step.subject)) {
    diagnostics.push({
      code: 'INVALID_WORKFLOW_SEND_EMAIL',
      path: stepPath,
      message: `Workflow sendEmail step in '${wfName}' requires a non-empty 'subject'`,
    });
  }
  for (const fieldVal of [
    step.to,
    step.cc,
    step.bcc,
    step.sender,
    step.senderName,
    step.replyTo,
    step.subject,
  ]) {
    checkValue(fieldVal);
  }
  if (step.body && !isKeyValueBodyList(step.body)) checkValue(step.body);
}

function validateGetRecordsStep(ctx: WorkflowStepValidationContext): CompiledEntityIR | undefined {
  const { stepPath, step, entityLookup, diagnostics, checkValue, checkFact } = ctx;
  const target = step.targetEntity ? entityLookup.get(step.targetEntity) : undefined;
  if (!target) {
    diagnostics.push({
      code: 'UNKNOWN_WORKFLOW_ENTITY',
      path: stepPath,
      message: `Unknown '${step.targetEntity ?? ''}'`,
    });
  } else {
    if (step.view && !target.views.some((v) => v.name === step.view || v.type === step.view)) {
      diagnostics.push({
        code: 'UNKNOWN_WORKFLOW_VIEW',
        path: stepPath,
        message: `Unknown view '${step.view}' on '${target.name}'`,
      });
    }
    if (step.where?.length) {
      collectPredicatesDiagnostics({
        path: stepPath,
        entityName: target.name,
        predicates: step.where,
        entityLookup,
        diagnostics,
        onFactRef: checkFact,
      });
    }
  }
  checkValue(step.skip);
  checkValue(step.take);
  return target;
}

function validateRecordMutationStep(
  ctx: WorkflowStepValidationContext
): CompiledEntityIR | undefined {
  const { stepPath, step, entityLookup, diagnostics, checkValue } = ctx;
  const target = step.targetEntity ? entityLookup.get(step.targetEntity) : undefined;
  if (!target) {
    diagnostics.push({
      code: 'UNKNOWN_WORKFLOW_ENTITY',
      path: stepPath,
      message: `Unknown '${step.targetEntity ?? ''}'`,
    });
  } else {
    for (const [k, v] of Object.entries(step.fields ?? {})) {
      if (!target.fields.some((f) => f.logicalName === k)) {
        diagnostics.push({
          code: 'UNKNOWN_WORKFLOW_FIELD',
          path: stepPath,
          message: `Unknown '${target.name}.${k}'`,
        });
      }
      checkValue(v);
    }
  }
  checkValue(step.recordId);
  return target;
}

function validateHttpRequestStep(ctx: WorkflowStepValidationContext): void {
  const { step, checkValue, checkFact } = ctx;
  checkValue(step.url);
  checkFact(step.arrayKey);
  for (const h of step.headers ?? []) {
    checkValue(h.key);
    checkValue(h.value);
  }
  if (isKeyValueBodyList(step.body)) {
    for (const b of step.body) {
      checkValue(b.key);
      checkValue(b.value);
    }
    return;
  }
  checkValue(step.body);
}

function validateConditionStep(ctx: WorkflowStepValidationContext): void {
  const {
    wfName,
    stepPath,
    step,
    triggerEntity,
    stepEntities,
    entityLookup,
    diagnostics,
    checkFact,
    checkValue,
  } = ctx;
  if (!step.when || step.when.length === 0) {
    diagnostics.push({
      code: 'INVALID_WORKFLOW_CONDITION',
      path: stepPath,
      message: `Workflow condition step in '${wfName}' requires at least one clause`,
    });
  }
  for (const clause of step.when ?? []) {
    checkFact(clause.left);
    checkValue(clause.value);
  }
  if (step.then?.length) {
    validateWorkflowStepList({
      wfName,
      steps: step.then,
      triggerEntity,
      stepEntities: new Map(stepEntities),
      entityLookup,
      diagnostics,
    });
  }
  if (step.elseIf?.length) {
    for (const branch of step.elseIf) {
      for (const clause of branch.when) {
        checkFact(clause.left);
        checkValue(clause.value);
      }
      if (branch.then.length > 0) {
        validateWorkflowStepList({
          wfName,
          steps: branch.then,
          triggerEntity,
          stepEntities: new Map(stepEntities),
          entityLookup,
          diagnostics,
        });
      }
    }
  }
  if (step.else?.length) {
    validateWorkflowStepList({
      wfName,
      steps: step.else,
      triggerEntity,
      stepEntities: new Map(stepEntities),
      entityLookup,
      diagnostics,
    });
  }
}

function isWorkflowStepIRCandidate(value: unknown): value is WorkflowStepIR {
  return (
    typeof value === 'object' && value !== null && 'kind' in value && typeof value.kind === 'string'
  );
}

function extractFallbackRepeatSteps(body: unknown): ReadonlyArray<WorkflowStepIR> {
  if (!Array.isArray(body)) return [];
  const items: ReadonlyArray<unknown> = body;
  const out: WorkflowStepIR[] = [];
  for (const item of items) {
    if (!isWorkflowStepIRCandidate(item)) return [];
    out.push(item);
  }
  return out;
}

function validateRepeatStep(ctx: WorkflowStepValidationContext): void {
  const { wfName, step, triggerEntity, stepEntities, entityLookup, diagnostics, checkFact } = ctx;
  checkFact(step.items);
  const nestedEntities = new Map(stepEntities);
  if (step.alias) {
    const targetEnt = step.targetEntity ? entityLookup.get(step.targetEntity) : undefined;
    nestedEntities.set(step.alias, targetEnt);
  }
  const repeatSteps = step.repeatBody ?? extractFallbackRepeatSteps(step.body);
  if (repeatSteps.length > 0) {
    validateWorkflowStepList({
      wfName,
      steps: repeatSteps,
      triggerEntity,
      stepEntities: nestedEntities,
      entityLookup,
      diagnostics,
    });
  }
}

function validateSingleWorkflowStep(params: {
  readonly wfName: string;
  readonly step: WorkflowStepIR;
  readonly triggerEntity?: CompiledEntityIR;
  readonly stepEntities: Map<string, CompiledEntityIR | undefined>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { wfName, step, triggerEntity, stepEntities, entityLookup, diagnostics } = params;
  const stepPath = `Workflow.${wfName}.${step.alias ?? step.kind}`;
  const checkValue = (val: WorkflowValueIR | null | undefined) =>
    validateWorkflowValue({
      path: stepPath,
      value: val,
      triggerEntity,
      stepEntities,
      entityLookup,
      diagnostics,
    });
  const checkFact = (ref: WorkflowFactRefIR | undefined) => {
    if (ref) {
      validateWorkflowFactRef({
        path: stepPath,
        ref,
        triggerEntity,
        stepEntities,
        entityLookup,
        diagnostics,
      });
    }
  };
  checkFact(step.loop);

  const ctx: WorkflowStepValidationContext = {
    wfName,
    stepPath,
    step,
    triggerEntity,
    stepEntities,
    entityLookup,
    diagnostics,
    checkValue,
    checkFact,
  };

  if (step.kind === 'getRecords') {
    const target = validateGetRecordsStep(ctx);
    if (step.alias) stepEntities.set(step.alias, target);
    return;
  }
  if (step.kind === 'createRecord' || step.kind === 'updateRecord') {
    const target = validateRecordMutationStep(ctx);
    if (step.alias) stepEntities.set(step.alias, target);
    return;
  }
  if (step.kind === 'sendEmail') validateSendEmailStep(ctx);
  else if (step.kind === 'httpRequest') validateHttpRequestStep(ctx);
  else if (step.kind === 'aiGenerate') checkValue(step.prompt);
  else if (step.kind === 'condition') validateConditionStep(ctx);
  else if (step.kind === 'repeat') validateRepeatStep(ctx);

  if (step.alias) stepEntities.set(step.alias, undefined);
}

function validateWorkflowStepList(params: {
  readonly wfName: string;
  readonly steps: ReadonlyArray<WorkflowStepIR>;
  readonly triggerEntity?: CompiledEntityIR;
  readonly stepEntities: Map<string, CompiledEntityIR | undefined>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { wfName, steps, triggerEntity, stepEntities, entityLookup, diagnostics } = params;
  for (const step of steps) {
    validateSingleWorkflowStep({
      wfName,
      step,
      triggerEntity,
      stepEntities,
      entityLookup,
      diagnostics,
    });
  }
}

function validateWorkflows(
  workflows: ReadonlyArray<CompiledWorkflowIR>,
  eventsMap: ReadonlyMap<string, CompiledEventIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const wf of workflows) {
    if (wf.traceError) {
      diagnostics.push({
        code: 'WORKFLOW_TRACE_FAILED',
        path: `Workflow.${wf.name}`,
        message: `Failed to trace Effect workflow '${wf.name}': ${wf.traceError}`,
      });
    }
    const ev = eventsMap.get(wf.event);
    const triggerEntity = ev?.entity ? entityLookup.get(ev.entity) : undefined;
    validateWorkflowStepList({
      wfName: wf.name,
      steps: wf.steps,
      triggerEntity,
      stepEntities: new Map(),
      entityLookup,
      diagnostics,
    });
  }
}

function validateRoutinePromptPart(params: {
  readonly path: string;
  readonly part: RoutinePromptPartIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly queryNames: ReadonlySet<string>;
  readonly commandNames: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { path, part, entityLookup, queryNames, commandNames, diagnostics } = params;
  switch (part.kind) {
    case 'text':
      return;
    case 'table':
      if (!entityLookup.has(part.entity)) {
        diagnostics.push({
          code: 'UNKNOWN_ROUTINE_ENTITY',
          path,
          message: `Unknown entity '${part.entity}'`,
        });
      }
      return;
    case 'field': {
      const ent = entityLookup.get(part.entity);
      if (!ent?.fields.some((f) => f.logicalName === part.field)) {
        diagnostics.push({
          code: 'UNKNOWN_ROUTINE_FIELD',
          path,
          message: `Unknown field '${part.entity}.${part.field}'`,
        });
      }
      return;
    }
    case 'view': {
      const ent = entityLookup.get(part.entity);
      if (!ent?.views.some((v) => v.name === part.viewName)) {
        diagnostics.push({
          code: 'UNKNOWN_ROUTINE_VIEW',
          path,
          message: `Unknown view '${part.entity}.${part.viewName}'`,
        });
      }
      return;
    }
    case 'filter':
      collectPredicatesDiagnostics({
        path,
        entityName: part.entity,
        predicates: part.predicates,
        entityLookup,
        diagnostics,
      });
      return;
    case 'query':
      if (!queryNames.has(part.queryName)) {
        diagnostics.push({
          code: 'UNKNOWN_ROUTINE_QUERY',
          path,
          message: `Unknown query '${part.queryName}'`,
        });
      }
      return;
    case 'command':
      if (!commandNames.has(part.commandName)) {
        diagnostics.push({
          code: 'UNKNOWN_ROUTINE_COMMAND',
          path,
          message: `Unknown command '${part.commandName}'`,
        });
      }
  }
}

function validateRoutineSchedule(
  r: CompiledRoutineIR,
  path: string,
  diagnostics: DomainDiagnostic[]
): void {
  if (!r.cron && (!r.rrules || r.rrules.length === 0)) {
    diagnostics.push({
      code: 'INVALID_ROUTINE_SCHEDULE',
      path,
      message: `Routine '${r.name}' requires either 'cron' or 'rrules'`,
    });
    return;
  }
  if (r.cron && (!r.rrules || r.rrules.length === 0)) {
    const compiled = compileCronToRrules(r.cron);
    if (!compiled.ok) {
      diagnostics.push({ code: 'INVALID_ROUTINE_SCHEDULE', path, message: compiled.error });
    }
  }
}

function validateSingleRoutine(params: {
  readonly routine: CompiledRoutineIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly queryNames: ReadonlySet<string>;
  readonly commandNames: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { routine: r, entityLookup, queryNames, commandNames, diagnostics } = params;
  const path = `Routine.${r.name}`;
  validateRoutineSchedule(r, path, diagnostics);
  for (const qn of r.reads) {
    if (!queryNames.has(qn)) {
      diagnostics.push({ code: 'UNKNOWN_ROUTINE_QUERY', path, message: `Unknown query '${qn}'` });
    }
  }
  for (const cn of r.commands) {
    if (!commandNames.has(cn)) {
      diagnostics.push({
        code: 'UNKNOWN_ROUTINE_COMMAND',
        path,
        message: `Unknown command '${cn}'`,
      });
    }
  }
  for (const part of r.goalParts ?? []) {
    validateRoutinePromptPart({ path, part, entityLookup, queryNames, commandNames, diagnostics });
  }
}

function validateRoutinesAndApi(
  routines: ReadonlyArray<CompiledRoutineIR>,
  queries: ReadonlyArray<CompiledQueryIR>,
  commands: ReadonlyArray<CompiledCommandIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  api: CompiledDomainIR['api'],
  diagnostics: DomainDiagnostic[]
): void {
  const queryNames = new Set(queries.map((q) => q.name));
  const commandNames = new Set(commands.map((c) => c.name));
  for (const routine of routines) {
    validateSingleRoutine({ routine, entityLookup, queryNames, commandNames, diagnostics });
  }
  if (!api) return;
  for (const qn of api.queries) {
    if (!queryNames.has(qn)) {
      diagnostics.push({
        code: 'UNDECLARED_API_QUERY',
        path: `Api.${api.name}`,
        message: `Undeclared query '${qn}'`,
      });
    }
  }
  for (const cn of api.commands) {
    if (!commandNames.has(cn)) {
      diagnostics.push({
        code: 'UNDECLARED_API_COMMAND',
        path: `Api.${api.name}`,
        message: `Undeclared command '${cn}'`,
      });
    }
  }
}

function validateIdentityProfilePresentationFields(
  path: string,
  identity: CompiledAuthIdentityIR,
  profileEntity: CompiledEntityIR | undefined,
  diagnostics: DomainDiagnostic[]
): void {
  const presentationFields: ReadonlyArray<
    readonly ['nameField' | 'avatarField', string | undefined]
  > = [
    ['nameField', identity.nameField],
    ['avatarField', identity.avatarField],
  ];
  const fieldNames = profileEntity
    ? new Set(profileEntity.fields.map((f) => f.logicalName))
    : undefined;
  for (const [label, fieldName] of presentationFields) {
    if (!fieldName) continue;
    if (!identity.profileEntity) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path,
        message: `Auth ${label} '${fieldName}' requires a profile entity`,
      });
      continue;
    }
    if (profileEntity && !fieldNames?.has(fieldName)) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path,
        message: `Auth ${label} '${fieldName}' does not exist on profile entity '${profileEntity.name}'`,
      });
    }
  }
}

function validateIdentityEntities(
  path: string,
  identity: CompiledAuthIdentityIR,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  const profileEntity = identity.profileEntity
    ? entityLookup.get(identity.profileEntity)
    : undefined;
  if (identity.profileEntity && !profileEntity) {
    diagnostics.push({
      code: 'AUTH_MISMATCH',
      path,
      message: `Auth profile entity '${identity.profileEntity}' does not exist in model`,
    });
  }
  validateIdentityProfilePresentationFields(path, identity, profileEntity, diagnostics);
  for (const attr of identity.attributionEntities) {
    if (!entityLookup.has(attr)) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path,
        message: `Auth attribution entity '${attr}' does not exist in model`,
      });
    }
  }
}

function validateMemberAuthGuard(
  path: string,
  guard: CompiledAuthGuardIR | undefined,
  middlewareCount: number,
  modelAuth: CompiledAuthIdentityIR | undefined,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (!guard) return;
  if (guard.mode === 'public' && middlewareCount > 0) {
    diagnostics.push({
      code: 'AUTH_MISMATCH',
      path,
      message: `Public auth guard cannot be combined with role middleware`,
    });
  }
  if (guard.mode === 'role' && (!guard.roles || guard.roles.length === 0)) {
    diagnostics.push({
      code: 'AUTH_MISMATCH',
      path,
      message: `Auth.role guard requires at least one role`,
    });
  }
  if (guard.identity) {
    validateIdentityEntities(path, guard.identity, entityLookup, diagnostics);
    if (
      modelAuth?.profileEntity &&
      guard.identity.profileEntity &&
      modelAuth.profileEntity !== guard.identity.profileEntity
    ) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path,
        message: `Guard identity profile '${guard.identity.profileEntity}' mismatches model identity '${modelAuth.profileEntity}'`,
      });
    }
  }
}

function validateActorCondition(params: {
  readonly path: string;
  readonly cond: AuthActorConditionIR;
  readonly profileEntityName: string | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { path, cond, profileEntityName, entityLookup, diagnostics } = params;
  if (cond.kind !== 'actorField' || cond.source !== 'profileField') return;
  validateProfileFieldRef(path, cond.field, profileEntityName, entityLookup, diagnostics);
}

function validateProfileFieldRef(
  path: string,
  field: string | undefined,
  profileEntityName: string | undefined,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (!field) return;
  if (!profileEntityName) {
    diagnostics.push({
      code: 'MISSING_AUTHZ_PROFILE_ENTITY',
      path,
      message: `AuthZ condition references actor.profile.${field}, but no Auth.identity profile entity is configured`,
    });
    return;
  }
  const profile = entityLookup.get(profileEntityName);
  if (profile && !profile.fields.some((f) => f.logicalName === field)) {
    diagnostics.push({
      code: 'UNKNOWN_AUTHZ_PROFILE_FIELD',
      path,
      message: `Unknown profile field '${profileEntityName}.${field}' in AuthZ policy`,
    });
  }
}

function validateHideFieldsRule(params: {
  readonly policyPath: string;
  readonly fields: ReadonlyArray<string>;
  readonly defaultEntityName: string | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { policyPath, fields, defaultEntityName, entityLookup, diagnostics } = params;
  const ent = defaultEntityName ? entityLookup.get(defaultEntityName) : undefined;
  if (!ent) return;
  for (const fieldName of fields) {
    if (!ent.fields.some((f) => f.logicalName === fieldName)) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHZ_FIELD',
        path: policyPath,
        message: `Unknown field '${ent.name}.${fieldName}' in AuthZ hideFields`,
      });
    }
  }
}

function validateRequireRecordRule(params: {
  readonly policyPath: string;
  readonly rule: Extract<AuthzPolicyRuleIR, { readonly kind: 'requireRecord' }>;
  readonly defaultEntityName: string | undefined;
  readonly profileEntityName: string | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { policyPath, rule, defaultEntityName, profileEntityName, entityLookup, diagnostics } =
    params;
  const targetName = rule.entity ?? defaultEntityName;
  if (!targetName || !entityLookup.has(targetName)) {
    diagnostics.push({
      code: 'UNKNOWN_AUTHZ_ENTITY',
      path: policyPath,
      message: `Unknown target entity '${targetName ?? ''}' in AuthZ requireRecord`,
    });
    return;
  }
  collectPredicatesDiagnostics({
    path: policyPath,
    entityName: targetName,
    predicates: rule.predicates,
    entityLookup,
    diagnostics,
  });
  for (const pred of rule.predicates) {
    if (isAuthActorValueRef(pred.value) && pred.value.source === 'profileField') {
      validateProfileFieldRef(
        policyPath,
        pred.value.field,
        profileEntityName,
        entityLookup,
        diagnostics
      );
    }
  }
}

const ONBOARDING_RISK_BOOL_FIELDS = new Set(['active', 'isActive', 'enabled', 'verified']);

function validateOnboardingLockoutCondition(params: {
  readonly policyPath: string;
  readonly ruleKind: 'forbidIf' | 'requireActor';
  readonly cond: AuthActorConditionIR;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { policyPath, ruleKind, cond, diagnostics } = params;
  if (cond.kind !== 'actorField' || cond.source !== 'profileField' || !cond.field) return;
  const isRiskBool = ONBOARDING_RISK_BOOL_FIELDS.has(cond.field);
  if (
    ruleKind === 'requireActor' &&
    ((isRiskBool && cond.operator === 'is' && cond.value === true) ||
      (cond.field === 'role' && cond.operator === 'isNotEmpty'))
  ) {
    diagnostics.push({
      code: 'AUTHZ_SELF_LOCKOUT_CONDITION',
      path: policyPath,
      message: `AuthZ requireActor on profile.${cond.field} (${cond.operator}) locks out newly onboarded users; use opt-out forbidIf(ctx.actor.profile.status.eq('Disabled')) instead`,
    });
  } else if (
    ruleKind === 'forbidIf' &&
    ((isRiskBool && cond.operator === 'isNot' && cond.value === true) ||
      (cond.field === 'role' && cond.operator === 'isEmpty'))
  ) {
    diagnostics.push({
      code: 'AUTHZ_SELF_LOCKOUT_CONDITION',
      path: policyPath,
      message: `AuthZ forbidIf on profile.${cond.field} (${cond.operator}) locks out newly onboarded users before profile setup completes`,
    });
  }
}

function validateSingleAuthzRule(params: {
  readonly policyPath: string;
  readonly rule: AuthzPolicyRuleIR;
  readonly defaultEntityName: string | undefined;
  readonly profileEntityName: string | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { policyPath, rule, defaultEntityName, profileEntityName, entityLookup, diagnostics } =
    params;
  if (rule.kind === 'allowIf' || rule.kind === 'forbidIf' || rule.kind === 'requireActor') {
    for (const cond of rule.conditions) {
      validateActorCondition({
        path: policyPath,
        cond,
        profileEntityName,
        entityLookup,
        diagnostics,
      });
      if (rule.kind === 'forbidIf' || rule.kind === 'requireActor') {
        validateOnboardingLockoutCondition({
          policyPath,
          ruleKind: rule.kind,
          cond,
          diagnostics,
        });
      }
    }
    return;
  }
  if (rule.kind === 'hideFields') {
    validateHideFieldsRule({
      policyPath,
      fields: rule.fields,
      defaultEntityName,
      entityLookup,
      diagnostics,
    });
    return;
  }
  if (rule.kind === 'requireRecord') {
    validateRequireRecordRule({
      policyPath,
      rule,
      defaultEntityName,
      profileEntityName,
      entityLookup,
      diagnostics,
    });
  }
}

function validateAuthzRuleOrder(
  policyPath: string,
  policy: CompiledAuthzPolicyIR,
  diagnostics: DomainDiagnostic[]
): void {
  let lastAllowIdx = -1;
  for (let i = 0; i < policy.rules.length; i++) {
    if (policy.rules[i]?.kind === 'allowIf') lastAllowIdx = i;
  }
  if (lastAllowIdx < 0) return;

  for (let i = 0; i < lastAllowIdx; i++) {
    const rule = policy.rules[i];
    if (!rule) continue;
    if (rule.kind === 'hideFields' && !rule.forAllActors) {
      diagnostics.push({
        code: 'AUTHZ_HIDE_FIELDS_BEFORE_ALLOW_IF',
        path: policyPath,
        message: `AuthZ hideFields([${rule.fields.join(', ')}]) appears before allowIf(...); rules execute top-to-bottom so exempted roles will also have these fields hidden. Move hideFields after allowIf or pass { forAllActors: true }.`,
      });
    } else if (rule.kind === 'requireRecord') {
      diagnostics.push({
        code: 'AUTHZ_REQUIRE_RECORD_BEFORE_ALLOW_IF',
        path: policyPath,
        message: `AuthZ requireRecord appears before allowIf(...); move requireRecord after allowIf so exempted roles are not scoped out.`,
      });
    }
  }
}

function validatePolicyList(params: {
  readonly ownerPath: string;
  readonly ownerEntity: string | undefined;
  readonly guard: CompiledAuthGuardIR | undefined;
  readonly middlewarePolicies: ReadonlyArray<CompiledAuthzPolicyIR> | undefined;
  readonly modelAuth: CompiledAuthIdentityIR | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const {
    ownerPath,
    ownerEntity,
    guard,
    middlewarePolicies,
    modelAuth,
    entityLookup,
    diagnostics,
  } = params;
  const policies = [...(guard?.policies ?? []), ...(middlewarePolicies ?? [])];
  if (policies.length === 0) return;
  const profileEntityName = guard?.identity?.profileEntity ?? modelAuth?.profileEntity;
  for (const policy of policies) {
    const policyPath = `${ownerPath}.authz.${policy.name}`;
    if (policy.traceError) {
      diagnostics.push({
        code: 'AUTHZ_POLICY_TRACE_FAILED',
        path: policyPath,
        message: `Failed to trace Effect AuthZ policy '${policy.name}': ${policy.traceError}`,
      });
    }
    validateAuthzRuleOrder(policyPath, policy, diagnostics);
    const defaultEntityName = policy.targetEntity ?? ownerEntity;
    for (const rule of policy.rules) {
      validateSingleAuthzRule({
        policyPath,
        rule,
        defaultEntityName,
        profileEntityName,
        entityLookup,
        diagnostics,
      });
    }
  }
}

function validatePublicApiExposure(
  api: NonNullable<CompiledDomainIR['api']>,
  queries: ReadonlyArray<CompiledQueryIR>,
  commands: ReadonlyArray<CompiledCommandIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (api.auth?.mode !== 'public') return;
  const queryMap = new Map(queries.map((q) => [q.name, q]));
  const commandMap = new Map(commands.map((c) => [c.name, c]));
  for (const qn of api.queries) {
    const q = queryMap.get(qn);
    if (q && ((q.auth && q.auth.mode !== 'public') || q.middleware.length > 0)) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path: `Api.${api.name}.queries.${qn}`,
        message: `Public API '${api.name}' cannot expose protected query '${qn}'`,
      });
    }
  }
  for (const cn of api.commands) {
    const c = commandMap.get(cn);
    if (c && ((c.auth && c.auth.mode !== 'public') || c.middleware.length > 0)) {
      diagnostics.push({
        code: 'AUTH_MISMATCH',
        path: `Api.${api.name}.commands.${cn}`,
        message: `Public API '${api.name}' cannot expose protected command '${cn}'`,
      });
    }
  }
}

function validateAuth(
  modelAuth: CompiledAuthIdentityIR | undefined,
  queries: ReadonlyArray<CompiledQueryIR>,
  commands: ReadonlyArray<CompiledCommandIR>,
  api: CompiledDomainIR['api'],
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  if (modelAuth) {
    validateIdentityEntities('Model.auth', modelAuth, entityLookup, diagnostics);
  }
  for (const q of queries) {
    validateMemberAuthGuard(
      `Query.${q.name}`,
      q.auth,
      q.middleware.length,
      modelAuth,
      entityLookup,
      diagnostics
    );
    validatePolicyList({
      ownerPath: `Query.${q.name}`,
      ownerEntity: q.fromEntity,
      guard: q.auth,
      middlewarePolicies: q.middlewarePolicies,
      modelAuth,
      entityLookup,
      diagnostics,
    });
  }
  for (const c of commands) {
    validateMemberAuthGuard(
      `Command.${c.name}`,
      c.auth,
      c.middleware.length,
      modelAuth,
      entityLookup,
      diagnostics
    );
    validatePolicyList({
      ownerPath: `Command.${c.name}`,
      ownerEntity: c.targetEntity,
      guard: c.auth,
      middlewarePolicies: c.middlewarePolicies,
      modelAuth,
      entityLookup,
      diagnostics,
    });
  }
  if (!api) return;
  validateMemberAuthGuard(
    `Api.${api.name}`,
    api.auth,
    api.middlewarePolicies?.length ?? 0,
    modelAuth,
    entityLookup,
    diagnostics
  );
  validatePolicyList({
    ownerPath: `Api.${api.name}`,
    ownerEntity: undefined,
    guard: api.auth,
    middlewarePolicies: api.middlewarePolicies,
    modelAuth,
    entityLookup,
    diagnostics,
  });
  validatePublicApiExposure(api, queries, commands, diagnostics);
}

function extractRouteParamNames(route: string): ReadonlyArray<string> {
  const params: string[] = [];
  for (const seg of route.split('/')) {
    if (seg.startsWith(':') && seg.length > 1) params.push(seg.slice(1));
  }
  return params;
}

function validatePageSubscriptions(
  page: CompiledPageIR,
  eventsMap: ReadonlyMap<string, CompiledEventIR>,
  workflowNames: ReadonlySet<string>,
  queryNames: ReadonlySet<string>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const sub of page.subscriptions) {
    if (sub.sourceKind === 'event' && !eventsMap.has(sub.sourceName)) {
      diagnostics.push({
        code: 'UNKNOWN_PAGE_SUBSCRIPTION_EVENT',
        path: `Page.${page.name}.subscriptions.${sub.alias}`,
        message: `Unknown event '${sub.sourceName}'`,
      });
    }
    if (sub.sourceKind === 'workflow' && !workflowNames.has(sub.sourceName)) {
      diagnostics.push({
        code: 'UNKNOWN_PAGE_SUBSCRIPTION_WORKFLOW',
        path: `Page.${page.name}.subscriptions.${sub.alias}`,
        message: `Unknown workflow '${sub.sourceName}'`,
      });
    }
    for (const qn of sub.invalidates) {
      if (!queryNames.has(qn)) {
        diagnostics.push({
          code: 'UNKNOWN_PAGE_INVALIDATE_QUERY',
          path: `Page.${page.name}.subscriptions.${sub.alias}`,
          message: `Unknown invalidate query '${qn}'`,
        });
      }
    }
  }
}

type PageValidationLookups = {
  readonly queryNames: ReadonlySet<string>;
  readonly commandNames: ReadonlySet<string>;
  readonly eventsMap: ReadonlyMap<string, CompiledEventIR>;
  readonly workflowNames: ReadonlySet<string>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
};

function validatePageRouteAndRefs(
  page: CompiledPageIR,
  seenNames: Set<string>,
  seenRoutes: Set<string>,
  lookups: PageValidationLookups,
  diagnostics: DomainDiagnostic[]
): void {
  if (seenNames.has(page.name)) {
    diagnostics.push({
      code: 'DUPLICATE_PAGE',
      path: `Page.${page.name}`,
      message: `Duplicate page '${page.name}'`,
    });
  }
  seenNames.add(page.name);

  if (!page.route.startsWith('/')) {
    diagnostics.push({
      code: 'INVALID_PAGE_ROUTE',
      path: `Page.${page.name}.route`,
      message: `Page route '${page.route}' must start with '/'`,
    });
  }
  const normRoute = page.route.length > 1 ? page.route.replace(/\/+$/, '') : page.route;
  if (seenRoutes.has(normRoute)) {
    diagnostics.push({
      code: 'DUPLICATE_PAGE_ROUTE',
      path: `Page.${page.name}.route`,
      message: `Duplicate page route '${page.route}'`,
    });
  }
  seenRoutes.add(normRoute);

  const declaredParams = new Set(page.params.map((p) => p.name));
  for (const rp of extractRouteParamNames(page.route)) {
    if (!declaredParams.has(rp)) {
      diagnostics.push({
        code: 'PAGE_ROUTE_PARAM_MISSING',
        path: `Page.${page.name}.params`,
        message: `Route segment ':${rp}' is missing from Page params schema`,
      });
    }
  }
  for (const q of page.queries) {
    if (!lookups.queryNames.has(q.queryName)) {
      diagnostics.push({
        code: 'UNKNOWN_PAGE_QUERY',
        path: `Page.${page.name}.queries.${q.alias}`,
        message: `Unknown query '${q.queryName}'`,
      });
    }
  }
  for (const a of page.actions) {
    if (!lookups.commandNames.has(a.commandName)) {
      diagnostics.push({
        code: 'UNKNOWN_PAGE_ACTION',
        path: `Page.${page.name}.actions.${a.alias}`,
        message: `Unknown command '${a.commandName}'`,
      });
    }
  }
}

function validatePages(
  pages: ReadonlyArray<CompiledPageIR>,
  lookups: PageValidationLookups,
  modelAuth: CompiledAuthIdentityIR | undefined,
  diagnostics: DomainDiagnostic[]
): void {
  const seenNames = new Set<string>();
  const seenRoutes = new Set<string>();
  for (const page of pages) {
    validatePageRouteAndRefs(page, seenNames, seenRoutes, lookups, diagnostics);
    validatePageSubscriptions(
      page,
      lookups.eventsMap,
      lookups.workflowNames,
      lookups.queryNames,
      diagnostics
    );
    validateMemberAuthGuard(
      `Page.${page.name}`,
      page.auth,
      page.middleware.length,
      modelAuth,
      lookups.entityLookup,
      diagnostics
    );
    validatePolicyList({
      ownerPath: `Page.${page.name}`,
      ownerEntity: undefined,
      guard: page.auth,
      middlewarePolicies: page.middlewarePolicies,
      modelAuth,
      entityLookup: lookups.entityLookup,
      diagnostics,
    });
  }
}

const VALID_AUTHORITY_ACCESS = new Set(['editor', 'commenter', 'viewer']);
const DENYABLE_AUTHORITY_ACTIONS = new Set([
  'view|create',
  'view|delete',
  'view|update',
  'table|import',
  'table|export',
  'field|read',
  'record|create',
  'record|delete',
  'record|read',
  'record|update',
  'record|comment',
  'record|copy',
  'record|archive',
]);
const VALID_FIELD_MODES = new Set(['hidden', 'read-only']);
const VALID_FIELD_RECORD_ACTIONS = new Set(['record|read', 'record|update', 'record|create']);

function validateAuthorityGrantFields(params: {
  readonly grantPath: string;
  readonly grant: AuthorityTableGrantIR;
  readonly target: CompiledEntityIR;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { grantPath, grant, target, diagnostics } = params;
  const fieldNames = new Set(target.fields.map((f) => f.logicalName));
  for (const [fieldName, restriction] of Object.entries(grant.fields ?? {})) {
    if (!fieldNames.has(fieldName)) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_FIELD',
        path: `${grantPath}.fields.${fieldName}`,
        message: `Unknown field '${target.name}.${fieldName}' in authority grant`,
      });
      continue;
    }
    if (Array.isArray(restriction)) {
      for (const act of restriction) {
        if (!VALID_FIELD_RECORD_ACTIONS.has(act)) {
          diagnostics.push({
            code: 'INVALID_AUTHORITY_FIELD_RESTRICTION',
            path: `${grantPath}.fields.${fieldName}`,
            message: `Invalid field disabled action '${act}'`,
          });
        }
      }
    } else if (typeof restriction === 'string' && !VALID_FIELD_MODES.has(restriction)) {
      diagnostics.push({
        code: 'INVALID_AUTHORITY_FIELD_RESTRICTION',
        path: `${grantPath}.fields.${fieldName}`,
        message: `Invalid field mode '${restriction}'`,
      });
    }
  }
}

function flattenAuthorityFilterPredicates(
  exprs: ReadonlyArray<AuthorityFilterExprIR>
): QueryPredicateIR[] {
  const out: QueryPredicateIR[] = [];
  const visit = (expr: AuthorityFilterExprIR) => {
    if (isAuthorityFilterGroup(expr)) {
      for (const child of expr.items) visit(child);
    } else {
      out.push(expr);
    }
  };
  for (const e of exprs) visit(e);
  return out;
}

function validateAuthorityGrantViews(
  grantPath: string,
  grant: AuthorityTableGrantIR,
  target: CompiledEntityIR,
  diagnostics: DomainDiagnostic[]
): void {
  const viewNames = new Set(target.views.map((v) => v.name));
  for (const viewName of grant.views ?? []) {
    if (!viewNames.has(viewName)) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_VIEW',
        path: `${grantPath}.views`,
        message: `Unknown view '${target.name}.${viewName}' in authority grant`,
      });
    }
  }
}

function validateAuthorityGrant(params: {
  readonly rolePath: string;
  readonly grant: AuthorityTableGrantIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const { rolePath, grant, entityLookup, diagnostics } = params;
  const grantPath = `${rolePath}.grant(${grant.entity})`;
  if (!VALID_AUTHORITY_ACCESS.has(grant.access)) {
    diagnostics.push({
      code: 'INVALID_AUTHORITY_ACCESS',
      path: grantPath,
      message: `Invalid authority access '${grant.access}'; expected editor | commenter | viewer`,
    });
  }
  for (const action of grant.deny ?? []) {
    if (!DENYABLE_AUTHORITY_ACTIONS.has(action)) {
      diagnostics.push({
        code: 'INVALID_AUTHORITY_ACTION',
        path: `${grantPath}.deny`,
        message:
          action === 'view|read'
            ? `Action 'view|read' cannot be denied in authority matrix (server always permits view|read)`
            : `Unsupported deny action '${action}' in authority grant`,
      });
    }
  }
  const target = entityLookup.get(grant.entity);
  if (!target) {
    diagnostics.push({
      code: 'UNKNOWN_AUTHORITY_ENTITY',
      path: grantPath,
      message: `Unknown entity '${grant.entity}' in authority grant`,
    });
    return;
  }
  validateAuthorityGrantViews(grantPath, grant, target, diagnostics);
  validateAuthorityGrantFields({ grantPath, grant, target, diagnostics });
  const filterExprs: AuthorityFilterExprIR[] = [
    ...(grant.where ?? []),
    ...(grant.rowFilter ? [grant.rowFilter] : []),
  ];
  if (filterExprs.length > 0) {
    collectPredicatesDiagnostics({
      path: `${grantPath}.where`,
      entityName: grant.entity,
      predicates: flattenAuthorityFilterPredicates(filterExprs),
      entityLookup,
      diagnostics,
    });
  }
}

function validateAuthorityRole(params: {
  readonly role: CompiledAuthorityRoleIR;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly workflowNames: ReadonlySet<string>;
  readonly routineNames: ReadonlySet<string>;
  readonly folderNames?: ReadonlySet<string>;
  readonly folderPaths?: ReadonlySet<string>;
  readonly dashboardNames?: ReadonlySet<string>;
  readonly artifactNames?: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const {
    role,
    entityLookup,
    workflowNames,
    routineNames,
    folderNames,
    folderPaths,
    dashboardNames,
    artifactNames,
    diagnostics,
  } = params;
  const rolePath = `Authority.role.${role.name}`;
  if (role.traceError) {
    diagnostics.push({
      code: 'AUTHORITY_TRACE_FAILED',
      path: rolePath,
      message: `Failed to trace Effect authority role '${role.name}': ${role.traceError}`,
    });
  }
  for (const grant of role.grants) {
    validateAuthorityGrant({ rolePath, grant, entityLookup, diagnostics });
  }
  for (const node of role.nodes) {
    if (node.nodeType === 'workflow' && node.targetName && !workflowNames.has(node.targetName)) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_NODE',
        path: `${rolePath}.nodes`,
        message: `Unknown workflow '${node.targetName}' in authority role '${role.name}'`,
      });
    }
    if (node.nodeType === 'routine' && node.targetName && !routineNames.has(node.targetName)) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_NODE',
        path: `${rolePath}.nodes`,
        message: `Unknown routine '${node.targetName}' in authority role '${role.name}'`,
      });
    }
    if (node.nodeType === 'folder') {
      const hasKnownFolders =
        (folderNames !== undefined && folderNames.size > 0) ||
        (folderPaths !== undefined && folderPaths.size > 0);
      if (hasKnownFolders) {
        const pathMatches = node.targetPath ? Boolean(folderPaths?.has(node.targetPath)) : false;
        const nameMatches = node.targetName ? Boolean(folderNames?.has(node.targetName)) : false;
        if (
          (node.targetPath && !pathMatches && !nameMatches) ||
          (!node.targetPath && node.targetName && !nameMatches)
        ) {
          diagnostics.push({
            code: 'UNKNOWN_AUTHORITY_NODE',
            path: `${rolePath}.nodes`,
            message: `Unknown folder '${node.targetPath ?? node.targetName}' in authority role '${role.name}'`,
          });
        }
      }
    }
    if (
      node.nodeType === 'dashboard' &&
      node.targetName &&
      dashboardNames &&
      dashboardNames.size > 0 &&
      !dashboardNames.has(node.targetName)
    ) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_NODE',
        path: `${rolePath}.nodes`,
        message: `Unknown dashboard '${node.targetName}' in authority role '${role.name}'`,
      });
    }
    if (
      node.nodeType === 'artifact' &&
      node.targetName &&
      artifactNames &&
      artifactNames.size > 0 &&
      !artifactNames.has(node.targetName)
    ) {
      diagnostics.push({
        code: 'UNKNOWN_AUTHORITY_NODE',
        path: `${rolePath}.nodes`,
        message: `Unknown artifact '${node.targetName}' in authority role '${role.name}'`,
      });
    }
  }
}

function validateAuthorityMatrix(params: {
  readonly authority: CompiledAuthorityMatrixIR | undefined;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly workflowNames: ReadonlySet<string>;
  readonly routineNames: ReadonlySet<string>;
  readonly folderNames?: ReadonlySet<string>;
  readonly folderPaths?: ReadonlySet<string>;
  readonly dashboardNames?: ReadonlySet<string>;
  readonly artifactNames?: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): void {
  const {
    authority,
    entityLookup,
    workflowNames,
    routineNames,
    folderNames,
    folderPaths,
    dashboardNames,
    artifactNames,
    diagnostics,
  } = params;
  if (!authority) return;
  const rolesByName = new Map<string, CompiledAuthorityRoleIR>();
  for (const role of authority.roles) {
    if (rolesByName.has(role.name)) {
      diagnostics.push({
        code: 'DUPLICATE_AUTHORITY_ROLE',
        path: `Authority.role.${role.name}`,
        message: `Duplicate authority role '${role.name}'`,
      });
    } else {
      rolesByName.set(role.name, role);
    }
    validateAuthorityRole({
      role,
      entityLookup,
      workflowNames,
      routineNames,
      folderNames,
      folderPaths,
      dashboardNames,
      artifactNames,
      diagnostics,
    });
  }
  if (typeof authority.defaultRole === 'string') {
    const defRole = rolesByName.get(authority.defaultRole);
    if (!defRole || defRole.enabled === false) {
      diagnostics.push({
        code: 'INVALID_AUTHORITY_DEFAULT_ROLE',
        path: 'Authority.defaultRole',
        message: !defRole
          ? `Authority defaultRole '${authority.defaultRole}' does not match any declared role`
          : `Authority defaultRole '${authority.defaultRole}' cannot point to a disabled role`,
      });
    }
  }
}

function validateModuleNames(
  moduleNames: ReadonlyArray<string>,
  diagnostics: DomainDiagnostic[]
): void {
  const seen = new Set<string>();
  for (const name of moduleNames) {
    if (seen.has(name)) {
      diagnostics.push({
        code: 'DUPLICATE_MODULE',
        path: `Module.${name}`,
        message: `Duplicate module '${name}'`,
      });
    }
    seen.add(name);
  }
}

function collectDomainEvents(model: DomainModelDef): Map<string, CompiledEventIR> {
  const eventsMap = new Map<string, CompiledEventIR>();
  for (const e of model.events) eventsMap.set(e.name, e.toIR());
  for (const c of model.commands) {
    for (const e of c.emits ?? []) eventsMap.set(e.name, e.toIR());
  }
  for (const wf of model.workflows) {
    eventsMap.set(wf.event.name, wf.event.toIR());
    for (const e of wf.emits ?? []) eventsMap.set(e.name, e.toIR());
  }
  for (const p of model.projections) eventsMap.set(p.onEvent.name, p.onEvent.toIR());
  return eventsMap;
}

function toCompiledConditionalRollupField(
  common: Omit<CompiledFieldIR, 'type'>,
  spec: Extract<
    ReturnType<typeof resolveEntityComputedSpecs>[string],
    { readonly _kind: 'ComputedConditionalRollup' }
  >
): CompiledFieldIR {
  return {
    ...common,
    type: 'conditionalRollup',
    ...(spec.formatting ? { formatting: spec.formatting } : {}),
    conditionalRollup: {
      targetEntity: spec.targetEntity,
      targetField: spec.targetField,
      expression: spec.expression,
      condition: spec.condition,
      ...(spec.baseId !== undefined ? { baseId: spec.baseId } : {}),
      ...(spec.timeZone !== undefined ? { timeZone: spec.timeZone } : {}),
      ...(spec.formatting !== undefined ? { formatting: spec.formatting } : {}),
    },
  };
}

function toCompiledConditionalLookupField(
  common: Omit<CompiledFieldIR, 'type'>,
  spec: Extract<
    ReturnType<typeof resolveEntityComputedSpecs>[string],
    { readonly _kind: 'ComputedConditionalLookup' }
  >
): CompiledFieldIR {
  return {
    ...common,
    type: 'conditionalLookup',
    ...(spec.formatting ? { formatting: spec.formatting } : {}),
    conditionalLookup: {
      targetEntity: spec.targetEntity,
      targetField: spec.targetField,
      condition: spec.condition,
      ...(spec.baseId !== undefined ? { baseId: spec.baseId } : {}),
      ...(spec.isUnique !== undefined ? { isUnique: spec.isUnique } : {}),
    },
  };
}

function toCompiledConditionalField(
  common: Omit<CompiledFieldIR, 'type'>,
  spec: ReturnType<typeof resolveEntityComputedSpecs>[string]
): CompiledFieldIR | undefined {
  if (isComputedConditionalRollupDef(spec)) {
    return toCompiledConditionalRollupField(common, spec);
  }
  if (isComputedConditionalLookupDef(spec)) {
    return toCompiledConditionalLookupField(common, spec);
  }
  return undefined;
}

function toCompiledFormulaField(
  common: Omit<CompiledFieldIR, 'type'>,
  spec: Extract<
    ReturnType<typeof resolveEntityComputedSpecs>[string],
    { readonly expression: string; readonly referencedFields: ReadonlyArray<string> }
  >
): CompiledFieldIR {
  const precisionPatch = spec.precision !== undefined ? { precision: spec.precision } : {};
  return {
    ...common,
    type: 'formula',
    ...(spec.valueType ? { inferredValueType: spec.valueType } : {}),
    ...precisionPatch,
    ...(spec.formatting ? { formatting: spec.formatting } : {}),
    formula: {
      expression: spec.expression,
      referencedFields: spec.referencedFields,
      ...precisionPatch,
      ...(spec.hasRawBraces ? { hasRawBraces: true } : {}),
    },
  };
}

function toCompiledComputedField(
  logicalName: string,
  spec: ReturnType<typeof resolveEntityComputedSpecs>[string]
): CompiledEntityIR['fields'][number] | undefined {
  const common = {
    logicalName,
    displayName: spec.displayName ?? logicalName,
    isPrimary: false,
    isIdField: false,
    optional: true,
    notNull: false,
    unique: false,
  };
  if (isFormulaExpr(spec)) return toCompiledFormulaField(common, spec);
  const conditional = toCompiledConditionalField(common, spec);
  if (conditional) return conditional;
  const relMeta = isComputedRollupDef(spec) ? spec : isComputedLookupDef(spec) ? spec : undefined;
  if (!relMeta) return undefined;
  const formattingPatch = relMeta.formatting ? { formatting: relMeta.formatting } : {};
  const invPatch = {
    ...(relMeta.inverseSourceEntity ? { inverseSourceEntity: relMeta.inverseSourceEntity } : {}),
    ...(relMeta.inverseLinkField ? { inverseLinkField: relMeta.inverseLinkField } : {}),
  };
  return isComputedRollupDef(spec)
    ? {
        ...common,
        type: 'rollup',
        ...formattingPatch,
        rollup: {
          relationField: spec.relationField,
          targetField: spec.targetField,
          expression: spec.expression,
          ...(spec.filter !== undefined ? { filter: spec.filter } : {}),
          ...invPatch,
        },
      }
    : {
        ...common,
        type: 'lookup',
        ...formattingPatch,
        lookup: {
          relationField: relMeta.relationField,
          targetField: relMeta.targetField,
          ...invPatch,
        },
      };
}

function compileComputedEntityFields(
  entity: EntityDef,
  existingFieldNames: Set<string>,
  diagnostics: DomainDiagnostic[]
): CompiledFieldIR[] {
  const result: CompiledFieldIR[] = [];
  for (const [logicalName, spec] of Object.entries(resolveEntityComputedSpecs(entity))) {
    if (existingFieldNames.has(logicalName)) {
      diagnostics.push({
        code: 'DUPLICATE_COMPUTED_FIELD',
        path: `${entity.name}.${logicalName}`,
        message: `Computed field '${logicalName}' collides with an existing schema field on '${entity.name}'`,
      });
      continue;
    }
    existingFieldNames.add(logicalName);
    const compiled = toCompiledComputedField(logicalName, spec);
    if (compiled) result.push(compiled);
  }
  return result;
}

function compileModelEntities(
  model: DomainModelDef,
  brandEntityMap: ReadonlyMap<string, string>,
  diagnostics: DomainDiagnostic[]
): CompiledEntityIR[] {
  return model.entities.map((entity) => {
    const baseCompiled = compileEntityFieldsFromSchema(entity.fields, brandEntityMap, entity.name);
    const existingNames = new Set(baseCompiled.fields.map((f) => f.logicalName));
    const computedFields = compileComputedEntityFields(entity, existingNames, diagnostics);
    const fields = [...baseCompiled.fields, ...computedFields];
    const fieldMap = new Map(fields.map((f) => [f.logicalName, f]));
    const idBrand = extractEntityIdBrand(entity.fields);
    const idMeta = resolveEntityIdMeta(entity);
    const isExt = isExternalEntity(entity);
    const invariants = compileEntityInvariants(entity, fieldMap, diagnostics);
    return {
      name: entity.name,
      ...(entity.options.displayName ? { displayName: entity.options.displayName } : {}),
      brandName: idBrand?.brandName,
      idBrand: idMeta.idBrand,
      idFieldName: idBrand?.idFieldName,
      writeMode: entity.options.writeMode ?? 'open',
      ...(entity.options.removalPolicy ? { removalPolicy: entity.options.removalPolicy } : {}),
      ...(isExt ? { ownership: 'external' as const, externalSource: entity.externalSource } : {}),
      renamedFrom: entity.options.renamedFrom,
      description: entity.options.description,
      primaryFieldName: baseCompiled.primaryFieldName,
      fields,
      views: compileViews(entity, fieldMap, diagnostics),
      ...(invariants.length > 0 ? { invariants } : {}),
    };
  });
}

function compileEntityInvariants(
  entity: EntityDef,
  fieldMap: ReadonlyMap<string, CompiledFieldIR>,
  diagnostics: DomainDiagnostic[]
): ReadonlyArray<CompiledInvariantIR> {
  const raw = entity.options.invariants;
  if (!raw || raw.length === 0) return [];
  const compiled: CompiledInvariantIR[] = [];
  for (const inv of raw) {
    const ir = compileInvariantIR(inv);
    for (const fieldName of ir.fields) {
      if (!fieldMap.has(fieldName)) {
        diagnostics.push({
          code: 'UNKNOWN_INVARIANT_FIELD',
          path: `${entity.name}.invariants.${ir.name}`,
          message: `Invariant '${ir.name}' references unknown field '${fieldName}' on '${entity.name}'`,
        });
      }
    }
    compiled.push(ir);
  }
  return compiled;
}

function collectNestedFolderNames(
  folders: ReadonlyArray<NonNullable<CompiledDomainIR['folders']>[number]>
): Set<string> {
  const folderNames = new Set<string>();
  const visit = (list: ReadonlyArray<NonNullable<CompiledDomainIR['folders']>[number]>) => {
    for (const f of list) {
      folderNames.add(f.name);
      for (const item of f.items) {
        if (item.kind === 'folder') visit([item.folder]);
      }
    }
  };
  visit(folders);
  return folderNames;
}

function collectModelArtifacts(
  model: DomainModelDef,
  treeDefs: ReadonlyArray<TreeDef>
): CompiledArtifactIR[] {
  const byName = new Map<string, CompiledArtifactIR>();
  for (const art of model.artifacts ?? []) {
    if (!byName.has(art.name)) {
      byName.set(art.name, art.toIR());
    }
  }
  for (const tree of treeDefs) {
    for (const node of collectTreeSubtreeNodes(tree)) {
      if (node.nodeKind === 'artifact' && isArtifactDef(node.target)) {
        if (!byName.has(node.target.name)) {
          byName.set(node.target.name, node.target.toIR());
        }
      }
    }
  }
  return Array.from(byName.values());
}

function collectAndValidateTrees(params: {
  readonly trees: ReadonlyArray<CompiledTreeIR>;
  readonly entityLookup: ReadonlyMap<string, CompiledEntityIR>;
  readonly workflowNames: ReadonlySet<string>;
  readonly routineNames: ReadonlySet<string>;
  readonly dashboardNames: ReadonlySet<string>;
  readonly artifactNames: ReadonlySet<string>;
  readonly diagnostics: DomainDiagnostic[];
}): {
  readonly folderNames: Set<string>;
  readonly folderPaths: Set<string>;
} {
  const {
    trees,
    entityLookup,
    workflowNames,
    routineNames,
    dashboardNames,
    artifactNames,
    diagnostics,
  } = params;
  const seenPaths = new Set<string>();
  const folderNames = new Set<string>();
  const folderPaths = new Set<string>();

  const validateNode = (treeName: string, node: CompiledTreeNodeIR): void => {
    if (seenPaths.has(node.path)) {
      diagnostics.push({
        code: 'DUPLICATE_TREE_PATH',
        path: `Tree.${treeName}.${node.path}`,
        message: `Duplicate logical tree path '${node.path}' in tree '${treeName}'`,
      });
    } else {
      seenPaths.add(node.path);
    }

    if (node.nodeKind === 'folder') {
      folderPaths.add(node.path);
      folderNames.add(node.label);
      if (node.targetName) folderNames.add(node.targetName);
    } else if (node.nodeKind === 'entity') {
      if (!node.targetName || !entityLookup.has(node.targetName)) {
        diagnostics.push({
          code: 'UNKNOWN_TREE_NODE_TARGET',
          path: `Tree.${treeName}.${node.path}`,
          message: `Tree node '${node.path}' references unknown entity '${node.targetName ?? node.label}'`,
        });
      }
    } else if (node.nodeKind === 'workflow') {
      if (!node.targetName || !workflowNames.has(node.targetName)) {
        diagnostics.push({
          code: 'UNKNOWN_TREE_NODE_TARGET',
          path: `Tree.${treeName}.${node.path}`,
          message: `Tree node '${node.path}' references unknown workflow '${node.targetName ?? node.label}'`,
        });
      }
    } else if (node.nodeKind === 'routine') {
      if (!node.targetName || !routineNames.has(node.targetName)) {
        diagnostics.push({
          code: 'UNKNOWN_TREE_NODE_TARGET',
          path: `Tree.${treeName}.${node.path}`,
          message: `Tree node '${node.path}' references unknown routine '${node.targetName ?? node.label}'`,
        });
      }
    } else if (node.nodeKind === 'dashboard') {
      if (!node.targetName || !dashboardNames.has(node.targetName)) {
        diagnostics.push({
          code: 'UNKNOWN_TREE_NODE_TARGET',
          path: `Tree.${treeName}.${node.path}`,
          message: `Tree node '${node.path}' references unknown dashboard '${node.targetName ?? node.label}'`,
        });
      }
    } else if (node.nodeKind === 'artifact') {
      if (!node.targetName || !artifactNames.has(node.targetName)) {
        diagnostics.push({
          code: 'UNKNOWN_TREE_NODE_TARGET',
          path: `Tree.${treeName}.${node.path}`,
          message: `Tree node '${node.path}' references unknown artifact '${node.targetName ?? node.label}'`,
        });
      }
    }

    for (const child of node.children ?? []) {
      validateNode(treeName, child);
    }
  };

  for (const tree of trees) {
    for (const root of tree.nodes) {
      validateNode(tree.name, root);
    }
  }

  return { folderNames, folderPaths };
}

function toCrossBaseDependency(
  hostEntity: string,
  field: CompiledFieldIR,
  target: CompiledEntityIR
): CrossBaseDependencyIR {
  const link = field.link!;
  return {
    hostEntity,
    hostField: field.logicalName,
    hostBaseId: '',
    targetEntity: target.name,
    foreignBaseId: target.externalSource?.foreignBaseId ?? 'unknown',
    foreignTableId: target.externalSource?.foreignTableId ?? '',
    isOneWay: link.isOneWay,
    relationship: link.relationship,
    ...(target.externalSource?.unreadableForeignBase ? { unreadableForeignBase: true } : {}),
    ...(!link.isOneWay ? { requiresReciprocalSchemaCapability: true } : {}),
  };
}

function collectStaticCrossBaseDependencies(
  entities: ReadonlyArray<CompiledEntityIR>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>
): CrossBaseDependencyIR[] {
  const deps: CrossBaseDependencyIR[] = [];
  for (const entity of entities) {
    if (entity.ownership === 'external') continue;
    for (const field of entity.fields) {
      if (field.type !== 'link' || !field.link) continue;
      const target = entityLookup.get(field.link.targetEntity);
      if (target?.ownership === 'external') {
        deps.push(toCrossBaseDependency(entity.name, field, target));
      }
    }
  }
  return deps;
}

function toSeedRowRecord(value: object): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = v;
  }
  return out;
}

function normalizeCompilerSeedEntries(
  seeds: DomainModelDef['seeds']
): ReadonlyArray<readonly [string, ReadonlyArray<Readonly<Record<string, unknown>>>]> {
  if (!seeds) return [];
  if (Array.isArray(seeds)) {
    return seeds.map((ds) => [ds.entity.name, ds.rows.map(toSeedRowRecord)] as const);
  }
  return Object.entries(seeds);
}

function validateSeedRowRequiredFields(
  entityName: string,
  rowIdx: number,
  row: Readonly<Record<string, unknown>>,
  requiredFields: ReadonlyArray<CompiledFieldIR>,
  diagnostics: DomainDiagnostic[]
): void {
  for (const field of requiredFields) {
    const val = row[field.logicalName];
    if (val !== undefined && val !== null && val !== '') continue;
    const hint =
      field.type === 'user'
        ? ` Wrap '${field.logicalName}' in Schema.optional(Schema.String.pipe(Teable.user())) because workspace user IDs are unknown at seed time.`
        : val === ''
          ? ` Teable stores empty string "" as null — wrap optional text fields in Schema.optional(Schema.String) or provide a non-empty value.`
          : '';
    diagnostics.push({
      code: 'SEED_MISSING_REQUIRED_FIELD',
      path: `Seeds.${entityName}[${rowIdx}].${field.logicalName}`,
      message: `Seed row #${rowIdx} for '${entityName}' is missing required field '${field.logicalName}' (type: ${field.type}).${hint}`,
    });
  }
}

function validateSeedEntityRows(
  entity: CompiledEntityIR,
  entityDef: EntityDef | undefined,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  diagnostics: DomainDiagnostic[]
): void {
  const requiredFields = entity.fields.filter(
    (f) =>
      isWritableFieldIR(f) && !f.isIdField && f.type !== 'checkbox' && (f.notNull || f.isPrimary)
  );
  const invariants = entityDef?.options.invariants ?? [];

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
    const row = rows[rowIdx];
    if (!row) continue;
    validateSeedRowRequiredFields(entity.name, rowIdx, row, requiredFields, diagnostics);
    if (invariants.length > 0) {
      const invRes = evaluateEntityInvariants(invariants, row);
      if (!invRes.ok) {
        diagnostics.push({
          code: 'SEED_INVARIANT_VIOLATION',
          path: `Seeds.${entity.name}[${rowIdx}].${invRes.name}`,
          message: `Seed row #${rowIdx} for '${entity.name}' violates invariant '${invRes.name}' (${invRes.tag}): ${invRes.message}`,
        });
      }
    }
  }
}

function validateModelSeeds(
  seeds: DomainModelDef['seeds'],
  entityDefs: ReadonlyArray<EntityDef>,
  entityLookup: ReadonlyMap<string, CompiledEntityIR>,
  diagnostics: DomainDiagnostic[]
): void {
  const defByName = new Map(entityDefs.map((e) => [e.name, e] as const));
  for (const [entityName, rows] of normalizeCompilerSeedEntries(seeds)) {
    const entity = entityLookup.get(entityName);
    if (!entity || entity.ownership === 'external') continue;
    validateSeedEntityRows(entity, defByName.get(entityName), rows, diagnostics);
  }
}

function collectModelRejectionCatalog(model: DomainModelDef): ReadonlyArray<RejectionMeta> {
  const byTag = new Map<string, RejectionMeta>();
  const register = (candidate: unknown) => {
    if (!isRejectionClass(candidate)) return;
    const meta = extractRejectionMeta(candidate);
    if (!byTag.has(meta.tag)) byTag.set(meta.tag, meta);
  };
  for (const rej of model.rejections ?? []) register(rej);
  for (const cmd of model.commands) {
    for (const r of cmd.rejects ?? []) register(r);
  }
  for (const saga of model.sagas ?? []) {
    for (const r of saga.rejects ?? []) register(r);
  }
  for (const ent of model.entities) {
    for (const inv of ent.options.invariants ?? []) register(inv.rejection);
  }
  return Array.from(byTag.values());
}

function compileModelPolicies(model: DomainModelDef): ReadonlyArray<CompiledPolicyIR> {
  const seen = new Set<string>();
  const out: CompiledPolicyIR[] = [];
  const all = [...(model.policies ?? []), ...model.workflows.filter(isPolicyDef)];
  for (const pol of all) {
    if (seen.has(pol.name)) continue;
    seen.add(pol.name);
    const toPolicyIR: () => CompiledPolicyIR = pol.toIR;
    out.push(toPolicyIR());
  }
  return out;
}

function compileModelCommands(model: DomainModelDef): CompiledCommandIR[] {
  return model.commands.map((c) => {
    const ir = c.toIR();
    return isTransitionCommandDef(c) && !ir.transition
      ? { ...ir, transition: c.transitionMeta }
      : ir;
  });
}

function compileModelWorkflows(model: DomainModelDef): CompiledWorkflowIR[] {
  const extraPolicies = (model.policies ?? []).filter((pol) => !model.workflows.includes(pol));
  return [...model.workflows, ...extraPolicies].map((wf) => wf.toIR());
}

function reportDuplicateMemberName(
  seen: Set<string>,
  name: string,
  kind: 'Query' | 'Command',
  diagnostics: DomainDiagnostic[]
): void {
  if (seen.has(name)) {
    diagnostics.push({
      code: kind === 'Query' ? 'DUPLICATE_QUERY_NAME' : 'DUPLICATE_COMMAND_NAME',
      path: `${kind}.${name}`,
      message: `Duplicate ${kind.toLowerCase()} '${name}'`,
    });
  }
  seen.add(name);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function extractStoryStepTarget(step: object, fallbackKind: string): string {
  const candidateKeys = [
    'page',
    'saga',
    'command',
    'query',
    'event',
    'policy',
    'workflow',
    'workflowName',
    'service',
    'entity',
    'field',
    'fields',
    'errorTag',
    'target',
    'duration',
  ];
  for (const key of candidateKeys) {
    const desc = Object.getOwnPropertyDescriptor(step, key);
    if (!desc) continue;
    const val: unknown = desc.value;
    if (typeof val === 'string' && val.length > 0) return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    if (isUnknownArray(val)) {
      const parts: string[] = [];
      for (const item of val) {
        if (typeof item === 'string') {
          parts.push(item);
        } else if (typeof item === 'object' && item !== null) {
          const name = readOptionalStoryString(item, 'name');
          if (name) parts.push(name);
        }
      }
      if (parts.length > 0) return parts.join(',');
    }
    if (typeof val === 'object' && val !== null) {
      const name = readOptionalStoryString(val, 'name');
      if (name) return name;
    }
  }
  return fallbackKind;
}

function summarizeStoryStep(step: StoryStepDef): CompiledStoryStepSummaryIR {
  const stepKind: string = step.kind;
  const stepObj: object = step;
  switch (step.kind) {
    case 'given': {
      const target = Array.isArray(step.seeds)
        ? step.seeds.map((s) => s.entity.name).join(',')
        : Object.keys(step.seeds).join(',');
      return { kind: step.kind, target };
    }
    case 'as':
      return {
        kind: step.kind,
        target:
          step.actor.roles.length > 0
            ? `${step.actor.userId}(${step.actor.roles.join(',')})`
            : step.actor.userId,
      };
    case 'withMocks':
      return { kind: step.kind, target: Object.keys(step.mocks).join(',') };
    case 'when':
      return {
        kind: step.kind,
        target: typeof step.command === 'string' ? step.command : step.command.name,
      };
    case 'query':
      return {
        kind: step.kind,
        target: typeof step.query === 'string' ? step.query : step.query.name,
      };
    case 'expectOk':
      return { kind: step.kind, target: 'ok' };
    case 'expectReject':
      return { kind: step.kind, target: step.errorTag };
    case 'expectRows':
      return {
        kind: step.kind,
        target: typeof step.matcher === 'number' ? `count=${step.matcher}` : 'predicate',
        ...(step.description ? { label: step.description } : {}),
      };
    case 'expectHidden':
      return { kind: step.kind, target: step.field };
    case 'expectWorkflow':
      return { kind: step.kind, target: step.workflowName };
    case 'clickButton':
      return {
        kind: step.kind,
        target: `${typeof step.entity === 'string' ? step.entity : step.entity.name}.${step.buttonField}`,
        ...(step.description ? { label: step.description } : {}),
      };
    case 'submitForm':
      return {
        kind: step.kind,
        target: `${typeof step.entity === 'string' ? step.entity : step.entity.name}.${step.formView}`,
        ...(step.description ? { label: step.description } : {}),
      };
    case 'triggerWebhook':
      return {
        kind: step.kind,
        target: typeof step.event === 'string' ? step.event : step.event.name,
        ...(step.description ? { label: step.description } : {}),
      };
    case 'triggerConnectorEvent':
      return {
        kind: step.kind,
        target: step.event
          ? typeof step.event === 'string'
            ? step.event
            : step.event.name
          : `${step.toolkit ?? 'connector'}:${step.eventType ?? 'event'}`,
        ...(step.description ? { label: step.description } : {}),
      };
    case 'receiveEmail':
      return {
        kind: step.kind,
        target: step.email.subject,
        ...(step.description ? { label: step.description } : {}),
      };
    case 'expectEmailSent':
      return {
        kind: step.kind,
        target: 'email',
        ...(step.description ? { label: step.description } : {}),
      };
    case 'expectRecord':
      return {
        kind: step.kind,
        target: typeof step.entity === 'string' ? step.entity : step.entity.name,
        ...(step.description ? { label: step.description } : {}),
      };
    default: {
      const label =
        readOptionalStoryString(stepObj, 'description') ??
        readOptionalStoryString(stepObj, 'label');
      return {
        kind: stepKind,
        target: extractStoryStepTarget(stepObj, stepKind),
        ...(label ? { label } : {}),
      };
    }
  }
}

function readOptionalStoryString(story: object, key: string): string | undefined {
  const val = Object.getOwnPropertyDescriptor(story, key)?.value;
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readOptionalStoryStringArray(
  story: object,
  key: string
): ReadonlyArray<string> | undefined {
  const val = Object.getOwnPropertyDescriptor(story, key)?.value;
  if (!Array.isArray(val)) return undefined;
  const items: ReadonlyArray<unknown> = val;
  const strings = items.filter((item): item is string => typeof item === 'string');
  return strings.length > 0 ? strings : undefined;
}

function compileModelStories(
  stories: ReadonlyArray<DeclarativeStoryDef> | undefined
): ReadonlyArray<CompiledStoryMetaIR> {
  if (!stories || stories.length === 0) return [];
  return stories.map((story) => {
    const feature = readOptionalStoryString(story, 'feature');
    const actor = readOptionalStoryString(story, 'actor');
    const goal = readOptionalStoryString(story, 'goal');
    const tags = readOptionalStoryStringArray(story, 'tags');
    const acceptanceCriteria = readOptionalStoryStringArray(story, 'acceptanceCriteria');
    const rawSteps = Object.getOwnPropertyDescriptor(story, 'steps')?.value;
    const stepsList = Array.isArray(rawSteps) ? story.steps : [];
    return {
      name: story.name,
      ...(feature ? { feature } : {}),
      ...(actor ? { actor } : {}),
      ...(goal ? { goal } : {}),
      ...(tags ? { tags } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      steps: stepsList.map(summarizeStoryStep),
    };
  });
}

export function compileDomainSync(model: DomainModelDef): CompiledDomainIR {
  const diagnostics: DomainDiagnostic[] = [];
  const moduleNames = model.moduleNames ?? [];
  validateModuleNames(moduleNames, diagnostics);
  const brandEntityMap = buildBrandMap(model.entities, diagnostics);
  const compiledEntities = compileModelEntities(model, brandEntityMap, diagnostics);

  const entityLookup = new Map(compiledEntities.map((e) => [e.name, e]));
  const computedResolver = createComputedFieldResolver(compiledEntities, entityLookup, diagnostics);
  computedResolver.validateAll();

  const queries = model.queries.map((q) => q.toIR());
  const seenQueryNames = new Set<string>();
  for (const q of queries) {
    reportDuplicateMemberName(seenQueryNames, q.name, 'Query', diagnostics);
    validateQuery(q, entityLookup, diagnostics);
  }

  const commands = compileModelCommands(model);
  const seenCommandNames = new Set<string>();
  for (const c of commands) {
    reportDuplicateMemberName(seenCommandNames, c.name, 'Command', diagnostics);
    validateCommand(c, entityLookup, diagnostics);
  }

  const eventsMap = collectDomainEvents(model);
  validateEvents(eventsMap, entityLookup, diagnostics);
  const workflows = compileModelWorkflows(model);
  validateWorkflows(workflows, eventsMap, entityLookup, diagnostics);
  const policies = compileModelPolicies(model);
  const sagas = (model.sagas ?? []).map((s) => compileSagaIR(s));
  const rejections = collectModelRejectionCatalog(model);
  const stories = compileModelStories(model.stories);

  const routines = model.routines.map((r) => r.toIR());
  const api = model.api?.toIR();
  validateRoutinesAndApi(routines, queries, commands, entityLookup, api, diagnostics);

  const modelAuth = model.auth?.toIR();
  validateAuth(modelAuth, queries, commands, api, entityLookup, diagnostics);

  const pages = (model.pages ?? []).map((p) => p.toIR());
  const workflowNames = new Set(workflows.map((w) => w.name));
  const routineNames = new Set(routines.map((r) => r.name));
  validatePages(
    pages,
    {
      queryNames: new Set(queries.map((q) => q.name)),
      commandNames: new Set(commands.map((c) => c.name)),
      eventsMap,
      workflowNames,
      entityLookup,
    },
    modelAuth,
    diagnostics
  );

  const queryLibrary = (model.queryLibraries ?? []).map((q) => q.toIR());
  const folders = (model.folders ?? []).map((f) => f.toIR());
  const treeDefs = model.trees ?? [];
  const trees = treeDefs.map((t) => t.toIR());
  const artifacts = collectModelArtifacts(model, treeDefs);
  const dashboards = (model.dashboards ?? []).map((d) => d.toIR());
  const dashboardNames = new Set(dashboards.map((d) => d.name));
  const artifactNames = new Set(artifacts.map((a) => a.name));
  const treeValidation = collectAndValidateTrees({
    trees,
    entityLookup,
    workflowNames,
    routineNames,
    dashboardNames,
    artifactNames,
    diagnostics,
  });
  const combinedFolderNames = new Set([
    ...collectNestedFolderNames(folders),
    ...treeValidation.folderNames,
  ]);
  const secrets = (model.secrets ?? []).map((s) => s.toIR());
  const rawIntegrationEntries = [
    ...(model.integrations ?? []).map((i) => i.toIR()),
    ...(model.externalServices ?? [])
      .map((svc) => svc.integration?.toIR())
      .filter((i): i is NonNullable<typeof i> => Boolean(i)),
  ];
  const integrationMap = new Map<
    string,
    {
      readonly toolkit: string;
      readonly alias: string;
      readonly actions: string[];
      readonly events: string[];
      readonly required: boolean;
      readonly source: 'composio' | 'native' | 'any';
      readonly description?: string;
    }
  >();
  for (const item of rawIntegrationEntries) {
    const existing = integrationMap.get(item.alias);
    if (!existing) {
      integrationMap.set(item.alias, {
        toolkit: item.toolkit,
        alias: item.alias,
        actions: [...item.actions],
        events: [...item.events],
        required: item.required,
        source: item.source,
        ...(item.description !== undefined ? { description: item.description } : {}),
      });
    } else {
      if (existing.toolkit.trim().toLowerCase() !== item.toolkit.trim().toLowerCase()) {
        diagnostics.push({
          code: 'DUPLICATE_INTEGRATION_ALIAS',
          path: `Integration.${item.alias}`,
          message: `Integration alias '${item.alias}' conflicts between toolkits '${existing.toolkit}' and '${item.toolkit}'`,
        });
      }
      for (const a of item.actions) {
        if (!existing.actions.includes(a)) existing.actions.push(a);
      }
      for (const ev of item.events) {
        if (!existing.events.includes(ev)) existing.events.push(ev);
      }
    }
  }

  const externalServices: ReadonlyArray<CompiledExternalServiceIR> = (
    model.externalServices ?? []
  ).map((svc) => {
    const integ = svc.integration?.toIR();
    const compiledOps: CompiledExternalOperationIR[] = Object.entries(svc.operations ?? {}).map(
      ([opName, opSpec]) => {
        const actionSlug = typeof opSpec.action === 'string' ? opSpec.action.trim() : '';
        const endpointPath = typeof opSpec.endpoint === 'string' ? opSpec.endpoint.trim() : '';
        const hasExecute = typeof opSpec.execute === 'function';
        if (actionSlug && endpointPath) {
          diagnostics.push({
            code: 'INVALID_EXTERNAL_OPERATION_BINDING',
            path: `ExternalService.${svc.name}.operations.${opName}`,
            message: `Operation '${opName}' on '${svc.name}' cannot specify both 'action' and 'endpoint'`,
          });
        }
        if (integ && integ.source === 'native' && (actionSlug || endpointPath)) {
          diagnostics.push({
            code: 'INVALID_EXTERNAL_OPERATION_BINDING',
            path: `ExternalService.${svc.name}.operations.${opName}`,
            message: `Operation '${opName}' on '${svc.name}' cannot bind '${actionSlug ? 'action' : 'endpoint'}' when integration '${integ.alias}' has source: 'native'; use 'execute' with ctx.getToken() or source: 'any' | 'composio'`,
          });
        }
        let binding: CompiledExternalOperationBindingIR | undefined;
        if (hasExecute) {
          binding = { kind: 'custom' };
        } else if (actionSlug) {
          const hasCustomMapper = Boolean(opSpec.mapInput || opSpec.mapOutput);
          binding = {
            kind: 'action',
            toolSlug: actionSlug,
            ...(hasCustomMapper ? { hasCustomMapper: true } : {}),
          };
          if (integ) {
            const entry = integrationMap.get(integ.alias);
            if (entry && !entry.actions.includes(actionSlug)) {
              entry.actions.push(actionSlug);
            }
          }
        } else if (endpointPath) {
          const hasCustomMapper = Boolean(
            opSpec.mapInput || opSpec.mapParameters || opSpec.mapOutput
          );
          binding = {
            kind: 'endpoint',
            endpoint: endpointPath,
            method: (opSpec.method ?? 'POST').toUpperCase(),
            ...(hasCustomMapper ? { hasCustomMapper: true } : {}),
          };
        }
        return {
          name: opName,
          ...(opSpec.description ? { description: opSpec.description } : {}),
          ...(binding ? { binding } : {}),
        };
      }
    );

    let integrationMeta: CompiledExternalServiceIntegrationIR | undefined;
    if (integ) {
      const autoSynthesized =
        compiledOps.length > 0 && compiledOps.every((o) => Boolean(o.binding));
      const selfContainedSynthesizable =
        autoSynthesized &&
        compiledOps.every(
          (o) =>
            o.binding &&
            (o.binding.kind === 'action' || o.binding.kind === 'endpoint') &&
            !o.binding.hasCustomMapper
        );
      integrationMeta = {
        toolkit: integ.toolkit,
        alias: integ.alias,
        source: integ.source,
        autoSynthesized,
        selfContainedSynthesizable,
      };
    }

    return {
      name: svc.name,
      key: svc.key,
      ...(svc.description ? { description: svc.description } : {}),
      operations: compiledOps,
      ...(integrationMeta ? { integration: integrationMeta } : {}),
    };
  });

  const integrations = Array.from(integrationMap.values());

  const authority = model.authority?.toIR();
  validateAuthorityMatrix({
    authority,
    entityLookup,
    workflowNames,
    routineNames,
    folderNames: combinedFolderNames,
    folderPaths: treeValidation.folderPaths,
    dashboardNames,
    artifactNames,
    diagnostics,
  });

  validateModelSeeds(model.seeds, model.entities, entityLookup, diagnostics);

  if (diagnostics.length > 0) throw new DomainCompileError(diagnostics);

  const enrichedEntities = compiledEntities.map((entity) => ({
    ...entity,
    fields: entity.fields.map((field) =>
      isComputedFieldType(field.type)
        ? {
            ...field,
            inferredValueType: toInferredValueType(
              computedResolver.resolve(entity, field.logicalName)
            ),
          }
        : field
    ),
  }));

  const crossBaseDependencies = collectStaticCrossBaseDependencies(enrichedEntities, entityLookup);

  return {
    modelName: model.name,
    modules: moduleNames,
    entities: enrichedEntities,
    creationOrder: topologicalEntityOrder(enrichedEntities),
    queries,
    commands,
    events: Array.from(eventsMap.values()),
    workflows,
    routines,
    projections: model.projections.map((p) => p.toIR()),
    pages,
    api,
    ...(modelAuth ? { auth: modelAuth } : {}),
    ...(authority ? { authority } : {}),
    queryLibrary,
    folders,
    ...(trees.length > 0 ? { trees } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    dashboards,
    secrets,
    integrations,
    ...(externalServices.length > 0 ? { externalServices } : {}),
    crossBaseDependencies,
    ...(rejections.length > 0 ? { rejections } : {}),
    ...(policies.length > 0 ? { policies } : {}),
    ...(sagas.length > 0 ? { sagas } : {}),
    ...(stories.length > 0 ? { stories } : {}),
  };
}

export function compileDomain(
  model: DomainModelDef
): Effect.Effect<CompiledDomainIR, DomainCompileError> {
  return Effect.try({
    try: () => compileDomainSync(model),
    catch: (e) =>
      e instanceof DomainCompileError
        ? e
        : new DomainCompileError([
            { code: 'COMPILE_FAILED', path: model.name, message: String(e) },
          ]),
  });
}
