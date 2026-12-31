import { FieldType, type Field, type LinkField } from '@teable/v2-core';
import { sql, type QueryExecutorProvider, type RawBuilder } from 'kysely';

type SnapshotColumn = { column: string; field?: Field };

/** Attach the physical edge order only to the private snapshot, never to a live link cell. */
export const fieldSnapshotSource = async (
  db: QueryExecutorProvider,
  tableName: string,
  columns: ReadonlyArray<SnapshotColumn>
): Promise<RawBuilder<unknown> | undefined> => {
  const links = columns.flatMap(({ column, field }) => {
    if (!field?.type().equals(FieldType.link())) return [];
    const link = field as LinkField;
    if (link.isOneWay() || !link.symmetricFieldId() || !link.hasOrderColumn()) return [];
    const relationship = link.relationship().toString();
    if (relationship !== 'manyOne' && relationship !== 'manyMany') return [];
    const host = link.fkHostTableNameString().unwrapOr('');
    const self = link.selfKeyNameString().unwrapOr('');
    const foreign = link.foreignKeyNameString().unwrapOr('');
    const order = link.orderColumnName().unwrapOr('');
    if (!host || !self || !foreign || !order || foreign === '__id') return [];
    if (relationship === 'manyOne' && host !== tableName) return [];
    return [{ column, host, self, foreign, order, relationship }];
  });
  if (!links.length) return undefined;

  // A drifted relation can still have useful stored cells. Read those as before if the
  // auxiliary columns are gone. Check all links in one round trip, including BYODB.
  const names = links.map(({ host }) =>
    host
      .split('.')
      .map((part) => `"${part.replaceAll('"', '""')}"`)
      .join('.')
  );
  const { rows } = await sql<{ idx: number; names: string[] }>`
    SELECT h.idx::int AS idx, array_agg(a.attname::text) AS names
    FROM unnest(${names}::text[]) WITH ORDINALITY AS h(name, idx)
    JOIN pg_attribute a ON a.attrelid = to_regclass(h.name) AND a.attnum > 0 AND NOT a.attisdropped
    GROUP BY h.idx
  `.execute(db);
  const expressions = new Map<string, RawBuilder<unknown>>();
  const joins: RawBuilder<unknown>[] = [];
  for (const { idx, names: present } of rows) {
    const { column, host, self, foreign, order, relationship } = links[idx - 1]!;
    if (![self, foreign, order, '__id'].every((name) => present.includes(name))) continue;
    const cell = sql.id('s', column);
    if (relationship === 'manyOne') {
      const position = sql.id('s', order);
      expressions.set(
        column,
        sql`CASE WHEN ${position} IS NOT NULL
        AND ${cell}->>'id' = ${sql.id('s', foreign)}
        THEN ${cell}::jsonb || jsonb_build_object('__linkOrder', ${position}) ELSE ${cell}::jsonb END`
      );
      continue;
    }

    // New links use integer positions. Junction ids are regenerated across batches, so
    // spread each slot's edges over (slot - 1, slot] in their old read order. Rebalance
    // the whole slot on repeated restores to avoid shrinking gaps between tied edges.
    const alias = `edges_${idx}`;
    const position = sql.id(order);
    joins.push(sql`LEFT JOIN (
      SELECT owner_id, jsonb_object_agg(target_id,
        CASE WHEN pos IS NULL THEN greatest(2147483648::float8, last_position) + ordinal
          WHEN total = 1 THEN pos
          ELSE ceil(pos) - (total - ordinal)::float8 / total
        END) AS positions FROM (
        SELECT ${sql.id(self)} AS owner_id, ${sql.id(foreign)} AS target_id, ${position} AS pos,
          row_number() OVER (PARTITION BY ceil(${position}) ORDER BY ${position}, __id) AS ordinal,
          count(*) OVER (PARTITION BY ceil(${position})) AS total,
          max(${position}) OVER () AS last_position
        FROM ${sql.table(host)} WHERE ${sql.id(foreign)} IS NOT NULL
      ) ranked GROUP BY owner_id
    ) AS ${sql.id(alias)} ON ${sql.id(alias, 'owner_id')} = s.__id`);
    const positions = sql.id(alias, 'positions');
    expressions.set(
      column,
      sql`CASE WHEN ${positions} IS NOT NULL AND jsonb_typeof(${cell}::jsonb) = 'array'
      THEN COALESCE((SELECT jsonb_agg(CASE WHEN ${positions} ? (item->>'id')
        THEN item || jsonb_build_object('__linkOrder', ${positions}->(item->>'id')) ELSE item END ORDER BY n)
        FROM jsonb_array_elements(${cell}::jsonb) WITH ORDINALITY AS items(item, n)), ${cell}::jsonb)
      ELSE ${cell}::jsonb END`
    );
  }
  if (!expressions.size) return undefined;
  const cells = columns.map(
    ({ column }) => sql`${expressions.get(column) ?? sql.id('s', column)} AS ${sql.id(column)}`
  );
  return sql`(SELECT s.__id, ${sql.join(cells)} FROM ${sql.table(tableName)} AS s
    ${sql.join(joins, sql` `)})`;
};
