import {
  createPrismaPgAdapter,
  getPrismaDbErrorCode,
  getPrismaDbErrorMessage,
  getPrismaUniqueConstraintTarget,
  Prisma,
  PrismaClient,
} from '@teable/db-main-prisma';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The unit CI lane provisions PostgreSQL and requires this suite to run. Local
// runs without a database follow the other real-PG unit suites' skip convention.
const databaseUrl = process.env.PRISMA_DATABASE_URL;
if (process.env.UNIT_POSTGRES_REQUIRED === '1' && !databaseUrl) {
  throw new Error(
    'PRISMA_DATABASE_URL is required under UNIT_POSTGRES_REQUIRED=1 for the Prisma error postgres tests'
  );
}
const describeWithPostgres = databaseUrl ? describe : describe.skip;

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the query to fail');
};

describeWithPostgres('Prisma error helpers on errors from PostgreSQL', () => {
  const schema = `prisma_error_${crypto.randomUUID().replace(/-/g, '')}`;
  let pool: Pool;
  let prisma: PrismaClient;

  const shortLink = (code: string, type = 'share') => ({
    code,
    type,
    resourceId: crypto.randomUUID(),
    createdBy: 'usr',
  });

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // The ShortLink model's table and unique indexes, as the migration creates them, and a trigger
    // that fails an insert with a deadlock.
    await pool.query(`
      CREATE TABLE "${schema}"."short_link" (
        id text PRIMARY KEY,
        code varchar(32) NOT NULL,
        type varchar(32) NOT NULL,
        resource_id text NOT NULL,
        created_time timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_by text NOT NULL,
        deleted_time timestamp(3)
      );
      CREATE UNIQUE INDEX "short_link_code_key" ON "${schema}"."short_link"(code);
      CREATE UNIQUE INDEX "short_link_type_resource_id_key"
        ON "${schema}"."short_link"(type, resource_id);
      CREATE FUNCTION "${schema}"."raise_deadlock"() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type = 'deadlock' THEN
          RAISE EXCEPTION USING ERRCODE = '40P01', MESSAGE = 'deadlock detected';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER raise_deadlock BEFORE INSERT ON "${schema}"."short_link"
        FOR EACH ROW EXECUTE FUNCTION "${schema}"."raise_deadlock"();
    `);
    prisma = new PrismaClient({ adapter: createPrismaPgAdapter(pool, schema) });
  });

  afterAll(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      try {
        await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pool?.end();
      }
    }
  });

  it('reads the violated unique index of a model write', async () => {
    await prisma.shortLink.create({ data: shortLink('dup') });

    const error = await rejectionOf(prisma.shortLink.create({ data: shortLink('dup') }));

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((error as Prisma.PrismaClientKnownRequestError).code).toBe('P2002');
    // Prisma 7 reports the index PostgreSQL names, where Prisma 6 reported its fields (`code`).
    expect(getPrismaUniqueConstraintTarget(error)).toEqual(['short_link_code_key']);
  });

  it('reads the SQLSTATE and message of a failed raw query', async () => {
    const error = await rejectionOf(prisma.$executeRawUnsafe('SELECT 1 / 0'));

    expect((error as Prisma.PrismaClientKnownRequestError).code).toBe('P2010');
    expect(getPrismaDbErrorCode(error)).toBe('22012');
    expect(getPrismaDbErrorMessage(error)).toBe('division by zero');
  });

  it('reads the SQLSTATE a raw query raises, such as a deadlock', async () => {
    const error = await rejectionOf(
      prisma.$executeRawUnsafe(
        `DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40P01', MESSAGE = 'raw deadlock'; END $$`
      )
    );

    expect(getPrismaDbErrorCode(error)).toBe('40P01');
    expect(getPrismaDbErrorMessage(error)).toBe('raw deadlock');
  });

  it('reports a deadlock in a model write as P2034, which retryOnDeadlock retries', async () => {
    // Prisma 6 reported it as an unknown request error without a code.
    const error = await rejectionOf(prisma.shortLink.create({ data: shortLink('dl', 'deadlock') }));

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect((error as Prisma.PrismaClientKnownRequestError).code).toBe('P2034');
  });
});

describe('Prisma error helpers on errors shaped like Prisma 6', () => {
  const prisma6Error = (code: string, meta: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: '6.2.1', meta });

  it('reads the SQLSTATE and message Prisma 6 copied to meta', () => {
    const error = prisma6Error('P2010', { code: '40001', message: 'could not serialize access' });

    expect(getPrismaDbErrorCode(error)).toBe('40001');
    expect(getPrismaDbErrorMessage(error)).toBe('could not serialize access');
  });

  it('reads a unique target given as fields or as one name', () => {
    expect(getPrismaUniqueConstraintTarget(prisma6Error('P2002', { target: ['code'] }))).toEqual([
      'code',
    ]);
    expect(
      getPrismaUniqueConstraintTarget(prisma6Error('P2002', { target: 'short_link_code_key' }))
    ).toEqual(['short_link_code_key']);
  });

  it('prefers the fields the driver reports over the index name', () => {
    const error = prisma6Error('P2002', {
      driverAdapterError: { cause: { constraint: { fields: ['type', 'resource_id'] } } },
    });

    expect(getPrismaUniqueConstraintTarget(error)).toEqual(['type', 'resource_id']);
  });

  it('returns undefined for errors that carry nothing from the database', () => {
    for (const error of [undefined, null, 'failed', new Error('failed'), { meta: 'x' }]) {
      expect(getPrismaDbErrorCode(error)).toBeUndefined();
      expect(getPrismaDbErrorMessage(error)).toBeUndefined();
      expect(getPrismaUniqueConstraintTarget(error)).toBeUndefined();
    }
  });
});
