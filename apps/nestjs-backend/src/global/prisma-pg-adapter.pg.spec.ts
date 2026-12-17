import {
  createPrismaPgAdapter,
  createPrismaPgAdapterFromUrl,
  PrismaClient,
} from '@teable/db-main-prisma';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The unit CI lane provisions PostgreSQL and requires this suite to run. Local
// runs without a database follow the other real-PG unit suites' skip convention.
const databaseUrl = process.env.PRISMA_DATABASE_URL;
if (process.env.UNIT_POSTGRES_REQUIRED === '1' && !databaseUrl) {
  throw new Error(
    'PRISMA_DATABASE_URL is required under UNIT_POSTGRES_REQUIRED=1 for the Prisma adapter postgres tests'
  );
}
const describeWithPostgres = databaseUrl ? describe : describe.skip;

describeWithPostgres('Prisma adapter on PostgreSQL', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl, max: 2 });
  });

  afterAll(async () => {
    await pool?.end();
  });

  // Prisma reads timestamptz as the session's wall clock. Zones that kept local mean time print
  // an offset with seconds for old dates, which Prisma 7's adapter alone reads as Invalid Date.
  it.each([
    ['America/New_York', '1880-01-01 00:00:00+00', '1879-12-31T19:03:58.000Z'],
    ['Asia/Shanghai', '1880-01-01 00:00:00+00', '1880-01-01T08:05:43.000Z'],
    ['America/New_York', '2026-12-11 02:00:00+00', '2026-12-10T21:00:00.000Z'],
    ['Asia/Kolkata', '2026-12-11 02:00:00+00', '2026-12-11T07:30:00.000Z'],
    ['UTC', '2026-12-11 02:00:00+00', '2026-12-11T02:00:00.000Z'],
  ])('reads timestamptz in %s as the session wall clock: %s', async (zone, value, expected) => {
    const prisma = new PrismaClient({ adapter: createPrismaPgAdapter(pool) });
    try {
      const [row] = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        return tx.$queryRawUnsafe<{ d: Date; a: Date[] }[]>(
          `SELECT TIMESTAMPTZ '${value}' AS d, ARRAY[TIMESTAMPTZ '${value}'] AS a`
        );
      });

      expect(row.d.toISOString()).toBe(expected);
      expect(row.a.map((date) => date.toISOString())).toEqual([expected]);
    } finally {
      await prisma.$disconnect();
    }
  });

  describe('createPrismaPgAdapterFromUrl', () => {
    const suffix = crypto.randomUUID().replace(/-/g, '');
    const schema = `prisma_url_${suffix}`;
    // Put ahead of the URL's schema by the path the URL asks for, as a schema named after the login
    // role is by PostgreSQL's default path `"$user", public`.
    const decoy = `prisma_url_decoy_${suffix}`;
    const applicationName = `prisma_url_${suffix.slice(0, 8)}`;

    const urlFor = (target: string) => {
      const url = new URL(databaseUrl!);
      url.searchParams.set('schema', target);
      url.searchParams.set('application_name', applicationName);
      url.searchParams.set('options', `-c search_path=${decoy},public`);
      return url.toString();
    };

    const schemasOfTable = async (table: string) => {
      const { rows } = await pool.query<{ tableSchema: string }>(
        `SELECT table_schema AS "tableSchema" FROM information_schema.tables WHERE table_name = $1`,
        [table]
      );
      return rows.map((row) => row.tableSchema);
    };

    const openConnections = async () => {
      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*) AS count FROM pg_stat_activity WHERE application_name = $1',
        [applicationName]
      );
      return Number(rows[0].count);
    };

    // pg-pool can finish ending the pool before PostgreSQL removes its sessions from pg_stat_activity.
    const expectPoolClosed = async () => {
      await expect.poll(openConnections, { timeout: 1_000 }).toBe(0);
    };

    beforeAll(async () => {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      // The Setting model's table, as the migrations create it.
      await pool.query(`
        CREATE TABLE "${schema}"."setting" (
          name text PRIMARY KEY,
          content text,
          created_time timestamp(3) NOT NULL DEFAULT now(),
          last_modified_time timestamp(3),
          created_by text NOT NULL,
          last_modified_by text
        )
      `);
      await pool.query(`CREATE SCHEMA "${decoy}"`);
      // A table the seed writes to by its bare name.
      await pool.query(`CREATE TABLE "${decoy}"."ops" (id integer)`);
    });

    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS "${decoy}" CASCADE`);
    });

    it('sends model queries and bare SQL to the schema of the URL and closes its pool', async () => {
      const prisma = new PrismaClient({ adapter: createPrismaPgAdapterFromUrl(urlFor(schema)) });
      try {
        await prisma.setting.create({ data: { name: 'probe', content: '1', createdBy: 'usr' } });
        // As the seed's helper tables are created: unqualified.
        await prisma.$executeRawUnsafe('CREATE TABLE "bare_table" (id integer)');
        const [{ current }] = await prisma.$queryRawUnsafe<{ current: string }[]>(
          'SELECT current_schema() AS current'
        );
        const bare = await prisma.$queryRawUnsafe<{ name: string }[]>('SELECT name FROM setting');

        expect(current).toBe(schema);
        expect(bare).toEqual([{ name: 'probe' }]);
        expect(await schemasOfTable('bare_table')).toEqual([schema]);
      } finally {
        await prisma.$disconnect();
      }

      await expectPoolClosed();
    });

    it('sends bare SQL to public when the URL names public', async () => {
      const table = `prisma_url_bare_${suffix}`;
      const prisma = new PrismaClient({ adapter: createPrismaPgAdapterFromUrl(urlFor('public')) });
      try {
        await prisma.$executeRawUnsafe(`CREATE TABLE "${table}" (id integer)`);

        expect(await schemasOfTable(table)).toEqual(['public']);
      } finally {
        await prisma.$disconnect();
        await pool.query(`DROP TABLE IF EXISTS public."${table}", "${decoy}"."${table}"`);
      }
    });

    it('fails bare SQL and model queries when the schema of the URL does not exist', async () => {
      const table = `prisma_url_bare_${suffix}`;
      const prisma = new PrismaClient({
        adapter: createPrismaPgAdapterFromUrl(urlFor(`prisma_url_missing_${suffix}`)),
      });
      try {
        await expect(
          prisma.$executeRawUnsafe(`CREATE TABLE "${table}" (id integer)`)
        ).rejects.toThrow('no schema has been selected to create in');
        await expect(prisma.$executeRawUnsafe('INSERT INTO ops VALUES (1)')).rejects.toThrow(
          'relation "ops" does not exist'
        );
        await expect(prisma.setting.count()).rejects.toThrow('does not exist');

        expect(await schemasOfTable(table)).toEqual([]);
        const { rows } = await pool.query(`SELECT id FROM "${decoy}"."ops"`);
        expect(rows).toEqual([]);
      } finally {
        await prisma.$disconnect();
        await pool.query(`DROP TABLE IF EXISTS public."${table}", "${decoy}"."${table}"`);
      }
    });

    it('fails the statements of a connection whose search path could not be set', async () => {
      // PostgreSQL rejects a NUL byte in a parameter, so setting the path to this name fails.
      const prisma = new PrismaClient({
        adapter: createPrismaPgAdapterFromUrl(urlFor(`prisma_url_\u0000${suffix}`)),
      });
      try {
        await expect(prisma.$executeRawUnsafe('INSERT INTO ops VALUES (1)')).rejects.toThrow(
          '0x00'
        );

        const { rows } = await pool.query(`SELECT id FROM "${decoy}"."ops"`);
        expect(rows).toEqual([]);
      } finally {
        await prisma.$disconnect();
      }

      await expectPoolClosed();
    });

    it('sets up the new pool of a client queried again after $disconnect the same way', async () => {
      const prisma = new PrismaClient({ adapter: createPrismaPgAdapterFromUrl(urlFor(schema)) });
      const currentSchema = async () => {
        const [{ current }] = await prisma.$queryRawUnsafe<{ current: string }[]>(
          'SELECT current_schema() AS current'
        );
        return current;
      };
      try {
        expect(await currentSchema()).toBe(schema);
        expect(await openConnections()).toBeGreaterThan(0);
        await prisma.$disconnect();
        await expectPoolClosed();

        expect(await currentSchema()).toBe(schema);
        expect(await openConnections()).toBeGreaterThan(0);
        const [row] = await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'America/New_York'`);
          return tx.$queryRawUnsafe<{ d: Date }[]>(
            `SELECT TIMESTAMPTZ '1880-01-01 00:00:00+00' AS d`
          );
        });
        expect(row.d.toISOString()).toBe('1879-12-31T19:03:58.000Z');
      } finally {
        await prisma.$disconnect();
      }

      await expectPoolClosed();
    });
  });
});
