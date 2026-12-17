import type { FieldCore } from '@teable/core';
import type { Knex } from 'knex';

export type IRecordSelectionMap = Map<string, string | Knex.Raw>;
export type IReadonlyRecordSelectionMap = ReadonlyMap<string, string | Knex.Raw>;

export interface IRecordQueryFilterContext {
  selectionMap: IReadonlyRecordSelectionMap;
  fieldReferenceSelectionMap?: Map<string, string>;
  fieldReferenceFieldMap?: Map<string, FieldCore>;
  /**
   * How to compile a filter item whose field-reference comparison the SQL layer
   * does not support (e.g. 'contains' against another field):
   * - 'throw' (default): reject the whole query — correct for user-issued
   *   queries, which must not silently change meaning;
   * - 'match-all': compile the item as TRUE and log a warning — for machinery
   *   deriving AFFECTED sets (computed dependency collection), where the
   *   conservative direction is to include more rows, and where throwing would
   *   otherwise fail unrelated record WRITES on the host table.
   */
  unsupportedFieldReferenceBehavior?: 'throw' | 'match-all';
}

export interface IRecordQuerySortContext {
  selectionMap: IReadonlyRecordSelectionMap;
}

export interface IRecordQueryGroupContext {
  selectionMap: IReadonlyRecordSelectionMap;
}

export interface IRecordQueryAggregateContext {
  selectionMap: IReadonlyRecordSelectionMap;
  tableDbName: string;
  tableAlias: string;
}
