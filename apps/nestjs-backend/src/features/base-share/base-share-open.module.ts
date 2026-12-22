import { Module } from '@nestjs/common';
import { PermissionModule } from '../auth/permission.module';
import { BaseModule } from '../base/base.module';
import { CanaryModule } from '../canary';
import { BaseShareOpenController } from './base-share-open.controller';
import { BaseShareModule } from './base-share.module';

/**
 * Copying a shared project into one's own space builds on both the share and the project, so it
 * sits apart from BaseShareModule: the project's purge depends on that one for its share links.
 */
@Module({
  imports: [BaseShareModule, BaseModule, PermissionModule, CanaryModule],
  controllers: [BaseShareOpenController],
})
export class BaseShareOpenModule {}
