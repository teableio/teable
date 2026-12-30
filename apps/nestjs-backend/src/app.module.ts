/* eslint-disable @typescript-eslint/naming-convention */
import { BullModule } from '@nestjs/bullmq';
import type { ModuleMetadata, OnModuleDestroy } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DiscoveryService, HttpAdapterHost, ModuleRef } from '@nestjs/core';
import Redis from 'ioredis';
import type { ICacheConfig } from './configs/cache.config';
import { ConfigModule } from './configs/config.module';
import { AccessTokenModule } from './features/access-token/access-token.module';
import { AggregationOpenApiControllerV2Module } from './features/aggregation/open-api/aggregation-open-api-controller-v2.module';
import { AiModule } from './features/ai/ai.module';
import { AirtableImportModule } from './features/airtable-import/airtable-import.module';
import { AttachmentsModule } from './features/attachments/attachments.module';
import { AuthModule } from './features/auth/auth.module';
import { BaseModule } from './features/base/base.module';
import { ExportBaseCleanupModule } from './features/base/export-cleanup/export-base-cleanup.module';
import { BaseNodeModule } from './features/base-node/base-node.module';
import { BaseShareOpenModule } from './features/base-share/base-share-open.module';
import { BaseShareModule } from './features/base-share/base-share.module';
import { BuiltinAssetsInitModule } from './features/builtin-assets-init';
import { CanaryModule } from './features/canary';
import { CoalesceConsumerModule } from './features/coalesce/coalesce-consumer.module';
import { CollaboratorModule } from './features/collaborator/collaborator.module';
import { CommentOpenApiModule } from './features/comment/comment-open-api.module';
import { DashboardModule } from './features/dashboard/dashboard.module';
import { ExportOpenApiModule } from './features/export/open-api/export-open-api.module';
import { FieldOpenApiControllerV2Module } from './features/field/open-api/field-open-api-controller-v2.module';
import { GoogleSheetImportModule } from './features/google-sheet-import/google-sheet-import.module';
import { HealthModule } from './features/health/health.module';
import { ImportOpenApiModule } from './features/import/open-api/import-open-api.module';
import { IntegrityModule } from './features/integrity/integrity.module';
import { InvitationModule } from './features/invitation/invitation.module';
import { MailSenderOpenApiModule } from './features/mail-sender/open-api/mail-sender-open-api.module';
import { MailSenderMergeModule } from './features/mail-sender/open-api/mail-sender.merge.module';
import { NextModule } from './features/next/next.module';
import { NotificationCleanupModule } from './features/notification/cleanup/notification-cleanup.module';
import { NotificationModule } from './features/notification/notification.module';
import { OAuthModule } from './features/oauth/oauth.module';
import { OrganizationModule } from './features/organization/organization.module';
import { PinModule } from './features/pin/pin.module';
import { PluginChartModule } from './features/plugin/official/chart/plugin-chart.module';
import { PluginModule } from './features/plugin/plugin.module';
import { PluginContextMenuModule } from './features/plugin-context-menu/plugin-context-menu.module';
import { PluginPanelModule } from './features/plugin-panel/plugin-panel.module';
import { RecordOpenApiControllerV2Module } from './features/record/open-api/record-open-api-controller-v2.module';
import { RecordHistoryColdModule } from './features/record-history-cold/record-history-cold.module';
import { RecordRemovalColdModule } from './features/record-removal-cold/record-removal-cold.module';
import { SelectionControllerV2Module } from './features/selection/selection-controller-v2.module';
import { AdminOpenApiModule } from './features/setting/open-api/admin-open-api.module';
import { SettingOpenApiModule } from './features/setting/open-api/setting-open-api.module';
import { ShareModule } from './features/share/share.module';
import { ShortLinkModule } from './features/short-link/short-link.module';
import { SpaceModule } from './features/space/space.module';
import { TableOpenApiControllerV2Module } from './features/table/open-api/table-open-api-controller-v2.module';
import { TableProvisionModule } from './features/table-provision/table-provision.module';
import { TemplateOpenApiModule } from './features/template/template-open-api.module';
import { FieldTrashUndoCleanupModule } from './features/trash/cleanup/field-trash-undo-cleanup.module';
import { TrashModule } from './features/trash/trash.module';
import { UndoRedoV2Module } from './features/undo-redo/open-api/undo-redo-v2.module';
import { UserModule } from './features/user/user.module';
import { ComputedOutboxWakeupConsumerModule } from './features/v2/computed-outbox-trigger/computed-outbox-wakeup-consumer.module';
import { ComputedReliabilityReconciliationService } from './features/v2/computed-outbox-trigger/computed-reliability-reconciliation.service';
import { DomainEventWakeupConsumerModule } from './features/v2/domain-event-outbox-trigger/domain-event-wakeup-consumer.module';
import { V2ContainerService } from './features/v2/v2-container.service';
import { V2DataQueryExplainModule } from './features/v2/v2-data-query-explain.module';
import { V2DataQueryModule } from './features/v2/v2-data-query.module';
import { V2PublicModule } from './features/v2/v2-public.module';
import { V2Module } from './features/v2/v2.module';
import { ViewOpenApiControllerV2Module } from './features/view/open-api/view-open-api-controller-v2.module';
import { GlobalModule } from './global/global.module';
import { InitBootstrapProvider } from './global/init-bootstrap.provider';
import { LoggerModule } from './logger/logger.module';
import { ObservabilityModule } from './observability/observability.module';
import { drainRootEvents } from './utils/root-event-drain';
import { WsModule } from './ws/ws.module';

export const appModules = {
  imports: [
    LoggerModule.register(),
    MailSenderOpenApiModule,
    MailSenderMergeModule,
    CoalesceConsumerModule,
    HealthModule,
    NextModule,
    FieldOpenApiControllerV2Module,
    TableOpenApiControllerV2Module,
    RecordOpenApiControllerV2Module,
    ViewOpenApiControllerV2Module,
    TemplateOpenApiModule,
    BaseModule,
    BaseNodeModule,
    IntegrityModule,
    AttachmentsModule,
    WsModule,
    SelectionControllerV2Module,
    TableProvisionModule,
    UndoRedoV2Module,
    AggregationOpenApiControllerV2Module,
    UserModule,
    AuthModule,
    SpaceModule,
    CollaboratorModule,
    InvitationModule,
    ShareModule,
    ShortLinkModule,
    BaseShareModule,
    BaseShareOpenModule,
    NotificationModule,
    NotificationCleanupModule,
    ExportBaseCleanupModule,
    AccessTokenModule,
    ImportOpenApiModule,
    AirtableImportModule,
    GoogleSheetImportModule,
    ExportOpenApiModule,
    PinModule,
    AdminOpenApiModule,
    CanaryModule,
    SettingOpenApiModule,
    OAuthModule,
    TrashModule,
    FieldTrashUndoCleanupModule,
    DashboardModule,
    CommentOpenApiModule,
    OrganizationModule,
    AiModule,
    PluginModule,
    PluginPanelModule,
    // the ONLY mount of the cold queue CONSUMERS: feature modules import
    // the Core modules (services only), so auxiliary entrypoints composing
    // them never become competing cold-queue workers
    RecordHistoryColdModule,
    RecordRemovalColdModule,
    PluginContextMenuModule,
    PluginChartModule,
    ObservabilityModule,
    BuiltinAssetsInitModule,
    V2Module,
    V2PublicModule,
    V2DataQueryModule.register(),
    V2DataQueryExplainModule.register(),
    ComputedOutboxWakeupConsumerModule.register(),
    DomainEventWakeupConsumerModule,
  ],
  providers: [InitBootstrapProvider],
};

@Module({
  ...appModules,
  imports: [
    GlobalModule,
    ...appModules.imports,
    BullModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => {
        const redisUri = configService.get<ICacheConfig>('cache')?.redis.uri;
        if (!redisUri) {
          throw new Error('Redis URI is not defined');
        }
        const redis = new Redis(redisUri, { lazyConnect: true, maxRetriesPerRequest: null });
        await redis.connect();

        return {
          connection: redis,
          // Tests give short-lived app instances their own queue namespace so
          // they don't consume each other's jobs; unset means the bull default.
          prefix: process.env.BACKEND_QUEUE_PREFIX,
        };
      },
      inject: [ConfigService],
    }),
  ],
  controllers: [],
})
export class AppModule implements OnModuleDestroy {
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly httpAdapterHost: HttpAdapterHost
  ) {}

  onModuleDestroy(): Promise<void> {
    return drainRootEvents(
      this.moduleRef.get(V2ContainerService, { strict: false }),
      this.httpAdapterHost.httpAdapter?.getHttpServer(),
      this.moduleRef.get(DiscoveryService, { strict: false }),
      this.moduleRef.get(ComputedReliabilityReconciliationService, { strict: false })
    );
  }

  static register(customModuleMetadata: ModuleMetadata) {
    return {
      module: AppModule,
      ...customModuleMetadata,
    };
  }
}
