import { HttpErrorCode } from '@teable/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AggregationOpenApiController } from '../aggregation/open-api/aggregation-open-api.controller';
import { ShareController } from '../share/share.controller';
import { SpaceDataDbMigrationGuardService } from './space-data-db-migration-guard.service';

describe('SpaceDataDbMigrationGuardService', () => {
  const prismaService = {
    spaceDataDbMigrationJob: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    baseDataDbMoveJob: {
      findFirst: vi.fn(),
    },
    base: {
      findUnique: vi.fn(),
    },
    tableMeta: {
      findUnique: vi.fn(),
    },
  };

  beforeEach(() => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockReset();
    prismaService.spaceDataDbMigrationJob.findMany.mockReset().mockResolvedValue([]);
    prismaService.baseDataDbMoveJob.findFirst.mockReset().mockResolvedValue(null);
    prismaService.base.findUnique.mockReset();
    prismaService.tableMeta.findUnique.mockReset();
  });

  it('allows writes when no active migration job exists for the space', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcxxx')).resolves.toBeUndefined();

    expect(prismaService.spaceDataDbMigrationJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spaceId: 'spcxxx' }),
      })
    );
  });

  it('allows writes when the migration job table has not been deployed yet', async () => {
    const missingTableError = Object.assign(
      new Error(
        'The table `public.space_data_db_migration_job` does not exist in the current database.'
      ),
      { code: 'P2021' }
    );
    prismaService.spaceDataDbMigrationJob.findFirst.mockRejectedValue(missingTableError);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcxxx')).resolves.toBeUndefined();

    expect(prismaService.spaceDataDbMigrationJob.findMany).not.toHaveBeenCalled();
  });

  it('rejects writes for a space that has an active migration job', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue({
      id: 'sdmjxxx',
      state: 'freezing_writes',
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcxxx')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        errorCode: 'SPACE_DATA_DB_MIGRATING',
        migrationJobId: 'sdmjxxx',
      }),
    });
  });

  it('does not treat test-only migration jobs as source write blockers', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockImplementation(async (args) => {
      expect(args).toMatchObject({
        where: {
          spaceId: 'spcxxx',
          switchOnCompletion: true,
        },
      });
      return null;
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcxxx')).resolves.toBeUndefined();
  });

  it.each([
    { spaceId: 'spcxxx', inventory: null },
    { spaceId: 'spcother', inventory: { spaceIds: ['spcxxx'] } },
    { spaceId: 'spcother', inventory: { relatedSpaces: { spaces: [{ spaceId: 'spcxxx' }] } } },
  ])('degrades searches for a space covered by an active migration: %j', async (job) => {
    prismaService.tableMeta.findUnique.mockResolvedValue({
      baseId: 'bsexxx',
      base: { spaceId: 'spcxxx' },
    });
    prismaService.spaceDataDbMigrationJob.findMany.mockResolvedValue([
      { id: 'sdmjxxx', state: 'copying', ...job },
    ]);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(
      service.assertTableRecordSearchReadable('tblxxx', { search: ['needle'] })
    ).rejects.toMatchObject({
      code: HttpErrorCode.TOO_MANY_REQUESTS,
      data: expect.objectContaining({
        errorCode: 'SPACE_DATA_DB_MIGRATING',
        migrationJobId: 'sdmjxxx',
      }),
    });
    await expect(service.assertTableRecordSearchReadable('tblxxx', {})).resolves.toBeUndefined();
  });

  it('allows searches without looking up the table when no migration is active', async () => {
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);
    await expect(
      service.assertTableRecordSearchReadable('tblxxx', { search: ['needle'] })
    ).resolves.toBeUndefined();
    expect(prismaService.tableMeta.findUnique).not.toHaveBeenCalled();
  });

  it('allows searches when active migrations cover only other spaces', async () => {
    prismaService.tableMeta.findUnique.mockResolvedValue({ base: { spaceId: 'spcxxx' } });
    prismaService.spaceDataDbMigrationJob.findMany.mockResolvedValue([
      {
        id: 'sdmjother',
        state: 'copying',
        spaceId: 'spcother',
        inventory: { spaceIds: ['spcanother'] },
      },
    ]);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);
    await expect(
      service.assertTableRecordSearchReadable('tblxxx', { search: ['needle'] })
    ).resolves.toBeUndefined();
  });

  it('allows searches before the migration jobs table has been deployed', async () => {
    const missingTable = Object.assign(
      new Error(
        'The table `public.space_data_db_migration_job` does not exist in the current database.'
      ),
      { code: 'P2021' }
    );
    prismaService.spaceDataDbMigrationJob.findMany.mockRejectedValueOnce(missingTable);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);
    await expect(
      service.assertTableRecordSearchReadable('tblxxx', { search: ['needle'] })
    ).resolves.toBeUndefined();
  });

  it('propagates migration read failures other than a missing jobs table', async () => {
    const failure = new Error('connection lost');
    prismaService.spaceDataDbMigrationJob.findMany.mockRejectedValueOnce(failure);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);
    await expect(
      service.assertTableRecordSearchReadable('tblxxx', { search: ['needle'] })
    ).rejects.toBe(failure);
  });

  it('allows record writes during the online copy phase while schema writes stay blocked', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockImplementation(async (args) => {
      const states = args?.where?.state?.in ?? [];
      if (states.includes('copying')) {
        return {
          id: 'sdmjcopy',
          state: 'copying',
        };
      }
      return null;
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceSchemaWritable('spcxxx')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        errorCode: 'SPACE_DATA_DB_MIGRATING',
        migrationState: 'copying',
      }),
    });
    await expect(service.assertSpaceRecordWritable('spcxxx')).resolves.toBeUndefined();
  });

  it('blocks record writes during freezing even for test-only initial gates', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockImplementation(async (args) => {
      expect(args).toMatchObject({
        where: {
          spaceId: 'spcxxx',
          state: { in: ['freezing_writes', 'switching'] },
        },
      });
      expect(args.where).not.toHaveProperty('switchOnCompletion');
      return {
        id: 'sdmjtest',
        state: 'freezing_writes',
      };
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceRecordWritable('spcxxx')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        errorCode: 'SPACE_DATA_DB_MIGRATING',
        migrationJobId: 'sdmjtest',
      }),
    });
  });

  it('allows writes when the migration job table has not been migrated yet', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockRejectedValue(
      Object.assign(new Error('The table `public.space_data_db_migration_job` does not exist'), {
        code: 'P2021',
      })
    );
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcxxx')).resolves.toBeUndefined();
  });

  it('rejects writes for a related space included in a grouped active migration job', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    prismaService.spaceDataDbMigrationJob.findMany.mockResolvedValue([
      {
        id: 'sdmjgroup',
        state: 'copying',
        spaceId: 'spcprimary',
        inventory: {
          spaceIds: ['spcprimary', 'spcrelated'],
        },
      },
    ]);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceWritable('spcrelated')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        errorCode: 'SPACE_DATA_DB_MIGRATING',
        migrationJobId: 'sdmjgroup',
      }),
    });
  });

  it('resolves base and table ids to space ids before checking the freeze', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    prismaService.base.findUnique.mockResolvedValue({ spaceId: 'spcxxx' });
    prismaService.tableMeta.findUnique.mockResolvedValue({
      baseId: 'bsexxx',
      base: { spaceId: 'spcxxx' },
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await service.assertBaseWritable('bsexxx');
    await service.assertTableWritable('tblxxx');

    expect(prismaService.base.findUnique).toHaveBeenCalledWith({
      where: { id: 'bsexxx' },
      select: { spaceId: true },
    });
    expect(prismaService.tableMeta.findUnique).toHaveBeenCalledWith({
      where: { id: 'tblxxx' },
      select: { baseId: true, base: { select: { spaceId: true } } },
    });
    expect(prismaService.baseDataDbMoveJob.findFirst).toHaveBeenCalled();
    expect(prismaService.spaceDataDbMigrationJob.findFirst).toHaveBeenCalledTimes(2);
  });

  it('uses the active transaction client for id resolution but root client for migration jobs', async () => {
    const txClient = {
      spaceDataDbMigrationJob: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      baseDataDbMoveJob: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      base: {
        findUnique: vi.fn().mockResolvedValue({ spaceId: 'spctx' }),
      },
      tableMeta: {
        findUnique: vi.fn().mockResolvedValue({
          baseId: 'bsetx',
          base: { spaceId: 'spctx' },
        }),
      },
    };
    const rootPrisma = {
      ...prismaService,
      txClient: vi.fn().mockReturnValue(txClient),
    };
    rootPrisma.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    rootPrisma.baseDataDbMoveJob.findFirst.mockResolvedValue(null);
    const service = new SpaceDataDbMigrationGuardService(rootPrisma as never);

    await service.assertBaseWritable('bsetx');
    await service.assertTableWritable('tbltx');

    expect(txClient.base.findUnique).toHaveBeenCalledWith({
      where: { id: 'bsetx' },
      select: { spaceId: true },
    });
    expect(txClient.tableMeta.findUnique).toHaveBeenCalledWith({
      where: { id: 'tbltx' },
      select: { baseId: true, base: { select: { spaceId: true } } },
    });
    expect(rootPrisma.spaceDataDbMigrationJob.findFirst).toHaveBeenCalledTimes(2);
    expect(rootPrisma.baseDataDbMoveJob.findFirst).toHaveBeenCalled();
    expect(txClient.spaceDataDbMigrationJob.findFirst).not.toHaveBeenCalled();
    expect(prismaService.base.findUnique).not.toHaveBeenCalled();
    expect(prismaService.tableMeta.findUnique).not.toHaveBeenCalled();
  });

  it('does not poison the active transaction when the migration job table is missing', async () => {
    const missingTableError = Object.assign(
      new Error(
        'The table `public.space_data_db_migration_job` does not exist in the current database.'
      ),
      { code: 'P2021' }
    );
    const txClient = {
      spaceDataDbMigrationJob: {
        findFirst: vi.fn().mockRejectedValue(new Error('should not use transaction client')),
        findMany: vi.fn(),
      },
      baseDataDbMoveJob: {
        findFirst: vi.fn().mockRejectedValue(new Error('should not use transaction client')),
      },
      base: {
        findUnique: vi.fn().mockResolvedValue({ spaceId: 'spctx' }),
      },
      tableMeta: {
        findUnique: vi.fn().mockResolvedValue({
          baseId: 'bsetx',
          base: { spaceId: 'spctx' },
        }),
      },
    };
    const rootPrisma = {
      ...prismaService,
      txClient: vi.fn().mockReturnValue(txClient),
    };
    rootPrisma.spaceDataDbMigrationJob.findFirst.mockRejectedValue(missingTableError);
    rootPrisma.baseDataDbMoveJob.findFirst.mockResolvedValue(null);
    const service = new SpaceDataDbMigrationGuardService(rootPrisma as never);

    await expect(service.assertTableWritable('tbltx')).resolves.toBeUndefined();

    expect(txClient.tableMeta.findUnique).toHaveBeenCalledWith({
      where: { id: 'tbltx' },
      select: { baseId: true, base: { select: { spaceId: true } } },
    });
    expect(rootPrisma.spaceDataDbMigrationJob.findFirst).toHaveBeenCalledTimes(1);
    expect(txClient.spaceDataDbMigrationJob.findFirst).not.toHaveBeenCalled();
  });

  it('rejects writes when a base data-db move job is active', async () => {
    prismaService.base.findUnique.mockResolvedValue({ spaceId: 'spcxxx' });
    prismaService.baseDataDbMoveJob.findFirst.mockResolvedValue({
      id: 'bdmjxxx',
      state: 'copying_base_schema',
    });
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertBaseWritable('bsexxx')).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        errorCode: 'BASE_DATA_DB_MOVING',
        moveJobId: 'bdmjxxx',
      }),
    });
  });

  it('guards every expensive aggregation and shared-view search entrypoint', async () => {
    const migrationError = new Error('search degraded');
    const searchGuard = {
      assertTableRecordSearchReadable: vi.fn().mockRejectedValue(migrationError),
    };
    const aggregationController = new AggregationOpenApiController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      searchGuard as never,
      {} as never
    );
    const shareController = new ShareController(
      {} as never,
      {} as never,
      {} as never,
      searchGuard as never
    );
    const query = { search: ['needle'] } as never;
    const shareRequest = { shareInfo: { tableId: 'tblxxx' } };

    await expect(aggregationController.getSearchCount('tblxxx', query)).rejects.toBe(
      migrationError
    );
    await expect(aggregationController.getSearchIndex('tblxxx', query)).rejects.toBe(
      migrationError
    );
    await expect(shareController.getSearchCount(shareRequest, query)).rejects.toBe(migrationError);
    await expect(shareController.getSearchIndex(shareRequest, query)).rejects.toBe(migrationError);
    await expect(shareController.getRecordDocIds(shareRequest, query)).rejects.toBe(migrationError);
    expect(searchGuard.assertTableRecordSearchReadable).toHaveBeenCalledTimes(5);
  });

  it('rejects writes when the space data database is marked read_only', async () => {
    const dataDbHealthService = {
      getHealthStateForSpace: vi.fn().mockResolvedValue('read_only'),
    };
    const service = new SpaceDataDbMigrationGuardService(
      prismaService as never,
      dataDbHealthService as never
    );

    await expect(service.assertSpaceRecordWritable('spcxxx')).rejects.toMatchObject({
      status: 409,
    });
    expect(dataDbHealthService.getHealthStateForSpace).toHaveBeenCalledWith('spcxxx');
    // Fail-fast means the migration lookup never runs.
    expect(prismaService.spaceDataDbMigrationJob.findFirst).not.toHaveBeenCalled();
  });

  it('lets writes flow for degraded or unreachable health states', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    for (const state of ['healthy', 'degraded', 'unreachable', 'untracked']) {
      const dataDbHealthService = {
        getHealthStateForSpace: vi.fn().mockResolvedValue(state),
      };
      const service = new SpaceDataDbMigrationGuardService(
        prismaService as never,
        dataDbHealthService as never
      );
      await expect(service.assertSpaceRecordWritable('spcxxx')).resolves.toBeUndefined();
    }
  });

  it('skips the health check when the health service is absent', async () => {
    prismaService.spaceDataDbMigrationJob.findFirst.mockResolvedValue(null);
    const service = new SpaceDataDbMigrationGuardService(prismaService as never);

    await expect(service.assertSpaceRecordWritable('spcxxx')).resolves.toBeUndefined();
  });
});
