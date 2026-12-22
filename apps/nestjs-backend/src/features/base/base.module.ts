import { Module } from '@nestjs/common';
import { DbProvider } from '../../db-provider/db.provider';
import { AttachmentsStorageModule } from '../attachments/attachments-storage.module';
import { StorageModule } from '../attachments/plugins/storage.module';
import { BaseNodeModule } from '../base-node/base-node.module';
import { BaseNodeFolderModule } from '../base-node/folder/base-node-folder.module';
import { BaseShareModule } from '../base-share/base-share.module';
import { CanaryModule } from '../canary';
import { CollaboratorModule } from '../collaborator/collaborator.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { FieldOpenApiV2Module } from '../field/open-api/field-open-api-v2.module';
import { FieldReferenceAdmissionModule } from '../field-reference-admission/field-reference-admission.module';
import { InvitationModule } from '../invitation/invitation.module';
import { NotificationModule } from '../notification/notification.module';
import { PinModule } from '../pin/pin.module';
import { PluginModule } from '../plugin/plugin.module';
import { PluginPanelModule } from '../plugin-panel/plugin-panel.module';
import { RecordMutationPolicyModule } from '../record-mutation-policy/record-mutation-policy.module';
import { ShortLinkModule } from '../short-link/short-link.module';
import { ActorStorageRoutingService } from '../space/actor-storage-routing.service';
import { SpaceDataDbCopyModule } from '../space/space-data-db-copy.module';
import { SpaceDataDbMigrationGuardModule } from '../space/space-data-db-migration-guard.module';
import { TableLifecycleModule } from '../table-lifecycle/table-lifecycle.module';
import { TrashEntryModule } from '../trash/entry/trash-entry.module';
import { LastVisitModule } from '../user/last-visit/last-visit.module';
import { V2Module } from '../v2/v2.module';
import { BaseDataDbMoveService } from './base-data-db-move.service';
import { BaseDuplicatePreviewRegistrar } from './base-duplicate-preview.service';
import { BaseDuplicateV2Service } from './base-duplicate-v2.service';
import { BaseErdService } from './base-erd.service';
import { BaseExportCoordinatorModule } from './base-export-coordinator.module';
import { BaseExportStructureService } from './base-export-structure.service';
import { BaseExportV2Service } from './base-export-v2.service';
import { BaseImportComputedModule } from './base-import-computed.module';
import { BaseImportAttachmentsCsvModule } from './base-import-processor/base-import-attachments-csv.module';
import { BaseImportAttachmentsModule } from './base-import-processor/base-import-attachments.module';
import { BaseImportCsvModule } from './base-import-processor/base-import-csv.module';
import { BaseImportV2Service } from './base-import-v2.service';
import { BASE_META_MOVE_SERVICE } from './base-meta-move.service';
import { BasePersonalOrderService } from './base-personal-order.service';
import { BaseQueryModule } from './base-query/base-query.module';
import { BaseController } from './base.controller';
import { BaseService } from './base.service';

@Module({
  controllers: [BaseController],
  imports: [
    CanaryModule,
    CollaboratorModule,
    FieldOpenApiV2Module,
    FieldReferenceAdmissionModule,
    InvitationModule,
    StorageModule,
    AttachmentsStorageModule,
    NotificationModule,
    BaseImportAttachmentsModule,
    BaseImportComputedModule,
    BaseQueryModule,
    BaseImportCsvModule,
    BaseImportAttachmentsCsvModule,
    TableLifecycleModule,
    V2Module,
    BaseExportCoordinatorModule,
    SpaceDataDbCopyModule,
    SpaceDataDbMigrationGuardModule,
    RecordMutationPolicyModule,
    DashboardModule,
    ShortLinkModule,
    TrashEntryModule,
    PinModule,
    LastVisitModule,
    BaseShareModule,
    PluginModule,
    BaseNodeFolderModule,
    BaseNodeModule,
    PluginPanelModule,
  ],
  providers: [
    ActorStorageRoutingService,
    DbProvider,
    BaseService,
    BasePersonalOrderService,
    { provide: BASE_META_MOVE_SERVICE, useExisting: BaseService },
    BaseDataDbMoveService,
    BaseErdService,
    BaseExportV2Service,
    BaseExportStructureService,
    BaseImportV2Service,
    BaseDuplicatePreviewRegistrar,
    BaseDuplicateV2Service,
  ],
  exports: [
    BaseService,
    BasePersonalOrderService,
    BaseDataDbMoveService,
    BaseErdService,
    BaseDuplicatePreviewRegistrar,
    BaseDuplicateV2Service,
    BaseExportV2Service,
    BaseExportStructureService,
    BaseImportComputedModule,
    BaseImportV2Service,
    BaseQueryModule,
  ],
})
export class BaseModule {}
