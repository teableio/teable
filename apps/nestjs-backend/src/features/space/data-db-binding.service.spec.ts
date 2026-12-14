/* eslint-disable sonarjs/no-duplicate-string */
import { HttpErrorCode } from '@teable/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataDbBindingService } from './data-db-binding.service';
import { encryptDataDbUrl } from './data-db-url-secret';

vi.mock('@teable/db-main-prisma', () => ({
  MetaPrismaService: class MetaPrismaService {},
  Prisma: {},
  PrismaModule: class PrismaModule {},
  PgPoolRegistry: class PgPoolRegistry {},
  PrismaService: class PrismaService {},
  ProvisionState: {},
  getDatabaseUrl: vi.fn(),
}));
vi.mock('@teable/db-data-prisma', () => ({
  DataPrismaModule: class DataPrismaModule {},
  DataPrismaService: class DataPrismaService {},
  PrismaClient: class PrismaClient {},
  getMetaDatabaseUrl: vi.fn(() => 'postgresql://test@localhost/metadata'),
}));
vi.mock('@prisma/client', () => ({
  Prisma: {},
  PrismaClient: class PrismaClient {},
}));

const dataUrl = 'postgresql://teable:secret@example.com:5432/teable_data';
const initializeEmptyTargetMode = 'initialize-empty';
const internalSchema = 'teable_meta_test';
const schemaVersion = '20260421000000_init_data_db_baseline';
const capabilities = {
  createSchema: true,
  createTable: true,
  createFunction: true,
  createTrigger: true,
  createRole: false,
  grantPrivileges: true,
  inspectActivity: true,
};

describe('DataDbBindingService', () => {
  const txClient = {
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn(),
    dataDbConnection: {
      upsert: vi.fn(),
      update: vi.fn(),
    },
    spaceDataDbBinding: {
      create: vi.fn(),
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const prismaService = {
    $tx: vi.fn(async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)),
    base: { findMany: vi.fn().mockResolvedValue([{ id: 'bsexxx' }]) },
    dataDbConnection: {
      update: vi.fn(),
    },
    spaceDataDbBinding: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const preflightService = {
    preflight: vi.fn(),
    findMissingBaseSchema: vi.fn().mockResolvedValue(undefined),
    inspectDatabaseIdentity: vi.fn(),
  };
  const baselineService = {
    withTargetLock: <T>(_url: string, _schema: string, work: () => Promise<T>) => work(),
    initialize: vi.fn(),
  };
  const dataDbClientManager = {
    invalidateConnection: vi.fn(),
  };
  const dataDbMigrationService = {
    ensureConnectionMigrated: vi.fn(),
  };
  const spaceDataDbMigrationService = {
    startMigrationForSpace: vi.fn(),
    runMigrationJob: vi.fn(),
  };
  const byodbBinding = {
    mode: 'byodb',
    state: 'ready',
    dataDbConnection: {
      id: 'dcnxxx',
      provider: 'postgres',
      encryptedUrl: encryptDataDbUrl(dataUrl),
      urlFingerprint: 'dbfp_old',
      displayHost: 'example.com:5432',
      displayDatabase: 'teable_data',
      internalSchema,
      schemaVersion,
      status: 'ready',
      capabilities,
      lastValidatedAt: new Date('2026-05-06T00:00:00.000Z'),
      lastError: null,
      createdBy: 'usrxxx',
    },
  };

  beforeEach(() => {
    vi.stubEnv('PRISMA_DATABASE_URL', 'postgresql://source.example/teable');
    txClient.dataDbConnection.upsert.mockReset().mockResolvedValue({ id: 'dcnxxx' });
    txClient.dataDbConnection.update.mockReset();
    txClient.spaceDataDbBinding.create.mockReset();
    txClient.spaceDataDbBinding.upsert.mockReset();
    txClient.spaceDataDbBinding.updateMany.mockReset();
    prismaService.$tx.mockClear();
    preflightService.preflight.mockReset();
    preflightService.inspectDatabaseIdentity.mockReset().mockResolvedValue({
      systemIdentifier: '7612345678901234567',
      databaseOid: '16384',
      databaseName: 'teable_data',
    });
    baselineService.initialize.mockReset().mockResolvedValue(schemaVersion);
    dataDbClientManager.invalidateConnection.mockReset();
    dataDbMigrationService.ensureConnectionMigrated.mockReset().mockResolvedValue([]);
    spaceDataDbMigrationService.startMigrationForSpace.mockReset().mockResolvedValue({
      jobId: 'sdmjxxx',
      connectionId: 'dcnxxx',
    });
    spaceDataDbMigrationService.runMigrationJob.mockReset().mockResolvedValue({
      state: 'succeeded',
    });
    prismaService.dataDbConnection.update.mockReset();
    prismaService.spaceDataDbBinding.findUnique.mockReset().mockResolvedValue(byodbBinding);
    prismaService.spaceDataDbBinding.updateMany.mockReset();
  });

  it('creates an encrypted connection and BYODB binding after successful preflight', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'empty',
      capabilities,
      errors: [],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never
    );

    await service.createBindingForNewSpace('spcxxx', 'usrxxx', {
      mode: 'byodb',
      url: dataUrl,
      targetMode: initializeEmptyTargetMode,
      internalSchema,
    });

    expect(preflightService.preflight).toHaveBeenCalledWith({
      url: dataUrl,
      targetMode: initializeEmptyTargetMode,
      internalSchema,
    });
    expect(baselineService.initialize).toHaveBeenCalledWith(dataUrl, internalSchema);
    expect(txClient.dataDbConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ urlFingerprint: expect.stringMatching(/^dbfp_/) }),
        create: expect.objectContaining({
          encryptedUrl: expect.not.stringContaining('secret'),
          internalSchema,
          schemaVersion,
          status: 'ready',
        }),
        update: expect.objectContaining({
          schemaVersion,
        }),
      })
    );
    expect(txClient.spaceDataDbBinding.create).toHaveBeenCalledWith({
      data: {
        spaceId: 'spcxxx',
        dataDbConnectionId: 'dcnxxx',
        mode: 'byodb',
        state: 'ready',
        createdBy: 'usrxxx',
      },
    });
    expect(dataDbClientManager.invalidateConnection).toHaveBeenCalledWith('dcnxxx');
  });

  it('returns preflight errors before deriving binding metadata from an invalid URL', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: false,
      provider: 'postgres',
      classification: 'non-empty-unknown',
      capabilities,
      errors: [{ code: 'INVALID_DATABASE_URL', message: 'Invalid URL' }],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never
    );

    await expect(
      service.createBindingForNewSpace('spcxxx', 'usrxxx', {
        mode: 'byodb',
        url: 'not-a-postgres-url',
        targetMode: initializeEmptyTargetMode,
      })
    ).rejects.toMatchObject({
      code: HttpErrorCode.CONFLICT,
      data: expect.objectContaining({
        preflight: expect.objectContaining({
          errors: [expect.objectContaining({ code: 'INVALID_DATABASE_URL' })],
        }),
      }),
    });
    expect(baselineService.initialize).not.toHaveBeenCalled();
    expect(txClient.dataDbConnection.upsert).not.toHaveBeenCalled();
  });

  it('generates an internal schema for new BYODB spaces when one is not provided', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'empty',
      capabilities,
      errors: [],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never
    );

    await service.createBindingForNewSpace('spcxxx', 'usrxxx', {
      mode: 'byodb',
      url: dataUrl,
      targetMode: initializeEmptyTargetMode,
    });

    const generatedInternalSchema = expect.stringMatching(/^teable_[a-f0-9]{16}$/);
    expect(preflightService.preflight).toHaveBeenCalledWith({
      url: dataUrl,
      targetMode: initializeEmptyTargetMode,
      internalSchema: undefined,
    });
    expect(baselineService.initialize).toHaveBeenCalledWith(dataUrl, generatedInternalSchema);
    expect(txClient.dataDbConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ internalSchema: generatedInternalSchema }),
      })
    );
  });

  it('reuses the same data DB connection for multiple spaces with the same URL', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never
    );

    const dataDb = {
      mode: 'byodb' as const,
      url: dataUrl,
      targetMode: 'initialize-empty' as const,
      internalSchema,
    };
    await service.createBindingForNewSpace('spcxxx1', 'usrxxx', dataDb);
    await service.createBindingForNewSpace('spcxxx2', 'usrxxx', dataDb);

    expect(txClient.dataDbConnection.upsert).toHaveBeenCalledTimes(2);
    expect(txClient.dataDbConnection.upsert.mock.calls[0]?.[0].where).toEqual(
      txClient.dataDbConnection.upsert.mock.calls[1]?.[0].where
    );
    expect(txClient.spaceDataDbBinding.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: 'spcxxx1',
        dataDbConnectionId: 'dcnxxx',
      }),
    });
    expect(txClient.spaceDataDbBinding.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: 'spcxxx2',
        dataDbConnectionId: 'dcnxxx',
      }),
    });
    expect(dataDbClientManager.invalidateConnection).toHaveBeenCalledTimes(2);
  });

  it('rejects BYODB space creation when preflight fails', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: false,
      provider: 'postgres',
      classification: 'non-empty-unknown',
      capabilities,
      errors: [{ code: 'NON_EMPTY_UNKNOWN_DATABASE', message: 'non-empty' }],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never
    );

    await expect(
      service.withPreparedBindingForNewSpace(
        {
          mode: 'byodb',
          url: dataUrl,
          targetMode: initializeEmptyTargetMode,
          internalSchema,
        },
        vi.fn()
      )
    ).rejects.toMatchObject({ code: HttpErrorCode.CONFLICT });
    expect(baselineService.initialize).not.toHaveBeenCalled();
    expect(prismaService.$tx).not.toHaveBeenCalled();
  });

  it('retests an existing BYODB binding without exposing encrypted URL material', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await service.retestBinding('spcxxx');

    expect(preflightService.preflight).toHaveBeenCalledWith({
      url: dataUrl,
      targetMode: initializeEmptyTargetMode,
      internalSchema,
    });
    expect(txClient.dataDbConnection.upsert).not.toHaveBeenCalled();
    expect(txClient.dataDbConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'dcnxxx' },
        data: expect.objectContaining({
          status: 'ready',
          lastError: null,
        }),
      })
    );
  });

  it('audits a retried migration without the connection URL', async () => {
    const audit = { emitAtomic: vi.fn().mockResolvedValue(undefined) };
    dataDbMigrationService.ensureConnectionMigrated.mockResolvedValueOnce(['0002_add_column']);
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never,
      undefined,
      undefined,
      audit as never
    );

    await service.retryMigrationForSpace('spcxxx');

    expect(audit.emitAtomic).toHaveBeenCalledWith({
      action: 'space.data-db.retry',
      resourceId: 'spcxxx',
      params: {
        spaceId: 'spcxxx',
        dataDbConnectionId: 'dcnxxx',
        internalSchema,
        appliedMigrationCount: 1,
      },
    });
    expect(JSON.stringify(audit.emitAtomic.mock.calls)).not.toContain(dataUrl);
  });

  it('retries migration for an existing BYODB binding', async () => {
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await service.retryMigrationForSpace('spcxxx');

    expect(dataDbMigrationService.ensureConnectionMigrated).toHaveBeenCalledWith({
      connectionId: 'dcnxxx',
      internalSchema,
      url: dataUrl,
    });
    expect(dataDbClientManager.invalidateConnection).toHaveBeenCalledWith('dcnxxx');
  });

  it('updates a direct connection to a PgBouncer address for the same PostgreSQL database', async () => {
    const updatedUrl = 'postgresql://teable:new-secret@pooler.example.com:6432/teable_data';
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
      internalSchema,
      displayHost: 'pooler.example.com:6432',
      displayDatabase: 'teable_data',
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await service.updateBindingForSpace('spcxxx', 'usrxxx', {
      url: updatedUrl,
      targetMode: initializeEmptyTargetMode,
    });

    expect(preflightService.preflight).toHaveBeenCalledWith({
      url: updatedUrl,
      targetMode: initializeEmptyTargetMode,
      internalSchema,
    });
    expect(baselineService.initialize).toHaveBeenCalledWith(updatedUrl, internalSchema);
    expect(preflightService.inspectDatabaseIdentity).toHaveBeenCalledWith(dataUrl);
    expect(preflightService.inspectDatabaseIdentity).toHaveBeenCalledWith(updatedUrl);
    expect(prismaService.dataDbConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'dcnxxx' },
        data: expect.objectContaining({
          encryptedUrl: expect.not.stringContaining('new-secret'),
          displayHost: 'pooler.example.com:6432',
          displayDatabase: 'teable_data',
          schemaVersion,
          status: 'ready',
        }),
      })
    );
    expect(dataDbClientManager.invalidateConnection).toHaveBeenCalledWith('dcnxxx');
  });

  it('adopts a copied database for an existing default space', async () => {
    prismaService.spaceDataDbBinding.findUnique.mockResolvedValue(null);
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'empty',
      capabilities,
      errors: [],
    });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await service.updateBindingForSpace('spcxxx', 'usrxxx', {
      url: dataUrl,
      targetMode: 'adopt-existing',
      internalSchema,
    });

    expect(preflightService.preflight).toHaveBeenCalledWith({
      url: dataUrl,
      targetMode: 'adopt-existing',
      internalSchema,
    });
    expect(prismaService.base.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: 'spcxxx',
          deletedTime: null,
        }),
      })
    );
    expect(baselineService.initialize).toHaveBeenCalledWith(dataUrl, internalSchema);
    expect(txClient.spaceDataDbBinding.upsert).toHaveBeenCalledWith({
      where: { spaceId: 'spcxxx' },
      create: {
        spaceId: 'spcxxx',
        dataDbConnectionId: 'dcnxxx',
        mode: 'byodb',
        state: 'ready',
        createdBy: 'usrxxx',
      },
      update: {
        dataDbConnectionId: 'dcnxxx',
        mode: 'byodb',
        state: 'ready',
      },
    });
    expect(dataDbClientManager.invalidateConnection).toHaveBeenCalledWith('dcnxxx');
  });

  it('queues a migration job for an existing default space with migrate-space target mode', async () => {
    prismaService.spaceDataDbBinding.findUnique.mockResolvedValue(null);
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never,
      spaceDataDbMigrationService as never
    );

    await service.updateBindingForSpace(
      'spcxxx',
      'usrxxx',
      {
        url: dataUrl,
        targetMode: 'migrate-space',
        internalSchema,
        confirmLargeMigration: true,
      },
      { allowSpaceMigration: true }
    );

    expect(spaceDataDbMigrationService.startMigrationForSpace).toHaveBeenCalledWith(
      'spcxxx',
      'usrxxx',
      {
        url: dataUrl,
        targetMode: 'migrate-space',
        internalSchema,
        confirmLargeMigration: true,
      }
    );
    expect(spaceDataDbMigrationService.runMigrationJob).not.toHaveBeenCalled();
    expect(preflightService.preflight).not.toHaveBeenCalled();
    expect(txClient.spaceDataDbBinding.upsert).not.toHaveBeenCalled();
  });

  it('rejects migrate-space unless the caller allows admin-only space migration', async () => {
    prismaService.spaceDataDbBinding.findUnique.mockResolvedValue(null);
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never,
      spaceDataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace('spcxxx', 'usrxxx', {
        url: dataUrl,
        targetMode: 'migrate-space',
        internalSchema,
      })
    ).rejects.toMatchObject({
      code: HttpErrorCode.RESTRICTED_RESOURCE,
      data: { errorCode: 'SPACE_DATA_DB_ADMIN_ONLY' },
    });
    expect(spaceDataDbMigrationService.startMigrationForSpace).not.toHaveBeenCalled();
    expect(preflightService.preflight).not.toHaveBeenCalled();
    expect(txClient.spaceDataDbBinding.upsert).not.toHaveBeenCalled();
  });

  it('rejects migrate-space when the migration service is unavailable', async () => {
    prismaService.spaceDataDbBinding.findUnique.mockResolvedValue(null);
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace(
        'spcxxx',
        'usrxxx',
        {
          url: dataUrl,
          targetMode: 'migrate-space',
          internalSchema,
        },
        { allowSpaceMigration: true }
      )
    ).rejects.toMatchObject({ code: HttpErrorCode.CONFLICT });
    expect(preflightService.preflight).not.toHaveBeenCalled();
    expect(txClient.spaceDataDbBinding.upsert).not.toHaveBeenCalled();
  });

  it('does not create a BYODB binding for an existing default space without adopt-existing or migrate-space mode', async () => {
    prismaService.spaceDataDbBinding.findUnique.mockResolvedValue(null);
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace('spcxxx', 'usrxxx', {
        url: dataUrl,
        targetMode: initializeEmptyTargetMode,
        internalSchema,
      })
    ).rejects.toMatchObject({ code: HttpErrorCode.NOT_FOUND });
    expect(preflightService.preflight).not.toHaveBeenCalled();
    expect(txClient.spaceDataDbBinding.upsert).not.toHaveBeenCalled();
  });

  it('rejects connection updates that point to a different PostgreSQL cluster', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
      internalSchema,
      displayHost: 'other.example.com:5432',
      displayDatabase: 'teable_data',
    });
    preflightService.inspectDatabaseIdentity
      .mockResolvedValueOnce({
        systemIdentifier: '7612345678901234567',
        databaseOid: '16384',
        databaseName: 'teable_data',
      })
      .mockResolvedValueOnce({
        systemIdentifier: '7699999999999999999',
        databaseOid: '16384',
        databaseName: 'teable_data',
      });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace('spcxxx', 'usrxxx', {
        url: 'postgresql://teable:secret@other.example.com:5432/teable_data',
        targetMode: initializeEmptyTargetMode,
        internalSchema,
      })
    ).rejects.toMatchObject({ code: HttpErrorCode.VALIDATION_ERROR });
    expect(baselineService.initialize).not.toHaveBeenCalled();
    expect(prismaService.dataDbConnection.update).not.toHaveBeenCalled();
  });

  it('rejects connection updates that select another database in the same PostgreSQL cluster', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
      internalSchema,
      displayHost: 'pooler.example.com:6432',
      displayDatabase: 'other_data',
    });
    preflightService.inspectDatabaseIdentity
      .mockResolvedValueOnce({
        systemIdentifier: '7612345678901234567',
        databaseOid: '16384',
        databaseName: 'teable_data',
      })
      .mockResolvedValueOnce({
        systemIdentifier: '7612345678901234567',
        databaseOid: '24576',
        databaseName: 'other_data',
      });
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace('spcxxx', 'usrxxx', {
        url: 'postgresql://teable:secret@pooler.example.com:6432/other_data',
        targetMode: initializeEmptyTargetMode,
        internalSchema,
      })
    ).rejects.toMatchObject({ code: HttpErrorCode.VALIDATION_ERROR });
    expect(baselineService.initialize).not.toHaveBeenCalled();
    expect(prismaService.dataDbConnection.update).not.toHaveBeenCalled();
  });

  it('rejects connection updates when PostgreSQL identity cannot be verified', async () => {
    preflightService.preflight.mockResolvedValue({
      ok: true,
      provider: 'postgres',
      classification: 'teable-managed-compatible',
      capabilities,
      errors: [],
      internalSchema,
      displayHost: 'pooler.example.com:6432',
      displayDatabase: 'teable_data',
    });
    preflightService.inspectDatabaseIdentity.mockRejectedValue(
      new Error('permission denied for pg_control_system')
    );
    const service = new DataDbBindingService(
      prismaService as never,
      preflightService as never,
      baselineService as never,
      dataDbClientManager as never,
      dataDbMigrationService as never
    );

    await expect(
      service.updateBindingForSpace('spcxxx', 'usrxxx', {
        url: 'postgresql://teable:secret@pooler.example.com:6432/teable_data',
        targetMode: initializeEmptyTargetMode,
        internalSchema,
      })
    ).rejects.toMatchObject({ code: HttpErrorCode.VALIDATION_ERROR });
    expect(baselineService.initialize).not.toHaveBeenCalled();
    expect(prismaService.dataDbConnection.update).not.toHaveBeenCalled();
  });
});
