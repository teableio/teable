import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createScopedDataPrismaClient, DataPrismaService } from '@teable/db-data-prisma';
import { defaultPgPoolFactory, PgPoolRegistry, PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IClsStore } from '../types/cls';

const databaseUrl = process.env.RECORD_ACTOR_PG_URL ?? process.env.PRISMA_DATABASE_URL;
if (process.env.UNIT_POSTGRES_REQUIRED === '1' && !databaseUrl) {
  throw new Error(
    'PRISMA_DATABASE_URL is required under UNIT_POSTGRES_REQUIRED=1 for the scoped client lifecycle postgres tests'
  );
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe.skipIf(!databaseUrl)(
  'Prisma and scoped data client transaction/retirement lifecycle (real PostgreSQL)',
  () => {
    let cls: ClsService<IClsStore>;
    let registry: PgPoolRegistry;
    let meta: PrismaService;
    let data: DataPrismaService;
    let observer: Pool;
    let tempSchema: string;
    const request = <T>(work: () => T) =>
      cls.runWith(
        {
          tx: {},
          dataTx: {},
          user: { id: 'system' },
        } as IClsStore,
        work
      );

    beforeAll(async () => {
      if (!databaseUrl) throw new Error('An explicitly owned PostgreSQL URL is required');
      cls = new ClsService<IClsStore>(new AsyncLocalStorage());
      registry = new PgPoolRegistry(defaultPgPoolFactory);
      const lease = registry.acquire(databaseUrl);
      observer = lease.pool;
      const schema = new URL(databaseUrl).searchParams.get('schema') ?? 'public';
      meta = new PrismaService(cls as never, lease, schema);
      data = new DataPrismaService(cls as never, registry.acquire(databaseUrl), schema);
      await meta.$connect();
      await data.$connect();
      tempSchema = `bse${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      await observer.query(`CREATE SCHEMA "${tempSchema}"`);
    });

    afterAll(async () => {
      if (observer && tempSchema) {
        await observer.query(`DROP SCHEMA IF EXISTS "${tempSchema}" CASCADE`);
      }
      await data?.onModuleDestroy();
      await meta?.onModuleDestroy();
      await registry?.onApplicationShutdown();
    });

    it.each(['data', 'meta', 'scoped'] as const)(
      'does not classify a fallible post-commit callback as %s rollback',
      async (owner) => {
        const scoped =
          owner === 'scoped'
            ? createScopedDataPrismaClient(
                registry.acquire(databaseUrl!),
                new URL(databaseUrl!).searchParams.get('schema') ?? 'public'
              )
            : undefined;
        const transactionOwner = scoped ?? (owner === 'meta' ? meta : data);
        const rollback = vi.fn(async () => undefined);
        const failure = new Error('Post-commit delivery failed');
        try {
          await expect(
            request(() =>
              transactionOwner.$tx(async (transaction) => {
                // Register the failing callback first: the rollback marker must run before it.
                expect(
                  transactionOwner.afterCommit(async () => {
                    throw failure;
                  })
                ).toBe(true);
                expect(transactionOwner.afterRollback(rollback)).toBe(true);
                await transaction.$queryRawUnsafe('SELECT 1');
              })
            )
          ).rejects.toBe(failure);
          expect(rollback).not.toHaveBeenCalled();
        } finally {
          await scoped?.$disconnect();
        }
      }
    );

    it('runs scoped rollback callbacks only after its actual transaction rolls back', async () => {
      const scoped = createScopedDataPrismaClient(
        registry.acquire(databaseUrl!),
        new URL(databaseUrl!).searchParams.get('schema') ?? 'public'
      );
      const failure = new Error('Rollback scoped DDL');
      let rolledBack = false;
      try {
        await expect(
          scoped.$tx(async (transaction) => {
            await transaction.$executeRawUnsafe(
              `CREATE TABLE "${tempSchema}"."scoped_rollback" (marker text)`
            );
            expect(
              scoped.afterRollback(async () => {
                const result = await observer.query<{ relation: string | null }>(
                  'SELECT to_regclass($1)::text AS relation',
                  [`${tempSchema}.scoped_rollback`]
                );
                expect(result.rows[0]?.relation).toBeNull();
                rolledBack = true;
              })
            ).toBe(true);
            expect(rolledBack).toBe(false);
            throw failure;
          })
        ).rejects.toBe(failure);
        expect(rolledBack).toBe(true);
      } finally {
        await scoped.$disconnect();
      }
    });

    it('permanently retires a scoped client without preventing its already-active transaction from finishing', async () => {
      const scoped = createScopedDataPrismaClient(
        registry.acquire(databaseUrl!),
        new URL(databaseUrl!).searchParams.get('schema') ?? 'public'
      );
      const retainedDelegate = scoped.recordTrash;
      let retirement: Promise<void> | undefined;
      try {
        await scoped.$tx(async (transaction) => {
          retirement = scoped.$disconnect();
          await retirement;
          expect(scoped.txClient()).toBe(transaction);
          await scoped.$tx(async (nested) => {
            expect(nested).toBe(transaction);
            await nested.$queryRawUnsafe('SELECT 1');
          });
          await scoped.$queryRawUnsafe('SELECT 1');
          await retainedDelegate.count({ where: { tableId: 'tblNoSuchRetiredFixture' } });
        });
        await retirement;
        await expect(scoped.$tx(async () => undefined)).rejects.toThrow('has been retired');
        await expect(scoped.$queryRawUnsafe('SELECT 1')).rejects.toThrow('has been retired');
        await expect(async () => scoped.$connect()).rejects.toThrow('has been retired');
        await expect(async () => retainedDelegate.count()).rejects.toThrow('has been retired');
        expect(() => scoped.txClient()).toThrow('has been retired');
      } finally {
        await retirement;
        await scoped.$disconnect();
      }
    });

    it('waits for every active root transaction before physical retirement completes', async () => {
      const scoped = createScopedDataPrismaClient(
        registry.acquire(databaseUrl!),
        new URL(databaseUrl!).searchParams.get('schema') ?? 'public'
      );
      const firstEntered = deferred();
      const secondEntered = deferred();
      const finishFirst = deferred();
      const finishSecond = deferred();
      const first = scoped.$tx(async (transaction) => {
        firstEntered.resolve();
        await finishFirst.promise;
        await transaction.$queryRawUnsafe('SELECT 1');
      });
      const second = scoped.$tx(async (transaction) => {
        secondEntered.resolve();
        await finishSecond.promise;
        await transaction.$queryRawUnsafe('SELECT 1');
      });
      let retirementCompleted = false;
      try {
        await Promise.all([firstEntered.promise, secondEntered.promise]);
        const retirement = scoped.$disconnect().then(() => {
          retirementCompleted = true;
        });
        await expect(scoped.$queryRawUnsafe('SELECT 1')).rejects.toThrow('has been retired');
        finishFirst.resolve();
        await first;
        expect(retirementCompleted).toBe(false);
        finishSecond.resolve();
        await second;
        await retirement;
        expect(retirementCompleted).toBe(true);
      } finally {
        finishFirst.resolve();
        finishSecond.resolve();
        await Promise.allSettled([first, second]);
        await scoped.$disconnect();
      }
    });
  }
);
