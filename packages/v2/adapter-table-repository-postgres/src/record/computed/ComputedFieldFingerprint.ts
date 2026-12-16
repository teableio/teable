import { createHash } from 'node:crypto';

import {
  FieldId,
  FieldValueTypeVisitor,
  RecordConditionDateValue,
  type ConditionalLookupField,
  type ConditionalRollupField,
  type Field,
  type FieldCondition,
  type FieldConditionDTO,
  type FormulaField,
  type LookupField,
  type RollupField,
} from '@teable/v2-core';

type Filter = NonNullable<FieldConditionDTO['filter']>;

const isFilterLiteral = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));

const filterValueShape = (value: unknown, isSymbol?: boolean) => {
  if (value == null) return null;
  const isFieldRef =
    typeof value === 'object' && 'type' in value && value.type === 'field' && 'fieldId' in value;
  if (isSymbol || isFieldRef) {
    const fieldId = isFieldRef ? value.fieldId : value;
    return fieldId === '__id' || (typeof fieldId === 'string' && FieldId.create(fieldId).isOk())
      ? { fieldId }
      : undefined;
  }
  if (isFilterLiteral(value)) return value;
  if (Array.isArray(value)) return value.length && value.every(isFilterLiteral) ? value : undefined;
  return RecordConditionDateValue.create(value)
    .map((date) => date.toConfig())
    .unwrapOr(undefined);
};

const filterShape = (filter: Filter): unknown[] | undefined => {
  const items: unknown[] = [];
  for (const item of filter.filterSet) {
    if ('filterSet' in item) {
      const nested = filterShape(item);
      if (!nested) return undefined;
      items.push(nested);
    } else {
      const value = filterValueShape(item.value, item.isSymbol);
      if (value === undefined) return undefined;
      items.push([item.fieldId, item.operator, value]);
    }
  }
  return [filter.conjunction, items];
};

const conditionShape = (condition: FieldCondition | undefined) => {
  const filter = condition?.hasFilter() ? condition.toDto().filter : undefined;
  const normalized = filter ? filterShape(filter) : null;
  if (normalized === undefined) return undefined;
  const sort = condition?.sort();
  return [normalized, sort ? [sort.fieldId().toString(), sort.order()] : null, condition?.limit()];
};

const calculationShape = (field: Field): unknown[] | undefined => {
  switch (field.type().toString()) {
    case 'formula': {
      const formula = field as FormulaField;
      if (formula.isPersistedAsGeneratedColumn().unwrapOr(true)) return undefined;
      return [formula.expression().toString(), formula.timeZone()?.toString() ?? 'utc'];
    }
    case 'lookup': {
      const lookup = field as LookupField;
      const options = lookup.lookupOptions();
      const condition = conditionShape(options.condition());
      const innerType = lookup.innerFieldType().unwrapOr(undefined);
      if (!condition || !innerType) return undefined;
      return [
        options.foreignTableId().toString(),
        options.lookupFieldId().toString(),
        options.linkFieldId().toString(),
        innerType.toString(),
        options.isUnique(),
        condition,
      ];
    }
    case 'conditionalLookup': {
      const lookup = field as ConditionalLookupField;
      const options = lookup.conditionalLookupOptions();
      const condition = conditionShape(options.condition());
      const innerType = lookup.innerFieldType().unwrapOr(undefined);
      if (!condition || !innerType) return undefined;
      return [
        options.baseId()?.toString(),
        options.foreignTableId().toString(),
        options.lookupFieldId().toString(),
        innerType.toString(),
        options.isUnique(),
        condition,
      ];
    }
    case 'rollup': {
      const rollup = field as RollupField;
      const config = rollup.config();
      const condition = conditionShape(config.condition());
      if (!condition) return undefined;
      return [
        config.foreignTableId().toString(),
        config.lookupFieldId().toString(),
        config.linkFieldId().toString(),
        rollup.expression().toString(),
        condition,
      ];
    }
    case 'conditionalRollup': {
      const rollup = field as ConditionalRollupField;
      const config = rollup.config();
      const condition = conditionShape(config.condition());
      if (!condition) return undefined;
      return [
        config.baseId()?.toString(),
        config.foreignTableId().toString(),
        config.lookupFieldId().toString(),
        rollup.expression().toString(),
        condition,
      ];
    }
    default:
      return undefined;
  }
};

/** Identifies the field-local calculation behind a timing sample without retaining its contents. */
export const computedFieldFingerprint = (field: Field): string | undefined => {
  if (field.hasError().isError() || field.isProvisionPending()) return undefined;
  const calculation = calculationShape(field);
  if (!calculation) return undefined;
  const valueType = field.accept(new FieldValueTypeVisitor());
  if (valueType.isErr()) return undefined;
  const { cellValueType, isMultipleCellValue } = valueType.value;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'computed-field-v1',
        field.id().toString(),
        field.type().toString(),
        cellValueType.toString(),
        isMultipleCellValue.isMultiple(),
        calculation,
      ])
    )
    .digest('hex');
};
