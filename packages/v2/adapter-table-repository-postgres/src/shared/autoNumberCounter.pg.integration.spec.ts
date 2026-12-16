/* eslint-disable @typescript-eslint/naming-convention */
import { randomUUID } from 'node:crypto';
import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DynamicDB } from '../record/query-builder';
import {
  allocateAutoNumbers,
  allocateAutoNumbersWithStatus,
  syncAutoNumberCounterFromTable,
} from './autoNumberCounter';
import { installAutoNumberCounterGlobals } from './installAutoNumberCounterGlobals';

const envDatabaseUrl = process.env.TEABLE_V2_TEST_DATABASE_URL;
const hasNativePostgresEnv = (() => {
  try {
    return (
      envDatabaseUrl != null &&
      ['postgres:', 'postgresql:'].includes(new URL(envDatabaseUrl).protocol)
    );
  } catch {
    return false;
  }
})();

const schema = `t8850_${randomUUID().replaceAll('-', '')}`;
const customDataSchema = `${schema}_data`;
const poolOptions = {
  connectionTimeoutMillis: 2_000,
  allowExitOnIdle: true,
} as const;

const createPhysicalTable = async (db: Kysely<DynamicDB>, tableName: string): Promise<string> => {
  const fullName = `${schema}.${tableName}`;
  await sql`
    CREATE TABLE ${sql.id(schema, tableName)} (
      "__id" text NOT NULL UNIQUE,
      "__auto_number" serial PRIMARY KEY
    )
  `.execute(db);
  return fullName;
};

const waitForBlockedByPid = async (
  db: Kysely<DynamicDB>,
  blockerPid: number,
  timeoutMs = 10_000
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await sql<{ pid: number }>`
      SELECT pid
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      LIMIT 1
    `.execute(db);
    const blockedPid = result.rows[0]?.pid;
    if (blockedPid !== undefined) {
      return Number(blockedPid);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for a backend blocked by pid ${blockerPid}`);
};

describe('autoNumberCounter native PostgreSQL concurrency & pool safety (T8850)', () => {
  let postgresContainer: StartedPostgreSqlContainer | undefined;
  let databaseUrl: string;
  let adminDb: Kysely<DynamicDB>;

  beforeAll(async () => {
    if (hasNativePostgresEnv && envDatabaseUrl) {
      databaseUrl = envDatabaseUrl;
    } else {
      postgresContainer = await new PostgreSqlContainer(
        process.env.TEABLE_V2_TEST_PG_IMAGE ?? 'postgres:16-alpine'
      ).start();
      databaseUrl = postgresContainer.getConnectionUri();
    }

    adminDb = await createV2PostgresDb<DynamicDB>({
      pg: { connectionString: databaseUrl, pool: { ...poolOptions, max: 6 } },
    });
    await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(adminDb);
    await sql`CREATE SCHEMA ${sql.id(customDataSchema)}`.execute(adminDb);
    await installAutoNumberCounterGlobals(adminDb);
  }, 120_000);

  afterAll(async () => {
    try {
      if (adminDb) {
        await sql`
          DELETE FROM "__auto_number_counter"
          WHERE split_part("table_name", '.', 1) = ${schema}
        `
          .execute(adminDb)
          .catch(() => undefined);
        await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(adminDb);
        await sql`DROP SCHEMA IF EXISTS ${sql.id(customDataSchema)} CASCADE`.execute(adminDb);
        await adminDb.destroy();
      }
    } finally {
      if (postgresContainer) {
        await postgresContainer.stop();
      }
    }
  });

  it('allocates in an independent short transaction so concurrent writes do not block on an open outer transaction', async () => {
    const tableName = await createPhysicalTable(adminDb, 'short_tx_table');

    let releaseOuterTx!: () => void;
    let notifyOuterAllocated!: (value: number) => void;
    const outerAllocated = new Promise<number>((resolve) => {
      notifyOuterAllocated = resolve;
    });
    const outerTxDone = adminDb.transaction().execute(async (trx1) => {
      const range1 = await allocateAutoNumbers(adminDb, trx1, tableName, 1);
      expect(range1).toEqual({ start: 1, end: 1 });
      notifyOuterAllocated(range1!.start);
      await new Promise<void>((done) => {
        releaseOuterTx = done;
      });
    });

    const first = await outerAllocated;
    expect(first).toBe(1);

    // While trx1 is still open and holding its connection, trx2 must immediately
    // allocate #2 and commit without waiting for trx1 to finish.
    const second = await adminDb.transaction().execute(async (trx2) => {
      const range2 = await allocateAutoNumbers(adminDb, trx2, tableName, 1);
      return range2?.start;
    });
    expect(second).toBe(2);

    releaseOuterTx();
    await outerTxDone;
  });

  it('hands out strictly contiguous disjoint numbers under parallel cold-start and warm-path contention', async () => {
    const tableName = await createPhysicalTable(adminDb, 'concurrent_table');

    const coldBatch = await Promise.all(
      Array.from({ length: 10 }, () => allocateAutoNumbers(adminDb, adminDb, tableName, 1))
    );
    const warmBatch = await Promise.all(
      Array.from({ length: 10 }, () => allocateAutoNumbers(adminDb, adminDb, tableName, 1))
    );

    const allNumbers = [...coldBatch, ...warmBatch]
      .map((r) => r?.start)
      .sort((a, b) => (a ?? 0) - (b ?? 0));

    expect(allNumbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('falls back safely to the active transaction on a max=1 pool without self-deadlocking', async () => {
    const tableName = await createPhysicalTable(adminDb, 'single_conn_table');
    const singleConnDb = await createV2PostgresDb<DynamicDB>({
      pg: { connectionString: databaseUrl, pool: { ...poolOptions, max: 1 } },
    });
    try {
      const allocated = await singleConnDb.transaction().execute(async (trx) => {
        const r1 = await allocateAutoNumbers(singleConnDb, trx, tableName, 1);
        const r2 = await allocateAutoNumbers(singleConnDb, trx, tableName, 2);
        await sql`
          INSERT INTO ${sql.id(schema, 'single_conn_table')} ("__id", "__auto_number")
          VALUES ('recSingle1', 1), ('recSingle2', 2), ('recSingle3', 3)
        `.execute(trx);
        await syncAutoNumberCounterFromTable(singleConnDb, trx, tableName);
        return [r1, r2];
      });
      expect(allocated).toEqual([
        { start: 1, end: 1 },
        { start: 2, end: 3 },
      ]);
    } finally {
      await singleConnDb.destroy();
    }
  });

  it('resolves custom BYODB schemas via withSchema inside open transactions and degrades gracefully before counter migration', async () => {
    const tableName = await createPhysicalTable(adminDb, 'byodb_scoped_table');
    const scopedDb = await createV2PostgresDb<DynamicDB>({
      pg: {
        connectionString: databaseUrl,
        schema: customDataSchema,
        pool: { ...poolOptions, max: 5 },
      },
    });
    try {
      // Before migration installs __auto_number_counter in customDataSchema,
      // allocation returns undefined without aborting the active transaction.
      const beforeMigration = await scopedDb.transaction().execute(async (trx) => {
        const allocated = await allocateAutoNumbers(scopedDb, trx, tableName, 1);
        const probe = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(trx);
        return { allocated, ok: probe.rows[0]?.ok };
      });
      expect(beforeMigration).toEqual({ allocated: undefined, ok: 1 });

      // Install the counter table inside customDataSchema and verify independent short-tx
      // allocation inside open transactions on the withSchema handle.
      await sql`
        CREATE TABLE ${sql.id(customDataSchema, '__auto_number_counter')} (
          "table_name" TEXT PRIMARY KEY,
          "last_value" BIGINT NOT NULL DEFAULT 0,
          "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `.execute(adminDb);

      let releaseScopedTx!: () => void;
      let notifyScopedAllocated!: (value: number) => void;
      const scopedAllocated = new Promise<number>((resolve) => {
        notifyScopedAllocated = resolve;
      });
      const scopedTxDone = scopedDb.transaction().execute(async (trx1) => {
        const range1 = await allocateAutoNumbers(scopedDb, trx1, tableName, 1);
        expect(range1).toEqual({ start: 1, end: 1 });
        notifyScopedAllocated(range1!.start);
        await new Promise<void>((done) => {
          releaseScopedTx = done;
        });
      });

      expect(await scopedAllocated).toBe(1);

      const second = await scopedDb.transaction().execute(async (trx2) => {
        return allocateAutoNumbers(scopedDb, trx2, tableName, 2);
      });
      expect(second).toEqual({ start: 2, end: 3 });

      releaseScopedTx();
      await scopedTxDone;

      const stored = await sql<{ last_value: string }>`
        SELECT "last_value"::text AS last_value
        FROM ${sql.id(customDataSchema, '__auto_number_counter')}
        WHERE "table_name" = ${tableName}
      `.execute(adminDb);
      expect(stored.rows[0]?.last_value).toBe('3');
    } finally {
      await scopedDb.destroy();
    }
  });

  it('reconciles a concurrent DEFAULT insert committed while V2 waits on the counter row lock (default and BYODB schemas)', async () => {
    const runSynchronizedInterleaving = async (params: {
      tableBaseName: string;
      v2Db: Kysely<DynamicDB>;
      counterSchema?: string;
    }) => {
      const { tableBaseName, v2Db, counterSchema } = params;
      const tableName = await createPhysicalTable(adminDb, tableBaseName);
      const counterTableRef = counterSchema
        ? sql.id(counterSchema, '__auto_number_counter')
        : sql.id('__auto_number_counter');

      // 1. Seed row #1 so table, counter, and underlying sequence all sit at 1.
      const firstRange = await v2Db.transaction().execute(async (trx) => {
        const allocated = await allocateAutoNumbers(v2Db, trx, tableName, 1);
        expect(allocated).toEqual({ start: 1, end: 1 });
        await sql`
          INSERT INTO ${sql.id(schema, tableBaseName)} ("__id", "__auto_number")
          VALUES ('recInitial1', ${allocated!.start})
        `.execute(trx);
        return allocated;
      });
      expect(firstRange).toEqual({ start: 1, end: 1 });

      // 2. Hold the table's counter row with FOR UPDATE in a separate transaction.
      let releaseHolder!: () => void;
      let notifyHolderLocked!: (pid: number) => void;
      const holderLocked = new Promise<number>((resolve) => {
        notifyHolderLocked = resolve;
      });
      const holderDone = adminDb.transaction().execute(async (holderTrx) => {
        const pidRes = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(
          holderTrx
        );
        await sql`
          SELECT "last_value"
          FROM ${counterTableRef}
          WHERE "table_name" = ${tableName}
          FOR UPDATE
        `.execute(holderTrx);
        notifyHolderLocked(Number(pidRes.rows[0]!.pid));
        await new Promise<void>((done) => {
          releaseHolder = done;
        });
      });

      const holderPid = await holderLocked;
      let v2Result: { allocated: { start: number; end: number } | undefined } | undefined;

      try {
        // 3. Start V2 allocation + insert and confirm via pg_blocking_pids it is waiting on the counter lock.
        const v2Promise = v2Db.transaction().execute(async (v2Trx) => {
          const allocated = await allocateAutoNumbers(v2Db, v2Trx, tableName, 1);
          await sql`
            INSERT INTO ${sql.id(schema, tableBaseName)} ("__id", "__auto_number")
            VALUES ('recV2AfterLock', ${allocated!.start})
          `.execute(v2Trx);
          return { allocated };
        });

        await waitForBlockedByPid(adminDb, holderPid);

        // 4. Commit a legacy DEFAULT insert on a separate connection -> receives 2.
        const legacyInserted = await sql<{ auto_number: number }>`
          INSERT INTO ${sql.id(schema, tableBaseName)} ("__id")
          VALUES ('recLegacyDefault2')
          RETURNING "__auto_number" AS auto_number
        `.execute(adminDb);
        expect(Number(legacyInserted.rows[0]?.auto_number)).toBe(2);

        // 5. Release the counter lock -> V2 must reconcile without 23505 and allocate 3 on first attempt.
        releaseHolder();
        await holderDone;
        v2Result = await v2Promise;
      } finally {
        releaseHolder?.();
        await holderDone.catch(() => undefined);
      }

      expect(v2Result?.allocated).toEqual({ start: 3, end: 3 });

      const rows = await sql<{ id: string; auto_number: number }>`
        SELECT "__id" AS id, "__auto_number" AS auto_number
        FROM ${sql.id(schema, tableBaseName)}
        ORDER BY "__auto_number" ASC
      `.execute(adminDb);
      expect(rows.rows.map((r) => Number(r.auto_number))).toEqual([1, 2, 3]);

      // Preserve deleted-tail protection and immunity to +32 sequence jumps afterward.
      await sql`
        DELETE FROM ${sql.id(schema, tableBaseName)}
        WHERE "__auto_number" = 3
      `.execute(adminDb);
      const afterDelete = await allocateAutoNumbers(v2Db, v2Db, tableName, 1);
      expect(afterDelete).toEqual({ start: 4, end: 4 });

      const seqRes = await sql<{ seq_name: string }>`
        SELECT pg_get_serial_sequence(${`"${schema}"."${tableBaseName}"`}, '__auto_number') AS seq_name
      `.execute(adminDb);
      await sql`SELECT setval(${seqRes.rows[0]!.seq_name}, 36::bigint, true)`.execute(adminDb);
      const afterJump = await allocateAutoNumbers(v2Db, v2Db, tableName, 1);
      expect(afterJump).toEqual({ start: 5, end: 5 });
    };

    // Default public schema storage
    await runSynchronizedInterleaving({
      tableBaseName: 'interleaved_default_storage',
      v2Db: adminDb,
    });

    // BYODB custom data schema via withSchema
    const byodbDb = await createV2PostgresDb<DynamicDB>({
      pg: {
        connectionString: databaseUrl,
        schema: customDataSchema,
        pool: { ...poolOptions, max: 6 },
      },
    });
    try {
      await sql`
        CREATE TABLE IF NOT EXISTS ${sql.id(customDataSchema, '__auto_number_counter')} (
          "table_name" TEXT PRIMARY KEY,
          "last_value" BIGINT NOT NULL DEFAULT 0,
          "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `.execute(adminDb);

      await runSynchronizedInterleaving({
        tableBaseName: 'interleaved_byodb_storage',
        v2Db: byodbDb,
        counterSchema: customDataSchema,
      });
    } finally {
      await byodbDb.destroy();
    }
  });

  it('keeps sequence floor strictly monotonic under parallel single + batch allocations and leaves steady-state conflict bound undefined', async () => {
    const tableName = await createPhysicalTable(adminDb, 'monotonic_seq_floor');

    // Sequential steady-state single allocations must observe sequenceConflictUpperBound === undefined.
    const seq1 = await allocateAutoNumbersWithStatus(adminDb, adminDb, tableName, 1);
    const seq2 = await allocateAutoNumbersWithStatus(adminDb, adminDb, tableName, 1);
    expect(seq1).toEqual({ start: 1, end: 1, sequenceConflictUpperBound: undefined });
    expect(seq2).toEqual({ start: 2, end: 2, sequenceConflictUpperBound: undefined });

    // Interleave parallel single (count=1) and large batch (count=50) allocations concurrently.
    const sizes = [1, 50, 1, 50, 1, 50, 1, 50, 1, 50];
    const results = await Promise.all(
      sizes.map((size) => allocateAutoNumbersWithStatus(adminDb, adminDb, tableName, size))
    );

    const assigned = new Set<number>();
    for (const res of results) {
      expect(res).toBeDefined();
      for (let v = res!.start; v <= res!.end; v += 1) {
        expect(assigned.has(v)).toBe(false);
        assigned.add(v);
      }
    }
    const expectedTotal = 2 + sizes.reduce((acc, n) => acc + n, 0);
    expect(assigned.size).toBe(expectedTotal - 2);

    // Underlying sequence must never regress below the highest allocated number.
    const seqState = await sql<{ seq_last: string | null }>`
      SELECT pg_sequence_last_value(
        pg_get_serial_sequence(${`"${schema}"."monotonic_seq_floor"`}, '__auto_number')::regclass
      )::text AS seq_last
    `.execute(adminDb);
    expect(Number(seqState.rows[0]?.seq_last ?? 0)).toBeGreaterThanOrEqual(expectedTotal);
  });
});
