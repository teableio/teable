import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  buildIndexedSearchExpression,
  decodeTableSearchIndex,
  LEGACY_MANAGED_SEARCH_DOCUMENT_COLUMN_PREFIX,
  LEGACY_MANAGED_SEARCH_INDEX_PREFIX,
  MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX,
  MANAGED_SCOPED_SEARCH_INDEX_PREFIX,
  MANAGED_SEARCH_DOCUMENT_COLUMN_PREFIX,
  MANAGED_SEARCH_INDEX_PREFIX,
  renderSearchTextProjectionSql,
  sanitizeSearchTextProjection,
  searchTextProjectionKey,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  domainError,
  isTableSearchIndex,
  type DomainError,
  type IExecutionContext,
  type ITableSearchField,
  type ITableSearchIndex,
  type SearchFieldTextProjection,
  type Table,
} from '@teable/v2-core';
import {
  buildTableSearchVectorDefinition,
  defaultTableQueryDecisionPolicyConfig,
  reclaimDropTaskId,
  SearchScopeHeatPolicy,
  type ReconcileTableSearchVectorInput,
  type ReconcileTableSearchVectorResult,
  type SearchScopeHeatEntry,
  type SearchScopeHeatReportSnapshot,
  type TableQueryObservationWindow,
  type TableSearchAccessPathCapability,
  type TableSearchVectorReconciler,
} from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok } from 'neverthrow';

import { getTablePhysicalName, makePhysicalTableSql, quoteIdentifier } from './helpers';
import { readPostgresSearchAccessPathCapabilities } from './searchAccessPathCapability';
import { ensureSearchDocumentFunctions } from './searchDocumentFunctions';
import { createResidualSearchIndex, inspectResidualSearchIndex } from './searchResidual';
import {
  isSearchMaintenanceWindow,
  PostgresTableSearchVectorSchemaMaintenanceScheduler,
  SearchMaintenanceDeferred,
  type SearchMaintenanceOptions,
} from './searchVectorMaintenance';
import type { UnknownPostgresDatabase } from './types';

const DEFAULT_LANGUAGE_CONFIG = 'simple';
const LARGE_TABLE_REWRITE_ESTIMATED_ROWS = 50_000;
const MIN_RECOMMENDED_COST_IMPROVEMENT_PCT = 20;

// All generated columns and indexes this advisor manages carry the shared
// prefixes from @teable/v2-table-query-ops. The executor refuses to ADD/DROP
// anything that does not, so a hand-built or mistyped payload can never
// rewrite/drop a real user column or index.
const GENERATED_COLUMN_PREFIX = MANAGED_SEARCH_DOCUMENT_COLUMN_PREFIX;
const INDEX_NAME_PREFIX = MANAGED_SEARCH_INDEX_PREFIX;
const SCOPED_EXPRESSION_INDEX_PREFIX = MANAGED_SCOPED_SEARCH_INDEX_PREFIX;
const LEGACY_GENERATED_COLUMN_PREFIX = LEGACY_MANAGED_SEARCH_DOCUMENT_COLUMN_PREFIX;
const LEGACY_INDEX_NAME_PREFIX = LEGACY_MANAGED_SEARCH_INDEX_PREFIX;
const SEARCH_DOCUMENT_DEFINITION_VERSION = 'v2';
const SEARCH_SEMANTICS_SAMPLE_LIMIT = 3;
const SEARCH_SEMANTICS_FIELD_PREVIEW_LIMIT = 4;
const SEARCH_SEMANTICS_TOKEN_LIMIT = 16;
const SEARCH_SEMANTICS_PREVIEW_LENGTH = 120;

class SearchGenerationTargetChangedError extends Error {}
class SearchGenerationCleanupIdentityChangedError extends Error {}

export const toSearchGenerationError = (error: unknown): DomainError =>
  error instanceof SearchMaintenanceDeferred
    ? domainError.conflict({
        code: 'table_query_ops.search_maintenance_deferred',
        message: error.message,
        cause: error.cause,
      })
    : error instanceof SearchGenerationTargetChangedError
      ? domainError.conflict({
          code: 'table_query_ops.search_target_changed',
          message: error.message,
        })
      : domainError.infrastructure({
          cause: error,
          message: error instanceof Error ? error.message : 'Failed to reconcile search vector',
        });

type ExplainRow = {
  readonly 'QUERY PLAN': unknown;
};

type ExplainPlan = {
  readonly startupCost?: number;
  readonly totalCost?: number;
  readonly nodeType?: string;
  readonly indexName?: string;
  readonly rawPlan?: unknown;
};

export type TableQuerySearchVectorNextAction =
  | 'ready_for_confirmation'
  | 'no_index_change'
  | 'candidate_not_recommended'
  | 'needs_plan_validation'
  | 'manual_investigation';

export type TableQuerySearchVectorFieldSummary = {
  readonly fieldId: string;
  readonly fieldDbName?: string;
  readonly fieldType: string;
  readonly valueType?: string;
  readonly included: boolean;
  readonly storage?: 'document' | 'residual';
  readonly textProjection?: SearchFieldTextProjection;
  readonly skippedReason?: string;
};

export type TableQuerySearchVectorInventory = {
  readonly state: 'ready' | 'missing' | 'stale' | 'invalid' | 'unknown';
  readonly semantics?: 'substring';
  readonly provider?: TableQuerySubstringSearchProvider;
  readonly operatorClass?: TableQuerySubstringSearchOperatorClass;
  readonly existingGeneratedColumn?: string;
  readonly existingIndexName?: string;
  readonly existingIndexValid?: boolean;
  readonly residualIndexName?: string;
  readonly residualReady?: boolean;
  readonly staleReasons: readonly string[];
};

export type TableQuerySubstringSearchProvider = 'pg_bigm' | 'pg_trgm';

export type TableQuerySubstringSearchOperatorClass = 'gin_bigm_ops' | 'gin_trgm_ops';

export type TableQuerySubstringSearchProviderCapability = {
  readonly provider: TableQuerySubstringSearchProvider;
  readonly extensionName: TableQuerySubstringSearchProvider;
  readonly operatorClass: TableQuerySubstringSearchOperatorClass;
  readonly operatorClassSchema?: string;
  readonly extensionInstalled: boolean;
  readonly extensionAvailable: boolean;
  readonly operatorClassInstalled: boolean;
  readonly usable: boolean;
  readonly minimumProbeLength: number;
  readonly reason?:
    | 'extension_not_installed'
    | 'extension_unavailable'
    | 'extension_not_preloaded'
    | 'operator_class_missing';
};

export type TableQuerySubstringSearchCapabilities = {
  readonly selectedProvider: TableQuerySubstringSearchProvider;
  readonly providers: readonly TableQuerySubstringSearchProviderCapability[];
};

export type TableQuerySearchVectorPlanEvidence = {
  readonly explainStatus: 'validated' | 'skipped' | 'failed';
  readonly explainMethod?: 'explain' | 'hypothetical_index' | 'real_index';
  readonly explainReason?: string;
  readonly costBefore?: number;
  readonly costAfter?: number;
  readonly costDeltaPct?: number;
  readonly planNodeBefore?: string;
  readonly planNodeAfter?: string;
  readonly usesCandidateIndex?: boolean;
  readonly semanticsCompatible?: boolean;
  readonly hypotheticalIndexStatement?: string;
  readonly sqlDetails?: TableQuerySearchVectorSqlDetails;
};

export type SearchGenerationExecutionState = {
  readonly version: 1;
  readonly kind: 'search_generation';
  readonly targetDefinition: string;
  readonly dbTableName: string;
  readonly tableOid: string;
  readonly expectedVersion: number;
  readonly generatedColumnName?: string;
  readonly indexName: string;
  readonly residualIndexName?: string;
  readonly phase: 'prepared' | 'column_ready' | 'index_ready' | 'validated' | 'published';
  readonly planEvidence?: TableQuerySearchVectorPlanEvidence;
  readonly maintenanceAuthorization?: {
    readonly knownSmallRowCap: number;
    readonly allowUnknownOrLargeRewrite: boolean;
  };
};

export type TableQuerySearchVectorSqlDetails = {
  readonly beforeSql: string;
  readonly afterSql: string;
  readonly searchProbeLengthBucket: 'none' | 'short' | 'medium' | 'long';
  readonly placeholders: {
    readonly likePattern: string;
    /** @deprecated Substring access paths use likePattern. */
    readonly tsquery: string;
  };
  readonly redaction: 'search_probe_parameterized';
};

export type TableQuerySearchSemanticsStrategy =
  | 'ilike'
  | 'bigram'
  | 'trigram'
  | 'tsvector_simple'
  | 'tsvector_english'
  | 'tsvector_pg_jieba';

export type TableQuerySearchSemanticsToken = {
  readonly token: string;
  readonly alias?: string;
  readonly lexemes: readonly string[];
};

export type TableQuerySearchSemanticsSampleResult = {
  readonly recordId?: string;
  readonly fieldPreviews: readonly {
    readonly fieldId: string;
    readonly fieldDbName: string;
    readonly preview: string;
    readonly previewLength: number;
    readonly truncated: boolean;
  }[];
};

export type TableQuerySearchSemanticsAssessment = {
  readonly status: 'needs_llm_review' | 'not_evaluated';
  readonly reasonCodes: readonly string[];
  readonly instruction: string;
};

export type TableQuerySearchSemanticsComparison = {
  readonly strategy: TableQuerySearchSemanticsStrategy;
  readonly label: string;
  readonly semantics: 'substring' | 'trigram_substring' | 'full_text';
  readonly available: boolean;
  readonly availabilityReason?: string;
  readonly tokenizer?: string;
  readonly languageConfig?: string;
  readonly indexSupport:
    | 'none'
    | 'generated_text_gin'
    | 'existing_or_manual_trigram'
    | 'generated_tsvector_gin'
    | 'extension_required';
  readonly tokenPreview: readonly TableQuerySearchSemanticsToken[];
  readonly tokenCount?: number;
  readonly explainStatus: 'validated' | 'skipped' | 'failed';
  readonly explainReason?: string;
  readonly cost?: number;
  readonly planNode?: string;
  readonly usesIndex?: boolean;
  readonly matchCount?: number;
  readonly matchCountDeltaFromIlike?: number;
  readonly matchCountDeltaPctFromIlike?: number;
  readonly sampleOverlapWithIlike?: number;
  readonly sampleResults: readonly TableQuerySearchSemanticsSampleResult[];
  readonly reasonablenessAssessment: TableQuerySearchSemanticsAssessment;
};

export type TableQuerySearchSemanticsReport = {
  readonly searchProbeLengthBucket: 'none' | 'short' | 'medium' | 'long';
  readonly comparedStrategies: readonly TableQuerySearchSemanticsStrategy[];
  readonly baselineStrategy: 'ilike';
  readonly comparisons: readonly TableQuerySearchSemanticsComparison[];
  readonly llmEvaluationInput: {
    readonly status: 'needs_llm_review';
    readonly redaction: 'ephemeral_operator_probe_not_persisted';
    readonly searchProbe: string;
    readonly instruction: string;
    readonly criteria: readonly string[];
    readonly strategies: readonly {
      readonly strategy: TableQuerySearchSemanticsStrategy;
      readonly label: string;
      readonly tokenPreview: readonly TableQuerySearchSemanticsToken[];
      readonly matchCount?: number;
      readonly cost?: number;
      readonly sampleResults: readonly TableQuerySearchSemanticsSampleResult[];
    }[];
  };
};

export type TableQuerySearchVectorRecommendation = {
  readonly candidateKey: string;
  readonly tableId: string;
  readonly baseId: string;
  readonly generatedColumnName?: string;
  readonly generatedTextColumnName?: string;
  readonly indexName: string;
  readonly indexKind: 'gin_bigm' | 'gin_trgm';
  readonly accessPath: 'generated_text';
  readonly semantics: 'substring';
  readonly provider: TableQuerySubstringSearchProvider;
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly providerCapabilities: readonly TableQuerySubstringSearchProviderCapability[];
  readonly operatorClass: TableQuerySubstringSearchOperatorClass;
  readonly minimumProbeLength: number;
  /** @deprecated Substring search does not use a text-search language configuration. */
  readonly languageConfig: string;
  readonly searchScope: 'selected_fields' | 'all_fields';
  readonly coveredFields: readonly TableQuerySearchVectorFieldSummary[];
  readonly skippedFields: readonly TableQuerySearchVectorFieldSummary[];
  readonly estimatedRows: number;
  readonly tableSizeBytes?: number;
  readonly inventory: TableQuerySearchVectorInventory;
  readonly planEvidence: TableQuerySearchVectorPlanEvidence;
  readonly semanticsReport?: TableQuerySearchSemanticsReport;
  readonly nextAction: TableQuerySearchVectorNextAction;
};

export type TableQueryScopedSearchIndexRecommendation = {
  readonly candidateKey: string;
  readonly tableId: string;
  readonly baseId: string;
  readonly indexName: string;
  readonly indexKind: 'gin_bigm_expression' | 'gin_trgm_expression';
  readonly accessPath: 'scoped_expression_gin';
  readonly semantics: 'substring';
  readonly provider: TableQuerySubstringSearchProvider;
  readonly operatorClass: TableQuerySubstringSearchOperatorClass;
  readonly minimumProbeLength: number;
  readonly languageConfig: string;
  readonly searchedFieldIds: readonly string[];
  readonly coveredFields: readonly TableQuerySearchVectorFieldSummary[];
  readonly scopeHeat: SearchScopeHeatEntry;
  readonly planEvidence: TableQuerySearchVectorPlanEvidence;
  readonly nextAction: TableQuerySearchVectorNextAction;
};

export type AnalyzeTableSearchVectorInput = {
  readonly table: Table;
  readonly fieldIds?: readonly string[];
  readonly searchScope?: 'all_fields' | 'selected_fields';
  readonly provider?: TableQuerySubstringSearchProvider;
  readonly languageConfig?: string;
  readonly searchProbe?: string;
  readonly includeResultSamples?: boolean;
  readonly sampleResultLimit?: number;
  readonly maxRecommendations?: number;
  readonly observations?: readonly TableQueryObservationWindow[];
};

export type AnalyzeTableSearchVectorResult = {
  readonly tableId: string;
  readonly baseId: string;
  readonly languageConfig: string;
  readonly searchProbeLengthBucket: 'none' | 'short' | 'medium' | 'long';
  readonly scannedFieldCount: number;
  readonly coveredFieldCount: number;
  readonly skippedFieldCount: number;
  readonly recommendations: readonly TableQuerySearchVectorRecommendation[];
  readonly scopeHeatReport?: SearchScopeHeatReportSnapshot;
  readonly scopedExpressionRecommendations: readonly TableQueryScopedSearchIndexRecommendation[];
  readonly inventory: TableQuerySearchVectorInventory;
  readonly coverageReport: {
    readonly scannedFieldCount: number;
    readonly coveredFieldCount: number;
    readonly skippedFieldCount: number;
    readonly skippedReasons: Readonly<Record<string, number>>;
  };
};

export type ExecuteTableSearchVectorInput = {
  readonly tableId: string;
  readonly execution?: ReconcileTableSearchVectorInput['execution'];
  readonly maintenance?: {
    readonly configKey: string;
    readonly searchScope: 'all_fields' | 'selected_fields';
    readonly tableVersion?: number;
    readonly expansion: boolean;
    readonly options: SearchMaintenanceOptions;
  };
  readonly payload: {
    readonly candidateKey: string;
    readonly languageConfig: string;
    readonly searchProbe?: string;
    readonly validationMode?: 'plan' | 'real_ddl';
    readonly requirePlanImprovement?: boolean;
    readonly generatedColumnName?: string;
    readonly indexName: string;
    readonly provider?: TableQuerySubstringSearchProvider;
    readonly operatorClass?: TableQuerySubstringSearchOperatorClass;
    readonly fields: readonly {
      readonly fieldId: string;
      readonly fieldDbName: string;
      readonly fieldType?: string;
      readonly textProjection?: SearchFieldTextProjection;
      readonly storage?: 'document' | 'residual';
    }[];
    readonly searchScope?: 'all_fields' | 'selected_fields';
    readonly allowLargeTableRewrite?: boolean;
    readonly rebuild?: boolean;
  };
};

export type SearchVectorExecutionCandidateInput = {
  readonly candidateKey: string;
  readonly generatedColumnName?: string;
  readonly indexName: string;
  readonly fields: readonly {
    readonly fieldId: string;
    readonly fieldDbName: string;
    readonly textProjection?: SearchFieldTextProjection;
  }[];
};

export type DropTableSearchVectorResult = {
  readonly action: 'dropped';
  readonly tableId: string;
  readonly hadManagedObjects: boolean;
  readonly candidateKey?: string;
  readonly generatedColumnName?: string;
  readonly indexName?: string;
};

export type ExecuteTableSearchVectorResult = {
  readonly action: 'created' | 'rebuilt' | 'verified';
  readonly createdOrVerified: boolean;
  readonly candidateKey: string;
  readonly generatedColumnName?: string;
  readonly indexName: string;
  readonly semantics: 'substring';
  readonly provider: TableQuerySubstringSearchProvider;
  readonly operatorClass: TableQuerySubstringSearchOperatorClass;
  readonly languageConfig: string;
  readonly fieldIds: readonly string[];
  readonly fieldDbNames: readonly string[];
  readonly estimatedRows: number;
  readonly inventory: TableQuerySearchVectorInventory;
  readonly planEvidence?: TableQuerySearchVectorPlanEvidence;
};

type TableMetaRow = {
  readonly base_id: string;
  readonly space_id: string | null;
  readonly db_table_name: string;
  readonly version: number;
};

type SearchVectorConfigRow = {
  readonly candidate_key: string;
  readonly semantics: string;
  readonly access_path: string;
  readonly provider: string;
  readonly operator_class: string | null;
  readonly generated_column_name: string | null;
  readonly serving_snapshot: unknown;
  readonly index_name: string;
  readonly language_config: string;
  readonly field_ids: unknown;
  readonly search_scope: string;
};

type PhysicalTable = {
  readonly schema: string;
  readonly tableName: string;
};

type IncludedSearchVectorField = TableQuerySearchVectorFieldSummary & {
  readonly fieldDbName: string;
};

const requireProviderCapability = (
  capabilities: TableQuerySubstringSearchCapabilities,
  provider: TableQuerySubstringSearchProvider
): TableQuerySubstringSearchProviderCapability => {
  const capability = capabilities.providers.find((item) => item.provider === provider);
  if (!capability) throw new Error('Substring search provider capability resolution failed');
  return capability;
};

const buildPhysicalNameFailureResult = (input: {
  readonly tableId: string;
  readonly baseId: string;
  readonly languageConfig: string;
  readonly searchProbe?: string;
  readonly fieldSummaries: readonly TableQuerySearchVectorFieldSummary[];
  readonly coveredFields: readonly IncludedSearchVectorField[];
  readonly skippedFields: readonly TableQuerySearchVectorFieldSummary[];
}): AnalyzeTableSearchVectorResult => ({
  tableId: input.tableId,
  baseId: input.baseId,
  languageConfig: input.languageConfig,
  searchProbeLengthBucket: lengthBucket(input.searchProbe),
  scannedFieldCount: input.fieldSummaries.length,
  coveredFieldCount: input.coveredFields.length,
  skippedFieldCount: input.skippedFields.length,
  recommendations: [],
  scopedExpressionRecommendations: [],
  inventory: {
    state: 'unknown',
    staleReasons: ['physical_table_name_failed'],
  },
  coverageReport: buildCoverage(input.fieldSummaries),
});

const buildSearchAccessPathRecommendation = (input: {
  readonly tableId: string;
  readonly baseId: string;
  readonly languageConfig: string;
  readonly requestedFieldIds?: readonly string[];
  readonly searchScope?: 'all_fields' | 'selected_fields';
  readonly coveredFields: readonly IncludedSearchVectorField[];
  readonly skippedFields: readonly TableQuerySearchVectorFieldSummary[];
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly providerCapabilities: readonly TableQuerySubstringSearchProviderCapability[];
  readonly names: SearchGenerationNames;
  readonly estimatedRows: number;
  readonly tableSizeBytes?: number;
  readonly inventory: TableQuerySearchVectorInventory;
  readonly planEvidence: TableQuerySearchVectorPlanEvidence;
  readonly semanticsReport?: TableQuerySearchSemanticsReport;
  readonly nextAction: TableQuerySearchVectorNextAction;
}): TableQuerySearchVectorRecommendation | undefined => {
  if (!input.coveredFields.length) return undefined;
  return {
    candidateKey: input.names.candidateKey,
    tableId: input.tableId,
    baseId: input.baseId,
    generatedColumnName: input.names.generatedColumnName,
    generatedTextColumnName: input.names.generatedColumnName,
    indexName: input.names.indexName,
    indexKind: input.providerCapability.provider === 'pg_bigm' ? 'gin_bigm' : 'gin_trgm',
    accessPath: 'generated_text',
    semantics: 'substring',
    provider: input.providerCapability.provider,
    providerCapability: input.providerCapability,
    providerCapabilities: input.providerCapabilities,
    operatorClass: input.providerCapability.operatorClass,
    minimumProbeLength: input.providerCapability.minimumProbeLength,
    languageConfig: input.languageConfig,
    searchScope:
      input.searchScope ?? (input.requestedFieldIds?.length ? 'selected_fields' : 'all_fields'),
    coveredFields: input.coveredFields,
    skippedFields: input.skippedFields,
    estimatedRows: input.estimatedRows,
    ...(input.tableSizeBytes == null ? {} : { tableSizeBytes: input.tableSizeBytes }),
    inventory: input.inventory,
    planEvidence: input.planEvidence,
    ...(input.semanticsReport ? { semanticsReport: input.semanticsReport } : {}),
    nextAction: input.nextAction,
  };
};

type SearchAccessPathExecutionField = ExecuteTableSearchVectorInput['payload']['fields'][number] & {
  readonly fieldDbName: string;
};

const requireExecutionFields = (
  fields: ExecuteTableSearchVectorInput['payload']['fields']
): readonly SearchAccessPathExecutionField[] => {
  const included = fields
    .filter((field): field is SearchAccessPathExecutionField => Boolean(field.fieldDbName))
    .map((field) => ({
      ...field,
      // Payloads arrive as JSON; never let an unvalidated projection reach DDL.
      textProjection: sanitizeSearchTextProjection(field.textProjection),
    }));
  if (!included.length) {
    throw new SearchGenerationTargetChangedError(
      'Search access-path task payload must include at least one field'
    );
  }
  return included;
};

const requireUsableExecutionProvider = (
  capabilities: TableQuerySubstringSearchCapabilities,
  requestedProvider?: TableQuerySubstringSearchProvider
): TableQuerySubstringSearchProviderCapability => {
  const selectedProvider = requestedProvider ?? capabilities.selectedProvider;
  const capability = requireProviderCapability(capabilities, selectedProvider);
  if (!capability.usable) {
    throw new Error(
      `Substring search provider ${selectedProvider} is not usable (${capability.reason ?? 'capability_missing'})`
    );
  }
  return capability;
};

const assertExecutionOperatorClass = (
  requested: TableQuerySubstringSearchOperatorClass | undefined,
  capability: TableQuerySubstringSearchProviderCapability
): void => {
  if (!requested || requested === capability.operatorClass) return;
  throw new SearchGenerationTargetChangedError(
    `Substring search operator class ${requested} does not match provider ${capability.provider}`
  );
};

const resolveExecutionValidation = (
  input: ExecuteTableSearchVectorInput,
  capability: TableQuerySubstringSearchProviderCapability
): {
  readonly validationMode: 'plan' | 'real_ddl';
  readonly searchProbe?: string;
} => {
  const validationMode = input.payload.validationMode ?? 'plan';
  const searchProbe = input.payload.searchProbe;
  if (validationMode !== 'real_ddl') return { validationMode, searchProbe };
  if (!searchProbe?.trim()) {
    throw new Error('Real-DDL search access-path validation requires a searchProbe');
  }
  if (Array.from(searchProbe.trim()).length < capability.minimumProbeLength) {
    throw new Error(
      `Real-DDL substring validation requires at least ${capability.minimumProbeLength} characters for ${capability.provider}`
    );
  }
  return { validationMode, searchProbe };
};

const assertInventoryCanBeApplied = (
  inventory: TableQuerySearchVectorInventory,
  rebuild: boolean | undefined
): void => {
  if (inventory.state !== 'stale' && inventory.state !== 'invalid') return;
  if (rebuild) return;
  throw new Error(
    `Managed substring search objects are ${inventory.state}; rerun with rebuild=true`
  );
};

/**
 * Columns that PostgreSQL itself generates, whatever the field meta claims. Legacy CreatedBy /
 * LastModifiedBy columns and drifted formulas can be GENERATED while meta says otherwise; a
 * generated document may not reference them (42P17), so they must leave the document.
 */
export const readPhysicallyGeneratedColumnNames = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: PhysicalTable
): Promise<ReadonlySet<string>> => {
  const rows = await sql<{ column_name: string }>`
    SELECT a.attname AS column_name
    FROM pg_attribute a
    JOIN pg_class t ON t.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = ${physical.schema}
      AND t.relname = ${physical.tableName}
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attgenerated <> ''
  `.execute(db);
  return new Set(rows.rows.map((row) => row.column_name));
};

export class PostgresTableSearchVectorAdvisor {
  constructor(
    private readonly dataDb: Kysely<UnknownPostgresDatabase>,
    private readonly metaDb?: Kysely<UnknownPostgresDatabase>
  ) {}

  async analyze(
    _context: IExecutionContext,
    input: AnalyzeTableSearchVectorInput
  ): Promise<AnalyzeTableSearchVectorResult> {
    const table = input.table;
    const tableId = table.id().toString();
    const baseId = table.baseId().toString();
    const languageConfig = normalizeLanguageConfig(input.languageConfig);
    const capabilities = await readSubstringSearchCapabilities(this.dataDb);
    const selectedProvider = input.provider ?? capabilities.selectedProvider;
    const providerCapability = requireProviderCapability(capabilities, selectedProvider);
    const physicalResult = getTablePhysicalName(table);
    // A column PostgreSQL generates cannot appear in the document, whatever the field meta says.
    const generatedColumns = physicalResult.isOk()
      ? await readPhysicallyGeneratedColumnNames(this.dataDb, physicalResult.value)
      : new Set<string>();
    const excludeFieldIds = generatedColumns.size
      ? table
          .getFields()
          .filter((field) => {
            const name = field.dbFieldName();
            if (name.isErr()) return false;
            const column = name._unsafeUnwrap().value();
            return column.isOk() && generatedColumns.has(column._unsafeUnwrap());
          })
          .map((field) => field.id().toString())
      : [];
    const definition = buildTableSearchVectorDefinition(table, {
      fieldIds: input.fieldIds,
      semantics: 'substring',
      provider: selectedProvider,
      ...(excludeFieldIds.length ? { excludeFieldIds } : {}),
    });
    if (definition.isErr()) throw definition.error;
    const fieldSummaries: readonly TableQuerySearchVectorFieldSummary[] = [
      ...definition.value.fields.map((field) => ({ ...field, storage: 'document' as const })),
      ...definition.value.residualFields.map((field) => ({
        ...field,
        storage: 'residual' as const,
      })),
      ...definition.value.skippedFields,
    ];
    const coveredFields = fieldSummaries.filter(
      (field): field is IncludedSearchVectorField => field.included && Boolean(field.fieldDbName)
    );
    const skippedFields = fieldSummaries.filter((field) => !field.included);
    if (physicalResult.isErr()) {
      return buildPhysicalNameFailureResult({
        tableId,
        baseId,
        languageConfig,
        searchProbe: input.searchProbe,
        fieldSummaries,
        coveredFields,
        skippedFields,
      });
    }

    const physical = physicalResult.value;
    const rowEstimate = await readRowEstimate(this.dataDb, physical);
    const estimatedRows = rowEstimate.rows;
    const tableSizeBytes = await readTableSizeBytes(this.dataDb, physical);
    const canonicalNames = buildSearchVectorNames(tableId, providerCapability, coveredFields);
    const publishedRaw = this.metaDb
      ? (
          await sql<{ search_index: unknown }>`SELECT search_index FROM table_meta
          WHERE id = ${tableId} AND deleted_time IS NULL`.execute(this.metaDb)
        ).rows[0]?.search_index
      : table.searchIndex();
    const published = decodeTableSearchIndex(publishedRaw);
    const physicalName = table.dbTableName().andThen((name) => name.value());
    const names =
      isTableSearchIndex(published) &&
      published.definitionKey === canonicalNames.candidateKey &&
      (published.document ?? published.residual)?.provider === providerCapability.provider &&
      published.searchScope ===
        (input.searchScope ?? (input.fieldIds?.length ? 'selected_fields' : 'all_fields')) &&
      physicalName.isOk() &&
      published.dbTableName === physicalName.value
        ? {
            ...canonicalNames,
            generatedColumnName: published.document?.generatedColumnName,
            indexName: published.document?.indexName ?? published.residual!.indexName,
            residualIndexName: published.residual?.indexName,
          }
        : canonicalNames;
    const inventory = await inspectSearchVectorInventory(
      this.dataDb,
      physical,
      names,
      coveredFields,
      providerCapability
    );
    const planEvidence = await this.validatePlan({
      physical,
      providerCapability,
      fields: coveredFields,
      searchProbe: input.searchProbe,
    });
    const semanticsReport = await analyzeSearchSemantics(this.dataDb, {
      physical,
      fields: coveredFields,
      providerCapabilities: capabilities.providers,
      searchProbe: input.searchProbe,
      includeResultSamples: input.includeResultSamples ?? true,
      sampleResultLimit: input.sampleResultLimit ?? SEARCH_SEMANTICS_SAMPLE_LIMIT,
    });
    const nextAction = chooseNextAction({
      inventory,
      planEvidence,
      coveredFieldCount: coveredFields.length,
    });

    const recommendation = buildSearchAccessPathRecommendation({
      tableId,
      baseId,
      languageConfig,
      requestedFieldIds: input.fieldIds,
      searchScope: input.searchScope,
      coveredFields,
      skippedFields,
      providerCapability,
      providerCapabilities: capabilities.providers,
      names,
      estimatedRows,
      tableSizeBytes,
      inventory,
      planEvidence,
      semanticsReport,
      nextAction,
    });

    const scopeHeatReport = this.evaluateScopeHeat(input.observations, estimatedRows);
    if (scopeHeatReport?.isErr()) throw scopeHeatReport.error;
    const scopedExpressionRecommendations = scopeHeatReport?.isOk()
      ? await this.buildScopedExpressionRecommendations({
          scopeHeatEntries: scopeHeatReport.value.hotScopes(),
          coveredFields,
          tableId,
          baseId,
          providerCapability,
          physical,
          globalGeneratedColumnName: names.generatedColumnName,
          globalInventoryState: inventory.state,
          searchProbe: input.searchProbe,
        })
      : [];

    return {
      tableId,
      baseId,
      languageConfig,
      searchProbeLengthBucket: lengthBucket(input.searchProbe),
      scannedFieldCount: fieldSummaries.length,
      coveredFieldCount: coveredFields.length,
      skippedFieldCount: skippedFields.length,
      recommendations: recommendation
        ? [recommendation].slice(0, input.maxRecommendations ?? 1)
        : [],
      ...(scopeHeatReport?.isOk() ? { scopeHeatReport: scopeHeatReport.value.snapshot() } : {}),
      scopedExpressionRecommendations: scopedExpressionRecommendations.slice(
        0,
        input.maxRecommendations ?? 5
      ),
      inventory,
      coverageReport: buildCoverage(fieldSummaries),
    };
  }

  private async buildScopedExpressionRecommendations(input: {
    readonly scopeHeatEntries: readonly SearchScopeHeatEntry[];
    readonly coveredFields: readonly IncludedSearchVectorField[];
    readonly tableId: string;
    readonly baseId: string;
    readonly providerCapability: TableQuerySubstringSearchProviderCapability;
    readonly physical: PhysicalTable;
    readonly globalGeneratedColumnName?: string;
    readonly globalInventoryState: TableQuerySearchVectorInventory['state'];
    readonly searchProbe?: string;
  }): Promise<readonly TableQueryScopedSearchIndexRecommendation[]> {
    const recommendations = await Promise.all(
      input.scopeHeatEntries.map(
        async (scopeHeat): Promise<TableQueryScopedSearchIndexRecommendation | undefined> => {
          const scopeFieldIds = new Set(scopeHeat.searchedFieldIds);
          const scopeFields = input.coveredFields.filter((field) =>
            scopeFieldIds.has(field.fieldId)
          );
          if (scopeFields.length !== scopeFieldIds.size) return undefined;

          const names = buildScopedExpressionIndexNames(
            input.tableId,
            input.providerCapability,
            scopeFields
          );
          const planEvidence =
            input.globalInventoryState === 'ready'
              ? await this.validatePlan({
                  physical: input.physical,
                  providerCapability: input.providerCapability,
                  fields: scopeFields,
                  searchProbe: input.searchProbe,
                  globalGeneratedColumnName: input.globalGeneratedColumnName,
                })
              : {
                  explainStatus: 'skipped' as const,
                  explainReason: 'global_search_vector_not_ready',
                };

          return {
            candidateKey: names.candidateKey,
            tableId: input.tableId,
            baseId: input.baseId,
            indexName: names.indexName,
            indexKind:
              input.providerCapability.provider === 'pg_bigm'
                ? 'gin_bigm_expression'
                : 'gin_trgm_expression',
            accessPath: 'scoped_expression_gin',
            semantics: 'substring',
            provider: input.providerCapability.provider,
            operatorClass: input.providerCapability.operatorClass,
            minimumProbeLength: input.providerCapability.minimumProbeLength,
            languageConfig: DEFAULT_LANGUAGE_CONFIG,
            searchedFieldIds: scopeHeat.searchedFieldIds,
            coveredFields: scopeFields,
            scopeHeat,
            planEvidence,
            nextAction: chooseScopedExpressionNextAction(planEvidence),
          };
        }
      )
    );
    return recommendations.filter(
      (item): item is TableQueryScopedSearchIndexRecommendation => item != null
    );
  }

  private evaluateScopeHeat(
    observations: readonly TableQueryObservationWindow[] | undefined,
    estimatedRows: number
  ): ReturnType<SearchScopeHeatPolicy['evaluate']> | undefined {
    return observations?.length
      ? new SearchScopeHeatPolicy().evaluate({ observations, estimatedRows })
      : undefined;
  }

  private async validatePlan(input: {
    readonly physical: PhysicalTable;
    readonly providerCapability: TableQuerySubstringSearchProviderCapability;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
    readonly globalGeneratedColumnName?: string;
  }): Promise<TableQuerySearchVectorPlanEvidence> {
    if (!input.fields.length) {
      return {
        explainStatus: 'skipped',
        explainReason: 'no_indexable_search_fields',
      };
    }
    if (!input.providerCapability.usable) {
      return {
        explainStatus: 'skipped',
        explainReason: `${input.providerCapability.provider}_${
          input.providerCapability.reason ?? 'unusable'
        }`,
      };
    }
    if (!input.searchProbe?.trim()) {
      return {
        explainStatus: 'skipped',
        explainReason: 'search_probe_missing',
      };
    }
    if (Array.from(input.searchProbe.trim()).length < input.providerCapability.minimumProbeLength) {
      return {
        explainStatus: 'skipped',
        explainReason: `${input.providerCapability.provider}_probe_too_short`,
      };
    }

    try {
      const sqlDetails = input.globalGeneratedColumnName
        ? buildScopedSearchVectorSqlDetails({
            ...input,
            globalGeneratedColumnName: input.globalGeneratedColumnName,
          })
        : buildSearchVectorExpressionSqlDetails(input);
      return await this.dataDb.connection().execute(async (db) => {
        const before = input.globalGeneratedColumnName
          ? await explainScopedSearch(db, {
              ...input,
              globalGeneratedColumnName: input.globalGeneratedColumnName,
            })
          : await explainSearchBefore(db, input);
        const hypotheticalIndexStatement = buildHypotheticalSearchVectorIndexStatement(input);
        const hypopgSchema = await readHypopgSchema(db);
        if (!hypopgSchema) {
          return {
            explainStatus: 'validated',
            explainMethod: 'explain',
            explainReason: 'hypopg_extension_unavailable',
            costBefore: before.totalCost,
            planNodeBefore: before.nodeType,
            hypotheticalIndexStatement,
            sqlDetails,
          };
        }

        await resetHypopg(db, hypopgSchema);
        try {
          await sql`
            SELECT * FROM ${sql.raw(quoteIdentifier(hypopgSchema))}.hypopg_create_index(${hypotheticalIndexStatement})
          `.execute(db);
          const after = input.globalGeneratedColumnName
            ? await explainScopedSearch(db, {
                ...input,
                globalGeneratedColumnName: input.globalGeneratedColumnName,
              })
            : await explainSearchAfter(db, input);
          return {
            explainStatus: 'validated',
            explainMethod: 'hypothetical_index',
            explainReason: 'plan_validated',
            costBefore: before.totalCost,
            costAfter: after.totalCost,
            costDeltaPct: explainCostDeltaPct(before.totalCost, after.totalCost),
            planNodeBefore: before.nodeType,
            planNodeAfter: after.nodeType,
            usesCandidateIndex:
              input.globalGeneratedColumnName != null
                ? planReferencesHypotheticalIndex(after.rawPlan)
                : Boolean(after.indexName) || planReferencesHypotheticalIndex(after.rawPlan),
            hypotheticalIndexStatement,
            sqlDetails,
          };
        } catch (hypoError) {
          if (!isHypopgGinUnsupported(hypoError)) {
            throw hypoError;
          }
          // Stock HypoPG only models btree/brin/hash — a hypothetical GIN throws
          // "access method gin is not supported". Don't lose the real before cost we
          // already measured; degrade to explain-only so nextAction stays
          // needs_plan_validation instead of a bare failure.
          return {
            explainStatus: 'validated',
            explainMethod: 'explain',
            explainReason: `hypopg_gin_unsupported: ${
              hypoError instanceof Error ? hypoError.message : String(hypoError)
            }`,
            costBefore: before.totalCost,
            planNodeBefore: before.nodeType,
            hypotheticalIndexStatement,
            sqlDetails,
          };
        } finally {
          await resetHypopg(db, hypopgSchema);
        }
      });
    } catch (error) {
      return {
        explainStatus: 'failed',
        explainReason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

const advisoryUnlockFailure = (primary: unknown, unlockError: unknown): Error => {
  const unlock = unlockError instanceof Error ? unlockError : new Error(String(unlockError));
  const message = primary instanceof Error ? primary.message : String(primary);
  return new Error(`${message}; advisory unlock also failed: ${unlock.message}`, {
    cause: primary,
  });
};

export class PostgresTableSearchVectorExecutor {
  constructor(
    private readonly metaDb: Kysely<UnknownPostgresDatabase>,
    private readonly dataDb: Kysely<UnknownPostgresDatabase>,
    private readonly isConnectionUnavailable?: (error: unknown) => boolean,
    private readonly deferRetirement = false
  ) {}

  async execute(input: ExecuteTableSearchVectorInput): Promise<ExecuteTableSearchVectorResult> {
    return this.withPhysicalLocks(input.tableId, (executor) => executor.executeUnlocked(input));
  }

  private async withPhysicalLocks<T>(
    tableId: string,
    work: (executor: PostgresTableSearchVectorExecutor) => Promise<T>,
    deferUnavailableConnection = false
  ): Promise<T> {
    const metadataNamespace = 'teable.table_query_ops.search_vector';
    const dataNamespace = 'teable.table_query_ops.search_vector.data';
    const rethrowPrelockConnectionFailure = (error: unknown): never => {
      if (deferUnavailableConnection && this.isConnectionUnavailable?.(error)) {
        throw new SearchMaintenanceDeferred(
          `Search retirement connection unavailable: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
      throw error;
    };
    const acquireLock = async (
      db: Kysely<UnknownPostgresDatabase>,
      namespace: string,
      metadata?: Kysely<UnknownPostgresDatabase>
    ) => {
      for (;;) {
        if (metadata) await sql`SELECT 1`.execute(metadata);
        let acquired: boolean;
        try {
          const result = await sql<{ acquired: boolean }>`SELECT pg_try_advisory_lock(
            hashtext(${namespace}), hashtext(${tableId})) AS acquired`.execute(db);
          acquired = Boolean(result.rows[0]?.acquired);
        } catch (error) {
          // An idle socket can fail on its first query after pool reservation.
          // No retirement work runs until this data lock succeeds; a lost session
          // releases its advisory lock even if its result never reaches us.
          if (namespace === dataNamespace) rethrowPrelockConnectionFailure(error);
          throw error;
        }
        if (acquired) return;
        // A blocking SELECT can hold the snapshot that a surviving concurrent build needs.
        await setTimeout(25);
      }
    };
    const releaseLock = (db: Kysely<UnknownPostgresDatabase>, namespace: string) =>
      sql`SELECT pg_advisory_unlock(hashtext(${namespace}), hashtext(${tableId}))`.execute(db);
    const withHeldLock = async <TResult>(
      db: Kysely<UnknownPostgresDatabase>,
      namespace: string,
      run: () => Promise<TResult>
    ): Promise<TResult> => {
      let primaryFailure: { error: unknown } | undefined;
      try {
        return await run();
      } catch (error) {
        primaryFailure = { error };
        throw error;
      } finally {
        try {
          await releaseLock(db, namespace);
        } catch (error) {
          if (!primaryFailure) throw error;
          throw advisoryUnlockFailure(primaryFailure.error, error);
        }
      }
    };
    const withConnection = async <TResult>(
      db: Kysely<UnknownPostgresDatabase>,
      useConnection: (connection: Kysely<UnknownPostgresDatabase>) => Promise<TResult>
    ): Promise<TResult> => {
      if (db !== this.dataDb || !deferUnavailableConnection || !this.isConnectionUnavailable) {
        return db.connection().execute(useConnection);
      }
      let acquired = false;
      try {
        return await db.connection().execute(async (connection) => {
          acquired = true;
          return useConnection(connection);
        });
      } catch (error) {
        // Callback entry separates reservation failures from subsequent execution.
        // Only the data advisory-lock query has its own prelock classification.
        if (!acquired) rethrowPrelockConnectionFailure(error);
        throw error;
      }
    };
    return withConnection(this.metaDb, async (meta) => {
      await acquireLock(meta, metadataNamespace);
      let primaryFailure: { readonly error: unknown } | undefined;
      try {
        if (this.dataDb === this.metaDb) {
          await acquireLock(meta, dataNamespace);
          return await withHeldLock(meta, dataNamespace, () =>
            work(
              new PostgresTableSearchVectorExecutor(
                meta,
                meta,
                this.isConnectionUnavailable,
                this.deferRetirement
              )
            )
          );
        }
        return await withConnection(this.dataDb, async (data) => {
          await acquireLock(data, dataNamespace, meta);
          return withHeldLock(data, dataNamespace, async () => {
            await sql`SELECT 1`.execute(meta);
            return work(
              new PostgresTableSearchVectorExecutor(
                meta,
                data,
                this.isConnectionUnavailable,
                this.deferRetirement
              )
            );
          });
        });
      } catch (error) {
        primaryFailure = { error };
        throw error;
      } finally {
        try {
          await releaseLock(meta, metadataNamespace);
        } catch (unlockError) {
          // A shared session that dies during the data lock loses this
          // session-scoped advisory lock with the connection, so that unlock
          // failure must not displace the primary deferral. Any other unlock
          // failure, including a distinct metadata session's, stays bounded.
          if (!primaryFailure) throw unlockError;
          // pg reports a socket that already failed before accepting new queries.
          const sessionLost =
            primaryFailure.error instanceof SearchMaintenanceDeferred &&
            this.dataDb === this.metaDb &&
            (this.isConnectionUnavailable?.(unlockError) === true ||
              (unlockError instanceof Error &&
                unlockError.message ===
                  'Client has encountered a connection error and is not queryable'));
          if (!sessionLost) throw advisoryUnlockFailure(primaryFailure.error, unlockError);
        }
      }
    });
  }

  private inDataTransaction(data: Kysely<UnknownPostgresDatabase>) {
    // A shared reserved connection cannot re-enter its outer executor while a
    // transaction owns it. BYODB metadata must still use the metadata session.
    return new PostgresTableSearchVectorExecutor(
      this.metaDb === this.dataDb ? data : this.metaDb,
      data,
      this.isConnectionUnavailable,
      this.deferRetirement
    );
  }

  private async checkpoint(
    input: Pick<ExecuteTableSearchVectorInput, 'tableId' | 'execution'>,
    state?: SearchGenerationExecutionState
  ): Promise<void> {
    if (!input.execution) return;
    const owner = input.execution;
    const updated = await sql<{ id: string }>`
      UPDATE table_query_remediation_task
      SET execution_state = COALESCE(${state ? JSON.stringify(state) : null}::jsonb, execution_state)
      WHERE id = ${owner.taskId} AND table_id = ${input.tableId} AND status = 'running'
        AND locked_by = ${owner.workerId} AND locked_at = ${owner.lockedAt}
      RETURNING id
    `.execute(this.metaDb);
    if (!updated.rows.length) throw new Error('Search task execution ownership was lost');
  }

  private async prepareGeneration(
    input: ExecuteTableSearchVectorInput,
    tableMeta: TableMetaRow,
    physical: PhysicalTable,
    currentConfig: SearchVectorConfigRow | undefined,
    providerCapability: TableQuerySubstringSearchProviderCapability
  ): Promise<SearchGenerationExecutionState | undefined> {
    if (!input.execution) return undefined;
    await this.checkpoint(input);
    const rows = await sql<{ execution_state: SearchGenerationExecutionState | null }>`
      SELECT execution_state FROM table_query_remediation_task WHERE id = ${input.execution.taskId}
    `.execute(this.metaDb);
    const identity = await sql<{ oid: string }>`
      SELECT to_regclass(${makePhysicalTableSql(physical.schema, physical.tableName)})::oid::text AS oid
    `.execute(this.dataDb);
    const tableOid = identity.rows[0]?.oid;
    if (!tableOid) throw new SearchGenerationTargetChangedError('Search physical table is missing');
    const targetDefinition = JSON.stringify({
      candidateKey: input.payload.candidateKey,
      fields: input.payload.fields.map(({ storage, ...field }) =>
        storage === 'residual' ? { ...field, storage } : field
      ),
      provider: providerCapability.provider,
      operatorClass: providerCapability.operatorClass,
      searchScope: input.payload.searchScope ?? 'all_fields',
    });
    const existing = rows.rows[0]?.execution_state;
    if (existing) {
      if (
        existing.version !== 1 ||
        existing.kind !== 'search_generation' ||
        existing.targetDefinition !== targetDefinition ||
        existing.dbTableName !== tableMeta.db_table_name ||
        existing.tableOid !== tableOid
      )
        throw new SearchGenerationTargetChangedError(
          'Frozen search generation target changed; analyze and approve again'
        );
      assertManagedSearchVectorNames(existing.generatedColumnName, existing.indexName);
      if (
        existing.residualIndexName &&
        !existing.residualIndexName.startsWith(MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX)
      )
        throw new Error('Interrupted residual index name is not managed');
      return existing;
    }
    const suffix = createHash('sha256').update(input.execution.taskId).digest('hex').slice(0, 16);
    const verifyCurrent =
      !input.payload.rebuild && currentConfig?.candidate_key === input.payload.candidateKey;
    const names = buildSearchVectorNames(input.tableId, providerCapability, input.payload.fields);
    if (names.candidateKey !== input.payload.candidateKey)
      throw new SearchGenerationTargetChangedError(
        'Search generation definition does not match its managed names'
      );
    let state: SearchGenerationExecutionState = {
      version: 1,
      kind: 'search_generation',
      targetDefinition,
      dbTableName: tableMeta.db_table_name,
      tableOid,
      expectedVersion: tableMeta.version,
      generatedColumnName: verifyCurrent
        ? (currentConfig.generated_column_name ?? undefined)
        : names.generatedColumnName
          ? `${names.generatedColumnName.slice(0, 46)}_${suffix}`
          : undefined,
      indexName: verifyCurrent
        ? currentConfig.index_name
        : `${names.indexName.slice(0, 46)}_${suffix}`,
      residualIndexName: verifyCurrent
        ? decodeTableSearchIndex(currentConfig.serving_snapshot)?.residual?.indexName
        : names.residualIndexName
          ? `${names.residualIndexName.slice(0, 46)}_${suffix}`
          : undefined,
      phase: 'prepared',
      ...(input.maintenance?.expansion
        ? {
            maintenanceAuthorization: {
              knownSmallRowCap: input.maintenance.options.knownSmallRowCap ?? 5000,
              allowUnknownOrLargeRewrite:
                input.maintenance.options.allowUnknownOrLargeRewrite === true,
            },
          }
        : {}),
    };
    const canonical = {
      ...state,
      generatedColumnName: names.generatedColumnName,
      indexName: names.indexName,
      residualIndexName: names.residualIndexName,
    };
    const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
    const presence = await sql<{ present: boolean }>`SELECT
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${tableSql})
        AND attname = ${names.generatedColumnName ?? null} AND NOT attisdropped) OR
      to_regclass(${`${quoteIdentifier(physical.schema)}.${quoteIdentifier(names.indexName)}`}) IS NOT NULL OR
      to_regclass(${names.residualIndexName ? `${quoteIdentifier(physical.schema)}.${quoteIdentifier(names.residualIndexName)}` : null}) IS NOT NULL AS present
    `.execute(this.dataDb);
    if (!presence.rows[0]?.present) {
      await this.checkpoint(input, state);
      return state;
    }
    const observed = await this.inspectOwnedGeneration(
      input.tableId,
      input.execution.taskId,
      canonical,
      tableMeta,
      physical
    );
    if (!observed.safe)
      throw new SearchGenerationTargetChangedError(
        'Canonical search objects have incompatible ownership or definition; refusing an unreachable duplicate'
      );
    if (observed.referenced) {
      // Protected objects are never claimed or deleted here. Building a shadow
      // generation must not take an exclusive lock on the old serving table
      // while readers hold snapshots needed by the later concurrent build.
      await this.checkpoint(input, state);
      return state;
    }
    if (names.residualIndexName)
      throw new SearchGenerationTargetChangedError(
        'Unjournaled residual search objects cannot be adopted as a legacy document generation'
      );
    await this.dataDb.transaction().execute(async (data) => {
      await sql.raw(`LOCK TABLE ${tableSql} IN ACCESS EXCLUSIVE MODE`).execute(data);
      const executor = this.inDataTransaction(data);
      const objects = await executor.inspectOwnedGeneration(
        input.tableId,
        input.execution!.taskId,
        canonical,
        tableMeta,
        physical
      );
      if (!objects.safe)
        throw new SearchGenerationTargetChangedError(
          'Canonical search objects have incompatible ownership or definition; refusing an unreachable duplicate'
        );
      if (objects.present && !objects.referenced) state = canonical;
      await executor.checkpoint(input, state);
    });
    return state;
  }

  async adoptLegacyAdminGeneration(input: ReconcileTableSearchVectorInput): Promise<void> {
    if (!input.execution || !input.expectedDefinitionKey || input.mode === 'drop') return;
    const owner = input.execution;
    const expected = input.expectedDefinitionKey;
    const tableId = input.table.id().toString();
    await this.withPhysicalLocks(tableId, async (executor) => {
      await executor.checkpoint({ tableId, execution: owner });
      const task = await sql<{ execution_state: unknown }>`SELECT execution_state
        FROM table_query_remediation_task WHERE id = ${owner.taskId}`.execute(executor.metaDb);
      if (task.rows[0]?.execution_state) return;
      const prefix = `search_document:${tableId}:`;
      if (!expected.startsWith(prefix)) return;
      const [providerName, hash, extra] = expected.slice(prefix.length).split(':');
      if (
        extra !== undefined ||
        !/^[a-f0-9]+$/.test(hash ?? '') ||
        (providerName !== 'pg_trgm' && providerName !== 'pg_bigm')
      )
        return;
      const tableMeta = await executor.requireTableMeta(tableId);
      const physical = splitPhysicalName(tableMeta.db_table_name, tableMeta.base_id);
      const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
      const column = `${GENERATED_COLUMN_PREFIX}${hash}`.slice(0, 63);
      const index = `${INDEX_NAME_PREFIX}${tableId}_${hash}`.slice(0, 63);
      if (
        await executor.generationIsReferenced(owner.taskId, {
          generatedColumnName: column,
          indexName: index,
        })
      )
        return;
      const artifacts = await sql<{ present: boolean; dependencies: string[] }>`SELECT
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${tableSql})
          AND attname = ${column} AND NOT attisdropped) OR
        to_regclass(${`${quoteIdentifier(physical.schema)}.${quoteIdentifier(index)}`}) IS NOT NULL AS present,
        ARRAY(SELECT DISTINCT source.attname::text FROM pg_attribute generated
          JOIN pg_attrdef ad ON ad.adrelid = generated.attrelid AND ad.adnum = generated.attnum
          JOIN pg_depend d ON d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid
            AND d.refclassid = 'pg_class'::regclass AND d.refobjid = generated.attrelid
            AND d.refobjsubid > 0 AND d.deptype = 'n'
          JOIN pg_attribute source ON source.attrelid = d.refobjid AND source.attnum = d.refobjsubid
          WHERE generated.attrelid = to_regclass(${tableSql}) AND generated.attname = ${column}
            AND NOT generated.attisdropped AND NOT source.attisdropped) AS dependencies
      `.execute(executor.dataDb);
      const artifact = artifacts.rows[0];
      if (!artifact?.present) return;
      const dependencies = new Set(artifact.dependencies);
      // Recover only the original physical contributors, not today's all-field
      // scope. The domain visitor remains authoritative for their projections.
      const fieldIds = input.fieldIds?.length
        ? input.fieldIds
        : input.table
            .getFields()
            .filter((field) => {
              const name = field.dbFieldName().andThen((value) => value.value());
              return name.isOk() && dependencies.has(name.value);
            })
            .map((field) => field.id().toString());
      const definition = buildTableSearchVectorDefinition(input.table, {
        fieldIds,
        semantics: 'substring',
        provider: providerName,
      });
      const refusal = (reason: string) =>
        new SearchGenerationTargetChangedError(
          `Canonical search objects have incompatible ownership or definition; refusing an unreachable duplicate: ${reason}`
        );
      if (definition.isErr() || !fieldIds.length || (!input.fieldIds?.length && !dependencies.size))
        throw refusal('original field contributors are unavailable');
      const fields = definition.value.fields.map((field) => ({
        fieldId: field.fieldId,
        fieldDbName: field.fieldDbName,
        fieldType: field.fieldType,
        textProjection: field.textProjection,
      }));
      if (
        !input.fieldIds?.length &&
        (fields.length !== dependencies.size ||
          fields.some((field) => !dependencies.has(field.fieldDbName)))
      )
        throw refusal('physical dependencies do not match the domain projections');
      const capabilities = await readSubstringSearchCapabilities(executor.dataDb);
      const provider = requireProviderCapability(capabilities, providerName);
      const names = buildSearchVectorNames(tableId, provider, fields);
      if (names.candidateKey !== expected || (input.provider && input.provider !== providerName))
        throw refusal('reconstructed candidate or provider differs from the original approval');
      // prepareGeneration locks the table and re-proves marker, actual parsed
      // expression, provider, opclass, references and identity before journaling.
      await executor.prepareGeneration(
        {
          tableId,
          execution: owner,
          payload: {
            ...names,
            fields,
            provider: providerName,
            operatorClass: provider.operatorClass,
            languageConfig: input.languageConfig ?? DEFAULT_LANGUAGE_CONFIG,
            searchScope: input.fieldIds?.length ? 'selected_fields' : 'all_fields',
            rebuild: input.mode === 'rebuild',
          },
        },
        tableMeta,
        physical,
        await executor.currentConfig(tableId),
        provider
      );
    });
  }

  /**
   * Table-level kill switch: drop the managed generated column + GIN index and
   * disable every active config row so the runtime falls back to plain ILIKE.
   */
  async drop(
    tableId: string,
    expectedDefinitionKey?: string,
    productDropSnapshot?: unknown
  ): Promise<DropTableSearchVectorResult> {
    return this.withPhysicalLocks(
      tableId,
      (executor) => executor.dropUnlocked(tableId, expectedDefinitionKey, productDropSnapshot),
      this.deferRetirement && Boolean(expectedDefinitionKey)
    );
  }

  private async dropUnlocked(
    tableId: string,
    expectedDefinitionKey?: string,
    productDropSnapshot?: unknown
  ): Promise<DropTableSearchVectorResult> {
    const tableMeta = await this.requireTableMeta(tableId);
    const physical = splitPhysicalName(tableMeta.db_table_name, tableMeta.base_id);
    const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
    if (expectedDefinitionKey)
      return this.dropRetiredGeneration(tableId, expectedDefinitionKey, tableMeta, physical);
    if (productDropSnapshot !== undefined) {
      const snapshot = await sql<{ matches: boolean }>`
        SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', c.id, 'key', c.candidate_key, 'index', c.index_name,
          'column', c.generated_column_name, 'serving', c.serving_snapshot
        ) ORDER BY c.id) FROM table_query_search_vector_config c WHERE c.table_id = ${tableId}), '[]'::jsonb)
          = ${JSON.stringify(productDropSnapshot)}::jsonb->'configs'
          AND ((SELECT search_index FROM table_meta WHERE id = ${tableId}) IS NULL OR
            (SELECT search_index FROM table_meta WHERE id = ${tableId}) = ${JSON.stringify(productDropSnapshot)}::jsonb->'searchIndex') AS matches
      `.execute(this.metaDb);
      if (!snapshot.rows[0]?.matches)
        throw new SearchGenerationTargetChangedError(
          'Product search configuration changed before drop'
        );
    }
    const configs = await this.allManagedConfigs(tableId);
    const currentConfig = configs[0];
    // Validate the entire set before DDL. Independent replacements retain old
    // objects, and retries must also reclaim objects from already-disabled rows.
    for (const config of configs) {
      assertManagedSearchVectorNames(config.generated_column_name, config.index_name);
      const snapshot = decodeTableSearchIndex(config.serving_snapshot);
      if (
        snapshot?.residual &&
        !snapshot.residual.indexName.startsWith(MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX)
      )
        throw new Error('Refusing to drop an unmanaged residual index');
    }
    const reclaimedGeneration =
      !expectedDefinitionKey &&
      (await this.dropAbandonedGenerations(
        tableId,
        tableMeta,
        physical,
        productDropSnapshot !== undefined
      ));
    await this.clearServingObjects(
      physical,
      configs.flatMap((config) => [
        config.index_name,
        ...(decodeTableSearchIndex(config.serving_snapshot)?.residual
          ? [decodeTableSearchIndex(config.serving_snapshot)!.residual!.indexName]
          : []),
      ]),
      configs.map((config) => config.generated_column_name)
    );
    for (const config of configs) {
      const snapshot = decodeTableSearchIndex(config.serving_snapshot);
      if (snapshot?.residual && snapshot.residual.indexName !== config.index_name)
        await this.dropManagedIndex(physical.schema, snapshot.residual.indexName);
      await this.dropManagedIndex(physical.schema, config.index_name);
      await this.dropManagedColumn(tableSql, config.generated_column_name);
    }
    {
      await sql`
        UPDATE table_query_search_vector_config
        SET status = 'disabled',
            last_inspection = ${JSON.stringify({
              state: 'disabled',
              staleReasons: ['manually_dropped'],
            })}::jsonb,
            last_modified_time = now()
        WHERE table_id = ${tableId}
          AND status IN ('ready', 'stale', 'rebuild_pending')
      `.execute(this.metaDb);
    }

    return {
      action: 'dropped',
      tableId,
      hadManagedObjects: Boolean(currentConfig) || reclaimedGeneration,
      ...(currentConfig
        ? {
            candidateKey: currentConfig.candidate_key,
            generatedColumnName: currentConfig.generated_column_name ?? undefined,
            indexName: currentConfig.index_name,
          }
        : {}),
    };
  }
  private async dropRetiredGeneration(
    tableId: string,
    scopeKey: string,
    tableMeta: TableMetaRow,
    physical: PhysicalTable
  ): Promise<DropTableSearchVectorResult> {
    const config = await this.claimedReclaimConfig(tableId, scopeKey);
    if (!config) {
      return { action: 'dropped', tableId, hadManagedObjects: false, candidateKey: scopeKey };
    }
    const { taskId, state } = await this.loadRetiredGeneration(
      tableId,
      config,
      tableMeta,
      physical
    );
    let retained: unknown;
    for (const artifact of ['document', 'residual'] as const) {
      if (artifact === 'document' ? !state.generatedColumnName : !state.residualIndexName) continue;
      try {
        await this.reclaimGeneration(
          tableId,
          taskId,
          state,
          tableMeta,
          physical,
          true,
          scopeKey,
          artifact
        );
      } catch (error) {
        if (!retained || retained instanceof SearchMaintenanceDeferred) retained = error;
      }
    }
    if (retained) throw retained;
    await sql`UPDATE table_query_search_vector_config
      SET last_inspection = ${JSON.stringify({ state: 'disabled', staleReasons: ['reclaimed_after_grace'] })}::jsonb,
        serving_snapshot = NULL, reclaim_disabled_at = NULL, reclaim_drop_after = NULL,
        reclaim_drop_queued_at = NULL, reclaim_idx_scan_baseline = NULL, reclaim_sampled_at = NULL,
        last_modified_time = now()
      WHERE table_id = ${tableId} AND candidate_key = ${scopeKey} AND status = 'disabled'
    `.execute(this.metaDb);
    return {
      action: 'dropped',
      tableId,
      hadManagedObjects: true,
      candidateKey: scopeKey,
      generatedColumnName: config.generated_column_name ?? undefined,
      indexName: config.index_name,
    };
  }

  private async loadRetiredGeneration(
    tableId: string,
    config: SearchVectorConfigRow,
    tableMeta: TableMetaRow,
    physical: PhysicalTable
  ): Promise<{ taskId: string; state: SearchGenerationExecutionState }> {
    const snapshot = decodeTableSearchIndex(config.serving_snapshot);
    if (!snapshot) throw new Error('Search retirement ownership snapshot is unavailable');
    const journals = await sql<{ id: string; execution_state: SearchGenerationExecutionState }>`
      SELECT id, execution_state FROM table_query_remediation_task
      WHERE table_id = ${tableId} AND execution_state->>'kind' = 'search_generation'
        AND execution_state->>'indexName' = ${config.index_name}
        AND execution_state->>'generatedColumnName' IS NOT DISTINCT FROM ${config.generated_column_name}
      ORDER BY created_time DESC
    `.execute(this.metaDb);
    const journal = journals.rows.find((row) =>
      row.execution_state.indexName.endsWith(
        `_${createHash('sha256').update(row.id).digest('hex').slice(0, 16)}`
      )
    );
    const fieldOrder = parseStringArray(config.field_ids) ?? [];
    const identity = await sql<{ oid: string }>`SELECT
      to_regclass(${makePhysicalTableSql(physical.schema, physical.tableName)})::oid::text AS oid
    `.execute(this.dataDb);
    const state: SearchGenerationExecutionState = journal?.execution_state ?? {
      version: 1,
      kind: 'search_generation',
      targetDefinition: JSON.stringify({
        candidateKey: snapshot.definitionKey,
        provider: config.provider,
        operatorClass: config.operator_class,
        fields: [
          ...(snapshot.document?.fields ?? []),
          ...(snapshot.residual?.fields ?? []).map((field) => ({ ...field, storage: 'residual' })),
        ].sort(
          (left, right) => fieldOrder.indexOf(left.fieldId) - fieldOrder.indexOf(right.fieldId)
        ),
      }),
      dbTableName: snapshot.dbTableName,
      tableOid: identity.rows[0]?.oid ?? '',
      expectedVersion: tableMeta.version,
      generatedColumnName: config.generated_column_name ?? undefined,
      indexName: config.index_name,
      residualIndexName: snapshot.residual?.indexName,
      phase: 'published',
    };
    return { taskId: journal?.id ?? '', state };
  }

  async reclaimFailedTask(
    tableId: string,
    owner: NonNullable<ExecuteTableSearchVectorInput['execution']>
  ): Promise<void> {
    await this.withPhysicalLocks(tableId, async (executor) => {
      await executor.checkpoint({ tableId, execution: owner });
      const rows = await sql<{
        execution_state: SearchGenerationExecutionState | null;
        payload: ExecuteTableSearchVectorInput['payload'] & { expectedDefinitionKey?: string };
      }>`
        SELECT execution_state, payload FROM table_query_remediation_task WHERE id = ${owner.taskId}
      `.execute(executor.metaDb);
      let state: SearchGenerationExecutionState | null | undefined = rows.rows[0]?.execution_state;
      const payload = rows.rows[0]?.payload;
      if (!state && !payload) return;
      const tableMeta = await executor.requireTableMeta(tableId);
      const physical = splitPhysicalName(tableMeta.db_table_name, tableMeta.base_id);
      if (!state && payload) {
        if (Array.isArray(payload.fields) && payload.candidateKey) {
          const capabilities = await readSubstringSearchCapabilities(executor.dataDb);
          const provider = requireProviderCapability(
            capabilities,
            payload.provider === 'pg_bigm' ? 'pg_bigm' : 'pg_trgm'
          );
          state = await executor.prepareGeneration(
            { tableId, execution: owner, payload },
            tableMeta,
            physical,
            undefined,
            provider
          );
        } else {
          const candidate = payload.expectedDefinitionKey;
          const prefix = `search_document:${tableId}:`;
          const hash = candidate?.startsWith(prefix) ? candidate.split(':').at(-1) : undefined;
          if (hash && /^[a-f0-9]+$/.test(hash)) {
            const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
            const column = `${GENERATED_COLUMN_PREFIX}${hash}`.slice(0, 63);
            const index = `${INDEX_NAME_PREFIX}${tableId}_${hash}`.slice(0, 63);
            const legacy = await sql<{ present: boolean }>`SELECT
              EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${tableSql})
                AND attname = ${column} AND NOT attisdropped) OR
              to_regclass(${`${quoteIdentifier(physical.schema)}.${quoteIdentifier(index)}`}) IS NOT NULL AS present
            `.execute(executor.dataDb);
            if (
              legacy.rows[0]?.present &&
              !(await executor.generationIsReferenced(owner.taskId, {
                generatedColumnName: column,
                indexName: index,
              }))
            )
              throw new Error(
                'Pre-upgrade canonical artifacts retained: approved field definition is unavailable, so cleanup ownership cannot be proven'
              );
          }
          return;
        }
      }
      if (!state) return;
      await executor.reclaimGeneration(tableId, owner.taskId, state, tableMeta, physical, true);
    });
  }

  private async dropAbandonedGenerations(
    tableId: string,
    tableMeta: TableMetaRow,
    physical: PhysicalTable,
    productOnly = false
  ): Promise<boolean> {
    const tasks = await sql<{ id: string; execution_state: SearchGenerationExecutionState }>`
      SELECT id, execution_state FROM table_query_remediation_task
      WHERE table_id = ${tableId}
        AND kind IN ('create_search_access_path', 'rebuild_search_access_path', 'create_search_vector', 'rebuild_search_vector')
        AND (status = 'cancelled' OR (status = 'failed' AND attempts >= max_attempts))
        AND (locked_at IS NULL OR locked_at < now() - interval '60 seconds')
        AND execution_state->>'kind' = 'search_generation'
        AND (${!productOnly} OR payload->>'productSwitch' = 'true')
    `.execute(this.metaDb);
    let reclaimed = false;
    for (const task of tasks.rows)
      reclaimed =
        (await this.reclaimGeneration(
          tableId,
          task.id,
          task.execution_state,
          tableMeta,
          physical,
          false
        )) || reclaimed;
    return reclaimed;
  }

  private async reclaimGeneration(
    tableId: string,
    taskId: string,
    state: SearchGenerationExecutionState,
    tableMeta: TableMetaRow,
    physical: PhysicalTable,
    reportUnsafe: boolean,
    retiringConfigKey?: string,
    artifact?: 'document' | 'residual'
  ): Promise<boolean> {
    return this.dataDb
      .transaction()
      .execute(async (data) => {
        const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
        try {
          await sql
            .raw(
              `LOCK TABLE ${tableSql} IN ACCESS EXCLUSIVE MODE${retiringConfigKey ? ' NOWAIT' : ''}`
            )
            .execute(data);
        } catch (error) {
          if (
            this.deferRetirement &&
            retiringConfigKey &&
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === '55P03'
          )
            throw new SearchMaintenanceDeferred('Search retirement is waiting for the table lock');
          throw error;
        }
        const executor = this.inDataTransaction(data);
        const objects = await executor.inspectOwnedGeneration(
          tableId,
          taskId,
          state,
          tableMeta,
          physical,
          retiringConfigKey,
          artifact
        );
        if (objects.referenced) {
          if (retiringConfigKey)
            throw new Error(
              'Search retirement retained: artifacts are referenced by another config, serving snapshot or active journal'
            );
          return false;
        }
        if (!objects.safe) {
          if (reportUnsafe)
            throw new Error(
              'Search generation cleanup refused: artifact ownership or definition cannot be proven; journal retained'
            );
          return false;
        }
        if (objects.residualIndex && state.residualIndexName)
          await executor.dropGenerationResidualIndex(
            physical.schema,
            state.residualIndexName,
            objects.residualIndex.oid
          );
        // DROP COLUMN removes its dependent index by identity. An absent document
        // index name must never be resolved again after ownership inspection.
        if (objects.column && state.generatedColumnName)
          await executor.dropManagedColumn(tableSql, state.generatedColumnName);
        return Boolean(objects.column || objects.index || objects.residualIndex);
      })
      .catch((error: unknown) => {
        if (error instanceof SearchGenerationCleanupIdentityChangedError && !reportUnsafe)
          return false;
        throw error;
      });
  }

  private async dropGenerationResidualIndex(
    schema: string,
    name: string,
    expectedOid: string
  ): Promise<void> {
    const lockedName = `tqops_gc_${randomUUID().replaceAll('-', '')}`;
    // Rename acquires the relation lock. A replacement on another table can be
    // renamed, but an OID mismatch rolls back this transaction before any DROP.
    await sql
      .raw(
        `ALTER INDEX ${quoteIdentifier(schema)}.${quoteIdentifier(name)} RENAME TO ${quoteIdentifier(lockedName)}`
      )
      .execute(this.dataDb);
    const lockedSql = `${quoteIdentifier(schema)}.${quoteIdentifier(lockedName)}`;
    const identity = await sql<{
      oid: string | null;
    }>`SELECT to_regclass(${lockedSql})::oid::text AS oid`.execute(this.dataDb);
    if (identity.rows[0]?.oid !== expectedOid)
      throw new SearchGenerationCleanupIdentityChangedError(
        'Search generation cleanup refused: residual index identity changed; journal retained'
      );
    await sql.raw(`DROP INDEX ${lockedSql}`).execute(this.dataDb);
  }

  private async generationIsReferenced(
    taskId: string,
    state: Pick<
      SearchGenerationExecutionState,
      'indexName' | 'generatedColumnName' | 'residualIndexName'
    >,
    retiringConfig?: { readonly tableId: string; readonly scopeKey: string }
  ): Promise<boolean> {
    const indexNames = [
      ...new Set([state.indexName, ...(state.residualIndexName ? [state.residualIndexName] : [])]),
    ];
    const columnNames = state.generatedColumnName ? [state.generatedColumnName] : [];
    const references = await sql<{ referenced: boolean }>`SELECT
      EXISTS (SELECT 1 FROM table_query_search_vector_config WHERE
        NOT (table_id = ${retiringConfig?.tableId ?? ''} AND candidate_key = ${retiringConfig?.scopeKey ?? ''})
        AND NOT coalesce(last_inspection->'staleReasons' @> '["reclaimed_after_grace"]'::jsonb, false)
        AND (index_name = ANY(${indexNames}::text[]) OR generated_column_name = ANY(${columnNames}::text[])
          OR serving_snapshot->>'indexName' = ANY(${indexNames}::text[])
          OR serving_snapshot->>'generatedColumnName' = ANY(${columnNames}::text[])
          OR serving_snapshot->'document'->>'indexName' = ANY(${indexNames}::text[])
          OR serving_snapshot->'document'->>'generatedColumnName' = ANY(${columnNames}::text[])
          OR serving_snapshot->'residual'->>'indexName' = ANY(${indexNames}::text[]))) OR
      EXISTS (SELECT 1 FROM table_meta WHERE search_index->>'indexName' = ANY(${indexNames}::text[])
        OR search_index->>'generatedColumnName' = ANY(${columnNames}::text[])
        OR search_index->'document'->>'indexName' = ANY(${indexNames}::text[])
        OR search_index->'document'->>'generatedColumnName' = ANY(${columnNames}::text[])
        OR search_index->'residual'->>'indexName' = ANY(${indexNames}::text[])) OR
      EXISTS (SELECT 1 FROM table_query_remediation_task WHERE id <> ${taskId}
        AND status IN ('queued', 'running', 'failed')
        AND (status <> 'failed' OR attempts < max_attempts)
        AND (execution_state->>'indexName' = ANY(${indexNames}::text[])
          OR execution_state->>'residualIndexName' = ANY(${indexNames}::text[])
          OR execution_state->>'generatedColumnName' = ANY(${columnNames}::text[]))) AS referenced
    `.execute(this.metaDb);
    return references.rows[0]?.referenced === true;
  }

  private async inspectOwnedGeneration(
    tableId: string,
    taskId: string,
    state: SearchGenerationExecutionState,
    tableMeta: TableMetaRow,
    physical: PhysicalTable,
    retiringConfigKey?: string,
    artifact?: 'document' | 'residual'
  ): Promise<{
    safe: boolean;
    present: boolean;
    referenced: boolean;
    column?: { tableOid: string; attnum: number };
    index?: { oid: string };
    residualIndex?: { oid: string };
  }> {
    const unsafe = { safe: false, present: true, referenced: false };
    const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);
    const identity = await sql<{ oid: string | null }>`
      SELECT to_regclass(${tableSql})::oid::text AS oid
    `.execute(this.dataDb);
    if (
      state.version !== 1 ||
      state.kind !== 'search_generation' ||
      state.dbTableName !== tableMeta.db_table_name ||
      state.tableOid !== identity.rows[0]?.oid
    )
      return unsafe;
    let target: Pick<
      ExecuteTableSearchVectorInput['payload'],
      'candidateKey' | 'fields' | 'provider' | 'operatorClass'
    >;
    try {
      target = JSON.parse(state.targetDefinition);
    } catch {
      return unsafe;
    }
    if (
      !target ||
      !Array.isArray(target.fields) ||
      !['pg_trgm', 'pg_bigm'].includes(target.provider ?? '')
    )
      return unsafe;
    const capabilities = await readSubstringSearchCapabilities(this.dataDb);
    const provider = requireProviderCapability(
      capabilities,
      target.provider === 'pg_bigm' ? 'pg_bigm' : 'pg_trgm'
    );
    if (target.provider !== provider.provider || target.operatorClass !== provider.operatorClass)
      return unsafe;
    const fields = requireExecutionFields(target.fields);
    const names = buildSearchVectorNames(tableId, provider, fields);
    const suffix = createHash('sha256').update(taskId).digest('hex').slice(0, 16);
    const canonical =
      state.generatedColumnName === names.generatedColumnName &&
      state.indexName === names.indexName &&
      state.residualIndexName === names.residualIndexName;
    const suffixed =
      state.generatedColumnName ===
        (names.generatedColumnName
          ? `${names.generatedColumnName.slice(0, 46)}_${suffix}`
          : undefined) &&
      state.indexName === `${names.indexName.slice(0, 46)}_${suffix}` &&
      state.residualIndexName ===
        (names.residualIndexName ? `${names.residualIndexName.slice(0, 46)}_${suffix}` : undefined);
    if (target.candidateKey !== names.candidateKey) return unsafe;
    if (!canonical && !suffixed) {
      const suffix = state.indexName.match(/_[a-f0-9]{12}$/)?.[0];
      if (!retiringConfigKey || taskId || !suffix) return unsafe;
      const residual = names.residualIndexName
        ? names.generatedColumnName
          ? `${MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX}${stableHash(state.indexName)}`
          : state.indexName
        : undefined;
      if (state.residualIndexName !== residual) return unsafe;
      const fromCanonical =
        state.indexName === names.indexName.slice(0, 50) + suffix &&
        state.generatedColumnName ===
          (names.generatedColumnName ? names.generatedColumnName.slice(0, 50) + suffix : undefined);
      if (!fromCanonical) {
        // Direct rebuilds append to the serving names. The same publication archives
        // the predecessor under its physical identity, including on repeated rebuilds.
        const predecessor = await sql`SELECT 1 FROM table_query_search_vector_config
          WHERE table_id = ${tableId}
            AND candidate_key = ${names.candidateKey} || ':retired:' || index_name || ':' || coalesce(generated_column_name, '')
            AND index_name <> ${state.indexName}
            AND left(index_name, 50) || ${suffix} = ${state.indexName}
            AND (left(generated_column_name, 50) || ${suffix}) IS NOT DISTINCT FROM ${state.generatedColumnName ?? null}::text
          LIMIT 1`.execute(this.metaDb);
        if (!predecessor.rows.length) return unsafe;
      }
    }
    const referenceState =
      artifact === 'document'
        ? { indexName: state.indexName, generatedColumnName: state.generatedColumnName }
        : artifact === 'residual'
          ? { indexName: state.residualIndexName ?? state.indexName }
          : state;
    const referenced = await this.generationIsReferenced(
      retiringConfigKey ? '' : taskId,
      referenceState,
      retiringConfigKey ? { tableId, scopeKey: retiringConfigKey } : undefined
    );
    const residual =
      artifact !== 'document' && state.residualIndexName
        ? await inspectResidualSearchIndex(
            this.dataDb,
            physical,
            state.residualIndexName,
            fields.filter((field) => field.storage === 'residual'),
            provider
          )
        : undefined;
    const residualArtifacts = {
      ...(residual?.present && residual.oid ? { residualIndex: { oid: residual.oid } } : {}),
    };
    const residualSafe =
      !residual?.present ||
      (residual.owned && Boolean(residual.oid) && (!residual.foreignDependents || referenced));
    if (!state.generatedColumnName || artifact === 'residual')
      return {
        safe: residualSafe,
        present: residual?.present === true,
        referenced,
        ...residualArtifacts,
      };
    const documentFields = fields.filter((field) => field.storage !== 'residual');
    const expression = buildSearchDocumentExpression(documentFields, true);
    const marker = buildSearchDocumentDefinitionMarker(expression, provider);
    const indexSql = `${quoteIdentifier(physical.schema)}.${quoteIdentifier(state.indexName)}`;
    const catalog = await sql<{
      column_attnum: number | null;
      index_oid: string | null;
      column_present: boolean;
      column_owned: boolean;
      index_present: boolean;
      index_owned: boolean;
      expression: string | null;
      foreign_dependents: boolean;
    }>`SELECT
      (SELECT attnum FROM pg_attribute WHERE attrelid = ${state.tableOid}::oid
        AND attname = ${state.generatedColumnName} AND NOT attisdropped) AS column_attnum,
      to_regclass(${indexSql})::oid::text AS index_oid,
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ${state.tableOid}::oid
        AND attname = ${state.generatedColumnName} AND NOT attisdropped) AS column_present,
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = ${state.tableOid}::oid
        AND attname = ${state.generatedColumnName} AND NOT attisdropped AND attgenerated = 's'
        AND atttypid = 'text'::regtype AND col_description(attrelid, attnum) = ${marker}) AS column_owned,
      to_regclass(${indexSql}) IS NOT NULL AS index_present,
      EXISTS (SELECT 1 FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_am am ON am.oid = idx.relam
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        JOIN pg_opclass op ON op.oid = i.indclass[0]
        JOIN pg_namespace op_schema ON op_schema.oid = op.opcnamespace
        JOIN pg_depend dep ON dep.classid = 'pg_opclass'::regclass AND dep.objid = op.oid
          AND dep.refclassid = 'pg_extension'::regclass
        JOIN pg_extension extension ON extension.oid = dep.refobjid
        WHERE idx.oid = to_regclass(${indexSql}) AND i.indrelid = ${state.tableOid}::oid
          AND i.indnkeyatts = 1 AND i.indnatts = 1
          AND a.attname = ${state.generatedColumnName} AND am.amname = 'gin'
          AND i.indpred IS NULL AND i.indexprs IS NULL
          AND op.opcname = ${provider.operatorClass}
          AND extension.extname = ${provider.provider}
          AND op_schema.nspname = ${provider.operatorClassSchema ?? 'public'}) AS index_owned,
      (SELECT pg_get_expr(ad.adbin, ad.adrelid) FROM pg_attrdef ad
        JOIN pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
        WHERE a.attrelid = ${state.tableOid}::oid AND a.attname = ${state.generatedColumnName}
          AND NOT a.attisdropped) AS expression,
      EXISTS (SELECT 1 FROM pg_depend d JOIN pg_attribute a
        ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
        WHERE d.refclassid = 'pg_class'::regclass AND a.attrelid = ${state.tableOid}::oid
          AND a.attname = ${state.generatedColumnName} AND NOT a.attisdropped
          AND NOT (d.classid = 'pg_attrdef'::regclass AND d.objid IN (
            SELECT oid FROM pg_attrdef WHERE adrelid = a.attrelid AND adnum = a.attnum))
          AND NOT (d.classid = 'pg_class'::regclass AND COALESCE(d.objid = to_regclass(${indexSql}), false))) OR
      EXISTS (SELECT 1 FROM pg_depend d WHERE d.refclassid = 'pg_class'::regclass
        AND d.refobjid = to_regclass(${indexSql})) AS foreign_dependents
    `.execute(this.dataDb);
    const objects = catalog.rows[0];
    const present = objects.column_present || objects.index_present || residual?.present === true;
    const artifacts = {
      present,
      referenced,
      ...residualArtifacts,
      ...(objects.column_present && objects.column_attnum != null
        ? { column: { tableOid: state.tableOid, attnum: objects.column_attnum } }
        : {}),
      ...(objects.index_present && objects.index_oid ? { index: { oid: objects.index_oid } } : {}),
    };
    if (
      !residualSafe ||
      (objects.column_present && !objects.column_owned) ||
      (objects.index_present && !objects.index_owned) ||
      (objects.foreign_dependents && !referenced)
    )
      return { safe: false, ...artifacts };
    if (
      objects.column_present &&
      !(await this.matchesGenerationExpression(
        state.tableOid,
        documentFields,
        expression,
        objects.expression
      ))
    )
      return { safe: false, ...artifacts };
    return { safe: true, ...artifacts };
  }

  private async matchesGenerationExpression(
    tableOid: string,
    fields: readonly SearchAccessPathExecutionField[],
    expression: string,
    actual: string | null
  ): Promise<boolean> {
    const columns = await sql<{ name: string; type: string; collation: string | null }>`
      SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        CASE WHEN a.attcollation <> 0 THEN quote_ident(n.nspname) || '.' || quote_ident(c.collname) END AS collation
      FROM pg_attribute a LEFT JOIN pg_collation c ON c.oid = a.attcollation
      LEFT JOIN pg_namespace n ON n.oid = c.collnamespace
      WHERE a.attrelid = ${tableOid}::oid AND a.attname = ANY(${fields.map((f) => f.fieldDbName)}::text[])
        AND NOT a.attisdropped
    `.execute(this.dataDb);
    if (columns.rows.length !== new Set(fields.map((f) => f.fieldDbName)).size) return false;
    const name = `tqops_definition_${randomUUID().replaceAll('-', '')}`;
    const quoted = quoteIdentifier(name);
    // Let PostgreSQL deparse both expressions. Text normalization cannot prove casts or functions.
    await sql
      .raw(
        `CREATE TEMP TABLE ${quoted} (${columns.rows
          .map(
            (c) =>
              `${quoteIdentifier(c.name)} ${c.type}${c.collation ? ` COLLATE ${c.collation}` : ''}`
          )
          .join(
            ', '
          )}, ${quoteIdentifier(`${name}_expected`.slice(0, 63))} text GENERATED ALWAYS AS (${expression}) STORED)`
      )
      .execute(this.dataDb);
    try {
      const expected = await sql<{
        expression: string;
      }>`SELECT pg_get_expr(adbin, adrelid) AS expression
        FROM pg_attrdef WHERE adrelid = to_regclass(${`pg_temp.${quoted}`})`.execute(this.dataDb);
      return expected.rows[0]?.expression === actual;
    } finally {
      await sql.raw(`DROP TABLE pg_temp.${quoted}`).execute(this.dataDb);
    }
  }

  private async executeUnlocked(
    input: ExecuteTableSearchVectorInput
  ): Promise<ExecuteTableSearchVectorResult> {
    const tableMeta = await this.requireTableMeta(input.tableId);
    const physical = splitPhysicalName(tableMeta.db_table_name, tableMeta.base_id);
    const currentConfig = await this.currentConfig(input.tableId);
    if (input.maintenance) {
      if (
        !currentConfig ||
        currentConfig.candidate_key !== input.maintenance.configKey ||
        currentConfig.search_scope !== input.maintenance.searchScope
      )
        throw new SearchGenerationTargetChangedError('Search maintenance configuration changed');
      if (
        input.maintenance.tableVersion !== undefined &&
        tableMeta.version !== input.maintenance.tableVersion
      )
        throw new SearchGenerationTargetChangedError(
          'Search maintenance schema changed before execution'
        );
      const configured = new Set(parseStringArray(currentConfig.field_ids) ?? []);
      const expanding = input.payload.fields.some((field) => !configured.has(field.fieldId));
      if (expanding && currentConfig.search_scope !== 'all_fields')
        throw new SearchGenerationTargetChangedError(
          'Selected search coverage cannot expand automatically'
        );
    }
    let columnName = input.payload.generatedColumnName;
    let indexName = input.payload.indexName;
    // Only ADD/DROP objects this advisor owns, so a hand-built payload can never
    // target a real user column (`rebuild` would otherwise DROP it) or index.
    assertManagedSearchVectorNames(columnName, indexName);

    const fields = requireExecutionFields(input.payload.fields);
    const generatedColumns = await readPhysicallyGeneratedColumnNames(this.dataDb, physical);
    if (
      fields.some(
        (field) => generatedColumns.has(field.fieldDbName) && field.storage !== 'residual'
      )
    )
      throw new SearchGenerationTargetChangedError(
        'Search projection storage changed; analyze and approve again'
      );
    const languageConfig = normalizeLanguageConfig(input.payload.languageConfig);
    const capabilities = await readSubstringSearchCapabilities(this.dataDb);
    const providerCapability = requireUsableExecutionProvider(capabilities, input.payload.provider);
    assertExecutionOperatorClass(input.payload.operatorClass, providerCapability);
    const generation = await this.prepareGeneration(
      input,
      tableMeta,
      physical,
      currentConfig,
      providerCapability
    );
    const validationFields = fields.map((field) => ({
      fieldId: field.fieldId,
      fieldDbName: field.fieldDbName,
      fieldType: field.fieldType ?? 'unknown',
      storage: field.storage,
      included: true,
      ...(field.textProjection ? { textProjection: field.textProjection } : {}),
    }));

    const expression = buildSearchDocumentExpression(
      fields.filter((field) => field.storage !== 'residual'),
      true
    );
    const tableSql = makePhysicalTableSql(physical.schema, physical.tableName);

    this.assertDefinitionChangeAllowed(currentConfig, input);
    ({ columnName, indexName } = generation
      ? { columnName: generation.generatedColumnName, indexName: generation.indexName }
      : this.resolveManagedObjectNames(currentConfig, input));
    const residualIndexName =
      generation?.residualIndexName ??
      (fields.some((field) => field.storage === 'residual')
        ? columnName
          ? `${MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX}${stableHash(indexName)}`
          : indexName
        : undefined);
    const inventoryBefore = await inspectSearchVectorInventory(
      this.dataDb,
      physical,
      { generatedColumnName: columnName, indexName, residualIndexName },
      validationFields,
      providerCapability
    );
    if (!generation) assertInventoryCanBeApplied(inventoryBefore, input.payload.rebuild);
    const alreadyReady =
      currentConfig?.candidate_key === input.payload.candidateKey &&
      inventoryBefore.state === 'ready' &&
      !input.payload.rebuild;
    const publishedGeneration =
      generation &&
      currentConfig?.candidate_key === input.payload.candidateKey &&
      (currentConfig.generated_column_name ?? undefined) === columnName &&
      currentConfig.index_name === indexName &&
      inventoryBefore.state === 'ready' &&
      (await this.isServingGeneration(input.tableId, columnName, indexName));
    if (generation && !publishedGeneration && tableMeta.version !== generation.expectedVersion)
      throw new SearchGenerationTargetChangedError(
        'Table changed during interrupted search build; analyze and approve again'
      );
    const beforePhase = () => this.assertMaintenancePhaseAllowed(input, physical, generation);
    if (!publishedGeneration) await beforePhase();
    const rowEstimate = await readRowEstimate(this.dataDb, physical);
    const executionInput: ExecuteTableSearchVectorInput & {
      readonly noSearchableTextValidation?: boolean;
    } = publishedGeneration
      ? input
      : await withUnattendedProbe(this.dataDb, physical, fields, providerCapability, input);
    const validation = publishedGeneration
      ? undefined
      : resolveExecutionValidation(executionInput, providerCapability);
    const validationMode = validation?.validationMode ?? input.payload.validationMode ?? 'plan';
    const searchProbe = validation?.searchProbe;
    if (!publishedGeneration) await beforePhase();
    const realDdlBeforePlan =
      !publishedGeneration && validationMode === 'real_ddl'
        ? await readRealDdlSearchVectorBeforePlan(this.dataDb, {
            physical,
            fields: validationFields,
            searchProbe,
          })
        : undefined;

    if (columnName && !publishedGeneration && !inventoryBefore.existingGeneratedColumn) {
      try {
        this.assertTableRewriteAllowed(rowEstimate, alreadyReady, input);
      } catch (error) {
        if (input.maintenance)
          throw new SearchMaintenanceDeferred(
            error instanceof Error ? error.message : 'Search maintenance requires rewrite approval'
          );
        throw error;
      }
    }

    // A definition with independent physical objects can be built alongside the
    // active path. Keep that path ready until validation and the metadata switch
    // succeed; failed candidates must never remove the previous working index.
    const preserveCurrentObjects = Boolean(
      currentConfig &&
      (currentConfig.generated_column_name ?? undefined) !== columnName &&
      currentConfig.index_name !== indexName
    );

    const changedManagedObjects = input.payload.rebuild || !alreadyReady;
    try {
      const { inventory, planEvidence } = publishedGeneration
        ? { inventory: inventoryBefore, planEvidence: generation.planEvidence }
        : await this.createAndValidateManagedObjects({
            physical,
            tableSql,
            currentConfig: preserveCurrentObjects ? undefined : currentConfig,
            columnName,
            indexName,
            residualIndexName,
            expression,
            rebuild: input.payload.rebuild ?? false,
            alreadyReady,
            validationMode,
            requirePlanImprovement:
              !executionInput.noSearchableTextValidation &&
              (input.payload.requirePlanImprovement ?? true),
            providerCapability,
            realDdlBeforePlan,
            searchProbe,
            noSearchableTextValidation: executionInput.noSearchableTextValidation === true,
            validationFields,
            recovery: generation ? { input, generation, inventoryBefore } : undefined,
            beforePhase,
          });

      if (!publishedGeneration) {
        await beforePhase();
        await this.upsertConfig({
          tableId: input.tableId,
          baseId: tableMeta.base_id,
          spaceId: tableMeta.space_id,
          candidateKey: input.payload.candidateKey,
          semantics: 'substring',
          accessPath: 'generated_text',
          provider: providerCapability.provider,
          operatorClass: providerCapability.operatorClass,
          languageConfig,
          generatedColumnName: columnName,
          indexName,
          residualIndexName,
          fields: fields.map(({ fieldId, fieldDbName, textProjection, storage }) => ({
            storage,
            fieldId,
            fieldDbName,
            textProjection: textProjection ?? { kind: 'plain' },
          })),
          dbTableName: tableMeta.db_table_name,
          expectedVersion: tableMeta.version,
          searchScope: input.payload.searchScope ?? 'all_fields',
          inventory,
          execution: input.execution,
          maintenance: input.maintenance,
        });
      }
      if (publishedGeneration) {
        await this.checkpoint(input);
        const restored = await sql<{ id: string }>`UPDATE table_query_search_vector_config
          SET status = 'ready', last_inspection = ${JSON.stringify(inventory)}::jsonb, last_modified_time = now()
          WHERE table_id = ${input.tableId} AND candidate_key = ${input.payload.candidateKey}
            AND index_name = ${indexName}
            AND search_scope = ${input.payload.searchScope ?? 'all_fields'}
            AND generated_column_name IS NOT DISTINCT FROM ${columnName ?? null}
            AND status IN ('ready', 'rebuild_pending')
            AND EXISTS (SELECT 1 FROM table_meta WHERE id = ${input.tableId}
              AND version = ${tableMeta.version} AND deleted_time IS NULL)
            AND (${!input.execution} OR EXISTS (SELECT 1 FROM table_query_remediation_task
              WHERE id = ${input.execution?.taskId ?? ''} AND status = 'running'
                AND locked_by = ${input.execution?.workerId ?? ''}
                AND locked_at = ${input.execution?.lockedAt ?? null}))
          RETURNING id`.execute(this.metaDb);
        if (!restored.rows.length)
          throw new SearchGenerationTargetChangedError('Search maintenance configuration changed');
      }
      if (generation)
        await this.checkpoint(input, { ...generation, planEvidence, phase: 'published' });

      return {
        action: input.payload.rebuild ? 'rebuilt' : alreadyReady ? 'verified' : 'created',
        createdOrVerified: true,
        candidateKey: input.payload.candidateKey,
        generatedColumnName: columnName,
        indexName,
        semantics: 'substring',
        provider: providerCapability.provider,
        operatorClass: providerCapability.operatorClass,
        languageConfig,
        fieldIds: fields.map((field) => field.fieldId),
        fieldDbNames: fields.map((field) => field.fieldDbName),
        estimatedRows: rowEstimate.rows,
        inventory,
        ...(planEvidence ? { planEvidence } : {}),
      };
    } catch (error) {
      if (generation) throw error;
      if (residualIndexName) {
        const residual = await inspectResidualSearchIndex(
          this.dataDb,
          physical,
          residualIndexName,
          validationFields.filter((field) => field.storage === 'residual'),
          providerCapability
        );
        if (residual.present && !residual.owned) throw error;
      }
      return this.rethrowAfterManagedObjectCleanup(
        {
          changedManagedObjects,
          physical,
          tableSql,
          columnName,
          indexName,
          residualIndexName,
        },
        error
      );
    }
  }

  private async assertMaintenancePhaseAllowed(
    input: ExecuteTableSearchVectorInput,
    physical: PhysicalTable,
    generation: SearchGenerationExecutionState | undefined
  ): Promise<void> {
    if (!input.maintenance) return;
    await this.checkpoint(input);
    const current = await this.currentConfig(input.tableId);
    const table = await this.requireTableMeta(input.tableId);
    const expectedVersion = generation?.expectedVersion ?? input.maintenance.tableVersion;
    if (
      current?.candidate_key !== input.maintenance.configKey ||
      current?.search_scope !== input.maintenance.searchScope ||
      (expectedVersion !== undefined && table.version !== expectedVersion)
    )
      throw new SearchGenerationTargetChangedError(
        'Search maintenance configuration or schema changed'
      );
    if (!input.maintenance.expansion) return;
    const options = input.maintenance.options;
    if (!isSearchMaintenanceWindow(options.windowUtc, new Date()))
      throw new SearchMaintenanceDeferred(
        'Search coverage is waiting for its UTC maintenance window'
      );
    const frozen = generation?.maintenanceAuthorization;
    const allowLarge =
      options.allowUnknownOrLargeRewrite === true && frozen?.allowUnknownOrLargeRewrite === true;
    const cap = Math.min(options.knownSmallRowCap ?? 5000, frozen?.knownSmallRowCap ?? 5000);
    const size = await readRowEstimate(this.dataDb, physical);
    if (!allowLarge && (!size.known || size.rows > cap))
      throw new SearchMaintenanceDeferred('Search coverage is waiting for table size approval');
  }

  private resolveManagedObjectNames(
    currentConfig: SearchVectorConfigRow | undefined,
    input: ExecuteTableSearchVectorInput
  ): { columnName?: string; indexName: string } {
    let columnName = input.payload.generatedColumnName;
    let indexName = input.payload.indexName;
    if (
      input.payload.rebuild &&
      currentConfig &&
      (currentConfig.generated_column_name === columnName || currentConfig.index_name === indexName)
    ) {
      // Even a same-definition rebuild needs shadow objects: validation failure
      // must not destroy the serving document. Switch the config only after validation.
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
      columnName = columnName ? `${columnName.slice(0, 50)}_${suffix}` : undefined;
      indexName = `${indexName.slice(0, 50)}_${suffix}`;
    }
    return { columnName, indexName };
  }

  private async requireTableMeta(tableId: string): Promise<TableMetaRow> {
    const tableMeta = await this.findTableMeta(tableId);
    if (!tableMeta) {
      throw new SearchGenerationTargetChangedError(
        'Table meta not found for search vector remediation task'
      );
    }
    return tableMeta;
  }

  private assertDefinitionChangeAllowed(
    currentConfig: SearchVectorConfigRow | undefined,
    input: ExecuteTableSearchVectorInput
  ): void {
    if (
      currentConfig &&
      currentConfig.candidate_key !== input.payload.candidateKey &&
      !input.payload.rebuild
    ) {
      throw new SearchGenerationTargetChangedError(
        'Search vector definition changed; rerun with mode=rebuild'
      );
    }
  }

  private assertTableRewriteAllowed(
    rowEstimate: RowEstimate,
    alreadyReady: boolean,
    input: ExecuteTableSearchVectorInput
  ): void {
    const requiresPermission =
      !alreadyReady &&
      (!rowEstimate.known || rowEstimate.rows >= LARGE_TABLE_REWRITE_ESTIMATED_ROWS);
    if (!requiresPermission || input.payload.allowLargeTableRewrite) return;

    throw new Error(
      rowEstimate.known
        ? `Search vector generated column may rewrite a large table (${rowEstimate.rows} estimated rows); rerun with allowLargeTableRewrite=true`
        : 'Search vector generated column requires a full table rewrite but the table size is unknown (never analyzed); run ANALYZE first or rerun with allowLargeTableRewrite=true'
    );
  }

  private async createAndValidateManagedObjects(input: {
    readonly physical: PhysicalTable;
    readonly tableSql: string;
    readonly currentConfig: SearchVectorConfigRow | undefined;
    readonly columnName?: string;
    readonly indexName: string;
    readonly expression: string;
    readonly residualIndexName?: string;
    readonly rebuild: boolean;
    readonly alreadyReady: boolean;
    readonly validationMode: 'plan' | 'real_ddl';
    readonly requirePlanImprovement: boolean;
    readonly providerCapability: TableQuerySubstringSearchProviderCapability;
    readonly realDdlBeforePlan: ExplainPlan | undefined;
    readonly searchProbe: string | undefined;
    readonly noSearchableTextValidation: boolean;
    readonly validationFields: readonly IncludedSearchVectorField[];
    readonly beforePhase: () => Promise<void>;
    readonly recovery?: {
      readonly input: ExecuteTableSearchVectorInput;
      readonly generation: SearchGenerationExecutionState;
      readonly inventoryBefore: TableQuerySearchVectorInventory;
    };
  }): Promise<{
    readonly inventory: TableQuerySearchVectorInventory;
    readonly planEvidence: TableQuerySearchVectorPlanEvidence | undefined;
  }> {
    if (input.recovery) {
      const { input: taskInput, generation, inventoryBefore } = input.recovery;
      await this.checkpoint(taskInput, generation);
      if (
        inventoryBefore.existingGeneratedColumn &&
        inventoryBefore.staleReasons.some(
          (reason) => !reason.startsWith('residual:') && reason !== 'invalid_index'
        )
      )
        throw new SearchGenerationTargetChangedError(
          `Interrupted search column definition is stale: ${inventoryBefore.staleReasons.join(', ')}`
        );
    }
    await input.beforePhase();
    await ensureSearchDocumentFunctions(
      this.dataDb,
      input.validationFields.map((field) => field.textProjection)
    );
    if (input.columnName) {
      await this.createManagedObjects(
        input.tableSql,
        input.columnName,
        input.indexName,
        input.expression,
        input.providerCapability,
        input.physical.schema,
        input.recovery
          ? async (phase) => {
              await this.checkpoint(input.recovery!.input, {
                ...input.recovery!.generation,
                phase,
              });
            }
          : undefined,
        input.beforePhase
      );
    }
    if (input.residualIndexName) {
      await input.beforePhase();
      await createResidualSearchIndex(
        this.dataDb,
        input.physical,
        input.residualIndexName,
        input.validationFields.filter((field) => field.storage === 'residual'),
        input.providerCapability,
        input.beforePhase
      );
    }
    if (input.recovery)
      await this.checkpoint(input.recovery.input, {
        ...input.recovery.generation,
        phase: 'index_ready',
      });

    const inventory = await inspectSearchVectorInventory(
      this.dataDb,
      input.physical,
      {
        generatedColumnName: input.columnName,
        indexName: input.indexName,
        residualIndexName: input.residualIndexName,
      },
      input.validationFields,
      input.providerCapability
    );
    this.assertReadyInventory(inventory);

    await input.beforePhase();
    const planEvidence =
      input.validationMode === 'real_ddl'
        ? await validateRealDdlSearchVectorPlan(this.dataDb, {
            physical: input.physical,
            providerCapability: input.providerCapability,
            beforePlan: input.realDdlBeforePlan,
            searchProbe: input.searchProbe,
            noSearchableTextValidation: input.noSearchableTextValidation,
            fields: input.validationFields,
            generatedColumnName: input.columnName,
            indexName: input.indexName,
            residualIndexName: input.residualIndexName,
          })
        : undefined;
    if (input.validationMode === 'real_ddl') {
      assertRealDdlPlanEvidenceReady(planEvidence, input.indexName, input.requirePlanImprovement);
    }
    if (input.recovery)
      await this.checkpoint(input.recovery.input, {
        ...input.recovery.generation,
        planEvidence,
        phase: 'validated',
      });
    return { inventory, planEvidence };
  }

  private async rethrowAfterManagedObjectCleanup(
    input: {
      readonly residualIndexName?: string;
      readonly changedManagedObjects: boolean;
      readonly physical: PhysicalTable;
      readonly tableSql: string;
      readonly columnName?: string;
      readonly indexName: string;
    },
    error: unknown
  ): Promise<never> {
    if (!input.changedManagedObjects) throw error;
    try {
      if (input.residualIndexName && input.residualIndexName !== input.indexName)
        await this.dropManagedIndex(input.physical.schema, input.residualIndexName);
      await this.dropManagedObjects(
        input.physical,
        input.tableSql,
        undefined,
        input.columnName,
        input.indexName
      );
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Search vector validation failed and managed-object cleanup also failed'
      );
    }
    throw error;
  }
  private async dropManagedObjects(
    physical: PhysicalTable,
    tableSql: string,
    currentConfig: SearchVectorConfigRow | undefined,
    columnName: string | undefined,
    indexName: string
  ): Promise<void> {
    await this.clearServingObjects(
      physical,
      [indexName, ...(currentConfig ? [currentConfig.index_name] : [])],
      [columnName, ...(currentConfig ? [currentConfig.generated_column_name] : [])]
    );
    if (currentConfig) {
      assertManagedSearchVectorNames(currentConfig.generated_column_name, currentConfig.index_name);
      await this.dropManagedIndex(physical.schema, currentConfig.index_name);
      await this.dropManagedColumn(tableSql, currentConfig.generated_column_name);
    }
    await this.dropManagedIndex(physical.schema, indexName);
    await this.dropManagedColumn(tableSql, columnName);
  }

  private async dropManagedIndex(schema: string, indexName: string): Promise<void> {
    await sql
      .raw(`DROP INDEX IF EXISTS ${quoteIdentifier(schema)}.${quoteIdentifier(indexName)}`)
      .execute(this.dataDb);
  }

  private async dropManagedColumn(
    tableSql: string,
    columnName: string | null | undefined
  ): Promise<void> {
    if (!columnName) return;
    await sql
      .raw(`ALTER TABLE ${tableSql} DROP COLUMN IF EXISTS ${quoteIdentifier(columnName)}`)
      .execute(this.dataDb);
  }

  private async clearServingObjects(
    physical: PhysicalTable,
    indexNames: readonly string[],
    columnNames: readonly (string | null | undefined)[]
  ): Promise<void> {
    if (!indexNames.length && !columnNames.length) return;
    await sql`
      UPDATE table_meta
      SET search_index = NULL, version = version + 1, last_modified_time = now()
      WHERE (db_table_name = ${`${physical.schema}.${physical.tableName}`}
          OR (db_table_name = ${physical.tableName} AND base_id = ${physical.schema}))
        AND (search_index->>'indexName' = ANY(${indexNames}::text[])
          OR search_index->>'generatedColumnName' = ANY(${columnNames}::text[])
          OR search_index->'document'->>'indexName' = ANY(${indexNames}::text[])
          OR search_index->'residual'->>'indexName' = ANY(${indexNames}::text[])
          OR search_index->'document'->>'generatedColumnName' = ANY(${columnNames}::text[]))
    `.execute(this.metaDb);
  }

  private async createManagedObjects(
    tableSql: string,
    columnName: string,
    indexName: string,
    expression: string,
    providerCapability: TableQuerySubstringSearchProviderCapability,
    indexSchema: string,
    checkpoint?: (phase: 'column_ready' | 'index_ready') => Promise<void>,
    beforePhase?: () => Promise<void>
  ): Promise<void> {
    // pg_bigm has cluster-level deployment requirements. The adapter only uses
    // capabilities that are already installed and never attempts CREATE EXTENSION.
    if (!providerCapability.usable) {
      throw new Error(`Substring search provider ${providerCapability.provider} is not usable`);
    }
    const column = await sql<{ present: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${tableSql})
        AND attname = ${columnName} AND NOT attisdropped) AS present
    `.execute(this.dataDb);
    if (!column.rows[0]?.present) {
      await beforePhase?.();
      await this.dataDb.transaction().execute(async (trx) => {
        await sql
          .raw(
            `ALTER TABLE ${tableSql} ADD COLUMN ${quoteIdentifier(columnName)} text GENERATED ALWAYS AS (${expression}) STORED`
          )
          .execute(trx);
        await sql
          .raw(
            `COMMENT ON COLUMN ${tableSql}.${quoteIdentifier(columnName)} IS ${quoteLiteral(buildSearchDocumentDefinitionMarker(expression, providerCapability))}`
          )
          .execute(trx);
      });
    }
    await checkpoint?.('column_ready');
    const existing = await sql<{ valid: boolean | null; owned: boolean | null }>`
      SELECT i.indisvalid AND i.indisready AS valid,
        i.indrelid = to_regclass(${tableSql}) AND i.indnatts = 1
          AND a.attname = ${columnName} AND am.amname = 'gin'
          AND i.indpred IS NULL AND i.indexprs IS NULL
          AND op.opcname = ${providerCapability.operatorClass}
          AND (${providerCapability.operatorClassSchema ?? null}::text IS NULL OR
            op_schema.nspname = ${providerCapability.operatorClassSchema ?? null}) AS owned
      FROM pg_class c
      LEFT JOIN pg_index i ON i.indexrelid = c.oid
      LEFT JOIN pg_am am ON am.oid = c.relam
      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      LEFT JOIN pg_opclass op ON op.oid = i.indclass[0]
      LEFT JOIN pg_namespace op_schema ON op_schema.oid = op.opcnamespace
      WHERE c.oid = to_regclass(${`${quoteIdentifier(indexSchema)}.${quoteIdentifier(indexName)}`})
    `.execute(this.dataDb);
    if (existing.rows[0] && existing.rows[0].owned !== true)
      throw new SearchGenerationTargetChangedError(
        'Search index name belongs to an incompatible physical object'
      );
    if (checkpoint && existing.rows[0]?.valid === false) {
      await beforePhase?.();
      await sql
        .raw(
          `DROP INDEX CONCURRENTLY ${quoteIdentifier(indexSchema)}.${quoteIdentifier(indexName)}`
        )
        .execute(this.dataDb);
    }
    const operatorClass = qualifyOperatorClass(providerCapability);
    if (!existing.rows[0]?.valid) {
      await beforePhase?.();
      await sql
        .raw(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${tableSql} USING GIN (${quoteIdentifier(
            columnName
          )} ${operatorClass})`
        )
        .execute(this.dataDb);
    }
    await checkpoint?.('index_ready');
  }

  private assertReadyInventory(inventory: TableQuerySearchVectorInventory): void {
    if (inventory.state !== 'ready') {
      throw new Error(
        `Search vector remediation did not produce a ready inventory state (${inventory.state}; staleReasons=${inventory.staleReasons.join(',') || 'none'}); rerun with rebuild=true if the existing generated column or index is stale`
      );
    }
  }

  private async findTableMeta(tableId: string): Promise<TableMetaRow | undefined> {
    const result = await sql<TableMetaRow>`
      SELECT tm.base_id, b.space_id, tm.db_table_name, tm.version
      FROM table_meta tm
      LEFT JOIN base b ON b.id = tm.base_id
      WHERE tm.id = ${tableId} AND tm.deleted_time IS NULL
      LIMIT 1
    `.execute(this.metaDb);
    return result.rows[0];
  }

  async currentConfig(tableId: string): Promise<SearchVectorConfigRow | undefined> {
    const result = await sql<SearchVectorConfigRow>`
      SELECT candidate_key, semantics, access_path, provider, operator_class,
             generated_column_name, index_name, language_config, field_ids, search_scope, serving_snapshot
      FROM table_query_search_vector_config
      WHERE table_id = ${tableId}
        AND status IN ('ready', 'stale', 'rebuild_pending')
      ORDER BY (status = 'ready') DESC, last_modified_time DESC NULLS LAST, created_time DESC
      LIMIT 1
    `.execute(this.metaDb);
    return result.rows[0];
  }

  private async allManagedConfigs(tableId: string): Promise<SearchVectorConfigRow[]> {
    const result = await sql<SearchVectorConfigRow>`
      SELECT candidate_key, semantics, access_path, provider, operator_class,
             generated_column_name, index_name, language_config, field_ids, search_scope, serving_snapshot
      FROM table_query_search_vector_config
      WHERE table_id = ${tableId}
      ORDER BY (status = 'ready') DESC, last_modified_time DESC NULLS LAST, created_time DESC
    `.execute(this.metaDb);
    return result.rows;
  }

  private async claimedReclaimConfig(
    tableId: string,
    expectedDefinitionKey: string
  ): Promise<SearchVectorConfigRow | undefined> {
    const result = await sql<SearchVectorConfigRow>`
      SELECT candidate_key, semantics, access_path, provider, operator_class,
             generated_column_name, index_name, language_config, field_ids, search_scope, serving_snapshot
      FROM table_query_search_vector_config
      WHERE table_id = ${tableId}
        AND candidate_key = ${expectedDefinitionKey}
        AND status = 'disabled'
        AND reclaim_drop_after <= now()
        AND reclaim_drop_queued_at IS NOT NULL
      LIMIT 1
    `.execute(this.metaDb);
    return result.rows[0];
  }

  private async upsertConfig(input: {
    readonly tableId: string;
    readonly baseId: string;
    readonly spaceId: string | null;
    readonly candidateKey: string;
    readonly semantics: 'substring';
    readonly accessPath: 'generated_text';
    readonly provider: TableQuerySubstringSearchProvider;
    readonly operatorClass: TableQuerySubstringSearchOperatorClass;
    readonly languageConfig: string;
    readonly generatedColumnName?: string;
    readonly indexName: string;
    readonly residualIndexName?: string;
    readonly fields: readonly (ITableSearchField & {
      readonly storage?: 'document' | 'residual';
    })[];
    readonly dbTableName: string;
    readonly expectedVersion: number;
    readonly searchScope: 'all_fields' | 'selected_fields';
    readonly inventory: TableQuerySearchVectorInventory;
    readonly execution?: ReconcileTableSearchVectorInput['execution'];
    readonly maintenance?: ExecuteTableSearchVectorInput['maintenance'];
  }): Promise<void> {
    const id = `tqsv_${stableHash(`${input.tableId}:${input.candidateKey}`).slice(0, 20)}`;
    const documentFields = input.fields.filter((field) => field.storage !== 'residual');
    const residualFields = input.fields.filter((field) => field.storage === 'residual');
    const snapshot: ITableSearchIndex = {
      version: 2,
      dbTableName: input.dbTableName,
      searchScope: input.searchScope,
      definitionKey: input.candidateKey,
      fieldIds: input.fields.map((field) => field.fieldId),
      ...(input.generatedColumnName && documentFields.length
        ? {
            document: {
              generatedColumnName: input.generatedColumnName,
              indexName: input.indexName,
              provider: input.provider,
              ready: true,
              fields: documentFields,
            },
          }
        : {}),
      ...(input.residualIndexName && residualFields.length
        ? {
            residual: {
              indexName: input.residualIndexName,
              provider: input.provider,
              ready: true,
              fields: residualFields,
              expression: buildIndexedSearchExpression(residualFields),
            },
          }
        : {}),
    };
    const retiredAt = new Date();
    const dropAfter = new Date(
      retiredAt.getTime() + defaultTableQueryDecisionPolicyConfig.reclaimDisableGraceMs
    );
    const canRetire = input.maintenance?.options.allowReclaim === true;
    const previousSnapshot = canRetire
      ? decodeTableSearchIndex(
          (
            await sql<{ search_index: unknown }>`SELECT search_index
          FROM table_meta WHERE id = ${input.tableId}`.execute(this.metaDb)
          ).rows[0]?.search_index
        )
      : undefined;
    const retirementTasks = canRetire
      ? (await this.allManagedConfigs(input.tableId))
          .filter((config) => {
            const old =
              decodeTableSearchIndex(config.serving_snapshot) ??
              (previousSnapshot?.definitionKey === config.candidate_key
                ? previousSnapshot
                : undefined);
            return (
              old &&
              (config.index_name !== input.indexName ||
                (config.generated_column_name ?? undefined) !== input.generatedColumnName ||
                old.residual?.indexName !== input.residualIndexName)
            );
          })
          .map((config) => {
            const scopeKey =
              config.candidate_key === input.candidateKey
                ? `${config.candidate_key}:retired:${config.index_name}:${config.generated_column_name ?? ''}`
                : config.candidate_key;
            return {
              scope_key: scopeKey,
              id: reclaimDropTaskId(input.tableId, scopeKey, dropAfter),
            };
          })
      : [];
    // One statement makes publishing the candidate and retiring previous
    // configurations atomic, including when metadata and data use different DBs.
    const published = await sql<{ id: string }>`
      WITH previous AS (
        SELECT search_index FROM table_meta WHERE id = ${input.tableId}
      ), published AS (
        UPDATE table_meta
        SET search_index = ${JSON.stringify(snapshot)}::jsonb,
            version = version + 1, last_modified_time = now()
        WHERE id = ${input.tableId} AND version = ${input.expectedVersion}
          AND db_table_name = ${input.dbTableName} AND deleted_time IS NULL
          AND (${!input.maintenance} OR EXISTS (
            SELECT 1 FROM table_query_search_vector_config
            WHERE table_id = ${input.tableId} AND candidate_key = ${input.maintenance?.configKey ?? ''}
              AND search_scope = ${input.maintenance?.searchScope ?? ''}
              AND status IN ('ready', 'stale', 'rebuild_pending')
          ))
          AND (${!input.execution} OR EXISTS (
            SELECT 1 FROM table_query_remediation_task
            WHERE id = ${input.execution?.taskId ?? ''} AND status = 'running'
              AND locked_by = ${input.execution?.workerId ?? ''}
              AND locked_at = ${input.execution?.lockedAt ?? null}
          ))
        RETURNING id
      ), retained_generation AS (
        -- A request may still hold the previous serving snapshot. Keep its
        -- objects and record their physical generation for explicit cleanup.
        INSERT INTO table_query_search_vector_config (
          id, space_id, base_id, table_id, candidate_key, semantics, access_path,
          provider, operator_class, language_config, generated_column_name,
          index_name, field_ids, field_db_names, search_scope, status, serving_snapshot,
          last_inspection, last_modified_time, reclaim_disabled_at, reclaim_drop_after, reclaim_drop_queued_at
        )
        SELECT 'tqsv_' || substr(md5(id || ':' || index_name || ':' || coalesce(generated_column_name, '')), 1, 20),
          space_id, base_id, table_id,
          candidate_key || ':retired:' || index_name || ':' || coalesce(generated_column_name, ''),
          semantics, access_path, provider, operator_class, language_config,
          generated_column_name, index_name, field_ids, field_db_names, search_scope,
          CASE WHEN ${Boolean(input.maintenance)} AND candidate_key || ':retired:' || index_name || ':' || coalesce(generated_column_name, '') = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN 'disabled' ELSE 'stale' END,
          coalesce(serving_snapshot, (SELECT search_index FROM previous WHERE search_index->>'definitionKey' = candidate_key)),
          last_inspection, ${retiredAt},
          CASE WHEN candidate_key || ':retired:' || index_name || ':' || coalesce(generated_column_name, '') = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${retiredAt}::timestamptz END,
          CASE WHEN candidate_key || ':retired:' || index_name || ':' || coalesce(generated_column_name, '') = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${dropAfter}::timestamptz END,
          CASE WHEN candidate_key || ':retired:' || index_name || ':' || coalesce(generated_column_name, '') = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${retiredAt}::timestamptz END
        FROM table_query_search_vector_config
        WHERE table_id = ${input.tableId} AND candidate_key = ${input.candidateKey}
          AND (generated_column_name IS DISTINCT FROM ${input.generatedColumnName ?? null} OR index_name <> ${input.indexName})
          AND EXISTS (SELECT 1 FROM published)
        ON CONFLICT (table_id, candidate_key) DO NOTHING
        RETURNING candidate_key, status
      ), retired AS (
        UPDATE table_query_search_vector_config
        SET status = CASE WHEN candidate_key = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN 'disabled' ELSE 'stale' END,
            reclaim_disabled_at = CASE WHEN candidate_key = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${retiredAt}::timestamptz ELSE reclaim_disabled_at END,
            reclaim_drop_after = CASE WHEN candidate_key = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${dropAfter}::timestamptz ELSE reclaim_drop_after END,
            reclaim_drop_queued_at = CASE WHEN candidate_key = ANY(${retirementTasks.map((task) => task.scope_key)}::text[]) THEN ${retiredAt}::timestamptz ELSE reclaim_drop_queued_at END,
            serving_snapshot = coalesce(serving_snapshot, (SELECT search_index FROM previous WHERE search_index->>'definitionKey' = candidate_key)),
            last_modified_time = now()
        WHERE table_id = ${input.tableId}
          AND candidate_key <> ${input.candidateKey}
          AND (status IN ('ready', 'rebuild_pending') OR (${Boolean(input.maintenance)} AND status = 'stale'
            AND candidate_key = ANY(${retirementTasks.map((task) => task.scope_key)}::text[])))
          AND EXISTS (SELECT 1 FROM published)
        RETURNING candidate_key, status
      ), retirement_tasks AS (
        INSERT INTO table_query_remediation_task
          (id, base_id, table_id, kind, status, payload, attempts, max_attempts, created_time)
        SELECT planned.id, ${input.baseId}, ${input.tableId}, 'drop_search_access_path', 'queued',
          jsonb_build_object('trigger', 'reclaim', 'scopeKey', retired_config.candidate_key), 0, 3, ${retiredAt}
        FROM (SELECT * FROM retained_generation UNION ALL SELECT * FROM retired) retired_config
        JOIN jsonb_to_recordset(${JSON.stringify(retirementTasks)}::jsonb) AS planned(id text, scope_key text)
          ON planned.scope_key = retired_config.candidate_key
        WHERE retired_config.status = 'disabled'
          AND NOT EXISTS (SELECT 1 FROM table_query_remediation_task active
            WHERE active.table_id = ${input.tableId} AND active.payload->>'trigger' = 'reclaim'
              AND active.payload->>'scopeKey' = retired_config.candidate_key
              AND (active.status IN ('queued', 'running') OR (active.status = 'failed' AND active.attempts < active.max_attempts)))
        ON CONFLICT (id) DO NOTHING
      )
      INSERT INTO table_query_search_vector_config (
        id,
        space_id,
        base_id,
        table_id,
        candidate_key,
        semantics,
        access_path,
        provider,
        operator_class,
        language_config,
        generated_column_name,
        index_name,
        field_ids,
        field_db_names,
        search_scope,
        status,
        last_inspection,
        serving_snapshot,
        last_modified_time
      )
      SELECT
        ${id},
        ${input.spaceId},
        ${input.baseId},
        ${input.tableId},
        ${input.candidateKey},
        ${input.semantics},
        ${input.accessPath},
        ${input.provider},
        ${input.operatorClass},
        ${input.languageConfig},
        ${input.generatedColumnName ?? null},
        ${input.indexName},
        ${JSON.stringify(input.fields.map((field) => field.fieldId))}::jsonb,
        ${JSON.stringify(input.fields.map((field) => field.fieldDbName))}::jsonb,
        ${input.searchScope},
        ${input.inventory.state},
        ${JSON.stringify(input.inventory)}::jsonb,
        ${JSON.stringify(snapshot)}::jsonb,
        now()
      FROM published
      WHERE true
      ON CONFLICT (table_id, candidate_key)
      DO UPDATE SET
        space_id = EXCLUDED.space_id,
        semantics = EXCLUDED.semantics,
        access_path = EXCLUDED.access_path,
        provider = EXCLUDED.provider,
        operator_class = EXCLUDED.operator_class,
        language_config = EXCLUDED.language_config,
        generated_column_name = EXCLUDED.generated_column_name,
        index_name = EXCLUDED.index_name,
        field_ids = EXCLUDED.field_ids,
        field_db_names = EXCLUDED.field_db_names,
        search_scope = EXCLUDED.search_scope,
        status = EXCLUDED.status,
        last_inspection = EXCLUDED.last_inspection,
        serving_snapshot = EXCLUDED.serving_snapshot,
        reclaim_disabled_at = NULL,
        reclaim_drop_after = NULL,
        reclaim_drop_queued_at = NULL,
        reclaim_idx_scan_baseline = NULL,
        reclaim_sampled_at = NULL,
        last_modified_time = now()
      RETURNING id
    `.execute(this.metaDb);
    if (!published.rows.length) {
      throw new SearchGenerationTargetChangedError(
        'Table changed during search index build; analyze and approve again'
      );
    }
  }

  private async isServingGeneration(
    tableId: string,
    columnName: string | undefined,
    indexName: string
  ) {
    const rows = await sql<{ search_index: unknown }>`
      SELECT search_index FROM table_meta WHERE id = ${tableId} AND deleted_time IS NULL
    `.execute(this.metaDb);
    const snapshot = decodeTableSearchIndex(rows.rows[0]?.search_index);
    return Boolean(
      snapshot &&
      (snapshot.document?.generatedColumnName ?? undefined) === columnName &&
      (snapshot.document?.indexName ?? snapshot.residual?.indexName) === indexName &&
      (snapshot.document?.ready || snapshot.residual?.ready)
    );
  }
}

export class PostgresTableSearchVectorReconciler implements TableSearchVectorReconciler {
  constructor(
    private readonly metaDb: Kysely<UnknownPostgresDatabase>,
    private readonly dataDb: Kysely<UnknownPostgresDatabase>,
    private readonly maintenance: SearchMaintenanceOptions = {}
  ) {}

  async reconcile(context: IExecutionContext, input: ReconcileTableSearchVectorInput) {
    try {
      if (input.mode === 'drop') {
        const reclaim =
          input.reclaim === true && Boolean(input.execution && input.expectedDefinitionKey);
        const executor = new PostgresTableSearchVectorExecutor(
          this.metaDb,
          this.dataDb,
          reclaim ? this.maintenance.isConnectionUnavailable : undefined,
          reclaim
        );
        const dropped = await executor.drop(
          input.table.id().toString(),
          input.expectedDefinitionKey,
          input.productDropSnapshot
        );
        return ok<ReconcileTableSearchVectorResult>({
          action: 'dropped',
          tableId: dropped.tableId,
          definitionKey: dropped.candidateKey ?? '',
          generatedColumnName: dropped.generatedColumnName,
          indexName: dropped.indexName ?? '',
          languageConfig: DEFAULT_LANGUAGE_CONFIG,
          fieldIds: [],
          status: 'disabled',
        });
      }

      if (!input.productSwitch) {
        await new PostgresTableSearchVectorExecutor(
          this.metaDb,
          this.dataDb
        ).adoptLegacyAdminGeneration(input);
      }

      const advisor = new PostgresTableSearchVectorAdvisor(this.dataDb, this.metaDb);
      const analysis = await advisor.analyze(context, {
        table: input.table,
        fieldIds: input.fieldIds,
        provider:
          input.provider === 'pg_bigm' || input.provider === 'pg_trgm' ? input.provider : undefined,
        languageConfig: input.languageConfig,
        searchProbe: input.searchProbe,
        maxRecommendations: 1,
      });
      const recommendation = analysis.recommendations[0];
      if (!recommendation) {
        return err(
          domainError.validation({
            code: 'table_query_ops.search_target_changed',
            message: 'Table has no fields eligible for full-text search',
          })
        );
      }
      if (
        input.expectedDefinitionKey &&
        recommendation.candidateKey !== input.expectedDefinitionKey
      ) {
        return err(
          domainError.conflict({
            code: 'table_query_ops.search_target_changed',
            message: `Search access path changed from ${input.expectedDefinitionKey} to ${recommendation.candidateKey}; analyze and confirm again`,
          })
        );
      }

      const candidate = {
        candidateKey: recommendation.candidateKey,
        generatedColumnName: recommendation.generatedColumnName,
        indexName: recommendation.indexName,
        fields: recommendation.coveredFields.map((field) => ({
          fieldId: field.fieldId,
          fieldDbName: field.fieldDbName ?? '',
          storage: field.storage,
          ...(field.textProjection ? { textProjection: field.textProjection } : {}),
        })),
      };
      const validationMode = input.validationMode ?? 'real_ddl';
      if (validationMode === 'real_ddl') {
        assertSearchVectorExecutionCandidate(analysis, candidate);
      } else {
        assertReadySearchVectorExecutionRecommendation(analysis, candidate);
      }

      const executor = new PostgresTableSearchVectorExecutor(this.metaDb, this.dataDb);
      const execution = await executor.execute({
        tableId: input.table.id().toString(),
        execution: input.execution,
        payload: {
          candidateKey: recommendation.candidateKey,
          languageConfig: recommendation.languageConfig,
          searchProbe: input.searchProbe,
          validationMode,
          requirePlanImprovement: input.requirePlanImprovement,
          generatedColumnName: recommendation.generatedColumnName,
          indexName: recommendation.indexName,
          provider: recommendation.provider,
          operatorClass: recommendation.operatorClass,
          fields: recommendation.coveredFields.map((field) => ({
            fieldId: field.fieldId,
            fieldDbName: field.fieldDbName ?? '',
            fieldType: field.fieldType,
            storage: field.storage,
            ...(field.textProjection ? { textProjection: field.textProjection } : {}),
          })),
          searchScope: recommendation.searchScope,
          allowLargeTableRewrite: input.allowLargeTableRewrite,
          rebuild: input.mode === 'rebuild',
        },
      });

      return ok<ReconcileTableSearchVectorResult>({
        action: execution.action,
        tableId: input.table.id().toString(),
        definitionKey: recommendation.candidateKey,
        generatedColumnName: execution.generatedColumnName,
        indexName: execution.indexName,
        languageConfig: execution.languageConfig,
        fieldIds: execution.fieldIds,
        status: 'ready',
        ...(execution.planEvidence ? { planEvidence: execution.planEvidence } : {}),
      });
    } catch (error) {
      return err(toSearchGenerationError(error));
    }
  }

  async maintainAfterSchemaChange(
    context: IExecutionContext,
    table: Table,
    owner?: ReconcileTableSearchVectorInput['execution'],
    expected?: Parameters<TableSearchVectorReconciler['maintainAfterSchemaChange']>[3]
  ) {
    try {
      const executor = new PostgresTableSearchVectorExecutor(this.metaDb, this.dataDb);
      const current = await executor.currentConfig(table.id().toString());
      if (!current) {
        if (!owner) return ok(undefined);
        throw new SearchGenerationTargetChangedError(
          'Search maintenance configuration was disabled or dropped'
        );
      }
      const journal = owner
        ? (
            await sql<{ execution_state: SearchGenerationExecutionState | null }>`
            SELECT execution_state FROM table_query_remediation_task WHERE id = ${owner.taskId}
          `.execute(this.metaDb)
          ).rows[0]?.execution_state
        : undefined;
      const frozen = journal
        ? (JSON.parse(journal.targetDefinition) as Pick<
            ExecuteTableSearchVectorInput['payload'],
            'candidateKey' | 'fields' | 'provider' | 'operatorClass' | 'searchScope'
          >)
        : undefined;
      if (
        expected?.definitionKey &&
        current.candidate_key !== expected.definitionKey &&
        current.candidate_key !== frozen?.candidateKey
      )
        throw new SearchGenerationTargetChangedError(
          'Frozen search maintenance configuration changed'
        );
      const authorizedScope = frozen?.searchScope ?? expected?.searchScope;
      if (authorizedScope && current.search_scope !== authorizedScope)
        throw new SearchGenerationTargetChangedError('Search maintenance logical scope changed');
      const configured = new Set(parseStringArray(current.field_ids) ?? []);
      const advisor = new PostgresTableSearchVectorAdvisor(this.dataDb, this.metaDb);
      const analyze = (fieldIds: readonly string[] | undefined) =>
        advisor.analyze(context, {
          table,
          fieldIds,
          searchScope: current.search_scope === 'all_fields' ? 'all_fields' : 'selected_fields',
          languageConfig: current.language_config,
          provider:
            current.provider === 'pg_bigm' || current.provider === 'pg_trgm'
              ? current.provider
              : undefined,
          maxRecommendations: 1,
        });
      const savedIds = table
        .getFields()
        .map((field) => field.id().toString())
        .filter((id) => configured.has(id));
      const saved =
        !frozen && savedIds.length ? (await analyze(savedIds)).recommendations[0] : undefined;
      const all =
        !frozen && current.search_scope === 'all_fields'
          ? (await analyze(undefined)).recommendations[0]
          : saved;
      const hasExpansion = Boolean(
        all?.coveredFields.some((field) => !configured.has(field.fieldId))
      );
      const windowOpen =
        Boolean(owner) && isSearchMaintenanceWindow(this.maintenance.windowUtc, new Date());
      const physical = getTablePhysicalName(table);
      const size =
        hasExpansion && windowOpen && physical.isOk()
          ? await readRowEstimate(this.dataDb, physical.value)
          : undefined;
      const expansionAllowed =
        windowOpen &&
        (this.maintenance.allowUnknownOrLargeRewrite ||
          (size?.known && size.rows <= (this.maintenance.knownSmallRowCap ?? 5000)));
      const recommendation = hasExpansion && expansionAllowed ? all : saved;
      const repairNeeded =
        saved &&
        (saved.candidateKey !== current.candidate_key || saved.inventory.state !== 'ready');
      if (!frozen && hasExpansion && !expansionAllowed && !repairNeeded)
        throw new SearchMaintenanceDeferred(
          windowOpen
            ? 'Search coverage is waiting for table size approval'
            : 'Search coverage is waiting for its UTC maintenance window'
        );
      if (!recommendation && !frozen) {
        await this.markConfigStale(table.id().toString(), 'no_eligible_fields_after_schema_change');
        return ok(undefined);
      }
      const payload: ExecuteTableSearchVectorInput['payload'] = frozen
        ? {
            ...frozen,
            languageConfig: current.language_config,
            generatedColumnName: journal!.generatedColumnName,
            indexName: journal!.indexName,
            validationMode: 'plan',
            rebuild: true,
            allowLargeTableRewrite: this.maintenance.allowUnknownOrLargeRewrite,
          }
        : {
            candidateKey: recommendation!.candidateKey,
            languageConfig: recommendation!.languageConfig,
            validationMode: 'plan',
            requirePlanImprovement: !hasExpansion,
            generatedColumnName: recommendation!.generatedColumnName,
            indexName: recommendation!.indexName,
            provider: recommendation!.provider,
            operatorClass: recommendation!.operatorClass,
            fields: recommendation!.coveredFields.map((field) => ({
              fieldId: field.fieldId,
              fieldDbName: field.fieldDbName ?? '',
              fieldType: field.fieldType,
              storage: field.storage,
              ...(field.textProjection ? { textProjection: field.textProjection } : {}),
            })),
            searchScope: current.search_scope === 'all_fields' ? 'all_fields' : 'selected_fields',
            allowLargeTableRewrite: this.maintenance.allowUnknownOrLargeRewrite,
            rebuild:
              recommendation!.candidateKey !== current.candidate_key ||
              recommendation!.inventory.state !== 'ready',
          };
      const expanding = payload.fields.some((field) => !configured.has(field.fieldId));
      const execution = await executor.execute({
        tableId: table.id().toString(),
        execution: owner,
        maintenance: {
          configKey: current.candidate_key,
          searchScope: payload.searchScope ?? 'all_fields',
          tableVersion: expected?.tableVersion,
          expansion: expanding,
          options: this.maintenance,
        },
        payload,
      });
      let needsContinuation = all?.coveredFields.some(
        (field) => !execution.fieldIds.includes(field.fieldId)
      );
      if (frozen && current.search_scope === 'all_fields') {
        // Resume the journaled repair unchanged, then rediscover remaining membership
        // without sampling or planning a new generation outside its maintenance window.
        const definition = buildTableSearchVectorDefinition(table, {
          semantics: 'substring',
          provider: payload.provider,
        });
        if (definition.isErr()) return err(definition.error);
        const covered = new Set(execution.fieldIds);
        needsContinuation =
          definition.value.fields.some((field) => !covered.has(field.fieldId)) ||
          definition.value.residualFields.some((field) => !covered.has(field.fieldId));
      }
      if (needsContinuation) {
        const queued = await new PostgresTableSearchVectorSchemaMaintenanceScheduler(
          this.metaDb
        ).schedule(context, { table, reason: 'field_updated' });
        if (queued.isErr()) return err(queued.error);
        if (!queued.value) throw new Error('Search coverage continuation was not queued');
      }
      return ok<ReconcileTableSearchVectorResult>({
        action: execution.action,
        tableId: table.id().toString(),
        definitionKey: payload.candidateKey,
        generatedColumnName: execution.generatedColumnName,
        indexName: execution.indexName,
        languageConfig: execution.languageConfig,
        fieldIds: execution.fieldIds,
        status: 'ready',
      });
    } catch (error) {
      if (owner && this.maintenance.isConnectionUnavailable?.(error)) {
        return err(
          toSearchGenerationError(
            new SearchMaintenanceDeferred(
              `Search coverage connection unavailable: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error }
            )
          )
        );
      }
      return err(toSearchGenerationError(error));
    }
  }

  private async markConfigStale(tableId: string, reason: string): Promise<void> {
    await sql`
      UPDATE table_query_search_vector_config
      SET status = 'stale',
          last_inspection = ${JSON.stringify({ state: 'stale', staleReasons: [reason] })}::jsonb,
          last_modified_time = now()
      WHERE table_id = ${tableId}
        AND status IN ('ready', 'rebuild_pending')
    `.execute(this.metaDb);
  }
}

const parseStringArray = (value: unknown): readonly string[] | undefined => {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) return undefined;
  return parsed.filter((item): item is string => typeof item === 'string');
};

export type SearchVectorCoverageAggregate = {
  readonly searchProbeLengthBucket: 'none' | 'short' | 'medium' | 'long';
  readonly scannedFieldCount: number;
  readonly coveredFieldCount: number;
  readonly skippedFieldCount: number;
  readonly coverageReport: {
    readonly scannedFieldCount: number;
    readonly coveredFieldCount: number;
    readonly skippedFieldCount: number;
    readonly skippedReasons: Readonly<Record<string, number>>;
  };
};

/**
 * Roll up per-table analysis into the scope-level coverage summary. Shared by the
 * EE backend service and the devtools layer so the counters/skipped-reason merge
 * live in one place instead of being re-implemented (and drifting) in both.
 * Recommendations stay caller-owned because each surface maps them differently.
 */
export const mergeSearchVectorCoverage = (
  results: readonly AnalyzeTableSearchVectorResult[]
): SearchVectorCoverageAggregate => {
  const skippedReasons: Record<string, number> = {};
  let scannedFieldCount = 0;
  let coveredFieldCount = 0;
  let skippedFieldCount = 0;
  let searchProbeLengthBucket: SearchVectorCoverageAggregate['searchProbeLengthBucket'] = 'none';
  for (const result of results) {
    searchProbeLengthBucket = result.searchProbeLengthBucket;
    scannedFieldCount += result.coverageReport.scannedFieldCount;
    coveredFieldCount += result.coverageReport.coveredFieldCount;
    skippedFieldCount += result.coverageReport.skippedFieldCount;
    for (const [reason, count] of Object.entries(result.coverageReport.skippedReasons)) {
      skippedReasons[reason] = (skippedReasons[reason] ?? 0) + count;
    }
  }
  return {
    searchProbeLengthBucket,
    scannedFieldCount,
    coveredFieldCount,
    skippedFieldCount,
    coverageReport: {
      scannedFieldCount,
      coveredFieldCount,
      skippedFieldCount,
      skippedReasons,
    },
  };
};

export const assertReadySearchVectorExecutionRecommendation = (
  result: AnalyzeTableSearchVectorResult,
  input: SearchVectorExecutionCandidateInput
): TableQuerySearchVectorRecommendation => {
  const recommendation = assertSearchVectorExecutionCandidate(result, input);
  if (recommendation.nextAction !== 'ready_for_confirmation') {
    throw new Error(
      `Search vector candidate is not plan-validated for execution (${recommendation.nextAction}: ${recommendation.planEvidence.explainReason ?? 'no plan evidence reason'})`
    );
  }
  return recommendation;
};

export const assertSearchVectorExecutionCandidate = (
  result: AnalyzeTableSearchVectorResult,
  input: SearchVectorExecutionCandidateInput
): TableQuerySearchVectorRecommendation => {
  const recommendation = result.recommendations.find(
    (item) => item.candidateKey === input.candidateKey
  );
  if (!recommendation) {
    throw new Error(
      `Search vector candidate ${input.candidateKey} was not returned by the current advisor analysis`
    );
  }
  if (
    recommendation.generatedColumnName !== input.generatedColumnName ||
    recommendation.indexName !== input.indexName
  ) {
    throw new Error('Search vector candidate names do not match the current advisor output');
  }
  if (
    !sameSortedValues(
      recommendation.coveredFields.map((field) => field.fieldId),
      input.fields.map((field) => field.fieldId)
    )
  ) {
    throw new Error('Search vector candidate field ids do not match the current advisor output');
  }
  if (
    !sameSortedValues(
      recommendation.coveredFields
        .map((field) => field.fieldDbName)
        .filter((fieldDbName): fieldDbName is string => Boolean(fieldDbName)),
      input.fields.map((field) => field.fieldDbName)
    )
  ) {
    throw new Error(
      'Search vector candidate field db names do not match the current advisor output'
    );
  }
  return recommendation;
};

const buildCoverage = (fields: readonly TableQuerySearchVectorFieldSummary[]) => {
  const skippedReasons: Record<string, number> = {};
  for (const field of fields) {
    if (!field.skippedReason) continue;
    skippedReasons[field.skippedReason] = (skippedReasons[field.skippedReason] ?? 0) + 1;
  }
  return {
    scannedFieldCount: fields.length,
    coveredFieldCount: fields.filter((field) => field.included).length,
    skippedFieldCount: fields.filter((field) => !field.included).length,
    skippedReasons,
  };
};

const normalizeLanguageConfig = (value: string | undefined): string => {
  const trimmed = value?.trim() || DEFAULT_LANGUAGE_CONFIG;
  if (!/^[\w.]+$/.test(trimmed)) return DEFAULT_LANGUAGE_CONFIG;
  return trimmed;
};

const lengthBucket = (value: string | undefined): 'none' | 'short' | 'medium' | 'long' => {
  const length = value?.trim().length ?? 0;
  if (length === 0) return 'none';
  if (length < 3) return 'short';
  if (length < 30) return 'medium';
  return 'long';
};

export type SearchGenerationNames = {
  readonly candidateKey: string;
  readonly generatedColumnName?: string;
  readonly indexName: string;
  readonly residualIndexName?: string;
};

const buildSearchVectorNames = (
  tableId: string,
  providerCapability: TableQuerySubstringSearchProviderCapability,
  fields: readonly {
    readonly fieldId: string;
    readonly fieldDbName?: string;
    readonly textProjection?: SearchFieldTextProjection;
    readonly storage?: 'document' | 'residual';
  }[]
): SearchGenerationNames => {
  const hash = stableHash(
    `${tableId}:substring:${providerCapability.provider}:${providerCapability.operatorClass}:${fields
      .map(
        (field) =>
          `${field.fieldId}=${field.fieldDbName ?? ''}:${searchTextProjectionKey(field.textProjection)}${field.storage === 'residual' ? ':residual-v1' : ''}`
      )
      .join(',')}`
  );
  const hasDocument = fields.some((field) => field.storage !== 'residual');
  const indexName =
    `${hasDocument ? INDEX_NAME_PREFIX : MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX}${tableId}_${hash}`.slice(
      0,
      63
    );
  return {
    candidateKey: `search_document:${tableId}:${providerCapability.provider}:${hash}`,
    generatedColumnName: hasDocument ? `${GENERATED_COLUMN_PREFIX}${hash}`.slice(0, 63) : undefined,
    indexName,
    residualIndexName: fields.some((field) => field.storage === 'residual')
      ? hasDocument
        ? `${MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX}${stableHash(indexName)}`
        : indexName
      : undefined,
  };
};

const buildScopedExpressionIndexNames = (
  tableId: string,
  providerCapability: TableQuerySubstringSearchProviderCapability,
  fields: readonly {
    readonly fieldId: string;
    readonly fieldDbName?: string;
    readonly textProjection?: SearchFieldTextProjection;
  }[]
) => {
  const hash = stableHash(
    `${tableId}:substring:${providerCapability.provider}:${providerCapability.operatorClass}:${fields
      .map(
        (field) =>
          `${field.fieldId}=${field.fieldDbName ?? ''}:${searchTextProjectionKey(field.textProjection)}`
      )
      .sort((a, b) => Number(a > b) - Number(a < b))
      .join(',')}`
  );
  return {
    candidateKey: `scoped_search_expression:${tableId}:${hash}`,
    indexName: `${SCOPED_EXPRESSION_INDEX_PREFIX}${tableId}_${hash}`.slice(0, 63),
  };
};

type SearchDocumentExpressionField = {
  readonly fieldDbName: string;
  readonly textProjection?: SearchFieldTextProjection;
};

/**
 * Unattended real-DDL runs use an ephemeral probe sampled only inside execution.
 * Empty tables/documents use a noncustomer constant and still validate actual DDL and
 * exact result sets. Never silently downgrade real-DDL validation to plan-only.
 */
const withUnattendedProbe = async (
  dataDb: Kysely<UnknownPostgresDatabase>,
  physical: { readonly schema: string; readonly tableName: string },
  fields: readonly SearchDocumentExpressionField[],
  capability: TableQuerySubstringSearchProviderCapability,
  input: ExecuteTableSearchVectorInput
): Promise<ExecuteTableSearchVectorInput & { readonly noSearchableTextValidation?: boolean }> => {
  if ((input.payload.validationMode ?? 'plan') !== 'real_ddl') return input;
  if (input.payload.searchProbe?.trim()) return input;
  const sampledProbe = await sampleSearchProbeFromData(
    dataDb,
    physical,
    fields,
    capability.minimumProbeLength
  );
  if (sampledProbe) return { ...input, payload: { ...input.payload, searchProbe: sampledProbe } };
  const expression = buildSearchDocumentExpression(fields);
  const presence = await sql<{ has_searchable_text: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ${sql.raw(makePhysicalTableSql(physical.schema, physical.tableName))}
      WHERE ${sql.raw(expression)} ~ '[^[:space:]]'
    ) AS has_searchable_text
  `.execute(dataDb);
  if (presence.rows[0]?.has_searchable_text !== false) {
    throw new Error(
      `No validation sample meets the ${capability.minimumProbeLength}-character provider minimum; add a sufficiently long searchable value and try again`
    );
  }
  return {
    ...input,
    noSearchableTextValidation: true,
    payload: { ...input.payload, searchProbe: 'teable_empty_search_validation' },
  };
};

/**
 * Samples one canonical field projection, never across document separators, so
 * the ephemeral probe matches at least one legacy per-field ILIKE predicate.
 * Returns undefined when no individual field value carries enough text.
 */
const sampleSearchProbeFromData = async (
  dataDb: Kysely<UnknownPostgresDatabase>,
  physical: { readonly schema: string; readonly tableName: string },
  fields: readonly SearchDocumentExpressionField[],
  minimumProbeLength: number
): Promise<string | undefined> => {
  const projections = fields.map((field) => {
    const projection = renderSearchTextProjectionSql(
      `${quoteIdentifier('source')}.${quoteIdentifier(field.fieldDbName)}`,
      field.textProjection
    );
    return sql`(${sql.raw(projection)})`;
  });
  const trimmedExpression = sql<string>`regexp_replace(coalesce(${sql.ref('sample.value')}, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g')`;
  const probeLength = Math.max(minimumProbeLength, 3) + 5;
  const result = await sql<{ probe: string | null }>`
    SELECT substring(${trimmedExpression} FROM 1 FOR ${probeLength}) AS probe
    FROM ${sql.raw(makePhysicalTableSql(physical.schema, physical.tableName))} AS ${sql.ref('source')}
    CROSS JOIN LATERAL (VALUES ${sql.join(projections)}) AS ${sql.ref('sample')}(${sql.ref('value')})
    WHERE char_length(${trimmedExpression}) >= ${minimumProbeLength}
    LIMIT 1
  `.execute(dataDb);
  const probe = result.rows[0]?.probe?.trim();
  return probe && Array.from(probe).length >= minimumProbeLength ? probe : undefined;
};

export const buildSearchDocumentExpression = (
  fields: readonly SearchDocumentExpressionField[],
  generated = false
): string => {
  if (generated) return buildIndexedSearchExpression(fields);
  const render = renderSearchTextProjectionSql;
  const document = fields
    .map(
      (field) => `coalesce(${render(quoteIdentifier(field.fieldDbName), field.textProjection)}, '')`
    )
    .join(String.raw` || E'\n' || `);
  return `lower(${document || quoteLiteral('')})`;
};

const buildSearchDocumentExpressionWithAlias = (
  fields: readonly IncludedSearchVectorField[],
  alias: string
): string => {
  const document = fields
    .map(
      (field) =>
        `coalesce(${renderSearchTextProjectionSql(
          `${quoteIdentifier(alias)}.${quoteIdentifier(field.fieldDbName)}`,
          field.textProjection
        )}, '')`
    )
    .join(String.raw` || E'\n' || `);
  return `lower(${document || quoteLiteral('')})`;
};

const analyzeSearchSemantics = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly providerCapabilities: readonly TableQuerySubstringSearchProviderCapability[];
    readonly searchProbe?: string;
    readonly includeResultSamples: boolean;
    readonly sampleResultLimit: number;
  }
): Promise<TableQuerySearchSemanticsReport | undefined> => {
  const searchProbe = input.searchProbe?.trim();
  if (!input.fields.length || !searchProbe) return undefined;

  const sampleLimit = Math.max(0, Math.min(input.sampleResultLimit, SEARCH_SEMANTICS_SAMPLE_LIMIT));
  const baseline = await analyzeIlikeSemantics(db, {
    ...input,
    searchProbe,
    sampleResultLimit: sampleLimit,
  });
  const comparisons = addSearchSemanticsBaselineDeltas([
    baseline,
    ...input.providerCapabilities.map((capability) =>
      analyzeNgramSemantics({ capability, baseline, searchProbe })
    ),
  ]);

  return {
    searchProbeLengthBucket: lengthBucket(searchProbe),
    comparedStrategies: comparisons.map((comparison) => comparison.strategy),
    baselineStrategy: 'ilike',
    comparisons,
    llmEvaluationInput: {
      status: 'needs_llm_review',
      redaction: 'ephemeral_operator_probe_not_persisted',
      searchProbe,
      instruction:
        'Confirm that each n-gram access path preserves the ILIKE substring result set and materially reduces plan cost before rollout.',
      criteria: [
        'Do match counts and sampled record ids remain identical to the ILIKE baseline?',
        'Is the probe long enough for the selected n-gram provider?',
        'Does EXPLAIN use the managed GIN index?',
        'Is the measured cost improvement large enough to justify write and storage overhead?',
      ],
      strategies: comparisons.map((comparison) => ({
        strategy: comparison.strategy,
        label: comparison.label,
        tokenPreview: comparison.tokenPreview,
        matchCount: comparison.matchCount,
        cost: comparison.cost,
        sampleResults: comparison.sampleResults,
      })),
    },
  };
};

const analyzeIlikeSemantics = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe: string;
    readonly includeResultSamples: boolean;
    readonly sampleResultLimit: number;
  }
): Promise<TableQuerySearchSemanticsComparison> => {
  try {
    const plan = await explainSearchBefore(db, input);
    const matchCount = await countIlikeMatches(db, input);
    const sampleResults = input.includeResultSamples ? await sampleIlikeMatches(db, input) : [];
    return {
      strategy: 'ilike',
      label: 'ILIKE substring',
      semantics: 'substring',
      available: true,
      indexSupport: 'none',
      tokenPreview: buildLiteralTokenPreview(input.searchProbe),
      tokenCount: 1,
      explainStatus: 'validated',
      cost: plan.totalCost,
      planNode: plan.nodeType,
      usesIndex: Boolean(plan.indexName),
      matchCount,
      sampleResults,
      reasonablenessAssessment: buildLlmAssessment(['baseline_requires_llm_review']),
    };
  } catch (error) {
    return failedSemanticsComparison('ilike', 'ILIKE substring', 'substring', error, {
      indexSupport: 'none',
      tokenPreview: buildLiteralTokenPreview(input.searchProbe),
    });
  }
};

const analyzeNgramSemantics = (input: {
  readonly capability: TableQuerySubstringSearchProviderCapability;
  readonly searchProbe: string;
  readonly baseline: TableQuerySearchSemanticsComparison;
}): TableQuerySearchSemanticsComparison => {
  const strategy = input.capability.provider === 'pg_bigm' ? 'bigram' : 'trigram';
  return {
    strategy,
    label: `${input.capability.provider} substring`,
    semantics: input.capability.provider === 'pg_bigm' ? 'substring' : 'trigram_substring',
    available: input.capability.usable,
    availabilityReason: input.capability.reason,
    indexSupport: input.capability.usable ? 'generated_text_gin' : 'extension_required',
    tokenPreview:
      input.capability.provider === 'pg_bigm'
        ? buildNgramTokenPreview(input.searchProbe, 2)
        : buildNgramTokenPreview(input.searchProbe, 3),
    tokenCount: Math.max(
      0,
      Array.from(input.searchProbe).length - (input.capability.provider === 'pg_bigm' ? 2 : 3) + 1
    ),
    explainStatus: input.baseline.explainStatus,
    explainReason: input.capability.usable
      ? 'same_substring_semantics_as_ilike'
      : input.capability.reason,
    cost: input.baseline.cost,
    planNode: input.baseline.planNode,
    usesIndex: input.baseline.usesIndex,
    matchCount: input.baseline.matchCount,
    sampleResults: input.baseline.sampleResults,
    reasonablenessAssessment: buildLlmAssessment([
      'same_result_semantics_as_ilike',
      input.capability.usable ? 'provider_usable' : 'provider_not_usable',
    ]),
  };
};

export const addSearchSemanticsBaselineDeltas = (
  comparisons: readonly TableQuerySearchSemanticsComparison[]
): readonly TableQuerySearchSemanticsComparison[] => {
  const baseline = comparisons.find((comparison) => comparison.strategy === 'ilike');
  if (!baseline) return comparisons;
  const baselineIds = new Set(
    baseline.sampleResults
      .map((sample) => sample.recordId)
      .filter((recordId): recordId is string => Boolean(recordId))
  );
  return comparisons.map((comparison) => {
    const matchCountDeltaFromIlike =
      typeof baseline.matchCount === 'number' && typeof comparison.matchCount === 'number'
        ? comparison.matchCount - baseline.matchCount
        : undefined;
    const matchCountDeltaPctFromIlike =
      typeof matchCountDeltaFromIlike === 'number' &&
      typeof baseline.matchCount === 'number' &&
      baseline.matchCount > 0
        ? (matchCountDeltaFromIlike / baseline.matchCount) * 100
        : undefined;
    const sampleOverlapWithIlike =
      baselineIds.size > 0
        ? comparison.sampleResults.filter(
            (sample) => sample.recordId && baselineIds.has(sample.recordId)
          ).length
        : undefined;
    return {
      ...comparison,
      ...(typeof matchCountDeltaFromIlike === 'number' ? { matchCountDeltaFromIlike } : {}),
      ...(typeof matchCountDeltaPctFromIlike === 'number' ? { matchCountDeltaPctFromIlike } : {}),
      ...(typeof sampleOverlapWithIlike === 'number' ? { sampleOverlapWithIlike } : {}),
      reasonablenessAssessment: {
        ...comparison.reasonablenessAssessment,
        reasonCodes: [
          ...comparison.reasonablenessAssessment.reasonCodes,
          ...semanticDeltaReasonCodes(comparison, matchCountDeltaPctFromIlike),
        ],
      },
    };
  });
};

const semanticDeltaReasonCodes = (
  comparison: TableQuerySearchSemanticsComparison,
  matchCountDeltaPctFromIlike: number | undefined
): readonly string[] => {
  if (comparison.strategy === 'ilike') return [];
  if (comparison.strategy === 'bigram' || comparison.strategy === 'trigram') {
    if (typeof matchCountDeltaPctFromIlike !== 'number') return ['match_count_delta_unknown'];
    return matchCountDeltaPctFromIlike === 0
      ? ['substring_results_match']
      : ['substring_result_mismatch'];
  }
  if (typeof matchCountDeltaPctFromIlike !== 'number') return ['match_count_delta_unknown'];
  if (Math.abs(matchCountDeltaPctFromIlike) >= 50) return ['large_match_count_delta'];
  if (Math.abs(matchCountDeltaPctFromIlike) >= 10) return ['moderate_match_count_delta'];
  return ['match_count_close_to_ilike'];
};

const failedSemanticsComparison = (
  strategy: TableQuerySearchSemanticsStrategy,
  label: string,
  semantics: TableQuerySearchSemanticsComparison['semantics'],
  error: unknown,
  extra: {
    readonly tokenizer?: string;
    readonly languageConfig?: string;
    readonly indexSupport: TableQuerySearchSemanticsComparison['indexSupport'];
    readonly tokenPreview?: readonly TableQuerySearchSemanticsToken[];
  }
): TableQuerySearchSemanticsComparison => ({
  strategy,
  label,
  semantics,
  available: false,
  availabilityReason: error instanceof Error ? error.message : String(error),
  tokenizer: extra.tokenizer,
  languageConfig: extra.languageConfig,
  indexSupport: extra.indexSupport,
  tokenPreview: extra.tokenPreview ?? [],
  explainStatus: 'failed',
  explainReason: error instanceof Error ? error.message : String(error),
  sampleResults: [],
  reasonablenessAssessment: buildLlmAssessment(['strategy_failed']),
});

const buildLlmAssessment = (
  reasonCodes: readonly string[]
): TableQuerySearchSemanticsAssessment => ({
  status: 'needs_llm_review',
  reasonCodes,
  instruction:
    'Use the operator-provided search probe, tokenizer output, match counts, plan costs, and sample results to judge whether this strategy preserves acceptable search semantics.',
});

const buildLiteralTokenPreview = (
  searchProbe: string
): readonly TableQuerySearchSemanticsToken[] =>
  searchProbe
    ? [
        {
          token: truncatePreview(searchProbe).preview,
          alias: 'literal',
          lexemes: [truncatePreview(searchProbe).preview],
        },
      ]
    : [];

const buildNgramTokenPreview = (
  searchProbe: string,
  ngramLength: 2 | 3
): readonly TableQuerySearchSemanticsToken[] => {
  const compact = searchProbe.replace(/\s+/g, ' ').trim();
  if (compact.length < ngramLength) return buildLiteralTokenPreview(compact);
  const tokens: TableQuerySearchSemanticsToken[] = [];
  for (let index = 0; index <= compact.length - ngramLength; index += 1) {
    tokens.push({
      token: compact.slice(index, index + ngramLength),
      alias: ngramLength === 2 ? 'bigram' : 'trigram',
      lexemes: [compact.slice(index, index + ngramLength)],
    });
    if (tokens.length >= SEARCH_SEMANTICS_TOKEN_LIMIT) break;
  }
  return tokens;
};

const toSubstringProviderCapability = (
  capability: TableSearchAccessPathCapability
): TableQuerySubstringSearchProviderCapability => {
  const reason =
    capability.state === 'ready'
      ? undefined
      : capability.state === 'requires_database_extension'
        ? ('extension_not_installed' as const)
        : capability.state === 'requires_cluster_restart'
          ? ('extension_not_preloaded' as const)
          : capability.available
            ? ('operator_class_missing' as const)
            : ('extension_unavailable' as const);
  return {
    provider: capability.provider,
    extensionName: capability.extensionName,
    operatorClass: capability.operatorClass,
    ...(capability.operatorClassSchema
      ? { operatorClassSchema: capability.operatorClassSchema }
      : {}),
    extensionInstalled: capability.installed,
    extensionAvailable: capability.available,
    operatorClassInstalled: capability.operatorClassInstalled,
    usable: capability.state === 'ready',
    minimumProbeLength: capability.minimumProbeLength,
    ...(reason ? { reason } : {}),
  };
};

export const readSubstringSearchCapabilities = async (
  db: Kysely<UnknownPostgresDatabase>
): Promise<TableQuerySubstringSearchCapabilities> => {
  const providers = (await readPostgresSearchAccessPathCapabilities(db)).map(
    toSubstringProviderCapability
  );
  // Merely being listed in pg_available_extensions is not enough for pg_bigm:
  // it can require cluster-level preload/deployment. Never install it here.
  return {
    selectedProvider: selectSubstringSearchProvider(providers),
    providers,
  };
};

export const selectSubstringSearchProvider = (
  capabilities: readonly TableQuerySubstringSearchProviderCapability[]
): TableQuerySubstringSearchProvider =>
  capabilities.find((capability) => capability.provider === 'pg_bigm' && capability.usable)
    ? 'pg_bigm'
    : 'pg_trgm';

const countIlikeMatches = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe: string;
  }
): Promise<number> => {
  const where = buildIlikeWhere(input.fields, input.searchProbe);
  const result = await sql<{ match_count: string | number | bigint }>`
    SELECT count(*)::text AS match_count
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${where}
  `.execute(db);
  return Number(result.rows[0]?.match_count ?? 0);
};

const sampleIlikeMatches = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe: string;
    readonly sampleResultLimit: number;
  }
): Promise<readonly TableQuerySearchSemanticsSampleResult[]> =>
  sampleSearchMatches(db, input, buildIlikeWhere(input.fields, input.searchProbe));

const sampleSearchMatches = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly sampleResultLimit: number;
  },
  where: ReturnType<typeof sql>
): Promise<readonly TableQuerySearchSemanticsSampleResult[]> => {
  if (input.sampleResultLimit <= 0) return [];
  const previewFields = input.fields.slice(0, SEARCH_SEMANTICS_FIELD_PREVIEW_LIMIT);
  const selectList = [
    `${quoteIdentifier('t')}.${quoteIdentifier('__id')}::text AS ${quoteIdentifier('__id')}`,
    ...previewFields.map(
      (field) =>
        `${quoteIdentifier('t')}.${quoteIdentifier(field.fieldDbName)}::text AS ${quoteIdentifier(
          field.fieldDbName
        )}`
    ),
  ].join(', ');
  const result = await sql<Record<string, unknown>>`
    SELECT ${sql.raw(selectList)}
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${where}
    LIMIT ${input.sampleResultLimit}
  `.execute(db);
  return result.rows.map((row) => ({
    recordId: typeof row.__id === 'string' ? row.__id : undefined,
    fieldPreviews: previewFields.flatMap((field) => {
      const value = row[field.fieldDbName];
      if (value === null || value === undefined) return [];
      const preview = truncatePreview(String(value));
      if (!preview.preview) return [];
      return [
        {
          fieldId: field.fieldId,
          fieldDbName: field.fieldDbName,
          preview: preview.preview,
          previewLength: preview.originalLength,
          truncated: preview.truncated,
        },
      ];
    }),
  }));
};

// The exact per-field predicate over the same canonical projections the
// generated document is built from. Using one projection on both sides is what
// keeps the document prefilter a superset of this baseline.
const buildFieldProjectionSql = (field: IncludedSearchVectorField, alias: string): string =>
  renderSearchTextProjectionSql(
    `${quoteIdentifier(alias)}.${quoteIdentifier(field.fieldDbName)}`,
    field.textProjection
  );

const buildIlikeWhere = (
  fields: readonly IncludedSearchVectorField[],
  searchProbe: string
): ReturnType<typeof sql> => {
  const pattern = `%${escapeLikeWildcards(searchProbe)}%`;
  const conditions = fields.map(
    (field) => sql`${sql.raw(buildFieldProjectionSql(field, 't'))} ILIKE ${pattern} ESCAPE '\\'`
  );
  return conditions.reduce((acc, condition) => sql`${acc} OR ${condition}`, sql`false`);
};

const truncatePreview = (
  value: string
): {
  readonly preview: string;
  readonly originalLength: number;
  readonly truncated: boolean;
} => {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= SEARCH_SEMANTICS_PREVIEW_LENGTH) {
    return {
      preview: normalized,
      originalLength: normalized.length,
      truncated: false,
    };
  }
  return {
    preview: normalized.slice(0, SEARCH_SEMANTICS_PREVIEW_LENGTH),
    originalLength: normalized.length,
    truncated: true,
  };
};

export const inspectSearchVectorInventory = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: PhysicalTable,
  names: {
    readonly generatedColumnName?: string;
    readonly indexName: string;
    readonly residualIndexName?: string;
  },
  fields: readonly {
    readonly fieldDbName?: string;
    readonly textProjection?: SearchFieldTextProjection;
    readonly storage?: 'document' | 'residual';
  }[],
  provider: TableQuerySubstringSearchProviderCapability
): Promise<TableQuerySearchVectorInventory> => {
  const document = names.generatedColumnName
    ? await inspectSearchDocumentInventory(
        db,
        physical,
        { generatedColumnName: names.generatedColumnName, indexName: names.indexName },
        fields.filter((field) => field.storage !== 'residual'),
        provider
      )
    : undefined;
  const residualFields = fields.filter(
    (field): field is SearchDocumentExpressionField & { readonly storage: 'residual' } =>
      field.storage === 'residual' && Boolean(field.fieldDbName)
  );
  const residualName =
    names.residualIndexName ??
    (residualFields.length
      ? names.generatedColumnName
        ? `${MANAGED_RESIDUAL_SEARCH_INDEX_PREFIX}${stableHash(names.indexName)}`
        : names.indexName
      : undefined);
  const residual =
    residualName && residualFields.length
      ? await inspectResidualSearchIndex(db, physical, residualName, residualFields, provider)
      : undefined;
  const staleReasons = [
    ...(document?.staleReasons ?? []),
    ...(residual?.present && !residual.owned ? ['residual:expression_or_provider_mismatch'] : []),
    ...(residual?.owned && !residual.ready ? ['residual:invalid_index'] : []),
  ];
  const ready =
    (!names.generatedColumnName || document?.state === 'ready') &&
    (!residualFields.length || residual?.ready === true);
  return {
    ...document,
    state: ready ? 'ready' : staleReasons.length ? 'stale' : 'missing',
    semantics: 'substring',
    provider: provider.provider,
    operatorClass: provider.operatorClass,
    staleReasons,
    ...(residualName
      ? { residualIndexName: residualName, residualReady: residual?.ready === true }
      : {}),
  };
};

const inspectSearchDocumentInventory = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: PhysicalTable,
  names: {
    readonly generatedColumnName: string;
    readonly indexName: string;
  },
  fields: readonly {
    readonly fieldDbName?: string;
    readonly textProjection?: SearchFieldTextProjection;
  }[],
  providerCapability: TableQuerySubstringSearchProviderCapability
): Promise<TableQuerySearchVectorInventory> => {
  const columnRows = await sql<{
    column_name: string;
    generation_expression: string | null;
    data_type: string;
    generated_kind: string;
    definition_marker: string | null;
  }>`
    SELECT
      a.attname AS column_name,
      pg_get_expr(ad.adbin, ad.adrelid) AS generation_expression,
      format_type(a.atttypid, a.atttypmod) AS data_type,
      a.attgenerated AS generated_kind,
      col_description(a.attrelid, a.attnum) AS definition_marker
    FROM pg_attribute a
    JOIN pg_class t ON t.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE n.nspname = ${physical.schema}
      AND t.relname = ${physical.tableName}
      AND a.attname = ${names.generatedColumnName}
      AND NOT a.attisdropped
    LIMIT 1
  `.execute(db);
  const indexRows = await sql<{
    index_name: string;
    valid: boolean;
    access_method: string;
    indexed_column: string | null;
    operator_class: string | null;
    operator_class_schema: string | null;
  }>`
    SELECT
      c.relname AS index_name,
      i.indisvalid AND i.indisready AS valid,
      am.amname AS access_method,
      indexed_attribute.attname AS indexed_column,
      opc.opcname AS operator_class,
      opn.nspname AS operator_class_schema
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_am am ON am.oid = c.relam
    LEFT JOIN pg_attribute indexed_attribute
      ON indexed_attribute.attrelid = i.indrelid
      AND indexed_attribute.attnum = i.indkey[0]
    LEFT JOIN pg_opclass opc ON opc.oid = i.indclass[0]
    LEFT JOIN pg_namespace opn ON opn.oid = opc.opcnamespace
    WHERE n.nspname = ${physical.schema}
      AND t.relname = ${physical.tableName}
      AND c.relname = ${names.indexName}
    LIMIT 1
  `.execute(db);

  const column = columnRows.rows[0];
  const index = indexRows.rows[0];
  const expectedExpression = buildSearchDocumentExpression(
    fields.filter((field): field is SearchDocumentExpressionField => Boolean(field.fieldDbName)),
    true
  );
  const staleReasons = collectSearchVectorStaleReasons(
    column,
    index,
    fields,
    names,
    expectedExpression,
    providerCapability
  );
  const state = resolveSearchVectorInventoryState(column, index, staleReasons);
  return {
    state,
    semantics: 'substring',
    provider: providerCapability.provider,
    operatorClass: providerCapability.operatorClass,
    existingGeneratedColumn: column?.column_name,
    existingIndexName: index?.index_name,
    existingIndexValid: index?.valid,
    staleReasons,
  };
};

type SearchDocumentCatalogColumn = {
  readonly generation_expression: string | null;
  readonly data_type: string;
  readonly generated_kind: string;
  readonly definition_marker: string | null;
};

type SearchDocumentCatalogIndex = {
  readonly valid: boolean;
  readonly access_method: string;
  readonly indexed_column: string | null;
  readonly operator_class: string | null;
  readonly operator_class_schema: string | null;
};

const collectSearchDocumentColumnStaleReasons = (
  column: SearchDocumentCatalogColumn | undefined,
  fields: readonly { readonly fieldDbName?: string }[],
  expectedExpression: string,
  providerCapability: TableQuerySubstringSearchProviderCapability
): string[] => {
  const staleReasons: string[] = [];
  if (column && column.data_type !== 'text') staleReasons.push('generated_column_type_mismatch');
  if (column && column.generated_kind !== 's') staleReasons.push('generated_column_not_stored');
  if (column?.generation_expression) {
    for (const field of fields) {
      if (!field.fieldDbName) continue;
      // pg_get_expr may deparse lowercase identifiers without quotes, but quoted
      // identifiers are still needed for mixed-case or special-character db names.
      // Match an identifier token so `fld_a` is not treated as present in `fld_addr`.
      if (!containsIdentifierToken(column.generation_expression, field.fieldDbName)) {
        staleReasons.push(`missing_field:${field.fieldDbName}`);
      }
    }
    const expectedMarker = buildSearchDocumentDefinitionMarker(
      expectedExpression,
      providerCapability
    );
    if (column.definition_marker !== expectedMarker) {
      staleReasons.push('generated_expression_mismatch');
    }
  }
  return staleReasons;
};

const collectSearchDocumentIndexStaleReasons = (
  index: SearchDocumentCatalogIndex | undefined,
  generatedColumnName: string,
  providerCapability: TableQuerySubstringSearchProviderCapability
): string[] => {
  const staleReasons: string[] = [];
  if (index && index.access_method !== 'gin') staleReasons.push('index_access_method_mismatch');
  if (index && index.indexed_column !== generatedColumnName) {
    staleReasons.push('index_column_mismatch');
  }
  if (index && index.operator_class !== providerCapability.operatorClass) {
    staleReasons.push('index_operator_class_mismatch');
  }
  if (
    index &&
    providerCapability.operatorClassSchema &&
    index.operator_class_schema !== providerCapability.operatorClassSchema
  ) {
    staleReasons.push('index_operator_class_schema_mismatch');
  }
  if (index && !index.valid) staleReasons.push('invalid_index');
  return staleReasons;
};

const collectSearchVectorStaleReasons = (
  column: SearchDocumentCatalogColumn | undefined,
  index: SearchDocumentCatalogIndex | undefined,
  fields: readonly { readonly fieldDbName?: string }[],
  names: { readonly generatedColumnName: string; readonly indexName: string },
  expectedExpression: string,
  providerCapability: TableQuerySubstringSearchProviderCapability
): string[] => [
  ...collectSearchDocumentColumnStaleReasons(
    column,
    fields,
    expectedExpression,
    providerCapability
  ),
  ...collectSearchDocumentIndexStaleReasons(index, names.generatedColumnName, providerCapability),
];

const containsIdentifierToken = (expression: string, identifier: string): boolean => {
  if (expression.includes(quoteIdentifier(identifier))) return true;
  const escapedIdentifier = escapeRegExp(identifier);
  return new RegExp(`(^|[^A-Za-z0-9_])${escapedIdentifier}([^A-Za-z0-9_]|$)`).test(expression);
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const resolveSearchVectorInventoryState = (
  column: unknown,
  index: { readonly valid: boolean } | undefined,
  staleReasons: readonly string[]
): TableQuerySearchVectorInventory['state'] => {
  if (staleReasons.length > 0) return index?.valid === false ? 'invalid' : 'stale';
  if (column && index?.valid) return 'ready';
  return 'missing';
};

type RowEstimate = {
  // Best-effort row count; 0 when unknown. Read `known` before trusting it.
  readonly rows: number;
  // false when the table was never analyzed (reltuples < 0 in PG >= 14), so the
  // large-table-rewrite guard must treat the size as potentially huge.
  readonly known: boolean;
};

const readRowEstimate = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: PhysicalTable
): Promise<RowEstimate> => {
  const result = await sql<{ reltuples: number | string | null }>`
    SELECT c.reltuples AS reltuples
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${physical.schema}
      AND c.relname = ${physical.tableName}
    LIMIT 1
  `.execute(db);
  const raw = Number(result.rows[0]?.reltuples ?? -1);
  if (!Number.isFinite(raw) || raw < 0) return { rows: 0, known: false };
  return { rows: raw, known: true };
};

const assertManagedSearchVectorNames = (
  columnName: string | null | undefined,
  indexName: string
): void => {
  if (
    columnName &&
    !columnName.startsWith(GENERATED_COLUMN_PREFIX) &&
    !columnName.startsWith(LEGACY_GENERATED_COLUMN_PREFIX)
  ) {
    throw new Error(
      `Refusing to manage generated column "${columnName}": search vector columns must start with "${GENERATED_COLUMN_PREFIX}"`
    );
  }
  if (!indexName.startsWith(INDEX_NAME_PREFIX) && !indexName.startsWith(LEGACY_INDEX_NAME_PREFIX)) {
    throw new Error(
      `Refusing to manage index "${indexName}": search vector indexes must start with "${INDEX_NAME_PREFIX}"`
    );
  }
};

export const buildSearchDocumentDefinitionMarker = (
  expression: string,
  providerCapability: Pick<
    TableQuerySubstringSearchProviderCapability,
    'provider' | 'operatorClass' | 'operatorClassSchema'
  >
): string =>
  `teable.table-query-ops.search-document:${SEARCH_DOCUMENT_DEFINITION_VERSION}:${stableHash(
    `${expression}:${providerCapability.provider}:${providerCapability.operatorClass}:${
      providerCapability.operatorClassSchema ?? ''
    }`
  )}`;

const qualifyOperatorClass = (
  providerCapability: TableQuerySubstringSearchProviderCapability
): string =>
  providerCapability.operatorClassSchema
    ? `${quoteIdentifier(providerCapability.operatorClassSchema)}.${quoteIdentifier(
        providerCapability.operatorClass
      )}`
    : quoteIdentifier(providerCapability.operatorClass);

const isHypopgGinUnsupported = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /gin/i.test(message) && /not supported/i.test(message);
};

const readTableSizeBytes = async (
  db: Kysely<UnknownPostgresDatabase>,
  physical: PhysicalTable
): Promise<number | undefined> => {
  const result = await sql<{ size_bytes: number | string | null }>`
    SELECT pg_total_relation_size(to_regclass(${makePhysicalTableSql(physical.schema, physical.tableName)})) AS size_bytes
  `.execute(db);
  const value = Number(result.rows[0]?.size_bytes);
  return Number.isFinite(value) ? value : undefined;
};

const readRealDdlSearchVectorBeforePlan = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
  }
): Promise<ExplainPlan> => {
  if (!input.fields.length) {
    throw new Error('Real-DDL search vector validation has no indexable search fields');
  }
  if (!input.searchProbe?.trim()) {
    throw new Error('Real-DDL search vector validation requires a searchProbe');
  }
  return explainSearchBefore(db, input);
};

const validateRealDdlSearchVectorPlan = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly providerCapability: TableQuerySubstringSearchProviderCapability;
    readonly beforePlan?: ExplainPlan;
    readonly searchProbe?: string;
    readonly noSearchableTextValidation?: boolean;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly generatedColumnName?: string;
    readonly indexName: string;
    readonly residualIndexName?: string;
  }
): Promise<TableQuerySearchVectorPlanEvidence> => {
  try {
    if (!input.beforePlan) {
      return { explainStatus: 'skipped', explainReason: 'before_plan_missing' };
    }
    const after = await explainGeneratedSearchVectorColumn(db, input);
    const semanticsCompatible = await validateSubstringResultCompatibility(db, input);
    return {
      explainStatus: 'validated',
      explainMethod: 'real_index',
      explainReason: input.noSearchableTextValidation
        ? 'real_ddl_empty_search_exact_results_validated_performance_not_measured'
        : 'real_ddl_plan_validated',
      costBefore: input.beforePlan.totalCost,
      costAfter: after.totalCost,
      costDeltaPct: explainCostDeltaPct(input.beforePlan.totalCost, after.totalCost),
      planNodeBefore: input.beforePlan.nodeType,
      planNodeAfter: after.nodeType,
      usesCandidateIndex: [input.indexName, input.residualIndexName].some(
        (name) => name && JSON.stringify(after.rawPlan).includes(`"${name}"`)
      ),
      semanticsCompatible,
      sqlDetails: buildSearchVectorGeneratedColumnSqlDetails(input),
    };
  } catch (error) {
    return {
      explainStatus: 'failed',
      explainReason: error instanceof Error ? error.message : String(error),
    };
  }
};

const assertRealDdlPlanEvidenceReady = (
  evidence: TableQuerySearchVectorPlanEvidence | undefined,
  indexName: string,
  requirePlanImprovement: boolean
): void => {
  if (!evidence) {
    throw new Error('Real-DDL search vector validation did not return plan evidence');
  }
  if (evidence.explainStatus !== 'validated') {
    throw new Error(
      `Real-DDL search vector validation did not produce a validated plan (${evidence.explainReason ?? evidence.explainStatus})`
    );
  }
  if (evidence.explainMethod !== 'real_index') {
    throw new Error(
      `Real-DDL search vector validation used unexpected method ${evidence.explainMethod ?? 'unknown'}`
    );
  }
  if (evidence.semanticsCompatible !== true) {
    throw new Error('Real-DDL substring search validation did not preserve ILIKE results');
  }
  if (!requirePlanImprovement) return;
  if (!evidence.usesCandidateIndex) {
    throw new Error(`Real-DDL search vector validation did not use index ${indexName}`);
  }
  if (
    typeof evidence.costDeltaPct !== 'number' ||
    !Number.isFinite(evidence.costDeltaPct) ||
    evidence.costDeltaPct >= 0
  ) {
    throw new Error(
      `Real-DDL search vector validation did not improve plan cost (${evidence.costBefore ?? 'unknown'} -> ${evidence.costAfter ?? 'unknown'})`
    );
  }
};

const explainSearchBefore = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
  }
): Promise<ExplainPlan> => {
  const where = buildIlikeWhere(input.fields, input.searchProbe ?? '');
  const rows = await sql<ExplainRow>`
    EXPLAIN (FORMAT JSON)
    SELECT 1
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${where}
    LIMIT 100
  `.execute(db);
  return parseExplainPlan(rows.rows[0]?.['QUERY PLAN']);
};

const buildSearchVectorExpressionSqlDetails = (input: {
  readonly physical: PhysicalTable;
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly fields: readonly IncludedSearchVectorField[];
  readonly searchProbe?: string;
}): TableQuerySearchVectorSqlDetails => ({
  beforeSql: buildBeforeSearchSql(input),
  afterSql: buildExpressionSearchSql(input),
  searchProbeLengthBucket: lengthBucket(input.searchProbe),
  placeholders: {
    likePattern: ':search_probe_like_pattern',
    tsquery: ':search_probe',
  },
  redaction: 'search_probe_parameterized',
});

const buildScopedSearchVectorSqlDetails = (input: {
  readonly physical: PhysicalTable;
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly fields: readonly IncludedSearchVectorField[];
  readonly searchProbe?: string;
  readonly globalGeneratedColumnName: string;
}): TableQuerySearchVectorSqlDetails => {
  const scopedSql = buildScopedSearchSql(input);
  return {
    beforeSql: scopedSql,
    afterSql: scopedSql,
    searchProbeLengthBucket: lengthBucket(input.searchProbe),
    placeholders: {
      likePattern: ':search_probe_like_pattern',
      tsquery: ':search_probe',
    },
    redaction: 'search_probe_parameterized',
  };
};

const buildSearchVectorGeneratedColumnSqlDetails = (input: {
  readonly physical: PhysicalTable;
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly fields: readonly IncludedSearchVectorField[];
  readonly searchProbe?: string;
  readonly generatedColumnName?: string;
}): TableQuerySearchVectorSqlDetails => ({
  beforeSql: buildBeforeSearchSql(input),
  afterSql: buildGeneratedColumnSearchSql(input),
  searchProbeLengthBucket: lengthBucket(input.searchProbe),
  placeholders: {
    likePattern: ':search_probe_like_pattern',
    tsquery: ':search_probe',
  },
  redaction: 'search_probe_parameterized',
});

const buildBeforeSearchSql = (input: {
  readonly physical: PhysicalTable;
  readonly fields: readonly IncludedSearchVectorField[];
}): string => {
  const conditions = input.fields
    .map(
      (field) =>
        String.raw`${buildFieldProjectionSql(field, 't')} ILIKE :search_probe_like_pattern ESCAPE '\\'`
    )
    .join(' OR ');
  return [
    'EXPLAIN (FORMAT JSON)',
    'SELECT 1',
    `FROM ${makePhysicalTableSql(input.physical.schema, input.physical.tableName)} AS ${quoteIdentifier(
      't'
    )}`,
    `WHERE ${conditions || 'false'}`,
    'LIMIT 100',
  ].join('\n');
};

const buildExpressionSearchSql = (input: {
  readonly physical: PhysicalTable;
  readonly fields: readonly IncludedSearchVectorField[];
}): string =>
  buildSubstringSearchSql(input, buildSearchDocumentExpressionWithAlias(input.fields, 't'));

const buildGeneratedColumnSearchSql = (input: {
  readonly physical: PhysicalTable;
  readonly fields: readonly IncludedSearchVectorField[];
  readonly generatedColumnName?: string;
}): string =>
  [
    'EXPLAIN (FORMAT JSON)',
    'SELECT 1',
    `FROM ${makePhysicalTableSql(input.physical.schema, input.physical.tableName)} AS "t"`,
    `WHERE (${buildServingSearchExpression(input)
      .map((expression) => `${expression} LIKE lower(:search_probe_like_pattern) ESCAPE '\\\\'`)
      .join(' OR ')})`,
    `AND (${buildBeforeSearchConditionsSql(input.fields)})`,
    'LIMIT 100',
  ].join('\n');

const buildScopedSearchSql = (input: {
  readonly physical: PhysicalTable;
  readonly fields: readonly IncludedSearchVectorField[];
  readonly globalGeneratedColumnName: string;
}): string => {
  const exactConditions = buildBeforeSearchConditionsSql(input.fields);
  return [
    'EXPLAIN (FORMAT JSON)',
    'SELECT 1',
    `FROM ${makePhysicalTableSql(input.physical.schema, input.physical.tableName)} AS ${quoteIdentifier(
      't'
    )}`,
    `WHERE ${quoteIdentifier('t')}.${quoteIdentifier(
      input.globalGeneratedColumnName
    )} LIKE lower(:search_probe_like_pattern) ESCAPE '\\\\'`,
    `  AND ${buildSearchDocumentExpressionWithAlias(
      input.fields,
      't'
    )} LIKE lower(:search_probe_like_pattern) ESCAPE '\\\\'`,
    `  AND (${exactConditions})`,
    'LIMIT 100',
  ].join('\n');
};

const buildSubstringSearchSql = (
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
  },
  documentExpression: string
): string => {
  const exactConditions = buildBeforeSearchConditionsSql(input.fields);
  return [
    'EXPLAIN (FORMAT JSON)',
    'SELECT 1',
    `FROM ${makePhysicalTableSql(input.physical.schema, input.physical.tableName)} AS ${quoteIdentifier(
      't'
    )}`,
    String.raw`WHERE ${documentExpression} LIKE lower(:search_probe_like_pattern) ESCAPE '\\'`,
    `  AND (${exactConditions})`,
    'LIMIT 100',
  ].join('\n');
};

const buildBeforeSearchConditionsSql = (fields: readonly IncludedSearchVectorField[]): string =>
  fields
    .map(
      (field) =>
        String.raw`${buildFieldProjectionSql(field, 't')} ILIKE :search_probe_like_pattern ESCAPE '\\'`
    )
    .join(' OR ') || 'false';

const buildOptimizedSubstringWhere = (input: {
  readonly fields: readonly IncludedSearchVectorField[];
  readonly searchProbe?: string;
  readonly documentExpression: string;
}): ReturnType<typeof sql> => {
  const pattern = `%${escapeLikeWildcards(input.searchProbe ?? '')}%`;
  const exactWhere = buildIlikeWhere(input.fields, input.searchProbe ?? '');
  return sql`${sql.raw(input.documentExpression)} LIKE lower(${pattern}) ESCAPE '\\' AND (${exactWhere})`;
};

const buildServingSearchExpression = (input: {
  readonly fields: readonly IncludedSearchVectorField[];
  readonly generatedColumnName?: string;
}): string[] => {
  const residual = input.fields.filter((field) => field.storage === 'residual');
  return [
    ...(input.generatedColumnName
      ? [`${quoteIdentifier('t')}.${quoteIdentifier(input.generatedColumnName)}`]
      : []),
    ...(residual.length ? [buildIndexedSearchExpression(residual, 't')] : []),
  ];
};

const buildServingSubstringWhere = (input: {
  readonly fields: readonly IncludedSearchVectorField[];
  readonly generatedColumnName?: string;
  readonly searchProbe?: string;
}): ReturnType<typeof sql> => {
  const pattern = `%${escapeLikeWildcards(input.searchProbe ?? '')}%`;
  const prefilters = buildServingSearchExpression(input).map(
    (expression) => sql`${sql.raw(expression)} LIKE lower(${pattern}) ESCAPE '\\'`
  );
  return sql`(${sql.join(prefilters, sql` OR `)}) AND (${buildIlikeWhere(input.fields, input.searchProbe ?? '')})`;
};

const explainGeneratedSearchVectorColumn = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
    readonly generatedColumnName?: string;
  }
): Promise<ExplainPlan> => {
  const where = buildServingSubstringWhere(input);
  const rows = await sql<ExplainRow>`
    EXPLAIN (FORMAT JSON)
    SELECT 1
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${where}
    LIMIT 100
  `.execute(db);
  return parseExplainPlan(rows.rows[0]?.['QUERY PLAN']);
};

const explainSearchAfter = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
  }
): Promise<ExplainPlan> => {
  const where = buildOptimizedSubstringWhere({
    fields: input.fields,
    searchProbe: input.searchProbe,
    documentExpression: buildSearchDocumentExpressionWithAlias(input.fields, 't'),
  });
  const rows = await sql<ExplainRow>`
    EXPLAIN (FORMAT JSON)
    SELECT 1
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${where}
    LIMIT 100
  `.execute(db);
  return parseExplainPlan(rows.rows[0]?.['QUERY PLAN']);
};

const explainScopedSearch = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
    readonly globalGeneratedColumnName: string;
  }
): Promise<ExplainPlan> => {
  const pattern = `%${escapeLikeWildcards(input.searchProbe ?? '')}%`;
  const exactWhere = buildIlikeWhere(input.fields, input.searchProbe ?? '');
  const scopedExpression = buildSearchDocumentExpressionWithAlias(input.fields, 't');
  const rows = await sql<ExplainRow>`
    EXPLAIN (FORMAT JSON)
    SELECT 1
    FROM ${sql.raw(makePhysicalTableSql(input.physical.schema, input.physical.tableName))} AS ${sql.raw(quoteIdentifier('t'))}
    WHERE ${sql.raw(`${quoteIdentifier('t')}.${quoteIdentifier(input.globalGeneratedColumnName)}`)} LIKE lower(${pattern}) ESCAPE '\\'
      AND ${sql.raw(scopedExpression)} LIKE lower(${pattern}) ESCAPE '\\'
      AND (${exactWhere})
    LIMIT 100
  `.execute(db);
  return parseExplainPlan(rows.rows[0]?.['QUERY PLAN']);
};

const validateSubstringResultCompatibility = async (
  db: Kysely<UnknownPostgresDatabase>,
  input: {
    readonly physical: PhysicalTable;
    readonly fields: readonly IncludedSearchVectorField[];
    readonly searchProbe?: string;
    readonly generatedColumnName?: string;
  }
): Promise<boolean> => {
  const baseline = buildIlikeWhere(input.fields, input.searchProbe ?? '');
  const optimized = buildServingSubstringWhere(input);
  const tableSql = makePhysicalTableSql(input.physical.schema, input.physical.tableName);
  const result = await sql<{ compatible: boolean }>`
    SELECT NOT EXISTS (
      (SELECT ctid FROM ${sql.raw(tableSql)} AS ${sql.raw(quoteIdentifier('t'))} WHERE ${baseline}
       EXCEPT
       SELECT ctid FROM ${sql.raw(tableSql)} AS ${sql.raw(quoteIdentifier('t'))} WHERE ${optimized})
      UNION ALL
      (SELECT ctid FROM ${sql.raw(tableSql)} AS ${sql.raw(quoteIdentifier('t'))} WHERE ${optimized}
       EXCEPT
       SELECT ctid FROM ${sql.raw(tableSql)} AS ${sql.raw(quoteIdentifier('t'))} WHERE ${baseline})
    ) AS compatible
  `.execute(db);
  return Boolean(result.rows[0]?.compatible);
};

const buildHypotheticalSearchVectorIndexStatement = (input: {
  readonly physical: PhysicalTable;
  readonly providerCapability: TableQuerySubstringSearchProviderCapability;
  readonly fields: readonly IncludedSearchVectorField[];
}): string => {
  const expression = buildSearchDocumentExpression(input.fields);
  return `CREATE INDEX ON ${makePhysicalTableSql(
    input.physical.schema,
    input.physical.tableName
  )} USING gin ((${expression}) ${qualifyOperatorClass(input.providerCapability)})`;
};

const readHypopgSchema = async (
  db: Kysely<UnknownPostgresDatabase>
): Promise<string | undefined> => {
  const result = await sql<{ schema_name: string }>`
    SELECT n.nspname AS schema_name
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'hypopg_create_index'
    LIMIT 1
  `.execute(db);
  return result.rows[0]?.schema_name;
};

const resetHypopg = async (db: Kysely<UnknownPostgresDatabase>, schema: string): Promise<void> => {
  await sql`SELECT ${sql.raw(quoteIdentifier(schema))}.hypopg_reset()`.execute(db);
};

const parseExplainPlan = (value: unknown): ExplainPlan => {
  const root = Array.isArray(value) ? value[0] : value;
  const plan = root && typeof root === 'object' ? (root as { Plan?: unknown }).Plan : undefined;
  if (!plan || typeof plan !== 'object') {
    return { rawPlan: value };
  }
  const typed = plan as Record<string, unknown>;
  return {
    startupCost: toNumber(typed['Startup Cost']),
    totalCost: toNumber(typed['Total Cost']),
    nodeType: typeof typed['Node Type'] === 'string' ? typed['Node Type'] : undefined,
    indexName: findFirstIndexName(plan),
    rawPlan: value,
  };
};

const findFirstIndexName = (value: unknown): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstIndexName(item);
      if (found) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record['Index Name'] === 'string') return record['Index Name'];
  for (const child of Object.values(record)) {
    const found = findFirstIndexName(child);
    if (found) return found;
  }
  return undefined;
};

const planReferencesHypotheticalIndex = (value: unknown): boolean => {
  if (typeof value === 'string') return value.includes('<') && value.includes('>');
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(planReferencesHypotheticalIndex);
  return Object.values(value as Record<string, unknown>).some(planReferencesHypotheticalIndex);
};

const explainCostDeltaPct = (
  before: number | undefined,
  after: number | undefined
): number | undefined => {
  if (typeof before !== 'number' || typeof after !== 'number' || before <= 0) return undefined;
  return ((after - before) / before) * 100;
};

const chooseNextAction = (input: {
  readonly inventory: TableQuerySearchVectorInventory;
  readonly planEvidence: TableQuerySearchVectorPlanEvidence;
  readonly coveredFieldCount: number;
}): TableQuerySearchVectorNextAction => {
  if (input.coveredFieldCount === 0) return 'manual_investigation';
  if (input.inventory.state === 'ready') return 'no_index_change';
  const evidence = input.planEvidence;
  if (evidence.explainStatus !== 'validated') return 'needs_plan_validation';
  if (evidence.explainMethod !== 'hypothetical_index') return 'needs_plan_validation';
  if (!evidence.usesCandidateIndex) return 'candidate_not_recommended';
  if (
    typeof evidence.costDeltaPct !== 'number' ||
    evidence.costDeltaPct > -MIN_RECOMMENDED_COST_IMPROVEMENT_PCT
  ) {
    return 'candidate_not_recommended';
  }
  return 'ready_for_confirmation';
};

export const chooseScopedExpressionNextAction = (
  evidence: TableQuerySearchVectorPlanEvidence
): TableQuerySearchVectorNextAction => {
  if (evidence.explainStatus !== 'validated') return 'needs_plan_validation';
  if (evidence.explainMethod !== 'hypothetical_index') return 'needs_plan_validation';
  if (!evidence.usesCandidateIndex) return 'candidate_not_recommended';
  if (
    typeof evidence.costDeltaPct !== 'number' ||
    evidence.costDeltaPct > -MIN_RECOMMENDED_COST_IMPROVEMENT_PCT
  ) {
    return 'candidate_not_recommended';
  }
  return 'ready_for_confirmation';
};

const splitPhysicalName = (
  dbTableName: string,
  defaultSchema: string
): { readonly schema: string; readonly tableName: string } => {
  const dotIndex = dbTableName.indexOf('.');
  if (dotIndex === -1) {
    return { schema: defaultSchema, tableName: dbTableName };
  }
  return {
    schema: dbTableName.slice(0, dotIndex),
    tableName: dbTableName.slice(dotIndex + 1),
  };
};

const toNumber = (value: unknown): number | undefined => {
  const numberValue = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numberValue) ? numberValue : undefined;
};

const quoteLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const escapeLikeWildcards = (input: string): string =>
  input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');

const stableHash = (input: string): string => {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0; // NOSONAR typescript:S7758 -- the hash is defined over UTF-16 code units; switching to code points would change persisted/compared values
  }
  return hash.toString(16).padStart(8, '0');
};

const sameSortedValues = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort((a, b) => Number(a > b) - Number(a < b));
  const sortedRight = [...right].sort((a, b) => Number(a > b) - Number(a < b));
  return sortedLeft.every((value, index) => value === sortedRight[index]);
};
