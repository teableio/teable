import { AsyncLocalStorage } from 'node:async_hooks';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import { toPgConnectionString } from './pg-pool-registry';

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

/**
 * PostgreSQL prints `timestamptz` / `timetz` in the session time zone, and a zone that kept local
 * mean time then has seconds in its offset: `1879-12-31 19:03:58-04:56:02` in America/New_York,
 * `+08:05:43` in Asia/Shanghai. Prisma 7's adapter reads the session wall clock by replacing an
 * offset of hours and minutes only, so such a value would read back as an Invalid Date (`null` in
 * JSON), where this wrapper used to cut any offset under Prisma 6.2.1. Dropping the seconds of the
 * offset before the adapter's parser runs keeps reading it as the session wall clock.
 */
const sessionClockTypeOids = new Set([
  1184, // timestamptz
  1185, // timestamptz[]
  1266, // timetz
]);
/** The seconds of a trailing UTC offset; in an array, of each element's. */
const utcOffsetSeconds = /([+-]\d{2}:\d{2}):\d{2}(?=[",}]|$)/g;

type IPgTypeParser = (oid: number, format?: string) => unknown;

const readOffsetsWithSeconds = (args: unknown[]): unknown[] => {
  const [config, ...rest] = args;
  if (!config || typeof config !== 'object' || Object.getPrototypeOf(config) !== Object.prototype) {
    return args;
  }
  const types = (config as { types?: { getTypeParser?: IPgTypeParser } }).types;
  const getTypeParser = types?.getTypeParser;
  if (typeof getTypeParser !== 'function') return args;
  const withoutOffsetSeconds: IPgTypeParser = (oid, format) => {
    const parse = getTypeParser.call(types, oid, format);
    if (format !== 'text' || !sessionClockTypeOids.has(oid) || typeof parse !== 'function') {
      return parse;
    }
    return (text: string) =>
      (parse as (text: string) => unknown)(text.replace(utcOffsetSeconds, '$1'));
  };
  return [{ ...config, types: { ...types, getTypeParser: withoutOffsetSeconds } }, ...rest];
};

const oneStatement = new AsyncLocalStorage<true>();

/**
 * Runs raw SQL a caller wrote so that PostgreSQL itself refuses a second statement in its text.
 * Without parameters pg sends a query by the simple protocol, which runs every statement of the
 * text, a `COMMIT` included; the extended protocol takes one.
 */
export const runAsOneStatement = <T>(query: () => PromiseLike<T>): Promise<T> =>
  // Prisma starts a query when it is awaited, so it is awaited in here.
  oneStatement.run(true, async () => await query());

const withQueryMode = (args: unknown[]): unknown[] => {
  const [config, ...rest] = args;
  if (!oneStatement.getStore() || !config || typeof config !== 'object') return args;
  return [{ ...config, queryMode: 'extended' }, ...rest];
};

const wrapQueryable = <T extends Pool | PoolClient>(queryable: T): T =>
  new Proxy(queryable, {
    get(target, property, receiver) {
      if (property === 'query') {
        return async (...args: unknown[]) => {
          try {
            return await Reflect.apply(
              target.query,
              target,
              withQueryMode(readOffsetsWithSeconds(args))
            );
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
              // Without severity the adapter leaves the error as it is, and Prisma rejects the
              // transaction with it: PostgreSQL's message and the SQLSTATE in `code`, which the
              // deadlock / serialization retry reads. Given the driver error, Prisma 7 rejects
              // with its DriverAdapterError instead, whose message is only the kind
              // (`TransactionWriteConflict`) and which has no `code`.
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
 * Prisma's view of the process-owned pool, which Knex/Kysely keep using untouched: it retries a
 * connect timeout once, reads offsets with seconds and keeps a failed COMMIT on Prisma's error
 * path.
 */
export const createPrismaPgAdapter = (
  pool: Pool,
  schema?: string,
  { closePoolOnDisconnect = false }: { closePoolOnDisconnect?: boolean } = {}
): PrismaPg => {
  const prismaPool = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === 'connect') {
        return async () => wrapQueryable(await withPgConnectTimeoutRetry(() => target.connect()));
      }
      if (property === 'query') {
        return async (...args: unknown[]) =>
          withPgConnectTimeoutRetry(() =>
            Reflect.apply(target.query, target, withQueryMode(readOffsetsWithSeconds(args)))
          );
      }

      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return new PrismaPg(prismaPool, {
    ...(schema ? { schema } : {}),
    ...(closePoolOnDisconnect ? { disposeExternalPool: true } : {}),
  });
};

const setSearchPath = `SELECT pg_catalog.set_config('search_path', $1, false)`;

/** pg-pool (3.14 here) awaits this before it hands a new connection out; @types/pg lacks it. */
type IPoolConfigWithConnectHook = PoolConfig & {
  onConnect?: (client: PoolClient) => Promise<void>;
};

/**
 * An adapter for a script or test that runs without the app's pools (seed, fixtures).
 *
 * The schema the URL names with `?schema=`, `public` included, qualifies the generated queries
 * and, as Prisma 6 set it, is the whole `search_path` of every connection: raw SQL that names a
 * table bare reaches that schema only, and fails when the schema does not exist. Prisma 7 and pg
 * ignore the parameter. The app's pools put the schema ahead of the path instead
 * (`PgPoolRegistry`).
 *
 * The path is set before the pool hands a new connection out. When setting it fails, the pool
 * drops the connection and the script's statement fails with that error, rather than running on
 * the path the role or the database sets.
 *
 * Each connect opens a pool of its own, which `$disconnect()` closes; a client queried again
 * after `$disconnect()` gets a new pool set up the same way, where the adapter would rebuild a
 * bare one from the options of the closed pool.
 */
export const createPrismaPgAdapterFromUrl = (
  databaseUrl: string
): Pick<PrismaPg, 'provider' | 'adapterName' | 'connect'> => {
  const schema = new URL(databaseUrl).searchParams.get('schema') || undefined;
  const config: IPoolConfigWithConnectHook = {
    connectionString: toPgConnectionString(databaseUrl),
  };
  if (schema) {
    const quotedSchema = `"${schema.replaceAll('"', '""')}"`;
    config.onConnect = async (client) => {
      await client.query(setSearchPath, [quotedSchema]);
    };
  }
  const openAdapter = () =>
    createPrismaPgAdapter(new Pool(config), schema, { closePoolOnDisconnect: true });
  return {
    provider: 'postgres',
    adapterName: '@prisma/adapter-pg',
    connect: () => openAdapter().connect(),
  };
};
