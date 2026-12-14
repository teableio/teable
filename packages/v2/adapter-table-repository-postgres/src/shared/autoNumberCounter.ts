/* eslint-disable @typescript-eslint/naming-convention */
import {
  tryAcquirePostgresPoolShortTxSlot,
  type PostgresShortTxSlotRelease,
} from '@teable/v2-adapter-db-postgres-shared';
import { sql, type Kysely, type Transaction } from 'kysely';

import type { DynamicDB } from '../record/query-builder';
import { AUTO_NUMBER_COUNTER_TABLE } from './autoNumberCounterGlobalsSql';
import {
  resolveTableName,
  splitSchemaQualifiedTableName,
  toQualifiedIdentifierLiteral,
} from './sqlIdentifiers';

export type AllocatedAutoNumberRange = {
  readonly start: number;
  readonly end: number;
};

export type AllocatedAutoNumberResult = AllocatedAutoNumberRange & {
  /**
   * Highest `__auto_number` inside `[start..end]` that could possibly have been
   * claimed by an uncommitted concurrent `DEFAULT nextval(...)` writer before
   * our sequence floor advance completed. `undefined` when the sequence was
   * strictly below `start` and advanced atomically to `end` with zero concurrent
   * `nextval()` interleaving.
   */
  readonly sequenceConflictUpperBound: number | undefined;
};

export type AutoNumberPrimaryKeyViolation = {
  readonly isAutoNumberPkViolation: boolean;
  readonly conflictingValue?: number;
};

type SequenceFloorAdvanceResult = {
  readonly previousLastValue: number | null;
  readonly updatedLastValue: number | null;
  readonly concurrentNextvalObserved: boolean;
  readonly usedNonAtomicSetval: boolean;
};

const MAX_COUNTER_CONFLICT_RETRIES = 16;
const MAX_ATOMIC_NEXTVAL_ADVANCE_GAP = 10_000;
const SHORT_TX_COUNTER_LOCK_TIMEOUT = '2000ms';
const PG_LOCK_NOT_AVAILABLE = '55P03';
const PG_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

type CounterExecutionHandle = {
  readonly db: Kysely<DynamicDB>;
  readonly usingOpenTx: boolean;
  readonly release?: PostgresShortTxSlotRelease;
};

const counterTablePresentCache = new WeakMap<object, boolean>();
const pgliteEngineCache = new WeakMap<object, boolean>();
const txTouchedCounterTables = new WeakMap<object, Set<string>>();

const isTruthySqlFlag = (value: unknown): boolean => value === true || value === 't';

const isOpenTransaction = (db: Kysely<DynamicDB>): boolean =>
  (db as Transaction<DynamicDB>).isTransaction === true;

const markTxTouchedCounterTable = (txDb: Kysely<DynamicDB>, counterKey: string): void => {
  let touched = txTouchedCounterTables.get(txDb);
  if (!touched) {
    touched = new Set<string>();
    txTouchedCounterTables.set(txDb, touched);
  }
  touched.add(counterKey);
};

export const normalizeAutoNumberCounterKey = (tableName: string): string => {
  const { schemaName, plainTableName } = splitSchemaQualifiedTableName(tableName);
  return schemaName ? `${schemaName}.${plainTableName}` : `public.${plainTableName}`;
};

const toPhysicalTableRef = (tableName: string) =>
  sql.raw(toQualifiedIdentifierLiteral(tableName));

const resolveCounterTableName = (db: Kysely<DynamicDB>): string =>
  resolveTableName(db, AUTO_NUMBER_COUNTER_TABLE);

const hasAutoNumberCounterTable = async (
  nonTxDb: Kysely<DynamicDB>,
  probeDb: Kysely<DynamicDB>
): Promise<boolean> => {
  if (counterTablePresentCache.get(nonTxDb) === true) {
    return true;
  }

  const counterTableName = resolveCounterTableName(probeDb);
  const result = await sql<{ present: boolean | string }>`
    SELECT to_regclass(${counterTableName}) IS NOT NULL AS present
  `.execute(probeDb);

  const present = isTruthySqlFlag(result.rows[0]?.present);
  if (present) {
    counterTablePresentCache.set(nonTxDb, true);
  }
  return present;
};

const isPgliteEngineCached = async (
  nonTxDb: Kysely<DynamicDB>,
  probeDb: Kysely<DynamicDB>
): Promise<boolean> => {
  const cached = pgliteEngineCache.get(nonTxDb);
  if (cached !== undefined) {
    return cached;
  }

  const result = await sql<{ version: string }>`SELECT version()`.execute(probeDb);
  const isPglite = /pglite|emscripten|emcc/i.test(result.rows[0]?.version ?? '');
  pgliteEngineCache.set(nonTxDb, isPglite);
  return isPglite;
};

const acquireCounterExecutionHandle = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  counterKey: string
): Promise<CounterExecutionHandle> => {
  const inOpenTx = isOpenTransaction(txDb);
  if (!inOpenTx) {
    return { db: txDb, usingOpenTx: false };
  }

  if (nonTxDb === txDb || txTouchedCounterTables.get(txDb)?.has(counterKey)) {
    return { db: txDb, usingOpenTx: true };
  }

  if (await isPgliteEngineCached(nonTxDb, txDb)) {
    return { db: txDb, usingOpenTx: true };
  }

  // Acquire an atomic short-tx slot with reserved pool headroom; fail closed to
  // txDb on max=1, saturated, or unregistered pools to prevent self-deadlock.
  const release = tryAcquirePostgresPoolShortTxSlot(nonTxDb);
  if (!release) {
    return { db: txDb, usingOpenTx: true };
  }

  return { db: nonTxDb, usingOpenTx: false, release };
};

const readCurrentTableMaxAutoNumber = async (
  txDb: Kysely<DynamicDB>,
  tableName: string
): Promise<number> => {
  const result = await sql<{ max_val: number | string | bigint | null }>`
    SELECT COALESCE(MAX("__auto_number"), 0) AS max_val
    FROM ${toPhysicalTableRef(tableName)}
  `.execute(txDb);
  return Number(result.rows[0]?.max_val ?? 0);
};

const hasExistingAutoNumberInRange = async (
  txDb: Kysely<DynamicDB>,
  tableName: string,
  start: number,
  end: number
): Promise<boolean> => {
  const result = await sql<{ present: number }>`
    SELECT 1 AS present
    FROM ${toPhysicalTableRef(tableName)}
    WHERE "__auto_number" >= ${start}::bigint
      AND "__auto_number" <= ${end}::bigint
    LIMIT 1
  `.execute(txDb);
  return result.rows.length > 0;
};

export const advanceUnderlyingSequenceFloor = async (
  db: Kysely<DynamicDB>,
  qualifiedTableLiteral: string,
  floorValue: number
): Promise<SequenceFloorAdvanceResult> => {
  if (floorValue <= 0) {
    return {
      previousLastValue: null,
      updatedLastValue: null,
      concurrentNextvalObserved: false,
      usedNonAtomicSetval: false,
    };
  }
  const result = await sql<{
    prev_last_value: number | string | bigint | null;
    updated_last_value: number | string | bigint | null;
    step_count: number | string | bigint | null;
    used_setval: boolean | string;
  }>`
    WITH RECURSIVE seq AS (
      SELECT pg_get_serial_sequence(${qualifiedTableLiteral}, '__auto_number') AS seq_name
    ),
    cur AS MATERIALIZED (
      SELECT
        seq.seq_name,
        CASE
          WHEN seq.seq_name IS NULL THEN NULL
          ELSE COALESCE(pg_sequence_last_value(seq.seq_name::regclass), 0)
        END AS prev_last_value
      FROM seq
    ),
    adv(val, steps) AS (
      SELECT nextval(cur.seq_name::regclass), 1::bigint
      FROM cur
      WHERE cur.seq_name IS NOT NULL
        AND cur.prev_last_value < ${floorValue}::bigint
        AND (${floorValue}::bigint - cur.prev_last_value) <= ${MAX_ATOMIC_NEXTVAL_ADVANCE_GAP}::bigint
      UNION ALL
      SELECT nextval(cur.seq_name::regclass), adv.steps + 1
      FROM adv
      CROSS JOIN cur
      WHERE adv.val < ${floorValue}::bigint
        AND adv.steps < (${floorValue}::bigint - cur.prev_last_value)
    ),
    adv_agg AS (
      SELECT MAX(val) AS max_val, COUNT(*)::bigint AS step_count
      FROM adv
    )
    SELECT
      cur.prev_last_value,
      CASE
        WHEN cur.seq_name IS NULL OR cur.prev_last_value >= ${floorValue}::bigint THEN NULL
        WHEN (${floorValue}::bigint - cur.prev_last_value) <= ${MAX_ATOMIC_NEXTVAL_ADVANCE_GAP}::bigint THEN adv_agg.max_val
        ELSE (
          SELECT setval(
            locked.seq_name::regclass,
            GREATEST(${floorValue}::bigint, COALESCE(pg_sequence_last_value(locked.seq_name::regclass), 0)),
            true
          )
          FROM (
            SELECT cur.seq_name, pg_advisory_xact_lock(hashtextextended(cur.seq_name, 0)) AS _lock
            OFFSET 0
          ) AS locked
        )
      END AS updated_last_value,
      adv_agg.step_count,
      (
        cur.seq_name IS NOT NULL
        AND cur.prev_last_value < ${floorValue}::bigint
        AND (${floorValue}::bigint - cur.prev_last_value) > ${MAX_ATOMIC_NEXTVAL_ADVANCE_GAP}::bigint
      ) AS used_setval
    FROM cur
    CROSS JOIN adv_agg
  `.execute(db);
  const row = result.rows[0];
  const previousLastValue = row?.prev_last_value == null ? null : Number(row.prev_last_value);
  const updatedLastValue = row?.updated_last_value == null ? null : Number(row.updated_last_value);
  const stepCount = row?.step_count == null ? 0 : Number(row.step_count);
  const usedNonAtomicSetval = isTruthySqlFlag(row?.used_setval);
  const expectedSteps =
    previousLastValue !== null &&
    previousLastValue < floorValue &&
    !usedNonAtomicSetval
      ? floorValue - previousLastValue
      : 0;
  const concurrentNextvalObserved =
    expectedSteps > 0 &&
    ((updatedLastValue !== null && updatedLastValue > floorValue) || stepCount < expectedSteps);

  return {
    previousLastValue,
    updatedLastValue,
    concurrentNextvalObserved,
    usedNonAtomicSetval,
  };
};

const executeCounterIncrementOnDb = async (
  counterDb: Kysely<DynamicDB>,
  counterKey: string,
  tableMax: number,
  count: number,
  applyShortTxLockTimeout: boolean
): Promise<number> => {
  const counterTableRef = sql.raw(resolveCounterTableName(counterDb));

  // Keep nonTxDb strictly scoped to "__auto_number_counter" (never locking the
  // table's sequence on a second connection while txDb holds AccessShareLock on
  // the table, avoiding cross-connection lock inversion with TableMoveService / DROP TABLE).
  // When borrowing nonTxDb while txDb is an open transaction, apply a statement-local
  // lock_timeout so any cross-connection lock cycle falls back to txDb where PostgreSQL's
  // native deadlock detector can break it instead of hanging until statement_timeout.
  const updated = applyShortTxLockTimeout
    ? await sql<{ last_value: number | string | bigint }>`
        WITH lock_guard AS MATERIALIZED (
          SELECT set_config('lock_timeout', ${SHORT_TX_COUNTER_LOCK_TIMEOUT}, true) AS applied
        )
        UPDATE ${counterTableRef}
        SET "last_value" = GREATEST("last_value", ${tableMax}::bigint) + ${count}::bigint,
            "updated_at" = now()
        FROM lock_guard
        WHERE "table_name" = ${counterKey}
          AND lock_guard.applied IS NOT NULL
        RETURNING "last_value"
      `.execute(counterDb)
    : await sql<{ last_value: number | string | bigint }>`
        UPDATE ${counterTableRef}
        SET "last_value" = GREATEST("last_value", ${tableMax}::bigint) + ${count}::bigint,
            "updated_at" = now()
        WHERE "table_name" = ${counterKey}
        RETURNING "last_value"
      `.execute(counterDb);

  const fastRow = updated.rows[0];
  if (fastRow) {
    return Number(fastRow.last_value);
  }

  // Slow path: first allocation for this table; atomically seed & advance under row lock.
  const seeded = applyShortTxLockTimeout
    ? await sql<{ last_value: number | string | bigint }>`
        WITH lock_guard AS MATERIALIZED (
          SELECT set_config('lock_timeout', ${SHORT_TX_COUNTER_LOCK_TIMEOUT}, true) AS applied
        )
        INSERT INTO ${counterTableRef} AS c ("table_name", "last_value", "updated_at")
        SELECT ${counterKey}, ${tableMax}::bigint + ${count}::bigint, now()
        FROM lock_guard
        WHERE lock_guard.applied IS NOT NULL
        ON CONFLICT ("table_name") DO UPDATE
        SET "last_value" = GREATEST(c."last_value", ${tableMax}::bigint) + ${count}::bigint,
            "updated_at" = now()
        RETURNING "last_value"
      `.execute(counterDb)
    : await sql<{ last_value: number | string | bigint }>`
        INSERT INTO ${counterTableRef} AS c ("table_name", "last_value", "updated_at")
        VALUES (${counterKey}, ${tableMax}::bigint + ${count}::bigint, now())
        ON CONFLICT ("table_name") DO UPDATE
        SET "last_value" = GREATEST(c."last_value", ${tableMax}::bigint) + ${count}::bigint,
            "updated_at" = now()
        RETURNING "last_value"
      `.execute(counterDb);

  const seededRow = seeded.rows[0];
  if (!seededRow) {
    throw new Error(`Failed to allocate auto numbers for "${counterKey}"`);
  }
  return Number(seededRow.last_value);
};

const incrementAutoNumberCounter = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  counterKey: string,
  tableMax: number,
  count: number
): Promise<number> => {
  const handle = await acquireCounterExecutionHandle(nonTxDb, txDb, counterKey);
  const { db: counterDb, usingOpenTx, release } = handle;
  const borrowedNonTxWhileOpenTx = !usingOpenTx && isOpenTransaction(txDb);
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      release?.();
    }
  };

  try {
    const end = await executeCounterIncrementOnDb(
      counterDb,
      counterKey,
      tableMax,
      count,
      borrowedNonTxWhileOpenTx
    );
    if (usingOpenTx) {
      markTxTouchedCounterTable(txDb, counterKey);
    }
    return end;
  } catch (error) {
    if (borrowedNonTxWhileOpenTx && extractPgErrorObject(error)?.code === PG_LOCK_NOT_AVAILABLE) {
      // Release the borrowed nonTxDb slot before falling back to txDb so any
      // cross-connection cycle becomes single-tx detectable by PostgreSQL.
      releaseOnce();
      const end = await executeCounterIncrementOnDb(txDb, counterKey, tableMax, count, false);
      markTxTouchedCounterTable(txDb, counterKey);
      return end;
    }
    throw error;
  } finally {
    releaseOnce();
  }
};

const extractPgErrorObject = (
  error: unknown
): { code?: string; detail?: string; constraint?: string } | undefined => {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    const record = candidate as Record<string, unknown>;
    if (typeof record.code === 'string' && PG_SQLSTATE_PATTERN.test(record.code)) {
      return {
        code: record.code,
        detail: typeof record.detail === 'string' ? record.detail : undefined,
        constraint: typeof record.constraint === 'string' ? record.constraint : undefined,
      };
    }
    if (record.cause) {
      pending.push(record.cause);
    }
  }
  return undefined;
};

/**
 * Parses a PostgreSQL SQLSTATE 23505 unique violation to determine whether it
 * occurred on the physical table's `"__auto_number"` primary key and (when
 * available in `detail`) which `__auto_number` value collided.
 */
export const parseAutoNumberPrimaryKeyViolation = (
  error: unknown
): AutoNumberPrimaryKeyViolation => {
  const pgError = extractPgErrorObject(error);
  if (!pgError || pgError.code !== '23505') {
    return { isAutoNumberPkViolation: false };
  }

  if (pgError.detail) {
    // Matches both English ("Key (__auto_number)=(2) already exists.") and
    // localized PostgreSQL detail formats that include `(<col>)=(<val>)`.
    const match = /\((?:"([^"]+)"|([^()]+))\)=\(([^)]+)\)/.exec(pgError.detail);
    const column = match?.[1] ?? match?.[2];
    if (column) {
      if (column !== '__auto_number') {
        return { isAutoNumberPkViolation: false };
      }
      const rawVal = match?.[3]?.trim();
      const parsedValue = rawVal && /^-?\d+$/.test(rawVal) ? Number(rawVal) : undefined;
      return {
        isAutoNumberPkViolation: true,
        conflictingValue:
          parsedValue !== undefined && Number.isSafeInteger(parsedValue) ? parsedValue : undefined,
      };
    }
  }

  if (pgError.constraint && pgError.constraint.endsWith('_pkey')) {
    return { isAutoNumberPkViolation: true };
  }

  return { isAutoNumberPkViolation: false };
};

/**
 * Returns true when `error` is a PostgreSQL SQLSTATE 23505 unique violation on
 * the physical table's `"__auto_number"` primary key (and not on `__id` or a
 * user-defined unique field constraint).
 */
export const isAutoNumberPrimaryKeyViolation = (error: unknown): boolean =>
  parseAutoNumberPrimaryKeyViolation(error).isAutoNumberPkViolation;

/**
 * Allocates a contiguous range of `__auto_number` values `[start..end]` from the
 * durable data-plane counter table `"__auto_number_counter"` along with whether
 * the underlying serial sequence was already at or above `start` prior to floor
 * advancement.
 *
 * Uses an independent autocommit statement on `nonTxDb` whenever an atomic
 * pool headroom slot is available so the single-row counter lock is held for
 * sub-millisecond duration instead of spanning the caller's full record +
 * computed transaction.
 *
 * Reads `MAX(__auto_number)` on `txDb` (O(log N) rightmost primary-key index
 * lookup, safe for uncommitted tables created in the same transaction) so:
 * - Uninitialized legacy tables seed from `MAX(__auto_number)` instead of an
 *   already-jumped Aurora sequence (eliminating the first +32 jump immediately).
 * - Deleted tail numbers are never reused once the counter row exists because
 *   `GREATEST("last_value", tableMax)` preserves the monotonic watermark.
 *
 * After releasing the counter row lock, monotonically advances the table's
 * underlying serial sequence on `txDb` only when `pg_sequence_last_value < end`
 * (zero writes when Aurora's sequence is already ahead), then verifies against
 * a fresh `READ COMMITTED` PK range lookup (`WHERE "__auto_number" BETWEEN start AND end`)
 * that no concurrent `DEFAULT nextval(...)` / raw SQL writer committed a row
 * into `[start..end]` while waiting on the counter lock or before the sequence
 * floor advanced. If a committed conflict is observed, re-allocates above the
 * updated `tableMax`.
 *
 * Returns `undefined` when `"__auto_number_counter"` has not been migrated yet
 * (graceful fallback to PostgreSQL `DEFAULT nextval(...)` during rolling deploy).
 */
export const allocateAutoNumbersWithStatus = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  tableName: string,
  count: number
): Promise<AllocatedAutoNumberResult | undefined> => {
  if (count <= 0) {
    return undefined;
  }

  if (!(await hasAutoNumberCounterTable(nonTxDb, txDb))) {
    return undefined;
  }

  const counterKey = normalizeAutoNumberCounterKey(tableName);
  const qualifiedLiteral = toQualifiedIdentifierLiteral(tableName);

  for (let attempt = 0; attempt < MAX_COUNTER_CONFLICT_RETRIES; attempt += 1) {
    // Read current PK max on txDb (visible for uncommitted tables, ~0.02ms index-only lookup).
    const tableMax = await readCurrentTableMaxAutoNumber(txDb, tableName);

    const end = await incrementAutoNumberCounter(nonTxDb, txDb, counterKey, tableMax, count);
    const start = end - count + 1;

    // Advance the underlying serial sequence floor monotonically on txDb (after the
    // counter row lock and short-tx pool slot are released) so subsequent raw SQL /
    // rolling-deploy old pods / rollbacks calling DEFAULT nextval(...) cannot claim
    // any number inside [start..end].
    const seqFloor = await advanceUnderlyingSequenceFloor(txDb, qualifiedLiteral, end);

    // Re-verify against a fresh READ COMMITTED snapshot on txDb: if a concurrent
    // DEFAULT nextval(...) insert committed a value in [start..end] while we waited
    // on the counter row lock or before the sequence floor advanced, re-allocate
    // above the updated tableMax without colliding. Disjoint V2 writers never match
    // this exact range, so normal parallel V2 creates stay strictly contiguous.
    if (await hasExistingAutoNumberInRange(txDb, tableName, start, end)) {
      continue;
    }

    let sequenceConflictUpperBound: number | undefined;
    if (seqFloor.usedNonAtomicSetval || seqFloor.concurrentNextvalObserved) {
      sequenceConflictUpperBound = end;
    } else if (seqFloor.previousLastValue !== null && seqFloor.previousLastValue >= start) {
      // The sequence was already at previousLastValue >= start before our call, so no
      // concurrent DEFAULT nextval() could have claimed any value > previousLastValue
      // within [start..end].
      sequenceConflictUpperBound = Math.min(end, seqFloor.previousLastValue);
    }

    return { start, end, sequenceConflictUpperBound };
  }

  throw new Error(
    `Failed to allocate conflict-free auto numbers for "${counterKey}" after ${MAX_COUNTER_CONFLICT_RETRIES} attempts`
  );
};

export const allocateAutoNumbers = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  tableName: string,
  count: number
): Promise<AllocatedAutoNumberRange | undefined> => {
  const allocated = await allocateAutoNumbersWithStatus(nonTxDb, txDb, tableName, count);
  return allocated ? { start: allocated.start, end: allocated.end } : undefined;
};

const executeCounterSyncOnDb = async (
  counterDb: Kysely<DynamicDB>,
  counterKey: string,
  minValue: number,
  applyShortTxLockTimeout: boolean
): Promise<void> => {
  const counterTableRef = sql.raw(resolveCounterTableName(counterDb));
  if (applyShortTxLockTimeout) {
    await sql`
      WITH lock_guard AS MATERIALIZED (
        SELECT set_config('lock_timeout', ${SHORT_TX_COUNTER_LOCK_TIMEOUT}, true) AS applied
      )
      INSERT INTO ${counterTableRef} AS c ("table_name", "last_value", "updated_at")
      SELECT ${counterKey}, ${minValue}::bigint, now()
      FROM lock_guard
      WHERE lock_guard.applied IS NOT NULL
      ON CONFLICT ("table_name") DO UPDATE
      SET "last_value" = GREATEST(c."last_value", EXCLUDED."last_value"),
          "updated_at" = now()
    `.execute(counterDb);
    return;
  }

  await sql`
    INSERT INTO ${counterTableRef} AS c ("table_name", "last_value", "updated_at")
    VALUES (${counterKey}, ${minValue}::bigint, now())
    ON CONFLICT ("table_name") DO UPDATE
    SET "last_value" = GREATEST(c."last_value", EXCLUDED."last_value"),
        "updated_at" = now()
  `.execute(counterDb);
};

/**
 * Advances `"__auto_number_counter"` to at least `minValue` (never regresses).
 */
export const syncAutoNumberCounterValue = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  tableName: string,
  minValue: number
): Promise<void> => {
  if (minValue <= 0) {
    return;
  }

  if (!(await hasAutoNumberCounterTable(nonTxDb, txDb))) {
    return;
  }

  const counterKey = normalizeAutoNumberCounterKey(tableName);
  const handle = await acquireCounterExecutionHandle(nonTxDb, txDb, counterKey);
  const { db: counterDb, usingOpenTx, release } = handle;
  const borrowedNonTxWhileOpenTx = !usingOpenTx && isOpenTransaction(txDb);
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      release?.();
    }
  };

  try {
    await executeCounterSyncOnDb(counterDb, counterKey, minValue, borrowedNonTxWhileOpenTx);
    if (usingOpenTx) {
      markTxTouchedCounterTable(txDb, counterKey);
    }
  } catch (error) {
    if (borrowedNonTxWhileOpenTx && extractPgErrorObject(error)?.code === PG_LOCK_NOT_AVAILABLE) {
      releaseOnce();
      await executeCounterSyncOnDb(txDb, counterKey, minValue, false);
      markTxTouchedCounterTable(txDb, counterKey);
      return;
    }
    throw error;
  } finally {
    releaseOnce();
  }
};

/**
 * Synchronizes `"__auto_number_counter"` after explicit `__auto_number` writes
 * (e.g. restore/undo). Reads `MAX(__auto_number)` on `txDb` so an unseeded
 * legacy table can never be under-seeded by restoring a lower record number.
 */
export const syncAutoNumberCounterFromTable = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  tableName: string
): Promise<void> => {
  if (!(await hasAutoNumberCounterTable(nonTxDb, txDb))) {
    return;
  }

  const tableMax = await readCurrentTableMaxAutoNumber(txDb, tableName);
  if (tableMax <= 0) {
    return;
  }

  await syncAutoNumberCounterValue(nonTxDb, txDb, tableName, tableMax);
};

/**
 * Removes a table's counter row inside the permanent-drop transaction so
 * dropped physical table names do not leave orphan rows or collide on later
 * table moves into the same base.
 */
export const deleteAutoNumberCounter = async (
  nonTxDb: Kysely<DynamicDB>,
  txDb: Kysely<DynamicDB>,
  tableName: string
): Promise<void> => {
  if (!(await hasAutoNumberCounterTable(nonTxDb, txDb))) {
    return;
  }

  const counterKey = normalizeAutoNumberCounterKey(tableName);
  const counterTableRef = sql.raw(resolveCounterTableName(txDb));
  await sql`
    DELETE FROM ${counterTableRef}
    WHERE "table_name" = ${counterKey}
  `.execute(txDb);
  if (isOpenTransaction(txDb)) {
    markTxTouchedCounterTable(txDb, counterKey);
  }
};
