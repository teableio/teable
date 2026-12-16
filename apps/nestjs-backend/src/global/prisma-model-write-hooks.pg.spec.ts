import { AsyncLocalStorage } from 'node:async_hooks';
import type { IModelWriteEvent, Prisma } from '@teable/db-main-prisma';
import { MetaPrismaService, PgPoolRegistry } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollaboratorModel } from '../features/model/collaborator';
import type { PerformanceCacheService } from '../performance-cache';
import type { IClsStore } from '../types/cls';

// Same convention as prisma-transaction.pg.spec.ts: the unit CI lane provisions PostgreSQL and
// requires the suite; local runs without a database skip it.
const databaseUrl = process.env.PRISMA_DATABASE_URL;
if (process.env.UNIT_POSTGRES_REQUIRED === '1' && !databaseUrl) {
  throw new Error(
    'PRISMA_DATABASE_URL is required under UNIT_POSTGRES_REQUIRED=1 for the Prisma model write hook tests'
  );
}
const describeWithPostgres = databaseUrl ? describe : describe.skip;

type ITxStore = Record<'tx' | 'dataTx', { client?: Prisma.TransactionClient }>;
type IRecorded = Pick<IModelWriteEvent, 'model' | 'operation' | 'inTransaction'> & {
  name?: string;
};

describeWithPostgres('PrismaService model write hooks', () => {
  let schema: string;
  let registry: PgPoolRegistry;
  let pool: Pool;
  let cls: ClsService<ITxStore>;
  let service: MetaPrismaService;
  let events: IRecorded[];

  const settingData = (name: string) => ({ name, content: '1', createdBy: 'usr' });

  beforeEach(async () => {
    schema = `prisma_hooks_${crypto.randomUUID().replace(/-/g, '')}`;
    registry = new PgPoolRegistry((config) => new Pool(config));
    const lease = registry.acquire(databaseUrl!, { max: 2 });
    pool = lease.pool;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    // The Setting and Collaborator models' tables, as the migrations create them.
    await pool.query(`
      CREATE TABLE "${schema}"."setting" (
        name text PRIMARY KEY,
        content text,
        created_time timestamp(3) NOT NULL DEFAULT now(),
        last_modified_time timestamp(3),
        created_by text NOT NULL,
        last_modified_by text
      );
      CREATE TABLE "${schema}"."collaborator" (
        id text PRIMARY KEY,
        role_name text NOT NULL,
        resource_type text NOT NULL,
        resource_id text NOT NULL,
        principal_id text NOT NULL,
        principal_type text NOT NULL,
        created_by text NOT NULL,
        created_time timestamp(3) NOT NULL DEFAULT now(),
        last_modified_time timestamp(3),
        last_modified_by text
      )
    `);
    cls = new ClsService<ITxStore>(new AsyncLocalStorage());
    service = new MetaPrismaService(cls, lease, schema);
    events = [];
    // Recorded after the write, so only successful writes show up.
    service.onModelWrite('Setting', ({ model, operation, args, inTransaction }) => () => {
      events.push({ model, operation, inTransaction, name: args?.where?.name ?? args?.data?.name });
    });
  });

  afterEach(async () => {
    // Drop the schema while the pool is still open: releasing the service's lease ends it.
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      try {
        await service.onModuleDestroy();
      } finally {
        await registry.onApplicationShutdown();
      }
    }
  });

  it('runs after each successful top-level write, outside a transaction, and skips reads', async () => {
    await service.onModuleInit();
    await service.setting.create({ data: settingData('a') });
    await service.setting.update({ where: { name: 'a' }, data: { content: '2' } });
    await service.setting.findMany();
    await service.setting.findUnique({ where: { name: 'a' } });
    await service.setting.count();
    await service.setting.createManyAndReturn({ data: [settingData('b')] });
    await service.setting.updateManyAndReturn({ where: { name: 'b' }, data: { content: '3' } });
    await service.txClient().setting.deleteMany({ where: { name: 'a' } });

    expect(events).toEqual([
      { model: 'Setting', operation: 'create', inTransaction: false, name: 'a' },
      { model: 'Setting', operation: 'update', inTransaction: false, name: 'a' },
      { model: 'Setting', operation: 'createManyAndReturn', inTransaction: false, name: undefined },
      { model: 'Setting', operation: 'updateManyAndReturn', inTransaction: false, name: 'b' },
      { model: 'Setting', operation: 'deleteMany', inTransaction: false, name: 'a' },
    ]);
  });

  it('skips the after-write part of a failed write and surfaces either part failing', async () => {
    await service.setting.create({ data: settingData('dup') });
    events = [];

    await expect(service.setting.create({ data: settingData('dup') })).rejects.toMatchObject({
      code: 'P2002',
    });
    expect(events).toEqual([]);

    const content = async () =>
      (await pool.query(`SELECT content FROM "${schema}"."setting"`)).rows;
    let failBefore = true;
    service.onModelWrite('Setting', () => {
      if (failBefore) throw new Error('before write failed');
      return () => {
        throw new Error('after write failed');
      };
    });
    // A hook that throws before the write stops it, as a `$use` middleware did before `next`.
    await expect(
      service.setting.update({ where: { name: 'dup' }, data: { content: '2' } })
    ).rejects.toThrow('before write failed');
    expect(await content()).toEqual([{ content: '1' }]);

    // One that throws after it leaves the write in place.
    failBefore = false;
    await expect(
      service.setting.update({ where: { name: 'dup' }, data: { content: '3' } })
    ).rejects.toThrow('after write failed');
    expect(await content()).toEqual([{ content: '3' }]);
  });

  it('rejects collaborator args it cannot read cache keys from before deleting anything', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    new CollaboratorModel(
      service,
      { del } as unknown as PerformanceCacheService,
      cls as unknown as ClsService<IClsStore>
    );
    const collaborator = (id: string, resourceId: string) => ({
      id,
      roleName: 'editor',
      resourceType: 'space',
      resourceId,
      principalId: 'usr1',
      principalType: 'user',
      createdBy: 'usr0',
    });
    await service.collaborator.createMany({
      data: [collaborator('cl1', 'spc1'), collaborator('cl2', 'spc2')],
    });
    del.mockClear();

    // Prisma ignores `in: undefined`, so this would delete every collaborator of `usr1`.
    await expect(
      service.collaborator.deleteMany({
        where: { principalId: 'usr1', resourceId: { in: undefined } },
      })
    ).rejects.toThrow(TypeError);
    const ids = async () =>
      (await pool.query(`SELECT id FROM "${schema}"."collaborator" ORDER BY id`)).rows;
    expect(await ids()).toEqual([{ id: 'cl1' }, { id: 'cl2' }]);
    expect(del).not.toHaveBeenCalled();

    await service.collaborator.deleteMany({
      where: { principalId: 'usr1', resourceId: { in: ['spc1'] } },
    });
    expect(await ids()).toEqual([{ id: 'cl2' }]);
    expect(del.mock.calls).toEqual([['collaborator:spc1']]);
  });

  it('marks writes inside $tx, through the transaction client and txClient()', async () => {
    let afterCommit = 0;
    service.bindAfterTransaction(() => {
      afterCommit += 1;
    });

    await cls.runWith({ tx: {}, dataTx: {} }, async () => {
      await service.$tx(async (tx) => {
        await tx.setting.create({ data: settingData('t1') });
        await service.txClient().setting.create({ data: settingData('t2') });
        await service.$tx(async (nested) => {
          await nested.setting.upsert({
            where: { name: 't3' },
            create: settingData('t3'),
            update: {},
          });
        });
        expect(afterCommit).toBe(0);
      });
      expect(service.txClient()).toBe(service);
      await service.setting.delete({ where: { name: 't1' } });
    });

    expect(afterCommit).toBe(1);
    expect(events).toEqual([
      { model: 'Setting', operation: 'create', inTransaction: true, name: 't1' },
      { model: 'Setting', operation: 'create', inTransaction: true, name: 't2' },
      { model: 'Setting', operation: 'upsert', inTransaction: true, name: 't3' },
      { model: 'Setting', operation: 'delete', inTransaction: false, name: 't1' },
    ]);
  });

  it('runs for batch and native interactive transactions and keeps the service spyable', async () => {
    await service.$transaction([
      service.setting.create({ data: settingData('b1') }),
      service.setting.create({ data: settingData('b2') }),
    ]);
    await service.$transaction(async (tx) => {
      await tx.setting.delete({ where: { name: 'b1' } });
    });

    expect(events.map(({ operation, name }) => `${operation}:${name}`)).toEqual([
      'create:b1',
      'create:b2',
      'delete:b1',
    ]);

    // e2e specs spy on the injected service's methods, and the dev query log subscribes to it.
    const spy = vi.spyOn(service, '$transaction');
    await service.$transaction(async () => undefined);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(() => service.onQueryEvent(() => undefined)).not.toThrow();
  });

  it('lets callers list the keys of a transaction client and compare two of them', async () => {
    // `$extends` gives the extended client a non-configurable own `$on` (and `$use` before
    // Prisma 6.14) that the transaction client hides, so listing a transaction client's keys
    // threw until the @prisma/client patch in patches/. A spread, console.log(tx) and a failed
    // or negated `toBe` between two clients all list their keys.
    const clients: Prisma.TransactionClient[] = [];
    await cls.runWith({ tx: {}, dataTx: {} }, () =>
      service.$tx(async (tx) => {
        clients.push(tx);
      })
    );
    await service.$transaction(async (tx) => {
      clients.push(tx);
    });

    for (const tx of clients) {
      expect(() => Reflect.ownKeys(tx)).not.toThrow();
      expect(Object.keys(tx)).not.toContain('$on');
      expect(Object.keys({ ...tx })).toContain('setting');
    }
    expect(clients[0]).not.toBe(clients[1]);
  });
});
