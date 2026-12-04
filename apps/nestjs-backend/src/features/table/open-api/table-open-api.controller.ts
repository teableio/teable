/* eslint-disable sonarjs/no-duplicate-string */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  SetMetadata,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type {
  IDuplicateFieldCheckVo,
  IDuplicateTableCheckVo,
  IDuplicateTableVo,
  IGetAbnormalVo,
  ITableDeleteReferencesVo,
  ITableFullVo,
  ITableListVo,
  ITableQueryIndexPolicyRo,
  ITableQueryIndexPolicyVo,
  ITableSearchIndexPolicyRo,
  ITableSearchIndexPolicyVo,
  ITableSearchVectorStatusVo,
  ITableActorColumnsVo,
  IEnableTableActorColumnsRo,
  ITableVo,
} from '@teable/openapi';
import {
  tableRoSchema,
  enableTableActorColumnsRoSchema,
  ICreateTableWithDefault,
  dbTableNameRoSchema,
  IDbTableNameRo,
  ITableDescriptionRo,
  ITableIconRo,
  ITableNameRo,
  IUpdateOrderRo,
  tableDescriptionRoSchema,
  tableIconRoSchema,
  tableNameRoSchema,
  updateOrderRoSchema,
  IToggleIndexRo,
  toggleIndexRoSchema,
  tableQueryIndexPolicyRoSchema,
  tableSearchIndexPolicyRoSchema,
  TableIndex,
  duplicateTableRoSchema,
  IDuplicateTableRo,
} from '@teable/openapi';
import { z } from 'zod';
import { ZodValidationPipe } from '../../../zod.validation.pipe';
import {
  AllowAnonymous,
  IS_ALLOW_ANONYMOUS,
} from '../../auth/decorators/allow-anonymous.decorator';
import { AllowBaseShare } from '../../auth/decorators/allow-base-share.decorator';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UseV2Feature } from '../../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../../canary/guards/v2-feature.guard';
import { V2IndicatorInterceptor } from '../../canary/interceptors/v2-indicator.interceptor';
import { FieldDependencyReadService } from '../../field/open-api/field-dependency-read.service';
import { TableIndexService } from '../../table-index/table-index.service';
import { V2ActorColumnsService } from '../../v2/v2-actor-columns.service';
import { TableBaseScopeGuard } from '../guard/table-base-scope.guard';
import { TableDuplicatePolicyService } from '../table-duplicate-policy.service';
import { TablePermissionService } from '../table-permission.service';
import { TableMetadataOrderService } from './table-metadata-order.service';
import { TableOpenApiV2Service } from './table-open-api-v2.service';
import { TablePipe } from './table.pipe';

@UseGuards(V2FeatureGuard, TableBaseScopeGuard)
@UseInterceptors(V2IndicatorInterceptor)
@Controller('api/base/:baseId/table')
@AllowAnonymous()
export class TableController {
  constructor(
    private readonly tableIndexService: TableIndexService,
    private readonly tablePermissionService: TablePermissionService,
    private readonly tableOpenApiV2Service: TableOpenApiV2Service,
    private readonly actorColumnsService: V2ActorColumnsService,
    private readonly tableDuplicatePolicyService: TableDuplicatePolicyService,
    private readonly tableMetadataOrderService: TableMetadataOrderService,
    private readonly fieldDependencyReadService: FieldDependencyReadService
  ) {}

  @Permissions('table|read')
  @UseV2Feature('getDefaultViewId')
  @Get(':tableId/default-view-id')
  async getDefaultViewId(@Param('tableId') tableId: string): Promise<{ id: string }> {
    return await this.tableOpenApiV2Service.getDefaultViewId(tableId);
  }

  @Permissions('table|read')
  @UseV2Feature('getTable')
  @AllowBaseShare()
  @Get(':tableId')
  async getTable(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string
  ): Promise<ITableVo> {
    return await this.tableOpenApiV2Service.getTable(baseId, tableId);
  }

  @Permissions('table|read')
  @UseV2Feature('getTable')
  @AllowBaseShare()
  @Get()
  async getTables(@Param('baseId') baseId: string): Promise<ITableListVo> {
    return await this.tableOpenApiV2Service.getTables(baseId);
  }

  @Permissions('table|update')
  @UseV2Feature('updateTable')
  @Put(':tableId/name')
  async updateName(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(tableNameRoSchema)) tableNameRo: ITableNameRo
  ) {
    return await this.tableOpenApiV2Service.updateName(baseId, tableId, tableNameRo.name);
  }

  @Permissions('table|update')
  @UseV2Feature('updateTable')
  @Put(':tableId/icon')
  async updateIcon(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(tableIconRoSchema)) tableIconRo: ITableIconRo
  ) {
    return await this.tableOpenApiV2Service.updateIcon(baseId, tableId, tableIconRo.icon);
  }

  @Permissions('table|update')
  @UseV2Feature('updateTable')
  @Put(':tableId/description')
  async updateDescription(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(tableDescriptionRoSchema)) tableDescriptionRo: ITableDescriptionRo
  ) {
    return await this.tableOpenApiV2Service.updateDescription(
      baseId,
      tableId,
      tableDescriptionRo.description
    );
  }

  @Permissions('table|update')
  @UseV2Feature('updateTable')
  @Put(':tableId/db-table-name')
  async updateDbTableName(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(dbTableNameRoSchema)) dbTableNameRo: IDbTableNameRo
  ) {
    return this.tableOpenApiV2Service.updateDbTableName(baseId, tableId, dbTableNameRo.dbTableName);
  }

  @Permissions('table|update')
  @UseV2Feature('updateTable')
  @Put(':tableId/order')
  async updateOrder(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(updateOrderRoSchema)) updateOrderRo: IUpdateOrderRo
  ) {
    return this.tableMetadataOrderService.updateOrder(baseId, tableId, updateOrderRo);
  }

  @Post()
  @UseV2Feature('createTable')
  @Permissions('table|create')
  async createTable(
    @Param('baseId') baseId: string,
    @Body(new ZodValidationPipe(tableRoSchema), TablePipe) createTableRo: ICreateTableWithDefault
  ): Promise<ITableFullVo> {
    return await this.tableOpenApiV2Service.createTable(baseId, createTableRo);
  }

  @UseV2Feature('duplicateTable')
  @Permissions('table|create')
  @Permissions('table|read')
  @Post(':tableId/duplicate')
  async duplicateTable(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(duplicateTableRoSchema), TablePipe)
    duplicateTableRo: IDuplicateTableRo
  ): Promise<IDuplicateTableVo> {
    return await this.tableOpenApiV2Service.duplicateTable(baseId, tableId, duplicateTableRo);
  }

  @Permissions('table|read')
  @UseV2Feature('getTable')
  @Get(':tableId/delete-references')
  async getDeleteTableReferences(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string
  ): Promise<ITableDeleteReferencesVo> {
    return this.fieldDependencyReadService.getDeleteTableReferences(baseId, tableId);
  }

  @Permissions('table|read')
  @UseV2Feature('duplicateTable')
  @Get(':tableId/duplicate-check')
  async duplicateTableCheck(@Param('tableId') tableId: string): Promise<IDuplicateTableCheckVo> {
    const affectedFields =
      await this.tableDuplicatePolicyService.previewCrossSpaceAffectedFields(tableId);
    return { affectedFields };
  }

  @Permissions('field|create')
  @UseV2Feature('duplicateField')
  @Get(':tableId/field/:fieldId/duplicate-check')
  async duplicateFieldCheck(
    @Param('tableId') tableId: string,
    @Param('fieldId') fieldId: string
  ): Promise<IDuplicateFieldCheckVo> {
    const affectedFields = await this.tableDuplicatePolicyService.previewFieldDuplicateCrossSpace(
      tableId,
      fieldId
    );
    return { affectedFields };
  }

  @UseV2Feature('deleteTable')
  @Delete(':tableId')
  @Permissions('table|delete')
  async archiveTable(@Param('baseId') baseId: string, @Param('tableId') tableId: string) {
    await this.tableOpenApiV2Service.deleteTable(baseId, tableId);
  }

  @UseV2Feature('deleteTable')
  @Delete(':tableId/permanent')
  @Permissions('table|delete')
  async permanentDeleteTable(@Param('baseId') baseId: string, @Param('tableId') tableId: string) {
    await this.tableOpenApiV2Service.deleteTable(baseId, tableId, 'permanent');
  }

  @Permissions('table|read')
  @AllowBaseShare()
  @Get(':tableId/permission')
  async getPermission(@Param('baseId') baseId: string, @Param('tableId') tableId: string) {
    return await this.tablePermissionService.getPermission(baseId, tableId);
  }

  @Permissions('table|read')
  @UseV2Feature('getTable')
  @AllowBaseShare()
  @Get('/socket/snapshot-bulk')
  async getSnapshotBulk(
    @Param('baseId') baseId: string,
    @Query('ids', new ZodValidationPipe(z.array(z.string()))) ids: string[]
  ) {
    const permissionMap = await this.tablePermissionService.getTablePermissionMapByBaseId(
      baseId,
      ids
    );
    const snapshotBulk = await this.tableOpenApiV2Service.getSnapshotBulk(baseId, ids);
    return snapshotBulk.map((snapshot) => {
      return {
        ...snapshot,
        data: {
          ...snapshot.data,
          permission: permissionMap[snapshot.id],
        },
      };
    });
  }

  @Permissions('table|read')
  @UseV2Feature('getTable')
  @AllowBaseShare()
  @Get('/socket/doc-ids')
  async getDocIds(@Param('baseId') baseId: string) {
    return this.tableOpenApiV2Service.getDocIds(baseId);
  }

  @Post(':tableId/index')
  @Permissions('table|update')
  async toggleIndex(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(toggleIndexRoSchema)) searchIndexRo: IToggleIndexRo
  ) {
    return this.tableIndexService.toggleIndex(tableId, searchIndexRo);
  }

  @Get(':tableId/index/policy')
  @Permissions('table|read')
  async getSearchIndexPolicy(
    @Param('tableId') tableId: string
  ): Promise<ITableSearchIndexPolicyVo> {
    return this.tableIndexService.getSearchIndexPolicy(tableId);
  }

  @Put(':tableId/index/policy')
  @Permissions('table|update')
  async updateSearchIndexPolicy(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(tableSearchIndexPolicyRoSchema))
    policy: ITableSearchIndexPolicyRo
  ): Promise<ITableSearchIndexPolicyVo> {
    return this.tableIndexService.updateSearchIndexPolicy(tableId, policy);
  }

  @Get(':tableId/index/query-policy')
  @Permissions('table|read')
  async getQueryIndexPolicy(@Param('tableId') tableId: string): Promise<ITableQueryIndexPolicyVo> {
    return this.tableIndexService.getQueryIndexPolicy(tableId);
  }

  @Put(':tableId/index/query-policy')
  @Permissions('table|update')
  async updateQueryIndexPolicy(
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(tableQueryIndexPolicyRoSchema))
    policy: ITableQueryIndexPolicyRo
  ): Promise<ITableQueryIndexPolicyVo> {
    return this.tableIndexService.updateQueryIndexPolicy(tableId, policy);
  }

  @Get(':tableId/activated-index')
  @Permissions('table|read')
  @AllowBaseShare()
  async getTableIndex(@Param('tableId') tableId: string): Promise<string[]> {
    return this.tableIndexService.getActivatedTableIndexes(tableId);
  }

  @Get(':tableId/search-vector-status')
  @Permissions('table|read')
  @AllowBaseShare()
  async getSearchVectorStatus(
    @Param('tableId') tableId: string
  ): Promise<ITableSearchVectorStatusVo> {
    return this.tableIndexService.getSearchVectorStatus(tableId);
  }

  @Get(':tableId/actor-columns')
  @SetMetadata(IS_ALLOW_ANONYMOUS, false)
  @Permissions('table|read')
  async getActorColumns(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string
  ): Promise<ITableActorColumnsVo> {
    return this.actorColumnsService.getStatus(baseId, tableId);
  }

  @Post(':tableId/actor-columns/enable')
  @HttpCode(200)
  @SetMetadata(IS_ALLOW_ANONYMOUS, false)
  @Permissions('table|update')
  async enableActorColumns(
    @Param('baseId') baseId: string,
    @Param('tableId') tableId: string,
    @Body(new ZodValidationPipe(enableTableActorColumnsRoSchema)) _body: IEnableTableActorColumnsRo
  ): Promise<ITableActorColumnsVo> {
    return this.actorColumnsService.enable(baseId, tableId);
  }

  @Get(':tableId/abnormal-index')
  @Permissions('table|read')
  @AllowBaseShare()
  async getAbnormalTableIndex(
    @Param('tableId') tableId: string,
    @Query('type') tableIndexType: TableIndex
  ): Promise<IGetAbnormalVo> {
    return this.tableIndexService.getAbnormalTableIndex(tableId, tableIndexType);
  }

  @Patch(':tableId/index/repair')
  @Permissions('table|update')
  async repairIndex(
    @Param('tableId') tableId: string,
    @Query('type') tableIndexType: TableIndex
  ): Promise<void> {
    return this.tableIndexService.repairIndex(tableId, tableIndexType);
  }
}
