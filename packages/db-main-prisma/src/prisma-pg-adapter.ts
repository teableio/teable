import { PrismaPg } from '@prisma/adapter-pg';
import type { Pool, PoolClient, QueryResult } from 'pg';

const prismaTextCompatibleTypeOids = new Set([
  19, // name: PostgreSQL catalog and information_schema identifiers
]);
const postgresTextTypeOid = 25;

/**
 * Prisma 6.2's pg adapter takes `timestamptz` / `timetz` as the session's wall clock: it binds a
 * DateTime without a UTC offset and cuts the offset off the text PostgreSQL returns. It only cuts
 * at a `+`, so a session time zone west of UTC (`2026-12-10 21:00:00-05`) keeps its offset and the
 * query engine rejects the value (P2010) — every read of such a column, the database clock
 * included, fails. Cut the offset for either sign, so those sessions read the way the others do.
 */
const prismaSessionClockTypeOids = new Set([
  1184, // timestamptz
  1266, // timetz
]);
/** A trailing UTC offset as PostgreSQL prints it: `-05`, `+05:30`, `-07:52:58`. */
const utcOffsetSuffix = /[+-]\d{2}(?::\d{2}){0,2}$/;

const cutUtcOffsets = (result: QueryResult): void => {
  const columns = result.fields.flatMap((field, index) =>
    prismaSessionClockTypeOids.has(field.dataTypeID) ? [index] : []
  );
  if (!columns.length) return;
  // The adapter asks pg for array rows; a result in another shape is not its own.
  for (const row of result.rows as unknown[]) {
    if (!Array.isArray(row)) continue;
    for (const column of columns) {
      const value: unknown = row[column];
      if (typeof value === 'string') row[column] = value.replace(utcOffsetSuffix, '');
    }
  }
};

/** pg Client/pool emit these only while acquiring a connection, before SQL is sent. */
const withPgConnectTimeoutRetry = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.message !== 'Connection terminated due to connection timeout' &&
        error.message !== 'timeout exceeded when trying to connect')
    ) {
      throw error;
    }
    return operation();
  }
};

const normalizeQueryResult = <T extends QueryResult | QueryResult[]>(result: T): T => {
  if (Array.isArray(result)) {
    return result.map((item) => normalizeQueryResult(item)) as T;
  }

  cutUtcOffsets(result);

  if (!result.fields.some((field) => prismaTextCompatibleTypeOids.has(field.dataTypeID))) {
    return result;
  }

  return {
    ...result,
    fields: result.fields.map((field) =>
      prismaTextCompatibleTypeOids.has(field.dataTypeID)
        ? { ...field, dataTypeID: postgresTextTypeOid }
        : field
    ),
  } as T;
};

const wrapQueryable = <T extends Pool | PoolClient>(queryable: T): T =>
  new Proxy(queryable, {
    get(target, property, receiver) {
      if (property === 'query') {
        return async (...args: unknown[]) => {
          try {
            const result = await Reflect.apply(target.query, target, args);
            return normalizeQueryResult(result);
          } catch (cause) {
            const query = args[0] as string | { text?: string } | undefined;
            if (
              (typeof query === 'string' ? query : query?.text) === 'COMMIT' &&
              cause instanceof Error &&
              'code' in cause &&
              typeof cause.code === 'string' &&
              'severity' in cause &&
              typeof cause.severity === 'string'
            ) {
              // Keep SQLSTATE visible to callers, but omit severity so Prisma
              // keeps this on its registered JS-error path rather than treating
              // an unknown PostgreSQL COMMIT response as success.
              throw Object.assign(new Error(cause.message, { cause }), { code: cause.code });
            }
            throw cause;
          }
        };
      }

      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

/**
 * Prisma 6.2's pg adapter rejects PostgreSQL's textual `name` OID before its
 * configured type parser runs, and leaves a UTC offset west of UTC on the
 * values it reads. Keep the process-owned pool untouched for Knex/Kysely while
 * normalizing results only on Prisma's view.
 */
export const createPrismaPgAdapter = (pool: Pool, schema?: string): PrismaPg => {
  const prismaPool = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === 'connect') {
        return async () => wrapQueryable(await withPgConnectTimeoutRetry(() => target.connect()));
      }
      if (property === 'query') {
        return async (...args: unknown[]) => {
          const result = await withPgConnectTimeoutRetry(
            () => Reflect.apply(target.query, target, args) as Promise<QueryResult | QueryResult[]>
          );
          return normalizeQueryResult(result);
        };
      }

      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return new PrismaPg(prismaPool, schema ? { schema } : undefined);
};

export const normalizePrismaPgQueryResult = normalizeQueryResult;
