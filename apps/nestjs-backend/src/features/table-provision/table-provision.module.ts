import { Module } from '@nestjs/common';
import { DistributedLockModule } from '../../distributed-lock';
import { TableProvisionReconciliationService } from './table-provision-reconciliation.service';

/**
 * Mounted once, on the application root: the reconciler is a background sweep,
 * not a request-path dependency, and must not be instantiated by every feature
 * module that happens to import the table or base module.
 */
@Module({
  imports: [DistributedLockModule],
  providers: [TableProvisionReconciliationService],
})
export class TableProvisionModule {}
