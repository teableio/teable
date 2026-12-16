import { ProvisionState } from '@teable/db-main-prisma';

export interface ITransferCandidateTable {
  readonly id: string;
  readonly provisionState: string;
  readonly dbTableName: string | null;
}

/**
 * Resolves which of the given table ids some writer may still bring to ready.
 * Implementations run {@link liveOwnedTablesSql} on the meta database.
 */
export type FindLiveOwnedTables = (tableIds: string[]) => Promise<ReadonlySet<string>>;

/**
 * Resolves which of the given quoted `schema.table` names exist on the base's
 * routed data database. Implementations run {@link existingTablesSql} with the
 * names as its only parameter.
 */
export type FindExistingTables = (quotedNames: string[]) => Promise<ReadonlySet<string>>;

export const existingTablesSql =
  'SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NOT NULL';

/**
 * Of the table ids in $1, the ones some operation still owns, so their state may
 * still change: a v2 schema operation that is not finished (pending, running, or
 * error, which the runner retries for the operation types it repairs and which
 * otherwise, as for a failed delete, waits for someone to resolve it) or, for a
 * table with no operation at all, a row touched within the stale window ($2 ms).
 * An unfinished operation owns its table however old it is: a CSV import stays
 * pending and untouched while its request writes the records, and creates the
 * table in the same uncommitted transaction, so nothing tells a slow import from
 * an abandoned one. Comparisons use the database clock, which wrote the timestamps.
 */
export const liveOwnedTablesSql = `
SELECT t.id FROM table_meta t
WHERE t.id = ANY($1::text[])
  AND (
    EXISTS (
      SELECT 1 FROM schema_operation o
      WHERE o.resource_type = 'table' AND o.resource_id = t.id
        AND o.status IN ('pending', 'running', 'error')
    )
    OR (
      NOT EXISTS (
        SELECT 1 FROM schema_operation o
        WHERE o.resource_type = 'table' AND o.resource_id = t.id
      )
      AND COALESCE(t.last_modified_time, t.created_time)
        >= now() - $2::double precision * interval '1 millisecond'
    )
  )`;

const quoteIdentifier = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

export const quoteDbTableName = (dbTableName: string | null): string | undefined => {
  const [schema, name, ...rest] = (dbTableName ?? '').split('.');
  if (!schema || !name || rest.length) return undefined;
  return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
};

/**
 * Tables a whole-base duplicate or export leaves out because nothing is left to
 * carry: a table that is not ready, that no operation owns any more, and whose
 * physical table is gone, such as a create or import whose operation died. Such
 * a table holds no rows and never becomes ready, so a copy would fail on it and
 * an export would bring it back empty.
 *
 * Every other table stays in, so a transfer never drops rows on a guess: one an
 * operation still owns (an import or create in progress, a deletion that may
 * still roll back, an operation that failed and was not resolved), one that
 * still has storage (an error table keeps its rows), and one whose name cannot
 * be probed. Ownership is read before storage, so a writer that commits between
 * the two reads is seen through its storage.
 */
export const findUntransferableTableIds = async (
  tables: ReadonlyArray<ITransferCandidateTable>,
  findLiveOwnedTables: FindLiveOwnedTables,
  findExistingTables: FindExistingTables
): Promise<Set<string>> => {
  const untransferable = new Set<string>();
  const candidates: Array<{ id: string; quotedName: string }> = [];
  for (const table of tables) {
    if (table.provisionState === ProvisionState.ready) continue;
    const quotedName = quoteDbTableName(table.dbTableName);
    if (quotedName) candidates.push({ id: table.id, quotedName });
  }
  if (!candidates.length) return untransferable;

  const liveOwned = await findLiveOwnedTables(candidates.map(({ id }) => id));
  const unowned = candidates.filter(({ id }) => !liveOwned.has(id));
  if (!unowned.length) return untransferable;

  const existing = await findExistingTables(unowned.map(({ quotedName }) => quotedName));
  for (const { id, quotedName } of unowned) {
    if (!existing.has(quotedName)) untransferable.add(id);
  }
  return untransferable;
};
