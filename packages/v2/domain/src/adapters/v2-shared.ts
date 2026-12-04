import {
  BaseId,
  CreateTablesCommand,
  FieldId,
  FormulaExpression,
  TableId,
  fieldColorValues,
  tableFieldInputSchema,
  type ICreateTablesCommandInput,
  type ITableFieldInput,
} from '@teable/v2-core';
import { resolveInverseRelationMatch } from '../core/compiler';
import {
  extractLogicalFilterFieldNames,
  isLogicalFieldValueRef,
  isSystemFieldKind,
  type NormalizedLogicalFilterGroup,
} from '../core/extended-fields-dsl';
import type {
  CompiledAuthIdentityIR,
  CompiledDomainIR,
  CompiledEntityIR,
  CompiledFieldIR,
  DomainBindings,
  DomainDiagnostic,
  DomainReconcilePlan,
  EntityBinding,
  PlannedChangeItem,
} from '../core/types';
import {
  buildButtonFieldInput,
  buildConditionalLookupFieldInput,
  buildConditionalRollupFieldInput,
  buildFormattingDto,
  buildSystemFieldInput,
  resolveFieldAiConfig,
  resolveRollupFilter,
} from './extended-fields-http';

export type EntityMetaLookup = ReadonlyMap<
  string,
  { readonly tableId: string; readonly primaryFieldId: string; readonly baseId?: string }
>;

export type PreAllocEntry = {
  readonly tableId: string;
  readonly primaryFieldId: string;
  readonly baseId?: string;
  readonly fieldIds: Record<string, string>;
  readonly symmetricFieldIds?: Readonly<Record<string, string>>;
};

export function rewriteFormulaExpression(
  expression: string,
  fieldIdsByName: Readonly<Record<string, string>>
): string {
  return expression.replace(/\{([^{}]+)\}/g, (full, rawKey: string) => {
    const fid = fieldIdsByName[rawKey.trim()];
    return fid ? `{${fid}}` : full;
  });
}

export function mapChoices(choices: ReadonlyArray<string> | undefined) {
  return (choices ?? []).map((name, idx) => ({
    name,
    color: fieldColorValues[idx % fieldColorValues.length] ?? 'blueLight2',
  }));
}

export type CommonFieldInputShape = {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly dbFieldName?: string;
  readonly aiConfig?: unknown | null;
  readonly isPrimary?: boolean;
  readonly notNull?: boolean;
  readonly unique?: boolean;
};

function parseSharedTableFieldInput(raw: Record<string, unknown>, label: string): ITableFieldInput {
  const parsed = tableFieldInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${label} invalid field input: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function buildLinkFieldInput(
  common: CommonFieldInputShape,
  field: CompiledFieldIR,
  allEntityMeta: EntityMetaLookup,
  symmetricFieldId?: string
): ITableFieldInput {
  const target = field.link ? allEntityMeta.get(field.link.targetEntity) : undefined;
  if (!target || !field.link) {
    throw new Error(`Missing link target metadata for ${field.logicalName}`);
  }
  return {
    ...common,
    type: 'link',
    options: {
      relationship: field.link.relationship,
      ...(target.baseId ? { baseId: target.baseId } : {}),
      foreignTableId: target.tableId,
      lookupFieldId: target.primaryFieldId,
      ...(field.link.isOneWay ? { isOneWay: true } : symmetricFieldId ? { symmetricFieldId } : {}),
    },
  } satisfies ITableFieldInput;
}

export const SIMPLE_TYPE_BUILDERS: Readonly<
  Record<string, (c: CommonFieldInputShape, f: CompiledFieldIR) => ITableFieldInput>
> = {
  singleLineText: (c, f) =>
    ({
      ...c,
      type: 'singleLineText',
      ...(f.showAs ? { options: { showAs: f.showAs } } : {}),
    }) satisfies ITableFieldInput,
  longText: (c) => ({ ...c, type: 'longText' }) satisfies ITableFieldInput,
  number: (c, f) =>
    parseSharedTableFieldInput(
      {
        ...c,
        type: 'number',
        options: {
          formatting: f.formatting
            ? buildFormattingDto(f.formatting)
            : { type: 'decimal', precision: f.precision ?? 2 },
        },
      },
      f.logicalName
    ),
  rating: (c, f) =>
    ({ ...c, type: 'rating', options: { max: f.ratingMax ?? 5 } }) satisfies ITableFieldInput,
  checkbox: (c) => ({ ...c, type: 'checkbox' }) satisfies ITableFieldInput,
  date: (c, f) =>
    parseSharedTableFieldInput(
      {
        ...c,
        type: 'date',
        options: {
          formatting: f.formatting
            ? buildFormattingDto(f.formatting)
            : { date: 'YYYY-MM-DD', time: 'None', timeZone: 'UTC' },
        },
      },
      f.logicalName
    ),
  attachment: (c) => ({ ...c, type: 'attachment' }) satisfies ITableFieldInput,
  user: (c, f) =>
    ({
      ...c,
      type: 'user',
      options: { isMultiple: f.userIsMultiple ?? false },
    }) satisfies ITableFieldInput,
  singleSelect: (c, f) =>
    ({
      ...c,
      type: 'singleSelect',
      options: { choices: mapChoices(f.choices) },
    }) satisfies ITableFieldInput,
  multipleSelect: (c, f) =>
    ({
      ...c,
      type: 'multipleSelect',
      options: { choices: mapChoices(f.choices) },
    }) satisfies ITableFieldInput,
};

export const NOT_NULL_SUPPORTED_TYPES = new Set([
  'singleLineText',
  'longText',
  'number',
  'singleSelect',
  'multipleSelect',
  'user',
  'date',
  'rating',
  'attachment',
  'link',
]);

export const UNIQUE_SUPPORTED_TYPES = new Set(['singleLineText', 'longText', 'number', 'date']);

export function shouldOmitPhysicalNotNull(
  field: CompiledFieldIR,
  entityName: string,
  auth?: CompiledAuthIdentityIR
): boolean {
  return Boolean(
    auth?.profileEntity &&
    auth.profileEntity === entityName &&
    (auth.access?.mode ?? 'open') !== 'existing-only' &&
    field.logicalName !== (auth.emailField ?? 'email')
  );
}

export function buildFieldCommon(
  field: CompiledFieldIR,
  fieldId: string,
  options?: { readonly omitNotNull?: boolean }
): CommonFieldInputShape {
  return {
    id: fieldId,
    name: field.displayName,
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.isPrimary ? { isPrimary: true } : {}),
    ...(field.notNull &&
    !options?.omitNotNull &&
    !field.isPrimary &&
    NOT_NULL_SUPPORTED_TYPES.has(field.type)
      ? { notNull: true }
      : {}),
    ...(field.unique && UNIQUE_SUPPORTED_TYPES.has(field.type) ? { unique: true } : {}),
  };
}

export function buildFormulaFieldInput(
  field: CompiledFieldIR,
  fieldId: string,
  entityFieldIds: Readonly<Record<string, string>>
): ITableFieldInput {
  const rewritten = rewriteFormulaExpression(field.formula?.expression ?? '', entityFieldIds);
  const validated = FormulaExpression.create(rewritten);
  if (validated.isErr()) {
    throw new Error(
      `Invalid Teable formula syntax on '${field.logicalName}': ${field.formula?.expression ?? ''}`
    );
  }
  const formatting = field.formatting ? buildFormattingDto(field.formatting) : undefined;
  return parseSharedTableFieldInput(
    {
      id: fieldId,
      name: field.displayName,
      type: 'formula',
      options: {
        expression: validated.value.toString(),
        ...(formatting ? { formatting } : {}),
      },
    },
    field.logicalName
  );
}

export function isPhaseBField(
  field: CompiledFieldIR,
  deferredFieldNames: ReadonlySet<string>
): boolean {
  if (
    field.type === 'rollup' ||
    field.type === 'lookup' ||
    field.type === 'conditionalRollup' ||
    field.type === 'conditionalLookup'
  ) {
    return true;
  }
  if (field.type === 'formula' && field.formula) {
    return field.formula.referencedFields.some((ref) => deferredFieldNames.has(ref));
  }
  return false;
}

export function toBaseFieldInput(
  field: CompiledFieldIR,
  fieldId: string,
  entityFieldIds: Readonly<Record<string, string>>,
  allEntityMeta: EntityMetaLookup,
  deferredFieldNames?: ReadonlySet<string>,
  symmetricFieldId?: string,
  options?: { readonly omitNotNull?: boolean }
): ITableFieldInput | undefined {
  if (deferredFieldNames && isPhaseBField(field, deferredFieldNames)) return undefined;
  if (
    field.type === 'rollup' ||
    field.type === 'lookup' ||
    field.type === 'conditionalRollup' ||
    field.type === 'conditionalLookup'
  ) {
    return undefined;
  }

  const resolvedAiConfig = field.aiConfig
    ? resolveFieldAiConfig(field.aiConfig, entityFieldIds, {
        strict: false,
        fieldType: field.type,
      })
    : undefined;

  if (field.type === 'formula') {
    const formulaInput = buildFormulaFieldInput(field, fieldId, entityFieldIds);
    return resolvedAiConfig ? { ...formulaInput, aiConfig: resolvedAiConfig } : formulaInput;
  }
  if (isSystemFieldKind(field.type)) {
    const sysInput = buildSystemFieldInput({
      id: fieldId,
      name: field.displayName,
      kind: field.type,
      options: field.systemOptions,
      entityFields: entityFieldIds,
    });
    return resolvedAiConfig ? { ...sysInput, aiConfig: resolvedAiConfig } : sysInput;
  }
  if (field.type === 'button' && field.button) {
    const btnInput = buildButtonFieldInput({
      id: fieldId,
      name: field.displayName,
      button: field.button,
    });
    return resolvedAiConfig ? { ...btnInput, aiConfig: resolvedAiConfig } : btnInput;
  }
  const common: CommonFieldInputShape = {
    ...buildFieldCommon(field, fieldId, options),
    ...(resolvedAiConfig ? { aiConfig: resolvedAiConfig } : {}),
  };
  if (field.type === 'link') {
    return buildLinkFieldInput(common, field, allEntityMeta, symmetricFieldId);
  }

  const builder = SIMPLE_TYPE_BUILDERS[field.type] ?? SIMPLE_TYPE_BUILDERS.singleLineText!;
  return builder(common, field);
}

export function buildFieldMetaEntry(field: CompiledFieldIR): EntityBinding['fieldMeta'][string] {
  return {
    type: field.type,
    displayName: field.displayName,
    ...(field.choices ? { choices: [...field.choices] } : {}),
    ...(field.formula ? { formulaExpression: field.formula.expression } : {}),
    ...(field.rollup ? { rollupExpression: field.rollup.expression } : {}),
    ...(field.rollup?.filter ? { rollupFilter: JSON.stringify(field.rollup.filter) } : {}),
    ...(field.lookup
      ? { lookupTarget: `${field.lookup.relationField}.${field.lookup.targetField}` }
      : {}),
  };
}

export function collectEntityMeta(entity: CompiledEntityIR): EntityBinding['fieldMeta'] {
  const meta: Record<string, EntityBinding['fieldMeta'][string]> = {};
  for (const f of entity.fields) {
    meta[f.logicalName] = buildFieldMetaEntry(f);
  }
  return meta;
}

export function collectDeferredFormulaNames(
  entity: CompiledEntityIR,
  extraDeferredFieldNames?: ReadonlySet<string>
): ReadonlySet<string> {
  const phaseBSet = new Set<string>([
    ...entity.fields
      .filter(
        (f) =>
          f.type === 'rollup' ||
          f.type === 'lookup' ||
          f.type === 'conditionalRollup' ||
          f.type === 'conditionalLookup'
      )
      .map((f) => f.logicalName),
    ...(extraDeferredFieldNames ?? []),
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of entity.fields) {
      if (
        f.type === 'formula' &&
        !phaseBSet.has(f.logicalName) &&
        f.formula?.referencedFields.some((ref) => phaseBSet.has(ref))
      ) {
        phaseBSet.add(f.logicalName);
        changed = true;
      }
    }
  }
  return phaseBSet;
}

export function preAllocateDomainIds(ir: CompiledDomainIR): Map<string, PreAllocEntry> {
  const preAlloc = new Map<string, PreAllocEntry>();
  for (const entity of ir.entities) {
    const fieldIds: Record<string, string> = {};
    const symmetricFieldIds: Record<string, string> = {};
    for (const f of entity.fields) {
      fieldIds[f.logicalName] = FieldId.generate()._unsafeUnwrap().toString();
      if (f.type === 'link' && f.link && !f.link.isOneWay) {
        symmetricFieldIds[f.logicalName] = FieldId.generate()._unsafeUnwrap().toString();
      }
    }
    preAlloc.set(entity.name, {
      tableId:
        entity.ownership === 'external' && entity.externalSource?.foreignTableId
          ? entity.externalSource.foreignTableId
          : TableId.generate()._unsafeUnwrap().toString(),
      ...(entity.ownership === 'external' && entity.externalSource?.foreignBaseId
        ? { baseId: entity.externalSource.foreignBaseId }
        : {}),
      primaryFieldId: fieldIds[entity.primaryFieldName]!,
      fieldIds,
      ...(Object.keys(symmetricFieldIds).length > 0 ? { symmetricFieldIds } : {}),
    });
  }
  return preAlloc;
}

export function resolvePreAllocatedRelationTarget(
  entity: CompiledEntityIR,
  relSpec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  },
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
):
  | {
      readonly linkFieldId: string;
      readonly foreignTableId: string;
      readonly foreignEntityName: string;
    }
  | undefined {
  if (relSpec.inverseSourceEntity && relSpec.inverseLinkField) {
    const sourceAlloc = preAlloc.get(relSpec.inverseSourceEntity);
    const symId = sourceAlloc?.symmetricFieldIds?.[relSpec.inverseLinkField];
    if (sourceAlloc && symId) {
      return {
        linkFieldId: symId,
        foreignTableId: sourceAlloc.tableId,
        foreignEntityName: relSpec.inverseSourceEntity,
      };
    }
    return undefined;
  }

  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link) {
    const foreignEntityName = direct.link.targetEntity;
    const foreignAlloc = preAlloc.get(foreignEntityName);
    const linkFieldId = preAlloc.get(entity.name)?.fieldIds[direct.logicalName];
    if (foreignAlloc && linkFieldId) {
      return { linkFieldId, foreignTableId: foreignAlloc.tableId, foreignEntityName };
    }
    return undefined;
  }

  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, ir.entities);
  if (resolved.kind === 'found' && !resolved.field.link?.isOneWay) {
    const sourceAlloc = preAlloc.get(resolved.entity.name);
    const symId = sourceAlloc?.symmetricFieldIds?.[resolved.field.logicalName];
    if (sourceAlloc && symId) {
      return {
        linkFieldId: symId,
        foreignTableId: sourceAlloc.tableId,
        foreignEntityName: resolved.entity.name,
      };
    }
  }
  return undefined;
}

export function preAllocToEntityBindings(
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): Readonly<Record<string, EntityBinding>> {
  const out: Record<string, EntityBinding> = {};
  for (const [name, entry] of preAlloc) {
    out[name] = {
      tableId: entry.tableId,
      ...(entry.baseId ? { baseId: entry.baseId } : {}),
      primaryFieldId: entry.primaryFieldId,
      writeMode: 'open',
      fields: entry.fieldIds,
      fieldMeta: {},
      views: {},
    };
  }
  return out;
}

function buildConditionalCreateTablesFieldInput(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  fieldId: string,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): ITableFieldInput | undefined {
  const bindings = preAllocToEntityBindings(preAlloc);
  if (field.type === 'conditionalRollup' && field.conditionalRollup) {
    if (
      !bindings[field.conditionalRollup.targetEntity]?.fields[field.conditionalRollup.targetField]
    ) {
      return undefined;
    }
    return buildConditionalRollupFieldInput({
      id: fieldId,
      name: field.displayName,
      spec: {
        ...field.conditionalRollup,
        displayName: field.displayName,
      },
      bindings,
      hostEntityName: entity.name,
    });
  }
  if (field.type === 'conditionalLookup' && field.conditionalLookup) {
    if (
      !bindings[field.conditionalLookup.targetEntity]?.fields[field.conditionalLookup.targetField]
    ) {
      return undefined;
    }
    return buildConditionalLookupFieldInput({
      id: fieldId,
      name: field.displayName,
      spec: {
        ...field.conditionalLookup,
        displayName: field.displayName,
      },
      bindings,
      hostEntityName: entity.name,
    });
  }
  return undefined;
}

function buildRollupCreateTablesFieldInput(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  fieldId: string,
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): ITableFieldInput | undefined {
  const rollup = field.rollup;
  if (!rollup) return undefined;
  const target = resolvePreAllocatedRelationTarget(entity, rollup, ir, preAlloc);
  if (!target) return undefined;
  const lookupFieldId = preAlloc.get(target.foreignEntityName)?.fieldIds[rollup.targetField];
  if (!lookupFieldId) return undefined;
  const formatting = field.formatting
    ? buildFormattingDto(field.formatting)
    : field.precision !== undefined
      ? { type: 'decimal', precision: field.precision }
      : undefined;
  const filter = resolveRollupFilter({
    filter: rollup.filter,
    foreignEntityName: target.foreignEntityName,
    hostEntityName: entity.name,
    bindings: preAllocToEntityBindings(preAlloc),
  });
  return parseSharedTableFieldInput(
    {
      id: fieldId,
      name: field.displayName,
      type: 'rollup',
      options: {
        expression: rollup.expression,
        ...(formatting ? { formatting } : {}),
      },
      config: {
        linkFieldId: target.linkFieldId,
        foreignTableId: target.foreignTableId,
        lookupFieldId,
        ...(filter ? { filter } : {}),
      },
    },
    field.logicalName
  );
}

export function buildCreateTablesRelationFieldInput(
  entity: CompiledEntityIR,
  field: CompiledFieldIR,
  fieldId: string,
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): ITableFieldInput | undefined {
  if (field.type === 'conditionalRollup' || field.type === 'conditionalLookup') {
    return buildConditionalCreateTablesFieldInput(entity, field, fieldId, preAlloc);
  }
  if (field.type === 'rollup') {
    return buildRollupCreateTablesFieldInput(entity, field, fieldId, ir, preAlloc);
  }
  if (field.type === 'lookup' && field.lookup) {
    const target = resolvePreAllocatedRelationTarget(entity, field.lookup, ir, preAlloc);
    if (!target) return undefined;
    const lookupFieldId = preAlloc.get(target.foreignEntityName)?.fieldIds[
      field.lookup.targetField
    ];
    if (!lookupFieldId) return undefined;
    return {
      id: fieldId,
      name: field.displayName,
      type: 'lookup',
      options: {
        linkFieldId: target.linkFieldId,
        foreignTableId: target.foreignTableId,
        lookupFieldId,
      },
    } satisfies ITableFieldInput;
  }

  return undefined;
}

function propagateUninlinedFormulas(entity: CompiledEntityIR, uninlined: Set<string>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of entity.fields) {
      if (f.type !== 'formula' || uninlined.has(f.logicalName)) continue;
      if (f.formula?.referencedFields.some((ref) => uninlined.has(ref))) {
        uninlined.add(f.logicalName);
        changed = true;
      }
    }
  }
}

function collectEntityUninlinedComputed(
  entity: CompiledEntityIR,
  alloc: PreAllocEntry | undefined,
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): ReadonlySet<string> {
  const uninlined = new Set<string>();
  for (const f of entity.fields) {
    if (
      f.type !== 'rollup' &&
      f.type !== 'lookup' &&
      f.type !== 'conditionalRollup' &&
      f.type !== 'conditionalLookup'
    ) {
      continue;
    }
    const fieldId = alloc?.fieldIds[f.logicalName];
    const built = fieldId
      ? buildCreateTablesRelationFieldInput(entity, f, fieldId, ir, preAlloc)
      : undefined;
    if (!built) uninlined.add(f.logicalName);
  }
  propagateUninlinedFormulas(entity, uninlined);
  return uninlined;
}

export function collectUninlinedComputedNames(
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>
): Map<string, ReadonlySet<string>> {
  const result = new Map<string, ReadonlySet<string>>();
  for (const entity of ir.entities) {
    result.set(
      entity.name,
      collectEntityUninlinedComputed(entity, preAlloc.get(entity.name), ir, preAlloc)
    );
  }
  return result;
}

export function buildPhaseACreateTablesInput(
  ir: CompiledDomainIR,
  preAlloc: ReadonlyMap<string, PreAllocEntry>,
  deferredByEntity?: ReadonlyMap<string, ReadonlySet<string>>,
  options?: { readonly inlineComputed?: boolean }
): ICreateTablesCommandInput['tables'] {
  const inlineComputed = options?.inlineComputed ?? true;
  const effectiveDeferredByEntity =
    deferredByEntity ?? (inlineComputed ? collectUninlinedComputedNames(ir, preAlloc) : undefined);
  const entityMap = new Map(ir.entities.map((e) => [e.name, e]));
  return ir.creationOrder
    .filter((name) => entityMap.get(name)?.ownership !== 'external')
    .map((name) => {
      const entity = entityMap.get(name)!;
      const alloc = preAlloc.get(entity.name)!;
      const deferred =
        effectiveDeferredByEntity?.get(entity.name) ?? collectDeferredFormulaNames(entity);
      const fieldsInput = entity.fields
        .map((f) => {
          const fieldId = alloc.fieldIds[f.logicalName]!;
          if (inlineComputed) {
            if (deferred.has(f.logicalName)) return undefined;
            if (
              f.type === 'rollup' ||
              f.type === 'lookup' ||
              f.type === 'conditionalRollup' ||
              f.type === 'conditionalLookup'
            ) {
              return buildCreateTablesRelationFieldInput(entity, f, fieldId, ir, preAlloc);
            }
            if (f.type === 'formula') {
              return buildFormulaFieldInput(f, fieldId, alloc.fieldIds);
            }
            return toBaseFieldInput(
              f,
              fieldId,
              alloc.fieldIds,
              preAlloc,
              deferred,
              alloc.symmetricFieldIds?.[f.logicalName],
              { omitNotNull: shouldOmitPhysicalNotNull(f, entity.name, ir.auth) }
            );
          }
          return toBaseFieldInput(f, fieldId, alloc.fieldIds, preAlloc, deferred, undefined, {
            omitNotNull: shouldOmitPhysicalNotNull(f, entity.name, ir.auth),
          });
        })
        .filter((x): x is ITableFieldInput => x !== undefined);
      return {
        tableId: alloc.tableId,
        name: entity.displayName ?? entity.name,
        fields: fieldsInput,
        views: entity.views.map((v) => ({ name: v.name, type: v.type })),
      };
    });
}

export function validateDomainTablesWithV2Core(
  ir: CompiledDomainIR
): ReadonlyArray<DomainDiagnostic> {
  if (ir.entities.length === 0) return [];
  try {
    const preAlloc = preAllocateDomainIds(ir);
    const baseId = BaseId.generate()._unsafeUnwrap().toString();
    const tables = buildPhaseACreateTablesInput(ir, preAlloc, undefined, {
      inlineComputed: true,
    });
    const res = CreateTablesCommand.create({ baseId, tables });
    if (res.isErr()) {
      return [
        {
          code: 'INVALID_V2_TABLE_SCHEMA',
          path: ir.modelName,
          message: res.error.message,
        },
      ];
    }
    return [];
  } catch (err) {
    return [
      {
        code: 'INVALID_V2_TABLE_SCHEMA',
        path: ir.modelName,
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

export function buildAllMetaMap(
  entities: Readonly<Record<string, EntityBinding>>
): EntityMetaLookup {
  return new Map(
    Object.entries(entities).map(([n, b]) => [
      n,
      {
        tableId: b.tableId,
        primaryFieldId: b.primaryFieldId,
        ...(b.baseId ? { baseId: b.baseId } : {}),
      },
    ])
  );
}

export function buildPreAllocFromBindings(
  ir: CompiledDomainIR,
  entities: Readonly<Record<string, EntityBinding>>
): Map<string, PreAllocEntry> {
  const map = new Map<string, PreAllocEntry>();
  for (const entity of ir.entities) {
    const binding = entities[entity.name];
    if (binding) {
      map.set(entity.name, {
        tableId: binding.tableId,
        ...(binding.baseId ? { baseId: binding.baseId } : {}),
        primaryFieldId: binding.primaryFieldId,
        fieldIds: { ...binding.fields },
      });
    }
  }
  return map;
}

export function buildUpdateFieldPayload(
  field: CompiledFieldIR,
  binding: EntityBinding
): Record<string, unknown> | undefined {
  const formatting = field.formatting ? buildFormattingDto(field.formatting) : undefined;
  if (field.type === 'singleSelect' || field.type === 'multipleSelect') {
    return { type: field.type, options: { choices: mapChoices(field.choices) } };
  }
  if (field.type === 'formula' && field.formula) {
    return {
      type: 'formula',
      options: {
        expression: rewriteFormulaExpression(field.formula.expression, binding.fields),
        ...(formatting ? { formatting } : {}),
      },
    };
  }
  if (field.type === 'number' && (field.precision !== undefined || formatting)) {
    return {
      type: 'number',
      options: {
        formatting: formatting ?? { type: 'decimal', precision: field.precision ?? 2 },
      },
    };
  }
  if (field.type === 'rating' && field.ratingMax !== undefined) {
    return { type: 'rating', options: { max: field.ratingMax } };
  }
  if (formatting) {
    if (field.type === 'lookup' || field.type === 'conditionalLookup') {
      return { type: field.type, innerOptions: { formatting } };
    }
    return { type: field.type, options: { formatting } };
  }
  return undefined;
}

export function resolveRelationTargetEntity(
  entity: CompiledEntityIR,
  relSpec: {
    readonly relationField: string;
    readonly inverseSourceEntity?: string;
    readonly inverseLinkField?: string;
  },
  ir: CompiledDomainIR
): string | undefined {
  if (relSpec.inverseSourceEntity) return relSpec.inverseSourceEntity;
  const direct = entity.fields.find((cand) => cand.logicalName === relSpec.relationField);
  if (direct?.link) return direct.link.targetEntity;
  const resolved = resolveInverseRelationMatch(entity.name, relSpec.relationField, ir.entities);
  return resolved.kind === 'found' ? resolved.entity.name : undefined;
}

function collectHostFilterValueRefs(
  filter: NormalizedLogicalFilterGroup,
  defaultHostEntity: string
): Array<{ readonly entity: string; readonly field: string }> {
  const refs: Array<{ readonly entity: string; readonly field: string }> = [];
  const visit = (
    node: NormalizedLogicalFilterGroup | NormalizedLogicalFilterGroup['filterSet'][number]
  ) => {
    if ('filterSet' in node) {
      for (const child of node.filterSet) visit(child);
      return;
    }
    if (isLogicalFieldValueRef(node.value)) {
      refs.push({ entity: node.value.entity ?? defaultHostEntity, field: node.value.field });
    }
  };
  visit(filter);
  return refs;
}

function areFilterDepsReady(
  filter: NormalizedLogicalFilterGroup | undefined,
  targetEntity: string,
  hostEntity: string,
  ready: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  if (!filter) return true;
  const targetReady = ready.get(targetEntity);
  if (!extractLogicalFilterFieldNames(filter).every((name) => targetReady?.has(name) ?? false)) {
    return false;
  }
  return collectHostFilterValueRefs(filter, hostEntity).every(
    (ref) => ready.get(ref.entity)?.has(ref.field) ?? false
  );
}

export function isComputedFieldReady(params: {
  readonly ir: CompiledDomainIR;
  readonly entity: CompiledEntityIR;
  readonly field: CompiledFieldIR;
  readonly ready: ReadonlyMap<string, ReadonlySet<string>>;
}): boolean {
  const { ir, entity, field, ready } = params;
  if (field.type === 'formula') {
    const refs = field.formula?.referencedFields ?? [];
    const hostReady = ready.get(entity.name);
    return refs.every((ref) => hostReady?.has(ref) ?? false);
  }
  if (field.type === 'conditionalRollup' && field.conditionalRollup) {
    const cond = field.conditionalRollup.condition;
    const target = field.conditionalRollup.targetEntity;
    const targetReady = ready.get(target);
    return (
      (targetReady?.has(field.conditionalRollup.targetField) ?? false) &&
      (!cond.sort || (targetReady?.has(cond.sort.field) ?? false)) &&
      areFilterDepsReady(cond.filter, target, entity.name, ready)
    );
  }
  if (field.type === 'conditionalLookup' && field.conditionalLookup) {
    const cond = field.conditionalLookup.condition;
    const target = field.conditionalLookup.targetEntity;
    const targetReady = ready.get(target);
    return (
      (targetReady?.has(field.conditionalLookup.targetField) ?? false) &&
      (!cond.sort || (targetReady?.has(cond.sort.field) ?? false)) &&
      areFilterDepsReady(cond.filter, target, entity.name, ready)
    );
  }
  const relSpec = field.rollup ?? field.lookup;
  if (!relSpec) return true;
  const targetEntity = resolveRelationTargetEntity(entity, relSpec, ir);
  if (!targetEntity) return false;
  if (!(ready.get(targetEntity)?.has(relSpec.targetField) ?? false)) return false;
  return areFilterDepsReady(field.rollup?.filter, targetEntity, entity.name, ready);
}

function getOrCreateReadySet(ready: Map<string, Set<string>>, name: string): Set<string> {
  let set = ready.get(name);
  if (!set) {
    set = new Set<string>();
    ready.set(name, set);
  }
  return set;
}

function initReadyMap(
  ir: CompiledDomainIR,
  existingFieldsByEntity: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, Set<string>> {
  const ready = new Map<string, Set<string>>();
  for (const e of ir.entities) {
    ready.set(e.name, new Set(existingFieldsByEntity.get(e.name) ?? []));
  }
  for (const [name, fields] of existingFieldsByEntity) {
    if (!ready.has(name)) ready.set(name, new Set(fields));
  }
  return ready;
}

export function orderPhaseBComputedFields(params: {
  readonly ir: CompiledDomainIR;
  readonly orderedEntities: ReadonlyArray<CompiledEntityIR>;
  readonly deferredByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly existingFieldsByEntity: ReadonlyMap<string, ReadonlySet<string>>;
}): ReadonlyArray<{ readonly entity: CompiledEntityIR; readonly field: CompiledFieldIR }> {
  const { ir, orderedEntities, deferredByEntity, existingFieldsByEntity } = params;
  const ready = initReadyMap(ir, existingFieldsByEntity);
  const pending = orderedEntities.flatMap((entity) => {
    const deferred = deferredByEntity.get(entity.name);
    const entityReady = ready.get(entity.name);
    return entity.fields
      .filter(
        (field) =>
          (Boolean(
            field.rollup || field.lookup || field.conditionalRollup || field.conditionalLookup
          ) ||
            (field.type === 'formula' && Boolean(deferred?.has(field.logicalName)))) &&
          !entityReady?.has(field.logicalName)
      )
      .map((field) => ({ entity, field }));
  });

  const ordered: Array<{ readonly entity: CompiledEntityIR; readonly field: CompiledFieldIR }> = [];
  while (pending.length > 0) {
    const idx = pending.findIndex(({ entity, field }) =>
      isComputedFieldReady({ ir, entity, field, ready })
    );
    if (idx < 0) {
      throw new Error(
        `Unresolved computed field dependencies: ${pending.map((p) => `${p.entity.name}.${p.field.logicalName}`).join(', ')}`
      );
    }
    const [next] = pending.splice(idx, 1);
    ordered.push(next!);
    getOrCreateReadySet(ready, next!.entity.name).add(next!.field.logicalName);
  }
  return ordered;
}

function seedReadyFromEvolvePrefix(
  ready: Map<string, Set<string>>,
  beforeComputed: ReadonlyArray<PlannedChangeItem>,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): void {
  for (const item of beforeComputed) {
    if (!item.entityName || item.action !== 'create') continue;
    const hostSet = getOrCreateReadySet(ready, item.entityName);
    if (item.fieldName) {
      hostSet.add(item.fieldName);
      continue;
    }
    if (!item.target.includes('.views.')) {
      for (const f of entityMap.get(item.entityName)?.fields ?? []) hostSet.add(f.logicalName);
    }
  }
}

function isEvolveComputedReady(
  item: PlannedChangeItem,
  ir: CompiledDomainIR,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  ready: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  if (!item.entityName || !item.fieldName) return true;
  const entity = entityMap.get(item.entityName);
  const field = entity?.fields.find((f) => f.logicalName === item.fieldName);
  return !entity || !field || isComputedFieldReady({ ir, entity, field, ready });
}

export function orderEvolvePlanItems(params: {
  readonly ir: CompiledDomainIR;
  readonly items: ReadonlyArray<PlannedChangeItem>;
  readonly entityMap: ReadonlyMap<string, CompiledEntityIR>;
  readonly existingFieldsByEntity: ReadonlyMap<string, ReadonlySet<string>>;
  readonly getRank: (
    item: PlannedChangeItem,
    entityMap: ReadonlyMap<string, CompiledEntityIR>
  ) => number;
}): ReadonlyArray<PlannedChangeItem> {
  const { ir, items, entityMap, existingFieldsByEntity, getRank } = params;
  const sorted = items
    .map((item, index) => ({ item, index, rank: getRank(item, entityMap) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const beforeComputed = sorted.filter((e) => e.rank < 3).map((e) => e.item);
  const computedPending = sorted.filter((e) => e.rank === 3).map((e) => e.item);
  const afterComputed = sorted.filter((e) => e.rank > 3).map((e) => e.item);

  const ready = initReadyMap(ir, existingFieldsByEntity);
  seedReadyFromEvolvePrefix(ready, beforeComputed, entityMap);

  const orderedComputed: PlannedChangeItem[] = [];
  while (computedPending.length > 0) {
    const idx = computedPending.findIndex((item) =>
      isEvolveComputedReady(item, ir, entityMap, ready)
    );
    if (idx < 0) {
      throw new Error(
        `Unresolved evolve computed field dependencies: ${computedPending.map((x) => x.target).join(', ')}`
      );
    }
    const [next] = computedPending.splice(idx, 1);
    orderedComputed.push(next!);
    if (next!.entityName && next!.fieldName) {
      getOrCreateReadySet(ready, next!.entityName).add(next!.fieldName);
    }
  }

  return [...beforeComputed, ...orderedComputed, ...afterComputed];
}

export function assertNoBlockingPlanIssues(
  plan: DomainReconcilePlan,
  allowBreaking: boolean
): void {
  if (plan.hasConflicts) throw new Error('Cannot apply domain plan with unresolved L3 conflicts');
  if (plan.hasBreaking && !allowBreaking) {
    const breakingList = plan.items
      .filter((i) => i.action === 'breaking')
      .map((i) => i.summary)
      .join('; ');
    throw new Error(
      `Breaking changes blocked without migration: ${breakingList} (pass --allow-breaking to execute destructive deletions)`
    );
  }
}

function orderDeleteEntityItems(
  deleteEntityByName: Map<string, PlannedChangeItem>,
  prevEntities: Readonly<Record<string, EntityBinding>>
): ReadonlyArray<PlannedChangeItem> {
  const ordered: PlannedChangeItem[] = [];
  for (const prevName of Object.keys(prevEntities).reverse()) {
    const match = deleteEntityByName.get(prevName);
    if (!match) continue;
    ordered.push(match);
    deleteEntityByName.delete(prevName);
  }
  for (const leftover of deleteEntityByName.values()) {
    ordered.push(leftover);
  }
  return ordered;
}

function readPlanDetail(item: PlannedChangeItem): {
  readonly kind?: string;
  readonly fieldType?: string;
  readonly previousType?: string;
} {
  const detail = item.detail;
  if (!detail || typeof detail !== 'object') return {};
  return {
    ...('kind' in detail && typeof detail.kind === 'string' ? { kind: detail.kind } : {}),
    ...('fieldType' in detail && typeof detail.fieldType === 'string'
      ? { fieldType: detail.fieldType }
      : {}),
    ...('previousType' in detail && typeof detail.previousType === 'string'
      ? { previousType: detail.previousType }
      : {}),
  };
}

function isComputedBreakingField(item: PlannedChangeItem): boolean {
  const fieldType = readPlanDetail(item).fieldType;
  return fieldType === 'formula' || fieldType === 'rollup' || fieldType === 'lookup';
}

export function splitBreakingPlanItems(
  items: ReadonlyArray<PlannedChangeItem>,
  prevEntities: Readonly<Record<string, EntityBinding>>
): {
  readonly deleteFieldItems: ReadonlyArray<PlannedChangeItem>;
  readonly deleteEntityItems: ReadonlyArray<PlannedChangeItem>;
} {
  const deleteEntityByName = new Map<string, PlannedChangeItem>();
  const rawDeleteFields: PlannedChangeItem[] = [];
  for (const item of items) {
    if (item.action !== 'breaking' || !item.entityName) continue;
    const detail = readPlanDetail(item);
    if (detail.kind === 'deleteEntity') {
      deleteEntityByName.set(item.entityName, item);
    } else if (detail.kind === 'deleteField' && item.fieldName) {
      rawDeleteFields.push(item);
    }
  }
  const deleteEntityItems = orderDeleteEntityItems(deleteEntityByName, prevEntities);
  const droppedEntities = new Set(
    deleteEntityItems.map((i) => i.entityName).filter((x): x is string => Boolean(x))
  );
  const keptFieldDeletes = rawDeleteFields.filter(
    (i) => i.entityName && !droppedEntities.has(i.entityName)
  );
  const deleteFieldItems = [
    ...keptFieldDeletes.filter(isComputedBreakingField),
    ...keptFieldDeletes.filter((i) => !isComputedBreakingField(i)),
  ];
  return { deleteFieldItems, deleteEntityItems };
}

export function pruneDeletedFieldFromBindings(
  nextEntities: Record<string, EntityBinding>,
  existingFieldsByEntity: Map<string, Set<string>>,
  entityName: string,
  fieldName: string
): void {
  const binding = nextEntities[entityName];
  if (binding) {
    const nextFields = { ...binding.fields };
    delete nextFields[fieldName];
    const nextMeta = { ...binding.fieldMeta };
    delete nextMeta[fieldName];
    nextEntities[entityName] = { ...binding, fields: nextFields, fieldMeta: nextMeta };
  }
  existingFieldsByEntity.get(entityName)?.delete(fieldName);
}

export function isComputedKind(fieldType: string | undefined): boolean {
  return (
    fieldType === 'formula' ||
    fieldType === 'rollup' ||
    fieldType === 'lookup' ||
    fieldType === 'conditionalRollup' ||
    fieldType === 'conditionalLookup'
  );
}

export type Phase3UpdateTask = {
  readonly item: PlannedChangeItem;
  readonly entityName: string;
  readonly fieldName: string;
  readonly kind: 'update' | 'removeSelectOptions' | 'changeFieldType';
  readonly previousType?: string;
};

export type PartitionedEvolvePlan = {
  readonly entityRenames: ReadonlyArray<PlannedChangeItem>;
  readonly fieldRenames: ReadonlyArray<PlannedChangeItem>;
  readonly createEntities: ReadonlyArray<PlannedChangeItem>;
  readonly createBaseFields: ReadonlyArray<PlannedChangeItem>;
  readonly updateFields: ReadonlyArray<Phase3UpdateTask>;
  readonly updateViews: ReadonlyArray<PlannedChangeItem>;
  readonly createComputedAndViews: PlannedChangeItem[];
  readonly pruneFields: ReadonlyArray<PlannedChangeItem>;
  readonly pruneOrRetainEntities: ReadonlyArray<PlannedChangeItem>;
  readonly deleteFieldItems: ReadonlyArray<PlannedChangeItem>;
  readonly deleteEntityItems: ReadonlyArray<PlannedChangeItem>;
};

function classifyBreakingOrUpdatePhaseItem(
  item: PlannedChangeItem,
  out: {
    readonly updateByKey: Map<string, Phase3UpdateTask>;
    readonly pruneFields: PlannedChangeItem[];
    readonly pruneOrRetainEntities: PlannedChangeItem[];
  }
): void {
  const detail = readPlanDetail(item);
  if (item.action === 'noop' && detail.kind === 'pruneField' && item.entityName && item.fieldName) {
    out.pruneFields.push(item);
    return;
  }
  if (
    ((item.action === 'noop' && detail.kind === 'pruneEntity') ||
      (item.action === 'update' && detail.kind === 'retainEntity')) &&
    item.entityName
  ) {
    out.pruneOrRetainEntities.push(item);
    return;
  }
  if (!item.entityName || !item.fieldName) return;
  const key = `${item.entityName}.${item.fieldName}`;
  if (item.action === 'breaking' && detail.kind === 'changeFieldType') {
    out.updateByKey.set(key, {
      item,
      entityName: item.entityName,
      fieldName: item.fieldName,
      kind: 'changeFieldType',
      previousType: detail.previousType,
    });
    return;
  }
  if (item.action === 'breaking' && detail?.kind === 'removeSelectOptions') {
    out.updateByKey.set(key, {
      item,
      entityName: item.entityName,
      fieldName: item.fieldName,
      kind: 'removeSelectOptions',
    });
    return;
  }
  if (item.action === 'update' && item.level === 'L1' && !out.updateByKey.has(key)) {
    out.updateByKey.set(key, {
      item,
      entityName: item.entityName,
      fieldName: item.fieldName,
      kind: 'update',
    });
  }
}

function classifyCreatePhaseItem(
  item: PlannedChangeItem,
  entityMap: ReadonlyMap<string, CompiledEntityIR>,
  out: {
    readonly createEntities: PlannedChangeItem[];
    readonly createBaseFields: PlannedChangeItem[];
    readonly createComputedAndViews: PlannedChangeItem[];
  }
): void {
  if (item.target.includes('.views.')) {
    out.createComputedAndViews.push(item);
    return;
  }
  if (!item.fieldName) {
    out.createEntities.push(item);
    return;
  }
  const f = entityMap.get(item.entityName!)?.fields.find((c) => c.logicalName === item.fieldName);
  if (f && isComputedKind(f.type)) {
    out.createComputedAndViews.push(item);
    return;
  }
  out.createBaseFields.push(item);
}

export function partitionEvolvePlanPhases(
  items: ReadonlyArray<PlannedChangeItem>,
  prevEntities: Readonly<Record<string, EntityBinding>>,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): PartitionedEvolvePlan {
  const entityRenames: PlannedChangeItem[] = [];
  const fieldRenames: PlannedChangeItem[] = [];
  const createEntities: PlannedChangeItem[] = [];
  const createBaseFields: PlannedChangeItem[] = [];
  const createComputedAndViews: PlannedChangeItem[] = [];
  const updateViews: PlannedChangeItem[] = [];
  const pruneFields: PlannedChangeItem[] = [];
  const pruneOrRetainEntities: PlannedChangeItem[] = [];
  const updateByKey = new Map<string, Phase3UpdateTask>();

  for (const item of items) {
    if (item.action === 'rename' && item.entityName && item.previousName) {
      if (item.fieldName) fieldRenames.push(item);
      else entityRenames.push(item);
      continue;
    }
    if (item.level === 'L1' && item.action === 'create' && item.entityName) {
      classifyCreatePhaseItem(item, entityMap, {
        createEntities,
        createBaseFields,
        createComputedAndViews,
      });
      continue;
    }
    if (
      item.level === 'L1' &&
      item.action === 'update' &&
      item.entityName &&
      item.target.includes('.views.')
    ) {
      updateViews.push(item);
      continue;
    }
    classifyBreakingOrUpdatePhaseItem(item, {
      updateByKey,
      pruneFields,
      pruneOrRetainEntities,
    });
  }

  const { deleteFieldItems, deleteEntityItems } = splitBreakingPlanItems(items, prevEntities);
  return {
    entityRenames,
    fieldRenames,
    createEntities,
    createBaseFields,
    updateFields: Array.from(updateByKey.values()),
    updateViews,
    createComputedAndViews,
    pruneFields,
    pruneOrRetainEntities,
    deleteFieldItems,
    deleteEntityItems,
  };
}

export function cloneEntitiesForEvolve(
  prevEntities: Readonly<Record<string, EntityBinding>>,
  entityMap: ReadonlyMap<string, CompiledEntityIR>
): Record<string, EntityBinding> {
  return Object.fromEntries(
    Object.entries(prevEntities).map(([n, b]) => {
      const entity = entityMap.get(n);
      const displayName = entity?.displayName ?? b.displayName;
      const removalPolicy = entity ? entity.removalPolicy : b.removalPolicy;
      return [
        n,
        {
          ...b,
          ...(displayName ? { displayName } : {}),
          ...(removalPolicy ? { removalPolicy } : {}),
          fields: { ...b.fields },
          fieldMeta: { ...b.fieldMeta },
          views: { ...b.views },
          ...(b.viewMeta ? { viewMeta: { ...b.viewMeta } } : {}),
        },
      ];
    })
  );
}

export function buildDomainBindingsSnapshot(
  ir: CompiledDomainIR,
  nextEntities: Readonly<Record<string, EntityBinding>>,
  prevBindings?: Pick<
    DomainBindings,
    | 'workflows'
    | 'workflowMeta'
    | 'routines'
    | 'routineMeta'
    | 'authority'
    | 'queryLibrary'
    | 'folders'
    | 'dashboards'
    | 'crossBaseLinks'
  >
): DomainBindings {
  return {
    modelName: ir.modelName,
    entities: Object.fromEntries(
      Object.entries(nextEntities).map(([k, v]) => [
        k,
        {
          ...v,
          fields: { ...v.fields },
          fieldMeta: { ...v.fieldMeta },
          views: { ...v.views },
          ...(v.viewMeta ? { viewMeta: { ...v.viewMeta } } : {}),
        },
      ])
    ),
    queries: Object.fromEntries(ir.queries.map((q) => [q.name, q.name])),
    workflows: prevBindings?.workflows ? { ...prevBindings.workflows } : {},
    routines: prevBindings?.routines ? { ...prevBindings.routines } : {},
    ...(prevBindings?.workflowMeta ? { workflowMeta: { ...prevBindings.workflowMeta } } : {}),
    ...(prevBindings?.routineMeta ? { routineMeta: { ...prevBindings.routineMeta } } : {}),
    ...(prevBindings?.authority ? { authority: { ...prevBindings.authority } } : {}),
    ...(prevBindings?.queryLibrary ? { queryLibrary: { ...prevBindings.queryLibrary } } : {}),
    ...(prevBindings?.folders ? { folders: { ...prevBindings.folders } } : {}),
    ...(prevBindings?.dashboards ? { dashboards: { ...prevBindings.dashboards } } : {}),
    ...(prevBindings?.crossBaseLinks ? { crossBaseLinks: [...prevBindings.crossBaseLinks] } : {}),
  };
}

export function applyEntityRenameToState(params: {
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly oldName: string;
  readonly entity: CompiledEntityIR;
}): void {
  const { nextEntities, existingFieldsByEntity, oldName, entity } = params;
  const prev = nextEntities[oldName];
  if (!prev) return;
  delete nextEntities[oldName];
  nextEntities[entity.name] = {
    ...prev,
    ...(entity.displayName ? { displayName: entity.displayName } : {}),
    ...(entity.removalPolicy ? { removalPolicy: entity.removalPolicy } : {}),
  };
  const fieldSet = existingFieldsByEntity.get(oldName);
  if (fieldSet) {
    existingFieldsByEntity.delete(oldName);
    existingFieldsByEntity.set(entity.name, fieldSet);
  }
}

export function applyFieldRenameToState(params: {
  readonly nextEntities: Record<string, EntityBinding>;
  readonly existingFieldsByEntity: Map<string, Set<string>>;
  readonly entityName: string;
  readonly oldFieldName: string;
  readonly field: CompiledFieldIR;
}): void {
  const { nextEntities, existingFieldsByEntity, entityName, oldFieldName, field } = params;
  const binding = nextEntities[entityName];
  if (!binding) return;
  const fieldId = binding.fields[oldFieldName];
  if (!fieldId) return;
  const nextFields = { ...binding.fields };
  delete nextFields[oldFieldName];
  nextFields[field.logicalName] = fieldId;
  const nextMeta = { ...binding.fieldMeta };
  const prevMeta = nextMeta[oldFieldName];
  delete nextMeta[oldFieldName];
  nextMeta[field.logicalName] = {
    ...(prevMeta ?? buildFieldMetaEntry(field)),
    displayName: field.displayName,
  };
  nextEntities[entityName] = { ...binding, fields: nextFields, fieldMeta: nextMeta };
  const fieldSet = existingFieldsByEntity.get(entityName);
  if (fieldSet) {
    fieldSet.delete(oldFieldName);
    fieldSet.add(field.logicalName);
  }
}

export function toConvertFieldPayload(
  field: CompiledFieldIR,
  binding: EntityBinding,
  allMeta: EntityMetaLookup,
  options?: { readonly omitNotNull?: boolean }
): Record<string, unknown> {
  const raw = toBaseFieldInput(
    field,
    'fldplaceholder',
    binding.fields,
    allMeta,
    undefined,
    undefined,
    options
  );
  if (!raw) {
    return {
      name: field.displayName,
      type: field.type,
      ...(field.notNull &&
      !options?.omitNotNull &&
      !field.isPrimary &&
      NOT_NULL_SUPPORTED_TYPES.has(field.type)
        ? { notNull: true }
        : {}),
      ...(field.unique && UNIQUE_SUPPORTED_TYPES.has(field.type) ? { unique: true } : {}),
    };
  }
  return Object.fromEntries(Object.entries(raw).filter(([k]) => k !== 'id' && k !== 'isPrimary'));
}

export function shouldIncludeFieldOptionsOnUpdate(
  field: CompiledFieldIR,
  taskKind: Phase3UpdateTask['kind'],
  oldMeta: EntityBinding['fieldMeta'][string] | undefined
): boolean {
  if (taskKind === 'removeSelectOptions') return true;
  if (field.type === 'singleSelect' || field.type === 'multipleSelect') {
    const oldChoices = oldMeta?.choices ?? [];
    const newChoices = field.choices ?? [];
    return (
      oldChoices.length !== newChoices.length ||
      oldChoices.some((val, idx) => val !== newChoices[idx])
    );
  }
  if (field.type === 'formula' && field.formula) {
    return oldMeta?.formulaExpression !== field.formula.expression;
  }
  if (field.type === 'number' || field.type === 'rating') {
    return oldMeta?.displayName === field.displayName;
  }
  return false;
}
