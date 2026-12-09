import { Module } from '@nestjs/common';
import { CanaryModule } from '../../canary/canary.module';
import { SpaceDataDbMigrationGuardModule } from '../../space/space-data-db-migration-guard.module';
import { AggregationOpenApiV2Module } from './aggregation-open-api-v2.module';
import { AggregationOpenApiController } from './aggregation-open-api.controller';

@Module({
  controllers: [AggregationOpenApiController],
  imports: [CanaryModule, SpaceDataDbMigrationGuardModule, AggregationOpenApiV2Module],
  exports: [AggregationOpenApiV2Module],
})
export class AggregationOpenApiControllerV2Module {}
