import { Module } from '@nestjs/common';
import { CanaryModule } from '../../canary/canary.module';
import { TableIndexModule } from '../../table-index/table-index.module';
import { V2Module } from '../../v2/v2.module';
import { TableOpenApiV2Module } from './table-open-api-v2.module';
import { TableController } from './table-open-api.controller';

@Module({
  imports: [CanaryModule, TableIndexModule, TableOpenApiV2Module, V2Module],
  controllers: [TableController],
})
export class TableOpenApiControllerV2Module {}
