import type { CompiledQuery, Kysely, SqlBool } from 'kysely';
import { sql } from 'kysely';

import type { DynamicDB } from '../ITableRecordQueryBuilder';

export type JunctionTableReplacement = {
  tableName: string;
  selfKeyName: string;
  foreignKeyName: string;
  orderColumnName: string | null;
  recordId: string;
  linkItems: ReadonlyArray<{ id: string; order?: number }>;
  /** A single-item cell carries no relative order; keep an order already written by the other side. */
  preserveExistingOrder?: boolean;
};

/** recordId -> targetId -> stored order for one physical junction direction. */
export type JunctionExistingOrders = ReadonlyMap<string, ReadonlyMap<string, number>>;

export type JunctionReplacementGroup = {
  tableName: string;
  selfKeyName: string;
  foreignKeyName: string;
  orderColumnName: string | null;
  preserveExistingOrder: boolean;
  linksByRecordId: Map<string, JunctionTableReplacement['linkItems']>;
};

export const groupJunctionTableReplacements = (
  replacements: ReadonlyArray<JunctionTableReplacement>,
  writtenRecordIds: ReadonlySet<string>
): JunctionReplacementGroup[] => {
  const groups: JunctionReplacementGroup[] = [];
  const byKey = new Map<string, JunctionReplacementGroup>();
  for (const replacement of replacements) {
    const {
      tableName,
      selfKeyName,
      foreignKeyName,
      orderColumnName,
      preserveExistingOrder = false,
      recordId,
      linkItems,
    } = replacement;
    if (!writtenRecordIds.has(recordId)) continue;

    const key = [
      tableName,
      selfKeyName,
      foreignKeyName,
      orderColumnName ?? '',
      preserveExistingOrder ? '1' : '0',
    ].join('\u0000');
    let group = byKey.get(key);
    if (group?.linksByRecordId.has(recordId)) {
      // A later replacement for the same source must keep its own delete+insert.
      group = undefined;
    }
    if (!group) {
      group = {
        tableName,
        selfKeyName,
        foreignKeyName,
        orderColumnName,
        preserveExistingOrder,
        linksByRecordId: new Map(),
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.linksByRecordId.set(recordId, linkItems);
  }
  return groups;
};

export const buildJunctionTableGroupReplaceQueries = (
  db: Kysely<DynamicDB>,
  group: JunctionReplacementGroup,
  existingOrders?: JunctionExistingOrders
): CompiledQuery[] => {
  const statements: CompiledQuery[] = [];
  const { tableName, selfKeyName, foreignKeyName, orderColumnName, preserveExistingOrder } = group;
  const { linksByRecordId } = group;
  const recordIds = [...linksByRecordId.keys()];
  statements.push(
    db
      .deleteFrom(tableName)
      .where(sql<SqlBool>`${sql.id(selfKeyName)} = ANY(${recordIds}::text[])`)
      .compile()
  );

  const sourceIds: string[] = [];
  const targetIds: string[] = [];
  const orders: number[] | undefined = orderColumnName ? [] : undefined;
  for (const [recordId, linkItems] of linksByRecordId) {
    const preserved =
      preserveExistingOrder && linkItems.length === 1 ? existingOrders?.get(recordId) : undefined;
    for (const [index, linkItem] of linkItems.entries()) {
      sourceIds.push(recordId);
      targetIds.push(linkItem.id);
      orders?.push(linkItem.order ?? preserved?.get(linkItem.id) ?? index + 1);
    }
  }
  if (targetIds.length === 0) return statements;

  const columns = [selfKeyName, foreignKeyName];
  const arrays = [sql`${sourceIds}::text[]`, sql`${targetIds}::text[]`];
  if (orderColumnName) {
    columns.push(orderColumnName);
    arrays.push(sql`${orders}::double precision[]`);
  }
  statements.push(
    db
      .insertInto(tableName)
      .columns(columns)
      .expression(sql`select * from unnest(${sql.join(arrays)})`)
      .compile()
  );
  return statements;
};
