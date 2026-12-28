/* eslint-disable sonarjs/no-duplicate-string */
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FieldKeyType, HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  createRecordsRoSchema,
  getRecordQuerySchema,
  getRecordsRoSchema,
  updateRecordRoSchema,
  deleteRecordsQuerySchema,
  getRecordHistoryQuerySchema,
  updateRecordsRoSchema,
  recordGetCollaboratorsRoSchema,
  formSubmitRoSchema,
  optionalRecordOrderSchema,
  insertAttachmentRoSchema,
  syncRecordsRoSchema,
  upsertRecordsRoSchema,
} from '@teable/openapi';
import type {
  IAutoFillCellVo,
  IButtonClickVo,
  ICreateRecordsVo,
  IRecord,
  IRecordGetCollaboratorsVo,
  IRecordStatusVo,
  IRecordsVo,
  ICreateRecordsRo,
  IDeleteRecordsQuery,
  IGetRecordQuery,
  IGetRecordHistoryQuery,
  IGetRecordsRo,
  IRecordGetCollaboratorsRo,
  IRecordInsertOrderRo,
  IUpdateRecordRo,
  IUpdateRecordsRo,
  IFormSubmitRo,
  ISyncRecordsRo,
  ISyncRecordsVo,
  IUpsertRecordsRo,
  IUpsertRecordsVo,
  IInsertAttachmentRo,
} from '@teable/openapi';
import type { Response } from 'express';
import { ClsService } from 'nestjs-cls';
import { z } from 'zod';
import { CustomHttpException } from '../../../custom.exception';
import { PerformanceCacheService } from '../../../performance-cache';
import { generateRecordCacheKey } from '../../../performance-cache/generate-keys';
import type { IRecordReadLimitsVo } from '../../../share-db/interface';
import type { IClsStore } from '../../../types/cls';
import { filterHasMe } from '../../../utils/filter-has-me';
import { ZodValidationPipe } from '../../../zod.validation.pipe';
import { AttachmentFileInterceptor } from '../../attachments/attachment-file.interceptor';
import { AllowAnonymous } from '../../auth/decorators/allow-anonymous.decorator';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionService } from '../../auth/permission.service';
import { UseExplicitV2Attribution } from '../../canary/decorators/native-v2-feature.decorator';
import { UseV2Feature } from '../../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../../canary/guards/v2-feature.guard';
import { V2IndicatorInterceptor } from '../../canary/interceptors/v2-indicator.interceptor';
import { markNativeV2Execution } from '../../canary/v2-attribution';
import { SearchAdmissionService } from '../../search-admission/search-admission.service';
import { SpaceDataDbMigrationGuardService } from '../../space/space-data-db-migration-guard.service';
import { InteractiveQueryCancellation } from '../../v2/interactive-query-cancellation.interceptor';
import { ShareViewScopeService } from '../share-view-scope.service';
import { AccessTokenTakeLimitPipe } from './access-token-take-limit.pipe';
import { FieldKeyPipe } from './field-key.pipe';
import { RecordHistoryReadService } from './record-history-read.service';
import { RecordOpenApiV2Service } from './record-open-api-v2.service';
import { TqlPipe } from './tql.pipe';
import { upsertRequiredPermissions } from './upsert-permissions';

@UseGuards(V2FeatureGuard)
@UseInterceptors(V2IndicatorInterceptor)
@Controller('api/table/:tableId/record')
@AllowAnonymous()
export class RecordOpenApiController {
  constructor(
    private readonly performanceCacheService: PerformanceCacheService,
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    // protected (not private) so the EE override controller can call
    // assertXxx from its own write methods — subclass methods bypass the
    // community implementations, so scope enforcement must be reachable.
    protected readonly shareViewScopeService: ShareViewScopeService,
    protected readonly spaceDataDbMigrationGuardService: SpaceDataDbMigrationGuardService,
    protected readonly permissionService: PermissionService,
    protected readonly recordHistoryReadService: RecordHistoryReadService,
    protected readonly searchAdmissionService: SearchAdmissionService
  ) {}

  @UseV2Feature('getRecordHistory')
  @Permissions('table_record_history|read')
  @Get(':recordId/history')
  async getRecordHistory(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Query(new ZodValidationPipe(getRecordHistoryQuerySchema)) query: IGetRecordHistoryQuery
  ) {
    return this.recordHistoryReadService.getRecordHistory(tableId, recordId, query);
  }

  @UseV2Feature('getRecordHistory')
  @Permissions('table_record_history|read')
  @Get('/history')
  async getRecordListHistory(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(getRecordHistoryQuerySchema)) query: IGetRecordHistoryQuery
  ) {
    return this.recordHistoryReadService.getRecordHistory(tableId, undefined, query);
  }

  @UseV2Feature('getRecords')
  @UseExplicitV2Attribution()
  @Permissions('record|read')
  @Get('collaborators')
  async getCollaborators(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(recordGetCollaboratorsRoSchema)) query: IRecordGetCollaboratorsRo
  ): Promise<IRecordGetCollaboratorsVo> {
    markNativeV2Execution(this.cls);
    return this.recordOpenApiV2Service.getCollaborators(tableId, query);
  }

  @InteractiveQueryCancellation()
  @UseV2Feature('getRecords')
  @UseExplicitV2Attribution()
  @Permissions('record|read')
  @Get()
  async getRecords(
    @Param('tableId') tableId: string,
    @Query(
      new ZodValidationPipe(getRecordsRoSchema),
      AccessTokenTakeLimitPipe,
      TqlPipe,
      FieldKeyPipe
    )
    query: IGetRecordsRo,
    @Res({ passthrough: true }) response: Response
  ): Promise<IRecordsVo> {
    await this.spaceDataDbMigrationGuardService.assertTableRecordSearchReadable(tableId, query);

    if (query.search?.[0]) {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    }
    // Data API metrics read the headers on close, including mid-query disconnects.
    markNativeV2Execution(this.cls, response);
    return this.recordOpenApiV2Service.getRecords(tableId, query);
  }

  @InteractiveQueryCancellation()
  @UseV2Feature('getRecords')
  @UseExplicitV2Attribution()
  @Permissions('record|read')
  @Get(':recordId')
  async getRecord(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Query(new ZodValidationPipe(getRecordQuerySchema)) query: IGetRecordQuery,
    @Res({ passthrough: true }) response: Response
  ): Promise<IRecord> {
    markNativeV2Execution(this.cls, response);
    return this.recordOpenApiV2Service.getRecord(tableId, recordId, query);
  }

  @UseV2Feature('updateRecord')
  @Permissions('record|update')
  @Patch(':recordId')
  async updateRecord(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Body(new ZodValidationPipe(updateRecordRoSchema)) updateRecordRo: IUpdateRecordRo
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertUpdateRecord(tableId, recordId, updateRecordRo);

    return this.recordOpenApiV2Service.updateRecord(tableId, recordId, updateRecordRo);
  }

  @UseV2Feature('updateRecord')
  @Permissions('record|update')
  @Post(':recordId/:fieldId/uploadAttachment')
  @UseInterceptors(AttachmentFileInterceptor)
  async uploadAttachment(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Param('fieldId') fieldId: string,
    @UploadedFile() file?: Express.Multer.File,
    @Body('fileUrl') fileUrl?: string
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertUpdateRecord(tableId, recordId, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [fieldId]: [],
        },
      },
    });

    return await this.recordOpenApiV2Service.uploadAttachment(
      tableId,
      recordId,
      fieldId,
      file,
      fileUrl
    );
  }

  @UseV2Feature('updateRecord')
  @Permissions('record|update')
  @Post(':recordId/:fieldId/insertAttachment')
  async insertAttachment(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Param('fieldId') fieldId: string,
    @Body(new ZodValidationPipe(insertAttachmentRoSchema)) body: IInsertAttachmentRo
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertUpdateRecord(tableId, recordId, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [fieldId]: body.attachments,
        },
      },
    });

    return await this.recordOpenApiV2Service.insertAttachment(
      tableId,
      recordId,
      fieldId,
      body.attachments,
      body.anchorId
    );
  }

  @Permissions('record|update')
  @UseV2Feature('updateRecords')
  @Patch()
  async updateRecords(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(updateRecordsRoSchema)) updateRecordsRo: IUpdateRecordsRo
  ): Promise<IRecord[]> {
    await this.shareViewScopeService.assertUpdateRecords(tableId, updateRecordsRo);

    return await this.recordOpenApiV2Service.updateRecords(tableId, updateRecordsRo, {
      allowStoredUserRetention: true,
    });
  }

  @UseV2Feature('createRecord')
  @Permissions('record|create')
  @Post()
  async createRecords(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(createRecordsRoSchema)) createRecordsRo: ICreateRecordsRo,
    @Headers('x-ai-internal') isAiInternal?: string
  ): Promise<ICreateRecordsVo> {
    await this.shareViewScopeService.assertCreateRecords(tableId, createRecordsRo);

    return await this.recordOpenApiV2Service.createRecords(tableId, createRecordsRo, isAiInternal);
  }

  @UseV2Feature('createRecord')
  @Permissions('record|create')
  @Post('upsert')
  async upsertRecords(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(upsertRecordsRoSchema)) upsertRecordsRo: IUpsertRecordsRo,
    @Headers('x-ai-internal') isAiInternal?: string
  ): Promise<IUpsertRecordsVo> {
    await this.assertUpsertAccess(tableId, upsertRecordsRo);
    return this.recordOpenApiV2Service.upsertRecords(tableId, upsertRecordsRo, isAiInternal);
  }

  @UseV2Feature('createRecord')
  @Permissions('record|read', 'record|create', 'record|update', 'record|delete')
  @Post('sync')
  @HttpCode(200)
  async syncRecords(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(syncRecordsRoSchema)) input: ISyncRecordsRo
  ): Promise<ISyncRecordsVo> {
    if (this.cls.get('shareViewId')) {
      throw new CustomHttpException(
        'Record sync requires unrestricted access to the table',
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
    return this.recordOpenApiV2Service.syncRecords(tableId, input);
  }

  /** Enforce share and write permissions for both community and EE before upserting. */
  protected async assertUpsertAccess(
    tableId: string,
    upsertRecordsRo: IUpsertRecordsRo
  ): Promise<void> {
    // The match runs against the physical unique index with no share-view row
    // filter or field masks, and ignore/update return matched stored rows. Until
    // that scope is threaded through the matcher, share-view upsert fails closed
    // instead of leaking rows the share filter or field set hides.
    if (this.cls.get('shareViewId')) {
      throw new CustomHttpException(
        'Record upsert is not available through a share view',
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
      );
    }

    await this.assertUpsertPermissions(tableId, upsertRecordsRo.onConflict);
  }

  /**
   * `error` only inserts, so create is enough. `ignore`/`update` also write matched
   * rows, so both actions are required before any transaction starts.
   */
  protected async assertUpsertPermissions(
    tableId: string,
    onConflict: IUpsertRecordsRo['onConflict']
  ): Promise<void> {
    // Fail closed: a DI regression must not widen access to updates.
    if (!this.permissionService) {
      throw new CustomHttpException(
        'Permission service is unavailable for record upsert',
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
      );
    }
    await this.permissionService.validPermissions(
      tableId,
      [...upsertRequiredPermissions(onConflict)],
      this.cls.get('accessTokenId')
    );
  }

  @UseV2Feature('formSubmit')
  @Permissions('record|create')
  @Post('form-submit')
  async formSubmit(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(formSubmitRoSchema)) formSubmitRo: IFormSubmitRo
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertFormSubmit(tableId, formSubmitRo);

    return this.recordOpenApiV2Service.formSubmit(tableId, formSubmitRo);
  }

  @UseV2Feature('duplicateRecord')
  @Permissions('record|create', 'record|read')
  @Post(':recordId/duplicate')
  async duplicateRecord(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Body(new ZodValidationPipe(optionalRecordOrderSchema)) order?: IRecordInsertOrderRo
  ) {
    return await this.recordOpenApiV2Service.duplicateRecord(tableId, recordId, order);
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Delete(':recordId')
  async deleteRecord(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Headers('x-window-id') windowId?: string
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertDeleteRecords(tableId, [recordId]);

    const result = await this.recordOpenApiV2Service.deleteRecords(tableId, [recordId], windowId);
    return result.records[0];
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Delete()
  async deleteRecords(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(deleteRecordsQuerySchema)) query: IDeleteRecordsQuery,
    @Headers('x-window-id') windowId?: string
  ): Promise<IRecordsVo> {
    await this.shareViewScopeService.assertDeleteRecords(tableId, query.recordIds);

    return this.recordOpenApiV2Service.deleteRecords(tableId, query.recordIds, windowId);
  }

  @InteractiveQueryCancellation()
  @UseV2Feature('getRecords')
  @UseExplicitV2Attribution()
  @Permissions('record|read')
  @Post('/socket/snapshot-bulk')
  async getSnapshotBulk(
    @Param('tableId') tableId: string,
    @Body('ids', new ZodValidationPipe(z.array(z.string()))) ids: string[],
    @Body('projection') projection?: { [fieldNameOrId: string]: boolean }
  ) {
    markNativeV2Execution(this.cls);
    return this.recordOpenApiV2Service.getSocketSnapshotBulk(tableId, ids, projection);
  }

  /** What the caller is not shown of the records, which the realtime channel holds back too. */
  @Permissions('record|read')
  @Get('/socket/read-limits')
  async getReadLimits(@Param('tableId') _tableId: string): Promise<IRecordReadLimitsVo> {
    return {};
  }

  @InteractiveQueryCancellation()
  @UseV2Feature('getRecords')
  @UseExplicitV2Attribution()
  @Permissions('record|read')
  @Post('/socket/doc-ids')
  async getDocIds(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(getRecordsRoSchema), TqlPipe) query: IGetRecordsRo
  ) {
    await this.spaceDataDbMigrationGuardService.assertTableRecordSearchReadable(tableId, query);

    if (query.search?.[0]) {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    }
    const table = await this.prismaService.tableMeta.findUniqueOrThrow({
      where: {
        id: tableId,
      },
      select: {
        lastModifiedTime: true,
      },
    });
    const viewId = query.viewId;
    let viewFilter: string | null = null;
    if (viewId) {
      const view = await this.prismaService.view.findUniqueOrThrow({
        where: {
          id: viewId,
        },
        select: {
          filter: true,
        },
      });
      viewFilter = view.filter;
    }
    const cacheQuery =
      filterHasMe(query.filter) || filterHasMe(viewFilter) || Boolean(query.filterLinkCellCandidate)
        ? { ...query, currentUserId: this.cls.get('user.id') }
        : query;

    const cacheKey = generateRecordCacheKey(
      'doc_ids',
      tableId,
      table.lastModifiedTime?.getTime().toString() ?? '0',
      cacheQuery
    );
    return this.performanceCacheService.wrap(
      cacheKey,
      () => {
        markNativeV2Execution(this.cls);
        return this.recordOpenApiV2Service.getSocketDocIds(tableId, query);
      },
      {
        ttl: 60 * 60, // 1 hour
      }
    );
  }

  // Table read alone: a record the caller may not see is answered as not visible, not refused.
  @UseV2Feature('getRecordStatus')
  @UseExplicitV2Attribution()
  @Permissions('table|read')
  @Get(':recordId/status')
  async getRecordStatus(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Query(new ZodValidationPipe(getRecordsRoSchema), TqlPipe) query: IGetRecordsRo
  ): Promise<IRecordStatusVo> {
    // Whether a record passes the caller's own filter says what is in it, so a token needs the grant.
    const accessTokenId = this.cls.get('accessTokenId');
    if (accessTokenId) {
      await this.permissionService.validPermissions(tableId, ['record|read'], accessTokenId);
    }
    markNativeV2Execution(this.cls);
    return this.recordOpenApiV2Service.getRecordStatus(tableId, recordId, query);
  }

  @Permissions('record|update')
  @Post(':recordId/:fieldId/auto-fill')
  async autoFillCell(
    @Param('tableId') _tableId: string,
    @Param('recordId') _recordId: string,
    @Param('fieldId') _fieldId: string
  ): Promise<IAutoFillCellVo> {
    await this.shareViewScopeService.assertUpdateRecord(_tableId, _recordId, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [_fieldId]: null,
        },
      },
    });

    return { taskId: '' };
  }

  @Permissions('record|read')
  @UseV2Feature('buttonClick')
  @Post(':recordId/:fieldId/button-click')
  async buttonClick(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Param('fieldId') fieldId: string
  ): Promise<IButtonClickVo> {
    return this.recordOpenApiV2Service.buttonClick(tableId, recordId, fieldId);
  }

  @Permissions('record|update')
  @UseV2Feature('buttonReset')
  @Post(':recordId/:fieldId/button-reset')
  async buttonReset(
    @Param('tableId') tableId: string,
    @Param('recordId') recordId: string,
    @Param('fieldId') fieldId: string
  ): Promise<IRecord> {
    await this.shareViewScopeService.assertUpdateRecord(tableId, recordId, {
      fieldKeyType: FieldKeyType.Id,
      record: {
        fields: {
          [fieldId]: null,
        },
      },
    });

    return this.recordOpenApiV2Service.buttonReset(tableId, recordId, fieldId);
  }
}
