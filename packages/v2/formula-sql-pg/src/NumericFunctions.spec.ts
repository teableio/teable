import type { IV2NodeTestContainer } from '@teable/v2-container-node-test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildFormulaSnapshotContext,
  createFieldTypeCases,
  createFormulaTestContainer,
  createFormulaTestTable,
  type FormulaFieldDefinition,
  type FormulaTestTable,
} from './testkit/FormulaSqlPgTestkit';

type NumericFunctionCase = {
  id: string;
  buildExpression: (fieldName: string) => string;
};

const numericFunctionCases: ReadonlyArray<NumericFunctionCase> = [
  { id: 'Sum', buildExpression: (fieldName) => `SUM({${fieldName}}, 2)` },
  { id: 'Average', buildExpression: (fieldName) => `AVERAGE({${fieldName}}, 2)` },
  { id: 'Max', buildExpression: (fieldName) => `MAX({${fieldName}}, 2)` },
  { id: 'Min', buildExpression: (fieldName) => `MIN({${fieldName}}, 2)` },
  { id: 'Round', buildExpression: (fieldName) => `ROUND({${fieldName}}, 1)` },
  { id: 'RoundUp', buildExpression: (fieldName) => `ROUNDUP({${fieldName}}, 1)` },
  { id: 'RoundDown', buildExpression: (fieldName) => `ROUNDDOWN({${fieldName}}, 1)` },
  { id: 'Ceiling', buildExpression: (fieldName) => `CEILING({${fieldName}})` },
  { id: 'Floor', buildExpression: (fieldName) => `FLOOR({${fieldName}})` },
  { id: 'Even', buildExpression: (fieldName) => `EVEN({${fieldName}})` },
  { id: 'Odd', buildExpression: (fieldName) => `ODD({${fieldName}})` },
  { id: 'Int', buildExpression: (fieldName) => `INT({${fieldName}})` },
  { id: 'Abs', buildExpression: (fieldName) => `ABS({${fieldName}})` },
  { id: 'Sqrt', buildExpression: (fieldName) => `SQRT({${fieldName}})` },
  { id: 'Power', buildExpression: (fieldName) => `POWER({${fieldName}}, 2)` },
  { id: 'Exp', buildExpression: (fieldName) => `EXP({${fieldName}})` },
  { id: 'Log', buildExpression: (fieldName) => `LOG({${fieldName}}, 10)` },
  { id: 'Mod', buildExpression: (fieldName) => `MOD({${fieldName}}, 2)` },
  { id: 'Value', buildExpression: (fieldName) => `VALUE({${fieldName}})` },
];

const buildFormulaName = (funcId: string, fieldName: string): string => `${funcId}_${fieldName}`;

const emptyPlacesCases = ['ROUND', 'ROUNDUP', 'ROUNDDOWN', 'CEILING', 'FLOOR'].flatMap((func) => [
  {
    name: `${func}EmptyPlaces`,
    expression: `${func}(2.49, BLANK())`,
    expected: func === 'ROUNDUP' || func === 'CEILING' ? '3' : '2',
  },
  {
    name: `${func}DynamicEmptyPlaces`,
    expression: `${func}(2.49, IF({Number}, BLANK(), 1))`,
    expected: func === 'ROUNDUP' || func === 'CEILING' ? '3' : '2',
  },
  { name: `${func}EmptyValue`, expression: `${func}(BLANK(), BLANK())`, expected: null },
  {
    name: `${func}DynamicEmptyValue`,
    expression: `${func}(IF({Number}, BLANK(), 2.49), 0)`,
    expected: null,
  },
  {
    name: `${func}ArrayEmptyPlaces`,
    expression: `${func}({MultipleSelect}, BLANK())`,
    expected: '[10, 20]',
  },
]);

describe('numeric functions', () => {
  const fieldCases = createFieldTypeCases();
  const matrix = numericFunctionCases.flatMap((fn) =>
    fieldCases.map((fieldCase) => ({
      funcId: fn.id,
      fieldCase,
      formulaName: buildFormulaName(fn.id, fieldCase.fieldName),
    }))
  );
  let container: IV2NodeTestContainer;
  let testTable: FormulaTestTable;

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    const formulaFields: FormulaFieldDefinition[] = [
      ...numericFunctionCases.flatMap((fn) =>
        fieldCases.map((fieldCase) => ({
          name: buildFormulaName(fn.id, fieldCase.fieldName),
          expression: fn.buildExpression(fieldCase.fieldName),
        }))
      ),
      { name: 'ValueComma', expression: 'VALUE("1,000")' },
      { name: 'ValueBad', expression: 'VALUE("not-a-number")' },
      { name: 'DivZero', expression: '1/0' },
      // Optional parameter tests
      { name: 'RoundNoPrecision', expression: 'ROUND({Number})' },
      { name: 'RoundUpNoPrecision', expression: 'ROUNDUP({Number})' },
      { name: 'RoundDownNoPrecision', expression: 'ROUNDDOWN({Number})' },
      { name: 'LogNoBase', expression: 'LOG({Number})' },
      // Array input tests
      { name: 'SumWithArray', expression: 'SUM({MultipleSelect})' },
      { name: 'AverageWithArray', expression: 'AVERAGE({MultipleSelect})' },
      { name: 'MaxWithArray', expression: 'MAX({MultipleSelect})' },
      { name: 'MinWithArray', expression: 'MIN({MultipleSelect})' },
      { name: 'SumArrayAndScalar', expression: 'SUM({MultipleSelect}, 5)' },
      // Formula help parity tests
      { name: 'CeilingPlaces', expression: 'CEILING(1.23, 1)' },
      { name: 'CeilingNegPlaces', expression: 'CEILING(-1.23, 1)' },
      { name: 'FloorPlaces', expression: 'FLOOR(1.29, 1)' },
      { name: 'FloorNegPlaces', expression: 'FLOOR(-1.23, 1)' },
      { name: 'EvenNegative', expression: 'EVEN(-3.1)' },
      { name: 'OddPositiveFraction', expression: 'ODD(1.2)' },
      { name: 'OddHalf', expression: 'ODD(1.5)' },
      { name: 'OddNegativeFraction', expression: 'ODD(-1.2)' },
      { name: 'OddEvenInteger', expression: 'ODD(2)' },
      { name: 'OddSmallPositive', expression: 'ODD(0.1)' },
      { name: 'OddPositiveOdd', expression: 'ODD(3)' },
      { name: 'OddNegativeOdd', expression: 'ODD(-3)' },
      { name: 'OddZero', expression: 'ODD(0)' },
      { name: 'RoundUpNegative', expression: 'ROUNDUP(-1.23, 1)' },
      { name: 'RoundDownNegative', expression: 'ROUNDDOWN(-1.29, 1)' },
      { name: 'ValueCurrency', expression: 'VALUE("$1,000,000")' },
      { name: 'ValueCurrencyUnit', expression: 'VALUE("20分钟")' },
      ...emptyPlacesCases,
    ];
    testTable = await createFormulaTestTable(container, formulaFields);
  });

  afterAll(async () => {
    await container.dispose();
  });

  const numericResultsByFunc = {
    Round: {
      attachment: '[10.0, 20.0]',
      autoNumber: '1.0',
      button: '#ERROR:TYPE:cannot_cast_to_number',
      checkbox: '1.0',
      conditionalLookup: null,
      conditionalRollup: null,
      createdBy: '#ERROR:TYPE:cannot_cast_to_number',
      createdTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_round',
      date: '#ERROR:TYPE:cannot_cast_datetime_to_number_round',
      formula: '10.0',
      lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_number',
      lastModifiedTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_round',
      link: '#ERROR:TYPE:cannot_cast_to_number',
      longText: '10.0',
      lookup: null,
      multipleSelect: '[10.0, 20.0]',
      number: '10.0',
      rating: '4.0',
      rollup: null,
      singleLineText: '10.0',
      singleSelect: '10.0',
      user: null,
    },
    Even: {
      attachment: '10',
      autoNumber: '2',
      button: '#ERROR:TYPE:cannot_cast_to_number',
      checkbox: '2',
      conditionalLookup: null,
      conditionalRollup: null,
      createdBy: '#ERROR:TYPE:cannot_cast_to_number',
      createdTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_even',
      date: '#ERROR:TYPE:cannot_cast_datetime_to_number_even',
      formula: '10',
      lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_number',
      lastModifiedTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_even',
      link: '#ERROR:TYPE:cannot_cast_to_number',
      longText: '10',
      lookup: null,
      multipleSelect: '10',
      number: '10',
      rating: '4',
      rollup: null,
      singleLineText: '10',
      singleSelect: '10',
      user: null,
    },
    RoundUp: {
      attachment: '[10, 20]',
      autoNumber: '1',
      button: '#ERROR:TYPE:cannot_cast_to_number',
      checkbox: '1',
      conditionalLookup: null,
      conditionalRollup: null,
      createdBy: '#ERROR:TYPE:cannot_cast_to_number',
      createdTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_roundup',
      date: '#ERROR:TYPE:cannot_cast_datetime_to_number_roundup',
      formula: '10',
      lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_number',
      lastModifiedTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_roundup',
      link: '#ERROR:TYPE:cannot_cast_to_number',
      longText: '10',
      lookup: null,
      multipleSelect: '[10, 20]',
      number: '10',
      rating: '4',
      rollup: null,
      singleLineText: '10',
      singleSelect: '10',
      user: null,
    },
    RoundDown: {
      attachment: '[10, 20]',
      autoNumber: '1',
      button: '#ERROR:TYPE:cannot_cast_to_number',
      checkbox: '1',
      conditionalLookup: null,
      conditionalRollup: null,
      createdBy: '#ERROR:TYPE:cannot_cast_to_number',
      createdTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_rounddown',
      date: '#ERROR:TYPE:cannot_cast_datetime_to_number_rounddown',
      formula: '10',
      lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_number',
      lastModifiedTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_rounddown',
      link: '#ERROR:TYPE:cannot_cast_to_number',
      longText: '10',
      lookup: null,
      multipleSelect: '[10, 20]',
      number: '10',
      rating: '4',
      rollup: null,
      singleLineText: '10',
      singleSelect: '10',
      user: null,
    },
    Value: {
      attachment: '[10, 20]',
      autoNumber: '1',
      button: '#ERROR:TYPE:cannot_cast_to_number',
      checkbox: '1',
      conditionalLookup: null,
      conditionalRollup: null,
      createdBy: '#ERROR:TYPE:cannot_cast_to_number',
      createdTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_value',
      date: '#ERROR:TYPE:cannot_cast_datetime_to_number_value',
      formula: '10',
      lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_number',
      lastModifiedTime: '#ERROR:TYPE:cannot_cast_datetime_to_number_value',
      link: '#ERROR:TYPE:cannot_cast_to_number',
      longText: '10',
      lookup: null,
      multipleSelect: '[10, 20]',
      number: '10',
      rating: '4',
      rollup: null,
      singleLineText: '10',
      singleSelect: '10',
      user: null,
    },
  } as const;

  const constantResultOverrides: Record<string, string | null> = {
    ValueComma: '1000',
    ValueBad: '#ERROR:TYPE:cannot_cast_to_number',
    RoundUpNoPrecision: '10',
    RoundDownNoPrecision: '10',
    LogNoBase: '1',
  };

  it.each(matrix)('$funcId with $fieldCase.type', async ({ funcId, fieldCase, formulaName }) => {
    const context = await buildFormulaSnapshotContext(testTable, formulaName);
    if (funcId in numericResultsByFunc) {
      const expected =
        numericResultsByFunc[funcId as keyof typeof numericResultsByFunc][fieldCase.type];
      expect(context.result).toBe(expected);
      return;
    }
    expect({
      funcId,
      fieldType: fieldCase.type,
      formula: context.formula,
      sql: context.sql,
      inputs: context.inputs,
      result: context.result,
    }).toMatchSnapshot();
  });

  it.each([
    { id: 'ValueComma', formulaName: 'ValueComma' },
    { id: 'ValueBad', formulaName: 'ValueBad' },
    { id: 'DivZero', formulaName: 'DivZero' },
    { id: 'RoundNoPrecision', formulaName: 'RoundNoPrecision' },
    { id: 'RoundUpNoPrecision', formulaName: 'RoundUpNoPrecision' },
    { id: 'RoundDownNoPrecision', formulaName: 'RoundDownNoPrecision' },
    { id: 'LogNoBase', formulaName: 'LogNoBase' },
    { id: 'SumWithArray', formulaName: 'SumWithArray' },
    { id: 'AverageWithArray', formulaName: 'AverageWithArray' },
    { id: 'MaxWithArray', formulaName: 'MaxWithArray' },
    { id: 'MinWithArray', formulaName: 'MinWithArray' },
    { id: 'SumArrayAndScalar', formulaName: 'SumArrayAndScalar' },
  ])('$id uses constant input', async ({ id, formulaName }) => {
    const context = await buildFormulaSnapshotContext(testTable, formulaName);
    if (id in constantResultOverrides) {
      expect(context.result).toBe(constantResultOverrides[id]);
      return;
    }
    expect({
      funcId: id,
      formula: context.formula,
      sql: context.sql,
      inputs: context.inputs,
      result: context.result,
    }).toMatchSnapshot();
  });

  it.each(emptyPlacesCases)(
    '$name defaults empty places to zero and preserves empty values',
    async ({ name, expected }) => {
      const context = await buildFormulaSnapshotContext(testTable, name);
      expect(context.result).toBe(expected);
    }
  );

  it.each([
    { id: 'CeilingPlaces', expected: '1.3' },
    { id: 'CeilingNegPlaces', expected: '-1.2' },
    { id: 'FloorPlaces', expected: '1.2' },
    { id: 'FloorNegPlaces', expected: '-1.3' },
    { id: 'EvenNegative', expected: '-4' },
    { id: 'OddPositiveFraction', expected: '3' },
    { id: 'OddHalf', expected: '3' },
    { id: 'OddNegativeFraction', expected: '-3' },
    { id: 'OddEvenInteger', expected: '3' },
    { id: 'OddSmallPositive', expected: '1' },
    { id: 'OddPositiveOdd', expected: '3' },
    { id: 'OddNegativeOdd', expected: '-3' },
    { id: 'OddZero', expected: '1' },
    { id: 'RoundUpNegative', expected: '-1.3' },
    { id: 'RoundDownNegative', expected: '-1.2' },
    { id: 'ValueCurrency', expected: '1000000' },
    { id: 'ValueCurrencyUnit', expected: '20' },
  ])('$id aligns numeric help parity semantics', async ({ id, expected }) => {
    const context = await buildFormulaSnapshotContext(testTable, id);
    expect(context.result).toBe(expected);
  });
});
