import type { IV2NodeTestContainer } from '@teable/v2-container-node-test';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createFormulaTestContainer,
  createFormulaTestTable,
  type FormulaTestTable,
} from './testkit/FormulaSqlPgTestkit';

/** `N` in an expression stands for the number under test. */
type Case = { expression: string; n: number; expected: string | number | null };

const numericCases: ReadonlyArray<Case> = [
  { expression: 'SQRT(N)', n: 16, expected: 4 },
  { expression: 'SQRT(N)', n: 0, expected: 0 },
  { expression: 'SQRT(N)', n: -4, expected: null },
  { expression: 'LOG(N)', n: 0, expected: null },
  { expression: 'LOG(N)', n: -10, expected: null },
  { expression: 'LOG(N, 2)', n: 8, expected: 3 },
  { expression: 'LOG(N, 2)', n: 0, expected: null },
  { expression: 'LOG(N, 2)', n: -8, expected: null },
  { expression: 'LOG(8, N)', n: 0, expected: null },
  { expression: 'LOG(8, N)', n: 1, expected: null },
  { expression: 'LOG(8, N)', n: -2, expected: null },
  { expression: 'POWER(N, 0.5)', n: 4, expected: 2 },
  { expression: 'POWER(N, 0.5)', n: -4, expected: null },
  { expression: 'POWER(N, -1)', n: 0, expected: null },
  { expression: 'POWER(N, 0)', n: 0, expected: 1 },
  { expression: 'POWER(-2, N)', n: 3, expected: -8 },
  { expression: 'POWER(10, N)', n: 308, expected: 1e308 },
  { expression: 'POWER(10, N)', n: 309, expected: null },
  { expression: 'POWER(10, N)', n: 400, expected: null },
  { expression: 'POWER(-10, N)', n: 307, expected: -1e307 },
  { expression: 'POWER(-10, N)', n: 401, expected: null },
  { expression: 'POWER(10, N)', n: -308, expected: 1e-308 },
  { expression: 'POWER(10, N)', n: -324, expected: 0 },
  { expression: 'POWER(10, N)', n: -400, expected: 0 },
  { expression: 'POWER(2, N)', n: 1023, expected: 2 ** 1023 },
  { expression: 'POWER(2, N)', n: 1024, expected: null },
  { expression: 'POWER(2, N)', n: -1074, expected: Number.MIN_VALUE },
  { expression: 'POWER(2, N)', n: -1075, expected: 0 },
  { expression: 'POWER(1.5, N)', n: 1750, expected: 1.5 ** 1750 },
  { expression: 'POWER(1.5, N)', n: 1751, expected: null },
  { expression: 'POWER(2, N) / POWER(2, 1022)', n: 1023, expected: 2 },
  { expression: 'EXP(N)', n: 0, expected: 1 },
  { expression: 'EXP(N)', n: 709.782712893384, expected: Math.exp(709.782712893384) },
  { expression: 'EXP(N)', n: 709.7827128933841, expected: null },
  { expression: 'EXP(N)', n: 1000, expected: null },
  { expression: 'EXP(N)', n: -745.1332191019411, expected: Number.MIN_VALUE },
  { expression: 'EXP(N)', n: -745.1332191019412, expected: 0 },
  { expression: 'EXP(N)', n: -1000, expected: 0 },
  { expression: 'EXP(N) / EXP(709)', n: 709.5, expected: Math.exp(0.5) },
  { expression: 'EXP(N) / EXP(-708)', n: -709, expected: Math.exp(-1) },
  { expression: 'ROUND(1.25, N)', n: 1, expected: 1.3 },
  { expression: 'ROUND(1.25, N)', n: 10_000_000_000, expected: 1.25 },
  { expression: 'ROUND(1.25, N)', n: -10_000_000_000, expected: 0 },
];

const textCases: ReadonlyArray<Case> = [
  { expression: 'LEFT("banana", N)', n: 2, expected: 'ba' },
  { expression: 'LEFT("banana", N)', n: 10_000_000_000, expected: 'banana' },
  { expression: 'RIGHT("banana", N)', n: 2, expected: 'na' },
  { expression: 'RIGHT("banana", N)', n: 10_000_000_000, expected: 'banana' },
  { expression: 'MID("banana", 2, N)', n: 3, expected: 'ana' },
  { expression: 'MID("banana", 2, N)', n: -1, expected: '' },
  { expression: 'MID("banana", 2, N)', n: 10_000_000_000, expected: 'anana' },
  { expression: 'MID("banana", N, 3)', n: 0, expected: 'ba' },
  { expression: 'MID("banana", N, 3)', n: 10_000_000_000, expected: '' },
  { expression: 'MID("banana", N, 3)', n: -10_000_000_000, expected: '' },
  { expression: 'REPLACE("banana", N, 1, "x")', n: 1, expected: 'xanana' },
  { expression: 'REPLACE("banana", N, 1, "x")', n: 0, expected: 'xbanana' },
  { expression: 'REPLACE("banana", N, 3, "x")', n: 0, expected: 'xnana' },
  { expression: 'REPLACE("banana", N, 1, "x")', n: -1, expected: 'xbanana' },
  { expression: 'REPLACE("banana", N, 1, "x")', n: 10_000_000_000, expected: 'bananax' },
  { expression: 'REPLACE("banana", N, 1, "x")', n: -10_000_000_000, expected: 'xbanana' },
  { expression: 'REPLACE("banana", 2, N, "x")', n: 10_000_000_000, expected: 'bx' },
  { expression: 'FIND("a", "banana", N)', n: 3, expected: '4' },
  { expression: 'FIND("a", "banana", N)', n: 10_000_000_000, expected: '0' },
  { expression: 'FIND("a", "banana", N)', n: -10_000_000_000, expected: '2' },
  { expression: 'SEARCH("A", "banana", N)', n: 3, expected: '4' },
  { expression: 'SEARCH("A", "banana", N)', n: 10_000_000_000, expected: null },
  { expression: 'REPT("ab", N)', n: 2, expected: 'abab' },
  { expression: 'REPT("ab", N)', n: -10_000_000_000, expected: '' },
];

describe('numeric arguments PostgreSQL would reject', () => {
  let container: IV2NodeTestContainer;
  let testTable: FormulaTestTable;

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    testTable = await createFormulaTestTable(container, [], {
      profile: 'minimal',
      fieldTypes: ['singleLineText', 'number'],
    });
  });

  afterAll(async () => {
    await container?.dispose();
  });

  const render = (expression: string): string =>
    testTable.translator
      .renderSql(testTable.translator.translateExpression(expression)._unsafeUnwrap())
      ._unsafeUnwrap();

  const evaluate = async (expression: string): Promise<string | null> => {
    const tableName = testTable.table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    const result = await sql<{ value: string | null }>`
      SELECT (${sql.raw(render(expression))})::text AS value
      FROM ${sql.table(tableName)} AS ${sql.ref(testTable.tableAlias)}
      LIMIT 1
    `.execute(testTable.db);
    return result.rows[0]?.value ?? null;
  };

  const setNumber = async (value: number | null): Promise<void> => {
    const numberField = testTable.fieldsByType.number;
    if (!numberField) throw new Error('Missing Number field');
    const column = numberField.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap();
    const tableName = testTable.table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap();
    await sql`UPDATE ${sql.table(tableName)} SET ${sql.ref(column)} = ${value}`.execute(
      testTable.db
    );
  };

  /** Once with a literal, which PostgreSQL folds while planning, and once with a stored value. */
  const evaluateBoth = async (expression: string, n: number) => {
    await setNumber(n);
    return {
      literal: await evaluate(expression.replace(/\bN\b/, String(n))),
      stored: await evaluate(expression.replace(/\bN\b/, '{Number}')),
    };
  };

  it.each(numericCases)('$expression with N = $n is $expected', async (testCase) => {
    const { literal, stored } = await evaluateBoth(testCase.expression, testCase.n);
    for (const value of [literal, stored]) {
      if (testCase.expected === null) {
        expect(value).toBeNull();
      } else if (testCase.expected === 0) {
        expect(value).toBe('0');
      } else {
        expect(Number(value) / Number(testCase.expected)).toBeCloseTo(1, 10);
      }
    }
  });

  it.each(textCases)('$expression with N = $n is $expected', async (testCase) => {
    await expect(evaluateBoth(testCase.expression, testCase.n)).resolves.toEqual({
      literal: testCase.expected,
      stored: testCase.expected,
    });
  });

  it.each([
    'SQRT({Number})',
    'LOG({Number}, 2)',
    'POWER({Number}, 2)',
    'EXP({Number})',
    'LEFT("banana", {Number})',
    'RIGHT("banana", {Number})',
    'MID("banana", 1, {Number})',
    'REPLACE("banana", {Number}, 1, "x")',
    'REPT("ab", {Number})',
  ])('%s stays empty for an empty number', async (expression) => {
    await setNumber(null);
    await expect(evaluate(expression)).resolves.toBeNull();
  });

  // Computed updates and queries report 54000 as a resource limit and do not retry it.
  it('reports a REPT result that is too long as a resource limit for any count', async () => {
    await setNumber(10_000_000_000);
    await expect(evaluate('REPT("ab", {Number})')).rejects.toMatchObject({ code: '54000' });
  });

  // FormulaIndexability allows these in an expression index. An index only matches the
  // same expression, and cannot contain the subquery that longer SQL is moved into.
  it.each([
    ['LEFT({SingleLineText}, 3)', 'LEFT("t"."SingleLineText", (3)::double precision::integer)'],
    ['RIGHT({SingleLineText}, 3)', 'RIGHT("t"."SingleLineText", (3)::double precision::integer)'],
    [
      'MID({SingleLineText}, 2, 3)',
      'SUBSTRING("t"."SingleLineText" FROM (2)::double precision::integer FOR (3)::double precision::integer)',
    ],
  ])('%s keeps the plain cast for literals in range', (expression, expected) => {
    expect(render(expression)).toBe(expected);
  });

  it.each([
    'LEFT({SingleLineText}, {Number})',
    'RIGHT({SingleLineText}, {Number})',
    'MID({SingleLineText}, 2, {Number})',
  ])('%s has no subquery', (expression) => {
    expect(render(expression)).not.toMatch(/\bSELECT\b/i);
  });
});
