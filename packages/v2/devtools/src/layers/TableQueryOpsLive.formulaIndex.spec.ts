import {
  BaseId,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  FormulaExpression,
  Table,
  TableId,
  TableName,
  ViewId,
  ViewName,
} from '@teable/v2-core';
import {
  formulaSqlPgTokens,
  Pg16TypeValidationStrategy,
  PgLegacyTypeValidationStrategy,
} from '@teable/v2-formula-sql-pg';
import { describe, expect, it } from 'vitest';

import type { TableQueryOpsRecommendedIndexSummary } from '../services/TableQueryOps';
import {
  buildFormulaExpressionIndexSql,
  isIndexSafeExpressionSql,
  resolveFormulaTypeValidationStrategy,
} from './TableQueryOpsLive';

const baseId = 'bseRawBase000000001';
const rawFieldId = 'fldRawText000000001';
const formulas = {
  lower: { fieldId: 'fldLowerRaw00000001', expression: `LOWER({${rawFieldId}})` },
  twice: {
    fieldId: 'fldTwiceRaw00000001',
    expression: `IF({${rawFieldId}}="a", LOWER({${rawFieldId}}), "b")`,
  },
  converted: {
    fieldId: 'fldConverted0000001',
    expression: `LOWER(IF({${rawFieldId}}>5,"YES","NO"))`,
  },
} as const;

const rawTable = () => {
  const builder = Table.builder()
    .withId(TableId.create('tblRawTable00000001')._unsafeUnwrap())
    .withBaseId(BaseId.create(baseId)._unsafeUnwrap())
    .withName(TableName.create('Raw')._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate(`${baseId}.raw_table`)._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(FieldId.create(rawFieldId)._unsafeUnwrap())
    .withName(FieldName.create('Raw')._unsafeUnwrap())
    .primary()
    .done();
  const columns = new Map<string, string>([[rawFieldId, 'raw']]);
  for (const [key, { fieldId, expression }] of Object.entries(formulas)) {
    builder
      .field()
      .formula()
      .withId(FieldId.create(fieldId)._unsafeUnwrap())
      .withName(FieldName.create(key)._unsafeUnwrap())
      .withExpression(FormulaExpression.create(expression)._unsafeUnwrap())
      .done();
    columns.set(fieldId, `${key}_value`);
  }
  builder
    .view()
    .grid()
    .withId(ViewId.create('viwRawGrid000000001')._unsafeUnwrap())
    .withName(ViewName.create('Grid')._unsafeUnwrap())
    .done();
  const table = builder.build()._unsafeUnwrap();
  for (const field of table.getFields()) {
    const column = DbFieldName.rehydrate(columns.get(field.id().toString())!)._unsafeUnwrap();
    field.setDbFieldName(column)._unsafeUnwrap();
  }
  return table;
};

const expressionCandidate = (key: keyof typeof formulas): TableQueryOpsRecommendedIndexSummary =>
  ({
    indexKey: `expression:${key}`,
    indexKind: 'btree',
    accessPath: 'expression',
    fields: [],
    formulaEvidence: {
      formulaFieldId: formulas[key].fieldId,
      sourceKind: 'formula_expression',
      referencedFieldIds: [rawFieldId],
      functionNames: [],
      skippedReasons: [],
    },
  }) as unknown as TableQueryOpsRecommendedIndexSummary;

const indexSql = (key: keyof typeof formulas, strategy = new Pg16TypeValidationStrategy()) =>
  buildFormulaExpressionIndexSql(rawTable(), 'raw_table', expressionCandidate(key), strategy);

describe('TableQueryOpsLive formula expression index candidates', () => {
  it('qualifies the columns with the table', () => {
    expect(indexSql('lower')).toBe('LOWER("raw_table"."raw")');
  });

  it('keeps a column the formula reads twice inline instead of in a subquery', () => {
    const expressionSql = indexSql('twice');
    expect(expressionSql).toContain('"raw_table"."raw"');
    expect(expressionSql).not.toMatch(/\bselect\b/i);
    expect(isIndexSafeExpressionSql(expressionSql!)).toBe(true);
  });

  it("compiles a conversion with the database's type checks, which an index cannot hold", () => {
    const pg16 = indexSql('converted');
    const legacy = indexSql('converted', new PgLegacyTypeValidationStrategy());
    expect(pg16).toContain('pg_input_is_valid(');
    expect(legacy).toContain('teable_try_cast_valid(');
    expect(legacy).not.toContain('pg_input_is_valid(');
    expect(isIndexSafeExpressionSql(pg16!)).toBe(false);
    expect(isIndexSafeExpressionSql(legacy!)).toBe(false);
  });

  it.each([
    ['LOWER("raw_table"."raw")', true],
    [`LOWER('select 1 from pg_input_is_valid(x)')`, true],
    ['LOWER("select")', true],
    ['(SELECT 1)', false],
    [`pg_input_is_valid ("raw_table"."raw", 'numeric')`, false],
    [`teable_try_cast_valid("raw_table"."raw", 'numeric')`, false],
  ])('judges %s indexable: %s', (expressionSql, expected) => {
    expect(isIndexSafeExpressionSql(expressionSql)).toBe(expected);
  });

  it('takes the type checks registered for the database, PG16 when none is', () => {
    const legacy = new PgLegacyTypeValidationStrategy();
    const registered = {
      isRegistered: (token: symbol) => token === formulaSqlPgTokens.typeValidationStrategy,
      resolve: <T>(token: symbol) => {
        expect(token).toBe(formulaSqlPgTokens.typeValidationStrategy);
        return legacy as T;
      },
    };
    const empty = {
      isRegistered: () => false,
      resolve: <T>(): T => {
        throw new Error('nothing is registered');
      },
    };
    expect(resolveFormulaTypeValidationStrategy(registered)).toBe(legacy);
    expect(resolveFormulaTypeValidationStrategy(empty)).toBeInstanceOf(Pg16TypeValidationStrategy);
  });
});
