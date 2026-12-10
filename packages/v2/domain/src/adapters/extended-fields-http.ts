import {
  fieldColorValues,
  tableFieldInputSchema,
  validateFieldAiConfig,
  type FieldColorValue,
  type ICreateViewCommandInput,
  type ITableFieldInput,
  type TimeFormatting,
} from '@teable/v2-core';
import {
  isLogicalFieldValueRef,
  type AiImageBackground,
  type AiImageQuality,
  type AiImageResolution,
  type ButtonConfirmSpec,
  type ButtonFieldSpec,
  type ButtonWorkflowSpec,
  type ComputedConditionalLookupDef,
  type ComputedConditionalRollupDef,
  type FieldFormattingSpec,
  type LogicalFieldAiConfig,
  type NormalizedLogicalCondition,
  type NormalizedLogicalFilterGroup,
  type NormalizedLogicalFilterItem,
  type NormalizedLogicalViewGroupItem,
  type NormalizedLogicalViewSort,
  type NormalizedSystemFieldOptions,
  type RichViewDef,
  type SystemFieldKind,
  type ViewShareSpec,
} from '../core/extended-fields-dsl';
import type { DomainBindings, EntityBinding, TeableViewKind } from '../core/types';

const FIELD_COLOR_SET: ReadonlySet<string> = new Set<string>(fieldColorValues);

const NUMBER_FORMATTING_SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  'number',
  'formula',
  'rollup',
  'conditionalRollup',
]);

const DATE_FORMATTING_SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  'date',
  'createdTime',
  'lastModifiedTime',
  'formula',
  'rollup',
  'conditionalRollup',
]);

export type NumberFormattingDto =
  | { readonly type: 'currency'; readonly symbol: string; readonly precision: number }
  | { readonly type: 'percent'; readonly precision: number }
  | { readonly type: 'decimal'; readonly precision: number };

export type DateFormattingDto = {
  readonly date: string;
  readonly time: TimeFormatting;
  readonly timeZone: string;
};

export type FieldFormattingDto = NumberFormattingDto | DateFormattingDto;

export type PhysicalFilterItem = {
  readonly fieldId: string;
  readonly operator: string;
  readonly value?: unknown;
  readonly isSymbol?: boolean;
};

export type PhysicalFilterSet = {
  readonly conjunction: 'and' | 'or';
  readonly filterSet: Array<PhysicalFilterItem | PhysicalFilterSet>;
};

export type PhysicalConditionSort = {
  readonly fieldId: string;
  readonly order: 'asc' | 'desc';
};

export type PhysicalFieldCondition = {
  readonly filter: PhysicalFilterSet;
  readonly sort?: PhysicalConditionSort;
  readonly limit?: number;
};

export type ConditionalRollupConfigDto = {
  readonly baseId?: string;
  readonly foreignTableId: string;
  readonly lookupFieldId: string;
  readonly condition: PhysicalFieldCondition;
};

export type ConditionalLookupOptionsDto = {
  readonly isUnique?: boolean;
  readonly baseId?: string;
  readonly foreignTableId: string;
  readonly lookupFieldId: string;
  readonly condition: PhysicalFieldCondition;
};

export type ButtonFieldOptionsDto = {
  readonly label: string;
  readonly color?: FieldColorValue;
  readonly maxCount?: number;
  readonly resetCount?: boolean;
  readonly workflow?: ButtonWorkflowSpec | null;
  readonly confirm?: ButtonConfirmSpec | null;
};

type PhysicalAiCommonConfig = {
  readonly modelKey: string;
  readonly isAutoFill?: boolean | null;
  readonly attachPrompt?: string;
};

export type PhysicalFieldAiConfig =
  | (PhysicalAiCommonConfig & {
      readonly type: 'summary' | 'improvement' | 'extraction' | 'classification' | 'tag' | 'rating';
      readonly sourceFieldId: string;
    })
  | (PhysicalAiCommonConfig & {
      readonly type: 'translation';
      readonly sourceFieldId: string;
      readonly targetLanguage: string;
    })
  | (PhysicalAiCommonConfig & {
      readonly type: 'customization';
      readonly prompt: string;
      readonly onlyAllowConfiguredOptions?: boolean;
    })
  | (PhysicalAiCommonConfig & {
      readonly type: 'imageGeneration';
      readonly sourceFieldId: string;
      readonly n?: number;
      readonly size?: string;
      readonly quality?: AiImageQuality;
      readonly aspectRatio?: string;
      readonly resolution?: AiImageResolution;
      readonly background?: AiImageBackground;
    })
  | (PhysicalAiCommonConfig & {
      readonly type: 'imageCustomization';
      readonly prompt: string;
      readonly n?: number;
      readonly size?: string;
      readonly quality?: AiImageQuality;
      readonly aspectRatio?: string;
      readonly resolution?: AiImageResolution;
      readonly background?: AiImageBackground;
    });

export type PhysicalViewSortItem = {
  readonly fieldId: string;
  readonly order: 'asc' | 'desc';
  readonly collation?: 'zh-pinyin';
};

export type PhysicalViewSort = {
  readonly sortObjs: ReadonlyArray<PhysicalViewSortItem>;
  readonly manualSort?: boolean;
};

export type PhysicalViewGroupItem = {
  readonly fieldId: string;
  readonly order: 'asc' | 'desc';
};

export type PhysicalViewColumnMetaPatchItem = {
  readonly fieldId: string;
  readonly columnMeta: { readonly hidden: true } | { readonly visible: false };
};

export type PhysicalViewShareMeta = {
  readonly allowCopy?: boolean;
  readonly includeHiddenField?: boolean;
  readonly password?: string;
  readonly includeRecords?: boolean;
  readonly allowEdit?: boolean;
  readonly submit?: { readonly requireLogin: boolean };
};

export type RestCreateViewDto = {
  readonly name: string;
  readonly type: TeableViewKind;
  readonly description?: string;
  readonly options?: Record<string, unknown>;
  readonly filter?: PhysicalFilterSet;
  readonly sort?: PhysicalViewSort;
  readonly group?: ReadonlyArray<PhysicalViewGroupItem>;
  readonly columnMeta?: Record<string, { readonly hidden?: true; readonly visible?: false }>;
  readonly isLocked?: boolean;
  readonly enableShare?: boolean;
  readonly shareMeta?: PhysicalViewShareMeta;
};

export type ViewHttpOperation = {
  readonly method: 'PATCH' | 'PUT' | 'POST';
  readonly path: string;
  readonly body?: unknown;
};

type EntityBindingMap = Readonly<Record<string, EntityBinding>>;

function isDomainBindingsWrapper(
  bindings: EntityBindingMap | DomainBindings
): bindings is DomainBindings {
  return (
    'modelName' in bindings && 'entities' in bindings && typeof bindings.modelName === 'string'
  );
}

function unwrapEntityBindings(bindings: EntityBindingMap | DomainBindings): EntityBindingMap {
  if (isDomainBindingsWrapper(bindings)) {
    return bindings.entities;
  }
  return bindings;
}

function requireFieldId(
  fields: Readonly<Record<string, string>>,
  logicalField: string,
  contextLabel: string
): string {
  const fieldId = fields[logicalField];
  if (!fieldId) {
    throw new Error(`Unknown logical field '${logicalField}' in ${contextLabel}`);
  }
  return fieldId;
}

function requireEntityBinding(
  entities: EntityBindingMap,
  entityName: string,
  contextLabel: string
): EntityBinding {
  const binding = entities[entityName];
  if (!binding) {
    throw new Error(`Unknown entity '${entityName}' in ${contextLabel}`);
  }
  return binding;
}

// ---------------------------------------------------------------------------
// 1. Formatting Payload Builders
// ---------------------------------------------------------------------------

export function buildFormattingDto(spec: FieldFormattingSpec): FieldFormattingDto {
  if (spec.kind === 'date') {
    return {
      date: spec.date,
      time: spec.time,
      timeZone: spec.timeZone,
    };
  }
  if (spec.kind === 'currency') {
    return {
      type: 'currency',
      symbol: spec.symbol,
      precision: spec.precision,
    };
  }
  return {
    type: spec.kind,
    precision: spec.precision,
  };
}

export function mergeFieldFormatting(
  fieldType: string,
  existingOptions: Readonly<Record<string, unknown>> | undefined,
  formatting: FieldFormattingSpec
): Record<string, unknown> {
  if (formatting.kind === 'date') {
    if (!DATE_FORMATTING_SUPPORTED_TYPES.has(fieldType)) {
      throw new Error(`Date formatting is not supported on field type '${fieldType}'`);
    }
  } else if (!NUMBER_FORMATTING_SUPPORTED_TYPES.has(fieldType)) {
    throw new Error(
      `Number formatting '${formatting.kind}' is not supported on field type '${fieldType}'`
    );
  }
  return {
    ...existingOptions,
    formatting: buildFormattingDto(formatting),
  };
}

function readExistingInnerOptions(payload: object): Record<string, unknown> | undefined {
  if (!('innerOptions' in payload)) return undefined;
  const raw = payload.innerOptions;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return Object.fromEntries(Object.entries(raw));
  }
  return undefined;
}

export function applyFieldFormattingToPayload<
  T extends { readonly type: string; readonly options?: Record<string, unknown> },
>(payload: T, formatting: FieldFormattingSpec | undefined): T {
  if (!formatting) return payload;
  if (payload.type === 'lookup' || payload.type === 'conditionalLookup') {
    const existingInner = readExistingInnerOptions(payload);
    return {
      ...payload,
      innerOptions: {
        ...existingInner,
        formatting: buildFormattingDto(formatting),
      },
    };
  }
  return {
    ...payload,
    options: mergeFieldFormatting(payload.type, payload.options, formatting),
  };
}

// ---------------------------------------------------------------------------
// 2. System Field Payload Builder
// ---------------------------------------------------------------------------

function resolveTrackedFieldIds(
  trackedFields: ReadonlyArray<string> | undefined,
  entityFields: Readonly<Record<string, string>> | undefined,
  fieldLabel: string
): ReadonlyArray<string> | undefined {
  if (!trackedFields || trackedFields.length === 0) return undefined;
  if (!entityFields) {
    throw new Error(
      `Entity field bindings are required to resolve trackedFields for '${fieldLabel}'`
    );
  }
  return trackedFields.map((logicalName) => requireFieldId(entityFields, logicalName, fieldLabel));
}

function buildSystemFieldOptions(
  kind: SystemFieldKind,
  name: string,
  options: NormalizedSystemFieldOptions | undefined,
  entityFields: Readonly<Record<string, string>> | undefined
): Record<string, unknown> | undefined {
  const formatting =
    (kind === 'createdTime' || kind === 'lastModifiedTime') && options?.formatting
      ? buildFormattingDto(options.formatting)
      : undefined;
  const trackedFieldIds =
    kind === 'lastModifiedTime' || kind === 'lastModifiedBy'
      ? resolveTrackedFieldIds(options?.trackedFields, entityFields, `${kind} field '${name}'`)
      : undefined;
  const out = {
    ...(formatting ? { formatting } : {}),
    ...(trackedFieldIds ? { trackedFieldIds: [...trackedFieldIds] } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTableFieldInputOrThrow(
  raw: Record<string, unknown>,
  label: string
): ITableFieldInput {
  const parsed = tableFieldInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${label} invalid field input: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function buildSystemFieldInput(params: {
  readonly id?: string;
  readonly name: string;
  readonly kind: SystemFieldKind;
  readonly options?: NormalizedSystemFieldOptions;
  readonly entityFields?: Readonly<Record<string, string>>;
  readonly description?: string | null;
}): ITableFieldInput {
  const { id, name, kind, options, entityFields, description } = params;
  const fieldOptions = buildSystemFieldOptions(kind, name, options, entityFields);
  return parseTableFieldInputOrThrow(
    {
      ...(id !== undefined ? { id } : {}),
      name,
      ...(description !== undefined ? { description } : {}),
      type: kind,
      ...(fieldOptions ? { options: fieldOptions } : {}),
    },
    `${kind} field '${name}'`
  );
}

// ---------------------------------------------------------------------------
// 3. Button Field Payload Builder
// ---------------------------------------------------------------------------

function resolveButtonWorkflow(
  workflow: ButtonWorkflowSpec | null | undefined,
  workflowBindings?: Readonly<Record<string, string>>
): ButtonWorkflowSpec | null | undefined {
  if (workflow === undefined || workflow === null) return workflow;
  const boundId = workflow.id ?? (workflow.name ? workflowBindings?.[workflow.name] : undefined);
  return {
    ...(boundId !== undefined ? { id: boundId } : {}),
    ...(workflow.name !== undefined ? { name: workflow.name } : {}),
    ...(workflow.isActive !== undefined ? { isActive: workflow.isActive } : {}),
  };
}

export function buildButtonFieldOptions(
  spec: ButtonFieldSpec,
  workflowBindings?: Readonly<Record<string, string>>
): ButtonFieldOptionsDto {
  if (spec.color !== undefined && !FIELD_COLOR_SET.has(spec.color)) {
    throw new Error(`Invalid button color '${spec.color}'`);
  }
  const workflow = resolveButtonWorkflow(spec.workflow, workflowBindings);
  return {
    label: spec.label,
    ...(spec.color !== undefined ? { color: spec.color } : {}),
    ...(spec.maxCount !== undefined ? { maxCount: spec.maxCount } : {}),
    ...(spec.resetCount !== undefined ? { resetCount: spec.resetCount } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
    ...(spec.confirm !== undefined ? { confirm: spec.confirm } : {}),
  };
}

export function buildButtonFieldInput(params: {
  readonly id?: string;
  readonly name: string;
  readonly button: ButtonFieldSpec;
  readonly description?: string | null;
  readonly workflowBindings?: Readonly<Record<string, string>>;
}): ITableFieldInput {
  const { id, name, button, description, workflowBindings } = params;
  return {
    ...(id !== undefined ? { id } : {}),
    name,
    ...(description !== undefined ? { description } : {}),
    type: 'button' as const,
    options: buildButtonFieldOptions(button, workflowBindings),
  } satisfies ITableFieldInput;
}

// ---------------------------------------------------------------------------
// 4. Conditional Rollup & Conditional Lookup Resolvers
// ---------------------------------------------------------------------------

export type FilterResolutionContext = {
  readonly targetEntityName?: string;
  readonly hostEntityName?: string;
  readonly hostEntityFields?: Readonly<Record<string, string>>;
  readonly hostTableId?: string;
  readonly allBindings?: EntityBindingMap;
};

function resolveFilterItemValue(
  value: unknown,
  context: FilterResolutionContext | undefined
): unknown {
  if (!isLogicalFieldValueRef(value)) return value;
  const refEntity = value.entity ?? context?.hostEntityName;
  if (value.entity && context?.allBindings) {
    const refBinding = requireEntityBinding(
      context.allBindings,
      value.entity,
      `filter field reference '${value.entity}.${value.field}'`
    );
    const fieldId = requireFieldId(
      refBinding.fields,
      value.field,
      `entity '${value.entity}' filter field reference`
    );
    return { type: 'field', fieldId, tableId: refBinding.tableId };
  }
  if (!context?.hostEntityFields) {
    throw new Error(
      `Host entity bindings are required to resolve host field reference '${value.field}'`
    );
  }
  const fieldId = requireFieldId(
    context.hostEntityFields,
    value.field,
    `host entity '${refEntity ?? 'unknown'}' filter field reference`
  );
  return {
    type: 'field',
    fieldId,
    ...(context.hostTableId ? { tableId: context.hostTableId } : {}),
  };
}

function resolveFilterNode(
  node: NormalizedLogicalFilterItem | NormalizedLogicalFilterGroup,
  targetEntityFields: Readonly<Record<string, string>>,
  context: FilterResolutionContext | undefined
): PhysicalFilterItem | PhysicalFilterSet {
  if ('filterSet' in node) {
    return {
      conjunction: node.conjunction,
      filterSet: node.filterSet.map((child) =>
        resolveFilterNode(child, targetEntityFields, context)
      ),
    };
  }
  const entityLabel = context?.targetEntityName
    ? `entity '${context.targetEntityName}' filter`
    : 'filter';
  const fieldId = requireFieldId(targetEntityFields, node.field, entityLabel);
  const value = node.value !== undefined ? resolveFilterItemValue(node.value, context) : undefined;
  return {
    fieldId,
    operator: node.operator,
    ...(value !== undefined ? { value } : {}),
    ...(node.isSymbol !== undefined ? { isSymbol: node.isSymbol } : {}),
  };
}

export function resolvePhysicalFilter(
  filter: NormalizedLogicalFilterGroup,
  targetEntityFields: Readonly<Record<string, string>>,
  context?: FilterResolutionContext
): PhysicalFilterSet {
  return {
    conjunction: filter.conjunction,
    filterSet: filter.filterSet.map((child) =>
      resolveFilterNode(child, targetEntityFields, context)
    ),
  };
}

export function resolveRollupFilter(params: {
  readonly filter: NormalizedLogicalFilterGroup | undefined;
  readonly foreignEntityName: string;
  readonly hostEntityName: string;
  readonly bindings: EntityBindingMap | DomainBindings;
}): PhysicalFilterSet | undefined {
  if (!params.filter) return undefined;
  const entities = unwrapEntityBindings(params.bindings);
  const foreignBinding = requireEntityBinding(
    entities,
    params.foreignEntityName,
    `rollup filter target '${params.foreignEntityName}'`
  );
  const hostBinding = entities[params.hostEntityName];
  return resolvePhysicalFilter(params.filter, foreignBinding.fields, {
    targetEntityName: params.foreignEntityName,
    hostEntityName: params.hostEntityName,
    hostEntityFields: hostBinding?.fields,
    hostTableId: hostBinding?.tableId,
    allBindings: entities,
  });
}

export function resolvePhysicalCondition(
  condition: NormalizedLogicalCondition,
  targetEntityFields: Readonly<Record<string, string>>,
  context?: FilterResolutionContext
): PhysicalFieldCondition {
  const entityLabel = context?.targetEntityName
    ? `entity '${context.targetEntityName}' condition`
    : 'condition';
  return {
    filter: resolvePhysicalFilter(condition.filter, targetEntityFields, context),
    ...(condition.sort
      ? {
          sort: {
            fieldId: requireFieldId(
              targetEntityFields,
              condition.sort.field,
              `${entityLabel}.sort`
            ),
            order: condition.sort.order,
          },
        }
      : {}),
    ...(condition.limit !== undefined ? { limit: condition.limit } : {}),
  };
}

export type ConditionalFieldRollupSpec = Omit<
  ComputedConditionalRollupDef<unknown>,
  '_kind' | 'pipe' | 'label'
> & {
  readonly displayName?: string;
};

export type ConditionalFieldLookupSpec = Omit<
  ComputedConditionalLookupDef<unknown>,
  '_kind' | 'pipe' | 'label'
> & {
  readonly displayName?: string;
};

export function resolveConditionalRollupConfig(
  spec: ConditionalFieldRollupSpec,
  bindings: EntityBindingMap | DomainBindings,
  hostEntityName?: string
): ConditionalRollupConfigDto {
  const entities = unwrapEntityBindings(bindings);
  const targetBinding = requireEntityBinding(
    entities,
    spec.targetEntity,
    `conditionalRollup target '${spec.targetEntity}'`
  );
  const lookupFieldId = requireFieldId(
    targetBinding.fields,
    spec.targetField,
    `conditionalRollup target '${spec.targetEntity}'`
  );
  const hostBinding = hostEntityName ? entities[hostEntityName] : undefined;
  const condition = resolvePhysicalCondition(spec.condition, targetBinding.fields, {
    targetEntityName: spec.targetEntity,
    hostEntityName,
    hostEntityFields: hostBinding?.fields,
    hostTableId: hostBinding?.tableId,
    allBindings: entities,
  });
  return {
    ...(spec.baseId !== undefined ? { baseId: spec.baseId } : {}),
    foreignTableId: targetBinding.tableId,
    lookupFieldId,
    condition,
  };
}

export function resolveConditionalLookupOptions(
  spec: ConditionalFieldLookupSpec,
  bindings: EntityBindingMap | DomainBindings,
  hostEntityName?: string
): ConditionalLookupOptionsDto {
  const entities = unwrapEntityBindings(bindings);
  const targetBinding = requireEntityBinding(
    entities,
    spec.targetEntity,
    `conditionalLookup target '${spec.targetEntity}'`
  );
  const lookupFieldId = requireFieldId(
    targetBinding.fields,
    spec.targetField,
    `conditionalLookup target '${spec.targetEntity}'`
  );
  const hostBinding = hostEntityName ? entities[hostEntityName] : undefined;
  const condition = resolvePhysicalCondition(spec.condition, targetBinding.fields, {
    targetEntityName: spec.targetEntity,
    hostEntityName,
    hostEntityFields: hostBinding?.fields,
    hostTableId: hostBinding?.tableId,
    allBindings: entities,
  });
  return {
    ...(spec.isUnique !== undefined ? { isUnique: spec.isUnique } : {}),
    ...(spec.baseId !== undefined ? { baseId: spec.baseId } : {}),
    foreignTableId: targetBinding.tableId,
    lookupFieldId,
    condition,
  };
}

export function buildConditionalRollupFieldInput(params: {
  readonly id?: string;
  readonly name: string;
  readonly spec: ConditionalFieldRollupSpec;
  readonly bindings: EntityBindingMap | DomainBindings;
  readonly hostEntityName?: string;
  readonly description?: string | null;
}): ITableFieldInput {
  const { id, name, spec, bindings, hostEntityName, description } = params;
  const config = resolveConditionalRollupConfig(spec, bindings, hostEntityName);
  const options: Record<string, unknown> = {
    expression: spec.expression,
    ...(spec.timeZone !== undefined ? { timeZone: spec.timeZone } : {}),
    ...(spec.formatting !== undefined ? { formatting: buildFormattingDto(spec.formatting) } : {}),
  };
  return parseTableFieldInputOrThrow(
    {
      ...(id !== undefined ? { id } : {}),
      name: spec.displayName ?? name,
      ...(description !== undefined ? { description } : {}),
      type: 'conditionalRollup',
      options,
      config,
    },
    `conditionalRollup field '${name}'`
  );
}

export function buildConditionalLookupFieldInput(params: {
  readonly id?: string;
  readonly name: string;
  readonly spec: ConditionalFieldLookupSpec;
  readonly bindings: EntityBindingMap | DomainBindings;
  readonly hostEntityName?: string;
  readonly description?: string | null;
  readonly isMultipleCellValue?: boolean;
}): ITableFieldInput {
  const { id, name, spec, bindings, hostEntityName, description, isMultipleCellValue } = params;
  const options = resolveConditionalLookupOptions(spec, bindings, hostEntityName);
  return parseTableFieldInputOrThrow(
    {
      ...(id !== undefined ? { id } : {}),
      name: spec.displayName ?? name,
      ...(description !== undefined ? { description } : {}),
      type: 'conditionalLookup',
      options,
      ...(spec.formatting !== undefined
        ? { innerOptions: { formatting: buildFormattingDto(spec.formatting) } }
        : {}),
      ...(isMultipleCellValue !== undefined ? { isMultipleCellValue } : {}),
    },
    `conditionalLookup field '${name}'`
  );
}

// ---------------------------------------------------------------------------
// 5. AI Auto-Fill Config Resolver
// ---------------------------------------------------------------------------

export type ResolveAiConfigOptions = {
  readonly strict?: boolean;
  readonly entityName?: string;
  readonly fieldType?: string;
};

const PHYSICAL_FIELD_ID_REGEX = /^fld[A-Za-z0-9]+$/;

export function rewriteAiPromptFieldRefs(
  template: string,
  entityFields: Readonly<Record<string, string>>,
  options?: { readonly strict?: boolean; readonly entityName?: string }
): string {
  const strict = options?.strict ?? true;
  return template.replace(/\{([^{}]+)\}/g, (full, rawKey: string) => {
    const key = rawKey.trim();
    const fieldId = entityFields[key];
    if (fieldId) return `{${fieldId}}`;
    if (PHYSICAL_FIELD_ID_REGEX.test(key)) return `{${key}}`;
    if (strict) {
      const scope = options?.entityName ? ` on entity '${options.entityName}'` : '';
      throw new Error(`Unknown logical field '{${key}}' in AI prompt template${scope}`);
    }
    return full;
  });
}

function buildResolvedCommonAi(
  config: LogicalFieldAiConfig,
  entityFields: Readonly<Record<string, string>>,
  options?: ResolveAiConfigOptions
): PhysicalAiCommonConfig {
  const attachPrompt =
    config.attachPrompt !== undefined
      ? rewriteAiPromptFieldRefs(config.attachPrompt, entityFields, options)
      : undefined;
  return {
    modelKey: config.modelKey,
    ...(config.isAutoFill !== undefined ? { isAutoFill: config.isAutoFill } : {}),
    ...(attachPrompt !== undefined ? { attachPrompt } : {}),
  };
}

function pickPhysicalImageAiFields(config: {
  readonly n?: number;
  readonly size?: string;
  readonly quality?: AiImageQuality;
  readonly aspectRatio?: string;
  readonly resolution?: AiImageResolution;
  readonly background?: AiImageBackground;
}) {
  return {
    ...(config.n !== undefined ? { n: config.n } : {}),
    ...(config.size !== undefined ? { size: config.size } : {}),
    ...(config.quality !== undefined ? { quality: config.quality } : {}),
    ...(config.aspectRatio !== undefined ? { aspectRatio: config.aspectRatio } : {}),
    ...(config.resolution !== undefined ? { resolution: config.resolution } : {}),
    ...(config.background !== undefined ? { background: config.background } : {}),
  };
}

function buildPhysicalAiConfigShape(
  config: LogicalFieldAiConfig,
  entityFields: Readonly<Record<string, string>>,
  options?: ResolveAiConfigOptions
): PhysicalFieldAiConfig {
  const common = buildResolvedCommonAi(config, entityFields, options);
  const scope = options?.entityName ? `entity '${options.entityName}' AI config` : 'AI config';

  if (config.type === 'customization') {
    return {
      ...common,
      type: 'customization',
      prompt: rewriteAiPromptFieldRefs(config.prompt, entityFields, options),
      ...(config.onlyAllowConfiguredOptions !== undefined
        ? { onlyAllowConfiguredOptions: config.onlyAllowConfiguredOptions }
        : {}),
    };
  }

  if (config.type === 'imageCustomization') {
    return {
      ...common,
      type: 'imageCustomization',
      prompt: rewriteAiPromptFieldRefs(config.prompt, entityFields, options),
      ...pickPhysicalImageAiFields(config),
    };
  }

  const sourceFieldId = requireFieldId(entityFields, config.sourceField, scope);

  if (config.type === 'translation') {
    return {
      ...common,
      type: 'translation',
      sourceFieldId,
      targetLanguage: config.targetLanguage,
    };
  }

  if (config.type === 'imageGeneration') {
    return {
      ...common,
      type: 'imageGeneration',
      sourceFieldId,
      ...pickPhysicalImageAiFields(config),
    };
  }

  return {
    ...common,
    type: config.type,
    sourceFieldId,
  };
}

export function resolveFieldAiConfig(
  config: LogicalFieldAiConfig,
  entityFields: Readonly<Record<string, string>>,
  options?: ResolveAiConfigOptions
): PhysicalFieldAiConfig {
  const resolved = buildPhysicalAiConfigShape(config, entityFields, options);
  if (options?.fieldType) {
    const validation = validateFieldAiConfig(options.fieldType, resolved);
    if (!validation.valid) {
      throw new Error(validation.message);
    }
  }
  return resolved;
}

export function attachAiConfigToFieldPayload<
  T extends Record<string, unknown> & { readonly type?: string },
>(
  payload: T,
  config: LogicalFieldAiConfig | undefined,
  entityFields: Readonly<Record<string, string>>,
  options?: Omit<ResolveAiConfigOptions, 'fieldType'>
): T {
  if (!config) return payload;
  const aiConfig = resolveFieldAiConfig(config, entityFields, {
    ...options,
    ...(typeof payload.type === 'string' ? { fieldType: payload.type } : {}),
  });
  return {
    ...payload,
    aiConfig,
  };
}

// ---------------------------------------------------------------------------
// 6. Rich View HTTP Payload Builders
// ---------------------------------------------------------------------------

export function buildViewFilterPayload(
  filter: NormalizedLogicalFilterGroup,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): { readonly filter: PhysicalFilterSet } {
  return {
    filter: resolvePhysicalFilter(filter, entityFields, { targetEntityName: entityName }),
  };
}

export function buildViewSortPayload(
  sort: NormalizedLogicalViewSort,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): { readonly sort: PhysicalViewSort } {
  const label = entityName ? `entity '${entityName}' view sort` : 'view sort';
  return {
    sort: {
      sortObjs: sort.sortObjs.map((item) => ({
        fieldId: requireFieldId(entityFields, item.field, label),
        order: item.order,
        ...(item.collation !== undefined ? { collation: item.collation } : {}),
      })),
      ...(sort.manualSort !== undefined ? { manualSort: sort.manualSort } : {}),
    },
  };
}

export function buildViewGroupPayload(
  group: ReadonlyArray<NormalizedLogicalViewGroupItem>,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): { readonly group: ReadonlyArray<PhysicalViewGroupItem> } {
  const label = entityName ? `entity '${entityName}' view group` : 'view group';
  return {
    group: group.map((item) => ({
      fieldId: requireFieldId(entityFields, item.field, label),
      order: item.order,
    })),
  };
}

function hiddenColumnMetaEntry(
  viewType: TeableViewKind
): { readonly hidden: true } | { readonly visible: false } {
  return viewType === 'grid' ? { hidden: true } : { visible: false };
}

export function buildViewColumnMetaPatchPayload(
  viewType: TeableViewKind,
  hiddenFields: ReadonlyArray<string>,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): ReadonlyArray<PhysicalViewColumnMetaPatchItem> {
  const label = entityName ? `entity '${entityName}' view hiddenFields` : 'view hiddenFields';
  const entry = hiddenColumnMetaEntry(viewType);
  return hiddenFields.map((logicalName) => ({
    fieldId: requireFieldId(entityFields, logicalName, label),
    columnMeta: entry,
  }));
}

export function buildViewColumnMetaMap(
  viewType: TeableViewKind,
  hiddenFields: ReadonlyArray<string>,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): Record<string, { readonly hidden?: true; readonly visible?: false }> {
  const patchItems = buildViewColumnMetaPatchPayload(
    viewType,
    hiddenFields,
    entityFields,
    entityName
  );
  const out: Record<string, { readonly hidden?: true; readonly visible?: false }> = {};
  for (const item of patchItems) {
    out[item.fieldId] = item.columnMeta;
  }
  return out;
}

function resolveNullableFieldId(
  field: string | null | undefined,
  entityFields: Readonly<Record<string, string>>,
  label: string
): string | null | undefined {
  if (field === undefined || field === null) return field;
  return requireFieldId(entityFields, field, label);
}

function buildGridViewOptions(
  viewDef: Extract<RichViewDef, { readonly type: 'grid' }>,
  entityFields: Readonly<Record<string, string>>,
  label: string
): Record<string, unknown> | undefined {
  const opts = viewDef.gridOptions;
  if (!opts) return undefined;
  const out: Record<string, unknown> = {
    ...(opts.rowHeight !== undefined ? { rowHeight: opts.rowHeight } : {}),
    ...(opts.fieldNameDisplayLines !== undefined
      ? { fieldNameDisplayLines: opts.fieldNameDisplayLines }
      : {}),
    ...(opts.frozenField !== undefined
      ? { frozenFieldId: requireFieldId(entityFields, opts.frozenField, `${label} frozenField`) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildKanbanViewOptions(
  viewDef: Extract<RichViewDef, { readonly type: 'kanban' }>,
  entityFields: Readonly<Record<string, string>>,
  label: string
): Record<string, unknown> | undefined {
  const opts = viewDef.kanbanOptions;
  const stackName = opts?.stackField ?? viewDef.groupBy;
  const stackFieldId =
    stackName !== undefined
      ? requireFieldId(entityFields, stackName, `${label} stackField`)
      : undefined;
  const coverFieldId = resolveNullableFieldId(
    opts?.coverField,
    entityFields,
    `${label} coverField`
  );
  const out: Record<string, unknown> = {
    ...(stackFieldId !== undefined ? { stackFieldId } : {}),
    ...(coverFieldId !== undefined ? { coverFieldId } : {}),
    ...(opts?.isCoverFit !== undefined ? { isCoverFit: opts.isCoverFit } : {}),
    ...(opts?.isFieldNameHidden !== undefined ? { isFieldNameHidden: opts.isFieldNameHidden } : {}),
    ...(opts?.isEmptyStackHidden !== undefined
      ? { isEmptyStackHidden: opts.isEmptyStackHidden }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildCalendarViewOptions(
  viewDef: Extract<RichViewDef, { readonly type: 'calendar' }>,
  entityFields: Readonly<Record<string, string>>,
  label: string
): Record<string, unknown> {
  const opts = viewDef.calendarOptions;
  const startDateFieldId = requireFieldId(
    entityFields,
    opts.startDateField,
    `${label} startDateField`
  );
  const endDateFieldId = resolveNullableFieldId(
    opts.endDateField,
    entityFields,
    `${label} endDateField`
  );
  const titleFieldId = resolveNullableFieldId(opts.titleField, entityFields, `${label} titleField`);
  const colorConfig =
    opts.colorConfig === undefined || opts.colorConfig === null
      ? opts.colorConfig
      : opts.colorConfig.type === 'field'
        ? {
            type: 'field',
            fieldId: requireFieldId(entityFields, opts.colorConfig.field, `${label} colorConfig`),
          }
        : { type: 'custom', color: opts.colorConfig.color };
  return {
    startDateFieldId,
    ...(endDateFieldId !== undefined ? { endDateFieldId } : {}),
    ...(titleFieldId !== undefined ? { titleFieldId } : {}),
    ...(colorConfig !== undefined ? { colorConfig } : {}),
  };
}

function buildGalleryViewOptions(
  viewDef: Extract<RichViewDef, { readonly type: 'gallery' }>,
  entityFields: Readonly<Record<string, string>>,
  label: string
): Record<string, unknown> | undefined {
  const opts = viewDef.galleryOptions;
  if (!opts) return undefined;
  const coverFieldId = resolveNullableFieldId(opts.coverField, entityFields, `${label} coverField`);
  const out: Record<string, unknown> = {
    ...(coverFieldId !== undefined ? { coverFieldId } : {}),
    ...(opts.isCoverFit !== undefined ? { isCoverFit: opts.isCoverFit } : {}),
    ...(opts.isFieldNameHidden !== undefined ? { isFieldNameHidden: opts.isFieldNameHidden } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildFormViewOptions(
  viewDef: Extract<RichViewDef, { readonly type: 'form' }>
): Record<string, unknown> | undefined {
  const opts = viewDef.formOptions;
  if (!opts) return undefined;
  const out: Record<string, unknown> = {
    ...(opts.submitLabel !== undefined ? { submitLabel: opts.submitLabel } : {}),
    ...(opts.coverUrl !== undefined ? { coverUrl: opts.coverUrl } : {}),
    ...(opts.logoUrl !== undefined ? { logoUrl: opts.logoUrl } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildViewOptionsPayload(
  viewDef: RichViewDef,
  entityFields: Readonly<Record<string, string>>,
  entityName?: string
): Record<string, unknown> | undefined {
  const label = entityName ? `entity '${entityName}' ${viewDef.type} view` : `${viewDef.type} view`;
  switch (viewDef.type) {
    case 'grid':
      return buildGridViewOptions(viewDef, entityFields, label);
    case 'kanban':
      return buildKanbanViewOptions(viewDef, entityFields, label);
    case 'calendar':
      return buildCalendarViewOptions(viewDef, entityFields, label);
    case 'gallery':
      return buildGalleryViewOptions(viewDef, entityFields, label);
    case 'form':
      return buildFormViewOptions(viewDef);
  }
}

export function buildViewShareMetaPayload(share: ViewShareSpec): PhysicalViewShareMeta | undefined {
  const meta: PhysicalViewShareMeta = {
    ...(share.allowCopy !== undefined ? { allowCopy: share.allowCopy } : {}),
    ...(share.includeHiddenField !== undefined
      ? { includeHiddenField: share.includeHiddenField }
      : {}),
    ...(share.password !== undefined ? { password: share.password } : {}),
    ...(share.includeRecords !== undefined ? { includeRecords: share.includeRecords } : {}),
    ...(share.allowEdit !== undefined ? { allowEdit: share.allowEdit } : {}),
    ...(share.requireLogin !== undefined ? { submit: { requireLogin: share.requireLogin } } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function resolveViewDisplayName(viewName: string, viewDef: RichViewDef): string {
  if (viewDef.type === 'form' && viewDef.title !== undefined && viewDef.title.trim()) {
    return viewDef.title;
  }
  return viewName;
}

export function buildRestCreateViewPayload(
  viewName: string,
  viewDef: RichViewDef,
  entityBinding: Pick<EntityBinding, 'fields'>,
  entityName?: string
): RestCreateViewDto {
  const fields = entityBinding.fields;
  const options = buildViewOptionsPayload(viewDef, fields, entityName);
  const filter = viewDef.filter
    ? buildViewFilterPayload(viewDef.filter, fields, entityName).filter
    : undefined;
  const sort = viewDef.sort
    ? buildViewSortPayload(viewDef.sort, fields, entityName).sort
    : undefined;
  const group = viewDef.group
    ? buildViewGroupPayload(viewDef.group, fields, entityName).group
    : undefined;
  const columnMeta = viewDef.hiddenFields
    ? buildViewColumnMetaMap(viewDef.type, viewDef.hiddenFields, fields, entityName)
    : undefined;
  const shareMeta = viewDef.share ? buildViewShareMetaPayload(viewDef.share) : undefined;

  return {
    name: resolveViewDisplayName(viewName, viewDef),
    type: viewDef.type,
    ...(viewDef.description !== undefined ? { description: viewDef.description } : {}),
    ...(options ? { options } : {}),
    ...(filter ? { filter } : {}),
    ...(sort ? { sort } : {}),
    ...(group ? { group } : {}),
    ...(columnMeta ? { columnMeta } : {}),
    ...(viewDef.isLocked !== undefined ? { isLocked: viewDef.isLocked } : {}),
    ...(viewDef.share !== undefined ? { enableShare: viewDef.share.enabled } : {}),
    ...(shareMeta ? { shareMeta } : {}),
  };
}

function buildV2SortFields(resolvedSort: PhysicalViewSort | undefined): {
  readonly sort?: Array<{ readonly fieldId: string; readonly order: 'asc' | 'desc' }>;
  readonly manualSort?: boolean;
} {
  if (!resolvedSort) return {};
  return {
    sort: resolvedSort.sortObjs.map((item) => ({
      fieldId: item.fieldId,
      order: item.order,
    })),
    ...(resolvedSort.manualSort !== undefined ? { manualSort: resolvedSort.manualSort } : {}),
  };
}

type ViewSourceFilterLeafValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean>
  | { readonly type: 'field'; readonly fieldId: string; readonly tableId?: string }
  | null;

function toViewSourceFilterValue(raw: unknown): ViewSourceFilterLeafValue {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  if (Array.isArray(raw)) {
    const arr: Array<string | number | boolean> = [];
    for (const el of raw) {
      if (typeof el === 'string' || typeof el === 'number' || typeof el === 'boolean') {
        arr.push(el);
      }
    }
    return arr;
  }
  if (
    typeof raw === 'object' &&
    'type' in raw &&
    raw.type === 'field' &&
    'fieldId' in raw &&
    typeof raw.fieldId === 'string'
  ) {
    return {
      type: 'field',
      fieldId: raw.fieldId,
      ...('tableId' in raw && typeof raw.tableId === 'string' ? { tableId: raw.tableId } : {}),
    };
  }
  return String(raw);
}

const VALID_SYMBOL_OPERATORS = new Set([
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'LIKE',
  'IN',
  'HAS',
  'NOT LIKE',
  'NOT IN',
  'IS NULL',
  'IS NOT NULL',
] as const);

type SymbolFilterOperator =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'LIKE'
  | 'IN'
  | 'HAS'
  | 'NOT LIKE'
  | 'NOT IN'
  | 'IS NULL'
  | 'IS NOT NULL';

function toSymbolOperator(raw: string): SymbolFilterOperator {
  for (const op of VALID_SYMBOL_OPERATORS) {
    if (op === raw) return op;
  }
  return '=';
}

const VALID_RECORD_OPERATORS = new Set([
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'isGreater',
  'isGreaterEqual',
  'isLess',
  'isLessEqual',
  'isAnyOf',
  'isNoneOf',
  'hasAnyOf',
  'hasAllOf',
  'isNotExactly',
  'hasNoneOf',
  'isExactly',
  'isEmpty',
  'isNotEmpty',
  'isWithin',
  'isBefore',
  'isAfter',
  'isOnOrBefore',
  'isOnOrAfter',
] as const);

type ViewFilterOp =
  | 'is'
  | 'isNot'
  | 'contains'
  | 'doesNotContain'
  | 'isGreater'
  | 'isGreaterEqual'
  | 'isLess'
  | 'isLessEqual'
  | 'isAnyOf'
  | 'isNoneOf'
  | 'hasAnyOf'
  | 'hasAllOf'
  | 'isNotExactly'
  | 'hasNoneOf'
  | 'isExactly'
  | 'isEmpty'
  | 'isNotEmpty'
  | 'isWithin'
  | 'isBefore'
  | 'isAfter'
  | 'isOnOrBefore'
  | 'isOnOrAfter';

function toRecordFilterOperator(raw: string): ViewFilterOp {
  for (const op of VALID_RECORD_OPERATORS) {
    if (op === raw) return op;
  }
  return 'is';
}

function toViewSourceFilterDto(
  filter: PhysicalFilterSet
): NonNullable<ICreateViewCommandInput['view']['sourceFilter']> {
  return {
    conjunction: filter.conjunction,
    filterSet: filter.filterSet.map((entry) => {
      if ('filterSet' in entry) {
        return toViewSourceFilterDto(entry);
      }
      if (entry.isSymbol) {
        return {
          isSymbol: true,
          fieldId: entry.fieldId,
          operator: toSymbolOperator(entry.operator),
          value: toViewSourceFilterValue(entry.value),
        };
      }
      return {
        fieldId: entry.fieldId,
        operator: toRecordFilterOperator(entry.operator),
        value: toViewSourceFilterValue(entry.value),
      };
    }),
  };
}

export function buildV2CreateViewCommandInput(
  tableId: string,
  viewName: string,
  viewDef: RichViewDef,
  entityBinding: Pick<EntityBinding, 'fields'>,
  entityName?: string
): ICreateViewCommandInput {
  const rest = buildRestCreateViewPayload(viewName, viewDef, entityBinding, entityName);
  const { sort: restSort, group, filter, ...restBase } = rest;
  return {
    tableId,
    view: {
      ...restBase,
      ...(filter ? { sourceFilter: toViewSourceFilterDto(filter) } : {}),
      ...buildV2SortFields(restSort),
      ...(group ? { group: [...group] } : {}),
    },
  };
}

function appendShareOperations(
  ops: ViewHttpOperation[],
  basePath: string,
  share: ViewShareSpec | undefined
): void {
  if (!share) return;
  if (!share.enabled) {
    ops.push({ method: 'POST', path: `${basePath}/disable-share` });
    return;
  }
  ops.push({ method: 'POST', path: `${basePath}/enable-share` });
  const shareMeta = buildViewShareMetaPayload(share);
  if (shareMeta) {
    ops.push({ method: 'PUT', path: `${basePath}/share-meta`, body: shareMeta });
  }
}

export function buildViewHttpOperations(params: {
  readonly tableId: string;
  readonly viewId: string;
  readonly viewDef: RichViewDef;
  readonly entityBinding: Pick<EntityBinding, 'fields'>;
  readonly entityName?: string;
  readonly viewName?: string;
}): ReadonlyArray<ViewHttpOperation> {
  const { tableId, viewId, viewDef, entityBinding, entityName, viewName } = params;
  const fields = entityBinding.fields;
  const basePath = `/api/table/${tableId}/view/${viewId}`;
  const ops: ViewHttpOperation[] = [];

  if (viewDef.type === 'form' && viewDef.title && viewDef.title !== viewName) {
    ops.push({ method: 'PUT', path: `${basePath}/name`, body: { name: viewDef.title } });
  }
  if (viewDef.description !== undefined) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/description`,
      body: { description: viewDef.description },
    });
  }

  const options = buildViewOptionsPayload(viewDef, fields, entityName);
  if (options) {
    ops.push({ method: 'PATCH', path: `${basePath}/options`, body: { options } });
  }
  if (viewDef.filter) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/filter`,
      body: buildViewFilterPayload(viewDef.filter, fields, entityName),
    });
  }
  if (viewDef.sort) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/sort`,
      body: buildViewSortPayload(viewDef.sort, fields, entityName),
    });
  }
  if (viewDef.group) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/group`,
      body: buildViewGroupPayload(viewDef.group, fields, entityName),
    });
  }
  if (viewDef.hiddenFields) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/column-meta`,
      body: buildViewColumnMetaPatchPayload(viewDef.type, viewDef.hiddenFields, fields, entityName),
    });
  }
  if (viewDef.isLocked !== undefined) {
    ops.push({
      method: 'PUT',
      path: `${basePath}/locked`,
      body: { isLocked: viewDef.isLocked },
    });
  }

  appendShareOperations(ops, basePath, viewDef.share);
  return ops;
}
