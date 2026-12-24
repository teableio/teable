import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { ClsService } from 'nestjs-cls';
import type { IClsStore } from '../../../types/cls';
import type { ISessionData } from '../../../types/session';

/**
 * Only a browser (cookie) session may act on the account itself: mint mobile sign-in codes,
 * manage signed-in devices, personal access tokens and OAuth apps, approve an OAuth grant,
 * change the password or email, or delete the account. The global AuthGuard also accepts
 * access tokens and JWTs (the base-scoped token handed to scripts, an AI sandbox's token);
 * letting those do it would turn a token limited to one base, one scope or one agent into a
 * credential with the whole account, and let a leaked token lock the owner out.
 */
@Injectable()
export class CookieSessionGuard implements CanActivate {
  constructor(private readonly cls: ClsService<IClsStore>) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { session?: Partial<ISessionData> }>();
    const viaCredential =
      Boolean(req.headers.authorization) ||
      Boolean(this.cls.get('accessTokenId')) ||
      Boolean(this.cls.get('tempAuthBaseId')) ||
      Boolean(this.cls.get('authSource'));
    const sessionUserId = req.session?.passport?.user?.id;
    if (viaCredential || !sessionUserId || sessionUserId !== this.cls.get('user.id')) {
      throw new ForbiddenException('This action is only available to a browser (cookie) session');
    }
    return true;
  }
}
