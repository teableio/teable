/**
 * T8883 — a base duplicate's final computed completion must not write values
 * computed from a row version that committed while it was waiting.
 *
 * The copied rows are writable before the completion runs. Without a write
 * barrier the completion's UPDATE waits on the writer's row lock and then
 * applies the value it read before that commit. The completion locks the
 * copied tables first instead, so it reads the committed row.
 */
import type { Server } from 'node:http';

import {
  createV2PostgresDb,
  registerV2PostgresDataDb,
  registerV2PostgresMetaDb,
  v2DataDbTokens,
  v2PostgresDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  createRecordOkResponseSchema,
  createTableOkResponseSchema,
  listTableRecordsOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  TableByIdSpec,
  TableId,
  v2CoreTokens,
  type IComputedFieldBackfillService,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import express from 'express';
import { Kysely, sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { ensureV1MetaSchema } from '../../adapter-repository-postgres/src/db/schema';
import { collectBackfillLockTableNames } from '../../adapter-table-repository-postgres/src/record/computed/ComputedFieldBackfillService';

import { createE2eTestContainer } from './shared/createE2eTestContainer';

const startServer = async (runtime: IV2NodeTestContainer) => {
  const executionContext = await createStandaloneExecutionContext(runtime);
  const app = express();
  app.use(
    createV2ExpressRouter({
      createContainer: () => runtime.container,
      createExecutionContext: () => executionContext,
    })
  );
  const listening = Promise.withResolvers<Server>();
  const server = app.listen(0, '127.0.0.1', () => listening.resolve(server));
  server.once('error', listening.reject);
  await listening.promise;
  server.keepAliveTimeout = 0;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
};

const closeServer = async (server: Server | undefined) => {
  if (!server) return;
  const closed = Promise.withResolvers<void>();
  server.close((error: Error | undefined) => (error ? closed.reject(error) : closed.resolve()));
  await closed.promise;
};

const drainOutbox = async (runtime: IV2NodeTestContainer) => {
  for (let round = 0; round < 20; round += 1) {
    if ((await runtime.processOutbox()) === 0) return;
  }
};

const createFormulaTable = async (baseUrl: string, baseId: string) => {
  const nameFieldId = `fld${'n'.repeat(16)}`;
  const noteFieldId = `fld${'t'.repeat(16)}`;
  const formulaFieldId = `fld${'f'.repeat(16)}`;
  const response = await fetch(`${baseUrl}/tables/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseId,
      name: 'Duplicate finalize barrier',
      fields: [
        { id: nameFieldId, name: 'Name', type: 'singleLineText', isPrimary: true },
        { id: noteFieldId, name: 'Note', type: 'singleLineText' },
        {
          id: formulaFieldId,
          name: 'F',
          type: 'formula',
          options: { expression: `UPPER({${nameFieldId}})` },
        },
      ],
      views: [{ type: 'grid' }],
    }),
  });
  expect(response.status).toBe(201);
  const body = createTableOkResponseSchema.parse(await response.json());
  return { tableId: body.data.table.id, nameFieldId, noteFieldId, formulaFieldId };
};

const createRecord = async (baseUrl: string, tableId: string, fields: Record<string, unknown>) => {
  const response = await fetch(`${baseUrl}/tables/createRecord`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, fields }),
  });
  const raw = await response.json();
  expect(response.status, JSON.stringify(raw)).toBe(201);
  return createRecordOkResponseSchema.parse(raw).data.record;
};

const readFormula = async (baseUrl: string, baseId: string, tableId: string, recordId: string) => {
  const params = new URLSearchParams({ baseId, tableId });
  const response = await fetch(`${baseUrl}/tables/listRecords?${params.toString()}`);
  expect(response.status).toBe(200);
  const records = listTableRecordsOkResponseSchema.parse(await response.json()).data.records;
  return records.find((record) => record.id === recordId)?.fields;
};

const hasBlockedBackend = async (dataDb: Kysely<V1TeableDatabase>) => {
  const result = await sql<{ cnt: number }>`
    SELECT count(*)::int AS cnt
    FROM pg_locks l
    JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database()
      AND a.pid <> pg_backend_pid()
      AND NOT l.granted
  `.execute(dataDb);
  return Number(result.rows[0]?.cnt ?? 0) > 0;
};

const ADVISORY_KEY = 8883001;

const physicalColumn = async (metaDb: Kysely<V1TeableDatabase>, fieldId: string) => {
  const { rows } = await sql<{ tableName: string; columnName: string }>`
    SELECT t.db_table_name AS "tableName", f.db_field_name AS "columnName"
    FROM field f
    JOIN table_meta t ON t.id = f.table_id
    WHERE f.id = ${fieldId}
  `.execute(metaDb);
  return rows[0]!;
};

const updateTriggerFunction = (tableName: string) => {
  const schema = tableName.split('.')[0]!;
  return `"${schema.replaceAll('"', '""')}".t8883_probe`;
};

const installUpdateTrigger = async (
  dataDb: Kysely<V1TeableDatabase>,
  tableName: string,
  body: string
) => {
  const [schema, table] = tableName.split('.');
  await sql
    .raw(
      `CREATE OR REPLACE FUNCTION ${updateTriggerFunction(tableName)}() ` +
        `RETURNS trigger AS $$ ${body} $$ LANGUAGE plpgsql`
    )
    .execute(dataDb);
  await sql`
    CREATE TRIGGER t8883_probe
    BEFORE UPDATE ON ${sql.id(schema!, table!)}
    FOR EACH ROW EXECUTE FUNCTION ${sql.id(schema!, 't8883_probe')}()
  `.execute(dataDb);
};

const dropUpdateTrigger = async (dataDb: Kysely<V1TeableDatabase>, tableName: string) => {
  const [schema, table] = tableName.split('.');
  await sql`DROP TRIGGER IF EXISTS t8883_probe ON ${sql.id(schema!, table!)}`.execute(dataDb);
  await sql.raw(`DROP FUNCTION IF EXISTS ${updateTriggerFunction(tableName)}()`).execute(dataDb);
};

const hasWaitingAdvisoryLock = async (dataDb: Kysely<V1TeableDatabase>) => {
  const result = await sql<{ cnt: number }>`
    SELECT count(*)::int AS cnt
    FROM pg_locks l
    JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database()
      AND a.pid <> pg_backend_pid()
      AND l.locktype = 'advisory'
      AND NOT l.granted
  `.execute(dataDb);
  return Number(result.rows[0]?.cnt ?? 0) > 0;
};

const hasGrantedExclusiveLock = async (dataDb: Kysely<V1TeableDatabase>, tableName: string) => {
  const [schema, table] = tableName.split('.');
  const result = await sql<{ cnt: number }>`
    SELECT count(*)::int AS cnt
    FROM pg_locks l
    JOIN pg_class c ON c.oid = l.relation
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema!}
      AND c.relname = ${table!}
      AND l.mode = 'ExclusiveLock'
      AND l.granted
  `.execute(dataDb);
  return Number(result.rows[0]?.cnt ?? 0) > 0;
};

const isBlockedBackend = async (dataDb: Kysely<V1TeableDatabase>, pid: number) => {
  const result = await sql<{ cnt: number }>`
    SELECT count(*)::int AS cnt
    FROM pg_stat_activity
    WHERE pid = ${pid}
      AND wait_event_type = 'Lock'
  `.execute(dataDb);
  return Number(result.rows[0]?.cnt ?? 0) > 0;
};

const acquirePauseGate = (runtime: IV2NodeTestContainer) => {
  const held = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const transaction = runtime.dataDb.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${ADVISORY_KEY})`.execute(trx);
    held.resolve();
    await released.promise;
  });
  return { held: held.promise, release: released.resolve, transaction };
};

const loadBackfillFixture = async (runtime: IV2NodeTestContainer, tableId: string) => {
  const context = await createStandaloneExecutionContext(runtime);
  const table = (
    await runtime.tableRepository.findOne(
      context,
      TableByIdSpec.create(TableId.create(tableId)._unsafeUnwrap())
    )
  )._unsafeUnwrap();
  const backfill = runtime.container.resolve<IComputedFieldBackfillService>(
    v2CoreTokens.computedFieldBackfillService
  );
  return { context, table, backfill };
};

/**
 * Reproduce the duplicate's final step: the rows exist, a writer changes a
 * source cell and holds the row uncommitted, then the completion runs.
 * The completion must wait for the writer and compute from its committed value.
 */
const finalizeDuringWrite = async (runtime: IV2NodeTestContainer) => {
  const { baseUrl, server } = await startServer(runtime);
  const writeReleased = Promise.withResolvers<void>();
  let writer: Promise<void> | undefined;
  let backfillPending: ReturnType<IComputedFieldBackfillService['executeSyncTables']> | undefined;
  try {
    const { tableId, nameFieldId, formulaFieldId } = await createFormulaTable(
      baseUrl,
      runtime.baseId.toString()
    );
    const record = await createRecord(baseUrl, tableId, { [nameFieldId]: 'Before' });
    await drainOutbox(runtime);
    expect(
      (await readFormula(baseUrl, runtime.baseId.toString(), tableId, record.id))?.[formulaFieldId]
    ).toBe('BEFORE');

    const { rows: columns } = await sql<{ tableName: string; columnName: string }>`
      SELECT t.db_table_name AS "tableName", f.db_field_name AS "columnName"
      FROM field f
      JOIN table_meta t ON t.id = f.table_id
      WHERE f.id = ${nameFieldId}
    `.execute(runtime.metaDb);
    const { tableName, columnName } = columns[0]!;

    const writeHeld = Promise.withResolvers<void>();
    const writerPromise = runtime.dataDb.transaction().execute(async (trx) => {
      await sql`
        UPDATE ${sql.id(...tableName.split('.'))}
        SET ${sql.id(columnName)} = ${'After'}
        WHERE __id = ${record.id}
      `.execute(trx);
      writeHeld.resolve();
      await writeReleased.promise;
    });
    writer = writerPromise;
    await Promise.race([writeHeld.promise, writerPromise]);

    const context = await createStandaloneExecutionContext(runtime);
    const table = (
      await runtime.tableRepository.findOne(
        context,
        TableByIdSpec.create(TableId.create(tableId)._unsafeUnwrap())
      )
    )._unsafeUnwrap();
    const backfill = runtime.container.resolve<IComputedFieldBackfillService>(
      v2CoreTokens.computedFieldBackfillService
    );
    const completion = backfill.executeSyncTables(context, {
      tables: [table],
      skipDistinctFilter: true,
      includeOneManyTwoWay: true,
      serializeWithWriters: true,
    });
    backfillPending = completion;

    await expect
      .poll(() => hasBlockedBackend(runtime.dataDb), { timeout: 20_000, interval: 25 })
      .toBe(true);
    writeReleased.resolve();
    await writerPromise;
    expect((await completion)._unsafeUnwrap()).toBeUndefined();

    const fields = await readFormula(baseUrl, runtime.baseId.toString(), tableId, record.id);
    expect(fields?.[formulaFieldId]).toBe('AFTER');
    expect(fields?.[nameFieldId]).toBe('After');
  } finally {
    writeReleased.resolve();
    await writer?.catch(() => undefined);
    await backfillPending?.catch(() => undefined);
    await closeServer(server);
  }
};

describe('T8883 base duplicate finalization write barrier', () => {
  it('waits for a concurrent writer before completing computed values', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    try {
      await finalizeDuringWrite(runtime);
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('keeps the same barrier when metadata and data live in separate databases', async () => {
    const dataDatabaseName = `byodb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let metaUrl: string | undefined;
    let runtime: IV2NodeTestContainer | undefined;
    try {
      runtime = await createE2eTestContainer({
        dbMode: 'postgres',
        registerDb: async (container, config) => {
          metaUrl = config.pg.connectionString;
          if (!metaUrl) throw new Error('Missing metadata connection string');
          const admin = await createV2PostgresDb({ pg: { connectionString: metaUrl } });
          try {
            await sql`create database ${sql.id(dataDatabaseName)}`.execute(admin);
          } finally {
            await admin.destroy();
          }
          const dataUrl = new URL(metaUrl);
          dataUrl.pathname = `/${dataDatabaseName}`;
          const dataConnectionString = dataUrl.toString();
          await registerV2PostgresMetaDb(container, { pg: { connectionString: metaUrl } });
          await registerV2PostgresDataDb(container, {
            pg: { connectionString: dataConnectionString },
          });
          const dataDb = container.resolve<Kysely<V1TeableDatabase>>(v2DataDbTokens.db);
          // Record writes in a split container read the v1 metadata tables that the
          // record adapter keeps on its `db` handle; create them empty in the data DB.
          await ensureV1MetaSchema(dataDb);
          container.registerInstance(v2PostgresDbTokens.db, dataDb);
          container.registerInstance(v2PostgresDbTokens.config, {
            pg: { connectionString: dataConnectionString },
          });
        },
      });
      const metaDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(runtime.metaDb);
      const dataDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(runtime.dataDb);
      expect(metaDatabase.rows[0]?.name).not.toBe(dataDatabase.rows[0]?.name);

      await finalizeDuringWrite(runtime);
    } finally {
      await runtime?.dispose();
      if (metaUrl) {
        const admin = await createV2PostgresDb({ pg: { connectionString: metaUrl } }).catch(
          () => undefined
        );
        if (admin) {
          await sql`drop database if exists ${sql.id(dataDatabaseName)}`
            .execute(admin)
            .catch(() => undefined);
          await admin.destroy();
        }
      }
    }
  }, 120_000);

  it('holds the table lock through the completion and makes a second writer wait', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    const { baseUrl, server } = await startServer(runtime);
    let triggerTable: string | undefined;
    let gate: ReturnType<typeof acquirePauseGate> | undefined;
    let completion: ReturnType<IComputedFieldBackfillService['executeSyncTables']> | undefined;
    let secondWrite: Promise<void> | undefined;
    try {
      const { tableId, nameFieldId, noteFieldId, formulaFieldId } = await createFormulaTable(
        baseUrl,
        runtime.baseId.toString()
      );
      const first = await createRecord(baseUrl, tableId, { [nameFieldId]: 'One' });
      const second = await createRecord(baseUrl, tableId, { [nameFieldId]: 'Two' });
      await drainOutbox(runtime);

      const name = await physicalColumn(runtime.metaDb, nameFieldId);
      const note = await physicalColumn(runtime.metaDb, noteFieldId);
      triggerTable = name.tableName;
      await installUpdateTrigger(
        runtime.dataDb,
        triggerTable,
        `BEGIN PERFORM pg_advisory_xact_lock(${ADVISORY_KEY}); RETURN NEW; END`
      );
      gate = acquirePauseGate(runtime);
      await gate.held;

      const { context, table, backfill } = await loadBackfillFixture(runtime, tableId);
      expect(collectBackfillLockTableNames([table])).toContain(triggerTable);
      const running = backfill.executeSyncTables(context, {
        tables: [table],
        skipDistinctFilter: true,
        includeOneManyTwoWay: true,
        serializeWithWriters: true,
      });
      completion = running;
      await expect
        .poll(() => hasWaitingAdvisoryLock(runtime.dataDb), { timeout: 20_000, interval: 25 })
        .toBe(true);
      await expect
        .poll(() => hasGrantedExclusiveLock(runtime.dataDb, triggerTable!), {
          timeout: 20_000,
          interval: 25,
        })
        .toBe(true);

      const secondPid = Promise.withResolvers<number>();
      const write = runtime.dataDb.transaction().execute(async (trx) => {
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx);
        secondPid.resolve(rows[0]!.pid);
        await sql`
          UPDATE ${sql.id(...note.tableName.split('.'))}
          SET ${sql.id(note.columnName)} = ${'Second writer'}
          WHERE __id = ${second.id}
        `.execute(trx);
      });
      secondWrite = write;
      const pid = await secondPid.promise;
      await expect
        .poll(() => isBlockedBackend(runtime.dataDb, pid), { timeout: 20_000, interval: 25 })
        .toBe(true);

      gate.release();
      await gate.transaction;
      gate = undefined;
      expect((await running)._unsafeUnwrap()).toBeUndefined();
      await write;

      const firstFields = await readFormula(baseUrl, runtime.baseId.toString(), tableId, first.id);
      expect(firstFields?.[formulaFieldId]).toBe('ONE');
      const secondFields = await readFormula(
        baseUrl,
        runtime.baseId.toString(),
        tableId,
        second.id
      );
      expect(secondFields?.[formulaFieldId]).toBe('TWO');
      expect(secondFields?.[noteFieldId]).toBe('Second writer');
      expect(await hasWaitingAdvisoryLock(runtime.dataDb)).toBe(false);
    } finally {
      gate?.release();
      await gate?.transaction.catch(() => undefined);
      await completion?.catch(() => undefined);
      await secondWrite?.catch(() => undefined);
      if (triggerTable) {
        await dropUpdateTrigger(runtime.dataDb, triggerTable).catch(() => undefined);
      }
      await closeServer(server);
      await runtime.dispose();
    }
  }, 120_000);

  it('rolls back and releases the table lock when the completion fails', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    const { baseUrl, server } = await startServer(runtime);
    let triggerTable: string | undefined;
    try {
      const { tableId, nameFieldId, formulaFieldId } = await createFormulaTable(
        baseUrl,
        runtime.baseId.toString()
      );
      const record = await createRecord(baseUrl, tableId, { [nameFieldId]: 'Before' });
      await drainOutbox(runtime);

      const name = await physicalColumn(runtime.metaDb, nameFieldId);
      triggerTable = name.tableName;
      await installUpdateTrigger(
        runtime.dataDb,
        triggerTable,
        `BEGIN RAISE EXCEPTION 'T8883 forced completion failure'; END`
      );
      const { context, table, backfill } = await loadBackfillFixture(runtime, tableId);
      const failed = await backfill.executeSyncTables(context, {
        tables: [table],
        skipDistinctFilter: true,
        includeOneManyTwoWay: true,
        serializeWithWriters: true,
      });
      expect(failed.isErr()).toBe(true);
      expect(
        (await readFormula(baseUrl, runtime.baseId.toString(), tableId, record.id))?.[
          formulaFieldId
        ]
      ).toBe('BEFORE');

      await dropUpdateTrigger(runtime.dataDb, triggerTable);
      triggerTable = undefined;
      await sql`
        UPDATE ${sql.id(...name.tableName.split('.'))}
        SET ${sql.id(name.columnName)} = ${'After'}
        WHERE __id = ${record.id}
      `.execute(runtime.dataDb);
      const retried = await backfill.executeSyncTables(context, {
        tables: [table],
        skipDistinctFilter: true,
        includeOneManyTwoWay: true,
        serializeWithWriters: true,
      });
      expect(retried._unsafeUnwrap()).toBeUndefined();
      expect(
        (await readFormula(baseUrl, runtime.baseId.toString(), tableId, record.id))?.[
          formulaFieldId
        ]
      ).toBe('AFTER');
    } finally {
      if (triggerTable) {
        await dropUpdateTrigger(runtime.dataDb, triggerTable).catch(() => undefined);
      }
      await closeServer(server);
      await runtime.dispose();
    }
  }, 120_000);

  it('rolls back every write and releases the lock when the completion is cancelled', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    const { baseUrl, server } = await startServer(runtime);
    let triggerTable: string | undefined;
    let gate: ReturnType<typeof acquirePauseGate> | undefined;
    let completion: ReturnType<IComputedFieldBackfillService['executeSyncTables']> | undefined;
    try {
      const { tableId, nameFieldId, noteFieldId, formulaFieldId } = await createFormulaTable(
        baseUrl,
        runtime.baseId.toString()
      );
      const first = await createRecord(baseUrl, tableId, { [nameFieldId]: 'One' });
      const second = await createRecord(baseUrl, tableId, { [nameFieldId]: 'Two' });
      await drainOutbox(runtime);
      expect(
        (await readFormula(baseUrl, runtime.baseId.toString(), tableId, first.id))?.[formulaFieldId]
      ).toBe('ONE');
      expect(
        (await readFormula(baseUrl, runtime.baseId.toString(), tableId, second.id))?.[
          formulaFieldId
        ]
      ).toBe('TWO');

      const name = await physicalColumn(runtime.metaDb, nameFieldId);
      const note = await physicalColumn(runtime.metaDb, noteFieldId);
      const formula = await physicalColumn(runtime.metaDb, formulaFieldId);
      await sql`
        UPDATE ${sql.id(...name.tableName.split('.'))}
        SET ${sql.id(name.columnName)} = ${'Changed One'}
        WHERE __id = ${first.id}
      `.execute(runtime.dataDb);
      await sql`
        UPDATE ${sql.id(...name.tableName.split('.'))}
        SET ${sql.id(name.columnName)} = ${'Changed Two'}
        WHERE __id = ${second.id}
      `.execute(runtime.dataDb);

      triggerTable = name.tableName;
      const formulaColumn = formula.columnName.replaceAll('"', '""');
      await installUpdateTrigger(
        runtime.dataDb,
        triggerTable,
        `BEGIN IF OLD."__id" = '${second.id}' AND NEW."${formulaColumn}" IS DISTINCT FROM OLD."${formulaColumn}" THEN PERFORM pg_advisory_xact_lock(${ADVISORY_KEY}); END IF; RETURN NEW; END`
      );
      gate = acquirePauseGate(runtime);
      await gate.held;

      const controller = new AbortController();
      const fixture = await loadBackfillFixture(runtime, tableId);
      const context = { ...fixture.context, abortSignal: controller.signal };
      const running = fixture.backfill.executeSyncTables(context, {
        tables: [fixture.table],
        skipDistinctFilter: true,
        includeOneManyTwoWay: true,
        serializeWithWriters: true,
      });
      completion = running;
      await expect
        .poll(() => hasWaitingAdvisoryLock(runtime.dataDb), { timeout: 20_000, interval: 25 })
        .toBe(true);

      controller.abort();
      const settleTimeout = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => settleTimeout.resolve(false), 750);
      const settledWhileBlocked = await Promise.race([
        running.then(() => true),
        settleTimeout.promise,
      ]);
      clearTimeout(timer);
      // A statement already waiting on a lock cannot be interrupted by the
      // signal; the transaction must finish and then roll back atomically.
      expect(settledWhileBlocked).toBe(false);

      gate.release();
      await gate.transaction;
      gate = undefined;
      const result = await running;
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.code).toBe('computed.backfill_cancelled');
      }

      const firstFields = await readFormula(baseUrl, runtime.baseId.toString(), tableId, first.id);
      const secondFields = await readFormula(
        baseUrl,
        runtime.baseId.toString(),
        tableId,
        second.id
      );
      // The update statement was changing these rows inside its transaction;
      // cancellation rolls the whole transaction back, so neither row moves.
      expect(firstFields?.[formulaFieldId]).toBe('ONE');
      expect(secondFields?.[formulaFieldId]).toBe('TWO');
      expect(firstFields?.[nameFieldId]).toBe('Changed One');
      expect(secondFields?.[nameFieldId]).toBe('Changed Two');
      expect(await hasGrantedExclusiveLock(runtime.dataDb, triggerTable)).toBe(false);
      expect(await hasWaitingAdvisoryLock(runtime.dataDb)).toBe(false);

      await sql`
        UPDATE ${sql.id(...note.tableName.split('.'))}
        SET ${sql.id(note.columnName)} = ${'after cancel'}
        WHERE __id = ${second.id}
      `.execute(runtime.dataDb);
    } finally {
      gate?.release();
      await gate?.transaction.catch(() => undefined);
      await completion?.catch(() => undefined);
      if (triggerTable) {
        await dropUpdateTrigger(runtime.dataDb, triggerTable).catch(() => undefined);
      }
      await closeServer(server);
      await runtime.dispose();
    }
  }, 120_000);
});
