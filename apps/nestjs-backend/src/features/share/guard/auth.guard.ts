import type { ExecutionContext } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard as PassportAuthGuard } from '@nestjs/passport';
import {
  ANONYMOUS_USER_ID,
  HttpErrorCode,
  IdPrefix,
  ViewType,
  ShareViewEditPermissions,
  ShareViewReadOnlyPermissions,
  isAnonymous,
} from '@teable/core';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { AuthGuard } from '../../auth/guard/auth.guard';
import { getBaseShareHeader, getShareViewHeader, getTemplateHeader } from '../../auth/utils';
import { ShareAuthService } from '../share-auth.service';
import { SHARE_JWT_STRATEGY } from './constant';
import { IS_SHARE_LINK_VIEW } from './link-view.decorator';
import { IS_SHARE_SUBMIT_KEY } from './submit.decorator';

@Injectable()
export class ShareAuthGuard extends PassportAuthGuard([SHARE_JWT_STRATEGY]) {
  constructor(
    private readonly shareAuthService: ShareAuthService,
    private readonly cls: ClsService<IClsStore>,
    private readonly authGuard: AuthGuard,
    private readonly reflector: Reflector
  ) {
    super();
  }

  async validate(context: ExecutionContext, shareId: string) {
    const req = context.switchToHttp().getRequest();
    // share link view route
    const isShareLinkView = this.reflector.getAllAndOverride<boolean>(IS_SHARE_LINK_VIEW, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isShareLinkView && shareId.startsWith(IdPrefix.Field)) {
      const activate = (await this.authGuard.validate(context)) as boolean;
      const shareInfo = await this.shareAuthService.getLinkViewInfo(shareId, {
        templateHeader: getTemplateHeader(req),
        shareViewHeader: getShareViewHeader(req),
        baseShareHeader: getBaseShareHeader(req),
        cookieHeader: req.headers.cookie,
      });
      req.shareInfo = shareInfo;
      // Mark link-field share reads as share-view context so downstream gates
      // (EE authority matrix, table-permission projection) do not re-apply the
      // operator's direct foreign-table matrix. Source-table auth already ran
      // above; candidate/selected scope stays limited by link field config.
      this.cls.set('shareViewId', shareInfo.shareId);
      return activate;
    }

    const shareInfo = await this.shareAuthService.getShareViewInfo(shareId);

    req.shareInfo = shareInfo;
    // Mark the request as share-view context for downstream permission gates
    // (table-permission service, EE authority matrix, etc.). The actual
    // permission set is derived from shareMeta below, not from the viewer's
    // base/space role.
    this.cls.set('shareViewId', shareInfo.shareId);

    // submit route
    const isShareSubmit = this.reflector.getAllAndOverride<boolean>(IS_SHARE_SUBMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const isFormView = shareInfo.view?.type === ViewType.Form;
    const formRequiresLogin = isFormView && Boolean(shareInfo.shareMeta?.submit?.requireLogin);
    const mustSignIn = isShareSubmit && formRequiresLogin;
    if (mustSignIn) {
      // On top of the checks below, not instead of them. It stays outside the try so that a
      // visitor without a session is told to sign in rather than to enter the password.
      await this.authGuard.validate(context);
    }

    try {
      // A login-required form needs the visitor's identity on every route, not
      // only submit: downstream checks such as attachment signing must tell a
      // signed-in visitor from an anonymous one. Best-effort, like allowEdit —
      // no valid session just falls through to the anonymous user below, and the
      // permission set still comes from shareMeta, not from the session.
      if (!mustSignIn && (shareInfo.shareMeta?.allowEdit || formRequiresLogin)) {
        await this.authGuard.validate(context).catch(() => undefined);
      }
      const currentUserId = this.cls.get('user.id');
      const canEdit = Boolean(
        shareInfo.shareMeta?.allowEdit && currentUserId && !isAnonymous(currentUserId)
      );

      if (!currentUserId || isAnonymous(currentUserId)) {
        this.cls.set('user', {
          id: ANONYMOUS_USER_ID,
          name: ANONYMOUS_USER_ID,
          email: '',
        });
        this.cls.set('recordInitiator', undefined);
      }
      this.cls.set(
        'permissions',
        canEdit ? ShareViewEditPermissions : ShareViewReadOnlyPermissions
      );

      if (shareInfo.view?.shareMeta?.password) {
        return (await super.canActivate(context)) as boolean;
      }
      return true;
    } catch {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
  }

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const shareId = req.params.shareId;
    return this.validate(context, shareId);
  }
}
