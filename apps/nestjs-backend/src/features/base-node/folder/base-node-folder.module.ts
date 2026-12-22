import { Module } from '@nestjs/common';
import { TrashEntryModule } from '../../trash/entry/trash-entry.module';
import { BaseNodeFolderController } from './base-node-folder.controller';
import { BaseNodeFolderService } from './base-node-folder.service';

@Module({
  imports: [TrashEntryModule],
  providers: [BaseNodeFolderService],
  exports: [BaseNodeFolderService],
  controllers: [BaseNodeFolderController],
})
export class BaseNodeFolderModule {}
