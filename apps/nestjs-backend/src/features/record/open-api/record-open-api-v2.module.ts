import { Module } from '@nestjs/common';
import { AttachmentsModule } from '../../attachments/attachments.module';
import { FieldReferenceAdmissionModule } from '../../field-reference-admission/field-reference-admission.module';
import { RecordActorStorageModule } from '../../record-attribution/record-actor-storage.module';
import { SpaceDataDbMigrationGuardModule } from '../../space/space-data-db-migration-guard.module';
import { V2Module } from '../../v2/v2.module';
import { ShareViewScopeService } from '../share-view-scope.service';
import { UserNameListener } from '../user-name.listener.service';
import { RecordOpenApiV2Service } from './record-open-api-v2.service';
import { RecordsPastePreviewRegistrar } from './record-paste-preview-registrar.service';
import { RecordSyncStore } from './record-sync-store.service';

@Module({
  imports: [
    AttachmentsModule,
    FieldReferenceAdmissionModule,
    RecordActorStorageModule,
    SpaceDataDbMigrationGuardModule,
    V2Module,
  ],
  providers: [
    RecordOpenApiV2Service,
    RecordSyncStore,
    ShareViewScopeService,
    RecordsPastePreviewRegistrar,
    UserNameListener,
  ],
  exports: [RecordOpenApiV2Service, ShareViewScopeService],
})
export class RecordOpenApiV2Module {}
