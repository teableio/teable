/**
 * Unit tests for FieldTypeConversionVisitor using SQL snapshots.
 *
 * These tests validate the SQL statements generated for field type conversions
 * using Kysely DummyDriver (no actual database connection).
 */
import {
  BaseId,
  DbFieldName,
  DbFieldType,
  FieldId,
  FieldName,
  type LinkField,
  FormulaExpression,
  LinkFieldConfig,
  LinkRelationship,
  LookupField,
  LookupOptions,
  TableId,
  createLinkField,
  createFormulaField,
  createAutoNumberField,
  createCreatedTimeField,
  createLastModifiedTimeField,
  CellValueType,
  CellValueMultiplicity,
  DateTimeFormatting,
  DateFormattingPreset,
  NumberFormatting,
  NumberFormattingType,
  TimeFormatting,
  TimeZone,
  createNumberField,
  createRollupField,
  createRollupFieldPending,
  createConditionalRollupField,
  ConditionalRollupConfig,
  RollupExpression,
  RollupFieldConfig,
} from '@teable/v2-core';
import type { Field } from '@teable/v2-core';
import { describe, expect, it } from 'vitest';

import {
  FieldTypeConversionVisitorFactory,
  generateFieldConversionStatements,
  type FieldConversionParams,
} from '../FieldTypeConversionVisitor';
import { createTestDb } from './helpers/createTestDb';
import {
  createTextField,
  createNumField,
  createRatField,
  createCheckField,
  createDtField,
  createSingleSelField,
  createMultiSelField,
  createUsrField,
  createAttField,
  createBtnField,
  createValidFieldId,
} from './helpers/fieldFactories';

// Reusable test database (DummyDriver, no real connection)
const db = createTestDb();

// Common conversion params
const SCHEMA = 'bseTestBase000000001';
const TABLE_NAME = 'tblTestTable0000001';
const TABLE_ID = 'tblTestTable0000001';
const DB_FIELD_NAME = 'fld_test_col';
const FIELD_ID = createValidFieldId('optGen');

const createParams = (overrides?: Partial<FieldConversionParams>): FieldConversionParams => ({
  db: db as never,
  schema: SCHEMA,
  tableName: TABLE_NAME,
  tableId: TABLE_ID,
  dbFieldName: DB_FIELD_NAME,
  fieldId: FIELD_ID,
  ...overrides,
});

/**
 * Helper: Given source + target fields, run generateFieldConversionStatements
 * and return compiled SQL strings.
 */
const getConversionSqls = (sourceField: Field, targetField: Field): string[] => {
  const params = createParams();
  const result = generateFieldConversionStatements(params, sourceField, targetField);
  expect(result.isOk()).toBe(true);
  const statements = result._unsafeUnwrap();
  return statements.map((s) => s.compile(db as never).sql);
};

/**
 * Helper: Given a source field, create a conversion visitor via the factory,
 * then visit the target field and return compiled SQL strings.
 */
const getVisitorSqls = (sourceField: Field, targetField: Field): string[] => {
  const params = createParams();
  const factory = new FieldTypeConversionVisitorFactory(params);
  const visitorResult = sourceField.accept(factory);
  expect(visitorResult.isOk()).toBe(true);
  const visitor = visitorResult._unsafeUnwrap();
  const statementsResult = targetField.accept(visitor);
  expect(statementsResult.isOk()).toBe(true);
  const statements = statementsResult._unsafeUnwrap();
  return statements.map((s) => s.compile(db as never).sql);
};

const getVisitorStatements = (sourceField: Field, targetField: Field) => {
  const params = createParams();
  const factory = new FieldTypeConversionVisitorFactory(params);
  const visitorResult = sourceField.accept(factory);
  expect(visitorResult.isOk()).toBe(true);
  const visitor = visitorResult._unsafeUnwrap();
  const statementsResult = targetField.accept(visitor);
  expect(statementsResult.isOk()).toBe(true);
  return statementsResult._unsafeUnwrap();
};

// ----- Field factory helpers -----

const mkTextField = () => createTextField('srcText', 'Source Text', DB_FIELD_NAME)._unsafeUnwrap();
const mkNumField = () => createNumField('tgtNum', 'Target Number', DB_FIELD_NAME)._unsafeUnwrap();
const mkRatField = (max = 5) =>
  createRatField('tgtRat', 'Target Rating', DB_FIELD_NAME, max)._unsafeUnwrap();
const mkCheckField = () =>
  createCheckField('tgtChk', 'Target Checkbox', DB_FIELD_NAME)._unsafeUnwrap();
const mkDateField = () => createDtField('tgtDt', 'Target Date', DB_FIELD_NAME)._unsafeUnwrap();
const mkSingleSelField = () =>
  createSingleSelField('tgtSel', 'Target SingleSel', DB_FIELD_NAME)._unsafeUnwrap();
const mkMultiSelField = () =>
  createMultiSelField('tgtMsel', 'Target MultiSel', DB_FIELD_NAME)._unsafeUnwrap();
const mkUsrField = (isMultiple = false) =>
  createUsrField('tgtUsr', 'Target User', DB_FIELD_NAME, isMultiple)._unsafeUnwrap();
const mkAttField = () =>
  createAttField('tgtAtt', 'Target Attachment', DB_FIELD_NAME)._unsafeUnwrap();
const mkBtnField = () => createBtnField('tgtBtn', 'Target Button', DB_FIELD_NAME)._unsafeUnwrap();

// Source fields (when used as the "from" type)
const mkSrcCheckField = () =>
  createCheckField('srcChk', 'Source Checkbox', DB_FIELD_NAME)._unsafeUnwrap();
const mkSrcNumField = () =>
  createNumField('srcNum', 'Source Number', DB_FIELD_NAME)._unsafeUnwrap();
const mkSrcNumFieldWithFormatting = (formatting: {
  type: string;
  precision: number;
  symbol?: string;
}) => {
  const field = createNumberField({
    id: mkFieldId('srcNumFmt'),
    name: mkFieldName('Source Number Formatted'),
    formatting: NumberFormatting.create(formatting)._unsafeUnwrap(),
  })._unsafeUnwrap();
  field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
  return field;
};
const mkSrcDateField = () => createDtField('srcDt', 'Source Date', DB_FIELD_NAME)._unsafeUnwrap();
const mkSrcMultiSelField = () =>
  createMultiSelField('srcMsel', 'Source MultiSel', DB_FIELD_NAME)._unsafeUnwrap();
const mkSrcUsrField = (isMultiple = false) =>
  createUsrField('srcUsr', 'Source User', DB_FIELD_NAME, isMultiple)._unsafeUnwrap();
const mkSrcRatField = (max = 5) =>
  createRatField('srcRat', 'Source Rating', DB_FIELD_NAME, max)._unsafeUnwrap();

// Helper for creating FieldId/FieldName for computed field tests
const mkFieldId = (seed: string) => FieldId.create(createValidFieldId(seed))._unsafeUnwrap();
const mkFieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();
const mkManyOneLinkField = () =>
  (() => {
    const field = createLinkField({
      id: mkFieldId('tgtLink'),
      name: mkFieldName('Target Link'),
      config: LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookFk'),
      })._unsafeUnwrap(),
    })._unsafeUnwrap() as LinkField;
    field
      .ensureDbConfig({
        baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
        hostTableId: TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();
    field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
    return field;
  })();

const mkManyOneLinkFieldWithSymmetric = () =>
  (() => {
    const field = createLinkField({
      id: mkFieldId('tgtLinkSym'),
      name: mkFieldName('Target Link Sym'),
      config: LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookFkSym'),
        symmetricFieldId: createValidFieldId('symFk01'),
      })._unsafeUnwrap(),
    })._unsafeUnwrap() as LinkField;
    field
      .ensureDbConfig({
        baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
        hostTableId: TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();
    field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
    return field;
  })();

const mkOneManyLinkFieldWithSymmetric = () =>
  (() => {
    const field = createLinkField({
      id: mkFieldId('tgtOneManySym'),
      name: mkFieldName('Target OneMany Sym'),
      config: LinkFieldConfig.create({
        relationship: LinkRelationship.oneMany().toString(),
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: createValidFieldId('lookOmSym'),
        symmetricFieldId: createValidFieldId('symOm01'),
      })._unsafeUnwrap(),
    })._unsafeUnwrap() as LinkField;
    field
      .ensureDbConfig({
        baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
        hostTableId: TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();
    field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
    return field;
  })();

const mkManyOneLinkFieldWithForeign = (fieldSeed: string, foreignTableId: string) =>
  (() => {
    const field = createLinkField({
      id: mkFieldId(fieldSeed),
      name: mkFieldName(`Link ${fieldSeed}`),
      config: LinkFieldConfig.create({
        relationship: LinkRelationship.manyOne().toString(),
        foreignTableId,
        lookupFieldId: createValidFieldId(`look${fieldSeed}`),
      })._unsafeUnwrap(),
    })._unsafeUnwrap() as LinkField;
    field
      .ensureDbConfig({
        baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
        hostTableId: TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap(),
      })
      ._unsafeUnwrap();
    field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
    return field;
  })();

describe('FieldTypeConversionVisitor', () => {
  describe('TextFieldConversionVisitor', () => {
    describe('text -> number', () => {
      it('should generate SQL to parse numeric strings and set NULL for invalid values', () => {
        const sqls = getVisitorSqls(mkTextField(), mkNumField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('ALTER TABLE');
        expect(sqls[0]).toContain('TYPE double precision');
        expect(sqls[0]).toContain('CASE WHEN');
        expect(sqls[0]).toContain('ELSE NULL END');
      });

      it('should handle decimal numbers correctly', () => {
        const sqls = getVisitorSqls(mkTextField(), mkNumField());
        // Regex pattern should include decimal point handling
        expect(sqls[0]).toContain('\\.[0-9]+');
      });

      it('should handle negative numbers correctly', () => {
        const sqls = getVisitorSqls(mkTextField(), mkNumField());
        // Regex pattern should include negative sign handling
        expect(sqls[0]).toContain('-?');
      });
    });

    describe('text -> rating', () => {
      it('should generate SQL to round and normalize values to the valid rating range', () => {
        const sqls = getVisitorSqls(mkTextField(), mkRatField(5));
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('ROUND');
        expect(sqls[0]).toContain('< 1 THEN NULL');
        expect(sqls[0]).toContain('LEAST');
      });

      it('should respect the rating max from field configuration', () => {
        const sqls3 = getVisitorSqls(mkTextField(), mkRatField(3));
        expect(sqls3[0]).toContain('3');

        const sqls10 = getVisitorSqls(mkTextField(), mkRatField(10));
        expect(sqls10[0]).toContain('10');
      });
    });

    describe('text -> checkbox', () => {
      it('should generate SQL to convert non-empty text to TRUE', () => {
        const sqls = getVisitorSqls(mkTextField(), mkCheckField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('CASE WHEN');
        expect(sqls[0]).toContain('IS NOT NULL');
        expect(sqls[0]).toContain('TRUE');
      });

      it('should generate SQL that sets empty strings to NULL', () => {
        const sqls = getVisitorSqls(mkTextField(), mkCheckField());
        expect(sqls[0]).toContain("<> ''");
      });

      it('should set NULL for unrecognized string patterns', () => {
        const sqls = getVisitorSqls(mkTextField(), mkCheckField());
        expect(sqls[0]).toContain('ELSE NULL END');
      });
    });

    describe('text -> date', () => {
      it('should generate SQL to parse ISO date strings', () => {
        const sqls = getVisitorSqls(mkTextField(), mkDateField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE timestamptz');
        expect(sqls[0]).toContain('::timestamptz');
      });

      it('should set NULL for invalid date strings', () => {
        const sqls = getVisitorSqls(mkTextField(), mkDateField());
        expect(sqls[0]).toContain('ELSE NULL END');
        // Regex checks for ISO date pattern
        expect(sqls[0]).toMatch(/\[0-9\]\{4\}.*\[0-9\]\{2\}.*\[0-9\]\{2\}/);
      });

      it('parses the field date format in the field timezone', () => {
        const formatting = DateTimeFormatting.create({
          date: DateFormattingPreset.European,
          time: TimeFormatting.None,
          timeZone: 'Asia/Shanghai',
        })._unsafeUnwrap();
        const sql = getVisitorSqls(
          mkTextField(),
          createDtField('tgtEu', 'European Date', DB_FIELD_NAME, formatting)._unsafeUnwrap()
        )[0];
        expect(sql).toContain('regexp_match');
        expect(sql).toContain('Asia/Shanghai');
        expect(sql).toContain('([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})$');
      });

      it('requires zero-padded day and month when parsing DD/MM/YYYY text', () => {
        const formatting = DateTimeFormatting.create({
          date: DateFormattingPreset.DDMMYYYY,
          time: TimeFormatting.None,
          timeZone: 'Asia/Shanghai',
        })._unsafeUnwrap();
        const sql = getVisitorSqls(
          mkTextField(),
          createDtField('tgtDdMmYyyy', 'DDMMYYYY Date', DB_FIELD_NAME, formatting)._unsafeUnwrap()
        )[0];
        expect(sql).toContain('regexp_match');
        expect(sql).toContain('Asia/Shanghai');
        expect(sql).toContain('^([0-9]{2})/([0-9]{2})/([0-9]{4})$');
        expect(sql).not.toContain('([0-9]{1,2})/([0-9]{1,2})/([0-9]{4})$');
      });

      it('interprets a timezone-less timestamp in the field timezone', () => {
        const formatting = DateTimeFormatting.create({
          date: DateFormattingPreset.ISO,
          time: TimeFormatting.Hour24,
          timeZone: 'Asia/Tokyo',
        })._unsafeUnwrap();
        const sql = getVisitorSqls(
          mkTextField(),
          createDtField('tgtIso', 'ISO Date', DB_FIELD_NAME, formatting)._unsafeUnwrap()
        )[0];
        expect(sql).toContain('[T ]');
        expect(sql).toContain('Asia/Tokyo');
        expect(sql).toContain('::timestamp AT TIME ZONE');
      });

      it('should require the whole text value to be an ISO date before casting', () => {
        const sqls = getVisitorSqls(mkTextField(), mkDateField());
        expect(sqls[0]).toContain('CASE WHEN');
        expect(sqls[0]).toContain('$');
        expect(sqls[0]).not.toContain("'^[0-9]{4}'");
      });
    });

    describe('text -> singleSelect', () => {
      it('should generate SQL to auto-populate options from distinct values', () => {
        const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
        // With fieldId set, should include the options generation CTE
        expect(sqls.length).toBeGreaterThanOrEqual(1);
        const optionsSql = sqls[0];
        expect(optionsSql).toContain('distinct_values');
        expect(optionsSql).toContain('DISTINCT');
        expect(optionsSql).not.toContain('UPDATE field');
      });

      it('should not generate type conversion statement (same DB type)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
        // Text -> SingleSelect is same DB type, no ALTER COLUMN TYPE
        const hasAlterType = sqls.some((s) => s.includes('ALTER TABLE') && s.includes('TYPE'));
        expect(hasAlterType).toBe(false);
      });
    });

    describe('text -> multipleSelect', () => {
      it('should generate CSV-aware SQL to split text into jsonb array (V1 parity)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkMultiSelField());
        // Should use regexp_matches with CSV-aware pattern instead of regexp_split_to_table
        const updateSql = sqls.find((s) => s.includes('jsonb_agg'));
        expect(updateSql).toBeDefined();
        expect(updateSql).toContain('jsonb_agg');
        expect(updateSql).toContain('COALESCE(trim(m[1]), trim(m[2]))');
        const alterSql = sqls.find((s) => s.includes('TYPE jsonb'));
        expect(alterSql).toBeDefined();
      });

      it('should generate SQL to auto-populate options from distinct CSV-aware split values', () => {
        const sqls = getVisitorSqls(mkTextField(), mkMultiSelField());
        const optionsSql = sqls.find((s) => s.includes('distinct_values'));
        expect(optionsSql).toBeDefined();
        expect(optionsSql).toContain('DISTINCT');
        expect(optionsSql).toContain('regexp_matches');
        expect(optionsSql).toContain('COALESCE(trim(m[1]), trim(m[2]))');
      });
    });

    describe('text -> user', () => {
      it('should execute as a custom data statement without joining meta-plane users or collaborators in data SQL', () => {
        const statements = getVisitorStatements(mkTextField(), mkUsrField(false));
        const sqls = statements.map((s) => s.compile(db as never).sql);
        expect(statements[0]?.scope).toBe('data');
        expect(statements[0]?.execute).toBeDefined();
        expect(sqls).toHaveLength(1);
        const matchSql = sqls[0];
        expect(matchSql).toContain('text_parts');
        expect(matchSql).toContain('jsonb_build_object');
        expect(matchSql).not.toContain('collaborator');
        expect(matchSql).not.toMatch(/\b(from|join)\s+(public\.)?users\b/i);
        expect(matchSql).not.toContain('table_meta');
        expect(matchSql).not.toContain('base');
      });

      it('should generate SQL for single user format (object)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkUsrField(false));
        const matchSql = sqls[0];
        expect(matchSql).toContain('jsonb_build_object');
        expect(matchSql).toContain('SELECT DISTINCT ON (rid)');
      });

      it('should generate SQL for multiple user format (array of objects)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkUsrField(true));
        const matchSql = sqls[0];
        expect(matchSql).toContain('jsonb_agg');
      });
    });

    describe('text -> attachment', () => {
      it('should generate SQL to set all values to NULL (incompatible)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkAttField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE jsonb');
        expect(sqls[0]).toContain('USING NULL');
      });
    });

    describe('text -> button', () => {
      it('should generate SQL to set all values to NULL (incompatible)', () => {
        const sqls = getVisitorSqls(mkTextField(), mkBtnField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE jsonb');
        expect(sqls[0]).toContain('USING NULL');
      });
    });
  });

  describe('NumberFieldConversionVisitor', () => {
    describe('number -> text', () => {
      it('should generate SQL with the source number formatting', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkTextField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE text');
        expect(sqls[0]).toContain('trim(to_char');
        expect(sqls[0]).toContain('999999990D00');
        expect(sqls[0]).not.toContain('round(');
      });

      it('should honor zero-decimal formatting when converting to text', () => {
        const sqls = getVisitorSqls(
          mkSrcNumFieldWithFormatting({ type: NumberFormattingType.Decimal, precision: 0 }),
          mkTextField()
        );
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE text');
        expect(sqls[0]).toContain('999999990');
        expect(sqls[0]).not.toContain('D00');
      });

      it('T7853 groups currency digits when converting to text', () => {
        const sqls = getVisitorSqls(
          mkSrcNumFieldWithFormatting({
            type: NumberFormattingType.Currency,
            precision: 2,
            symbol: '$',
          }),
          mkTextField()
        );
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain("'$'");
        expect(sqls[0]).toContain('regexp_replace');
        expect(sqls[0]).toContain('999999990D00');
      });
    });

    describe('rating -> text', () => {
      it('should not force two-decimal formatting when converting rating to text', () => {
        const sqls = getVisitorSqls(mkSrcRatField(), mkTextField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE text');
        expect(sqls[0]).toContain('::numeric');
        expect(sqls[0]).not.toContain('round(');
      });
    });

    describe('number -> rating', () => {
      it('should generate SQL to round and normalize values to the valid rating range', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkRatField(5));
        expect(sqls).toHaveLength(1);
        const sql = sqls[0];
        expect(sql).toContain('UPDATE');
        expect(sql).toContain('ROUND');
        expect(sql).toContain('< 1 THEN NULL');
        expect(sql).toContain('LEAST');
      });
    });

    describe('number -> checkbox', () => {
      it('T7844 should convert every non-empty number including 0 to TRUE and leave NULL empty', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkCheckField());
        expect(sqls).toHaveLength(1);
        const sql = sqls[0];
        expect(sql).toContain('TYPE boolean');
        expect(sql).toContain('CASE WHEN');
        expect(sql).toContain('IS NOT NULL THEN TRUE');
        expect(sql).toContain('ELSE NULL END');
        expect(sql).not.toContain('FALSE');
        expect(sql).not.toContain('= 0');
      });
    });

    describe('number -> date', () => {
      it('should generate SQL to convert Unix timestamp (milliseconds) to timestamptz', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkDateField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE timestamptz');
        expect(sqls[0]).toContain('to_timestamp');
        expect(sqls[0]).toContain('/ 1000');
      });
    });

    describe('number -> singleSelect', () => {
      it('should generate SQL to auto-populate options before type conversion', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkSingleSelField());
        // First statement is options generation, second is ALTER to text
        expect(sqls.length).toBeGreaterThanOrEqual(2);
        expect(sqls[0]).toContain('distinct_values');
      });

      it('should generate SQL to cast number to text', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkSingleSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE text'));
        expect(alterSql).toBeDefined();
      });
    });

    describe('number -> multipleSelect', () => {
      it('should generate SQL to wrap number as text in jsonb array', () => {
        const sqls = getVisitorSqls(mkSrcNumField(), mkMultiSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE jsonb'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain('jsonb_build_array');
        expect(alterSql).toContain('::text');
      });
    });
  });

  describe('CheckboxFieldConversionVisitor', () => {
    describe('checkbox -> text', () => {
      it("should generate SQL to convert TRUE to 'true' and FALSE to 'false'", () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkTextField());
        expect(sqls).toHaveLength(1);
        const sql = sqls[0];
        expect(sql).toContain('TYPE text');
        expect(sql).toContain("= TRUE THEN 'true'");
        expect(sql).toContain("= FALSE THEN 'false'");
        expect(sql).toContain('ELSE NULL END');
      });
    });

    describe('checkbox -> number', () => {
      it('should generate SQL to convert TRUE to 1 and FALSE to 0', () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkNumField());
        expect(sqls).toHaveLength(1);
        const sql = sqls[0];
        expect(sql).toContain('TYPE double precision');
        expect(sql).toContain('= TRUE THEN 1');
        expect(sql).toContain('= FALSE THEN 0');
        expect(sql).toContain('ELSE NULL END');
      });
    });

    describe('checkbox -> rating', () => {
      it('should convert checked to 1 and leave unchecked empty', () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkRatField(5));
        expect(sqls).toHaveLength(1);
        const sql = sqls[0];
        expect(sql).toContain('TYPE double precision');
        expect(sql).toContain('= TRUE THEN 1');
        expect(sql).not.toContain('THEN 5');
        expect(sql).not.toContain('THEN 0');
        expect(sql).toContain('ELSE NULL END');
      });

      it('should map checked to 1 regardless of rating max', () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkRatField(10));
        expect(sqls[0]).toContain('= TRUE THEN 1');
        expect(sqls[0]).not.toContain('THEN 10');
        expect(sqls[0]).not.toContain('THEN 0');
      });
    });

    describe('checkbox -> date', () => {
      it('should generate SQL to set all values to NULL (incompatible)', () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkDateField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE timestamptz');
        expect(sqls[0]).toContain('USING NULL');
      });
    });

    describe('checkbox -> singleSelect', () => {
      it("should generate SQL to convert to 'true'/'false' text", () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkSingleSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE text'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain("= TRUE THEN 'true'");
        expect(alterSql).toContain("= FALSE THEN 'false'");
      });

      it('should generate SQL to auto-populate options', () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkSingleSelField());
        const optionsSql = sqls.find((s) => s.includes('distinct_values'));
        expect(optionsSql).toBeDefined();
      });
    });

    describe('checkbox -> multipleSelect', () => {
      it("should generate SQL to convert to ['true'] or ['false'] jsonb array", () => {
        const sqls = getVisitorSqls(mkSrcCheckField(), mkMultiSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE jsonb'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain('["true"]');
        expect(alterSql).toContain('["false"]');
      });
    });
  });

  describe('DateFieldConversionVisitor', () => {
    describe('date -> text', () => {
      it('should generate SQL to format the field timezone instead of casting the raw instant', () => {
        const sqls = getVisitorSqls(mkSrcDateField(), mkTextField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE text');
        expect(sqls[0]).toContain('to_char');
        expect(sqls[0]).not.toContain('::text');
      });
    });

    describe('date -> number', () => {
      it('should generate SQL to convert date to Unix timestamp milliseconds', () => {
        const sqls = getVisitorSqls(mkSrcDateField(), mkNumField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE double precision');
        expect(sqls[0]).toContain('extract(epoch from');
        expect(sqls[0]).toContain('* 1000');
      });
    });

    describe('date -> checkbox', () => {
      it('should generate SQL where non-null date becomes TRUE', () => {
        const sqls = getVisitorSqls(mkSrcDateField(), mkCheckField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE boolean');
        expect(sqls[0]).toContain('IS NOT NULL THEN TRUE');
        expect(sqls[0]).toContain('ELSE NULL END');
      });
    });

    describe('date -> singleSelect', () => {
      it('should generate SQL to cast to text and auto-populate options', () => {
        const sqls = getVisitorSqls(mkSrcDateField(), mkSingleSelField());
        // Options generation + ALTER to text
        const optionsSql = sqls.find((s) => s.includes('distinct_values'));
        expect(optionsSql).toBeDefined();
        const alterSql = sqls.find((s) => s.includes('TYPE text'));
        expect(alterSql).toBeDefined();
      });
    });

    describe('date -> multipleSelect', () => {
      it('should generate SQL to wrap date text in jsonb array', () => {
        const sqls = getVisitorSqls(mkSrcDateField(), mkMultiSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE jsonb'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain('jsonb_build_array');
        expect(alterSql).toContain('::text');
      });
    });
  });

  describe('MultipleSelectFieldConversionVisitor', () => {
    describe('multipleSelect -> text', () => {
      it('should generate SQL to join array elements with comma and quote special names', () => {
        const sqls = getVisitorSqls(mkSrcMultiSelField(), mkTextField());
        expect(sqls).toHaveLength(2);
        expect(sqls[0]).toContain('string_agg');
        expect(sqls[0]).toContain(`replace(elem, '"', '""')`);
        expect(sqls[1]).toContain('TYPE text');
      });
    });

    describe('multipleSelect -> singleSelect', () => {
      it('should generate SQL to extract first element', () => {
        const sqls = getVisitorSqls(mkSrcMultiSelField(), mkSingleSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE text'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain('->>0');
      });
    });

    describe('multipleSelect -> checkbox', () => {
      it('should generate SQL where non-empty array becomes TRUE', () => {
        const sqls = getVisitorSqls(mkSrcMultiSelField(), mkCheckField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE boolean');
        expect(sqls[0]).toContain('jsonb_array_length');
        expect(sqls[0]).toContain('> 0 THEN TRUE');
      });
    });

    describe('multipleSelect -> number', () => {
      it('should generate SQL to set all values to NULL (incompatible)', () => {
        const sqls = getVisitorSqls(mkSrcMultiSelField(), mkNumField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE double precision');
        expect(sqls[0]).toContain('USING NULL');
      });
    });

    describe('multipleSelect -> date', () => {
      it('should generate SQL to set all values to NULL (incompatible)', () => {
        const sqls = getVisitorSqls(mkSrcMultiSelField(), mkDateField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE timestamptz');
        expect(sqls[0]).toContain('USING NULL');
      });
    });
  });

  describe('UserFieldConversionVisitor', () => {
    describe('user -> text', () => {
      it('should generate SQL to extract user title/email/id', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkTextField());
        expect(sqls.length).toBeGreaterThanOrEqual(2);
        // First statement transforms user to text payload
        const updateSql = sqls[0];
        expect(updateSql).toContain('COALESCE');
        expect(updateSql).toContain("->>'title'");
        expect(updateSql).toContain("->>'email'");
        expect(updateSql).toContain("->>'id'");
      });

      it('should generate SQL to join multiple users with comma', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkTextField());
        const updateSql = sqls[0];
        expect(updateSql).toContain('string_agg');
        expect(updateSql).toContain('jsonb_typeof');
        expect(updateSql).toContain("'array'");
      });
    });

    describe('user -> checkbox', () => {
      it('should generate SQL where user object becomes TRUE', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkCheckField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE boolean');
        expect(sqls[0]).toContain('jsonb_typeof');
        expect(sqls[0]).toContain("'object' THEN TRUE");
      });

      it('should generate SQL where non-empty user array becomes TRUE', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkCheckField());
        expect(sqls[0]).toContain("'array'");
        expect(sqls[0]).toContain('jsonb_array_length');
        expect(sqls[0]).toContain('> 0 THEN TRUE');
      });
    });

    describe('user -> singleSelect', () => {
      it('should generate SQL to extract first user title', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkSingleSelField());
        const alterSql = sqls.find((s) => s.includes('TYPE text'));
        expect(alterSql).toBeDefined();
        expect(alterSql).toContain("->>'v'");
      });

      it('should generate SQL to auto-populate options from user titles', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkSingleSelField());
        const optionsSql = sqls.find((s) => s.includes('distinct_values'));
        expect(optionsSql).toBeDefined();
      });
    });

    describe('user -> multipleSelect', () => {
      it('should generate SQL to extract user titles as string array', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(), mkMultiSelField());
        const updateSql = sqls.find((s) => s.includes('UPDATE'));
        expect(updateSql).toBeDefined();
        expect(updateSql).toContain('jsonb_agg');
        expect(updateSql).toContain("->>'title'");
      });
    });

    describe('user multiplicity changes (single<->multiple)', () => {
      it('should generate SQL to wrap single user in array (single -> multiple)', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(false), mkUsrField(true));
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE jsonb');
        expect(sqls[0]).toContain('jsonb_typeof');
        expect(sqls[0]).toContain("'object' THEN jsonb_build_array");
      });

      it('should generate SQL to extract first user from array (multiple -> single)', () => {
        const sqls = getVisitorSqls(mkSrcUsrField(true), mkUsrField(false));
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('TYPE jsonb');
        expect(sqls[0]).toContain("'array'");
        expect(sqls[0]).toContain('->0');
      });

      it('should preserve existing format if already correct', () => {
        // single -> multiple: arrays pass through as-is
        const sqls = getVisitorSqls(mkSrcUsrField(false), mkUsrField(true));
        expect(sqls[0]).toContain("'array' THEN");
      });
    });
  });

  describe('FieldTypeConversionVisitorFactory', () => {
    const params = createParams();
    const factory = new FieldTypeConversionVisitorFactory(params);

    it('should return a visitor for singleLineText field', () => {
      const result = mkTextField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for number field', () => {
      const result = mkSrcNumField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for rating field (same as number)', () => {
      const result = mkSrcRatField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for checkbox field', () => {
      const result = mkSrcCheckField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for date field', () => {
      const result = mkSrcDateField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for multipleSelect field', () => {
      const result = mkSrcMultiSelField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for singleSelect field', () => {
      const result = createSingleSelField('srcSel', 'Source Sel', DB_FIELD_NAME)
        ._unsafeUnwrap()
        .accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for user field', () => {
      const result = mkSrcUsrField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for attachment field', () => {
      const result = mkAttField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return a visitor for button field', () => {
      const result = mkBtnField().accept(factory);
      expect(result.isOk()).toBe(true);
    });

    it('should return error for formula field (computed field)', () => {
      const expression = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const formulaField = createFormulaField({
        id: mkFieldId('fmlFact'),
        name: mkFieldName('Formula'),
        expression,
      })._unsafeUnwrap();

      const result = formulaField.accept(factory);
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('formula');
    });

    it('should return error for autoNumber field', () => {
      const autoField = createAutoNumberField({
        id: mkFieldId('autoNum'),
        name: mkFieldName('AutoNum'),
      })._unsafeUnwrap();

      const result = autoField.accept(factory);
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('auto number');
    });

    it('should return error for createdTime field', () => {
      const field = createCreatedTimeField({
        id: mkFieldId('crtTime'),
        name: mkFieldName('Created'),
      })._unsafeUnwrap();

      const result = field.accept(factory);
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('created time');
    });

    it('should return error for lastModifiedTime field', () => {
      const field = createLastModifiedTimeField({
        id: mkFieldId('lmTime'),
        name: mkFieldName('Modified'),
      })._unsafeUnwrap();

      const result = field.accept(factory);
      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('last modified time');
    });
  });

  describe('generateFieldConversionStatements', () => {
    describe('ALTER-based conversion cases', () => {
      it('should use conversion visitor for text -> number', () => {
        const sqls = getConversionSqls(mkTextField(), mkNumField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('ALTER TABLE');
        expect(sqls[0]).toContain('TYPE double precision');
      });

      it('casts the source column to text before ~ so number storage cannot fail', () => {
        const sqls = getConversionSqls(mkTextField(), mkNumField());
        expect(sqls[0]).toMatch(/::text\s*~/);
      });

      it('should use conversion visitor for checkbox -> text', () => {
        const sqls = getConversionSqls(mkSrcCheckField(), mkTextField());
        expect(sqls).toHaveLength(1);
        expect(sqls[0]).toContain('ALTER TABLE');
        expect(sqls[0]).toContain('TYPE text');
        expect(sqls[0]).toContain("'true'");
        expect(sqls[0]).toContain("'false'");
      });

      it('should return empty array for text -> text (no conversion)', () => {
        const srcText = mkTextField();
        const tgtText = createTextField('tgtText', 'Target Text', DB_FIELD_NAME)._unsafeUnwrap();
        const sqls = getConversionSqls(srcText, tgtText);
        expect(sqls).toHaveLength(0);
      });

      it('should return empty array for checkbox -> checkbox (no conversion)', () => {
        const srcChk = mkSrcCheckField();
        const tgtChk = mkCheckField();
        const sqls = getConversionSqls(srcChk, tgtChk);
        expect(sqls).toHaveLength(0);
      });

      it('should return empty array for number -> number (no conversion)', () => {
        const srcNum = mkSrcNumField();
        const tgtNum = mkNumField();
        const sqls = getConversionSqls(srcNum, tgtNum);
        expect(sqls).toHaveLength(0);
      });

      it('should return empty array for date -> date (no conversion)', () => {
        const srcDt = mkSrcDateField();
        const tgtDt = mkDateField();
        const sqls = getConversionSqls(srcDt, tgtDt);
        expect(sqls).toHaveLength(0);
      });
    });

    describe('schema recreation cases', () => {
      it('should split scalar source by comma for text -> manyOne link mapping', () => {
        const sqls = getConversionSqls(mkTextField(), mkManyOneLinkField());
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_map$'));
        expect(mappingSql).toBeDefined();
        expect(mappingSql).toContain('string_to_array');
        expect(mappingSql).toContain('trim(part)');
        expect(mappingSql).toContain('DISTINCT ON (source_id)');
        expect(mappingSql).toContain('ORDER BY source_id, part_idx');
        expect(mappingSql).toContain('p.part_idx');
      });

      it('should backfill symmetric oneMany json values for manyOne conversion', () => {
        const sqls = getConversionSqls(mkTextField(), mkManyOneLinkFieldWithSymmetric());
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_map$'));
        expect(mappingSql).toBeDefined();
        expect(mappingSql).toContain('symmetric_col');
        expect(mappingSql).toContain('jsonb_agg(jsonb_build_object');
        expect(mappingSql).toContain('WHERE f."__id" = src.foreign_id');
      });

      it('should backfill symmetric manyOne json values for oneMany conversion', () => {
        const sqls = getConversionSqls(mkTextField(), mkOneManyLinkFieldWithSymmetric());
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_map$'));
        expect(mappingSql).toBeDefined();
        expect(mappingSql).toContain('symmetric_col');
        expect(mappingSql).toContain('DISTINCT ON (foreign_id)');
        expect(mappingSql).toContain("jsonb_build_object(''id'', p.source_id)");
        expect(mappingSql).toContain('SET %I = jsonb_build_object');
      });

      it('should push link -> text conversion into a single SQL mapping statement', () => {
        const sqls = getConversionSqls(mkManyOneLinkField(), mkTextField());
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_to_text$'));
        expect(mappingSql).toBeDefined();
        expect(mappingSql).toContain('WITH parsed AS');
        expect(mappingSql).toContain('mapped AS');
        expect(mappingSql).toContain('reduced AS');
        expect(mappingSql).toContain('JOIN %I.%I AS f ON f.__id = p.link_id');
        expect(mappingSql).toContain('string_agg(title');
        expect(mappingSql).not.toContain('tmp_computed_dirty');
        expect(mappingSql).not.toContain('record_id');
      });

      it('skips renaming a missing link display column during link -> text conversion', () => {
        const sqls = getConversionSqls(mkManyOneLinkField(), mkTextField());
        expect(sqls[0]).toContain('$v2_rename_col_if_exists$');
        expect(sqls[0]).toContain('RENAME COLUMN');
        expect(sqls[0]).toContain('pg_attribute');
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_to_text$'));
        expect(mappingSql).toContain('attisdropped');
      });

      it('should preserve title-based mapping for link -> link when foreign table changes', () => {
        const oldLink = mkManyOneLinkFieldWithForeign('srcLink', `tbl${'b'.repeat(16)}`);
        const newLink = mkManyOneLinkFieldWithForeign('tgtLink', `tbl${'c'.repeat(16)}`);
        const sqls = getConversionSqls(oldLink, newLink);
        const mappingSql = sqls.find((sql) => sql.includes('DO $v2_link_remap$'));
        expect(mappingSql).toBeDefined();
        expect(mappingSql).toContain('jsonb_array_elements');
        expect(mappingSql).toContain("->> ''title''");
        expect(mappingSql).toContain('mapped AS');
        expect(mappingSql).toContain('picked AS');
        expect(mappingSql).toContain('SELECT DISTINCT ON (p.source_id, p.part_idx)');
        expect(mappingSql).toContain('ORDER BY p.source_id, p.part_idx, f.__id');
      });

      it('should detect that formula requires schema recreation', () => {
        const expression = FormulaExpression.create('1 + 1')._unsafeUnwrap();
        const formulaField = createFormulaField({
          id: mkFieldId('fmlConv'),
          name: mkFieldName('Formula'),
          expression,
        })._unsafeUnwrap();

        // Formula fields require schema recreation (drop + create),
        // which needs fully configured fields (dbFieldName, generated column meta, etc.).
        // Here we verify the function recognizes it as a schema recreation case
        // by calling the factory directly - the factory returns an error for formula as source.
        const params = createParams();
        const factory = new FieldTypeConversionVisitorFactory(params);
        const visitorResult = formulaField.accept(factory);
        expect(visitorResult.isErr()).toBe(true);
        expect(visitorResult._unsafeUnwrapErr().message).toContain('formula');
      });

      it('should detect that autoNumber requires schema recreation', () => {
        const autoField = createAutoNumberField({
          id: mkFieldId('autoConv'),
          name: mkFieldName('AutoNumber'),
        })._unsafeUnwrap();

        // AutoNumber fields require schema recreation (drop + create).
        // Verify the factory correctly identifies autoNumber as unconvertible source.
        const params = createParams();
        const factory = new FieldTypeConversionVisitorFactory(params);
        const visitorResult = autoField.accept(factory);
        expect(visitorResult.isErr()).toBe(true);
        expect(visitorResult._unsafeUnwrapErr().message).toContain('auto number');
      });

      it('should detect that createdTime requires schema recreation', () => {
        const field = createCreatedTimeField({
          id: mkFieldId('ctConv'),
          name: mkFieldName('Created'),
        })._unsafeUnwrap();

        const params = createParams();
        const factory = new FieldTypeConversionVisitorFactory(params);
        const visitorResult = field.accept(factory);
        expect(visitorResult.isErr()).toBe(true);
        expect(visitorResult._unsafeUnwrapErr().message).toContain('created time');
      });
    });
  });

  describe('generateSelectOptionsFromValues', () => {
    it('should generate SQL with DISTINCT query for values', () => {
      // When converting text -> singleSelect, the options generation is triggered
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).toContain('SELECT DISTINCT');
    });

    it('should generate SQL to filter out existing options', () => {
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).not.toContain('existing_choices');
      expect(optionsSql).not.toContain('UPDATE field');
    });

    it('should guard generated select option names against the configured max length', () => {
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('oversized_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).toContain('char_length(name)');
      expect(optionsSql).toContain('oversized_values');
      expect(optionsSql).toContain('NOT EXISTS');
    });

    it('should generate options through a custom executor instead of data-scope metadata SQL', () => {
      const params = createParams();
      const factory = new FieldTypeConversionVisitorFactory(params);
      const visitorResult = mkTextField().accept(factory);
      expect(visitorResult.isOk()).toBe(true);
      const statementsResult = mkSingleSelField().accept(visitorResult._unsafeUnwrap());
      expect(statementsResult.isOk()).toBe(true);
      const optionStatement = statementsResult
        ._unsafeUnwrap()
        .find((statement) => statement.compile(db as never).sql.includes('distinct_values'));
      expect(optionStatement).toBeDefined();
      expect(optionStatement?.scope).toBe('meta');
      expect(optionStatement?.execute).toBeTypeOf('function');
    });

    it('should not generate random IDs in data-scope SQL', () => {
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).not.toContain("'cho'");
      expect(optionsSql).not.toContain('md5(random()');
      expect(optionsSql).not.toContain('substr');
    });

    it('should not generate color assignment in data-scope SQL', () => {
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).not.toContain('ARRAY[');
      expect(optionsSql).not.toContain("'color'");
    });

    it('should not merge metadata choices in data-scope SQL', () => {
      const sqls = getVisitorSqls(mkTextField(), mkSingleSelField());
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
      expect(optionsSql).not.toContain('merged_choices');
      expect(optionsSql).not.toContain('UPDATE field');
    });

    it('should return null if fieldId is not provided', () => {
      // Create visitor params without fieldId
      const params = createParams({ fieldId: undefined });
      const factory = new FieldTypeConversionVisitorFactory(params);
      const visitorResult = mkTextField().accept(factory);
      expect(visitorResult.isOk()).toBe(true);
      const visitor = visitorResult._unsafeUnwrap();
      // text -> singleSelect with no fieldId should not produce options generation
      const statementsResult = mkSingleSelField().accept(visitor);
      expect(statementsResult.isOk()).toBe(true);
      const statements = statementsResult._unsafeUnwrap();
      // Without fieldId, no options generation statement is emitted
      // (text -> singleSelect is same DB type, so no ALTER either)
      expect(statements).toHaveLength(0);
    });
  });

  describe('formula → text conversion (generateFieldConversionStatements)', () => {
    const mkFormulaDateTimeField = (
      dateFormat: string = DateFormattingPreset.ISO,
      timeFormat: TimeFormatting = TimeFormatting.Hour12,
      tzString: string = 'America/Los_Angeles'
    ) => {
      const expression = FormulaExpression.create('{fld0000000000000001}')._unsafeUnwrap();
      const tz = TimeZone.create(tzString)._unsafeUnwrap();
      const formatting = DateTimeFormatting.create({
        date: dateFormat,
        time: timeFormat,
        timeZone: tzString,
      })._unsafeUnwrap();
      const field = createFormulaField({
        id: mkFieldId('fmlDt'),
        name: mkFieldName('FormulaDate'),
        expression,
        timeZone: tz,
        formatting,
        resultType: {
          cellValueType: CellValueType.dateTime(),
          isMultipleCellValue: CellValueMultiplicity.single(),
        },
      })._unsafeUnwrap();
      const dbField = DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap();
      field.setDbFieldName(dbField);
      return field;
    };

    const mkFormulaStringField = () => {
      const expression = FormulaExpression.create('"hello"')._unsafeUnwrap();
      const field = createFormulaField({
        id: mkFieldId('fmlStr'),
        name: mkFieldName('FormulaStr'),
        expression,
        resultType: {
          cellValueType: CellValueType.string(),
          isMultipleCellValue: CellValueMultiplicity.single(),
        },
      })._unsafeUnwrap();
      const dbField = DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap();
      field.setDbFieldName(dbField);
      return field;
    };

    const mkFormulaNumberField = () => {
      const expression = FormulaExpression.create('1 + 1')._unsafeUnwrap();
      const field = createFormulaField({
        id: mkFieldId('fmlNum'),
        name: mkFieldName('FormulaNum'),
        expression,
        resultType: {
          cellValueType: CellValueType.number(),
          isMultipleCellValue: CellValueMultiplicity.single(),
        },
      })._unsafeUnwrap();
      const dbField = DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap();
      field.setDbFieldName(dbField);
      return field;
    };

    it('should rename column to temp, drop, create, migrate with to_char, then drop temp (datetime formula → text)', () => {
      const formulaField = mkFormulaDateTimeField();
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      // 1. Rename old column to temp
      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(sqls[0]).toContain('__tmp_formula_src_');

      // Last statement should drop the temp column
      const lastSql = sqls[sqls.length - 1];
      expect(lastSql).toContain('DROP COLUMN IF EXISTS');
      expect(lastSql).toContain('__tmp_formula_src_');

      // Somewhere in between: migration with to_char and AT TIME ZONE
      const migrateSql = sqls.find((s) => s.includes('to_char'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('AT TIME ZONE');
      expect(migrateSql).toContain('America/Los_Angeles');
    });

    it('should use correct PostgreSQL format for ISO date + Hour12 time', () => {
      const formulaField = mkFormulaDateTimeField(
        DateFormattingPreset.ISO,
        TimeFormatting.Hour12,
        'America/Los_Angeles'
      );
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      const migrateSql = sqls.find((s) => s.includes('to_char'))!;
      // 'YYYY-MM-DD hh:mm A' → 'YYYY-MM-DD HH12:MI AM'
      expect(migrateSql).toContain('YYYY-MM-DD HH12:MI AM');
    });

    it('should use correct PostgreSQL format for US date + Hour24 time', () => {
      const formulaField = mkFormulaDateTimeField(
        DateFormattingPreset.US,
        TimeFormatting.Hour24,
        'UTC'
      );
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      const migrateSql = sqls.find((s) => s.includes('to_char'))!;
      // 'M/D/YYYY HH:mm' → 'FMMM/FMDD/YYYY HH24:MI'
      expect(migrateSql).toContain('FMMM/FMDD/YYYY HH24:MI');
    });

    it('should use correct PostgreSQL format for European date + no time', () => {
      const formulaField = mkFormulaDateTimeField(
        DateFormattingPreset.European,
        TimeFormatting.None,
        'Europe/London'
      );
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      const migrateSql = sqls.find((s) => s.includes('to_char'))!;
      // 'D/M/YYYY' → 'FMDD/FMMM/YYYY'
      expect(migrateSql).toContain('FMDD/FMMM/YYYY');
      expect(migrateSql).not.toContain('HH');
    });

    it('should use zero-padded PostgreSQL format for DD/MM/YYYY date + no time', () => {
      const formulaField = mkFormulaDateTimeField(
        DateFormattingPreset.DDMMYYYY,
        TimeFormatting.None,
        'Europe/London'
      );
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      const migrateSql = sqls.find((s) => s.includes('to_char'))!;
      expect(migrateSql).toContain('DD/MM/YYYY');
      expect(migrateSql).not.toContain('FMDD');
      expect(migrateSql).not.toContain('HH');
    });

    it('quotes bracketed literals and leaves an unclosed bracket as text', () => {
      const formulaField = mkFormulaDateTimeField('[Year] YYYY [', TimeFormatting.None, 'UTC');
      const sqls = getConversionSqls(formulaField, mkTextField());

      const migrateSql = sqls.find((s) => s.includes('to_char'))!;
      expect(migrateSql).toContain('"Year" YYYY [');
    });

    it('should use text cast for string formula → text', () => {
      const formulaField = mkFormulaStringField();
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      // Should use temp column rename pattern
      expect(sqls[0]).toContain('RENAME COLUMN');
      // Should use ::text cast, not to_char
      const migrateSql = sqls.find((s) => s.includes('::text'));
      expect(migrateSql).toBeDefined();
      expect(sqls.find((s) => s.includes('to_char'))).toBeUndefined();
    });

    it('should use text cast for number formula → text', () => {
      const formulaField = mkFormulaNumberField();
      const textField = mkTextField();
      const sqls = getConversionSqls(formulaField, textField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('::text'));
      expect(migrateSql).toBeDefined();
      expect(sqls.find((s) => s.includes('to_char'))).toBeUndefined();
    });

    it('should directly copy number formula → number', () => {
      const formulaField = mkFormulaNumberField();
      const numField = mkNumField();
      const sqls = getConversionSqls(formulaField, numField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      // Should have a direct copy (no ::text cast, no to_char)
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_formula_src_'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).not.toContain('to_char');
      expect(migrateSql).not.toContain('::text');
    });

    it('should round and normalize number formula values to the valid rating range', () => {
      const formulaField = mkFormulaNumberField();
      const ratingField = mkRatField(5);
      const sqls = getConversionSqls(formulaField, ratingField);

      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_formula_src_'));
      expect(migrateSql).toContain('ROUND');
      expect(migrateSql).toContain('< 1 THEN NULL');
      expect(migrateSql).toContain('LEAST');
      expect(migrateSql).toContain('5');
    });

    it('should produce NULL for datetime formula → number (incompatible)', () => {
      const formulaField = mkFormulaDateTimeField();
      const numField = mkNumField();
      const sqls = getConversionSqls(formulaField, numField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      // No migration UPDATE should exist (returns null → column stays NULL)
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_formula_src_'));
      expect(migrateSql).toBeUndefined();
    });

    it('should directly copy datetime formula → date', () => {
      const formulaField = mkFormulaDateTimeField();
      const dateField = mkDateField();
      const sqls = getConversionSqls(formulaField, dateField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_formula_src_'));
      expect(migrateSql).toBeDefined();
      // timestamptz → timestamptz: direct copy, no format conversion
      expect(migrateSql).not.toContain('to_char');
    });

    it('should convert any non-null formula → checkbox as TRUE', () => {
      const formulaField = mkFormulaNumberField();
      const checkField = mkCheckField();
      const sqls = getConversionSqls(formulaField, checkField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('TRUE'));
      expect(migrateSql).toBeDefined();
    });

    it('should format datetime formula → singleSelect with to_char', () => {
      const formulaField = mkFormulaDateTimeField();
      const selField = mkSingleSelField();
      const sqls = getConversionSqls(formulaField, selField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('to_char'));
      expect(migrateSql).toBeDefined();
      // Should also generate select options
      const optionsSql = sqls.find((s) => s.includes('distinct_values'));
      expect(optionsSql).toBeDefined();
    });

    it('should wrap number formula → multipleSelect as jsonb array', () => {
      const formulaField = mkFormulaNumberField();
      const multiSelField = mkMultiSelField();
      const sqls = getConversionSqls(formulaField, multiSelField);

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('jsonb_build_array'));
      expect(migrateSql).toBeDefined();
    });
  });

  describe('rollup / conditional rollup → basic field', () => {
    const mkRollupNumberField = () => {
      const valuesField = createNumField(
        'rollupValuesNum',
        'Values',
        'fld_values_num'
      )._unsafeUnwrap();
      const field = createRollupField({
        id: FieldId.create(createValidFieldId('rollupNumeric'))._unsafeUnwrap(),
        name: FieldName.create('Rollup Number')._unsafeUnwrap(),
        config: RollupFieldConfig.create({
          linkFieldId: createValidFieldId('rollupLink'),
          foreignTableId: `tbl${'a'.repeat(16)}`,
          lookupFieldId: createValidFieldId('rollupLookup'),
        })._unsafeUnwrap(),
        expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
        valuesField,
      })._unsafeUnwrap();
      field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
      return field;
    };

    const mkRollupTextField = () => {
      const valuesField = createTextField(
        'rollupValuesText',
        'Values',
        'fld_values_txt'
      )._unsafeUnwrap();
      const field = createRollupField({
        id: FieldId.create(createValidFieldId('rollupTextual'))._unsafeUnwrap(),
        name: FieldName.create('Rollup Text')._unsafeUnwrap(),
        config: RollupFieldConfig.create({
          linkFieldId: createValidFieldId('rollupLink'),
          foreignTableId: `tbl${'a'.repeat(16)}`,
          lookupFieldId: createValidFieldId('rollupLookup'),
        })._unsafeUnwrap(),
        expression: RollupExpression.create('concatenate({values})')._unsafeUnwrap(),
        valuesField,
      })._unsafeUnwrap();
      field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
      return field;
    };

    const mkMultiValueRollupField = () => {
      const field = createRollupFieldPending({
        id: FieldId.create(createValidFieldId('rollupMulti'))._unsafeUnwrap(),
        name: FieldName.create('Rollup Multi')._unsafeUnwrap(),
        config: RollupFieldConfig.create({
          linkFieldId: createValidFieldId('rollupLink'),
          foreignTableId: `tbl${'a'.repeat(16)}`,
          lookupFieldId: createValidFieldId('rollupLookup'),
        })._unsafeUnwrap(),
        expression: RollupExpression.create('array_unique({values})')._unsafeUnwrap(),
        resultType: {
          cellValueType: CellValueType.number(),
          isMultipleCellValue: CellValueMultiplicity.multiple(),
        },
      })._unsafeUnwrap();
      field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
      return field;
    };

    const mkConditionalRollupNumberField = () => {
      const valuesField = createNumField(
        'condRollupValues',
        'Values',
        'fld_values_num'
      )._unsafeUnwrap();
      const field = createConditionalRollupField({
        id: FieldId.create(createValidFieldId('condRollup'))._unsafeUnwrap(),
        name: FieldName.create('Conditional Rollup')._unsafeUnwrap(),
        config: ConditionalRollupConfig.create({
          foreignTableId: `tbl${'a'.repeat(16)}`,
          lookupFieldId: createValidFieldId('condLookup'),
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [
                { fieldId: createValidFieldId('condFilter'), operator: 'is', value: 'Active' },
              ],
            },
          },
        })._unsafeUnwrap(),
        expression: RollupExpression.create('sum({values})')._unsafeUnwrap(),
        valuesField,
      })._unsafeUnwrap();
      field.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();
      return field;
    };

    const mkTextTarget = (seed: string) =>
      createTextField(seed, 'Target Text', DB_FIELD_NAME)._unsafeUnwrap();
    const mkNumberTarget = (seed: string) =>
      createNumField(seed, 'Target Number', DB_FIELD_NAME)._unsafeUnwrap();
    const mkCheckTarget = (seed: string) =>
      createCheckField(seed, 'Target Check', DB_FIELD_NAME)._unsafeUnwrap();

    const addColumnSql = (sqls: string[]) =>
      sqls.find((statement) => /add column/i.test(statement));

    it('should snapshot a number rollup before recreating the column (rollup → text)', () => {
      const sqls = getConversionSqls(mkRollupNumberField(), mkTextTarget('tgtRollupText'));

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(sqls[0]).toContain('__tmp_rollup_src_');
      expect(addColumnSql(sqls)).toBeDefined();

      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_rollup_src_'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain(`"${DB_FIELD_NAME}"`);
      expect(migrateSql).toContain('::text');
      expect(migrateSql).not.toContain('to_char');

      const lastSql = sqls[sqls.length - 1];
      expect(lastSql).toContain('DROP COLUMN IF EXISTS');
      expect(lastSql).toContain('__tmp_rollup_src_');
    });

    it('should copy a number rollup value directly when the target is number', () => {
      const sqls = getConversionSqls(mkRollupNumberField(), mkNumberTarget('tgtRollupNum'));

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(addColumnSql(sqls)).toBeDefined();
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_rollup_src_'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).not.toContain('::text');
      expect(migrateSql).not.toContain('to_char');
    });

    it('should snapshot a text rollup value (concatenate rollup → text)', () => {
      const sqls = getConversionSqls(mkRollupTextField(), mkTextTarget('tgtRollupText2'));

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(addColumnSql(sqls)).toBeDefined();
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_rollup_src_'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('::text');
    });

    it('should keep non-null rollup cells when the target is checkbox', () => {
      const sqls = getConversionSqls(mkRollupNumberField(), mkCheckTarget('tgtRollupCheck'));

      expect(addColumnSql(sqls)).toBeDefined();
      const migrateSql = sqls.find((s) => s.includes('TRUE'));
      expect(migrateSql).toBeDefined();
    });

    it('should migrate a conditional rollup through the same snapshot path', () => {
      const sqls = getConversionSqls(
        mkConditionalRollupNumberField(),
        mkTextTarget('tgtCondRollupText')
      );

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(sqls[0]).toContain('__tmp_conditionalRollup_src_');
      expect(addColumnSql(sqls)).toBeDefined();
      const migrateSql = sqls.find(
        (s) => s.includes('UPDATE') && s.includes('__tmp_conditionalRollup_src_')
      );
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('::text');
    });

    it('should join a multi-value rollup into text instead of assigning jsonb to a scalar column', () => {
      const sqls = getConversionSqls(mkMultiValueRollupField(), mkTextTarget('tgtMultiRollupText'));

      expect(sqls[0]).toContain('RENAME COLUMN');
      const migrateSql = sqls.find((s) => s.includes('UPDATE') && s.includes('__tmp_rollup_src_'));
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('jsonb_array_elements_text');
      expect(migrateSql).toContain("string_agg(value, ', '");
      expect(migrateSql).toContain("#>> '{}'");
    });

    it('should leave a multi-value rollup scalar target without a migration UPDATE', () => {
      const sqls = getConversionSqls(
        mkMultiValueRollupField(),
        mkNumberTarget('tgtMultiRollupNum')
      );

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(addColumnSql(sqls)).toBeDefined();
      expect(sqls.find((s) => s.includes('UPDATE'))).toBeUndefined();
      const lastSql = sqls[sqls.length - 1];
      expect(lastSql).toContain('DROP COLUMN IF EXISTS');
    });

    it('should keep the drop+create path for targets that cannot carry the value (rollup → link)', () => {
      const target = createLinkField({
        id: FieldId.create(createValidFieldId('tgtRollupLink'))._unsafeUnwrap(),
        name: FieldName.create('Target Link')._unsafeUnwrap(),
        config: LinkFieldConfig.create({
          relationship: LinkRelationship.manyOne().toString(),
          foreignTableId: `tbl${'b'.repeat(16)}`,
          lookupFieldId: createValidFieldId('tgtRollupLinkLookup'),
        })._unsafeUnwrap(),
      })._unsafeUnwrap() as LinkField;
      target
        .ensureDbConfig({
          baseId: BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap(),
          hostTableId: TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap(),
        })
        ._unsafeUnwrap();
      target.setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())._unsafeUnwrap();

      const sqls = getConversionSqls(mkRollupNumberField(), target);
      expect(sqls.join('\n')).not.toContain('__tmp_rollup_src_');
      expect(sqls.join('\n')).not.toContain('RENAME COLUMN');
    });
  });

  describe('lookup → basic field', () => {
    it('migrates scalar TEXT lookup storage without jsonb_typeof when multiplicity is unset', () => {
      const lookupField = LookupField.createPending({
        id: FieldId.create(createValidFieldId('lookSrc'))._unsafeUnwrap(),
        name: FieldName.create('Lookup Source')._unsafeUnwrap(),
        lookupOptions: LookupOptions.create({
          linkFieldId: createValidFieldId('linkSrc'),
          lookupFieldId: createValidFieldId('lookTgt'),
          foreignTableId: `tbl${'f'.repeat(16)}`,
        })._unsafeUnwrap(),
      })._unsafeUnwrap();
      lookupField
        .setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())
        ._unsafeUnwrap();
      lookupField.setDbFieldType(DbFieldType.rehydrate('TEXT')._unsafeUnwrap())._unsafeUnwrap();

      const sqls = getConversionSqls(lookupField, mkTextField());
      const migrateSql = sqls.find((statement) => statement.includes('UPDATE'));

      expect(sqls[0]).toContain('RENAME COLUMN');
      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('::text');
      expect(migrateSql).not.toContain('jsonb_typeof');
    });

    it('keeps the scalar path when multiplicity is explicitly false despite JSON storage', () => {
      // Single-valued lookups of JSON-object fields (user/link/attachment) persist
      // db_field_type = 'JSON' with is_multiple_cell_value = false; the explicit
      // override must win or the array path collapses the object to NULL.
      const lookupField = LookupField.createPending({
        id: FieldId.create(createValidFieldId('lookSgl'))._unsafeUnwrap(),
        name: FieldName.create('Single JSON Lookup')._unsafeUnwrap(),
        lookupOptions: LookupOptions.create({
          linkFieldId: createValidFieldId('linkSgl'),
          lookupFieldId: createValidFieldId('lookTgt'),
          foreignTableId: `tbl${'f'.repeat(16)}`,
        })._unsafeUnwrap(),
        isMultipleCellValue: false,
      })._unsafeUnwrap();
      lookupField
        .setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())
        ._unsafeUnwrap();
      lookupField.setDbFieldType(DbFieldType.rehydrate('JSON')._unsafeUnwrap())._unsafeUnwrap();

      const sqls = getConversionSqls(lookupField, mkTextField());
      const migrateSql = sqls.find((statement) => statement.includes('UPDATE'));

      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('::text');
      expect(migrateSql).not.toContain('jsonb_typeof');
    });

    it('keeps the array path when multiplicity is explicitly true despite scalar storage', () => {
      // Multi-valued autoNumber lookups reach the domain with a rewritten scalar
      // dbFieldType ('INTEGER') but an explicit is_multiple_cell_value = true.
      const lookupField = LookupField.createPending({
        id: FieldId.create(createValidFieldId('lookMul'))._unsafeUnwrap(),
        name: FieldName.create('Multi Scalar Lookup')._unsafeUnwrap(),
        lookupOptions: LookupOptions.create({
          linkFieldId: createValidFieldId('linkMul'),
          lookupFieldId: createValidFieldId('lookTgt'),
          foreignTableId: `tbl${'f'.repeat(16)}`,
        })._unsafeUnwrap(),
        isMultipleCellValue: true,
      })._unsafeUnwrap();
      lookupField
        .setDbFieldName(DbFieldName.rehydrate(DB_FIELD_NAME)._unsafeUnwrap())
        ._unsafeUnwrap();
      lookupField.setDbFieldType(DbFieldType.rehydrate('INTEGER')._unsafeUnwrap())._unsafeUnwrap();

      const sqls = getConversionSqls(lookupField, mkTextField());
      const migrateSql = sqls.find((statement) => statement.includes('UPDATE'));

      expect(migrateSql).toBeDefined();
      expect(migrateSql).toContain('jsonb_typeof');
    });
  });
});
