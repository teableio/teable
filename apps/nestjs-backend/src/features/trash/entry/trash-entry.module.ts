import { Module } from '@nestjs/common';
import { TrashEntryService } from './trash-entry.service';

@Module({
  providers: [TrashEntryService],
  exports: [TrashEntryService],
})
export class TrashEntryModule {}
