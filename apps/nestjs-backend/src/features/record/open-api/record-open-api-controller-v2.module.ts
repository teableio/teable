import { Module } from '@nestjs/common';
import { CanaryModule } from '../../canary/canary.module';
import { SpaceDataDbMigrationGuardModule } from '../../space/space-data-db-migration-guard.module';
import { V2Module } from '../../v2/v2.module';
import { RecordHistoryReadModule } from './record-history-read.module';
import { RecordOpenApiV2Module } from './record-open-api-v2.module';
import { RecordOpenApiController } from './record-open-api.controller';

@Module({
  imports: [
    CanaryModule,
    RecordOpenApiV2Module,
    RecordHistoryReadModule,
    SpaceDataDbMigrationGuardModule,
    V2Module,
  ],
  controllers: [RecordOpenApiController],
  exports: [RecordOpenApiV2Module],
})
export class RecordOpenApiControllerV2Module {}
