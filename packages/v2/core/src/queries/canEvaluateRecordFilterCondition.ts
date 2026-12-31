import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { Field } from '../domain/table/fields/Field';
import { isUserLikeField } from '../domain/table/fields/user-filter-operator-remap';
import type { ITableReadModel } from '../domain/table/ITableReadModel';
import {
  getFieldConditionTypes,
  resolveFieldConditionSpecInput,
} from '../domain/table/records/specs/FieldConditionSpecBuilder';
import {
  recordConditionOperatorsExpectingArray,
  type RecordConditionOperator,
} from '../domain/table/records/specs/RecordConditionOperators';
import { isRecordConditionFieldReferenceValue } from '../domain/table/records/specs/RecordConditionValues';
import { isRecordFilterDateValue, type RecordFilterCondition } from './RecordFilterDto';
import { buildRecordConditionValue } from './RecordFilterMapper';

const containsOperators: ReadonlyArray<RecordConditionOperator> = ['contains', 'doesNotContain'];

/** The operators that need values of one type. Equality takes any. */
const operatorsByValueType: Record<string, ReadonlyArray<RecordConditionOperator>> = {
  string: [...containsOperators, ...recordConditionOperatorsExpectingArray],
  number: ['isGreater', 'isGreaterEqual', 'isLess', 'isLessEqual'],
  dateTime: ['isWithIn', 'isBefore', 'isAfter', 'isOnOrBefore', 'isOnOrAfter'],
};

const valueTypeNeededBy = (operator: RecordConditionOperator): string | undefined =>
  Object.keys(operatorsByValueType).find((type) => operatorsByValueType[type]!.includes(operator));

/** What more or less than a value is asked with: a query reads the text of a number itself. */
const isReadAsNumber = (value: unknown): boolean =>
  String(value).trim() !== '' && Number.isFinite(Number(value));

/**
 * Equality leaves the text to PostgreSQL. JavaScript reads more as a number or a date than that
 * does: 0b11, or February 30. And a number too small for it is an error, not 0.
 */
const isNumber = (value: unknown): boolean => {
  if (typeof value === 'number') return Number.isFinite(value);
  const [, digits] = /^\s*[-+]?(\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?\s*$/i.exec(String(value)) ?? [];
  const number = Number(value);
  return digits !== undefined && Number.isFinite(number) && (number !== 0 || !/[1-9]/.test(digits));
};

const isDate = (value: unknown): boolean => {
  const text = String(value);
  const day = text.slice(0, 10);
  return (
    /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[-+]\d\d:?\d\d)?)?$/.test(text) &&
    !Number.isNaN(Date.parse(text)) &&
    new Date(day).toISOString().startsWith(day)
  );
};

const canCompareWithValue = (
  valueType: string,
  operator: RecordConditionOperator,
  value: unknown
): boolean => {
  if (isRecordFilterDateValue(value)) return valueType === 'dateTime';
  if (typeof value === 'boolean') return valueType === 'boolean';
  switch (valueType) {
    case 'string':
      return typeof value === 'string' || !containsOperators.includes(operator);
    case 'number':
      return valueTypeNeededBy(operator) ? isReadAsNumber(value) : isNumber(value);
    case 'dateTime':
      return !valueTypeNeededBy(operator) && isDate(value);
    default:
      return false;
  }
};

/** What a field is compared by with another one: people and links by who or what they are. */
const comparedBy = (
  field: Field
): Result<{ kind: string; isMultiple: boolean; hasDays: boolean }, DomainError> => {
  const { operatorType, valueType, hasDays } = getFieldConditionTypes(field);
  const isOwnKind = ['link', 'attachment', 'button'].includes(operatorType);
  return valueType.map(({ cellValueType, isMultipleCellValue }) => ({
    kind: isUserLikeField(field) ? 'user' : isOwnKind ? operatorType : cellValueType.toString(),
    isMultiple: isMultipleCellValue.isMultiple(),
    hasDays,
  }));
};

const canCompareWithField = (
  field: Field,
  operator: RecordConditionOperator,
  reference: Field
): boolean => {
  if (recordConditionOperatorsExpectingArray.includes(operator)) return true;
  const compared = comparedBy(field).andThen((left) =>
    comparedBy(reference).map((right) => {
      if (left.kind === 'user' || left.kind === 'link') return true;
      // A number and a checkbox can be read as text, a text not as one of them.
      const isReadable = left.kind === 'string' && ['number', 'boolean'].includes(right.kind);
      if (left.kind !== right.kind && !isReadable) return false;
      switch (valueTypeNeededBy(operator)) {
        // Several values are a list. Another one can be the same, but a list has no day.
        case undefined:
          return (
            left.kind !== 'dateTime' ||
            !(left.isMultiple || right.isMultiple) ||
            !(left.hasDays || right.hasDays)
          );
        case 'string':
          return left.isMultiple || !right.isMultiple;
        default:
          return operator !== 'isWithIn' && !right.isMultiple;
      }
    })
  );
  return compared.unwrapOr(true);
};

/**
 * Whether PostgreSQL can evaluate a condition on what its fields hold now. When a view is read, a
 * condition is left out when a field of it is missing or does not take its operator. Nothing looks
 * at what the field is compared with: a value or a field of another type fails the whole read.
 */
export const canEvaluateRecordFilterCondition = (
  table: ITableReadModel,
  { fieldId, operator, value }: RecordFilterCondition
): boolean => {
  const fieldResult = table.getField((candidate) => candidate.id().toString() === fieldId);
  const valueResult = buildRecordConditionValue(table, value);
  if (fieldResult.isErr() || valueResult.isErr()) return true;

  const field = fieldResult.value;
  const resolution = resolveFieldConditionSpecInput(field, { operator, value: valueResult.value });
  if (resolution.isErr() || !resolution.value.accepted) return false;
  const { input, valueType } = resolution.value;
  const cellValueType = valueType.cellValueType.toString();
  // A conditional rollup says it takes every operator, whatever type its result has.
  const neededValueType = valueTypeNeededBy(input.operator);
  if (neededValueType && neededValueType !== cellValueType) return false;

  // An operator without a value, or one that still waits for it.
  if (value === null) return true;
  if (isRecordConditionFieldReferenceValue(valueResult.value)) {
    return canCompareWithField(field, input.operator, valueResult.value.field());
  }
  return [value].flat().every((each) => canCompareWithValue(cellValueType, input.operator, each));
};
