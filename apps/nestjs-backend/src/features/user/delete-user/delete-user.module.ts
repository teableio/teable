import { Module } from '@nestjs/common';
import { StorageModule } from '../../attachments/plugins/storage.module';
import { SessionStoreService } from '../../auth/session/session-store.service';
import { CollaboratorModule } from '../../collaborator/collaborator.module';
import { InvitationModule } from '../../invitation/invitation.module';
import { TrashEntryModule } from '../../trash/entry/trash-entry.module';
import { DeleteUserService } from './delete-user.service';

@Module({
  imports: [StorageModule, TrashEntryModule, CollaboratorModule, InvitationModule],
  providers: [DeleteUserService, SessionStoreService],
  exports: [DeleteUserService],
})
export class DeleteUserModule {}
