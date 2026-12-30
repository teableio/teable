/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable @typescript-eslint/naming-convention */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { ILinkFieldOptions } from '@teable/core';
import {
  CellFormat,
  FieldKeyType,
  FieldType,
  Relationship,
  SortFunc,
  StatisticsFunc,
  generateRecordTrashId,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  analyzeFile as apiAnalyzeFile,
  axios,
  createAccessToken,
  deleteAccessToken,
  createAxios,
  emailSpaceInvitation,
  type CreateAccessTokenVo,
  createRecords as apiCreateRecords,
  duplicateField,
  duplicateTable,
  ensureUndoRedoWindowIdHeader,
  exportBase,
  getAggregation,
  getFields,
  getGroupPoints,
  getImportStatus as apiGetImportStatus,
  getRecordHistory,
  getTrashItems,
  getTrashItemRecords,
  getRowCount,
  getSignature as apiGetSignature,
  getSpaceDataDb,
  getSpaceDataDbMigration,
  getTableList,
  getTableActivatedIndex,
  GroupPointType,
  importBase,
  importTableFromFile as apiImportTableFromFile,
  type INotifyVo,
  notify as apiNotify,
  redo,
  resetTrashItems,
  ResourceType,
  restoreTrash,
  SettingKey,
  SUPPORTEDTYPE,
  TableIndex,
  toggleTableIndex,
  undo,
  updateDbTableName,
  updateRecordOrders,
  updateSetting,
  updateSpaceDataDb,
  UploadType,
  uploadAttachment,
  uploadFile as apiUploadFile,
  X_CANARY_HEADER,
  type ITableFullVo,
  type IDataDbMigrationJobStatusVo,
  type ITableTrashItemVo,
  TrashType,
} from '@teable/openapi';
import { RECORD_TRASH_MEMBER_SNAPSHOT } from '@teable/v2-adapter-table-repository-postgres';
import { ActorId, TableId, type IUndoRedoStore, v2CoreTokens } from '@teable/v2-core';
import Knex from 'knex';
import type { Knex as KnexType } from 'knex';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import * as unzipper from 'unzipper';
import { vi } from 'vitest';
import { CacheService } from '../src/cache/cache.service';
import type { IBaseConfig } from '../src/configs/base.config';
import { baseConfig } from '../src/configs/base.config';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import StorageAdapter from '../src/features/attachments/plugins/adapter';
import { PermissionService } from '../src/features/auth/permission.service';
import { BaseSqlExecutorService } from '../src/features/base-sql-executor/base-sql-executor.service';
import {
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { CsvImporter } from '../src/features/import/open-api/import.class';
import { DataDbBaselineService } from '../src/features/space/data-db-baseline.service';
import { DataDbBindingService } from '../src/features/space/data-db-binding.service';
import { DataDbMigrationService } from '../src/features/space/data-db-migration.service';
import {
  fingerprintDataDbConnection,
  type IDataDbPreflightClientFactory,
} from '../src/features/space/data-db-preflight.service';
import { encryptDataDbUrl } from '../src/features/space/data-db-url-secret';
import { SpaceDataDbMigrationWorkerService } from '../src/features/space/space-data-db-migration-worker.service';
import { SpaceDataDbMigrationService } from '../src/features/space/space-data-db-migration.service';
import { recordTrashResetLockKey } from '../src/features/trash/record-trash-row';
import { V2RecordTrashService } from '../src/features/trash/v2-record-trash.service';
import { V2FieldTrashRepository } from '../src/features/trash/v2-table-trash.service';
import { RecordTitleReader } from '../src/features/v2/record-title-reader';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import { DatabaseRouter } from '../src/global/database-router.service';
import type { IClsStore } from '../src/types/cls';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { createAwaitWithEventWithResult } from './utils/event-promise';
import { verifyFieldlessRestore } from './utils/fieldless-restore';
import { verifyFieldlessPurge, verifyTrashedBaseReference } from './utils/fieldless-table-trash';
import {
  createBase,
  createField,
  createRecords,
  createSpace,
  createTable,
  deleteField,
  deleteRecord,
  deleteRecords,
  deleteTable,
  getRecord,
  getRecords,
  getTable,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
  permanentDeleteTable,
  runWithTestUser,
  updateRecord,
} from './utils/init-app';
import { createSearchPathRejectingPostgresProxy } from './utils/postgres-pooler-proxy';

const databaseIdentity = (url?: string) => {
  if (!url) {
    return undefined;
  }

  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
};

const metaDatabaseUrl =
  process.env.PRISMA_META_DATABASE_URL ??
  process.env.PRISMA_DATABASE_URL ??
  process.env.DATABASE_URL;
const defaultDataDatabaseUrl =
  process.env.PRISMA_DATABASE_URL ?? process.env.DATABASE_URL ?? metaDatabaseUrl;
const byodbDataDatabaseUrl = process.env.BYODB_E2E_DATA_DATABASE_URL;
const isIndependentByodbDataDb =
  databaseIdentity(metaDatabaseUrl) != null &&
  databaseIdentity(byodbDataDatabaseUrl) != null &&
  databaseIdentity(metaDatabaseUrl) !== databaseIdentity(byodbDataDatabaseUrl);
const describeByodbStorage = isIndependentByodbDataDb ? describe : describe.skip;
const hasPostgresMigrationTools = ['pg_dump', 'pg_restore', 'psql'].every(
  (command) => spawnSync('which', [command], { stdio: 'ignore' }).status === 0
);
const itWithMigrationTools = hasPostgresMigrationTools ? it : it.skip;

const dataPlaneSystemTables = [
  '__teable_data_schema_migrations',
  'computed_update_outbox',
  'computed_update_outbox_seed',
  'computed_update_dead_letter',
  'computed_update_run_history',
  'computed_update_pause_scope',
  'computed_update_stage_ledger',
  'computed_update_change_frontier',
  'computed_field_activity',
  'computed_table_activity',
  'computed_task_field_ref',
  'computed_reliability_issue',
  'computed_reliability_scope',

  'record_history',
  'table_trash',
  'record_trash',
  'attachments',
  'attachments_table',
  '__undo_log',
  '__auto_number_counter',
];

const metaPlaneTables = [
  'space',
  'base',
  'base_node',
  'table_meta',
  'field',
  'view',
  'reference',
  'ops',
  'trash',
  'data_db_connection',
  'space_data_db_binding',
];

const quoteIdent = (value: string) => `"${value.replace(/"/g, '""')}"`;

const parseDbTableName = (dbTableName: string) => {
  const [schemaName, tableName] = dbTableName.split('.');

  if (!schemaName || !tableName) {
    throw new Error(`Invalid dbTableName: ${dbTableName}`);
  }

  return { schemaName, tableName };
};

const rawRows = async <T>(
  client: KnexType,
  query: string,
  bindings: unknown[] = []
): Promise<T[]> => {
  const result = await client.raw(query, bindings);
  return result.rows as T[];
};

const schemaExists = async (client: KnexType, schemaName: string) => {
  const rows = await rawRows<{ exists: boolean }>(
    client,
    `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.schemata
        WHERE schema_name = ?
      ) AS exists
    `,
    [schemaName]
  );

  return Boolean(rows[0]?.exists);
};

const relationExists = async (client: KnexType, schemaName: string, tableName: string) => {
  const rows = await rawRows<{ exists: boolean }>(
    client,
    `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = ? AND table_name = ?
      ) AS exists
    `,
    [schemaName, tableName]
  );

  return Boolean(rows[0]?.exists);
};

const tableExists = async (client: KnexType, dbTableName: string) => {
  const { schemaName, tableName } = parseDbTableName(dbTableName);
  return relationExists(client, schemaName, tableName);
};

const undoCaptureTriggerFunctionSchema = async (client: KnexType, dbTableName: string) => {
  const { schemaName, tableName } = parseDbTableName(dbTableName);
  const rows = await rawRows<{ function_schema: string | null }>(
    client,
    `
      SELECT pn.nspname AS function_schema
      FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = tg.tgfoid
      JOIN pg_namespace pn ON pn.oid = p.pronamespace
      WHERE NOT tg.tgisinternal
        AND tg.tgname = '__teable_undo_capture'
        AND n.nspname = ?
        AND c.relname = ?
      LIMIT 1
    `,
    [schemaName, tableName]
  );

  return rows[0]?.function_schema ?? null;
};

const columnExists = async (client: KnexType, dbTableName: string, columnName: string) => {
  const { schemaName, tableName } = parseDbTableName(dbTableName);
  const rows = await rawRows<{ exists: boolean }>(
    client,
    `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = ? AND table_name = ? AND column_name = ?
      ) AS exists
    `,
    [schemaName, tableName, columnName]
  );

  return Boolean(rows[0]?.exists);
};

const countRows = async (
  client: KnexType,
  schemaName: string,
  tableName: string,
  whereSql?: string,
  bindings: unknown[] = []
) => {
  if (!(await relationExists(client, schemaName, tableName))) {
    return 0;
  }

  const where = whereSql ? ` WHERE ${whereSql}` : '';
  const rows = await rawRows<{ count: number | string }>(
    client,
    `SELECT COUNT(*)::int AS count FROM ${quoteIdent(schemaName)}.${quoteIdent(tableName)}${where}`,
    bindings
  );

  return Number(rows[0]?.count ?? 0);
};

const countDbTableRows = async (client: KnexType, dbTableName: string) => {
  const { schemaName, tableName } = parseDbTableName(dbTableName);
  return countRows(client, schemaName, tableName);
};

const dataDbMigrationVersions = async (client: KnexType, schemaName: string) =>
  rawRows<{ id: string }>(
    client,
    `SELECT ${quoteIdent('id')} FROM ${quoteIdent(schemaName)}.${quoteIdent(
      '__teable_data_schema_migrations'
    )} ORDER BY ${quoteIdent('id')}`
  );

const dataDbConnectionVersionForSpace = async (client: KnexType, targetSpaceId: string) =>
  rawRows<{ schema_version: string | null }>(
    client,
    `
      SELECT c.${quoteIdent('schema_version')}
      FROM ${quoteIdent('space_data_db_binding')} b
      JOIN ${quoteIdent('data_db_connection')} c ON c.${quoteIdent('id')} = b.${quoteIdent(
        'data_db_connection_id'
      )}
      WHERE b.${quoteIdent('space_id')} = ?
    `,
    [targetSpaceId]
  );

const constraintExists = async (client: KnexType, schemaName: string, constraintName: string) => {
  const rows = await rawRows<{ exists: boolean }>(
    client,
    `
      SELECT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = ? AND c.conname = ?
      ) AS exists
    `,
    [schemaName, constraintName]
  );

  return Boolean(rows[0]?.exists);
};

const countDbTableRowsWhere = async (
  client: KnexType,
  dbTableName: string,
  whereSql: string,
  bindings: unknown[]
) => {
  const { schemaName, tableName } = parseDbTableName(dbTableName);
  return countRows(client, schemaName, tableName, whereSql, bindings);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const streamToBuffer = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks);
};

const waitForCount = async (
  getCount: () => Promise<number>,
  expectedCount: number,
  maxRetries = 100
) => {
  for (let i = 0; i < maxRetries; i++) {
    const count = await getCount();
    if (count === expectedCount) {
      return count;
    }
    await sleep(100);
  }

  return getCount();
};

const waitForAtLeast = async (
  getCount: () => Promise<number>,
  expectedMinimum: number,
  maxRetries = 60
) => {
  for (let i = 0; i < maxRetries; i++) {
    const count = await getCount();
    if (count >= expectedMinimum) {
      return count;
    }
    await sleep(100);
  }

  return getCount();
};

const waitForImportCompleted = async (tableId: string, expectedSuccessCount: number) => {
  const maxRetries = 60;

  for (let i = 0; i < maxRetries; i++) {
    const { data } = await apiGetImportStatus(tableId);

    if (data.status === 'completed' || data.status === 'failed') {
      expect(data.status).toBe('completed');
      expect(data.successCount).toBe(expectedSuccessCount);
      expect(data.failedCount ?? 0).toBe(0);
      return;
    }

    expect(data.status).not.toBe('not_found');
    await sleep(500);
  }

  const { data } = await apiGetImportStatus(tableId);
  throw new Error(`BYODB import timed out with latest status: ${data.status}`);
};

type IGetMigrationStatus = (spaceId: string, jobId: string) => Promise<IDataDbMigrationJobStatusVo>;

const waitForMigrationSucceeded = async (
  spaceId: string,
  jobId: string,
  getStatus: IGetMigrationStatus = async (statusSpaceId, statusJobId) =>
    (await getSpaceDataDbMigration(statusSpaceId, statusJobId)).data
) => {
  const maxRetries = 240;
  let latest: IDataDbMigrationJobStatusVo | undefined;

  for (let i = 0; i < maxRetries; i++) {
    latest = await getStatus(spaceId, jobId);
    if (latest.state === 'succeeded') {
      return latest;
    }
    if (['failed', 'canceled', 'rolled_back'].includes(latest.state)) {
      throw new Error(
        `BYODB migration ${jobId} ended as ${latest.state}: ${latest.lastError ?? 'unknown error'}`
      );
    }
    await sleep(500);
  }

  throw new Error(`BYODB migration ${jobId} timed out at state: ${latest?.state ?? 'unknown'}`);
};

const createPgClient = (url: string) =>
  Knex({
    client: 'pg',
    connection: url,
  });

const importCsvData = `You_Xiang,Ming_Zi,order_count
ada@example.com,Ada,3
bob@example.com,Bob,5
`;

const uploadImportCsv = async () => {
  const tmpPath = path.resolve(
    path.join(StorageAdapter.TEMPORARY_DIR, `byodb-import-${Date.now().toString(36)}.csv`)
  );
  fs.writeFileSync(tmpPath, importCsvData);

  try {
    const stats = fs.statSync(tmpPath);
    const { token, requestHeaders } = (
      await apiGetSignature({
        type: UploadType.Import,
        contentLength: stats.size,
        contentType: 'text/csv',
      })
    ).data;

    await apiUploadFile(token, fs.createReadStream(tmpPath), requestHeaders);
    const {
      data: { presignedUrl },
    } = await apiNotify(token, undefined, 'byodb-import.csv');

    return presignedUrl;
  } finally {
    fs.unlinkSync(tmpPath);
  }
};

const expectRequestStatus = async (request: () => Promise<unknown>, status: number) => {
  try {
    await request();
    throw new Error(`Expected request to fail with ${status}`);
  } catch (error) {
    const actualStatus =
      (error as { status?: number; response?: { status?: number } }).status ??
      (error as { response?: { status?: number } }).response?.status;
    expect(actualStatus).toBe(status);
  }
};

const safeDropSchema = async (client: KnexType | undefined, schemaName: string | undefined) => {
  if (!client || !schemaName) {
    return;
  }

  await client
    .raw(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`)
    .catch(() => undefined);
};

describeByodbStorage('BYODB space storage placement (e2e)', () => {
  let app: INestApplication;
  let metaDb: KnexType;
  let defaultDataDb: KnexType;
  let dataDb: KnexType;
  let baseConfigService: IBaseConfig;
  let baseSqlExecutorService: BaseSqlExecutorService;
  let migrationService: SpaceDataDbMigrationService;
  let migrationWorkerService: SpaceDataDbMigrationWorkerService;
  let recordHistoryDisabled: boolean | undefined;
  let spaceId: string | undefined;
  let baseId: string | undefined;
  const userId = globalThis.testConfig.userId;

  const internalSchema = `byodb_e2e_${Date.now().toString(36)}`;
  const waitForTrashId = async (resourceId: string, resourceType: ResourceType) => {
    const maxRetries = 60;

    for (let i = 0; i < maxRetries; i++) {
      const trashRows = await rawRows<{ id: string }>(
        metaDb,
        `
          SELECT ${quoteIdent('id')}
          FROM ${quoteIdent('trash')}
          WHERE ${quoteIdent('resource_id')} = ?
            AND ${quoteIdent('resource_type')} = ?
          ORDER BY ${quoteIdent('deleted_time')} DESC
          LIMIT 1
        `,
        [resourceId, resourceType]
      );
      const trashId = trashRows[0]?.id;

      if (trashId) {
        return trashId;
      }

      await sleep(100);
    }

    throw new Error(`Timed out waiting for trash item ${resourceType}:${resourceId}`);
  };

  beforeAll(async () => {
    metaDb = createPgClient(metaDatabaseUrl!);
    defaultDataDb = createPgClient(defaultDataDatabaseUrl!);
    dataDb = createPgClient(byodbDataDatabaseUrl!);

    const appCtx = await initApp();
    app = appCtx.app;
    baseConfigService = app.get(baseConfig.KEY) as IBaseConfig;
    baseSqlExecutorService = app.get(BaseSqlExecutorService);
    migrationService = app.get(SpaceDataDbMigrationService);
    migrationWorkerService = app.get(SpaceDataDbMigrationWorkerService);
    recordHistoryDisabled = baseConfigService.recordHistoryDisabled;
    baseConfigService.recordHistoryDisabled = false;
    ensureUndoRedoWindowIdHeader(`win_byodb_storage_${Date.now()}`);
  }, 60_000);

  afterAll(async () => {
    if (baseId) {
      await permanentDeleteBase(baseId).catch(() => undefined);
    }
    if (spaceId) {
      await permanentDeleteSpace(spaceId).catch(() => undefined);
    }

    await safeDropSchema(dataDb, baseId);
    await safeDropSchema(metaDb, baseId);
    await safeDropSchema(dataDb, internalSchema);
    await safeDropSchema(metaDb, internalSchema);

    if (baseConfigService) {
      baseConfigService.recordHistoryDisabled = recordHistoryDisabled ?? false;
    }

    await dataDb?.destroy().catch(() => undefined);
    await defaultDataDb?.destroy().catch(() => undefined);
    await metaDb?.destroy().catch(() => undefined);
    await app?.close();
  }, 60_000);

  const downloadExportedBaseZip = async (targetBaseId: string) => {
    const awaitExportWithPreview = createAwaitWithEventWithResult<{
      status?: 'success' | 'failed';
      previewUrl: string;
      attachment?: { name: string; path: string };
      errorMessage?: string;
    }>(app.get(EventEmitterService), Events.BASE_EXPORT_COMPLETE);
    const { status, previewUrl, attachment, errorMessage } = await awaitExportWithPreview(
      async () => {
        await exportBase(targetBaseId);
      }
    );

    if (status === 'failed') {
      throw new Error(`Exported base is not available: ${errorMessage ?? 'unknown error'}`);
    }
    if (!attachment) {
      throw new Error(`Missing exported base attachment payload for ${previewUrl}`);
    }

    const storageAdapter = app.get<StorageAdapter>(Symbol.for('ObjectStorage'));
    const exportStream = await storageAdapter.downloadFile(
      StorageAdapter.getBucket(UploadType.ExportBase),
      attachment.path
    );
    return streamToBuffer(exportStream);
  };

  const uploadExportedBase = async (targetBaseId: string) => {
    const exportBuffer = await downloadExportedBaseZip(targetBaseId);

    return await app.get(ClsService).runWith<Promise<INotifyVo>>(
      {
        user: {
          id: userId,
          name: 'Test User',
          email: 'test@example.com',
          isAdmin: null,
        },
      } as unknown as ClsStore,
      async () => {
        const { token, requestHeaders } = (
          await apiGetSignature({
            type: UploadType.Import,
            contentType: 'application/octet-stream',
            contentLength: exportBuffer.length,
          })
        ).data;
        await apiUploadFile(token, exportBuffer, requestHeaders);

        return (await apiNotify(token, undefined, `${targetBaseId}.tea`)).data;
      }
    );
  };

  it('keeps metadata in the meta DB and physical data artifacts in the bound data DB', async () => {
    const space = await createSpace({
      name: 'BYODB placement e2e',
      dataDb: {
        mode: 'byodb',
        url: byodbDataDatabaseUrl!,
        targetMode: 'initialize-empty',
        internalSchema,
      },
    });
    spaceId = space.id;

    const base = await createBase({ spaceId: space.id, name: 'BYODB placement base' });
    baseId = base.id;

    const mainTable = await createTable(base.id, {
      name: 'BYODB placement main',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'Amount', type: FieldType.Number },
        {
          name: 'Status',
          type: FieldType.SingleSelect,
          options: {
            choices: [
              { id: 'opt_todo', name: 'Todo', color: 'blue' },
              { id: 'opt_done', name: 'Done', color: 'green' },
            ],
          },
        },
      ],
      records: [{ fields: {} }, { fields: {} }, { fields: {} }],
    });
    expect(mainTable.records).toHaveLength(3);

    const titleReader = app.get(RecordTitleReader);
    const prisma = app.get(PrismaService);
    const router = app.get(DatabaseRouter);
    const cls = app.get<ClsService<IClsStore>>(ClsService);
    const titleRecordId = mainTable.records[0].id;
    const updateTitle = router
      .dataKnex()(mainTable.dbTableName)
      .where('__id', titleRecordId)
      .update({ [mainTable.fields[0].dbFieldName]: 'uncommitted BYODB title' })
      .toSQL()
      .toNative();
    const rollbackTitle = new Error('Roll back the BYODB title update');
    await runWithTestUser(cls, async () => {
      await expect(
        prisma.$tx(() =>
          router.dataPrismaTransactionForTable(
            mainTable.id,
            async (tx) => {
              expect(await tx.$executeRawUnsafe(updateTitle.sql, ...updateTitle.bindings)).toBe(1);
              await expect(titleReader.byIds(mainTable.id, [titleRecordId])).resolves.toEqual([
                { id: titleRecordId, title: 'uncommitted BYODB title' },
              ]);
              throw rollbackTitle;
            },
            undefined,
            { useTransaction: true }
          )
        )
      ).rejects.toBe(rollbackTitle);
    });

    const computeActivityResponse = await axios.get('/v2/tables/getComputeActivity', {
      params: { baseId: base.id, tableId: mainTable.id },
    });
    expect(computeActivityResponse.status).toBe(200);
    expect(computeActivityResponse.data).toMatchObject({
      ok: true,
      data: {
        baseId: base.id,
        tableId: mainTable.id,
        diagnostics: { activeFieldCount: 0 },
      },
    });
    const foreignTable = await createTable(base.id, {
      name: 'BYODB placement foreign',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [],
    });

    const linkField = await createField(mainTable.id, {
      name: 'Foreign link',
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyMany,
        foreignTableId: foreignTable.id,
      },
    });
    const linkOptions = linkField.options as ILinkFieldOptions;
    const primaryFieldId = mainTable.fields.find((field) => field.isPrimary)?.id;
    const amountFieldId = mainTable.fields.find((field) => field.name === 'Amount')?.id;
    const statusFieldId = mainTable.fields.find((field) => field.name === 'Status')?.id;
    const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
    expect(primaryFieldId).toBeTruthy();
    expect(amountFieldId).toBeTruthy();
    expect(statusFieldId).toBeTruthy();
    expect(foreignPrimaryFieldId).toBeTruthy();
    const defaultViewId = mainTable.defaultViewId!;

    await assertMetaPlaneRows(space.id, base.id, mainTable, foreignTable, linkField.id);
    await assertSchemaOperationsReady(base.id, mainTable.id, foreignTable.id);
    await assertMetaPlaneTablesAreNotCopiedToDataDb(base.id);
    await assertDataPlaneBaseline(internalSchema);
    await assertPhysicalTables(mainTable, foreignTable, linkOptions.fkHostTableName);
    await expect(countDbTableRows(dataDb, mainTable.dbTableName)).resolves.toBe(3);
    await expect(countDbTableRows(metaDb, mainTable.dbTableName)).resolves.toBe(0);
    const initialRecordList = await getRecords(mainTable.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: defaultViewId,
    });
    expect(initialRecordList.records).toHaveLength(3);
    expect(initialRecordList.records.map((record) => record.id)).toEqual(
      mainTable.records.map((record) => record.id)
    );
    await Promise.all(
      mainTable.records.map((record, index) =>
        updateRecord(mainTable.id, record.id, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [primaryFieldId!]: `Seed row ${index + 1}`,
              [amountFieldId!]: (index + 1) * 10,
              [statusFieldId!]: index === 2 ? 'Done' : 'Todo',
            },
          },
        })
      )
    );
    const initialRowCount = await getRowCount(mainTable.id, {
      viewId: defaultViewId,
    });
    expect(initialRowCount.data.rowCount).toBe(3);
    await expect(countDbTableRows(dataDb, mainTable.dbTableName)).resolves.toBe(3);
    await expect(countDbTableRows(metaDb, mainTable.dbTableName)).resolves.toBe(0);
    const { schemaName, tableName } = parseDbTableName(mainTable.dbTableName);
    const sqlQueryRows = await baseSqlExecutorService.executeQuerySql<{ count: number }[]>(
      base.id,
      `SELECT COUNT(*)::int AS count FROM ${quoteIdent(schemaName)}.${quoteIdent(tableName)}`
    );
    expect(sqlQueryRows[0]?.count).toBe(3);

    const mainRecords = await createRecords(mainTable.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [primaryFieldId!]: 'Source row' } }],
    });
    const foreignRecords = await createRecords(foreignTable.id, {
      fieldKeyType: FieldKeyType.Id,
      records: [{ fields: { [foreignPrimaryFieldId!]: 'Foreign row' } }],
    });
    const recordId = mainRecords.records[0].id;
    const foreignRecordId = foreignRecords.records[0].id;

    await expect(
      countDbTableRowsWhere(dataDb, mainTable.dbTableName, `${quoteIdent('__id')} = ?`, [recordId])
    ).resolves.toBe(1);
    await expect(
      countDbTableRowsWhere(dataDb, foreignTable.dbTableName, `${quoteIdent('__id')} = ?`, [
        foreignRecordId,
      ])
    ).resolves.toBe(1);
    await expect(
      countDbTableRowsWhere(metaDb, mainTable.dbTableName, `${quoteIdent('__id')} = ?`, [recordId])
    ).resolves.toBe(0);
    await expect(
      countDbTableRowsWhere(metaDb, foreignTable.dbTableName, `${quoteIdent('__id')} = ?`, [
        foreignRecordId,
      ])
    ).resolves.toBe(0);

    const updatedRecord = await updateRecord(mainTable.id, recordId, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [primaryFieldId!]: 'Updated source row',
          [amountFieldId!]: 7,
          [statusFieldId!]: 'Done',
          [linkField.id]: [{ id: foreignRecordId }],
        },
      },
    });
    expect(updatedRecord.fields[primaryFieldId!]).toBe('Updated source row');
    expect(updatedRecord.fields[linkField.id]).toEqual([
      expect.objectContaining({ id: foreignRecordId }),
    ]);
    const rowCountAfterInsert = await getRowCount(mainTable.id, {
      viewId: defaultViewId,
    });
    expect(rowCountAfterInsert.data.rowCount).toBe(4);
    const aggregation = (
      await getAggregation(mainTable.id, {
        viewId: defaultViewId,
        field: {
          [StatisticsFunc.Sum]: [amountFieldId!],
          [StatisticsFunc.Count]: [primaryFieldId!],
        },
        groupBy: [{ fieldId: statusFieldId!, order: SortFunc.Asc }],
      })
    ).data;
    const amountAggregation = aggregation.aggregations?.find(
      (item) => item.fieldId === amountFieldId
    );
    const primaryAggregation = aggregation.aggregations?.find(
      (item) => item.fieldId === primaryFieldId
    );
    expect(Number(amountAggregation?.total?.value)).toBe(67);
    expect(Number(primaryAggregation?.total?.value)).toBe(4);
    expect(Object.keys(amountAggregation?.group ?? {})).toHaveLength(2);

    const groupPoints = (
      await getGroupPoints(mainTable.id, {
        viewId: defaultViewId,
        groupBy: [{ fieldId: statusFieldId!, order: SortFunc.Asc }],
      })
    ).data;
    expect(groupPoints?.filter((point) => point.type === GroupPointType.Header)).toHaveLength(2);
    expect(
      groupPoints?.reduce(
        (sum, point) => (point.type === GroupPointType.Row ? sum + point.count : sum),
        0
      )
    ).toBe(4);

    await updateRecordOrders(mainTable.id, defaultViewId, {
      anchorId: mainTable.records[0].id,
      position: 'before',
      recordIds: [recordId],
    });
    const reorderedRecords = await getRecords(mainTable.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: defaultViewId,
    });
    expect(reorderedRecords.records[0].id).toBe(recordId);

    await toggleTableIndex(base.id, mainTable.id, { type: TableIndex.search });
    expect((await getTableActivatedIndex(base.id, mainTable.id)).data).toContain(TableIndex.search);

    const extraField = await createField(mainTable.id, {
      name: 'BYODB extra notes',
      type: FieldType.LongText,
    });
    const extraDbFieldName = extraField.dbFieldName!;
    await expect(columnExists(dataDb, mainTable.dbTableName, extraDbFieldName)).resolves.toBe(true);
    await expect(columnExists(metaDb, mainTable.dbTableName, extraDbFieldName)).resolves.toBe(
      false
    );
    await deleteField(mainTable.id, extraField.id);
    await expect(columnExists(dataDb, mainTable.dbTableName, extraDbFieldName)).resolves.toBe(
      false
    );
    await expect(columnExists(metaDb, mainTable.dbTableName, extraDbFieldName)).resolves.toBe(
      false
    );

    await expect(countDbTableRows(dataDb, mainTable.dbTableName)).resolves.toBe(4);
    await expect(countDbTableRows(metaDb, mainTable.dbTableName)).resolves.toBe(0);

    await expect(
      waitForAtLeast(() => countDbTableRows(dataDb, linkOptions.fkHostTableName), 1)
    ).resolves.toBeGreaterThan(0);
    await expect(countDbTableRows(metaDb, linkOptions.fkHostTableName)).resolves.toBe(0);

    await expect(
      waitForAtLeast(
        () =>
          countRows(
            dataDb,
            internalSchema,
            'record_history',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [mainTable.id, recordId]
          ),
        1
      )
    ).resolves.toBeGreaterThan(0);
    const { data: recordHistory } = await getRecordHistory(mainTable.id, recordId, {});
    expect(recordHistory.historyList).toContainEqual(
      expect.objectContaining({
        fieldId: primaryFieldId,
        before: expect.objectContaining({ data: 'Source row' }),
        after: expect.objectContaining({ data: 'Updated source row' }),
      })
    );
    await expect(
      countRows(
        metaDb,
        'public',
        'record_history',
        `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
        [mainTable.id, recordId]
      )
    ).resolves.toBe(0);

    await deleteRecord(mainTable.id, recordId);
    await assertRecordTrashPlacement(mainTable.id, recordId, 1);

    const undoResult = await undo(mainTable.id);
    expect(undoResult.data.status).toBe('fulfilled');
    await assertRecordTrashPlacement(mainTable.id, recordId, 0);
    await expect(
      countDbTableRowsWhere(dataDb, mainTable.dbTableName, `${quoteIdent('__id')} = ?`, [recordId])
    ).resolves.toBe(1);

    const redoResult = await redo(mainTable.id);
    expect(redoResult.data.status).toBe('fulfilled');
    await assertRecordTrashPlacement(mainTable.id, recordId, 1);
    await expect(
      countDbTableRowsWhere(dataDb, mainTable.dbTableName, `${quoteIdent('__id')} = ?`, [recordId])
    ).resolves.toBe(0);

    await assertTableLifecycleRouting(base.id);
    await assertImportedTableRouting(base.id);
    await assertDotTeaBaseImportRouting(space.id);
    await assertComputedSideEffectsStayOutOfMetaDb(base.id, mainTable.id, recordId);
  }, 240_000);

  it.each(['byodb', 'default'] as const)(
    '[C8232] displays the linked title in a many-to-many formula on %s',
    async (placement) => {
      const schema = `byodb_formula_${Date.now().toString(36)}`;
      const space = await createSpace({
        name: 'Link formula',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      try {
        const base = await createBase({ spaceId: space.id, name: 'Link formula' });
        const target = await createTable(base.id, {
          name: 'Target',
          fields: [{ name: 'Title', type: FieldType.SingleLineText }],
          records: [{ fields: { Title: 'B' } }],
        });
        const source = await createTable(base.id, {
          name: 'Source',
          fields: [{ name: 'Title', type: FieldType.SingleLineText }],
          records: [{ fields: { Title: 'A' } }],
        });
        const link = await createField(source.id, {
          name: 'Targets',
          type: FieldType.Link,
          options: { relationship: Relationship.ManyMany, foreignTableId: target.id },
        });
        const recordId = source.records[0].id;
        await updateRecord(source.id, recordId, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [link.id]: [{ id: target.records[0].id }] } },
        });
        const formula = await createField(source.id, {
          name: 'Linked titles',
          type: FieldType.Formula,
          options: { expression: `{${link.id}}` },
        });
        const record = await getRecord(source.id, recordId, CellFormat.Text);
        expect(record.fields[formula.id]).toBe('B');
      } finally {
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(dataDb, schema);
      }
    }
  );

  it('Y6564 returns the manual reconciliation conflict for a committed BYODB delete', async () => {
    const schema = `byodb_receipt_${Date.now().toString(36)}`;
    const space = await createSpace({
      name: 'Interrupted delete',
      dataDb: {
        mode: 'byodb',
        url: byodbDataDatabaseUrl!,
        targetMode: 'initialize-empty',
        internalSchema: schema,
      },
    });
    try {
      const base = await createBase({ spaceId: space.id });
      const table = await createTable(base.id, { name: 'Receipt-bearing table', records: [] });
      const deletionId = crypto.randomUUID();
      const prisma = app.get(PrismaService);
      // Persist the two observable facts of the split commit: a pending metadata intent
      // and a receipt for that exact deletion in the bound data database.
      await prisma.$transaction([
        prisma.tableMeta.update({ where: { id: table.id }, data: { provisionState: 'deleting' } }),
        prisma.schemaOperation.create({
          data: {
            id: deletionId,
            type: 'table.delete',
            status: 'pending',
            phase: 'deleting',
            baseId: base.id,
            tableId: table.id,
            resourceId: table.id,
            resourceType: 'table',
            idempotencyKey: deletionId,
            payload: { mode: 'soft', deletionId },
            createdBy: userId,
          },
        }),
      ]);
      await dataDb
        .withSchema(schema)
        .into('table_trash')
        .insert({
          id: deletionId,
          table_id: table.id,
          resource_type: 'deleteLinkRecovery',
          snapshot: JSON.stringify({ deletionId }),
          created_by: userId,
        });
      const retry = await axios.delete('/v2/tables/delete', {
        data: { baseId: base.id, tableId: table.id, mode: 'soft' },
        validateStatus: () => true,
      });
      expect(retry.status, JSON.stringify(retry.data)).toBe(409);
      expect(JSON.stringify(retry.data)).toContain('table.delete_outcome_unknown');
      expect(await prisma.tableMeta.findUniqueOrThrow({ where: { id: table.id } })).toMatchObject({
        provisionState: 'deleting',
        deletedTime: null,
      });
    } finally {
      await permanentDeleteSpace(space.id);
      await safeDropSchema(dataDb, schema);
    }
  }, 120_000);

  it.each(['absent', 'archived'] as const)(
    'Y6529 BYODB Creator restores a legacy table with %s fields',
    async (state) => {
      const schema = `byodb_restore_${state}_${Date.now().toString(36)}`;
      const space = await createSpace({
        name: 'Creator restore',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: schema,
        },
      });
      let base: { id: string } | undefined;
      try {
        base = await createBase({ spaceId: space.id });
        let orphan: string | undefined;
        const repairColumns = async (physical: string) => {
          const { schemaName, tableName } = parseDbTableName(physical);
          const rows = await dataDb('information_schema.columns')
            .select('column_name')
            .where({ table_schema: schemaName, table_name: tableName });
          return rows
            .map((row) => String(row.column_name))
            .filter((name) => name.startsWith('__restore_'));
        };
        await verifyFieldlessRestore(app.get(PrismaService), space.id, base.id, state, {
          interrupt:
            state === 'archived'
              ? async (id, physical, restore) => {
                  const trigger = quoteIdent('retry_' + id);
                  await metaDb.raw(
                    `CREATE FUNCTION public.${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected restore commit failure'; END $$`
                  );
                  try {
                    await metaDb.raw(
                      `CREATE CONSTRAINT TRIGGER ${trigger} AFTER UPDATE ON table_meta DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id = '${id.replaceAll("'", "''")}' AND NEW.deleted_time IS NULL) EXECUTE FUNCTION public.${trigger}()`
                    );
                    expect(await restore()).toBeGreaterThanOrEqual(400);
                    const cols = await repairColumns(physical);
                    expect(cols).toHaveLength(1);
                    [orphan] = cols;
                  } finally {
                    await metaDb.raw(`DROP TRIGGER IF EXISTS ${trigger} ON table_meta`);
                    await metaDb.raw(`DROP FUNCTION IF EXISTS public.${trigger}()`);
                  }
                }
              : undefined,
          verify: async (physical, original, primary, names) => {
            expect(await repairColumns(physical)).toEqual([primary]);
            if (orphan) expect(primary).toBe(orphan);
            const { schemaName, tableName } = parseDbTableName(physical);
            const values = await dataDb
              .withSchema(schemaName)
              .from(tableName)
              .select('__id', original);
            expect(Object.fromEntries(values.map((row) => [row.__id, row[original]]))).toEqual(
              names
            );
            if (orphan) {
              const indexes = await dataDb('pg_indexes')
                .where({ schemaname: schemaName, tablename: tableName })
                .select('indexdef');
              expect(indexes.filter((row) => String(row.indexdef).includes(primary))).toHaveLength(
                1
              );
            }
          },
        });
      } finally {
        if (base) await permanentDeleteBase(base.id);
        await permanentDeleteSpace(space.id);
        await safeDropSchema(dataDb, base?.id);
        await safeDropSchema(dataDb, schema);
      }
    },
    120_000
  );

  it.each(['Y7246', 'Y7247'] as const)(
    '%s BYODB fieldless table cleanup',
    async (caseId) => {
      const schema = 'byodb_trash_' + Date.now().toString(36);
      const space = await createSpace({
        name: 'Independent trash test',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: schema,
        },
      });
      try {
        const base = await createBase({ spaceId: space.id });
        if (caseId === 'Y7246') await verifyFieldlessPurge(app, base.id);
        else await verifyTrashedBaseReference(app, space.id, base.id);
      } finally {
        await permanentDeleteSpace(space.id);
        await safeDropSchema(dataDb, schema);
      }
    },
    120_000
  );

  it('exports cell attachments written to the bound data db after BYODB bind', async () => {
    const attachmentInternalSchema = `byodb_att_${Date.now().toString(36)}`;
    let attachmentSpaceId: string | undefined;
    let attachmentBaseId: string | undefined;
    const filePath = path.join(StorageAdapter.TEMPORARY_DIR, `byodb-export-${Date.now()}.txt`);
    fs.mkdirSync(StorageAdapter.TEMPORARY_DIR, { recursive: true });
    fs.writeFileSync(filePath, 'byodb cell attachment for export');

    try {
      const space = await createSpace({
        name: 'BYODB attachment export e2e',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: attachmentInternalSchema,
        },
      });
      attachmentSpaceId = space.id;
      const base = await createBase({ spaceId: space.id, name: 'BYODB attachment export base' });
      attachmentBaseId = base.id;
      const table = await createTable(base.id, {
        name: 'BYODB attachment export table',
        fields: [
          { name: 'Name', type: FieldType.SingleLineText },
          { name: 'Files', type: FieldType.Attachment },
        ],
      });
      const attachmentFieldId = table.fields.find((field) => field.name === 'Files')?.id;
      const recordId = table.records[0]?.id;
      if (!attachmentFieldId || !recordId) {
        throw new Error('Expected attachment field and seed record');
      }

      const uploaded = await uploadAttachment(
        table.id,
        recordId,
        attachmentFieldId,
        fs.createReadStream(filePath),
        { filename: 'export-me.txt' }
      );
      expect(uploaded.status).toBe(201);
      const { id: attachmentId, token } = (
        uploaded.data.fields[attachmentFieldId] as Array<{
          id: string;
          token: string;
        }>
      )[0]!;
      expect(token).toBeTruthy();

      await expect(
        waitForCount(
          () =>
            countRows(
              dataDb,
              attachmentInternalSchema,
              'attachments_table',
              `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
              [table.id, recordId]
            ),
          1
        )
      ).resolves.toBe(1);
      await expect(
        countRows(
          metaDb,
          'public',
          'attachments_table',
          `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
          [table.id, recordId]
        )
      ).resolves.toBe(0);

      const expected = [{ record_id: recordId, attachment_id: attachmentId, token }];
      const assertPlacement = async (targetTable: string, field: string, present: boolean) => {
        for (const [client, schema, rows] of [
          [dataDb, attachmentInternalSchema, present ? expected : []],
          [metaDb, 'public', []],
        ] as const) {
          await expect(
            client
              .withSchema(schema)
              .from('attachments_table')
              .select('record_id', 'attachment_id', 'token')
              .where({ table_id: targetTable, field_id: field })
          ).resolves.toEqual(rows);
        }
      };
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';
      try {
        const fieldCopy = await duplicateField(table.id, attachmentFieldId, { name: 'Files copy' });
        expect(fieldCopy.headers[X_TEABLE_V2_HEADER]).toBe('true');
        await assertPlacement(table.id, fieldCopy.data.id, true);
        expect((await undo(table.id)).data.status).toBe('fulfilled');
        await assertPlacement(table.id, fieldCopy.data.id, false);
        expect((await redo(table.id)).data.status).toBe('fulfilled');
        await assertPlacement(table.id, fieldCopy.data.id, true);
        const tableCopy = await duplicateTable(base.id, table.id, {
          name: 'T8710 attachment copies',
          includeRecords: true,
        });
        expect(tableCopy.headers[X_TEABLE_V2_HEADER]).toBe('true');
        for (const [targetTableId, targetFieldId] of [
          [table.id, fieldCopy.data.id],
          [tableCopy.data.id, tableCopy.data.fieldMap[attachmentFieldId]],
          [tableCopy.data.id, tableCopy.data.fieldMap[fieldCopy.data.id]],
        ]) {
          await assertPlacement(targetTableId, targetFieldId, true);
        }
      } finally {
        if (previousCanaryHeader === undefined)
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        else axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
      }

      const exportBuffer = await downloadExportedBaseZip(base.id);
      const zip = await unzipper.Open.buffer(exportBuffer);
      const entryNames = zip.files.map((file) => file.path);
      expect(entryNames.some((name) => name === `attachments/${token}.txt`)).toBe(true);
      const csvEntry = zip.files.find((file) => file.path === 'attachments/attachments.csv');
      expect(csvEntry).toBeDefined();
      const csv = (await csvEntry!.buffer()).toString('utf8');
      expect(csv).toContain(token);
    } finally {
      fs.unlinkSync(filePath);
      if (attachmentBaseId) {
        await permanentDeleteBase(attachmentBaseId).catch(() => undefined);
      }
      if (attachmentSpaceId) {
        await permanentDeleteSpace(attachmentSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, attachmentBaseId);
      await safeDropSchema(metaDb, attachmentBaseId);
      await safeDropSchema(dataDb, attachmentInternalSchema);
      await safeDropSchema(metaDb, attachmentInternalSchema);
    }
  }, 240_000);

  it('opens BYODB tables through poolers that reject search_path startup parameters', async () => {
    const poolerInternalSchema = `byodb_pooler_${Date.now().toString(36)}`;
    let poolerSpaceId: string | undefined;
    let poolerBaseId: string | undefined;
    let poolerConnectionId: string | undefined;
    let poolerTable: ITableFullVo | undefined;
    const pooler = await createSearchPathRejectingPostgresProxy(byodbDataDatabaseUrl!);

    try {
      const space = await createSpace({
        name: 'BYODB pooler e2e',
        dataDb: {
          mode: 'byodb',
          url: pooler.connectionUrl,
          targetMode: 'initialize-empty',
          internalSchema: poolerInternalSchema,
        },
      });
      poolerSpaceId = space.id;
      poolerConnectionId = (await app.get(DataDbClientManager).getDataDatabaseForSpace(space.id))
        .connectionId;
      const base = await createBase({ spaceId: space.id, name: 'BYODB pooler base' });
      poolerBaseId = base.id;
      poolerTable = await createTable(base.id, {
        name: 'BYODB pooler table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Before migration' } }],
      });
      await toggleTableIndex(base.id, poolerTable.id, { type: TableIndex.search });

      const activatedIndex = await getTableActivatedIndex(base.id, poolerTable.id);
      expect(activatedIndex.data).toContain(TableIndex.search);
      expect(activatedIndex.headers[X_TEABLE_V2_HEADER]).toBeUndefined();
      expect(activatedIndex.headers[X_TEABLE_V2_REASON_HEADER]).toBeUndefined();

      const records = await axios.get(`/table/${poolerTable.id}/record`, {
        params: {
          fieldKeyType: FieldKeyType.Id,
          viewId: poolerTable.defaultViewId!,
        },
      });
      expect(records.data.records).toHaveLength(1);
      expect(records.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(records.headers[X_TEABLE_V2_REASON_HEADER]).toBe('native_only');

      const scopedDataPrisma = (await app
        .get(DataDbClientManager)
        .dataPrismaForSpace(space.id)) as unknown as {
        txClient(): {
          $queryRawUnsafe<T>(query: string): Promise<T>;
        };
      };
      const schemaRows = await scopedDataPrisma
        .txClient()
        .$queryRawUnsafe<Array<{ schema: string; historyTable: string | null }>>(
          `select current_schema()::text as schema, to_regclass('record_history')::text as "historyTable"`
        );
      expect(schemaRows).toEqual([
        { schema: poolerInternalSchema, historyTable: 'record_history' },
      ]);
      expect(pooler.getRejectedConnections()).toBe(0);
    } finally {
      if (poolerBaseId) {
        await permanentDeleteBase(poolerBaseId).catch(() => undefined);
      }
      if (poolerSpaceId) {
        await permanentDeleteSpace(poolerSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, poolerBaseId);
      await safeDropSchema(defaultDataDb, poolerBaseId);
      await safeDropSchema(metaDb, poolerBaseId);
      await safeDropSchema(dataDb, poolerInternalSchema);
      if (poolerConnectionId) {
        await app.get(DataDbClientManager).invalidateConnection(poolerConnectionId);
      }
      await pooler.close();
    }
  }, 180_000);

  it('rejects public updates while allowing internal BYODB connection rotation', async () => {
    const poolerInternalSchema = `byodb_pooler_update_${Date.now().toString(36)}`;
    let poolerSpaceId: string | undefined;
    let poolerBaseId: string | undefined;
    let poolerConnectionId: string | undefined;
    let poolerTable: ITableFullVo | undefined;
    const pooler = await createSearchPathRejectingPostgresProxy(byodbDataDatabaseUrl!);

    try {
      const space = await createSpace({
        name: 'BYODB pooler update e2e',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: poolerInternalSchema,
        },
      });
      poolerSpaceId = space.id;
      poolerConnectionId = (await app.get(DataDbClientManager).getDataDatabaseForSpace(space.id))
        .connectionId;
      const base = await createBase({ spaceId: space.id, name: 'BYODB pooler update base' });
      poolerBaseId = base.id;
      poolerTable = await createTable(base.id, {
        name: 'BYODB pooler update table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Before pooler update' } }],
      });

      const updateInput = {
        url: pooler.connectionUrl,
        targetMode: 'initialize-empty',
        internalSchema: poolerInternalSchema,
      } as const;
      await expectRequestStatus(() => updateSpaceDataDb(space.id, updateInput), 403);

      await app.get(DataDbBindingService).updateBindingForSpace(space.id, userId, updateInput);
      const updateResult = await app.get(DataDbClientManager).getDataDatabaseForSpace(space.id);
      expect(updateResult).toMatchObject({
        isMetaFallback: false,
        internalSchema: poolerInternalSchema,
      });
      expect(updateResult.connectionUrl).toBeDefined();
      expect(new URL(updateResult.connectionUrl!).host).toBe(new URL(pooler.connectionUrl).host);

      const primaryFieldId = poolerTable.fields.find((field) => field.isPrimary)?.id;
      expect(primaryFieldId).toBeDefined();
      await createRecords(poolerTable.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [primaryFieldId!]: 'After pooler update' } }],
      });

      const records = await getRecords(poolerTable.id, {
        fieldKeyType: FieldKeyType.Id,
        viewId: poolerTable.defaultViewId!,
      });
      expect(records.records).toHaveLength(2);
      await expect(countDbTableRows(dataDb, poolerTable.dbTableName)).resolves.toBe(2);
      expect(pooler.getRejectedConnections()).toBe(0);
    } finally {
      if (poolerBaseId) {
        await permanentDeleteBase(poolerBaseId).catch(() => undefined);
      }
      if (poolerSpaceId) {
        await permanentDeleteSpace(poolerSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, poolerBaseId);
      await safeDropSchema(defaultDataDb, poolerBaseId);
      await safeDropSchema(metaDb, poolerBaseId);
      await safeDropSchema(dataDb, poolerInternalSchema);
      if (poolerConnectionId) {
        await app.get(DataDbClientManager).invalidateConnection(poolerConnectionId);
      }
      await pooler.close();
    }
  }, 180_000);

  itWithMigrationTools(
    'migrates an existing default space and routes post-switch writes to BYODB only',
    async () => {
      const migrationInternalSchema = `byodb_existing_migrate_${Date.now().toString(36)}`;
      let migrationSpaceId: string | undefined;
      let migrationBaseId: string | undefined;
      let migratedTable: ITableFullVo | undefined;
      let otherSpaceId: string | undefined;
      let otherBaseId: string | undefined;
      let otherTable: ITableFullVo | undefined;

      try {
        const space = await createSpace({ name: 'BYODB existing-space migration e2e' });
        migrationSpaceId = space.id;
        const base = await createBase({
          spaceId: space.id,
          name: 'BYODB existing-space migration base',
        });
        migrationBaseId = base.id;
        migratedTable = await createTable(base.id, {
          name: 'BYODB existing-space migration table',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Before migration' } }],
        });
        const primaryFieldId = migratedTable.fields.find((field) => field.isPrimary)?.id;
        const sourceRecordId = migratedTable.records[0]?.id;
        expect(primaryFieldId).toBeTruthy();
        expect(sourceRecordId).toBeTruthy();

        const otherSpace = await createSpace({
          name: 'BYODB other default-space during migration e2e',
        });
        otherSpaceId = otherSpace.id;
        const otherBase = await createBase({
          spaceId: otherSpace.id,
          name: 'BYODB other default-space migration base',
        });
        otherBaseId = otherBase.id;
        otherTable = await createTable(otherBase.id, {
          name: 'BYODB other default-space migration table',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Other before migration' } }],
        });
        const otherPrimaryFieldId = otherTable.fields.find((field) => field.isPrimary)?.id;
        expect(otherPrimaryFieldId).toBeTruthy();

        await updateRecord(migratedTable.id, sourceRecordId!, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [primaryFieldId!]: 'Updated before migration',
            },
          },
        });

        await expect(tableExists(defaultDataDb, migratedTable.dbTableName)).resolves.toBe(true);
        await expect(tableExists(dataDb, migratedTable.dbTableName)).resolves.toBe(false);
        await expect(
          waitForAtLeast(
            () =>
              countRows(
                defaultDataDb,
                'public',
                'record_history',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [migratedTable!.id, sourceRecordId]
              ),
            1
          )
        ).resolves.toBeGreaterThan(0);

        const migration = await migrationService.startMigrationForSpace(space.id, userId, {
          url: byodbDataDatabaseUrl!,
          targetMode: 'migrate-space',
          internalSchema: migrationInternalSchema,
          confirmLargeMigration: true,
          switchOnCompletion: true,
        });
        const jobId = migration.jobId;
        expect(jobId).toBeTruthy();

        const otherDuringMigrationRecords = await createRecords(otherTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [otherPrimaryFieldId!]: 'Other during migration' } }],
        });
        const otherDuringMigrationRecordId = otherDuringMigrationRecords.records[0].id;
        await expect(
          countDbTableRowsWhere(
            defaultDataDb,
            otherTable.dbTableName,
            `${quoteIdent('__id')} = ?`,
            [otherDuringMigrationRecordId]
          )
        ).resolves.toBe(1);
        await expect(tableExists(dataDb, otherTable.dbTableName)).resolves.toBe(false);

        const workerResult = await migrationWorkerService.runOnce();
        expect(workerResult?.jobId).toBe(jobId);
        if (workerResult?.status !== 'succeeded') {
          const failedStatus = await migrationService.getMigrationJobStatus(space.id, jobId);
          throw new Error(
            `Migration worker failed: ${workerResult?.error}; status=${JSON.stringify({
              lastError: failedStatus.lastError,
              copyStats: failedStatus.copyStats,
              validationStats: failedStatus.validationStats,
            })}`
          );
        }

        const status = await waitForMigrationSucceeded(
          space.id,
          jobId,
          (statusSpaceId, statusJobId) =>
            migrationService.getMigrationJobStatus(statusSpaceId, statusJobId)
        );
        expect(status.targetInternalSchema).toBe(migrationInternalSchema);
        await assertDataPlaneBaseline(migrationInternalSchema);
        await expect(tableExists(defaultDataDb, migratedTable.dbTableName)).resolves.toBe(true);
        await expect(tableExists(dataDb, migratedTable.dbTableName)).resolves.toBe(true);
        await expect(
          countDbTableRowsWhere(dataDb, migratedTable.dbTableName, `${quoteIdent('__id')} = ?`, [
            sourceRecordId,
          ])
        ).resolves.toBe(1);

        const postSwitchRecords = await createRecords(migratedTable.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [primaryFieldId!]: 'After migration' } }],
        });
        const postSwitchRecordId = postSwitchRecords.records[0].id;
        await expect(
          countDbTableRowsWhere(dataDb, migratedTable.dbTableName, `${quoteIdent('__id')} = ?`, [
            postSwitchRecordId,
          ])
        ).resolves.toBe(1);
        await expect(
          countDbTableRowsWhere(
            defaultDataDb,
            migratedTable.dbTableName,
            `${quoteIdent('__id')} = ?`,
            [postSwitchRecordId]
          )
        ).resolves.toBe(0);

        await updateRecord(migratedTable.id, postSwitchRecordId, {
          fieldKeyType: FieldKeyType.Id,
          record: {
            fields: {
              [primaryFieldId!]: 'Updated after migration',
            },
          },
        });
        await expect(
          waitForAtLeast(
            () =>
              countRows(
                dataDb,
                migrationInternalSchema,
                'record_history',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [migratedTable!.id, postSwitchRecordId]
              ),
            1
          )
        ).resolves.toBeGreaterThan(0);
        await expect(
          countRows(
            defaultDataDb,
            'public',
            'record_history',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [migratedTable.id, postSwitchRecordId]
          )
        ).resolves.toBe(0);
        await expect(
          undoCaptureTriggerFunctionSchema(dataDb, migratedTable.dbTableName)
        ).resolves.toBe(migrationInternalSchema);

        await deleteRecord(migratedTable.id, postSwitchRecordId);
        await expect(
          waitForCount(
            () =>
              countRows(
                dataDb,
                migrationInternalSchema,
                'record_trash',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [migratedTable!.id, postSwitchRecordId]
              ),
            1
          )
        ).resolves.toBe(1);
        await expect(
          countRows(
            defaultDataDb,
            'public',
            'record_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [migratedTable.id, postSwitchRecordId]
          )
        ).resolves.toBe(0);

        const undoResult = await undo(migratedTable.id);
        expect(undoResult.data.status).toBe('fulfilled');
        await expect(
          waitForCount(
            () =>
              countRows(
                dataDb,
                migrationInternalSchema,
                'record_trash',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [migratedTable!.id, postSwitchRecordId]
              ),
            0
          )
        ).resolves.toBe(0);
        await expect(
          countRows(
            defaultDataDb,
            'public',
            'record_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [migratedTable.id, postSwitchRecordId]
          )
        ).resolves.toBe(0);
      } finally {
        if (migrationBaseId) {
          await permanentDeleteBase(migrationBaseId).catch(() => undefined);
        }
        if (otherBaseId) {
          await permanentDeleteBase(otherBaseId).catch(() => undefined);
        }
        if (migrationSpaceId) {
          await permanentDeleteSpace(migrationSpaceId).catch(() => undefined);
        }
        if (otherSpaceId) {
          await permanentDeleteSpace(otherSpaceId).catch(() => undefined);
        }
        await safeDropSchema(dataDb, migrationBaseId);
        await safeDropSchema(defaultDataDb, migrationBaseId);
        await safeDropSchema(metaDb, migrationBaseId);
        await safeDropSchema(dataDb, otherBaseId);
        await safeDropSchema(defaultDataDb, otherBaseId);
        await safeDropSchema(metaDb, otherBaseId);
        await safeDropSchema(dataDb, migrationInternalSchema);
        await safeDropSchema(metaDb, migrationInternalSchema);
      }
    },
    240_000
  );

  describe('pre-switch BYODB migration recovery', () => {
    const sourcePause = (spaceId: string, jobId: string) =>
      defaultDataDb('computed_update_pause_scope').where({
        scope_type: 'space',
        scope_id: spaceId,
        reason: `space-data-db-migration:${jobId}`,
      });
    const activePause = '(resume_at IS NULL OR resume_at > now())';

    const countSpaceLockWaiters = async (client: KnexType, spaceId: string) => {
      const [row] = await rawRows<{ count: number }>(
        client,
        `SELECT count(*)::int AS count FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND (classid::bigint << 32 | objid::bigint) = hashtextextended(?, 0)`,
        [`teable:byodb-space:${spaceId}`]
      );
      return row.count;
    };

    // Hold only the fixture's metadata lock. The real requests can finish preflight
    // independently and must both reach PostgreSQL before either is admitted.
    const runBehindSpaceLock = async <T>(spaceId: string, requests: (() => Promise<T>)[]) => {
      const key = `teable:byodb-space:${spaceId}`;
      const { results, waiters } = await metaDb.transaction(async (guard) => {
        await guard.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [key]);
        const results = Promise.allSettled(requests.map((start) => start()));
        const waiters = await waitForAtLeast(
          () => countSpaceLockWaiters(guard, spaceId),
          requests.length
        );
        return { results, waiters };
      });
      return { results: await results, waiters };
    };

    const withMigration = async (
      recover: (fixture: {
        spaceId: string;
        jobId: string;
        internalSchema: string;
        dbTableName: string;
      }) => Promise<void>
    ) => {
      const space = await createSpace({ name: 'BYODB migration recovery e2e' });
      const targetSchema = `byodb_recovery_${space.id.toLowerCase()}`;
      let recoveryBaseId: string | undefined;
      let recoveryJobId: string | undefined;
      let recoveryConnectionId: string | undefined;

      try {
        const base = await createBase({ spaceId: space.id, name: 'BYODB recovery base' });
        recoveryBaseId = base.id;
        // A legacy base exercises v1 unless the deployment forces every record write through v2.
        await metaDb('base').where({ id: base.id }).update({ v2_enabled: false });
        const table = await createTable(base.id, {
          name: 'BYODB recovery table',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: [{ fields: { Name: 'Before migration' } }],
        });
        const fieldId = table.fields.find((field) => field.isPrimary)!.id;
        const sourceRecordId = table.records[0].id;
        const { jobId, connectionId } = await migrationService.startMigrationForSpace(
          space.id,
          userId,
          {
            url: byodbDataDatabaseUrl!,
            targetMode: 'migrate-space',
            internalSchema: targetSchema,
            confirmLargeMigration: true,
            switchOnCompletion: true,
          }
        );
        recoveryJobId = jobId;
        recoveryConnectionId = connectionId;

        await recover({
          spaceId: space.id,
          jobId,
          internalSchema: targetSchema,
          dbTableName: table.dbTableName,
        });

        const status = await migrationService.getMigrationJobStatus(space.id, jobId);
        expect(status.state).toBe('failed');
        expect(status.completedAt).not.toBeNull();
        await expect(
          sourcePause(space.id, jobId).whereRaw(activePause).first('id')
        ).resolves.toBeUndefined();
        await expect(schemaExists(dataDb, targetSchema)).resolves.toBe(false);
        await expect(tableExists(dataDb, table.dbTableName)).resolves.toBe(false);

        const binding = await getSpaceDataDb(space.id, { includeRelatedSpaces: false });
        expect(binding.data).toMatchObject({ mode: 'default', state: 'ready' });
        expect(binding.data.migration).toBeUndefined();
        await expect(getRecord(table.id, sourceRecordId)).resolves.toMatchObject({
          id: sourceRecordId,
          fields: { [fieldId]: 'Before migration' },
        });
        const created = await apiCreateRecords(table.id, {
          fieldKeyType: FieldKeyType.Id,
          records: [{ fields: { [fieldId]: 'After recovery' } }],
        });
        const forceV2 = process.env.FORCE_V2_ALL === 'true';
        expect(created.headers[X_TEABLE_V2_HEADER]).toBe(String(forceV2));
        const newRecordId = created.data.records[0].id;
        await expect(getRecord(table.id, newRecordId)).resolves.toMatchObject({
          id: newRecordId,
          fields: { [fieldId]: 'After recovery' },
        });
        await expect(
          countDbTableRowsWhere(defaultDataDb, table.dbTableName, `${quoteIdent('__id')} = ?`, [
            newRecordId,
          ])
        ).resolves.toBe(1);
      } finally {
        if (recoveryJobId) {
          await sourcePause(space.id, recoveryJobId)
            .delete()
            .catch(() => undefined);
          await metaDb('space_data_db_migration_job')
            .where({ id: recoveryJobId, space_id: space.id })
            .delete()
            .catch(() => undefined);
        }
        if (recoveryBaseId) {
          await permanentDeleteBase(recoveryBaseId).catch(() => undefined);
        }
        await permanentDeleteSpace(space.id).catch(() => undefined);
        if (recoveryConnectionId) {
          await app
            .get(DataDbClientManager)
            .invalidateConnection(recoveryConnectionId)
            .catch(() => undefined);
          await metaDb('data_db_connection')
            .where({ id: recoveryConnectionId, internal_schema: targetSchema })
            .delete()
            .catch(() => undefined);
        }
        await safeDropSchema(dataDb, recoveryBaseId);
        await safeDropSchema(defaultDataDb, recoveryBaseId);
        await safeDropSchema(metaDb, recoveryBaseId);
        await safeDropSchema(dataDb, targetSchema);
      }
    };

    it('restores source access after recovering a stale pre-switch migration', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema }) => {
        await expect(migrationService.pauseSourceComputedForJob(jobId)).resolves.toEqual({
          created: true,
        });
        await expect(
          sourcePause(spaceId, jobId).whereRaw(activePause).first('id')
        ).resolves.toBeDefined();
        // Represent a legacy job left active after its test-owned target was cleaned up.
        await safeDropSchema(dataDb, internalSchema);
        await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
        // Use an old cutoff so jobs started by other tests are not candidates.
        const now = new Date('2000-01-01T00:00:00.000Z');
        const staleAfterMs = 60_000;
        await metaDb('space_data_db_migration_job')
          .where({ id: jobId, space_id: spaceId })
          .update({
            state: 'switching',
            validation_stats: { switched: false },
            last_modified_time: new Date(now.getTime() - 2 * staleAfterMs),
          });

        const binding = await getSpaceDataDb(spaceId, { includeRelatedSpaces: false });
        expect(binding.data).toMatchObject({
          mode: 'byodb',
          state: 'migrating',
          migration: { jobId, state: 'switching' },
        });
        const workerId = 'byodb-recovery-e2e';
        const staleOptions = { now, staleAfterMs };
        const recovered = await migrationService.recoverStaleActiveMigrationJobs(
          workerId,
          staleOptions
        );
        expect(recovered).toContainEqual({
          jobId,
          state: 'switching',
          lastError: expect.stringContaining('is stale; no worker progress'),
        });
        const secondPass = await migrationService.recoverStaleActiveMigrationJobs(
          workerId,
          staleOptions
        );
        expect(secondPass.some((job) => job.jobId === jobId)).toBe(false);
      });
    }, 180_000);

    it.each(['copying', 'validating'] as const)(
      'keeps the target schema absent after competing workers recover an interrupted %s job and startup scans',
      async (state) => {
        await withMigration(async ({ spaceId, jobId, internalSchema }) => {
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(true);
          // An old cutoff isolates the stale fixture from other suites' live jobs.
          const heartbeat = new Date('2000-01-01T00:00:00.000Z');
          const staleAfterMs = 60_000;
          await metaDb('space_data_db_migration_job')
            .where({ id: jobId, space_id: spaceId })
            .update({ state, last_modified_time: heartbeat });

          const live = await migrationService.recoverStaleActiveMigrationJobs('early-worker', {
            now: heartbeat,
            staleAfterMs,
          });
          expect(live.some((job) => job.jobId === jobId)).toBe(false);
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(true);

          const now = new Date(heartbeat.getTime() + 2 * staleAfterMs);
          const attempts = await Promise.all(
            ['worker-a', 'worker-b'].map((workerId) =>
              migrationService.recoverStaleActiveMigrationJobs(workerId, { now, staleAfterMs })
            )
          );
          expect(attempts.flat().filter((job) => job.jobId === jobId)).toHaveLength(1);
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
          await app.get(DataDbMigrationService).migrateExistingConnections();
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
        });
      },
      180_000
    );

    it('skips a startup candidate retired after enumeration', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema }) => {
        await metaDb('space_data_db_migration_job')
          .where({ id: jobId, space_id: spaceId })
          .update({ state: 'failed', completed_at: new Date() });
        const scanner = app.get(DataDbMigrationService);
        const ensure = scanner.ensureConnectionMigrated.bind(scanner);
        let retiredConnection: string | undefined;
        const scanItem = vi
          .spyOn(scanner, 'ensureConnectionMigrated')
          .mockImplementation(async (input) => {
            if (input.internalSchema === internalSchema) {
              retiredConnection = input.connectionId;
              await migrationService.cleanupTargetArtifactsForJob(jobId, 'pre_switch_failure');
              await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
            }
            return ensure(input);
          });
        try {
          await scanner.migrateExistingConnections();
          expect(retiredConnection).toBeDefined();
          expect(
            await metaDb('data_db_connection').where('id', retiredConnection!).first('status')
          ).toMatchObject({ status: 'disabled' });
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
        } finally {
          scanItem.mockRestore();
        }
      });
    }, 180_000);

    it('preserves another space’s target when old cleanup waits for job registration', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema }) => {
        const successor = await createSpace({ name: 'BYODB target reuse e2e' });
        let successorBase: string | undefined;
        const baseline = app.get(DataDbBaselineService);
        const initialize = baseline.initialize.bind(baseline);
        let pendingCleanup: Promise<unknown> | undefined;
        const hook = vi.spyOn(baseline, 'initialize').mockImplementation(async (url, schema) => {
          const version = await initialize(url, schema);
          if (schema === internalSchema) {
            pendingCleanup = migrationService.cleanupTargetArtifactsForJob(
              jobId,
              'pre_switch_failure'
            );
            // Observe a waiting backend on this fixture's advisory key before allowing publication.
            const waiters = () =>
              rawRows<{ count: number }>(
                dataDb,
                `
              SELECT count(*)::int AS count FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND (classid::bigint << 32 | objid::bigint) = hashtextextended(?, 0)
            `,
                [`teable:byodb-target:${internalSchema}`]
              ).then(([row]) => row.count);
            expect(await waitForAtLeast(waiters, 1)).toBeGreaterThan(0);
          }
          return version;
        });
        try {
          await metaDb('space_data_db_migration_job')
            .where({ id: jobId, space_id: spaceId })
            .update({ state: 'failed', completed_at: new Date() });
          const base = await createBase({ spaceId: successor.id, name: 'BYODB successor' });
          successorBase = base.id;
          const next = await migrationService.startMigrationForSpace(successor.id, userId, {
            url: byodbDataDatabaseUrl!,
            internalSchema,
            targetMode: 'migrate-space',
            switchOnCompletion: true,
            confirmLargeMigration: true,
          });
          await expect(pendingCleanup).resolves.toMatchObject({
            internalSchema: { dropped: false },
          });
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(true);
          expect(
            await migrationService.getMigrationJobStatus(successor.id, next.jobId)
          ).toMatchObject({ state: 'waiting_worker' });
          expect(
            await metaDb('data_db_connection').where('id', next.connectionId!).first('status')
          ).toMatchObject({ status: 'migrating' });
        } finally {
          hook.mockRestore();
          await pendingCleanup;
          await metaDb('space_data_db_migration_job')
            .where({ space_id: successor.id, target_internal_schema: internalSchema })
            .delete();
          if (successorBase) await permanentDeleteBase(successorBase);
          await permanentDeleteSpace(successor.id);
        }
        await migrationService.cleanupTargetArtifactsForJob(jobId, 'pre_switch_failure');
      });
    }, 180_000);

    it('retains a bound alias and its shared row when physical exclusivity is uncertain', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema }) => {
        const prisma = app.get(PrismaService);
        const consumer = await createSpace({ name: 'BYODB alias retention fixture' });
        const url = new URL(byodbDataDatabaseUrl!);
        url.searchParams.set('application_name', 'alias-retention-fixture');
        const alias = await prisma.dataDbConnection.create({
          data: {
            encryptedUrl: encryptDataDbUrl(url.href),
            urlFingerprint: fingerprintDataDbConnection(url.href, internalSchema),
            internalSchema,
            status: 'ready',
            createdBy: userId,
          },
        });
        const historyTable = 'record_history';
        try {
          await prisma.spaceDataDbBinding.upsert({
            where: { spaceId: consumer.id },
            create: {
              spaceId: consumer.id,
              dataDbConnectionId: alias.id,
              mode: 'byodb',
              createdBy: userId,
            },
            update: { dataDbConnectionId: alias.id, mode: 'byodb' },
          });
          await dataDb.withSchema(internalSchema).table(historyTable).insert({
            id: consumer.id,
            table_id: 'fixture',
            record_id: 'fixture',
            field_id: 'fixture',
            before: '[]',
            after: '[]',
            created_by: userId,
          });
          await metaDb('space_data_db_migration_job')
            .where({ id: jobId, space_id: spaceId })
            .update({ state: 'failed', completed_at: new Date() });
          for (const reason of ['pre_switch_failure', 'retry_before_start']) {
            const result = await migrationService.cleanupTargetArtifactsForJob(jobId, reason, {
              truncateSharedTables: true,
            });
            expect(result).toMatchObject({
              internalSchema: { dropped: false },
              truncateSharedTables: false,
            });
            expect(result.sharedTables).toEqual(
              expect.arrayContaining([{ table: historyTable, deletedRows: 0 }])
            );
          }
          await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(true);
          expect(
            await dataDb
              .withSchema(internalSchema)
              .table(historyTable)
              .where({ id: consumer.id })
              .first('created_by')
          ).toMatchObject({ created_by: userId });
          expect(
            await prisma.dataDbConnection.findUniqueOrThrow({
              where: { id: alias.id },
              select: { status: true },
            })
          ).toEqual({ status: 'ready' });
        } finally {
          await prisma.spaceDataDbBinding.deleteMany({
            where: { spaceId: consumer.id, dataDbConnectionId: alias.id },
          });
          await prisma.dataDbConnection.delete({ where: { id: alias.id } });
          await permanentDeleteSpace(consumer.id);
        }
        await migrationService.cleanupTargetArtifactsForJob(jobId, 'pre_switch_failure');
      });
    }, 180_000);

    it('admits one target for a space and keeps the winning base during a late retry cleanup', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema, dbTableName }) => {
        const targets = [`${internalSchema}_a`, `${internalSchema}_b`];
        const { schemaName: baseId } = parseDbTableName(dbTableName);
        await metaDb('space_data_db_migration_job')
          .where({ id: jobId })
          .update({ state: 'failed', completed_at: new Date() });
        try {
          const { results, waiters } = await runBehindSpaceLock(
            spaceId,
            targets.map(
              (schema) => () =>
                migrationService.startMigrationForSpace(spaceId, userId, {
                  url: byodbDataDatabaseUrl!,
                  internalSchema: schema,
                  targetMode: 'migrate-space',
                  switchOnCompletion: true,
                  confirmLargeMigration: true,
                })
            )
          );
          const outcomes = results.map((entry, i) => {
            const target = targets[i];
            if (entry.status === 'fulfilled') return { target, status: 'registered' };
            const { data, name, code } = entry.reason;
            return {
              target,
              status: 'rejected',
              migrationState: data?.migrationState,
              operation: data?.operation,
              name,
              code,
              errorCode: data?.errorCode,
              preflight: data?.preflight?.errors?.map((error: { code: string }) => error.code),
            };
          });
          expect(waiters, JSON.stringify(outcomes)).toBe(2);
          expect(
            results.filter((entry) => entry.status === 'fulfilled'),
            JSON.stringify(outcomes)
          ).toHaveLength(1);
          expect(results.find((entry) => entry.status === 'rejected')).toMatchObject({
            reason: { data: expect.objectContaining({ migrationState: 'waiting_worker' }) },
          });
          expect(
            await metaDb('space_data_db_migration_job')
              .where({ space_id: spaceId, state: 'waiting_worker' })
              .whereIn('target_internal_schema', targets)
              .select('id')
          ).toHaveLength(1);
          await dataDb.schema.createSchema(baseId);
          await dataDb.schema
            .withSchema(baseId)
            .createTable('winner_marker', (table) => table.text('name'));
          await dataDb.withSchema(baseId).table('winner_marker').insert({ name: 'winner' });
          // PostgreSQL must receive no cleanup SQL while the successor owns this space.
          const blocked = vi
            .spyOn(
              migrationService as unknown as { clientFactory: IDataDbPreflightClientFactory },
              'clientFactory'
            )
            .mockReturnValue({
              raw: async () => {
                throw new Error('active successor received cleanup SQL');
              },
              destroy: async () => undefined,
            });
          try {
            await expect(
              migrationService.cleanupTargetArtifactsForJob(jobId, 'retry_before_start', {
                truncateSharedTables: true,
              })
            ).resolves.toMatchObject({
              baseSchemas: [],
              sharedTables: [],
              internalSchema: { dropped: false },
            });
          } finally {
            blocked.mockRestore();
          }
          expect(await dataDb.withSchema(baseId).table('winner_marker').first('name')).toEqual({
            name: 'winner',
          });
        } finally {
          await metaDb('space_data_db_migration_job')
            .where({ space_id: spaceId })
            .whereIn('target_internal_schema', targets)
            .delete();
          await metaDb('data_db_connection').whereIn('internal_schema', targets).delete();
          for (const schema of targets) await safeDropSchema(dataDb, schema);
        }
        await migrationService.cleanupTargetArtifactsForJob(jobId, 'pre_switch_failure');
      });
    }, 180_000);

    it('serializes adopt-existing publication with cleanup across internal schemas', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema, dbTableName }) => {
        await metaDb('space_data_db_migration_job')
          .where({ id: jobId, space_id: spaceId })
          .update({ state: 'failed', completed_at: new Date() });
        const schema = `${internalSchema}_adopt`;
        const { schemaName: baseId } = parseDbTableName(dbTableName);
        await dataDb.schema.createSchema(baseId);
        await dataDb.schema.withSchema(baseId).createTable('adopted', (t) => t.text('name'));
        await dataDb.withSchema(baseId).table('adopted').insert({ name: 'preserved' });
        try {
          const { results, waiters } = await runBehindSpaceLock(spaceId, [
            () =>
              app.get(DataDbBindingService).updateBindingForSpace(spaceId, userId, {
                url: byodbDataDatabaseUrl!,
                internalSchema: schema,
                targetMode: 'adopt-existing',
              }),
          ]);
          expect(waiters).toBe(1);
          expect(results[0].status).toBe('fulfilled');
          await expect(
            migrationService.cleanupTargetArtifactsForJob(jobId, 'retry_before_start')
          ).resolves.toMatchObject({ baseSchemas: [], sharedTables: [] });
          expect(await dataDb.withSchema(baseId).table('adopted').first('name')).toEqual({
            name: 'preserved',
          });
        } finally {
          await metaDb('space_data_db_binding').where({ space_id: spaceId }).delete();
          await metaDb('data_db_connection').where({ internal_schema: schema }).delete();
          await safeDropSchema(dataDb, schema);
        }
        await migrationService.cleanupTargetArtifactsForJob(jobId, 'pre_switch_failure');
      });
    }, 180_000);

    it('rejects adopt-existing when earlier cleanup removes the base before publication', async () => {
      await withMigration(async ({ spaceId, jobId, internalSchema, dbTableName }) => {
        await metaDb('space_data_db_migration_job')
          .where({ id: jobId, space_id: spaceId })
          .update({ state: 'failed', completed_at: new Date() });
        const { schemaName: baseId, tableName } = parseDbTableName(dbTableName);
        await dataDb.schema.createSchema(baseId);
        await dataDb.schema
          .withSchema(baseId)
          .createTable(tableName, (table) => table.text('name'));
        await dataDb.withSchema(baseId).table(tableName).insert({ name: 'old copy' });
        const schema = `${internalSchema}_adopt`;
        try {
          const { results, waiters } = await runBehindSpaceLock(spaceId, [
            async () => {
              const cleanup = await migrationService.cleanupTargetArtifactsForJob(
                jobId,
                'pre_switch_failure'
              );
              expect(cleanup.baseSchemas).toContainEqual({ schemaName: baseId, dropped: true });
            },
            async () => {
              expect(await waitForAtLeast(() => countSpaceLockWaiters(metaDb, spaceId), 1)).toBe(1);
              await app.get(DataDbBindingService).updateBindingForSpace(spaceId, userId, {
                url: byodbDataDatabaseUrl!,
                internalSchema: schema,
                targetMode: 'adopt-existing',
              });
            },
          ]);
          expect(waiters).toBe(2);
          expect(results[0].status).toBe('fulfilled');
          expect(results[1]).toMatchObject({
            status: 'rejected',
            reason: { data: { errorCode: 'BYODB_ADOPT_BASE_SCHEMA_MISSING', baseId } },
          });
          await expect(schemaExists(dataDb, baseId)).resolves.toBe(false);
          await expect(schemaExists(dataDb, schema)).resolves.toBe(false);
          const connection = await metaDb('data_db_connection')
            .where({ internal_schema: schema })
            .first('id');
          expect(connection).toBeUndefined();
          const binding = await getSpaceDataDb(spaceId, { includeRelatedSpaces: false });
          expect(binding.data).toMatchObject({ mode: 'default', state: 'ready' });
        } finally {
          await metaDb('space_data_db_binding').where({ space_id: spaceId }).delete();
          await metaDb('data_db_connection').where({ internal_schema: schema }).delete();
          await safeDropSchema(dataDb, schema);
        }
      });
    }, 180_000);

    itWithMigrationTools(
      'promotes a repeated dry run while preserving another unbound space rehearsal',
      async () => {
        const fixtures: { spaceId: string; baseId?: string; table?: ITableFullVo }[] = [];
        const workDir = await fs.promises.mkdtemp(path.join(tmpdir(), 'byodb-promote-'));
        let internalSchema: string | undefined;
        try {
          for (const name of ['first', 'second']) {
            const space = await createSpace({ name: `BYODB rehearsal ${name}` });
            const fixture: (typeof fixtures)[number] = { spaceId: space.id };
            fixtures.push(fixture);
            const base = await createBase({ spaceId: space.id, name });
            fixture.baseId = base.id;
            fixture.table = await createTable(base.id, {
              name,
              fields: [{ name: 'Name', type: FieldType.SingleLineText }],
              records: [{ fields: { Name: name } }],
            });
          }
          const [first, second] = fixtures;
          internalSchema = `rehearsal_${first.spaceId.toLowerCase()}`;
          for (const [spaceId, switchOnCompletion] of [
            [first.spaceId, false],
            [second.spaceId, false],
            [first.spaceId, false],
            [first.spaceId, true],
          ] as const) {
            const { jobId } = await migrationService.startMigrationForSpace(spaceId, userId, {
              url: byodbDataDatabaseUrl!,
              internalSchema,
              targetMode: 'migrate-space',
              switchOnCompletion,
              confirmLargeMigration: true,
            });
            await migrationService.runMigrationJob(jobId, { workDir: path.join(workDir, jobId) });
            expect(await migrationService.getMigrationJobStatus(spaceId, jobId)).toMatchObject({
              state: 'succeeded',
            });
          }
          expect(
            (await getSpaceDataDb(first.spaceId, { includeRelatedSpaces: false })).data
          ).toMatchObject({ mode: 'byodb', state: 'ready' });
          expect(
            (await getSpaceDataDb(second.spaceId, { includeRelatedSpaces: false })).data.mode
          ).toBe('default');
          for (const { table } of fixtures) {
            expect(
              await countDbTableRowsWhere(dataDb, table!.dbTableName, `${quoteIdent('__id')} = ?`, [
                table!.records[0].id,
              ])
            ).toBe(1);
            expect(await getRecord(table!.id, table!.records[0].id)).toMatchObject({
              id: table!.records[0].id,
            });
          }
        } finally {
          for (const { spaceId, baseId } of fixtures) {
            if (baseId) await permanentDeleteBase(baseId).catch(() => undefined);
            await permanentDeleteSpace(spaceId).catch(() => undefined);
            await safeDropSchema(dataDb, baseId);
            await safeDropSchema(defaultDataDb, baseId);
          }
          if (internalSchema) {
            await metaDb('space_data_db_migration_job')
              .whereIn(
                'space_id',
                fixtures.map((fixture) => fixture.spaceId)
              )
              .where('target_internal_schema', internalSchema)
              .delete();
            await metaDb('data_db_connection').where('internal_schema', internalSchema).delete();
            await safeDropSchema(dataDb, internalSchema);
          }
          await fs.promises.rm(workDir, { recursive: true, force: true });
        }
      },
      240_000
    );

    itWithMigrationTools(
      'keeps the cleaned target absent after startup and restores source access after validation fails',
      async () => {
        await withMigration(async ({ spaceId, jobId, dbTableName, internalSchema }) => {
          const workDir = await fs.promises.mkdtemp(path.join(tmpdir(), 'byodb-recovery-'));
          const failure = new Error('Injected pre-switch validation failure');
          const validation = vi
            .spyOn(migrationService, 'validateCopyForJob')
            .mockImplementationOnce(async () => {
              await expect(tableExists(dataDb, dbTableName)).resolves.toBe(true);
              await expect(
                sourcePause(spaceId, jobId).whereRaw(activePause).first('id')
              ).resolves.toBeDefined();
              throw failure;
            });
          try {
            await expect(migrationService.runMigrationJob(jobId, { workDir })).rejects.toBe(
              failure
            );
            expect(validation).toHaveBeenCalledTimes(1);
            expect(validation).toHaveBeenCalledWith(jobId, { keepWriteGate: true });
            const status = await migrationService.getMigrationJobStatus(spaceId, jobId);
            expect(status.lastError).toBe(failure.message);
            await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
            await app.get(DataDbMigrationService).migrateExistingConnections();
            await expect(schemaExists(dataDb, internalSchema)).resolves.toBe(false);
          } finally {
            validation.mockRestore();
            await fs.promises.rm(workDir, { recursive: true, force: true });
          }
        });
      },
      240_000
    );
  });

  it('rejects import trash and schema restore writes while a space migration is active', async () => {
    const freezeInternalSchema = `byodb_freeze_${Date.now().toString(36)}`;
    const migrationJobId = `sdmjfreeze${Date.now().toString(36)}`;
    let freezeSpaceId: string | undefined;
    let freezeBaseId: string | undefined;
    let restoreTableId: string | undefined;

    try {
      const freezeSpace = await createSpace({ name: 'BYODB migration freeze e2e' });
      freezeSpaceId = freezeSpace.id;
      const freezeBase = await createBase({
        spaceId: freezeSpace.id,
        name: 'BYODB migration freeze base',
      });
      freezeBaseId = freezeBase.id;
      const activeTable = await createTable(freezeBase.id, {
        name: 'BYODB migration freeze active table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Active row' } }],
      });
      const restoreTable = await createTable(freezeBase.id, {
        name: 'BYODB migration freeze restore table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Restore row' } }],
      });
      restoreTableId = restoreTable.id;

      const attachmentUrl = await uploadImportCsv();
      const {
        data: { worksheets },
      } = await apiAnalyzeFile({
        attachmentUrl,
        fileType: SUPPORTEDTYPE.CSV,
      });
      const columns = worksheets[CsvImporter.DEFAULT_SHEETKEY].columns.map((column, index) => ({
        ...column,
        sourceColumnIndex: index,
      }));

      await deleteTable(freezeBase.id, restoreTable.id, 200);
      const trashId = await waitForTrashId(restoreTable.id, ResourceType.Table);

      await metaDb('space_data_db_migration_job').insert({
        id: migrationJobId,
        space_id: freezeSpace.id,
        target_mode: 'migrate-space',
        switch_on_completion: true,
        state: 'copying',
        target_url_fingerprint: `dbfp_${migrationJobId}`,
        target_internal_schema: freezeInternalSchema,
        inventory: {
          baseIds: [freezeBase.id],
          tableIds: [activeTable.id, restoreTable.id],
          dbTableNames: [activeTable.dbTableName, restoreTable.dbTableName],
        },
        started_at: new Date(),
        created_by: userId,
      });

      await expectRequestStatus(
        () =>
          apiImportTableFromFile(freezeBase.id, {
            attachmentUrl,
            fileType: SUPPORTEDTYPE.CSV,
            worksheets: {
              [CsvImporter.DEFAULT_SHEETKEY]: {
                name: 'BYODB migration freeze imported table',
                columns,
                useFirstRowAsHeader: true,
                importData: true,
              },
            },
            tz: 'Asia/Shanghai',
          }),
        409
      );
      await deleteTable(freezeBase.id, activeTable.id, 409);
      await expectRequestStatus(() => restoreTrash(trashId!), 409);
      await permanentDeleteTable(freezeBase.id, restoreTable.id, 409);

      await expect(tableExists(defaultDataDb, activeTable.dbTableName)).resolves.toBe(true);
      await expect(
        countRows(metaDb, 'public', 'trash', `${quoteIdent('id')} = ?`, [trashId])
      ).resolves.toBe(1);
    } finally {
      await metaDb('space_data_db_migration_job')
        .where({ id: migrationJobId })
        .delete()
        .catch(() => undefined);
      if (freezeBaseId && restoreTableId) {
        await permanentDeleteTable(freezeBaseId, restoreTableId).catch(() => undefined);
      }
      if (freezeBaseId) {
        await permanentDeleteBase(freezeBaseId).catch(() => undefined);
      }
      if (freezeSpaceId) {
        await permanentDeleteSpace(freezeSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, freezeBaseId);
      await safeDropSchema(defaultDataDb, freezeBaseId);
      await safeDropSchema(metaDb, freezeBaseId);
      await safeDropSchema(dataDb, freezeInternalSchema);
      await safeDropSchema(metaDb, freezeInternalSchema);
    }
  }, 180_000);

  it('Y6140 keeps a replacement field trash generation after V2 restore in a BYODB schema and resumes its checkpoint', async () => {
    const schema = `byodb_field_trash_${Date.now().toString(36)}`;
    const previousEnableCanaryFeature = process.env.ENABLE_CANARY_FEATURE;
    process.env.ENABLE_CANARY_FEATURE = 'true';
    let restoreSpaceId: string | undefined;
    let restoreBaseId: string | undefined;
    let restoreTableId: string | undefined;
    const originalRead = V2FieldTrashRepository.prototype.getFieldTrash;
    const read = vi.spyOn(V2FieldTrashRepository.prototype, 'getFieldTrash');

    try {
      const space = await createSpace({
        name: 'BYODB field trash generation',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: schema,
        },
      });
      restoreSpaceId = space.id;
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
      });
      const base = await createBase({ spaceId: space.id, name: 'BYODB field trash test' });
      restoreBaseId = base.id;
      const table = await createTable(base.id, {
        name: 'Field trash test',
        fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
      });
      restoreTableId = table.id;
      const field = await createField(table.id, { name: 'Notes', type: FieldType.SingleLineText });
      await deleteField(table.id, field.id);
      const trashRows = () =>
        dataDb<{ id: string; snapshot: string }>('table_trash').withSchema(schema);
      const stored = await trashRows()
        .where('table_id', table.id)
        .where('resource_type', ResourceType.Field)
        .first();
      const trashId = stored!.id;

      read.mockImplementationOnce(async function (this: V2FieldTrashRepository, ...args) {
        const result = await originalRead.apply(this, args);
        // Match the redo upsert's row replacement while keeping the timestamp and payload exact.
        const changed = await trashRows()
          .where({ id: trashId })
          .update({ snapshot: dataDb.ref('snapshot') });
        expect(changed).toBe(1);
        return result;
      });

      const restored = await restoreTrash(trashId, table.id);
      expect(restored.status).toBe(201);
      expect(restored.headers[X_TEABLE_V2_HEADER]).toBe('true');
      // The plan reads the row once; before writing, the restore only compares the
      // stored snapshot text, which the replacement keeps, so the restore runs.
      expect(read).toHaveBeenCalledTimes(1);
      expect(await trashRows().where({ id: trashId }).first()).toEqual(stored);
      expect((await getFields(table.id)).data).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: field.id })])
      );
      const {
        records: [pending, edited],
      } = await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: {} }, { fields: {} }],
      });
      const checkpoint = await metaDb('field')
        .where({ id: field.id })
        .select('id', 'created_time as createdTime', 'last_modified_time as lastModifiedTime')
        .first();
      await trashRows()
        .where({ id: trashId })
        .update({
          snapshot: JSON.stringify({
            ...JSON.parse(stored!.snapshot),
            restoreAttemptFields: [checkpoint],
            records: [pending, edited].map(({ id }) => ({ id, fields: { [field.id]: 'saved' } })),
          }),
        });
      const edit = (value: string | null) =>
        updateRecord(table.id, edited.id, {
          fieldKeyType: FieldKeyType.Id,
          record: { fields: { [field.id]: value } },
        });
      await edit('new value');
      await expectRequestStatus(() => restoreTrash(trashId, table.id), 409);
      expect((await getRecord(table.id, pending.id)).fields[field.id] ?? null).toBeNull();
      expect((await getRecord(table.id, edited.id)).fields[field.id]).toBe('new value');
      await edit(null);
      expect((await restoreTrash(trashId, table.id)).status).toBe(201);
      expect((await getRecord(table.id, pending.id)).fields[field.id]).toBe('saved');
      expect((await getRecord(table.id, edited.id)).fields[field.id]).toBe('saved');
      expect(await trashRows().where({ id: trashId }).first()).toBeUndefined();
    } finally {
      read.mockRestore();
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] },
      }).catch(() => undefined);
      if (previousEnableCanaryFeature === undefined) {
        delete process.env.ENABLE_CANARY_FEATURE;
      } else {
        process.env.ENABLE_CANARY_FEATURE = previousEnableCanaryFeature;
      }
      if (restoreBaseId && restoreTableId) {
        await permanentDeleteTable(restoreBaseId, restoreTableId).catch(() => undefined);
      }
      if (restoreBaseId) {
        await permanentDeleteBase(restoreBaseId).catch(() => undefined);
      }
      if (restoreSpaceId) {
        await permanentDeleteSpace(restoreSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, restoreBaseId);
      await safeDropSchema(dataDb, schema);
    }
  });

  it.each([
    ['default', false],
    ['default', true],
    ['byodb', false],
    ['byodb', true],
  ] as const)(
    '[Y6585] restores every committed delete-stream batch on %s after snapshot failure (members=%s)',
    async (placement, members) => {
      const schema = placement === 'byodb' ? `byodb_trash_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Interrupted stream restore',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      vi.stubEnv('ENABLE_CANARY_FEATURE', 'true');
      vi.stubEnv('TEABLE_RECORD_TRASH_MEMBER_WRITES', String(members));
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Stream restore' });
        const table = await createTable(base.id, {
          name: 'Two batches',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText },
            { name: 'Num', type: FieldType.Number },
          ],
          records: Array.from({ length: 400 }, (_, i) => ({
            fields: { Title: `Row ${i}`, Num: i },
          })),
        });
        const readRows = async () =>
          (await getRecords(table.id, { fieldKeyType: FieldKeyType.Name, take: 400 })).records
            .map(({ id, fields }) => [id, fields.Title, fields.Num])
            .sort();
        const original = await readRows();
        const trashIds = (name: string, column: string) =>
          storage.withSchema(schema).table(name).where({ table_id: table.id }).pluck(column);
        const projector = app.get(V2RecordTrashService);
        const persist = projector.persistDeletedRecords.bind(projector);
        let batch = 0;
        const projection = vi
          .spyOn(projector, 'persistDeletedRecords')
          .mockImplementation(async (...args) => {
            await persist(...args);
            // Fail after the INSERT to expose a separate commit in either direction.
            if (args[0].tableId === table.id && ++batch === 2) throw new Error('Interrupt delete');
          });
        try {
          const { data } = await axios.patch<string>(
            `/table/${table.id}/selection/delete-by-id-stream`,
            { viewId: table.views[0].id, selection: { allRecords: true } },
            {
              headers: { [X_CANARY_HEADER]: 'true', 'X-Window-Id': `win-${table.id}` },
              responseType: 'text',
            }
          );
          // Both snapshot writes must have reached the injection point.
          expect(batch).toBe(2);
          const events = data
            .split('\n')
            .filter((line) => line.startsWith('data: {'))
            .map((line) => JSON.parse(line.slice(6)));
          expect(events).toContainEqual(
            expect.objectContaining({ id: 'error', phase: 'deleting', batchIndex: 1 })
          );
          expect(events.at(-1)).toMatchObject({ id: 'done', deletedCount: 200 });
        } finally {
          projection.mockRestore();
        }
        const heads = await trashIds('table_trash', 'id');
        expect(heads).toHaveLength(1);
        const deletedIds = table.records
          .slice(0, 200)
          .map(({ id }) => id)
          .sort();
        expect((await trashIds('record_trash', 'record_id')).sort()).toEqual(deletedIds);
        if (members) {
          expect((await trashIds('record_trash_member', 'record_id')).sort()).toEqual(deletedIds);
        }
        expect(await countDbTableRows(storage, table.dbTableName)).toBe(200);
        const query = { resourceId: table.id, resourceType: TrashType.Table } as const;
        const listed = await getTrashItems(query);
        expect(listed.data.trashItems.map(({ id }) => id)).toEqual(heads);
        expect((await restoreTrash(listed.data.trashItems[0].id, table.id)).status).toBe(201);
        expect(await readRows()).toEqual(original);
        expect((await getTrashItems(query)).data.trashItems).toEqual([]);
        expect(await trashIds('table_trash', 'id')).toEqual([]);
        expect(await trashIds('record_trash', 'record_id')).toEqual([]);
        if (members) expect(await trashIds('record_trash_member', 'record_id')).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    }
  );

  it.each([
    ['default', false],
    ['default', true],
    ['byodb', false],
    ['byodb', true],
  ] as const)(
    'public undo-stream on %s with a partially projected JSON head (reset before undo=%s)',
    async (placement, resetBeforeUndo) => {
      const schema = placement === 'byodb' ? `byodb_undo_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Legacy JSON undo',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      const savedMembers = process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = 'false';
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Undo inputs' });
        const table = await createTable(base.id, {
          name: 'Pair',
          fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
          records: ['A', 'B'].map((Name) => ({ fields: { Name } })),
        });
        const ids = table.records.map((row) => row.id);
        const windowId = `win-${table.id}`;
        const headers = { 'X-Window-Id': windowId, [X_CANARY_HEADER]: 'true' };
        const projector = app.get(V2RecordTrashService);
        const persist = projector.persistDeletedRecords.bind(projector);
        let deferred: Parameters<typeof persist> | undefined;
        const projection = vi
          .spyOn(projector, 'persistDeletedRecords')
          .mockImplementation(async (...args) => {
            const [event, context, options] = args;
            if (event.tableId !== table.id) return persist(...args);
            deferred = args;
            await persist(
              { ...event, records: event.records.filter((row) => row.id === ids[0]) },
              context,
              options
            );
          });
        try {
          const deletion = await axios.patch<string>(
            `/table/${table.id}/selection/delete-by-id-stream`,
            { viewId: table.views[0].id, selection: { recordIds: ids } },
            { headers, responseType: 'text' }
          );
          expect(deletion.data).toContain('"deletedCount":2');
          const projected = () =>
            storage.withSchema(schema).table('record_trash').where({ table_id: table.id });
          const heads = () =>
            storage.withSchema(schema).table('table_trash').where({ table_id: table.id });
          await expect(
            waitForCount(async () => Number((await projected().count({ count: '*' }))[0].count), 1)
          ).resolves.toBe(1);
          if (!deferred) throw new Error('Expected the original projection');
          const [head] = await heads().select('id', 'snapshot');
          expect(JSON.parse(head.snapshot).sort()).toEqual([...ids].sort());
          expect(await projected().select('record_id', 'operation_id')).toEqual([
            { record_id: ids[0], operation_id: head.id },
          ]);
          if (resetBeforeUndo)
            await resetTrashItems({ resourceId: table.id, resourceType: ResourceType.Table });
          const response = await axios.post<string>(
            `/table/${table.id}/undo-redo/undo-stream`,
            undefined,
            { headers, responseType: 'text' }
          );
          const done = response.data
            .split('\n')
            .filter((line) => line.startsWith('data: {'))
            .map((line) => JSON.parse(line.slice(6)))
            .at(-1);
          expect(done).toMatchObject({
            id: 'done',
            engine: 'v2',
            status: resetBeforeUndo ? 'unavailable' : 'fulfilled',
            recordRestore: {
              requested: 2,
              restored: resetBeforeUndo ? 0 : 2,
              permanentlyCleared: resetBeforeUndo ? 2 : 0,
              alreadyPresent: 0,
              unknown: 0,
            },
          });
          const readRows = async () =>
            (await getRecords(table.id, { fieldKeyType: FieldKeyType.Name })).records
              .map((row) => [row.id, row.fields.Name])
              .sort();
          const expected = resetBeforeUndo
            ? []
            : [
                [ids[0], 'A'],
                [ids[1], 'B'],
              ].sort();
          expect(await readRows()).toEqual(expected);
          // A replay of an old event has no live delete transaction.
          await persist(deferred[0], undefined, deferred[2]);
          const restored = await readRows();
          const remainingHeads = await heads().pluck('id');
          const lateSnapshots = await projected().pluck('record_id');
          expect(restored).toEqual(expected);
          expect(remainingHeads).toEqual([]);
          expect(lateSnapshots).toEqual([]);
          process.stdout.write(
            `T8771_PUBLIC_UNDO ${JSON.stringify({
              placement,
              resetBeforeUndo,
              endpoint: 'POST /table/:tableId/undo-redo/undo-stream',
              status: response.status,
              done,
              deletedIds: ids,
              restored,
              remainingHeads: remainingHeads.length,
              lateSnapshots: lateSnapshots.length,
            })}\n`
          );
        } finally {
          projection.mockRestore();
        }
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        if (savedMembers === undefined) delete process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
        else process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = savedMembers;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    }
  );

  // Run [Y6574] on develop with Y6574_CAPTURE_DEVELOP=true, then point
  // Y6574_DEVELOP_LOG at its output on the same runner, databases and rollout.
  // Regular split CI retains the four measurements without mixing runner baselines.
  it.each([
    ['default', 'members'],
    ['default', 'json'],
    ['byodb', 'members'],
    ['byodb', 'json'],
  ] as const)(
    '[Y6574] %s %s times a 20,000-record permanent reset and replays the same receipt',
    async (placement, format) => {
      const schema = placement === 'byodb' ? `byodb_y6574_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Y6574 large reset',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      const savedMembers = process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = String(format === 'members');
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Y6574 reset timing' });
        const table = await createTable(base.id, {
          name: 'Reset all',
          fields: [
            { name: 'Title', type: FieldType.SingleLineText, isPrimary: true },
            { name: 'Num', type: FieldType.Number },
          ],
          records: [],
        });
        const physical = parseDbTableName(table.dbTableName);
        await storage.raw(
          `INSERT INTO ??.?? (??, ??, __id, __created_by, __version)
           SELECT 'row-' || i, i, 'rec' || lpad(i::text, 16, '0'), ?, 1
           FROM generate_series(0, 19999) AS i`,
          [
            physical.schemaName,
            physical.tableName,
            table.fields[0].dbFieldName!,
            table.fields[1].dbFieldName!,
            userId,
          ]
        );
        const headers = { 'X-Window-Id': `win-${table.id}`, [X_CANARY_HEADER]: 'true' };
        const deletion = await axios.get<string>(`/table/${table.id}/selection/delete-stream`, {
          params: { viewId: table.views[0].id, type: 'rows', ranges: '[[0,19999]]' },
          headers,
          responseType: 'text',
        });
        const last = deletion.data
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .at(-1)!;
        expect(JSON.parse(last.slice(6)).data.deletedCount).toBe(20_000);
        const rows = (relation: string) =>
          storage.withSchema(schema).table(relation).where({ table_id: table.id });
        const heads = await rows('table_trash').select('id', 'snapshot');
        expect(heads).toHaveLength(1);
        const [head] = heads;
        expect(head.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT).toBe(format === 'members');
        const markers = () => rows('record_trash').where({ reason: 'deleted' });
        await expect(
          waitForCount(async () => Number((await markers().count({ n: '*' }))[0].n), 20_000)
        ).resolves.toBe(20_000);
        const [members] = await rows('record_trash_member').count({ n: '*' });
        expect(Number(members.n)).toBe(format === 'members' ? 20_000 : 0);
        const key = `reset-${table.id}`;
        const reset = () =>
          axios.delete('/trash/reset-items', {
            params: { resourceType: 'table', resourceId: table.id },
            headers: { ...headers, 'Idempotency-Key': key },
          });
        const start = performance.now();
        const cleared = await reset();
        const elapsedMs = performance.now() - start;
        const sample = {
          placement,
          format,
          forceV2: process.env.FORCE_V2_ALL,
          records: 20_000,
          elapsedMs,
        };
        for (const relation of ['table_trash', 'record_trash_member', 'record_trash']) {
          expect(await rows(relation).first('table_id')).toBeUndefined();
        }
        const captureDevelop = process.env.Y6574_CAPTURE_DEVELOP === 'true';
        // Only pre-ordering revisions lack a response body and replay support.
        if (captureDevelop && cleared.data === '') {
          process.stdout.write(`Y6574_DEVELOP ${JSON.stringify(sample)}\n`);
          return;
        }
        expect(cleared.data.record).toBe(20_000);
        expect((await reset()).data).toEqual(cleared.data);
        const receipts = await rows('record_trash_receipt')
          .where({ action_id: key, deletion_id: head.id, outcome: 'cleared' })
          .orderBy('record_id')
          .pluck('record_id');
        expect(receipts).toEqual(
          Array.from({ length: 20_000 }, (_, i) => `rec${String(i).padStart(16, '0')}`)
        );
        if (captureDevelop) {
          process.stdout.write(`Y6574_DEVELOP ${JSON.stringify(sample)}\n`);
          return;
        }
        process.stdout.write(`Y6574_RESET ${JSON.stringify(sample)}\n`);
        const baselineLog = process.env.Y6574_DEVELOP_LOG;
        if (baselineLog) {
          const times = Array.from(
            fs.readFileSync(baselineLog, 'utf8').matchAll(/Y6574_DEVELOP (\{[^\n]*\})/g),
            (match) => JSON.parse(match[1]) as typeof sample
          ).filter(
            (row) =>
              row.placement === placement &&
              row.format === format &&
              row.forceV2 === sample.forceV2 &&
              row.records === sample.records
          );
          expect(times, 'Expected one matching develop timing').toHaveLength(1);
          const baseline = times[0].elapsedMs;
          expect(baseline).toBeGreaterThan(0);
          process.stdout.write(
            `Y6574_PAIR ${JSON.stringify({ ...sample, baseline, ratio: elapsedMs / baseline })}\n`
          );
          expect(elapsedMs, `${placement}/${format} vs develop ${baseline} ms`).toBeLessThan(
            Math.max(baseline * 2, baseline + 100)
          );
        }
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        if (savedMembers === undefined) delete process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
        else process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = savedMembers;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    },
    240_000
  );

  it.each(['default', 'byodb'] as const)(
    '[Y6532] %s orders undo and reset for 5,000 of 20,000 records',
    async (placement) => {
      const schema = placement === 'byodb' ? `byodb_y6532_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Y6532 large selection',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Y6532 admission order' });
        for (const resetFirst of [false, true]) {
          const table = await createTable(base.id, {
            name: resetFirst ? 'Reset first' : 'Undo first',
            fields: [{ name: 'Title', type: FieldType.SingleLineText, isPrimary: true }],
            records: [{ fields: { Title: '0' } }],
          });
          const physical = parseDbTableName(table.dbTableName);
          const title = table.fields[0].dbFieldName!;
          await storage.raw(
            `INSERT INTO ??.?? (??, __id, __created_by, __version)
             SELECT i::text, 'rec' || lpad(i::text, 16, '0'), ?, 1 FROM generate_series(1, 19999) AS i`,
            [physical.schemaName, physical.tableName, title, userId]
          );
          const readRows = () =>
            storage
              .withSchema(physical.schemaName)
              .table(physical.tableName)
              .select('__id', title)
              .orderBy('__auto_number');
          const original = await readRows();
          expect(original).toHaveLength(20_000);
          const headers = { 'X-Window-Id': `win-${table.id}`, [X_CANARY_HEADER]: 'true' };
          const terminal = (text: string) =>
            JSON.parse(
              text
                .split('\n')
                .filter((line) => line.startsWith('data: {'))
                .at(-1)!
                .slice(6)
            );
          const projector = app.get(V2RecordTrashService);
          const persist = projector.persistDeletedRecords.bind(projector);
          const projected = new Set<string>();
          const projection = vi
            .spyOn(projector, 'persistDeletedRecords')
            .mockImplementation(async (...args) => {
              await persist(...args);
              if (args[0].tableId === table.id) {
                for (const row of args[0].records) projected.add(row.id);
              }
            });
          try {
            const deletion = await axios.get<string>(`/table/${table.id}/selection/delete-stream`, {
              params: { viewId: table.views[0].id, type: 'rows', ranges: '[[0,4999]]' },
              headers,
              responseType: 'text',
            });
            expect(terminal(deletion.data).data.deletedRecordIds).toEqual(
              original.slice(0, 5000).map((row) => row.__id)
            );
            const undoKey = `undo-${table.id}`;
            const undo = () =>
              axios.post<string>(`/table/${table.id}/undo-redo/undo-stream`, undefined, {
                headers: { ...headers, 'Idempotency-Key': undoKey },
                responseType: 'text',
              });
            const resetKey = `reset-${table.id}`;
            const reset = () =>
              axios.delete('/trash/reset-items', {
                params: { resourceType: 'table', resourceId: table.id },
                headers: { 'Idempotency-Key': resetKey, 'X-Window-Id': `reset-window-${table.id}` },
              });
            const container = await app.get(V2ContainerService).getContainerForTable(table.id);
            const store = container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
            const resume = Promise.withResolvers<void>();
            const progress = store.markProgress.bind(store);
            let paused = false;
            const barrier = vi
              .spyOn(store, 'markProgress')
              .mockImplementation(async (scope, token, index) => {
                const committed = await progress(scope, token, index);
                if (
                  !resetFirst &&
                  !paused &&
                  scope.tableId.toString() === table.id &&
                  committed.isOk()
                ) {
                  paused = true;
                  await resume.promise;
                }
                return committed;
              });
            const waitForAction = (db: KnexType, id: string, state: 'running' | 'waiting') =>
              vi.waitFor(
                async () => {
                  const action = await db
                    .withSchema(schema)
                    .table('record_trash_action')
                    .where({ table_id: table.id, id })
                    .first('state');
                  expect(action?.state).toBe(state);
                },
                { timeout: 30_000 }
              );
            const pending: Promise<unknown>[] = [];
            try {
              let undoResponse: string;
              if (resetFirst) {
                // Operation history alone requires metadata cleanup, even without comments.
                const ops = app.get(PrismaService).ops;
                await ops.createMany({
                  data: [original[0], original[5000]].map((row) => ({
                    collection: table.id,
                    docId: row.__id,
                    docType: 'record',
                    version: 1,
                    operation: '{}',
                    createdBy: userId,
                  })),
                });
                const requests = await storage.transaction(async (guard) => {
                  await guard.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
                    recordTrashResetLockKey(table.id),
                  ]);
                  const clearing = reset();
                  pending.push(clearing);
                  await waitForAction(guard, resetKey, 'running');
                  const queued = undo();
                  pending.push(queued);
                  await waitForAction(guard, undoKey, 'waiting');
                  return { clearing, queued };
                });
                expect((await requests.clearing).data.record).toBe(5000);
                undoResponse = (await requests.queued).data;
                expect(
                  await ops.findMany({ where: { collection: table.id }, select: { docId: true } })
                ).toEqual([{ docId: original[5000].__id }]);
                const clearedIds = await storage
                  .withSchema(schema)
                  .table('record_trash_receipt')
                  .where({ table_id: table.id, action_id: resetKey, outcome: 'cleared' })
                  .pluck('record_id');
                expect(clearedIds.sort()).toEqual(
                  original
                    .slice(0, 5000)
                    .map((row) => row.__id)
                    .sort()
                );
                expect(clearedIds).toHaveLength(5000);
              } else {
                const replay = undo();
                pending.push(replay);
                await vi.waitFor(() => expect(paused).toBe(true), { timeout: 30_000 });
                const queued = reset();
                pending.push(queued);
                await waitForAction(storage, resetKey, 'waiting');
                resume.resolve();
                undoResponse = (await replay).data;
                expect((await queued).data.record).toBe(0);
              }
              const done = terminal(undoResponse);
              expect(done).toMatchObject({
                id: 'done',
                engine: 'v2',
                status: resetFirst ? 'unavailable' : 'fulfilled',
                recordRestore: {
                  requested: 5000,
                  restored: resetFirst ? 0 : 5000,
                  permanentlyCleared: resetFirst ? 5000 : 0,
                  alreadyPresent: 0,
                  unknown: 0,
                },
              });
              expect((await reset()).data.record).toBe(done.recordRestore.permanentlyCleared);
              expect(terminal((await undo()).data)).toEqual(done);
              await vi.waitFor(() => expect(projected.size).toBe(5000), { timeout: 30_000 });
              for (const relation of ['table_trash', 'record_trash_member', 'record_trash']) {
                const remaining = await storage
                  .withSchema(schema)
                  .table(relation)
                  .where({ table_id: table.id })
                  .first('table_id');
                expect(remaining).toBeUndefined();
              }
              expect(await readRows()).toEqual(resetFirst ? original.slice(5000) : original);
            } finally {
              resume.resolve();
              await Promise.allSettled(pending);
              barrier.mockRestore();
            }
          } finally {
            projection.mockRestore();
          }
          if (!resetFirst) {
            const deleteAll = () =>
              axios.get<string>(`/table/${table.id}/selection/delete-stream`, {
                params: { viewId: table.views[0].id, type: 'rows', ranges: '[[0,19999]]' },
                headers,
                responseType: 'text',
              });
            expect(terminal((await deleteAll()).data).data.deletedCount).toBe(20_000);
            const restored = await axios.post(`/table/${table.id}/undo-redo/undo`, undefined, {
              headers,
            });
            expect(restored.data.recordRestore.restored).toBe(20_000);
            expect(terminal((await deleteAll()).data).data.deletedCount).toBe(20_000);
            const start = performance.now();
            const cleared = await axios.delete('/trash/reset-items', {
              params: { resourceType: 'table', resourceId: table.id },
            });
            const elapsedMs = performance.now() - start;
            expect(cleared.data.record).toBe(20_000);
            process.stdout.write(`Y6574_AFTER_UNDO ${JSON.stringify({ placement, elapsedMs })}\n`);
          }
        }
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    },
    240_000
  );

  it.each(['default', 'byodb'] as const)(
    '[T8719] %s table reset preserves a restored field and its values over a stale snapshot',
    async (placement) => {
      const schema = placement === 'byodb' ? `byodb_t8719_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'T8719 restored field reset',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'T8719 field trash reset' });
        const table = await createTable(base.id, {
          name: 'Restored field reset',
          fields: [
            { name: 'Name', type: FieldType.SingleLineText, isPrimary: true },
            { name: 'Score', type: FieldType.Number },
          ],
          records: [0, 1, 2].map((score, index) => ({
            fields: { Name: `row-${index}`, Score: score },
          })),
        });
        const score = table.fields.find(({ type }) => type === FieldType.Number)!;
        const trashRows = () =>
          storage
            .withSchema(schema)
            .table('table_trash')
            .where({ table_id: table.id, resource_type: ResourceType.Field });
        const values = async () =>
          (await getRecords(table.id, { fieldKeyType: FieldKeyType.Id })).records
            .map((record) => record.fields[score.id])
            .sort();
        const resetKey = `t8719-reset-${table.id}`;
        const reset = () =>
          axios.delete('/trash/reset-items', {
            params: { resourceType: ResourceType.Table, resourceId: table.id },
            headers: { 'Idempotency-Key': resetKey, 'X-Window-Id': `reset-${table.id}` },
          });

        await deleteField(table.id, score.id);
        const stored = await trashRows().first();
        expect(stored).toBeTruthy();
        expect((await restoreTrash(stored!.id, table.id)).status).toBe(201);
        await storage.withSchema(schema).table('table_trash').where({ id: stored!.id }).delete();
        // Simulate a stale pre-upgrade snapshot left behind after the field was restored.
        await storage.withSchema(schema).table('table_trash').insert(stored!);
        expect(await values()).toEqual([0, 1, 2]);

        const cleared = await reset();
        expect(cleared.data.field).toBe(0);
        await expect(trashRows().where({ id: stored!.id }).first()).resolves.toBeUndefined();
        expect((await getFields(table.id)).data).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: score.id })])
        );
        expect(await values()).toEqual([0, 1, 2]);

        // A newer deletion of the restored field must survive replaying the old reset.
        await deleteField(table.id, score.id);
        const newer = await trashRows().first();
        expect(newer).toBeTruthy();
        const replay = await reset();
        expect(replay.data).toEqual(cleared.data);
        await expect(trashRows().where({ id: newer!.id }).first()).resolves.toBeDefined();
        expect((await restoreTrash(newer!.id, table.id)).status).toBe(201);
        expect(await values()).toEqual([0, 1, 2]);
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(dataDb, schema);
      }
    }
  );

  it.each(['default', 'byodb'] as const)(
    '[Y6572/Y6573] %s retires abandoned requests and restores an upgrade-era deletion',
    async (placement) => {
      const schema =
        placement === 'byodb' ? `byodb_legacy_undo_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Interrupted and pre-upgrade undo',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Recovery' });
        const table = await createTable(base.id, {
          name: 'Legacy delete',
          fields: [{ name: 'Name', type: FieldType.SingleLineText }],
          records: Array.from({ length: 201 }, (_, i) => ({ fields: { Name: `original-${i}` } })),
        });
        const tableId = table.id;
        const headers = { 'X-Window-Id': `legacy-${tableId}`, [X_CANARY_HEADER]: 'true' };
        const ids = table.records.map(({ id }) => id);
        await axios.patch(
          `/table/${tableId}/selection/delete-by-id-stream`,
          { viewId: table.views[0].id, selection: { recordIds: ids } },
          { headers }
        );
        const actions = () => storage.withSchema(schema).table('record_trash_action');
        const scope = {
          table_id: tableId,
          actor_id: userId,
          window_id: 'lost-window',
          lease_until: new Date(0),
        };
        await actions().insert([
          {
            ...scope,
            id: 'lost-owner',
            sequence: -2,
            kind: 'undo',
            state: 'running',
            fence: 'lost-fence',
            result: { requested: 3 },
          },
          {
            ...scope,
            id: 'abandoned-reset',
            sequence: -1,
            kind: 'reset',
            state: 'waiting',
            fence: null,
            result: {},
          },
        ]);
        await storage.withSchema(schema).table('record_trash_receipt').insert({
          table_id: tableId,
          action_id: 'lost-owner',
          deletion_id: 'previous-generation',
          record_id: 'previous-record',
          outcome: 'restored',
        });
        const container = await app.get(V2ContainerService).getContainerForTable(tableId);
        const store = container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
        const readEntry = store.readReservedEntry.bind(store);
        const legacy = vi.spyOn(store, 'readReservedEntry').mockImplementation(async (...args) =>
          (await readEntry(...args)).map((entry) => {
            if (entry.undoCommand.type !== 'RestoreRecords') return entry;
            const payload = { ...entry.undoCommand.payload };
            delete payload.deletionOperationId;
            return { ...entry, undoCommand: { ...entry.undoCommand, payload } };
          })
        );
        try {
          const replay = await axios.post(`/table/${tableId}/undo-redo/undo`, undefined, {
            headers,
            timeout: 15_000,
          });
          expect(replay.data).toMatchObject({
            status: 'fulfilled',
            recordRestore: { requested: 201, restored: 201 },
          });
          expect(
            (await getRecords(tableId, { take: 201 })).records.map(({ id }) => id).sort()
          ).toEqual([...ids].sort());
          expect(
            await actions().where({ table_id: tableId, id: 'lost-owner' }).first('state', 'result')
          ).toMatchObject({
            state: 'finished',
            result: { interruption: 'worker_lost', recordRestore: { restored: 1, unprocessed: 2 } },
          });
          expect(
            await actions().where({ table_id: tableId, id: 'abandoned-reset' }).pluck('state')
          ).toEqual(['failed']);
        } finally {
          legacy.mockRestore();
        }
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    },
    60_000
  );

  it.each(['default', 'byodb'] as const)(
    '[Y6532/e980] %s reset retires a revoked partial undo at its own cutoff',
    async (placement) => {
      const schema = placement === 'byodb' ? `byodb_e980_${Date.now().toString(36)}` : 'public';
      const storage = placement === 'byodb' ? dataDb : defaultDataDb;
      const space = await createSpace({
        name: 'Interrupted undo',
        ...(placement === 'byodb'
          ? {
              dataDb: {
                mode: 'byodb',
                url: byodbDataDatabaseUrl!,
                targetMode: 'initialize-empty',
                internalSchema: schema,
              },
            }
          : {}),
      });
      const savedCanary = process.env.ENABLE_CANARY_FEATURE;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      try {
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: { enabled: true, spaceIds: [space.id] },
        });
        const base = await createBase({ spaceId: space.id, name: 'Undo cutoff' });
        const email = `e980-${placement}-${base.id.toLowerCase()}@example.test`;
        const issuer = await createNewUserAxios({ email, password: 'Synthetic-e980-7' });
        await emailSpaceInvitation({
          spaceId: space.id,
          emailSpaceInvitationRo: { emails: [email], role: 'editor' },
        });
        const tokenClient = createAxios();
        tokenClient.defaults.baseURL = axios.defaults.baseURL;
        const table = await createTable(base.id, {
          name: 'Rows',
          fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
          records: Array.from({ length: 202 }, (_, i) => ({ fields: { Name: `row-${i}` } })),
        });
        const token = (
          await issuer.post<CreateAccessTokenVo>('/access-token', {
            name: 'Restore only',
            baseIds: [base.id],
            scopes: ['table|read', 'record|read', 'record|create'],
            expiredTime: new Date(Date.now() + 86400000).toISOString(),
          })
        ).data;
        try {
          const ids = table.records.map((r) => r.id);
          const headers = { 'X-Window-Id': `undo-${table.id}`, [X_CANARY_HEADER]: 'true' };
          const path = `/table/${table.id}`;
          await issuer.patch(
            `${path}/selection/delete-by-id-stream`,
            { viewId: table.views[0].id, selection: { recordIds: ids.slice(0, 201) } },
            { headers }
          );
          const container = await app.get(V2ContainerService).getContainerForTable(table.id);
          const store = container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
          const mark = store.markProgress.bind(store);
          const checkpoint = vi
            .spyOn(store, 'markProgress')
            .mockImplementation(async (scope, lease, index) => {
              const result = await mark(scope, lease, index);
              if (scope.tableId.toString() === table.id && result.isOk())
                throw new Error('Simulated worker loss after committed batch');
              return result;
            });
          const undoKey = `undo-key-${table.id}`;
          const resetKey = `reset-key-${table.id}`;
          const resetParams = {
            params: { resourceType: 'table', resourceId: table.id },
            headers: { 'Idempotency-Key': resetKey },
          };
          const undoHeaders = { ...headers, 'Idempotency-Key': undoKey };
          try {
            const first = await tokenClient.post(`${path}/undo-redo/undo`, undefined, {
              headers: { ...undoHeaders, Cookie: '', Authorization: `Bearer ${token.token}` },
            });
            expect(first.data.status).toBe('failed');
          } finally {
            checkpoint.mockRestore();
          }
          const receipts = () =>
            storage
              .withSchema(schema)
              .table('record_trash_receipt')
              .where({ table_id: table.id, action_id: undoKey, outcome: 'restored' });
          const restoredIds: string[] = await receipts().pluck('record_id');
          expect(restoredIds.length).toBeGreaterThan(0);
          expect(restoredIds.length).toBeLessThan(201);
          const denied = await tokenClient.delete('/trash/reset-items', {
            ...resetParams,
            headers: { ...resetParams.headers, Cookie: '', Authorization: `Bearer ${token.token}` },
            validateStatus: () => true,
          });
          expect(denied.status).toBe(403);
          const queuedToken = (
            await createAccessToken({
              name: 'Queued reset',
              baseIds: [base.id],
              scopes: ['table|read', 'table|trash_reset'],
              expiredTime: new Date(Date.now() + 86400000).toISOString(),
            })
          ).data;
          const deniedKey = `queued-${table.id}`;
          const rejectedReset = tokenClient.delete('/trash/reset-items', {
            params: resetParams.params,
            headers: { 'Idempotency-Key': deniedKey, Authorization: `Bearer ${queuedToken.token}` },
            validateStatus: () => true,
          });
          await vi.waitFor(
            async () =>
              expect(
                await storage
                  .withSchema(schema)
                  .table('record_trash_action')
                  .where({ table_id: table.id, id: deniedKey })
                  .pluck('state')
              ).toEqual(['waiting']),
            { timeout: 5000 }
          );
          const changedCredential = await axios.delete('/trash/reset-items', {
            params: resetParams.params,
            headers: { 'Idempotency-Key': deniedKey },
            validateStatus: () => true,
          });
          expect(changedCredential.status).toBe(403);
          const reset = axios.delete('/trash/reset-items', resetParams);
          const laterHeaders = { ...headers, 'X-Window-Id': `later-${table.id}` };
          try {
            await vi.waitFor(
              async () =>
                expect(
                  await storage
                    .withSchema(schema)
                    .table('record_trash_action')
                    .where({ table_id: table.id, id: resetKey })
                    .pluck('state')
                ).toEqual(['waiting']),
              { timeout: 5000 }
            );
            await deleteAccessToken(queuedToken.id);
            await axios.delete(`${path}/record/${ids[201]}`, { headers: laterHeaders });
          } finally {
            await app.get(PrismaService).accessToken.update({
              where: { id: token.id },
              data:
                placement === 'default'
                  ? { expiredTime: new Date(0) }
                  : { scopes: JSON.stringify(['table|read', 'record|read']) },
            });
          }
          expect((await rejectedReset).status).toBe(403);
          const rejected = await storage
            .withSchema(schema)
            .table('record_trash_action')
            .where({ table_id: table.id, id: deniedKey })
            .first('state', 'result');
          expect(rejected).toMatchObject({
            state: 'failed',
            result: { reason: 'authorization_lost' },
          });
          expect(
            await storage
              .withSchema(schema)
              .table('record_trash_receipt')
              .where({ table_id: table.id, action_id: deniedKey, outcome: 'cleared' })
              .pluck('record_id')
          ).toEqual([]);
          const cleared = (await reset).data;
          expect(cleared.record).toBe(201 - restoredIds.length);
          expect((await axios.delete('/trash/reset-items', resetParams)).data).toEqual(cleared);
          const partial = (
            await issuer.post(`${path}/undo-redo/undo`, undefined, { headers: undoHeaders })
          ).data;
          expect(partial).toMatchObject({
            status: 'partial',
            interruption: 'authorization_lost',
            recordRestore: {
              requested: 201,
              restored: restoredIds.length,
              unprocessed: 201 - restoredIds.length,
              permanentlyCleared: 0,
            },
          });
          expect(
            (await issuer.post(`${path}/undo-redo/undo`, undefined, { headers: undoHeaders })).data
          ).toEqual(partial);
          process.stdout.write(
            `E980_RECEIPT ${JSON.stringify({ placement, restored: restoredIds.length, remaining: 201 - restoredIds.length, cleared: cleared.record, interrupted: partial.interruption, refusedReset: rejected.state, laterRestored: ids[201] })}\n`
          );
          expect(
            (await getRecords(table.id, { take: 202 })).records.map((r) => r.id).sort()
          ).toEqual([...restoredIds].sort());
          expect(
            (await axios.post(`${path}/undo-redo/undo`, undefined, { headers: laterHeaders })).data
              .recordRestore.restored
          ).toBe(1);
          expect(
            (await getRecords(table.id, { take: 202 })).records.map((r) => r.id).sort()
          ).toEqual([...restoredIds, ids[201]].sort());
        } finally {
          await issuer.delete(`/access-token/${token.id}`);
        }
        const pageTable = await createTable(base.id, {
          name: 'Partial reset receipts',
          fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
          records: Array.from({ length: 501 }, (_, index) => ({
            fields: { Name: `page-${index}` },
          })),
        });
        const pageId = pageTable.id;
        const pageWindow = `page-${pageId}`;
        const pageHeaders = { 'X-Window-Id': pageWindow, [X_CANARY_HEADER]: 'true' };
        const meta = app.get(PrismaService);
        const metadata = pageTable.records.map(({ id: recordId }) => ({
          tableId: pageId,
          recordId,
          createdBy: userId,
        }));
        await meta.comment.createMany({
          data: metadata.map((row) => ({ ...row, content: row.recordId })),
        });
        await meta.commentSubscription.createMany({ data: metadata });
        await axios.patch(
          `/table/${pageId}/selection/delete-by-id-stream`,
          {
            viewId: pageTable.views[0].id,
            selection: { recordIds: pageTable.records.map((row) => row.id) },
          },
          { headers: pageHeaders }
        );
        const pageMarkers = () =>
          storage
            .withSchema(schema)
            .table('record_trash')
            .where({ table_id: pageId, reason: 'deleted' });
        await expect(
          waitForCount(async () => Number((await pageMarkers().count({ n: '*' }))[0].n), 501)
        ).resolves.toBe(501);
        // A projection can hold the head after the reset has been admitted. Revoke
        // the grant while PostgreSQL is blocking the reset, not before its request.
        const blockedToken = (
          await createAccessToken({
            name: 'Reset waiting for the head',
            baseIds: [base.id],
            scopes: ['table|read', 'table|trash_reset'],
            expiredTime: new Date(Date.now() + 86400000).toISOString(),
          })
        ).data;
        const blockedKey = `blocked-${pageId}`;
        const { request, waiters } = await storage.transaction(async (guard) => {
          await guard.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
            recordTrashResetLockKey(pageId),
          ]);
          const request = tokenClient.delete('/trash/reset-items', {
            params: { resourceType: 'table', resourceId: pageId },
            headers: {
              'Idempotency-Key': blockedKey,
              Authorization: `Bearer ${blockedToken.token}`,
            },
            validateStatus: () => true,
          });
          const waiters = await waitForAtLeast(async () => {
            const [row] = await rawRows<{ count: number }>(
              guard,
              `SELECT count(*)::int AS count FROM pg_locks
               WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                 AND (classid::bigint << 32 | objid::bigint) = hashtextextended(?, 0)`,
              [recordTrashResetLockKey(pageId)]
            );
            return row.count;
          }, 1);
          await meta.accessToken.update({
            where: { id: blockedToken.id },
            data: { expiredTime: new Date(0) },
          });
          return { request, waiters };
        });
        expect((await request).status).toBe(403);
        expect(waiters).toBe(1);
        expect(
          await storage
            .withSchema(schema)
            .table('record_trash_receipt')
            .where({ table_id: pageId, action_id: blockedKey, outcome: 'cleared' })
            .first('record_id')
        ).toBeUndefined();
        expect(Number((await pageMarkers().count({ n: '*' }))[0].n)).toBe(501);
        expect(await meta.comment.count({ where: { tableId: pageId } })).toBe(501);
        expect(await meta.commentSubscription.count({ where: { tableId: pageId } })).toBe(501);
        await deleteAccessToken(blockedToken.id);
        const resetToken = (
          await createAccessToken({
            name: 'Page reset',
            baseIds: [base.id],
            scopes: ['table|read', 'table|trash_reset'],
            expiredTime: new Date(Date.now() + 86400000).toISOString(),
          })
        ).data;
        const pageKey = `page-key-${pageId}`;
        const pageParams = { resourceType: 'table', resourceId: pageId };
        const permission = app.get(PermissionService);
        const fingerprint = permission.undoCredentialFingerprint.bind(permission);
        const pageReceipts = () =>
          storage
            .withSchema(schema)
            .table('record_trash_receipt')
            .where({ table_id: pageId, action_id: pageKey, outcome: 'cleared' });
        const expiry = vi
          .spyOn(permission, 'undoCredentialFingerprint')
          .mockImplementation(async (actor, tid) => {
            if (
              tid === resetToken.id &&
              Number((await pageReceipts().count({ n: '*' }))[0].n) >= 500
            ) {
              await app
                .get(PrismaService)
                .accessToken.update({ where: { id: tid }, data: { expiredTime: new Date(0) } });
            }
            return fingerprint(actor, tid);
          });
        try {
          const partialReset = (
            await tokenClient.delete('/trash/reset-items', {
              params: pageParams,
              headers: { 'Idempotency-Key': pageKey, Authorization: `Bearer ${resetToken.token}` },
            })
          ).data;
          expect(partialReset).toMatchObject({ record: 500, reason: 'authorization_lost' });
          const replay = await axios.delete('/trash/reset-items', {
            params: pageParams,
            headers: { 'Idempotency-Key': pageKey },
          });
          expect(replay.data).toEqual(partialReset);
          const clearedIds = new Set(await pageReceipts().pluck('record_id'));
          const survivors = pageTable.records.filter((row) => !clearedIds.has(row.id));
          expect(survivors).toHaveLength(1);
          expect(await pageMarkers().pluck('record_id')).toEqual([survivors[0].id]);
          expect(
            await meta.comment.findMany({
              where: { tableId: pageId },
              select: { recordId: true, content: true },
            })
          ).toEqual([{ recordId: survivors[0].id, content: survivors[0].id }]);
          expect(
            await meta.commentSubscription.findMany({
              where: { tableId: pageId },
              select: { recordId: true },
            })
          ).toEqual([{ recordId: survivors[0].id }]);
          const recovered = await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, {
            headers: pageHeaders,
          });
          expect(recovered.data.recordRestore).toMatchObject({
            requested: 501,
            restored: 1,
            permanentlyCleared: 500,
          });
          expect((await getRecords(pageId, { take: 501 })).records.map((r) => r.id)).toEqual([
            survivors[0].id,
          ]);
          const readyId = survivors[0].id;
          const readyHeaders = { ...pageHeaders, 'Idempotency-Key': `ready-${pageId}` };
          await axios.delete(`/table/${pageId}/record/${readyId}`, { headers: pageHeaders });
          const readyToken = (
            await createAccessToken({
              name: 'Ready undo',
              baseIds: [base.id],
              scopes: ['table|read', 'record|create'],
              expiredTime: new Date(Date.now() + 86400000).toISOString(),
            })
          ).data;
          const readyContainer = await app.get(V2ContainerService).getContainerForTable(pageId);
          const readyStore = readyContainer.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
          const commitCursor = readyStore.commit.bind(readyStore);
          const afterCursor = vi
            .spyOn(readyStore, 'commit')
            .mockImplementation(async (scope, reservation) => {
              const committed = await commitCursor(scope, reservation);
              if (scope.tableId.toString() === pageId && committed.isOk())
                throw new Error('Interrupted after cursor commit');
              return committed;
            });
          try {
            const stalled = await tokenClient.post(`/table/${pageId}/undo-redo/undo`, undefined, {
              headers: { ...readyHeaders, Authorization: `Bearer ${readyToken.token}` },
            });
            expect(stalled.data.status).toBe('failed');
          } finally {
            afterCursor.mockRestore();
            await deleteAccessToken(readyToken.id);
          }
          const terminal = (
            await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, {
              headers: readyHeaders,
            })
          ).data;
          expect(terminal).toMatchObject({
            status: 'fulfilled',
            recordRestore: { requested: 1, restored: 1 },
          });
          expect(terminal.interruption).toBeUndefined();
          expect(
            (
              await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                headers: readyHeaders,
              })
            ).data
          ).toEqual(terminal);
          expect((await getRecords(pageId, { take: 501 })).records.map((r) => r.id)).toEqual([
            readyId,
          ]);
          const earlier = (await createRecords(pageId, { records: [{ fields: {} }] })).records[0]
            .id;
          await axios.delete(`/table/${pageId}/record/${earlier}`, { headers: pageHeaders });
          await axios.delete(`/table/${pageId}/record/${readyId}`, { headers: pageHeaders });
          const beforeHeaders = { ...pageHeaders, 'Idempotency-Key': `before-${pageId}` };
          const beforeCursor = vi.spyOn(readyStore, 'commit').mockImplementationOnce(async () => {
            throw new Error('Interrupted before cursor commit');
          });
          try {
            expect(
              (
                await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                  headers: beforeHeaders,
                })
              ).data.status
            ).toBe('failed');
          } finally {
            beforeCursor.mockRestore();
          }
          const resume = () =>
            axios.post(`/table/${pageId}/undo-redo/undo`, undefined, { headers: beforeHeaders });
          const resumed = (await resume()).data;
          expect(resumed).toMatchObject({
            status: 'fulfilled',
            recordRestore: { requested: 1, restored: 1 },
          });
          expect((await resume()).data).toEqual(resumed);
          expect((await getRecords(pageId, { take: 501 })).records.map((r) => r.id)).toEqual([
            readyId,
          ]);
          await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, { headers: pageHeaders });
          expect((await getRecords(pageId, { take: 501 })).records.map((r) => r.id).sort()).toEqual(
            [earlier, readyId].sort()
          );
          const batch = await createRecords(pageId, {
            records: Array.from({ length: 201 }, () => ({ fields: {} })),
          });
          await axios.patch(
            `/table/${pageId}/selection/delete-by-id-stream`,
            {
              viewId: pageTable.views[0].id,
              selection: { recordIds: batch.records.map((r) => r.id) },
            },
            { headers: pageHeaders }
          );
          const batchToken = (
            await createAccessToken({
              name: 'Partial undo',
              baseIds: [base.id],
              scopes: ['table|read', 'record|create'],
              expiredTime: new Date(Date.now() + 86400000).toISOString(),
            })
          ).data;
          const markProgress = readyStore.markProgress.bind(readyStore);
          const revoke = vi
            .spyOn(readyStore, 'markProgress')
            .mockImplementation(async (scope, lease, index) => {
              const result = await markProgress(scope, lease, index);
              if (scope.tableId.toString() === pageId && result.isOk()) {
                await meta.accessToken.update({
                  where: { id: batchToken.id },
                  data: { expiredTime: new Date(0) },
                });
              }
              return result;
            });
          const partialKey = `live-partial-${pageId}`;
          const partialHeaders = { ...pageHeaders, 'Idempotency-Key': partialKey };
          try {
            const first = (
              await tokenClient.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                headers: { ...partialHeaders, Authorization: `Bearer ${batchToken.token}` },
              })
            ).data;
            const persisted = await storage
              .withSchema(schema)
              .table('record_trash_action')
              .where({ table_id: pageId, id: partialKey })
              .first('state', 'result');
            expect(first).toMatchObject({
              status: 'partial',
              interruption: 'authorization_lost',
              recordRestore: { requested: 201 },
            });
            expect(first.recordRestore.restored).toBeGreaterThan(0);
            expect(first.recordRestore.unprocessed).toBe(201 - first.recordRestore.restored);
            expect(first.recordRestore.unprocessed).toBeGreaterThan(0);
            expect(persisted).toMatchObject({
              state: 'finished',
              result: { interruption: first.interruption, recordRestore: first.recordRestore },
            });
            expect(
              (
                await axios.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                  headers: partialHeaders,
                })
              ).data
            ).toEqual(first);
          } finally {
            revoke.mockRestore();
            await deleteAccessToken(batchToken.id);
          }
          for (const fault of [
            'expired-history',
            'missing-entry',
            'replacement-history',
            'legacy-permission',
          ] as const) {
            const rows = await createRecords(pageId, {
              records: Array.from({ length: 201 }, () => ({ fields: {} })),
            });
            const ids = rows.records.map((r) => r.id);
            const windowId = `${fault}-${pageId}`;
            const faultHeaders = { ...pageHeaders, 'X-Window-Id': windowId };
            const key = `undo-${windowId}`;
            const retryHeaders = { ...faultHeaders, 'Idempotency-Key': key };
            await issuer.patch(
              `/table/${pageId}/selection/delete-by-id-stream`,
              { viewId: pageTable.views[0].id, selection: { recordIds: ids } },
              { headers: faultHeaders }
            );
            const crash = vi
              .spyOn(readyStore, 'markProgress')
              .mockImplementationOnce(async (scope, lease, index) => {
                (await markProgress(scope, lease, index))._unsafeUnwrap();
                throw new Error('Worker stopped after committed records');
              });
            try {
              expect(
                (
                  await issuer.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                    headers: retryHeaders,
                  })
                ).data.status
              ).toBe('failed');
            } finally {
              crash.mockRestore();
            }
            const action = () =>
              storage
                .withSchema(schema)
                .table('record_trash_action')
                .where({ table_id: pageId, id: key });
            const committed: string[] = await storage
              .withSchema(schema)
              .table('record_trash_receipt')
              .where({ table_id: pageId, action_id: key, outcome: 'restored' })
              .pluck('record_id');
            expect(committed.length).toBeGreaterThan(0);
            expect(committed.length).toBeLessThan(ids.length);
            const savedAction = await action().first('actor_id', 'result');
            const cacheKey = `v2:undo-redo:${savedAction.actor_id}:${pageId}:${windowId}`;
            const cache = app.get(CacheService).getKeyv();
            let replacementIds: string[] | undefined;
            if (fault === 'missing-entry') {
              // The reservation and its revision survive the loss of the first entry payload.
              expect(await cache.delete(`${cacheKey}:entry:1`)).toBe(true);
              const retained = await readyStore.readHistoryVersion!({
                actorId: ActorId.create(savedAction.actor_id)._unsafeUnwrap(),
                tableId: TableId.create(pageId)._unsafeUnwrap(),
                windowId,
              });
              expect(retained._unsafeUnwrap()).toEqual({
                revision: savedAction.result.revision,
                generation: savedAction.result.generation,
              });
            } else if (fault === 'expired-history' || fault === 'replacement-history') {
              expect(await cache.delete(cacheKey)).toBe(true);
              if (fault === 'replacement-history') {
                const fresh = await createRecords(pageId, {
                  records: Array.from({ length: ids.length }, () => ({ fields: {} })),
                });
                const newIds = fresh.records.map((r) => r.id);
                replacementIds = newIds;
                await issuer.patch(
                  `/table/${pageId}/selection/delete-by-id-stream`,
                  { viewId: pageTable.views[0].id, selection: { recordIds: newIds } },
                  { headers: faultHeaders }
                );
                const current = await readyStore.readHistoryVersion!({
                  actorId: ActorId.create(savedAction.actor_id)._unsafeUnwrap(),
                  tableId: TableId.create(pageId)._unsafeUnwrap(),
                  windowId,
                });
                expect(current._unsafeUnwrap().revision).toBe(savedAction.result.revision);
                expect(current._unsafeUnwrap().generation).not.toBe(savedAction.result.generation);
              }
            } else {
              await action().update({ result: storage.raw("result - 'required'") });
              const grant = { resourceId: space.id, principalId: savedAction.actor_id };
              expect(
                (await meta.collaborator.updateMany({ where: grant, data: { roleName: 'viewer' } }))
                  .count
              ).toBe(1);
              try {
                await axios.delete('/trash/reset-items', {
                  params: pageParams,
                  headers: { 'Idempotency-Key': `clear-${windowId}` },
                  timeout: 10_000,
                });
                expect((await action().first('state')).state).toBe('finished');
              } finally {
                await meta.collaborator.updateMany({ where: grant, data: { roleName: 'editor' } });
              }
            }
            const retry = async () =>
              (
                await issuer.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                  headers: retryHeaders,
                })
              ).data;
            const receipt = await retry();
            expect(receipt).toMatchObject({
              status: 'partial',
              interruption:
                fault === 'legacy-permission' ? 'authorization_lost' : 'history_unavailable',
              recordRestore: {
                requested: ids.length,
                restored: committed.length,
                unprocessed: ids.length - committed.length,
              },
            });
            expect(await retry()).toEqual(receipt);
            const rowIds = new Set(ids);
            expect(
              (await getRecords(pageId, { take: 1000 })).records
                .map((r) => r.id)
                .filter((id) => rowIds.has(id))
                .sort()
            ).toEqual(committed.sort());
            if (replacementIds) {
              const wanted = new Set(replacementIds);
              const live = async () =>
                (await getRecords(pageId, { take: 1000 })).records
                  .map((r) => r.id)
                  .filter((id) => wanted.has(id))
                  .sort();
              expect(await live()).toEqual([]);
              const freshUndo = await issuer.post(`/table/${pageId}/undo-redo/undo`, undefined, {
                headers: { ...faultHeaders, 'Idempotency-Key': `fresh-${windowId}` },
              });
              expect(freshUndo.data.recordRestore).toMatchObject({
                requested: ids.length,
                restored: ids.length,
              });
              expect(await live()).toEqual([...replacementIds].sort());
            }
          }
        } finally {
          expiry.mockRestore();
          await deleteAccessToken(resetToken.id);
        }
      } finally {
        if (savedCanary === undefined) delete process.env.ENABLE_CANARY_FEATURE;
        else process.env.ENABLE_CANARY_FEATURE = savedCanary;
        await updateSetting({ [SettingKey.CANARY_CONFIG]: { enabled: false, spaceIds: [] } });
        await permanentDeleteSpace(space.id);
        if (placement === 'byodb') await safeDropSchema(storage, schema);
      }
    }
  );

  it.each(['legacy', 'members'] as const)(
    'restores partly projected %s BYODB trash and accepts late projection on retry',
    async (format) => {
      const restoreInternalSchema = `byodb_restore_v2_${Date.now().toString(36)}`;
      const savedMemberFlag = process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
      process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = String(format === 'members');
      const previousEnableCanaryFeature = process.env.ENABLE_CANARY_FEATURE;
      process.env.ENABLE_CANARY_FEATURE = 'true';
      let restoreSpaceId: string | undefined;
      let restoreBaseId: string | undefined;
      let restoreTableId: string | undefined;

      try {
        const restoreSpace = await createSpace({
          name: 'BYODB V2 record trash restore e2e',
          dataDb: {
            mode: 'byodb',
            url: byodbDataDatabaseUrl!,
            targetMode: 'initialize-empty',
            internalSchema: restoreInternalSchema,
          },
        });
        restoreSpaceId = restoreSpace.id;
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: true,
            spaceIds: [restoreSpace.id],
          },
        });

        const restoreBase = await createBase({
          spaceId: restoreSpace.id,
          name: 'BYODB V2 record trash restore base',
        });
        restoreBaseId = restoreBase.id;
        const restoreTable = await createTable(restoreBase.id, {
          name: 'BYODB V2 record trash restore table',
          fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
          records: ['first', 'late', 'also late'].map((Name) => ({ fields: { Name } })),
        });
        restoreTableId = restoreTable.id;
        // This test owns its private internal schema. Exercise a real pre-migration catalog.
        if (format === 'legacy')
          await dataDb.raw(`DROP TABLE ${quoteIdent(restoreInternalSchema)}.record_trash_member`);
        const recordId = restoreTable.records[0]!.id;

        const deletedIds = restoreTable.records.map((row) => row.id);
        await deleteRecords(restoreTable.id, deletedIds);
        await expect(
          waitForCount(
            () =>
              countRows(
                dataDb,
                restoreInternalSchema,
                'table_trash',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('resource_type')} = ?`,
                [restoreTable.id, ResourceType.Record]
              ),
            1
          )
        ).resolves.toBe(1);
        await expect(
          waitForCount(
            () =>
              countRows(
                dataDb,
                restoreInternalSchema,
                'record_trash',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [restoreTable.id, recordId]
              ),
            1
          )
        ).resolves.toBe(1);
        await expect(
          countRows(
            metaDb,
            'public',
            'record_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [restoreTable.id, recordId]
          )
        ).resolves.toBe(0);

        const trash = await getTrashItems({
          resourceId: restoreTable.id,
          resourceType: ResourceType.Table,
        });
        const recordTrashItem = trash.data.trashItems.find(
          (item) =>
            item.resourceType === ResourceType.Record &&
            'resourceIds' in item &&
            item.resourceIds.includes(recordId)
        );
        expect(recordTrashItem).toBeDefined();

        const op = recordTrashItem!.id;
        const snapshots = () =>
          dataDb
            .withSchema(restoreInternalSchema)
            .table('record_trash')
            .where('table_id', restoreTable.id);
        await expect(
          waitForCount(async () => Number((await snapshots().count({ count: '*' }))[0].count), 3)
        ).resolves.toBe(3);
        const page = await getTrashItemRecords(op, { tableId: restoreTable.id, take: 1 });
        const next = await getTrashItemRecords(op, {
          tableId: restoreTable.id,
          take: 1,
          cursor: page.data.nextCursor!,
        });
        expect(next.data.items[0].recordId).not.toBe(page.data.items[0].recordId);
        const originalSnapshots = (await snapshots().select('snapshot')).map((row) =>
          JSON.parse(row.snapshot)
        );
        const delayed = await snapshots()
          .whereIn('record_id', deletedIds.slice(1))
          .delete()
          .returning('*');
        expect(delayed).toHaveLength(2);
        expect((await restoreTrash(op, restoreTable.id)).status).toBe(201);
        const header = await dataDb
          .withSchema(restoreInternalSchema)
          .table('table_trash')
          .where({ id: op })
          .first('snapshot');
        const pending =
          format === 'members'
            ? await dataDb
                .withSchema(restoreInternalSchema)
                .table('record_trash_member')
                .where({ operation_id: op })
                .pluck('record_id')
            : JSON.parse(header.snapshot);
        expect([...pending].sort()).toEqual(deletedIds.slice(1).sort());
        await app.get(V2RecordTrashService).persistDeletedRecords(
          {
            tableId: restoreTable.id,
            operationId: op,
            userId: globalThis.testConfig.userId,
            records: originalSnapshots,
            windowId: 'y5901',
          },
          undefined,
          { fillExistingMarkers: true, matchOperationIdOnly: true }
        );
        expect((await snapshots().pluck('record_id')).sort()).toEqual(deletedIds.slice(1).sort());
        const restored = await restoreTrash(op, restoreTable.id);
        expect((await getRecords(restoreTable.id)).records.map((row) => row.id).sort()).toEqual(
          deletedIds.sort()
        );
        expect(restored.status).toBe(201);
        expect(restored.headers[X_TEABLE_V2_HEADER]).toBe('true');

        await expect(
          waitForCount(
            () =>
              countRows(
                dataDb,
                restoreInternalSchema,
                'record_trash',
                `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
                [restoreTable.id, recordId]
              ),
            0
          )
        ).resolves.toBe(0);
        await expect(
          countDbTableRowsWhere(dataDb, restoreTable.dbTableName, `${quoteIdent('__id')} = ?`, [
            recordId,
          ])
        ).resolves.toBe(1);
        await expect(
          countDbTableRowsWhere(metaDb, restoreTable.dbTableName, `${quoteIdent('__id')} = ?`, [
            recordId,
          ])
        ).resolves.toBe(0);
      } finally {
        if (savedMemberFlag === undefined) delete process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES;
        else process.env.TEABLE_RECORD_TRASH_MEMBER_WRITES = savedMemberFlag;
        if (previousEnableCanaryFeature === undefined) {
          delete process.env.ENABLE_CANARY_FEATURE;
        } else {
          process.env.ENABLE_CANARY_FEATURE = previousEnableCanaryFeature;
        }
        await updateSetting({
          [SettingKey.CANARY_CONFIG]: {
            enabled: false,
            spaceIds: [],
          },
        }).catch(() => undefined);
        if (restoreBaseId && restoreTableId) {
          await permanentDeleteTable(restoreBaseId, restoreTableId).catch(() => undefined);
        }
        if (restoreBaseId) {
          await permanentDeleteBase(restoreBaseId).catch(() => undefined);
        }
        if (restoreSpaceId) {
          await permanentDeleteSpace(restoreSpaceId).catch(() => undefined);
        }
        await safeDropSchema(dataDb, restoreBaseId);
        await safeDropSchema(defaultDataDb, restoreBaseId);
        await safeDropSchema(metaDb, restoreBaseId);
        await safeDropSchema(dataDb, restoreInternalSchema);
        await safeDropSchema(metaDb, restoreInternalSchema);
      }
    }
  );

  const assertMetaPlaneRows = async (
    targetSpaceId: string,
    targetBaseId: string,
    mainTable: ITableFullVo,
    foreignTable: ITableFullVo,
    linkFieldId: string
  ) => {
    await expect(
      countRows(metaDb, 'public', 'space', `${quoteIdent('id')} = ?`, [targetSpaceId])
    ).resolves.toBe(1);
    await expect(
      countRows(dataDb, 'public', 'space', `${quoteIdent('id')} = ?`, [targetSpaceId])
    ).resolves.toBe(0);

    await expect(
      countRows(metaDb, 'public', 'space_data_db_binding', `${quoteIdent('space_id')} = ?`, [
        targetSpaceId,
      ])
    ).resolves.toBe(1);
    await expect(
      countRows(dataDb, 'public', 'space_data_db_binding', `${quoteIdent('space_id')} = ?`, [
        targetSpaceId,
      ])
    ).resolves.toBe(0);

    await expect(
      countRows(metaDb, 'public', 'base', `${quoteIdent('id')} = ?`, [targetBaseId])
    ).resolves.toBe(1);
    await expect(
      countRows(dataDb, 'public', 'base', `${quoteIdent('id')} = ?`, [targetBaseId])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'table_meta', `${quoteIdent('base_id')} = ?`, [targetBaseId])
    ).resolves.toBeGreaterThanOrEqual(2);
    await expect(
      countRows(dataDb, 'public', 'table_meta', `${quoteIdent('base_id')} = ?`, [targetBaseId])
    ).resolves.toBe(0);

    await expect(
      countRows(metaDb, 'public', 'field', `${quoteIdent('table_id')} IN (?, ?)`, [
        mainTable.id,
        foreignTable.id,
      ])
    ).resolves.toBeGreaterThanOrEqual(3);
    await expect(
      countRows(dataDb, 'public', 'field', `${quoteIdent('table_id')} IN (?, ?)`, [
        mainTable.id,
        foreignTable.id,
      ])
    ).resolves.toBe(0);

    const selectFields = await rawRows<{ options: string | Record<string, unknown> | null }>(
      metaDb,
      `
        SELECT options
        FROM public.field
        WHERE table_id = ? AND type = ?
      `,
      [mainTable.id, FieldType.SingleSelect]
    );
    expect(selectFields).toHaveLength(1);
    const selectOptions =
      typeof selectFields[0]?.options === 'string'
        ? JSON.parse(selectFields[0].options)
        : selectFields[0]?.options;
    expect(selectOptions).toMatchObject({
      choices: [
        expect.objectContaining({ name: 'Todo' }),
        expect.objectContaining({ name: 'Done' }),
      ],
    });

    await expect(
      countRows(metaDb, 'public', 'view', `${quoteIdent('table_id')} IN (?, ?)`, [
        mainTable.id,
        foreignTable.id,
      ])
    ).resolves.toBeGreaterThanOrEqual(2);
    await expect(
      countRows(dataDb, 'public', 'view', `${quoteIdent('table_id')} IN (?, ?)`, [
        mainTable.id,
        foreignTable.id,
      ])
    ).resolves.toBe(0);

    await expect(
      countRows(
        metaDb,
        'public',
        'reference',
        `${quoteIdent('from_field_id')} = ? OR ${quoteIdent('to_field_id')} = ?`,
        [linkFieldId, linkFieldId]
      )
    ).resolves.toBeGreaterThan(0);
    await expect(
      countRows(
        dataDb,
        'public',
        'reference',
        `${quoteIdent('from_field_id')} = ? OR ${quoteIdent('to_field_id')} = ?`,
        [linkFieldId, linkFieldId]
      )
    ).resolves.toBe(0);
  };

  const assertSchemaOperationsReady = async (
    targetBaseId: string,
    mainTableId: string,
    foreignTableId: string
  ) => {
    const tableIdsPredicate = `${quoteIdent('base_id')} = ? AND ${quoteIdent(
      'table_id'
    )} IN (?, ?)`;
    const tableIdsParams = [targetBaseId, mainTableId, foreignTableId];

    await expect(
      countRows(
        metaDb,
        'public',
        'schema_operation',
        `${tableIdsPredicate} AND ${quoteIdent('type')} = ? AND ${quoteIdent('status')} = ?`,
        [...tableIdsParams, 'table.create', 'ready']
      )
    ).resolves.toBe(2);
    await expect(
      countRows(
        metaDb,
        'public',
        'schema_operation',
        `${tableIdsPredicate} AND ${quoteIdent('type')} = ? AND ${quoteIdent('status')} = ?`,
        [...tableIdsParams, 'table.update', 'ready']
      )
    ).resolves.toBe(2);
    await expect(
      countRows(
        metaDb,
        'public',
        'schema_operation',
        `${tableIdsPredicate} AND ${quoteIdent('status')} <> ?`,
        [...tableIdsParams, 'ready']
      )
    ).resolves.toBe(0);
    await expect(
      countRows(dataDb, 'public', 'schema_operation', tableIdsPredicate, tableIdsParams)
    ).resolves.toBe(0);
  };

  const assertMetaPlaneTablesAreNotCopiedToDataDb = async (targetBaseId: string) => {
    for (const tableName of metaPlaneTables) {
      await expect(relationExists(metaDb, 'public', tableName)).resolves.toBe(true);
      await expect(relationExists(dataDb, 'public', tableName)).resolves.toBe(false);
      await expect(relationExists(dataDb, internalSchema, tableName)).resolves.toBe(false);
      await expect(relationExists(dataDb, targetBaseId, tableName)).resolves.toBe(false);
    }
  };

  const assertDataPlaneBaseline = async (targetInternalSchema: string) => {
    await expect(schemaExists(dataDb, targetInternalSchema)).resolves.toBe(true);
    await expect(schemaExists(metaDb, targetInternalSchema)).resolves.toBe(false);

    for (const tableName of dataPlaneSystemTables) {
      await expect(relationExists(dataDb, targetInternalSchema, tableName)).resolves.toBe(true);
      await expect(relationExists(metaDb, targetInternalSchema, tableName)).resolves.toBe(false);
    }

    await expect(dataDbMigrationVersions(dataDb, targetInternalSchema)).resolves.toEqual(
      expect.arrayContaining([{ id: '20260421000000_init_data_db_baseline' }])
    );
    await expect(
      constraintExists(dataDb, targetInternalSchema, 'computed_update_outbox_seed_task_id_fkey')
    ).resolves.toBe(true);
  };

  it('initializes independent schemas and repairs a ready pre-attribution database', async () => {
    const firstInternalSchema = `byodb_migration_a_${Date.now().toString(36)}`;
    const secondInternalSchema = `byodb_migration_b_${Date.now().toString(36)}`;
    let firstSpaceId: string | undefined;
    let secondSpaceId: string | undefined;
    let firstBaseId: string | undefined;

    try {
      const firstSpace = await createSpace({
        name: 'BYODB migration smoke A',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: firstInternalSchema,
        },
      });
      firstSpaceId = firstSpace.id;
      const secondSpace = await createSpace({
        name: 'BYODB migration smoke B',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: secondInternalSchema,
        },
      });
      secondSpaceId = secondSpace.id;

      await assertDataPlaneBaseline(firstInternalSchema);
      await assertDataPlaneBaseline(secondInternalSchema);

      const firstVersions = await dataDbMigrationVersions(dataDb, firstInternalSchema);
      const secondVersions = await dataDbMigrationVersions(dataDb, secondInternalSchema);
      expect(firstVersions).toEqual(secondVersions);
      const schemaVersion = app.get(DataDbMigrationService).getLatestSchemaVersion();
      await expect(dataDbConnectionVersionForSpace(metaDb, firstSpace.id)).resolves.toEqual([
        { schema_version: schemaVersion },
      ]);
      await expect(dataDbConnectionVersionForSpace(metaDb, secondSpace.id)).resolves.toEqual([
        { schema_version: schemaVersion },
      ]);

      const base = await createBase({ spaceId: firstSpace.id, name: 'Existing records' });
      firstBaseId = base.id;
      const table = await createTable(base.id, {
        name: 'Issues',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Before upgrade' } }],
      });
      const recordId = table.records[0].id;
      const actorMigration = '20261105075405_add_actor_attribution';
      // Recreate the old ready connection and its receipts in this test-owned schema.
      await dataDb.schema
        .withSchema(firstInternalSchema)
        .alterTable('record_history', (history) => {
          history.dropColumns('actor_type', 'actor_id');
        });
      await dataDb.schema
        .withSchema(firstInternalSchema)
        .alterTable('domain_event_outbox', (outbox) => {
          outbox.dropColumn('attribution');
        });
      await dataDb('__teable_data_schema_migrations')
        .withSchema(firstInternalSchema)
        .where({ id: actorMigration })
        .del();
      await metaDb('data_db_connection')
        .whereIn(
          'id',
          metaDb('space_data_db_binding')
            .select('data_db_connection_id')
            .where({ space_id: firstSpace.id })
        )
        .update({ schema_version: firstVersions.at(-1)!.id });

      const binding = app.get(DataDbBindingService);
      await expect(binding.retryMigrationForSpace(firstSpace.id)).resolves.toEqual([
        actorMigration,
      ]);
      await expect(binding.retryMigrationForSpace(firstSpace.id)).resolves.toEqual([]);
      await expect(dataDbMigrationVersions(dataDb, firstInternalSchema)).resolves.toEqual(
        secondVersions
      );
      await expect(
        constraintExists(dataDb, firstInternalSchema, 'record_history_actor_pair_check')
      ).resolves.toBe(true);
      await expect(
        columnExists(dataDb, `${firstInternalSchema}.domain_event_outbox`, 'attribution')
      ).resolves.toBe(true);
      const historyCount = () =>
        countRows(dataDb, firstInternalSchema, 'record_history', 'table_id = ? AND record_id = ?', [
          table.id,
          recordId,
        ]);
      const before = await historyCount();
      await updateRecord(table.id, recordId, {
        fieldKeyType: FieldKeyType.Name,
        record: { fields: { Name: 'After upgrade' } },
      });
      await expect(waitForAtLeast(historyCount, before + 1)).resolves.toBeGreaterThan(before);
    } finally {
      if (firstBaseId) {
        await permanentDeleteBase(firstBaseId).catch(() => undefined);
      }
      if (secondSpaceId) {
        await permanentDeleteSpace(secondSpaceId).catch(() => undefined);
      }
      if (firstSpaceId) {
        await permanentDeleteSpace(firstSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, secondInternalSchema);
      await safeDropSchema(dataDb, firstInternalSchema);
      await safeDropSchema(metaDb, secondInternalSchema);
      await safeDropSchema(metaDb, firstInternalSchema);
    }
  });

  it('permanently deletes guarded archives through schema-qualified BYODB table and base paths', async () => {
    const archiveInternalSchema = `byodb_archive_${Date.now().toString(36)}`;
    let archiveSpaceId: string | undefined;
    let deletedBaseId: string | undefined;
    let retainedBaseId: string | undefined;
    const archiveTaskIds: string[] = [];
    try {
      const space = await createSpace({
        name: 'BYODB archive deletion',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: archiveInternalSchema,
        },
      });
      archiveSpaceId = space.id;
      const deletedBase = await createBase({
        spaceId: space.id,
        name: 'BYODB deleted archive base',
      });
      deletedBaseId = deletedBase.id;
      const retainedBase = await createBase({
        spaceId: space.id,
        name: 'BYODB retained archive base',
      });
      retainedBaseId = retainedBase.id;
      const deletedTable = await createTable(deletedBase.id, {
        name: 'BYODB deleted archive table',
      });
      const sameBaseTable = await createTable(deletedBase.id, {
        name: 'BYODB same-base archive table',
      });
      const retainedBaseTable = await createTable(retainedBase.id, {
        name: 'BYODB retained-base archive table',
      });
      const deletedTaskId = `cuo${deletedTable.id.slice(3)}`;
      const sameBaseTaskId = `cuo${sameBaseTable.id.slice(3)}`;
      const retainedBaseTaskId = `cuo${retainedBaseTable.id.slice(3)}`;
      archiveTaskIds.push(deletedTaskId, sameBaseTaskId, retainedBaseTaskId);
      const archiveTable = `${quoteIdent(archiveInternalSchema)}.${quoteIdent(
        'computed_update_dead_letter'
      )}`;
      const archiveSeedTable = `${quoteIdent(archiveInternalSchema)}.${quoteIdent(
        'computed_update_dead_letter_seed'
      )}`;
      const insertArchive = async (
        taskId: string,
        baseId: string,
        seedTableId: string,
        recordId: string
      ) => {
        await dataDb.raw(
          `insert into ${archiveTable}
            (id,worker_lane,base_id,seed_table_id,seed_record_ids,change_type,steps,edges,status,
             attempts,max_attempts,next_run_at,estimated_complexity,plan_hash,dirty_stats,run_id,
             origin_run_ids,run_total_steps,run_completed_steps_before,affected_table_ids,
             affected_field_ids,stage_depth,failed_at,created_at,updated_at)
           values(?,'production',?,?,null,'update','[]'::jsonb,'[]'::jsonb,'dead',1,8,now(),1,?,
             '{"rerunInputs":{"version":1,"complete":true,"seedCount":"1"}}'::jsonb,?,
             array[?],0,0,array[?],array[]::text[],0,now(),now(),now())`,
          [taskId, baseId, seedTableId, taskId, taskId, taskId, seedTableId]
        );
        await dataDb.raw(
          `insert into ${archiveSeedTable}(task_id,table_id,record_id) values(?,?,?)`,
          [taskId, seedTableId, recordId]
        );
      };
      await insertArchive(
        deletedTaskId,
        deletedBase.id,
        deletedTable.id,
        'rec-byodb-delete-target'
      );
      await insertArchive(sameBaseTaskId, deletedBase.id, sameBaseTable.id, 'rec-byodb-same-base');
      await insertArchive(
        retainedBaseTaskId,
        retainedBase.id,
        retainedBaseTable.id,
        'rec-byodb-retained-base'
      );

      await permanentDeleteTable(deletedBase.id, deletedTable.id, 200);
      await expect(tableExists(dataDb, deletedTable.dbTableName)).resolves.toBe(false);
      await expect(
        countRows(metaDb, 'public', 'table_meta', 'id = ?', [deletedTable.id])
      ).resolves.toBe(0);
      await expect(
        Promise.all([
          countRows(dataDb, archiveInternalSchema, 'computed_update_dead_letter', 'id = ?', [
            deletedTaskId,
          ]),
          countRows(
            dataDb,
            archiveInternalSchema,
            'computed_update_dead_letter_seed',
            'task_id = ?',
            [deletedTaskId]
          ),
          countRows(dataDb, archiveInternalSchema, 'computed_update_dead_letter', 'id = ?', [
            sameBaseTaskId,
          ]),
          countRows(
            dataDb,
            archiveInternalSchema,
            'computed_update_dead_letter_seed',
            'task_id = ?',
            [sameBaseTaskId]
          ),
        ])
      ).resolves.toEqual([0, 0, 1, 1]);
      await expect(
        dataDb.raw(`delete from ${archiveTable} where id = ?`, [sameBaseTaskId])
      ).rejects.toMatchObject({ code: '23514' });

      await permanentDeleteBase(deletedBase.id);
      deletedBaseId = undefined;
      await expect(schemaExists(dataDb, deletedBase.id)).resolves.toBe(false);
      await expect(schemaExists(dataDb, retainedBase.id)).resolves.toBe(true);
      await expect(countRows(metaDb, 'public', 'base', 'id = ?', [deletedBase.id])).resolves.toBe(
        0
      );
      await expect(countRows(metaDb, 'public', 'base', 'id = ?', [retainedBase.id])).resolves.toBe(
        1
      );
      await expect(
        Promise.all([
          countRows(dataDb, archiveInternalSchema, 'computed_update_dead_letter', 'id = ?', [
            sameBaseTaskId,
          ]),
          countRows(
            dataDb,
            archiveInternalSchema,
            'computed_update_dead_letter_seed',
            'task_id = ?',
            [sameBaseTaskId]
          ),
          countRows(dataDb, archiveInternalSchema, 'computed_update_dead_letter', 'id = ?', [
            retainedBaseTaskId,
          ]),
          countRows(
            dataDb,
            archiveInternalSchema,
            'computed_update_dead_letter_seed',
            'task_id = ?',
            [retainedBaseTaskId]
          ),
        ])
      ).resolves.toEqual([0, 0, 1, 1]);
    } finally {
      try {
        if (archiveTaskIds.length > 0) {
          try {
            await dataDb.raw(
              `select ${quoteIdent(archiveInternalSchema)}.${quoteIdent(
                'computed_outbox_discard_existing'
              )}(array[?,?,?]::text[])`,
              archiveTaskIds
            );
          } catch {
            // Teardown only: a failed fixture purge must not hide the test's own failure.
          }
        }
        if (archiveSpaceId) {
          try {
            await permanentDeleteSpace(archiveSpaceId);
          } catch {
            // Teardown only: the schema drops below must still run.
          }
        }
      } finally {
        await safeDropSchema(dataDb, deletedBaseId);
        await safeDropSchema(dataDb, retainedBaseId);
        await safeDropSchema(dataDb, archiveInternalSchema);
        await safeDropSchema(metaDb, deletedBaseId);
        await safeDropSchema(metaDb, retainedBaseId);
        await safeDropSchema(metaDb, archiveInternalSchema);
      }
    }
  }, 240_000);

  const assertPhysicalTables = async (
    mainTable: ITableFullVo,
    foreignTable: ITableFullVo,
    junctionTableName: string
  ) => {
    await expect(schemaExists(dataDb, baseId!)).resolves.toBe(true);
    await expect(schemaExists(metaDb, baseId!)).resolves.toBe(false);

    for (const dbTableName of [
      mainTable.dbTableName,
      foreignTable.dbTableName,
      junctionTableName,
    ]) {
      await expect(tableExists(dataDb, dbTableName)).resolves.toBe(true);
      await expect(tableExists(metaDb, dbTableName)).resolves.toBe(false);
      await expect(countDbTableRows(dataDb, dbTableName)).resolves.toBeGreaterThanOrEqual(0);
      await expect(countDbTableRows(metaDb, dbTableName)).resolves.toBe(0);
    }
  };

  const assertRecordTrashPlacement = async (
    tableId: string,
    recordId: string,
    expectedCount: number
  ) => {
    await expect(
      waitForCount(
        () =>
          countRows(
            dataDb,
            internalSchema,
            'table_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('resource_type')} = ?`,
            [tableId, ResourceType.Record]
          ),
        expectedCount
      )
    ).resolves.toBe(expectedCount);
    await expect(
      waitForCount(
        () =>
          countRows(
            dataDb,
            internalSchema,
            'record_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
            [tableId, recordId]
          ),
        expectedCount
      )
    ).resolves.toBe(expectedCount);

    await expect(
      countRows(
        metaDb,
        'public',
        'table_trash',
        `${quoteIdent('table_id')} = ? AND ${quoteIdent('resource_type')} = ?`,
        [tableId, ResourceType.Record]
      )
    ).resolves.toBe(0);
    await expect(
      countRows(
        metaDb,
        'public',
        'record_trash',
        `${quoteIdent('table_id')} = ? AND ${quoteIdent('record_id')} = ?`,
        [tableId, recordId]
      )
    ).resolves.toBe(0);
  };

  const assertTableLifecycleRouting = async (targetBaseId: string) => {
    const lifecycleTable = await createTable(targetBaseId, {
      name: 'BYODB lifecycle table',
      fields: [{ name: 'Name', type: FieldType.SingleLineText }],
      records: [{ fields: { Name: 'Lifecycle row' } }],
    });
    const oldDbTableName = lifecycleTable.dbTableName;
    const renamedTableName = `byodb_lifecycle_${Date.now().toString(36)}`;
    const renamedDbTableName = `${targetBaseId}.${renamedTableName}`;

    await expect(tableExists(dataDb, oldDbTableName)).resolves.toBe(true);
    await expect(tableExists(metaDb, oldDbTableName)).resolves.toBe(false);

    await updateDbTableName(targetBaseId, lifecycleTable.id, {
      dbTableName: renamedTableName,
    });
    await expect(tableExists(dataDb, oldDbTableName)).resolves.toBe(false);
    await expect(tableExists(dataDb, renamedDbTableName)).resolves.toBe(true);
    await expect(tableExists(metaDb, renamedDbTableName)).resolves.toBe(false);
    await expect(countDbTableRows(dataDb, renamedDbTableName)).resolves.toBe(1);
    await expect(countDbTableRows(metaDb, renamedDbTableName)).resolves.toBe(0);

    const renamedRecords = await getRecords(lifecycleTable.id, {
      fieldKeyType: FieldKeyType.Id,
      viewId: lifecycleTable.defaultViewId,
    });
    expect(renamedRecords.records).toHaveLength(1);

    await deleteTable(targetBaseId, lifecycleTable.id, 200);
    await expect(
      waitForAtLeast(
        () =>
          countRows(
            dataDb,
            internalSchema,
            'table_trash',
            `${quoteIdent('table_id')} = ? AND ${quoteIdent('resource_type')} = ?`,
            [lifecycleTable.id, ResourceType.Table]
          ),
        1
      )
    ).resolves.toBeGreaterThan(0);
    await expect(
      countRows(
        metaDb,
        'public',
        'table_trash',
        `${quoteIdent('table_id')} = ? AND ${quoteIdent('resource_type')} = ?`,
        [lifecycleTable.id, ResourceType.Table]
      )
    ).resolves.toBe(0);

    await permanentDeleteTable(targetBaseId, lifecycleTable.id, 200);
    await expect(tableExists(dataDb, renamedDbTableName)).resolves.toBe(false);
    await expect(tableExists(metaDb, renamedDbTableName)).resolves.toBe(false);
    await expect(
      countRows(metaDb, 'public', 'table_meta', `${quoteIdent('id')} = ?`, [lifecycleTable.id])
    ).resolves.toBe(0);
  };

  const assertImportedTableRouting = async (targetBaseId: string) => {
    const attachmentUrl = await uploadImportCsv();
    const {
      data: { worksheets },
    } = await apiAnalyzeFile({
      attachmentUrl,
      fileType: SUPPORTEDTYPE.CSV,
    });
    const columns = worksheets[CsvImporter.DEFAULT_SHEETKEY].columns.map((column, index) => ({
      ...column,
      sourceColumnIndex: index,
    }));

    const importResult = await apiImportTableFromFile(targetBaseId, {
      attachmentUrl,
      fileType: SUPPORTEDTYPE.CSV,
      worksheets: {
        [CsvImporter.DEFAULT_SHEETKEY]: {
          name: 'BYODB imported table',
          columns,
          useFirstRowAsHeader: true,
          importData: true,
        },
      },
      tz: 'Asia/Shanghai',
    });
    const importedTable = importResult.data[0];
    expect(importedTable.fields.map((field) => ({ name: field.name, type: field.type }))).toEqual([
      { name: 'You_Xiang', type: FieldType.SingleLineText },
      { name: 'Ming_Zi', type: FieldType.SingleLineText },
      { name: 'order_count', type: FieldType.Number },
    ]);

    const isV2Import = importResult.headers[X_TEABLE_V2_HEADER] === 'true';
    if (!isV2Import) {
      await waitForImportCompleted(importedTable.id, 2);
    }

    const importedRecords = await getRecords(importedTable.id, {
      fieldKeyType: FieldKeyType.Name,
      viewId: importedTable.defaultViewId,
    });
    expect(importedRecords.records).toHaveLength(2);
    expect(importedRecords.records.map((record) => record.fields)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ['You_Xiang']: 'ada@example.com',
          ['Ming_Zi']: 'Ada',
          order_count: 3,
        }),
        expect.objectContaining({
          ['You_Xiang']: 'bob@example.com',
          ['Ming_Zi']: 'Bob',
          order_count: 5,
        }),
      ])
    );

    await expect(
      countRows(metaDb, 'public', 'table_meta', `${quoteIdent('id')} = ?`, [importedTable.id])
    ).resolves.toBe(1);
    await expect(
      countRows(dataDb, 'public', 'table_meta', `${quoteIdent('id')} = ?`, [importedTable.id])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'field', `${quoteIdent('table_id')} = ?`, [importedTable.id])
    ).resolves.toBe(3);
    await expect(
      countRows(dataDb, 'public', 'field', `${quoteIdent('table_id')} = ?`, [importedTable.id])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'view', `${quoteIdent('table_id')} = ?`, [importedTable.id])
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      countRows(dataDb, 'public', 'view', `${quoteIdent('table_id')} = ?`, [importedTable.id])
    ).resolves.toBe(0);

    await expect(tableExists(dataDb, importedTable.dbTableName)).resolves.toBe(true);
    await expect(tableExists(metaDb, importedTable.dbTableName)).resolves.toBe(false);
    await expect(countDbTableRows(dataDb, importedTable.dbTableName)).resolves.toBe(2);
    await expect(countDbTableRows(metaDb, importedTable.dbTableName)).resolves.toBe(0);

    const expectedSchemaOperationType = isV2Import ? 'table.import' : 'table.create';
    await expect(
      countRows(
        metaDb,
        'public',
        'schema_operation',
        `${quoteIdent('base_id')} = ? AND ${quoteIdent('table_id')} = ? AND ${quoteIdent(
          'type'
        )} = ? AND ${quoteIdent('status')} = ?`,
        [targetBaseId, importedTable.id, expectedSchemaOperationType, 'ready']
      )
    ).resolves.toBe(1);
    await expect(
      countRows(
        metaDb,
        'public',
        'schema_operation',
        `${quoteIdent('base_id')} = ? AND ${quoteIdent('table_id')} = ? AND ${quoteIdent(
          'status'
        )} <> ?`,
        [targetBaseId, importedTable.id, 'ready']
      )
    ).resolves.toBe(0);
    await expect(
      countRows(dataDb, 'public', 'schema_operation', `${quoteIdent('table_id')} = ?`, [
        importedTable.id,
      ])
    ).resolves.toBe(0);

    // Imports intentionally write no record history; update one imported record to
    // verify record history for the imported table is routed to the data DB.
    await expect(
      countRows(dataDb, internalSchema, 'record_history', `${quoteIdent('table_id')} = ?`, [
        importedTable.id,
      ])
    ).resolves.toBe(0);
    const importedRecordId = importedRecords.records[0].id;
    await updateRecord(importedTable.id, importedRecordId, {
      fieldKeyType: FieldKeyType.Name,
      record: {
        fields: {
          ['Ming_Zi']: 'Ada Updated',
        },
      },
    });
    await expect(
      waitForAtLeast(
        () =>
          countRows(dataDb, internalSchema, 'record_history', `${quoteIdent('table_id')} = ?`, [
            importedTable.id,
          ]),
        1
      )
    ).resolves.toBeGreaterThan(0);
    await expect(
      countRows(metaDb, 'public', 'record_history', `${quoteIdent('table_id')} = ?`, [
        importedTable.id,
      ])
    ).resolves.toBe(0);
  };

  const assertDotTeaBaseImportRouting = async (targetSpaceId: string) => {
    let sourceBaseId: string | undefined;
    let importedBaseId: string | undefined;
    const previousEnableCanaryFeature = process.env.ENABLE_CANARY_FEATURE;
    process.env.ENABLE_CANARY_FEATURE = 'true';

    try {
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: true,
          spaceIds: [targetSpaceId],
        },
      });

      const sourceBase = await createBase({
        spaceId: targetSpaceId,
        name: 'BYODB dottea source',
      });
      sourceBaseId = sourceBase.id;

      const foreignTable = await createTable(sourceBase.id, {
        name: 'BYODB dottea foreign',
        fields: [{ name: 'Title', type: FieldType.SingleLineText }],
        records: [{ fields: { Title: 'Foreign row' } }],
      });
      const foreignPrimaryFieldId = foreignTable.fields.find((field) => field.isPrimary)?.id;
      expect(foreignPrimaryFieldId).toBeTruthy();

      const hostTable = await createTable(sourceBase.id, {
        name: 'BYODB dottea host',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [{ fields: { Name: 'Host row' } }],
      });
      const hostRecordId = hostTable.records[0]?.id;
      const foreignRecordId = foreignTable.records[0]?.id;
      expect(hostRecordId).toBeTruthy();
      expect(foreignRecordId).toBeTruthy();

      const linkField = await createField(hostTable.id, {
        name: 'Foreign link',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: foreignTable.id,
        },
      });
      await updateRecord(hostTable.id, hostRecordId!, {
        fieldKeyType: FieldKeyType.Id,
        record: {
          fields: {
            [linkField.id]: [{ id: foreignRecordId! }],
          },
        },
      });

      const notify = await uploadExportedBase(sourceBase.id);
      const previousCanaryHeader = axios.defaults.headers.common[X_CANARY_HEADER];
      axios.defaults.headers.common[X_CANARY_HEADER] = 'true';
      const importedResponse = await importBase({
        notify: notify as unknown as INotifyVo,
        spaceId: targetSpaceId,
      }).finally(() => {
        if (previousCanaryHeader === undefined) {
          delete axios.defaults.headers.common[X_CANARY_HEADER];
        } else {
          axios.defaults.headers.common[X_CANARY_HEADER] = previousCanaryHeader;
        }
      });
      expect({
        useV2: importedResponse.headers[X_TEABLE_V2_HEADER],
        reason: importedResponse.headers[X_TEABLE_V2_REASON_HEADER],
      }).toEqual({ useV2: 'true', reason: expect.any(String) });
      const imported = importedResponse.data;
      importedBaseId = imported.base.id;

      const importedTables = (await getTableList(importedBaseId)).data;
      expect(
        importedTables.map((table) => table.name).sort((a, b) => Number(a > b) - Number(a < b))
      ).toEqual(
        ['BYODB dottea foreign', 'BYODB dottea host'].sort((a, b) => Number(a > b) - Number(a < b))
      );

      const importedHostMeta = importedTables.find((table) => table.name === hostTable.name)!;
      const importedForeignMeta = importedTables.find((table) => table.name === foreignTable.name)!;
      const importedHost = await getTable(importedBaseId, importedHostMeta.id, {
        includeContent: true,
      });
      const importedForeign = await getTable(importedBaseId, importedForeignMeta.id, {
        includeContent: true,
      });

      await expect(
        countRows(metaDb, 'public', 'base', `${quoteIdent('id')} = ?`, [importedBaseId])
      ).resolves.toBe(1);
      await expect(
        countRows(dataDb, 'public', 'base', `${quoteIdent('id')} = ?`, [importedBaseId])
      ).resolves.toBe(0);
      await expect(
        countRows(metaDb, 'public', 'table_meta', `${quoteIdent('base_id')} = ?`, [importedBaseId])
      ).resolves.toBe(2);
      await expect(
        countRows(dataDb, 'public', 'table_meta', `${quoteIdent('base_id')} = ?`, [importedBaseId])
      ).resolves.toBe(0);
      await expect(
        countRows(metaDb, 'public', 'field', `${quoteIdent('table_id')} IN (?, ?)`, [
          importedHostMeta.id,
          importedForeignMeta.id,
        ])
      ).resolves.toBeGreaterThanOrEqual(3);
      await expect(
        countRows(dataDb, 'public', 'field', `${quoteIdent('table_id')} IN (?, ?)`, [
          importedHostMeta.id,
          importedForeignMeta.id,
        ])
      ).resolves.toBe(0);

      await expect(tableExists(dataDb, importedHost.dbTableName)).resolves.toBe(true);
      await expect(tableExists(dataDb, importedForeign.dbTableName)).resolves.toBe(true);
      await expect(tableExists(metaDb, importedHost.dbTableName)).resolves.toBe(false);
      await expect(tableExists(metaDb, importedForeign.dbTableName)).resolves.toBe(false);
      await expect(
        waitForAtLeast(() => countDbTableRows(dataDb, importedHost.dbTableName), 1)
      ).resolves.toBe(1);
      await expect(
        waitForAtLeast(() => countDbTableRows(dataDb, importedForeign.dbTableName), 1)
      ).resolves.toBe(1);
      await expect(countDbTableRows(metaDb, importedHost.dbTableName)).resolves.toBe(0);
      await expect(countDbTableRows(metaDb, importedForeign.dbTableName)).resolves.toBe(0);

      const importedLinkField = (await getFields(importedHostMeta.id)).data.find(
        (field) => field.type === FieldType.Link
      );
      expect(importedLinkField).toBeDefined();
      await expect(
        countRows(
          metaDb,
          'public',
          'reference',
          `${quoteIdent('to_field_id')} = ? OR ${quoteIdent('from_field_id')} = ?`,
          [importedLinkField!.id, importedLinkField!.id]
        )
      ).resolves.toBeGreaterThan(0);
      await expect(
        countRows(
          dataDb,
          'public',
          'reference',
          `${quoteIdent('to_field_id')} = ? OR ${quoteIdent('from_field_id')} = ?`,
          [importedLinkField!.id, importedLinkField!.id]
        )
      ).resolves.toBe(0);

      const importedLinkOptions = importedLinkField!.options as ILinkFieldOptions;
      await expect(tableExists(dataDb, importedLinkOptions.fkHostTableName)).resolves.toBe(true);
      await expect(tableExists(metaDb, importedLinkOptions.fkHostTableName)).resolves.toBe(false);
      await expect(
        waitForAtLeast(() => countDbTableRows(dataDb, importedLinkOptions.fkHostTableName), 1)
      ).resolves.toBeGreaterThan(0);
      await expect(countDbTableRows(metaDb, importedLinkOptions.fkHostTableName)).resolves.toBe(0);
    } finally {
      if (previousEnableCanaryFeature === undefined) {
        delete process.env.ENABLE_CANARY_FEATURE;
      } else {
        process.env.ENABLE_CANARY_FEATURE = previousEnableCanaryFeature;
      }
      await updateSetting({
        [SettingKey.CANARY_CONFIG]: {
          enabled: false,
          spaceIds: [],
        },
      }).catch(() => undefined);
      if (importedBaseId) {
        await permanentDeleteBase(importedBaseId).catch(() => undefined);
      }
      if (sourceBaseId) {
        await permanentDeleteBase(sourceBaseId).catch(() => undefined);
      }
    }
  };

  const assertComputedSideEffectsStayOutOfMetaDb = async (
    targetBaseId: string,
    tableId: string,
    recordId: string
  ) => {
    await expect(
      countRows(metaDb, 'public', 'computed_update_outbox', `${quoteIdent('base_id')} = ?`, [
        targetBaseId,
      ])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'computed_update_dead_letter', `${quoteIdent('base_id')} = ?`, [
        targetBaseId,
      ])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'computed_update_outbox_seed', `${quoteIdent('table_id')} = ?`, [
        tableId,
      ])
    ).resolves.toBe(0);
    await expect(
      countRows(metaDb, 'public', 'computed_update_outbox_seed', `${quoteIdent('record_id')} = ?`, [
        recordId,
      ])
    ).resolves.toBe(0);
  };

  it('[Y6583] lists the later projected batch when the early batch has no snapshot (BYODB)', async () => {
    const previewSchema = `byodb_trash_preview_${Date.now().toString(36)}`;
    let previewSpaceId: string | undefined;
    let previewBaseId: string | undefined;

    try {
      const space = await createSpace({
        name: 'BYODB trash preview e2e',
        dataDb: {
          mode: 'byodb',
          url: byodbDataDatabaseUrl!,
          targetMode: 'initialize-empty',
          internalSchema: previewSchema,
        },
      });
      previewSpaceId = space.id;
      const base = await createBase({ spaceId: space.id, name: 'BYODB trash preview base' });
      previewBaseId = base.id;
      const table = await createTable(base.id, {
        name: 'BYODB trash preview table',
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: Array.from({ length: 10 }, (_, index) => ({ fields: { Name: `row-${index}` } })),
      });
      const recordIds = table.records.map(({ id }) => id).sort();
      const earlyIds = recordIds.slice(0, 5);
      const laterIds = recordIds.slice(5);
      const operationId = `opr${Date.now().toString(36)}`;
      const createdTime = new Date();

      await dataDb.withSchema(previewSchema).table('table_trash').insert({
        id: operationId,
        table_id: table.id,
        resource_type: 'record',
        snapshot: RECORD_TRASH_MEMBER_SNAPSHOT,
        created_by: userId,
        created_time: createdTime,
      });
      await dataDb
        .withSchema(previewSchema)
        .table('record_trash_member')
        .insert([
          ...earlyIds.map((recordId) => ({
            operation_id: operationId,
            table_id: table.id,
            record_id: recordId,
            created_time: new Date('2026-01-01T00:00:01Z'),
          })),
          ...laterIds.map((recordId) => ({
            operation_id: operationId,
            table_id: table.id,
            record_id: recordId,
            created_time: new Date('2026-01-01T00:00:02Z'),
          })),
        ]);
      await dataDb
        .withSchema(previewSchema)
        .table('record_trash')
        .insert(
          laterIds.map((recordId) => ({
            id: generateRecordTrashId(),
            table_id: table.id,
            record_id: recordId,
            snapshot: JSON.stringify({ id: recordId, name: `projected-${recordId}`, fields: {} }),
            created_by: userId,
            created_time: createdTime,
            operation_id: operationId,
          }))
        );

      const listed = await getTrashItems({
        resourceId: table.id,
        resourceType: TrashType.Table,
      });
      const item = listed.data.trashItems.find(({ id }) => id === operationId) as
        | ITableTrashItemVo
        | undefined;
      expect(item?.resourceIds).toHaveLength(laterIds.length);
      expect([...(item?.resourceIds ?? [])].sort()).toEqual([...laterIds].sort());
      expect(item?.resourceIds.some((id) => earlyIds.includes(id))).toBe(false);
      expect(item?.totalResourceCount).toBe(recordIds.length);

      await dataDb
        .withSchema(previewSchema)
        .table('record_trash')
        .where({ operation_id: operationId })
        .del();
      const hidden = await getTrashItems({
        resourceId: table.id,
        resourceType: TrashType.Table,
      });
      expect(hidden.data.trashItems.some(({ id }) => id === operationId)).toBe(false);

      // A real streamed delete through the repository: the head id and the projection's
      // operation id must still match after scoping the preview to this deletion. The
      // member flag only controls storage, so pin the routing to v2 for this assertion.
      if (process.env.FORCE_V2_ALL === 'true') {
        vi.stubEnv('TEABLE_RECORD_TRASH_MEMBER_WRITES', 'true');
        try {
          const deletedIds = recordIds.slice(0, 3);
          await deleteRecords(table.id, deletedIds);
          let realHead: { id: string; snapshot: string } | null = null;
          let ready = false;
          for (let attempt = 0; attempt < 100; attempt += 1) {
            realHead =
              ((await dataDb
                .withSchema(previewSchema)
                .table('table_trash')
                .where({ table_id: table.id })
                .whereNot({ id: operationId })
                .first('id', 'snapshot')) as { id: string; snapshot: string } | undefined) ?? null;
            if (realHead?.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT) {
              const operationIds = [realHead.id, realHead.id.replace(/^opr/, '')];
              const memberCount = Number(
                (
                  await dataDb
                    .withSchema(previewSchema)
                    .table('record_trash_member')
                    .where({ operation_id: realHead.id })
                    .count({ count: '*' })
                )[0]?.count
              );
              const snapshotCount = Number(
                (
                  await dataDb
                    .withSchema(previewSchema)
                    .table('record_trash')
                    .whereIn('operation_id', operationIds)
                    .count({ count: '*' })
                )[0]?.count
              );
              if (memberCount === deletedIds.length && snapshotCount === deletedIds.length) {
                ready = true;
                break;
              }
            }
            await sleep(100);
          }
          expect(ready).toBe(true);
          expect(realHead?.snapshot).toBe(RECORD_TRASH_MEMBER_SNAPSHOT);

          let realItemIds: string[] = [];
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const listedReal = await getTrashItems({
              resourceId: table.id,
              resourceType: TrashType.Table,
            });
            const realItem = listedReal.data.trashItems.find(({ id }) => id === realHead?.id) as
              | ITableTrashItemVo
              | undefined;
            realItemIds = realItem?.resourceIds ?? [];
            if (realItemIds.length === deletedIds.length) {
              break;
            }
            await sleep(100);
          }
          expect(realItemIds).toHaveLength(deletedIds.length);
          expect([...realItemIds].sort()).toEqual([...deletedIds].sort());
        } finally {
          vi.unstubAllEnvs();
        }
      }
    } finally {
      if (previewBaseId) {
        await permanentDeleteBase(previewBaseId).catch(() => undefined);
      }
      if (previewSpaceId) {
        await permanentDeleteSpace(previewSpaceId).catch(() => undefined);
      }
      await safeDropSchema(dataDb, previewSchema);
    }
  });
});
