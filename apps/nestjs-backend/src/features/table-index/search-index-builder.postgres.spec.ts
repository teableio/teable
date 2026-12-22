import { CellValueType, FieldType } from '@teable/core';
import type { IFieldInstance } from '../field/model/factory';
import { FieldFormatter, IndexBuilderPostgres } from './search-index-builder.postgres';

describe('FieldFormatter', () => {
  it('does not expose trigram search expressions for date fields, but still builds a btree index spec', () => {
    const field = {
      cellValueType: CellValueType.DateTime,
      dbFieldName: 'Due_Date',
      isMultipleCellValue: false,
      isStructuredCellValue: false,
      options: {
        formatting: {
          timeZone: 'Asia/Singapore',
        },
      },
      type: FieldType.Date,
    } as IFieldInstance;

    expect(FieldFormatter.getSearchableExpression(field)).toBeNull();
    expect(FieldFormatter.getIndexSpec(field)).toEqual({
      kind: 'btree',
      expression: '"Due_Date"',
    });
  });

  it.each([
    {
      name: 'number',
      field: {
        type: FieldType.Number,
        cellValueType: CellValueType.Number,
        dbFieldName: 'Amount',
      },
    },
    {
      name: 'rating',
      field: {
        type: FieldType.Rating,
        cellValueType: CellValueType.Number,
        dbFieldName: 'Score',
      },
    },
    {
      name: 'single select',
      field: {
        type: FieldType.SingleSelect,
        cellValueType: CellValueType.String,
        dbFieldName: 'Status',
      },
    },
    {
      name: 'attachment',
      field: {
        type: FieldType.Attachment,
        cellValueType: CellValueType.String,
        dbFieldName: 'Files',
        isMultipleCellValue: true,
        isStructuredCellValue: true,
      },
    },
    {
      name: 'lookup attachment',
      field: {
        type: FieldType.Attachment,
        cellValueType: CellValueType.String,
        dbFieldName: 'Lookup_Files',
        isLookup: true,
        isMultipleCellValue: true,
        isStructuredCellValue: true,
      },
    },
    {
      name: 'user',
      field: {
        type: FieldType.User,
        cellValueType: CellValueType.String,
        dbFieldName: 'Owner',
        isStructuredCellValue: true,
      },
    },
    {
      name: 'link',
      field: {
        type: FieldType.Link,
        cellValueType: CellValueType.String,
        dbFieldName: 'Related',
        isStructuredCellValue: true,
      },
    },
    {
      name: 'number formula',
      field: {
        type: FieldType.Formula,
        cellValueType: CellValueType.Number,
        dbFieldName: 'Amount_Formula',
      },
    },
  ])('does not build a trigram index for $name', ({ field }) => {
    expect(
      FieldFormatter.getIndexSpec({
        isMultipleCellValue: false,
        isStructuredCellValue: false,
        options: {},
        ...field,
      } as IFieldInstance)
    ).toBeNull();
  });

  it('still builds a trigram index for single line text', () => {
    expect(
      FieldFormatter.getIndexSpec({
        type: FieldType.SingleLineText,
        cellValueType: CellValueType.String,
        dbFieldName: 'Title',
        isMultipleCellValue: false,
        isStructuredCellValue: false,
      } as IFieldInstance)
    ).toEqual({
      kind: 'trgm',
      expression: '"Title"',
    });
  });

  it('still builds a trigram index for string formulas', () => {
    expect(
      FieldFormatter.getIndexSpec({
        type: FieldType.Formula,
        cellValueType: CellValueType.String,
        dbFieldName: 'Title_Formula',
        isMultipleCellValue: false,
        isStructuredCellValue: false,
      } as IFieldInstance)
    ).toEqual({
      kind: 'trgm',
      expression: '"Title_Formula"',
    });
  });

  it('keeps ILIKE expressions for rejected types without indexing them', () => {
    const field = {
      type: FieldType.Number,
      cellValueType: CellValueType.Number,
      dbFieldName: 'Amount',
      isMultipleCellValue: false,
      isStructuredCellValue: false,
      options: { formatting: { precision: 2 } },
    } as IFieldInstance;

    expect(FieldFormatter.getSearchableExpression(field)).toBe('ROUND("Amount"::numeric, 2)::text');
    expect(FieldFormatter.getIndexSpec(field)).toBeNull();
  });

  it('creates a btree index sql for single datetime fields', () => {
    const builder = new IndexBuilderPostgres();
    const field = {
      id: 'fldDateField000001',
      cellValueType: CellValueType.DateTime,
      dbFieldName: 'Due_Date',
      isMultipleCellValue: false,
      isStructuredCellValue: false,
      options: {
        formatting: {
          timeZone: 'Asia/Singapore',
        },
      },
      type: FieldType.Date,
    } as IFieldInstance;

    expect(builder.createSingleIndexSql('base_table.records', field)).toContain(
      'ON "base_table"."records" USING btree ("Due_Date")'
    );
    expect(builder.createSingleIndexSql('base_table.records', field)).not.toContain('gin_trgm_ops');
  });

  it('installs pg_trgm in the shared public schema', () => {
    const builder = new IndexBuilderPostgres();

    expect(builder.getCreateIndexSql('base_table.records', [])).toEqual([
      'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;',
    ]);
  });

  it('casts pg_indexes name columns to text and scopes index info to the table schema', () => {
    const builder = new IndexBuilderPostgres();

    const sql = builder.getIndexInfoSql('base_table.records');

    expect(sql).toContain('schemaname::text, tablename::text, indexname::text, indexdef');
    expect(sql).not.toContain('SELECT *');
    expect(sql).toContain(`schemaname = 'base_table'`);
    expect(sql).toContain(`tablename = 'records'`);
  });
  it('splits a stored table name on its first dot and puts a bare one in public', () => {
    const builder = new IndexBuilderPostgres();

    const bare = builder.getIndexInfoSql('records');
    expect(bare).toContain(`schemaname = 'public'`);
    expect(bare).toContain(`tablename = 'records'`);
    const dotted = builder.getQueryIndexInfoSql('base_table.records.v2');
    expect(dotted).toContain(`schemaname = 'base_table'`);
    expect(dotted).toContain(`tablename = 'records.v2'`);
  });

  describe('a stored table name with quotes in it', () => {
    const crafted = `base_table.t'$$"; x`;
    const builder = new IndexBuilderPostgres();
    const field = {
      id: 'fldDateField000001',
      cellValueType: CellValueType.DateTime,
      dbFieldName: 'Due_Date',
      isMultipleCellValue: false,
      isStructuredCellValue: false,
      options: {},
      type: FieldType.Date,
    } as IFieldInstance;

    it('stays one quoted identifier in index DDL', () => {
      expect(builder.createSingleIndexSql(crafted, field)).toContain(
        `ON "base_table"."t'$$""; x" USING btree`
      );
      expect(builder.getDeleteSingleIndexSql(`"evil.records`, field)).toMatch(
        /^DROP INDEX IF EXISTS """evil"\."idx_trgm_/
      );
    });

    it('stays one string literal in index lookups', () => {
      const sql = builder.getIndexInfoSql(crafted);
      expect(sql).toContain(`tablename = 't''$$"; x'`);
      expect(builder.getExistTableIndexSql(crafted)).toContain(`tablename = 't''$$"; x'`);
    });

    it('cannot close the DO block that drops indexes', () => {
      for (const sql of [
        builder.getDropIndexSql(crafted),
        builder.getDropQueryIndexesSql(crafted),
      ]) {
        const tag = /^DO (\$do\d*\$)/.exec(sql)?.[1];
        expect(tag).toBeDefined();
        expect(tag).not.toBe('$$');
        // The tag opens and closes the body and appears nowhere else.
        expect(sql.split(tag!)).toHaveLength(3);
        expect(sql.trimEnd().endsWith(`${tag};`)).toBe(true);
        expect(sql).toContain(`tablename = 't''$$"; x'`);
        expect(sql).toContain("format('DROP INDEX IF EXISTS %I.%I'");
      }
    });

    it('picks another DO tag when the name contains the default one', () => {
      const sql = builder.getDropIndexSql(`base_table.t$do$`);
      expect(sql.startsWith('DO $do0$')).toBe(true);
    });
  });
});
