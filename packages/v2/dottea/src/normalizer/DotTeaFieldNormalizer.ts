import type { DotTeaFieldInput, NormalizedDotTeaField } from '@teable/v2-core';
import { FormulaExpression } from '@teable/v2-core';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

const readString = (value: Record<string, unknown> | undefined, key: string): string | undefined =>
  typeof value?.[key] === 'string' ? (value[key] as string) : undefined;

const normalizeSelectOptionName = (name: unknown): unknown =>
  typeof name === 'string' ? name.trim() : name;

const normalizeSelectDefaultValue = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item.trim() : item));
  }
  return value;
};

const normalizeSelectChoices = (
  options: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  if (!options || !Array.isArray(options.choices)) {
    return options;
  }

  const seen = new Set<string>();
  const choices = options.choices.flatMap((choice) => {
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) {
      return [choice];
    }

    const rawChoice = choice as Record<string, unknown>;
    const normalizedName = normalizeSelectOptionName(rawChoice.name);
    if (typeof normalizedName === 'string') {
      if (seen.has(normalizedName)) {
        return [];
      }
      seen.add(normalizedName);
    }

    return [{ ...rawChoice, name: normalizedName }];
  });

  return {
    ...options,
    choices,
    ...(options.defaultValue !== undefined
      ? { defaultValue: normalizeSelectDefaultValue(options.defaultValue) }
      : {}),
  };
};

/**
 * Extract field IDs from a formula expression.
 */
export const extractFieldReferences = (expression: string): ReadonlyArray<string> => {
  return FormulaExpression.create(expression)
    .andThen((parsed) => parsed.getReferencedIdentifiers())
    .unwrapOr([]);
};

/**
 * Normalize formula options from v1 to v2 format.
 */
const normalizeFormulaOptions = (
  options: Record<string, unknown> | undefined,
  fallbackExpression: string
): Record<string, unknown> | undefined => {
  const expression =
    typeof options?.expression === 'string' ? options.expression : fallbackExpression;
  if (!expression) return undefined;
  return {
    expression,
    ...(typeof options?.timeZone === 'string' ? { timeZone: options.timeZone } : {}),
    ...(options?.formatting && typeof options.formatting === 'object'
      ? { formatting: options.formatting }
      : {}),
    ...(options?.showAs && typeof options.showAs === 'object' ? { showAs: options.showAs } : {}),
  };
};

/**
 * Normalize lookup options from v1 to v2 format.
 */
const normalizeLookupOptions = (
  value: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  const foreignTableId = readString(value, 'foreignTableId');
  const linkFieldId = readString(value, 'linkFieldId');
  const lookupFieldId = readString(value, 'lookupFieldId');
  if (!foreignTableId || !linkFieldId || !lookupFieldId) return undefined;
  return { foreignTableId, linkFieldId, lookupFieldId };
};

/**
 * Normalize link options from v1 to v2 format.
 */
const normalizeLinkOptions = (
  value: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  const relationship = readString(value, 'relationship');
  const foreignTableId = readString(value, 'foreignTableId');
  const lookupFieldId = readString(value, 'lookupFieldId');
  if (!relationship || !foreignTableId || !lookupFieldId) return undefined;
  return {
    relationship,
    foreignTableId,
    lookupFieldId,
    ...(readString(value, 'baseId') ? { baseId: readString(value, 'baseId') } : {}),
    ...(typeof value?.isOneWay === 'boolean' ? { isOneWay: value.isOneWay } : {}),
    ...(readString(value, 'symmetricFieldId')
      ? { symmetricFieldId: readString(value, 'symmetricFieldId') }
      : {}),
    ...(typeof value?.filterByViewId === 'string' || value?.filterByViewId === null
      ? { filterByViewId: value.filterByViewId as string | null }
      : {}),
    ...(Array.isArray(value?.visibleFieldIds) ? { visibleFieldIds: value.visibleFieldIds } : {}),
  };
};

/**
 * Normalize condition from v1 to v2 format.
 */
const normalizeCondition = (value: Record<string, unknown> | undefined) => {
  const condition =
    value?.condition && typeof value.condition === 'object'
      ? (value.condition as Record<string, unknown>)
      : undefined;
  const filter = condition?.filter ?? value?.filter;
  const filterSet = (filter as { filterSet?: unknown[] } | undefined)?.filterSet;
  if (!filter || !Array.isArray(filterSet) || filterSet.length === 0) return undefined;
  return {
    filter,
    sort: (condition?.sort ?? value?.sort) as
      | { fieldId: string; order: 'asc' | 'desc' }
      | undefined,
    limit:
      typeof (condition?.limit ?? value?.limit) === 'number'
        ? (condition?.limit ?? value?.limit)
        : undefined,
  };
};

type NormalizedFieldOptions = {
  type?: string;
  options?: Record<string, unknown>;
  config?: Record<string, unknown>;
};

export type NormalizeFieldOptions = {
  readonly availableTableIds?: ReadonlySet<string>;
  readonly fieldIdsByTableId?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly hostFieldTypesById?: ReadonlyMap<string, string>;
  readonly formulaReferences?: ReadonlyMap<string, ReadonlyArray<string>>;
};

const referencesMissingForeignTable = (
  foreignTableId: string | undefined,
  options: NormalizeFieldOptions | undefined
): boolean =>
  Boolean(
    foreignTableId && options?.availableTableIds && !options.availableTableIds.has(foreignTableId)
  );

const referencesMissingForeignField = (
  foreignTableId: string | undefined,
  fieldId: string | undefined,
  options: NormalizeFieldOptions | undefined
): boolean => {
  if (!foreignTableId || !fieldId || !options?.fieldIdsByTableId) return false;
  const foreignFieldIds = options.fieldIdsByTableId.get(foreignTableId);
  return Boolean(foreignFieldIds && !foreignFieldIds.has(fieldId));
};

const referencesMissingVisibleField = (
  foreignTableId: string | undefined,
  value: Record<string, unknown> | undefined,
  options: NormalizeFieldOptions | undefined
): boolean => {
  if (!foreignTableId || !options?.fieldIdsByTableId || !Array.isArray(value?.visibleFieldIds)) {
    return false;
  }
  const foreignFieldIds = options.fieldIdsByTableId.get(foreignTableId);
  if (!foreignFieldIds) return false;
  return value.visibleFieldIds.some(
    (fieldId) => typeof fieldId === 'string' && !foreignFieldIds.has(fieldId)
  );
};

const referencesMissingConditionField = (
  foreignTableId: string | undefined,
  condition: ReturnType<typeof normalizeCondition>,
  options: NormalizeFieldOptions | undefined
): boolean => {
  if (!foreignTableId || !condition?.filter || !options?.fieldIdsByTableId) return false;
  const foreignFieldIds = options.fieldIdsByTableId.get(foreignTableId);
  if (!foreignFieldIds) return false;
  const filterSet = (condition.filter as { filterSet?: unknown[] }).filterSet;
  if (!Array.isArray(filterSet)) return false;
  const pending = [...filterSet];
  while (pending.length) {
    const item = asRecord(pending.pop());
    if (Array.isArray(item?.filterSet)) {
      for (const child of item.filterSet) pending.push(child);
    } else if (typeof item?.fieldId === 'string' && !foreignFieldIds.has(item.fieldId)) {
      return true;
    }
  }
  return false;
};

const referencesMissingHostLinkField = (
  linkFieldId: string | undefined,
  fieldTypesById: ReadonlyMap<string, string>
): boolean => Boolean(linkFieldId && fieldTypesById.get(linkFieldId) !== 'link');

const exportedFieldType = (field: DotTeaFieldInput): string =>
  field.isConditionalLookup ? 'conditionalLookup' : field.isLookup ? 'lookup' : field.type;

const lookupUniqueness = (primary: unknown, fallback?: unknown): { isUnique?: boolean } => {
  const isUnique = primary ?? fallback;
  return typeof isUnique === 'boolean' ? { isUnique } : {};
};

/**
 * Normalize a field's options from v1 (dottea) format to v2 format.
 * This handles the conversion of link, lookup, formula, rollup, conditionalRollup,
 * and conditionalLookup field types.
 *
 * @param field - The raw field input from dottea
 * @param fieldTypesById - Map of field IDs to their types (used to detect computed dependencies)
 * @returns Normalized options with optional type override
 */
const normalizeConditionalLookupField = (
  rawLookupOptions: Record<string, unknown> | undefined,
  normalizedOptions: Record<string, unknown> | undefined,
  options?: NormalizeFieldOptions
): NormalizedFieldOptions => {
  const foreignTableId =
    readString(rawLookupOptions, 'foreignTableId') ??
    readString(normalizedOptions, 'foreignTableId');
  const lookupFieldId =
    readString(rawLookupOptions, 'lookupFieldId') ?? readString(normalizedOptions, 'lookupFieldId');
  const condition = normalizeCondition(rawLookupOptions) ?? normalizeCondition(normalizedOptions);
  if (
    !foreignTableId ||
    !lookupFieldId ||
    !condition ||
    referencesMissingForeignTable(foreignTableId, options) ||
    referencesMissingForeignField(foreignTableId, lookupFieldId, options) ||
    referencesMissingConditionField(foreignTableId, condition, options)
  ) {
    return { type: 'singleLineText', options: normalizedOptions };
  }
  return {
    type: 'conditionalLookup',
    options: {
      foreignTableId,
      lookupFieldId,
      condition,
      ...lookupUniqueness(rawLookupOptions?.isUnique, normalizedOptions?.isUnique),
    },
  };
};

const normalizeLookupField = (
  normalizedOptions: Record<string, unknown> | undefined,
  lookupOptions: Record<string, unknown> | undefined,
  rawLookupOptions: Record<string, unknown> | undefined,
  hostFieldTypesById: ReadonlyMap<string, string>,
  options?: NormalizeFieldOptions
): NormalizedFieldOptions => {
  if (
    !lookupOptions ||
    referencesMissingForeignTable(readString(lookupOptions, 'foreignTableId'), options) ||
    referencesMissingHostLinkField(readString(lookupOptions, 'linkFieldId'), hostFieldTypesById) ||
    referencesMissingForeignField(
      readString(lookupOptions, 'foreignTableId'),
      readString(lookupOptions, 'lookupFieldId'),
      options
    )
  ) {
    return { type: 'singleLineText', options: normalizedOptions };
  }
  return {
    type: 'lookup',
    options: {
      ...lookupOptions,
      ...lookupUniqueness(rawLookupOptions?.isUnique),
      ...(rawLookupOptions?.filter != null ? { filter: rawLookupOptions.filter } : {}),
      ...(rawLookupOptions?.sort != null ? { sort: rawLookupOptions.sort } : {}),
      ...(rawLookupOptions?.limit != null ? { limit: rawLookupOptions.limit } : {}),
    },
  };
};

const normalizeLinkField = (
  normalizedOptions: Record<string, unknown> | undefined,
  options?: NormalizeFieldOptions
): NormalizedFieldOptions => {
  const linkOptions = normalizeLinkOptions(normalizedOptions);
  const foreignTableId = readString(linkOptions, 'foreignTableId');
  if (
    !linkOptions ||
    referencesMissingForeignTable(foreignTableId, options) ||
    referencesMissingForeignField(
      foreignTableId,
      readString(linkOptions, 'lookupFieldId'),
      options
    ) ||
    referencesMissingVisibleField(foreignTableId, linkOptions, options)
  ) {
    return { type: 'singleLineText', options: normalizedOptions };
  }
  return { type: 'link', options: linkOptions };
};

const normalizeFormulaField = (
  normalizedOptions: Record<string, unknown> | undefined,
  fieldTypesById: ReadonlyMap<string, string>,
  hostFieldTypesById: ReadonlyMap<string, string>,
  references?: ReadonlyMap<string, ReadonlyArray<string>>
): NormalizedFieldOptions => {
  const expression =
    typeof normalizedOptions?.expression === 'string' ? normalizedOptions.expression : '';
  const refs = expression
    ? (references?.get(expression) ?? extractFieldReferences(expression))
    : [];
  // Restore the cached value if any dependency disappeared or changed type,
  // including a formula downstream of a broken rollup or another formula.
  if (
    refs.some(
      (ref) => !fieldTypesById.has(ref) || fieldTypesById.get(ref) !== hostFieldTypesById.get(ref)
    )
  ) {
    return { type: 'singleLineText', options: normalizedOptions };
  }
  const formulaOptions = normalizeFormulaOptions(normalizedOptions, '0');
  return formulaOptions
    ? { type: 'formula', options: formulaOptions }
    : { type: 'singleLineText', options: normalizedOptions };
};

const normalizeRollupField = (
  field: DotTeaFieldInput,
  normalizedOptions: Record<string, unknown> | undefined,
  lookupOptions: Record<string, unknown> | undefined,
  hostFieldTypesById: ReadonlyMap<string, string>,
  options?: NormalizeFieldOptions
): NormalizedFieldOptions => {
  const formulaOptions = normalizeFormulaOptions(normalizedOptions, 'countall({values})');
  if (field.type === 'rollup') {
    const valid = Boolean(
      formulaOptions &&
      lookupOptions &&
      !referencesMissingForeignTable(readString(lookupOptions, 'foreignTableId'), options) &&
      !referencesMissingHostLinkField(
        readString(lookupOptions, 'linkFieldId'),
        hostFieldTypesById
      ) &&
      !referencesMissingForeignField(
        readString(lookupOptions, 'foreignTableId'),
        readString(lookupOptions, 'lookupFieldId'),
        options
      )
    );
    return valid
      ? { type: 'rollup', options: formulaOptions!, config: lookupOptions! }
      : { type: 'singleLineText', options: normalizedOptions };
  }

  const foreignTableId = readString(normalizedOptions, 'foreignTableId');
  const lookupFieldId = readString(normalizedOptions, 'lookupFieldId');
  const condition = normalizeCondition(normalizedOptions);
  const valid = Boolean(
    formulaOptions &&
    foreignTableId &&
    lookupFieldId &&
    condition &&
    !referencesMissingForeignTable(foreignTableId, options) &&
    !referencesMissingForeignField(foreignTableId, lookupFieldId, options) &&
    !referencesMissingConditionField(foreignTableId, condition, options)
  );
  return valid
    ? {
        type: 'conditionalRollup',
        options: formulaOptions!,
        config: {
          foreignTableId: foreignTableId!,
          lookupFieldId: lookupFieldId!,
          condition: condition!,
        },
      }
    : { type: 'singleLineText', options: normalizedOptions };
};

export const normalizeFieldOptions = (
  field: DotTeaFieldInput,
  fieldTypesById: ReadonlyMap<string, string>,
  options?: NormalizeFieldOptions
): NormalizedFieldOptions => {
  const rawOptions = asRecord(field.options);
  const normalizedOptions =
    field.type === 'singleSelect' || field.type === 'multipleSelect'
      ? normalizeSelectChoices(rawOptions)
      : rawOptions;
  const rawLookupOptions = asRecord(field.lookupOptions);
  const hostFieldTypesById = options?.hostFieldTypesById ?? fieldTypesById;
  const lookupOptions = normalizeLookupOptions(rawLookupOptions);

  if (field.type === 'conditionalLookup' || field.isConditionalLookup) {
    return normalizeConditionalLookupField(rawLookupOptions, normalizedOptions, options);
  }
  if (field.type === 'lookup' || field.isLookup) {
    return normalizeLookupField(
      normalizedOptions,
      lookupOptions,
      rawLookupOptions,
      hostFieldTypesById,
      options
    );
  }
  if (field.type === 'link') return normalizeLinkField(normalizedOptions, options);
  if (field.type === 'rollup' || field.type === 'conditionalRollup') {
    return normalizeRollupField(
      field,
      normalizedOptions,
      lookupOptions,
      hostFieldTypesById,
      options
    );
  }
  if (field.type === 'formula') {
    return normalizeFormulaField(
      normalizedOptions,
      fieldTypesById,
      hostFieldTypesById,
      options?.formulaReferences
    );
  }
  return { options: normalizedOptions };
};
const withExportedComputedResultType = (
  baseField: NormalizedDotTeaField,
  field: DotTeaFieldInput,
  resolvedType: string
): NormalizedDotTeaField => {
  // v1 dottea exports the computed result type. Preserve it so formula imports do not
  // depend on v2 re-inference matching legacy formatting exactly.
  if (
    (resolvedType === 'formula' ||
      resolvedType === 'rollup' ||
      resolvedType === 'conditionalRollup') &&
    typeof field.cellValueType === 'string'
  ) {
    return {
      ...baseField,
      cellValueType: field.cellValueType,
      isMultipleCellValue:
        typeof field.isMultipleCellValue === 'boolean' ? field.isMultipleCellValue : false,
    };
  }

  if (
    (resolvedType === 'lookup' || resolvedType === 'conditionalLookup') &&
    typeof field.isMultipleCellValue === 'boolean'
  ) {
    return {
      ...baseField,
      isMultipleCellValue: field.isMultipleCellValue,
    };
  }

  return baseField;
};

/**
 * Build a NormalizedDotTeaField from raw DotTeaFieldInput.
 */
export const normalizeField = (
  field: DotTeaFieldInput,
  fieldTypesById: ReadonlyMap<string, string>,
  options?: NormalizeFieldOptions
): NormalizedDotTeaField => {
  const normalized = normalizeFieldOptions(field, fieldTypesById, options);
  const resolvedType = normalized.type ?? field.type;

  const baseField: NormalizedDotTeaField = {
    ...(field.id ? { id: field.id } : {}),
    ...(field.dbFieldName ? { dbFieldName: field.dbFieldName } : {}),
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.aiConfig !== undefined ? { aiConfig: field.aiConfig } : {}),
    type: resolvedType,
    name: field.name ?? resolvedType,
    isPrimary: field.isPrimary,
    notNull: field.notNull,
    unique: field.unique,
    ...(normalized.options ? { options: normalized.options } : {}),
    ...(normalized.config ? { config: normalized.config } : {}),
  };

  return withExportedComputedResultType(baseField, field, resolvedType);
};

export const normalizeFields = (
  fields: ReadonlyArray<DotTeaFieldInput>,
  options?: NormalizeFieldOptions
): ReadonlyArray<NormalizedDotTeaField> => {
  const rawFieldTypesById = new Map(
    fields.filter((field) => field.id).map((field) => [field.id!, exportedFieldType(field)])
  );
  const hostFieldTypesById = new Map(rawFieldTypesById);
  const dependencies = new Map<string, number[]>();
  const changed: string[] = [];
  const formulaReferences = new Map<string, ReadonlyArray<string>>();
  const settings = { ...options, hostFieldTypesById, formulaReferences };
  const normalized = fields.map((field, index) => {
    let refs: ReadonlyArray<string> = [];
    if (
      field.type === 'formula' &&
      !field.isLookup &&
      typeof field.options?.expression === 'string'
    ) {
      const expression = field.options.expression;
      const existing = formulaReferences.get(expression);
      refs = existing ?? extractFieldReferences(expression);
      if (!existing) formulaReferences.set(expression, refs);
    }
    const linkId = field.lookupOptions?.linkFieldId;
    for (const id of typeof linkId === 'string' ? [...refs, linkId] : refs) {
      const consumers = dependencies.get(id);
      if (consumers) consumers.push(index);
      else dependencies.set(id, [index]);
    }
    return normalizeField(field, rawFieldTypesById, settings);
  });
  const register = (index: number) => {
    const { id, type } = normalized[index];
    if (id && hostFieldTypesById.get(id) !== type) {
      hostFieldTypesById.set(id, type);
      changed.push(id);
    }
  };
  for (let i = 0; i < normalized.length; i++) register(i);
  for (let cursor = 0; cursor < changed.length; cursor++) {
    for (const index of dependencies.get(changed[cursor]) ?? []) {
      if (normalized[index].type === 'singleLineText') continue;
      normalized[index] = normalizeField(fields[index], rawFieldTypesById, settings);
      register(index);
    }
  }
  return normalized;
};
