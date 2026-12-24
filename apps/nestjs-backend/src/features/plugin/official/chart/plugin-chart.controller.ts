import { Controller, Get, Param, Query } from '@nestjs/common';
import {
  getDashboardInstallPluginQueryRoSchema,
  getPluginPanelInstallPluginQueryRoSchema,
  IGetDashboardInstallPluginQueryRo,
  IGetPluginPanelInstallPluginQueryRo,
  type IBaseQueryVo,
} from '@teable/openapi';
import { ZodValidationPipe } from '../../../../zod.validation.pipe';
import { AllowBaseShare } from '../../../auth/decorators/allow-base-share.decorator';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResourceMeta } from '../../../auth/decorators/resource_meta.decorator';
import { PluginChartService } from './plugin-chart.service';

/** A chart's query returns record data, so a token needs `record|read` as for the records. */
@Controller('api/plugin/chart')
export class PluginChartController {
  constructor(private readonly pluginChartService: PluginChartService) {}

  @Get(':pluginInstallId/plugin-panel/:positionId/query')
  @Permissions('table|read', 'record|read')
  @ResourceMeta('tableId', 'query')
  getPluginPanelPluginQuery(
    @Param('pluginInstallId') pluginInstallId: string,
    @Param('positionId') positionId: string,
    @Query(new ZodValidationPipe(getPluginPanelInstallPluginQueryRoSchema))
    query: IGetPluginPanelInstallPluginQueryRo
  ): Promise<IBaseQueryVo> {
    const { tableId, cellFormat } = query;
    return this.pluginChartService.getPluginPanelPluginQuery(
      pluginInstallId,
      positionId,
      tableId,
      cellFormat
    );
  }

  @Get(':pluginInstallId/dashboard/:positionId/query')
  @AllowBaseShare()
  @Permissions('base|read', 'record|read')
  @ResourceMeta('baseId', 'query')
  getDashboardPluginQuery(
    @Param('pluginInstallId') pluginInstallId: string,
    @Param('positionId') positionId: string,
    @Query(new ZodValidationPipe(getDashboardInstallPluginQueryRoSchema))
    query: IGetDashboardInstallPluginQueryRo
  ): Promise<IBaseQueryVo> {
    const { baseId, cellFormat } = query;
    return this.pluginChartService.getDashboardPluginQuery(
      pluginInstallId,
      positionId,
      baseId,
      cellFormat
    );
  }
}
