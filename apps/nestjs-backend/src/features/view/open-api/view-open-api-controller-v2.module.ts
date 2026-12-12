import { Module } from '@nestjs/common';
import { CanaryModule } from '../../canary/canary.module';
import { ViewOpenApiV2Module } from './view-open-api-v2.module';
import { ViewOpenApiController } from './view-open-api.controller';

@Module({
  imports: [CanaryModule, ViewOpenApiV2Module],
  controllers: [ViewOpenApiController],
  exports: [ViewOpenApiV2Module],
})
export class ViewOpenApiControllerV2Module {}
