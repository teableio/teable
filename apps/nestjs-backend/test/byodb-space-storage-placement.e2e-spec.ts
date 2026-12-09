/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable @typescript-eslint/naming-convention */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { ILinkFieldOptions } from '@teable/core';
import { FieldKeyType, FieldType, Relationship, SortFunc, StatisticsFunc } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  analyzeFile as apiAnalyzeFile,
  axios,
  createRecords as apiCreateRecords,
  ensureUndoRedoWindowIdHeader,
  exportBase,
  getAggregation,
  getFields,
  getGroupPoints,
  getImportStatus as apiGetImportStatus,
  getRecordHistory,
  getTrashItems,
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
} from '@teable/openapi';
import Knex from 'knex';
import type { Knex as KnexType } from 'knex';
import type { ClsStore } from 'nestjs-cls';
import { ClsService } from 'nestjs-cls';
import * as unzipper from 'unzipper';
import type { IBaseConfig } from '../src/configs/base.config';
import { baseConfig } from '../src/configs/base.config';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import StorageAdapter from '../src/features/attachments/plugins/adapter';
import { BaseSqlExecutorService } from '../src/features/base-sql-executor/base-sql-executor.service';
import {
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../src/features/canary/interceptors/v2-indicator.interceptor';
import { CsvImporter } from '../src/features/import/open-api/import.class';
import { DataDbBindingService } from '../src/features/space/data-db-binding.service';
import { DataDbMigrationService } from '../src/features/space/data-db-migration.service';
import { SpaceDataDbMigrationWorkerService } from '../src/features/space/space-data-db-migration-worker.service';
import { SpaceDataDbMigrationService } from '../src/features/space/space-data-db-migration.service';
import { RecordTitleReader } from '../src/features/v2/record-title-reader';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import { DatabaseRouter } from '../src/global/database-router.service';
import type { IClsStore } from '../src/types/cls';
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
    expect(recordHistory.historyList.length).toBeGreaterThan(0);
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
      const token = (uploaded.data.fields[attachmentFieldId] as Array<{ token: string }>)[0]?.token;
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
      expect(activatedIndex.headers[X_TEABLE_V2_HEADER]).toBe('false');
      expect(activatedIndex.headers[X_TEABLE_V2_REASON_HEADER]).toBe('no_feature');

      const records = await axios.get(`/table/${poolerTable.id}/record`, {
        params: {
          fieldKeyType: FieldKeyType.Id,
          viewId: poolerTable.defaultViewId!,
        },
      });
      expect(records.data.records).toHaveLength(1);
      expect(records.headers[X_TEABLE_V2_HEADER]).toBe('true');
      expect(['new_base', 'env_force_v2_all']).toContain(
        records.headers[X_TEABLE_V2_REASON_HEADER]
      );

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

    itWithMigrationTools(
      'restores source access after the migration pipeline rejects validation',
      async () => {
        await withMigration(async ({ spaceId, jobId, dbTableName }) => {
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

  it('restores canary V2 record trash from a BYODB data DB', async () => {
    const restoreInternalSchema = `byodb_restore_v2_${Date.now().toString(36)}`;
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
        records: [{ fields: { Name: 'Restore row' } }],
      });
      restoreTableId = restoreTable.id;
      const recordId = restoreTable.records[0]!.id;

      await deleteRecord(restoreTable.id, recordId);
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

      const restored = await restoreTrash(recordTrashItem!.id, restoreTable.id);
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
  });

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
});
