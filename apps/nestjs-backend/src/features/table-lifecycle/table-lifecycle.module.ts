import { Module } from '@nestjs/common';
import { RawOpStagingModule } from '../../share-db/raw-op-staging.module';
import { FieldReferenceAdmissionModule } from '../field-reference-admission/field-reference-admission.module';
import { FieldCacheModule } from '../field-cache/field-cache.module';
import { RecordHistoryColdCoreModule } from '../record-history-cold/record-history-cold.module';
import { SettingModule } from '../setting/setting.module';
import { TableIndexModule } from '../table-index/table-index.module';
import { TableMutationCacheModule } from '../table/open-api/table-mutation-cache.module';
import { TrashEntryModule } from '../trash/entry/trash-entry.module';
import { V2Module } from '../v2/v2.module';
import { CrossSpaceLinkCleanupService } from './cross-space-link-cleanup.service';
import { PairConversionRecoveryModule } from './pair-conversion-recovery.module';
import { TableLifecycleCleanupService } from './table-lifecycle-cleanup.service';
import { TablePurgeHookRegistry } from './table-purge.hook';
import { TrustedRetentionContextService } from './trusted-retention-context.service';

@Module({
  imports: [
    RawOpStagingModule,
    FieldReferenceAdmissionModule,
    FieldCacheModule,
    PairConversionRecoveryModule,
    TableIndexModule,
    RecordHistoryColdCoreModule,
    SettingModule,
    TableMutationCacheModule,
    TrashEntryModule,
    V2Module,
  ],
  providers: [
    TableLifecycleCleanupService,
    TablePurgeHookRegistry,
    CrossSpaceLinkCleanupService,
    TrustedRetentionContextService,
  ],
  exports: [
    TableLifecycleCleanupService,
    TablePurgeHookRegistry,
    CrossSpaceLinkCleanupService,
    TrustedRetentionContextService,
  ],
})
export class TableLifecycleModule {}
