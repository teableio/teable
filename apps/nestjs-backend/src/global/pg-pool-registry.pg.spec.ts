import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { MetaPrismaService } from '@teable/db-main-prisma';
import { defaultPgPoolFactory, MetaPrismaProvider, PgPoolRegistry } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.PRISMA_DATABASE_URL;
if (process.env.UNIT_POSTGRES_REQUIRED === '1' && !databaseUrl) {
  throw new Error(
    'PRISMA_DATABASE_URL is required under UNIT_POSTGRES_REQUIRED=1 for the metadata search_path postgres tests'
  );
}

const provideMetaPrisma = (
  MetaPrismaProvider as unknown as {
    useFactory: (cls: unknown, registry: PgPoolRegistry) => Promise<MetaPrismaService>;
  }
).useFactory;

describe.skipIf(!databaseUrl)('metadata schema on the search path (real PostgreSQL)', () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  // Two schemas that differ only in the blanks around the name, and one for an extension.
  const neighbor = `meta_${suffix}`;
  const configured = ` ${neighbor} `;
  const extension = `ext_${suffix}`;
  let admin: Pool;
  let registry: PgPoolRegistry;

  const metaUrlOf = (searchPath?: string) => {
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', configured);
    if (searchPath) url.searchParams.set('options', `-c search_path=${searchPath}`);
    return url.toString();
  };
  const userIdsIn = async (schema: string) => {
    const { rows } = await admin.query<{ userId: string }>(
      `SELECT user_id AS "userId" FROM "${schema}"."user_last_visit"`
    );
    return rows.map((row) => row.userId);
  };

  beforeAll(async () => {
    const adminUrl = new URL(databaseUrl!);
    adminUrl.searchParams.delete('schema');
    admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
    for (const schema of [configured, neighbor]) {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(
        `CREATE TABLE "${schema}"."user_last_visit" (id text PRIMARY KEY, user_id text NOT NULL)`
      );
    }
    await admin.query(`CREATE SCHEMA "${extension}"`);
    await admin.query(
      `CREATE FUNCTION "${extension}"."fn_${suffix}"() RETURNS int LANGUAGE sql AS 'SELECT 1'`
    );
  });

  beforeEach(async () => {
    registry = new PgPoolRegistry(defaultPgPoolFactory);
    for (const schema of [configured, neighbor]) {
      await admin.query(`TRUNCATE "${schema}"."user_last_visit"`);
      await admin.query(`INSERT INTO "${schema}"."user_last_visit" VALUES ($1, 'demo')`, [
        `row in "${schema}"`,
      ]);
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await registry.onApplicationShutdown();
  });

  afterAll(async () => {
    for (const schema of [configured, neighbor, extension]) {
      await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await admin?.end();
  });

  const metaPrisma = async (url: string) => {
    vi.stubEnv('PRISMA_META_DATABASE_URL', url);
    const cls = new ClsService(new AsyncLocalStorage());
    return provideMetaPrisma(cls, registry);
  };

  it('sends a bare write to the table the generated queries read', async () => {
    const meta = await metaPrisma(metaUrlOf());

    const generated = () => meta.userLastVisit.findMany({ select: { id: true, userId: true } });
    expect(await generated()).toEqual([{ id: `row in "${configured}"`, userId: 'demo' }]);

    await meta.$executeRawUnsafe(`UPDATE user_last_visit SET user_id = 'write-probe'`);

    expect(await userIdsIn(configured)).toEqual(['write-probe']);
    expect(await userIdsIn(neighbor)).toEqual(['demo']);
    expect(await generated()).toEqual([{ id: `row in "${configured}"`, userId: 'write-probe' }]);
  });

  it('keeps the schemas already on the path behind it', async () => {
    const meta = await metaPrisma(metaUrlOf(`${neighbor},${extension}`));

    const [row] = await meta.$queryRawUnsafe<[{ id: string; fn: number }]>(
      `SELECT id, "fn_${suffix}"() AS fn FROM user_last_visit`
    );
    expect(row).toEqual({ id: `row in "${configured}"`, fn: 1 });
  });
});
