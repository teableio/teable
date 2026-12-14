import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../../shared/DomainError';
import type { ISpecification } from '../../../shared/specification/ISpecification';
import type { Field } from '../../fields/Field';
import { FieldType } from '../../fields/FieldType';
import type { ConditionalLookupField } from '../../fields/types/ConditionalLookupField';
import type { LookupField } from '../../fields/types/LookupField';
import type { TableRecord } from '../TableRecord';
import { isEmptyCellValue } from '../values/isEmptyCellValue';
import type { ITableRecordConditionSpecVisitor } from './ITableRecordConditionSpecVisitor';
import {
  parseTimestamp,
  resolveRecordConditionDateFormatting,
  resolveRecordConditionDateRange,
} from './RecordConditionDateRange';
import type { RecordConditionOperator } from './RecordConditionOperators';
import {
  isRecordConditionDateValue,
  isRecordConditionFieldReferenceValue,
  isRecordConditionLiteralListValue,
  isRecordConditionLiteralValue,
  type RecordConditionValue,
  RecordConditionDateValue,
} from './RecordConditionValues';

type Primitive = string | number | boolean;

type ComparisonValue = Primitive | ReadonlyArray<Primitive> | RecordConditionDateValue;

const isPrimitive = (value: unknown): value is Primitive =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const resolveEffectiveConditionField = (field: Field): Field => {
  const fieldType = field.type();
  if (fieldType.equals(FieldType.lookup())) {
    const innerResult = (field as LookupField).innerField();
    return innerResult.isOk() ? resolveEffectiveConditionField(innerResult.value) : field;
  }

  if (fieldType.equals(FieldType.conditionalLookup())) {
    const innerResult = (field as ConditionalLookupField).innerField();
    return innerResult.isOk() ? resolveEffectiveConditionField(innerResult.value) : field;
  }

  return field;
};

const isUserLikeField = (field: Field): boolean => {
  const type = resolveEffectiveConditionField(field).type().toString();
  return type === 'user' || type === 'link' || type === 'createdBy' || type === 'lastModifiedBy';
};

const extractUserLikePrimitive = (value: unknown): Primitive | undefined => {
  if (isPrimitive(value)) return value;
  if (typeof value !== 'object' || value == null || !('id' in value)) {
    return undefined;
  }
  const id = (value as { id?: unknown }).id;
  return isPrimitive(id) ? id : undefined;
};

const toUserLikePrimitiveArray = (value: unknown): ReadonlyArray<Primitive> | undefined => {
  if (Array.isArray(value)) {
    const values = value.map(extractUserLikePrimitive);
    return values.every((entry): entry is Primitive => entry !== undefined) ? values : undefined;
  }

  const single = extractUserLikePrimitive(value);
  return single === undefined ? undefined : [single];
};

const toPrimitiveArray = (value: unknown): ReadonlyArray<Primitive> | undefined => {
  if (Array.isArray(value) && value.every(isPrimitive)) return value;
  if (isPrimitive(value)) return [value];
  return undefined;
};

const resolveComparisonValue = (
  value: RecordConditionValue,
  record: TableRecord
): ComparisonValue | undefined => {
  if (isRecordConditionLiteralValue(value)) return value.toValue();
  if (isRecordConditionLiteralListValue(value)) return value.toValues();
  if (isRecordConditionDateValue(value)) return value;
  if (isRecordConditionFieldReferenceValue(value)) {
    if (isUserLikeField(value.field())) {
      const userLikeValues = toUserLikePrimitiveArray(
        record.fields().get(value.field().id())?.toValue()
      );
      if (!userLikeValues) return undefined;
      return userLikeValues.length === 1 ? userLikeValues[0] : userLikeValues;
    }
    const fieldValue = record.fields().get(value.field().id())?.toValue();
    if (Array.isArray(fieldValue) && fieldValue.every(isPrimitive)) return fieldValue;
    if (isPrimitive(fieldValue)) return fieldValue;
    return undefined;
  }
  return undefined;
};

const hasExactPrimitiveSet = (
  leftValues: ReadonlyArray<Primitive>,
  rightValues: ReadonlyArray<Primitive>
): boolean => {
  const leftSet = new Set(leftValues);
  const rightSet = new Set(rightValues);

  if (leftSet.size !== rightSet.size) return false;
  return rightValues.every((value) => leftSet.has(value));
};

const evaluateUserLikeOperator = (
  operator: RecordConditionOperator,
  recordValue: unknown,
  comparisonValue: Primitive | ReadonlyArray<Primitive>
): boolean => {
  const recordValues = toUserLikePrimitiveArray(recordValue);
  if (!recordValues) return false;

  const comparisonValues = Array.isArray(comparisonValue) ? comparisonValue : [comparisonValue];

  switch (operator) {
    case 'is':
      if (recordValues.length === 1 && comparisonValues.length > 1) {
        return comparisonValues.includes(recordValues[0]);
      }
      return hasExactPrimitiveSet(recordValues, comparisonValues);
    case 'isNot':
      if (recordValues.length === 1 && comparisonValues.length > 1) {
        return !comparisonValues.includes(recordValues[0]);
      }
      return !hasExactPrimitiveSet(recordValues, comparisonValues);
    case 'isAnyOf':
    case 'hasAnyOf':
      return comparisonValues.some((value) => recordValues.includes(value));
    case 'isNoneOf':
    case 'hasNoneOf':
      return comparisonValues.every((value) => !recordValues.includes(value));
    case 'hasAllOf':
      return comparisonValues.every((value) => recordValues.includes(value));
    case 'isExactly':
      return hasExactPrimitiveSet(recordValues, comparisonValues);
    case 'isNotExactly':
      return !hasExactPrimitiveSet(recordValues, comparisonValues);
    default:
      return false;
  }
};

const evaluateArrayOperator = (
  operator: RecordConditionOperator,
  recordValue: unknown,
  comparisonValues: ReadonlyArray<Primitive>
): boolean => {
  const recordValues = toPrimitiveArray(recordValue);
  if (!recordValues) return false;

  const recordSet = new Set(recordValues);
  const comparisonSet = new Set(comparisonValues);

  switch (operator) {
    case 'isAnyOf':
    case 'hasAnyOf':
      return comparisonValues.some((value) => recordSet.has(value));
    case 'isNoneOf':
    case 'hasNoneOf':
      return comparisonValues.every((value) => !recordSet.has(value));
    case 'hasAllOf':
      return comparisonValues.every((value) => recordSet.has(value));
    case 'isExactly':
      if (recordSet.size !== comparisonSet.size) return false;
      return comparisonValues.every((value) => recordSet.has(value));
    case 'isNotExactly':
      if (recordSet.size !== comparisonSet.size) return true;
      return comparisonValues.some((value) => !recordSet.has(value));
    default:
      return false;
  }
};

const evaluateScalarOperator = (
  operator: RecordConditionOperator,
  recordValue: unknown,
  comparisonValue: Primitive
): boolean => {
  const recordValues = toPrimitiveArray(recordValue);
  if (recordValues && Array.isArray(recordValue)) {
    if (operator === 'is') return recordValues.includes(comparisonValue);
    if (operator === 'isNot') return !recordValues.includes(comparisonValue);

    if (operator === 'contains' || operator === 'doesNotContain') {
      if (typeof comparisonValue !== 'string') return false;
      const contains = recordValues.some(
        (value) => typeof value === 'string' && value.includes(comparisonValue)
      );
      return operator === 'contains' ? contains : !contains;
    }

    if (
      operator === 'isGreater' ||
      operator === 'isGreaterEqual' ||
      operator === 'isLess' ||
      operator === 'isLessEqual'
    ) {
      if (typeof comparisonValue !== 'number') return false;
      return recordValues.some((value) => {
        if (typeof value !== 'number') return false;
        if (operator === 'isGreater') return value > comparisonValue;
        if (operator === 'isGreaterEqual') return value >= comparisonValue;
        if (operator === 'isLess') return value < comparisonValue;
        return value <= comparisonValue;
      });
    }

    if (
      operator === 'isBefore' ||
      operator === 'isAfter' ||
      operator === 'isOnOrBefore' ||
      operator === 'isOnOrAfter'
    ) {
      const comparisonTimestamp = parseTimestamp(comparisonValue);
      if (comparisonTimestamp == null) return false;
      return recordValues.some((value) => {
        const recordTimestamp = parseTimestamp(value);
        if (recordTimestamp == null) return false;
        if (operator === 'isBefore') return recordTimestamp < comparisonTimestamp;
        if (operator === 'isAfter') return recordTimestamp > comparisonTimestamp;
        if (operator === 'isOnOrBefore') return recordTimestamp <= comparisonTimestamp;
        return recordTimestamp >= comparisonTimestamp;
      });
    }
  }

  const normalizedValue = isPrimitive(recordValue) ? recordValue : undefined;

  if (operator === 'is') return Object.is(normalizedValue, comparisonValue);
  if (operator === 'isNot') return !Object.is(normalizedValue, comparisonValue);

  if (operator === 'contains' || operator === 'doesNotContain') {
    if (typeof normalizedValue !== 'string' || typeof comparisonValue !== 'string') return false;
    const contains = normalizedValue.includes(comparisonValue);
    return operator === 'contains' ? contains : !contains;
  }

  if (
    operator === 'isGreater' ||
    operator === 'isGreaterEqual' ||
    operator === 'isLess' ||
    operator === 'isLessEqual'
  ) {
    if (typeof normalizedValue !== 'number' || typeof comparisonValue !== 'number') return false;
    if (operator === 'isGreater') return normalizedValue > comparisonValue;
    if (operator === 'isGreaterEqual') return normalizedValue >= comparisonValue;
    if (operator === 'isLess') return normalizedValue < comparisonValue;
    return normalizedValue <= comparisonValue;
  }

  if (
    operator === 'isBefore' ||
    operator === 'isAfter' ||
    operator === 'isOnOrBefore' ||
    operator === 'isOnOrAfter'
  ) {
    const recordTimestamp = parseTimestamp(recordValue);
    const comparisonTimestamp = parseTimestamp(comparisonValue);
    if (recordTimestamp == null || comparisonTimestamp == null) return false;
    if (operator === 'isBefore') return recordTimestamp < comparisonTimestamp;
    if (operator === 'isAfter') return recordTimestamp > comparisonTimestamp;
    if (operator === 'isOnOrBefore') return recordTimestamp <= comparisonTimestamp;
    return recordTimestamp >= comparisonTimestamp;
  }

  return false;
};

const parseTimestamps = (value: unknown): bigint[] => {
  const candidates = Array.isArray(value) ? value : [value];
  const timestamps: bigint[] = [];
  for (const candidate of candidates) {
    const timestamp = parseTimestamp(candidate);
    if (timestamp != null) timestamps.push(timestamp);
  }
  return timestamps;
};

const evaluateDateCondition = (
  field: Field,
  operator: RecordConditionOperator,
  recordValue: unknown,
  condition: RecordConditionDateValue
): boolean => {
  const range = resolveRecordConditionDateRange(
    condition,
    resolveRecordConditionDateFormatting(field)
  );
  if (!range) return false;

  const { start, end } = range;
  const isDateRange = condition.mode() === 'dateRange';

  // v1 parity: dateRange only supports is/isWithIn; with isNot the condition is skipped.
  if (operator === 'isNot' && isDateRange) return true;
  // v1 parity: an inverted dateRange is skipped, not treated as unsatisfied.
  if ((operator === 'is' || operator === 'isWithIn') && isDateRange && start > end) return true;

  // Array-valued dates (lookup/rollup) evaluate per element like the SQL
  // EXISTS over jsonb_array_elements_text; a missing value yields no timestamps.
  const timestamps = parseTimestamps(recordValue);
  const withinRange = (timestamp: bigint) => timestamp >= start && timestamp <= end;

  if (operator === 'is' || operator === 'isWithIn') return timestamps.some(withinRange);
  // SQL: "not between ... or col is null"; an empty/absent array also satisfies NOT EXISTS.
  if (operator === 'isNot') return !timestamps.some(withinRange);
  if (operator === 'isBefore') return timestamps.some((timestamp) => timestamp < start);
  if (operator === 'isAfter') return timestamps.some((timestamp) => timestamp > end);
  if (operator === 'isOnOrBefore') return timestamps.some((timestamp) => timestamp <= end);
  if (operator === 'isOnOrAfter') return timestamps.some((timestamp) => timestamp >= start);

  return false;
};

const matchesButtonCount = (cell: unknown, expected: number | string): boolean => {
  if (cell == null || typeof cell !== 'object' || !('count' in cell)) return false;
  const count = cell.count;
  if (typeof expected === 'number') return count === expected;
  const text = expected.trim();
  if (!text || Number(text) !== count) return false;
  if (String(count) === text) return true;
  // A numeric string may round to an integer in JS while retaining a fractional
  // part in PostgreSQL numeric. The count is integral, so check the scale too.
  const [mantissa, exponent = '0'] = text.split(/e/i);
  const fraction = mantissa.split('.')[1] ?? '';
  const scale = fraction.length - Number(exponent);
  return scale <= 0 || !/[1-9]/.test(mantissa.replace('.', '').slice(-scale));
};

const evaluateRecordCondition = (
  field: Field,
  operator: RecordConditionOperator,
  recordValue: unknown,
  value: RecordConditionValue | undefined,
  record: TableRecord
): boolean => {
  if (operator === 'isEmpty') return isEmptyCellValue(recordValue);
  if (operator === 'isNotEmpty') return !isEmptyCellValue(recordValue);
  if (!value) return false;

  if (
    (operator === 'is' || operator === 'isNot') &&
    field.type().toString() === 'button' &&
    isRecordConditionLiteralValue(value)
  ) {
    // SQL uses = and IS DISTINCT FROM on the click count. An unset cell is
    // distinct from an explicit count of zero.
    const expected = value.toValue();
    if (typeof expected === 'boolean') return false;
    const matches = matchesButtonCount(recordValue, expected);
    return operator === 'is' ? matches : !matches;
  }

  const comparisonValue = resolveComparisonValue(value, record);
  if (comparisonValue === undefined) return false;

  if (comparisonValue instanceof RecordConditionDateValue) {
    return evaluateDateCondition(field, operator, recordValue, comparisonValue);
  }

  if (
    (operator === 'is' || operator === 'isNot') &&
    resolveRecordConditionDateFormatting(field) != null
  ) {
    const recordTimestamp = parseTimestamp(recordValue);
    const comparisonTimestamp = parseTimestamp(comparisonValue);
    if (recordTimestamp != null && comparisonTimestamp != null) {
      return operator === 'is'
        ? recordTimestamp === comparisonTimestamp
        : recordTimestamp !== comparisonTimestamp;
    }
  }

  if (isUserLikeField(field)) {
    return evaluateUserLikeOperator(
      operator,
      recordValue,
      comparisonValue as Primitive | ReadonlyArray<Primitive>
    );
  }

  if (Array.isArray(comparisonValue)) {
    return evaluateArrayOperator(operator, recordValue, comparisonValue);
  }

  return evaluateScalarOperator(operator, recordValue, comparisonValue as Primitive);
};

export const evaluateCheckboxLiteralCondition = (
  recordValue: unknown,
  expected: boolean
): boolean => {
  if (Array.isArray(recordValue)) {
    const hasTrue = recordValue.some((entry) => entry === true);
    return expected ? hasTrue : !hasTrue;
  }
  return expected ? recordValue === true : recordValue === false || recordValue == null;
};

export abstract class RecordConditionSpec<
  V extends ITableRecordConditionSpecVisitor = ITableRecordConditionSpecVisitor,
> implements ISpecification<TableRecord, V> {
  protected constructor(private readonly fieldValue: Field) {}

  field(): Field {
    return this.fieldValue;
  }

  mutate(t: TableRecord): Result<TableRecord, DomainError> {
    return ok(t);
  }

  abstract isSatisfiedBy(t: TableRecord): boolean;
  abstract accept(v: V): Result<void, DomainError>;
}

export abstract class RecordValueConditionSpec<
  TOperator extends RecordConditionOperator,
  V extends ITableRecordConditionSpecVisitor = ITableRecordConditionSpecVisitor,
> extends RecordConditionSpec<V> {
  protected constructor(
    field: Field,
    private readonly operatorValue: TOperator,
    private readonly valueValue?: RecordConditionValue
  ) {
    super(field);
  }

  operator(): TOperator {
    return this.operatorValue;
  }

  value(): RecordConditionValue | undefined {
    return this.valueValue;
  }

  isSatisfiedBy(record: TableRecord): boolean {
    const fieldValue = record.fields().get(this.field().id());
    const recordValue = fieldValue ? fieldValue.toValue() : undefined;
    return evaluateRecordCondition(
      this.field(),
      this.operatorValue,
      recordValue,
      this.valueValue,
      record
    );
  }
}
