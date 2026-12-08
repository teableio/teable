import { Module } from '@nestjs/common';
import { CanaryModule } from '../canary/canary.module';
import { FieldOpenApiV2Module } from '../field/open-api/field-open-api-v2.module';
import { RecordOpenApiV2Module } from '../record/open-api/record-open-api-v2.module';
import { SelectionController } from './selection.controller';

@Module({
  imports: [RecordOpenApiV2Module, FieldOpenApiV2Module, CanaryModule],
  controllers: [SelectionController],
})
export class SelectionControllerV2Module {}
