/* eslint-disable @typescript-eslint/naming-convention */
import { PassThrough, Readable } from 'node:stream';
import { Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { IFieldVo, ILocalization } from '@teable/core';
import { getRandomString, omitAttachmentPublic } from '@teable/core';
import { BaseNodeResourceType, UploadType } from '@teable/openapi';
import type { ExportBaseProgressCallback, IExportBaseVo } from '@teable/openapi';
import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { iterateAttachmentTableRefs } from '@teable/v2-adapter-table-repository-postgres';
import {
  FieldKeyType,
  createPaginatedExportStream,
  getDegradedDotTeaExportFieldIds,
  ListTableRecordsQuery,
  normalizeDotTeaExportFieldsForSelfContainedBase,
  v2CoreTokens,
  type IExecutionContext,
  type IQueryBus,
  type ListTableRecordsResult,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import archiver from 'archiver';
import type { Kysely } from 'kysely';
import { CompiledQuery, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { IStorageConfig, StorageConfig } from '../../configs/storage';
import { CustomHttpException } from '../../custom.exception';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events } from '../../event-emitter/events';
import type { IClsStore } from '../../types/cls';
import type { I18nPath } from '../../types/i18n.generated';
import { baseDisplayName } from '../../utils/base-name';
import { resolveBuildVersion } from '../../utils/build-version';
import { second } from '../../utils/second';
import { isServableObjectKey } from '../attachments/backend-only';
import StorageAdapter from '../attachments/plugins/adapter';
import { InjectStorageAdapter } from '../attachments/plugins/storage';
import { NotificationService } from '../notification/notification.service';
import { resolveProvisionWindows } from '../table-provision/provision-reconciliation-decision';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../v2/v2-execution-context.factory';
import { BaseExportCoordinator } from './base-export-coordinator';
import { createLegacyExportCellSerializer } from './base-export-degraded-cell';
import {
  appendBaseExportEntry,
  createBaseExportCsvStream,
  isBaseExportCancelled,
} from './base-export-stream';
import { exportViewShareMeta } from './base-export-view-share';
import {
  existingTablesSql,
  findUntransferableTableIds,
  liveOwnedTablesSql,
} from './base-transfer-tables';
import { EXCLUDE_SYSTEM_FIELDS } from './constant';
import { EXPORT_ZIP_OPTIONS, guardExportArchive } from './export-archive-guard';
import { exportBaseObjectPath } from './export-cleanup/export-base-path';

type ExportDb = Kysely<unknown>;
type ExportWarnings = Pick<IExportBaseVo, 'warning' | 'warningI18n'>;

function exportFailureDetails(error: unknown) {
  const errorMessage =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
  const errorI18n = error instanceof CustomHttpException ? error.data?.transferMessages : undefined;
  return Array.isArray(errorI18n) ? { errorMessage, errorI18n } : { errorMessage };
}

/** Source names are still available here for resources omitted from the portable schema. */
export interface IBaseExportSourceSchema {
  tables: readonly Pick<TableRow, 'id' | 'name'>[];
  fields: readonly Pick<FieldRow, 'id' | 'name'>[];
}

type BaseRow = {
  id: string;
  name: string;
  icon: string | null;
  v2_enabled: boolean | null;
};

type TableRow = {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  db_table_name: string;
  order: number;
  provision_state: string;
};

type FieldRow = {
  id: string;
  name: string;
  description: string | null;
  options: string | null;
  meta: string | null;
  ai_config: string | null;
  type: string;
  cell_value_type: string;
  is_multiple_cell_value: boolean | null;
  db_field_type: string;
  db_field_name: string;
  not_null: boolean | null;
  unique: boolean | null;
  is_primary: boolean | null;
  is_lookup: boolean | null;
  is_conditional_lookup: boolean | null;
  has_error: boolean | null;
  lookup_options: string | null;
  table_id: string;
  order: number;
  created_time: Date | string;
};

type ViewRow = {
  id: string;
  name: string;
  description: string | null;
  table_id: string;
  type: string;
  sort: string | null;
  filter: string | null;
  group: string | null;
  options: string | null;
  column_meta: string | null;
  enable_share: boolean | null;
  share_meta: string | null;
  is_locked: boolean | null;
  order: number;
};

type AttachmentMetadataRow = {
  id: string;
  token: string;
  hash: string;
  size: number | bigint;
  mimetype: string;
  path: string;
  width: number | null;
  height: number | null;
  deleted_time: Date | string | null;
  created_time: Date | string;
  created_by: string;
  last_modified_by: string | null;
  thumbnail_path: string | null;
};

const csvChunkSize = 500;
const autoNumberColumn = '__auto_number';
const pendingRowOrderFieldPrefix = '__pending_row_order_';
const fileSuffix = 'tea';

const parseJson = (value: string | null | undefined): unknown => {
  if (!value) return undefined;
  return JSON.parse(value);
};

const parseJsonOrNull = (value: string | null | undefined): unknown => {
  if (!value) return null;
  return JSON.parse(value);
};

const toIsoString = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

const splitDbTableName = (dbTableName: string): [string, string] => {
  const parts = dbTableName.split('.');
  if (parts.length === 1) return ['public', parts[0]!];
  return [parts[0]!, parts.slice(1).join('.')];
};

const identifier = (name: string) => sql.id(...name.split('.'));

const serializeCsvValue = (value: unknown): unknown => {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
};

@Injectable()
export class BaseExportV2Service {
  private readonly logger = new Logger(BaseExportV2Service.name);

  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly v2ContextFactory: V2ExecutionContextFactory,
    private readonly cls: ClsService<IClsStore>,
    private readonly notificationService: NotificationService,
    private readonly eventEmitterService: EventEmitterService,
    @InjectStorageAdapter() private readonly storageAdapter: StorageAdapter,
    @StorageConfig() private readonly storageConfig: IStorageConfig,
    private readonly exportCoordinator: BaseExportCoordinator
  ) {}

  exportBaseZip(
    baseId: string,
    includeData = true,
    onProgress?: ExportBaseProgressCallback,
    signal?: AbortSignal
  ): Promise<IExportBaseVo | undefined> {
    return this.exportCoordinator.run(
      {
        baseId,
        includeData,
        userId: this.cls.get('user.id'),
        onProgress,
        signal,
        onCancelled: () =>
          this.notifyExportResult(
            baseId,
            {
              i18nKey: 'common.email.templates.notify.exportBase.cancelled.message',
              context: { baseId },
            },
            { status: 'cancelled' }
          ),
      },
      (jobSignal, progress, commitTerminalOutcome) =>
        this.performExport(baseId, includeData, progress, jobSignal, commitTerminalOutcome)
    );
  }

  private async performExport(
    baseId: string,
    includeData: boolean,
    onProgress: ExportBaseProgressCallback,
    signal: AbortSignal,
    commitTerminalOutcome: () => boolean
  ): Promise<IExportBaseVo> {
    onProgress?.('preparing');
    signal.throwIfAborted();
    const container = await this.v2ContainerService.getContainerForBase(baseId);
    signal.throwIfAborted();
    const metaDb = container.resolve<ExportDb>(v2MetaDbTokens.db);
    const dataDb = container.resolve<ExportDb>(v2DataDbTokens.db);
    const base = await this.getBase(metaDb, baseId);
    signal.throwIfAborted();
    const baseName = baseDisplayName(base.name);
    const passThrough = new PassThrough();
    const archive = archiver('zip', EXPORT_ZIP_OPTIONS);
    const guard = guardExportArchive(archive, passThrough);
    archive.pipe(passThrough);

    const token = getRandomString(12);
    const bucket = StorageAdapter.getBucket(UploadType.ExportBase);
    const linkExpiresIn = second(this.storageConfig.tokenExpireIn);
    const exportFileName = `${baseName}.${fileSuffix}`;
    const uploadPromise = this.storageAdapter.uploadFileStream(
      bucket,
      exportBaseObjectPath(token, fileSuffix, linkExpiresIn),
      passThrough,
      {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exportFileName)}`,
      },
      guard.signal
    );
    // The upload runs alongside the archive; a part failing mid-export must stop the export
    // instead of surfacing later as an unhandled rejection.
    uploadPromise.catch(guard.fail);
    // Source EOF is not upload completion: keep the owner connected through the response
    // and multipart cleanup, even after the archive output has closed normally.
    const onAbort = () => guard.fail(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    let processing: Promise<ExportWarnings> | undefined;

    try {
      onProgress?.('exporting_archive');
      processing = this.processExportBaseZip(
        metaDb,
        dataDb,
        container,
        base,
        includeData,
        archive,
        guard.signal,
        onProgress
      );
      const warnings = await guard.run(processing);
      await guard.run(archive.finalize());
      onProgress?.('uploading_archive');
      const uploadResult = await guard.run(uploadPromise);
      onProgress?.('generating_download_url');
      const previewUrl = await this.storageAdapter.getPreviewUrl(
        bucket,
        uploadResult.path,
        linkExpiresIn,
        {
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(exportFileName)}`,
        }
      );
      signal.throwIfAborted();
      commitTerminalOutcome();

      await this.notifyExportResult(
        baseId,
        {
          i18nKey: 'common.email.templates.notify.exportBase.success.message',
          context: {
            baseId,
            baseName,
            previewUrl,
            name: exportFileName,
            ...warnings,
          },
        },
        {
          status: 'success',
          previewUrl,
          attachment: {
            name: exportFileName,
            path: uploadResult.path,
          },
        }
      );
      onProgress?.('done');
      return { previewUrl, baseName, fileName: exportFileName, ...warnings };
    } catch (error) {
      guard.fail(error);
      if (isBaseExportCancelled(signal)) throw error;
      this.captureExportError(error, { baseId, baseName, includeData });
      if (!commitTerminalOutcome()) throw error;
      const failure = exportFailureDetails(error);
      try {
        await this.notifyExportResult(
          baseId,
          {
            i18nKey: 'common.email.templates.notify.exportBase.failed.message',
            context: { baseId, baseName, ...failure },
          },
          {
            status: 'failed',
            errorMessage: failure.errorMessage,
          }
        );
      } catch (notificationError) {
        this.captureExportError(notificationError, { baseId, baseName, includeData });
        throw notificationError;
      }
      throw error;
    } finally {
      // A raced failure is not permission to start another export while a DB read or upload
      // is still unwinding. The coordinator retains its slot until both have settled.
      await Promise.allSettled([processing, uploadPromise]);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private getQueryBus(container: DependencyContainer): IQueryBus {
    return container.resolve<IQueryBus>(v2CoreTokens.queryBus);
  }

  private async processExportBaseZip(
    metaDb: ExportDb,
    dataDb: ExportDb,
    container: DependencyContainer,
    base: BaseRow,
    includeData: boolean,
    archive: archiver.Archiver,
    signal: AbortSignal,
    onProgress?: ExportBaseProgressCallback
  ): Promise<ExportWarnings> {
    signal.throwIfAborted();
    const candidateTables = await this.getTables(metaDb, base.id);
    signal.throwIfAborted();
    const omittedTableIds = await findUntransferableTableIds(
      candidateTables.map((table) => ({
        id: table.id,
        provisionState: table.provision_state,
        dbTableName: table.db_table_name,
      })),
      (tableIds) => this.findLiveOwnedTables(metaDb, tableIds),
      (quotedNames) => this.findExistingTables(dataDb, quotedNames)
    );
    if (omittedTableIds.size) {
      this.logger.warn(
        JSON.stringify({
          event: 'base.export.untransferable_tables_skipped',
          baseId: base.id,
          tables: candidateTables
            .filter(({ id }) => omittedTableIds.has(id))
            .map(({ id, provision_state }) => ({ id, provisionState: provision_state })),
        })
      );
    }
    const tables = candidateTables.filter(({ id }) => !omittedTableIds.has(id));
    signal.throwIfAborted();
    const candidateFields = await this.getFields(metaDb, base.id);
    const fields = candidateFields.filter(({ table_id }) => !omittedTableIds.has(table_id));
    signal.throwIfAborted();
    const views = (await this.getViews(metaDb, base.id)).filter(
      ({ table_id }) => !omittedTableIds.has(table_id)
    );
    signal.throwIfAborted();
    onProgress?.('exporting_structure');
    const { structure, appendExtraFiles, warning, warningI18n } = await this.prepareArchive(
      await this.generateBaseStructConfig(
        metaDb,
        base,
        tables,
        fields,
        views,
        omittedTableIds,
        signal
      ),
      base.id,
      signal,
      { tables: candidateTables, fields: candidateFields }
    );
    signal.throwIfAborted();
    await appendBaseExportEntry(
      archive,
      Readable.from(JSON.stringify(structure, null, 2)),
      'structure.json',
      signal
    );

    if (includeData) {
      onProgress?.('exporting_attachments');
      await this.appendAttachments(dataDb, metaDb, 'attachments', tables, archive, signal);
      onProgress?.('exporting_attachment_metadata');
      await this.appendAttachmentsDataCsv(dataDb, metaDb, 'attachments', tables, archive, signal);
      onProgress?.('exporting_table_data');
      await this.appendTableDataCsvs(
        dataDb,
        container,
        'tables',
        tables,
        fields,
        omittedTableIds,
        archive,
        signal,
        onProgress
      );
    }

    onProgress?.('exporting_extra_files');
    signal.throwIfAborted();
    await appendExtraFiles?.(archive);
    return warning ? { warning, ...(warningI18n ? { warningI18n } : {}) } : {};
  }

  protected async prepareArchive(
    structure: unknown,
    _baseId: string,
    signal?: AbortSignal,
    _sourceSchema?: IBaseExportSourceSchema
  ): Promise<
    ExportWarnings & {
      structure: unknown;
      appendExtraFiles?: (archive: archiver.Archiver) => Promise<void>;
    }
  > {
    signal?.throwIfAborted();
    return { structure };
  }

  private async getBase(db: ExportDb, baseId: string): Promise<BaseRow> {
    const result = await sql<BaseRow>`
      select "id", "name", "icon", "v2_enabled"
      from "base"
      where "id" = ${baseId}
        and "deleted_time" is null
      limit 1
    `.execute(db);
    const base = result.rows[0];
    if (!base) {
      throw new Error('Project not found');
    }
    return base;
  }

  private async getTables(db: ExportDb, baseId: string): Promise<TableRow[]> {
    const result = await sql<TableRow>`
      select "id", "name", "description", "icon", "db_table_name", "order", "provision_state"
      from "table_meta"
      where "base_id" = ${baseId}
        and "deleted_time" is null
      order by "order" asc
    `.execute(db);
    return [...result.rows];
  }

  private async findLiveOwnedTables(
    db: ExportDb,
    tableIds: string[]
  ): Promise<ReadonlySet<string>> {
    const { staleMs } = resolveProvisionWindows((key) => process.env[key]);
    const result = await db.executeQuery<{ id: string }>(
      CompiledQuery.raw(liveOwnedTablesSql, [tableIds, staleMs])
    );
    return new Set(result.rows.map(({ id }) => id));
  }

  private async findExistingTables(
    db: ExportDb,
    quotedNames: string[]
  ): Promise<ReadonlySet<string>> {
    const result = await db.executeQuery<{ name: string }>(
      CompiledQuery.raw(existingTablesSql, [quotedNames])
    );
    return new Set(result.rows.map(({ name }) => name));
  }

  private async getFields(db: ExportDb, baseId: string): Promise<FieldRow[]> {
    const result = await sql<FieldRow>`
      select f.*
      from "field" f
      inner join "table_meta" t on t."id" = f."table_id"
      where t."base_id" = ${baseId}
        and t."deleted_time" is null
        and f."deleted_time" is null
      order by f."order" asc
    `.execute(db);
    return [...result.rows];
  }

  private async getViews(db: ExportDb, baseId: string): Promise<ViewRow[]> {
    const result = await sql<ViewRow>`
      select v.*
      from "view" v
      inner join "table_meta" t on t."id" = v."table_id"
      where t."base_id" = ${baseId}
        and t."deleted_time" is null
        and v."deleted_time" is null
      order by v."order" asc
    `.execute(db);
    return [...result.rows];
  }

  private async generateBaseStructConfig(
    db: ExportDb,
    base: BaseRow,
    tables: TableRow[],
    fields: FieldRow[],
    views: ViewRow[],
    omittedTableIds: ReadonlySet<string>,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const folders = await this.generateFolderConfig(db, base.id);
    signal.throwIfAborted();
    const nodes = (await this.generateNodeConfig(db, base.id)).filter(
      ({ resourceType, resourceId }) =>
        resourceType !== BaseNodeResourceType.Table || !omittedTableIds.has(resourceId)
    );
    signal.throwIfAborted();
    const plugins = await this.generatePluginConfig(db, base.id, tables, signal);
    signal.throwIfAborted();
    return {
      id: base.id,
      name: baseDisplayName(base.name),
      icon: base.icon,
      version: resolveBuildVersion(),
      hasFieldProvenance: true as const,
      tables: tables.map((table) => ({
        id: table.id,
        name: table.name,
        order: table.order,
        description: table.description ?? undefined,
        icon: table.icon ?? undefined,
        dbTableName: table.db_table_name.split('.').pop(),
        fields: this.generateFieldConfig(
          fields.filter((field) => field.table_id === table.id),
          omittedTableIds
        ),
        views: this.generateViewConfig(views.filter((view) => view.table_id === table.id)),
      })),
      folders,
      nodes,
      plugins,
    };
  }

  private toDotTeaExportField(field: FieldRow) {
    return {
      id: field.id,
      name: field.name,
      description: field.description ?? undefined,
      type: field.type,
      options: parseJson(field.options),
      dbFieldName: field.db_field_name,
      notNull: field.not_null ?? undefined,
      unique: field.unique ?? undefined,
      isPrimary: field.is_primary ?? undefined,
      hasError: field.has_error ?? undefined,
      order: field.order,
      lookupOptions: parseJson(field.lookup_options),
      isLookup: field.is_lookup ?? undefined,
      isConditionalLookup: field.is_conditional_lookup ?? undefined,
      aiConfig: parseJson(field.ai_config),
      meta: parseJson(field.meta),
      dbFieldType: field.db_field_type,
      cellValueType: field.cell_value_type,
      isMultipleCellValue: field.is_multiple_cell_value ?? undefined,
      createdTime: toIsoString(field.created_time),
    };
  }

  private generateFieldConfig(fields: FieldRow[], omittedTableIds: ReadonlySet<string>) {
    return normalizeDotTeaExportFieldsForSelfContainedBase(
      fields.map((field) => this.toDotTeaExportField(field)),
      { omittedTableIds }
    ).map(omitAttachmentPublic);
  }

  private toFieldVo(field: FieldRow): IFieldVo {
    return {
      id: field.id,
      name: field.name,
      type: field.type as IFieldVo['type'],
      dbFieldName: field.db_field_name,
      options: parseJson(field.options) as IFieldVo['options'],
      lookupOptions: parseJson(field.lookup_options) as IFieldVo['lookupOptions'],
      isLookup: field.is_lookup ?? undefined,
      isConditionalLookup: field.is_conditional_lookup ?? undefined,
      cellValueType: field.cell_value_type as IFieldVo['cellValueType'],
      dbFieldType: field.db_field_type as IFieldVo['dbFieldType'],
      isMultipleCellValue: field.is_multiple_cell_value ?? undefined,
    };
  }

  private generateViewConfig(views: ViewRow[]) {
    return views.map((view, index) => ({
      id: view.id,
      name: view.name,
      description: view.description ?? undefined,
      type: view.type,
      sort: parseJson(view.sort),
      filter: parseJson(view.filter),
      group: parseJson(view.group),
      options: parseJson(view.options),
      columnMeta: parseJsonOrNull(view.column_meta),
      enableShare: view.enable_share ?? undefined,
      shareMeta: exportViewShareMeta(view.share_meta) ?? undefined,
      isLocked: view.is_locked ?? undefined,
      order: index,
    }));
  }

  private async generateFolderConfig(db: ExportDb, baseId: string) {
    const result = await sql<{ id: string; name: string }>`
      select "id", "name"
      from "base_node_folder"
      where "base_id" = ${baseId} and "deleted_time" is null
      order by "created_time" asc
    `.execute(db);
    return result.rows.map((folder) => ({
      id: folder.id,
      name: folder.name,
    }));
  }

  private async generateNodeConfig(db: ExportDb, baseId: string) {
    const result = await sql<{
      id: string;
      parent_id: string | null;
      resource_id: string;
      resource_type: string;
      order: number;
    }>`
      select "id", "parent_id", "resource_id", "resource_type", "order"
      from "base_node"
      where "base_id" = ${baseId}
      order by "created_time" asc
    `.execute(db);
    return result.rows.map((node) => ({
      id: node.id,
      parentId: node.parent_id,
      resourceId: node.resource_id,
      resourceType: node.resource_type,
      order: node.order,
    }));
  }

  private async generatePluginConfig(
    db: ExportDb,
    baseId: string,
    tables: TableRow[],
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const dashboard = await this.generateDashboardConfig(db, baseId, signal);
    signal.throwIfAborted();
    const panel = await this.generatePluginPanelConfig(db, tables, signal);
    signal.throwIfAborted();
    const view = await this.generatePluginViewConfig(db, tables, signal);
    signal.throwIfAborted();
    return { dashboard, panel, view };
  }

  private async generateDashboardConfig(db: ExportDb, baseId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const dashboards = await sql<{ id: string; name: string; layout: string | null }>`
      select "id", "name", "layout"
      from "dashboard"
      where "base_id" = ${baseId} and "deleted_time" is null
      order by "created_time" asc
    `.execute(db);
    signal.throwIfAborted();
    const installs = await this.getPluginInstalls(
      db,
      dashboards.rows.map((dashboard) => dashboard.id),
      signal
    );
    signal.throwIfAborted();

    return dashboards.rows.map((dashboard) => ({
      id: dashboard.id,
      name: dashboard.name,
      layout: dashboard.layout ? JSON.parse(dashboard.layout) : null,
      pluginInstall: installs
        .filter((install) => install.position_id === dashboard.id)
        .map(this.mapPluginInstall),
    }));
  }

  private async generatePluginPanelConfig(db: ExportDb, tables: TableRow[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (!tables.length) return [];
    const tableIds = tables.map((table) => table.id);
    const panels = await sql<{ id: string; name: string; layout: string | null; table_id: string }>`
      select "id", "name", "layout", "table_id"
      from "plugin_panel"
      where "table_id" in (${sql.join(tableIds)})
      order by "created_time" asc
    `.execute(db);
    signal.throwIfAborted();
    const installs = await this.getPluginInstalls(
      db,
      panels.rows.map((panel) => panel.id),
      signal
    );
    signal.throwIfAborted();

    return panels.rows.map((panel) => ({
      id: panel.id,
      name: panel.name,
      layout: panel.layout ? JSON.parse(panel.layout) : null,
      tableId: panel.table_id,
      pluginInstall: installs
        .filter((install) => install.position_id === panel.id)
        .map(this.mapPluginInstall),
    }));
  }

  private async generatePluginViewConfig(db: ExportDb, tables: TableRow[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (!tables.length) return [];
    const tableIds = tables.map((table) => table.id);
    const views = await sql<ViewRow>`
      select v.*
      from "view" v
      where v."table_id" in (${sql.join(tableIds)})
        and v."type" = 'plugin'
        and v."deleted_time" is null
      order by v."created_time" asc
    `.execute(db);
    signal.throwIfAborted();
    const installs = await this.getPluginInstalls(
      db,
      views.rows.map((view) => view.id),
      signal
    );
    signal.throwIfAborted();

    return views.rows.map((view) => ({
      id: view.id,
      name: view.name,
      description: view.description ?? undefined,
      type: view.type,
      isLocked: view.is_locked ?? undefined,
      tableId: view.table_id,
      order: view.order,
      columnMeta: parseJsonOrNull(view.column_meta),
      options: parseJsonOrNull(view.options),
      filter: parseJsonOrNull(view.filter),
      group: parseJsonOrNull(view.group),
      shareMeta: exportViewShareMeta(view.share_meta),
      pluginInstall: this.mapPluginInstall(
        installs.find((install) => install.position_id === view.id)!
      ),
    }));
  }

  private async getPluginInstalls(db: ExportDb, positionIds: string[], signal: AbortSignal) {
    signal.throwIfAborted();
    if (!positionIds.length) return [];
    const result = await sql<{
      id: string;
      plugin_id: string;
      position_id: string;
      position: string;
      name: string;
      storage: string | null;
    }>`
      select "id", "plugin_id", "position_id", "position", "name", "storage"
      from "plugin_install"
      where "position_id" in (${sql.join(positionIds)})
    `.execute(db);
    signal.throwIfAborted();
    return [...result.rows];
  }

  private mapPluginInstall(install: {
    id: string;
    plugin_id: string;
    position_id: string;
    position: string;
    name: string;
    storage: string | null;
  }) {
    return {
      id: install.id,
      pluginId: install.plugin_id,
      positionId: install.position_id,
      position: install.position,
      name: install.name,
      storage: install.storage ? JSON.parse(install.storage) : null,
    };
  }

  private async appendTableDataCsvs(
    db: ExportDb,
    container: DependencyContainer,
    filePath: string,
    tables: TableRow[],
    fields: FieldRow[],
    omittedTableIds: ReadonlySet<string>,
    archive: archiver.Archiver,
    signal: AbortSignal,
    onProgress?: ExportBaseProgressCallback
  ) {
    const queryBus = this.getQueryBus(container);
    const context = await this.v2ContextFactory.createContext(container);
    const degradedFieldIds = getDegradedDotTeaExportFieldIds(
      fields.map((field) => this.toDotTeaExportField(field)),
      { omittedTableIds }
    );

    for (const [index, table] of tables.entries()) {
      signal.throwIfAborted();
      onProgress?.('table_data_started', table.name, {
        type: 'progress',
        phase: 'table_data_started',
        tableId: table.id,
        tableName: table.name,
        tableIndex: index + 1,
        totalTables: tables.length,
      });
      const tableFields = fields.filter((field) => field.table_id === table.id);
      await this.appendTableDataCsv(
        db,
        queryBus,
        context,
        archive,
        filePath,
        table,
        tableFields,
        degradedFieldIds,
        signal,
        onProgress
      );
      onProgress?.('table_data_done', table.name, {
        type: 'progress',
        phase: 'table_data_done',
        tableId: table.id,
        tableName: table.name,
        tableIndex: index + 1,
        totalTables: tables.length,
      });
    }
  }

  private async appendTableDataCsv(
    db: ExportDb,
    queryBus: IQueryBus,
    context: IExecutionContext,
    archive: archiver.Archiver,
    filePath: string,
    table: TableRow,
    fields: FieldRow[],
    degradedFieldIds: ReadonlySet<string>,
    signal: AbortSignal,
    onProgress?: ExportBaseProgressCallback
  ) {
    const columns = await this.getPhysicalColumnNames(db, table.db_table_name);
    signal.throwIfAborted();
    const buttonDbFieldNames = new Set(
      fields.filter((field) => field.type === 'button').map((field) => field.db_field_name)
    );
    const fieldDbNames = fields
      .map((field) => field.db_field_name)
      .filter((name) => !buttonDbFieldNames.has(name));
    const degradedFields = fields.filter((field) => degradedFieldIds.has(field.id));
    const degradedLinkFkNames = new Set(
      degradedFields.filter((field) => field.type === 'link').map((field) => `__fk_${field.id}`)
    );
    const degradedCellSerializers = new Map(
      degradedFields.map((field) => [
        field.db_field_name,
        createLegacyExportCellSerializer(this.toFieldVo(field)),
      ])
    );
    const headers = [
      ...columns.filter(
        (name) =>
          !EXCLUDE_SYSTEM_FIELDS.includes(name) &&
          !name.startsWith(pendingRowOrderFieldPrefix) &&
          !buttonDbFieldNames.has(name) &&
          !degradedLinkFkNames.has(name)
      ),
      ...fieldDbNames.filter((name) => !columns.includes(name)),
    ];
    const physicalHeaders = headers.filter((header) => columns.includes(header));

    await appendBaseExportEntry(
      archive,
      createBaseExportCsvStream(
        headers,
        this.createTableDataRows(
          db,
          queryBus,
          context,
          table,
          fields,
          headers,
          physicalHeaders,
          degradedCellSerializers,
          signal,
          onProgress
        ),
        signal
      ),
      `${filePath}/${table.id}.csv`,
      signal
    );
  }

  private async *createTableDataRows(
    db: ExportDb,
    queryBus: IQueryBus,
    context: IExecutionContext,
    table: TableRow,
    fields: FieldRow[],
    headers: string[],
    physicalHeaders: string[],
    degradedCellSerializers: ReadonlyMap<string, (value: unknown) => unknown>,
    signal: AbortSignal,
    onProgress?: ExportBaseProgressCallback
  ): AsyncGenerator<readonly unknown[]> {
    const needsRecordFields = headers.length > physicalHeaders.length;
    let afterAutoNumber: unknown;
    let batch = 0;
    let processedRows = 0;
    // Pagination owns demand/cancellation; the physical reader retains its keyset cursor.
    const pages = createPaginatedExportStream({
      pageSize: csvChunkSize,
      signal,
      getPage: async () => {
        const rows = await this.getRawRows(
          db,
          table.db_table_name,
          physicalHeaders,
          afterAutoNumber
        );
        if (rows.length) afterAutoNumber = rows[rows.length - 1]![autoNumberColumn];
        return rows;
      },
    });
    for await (const rawRows of pages) {
      const recordFields = needsRecordFields
        ? await this.getRecordFieldsByDbName(
            queryBus,
            context,
            table.id,
            fields,
            rawRows.flatMap((row) => (typeof row.__id === 'string' ? [row.__id] : []))
          )
        : undefined;
      signal.throwIfAborted();
      for (const rawRow of rawRows) {
        signal.throwIfAborted();
        const values = recordFields?.get(String(rawRow.__id ?? ''));
        yield headers.map((header) => {
          const value = rawRow[header] !== undefined ? rawRow[header] : values?.[header];
          const serializeDegradedCell = degradedCellSerializers.get(header);
          // Legacy export wrote a degraded cross-base field as text: no JSON for a link, and
          // no repeated title for a multiple-value lookup. Falsy cells keep the raw value so
          // 0 and false do not become the empty string.
          return serializeDegradedCell && value
            ? serializeCsvValue(serializeDegradedCell(value))
            : serializeCsvValue(value);
        });
      }
      batch += 1;
      processedRows += rawRows.length;
      onProgress?.('table_data_progress', table.name, {
        type: 'progress',
        phase: 'table_data_progress',
        tableId: table.id,
        tableName: table.name,
        processedRows,
        batchProcessedRows: rawRows.length,
        currentBatch: batch,
      });
    }
  }

  private async getPhysicalColumnNames(db: ExportDb, dbTableName: string): Promise<string[]> {
    const [schemaName, tableName] = splitDbTableName(dbTableName);
    const result = await sql<{ column_name: string }>`
      select "column_name"
      from "information_schema"."columns"
      where "table_schema" = ${schemaName}
        and "table_name" = ${tableName}
      order by "ordinal_position" asc
    `.execute(db);
    return result.rows.map((row) => row.column_name);
  }

  private async getRawRows(
    db: ExportDb,
    dbTableName: string,
    headers: string[],
    afterAutoNumber: unknown
  ): Promise<Array<Record<string, unknown>>> {
    const selectedColumns = headers.filter((header) => header !== '' && !header.includes('\u0000'));
    if (!selectedColumns.length) return [];
    // Keyset instead of OFFSET: each page costs the same, and rows inserted or deleted
    // mid-export (there is no snapshot here) can no longer shift pages into skips/duplicates.
    // The cursor column is selected separately; it is a system field and never a CSV header.
    const result = await sql<Record<string, unknown>>`
      select ${sql.join(selectedColumns.map((column) => sql.id(column)))},
        ${sql.id(autoNumberColumn)}
      from ${identifier(dbTableName)}
      ${afterAutoNumber === undefined ? sql`` : sql`where ${sql.id(autoNumberColumn)} > ${afterAutoNumber}`}
      order by ${sql.id(autoNumberColumn)} asc
      limit ${csvChunkSize}
    `.execute(db);
    return [...result.rows];
  }

  private async getRecordFieldsByDbName(
    queryBus: IQueryBus,
    context: IExecutionContext,
    tableId: string,
    fields: FieldRow[],
    recordIds: string[]
  ): Promise<Map<string, Record<string, unknown>>> {
    if (recordIds.length === 0) return new Map();

    const commandResult = ListTableRecordsQuery.create({
      tableId,
      fieldKeyType: FieldKeyType.Id,
      selectedRecordIds: recordIds,
      limit: recordIds.length,
      ignoreViewQuery: true,
    });
    if (commandResult.isErr()) {
      throw new Error(commandResult.error.message);
    }

    const result = await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(
      context,
      commandResult.value
    );
    if (result.isErr()) {
      throw new Error(result.error.message);
    }

    const dbFieldNameByFieldId = new Map(fields.map((field) => [field.id, field.db_field_name]));
    return new Map(
      result.value.records.map((record) => [
        record.id,
        Object.fromEntries(
          Object.entries(record.fields).flatMap(([fieldId, value]) => {
            const dbFieldName = dbFieldNameByFieldId.get(fieldId);
            return dbFieldName ? [[dbFieldName, value]] : [];
          })
        ),
      ])
    );
  }

  private async *getAttachmentMetadataPages(
    dataDb: ExportDb,
    metaDb: ExportDb,
    tables: TableRow[],
    signal: AbortSignal
  ): AsyncGenerator<{
    rows: readonly AttachmentMetadataRow[];
    names: ReadonlyMap<string, string>;
  }> {
    // Only identities grow with the ZIP entry index; file bodies and metadata stay paged.
    const seen = new Set<string>();
    const tableIds = tables.map((table) => table.id);
    for await (const refs of iterateAttachmentTableRefs(
      dataDb as never,
      metaDb as never,
      { tableIds },
      { pageSize: csvChunkSize, signal }
    )) {
      const names = new Map<string, string>();
      for (const ref of refs) {
        if (!ref.token || seen.has(ref.token)) continue;
        names.set(ref.token, ref.name);
      }
      const tokens = [...names.keys()];
      if (!tokens.length) continue;
      for (const token of tokens) seen.add(token);
      signal.throwIfAborted();
      const result = await sql<AttachmentMetadataRow>`
        select a."id", a."token", a."hash", a."size", a."mimetype", a."path",
          a."width", a."height", a."deleted_time", a."created_time", a."created_by",
          a."last_modified_by", a."thumbnail_path"
        from "attachments" a
        where a."token" in (${sql.join(tokens.map((token) => sql`${token}`))})
          and a."deleted_time" is null
      `.execute(metaDb);
      signal.throwIfAborted();
      if (result.rows.length) yield { rows: result.rows, names };
    }
  }

  private async appendAttachments(
    dataDb: ExportDb,
    metaDb: ExportDb,
    filePath: string,
    tables: TableRow[],
    archive: archiver.Archiver,
    signal: AbortSignal
  ) {
    const bucket = StorageAdapter.getBucket(UploadType.Table);
    for await (const { rows, names } of this.getAttachmentMetadataPages(
      dataDb,
      metaDb,
      tables,
      signal
    )) {
      // A row is only as trustworthy as whatever wrote it: an object from a
      // backend-only dir never goes into the archive.
      for (const attachment of rows.filter(({ path }) => isServableObjectKey(path))) {
        const suffix = names.get(attachment.token)?.split('.').pop();
        await this.appendFileToArchive(
          archive,
          bucket,
          attachment.path,
          `${filePath}/${attachment.token}${suffix ? `.${suffix}` : ''}`,
          signal
        );
        const thumbnails = JSON.parse(attachment.thumbnail_path ?? '{}') as Record<string, string>;
        const thumbnailPaths = Object.values(thumbnails).filter(isServableObjectKey);
        for (const thumbnailPath of thumbnailPaths) {
          const fileName = thumbnailPath.split('/').pop();
          if (fileName) {
            await this.appendFileToArchive(
              archive,
              bucket,
              thumbnailPath,
              `${filePath}/thumbnail__${fileName}.${suffix || 'jpg'}`,
              signal
            );
          }
        }
      }
    }
  }

  private async appendAttachmentsDataCsv(
    dataDb: ExportDb,
    metaDb: ExportDb,
    filePath: string,
    tables: TableRow[],
    archive: archiver.Archiver,
    signal: AbortSignal
  ) {
    const columns = [
      ['id', 'id'],
      ['token', 'token'],
      ['hash', 'hash'],
      ['size', 'size'],
      ['mimetype', 'mimetype'],
      ['path', 'path'],
      ['width', 'width'],
      ['height', 'height'],
      ['deletedTime', 'deleted_time'],
      ['createdTime', 'created_time'],
      ['createdBy', 'created_by'],
      ['lastModifiedBy', 'last_modified_by'],
      ['thumbnailPath', 'thumbnail_path'],
    ] as const;
    const pages = this.getAttachmentMetadataPages(dataDb, metaDb, tables, signal);
    const records = (async function* () {
      for await (const { rows } of pages) {
        for (const row of rows) {
          signal.throwIfAborted();
          yield columns.map(([, column]) => serializeCsvValue(row[column]));
        }
      }
    })();
    try {
      const first = await records.next();
      if (first.done) return;
      const rows = (async function* () {
        yield first.value;
        yield* records;
      })();
      await appendBaseExportEntry(
        archive,
        createBaseExportCsvStream(
          columns.map(([header]) => header),
          rows,
          signal
        ),
        `${filePath}/attachments.csv`,
        signal
      );
    } finally {
      await records.return();
    }
  }

  private async appendFileToArchive(
    archive: archiver.Archiver,
    bucket: string,
    s3Path: string,
    archivePath: string,
    signal: AbortSignal
  ): Promise<void> {
    const storage = this.storageAdapter;
    const source = Readable.from(
      (async function* () {
        signal.throwIfAborted();
        const body = await storage.downloadFile(bucket, s3Path);
        const destroyBody = () => body.destroy();
        signal.addEventListener('abort', destroyBody, { once: true });
        try {
          signal.throwIfAborted();
          for await (const chunk of body) {
            signal.throwIfAborted();
            yield chunk;
          }
        } finally {
          signal.removeEventListener('abort', destroyBody);
          body.destroy();
        }
      })(),
      { objectMode: false, highWaterMark: 64 * 1024 }
    );
    await appendBaseExportEntry(archive, source, archivePath, signal);
  }

  private captureExportError(
    error: unknown,
    context: { baseId: string; includeData: boolean; baseName?: string }
  ) {
    const err = error instanceof Error ? error : new Error(String(error));
    const userId = this.cls.get('user.id');

    Sentry.withScope((scope) => {
      scope.setTag('feature', 'base-export-v2');
      scope.setContext('base-export-v2', {
        ...context,
        userId,
      });
      scope.setLevel?.('error');
      Sentry.captureException(err);
    });

    this.logger.error(`export v2 base zip failed: ${err.message}`, err.stack ?? undefined);
  }

  private async notifyExportResult(
    baseId: string,
    message: string | ILocalization<I18nPath>,
    result?: {
      status: 'success' | 'failed' | 'cancelled';
      previewUrl?: string;
      attachment?: { name: string; path: string };
      errorMessage?: string;
    }
  ) {
    const userId = this.cls.get('user.id');
    this.eventEmitterService.emit(Events.BASE_EXPORT_COMPLETE, {
      status: result?.status,
      previewUrl: result?.previewUrl,
      attachment: result?.attachment,
      errorMessage: result?.errorMessage,
    });
    await this.notificationService.sendExportBaseResultNotify({
      baseId,
      toUserId: userId,
      message,
    });
  }
}
