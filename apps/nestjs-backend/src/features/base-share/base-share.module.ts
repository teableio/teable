import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PermissionModule } from '../auth/permission.module';
import { CanaryModule } from '../canary';
import { SharePasswordAttemptsService } from '../share/share-password-attempts.service';
import { ShortLinkModule } from '../short-link/short-link.module';
import { BaseShareAuthService } from './base-share-auth.service';
import { BaseShareController } from './base-share.controller';
import { BaseShareService } from './base-share.service';
import { BaseShareAuthLocalGuard } from './guard/base-share-auth-local.guard';
import { BaseShareAuthGuard } from './guard/base-share-auth.guard';
import { BaseShareJwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [AuthModule, PermissionModule, CanaryModule, ShortLinkModule],
  controllers: [BaseShareController],
  providers: [
    BaseShareService,
    BaseShareAuthService,
    SharePasswordAttemptsService,
    BaseShareJwtStrategy,
    BaseShareAuthGuard,
    BaseShareAuthLocalGuard,
  ],
  exports: [BaseShareService, BaseShareAuthService],
})
export class BaseShareModule {}
