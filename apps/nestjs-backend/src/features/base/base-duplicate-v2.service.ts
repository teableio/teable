import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { IDateFieldOptions, ILinkFieldOptions } from '@teable/core';
import { FieldType } from '@teable/core';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import {
  BaseDuplicateMode,
  BaseNodeResourceType,
  isCopyToExistingBaseMode,
  type IBaseJson,
  type ICreateBaseVo,
  type ICrossSpaceBaseAffectedField,
  type IDuplicateBaseRo,
} from '@teable/openapi';
import { v2PostgresDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  PostgresTableRepository,
  v2PostgresStateTokens,
  type V1TeableDatabase,
} from '@teable/v2-adapter-repository-postgres';
import type { HostPreviewConcern, PreviewEffect, PreviewIssue } from '@teable/v2-command-explain';
import { mapDomainErrorToHttpStatus } from '@teable/v2-contract-http';
import {
  DeleteTableCommand,
  DuplicateBaseCommand,
  isValidTimeZone,
  TableByIdSpec,
  TableId,
  v2CoreTokens,
  type BulkCopySourceLinkField,
  type DuplicateBaseRecordReadOptions,
  type DomainError,
  type DotTeaFieldInput,
  type DuplicateBaseResult,
  type DuplicateBaseSource,
  type IExecutionContext,
  type ICommandBus,
  type ITableFieldPersistenceDTO,
  type ITableMapper,
  type ITablePersistenceDTO,
  type ITableRepository,
  type NormalizedDotTeaField,
  type NormalizedDotTeaStructure,
} from '@teable/v2-core';
import { normalizeFields, normalizeImportedFieldDependencies } from '@teable/v2-dottea';
import { Knex } from 'knex';
import type { Kysely } from 'kysely';
import { groupBy, omit } from 'lodash';
import { InjectModel } from 'nest-knexjs';
import { ClsService } from 'nestjs-cls';
import type { PoolClient } from 'pg';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { DATA_KNEX } from '../../global/knex/knex.module';
import type { IClsStore } from '../../types/cls';
import { baseDisplayName } from '../../utils/base-name';
import { AuditScope } from '../audit/audit-scope';
import { ProvisionAttemptService } from '../table-provision/provision-attempt.service';
import { resolveProvisionWindows } from '../table-provision/provision-reconciliation-decision';
import { withStagedTemplateSnapshot } from '../template/template-snapshot.helper';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../v2/v2-execution-context.factory';
import { throwV2Error } from '../v2/v2-http-error';
import { BaseExportStructureService } from './base-export-structure.service';
import type { BaseImportProgressCallback, IBaseHostIdMaps } from './base-import-contract';
import { BaseImportV2Service } from './base-import-v2.service';
import {
  existingTablesSql,
  findUntransferableTableIds,
  liveOwnedTablesSql,
  quoteDbTableName,
} from './base-transfer-tables';
import {
  collectCrossSpaceAffectedFieldIds,
  extractForeignTableId,
  isCrossSpaceReferenceAllowed,
} from './cross-space-detection.util';
import {
  columnHoldsSnapshotType,
  columnTypesSql,
  DUPLICATE_SNAPSHOT_FIELD_TYPES,
  DUPLICATE_TEXT_SNAPSHOT,
  toDuplicateSnapshotType,
} from './duplicate-snapshot-field';
import {
  copiedFieldConditions,
  rewriteCopiedViewFilter,
  type CopiedFieldConditions,
} from './duplicate-view-filter';
import { adaptStructureTimeZone, mergeLinkFieldTableMaps, replaceTimeZoneDeep } from './utils';
import type { ILinkFieldTableInfo, ILinkFieldTableMap } from './utils';

const v2DuplicateReadBatchSize = 1000;

const v2DuplicateCopyBatchSize = 500;

const v2DuplicateLinkFieldBatchSize = 500;

const v2DuplicateTableIdQueryChunkSize = 100;

// A refused copy (a limit, a missing table) reaches the caller with its own status and message;
// an internal failure stays a bare 500 so its diagnostics never reach the response.
function throwDuplicateError(error: DomainError): never {
  const status = mapDomainErrorToHttpStatus(error);
  if (status < 500) throwV2Error(error, status);
  throw new Error(error.message);
}

type DuplicateStructureConfig = IBaseJson;

type DuplicateV2FieldConfig = Omit<
  DuplicateStructureConfig['tables'][number]['fields'][number],
  keyof NormalizedDotTeaField
> &
  NormalizedDotTeaField;

type DuplicateV2TableConfig = Omit<DuplicateStructureConfig['tables'][number], 'fields'> & {
  fields: DuplicateV2FieldConfig[];
};

type DuplicateV2StructureConfig = Omit<DuplicateStructureConfig, 'tables'> &
  Omit<NormalizedDotTeaStructure, 'tables'> & {
    tables: DuplicateV2TableConfig[];
  };

type DuplicateProjectionSourceField = {
  id: string;
  type: string;
  isLookup: boolean | null;
  isConditionalLookup: boolean | null;
  options: unknown;
  lookupOptions: unknown;
};

type DuplicateStructureConfigResult = {
  structure: DuplicateStructureConfig;
  sourceDbTableNameByTableId: Record<string, string>;
  fieldConversions: {
    readonly external: number;
    readonly partialSelection: number;
  };
  /** Source tables left out because no reader can load them (see findUntransferableTableIds). */
  untransferableTableIds: string[];
  /** Fields the copy keeps as text if it stops computing them (see findTextSnapshotFieldIds). */
  textSnapshotFieldIds: ReadonlySet<string>;
};

export type DuplicateBaseV2RowCountEvidence =
  | { readonly basis: 'exact'; readonly value: number }
  | {
      readonly basis: 'unknown';
      readonly reason: 'source-row-count-unavailable' | 'source-row-count-not-requested';
    };

export type DuplicateBaseV2PreviewFacts = {
  readonly input: {
    readonly fromBaseId: string;
    readonly spaceId: string;
    readonly baseId?: string;
    readonly shareId?: string;
    readonly name?: string;
    readonly nodes?: ReadonlyArray<string>;
    readonly withRecords: boolean;
    readonly timeZone?: string;
    readonly allowCrossBase: boolean;
    readonly duplicateMode: BaseDuplicateMode;
  };
  readonly selection: {
    readonly resources: number;
    readonly bases: number;
    readonly tables: number;
    readonly fields: number;
    readonly views: number;
    readonly nodes: number;
  };
  readonly records: DuplicateBaseV2RowCountEvidence;
  readonly links: {
    readonly sameSpacePreserved: number;
    readonly crossSpaceConverted: number;
    readonly optionDisabledConverted: number;
    readonly partialSelectionDisconnected: number;
    readonly unclassifiedExternal: number;
  };
  /** Views whose filter loses conditions on fields the copy stops computing. */
  readonly viewsWithRemovedFilterConditions: ReadonlyArray<DuplicateViewReference>;
};

export type DuplicateViewReference = {
  readonly tableId: string;
  readonly tableName: string;
  readonly viewId: string;
  readonly viewName: string;
};

type DuplicateBaseV2ExecutionPreparation = {
  readonly structure: DuplicateStructureConfig;
  readonly normalizedStructure: DuplicateV2StructureConfig;
  readonly tableSnapshots: ReadonlyMap<string, ITablePersistenceDTO>;
  readonly sourceTableIdMap: Record<string, string>;
  readonly sourceTableIds: string[];
  readonly sourceDbTableNameByTableId: Record<string, string>;
  readonly mergedLinkFieldTableMap: ILinkFieldTableMap;
  readonly internalLinkRelationTableMap: Record<string, V2InternalLinkFieldTableInfo[]>;
  readonly sourceLinkFields: BulkCopySourceLinkField[];
  readonly source: DuplicateBaseSource;
};

export type DuplicateBaseV2Preparation = {
  readonly preview: DuplicateBaseV2PreviewFacts;
  /** Physical execution metadata. Preview adapters must never serialize this object. */
  readonly execution: DuplicateBaseV2ExecutionPreparation;
};

export type DuplicateBaseV2HostPreviewExtension = {
  readonly resolvedConcerns: ReadonlyArray<HostPreviewConcern>;
  readonly effects: ReadonlyArray<PreviewEffect>;
  readonly blockers: ReadonlyArray<PreviewIssue>;
  readonly warnings: ReadonlyArray<PreviewIssue>;
  readonly knownCoverage: ReadonlyArray<string>;
  readonly unknownCoverage: ReadonlyArray<string>;
};

export type DuplicateBaseV2HostPreviewAdmission = {
  readonly blockers: ReadonlyArray<PreviewIssue>;
  readonly warnings: ReadonlyArray<PreviewIssue>;
  readonly knownCoverage: ReadonlyArray<string>;
  readonly unknownCoverage: ReadonlyArray<string>;
};

type DuplicateBaseStructConfigInput = Parameters<
  BaseExportStructureService['generateBaseStructConfig']
>[0] & {
  includeWorkflowRuntimeState?: boolean;
};

export type IDuplicateBaseV2Result = {
  base: ICreateBaseVo;
  tableIdMap: Record<string, string>;
  fieldIdMap: Record<string, string>;
  viewIdMap: Record<string, string>;
  recordsLength: number;
  structure: IBaseJson;
} & IBaseHostIdMaps;

type DuplicateLinkFieldRaw = {
  id: string;
  tableId: string;
  dbFieldName: string;
  isMultipleCellValue: boolean | null;
  meta: string | null;
  options: string | null;
};

type V2InternalLinkFieldTableInfo = {
  fieldId: string;
  dbFieldName: string;
  foreignTableId: string;
  lookupFieldId: string;
  relationship: string;
  fkHostTableName: string;
  selfKeyName: string;
  foreignKeyName: string;
  isOneWay: boolean;
  isMultipleCellValue: boolean;
  orderColumnName?: string;
};

type V2LinkCellItem = { id: string; title?: string };

type IDataPrismaExecutor = {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

type IDataPrismaScopedClient = IDataPrismaExecutor & {
  txClient?: () => IDataPrismaExecutor;
};

const splitPostgresTextArrayItems = (inner: string): string[] | undefined => {
  const items: string[] = [];
  let item = '';
  let inQuotes = false;

  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];

    if (inQuotes) {
      if (char === '\\') {
        index += 1;
        item += inner[index] ?? '';
        continue;
      }
      if (char === '"') {
        inQuotes = false;
        continue;
      }
      item += char;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }

    if (char === ',') {
      items.push(item);
      item = '';
      continue;
    }

    item += char;
  }

  if (inQuotes) {
    return undefined;
  }

  items.push(item);
  return items;
};

const clearInternalLinkColumns = (
  rows: Record<string, unknown>[],
  internalLinkInfo: ReadonlyArray<V2InternalLinkFieldTableInfo>
): void => {
  for (const row of rows) {
    for (const { dbFieldName } of internalLinkInfo) {
      delete row[dbFieldName];
    }
  }
};

const applyInternalLinkRelations = (
  rowsById: ReadonlyMap<string, Record<string, unknown>>,
  relations: ReadonlyMap<string, V2LinkCellItem[]>,
  info: V2InternalLinkFieldTableInfo
): void => {
  for (const [sourceRecordId, linkItems] of relations) {
    const row = rowsById.get(sourceRecordId);
    if (!row) continue;
    if (info.isMultipleCellValue) {
      row[info.dbFieldName] = linkItems;
    } else if (linkItems[0]) {
      row[info.dbFieldName] = linkItems[0];
    }
  }
};

const collectConvertedFieldIds = (
  fieldRaws: ReadonlyArray<DuplicateProjectionSourceField>,
  structure: DuplicateStructureConfig
): Set<string> => {
  const projectedFieldsById = new Map<
    string,
    DuplicateStructureConfig['tables'][number]['fields'][number]
  >();
  for (const table of structure.tables) {
    for (const field of table.fields) {
      if (field.id) projectedFieldsById.set(field.id, field);
    }
  }
  const convertedFieldIds = new Set<string>();

  for (const field of fieldRaws) {
    const projected = projectedFieldsById.get(field.id);
    if (!projected) continue;

    // A field the copy stops computing keeps its values as text, a number or a date.
    const convertedType = projected.type !== field.type;
    const removedLookupSemantics =
      Boolean(field.isLookup || field.isConditionalLookup) &&
      !projected.isLookup &&
      !projected.isConditionalLookup;
    if (convertedType || removedLookupSemantics) convertedFieldIds.add(field.id);
  }

  return convertedFieldIds;
};

const countPartialSelectionConversions = (
  fieldRaws: ReadonlyArray<DuplicateProjectionSourceField>,
  convertedFieldIds: ReadonlySet<string>,
  excludedTableIds: ReadonlyArray<string>
): number => {
  const excludedTableIdSet = new Set(excludedTableIds);
  const affectedFieldIds = collectCrossSpaceAffectedFieldIds({
    fields: fieldRaws,
    isForeignCrossSpace: (foreignTableId) => excludedTableIdSet.has(foreignTableId),
  });
  let partialSelection = 0;
  for (const fieldId of convertedFieldIds) {
    if (affectedFieldIds.has(fieldId)) partialSelection += 1;
  }
  return partialSelection;
};

const isPreservedExternalLinkCandidate = (
  field: DuplicateStructureConfig['tables'][number]['fields'][number]
): boolean => {
  if (field.type !== FieldType.Link || field.isLookup) return false;
  return Boolean((field.options as ILinkFieldOptions | undefined)?.baseId);
};

const collectPreservedExternalLinkCandidates = (
  structure: DuplicateStructureConfig
): DuplicateStructureConfig['tables'][number]['fields'] =>
  structure.tables.flatMap((table) => table.fields.filter(isPreservedExternalLinkCandidate));

const summarizeDuplicateStructureSelection = (
  structure: DuplicateStructureConfig
): DuplicateBaseV2PreviewFacts['selection'] => {
  const tables = structure.tables.length;
  const fields = structure.tables.reduce((total, table) => total + table.fields.length, 0);
  const views = structure.tables.reduce((total, table) => total + table.views.length, 0);
  const nodes = structure.nodes?.length ?? 0;
  const folders = structure.folders?.length ?? 0;
  const plugins = structure.plugins
    ? Object.values(structure.plugins).reduce(
        (total, items) => total + (Array.isArray(items) ? items.length : 0),
        0
      )
    : 0;
  const editionStructure = structure as unknown as {
    workflows?: ReadonlyArray<unknown>;
    apps?: ReadonlyArray<unknown>;
    routines?: ReadonlyArray<unknown>;
    authorityMatrix?: unknown | null;
  };
  const editionResources =
    (editionStructure.workflows?.length ?? 0) +
    (editionStructure.apps?.length ?? 0) +
    (editionStructure.routines?.length ?? 0) +
    (editionStructure.authorityMatrix ? 1 : 0);

  return {
    resources: 1 + tables + fields + views + nodes + folders + plugins + editionResources,
    bases: 1,
    tables,
    fields,
    views,
    nodes,
  };
};

const buildDuplicatePreviewInput = (
  duplicateBaseRo: IDuplicateBaseRo,
  allowCrossBase: boolean,
  duplicateMode: BaseDuplicateMode
): DuplicateBaseV2PreviewFacts['input'] => {
  const { fromBaseId, spaceId, withRecords, name, nodes, timeZone } = duplicateBaseRo;
  return {
    fromBaseId,
    spaceId,
    ...(duplicateBaseRo.baseId !== undefined ? { baseId: duplicateBaseRo.baseId } : {}),
    ...(duplicateBaseRo.shareId !== undefined ? { shareId: duplicateBaseRo.shareId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(nodes !== undefined ? { nodes: [...nodes] } : {}),
    withRecords: Boolean(withRecords),
    ...(timeZone !== undefined ? { timeZone } : {}),
    allowCrossBase,
    duplicateMode,
  };
};

const buildDuplicateLinkEvidence = (
  allowCrossBase: boolean,
  preservedExternal: { sameSpace: number; unclassified: number },
  convertedExternal: number,
  partialSelectionDisconnected: number
): DuplicateBaseV2PreviewFacts['links'] => ({
  sameSpacePreserved: preservedExternal.sameSpace,
  crossSpaceConverted: allowCrossBase ? convertedExternal : 0,
  optionDisabledConverted: allowCrossBase ? 0 : convertedExternal,
  partialSelectionDisconnected,
  unclassifiedExternal: preservedExternal.unclassified,
});

@Injectable()
export class BaseDuplicateV2Service {
  // Property injection, not a constructor slot: EE subclasses inherit the
  // parent's positional inject tokens by index, so a new constructor param
  // would overwrite one of their own dependencies.
  @Optional()
  @Inject(ProvisionAttemptService)
  private provisionAttemptService?: ProvisionAttemptService;

  private readonly logger = new Logger(BaseDuplicateV2Service.name);

  @ThresholdConfig()
  private readonly thresholdConfig!: IThresholdConfig;

  constructor(
    private readonly prismaService: PrismaService,
    private readonly baseExportService: BaseExportStructureService,
    private readonly baseImportService: BaseImportV2Service,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @InjectModel(DATA_KNEX) private readonly knex: Knex,
    private readonly cls: ClsService<IClsStore>,
    private readonly dataDbClientManager: DataDbClientManager,
    private readonly v2ContainerService: V2ContainerService,
    private readonly v2ContextFactory: V2ExecutionContextFactory,
    private readonly audit: AuditScope
  ) {}

  private getDataPrismaExecutor(prisma: IDataPrismaScopedClient): IDataPrismaExecutor {
    return prisma.txClient?.() ?? prisma;
  }

  async prepareDuplicateBaseV2(
    duplicateBaseRo: IDuplicateBaseRo,
    allowCrossBase: boolean = true,
    duplicateMode: BaseDuplicateMode = BaseDuplicateMode.Normal,
    options: { readonly includeRowCount?: boolean; readonly readOnly?: boolean } = {}
  ): Promise<DuplicateBaseV2Preparation> {
    const { fromBaseId, spaceId, withRecords, name, nodes, timeZone } = duplicateBaseRo;
    const skipParentNodes = duplicateMode === BaseDuplicateMode.CopyShareBase;
    const {
      structure: rawStructure,
      sourceDbTableNameByTableId,
      fieldConversions,
      untransferableTableIds,
      textSnapshotFieldIds,
    } = await this.buildDuplicateStructureConfig(
      fromBaseId,
      name,
      allowCrossBase,
      nodes,
      duplicateMode,
      spaceId,
      options.readOnly !== false
    );
    const structure = timeZone ? adaptStructureTimeZone(rawStructure, timeZone) : rawStructure;
    const sourceTableIdMap = Object.fromEntries(
      structure.tables.flatMap((table) => (table.id ? ([[table.id, table.id]] as const) : []))
    );
    const sourceTableIds = Object.keys(sourceTableIdMap);

    // With allowCrossBase enabled, only links that cannot remain stable at the
    // destination are downgraded. A partial node selection is a separate cause.
    const crossBaseLinkFieldTableMap: ILinkFieldTableMap = allowCrossBase
      ? await this.getV2CrossBaseLinkFieldTableMap(sourceTableIdMap, spaceId)
      : await this.getV2CrossBaseLinkFieldTableMap(sourceTableIdMap);
    const disconnectedLinkFieldTableMap = await this.getV2DisconnectedLinkFieldTableMap(
      sourceTableIdMap,
      fromBaseId,
      nodes,
      skipParentNodes,
      untransferableTableIds
    );
    const mergedLinkFieldTableMap = mergeLinkFieldTableMaps(
      crossBaseLinkFieldTableMap,
      disconnectedLinkFieldTableMap
    );
    const internalLinkRelationTableMap =
      await this.getV2InternalLinkRelationTableMap(sourceTableIdMap);
    const normalizedStructure = this.normalizeDuplicateStructureForV2(
      structure,
      textSnapshotFieldIds
    );
    const { snapshots: tableSnapshots, viewsWithRemovedFilterConditions } =
      await this.createNativeTableSnapshots(fromBaseId, normalizedStructure, timeZone, {
        readOnly: options.readOnly !== false,
        // Existing target schemas may already contain the source physical names.
        keepDbTableNames: !duplicateBaseRo.baseId,
        normalizeBlankDateTimeZones: rawStructure.tables.some((table) =>
          table.fields.some(
            (field) =>
              field.type === FieldType.Date &&
              (field.options as IDateFieldOptions | undefined)?.formatting?.timeZone === ''
          )
        ),
      });
    const sourceLinkFields = withRecords
      ? await this.getV2BulkCopySourceLinkFields({
          fromBaseId,
          sourceTableIds,
          allowCrossBase,
          nodes,
          skipParentNodes,
          untransferableTableIds,
        })
      : [];
    const source = this.createDuplicateBaseSource(
      fromBaseId,
      normalizedStructure,
      tableSnapshots,
      mergedLinkFieldTableMap,
      sourceDbTableNameByTableId,
      internalLinkRelationTableMap,
      sourceLinkFields,
      timeZone ? this.dateTimeZoneConversions(rawStructure, timeZone) : {}
    );

    const preservedExternal = await this.classifyPreservedExternalLinks(
      collectPreservedExternalLinkCandidates(structure),
      spaceId
    );
    const records = await this.resolveDuplicateRowCountEvidence(
      fromBaseId,
      sourceTableIds,
      sourceDbTableNameByTableId,
      Boolean(withRecords),
      options.includeRowCount
    );

    return {
      preview: {
        input: buildDuplicatePreviewInput(duplicateBaseRo, allowCrossBase, duplicateMode),
        selection: summarizeDuplicateStructureSelection(structure),
        records,
        links: buildDuplicateLinkEvidence(
          allowCrossBase,
          preservedExternal,
          fieldConversions.external,
          fieldConversions.partialSelection
        ),
        viewsWithRemovedFilterConditions,
      },
      execution: {
        structure,
        normalizedStructure,
        tableSnapshots,
        sourceTableIdMap,
        sourceTableIds,
        sourceDbTableNameByTableId,
        mergedLinkFieldTableMap,
        internalLinkRelationTableMap,
        sourceLinkFields,
        source,
      },
    };
  }

  private async resolveDuplicateRowCountEvidence(
    fromBaseId: string,
    sourceTableIds: ReadonlyArray<string>,
    sourceDbTableNameByTableId: Readonly<Record<string, string>>,
    withRecords: boolean,
    includeRowCount: boolean | undefined
  ): Promise<DuplicateBaseV2RowCountEvidence> {
    if (!withRecords) return { basis: 'exact', value: 0 };
    if (includeRowCount === false) {
      return { basis: 'unknown', reason: 'source-row-count-not-requested' };
    }
    return this.countDuplicateSourceRows(fromBaseId, sourceTableIds, sourceDbTableNameByTableId);
  }

  private async classifyPreservedExternalLinks(
    fields: ReadonlyArray<{ options?: unknown }>,
    destinationSpaceId: string
  ): Promise<{ sameSpace: number; unclassified: number }> {
    const foreignBaseIds = Array.from(
      new Set(
        fields
          .map((field) => (field.options as ILinkFieldOptions | undefined)?.baseId)
          .filter((baseId): baseId is string => Boolean(baseId))
      )
    );
    if (foreignBaseIds.length === 0) return { sameSpace: 0, unclassified: 0 };

    try {
      const bases = await this.prismaService.txClient().base.findMany({
        where: { id: { in: foreignBaseIds }, deletedTime: null },
        select: { id: true, spaceId: true },
      });
      const sameSpaceBaseIds = new Set(
        bases.filter((base) => base.spaceId === destinationSpaceId).map((base) => base.id)
      );
      const sameSpace = fields.filter((field) => {
        const baseId = (field.options as ILinkFieldOptions | undefined)?.baseId;
        return Boolean(baseId && sameSpaceBaseIds.has(baseId));
      }).length;
      return { sameSpace, unclassified: fields.length - sameSpace };
    } catch {
      return { sameSpace: 0, unclassified: fields.length };
    }
  }

  private async countDuplicateSourceRows(
    sourceBaseId: string,
    sourceTableIds: ReadonlyArray<string>,
    sourceDbTableNameByTableId: Readonly<Record<string, string>>
  ): Promise<DuplicateBaseV2RowCountEvidence> {
    if (sourceTableIds.length === 0) return { basis: 'exact', value: 0 };
    if (sourceTableIds.some((tableId) => !sourceDbTableNameByTableId[tableId])) {
      return { basis: 'unknown', reason: 'source-row-count-unavailable' };
    }

    try {
      const scopedClient =
        await this.dataDbClientManager.dataPrismaForBasePreviewReadOnly(sourceBaseId);
      if (!scopedClient) return { basis: 'unknown', reason: 'source-row-count-unavailable' };
      const prisma = this.getDataPrismaExecutor(scopedClient as IDataPrismaScopedClient);
      let value = 0;
      for (const tableId of sourceTableIds) {
        const countQuery = this.knex(sourceDbTableNameByTableId[tableId])
          .count('*', { as: 'count' })
          .toQuery();
        const result =
          await prisma.$queryRawUnsafe<Array<{ count: bigint | number | string }>>(countQuery);
        const count = result[0]?.count;
        const numericCount = count == null ? Number.NaN : Number(count);
        if (!Number.isSafeInteger(numericCount) || numericCount < 0) {
          return { basis: 'unknown', reason: 'source-row-count-unavailable' };
        }
        value += numericCount;
      }
      return Number.isSafeInteger(value)
        ? { basis: 'exact', value }
        : { basis: 'unknown', reason: 'source-row-count-unavailable' };
    } catch {
      return { basis: 'unknown', reason: 'source-row-count-unavailable' };
    }
  }

  async previewDuplicateBaseV2Admission(
    _context: IExecutionContext,
    _input: IDuplicateBaseRo
  ): Promise<DuplicateBaseV2HostPreviewAdmission> {
    return { blockers: [], warnings: [], knownCoverage: [], unknownCoverage: [] };
  }

  async planDuplicateBaseV2Preview(
    _context: IExecutionContext,
    _preparation: DuplicateBaseV2Preparation
  ): Promise<DuplicateBaseV2HostPreviewExtension> {
    return {
      resolvedConcerns: [],
      effects: [],
      blockers: [],
      warnings: [],
      knownCoverage: [],
      unknownCoverage: [],
    };
  }

  async duplicateBase(
    duplicateBaseRo: IDuplicateBaseRo,
    allowCrossBase: boolean = true,
    duplicateMode: BaseDuplicateMode = BaseDuplicateMode.Normal,
    onProgress?: BaseImportProgressCallback,
    onHostRestored?: (result: IDuplicateBaseV2Result) => Promise<void>
  ): Promise<IDuplicateBaseV2Result> {
    const { fromBaseId, spaceId, withRecords, baseId } = duplicateBaseRo;
    if (duplicateMode === BaseDuplicateMode.CreateTemplate && baseId) {
      throw new Error('Template snapshots require a new destination base');
    }
    const userId = this.cls.get('user.id');
    const prisma = this.prismaService.txClient();
    const templateApply =
      duplicateMode === BaseDuplicateMode.ApplyTemplate ||
      duplicateMode === BaseDuplicateMode.InstallTemplate;
    const applyToExistingBase = Boolean(baseId && templateApply);
    const ownsCreatedTemplateBase = !baseId && templateApply;
    let tableIdMap: Record<string, string> = {};
    let failedTableIds: string[] | undefined;
    let base: ICreateBaseVo | undefined;
    let provisionAttemptStartedTime: string | undefined;

    try {
      onProgress?.({ phase: 'structure_creating' });
      // Resolve every structure and copy decision before creating the target
      // base. Execution consumes this preparation exactly once.
      const preparation = await this.prepareDuplicateBaseV2(
        duplicateBaseRo,
        allowCrossBase,
        duplicateMode,
        { includeRowCount: false, readOnly: false }
      );
      const { structure, source } = preparation.execution;
      this.logViewsWithRemovedFilterConditions(
        duplicateBaseRo.fromBaseId,
        preparation.preview.viewsWithRemovedFilterConditions
      );
      if (duplicateMode === BaseDuplicateMode.CreateTemplate) {
        await prisma.space.findFirstOrThrow({
          where: { id: spaceId, isTemplate: true, deletedTime: null },
          select: { id: true },
        });
      }
      // Installing a template adds resources to a project the user already owns, so the target
      // keeps its own name and icon; template apply keeps its historical identity overwrite.
      const overwriteExistingBaseIdentity =
        applyToExistingBase && duplicateMode === BaseDuplicateMode.ApplyTemplate;
      const existingIdentityPatch: { name?: string; icon?: string | null } =
        overwriteExistingBaseIdentity ? { name: structure.name, icon: structure.icon ?? null } : {};
      const container = await this.v2ContainerService.getContainerForSpace(spaceId);
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const db = container.resolve<Kysely<unknown>>(v2PostgresDbTokens.db);
      const context = await this.v2ContextFactory.createContext(container);
      base = await this.baseImportService.createBaseV2(
        db,
        spaceId,
        structure.name,
        structure.icon || undefined,
        baseId,
        !isCopyToExistingBaseMode(duplicateMode) && !applyToExistingBase
      );
      this.audit.setResourceId(base.id);
      this.cls.get('onBaseCopyCreated')?.(base.id);
      if (withRecords && !applyToExistingBase) {
        provisionAttemptStartedTime = await this.provisionAttemptService?.begin(
          'base',
          base.id,
          null,
          prisma
        );
        await prisma.base.update({
          where: { id: base.id },
          data: {
            provisionState: ProvisionState.pending,
            lastModifiedBy: userId,
          },
        });
      }

      // Structure and row copy both run inside the command. The handler chooses
      // its physical copy mode only after target metadata exists, so preparation
      // and preview deliberately make no bulk-versus-stream promise.
      const commandResult = DuplicateBaseCommand.createFromSource({
        baseId: base.id,
        source,
        withRecords: Boolean(withRecords),
        batchSize: v2DuplicateCopyBatchSize,
      });
      if (commandResult.isErr()) {
        throwDuplicateError(commandResult.error);
      }
      let fieldIdMap: Record<string, string> = {};
      let viewIdMap: Record<string, string> = {};
      let recordsLength = 0;
      // Same point-in-time guard as direct base creation: a duplicate whose
      // writer already lost its lease must not start physical provisioning.
      if (provisionAttemptStartedTime) {
        const owned = await this.provisionAttemptService?.assertLease(
          'base',
          base.id,
          provisionAttemptStartedTime
        );
        if (owned === false) {
          throw new Error(`Provisioning lease was lost before duplicating base ${base.id}`);
        }
      }

      const executeCopy = async () => {
        const result = await commandBus.execute<DuplicateBaseCommand, DuplicateBaseResult>(
          context,
          commandResult.value
        );
        if (result.isErr()) {
          throwDuplicateError(result.error);
        }

        for await (const event of result.value) {
          if (event.id === 'error') {
            failedTableIds = event.tableIdMap ? Object.values(event.tableIdMap) : undefined;
            if (event.error) throwDuplicateError(event.error);
            throw new Error(event.message);
          }

          if (event.id === 'progress') {
            onProgress?.(event);
            continue;
          }

          tableIdMap = event.tableIdMap;
          fieldIdMap = event.fieldIdMap;
          viewIdMap = event.viewIdMap;
          recordsLength = event.recordsLength;
        }
      };
      if (duplicateMode === BaseDuplicateMode.CreateTemplate) {
        // The verified internal template space has no user collaborator. Limit
        // host authorization to this newly staged snapshot, including lazy copy.
        await this.cls.runWith(
          { ...this.cls.get(), tempAuthBaseId: base.id, baseScopedUserToken: undefined },
          executeCopy
        );
      } else {
        await executeCopy();
      }

      const targetBase = base;
      const restoreHost = async (): Promise<IDuplicateBaseV2Result> => {
        onProgress?.({ phase: 'structure_created', detail: targetBase.id });
        const hostIdMaps = await this.baseImportService.restoreBaseExtrasV2(
          db,
          targetBase.id,
          structure,
          { tableIdMap, fieldIdMap, viewIdMap },
          duplicateMode,
          onProgress,
          ownsCreatedTemplateBase ||
            Boolean(baseId && (isCopyToExistingBaseMode(duplicateMode) || applyToExistingBase))
        );
        if (withRecords) {
          onProgress?.({
            phase: 'attachments_copying',
            processedRows: recordsLength,
            totalRows: recordsLength,
          });
          await this.duplicateAttachments(targetBase.id, tableIdMap, fieldIdMap);
        }
        const duplicate = {
          base: overwriteExistingBaseIdentity
            ? { ...targetBase, name: structure.name }
            : targetBase,
          tableIdMap,
          fieldIdMap,
          viewIdMap,
          recordsLength,
          structure,
          ...hostIdMaps,
        };
        await this.finalizeDuplicateBaseV2(duplicateBaseRo, duplicate, duplicateMode);
        await onHostRestored?.(duplicate);
        if (applyToExistingBase || withRecords) {
          await this.prismaService.txClient().base.update({
            where: { id: targetBase.id },
            data: {
              ...(applyToExistingBase
                ? existingIdentityPatch
                : { provisionState: ProvisionState.ready }),
              lastModifiedBy: userId,
            },
          });
          if (provisionAttemptStartedTime) {
            await this.provisionAttemptService?.clear(
              'base',
              targetBase.id,
              provisionAttemptStartedTime,
              this.prismaService.txClient()
            );
          }
        }
        return duplicate;
      };
      // Host metadata is transactional for template installation. Native table/record writes
      // commit independently and are compensated below if host restoration or activation fails.
      const duplicate =
        applyToExistingBase || ownsCreatedTemplateBase
          ? await this.prismaService.$tx(restoreHost, {
              timeout: this.thresholdConfig.bigTransactionTimeout,
            })
          : await restoreHost();
      onProgress?.({
        phase: 'duplicate_done',
        processedRows: recordsLength,
        totalRows: recordsLength,
      });

      return duplicate;
    } catch (error) {
      if (applyToExistingBase && base) {
        const failedBaseId = base.id;
        this.logger.error(`Template apply to existing base ${failedBaseId} failed`, error);
        await this.cleanupDuplicateTablesV2(
          failedBaseId,
          failedTableIds ?? Object.values(tableIdMap)
        ).catch((cleanupError) =>
          this.logger.error(`Failed to clean copied tables in base ${failedBaseId}`, cleanupError)
        );
      } else if (ownsCreatedTemplateBase && base) {
        const failedBaseId = base.id;
        this.logger.error(`Template apply to new base ${failedBaseId} failed`, error);
        try {
          await this.cleanupOwnedDuplicateBaseV2(
            failedBaseId,
            failedTableIds ?? Object.values(tableIdMap)
          );
        } catch (cleanupError) {
          this.logger.error(`Failed to remove new template base ${failedBaseId}`, cleanupError);
          throw new AggregateError(
            [error, cleanupError],
            `Template apply failed and base ${failedBaseId} could not be fully removed`
          );
        }
      } else if (duplicateMode === BaseDuplicateMode.CreateTemplate && base) {
        await withStagedTemplateSnapshot(
          this.prismaService,
          fromBaseId,
          base.id,
          userId,
          async () => {
            throw error;
          },
          (cleanupError) =>
            this.logger.error(`Failed to retire staged snapshot ${base!.id}`, cleanupError)
        );
      } else if (base?.id) {
        const markedFailed = await prisma.base
          .update({
            where: { id: base.id },
            data: {
              provisionState: ProvisionState.error,
              lastModifiedBy: userId,
            },
          })
          .then(() => true)
          .catch(() => false);
        if (markedFailed && provisionAttemptStartedTime) {
          await this.provisionAttemptService?.clear(
            'base',
            base.id,
            provisionAttemptStartedTime,
            prisma
          );
        } else if (provisionAttemptStartedTime) {
          // Keep the attempt as evidence, but this request is over.
          this.provisionAttemptService?.abandon('base', base.id, provisionAttemptStartedTime);
        }
      }
      throw error;
    }
  }

  protected async finalizeDuplicateBaseV2(
    _duplicateBaseRo: IDuplicateBaseRo,
    _result: IDuplicateBaseV2Result,
    _duplicateMode: BaseDuplicateMode
  ): Promise<void> {
    // Community has no edition-specific host effects.
  }

  private async cleanupOwnedDuplicateBaseV2(baseId: string, tableIds: string[]): Promise<void> {
    await this.cleanupDuplicateTablesV2(baseId, tableIds, false);
    const dropSchemaSql = this.dbProvider.dropSchema(baseId);
    if (dropSchemaSql) {
      const dataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
        useTransaction: true,
      });
      await this.getDataPrismaExecutor(dataPrisma).$executeRawUnsafe(dropSchemaSql);
    }
    await this.prismaService.$tx(
      async () => {
        await this.prismaService.txClient().base.delete({ where: { id: baseId } });
      },
      { timeout: this.thresholdConfig.bigTransactionTimeout }
    );
  }

  private async cleanupDuplicateTablesV2(
    baseId: string,
    tableIds: string[],
    bestEffort: boolean = true
  ): Promise<void> {
    if (!tableIds.length) return;
    await this.cleanupDuplicateAttachmentRefsV2(baseId, tableIds);
    const existingTables = await this.prismaService.txClient().tableMeta.findMany({
      where: { baseId, id: { in: tableIds } },
      select: { id: true },
    });
    if (!existingTables.length) return;
    const existingTableIds = new Set(existingTables.map(({ id }) => id));
    const container = await this.v2ContainerService.getContainerForBase(baseId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const context = await this.v2ContextFactory.createContext(container);
    for (const tableId of [...tableIds].reverse()) {
      if (!existingTableIds.has(tableId)) continue;
      try {
        const command = DeleteTableCommand.create({ baseId, tableId, mode: 'permanent' });
        if (command.isErr()) throw new Error(command.error.message);
        const result = await commandBus.execute(context, command.value);
        if (result.isErr()) throw new Error(result.error.message);
      } catch (error) {
        this.logger.error(
          `Failed to remove copied table ${tableId} after template apply failure`,
          error
        );
        if (!bestEffort) throw error;
      }
    }
  }

  private async cleanupDuplicateAttachmentRefsV2(
    baseId: string,
    tableIds: string[]
  ): Promise<void> {
    const dataPrisma = await this.dataDbClientManager.dataPrismaForBase(baseId, {
      useTransaction: true,
    });
    await dataPrisma.attachmentsTable.deleteMany({
      where: { tableId: { in: tableIds } },
    });
  }

  private async buildDuplicateStructureConfig(
    fromBaseId: string,
    baseName?: string,
    allowCrossBase?: boolean,
    nodes?: string[],
    duplicateMode: BaseDuplicateMode = BaseDuplicateMode.Normal,
    destSpaceId?: string,
    readOnly = false
  ): Promise<DuplicateStructureConfigResult> {
    const prisma = this.prismaService.txClient();
    const baseRaw = await prisma.base.findUniqueOrThrow({
      where: {
        id: fromBaseId,
        deletedTime: null,
      },
    });
    // The copy always gets a name, even when the source was never named.
    baseRaw.name = baseName || `${baseDisplayName(baseRaw.name)} (Copy)`;

    const skipParentNodes = duplicateMode === BaseDuplicateMode.CopyShareBase;
    const {
      finalIncludeNodes,
      includedTableIds,
      includedFolderIds,
      includedDashboardIds,
      includedWorkflowIds,
      includedAppIds,
      includedRoutineIds,
      excludedTableIds: excludedNodeTableIds,
    } = await this.collectNodesAndResourceIds(fromBaseId, nodes, skipParentNodes);
    const rootNodeIds = skipParentNodes ? [...(nodes || [])] : undefined;

    const candidateTables = await prisma.tableMeta.findMany({
      where: {
        baseId: fromBaseId,
        deletedTime: null,
        ...(includedTableIds !== undefined ? { id: { in: includedTableIds } } : {}),
      },
      orderBy: {
        order: 'asc',
      },
    });
    const untransferable = await findUntransferableTableIds(
      candidateTables,
      (tableIds) => this.findLiveOwnedTables(tableIds),
      (quotedNames) => this.findExistingSourceTables(fromBaseId, quotedNames, readOnly)
    );
    if (untransferable.size) {
      this.logger.warn(
        JSON.stringify({
          event: 'base.duplicate.untransferable_tables_skipped',
          baseId: fromBaseId,
          tables: candidateTables
            .filter(({ id }) => untransferable.has(id))
            .map(({ id, provisionState }) => ({ id, provisionState })),
        })
      );
    }
    const tableRaws = candidateTables.filter(({ id }) => !untransferable.has(id));
    // Relations into a left-out table degrade as for a table the selection leaves out.
    const excludedTableIds = untransferable.size
      ? [...(excludedNodeTableIds ?? []), ...untransferable]
      : excludedNodeTableIds;
    const tableIds = tableRaws.map(({ id }) => id);
    const fieldRaws = await this.baseExportService.findFieldsByTableIds(tableIds);
    const viewRaws = await this.baseExportService.findViewsByTableIds(tableIds);

    const structureInput: DuplicateBaseStructConfigInput = {
      baseRaw,
      tableRaws,
      fieldRaws,
      viewRaws,
      allowCrossBase,
      includeNodes: finalIncludeNodes,
      includedFolderIds,
      includedDashboardIds,
      includedWorkflowIds,
      includedAppIds,
      includedRoutineIds,
      excludedTableIds,
      rootNodeIds,
      destSpaceId,
      includeWorkflowRuntimeState: false,
    };
    const generated = await this.baseExportService.generateBaseStructConfig(structureInput);
    const transferable = untransferable.size
      ? {
          ...generated,
          nodes: generated.nodes.filter(
            ({ resourceType, resourceId }) =>
              resourceType !== BaseNodeResourceType.Table || !untransferable.has(resourceId)
          ),
        }
      : generated;
    // Only a field this copy stops computing keeps its values, so without one no column is read.
    const convertedFieldIds = collectConvertedFieldIds(fieldRaws, transferable);
    const textSnapshotFieldIds = convertedFieldIds.size
      ? await this.findTextSnapshotFieldIds(fromBaseId, tableRaws, fieldRaws, readOnly)
      : new Set<string>();
    const structure = textSnapshotFieldIds.size
      ? {
          ...transferable,
          tables: transferable.tables.map((table) => ({
            ...table,
            // Shaped as the export shapes a field it keeps as text, which has no options.
            fields: table.fields.map((field) =>
              field.id && convertedFieldIds.has(field.id) && textSnapshotFieldIds.has(field.id)
                ? { ...omit(field, ['options']), ...DUPLICATE_TEXT_SNAPSHOT, exportedAsText: true }
                : field
            ) as DuplicateStructureConfig['tables'][number]['fields'],
          })),
        }
      : transferable;

    return {
      structure,
      sourceDbTableNameByTableId: Object.fromEntries(
        tableRaws.flatMap(({ id, dbTableName }) =>
          dbTableName ? ([[id, dbTableName]] as const) : []
        )
      ),
      fieldConversions: this.summarizeProjectedFieldConversions(
        fieldRaws,
        structure,
        excludedTableIds
      ),
      untransferableTableIds: [...untransferable],
      textSnapshotFieldIds,
    };
  }

  /**
   * The fields of the source whose settings give a single number or date that a copy keeps as
   * text if it stops computing them, because their column holds another type (see
   * columnHoldsSnapshotType). Only formulas, lookups and rollups can stop computing in a copy.
   */
  private async findTextSnapshotFieldIds(
    baseId: string,
    tableRaws: ReadonlyArray<{ id: string; dbTableName: string | null }>,
    fieldRaws: ReadonlyArray<{
      id: string;
      tableId: string;
      type: string;
      dbFieldName: string;
      dbFieldType: string;
      cellValueType: string;
      isLookup: boolean | null;
      isConditionalLookup: boolean | null;
    }>,
    readOnly: boolean
  ): Promise<ReadonlySet<string>> {
    const quotedNameByTableId = new Map(
      tableRaws.map(({ id, dbTableName }) => [id, quoteDbTableName(dbTableName)])
    );
    const candidates = fieldRaws.flatMap((field) => {
      const computed =
        field.isLookup ||
        field.isConditionalLookup ||
        field.type === FieldType.Formula ||
        field.type === FieldType.Rollup ||
        field.type === FieldType.ConditionalRollup;
      const { type } = toDuplicateSnapshotType(field);
      const quotedName = quotedNameByTableId.get(field.tableId);
      return computed && type !== FieldType.SingleLineText && quotedName
        ? [{ id: field.id, type, quotedName, columnName: field.dbFieldName }]
        : [];
    });
    if (!candidates.length) return new Set();

    const rows = await (
      await this.sourceDataExecutor(baseId, readOnly)
    ).$queryRawUnsafe<Array<{ tableName: string; columnName: string; type: string }>>(
      columnTypesSql,
      candidates.map(({ quotedName }) => quotedName),
      candidates.map(({ columnName }) => columnName)
    );
    const columnKey = (tableName: string, columnName: string) =>
      JSON.stringify([tableName, columnName]);
    const columnTypes = new Map(
      rows.map(({ tableName, columnName, type }) => [columnKey(tableName, columnName), type])
    );
    return new Set(
      candidates.flatMap(({ id, type, quotedName, columnName }) => {
        const columnType = columnTypes.get(columnKey(quotedName, columnName));
        return columnType !== undefined && !columnHoldsSnapshotType(type, columnType) ? [id] : [];
      })
    );
  }

  private async findLiveOwnedTables(tableIds: string[]): Promise<ReadonlySet<string>> {
    const { staleMs } = resolveProvisionWindows((key) => process.env[key]);
    const rows = await this.prismaService
      .txClient()
      .$queryRawUnsafe<Array<{ id: string }>>(liveOwnedTablesSql, tableIds, staleMs);
    return new Set(rows.map(({ id }) => id));
  }

  private async sourceDataExecutor(baseId: string, readOnly: boolean) {
    const scopedClient = readOnly
      ? await this.dataDbClientManager.dataPrismaForBasePreviewReadOnly(baseId)
      : await this.dataDbClientManager.dataPrismaForBase(baseId);
    if (!scopedClient) {
      throw new Error('Native duplicate source route is unavailable for read-only preview');
    }
    return this.getDataPrismaExecutor(scopedClient as IDataPrismaScopedClient);
  }

  private async findExistingSourceTables(
    baseId: string,
    quotedNames: string[],
    readOnly: boolean
  ): Promise<ReadonlySet<string>> {
    const rows = await (
      await this.sourceDataExecutor(baseId, readOnly)
    ).$queryRawUnsafe<Array<{ name: string }>>(existingTablesSql, quotedNames);
    return new Set(rows.map(({ name }) => name));
  }

  private summarizeProjectedFieldConversions(
    fieldRaws: DuplicateProjectionSourceField[],
    structure: DuplicateStructureConfig,
    excludedTableIds?: ReadonlyArray<string>
  ): { external: number; partialSelection: number } {
    const convertedFieldIds = collectConvertedFieldIds(fieldRaws, structure);
    if (convertedFieldIds.size === 0 || !excludedTableIds?.length) {
      return { external: convertedFieldIds.size, partialSelection: 0 };
    }

    const partialSelection = countPartialSelectionConversions(
      fieldRaws,
      convertedFieldIds,
      excludedTableIds
    );
    return {
      external: convertedFieldIds.size - partialSelection,
      partialSelection,
    };
  }

  private timeZoneIdentity(timeZone: string) {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    } catch {
      // The accepted IANA list can outpace the runtime's ICU data. If identity cannot
      // be resolved, retain the original conversion and PostgreSQL's validation.
      return undefined;
    }
  }

  private dateTimeZoneConversions(
    structure: DuplicateStructureConfig,
    targetTimeZone: string
  ): NonNullable<DuplicateBaseSource['dateTimeZoneConversionsByTableId']> {
    const targetTimeZoneIdentity = this.timeZoneIdentity(targetTimeZone);
    const sourceTimeZoneIdentities = new Map<string, string | undefined>();
    return Object.fromEntries(
      structure.tables.flatMap((table) => {
        if (!table.id) return [];
        const conversions = table.fields.flatMap((field) => {
          if (field.type !== FieldType.Date || field.isLookup || !field.dbFieldName) return [];
          const sourceTimeZone = (field.options as IDateFieldOptions | undefined)?.formatting
            ?.timeZone;
          // Historical fields may have no source zone. Keep their copy semantics without
          // guessing a zone for value relocation; metadata validation remains unchanged.
          if (
            typeof sourceTimeZone !== 'string' ||
            !isValidTimeZone(sourceTimeZone) ||
            sourceTimeZone === targetTimeZone
          ) {
            return [];
          }
          if (targetTimeZoneIdentity) {
            if (!sourceTimeZoneIdentities.has(sourceTimeZone)) {
              sourceTimeZoneIdentities.set(sourceTimeZone, this.timeZoneIdentity(sourceTimeZone));
            }
            if (sourceTimeZoneIdentities.get(sourceTimeZone) === targetTimeZoneIdentity) {
              // Equivalent aliases must keep both instants in a repeated local hour distinct.
              return [];
            }
          }
          return [{ dbFieldName: field.dbFieldName, sourceTimeZone, targetTimeZone }];
        });
        return conversions.length ? [[table.id, conversions]] : [];
      })
    );
  }

  private createDuplicateBaseSource(
    sourceBaseId: string,
    structure: DuplicateV2StructureConfig,
    tableSnapshots: ReadonlyMap<string, ITablePersistenceDTO>,
    disconnectedLinkFieldTableMap: ILinkFieldTableMap,
    sourceDbTableNameByTableId: Record<string, string> = {},
    internalLinkRelationTableMap: Record<string, V2InternalLinkFieldTableInfo[]> = {},
    sourceLinkFields: BulkCopySourceLinkField[] = [],
    dateTimeZoneConversionsByTableId: DuplicateBaseSource['dateTimeZoneConversionsByTableId'] = {}
  ): DuplicateBaseSource {
    const tableById = new Map(structure.tables.map((table) => [table.id, table]));
    const readRows = (
      sourceDbTableName: string,
      crossBaseLinkInfo: ILinkFieldTableInfo[],
      internalLinkInfo: V2InternalLinkFieldTableInfo[],
      conversions: NonNullable<DuplicateBaseSource['dateTimeZoneConversionsByTableId']>[string]
    ) =>
      this.createSourceTableRecordRows(
        sourceBaseId,
        sourceDbTableName,
        crossBaseLinkInfo,
        internalLinkInfo,
        conversions
      );
    const toRecordInput = (table: DuplicateV2TableConfig, row: Record<string, unknown>) =>
      this.toDuplicateBaseRecordInput(table, row);

    return {
      structure,
      tableSnapshots,
      sourceDbTableNameByTableId,
      linkValueColumnsByTableId: disconnectedLinkFieldTableMap,
      sourceLinkFields,
      dateTimeZoneConversionsByTableId,
      async *records(tableId: string, options?: DuplicateBaseRecordReadOptions) {
        const table = tableById.get(tableId);
        const sourceDbTableName = sourceDbTableNameByTableId[tableId] ?? table?.dbTableName;
        if (!table || !sourceDbTableName) {
          return;
        }
        const shouldReadInternalLinks = options?.phase !== 'insert';

        for await (const row of readRows(
          sourceDbTableName,
          disconnectedLinkFieldTableMap[tableId] || [],
          shouldReadInternalLinks ? internalLinkRelationTableMap[tableId] || [] : [],
          dateTimeZoneConversionsByTableId[tableId]
        )) {
          yield toRecordInput(table, row);
        }
      },
    };
  }

  private normalizeDuplicateStructureForV2(
    structure: DuplicateStructureConfig,
    textSnapshotFieldIds: ReadonlySet<string>
  ): DuplicateV2StructureConfig {
    const availableTableIds = new Set(
      structure.tables.flatMap((table) => (table.id ? [table.id] : []))
    );
    for (const table of structure.tables) {
      for (const field of table.fields) {
        const options = field.options as ILinkFieldOptions | undefined;
        if (
          field.type === FieldType.Link &&
          options?.baseId &&
          typeof options.foreignTableId === 'string'
        ) {
          availableTableIds.add(options.foreignTableId);
        }
      }
    }
    const fieldIdsByTableId = new Map(
      structure.tables.flatMap((table) =>
        table.id
          ? [
              [
                table.id,
                new Set(table.fields.flatMap((field) => (field.id ? [field.id] : []))),
              ] as const,
            ]
          : []
      )
    );

    const tables = structure.tables.map((table) => ({
      ...table,
      fields: table.fields as ReadonlyArray<DotTeaFieldInput>,
    }));
    const fieldsByTable = tables.map((table) => [
      ...normalizeFields(table.fields, { availableTableIds, fieldIdsByTableId }),
    ]);
    const typesBeforeDependencies = fieldsByTable.map((fields) => fields.map(({ type }) => type));
    // As an import does: a formula, lookup or rollup computed from a field that became text keeps
    // its values as text too, rather than computing them again from the text. Only fields this copy
    // turned into text count; the source's other fields already compute as they are.
    normalizeImportedFieldDependencies(tables, fieldsByTable, { onlyFromConvertedFields: true });

    return {
      ...structure,
      tables: structure.tables.map((table, tableIndex) => {
        return {
          ...table,
          fields: fieldsByTable[tableIndex]!.map((normalized, index) => {
            const field = table.fields[index]!;
            if (
              normalized.type === FieldType.SingleLineText &&
              typesBeforeDependencies[tableIndex]![index] !== FieldType.SingleLineText
            ) {
              // Shaped as the export shapes a field it disconnects, so its values copy as they are.
              return {
                ...omit(field, [
                  'options',
                  'lookupOptions',
                  'isLookup',
                  'isConditionalLookup',
                  'isMultipleCellValue',
                ]),
                ...normalized,
                ...(field.id && textSnapshotFieldIds.has(field.id)
                  ? DUPLICATE_TEXT_SNAPSHOT
                  : toDuplicateSnapshotType(field)),
              };
            }
            const normalizedField = { ...field, ...normalized };

            if (
              normalized.type === FieldType.SingleLineText &&
              (field.isLookup ||
                field.isConditionalLookup ||
                field.type === FieldType.Rollup ||
                field.type === FieldType.ConditionalRollup)
            ) {
              return omit(normalizedField, ['isLookup', 'isConditionalLookup', 'lookupOptions']);
            }

            return normalizedField;
          }),
        };
      }),
    };
  }

  private logViewsWithRemovedFilterConditions(
    fromBaseId: string,
    views: ReadonlyArray<DuplicateViewReference>
  ) {
    if (!views.length) return;
    this.logger.log(
      JSON.stringify({
        event: 'base.duplicate.view_filter_conditions_removed',
        fromBaseId,
        viewIds: views.map(({ viewId }) => viewId),
      })
    );
  }

  private nativeFieldType(field: ITableFieldPersistenceDTO): string {
    if (field.isConditionalLookup) {
      return 'conditionalLookup';
    }
    if (field.isLookup) {
      return 'lookup';
    }
    return field.type;
  }

  private applyDuplicateFieldTransformation(
    sourceField: ITableFieldPersistenceDTO,
    transformedField: DuplicateV2FieldConfig,
    sourceBaseId: string,
    sourceTableIdByDbTableName: ReadonlyMap<string, string>
  ): ITableFieldPersistenceDTO {
    if (sourceField.type === FieldType.Button) {
      const { workflow: _workflow, ...options } = sourceField.options ?? {};
      return { ...sourceField, options };
    }

    let portableSourceField = sourceField;
    if (
      sourceField.type === FieldType.Link &&
      !sourceField.isLookup &&
      !sourceField.isConditionalLookup &&
      sourceField.options.fkHostTableName
    ) {
      const sourceHostTableId = sourceTableIdByDbTableName.get(sourceField.options.fkHostTableName);
      if (sourceHostTableId) {
        portableSourceField = {
          ...sourceField,
          options: {
            ...sourceField.options,
            fkHostTableName: `${sourceBaseId}.${sourceHostTableId}`,
          },
        };
      }
    }

    if (this.nativeFieldType(portableSourceField) === transformedField.type) {
      return portableSourceField;
    }
    if (!DUPLICATE_SNAPSHOT_FIELD_TYPES.has(transformedField.type)) {
      throw new Error(
        `Unsupported native duplicate field transformation: ${sourceField.id} (${this.nativeFieldType(sourceField)} -> ${transformedField.type})`
      );
    }

    return {
      id: sourceField.id,
      name: sourceField.name,
      version: sourceField.version,
      isPending: sourceField.isPending,
      description: sourceField.description,
      aiConfig: sourceField.aiConfig,
      dbFieldName: sourceField.dbFieldName,
      notNull: sourceField.notNull,
      unique: sourceField.unique,
      type: transformedField.type,
      dbFieldType: transformedField.dbFieldType ?? 'TEXT',
      isComputed: false,
      hasError: false,
      ...(transformedField.options ? { options: transformedField.options } : {}),
    } as ITableFieldPersistenceDTO;
  }

  private async createNativeTableSnapshots(
    sourceBaseId: string,
    structure: DuplicateV2StructureConfig,
    timeZone?: string,
    options: {
      readonly readOnly?: boolean;
      readonly keepDbTableNames?: boolean;
      readonly normalizeBlankDateTimeZones?: boolean;
    } = {}
  ): Promise<{
    readonly snapshots: ReadonlyMap<string, ITablePersistenceDTO>;
    readonly viewsWithRemovedFilterConditions: DuplicateViewReference[];
  }> {
    const { readOnly = false, keepDbTableNames = false } = options;
    const firstTable = structure.tables[0];
    if (!firstTable) return { snapshots: new Map(), viewsWithRemovedFilterConditions: [] };
    if (!firstTable.id) {
      throw new Error('Native duplicate source table is missing an id');
    }
    const sourceContainer = readOnly
      ? await this.v2ContainerService.getPreviewContainerForTable(firstTable.id)
      : await this.v2ContainerService.getContainerForBase(sourceBaseId);
    if (!sourceContainer) {
      throw new Error('Native duplicate source route is unavailable for read-only preview');
    }
    const tableMapper = sourceContainer.resolve<ITableMapper>(v2CoreTokens.tableMapper);
    // Historical blank zones have no source-zone relocation. Normalize only the
    // read-side domain input; raw source options still govern record relocation.
    const tableRepository = options.normalizeBlankDateTimeZones
      ? new PostgresTableRepository(
          sourceContainer.resolve<Kysely<V1TeableDatabase>>(v2PostgresStateTokens.db),
          {
            toDTO: (table) => tableMapper.toDTO(table),
            toViewDTO: (view) => tableMapper.toViewDTO(view),
            toDomain: (dto) =>
              tableMapper.toDomain({
                ...dto,
                fields: dto.fields.map((field) =>
                  field.type === FieldType.Date && field.options?.formatting?.timeZone === ''
                    ? {
                        ...field,
                        options: {
                          ...field.options,
                          formatting: { ...field.options.formatting, timeZone: 'utc' },
                        },
                      }
                    : field
                ),
              }),
          }
        )
      : sourceContainer.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const context = await this.v2ContextFactory.createContext(sourceContainer);
    const sourceSnapshots = new Map<string, ITablePersistenceDTO>();

    for (const tableConfig of structure.tables) {
      if (!tableConfig.id) {
        throw new Error('Native duplicate source table is missing an id');
      }
      const tableId = TableId.create(tableConfig.id);
      if (tableId.isErr()) {
        throw new Error(tableId.error.message);
      }
      const tableResult = await tableRepository.findOne(
        context,
        TableByIdSpec.create(tableId.value)
      );
      if (tableResult.isErr()) {
        throw new Error(tableResult.error.message);
      }
      const snapshotResult = tableMapper.toDTO(tableResult.value);
      if (snapshotResult.isErr()) {
        throw new Error(snapshotResult.error.message);
      }

      sourceSnapshots.set(
        tableConfig.id,
        timeZone ? replaceTimeZoneDeep(snapshotResult.value, timeZone) : snapshotResult.value
      );
    }

    // A kept table name is still the foreign key host its links point at; a table renamed
    // after its new id needs those links rewritten to the id-based name.
    const sourceTableIdByDbTableName = new Map<string, string>();
    for (const [tableId, snapshot] of keepDbTableNames ? [] : sourceSnapshots) {
      if (snapshot.dbTableName) {
        sourceTableIdByDbTableName.set(snapshot.dbTableName, tableId);
      }
    }
    const snapshots = new Map<string, ITablePersistenceDTO>();
    const viewsWithRemovedFilterConditions: DuplicateViewReference[] = [];
    for (const tableConfig of structure.tables) {
      if (!tableConfig.id) {
        throw new Error('Native duplicate source table is missing an id');
      }
      const tableId = tableConfig.id;
      const sourceSnapshot = sourceSnapshots.get(tableId);
      if (!sourceSnapshot) {
        throw new Error(`Native duplicate source table is missing: ${tableId}`);
      }
      const transformedFields = new Map(
        tableConfig.fields.flatMap((field) => (field.id ? [[field.id, field] as const] : []))
      );
      const copiedFieldConditionsById = new Map<string, CopiedFieldConditions>();
      const fields = sourceSnapshot.fields.map((sourceField) => {
        const transformedField = transformedFields.get(sourceField.id);
        if (!transformedField) {
          throw new Error(`Native duplicate field is missing from structure: ${sourceField.id}`);
        }
        const field = this.applyDuplicateFieldTransformation(
          sourceField,
          transformedField,
          sourceBaseId,
          sourceTableIdByDbTableName
        );
        if (this.nativeFieldType(field) !== this.nativeFieldType(sourceField)) {
          copiedFieldConditionsById.set(sourceField.id, copiedFieldConditions(sourceField, field));
        }
        return field;
      });
      // A plugin view's filter is restored by the host from the structure, as it was.
      const views = sourceSnapshot.views.map((view) => {
        if (!copiedFieldConditionsById.size || view.type === 'plugin') return view;
        const copied = rewriteCopiedViewFilter(view, copiedFieldConditionsById);
        if (copied.removedConditions) {
          viewsWithRemovedFilterConditions.push({
            tableId,
            tableName: sourceSnapshot.name,
            viewId: view.id,
            viewName: view.name,
          });
        }
        return copied.view;
      });
      snapshots.set(tableId, {
        ...sourceSnapshot,
        // Without a name the copy is named after its new table id.
        dbTableName: keepDbTableNames ? sourceSnapshot.dbTableName : undefined,
        fields,
        views,
      });
    }

    return { snapshots, viewsWithRemovedFilterConditions };
  }

  private shouldSkipDuplicateRecordColumn(columnName: string) {
    return (
      columnName === '__id' ||
      columnName.startsWith('__row_') ||
      this.isRestoreSystemColumn(columnName)
    );
  }

  private shouldSkipDuplicateRecordField(field: DuplicateV2FieldConfig) {
    if (field.isLookup) {
      return true;
    }

    switch (field.type) {
      case FieldType.Button:
      case FieldType.Formula:
      case FieldType.Rollup:
      case FieldType.ConditionalRollup:
      case 'lookup':
      case 'conditionalLookup':
        return true;
      default:
        return false;
    }
  }

  private toDuplicateRecordFieldValue(field: DuplicateV2FieldConfig, value: unknown) {
    if (this.isJsonDbField(field.dbFieldType)) {
      return this.parseJsonCellValue(value);
    }
    // Degraded cross-base/disconnected lookups and rollups become SingleLineText
    // on the target while their source Postgres column may still be jsonb/date.
    // Match the SQL bulk-copy cast when streaming rows across data databases.
    if (field.type === FieldType.SingleLineText && value != null && typeof value !== 'string') {
      if (value instanceof Date) {
        return value.toISOString();
      }
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    return value;
  }

  private toDuplicateBaseRecordInput(table: DuplicateV2TableConfig, row: Record<string, unknown>) {
    const fields: Record<string, unknown> = {};
    const fieldsByDbFieldName = new Map(table.fields.map((field) => [field.dbFieldName, field]));
    for (const [columnName, value] of Object.entries(row)) {
      if (this.shouldSkipDuplicateRecordColumn(columnName)) {
        continue;
      }

      const field = fieldsByDbFieldName.get(columnName);
      if (!field?.id || this.shouldSkipDuplicateRecordField(field)) {
        continue;
      }

      const fieldId = field.id;
      fields[fieldId] = this.toDuplicateRecordFieldValue(field, value);
    }

    const orders = Object.fromEntries(
      Object.entries(row).flatMap(([columnName, value]) => {
        if (!columnName.startsWith('__row_')) {
          return [];
        }
        const order = Number(value);
        return Number.isFinite(order) ? [[columnName.slice('__row_'.length), order]] : [];
      })
    );

    const actorType = row.__created_by_actor_type;
    const actorId = row.__created_by_actor_id;
    const trustedCreatedActor: IExecutionContext['initiator'] | null =
      (actorType === 'user' ||
        actorType === 'appUser' ||
        actorType === 'automation' ||
        actorType === 'system') &&
      typeof actorId === 'string'
        ? { type: actorType, id: actorId }
        : null;

    return {
      recordId: typeof row.__id === 'string' ? row.__id : undefined,
      fields,
      ...(Object.keys(orders).length ? { orders } : {}),
      ...(row.__version ? { version: Number(row.__version) } : {}),
      ...(row.__auto_number ? { autoNumber: Number(row.__auto_number) } : {}),
      ...(row.__created_time ? { createdTime: this.toRestoreString(row.__created_time) } : {}),
      ...(row.__created_by ? { createdBy: this.toRestoreString(row.__created_by) } : {}),
      trustedCreatedActor,
      lastModifiedTime: null,
      lastModifiedBy: null,
    };
  }

  private async collectNodesAndResourceIds(
    fromBaseId: string,
    nodes: string[] | undefined,
    skipParentNodes: boolean = false
  ) {
    const prisma = this.prismaService.txClient();
    let includedTableIds: string[] | undefined;
    let includedFolderIds: string[] | undefined;
    let includedDashboardIds: string[] | undefined;
    let includedWorkflowIds: string[] | undefined;
    let includedRoutineIds: string[] | undefined;
    let includedAppIds: string[] | undefined;
    let finalIncludeNodes: string[] | undefined;

    let excludedTableIds: string[] | undefined;
    let excludedFolderIds: string[] | undefined;
    let excludedDashboardIds: string[] | undefined;
    let excludedWorkflowIds: string[] | undefined;
    let excludedAppIds: string[] | undefined;

    if (nodes && nodes.length > 0) {
      // Get all nodes in the base to build parent-child relationships
      const allNodes = await prisma.baseNode.findMany({
        where: {
          baseId: fromBaseId,
        },
        select: {
          id: true,
          parentId: true,
          resourceId: true,
          resourceType: true,
        },
      });

      // Build a map for quick lookup
      const nodeMap = new Map(allNodes.map((node) => [node.id, node]));

      // Function to recursively collect parent nodes
      const collectParentNodes = (nodeId: string, collected: Set<string>) => {
        if (collected.has(nodeId)) return;
        collected.add(nodeId);

        const node = nodeMap.get(nodeId);
        if (node?.parentId) {
          collectParentNodes(node.parentId, collected);
        }
      };

      // Function to recursively collect descendant nodes (children)
      const collectDescendantNodes = (nodeId: string, collected: Set<string>) => {
        // Find all children of this node and collect them
        for (const node of allNodes) {
          if (node.parentId === nodeId && !collected.has(node.id)) {
            collected.add(node.id);
            collectDescendantNodes(node.id, collected);
          }
        }
      };

      // Collect selected nodes, all their parent nodes (unless skipParentNodes), and all their descendant nodes
      const allIncludedNodeIds = new Set<string>();
      for (const nodeId of nodes) {
        if (skipParentNodes) {
          // Only add the node itself, no parent collection
          allIncludedNodeIds.add(nodeId);
        } else {
          // Collect the node itself and its parents (for folder structure)
          // Note: collectParentNodes already adds the nodeId itself
          collectParentNodes(nodeId, allIncludedNodeIds);
        }
        // Collect all descendants (children, grandchildren, etc.)
        collectDescendantNodes(nodeId, allIncludedNodeIds);
      }

      finalIncludeNodes = Array.from(allIncludedNodeIds);

      // Extract resource IDs by type
      const includedNodeDetails = allNodes.filter((node) => allIncludedNodeIds.has(node.id));

      includedTableIds = includedNodeDetails
        .filter((node) => node.resourceType === 'table')
        .map((node) => node.resourceId);

      includedFolderIds = includedNodeDetails
        .filter((node) => node.resourceType === 'folder')
        .map((node) => node.resourceId);

      includedDashboardIds = includedNodeDetails
        .filter((node) => node.resourceType === 'dashboard')
        .map((node) => node.resourceId);

      includedWorkflowIds = includedNodeDetails
        .filter((node) => node.resourceType === 'workflow')
        .map((node) => node.resourceId);

      includedAppIds = includedNodeDetails
        .filter((node) => node.resourceType === 'app')
        .map((node) => node.resourceId);

      includedRoutineIds = includedNodeDetails
        .filter((node) => node.resourceType === 'routine')
        .map((node) => node.resourceId);

      excludedTableIds = allNodes
        .filter((node) => !allIncludedNodeIds.has(node.id))
        .map((node) => node.resourceId);
      excludedFolderIds = allNodes
        .filter((node) => !allIncludedNodeIds.has(node.id))
        .map((node) => node.resourceId);
      excludedDashboardIds = allNodes
        .filter((node) => !allIncludedNodeIds.has(node.id))
        .map((node) => node.resourceId);
      excludedWorkflowIds = allNodes
        .filter((node) => !allIncludedNodeIds.has(node.id))
        .map((node) => node.resourceId);
      excludedAppIds = allNodes
        .filter((node) => !allIncludedNodeIds.has(node.id))
        .map((node) => node.resourceId);
    }

    return {
      finalIncludeNodes,
      includedTableIds,
      includedFolderIds,
      includedDashboardIds,
      includedWorkflowIds,
      includedAppIds,
      includedRoutineIds,

      excludedTableIds,
      excludedFolderIds,
      excludedDashboardIds,
      excludedWorkflowIds,
      excludedAppIds,
    };
  }

  private async findV2DuplicateLinkFields(tableIds: string[]) {
    const prisma = this.prismaService.txClient();
    const fields: DuplicateLinkFieldRaw[] = [];

    for (let index = 0; index < tableIds.length; index += v2DuplicateTableIdQueryChunkSize) {
      const tableIdChunk = tableIds.slice(index, index + v2DuplicateTableIdQueryChunkSize);
      let cursor: string | undefined;
      let hasMore = true;

      while (hasMore) {
        const page = await prisma.field.findMany({
          where: {
            tableId: { in: tableIdChunk },
            type: FieldType.Link,
            OR: [{ isLookup: false }, { isLookup: null }],
            deletedTime: null,
          },
          ...(cursor
            ? {
                cursor: {
                  id: cursor,
                },
                skip: 1,
              }
            : {}),
          select: {
            id: true,
            tableId: true,
            dbFieldName: true,
            isMultipleCellValue: true,
            meta: true,
            options: true,
          },
          orderBy: [{ tableId: 'asc' }, { id: 'asc' }],
          take: v2DuplicateLinkFieldBatchSize,
        });

        fields.push(...page);

        hasMore = page.length === v2DuplicateLinkFieldBatchSize;
        if (hasMore) {
          cursor = page[page.length - 1].id;
        }
      }
    }

    return fields;
  }

  private parseLinkFieldOptions(options: string | null): ILinkFieldOptions | undefined {
    if (!options) {
      return undefined;
    }

    try {
      return JSON.parse(options) as ILinkFieldOptions;
    } catch {
      return undefined;
    }
  }

  private resolveV2LinkOrderColumnName(options: ILinkFieldOptions): string | undefined {
    switch (options.relationship) {
      case 'manyMany':
        return '__order';
      case 'oneMany':
        return options.isOneWay ? '__order' : `${options.selfKeyName}_order`;
      case 'manyOne':
      case 'oneOne':
        return `${options.foreignKeyName}_order`;
      default:
        return undefined;
    }
  }

  private hasV2LinkOrderColumn(meta: string | null): boolean {
    if (!meta) {
      return false;
    }

    try {
      return Boolean((JSON.parse(meta) as { hasOrderColumn?: unknown }).hasOrderColumn);
    } catch {
      return false;
    }
  }

  private buildLinkFieldTableMap(
    tableIdMap: Record<string, string>,
    fields: DuplicateLinkFieldRaw[]
  ): ILinkFieldTableMap {
    const tableId2DbFieldNameMap: ILinkFieldTableMap = {};

    Object.entries(groupBy(fields, 'tableId')).forEach(([tableId, fields]) => {
      const info = fields.flatMap(({ dbFieldName, isMultipleCellValue, options }) => {
        const parsedOptions = this.parseLinkFieldOptions(options);
        if (!parsedOptions?.selfKeyName) {
          return [];
        }
        return [
          {
            dbFieldName,
            selfKeyName: parsedOptions.selfKeyName,
            ...(parsedOptions.foreignKeyName
              ? { foreignKeyName: parsedOptions.foreignKeyName }
              : {}),
            isMultipleCellValue: !!isMultipleCellValue,
          },
        ];
      });

      if (info.length) {
        tableId2DbFieldNameMap[tableId] = info;
        tableId2DbFieldNameMap[tableIdMap[tableId]] = info;
      }
    });

    return tableId2DbFieldNameMap;
  }

  private async getV2InternalLinkRelationTableMap(
    tableIdMap: Record<string, string>
  ): Promise<Record<string, V2InternalLinkFieldTableInfo[]>> {
    const tableIds = Object.keys(tableIdMap);
    const fields = (await this.findV2DuplicateLinkFields(tableIds)).filter((field) => {
      const options = this.parseLinkFieldOptions(field.options);
      return (
        options?.foreignTableId &&
        !options.baseId &&
        tableIdMap[options.foreignTableId] &&
        options.fkHostTableName &&
        options.selfKeyName &&
        options.foreignKeyName
      );
    });

    if (!fields.length) {
      return {};
    }

    const tableId2Info: Record<string, V2InternalLinkFieldTableInfo[]> = {};
    Object.entries(groupBy(fields, 'tableId')).forEach(([tableId, tableFields]) => {
      const info = tableFields.flatMap((field) => {
        const options = this.parseLinkFieldOptions(field.options);
        const foreignTableId = options?.foreignTableId;
        const lookupFieldId = options?.lookupFieldId;
        if (
          !foreignTableId ||
          !lookupFieldId ||
          !options?.relationship ||
          !options.fkHostTableName ||
          !options.selfKeyName ||
          !options.foreignKeyName
        ) {
          return [];
        }

        return [
          {
            fieldId: field.id,
            dbFieldName: field.dbFieldName,
            foreignTableId,
            lookupFieldId,
            relationship: options.relationship,
            fkHostTableName: options.fkHostTableName,
            selfKeyName: options.selfKeyName,
            foreignKeyName: options.foreignKeyName,
            isOneWay: Boolean(options.isOneWay),
            isMultipleCellValue: !!field.isMultipleCellValue,
            orderColumnName: this.hasV2LinkOrderColumn(field.meta)
              ? this.resolveV2LinkOrderColumnName(options)
              : undefined,
          },
        ];
      });

      if (info.length) {
        tableId2Info[tableId] = info;
        tableId2Info[tableIdMap[tableId]] = info;
      }
    });

    return tableId2Info;
  }

  private async getV2DisconnectedLinkFieldTableMap(
    tableIdMap: Record<string, string>,
    fromBaseId: string,
    nodes?: string[],
    skipParentNodes: boolean = false,
    untransferableTableIds: ReadonlyArray<string> = []
  ): Promise<ILinkFieldTableMap> {
    const { excludedTableIds: excludedNodeTableIds } = nodes?.length
      ? await this.collectNodesAndResourceIds(fromBaseId, nodes, skipParentNodes)
      : { excludedTableIds: undefined };
    const excludedTableIds = [...(excludedNodeTableIds ?? []), ...untransferableTableIds];

    if (!excludedTableIds.length) {
      return {};
    }

    const fields = (await this.findV2DuplicateLinkFields(Object.keys(tableIdMap))).filter((field) =>
      excludedTableIds.includes(this.parseLinkFieldOptions(field.options)?.foreignTableId ?? '')
    );

    return this.buildLinkFieldTableMap(tableIdMap, fields);
  }

  private async getV2BulkCopySourceLinkFields(params: {
    fromBaseId: string;
    sourceTableIds: string[];
    allowCrossBase: boolean;
    nodes?: string[];
    skipParentNodes: boolean;
    untransferableTableIds?: ReadonlyArray<string>;
  }): Promise<BulkCopySourceLinkField[]> {
    const {
      fromBaseId,
      sourceTableIds,
      allowCrossBase,
      nodes,
      skipParentNodes,
      untransferableTableIds = [],
    } = params;
    if (!sourceTableIds.length) {
      return [];
    }
    const { excludedTableIds: excludedNodeTableIds } = nodes?.length
      ? await this.collectNodesAndResourceIds(fromBaseId, nodes, skipParentNodes)
      : { excludedTableIds: undefined };
    const excludedTableIds = [...(excludedNodeTableIds ?? []), ...untransferableTableIds];

    const prisma = this.prismaService.txClient();
    const linkFieldRaws = await prisma.field.findMany({
      where: {
        tableId: { in: sourceTableIds },
        type: FieldType.Link,
        deletedTime: null,
      },
      select: { id: true, tableId: true, isLookup: true, options: true },
    });

    return linkFieldRaws
      .filter((field) => !field.isLookup)
      .map((field) => ({
        tableId: field.tableId,
        fieldId: field.id,
        options: this.parseLinkFieldOptions(field.options),
      }))
      .filter(
        (field): field is typeof field & { options: ILinkFieldOptions } =>
          field.options !== undefined
      )
      .filter((field) => allowCrossBase || !field.options.baseId)
      .filter((field) => !excludedTableIds.includes(field.options.foreignTableId ?? ''))
      .filter(
        (field) =>
          !!field.options.fkHostTableName &&
          !!field.options.selfKeyName &&
          !!field.options.foreignKeyName
      )
      .map((field) => ({
        tableId: field.tableId,
        fieldId: field.fieldId,
        fkHostTableName: field.options.fkHostTableName!,
        selfKeyName: field.options.selfKeyName!,
        foreignKeyName: field.options.foreignKeyName!,
      }));
  }

  async previewCrossSpaceAffectedFields(
    fromBaseId: string,
    destSpaceId: string
  ): Promise<ICrossSpaceBaseAffectedField[]> {
    if (isCrossSpaceReferenceAllowed()) return [];
    const prisma = this.prismaService.txClient();
    const tables = await prisma.tableMeta.findMany({
      where: { baseId: fromBaseId, deletedTime: null },
      select: { id: true, name: true },
    });
    if (!tables.length) return [];
    const tableNameMap = new Map(tables.map((t) => [t.id, t.name]));
    const tableIds = tables.map((t) => t.id);

    const allFields = await prisma.field.findMany({
      where: { tableId: { in: tableIds }, deletedTime: null },
      select: {
        id: true,
        name: true,
        type: true,
        tableId: true,
        isLookup: true,
        isConditionalLookup: true,
        options: true,
        lookupOptions: true,
      },
    });

    const inBaseTableIds = new Set(tableIds);
    const foreignTableIds = Array.from(
      new Set(
        allFields
          .map((f) => extractForeignTableId(f))
          .filter((ft): ft is string => !!ft && !inBaseTableIds.has(ft))
      )
    );
    if (!foreignTableIds.length) return [];

    const foreignTables = await prisma.tableMeta.findMany({
      where: { id: { in: foreignTableIds }, deletedTime: null },
      select: { id: true, base: { select: { spaceId: true } } },
    });
    const foreignSpaceMap = new Map(foreignTables.map((t) => [t.id, t.base.spaceId]));

    const affected = collectCrossSpaceAffectedFieldIds({
      fields: allFields,
      isForeignInternal: (ft) => inBaseTableIds.has(ft),
      isForeignCrossSpace: (ft) => {
        const s = foreignSpaceMap.get(ft);
        return Boolean(s && s !== destSpaceId);
      },
    });

    return allFields
      .filter((f) => affected.has(f.id))
      .map((f) => ({
        fieldId: f.id,
        fieldName: f.name,
        type: f.type,
        tableId: f.tableId,
        tableName: tableNameMap.get(f.tableId) ?? '',
      }));
  }

  private async getV2CrossBaseLinkFieldTableMap(
    tableIdMap: Record<string, string>,
    destSpaceId?: string
  ): Promise<ILinkFieldTableMap> {
    // Same contract as getCrossBaseLinkFieldTableMap above.
    if (destSpaceId && isCrossSpaceReferenceAllowed()) return {};
    const linkFields = (await this.findV2DuplicateLinkFields(Object.keys(tableIdMap))).filter(
      (field) => this.parseLinkFieldOptions(field.options)?.baseId
    );

    let crossBaseLinkFields = linkFields;
    if (destSpaceId) {
      const prisma = this.prismaService.txClient();
      const foreignBaseIds = Array.from(
        new Set(
          linkFields
            .map((field) => this.parseLinkFieldOptions(field.options)?.baseId)
            .filter((baseId): baseId is string => Boolean(baseId))
        )
      );
      const bases = foreignBaseIds.length
        ? await prisma.base.findMany({
            where: { id: { in: foreignBaseIds }, deletedTime: null },
            select: { id: true, spaceId: true },
          })
        : [];
      const crossSpaceBaseIds = new Set(
        bases.filter((base) => base.spaceId !== destSpaceId).map((base) => base.id)
      );
      crossBaseLinkFields = linkFields.filter((field) => {
        const baseId = this.parseLinkFieldOptions(field.options)?.baseId;
        return baseId && crossSpaceBaseIds.has(baseId);
      });
    }

    return this.buildLinkFieldTableMap(tableIdMap, crossBaseLinkFields);
  }

  private isRestoreSystemColumn(columnName: string) {
    return [
      '__version',
      '__auto_number',
      '__created_time',
      '__created_by',
      '__last_modified_time',
      '__last_modified_by',
      '__created_by_actor_type',
      '__created_by_actor_id',
      '__last_modified_by_actor_type',
      '__last_modified_by_actor_id',
    ].includes(columnName);
  }

  private parseJsonCellValue(value: unknown) {
    if (typeof value !== 'string') {
      return value;
    }

    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }

  private isJsonDbField(dbFieldType?: string | null) {
    return typeof dbFieldType === 'string' && dbFieldType.toLowerCase() === 'json';
  }

  private toRestoreString(value: unknown) {
    if (value instanceof Date) {
      return value.toISOString();
    }
    return String(value);
  }

  private parsePostgresTextArrayLiteral(value: string): string[] | undefined {
    if (!value.startsWith('{') || !value.endsWith('}')) {
      return undefined;
    }

    const inner = value.slice(1, -1);
    if (!inner) {
      return [];
    }

    return splitPostgresTextArrayItems(inner);
  }

  private async *createSourceTableRecordRows(
    sourceBaseId: string,
    sourceDbTableName: string,
    crossBaseLinkInfo: ILinkFieldTableInfo[],
    internalLinkInfo: V2InternalLinkFieldTableInfo[] = [],
    dateConversions: NonNullable<
      DuplicateBaseSource['dateTimeZoneConversionsByTableId']
    >[string] = []
  ): AsyncGenerator<Record<string, unknown>> {
    let lastAutoNumber = 0;

    while (true) {
      const { rows, normalizedRows } = await this.dataDbClientManager.withDataKnexConnectionForBase(
        sourceBaseId,
        async (dataKnex, connection) => {
          const query = dataKnex<Record<string, unknown>>(sourceDbTableName)
            .connection(connection)
            .select('*')
            .where('__auto_number', '>', lastAutoNumber)
            .orderBy('__auto_number', 'asc')
            .limit(v2DuplicateReadBatchSize);
          for (const conversion of dateConversions) {
            query.select(
              dataKnex.raw('timezone(?, timezone(?, ??)) as ??', [
                conversion.targetTimeZone,
                conversion.sourceTimeZone,
                conversion.dbFieldName,
                conversion.dbFieldName,
              ])
            );
          }
          const rows = await query;
          const sourceRecordIds = rows.flatMap((row) =>
            typeof row.__id === 'string' ? [row.__id] : []
          );
          const normalizedRows = await this.normalizeInternalLinkColumns(
            dataKnex,
            connection,
            rows.map((row) => this.normalizeCrossBaseLinkColumns(row, crossBaseLinkInfo)),
            sourceRecordIds,
            internalLinkInfo
          );
          return { rows, normalizedRows };
        },
        { useTransaction: true }
      );
      if (!rows.length) {
        return;
      }

      for (const row of normalizedRows) {
        yield row;
      }

      lastAutoNumber = Number(rows[rows.length - 1]?.__auto_number ?? lastAutoNumber);
    }
  }

  private normalizeCrossBaseLinkColumns(
    row: Record<string, unknown>,
    crossBaseLinkInfo: ILinkFieldTableInfo[]
  ) {
    if (!crossBaseLinkInfo.length) {
      return row;
    }

    const nextRow = { ...row };
    for (const { dbFieldName, isMultipleCellValue } of crossBaseLinkInfo) {
      if (!(dbFieldName in nextRow)) {
        continue;
      }

      nextRow[dbFieldName] = this.toCrossBaseLinkTitle(nextRow[dbFieldName], isMultipleCellValue);
    }

    return nextRow;
  }

  private async normalizeInternalLinkColumns(
    dataKnex: Knex,
    connection: PoolClient,
    rows: Record<string, unknown>[],
    sourceRecordIds: string[],
    internalLinkInfo: V2InternalLinkFieldTableInfo[]
  ) {
    if (!rows.length || !internalLinkInfo.length) {
      return rows;
    }

    const rowsById = new Map(
      rows.flatMap((row) => (typeof row.__id === 'string' ? ([[row.__id, row]] as const) : []))
    );
    clearInternalLinkColumns(rows, internalLinkInfo);

    if (!sourceRecordIds.length) {
      return rows;
    }

    for (const info of internalLinkInfo) {
      const relations = await this.findV2InternalLinkRelations(
        dataKnex,
        connection,
        sourceRecordIds,
        info
      );
      applyInternalLinkRelations(rowsById, relations, info);
    }

    return rows;
  }

  private async findV2InternalLinkRelations(
    dataKnex: Knex,
    connection: PoolClient,
    sourceRecordIds: string[],
    info: V2InternalLinkFieldTableInfo
  ): Promise<Map<string, V2LinkCellItem[]>> {
    if (info.relationship === 'manyMany' || (info.relationship === 'oneMany' && info.isOneWay)) {
      return this.findV2JunctionLinkRelations(dataKnex, connection, sourceRecordIds, info);
    }

    if (
      (info.relationship === 'manyOne' || info.relationship === 'oneOne') &&
      info.foreignKeyName !== '__id'
    ) {
      return this.findV2CurrentTableFkLinkRelations(dataKnex, connection, sourceRecordIds, info);
    }

    if (
      info.relationship === 'oneMany' ||
      ((info.relationship === 'manyOne' || info.relationship === 'oneOne') &&
        info.foreignKeyName === '__id')
    ) {
      return this.findV2ForeignTableFkLinkRelations(dataKnex, connection, sourceRecordIds, info);
    }

    return new Map();
  }

  private async findV2JunctionLinkRelations(
    dataKnex: Knex,
    connection: PoolClient,
    sourceRecordIds: string[],
    info: V2InternalLinkFieldTableInfo
  ): Promise<Map<string, V2LinkCellItem[]>> {
    const relationRows = await dataKnex(info.fkHostTableName)
      .connection(connection)
      .select({
        sourceRecordId: info.selfKeyName,
        foreignRecordId: info.foreignKeyName,
      })
      .whereIn(info.selfKeyName, sourceRecordIds)
      .orderBy(info.orderColumnName || info.foreignKeyName, 'asc');

    return this.groupLinkRelationRows(relationRows);
  }

  private async findV2CurrentTableFkLinkRelations(
    dataKnex: Knex,
    connection: PoolClient,
    sourceRecordIds: string[],
    info: V2InternalLinkFieldTableInfo
  ): Promise<Map<string, V2LinkCellItem[]>> {
    const relationRows = await dataKnex(info.fkHostTableName)
      .connection(connection)
      .select({
        sourceRecordId: info.selfKeyName,
        foreignRecordId: info.foreignKeyName,
      })
      .whereIn(info.selfKeyName, sourceRecordIds)
      .whereNotNull(info.foreignKeyName);

    return this.groupLinkRelationRows(relationRows);
  }

  private async findV2ForeignTableFkLinkRelations(
    dataKnex: Knex,
    connection: PoolClient,
    sourceRecordIds: string[],
    info: V2InternalLinkFieldTableInfo
  ): Promise<Map<string, V2LinkCellItem[]>> {
    const query = dataKnex(info.fkHostTableName)
      .connection(connection)
      .select({
        sourceRecordId: info.selfKeyName,
        foreignRecordId: info.foreignKeyName,
      })
      .whereIn(info.selfKeyName, sourceRecordIds);
    const relationRows = info.orderColumnName
      ? await query.orderBy(info.orderColumnName, 'asc')
      : await query;

    return this.groupLinkRelationRows(relationRows);
  }

  private groupLinkRelationRows(
    relationRows: Array<{ sourceRecordId?: unknown; foreignRecordId?: unknown }>
  ): Map<string, V2LinkCellItem[]> {
    const relations = new Map<string, V2LinkCellItem[]>();
    for (const { sourceRecordId, foreignRecordId } of relationRows) {
      if (typeof sourceRecordId !== 'string' || typeof foreignRecordId !== 'string') {
        continue;
      }
      const items = relations.get(sourceRecordId) ?? [];
      items.push({ id: foreignRecordId });
      relations.set(sourceRecordId, items);
    }

    return relations;
  }

  private toCrossBaseLinkTitle(value: unknown, isMultipleCellValue: boolean): unknown {
    if (value == null) {
      return value;
    }

    if (typeof value === 'string') {
      try {
        return this.toCrossBaseLinkTitle(JSON.parse(value), isMultipleCellValue);
      } catch {
        const arrayValue = this.parsePostgresTextArrayLiteral(value);
        if (arrayValue) {
          return this.toCrossBaseLinkTitle(arrayValue, isMultipleCellValue);
        }
        return value;
      }
    }

    if (Array.isArray(value)) {
      const titles = value
        .map((item) => this.toCrossBaseLinkTitle(item, false))
        .filter((item): item is string => typeof item === 'string' && Boolean(item));
      return isMultipleCellValue ? titles.join(', ') : titles[0];
    }

    if (value && typeof value === 'object') {
      if ('title' in value) {
        const title = (value as { title?: unknown }).title;
        return title == null ? null : String(title);
      }
      if ('id' in value) {
        return null;
      }
    }

    return value;
  }

  private async duplicateAttachments(
    targetBaseId: string,
    tableIdMap: Record<string, string>,
    fieldIdMap: Record<string, string>
  ) {
    const dataPrisma = this.getDataPrismaExecutor(
      (await this.dataDbClientManager.dataPrismaForBase(targetBaseId, {
        useTransaction: true,
      })) as IDataPrismaScopedClient
    );
    const userId = this.cls.get('user.id');
    for (const [sourceTableId, targetTableId] of Object.entries(tableIdMap)) {
      const fields = await this.prismaService.txClient().field.findMany({
        where: { tableId: sourceTableId, type: FieldType.Attachment, deletedTime: null },
        select: { id: true },
      });
      for (const field of fields) {
        const query = this.dbProvider
          .duplicateAttachmentTableQuery(this.knex.queryBuilder())
          .duplicateAttachmentTable(
            sourceTableId,
            targetTableId,
            field.id,
            fieldIdMap[field.id],
            userId
          )
          .toQuery();
        await dataPrisma.$executeRawUnsafe(query);
      }
    }
  }
}
