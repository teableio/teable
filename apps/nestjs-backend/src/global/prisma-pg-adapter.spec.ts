import { createPrismaPgAdapter, runAsOneStatement } from '@teable/db-main-prisma';
import { DatabaseError, Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

const CONNECT_TIMEOUT = 'Connection terminated due to connection timeout';
const rawQuery = { sql: 'SELECT 1', args: [], argTypes: [] as [] };

const emptyQueryResult: QueryResult = {
  rows: [],
  fields: [],
  command: 'SELECT',
  rowCount: 0,
  oid: 0,
};

const NAME = 19;
const TIMESTAMPTZ = 1184;
const TIMESTAMPTZ_ARRAY = 1185;
const TIMETZ = 1266;
const TEXT = 25;

interface IPrismaPgQuery {
  types: { getTypeParser: (oid: number, format: 'text') => (text: string) => unknown };
}

/** One row answered the way pg does: each text value goes through the parser the query asked for. */
const pgRow = (
  query: unknown,
  columns: Array<{ oid: number; text: string | null }>
): QueryResult => ({
  ...emptyQueryResult,
  rowCount: 1,
  fields: columns.map(({ oid }, index) => ({
    name: `c${index}`,
    tableID: 0,
    columnID: 0,
    dataTypeID: oid,
    dataTypeSize: -1,
    dataTypeModifier: -1,
    format: 'text',
  })),
  rows: [
    columns.map(({ oid, text }) =>
      text === null ? null : (query as IPrismaPgQuery).types.getTypeParser(oid, 'text')(text)
    ),
  ],
});

const createPool = () =>
  new Pool({
    connectionString: 'postgresql://teable:teable@127.0.0.1:1/teable',
    connectionTimeoutMillis: 1,
    idleTimeoutMillis: 1,
    max: 1,
  });

const connect = (pool: Pool) => createPrismaPgAdapter(pool).connect();

/** A checked-out client that answers `BEGIN` and lets `answer` handle every other statement. */
const mockClient = (pool: Pool, answer: (text: string) => Promise<QueryResult>) => {
  const query = vi.fn(async (statement: string | { text: string }) => {
    const text = typeof statement === 'string' ? statement : statement.text;
    return text === 'BEGIN' ? emptyQueryResult : answer(text);
  });
  const release = vi.fn();
  // The callback overload of `connect` would type the spy as returning void.
  (
    vi.spyOn(pool, 'connect') as unknown as MockInstance<() => Promise<PoolClient>>
  ).mockResolvedValue({
    query,
    release,
    on: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as PoolClient);
  return { query, release };
};

describe('createPrismaPgAdapter', () => {
  const pools: Pool[] = [];

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
  });

  // @prisma/adapter-pg takes a pool only from its own copy of `pg`. Given one from another copy,
  // it reads it as a connection config and opens a pool of its own to the default address.
  it('queries through the pool it is given', async () => {
    const pool = createPool();
    pools.push(pool);
    const query = vi
      .spyOn(pool, 'query')
      .mockImplementation((async () => emptyQueryResult) as never);

    await expect((await connect(pool)).queryRaw(rawQuery)).resolves.toMatchObject({ rows: [] });
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ text: 'SELECT 1' }));
  });

  it('sends a query of runAsOneStatement by the extended protocol, and no other', async () => {
    const pool = createPool();
    const query = vi.spyOn(pool, 'query') as unknown as MockInstance<() => Promise<QueryResult>>;
    query.mockResolvedValue(emptyQueryResult);
    const adapter = await connect(pool);

    await runAsOneStatement(() => adapter.queryRaw(rawQuery));
    await adapter.queryRaw(rawQuery);

    expect(query).toHaveBeenNthCalledWith(1, expect.objectContaining({ queryMode: 'extended' }));
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.not.objectContaining({ queryMode: expect.anything() })
    );
  });

  it('retries pool.query once after a TCP connect timeout and then succeeds', async () => {
    const pool = createPool();
    pools.push(pool);
    const query = vi
      .spyOn(pool, 'query')
      .mockImplementationOnce(async () => {
        throw new Error(CONNECT_TIMEOUT);
      })
      .mockImplementationOnce(async () => emptyQueryResult);

    const adapter = await connect(pool);
    await expect(adapter.queryRaw(rawQuery)).resolves.toMatchObject({ rows: [] });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not retry a connect timeout more than once', async () => {
    const pool = createPool();
    pools.push(pool);
    const query = vi.spyOn(pool, 'query').mockRejectedValue(new Error(CONNECT_TIMEOUT));

    const adapter = await connect(pool);
    await expect(adapter.queryRaw(rawQuery)).rejects.toThrow(CONNECT_TIMEOUT);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not retry a non-connect error', async () => {
    const pool = createPool();
    pools.push(pool);
    const query = vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('syntax error'));

    const adapter = await connect(pool);
    await expect(adapter.queryRaw(rawQuery)).rejects.toThrow('syntax error');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(['P0001', '40P01', '40001', '23505'])('preserves COMMIT %s errors', async (code) => {
    const pool = createPool();
    pools.push(pool);
    const driverError = new DatabaseError('deferred constraint rejected COMMIT', 0, 'error');
    driverError.code = code;
    driverError.severity = 'ERROR';
    const { query, release } = mockClient(pool, async () => {
      throw driverError;
    });

    const transaction = await (await connect(pool)).startTransaction();
    const error = await transaction
      .executeRaw({ ...rawQuery, sql: 'COMMIT' })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: driverError.message, cause: driverError, code });
    expect((error as Error & { cause: unknown }).cause).toBe(driverError);
    expect(error).not.toHaveProperty('severity');
    expect(driverError).toMatchObject({ code, severity: 'ERROR' });
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'COMMIT' }));
    expect(release).not.toHaveBeenCalled();

    await transaction.rollback();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('leaves other PostgreSQL errors inside a transaction to the adapter', async () => {
    const pool = createPool();
    pools.push(pool);
    const driverError = new DatabaseError('syntax error at or near SELECT', 0, 'error');
    driverError.code = '42601';
    driverError.severity = 'ERROR';
    const { release } = mockClient(pool, async () => {
      throw driverError;
    });

    const transaction = await (await connect(pool)).startTransaction();
    await expect(transaction.executeRaw(rawQuery)).rejects.toMatchObject({
      name: 'DriverAdapterError',
      cause: { kind: 'postgres', originalCode: '42601', originalMessage: driverError.message },
    });
    await transaction.rollback();
    expect(release).toHaveBeenCalledTimes(1);
  });

  // PostgreSQL prints timestamptz in the session time zone; Prisma reads it as that zone's wall
  // clock. Prisma 7's adapter replaces an offset of hours and minutes, and the wrapper drops the
  // seconds a local mean time offset has, which the adapter would leave on (an Invalid Date).
  it.each([
    ['west of UTC', '2026-12-10 21:00:00.5-05', '2026-12-10T21:00:00.5+00:00'],
    ['west of UTC with minutes', '2026-12-10 22:30:00-03:30', '2026-12-10T22:30:00+00:00'],
    [
      'a local mean time offset west of UTC',
      '1879-12-31 19:03:58-04:56:02',
      '1879-12-31T19:03:58+00:00',
    ],
    [
      'a local mean time offset east of UTC',
      '1880-01-01 08:05:43+08:05:43',
      '1880-01-01T08:05:43+00:00',
    ],
    ['east of UTC', '2026-12-11 07:30:00.123456+05:30', '2026-12-11T07:30:00.123456+00:00'],
    ['UTC', '2026-12-11 02:00:00.5+00', '2026-12-11T02:00:00.5+00:00'],
  ])('reads timestamptz as the session wall clock: %s', async (_zone, text, expected) => {
    const pool = createPool();
    pools.push(pool);
    vi.spyOn(pool, 'query').mockImplementation((async (query: unknown) =>
      pgRow(query, [
        { oid: TIMESTAMPTZ, text },
        { oid: TIMESTAMPTZ, text: null },
      ])) as never);

    const { rows } = await (await connect(pool)).queryRaw(rawQuery);
    expect(rows).toEqual([[expected, null]]);
    expect(Number.isNaN(new Date(rows[0][0] as string).getTime())).toBe(false);
  });

  it('drops offset seconds from timestamptz arrays and timetz, and leaves text alone', async () => {
    const pool = createPool();
    pools.push(pool);
    vi.spyOn(pool, 'query').mockImplementation((async (query: unknown) =>
      pgRow(query, [
        {
          oid: TIMESTAMPTZ_ARRAY,
          text: '{"1879-12-31 19:03:58-04:56:02","2026-12-10 21:00:00-05"}',
        },
        { oid: TIMETZ, text: '12:00:00-04:56:02' },
        { oid: TIMETZ, text: '21:00:00-05' },
        { oid: TEXT, text: '1879-12-31 19:03:58-04:56:02' },
      ])) as never);

    await expect((await connect(pool)).queryRaw(rawQuery)).resolves.toMatchObject({
      rows: [
        [
          ['1879-12-31T19:03:58+00:00', '2026-12-10T21:00:00+00:00'],
          '12:00:00',
          '21:00:00',
          '1879-12-31 19:03:58-04:56:02',
        ],
      ],
    });
  });

  it('reads a local mean time offset inside a transaction', async () => {
    const pool = createPool();
    pools.push(pool);
    // The checked-out client answers with the parsers the query asks for, as pg does.
    (
      vi.spyOn(pool, 'connect') as unknown as MockInstance<() => Promise<PoolClient>>
    ).mockResolvedValue({
      query: vi.fn(async (statement: string | { text: string }) =>
        (typeof statement === 'string' ? statement : statement.text) === 'BEGIN'
          ? emptyQueryResult
          : pgRow(statement, [{ oid: TIMESTAMPTZ, text: '1879-12-31 19:03:58-04:56:02' }])
      ),
      release: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as PoolClient);

    const transaction = await (await connect(pool)).startTransaction();
    await expect(transaction.queryRaw(rawQuery)).resolves.toMatchObject({
      rows: [['1879-12-31T19:03:58+00:00']],
    });
    await transaction.rollback();
  });

  // Prisma 6 rejected the `name` type of catalog and information_schema identifiers.
  it('reads name columns as text', async () => {
    const pool = createPool();
    pools.push(pool);
    vi.spyOn(pool, 'query').mockImplementation((async (query: unknown) =>
      pgRow(query, [{ oid: NAME, text: 'pg_catalog' }])) as never);

    await expect((await connect(pool)).queryRaw(rawQuery)).resolves.toMatchObject({
      rows: [['pg_catalog']],
    });
  });
});
