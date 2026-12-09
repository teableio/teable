/* eslint-disable sonarjs/no-duplicate-string */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { IOtOperation, ISnapshotBase } from '@teable/core';
import {
  DriverClient,
  generateTableId,
  getRandomString,
  getUniqName,
  HttpErrorCode,
  IdPrefix,
  nullsToUndefined,
} from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import type { ICreateTableRo, ITableVo } from '@teable/openapi';
import { tableFullVoSchema } from '@teable/openapi';
import { Knex } from 'knex';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { DATA_KNEX } from '../../global/knex';
import type { IReadonlyAdapterService } from '../../share-db/interface';
import { RawOpType } from '../../share-db/interface';
import { RawOpStagingService } from '../../share-db/raw-op-staging.service';
import { V1EngineService } from '../../tracing/decorators/v1-engine';
import type { IClsStore } from '../../types/cls';
import { convertNameToValidCharacter } from '../../utils/name-conversion';
import { SpaceDataDbMigrationGuardService } from '../space/space-data-db-migration-guard.service';
import { ProvisionAttemptService } from '../table-provision/provision-attempt.service';
import { TableSnapshotReadService } from './table-snapshot-read.service';

type ITransactionLifecycleHost = {
  afterCommit(callback: () => Promise<void>): boolean;
  afterRollback(callback: () => Promise<void>): boolean;
};

const supportsTransactionLifecycle = (client: object): client is ITransactionLifecycleHost =>
  typeof (client as Partial<ITransactionLifecycleHost>).afterCommit === 'function' &&
  typeof (client as Partial<ITransactionLifecycleHost>).afterRollback === 'function';

@Injectable()
@V1EngineService([
  'generateValidName',
  'getTableDefaultViewId',
  'getTableMeta',
  'getDefaultViewId',
  'createTable',
  'deleteTable',
  'restoreTable',
  'updateTable',
  'create',
  'getSnapshotBulk',
  'getDocIdsByQuery',
])
export class TableService implements IReadonlyAdapterService {
  // Property injection, not a constructor slot: EE subclasses inherit the
  // parent's positional inject tokens by index, so a new constructor param
  // would overwrite one of their own dependencies.
  @Optional()
  @Inject(ProvisionAttemptService)
  private provisionAttemptService?: ProvisionAttemptService;

  private readonly logger = new Logger(TableService.name);

  constructor(
    private readonly cls: ClsService<IClsStore>,
    private readonly prismaService: PrismaService,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly rawOpStagingService: RawOpStagingService,
    private readonly tableSnapshotReadService: TableSnapshotReadService,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @InjectModel(DATA_KNEX) private readonly knex: Knex,
    @Optional()
    private readonly spaceDataDbMigrationGuard?: SpaceDataDbMigrationGuardService
  ) {}

  private async assertBaseWritable(baseId: string) {
    await this.spaceDataDbMigrationGuard?.assertBaseWritable(baseId);
  }

  generateValidName(name: string) {
    return convertNameToValidCharacter(name, 40);
  }

  private async lockBaseRow(baseId: string) {
    if (this.dbProvider.driver !== DriverClient.Pg) return;

    await this.prismaService.txClient()
      .$executeRaw`select id from base where id = ${baseId} for update`;
  }

  private async createDBTable(
    baseId: string,
    tableRo: ICreateTableRo,
    createTable = true,
    onActorStorageCommitted?: () => void
  ) {
    const userId = this.cls.get('user.id');
    await this.assertBaseWritable(baseId);
    await this.lockBaseRow(baseId);

    const tableRaws = await this.prismaService.txClient().tableMeta.findMany({
      where: { baseId, deletedTime: null },
      select: { name: true, order: true },
    });
    const tableId = generateTableId();
    const names = tableRaws.map((table) => table.name);
    const uniqName = getUniqName(tableRo.name ?? 'New table', names);
    const order =
      tableRaws.reduce((acc, cur) => {
        return Math.max(acc, cur.order);
      }, 0) + 1;

    const validTableName = this.generateValidName(uniqName);
    let dbTableName = this.dbProvider.generateDbTableName(
      baseId,
      tableRo.dbTableName || validTableName
    );

    if (tableRo.dbTableName) {
      // The name becomes a raw SQL identifier; enforce the create-route rule
      // for callers that bypass the HTTP validation pipe (base import).
      if (!tableFullVoSchema.shape.dbTableName.safeParse(tableRo.dbTableName).success) {
        throw new CustomHttpException(
          `Invalid dbTableName: ${tableRo.dbTableName}`,
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      const existTable = await this.prismaService.txClient().tableMeta.findFirst({
        where: { dbTableName, baseId },
        select: { id: true },
      });

      if (existTable) {
        throw new CustomHttpException(
          `dbTableName ${tableRo.dbTableName} already exists`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.table.dbTableNameAlreadyExists',
            },
          }
        );
      }
    } else {
      const existTable = await this.prismaService.txClient().tableMeta.findFirst({
        where: { dbTableName },
        select: { id: true },
      });

      if (existTable) {
        // add uniqId ensure no conflict
        dbTableName += getRandomString(10);
      }
    }

    const data: Prisma.TableMetaCreateInput = {
      id: tableId,
      base: {
        connect: {
          id: baseId,
        },
      },
      name: uniqName,
      description: tableRo.description,
      icon: tableRo.icon,
      dbTableName,
      order,
      createdBy: userId,
      version: 1,
      actorStorageVersion: 0,
      provisionState: createTable ? ProvisionState.pending : ProvisionState.ready,
    };

    // Ownership evidence for the reconciler: a pending row without one is never
    // converged, so it is written in the same transaction as the pending state.
    const provisionAttemptStartedTime = createTable
      ? await this.provisionAttemptService?.begin(
          'table',
          tableId,
          baseId,
          this.prismaService.txClient()
        )
      : undefined;

    const tableMeta = await this.prismaService.txClient().tableMeta.create({
      data,
    });

    if (!createTable) {
      return tableMeta;
    }

    const createTableSchema = this.knex.schema.createTable(dbTableName, (table) => {
      table.string('__id').unique(`${baseId}_${tableMeta.id}__id_unique`).notNullable();
      table.increments('__auto_number').primary();
      table.dateTime('__created_time').defaultTo(this.knex.fn.now()).notNullable();
      table.dateTime('__last_modified_time');
      table.string('__created_by').notNullable();
      table.string('__last_modified_by');
      table.integer('__version').notNullable();
      for (const prefix of ['__created_by_actor', '__last_modified_by_actor']) {
        const typeColumn = `${prefix}_type`;
        const idColumn = `${prefix}_id`;
        table.text(typeColumn).nullable();
        table.text(idColumn).nullable();
        table.check(
          `(("${typeColumn}" IS NULL AND "${idColumn}" IS NULL) OR
            ("${typeColumn}" IS NOT NULL AND "${idColumn}" IS NOT NULL
              AND "${typeColumn}" IN ('user', 'appUser', 'automation', 'system')
              AND length("${idColumn}") > 0))`,
          {},
          `${prefix}_pair_check`
        );
      }
    });

    let creationReturned = false;
    let physicalCommitted = false;
    let rollbackRegistered = false;
    const markCreationFailed = async () => {
      // A shared metadata/data owner may have rolled this metadata row back too.
      await this.prismaService.txClient().tableMeta.updateMany({
        where: { id: tableMeta.id, actorStorageVersion: 0 },
        data: { provisionState: ProvisionState.error, lastModifiedBy: userId },
      });
      if (provisionAttemptStartedTime) {
        await this.provisionAttemptService?.clear(
          'table',
          tableMeta.id,
          provisionAttemptStartedTime,
          this.prismaService.txClient()
        );
      }
    };
    const publishActorStorage = async () => {
      physicalCommitted = true;
      const committedTable = await this.prismaService
        .txClient()
        .tableMeta.update({
          where: { id: tableMeta.id, actorStorageVersion: 0 },
          data: {
            actorStorageVersion: 1,
            provisionState: ProvisionState.ready,
            lastModifiedBy: userId,
            ...(creationReturned ? { version: { increment: 1 } } : {}),
          },
        })
        .catch(async (error: unknown) => {
          await markCreationFailed();
          throw error;
        });
      tableMeta.actorStorageVersion = 1;
      tableMeta.version = committedTable.version;
      tableMeta.provisionState = ProvisionState.ready;
      if (provisionAttemptStartedTime) {
        await this.provisionAttemptService?.clear(
          'table',
          tableMeta.id,
          provisionAttemptStartedTime,
          this.prismaService.txClient()
        );
      }
      if (creationReturned) {
        try {
          this.publishActorStorageVersion(baseId, tableMeta.id, committedTable.version - 1);
        } catch (notificationError) {
          // Metadata 1 is authoritative; clients can refetch, so a lost notification is retryable.
          this.logger.error(
            `Failed to publish actor storage capability for table ${tableMeta.id}`,
            notificationError instanceof Error ? notificationError.stack : undefined
          );
        }
      }
      onActorStorageCommitted?.();
    };
    try {
      const scopedDataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
        useTransaction: true,
      });
      await scopedDataPrisma.$tx(async (dataPrisma) => {
        if (!supportsTransactionLifecycle(scopedDataPrisma)) {
          throw new Error('Physical table creation requires transaction commit and rollback hooks');
        }
        rollbackRegistered = scopedDataPrisma.afterRollback(markCreationFailed);
        if (!rollbackRegistered || !scopedDataPrisma.afterCommit(publishActorStorage)) {
          throw new Error('Physical table creation requires transaction lifecycle ownership');
        }
        for (const sql of createTableSchema.toSQL()) {
          await dataPrisma.$executeRawUnsafe(sql.sql);
        }
      });
    } catch (error) {
      // Never drop a pre-existing table or infer capability after an ambiguous CREATE/commit.
      await this.markPhysicalCreationFailure(
        rollbackRegistered,
        physicalCommitted,
        markCreationFailed
      );
      throw error;
    }

    creationReturned = true;
    return tableMeta;
  }

  private async markPhysicalCreationFailure(
    rollbackRegistered: boolean,
    physicalCommitted: boolean,
    markCreationFailed: () => Promise<void>
  ) {
    if (!rollbackRegistered || physicalCommitted) await markCreationFailed();
  }

  async getTableDefaultViewId(tableIds: string[]) {
    return this.tableSnapshotReadService.getTableDefaultViewId(tableIds);
  }

  async getTableMeta(baseId: string, tableId: string): Promise<ITableVo> {
    const tableMeta = await this.prismaService.txClient().tableMeta.findFirst({
      where: { id: tableId, baseId, deletedTime: null, provisionState: ProvisionState.ready },
    });

    if (!tableMeta) {
      throw new CustomHttpException(
        `Table not found with id: ${tableId}`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: {
            i18nKey: 'httpErrors.table.notFound',
          },
        }
      );
    }

    const tableDefaultViewIds = await this.getTableDefaultViewId([tableId]);
    if (!tableDefaultViewIds[0]) {
      throw new CustomHttpException('defaultViewId not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.view.defaultViewNotFound',
        },
      });
    }

    return {
      ...tableMeta,
      actorStorageVersion: tableMeta.actorStorageVersion === 1 ? 1 : 0,
      description: tableMeta.description ?? undefined,
      icon: tableMeta.icon ?? undefined,
      lastModifiedTime:
        tableMeta.lastModifiedTime?.toISOString() || tableMeta.createdTime.toISOString(),
      defaultViewId: tableDefaultViewIds[0],
    };
  }

  async getDefaultViewId(tableId: string) {
    const viewRaw = await this.prismaService.view.findFirst({
      where: { tableId, deletedTime: null },
      select: { id: true },
      orderBy: { order: 'asc' },
    });
    if (!viewRaw) {
      throw new CustomHttpException(
        `View not found with tableId: ${tableId}`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: {
            i18nKey: 'httpErrors.view.notFound',
          },
        }
      );
    }
    return viewRaw;
  }

  async createTable(
    baseId: string,
    snapshot: ICreateTableRo,
    createTable: boolean = true
  ): Promise<ITableVo> {
    let response: ITableVo | undefined = undefined;
    const tableVo = await this.createDBTable(baseId, snapshot, createTable, () => {
      if (response) response.actorStorageVersion = 1;
    });
    const { provisionState: _provisionState, ...tableData } = tableVo;
    this.rawOpStagingService.saveRawOps(baseId, RawOpType.Create, IdPrefix.Table, [
      {
        docId: tableData.id,
        version: 0,
        data: tableData,
      },
    ]);
    response = nullsToUndefined({
      ...tableData,
      actorStorageVersion: tableData.actorStorageVersion === 1 ? 1 : 0,
      lastModifiedTime: tableData.lastModifiedTime?.toISOString(),
    });
    return response;
  }

  async deleteTable(baseId: string, tableId: string, deletedTime: Date) {
    await this.assertBaseWritable(baseId);
    const result = await this.prismaService.txClient().tableMeta.findFirst({
      where: { id: tableId, baseId, deletedTime: null },
    });

    if (!result) {
      throw new CustomHttpException(
        `Table not found with id: ${tableId}`,
        HttpErrorCode.NOT_FOUND,
        {
          localization: {
            i18nKey: 'httpErrors.table.notFound',
          },
        }
      );
    }

    const { version } = result;
    const userId = this.cls.get('user.id');

    await this.prismaService.txClient().tableMeta.update({
      where: { id: tableId, baseId },
      data: {
        version: version + 1,
        deletedTime,
        lastModifiedBy: userId,
        provisionState: ProvisionState.deleting,
      },
    });

    this.rawOpStagingService.saveRawOps(baseId, RawOpType.Del, IdPrefix.Table, [
      { docId: tableId, version },
    ]);
  }

  async restoreTable(baseId: string, tableId: string) {
    await this.assertBaseWritable(baseId);
    const result = await this.prismaService.txClient().tableMeta.findFirst({
      where: { id: tableId, baseId, deletedTime: { not: null } },
    });

    if (!result) {
      throw new CustomHttpException(`Table ${tableId} not found`, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.table.notFound',
        },
      });
    }

    const { version } = result;
    const userId = this.cls.get('user.id');

    await this.prismaService.txClient().tableMeta.update({
      where: { id: tableId, baseId },
      data: {
        version: version + 1,
        deletedTime: null,
        lastModifiedBy: userId,
        provisionState: ProvisionState.ready,
      },
    });

    this.rawOpStagingService.saveRawOps(baseId, RawOpType.Create, IdPrefix.Table, [
      { docId: tableId, version },
    ]);
  }

  async updateTable(
    baseId: string,
    tableId: string,
    input: Omit<
      Prisma.TableMetaUpdateInput,
      | 'id'
      | 'createdBy'
      | 'lastModifiedBy'
      | 'createdTime'
      | 'lastModifiedTime'
      | 'version'
      | 'base'
      | 'fields'
      | 'views'
    >
  ) {
    await this.assertBaseWritable(baseId);
    const select = Object.keys(input).reduce<{ [key: string]: boolean }>((acc, key) => {
      acc[key] = true;
      return acc;
    }, {});

    const tableRaw = await this.prismaService
      .txClient()
      .tableMeta.findFirstOrThrow({
        where: { id: tableId, baseId, deletedTime: null },
        select: {
          ...select,
          version: true,
          lastModifiedBy: true,
          lastModifiedTime: true,
        },
      })
      .catch(() => {
        throw new CustomHttpException(
          `Table not found with id: ${tableId}`,
          HttpErrorCode.NOT_FOUND,
          {
            localization: {
              i18nKey: 'httpErrors.table.notFound',
            },
          }
        );
      });

    const updateInput: Prisma.TableMetaUpdateInput = {
      ...input,
      version: tableRaw.version + 1,
      lastModifiedBy: this.cls.get('user.id'),
      lastModifiedTime: new Date().toISOString(),
    };

    const ops = Object.entries(updateInput)
      .filter(([key, value]) => Boolean(value !== (tableRaw as Record<string, unknown>)[key]))
      .map<IOtOperation>(([key, value]) => {
        return {
          p: [key],
          oi: value,
          od: (tableRaw as Record<string, unknown>)[key],
        };
      });

    const tableRawAfter = await this.prismaService.txClient().tableMeta.update({
      where: { id: tableId },
      data: updateInput,
    });

    this.rawOpStagingService.saveRawOps(baseId, RawOpType.Edit, IdPrefix.Table, [
      {
        docId: tableId,
        version: tableRaw.version,
        data: ops,
      },
    ]);

    return tableRawAfter;
  }

  /** The fenced enable transaction has already committed capability and optimistic version. */
  publishActorStorageVersion(baseId: string, tableId: string, oldVersion: number) {
    return this.rawOpStagingService.saveRawOps(baseId, RawOpType.Edit, IdPrefix.Table, [
      {
        docId: tableId,
        version: oldVersion,
        data: [
          { p: ['actorStorageVersion'], od: 0, oi: 1 },
          { p: ['version'], od: oldVersion, oi: oldVersion + 1 },
        ],
      },
    ]);
  }

  async create(baseId: string, snapshot: ITableVo) {
    await this.createDBTable(baseId, snapshot);
  }

  async getSnapshotBulk(
    baseId: string,
    ids: string[],
    ops: { ignoreDefaultViewId?: boolean } = {}
  ): Promise<ISnapshotBase<ITableVo>[]> {
    return this.tableSnapshotReadService.getSnapshotBulk(baseId, ids, ops);
  }

  async getDocIdsByQuery(baseId: string, query: { projectionTableIds?: string[] } = {}) {
    return this.tableSnapshotReadService.getDocIdsByQuery(baseId, query);
  }
}
