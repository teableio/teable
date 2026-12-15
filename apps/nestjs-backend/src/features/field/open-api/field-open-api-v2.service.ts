/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable sonarjs/cognitive-complexity */
import { Inject, Injectable, HttpException, HttpStatus, Optional } from '@nestjs/common';
import {
  checkFieldNotNullValidationEnabled,
  checkFieldUniqueValidationEnabled,
  CellValueType,
  DbFieldType,
  FieldKeyType,
  FieldType,
  generateFieldId,
  getDefaultFormatting,
  getDbFieldType,
  getFieldOptionKeys,
  HttpErrorCode,
  type IConvertFieldRo,
  type IFieldRo,
  type IFieldVo,
  type IGetFieldsQuery,
  type IOtOperation,
  type ISnapshotBase,
  type IUpdateFieldRo,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IDuplicateFieldRo,
  IGetViewFilterLinkRecordsVo,
  IPlanFieldConvertVo,
  IPlanFieldVo,
} from '@teable/openapi';
import { getViewFilterLinkRecordsVoSchema } from '@teable/openapi';
import {
  conditionalRiskSourceTableId,
  isFieldRiskCandidate,
  v2RecordRepositoryPostgresTokens,
  type ComputedFieldBackfillService,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  mapDomainErrorToHttpError,
  mapDomainErrorToHttpStatus,
  mapFieldToDto,
} from '@teable/v2-contract-http';
import {
  executeDeleteFieldEndpoint,
  executeDuplicateFieldEndpoint,
  executeUpdateFieldEndpoint,
  executeUpdateRecordEndpoint,
  executeUpdateRecordsEndpoint,
} from '@teable/v2-contract-http-implementation/handlers';
import {
  ConditionalLookupField,
  type ConditionalRollupField,
  CreateFieldCommand,
  type CreateFieldResult,
  CreateFieldsCommand,
  type CreateFieldsResult,
  DeleteFieldsCommand,
  DbTableName,
  domainError,
  type DomainError,
  type FieldConversionPreparation,
  type FieldConversionPreparationService,
  type IForeignTableLoaderService,
  type ITableRecordAggregationQueryRepository,
  type Field,
  FieldId,
  GetFieldFilterLinkRecordsQuery,
  GetFieldSnapshotsQuery,
  type GetFieldSnapshotsResult,
  type GetViewFilterLinkRecordsResult,
  type ICommandBus,
  type IExecutionContext,
  type IQueryBus,
  type ISpan,
  type ITracer,
  extractLookupDisplayOptionsPatch,
  LinkFieldConfig,
  LinkRelationship,
  ListFieldsQuery,
  type ListFieldsResult,
  ListTableRecordsQuery,
  type ListTableRecordsResult,
  LOOKUP_DISPLAY_OPTION_KEYS,
  stripLookupFormulaExecutableOptions,
  parseTableFieldSpec,
  RecordQueryOperationKind,
  type RecordQueryPluginRunner,
  resolveTableFieldInputName,
  TableId,
  TableRecordAggregation,
  type Table,
  type TableQueryService,
  TeableSpanAttributes,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { instanceToPlain } from 'class-transformer';
import { ClsService } from 'nestjs-cls';
import { err, ok, type Result } from 'neverthrow';
import { IThresholdConfig, ThresholdConfig } from '../../../configs/threshold.config';
import { CustomHttpException, getDefaultCodeByStatus } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { isNotHiddenField } from '../../../utils/is-not-hidden-field';
import { PermissionService } from '../../auth/permission.service';
import { FieldCacheService } from '../../field-cache/field-cache.service';
import { FieldPeriodicRefreshStateService } from '../../field-periodic-refresh/field-periodic-refresh-state.service';
import { FieldReferenceAdmissionService } from '../../field-reference-admission/field-reference-admission.service';
import { TableIndexService } from '../../table-index/table-index.service';
import { V2ContainerService } from '../../v2/v2-container.service';
import { V2ExecutionContextFactory } from '../../v2/v2-execution-context.factory';
import { throwV2Error } from '../../v2/v2-http-error';

const internalServerError = 'Internal server error';

type IPlanComputationRiskChecks = Pick<IPlanFieldVo, 'computationRisk' | 'riskAssessmentFailed'>;

// eslint-disable-next-line @typescript-eslint/naming-convention
type ConvertFieldExecutionOptions = {
  suppressWindowId?: boolean;
  undoRedoMode?: 'undo' | 'redo' | 'normal';
};

type CreateFieldsExecutionOptions = NonNullable<
  Parameters<typeof CreateFieldsCommand.create>[1]
> & {
  recordUndo?: boolean;
};

type IPreparedLegacyCreateField = {
  v2Field: Record<string, unknown>;
  hasAiConfig: boolean;
  nextAiConfig: IFieldVo['aiConfig'] | undefined;
};

type IFieldDtoMap = ReadonlyMap<string, Record<string, unknown>>;
type ILookupFieldLoader = (tableId: string, fieldId: string) => Promise<IFieldDtoMap>;

const fieldOpenApiV2Component = 'service';

const withV2Span = async <T>(
  context: IExecutionContext | undefined,
  operation: string,
  callback: () => Promise<T>,
  attributes: Record<string, string | number | boolean> = {}
): Promise<T> => {
  const tracer = context?.tracer;
  let span: ISpan | undefined;
  try {
    span = tracer?.startSpan(`teable.FieldOpenApiV2Service.${operation}`, {
      [TeableSpanAttributes.VERSION]: 'v2',
      [TeableSpanAttributes.COMPONENT]: fieldOpenApiV2Component,
      [TeableSpanAttributes.HANDLER]: 'FieldOpenApiV2Service',
      [TeableSpanAttributes.OPERATION]: `FieldOpenApiV2Service.${operation}`,
      ...attributes,
    });
  } catch {
    span = undefined;
  }

  if (!span || !tracer) {
    return callback();
  }

  return tracer.withSpan(span, async () => {
    try {
      return await callback();
    } catch (error) {
      span.recordError(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      span.end();
    }
  });
};

const withTracerSpan = async <T>(
  tracer: ITracer | undefined,
  operation: string,
  callback: () => Promise<T>,
  attributes: Record<string, string | number | boolean> = {}
): Promise<T> => {
  let span: ISpan | undefined;
  try {
    span = tracer?.startSpan(`teable.FieldOpenApiV2Service.${operation}`, {
      [TeableSpanAttributes.VERSION]: 'v2',
      [TeableSpanAttributes.COMPONENT]: fieldOpenApiV2Component,
      [TeableSpanAttributes.HANDLER]: 'FieldOpenApiV2Service',
      [TeableSpanAttributes.OPERATION]: `FieldOpenApiV2Service.${operation}`,
      ...attributes,
    });
  } catch {
    span = undefined;
  }

  if (!span || !tracer) {
    return callback();
  }

  return tracer.withSpan(span, async () => {
    try {
      return await callback();
    } catch (error) {
      span.recordError(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      span.end();
    }
  });
};

const getTableIdText = (table: Table): string | undefined => {
  try {
    return table.id().toString();
  } catch {
    return undefined;
  }
};

@Injectable()
export class FieldOpenApiV2Service {
  constructor(
    @Inject(V2ContainerService)
    private readonly v2ContainerService: V2ContainerService,
    private readonly v2ContextFactory: V2ExecutionContextFactory,
    private readonly fieldCacheService: FieldCacheService,
    private readonly cls: ClsService<IClsStore>,
    private readonly fieldReferenceAdmission: FieldReferenceAdmissionService,
    private readonly prismaService: PrismaService,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig,
    @Optional()
    @Inject(TableIndexService)
    private readonly tableIndexService?: TableIndexService,
    @Optional()
    private readonly fieldPeriodicRefreshStateService?: FieldPeriodicRefreshStateService,
    @Optional()
    private readonly permissionService?: PermissionService
  ) {}

  /**
   * Field plan endpoints run no command, so they check reference admission here.
   * The executing paths (create / update / convert) are covered by
   * `CrossBaseLinkAccessFieldOperationPlugin`.
   *
   * Every foreign table the field references must be in the same space; one it
   * did not reference before (`currentField` on convert) must also be readable
   * by the caller when it is in another base.
   */
  private async assertCrossSpaceForV2Field(
    tableId: string,
    v2Field: Record<string, unknown>,
    currentField?: Record<string, unknown>
  ): Promise<void> {
    const readForeignTableId = (raw: unknown): string | undefined => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const value = (raw as Record<string, unknown>).foreignTableId;
      return typeof value === 'string' ? value : undefined;
    };
    const foreignTableIdsOf = (field: Record<string, unknown> | undefined) =>
      field
        ? [
            readForeignTableId(field.options),
            readForeignTableId(field.config),
            readForeignTableId(field.lookupOptions),
          ].filter((x): x is string => Boolean(x))
        : [];
    const current = new Set(foreignTableIdsOf(currentField));
    for (const foreignTableId of new Set(foreignTableIdsOf(v2Field))) {
      if (current.has(foreignTableId)) {
        await this.fieldReferenceAdmission.assertSameSpaceLinkTarget(tableId, foreignTableId);
      } else {
        await this.fieldReferenceAdmission.assertNewForeignTableAllowed(tableId, foreignTableId);
      }
    }
  }

  /**
   * The space invariant must hold before the v2 update command builds its
   * specs: a cross-space target is not in the loaded foreign tables, so the
   * spec merge fails with a generic invalid-config error and the field plugin
   * (which owns the foreign read check) only runs after the specs. Keep the
   * localized cross-space rejection on the executing update/convert paths.
   */
  async assertSameSpaceForV2FieldPatch(
    tableId: string,
    v2Field: Record<string, unknown>
  ): Promise<void> {
    const foreignTableIds = new Set<string>();
    for (const raw of [v2Field.options, v2Field.config, v2Field.lookupOptions]) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        continue;
      }
      const foreignTableId: unknown = Reflect.get(raw, 'foreignTableId');
      if (typeof foreignTableId === 'string') {
        foreignTableIds.add(foreignTableId);
      }
    }
    for (const foreignTableId of foreignTableIds) {
      await this.fieldReferenceAdmission.assertSameSpaceLinkTarget(tableId, foreignTableId);
    }
  }

  private stripUndefinedDeep(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.stripUndefinedDeep(item));
    }

    if (!value || typeof value !== 'object') {
      return value;
    }

    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (nested === undefined) {
        continue;
      }
      result[key] = this.stripUndefinedDeep(nested);
    }

    return result;
  }

  private invalidateFieldLoader(tableIds: ReadonlyArray<string>) {
    const ids = Array.from(
      new Set(tableIds.filter((id) => typeof id === 'string' && id.length > 0))
    );
    if (!ids.length) return;
    this.fieldCacheService.invalidateTables(ids);
  }

  async getFilterLinkRecords(
    tableId: string,
    fieldId: string
  ): Promise<IGetViewFilterLinkRecordsVo> {
    // The route only checks the host table; reading a cross-base foreign table
    // through its link/conditionalRollup options needs read access there too.
    const foreignTableId = await this.getFilterLinkForeignTableId(tableId, fieldId);
    if (foreignTableId) {
      await this.fieldReferenceAdmission.assertForeignTableReadable(tableId, foreignTableId);
    }
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const context = await this.v2ContextFactory.createContext(container);
    const queryResult = GetFieldFilterLinkRecordsQuery.create({ tableId, fieldId });
    if (queryResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(queryResult.error),
        mapDomainErrorToHttpStatus(queryResult.error)
      );
    }

    const result = await queryBus.execute<
      GetFieldFilterLinkRecordsQuery,
      GetViewFilterLinkRecordsResult
    >(context, queryResult.value);
    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }

    const parsed = getViewFilterLinkRecordsVoSchema.safeParse(result.value.groups);
    if (!parsed.success) {
      throwV2Error(
        {
          code: 'internal_server_error',
          message: internalServerError,
          details: { issues: parsed.error.issues },
        },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
    if (!foreignTableId) {
      return parsed.data;
    }
    // The foreign table's own link fields may reach into yet another base.
    const readableTableIds = await this.fieldReferenceAdmission.readableForeignTableIds(
      foreignTableId,
      parsed.data.map((group) => group.tableId)
    );
    return parsed.data.filter((group) => readableTableIds.has(group.tableId));
  }

  /** The foreignTableId a link / conditionalRollup field reads from, if any. */
  private async getFilterLinkForeignTableId(
    tableId: string,
    fieldId: string
  ): Promise<string | undefined> {
    const field = await this.prismaService.field.findFirst({
      where: { id: fieldId, tableId, deletedTime: null },
      select: { options: true },
    });
    if (!field?.options) {
      return undefined;
    }
    try {
      const options = JSON.parse(field.options) as { foreignTableId?: unknown };
      return typeof options.foreignTableId === 'string' ? options.foreignTableId : undefined;
    } catch {
      return undefined;
    }
  }

  private normalizeFieldVo(field: unknown): IFieldVo {
    const vo = instanceToPlain(field, { excludePrefixes: ['_'] }) as IFieldVo;
    const raw = vo as Record<string, unknown>;

    // Translate v2 conditionalRollup DTO to v1 API format.
    // v2 stores config separately: { options: { expression, formatting, ... }, config: { foreignTableId, lookupFieldId, condition: { filter, sort, limit } } }
    // v1 expects a flat options: { expression, formatting, filter, foreignTableId, lookupFieldId, sort, limit }
    if (raw.type === 'conditionalRollup') {
      const config = raw.config as Record<string, unknown> | undefined;
      if (config) {
        const condition = config.condition as Record<string, unknown> | undefined;
        const opts =
          raw.options && typeof raw.options === 'object' && !Array.isArray(raw.options)
            ? { ...(raw.options as Record<string, unknown>) }
            : {};
        if (config.baseId != null) opts.baseId = config.baseId;
        if (config.foreignTableId != null) opts.foreignTableId = config.foreignTableId;
        if (config.lookupFieldId != null) opts.lookupFieldId = config.lookupFieldId;
        if (condition) {
          if (condition.filter !== undefined) opts.filter = condition.filter;
          if (condition.sort !== undefined) opts.sort = condition.sort;
          if (condition.limit !== undefined) opts.limit = condition.limit;
        }
        raw.options = opts;
        delete raw.config;
      }
    }

    // Translate the flattened conditional-lookup DTO shape produced by
    // mapFieldToDto ({ type: innerType, isLookup, conditionalLookupOptions })
    // to the v1 API format ({ isConditionalLookup, lookupOptions }).
    if (raw.conditionalLookupOptions && typeof raw.conditionalLookupOptions === 'object') {
      const conditionalOptions = raw.conditionalLookupOptions as Record<string, unknown>;
      const condition = conditionalOptions.condition as Record<string, unknown> | undefined;
      const lookupOptions: Record<string, unknown> = {};
      if (conditionalOptions.baseId != null) lookupOptions.baseId = conditionalOptions.baseId;
      if (conditionalOptions.isUnique !== undefined)
        lookupOptions.isUnique = conditionalOptions.isUnique;
      if (conditionalOptions.foreignTableId != null)
        lookupOptions.foreignTableId = conditionalOptions.foreignTableId;
      if (conditionalOptions.lookupFieldId != null)
        lookupOptions.lookupFieldId = conditionalOptions.lookupFieldId;
      if (condition) {
        if (condition.filter !== undefined) lookupOptions.filter = condition.filter;
        if (condition.sort !== undefined) lookupOptions.sort = condition.sort;
        if (condition.limit !== undefined) lookupOptions.limit = condition.limit;
      }
      vo.isLookup = true;
      vo.isConditionalLookup = true;
      raw.lookupOptions = lookupOptions;
      delete raw.conditionalLookupOptions;
    }

    // Translate v2 conditionalLookup DTO to v1 API format.
    // v2 stores: { type: 'conditionalLookup', options: { foreignTableId, lookupFieldId, condition }, innerType, innerOptions }
    // v1 expects: { type: innerType, isLookup: true, isConditionalLookup: true, lookupOptions: { foreignTableId, lookupFieldId, filter, sort, limit }, options: innerOptions }
    if (raw.type === 'conditionalLookup') {
      vo.isLookup = true;
      vo.isConditionalLookup = true;
      const v2Options = raw.options as Record<string, unknown> | undefined;
      const innerType = raw.innerType as string | undefined;
      const innerOptions = raw.innerOptions;

      // Build v1 lookupOptions from v2 conditional lookup options
      if (v2Options) {
        const condition = v2Options.condition as Record<string, unknown> | undefined;
        const lookupOptions: Record<string, unknown> = {};
        if (v2Options.baseId != null) lookupOptions.baseId = v2Options.baseId;
        if (v2Options.isUnique !== undefined) lookupOptions.isUnique = v2Options.isUnique;
        if (v2Options.foreignTableId != null)
          lookupOptions.foreignTableId = v2Options.foreignTableId;
        if (v2Options.lookupFieldId != null) lookupOptions.lookupFieldId = v2Options.lookupFieldId;
        if (condition) {
          if (condition.filter !== undefined) lookupOptions.filter = condition.filter;
          if (condition.sort !== undefined) lookupOptions.sort = condition.sort;
          if (condition.limit !== undefined) lookupOptions.limit = condition.limit;
        }
        raw.lookupOptions = lookupOptions;
      }

      // Set the type to the inner field type (e.g., 'singleSelect', 'singleLineText', 'number')
      if (innerType) {
        raw.type = innerType;
      }

      // Set options to the inner field options (e.g., {choices: [...]}, {}, {formatting: {...}})
      raw.options = innerOptions ?? {};

      // Clean up v2-specific fields
      delete raw.innerType;
      delete raw.innerOptions;
    }

    if (raw.type === FieldType.Rollup) {
      const config = raw.config as Record<string, unknown> | undefined;
      if (config) {
        const lookupOptions =
          raw.lookupOptions &&
          typeof raw.lookupOptions === 'object' &&
          !Array.isArray(raw.lookupOptions)
            ? { ...(raw.lookupOptions as Record<string, unknown>) }
            : {};

        if (config.linkFieldId != null) lookupOptions.linkFieldId = config.linkFieldId;
        if (config.lookupFieldId != null) lookupOptions.lookupFieldId = config.lookupFieldId;
        if (config.foreignTableId != null) lookupOptions.foreignTableId = config.foreignTableId;
        // Linked rollup filter/sort/limit live on config in v2; map back to v1 lookupOptions.
        if (config.filter !== undefined) lookupOptions.filter = config.filter;
        if (config.sort !== undefined) lookupOptions.sort = config.sort;
        if (config.limit !== undefined) lookupOptions.limit = config.limit;

        raw.lookupOptions = lookupOptions;
        delete raw.config;
      }
    }

    if ((raw.type === 'lookup' || vo.isLookup === true) && vo.options == null) {
      vo.options = {};
    }

    if (vo.type === FieldType.Link && vo.options && typeof vo.options === 'object') {
      const linkOpts = vo.options as Record<string, unknown>;
      if (linkOpts.isOneWay === true) {
        delete linkOpts.symmetricFieldId;
      }

      if (raw.meta && typeof raw.meta === 'object') {
        delete raw.meta;
      }
    }

    if (vo.isMultipleCellValue === false) {
      delete raw.isMultipleCellValue;
    }

    if (vo.isPrimary === false) {
      delete raw.isPrimary;
    }

    if (vo.isComputed === true && raw.isPending == null) {
      raw.isPending = true;
    }

    if (raw.options && typeof raw.options === 'object') {
      raw.options = this.denormalizeLegacyTimeZone(this.stripUndefinedDeep(raw.options));
    }

    if (raw.lookupOptions && typeof raw.lookupOptions === 'object') {
      raw.lookupOptions = this.stripUndefinedDeep(raw.lookupOptions);
    }

    if (raw.aiConfig && typeof raw.aiConfig === 'object') {
      raw.aiConfig = this.stripUndefinedDeep(raw.aiConfig);
    }

    if (vo.type === FieldType.AutoNumber) {
      vo.cellValueType = CellValueType.Number;
      vo.dbFieldType = DbFieldType.Integer;
    }

    if (vo.cellValueType == null) {
      vo.cellValueType = this.deriveCellValueType(vo);
    }

    if (vo.type === FieldType.Rollup && vo.options && typeof vo.options === 'object') {
      const options = vo.options as Record<string, unknown>;
      if (options.formatting == null) {
        const fallbackCellValueType = this.shouldApplyLegacyRollupNumberFormatting(vo)
          ? CellValueType.Number
          : vo.cellValueType;
        const defaultFormatting =
          fallbackCellValueType != null ? getDefaultFormatting(fallbackCellValueType) : undefined;
        if (defaultFormatting) {
          options.formatting = defaultFormatting;
        }
      }
    }

    // Derive isMultipleCellValue when not present for field types that are always multi-value.
    if (vo.isMultipleCellValue == null) {
      const isMultiple = this.deriveIsMultipleCellValue(vo);
      if (isMultiple) {
        vo.isMultipleCellValue = true;
      }
    }

    // Derive dbFieldType when not present from field type and cellValueType.
    if (vo.dbFieldType == null && vo.cellValueType != null) {
      vo.dbFieldType = getDbFieldType(
        vo.type as FieldType,
        vo.cellValueType as CellValueType,
        vo.isMultipleCellValue
      );
    }

    return vo;
  }

  /**
   * Derive cellValueType from field type.
   * Mirrors the FieldValueTypeVisitor from v2-core for deterministic field types.
   */
  private deriveCellValueType(vo: IFieldVo): CellValueType {
    switch (vo.type) {
      case FieldType.Number:
      case FieldType.Rating:
      case FieldType.AutoNumber:
        return CellValueType.Number;
      case FieldType.Checkbox:
        return CellValueType.Boolean;
      case FieldType.Date:
      case FieldType.CreatedTime:
      case FieldType.LastModifiedTime:
        return CellValueType.DateTime;
      case FieldType.SingleLineText:
      case FieldType.LongText:
      case FieldType.SingleSelect:
      case FieldType.MultipleSelect:
      case FieldType.Attachment:
      case FieldType.User:
      case FieldType.CreatedBy:
      case FieldType.LastModifiedBy:
      case FieldType.Link:
      case FieldType.Button:
      default:
        return CellValueType.String;
    }
  }

  /**
   * Derive isMultipleCellValue for field types that are always multi-value.
   */
  private deriveIsMultipleCellValue(vo: IFieldVo): boolean {
    switch (vo.type) {
      case FieldType.MultipleSelect:
      case FieldType.Attachment:
        return true;
      case FieldType.Link: {
        const opts = vo.options as Record<string, unknown> | undefined;
        const relationship = opts?.relationship;
        return relationship === 'oneMany' || relationship === 'manyMany';
      }
      case FieldType.User: {
        const opts = vo.options as Record<string, unknown> | undefined;
        return opts?.isMultiple === true;
      }
      default:
        return false;
    }
  }

  private shouldApplyLegacyRollupNumberFormatting(vo: IFieldVo): boolean {
    if (vo.type !== FieldType.Rollup) {
      return false;
    }
    const options =
      vo.options && typeof vo.options === 'object' && !Array.isArray(vo.options)
        ? (vo.options as Record<string, unknown>)
        : undefined;
    const expression =
      typeof options?.expression === 'string' ? options.expression.trim().toLowerCase() : '';
    if (!expression) {
      return false;
    }
    return (
      expression.startsWith('sum(') ||
      expression.startsWith('average(') ||
      expression.startsWith('count(') ||
      expression.startsWith('counta(') ||
      expression.startsWith('countall(')
    );
  }

  private async listDomainFields(
    tableId: string,
    viewId?: string,
    context?: IExecutionContext,
    fieldIds?: ReadonlyArray<string>
  ): Promise<{ result: ListFieldsResult; context: IExecutionContext }> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const queryContext = context ?? (await this.v2ContextFactory.createContext(container));
    const queryResult = ListFieldsQuery.create({
      tableId,
      viewId,
      ...(fieldIds ? { fieldIds } : {}),
    });
    if (queryResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(queryResult.error),
        mapDomainErrorToHttpStatus(queryResult.error)
      );
    }

    const result = await queryBus.execute<ListFieldsQuery, ListFieldsResult>(
      queryContext,
      queryResult.value
    );
    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }
    return { result: result.value, context: queryContext };
  }

  private mapDomainFieldDtos(result: ListFieldsResult): IFieldDtoMap {
    return new Map(
      result.fields.map((field) => {
        const dto = mapFieldToDto(field, result.primaryFieldId);
        if (dto.isErr()) {
          throw new HttpException(dto.error.message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
        return [field.id().toString(), dto.value as Record<string, unknown>] as const;
      })
    );
  }

  private createLookupFieldLoader(context: IExecutionContext): ILookupFieldLoader {
    // Share in-flight and completed reads only within this field-list operation.
    // Nested lookup hydration can request the same foreign Field after the first
    // wave has been sent; reuse that promise instead of issuing another query.
    type Batch = {
      fieldIds: Set<string>;
      load: Promise<IFieldDtoMap>;
    };
    const collecting = new Map<string, Batch>();
    const inFlight = new Map<string, Promise<IFieldDtoMap>>();
    const completed = new Map<string, IFieldDtoMap>();
    const fieldKey = (tableId: string, fieldId: string) => `${tableId}\0${fieldId}`;
    return (tableId, fieldId) => {
      const loaded = completed.get(tableId);
      if (loaded?.has(fieldId)) {
        return Promise.resolve(loaded);
      }
      const flying = inFlight.get(fieldKey(tableId, fieldId));
      if (flying) {
        return flying;
      }
      const existing = collecting.get(tableId);
      if (existing) {
        existing.fieldIds.add(fieldId);
        inFlight.set(fieldKey(tableId, fieldId), existing.load);
        return existing.load;
      }
      const fieldIds = new Set<string>([fieldId]);
      const load = Promise.resolve()
        .then(() => {
          collecting.delete(tableId);
          return this.listDomainFields(tableId, undefined, context, [...fieldIds]);
        })
        .then(({ result }) => {
          const mapped = this.mapDomainFieldDtos(result);
          const previous = completed.get(tableId);
          const merged = previous ? new Map([...previous, ...mapped]) : mapped;
          completed.set(tableId, merged);
          return merged;
        });
      collecting.set(tableId, { fieldIds, load });
      inFlight.set(fieldKey(tableId, fieldId), load);
      return load;
    };
  }

  async getFields(tableId: string, query: IGetFieldsQuery = {}): Promise<IFieldVo[]> {
    const { result, context } = await this.listDomainFields(
      tableId,
      query.viewId,
      undefined,
      query.projection
    );
    return this.mapListedFieldsToVos(tableId, result, context, query);
  }

  private async mapListedFieldsToVos(
    tableId: string,
    result: ListFieldsResult,
    context: IExecutionContext,
    query: IGetFieldsQuery = {}
  ): Promise<IFieldVo[]> {
    const loadLookupFields = this.createLookupFieldLoader(context);
    const fieldDtoById = this.mapDomainFieldDtos(result);
    const fields = await Promise.all(
      result.fields.map(async (field) => {
        const vo = this.normalizeFieldVo(fieldDtoById.get(field.id().toString()));
        this.enrichLookupLinkMetadata(vo, (linkFieldId) => fieldDtoById.get(linkFieldId));
        await this.hydrateLookupFieldVo(vo, context, loadLookupFields);
        return vo;
      })
    );
    await this.overlayStoredPendingState(fields);
    await this.hydrateConditionalCrossBaseIds(tableId, fields);
    await this.fieldPeriodicRefreshStateService?.attachPeriodicRefreshToFieldVos(fields);

    if (query.projection) {
      const fieldById = new Map(fields.map((field) => [field.id, field] as const));
      return query.projection
        .map((fieldId) => fieldById.get(fieldId))
        .filter((field): field is IFieldVo => field != null);
    }

    const view = result.view;
    if (!view) return fields;
    const columnMetaResult = view.columnMeta();
    if (columnMetaResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(columnMetaResult.error),
        mapDomainErrorToHttpStatus(columnMetaResult.error)
      );
    }
    const columnMeta = columnMetaResult.value.toDto();
    const viewProjection = {
      type: view.type().toString(),
      options: view.options(),
      columnMeta,
    } as Parameters<typeof isNotHiddenField>[1];
    const visibleFields =
      (query.filterHidden ?? true)
        ? fields.filter((field) => isNotHiddenField(field.id, viewProjection))
        : fields;

    return [...visibleFields].sort((left, right) => {
      const leftOrder = columnMeta[left.id]?.order;
      const rightOrder = columnMeta[right.id]?.order;
      if (leftOrder == null && rightOrder == null) return 0;
      if (leftOrder == null) return 1;
      if (rightOrder == null) return -1;
      return leftOrder - rightOrder;
    });
  }

  async getSnapshotBulk(
    tableId: string,
    fieldIds: ReadonlyArray<string>
  ): Promise<ISnapshotBase<IFieldVo>[]> {
    if (fieldIds.length === 0) {
      return [];
    }

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const context = await this.v2ContextFactory.createContext(container);
    const queryResult = GetFieldSnapshotsQuery.create({ tableId, fieldIds });
    if (queryResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(queryResult.error),
        mapDomainErrorToHttpStatus(queryResult.error)
      );
    }

    const loadSnapshots = async (): Promise<GetFieldSnapshotsResult> => {
      const result = await queryBus.execute<GetFieldSnapshotsQuery, GetFieldSnapshotsResult>(
        context,
        queryResult.value
      );
      if (result.isErr()) {
        throwV2Error(
          mapDomainErrorToHttpError(result.error),
          mapDomainErrorToHttpStatus(result.error)
        );
      }
      return result.value;
    };

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snapshotResult = await loadSnapshots();
      const primaryFieldId = snapshotResult.primaryFieldId;
      if (!primaryFieldId) {
        return [];
      }

      const snapshots = await this.mapFieldSnapshotsToVos(tableId, snapshotResult, context);

      const hydratedLookup = snapshots.some(
        (snapshot) => snapshot.data.isLookup === true || snapshot.data.isConditionalLookup === true
      );
      if (!hydratedLookup) {
        return snapshots;
      }

      const latest = await loadSnapshots();
      const latestVersionById = new Map(
        latest.snapshots.map((snapshot) => [snapshot.id, snapshot.version] as const)
      );
      if (snapshots.every((snapshot) => latestVersionById.get(snapshot.id) === snapshot.v)) {
        return snapshots;
      }
    }
    throw new HttpException('Field snapshot changed during hydration', HttpStatus.CONFLICT);
  }

  private async mapFieldSnapshotsToVos(
    tableId: string,
    snapshotResult: GetFieldSnapshotsResult,
    context: IExecutionContext
  ): Promise<ISnapshotBase<IFieldVo>[]> {
    const primaryFieldId = snapshotResult.primaryFieldId;
    if (!primaryFieldId) {
      return [];
    }

    const fieldDtoById = new Map(
      snapshotResult.fields.map((field) => {
        const dto = mapFieldToDto(field, primaryFieldId);
        if (dto.isErr()) {
          throw new HttpException(dto.error.message, HttpStatus.INTERNAL_SERVER_ERROR);
        }
        return [field.id().toString(), dto.value as Record<string, unknown>] as const;
      })
    );

    const loadLookupFields = this.createLookupFieldLoader(context);
    const snapshots = await Promise.all(
      snapshotResult.snapshots.map(async (snapshot) => {
        const vo = this.normalizeFieldVo(fieldDtoById.get(snapshot.id));
        this.enrichLookupLinkMetadata(vo, (linkFieldId) => fieldDtoById.get(linkFieldId));
        await this.hydrateLookupFieldVo(vo, context, loadLookupFields);
        if (vo.isComputed === true) {
          if (snapshot.field.isProvisionPending()) {
            vo.isPending = true;
          } else {
            delete vo.isPending;
          }
        }
        return { id: snapshot.id, v: snapshot.version, type: 'json0' as const, data: vo };
      })
    );
    const snapshotVos = snapshots.map((snapshot) => snapshot.data);
    await this.hydrateConditionalCrossBaseIds(tableId, snapshotVos);
    await this.fieldPeriodicRefreshStateService?.attachPeriodicRefreshToFieldVos(snapshotVos);
    return snapshots;
  }

  private async getFieldFromV2(
    tableId: string,
    fieldId: string,
    context?: IExecutionContext,
    loadLookupFields?: ILookupFieldLoader
  ): Promise<IFieldVo> {
    const { fieldDtoById, context: queryContext } = loadLookupFields
      ? { fieldDtoById: await loadLookupFields(tableId, fieldId), context }
      : await this.listDomainFields(tableId, undefined, context, [fieldId]).then(
          ({ result, context }) => ({
            fieldDtoById: this.mapDomainFieldDtos(result),
            context,
          })
        );

    const fieldDto = fieldDtoById.get(fieldId);
    if (!fieldDto) {
      throw new HttpException(`Field ${fieldId} not found`, HttpStatus.NOT_FOUND);
    }
    const vo = this.normalizeFieldVo(fieldDto);
    this.enrichLookupLinkMetadata(vo, (linkFieldId) => fieldDtoById.get(linkFieldId));
    await this.hydrateLookupFieldVo(vo, queryContext, loadLookupFields);
    await this.overlayStoredPendingState([vo]);
    await this.hydrateConditionalCrossBaseIds(tableId, [vo]);
    await this.fieldPeriodicRefreshStateService?.attachPeriodicRefreshToFieldVos([vo]);
    return vo;
  }

  /**
   * Replace the normalize-time isPending fallback with the stored pending state
   * on read paths. v2 DTOs never carry isPending, so normalizeFieldVo defaults
   * every computed field to pending — correct for just-created fields, wrong for
   * reads: the v1 list endpoint reads the is_pending column and the two
   * endpoints contradict each other (T6581). Read the same column here so both
   * report the same state (present only while actually pending, like v1).
   */
  private async overlayStoredPendingState(vos: ReadonlyArray<IFieldVo>): Promise<void> {
    const computedIds = vos.filter((vo) => vo.isComputed === true).map((vo) => vo.id);
    if (!computedIds.length) {
      return;
    }

    const rows = await this.prismaService.txClient().field.findMany({
      where: { id: { in: computedIds } },
      select: { id: true, isPending: true },
    });
    const pendingById = new Map(rows.map((row) => [row.id, row.isPending]));

    for (const vo of vos) {
      if (vo.isComputed !== true) {
        continue;
      }
      if (pendingById.get(vo.id) === true) {
        vo.isPending = true;
      } else {
        delete vo.isPending;
      }
    }
  }

  private async hydrateConditionalCrossBaseIds(
    tableId: string,
    fields: ReadonlyArray<IFieldVo>
  ): Promise<void> {
    const targets: Array<{
      foreignTableId: string;
      assign: (baseId: string) => void;
    }> = [];

    for (const vo of fields) {
      if (vo.type === FieldType.ConditionalRollup) {
        this.collectMissingCrossBaseTarget(vo.options, targets, (baseId) => {
          (vo.options as Record<string, unknown>).baseId = baseId;
        });
      }

      if (vo.isConditionalLookup) {
        this.collectMissingCrossBaseTarget(vo.lookupOptions, targets, (baseId) => {
          (vo.lookupOptions as Record<string, unknown>).baseId = baseId;
        });
      }
    }

    if (targets.length === 0) {
      return;
    }

    const host = await this.prismaService.txClient().tableMeta.findUnique({
      where: { id: tableId },
      select: { baseId: true },
    });
    const foreignIds = [...new Set(targets.map((target) => target.foreignTableId))];
    const foreignTables = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: foreignIds } },
      select: { id: true, baseId: true },
    });
    const baseIdByTableId = new Map(foreignTables.map((table) => [table.id, table.baseId]));

    for (const target of targets) {
      const foreignBaseId = baseIdByTableId.get(target.foreignTableId);
      if (foreignBaseId && foreignBaseId !== host?.baseId) {
        target.assign(foreignBaseId);
      }
    }
  }

  private collectMissingCrossBaseTarget(
    options: unknown,
    targets: Array<{
      foreignTableId: string;
      assign: (baseId: string) => void;
    }>,
    assign: (baseId: string) => void
  ): void {
    const record =
      options && typeof options === 'object' && !Array.isArray(options)
        ? (options as Record<string, unknown>)
        : undefined;
    const foreignTableId =
      typeof record?.foreignTableId === 'string' ? record.foreignTableId : undefined;
    if (foreignTableId && typeof record?.baseId !== 'string') {
      targets.push({ foreignTableId, assign });
    }
  }

  private mapDomainFieldToDto(table: Table, field: Field): Record<string, unknown> {
    const fieldDtoResult = mapFieldToDto(field, table.primaryFieldId());
    if (fieldDtoResult.isErr()) {
      throw new HttpException(fieldDtoResult.error.message, HttpStatus.INTERNAL_SERVER_ERROR);
    }

    return fieldDtoResult.value as Record<string, unknown>;
  }

  private enrichLookupLinkMetadata(
    vo: IFieldVo,
    resolveLinkFieldDto: (linkFieldId: string) => Record<string, unknown> | undefined
  ): void {
    // Enrich lookupOptions with link metadata for v1 API compatibility.
    // v2 stores link metadata (relationship, fkHostTableName, selfKeyName, foreignKeyName) on the
    // LinkField, not on the LookupField. v1 API consumers expect these in lookupOptions.
    if (!vo.lookupOptions || !('linkFieldId' in vo.lookupOptions)) {
      return;
    }

    const linkFieldDto = resolveLinkFieldDto(
      (vo.lookupOptions as { linkFieldId: string }).linkFieldId
    );
    if (!linkFieldDto?.options || typeof linkFieldDto.options !== 'object') {
      return;
    }

    const linkOpts = linkFieldDto.options as Record<string, unknown>;
    const lookup = vo.lookupOptions as Record<string, unknown>;
    if (linkOpts.relationship != null) lookup.relationship = linkOpts.relationship;
    if (lookup.foreignTableId == null && linkOpts.foreignTableId != null) {
      lookup.foreignTableId = linkOpts.foreignTableId;
    }
    if (linkOpts.fkHostTableName != null) lookup.fkHostTableName = linkOpts.fkHostTableName;
    if (linkOpts.selfKeyName != null) lookup.selfKeyName = linkOpts.selfKeyName;
    if (linkOpts.foreignKeyName != null) lookup.foreignKeyName = linkOpts.foreignKeyName;
  }

  private async hydrateLookupFieldVo(
    vo: IFieldVo,
    queryContext?: IExecutionContext,
    loadLookupFields?: ILookupFieldLoader
  ): Promise<void> {
    if (!vo.isLookup || !vo.lookupOptions || typeof vo.lookupOptions !== 'object') {
      return;
    }

    const lookupOpts = vo.lookupOptions as Record<string, unknown>;
    if (lookupOpts.isOneWay === false) {
      delete lookupOpts.isOneWay;
    }
    if (lookupOpts.symmetricFieldId != null) {
      delete lookupOpts.symmetricFieldId;
    }
    const foreignTableId = lookupOpts.foreignTableId;
    const lookupFieldId = lookupOpts.lookupFieldId;
    if (typeof foreignTableId === 'string' && typeof lookupFieldId === 'string') {
      try {
        const sourceVo = await this.getFieldFromV2(
          foreignTableId,
          lookupFieldId,
          queryContext,
          loadLookupFields
        );
        // Conditional lookup already exposes innerType via normalizeFieldVo.
        // Do not overwrite it with foreign lookup source field type.
        if (!vo.isConditionalLookup && sourceVo.type) {
          vo.type = sourceVo.type;
        }

        const sourceOptions =
          sourceVo.options &&
          typeof sourceVo.options === 'object' &&
          !Array.isArray(sourceVo.options)
            ? (sourceVo.options as Record<string, unknown>)
            : undefined;
        const currentOptions =
          vo.options && typeof vo.options === 'object' && !Array.isArray(vo.options)
            ? (vo.options as Record<string, unknown>)
            : undefined;

        if (sourceOptions || currentOptions) {
          if (vo.isConditionalLookup) {
            // Conditional lookup formula still needs a real expression/timeZone.
            vo.options = {
              ...sourceOptions,
              ...currentOptions,
            } as IFieldVo['options'];
          } else if ((vo.type ?? sourceVo.type) === FieldType.Formula) {
            // Regular lookup-of-formula: never expose foreign expression/timeZone.
            const displaySourceOptions = stripLookupFormulaExecutableOptions(sourceOptions) ?? {};
            const displayCurrentOptions = stripLookupFormulaExecutableOptions(currentOptions) ?? {};
            vo.options = {
              ...displaySourceOptions,
              ...displayCurrentOptions,
            } as IFieldVo['options'];
          } else {
            // Non-formula lookup: source structural options win; only formatting/showAs
            // and lookup cell multiplicity from the v2 DTO may override (T6208/T6332/T6941).
            const nextOptions: Record<string, unknown> = {
              ...sourceOptions,
            };
            if (currentOptions && Object.hasOwn(currentOptions, 'formatting')) {
              nextOptions.formatting = currentOptions.formatting;
            }
            if (currentOptions && Object.hasOwn(currentOptions, 'showAs')) {
              nextOptions.showAs = currentOptions.showAs;
            }
            if (currentOptions && Object.hasOwn(currentOptions, 'isMultiple')) {
              nextOptions.isMultiple = currentOptions.isMultiple;
            }
            vo.options = nextOptions as IFieldVo['options'];
          }
          // Source enrichment can reintroduce a scalar numeric display removed by the mapper.
          const showAs = (vo.options as Record<string, unknown>).showAs;
          if (
            !vo.isConditionalLookup &&
            vo.isMultipleCellValue &&
            (vo.cellValueType ?? sourceVo.cellValueType) === CellValueType.Number &&
            showAs &&
            typeof showAs === 'object' &&
            'showValue' in showAs
          ) {
            delete (vo.options as Record<string, unknown>).showAs;
          }
          vo.options = this.denormalizeLegacyTimeZone(vo.options) as IFieldVo['options'];
        }

        if (sourceVo.cellValueType != null && vo.cellValueType == null) {
          vo.cellValueType = sourceVo.cellValueType;
        }
      } catch {
        // If the lookup source field can't be retrieved, we can still return the lookup field with best-effort type inference based on the field definition. This can happen if the foreign table or lookup field has been deleted, or if the user doesn't have access to the foreign table.
      }
    }

    if (vo.options == null) {
      vo.options = {};
    }
  }

  private async extractFieldVoFromDomainTable(
    table: Table,
    fieldId: string,
    queryContext?: IExecutionContext
  ): Promise<IFieldVo> {
    const fieldIdResult = FieldId.create(fieldId);
    if (fieldIdResult.isErr()) {
      throw new HttpException('Invalid field id', HttpStatus.BAD_REQUEST);
    }

    const fieldResult = table.getField((candidate) => candidate.id().equals(fieldIdResult.value));
    if (fieldResult.isErr()) {
      throw new HttpException(`Field ${fieldId} not found`, HttpStatus.NOT_FOUND);
    }

    const vo = this.normalizeFieldVo(this.mapDomainFieldToDto(table, fieldResult.value));
    this.enrichLookupLinkMetadata(vo, (linkFieldId) => {
      const linkFieldIdResult = FieldId.create(linkFieldId);
      if (linkFieldIdResult.isErr()) {
        return undefined;
      }
      const linkFieldResult = table.getField((candidate) =>
        candidate.id().equals(linkFieldIdResult.value)
      );
      if (linkFieldResult.isErr()) {
        return undefined;
      }
      return this.mapDomainFieldToDto(table, linkFieldResult.value);
    });

    await this.hydrateLookupFieldVo(vo, queryContext);

    return vo;
  }

  private async getCreateFieldContext(tableId: string): Promise<{
    commandBus: ICommandBus;
    tableQueryService: TableQueryService;
    context: IExecutionContext;
    table: Table;
  }> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const tracer = container.resolve<ITracer>(v2CoreTokens.tracer);
    return withTracerSpan(
      tracer,
      'getCreateFieldContext',
      async () => {
        const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
        const tableQueryService = container.resolve<TableQueryService>(
          v2CoreTokens.tableQueryService
        );
        const context = await withTracerSpan(
          tracer,
          'createExecutionContext',
          () => this.v2ContextFactory.createContext(container),
          {
            [TeableSpanAttributes.TABLE_ID]: tableId,
          }
        );
        const tableIdResult = TableId.create(tableId);
        if (tableIdResult.isErr()) {
          throw new HttpException('Invalid table id', HttpStatus.BAD_REQUEST);
        }

        const tableResult = await withV2Span(
          context,
          'loadCreateFieldTable',
          () => tableQueryService.getById(context, tableIdResult.value),
          {
            [TeableSpanAttributes.TABLE_ID]: tableId,
          }
        );
        if (tableResult.isErr()) {
          throwV2Error(tableResult.error, mapDomainErrorToHttpStatus(tableResult.error));
        }
        return {
          commandBus,
          tableQueryService,
          context,
          table: tableResult.value,
        };
      },
      {
        [TeableSpanAttributes.TABLE_ID]: tableId,
      }
    );
  }

  private async prepareLegacyCreateField(
    fieldRo: IFieldRo,
    currentTable: Table,
    tableQueryService: TableQueryService,
    context: IExecutionContext
  ): Promise<IPreparedLegacyCreateField> {
    const rawFieldRo = fieldRo as Record<string, unknown>;
    const hasAiConfig = Object.hasOwn(rawFieldRo, 'aiConfig');
    const nextAiConfig = hasAiConfig
      ? ((rawFieldRo.aiConfig as IFieldVo['aiConfig'] | null | undefined) ?? null)
      : undefined;
    const currentTableId = getTableIdText(currentTable);
    const mappedField = await withV2Span(
      context,
      'mapLegacyCreateFieldToV2',
      async () => this.mapLegacyCreateFieldToV2(fieldRo),
      {
        ...(currentTableId ? { [TeableSpanAttributes.TABLE_ID]: currentTableId } : {}),
      }
    );
    if (mappedField.type === FieldType.ConditionalRollup && !mappedField.name) {
      const config = mappedField.config as
        | { foreignTableId?: string; lookupFieldId?: string }
        | undefined;
      if (config?.foreignTableId && config.lookupFieldId) {
        const foreignTableId = TableId.create(config.foreignTableId);
        if (foreignTableId.isOk()) {
          const foreignTable = await tableQueryService.getById(context, foreignTableId.value);
          if (foreignTable.isErr()) {
            throwV2Error(foreignTable.error, mapDomainErrorToHttpStatus(foreignTable.error));
          }
          const lookupField = foreignTable.value
            .getFields()
            .find((field) => field.id().toString() === config.lookupFieldId);
          if (lookupField) {
            mappedField.name = `${lookupField.name().toString()} Reference (${foreignTable.value.name().toString()})`;
          }
        }
      }
    }
    const v2Field = await withV2Span(
      context,
      'completeLegacyLinkDbConfigForCreate',
      () =>
        this.completeLegacyLinkDbConfigForCreate(
          mappedField,
          currentTable,
          tableQueryService,
          context
        ),
      {
        ...(currentTableId ? { [TeableSpanAttributes.TABLE_ID]: currentTableId } : {}),
      }
    );

    return {
      v2Field,
      hasAiConfig,
      nextAiConfig,
    };
  }

  private collectFieldInvalidateTableIds(
    tableId: string,
    v2Fields: ReadonlyArray<Record<string, unknown>>
  ): string[] {
    const tableIdsToInvalidate = [tableId];

    for (const v2Field of v2Fields) {
      const mappedOptions =
        v2Field.options && typeof v2Field.options === 'object' && !Array.isArray(v2Field.options)
          ? (v2Field.options as Record<string, unknown>)
          : undefined;
      const mappedConfig =
        v2Field.config && typeof v2Field.config === 'object' && !Array.isArray(v2Field.config)
          ? (v2Field.config as Record<string, unknown>)
          : undefined;

      if (typeof mappedOptions?.foreignTableId === 'string') {
        tableIdsToInvalidate.push(mappedOptions.foreignTableId);
      }
      if (typeof mappedConfig?.foreignTableId === 'string') {
        tableIdsToInvalidate.push(mappedConfig.foreignTableId);
      }
    }

    return tableIdsToInvalidate;
  }

  private async materializeCreatedFieldVo(
    tableId: string,
    table: Table,
    fieldId: string,
    context: IExecutionContext,
    options?: {
      forceCompatLookupRead?: boolean;
    }
  ): Promise<IFieldVo> {
    const createdFieldFromDomain = await withV2Span(
      context,
      'extractFieldVoFromDomainTable',
      () => this.extractFieldVoFromDomainTable(table, fieldId, context),
      {
        [TeableSpanAttributes.TABLE_ID]: tableId,
        [TeableSpanAttributes.FIELD_ID]: fieldId,
      }
    );
    const createdField =
      options?.forceCompatLookupRead === true || createdFieldFromDomain.isLookup === true
        ? await withV2Span(
            context,
            'getCreatedFieldFromV2Compat',
            () => this.getFieldFromV2(tableId, fieldId, context),
            {
              [TeableSpanAttributes.TABLE_ID]: tableId,
              [TeableSpanAttributes.FIELD_ID]: fieldId,
            }
          )
        : createdFieldFromDomain;
    // Create responses keep the v1 contract: a just-created computed field is
    // pending until its first computation lands. getFieldFromV2 reads the
    // stored pending state (T6581), which v2 does not populate at create time.
    if (createdField.isComputed === true && createdField.isPending == null) {
      createdField.isPending = true;
    }
    return createdField;
  }

  async getField(tableId: string, fieldId: string): Promise<IFieldVo> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    return this.getFieldFromV2(tableId, fieldId, context);
  }

  private mapLegacyUpdateFieldToV2(
    ro: IUpdateFieldRo,
    currentField?: Record<string, unknown>
  ): Record<string, unknown> {
    const rawRo = ro as Record<string, unknown>;
    const mapped = { ...rawRo };
    const inputOptions = asPlainRecord(rawRo.options);
    const currentOptions = asPlainRecord(currentField?.options);
    const currentLookupOptions = asPlainRecord(currentField?.lookupOptions);
    const currentType =
      currentField && typeof currentField.type === 'string' ? currentField.type : undefined;
    const isLookup = currentField?.isLookup === true || currentField?.isConditionalLookup === true;

    // A lookup only owns its link configuration in v2; formatting/showAs are display
    // overrides on the inner field. A regular lookup reads them from a top-level
    // `innerOptions`, while a conditional lookup keeps its inner display overrides inside
    // `options.innerOptions` — routing a conditional lookup's display patch to the
    // top-level key would be a silent no-op (T6332).
    if (isLookup) {
      delete mapped.options;
      delete mapped.lookupOptions;
      const lookupOptionsPatch = asPlainRecord(rawRo.lookupOptions);
      const displayPatch = extractLookupDisplayOptionsPatch(inputOptions);
      if (currentField?.isConditionalLookup === true) {
        // v2 replaces a conditional lookup's configuration wholesale, so a partial link
        // patch must merge over the current one. normalizeFieldVo flattens the v2 config
        // into lookupOptions, which is where the current values live.
        const optionsPatch: Record<string, unknown> = {};
        for (const key of [
          'isUnique',
          'baseId',
          'foreignTableId',
          'lookupFieldId',
          'filter',
          'sort',
          'limit',
        ]) {
          if (currentLookupOptions?.[key] !== undefined) {
            optionsPatch[key] = currentLookupOptions[key];
          }
        }
        if (lookupOptionsPatch) {
          Object.assign(optionsPatch, lookupOptionsPatch);
        }
        if (displayPatch && Object.keys(displayPatch).length > 0) {
          optionsPatch.innerOptions = displayPatch;
        }
        if (Object.keys(optionsPatch).length > 0) {
          mapped.options = optionsPatch;
        }
        return mapped;
      }
      if (lookupOptionsPatch && Object.keys(lookupOptionsPatch).length > 0) {
        mapped.options = lookupOptionsPatch;
      }
      if (displayPatch && Object.keys(displayPatch).length > 0) {
        mapped.innerOptions = displayPatch;
      }
      return mapped;
    }

    const rollupLookupOptionsPatch = asPlainRecord(rawRo.lookupOptions);

    // Rollup link configuration is `config` in v2 while legacy callers patch it through
    // lookupOptions. Merge over the current link config because v2 validates the whole
    // link/foreign/lookup field triple together.
    if (currentType === FieldType.Rollup && rollupLookupOptionsPatch) {
      const linkConfig: Record<string, unknown> = {};
      for (const key of [
        'baseId',
        'linkFieldId',
        'foreignTableId',
        'lookupFieldId',
        'filter',
        'sort',
        'limit',
      ]) {
        if (currentLookupOptions?.[key] !== undefined) {
          linkConfig[key] = currentLookupOptions[key];
        }
      }
      mapped.config = { ...linkConfig, ...rollupLookupOptionsPatch };
      delete mapped.lookupOptions;
    }

    // A conditional rollup stores the same link configuration in v2 `config`, but the
    // legacy contract splits it: create-shape callers patch the flat keys
    // (baseId/foreignTableId/lookupFieldId/filter/sort/limit) on `options`, rollup-shape
    // callers patch `lookupOptions`. v1 reads the config back flattened into `options`
    // (normalizeFieldVo), so the merge base is the current field's flat options. Without
    // this routing the request passes the schema but v2 never receives a config and the
    // endpoint answers 200 without applying anything.
    if (currentType === FieldType.ConditionalRollup) {
      const flatConfigKeys = ['baseId', 'foreignTableId', 'lookupFieldId'] as const;
      const conditionKeys = ['filter', 'sort', 'limit'] as const;
      const configPatch: Record<string, unknown> = {};
      for (const key of [...flatConfigKeys, ...conditionKeys]) {
        if (inputOptions && Object.hasOwn(inputOptions, key)) {
          configPatch[key] = inputOptions[key];
        }
        if (rollupLookupOptionsPatch && Object.hasOwn(rollupLookupOptionsPatch, key)) {
          configPatch[key] = rollupLookupOptionsPatch[key];
        }
      }
      if (Object.keys(configPatch).length > 0) {
        const config: Record<string, unknown> = {};
        for (const key of [...flatConfigKeys, ...conditionKeys]) {
          const value = Object.hasOwn(configPatch, key) ? configPatch[key] : currentOptions?.[key];
          if (value !== undefined) {
            config[key] = value;
          }
        }
        const condition = {
          ...(config.filter !== undefined ? { filter: config.filter } : {}),
          ...(config.sort !== undefined ? { sort: config.sort } : {}),
          ...(config.limit != null ? { limit: config.limit } : {}),
        };
        mapped.config = {
          ...(config.baseId != null ? { baseId: config.baseId } : {}),
          foreignTableId: config.foreignTableId,
          lookupFieldId: config.lookupFieldId,
          condition,
        };
        // Drop the flat config keys from `options`: v2 reads them only from `config`, and
        // leaving them behind would send the same value in two shapes.
        const remainingOptions = inputOptions ? { ...inputOptions } : undefined;
        for (const key of [...flatConfigKeys, ...conditionKeys]) {
          if (remainingOptions) {
            delete remainingOptions[key];
          }
        }
        if (remainingOptions && Object.keys(remainingOptions).length > 0) {
          mapped.options = remainingOptions;
        } else {
          delete mapped.options;
        }
        delete mapped.lookupOptions;
      }
    }

    const supportsShowAsClear =
      currentType === FieldType.SingleLineText ||
      currentType === FieldType.Formula ||
      currentType === FieldType.Rollup ||
      currentType === FieldType.ConditionalRollup;

    if (
      supportsShowAsClear &&
      inputOptions &&
      currentOptions?.showAs != null &&
      !Object.hasOwn(inputOptions, 'showAs')
    ) {
      // Base the clear on the mapped options so a conditional rollup's flat config keys
      // (already moved onto `config`) are not reintroduced here.
      mapped.options = {
        ...(asPlainRecord(mapped.options) ?? {}),
        showAs: null,
      };
    }

    return mapped;
  }

  /**
   * Reject patched options the current field type cannot carry, instead of persisting a
   * no-op update (or letting the schema silently strip them). Field types own the keys of
   * their own options; a lookup owns only the inner-field display overrides plus its link
   * configuration.
   */
  private assertPatchableFieldOptions(
    currentField: IFieldVo,
    updateFieldRo: IUpdateFieldRo,
    fieldId: string
  ): void {
    const name = currentField.name;
    const isLookup = currentField.isLookup === true || currentField.isConditionalLookup === true;
    const currentType = Object.values(FieldType).find((type) => type === currentField.type);
    const unsupported: string[] = [];

    const inputOptions = asPlainRecord(updateFieldRo.options);
    if (inputOptions) {
      const allowed: ReadonlyArray<string> = isLookup
        ? LOOKUP_DISPLAY_OPTION_KEYS
        : currentType
          ? getFieldOptionKeys(currentType)
          : [];
      for (const key of Object.keys(inputOptions)) {
        if (!allowed.includes(key)) {
          unsupported.push(key);
        }
      }
    }

    if (
      updateFieldRo.lookupOptions != null &&
      !isLookup &&
      currentType !== FieldType.Rollup &&
      currentType !== FieldType.ConditionalRollup
    ) {
      unsupported.push('lookupOptions');
    }

    // A scalar numeric chart (showValue) cannot describe a multiple-value lookup result.
    // The persistence mapper drops such a chart, so accepting the PATCH would report
    // success while changing nothing.
    const patchedShowAs = asPlainRecord(inputOptions?.showAs);
    if (
      isLookup &&
      patchedShowAs &&
      'showValue' in patchedShowAs &&
      currentField.cellValueType === CellValueType.Number &&
      currentField.isMultipleCellValue === true
    ) {
      unsupported.push('showAs');
    }

    if (unsupported.length > 0) {
      throw new CustomHttpException(
        `Field ${name}[${fieldId}] does not support patched options: ${unsupported.join(', ')}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.field.optionsUnsupportedType',
            context: { name, fieldId, options: unsupported.join(', ') },
          },
        }
      );
    }
  }

  private normalizeLegacyTimeZone(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.normalizeLegacyTimeZone(item));
    }
    if (!value || typeof value !== 'object') {
      return value;
    }

    const normalized: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'timeZone' && raw === 'UTC') {
        normalized[key] = 'utc';
        continue;
      }
      normalized[key] = this.normalizeLegacyTimeZone(raw);
    }
    return normalized;
  }

  private denormalizeLegacyTimeZone(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.denormalizeLegacyTimeZone(item));
    }
    if (!value || typeof value !== 'object') {
      return value;
    }

    const normalized: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'timeZone' && raw === 'utc') {
        normalized[key] = 'UTC';
        continue;
      }
      normalized[key] = this.denormalizeLegacyTimeZone(raw);
    }
    return normalized;
  }

  private getResultTypePair(raw: Record<string, unknown>): Record<string, unknown> {
    const cellValueType = raw.cellValueType;
    const isMultipleCellValue = raw.isMultipleCellValue;

    // The v2 command validates the pair together — always forward both;
    // a lone cellValueType is rejected with 'requires cellValueType and
    // isMultipleCellValue'.
    if (typeof cellValueType === 'string' && typeof isMultipleCellValue === 'boolean') {
      return { cellValueType, isMultipleCellValue };
    }
    return {};
  }

  private getLegacyDefaultCreateFieldName(ro: IFieldRo): string | undefined {
    if (ro.isLookup || ro.isConditionalLookup) {
      return undefined;
    }

    switch (ro.type) {
      case FieldType.SingleLineText:
        return 'Label';
      case FieldType.LongText:
        return 'Notes';
      case FieldType.Number:
        return 'Number';
      case FieldType.Rating:
        return 'Rating';
      case FieldType.SingleSelect:
        return 'Select';
      case FieldType.MultipleSelect:
        return 'Tags';
      case FieldType.Attachment:
        return 'Attachments';
      case FieldType.User: {
        const options =
          ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
            ? (ro.options as Record<string, unknown>)
            : undefined;
        return options?.isMultiple === true ? 'Collaborators' : 'Collaborator';
      }
      case FieldType.Date:
        return 'Date';
      case FieldType.AutoNumber:
        return 'ID';
      case FieldType.CreatedTime:
        return 'Created Time';
      case FieldType.LastModifiedTime:
        return 'Last Modified Time';
      case FieldType.Checkbox:
        return 'Done';
      case FieldType.Button:
        return 'Button';
      case FieldType.CreatedBy:
        return 'Created by';
      case FieldType.LastModifiedBy:
        return 'Last modified by';
      case FieldType.Formula:
        return 'Calculation';
      default:
        return undefined;
    }
  }

  private mapLegacyCreateFieldToV2(ro: IFieldRo): Record<string, unknown> {
    const field = ro as Record<string, unknown>;
    const name = typeof field.name === 'string' && field.name.trim().length > 0 ? field.name : null;
    const base: Record<string, unknown> = {
      id: typeof field.id === 'string' ? field.id : generateFieldId(),
    };
    if (name != null) {
      base.name = name;
    } else {
      const legacyDefaultName = this.getLegacyDefaultCreateFieldName(ro);
      if (legacyDefaultName) {
        base.name = legacyDefaultName;
      }
    }
    if (typeof field.dbFieldName === 'string') {
      base.dbFieldName = field.dbFieldName;
    }
    if (Object.hasOwn(field, 'description')) {
      base.description = field.description ?? null;
    }
    if (field.notNull != null) base.notNull = field.notNull;
    if (field.unique != null) base.unique = field.unique;
    if (Object.hasOwn(field, 'aiConfig')) {
      base.aiConfig = field.aiConfig ?? null;
    }

    if (field.isConditionalLookup) {
      const lookupOpts =
        ro.lookupOptions && typeof ro.lookupOptions === 'object' && !Array.isArray(ro.lookupOptions)
          ? (ro.lookupOptions as Record<string, unknown>)
          : undefined;
      const innerOptions =
        ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
          ? (ro.options as Record<string, unknown>)
          : undefined;
      return this.normalizeLegacyTimeZone({
        ...base,
        type: 'conditionalLookup',
        ...(typeof field.isMultipleCellValue === 'boolean'
          ? { isMultipleCellValue: field.isMultipleCellValue }
          : {}),
        options: {
          ...(lookupOpts?.baseId != null ? { baseId: lookupOpts.baseId } : {}),
          ...(lookupOpts?.foreignTableId != null
            ? { foreignTableId: lookupOpts.foreignTableId }
            : {}),
          ...(lookupOpts?.lookupFieldId != null ? { lookupFieldId: lookupOpts.lookupFieldId } : {}),
          ...(lookupOpts?.isUnique !== undefined ? { isUnique: lookupOpts.isUnique } : {}),
          condition: {
            ...(lookupOpts?.filter ? { filter: lookupOpts.filter } : {}),
            ...(lookupOpts?.sort ? { sort: lookupOpts.sort } : {}),
            ...(lookupOpts?.limit != null ? { limit: lookupOpts.limit } : {}),
          },
        },
        ...(innerOptions && Object.keys(innerOptions).length > 0 ? { innerOptions } : {}),
      }) as Record<string, unknown>;
    }

    if (field.isLookup) {
      const lookupOpts =
        ro.lookupOptions && typeof ro.lookupOptions === 'object' && !Array.isArray(ro.lookupOptions)
          ? (ro.lookupOptions as Record<string, unknown>)
          : undefined;
      const rawInnerOptions =
        ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
          ? (ro.options as Record<string, unknown>)
          : undefined;
      // Lookup options are display-only. Drop formula/rollup executable keys so a
      // lookup-of-formula cannot be rehydrated as a host formula (T6332).
      const innerOptions = extractLookupDisplayOptionsPatch(rawInnerOptions) ?? {};
      return this.normalizeLegacyTimeZone({
        ...base,
        type: 'lookup',
        legacyMultiplicityDerivation: true,
        ...(field.isMultipleCellValue === true ? { isMultipleCellValue: true } : {}),
        options: {
          ...(lookupOpts?.linkFieldId != null ? { linkFieldId: lookupOpts.linkFieldId } : {}),
          ...(lookupOpts?.lookupFieldId != null ? { lookupFieldId: lookupOpts.lookupFieldId } : {}),
          ...(lookupOpts?.isUnique !== undefined ? { isUnique: lookupOpts.isUnique } : {}),
          ...(lookupOpts?.foreignTableId != null
            ? { foreignTableId: lookupOpts.foreignTableId }
            : {}),
          ...(lookupOpts?.filter ? { filter: lookupOpts.filter } : {}),
          ...(lookupOpts?.sort ? { sort: lookupOpts.sort } : {}),
          ...(lookupOpts?.limit != null ? { limit: lookupOpts.limit } : {}),
        },
        ...(Object.keys(innerOptions).length > 0 ? { innerOptions } : {}),
      }) as Record<string, unknown>;
    }

    if (ro.type === FieldType.Rollup) {
      const opts = (ro.options ?? {}) as Record<string, unknown>;
      const lookupOpts =
        ro.lookupOptions && typeof ro.lookupOptions === 'object' && !Array.isArray(ro.lookupOptions)
          ? (ro.lookupOptions as Record<string, unknown>)
          : undefined;
      const linkFieldId = opts.linkFieldId ?? lookupOpts?.linkFieldId;
      const lookupFieldId = opts.lookupFieldId ?? lookupOpts?.lookupFieldId;
      const foreignTableId = opts.foreignTableId ?? lookupOpts?.foreignTableId;
      const filter = lookupOpts?.filter ?? opts.filter;
      const sort = lookupOpts?.sort ?? opts.sort;
      const limit = lookupOpts?.limit ?? opts.limit;
      const shouldIncludeConfig =
        linkFieldId != null && lookupFieldId != null && foreignTableId != null;
      return this.normalizeLegacyTimeZone({
        ...base,
        type: FieldType.Rollup,
        ...this.getResultTypePair(field),
        options: {
          ...(opts.expression != null ? { expression: opts.expression } : {}),
          ...(opts.formatting != null ? { formatting: opts.formatting } : {}),
          ...(opts.timeZone != null ? { timeZone: opts.timeZone } : {}),
          ...(opts.showAs != null ? { showAs: opts.showAs } : {}),
        },
        ...(shouldIncludeConfig
          ? {
              config: {
                linkFieldId,
                lookupFieldId,
                foreignTableId,
                ...(filter !== undefined ? { filter } : {}),
                ...(sort !== undefined ? { sort } : {}),
                ...(limit !== undefined ? { limit } : {}),
              },
            }
          : {}),
      }) as Record<string, unknown>;
    }

    if (ro.type === FieldType.Link) {
      const opts =
        ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
          ? (ro.options as Record<string, unknown>)
          : {};

      return this.normalizeLegacyTimeZone({
        ...base,
        type: FieldType.Link,
        options: {
          ...(opts.baseId != null ? { baseId: opts.baseId } : {}),
          ...(opts.relationship != null ? { relationship: opts.relationship } : {}),
          ...(opts.foreignTableId != null ? { foreignTableId: opts.foreignTableId } : {}),
          ...(opts.lookupFieldId != null ? { lookupFieldId: opts.lookupFieldId } : {}),
          ...(opts.fkHostTableName != null ? { fkHostTableName: opts.fkHostTableName } : {}),
          ...(opts.selfKeyName != null ? { selfKeyName: opts.selfKeyName } : {}),
          ...(opts.foreignKeyName != null ? { foreignKeyName: opts.foreignKeyName } : {}),
          ...(opts.isOneWay != null ? { isOneWay: opts.isOneWay } : {}),
          ...(opts.symmetricFieldId != null ? { symmetricFieldId: opts.symmetricFieldId } : {}),
          ...(Object.hasOwn(opts, 'filterByViewId') ? { filterByViewId: opts.filterByViewId } : {}),
          ...(Object.hasOwn(opts, 'visibleFieldIds')
            ? { visibleFieldIds: opts.visibleFieldIds }
            : {}),
          ...(opts.filter != null ? { filter: opts.filter } : {}),
        },
      }) as Record<string, unknown>;
    }

    if (ro.type === 'conditionalRollup') {
      const opts = (ro.options ?? {}) as Record<string, unknown>;
      const condition = {
        ...(opts.filter ? { filter: opts.filter } : {}),
        ...(opts.sort ? { sort: opts.sort } : {}),
        ...(opts.limit != null ? { limit: opts.limit } : {}),
      };
      const shouldIncludeConfig =
        opts.foreignTableId != null &&
        opts.lookupFieldId != null &&
        Object.keys(condition).length > 0;
      return this.normalizeLegacyTimeZone({
        ...base,
        type: 'conditionalRollup',
        ...this.getResultTypePair(field),
        options: {
          ...(opts.expression != null ? { expression: opts.expression } : {}),
          ...(opts.formatting != null ? { formatting: opts.formatting } : {}),
          ...(opts.timeZone != null ? { timeZone: opts.timeZone } : {}),
          ...(opts.showAs != null ? { showAs: opts.showAs } : {}),
        },
        ...(shouldIncludeConfig
          ? {
              config: {
                ...(opts.baseId != null ? { baseId: opts.baseId } : {}),
                foreignTableId: opts.foreignTableId,
                lookupFieldId: opts.lookupFieldId,
                condition,
              },
            }
          : {}),
      }) as Record<string, unknown>;
    }

    return this.normalizeLegacyTimeZone({
      ...base,
      type: ro.type,
      ...(ro.options != null ? { options: ro.options } : {}),
    }) as Record<string, unknown>;
  }

  private getDbTableNameString(table: Table): string | undefined {
    const dbTableNameResult = table.dbTableName();
    if (dbTableNameResult.isErr()) {
      return undefined;
    }
    const valueResult = dbTableNameResult.value.value();
    if (valueResult.isErr()) {
      return undefined;
    }
    return valueResult.value;
  }

  private hasDuplicatedDbFieldName(table: Table, dbFieldName: string): boolean {
    return table.getFields().some((field) => {
      const existingDbFieldNameResult = field.dbFieldName().andThen((name) => name.value());
      return existingDbFieldNameResult.isOk() && existingDbFieldNameResult.value === dbFieldName;
    });
  }

  private async completeLegacyLinkDbConfigForCreate(
    v2Field: Record<string, unknown>,
    currentTable: Table,
    tableQueryService: TableQueryService,
    context: IExecutionContext
  ): Promise<Record<string, unknown>> {
    if (v2Field.type !== FieldType.Link) {
      return v2Field;
    }

    const options =
      v2Field.options && typeof v2Field.options === 'object' && !Array.isArray(v2Field.options)
        ? (v2Field.options as Record<string, unknown>)
        : undefined;
    if (!options) {
      return v2Field;
    }

    const hasAnyDbConfig =
      options.fkHostTableName != null ||
      options.selfKeyName != null ||
      options.foreignKeyName != null;
    if (hasAnyDbConfig) {
      return v2Field;
    }

    const relationshipRaw = options.relationship;
    const foreignTableIdRaw = options.foreignTableId;
    if (typeof relationshipRaw !== 'string' || typeof foreignTableIdRaw !== 'string') {
      return v2Field;
    }

    const relationshipResult = LinkRelationship.create(relationshipRaw);
    if (relationshipResult.isErr()) {
      return v2Field;
    }

    const relationship = relationshipResult.value.toString();
    const isOneWay = options.isOneWay === true;
    if (relationship === 'manyMany' || (relationship === 'oneMany' && isOneWay)) {
      return v2Field;
    }

    const fieldIdRaw = v2Field.id;
    if (typeof fieldIdRaw !== 'string') {
      return v2Field;
    }

    let fkHostTableNameValue: string | undefined;
    if (relationship === 'oneMany') {
      const foreignTableIdResult = TableId.create(foreignTableIdRaw);
      if (foreignTableIdResult.isErr()) {
        return v2Field;
      }
      const foreignTableResult = await tableQueryService.getById(
        context,
        foreignTableIdResult.value
      );
      if (foreignTableResult.isErr()) {
        return v2Field;
      }
      fkHostTableNameValue = this.getDbTableNameString(foreignTableResult.value);
    } else {
      fkHostTableNameValue = this.getDbTableNameString(currentTable);
    }

    if (!fkHostTableNameValue) {
      return v2Field;
    }

    const fieldIdResult = FieldId.create(fieldIdRaw);
    if (fieldIdResult.isErr()) {
      return v2Field;
    }

    let symmetricFieldIdRaw =
      typeof options.symmetricFieldId === 'string' ? options.symmetricFieldId : undefined;
    if (relationship === 'oneMany' && !isOneWay && !symmetricFieldIdRaw) {
      symmetricFieldIdRaw = generateFieldId();
    }

    let symmetricFieldId: FieldId | undefined;
    if (symmetricFieldIdRaw) {
      const symmetricFieldIdResult = FieldId.create(symmetricFieldIdRaw);
      if (symmetricFieldIdResult.isErr()) {
        return v2Field;
      }
      symmetricFieldId = symmetricFieldIdResult.value;
    }

    const dbTableNameResult = DbTableName.rehydrate(fkHostTableNameValue);
    if (dbTableNameResult.isErr()) {
      return v2Field;
    }

    const dbConfigResult = LinkFieldConfig.buildDbConfig({
      fkHostTableName: dbTableNameResult.value,
      relationship: relationshipResult.value,
      fieldId: fieldIdResult.value,
      symmetricFieldId,
      isOneWay,
    });
    if (dbConfigResult.isErr()) {
      return v2Field;
    }

    const fkHostTableNameResult = dbConfigResult.value.fkHostTableName.value();
    const selfKeyNameResult = dbConfigResult.value.selfKeyName.value();
    const foreignKeyNameResult = dbConfigResult.value.foreignKeyName.value();
    if (
      fkHostTableNameResult.isErr() ||
      selfKeyNameResult.isErr() ||
      foreignKeyNameResult.isErr()
    ) {
      return v2Field;
    }

    return {
      ...v2Field,
      options: {
        ...options,
        fkHostTableName: fkHostTableNameResult.value,
        selfKeyName: selfKeyNameResult.value,
        foreignKeyName: foreignKeyNameResult.value,
        ...(symmetricFieldIdRaw != null ? { symmetricFieldId: symmetricFieldIdRaw } : {}),
      },
    };
  }

  async createField(tableId: string, fieldRo: IFieldRo): Promise<IFieldVo> {
    const { commandBus, tableQueryService, context, table } =
      await this.getCreateFieldContext(tableId);
    const rawFieldRo = fieldRo as Record<string, unknown>;
    const rawDbFieldName = rawFieldRo.dbFieldName;
    if (
      typeof rawDbFieldName === 'string' &&
      this.hasDuplicatedDbFieldName(table, rawDbFieldName)
    ) {
      throw new CustomHttpException(
        `Db Field name ${rawDbFieldName} already exists in this table`,
        getDefaultCodeByStatus(HttpStatus.BAD_REQUEST)
      );
    }

    const preparedField = await withV2Span(
      context,
      'prepareLegacyCreateField',
      () => this.prepareLegacyCreateField(fieldRo, table, tableQueryService, context),
      {
        [TeableSpanAttributes.TABLE_ID]: tableId,
      }
    );
    const { hasAiConfig, nextAiConfig, v2Field } = preparedField;
    const legacyViewId =
      fieldRo && typeof fieldRo === 'object' && 'viewId' in fieldRo
        ? (fieldRo.viewId as string | undefined)
        : undefined;
    const legacyOrder =
      fieldRo && typeof fieldRo === 'object' && 'order' in fieldRo
        ? (fieldRo.order as
            | {
                viewId?: unknown;
                orderIndex?: unknown;
              }
            | undefined)
        : undefined;
    const normalizedOrder =
      typeof legacyOrder?.viewId === 'string' && typeof legacyOrder?.orderIndex === 'number'
        ? {
            viewId: legacyOrder.viewId,
            orderIndex: legacyOrder.orderIndex,
          }
        : undefined;
    const commandResult = await withV2Span(
      context,
      'createCreateFieldCommand',
      async () =>
        CreateFieldCommand.create({
          baseId: table.baseId().toString(),
          tableId,
          field: v2Field,
          ...(typeof legacyViewId === 'string' ? { viewId: legacyViewId } : {}),
          ...(normalizedOrder ? { order: normalizedOrder } : {}),
        }),
      {
        [TeableSpanAttributes.TABLE_ID]: tableId,
      }
    );

    if (commandResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(commandResult.error),
        mapDomainErrorToHttpStatus(commandResult.error)
      );
    }

    const result = await withV2Span(
      context,
      'executeCreateFieldCommand',
      () => commandBus.execute<CreateFieldCommand, CreateFieldResult>(context, commandResult.value),
      {
        [TeableSpanAttributes.TABLE_ID]: tableId,
      }
    );

    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }

    this.invalidateFieldLoader(this.collectFieldInvalidateTableIds(tableId, [v2Field]));

    if (typeof v2Field.id === 'string') {
      const createdFieldId = v2Field.id;
      const shouldForceCompatLookupRead =
        v2Field.type === 'lookup' || v2Field.type === 'conditionalLookup';
      const createdField = await withV2Span(
        context,
        'materializeCreatedFieldVo',
        () =>
          this.materializeCreatedFieldVo(tableId, result.value.table, createdFieldId, context, {
            forceCompatLookupRead: shouldForceCompatLookupRead,
          }),
        {
          [TeableSpanAttributes.TABLE_ID]: tableId,
          [TeableSpanAttributes.FIELD_ID]: createdFieldId,
        }
      );

      if (hasAiConfig) {
        createdField.aiConfig = nextAiConfig as IFieldVo['aiConfig'];
      }

      return createdField;
    }

    throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
  }

  async planFieldCreate(tableId: string, fieldRo: IFieldRo): Promise<IPlanFieldVo> {
    return this.withReadOnlyPlanEvidence(() => this.planFieldCreateReadOnly(tableId, fieldRo));
  }

  private async planFieldCreateReadOnly(tableId: string, fieldRo: IFieldRo): Promise<IPlanFieldVo> {
    const v2Field = this.mapLegacyCreateFieldToV2(fieldRo);
    await this.assertCrossSpaceForV2Field(tableId, v2Field);
    const plan: IPlanFieldVo = { estimateTime: 0, updateCellCount: 0 };
    if (typeof v2Field.type !== 'string' || !isFieldRiskCandidate(v2Field.type)) return plan;

    const container = await this.v2ContainerService.getPreviewContainerForTable(tableId);
    if (!container) return plan;
    const context = await this.v2ContextFactory.createContext(container);
    const id = TableId.create(tableId);
    if (id.isErr()) return plan;
    const table = await container
      .resolve<TableQueryService>(v2CoreTokens.tableQueryService)
      .getById(context, id.value);
    if (table.isErr()) return plan;
    const command = CreateFieldCommand.create({
      tableId,
      baseId: table.value.baseId().toString(),
      field: v2Field,
    });
    if (command.isErr()) return plan;
    const refs = command.value.foreignTableReferences(context);
    if (refs.isErr()) return plan;
    const foreignRefs = refs.value.filter((ref) => !ref.foreignTableId.equals(id.value));
    const foreignTables = foreignRefs.length
      ? await container
          .resolve<IForeignTableLoaderService>(v2CoreTokens.foreignTableLoaderService)
          .load(context, { references: foreignRefs })
      : ok<ReadonlyArray<Table>, DomainError>([]);
    if (foreignTables.isErr()) return plan;
    const tables = [table.value, ...foreignTables.value];
    const field = resolveTableFieldInputName(command.value.field, [], {
      t: context.$t,
      hostTable: table.value,
      foreignTables: tables,
    }).andThen((resolved) =>
      parseTableFieldSpec(resolved, {
        isPrimary: false,
        executionContext: context,
        hostTable: table.value,
        foreignTables: tables,
      }).andThen((spec) => spec.createField({ baseId: table.value.baseId(), tableId: id.value }))
    );
    if (field.isErr()) return plan;
    const risk = await this.assessPlanComputationRisk(
      container,
      context,
      table.value,
      field.value,
      foreignTables.value
    );
    return { ...plan, ...risk };
  }

  async planFieldConvert(
    tableId: string,
    fieldId: string,
    updateFieldRo: IConvertFieldRo
  ): Promise<IPlanFieldConvertVo> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const context = await this.v2ContextFactory.createContext(container);
    const currentField = await this.getFieldFromV2(tableId, fieldId, context);
    const v2Field = this.mapConvertFieldToV2(
      updateFieldRo,
      currentField as Record<string, unknown>
    );
    await this.assertCrossSpaceForV2Field(
      tableId,
      v2Field,
      currentField as Record<string, unknown>
    );

    const result = await container
      .resolve<FieldConversionPreparationService>(v2CoreTokens.fieldConversionPreparationService)
      .prepare(context, { tableId, fieldId, field: { ...v2Field, updateMode: 'full' } });
    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }
    const dryRun = result.value;
    if (dryRun.isNoop || (!dryRun.requiresDataRewrite && dryRun.linkSideEffectCount === 0)) {
      return { skip: true };
    }

    const { sameCalculation, risk } = await this.assessConversion(container, context, dryRun);
    const { computationRisk, riskAssessmentFailed } = risk;
    // A display-only conditional rollup update still schedules a backfill. Keep
    // the graph skip when there is no positive risk, and show an advisory if the read failed.
    if (sameCalculation && !computationRisk) return { skip: true, ...risk };
    if (riskAssessmentFailed) {
      return dryRun.linkSideEffectCount > 0
        ? { ...risk, linkFieldCount: dryRun.linkSideEffectCount }
        : risk;
    }
    // A high-risk conversion already needs confirmation. Use its catalog estimate
    // rather than scanning the source to count the old field's nonempty cells.
    const affectedCellCount = !dryRun.requiresDataRewrite
      ? 0
      : computationRisk
        ? (computationRisk.rowCount ?? 0)
        : await this.countAffectedConversionCells(
            container.resolve<ITableRecordAggregationQueryRepository>(
              v2CoreTokens.tableRecordQueryRepository
            ),
            context,
            dryRun.table,
            dryRun.command.fieldId
          );
    return {
      updateCellCount: affectedCellCount,
      estimateTime: Math.floor(affectedCellCount / this.thresholdConfig.estimateCalcCelPerMs),
      linkFieldCount: dryRun.linkSideEffectCount,
      ...risk,
    };
  }

  /** Reuse the authorized preview's detached projection. Never acquire a write route here. */
  async conversionRiskChecks(
    container: DependencyContainer,
    context: IExecutionContext,
    facts: FieldConversionPreparation
  ): Promise<IPlanComputationRiskChecks> {
    if (!facts.requiresDataRewrite) return {};
    try {
      const { risk } = await this.assessConversion(container, context, facts);
      return risk;
    } catch {
      // The advisory cannot replace or block an otherwise valid impact preview.
      return { riskAssessmentFailed: true };
    }
  }

  private async assessConversion(
    container: DependencyContainer,
    context: IExecutionContext,
    facts: FieldConversionPreparation
  ): Promise<{ sameCalculation: boolean; risk: IPlanComputationRiskChecks }> {
    const projected = facts.projectedTable
      .getField((field) => field.id().equals(facts.command.fieldId))
      .unwrapOr(undefined);
    const sameCalculation =
      !!projected &&
      facts.linkSideEffectCount === 0 &&
      !facts.isTypeConversion &&
      this.sameConditionalCalculation(facts.previousField, projected);
    if (
      !projected ||
      !facts.requiresDataRewrite ||
      (sameCalculation && projected instanceof ConditionalLookupField)
    ) {
      return { sameCalculation, risk: {} };
    }
    const risk = await this.withReadOnlyPlanEvidence(() =>
      this.assessPlanComputationRisk(
        container,
        context,
        facts.table,
        projected,
        facts.foreignTables,
        facts.projectedTable
      )
    );
    return { sameCalculation, risk };
  }

  private withReadOnlyPlanEvidence<T>(read: () => Promise<T>): Promise<T> {
    // Effective policy lookups can also acquire a metadata container.
    return this.cls.runWith({ ...this.cls.get(), v2PreviewReadOnly: true }, read);
  }

  private async assessPlanComputationRisk(
    container: DependencyContainer,
    context: IExecutionContext,
    table: Table,
    field: Field,
    foreignTables: readonly Table[],
    projectedTable = table
  ): Promise<IPlanComputationRiskChecks> {
    if (!isFieldRiskCandidate(field.type().toString())) return {};
    const tableId = table.id().toString();
    const sourceId = conditionalRiskSourceTableId(field);
    const hasForeignSource = sourceId !== undefined && sourceId !== tableId;
    const source = hasForeignSource
      ? foreignTables.find((target) => target.id().toString() === sourceId)
      : undefined;
    if (hasForeignSource && !source) return {};

    try {
      if (!(await this.canReadWholePlanTable(container, context, table))) return {};
      if (source) {
        // Even a retained reference needs its own effective record read check.
        if (!(await this.canReadWholePlanTable(container, context, source))) return {};
        if (
          !source.baseId().equals(table.baseId()) &&
          (await this.v2ContainerService.getPreviewContainerForTable(source.id().toString())) !==
            container
        ) {
          return {};
        }
      }
    } catch {
      return {};
    }

    try {
      const computationRisk = await container
        .resolve<ComputedFieldBackfillService>(
          v2RecordRepositoryPostgresTokens.computedFieldBackfillService
        )
        .assessComputationRisk(context, projectedTable, field, source);
      return computationRisk ? { computationRisk } : {};
    } catch {
      return { riskAssessmentFailed: true };
    }
  }

  private async canReadWholePlanTable(
    container: DependencyContainer,
    context: IExecutionContext,
    table: Table
  ): Promise<boolean> {
    if (!this.permissionService) return false;
    await this.permissionService.validPermissions(
      table.id().toString(),
      ['record|read'],
      this.cls.get('accessTokenId')
    );
    const runner = container.resolve<RecordQueryPluginRunner>(v2CoreTokens.recordQueryPluginRunner);
    const prepared = await runner.prepare({
      kind: RecordQueryOperationKind.list,
      executionContext: context,
      table,
      payload: {},
    });
    if (prepared.isErr() || (await prepared.value.guard()).isErr()) return false;
    const scope = prepared.value.getScope();
    if (scope.isErr()) return false;
    const { recordSpec, skipRecordSpec, fieldMasks, readableFieldIds } = scope.value ?? {};
    // Catalog estimates, indexes and write history cover the whole table.
    return (
      !recordSpec &&
      !skipRecordSpec &&
      !fieldMasks?.length &&
      (readableFieldIds == null ||
        table.getFields().every((field) => readableFieldIds.has(field.id().toString())))
    );
  }

  private sameConditionalCalculation(previous: Field, next: Field): boolean {
    if (previous instanceof ConditionalLookupField && next instanceof ConditionalLookupField) {
      return previous.conditionalLookupOptions().equals(next.conditionalLookupOptions());
    }
    if (previous.type().toString() === 'conditionalRollup' && next.type().equals(previous.type())) {
      const before = previous as ConditionalRollupField;
      const after = next as ConditionalRollupField;
      return (
        before.config().equals(after.config()) &&
        before.expression().equals(after.expression()) &&
        before.timeZone()?.toString() === after.timeZone()?.toString()
      );
    }
    return false;
  }

  private async countAffectedConversionCells(
    repository: ITableRecordAggregationQueryRepository,
    context: IExecutionContext,
    table: Table,
    fieldId: FieldId
  ): Promise<number> {
    const aggregation = TableRecordAggregation.create([{ fieldId, statisticFunc: 'filled' }], []);
    const result = await repository.aggregate(context, table, aggregation);
    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }
    const raw = result.value.find(
      (value) => value.statisticFunc === 'filled' && value.fieldId.equals(fieldId)
    )?.value;
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count;
    const error = domainError.validation({
      code: 'field.conversion.aggregation_unavailable',
      message: 'Filled-cell aggregation evidence is unavailable for this conversion',
    });
    return throwV2Error(mapDomainErrorToHttpError(error), mapDomainErrorToHttpStatus(error));
  }

  async createFields(
    tableId: string,
    fieldRos: IFieldRo[],
    options?: CreateFieldsExecutionOptions
  ): Promise<IFieldVo[]> {
    if (!fieldRos.length) {
      return [];
    }

    const { commandBus, tableQueryService, context, table } =
      await this.getCreateFieldContext(tableId);
    const explicitDbFieldNames = new Set<string>();
    for (const fieldRo of fieldRos) {
      const rawFieldRo = fieldRo as Record<string, unknown>;
      const rawDbFieldName = rawFieldRo.dbFieldName;
      if (typeof rawDbFieldName !== 'string') {
        continue;
      }
      if (
        explicitDbFieldNames.has(rawDbFieldName) ||
        this.hasDuplicatedDbFieldName(table, rawDbFieldName)
      ) {
        throw new CustomHttpException(
          `Db Field name ${rawDbFieldName} already exists in this table`,
          getDefaultCodeByStatus(HttpStatus.BAD_REQUEST)
        );
      }
      explicitDbFieldNames.add(rawDbFieldName);
    }

    const preparedFields = await Promise.all(
      fieldRos.map((fieldRo) =>
        this.prepareLegacyCreateField(fieldRo, table, tableQueryService, context)
      )
    );
    const commandResult = CreateFieldsCommand.create(
      {
        baseId: table.baseId().toString(),
        tableId,
        fields: preparedFields.map((field) => field.v2Field),
      },
      options ? { columnMeta: options.columnMeta } : undefined
    );

    if (commandResult.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(commandResult.error),
        mapDomainErrorToHttpStatus(commandResult.error)
      );
    }

    // Legacy paste expansion did not record a field-history entry. Keep that
    // caller policy local, without changing CLS, window identity, or replay modes.
    const executionContext: IExecutionContext =
      options?.recordUndo === false && context.undoRedo?.mode == null
        ? { ...context, undoRedo: { ...context.undoRedo, mode: 'normal' } }
        : context;

    const result = await commandBus.execute<CreateFieldsCommand, CreateFieldsResult>(
      executionContext,
      commandResult.value
    );

    if (result.isErr()) {
      throwV2Error(
        mapDomainErrorToHttpError(result.error),
        mapDomainErrorToHttpStatus(result.error)
      );
    }

    this.invalidateFieldLoader(
      this.collectFieldInvalidateTableIds(
        tableId,
        preparedFields.map((field) => field.v2Field)
      )
    );

    return await Promise.all(
      preparedFields.map(async ({ v2Field, hasAiConfig, nextAiConfig }) => {
        if (typeof v2Field.id !== 'string') {
          throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
        }

        const shouldForceCompatLookupRead =
          v2Field.type === 'lookup' || v2Field.type === 'conditionalLookup';

        const createdField = await this.materializeCreatedFieldVo(
          tableId,
          result.value.table,
          v2Field.id,
          context,
          {
            forceCompatLookupRead: shouldForceCompatLookupRead,
          }
        );

        if (hasAiConfig) {
          createdField.aiConfig = nextAiConfig as IFieldVo['aiConfig'];
        }

        return createdField;
      })
    );
  }

  async duplicateField(
    tableId: string,
    fieldId: string,
    duplicateFieldRo: IDuplicateFieldRo,
    _windowId?: string
  ): Promise<IFieldVo> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const tableQueryService = container.resolve<TableQueryService>(v2CoreTokens.tableQueryService);
    const context = await this.v2ContextFactory.createContext(container);

    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      throw new HttpException('Invalid table id', HttpStatus.BAD_REQUEST);
    }

    const tableResult = await tableQueryService.getById(context, tableIdResult.value);
    if (tableResult.isErr()) {
      throwV2Error(tableResult.error, mapDomainErrorToHttpStatus(tableResult.error));
    }

    // If the source field's foreign table lives in a different space, the v2
    // duplicate command would happily clone the cross-space relationship —
    // bypassing the field-supplement rejection. Detect this up front and ask
    // the caller to confirm before degrading the duplicate to single line text.
    const sourceFieldRaw = await this.prismaService.txClient().field.findUnique({
      where: { id: fieldId, deletedTime: null },
      select: {
        id: true,
        name: true,
        type: true,
        isLookup: true,
        options: true,
        lookupOptions: true,
      },
    });
    if (sourceFieldRaw) {
      const isCrossSpace = await this.fieldReferenceAdmission.isCrossSpaceField(
        tableId,
        sourceFieldRaw
      );
      if (isCrossSpace) {
        return this.duplicateCrossSpaceFieldAsText(
          tableId,
          fieldId,
          duplicateFieldRo,
          context,
          container
        );
      }
    }

    const duplicateResult = await executeDuplicateFieldEndpoint(
      context,
      {
        baseId: tableResult.value.baseId().toString(),
        tableId,
        fieldId,
        includeRecordValues: true,
        newFieldName: duplicateFieldRo.name,
        viewId: duplicateFieldRo.viewId,
      },
      commandBus
    );

    if (!(duplicateResult.status === 200 && duplicateResult.body.ok)) {
      if (!duplicateResult.body.ok) {
        throwV2Error(duplicateResult.body.error, duplicateResult.status);
      }
      throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
    }

    const duplicatedFieldId = duplicateResult.body.data.newFieldId;

    this.invalidateFieldLoader([tableId]);

    return this.getFieldFromV2(tableId, duplicatedFieldId, context);
  }

  private async duplicateCrossSpaceFieldAsText(
    tableId: string,
    sourceFieldId: string,
    duplicateFieldRo: IDuplicateFieldRo,
    context: IExecutionContext,
    container: { resolve<T>(token: unknown): T }
  ): Promise<IFieldVo> {
    const created = await this.createField(tableId, {
      name: duplicateFieldRo.name,
      type: FieldType.SingleLineText,
    });
    await this.copyFieldValuesAsText(tableId, sourceFieldId, created.id, context, container);
    return created;
  }

  private async copyFieldValuesAsText(
    tableId: string,
    sourceFieldId: string,
    targetFieldId: string,
    context: IExecutionContext,
    container: { resolve<T>(token: unknown): T }
  ): Promise<void> {
    const queryBus = container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const pageSize = 1000;
    let offset = 0;

    for (;;) {
      const query = ListTableRecordsQuery.create({
        tableId,
        projection: [sourceFieldId],
        fieldKeyType: FieldKeyType.Id,
        ignoreViewQuery: true,
        limit: pageSize,
        offset,
      });
      if (query.isErr()) {
        throwV2Error(
          mapDomainErrorToHttpError(query.error),
          mapDomainErrorToHttpStatus(query.error)
        );
      }
      const listed = await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(
        context,
        query.value
      );
      if (listed.isErr()) {
        throwV2Error(
          mapDomainErrorToHttpError(listed.error),
          mapDomainErrorToHttpStatus(listed.error)
        );
      }
      const records = listed.value.records;
      if (records.length === 0) {
        return;
      }
      const updates = records.flatMap((record) => {
        const text = stringifyCrossSpaceCellValue(record.fields[sourceFieldId]);
        if (text == null) {
          return [];
        }
        return [
          {
            id: record.id,
            fields: { [targetFieldId]: text },
          },
        ];
      });
      if (updates.length > 0) {
        const updated = await executeUpdateRecordsEndpoint(
          context,
          {
            tableId,
            fieldKeyType: FieldKeyType.Id,
            records: updates,
          },
          commandBus
        );
        if (!(updated.status === 200 && updated.body.ok)) {
          if (!updated.body.ok) {
            throwV2Error(updated.body.error, updated.status);
          }
          throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
        }
      }
      if (records.length < pageSize) {
        return;
      }
      offset += pageSize;
    }
  }

  async deleteField(tableId: string, fieldId: string): Promise<void> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const tableQueryService = container.resolve<TableQueryService>(v2CoreTokens.tableQueryService);
    const context = await this.v2ContextFactory.createContext(container, {
      useRequestAbortSignal: true,
    });
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      throw new HttpException('Invalid table id', HttpStatus.BAD_REQUEST);
    }

    const tableResult = await tableQueryService.getById(context, tableIdResult.value);
    if (tableResult.isErr()) {
      throwV2Error(tableResult.error, mapDomainErrorToHttpStatus(tableResult.error));
    }

    const result = await executeDeleteFieldEndpoint(
      context,
      {
        baseId: tableResult.value.baseId().toString(),
        tableId,
        fieldId,
      },
      commandBus
    );

    if (result.status === 200 && result.body.ok) {
      this.invalidateFieldLoader([tableId]);
      return;
    }

    if (!result.body.ok) {
      throwV2Error(result.body.error, result.status);
    }

    throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
  }

  async deleteFields(tableId: string, fieldIds: string[]): Promise<void> {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const tableQueryService = container.resolve<TableQueryService>(v2CoreTokens.tableQueryService);
    const context = await this.v2ContextFactory.createContext(container, {
      useRequestAbortSignal: true,
    });
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      throw new HttpException('Invalid table id', HttpStatus.BAD_REQUEST);
    }

    const tableResult = await tableQueryService.getById(context, tableIdResult.value);
    if (tableResult.isErr()) {
      throwV2Error(tableResult.error, mapDomainErrorToHttpStatus(tableResult.error));
    }

    const commandResult = DeleteFieldsCommand.create({
      baseId: tableResult.value.baseId().toString(),
      tableId,
      fieldIds,
    });
    if (commandResult.isErr()) {
      throwV2Error(
        {
          code: commandResult.error.code,
          message: commandResult.error.message,
          tags: commandResult.error.tags,
          details: commandResult.error.details,
        },
        HttpStatus.BAD_REQUEST
      );
    }

    const result = await commandBus.execute(context, commandResult.value);
    if (result.isErr()) {
      throwV2Error(
        {
          code: result.error.code,
          message: result.error.message,
          tags: result.error.tags,
          details: result.error.details,
        },
        mapDomainErrorToHttpStatus(result.error)
      );
    }

    this.invalidateFieldLoader([tableId]);
  }

  async updateField(tableId: string, fieldId: string, updateFieldRo: IUpdateFieldRo) {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const context = await this.v2ContextFactory.createContext(container);
    const currentField = await this.getFieldFromV2(tableId, fieldId, context);
    const isLookup = Boolean(currentField.isLookup || currentField.isConditionalLookup);
    if (updateFieldRo.unique && !checkFieldUniqueValidationEnabled(currentField.type, isLookup)) {
      throw new CustomHttpException(
        `Field ${currentField.name}[${fieldId}] does not support field value unique validation`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.field.uniqueUnsupportedType',
            context: { name: currentField.name, fieldId },
          },
        }
      );
    }
    if (updateFieldRo.notNull && !checkFieldNotNullValidationEnabled(currentField.type, isLookup)) {
      throw new CustomHttpException(
        `Field ${currentField.name}[${fieldId}] does not support not null validation`,
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    if (
      updateFieldRo.options?.trackedFieldIds !== undefined &&
      (isLookup ||
        (currentField.type !== FieldType.LastModifiedTime &&
          currentField.type !== FieldType.LastModifiedBy))
    ) {
      throw new CustomHttpException(
        'trackedFieldIds can only be patched on last modified time or last modified by fields',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    this.assertPatchableFieldOptions(currentField, updateFieldRo, fieldId);

    const v2Field = this.mapLegacyUpdateFieldToV2(
      updateFieldRo,
      currentField as Record<string, unknown>
    );
    await this.assertSameSpaceForV2FieldPatch(tableId, v2Field);
    const v2Input = {
      tableId,
      fieldId,
      field: v2Field,
    };

    const result = await executeUpdateFieldEndpoint(context, v2Input, commandBus);

    if (result.status === 200 && result.body.ok) {
      this.invalidateFieldLoader(
        this.collectFieldInvalidateTableIds(tableId, [
          currentField as Record<string, unknown>,
          v2Field,
        ])
      );
      return this.getFieldFromV2(tableId, fieldId, context);
    }

    if (!result.body.ok) {
      throwV2Error(result.body.error, result.status);
    }

    throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
  }

  /**
   * Read-only input preparation for candidate-schema validation.
   * Uses only the caller's already-loaded authoritative table aggregate: it never acquires a
   * container, routes a data connection, or hydrates foreign resources.
   */
  prepareConvertFieldInput(
    table: Table,
    fieldId: string,
    field: IConvertFieldRo
  ): Result<{ tableId: string; fieldId: string; field: Record<string, unknown> }, DomainError> {
    const fieldIdResult = FieldId.create(fieldId);
    if (fieldIdResult.isErr()) return err(fieldIdResult.error);
    const fieldResult = table.getField((candidate) => candidate.id().equals(fieldIdResult.value));
    if (fieldResult.isErr()) return err(fieldResult.error);
    const fieldDto = mapFieldToDto(fieldResult.value, table.primaryFieldId());
    if (fieldDto.isErr()) {
      return err(
        domainError.infrastructure({
          code: 'field.conversion_preview_metadata_unavailable',
          message: 'Field metadata is insufficient for a conversion preview',
          cause: fieldDto.error,
        })
      );
    }
    const currentField = this.normalizeFieldVo(fieldDto.value);
    // The loaded aggregate already carries sibling link metadata; never follow a foreign table.
    this.enrichLookupLinkMetadata(currentField, (linkFieldId) => {
      const linkId = FieldId.create(linkFieldId);
      if (linkId.isErr()) return undefined;
      const link = table.getField((candidate) => candidate.id().equals(linkId.value));
      if (link.isErr()) return undefined;
      const linkDto = mapFieldToDto(link.value, table.primaryFieldId());
      return linkDto.isOk() ? (linkDto.value as Record<string, unknown>) : undefined;
    });
    return ok({
      tableId: table.id().toString(),
      fieldId,
      field: {
        ...this.mapConvertFieldToV2(field, currentField as Record<string, unknown>),
        updateMode: 'full',
      },
    });
  }

  async convertField(
    tableId: string,
    fieldId: string,
    convertFieldRo: IConvertFieldRo,
    executionOptions?: ConvertFieldExecutionOptions
  ) {
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const context = await this.v2ContextFactory.createContext(container);
    if (executionOptions?.undoRedoMode) {
      context.undoRedo = { mode: executionOptions.undoRedoMode };
    }
    if (executionOptions?.suppressWindowId) {
      delete context.windowId;
    }
    let currentField: IFieldVo | undefined;
    const executeConvert = async () => {
      currentField = await this.getFieldFromV2(tableId, fieldId, context);
      // v2 uses UpdateFieldCommand for both update and convert
      const v2Input = {
        tableId,
        fieldId,
        field: {
          ...this.mapConvertFieldToV2(convertFieldRo, currentField as Record<string, unknown>),
          updateMode: 'full',
        },
      };
      await this.assertSameSpaceForV2FieldPatch(tableId, v2Input.field);

      const result = await executeUpdateFieldEndpoint(context, v2Input, commandBus);
      if (result.status === 200 && result.body.ok) {
        return;
      }
      if (!result.body.ok) {
        throwV2Error(result.body.error, result.status);
      }
      throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
    };
    if (this.tableIndexService) {
      await this.tableIndexService.withQueryIndexesForFieldConversion(
        tableId,
        fieldId,
        convertFieldRo.type,
        executeConvert,
        {
          targetIsLookup: convertFieldRo.isLookup,
          targetIsConditionalLookup: convertFieldRo.isConditionalLookup,
        }
      );
    } else {
      await executeConvert();
    }

    const updatedField = await this.getFieldFromV2(tableId, fieldId, context);
    const convertOptions = convertFieldRo.options;
    if (
      convertFieldRo.type === FieldType.Link &&
      convertOptions &&
      typeof convertOptions === 'object' &&
      'isOneWay' in convertOptions &&
      convertOptions.isOneWay === false &&
      updatedField.type === FieldType.Link &&
      'options' in updatedField &&
      updatedField.options &&
      typeof updatedField.options === 'object'
    ) {
      Object.assign(updatedField.options, { isOneWay: false });
    }

    const getForeignTableId = (options: unknown): string | undefined => {
      if (
        options &&
        typeof options === 'object' &&
        'foreignTableId' in options &&
        typeof options.foreignTableId === 'string'
      ) {
        return options.foreignTableId;
      }
      return undefined;
    };
    const tableIdsToInvalidate = [tableId];
    const currentOptions =
      currentField && typeof currentField === 'object' && 'options' in currentField
        ? currentField.options
        : undefined;
    const updatedOptions = 'options' in updatedField ? updatedField.options : undefined;
    const currentForeignTableId = getForeignTableId(currentOptions);
    const updatedForeignTableId = getForeignTableId(updatedOptions);
    if (currentForeignTableId) {
      tableIdsToInvalidate.push(currentForeignTableId);
    }
    if (updatedForeignTableId) {
      tableIdsToInvalidate.push(updatedForeignTableId);
    }
    this.invalidateFieldLoader(tableIdsToInvalidate);

    return updatedField;
  }

  async replayModifiedOps(
    modifiedOps: Readonly<Record<string, Readonly<Record<string, readonly IOtOperation[]>>>>,
    direction: 'old' | 'new',
    undoRedoMode: 'undo' | 'redo'
  ): Promise<void> {
    for (const [tableId, opsByRecordId] of Object.entries(modifiedOps)) {
      const container = await this.v2ContainerService.getContainerForTable(tableId);
      const commandBus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const context = await this.v2ContextFactory.createContext(container);
      context.undoRedo = { mode: undoRedoMode };
      delete context.windowId;

      for (const [recordId, ops] of Object.entries(opsByRecordId)) {
        const fields: Record<string, unknown> = {};
        for (const op of ops) {
          if (!Array.isArray(op.p) || op.p[0] !== 'fields') {
            continue;
          }
          const fieldPath = op.p[1];
          if (typeof fieldPath !== 'string') {
            continue;
          }
          fields[fieldPath] = (direction === 'old' ? op.od : op.oi) ?? null;
        }

        if (!Object.keys(fields).length) {
          continue;
        }

        const result = await executeUpdateRecordEndpoint(
          context,
          {
            tableId,
            recordId,
            fields,
            fieldKeyType: FieldKeyType.Id,
            typecast: false,
          },
          commandBus
        );

        if (!(result.status === 200 && result.body.ok)) {
          if (!result.body.ok) {
            throwV2Error(result.body.error, result.status);
          }
          throw new HttpException(internalServerError, HttpStatus.INTERNAL_SERVER_ERROR);
        }
      }
    }
  }

  /**
   * Map v1 IConvertFieldRo to v2 UpdateFieldCommand field input.
   *
   * v1 represents conditional lookups/rollups differently from v2:
   * - v1 conditional lookup: type=innerType + isConditionalLookup + lookupOptions
   * - v2 conditional lookup: type='conditionalLookup' + options with condition
   * - v1 rollup: type='rollup' + options with linkFieldId/lookupFieldId/expression
   * - v2 rollup: type='rollup' + config with linkFieldId/lookupFieldId + options with expression
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity
  private mapConvertFieldToV2(
    ro: IConvertFieldRo,
    currentField?: Record<string, unknown>
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {};
    if (ro.name != null) base.name = ro.name;
    if (Object.hasOwn(ro, 'description')) {
      base.description = ro.description ?? null;
    }
    if (ro.notNull != null) base.notNull = ro.notNull;
    if (ro.unique != null) base.unique = ro.unique;
    if ((ro as Record<string, unknown>).dbFieldName != null) {
      base.dbFieldName = (ro as Record<string, unknown>).dbFieldName;
    }
    if (Object.hasOwn(ro, 'aiConfig')) {
      base.aiConfig = ro.aiConfig ?? null;
    }

    // Case 1: Conditional Rollup
    if (ro.type === 'conditionalRollup') {
      const opts = (ro.options ?? {}) as Record<string, unknown>;
      const hasShowAs = Object.hasOwn(opts, 'showAs');
      const shouldClearShowAs =
        !hasShowAs && currentField?.type === 'conditionalRollup' && currentField?.options != null;
      const currentOpts =
        currentField?.type === 'conditionalRollup'
          ? (currentField.options as Record<string, unknown> | undefined)
          : undefined;
      const fullConfig = opts.foreignTableId != null && opts.lookupFieldId != null;
      const effective = currentOpts && !fullConfig ? { ...currentOpts, ...opts } : opts;
      const condition: Record<string, unknown> = {
        ...(effective.filter ? { filter: effective.filter } : {}),
        ...(effective.sort ? { sort: effective.sort } : {}),
        ...(effective.limit != null ? { limit: effective.limit } : {}),
      };
      const shouldIncludeConfig =
        ['foreignTableId', 'lookupFieldId', 'filter', 'sort', 'limit', 'baseId'].some((key) =>
          Object.hasOwn(opts, key)
        ) &&
        effective.foreignTableId != null &&
        effective.lookupFieldId != null;
      return {
        ...base,
        type: 'conditionalRollup',
        ...this.getResultTypePair(ro as Record<string, unknown>),
        options: {
          ...(opts.expression != null ? { expression: opts.expression } : {}),
          ...(opts.formatting != null ? { formatting: opts.formatting } : {}),
          ...(opts.timeZone != null ? { timeZone: opts.timeZone } : {}),
          ...(opts.showAs != null ? { showAs: opts.showAs } : {}),
          ...(shouldClearShowAs ? { showAs: null } : {}),
        },
        ...(shouldIncludeConfig
          ? {
              config: {
                ...(effective.baseId != null ? { baseId: effective.baseId } : {}),
                foreignTableId: effective.foreignTableId,
                lookupFieldId: effective.lookupFieldId,
                condition,
              },
            }
          : {}),
      };
    }

    // Case 2: Conditional Lookup
    if (ro.isConditionalLookup) {
      const lookupOpts = ro.lookupOptions as Record<string, unknown> | undefined;
      const opts =
        ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
          ? (ro.options as Record<string, unknown>)
          : {};
      const roRecord = ro as Record<string, unknown>;
      const currentLookupOpts =
        currentField?.lookupOptions &&
        typeof currentField.lookupOptions === 'object' &&
        !Array.isArray(currentField.lookupOptions)
          ? (currentField.lookupOptions as Record<string, unknown>)
          : undefined;
      const normalizeConditionalLookupConfig = (value?: Record<string, unknown>) => ({
        baseId: value?.baseId,
        foreignTableId: value?.foreignTableId,
        lookupFieldId: value?.lookupFieldId,
        isUnique: value?.isUnique === true,
        filter: value?.filter ?? null,
        sort: value?.sort ?? undefined,
        limit: value?.limit ?? undefined,
      });
      const nextLookupConfig = normalizeConditionalLookupConfig(lookupOpts);
      const prevLookupConfig = normalizeConditionalLookupConfig(currentLookupOpts);
      const shouldUpdateCondition =
        JSON.stringify(nextLookupConfig) !== JSON.stringify(prevLookupConfig);
      const currentCellValueType =
        typeof currentField?.cellValueType === 'string' ? currentField.cellValueType : undefined;
      const currentIsMultipleCellValue =
        typeof currentField?.isMultipleCellValue === 'boolean'
          ? currentField.isMultipleCellValue
          : undefined;
      const shouldSkipFormulaStringFallback =
        ro.type === FieldType.Formula &&
        typeof roRecord.cellValueType !== 'string' &&
        currentCellValueType === CellValueType.String &&
        opts.formatting != null;
      return {
        ...base,
        type: 'conditionalLookup',
        ...(typeof roRecord.cellValueType === 'string'
          ? { cellValueType: roRecord.cellValueType }
          : currentCellValueType && !shouldSkipFormulaStringFallback
            ? { cellValueType: currentCellValueType }
            : {}),
        ...(typeof roRecord.isMultipleCellValue === 'boolean'
          ? { isMultipleCellValue: roRecord.isMultipleCellValue }
          : typeof currentIsMultipleCellValue === 'boolean'
            ? { isMultipleCellValue: currentIsMultipleCellValue }
            : typeof roRecord.cellValueType === 'string' ||
                (currentCellValueType && !shouldSkipFormulaStringFallback)
              ? // The v1 vo omits isMultipleCellValue when false; the v2 command
                // validates the result-type pair together, so make the default
                // explicit whenever a cellValueType is forwarded.
                { isMultipleCellValue: false }
              : {}),
        options: {
          ...(lookupOpts && shouldUpdateCondition
            ? {
                ...(lookupOpts.baseId != null ? { baseId: lookupOpts.baseId } : {}),
                foreignTableId: lookupOpts.foreignTableId,
                lookupFieldId: lookupOpts.lookupFieldId,
                ...(lookupOpts.isUnique !== undefined || currentLookupOpts?.isUnique === true
                  ? { isUnique: lookupOpts.isUnique ?? false }
                  : {}),
                condition: {
                  ...(lookupOpts.filter ? { filter: lookupOpts.filter } : {}),
                  ...(lookupOpts.sort ? { sort: lookupOpts.sort } : {}),
                  ...(lookupOpts.limit != null ? { limit: lookupOpts.limit } : {}),
                },
              }
            : {}),
          // Keep v1 convert semantics for conditional lookup inner field:
          // the looked-up field type/options can be updated independently from condition.
          ...(typeof ro.type === 'string' ? { innerType: ro.type } : {}),
          ...(Object.keys(opts).length > 0 ? { innerOptions: opts } : {}),
        },
      };
    }

    // Case 3: Regular Lookup (non-conditional)
    // Lookup-of-formula must stay on the lookup path. Falling through to Case 5
    // treats foreign formula expressions as host formulas and blocks convert (T6332).
    if (ro.isLookup && ro.lookupOptions && ro.type !== FieldType.Rollup) {
      const lookupOpts = ro.lookupOptions as Record<string, unknown>;
      const currentLookupOpts =
        currentField?.lookupOptions &&
        typeof currentField.lookupOptions === 'object' &&
        !Array.isArray(currentField.lookupOptions)
          ? (currentField.lookupOptions as Record<string, unknown>)
          : undefined;
      const opts =
        ro.options && typeof ro.options === 'object' && !Array.isArray(ro.options)
          ? (ro.options as Record<string, unknown>)
          : undefined;
      const currentOpts =
        currentField?.options &&
        typeof currentField.options === 'object' &&
        !Array.isArray(currentField.options)
          ? (currentField.options as Record<string, unknown>)
          : undefined;
      const hasShowAs = opts ? Object.hasOwn(opts, 'showAs') : false;
      const shouldClearShowAs =
        !hasShowAs && currentField?.isLookup === true && currentOpts?.showAs != null;
      const hasFilterPatch = Object.hasOwn(lookupOpts, 'filter');
      const hasSortPatch = Object.hasOwn(lookupOpts, 'sort');
      const hasLimitPatch = Object.hasOwn(lookupOpts, 'limit');
      const shouldClearFilter = !hasFilterPatch && currentLookupOpts?.filter !== undefined;
      const shouldClearSort = !hasSortPatch && currentLookupOpts?.sort !== undefined;
      const shouldClearLimit = !hasLimitPatch && currentLookupOpts?.limit !== undefined;
      const lookupOptions: Record<string, unknown> = {
        ...(lookupOpts.linkFieldId != null ? { linkFieldId: lookupOpts.linkFieldId } : {}),
        ...(lookupOpts.isUnique !== undefined || currentLookupOpts?.isUnique === true
          ? { isUnique: lookupOpts.isUnique ?? false }
          : {}),
        ...(lookupOpts.lookupFieldId != null ? { lookupFieldId: lookupOpts.lookupFieldId } : {}),
        ...(lookupOpts.foreignTableId != null ? { foreignTableId: lookupOpts.foreignTableId } : {}),
        ...(hasFilterPatch || shouldClearFilter ? { filter: lookupOpts.filter } : {}),
        ...(hasSortPatch || shouldClearSort ? { sort: lookupOpts.sort } : {}),
        ...(hasLimitPatch || shouldClearLimit ? { limit: lookupOpts.limit } : {}),
        ...(shouldClearShowAs ? { showAs: null } : {}),
      };
      // Display-only options for the looked-up value. Never forward formula expression —
      // lookup values come from the foreign field, not host formula evaluation.
      const displayOpts = extractLookupDisplayOptionsPatch(opts) ?? {};
      const innerOptions =
        Object.keys(displayOpts).length > 0 || shouldClearShowAs
          ? {
              ...displayOpts,
              ...(shouldClearShowAs ? { showAs: null } : {}),
            }
          : undefined;
      return {
        ...base,
        type: 'lookup',
        options: lookupOptions,
        ...(innerOptions ? { innerOptions } : {}),
      };
    }

    // Case 4: Regular Rollup
    if (ro.type === 'rollup') {
      const opts = (ro.options ?? {}) as Record<string, unknown>;
      const lookupOpts =
        ro.lookupOptions && typeof ro.lookupOptions === 'object' && !Array.isArray(ro.lookupOptions)
          ? (ro.lookupOptions as Record<string, unknown>)
          : undefined;
      const currentLookupOpts =
        currentField?.lookupOptions &&
        typeof currentField.lookupOptions === 'object' &&
        !Array.isArray(currentField.lookupOptions)
          ? (currentField.lookupOptions as Record<string, unknown>)
          : undefined;
      const currentOpts =
        currentField?.options &&
        typeof currentField.options === 'object' &&
        !Array.isArray(currentField.options)
          ? (currentField.options as Record<string, unknown>)
          : undefined;
      const linkFieldId = opts.linkFieldId ?? lookupOpts?.linkFieldId;
      const lookupFieldId = opts.lookupFieldId ?? lookupOpts?.lookupFieldId;
      const foreignTableId = opts.foreignTableId ?? lookupOpts?.foreignTableId;
      const hasShowAs = Object.hasOwn(opts, 'showAs');
      const hasExpressionPatch = Object.hasOwn(opts, 'expression');
      const shouldClearShowAs =
        !hasShowAs && currentField?.type === 'rollup' && currentField?.options != null;
      const expression =
        typeof opts.expression === 'string'
          ? opts.expression
          : !hasExpressionPatch && typeof currentOpts?.expression === 'string'
            ? currentOpts.expression
            : undefined;
      const shouldIncludeConfig =
        linkFieldId != null && lookupFieldId != null && foreignTableId != null;
      // Filter/sort/limit for linked rollups live on lookupOptions (v1) / config (v2).
      // When lookupOptions is present, omit-means-clear (same as regular lookup).
      // When lookupOptions is absent, preserve current filter/sort/limit so expression-only
      // converts do not wipe More options filters.
      const hasFilterPatch =
        (lookupOpts != null && Object.hasOwn(lookupOpts, 'filter')) ||
        Object.hasOwn(opts, 'filter');
      const hasSortPatch =
        (lookupOpts != null && Object.hasOwn(lookupOpts, 'sort')) || Object.hasOwn(opts, 'sort');
      const hasLimitPatch =
        (lookupOpts != null && Object.hasOwn(lookupOpts, 'limit')) || Object.hasOwn(opts, 'limit');
      const shouldClearFilter =
        lookupOpts != null && !hasFilterPatch && currentLookupOpts?.filter !== undefined;
      const shouldClearSort =
        lookupOpts != null && !hasSortPatch && currentLookupOpts?.sort !== undefined;
      const shouldClearLimit =
        lookupOpts != null && !hasLimitPatch && currentLookupOpts?.limit !== undefined;
      const filter = hasFilterPatch
        ? (lookupOpts?.filter ?? opts.filter)
        : shouldClearFilter
          ? null
          : currentLookupOpts?.filter;
      const sort = hasSortPatch
        ? (lookupOpts?.sort ?? opts.sort)
        : shouldClearSort
          ? null
          : currentLookupOpts?.sort;
      const limit = hasLimitPatch
        ? (lookupOpts?.limit ?? opts.limit)
        : shouldClearLimit
          ? null
          : currentLookupOpts?.limit;
      const includeFilter = hasFilterPatch || shouldClearFilter || filter !== undefined;
      const includeSort = hasSortPatch || shouldClearSort || sort !== undefined;
      const includeLimit = hasLimitPatch || shouldClearLimit || limit !== undefined;
      return {
        ...base,
        type: 'rollup',
        options: {
          ...(expression != null ? { expression } : {}),
          ...(opts.formatting != null ? { formatting: opts.formatting } : {}),
          ...(opts.timeZone != null ? { timeZone: opts.timeZone } : {}),
          ...(opts.showAs != null ? { showAs: opts.showAs } : {}),
          ...(shouldClearShowAs ? { showAs: null } : {}),
        },
        ...(shouldIncludeConfig
          ? {
              config: {
                linkFieldId,
                lookupFieldId,
                foreignTableId,
                ...(includeFilter ? { filter } : {}),
                ...(includeSort ? { sort } : {}),
                ...(includeLimit ? { limit } : {}),
              },
            }
          : {}),
      };
    }

    // Case 5: Formula
    if (ro.type === 'formula') {
      const opts = (ro.options ?? {}) as Record<string, unknown>;
      const currentOpts =
        currentField?.options && typeof currentField.options === 'object'
          ? (currentField.options as Record<string, unknown>)
          : undefined;
      const hasShowAs = Object.hasOwn(opts, 'showAs');
      const hasExpressionPatch = Object.hasOwn(opts, 'expression');
      const shouldClearShowAs =
        !hasShowAs && currentField?.type === 'formula' && currentField?.options != null;
      const zodDefaultExpressions = new Set(['LAST_MODIFIED_TIME()', 'CREATED_TIME()']);
      const newExpression = typeof opts.expression === 'string' ? opts.expression : undefined;
      const currentExpression =
        currentOpts && typeof currentOpts.expression === 'string'
          ? currentOpts.expression
          : undefined;
      const expression =
        newExpression && zodDefaultExpressions.has(newExpression) && currentExpression
          ? currentExpression
          : (newExpression ??
            (!hasExpressionPatch && currentExpression != null ? currentExpression : undefined));

      return {
        ...base,
        type: 'formula',
        options: {
          ...(expression != null ? { expression } : {}),
          ...(opts.timeZone != null ? { timeZone: opts.timeZone } : {}),
          ...(opts.formatting != null ? { formatting: opts.formatting } : {}),
          ...(opts.showAs != null ? { showAs: opts.showAs } : {}),
          ...(shouldClearShowAs ? { showAs: null } : {}),
        },
      };
    }

    // Case 6: Default pass-through
    const shouldClearShowAsOnPassThrough =
      (ro.type === FieldType.SingleLineText || ro.type === FieldType.Number) &&
      ro.options != null &&
      typeof ro.options === 'object' &&
      !Array.isArray(ro.options) &&
      !Object.hasOwn(ro.options, 'showAs') &&
      currentField?.type === ro.type &&
      currentField?.options != null;

    const passThroughOptions =
      shouldClearShowAsOnPassThrough && ro.options && typeof ro.options === 'object'
        ? { ...(ro.options as Record<string, unknown>), showAs: null }
        : ro.options;

    return {
      ...base,
      type: ro.type,
      options: passThroughOptions,
    };
  }
}

function stringifyCrossSpaceCellValue(value: unknown): string | null {
  if (value == null || value === '') {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => stringifyCrossSpaceCellValue(item))
      .filter((item): item is string => item != null && item !== '');
    return parts.length > 0 ? parts.join(', ') : null;
  }
  if (typeof value === 'object' && 'title' in value) {
    const title = (value as { title?: unknown }).title;
    return title == null ? null : String(title);
  }
  return String(value);
}

/** Narrow a JSON value to a plain object record, dropping arrays and primitives. */
function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
