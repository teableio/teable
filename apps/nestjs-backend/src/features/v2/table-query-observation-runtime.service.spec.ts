import type { ConfigService } from '@nestjs/config';
import type { PgPoolRegistry } from '@teable/db-main-prisma';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TableQueryObservationRuntimeService } from './table-query-observation-runtime.service';

const mocks = vi.hoisted(() => ({
  bufferStop: vi.fn(),
  bufferPublish: vi.fn(),
  createDb: vi.fn(),
  ensureSchema: vi.fn(),
  pruneBefore: vi.fn().mockResolvedValue({ isErr: () => false }),
  findPublishedQueryWorkload: vi.fn().mockResolvedValue({ isErr: () => false, value: [] }),
  findSearchHeatByTable: vi.fn().mockResolvedValue({ isErr: () => false, value: [] }),
  repositoryConstructor: vi.fn(),
}));

vi.mock('@teable/v2-adapter-db-postgres-pg', () => ({
  createV2PostgresDb: mocks.createDb,
}));

vi.mock('@teable/v2-adapter-table-query-ops-postgres', () => ({
  ensureTableQueryObservationSchema: mocks.ensureSchema,
  PostgresTableQueryObservationRepository: class PostgresTableQueryObservationRepository {
    constructor(db: unknown, options: unknown) {
      mocks.repositoryConstructor(db, options);
    }

    pruneBefore = mocks.pruneBefore;
    findPublishedQueryWorkload = mocks.findPublishedQueryWorkload;
    findSearchHeatByTable = mocks.findSearchHeatByTable;
  },
}));

vi.mock('@teable/v2-table-query-ops', () => ({
  executablePhase1RemediationKindValues: ['create_filter_index', 'repair_index'],
  BufferedTableQueryObservationPublisher: class BufferedTableQueryObservationPublisher {
    constructor(
      readonly sink: unknown,
      readonly options: unknown
    ) {}

    stop = mocks.bufferStop;
    publish = mocks.bufferPublish;
  },
}));

const databaseUrl = 'postgresql://teable:secret@db.example.com:5432/teable';

const createService = () => {
  const configService = {
    get: vi.fn((key: string) => (key === 'PRISMA_DATABASE_URL' ? databaseUrl : undefined)),
  };
  const release = vi.fn().mockResolvedValue(undefined);
  const pool = {};
  const pgPoolRegistry = {
    acquire: vi.fn().mockReturnValue({ pool, release }),
  };
  const destroy = vi.fn().mockResolvedValue(undefined);
  const db = { destroy };
  mocks.createDb.mockResolvedValue(db);
  mocks.ensureSchema.mockResolvedValue(undefined);

  return {
    service: new TableQueryObservationRuntimeService(
      configService as unknown as ConfigService,
      pgPoolRegistry as unknown as PgPoolRegistry
    ),
    configService,
    db,
    destroy,
    pgPoolRegistry,
    pool,
    release,
  };
};

describe('TableQueryObservationRuntimeService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates one process-wide runtime on an isolated max-two pool', async () => {
    const { service, pgPoolRegistry, pool } = createService();

    const [first, second] = await Promise.all([service.get(), service.get()]);

    expect(first).toBe(second);
    expect(pgPoolRegistry.acquire).toHaveBeenCalledOnce();
    expect(pgPoolRegistry.acquire).toHaveBeenCalledWith(databaseUrl, {
      applicationName: 'teable-table-query-observation',
      connectionTimeoutMillis: 5_000,
      max: 2,
      poolName: 'table-query-observation',
    });
    expect(mocks.createDb).toHaveBeenCalledWith(
      { pg: { connectionString: databaseUrl } },
      { pool }
    );
    expect(mocks.ensureSchema).toHaveBeenCalledOnce();
    expect(mocks.repositoryConstructor).toHaveBeenCalledWith(expect.anything(), {
      lockTimeoutMs: 250,
      statementTimeoutMs: 500,
    });
    expect(first).toMatchObject({ db: expect.anything(), publisher: expect.anything() });
  });

  it('initializes observation storage for an analyzer with no auto-accept setting', async () => {
    const { service, configService } = createService();
    configService.get.mockImplementation((key: string) => {
      if (key === 'PRISMA_DATABASE_URL') return databaseUrl;
      if (key === 'V2_TABLE_QUERY_OPS_ENABLED') return 'true';
      if (key === 'V2_TABLE_QUERY_OPS_ANALYZER_ENABLED') return 'true';
      if (key === 'V2_TABLE_QUERY_OPS_ENSURE_SCHEMA') return 'true';
      return undefined;
    });
    await service.get();
    expect(mocks.ensureSchema).toHaveBeenCalledOnce();
    await service.dispose();
  });

  it('never bootstraps observation DDL in shadow mode', async () => {
    const { service, configService } = createService();
    configService.get.mockImplementation((key: string) => {
      if (key === 'PRISMA_DATABASE_URL') return databaseUrl;
      if (key === 'V2_TABLE_QUERY_OPS_ENABLED') return 'true';
      if (key === 'V2_TABLE_QUERY_OPS_AUTO_ACCEPT') return 'shadow';
      if (key === 'V2_TABLE_QUERY_OPS_ENSURE_SCHEMA') return 'true';
      return undefined;
    });
    const runtime = await service.get();
    expect(runtime?.repository).toBeDefined();
    expect(mocks.ensureSchema).not.toHaveBeenCalled();
    await service.dispose();
  });

  it('can use a pre-provisioned observation schema without running DDL', async () => {
    const { service, configService } = createService();
    configService.get.mockImplementation((key: string) => {
      if (key === 'PRISMA_DATABASE_URL') return databaseUrl;
      if (key === 'V2_TABLE_QUERY_OPS_ENSURE_SCHEMA') return 'false';
      return undefined;
    });

    await service.get();

    expect(mocks.ensureSchema).not.toHaveBeenCalled();
  });

  it('retries through its stable publisher after a transient initialization failure', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { service } = createService();
    mocks.createDb.mockRejectedValueOnce(new Error('temporary setup failure'));

    service.publish({} as never, {} as never);
    await expect(service.get()).resolves.toBeUndefined();
    expect(mocks.bufferPublish).not.toHaveBeenCalled();

    now.mockReturnValue(6_001);
    service.publish({} as never, {} as never);
    await expect(service.get()).resolves.toBeDefined();
    await Promise.resolve();

    expect(mocks.createDb).toHaveBeenCalledTimes(2);
    expect(mocks.bufferPublish).toHaveBeenCalledOnce();
    now.mockRestore();
  });

  it('degrades instead of rejecting when pool acquisition throws synchronously', async () => {
    const { service, pgPoolRegistry } = createService();
    pgPoolRegistry.acquire.mockImplementationOnce(() => {
      throw new Error('registry shutting down');
    });

    await expect(service.get()).resolves.toBeUndefined();
  });

  it('keeps the runtime active and retries when schema ensure fails', async () => {
    vi.useFakeTimers();
    const { service, destroy, release } = createService();
    mocks.ensureSchema.mockRejectedValueOnce(new Error('schema unavailable'));

    await expect(service.get()).resolves.toBeDefined();
    await Promise.resolve();
    expect(mocks.ensureSchema).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.ensureSchema).toHaveBeenCalledTimes(2);
    expect(destroy).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await service.dispose();
    vi.useRealTimers();
  });

  it('prunes expired shards after startup delay and every hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-28T00:00:00.000Z'));
    const { service } = createService();
    await service.get();

    expect(mocks.pruneBefore).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60 * 1_000);
    expect(mocks.pruneBefore).toHaveBeenCalledTimes(1);
    expect(mocks.pruneBefore).toHaveBeenCalledWith(
      new Date('2026-08-26T00:01:00.000Z'),
      expect.any(AbortSignal)
    );

    await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    expect(mocks.pruneBefore).toHaveBeenCalledTimes(2);
    expect(mocks.pruneBefore).toHaveBeenLastCalledWith(
      new Date('2026-08-26T01:00:00.000Z'),
      expect.any(AbortSignal)
    );

    await service.dispose();
    vi.useRealTimers();
  });

  it('uses V2_TABLE_QUERY_OPS_RETENTION_DAYS when set', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-28T00:00:00.000Z'));
    const { service, configService, pgPoolRegistry } = createService();
    configService.get.mockImplementation((key: string) => {
      if (key === 'PRISMA_DATABASE_URL') return databaseUrl;
      if (key === 'V2_TABLE_QUERY_OPS_RETENTION_DAYS') return '3';
      return undefined;
    });

    expect(service.getObservationRetentionMs()).toBe(3 * 24 * 60 * 60 * 1_000);
    expect(pgPoolRegistry.acquire).not.toHaveBeenCalled();

    await service.get();
    expect(mocks.pruneBefore).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60 * 1_000);
    expect(mocks.pruneBefore).toHaveBeenCalledWith(
      new Date('2026-08-25T00:01:00.000Z'),
      expect.any(AbortSignal)
    );
    await service.dispose();
    vi.useRealTimers();
  });

  it('keeps the runtime up when delayed pruning rejects', async () => {
    vi.useFakeTimers();
    mocks.pruneBefore.mockRejectedValueOnce(new Error('disk full'));
    const { service } = createService();

    await expect(service.get()).resolves.toBeDefined();
    await vi.advanceTimersByTimeAsync(60 * 1_000);
    await expect(service.get()).resolves.toBeDefined();

    await service.dispose();
    vi.useRealTimers();
  });

  it('skips overlapping sweeps and aborts pruning before releasing the pool', async () => {
    vi.useFakeTimers();
    const { service, destroy, release } = createService();
    const prune = Promise.withResolvers<{ isErr: () => boolean }>();
    mocks.pruneBefore.mockReturnValueOnce(prune.promise);
    let disposal: Promise<void> | undefined;
    try {
      await service.get();
      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000);
      expect(mocks.pruneBefore).toHaveBeenCalledOnce();
      const signal = mocks.pruneBefore.mock.calls[0]?.[1] as AbortSignal;
      expect(signal.aborted).toBe(false);

      disposal = service.dispose();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      expect(signal.aborted).toBe(true);
      expect(mocks.pruneBefore).toHaveBeenCalledOnce();
      expect(destroy).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();

      prune.resolve({ isErr: () => false });
      await disposal;
      expect(destroy).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      prune.resolve({ isErr: () => false });
      await (disposal ?? service.dispose());
      vi.useRealTimers();
    }
  });

  it('drops pending observations before releasing its isolated pool on shutdown', async () => {
    const { service, destroy, release } = createService();
    await service.get();
    await service.dispose();

    expect(mocks.bufferStop).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it('delegates published workload ranking to the observation repository', async () => {
    const { service } = createService();
    const input = {
      baseId: 'bsePublished',
      tableId: 'tblPublished',
      since: new Date('2026-08-27T00:00:00.000Z'),
      until: new Date('2026-08-28T00:00:00.000Z'),
      sortBy: 'totalDurationMs' as const,
      limit: 10,
    };
    try {
      const result = await service.findPublishedQueryWorkload({} as never, input);

      expect(mocks.findPublishedQueryWorkload).toHaveBeenCalledWith(expect.anything(), input);
      expect(result.isErr()).toBe(false);
    } finally {
      await service.dispose();
    }
  });

  it('delegates table-level search heat reads to the observation repository', async () => {
    const { service } = createService();
    const input = {
      since: new Date('2026-08-28T00:00:00.000Z'),
      minSlowCount: 5,
      limit: 10,
    };

    const result = await service.findSearchHeatByTable({} as never, input);

    expect(mocks.findSearchHeatByTable).toHaveBeenCalledWith(expect.anything(), input);
    expect(result.isErr()).toBe(false);
  });
});
