import { sql, type CompiledQuery, type Kysely, type RawBuilder } from 'kysely';

import { toQualifiedIdentifierLiteral } from '../../shared/sqlIdentifiers';
import type { DynamicDB } from '../query-builder';

export type RecordRowLockTarget =
  | { recordIds: ReadonlyArray<string> }
  /** A subquery that returns the record ids. */
  | { recordIdQuery: RawBuilder<unknown> };

/**
 * Locks the rows whose stored cells the transaction is about to recompute. Run it as its own
 * statement, before the UPDATE.
 *
 * Under READ COMMITTED, an UPDATE that meets a row changed after its snapshot applies itself to
 * the new row version, with the values its FROM subquery read before the change. A recompute
 * would then put the old value over the one just committed (T8826). With the rows locked first,
 * the UPDATE takes its snapshot when no other transaction can change them.
 *
 * Only writes that do not exclude each other through the computed locks need this: link cells,
 * which a record update writes before it asks for those locks, and field backfills, which never
 * take them.
 *
 * Rows are locked in id order, as record deletion does. Ids go in as one array parameter, so the
 * statement text does not depend on how many there are.
 */
export const buildRecordRowLockQuery = (
  db: Kysely<DynamicDB>,
  tableName: string,
  target: RecordRowLockTarget
): CompiledQuery => {
  const matchesTarget =
    'recordIds' in target
      ? sql`"t"."__id" = any(${sql.val(target.recordIds)}::text[])`
      : sql`"t"."__id" in (${target.recordIdQuery})`;
  return sql`select count(*) as "locked" from (
    select 1
    from ${sql.raw(toQualifiedIdentifierLiteral(tableName))} as "t"
    where ${matchesTarget}
    order by "t"."__id"
    for no key update of "t"
  ) as "locked_rows"`.compile(db);
};
