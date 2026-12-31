import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import type { Job } from 'bullmq';
import { IThresholdConfig, ThresholdConfig } from '../../../configs/threshold.config';
import { DatabaseRouter } from '../../../global/database-router.service';
import type { NestWorkerOptions } from '../../../utils/nest-worker-options';
import { Processor } from '../../../utils/queue-processor';
import { SpaceDataDbMigrationGuardService } from '../../space/space-data-db-migration-guard.service';
import { V2ContainerService } from '../../v2/v2-container.service';
import {
  FIELD_TRASH_UNDO_TYPE,
  fieldTrashUndoHoldSeconds,
  SWEEP_HELD_FIELD_TRASH_SQL,
} from '../field-trash-record';
import type { IFieldTrashUndoCleanupJob } from './field-trash-undo-cleanup.service';
import { FIELD_TRASH_UNDO_CLEANUP_QUEUE } from './field-trash-undo-cleanup.service';
import { sweepUnderTableLease } from './sweep-under-table-lease';

const queueOptions: NestWorkerOptions = {
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 1000 },
};

@Injectable()
@Processor(FIELD_TRASH_UNDO_CLEANUP_QUEUE, queueOptions)
export class FieldTrashUndoCleanupProcessor extends WorkerHost {
  private readonly logger = new Logger(FieldTrashUndoCleanupProcessor.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly databaseRouter: DatabaseRouter,
    private readonly migrationGuard: SpaceDataDbMigrationGuardService,
    private readonly v2ContainerService: V2ContainerService,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig
  ) {
    super();
  }

  async process({ data: { tableId } }: Job<IFieldTrashUndoCleanupJob>): Promise<number> {
    const table = await this.prismaService.tableMeta.findUnique({
      where: { id: tableId },
      select: { id: true },
    });
    // Deleted for good, and its trash with it.
    if (!table) return 0;
    // Throws while the table moves to another database; a later attempt finds it there.
    await this.migrationGuard.assertTableWritable(tableId);
    const swept = await sweepUnderTableLease(this.v2ContainerService, tableId, () =>
      this.databaseRouter.dataPrismaTransactionForTable(
        tableId,
        (prisma) =>
          prisma.$executeRawUnsafe(
            SWEEP_HELD_FIELD_TRASH_SQL,
            tableId,
            FIELD_TRASH_UNDO_TYPE,
            fieldTrashUndoHoldSeconds(this.thresholdConfig.undoExpirationTime)
          ),
        { timeout: this.thresholdConfig.bigTransactionTimeout }
      )
    );
    // An undo may read them right now; a later attempt removes them.
    if (swept.isErr()) throw new Error(swept.error.message);
    return swept.value;
  }

  // BullMQ keeps a thrown job's reason in redis and logs nothing itself
  @OnWorkerEvent('failed')
  onFailed(job: Job<IFieldTrashUndoCleanupJob> | undefined, error: Error) {
    this.logger.warn(
      `Field trash cleanup of table ${job?.data.tableId ?? 'unknown'} failed ` +
        `(attempt ${job?.attemptsMade ?? 0}): ${error?.stack ?? error}`
    );
  }
}
