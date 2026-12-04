import { Module } from '@nestjs/common';
import { PermissionModule } from '../auth/permission.module';
import { BaseModule } from '../base/base.module';
import { RecordOpenApiV2Module } from '../record/open-api/record-open-api-v2.module';
import { SourceImportTaskModule } from '../source-import-task/source-import-task.module';
import { TableOpenApiV2Module } from '../table/open-api/table-open-api-v2.module';
import { GoogleSheetImportController } from './google-sheet-import.controller';
import { GoogleSheetImportService } from './google-sheet-import.service';

@Module({
  imports: [
    BaseModule,
    TableOpenApiV2Module,
    RecordOpenApiV2Module,
    PermissionModule,
    SourceImportTaskModule,
  ],
  controllers: [GoogleSheetImportController],
  providers: [GoogleSheetImportService],
  exports: [GoogleSheetImportService],
})
export class GoogleSheetImportModule {}
