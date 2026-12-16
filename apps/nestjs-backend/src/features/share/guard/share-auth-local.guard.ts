import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import { CustomHttpException } from '../../../custom.exception';
import { ShareAuthService } from '../share-auth.service';

@Injectable()
export class ShareAuthLocalGuard implements CanActivate {
  constructor(private readonly shareAuthService: ShareAuthService) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const shareId = req.params.shareId;
    const password = req.body?.password;
    const pwHash = await this.shareAuthService.authShareView(
      shareId,
      password,
      // A public route: the session user, when there is one, is only on the raw session.
      req.session?.passport?.user?.id
    );
    if (!pwHash) {
      throw new CustomHttpException('Incorrect password.', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.share.incorrectPassword',
        },
      });
    }
    req.shareId = shareId;
    req.pwHash = pwHash;
    return true;
  }
}
