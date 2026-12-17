import type {
  DriverClient,
  FieldCore,
  FieldType,
  IFilter,
  ILinkFieldOptions,
  ISortItem,
} from '@teable/core';
import type { IAggregationField } from '@teable/openapi';
import type { Knex } from 'knex';
import type {
  IRecordQueryAggregateContext,
  IRecordQueryFilterContext,
  IRecordQueryGroupContext,
  IRecordQuerySortContext,
} from '../features/record/query-builder/record-query-builder.interface';
import type { IndexBuilderAbstract } from '../features/table-index/index-abstract-builder';
import type { IAggregationQueryInterface } from './aggregation-query/aggregation-query.interface';
import type { BaseQueryAbstract } from './base-query/abstract';
import type { DuplicateAttachmentTableQueryAbstract } from './duplicate-table/duplicate-attachment-table-query.abstract';
import type { IFilterQueryInterface } from './filter-query/filter-query.interface';
import type { IGroupQueryExtra, IGroupQueryInterface } from './group-query/group-query.interface';
import type { IntegrityQueryAbstract } from './integrity-query/abstract';
import type { ISortQueryInterface } from './sort-query/sort-query.interface';

export type IFilterQueryExtra = {
  withUserId?: string;

  [key: string]: unknown;
};

export type ISortQueryExtra = {
  [key: string]: unknown;
};

export type IAggregationQueryExtra = { filter?: IFilter; groupBy?: string[] } & IFilterQueryExtra;

export type IRawQueryExecutor = {
  $queryRawUnsafe<T = unknown>(query: string, ...args: unknown[]): Promise<T>;
};

export type ILinkForeignKeySchemaOptions = Pick<
  ILinkFieldOptions,
  'relationship' | 'fkHostTableName' | 'selfKeyName' | 'foreignKeyName' | 'isOneWay'
>;

export interface IDbProvider {
  driver: DriverClient;

  createSchema(schemaName: string): string[] | undefined;

  dropSchema(schemaName: string): string | undefined;

  /**
   * Move a physical table (with its indexes, constraints and owned sequences)
   * into another schema. Both arguments are schema-qualified names whose table
   * part must match; only the schema changes.
   */
  setTableSchema(oldTableName: string, newTableName: string): string;

  getForeignKeysInfo(dbTableName: string): string;

  dropTable(tableName: string): string;

  // sql response format: { name: string }[], name for columnName.
  columnInfo(tableName: string): string;

  checkColumnExist(
    tableName: string,
    columnName: string,
    prisma: IRawQueryExecutor
  ): Promise<boolean>;

  checkTableExist(tableName: string): string;

  createLinkForeignKeySchema(
    options: ILinkForeignKeySchemaOptions,
    dbTableName: string,
    foreignDbTableName: string
  ): string[];

  splitTableName(tableName: string): string[];

  joinDbTableName(schemaName: string, dbTableName: string): string;

  aggregationQuery(
    originQueryBuilder: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    aggregationFields?: IAggregationField[],
    extra?: IAggregationQueryExtra,
    context?: IRecordQueryAggregateContext
  ): IAggregationQueryInterface;

  filterQuery(
    originKnex: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    filter?: IFilter,
    extra?: IFilterQueryExtra,
    context?: IRecordQueryFilterContext
  ): IFilterQueryInterface;

  sortQuery(
    originKnex: Knex.QueryBuilder,
    fields?: { [fieldId: string]: FieldCore },
    sortObjs?: ISortItem[],
    extra?: ISortQueryExtra,
    context?: IRecordQuerySortContext
  ): ISortQueryInterface;

  groupQuery(
    originKnex: Knex.QueryBuilder,
    fieldMap?: { [fieldId: string]: FieldCore },
    groupFieldIds?: string[],
    extra?: IGroupQueryExtra,
    context?: IRecordQueryGroupContext
  ): IGroupQueryInterface;

  searchIndex(): IndexBuilderAbstract;

  duplicateAttachmentTableQuery(
    queryBuilder: Knex.QueryBuilder
  ): DuplicateAttachmentTableQueryAbstract;

  baseQuery(): BaseQueryAbstract;

  integrityQuery(): IntegrityQueryAbstract;

  optionsQuery(type: FieldType, optionsKey: string, value: string): string;

  searchBuilder(qb: Knex.QueryBuilder, search: [string, string][]): Knex.QueryBuilder;

  getTableIndexes(dbTableName: string): string;
}
