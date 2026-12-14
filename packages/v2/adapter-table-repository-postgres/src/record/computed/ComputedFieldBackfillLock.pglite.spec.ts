import {
  ActorId,
  BaseId,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  FormulaExpression,
  LinkFieldConfig,
  Table,
  TableName,
  startOperationAttribution,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import { ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createPGliteDb,
  type PGliteTestDb,
} from '../../schema/visitors/__tests__/helpers/createPGliteDb';
import { ComputedFieldBackfillService } from './ComputedFieldBackfillService';

const context = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create(`usr${'a'.repeat(16)}`)._unsafeUnwrap(),
};
const alice = { id: 'usrAlice', title: 'Alice', email: 'alice@example.com' };
const bob = { id: 'usrBob', title: 'Bob', email: 'bob@example.com' };
const nameId = `fld${'a'.repeat(16)}`;

const makeTable = () => {
  const builder = Table.builder()
    .withBaseId(BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap())
    .withDbTableName(DbTableName.rehydrate('public.notes')._unsafeUnwrap())
    .withName(TableName.create('Notes')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(FieldId.create(nameId)._unsafeUnwrap())
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  // Not backfilled here, but a statement for this table loads every table its fields refer to.
  builder
    .field()
    .link()
    .withName(FieldName.create('Project')._unsafeUnwrap())
    .withConfig(
      LinkFieldConfig.create({
        relationship: 'manyOne',
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: `fld${'b'.repeat(16)}`,
        fkHostTableName: 'public.notes',
        selfKeyName: '__id',
        foreignKeyName: '__fk_project',
      })._unsafeUnwrap()
    )
    .done();
  builder.field().lastModifiedBy().withName(FieldName.create('Editor')._unsafeUnwrap()).done();
  builder
    .field()
    .formula()
    .withName(FieldName.create('Upper')._unsafeUnwrap())
    .withExpression(FormulaExpression.create(`UPPER({${nameId}})`)._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap({ withStackTrace: true });
  const fields = table.getFields();
  for (const [index, column] of ['name', 'project', 'editor', 'upper'].entries()) {
    fields[index]!.setDbFieldName(DbFieldName.rehydrate(column)._unsafeUnwrap())._unsafeUnwrap();
  }
  return { table, fields: fields.slice(2) };
};

/** Record writes wait while a queued batch holds its row locks (T8826). */
describe('field backfill batch lock', () => {
  let data: PGliteTestDb;
  let meta: PGliteTestDb;

  beforeEach(async () => {
    data = await createPGliteDb();
    meta = await createPGliteDb();
    await data.pglite.exec(`
      CREATE TABLE notes (__id text PRIMARY KEY, __version integer, __last_modified_by text,
        name text, project jsonb, __fk_project text, editor jsonb, upper text);
      INSERT INTO notes (__id, __version, __last_modified_by, name) VALUES
        ('rec0000000000000001', 1, '${alice.id}', 'one'),
        ('rec0000000000000002', 1, '${alice.id}', 'two');
    `);
    await meta.pglite.exec(`
      CREATE TABLE users (id text PRIMARY KEY, name text, email text);
      INSERT INTO users VALUES
        ('${alice.id}', '${alice.title}', '${alice.email}'),
        ('${bob.id}', '${bob.title}', '${bob.email}');
    `);
  });

  afterEach(async () => {
    await data.db.destroy();
    await meta.db.destroy();
  });

  const createService = (loadTables: () => void = () => undefined) =>
    new ComputedFieldBackfillService(
      {
        find: vi.fn(async () => {
          loadTables();
          return ok([]);
        }),
      } as never,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      {} as never,
      data.db,
      {} as never,
      {} as never,
      { mode: 'sync', hybridThreshold: 10000 },
      new Pg16TypeValidationStrategy(),
      undefined,
      meta.db
    );

  /** Reports each statement before it runs. */
  const observe = (db: PGliteTestDb, onStatement: (sql: string) => void | Promise<unknown>) => {
    const query = db.pglite.query.bind(db.pglite);
    vi.spyOn(db.pglite, 'query').mockImplementation((async (sql: string, parameters: unknown[]) => {
      await onStatement(sql);
      return query(sql, parameters);
    }) as never);
    return query;
  };

  it('reads the metadata database before it locks, and keeps a write made in between', async () => {
    const { table, fields } = makeTable();
    const steps: string[] = [];
    observe(meta, () => steps.push('load users'));
    const query = observe(data, async (sql) => {
      if (sql.startsWith('update ')) steps.push('update');
      if (!sql.includes('for no key update')) return;
      steps.push('lock');
      // A record write that commits just before the lock, by a user the batch has not loaded.
      await query(
        `UPDATE notes SET name = 'changed', __last_modified_by = $1, editor = $2
          WHERE __id = 'rec0000000000000001'`,
        [bob.id, JSON.stringify(bob)]
      );
    });

    (
      await createService(() => steps.push('load tables')).executeSyncMany(context, {
        table,
        fields,
        recordBatch: { size: 10 },
      })
    )._unsafeUnwrap({ withStackTrace: true });

    const lock = steps.indexOf('lock');
    expect(new Set(steps.slice(0, lock))).toEqual(new Set(['load users', 'load tables']));
    expect(steps.slice(lock)).toEqual(['lock', 'update', 'update']);
    expect((await query('SELECT name, editor, upper FROM notes ORDER BY __id')).rows).toEqual([
      { name: 'changed', editor: bob, upper: 'CHANGED' },
      { name: 'two', editor: alice, upper: 'TWO' },
    ]);
  });

  it('reports the PostgreSQL code when a batch cannot lock its rows', async () => {
    const { table, fields } = makeTable();
    const statements: string[] = [];
    observe(data, (sql) => {
      statements.push(sql);
      if (sql.includes('for no key update')) {
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }
    });

    const result = await createService().executeSyncMany(context, {
      table,
      fields,
      recordBatch: { size: 10 },
    });

    expect(result._unsafeUnwrapErr()).toMatchObject({ details: { pgCode: '40P01' } });
    expect(statements.some((sql) => sql.startsWith('update '))).toBe(false);
  });
});
