import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import ms from 'ms';

export const FIELD_TRASH_UNDO_CLEANUP_QUEUE = 'field-trash-undo-cleanup-queue';
const FIELD_TRASH_UNDO_CLEANUP_JOB = 'field-trash-undo-cleanup';

export interface IFieldTrashUndoCleanupJob {
  tableId: string;
}

/** Time for the transaction that held the values to commit before their cleanup looks. */
const COMMIT_MARGIN_MS = ms('5m');

/** Books the removal of deleted field values that left the trash but wait for an undo. */
@Injectable()
export class FieldTrashUndoCleanupService {
  private readonly logger = new Logger(FieldTrashUndoCleanupService.name);

  constructor(
    @InjectQueue(FIELD_TRASH_UNDO_CLEANUP_QUEUE)
    private readonly queue: Queue<IFieldTrashUndoCleanupJob>
  ) {}

  /**
   * Removes the values held in the table once they expire. Each hold books a job of its own: a
   * shared one could already be running, past the point where it sees them. Nobody waits for the
   * booking, so an unreachable queue neither fails nor stalls the restore or reset; values
   * without a job go with the table's next use of the trash.
   */
  schedule(tableId: string, expiresInSeconds: number): void {
    this.queue
      .add(
        FIELD_TRASH_UNDO_CLEANUP_JOB,
        { tableId },
        {
          delay: Math.max(0, expiresInSeconds) * 1000 + COMMIT_MARGIN_MS,
          // About five days, for a data database that is down or being moved.
          attempts: 8,
          backoff: { type: 'exponential', delay: ms('1h') },
        }
      )
      .catch((error) =>
        this.logger.warn(`Failed to book the field trash cleanup of table ${tableId}: ${error}`)
      );
  }
}
