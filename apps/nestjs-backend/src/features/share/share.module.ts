import { Module } from '@nestjs/common';
import { DbProvider } from '../../db-provider/db.provider';
import { AuthModule } from '../auth/auth.module';
import { CanaryModule } from '../canary/canary.module';
import { CollaboratorModule } from '../collaborator/collaborator.module';
import { FieldOpenApiV2Module } from '../field/open-api/field-open-api-v2.module';
import { RecordOpenApiV2Module } from '../record/open-api/record-open-api-v2.module';
import { SpaceDataDbMigrationGuardModule } from '../space/space-data-db-migration-guard.module';
import { V2ShareController, V2ShareIdentityGuard } from '../v2/share/v2-share.controller';
import { V2ShareService } from '../v2/share/v2-share.service';
import { TableQuerySearchVectorRuntimeService } from '../v2/table-query-search-vector-runtime.service';
import { V2Module } from '../v2/v2.module';
import { ViewOpenApiV2Module } from '../view/open-api/view-open-api-v2.module';
import { ShareAuthModule } from './share-auth.module';
import { ShareSocketService } from './share-socket.service';
import { ShareController } from './share.controller';
import { ShareService } from './share.service';
import { SharedViewRecordQueryV2Service } from './shared-view-record-query-v2.service';

@Module({
  imports: [
    AuthModule,
    FieldOpenApiV2Module,
    RecordOpenApiV2Module,
    ShareAuthModule,
    CollaboratorModule,
    ViewOpenApiV2Module,
    CanaryModule,
    SpaceDataDbMigrationGuardModule,
    V2Module,
  ],
  providers: [
    ShareService,
    V2ShareService,
    V2ShareIdentityGuard,
    DbProvider,
    ShareSocketService,
    SharedViewRecordQueryV2Service,
    TableQuerySearchVectorRuntimeService,
  ],
  controllers: [ShareController, V2ShareController],
  exports: [ShareService, ShareSocketService],
})
export class ShareModule {}
