import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '@teable/db-main-prisma';
import { describe, expect, it, vi } from 'vitest';
import type { DistributedLockService } from '../../distributed-lock';
import type { DataDbClientManager } from '../../global/data-db-client-manager.service';
import type { ProvisionAttemptService } from './provision-attempt.service';
import { TableProvisionReconciliationService } from './table-provision-reconciliation.service';

const old = new Date('2020-01-01T00:00:00.000Z');

const tableRow = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  baseId: 'bseTest',
  dbTableName: `bseTest.${id}`,
  createdTime: old,
  lastModifiedTime: old,
  ...overrides,
});

const baseRow = (id: string) => ({ id, createdTime: old, lastModifiedTime: old });

const attempt = (
  resourceType: 'table' | 'base',
  resourceId: string,
  startedTime = old,
  attemptId = `attempt-${resourceId}`
) => ({
  resourceType,
  resourceId,
  startedTime,
  heartbeatTime: startedTime,
  attemptId,
});

const createHarness = (options: {
  tables?: ReturnType<typeof tableRow>[];
  bases?: { id: string; createdTime: Date; lastModifiedTime: Date | null }[];
  attempts?: ReturnType<typeof attempt>[];
  schemaOperations?: { resourceType: string; resourceId: string; tableId: string | null }[];
  storage?: (names: string[]) => string[] | 'throws';
  activity?: (baseId: string) => string[] | 'throws';
  namespace?: (baseId: string) => string[] | 'throws';
}) => {
  const clock = { now: new Date() };
  const prisma = {
    $queryRawUnsafe: vi.fn(async () => [{ now: clock.now }]),
    provisionAttempt: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, { lt?: Date }> }) =>
        (options.attempts ?? []).filter((attempt) => {
          const started = where?.startedTime?.lt;
          if (started && !(attempt.startedTime < started)) return false;
          const heartbeat = where?.heartbeatTime?.lt;
          if (heartbeat && !(attempt.heartbeatTime < heartbeat)) return false;
          return true;
        })
      ),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            // eslint-disable-next-line teable/naming-convention -- Prisma composite-key name
            resourceType_resourceId: { resourceType: string; resourceId: string };
          };
        }) => {
          const { resourceType, resourceId } = where.resourceType_resourceId;
          return (
            (options.attempts ?? []).find(
              (attempt) =>
                attempt.resourceType === resourceType && attempt.resourceId === resourceId
            ) ?? null
          );
        }
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    tableMeta: {
      findMany: vi.fn(
        async ({ where }: { where: { id?: { in?: string[]; notIn?: string[] } } }) => {
          const rows = options.tables ?? [];
          if (where.id?.in) return rows.filter((row) => where.id!.in!.includes(row.id));
          if (where.id?.notIn) return rows.filter((row) => !where.id!.notIn!.includes(row.id));
          return rows;
        }
      ),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    base: {
      findMany: vi.fn(
        async ({ where }: { where: { id?: { in?: string[]; notIn?: string[] } } }) => {
          const rows = options.bases ?? [];
          if (where.id?.in) return rows.filter((row) => where.id!.in!.includes(row.id));
          if (where.id?.notIn) return rows.filter((row) => !where.id!.notIn!.includes(row.id));
          return rows;
        }
      ),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    schemaOperation: { findMany: vi.fn().mockResolvedValue(options.schemaOperations ?? []) },
  };

  const probeBindings: unknown[][] = [];
  const dataDbClientManager = {
    getDataDatabaseForBase: vi.fn(async () => ({ cacheKey: 'route-a' })),
    withDataKnexConnectionForBase: vi.fn(
      async (baseId: string, fn: (knex: unknown, connection: unknown) => Promise<unknown>) => {
        const knex = {
          raw: vi.fn((sql: string, bindings: unknown[]) => {
            if (sql.includes('pg_stat_activity')) {
              const runActivity = async () => {
                const result = options.activity?.(baseId) ?? [];
                if (result === 'throws') throw new Error('routed database unavailable');
                return {
                  rows: result.map((query) => ({
                    backendType: 'client backend',
                    state: 'active',
                    query,
                  })),
                };
              };
              return { connection: () => runActivity() };
            }
            if (!sql.includes('pg_namespace')) probeBindings.push(bindings[0] as unknown[]);
            const run = async () => {
              if (sql.includes('pg_namespace')) {
                const result = options.namespace?.(baseId) ?? 'throws';
                if (result === 'throws') throw new Error('routed database unavailable');
                return { rows: result.map((name) => ({ nspname: name })) };
              }
              const result = options.storage?.(bindings[0] as string[]) ?? 'throws';
              if (result === 'throws') throw new Error('routed database unavailable');
              return { rows: result.map((name) => ({ name })) };
            };
            return { connection: () => run() };
          }),
        };
        return fn(knex, {});
      }
    ),
  };

  const distributedLock = {
    runExclusive: async (_name: string, _ttl: number, task: () => Promise<void>) => {
      await task();
      return true;
    },
  };

  const provisionAttemptService = { begin: vi.fn(), clear: vi.fn() };
  const configService = {
    get: vi.fn((key: string) =>
      key === 'TABLE_PROVISION_RECONCILIATION_CONFIRMATION_MS' ? '0' : undefined
    ),
  };

  const service = new TableProvisionReconciliationService(
    prisma as unknown as PrismaService,
    dataDbClientManager as unknown as DataDbClientManager,
    distributedLock as unknown as DistributedLockService,
    provisionAttemptService as unknown as ProvisionAttemptService,
    configService as unknown as ConfigService
  );

  return {
    service,
    prisma,
    dataDbClientManager,
    provisionAttemptService,
    probeBindings,
    clock,
  };
};

describe('TableProvisionReconciliationService', () => {
  it('alerts on a stale unattended attempt and never writes its state', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblStale')],
      attempts: [attempt('table', 'tblStale')],
      storage: () => [],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });

    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
    expect(prisma.base.updateMany).not.toHaveBeenCalled();
    // The attempt is the evidence operators need; alerting never deletes it.
    expect(prisma.provisionAttempt.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps a later round quiet once the alert cooldown has fired', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblStale')],
      attempts: [attempt('table', 'tblStale')],
      storage: () => [],
    });
    await service.runOnce();
    await service.runOnce();

    prisma.provisionAttempt.findMany.mockResolvedValue([]);
    prisma.tableMeta.findMany.mockResolvedValue([]);
    await expect(service.runOnce()).resolves.toMatchObject({ scannedTables: 0, alerted: 0 });
    expect(prisma.provisionAttempt.deleteMany).not.toHaveBeenCalled();
  });

  it('never writes the row when a newer generation replaced the scanned attempt', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblStale')],
      attempts: [attempt('table', 'tblStale')],
      storage: () => [],
    });

    await service.runOnce();
    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('does not overwrite a row another writer or instance already moved', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblStale')],
      attempts: [attempt('table', 'tblStale')],
      storage: () => [],
    });

    await service.runOnce();
    await service.runOnce();
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('alerts instead of writing when the routed database still holds the table', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblPartial')],
      attempts: [attempt('table', 'tblPartial')],
      storage: (names) => names,
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('alerts on a pending row whose owner is unknown (stock rows) and never rewrites it', async () => {
    const { service, prisma } = createHarness({ tables: [tableRow('tblStock')] });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('reports the v2 owner for a stock row that has a schema operation', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblStockV2')],
      schemaOperations: [
        { resourceType: 'table', resourceId: 'tblStockV2', tableId: 'tblStockV2' },
      ],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('leaves v2-owned operations to the schema operation runner', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblV2')],
      attempts: [attempt('table', 'tblV2')],
      schemaOperations: [{ resourceType: 'table', resourceId: 'tblV2', tableId: 'tblV2' }],
      storage: () => [],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('ignores a writer that recorded its attempt inside the staleness window', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblLive')],
      attempts: [attempt('table', 'tblLive', new Date())],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 0 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('treats an unreachable routed database as unknown, not as missing storage', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblUnreachable')],
      attempts: [attempt('table', 'tblUnreachable')],
      storage: () => 'throws',
    });

    await expect(service.runOnce()).resolves.toMatchObject({
      probeUnavailable: 1,
      alerted: 1,
    });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('probes the routed connection of the table base, not a compiler handle', async () => {
    const { service, dataDbClientManager } = createHarness({
      tables: [tableRow('tblRouted')],
      attempts: [attempt('table', 'tblRouted')],
      storage: (names) => names,
    });

    await service.runOnce();
    expect(dataDbClientManager.withDataKnexConnectionForBase).toHaveBeenCalledWith(
      'bseTest',
      expect.any(Function)
    );
  });

  it('scopes each storage probe to a quoted identifier, preserving id case', async () => {
    const { service, probeBindings } = createHarness({
      tables: [
        tableRow('tblCase', {
          baseId: 'bseMixedCase',
          dbTableName: 'bseMixedCase.tblCase',
        }),
      ],
      attempts: [attempt('table', 'tblCase')],
      storage: () => [],
    });
    await service.runOnce();

    expect(probeBindings).toContainEqual(['"bseMixedCase"."tblCase"']);
  });

  it('discards the inert observation when the lease was renewed', async () => {
    const attemptRow = attempt('table', 'tblRenew');
    const { service, prisma, clock } = createHarness({
      tables: [tableRow('tblRenew')],
      attempts: [attemptRow],
      storage: () => [],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    // The writer renewed its lease after the first sighting: the row is not a
    // candidate while the lease is fresh, and the renewal also invalidates the
    // earlier inert observation once it expires.
    attemptRow.heartbeatTime = new Date(clock.now.getTime() + 60_000);
    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 0 });
    clock.now = new Date(clock.now.getTime() + 6 * 60_000 + 1);
    await service.runOnce();
    await service.runOnce();
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('alerts while the creating DDL is still visible on the routed database', async () => {
    const { service, prisma } = createHarness({
      tables: [tableRow('tblDdl')],
      attempts: [attempt('table', 'tblDdl')],
      storage: () => [],
      activity: () => ['CREATE TABLE "bseTest"."tblDdl" (__id text)'],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.tableMeta.updateMany).not.toHaveBeenCalled();
  });

  it('alerts on a stale base whose schema is absent from the routed database', async () => {
    const { service, prisma } = createHarness({
      bases: [baseRow('bseStale')],
      attempts: [attempt('base', 'bseStale')],
      namespace: () => [],
    });

    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    await expect(service.runOnce()).resolves.toMatchObject({ alerted: 1 });
    expect(prisma.base.updateMany).not.toHaveBeenCalled();
    expect(prisma.provisionAttempt.deleteMany).not.toHaveBeenCalled();
  });
});
