import { Module } from '@nestjs/common';
import { CanaryModule } from '../../canary/canary.module';
import { FieldPeriodicRefreshModule } from '../../field-periodic-refresh/field-periodic-refresh.module';
import { TableIndexModule } from '../../table-index/table-index.module';
import { V2Module } from '../../v2/v2.module';
import { FieldOpenApiV2Module } from './field-open-api-v2.module';
import { FieldOpenApiController } from './field-open-api.controller';

@Module({
  imports: [
    CanaryModule,
    FieldOpenApiV2Module,
    FieldPeriodicRefreshModule,
    TableIndexModule,
    V2Module,
  ],
  controllers: [FieldOpenApiController],
  exports: [FieldOpenApiV2Module, TableIndexModule, FieldPeriodicRefreshModule],
})
export class FieldOpenApiControllerV2Module {}
