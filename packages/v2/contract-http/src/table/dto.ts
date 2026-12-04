import type {
  AttachmentField,
  AutoNumberField,
  ButtonField,
  CheckboxField,
  ConditionalLookupField,
  ConditionalRollupField,
  CreatedByField,
  CreatedTimeField,
  DateField,
  Field,
  FieldId,
  IFieldVisitor,
  LastModifiedByField,
  LastModifiedTimeField,
  LinkField,
  LongTextField,
  LookupField,
  MultipleSelectField,
  NumberField,
  RatingField,
  FormulaField,
  RollupField,
  SingleSelectField,
  Table,
  SingleLineTextField,
  UserField,
  ViewColumnMetaValue,
  DomainError,
} from '@teable/v2-core';
import {
  computeReliabilitySchema,
  fieldColorValues,
  ratingColorValues,
  ratingIconValues,
  singleLineTextShowAsValues,
  NumberFormattingType,
  MultiNumberDisplayType,
  SingleNumberDisplayType,
  TimeFormatting,
  timeZoneValueSchema,
  FieldValueTypeVisitor,
  optionalForeignBaseIdSchema,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { sequenceResults } from '../shared/neverthrow';

const columnMetaEntrySchema = z
  .object({
    order: z.number().nullable().optional(),
    visible: z.boolean().optional(),
    hidden: z.boolean().optional(),
    width: z.number().optional(),
    required: z.boolean().optional(),
    statisticFunc: z.string().nullable().optional(),
  })
  .passthrough();

const columnMetaSchema = z.record(z.string(), columnMetaEntrySchema);

export const viewDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  icon: z.string().optional(),
  type: z.enum(['grid', 'calendar', 'kanban', 'form', 'gallery', 'plugin']),
  options: z.unknown().optional(),
  columnMeta: columnMetaSchema,
});

export type IViewDto = Omit<z.infer<typeof viewDtoSchema>, 'columnMeta'> & {
  columnMeta: ViewColumnMetaValue;
};

const conditionSortSchema = z.object({
  fieldId: z.string(),
  order: z.enum(['asc', 'desc']),
});

const filterItemSchema = z.object({
  fieldId: z.string(),
  operator: z.string(),
  value: z.unknown().optional(),
  isSymbol: z.boolean().optional(),
});

const baseFilterSetSchema = z.object({
  conjunction: z.enum(['and', 'or']),
});

type FilterSetType = z.infer<typeof baseFilterSetSchema> & {
  filterSet: Array<z.infer<typeof filterItemSchema> | FilterSetType>;
};

const nestedFilterSchema: z.ZodType<FilterSetType> = baseFilterSetSchema.extend({
  filterSet: z.lazy(() => z.union([filterItemSchema, nestedFilterSchema]).array()),
});

const fieldConditionSchema = z.object({
  filter: nestedFilterSchema.nullable().optional(),
  sort: conditionSortSchema.optional(),
  limit: z.number().optional(),
});

const lookupOptionsSchema = z.object({
  isUnique: z.boolean().optional(),
  linkFieldId: z.string(),
  foreignTableId: z.string(),
  lookupFieldId: z.string(),
  relationship: z.enum(['oneOne', 'manyMany', 'oneMany', 'manyOne']).optional(),
  filter: fieldConditionSchema.shape.filter,
  sort: fieldConditionSchema.shape.sort,
  limit: fieldConditionSchema.shape.limit,
});

const conditionalLookupOptionsSchema = z.object({
  isUnique: z.boolean().optional(),
  baseId: optionalForeignBaseIdSchema,
  foreignTableId: z.string(),
  lookupFieldId: z.string(),
  condition: fieldConditionSchema,
});

const conditionalRollupConfigSchema = z.object({
  baseId: optionalForeignBaseIdSchema,
  foreignTableId: z.string(),
  lookupFieldId: z.string(),
  condition: fieldConditionSchema,
});

/**
 * Runtime compute metadata projected from the async computed outbox.
 * Not field schema config — extends independently of options/meta.
 */
export const fieldComputeMetaDtoSchema = z.object({
  reliability: computeReliabilitySchema.optional(),
  status: z.enum(['idle', 'queued', 'running', 'failed']),
  estimatedComplexity: z.number().optional(),
  estimatedDirtyRecords: z.number().optional(),
  startedAt: z.string().optional(),
  lastDurationMs: z.number().optional(),
  lastError: z
    .object({
      code: z.string().optional(),
      message: z.string(),
      context: z.record(z.string(), z.unknown()).optional(),
    })
    .nullable()
    .optional(),
});

export const tableComputeMetaDtoSchema = z.object({
  observationState: z.enum(['available', 'syncing', 'unavailable']).optional(),
  status: z.enum(['idle', 'calculating']),
  calculatingFieldCount: z.number(),
  queuedFieldCount: z.number().optional(),
  estimatedComplexity: z.number().optional(),
  recentCompletions: z
    .array(
      z.object({
        fieldId: z.string(),
        taskId: z.string().optional(),
        durationMs: z.number(),
        completedAt: z.string(),
      })
    )
    .optional(),
  computeMode: z.literal('server').optional(),
});

const cellValueTypeSchema = z.enum(['string', 'number', 'boolean', 'dateTime']);
const dbFieldTypeSchema = z.enum([
  'TEXT',
  'INTEGER',
  'DATETIME',
  'REAL',
  'BLOB',
  'JSON',
  'BOOLEAN',
]);

const baseFieldDtoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  dbFieldName: z.string().optional(),
  isPrimary: z.boolean().optional(),
  notNull: z.boolean().optional(),
  unique: z.boolean().optional(),
  isComputed: z.boolean().optional(),
  isPending: z.boolean().optional(),
  hasError: z.boolean().optional(),
  aiConfig: z.unknown().nullable().optional(),
  isLookup: z.boolean().optional(),
  lookupOptions: lookupOptionsSchema.optional(),
  conditionalLookupOptions: conditionalLookupOptionsSchema.optional(),
  computeMeta: fieldComputeMetaDtoSchema.optional(),
  cellValueType: cellValueTypeSchema.optional(),
  dbFieldType: dbFieldTypeSchema.optional(),
  isMultipleCellValue: z.boolean().optional(),
});

const fieldColorSchema = z.enum(fieldColorValues);
const ratingIconSchema = z.enum(ratingIconValues);
const ratingColorSchema = z.enum(ratingColorValues);

const singleLineTextShowAsSchema = z.object({
  type: z.enum(singleLineTextShowAsValues),
});

const numberFormattingSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal(NumberFormattingType.Decimal),
    precision: z.number(),
  }),
  z.object({
    type: z.literal(NumberFormattingType.Percent),
    precision: z.number(),
  }),
  z.object({
    type: z.literal(NumberFormattingType.Currency),
    precision: z.number(),
    symbol: z.string(),
  }),
]);

const numberShowAsSchema = z.union([
  z.object({
    type: z.enum([SingleNumberDisplayType.Bar, SingleNumberDisplayType.Ring]),
    color: fieldColorSchema,
    showValue: z.boolean(),
    maxValue: z.number(),
  }),
  z.object({
    type: z.enum([MultiNumberDisplayType.Bar, MultiNumberDisplayType.Line]),
    color: fieldColorSchema,
  }),
]);

const singleLineTextOptionsSchema = z.object({
  showAs: singleLineTextShowAsSchema.optional(),
  defaultValue: z.string().optional(),
});

const longTextShowAsSchema = z.object({
  type: z.literal('markdown'),
});

const longTextOptionsSchema = z.object({
  showAs: longTextShowAsSchema.optional().nullable(),
  defaultValue: z.string().optional(),
});

const numberOptionsSchema = z.object({
  formatting: numberFormattingSchema,
  showAs: numberShowAsSchema.optional(),
  defaultValue: z.number().optional(),
});

const ratingOptionsSchema = z.object({
  icon: ratingIconSchema.optional(),
  color: ratingColorSchema.optional(),
  max: z.number().optional(),
});

const selectChoiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: fieldColorSchema,
});

const selectOptionsSchema = z.object({
  choices: z.array(selectChoiceSchema),
  defaultValue: z.union([z.string(), z.array(z.string())]).optional(),
  preventAutoNewOptions: z.boolean().optional(),
});

const checkboxOptionsSchema = z.object({
  defaultValue: z.boolean().optional(),
});

const dateFormattingSchema = z.object({
  date: z.string(),
  time: z.enum([TimeFormatting.Hour24, TimeFormatting.Hour12, TimeFormatting.None]),
  timeZone: timeZoneValueSchema,
});

const dateOptionsSchema = z.object({
  formatting: dateFormattingSchema,
  defaultValue: z.enum(['now']).optional(),
});

const createdTimeOptionsSchema = z.object({
  expression: z.string().optional(),
  formatting: dateFormattingSchema.optional(),
});

const lastModifiedTimeOptionsSchema = z.object({
  expression: z.string().optional(),
  formatting: dateFormattingSchema.optional(),
  trackedFieldIds: z.array(z.string()).optional(),
});

const createdByOptionsSchema = z.object({});

const lastModifiedByOptionsSchema = z.object({
  trackedFieldIds: z.array(z.string()).optional(),
});

const autoNumberOptionsSchema = z.object({
  expression: z.string().optional(),
});

const userOptionsSchema = z.object({
  isMultiple: z.boolean().optional(),
  shouldNotify: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.array(z.string())]).optional(),
});

const buttonWorkflowSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  isActive: z.boolean().optional(),
});

const buttonConfirmSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  confirmText: z.string().optional(),
});

const buttonOptionsSchema = z.object({
  label: z.string().optional(),
  color: fieldColorSchema.optional(),
  maxCount: z.number().optional(),
  resetCount: z.boolean().optional(),
  workflow: buttonWorkflowSchema.optional().nullable(),
  confirm: buttonConfirmSchema.optional().nullable(),
});

const formulaFormattingSchema = z.union([numberFormattingSchema, dateFormattingSchema]);

const formulaShowAsSchema = z.union([singleLineTextShowAsSchema, numberShowAsSchema]);

const formulaOptionsSchema = z.object({
  expression: z.string(),
  timeZone: timeZoneValueSchema.optional(),
  formatting: formulaFormattingSchema.optional(),
  showAs: formulaShowAsSchema.optional(),
});

const rollupOptionsSchema = z.object({
  expression: z.string(),
  timeZone: timeZoneValueSchema.optional(),
  formatting: formulaFormattingSchema.optional(),
  showAs: formulaShowAsSchema.optional(),
});

const rollupConfigSchema = z.object({
  linkFieldId: z.string(),
  foreignTableId: z.string(),
  lookupFieldId: z.string(),
  filter: fieldConditionSchema.shape.filter,
  sort: fieldConditionSchema.shape.sort,
  limit: fieldConditionSchema.shape.limit,
});

const linkRelationshipSchema = z.enum(['oneOne', 'manyMany', 'oneMany', 'manyOne']);

const linkOptionsSchema = z.object({
  baseId: z.string().optional(),
  relationship: linkRelationshipSchema,
  foreignTableId: z.string(),
  lookupFieldId: z.string(),
  isOneWay: z.boolean().optional(),
  fkHostTableName: z.string().optional(),
  selfKeyName: z.string().optional(),
  foreignKeyName: z.string().optional(),
  symmetricFieldId: z.string().optional(),
  filterByViewId: z.string().nullable().optional(),
  visibleFieldIds: z.array(z.string()).readonly().nullable().optional(),
  filter: fieldConditionSchema.shape.filter,
});

type SingleLineTextOptionsDto = z.infer<typeof singleLineTextOptionsSchema>;
type LongTextOptionsDto = z.infer<typeof longTextOptionsSchema>;
type NumberOptionsDto = z.infer<typeof numberOptionsSchema>;
type RatingOptionsDto = z.infer<typeof ratingOptionsSchema>;
type SelectOptionsDto = z.infer<typeof selectOptionsSchema>;
type CheckboxOptionsDto = z.infer<typeof checkboxOptionsSchema>;
type DateOptionsDto = z.infer<typeof dateOptionsSchema>;
type CreatedTimeOptionsDto = z.infer<typeof createdTimeOptionsSchema>;
type LastModifiedTimeOptionsDto = z.infer<typeof lastModifiedTimeOptionsSchema>;
type CreatedByOptionsDto = z.infer<typeof createdByOptionsSchema>;
type LastModifiedByOptionsDto = z.infer<typeof lastModifiedByOptionsSchema>;
type AutoNumberOptionsDto = z.infer<typeof autoNumberOptionsSchema>;
type UserOptionsDto = z.infer<typeof userOptionsSchema>;
type ButtonOptionsDto = z.infer<typeof buttonOptionsSchema>;
type FormulaOptionsDto = z.infer<typeof formulaOptionsSchema>;
type RollupOptionsDto = z.infer<typeof rollupOptionsSchema>;
type RollupConfigDto = z.infer<typeof rollupConfigSchema>;
type ConditionalRollupConfigDto = z.infer<typeof conditionalRollupConfigSchema>;

const regularFieldDtoSchema = z.discriminatedUnion('type', [
  baseFieldDtoSchema.extend({
    type: z.literal('singleLineText'),
    options: singleLineTextOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('longText'),
    options: longTextOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('number'),
    options: numberOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('rating'),
    options: ratingOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('formula'),
    options: formulaOptionsSchema,
    cellValueType: cellValueTypeSchema.optional(),
    isMultipleCellValue: z.boolean().optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('rollup'),
    options: rollupOptionsSchema,
    config: rollupConfigSchema,
    cellValueType: cellValueTypeSchema.optional(),
    isMultipleCellValue: z.boolean().optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('conditionalRollup'),
    options: rollupOptionsSchema,
    config: conditionalRollupConfigSchema,
    cellValueType: cellValueTypeSchema.optional(),
    isMultipleCellValue: z.boolean().optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('singleSelect'),
    options: selectOptionsSchema,
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('multipleSelect'),
    options: selectOptionsSchema,
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('checkbox'),
    options: checkboxOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('attachment'),
    options: z.object({ isPublic: z.boolean().optional() }).optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('date'),
    options: dateOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('createdTime'),
    options: createdTimeOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('lastModifiedTime'),
    options: lastModifiedTimeOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('user'),
    options: userOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('createdBy'),
    options: createdByOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('lastModifiedBy'),
    options: lastModifiedByOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('autoNumber'),
    options: autoNumberOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('button'),
    options: buttonOptionsSchema.optional(),
  }),
  baseFieldDtoSchema.extend({
    type: z.literal('link'),
    options: linkOptionsSchema,
    // NOTE: Do NOT add `meta` here. `meta` (e.g. hasOrderColumn) is an internal property
    // managed entirely by domain logic — it must never be exposed in the public API contract
    // or be settable via API updates. Test meta via DB-level queries or raw responses instead.
  }),
]);

type RegularFieldDto = z.infer<typeof regularFieldDtoSchema>;

// Errored computed fields retain their value shape when host authorization removes
// dependency configuration. They are response metadata, not reconstructable fields.
const redactedFieldDtoSchema = baseFieldDtoSchema.extend({
  hasError: z.literal(true),
  options: z.undefined().optional(),
  config: z.undefined().optional(),
  lookupOptions: z.undefined().optional(),
  conditionalLookupOptions: z.undefined().optional(),
});

const redactedComputedFieldDtoSchema = z.discriminatedUnion('type', [
  redactedFieldDtoSchema.extend({ type: z.literal('formula'), isComputed: z.literal(true) }),
  redactedFieldDtoSchema.extend({ type: z.literal('rollup'), isComputed: z.literal(true) }),
  redactedFieldDtoSchema.extend({
    type: z.literal('conditionalRollup'),
    isComputed: z.literal(true),
  }),
]);

const redactedLookupFieldDtoSchema = redactedFieldDtoSchema.extend({ isLookup: z.literal(true) });
const redactedLookupDtoSchema = z.discriminatedUnion('type', [
  redactedLookupFieldDtoSchema.extend({ type: z.literal('singleLineText') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('longText') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('number') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('rating') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('formula') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('rollup') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('conditionalRollup') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('singleSelect') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('multipleSelect') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('checkbox') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('attachment') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('date') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('createdTime') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('lastModifiedTime') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('user') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('createdBy') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('lastModifiedBy') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('autoNumber') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('button') }),
  redactedLookupFieldDtoSchema.extend({ type: z.literal('link') }),
]);

export const fieldDtoSchema = z.union([
  regularFieldDtoSchema,
  redactedComputedFieldDtoSchema,
  redactedLookupDtoSchema,
]);

export type IFieldDto = z.infer<typeof fieldDtoSchema>;

export const tableDtoSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  name: z.string(),
  actorStorageVersion: z.union([z.literal(0), z.literal(1)]),
  description: z.string().optional(),
  icon: z.string().optional(),
  dbTableName: z.string().optional(),
  fields: z.array(fieldDtoSchema),
  views: z.array(viewDtoSchema),
  /** Table-level async computed activity summary. */
  computeMeta: tableComputeMetaDtoSchema.optional(),
});

export type ITableDto = z.infer<typeof tableDtoSchema>;

type FieldDbFieldType = 'TEXT' | 'INTEGER' | 'DATETIME' | 'REAL' | 'BLOB' | 'JSON' | 'BOOLEAN';

const fieldDbFieldTypes = new Set<string>([
  'TEXT',
  'INTEGER',
  'DATETIME',
  'REAL',
  'BLOB',
  'JSON',
  'BOOLEAN',
]);

const resolveDbFieldType = (
  persisted: string | undefined,
  isMultiple: boolean | undefined,
  cellValueType: string | undefined
): FieldDbFieldType => {
  const raw = persisted
    ?.trim()
    .toUpperCase()
    .replace(/^JSONB$/, 'JSON');
  if (raw && fieldDbFieldTypes.has(raw)) return raw as FieldDbFieldType;
  if (isMultiple) return 'JSON';
  if (cellValueType === 'number') return 'REAL';
  if (cellValueType === 'boolean') return 'BOOLEAN';
  if (cellValueType === 'dateTime') return 'DATETIME';
  return 'TEXT';
};

const isLinkField = (field: Field): field is LinkField =>
  typeof (field as Partial<LinkField>).config === 'function' &&
  typeof (field as Partial<LinkField>).metaDto === 'function';

class FieldToDtoVisitor implements IFieldVisitor<RegularFieldDto> {
  constructor(private readonly primaryFieldId: FieldId) {}

  private optionalDbFieldName(field: Field): string | undefined {
    const dbFieldNameResult = field.dbFieldName().andThen((name) => name.value());
    return dbFieldNameResult.isOk() ? dbFieldNameResult.value : undefined;
  }

  private baseField(field: Field): {
    id: string;
    name: string;
    description?: string | null;
    dbFieldName?: string;
    isPrimary?: boolean;
    notNull?: boolean;
    unique?: boolean;
    isComputed?: boolean;
    isPending?: boolean;
    hasError?: boolean;
    aiConfig?: unknown;
    cellValueType?: 'string' | 'number' | 'boolean' | 'dateTime';
    dbFieldType?: 'TEXT' | 'INTEGER' | 'DATETIME' | 'REAL' | 'BLOB' | 'JSON' | 'BOOLEAN';
    isMultipleCellValue?: boolean;
  } {
    const notNull = field.notNull().toBoolean();
    const unique = field.unique().toBoolean();
    const isComputed = field.computed().toBoolean();
    const hasError = field.hasError().isError();
    const valueType = field.accept(new FieldValueTypeVisitor());
    const cellValueType = valueType.isOk() ? valueType.value.cellValueType.toString() : undefined;
    const isMultipleCellValue = valueType.isOk()
      ? valueType.value.isMultipleCellValue.toBoolean()
      : undefined;
    const persistedDbFieldType = field.dbFieldType().andThen((type) => type.value());
    const dbFieldType = resolveDbFieldType(
      persistedDbFieldType.isOk() ? persistedDbFieldType.value : undefined,
      isMultipleCellValue,
      cellValueType
    );
    const isPrimary = field.id().equals(this.primaryFieldId);

    return {
      id: field.id().toString(),
      name: field.name().toString(),
      ...(field.description() != null ? { description: field.description() } : {}),
      dbFieldName: this.optionalDbFieldName(field),
      ...(isPrimary ? { isPrimary } : {}),
      ...(notNull ? { notNull } : {}),
      unique,
      ...(isComputed ? { isComputed } : {}),
      ...(field.isProvisionPending() ? { isPending: true } : {}),
      ...(hasError ? { hasError } : {}),
      ...(field.aiConfig() !== undefined ? { aiConfig: field.aiConfig() } : {}),
      ...(cellValueType ? { cellValueType } : {}),
      ...(isMultipleCellValue ? { isMultipleCellValue } : {}),
      dbFieldType,
    };
  }

  visitSingleLineTextField(field: SingleLineTextField): Result<RegularFieldDto, DomainError> {
    const options: SingleLineTextOptionsDto = {};
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const defaultValue = field.defaultValue();
    if (defaultValue) options.defaultValue = defaultValue.toString();

    return ok({
      ...this.baseField(field),
      type: 'singleLineText',
      options,
    });
  }

  visitLongTextField(field: LongTextField): Result<RegularFieldDto, DomainError> {
    const options: LongTextOptionsDto = {};
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const defaultValue = field.defaultValue();
    if (defaultValue) options.defaultValue = defaultValue.toString();

    return ok({
      ...this.baseField(field),
      type: 'longText',
      options,
    });
  }

  visitNumberField(field: NumberField): Result<RegularFieldDto, DomainError> {
    const options: NumberOptionsDto = {
      formatting: field.formatting().toDto(),
    };
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const defaultValue = field.defaultValue();
    if (defaultValue) options.defaultValue = defaultValue.toNumber();

    return ok({
      ...this.baseField(field),
      type: 'number',
      options,
    });
  }

  visitRatingField(field: RatingField): Result<RegularFieldDto, DomainError> {
    const options: RatingOptionsDto = {
      icon: field.ratingIcon().toString() as RatingOptionsDto['icon'],
      color: field.ratingColor().toString() as RatingOptionsDto['color'],
      max: field.ratingMax().toNumber(),
    };

    return ok({
      ...this.baseField(field),
      type: 'rating',
      options,
    });
  }

  visitFormulaField(field: FormulaField): Result<RegularFieldDto, DomainError> {
    const options: FormulaOptionsDto = {
      expression: field.expression().toString(),
    };
    const timeZone = field.timeZone();
    if (timeZone) options.timeZone = timeZone.toString();
    const formatting = field.formatting();
    if (formatting) options.formatting = formatting.toDto();
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const base = {
      ...this.baseField(field),
      type: 'formula' as const,
      options,
    };
    const resultType = field.cellValueType().andThen((cellValueType) =>
      field.isMultipleCellValue().map((isMultipleCellValue) => ({
        cellValueType,
        isMultipleCellValue,
      }))
    );
    if (resultType.isErr()) {
      return ok(base);
    }
    return ok({
      ...base,
      cellValueType: resultType.value.cellValueType.toString(),
      isMultipleCellValue: resultType.value.isMultipleCellValue.toBoolean(),
    });
  }

  visitRollupField(field: RollupField): Result<RegularFieldDto, DomainError> {
    const options: RollupOptionsDto = {
      expression: field.expression().toString(),
    };
    const timeZone = field.timeZone();
    if (timeZone) options.timeZone = timeZone.toString();
    const formatting = field.formatting();
    if (formatting) options.formatting = formatting.toDto();
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const config: RollupConfigDto = field.configDto();

    const base = {
      ...this.baseField(field),
      type: 'rollup' as const,
      options,
      config,
    };
    const resultType = field.cellValueType().andThen((cellValueType) =>
      field.isMultipleCellValue().map((isMultipleCellValue) => ({
        cellValueType,
        isMultipleCellValue,
      }))
    );
    if (resultType.isErr()) {
      return ok(base);
    }
    return ok({
      ...base,
      cellValueType: resultType.value.cellValueType.toString(),
      isMultipleCellValue: resultType.value.isMultipleCellValue.toBoolean(),
    });
  }

  visitConditionalRollupField(field: ConditionalRollupField): Result<RegularFieldDto, DomainError> {
    const options: RollupOptionsDto = {
      expression: field.expression().toString(),
    };
    const timeZone = field.timeZone();
    if (timeZone) options.timeZone = timeZone.toString();
    const formatting = field.formatting();
    if (formatting) options.formatting = formatting.toDto();
    const showAs = field.showAs();
    if (showAs) options.showAs = showAs.toDto();
    const config: ConditionalRollupConfigDto = field.configDto();

    const base = {
      ...this.baseField(field),
      type: 'conditionalRollup' as const,
      options,
      config,
    };
    const resultType = field.cellValueType().andThen((cellValueType) =>
      field.isMultipleCellValue().map((isMultipleCellValue) => ({
        cellValueType,
        isMultipleCellValue,
      }))
    );
    if (resultType.isErr()) {
      return ok(base);
    }
    return ok({
      ...base,
      cellValueType: resultType.value.cellValueType.toString(),
      isMultipleCellValue: resultType.value.isMultipleCellValue.toBoolean(),
    });
  }

  visitSingleSelectField(field: SingleSelectField): Result<RegularFieldDto, DomainError> {
    const defaultValue = field.defaultValue();
    const preventAutoNewOptions = field.preventAutoNewOptions().toBoolean();
    const choices = field
      .selectOptions()
      .map((option) => option.toDto()) as SelectOptionsDto['choices'];
    const options: SelectOptionsDto = {
      choices,
      ...(defaultValue ? { defaultValue: defaultValue.toDto() } : {}),
      ...(preventAutoNewOptions ? { preventAutoNewOptions } : {}),
    };

    return ok({
      ...this.baseField(field),
      type: 'singleSelect',
      options,
    });
  }

  visitMultipleSelectField(field: MultipleSelectField): Result<RegularFieldDto, DomainError> {
    const defaultValue = field.defaultValue();
    const preventAutoNewOptions = field.preventAutoNewOptions().toBoolean();
    const choices = field
      .selectOptions()
      .map((option) => option.toDto()) as SelectOptionsDto['choices'];
    const options: SelectOptionsDto = {
      choices,
      ...(defaultValue ? { defaultValue: defaultValue.toDto() } : {}),
      ...(preventAutoNewOptions ? { preventAutoNewOptions } : {}),
    };

    return ok({
      ...this.baseField(field),
      type: 'multipleSelect',
      options,
    });
  }

  visitCheckboxField(field: CheckboxField): Result<RegularFieldDto, DomainError> {
    const options: CheckboxOptionsDto = {};
    const defaultValue = field.defaultValue();
    if (defaultValue) options.defaultValue = defaultValue.toBoolean();

    return ok({
      ...this.baseField(field),
      type: 'checkbox',
      options,
    });
  }

  visitAttachmentField(field: AttachmentField): Result<RegularFieldDto, DomainError> {
    return ok({
      ...this.baseField(field),
      type: 'attachment',
      options: field.publicAccess().toBoolean() ? { isPublic: true } : {},
    });
  }

  visitDateField(field: DateField): Result<RegularFieldDto, DomainError> {
    const options: DateOptionsDto = {
      formatting: field.formatting().toDto() as DateOptionsDto['formatting'],
    };
    const defaultValue = field.defaultValue();
    if (defaultValue) options.defaultValue = defaultValue.toString();

    return ok({
      ...this.baseField(field),
      type: 'date',
      options,
    });
  }

  visitCreatedTimeField(field: CreatedTimeField): Result<RegularFieldDto, DomainError> {
    const options: CreatedTimeOptionsDto = {
      expression: field.expression().toString(),
      formatting: field.formatting().toDto() as DateOptionsDto['formatting'],
    };
    return ok({
      ...this.baseField(field),
      type: 'createdTime',
      options,
    });
  }

  visitLastModifiedTimeField(field: LastModifiedTimeField): Result<RegularFieldDto, DomainError> {
    const trackedFieldIds = field.trackedFieldIds().map((id) => id.toString());
    const options: LastModifiedTimeOptionsDto = {
      expression: field.expression().toString(),
      formatting: field.formatting().toDto() as DateOptionsDto['formatting'],
      trackedFieldIds,
    };
    return ok({
      ...this.baseField(field),
      type: 'lastModifiedTime',
      options,
    });
  }

  visitUserField(field: UserField): Result<RegularFieldDto, DomainError> {
    const defaultValue = field.defaultValue();
    const defaultValueDto = defaultValue?.toDto();
    const normalizedDefaultValue = Array.isArray(defaultValueDto)
      ? [...defaultValueDto]
      : defaultValueDto;
    const options: UserOptionsDto = {
      isMultiple: field.multiplicity().toBoolean(),
      shouldNotify: field.notification().toBoolean(),
      ...(normalizedDefaultValue !== undefined ? { defaultValue: normalizedDefaultValue } : {}),
    };

    return ok({
      ...this.baseField(field),
      type: 'user',
      options,
    });
  }

  visitCreatedByField(field: CreatedByField): Result<RegularFieldDto, DomainError> {
    const options: CreatedByOptionsDto = {};
    return ok({
      ...this.baseField(field),
      type: 'createdBy',
      options,
    });
  }

  visitLastModifiedByField(field: LastModifiedByField): Result<RegularFieldDto, DomainError> {
    const trackedFieldIds = field.trackedFieldIds().map((id) => id.toString());
    const options: LastModifiedByOptionsDto = {
      trackedFieldIds,
    };
    return ok({
      ...this.baseField(field),
      type: 'lastModifiedBy',
      options,
    });
  }

  visitAutoNumberField(field: AutoNumberField): Result<RegularFieldDto, DomainError> {
    const options: AutoNumberOptionsDto = {
      expression: field.expression().toString(),
    };
    return ok({
      ...this.baseField(field),
      type: 'autoNumber',
      options,
    });
  }

  visitButtonField(field: ButtonField): Result<RegularFieldDto, DomainError> {
    const maxCount = field.maxCount();
    const resetCount = field.resetCount();
    const workflow = field.workflow();
    const confirm = field.confirm();
    const options: ButtonOptionsDto = {
      label: field.label().toString(),
      color: field.color().toString() as ButtonOptionsDto['color'],
      ...(maxCount ? { maxCount: maxCount.toNumber() } : {}),
      ...(resetCount ? { resetCount: resetCount.toBoolean() } : {}),
      ...(workflow ? { workflow: workflow.toDto() } : {}),
      ...(confirm ? { confirm: confirm.toDto() } : {}),
    };

    return ok({
      ...this.baseField(field),
      type: 'button',
      options,
    });
  }

  visitLinkField(field: LinkField): Result<RegularFieldDto, DomainError> {
    return field
      .configDto()
      .orElse(() => ok(this.mapPublicLinkOptions(field)))
      .map((options) => {
        // Strip symmetricFieldId from API responses for oneWay links —
        // it's an internal implementation detail not relevant to consumers.
        if (options.isOneWay) {
          const { symmetricFieldId: _, ...rest } = options;
          return {
            ...this.baseField(field),
            type: 'link' as const,
            dbFieldType: 'JSON',
            options: rest,
            meta: field.metaDto(),
          };
        }
        return {
          ...this.baseField(field),
          type: 'link' as const,
          dbFieldType: 'JSON',
          options,
          meta: field.metaDto(),
        };
      });
  }

  visitLookupField(field: LookupField): Result<RegularFieldDto, DomainError> {
    const lookupOptions = field.lookupOptionsDto();
    const baseField = this.baseField(field);
    const isMultipleCellValueResult = field.isMultipleCellValue();
    const isMultipleCellValue = isMultipleCellValueResult.isOk()
      ? isMultipleCellValueResult.value.toBoolean()
      : undefined;
    const relationship: 'oneOne' | 'manyMany' | 'oneMany' | 'manyOne' | undefined =
      isMultipleCellValue == null ? undefined : isMultipleCellValue ? 'manyMany' : 'manyOne';
    const lookupOptionsWithRelationship = {
      ...lookupOptions,
      ...(baseField.hasError && relationship ? { relationship } : {}),
    };

    // For pending lookup fields, return minimal DTO with singleLineText as default type
    if (field.isPending()) {
      return ok(
        this.applyLookupValueShape(
          {
            ...baseField,
            type: 'singleLineText',
            isLookup: true,
            lookupOptions: lookupOptionsWithRelationship,
          },
          isMultipleCellValue
        )
      );
    }

    // Lookup fields delegate to the inner field's visitor, adding isLookup and lookupOptions
    const innerResult = field
      .innerField()
      .andThen((inner) =>
        isLinkField(inner) ? ok(this.mapLookupInnerLinkField(inner)) : inner.accept(this)
      );
    if (innerResult.isErr()) return innerResult;

    const innerDto = innerResult.value;
    return ok(
      this.applyLookupValueShape(
        {
          ...innerDto,
          ...baseField,
          isLookup: true,
          lookupOptions: lookupOptionsWithRelationship,
        },
        isMultipleCellValue
      )
    );
  }

  visitConditionalLookupField(field: ConditionalLookupField): Result<RegularFieldDto, DomainError> {
    const conditionalLookupOptions = field.conditionalLookupOptionsDto();
    const baseField = this.baseField(field);
    const isMultipleCellValueResult = field.isMultipleCellValue();
    const isMultipleCellValue = isMultipleCellValueResult.isOk()
      ? isMultipleCellValueResult.value.toBoolean()
      : undefined;

    // For pending lookup fields, return minimal DTO with singleLineText as default type
    if (field.isPending()) {
      return ok(
        this.applyLookupValueShape(
          {
            ...baseField,
            type: 'singleLineText',
            isLookup: true,
            conditionalLookupOptions,
          },
          isMultipleCellValue
        )
      );
    }

    const innerResult = field
      .innerField()
      .andThen((inner) =>
        isLinkField(inner) ? ok(this.mapLookupInnerLinkField(inner)) : inner.accept(this)
      );
    if (innerResult.isErr()) return innerResult;

    const innerDto = innerResult.value;
    return ok(
      this.applyLookupValueShape(
        {
          ...innerDto,
          ...baseField,
          isLookup: true,
          conditionalLookupOptions,
        },
        isMultipleCellValue
      )
    );
  }

  private applyLookupValueShape<T extends RegularFieldDto>(
    dto: T,
    isMultipleCellValue: boolean | undefined
  ): T {
    if (isMultipleCellValue == null) {
      return dto;
    }

    const next = {
      ...dto,
      isMultipleCellValue,
      ...(isMultipleCellValue ? { dbFieldType: 'JSON' as const } : {}),
    };

    if (
      isMultipleCellValue &&
      next.type === 'user' &&
      next.options &&
      typeof next.options === 'object' &&
      !Array.isArray(next.options)
    ) {
      next.options = {
        ...next.options,
        isMultiple: true,
      };
    }

    return next;
  }

  private mapLookupInnerLinkField(field: LinkField): Extract<RegularFieldDto, { type: 'link' }> {
    return {
      ...this.baseField(field),
      type: 'link',
      options: this.mapPublicLinkOptions(field),
    };
  }

  private mapPublicLinkOptions(
    field: LinkField
  ): Extract<RegularFieldDto, { type: 'link' }>['options'] {
    const config = field.config();
    return {
      ...(config.baseId() ? { baseId: config.baseId()!.toString() } : {}),
      relationship: config.relationship().toString(),
      foreignTableId: config.foreignTableId().toString(),
      lookupFieldId: config.lookupFieldId().toString(),
      ...(config.isOneWay() ? { isOneWay: true } : {}),
      ...(config.symmetricFieldId()
        ? { symmetricFieldId: config.symmetricFieldId()!.toString() }
        : {}),
      ...(config.filterByViewId() === null
        ? { filterByViewId: null }
        : config.filterByViewId()
          ? { filterByViewId: config.filterByViewId()!.toString() }
          : {}),
      ...(config.visibleFieldIds() === null
        ? { visibleFieldIds: null }
        : config.visibleFieldIds()
          ? { visibleFieldIds: config.visibleFieldIds()!.map((id) => id.toString()) }
          : {}),
      ...(config.filter() !== undefined ? { filter: config.filter() } : {}),
    };
  }
}

export const mapFieldToDto = (
  field: Field,
  primaryFieldId: FieldId
): Result<IFieldDto, DomainError> => field.accept(new FieldToDtoVisitor(primaryFieldId));

export const mapTableToDto = (table: Table): Result<ITableDto, DomainError> => {
  const primaryFieldId = table.primaryFieldId();
  const dbTableNameResult = table.dbTableName().andThen((name) => name.value());
  const dbTableName = dbTableNameResult.isOk() ? dbTableNameResult.value : undefined;
  const fieldsResult = sequenceResults(
    table.getFields().map((f) => mapFieldToDto(f, primaryFieldId))
  );
  const viewsResult = sequenceResults(
    table.views().map((view) =>
      view.columnMeta().map((columnMeta) => ({
        id: view.id().toString(),
        name: view.name().toString(),
        type: view.type().toString(),
        ...(view.options() !== undefined ? { options: view.options() } : {}),
        columnMeta: columnMeta.toDto(),
      }))
    )
  );

  return fieldsResult.andThen((fields) =>
    viewsResult.map((views) => ({
      id: table.id().toString(),
      baseId: table.baseId().toString(),
      name: table.name().toString(),
      actorStorageVersion: table.actorStorageVersion() === 1 ? (1 as const) : (0 as const),
      ...(table.description() !== undefined ? { description: table.description() } : {}),
      ...(table.icon() !== undefined ? { icon: table.icon() } : {}),
      dbTableName,
      fields: [...fields],
      views: [...views],
    }))
  );
};
