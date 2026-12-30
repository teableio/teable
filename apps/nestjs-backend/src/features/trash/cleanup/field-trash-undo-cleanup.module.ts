import { Module } from '@nestjs/common';
import { EventJobModule } from '../../../event-emitter/event-job/event-job.module';
import { V2Module } from '../../v2/v2.module';
import { FieldTrashUndoCleanupProcessor } from './field-trash-undo-cleanup.processor';
import {
  FIELD_TRASH_UNDO_CLEANUP_QUEUE,
  FieldTrashUndoCleanupService,
} from './field-trash-undo-cleanup.service';

/** Books cleanups; what feature modules import. */
@Module({
  imports: [EventJobModule.registerQueue(FIELD_TRASH_UNDO_CLEANUP_QUEUE)],
  providers: [FieldTrashUndoCleanupService],
  exports: [FieldTrashUndoCleanupService],
})
export class FieldTrashUndoCleanupCoreModule {}

// queue consumer: mounted by the app root only
@Module({
  imports: [EventJobModule.registerQueue(FIELD_TRASH_UNDO_CLEANUP_QUEUE), V2Module],
  providers: [FieldTrashUndoCleanupProcessor],
})
export class FieldTrashUndoCleanupModule {}
