import { fieldSnapshotSource } from '@teable/v2-adapter-table-repository-postgres';
import type { Field } from '@teable/v2-core';
import type { Expression, Generated, Kysely, QueryExecutorProvider } from 'kysely';
import { sql } from 'kysely';
import { chunk } from 'lodash';

/**
 * Cell values of deleted fields, one row per record of a `table_trash` field entry. A delete
 * copies them inside the database so the backend never holds a whole column in memory.
 */
export const FIELD_TRASH_RECORD_TABLE = 'field_trash_record';

/** Set on a field trash snapshot whose values live in {@link FIELD_TRASH_RECORD_TABLE}. */
export const FIELD_TRASH_RECORD_VALUES_KEY = 'recordValues';

/**
 * Set to `true` on a field trash snapshot that an undo reads the values from: that of the delete,
 * where a redo keeps to what the first delete did, or that of an earlier delete of one of the
 * fields, which came back in between. Either way also when the values are inline.
 */
export const FIELD_TRASH_UNDO_READS_KEY = 'undoReadsValues';

/**
 * What is back of the fields of an entry, by id, while the row waits for an undo of the delete: how
 * far one got with a field, so that a retry goes on from there, or that something else brought it
 * back with its values (see `FieldTrashRestored`), which that undo then leaves as it is. A redo that
 * takes the row over drops it. One that is deleted is taken off, in every row: it may be created
 * again without its values. Not told from the column, which is another one in a data database the
 * space was moved to.
 */
export const FIELD_TRASH_RESTORED_KEY = 'restoredFields';

/**
 * The entries of later deletes, by the id of the field: those that deleted it while the row had it
 * in {@link FIELD_TRASH_RESTORED_KEY}, the last one last. All that was in the field last is in that
 * one, and a cell without a value there was empty. Once an undo brings the field back from it, the
 * one before counts again: undoing what came between takes the field to where that left it.
 */
export const FIELD_TRASH_DELETED_AGAIN_KEY = 'deletedAgainIn';

/**
 * How the snapshot of an entry in the trash starts once it has either of these, and until then if
 * an undo reads it. They are looked for in all entries of the table, and one can hold whole
 * columns: it is found here without reading those.
 */
export const FIELD_TRASH_RESTORED_START = `{"${FIELD_TRASH_RESTORED_KEY}":`;
export const FIELD_TRASH_UNDO_READS_START = `{"${FIELD_TRASH_UNDO_READS_KEY}":`;

/**
 * The {@link FIELD_TRASH_GENERATION_SQL} an entry had before the trash was emptied, while the row
 * waits for an undo. A restore of it that was under way then finds it by that, to note what it
 * brought back.
 */
export const FIELD_TRASH_EMPTIED_KEY = 'emptiedGeneration';

/**
 * The hold time in seconds configured when the snapshot was written (see
 * {@link fieldTrashUndoHoldSeconds}). The undo store fixes the life of an entry when it is
 * written, so a hold never gets shorter than this, however the configuration changes later.
 */
export const FIELD_TRASH_UNDO_HOLD_KEY = 'undoHoldSeconds';

/**
 * The `resource_type` of a field entry that left the trash, emptied, restored or undone, while an
 * undo of the delete, or of an earlier one, could still read its values: they are the only copy.
 * The entry is not listed and cannot be restored; an undo consumes it, and it is removed once no
 * undo can be left. Its `created_time` is when it left the trash.
 */
export const FIELD_TRASH_UNDO_TYPE = 'fieldUndoValues';

/** Allowed difference between the clock of the undo store and the one of the data database. */
const FIELD_TRASH_UNDO_CLOCK_SKEW_SECONDS = 300;

/**
 * Deletes older than the hold time by this much have no undo left and leave the trash for good.
 * The age of an entry counts from the start of its delete, and the undo entry is written after
 * it, so the two differ by however long copying and dropping the columns took.
 */
const FIELD_TRASH_UNDO_AGE_MARGIN_SECONDS = 86400;

/**
 * How long values stay for an undo after they left the trash, in seconds; 0 keeps nothing. An
 * undo entry expires `undoExpirationSeconds` after the delete and no replay renews it, so
 * counting from the later moment is always enough, with the longer of the time configured now
 * and the one the row was written with. A history that never expires gives no time to wait for:
 * while that is configured no values are copied, and an undo entry carries its own (see
 * `V2FieldDeleteSnapshotSink.storesRecordValues`).
 */
export const fieldTrashUndoHoldSeconds = (undoExpirationSeconds: number) =>
  Number.isFinite(undoExpirationSeconds) && undoExpirationSeconds > 0
    ? undoExpirationSeconds + FIELD_TRASH_UNDO_CLOCK_SKEW_SECONDS
    : 0;

/** The hold of a row of `table_trash`: the longer of the one it was written with and `current`. */
const heldSecondsSql = (current: string) =>
  `GREATEST(${current}::float8, COALESCE((snapshot::json ->> '${FIELD_TRASH_UNDO_HOLD_KEY}')::float8, 0))`;

/** A row whose delete may still have an undo, given the hold configured now as `current`. */
const mayHaveUndoSql = (current: string) =>
  `${heldSecondsSql(current)} > 0
    AND created_time > now() - (${heldSecondsSql(current)} + ${FIELD_TRASH_UNDO_AGE_MARGIN_SECONDS}) * interval '1 second'`;

/**
 * Changes with every write of a row of `table_trash`, also one that changes nothing in it. An id
 * is not enough to find an entry that was read before: a redo writes it again under the same one.
 */
export const FIELD_TRASH_GENERATION_SQL = `xmin::text || '/' || ctid::text`;

/** The entries of `$1` table id, `$2` field type that are still as they were read. */
const EMPTIED_FIELD_TRASH_SQL = `table_id = $1 AND resource_type = $2 AND id = ANY($3::text[])
  AND (id, ${FIELD_TRASH_GENERATION_SQL}) IN (SELECT * FROM unnest($3::text[], $4::text[]))`;

/**
 * `$1` table id, `$2` field type, `$3` entry ids, `$4` their {@link FIELD_TRASH_GENERATION_SQL},
 * `$5` {@link FIELD_TRASH_UNDO_TYPE}, `$6` hold seconds. Returns each row it took out of the
 * trash with its hold.
 */
export const HOLD_EMPTIED_FIELD_TRASH_SQL = `UPDATE table_trash
  SET resource_type = $5, created_time = now(),
    snapshot = (snapshot::jsonb
      || jsonb_build_object('${FIELD_TRASH_EMPTIED_KEY}', ${FIELD_TRASH_GENERATION_SQL}))::text
  WHERE ${EMPTIED_FIELD_TRASH_SQL} AND ${mayHaveUndoSql('$6')}
  RETURNING id, ceil(${heldSecondsSql('$6')})::int AS "holdSeconds"`;

/**
 * The same for the entry of a redo whose undo carries the values itself: it stays only as the
 * mark that the redo ran, for a retry that did not hear of it, without the values. The caller
 * removes the copied ones.
 */
export const MARK_EMPTIED_FIELD_REDO_SQL = `UPDATE table_trash
  SET resource_type = $5, created_time = now(),
    snapshot = (snapshot::jsonb - 'records' - '${FIELD_TRASH_RECORD_VALUES_KEY}')::text
  WHERE ${EMPTIED_FIELD_TRASH_SQL} AND ${mayHaveUndoSql('$6')}
  RETURNING id, ceil(${heldSecondsSql('$6')})::int AS "holdSeconds"`;

/** `$1` to `$4` as above. Removes the entries that were not kept, with their values. */
export const DELETE_EMPTIED_FIELD_TRASH_SQL = `DELETE FROM table_trash
  WHERE ${EMPTIED_FIELD_TRASH_SQL}`;

/** `$1` entry ids. For the entries {@link MARK_EMPTIED_FIELD_REDO_SQL} kept. */
export const DELETE_FIELD_TRASH_RECORDS_SQL = `DELETE FROM ${FIELD_TRASH_RECORD_TABLE}
  WHERE trash_id = ANY($1::text[])`;

/** `$1` table id, `$2` {@link FIELD_TRASH_UNDO_TYPE}, `$3` hold seconds. */
export const SWEEP_HELD_FIELD_TRASH_SQL = `DELETE FROM table_trash
  WHERE table_id = $1 AND resource_type = $2
    AND created_time <= now() - ${heldSecondsSql('$3')} * interval '1 second'`;

/** The hold of a row of `table_trash`, as the SQL above reads it. */
export const heldFieldTrashSeconds = (holdSeconds: number) =>
  sql<number>`GREATEST(${holdSeconds}::float8, COALESCE((snapshot::json ->> ${FIELD_TRASH_UNDO_HOLD_KEY})::float8, 0))`;

/**
 * Matches the rows of `table_trash` held past the time an undo of them can exist. A job booked
 * by the hold removes them (`FieldTrashUndoCleanupService`). Deleting a field, restoring one
 * and emptying the trash remove those of their table too, in case the job was lost; deleting
 * skips it where no hold is configured.
 */
export const heldFieldTrashExpired = (holdSeconds: number) =>
  sql<boolean>`created_time <= now() - ${heldFieldTrashSeconds(holdSeconds)} * interval '1 second'`;

/** Matches the rows of `table_trash` whose delete may still have an undo, as the SQL above does. */
export const fieldTrashMayHaveUndo = (holdSeconds: number) =>
  sql<boolean>`${heldFieldTrashSeconds(holdSeconds)} > 0 AND created_time > now() - (${heldFieldTrashSeconds(holdSeconds)} + ${FIELD_TRASH_UNDO_AGE_MARGIN_SECONDS}::float8) * interval '1 second'`;

/**
 * Deploy the readers first. An instance that does not know the table restores such a field
 * with empty cells, then deletes the trash row and the only copy of its values with it.
 * Enable writes once every instance that can restore a field reads the table and every data
 * database has it.
 *
 * Turning them off does not convert what was written. Before rolling back to a version that does
 * not read the table, turn them off and look in every data database for entries it could not
 * read, in the trash or held for an undo:
 *
 *   SELECT count(*) FROM table_trash WHERE resource_type IN ('field', 'fieldUndoValues')
 *     AND snapshot::json ->> 'recordValues' = 'field_trash_record';
 *
 * While there are any, stay on a version that reads both.
 */
export const fieldTrashRecordWritesEnabled = () =>
  process.env.TEABLE_FIELD_TRASH_RECORD_WRITES === 'true';

export type IFieldTrashRecordColumn = {
  readonly fieldId: string;
  readonly column: string;
  readonly field?: Field;
};

export type IFieldTrashRecord = {
  id: string;
  fields: Record<string, unknown>;
};

/* eslint-disable @typescript-eslint/naming-convention */
export type IFieldTrashRecordDb = {
  [FIELD_TRASH_RECORD_TABLE]: {
    trash_id: string;
    record_id: string;
    table_id: string;
    fields: Record<string, unknown>;
    created_time: Generated<Date>;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

/**
 * What the queries below use of a data database or transaction; callers get it from
 * `db.withTables<IFieldTrashRecordDb>()`. The table goes through the query builder: a BYODB
 * data database qualifies it with its internal schema there, which raw SQL would not get.
 */
export type IFieldTrashRecordExecutor = QueryExecutorProvider &
  Pick<Kysely<IFieldTrashRecordDb>, 'selectFrom' | 'insertInto' | 'updateTable' | 'deleteFrom'>;

// A v2 physical table name is `schema.table`; the schema part is absent in some tests.
const splitTableName = (dbTableName: string): [string, string] | [string] => {
  const dot = dbTableName.indexOf('.');
  return dot === -1 ? [dbTableName] : [dbTableName.slice(0, dot), dbTableName.slice(dot + 1)];
};

/** PostgreSQL takes 100 arguments. */
const JSONB_BUILD_OBJECT_MAX_PAIRS = 50;

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Those of `columns` that the table has. A table that does not exist has none. */
export const existingColumns = async (
  db: QueryExecutorProvider,
  dbTableName: string,
  columns: ReadonlyArray<string>
): Promise<Set<string>> => {
  if (!columns.length) return new Set();
  const qualifiedName = splitTableName(dbTableName).map(quoteIdent).join('.');
  const { rows } = await sql<{ name: string }>`
    SELECT attname AS name FROM pg_attribute
    WHERE attrelid = to_regclass(${qualifiedName}) AND attnum > 0 AND NOT attisdropped
      AND attname = ANY(${columns}::text[])
  `.execute(db);
  return new Set(rows.map(({ name }) => name));
};

/**
 * Copies the stored columns of the fields into the trash row `trashId`, in one scan of the
 * table. Empty cells are left out and a record whose cells are all empty gets no row. A column
 * that no longer exists copies nothing, as a read of the column would. Values from an earlier
 * copy into the same row are kept unless this copy has the same field.
 */
export const copyFieldTrashRecordValues = async (
  db: IFieldTrashRecordExecutor,
  input: {
    readonly trashId: string;
    readonly tableId: string;
    readonly dbTableName: string;
    readonly columns: ReadonlyArray<IFieldTrashRecordColumn>;
  }
): Promise<void> => {
  const tableParts = splitTableName(input.dbTableName);
  const present = await existingColumns(
    db,
    input.dbTableName,
    input.columns.map(({ column }) => column)
  );
  const columns = input.columns.filter(({ column }) => present.has(column));

  if (!columns.length) return;
  const source = await fieldSnapshotSource(db, input.dbTableName, columns);

  // Many at a time: each `||` copies all that is there so far. jsonb_strip_nulls would also strip
  // nulls nested inside a JSON cell.
  const values = sql.join(
    chunk(columns, JSONB_BUILD_OBJECT_MAX_PAIRS).map((each) => {
      const cells = each.map(
        ({ fieldId, column }) => sql`${fieldId}::text, ${sql.id('t', column)}`
      );
      const empty = each.map(
        ({ fieldId, column }) =>
          sql`CASE WHEN ${sql.id('t', column)} IS NULL THEN ${fieldId}::text END`
      );
      return sql`(jsonb_build_object(${sql.join(cells)})
        - array_remove(ARRAY[${sql.join(empty)}], NULL))`;
    }),
    sql` || `
  );
  const notEmpty = sql.join(
    columns.map(({ column }) => sql`${sql.id('t', column)} IS NOT NULL`),
    sql` OR `
  );
  await db
    .insertInto(FIELD_TRASH_RECORD_TABLE)
    .columns(['trash_id', 'table_id', 'record_id', 'fields'])
    .expression(
      db
        .selectFrom((source ?? sql`${sql.id(...tableParts)}`).as('t'))
        .select([
          sql<string>`${input.trashId}::text`.as('trash_id'),
          sql<string>`${input.tableId}::text`.as('table_id'),
          sql<string>`t.__id`.as('record_id'),
          sql<Record<string, unknown>>`${values}`.as('fields'),
        ])
        .where(sql<boolean>`${notEmpty}`)
    )
    .onConflict((conflict) =>
      conflict.columns(['trash_id', 'record_id']).doUpdateSet({
        fields: sql<
          Record<string, unknown>
        >`${sql.raw(`"${FIELD_TRASH_RECORD_TABLE}"`)}.fields || excluded.fields`,
      })
    )
    .execute();
};

/** Removes the values of the fields from the trash row, for a later copy that replaces them. */
export const removeFieldTrashRecordFields = async (
  db: IFieldTrashRecordExecutor,
  trashId: string,
  fieldIds: ReadonlyArray<string>
): Promise<void> => {
  if (!fieldIds.length) return;
  await db
    .updateTable(FIELD_TRASH_RECORD_TABLE)
    .set({ fields: sql<Record<string, unknown>>`fields - ${fieldIds}::text[]` })
    .where('trash_id', '=', trashId)
    .where(sql<boolean>`fields ?| ${fieldIds}::text[]`)
    .execute();
  await db
    .deleteFrom(FIELD_TRASH_RECORD_TABLE)
    .where('trash_id', '=', trashId)
    .where(sql<boolean>`fields = '{}'::jsonb`)
    .execute();
};

export const deleteFieldTrashRecordValues = async (
  db: IFieldTrashRecordExecutor,
  trashId: string
): Promise<void> => {
  await db.deleteFrom(FIELD_TRASH_RECORD_TABLE).where('trash_id', '=', trashId).execute();
};

/** The seconds of an offset: a zone that kept local mean time then has them, `+08:05:43`. */
const offsetSeconds = /([+-])\d{2}:\d{2}:(\d{2})$/;

/** PostgreSQL writes a timestamp into jsonb with the session's offset; the API uses UTC. */
const normalizeDateValue = (value: unknown) => {
  if (typeof value !== 'string') return value;
  // Date reads an offset of hours and minutes only.
  const [, sign, seconds] = offsetSeconds.exec(value) ?? [];
  const time = seconds
    ? Date.parse(value.slice(0, -3)) - Number(`${sign}${seconds}`) * 1000
    : Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString();
};

/** A transaction reads one column or entry at a time. */
const FIELD_TRASH_CURSOR = 'field_trash_values';

/** The rows of a query, at most `pageSize` at once, while the transaction `trx` stays open. */
async function* cursorPages<T>(
  trx: IFieldTrashRecordExecutor,
  query: Expression<unknown>,
  pageSize: number
): AsyncGenerator<T[]> {
  const cursor = sql.id(FIELD_TRASH_CURSOR);
  await sql`DECLARE ${cursor} NO SCROLL CURSOR FOR ${query}`.execute(trx);
  let isLast = false;
  while (!isLast) {
    const { rows } = await sql<T>`
      FETCH FORWARD ${sql.lit(pageSize)} FROM ${cursor}
    `.execute(trx);
    isLast = rows.length < pageSize;
    if (rows.length) yield rows;
  }
  // Where the caller stops before, it gives up on the transaction and the cursor goes with it.
  await sql`CLOSE ${cursor}`.execute(trx);
}

/** The records of an entry. */
export type IFieldTrashRecordsSource = {
  readonly trashId: string;
  readonly dateFieldIds: ReadonlySet<string>;
  readonly hasLinks: boolean;
};

const fieldTrashRecords = (
  db: IFieldTrashRecordExecutor,
  { trashId, hasLinks }: IFieldTrashRecordsSource
) =>
  db
    .selectFrom(FIELD_TRASH_RECORD_TABLE)
    .select(['record_id as id', 'fields'])
    .where('trash_id', '=', trashId)
    .orderBy(sql.ref(hasLinks ? 'ctid' : 'record_id'));

const asApiRecords = (
  rows: IFieldTrashRecord[],
  { dateFieldIds }: IFieldTrashRecordsSource
): IFieldTrashRecord[] => {
  if (!dateFieldIds.size) return rows;
  for (const row of rows) {
    for (const fieldId of dateFieldIds) {
      if (fieldId in row.fields) row.fields[fieldId] = normalizeDateValue(row.fields[fieldId]);
    }
  }
  return rows;
};

/**
 * The values of an entry, by record. With links they are in the order they were copied in, as far
 * as PostgreSQL keeps it: that of the rows of the table, which is the one a delete that holds the
 * values itself reads them in. The links in the cells of the other half come back in that order.
 */
export const readFieldTrashRecords = async (
  db: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordsSource
): Promise<IFieldTrashRecord[]> =>
  asApiRecords(await fieldTrashRecords(db, source).execute(), source);

/** The same, at most `pageSize` records at once, while the transaction `trx` stays open. */
export async function* readFieldTrashRecordPages(
  trx: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordsSource,
  pageSize: number
): AsyncGenerator<IFieldTrashRecord[]> {
  const pages = cursorPages<IFieldTrashRecord>(trx, fieldTrashRecords(trx, source), pageSize);
  for await (const page of pages) yield asApiRecords(page, source);
}

/** Where the values of a field are: see {@link readFieldTrashRecordValues}. */
export type IFieldTrashRecordValuesSource = {
  readonly trashIds: ReadonlyArray<string>;
  readonly outdated?: ReadonlyArray<string>;
  readonly fieldId: string;
  readonly isDate: boolean;
  readonly isLink?: boolean;
};

type IFieldTrashRecordValue = { recordId: string; value: unknown };

const fieldTrashRecordValues = (
  db: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordValuesSource
) => {
  const { fieldId, outdated } = source;
  const trashIds = [...source.trashIds];
  const valueIn = (row: 'copy' | 'later') =>
    sql<unknown>`${sql.ref(`${row}.fields`)} -> ${fieldId}`;
  const hasValue = (row: 'copy' | 'later') => sql<boolean>`jsonb_typeof(${valueIn(row)}) <> 'null'`;
  const position = (row: 'copy' | 'later') =>
    sql<number>`array_position(${trashIds}::text[], ${sql.ref(`${row}.trash_id`)}::text)`;
  // The last one is found in the database: an entry for each time the field was deleted can hold
  // the whole column.
  return db
    .selectFrom(`${FIELD_TRASH_RECORD_TABLE} as copy`)
    .select([
      'copy.record_id as recordId',
      (outdated?.length
        ? sql<unknown>`CASE WHEN copy.trash_id = ANY(${[...outdated]}::text[]) THEN NULL
            ELSE ${valueIn('copy')} END`
        : valueIn('copy')
      ).as('value'),
    ])
    .where('copy.trash_id', 'in', trashIds)
    .where(hasValue('copy'))
    .$if(trashIds.length > 1, (query) =>
      query.where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom(`${FIELD_TRASH_RECORD_TABLE} as later`)
              .select('later.trash_id')
              .where('later.trash_id', 'in', trashIds)
              .whereRef('later.record_id', '=', 'copy.record_id')
              .where(sql<boolean>`${position('later')} > ${position('copy')}`)
              .where(hasValue('later'))
          )
        )
      )
    );
};

/** Without the records whose value is `null`. */
const fieldTrashRecordValuesLeft = (
  db: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordValuesSource
) =>
  fieldTrashRecordValues(db, source).$if(Boolean(source.outdated?.length), (query) =>
    query.where('copy.trash_id', 'not in', [...source.outdated!])
  );

const copyOrder = ({ isLink }: IFieldTrashRecordValuesSource) =>
  sql.ref(isLink ? 'copy.ctid' : 'copy.record_id');

const asApiValues = (
  rows: IFieldTrashRecordValue[],
  { isDate }: IFieldTrashRecordValuesSource
): IFieldTrashRecordValue[] =>
  isDate
    ? rows.map(({ recordId, value }) => ({ recordId, value: normalizeDateValue(value) }))
    : rows;

/**
 * The values of a field, one for each record that has any in one of the entries: that of the last
 * of `trashIds` it has one in. `null` when that entry is one of `outdated`. Those of a link are in
 * the order they were copied in, as in {@link readFieldTrashRecords}.
 */
export const readFieldTrashRecordValues = async (
  db: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordValuesSource
): Promise<IFieldTrashRecordValue[]> =>
  asApiValues(
    await fieldTrashRecordValues(db, source).orderBy(copyOrder(source)).execute(),
    source
  );

/** Whether {@link readFieldTrashRecordValuePages} has any to read. */
export const hasFieldTrashRecordValues = async (
  db: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordValuesSource
): Promise<boolean> =>
  (await fieldTrashRecordValuesLeft(db, source)
    .clearSelect()
    .select('copy.record_id')
    .limit(1)
    .executeTakeFirst()) !== undefined;

/**
 * The same values without those that are `null`, at most `pageSize` at once. `trx` is a
 * transaction, which stays open until the last page.
 */
export async function* readFieldTrashRecordValuePages(
  trx: IFieldTrashRecordExecutor,
  source: IFieldTrashRecordValuesSource,
  pageSize: number
): AsyncGenerator<IFieldTrashRecordValue[]> {
  const values = fieldTrashRecordValuesLeft(trx, source).orderBy(copyOrder(source));
  for await (const page of cursorPages<IFieldTrashRecordValue>(trx, values, pageSize)) {
    yield asApiValues(page, source);
  }
}

/** Adds the copied values to the records a snapshot carried inline. */
export const mergeFieldTrashRecords = (
  inline: ReadonlyArray<IFieldTrashRecord>,
  copied: ReadonlyArray<IFieldTrashRecord>
): IFieldTrashRecord[] => {
  if (!inline.length) return [...copied];
  const byId = new Map(inline.map((record) => [record.id, { ...record }]));
  for (const record of copied) {
    const existing = byId.get(record.id);
    byId.set(
      record.id,
      existing ? { id: record.id, fields: { ...existing.fields, ...record.fields } } : record
    );
  }
  return [...byId.values()];
};
