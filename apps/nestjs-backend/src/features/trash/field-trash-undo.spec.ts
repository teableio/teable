import { readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { KeyvUndoRedoStore } from '@teable/v2-adapter-undo-redo-keyv';
import {
  ActorId,
  AggregateTableRecordsQuery,
  BaseId,
  CreateFieldCommand,
  CreateRecordCommand,
  CreateTableCommand,
  CreateViewCommand,
  DeleteFieldCommand,
  DeleteFieldsCommand,
  DeleteRecordsCommand,
  domainError,
  DuplicateFieldCommand,
  FIELD_TRASH_VALUES_MISSING,
  FieldId,
  FieldUndoRedoReplayService,
  FieldUndoRedoSnapshotService,
  ListTableRecordsQuery,
  MemoryUndoRedoStore,
  RedoCommand,
  RestoreFieldStreamCommand,
  startOperationAttribution,
  UndoCommand,
  UpdateFieldCommand,
  UpdateRecordCommand,
  UpdateRecordsCommand,
  UpdateViewColumnMetaCommand,
  UpdateViewFilterCommand,
  UpdateViewGroupCommand,
  UpdateViewOptionsCommand,
  UpdateViewSortCommand,
  v2CoreTokens,
  type AggregateTableRecordsResult,
  type DomainError,
  type CreateRecordResult,
  type CreateTableResult,
  type CreateViewResult,
  type ICommandBus,
  type IExecutionContext,
  type IPublicCommand,
  type IQueryBus,
  type ITableRecordRepository,
  type ListTableRecordsResult,
  type RedoResult,
  type RestoreFieldStreamEvent,
  type RestoreFieldStreamResult,
  type UndoResult,
} from '@teable/v2-core';
import Keyv from 'keyv';
import { CompiledQuery, sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it as registerCase,
  vi,
} from 'vitest';

vi.mock('@teable/db-main-prisma', () => ({
  PrismaModule: class PrismaModule {},
  DataPrismaModule: class DataPrismaModule {},
  PrismaService: class PrismaService {},
  MetaPrismaService: class MetaPrismaService {},
  PgPoolRegistry: class PgPoolRegistry {},
  DataPrismaService: class DataPrismaService {},
}));
// Importing it would register projections that only the application's container can resolve.
vi.mock('../v2/v2-container.service', () => ({
  V2ContainerService: class V2ContainerService {},
}));

import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '../../../../../packages/v2/container-node-test/src';
import type { V2ContainerService } from '../v2/v2-container.service';
import { V2FieldDeleteSnapshotSink } from '../v2/v2-field-delete-compat.service';
import {
  FIELD_TRASH_UNDO_TYPE,
  fieldTrashRecordWritesEnabled,
  fieldTrashUndoHoldSeconds,
  DELETE_EMPTIED_FIELD_TRASH_SQL,
  DELETE_FIELD_TRASH_RECORDS_SQL,
  FIELD_TRASH_GENERATION_SQL,
  HOLD_EMPTIED_FIELD_TRASH_SQL,
  MARK_EMPTIED_FIELD_REDO_SQL,
  SWEEP_HELD_FIELD_TRASH_SQL,
} from './field-trash-record';
import {
  V2FieldTrashRepository,
  V2RecordsDeletedTableTrashProjection,
} from './v2-table-trash.service';

/**
 * Vitest runs files at the same time and the cases of a file one by one. These would take ten
 * minutes in one, so the `-part` files import this one, and each file runs the cases that are its
 * turn. Filter by `field-trash-undo` to run them all.
 */
const running = expect.getState().testPath!;
const parts = readdirSync(dirname(running))
  .filter((name) => /^field-trash-undo(?:-part\d+)?\.spec\.ts$/.test(name))
  .sort();
const part = parts.indexOf(basename(running));
if (part < 0) throw new Error(`${running} would run none of the cases it imports`);
let turn = 0;
const isTurn = () => turn++ % parts.length === part;
const it = Object.assign(
  (...definition: Parameters<typeof registerCase>) => {
    if (isTurn()) registerCase(...definition);
  },
  {
    each: (rows: ReadonlyArray<unknown>) => registerCase.each(rows.filter(isTurn)),
    // Not split: a file without the focused case would run all of its own.
    only: registerCase.only,
  }
) as typeof registerCase;

const newFieldId = () => FieldId.generate()._unsafeUnwrap().toString();

const timeout = 60_000;
const lost = FIELD_TRASH_VALUES_MISSING;

describe.each([
  ['memory', () => new MemoryUndoRedoStore()],
  ['keyv', () => new KeyvUndoRedoStore(new Keyv())],
] as const)(
  'undo of field deletes whose values are in the trash (%s store)',
  { timeout },
  (store, newStore) => {
    let runtime: IV2NodeTestContainer;
    let db: Kysely<never>;
    let metaDb: Kysely<never>;
    let trash: V2FieldTrashRepository;
    let sink: V2FieldDeleteSnapshotSink;
    let tableId: string;
    let viewId: string;
    let recordIds: string[];
    let title: string;
    let amount: string;

    const contextOf = (windowId: string): IExecutionContext => ({
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
      windowId,
    });

    const run = async <TResult>(command: IPublicCommand, windowId = 'a') =>
      (
        await runtime.container
          .resolve<ICommandBus>(v2CoreTokens.commandBus)
          .execute<IPublicCommand, TResult>(contextOf(windowId), command)
      ).mapErr((error) => (error.code === FIELD_TRASH_VALUES_MISSING ? error.code : error.message));

    const done = async <TResult>(command: IPublicCommand, windowId = 'a') =>
      (await run<TResult>(command, windowId)).match(
        (value) => value,
        (error) => {
          throw new Error(`${command.constructor.name} failed: ${error}`);
        }
      );

    /** 'done', 'empty' or why it failed. */
    const replay = async (type: typeof UndoCommand | typeof RedoCommand, windowId = 'a') => {
      const result = await run<UndoResult | RedoResult>(
        type.create({ tableId, windowId })._unsafeUnwrap(),
        windowId
      );
      return result.match(
        (value) => (value.replay ? 'done' : 'empty'),
        (error) => error
      );
    };
    const undo = (windowId?: string) => replay(UndoCommand, windowId);
    const redo = (windowId?: string) => replay(RedoCommand, windowId);

    const editRecord = (recordId: string, fields: Record<string, unknown>, windowId?: string) =>
      done(
        UpdateRecordCommand.create({
          tableId,
          recordId,
          fieldKeyType: 'id',
          fields,
        })._unsafeUnwrap(),
        windowId
      );
    const edit = (fields: Record<string, unknown>, windowId?: string) =>
      editRecord(recordIds[0]!, fields, windowId);

    const createField = async (
      field: Record<string, unknown>,
      id = newFieldId(),
      windowId?: string
    ) => {
      await done(
        CreateFieldCommand.create({
          baseId: runtime.baseId.toString(),
          tableId,
          field: { id, ...field },
        })._unsafeUnwrap(),
        windowId
      );
      return id;
    };

    const createFormula = (rest: string) =>
      createField({
        type: 'formula',
        name: 'Formula',
        options: { expression: `{${amount}} ${rest}` },
      });

    const rename = (fieldId: string) =>
      done(
        UpdateFieldCommand.create({ tableId, fieldId, field: { name: 'Renamed' } })._unsafeUnwrap()
      );

    const deleteFields = (fieldIds: string[], windowId?: string) => {
      const target = { baseId: runtime.baseId.toString(), tableId };
      return done(
        fieldIds.length === 1
          ? DeleteFieldCommand.create({ ...target, fieldId: fieldIds[0] })._unsafeUnwrap()
          : DeleteFieldsCommand.create({ ...target, fieldIds })._unsafeUnwrap(),
        windowId
      );
    };

    /** The values are gone: emptied before they were kept for an undo, or too long ago. */
    const loseTrash = () => sql`delete from table_trash where table_id = ${tableId}`.execute(db);

    const hold = fieldTrashUndoHoldSeconds(86400);
    /** Told by a restore that values wait for an undo, and for how long. */
    const onHeld = vi.fn();
    const age = (seconds: number) =>
      sql`update table_trash set created_time = created_time - ${seconds} * interval '1 second'
        where table_id = ${tableId}`.execute(db);
    /** `holdNow`: the hold configured where it runs. */
    const sweepTrash = (holdNow = hold) =>
      db.executeQuery(
        CompiledQuery.raw(SWEEP_HELD_FIELD_TRASH_SQL, [tableId, FIELD_TRASH_UNDO_TYPE, holdNow])
      );
    /**
     * What emptying the trash does with deleted fields: their metadata goes, the values an undo
     * reads wait, and a redo whose undo carries them leaves a mark without them. `meanwhile`:
     * what others do after the entries were read, before they are taken out of the trash.
     */
    const emptyTrash = async (holdNow = hold, meanwhile?: () => Promise<void>) => {
      await sweepTrash(holdNow);
      await sql`delete from field where table_id = ${tableId} and deleted_time is not null`.execute(
        db
      );
      const { rows } = await sql<{
        id: string;
        generation: string;
        reads: boolean;
        redo: boolean;
        copied: boolean;
      }>`
        select id, ${sql.raw(FIELD_TRASH_GENERATION_SQL)} as generation, coalesce(snapshot::json ->> 'undoReadsValues' = 'true', false) as reads,
          snapshot::json ->> 'replayOperationId' is not null as redo,
          coalesce(snapshot::json ->> 'recordValues' = 'field_trash_record', false) as copied
        from table_trash where table_id = ${tableId} and resource_type = 'field'
      `.execute(db);
      await meanwhile?.();
      const asRead = (of: typeof rows) => [
        tableId,
        'field',
        of.map((row) => row.id),
        of.map((row) => row.generation),
      ];
      const keep = async (statement: string, of: typeof rows) => {
        const kept = await db.executeQuery<{ id: string }>(
          CompiledQuery.raw(statement, [...asRead(of), FIELD_TRASH_UNDO_TYPE, holdNow])
        );
        return kept.rows.map(({ id }) => id);
      };
      await keep(
        HOLD_EMPTIED_FIELD_TRASH_SQL,
        rows.filter((row) => row.reads)
      );
      const marked = await keep(
        MARK_EMPTIED_FIELD_REDO_SQL,
        fieldTrashRecordWritesEnabled() ? rows.filter((row) => !row.reads && row.redo) : []
      );
      await db.executeQuery(
        CompiledQuery.raw(DELETE_FIELD_TRASH_RECORDS_SQL, [
          rows.filter((row) => row.copied && marked.includes(row.id)).map((row) => row.id),
        ])
      );
      await db.executeQuery(CompiledQuery.raw(DELETE_EMPTIED_FIELD_TRASH_SQL, asRead(rows)));
    };
    /** The hold the deletes and restores of this instance are configured with from now on. */
    const configureHold = (seconds: number) => {
      Object.assign(sink, { undoHoldSeconds: seconds });
      Object.assign(trash, { undoHoldSeconds: seconds });
    };
    const fieldType = async (fieldId: string) =>
      (await sql<{ type: string }>`select type from field where id = ${fieldId}`.execute(db))
        .rows[0]?.type;
    /** The cells of each record in a column, while the table has it. */
    const column = async (columnName: string, ids = recordIds) => {
      const { fields } = await tableState();
      const [schema, name] = fields[0]!.tableName.split('.');
      const { rows } = await sql<{ id: string; value: unknown }>`
        select __id as id, ${sql.ref(columnName)} as value from ${sql.table(`${schema}.${name}`)}
      `.execute(db);
      return ids.map((id) => rows.find((row) => row.id === id)?.value ?? null);
    };
    /** Writes a cell past what a new edit is checked for; one with JSON as its text. */
    const setCell = async (columnName: string, recordId: string, value: unknown) => {
      const { fields } = await tableState();
      const [schema, name] = fields[0]!.tableName.split('.');
      await sql`update ${sql.table(`${schema}.${name}`)} set ${sql.ref(columnName)} = ${value}
        where __id = ${recordId}`.execute(db);
    };
    /** The amount of each record, while the table has the field. */
    const amounts = () => column('Amount');
    /** What a restore does with the entry once the fields are back. */
    const takeOutOfTrash = async (trashId: string) => {
      const context = contextOf('b');
      const entry = (await trash.getFieldTrash(context, tableId, trashId))._unsafeUnwrap();
      (await trash.deleteFieldTrashIfCurrent(context, entry, []))._unsafeUnwrap();
    };
    /** Restores this entry of the trash, or the only one, in another window. */
    const tryRestoreFromTrash = async (trashId?: string) => {
      const [entry] = await trashRows();
      const events = await done<RestoreFieldStreamResult>(
        RestoreFieldStreamCommand.create({
          tableId,
          trashId: trashId ?? entry!.id,
        })._unsafeUnwrap(),
        'b'
      );
      let last: RestoreFieldStreamEvent | undefined;
      for await (const event of events) last = event;
      return last?.id === 'error' ? last.message : last?.id;
    };
    const restoreFromTrash = async (trashId?: string) =>
      expect(await tryRestoreFromTrash(trashId)).toBe('done');
    /** The next command runs, but the undo history does not hear of it. */
    const failNextProgress = () =>
      vi
        .spyOn(
          runtime.container.resolve<MemoryUndoRedoStore>(v2CoreTokens.undoRedoStore),
          'markProgress'
        )
        .mockResolvedValueOnce(err(domainError.unexpected({ message: 'progress lost' })));
    /** An undo gets as far as a field it cannot write the values of, after `written` it can. */
    const failNextValues = (written = 0) => {
      const repository = runtime.container.resolve<ITableRecordRepository>(
        v2CoreTokens.tableRecordRepository
      );
      const write = repository.updateManyStream.bind(repository);
      const writing = vi.spyOn(repository, 'updateManyStream');
      for (let index = 0; index < written; index++) writing.mockImplementationOnce(write);
      writing.mockResolvedValueOnce(err(domainError.unexpected({ message: 'values not written' })));
    };
    /** An undo restores a field, but its row does not note it at that step, `noted` it does. */
    const failNextNote = (noted = 0) => {
      const note = trash.markFieldTrashFieldRestored.bind(trash);
      const noting = vi.spyOn(trash, 'markFieldTrashFieldRestored');
      for (let index = 0; index < noted; index++) noting.mockImplementationOnce(note);
      noting.mockResolvedValueOnce(err(domainError.unexpected({ message: 'not noted' })));
    };
    /** An undo gets as far as this field, until it is restored. */
    const failReplayOf = (fieldId: string) => {
      const { replay } = FieldUndoRedoReplayService.prototype;
      return vi
        .spyOn(FieldUndoRedoReplayService.prototype, 'replay')
        .mockImplementation(async function (this: FieldUndoRedoReplayService, context, params) {
          return params.snapshot.field.id === fieldId
            ? err(domainError.unexpected({ message: 'field not restored' }))
            : replay.call(this, context, params);
        });
    };
    const trashRows = async () => {
      const { rows } = await sql<{ id: string; type: string; values: number }>`
        select t.id, t.resource_type as type,
          (select count(*)::int from field_trash_record r where r.trash_id = t.id) as values
        from table_trash t where t.table_id = ${tableId}
      `.execute(db);
      return rows;
    };

    /** The entry the last delete put into the trash. */
    const lastDelete = async () => {
      const { rows } = await sql<{ id: string }>`
        select id from table_trash where table_id = ${tableId} and resource_type = 'field'
        order by created_time desc limit 1
      `.execute(db);
      return rows[0]!.id;
    };
    /** How many values of cells this reads from the trash. */
    const valuesReadBy = async (reading: () => Promise<unknown>) => {
      let count = 0;
      const read = trash.getFieldTrashRecordValues.bind(trash);
      const reads = vi.spyOn(trash, 'getFieldTrashRecordValues');
      reads.mockImplementation(async (...args) =>
        (await read(...args)).map((values) => ({
          ...values,
          pages: async function* (context) {
            for await (const page of values.pages(context)) {
              count += page._unsafeUnwrap().length;
              yield page;
            }
          },
        }))
      );
      await reading().finally(() => reads.mockRestore());
      return count;
    };

    /** The table as another database has it once its space moved there, numbered anew. */
    const moveTable = async () => {
      const { fields } = await tableState();
      const [schema, name] = fields[0]!.tableName.split('.');
      const [table, copy] = [`${schema}.${name}`, `${schema}.copy`].map((id) => sql.table(id));
      const { rows: triggers } = await sql<{ definition: string }>`
        select pg_get_triggerdef(oid) as definition from pg_trigger
        where tgrelid = to_regclass(${`"${schema}"."${name}"`}) and not tgisinternal
      `.execute(db);
      await sql`create table ${copy} (like ${table} including all excluding defaults)`.execute(db);
      await sql`insert into ${copy} select * from ${table}`.execute(db);
      await sql`drop table ${table}`.execute(db);
      await sql`alter table ${copy} rename to ${sql.ref(name!)}`.execute(db);
      for (const { definition } of triggers) await sql.raw(definition).execute(db);
    };

    /** The fields with their error flag, and the first record's stored cells. */
    const tableState = async () => {
      const { rows: fields } = await sql<{ id: string; tableName: string }>`
        select f.id, f.name, f.has_error as "hasError", t.db_table_name as "tableName"
        from field f join table_meta t on t.id = f.table_id
        where f.table_id = ${tableId} and f.deleted_time is null order by f.id
      `.execute(db);
      const [schema, name] = fields[0]!.tableName.split('.');
      const { rows: records } = await sql<Record<string, unknown>>`
        select * from ${sql.table(`${schema}.${name}`)} where __id = ${recordIds[0]}
      `.execute(db);
      return { fields, records };
    };

    /** The same without what any write of the record changes. */
    const content = async () => {
      const { fields, records } = await tableState();
      const { __last_modified_time: _time, __version: _version, ...cells } = records[0]!;
      return { fields, cells };
    };

    /** Does this in another table. */
    const within = async <T>(otherId: string, act: () => Promise<T>) => {
      const own = tableId;
      tableId = otherId;
      return act().finally(() => (tableId = own));
    };

    const viewsWithColumns = async () => {
      const { rows } = await sql<{ id: string; columns: Record<string, { order?: number }> }>`
        select id, column_meta::jsonb as columns from view where table_id = ${tableId} order by id
      `.execute(metaDb);
      return rows;
    };
    /** What each view says about the column of a field, and which one it is there. */
    const columnsOf = async (fieldId: string) =>
      (await viewsWithColumns()).map(({ columns }) => {
        const at = (id: string) => columns[id]?.order ?? Infinity;
        const { order: _order, ...settings } = columns[fieldId] ?? {};
        const inOrder = Object.keys(columns).sort((one, other) => at(one) - at(other));
        return { ...settings, index: inOrder.indexOf(fieldId) };
      });
    const showColumn = async (
      fieldId: string,
      columnMeta: Record<string, unknown>,
      windowId?: string
    ) => {
      for (const { id } of await viewsWithColumns()) {
        await done(
          UpdateViewColumnMetaCommand.create({
            tableId,
            viewId: id,
            columnMeta: [{ fieldId, columnMeta }],
          })._unsafeUnwrap(),
          windowId
        );
      }
    };

    /** The first record's title and, while the table has it, amount. */
    const values = async () => {
      const { fields, records } = await tableState();
      const has = (fieldId: string) => fields.some((field) => field.id === fieldId);
      return [records[0]!.Title, has(amount) ? records[0]!.Amount : 'no field'];
    };

    const kindOf = async (fieldId: string) =>
      (
        await sql<{ type: string; isLookup: boolean | null }>`
          select type, is_lookup as "isLookup" from field where id = ${fieldId}
        `.execute(db)
      ).rows[0];

    /** A link of the table to itself. */
    const linkToSelf = () =>
      createField({
        type: 'link',
        name: 'Related',
        options: {
          relationship: 'manyMany',
          foreignTableId: tableId,
          lookupFieldId: title,
          isOneWay: true,
        },
      });

    /** What the table says each field is, without what any change of it bumps. */
    const definitions = async () =>
      (
        await sql<Record<string, unknown>>`
          select id, name, description, type, options::jsonb as options, meta::jsonb as meta,
            ai_config::jsonb as "aiConfig", lookup_options::jsonb as "lookupOptions",
            cell_value_type as "cellValueType", is_multiple_cell_value as "isMultipleCellValue",
            db_field_type as "dbFieldType", db_field_name as "dbFieldName", not_null as "notNull",
            "unique", is_computed as "isComputed", is_lookup as "isLookup",
            is_conditional_lookup as "isConditionalLookup", has_error as "hasError"
          from field where table_id = ${tableId} and deleted_time is null order by id
        `.execute(db)
      ).rows;

    const viewQuery = async (ofView = viewId) =>
      (
        await sql<Record<'filter' | 'sort' | 'group', unknown>>`
          select filter::jsonb as filter, sort::jsonb as sort, "group"::jsonb as "group"
          from view where id = ${ofView}
        `.execute(db)
      ).rows[0]!;

    const sortView = (...sortObjs: Array<Record<string, unknown>>) =>
      done(
        UpdateViewSortCommand.create({ tableId, viewId, sort: { sortObjs } })._unsafeUnwrap(),
        'setup'
      );

    const groupView = (fieldId: string, windowId: string) =>
      done(
        UpdateViewGroupCommand.create({
          tableId,
          viewId,
          group: [{ fieldId, order: 'asc' }],
        })._unsafeUnwrap(),
        windowId
      );

    const filterView = (
      filterSet: Array<Record<string, unknown>>,
      windowId = 'setup',
      conjunction = 'and'
    ) =>
      done(
        UpdateViewFilterCommand.create({
          tableId,
          viewId,
          filter: { conjunction, filterSet },
        })._unsafeUnwrap(),
        windowId
      );

    const updateField = (fieldId: string, field: Record<string, unknown>, windowId?: string) =>
      done(UpdateFieldCommand.create({ tableId, fieldId, field })._unsafeUnwrap(), windowId);

    const setStatistic = (fieldId: string, statisticFunc: string, windowId: string) =>
      done(
        UpdateViewColumnMetaCommand.create({
          tableId,
          viewId,
          columnMeta: [{ fieldId, columnMeta: { statisticFunc } }],
        })._unsafeUnwrap(),
        windowId
      );
    /** What the view says under its columns, or why it says nothing. */
    const statistics = async () => {
      const result = await runtime.container
        .resolve<IQueryBus>(v2CoreTokens.queryBus)
        .execute<AggregateTableRecordsQuery, AggregateTableRecordsResult>(
          contextOf('reader'),
          AggregateTableRecordsQuery.create({ tableId, viewId })._unsafeUnwrap()
        );
      return result.match(
        ({ values }) => values.map((each) => [each.fieldId.toString(), each.statisticFunc]),
        (error) => error.message
      );
    };

    beforeAll(async () => {
      // The database has one session here: when a timer updates the activity of computed fields in
      // a transaction of its own, its commit ends the one of an undo, and the cursor in it.
      vi.stubEnv('COMPUTED_ACTIVITY_ASYNC_PROJECTION', 'false');
      runtime = await createV2NodeTestContainer({ connectionString: 'memory://' });
      db = runtime.container.resolve(v2DataDbTokens.db);
      runtime.container.registerInstance(v2CoreTokens.undoRedoStore, newStore());
      metaDb = runtime.container.resolve<Kysely<never>>(v2MetaDbTokens.db);
      trash = new V2FieldTrashRepository(db as never, metaDb as never, hold, onHeld);
      runtime.container.registerInstance(v2CoreTokens.fieldTrashRepository, trash);
      sink = new V2FieldDeleteSnapshotSink(
        metaDb as never,
        { getContainerForTable: async () => runtime.container } as unknown as V2ContainerService,
        hold
      );
      runtime.container.registerInstance(v2CoreTokens.fieldDeleteSnapshotSink, sink);
      // Importing the repository subscribes it. What deleted records leave in the trash is not
      // what this is about.
      runtime.container.registerInstance(V2RecordsDeletedTableTrashProjection, {
        handle: async () => ok(undefined),
      } as unknown as V2RecordsDeletedTableTrashProjection);
    }, 2 * timeout);

    afterAll(async () => {
      await runtime.dispose();
    }, timeout);

    beforeEach(async () => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
      const { table } = await done<CreateTableResult>(
        CreateTableCommand.create({
          baseId: runtime.baseId.toString(),
          name: 'Field trash undo',
          fields: [
            { type: 'singleLineText', name: 'Title', isPrimary: true },
            { type: 'number', name: 'Amount' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      );
      tableId = table.id().toString();
      viewId = table.views()[0]!.id().toString();
      [title, amount] = table.getFields().map((field) => field.id().toString()) as [string, string];
      recordIds = [];
      for (const name of ['first', 'second', 'third']) {
        const { record } = await done<CreateRecordResult>(
          CreateRecordCommand.create({ tableId, fields: { [title]: name } })._unsafeUnwrap(),
          'setup'
        );
        recordIds.push(record.id().toString());
      }
    }, timeout);

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      configureHold(hold);
    });

    // In each of these some older change cannot be undone, or not in full, without the field.
    const changes: Array<[string, () => Promise<unknown>]> = [
      ['an edit of it and another field', () => edit({ [title]: 'edited', [amount]: 7 })],
      ['a rename of it', () => rename(amount)],
      ['a deleted formula over it', async () => deleteFields([await createFormula('* 2')])],
      ['a renamed formula over it', async () => rename(await createFormula('& "!"'))],
      [
        'a bulk delete with a formula that needs it through another one',
        async () => {
          const other = await createField({ type: 'number', name: 'Other' });
          const direct = await createFormula('* 2');
          const indirect = await createField({
            type: 'formula',
            name: 'Indirect',
            options: { expression: `{${direct}} * 2` },
          });
          await edit({ [title]: 'edited', [other]: 23 });
          await deleteFields([other, indirect]);
        },
      ],
    ];

    it.each(changes)(
      'undoes a delete emptied from the trash and the changes before it, after %s',
      async (_what, change) => {
        await edit({ [title]: 'before', [amount]: 5 });
        await change();
        const state = await content();
        await deleteFields([amount]);
        await emptyTrash();
        // The change may have deleted fields too.
        const held = await trashRows();
        expect(held.map((row) => row.type)).toContain(FIELD_TRASH_UNDO_TYPE);
        expect(new Set(held.map((row) => row.type)).size).toBe(1);

        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
        expect(await trashRows()).toHaveLength(held.length - 1);
        let undone = 0;
        for (let result = await undo(); result !== 'empty'; result = await undo()) {
          expect(result).toBe('done');
          undone += 1;
        }
        expect(undone).toBeGreaterThan(1);
        expect(await values()).toEqual(['first', null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('keeps an emptied delete out of the trash, and puts a redo of it back in', async () => {
      await edit({ [amount]: 5 });
      await deleteFields([amount]);
      await emptyTrash();
      const [held] = await trashRows();
      const context = contextOf('a');

      for (const read of [
        await trash.getFieldTrash(context, tableId, held!.id),
        await trash.getFieldTrashSnapshotText(context, tableId, held!.id),
      ]) {
        expect(read.isErr() && read.error.code).toBe('restore_field_stream.trash_not_found');
      }
      // Emptying the trash again leaves it for the undo.
      await emptyTrash();
      expect(await trashRows()).toEqual([held]);

      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 5]);
      expect(await redo()).toBe('done');
      expect(await trashRows()).toEqual([{ id: held!.id, type: 'field', values: 1 }]);
      expect((await trash.getFieldTrash(context, tableId, held!.id)).isOk()).toBe(true);
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 5]);
    });

    it('holds the values for an undo when a restore takes the entry out of the trash', async () => {
      await edit({ [amount]: 5 });
      await deleteFields([amount]);
      const context = contextOf('a');
      const [entry] = await trashRows();
      const read = async () =>
        (await trash.getFieldTrash(context, tableId, entry!.id))._unsafeUnwrap();
      const stale = await read();
      await sql`update table_trash set created_by = created_by where id = ${entry!.id}`.execute(db);

      // Not the generation the restore read: a redo wrote the row again.
      onHeld.mockClear();
      await trash.deleteFieldTrashIfCurrent(context, stale, []);
      expect(await trashRows()).toEqual([entry]);
      expect(onHeld).not.toHaveBeenCalled();
      await age(hold - 600);
      await trash.deleteFieldTrashIfCurrent(context, await read(), []);
      expect(await trashRows()).toEqual([{ ...entry, type: FIELD_TRASH_UNDO_TYPE }]);
      expect(onHeld.mock.calls).toEqual([[tableId, hold]]);
      // Counted from the restore, not from the delete.
      await age(hold - 600);
      await sweepTrash();
      expect(await trashRows()).toHaveLength(1);

      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 5]);
      expect(await trashRows()).toEqual([]);
    });

    // The undo reads the row it was told of, whatever format a later redo writes into it.
    it.each(['emptied from', 'restored from'])(
      'holds the values for an undo when writes were disabled before the redo, and it is %s the trash',
      async (how) => {
        await edit({ [title]: 'edited', [amount]: 7 });
        await deleteFields([amount]);
        expect(await undo()).toBe('done');
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
        expect(await redo()).toBe('done');
        const [entry] = await trashRows();
        expect(entry).toMatchObject({ type: 'field', values: 0 });

        if (how === 'emptied from') await emptyTrash();
        else await takeOutOfTrash(entry!.id);
        expect(await trashRows()).toEqual([{ ...entry, type: FIELD_TRASH_UNDO_TYPE }]);

        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['edited', 7]);
        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['first', null]);
      }
    );

    it('keeps only the mark of a redo, without the values, for an undo that carries them', async () => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
      await edit({ [amount]: 7 });
      await deleteFields([amount]);
      expect(await undo()).toBe('done');
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
      expect(await redo()).toBe('done');
      expect(await trashRows()).toMatchObject([{ type: 'field', values: 1 }]);

      await emptyTrash();
      expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 0 }]);
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 7]);
      expect(await trashRows()).toEqual([]);
    });

    it.each([
      ['one field', false],
      ['several fields', true],
    ])(
      'keeps the values a redo of %s writes for as long as the undo entry of the first delete',
      async (_what, bulk) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [title]: 'edited', [amount]: 7, [other]: 8 });
        await deleteFields(bulk ? [amount, other] : [amount]);
        // The undo consumes the row the delete wrote, with the hold it recorded.
        expect(await undo()).toBe('done');
        const shorter = fieldTrashUndoHoldSeconds(3600);
        configureHold(shorter);
        expect(await redo()).toBe('done');

        await emptyTrash(shorter);
        await age(2 * shorter);
        await sweepTrash(shorter);
        expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 1 }]);
        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['edited', 7]);
      }
    );

    /** Changes another window makes between the undo of a delete and its redo. */
    const fieldChanges = [
      {
        name: 'a type conversion',
        field: { type: 'number' },
        before: { first: 7 },
        update: { type: 'singleLineText' },
        after: { first: 'invoice-X' },
        type: 'singleLineText',
      },
      {
        name: 'a new choice',
        field: { type: 'singleSelect', options: { choices: [{ name: 'open', color: 'red' }] } },
        before: { first: 'open' },
        update: {
          options: {
            choices: [
              { name: 'open', color: 'red' },
              { name: 'closed', color: 'blue' },
            ],
          },
        },
        after: { first: 'closed' },
        type: 'singleSelect',
      },
      {
        name: 'a dropped unique constraint',
        field: { type: 'number', unique: true },
        before: { first: 1 },
        update: { unique: false },
        after: { first: 5, second: 5 },
        type: 'number',
      },
    ];
    const targetOrders = [
      ['one field', (changed: string, _other: string) => [changed]],
      ['several fields, this one first', (changed: string, other: string) => [changed, other]],
      ['several fields, this one last', (changed: string, other: string) => [other, changed]],
    ] as const;

    it.each(
      fieldChanges.flatMap((change) =>
        targetOrders.map(([order, targets]) => [change.name, order, change, targets] as const)
      )
    )(
      'restores a field changed by another window before the redo as the redo deleted it (%s, %s)',
      async (_change, _order, change, targets) => {
        const changed = await createField({ ...change.field, name: 'Changed' });
        const other = await createField({ type: 'number', name: 'Other' });
        const at = (cells: Record<string, unknown>) =>
          Object.entries(cells).map(([name, value]) => [
            recordIds[['first', 'second', 'third'].indexOf(name)]!,
            value,
          ]);
        for (const [recordId, value] of at(change.before)) {
          await editRecord(recordId as string, { [changed]: value, [other]: 8 });
        }
        await deleteFields(targets(changed, other));
        expect(await undo()).toBe('done');
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: changed,
            field: change.update,
          })._unsafeUnwrap(),
          'b'
        );
        for (const [recordId, value] of at(change.after)) {
          await editRecord(recordId as string, { [changed]: value }, 'b');
        }

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await fieldType(changed)).toBe(change.type);
        const expected = recordIds.map(
          (id) => at(change.after).find(([recordId]) => recordId === id)?.[1] ?? null
        );
        expect(await column('Changed')).toEqual(expected);
        expect((await column('Other'))[0]).toBe(8);
        expect(await trashRows()).toEqual([]);
      }
    );

    const valueStores = [
      ['in the trash', 'true'],
      ['in the undo entry', 'false'],
    ] as const;

    it.each(
      valueStores.flatMap(([store, writes]) =>
        (
          [
            ['the changed field in the middle', ['extra', 'amount', 'other']],
            ['the changed field last', ['extra', 'other', 'amount']],
          ] as const
        ).map(([order, names]) => [store, order, writes, names] as const)
      )
    )(
      'restores a field another window made a formula over a field deleted with it (values %s, %s)',
      async (_store, _order, writes, names) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        // An undo entry that carries the values restores the fields as the first delete found them.
        const [type, value] = writes === 'true' ? ['formula', 16] : ['number', 7];
        const extra = await createField({ type: 'number', name: 'Extra' });
        const other = await createField({ type: 'number', name: 'Other' });
        const ids: Record<string, string> = { extra, amount, other };
        await edit({ [extra]: 9, [amount]: 7, [other]: 8 });
        await deleteFields(names.map((name) => ids[name]!));
        expect(await undo()).toBe('done');
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: amount,
            field: { type: 'formula', options: { expression: `{${other}} * 2` } },
          })._unsafeUnwrap(),
          'b'
        );

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await fieldType(amount)).toBe(type);
        expect([
          (await column('Extra'))[0],
          (await amounts())[0],
          (await column('Other'))[0],
        ]).toEqual([9, value, 8]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each(
      [false, true].flatMap((emptied) => [
        ['alone', emptied, false],
        ['with another field', emptied, true],
      ])
    )(
      'restores a formula another window made a number before the redo with its values (%s, emptied: %s)',
      async (_how, emptied, bulk) => {
        const formula = await createFormula('* 2');
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        await deleteFields(bulk ? [formula, other] : [formula]);
        expect(await undo()).toBe('done');
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: formula,
            field: { type: 'number' },
          })._unsafeUnwrap(),
          'b'
        );
        await edit({ [formula]: 99 }, 'b');

        expect(await redo()).toBe('done');
        if (emptied) await emptyTrash();
        expect(await undo()).toBe('done');
        expect(await fieldType(formula)).toBe('number');
        expect((await column('Formula'))[0]).toBe(99);
        expect((await column('Other'))[0]).toBe(8);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each([
      ['one field', false],
      ['several fields', true],
    ])('undoes a redo of %s to the table as another window left it', async (_what, bulk) => {
      const other = await createField({ type: 'number', name: 'Other' });
      await edit({ [amount]: 7, [other]: 8 });
      const formula = await createFormula('* 2');
      await deleteFields(bulk ? [amount, other] : [amount]);
      expect(await undo()).toBe('done');

      // The width of a column, the formula that reads it and a new one: none of it is as the
      // first delete recorded it.
      await done(
        UpdateViewColumnMetaCommand.create({
          tableId,
          viewId,
          columnMeta: [{ fieldId: amount, columnMeta: { width: 321 } }],
        })._unsafeUnwrap(),
        'b'
      );
      await done(
        UpdateFieldCommand.create({
          tableId,
          fieldId: formula,
          field: { type: 'formula', options: { expression: `{${amount}} * 3` } },
        })._unsafeUnwrap(),
        'b'
      );
      await createField(
        { type: 'formula', name: 'Later', options: { expression: `{${amount}} + 1` } },
        undefined,
        'b'
      );
      const state = async () => ({
        ...(await content()),
        view: (
          await sql<{ width: unknown }>`
            select column_meta::jsonb -> ${amount} -> 'width' as width from view
            where id = ${viewId}
          `.execute(db)
        ).rows,
      });
      const before = await state();
      expect(before.cells).toMatchObject({ Amount: 7, Other: 8, Formula: 21, Later: 8 });
      expect(before.view).toEqual([{ width: 321 }]);

      expect(await redo()).toBe('done');
      expect(await undo()).toBe('done');
      await runtime.processOutbox();
      expect(await state()).toEqual(before);
    });

    // The row left the trash, and was not held for as long as the undo entry is there.
    describe('of a redo whose row is gone', () => {
      const leavesTrash = [
        ['restored from', restoreFromTrash],
        ['emptied from', () => emptyTrash()],
      ] as const;
      const change = (fieldId: string, field: Record<string, unknown>) =>
        done(UpdateFieldCommand.create({ tableId, fieldId, field })._unsafeUnwrap(), 'b');

      it.each(
        leavesTrash.flatMap(([how, leave]) => [
          ['alone', how, leave, false] as const,
          ['with another field', how, leave, true] as const,
        ])
      )(
        'gives up when the redo deleted values the first delete had none of (%s, %s the trash)',
        async (_what, how, leave, bulk) => {
          await edit({ [title]: 'edited', [amount]: 7 });
          const formula = await createFormula('* 2');
          const indirect = await createField({
            type: 'formula',
            name: 'Indirect',
            options: { expression: `{${formula}} + 1` },
          });
          await deleteFields(bulk ? [formula, indirect] : [formula]);
          expect(await undo()).toBe('done');
          await change(formula, { type: 'number' });
          await edit({ [formula]: 99 }, 'b');
          expect(await redo()).toBe('done');
          await leave();
          expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE }]);
          await loseTrash();
          const state = await tableState();

          expect(await undo()).toBe(lost);
          expect(await tableState()).toEqual(state);
          expect(await fieldType(formula)).toBe(how === 'restored from' ? 'number' : undefined);
          if (how === 'restored from') expect((await column('Formula'))[0]).toBe(99);
        }
      );

      it.each([
        ['a formula', 'formula', undefined, 14],
        ['a formula another window changed', 'formula', '* 3', 21],
        ['a number another window made a formula', 'number', '* 3', 21],
      ])('brings back %s, which had no values', async (_what, type, changed, value) => {
        await edit({ [amount]: 7 });
        const field =
          type === 'formula'
            ? await createFormula('* 2')
            : await createField({ type, name: 'Formula' });
        if (type === 'number') await edit({ [field]: 8 });
        await deleteFields([field]);
        expect(await undo()).toBe('done');
        if (changed) {
          await change(field, {
            type: 'formula',
            options: { expression: `{${amount}} ${changed}` },
          });
        }
        expect(await redo()).toBe('done');
        await emptyTrash();
        await loseTrash();

        expect(await undo()).toBe('done');
        expect(await fieldType(field)).toBe('formula');
        expect((await column('Formula'))[0]).toBe(value);
      });
    });

    it.each(valueStores)(
      'undoes a delete that lists a formula before the field it reads (values %s)',
      async (_store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        await edit({ [amount]: 7 });
        const formula = await createFormula('* 2');
        const state = await content();
        await deleteFields([formula, amount]);

        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
        expect(await fieldType(formula)).toBe('formula');
        expect((await column('Formula'))[0]).toBe(14);
        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
      }
    );

    // With the values in the undo entry each field is a step of its own, and the stack goes on
    // after the last one done.
    it('goes on after the fields an undo brought back when it fails part way', async () => {
      // The default is for new records: the cells the undo has yet to fill are empty.
      const other = await createField({
        type: 'number',
        name: 'Other',
        options: { defaultValue: 5 },
      });
      await editRecord(recordIds[0]!, { [amount]: 7 });
      await editRecord(recordIds[1]!, { [other]: 8 });
      await deleteFields([amount, other]);

      // Amount comes back with its values, Other without.
      failNextValues(1);
      expect(await undo()).toBe('values not written');
      expect(await amounts()).toEqual([7, null, null]);
      expect(await column('Other')).toEqual([null, null, null]);
      await edit({ [amount]: 99 }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([99, null, null]);
      expect(await column('Other')).toEqual([null, 8, null]);
      expect(await trashRows()).toEqual([]);
    });

    it('keeps what another window wrote when the undo failed with the values of a field', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);

      // The values and the note that they are back are written together, or neither is.
      failNextNote();
      expect(await undo()).toBe('not noted');
      expect(await amounts()).toEqual([null, null, null]);
      await edit({ [amount]: 99 }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([99, 8, null]);
      expect(await trashRows()).toEqual([]);
    });

    it('keeps what another window wrote when the undo failed after the values of a field', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);

      failNextNote(1);
      expect(await undo()).toBe('not noted');
      expect(await amounts()).toEqual([42, 8, null]);
      await edit({ [amount]: 99 }, 'b');
      await editRecord(recordIds[1]!, { [amount]: null }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([99, null, null]);
      expect(await trashRows()).toEqual([]);
    });

    it('keeps what another window wrote into a field it restored by hand before the undo', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);
      await restoreFromTrash();
      await edit({ [amount]: 99 }, 'b');
      await editRecord(recordIds[2]!, { [amount]: 3 }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([99, 8, 3]);
      expect(await trashRows()).toEqual([]);
    });

    it('keeps the cells another window emptied in a field it restored by hand before the undo', async () => {
      const other = await createField({ type: 'number', name: 'Other' });
      await editRecord(recordIds[0]!, { [amount]: 42, [other]: 1 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount, other]);
      await restoreFromTrash();
      await edit({ [amount]: null }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([null, 8, null]);
      expect(await column('Other')).toEqual([1, null, null]);
      expect(await trashRows()).toEqual([]);
    });

    /** What a field can go through that keeps it in its table. */
    const withoutDelete: Array<[string, () => Promise<unknown>]> = [
      ['its space moved to another database', () => moveTable()],
      ...(
        [
          ['formula', { expression: '2' }],
          ['link', { relationship: 'manyMany', isOneWay: true }],
        ] as const
      ).map(([type, options]): [string, () => Promise<unknown>] => [
        `another window made it a ${type} and a number again`,
        async () => {
          const reads = type === 'link' ? { foreignTableId: tableId, lookupFieldId: title } : {};
          await updateField(amount, { type, options: { ...options, ...reads } }, 'b');
          await updateField(amount, { type: 'number' }, 'b');
        },
      ]),
    ];
    it.each(withoutDelete)(
      'keeps the cells emptied in a field restored by hand, after %s',
      async (_what, happens) => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        await restoreFromTrash();
        await happens();
        await edit({ [amount]: null }, 'b');
        const cells = await amounts();
        expect(cells[0]).toBeNull();

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual(cells);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each([
      [
        'before it wrote anything',
        () => {
          const check = trash.getFieldTrashSnapshotText.bind(trash);
          vi.spyOn(trash, 'getFieldTrashSnapshotText').mockImplementationOnce(async (...entry) => {
            const text = await check(...entry);
            await emptyTrash();
            return text;
          });
        },
      ],
      [
        'after it wrote the field and its values',
        () => {
          const consume = trash.deleteFieldTrashIfCurrent.bind(trash);
          vi.spyOn(trash, 'deleteFieldTrashIfCurrent').mockImplementationOnce(async (...entry) => {
            await emptyTrash();
            return consume(...entry);
          });
        },
      ],
    ])(
      'keeps the cells emptied in a field restored by hand when the trash was emptied %s',
      async (_when, emptyMeanwhile) => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        emptyMeanwhile();
        await restoreFromTrash();
        expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 2 }]);
        await edit({ [amount]: null }, 'b');

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([null, 8, null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('takes no entry a redo wrote since, emptied too, for the one a restore by hand read', async () => {
      await edit({ [amount]: 42 });
      await deleteFields([amount]);
      const context = contextOf('b');
      const [{ id } = { id: '' }] = await trashRows();
      const read = (await trash.getFieldTrash(context, tableId, id))._unsafeUnwrap();
      await emptyTrash();
      expect(await undo()).toBe('done');
      expect(await redo()).toBe('done');
      await emptyTrash();

      (await trash.deleteFieldTrashIfCurrent(context, read, [amount]))._unsafeUnwrap();
      const restored = await trash.getFieldTrashRestoredFields(context, tableId, id);
      expect(restored._unsafeUnwrap()).toEqual(new Map());
    });

    it.each([
      ['alone', () => [amount]],
      ['with another one', (other: string) => [other, amount]],
    ] as const)(
      'keeps the type another window gave a field it restored by hand, and what it wrote (deleted %s)',
      async (_how, targets) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await editRecord(recordIds[0]!, { [amount]: 42, [other]: 1 });
        await editRecord(recordIds[1]!, { [amount]: 8, [other]: 2 });
        await filterView([{ fieldId: amount, operator: 'isGreater', value: 5 }]);
        await deleteFields(targets(other));
        await restoreFromTrash();
        await updateField(amount, { type: 'singleLineText' }, 'b');
        await edit({ [amount]: '99' }, 'b');
        await editRecord(recordIds[1]!, { [other]: 3 }, 'b');
        const state = [await definitions(), await viewQuery()];

        expect(await undo()).toBe('done');
        expect((await kindOf(amount))?.type).toBe('singleLineText');
        expect(await amounts()).toEqual(['99', '8.00', null]);
        expect(await column('Other')).toEqual([1, 3, null]);
        // Nor does the view get the condition back that was on a number.
        expect([await definitions(), await viewQuery()]).toEqual(state);
        expect(await trashRows()).toEqual([]);

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect([await definitions(), await viewQuery()]).toEqual(state);
        expect(await amounts()).toEqual(['99', '8.00', null]);
      }
    );

    it.each<[string, () => Record<string, unknown>, unknown[]]>([
      ['a select', () => ({ type: 'singleSelect', options: { choices: [] } }), ['4', null, null]],
      ['a formula', () => ({ type: 'formula', options: { expression: '2' } }), [2, 2, 2]],
      [
        'a link',
        () => ({
          type: 'link',
          options: {
            relationship: 'manyMany',
            foreignTableId: tableId,
            lookupFieldId: title,
            isOneWay: true,
          },
        }),
        [null, null, null],
      ],
    ])('leaves a field alone that another window made %s', async (_what, field, cells) => {
      await edit({ [amount]: 42 });
      await deleteFields([amount]);
      await restoreFromTrash();
      await edit({ [amount]: 4 }, 'b');
      await updateField(amount, field(), 'b');
      const state = await definitions();

      expect(await undo()).toBe('done');
      expect(await definitions()).toEqual(state);
      expect(await amounts()).toEqual(cells);
      expect(await trashRows()).toEqual([]);
    });

    const choicesOf = (...names: string[]) => ({
      choices: names.map((name) => ({ id: `cho${name.repeat(4)}`, name, color: 'blue' })),
    });
    const createSelect = () =>
      createField({ type: 'singleSelect', name: 'Pick', options: choicesOf('a', 'b') });

    it('keeps what another window changed of a field it restored by hand', async () => {
      const pick = await createSelect();
      const formula = await createFormula('* 2');
      await edit({ [amount]: 42, [pick]: 'a' });
      const ofPick = { fieldId: pick, operator: 'isNotEmpty' };
      await filterView([{ fieldId: amount, operator: 'isGreater', value: 5 }, ofPick]);
      await deleteFields([amount, pick, formula]);
      await restoreFromTrash();
      // A restore by hand leaves the views as the delete did.
      expect((await viewQuery()).filter).toBeNull();
      await updateField(
        amount,
        { name: 'Mine', options: { formatting: { type: 'decimal', precision: 0 } } },
        'b'
      );
      await updateField(pick, { options: choicesOf('a', 'c') }, 'b');
      await edit({ [pick]: 'c' }, 'b');
      await updateField(formula, { options: { expression: `{${amount}} * 3` } }, 'b');
      const mine = { fieldId: amount, operator: 'isLess', value: 100 };
      await filterView([mine], 'b');
      await runtime.processOutbox();
      const [fields, cells] = [await definitions(), (await content()).cells];

      expect(await undo()).toBe('done');
      await runtime.processOutbox();
      expect(await definitions()).toEqual(fields);
      expect((await content()).cells).toEqual(cells);
      // The view says nothing about the select, and gets back what it said.
      expect(await viewQuery()).toMatchObject({ filter: { filterSet: [mine, ofPick] } });
      expect(await trashRows()).toEqual([]);
    });

    it('keeps a formula another window made under the id of one deleted with an error', async () => {
      const other = await createField({ type: 'number', name: 'Other' });
      await edit({ [amount]: 7, [other]: 8 });
      const doubled = (fieldId: string) => ({
        type: 'formula',
        name: 'Formula',
        options: { expression: `{${fieldId}} * 2` },
      });
      const formula = await createField(doubled(other));
      await deleteFields([other]);
      await deleteFields([formula]);
      await createField(doubled(amount), formula, 'b');
      const state = await definitions();

      expect(await undo()).toBe('done');
      await runtime.processOutbox();
      expect(await definitions()).toEqual(state);
      expect((await column('Formula'))[0]).toBe(14);
      await edit({ [amount]: 10 }, 'b');
      await runtime.processOutbox();
      expect((await column('Formula'))[0]).toBe(20);
    });

    it.each(
      valueStores.flatMap(([store, writes]) =>
        ['a restore by hand', 'an undo'].map((how) => [how, store, writes] as const)
      )
    )(
      'brings a formula back without the error it had when %s brought back what it reads (values %s)',
      async (how, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        await edit({ [amount]: 7 });
        const formula = await createFormula('* 2');
        const state = await definitions();
        await deleteFields([amount], 'b');
        const [entry] = await trashRows();
        await deleteFields([formula]);
        if (how === 'an undo') expect(await undo('b')).toBe('done');
        else await restoreFromTrash(entry!.id);

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await definitions()).toEqual(state);
        expect((await column('Formula'))[0]).toBe(14);
      }
    );

    it.each(valueStores)(
      'brings a formula back with the error it had while the lookup it reads has one (values %s)',
      async (_store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const seen = await createField({
          type: 'lookup',
          name: 'Seen',
          options: {
            linkFieldId: await linkToSelf(),
            foreignTableId: tableId,
            lookupFieldId: amount,
          },
        });
        const formula = await createField({
          type: 'formula',
          name: 'Formula',
          options: { expression: `{${seen}}` },
        });
        await deleteFields([amount], 'b');
        const state = await definitions();
        for (const id of [seen, formula]) {
          expect(state).toContainEqual(expect.objectContaining({ id, hasError: true }));
        }
        await deleteFields([formula]);

        expect(await undo()).toBe('done');
        expect(await definitions()).toEqual(state);
      }
    );

    it.each([
      [
        'whether it is unique',
        () => updateField(amount, { unique: true }, 'setup'),
        () => updateField(amount, { unique: false }, 'b'),
      ],
      [
        'its statistic',
        () => setStatistic(amount, 'sum', 'setup'),
        () => setStatistic(amount, 'max', 'b'),
      ],
    ])(
      'keeps %s as another window set it for a field that came back without its values',
      async (_what, before, since) => {
        for (const [index, recordId] of recordIds.entries()) {
          await editRecord(recordId, { [amount]: index + 1 });
        }
        await before();
        await deleteFields([amount]);
        failNextValues();
        expect(await undo()).toBe('values not written');
        await since();
        const state = [await definitions(), await statistics()];

        expect(await undo()).toBe('done');
        expect([await definitions(), await statistics()]).toEqual(state);
        expect(await amounts()).toEqual([1, 2, 3]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('fails and keeps the values when another window converted the field before they were back', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);
      failNextValues();
      expect(await undo()).toBe('values not written');
      await updateField(amount, { type: 'singleLineText' }, 'b');
      await edit({ [amount]: '99' }, 'b');
      const state = await definitions();

      expect(await undo()).toBe('Field changed after this undo/redo entry was recorded');
      expect(await definitions()).toEqual(state);
      expect(await amounts()).toEqual(['99', null, null]);
      expect((await trashRows()).map(({ values }) => values)).toEqual([2]);
    });

    it.each([
      ['one user instead of a list', true],
      ['a list of users instead of one', false],
    ])(
      'fails and keeps the values while another window has a cell hold %s',
      async (_what, isMultiple) => {
        const user = (id: string) => ({ id, title: id });
        const cells = ['usrA', 'usrB'].map((id) => (isMultiple ? [user(id)] : user(id)));
        const people = await createField({
          type: 'user',
          name: 'People',
          options: { isMultiple },
        });
        for (const [index, cell] of cells.entries()) {
          await setCell('People', recordIds[index]!, JSON.stringify(cell));
        }
        await deleteFields([people]);
        failNextValues();
        expect(await undo()).toBe('values not written');
        await updateField(people, { options: { isMultiple: !isMultiple } }, 'b');
        const state = await definitions();

        expect(await undo()).toBe('Field changed after this undo/redo entry was recorded');
        expect(await definitions()).toEqual(state);
        expect(await column('People')).toEqual([null, null, null]);
        expect((await trashRows()).map(({ values }) => values)).toEqual([2]);

        await updateField(people, { options: { isMultiple } }, 'b');
        expect(await undo()).toBe('done');
        expect(await column('People')).toEqual([...cells, null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each(['oneOne', 'oneMany'])(
      'leaves out a %s link to a record another window linked before the values were back',
      async (relationship) => {
        const link = await createField({
          type: 'link',
          name: 'Exclusive',
          options: {
            relationship,
            foreignTableId: tableId,
            lookupFieldId: title,
            isOneWay: true,
          },
        });
        const [first, second, third] = recordIds as [string, string, string];
        const cellOf = (id: string, name: string) =>
          relationship === 'oneOne' ? { id, title: name } : [{ id, title: name }];
        await editRecord(first, { [link]: cellOf(third, 'third') });
        await editRecord(third, { [link]: cellOf(first, 'first') });
        await deleteFields([link]);
        failNextValues();
        expect(await undo()).toBe('values not written');
        await editRecord(second, { [link]: cellOf(third, 'third') }, 'b');

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await column('Exclusive')).toEqual([
          null,
          cellOf(third, 'third'),
          cellOf(first, 'first'),
        ]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('writes back a choice another window took away before the values were back', async () => {
      const pick = await createSelect();
      await editRecord(recordIds[0]!, { [pick]: 'a' });
      await editRecord(recordIds[1]!, { [pick]: 'b' });
      await deleteFields([pick]);
      failNextValues();
      expect(await undo()).toBe('values not written');
      await updateField(pick, { options: choicesOf('c') }, 'b');
      await edit({ [pick]: 'c' }, 'b');
      const state = await definitions();

      expect(await undo()).toBe('done');
      expect(await definitions()).toEqual(state);
      expect(await column('Pick')).toEqual(['c', 'b', null]);
      expect(await trashRows()).toEqual([]);
    });

    it('brings back the values when the restore by hand was undone before the undo', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);
      await restoreFromTrash();
      expect(await undo('b')).toBe('done');
      expect(await values()).toEqual(['first', 'no field']);

      // The attempt creates the field, which then is there without its values.
      failNextValues();
      expect(await undo()).toBe('values not written');
      expect(await amounts()).toEqual([null, null, null]);
      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([42, 8, null]);
      expect(await trashRows()).toEqual([]);
    });

    it.each([
      ['', async () => undefined],
      [', in another database now', () => moveTable()],
    ])(
      'brings back the values when the restore by hand was redone, which leaves the cells empty%s',
      async (_where, move) => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        await restoreFromTrash();
        expect(await undo('b')).toBe('done');
        expect(await redo('b')).toBe('done');
        expect(await amounts()).toEqual([null, null, null]);
        await edit({ [amount]: 99 }, 'b');
        await move();

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([99, 8, null]);
      }
    );

    it('keeps those values when another window converted the field with the empty cells', async () => {
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [amount]: 8 });
      await deleteFields([amount]);
      await restoreFromTrash();
      expect(await undo('b')).toBe('done');
      expect(await redo('b')).toBe('done');
      await updateField(amount, { type: 'singleLineText' }, 'b');
      await edit({ [amount]: '99' }, 'b');

      expect(await undo()).toBe('Field changed after this undo/redo entry was recorded');
      expect(await amounts()).toEqual(['99', null, null]);
      expect((await trashRows()).map(({ values }) => values)).toContain(2);
    });

    it.each([
      ['undone', async () => 'done'],
      ['undone and redone, which leaves the cells empty', () => redo('b')],
    ])(
      'brings back every field of an undo that failed after one of them when the restore by hand was %s since',
      async (_what, next) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        await deleteFields([amount, other]);
        await restoreFromTrash();
        // Amount is noted, Other is not.
        failNextNote(1);
        expect(await undo()).toBe('not noted');
        expect(await undo('b')).toBe('done');
        expect(await next()).toBe('done');

        expect(await undo()).toBe('done');
        expect([(await amounts())[0], (await column('Other'))[0]]).toEqual([7, 8]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each([
      ['at the formula left behind', failReplayOf],
      [
        'before it removed the row',
        () =>
          vi
            .spyOn(trash, 'deleteFieldTrash')
            .mockResolvedValue(err(domainError.unexpected({ message: 'field not restored' }))),
      ],
    ])(
      'brings the fields back once more when the undo failed %s and their restore by hand was undone since',
      async (_where, fail) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        const formula = await createFormula('* 2');
        const state = await content();
        await deleteFields([amount, other]);
        await restoreFromTrash();
        const failing = fail(formula);
        expect(await undo().finally(() => failing.mockRestore())).toBe('field not restored');
        expect(await undo('b')).toBe('done');
        expect(await values()).toEqual(['first', 'no field']);

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await content()).toEqual(state);
        expect((await column('Formula'))[0]).toBe(14);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('brings a field back once more when its creation was undone after the undo failed, and keeps the others', async () => {
      const other = await createField({ type: 'number', name: 'Other' }, undefined, 'b');
      const third = await createField({ type: 'number', name: 'Third' });
      await edit({ [amount]: 7, [other]: 8, [third]: 9 });
      await deleteFields([third, other, amount]);
      // Amount came back without its values. Nothing took the entry out of the trash.
      failNextValues(2);
      expect(await undo()).toBe('values not written');
      await edit({ [third]: 99 }, 'c');
      expect(await undo('b')).toBe('done');
      expect((await trashRows()).map(({ type }) => type)).toEqual(['field']);

      expect(await undo()).toBe('done');
      expect((await amounts())[0]).toBe(7);
      expect((await column('Other'))[0]).toBe(8);
      expect((await column('Third'))[0]).toBe(99);
      expect(await trashRows()).toEqual([]);
    });

    it.each([
      ['the values', () => failNextValues(), 'values not written'],
      [
        'the entry in the trash',
        () =>
          vi
            .spyOn(trash, 'deleteFieldTrashIfCurrent')
            .mockResolvedValueOnce(err(domainError.unexpected({ message: 'still in the trash' }))),
        'still in the trash',
      ],
    ])(
      'leaves nothing to undo of a restore by hand that failed at %s and was taken back',
      async (_what, failNext, failure) => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        failNext();
        expect(await tryRestoreFromTrash()).toBe(failure);
        expect(await values()).toEqual(['first', 'no field']);

        expect(await undo()).toBe('done');
        expect(await undo('b')).toBe('empty');
        expect(await amounts()).toEqual([42, 8, null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each([
      ['its creation', () => createField({ type: 'number', name: 'Made' }, undefined, 'c'), 'c'],
      [
        'its restore by hand',
        async () => createField({ type: 'number', name: 'Made' }, undefined, 'setup'),
        'b',
      ],
    ])(
      'leaves a field another window brought back as it is at the redo of %s',
      async (_what, make, windowId) => {
        const made = await make();
        await editRecord(recordIds[0]!, { [made]: 42 });
        await editRecord(recordIds[1]!, { [made]: 8 });
        await deleteFields([made]);
        await restoreFromTrash();
        expect(await undo(windowId)).toBe('done');
        expect(await undo()).toBe('done');
        await edit({ [made]: null }, 'd');
        await editRecord(recordIds[2]!, { [made]: 3 }, 'd');
        await updateField(made, { name: 'Since', options: { defaultValue: 5 } }, 'd');
        const state = await content();

        expect(await redo(windowId)).toBe('done');
        expect(await content()).toEqual(state);
        expect(await column('Made')).toEqual([null, 8, 3]);
      }
    );

    it('leaves a copy of users without them when another window has a cell hold one since its redo failed', async () => {
      const users = [{ id: 'usrA', title: 'usrA' }];
      const people = await createField({
        type: 'user',
        name: 'People',
        options: { isMultiple: true },
      });
      await setCell('People', recordIds[0]!, JSON.stringify(users));
      await done(
        DuplicateFieldCommand.create({
          baseId: runtime.baseId.toString(),
          tableId,
          fieldId: people,
          includeRecordValues: true,
          newFieldName: 'Copy',
        })._unsafeUnwrap()
      );
      const copy = (await definitions()).find(({ name }) => name === 'Copy')!;
      const copied = () => column(copy.dbFieldName as string);
      expect(await copied()).toEqual([users, null, null]);
      expect(await undo()).toBe('done');
      failNextValues();
      expect(await redo()).toBe('values not written');
      await updateField(copy.id as string, { options: { isMultiple: false } }, 'b');

      expect(await redo()).toBe('done');
      expect(await copied()).toEqual([null, null, null]);
    });

    it('keeps what was written into a field since its redo failed after it had created it', async () => {
      const made = await createField({ type: 'number', name: 'Made' });
      expect(await undo()).toBe('done');
      failNextProgress();
      expect(await redo()).toBe('progress lost');
      await edit({ [made]: 99 }, 'b');

      expect(await redo()).toBe('done');
      expect(await column('Made')).toEqual([99, null, null]);
    });

    it.each(changes)(
      'ends the history at a delete whose values are gone, after %s',
      async (_what, change) => {
        await edit({ [title]: 'before' });
        await change();
        await deleteFields([amount]);
        await loseTrash();
        const state = await tableState();

        expect(await undo()).toBe(lost);
        expect(await undo()).toBe('empty');
        expect(await redo()).toBe('empty');
        expect(await tableState()).toEqual(state);
      }
    );

    it('ends the history at a lost self link, whose other end was edited before', async () => {
      const reciprocal = newFieldId();
      const link = await createField({
        type: 'link',
        name: 'Related',
        options: {
          relationship: 'manyMany',
          foreignTableId: tableId,
          lookupFieldId: title,
          isOneWay: false,
          symmetricFieldId: reciprocal,
        },
      });
      await edit({ [title]: 'edited', [reciprocal]: [{ id: recordIds[1] }] });
      await deleteFields([link]);
      await loseTrash();
      const state = await tableState();

      expect(await undo()).toBe(lost);
      expect(await undo()).toBe('empty');
      expect(await tableState()).toEqual(state);
    });

    it('goes on to older changes when the table has the field again', async () => {
      await edit({ [title]: 'edited', [amount]: 7 });
      await deleteFields([amount]);
      await loseTrash();
      await createField({ type: 'number', name: 'Amount' }, amount, 'b');

      expect(await undo()).toBe(lost);
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', null]);
      expect(await undo()).toBe('empty');
      expect(await redo()).toBe('done');
      expect(await values()).toEqual(['edited', 7]);
      expect(await redo()).toBe('empty');
    });

    it('undoes a later edit of a rebuilt field as a whole or not at all', async () => {
      await edit({ [title]: 'older', [amount]: 1 });
      await deleteFields([amount]);
      await loseTrash();
      expect(await undo()).toBe(lost);
      await createField({ type: 'number', name: 'Amount' }, amount, 'b');
      await edit({ [title]: 'edited', [amount]: 7 });

      // This delete can be undone, so the edit waits for it.
      await deleteFields([amount], 'b');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await undo()).toContain('Field not found');
      }
      expect(await values()).toEqual(['edited', 'no field']);
      expect(await undo('b')).toBe('done');
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['older', null]);
      expect(await undo()).toBe('empty');
    });

    // The rest does not depend on what keeps the history. Once is enough, on Keyv, which the
    // application uses: twice takes longer than CI waits.
    if (store === 'memory') return;

    describe('of a field that came back and went into the trash once more', () => {
      const eitherFirst = [
        ['a', 'b'],
        ['b', 'a'],
      ] as const;
      /** Some of the cells emptied since the first delete, or all of them. */
      const emptiedCells = [
        [null, 99, null],
        [null, null, null],
      ];
      /** The amounts, deleted by a and restored by hand, now that this window changed them. */
      const cameBackWith = async (last: ReadonlyArray<number | null>, windowId = 'b') => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        await restoreFromTrash();
        for (const [index, value] of last.entries()) {
          await editRecord(recordIds[index]!, { [amount]: value }, windowId);
        }
      };

      it.each(
        eitherFirst.flatMap((order) => [false, true].map((emptied) => [...order, emptied] as const))
      )(
        'keeps what was in it last, restored by hand before (undone by %s, then %s, emptied: %s)',
        async (first, second, emptied) => {
          await editRecord(recordIds[0]!, { [amount]: 42 });
          await editRecord(recordIds[1]!, { [amount]: 8 });
          await deleteFields([amount]);
          await restoreFromTrash();
          await edit({ [amount]: 99 }, 'b');
          await editRecord(recordIds[2]!, { [amount]: 3 }, 'b');
          await deleteFields([amount], 'b');
          if (emptied) await emptyTrash();

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await amounts()).toEqual([99, 8, 3]);
          }
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each(eitherFirst)(
        'keeps what was in it last, brought back before by an undo that failed (undone by %s, then %s)',
        async (first, second) => {
          const other = await createField({ type: 'number', name: 'Other' });
          await edit({ [amount]: 7, [other]: 8 });
          await deleteFields([amount, other]);
          failNextValues(1);
          expect(await undo()).toBe('values not written');
          await edit({ [amount]: 99 }, 'b');
          await deleteFields([amount], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect((await amounts())[0]).toBe(99);
          }
          expect((await column('Other'))[0]).toBe(8);
          expect(await trashRows()).toEqual([]);
        }
      );

      it('keeps what was in it last when all its cells were empty at first', async () => {
        await deleteFields([amount]);
        await restoreFromTrash();
        await edit({ [amount]: 99 }, 'b');
        await deleteFields([amount], 'b');

        for (const windowId of ['a', 'b']) {
          expect(await undo(windowId)).toBe('done');
          expect(await amounts()).toEqual([99, null, null]);
        }
      });

      it.each(
        eitherFirst.flatMap((order) =>
          valueStores.flatMap(([store, writes]) =>
            emptiedCells.map((last) => [...order, last, store, writes] as const)
          )
        )
      )(
        'leaves the cells empty that were emptied in between (undone by %s, then %s, last: %j %s)',
        async (first, second, last, _store, writes) => {
          await cameBackWith(last);
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          await deleteFields([amount], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await amounts()).toEqual(last);
          }
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each(
        ['b', ''].flatMap((windowId) =>
          valueStores.flatMap(([store, writes]) =>
            emptiedCells.map((last) => [windowId, last, store, writes] as const)
          )
        )
      )(
        'keeps what was in it last when that is emptied from the trash (deleted by "%s", last: %j %s)',
        async (windowId, last, _store, writes) => {
          await cameBackWith(last);
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          await deleteFields([amount], windowId);
          await emptyTrash();

          expect(await undo()).toBe('done');
          expect(await amounts()).toEqual(last);
          await age(hold);
          await sweepTrash();
          expect(await trashRows()).toEqual([]);
        }
      );

      it('keeps that for as long as there can be an undo of the first delete', async () => {
        await cameBackWith([null, 99, null]);
        configureHold(60);
        await deleteFields([amount], '');
        await emptyTrash(60);
        await age(hold - 60);
        await sweepTrash(60);

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([null, 99, null]);
      });

      it('keeps what was written since an undo that failed when that is emptied from the trash', async () => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        failNextValues();
        expect(await undo()).toBe('values not written');
        await editRecord(recordIds[1]!, { [amount]: 99 }, 'b');
        await deleteFields([amount], '');
        await emptyTrash();

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([42, 99, null]);
      });

      it.each(eitherFirst)(
        'leaves the cells empty that were emptied since an undo that failed (undone by %s, then %s)',
        async (first, second) => {
          const other = await createField({ type: 'number', name: 'Other' });
          await edit({ [amount]: 7, [other]: 8 });
          await deleteFields([amount, other]);
          failNextValues(1);
          expect(await undo()).toBe('values not written');
          await edit({ [amount]: null }, 'b');
          await deleteFields([amount], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await amounts()).toEqual([null, null, null]);
          }
          expect((await column('Other'))[0]).toBe(8);
          expect(await trashRows()).toEqual([]);
        }
      );

      it('leaves the cells empty of two fields that the undo of the last delete brought back', async () => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        await deleteFields([amount, other]);
        await restoreFromTrash();
        await edit({ [amount]: null, [other]: null }, 'b');
        await deleteFields([amount, other], 'b');

        for (const windowId of ['b', 'a']) {
          expect(await undo(windowId)).toBe('done');
          expect([(await amounts())[0], (await column('Other'))[0]]).toEqual([null, null]);
        }
        expect(await trashRows()).toEqual([]);
      });

      it.each(eitherFirst)(
        'leaves what another window did to it between the undos (undone by %s, then %s)',
        async (first, second) => {
          await editRecord(recordIds[0]!, { [amount]: 42 });
          await editRecord(recordIds[1]!, { [amount]: 8 });
          await deleteFields([amount]);
          await restoreFromTrash();
          await edit({ [amount]: 99 }, 'b');
          await deleteFields([amount], 'b');

          expect(await undo(first)).toBe('done');
          await updateField(amount, { name: 'Mine', description: 'As I want it' }, 'c');
          await editRecord(recordIds[1]!, { [amount]: null }, 'c');
          const fields = await definitions();
          expect(await undo(second)).toBe('done');
          expect(await definitions()).toEqual(fields);
          expect(await amounts()).toEqual([99, null, null]);
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each([
        ['a', 'b', [42, 99, null]],
        ['b', 'a', [null, 99, null]],
      ] as const)(
        'has what was written since over the values that were not back yet (undone by %s, then %s)',
        async (first, second, between) => {
          await editRecord(recordIds[0]!, { [amount]: 42 });
          await editRecord(recordIds[1]!, { [amount]: 8 });
          await deleteFields([amount]);
          failNextValues();
          expect(await undo()).toBe('values not written');
          await editRecord(recordIds[1]!, { [amount]: 99 }, 'b');
          await deleteFields([amount], 'b');

          expect(await undo(first)).toBe('done');
          expect(await amounts()).toEqual(between);
          expect(await undo(second)).toBe('done');
          expect(await amounts()).toEqual([42, 99, null]);
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each([[[null, 8, 5]], [[null, 8, null]]])(
        'leaves a cell empty that was written before the values were back, and emptied since: %j',
        async (last) => {
          await editRecord(recordIds[0]!, { [amount]: 42 });
          await editRecord(recordIds[1]!, { [amount]: 8 });
          await deleteFields([amount]);
          failNextValues();
          expect(await undo()).toBe('values not written');
          await edit({ [amount]: 99 }, 'b');
          await deleteFields([amount], 'b');
          await restoreFromTrash(await lastDelete());
          await edit({ [amount]: null }, 'b');
          await editRecord(recordIds[2]!, { [amount]: last[2] }, 'b');
          await deleteFields([amount], 'b');

          expect(await undo()).toBe('done');
          expect(await amounts()).toEqual(last);
          expect(await undo('b')).toBe('done');
          expect(await amounts()).toEqual(last);
        }
      );

      it.each(['b', ''])(
        'has the last values too when its second restore by hand was undone (deleted by "%s")',
        async (windowId) => {
          await cameBackWith([null, 8, null]);
          await deleteFields([amount], windowId);
          await restoreFromTrash(await lastDelete());
          // Without a trash entry of its own.
          expect(await undo('b')).toBe('done');
          expect(await values()).toEqual(['first', 'no field']);

          for (const each of windowId ? ['a', windowId] : ['a']) {
            expect(await undo(each)).toBe('done');
            expect(await amounts()).toEqual([null, 8, null]);
          }
          // Without an undo of that delete, it waits for the end of its hold.
          expect(await trashRows()).toHaveLength(windowId ? 0 : 1);
        }
      );

      it.each([
        ['brought it back', false, [42, 8, null]],
        ['found it back', true, [99, 8, null]],
      ] as const)(
        'has the values left for it when the undo of the last delete %s, and the restore by hand is undone',
        async (_how, isRestored, left) => {
          await cameBackWith([99, 8, null], 'c');
          await deleteFields([amount], 'c');
          if (isRestored) await restoreFromTrash(await lastDelete());
          expect(await undo('c')).toBe('done');
          expect(await undo('b')).toBe('done');
          expect(await values()).toEqual(['first', 'no field']);

          expect(await undo()).toBe('done');
          expect(await amounts()).toEqual(left);
        }
      );

      it.each([
        ['restored by hand', async () => restoreFromTrash(await lastDelete())],
        [
          'brought back without its values',
          async () => {
            failNextValues();
            expect(await undo()).toBe('values not written');
          },
        ],
      ])('reads one value of each record, however often it was %s', async (_how, comesBack) => {
        await editRecord(recordIds[0]!, { [amount]: 42 });
        await editRecord(recordIds[1]!, { [amount]: 8 });
        await deleteFields([amount]);
        for (const round of [1, 2, 3]) {
          await comesBack();
          await editRecord(recordIds[0]!, { [amount]: round }, 'b');
          await editRecord(recordIds[1]!, { [amount]: -round }, 'b');
          await deleteFields([amount], 'b');
        }

        const read = await valuesReadBy(async () => expect(await undo()).toBe('done'));
        expect(await amounts()).toEqual([3, -3, null]);
        expect(read).toBe(2);
      });

      it('stops before the first write when what was in it last is gone for good', async () => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        await deleteFields([amount, other]);
        failNextValues(1);
        expect(await undo()).toBe('values not written');
        const [own] = await trashRows();
        await edit({ [amount]: 99 }, 'b');
        await deleteFields([amount], 'b');
        await sql`delete from table_trash where table_id = ${tableId} and id <> ${own!.id}`.execute(
          db
        );
        const state = await tableState();

        expect(await undo()).toBe(lost);
        expect(await tableState()).toEqual(state);
      });

      it.each([
        ['at the formula left behind', failReplayOf],
        [
          'before it removed the row',
          () =>
            vi
              .spyOn(trash, 'deleteFieldTrash')
              .mockResolvedValue(err(domainError.unexpected({ message: 'field not restored' }))),
        ],
      ])('starts the undo over with it that failed %s', async (_where, fail) => {
        await edit({ [amount]: 7 });
        const formula = await createFormula('* 2');
        await deleteFields([amount]);
        const failing = fail(formula);
        expect(await undo().finally(() => failing.mockRestore())).toBe('field not restored');
        await edit({ [amount]: 99 }, 'b');
        await deleteFields([amount], 'b');

        expect(await undo()).toBe('done');
        expect(await undo('b')).toBe('done');
        await runtime.processOutbox();
        expect([(await amounts())[0], (await column('Formula'))[0]]).toEqual([99, 198]);
        expect(await trashRows()).toEqual([]);
      });

      it('has the last values of every kind, with another format or default too', async () => {
        const choices = ['open', 'closed'].map((name) => ({ name, color: 'red' }));
        const kinds: Array<[Record<string, unknown>, unknown, unknown, object?]> = [
          [{ type: 'singleLineText' }, 'a', 'b', { defaultValue: 'c' }],
          [{ type: 'longText' }, 'a\nb', 'c\nd'],
          [
            { type: 'number', options: { formatting: { type: 'decimal', precision: 1 } } },
            1.5,
            2.25,
            { formatting: { type: 'decimal', precision: 2 } },
          ],
          [{ type: 'singleSelect', options: { choices } }, 'open', 'closed'],
          [{ type: 'multipleSelect', options: { choices } }, ['open'], ['closed', 'open']],
          [{ type: 'checkbox' }, null, true],
          [{ type: 'rating', options: { max: 5 } }, 2, 5],
          [{ type: 'date' }, '2026-01-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z'],
        ];
        const ids: string[] = [];
        for (const [field] of kinds)
          ids.push(await createField({ name: `${field.type}`, ...field }));
        const cellsOf = (index: 1 | 2) =>
          Object.fromEntries(kinds.map((kind, at) => [ids[at]!, kind[index]]));
        await edit(cellsOf(1));
        await deleteFields(ids);
        await restoreFromTrash();
        await edit(cellsOf(2), 'b');
        const last = await content();
        for (const [index, [field, , , options]] of kinds.entries()) {
          if (options)
            await updateField(
              ids[index]!,
              { options: { ...(field.options as object), ...options } },
              'b'
            );
        }
        await deleteFields(ids, 'b');

        for (const windowId of ['a', 'b']) {
          expect(await undo(windowId)).toBe('done');
          expect((await content()).cells).toEqual(last.cells);
        }
        expect(await trashRows()).toEqual([]);
      });

      /** What a window does to a field that is back, before it deletes it again. */
      const changedInBetween: Array<
        [string, () => Promise<{ id: string; change: () => Promise<unknown> }>]
      > = [
        [
          'with another name and format',
          async () => ({
            id: amount,
            change: async () => {
              const formatting = { type: 'decimal', precision: 3 };
              await updateField(amount, { name: 'Mine', options: { formatting } }, 'b');
              await edit({ [amount]: null }, 'b');
            },
          }),
        ],
        [
          'with other choices',
          async () => {
            const id = await createSelect();
            await editRecord(recordIds[1]!, { [id]: 'b' });
            return {
              id,
              change: async () => {
                await updateField(id, { options: choicesOf('b', 'c') }, 'b');
                await editRecord(recordIds[1]!, { [id]: null }, 'b');
                await editRecord(recordIds[2]!, { [id]: 'c' }, 'b');
              },
            };
          },
        ],
        [
          'with a default that was a choice only then',
          async () => {
            const id = await createSelect();
            const options = { ...choicesOf('a', 'c'), defaultValue: 'c' };
            return { id, change: () => updateField(id, { options }, 'b') };
          },
        ],
        [
          'unique, with other values',
          async () => {
            const id = await createField({ type: 'singleLineText', name: 'Code', unique: true });
            await editRecord(recordIds[1]!, { [id]: 'x' });
            return {
              id,
              change: async () => {
                await editRecord(recordIds[1]!, { [id]: null }, 'b');
                await edit({ [id]: 'x' }, 'b');
              },
            };
          },
        ],
        [
          'not unique any more',
          async () => {
            const id = await createField({ type: 'singleLineText', name: 'Code', unique: true });
            await edit({ [id]: 'x' });
            return {
              id,
              change: async () => {
                await updateField(id, { unique: false }, 'b');
                await editRecord(recordIds[1]!, { [id]: 'x' }, 'b');
              },
            };
          },
        ],
        ...[true, false].map((required): (typeof changedInBetween)[number] => [
          `${required ? 'required' : 'optional'} now`,
          async () => {
            for (const recordId of recordIds) await editRecord(recordId, { [amount]: 1 });
            if (!required) await updateField(amount, { notNull: true });
            return {
              id: amount,
              change: async () => {
                await updateField(amount, { notNull: required }, 'b');
                await edit({ [amount]: required ? 2 : null }, 'b');
              },
            };
          },
        ]),
        [
          'of another type',
          async () => ({
            id: amount,
            change: async () => {
              await updateField(amount, { type: 'singleLineText' }, 'b');
              await editRecord(recordIds[2]!, { [amount]: 'many' }, 'b');
            },
          }),
        ],
        [
          'a number instead of a formula',
          async () => {
            const id = await createFormula('* 2');
            return {
              id,
              change: async () => {
                await updateField(id, { type: 'number' }, 'b');
                await edit({ [id]: 5 }, 'b');
              },
            };
          },
        ],
        [
          'a formula with another name and format',
          async () => {
            const id = await createFormula('* 2');
            const formatting = { type: 'decimal', precision: 3 };
            const options = { expression: `{${amount}} * 2`, formatting };
            return { id, change: () => updateField(id, { name: 'Mine', options }, 'b') };
          },
        ],
        [
          'a lookup with another name',
          async () => {
            const linkFieldId = await linkToSelf();
            await edit({ [linkFieldId]: [{ id: recordIds[1] }] });
            const reads = { linkFieldId, foreignTableId: tableId, lookupFieldId: amount };
            const id = await createField({ type: 'lookup', name: 'Seen', options: reads });
            return { id, change: () => updateField(id, { name: 'Mine' }, 'b') };
          },
        ],
        [
          'with other links',
          async () => {
            const id = await createLink({ relationship: 'oneMany' });
            await edit({ [id]: [{ id: recordIds[1] }] });
            return {
              id,
              change: async () => {
                await edit({ [id]: null }, 'b');
                const links = againstIdOrder(recordIds.slice(0, 2));
                await editRecord(recordIds[2]!, { [id]: links }, 'b');
              },
            };
          },
        ],
      ];

      it.each(
        changedInBetween.flatMap(([how, create]) =>
          eitherFirst.map((order) => [how, ...order, create] as const)
        )
      )(
        'is as the last delete found it, %s (undone by %s, then %s)',
        async (_how, first, second, create) => {
          await edit({ [amount]: 42 });
          await editRecord(recordIds[1]!, { [amount]: 8 });
          const { id, change } = await create();
          await showColumn(id, { width: 200 });
          await deleteFields([id]);
          await restoreFromTrash();
          await change();
          await showColumn(id, { width: 300, statisticFunc: 'count' }, 'b');
          const state = async () => {
            await runtime.processOutbox();
            const field = (await definitions()).find((each) => each.id === id)!;
            const [notNull, unique] = [Boolean(field.notNull), Boolean(field.unique)];
            const cells = await column(await columnOf(id));
            return { ...field, notNull, unique, cells, columns: await columnsOf(id) };
          };
          const last = await state();
          await deleteFields([id], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await state()).toEqual(last);
          }
          expect(await trashRows()).toEqual([]);
        }
      );

      it('keeps what was in it last when a redo is emptied whose undo carries that itself', async () => {
        await cameBackWith([99, 8, null]);
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
        await deleteFields([amount], 'b');
        expect(await undo('b')).toBe('done');
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
        expect(await redo('b')).toBe('done');
        await emptyTrash();

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([99, 8, null]);
      });

      /** The links of each record in a field, by id: the rows of its other half can have moved. */
      const linksIn = async (fieldId: string) =>
        (await linkedIds(fieldId)).map((links) => links.sort());
      it.each(
        ['oneMany', 'manyOne', 'manyMany'].flatMap((relationship) =>
          ['its own', 'another'].flatMap((where) =>
            eitherFirst.map((order) => [relationship, where, ...order] as const)
          )
        )
      )(
        'has the links that were there last when its other half was deleted (%s to %s table, undone by %s, then %s)',
        async (relationship, where, first, second) => {
          const other = where === 'another' ? await createOtherTable() : undefined;
          const foreignIds = other ? [] : recordIds;
          for (const name of other ? ['x', 'y', 'z'] : []) {
            const { record } = await done<CreateRecordResult>(
              CreateRecordCommand.create({
                tableId: other!.id,
                fields: { [other!.name]: name },
              })._unsafeUnwrap()
            );
            foreignIds.push(record.id().toString());
          }
          const to = (...indexes: number[]) => {
            const links = indexes.map((index) => ({ id: foreignIds[index] }));
            return relationship === 'manyOne' ? links[0] : links;
          };
          const link = await createLink({
            relationship,
            ...(other ? { foreignTableId: other.id, lookupFieldId: other.name } : {}),
          });
          const half = await otherHalfOf(link);
          const inOther = <T>(act: () => Promise<T>) => within(other?.id ?? tableId, act);
          await updateField(link, { name: 'Mine', description: 'Of a' });
          await edit({ [link]: to(1) });
          await editRecord(recordIds[1]!, { [link]: to(0) });
          await deleteFields([link]);
          await restoreFromTrash();
          await edit({ [link]: null }, 'b');
          await editRecord(recordIds[2]!, { [link]: to(1, 2) }, 'b');
          await updateField(link, { name: 'Mine again', dbFieldName: 'mine_again' }, 'b');
          await inOther(() => updateField(half, { name: 'Theirs', description: 'Of b' }, 'b'));
          await showColumn(link, { width: 301 }, 'b');
          await inOther(() => showColumn(half, { width: 302 }, 'b'));
          const last = await linksIn(link);
          const settings = async () => [
            await settingsOf(link),
            await columnsOf(link),
            await inOther(() => settingsOf(half)),
            await inOther(() => columnsOf(half)),
          ];
          const before = await settings();
          await inOther(() => deleteFields([half], 'b'));

          for (const windowId of [first, second]) {
            const undone = windowId === 'b' ? await inOther(() => undo('b')) : await undo('a');
            expect(undone).toBe('done');
            expect(await linksIn(link)).toEqual(last);
            expect(await settings()).toEqual(before);
          }
          expect([await trashRows(), await inOther(trashRows)]).toEqual([[], []]);
        }
      );

      it('keeps the links that were there last when its other half is emptied from the trash', async () => {
        const other = await createOtherTable();
        const { record } = await done<CreateRecordResult>(
          CreateRecordCommand.create({ tableId: other.id, fields: {} })._unsafeUnwrap()
        );
        const cell = [{ id: record.id().toString() }];
        const link = await createLink({ foreignTableId: other.id, lookupFieldId: other.name });
        const half = await otherHalfOf(link);
        await edit({ [link]: cell });
        await deleteFields([link]);
        await restoreFromTrash();
        await edit({ [link]: null }, 'b');
        await editRecord(recordIds[2]!, { [link]: cell }, 'b');
        const last = await linksIn(link);
        await within(other.id, async () => {
          await deleteFields([half], '');
          await emptyTrash();
        });

        expect(await undo()).toBe('done');
        expect(await linksIn(link)).toEqual(last);
        expect(last.map((links) => links.length)).toEqual([0, 0, 1]);
      });

      it.each(eitherFirst.flatMap((order) => [0, 1].map((again) => [...order, again] as const)))(
        'has the links that were there last, deleted with its other half before (undone by %s, then %s, half %i)',
        async (first, second, again) => {
          const link = await createLink({ relationship: 'oneMany' });
          const halves = [link, await otherHalfOf(link)] as const;
          await updateField(halves[0], { name: 'Mine' });
          await updateField(halves[1], { name: 'Theirs' });
          await edit({ [link]: [{ id: recordIds[1] }] });
          await deleteFields([...halves]);
          await restoreFromTrash();
          await edit({ [link]: null }, 'b');
          await editRecord(
            recordIds[2]!,
            { [link]: [0, 1].map((at) => ({ id: recordIds[at] })) },
            'b'
          );
          const links = async () => [await linksIn(halves[0]), await linksIn(halves[1])];
          const [last, before] = [await links(), await settingsOf(...halves)];
          await deleteFields([halves[again as 0 | 1]], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await links()).toEqual(last);
          }
          expect(await settingsOf(...halves)).toEqual(before);
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each<[string, () => Promise<unknown>, { name: string; width: number }?]>([
        ['restored by hand', () => restoreFromTrash()],
        // That brings the link back under its name, so another one is what a window wants.
        [
          'undone',
          async () => expect(await undo('b')).toBe('done'),
          { name: 'Renamed', width: 400 },
        ],
      ])(
        'leaves the links as they are since the delete of its other half was %s',
        async (_how, bringBack, changed) => {
          const other = await createOtherTable();
          const { record } = await done<CreateRecordResult>(
            CreateRecordCommand.create({ tableId: other.id, fields: {} })._unsafeUnwrap()
          );
          const linked = [record.id().toString()];
          const cell = linked.map((id) => ({ id }));
          const link = await createLink({
            foreignTableId: other.id,
            lookupFieldId: other.name,
            visibleFieldIds: [other.size],
          });
          const half = await otherHalfOf(link);
          await updateField(link, { name: 'Mine' });
          await showColumn(link, { width: 200 });
          const [[settings], [columns]] = [await settingsOf(link), await columnsOf(link)];
          await edit({ [link]: cell });
          await deleteFields([link]);
          await restoreFromTrash();
          await editRecord(recordIds[1]!, { [link]: cell }, 'b');
          expect(await linksIn(link)).toEqual([linked, linked, []]);
          await within(other.id, async () => {
            await deleteFields([half], 'b');
            await bringBack();
          });
          expect(await linksIn(link)).toEqual([linked, linked, []]);
          await edit({ [link]: null }, 'c');
          const { name = 'Mine', width = 200 } = changed ?? {};
          if (changed) {
            await updateField(link, { name }, 'c');
            await showColumn(link, { width }, 'c');
          }

          expect(await undo()).toBe('done');
          expect(await linksIn(link)).toEqual([[], linked, []]);
          expect(await settingsOf(link)).toEqual([{ ...settings, name }]);
          expect(await columnsOf(link)).toEqual([{ ...columns, width }]);
          expect(await trashRows()).toEqual([]);
        }
      );

      it.each(eitherFirst)(
        'brings back its other half too as the last delete found it (undone by %s, then %s)',
        async (first, second) => {
          const other = await createOtherTable();
          const link = await createLink({ foreignTableId: other.id, lookupFieldId: other.name });
          const half = await otherHalfOf(link);
          const call = async (name: string, dbFieldName: string, width: number) => {
            await updateField(half, { name, dbFieldName, description: name }, 'b');
            await showColumn(half, { width }, 'b');
          };
          const look = async () => [await settingsOf(half), await columnsOf(half)];
          await within(other.id, () => call('Theirs', 'theirs', 200));
          await deleteFields([link]);
          await restoreFromTrash();
          await within(other.id, () => call('Theirs again', 'theirs_again', 300));
          const last = await within(other.id, look);
          await deleteFields([link], 'b');

          for (const windowId of [first, second]) {
            expect(await undo(windowId)).toBe('done');
            expect(await within(other.id, look)).toEqual(last);
          }
        }
      );

      it.each<[string, () => Promise<string>, Record<string, unknown>]>([
        ['another link', () => createLink(), { options: { relationship: 'manyOne' } }],
        ['no link any more', () => createLink(), { type: 'singleLineText' }],
        [
          'a formula',
          () => createField({ type: 'number', name: 'Other' }),
          { type: 'formula', options: { expression: '1 + 1' } },
        ],
      ])('waits for the undo of the last delete, which found %s', async (_what, create, change) => {
        const id = await create();
        const { options, type } = (await definitions()).find((field) => field.id === id)!;
        await edit({ [id]: type === 'link' ? [{ id: recordIds[1] }] : 7 });
        await deleteFields([id]);
        await restoreFromTrash();
        const changed = change.type
          ? change.options
          : { ...(options as object), ...(change.options as object) };
        await updateField(id, { type, ...change, options: changed }, 'b');
        const state = async () => {
          await runtime.processOutbox();
          const [field] = await settingsOf(id);
          return field && [field, await column(await columnOf(id))];
        };
        const last = await state();
        await deleteFields([id], 'b');

        expect(await undo()).toBe('Field changed after this undo/redo entry was recorded');
        expect(await state()).toBeUndefined();
        for (const windowId of ['b', 'a']) {
          expect(await undo(windowId)).toBe('done');
          expect(await state()).toEqual(last);
        }
        expect(await trashRows()).toEqual([]);
      });

      it('takes nothing from an earlier delete of it whose entry left the trash later', async () => {
        const other = await createField({ type: 'number', name: 'Other' }, undefined, 'c');
        await edit({ [other]: 5 }, 'd');
        await deleteFields([other], 'd');
        const [{ id: earlier } = { id: '' }] = await trashRows();
        // It is there again, with empty cells.
        expect(await undo('c')).toBe('done');
        expect(await redo('c')).toBe('done');
        await editRecord(recordIds[1]!, { [other]: 7 }, 'd');
        await deleteFields([other]);
        await restoreFromTrash(earlier);
        expect(await column('Other')).toEqual([5, null, null]);
        expect(await undo('b')).toBe('done');

        expect(await undo()).toBe('done');
        expect(await column('Other')).toEqual([null, 7, null]);
      });
    });

    it('takes values that go while they are read for lost, not for empty cells', async () => {
      await edit({ [amount]: 7 });
      await deleteFields([amount]);
      const [{ id } = { id: '' }] = await trashRows();
      let queries = 0;
      const readingWhileTheyGo = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (queries++ === 0) await loseTrash();
          return result;
        },
      });
      const read = await new V2FieldTrashRepository(
        readingWhileTheyGo as never,
        metaDb as never,
        hold
      ).getFieldTrashRecordValues(contextOf('a'), tableId, id, amount);

      expect(read._unsafeUnwrapErr().code).toBe(lost);
      expect(queries).toBeGreaterThan(1);
    });

    it('brings back the values of a field a restore by hand found there without them', async () => {
      const other = await createField({ type: 'number', name: 'Other' });
      await editRecord(recordIds[0]!, { [amount]: 42 });
      await editRecord(recordIds[1]!, { [other]: 8 });
      await deleteFields([amount, other]);
      failNextValues();
      expect(await undo()).toBe('values not written');
      expect(await amounts()).toEqual([null, null, null]);
      await restoreFromTrash();
      expect(await column('Other')).toEqual([null, 8, null]);
      await editRecord(recordIds[1]!, { [other]: null }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([42, null, null]);
      expect(await column('Other')).toEqual([null, null, null]);
      expect(await trashRows()).toEqual([]);
    });

    it('leaves a field restored by hand optional when another window made it that to empty a cell', async () => {
      for (const [index, recordId] of recordIds.entries()) {
        await editRecord(recordId, { [amount]: index + 1 });
      }
      const require = (notNull: boolean, windowId: string) =>
        done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: amount,
            field: { notNull },
          })._unsafeUnwrap(),
          windowId
        );
      await require(true, 'a');
      await deleteFields([amount]);
      await restoreFromTrash();
      await require(false, 'b');
      await edit({ [amount]: null }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([null, 2, 3]);
      expect(await trashRows()).toEqual([]);
    });

    it('makes a field required again when the undo failed between its values and that', async () => {
      for (const [index, recordId] of recordIds.entries()) {
        await editRecord(recordId, { [amount]: index + 1 });
      }
      const required = async () =>
        (
          await sql<{ required: boolean | null }>`
          select not_null as required from field where id = ${amount} and deleted_time is null
        `.execute(db)
        ).rows[0]?.required;
      await done(
        UpdateFieldCommand.create({
          tableId,
          fieldId: amount,
          field: { notNull: true },
        })._unsafeUnwrap()
      );
      await deleteFields([amount]);

      vi.spyOn(
        FieldUndoRedoReplayService.prototype as unknown as {
          applyDeferredConstraints: () => Promise<Result<never, DomainError>>;
        },
        'applyDeferredConstraints'
      ).mockResolvedValueOnce(err(domainError.unexpected({ message: 'not required again' })));
      expect(await undo()).toBe('not required again');
      expect(await amounts()).toEqual([1, 2, 3]);
      expect(await required()).not.toBe(true);
      await edit({ [amount]: 99 }, 'b');

      expect(await undo()).toBe('done');
      expect(await amounts()).toEqual([99, 2, 3]);
      expect(await required()).toBe(true);
      expect(await trashRows()).toEqual([]);
    });

    it.each(valueStores)(
      'brings back the values of the records that are left, one deleted since (values %s)',
      async (_store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createField({ type: 'number', name: 'Other' });
        await editRecord(recordIds[0]!, { [amount]: 7 });
        await editRecord(recordIds[1]!, { [amount]: 8, [other]: 9 });
        await deleteFields([amount, other]);
        await done(
          DeleteRecordsCommand.create({ tableId, recordIds: [recordIds[1]] })._unsafeUnwrap(),
          'b'
        );

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([7, null, null]);
        expect((await trashRows()).map(({ type }) => type)).toEqual(['record']);
        // The record was deleted without the fields, and comes back without their values.
        expect(await undo('b')).toBe('done');
        expect(await column('Title')).toEqual(['first', 'second', 'third']);
        expect(await amounts()).toEqual([7, null, null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    // The row is the last thing an undo removes. Removed before the formula was back, an undo
    // that starts over would find no values and give the delete up, formula and all.
    it('starts an undo over with the values when it failed after them and lost its place', async () => {
      await edit({ [amount]: 7 });
      const formula = await createFormula('* 2');
      const state = await content();
      await deleteFields([amount]);
      const failing = failReplayOf(formula);

      // Amount is back with its values; the formula left behind is not.
      expect(await undo().finally(() => failing.mockRestore())).toBe('field not restored');
      expect(await amounts()).toEqual([7, null, null]);
      // With the next change the history forgets how far the undo came.
      await edit({ [title]: 'later' });
      expect(await undo()).toBe('done');

      expect(await undo()).toBe('done');
      expect(await content()).toEqual(state);
      expect((await column('Formula'))[0]).toBe(14);
      expect(await trashRows()).toEqual([]);
    });

    const lookupsOfAmount = [
      [
        'lookup',
        (related: string) => ({
          type: 'lookup',
          options: { linkFieldId: related, foreignTableId: tableId, lookupFieldId: amount },
        }),
      ],
      [
        'rollup',
        (related: string) => ({
          type: 'rollup',
          options: { expression: 'sum({values})' },
          config: { linkFieldId: related, foreignTableId: tableId, lookupFieldId: amount },
        }),
      ],
    ] as const;

    it.each(
      lookupsOfAmount.flatMap(([kind, field]) =>
        (
          [
            ['the changed field before Amount', ['extra', 'other', 'amount']],
            ['the changed field last', ['extra', 'amount', 'other']],
          ] as const
        ).map(([order, names]) => [kind, order, field, names] as const)
      )
    )(
      'restores a field another window made a %s of its own table over a field deleted with it (%s)',
      async (_kind, _order, field, names) => {
        const related = await createField({
          type: 'link',
          name: 'Related',
          options: {
            relationship: 'manyMany',
            foreignTableId: tableId,
            lookupFieldId: title,
            isOneWay: true,
          },
        });
        const extra = await createField({ type: 'number', name: 'Extra' });
        const other = await createField({ type: 'number', name: 'Other' });
        const ids: Record<string, string> = { extra, amount, other };
        await edit({ [extra]: 9, [amount]: 7, [other]: 8, [related]: [{ id: recordIds[0] }] });
        await deleteFields(names.map((name) => ids[name]!));
        expect(await undo()).toBe('done');
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: other,
            field: field(related),
          })._unsafeUnwrap(),
          'b'
        );

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        // A lookup keeps the type of the field it looks up.
        expect(await kindOf(other)).toEqual(
          field(related).type === 'lookup'
            ? { type: 'number', isLookup: true }
            : { type: 'rollup', isLookup: null }
        );
        expect([(await column('Extra'))[0], (await amounts())[0]]).toEqual([9, 7]);
        expect(await trashRows()).toEqual([]);
      }
    );

    /** The field a lookup or a rollup takes its values from. */
    const sourceOf = async (fieldId: string) =>
      (
        await sql<{ source: string }>`
          select lookup_options::json ->> 'lookupFieldId' as source from field where id = ${fieldId}
        `.execute(db)
      ).rows[0]?.source;

    it.each(
      [false, true].flatMap(
        (emptied) =>
          [
            ['alone', emptied, (total: string, _extra: string) => [total]],
            [
              'after another field and before its old source',
              emptied,
              (total: string, extra: string) => [extra, total, amount],
            ],
          ] as const
      )
    )(
      'restores a rollup another window gave another source before the redo with that source (%s, emptied: %s)',
      async (_how, emptied, targets) => {
        const related = await linkToSelf();
        const extra = await createField({ type: 'number', name: 'Extra' });
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [extra]: 9, [amount]: 7, [other]: 8, [related]: [{ id: recordIds[0] }] });
        const rollup = (lookupFieldId: string) => ({
          type: 'rollup',
          options: { expression: 'sum({values})' },
          config: { linkFieldId: related, foreignTableId: tableId, lookupFieldId },
        });
        const total = await createField({ ...rollup(amount), name: 'Total' });
        await runtime.processOutbox();
        expect((await column('Total'))[0]).toBe(7);

        await deleteFields(targets(total, extra));
        expect(await undo()).toBe('done');
        // The same expression over another field: nothing but the source tells them apart.
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: total,
            field: rollup(other),
          })._unsafeUnwrap(),
          'b'
        );

        expect(await redo()).toBe('done');
        if (emptied) await emptyTrash();
        expect(await undo()).toBe('done');
        expect(await sourceOf(total)).toBe(other);
        await runtime.processOutbox();
        expect([(await column('Total'))[0], (await amounts())[0]]).toEqual([8, 7]);
        expect(await trashRows()).toEqual([]);
      }
    );

    const settingsOf = async (...fieldIds: string[]) =>
      (await definitions())
        .filter(({ id }) => fieldIds.includes(id as string))
        .map(({ meta: _meta, ...field }) => field);

    it('brings every kind of field back as it was, as the delete recorded it and as a redo stored it', async () => {
      const related = await linkToSelf();
      const reads = { linkFieldId: related, foreignTableId: tableId, lookupFieldId: amount };
      const condition = {
        filter: { conjunction: 'and', filterSet: [{ fieldId: title, operator: 'isNotEmpty' }] },
        sort: { fieldId: amount, order: 'desc' },
      };
      const sum = { expression: 'sum({values})' };
      const kinds: Array<Record<string, unknown>> = [
        { type: 'singleLineText', description: 'A text', unique: true },
        { type: 'longText' },
        { type: 'number', options: { formatting: { type: 'decimal', precision: 3 } } },
        { type: 'singleSelect', options: { choices: [{ name: 'open', color: 'red' }] } },
        { type: 'multipleSelect', options: { choices: [{ name: 'a', color: 'blue' }] } },
        { type: 'checkbox' },
        { type: 'rating' },
        { type: 'date' },
        { type: 'user' },
        { type: 'attachment' },
        { type: 'autoNumber' },
        { type: 'createdTime' },
        { type: 'lastModifiedTime' },
        { type: 'createdBy' },
        { type: 'lastModifiedBy' },
        { type: 'button' },
        { type: 'formula', options: { expression: `{${amount}} * 2` } },
        { type: 'formula', options: { expression: `{${title}} & "!"` } },
        { type: 'lookup', options: { ...reads, ...condition, limit: 2 } },
        { type: 'rollup', options: sum, config: reads },
        {
          type: 'conditionalLookup',
          options: { foreignTableId: tableId, lookupFieldId: amount, condition },
        },
        {
          type: 'conditionalRollup',
          options: sum,
          config: { foreignTableId: tableId, lookupFieldId: amount, condition },
        },
      ];
      const ids: string[] = [];
      for (const [index, field] of kinds.entries()) {
        ids.push(await createField({ name: `Kind ${index} ${field.type}`, ...field }));
      }
      await edit({ [amount]: 7, [related]: [{ id: recordIds[0] }], [ids[0]!]: 'text' });
      await runtime.processOutbox();
      const before = await definitions();
      expect(before).toHaveLength(kinds.length + 3);

      // The lookups before the link they go through.
      await deleteFields([...ids, related]);
      expect(await undo()).toBe('done');
      expect(await definitions()).toEqual(before);

      expect(await redo()).toBe('done');
      expect(await undo()).toBe('done');
      expect(await definitions()).toEqual(before);
      expect(await trashRows()).toEqual([]);
    });

    it.each(valueStores)(
      'undoes a delete that lists a link before the field it shows its records by (values %s)',
      async (_store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        await edit({ [amount]: 7 });
        const shown = await createField({
          type: 'link',
          name: 'Shown by amount',
          options: {
            relationship: 'manyMany',
            foreignTableId: tableId,
            lookupFieldId: amount,
            isOneWay: true,
          },
        });
        await edit({ [shown]: [{ id: recordIds[0] }] });
        const before = await definitions();

        await deleteFields([shown, amount]);
        expect(await undo()).toBe('done');
        expect(await definitions()).toEqual(before);
        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await definitions()).toEqual(before);
        expect(await amounts()).toEqual([7, null, null]);
      }
    );

    const sortedByAmount = [
      ['lookup', (reads: Record<string, unknown>) => ({ type: 'lookup', options: reads }), [18]],
      [
        'rollup',
        (reads: Record<string, unknown>) => ({
          type: 'rollup',
          options: { expression: 'array_join({values})' },
          config: reads,
        }),
        '18',
      ],
    ] as const;

    it.each(
      valueStores.flatMap(([store, writes]) =>
        sortedByAmount.flatMap(([kind, field, value]) =>
          (
            [
              ['listed before it', (total: string) => [total, amount]],
              ['listed after it', (total: string) => [amount, total]],
            ] as const
          ).map(([order, targets]) => [kind, order, store, writes, field, value, targets] as const)
        )
      )
    )(
      'undoes a delete of a %s of its own table with the field it sorts by, %s (values %s)',
      async (_kind, _order, _store, writes, field, value, targets) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const related = await linkToSelf();
        const other = await createField({ type: 'number', name: 'Other' });
        await editRecord(recordIds[1]!, { [amount]: 17, [other]: 18 });
        await edit({
          [amount]: 7,
          [other]: 8,
          [related]: [{ id: recordIds[0] }, { id: recordIds[1] }],
        });
        // The value of the linked record with the highest amount.
        const total = await createField({
          ...field({
            linkFieldId: related,
            foreignTableId: tableId,
            lookupFieldId: other,
            filter: { conjunction: 'and', filterSet: [{ fieldId: other, operator: 'isNotEmpty' }] },
            sort: { fieldId: amount, order: 'desc' },
            limit: 1,
          }),
          name: 'Total',
        });
        await runtime.processOutbox();
        expect((await column('Total'))[0]).toEqual(value);

        await deleteFields(targets(total));
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect((await column('Total'))[0]).toEqual(value);
        expect(await amounts()).toEqual([7, 17, null]);

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect((await column('Total'))[0]).toEqual(value);
      }
    );

    // The product refuses a circle through a filter, not one through a sort.
    it.each(
      valueStores.flatMap(([store, writes]) =>
        (
          [
            ['listed before it', (total: string, reader: string) => [total, reader]],
            ['listed after it', (total: string, reader: string) => [reader, total]],
          ] as const
        ).map(([order, targets]) => [order, store, writes, targets] as const)
      )
    )(
      'undoes a delete of a rollup sorted by the formula over it, %s (values %s)',
      async (_order, _store, writes, targets) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const related = await linkToSelf();
        await edit({ [amount]: 7, [related]: [{ id: recordIds[0] }] });
        const rollup = {
          type: 'rollup',
          options: { expression: 'sum({values})' },
          config: { linkFieldId: related, foreignTableId: tableId, lookupFieldId: amount },
        };
        const total = await createField({ ...rollup, name: 'Total' });
        const reader = await createField({
          type: 'formula',
          name: 'Reader',
          options: { expression: `{${total}} * 2` },
        });
        const sort = { fieldId: reader, order: 'asc' };
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: total,
            field: { ...rollup, config: { ...rollup.config, sort, limit: 5 } },
          })._unsafeUnwrap()
        );
        await runtime.processOutbox();
        const state = async () => ({
          definitions: await definitions(),
          cells: [(await column('Total'))[0], (await column('Reader'))[0]],
        });
        const before = await state();
        expect(before.cells).toEqual([7, 14]);
        expect(before.definitions.find((field) => field.id === total)).toMatchObject({
          lookupOptions: { sort },
        });

        for (const again of [() => deleteFields(targets(total, reader)), redo]) {
          await again();
          expect(await undo()).toBe('done');
          await runtime.processOutbox();
          expect(await state()).toEqual(before);
        }
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        (
          [
            ['undoes', undo],
            ['restores from the trash', restoreFromTrash],
          ] as const
        ).map(([how, bringBack]) => [how, store, writes, bringBack] as const)
      )
    )(
      '%s a delete of a lookup over a rollup as a lookup (values %s)',
      async (_how, _store, writes, bringBack) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const related = await linkToSelf();
        await edit({ [amount]: 7, [related]: [{ id: recordIds[0] }] });
        const reads = { linkFieldId: related, foreignTableId: tableId };
        const total = await createField({
          type: 'rollup',
          name: 'Total',
          options: { expression: 'sum({values})' },
          config: { ...reads, lookupFieldId: amount },
        });
        const seen = await createField({
          type: 'lookup',
          name: 'Seen',
          options: { ...reads, lookupFieldId: total },
        });
        await runtime.processOutbox();
        const before = await definitions();
        expect((await column('Seen'))[0]).toEqual([7]);

        await deleteFields([seen]);
        await bringBack();
        await runtime.processOutbox();
        expect(await definitions()).toEqual(before);
        expect((await column('Seen'))[0]).toEqual([7]);
      }
    );

    // Text that happens to be the id of a field does not make that field a source.
    it.each(
      valueStores.flatMap(([store, writes]) =>
        (['a filter', 'a formula'] as const).flatMap((kind) =>
          (
            [
              ['listed before it', (total: string, reader: string) => [total, reader]],
              ['listed after it', (total: string, reader: string) => [reader, total]],
            ] as const
          ).map(([order, targets]) => [kind, order, store, writes, targets] as const)
        )
      )
    )(
      'undoes a delete of a field with %s that has the id of its reader as text, %s (values %s)',
      async (kind, _order, _store, writes, targets) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const related = await linkToSelf();
        const extra = await createField({ type: 'number', name: 'Extra' });
        await edit({ [amount]: 7, [extra]: 9, [related]: [{ id: recordIds[0] }] });
        const reader = newFieldId();
        const total = await createField(
          kind === 'a filter'
            ? {
                type: 'rollup',
                name: 'Total',
                options: { expression: 'sum({values})' },
                config: {
                  linkFieldId: related,
                  foreignTableId: tableId,
                  lookupFieldId: amount,
                  filter: {
                    conjunction: 'and',
                    filterSet: [
                      { fieldId: title, operator: 'isNot', value: reader, isSymbol: false },
                    ],
                  },
                },
              }
            : {
                type: 'formula',
                name: 'Total',
                options: { expression: `IF("{${reader}}" = "", 0, {${amount}})` },
              }
        );
        await createField(
          { type: 'formula', name: 'Reader', options: { expression: `{${total}} * 2` } },
          reader
        );
        await runtime.processOutbox();
        const cells = async () => [
          (await column('Extra'))[0],
          (await column('Total'))[0],
          (await column('Reader'))[0],
        ];
        expect(await cells()).toEqual([9, 7, 14]);
        const before = await definitions();

        await deleteFields([extra, ...targets(total, reader)]);
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await definitions()).toEqual(before);
        expect(await cells()).toEqual([9, 7, 14]);

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await definitions()).toEqual(before);
        expect(await cells()).toEqual([9, 7, 14]);
      }
    );

    const createLink = (options: Record<string, unknown> = {}, windowId?: string) =>
      createField(
        {
          type: 'link',
          name: 'Link',
          options: {
            relationship: 'manyMany',
            foreignTableId: tableId,
            lookupFieldId: title,
            ...options,
          },
        },
        newFieldId(),
        windowId
      );
    const columnOf = async (fieldId: string) =>
      (
        await sql<{ name: string }>`
          select db_field_name as name from field where id = ${fieldId} and deleted_time is null
        `.execute(db)
      ).rows[0]!.name;
    const otherHalfOf = async (linkId: string) =>
      (
        await sql<{ id: string }>`
          select id from field
          where options::jsonb ->> 'symmetricFieldId' = ${linkId} and deleted_time is null
        `.execute(db)
      ).rows[0]!.id;

    /** The ids in the cells of a link, in the order each record has them in. */
    const linkedIds = async (linkId: string) => {
      await runtime.processOutbox();
      return (await column(await columnOf(linkId))).map((cell) =>
        [cell ?? []].flat().map((each) => (each as { id: string }).id)
      );
    };
    /** Links to these records in an order that sorting them by id does not give. */
    const againstIdOrder = (ids: ReadonlyArray<string>) =>
      [...ids]
        .sort()
        .reverse()
        .map((id) => ({ id }));

    it.each(
      valueStores.flatMap(([storage, writes]) =>
        ['oneMany', 'manyMany'].map((relationship) => [relationship, storage, writes] as const)
      )
    )(
      'preserves reordered %s links after opposite-field undo and trash restore (values %s)',
      async (relationship, _storage, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createOtherTable();
        const targets: string[] = [];
        for (const name of ['A', 'B', 'C', 'D']) {
          const { record } = await done<CreateRecordResult>(
            CreateRecordCommand.create({
              tableId: other.id,
              fields: { [other.name]: name },
            })._unsafeUnwrap()
          );
          targets.push(record.id().toString());
        }
        const link = await createLink({
          relationship,
          foreignTableId: other.id,
          lookupFieldId: other.name,
        });
        const half = await otherHalfOf(link);
        const setLinks = (ids: string[]) => edit({ [link]: ids.map((id) => ({ id })) });
        await setLinks(targets);
        await runtime.processOutbox();
        const reordered = [targets[3]!, targets[1]!, targets[2]!, targets[0]!];
        await setLinks(reordered);
        const checkBoth = async () => {
          expect(await linkedIds(link)).toEqual([reordered, [], []]);
          await within(other.id, async () => {
            const source = expect.objectContaining({ id: recordIds[0] });
            expect(await column(await columnOf(half), targets)).toEqual(
              targets.map(() => (relationship === 'manyMany' ? [source] : source))
            );
          });
        };
        await checkBoth();
        await within(other.id, async () => {
          await deleteFields([half]);
          expect(await undo()).toBe('done');
        });
        await checkBoth();
        await within(other.id, async () => {
          await deleteFields([half]);
          await restoreFromTrash(await lastDelete());
        });
        await checkBoth();
      }
    );

    it('keeps tied links before a new link at the same position after restoring the other half', async () => {
      const link = await createLink();
      const half = await otherHalfOf(link);
      const [first, second, third] = recordIds as [string, string, string];
      const set = (id: string, targets: string[]) =>
        editRecord(id, { [link]: targets.map((target) => ({ id: target })) });
      // Insert in reverse record order. The first two links into the same cell tie at 1.
      await set(second, [third, first]);
      await set(first, [third, second]);
      expect(await linkedIds(half)).toEqual([[second], [first], [second, first]]);
      await deleteFields([half]);
      await restoreFromTrash(await lastDelete());
      expect(await linkedIds(link)).toEqual([[third, second], [third, first], []]);
      expect(await linkedIds(half)).toEqual([[second], [first], [second, first]]);
      await set(third, [third]);
      expect(await linkedIds(half)).toEqual([[second], [first], [second, first, third]]);
      // Repeated insertions can leave just one float8 step before a tie. Preserve the
      // same visible order while recreating that spacing without dozens of restores.
      const { fkHostTableName, selfKeyName, foreignKeyName } = (await definitions()).find(
        (field) => field.id === link
      )!.options as { fkHostTableName: string; selfKeyName: string; foreignKeyName: string };
      await sql`UPDATE ${sql.table(fkHostTableName)} SET __order = 0.9999999999999999::float8
        WHERE ${sql.id(selfKeyName)} = ${second} AND ${sql.id(foreignKeyName)} = ${third}`.execute(
        db
      );
      await deleteFields([link]);
      expect(await undo()).toBe('done');
      expect(await linkedIds(half)).toEqual([[second], [first], [second, first, third]]);
      expect(await linkedIds(link)).toEqual([[third, second], [third, first], [third]]);
    });

    it.each(valueStores)(
      'restores link arrays from snapshots without edge positions (values %s)',
      async (_storage, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const link = await createLink();
        const ids = [recordIds[2]!, recordIds[1]!];
        await edit({ [link]: ids.map((id) => ({ id })) });
        await runtime.processOutbox();
        await deleteFields([link]);
        const trashId = await lastDelete();
        // Recreate a pre-order snapshot, retaining the original array and titles.
        if (writes === 'true') {
          await sql`UPDATE field_trash_record SET fields = jsonb_set(fields, ARRAY[${link}::text],
            (SELECT jsonb_agg(item - '__linkOrder' ORDER BY n)
             FROM jsonb_array_elements(fields -> ${link}::text) WITH ORDINALITY AS a(item, n)))
            WHERE trash_id = ${trashId} AND record_id = ${recordIds[0]}`.execute(db);
        } else {
          const { rows } = await sql<{
            snapshot: string;
          }>`SELECT snapshot FROM table_trash WHERE id = ${trashId}`.execute(db);
          const legacy = JSON.stringify(JSON.parse(rows[0]!.snapshot), (key, value) =>
            key === '__linkOrder' ? undefined : value
          );
          await sql`UPDATE table_trash SET snapshot = ${legacy} WHERE id = ${trashId}`.execute(db);
        }
        await restoreFromTrash(trashId);
        expect(await linkedIds(link)).toEqual([ids, [], []]);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        ['undone', 'restored by hand'].map((how) => [how, store, writes] as const)
      )
    )(
      'brings links back in their order when the delete of either half is %s (values %s)',
      async (how, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createOtherTable();
        const foreignIds: string[] = [];
        for (const name of ['x', 'y', 'z']) {
          const { record } = await done<CreateRecordResult>(
            CreateRecordCommand.create({
              tableId: other.id,
              fields: { [other.name]: name },
            })._unsafeUnwrap()
          );
          foreignIds.push(record.id().toString());
        }
        const link = await createLink({
          relationship: 'manyMany',
          foreignTableId: other.id,
          lookupFieldId: other.name,
        });
        const half = await otherHalfOf(link);
        const links = againstIdOrder(foreignIds);
        await edit({ [link]: links });
        const before = [links.map(({ id }) => id), [], []];
        expect(await linkedIds(link)).toEqual(before);
        const deleteAndBringBack = async (fieldId: string) => {
          await deleteFields([fieldId]);
          if (how === 'undone') expect(await undo()).toBe('done');
          else await restoreFromTrash();
        };

        await within(other.id, () => deleteAndBringBack(half));
        expect(await linkedIds(link)).toEqual(before);
        await deleteAndBringBack(link);
        expect(await linkedIds(link)).toEqual(before);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        ['alone', 'with another one'].map((how) => [how, store, writes] as const)
      )
    )(
      'brings back the other half of a link under its name, in its place (deleted %s, values %s)',
      async (how, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createOtherTable();
        const extra = await createField({ type: 'number', name: 'Extra' });
        const link = await createLink({ foreignTableId: other.id, lookupFieldId: other.name });
        const half = await otherHalfOf(link);
        const look = () =>
          within(other.id, async () => [await settingsOf(half), await columnsOf(half)]);
        await within(other.id, async () => {
          const settings = { name: 'Theirs', dbFieldName: 'theirs', description: 'Of the other' };
          await updateField(half, settings);
          await showColumn(half, { order: 0.5, width: 200, hidden: true });
        });
        const before = await look();
        expect(before).toMatchObject([[{ dbFieldName: 'theirs' }], [{ index: 1, width: 200 }]]);
        await deleteFields(how === 'alone' ? [link] : [extra, link]);
        expect((await look())[0]).toEqual([]);

        expect(await undo()).toBe('done');
        expect(await look()).toEqual(before);
        // A redo that copies the values reads the rest anew too.
        if (writes === 'true') {
          await within(other.id, async () => {
            await updateField(half, { name: 'Again', dbFieldName: 'again', description: '' }, 'b');
            await showColumn(half, { order: 1.5, width: 300, hidden: false }, 'b');
          });
        }
        const last = await look();
        expect(await redo()).toBe('done');
        expect((await look())[0]).toEqual([]);
        expect(await undo()).toBe('done');
        expect(await look()).toEqual(last);
      }
    );

    it('brings back the other half of a link as it was when the undo failed between the two', async () => {
      const link = await createLink();
      const half = await otherHalfOf(link);
      await updateField(half, { name: 'Other half', description: 'As it was' });
      await showInPicker(half, [amount]);
      await edit({ [link]: [{ id: recordIds[1] }] });
      const state = async () => [await definitions(), await column('Title')];
      const before = await state();
      await deleteFields([link, half]);

      // The first half brings the second with it, without the settings of its own.
      failNextValues();
      expect(await undo()).toBe('values not written');
      const [created] = await settingsOf(half);
      expect(created).toMatchObject({ name: 'Other half', description: 'As it was' });
      expect(created!.options).not.toHaveProperty('visibleFieldIds');

      expect(await undo()).toBe('done');
      expect(await state()).toEqual(before);
      expect(await trashRows()).toEqual([]);
    });

    it('fills a link restored by hand that was created again with its other half, empty', async () => {
      const link = await createLink({}, 'c');
      const half = await otherHalfOf(link);
      const related = async () => (await content()).cells[await columnOf(half)];
      await edit({ [half]: [{ id: recordIds[1] }] });
      const before = await related();
      await deleteFields([half]);
      await restoreFromTrash();
      expect(await related()).toEqual(before);
      // The other half goes and comes with the link.
      expect(await undo('c')).toBe('done');
      expect(await redo('c')).toBe('done');
      expect(await related()).toBeNull();

      expect(await undo()).toBe('done');
      expect(await related()).toEqual(before);
      expect(await trashRows()).toEqual([]);
    });

    it('fills a link restored by hand again that went when its other half was converted', async () => {
      const link = await createLink();
      const half = await otherHalfOf(link);
      await edit({ [half]: [{ id: recordIds[1] }] });
      const before = (await content()).cells[await columnOf(half)];
      await deleteFields([half]);
      await restoreFromTrash();
      await updateField(link, { type: 'singleLineText' }, 'b');
      expect((await definitions()).map(({ id }) => id)).not.toContain(half);
      // Its other half comes back with it, once the text is gone that has the id.
      await deleteFields([link], 'b');

      // The attempt creates it, which then is there without its cells.
      failNextValues();
      expect(await undo()).toBe('values not written');
      expect((await content()).cells[await columnOf(half)]).toBeNull();
      expect(await undo()).toBe('done');
      expect((await content()).cells[await columnOf(half)]).toEqual(before);
      expect((await kindOf(link))?.type).toBe('link');
    });

    it.each<[string, { type: string; options?: object }]>([
      ['a text', { type: 'singleLineText' }],
      ['a one-way link', { type: 'link', options: { isOneWay: true } }],
    ])(
      'brings back nothing while the other half of a link restored by hand is %s',
      async (_what, change) => {
        const link = await createLink();
        const half = await otherHalfOf(link);
        const extra = await createField({ type: 'number', name: 'Extra' });
        await edit({ [half]: [{ id: recordIds[1] }], [extra]: 5 });
        await deleteFields([extra, half]);
        await restoreFromTrash();
        await edit({ [half]: null }, 'b');
        const state = async () => [await definitions(), (await content()).cells];
        const last = await state();
        await deleteFields([extra], 'c');
        const { options } = (await definitions()).find(({ id }) => id === link)!;
        await updateField(
          link,
          change.options
            ? { ...change, options: { ...(options as object), ...change.options } }
            : change,
          'b'
        );
        const changed = await state();
        expect((await definitions()).map(({ id }) => id)).not.toContain(half);

        expect(await undo()).toBe('Field changed after this undo/redo entry was recorded');
        expect(await state()).toEqual(changed);
        if (change.options) return;

        // The cells the link was left with, not the ones it had at the delete.
        expect(await undo('b')).toBe('done');
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await state()).toEqual(last);
      }
    );

    it.each<[string, () => { mockRestore: () => unknown } | undefined]>([
      ['at the next field', () => void failNextValues(1)],
      [
        'before it removed the row',
        () =>
          vi
            .spyOn(trash, 'deleteFieldTrash')
            .mockResolvedValue(err(domainError.unexpected({ message: 'row not removed' }))),
      ],
    ])(
      'brings a link back once more that went with its other half after the undo failed %s',
      async (_where, fail) => {
        const link = await createLink();
        const half = await otherHalfOf(link);
        const extra = await createField({ type: 'number', name: 'Extra' });
        await edit({ [half]: [{ id: recordIds[1] }], [extra]: 5 });
        const state = async () => (await content()).cells;
        const before = await state();
        await deleteFields([half, extra]);

        const failing = fail();
        expect(await undo().finally(() => failing?.mockRestore())).toMatch(/^(values|row) not/);
        expect((await state())[await columnOf(half)]).toEqual(before[await columnOf(half)]);
        await updateField(link, { type: 'singleLineText' }, 'b');
        await deleteFields([link], 'b');

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await state()).toEqual(before);
      }
    );

    /** Has the picker of a link show these fields only. */
    const showInPicker = async (linkId: string, visibleFieldIds: string[]) => {
      const options = (await definitions()).find((field) => field.id === linkId)!.options as Record<
        string,
        unknown
      >;
      await done(
        UpdateFieldCommand.create({
          tableId,
          fieldId: linkId,
          field: { type: 'link', options: { ...options, visibleFieldIds } },
        })._unsafeUnwrap()
      );
    };
    const createRollup = (linkFieldId: string, id?: string) =>
      createField(
        {
          type: 'rollup',
          name: 'Total',
          options: { expression: 'sum({values})' },
          config: { linkFieldId, foreignTableId: tableId, lookupFieldId: amount },
        },
        id
      );
    /** The sum of the amounts, of the records with a value in a field. */
    const createSumWhere = (fieldId: string) =>
      createField({
        type: 'conditionalRollup',
        name: 'Sum',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId: tableId,
          lookupFieldId: amount,
          condition: {
            filter: { conjunction: 'and', filterSet: [{ fieldId, operator: 'isNotEmpty' }] },
          },
        },
      });
    const createOtherTable = async () => {
      const { table } = await done<CreateTableResult>(
        CreateTableCommand.create({
          baseId: runtime.baseId.toString(),
          name: 'Other table',
          fields: [
            { type: 'singleLineText', name: 'Name', isPrimary: true },
            { type: 'number', name: 'Size' },
          ],
          views: [{ type: 'grid' }],
        })._unsafeUnwrap()
      );
      const [name, size] = table.getFields().map((field) => field.id().toString());
      return { id: table.id().toString(), name: name!, size: size! };
    };

    it('T16527 keeps the position and settings of the reciprocal column used by a rollup', async () => {
      const link = await createLink();
      const half = await otherHalfOf(link);
      const total = await createRollup(half);
      await showColumn(half, { order: 0.5, width: 320, hidden: true });
      const before = await columnsOf(half);
      await deleteFields([link, total]);
      await restoreFromTrash();
      expect(await columnsOf(half)).toEqual(before);
    });
    // Each creates its fields and returns those to delete, in that order.
    const fieldsThatNameEachOther: Array<[string, () => Promise<string[]>]> = [
      [
        'a link whose picker shows its own other half',
        async () => {
          const link = await createLink();
          await showInPicker(link, [title, await otherHalfOf(link)]);
          return [link];
        },
      ],
      [
        'a link to another table whose picker shows its own other half',
        async () => {
          const other = await createOtherTable();
          const link = await createLink({ foreignTableId: other.id, lookupFieldId: other.name });
          await showInPicker(link, [other.name, await otherHalfOf(link)]);
          return [link];
        },
      ],
      [
        'a link before a field its picker shows',
        async () => {
          const extra = await createField({ type: 'number', name: 'Extra' });
          const link = await createLink({ isOneWay: true, visibleFieldIds: [title, extra] });
          return [link, extra];
        },
      ],
      [
        'a link whose picker shows a rollup through it',
        async () => {
          const total = newFieldId();
          const link = await createLink({ isOneWay: true, visibleFieldIds: [title, total] });
          await createRollup(link, total);
          return [link, total];
        },
      ],
      [
        'a sum where a link has a value, a field the picker of that link shows and the link',
        async () => {
          const extra = await createField({ type: 'number', name: 'Extra' });
          const link = await createLink({ isOneWay: true, visibleFieldIds: [title, extra] });
          return [await createSumWhere(link), extra, link];
        },
      ],
      [
        'a link before the field it shows its records by',
        async () => {
          const label = await createField({ type: 'singleLineText', name: 'Label' });
          return [await createLink({ isOneWay: true, lookupFieldId: label }), label];
        },
      ],
      [
        'a rollup before the field of its own table it sums',
        async () => [await createRollup(await linkToSelf()), amount],
      ],
      [
        'a rollup through the other half of a link before that link',
        async () => {
          const link = await createLink();
          return [await createRollup(await otherHalfOf(link)), link];
        },
      ],
      [
        'a formula over the other half of a link before that link',
        async () => {
          const link = await createLink();
          const half = await otherHalfOf(link);
          const formula = { type: 'formula', options: { expression: `{${half}} & "!"` } };
          return [await createField({ name: 'Formula', ...formula }), link];
        },
      ],
      [
        'a sum where a rollup through the other half of a link has a value, the link and the rollup',
        async () => {
          const link = await createLink();
          const total = await createRollup(await otherHalfOf(link));
          return [await createSumWhere(total), link, total];
        },
      ],
    ];

    it.each(
      valueStores.flatMap(([store, writes]) =>
        fieldsThatNameEachOther.map(([what, create]) => [what, store, writes, create] as const)
      )
    )('brings back %s (values %s)', async (_what, _store, writes, create) => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
      await edit({ [amount]: 7 });
      const fieldIds = await create();
      const all = await definitions();
      const links = all.filter(
        ({ id, type }) => fieldIds.includes(id as string) && type === 'link'
      );
      for (const { id, options } of links) {
        const { foreignTableId } = options as { foreignTableId: string };
        if (foreignTableId === tableId) await edit({ [id as string]: [{ id: recordIds[0] }] });
      }
      await runtime.processOutbox();
      const state = async () => ({
        definitions: await definitions(),
        cells: (await content()).cells,
      });
      const before = await state();

      const ways = [
        async () => expect(await undo()).toBe('done'),
        async () => {
          expect(await redo()).toBe('done');
          expect(await undo()).toBe('done');
        },
        async () => {
          await deleteFields(fieldIds);
          await restoreFromTrash();
        },
        // The delete that another window restored by hand.
        async () => expect(await undo()).toBe('done'),
      ];
      await deleteFields(fieldIds);
      for (const bringBack of ways) {
        await bringBack();
        await runtime.processOutbox();
        expect(await state()).toEqual(before);
      }
    });

    it.each(valueStores)(
      'brings back a link whose picker shows a field deleted since, and the link can be renamed (values %s)',
      async (_store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createOtherTable();
        const link = await createLink({
          foreignTableId: other.id,
          lookupFieldId: other.name,
          visibleFieldIds: [other.name, other.size],
          isOneWay: true,
        });
        const before = await definitions();
        await deleteFields([link]);
        await done(
          DeleteFieldCommand.create({
            baseId: runtime.baseId.toString(),
            tableId: other.id,
            fieldId: other.size,
          })._unsafeUnwrap(),
          'b'
        );

        expect(await undo()).toBe('done');
        expect(await definitions()).toEqual(before);
        await rename(link);
        await deleteFields([link]);
        await restoreFromTrash();
        expect(await definitions()).toEqual(
          before.map((field) => (field.id === link ? { ...field, name: 'Renamed' } : field))
        );
      }
    );

    /** What a window does to Amount, and undoes after another one changed the view. */
    const amountChanges: Record<string, () => Promise<unknown>> = {
      delete: () => deleteFields([amount]),
      conversion: () => updateField(amount, { type: 'singleLineText' }),
      rename: () => rename(amount),
    };

    /** How many records the view lists, or why it cannot be read. */
    const listed = async (inView = viewId) => {
      const result = await runtime.container
        .resolve<IQueryBus>(v2CoreTokens.queryBus)
        .execute<ListTableRecordsQuery, ListTableRecordsResult>(
          contextOf('reader'),
          ListTableRecordsQuery.create({ tableId, viewId: inView })._unsafeUnwrap()
        );
      return result.match(
        ({ records }) => records.length,
        (error) => error.message
      );
    };

    it.each(
      valueStores.flatMap(([store, writes]) =>
        (['delete', 'rename'] as const).map((change) => [change, store, writes] as const)
      )
    )(
      'undoes a %s with the view as it is when another window deleted fields it names (values %s)',
      async (change, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const text = await createField({ type: 'singleLineText', name: 'Text' });
        const other = await createField({ type: 'number', name: 'Other' });
        await sortView(
          { fieldId: text, order: 'asc', collation: 'zh-pinyin' },
          { fieldId: title, order: 'desc' }
        );
        await groupView(other, 'setup');
        const filterSet = [
          { fieldId: text, operator: 'isEmpty', value: null },
          { fieldId: title, operator: 'isNot', value: 'none' },
        ];
        await filterView(filterSet);

        if (change === 'delete') await deleteFields([amount]);
        else await rename(amount);
        const whole = await viewQuery();
        await deleteFields([text, other], 'b');
        const left = await viewQuery();
        expect(left).toMatchObject({
          filter: { filterSet: [filterSet[1]] },
          sort: { sortObjs: [{ fieldId: title, order: 'desc' }] },
          group: null,
        });

        expect(await undo()).toBe('done');
        expect(await viewQuery()).toEqual(left);
        expect(await listed()).toBe(3);
        await groupView(title, 'c');
        expect(await undo('c')).toBe('done');

        expect(await undo('b')).toBe('done');
        expect(await viewQuery()).toEqual(whole);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        [false, true].map((interrupted) => [store, interrupted, writes] as const)
      )
    )(
      'undoes a delete that lists the text a view sorts by in pinyin after another field (values %s, interrupted: %s)',
      async (_store, interrupted, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const text = await createField({ type: 'singleLineText', name: 'Text' });
        await edit({ [amount]: 7, [text]: 'text' });
        await sortView({ fieldId: text, order: 'asc', collation: 'zh-pinyin' });
        const whole = await viewQuery();
        const state = await content();

        await deleteFields([amount, text]);
        if (interrupted) {
          failNextValues();
          expect(await undo()).toBe('values not written');
          expect(await listed()).toBe(3);
        }
        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
        expect(await viewQuery()).toEqual(whole);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        Object.keys(amountChanges).map((change) => [change, store, writes] as const)
      )
    )(
      'undoes a %s after another window made the text a view filters and sorts by in pinyin a number (values %s)',
      async (change, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const text = await createField({ type: 'singleLineText', name: 'Text' });
        for (const [index, value] of ['5', '13', '24'].entries()) {
          await editRecord(recordIds[index]!, { [text]: value }, 'setup');
        }
        await edit({ [amount]: 7 });
        await sortView({ fieldId: text, order: 'desc', collation: 'zh-pinyin' });
        await filterView([
          { fieldId: text, operator: 'isNot', value: 'old' },
          { fieldId: text, operator: 'doesNotContain', value: 'x' },
        ]);

        await amountChanges[change]!();
        await updateField(text, { type: 'number' }, 'b');
        const left = await viewQuery();
        expect(left).toMatchObject({
          filter: null,
          sort: { sortObjs: [{ fieldId: text, order: 'desc' }] },
        });

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([7, null, null]);
        expect(await viewQuery()).toEqual(left);
        expect(await listed()).toBe(3);
        await filterView([{ fieldId: text, operator: 'isGreater', value: 10 }], 'c');
        expect(await listed()).toBe(2);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        ['delete', 'conversion'].map((change) => [change, store, writes] as const)
      )
    )(
      'undoes a %s with the filter, sort and group another window set since (values %s)',
      async (change, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const ofAmount = { fieldId: amount, operator: 'isNot', value: 1 };
        await sortView({ fieldId: title, order: 'asc' }, { fieldId: amount, order: 'asc' });
        await groupView(amount, 'setup');
        await filterView([{ fieldId: title, operator: 'isNot', value: 'none' }, ofAmount]);

        await amountChanges[change]!();
        const others = { fieldId: title, operator: 'isNot', value: 'other' };
        await filterView([others], 'b');
        await done(
          UpdateViewSortCommand.create({
            tableId,
            viewId,
            sort: { sortObjs: [{ fieldId: title, order: 'desc' }] },
          })._unsafeUnwrap(),
          'b'
        );
        await groupView(title, 'b');

        expect(await undo()).toBe('done');
        expect(await viewQuery()).toMatchObject({
          filter: { conjunction: 'and', filterSet: [others, ofAmount] },
          sort: {
            sortObjs: [
              { fieldId: title, order: 'desc' },
              { fieldId: amount, order: 'asc' },
            ],
          },
          group: [
            { fieldId: title, order: 'asc' },
            { fieldId: amount, order: 'asc' },
          ],
        });
        expect(await listed()).toBe(3);
      }
    );

    it.each([
      ['a', 'b'],
      ['b', 'a'],
    ])(
      'puts back what two windows took out of a view, each with a field of its own (undone by %s, then %s)',
      async (...windowIds) => {
        const text = await createField({ type: 'singleLineText', name: 'Text' });
        await sortView({ fieldId: amount, order: 'desc' }, { fieldId: text, order: 'asc' });
        await groupView(text, 'setup');
        await filterView(
          [amount, title, text].map((fieldId) => ({ fieldId, operator: 'isEmpty', value: null })),
          'setup',
          'or'
        );
        const whole = await viewQuery();
        await deleteFields([amount], 'a');
        await deleteFields([text], 'b');

        for (const windowId of windowIds) expect(await undo(windowId)).toBe('done');
        expect(await viewQuery()).toMatchObject(whole);
        expect(await listed()).toBe(3);
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        ['delete', 'conversion'].map((change) => [change, store, writes] as const)
      )
    )(
      'undoes a %s of a field that a view sorts by between two orders of another one (values %s)',
      async (change, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        await sortView(
          { fieldId: title, order: 'asc' },
          { fieldId: amount, order: 'asc' },
          { fieldId: title, order: 'desc' }
        );
        const whole = await viewQuery();
        await amountChanges[change]!();

        expect(await undo()).toBe('done');
        expect(await viewQuery()).toEqual(whole);
      }
    );

    /** Two fields that show Text as it is: their definition does not say of what type it is. */
    const showing = {
      formula: (text: string) => ({ type: 'formula', options: { expression: `{${text}}` } }),
      lookup: (text: string) => ({
        type: 'conditionalLookup',
        options: {
          foreignTableId: tableId,
          lookupFieldId: text,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: title, operator: 'isNotEmpty', value: null }],
            },
          },
        },
      }),
    };

    /** Runs a change that is recorded as before the entries said what type the fields had. */
    const withoutTypes = async (change: () => Promise<unknown>) => {
      const { captureMany } = FieldUndoRedoSnapshotService.prototype;
      const capturing = vi
        .spyOn(FieldUndoRedoSnapshotService.prototype, 'captureMany')
        .mockImplementation(async function (this: FieldUndoRedoSnapshotService, ...args) {
          return (await captureMany.apply(this, args)).map((snapshots) =>
            snapshots.map(({ conditionKinds: _types, ...snapshot }) => snapshot)
          );
        });
      await change().finally(() => capturing.mockRestore());
    };

    it.each(
      [
        ...valueStores.map((store) => [...store, 'now'] as const),
        ['in the undo entry', 'false', 'before it kept the types'] as const,
      ].flatMap(([store, writes, recorded]) =>
        (['formula', 'lookup'] as const).flatMap((kind) =>
          ['delete', 'rename'].map((change) => [change, kind, store, recorded, writes] as const)
        )
      )
    )(
      'undoes a %s of a %s of a text another window made a number, without its text conditions (values %s, recorded %s)',
      async (change, kind, _store, recorded, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const text = await createField({ type: 'singleLineText', name: 'Text' });
        for (const [index, value] of ['5', '13', '24'].entries()) {
          await editRecord(recordIds[index]!, { [text]: value }, 'setup');
        }
        const shown = await createField({ name: 'Shown', ...showing[kind](text) });
        await sortView({ fieldId: text, order: 'asc', collation: 'zh-pinyin' });
        await filterView([
          { fieldId: shown, operator: 'isNot', value: 'old' },
          { fieldId: shown, operator: 'doesNotContain', value: 'x' },
        ]);

        const act = () => (change === 'delete' ? deleteFields([shown]) : rename(shown));
        await (recorded === 'now' ? act() : withoutTypes(act));
        await updateField(text, { type: 'number' }, 'b');
        expect((await viewQuery()).filter).toBeNull();

        expect(await undo()).toBe('done');
        expect((await definitions()).find((field) => field.id === shown)?.name).toBe('Shown');
        expect(await viewQuery()).toMatchObject({
          filter: null,
          sort: { sortObjs: [{ fieldId: text, order: 'asc' }] },
        });
        expect(await listed()).toBe(3);
        await filterView([{ fieldId: text, operator: 'isGreater', value: 10 }], 'c');
        expect(await listed()).toBe(2);
      }
    );

    it.each([
      ...valueStores.map((store) => [...store, 'now'] as const),
      ['in the undo entry', 'false', 'before it kept the types'] as const,
    ])(
      'puts a condition with a number that is written as text back (values %s, writes %s, recorded %s)',
      async (_store, writes, recorded) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        for (const [index, value] of [999, 1000, 1001].entries()) {
          await editRecord(recordIds[index]!, { [amount]: value }, 'setup');
        }
        await filterView([
          { fieldId: amount, operator: 'isGreaterEqual', value: '1e3' },
          { fieldId: amount, operator: 'isNot', value: '1.001e3' },
        ]);
        const before = await viewQuery();
        expect(await listed()).toBe(1);

        const remove = () => deleteFields([amount]);
        await (recorded === 'now' ? remove() : withoutTypes(remove));
        expect((await viewQuery()).filter).toBeNull();
        expect(await undo()).toBe('done');
        expect(await viewQuery()).toEqual(before);
        expect(await listed()).toBe(1);
      }
    );

    /** A view of the records with 1 in Amount or in Other, or titled as given: a group in a filter. */
    const filterByGroup = async (...titles: string[]) => {
      const other = await createField({ type: 'number', name: 'Other' });
      await editRecord(recordIds[0]!, { [amount]: 1 }, 'setup');
      await editRecord(recordIds[1]!, { [other]: 1 }, 'setup');
      await editRecord(recordIds[2]!, { [title]: 'third' }, 'setup');
      const isOne = (fieldId: string) => ({ fieldId, operator: 'is', value: 1 });
      const ofGroup = {
        amount: isOne(amount),
        other: isOne(other),
        titles: titles.map((value) => ({ fieldId: title, operator: 'is', value })),
      };
      await filterView([
        { fieldId: title, operator: 'isNotEmpty', value: null },
        { conjunction: 'or', filterSet: [ofGroup.amount, ofGroup.other, ...ofGroup.titles] },
      ]);
      return { other, ofGroup };
    };

    /** The conditions of a view filter, in no order: a group put back does not keep it. */
    const conditionsIn = (query: Record<string, unknown>) =>
      [...JSON.stringify(query.filter).matchAll(/\{[^{}]*"fieldId"[^{}]*\}/g)]
        .map(([condition]) => condition)
        .sort();

    it.each(
      (['delete', 'conversion'] as const).flatMap((change) =>
        [[], ['third']].flatMap((titles) =>
          [
            ['a', 'b'],
            ['b', 'a'],
          ].map((windowIds) => [change, titles.length, windowIds.join(', then '), titles] as const)
        )
      )
    )(
      'puts the conditions a %s and a delete took out of one group back into it, with %s left (undone by %s)',
      async (change, left, order, titles) => {
        const { other } = await filterByGroup(...titles);
        const whole = await viewQuery();
        expect(await listed()).toBe(2 + left);
        await (change === 'delete'
          ? deleteFields([amount], 'a')
          : updateField(amount, { type: 'singleLineText' }, 'a'));
        await deleteFields([other], 'b');

        for (const windowId of order.split(', then ')) expect(await undo(windowId)).toBe('done');
        expect(await listed()).toBe(2 + left);
        expect((await viewQuery()).filter).toMatchObject({
          conjunction: 'and',
          filterSet: [{ fieldId: title }, { conjunction: 'or' }],
        });
        expect(conditionsIn(await viewQuery())).toEqual(conditionsIn(whole));
      }
    );

    it('puts a condition back into its group after another window took another one out of it', async () => {
      const { other, ofGroup } = await filterByGroup('third');
      await deleteFields([amount]);
      await updateField(other, { type: 'singleLineText' }, 'b');
      expect(await listed()).toBe(1);

      expect(await undo()).toBe('done');
      expect(await listed()).toBe(2);
      expect((await viewQuery()).filter).toMatchObject({
        filterSet: [{ fieldId: title }, { filterSet: [ofGroup.amount, ...ofGroup.titles] }],
      });
    });

    const isNotNone = () => ({ fieldId: title, operator: 'isNot', value: 'none' });
    const comparison = (operator: string, other: string) => ({
      fieldId: amount,
      operator,
      value: { type: 'field', fieldId: other },
    });
    /** Other with the given values, beside 1, 2 and 3 in Amount. */
    const createOther = async (type: string, values: unknown[]) => {
      const other = await createField({ type, name: 'Other' });
      for (const [index, value] of values.entries()) {
        await editRecord(recordIds[index]!, { [amount]: index + 1, [other]: value }, 'setup');
      }
      return other;
    };
    const showingField = (fieldId: string) =>
      createField({ type: 'formula', name: 'Shown', options: { expression: `{${fieldId}}` } });

    it.each(
      ['is', 'isNot', 'isGreater'].flatMap((operator) =>
        ['the field', 'a formula of it'].map((what) => [what, operator] as const)
      )
    )(
      'undoes a conversion to a number that another window compares with: %s, Amount %s',
      async (what, operator) => {
        const other = await createOther('singleLineText', ['old', '2', '1']);
        const compared = comparison(
          operator,
          what === 'the field' ? other : await showingField(other)
        );
        await updateField(other, { type: 'number' });
        await runtime.processOutbox();
        await filterView([isNotNone(), compared], 'b');
        const { viewId: added } = await done<CreateViewResult>(
          CreateViewCommand.create({
            tableId,
            view: {
              type: 'grid',
              name: 'Added',
              filter: { conjunction: 'and', items: [compared] },
            },
          })._unsafeUnwrap(),
          'b'
        );
        const views = [viewId, added.toString()];
        const matching = operator === 'isNot' ? 2 : 1;
        for (const view of views) expect(await listed(view)).toBe(matching);

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await column('Other')).toEqual(['old', '2', '1']);
        for (const view of views) expect(await listed(view)).toBe(3);
        expect((await viewQuery()).filter).toMatchObject({ filterSet: [isNotNone()] });
        expect((await viewQuery(views[1])).filter).toBeNull();
      }
    );

    it('keeps a comparison another window made with a field that is a number either way', async () => {
      const other = await createOther('number', [3, 2, 1]);
      await updateField(other, { type: 'rating' });
      await filterView([comparison('is', other)], 'b');
      const query = await viewQuery();

      expect(await undo()).toBe('done');
      expect(await fieldType(other)).toBe('number');
      expect(await viewQuery()).toEqual(query);
      expect(await listed()).toBe(1);
    });

    it.each(
      valueStores.flatMap(([store, writes]) =>
        Object.keys(amountChanges).map((change) => [change, store, writes] as const)
      )
    )(
      'undoes a %s without the comparison with a field another window made a text (values %s)',
      async (change, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const other = await createOther('number', [3, 2, 1]);
        await filterView([isNotNone(), comparison('is', other)]);
        expect(await listed()).toBe(1);

        await amountChanges[change]!();
        await updateField(other, { type: 'singleLineText' }, 'b');
        await editRecord(recordIds[0]!, { [other]: 'old' }, 'b');

        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([1, 2, 3]);
        expect((await viewQuery()).filter).toMatchObject({ filterSet: [isNotNone()] });
        expect(await listed()).toBe(3);
      }
    );

    it.each(
      ['lookup', 'conditionalLookup'].flatMap((type) =>
        valueStores.flatMap(([store, writes]) =>
          ['delete', 'date format'].map((change) => [change, type, store, writes] as const)
        )
      )
    )(
      'undoes a %s without comparing the dates of a %s with days, which cannot be read (values %s)',
      async (change, type, _store, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const dates = (time: string) => ({
          type: 'date',
          options: { formatting: { date: 'YYYY-MM-DD', time, timeZone: 'utc' } },
        });
        const source = await createField({ name: 'Source', ...dates('HH:mm') });
        const isDelete = change === 'delete';
        const other = await createField({ name: 'Other', ...dates(isDelete ? 'HH:mm' : 'None') });
        const link = await createLink({ isOneWay: true });
        for (const [index, id] of recordIds.entries()) {
          const day = `2026-01-0${index + 1}T08:00:00.000Z`;
          await editRecord(id, { [source]: day, [other]: day, [link]: [{ id }] }, 'setup');
        }
        const filter = {
          conjunction: 'and',
          filterSet: [{ fieldId: title, operator: 'isNotEmpty', value: null }],
        };
        const shown = await createField({
          type,
          name: 'Shown',
          options: {
            foreignTableId: tableId,
            lookupFieldId: source,
            ...(type === 'lookup' ? { linkFieldId: link } : { condition: { filter } }),
          },
        });
        await runtime.processOutbox();
        const second = {
          mode: 'exactDate',
          exactDate: '2026-01-02T00:00:00.000Z',
          timeZone: 'utc',
        };
        const kept = [
          { fieldId: shown, operator: 'is', value: second },
          // A single date can be compared by the day.
          { fieldId: source, operator: 'is', value: { type: 'field', fieldId: other } },
        ];
        const compared = {
          fieldId: shown,
          operator: 'isNot',
          value: { type: 'field', fieldId: other },
        };
        // The conditional lookup shows all dates in each record.
        const matching = type === 'lookup' ? 1 : 3;

        if (isDelete) {
          await filterView([compared, ...kept]);
          expect(await listed()).toBe(matching);
          await deleteFields([shown]);
          await updateField(other, dates('None'), 'b');
        } else {
          await updateField(other, dates('HH:mm'));
          await filterView([compared, ...kept], 'b');
          expect(await listed()).toBe(matching);
        }

        for (const round of ['undo', 'undo after a redo']) {
          expect(await undo(), round).toBe('done');
          await runtime.processOutbox();
          expect(await listed(), round).toBe(matching);
          expect((await viewQuery()).filter, round).toMatchObject({ filterSet: kept });
          if (round === 'undo') expect(await redo()).toBe('done');
        }
      }
    );

    it.each(
      valueStores.flatMap(([store, writes]) =>
        [
          ['with the same type', false],
          ['as a text', true],
        ].map(([how, converted]) => [how, store, writes, converted] as const)
      )
    )(
      'brings back the field a view compares with %s (values %s)',
      async (_how, _store, writes, converted) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const flag = await createField({ type: 'checkbox', name: 'Flag' });
        const other = await createField({ type: 'checkbox', name: 'Other' });
        await edit({ [flag]: true, [other]: true });
        const shown = await showingField(other);
        await runtime.processOutbox();
        const compared = {
          fieldId: flag,
          operator: 'is',
          value: { type: 'field', fieldId: shown },
        };
        await filterView([isNotNone(), compared]);
        const query = await viewQuery();
        expect(await listed()).toBe(1);

        // Without the field, the comparison is there and does not count.
        await deleteFields([shown]);
        expect(await viewQuery()).toEqual(query);
        expect(await listed()).toBe(3);
        if (converted) {
          await updateField(other, { type: 'singleLineText' }, 'b');
          await editRecord(recordIds[0]!, { [other]: 'old' }, 'b');
        }

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await listed()).toBe(converted ? 3 : 1);
        expect((await viewQuery()).filter).toMatchObject({
          filterSet: converted ? [isNotNone()] : [isNotNone(), compared],
        });
      }
    );

    it.each(['delete', 'rename'])(
      'undoes a %s recorded before it kept the types, with all conditions when those are the same',
      async (change) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
        const other = await createOther('singleLineText', ['old', '2', '1']);
        const shown = await showingField(other);
        await runtime.processOutbox();
        await filterView([
          isNotNone(),
          { fieldId: shown, operator: 'isNot', value: 'old' },
          { fieldId: shown, operator: 'doesNotContain', value: 'x' },
          { fieldId: shown, operator: 'isNot', value: { type: 'field', fieldId: title } },
        ]);
        const query = await viewQuery();
        expect(await listed()).toBe(2);

        await withoutTypes(() => (change === 'delete' ? deleteFields([shown]) : rename(shown)));
        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await viewQuery()).toEqual(query);
        expect(await listed()).toBe(2);
      }
    );

    it.each(['delete', 'rename'])(
      'undoes a %s without the statistic a formula has no more, which would fail those of the view',
      async (change) => {
        const other = await createOther('checkbox', [true, true, null]);
        const shown = await showingField(other);
        await setStatistic(amount, 'sum', 'setup');
        await setStatistic(shown, 'percentChecked', 'setup');
        expect(await statistics()).toHaveLength(2);

        await (change === 'delete' ? deleteFields([shown]) : rename(shown));
        await updateField(other, { type: 'singleLineText' }, 'b');
        // The column can have another one by now.
        if (change === 'rename') await setStatistic(shown, 'percentFilled', 'b');
        const left = await statistics();

        expect(await undo()).toBe('done');
        await runtime.processOutbox();
        expect(await statistics()).toEqual(left);
        expect(left).toEqual(
          expect.arrayContaining([
            [amount, 'sum'],
            ...(change === 'rename' ? [[shown, 'percentFilled']] : []),
          ])
        );
      }
    );

    it.each([
      ['a filter', () => filterView([isNotNone()])],
      ['no filter', async () => undefined],
    ])(
      'takes the statistic of a column away again with a redo of its conversion (%s in the view)',
      async (_what, setFilter) => {
        await setFilter();
        await setStatistic(amount, 'sum', 'setup');
        await updateField(amount, { type: 'singleLineText' });
        expect(await statistics()).toEqual([]);

        for (let round = 0; round < 2; round++) {
          expect(await undo()).toBe('done');
          expect(await statistics()).toEqual([[amount, 'sum']]);
          expect(await redo()).toBe('done');
          expect(await statistics()).toEqual([]);
        }
      }
    );

    it('brings back the conditions a change took off other fields with its own', async () => {
      const color = (id: string, name: string) => ({ id, name, color: 'blue' });
      const pick = await createField({
        type: 'singleSelect',
        name: 'Pick',
        options: { choices: [color('choA', 'a'), color('choB', 'b')] },
      });
      const link = await createLink();
      const otherHalf = await otherHalfOf(link);
      const named = [{ fieldId: title, operator: 'isNotEmpty', value: null }];
      const seen = await createField({
        type: 'conditionalLookup',
        name: 'Seen',
        options: {
          foreignTableId: tableId,
          lookupFieldId: pick,
          condition: { filter: { conjunction: 'and', filterSet: named } },
        },
      });
      const formula = await createField({
        type: 'formula',
        name: 'Formula',
        options: { expression: `{${amount}}` },
      });
      await filterView([
        { fieldId: seen, operator: 'hasNoneOf', value: ['a'] },
        { fieldId: formula, operator: 'isNot', value: 1 },
        { fieldId: otherHalf, operator: 'isEmpty', value: null },
      ]);
      const whole = await viewQuery();

      const changesTo: Array<[string, () => Promise<unknown>]> = [
        [seen, () => updateField(pick, { options: { choices: [color('choB', 'b')] } })],
        [formula, amountChanges.conversion!],
        [otherHalf, () => deleteFields([link])],
      ];
      for (const [fieldId, change] of changesTo) {
        await change();
        const changed = await viewQuery();
        expect(JSON.stringify(changed.filter)).not.toContain(fieldId);
        for (const round of ['undo', 'after a redo']) {
          expect([round, await undo()]).toEqual([round, 'done']);
          expect(await viewQuery()).toEqual(whole);
          expect(await listed()).toBe(3);
          if (round === 'undo') {
            expect(await redo()).toBe('done');
            expect(await viewQuery()).toEqual(changed);
          }
        }
      }
    });

    it.each([false, true])(
      'restores a field after the one a retried redo found it computed from (emptied before the retry: %s)',
      async (emptied) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [amount]: 7, [other]: 8 });
        for (const fieldId of [other, amount]) {
          await done(
            UpdateFieldCommand.create({
              tableId,
              fieldId,
              field: { name: `Renamed ${fieldId}` },
            })._unsafeUnwrap(),
            'b'
          );
        }
        await deleteFields([amount, other]);
        expect(await undo()).toBe('done');
        failNextProgress();
        expect(await redo()).toBe('progress lost');
        if (emptied) await emptyTrash();
        // Another window brings both back by undoing the renames, then makes Amount depend on
        // Other: Other has to come back first now.
        expect(await undo('b')).toBe('done');
        expect(await undo('b')).toBe('done');
        await done(
          UpdateFieldCommand.create({
            tableId,
            fieldId: amount,
            field: { type: 'formula', options: { expression: `{${other}} * 2` } },
          })._unsafeUnwrap(),
          'b'
        );

        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await fieldType(amount)).toBe('formula');
        expect(await fieldType(other)).toBe('number');
        // With the values the retry deleted it with: none, as the other window brought it back.
        expect(await column('Other')).toEqual([null, null, null]);
        expect(await trashRows()).toEqual([]);
      }
    );

    it('keeps nothing of such a redo while copies are not written, as before', async () => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
      await edit({ [amount]: 7 });
      await deleteFields([amount]);
      expect(await undo()).toBe('done');
      expect(await redo()).toBe('done');
      await emptyTrash();
      expect(await trashRows()).toEqual([]);
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 7]);
    });

    it.each([
      ['one field', false],
      ['several fields', true],
    ])(
      'finishes a redo of %s after the trash is emptied, when its undo carries the values',
      async (_what, bulk) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'false');
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [title]: 'edited', [amount]: 7, [other]: 8 });
        const state = await content();
        await deleteFields(bulk ? [amount, other] : [amount]);
        expect(await undo()).toBe('done');
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
        failNextProgress();
        expect(await redo()).toBe('progress lost');

        await emptyTrash();
        expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 0 }]);
        expect(await redo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
        expect(await trashRows()).toEqual([]);
      }
    );

    it.each([
      ['one field', false],
      ['several fields', true],
    ])(
      'finishes a redo of %s whose progress was not recorded after the trash is emptied',
      async (_what, bulk) => {
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [title]: 'edited', [amount]: 7, [other]: 8 });
        const state = await content();
        await deleteFields(bulk ? [amount, other] : [amount]);
        expect(await undo()).toBe('done');
        failNextProgress();
        expect(await redo()).toBe('progress lost');
        expect(await values()).toEqual(['edited', 'no field']);

        await emptyTrash();
        expect(await redo()).toBe('done');
        expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 1 }]);
        expect(await undo()).toBe('done');
        expect(await content()).toEqual(state);
      }
    );

    it.each([
      ['restored from the trash', 'restore'],
      ['brought back by another window after the trash was emptied', 'empty'],
      ['brought back by another window', 'none'],
    ] as const)(
      'deletes a field %s since such a redo like any other, into the trash',
      async (_how, trashStep) => {
        await edit({ [title]: 'edited', [amount]: 7 });
        await done(
          UpdateRecordCommand.create({
            tableId,
            recordId: recordIds[1],
            fieldKeyType: 'id',
            fields: { [amount]: 8 },
          })._unsafeUnwrap()
        );
        await deleteFields([amount]);
        expect(await undo()).toBe('done');
        failNextProgress();
        expect(await redo()).toBe('progress lost');
        const [entry] = await trashRows();
        if (trashStep === 'restore') await takeOutOfTrash(entry!.id);
        if (trashStep === 'empty') await emptyTrash();
        await createField({ type: 'number', name: 'Amount' }, amount, 'b');
        await edit({ [amount]: 9 }, 'b');

        expect(await redo()).toBe('done');
        expect(await values()).toEqual(['edited', 'no field']);
        // With the values of now, not those of the redo it had already run.
        expect(await trashRows()).toEqual([{ id: entry!.id, type: 'field', values: 1 }]);
        expect(await undo()).toBe('done');
        expect(await amounts()).toEqual([9, null, null]);
      }
    );

    it('holds the values as long as an undo entry written long after the trash row', async () => {
      await edit({ [amount]: 7 });
      await deleteFields([amount]);
      // The trash row is written before the column is copied and dropped, the undo entry
      // after: this delete took longer than the clocks may differ, and is undone at the end.
      await age(hold + 120);
      await emptyTrash();
      await sweepTrash();
      expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 1 }]);
      expect(await undo()).toBe('done');
      expect(await values()).toEqual(['first', 7]);
    });

    it('deletes an emptied entry at once when its delete is too old for any undo', async () => {
      await edit({ [amount]: 7 });
      await deleteFields([amount]);
      await age(hold + 86400);
      await emptyTrash();
      expect(await trashRows()).toEqual([]);
    });

    it('lets a restore delete the entry when no undo waits for its values', async () => {
      await edit({ [amount]: 5 });
      await deleteFields([amount]);
      // Written where the history never expires: no undo entry gives a time to wait for.
      await sql`update table_trash set snapshot = (snapshot::jsonb - 'undoHoldSeconds')::text
        where table_id = ${tableId}`.execute(db);
      const context = contextOf('a');
      const [entry] = await trashRows();
      const read = (await trash.getFieldTrash(context, tableId, entry!.id))._unsafeUnwrap();

      const unheld = new V2FieldTrashRepository(db as never, metaDb as never);
      await unheld.deleteFieldTrashIfCurrent(context, read, []);
      expect(await trashRows()).toEqual([]);
    });

    // The undo store fixed the life of the entry when it was written.
    it.each([
      ['emptied from', 'shortened', 3600],
      ['restored from', 'shortened', 3600],
      // Nothing new is held under a history that never expires; what was held stays so.
      ['emptied from', 'switched off', 0],
      ['restored from', 'switched off', 0],
    ] as const)(
      'holds the values by the time configured at the delete once %s the trash, the expiry %s since',
      async (how, _since, expiry) => {
        const holdNow = fieldTrashUndoHoldSeconds(expiry);
        await edit({ [title]: 'edited', [amount]: 7 });
        await deleteFields([amount]);
        const [entry] = await trashRows();
        if (how === 'emptied from') await emptyTrash(holdNow);
        else {
          const context = contextOf('a');
          const read = (await trash.getFieldTrash(context, tableId, entry!.id))._unsafeUnwrap();
          const held = vi.fn();
          await new V2FieldTrashRepository(
            db as never,
            metaDb as never,
            holdNow,
            held
          ).deleteFieldTrashIfCurrent(context, read, []);
          expect(held.mock.calls).toEqual([[tableId, hold]]);
        }

        await age(2 * fieldTrashUndoHoldSeconds(3600));
        await sweepTrash(holdNow);
        expect(await trashRows()).toMatchObject([{ type: FIELD_TRASH_UNDO_TYPE, values: 1 }]);
        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['edited', 7]);
      }
    );

    it('drops the values of an emptied delete once no undo of it can be left', async () => {
      await edit({ [title]: 'before', [amount]: 5 });
      await deleteFields([amount]);
      await age(hold - 600);
      await emptyTrash();
      await age(hold - 600);
      await sweepTrash();
      expect(await trashRows()).toHaveLength(1);

      await age(600);
      await sweepTrash();
      expect(await trashRows()).toEqual([]);
      const { rows } =
        await sql`select 1 from field_trash_record where table_id = ${tableId}`.execute(db);
      expect(rows).toEqual([]);
      expect(await undo()).toBe(lost);
      expect(await undo()).toBe('empty');
    });

    it('drops them with the next field delete of the table as well', async () => {
      const other = await createField({ type: 'number', name: 'Other' });
      await edit({ [amount]: 5 });
      await deleteFields([amount]);
      await emptyTrash();
      await deleteFields([other]);
      expect((await trashRows()).map((row) => row.type).sort()).toEqual([
        'field',
        FIELD_TRASH_UNDO_TYPE,
      ]);
      await undo();

      await age(hold);
      await deleteFields([other]);
      expect((await trashRows()).map((row) => row.type)).toEqual(['field']);
    });

    it('knows no time to hold values for under a history that never expires', () => {
      expect([86400, 0, -1, Number.NaN].map(fieldTrashUndoHoldSeconds)).toEqual([86700, 0, 0, 0]);
    });

    it.each([
      ['one field', false],
      ['several fields', true],
    ])(
      'undoes a delete of %s and the changes before it after the trash is emptied, when the history never expires',
      async (_what, bulk) => {
        configureHold(0);
        const other = await createField({ type: 'number', name: 'Other' });
        await edit({ [title]: 'edited' });
        await edit({ [amount]: 7, [other]: 8 });
        await deleteFields(bulk ? [amount, other] : [amount]);
        await emptyTrash(0);
        expect(await trashRows()).toEqual([]);

        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['edited', 7]);
        expect((await column('Other'))[0]).toBe(8);
        expect(await undo()).toBe('done');
        expect(await undo()).toBe('done');
        expect(await values()).toEqual(['first', null]);
      }
    );

    // A redo writes the row under the same id again, after a restore took the first one out.
    it.each([
      ['in the trash', 'true', 1],
      ['in the undo entry', 'false', 1],
      ['in the undo entry, and is redone without copies', 'false', 0],
    ])(
      'leaves an entry a redo wrote while the trash was emptied (values %s)',
      async (_store, writes, copied) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        await edit({ [amount]: 7 });
        await deleteFields([amount]);
        expect(await undo()).toBe('done');
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', copied ? 'true' : 'false');
        failNextProgress();
        expect(await redo()).toBe('progress lost');

        await emptyTrash(hold, async () => {
          await restoreFromTrash();
          expect(await values()).toEqual(['first', 7]);
          await edit({ [amount]: 9 }, 'b');
          expect(await redo()).toBe('done');
        });

        expect(await trashRows()).toMatchObject([{ type: 'field', values: copied }]);
        await restoreFromTrash();
        expect(await values()).toEqual(['first', 9]);
      }
    );

    describe('of the column a grid is frozen at', () => {
      const freezeAt = (fieldId: string, windowId = 'b') =>
        done(
          UpdateViewOptionsCommand.create({
            tableId,
            viewId,
            options: { frozenFieldId: fieldId },
          })._unsafeUnwrap(),
          windowId
        );
      const frozenAt = async () => {
        const { rows } = await sql<{ options: string }>`
          select options from view where id = ${viewId}
        `.execute(metaDb);
        return (JSON.parse(rows[0]!.options) as { frozenFieldId?: string }).frozenFieldId;
      };

      it.each(
        valueStores.flatMap(([store, writes]) =>
          (['alone', 'with another one'] as const).map((how) => [how, store, writes] as const)
        )
      )(
        'freezes it there again, unless a redo found it frozen elsewhere (deleted %s, values %s)',
        async (how, _store, writes) => {
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          const other = await createField({ type: 'number', name: 'Other' });
          await freezeAt(amount);
          await deleteFields(how === 'alone' ? [amount] : [amount, other]);
          for (const round of ['first', 'second']) {
            expect([round, await frozenAt()]).toEqual([round, title]);
            expect(await undo()).toBe('done');
            expect([round, await frozenAt()]).toEqual([round, amount]);
            if (round === 'first') expect(await redo()).toBe('done');
          }

          await freezeAt(title);
          expect(await redo()).toBe('done');
          expect(await undo()).toBe('done');
          expect(await frozenAt()).toBe(title);
        }
      );

      it('leaves it where another window froze it since the delete', async () => {
        const other = await createField({ type: 'number', name: 'Other' });
        await freezeAt(amount);
        await deleteFields([amount]);
        await freezeAt(other);

        expect(await undo()).toBe('done');
        expect(await frozenAt()).toBe(other);
      });

      it('freezes it there when another window restored the field by hand, which does not', async () => {
        await freezeAt(amount);
        await deleteFields([amount]);
        await restoreFromTrash();
        expect(await frozenAt()).toBe(title);

        expect(await undo()).toBe('done');
        expect(await frozenAt()).toBe(amount);
      });

      it.each(
        [
          ['a', 'b'],
          ['b', 'a'],
        ].flatMap(([first, second]) =>
          [true, false].map((frozenAtFirst) => [first!, second!, frozenAtFirst] as const)
        )
      )(
        'freezes it there after it went into the trash once more (undone by %s, then %s, frozen before the first delete: %s)',
        async (first, second, frozenAtFirst) => {
          await freezeAt(frozenAtFirst ? amount : title);
          await deleteFields([amount]);
          await restoreFromTrash();
          await freezeAt(amount);
          await deleteFields([amount], 'b');
          expect(await frozenAt()).toBe(title);

          expect(await undo(first)).toBe('done');
          expect(await undo(second)).toBe('done');
          expect(await frozenAt()).toBe(amount);
        }
      );
    });

    describe('of fields that another base reads', () => {
      /** The titles of the records with these numbers. */
      const titlesWhere = (...numbers: Array<readonly [fieldId: string, value: number]>) => ({
        type: 'conditionalLookup',
        options: {
          baseId: runtime.baseId.toString(),
          foreignTableId: tableId,
          lookupFieldId: title,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: numbers.map(([fieldId, value]) => ({ fieldId, operator: 'is', value })),
            },
          },
        },
      });

      /** A table with one record in a base of its own, and what reads it. */
      const createReaders = async () => {
        const baseId = BaseId.generate()._unsafeUnwrap().toString();
        await sql`
          insert into base (id, space_id, name, "order", created_by)
          select ${baseId}, space_id, 'Reader base', 2, created_by from base
          where id = ${runtime.baseId.toString()}
        `.execute(metaDb);
        const { table } = await done<CreateTableResult>(
          CreateTableCommand.create({
            baseId,
            name: 'Readers',
            fields: [{ type: 'singleLineText', name: 'Label', isPrimary: true }],
            views: [{ type: 'grid' }],
          })._unsafeUnwrap(),
          'reader'
        );
        const readerId = table.id().toString();
        await done(
          CreateRecordCommand.create({ tableId: readerId, fields: {} })._unsafeUnwrap(),
          'reader'
        );
        const { rows } = await sql<{ name: string }>`
          select db_table_name as name from table_meta where id = ${readerId}
        `.execute(metaDb);
        return {
          create: async (name: string, field: ReturnType<typeof titlesWhere>) => {
            const id = newFieldId();
            await done(
              CreateFieldCommand.create({
                baseId,
                tableId: readerId,
                field: { id, name, ...field },
              })._unsafeUnwrap(),
              'reader'
            );
            return id;
          },
          update: (fieldId: string, field: ReturnType<typeof titlesWhere>) =>
            done(
              UpdateFieldCommand.create({ tableId: readerId, fieldId, field })._unsafeUnwrap(),
              'reader'
            ),
          titles: async (name: string) => {
            await runtime.processOutbox();
            const cells = await sql<{ value: string[] | null }>`
              select ${sql.ref(name)} as value from ${sql.table(rows[0]!.name)}
            `.execute(db);
            return [...(cells.rows[0]!.value ?? [])].sort();
          },
        };
      };

      const readersOf = async (...fieldIds: string[]) =>
        (
          await sql<{ id: string }>`
            select distinct to_field_id as id from reference
            where from_field_id in (${sql.join(fieldIds)}) order by id
          `.execute(metaDb)
        ).rows.map(({ id }) => id);

      it.each(
        valueStores.flatMap(([store, writes]) =>
          [false, true].map((several) => [store, several, writes] as const)
        )
      )(
        'keeps those readers up to date after each undo (values %s, several fields: %s)',
        async (_store, several, writes) => {
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          const targets = several
            ? [await createField({ type: 'number', name: 'Other' }), amount]
            : [amount];
          for (const id of recordIds.slice(0, 2)) await editRecord(id, { [amount]: 7 });
          const readers = await createReaders();
          const sevens = await readers.create('Sevens', titlesWhere([amount, 7]));
          const changed = await readers.create('Changed', titlesWhere([amount, 7]));
          expect(await readers.titles('Sevens')).toEqual(['first', 'second']);

          await deleteFields(targets);
          expect(await readersOf(amount)).toEqual([]);
          // What the other base changed since stays as it is.
          const size = await createField({ type: 'number', name: 'Size' }, undefined, 'b');
          await readers.update(changed, titlesWhere([size, 1]));
          expect(await undo()).toBe('done');
          expect(await readersOf(amount)).toEqual([sevens]);
          await edit({ [amount]: 8 }, 'b');
          expect(await readers.titles('Sevens')).toEqual(['second']);

          expect(await redo()).toBe('done');
          expect(await undo()).toBe('done');
          expect(await readersOf(amount)).toEqual([sevens]);
          // The redo finds this one.
          const eights = await readers.create('Eights', titlesWhere([amount, 8]));
          expect(await redo()).toBe('done');
          expect(await readersOf(amount)).toEqual([]);
          expect(await undo()).toBe('done');
          expect(await readersOf(amount)).toEqual([sevens, eights].sort());
          await edit({ [amount]: 7 }, 'b');
          expect(await readers.titles('Sevens')).toEqual(['first', 'second']);
          expect(await readers.titles('Eights')).toEqual([]);
        }
      );

      it.each(valueStores)(
        'connects one again once all it reads is back, two redos later (values %s)',
        async (_store, writes) => {
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          const other = await createField({ type: 'number', name: 'Other' }, undefined, 'b');
          for (const id of recordIds.slice(0, 2)) await editRecord(id, { [amount]: 7 }, 'c');
          await edit({ [other]: 1 }, 'c');
          const readers = await createReaders();
          const both = await readers.create('Both', titlesWhere([amount, 7], [other, 1]));
          const sevens = await readers.create('Sevens', titlesWhere([amount, 7]));
          expect(await readers.titles('Both')).toEqual(['first']);

          await deleteFields([other], 'b');
          await deleteFields([amount]);
          expect(await undo()).toBe('done');
          expect(await readersOf(amount, other)).toEqual([sevens]);
          // These find only the other reader.
          expect(await redo()).toBe('done');
          expect(await undo()).toBe('done');
          expect(await redo()).toBe('done');
          expect(await undo('b')).toBe('done');
          expect(await readersOf(amount, other)).toEqual([]);

          expect(await undo()).toBe('done');
          expect(await readersOf(amount, other)).toEqual([both, sevens].sort());
          await editRecord(recordIds[1]!, { [other]: 1 }, 'c');
          expect(await readers.titles('Both')).toEqual(['first', 'second']);
        }
      );
    });

    describe('of values a new edit could not write any more', () => {
      const ways = ['true', 'false'].flatMap((writes) =>
        (['undo', 'restore'] as const).map((how) => [how, writes] as const)
      );
      const bringBack = async (how: 'undo' | 'restore') => {
        if (how === 'undo') expect(await undo()).toBe('done');
        else await restoreFromTrash();
      };

      it.each(ways)('writes them back as they were by an %s (switch %s)', async (how, writes) => {
        vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
        const choices = [{ id: 'choOpen0000', name: 'open', color: 'red' }];
        const attachment = {
          id: 'actStored00000000001',
          name: 'a.png',
          token: 'token1',
          size: 1,
          path: 'table/token1',
          mimetype: 'image/png',
          lgThumbnailPath: 'table/token1_lg',
          smThumbnailPath: 'table/token1_sm',
        };
        // With what comes back of them where that is not the same.
        const stored: Array<[Record<string, unknown>, unknown[], unknown[]?]> = [
          [
            { type: 'singleSelect', name: 'Status', options: { choices } },
            // One reads like the id of a choice; the last one is an empty cell.
            ['gone', 'choOpen0000', ''],
            ['gone', 'choOpen0000', null],
          ],
          [
            { type: 'multipleSelect', name: 'Tags', options: { choices } },
            [['open', 'gone'], ['choOpen0000', 'open'], null],
          ],
          [
            {
              type: 'rating',
              name: 'Stars',
              options: { icon: 'star', color: 'yellowBright', max: 3 },
            },
            [3, 5, null],
          ],
          [{ type: 'singleLineText', name: 'Line' }, ['  padded ', 'two\nlines', null]],
          [{ type: 'longText', name: 'Text' }, ['  padded ', 'two\nlines\n', null]],
          [{ type: 'attachment', name: 'Files' }, [[attachment], null, null]],
        ];
        const ids: string[] = [];
        for (const [field, cells] of stored) {
          ids.push(await createField(field));
          for (const [index, cell] of cells.entries()) {
            const value = Array.isArray(cell) ? JSON.stringify(cell) : cell;
            await setCell(field.name as string, recordIds[index]!, value);
          }
        }
        await runtime.processOutbox();

        await deleteFields(ids);
        await bringBack(how);
        for (const [field, cells, back] of stored) {
          expect(await column(field.name as string), field.name as string).toEqual(back ?? cells);
        }
      });

      it.each(ways)(
        'leaves out only the links that are dead by an %s (switch %s)',
        async (how, writes) => {
          vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
          const linkField = (name: string, relationship: string) =>
            createField({
              type: 'link',
              name,
              options: {
                relationship,
                foreignTableId: tableId,
                lookupFieldId: title,
                isOneWay: true,
              },
            });
          const many = await linkField('Many', 'manyMany');
          const single = await linkField('Single', 'manyOne');
          const exclusive = await linkField('Exclusive', 'oneOne');
          const [first, second, third] = recordIds as [string, string, string];
          const dead = { id: `rec${'G'.repeat(16)}`, title: 'gone' };
          await editRecord(first, { [many]: [{ id: second }], [single]: { id: second } });
          await editRecord(second, { [many]: [{ id: third }], [exclusive]: { id: third } });
          await runtime.processOutbox();
          await setCell('Many', second, JSON.stringify([dead, { id: third, title: 'third' }]));
          await setCell('Many', third, JSON.stringify([dead]));
          await setCell('Single', third, JSON.stringify(dead));
          // Two records hold the one that only one can link to.
          await setCell('Exclusive', third, JSON.stringify({ id: third, title: 'third' }));

          await deleteFields([many, single, exclusive]);
          await bringBack(how);
          await runtime.processOutbox();
          const link = (id: string, name: string) => ({ id, title: name });
          expect(await column('Many')).toEqual([
            [link(second, 'second')],
            [link(third, 'third')],
            null,
          ]);
          expect(await column('Single')).toEqual([link(second, 'second'), null, null]);
          // Nothing tells which of the two is right; one keeps it, and the column is written.
          expect((await column('Exclusive')).filter(Boolean)).toEqual([link(third, 'third')]);
        }
      );

      describe('with a record whose id is one of an archive', () => {
        const archived = "rec-imported_o'brien";
        /** The last record gets that id. */
        const archiveLast = async () => {
          await setCell('__id', recordIds[2]!, archived);
          recordIds[2] = archived;
        };
        const dead = { id: `rec${'G'.repeat(16)}`, title: 'gone' };

        it.each(ways)(
          'writes back its values and the links to it by an %s (switch %s)',
          async (how, writes) => {
            vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', writes);
            const [first, second] = recordIds as [string, string];
            await editRecord(first, { [amount]: 1 });
            await editRecord(recordIds[2]!, { [amount]: 3 });
            await archiveLast();
            const many = await createField({
              type: 'link',
              name: 'Many',
              options: {
                relationship: 'manyMany',
                foreignTableId: tableId,
                lookupFieldId: title,
                isOneWay: true,
              },
            });
            await editRecord(first, { [many]: [{ id: archived }, { id: second }] });
            await runtime.processOutbox();
            const links = [
              { id: archived, title: 'third' },
              { id: second, title: 'second' },
            ];
            expect(await column('Many')).toEqual([links, null, null]);
            await setCell('Many', first, JSON.stringify([links[0], dead, links[1]]));

            await deleteFields([amount, many]);
            await bringBack(how);
            await runtime.processOutbox();
            expect(await amounts()).toEqual([1, null, 3]);
            expect(await column('Many')).toEqual([links, null, null]);
          }
        );

        it('undoes and redoes that its link holds one record only', async () => {
          await archiveLast();
          const other = await createOtherTable();
          const foreign: string[] = [];
          for (const name of ['one', 'two']) {
            const { record } = await done<CreateRecordResult>(
              CreateRecordCommand.create({
                tableId: other.id,
                fields: { [other.name]: name },
              })._unsafeUnwrap(),
              'setup'
            );
            foreign.push(record.id().toString());
          }
          const link = await createField({
            type: 'link',
            name: 'Others',
            options: {
              relationship: 'manyMany',
              foreignTableId: other.id,
              lookupFieldId: other.name,
              isOneWay: true,
            },
          });
          // As the undo of an edit writes it: a new edit refuses such an id.
          const edited = UpdateRecordsCommand.create(
            {
              tableId,
              records: [{ id: archived, fields: { [link]: foreign.map((id) => ({ id })) } }],
            },
            { isUndoRedoReplay: true }
          )._unsafeUnwrap();
          await done(edited, 'setup');
          await runtime.processOutbox();
          const idsOf = (cell: unknown) =>
            [cell ?? []].flat().map((each) => (each as { id: string }).id);
          const linked = async () => idsOf((await column('Others'))[2]);
          expect(await linked()).toEqual(foreign);

          await updateField(link, { options: { relationship: 'manyOne' } });
          await runtime.processOutbox();
          const [left] = await linked();
          expect(await linked()).toHaveLength(1);
          expect(await undo()).toBe('done');
          await runtime.processOutbox();
          expect(await linked()).toEqual(foreign);
          expect(await redo()).toBe('done');
          await runtime.processOutbox();
          expect(await linked()).toEqual([left]);
        });
      });

      it('writes them back when a change of the type is undone', async () => {
        const status = await createField({
          type: 'singleSelect',
          name: 'Status',
          options: { choices: [{ name: 'open', color: 'red' }] },
        });
        await setCell('Status', recordIds[0]!, 'open');
        await setCell('Status', recordIds[1]!, 'gone');
        await updateField(status, { type: 'number' });
        expect(await column('Status')).toEqual([null, null, null]);

        expect(await undo()).toBe('done');
        expect(await fieldType(status)).toBe('singleSelect');
        expect(await column('Status')).toEqual(['open', 'gone', null]);
      });
    });
  }
);
