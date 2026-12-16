type DotTeaExportFieldOptions = Record<string, unknown>;

export type DotTeaExportField = {
  id: string;
  type: string;
  options?: unknown;
  lookupOptions?: unknown;
  isLookup?: boolean;
  isConditionalLookup?: boolean;
  isMultipleCellValue?: boolean;
  dbFieldType?: string;
  cellValueType?: string;
  [key: string]: unknown;
};

export type DotTeaExportFieldNormalizationOptions = {
  allowCrossBase?: boolean;
  /**
   * Same-base tables the export leaves out. A relation into one of them
   * degrades exactly like a cross-base relation, even when cross-base
   * relations are allowed.
   */
  omittedTableIds?: ReadonlySet<string>;
};

/** Whether a relation's options point at a table the exported base will not contain. */
type PointsOutside = (relationOptions: unknown) => boolean;

const textFieldType = 'singleLineText';
const textDbFieldType = 'TEXT';
const textCellValueType = 'string';

const isObject = (value: unknown): value is DotTeaExportFieldOptions =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const pointsOutsideFor = (
  options?: DotTeaExportFieldNormalizationOptions
): PointsOutside | undefined => {
  const crossBase = !options?.allowCrossBase;
  const omittedTableIds = options?.omittedTableIds;
  if (!crossBase && !omittedTableIds?.size) {
    return undefined;
  }
  return (value) =>
    isObject(value) &&
    ((crossBase && Boolean(value.baseId)) ||
      (typeof value.foreignTableId === 'string' &&
        Boolean(omittedTableIds?.has(value.foreignTableId))));
};

const linkFieldId = (value: unknown): string | undefined => {
  if (!isObject(value) || typeof value.linkFieldId !== 'string') {
    return undefined;
  }
  return value.linkFieldId;
};

const isDirectCrossBaseLinkField = (field: DotTeaExportField, pointsOutside: PointsOutside) =>
  field.type === 'link' && !field.isLookup && pointsOutside(field.options);

const isRelativeCrossBaseField = (
  field: DotTeaExportField,
  pointsOutside: PointsOutside,
  crossBaseLinkFieldIds: ReadonlySet<string>
) => {
  if (!(field.isLookup || field.type === 'rollup' || field.type === 'conditionalRollup')) {
    return false;
  }

  // Lookup fields can expose a cross-base link field through a local link field.
  if (field.type === 'link' && pointsOutside(field.options)) {
    return true;
  }

  const dependencyLinkFieldId = linkFieldId(field.lookupOptions);
  return Boolean(dependencyLinkFieldId && crossBaseLinkFieldIds.has(dependencyLinkFieldId));
};

const isDirectCrossBaseConditionalField = (
  field: DotTeaExportField,
  pointsOutside: PointsOutside
) => {
  if (field.isLookup && field.isConditionalLookup) {
    return pointsOutside(field.lookupOptions);
  }

  if (field.type === 'conditionalRollup') {
    return pointsOutside(field.options);
  }

  return false;
};

const omitComputedRelationConfig = (field: DotTeaExportField): DotTeaExportField => {
  const normalized = { ...field };
  delete normalized.options;
  delete normalized.lookupOptions;
  delete normalized.isLookup;
  delete normalized.isConditionalLookup;
  delete normalized.isMultipleCellValue;
  return normalized;
};

const asTextField = (field: DotTeaExportField, options?: { forceTextStorage?: boolean }) => ({
  ...omitComputedRelationConfig(field),
  type: textFieldType,
  exportedAsText: true,
  ...(options?.forceTextStorage
    ? {
        dbFieldType: textDbFieldType,
        cellValueType: textCellValueType,
      }
    : {}),
});

type FieldDegradation = 'link' | 'relative' | 'conditional';

const classifyDegradedField = (
  field: DotTeaExportField,
  pointsOutside: PointsOutside,
  crossBaseLinkFieldIds: ReadonlySet<string>
): FieldDegradation | undefined => {
  if (isDirectCrossBaseLinkField(field, pointsOutside)) {
    return 'link';
  }

  if (isRelativeCrossBaseField(field, pointsOutside, crossBaseLinkFieldIds)) {
    return 'relative';
  }

  if (isDirectCrossBaseConditionalField(field, pointsOutside)) {
    return 'conditional';
  }

  return undefined;
};

const collectCrossBaseLinkFieldIds = (
  fields: ReadonlyArray<DotTeaExportField>,
  pointsOutside: PointsOutside
) =>
  new Set(
    fields
      .filter((field) => isDirectCrossBaseLinkField(field, pointsOutside))
      .map((field) => field.id)
  );

/**
 * IDs of the fields that a self-contained export turns into single line text. The data
 * exporter uses the same classification to write those cells as text instead of raw JSON.
 */
export const getDegradedDotTeaExportFieldIds = (
  fields: ReadonlyArray<DotTeaExportField>,
  options?: DotTeaExportFieldNormalizationOptions
): ReadonlySet<string> => {
  const pointsOutside = pointsOutsideFor(options);
  if (!pointsOutside) {
    return new Set();
  }

  const crossBaseLinkFieldIds = collectCrossBaseLinkFieldIds(fields, pointsOutside);
  const degradedIds = new Set<string>();
  for (const field of fields) {
    if (classifyDegradedField(field, pointsOutside, crossBaseLinkFieldIds)) {
      degradedIds.add(field.id);
    }
  }
  return degradedIds;
};

export const normalizeDotTeaExportFieldsForSelfContainedBase = (
  fields: ReadonlyArray<DotTeaExportField>,
  options?: DotTeaExportFieldNormalizationOptions
): DotTeaExportField[] => {
  const pointsOutside = pointsOutsideFor(options);
  if (!pointsOutside) {
    return fields.map((field) => ({ ...field }));
  }

  const crossBaseLinkFieldIds = collectCrossBaseLinkFieldIds(fields, pointsOutside);

  return fields.map((field) => {
    switch (classifyDegradedField(field, pointsOutside, crossBaseLinkFieldIds)) {
      case 'link':
        return asTextField(field);
      case 'relative':
      case 'conditional':
        return asTextField(field, { forceTextStorage: true });
      default:
        return { ...field };
    }
  });
};
