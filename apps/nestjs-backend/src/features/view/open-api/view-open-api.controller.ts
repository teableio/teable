/* eslint-disable sonarjs/no-duplicate-string */
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Headers,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  viewRoSchema,
  manualSortRoSchema,
  columnMetaRoSchema,
  filterRoSchema,
  viewGroupRoSchema,
  type IViewVo,
  type IManualSortRo,
  type IViewRo,
  type IColumnMetaRo,
  type IFilterRo,
  type IViewGroupRo,
} from '@teable/core';
import {
  viewNameRoSchema,
  viewDescriptionRoSchema,
  viewShareMetaRoSchema,
  viewSortRoSchema,
  viewOptionsRoSchema,
  updateOrderRoSchema,
  updateRecordOrdersRoSchema,
  viewInstallPluginRoSchema,
  viewPluginUpdateStorageRoSchema,
  viewLockedRoSchema,
  type IViewNameRo,
  type IViewDescriptionRo,
  type IViewShareMetaRo,
  type IViewSortRo,
  type IViewOptionsRo,
  type IUpdateOrderRo,
  type IUpdateRecordOrdersRo,
  type IViewInstallPluginRo,
  type IViewPluginUpdateStorageRo,
  type IViewLockedRo,
  type IEnableShareViewVo,
  type IRefreshShareViewVo,
  type IGetViewFilterLinkRecordsVo,
  type IGetViewInstallPluginVo,
  type IViewInstallPluginVo,
} from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { ZodValidationPipe } from '../../..//zod.validation.pipe';
import { EmitControllerEvent } from '../../../event-emitter/decorators/emit-controller-event.decorator';
import { Events } from '../../../event-emitter/events';
import { snapshotBulkIdsSchema } from '../../../share-db/snapshot-bulk-ids';
import type { IClsStore } from '../../../types/cls';
import { AllowAnonymous } from '../../auth/decorators/allow-anonymous.decorator';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UseV2Feature } from '../../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../../canary/guards/v2-feature.guard';
import { V2IndicatorInterceptor } from '../../canary/interceptors/v2-indicator.interceptor';
import {
  assertCanCreateViewShareConfig,
  presentViewSnapshotsShareConfig,
  presentViewsShareConfig,
} from '../view-share-config';
import { ViewOpenApiV2Service } from './view-open-api-v2.service';

@Controller('api/table/:tableId/view')
@AllowAnonymous()
export class ViewOpenApiController {
  constructor(
    private readonly viewOpenApiV2Service: ViewOpenApiV2Service,
    private readonly cls: ClsService<IClsStore>
  ) {}

  @Permissions('view|read')
  @Get(':viewId')
  @UseV2Feature('getView')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getView(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<IViewVo> {
    const view = await this.viewOpenApiV2Service.getView(tableId, viewId);
    return presentViewsShareConfig([view], this.cls.get('permissions'))[0];
  }

  @Permissions('view|read')
  @Get()
  @UseV2Feature('getViews')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getViews(@Param('tableId') tableId: string): Promise<IViewVo[]> {
    const views = await this.viewOpenApiV2Service.getViews(tableId);
    return presentViewsShareConfig(views, this.cls.get('permissions'));
  }

  @Permissions('view|create')
  @Post()
  @UseV2Feature('createView')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  @EmitControllerEvent(Events.OPERATION_VIEW_CREATE, { skipWhenV2: true })
  async createView(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(viewRoSchema)) viewRo: IViewRo
  ): Promise<IViewVo> {
    assertCanCreateViewShareConfig(viewRo, this.cls.get('permissions'));
    return await this.viewOpenApiV2Service.createView(tableId, viewRo);
  }

  @Permissions('view|delete')
  @Delete('/:viewId')
  @UseV2Feature('deleteView')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async deleteView(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Headers('x-window-id') windowId?: string
  ) {
    return await this.viewOpenApiV2Service.deleteView(tableId, viewId, windowId);
  }

  @Permissions('view|update')
  @Put('/:viewId/name')
  @UseV2Feature('updateViewName')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateName(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewNameRoSchema)) viewNameRo: IViewNameRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateName(tableId, viewId, viewNameRo.name, windowId);
  }

  @Permissions('view|update')
  @Put('/:viewId/description')
  @UseV2Feature('updateViewDescription')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateDescription(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewDescriptionRoSchema)) viewDescriptionRo: IViewDescriptionRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateDescription(
      tableId,
      viewId,
      viewDescriptionRo.description,
      windowId
    );
  }

  @Permissions('view|update')
  @Put('/:viewId/locked')
  @UseV2Feature('updateViewLocked')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateLocked(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewLockedRoSchema)) viewLockedRo: IViewLockedRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateLocked(
      tableId,
      viewId,
      viewLockedRo.isLocked,
      windowId
    );
  }

  @Permissions('view|share')
  @Put('/:viewId/share-meta')
  @UseV2Feature('updateViewShareMeta')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateShareMeta(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewShareMetaRoSchema)) viewShareMetaRo: IViewShareMetaRo
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateShareMeta(tableId, viewId, viewShareMetaRo);
  }

  @Permissions('view|update')
  @Put('/:viewId/manual-sort')
  @UseV2Feature('manualSortView')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async manualSort(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(manualSortRoSchema)) updateViewOrderRo: IManualSortRo
  ): Promise<void> {
    return await this.viewOpenApiV2Service.manualSort(tableId, viewId, updateViewOrderRo);
  }

  @Permissions('view|update')
  @Put('/:viewId/column-meta')
  @UseV2Feature('updateViewColumnMeta')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateColumnMeta(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(columnMetaRoSchema)) updateViewColumnMetaRo: IColumnMetaRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateColumnMeta(
      tableId,
      viewId,
      updateViewColumnMetaRo,
      windowId
    );
  }

  @Permissions('view|update')
  @Put('/:viewId/filter')
  @UseV2Feature('updateViewFilter')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateViewFilter(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(filterRoSchema)) updateViewFilterRo: IFilterRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateFilter(
      tableId,
      viewId,
      updateViewFilterRo,
      windowId
    );
  }

  @Permissions('view|update')
  @Put('/:viewId/sort')
  @UseV2Feature('updateViewSort')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateViewSort(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewSortRoSchema)) updateViewSortRo: IViewSortRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateSort(tableId, viewId, updateViewSortRo, windowId);
  }

  @Permissions('view|update')
  @Put('/:viewId/group')
  @UseV2Feature('updateViewGroup')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateViewGroup(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewGroupRoSchema)) updateViewGroupRo: IViewGroupRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateGroup(
      tableId,
      viewId,
      updateViewGroupRo,
      windowId
    );
  }

  @Permissions('view|update')
  @Patch('/:viewId/options')
  @UseV2Feature('updateViewOptions')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateViewOptions(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(viewOptionsRoSchema)) updateViewOptionRo: IViewOptionsRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateOptions(
      tableId,
      viewId,
      updateViewOptionRo.options,
      windowId
    );
  }

  @Permissions('view|update')
  @Put('/:viewId/order')
  @UseV2Feature('updateViewOrder')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateViewOrder(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(updateOrderRoSchema)) updateOrderRo: IUpdateOrderRo,
    @Headers('x-window-id') windowId?: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.updateOrder(tableId, viewId, updateOrderRo, windowId);
  }

  @Permissions('view|update')
  @Put('/:viewId/record-order')
  @UseV2Feature('reorderRecords')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async updateRecordOrders(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Body(new ZodValidationPipe(updateRecordOrdersRoSchema))
    updateRecordOrdersRo: IUpdateRecordOrdersRo
  ): Promise<void> {
    await this.viewOpenApiV2Service.updateRecordOrders(tableId, viewId, updateRecordOrdersRo);
  }

  @Permissions('view|share')
  @Post('/:viewId/refresh-share-id')
  @UseV2Feature('refreshViewShareId')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async refreshShareId(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<IRefreshShareViewVo> {
    return await this.viewOpenApiV2Service.refreshShareId(tableId, viewId);
  }

  @Permissions('view|share')
  @Post('/:viewId/enable-share')
  @UseV2Feature('enableViewShare')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async enableShare(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<IEnableShareViewVo> {
    return await this.viewOpenApiV2Service.enableShare(tableId, viewId);
  }

  @Permissions('view|share')
  @Post('/:viewId/disable-share')
  @UseV2Feature('disableViewShare')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async disableShare(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<void> {
    return await this.viewOpenApiV2Service.disableShare(tableId, viewId);
  }

  // Answers with titles of records.
  @Permissions('view|read', 'record|read')
  @Get('/:viewId/filter-link-records')
  @UseV2Feature('getViewFilterLinkRecords')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getFilterLinkRecords(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<IGetViewFilterLinkRecordsVo> {
    return this.viewOpenApiV2Service.getViewFilterLinkRecords(tableId, viewId);
  }

  @Permissions('view|read')
  @Get('/socket/snapshot-bulk')
  @UseV2Feature('getViewSocketSnapshotBulk')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getSnapshotBulk(
    @Param('tableId') tableId: string,
    @Query('ids', new ZodValidationPipe(snapshotBulkIdsSchema)) ids: string[]
  ) {
    const snapshots = await this.viewOpenApiV2Service.getSnapshotBulk(tableId, ids);
    return presentViewSnapshotsShareConfig(snapshots, this.cls.get('permissions'));
  }

  @Permissions('view|read')
  @Get('/socket/doc-ids')
  @UseV2Feature('getViewSocketDocIds')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getDocIds(@Param('tableId') tableId: string) {
    return this.viewOpenApiV2Service.getDocIds(tableId);
  }

  @Permissions('view|create')
  @Post('/plugin')
  @UseV2Feature('installViewPlugin')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async pluginInstall(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(viewInstallPluginRoSchema)) ro: IViewInstallPluginRo
  ): Promise<IViewInstallPluginVo> {
    return this.viewOpenApiV2Service.installPlugin(tableId, ro);
  }

  @Get(':viewId/plugin')
  @Permissions('view|read')
  @UseV2Feature('getViewPluginInstall')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async getPluginInstall(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string
  ): Promise<IGetViewInstallPluginVo> {
    return this.viewOpenApiV2Service.getPluginInstall(tableId, viewId);
  }

  @Permissions('view|update')
  @Patch(':viewId/plugin/:pluginInstallId')
  @UseV2Feature('updateViewPluginStorage')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async pluginUpdateStorage(
    @Param('tableId') tableId: string,
    @Param('viewId') viewId: string,
    @Param('pluginInstallId') pluginInstallId: string,
    @Body(new ZodValidationPipe(viewPluginUpdateStorageRoSchema))
    ro: IViewPluginUpdateStorageRo
  ) {
    return this.viewOpenApiV2Service.updatePluginStorage(
      tableId,
      viewId,
      pluginInstallId,
      ro.storage
    );
  }

  @Permissions('view|create')
  @Post('/:viewId/duplicate')
  @UseV2Feature('duplicateView')
  @UseGuards(V2FeatureGuard)
  @UseInterceptors(V2IndicatorInterceptor)
  async duplicateView(@Param('tableId') tableId: string, @Param('viewId') viewId: string) {
    return this.viewOpenApiV2Service.duplicateView(tableId, viewId);
  }
}
