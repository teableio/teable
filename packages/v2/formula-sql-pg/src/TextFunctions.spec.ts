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

type TextFunctionCase = {
  id: string;
  buildExpression: (fieldName: string) => string;
};

const textFunctionCases: ReadonlyArray<TextFunctionCase> = [
  { id: 'Concatenate', buildExpression: (fieldName) => `CONCATENATE({${fieldName}}, "-x")` },
  { id: 'Find', buildExpression: (fieldName) => `FIND("1", {${fieldName}}, 1)` },
  { id: 'Search', buildExpression: (fieldName) => `SEARCH("1", {${fieldName}}, 1)` },
  { id: 'Mid', buildExpression: (fieldName) => `MID({${fieldName}}, 1, 2)` },
  { id: 'Left', buildExpression: (fieldName) => `LEFT({${fieldName}}, 1)` },
  { id: 'Right', buildExpression: (fieldName) => `RIGHT({${fieldName}}, 1)` },
  { id: 'Replace', buildExpression: (fieldName) => `REPLACE({${fieldName}}, 1, 1, "x")` },
  {
    id: 'RegExpReplace',
    buildExpression: (fieldName) => `REGEXP_REPLACE({${fieldName}}, "1", "x")`,
  },
  { id: 'Substitute', buildExpression: (fieldName) => `SUBSTITUTE({${fieldName}}, "1", "x")` },
  { id: 'TextBefore', buildExpression: (fieldName) => `TEXTBEFORE({${fieldName}}, "1")` },
  { id: 'TextSplit', buildExpression: (fieldName) => `TEXTSPLIT({${fieldName}}, "1")` },
  { id: 'Lower', buildExpression: (fieldName) => `LOWER({${fieldName}})` },
  { id: 'Upper', buildExpression: (fieldName) => `UPPER({${fieldName}})` },
  { id: 'Rept', buildExpression: (fieldName) => `REPT({${fieldName}}, 2)` },
  { id: 'Trim', buildExpression: (fieldName) => `TRIM({${fieldName}})` },
  { id: 'Len', buildExpression: (fieldName) => `LEN({${fieldName}})` },
  { id: 'T', buildExpression: (fieldName) => `T({${fieldName}})` },
  {
    id: 'EncodeUrlComponent',
    buildExpression: (fieldName) => `ENCODE_URL_COMPONENT({${fieldName}})`,
  },
];

const buildFormulaName = (funcId: string, fieldName: string): string => `${funcId}_${fieldName}`;

describe('text functions', () => {
  const fieldCases = createFieldTypeCases();
  const matrix = textFunctionCases.flatMap((fn) =>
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
      ...textFunctionCases.flatMap((fn) =>
        fieldCases.map((fieldCase) => ({
          name: buildFormulaName(fn.id, fieldCase.fieldName),
          expression: fn.buildExpression(fieldCase.fieldName),
        }))
      ),
      // Optional parameter tests
      { name: 'FindNoStart', expression: 'FIND("1", {SingleLineText})' },
      { name: 'SearchNoStart', expression: 'SEARCH("1", {SingleLineText})' },
      // Formula help parity tests
      { name: 'FindNotFoundStart', expression: 'FIND("a", "abc", 2)' },
      { name: 'FindClampStart', expression: 'FIND("b", "abc", -2)' },
      { name: 'SearchNotFound', expression: 'SEARCH("z", "abc")' },
      { name: 'SearchNotFoundStart', expression: 'SEARCH("a", "abc", 2)' },
      { name: 'SearchClampStart', expression: 'SEARCH("B", "abc", 0)' },
    ];
    testTable = await createFormulaTestTable(container, formulaFields);
  });

  afterAll(async () => {
    await container.dispose();
  });

  const findResults: Record<string, string | null> = {
    attachment: '1',
    autoNumber: '1',
    button: null,
    checkbox: '0',
    conditionalLookup: null,
    conditionalRollup: null,
    createdBy: '0',
    date: '0',
    formula: '1',
    lastModifiedBy: '0',
    link: '1',
    longText: '1',
    lookup: null,
    multipleSelect: '1',
    number: '1',
    rating: '0',
    rollup: null,
    singleLineText: '1',
    singleSelect: '1',
    user: null,
  };

  const searchResults: Record<string, string | null> = {
    attachment: '1',
    autoNumber: '1',
    button: null,
    checkbox: null,
    conditionalLookup: null,
    conditionalRollup: null,
    createdBy: null,
    date: null,
    formula: '1',
    lastModifiedBy: null,
    link: '1',
    longText: '1',
    lookup: null,
    multipleSelect: '1',
    number: '1',
    rating: null,
    rollup: null,
    singleLineText: '1',
    singleSelect: '1',
    user: null,
  };

  const tResults: Record<string, string | null> = {
    attachment: '10, 20',
    autoNumber: null,
    button: null,
    checkbox: null,
    conditionalLookup: null,
    conditionalRollup: null,
    createdBy: 'System',
    createdTime: null,
    date: null,
    formula: null,
    lastModifiedBy: 'System',
    lastModifiedTime: null,
    link: '10',
    longText: '10',
    lookup: null,
    multipleSelect: '10, 20',
    number: null,
    rating: null,
    rollup: null,
    singleLineText: '10',
    singleSelect: '10',
    user: null,
  };

  it.each(matrix)('$funcId with $fieldCase.type', async ({ funcId, fieldCase, formulaName }) => {
    const context = await buildFormulaSnapshotContext(testTable, formulaName);
    if (funcId === 'Find') {
      if (fieldCase.type === 'createdTime' || fieldCase.type === 'lastModifiedTime') {
        expect(context.result).toMatch(/^0+$/);
        return;
      }
      expect(context.result).toBe(findResults[fieldCase.type]);
      return;
    }
    if (funcId === 'Search') {
      if (fieldCase.type === 'createdTime' || fieldCase.type === 'lastModifiedTime') {
        expect(context.result === null || /^0+$/.test(context.result)).toBe(true);
        return;
      }
      expect(context.result).toBe(searchResults[fieldCase.type]);
      return;
    }
    if (funcId === 'T') {
      expect(context.result).toBe(tResults[fieldCase.type]);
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
    { id: 'FindNoStart', formulaName: 'FindNoStart' },
    { id: 'SearchNoStart', formulaName: 'SearchNoStart' },
  ])('$id uses optional parameter', async ({ id, formulaName }) => {
    const context = await buildFormulaSnapshotContext(testTable, formulaName);
    if (id === 'SearchNoStart') {
      expect(context.result).toBe('1');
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

  it.each([
    { id: 'FindNotFoundStart', expected: '0' },
    { id: 'FindClampStart', expected: '2' },
    { id: 'SearchNotFound', expected: null },
    { id: 'SearchNotFoundStart', expected: null },
    { id: 'SearchClampStart', expected: '2' },
  ])('$id aligns text search parity semantics', async ({ id, expected }) => {
    const context = await buildFormulaSnapshotContext(testTable, id);
    expect(context.result).toBe(expected);
  });
});
