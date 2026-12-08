import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { EventJobModule } from '../../../event-emitter/event-job/event-job.module';
import { StorageModule } from '../../attachments/plugins/storage.module';
import { NotificationModule } from '../../notification/notification.module';
import { RecordActorStorageModule } from '../../record-attribution/record-actor-storage.module';
import { RecordMutationPolicyModule } from '../../record-mutation-policy/record-mutation-policy.module';
import { V2Module } from '../../v2/v2.module';
import { BaseImportComputedModule } from '../base-import-computed.module';
import { BASE_IMPORT_ATTACHMENTS_CSV_QUEUE } from './base-import-attachments-csv.processor';
import { BASE_IMPORT_CSV_QUEUE, BaseImportCsvQueueProcessor } from './base-import-csv.processor';
import { BaseImportJunctionCsvModule } from './base-import-junction-csv.module';

@Module({
  providers: [BaseImportCsvQueueProcessor],
  imports: [
    EventJobModule.registerQueue(BASE_IMPORT_CSV_QUEUE),
    EventJobModule.registerQueue(BASE_IMPORT_ATTACHMENTS_CSV_QUEUE),
    StorageModule,
    BaseImportJunctionCsvModule,
    BaseImportComputedModule,
    NotificationModule,
    V2Module,
    EventEmitterModule,
    RecordActorStorageModule,
    RecordMutationPolicyModule,
  ],
  exports: [BaseImportCsvQueueProcessor],
})
export class BaseImportCsvModule {}
