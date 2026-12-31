import { PostgresUnitOfWorkTransaction } from '@teable/v2-adapter-db-postgres-pg';
import { createV2PostgresPgliteDb } from '@teable/v2-adapter-db-postgres-pglite';
import {
  ActorId,
  bindUnitOfWorkTransaction,
  FIELD_TRASH_VALUES_MISSING,
  FIELD_TRASH_VALUES_PAGE_SIZE,
  type FieldTrashRecordValues,
  type IExecutionContext,
} from '@teable/v2-core';
import { sql, type Kysely } from 'kysely';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@teable/db-main-prisma', () => ({
  PrismaModule: class PrismaModule {},
  DataPrismaModule: class DataPrismaModule {},
  PrismaService: class PrismaService {},
  MetaPrismaService: class MetaPrismaService {},
  PgPoolRegistry: class PgPoolRegistry {},
  DataPrismaService: class DataPrismaService {},
}));

import {
  copyFieldTrashRecordValues,
  deleteFieldTrashRecordValues,
  FIELD_TRASH_RECORD_TABLE,
  mergeFieldTrashRecords,
  type IFieldTrashRecordDb,
} from './field-trash-record';
import { V2FieldTrashRepository } from './v2-table-trash.service';

const tableId = 'tblFieldTrashRec01';
const trashId = 'oprFieldTrashRec01';
const textId = 'fldFieldTrashText1';
const numberId = 'fldFieldTrashNum01';
const dateId = 'fldFieldTrashDate1';
const goneId = 'fldFieldTrashGone1';

const createTrashTables = async (db: Kysely<IFieldTrashRecordDb>, schema = 'public') => {
  await sql`
    create table ${sql.table(`${schema}.table_trash`)} (
      id text primary key,
      table_id text not null,
      resource_type text not null,
      snapshot text not null,
      created_time timestamptz not null default now(),
      created_by text not null
    )
  `.execute(db);
  await sql`
    create table ${sql.table(`${schema}.field_trash_record`)} (
      trash_id text not null references ${sql.table(`${schema}.table_trash`)}(id)
        on delete cascade on update cascade,
      record_id text not null,
      table_id text not null,
      fields jsonb not null,
      created_time timestamp(3) not null default current_timestamp,
      primary key (trash_id, record_id)
    )
  `.execute(db);
};

const context = {
  actorId: ActorId.create('usrFieldTrashTest1')._unsafeUnwrap(),
} as IExecutionContext;

/** Reads values as an undo does: the pages in one transaction. */
const pagesOf = (db: Kysely<IFieldTrashRecordDb>, { pages }: FieldTrashRecordValues) =>
  db.transaction().execute(async (trx) => {
    const read = [];
    const transaction = new PostgresUnitOfWorkTransaction(trx, 'data');
    for await (const page of pages(bindUnitOfWorkTransaction(context, transaction))) {
      read.push(page);
    }
    return read;
  });

const valuesIn = async (
  db: Kysely<IFieldTrashRecordDb>,
  repository: V2FieldTrashRepository,
  fieldId: string
) => {
  const values = await repository.getFieldTrashRecordValues(context, tableId, trashId, fieldId);
  const pages = await pagesOf(db, values._unsafeUnwrap());
  expect(values._unsafeUnwrap().hasValues).toBe(pages.length > 0);
  return pages.flatMap((page) => [...page._unsafeUnwrap()]);
};

/** The records of the entry as a restore by hand reads them. */
const recordsIn = async (repository: V2FieldTrashRepository) => {
  const trash = (await repository.getFieldTrash(context, tableId, trashId))._unsafeUnwrap();
  expect(trash.records).toEqual([]);
  const copy = (await trash.copyRecords!(2))._unsafeUnwrap();
  const pages = [];
  for await (const page of copy.pages()) pages.push(page._unsafeUnwrap());
  await copy.dispose();
  expect(pages.every((page) => page.length <= 2)).toBe(true);
  return pages.flat();
};

describe('field trash record values', () => {
  it('copies stored columns into the trash and reads them back in the API shape', async () => {
    const db = (await createV2PostgresPgliteDb({
      pg: { connectionString: 'memory://' },
    })) as unknown as Kysely<IFieldTrashRecordDb>;
    try {
      // jsonb takes the session offset for a timestamp; the read gives UTC back.
      await sql`set time zone 'Asia/Shanghai'`.execute(db);
      await createTrashTables(db);
      await sql`create schema "bseFieldTrashRec1"`.execute(db);
      await sql`
        create table "bseFieldTrashRec1"."tbl_values" (
          __id text primary key,
          text_field text,
          number_field double precision,
          date_field timestamptz,
          kept_field text
        )
      `.execute(db);
      await sql`
        insert into "bseFieldTrashRec1"."tbl_values" values
          ('rec1', 'a', 1, '2026-01-02T03:04:05Z', 'kept'),
          ('rec2', null, null, null, 'kept'),
          ('rec3', null, 2.5, null, null),
          -- Before the zone took a standard time its offset has seconds: +08:05:43.
          ('rec4', null, null, '1900-01-01T00:00:00Z', null)
      `.execute(db);
      await sql`
        insert into table_trash (id, table_id, resource_type, snapshot, created_by)
        values (${trashId}, ${tableId}, 'field', ${JSON.stringify({
          fields: [
            { id: textId, cellValueType: 'string' },
            { id: numberId, cellValueType: 'number' },
            { id: dateId, cellValueType: 'dateTime' },
            { id: goneId, cellValueType: 'string' },
          ],
          recordValues: FIELD_TRASH_RECORD_TABLE,
        })}, 'usrFieldTrashTest1')
      `.execute(db);

      await copyFieldTrashRecordValues(db, {
        trashId,
        tableId,
        dbTableName: 'bseFieldTrashRec1.tbl_values',
        columns: [
          { fieldId: textId, column: 'text_field' },
          { fieldId: numberId, column: 'number_field' },
          { fieldId: dateId, column: 'date_field' },
          // Already dropped: copies nothing, as a read of the column would.
          { fieldId: goneId, column: 'missing_field' },
        ],
      });

      const repository = new V2FieldTrashRepository(db as never, db as never);
      const trash = (await repository.getFieldTrash(context, tableId, trashId))._unsafeUnwrap();
      expect(
        (await repository.getFieldTrashSnapshotText(context, tableId, trashId))._unsafeUnwrap()
      ).toBe(trash.snapshot);
      expect(await recordsIn(repository)).toEqual([
        {
          id: 'rec1',
          fields: { [textId]: 'a', [numberId]: 1, [dateId]: '2026-01-02T03:04:05.000Z' },
        },
        { id: 'rec3', fields: { [numberId]: 2.5 } },
        { id: 'rec4', fields: { [dateId]: '1900-01-01T00:00:00.000Z' } },
      ]);
      expect(await valuesIn(db, repository, dateId)).toEqual([
        { recordId: 'rec1', value: '2026-01-02T03:04:05.000Z' },
        { recordId: 'rec4', value: '1900-01-01T00:00:00.000Z' },
      ]);
      expect(await valuesIn(db, repository, numberId)).toEqual([
        { recordId: 'rec1', value: 1 },
        { recordId: 'rec3', value: 2.5 },
      ]);
      expect(await valuesIn(db, repository, goneId)).toEqual([]);
      const restored = () => repository.getFieldTrashRestoredFields(context, tableId, trashId);
      expect((await restored())._unsafeUnwrap()).toEqual(new Map());
      // An undo notes how far it got with each field, for a retry to go on from there.
      for (const [fieldId, step] of [
        [numberId, 'values'],
        [numberId, 'field'],
        [textId, 'values'],
      ] as const) {
        (
          await repository.markFieldTrashFieldRestored(context, tableId, trashId, fieldId, step, [])
        )._unsafeUnwrap();
      }
      expect((await restored())._unsafeUnwrap()).toEqual(
        new Map([
          [numberId, 'field'],
          [textId, 'values'],
        ])
      );
      const found = (
        await repository.getFieldTrashRecordValues(context, tableId, trashId, numberId)
      )._unsafeUnwrap();
      expect((await pagesOf(db, found)).map((page) => page._unsafeUnwrap().length)).toEqual([2]);
      const check = (table = tableId) =>
        repository.checkFieldTrashRecordValues(context, table, trashId);
      expect((await check())._unsafeUnwrap()).toBeUndefined();
      expect((await check('tblFieldTrashOther')).isErr()).toBe(true);

      // Emptying the trash removes the values with the row.
      await sql`delete from table_trash where id = ${trashId}`.execute(db);
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from field_trash_record
      `.execute(db);
      expect(rows[0]?.n).toBe(0);
      const missing = await repository.getFieldTrashRecordValues(
        context,
        tableId,
        trashId,
        numberId
      );
      expect(missing._unsafeUnwrapErr()).toMatchObject({
        code: FIELD_TRASH_VALUES_MISSING,
        localization: { i18nKey: 'httpErrors.undoRedo.fieldTrashValuesMissing' },
      });
      expect((await check())._unsafeUnwrapErr().code).toBe(FIELD_TRASH_VALUES_MISSING);
      // Also for an undo that found them before.
      expect((await pagesOf(db, found)).map((page) => page._unsafeUnwrapErr().code)).toEqual([
        FIELD_TRASH_VALUES_MISSING,
      ]);
      expect((await restored())._unsafeUnwrapErr().code).toBe(FIELD_TRASH_VALUES_MISSING);
      // Nothing to note in a row that is gone.
      expect(
        (
          await repository.markFieldTrashFieldRestored(
            context,
            tableId,
            trashId,
            textId,
            'field',
            []
          )
        ).isOk()
      ).toBe(true);
      expect(
        (await repository.getFieldTrashSnapshotText(context, tableId, trashId))._unsafeUnwrapErr()
          .code
      ).toBe('restore_field_stream.trash_not_found');
    } finally {
      await db.destroy();
    }
  }, 30_000);

  it('copies many columns, without the empty cells but with the nulls inside of a cell', async () => {
    const db = (await createV2PostgresPgliteDb({
      pg: { connectionString: 'memory://' },
    })) as unknown as Kysely<IFieldTrashRecordDb>;
    try {
      await createTrashTables(db);
      const columns = Array.from({ length: 120 }, (_, index) => ({
        fieldId: `fldMany${index}`,
        column: `cell_${index}`,
      }));
      await sql`
        create table many (__id text primary key, ${sql.join(
          columns.map(({ column }) => sql`${sql.ref(column)} jsonb`)
        )})
      `.execute(db);
      // Every third cell is empty, and all of them in the last record.
      const cells = [{ a: null, b: [null, 1] }, [{ title: null }], null];
      const cellOf = (index: number) => sql`${JSON.stringify(cells[index % 3])}::jsonb`;
      await sql`
        insert into many (__id, ${sql.join(columns.map(({ column }) => sql.ref(column)))}) values
          ('rec1', ${sql.join(columns.map((_, i) => (i % 3 < 2 ? cellOf(i) : sql`null`)))}),
          ('rec2', ${sql.join(columns.map((_, i) => (i === 119 ? cellOf(0) : sql`null`)))}),
          ('rec3', ${sql.join(columns.map(() => sql`null`))})
      `.execute(db);
      await sql`
        insert into table_trash (id, table_id, resource_type, snapshot, created_by)
        values (${trashId}, ${tableId}, 'field', '{}', 'usrFieldTrashTest1')
      `.execute(db);

      await copyFieldTrashRecordValues(db, {
        trashId,
        tableId,
        dbTableName: 'public.many',
        columns,
      });
      const { rows } = await sql<{ id: string; fields: unknown }>`
        select record_id as id, fields from field_trash_record order by record_id
      `.execute(db);
      const copied = columns.flatMap(({ fieldId }, index) =>
        index % 3 < 2 ? [[fieldId, cells[index % 3]]] : []
      );
      expect(rows).toEqual([
        { id: 'rec1', fields: Object.fromEntries(copied) },
        { id: 'rec2', fields: { fldMany119: cells[0] } },
      ]);
    } finally {
      await db.destroy();
    }
  }, 30_000);

  it('reads the links of a field in the order its records are in, also for its other half', async () => {
    const db = (await createV2PostgresPgliteDb({
      pg: { connectionString: 'memory://' },
    })) as unknown as Kysely<IFieldTrashRecordDb>;
    try {
      await createTrashTables(db);
      const linkId = 'fldFieldTrashLink1';
      const halfId = 'fldFieldTrashHalf1';
      await sql`
        create table linked (__id text primary key, text_field text, link_field jsonb)
      `.execute(db);
      const cellOf = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id })));
      await sql`
        insert into linked values
          ('rec3', 'c', ${cellOf('recB', 'recA')}::jsonb),
          ('rec1', 'a', ${cellOf('recA')}::jsonb),
          ('rec2', 'b', ${cellOf('recA', 'recB')}::jsonb)
      `.execute(db);
      await sql`
        insert into table_trash (id, table_id, resource_type, snapshot, created_by)
        values (${trashId}, ${tableId}, 'field', ${JSON.stringify({
          fields: [
            { id: textId, type: 'singleLineText' },
            {
              id: linkId,
              type: 'link',
              options: {
                relationship: 'manyMany',
                foreignTableId: 'tblFieldTrashOther',
                symmetricFieldId: halfId,
              },
            },
          ],
          recordValues: FIELD_TRASH_RECORD_TABLE,
        })}, 'usrFieldTrashTest1')
      `.execute(db);
      await copyFieldTrashRecordValues(db, {
        trashId,
        tableId,
        dbTableName: 'public.linked',
        columns: [
          { fieldId: textId, column: 'text_field' },
          { fieldId: linkId, column: 'link_field' },
        ],
      });

      const repository = new V2FieldTrashRepository(db as never, db as never);
      const valuesOf = (fieldId: string) => valuesIn(db, repository, fieldId);
      expect((await valuesOf(textId)).map(({ recordId }) => recordId)).toEqual([
        'rec1',
        'rec2',
        'rec3',
      ]);
      expect((await valuesOf(linkId)).map(({ recordId }) => recordId)).toEqual([
        'rec3',
        'rec1',
        'rec2',
      ]);
      // A restore by hand reads all fields at once.
      expect((await recordsIn(repository)).map(({ id }) => id)).toEqual(['rec3', 'rec1', 'rec2']);
      // What links these records from the other table shows them in that order.
      expect(await valuesOf(halfId)).toEqual([
        { recordId: 'recB', value: [{ id: 'rec3' }, { id: 'rec2' }] },
        { recordId: 'recA', value: [{ id: 'rec3' }, { id: 'rec1' }, { id: 'rec2' }] },
      ]);
    } finally {
      await db.destroy();
    }
  }, 30_000);

  it('reads a long column in pages, with what a later delete found in it', async () => {
    const db = (await createV2PostgresPgliteDb({
      pg: { connectionString: 'memory://' },
    })) as unknown as Kysely<IFieldTrashRecordDb>;
    try {
      await createTrashTables(db);
      const count = 2 * FIELD_TRASH_VALUES_PAGE_SIZE;
      const laterId = 'oprFieldTrashRec02';
      const fields = [
        { id: numberId, type: 'number', cellValueType: 'number' },
        { id: textId, type: 'singleLineText', cellValueType: 'string' },
      ];
      const putInTrash = async (id: string, minute: number, snapshot: object) => {
        await sql`
          insert into table_trash (id, table_id, resource_type, snapshot, created_time, created_by)
          values (${id}, ${tableId}, 'field', ${JSON.stringify({
            fields,
            recordValues: FIELD_TRASH_RECORD_TABLE,
            ...snapshot,
          })}, now() + ${minute} * interval '1 minute', 'usrFieldTrashTest1')
        `.execute(db);
        await sql`
          insert into field_trash_record (trash_id, table_id, record_id, fields, created_time)
          select ${id}, ${tableId}, 'rec' || lpad(n::text, 5, '0'),
            jsonb_build_object(${numberId}::text, n * ${10 ** minute}::int),
            now() + ${minute} * interval '1 minute'
          from generate_series(1, ${count}::int) n where ${minute} = 0 or n % 2 = 0
        `.execute(db);
      };
      await putInTrash(trashId, 0, {});
      const repository = new V2FieldTrashRepository(db as never, db as never);
      const read = async (fieldId: string) =>
        (
          await repository.getFieldTrashRecordValues(context, tableId, trashId, fieldId)
        )._unsafeUnwrap();
      const sizes = async (values: FieldTrashRecordValues) =>
        (await pagesOf(db, values)).map((page) => page._unsafeUnwrap().length);
      expect(await sizes(await read(numberId))).toEqual([count / 2, count / 2]);
      expect((await read(textId)).hasValues).toBe(false);

      // Every other record had another value when the field was deleted again.
      await putInTrash(laterId, 1, {});
      const values = await read(numberId);
      expect(values.laterTrashIds).toEqual([laterId]);
      const pages = (await pagesOf(db, values)).map((page) => page._unsafeUnwrap());
      expect(pages.map((page) => page.length)).toEqual([count / 2, count / 2]);
      expect(pages[1]!.slice(-2)).toEqual([
        { recordId: `rec${String(count - 1).padStart(5, '0')}`, value: count - 1 },
        { recordId: `rec${String(count).padStart(5, '0')}`, value: count * 10 },
      ]);
      // The same values again for a transaction that is tried again.
      expect(await sizes(values)).toEqual([count / 2, count / 2]);

      // It is back from there, so what those records had is replaced by what they have now.
      await sql`update table_trash set snapshot = (snapshot::jsonb
        || ${JSON.stringify({ restoredFields: { [numberId]: 'field' } })}::jsonb)::text
        where id = ${laterId}`.execute(db);
      const left = await read(numberId);
      expect(left.hasValues).toBe(true);
      expect(await sizes(left)).toEqual([count / 2]);
      await sql`delete from field_trash_record where trash_id = ${trashId}
        and right(record_id, 1) in ('1', '3', '5', '7', '9')`.execute(db);
      expect((await read(numberId)).hasValues).toBe(false);
    } finally {
      await db.destroy();
    }
  }, 30_000);

  it('keeps the values in the schema a BYODB data database is scoped to', async () => {
    const root = (await createV2PostgresPgliteDb({
      pg: { connectionString: 'memory://' },
    })) as unknown as Kysely<IFieldTrashRecordDb>;
    try {
      await sql`create schema byodb_internal`.execute(root);
      await createTrashTables(root, 'byodb_internal');
      await sql`create schema "bseFieldTrashRec2"`.execute(root);
      await sql`
        create table "bseFieldTrashRec2"."tbl_values" (__id text primary key, text_field text)
      `.execute(root);
      await sql`
        insert into "bseFieldTrashRec2"."tbl_values" values ('rec1', 'a'), ('rec2', null)
      `.execute(root);
      await sql`
        insert into byodb_internal.table_trash (id, table_id, resource_type, snapshot, created_by)
        values (${trashId}, ${tableId}, 'field', ${JSON.stringify({
          fields: [{ id: textId, cellValueType: 'string' }],
          recordValues: FIELD_TRASH_RECORD_TABLE,
        })}, 'usrFieldTrashTest1')
      `.execute(root);
      // A BYODB container scopes its data database with withSchema; outside a transaction the
      // search_path names public only, where these tables do not exist.
      const db = root.withSchema('byodb_internal');
      const copy = () =>
        copyFieldTrashRecordValues(db, {
          trashId,
          tableId,
          dbTableName: 'bseFieldTrashRec2.tbl_values',
          columns: [{ fieldId: textId, column: 'text_field' }],
        });
      await copy();
      // A replay copies into the same row again.
      await copy();

      const repository = new V2FieldTrashRepository(db as never, db as never);
      expect(await recordsIn(repository)).toEqual([{ id: 'rec1', fields: { [textId]: 'a' } }]);
      expect(await valuesIn(db, repository, textId)).toEqual([{ recordId: 'rec1', value: 'a' }]);
      expect((await repository.checkFieldTrashRecordValues(context, tableId, trashId)).isOk()).toBe(
        true
      );

      await deleteFieldTrashRecordValues(db, trashId);
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from byodb_internal.field_trash_record
      `.execute(root);
      expect(rows[0]?.n).toBe(0);
    } finally {
      await root.destroy();
    }
  }, 30_000);

  it('adds copied values to the records a snapshot carried inline', () => {
    expect(
      mergeFieldTrashRecords(
        [
          { id: 'rec1', fields: { [textId]: 'inline' } },
          { id: 'rec2', fields: { [textId]: 'only inline' } },
        ],
        [
          { id: 'rec1', fields: { [numberId]: 1 } },
          { id: 'rec3', fields: { [numberId]: 3 } },
        ]
      )
    ).toEqual([
      { id: 'rec1', fields: { [textId]: 'inline', [numberId]: 1 } },
      { id: 'rec2', fields: { [textId]: 'only inline' } },
      { id: 'rec3', fields: { [numberId]: 3 } },
    ]);
  });
});
