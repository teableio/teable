import type { Kysely } from 'kysely';
import { sql } from 'kysely';

// Enable new heads after every application and worker can read member-backed indexes.
export const RECORD_TRASH_MEMBER_SNAPSHOT = '{"members":1}';
export const writeRecordTrashMembers = () =>
  process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES === 'true';

type TrashMemberDb = Record<string, Record<string, unknown>>;
export type TrashMemberReader = Pick<Kysely<TrashMemberDb>, 'selectFrom'>;

export const appendRecordTrashMembers = async (
  db: Pick<Kysely<TrashMemberDb>, 'insertInto'>,
  tableId: string,
  operationId: string,
  recordIds: ReadonlyArray<string>
): Promise<void> => {
  await db
    .insertInto('record_trash_member')
    .columns(['operation_id', 'table_id', 'record_id'])
    .expression(
      sql`SELECT ${operationId}, ${tableId}, id FROM unnest(${recordIds}::text[]) AS incoming(id)`
    )
    .onConflict((conflict) => conflict.columns(['operation_id', 'record_id']).doNothing())
    .execute();
};

export const survivingRecordTrashMembers = async (
  db: TrashMemberReader,
  operationId: string,
  candidates: ReadonlyArray<string>
): Promise<Set<string>> => {
  const rows = await db
    .selectFrom('record_trash_member')
    .select('record_id')
    .where('operation_id', '=', operationId)
    .where(sql<boolean>`record_id = ANY(${candidates}::text[])`)
    .execute();
  return new Set(rows.map((row) => String(row.record_id)));
};
