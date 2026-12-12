import { Injectable, Optional } from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ICreateSpaceRo, IDataDbPreflightRo, IDataDbPreflightVo } from '@teable/openapi';
import { CustomHttpException } from '../../custom.exception';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { AuditScope } from '../audit/audit-scope';
import { DataDbBaselineService } from './data-db-baseline.service';
import { DataDbHealthService } from './data-db-health.service';
import { resolveDataDbInternalSchema } from './data-db-internal-schema';
import { DataDbMigrationService } from './data-db-migration.service';
import {
  DataDbPreflightService,
  fingerprintDataDbConnection,
  getDatabaseUrlDisplayParts,
} from './data-db-preflight.service';
import { decryptDataDbUrl, encryptDataDbUrl } from './data-db-url-secret';
import { invalidateSearchIndexesForDataDbRouting } from './search-index-routing-invalidation';
import {
  migrateSpaceTargetMode,
  spaceDataDbAdminOnlyErrorCode,
  spaceDataDbAdminOnlyMessage,
} from './space-data-db-migration.constants';
import { SpaceDataDbMigrationService } from './space-data-db-migration.service';

type IDataDbCreateOptions = NonNullable<ICreateSpaceRo['dataDb']>;
type IDataDbUpdateOptions = {
  allowSpaceMigration?: boolean;
};
type IPreparedDataDbBinding = {
  encryptedUrl: string;
  urlFingerprint: string;
  displayHost: string;
  displayDatabase: string;
  internalSchema: string;
  schemaVersion: string | null;
  capabilities: IDataDbPreflightVo['capabilities'];
};
type IExistingDataDbConnection = {
  id: string;
  encryptedUrl: string;
  displayHost: string | null;
  displayDatabase: string | null;
  internalSchema: string;
  createdBy?: string | null;
};
type IExistingBindingUpdateTarget = {
  preflight: IDataDbPreflightVo;
  internalSchema: string;
  displayHost: string;
  displayDatabase: string;
};

const initializeEmptyTargetMode = 'initialize-empty';
const adoptExistingTargetMode = 'adopt-existing';
const dataDbUrlRequiredError = 'Data database URL is required';

const buildPreflightErrorMessage = (preflight: IDataDbPreflightVo) => {
  const errorCodes = preflight.errors.map((error) => error.code).join(', ');
  return errorCodes
    ? `Data database preflight failed: ${errorCodes}`
    : `Data database preflight failed: ${preflight.classification}`;
};

@Injectable()
export class DataDbBindingService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly preflightService: DataDbPreflightService,
    private readonly baselineService: DataDbBaselineService,
    private readonly dataDbClientManager: DataDbClientManager,
    @Optional() private readonly dataDbMigrationService?: DataDbMigrationService,
    @Optional() private readonly spaceDataDbMigrationService?: SpaceDataDbMigrationService,
    @Optional() private readonly dataDbHealthService?: DataDbHealthService,
    @Optional() private readonly audit?: AuditScope
  ) {}

  async createBindingForNewSpace(
    spaceId: string,
    createdBy: string,
    dataDb?: IDataDbCreateOptions
  ) {
    return this.withPreparedBindingForNewSpace(dataDb, (prepared) =>
      this.createPreparedBindingForNewSpace(spaceId, createdBy, prepared)
    );
  }

  async withPreparedBindingForNewSpace<T>(
    dataDb: IDataDbCreateOptions | undefined,
    publish: (prepared: IPreparedDataDbBinding | null) => Promise<T>
  ): Promise<T> {
    if (!dataDb || dataDb.mode === 'default') {
      return publish(null);
    }

    if (dataDb.targetMode && dataDb.targetMode !== initializeEmptyTargetMode) {
      throw new CustomHttpException(
        'Only initialize-empty BYODB target mode is supported for new spaces',
        HttpErrorCode.VALIDATION_ERROR
      );
    }

    if (!dataDb.url) {
      throw new CustomHttpException(dataDbUrlRequiredError, HttpErrorCode.VALIDATION_ERROR);
    }

    return await this.withPreparedByodbBinding(
      {
        url: dataDb.url,
        targetMode: dataDb.targetMode ?? initializeEmptyTargetMode,
        internalSchema: dataDb.internalSchema,
      },
      dataDb.targetMode ?? initializeEmptyTargetMode,
      publish
    );
  }

  async createPreparedBindingForNewSpace(
    spaceId: string,
    createdBy: string,
    prepared: IPreparedDataDbBinding | null
  ) {
    if (!prepared) {
      return;
    }

    let connectionId: string | undefined;
    await this.prismaService.$tx(async (prisma) => {
      const connection = await prisma.dataDbConnection.upsert({
        where: { urlFingerprint: prepared.urlFingerprint },
        create: {
          provider: 'postgres',
          encryptedUrl: prepared.encryptedUrl,
          urlFingerprint: prepared.urlFingerprint,
          displayHost: prepared.displayHost,
          displayDatabase: prepared.displayDatabase,
          internalSchema: prepared.internalSchema,
          status: 'ready',
          schemaVersion: prepared.schemaVersion,
          capabilities: prepared.capabilities,
          lastValidatedAt: new Date(),
          createdBy,
        },
        update: {
          encryptedUrl: prepared.encryptedUrl,
          displayHost: prepared.displayHost,
          displayDatabase: prepared.displayDatabase,
          internalSchema: prepared.internalSchema,
          status: 'ready',
          schemaVersion: prepared.schemaVersion,
          capabilities: prepared.capabilities,
          lastValidatedAt: new Date(),
          lastError: null,
        },
        select: { id: true },
      });
      connectionId = connection.id;

      await prisma.spaceDataDbBinding.create({
        data: {
          spaceId,
          dataDbConnectionId: connection.id,
          mode: 'byodb',
          state: 'ready',
          createdBy,
        },
      });
    });
    if (connectionId) {
      await this.dataDbClientManager.invalidateConnection(connectionId);
    }
  }

  async retestBinding(spaceId: string) {
    const binding = await this.getByodbBinding(spaceId);
    const connection = binding.dataDbConnection;
    const url = decryptDataDbUrl(connection.encryptedUrl);
    const preflight = await this.preflightService.preflight({
      url,
      targetMode: initializeEmptyTargetMode,
      internalSchema: connection.internalSchema,
    });

    await this.prismaService.$tx(async (prisma) => {
      await prisma.dataDbConnection.update({
        where: { id: connection.id },
        data: {
          status: preflight.ok ? 'ready' : 'error',
          capabilities: preflight.capabilities,
          lastValidatedAt: new Date(),
          lastError: preflight.ok ? null : buildPreflightErrorMessage(preflight),
        },
      });
      await prisma.spaceDataDbBinding.updateMany({
        where: { dataDbConnectionId: connection.id, mode: 'byodb' },
        data: { state: preflight.ok ? 'ready' : 'error' },
      });
    });

    // A manual retest is an authoritative probe either way: fold its verdict
    // into the health lane so 状态 and health cannot contradict each other.
    if (preflight.ok) {
      void this.dataDbHealthService?.reportConnectionRecovered(connection.id);
    } else {
      void this.dataDbHealthService?.reportConnectionFailure({
        connectionId: connection.id,
        message: buildPreflightErrorMessage(preflight),
      });
    }

    return preflight;
  }

  async retryMigrationForSpace(spaceId: string) {
    if (!this.dataDbMigrationService) {
      throw new CustomHttpException(
        'Data database migration service is unavailable',
        HttpErrorCode.CONFLICT
      );
    }

    const binding = await this.getByodbBinding(spaceId);
    const connection = binding.dataDbConnection;
    const applied = await this.dataDbMigrationService.ensureConnectionMigrated({
      connectionId: connection.id,
      internalSchema: connection.internalSchema,
      url: decryptDataDbUrl(connection.encryptedUrl),
    });
    await this.dataDbClientManager.invalidateConnection(connection.id);
    // The connection id and schema name only: the URL (with its credentials) stays out.
    await this.audit?.emitAtomic({
      action: 'space.data-db.retry',
      resourceId: spaceId,
      params: {
        spaceId,
        dataDbConnectionId: connection.id,
        internalSchema: connection.internalSchema,
        appliedMigrationCount: applied.length,
      },
    });
    return applied;
  }

  async updateBindingForSpace(
    spaceId: string,
    updatedBy: string,
    dataDb: IDataDbPreflightRo,
    options: IDataDbUpdateOptions = {}
  ) {
    if (!dataDb.url) {
      throw new CustomHttpException(dataDbUrlRequiredError, HttpErrorCode.VALIDATION_ERROR);
    }

    const binding = await this.prismaService.spaceDataDbBinding.findUnique({
      where: { spaceId },
      include: { dataDbConnection: true },
    });
    if (binding?.mode !== 'byodb' || !binding.dataDbConnection?.encryptedUrl) {
      await this.updateDefaultSpaceBinding(spaceId, updatedBy, dataDb, options);
      return;
    }

    const current = binding.dataDbConnection;
    const target = await this.prepareExistingBindingUpdateTarget(dataDb, current);
    this.assertExistingBindingInternalSchemaUnchanged(current, target);
    await this.assertExistingBindingDatabaseIdentityUnchanged(
      decryptDataDbUrl(current.encryptedUrl),
      dataDb.url
    );

    const schemaVersion = await this.baselineService.initialize(dataDb.url, target.internalSchema);
    await this.prismaService.dataDbConnection.update({
      where: { id: current.id },
      data: {
        encryptedUrl: encryptDataDbUrl(dataDb.url),
        urlFingerprint: fingerprintDataDbConnection(dataDb.url, target.internalSchema),
        displayHost: target.displayHost,
        displayDatabase: target.displayDatabase,
        status: 'ready',
        schemaVersion,
        capabilities: target.preflight.capabilities,
        lastValidatedAt: new Date(),
        lastError: null,
        createdBy: current.createdBy ?? updatedBy,
      },
    });
    await this.prismaService.spaceDataDbBinding.updateMany({
      where: { dataDbConnectionId: current.id, mode: 'byodb' },
      data: { state: 'ready' },
    });
    await this.dataDbClientManager.invalidateConnection(current.id);
  }

  private async updateDefaultSpaceBinding(
    spaceId: string,
    updatedBy: string,
    dataDb: IDataDbPreflightRo,
    options: IDataDbUpdateOptions
  ) {
    if (dataDb.targetMode === adoptExistingTargetMode) {
      await this.createBindingForExistingSpace(spaceId, updatedBy, dataDb);
      return;
    }
    if (dataDb.targetMode === migrateSpaceTargetMode) {
      this.assertSpaceMigrationAllowed(options);
      await this.startSpaceMigration(spaceId, updatedBy, dataDb);
      return;
    }

    throw new CustomHttpException(
      'BYODB data database binding was not found',
      HttpErrorCode.NOT_FOUND
    );
  }

  private assertSpaceMigrationAllowed(options: IDataDbUpdateOptions) {
    if (options.allowSpaceMigration) {
      return;
    }
    throw new CustomHttpException(spaceDataDbAdminOnlyMessage, HttpErrorCode.RESTRICTED_RESOURCE, {
      errorCode: spaceDataDbAdminOnlyErrorCode,
    });
  }

  private async startSpaceMigration(
    spaceId: string,
    updatedBy: string,
    dataDb: IDataDbPreflightRo
  ) {
    if (!this.spaceDataDbMigrationService) {
      throw new CustomHttpException(
        'Space data database migration service is unavailable',
        HttpErrorCode.CONFLICT
      );
    }
    await this.spaceDataDbMigrationService.startMigrationForSpace(spaceId, updatedBy, dataDb);
  }

  private async prepareExistingBindingUpdateTarget(
    dataDb: IDataDbPreflightRo,
    current: IExistingDataDbConnection
  ): Promise<IExistingBindingUpdateTarget> {
    const preflight = await this.preflightService.preflight({
      url: dataDb.url,
      targetMode: initializeEmptyTargetMode,
      internalSchema: dataDb.internalSchema ?? current.internalSchema,
    });
    if (!preflight.ok) {
      throw new CustomHttpException(buildPreflightErrorMessage(preflight), HttpErrorCode.CONFLICT, {
        preflight,
      });
    }

    const internalSchema =
      preflight.internalSchema ??
      resolveDataDbInternalSchema(dataDb.internalSchema ?? current.internalSchema, dataDb.url);
    const displayParts =
      preflight.displayHost && preflight.displayDatabase != null
        ? {
            displayHost: preflight.displayHost,
            displayDatabase: preflight.displayDatabase,
          }
        : getDatabaseUrlDisplayParts(dataDb.url);

    return {
      preflight,
      internalSchema,
      ...displayParts,
    };
  }

  private assertExistingBindingInternalSchemaUnchanged(
    current: Pick<IExistingDataDbConnection, 'internalSchema'>,
    next: Pick<IExistingBindingUpdateTarget, 'internalSchema'>
  ) {
    if (current.internalSchema === next.internalSchema) {
      return;
    }
    throw new CustomHttpException(
      'Changing the BYODB internal schema is not supported',
      HttpErrorCode.VALIDATION_ERROR
    );
  }

  private async assertExistingBindingDatabaseIdentityUnchanged(
    currentUrl: string,
    nextUrl: string
  ) {
    try {
      const [currentIdentity, nextIdentity] = await Promise.all([
        this.preflightService.inspectDatabaseIdentity(currentUrl),
        this.preflightService.inspectDatabaseIdentity(nextUrl),
      ]);
      if (
        currentIdentity.systemIdentifier === nextIdentity.systemIdentifier &&
        currentIdentity.databaseOid === nextIdentity.databaseOid &&
        currentIdentity.databaseName === nextIdentity.databaseName
      ) {
        return;
      }
    } catch {
      throw new CustomHttpException(
        'Could not verify that the new BYODB address points to the currently bound PostgreSQL database',
        HttpErrorCode.VALIDATION_ERROR
      );
    }

    throw new CustomHttpException(
      'The new BYODB address points to a different PostgreSQL database',
      HttpErrorCode.VALIDATION_ERROR
    );
  }

  async createBindingForExistingSpace(
    spaceId: string,
    createdBy: string,
    dataDb: IDataDbPreflightRo
  ) {
    if (dataDb.targetMode !== adoptExistingTargetMode) {
      throw new CustomHttpException(
        'Only adopt-existing BYODB target mode is supported for existing spaces',
        HttpErrorCode.VALIDATION_ERROR
      );
    }

    return this.withPreparedByodbBinding(
      dataDb,
      adoptExistingTargetMode,
      async (prepared) => {
        let connectionId: string | undefined;
        await this.prismaService.$tx(async (prisma) => {
          const connection = await prisma.dataDbConnection.upsert({
            where: { urlFingerprint: prepared.urlFingerprint },
            create: {
              provider: 'postgres',
              encryptedUrl: prepared.encryptedUrl,
              urlFingerprint: prepared.urlFingerprint,
              displayHost: prepared.displayHost,
              displayDatabase: prepared.displayDatabase,
              internalSchema: prepared.internalSchema,
              status: 'ready',
              schemaVersion: prepared.schemaVersion,
              capabilities: prepared.capabilities,
              lastValidatedAt: new Date(),
              createdBy,
            },
            update: {
              encryptedUrl: prepared.encryptedUrl,
              displayHost: prepared.displayHost,
              displayDatabase: prepared.displayDatabase,
              internalSchema: prepared.internalSchema,
              status: 'ready',
              schemaVersion: prepared.schemaVersion,
              capabilities: prepared.capabilities,
              lastValidatedAt: new Date(),
              lastError: null,
            },
            select: { id: true },
          });
          connectionId = connection.id;

          await invalidateSearchIndexesForDataDbRouting(prisma, { spaceIds: [spaceId] });

          await prisma.spaceDataDbBinding.upsert({
            where: { spaceId },
            create: {
              spaceId,
              dataDbConnectionId: connection.id,
              mode: 'byodb',
              state: 'ready',
              createdBy,
            },
            update: {
              dataDbConnectionId: connection.id,
              mode: 'byodb',
              state: 'ready',
            },
          });
        });
        if (connectionId) {
          await this.dataDbClientManager.invalidateConnection(connectionId);
        }
      },
      spaceId
    );
  }

  private async withPreparedByodbBinding<T>(
    dataDb: IDataDbPreflightRo,
    targetMode: IDataDbPreflightRo['targetMode'],
    publish: (prepared: IPreparedDataDbBinding) => Promise<T>,
    existingSpaceId?: string
  ): Promise<T> {
    const preflight = await this.preflightService.preflight({
      url: dataDb.url,
      targetMode,
      internalSchema: dataDb.internalSchema,
    });
    if (!preflight.ok) {
      throw new CustomHttpException(buildPreflightErrorMessage(preflight), HttpErrorCode.CONFLICT, {
        preflight,
      });
    }

    const internalSchema =
      preflight.internalSchema ?? resolveDataDbInternalSchema(dataDb.internalSchema, dataDb.url);
    return this.baselineService.withTargetLock(
      dataDb.url,
      internalSchema,
      async () => {
        if (existingSpaceId) {
          const bases = await this.prismaService.base.findMany({
            where: {
              spaceId: existingSpaceId,
              deletedTime: null,
              OR: [{ provisionState: 'ready' }, { tables: { some: {} } }],
            },
            select: { id: true },
          });
          const missingBaseId = await this.preflightService.findMissingBaseSchema(
            dataDb.url,
            bases.map((base) => base.id)
          );
          if (missingBaseId) {
            throw new CustomHttpException(
              `Cannot adopt the target database: base schema ${missingBaseId} is missing`,
              HttpErrorCode.CONFLICT,
              { errorCode: 'BYODB_ADOPT_BASE_SCHEMA_MISSING', baseId: missingBaseId }
            );
          }
        }
        const schemaVersion = await this.baselineService.initialize(dataDb.url, internalSchema);

        const { displayHost, displayDatabase } =
          preflight.displayHost && preflight.displayDatabase != null
            ? {
                displayHost: preflight.displayHost,
                displayDatabase: preflight.displayDatabase,
              }
            : getDatabaseUrlDisplayParts(dataDb.url);
        return publish({
          encryptedUrl: encryptDataDbUrl(dataDb.url),
          urlFingerprint: fingerprintDataDbConnection(dataDb.url, internalSchema),
          displayHost,
          displayDatabase,
          internalSchema,
          schemaVersion,
          capabilities: preflight.capabilities,
        });
      },
      existingSpaceId ? [existingSpaceId] : undefined
    );
  }

  private async getByodbBinding(spaceId: string) {
    const binding = await this.prismaService.spaceDataDbBinding.findUnique({
      where: { spaceId },
      include: { dataDbConnection: true },
    });
    if (binding?.mode !== 'byodb' || !binding.dataDbConnection?.encryptedUrl) {
      throw new CustomHttpException(
        'BYODB data database binding was not found',
        HttpErrorCode.NOT_FOUND
      );
    }
    return binding as typeof binding & {
      dataDbConnection: NonNullable<typeof binding.dataDbConnection>;
    };
  }
}
