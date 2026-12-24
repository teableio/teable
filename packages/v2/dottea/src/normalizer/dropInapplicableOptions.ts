import type { DotTeaFieldInput, NormalizedDotTeaField } from '@teable/v2-core';
import {
  DateTimeFormatting,
  LongTextShowAs,
  NumberFormatting,
  NumberShowAs,
  SingleLineTextShowAs,
} from '@teable/v2-core';

type Options = Record<string, unknown>;

const computedResultTypes = new Set(['formula', 'rollup', 'conditionalRollup']);
const dateTypes = new Set(['date', 'createdTime', 'lastModifiedTime']);

const isNumberShowAsFor = (showAs: unknown, isMultipleCellValue: boolean): boolean =>
  NumberShowAs.create(showAs)
    .map((value) => 'showValue' in value.toDto() !== isMultipleCellValue)
    .unwrapOr(false);

const isApplicableShowAs = (field: NormalizedDotTeaField, showAs: unknown): boolean => {
  if (field.type === 'singleLineText') return SingleLineTextShowAs.create(showAs).isOk();
  if (field.type === 'longText') return LongTextShowAs.create(showAs).isOk();
  if (field.type === 'number') return NumberShowAs.create(showAs).isOk();
  if (!computedResultTypes.has(field.type)) return true;
  switch (field.cellValueType) {
    case 'number':
      return isNumberShowAsFor(showAs, Boolean(field.isMultipleCellValue));
    case 'string':
      return SingleLineTextShowAs.create(showAs).isOk();
    case undefined:
      // The result type is inferred later, so only a value no result type accepts is certain here.
      return NumberShowAs.create(showAs).isOk() || SingleLineTextShowAs.create(showAs).isOk();
    default:
      return false;
  }
};

/**
 * Text and boolean results take no formatting; number and date results take only their own.
 * Formatting that fits neither of those two is left alone: it is malformed rather than left over,
 * and the import should still report it.
 */
const isInapplicableFormatting = (field: NormalizedDotTeaField, formatting: unknown): boolean => {
  const isNumberFormatting = NumberFormatting.create(formatting).isOk();
  const isDateFormatting = DateTimeFormatting.create(formatting).isOk();
  if (field.type === 'number') return isDateFormatting && !isNumberFormatting;
  if (dateTypes.has(field.type)) return isNumberFormatting && !isDateFormatting;
  if (!computedResultTypes.has(field.type)) return false;
  switch (field.cellValueType) {
    case 'number':
      return isDateFormatting;
    case 'dateTime':
      return isNumberFormatting;
    case 'string':
    case 'boolean':
      return true;
    default:
      return false;
  }
};

const isImportedAsText = (raw: DotTeaFieldInput): boolean =>
  Boolean(raw.type !== 'singleLineText' || raw.isLookup || raw.isConditionalLookup);

const omit = (options: Options, key: string): Options => {
  const { [key]: _omitted, ...rest } = options;
  return rest;
};

/**
 * Drop the options a field's final type cannot take, so that a leftover display setting never
 * fails the import of a whole base.
 *
 * A computed field keeps its stored options when it is imported as text because its source is
 * gone: a lookup of a number shown as a ring still carries that ring, and a lookup of a select
 * carries the select's default value. A type conversion can leave the same kind of leftover on a
 * plain field. Reading such a field ignores the leftover (`DefaultTableMapper`), while creating one
 * rejects it.
 */
export const dropInapplicableOptions = (
  raw: DotTeaFieldInput,
  field: NormalizedDotTeaField
): NormalizedDotTeaField => {
  if (!field.options) return field;
  let options: Options = field.options;
  if (options.showAs != null && !isApplicableShowAs(field, options.showAs)) {
    options = omit(options, 'showAs');
  }
  if (options.formatting != null && isInapplicableFormatting(field, options.formatting)) {
    options = omit(options, 'formatting');
  }
  if (options.defaultValue != null && field.type === 'singleLineText' && isImportedAsText(raw)) {
    options = omit(options, 'defaultValue');
  }
  return options === field.options ? field : { ...field, options };
};
