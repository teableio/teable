/* eslint-disable sonarjs/no-duplicate-string */
import type { FieldCore, FieldType, IFilter, ISortItem } from '@teable/core';
import { DriverClient, Relationship } from '@teable/core';
import type { IAggregationField } from '@teable/openapi';
import type { Knex } from 'knex';
import type {
  IRecordQueryAggregateContext,
  IRecordQueryFilterContext,
  IRecordQueryGroupContext,
  IRecordQuerySortContext,
} from '../features/record/query-builder/record-query-builder.interface';
import { IndexBuilderPostgres } from '../features/table-index/search-index-builder.postgres';
import type { IAggregationQueryInterface } from './aggregation-query/aggregation-query.interface';
import { AggregationQueryPostgres } from './aggregation-query/postgres/aggregation-query.postgres';
import type { BaseQueryAbstract } from './base-query/abstract';
import { BaseQueryPostgres } from './base-query/base-query.postgres';
import type {
  IAggregationQueryExtra,
  IDbProvider,
  IFilterQueryExtra,
  ILinkForeignKeySchemaOptions,
  IRawQueryExecutor,
  ISortQueryExtra,
} from './db.provider.interface';
import { DuplicateAttachmentTableQueryPostgres } from './duplicate-table/duplicate-attachment-table-query.postgres';
import type { IFilterQueryInterface } from './filter-query/filter-query.interface';
import { FilterQueryPostgres } from './filter-query/postgres/filter-query.postgres';
import type { IGroupQueryExtra, IGroupQueryInterface } from './group-query/group-query.interface';
import { GroupQueryPostgres } from './group-query/group-query.postgres';
import type { IntegrityQueryAbstract } from './integrity-query/abstract';
import { IntegrityQueryPostgres } from './integrity-query/integrity-query.postgres';
import { SortQueryPostgres } from './sort-query/postgres/sort-query.postgres';
import type { ISortQueryInterface } from './sort-query/sort-query.interface';

function buildPostgresLinkForeignKeySchema(
  knex: Knex,
  options: ILinkForeignKeySchemaOptions,
  dbTableName: string,
  foreignDbTableName: string
): Knex.SchemaBuilder {
  const { relationship, fkHostTableName, selfKeyName, foreignKeyName, isOneWay } = options;
  let schema: Knex.SchemaBuilder;

  switch (relationship) {
    case Relationship.ManyMany:
      schema = knex.schema.createTable(fkHostTableName, (table) => {
        table.increments('__id').primary();
        table
          .string(selfKeyName)
          .references('__id')
          .inTable(dbTableName)
          .withKeyName(`fk_${selfKeyName}`);
        table
          .string(foreignKeyName)
          .references('__id')
          .inTable(foreignDbTableName)
          .withKeyName(`fk_${foreignKeyName}`);
        table.integer('__order').nullable();
      });
      break;
    case Relationship.ManyOne:
      schema = knex.schema.alterTable(fkHostTableName, (table) => {
        table
          .string(foreignKeyName)
          .references('__id')
          .inTable(foreignDbTableName)
          .withKeyName(`fk_${foreignKeyName}`);
        table.integer(`${foreignKeyName}_order`).nullable();
      });
      break;
    case Relationship.OneMany:
      if (isOneWay) {
        schema = knex.schema.createTable(fkHostTableName, (table) => {
          table.increments('__id').primary();
          table
            .string(selfKeyName)
            .references('__id')
            .inTable(dbTableName)
            .withKeyName(`fk_${selfKeyName}`);
          table.string(foreignKeyName).references('__id').inTable(foreignDbTableName);
          table.unique([selfKeyName, foreignKeyName], {
            indexName: `index_${selfKeyName}_${foreignKeyName}`,
          });
        });
      } else {
        schema = knex.schema.alterTable(fkHostTableName, (table) => {
          table
            .string(selfKeyName)
            .references('__id')
            .inTable(dbTableName)
            .withKeyName(`fk_${selfKeyName}`);
          table.integer(`${selfKeyName}_order`).nullable();
        });
      }
      break;
    case Relationship.OneOne:
      if (foreignKeyName === '__id') {
        throw new Error('can not use __id for foreignKeyName');
      }
      schema = knex.schema.alterTable(fkHostTableName, (table) => {
        table.string(foreignKeyName).references('__id').inTable(foreignDbTableName);
        table.unique([foreignKeyName], {
          indexName: `index_${foreignKeyName}`,
        });
        table.integer(`${foreignKeyName}_order`).nullable();
      });
      break;
    default:
      throw new Error('alterTableSchema is undefined');
  }

  return schema;
}

export class PostgresProvider implements IDbProvider {
  constructor(private readonly knex: Knex) {}

  driver = DriverClient.Pg;

  createSchema(schemaName: string) {
    return [
      this.knex.raw(`create schema if not exists ??`, [schemaName]).toQuery(),
      this.knex.raw(`revoke all on schema ?? from public`, [schemaName]).toQuery(),
    ];
  }

  dropSchema(schemaName: string): string {
    return this.knex.raw(`DROP SCHEMA IF EXISTS ?? CASCADE`, [schemaName]).toQuery();
  }

  setTableSchema(oldTableName: string, newTableName: string): string {
    const [oldSchema, oldName] = this.splitTableName(oldTableName);
    const [newSchema, newName] = this.splitTableName(newTableName);
    if (oldName !== newName) {
      throw new Error(
        `setTableSchema only changes the schema: ${oldTableName} -> ${newTableName} renames the table`
      );
    }
    return this.knex
      .raw('ALTER TABLE ??.?? SET SCHEMA ??', [oldSchema, oldName, newSchema])
      .toQuery();
  }

  getForeignKeysInfo(dbTableName: string) {
    const [schemaName, tableName] = this.splitTableName(dbTableName);
    // Anchor on pg_constraint.conrelid (the exact constrained table). Constraint
    // names are unique per table, not per schema, so information_schema joins on
    // (constraint_name, table_schema) fan out whenever two tables in one schema
    // hold a same-named FK (e.g. v2's `fk_{column}` naming): the duplicate/import
    // drop phase then issued the same DROP CONSTRAINT twice and died with PG
    // 42704, and the rebuild phase read a polluted referenced column/delete rule.
    // Teable FKs are single-column, so conkey[1]/confkey[1] keep the established
    // one-row-per-constraint contract.
    return this.knex
      .raw(
        `
      SELECT con.conname    AS constraint_name,
             src_att.attname AS column_name,
             ref_nsp.nspname AS referenced_table_schema,
             ref_rel.relname AS referenced_table_name,
             ref_att.attname AS referenced_column_name,
             CASE con.confdeltype
               WHEN 'a' THEN 'NO ACTION'
               WHEN 'r' THEN 'RESTRICT'
               WHEN 'c' THEN 'CASCADE'
               WHEN 'n' THEN 'SET NULL'
               WHEN 'd' THEN 'SET DEFAULT'
             END AS delete_rule
FROM pg_constraint con
         JOIN pg_class src_rel
              ON src_rel.oid = con.conrelid
         JOIN pg_namespace src_nsp
              ON src_nsp.oid = src_rel.relnamespace
         JOIN pg_attribute src_att
              ON src_att.attrelid = con.conrelid
                  AND src_att.attnum = con.conkey[1]
         JOIN pg_class ref_rel
              ON ref_rel.oid = con.confrelid
         JOIN pg_namespace ref_nsp
              ON ref_nsp.oid = ref_rel.relnamespace
         JOIN pg_attribute ref_att
              ON ref_att.attrelid = con.confrelid
                  AND ref_att.attnum = con.confkey[1]
WHERE con.contype = 'f'
  AND src_nsp.nspname = ?
  AND src_rel.relname = ?;
      `,
        [schemaName, tableName]
      )
      .toQuery();
  }

  dropTable(tableName: string): string {
    return this.knex.raw('DROP TABLE IF EXISTS ?? CASCADE', [tableName]).toQuery();
  }

  async checkColumnExist(
    tableName: string,
    columnName: string,
    prisma: IRawQueryExecutor
  ): Promise<boolean> {
    const [schemaName, dbTableName] = this.splitTableName(tableName);
    const sql = this.knex
      .raw(
        'SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?) AS exists',
        [schemaName, dbTableName, columnName]
      )
      .toQuery();
    const res = await prisma.$queryRawUnsafe<{ exists: boolean }[]>(sql);
    return res[0].exists;
  }

  checkTableExist(tableName: string): string {
    const [schemaName, dbTableName] = this.splitTableName(tableName);
    return this.knex
      .raw(
        'SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = ? AND table_name = ?) AS exists',
        [schemaName, dbTableName]
      )
      .toQuery();
  }

  columnInfo(tableName: string): string {
    const [schemaName, dbTableName] = tableName.split('.');
    return this.knex
      .select({
        name: 'column_name',
      })
      .from('information_schema.columns')
      .where({
        table_schema: schemaName,
        table_name: dbTableName,
      })
      .toQuery();
  }

  createLinkForeignKeySchema(
    options: ILinkForeignKeySchemaOptions,
    dbTableName: string,
    foreignDbTableName: string
  ): string[] {
    return buildPostgresLinkForeignKeySchema(this.knex, options, dbTableName, foreignDbTableName)
      .toSQL()
      .map(({ sql }) => sql);
  }

  splitTableName(tableName: string): string[] {
    return tableName.split('.');
  }

  joinDbTableName(schemaName: string, dbTableName: string) {
    return `${schemaName}.${dbTableName}`;
  }

  aggregationQuery(
    originQueryBuilder: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    aggregationFields?: IAggregationField[],
    extra?: IAggregationQueryExtra,
    context?: IRecordQueryAggregateContext
  ): IAggregationQueryInterface {
    return new AggregationQueryPostgres(
      this.knex,
      originQueryBuilder,
      fields,
      aggregationFields,
      extra,
      context
    );
  }

  filterQuery(
    originQueryBuilder: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    filter?: IFilter,
    extra?: IFilterQueryExtra,
    context?: IRecordQueryFilterContext
  ): IFilterQueryInterface {
    return new FilterQueryPostgres(originQueryBuilder, fields, filter, extra, this, context);
  }

  sortQuery(
    originQueryBuilder: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    sortObjs?: ISortItem[],
    extra?: ISortQueryExtra,
    context?: IRecordQuerySortContext
  ): ISortQueryInterface {
    return new SortQueryPostgres(this.knex, originQueryBuilder, fields, sortObjs, extra, context);
  }

  groupQuery(
    originQueryBuilder: Knex.QueryBuilder,
    fieldMap?: { [fieldId: string]: FieldCore },
    groupFieldIds?: string[],
    extra?: IGroupQueryExtra,
    context?: IRecordQueryGroupContext
  ): IGroupQueryInterface {
    return new GroupQueryPostgres(
      this.knex,
      originQueryBuilder,
      fieldMap,
      groupFieldIds,
      extra,
      context
    );
  }

  searchIndex() {
    return new IndexBuilderPostgres();
  }

  duplicateAttachmentTableQuery(queryBuilder: Knex.QueryBuilder) {
    return new DuplicateAttachmentTableQueryPostgres(queryBuilder);
  }

  baseQuery(): BaseQueryAbstract {
    return new BaseQueryPostgres(this.knex);
  }

  integrityQuery(): IntegrityQueryAbstract {
    return new IntegrityQueryPostgres(this.knex);
  }

  optionsQuery(type: FieldType, optionsKey: string, value: string): string {
    return this.knex('field')
      .select({
        tableId: 'table_id',
        id: 'id',
        name: 'name',
        description: 'description',
        notNull: 'not_null',
        unique: 'unique',
        isPrimary: 'is_primary',
        dbFieldName: 'db_field_name',
        isComputed: 'is_computed',
        isPending: 'is_pending',
        hasError: 'has_error',
        dbFieldType: 'db_field_type',
        isMultipleCellValue: 'is_multiple_cell_value',
        isLookup: 'is_lookup',
        lookupOptions: 'lookup_options',
        type: 'type',
        options: 'options',
        cellValueType: 'cell_value_type',
      })
      .whereNull('deleted_time')
      .whereNull('is_lookup')
      .whereRaw(`options::json->>'${optionsKey}' = ?`, [value])
      .where('type', type)
      .toQuery();
  }

  searchBuilder(qb: Knex.QueryBuilder, search: [string, string][]): Knex.QueryBuilder {
    return qb.where((builder) => {
      search.forEach(([field, value]) => {
        builder.orWhere(field, 'ilike', `%${value}%`);
      });
    });
  }

  getTableIndexes(dbTableName: string): string {
    const [, tableName] = this.splitTableName(dbTableName);
    return this.knex
      .raw(
        `
        SELECT
    i.relname AS name,
    ix.indisunique AS "isUnique",
    CAST(jsonb_agg(a.attname ORDER BY u.attposition) AS TEXT) AS columns
FROM
    pg_class t,
    pg_class i,
    pg_index ix,
    pg_attribute a,
    unnest(ix.indkey) WITH ORDINALITY u(attnum, attposition)
WHERE
    t.oid = ix.indrelid
    AND i.oid = ix.indexrelid
    AND a.attrelid = t.oid
    AND a.attnum = u.attnum
    AND t.relname = ?
GROUP BY
    i.relname,
    ix.indisunique,
    ix.indisprimary
ORDER BY
    i.relname;
      `,
        [tableName]
      )
      .toQuery();
  }
}
