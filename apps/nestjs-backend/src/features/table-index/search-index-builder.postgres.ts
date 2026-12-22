/* eslint-disable regexp/no-unused-capturing-group */
/* eslint-disable sonarjs/no-duplicate-string */
import { createHash } from 'node:crypto';
import { assertNever, CellValueType, FieldType } from '@teable/core';
import type { ITableQueryIndexSpec } from '@teable/openapi';
import { IndexBuilderAbstract } from './index-abstract-builder';
import { dollarQuotePgBody, quotePgIdent, quotePgLiteral } from './pg-sql-quote';
import type { ITableIndexField } from './table-index-field';

// Split on the first dot, as v2 DbTableName.split does; a bare name is in public.
const splitDbTableName = (dbTableName: string): [schema: string, table: string] => {
  const dot = dbTableName.indexOf('.');
  return dot === -1
    ? ['public', dbTableName]
    : [dbTableName.slice(0, dot), dbTableName.slice(dot + 1)];
};

interface IPgIndex {
  schemaname: string;
  tablename: string;
  indexname: string;
  indexdef: string;
}

const QUERY_INDEX_NAME_PATTERN = /^idx_qry_[0-9a-f]{8}_([a-z][a-z0-9_]{0,31})$/;

const unSupportCellValueType = [CellValueType.Boolean];

/**
 * New `idx_trgm_*` indexes only cover singleLineText, longText, and string
 * formulas. Keep in sync with `isAllowedSubstringSearchIndexProjection` in
 * v2 SearchFieldTextShape.ts. Lookups reuse the inner `type`.
 */
const allowsSubstringTrgmIndex = (field: ITableIndexField): boolean => {
  if (field.isMultipleCellValue) {
    return false;
  }
  if (field.type === FieldType.Formula) {
    return field.cellValueType === CellValueType.String && !field.isStructuredCellValue;
  }
  return field.type === FieldType.SingleLineText || field.type === FieldType.LongText;
};

type ISearchIndexSpec =
  | {
      kind: 'btree';
      expression: string;
    }
  | {
      kind: 'trgm';
      expression: string;
    };

export class FieldFormatter {
  static getSearchableExpression(field: ITableIndexField, isArray = false): string | null {
    const { cellValueType, dbFieldName, options, isStructuredCellValue } = field;

    // base expression
    const baseExpression = (() => {
      switch (cellValueType) {
        case CellValueType.Number: {
          const precision =
            (options as { formatting?: { precision?: number } })?.formatting?.precision ?? 0;
          return `ROUND(value::numeric, ${precision})::text`;
        }
        case CellValueType.DateTime: {
          // date type not support full text search
          return null;
        }
        case CellValueType.Boolean: {
          // date type not support full text search
          return null;
        }
        case CellValueType.String: {
          if (isStructuredCellValue) {
            return `"${dbFieldName}"::jsonb #>> '{title}'`;
          }
          if (field.type === FieldType.LongText) {
            // chr(13) is carriage return, chr(10) is line feed, chr(9) is tab
            return `REPLACE(REPLACE(REPLACE(value, CHR(13), ' '::text), CHR(10), ' '::text), CHR(9), ' '::text)`;
          } else {
            return `value`;
          }
        }
        default:
          assertNever(cellValueType);
      }
    })();

    if (baseExpression === null) {
      return null;
    }

    // handle array type
    // gin cannot handle any sub-query, so we need to use array_to_string to convert array to stringZ
    if (isArray) {
      return `"${dbFieldName}"::text`;
    }

    // handle single value type
    return baseExpression.replaceAll('value', `"${dbFieldName}"`);
  }

  // expression for generating index
  static getIndexSpec(field: ITableIndexField): ISearchIndexSpec | null {
    if (field.cellValueType === CellValueType.DateTime) {
      if (field.isMultipleCellValue) {
        return null;
      }

      return {
        kind: 'btree',
        expression: `"${field.dbFieldName}"`,
      };
    }

    if (!allowsSubstringTrgmIndex(field)) {
      return null;
    }

    const expression = this.getSearchableExpression(field, field.isMultipleCellValue);
    if (!expression) {
      return null;
    }

    return {
      kind: 'trgm',
      expression,
    };
  }
}

export class IndexBuilderPostgres extends IndexBuilderAbstract {
  static readonly PG_MAX_INDEX_LEN = 63;
  static readonly DELIMITER_LEN = 3;

  private getIndexPrefix() {
    return `idx_trgm`;
  }

  private getIndexName(table: string, field: Pick<ITableIndexField, 'id' | 'dbFieldName'>): string {
    const { dbFieldName, id } = field;
    const prefix = this.getIndexPrefix();
    const maxTableDbNameLen =
      IndexBuilderPostgres.PG_MAX_INDEX_LEN -
      id.length -
      this.getIndexPrefix().length -
      IndexBuilderPostgres.DELIMITER_LEN;
    const tableDbNameLen = Math.min(maxTableDbNameLen, table.length);
    // 3 is space character
    const dbFieldNameLen =
      maxTableDbNameLen < table.length
        ? 0
        : IndexBuilderPostgres.PG_MAX_INDEX_LEN -
          id.length -
          this.getIndexPrefix().length -
          tableDbNameLen -
          IndexBuilderPostgres.DELIMITER_LEN;
    const abbDbFieldName = dbFieldName.slice(0, dbFieldNameLen);
    return `${prefix}_${table.slice(0, tableDbNameLen)}_${abbDbFieldName}_${id}`;
  }

  private getSearchFactor() {
    return this.getIndexPrefix();
  }

  createSingleIndexSql(dbTableName: string, field: ITableIndexField): string | null {
    const [schema, table] = splitDbTableName(dbTableName);
    const indexName = this.getIndexName(table, field);
    const indexSpec = FieldFormatter.getIndexSpec(field);
    if (indexSpec === null) {
      return null;
    }

    const target = `${quotePgIdent(indexName)} ON ${quotePgIdent(schema)}.${quotePgIdent(table)}`;
    if (indexSpec.kind === 'btree') {
      return `CREATE INDEX IF NOT EXISTS ${target} USING btree (${indexSpec.expression})`;
    }

    return `CREATE INDEX IF NOT EXISTS ${target} USING gin ((${indexSpec.expression}) gin_trgm_ops)`;
  }

  getDropIndexSql(dbTableName: string): string {
    const [schema, table] = splitDbTableName(dbTableName);
    return this.getDropIndexesLikeSql(schema, table, `${this.getSearchFactor()}%`);
  }

  private getDropIndexesLikeSql(schema: string, table: string, indexNamePattern: string): string {
    const body = `
      DECLARE
        _index record;
      BEGIN
        FOR _index IN
          SELECT schemaname, indexname
          FROM pg_indexes
          WHERE schemaname = ${quotePgLiteral(schema)}
          AND tablename = ${quotePgLiteral(table)}
          AND indexname LIKE ${quotePgLiteral(indexNamePattern)}
        LOOP
          EXECUTE format('DROP INDEX IF EXISTS %I.%I', _index.schemaname, _index.indexname);
        END LOOP;
      END
    `;
    return `DO ${dollarQuotePgBody(body)};`;
  }

  getCreateIndexSql(dbTableName: string, searchFields: ITableIndexField[]): string[] {
    const fieldSql = searchFields
      .filter(({ cellValueType }) => !unSupportCellValueType.includes(cellValueType))
      .map((field) => {
        return this.createSingleIndexSql(dbTableName, field);
      })
      .filter((sql): sql is string => sql !== null);

    // Install shared extensions outside a space's internal schema. Scoped BYODB
    // transactions put that schema first on search_path, so omitting WITH SCHEMA
    // would make the first space own pg_trgm and hide its operator classes from
    // every other space using the same database.
    fieldSql.unshift(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;`);
    return fieldSql;
  }

  getExistTableIndexSql(dbTableName: string): string {
    const [schema, table] = splitDbTableName(dbTableName);
    const searchFactor = this.getSearchFactor();
    return `
      SELECT EXISTS (
        SELECT 1
        FROM pg_indexes
        WHERE schemaname = ${quotePgLiteral(schema)}
        AND tablename = ${quotePgLiteral(table)}
        AND indexname LIKE ${quotePgLiteral(`${searchFactor}%`)}
      )`;
  }

  getDeleteSingleIndexSql(dbTableName: string, field: ITableIndexField): string {
    const [schema, table] = splitDbTableName(dbTableName);
    const indexName = this.getIndexName(table, field);

    return `DROP INDEX IF EXISTS ${quotePgIdent(schema)}.${quotePgIdent(indexName)}`;
  }

  getUpdateSingleIndexNameSql(
    dbTableName: string,
    oldField: Pick<ITableIndexField, 'id' | 'dbFieldName'>,
    newField: Pick<ITableIndexField, 'id' | 'dbFieldName'>
  ): string {
    const [schema, table] = splitDbTableName(dbTableName);
    const oldIndexName = this.getIndexName(table, oldField);
    const newIndexName = this.getIndexName(table, newField);

    return `
      ALTER INDEX IF EXISTS ${quotePgIdent(schema)}.${quotePgIdent(oldIndexName)}
      RENAME TO ${quotePgIdent(newIndexName)}
    `;
  }

  getIndexInfoSql(dbTableName: string): string {
    const [schema, table] = splitDbTableName(dbTableName);
    const searchFactor = this.getSearchFactor();
    // Cast pg_catalog `name` columns to text: scoped data-db clients run raw
    // queries through @prisma/adapter-pg, which cannot deserialize `name`.
    return `
      SELECT schemaname::text, tablename::text, indexname::text, indexdef
      FROM pg_indexes
      WHERE schemaname = ${quotePgLiteral(schema)}
      AND tablename = ${quotePgLiteral(table)}
      AND indexname like ${quotePgLiteral(`${searchFactor}%`)}`;
  }

  private getQueryIndexPrefix() {
    return 'idx_qry';
  }

  getQueryIndexName(
    tableId: string,
    indexId: string,
    unavailableNames?: ReadonlySet<string>
  ): string {
    const prefix = this.getQueryIndexPrefix();
    const safeId = indexId.toLowerCase();
    for (let attempt = 0; ; attempt++) {
      const seed = attempt === 0 ? tableId : `${tableId}:${attempt}`;
      const tableHash = createHash('sha1').update(seed).digest('hex').slice(0, 8);
      const name = `${prefix}_${tableHash}_${safeId}`;
      if (!unavailableNames?.has(name)) return name;
    }
  }

  getQueryIndexId(indexName: string): string | undefined {
    return QUERY_INDEX_NAME_PATTERN.exec(indexName)?.[1];
  }

  getQueryIndexInfoSql(dbTableName: string): string {
    const [schema, table] = splitDbTableName(dbTableName);
    return `
      SELECT indexname::text
      FROM pg_indexes
      WHERE schemaname = ${quotePgLiteral(schema)}
      AND tablename = ${quotePgLiteral(table)}
      AND indexname LIKE ${quotePgLiteral(`${this.getQueryIndexPrefix()}_%`)}`;
  }

  getDropQueryIndexesSql(dbTableName: string): string {
    const [schema, table] = splitDbTableName(dbTableName);
    return this.getDropIndexesLikeSql(schema, table, `${this.getQueryIndexPrefix()}_%`);
  }

  createQueryIndexSql(
    dbTableName: string,
    index: ITableQueryIndexSpec,
    fieldNamesById: Map<string, string>,
    tableId: string,
    indexName = this.getQueryIndexName(tableId, index.id)
  ): string {
    const [schema, table] = splitDbTableName(dbTableName);
    const columns = index.columns.map((column) => {
      const fieldIds = column.kind === 'field' ? [column.fieldId] : column.fieldIds;
      const expressions = fieldIds.map((fieldId) => {
        const fieldName = fieldNamesById.get(fieldId);
        if (!fieldName) {
          throw new Error(`Unknown field for query index: ${fieldId}`);
        }
        return `"${fieldName}"`;
      });
      const expression =
        column.kind === 'field' ? expressions[0]! : `COALESCE(${expressions.join(', ')})`;
      const direction = column.direction === 'desc' ? 'DESC' : 'ASC';
      const nulls =
        column.kind === 'field' && column.nulls ? ` NULLS ${column.nulls.toUpperCase()}` : '';
      return `${expression} ${direction}${nulls}`;
    });
    return `CREATE INDEX IF NOT EXISTS ${quotePgIdent(indexName)} ON ${quotePgIdent(schema)}.${quotePgIdent(table)} USING btree (${columns.join(', ')})`;
  }

  getAbnormalIndex(dbTableName: string, fields: ITableIndexField[], existingIndex: IPgIndex[]) {
    const [, table] = splitDbTableName(dbTableName);
    const expectExistIndex = fields
      .filter(({ cellValueType }) => !unSupportCellValueType.includes(cellValueType))
      .filter((field) => this.createSingleIndexSql(dbTableName, field) !== null)
      .map((field) => this.getIndexName(table, field));

    // 1: find the lack or redundant index
    const lackingIndex = expectExistIndex.filter(
      (idxName) => !existingIndex.map((idx) => idx.indexname).includes(idxName)
    );
    const redundantIndex = existingIndex
      .map((idx) => idx.indexname)
      .filter((idxName) => !expectExistIndex.includes(idxName));

    const diffIndex = [...new Set([...redundantIndex, ...lackingIndex])];

    if (diffIndex.length) {
      return diffIndex.map((idxName) => ({ indexName: idxName }));
    }

    // 2: find the abnormal index definition
    const expectIndexDef = fields
      .filter(({ cellValueType }) => !unSupportCellValueType.includes(cellValueType))
      .flatMap((f) => {
        const indexDef = this.createSingleIndexSql(dbTableName, f);
        return indexDef
          ? [
              {
                indexName: this.getIndexName(table, f),
                indexDef,
              },
            ]
          : [];
      });

    return expectIndexDef
      .filter(({ indexDef }) => {
        const existIndex = existingIndex.map((idx) =>
          idx.indexdef
            .toLowerCase()
            .replace(/[()\s"']/g, '')
            .replace(/::(jsonb|text\[\]|text)/g, '')
        );
        return !existIndex.includes(
          indexDef
            .toLowerCase()
            .replace(/[()\s"']/g, '')
            .replace(/::(jsonb|text\[\]|text)/g, '')
            .replaceAll('ifnotexists', '')
        );
      })
      .map(({ indexName }) => ({
        indexName,
      }));
  }
}
