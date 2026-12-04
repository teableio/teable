import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { EventJobModule } from '../../../event-emitter/event-job/event-job.module';
import { ShareDbModule } from '../../../share-db/share-db.module';
import { StorageModule } from '../../attachments/plugins/storage.module';
import { NotificationModule } from '../../notification/notification.module';
import { RecordMutationPolicyModule } from '../../record-mutation-policy/record-mutation-policy.module';
import { SpaceDataDbMigrationGuardModule } from '../../space/space-data-db-migration-guard.module';
import { V2Module } from '../../v2/v2.module';
import { ImportMetricsModule } from '../metrics/import-metrics.module';
import {
  ImportTableCsvChunkQueueProcessor,
  TABLE_IMPORT_CSV_CHUNK_QUEUE,
} from './import-csv-chunk.processor';
import { ImportTableCsvQueueProcessor, TABLE_IMPORT_CSV_QUEUE } from './import-csv.processor';
import {
  ImportTableResultQueueProcessor,
  TABLE_IMPORT_RESULT_QUEUE,
} from './import-result.processor';

@Module({
  providers: [
    ImportTableCsvChunkQueueProcessor,
    ImportTableCsvQueueProcessor,
    ImportTableResultQueueProcessor,
  ],
  imports: [
    EventJobModule.registerQueue(TABLE_IMPORT_CSV_CHUNK_QUEUE),
    EventJobModule.registerQueue(TABLE_IMPORT_CSV_QUEUE),
    EventJobModule.registerQueue(TABLE_IMPORT_RESULT_QUEUE),
    ShareDbModule,
    SpaceDataDbMigrationGuardModule,
    V2Module,
    NotificationModule,
    StorageModule,
    EventEmitterModule,
    ImportMetricsModule,
    RecordMutationPolicyModule,
  ],
  exports: [
    ImportTableCsvChunkQueueProcessor,
    ImportTableCsvQueueProcessor,
    ImportTableResultQueueProcessor,
  ],
})
export class ImportCsvChunkModule {}
