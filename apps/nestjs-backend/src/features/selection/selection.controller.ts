/* eslint-disable sonarjs/no-duplicate-string */
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FieldKeyType, FieldType, stringifyClipboardText } from '@teable/core';
import type { IFieldVo, ISelectFieldOptions } from '@teable/core';
import type {
  IClearSelectionStreamEvent,
  ICopyVo,
  IDeleteSelectionStreamEvent,
  IDuplicateSelectionStreamEvent,
  IPasteSelectionStreamEvent,
  IRangesToIdVo,
  IPasteVo,
  IDeleteVo,
  IPasteByIdVo,
  ITemporaryPasteVo,
  ICopyByIdRo,
} from '@teable/openapi';
import {
  IClearByIdRo,
  IPasteByIdRo,
  IDeleteByIdRo,
  IPasteByIdStreamRo,
  IRangesToIdQuery,
  ISelectionIdsRo,
  rangesToIdQuerySchema,
  clearByIdRoSchema,
  pasteByIdRoSchema,
  deleteByIdRoSchema,
  rangesQuerySchema,
  IPasteRo,
  pasteByIdStreamRoSchema,
  pasteRoSchema,
  rangesRoSchema,
  IRangesRo,
  selectionIdsRoSchema,
  temporaryPasteRoSchema,
  TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER,
  ITemporaryPasteRo,
  IdReturnType,
  RangeType,
  copyByIdRoSchema,
} from '@teable/openapi';
import { Response } from 'express';
import { difference } from 'lodash';
import { ClsService } from 'nestjs-cls';
import {
  applyTraceResponseHeaders,
  setResponseHeaderIfPossible,
} from '../../tracing/trace-response-headers';
import type { IClsStore } from '../../types/cls';
import { streamSseResponse, type SseStreamSource } from '../../utils/sse-stream';
import { ZodValidationPipe } from '../../zod.validation.pipe';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { UseV2Feature } from '../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../canary/guards/v2-feature.guard';
import {
  V2IndicatorInterceptor,
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from '../canary/interceptors/v2-indicator.interceptor';
import { createFieldInstanceByVo } from '../field/model/factory';
import { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import {
  RecordOpenApiV2Service,
  type IPasteByIdPreparation,
} from '../record/open-api/record-open-api-v2.service';
import { TqlPipe } from '../record/open-api/tql.pipe';
import { ShareViewScopeService } from '../record/share-view-scope.service';
import { SearchAdmissionService } from '../search-admission/search-admission.service';
import { buildRawCopyContent } from './raw-copy-content';

type IPasteByIdMutationSnapshot = {
  choiceIdsByFieldId: Record<string, string[]>;
};

@UseGuards(V2FeatureGuard)
@UseInterceptors(V2IndicatorInterceptor)
@Controller('api/table/:tableId/selection')
export class SelectionController {
  constructor(
    private readonly recordOpenApiV2Service: RecordOpenApiV2Service,
    private readonly fieldOpenApiV2Service: FieldOpenApiV2Service,
    private readonly cls: ClsService<IClsStore>,
    protected readonly shareViewScopeService: ShareViewScopeService,
    protected readonly searchAdmissionService: SearchAdmissionService
  ) {}

  protected applySelectionStreamResponseHeaders(response?: Response) {
    if (!response) {
      return;
    }

    const useV2 = this.cls.get('useV2');
    const v2Reason = this.cls.get('v2Reason');
    const v2Feature = this.cls.get('v2Feature');

    setResponseHeaderIfPossible(response, X_TEABLE_V2_HEADER, useV2 ? 'true' : 'false');
    if (v2Reason) {
      setResponseHeaderIfPossible(response, X_TEABLE_V2_REASON_HEADER, v2Reason);
    }
    if (v2Feature) {
      setResponseHeaderIfPossible(response, X_TEABLE_V2_FEATURE_HEADER, v2Feature);
    }

    applyTraceResponseHeaders(response);
  }

  protected async streamSelectionResponse<T extends { id: string }>(
    response: Response,
    stream: SseStreamSource<T>,
    createErrorEvent: (message: string) => T
  ) {
    this.applySelectionStreamResponseHeaders(response);
    await streamSseResponse(
      response,
      stream,
      (error) =>
        createErrorEvent(error instanceof Error ? error.message : 'Selection stream failed'),
      {
        isTerminalEvent: (event) => event.id === 'done',
      }
    );
  }

  protected async createPasteByIdFields(
    tableId: string,
    creation: IPasteByIdPreparation['fieldCreation']
  ): Promise<void> {
    if (!creation) return;
    await this.fieldOpenApiV2Service.createFields(tableId, creation.fields, {
      columnMeta: creation.columnMeta,
      // Keep expansion out of field-only undo history, as in A5.
      recordUndo: false,
    });
  }

  protected async createPasteByIdMutationSnapshot(
    tableId: string,
    fieldIds: string[]
  ): Promise<IPasteByIdMutationSnapshot> {
    if (!fieldIds.length) return { choiceIdsByFieldId: {} };
    const query = { projection: fieldIds };
    const fields = await this.fieldOpenApiV2Service.getFields(tableId, query);
    const choiceIdsByFieldId: Record<string, string[]> = {};

    for (const field of fields) {
      // A lookup displays its source choices but cannot create its own options.
      if (field.isLookup) continue;
      if ([FieldType.SingleSelect, FieldType.MultipleSelect].includes(field.type)) {
        choiceIdsByFieldId[field.id] = (
          (field.options as ISelectFieldOptions | undefined)?.choices ?? []
        )
          .map((choice) => choice.id)
          .filter(Boolean);
      }
    }

    return {
      choiceIdsByFieldId,
    };
  }

  protected async completePasteByIdResult(
    tableId: string,
    result: {
      recordIds: string[];
      fieldIds: string[];
      createdRecordIds: string[];
      createdFieldIds: string[];
      skippedUserCount?: number;
    },
    beforeSnapshot: IPasteByIdMutationSnapshot
  ): Promise<IPasteByIdVo> {
    const afterSnapshot = await this.createPasteByIdMutationSnapshot(tableId, result.fieldIds);
    const createdChoiceIdsByFieldId = Object.entries(afterSnapshot.choiceIdsByFieldId).reduce<
      Record<string, string[]>
    >((acc, [fieldId, choiceIds]) => {
      const createdChoiceIds = difference(
        choiceIds,
        beforeSnapshot.choiceIdsByFieldId[fieldId] ?? []
      );
      if (createdChoiceIds.length) {
        acc[fieldId] = createdChoiceIds;
      }
      return acc;
    }, {});
    const pastedRecordIds = [...result.recordIds, ...result.createdRecordIds];

    return {
      selection: {
        recordIds: pastedRecordIds,
        fieldIds: result.fieldIds,
      },
      pastedRecordIds,
      pastedFieldIds: result.fieldIds,
      createdRecordIds: result.createdRecordIds.length ? result.createdRecordIds : undefined,
      createdFieldIds: result.createdFieldIds.length ? result.createdFieldIds : undefined,
      createdChoiceIdsByFieldId: Object.keys(createdChoiceIdsByFieldId).length
        ? createdChoiceIdsByFieldId
        : undefined,
      skippedAttachments: [],
      ...(result.skippedUserCount && { skippedUserCount: result.skippedUserCount }),
    };
  }

  private async pasteByIdWithV2(tableId: string, pasteRo: IPasteByIdRo): Promise<IPasteByIdVo> {
    const targetRecordIds = await this.recordOpenApiV2Service.resolveRecordIdsBySelection(
      tableId,
      pasteRo
    );
    const {
      updatePayload,
      createPayload,
      fieldIds,
      recordIds,
      createdFieldIds,
      fieldCreation,
      sharedUserPasteSkippedIds,
    } = await this.recordOpenApiV2Service.preparePasteById(tableId, pasteRo, {
      recordIds: targetRecordIds,
    });
    await this.recordOpenApiV2Service.validatePasteLinkTargets(
      tableId,
      [...updatePayload.records, ...(createPayload?.records ?? [])],
      fieldCreation?.fields
    );
    await this.createPasteByIdFields(tableId, fieldCreation);
    const beforeSnapshot = await this.createPasteByIdMutationSnapshot(tableId, fieldIds);
    await this.recordOpenApiV2Service.updateRecords(tableId, updatePayload, {
      sharedUserPasteSkippedIds,
    });
    const createdRecordIds: string[] = [];
    if (createPayload) {
      const result = await this.recordOpenApiV2Service.createRecords(
        tableId,
        createPayload,
        undefined,
        { sharedUserPasteSkippedIds }
      );
      createdRecordIds.push(...result.records.map((record) => record.id));
    }
    return this.completePasteByIdResult(
      tableId,
      {
        recordIds,
        fieldIds,
        createdRecordIds,
        createdFieldIds,
        skippedUserCount: sharedUserPasteSkippedIds?.size,
      },
      beforeSnapshot
    );
  }

  private toCopyVo(
    records: Array<{ fields: Record<string, unknown> }>,
    fields: IFieldVo[]
  ): ICopyVo {
    const fieldInstances = fields.map(createFieldInstanceByVo);
    const rectangleData = records.map((record) =>
      fieldInstances.map((fieldInstance) =>
        fieldInstance.cellValue2String(record.fields[fieldInstance.id] as never)
      )
    );
    const rawContent = buildRawCopyContent(records, fields, rectangleData, {
      shared: Boolean(this.cls.get('baseShare') || this.cls.get('shareViewId')),
    });
    return {
      content: stringifyClipboardText(rectangleData),
      header: fields,
      ...(rawContent ? { rawContent } : {}),
    };
  }

  private async copyWithV2(tableId: string, query: IRangesRo): Promise<ICopyVo> {
    return this.recordOpenApiV2Service.copy(tableId, query);
  }

  private async copyByIdWithV2(tableId: string, copyRo: ICopyByIdRo): Promise<ICopyVo> {
    const recordIds = await this.recordOpenApiV2Service.resolveRecordIdsBySelection(
      tableId,
      copyRo
    );
    const fieldIds = copyRo.selection.fieldIds ?? copyRo.projection;
    const fields = await this.fieldOpenApiV2Service.getFields(tableId, {
      viewId: copyRo.viewId,
      projection: fieldIds,
      filterHidden: !fieldIds?.length,
    });
    this.recordOpenApiV2Service.assertCopyCellCount(recordIds.length, fields.length);
    const records = await this.recordOpenApiV2Service.getRecordsByIds(tableId, recordIds, {
      projection: fieldIds?.length ? fieldIds : fields.map((field) => field.id),
      fieldKeyType: FieldKeyType.Id,
    });
    return this.toCopyVo(records, fields);
  }

  private async getIdsFromRangesWithV2(
    tableId: string,
    query: IRangesToIdQuery
  ): Promise<IRangesToIdVo> {
    if (query.returnType === IdReturnType.FieldId) {
      return { fieldIds: await this.columnSelectionToIdsWithV2(tableId, query) };
    }
    const recordIds = await this.recordOpenApiV2Service.getRecordIdsFromRanges(tableId, query);
    if (query.returnType === IdReturnType.RecordId) {
      return { recordIds };
    }
    return {
      recordIds,
      fieldIds: await this.columnSelectionToIdsWithV2(tableId, query),
    };
  }

  private async columnSelectionToIdsWithV2(
    tableId: string,
    query: IRangesToIdQuery
  ): Promise<string[]> {
    const fieldIds = await this.recordOpenApiV2Service.getOrderedReadableFieldIds(tableId, {
      viewId: query.viewId,
      projection: query.projection,
      ignoreViewQuery: query.ignoreViewQuery,
    });
    if (query.type === RangeType.Rows) {
      return fieldIds;
    }
    if (query.type === RangeType.Columns) {
      return query.ranges.reduce<string[]>((acc, range) => {
        return acc.concat(fieldIds.slice(range[0], range[1] + 1));
      }, []);
    }
    const [start, end] = query.ranges;
    return fieldIds.slice(start[0], end[0] + 1);
  }

  @UseV2Feature('getRecords')
  @Permissions('record|read')
  @Get('/range-to-id')
  async getIdsFromRanges(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(rangesToIdQuerySchema), TqlPipe) query: IRangesToIdQuery
  ): Promise<IRangesToIdVo> {
    if (query.search?.[0]) {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    }
    return this.getIdsFromRangesWithV2(tableId, query);
  }

  @UseV2Feature('copy')
  @Permissions('record|read', 'record|copy')
  @Get('/copy')
  async copy(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(rangesQuerySchema), TqlPipe) query: IRangesRo
  ): Promise<ICopyVo> {
    if (query.search?.[0]) {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    }
    return this.copyWithV2(tableId, query);
  }

  @UseV2Feature('copy')
  @Permissions('record|read', 'record|copy')
  @Post('/copy-by-id')
  async copyById(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(copyByIdRoSchema), TqlPipe) copyRo: ICopyByIdRo
  ): Promise<ICopyVo> {
    if (copyRo.search?.[0] && copyRo.selection.recordIds == null) {
      await this.searchAdmissionService.assertSearchAllowed(tableId);
    }
    return this.copyByIdWithV2(tableId, copyRo);
  }

  @UseV2Feature('paste')
  @Permissions('record|update')
  @Patch('/paste')
  async paste(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(pasteRoSchema), TqlPipe) pasteRo: IPasteRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<IPasteVo> {
    await this.shareViewScopeService.assertPaste(tableId, pasteRo);

    return this.recordOpenApiV2Service.paste(tableId, pasteRo, { windowId });
  }

  @UseV2Feature('paste')
  @Permissions('record|update')
  @Patch('/paste-by-id')
  async pasteById(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(pasteByIdRoSchema), TqlPipe) pasteRo: IPasteByIdRo,
    @Headers('x-window-id') _windowId?: string
  ): Promise<IPasteByIdVo> {
    await this.shareViewScopeService.assertPasteById(tableId, pasteRo);

    return this.pasteByIdWithV2(tableId, pasteRo);
  }

  @UseV2Feature('paste')
  @Permissions('record|read')
  @Patch('/temporaryPaste')
  async temporaryPaste(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(temporaryPasteRoSchema), TqlPipe)
    temporaryPasteRo: ITemporaryPasteRo,
    @Res({ passthrough: true }) response: Response
  ): Promise<ITemporaryPasteVo> {
    const { records, skippedUserCount } = await this.recordOpenApiV2Service.temporaryPaste(
      tableId,
      temporaryPasteRo
    );
    return this.completeTemporaryPasteResult(response, records, skippedUserCount);
  }

  protected completeTemporaryPasteResult(
    response: Response,
    records: ITemporaryPasteVo,
    skippedUserCount: number | undefined
  ): ITemporaryPasteVo {
    if (skippedUserCount) {
      response.setHeader(TEMPORARY_PASTE_SKIPPED_USER_COUNT_HEADER, String(skippedUserCount));
    }
    return records;
  }

  @UseV2Feature('clear')
  @Permissions('record|update')
  @Patch('/clear')
  async clear(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(rangesRoSchema), TqlPipe) rangesRo: IRangesRo,
    @Headers('x-window-id') _windowId?: string
  ) {
    await this.shareViewScopeService.assertSelectionMutation(tableId, rangesRo);

    return this.recordOpenApiV2Service.clear(tableId, rangesRo);
  }

  @UseV2Feature('clear')
  @Permissions('record|update')
  @Patch('/clear-by-id')
  async clearById(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(clearByIdRoSchema), TqlPipe) clearRo: IClearByIdRo,
    @Headers('x-window-id') _windowId?: string
  ) {
    await this.shareViewScopeService.assertSelectionIdMutation(tableId, clearRo);

    const recordIds = await this.recordOpenApiV2Service.resolveRecordIdsBySelection(
      tableId,
      clearRo
    );
    const target = await this.recordOpenApiV2Service.resolveClearByIdTarget(
      tableId,
      clearRo,
      recordIds
    );
    await this.recordOpenApiV2Service.clearById(tableId, target);
    return null;
  }

  @UseV2Feature('clear')
  @Permissions('record|update')
  @Patch('/clear-stream')
  async clearStream(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(rangesRoSchema), TqlPipe) rangesRo: IRangesRo,
    @Headers('x-window-id') _windowId: string | undefined,
    @Res() response: Response
  ): Promise<void> {
    await this.shareViewScopeService.assertSelectionMutation(tableId, rangesRo);

    const stream = await this.recordOpenApiV2Service.clearStream(tableId, rangesRo);

    await this.streamSelectionResponse<IClearSelectionStreamEvent>(response, stream, (message) => ({
      id: 'error',
      phase: 'clearing',
      batchIndex: -1,
      totalCount: 0,
      processedCount: 0,
      clearedCount: 0,
      recordIds: [],
      message,
    }));
  }

  @UseV2Feature('clear')
  @Permissions('record|update')
  @Patch('/clear-by-id-stream')
  async clearByIdStream(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(selectionIdsRoSchema), TqlPipe) selectionRo: ISelectionIdsRo,
    @Res() response: Response
  ): Promise<void> {
    await this.shareViewScopeService.assertSelectionIdMutation(tableId, selectionRo);

    const stream = await this.recordOpenApiV2Service.clearByIdStream(tableId, selectionRo);

    await this.streamSelectionResponse<IClearSelectionStreamEvent>(response, stream, (message) => ({
      id: 'error',
      phase: 'clearing',
      batchIndex: -1,
      totalCount: 0,
      processedCount: 0,
      clearedCount: 0,
      recordIds: [],
      message,
    }));
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Delete('/delete')
  async delete(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(rangesQuerySchema), TqlPipe) rangesRo: IRangesRo,
    @Headers('x-window-id') _windowId?: string
  ): Promise<IDeleteVo> {
    await this.shareViewScopeService.assertSelectionMutation(tableId, rangesRo);

    return this.recordOpenApiV2Service.deleteByRange(tableId, rangesRo);
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Post('/delete-by-id')
  async deleteById(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(deleteByIdRoSchema), TqlPipe) deleteRo: IDeleteByIdRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<IDeleteVo> {
    await this.shareViewScopeService.assertSelectionIdMutation(tableId, deleteRo);

    const recordIds = await this.recordOpenApiV2Service.resolveRecordIdsBySelection(
      tableId,
      deleteRo
    );
    await this.recordOpenApiV2Service.deleteRecordsByIds(tableId, recordIds, windowId);
    return { ids: recordIds };
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Get('/delete-stream')
  async deleteStream(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(rangesQuerySchema), TqlPipe) rangesRo: IRangesRo,
    @Headers('x-window-id') _windowId: string | undefined,
    @Res() response: Response
  ): Promise<void> {
    await this.shareViewScopeService.assertSelectionMutation(tableId, rangesRo);

    const stream = await this.recordOpenApiV2Service.deleteByRangeStream(tableId, rangesRo);

    await this.streamSelectionResponse<IDeleteSelectionStreamEvent>(
      response,
      stream,
      (message) => ({
        id: 'error',
        phase: 'deleting',
        batchIndex: -1,
        totalCount: 0,
        deletedCount: 0,
        recordIds: [],
        message,
      })
    );
  }

  @UseV2Feature('deleteRecord')
  @Permissions('record|delete')
  @Patch('/delete-by-id-stream')
  async deleteByIdStream(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(selectionIdsRoSchema), TqlPipe) selectionRo: ISelectionIdsRo,
    @Res() response: Response,
    @Headers('x-window-id') _windowId?: string
  ): Promise<void> {
    await this.shareViewScopeService.assertSelectionIdMutation(tableId, selectionRo);

    const stream = await this.recordOpenApiV2Service.deleteByIdStream(tableId, selectionRo);

    await this.streamSelectionResponse<IDeleteSelectionStreamEvent>(
      response,
      stream,
      (message) => ({
        id: 'error',
        phase: 'deleting',
        batchIndex: -1,
        totalCount: 0,
        deletedCount: 0,
        recordIds: [],
        message,
      })
    );
  }

  @UseV2Feature('paste')
  @Permissions('record|update')
  @Patch('/paste-stream')
  async pasteStream(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(pasteRoSchema), TqlPipe) pasteRo: IPasteRo,
    @Headers('x-window-id') windowId: string | undefined,
    @Res() response: Response
  ): Promise<void> {
    await this.shareViewScopeService.assertPaste(tableId, pasteRo);

    const stream = await this.recordOpenApiV2Service.pasteStream(tableId, pasteRo, { windowId });

    await this.streamSelectionResponse<IPasteSelectionStreamEvent>(response, stream, (message) => ({
      id: 'error',
      phase: 'pasting',
      batchIndex: -1,
      totalCount: 0,
      processedCount: 0,
      updatedCount: 0,
      createdCount: 0,
      recordIds: [],
      message,
    }));
  }

  @UseV2Feature('paste')
  @Permissions('record|update')
  @Patch('/paste-by-id-stream')
  async pasteByIdStream(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(pasteByIdStreamRoSchema), TqlPipe) pasteRo: IPasteByIdStreamRo,
    @Headers('x-window-id') windowId: string | undefined,
    @Res() response: Response
  ): Promise<void> {
    await this.shareViewScopeService.assertPasteById(tableId, pasteRo);

    const stream = await this.recordOpenApiV2Service.pasteByIdStream(tableId, pasteRo, {
      windowId,
    });

    await this.streamSelectionResponse<IPasteSelectionStreamEvent>(response, stream, (message) => ({
      id: 'error',
      phase: 'pasting',
      batchIndex: -1,
      totalCount: 0,
      processedCount: 0,
      updatedCount: 0,
      createdCount: 0,
      recordIds: [],
      message,
    }));
  }

  @UseV2Feature('duplicateRecord')
  @Permissions('record|read', 'record|create')
  @Get('/duplicate-stream')
  async duplicateStream(
    @Param('tableId') tableId: string,
    @Query(new ZodValidationPipe(rangesQuerySchema), TqlPipe) rangesRo: IRangesRo,
    @Res() response: Response
  ): Promise<void> {
    const stream = await this.recordOpenApiV2Service.duplicateByRangeStream(tableId, rangesRo);

    await this.streamSelectionResponse<IDuplicateSelectionStreamEvent>(
      response,
      stream,
      (message) => ({
        id: 'error',
        phase: 'duplicating',
        batchIndex: -1,
        totalCount: 0,
        duplicatedCount: 0,
        recordIds: [],
        message,
      })
    );
  }
}
