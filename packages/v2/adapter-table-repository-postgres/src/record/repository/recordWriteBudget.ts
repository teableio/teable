import * as core from '@teable/v2-core';
import type { DomainError } from '@teable/v2-core';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import type { DynamicDB } from '../query-builder';

const PG_LOCK_NOT_AVAILABLE = '55P03';
const PG_QUERY_CANCELED = '57014';

/**
 * Bounds of a bounded record write (`UpdateOptions.boundedWrite`,
 * `DeleteManyOptions.boundedWrite`): applied around its locking and rewriting
 * statements only, so other work in the same transaction keeps its own limits.
 */
export interface IBoundedRecordWriteConfig {
  /** Maximum wait for a row lock, in milliseconds. */
  readonly lockTimeoutMs: number;
  /** Maximum run time of each bounded statement, in milliseconds. */
  readonly statementTimeoutMs: number;
}

export const DEFAULT_BOUNDED_RECORD_WRITE_CONFIG: IBoundedRecordWriteConfig = {
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 30_000,
};

const positiveMsOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

/** Fills each missing or non-positive bound with its default. */
export const resolveBoundedRecordWriteConfig = (input?: {
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
}): IBoundedRecordWriteConfig => ({
  lockTimeoutMs: positiveMsOr(
    input?.lockTimeoutMs,
    DEFAULT_BOUNDED_RECORD_WRITE_CONFIG.lockTimeoutMs
  ),
  statementTimeoutMs: positiveMsOr(
    input?.statementTimeoutMs,
    DEFAULT_BOUNDED_RECORD_WRITE_CONFIG.statementTimeoutMs
  ),
});

export type RestoreRecordWriteBudget = () => Promise<void>;

type TimeoutSettings = {
  /** Values as set, e.g. '0' or '2s', used to restore them. */
  readonly lockTimeout: string;
  readonly statementTimeout: string;
  /** The same settings in milliseconds; 0 means no limit. */
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
};

const readTimeoutSettings = async (db: Kysely<DynamicDB>): Promise<TimeoutSettings> => {
  const { rows } = await sql<{ name: string; value: string; ms: string }>`
    SELECT name, current_setting(name) AS value, setting AS ms
    FROM pg_settings
    WHERE name IN ('lock_timeout', 'statement_timeout')
  `.execute(db);
  const byName = new Map(rows.map((row) => [row.name, row]));
  const lock = byName.get('lock_timeout')!;
  const statement = byName.get('statement_timeout')!;
  return {
    lockTimeout: lock.value,
    statementTimeout: statement.value,
    lockTimeoutMs: Number(lock.ms),
    statementTimeoutMs: Number(statement.ms),
  };
};

/** The stricter of the current limit and the bound; a current 0 means no limit. */
const stricterMs = (currentMs: number, boundMs: number): number =>
  currentMs > 0 && currentMs < boundMs ? currentMs : boundMs;

/**
 * Applies the lock and statement bounds to the current transaction (set_config
 * with is_local = true) and returns a callback that restores the previous
 * settings. A stricter bound already in effect is kept. Without bounds (an
 * unbounded write) this is a no-op.
 */
export const applyRecordWriteBudget = async (
  db: Kysely<DynamicDB>,
  bounds: IBoundedRecordWriteConfig | undefined
): Promise<RestoreRecordWriteBudget> => {
  if (!bounds) return async () => undefined;

  const previous = await readTimeoutSettings(db);
  const lockMs = stricterMs(previous.lockTimeoutMs, bounds.lockTimeoutMs);
  const statementMs = stricterMs(previous.statementTimeoutMs, bounds.statementTimeoutMs);
  await sql`
    SELECT set_config('lock_timeout', ${`${lockMs}ms`}, true),
           set_config('statement_timeout', ${`${statementMs}ms`}, true)
  `.execute(db);

  return async () => {
    await sql`
      SELECT set_config('lock_timeout', ${previous.lockTimeout}, true),
             set_config('statement_timeout', ${previous.statementTimeout}, true)
    `.execute(db);
  };
};

const pgErrorCode = (error: unknown): string | undefined =>
  error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;

/**
 * Maps a lock or statement timeout of a record write to a domain error, bounded
 * or not: a lock timeout is a retryable conflict (409), a statement timeout a
 * dependency timeout (504). Returns undefined for every other failure.
 */
export const toRecordWriteTimeoutError = (error: unknown): DomainError | undefined => {
  const pgCode = pgErrorCode(error);
  if (pgCode === PG_LOCK_NOT_AVAILABLE) {
    return core.domainError.conflict({
      code: 'db.lock_timeout',
      message: 'The matched records are locked by another write. Retry the request later.',
      details: { pgCode },
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : '';
  if (pgCode === PG_QUERY_CANCELED && message.includes('statement timeout')) {
    return core.domainError.infrastructure({
      code: 'db.statement_timeout',
      message: 'The write was canceled by its statement timeout.',
      details: { pgCode },
      cause: error,
    });
  }
  return undefined;
};

/**
 * Runs one locking statement. A lock or statement timeout becomes a domain
 * error; any other failure is rethrown unchanged.
 */
export const executeMappingWriteTimeouts = async <T>(
  statement: () => Promise<T>
): Promise<Result<T, DomainError>> => {
  try {
    return ok(await statement());
  } catch (error) {
    const timeoutError = toRecordWriteTimeoutError(error);
    if (timeoutError) return err(timeoutError);
    throw error;
  }
};
