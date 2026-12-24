import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import { BaseSqlExecutorService } from '../src/features/base-sql-executor/base-sql-executor.service';
import {
  createBase,
  createSpace,
  createTable,
  initApp,
  permanentDeleteSpace,
} from './utils/init-app';

describe('BaseSqlExecutorService', () => {
  let app: INestApplication;
  let baseSqlExecutorService: BaseSqlExecutorService;
  let prismaService: PrismaService;
  let baseId: string;
  let spaceId: string;
  let tableDbName: string;
  let baseId2: string;

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    baseSqlExecutorService = app.get(BaseSqlExecutorService);
    prismaService = app.get(PrismaService);
    spaceId = await createSpace({
      name: 'BaseSqlExecutorService test space',
    }).then((space) => space.id);

    baseId = await createBase({
      name: 'BaseSqlExecutorService test base',
      spaceId,
    }).then((base) => base.id);
    baseId2 = await createBase({
      name: 'BaseSqlExecutorService test base2',
      spaceId,
    }).then((base) => base.id);

    const table = await createTable(baseId, {
      name: 'BaseSqlExecutorService test table',
    });
    tableDbName = `"${table.dbTableName.split('.')[0]}"."${table.dbTableName.split('.')[1]}"`;
  });

  afterAll(async () => {
    await permanentDeleteSpace(spaceId);
    await app.close();
  });

  it('only read only role can execute sql', async () => {
    const result = await baseSqlExecutorService.executeQuerySql(
      baseId,
      `select * from ${tableDbName}`
    );
    expect(result).toBeDefined();
  });

  it('read only role can not execute write sql to throw error', async () => {
    await expect(
      baseSqlExecutorService.executeQuerySql(baseId, `create table ${tableDbName} (id int)`)
    ).rejects.toThrow('An error occurred while checking table access');
  });

  it.each([
    'WITH "Pg_class" AS (SELECT 1) -- \r SELECT relname::text FROM Pg_class',
    `WITH "Pg_class" AS (SELECT 1) SELECT relname::text FROM /* /* */ ' */ Pg_class /* ' */`,
    '(WITH pg_class AS (SELECT 1 AS relname) SELECT relname FROM pg_class) UNION SELECT relname::text FROM pg_class',
    'SELECT relname::text FROM (pg_class)',
    `(WITH pg_class AS (SELECT 'a' AS c) SELECT c FROM pg_class) UNION ALL (SELECT 'b') LIMIT (SELECT count(*) FROM pg_class)`,
  ])('refuses a system catalog read in %j', async (sql) => {
    await expect(baseSqlExecutorService.executeQuerySql(baseId, sql)).rejects.toThrow(
      'An error occurred while checking table access'
    );
  });

  it('runs a query with nested comments and a parenthesized operand', async () => {
    const result = await baseSqlExecutorService.executeQuerySql(
      baseId,
      `(SELECT * FROM ${tableDbName} /* a /* nested */ note */) UNION ALL SELECT * FROM ${tableDbName} -- note\r`
    );
    expect(result).toBeDefined();
  });

  it('read only role can read base', async () => {
    await expect(
      baseSqlExecutorService.executeQuerySql(baseId2, `select * from ${tableDbName}`, {
        projectionTableDbNames: [tableDbName.replaceAll('"', '')],
      })
    ).rejects.toThrow('permission denied for schema');
  });

  it('prisma service can execute sql', async () => {
    await prismaService.$queryRawUnsafe(`create table test (id int)`);
    await prismaService.$queryRawUnsafe(`drop table test`);
  });
});
