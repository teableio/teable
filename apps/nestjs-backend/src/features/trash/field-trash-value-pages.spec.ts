import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { NodeImportEventSpoolFactory } from '@teable/v2-adapter-table-repository-postgres';
import {
  ActorId,
  CreateFieldCommand,
  CreateTableCommand,
  DeleteFieldCommand,
  DeleteFieldsCommand,
  domainError,
  FieldId,
  MemoryUndoRedoStore,
  ProjectionHandler,
  RecordsBatchUpdated,
  RestoreFieldStreamCommand,
  startOperationAttribution,
  UndoCommand,
  UpdateRecordCommand,
  v2CoreTokens,
  type CreateTableResult,
  type DomainError,
  type FieldTrashRecordValues,
  type ICommandBus,
  type IExecutionContext,
  type IPublicCommand,
  type ITableRecordRepository,
  type RestoreFieldStreamEvent,
  type RestoreFieldStreamResult,
  type Result,
  type UndoResult,
} from '@teable/v2-core';
import { sql, type Kysely } from 'kysely';
import { err, ok } from 'neverthrow';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { V2FieldTrashRepository } from './v2-table-trash.service';

/** Hears of updates like what the application notifies, syncs and automates. */
class UpdateListener {
  readonly heard: RecordsBatchUpdated[] = [];
  ready = Promise.resolve();

  async handle(_context: IExecutionContext, event: RecordsBatchUpdated) {
    await this.ready;
    this.heard.push(event);
    return ok(undefined);
  }
}
ProjectionHandler(RecordsBatchUpdated)(UpdateListener);

const timeout = 60_000;
/** The values of nine in ten are three pages, the last one not full. */
const count = 1200;
const recordIdOf = (index: number) => `rec${String(index).padStart(16, '0')}`;
/** More than the changes of one column take in a file, and less than those of two. */
const waitingByteLimit = 200_000;

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

describe('field delete with more values than one page', { timeout }, () => {
  const listener = new UpdateListener();
  /** Where the temporary files of this spec go. */
  const scratch = mkdtempSync(join(tmpdir(), 'field-trash-value-pages-'));
  let runtime: IV2NodeTestContainer;
  let db: Kysely<never>;
  let trash: V2FieldTrashRepository;
  let tableId: string;
  let tableName: string;
  let title: string;
  let amount: string;

  const run = <TResult>(command: IPublicCommand, windowId = 'a') =>
    runtime.container
      .resolve<ICommandBus>(v2CoreTokens.commandBus)
      .execute<IPublicCommand, TResult>(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('system')._unsafeUnwrap(),
          windowId,
        },
        command
      );
  const done = async <TResult>(command: IPublicCommand, windowId?: string) =>
    (await run<TResult>(command, windowId))._unsafeUnwrap();

  /** 'done' or why it failed. */
  const undo = async () => {
    const result = await run<UndoResult>(
      UndoCommand.create({ tableId, windowId: 'a' })._unsafeUnwrap()
    );
    return result.match(
      () => 'done',
      (error) => error.message
    );
  };
  const deleteField = (fieldId: string) =>
    done(
      DeleteFieldCommand.create({
        baseId: runtime.baseId.toString(),
        tableId,
        fieldId,
      })._unsafeUnwrap()
    );
  const createField = async (field: Record<string, unknown>, ofTable = tableId) => {
    const id = FieldId.generate()._unsafeUnwrap().toString();
    await done(
      CreateFieldCommand.create({
        baseId: runtime.baseId.toString(),
        tableId: ofTable,
        field: { id, ...field },
      })._unsafeUnwrap(),
      'setup'
    );
    return id;
  };

  /** The ids of the table and of its fields, and its name in the database. */
  const createTable = async (name: string, fields: Array<Record<string, unknown>>) => {
    const { table } = await done<CreateTableResult>(
      CreateTableCommand.create({
        baseId: runtime.baseId.toString(),
        name,
        fields,
        views: [{ type: 'grid' }],
      })._unsafeUnwrap()
    );
    const id = table.id().toString();
    const { rows } = await sql<{ name: string }>`
      select db_table_name as name from table_meta where id = ${id}
    `.execute(db);
    return {
      id,
      name: rows[0]!.name,
      fieldIds: table.getFields().map((field) => field.id().toString()),
    };
  };

  /** The cells of a column, by the number of the record. */
  const cells = async (column: string) => {
    const { rows } = await sql<{ id: string; value: unknown; version: number }>`
      select __id as id, ${sql.ref(column)} as value, __version as version
      from ${sql.table(tableName)} order by __id
    `.execute(db);
    expect(rows.map(({ id }) => id)).toEqual(
      Array.from({ length: count }, (_, index) => recordIdOf(index))
    );
    return rows;
  };
  const trashRows = async () =>
    (
      await sql<{ id: string; type: string }>`
        select id, resource_type as type from table_trash where table_id = ${tableId}
      `.execute(db)
    ).rows;

  /** Restores the only entry of the trash in another window. */
  const restoreByHand = async () => {
    const [entry] = await trashRows();
    const events: RestoreFieldStreamEvent[] = [];
    const stream = await done<RestoreFieldStreamResult>(
      RestoreFieldStreamCommand.create({ tableId, trashId: entry!.id })._unsafeUnwrap(),
      'b'
    );
    for await (const event of stream) events.push(event);
    return events;
  };
  /** The files such a restore keeps the values in. */
  const copies = () =>
    readdirSync(scratch).filter((name) => name.startsWith('teable-field-trash-'));
  const emptyTrash = () => sql`delete from table_trash where table_id = ${tableId}`.execute(db);

  /** Passes the pages of the next reads on through this. */
  const readThrough = (
    pagesOf: (
      values: FieldTrashRecordValues,
      context: IExecutionContext
    ) => ReturnType<FieldTrashRecordValues['pages']>
  ) => {
    const read = trash.getFieldTrashRecordValues.bind(trash);
    vi.spyOn(trash, 'getFieldTrashRecordValues').mockImplementation(async (...args) =>
      (await read(...args)).map((values) => ({
        ...values,
        pages: (context) => pagesOf(values, context),
      }))
    );
  };

  beforeAll(async () => {
    // The database has one session here: when a timer updates the activity of computed fields in
    // a transaction of its own, its commit ends the one of an undo, and the cursor in it.
    vi.stubEnv('COMPUTED_ACTIVITY_ASYNC_PROJECTION', 'false');
    runtime = await createV2NodeTestContainer({
      connectionString: 'memory://',
      importEventSpoolFactory: new NodeImportEventSpoolFactory(scratch, waitingByteLimit),
    });
    const { container } = runtime;
    db = container.resolve(v2DataDbTokens.db);
    const metaDb = container.resolve<Kysely<never>>(v2MetaDbTokens.db);
    container.registerInstance(UpdateListener, listener);
    container.registerInstance(v2CoreTokens.undoRedoStore, new MemoryUndoRedoStore());
    trash = new V2FieldTrashRepository(db as never, metaDb as never, 86400);
    container.registerInstance(v2CoreTokens.fieldTrashRepository, trash);
    container.registerInstance(
      v2CoreTokens.fieldDeleteSnapshotSink,
      new V2FieldDeleteSnapshotSink(
        metaDb as never,
        { getContainerForTable: async () => container } as unknown as V2ContainerService,
        86400
      )
    );
  }, 2 * timeout);

  afterAll(async () => {
    await runtime.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }, timeout);

  beforeEach(async () => {
    vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', 'true');
    vi.stubEnv('TMPDIR', scratch);
    const table = await createTable('Many values', [
      { type: 'singleLineText', name: 'Title', isPrimary: true },
      { type: 'number', name: 'Amount' },
    ]);
    ({ id: tableId, name: tableName } = table);
    [title, amount] = table.fieldIds as [string, string];
    // Every tenth record has no amount.
    await sql`
      insert into ${sql.table(tableName)} (__id, __version, __created_by, "Title", "Amount")
      select 'rec' || lpad(n::text, 16, '0'), 1, 'system', 'title ' || n,
        case when n % 10 <> 0 then n end
      from generate_series(0, ${count - 1}::int) n
    `.execute(db);
    listener.heard.length = 0;
    listener.ready = Promise.resolve();
  }, timeout);

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // Neither a restore nor what is told of it in the background leaves a file behind.
    await vi.waitFor(() => expect(readdirSync(scratch)).toEqual([]), timeout);
  }, 2 * timeout);

  const amounts = Array.from({ length: count }, (_, index) => (index % 10 ? index : null));
  const withAmount = amounts.filter((value) => value !== null).length;

  it('brings all of them back and tells of it as one change', async () => {
    await createField({
      type: 'formula',
      name: 'Double',
      options: { expression: `{${amount}} * 2` },
    });
    const doubles = async () => {
      await runtime.processOutbox();
      return (await cells('Double')).map(({ value }) => value);
    };
    const before = await doubles();
    expect(before.at(-1)).toBe(2 * (count - 1));
    await deleteField(amount);
    const { version } = (await cells('Title')).at(-1)!;
    listener.heard.length = 0;
    let largest = 0;
    readThrough(async function* (values, context) {
      for await (const page of values.pages(context)) {
        largest = Math.max(largest, page._unsafeUnwrap().length);
        yield page;
      }
    });

    expect(await undo()).toBe('done');
    expect((await cells('Amount')).map(({ value }) => value)).toEqual(amounts);
    expect(largest).toBe(500);
    expect(await trashRows()).toEqual([]);

    await vi.waitFor(() => expect(listener.heard).toHaveLength(3));
    const whole = { totalRecordCount: withAmount, totalChunkCount: 3, scope: 'chunk' };
    expect(listener.heard.map(({ orchestration }) => orchestration)).toEqual([
      { ...whole, chunkIndex: 0 },
      { ...whole, chunkIndex: 1 },
      { ...whole, chunkIndex: 2 },
    ]);
    const updates = listener.heard.flatMap((event) => event.updates);
    expect(updates.map(({ recordId }) => recordId)).toEqual(
      amounts.flatMap((value, index) => (value === null ? [] : [recordIdOf(index)]))
    );
    expect(updates.at(-1)).toEqual({
      recordId: recordIdOf(count - 1),
      oldVersion: version,
      newVersion: version + 1,
      changes: [{ fieldId: amount, oldValue: null, newValue: count - 1 }],
    });
    expect(await doubles()).toEqual(before);
  });

  it('writes none of them where it does not get to the end, and all with the next undo', async () => {
    await deleteField(amount);
    listener.heard.length = 0;
    const lost = (): Result<never, DomainError> =>
      err(domainError.unexpected({ message: 'second page lost' }));
    readThrough(async function* (values, context) {
      for await (const page of values.pages(context)) {
        yield page;
        return yield lost();
      }
    });

    expect(await undo()).toBe('second page lost');
    expect((await cells('Amount')).filter(({ value }) => value !== null)).toEqual([]);
    expect(await trashRows()).toHaveLength(1);

    vi.restoreAllMocks();
    expect(await undo()).toBe('done');
    expect((await cells('Amount')).map(({ value }) => value)).toEqual(amounts);
    expect(await trashRows()).toEqual([]);
    await vi.waitFor(() => expect(listener.heard).toHaveLength(3));
  });

  it('starts from the first page again when the database gives up on the transaction', async () => {
    await deleteField(amount);
    listener.heard.length = 0;
    let attempts = 0;
    readThrough(async function* (values, context) {
      attempts++;
      for await (const page of values.pages(context)) {
        yield page;
        if (attempts === 1) {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
      }
    });

    expect(await undo()).toBe('done');
    expect(attempts).toBe(2);
    const rows = await cells('Amount');
    expect(rows.map(({ value }) => value)).toEqual(amounts);
    expect(rows.map(({ version }) => version)).toEqual(amounts.map((value) => (value ? 2 : 1)));
    await vi.waitFor(() => expect(listener.heard).toHaveLength(3));
    expect(listener.heard.map((event) => event.orchestration?.totalRecordCount)).toEqual(
      Array(3).fill(withAmount)
    );
  });

  it('waits for who hears of it when the changes of too many columns are in files', async () => {
    const more = ['Second', 'Third', 'Fourth'];
    const fieldIds = [amount];
    for (const name of more) fieldIds.push(await createField({ type: 'number', name }));
    await sql`
      update ${sql.table(tableName)}
      set "Second" = 2 * "Amount", "Third" = 3 * "Amount", "Fourth" = 4 * "Amount"
    `.execute(db);
    await done(
      DeleteFieldsCommand.create({
        baseId: runtime.baseId.toString(),
        tableId,
        fieldIds,
      })._unsafeUnwrap()
    );
    listener.heard.length = 0;
    const files: number[] = [];
    readThrough(async function* (values, context) {
      for await (const page of values.pages(context)) {
        files.push(readdirSync(scratch).length);
        yield page;
      }
    });
    let release = () => {};
    listener.ready = new Promise((resolve) => {
      release = resolve;
    });

    const undone = undo();
    await vi.waitFor(() => expect(files).toHaveLength(6), timeout);
    await sleep(200);
    // Three pages of the first column, three of the second, and none of the third yet.
    expect(files).toEqual([1, 1, 1, 2, 2, 2]);
    release();
    expect(await undone).toBe('done');
    expect(files).toHaveLength(12);
    expect(Math.max(...files)).toBe(2);
    await vi.waitFor(() => expect(readdirSync(scratch)).toEqual([]), timeout);
    expect(
      fieldIds.map((id) =>
        listener.heard
          .filter(({ updates }) => updates[0]!.changes[0]!.fieldId === id)
          .map(({ orchestration }) => orchestration?.chunkIndex)
      )
    ).toEqual(Array(4).fill([0, 1, 2]));
    for (const [index, column] of ['Amount', ...more].entries()) {
      expect((await cells(column)).map(({ value }) => value)).toEqual(
        amounts.map((value) => value && value * (index + 1))
      );
    }
  });

  it.each([
    { length: 10, oldValues: withAmount },
    { length: 40_000, oldValues: 0 },
  ])(
    'keeps few of the other values a condition reads, with $length characters a cell',
    async ({ length, oldValues }) => {
      const description = await createField({ type: 'longText', name: 'Description' });
      await sql`
        update ${sql.table(tableName)}
        set "Description" = case when __auto_number % 3 = 0 then 'keep' else 'drop' end
          || repeat('x', ${length}::int)
      `.execute(db);
      const texts = (await cells('Description')).map(({ value }) => String(value));
      const groups = await createTable('Groups', [
        { type: 'singleLineText', name: 'Name', isPrimary: true },
        { type: 'number', name: 'Above' },
      ]);
      const limits = [0, 600, count - 100, count];
      await sql`
        insert into ${sql.table(groups.name)} (__id, __version, __created_by, "Above")
        select 'rec' || lpad(above::text, 16, '0'), 1, 'system', above
        from unnest(${limits}::int[]) above
      `.execute(db);
      await deleteField(amount);
      // It comes back without its values, and another window sums up what is there.
      readThrough(async function* () {
        yield err(domainError.unexpected({ message: 'not yet' }));
      });
      expect(await undo()).toBe('not yet');
      vi.restoreAllMocks();
      const filterSet = [
        {
          fieldId: amount,
          operator: 'isGreater',
          value: { type: 'field', fieldId: groups.fieldIds[1] },
        },
        { fieldId: description, operator: 'contains', value: 'keep' },
      ];
      await createField(
        {
          type: 'conditionalRollup',
          name: 'Total',
          options: { expression: 'sum({values})' },
          config: {
            foreignTableId: tableId,
            lookupFieldId: amount,
            condition: { filter: { conjunction: 'and', filterSet } },
          },
        },
        groups.id
      );
      const totals = async () => {
        await runtime.processOutbox();
        const { rows } = await sql<{ total: number | null }>`
          select "Total"::float as total from ${sql.table(groups.name)} order by "Above"
        `.execute(db);
        return rows.map(({ total }) => total ?? 0);
      };
      expect(await totals()).toEqual([0, 0, 0, 0]);

      const live: number[] = [];
      const measure = () => {
        collectGarbage();
        live.push(process.memoryUsage().heapUsed);
      };
      readThrough(async function* (values, context) {
        measure();
        for await (const page of values.pages(context)) yield page;
        measure();
      });
      expect(await undo()).toBe('done');
      expect(live[1]! - live[0]!).toBeLessThan((withAmount * 40_000) / 2);
      const { rows: tasks } = await sql`
        select jsonb_array_length(coalesce(dirty_stats::jsonb -> 'beforeImageRecords', '[]')) as "oldValues"
        from computed_update_outbox where seed_table_id = ${tableId}
      `.execute(db);
      expect(tasks).toEqual([{ oldValues }]);
      const expected = limits.map((above) =>
        amounts
          .filter((value, index) => (value ?? 0) > above && texts[index]!.startsWith('keep'))
          .reduce<number>((total, value) => total + value!, 0)
      );
      expect(expected[2]).toBeGreaterThan(0);
      expect(await totals()).toEqual(expected);
    }
  );

  it('links no record a second time that a cell of another page has by now', async () => {
    const link = await createField({
      type: 'link',
      name: 'Child',
      options: {
        relationship: 'oneOne',
        foreignTableId: tableId,
        lookupFieldId: title,
        isOneWay: false,
      },
    });
    const { rows } = await sql<{ options: { symmetricFieldId: string } }>`
      select options::jsonb as options from field where id = ${link}
    `.execute(db);
    const half = rows[0]!.options.symmetricFieldId;
    // Each record links to the one before it.
    const before = (index: number) => (index ? { id: recordIdOf(index - 1) } : null);
    for (const index of [1, 2, 700, count - 1]) {
      await done(
        UpdateRecordCommand.create({
          tableId,
          recordId: recordIdOf(index),
          fieldKeyType: 'id',
          fields: { [link]: before(index) },
        })._unsafeUnwrap(),
        'setup'
      );
    }
    await deleteField(link);
    const [entry] = await trashRows();
    // The other cells as if they had been filled too.
    await sql`
      insert into field_trash_record (trash_id, table_id, record_id, fields)
      select ${entry!.id}, ${tableId}, 'rec' || lpad(n::text, 16, '0'),
        jsonb_build_object(${link}::text,
          jsonb_build_object('id', 'rec' || lpad((n - 1)::text, 16, '0')))
      from generate_series(1, ${count - 1}::int) n
      on conflict (trash_id, record_id) do nothing
    `.execute(db);
    // It comes back without its values, and another window links the first record to one the
    // stored value of a much later record has.
    readThrough(async function* () {
      yield err(domainError.unexpected({ message: 'not yet' }));
    });
    expect(await undo()).toBe('not yet');
    vi.restoreAllMocks();
    await done(
      UpdateRecordCommand.create({
        tableId,
        recordId: recordIdOf(0),
        fieldKeyType: 'id',
        fields: { [link]: { id: recordIdOf(899) } },
      })._unsafeUnwrap(),
      'b'
    );

    expect(await undo()).toBe('done');
    await runtime.processOutbox();
    const linked = (value: unknown) => (value as { id: string } | null)?.id ?? null;
    const expected = Array.from({ length: count }, (_, index) => {
      if (index === 0) return recordIdOf(899);
      return index === 900 ? null : recordIdOf(index - 1);
    });
    expect((await cells('Child')).map(({ value }) => linked(value))).toEqual(expected);
    const { rows: names } = await sql<{ name: string }>`
      select db_field_name as name from field where id = ${half} and deleted_time is null
    `.execute(db);
    expect((await cells(names[0]!.name)).map(({ value }) => linked(value))).toEqual(
      Array.from({ length: count }, (_, index) => {
        if (index === 899) return recordIdOf(0);
        return index === count - 1 ? null : recordIdOf(index + 1);
      })
    );
  });

  it('restores them by hand a page at a time, from a copy it removes', async () => {
    await deleteField(amount);
    const repository = runtime.container.resolve<ITableRecordRepository>(
      v2CoreTokens.tableRecordRepository
    );
    const write = repository.updateManyStream.bind(repository);
    const copiesAtWrite: number[] = [];
    vi.spyOn(repository, 'updateManyStream').mockImplementation((...args) => {
      copiesAtWrite.push(copies().length);
      return write(...args);
    });

    const events = await restoreByHand();

    expect(events.at(-1)).toEqual({
      id: 'done',
      totalCount: withAmount,
      updatedCount: withAmount,
    });
    expect(
      events.flatMap((event) =>
        event.id === 'progress' && event.phase === 'restoring' ? event.updatedCount : []
      )
    ).toEqual([500, 1000, withAmount]);
    expect((await cells('Amount')).map(({ value }) => value)).toEqual(amounts);
    // They stay for the undo of the window that deleted the field.
    expect(await trashRows()).toEqual([{ id: expect.any(String), type: 'fieldUndoValues' }]);
    expect(copiesAtWrite).toEqual([1, 1, 1]);
    expect(copies()).toEqual([]);
  });

  it('restores all of them by hand when the trash is emptied after it began to', async () => {
    await deleteField(amount);
    const check = trash.getFieldTrashSnapshotText.bind(trash);
    vi.spyOn(trash, 'getFieldTrashSnapshotText').mockImplementationOnce(async (...args) => {
      const snapshot = await check(...args);
      await emptyTrash();
      return snapshot;
    });

    expect((await restoreByHand()).at(-1)).toMatchObject({ id: 'done', updatedCount: withAmount });
    expect((await cells('Amount')).map(({ value }) => value)).toEqual(amounts);
  });

  it.each([
    [
      'the trash was emptied while it copied them',
      { code: 'restore_field_stream.trash_not_found' },
      () => {
        const check = trash.getFieldTrashSnapshotText.bind(trash);
        vi.spyOn(trash, 'getFieldTrashSnapshotText').mockImplementationOnce(async (...args) => {
          await emptyTrash();
          return check(...args);
        });
      },
    ],
    [
      'there is no place to copy them to',
      {
        code: 'restore_field_stream.copy_failed',
        // Not the path that is missing.
        message: 'The values of the field could not be copied out of the trash',
      },
      () => vi.stubEnv('TMPDIR', join(scratch, 'missing')),
    ],
  ])('brings back no field by hand when %s', async (_case, error, prepare) => {
    await deleteField(amount);
    prepare();

    expect((await restoreByHand()).at(-1)).toMatchObject({ id: 'error', ...error });
    const { rows } = await sql`
      select id from field where id = ${amount} and deleted_time is null
    `.execute(db);
    expect(rows).toEqual([]);
    expect(copies()).toEqual([]);
  });
});
