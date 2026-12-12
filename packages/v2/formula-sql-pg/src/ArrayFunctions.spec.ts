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

type ArrayFunctionCase = {
  id: string;
  buildExpression: (fieldName: string) => string;
};

const arrayFunctionCases: ReadonlyArray<ArrayFunctionCase> = [
  { id: 'ArrayJoin', buildExpression: (fieldName) => `ARRAYJOIN({${fieldName}}, "|")` },
  {
    id: 'ArrayUnique',
    buildExpression: (fieldName) => `ARRAYUNIQUE({${fieldName}}, {${fieldName}})`,
  },
  {
    id: 'ArrayFlatten',
    buildExpression: (fieldName) => `ARRAYFLATTEN({${fieldName}}, {${fieldName}})`,
  },
  {
    id: 'ArrayCompact',
    buildExpression: (fieldName) => `ARRAYCOMPACT({${fieldName}}, {${fieldName}})`,
  },
  { id: 'Count', buildExpression: (fieldName) => `COUNT({${fieldName}})` },
  { id: 'CountA', buildExpression: (fieldName) => `COUNTA({${fieldName}})` },
  { id: 'CountAll', buildExpression: (fieldName) => `COUNTALL({${fieldName}})` },
];

const buildFormulaName = (funcId: string, fieldName: string): string => `${funcId}_${fieldName}`;

describe('array functions', () => {
  const fieldCases = createFieldTypeCases();
  const matrix = arrayFunctionCases.flatMap((fn) =>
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
      ...arrayFunctionCases.flatMap((fn) =>
        fieldCases.map((fieldCase) => ({
          name: buildFormulaName(fn.id, fieldCase.fieldName),
          expression: fn.buildExpression(fieldCase.fieldName),
        }))
      ),
      // Optional parameter tests
      { name: 'ArrayJoinNoSeparator', expression: 'ARRAYJOIN({MultipleSelect})' },
      // Formula help parity tests
      { name: 'CountMixedArgs', expression: 'COUNT(100, 200, 300, "", "Teable", TRUE)' },
      { name: 'CountAMixedArgs', expression: 'COUNTA(100, 200, 300, "", "Teable", TRUE)' },
      { name: 'CountAllMultiArgs', expression: 'COUNTALL(100, 200, "", "Teable", TRUE)' },
    ];
    testTable = await createFormulaTestTable(container, formulaFields);
  });

  afterAll(async () => {
    await container.dispose();
  });

  const countResults: Record<string, string | null> = {
    attachment: '0',
    autoNumber: '1',
    button: '0',
    checkbox: '0',
    conditionalLookup: '0',
    conditionalRollup: '0',
    createdBy: '0',
    createdTime: '0',
    date: '0',
    formula: '1',
    lastModifiedBy: '0',
    lastModifiedTime: '0',
    link: '0',
    longText: '0',
    lookup: '0',
    multipleSelect: '0',
    number: '1',
    rating: '1',
    rollup: '0',
    singleLineText: '0',
    singleSelect: '0',
    user: '0',
  };

  const countAResults: Record<string, string | null> = {
    attachment: '2',
    autoNumber: '1',
    button: '0',
    checkbox: '0',
    conditionalLookup: '0',
    conditionalRollup: '0',
    createdBy: '1',
    createdTime: '0',
    date: '1',
    formula: '1',
    lastModifiedBy: '1',
    lastModifiedTime: '0',
    link: '1',
    longText: '1',
    lookup: '0',
    multipleSelect: '2',
    number: '1',
    rating: '1',
    rollup: '0',
    singleLineText: '1',
    singleSelect: '1',
    user: '0',
  };

  it.each(matrix)('$funcId with $fieldCase.type', async ({ funcId, fieldCase, formulaName }) => {
    const context = await buildFormulaSnapshotContext(testTable, formulaName);
    if (funcId === 'Count') {
      expect(context.result).toBe(countResults[fieldCase.type]);
      return;
    }
    if (funcId === 'CountA') {
      expect(context.result).toBe(countAResults[fieldCase.type]);
      return;
    }
    const snapshot = {
      funcId,
      fieldType: fieldCase.type,
      formula: context.formula,
      sql: context.sql,
      inputs: context.inputs,
      result: context.result,
    };
    if (
      ['ArrayUnique', 'ArrayFlatten', 'ArrayCompact'].includes(funcId) &&
      (fieldCase.type === 'createdBy' || fieldCase.type === 'lastModifiedBy')
    ) {
      const entries = (JSON.parse(context.result ?? '[]') as string[]).map(
        (value) => JSON.parse(value) as { id: string }
      );
      expect(entries.map(({ id }) => id)).toEqual(
        funcId === 'ArrayUnique' ? ['system'] : ['system', 'system']
      );
      return;
    }
    expect(snapshot).toMatchSnapshot();
  });

  it('ArrayJoinNoSeparator uses default separator', async () => {
    const context = await buildFormulaSnapshotContext(testTable, 'ArrayJoinNoSeparator');
    expect({
      funcId: 'ArrayJoinNoSeparator',
      formula: context.formula,
      sql: context.sql,
      inputs: context.inputs,
      result: context.result,
    }).toMatchSnapshot();
  });

  it.each([
    { id: 'CountMixedArgs', expected: '3' },
    { id: 'CountAMixedArgs', expected: '4' },
    { id: 'CountAllMultiArgs', expected: '5' },
  ])('$id aligns count semantics across mixed args', async ({ id, expected }) => {
    const context = await buildFormulaSnapshotContext(testTable, id);
    expect(context.result).toBe(expected);
  });
});
