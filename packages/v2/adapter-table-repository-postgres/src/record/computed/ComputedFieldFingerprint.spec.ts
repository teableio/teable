import {
  CellValueMultiplicity,
  CellValueType,
  ConditionalLookupOptions,
  ConditionalRollupConfig,
  FieldHasError,
  FieldId,
  FieldName,
  FormulaExpression,
  FormulaField,
  LookupField,
  LookupOptions,
  NumberFormatting,
  RollupExpression,
  RollupFieldConfig,
  TimeZone,
  createConditionalLookupField,
  createConditionalRollupField,
  createNumberField,
  createRollupField,
  type FieldConditionDTO,
  type LookupOptionsValue,
} from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import { computedFieldFingerprint } from './ComputedFieldFingerprint';

const fieldId = (character: string) => `fld${character.repeat(16)}`;
const identity = {
  id: FieldId.create(fieldId('a'))._unsafeUnwrap(),
  name: FieldName.create('Calculated')._unsafeUnwrap(),
};
const source = {
  foreignTableId: `tbl${'b'.repeat(16)}`,
  lookupFieldId: fieldId('c'),
};
const linkedSource = { ...source, linkFieldId: fieldId('d') };
const valuesField = createNumberField({
  id: FieldId.create(source.lookupFieldId)._unsafeUnwrap(),
  name: FieldName.create('Value')._unsafeUnwrap(),
})._unsafeUnwrap();
const resultType = {
  cellValueType: CellValueType.number(),
  isMultipleCellValue: CellValueMultiplicity.single(),
};
const formula = (
  expression: string,
  options?: Partial<Parameters<typeof FormulaField.create>[0]>
) =>
  FormulaField.create({
    ...identity,
    expression: FormulaExpression.create(expression)._unsafeUnwrap(),
    resultType,
    ...options,
  })._unsafeUnwrap();
const lookup = (options: Partial<LookupOptionsValue> = {}) =>
  LookupField.create({
    ...identity,
    innerField: valuesField,
    lookupOptions: LookupOptions.create({ ...linkedSource, ...options })._unsafeUnwrap(),
  })._unsafeUnwrap();
const conditionalLookup = (condition: FieldConditionDTO) =>
  createConditionalLookupField({
    ...identity,
    innerField: valuesField,
    conditionalLookupOptions: ConditionalLookupOptions.create({
      ...source,
      condition,
    })._unsafeUnwrap(),
  })._unsafeUnwrap();
const rollup = (expression: string, condition: FieldConditionDTO) =>
  createRollupField({
    ...identity,
    valuesField,
    expression: RollupExpression.create(expression)._unsafeUnwrap(),
    config: RollupFieldConfig.create({ ...linkedSource, ...condition })._unsafeUnwrap(),
  })._unsafeUnwrap();
const conditionalRollup = (expression: string, condition: FieldConditionDTO) =>
  createConditionalRollupField({
    ...identity,
    valuesField,
    expression: RollupExpression.create(expression)._unsafeUnwrap(),
    config: ConditionalRollupConfig.create({ ...source, condition })._unsafeUnwrap(),
  })._unsafeUnwrap();

const filter = (value: unknown): FieldConditionDTO['filter'] => ({
  conjunction: 'and',
  filterSet: [{ fieldId: source.lookupFieldId, operator: 'is', value }],
});
const sort = { fieldId: source.lookupFieldId, order: 'asc' } as const;

describe('computed field timing fingerprint', () => {
  it('keeps formula samples across presentation-only edits and separates changed calculations', () => {
    const original = formula('1 + 1');
    const renamed = formula('1 + 1', {
      name: FieldName.create('Renamed')._unsafeUnwrap(),
      formatting: NumberFormatting.default(),
    });
    renamed.setDescription('Updated description')._unsafeUnwrap();
    const fingerprint = computedFieldFingerprint(original);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(computedFieldFingerprint(renamed)).toBe(fingerprint);
    expect(computedFieldFingerprint(formula('2 + 2'))).not.toBe(fingerprint);
    const zoned = formula('1 + 1', { timeZone: TimeZone.create('Asia/Tokyo')._unsafeUnwrap() });
    expect(computedFieldFingerprint(zoned)).not.toBe(fingerprint);
  });

  it.each([
    ['lookup', lookup],
    ['conditional lookup', conditionalLookup],
    ['rollup', (condition: FieldConditionDTO) => rollup('array_join({values})', condition)],
    [
      'conditional rollup',
      (condition: FieldConditionDTO) => conditionalRollup('array_join({values})', condition),
    ],
  ] as const)('separates %s timings across filter, order and limit changes', (_type, create) => {
    const condition = { filter: filter(1), sort, limit: 2 };
    const fingerprint = computedFieldFingerprint(create(condition));
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const filtered = create({ ...condition, filter: filter(2) });
    const ordered = create({ ...condition, sort: { ...sort, order: 'desc' } });
    expect(computedFieldFingerprint(filtered)).not.toBe(fingerprint);
    expect(computedFieldFingerprint(ordered)).not.toBe(fingerprint);
    expect(computedFieldFingerprint(create({ ...condition, limit: 3 }))).not.toBe(fingerprint);
  });

  it('separates timings across a different lookup source, uniqueness or aggregation', () => {
    const fingerprint = computedFieldFingerprint(lookup());
    expect(computedFieldFingerprint(lookup({ lookupFieldId: fieldId('e') }))).not.toBe(fingerprint);
    expect(computedFieldFingerprint(lookup({ isUnique: true }))).not.toBe(fingerprint);
    expect(computedFieldFingerprint(rollup('sum({values})', {}))).not.toBe(
      computedFieldFingerprint(rollup('countall({values})', {}))
    );
  });

  it('preserves timings across equivalent field reference encodings', () => {
    const reference = fieldId('f');
    const fingerprint = computedFieldFingerprint(
      lookup({ filter: filter({ type: 'field', fieldId: reference }) })
    );
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(
      computedFieldFingerprint(
        lookup({
          filter: {
            conjunction: 'and',
            filterSet: [
              { fieldId: source.lookupFieldId, operator: 'is', value: reference, isSymbol: true },
            ],
          },
        })
      )
    ).toBe(fingerprint);
    expect(computedFieldFingerprint(lookup({ filter: filter(reference) }))).not.toBe(fingerprint);
  });

  it('omits fingerprints when a calculated result or predicate is unknown', () => {
    const errored = formula('1 + 1');
    errored.setHasError(FieldHasError.error());
    expect(computedFieldFingerprint(errored)).toBeUndefined();
    expect(computedFieldFingerprint(formula('1 + 1', { resultType: undefined }))).toBeUndefined();
    expect(computedFieldFingerprint(lookup({ filter: filter({ unknown: true }) }))).toBeUndefined();
  });
});
