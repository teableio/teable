import { Module } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { ORPCModule } from '@orpc/nest';
import { onError } from '@orpc/server';
import { LoggerModule } from '../../logger/logger.module';
import { ShareDbModule } from '../../share-db/share-db.module';
import { AttachmentsStorageModule } from '../attachments/attachments-storage.module';
import { CollaboratorModule } from '../collaborator/collaborator.module';
import { FieldReferenceAdmissionModule } from '../field-reference-admission/field-reference-admission.module';
import { NotificationModule } from '../notification/notification.module';
import { SpaceDataDbMigrationGuardModule } from '../space/space-data-db-migration-guard.module';
import { PairConversionRecoveryModule } from '../table-lifecycle/pair-conversion-recovery.module';
import { V2ViewTrashService } from '../trash/v2-view-trash.service';
import { ComputedAnomalyNotificationService } from './computed-outbox-trigger/computed-anomaly-notification.service';
import { ComputedOutboxAnomalyService } from './computed-outbox-trigger/computed-outbox-anomaly.service';
import { ComputedOutboxClaimConcurrencyService } from './computed-outbox-trigger/computed-outbox-claim-concurrency.service';
import { ComputedOutboxLineageService } from './computed-outbox-trigger/computed-outbox-lineage.service';
import { ComputedOutboxMonitorService } from './computed-outbox-trigger/computed-outbox-monitor.service';
import { ComputedOutboxRedriveService } from './computed-outbox-trigger/computed-outbox-redrive.service';
import { ComputedOutboxWakeupProducerModule } from './computed-outbox-trigger/computed-outbox-wakeup-producer.module';
import { ComputedOutboxWorkerConcurrencyService } from './computed-outbox-trigger/computed-outbox-worker-concurrency.service';
import { ComputedReliabilityReconciliationService } from './computed-outbox-trigger/computed-reliability-reconciliation.service';
import { DomainEventWakeupProducerModule } from './domain-event-outbox-trigger/domain-event-wakeup-producer.module';
import { RecordTitleReader } from './record-title-reader';
import { TableQueryObservationRuntimeModule } from './table-query-observation-runtime.module';
import { TableQuerySearchVectorRuntimeService } from './table-query-search-vector-runtime.service';
import { V2ActionTriggerService } from './v2-action-trigger.service';
import { V2ActorColumnsService } from './v2-actor-columns.service';
import { V2BaseNodeCompatService } from './v2-base-node-compat.service';
import {
  V2CollaboratorNotificationDispatcher,
  V2CollaboratorNotificationService,
} from './v2-collaborator-notification.service';
import { V2ContainerService } from './v2-container.service';
import { V2DeletePreviewResourceAuthorizationRegistrar } from './v2-delete-preview-resource-authorization';
import { V2DeletionReferenceEvidenceNormalizer } from './v2-deletion-reference-evidence-normalizer';
import { V2ExecutionContextFactory } from './v2-execution-context.factory';
import { V2FieldDeleteCompatService } from './v2-field-delete-compat.service';
import { V2ImportReceiptRegistrar } from './v2-import-receipt.service';
import { V2OpenApiController } from './v2-openapi.controller';
import { reportV2ServerError } from './v2-orpc-server-error';
import { V2PublicProcedureService } from './v2-public-procedure.service';
import { V2RecordHistoryService } from './v2-record-history.service';
import { V2RecordQueryPlanService } from './v2-record-query-plan.service';
import { V2SchemaOperationRunnerService } from './v2-schema-operation-runner.service';
import { V2TableDeleteSideEffectService } from './v2-table-delete-side-effect.service';
import { V2TablePropertiesCompatService } from './v2-table-properties-compat.service';
import { V2UserRenamePropagationService } from './v2-user-rename-propagation.service';
import { V2ViewDeleteSideEffectService } from './v2-view-delete-side-effect.service';
import { V2ViewSharePasswordHasher } from './v2-view-share-password-hasher';
import { V2ViewShareSideEffectService } from './v2-view-share-side-effect.service';
import { V2ViewTrashSnapshotService } from './v2-view-trash-snapshot.service';
import { BaseVcsController } from './vcs/base-vcs.controller';
import { NestVcsAccessPolicy } from './vcs/nest-vcs-access-policy.service';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const formatIssuePath = (path: unknown): string => {
  if (typeof path === 'string') return path;
  if (!Array.isArray(path) || path.length === 0) return '';

  let formatted = '';
  for (const segment of path) {
    if (typeof segment === 'number') {
      formatted += `[${segment}]`;
      continue;
    }
    const text = String(segment);
    formatted = formatted ? `${formatted}.${text}` : text;
  }

  return formatted;
};

const formatIssue = (issue: unknown): string | null => {
  if (!isRecord(issue)) return null;

  const message = typeof issue.message === 'string' ? issue.message : '';
  const path = formatIssuePath(issue.path);

  if (message && path) return `${path}: ${message}`;
  if (message) return message;
  if (path) return path;
  return null;
};

const formatIssues = (data: unknown): string[] => {
  if (!isRecord(data)) return [];
  const issues = data.issues;
  if (!Array.isArray(issues)) return [];

  return issues.map(formatIssue).filter((issue): issue is string => Boolean(issue));
};

const toErrorMessage = (body: unknown): string => {
  if (typeof body === 'string') return body;
  if (!isRecord(body)) return 'Unexpected error';

  const message = typeof body.message === 'string' ? body.message : 'Unexpected error';
  const issues = formatIssues(body.data);
  if (issues.length > 0) return `${message}: ${issues.join('; ')}`;

  return message;
};

export const toV2HttpError = (
  body: unknown
):
  | string
  | {
      readonly message: string;
      readonly code: string;
      readonly tags: ReadonlyArray<string>;
      readonly details?: Record<string, unknown>;
      readonly localization?: Record<string, unknown>;
    } => {
  const message = toErrorMessage(body);
  if (!isRecord(body) || !isRecord(body.data) || typeof body.data.domainCode !== 'string') {
    return message;
  }

  const tags = Array.isArray(body.data.domainTags)
    ? body.data.domainTags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  return {
    message,
    code: body.data.domainCode,
    tags,
    ...(isRecord(body.data.details) ? { details: body.data.details } : {}),
    ...(isRecord(body.data.localization) ? { localization: body.data.localization } : {}),
  };
};

@Module({
  imports: [
    ORPCModule.forRoot({
      interceptors: [onError((error) => reportV2ServerError(error))],
      customErrorResponseBodyEncoder: (error) => ({
        ok: false,
        error: toV2HttpError(error.toJSON()),
      }),
    }),
    LoggerModule.register(),
    AttachmentsStorageModule,
    ShareDbModule,
    CollaboratorModule,
    NotificationModule,
    FieldReferenceAdmissionModule,
    SpaceDataDbMigrationGuardModule,
    PairConversionRecoveryModule,
    TableQueryObservationRuntimeModule,
    ComputedOutboxWakeupProducerModule.register(),
    DomainEventWakeupProducerModule,
  ],
  controllers: [V2OpenApiController, BaseVcsController],
  providers: [
    DiscoveryService,
    V2ContainerService,
    V2ExecutionContextFactory,
    RecordTitleReader,
    V2ActorColumnsService,
    NestVcsAccessPolicy,
    TableQuerySearchVectorRuntimeService,
    V2PublicProcedureService,
    V2ActionTriggerService,
    V2BaseNodeCompatService,
    V2CollaboratorNotificationDispatcher,
    V2CollaboratorNotificationService,
    V2UserRenamePropagationService,
    V2DeletionReferenceEvidenceNormalizer,
    V2DeletePreviewResourceAuthorizationRegistrar,
    V2FieldDeleteCompatService,
    V2ImportReceiptRegistrar,
    V2RecordHistoryService,
    V2RecordQueryPlanService,
    V2SchemaOperationRunnerService,
    V2TableDeleteSideEffectService,
    V2TablePropertiesCompatService,
    V2ViewSharePasswordHasher,
    V2ViewTrashSnapshotService,
    V2ViewTrashService,
    V2ViewDeleteSideEffectService,
    V2ViewShareSideEffectService,
    ComputedOutboxRedriveService,
    ComputedReliabilityReconciliationService,
    ComputedOutboxMonitorService,
    ComputedAnomalyNotificationService,
    ComputedOutboxAnomalyService,
    ComputedOutboxLineageService,
    ComputedOutboxWorkerConcurrencyService,
    ComputedOutboxClaimConcurrencyService,
  ],
  exports: [
    V2ContainerService,
    TableQueryObservationRuntimeModule,
    V2ExecutionContextFactory,
    RecordTitleReader,
    V2ActorColumnsService,
    V2RecordQueryPlanService,
    TableQuerySearchVectorRuntimeService,
    V2PublicProcedureService,
    V2UserRenamePropagationService,
    V2DeletionReferenceEvidenceNormalizer,
    ComputedOutboxWakeupProducerModule,
    ComputedOutboxMonitorService,
    ComputedAnomalyNotificationService,
    ComputedOutboxAnomalyService,
    ComputedOutboxLineageService,
    ComputedOutboxWorkerConcurrencyService,
    ComputedOutboxClaimConcurrencyService,
  ],
})
export class V2Module {}
