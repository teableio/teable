import { pipeline, Readable, Transform } from 'node:stream';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  IColumnMetaRo,
  IFieldRo,
  IFilter,
  ILinkFieldOptions,
  IUserFieldOptions,
  IViewOptions,
  IViewRo,
  IViewVo,
  ViewType,
  CellValueType,
} from '@teable/core';
import {
  FieldAIActionType,
  FieldKeyType,
  FieldType,
  HttpErrorCode,
  Relationship,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  ICreateTableWithDefault,
  IImportAirtableAnalyzeRo,
  IImportAirtableAnalyzeVo,
  IImportAirtableIssue,
  IImportAirtableRo,
  IImportAirtableVo,
  ITableFullVo,
} from '@teable/openapi';
import {
  BaseNodeResourceType,
  CollaboratorType,
  CreateRecordAction,
  PrincipalType,
  UploadType,
} from '@teable/openapi';
import type { ResolvedTableDataSafetyLimitConfig } from '@teable/v2-core';
import { CustomHttpException } from '../../custom.exception';
import { baseDisplayName } from '../../utils/base-name';
import { mapWithConcurrency } from '../../utils/map-with-concurrency';
import { AiService } from '../ai/ai.service';
import { AttachmentsService } from '../attachments/attachments.service';
import StorageAdapter from '../attachments/plugins/adapter';
import { InjectStorageAdapter } from '../attachments/plugins/storage';
import { AuditScope } from '../audit/audit-scope';
import { auditBaseCreated } from '../base/base-create-audit';
import { BaseService } from '../base/base.service';
import { BaseNodeService } from '../base-node/base-node.service';
import { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
import { TableOpenApiV2Service } from '../table/open-api/table-open-api-v2.service';
import { ViewOpenApiV2Service } from '../view/open-api/view-open-api-v2.service';
import { AirtableApiClient, AirtableIteratorExpiredError } from './airtable-api.client';
import { listReferencedFieldIds, replaceReferencedFieldIds } from './airtable-formula-translator';
import { AirtableLinkRowSpill, type ISpilledLinkRow } from './airtable-link-spill';
import {
  convertAirtableCellValue,
  convertCollaboratorCellValue,
  extractLinkedRecordIds,
  type IResolvedSpaceUser,
} from './airtable-record-converter';
import type {
  IAirtableImportPlan,
  IAirtableTablePlan,
  IPlannedDirectField,
  IPlannedLinkField,
} from './airtable-schema-mapper';
import { buildAirtableImportPlan } from './airtable-schema-mapper';
import type { IAirtableFilterGroup } from './airtable-share.client';
import { AirtableShareClient, AirtableShareError } from './airtable-share.client';
import {
  AIRTABLE_IMPORT_TOKEN_RESOLVER,
  type IAirtableImportTokenResolver,
} from './airtable-token-resolver';
import {
  listAirtableFilterColumnIds,
  mapAirtableFilter,
  mapAirtableViewConfig,
  type IImportFieldMeta,
  type IMappedViewConfig,
  type IViewConfigMapperContext,
} from './airtable-view-config-mapper';
import type { IAirtableAttachment, IAirtableRecord, IAirtableTable } from './airtable.types';

export interface IAirtableImportProgress {
  phase: string;
  detail?: string;
  tableName?: string;
  tableIndex?: number;
  totalTables?: number;
  processedRows?: number;
}

export type IAirtableImportProgressReporter = (progress: IAirtableImportProgress) => void;

/**
 * Told the base the import writes into as soon as that base exists, before
 * anything else can fail, so a caller tracking the import always knows where a
 * failed or interrupted one left its data.
 */
export type IAirtableImportBaseListener = (baseId: string) => void;

const linkUpdateBatchSize = 100;
const attachmentConcurrency = 3;
// Stall watchdog for one attachment transfer: aborts only when NO bytes move
// for this window (a silently dropped connection otherwise blocks the import
// forever). A slow-but-flowing transfer of any size is never interrupted.
const attachmentStallTimeoutMs = 60_000;
const maxListRestarts = 2;
const unknownErrorText = 'unknown error';

/** The table refused a name another of its fields already has. */
const isFieldNameTakenError = (error: unknown): boolean =>
  error instanceof CustomHttpException &&
  error.data?.localization?.i18nKey === 'httpErrors.field.fieldNameAlreadyExists';

interface ILinkFieldRuntime {
  plan: IPlannedLinkField;
  tableAirtableId: string;
  relationship: Relationship;
}

interface IPendingField {
  airtableFieldId: string;
  tableId: string;
  tableName: string;
  fromType: 'formula' | 'multipleLookupValues' | 'rollup';
  kind: 'formula' | 'lookup' | 'rollup';
  dependsOn: string[];
  ro: IFieldRo;
  unmappedFilter?: IUnmappedRollupFilter;
}

interface IUnmappedRollupFilter {
  foreignTableId: string;
  source: IAirtableFilterGroup;
}

/** A created Teable view paired with the Airtable view its config comes from. */
interface IViewConfigTarget {
  airtableViewId: string;
  teableViewId: string;
  teableViewType: ViewType;
  tableId: string;
  tableName: string;
  viewName: string;
}

@Injectable()
export class AirtableImportService {
  private readonly logger = new Logger(AirtableImportService.name);

  constructor(
    private readonly baseService: BaseService,
    private readonly tableOpenApiV2Service: TableOpenApiV2Service,
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    private readonly fieldOpenApiV2Service: FieldOpenApiV2Service,
    private readonly viewOpenApiV2Service: ViewOpenApiV2Service,
    private readonly attachmentsService: AttachmentsService,
    private readonly prismaService: PrismaService,
    private readonly aiService: AiService,
    private readonly baseNodeService: BaseNodeService,
    @InjectStorageAdapter() private readonly storageAdapter: StorageAdapter,
    // Explicit @Inject after a token-based one (SWC drops design:paramtypes in this position).
    @Inject(AuditScope) private readonly audit: AuditScope,
    @Optional()
    @Inject(AIRTABLE_IMPORT_TOKEN_RESOLVER)
    private readonly tokenResolver?: IAirtableImportTokenResolver
  ) {}

  /**
   * Stages link-cell spill parts in the deployment's blob storage
   * (local/S3/MinIO), mirroring how the .tea import streams its data files —
   * no container-local temp files.
   */
  private createLinkSpill(): AirtableLinkRowSpill {
    const bucket = StorageAdapter.getBucket(UploadType.Import);
    return new AirtableLinkRowSpill({
      upload: async (path, data) => {
        await this.storageAdapter.uploadFileStream(bucket, path, data);
      },
      download: async (path) => {
        const stream = await this.storageAdapter.downloadFile(bucket, path);
        return stream instanceof Readable
          ? stream
          : // eslint-disable-next-line @typescript-eslint/no-explicit-any
            Readable.fromWeb(stream as any);
      },
      cleanup: async (dir) => {
        await this.storageAdapter.deleteDir(bucket, dir);
      },
    });
  }

  /**
   * Builds the per-request access token provider. With an integrationId the
   * token stays server-side and is refreshed by the resolver; a raw
   * accessToken (direct API usage) is used as-is.
   */
  private createClient(ro: { integrationId?: string; accessToken?: string }): AirtableApiClient {
    if (ro.integrationId) {
      const resolver = this.tokenResolver;
      if (!resolver) {
        throw new CustomHttpException(
          'Airtable integrations are not available on this instance',
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      const integrationId = ro.integrationId;
      return new AirtableApiClient(() => resolver.resolveAccessToken(integrationId));
    }
    if (!ro.accessToken) {
      throw new CustomHttpException(
        'Either integrationId or accessToken is required',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    const accessToken = ro.accessToken;
    return new AirtableApiClient(() => accessToken);
  }

  async analyze(ro: IImportAirtableAnalyzeRo): Promise<IImportAirtableAnalyzeVo> {
    const client = this.createClient(ro);
    if (!ro.airtableBaseId) {
      const bases = await client.listBases();
      return {
        bases: bases
          .filter((base) => base.permissionLevel !== 'none')
          .map(({ id, name, permissionLevel }) => ({ id, name, permissionLevel })),
      };
    }

    const tables = await client.getBaseSchema(ro.airtableBaseId);
    const plan = buildAirtableImportPlan(tables);
    return {
      base: {
        id: ro.airtableBaseId,
        tables: tables.map((table) => ({
          id: table.id,
          name: table.name,
          fieldCount: table.fields.length,
          viewCount: table.views.length,
          ...(table.description ? { description: table.description } : {}),
          // The schema is already in hand to count these — surfacing the names,
          // types and the author's own notes costs nothing and lets callers
          // describe the base without importing it (or reading any record).
          fields: table.fields.map((field) => ({
            name: field.name,
            type: field.type,
            ...(field.description ? { description: field.description } : {}),
          })),
        })),
        issues: plan.issues,
      },
    };
  }

  /**
   * One audit operation per import, so the tables and records it creates carry `base.import` (a new
   * base) or `table.import` (tables added to an existing base) as their rootAction.
   */
  async importBase(
    ro: IImportAirtableRo,
    onProgress?: IAirtableImportProgressReporter,
    onBaseResolved?: IAirtableImportBaseListener
  ): Promise<IImportAirtableVo> {
    return this.audit.withOperation(
      {
        rootAction: ro.baseId ? CreateRecordAction.Import : CreateRecordAction.BaseImport,
        resourceId: ro.baseId ?? ro.spaceId,
      },
      () => this.runImport(ro, onProgress, onBaseResolved)
    );
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity -- orchestrates the linear import pipeline
  private async runImport(
    ro: IImportAirtableRo,
    onProgress?: IAirtableImportProgressReporter,
    onBaseResolved?: IAirtableImportBaseListener
  ): Promise<IImportAirtableVo> {
    const importRecords = ro.importRecords ?? true;
    const importAttachments = ro.importAttachments ?? true;
    const importViewConfig = ro.importViewConfig === true;
    const progress = (event: IAirtableImportProgress) => onProgress?.(event);
    const client = this.createClient(ro);
    const startedAt = Date.now();

    progress({ phase: 'fetching_schema' });
    const airtableTables = await client.getBaseSchema(ro.airtableBaseId);
    this.logger.log(
      `[airtable-import] start airtableBase=${ro.airtableBaseId} target=${ro.baseId ?? 'new'} ` +
        `tables=${airtableTables.length} source=${ro.integrationId ? 'integration' : 'pat'} ` +
        `records=${importRecords} attachments=${importAttachments} viewConfig=${importViewConfig}`
    );

    // Resolve and validate the shared-base link up front (fail fast on a wrong or
    // private link) and read the base model it unlocks, which carries the rollup
    // aggregations the official API never exposes — so rollups can be recreated
    // live instead of snapshotted.
    const shareClient = importViewConfig ? await this.resolveShareClient(ro) : undefined;
    const rollupSources = shareClient ? await shareClient.fetchApplicationModel() : undefined;

    const plan = buildAirtableImportPlan(airtableTables, rollupSources);
    const issues: IImportAirtableIssue[] = [...plan.issues];
    const totalTables = plan.tables.length;

    // Import into an existing base (adding its tables) or create a fresh one.
    // spaceId is only needed to create a new base; for an existing base the
    // base's own space is used (see user-field resolution below).
    let base;
    if (ro.baseId) {
      base = await this.baseService.getBaseById(ro.baseId);
      onBaseResolved?.(base.id);
    } else {
      if (!ro.spaceId) {
        throw new CustomHttpException(
          'spaceId is required when baseId is not provided.',
          HttpErrorCode.VALIDATION_ERROR
        );
      }
      progress({ phase: 'creating_base', detail: ro.baseName });
      base = await this.baseService.createBase({
        spaceId: ro.spaceId,
        name: ro.baseName ?? 'Imported project',
      });
      onBaseResolved?.(base.id);
      // The stream route has no controller BASE_CREATE event to record the new base.
      await auditBaseCreated(this.audit, base, {
        importSource: 'airtable',
        airtableBaseId: ro.airtableBaseId,
      });
    }
    const aiModelKey = await this.resolveAiModelKey(base.id);

    // airtable table id -> created teable table id
    const tableIdMap: Record<string, string> = {};
    const tableViewIds: Record<string, string[]> = {};
    // airtable view id -> created teable view id; used for a link's
    // "limit record selection to a view", regardless of importViewConfig.
    const viewIdMap: Record<string, string> = {};
    const viewTargets: IViewConfigTarget[] = [];
    const viewLimits = await this.tableOpenApiV2Service.getTableSchemaLimits(base.id);
    for (const [index, tablePlan] of plan.tables.entries()) {
      progress({
        phase: 'creating_table',
        tableName: tablePlan.name,
        tableIndex: index + 1,
        totalTables,
      });
      const { table, views: createdViews } = await this.createTableWithViews({
        baseId: base.id,
        tablePlan,
        createRo: {
          name: tablePlan.name,
          description: tablePlan.description,
          fieldKeyType: FieldKeyType.Id,
          fields: tablePlan.fields.map((field) =>
            this.applyAiConfig(field, aiModelKey, plan.fieldIdMap, tablePlan.name, issues)
          ),
          records: [],
        },
        viewLimits,
        issues,
      });
      tableIdMap[tablePlan.airtableTableId] = table.id;
      if (ro.folderId && ro.baseId) {
        // best-effort: on failure the table stays at root via node reconciliation
        await this.baseNodeService
          .attachResourceToParent({
            baseId: base.id,
            parentId: ro.folderId,
            resourceType: BaseNodeResourceType.Table,
            resourceId: table.id,
          })
          .catch((e) => {
            this.logger.warn(
              `[airtable-import] failed to attach table ${table.id} to folder ${ro.folderId}`,
              e
            );
          });
      }
      tableViewIds[table.id] = createdViews.flatMap((view) => (view ? [view.id] : []));
      tablePlan.viewSources.forEach((source, viewIndex) => {
        const createdView = createdViews[viewIndex];
        if (createdView?.type === source.teableViewType) {
          viewIdMap[source.airtableViewId] = createdView.id;
        }
      });
      if (importViewConfig) {
        this.collectViewTargets(tablePlan, table.id, createdViews, viewTargets);
      }
    }

    // Complete the table structure before data with link fields only — they
    // follow the relationship Airtable declares. Derived fields (lookups,
    // counts) and view configuration are applied AFTER the records, so a field
    // that cannot be computed degrades to a reported issue instead of breaking
    // record/link writes and aborting the whole import.
    progress({ phase: 'creating_links' });
    const linkRuntimes = await this.createLinkFields({ plan, tableIdMap, viewIdMap, issues });

    // Memory bounds for large bases: record pages, inserts, attachment
    // transfers and link writes are all streamed/batched. The only data kept
    // for the whole run is the old->new record id map of tables that links
    // point at (needed to remap link cells); buffered link rows spill to the
    // blob storage.
    const linkTargetTables = new Set(
      plan.tables.flatMap((table) => table.linkFields.map((link) => link.airtableForeignTableId))
    );
    const recordIdMaps = new Map<string, Map<string, string>>();
    // Single-link fields whose data turned out to hold several links — relaxed
    // to many-to-many before fill so no link is dropped (Airtable's single-link
    // is a soft per-cell preference, not an enforced 1:1).
    const linkFieldsWithMulti = new Set<string>();
    const linkSpill = this.createLinkSpill();

    try {
      if (importRecords) {
        // Resolve user fields against the base's actual space, not ro.spaceId —
        // for an existing-base import the two can differ (ro.spaceId is optional
        // there), and the base's members are the correct mapping target.
        const usersByEmail = await this.getSpaceUsersByEmail(base.spaceId);
        for (const [index, tablePlan] of plan.tables.entries()) {
          await this.importTableRecords({
            client,
            ro,
            tablePlan,
            tableIndex: index + 1,
            totalTables,
            tableId: tableIdMap[tablePlan.airtableTableId],
            usersByEmail,
            importAttachments,
            recordIdMaps,
            linkSpill,
            linkFieldsWithMulti,
            issues,
            progress,
          });
          if (!linkTargetTables.has(tablePlan.airtableTableId)) {
            // The map was only needed for in-table restart deduplication.
            recordIdMaps.delete(tablePlan.airtableTableId);
          }
        }

        await this.relaxOversizedSingleLinks({
          plan,
          linkRuntimes,
          linkFieldsWithMulti,
          tableIdMap,
          issues,
        });

        await this.fillLinkValues({
          plan,
          tableIdMap,
          linkRuntimes,
          recordIdMaps,
          linkSpill,
          issues,
          progress,
        });
      }
    } finally {
      await linkSpill.cleanup();
    }

    // Derived fields are computed over the imported data; create them last so a
    // single uncomputable field is reported, never fatal to the whole import.
    const lookupsReadingFormulas = await this.createLookupFields(plan, tableIdMap, issues);
    await this.createCountFields(plan, tableIdMap, issues);
    await this.createFieldsInDependencyOrder({
      fields: [
        ...this.planFormulaFields(plan, tableIdMap),
        ...lookupsReadingFormulas,
        ...this.planRollupFields(plan, tableIdMap, issues),
      ],
      plan,
      airtableTables,
      issues,
    });

    // Restore Airtable's field order: links and derived fields are created in
    // later phases and would otherwise sit at the end. Rewrite each view's
    // column order to the source table's field order so the layout matches.
    await this.reorderFields({
      airtableTables,
      tableIdMap,
      tableViewIds,
      fieldIdMap: plan.fieldIdMap,
    });

    // View configuration last: every field now exists, so sorts/groups that
    // reference a lookup or count resolve too.
    if (shareClient) {
      await this.applyViewConfigs({
        shareClient,
        airtableTables,
        plan,
        viewTargets,
        issues,
        progress,
      });
    }

    this.logImportOutcome(ro, base.id, tableIdMap, plan.fieldIdMap, issues, startedAt);
    progress({ phase: 'import_done', detail: baseDisplayName(base.name) });
    return {
      base,
      tableIdMap,
      fieldIdMap: plan.fieldIdMap,
      issues,
    };
  }

  /**
   * Emits structured, collectable logs of an import's outcome: one summary line
   * (counts + issue breakdown + duration) and one line per issue (which field /
   * view degraded or was skipped, and why). Skips are `warn`, degrades are `log`,
   * so a log pipeline can alert on the former and aggregate both by type/reason.
   */
  /**
   * Restores the source field order. Plain fields are created in order with the
   * table, but links and derived fields (lookup/count/rollup/formula) are added
   * in later phases and land at the end; this rewrites every view's column order
   * to the Airtable table's field order. Best-effort — a failure is logged, not
   * fatal, since the data is already imported.
   */
  private async reorderFields(params: {
    airtableTables: IAirtableTable[];
    tableIdMap: Record<string, string>;
    tableViewIds: Record<string, string[]>;
    fieldIdMap: Record<string, string>;
  }): Promise<void> {
    const { airtableTables, tableIdMap, tableViewIds, fieldIdMap } = params;
    for (const airtableTable of airtableTables) {
      const tableId = tableIdMap[airtableTable.id];
      const viewIds = tableViewIds[tableId] ?? [];
      if (!tableId || viewIds.length === 0) continue;
      const createdFields = await this.fetchFieldMeta(tableId).catch((error) => {
        this.logger.warn(
          `[airtable-import] failed to load fields for ${airtableTable.name} (${tableId}), reordering with all planned fields: ${
            error instanceof Error ? error.message : 'error'
          }`
        );
        return undefined;
      });
      const columnMetaRo = airtableTable.fields
        .map((field) => fieldIdMap[field.id])
        .filter((id): id is string => Boolean(id) && createdFields?.has(id) !== false)
        .map((fieldId, order) => ({ fieldId, columnMeta: { order } }));
      if (columnMetaRo.length === 0) continue;
      for (const viewId of viewIds) {
        try {
          await this.viewOpenApiV2Service.updateColumnMeta(
            tableId,
            viewId,
            columnMetaRo as IColumnMetaRo
          );
        } catch (error) {
          this.logger.warn(
            `[airtable-import] reorder failed for ${airtableTable.name}: ${
              error instanceof Error ? error.message : 'error'
            }`
          );
        }
      }
    }
  }

  private logImportOutcome(
    ro: IImportAirtableRo,
    baseId: string,
    tableIdMap: Record<string, string>,
    fieldIdMap: Record<string, string>,
    issues: IImportAirtableIssue[],
    startedAt: number
  ): void {
    const byCode = issues.reduce<Record<string, number>>((acc, issue) => {
      acc[issue.code] = (acc[issue.code] ?? 0) + 1;
      return acc;
    }, {});
    this.logger.log(
      `[airtable-import] done base=${baseId} airtableBase=${ro.airtableBaseId} ` +
        `tables=${Object.keys(tableIdMap).length} fields=${Object.keys(fieldIdMap).length} ` +
        `issues=${issues.length} byCode=${JSON.stringify(byCode)} durationMs=${Date.now() - startedAt}`
    );
    for (const issue of issues) {
      const target = `${issue.tableName}/${issue.fieldName ?? issue.viewName ?? '?'}`;
      const change = issue.toType ? ` -> ${issue.toType}` : issue.reason ? `: ${issue.reason}` : '';
      const line = `[airtable-import] ${issue.code} base=${baseId} ${target} (from=${issue.fromType ?? '?'}${change})`;
      if (issue.code === 'fieldSkipped' || issue.code === 'viewSkipped') {
        this.logger.warn(line);
      } else {
        this.logger.log(line);
      }
    }
  }

  /**
   * Resolves the AI model used for imported Airtable aiText fields from the
   * base's AI configuration (space integration or instance settings). Returns
   * undefined when no AI model is configured.
   */
  private async resolveAiModelKey(baseId: string): Promise<string | undefined> {
    try {
      const config = await this.aiService.getAIConfig(baseId);
      return config.chatModel?.lg || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Turns an Airtable aiText field into a Teable AI field (custom prompt with
   * field references) when an AI model is available; otherwise keeps the
   * plain long-text snapshot and reports the degradation.
   */
  private applyAiConfig(
    planned: IPlannedDirectField,
    aiModelKey: string | undefined,
    fieldIdMap: Record<string, string>,
    tableName: string,
    issues: IImportAirtableIssue[]
  ): IFieldRo {
    if (!planned.aiPromptParts) {
      return planned.ro;
    }
    const prompt = planned.aiPromptParts
      .map((part) => {
        if (part.text != null) return part.text;
        const teableFieldId = part.airtableFieldId && fieldIdMap[part.airtableFieldId];
        if (teableFieldId) return `{${teableFieldId}}`;
        return part.fieldName ?? '';
      })
      .join('');

    if (!aiModelKey || !prompt.trim()) {
      issues.push({
        code: 'fieldDegraded',
        tableName,
        fieldName: planned.ro.name as string,
        fromType: 'aiText',
        toType: 'longText snapshot',
        reason: aiModelKey ? 'the AI prompt is empty' : 'no AI model is configured',
      });
      return planned.ro;
    }

    return {
      ...planned.ro,
      aiConfig: {
        type: FieldAIActionType.Customization,
        modelKey: aiModelKey,
        prompt,
        // Keep imported snapshot values; users can enable auto-fill later to
        // avoid triggering a generation for every imported record.
        isAutoFill: false,
      },
    } as IFieldRo;
  }

  private async resolveShareClient(ro: IImportAirtableRo): Promise<AirtableShareClient> {
    const shareClient = new AirtableShareClient();
    try {
      await shareClient.resolveShare(ro.shareLink ?? '', ro.airtableBaseId);
      shareClient.assertBaseMatch(ro.airtableBaseId);
    } catch (error) {
      if (error instanceof AirtableShareError) {
        throw new CustomHttpException(error.message, HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.import.failed',
            context: { detail: error.message },
          },
        });
      }
      throw error;
    }
    return shareClient;
  }

  /**
   * Pairs each created Teable view with the Airtable view it came from. The v2
   * create-table mapper preserves view order, so the i-th created view matches
   * the i-th planned source; the type guard skips any unexpected drift.
   */
  private collectViewTargets(
    tablePlan: IAirtableTablePlan,
    tableId: string,
    createdViews: Array<{ id: string; type: ViewType; name: string } | undefined>,
    targets: IViewConfigTarget[]
  ) {
    tablePlan.viewSources.forEach((source, index) => {
      const created = createdViews[index];
      if (!created || created.type !== source.teableViewType) return;
      targets.push({
        airtableViewId: source.airtableViewId,
        teableViewId: created.id,
        teableViewType: source.teableViewType,
        tableId,
        tableName: tablePlan.name,
        viewName: (tablePlan.views[index]?.name as string) ?? created.name,
      });
    });
  }

  /**
   * Creates a table with its planned views. One create request may carry only
   * `maxCreateTableViews` views, so the rest are added one by one once the
   * table exists, up to `maxViewsPerTable` in total. A view past that total, or
   * one whose creation fails, is reported as skipped instead of aborting the
   * whole import. The returned views stay index-aligned with `tablePlan.views`,
   * holding `undefined` for each view that was not created.
   */
  private async createTableWithViews(params: {
    baseId: string;
    tablePlan: IAirtableTablePlan;
    createRo: Omit<ICreateTableWithDefault, 'views'>;
    viewLimits: Pick<
      ResolvedTableDataSafetyLimitConfig['tableSchema'],
      'maxCreateTableViews' | 'maxViewsPerTable'
    >;
    issues: IImportAirtableIssue[];
  }): Promise<{ table: ITableFullVo; views: Array<IViewVo | undefined> }> {
    const { baseId, tablePlan, createRo, viewLimits, issues } = params;
    const plannedViews = tablePlan.views;
    const initialCount = Math.max(
      1,
      Math.min(plannedViews.length, viewLimits.maxViewsPerTable, viewLimits.maxCreateTableViews)
    );

    const table = await this.tableOpenApiV2Service.createTable(baseId, {
      ...createRo,
      views: plannedViews.slice(0, initialCount),
    });
    const views: Array<IViewVo | undefined> = Array.from(
      { length: initialCount },
      (_, index) => table.views?.[index]
    );

    const skipView = (view: IViewRo, reason: string) => {
      issues.push({
        code: 'viewSkipped',
        tableName: tablePlan.name,
        viewName: view.name ?? '',
        fromType: view.type,
        reason,
      });
      views.push(undefined);
    };
    // Count only views that exist: the `undefined` placeholders of failed views
    // keep the alignment but must not use up the per-table total.
    let createdCount = views.filter(Boolean).length;
    for (const view of plannedViews.slice(initialCount)) {
      if (createdCount >= viewLimits.maxViewsPerTable) {
        skipView(view, `the table already has the maximum of ${viewLimits.maxViewsPerTable} views`);
        continue;
      }
      try {
        views.push(await this.viewOpenApiV2Service.createView(table.id, view));
        createdCount += 1;
      } catch (error) {
        skipView(view, error instanceof Error ? error.message : String(error));
      }
    }
    return { table, views };
  }

  /**
   * Reads each view's configuration from the shared base and applies the mapped
   * filter/sort/grouping/options. Every view and every aspect is isolated so a
   * single failure degrades to an issue without affecting the rest.
   */
  private async applyViewConfigs(params: {
    shareClient: AirtableShareClient;
    airtableTables: IAirtableTable[];
    plan: IAirtableImportPlan;
    viewTargets: IViewConfigTarget[];
    issues: IImportAirtableIssue[];
    progress: (event: IAirtableImportProgress) => void;
  }) {
    const { shareClient, airtableTables, plan, viewTargets, issues, progress } = params;
    if (viewTargets.length === 0) return;
    progress({ phase: 'applying_view_config' });

    const optionNames = this.buildSelectOptionNames(airtableTables);
    const fieldMetaByTable = new Map<string, Map<string, IImportFieldMeta>>();

    for (const target of viewTargets) {
      try {
        const config = await shareClient.fetchViewConfig(target.airtableViewId);
        let metaMap = fieldMetaByTable.get(target.tableId);
        if (!metaMap) {
          metaMap = await this.fetchFieldMeta(target.tableId);
          fieldMetaByTable.set(target.tableId, metaMap);
        }
        const ctx: IViewConfigMapperContext = {
          resolveField: (columnId) => {
            const teableFieldId = plan.fieldIdMap[columnId];
            return teableFieldId ? metaMap?.get(teableFieldId) : undefined;
          },
          resolveSelectOptionName: (columnId, optionId) => optionNames.get(columnId)?.get(optionId),
        };
        const mapped = mapAirtableViewConfig({
          teableViewType: target.teableViewType,
          config,
          ctx,
          tableName: target.tableName,
          viewName: target.viewName,
          issues,
        });
        await this.applyMappedViewConfig(target, mapped, issues);
      } catch (error) {
        this.logger.warn(
          `Failed to import view config for "${target.viewName}": ${
            error instanceof Error ? error.message : unknownErrorText
          }`
        );
        issues.push({
          code: 'viewConfigDegraded',
          tableName: target.tableName,
          viewName: target.viewName,
          reason: 'could not read the view configuration from the shared base',
        });
      }
    }
  }

  private async applyMappedViewConfig(
    target: IViewConfigTarget,
    mapped: IMappedViewConfig,
    issues: IImportAirtableIssue[]
  ) {
    const apply = async (label: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        this.logger.warn(
          `Failed to apply ${label} to view "${target.viewName}": ${
            error instanceof Error ? error.message : unknownErrorText
          }`
        );
        issues.push({
          code: 'viewConfigDegraded',
          tableName: target.tableName,
          viewName: target.viewName,
          reason: `could not apply ${label}`,
        });
      }
    };

    if (mapped.columnMeta) {
      await apply('column visibility and order', () =>
        this.viewOpenApiV2Service.updateColumnMeta(
          target.tableId,
          target.teableViewId,
          mapped.columnMeta!
        )
      );
    }
    if (mapped.filter) {
      await apply('filters', () =>
        this.viewOpenApiV2Service.updateFilter(target.tableId, target.teableViewId, {
          filter: mapped.filter!,
        })
      );
    }
    if (mapped.sort) {
      await apply('sorting', () =>
        this.viewOpenApiV2Service.updateSort(target.tableId, target.teableViewId, {
          sort: mapped.sort!,
        })
      );
    }
    if (mapped.group) {
      await apply('grouping', () =>
        this.viewOpenApiV2Service.updateGroup(target.tableId, target.teableViewId, {
          group: mapped.group!,
        })
      );
    }
    if (mapped.options) {
      await apply('view options', () =>
        this.viewOpenApiV2Service.updateOptions(
          target.tableId,
          target.teableViewId,
          mapped.options as IViewOptions
        )
      );
    }
  }

  /** airtable select field id -> (option id -> option name) for filter mapping. */
  private buildSelectOptionNames(tables: IAirtableTable[]): Map<string, Map<string, string>> {
    const map = new Map<string, Map<string, string>>();
    const selectFields = tables.flatMap((table) =>
      table.fields.filter(
        (field) => field.type === 'singleSelect' || field.type === 'multipleSelects'
      )
    );
    for (const field of selectFields) {
      const choices = field.options?.choices;
      if (!Array.isArray(choices)) continue;
      const byId = new Map<string, string>();
      for (const choice of choices) {
        // Trimmed to match the created Teable option names (see mapSelectChoices).
        if (choice?.id && typeof choice.name === 'string') byId.set(choice.id, choice.name.trim());
      }
      map.set(field.id, byId);
    }
    return map;
  }

  private async fetchFieldMeta(tableId: string): Promise<Map<string, IImportFieldMeta>> {
    const fields = await this.prismaService.field.findMany({
      where: { tableId, deletedTime: null },
      select: { id: true, type: true, cellValueType: true, isMultipleCellValue: true },
    });
    return new Map(
      fields.map((field) => [
        field.id,
        {
          fieldId: field.id,
          type: field.type as FieldType,
          cellValueType: field.cellValueType as CellValueType,
          isMultipleCellValue: field.isMultipleCellValue === true,
        },
      ])
    );
  }

  private async getSpaceUsersByEmail(spaceId: string): Promise<Map<string, IResolvedSpaceUser>> {
    const collaborators = await this.prismaService.collaborator.findMany({
      where: {
        resourceId: spaceId,
        resourceType: CollaboratorType.Space,
        principalType: PrincipalType.User,
      },
      select: { principalId: true },
    });
    if (collaborators.length === 0) {
      return new Map();
    }
    const users = await this.prismaService.user.findMany({
      where: {
        id: { in: collaborators.map(({ principalId }) => principalId) },
        deletedTime: null,
      },
      select: { id: true, name: true, email: true },
    });
    return new Map(
      users.map((user) => [
        user.email.toLowerCase(),
        { id: user.id, name: user.name, email: user.email },
      ])
    );
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async importTableRecords(params: {
    client: AirtableApiClient;
    ro: IImportAirtableRo;
    tablePlan: IAirtableTablePlan;
    tableIndex: number;
    totalTables: number;
    tableId: string;
    usersByEmail: Map<string, IResolvedSpaceUser>;
    importAttachments: boolean;
    recordIdMaps: Map<string, Map<string, string>>;
    linkSpill: AirtableLinkRowSpill;
    linkFieldsWithMulti: Set<string>;
    issues: IImportAirtableIssue[];
    progress: (event: IAirtableImportProgress) => void;
  }) {
    const {
      client,
      ro,
      tablePlan,
      tableIndex,
      totalTables,
      tableId,
      usersByEmail,
      importAttachments,
      recordIdMaps,
      linkSpill,
      linkFieldsWithMulti,
      issues,
      progress,
    } = params;

    progress({
      phase: 'table_records_start',
      tableName: tablePlan.name,
      tableIndex,
      totalTables,
    });

    const recordIdMap = new Map<string, string>();
    recordIdMaps.set(tablePlan.airtableTableId, recordIdMap);
    const droppedCollaborators = new Map<string, number>();
    const failedAttachments = new Map<string, { count: number; firstError: string }>();
    let processedRows = 0;
    let restarts = 0;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        for await (const page of client.listRecords(ro.airtableBaseId, tablePlan.airtableTableId)) {
          // After an iterator restart, skip already imported records.
          const records = page.filter((record) => !recordIdMap.has(record.id));
          if (records.length === 0) continue;

          const payloads = await this.buildRecordPayloads({
            tablePlan,
            records,
            usersByEmail,
            importAttachments,
            droppedCollaborators,
            failedAttachments,
          });
          // Teable assigns each create batch a descending order, which flips the
          // rows in the view. Send the batch reversed so records keep the source
          // order, then map results back by their original index.
          const created = await this.recordOpenApiV2Service.createRecords(tableId, {
            fieldKeyType: FieldKeyType.Id,
            typecast: true,
            records: payloads.slice().reverse(),
          });
          const createdInOrder = created.records.slice().reverse();
          records.forEach((record, recordIndex) => {
            const createdRecord = createdInOrder[recordIndex];
            if (createdRecord) {
              recordIdMap.set(record.id, createdRecord.id);
            }
          });
          await this.collectLinkRows({
            tablePlan,
            records,
            createdIds: createdInOrder.map((record) => record?.id),
            linkSpill,
            linkFieldsWithMulti,
          });

          processedRows += records.length;
          progress({
            phase: 'table_records_progress',
            tableName: tablePlan.name,
            tableIndex,
            totalTables,
            processedRows,
          });
        }
        break;
      } catch (error) {
        if (error instanceof AirtableIteratorExpiredError && restarts < maxListRestarts) {
          restarts++;
          this.logger.warn(
            `Airtable list-records iterator expired for table ${tablePlan.airtableTableId}, restarting (${restarts}/${maxListRestarts})`
          );
          continue;
        }
        throw error;
      }
    }

    for (const [fieldName, count] of droppedCollaborators) {
      issues.push({
        code: 'valuesDropped',
        tableName: tablePlan.name,
        fieldName,
        count,
        reason: 'collaborator is not a member of the space',
      });
    }
    for (const [fieldName, { count, firstError }] of failedAttachments) {
      issues.push({
        code: 'valuesDropped',
        tableName: tablePlan.name,
        fieldName,
        count,
        reason: `attachment download failed: ${firstError}`,
      });
    }

    progress({
      phase: 'table_records_done',
      tableName: tablePlan.name,
      tableIndex,
      totalTables,
      processedRows,
    });
  }

  private async buildRecordPayloads(params: {
    tablePlan: IAirtableTablePlan;
    records: IAirtableRecord[];
    usersByEmail: Map<string, IResolvedSpaceUser>;
    importAttachments: boolean;
    droppedCollaborators: Map<string, number>;
    failedAttachments: Map<string, { count: number; firstError: string }>;
  }): Promise<Array<{ fields: Record<string, unknown> }>> {
    const {
      tablePlan,
      records,
      usersByEmail,
      importAttachments,
      droppedCollaborators,
      failedAttachments,
    } = params;

    // eslint-disable-next-line sonarjs/cognitive-complexity
    const payloads = records.map((record) => {
      const fields: Record<string, unknown> = {};
      for (const planned of tablePlan.fields) {
        const raw = record.fields[planned.airtableFieldId];
        if (raw == null) continue;
        const fieldId = planned.ro.id as string;
        if (planned.converter === 'user') {
          const isMultiple = (planned.ro.options as IUserFieldOptions)?.isMultiple === true;
          const { value, droppedCount } = convertCollaboratorCellValue(
            raw,
            usersByEmail,
            isMultiple
          );
          if (droppedCount > 0) {
            const name = planned.ro.name as string;
            droppedCollaborators.set(name, (droppedCollaborators.get(name) ?? 0) + droppedCount);
          }
          if (value !== undefined) fields[fieldId] = value;
          continue;
        }
        if (planned.converter === 'attachment') {
          continue; // handled below, needs async upload
        }
        const value = convertAirtableCellValue(planned.converter, raw);
        if (value !== undefined) fields[fieldId] = value;
      }
      return { fields };
    });

    if (importAttachments) {
      const attachmentFields = tablePlan.fields.filter(
        (planned) => planned.converter === 'attachment'
      );
      const cells: Array<{
        payloadIndex: number;
        fieldId: string;
        fieldName: string;
        attachments: IAirtableAttachment[];
      }> = [];
      records.forEach((record, payloadIndex) => {
        for (const planned of attachmentFields) {
          const raw = record.fields[planned.airtableFieldId];
          if (!Array.isArray(raw) || raw.length === 0) continue;
          cells.push({
            payloadIndex,
            fieldId: planned.ro.id as string,
            fieldName: planned.ro.name as string,
            attachments: raw as IAirtableAttachment[],
          });
        }
      });

      await mapWithConcurrency(cells, attachmentConcurrency, async (cell) => {
        const items = [];
        for (const attachment of cell.attachments) {
          if (typeof attachment?.url !== 'string') continue;
          try {
            items.push(await this.transferAttachment(attachment));
          } catch (error) {
            const message = error instanceof Error ? error.message : unknownErrorText;
            this.logger.warn(
              `Failed to migrate Airtable attachment "${attachment.filename}": ${message}`
            );
            const failure = failedAttachments.get(cell.fieldName);
            failedAttachments.set(cell.fieldName, {
              count: (failure?.count ?? 0) + 1,
              firstError: failure?.firstError ?? message.slice(0, 200),
            });
          }
        }
        if (items.length > 0) {
          payloads[cell.payloadIndex].fields[cell.fieldId] = items;
        }
      });
    }

    return payloads;
  }

  /**
   * Streams an attachment straight from the Airtable CDN into the storage
   * backend - no temp file. Airtable provides the size up front, which the
   * presigned upload requires.
   */
  private async transferAttachment(attachment: IAirtableAttachment) {
    // Airtable gives the size up front, so reject an over-limit attachment
    // before opening the CDN socket at all.
    const maxSize = this.attachmentsService.thresholdConfig.maxOpenapiAttachmentUploadSize;
    if (attachment.size && attachment.size > maxSize) {
      throw new Error(
        `attachment "${attachment.filename}" (${attachment.size} bytes) exceeds the ${maxSize}-byte upload limit`
      );
    }
    // The watchdog resets on every chunk that moves through the transfer, so
    // it fires when either side goes dead: a dropped download stops producing
    // chunks, and a stalled storage upload stops consuming them (backpressure)
    // — or, once the download has drained, stops the race below.
    const controller = new AbortController();
    let onStall!: (error: Error) => void;
    const stalled = new Promise<never>((_, reject) => {
      onStall = reject;
    });
    // The watchdog can fire while the fetch below is still awaiting headers,
    // before Promise.race() observes this promise — keep the rejection handled.
    stalled.catch(() => undefined);
    const monitor = new Transform({
      transform(chunk, _encoding, callback) {
        stallTimer.refresh();
        callback(null, chunk);
      },
    });
    // Same pre-consumer window: destroy(error) before pipeline() attaches
    // would otherwise raise an unhandled 'error' event and crash the process.
    monitor.on('error', () => undefined);
    const stallTimer = setTimeout(() => {
      const error = new Error(`attachment transfer stalled for ${attachmentStallTimeoutMs}ms`);
      controller.abort(error);
      monitor.destroy(error);
      onStall(error);
    }, attachmentStallTimeoutMs);
    try {
      const response = await fetch(attachment.url, { signal: controller.signal });
      if (!response.ok || !response.body) {
        // Release the socket instead of holding it until GC (expired CDN
        // links make this a common path).
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`download failed with status ${response.status}`);
      }
      const rawContentLength = response.headers.get('content-length');
      const contentLength =
        attachment.size ?? (rawContentLength === null ? Number.NaN : Number(rawContentLength));
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        await response.body.cancel();
        throw new Error('attachment size is unknown');
      }
      const contentType =
        attachment.type ?? response.headers.get('content-type') ?? 'application/octet-stream';
      // pipeline() into the monitor rather than a bare on('data') listener: a
      // data listener would start the flow before uploadFromStream attaches
      // its consumer and silently drop those chunks, while the Transform
      // buffers them with backpressure. pipeline also tears down the CDN
      // socket when either side fails. A download error is surfaced through
      // onStall so the transfer fails immediately with the real cause even if
      // axios has not attached its consumer yet (it would otherwise hang on
      // the destroyed stream until the watchdog mislabels it as a stall).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pipeline(Readable.fromWeb(response.body as any), monitor, (error) => {
        if (error) onStall(error);
      });
      // The signal also cancels the storage PUT when the watchdog fires after
      // the download has drained (destroying an ended stream cannot).
      const upload = this.attachmentsService.uploadFromStream(
        monitor,
        { filename: attachment.filename, contentType, contentLength },
        UploadType.Table,
        { signal: controller.signal }
      );
      // The watchdog may win the race; the losing upload's late rejection
      // must not surface as an unhandled rejection.
      upload.catch(() => undefined);
      try {
        return await Promise.race([upload, stalled]);
      } catch (error) {
        // Release the still-open CDN socket on any upload failure (e.g. the
        // size-limit check) instead of leaking it.
        monitor.destroy();
        throw error;
      }
    } finally {
      clearTimeout(stallTimer);
    }
  }

  private async collectLinkRows(params: {
    tablePlan: IAirtableTablePlan;
    records: IAirtableRecord[];
    createdIds: Array<string | undefined>;
    linkSpill: AirtableLinkRowSpill;
    linkFieldsWithMulti: Set<string>;
  }) {
    const { tablePlan, records, createdIds, linkSpill, linkFieldsWithMulti } = params;
    if (tablePlan.linkFields.length === 0) return;

    const rows: ISpilledLinkRow[] = [];
    records.forEach((record, index) => {
      const teableRecordId = createdIds[index];
      if (!teableRecordId) return;
      const cells: ISpilledLinkRow['cells'] = [];
      for (const linkField of tablePlan.linkFields) {
        const ids = extractLinkedRecordIds(record.fields[linkField.airtableFieldId]);
        if (ids.length === 0) continue;
        // Airtable's single-link is a soft per-cell limit, so a "single" field's
        // data can still hold several links; remember those so the field is
        // relaxed to many-to-many instead of truncating them.
        if (ids.length > 1) linkFieldsWithMulti.add(linkField.airtableFieldId);
        cells.push({ airtableFieldId: linkField.airtableFieldId, ids });
      }
      if (cells.length > 0) {
        rows.push({ teableRecordId, cells });
      }
    });
    await linkSpill.append(tablePlan.airtableTableId, rows);
  }

  /**
   * Follows the relationship Airtable declares. One-to-* variants are not
   * used because foreign-side uniqueness cannot be guaranteed before the
   * records arrive; cells that violate a single link are truncated at fill
   * time and reported.
   */
  private decideRelationship(linkField: IPlannedLinkField): Relationship {
    return linkField.prefersSingle ? Relationship.ManyOne : Relationship.ManyMany;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async createLinkFields(params: {
    plan: IAirtableImportPlan;
    tableIdMap: Record<string, string>;
    viewIdMap: Record<string, string>;
    issues: IImportAirtableIssue[];
  }): Promise<Map<string, ILinkFieldRuntime>> {
    const { plan, tableIdMap, viewIdMap, issues } = params;
    const runtimes = new Map<string, ILinkFieldRuntime>();

    for (const tablePlan of plan.tables) {
      const tableId = tableIdMap[tablePlan.airtableTableId];
      for (const linkField of tablePlan.linkFields) {
        const relationship = this.decideRelationship(linkField);
        // Airtable's "limit record selection to a view" -> Teable filterByViewId.
        // The referenced view lives in the foreign table; skip (and report) when it
        // did not import so an invalid view id is never set.
        let filterByViewId: string | undefined;
        if (linkField.viewIdForRecordSelection) {
          filterByViewId = viewIdMap[linkField.viewIdForRecordSelection];
          if (!filterByViewId) {
            issues.push({
              code: 'viewConfigDegraded',
              tableName: tablePlan.name,
              fieldName: linkField.name,
              reason: 'record-selection view was not imported',
            });
          }
        }
        const fieldRo = {
          id: linkField.teableFieldId,
          name: linkField.name,
          description: linkField.description,
          type: FieldType.Link,
          options: {
            relationship,
            foreignTableId: tableIdMap[linkField.airtableForeignTableId],
            isOneWay: linkField.inverse == null,
            ...(filterByViewId ? { filterByViewId } : {}),
          },
        } as IFieldRo;
        try {
          const created = await this.fieldOpenApiV2Service.createField(tableId, fieldRo);
          plan.fieldIdMap[linkField.airtableFieldId] = created.id;
          runtimes.set(linkField.airtableFieldId, {
            plan: linkField,
            tableAirtableId: tablePlan.airtableTableId,
            relationship,
          });

          const symmetricFieldId = (created.options as ILinkFieldOptions)?.symmetricFieldId;
          if (linkField.inverse && symmetricFieldId) {
            plan.fieldIdMap[linkField.inverse.airtableFieldId] = symmetricFieldId;
            try {
              await this.renameSymmetricLinkField(
                tableIdMap[linkField.airtableForeignTableId],
                symmetricFieldId,
                linkField.inverse.name
              );
            } catch (error) {
              const issue = await this.describeSymmetricRenameFailure({
                error,
                tableId: tableIdMap[linkField.airtableForeignTableId],
                tableName:
                  plan.tables.find(
                    (candidate) => candidate.airtableTableId === linkField.airtableForeignTableId
                  )?.name ?? linkField.airtableForeignTableId,
                fieldId: symmetricFieldId,
                name: linkField.inverse.name,
              });
              if (issue) issues.push(issue);
            }
          }
        } catch (error) {
          this.logger.warn(
            `Failed to create link field "${linkField.name}": ${
              error instanceof Error ? error.message : unknownErrorText
            }`
          );
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: linkField.name,
            fromType: 'multipleRecordLinks',
            reason: 'failed to create link field',
          });
        }
      }
    }
    return runtimes;
  }

  /**
   * The link works whatever its symmetric field is called, so a failed rename
   * is reported, not fatal. The field is read back first: the rename can have
   * taken effect even though the call failed afterwards, and then there is
   * nothing to report.
   */
  private async describeSymmetricRenameFailure(params: {
    error: unknown;
    tableId: string;
    tableName: string;
    fieldId: string;
    name: string;
  }): Promise<IImportAirtableIssue | undefined> {
    const { error, tableId, tableName, fieldId, name } = params;
    const reason = error instanceof Error ? error.message : unknownErrorText;
    const keptName = await this.fieldOpenApiV2Service.getField(tableId, fieldId).then(
      (field) => field.name,
      () => undefined
    );
    // Field names are compared trimmed, as the table does.
    if (keptName !== undefined && keptName.trim() === name.trim()) {
      this.logger.debug(
        `Symmetric link field "${name}" has its Airtable name although the rename reported: ${reason}`
      );
      return undefined;
    }
    this.logger.warn(`Failed to rename symmetric link field to "${name}": ${reason}`);
    // A taken name needs no further explanation once the kept name is known;
    // any other cause is passed on as it was reported.
    const nameTaken = keptName !== undefined && isFieldNameTakenError(error);
    return {
      code: 'fieldRenamed',
      tableName,
      fieldName: name,
      ...(keptName === undefined ? {} : { keptName }),
      ...(nameTaken ? {} : { reason }),
    };
  }

  /**
   * Renames the symmetric link field Teable auto-creates for a two-way link to
   * the Airtable inverse field's name. A plain field update drops the owning
   * link field; convert keeps the link by re-specifying its full options.
   */
  private async renameSymmetricLinkField(tableId: string, fieldId: string, name: string) {
    const symmetric = await this.fieldOpenApiV2Service.getField(tableId, fieldId);
    await this.fieldOpenApiV2Service.convertField(tableId, fieldId, {
      name,
      type: symmetric.type,
      options: symmetric.options,
    } as Parameters<FieldOpenApiV2Service['convertField']>[2]);
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async createLookupFields(
    plan: IAirtableImportPlan,
    tableIdMap: Record<string, string>,
    issues: IImportAirtableIssue[]
  ): Promise<IPendingField[]> {
    const lookupsReadingFormulas: IPendingField[] = [];
    for (const tablePlan of plan.tables) {
      const tableId = tableIdMap[tablePlan.airtableTableId];
      for (const lookupField of tablePlan.lookupFields) {
        const foreignPlan = plan.tables.find(
          (candidate) => candidate.airtableTableId === lookupField.airtableForeignTableId
        );
        const targetField = foreignPlan?.fields.find(
          (candidate) => candidate.airtableFieldId === lookupField.airtableTargetFieldId
        );
        const targetFormula = foreignPlan?.formulaFields.find(
          (candidate) => candidate.airtableFieldId === lookupField.airtableTargetFieldId
        );
        const targetType = targetField?.ro.type ?? (targetFormula && FieldType.Formula);
        const linkFieldId = plan.fieldIdMap[lookupField.airtableLinkFieldId];
        const lookupFieldId = plan.fieldIdMap[lookupField.airtableTargetFieldId];
        if (!targetType || !linkFieldId || !lookupFieldId) {
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: lookupField.name,
            fromType: 'multipleLookupValues',
            reason: 'link or target field was not imported',
          });
          continue;
        }
        const fieldRo = {
          id: lookupField.teableFieldId,
          name: lookupField.name,
          description: lookupField.description,
          type: targetType,
          isLookup: true,
          lookupOptions: {
            foreignTableId: tableIdMap[lookupField.airtableForeignTableId],
            linkFieldId,
            lookupFieldId,
          },
        } as IFieldRo;
        if (!targetField) {
          lookupsReadingFormulas.push({
            airtableFieldId: lookupField.airtableFieldId,
            tableId,
            tableName: tablePlan.name,
            fromType: 'multipleLookupValues',
            kind: 'lookup',
            dependsOn: [lookupField.airtableTargetFieldId],
            ro: fieldRo,
          });
          continue;
        }
        try {
          await this.fieldOpenApiV2Service.createField(tableId, fieldRo);
        } catch (error) {
          this.logger.warn(
            `Failed to create lookup field "${lookupField.name}": ${
              error instanceof Error ? error.message : unknownErrorText
            }`
          );
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: lookupField.name,
            fromType: 'multipleLookupValues',
            reason: `failed to create lookup field: ${
              error instanceof Error ? error.message : unknownErrorText
            }`,
          });
        }
      }
    }
    return lookupsReadingFormulas;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async createCountFields(
    plan: IAirtableImportPlan,
    tableIdMap: Record<string, string>,
    issues: IImportAirtableIssue[]
  ) {
    for (const tablePlan of plan.tables) {
      const tableId = tableIdMap[tablePlan.airtableTableId];
      for (const countField of tablePlan.countFields) {
        const foreignPlan = plan.tables.find(
          (candidate) => candidate.airtableTableId === countField.airtableForeignTableId
        );
        const linkFieldId = plan.fieldIdMap[countField.airtableLinkFieldId];
        const foreignPrimary = foreignPlan?.fields[0];
        if (!linkFieldId || !foreignPrimary) {
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: countField.name,
            fromType: 'count',
            reason: 'link field was not imported',
          });
          continue;
        }
        const fieldRo = {
          id: countField.teableFieldId,
          name: countField.name,
          description: countField.description,
          type: FieldType.Rollup,
          options: { expression: 'countall({values})' },
          lookupOptions: {
            foreignTableId: tableIdMap[countField.airtableForeignTableId],
            linkFieldId,
            lookupFieldId: foreignPrimary.ro.id as string,
          },
        } as IFieldRo;
        try {
          await this.fieldOpenApiV2Service.createField(tableId, fieldRo);
        } catch (error) {
          this.logger.warn(
            `Failed to create count field "${countField.name}": ${
              error instanceof Error ? error.message : unknownErrorText
            }`
          );
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: countField.name,
            fromType: 'count',
            reason: `failed to create rollup field: ${
              error instanceof Error ? error.message : unknownErrorText
            }`,
          });
        }
      }
    }
  }

  private planRollupFields(
    plan: IAirtableImportPlan,
    tableIdMap: Record<string, string>,
    issues: IImportAirtableIssue[]
  ): IPendingField[] {
    const rollups: IPendingField[] = [];
    for (const tablePlan of plan.tables) {
      for (const rollupField of tablePlan.rollupFields) {
        const linkFieldId = plan.fieldIdMap[rollupField.airtableLinkFieldId];
        const lookupFieldId = plan.fieldIdMap[rollupField.airtableForeignFieldId];
        const foreignTableId = tableIdMap[rollupField.airtableForeignTableId];
        if (!linkFieldId || !lookupFieldId || !foreignTableId) {
          issues.push({
            code: 'fieldSkipped',
            tableName: tablePlan.name,
            fieldName: rollupField.name,
            fromType: 'rollup',
            reason: 'link or rolled-up field was not imported',
          });
          continue;
        }
        rollups.push({
          airtableFieldId: rollupField.airtableFieldId,
          tableId: tableIdMap[tablePlan.airtableTableId],
          tableName: tablePlan.name,
          fromType: 'rollup',
          kind: 'rollup',
          dependsOn: [
            rollupField.airtableForeignFieldId,
            ...(rollupField.filter ? listAirtableFilterColumnIds(rollupField.filter) : []),
          ],
          ro: {
            id: rollupField.teableFieldId,
            name: rollupField.name,
            description: rollupField.description,
            type: FieldType.Rollup,
            options: { expression: rollupField.expression },
            lookupOptions: { foreignTableId, linkFieldId, lookupFieldId },
          } as IFieldRo,
          unmappedFilter: rollupField.filter
            ? { foreignTableId, source: rollupField.filter }
            : undefined,
        });
      }
    }
    return rollups;
  }

  private planFormulaFields(
    plan: IAirtableImportPlan,
    tableIdMap: Record<string, string>
  ): IPendingField[] {
    return plan.tables.flatMap((tablePlan) =>
      tablePlan.formulaFields.map((formulaField): IPendingField => ({
        airtableFieldId: formulaField.airtableFieldId,
        tableId: tableIdMap[tablePlan.airtableTableId],
        tableName: tablePlan.name,
        fromType: 'formula',
        kind: 'formula',
        dependsOn: listReferencedFieldIds(formulaField.expression),
        ro: {
          id: formulaField.teableFieldId,
          name: formulaField.name,
          description: formulaField.description,
          type: FieldType.Formula,
          options: {
            expression: replaceReferencedFieldIds(
              formulaField.expression,
              (airtableFieldId) => plan.fieldIdMap[airtableFieldId]
            ),
          },
        } as IFieldRo,
      }))
    );
  }

  private async createFieldsInDependencyOrder(params: {
    fields: IPendingField[];
    plan: IAirtableImportPlan;
    airtableTables: IAirtableTable[];
    issues: IImportAirtableIssue[];
  }) {
    const { fields, plan, airtableTables, issues } = params;
    const optionNames = this.buildSelectOptionNames(airtableTables);
    let pending = fields;
    while (pending.length > 0) {
      const pendingIds = new Set(pending.map((field) => field.airtableFieldId));
      const ready = pending.filter((field) => !field.dependsOn.some((id) => pendingIds.has(id)));
      const isCircular = ready.length === 0;
      const batch = new Set(isCircular ? pending : ready);
      const failures = new Map<IPendingField, unknown>();
      for (const field of batch) {
        try {
          await this.createPendingField({ field, plan, optionNames, issues });
        } catch (error) {
          failures.set(field, error);
        }
      }
      const canRetry = isCircular && failures.size < batch.size;
      if (!canRetry) this.reportUncreatedFields(failures, issues);
      pending = pending.filter((field) => !batch.has(field) || (canRetry && failures.has(field)));
    }
  }

  private async createPendingField(params: {
    field: IPendingField;
    plan: IAirtableImportPlan;
    optionNames: Map<string, Map<string, string>>;
    issues: IImportAirtableIssue[];
  }) {
    const { field, plan, optionNames, issues } = params;
    const { filter, droppedConditions } = field.unmappedFilter
      ? await this.mapRollupFilter(field.unmappedFilter, plan, optionNames)
      : { filter: undefined, droppedConditions: 0 };
    const fieldRo = filter
      ? ({ ...field.ro, lookupOptions: { ...field.ro.lookupOptions, filter } } as IFieldRo)
      : field.ro;
    await this.fieldOpenApiV2Service.createField(field.tableId, fieldRo);
    if (droppedConditions > 0) {
      issues.push({
        code: 'fieldDegraded',
        tableName: field.tableName,
        fieldName: field.ro.name,
        fromType: field.fromType,
        toType: `live rollup (${droppedConditions} filter condition(s) dropped)`,
      });
    }
  }

  private reportUncreatedFields(
    failures: Map<IPendingField, unknown>,
    issues: IImportAirtableIssue[]
  ) {
    for (const [field, error] of failures) {
      const reason = error instanceof Error ? error.message : unknownErrorText;
      this.logger.warn(`Failed to create ${field.kind} field "${field.ro.name}": ${reason}`);
      issues.push({
        code: 'fieldSkipped',
        tableName: field.tableName,
        fieldName: field.ro.name,
        fromType: field.fromType,
        reason: `failed to create ${field.kind} field: ${reason}`,
      });
    }
  }

  private async mapRollupFilter(
    unmappedFilter: IUnmappedRollupFilter,
    plan: IAirtableImportPlan,
    optionNames: Map<string, Map<string, string>>
  ): Promise<{ filter: IFilter | undefined; droppedConditions: number }> {
    const metaMap = await this.fetchFieldMeta(unmappedFilter.foreignTableId);
    let droppedConditions = 0;
    const ctx: IViewConfigMapperContext = {
      resolveField: (columnId) => {
        const teableFieldId = plan.fieldIdMap[columnId];
        return teableFieldId ? metaMap.get(teableFieldId) : undefined;
      },
      resolveSelectOptionName: (columnId, optionId) => optionNames.get(columnId)?.get(optionId),
    };
    const filter = mapAirtableFilter(unmappedFilter.source, ctx, () => {
      droppedConditions += 1;
    });
    return { filter, droppedConditions };
  }

  /**
   * Airtable's "single record link" is a soft per-cell limit, not enforced
   * uniqueness — a single-link field's data can still hold several links (e.g.
   * the side of a 1:1 that several records point at). Teable's ManyOne would
   * truncate those, so relax any single link whose data actually held multiple
   * values to a many-to-many link (lossless) and report it, instead of dropping
   * links. Runs before fill, while the field is still empty, so the conversion
   * is trivially safe; a failed conversion falls back to truncate-and-report.
   */
  private async relaxOversizedSingleLinks(params: {
    plan: IAirtableImportPlan;
    linkRuntimes: Map<string, ILinkFieldRuntime>;
    linkFieldsWithMulti: Set<string>;
    tableIdMap: Record<string, string>;
    issues: IImportAirtableIssue[];
  }): Promise<void> {
    const { plan, linkRuntimes, linkFieldsWithMulti, tableIdMap, issues } = params;
    const tableNameByAirtableId = new Map(plan.tables.map((t) => [t.airtableTableId, t.name]));
    for (const runtime of linkRuntimes.values()) {
      if (runtime.relationship !== Relationship.ManyOne) continue;
      if (!linkFieldsWithMulti.has(runtime.plan.airtableFieldId)) continue;
      const tableId = tableIdMap[runtime.tableAirtableId];
      try {
        await this.fieldOpenApiV2Service.convertField(tableId, runtime.plan.teableFieldId, {
          name: runtime.plan.name,
          type: FieldType.Link,
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: tableIdMap[runtime.plan.airtableForeignTableId],
            isOneWay: runtime.plan.inverse == null,
          },
        } as Parameters<FieldOpenApiV2Service['convertField']>[2]);
        runtime.relationship = Relationship.ManyMany;
        issues.push({
          code: 'fieldDegraded',
          tableName: tableNameByAirtableId.get(runtime.tableAirtableId) ?? '',
          fieldName: runtime.plan.name,
          fromType: 'multipleRecordLinks',
          toType: 'many-to-many link',
          reason: 'single-link data contained multiple links; kept them all',
        });
      } catch (error) {
        // Keep ManyOne — fillLinkValues truncates the over-capacity cells and
        // reports them, so the import still succeeds.
        this.logger.warn(
          `[airtable-import] could not relax single link "${runtime.plan.name}": ${
            error instanceof Error ? error.message : 'error'
          }`
        );
      }
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async fillLinkValues(params: {
    plan: IAirtableImportPlan;
    tableIdMap: Record<string, string>;
    linkRuntimes: Map<string, ILinkFieldRuntime>;
    recordIdMaps: Map<string, Map<string, string>>;
    linkSpill: AirtableLinkRowSpill;
    issues: IImportAirtableIssue[];
    progress: (event: IAirtableImportProgress) => void;
  }) {
    const { plan, tableIdMap, linkRuntimes, recordIdMaps, linkSpill, issues, progress } = params;

    for (const tablePlan of plan.tables) {
      if (tablePlan.linkFields.length === 0) continue;
      const tableId = tableIdMap[tablePlan.airtableTableId];
      // Only write link fields that actually exist; one that failed to
      // materialize is skipped and reported, never fatal to the import.
      const existingFieldIds = new Set((await this.fetchFieldMeta(tableId)).keys());
      const droppedByField = new Map<string, number>();
      const truncatedByField = new Map<string, number>();
      const missingByField = new Set<string>();
      let processedRows = 0;
      let batch: Array<{ id: string; fields: Record<string, unknown> }> = [];

      const flush = async () => {
        if (batch.length === 0) return;
        await this.recordOpenApiV2Service.updateRecords(tableId, {
          fieldKeyType: FieldKeyType.Id,
          typecast: false,
          records: batch,
        });
        batch = [];
        progress({ phase: 'filling_links', tableName: tablePlan.name, processedRows });
      };

      // Rows stream back from the disk spill, so memory stays flat no matter
      // how many link cells the base contains.
      for await (const row of linkSpill.read(tablePlan.airtableTableId)) {
        processedRows++;
        const fields: Record<string, unknown> = {};
        for (const cell of row.cells) {
          const runtime = linkRuntimes.get(cell.airtableFieldId);
          const teableFieldId = plan.fieldIdMap[cell.airtableFieldId];
          if (!runtime || !teableFieldId) continue;
          if (!existingFieldIds.has(teableFieldId)) {
            missingByField.add(runtime.plan.name);
            continue;
          }
          const foreignMap = recordIdMaps.get(runtime.plan.airtableForeignTableId);
          const mappedIds = cell.ids
            .map((id) => foreignMap?.get(id))
            .filter((id): id is string => id != null);
          const droppedCount = cell.ids.length - mappedIds.length;
          if (droppedCount > 0) {
            droppedByField.set(
              runtime.plan.name,
              (droppedByField.get(runtime.plan.name) ?? 0) + droppedCount
            );
          }
          if (mappedIds.length === 0) continue;
          const isSingle = runtime.relationship === Relationship.ManyOne;
          if (isSingle && mappedIds.length > 1) {
            // The Airtable field declared single links but the data disagrees.
            truncatedByField.set(
              runtime.plan.name,
              (truncatedByField.get(runtime.plan.name) ?? 0) + mappedIds.length - 1
            );
          }
          fields[teableFieldId] = isSingle ? { id: mappedIds[0] } : mappedIds.map((id) => ({ id }));
        }
        if (Object.keys(fields).length > 0) {
          batch.push({ id: row.teableRecordId, fields });
          if (batch.length >= linkUpdateBatchSize) {
            await flush();
          }
        }
      }
      await flush();

      for (const [fieldName, count] of droppedByField) {
        issues.push({
          code: 'valuesDropped',
          tableName: tablePlan.name,
          fieldName,
          count,
          reason: 'linked record not found',
        });
      }
      for (const [fieldName, count] of truncatedByField) {
        issues.push({
          code: 'valuesDropped',
          tableName: tablePlan.name,
          fieldName,
          count,
          reason: 'kept only the first record of a single-link field',
        });
      }
      for (const fieldName of missingByField) {
        issues.push({
          code: 'fieldSkipped',
          tableName: tablePlan.name,
          fieldName,
          fromType: 'multipleRecordLinks',
          reason: 'link field was not created; its values were skipped',
        });
      }
    }
  }
}
