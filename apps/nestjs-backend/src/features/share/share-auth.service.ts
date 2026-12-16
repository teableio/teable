import { Inject, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { HttpErrorCode, isAnonymous } from '@teable/core';
import type { IViewVo, IShareViewMeta, ILinkFieldOptions } from '@teable/core';
import cookie from 'cookie';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { isNotHiddenField } from '../../utils/is-not-hidden-field';
import {
  sharePasswordCookieHash,
  sharePasswordHashMatches,
  verifySharePassword,
} from '../../utils/share-password-hash';
import { AuditScope } from '../audit/audit-scope';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { PermissionService } from '../auth/permission.service';
import { defaultShareMetaMap } from '../view/constant';
import { DepartmentLinkFieldAccess, linkFieldReadActions } from './department-link-field-access';
import type { LinkPickerTargetAccess } from './department-link-field-access';
import { SharePasswordAttemptsService } from './share-password-attempts.service';
import { SharedViewAccessV2Service } from './shared-view-access-v2.service';

type LinkTargetGrant = { baseShareId: string } | { accessTokenId: string } | undefined;
type LinkFieldAuthorization = { grant: LinkTargetGrant; departmentAccess: boolean };
type AllowedTargetAccess = Extract<LinkPickerTargetAccess, { allowed: true }>;
type AttachedTargetAccess = Omit<AllowedTargetAccess, 'allowed'>;

export interface IShareViewInfo {
  shareId: string;
  tableId: string;
  view?: IViewVo;
  linkOptions?: Pick<ILinkFieldOptions, 'filterByViewId' | 'visibleFieldIds' | 'filter'>;
  /**
   * For a link-field share, the link field that links into `tableId`: the shared field,
   * or the link a shared lookup field looks up.
   */
  linkFieldId?: string;
  shareMeta?: IShareViewMeta;
  /** Target matrix policy for a department-only collaborator's link picker. */
  targetAccess?: AttachedTargetAccess;
}

/** What the caller of a link view presents: the page it reads from, and its cookies. */
export interface ILinkViewCaller {
  templateHeader?: string;
  shareViewHeader?: string;
  baseShareHeader?: string;
  cookieHeader?: string;
}

export interface IJwtShareInfo {
  shareId: string;
  // Keyed hash of shareId + password (utils/share-password-hash.ts), never the password.
  pwHash: string;
}

@Injectable()
export class ShareAuthService {
  constructor(
    private readonly permissionService: PermissionService,
    private readonly jwtService: TeableJwtService,
    private readonly cls: ClsService<IClsStore>,
    private readonly sharedViewAccessV2Service: SharedViewAccessV2Service,
    private readonly audit: AuditScope,
    private readonly passwordAttempts: SharePasswordAttemptsService,
    @Optional()
    @Inject(DepartmentLinkFieldAccess)
    private readonly departmentLinkFieldAccess?: DepartmentLinkFieldAccess
  ) {}

  async validateJwtToken(token: string) {
    try {
      return await this.jwtService.verifyAsync<IJwtShareInfo>(token);
    } catch {
      throw new UnauthorizedException();
    }
  }

  private async getSharePassword(
    shareId: string
  ): Promise<{ password: string; shareInfo: IShareViewInfo } | null> {
    const shareInfo = await this.findShareViewInfo(shareId);
    if (!shareInfo) {
      return null;
    }
    const password = shareInfo.shareMeta?.password;
    if (!password) {
      throw new CustomHttpException(
        'Password restriction is not enabled',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.shareAuth.passwordRestrictionNotEnabled',
          },
        }
      );
    }
    return { password, shareInfo };
  }

  /**
   * The password form of a shared view. Every attempt on a live share is audited, the wrong ones
   * as `share.view.auth-failed` so a guessing run stays visible; `actorId` is the visitor's own
   * session user when they are signed in, else the row goes to 'anonymous'. Past the limit on
   * guesses it throws without comparing, and without a row.
   *
   * Returns the hash the visitor's token is to carry (`issueToken`), or null.
   */
  async authShareView(shareId: string, pass: string, actorId?: string): Promise<string | null> {
    const share = await this.getSharePassword(shareId);
    if (!share) {
      return null;
    }
    const userId = actorId ?? this.cls.get('user.id') ?? 'anonymous';
    const params = {
      shareId,
      tableId: share.shareInfo.tableId,
      viewId: share.shareInfo.view?.id,
    };
    const matches = () => verifySharePassword(share.password, pass);
    if (!(await this.passwordAttempts.attempt('view', shareId, matches))) {
      await this.audit.emitAtomic({
        action: 'share.view.auth-failed',
        resourceId: shareId,
        userId,
        params,
      });
      return null;
    }
    await this.audit.emitAtomic({
      action: 'share.view.auth',
      resourceId: shareId,
      userId,
      params,
    });
    return sharePasswordCookieHash(this.jwtService, shareId, share.password);
  }

  /** Cookie counterpart of authShareView: compares the hash the cookie carries. */
  async authShareViewByHash(shareId: string, pwHash: string) {
    const share = await this.getSharePassword(shareId);
    return share !== null &&
      sharePasswordHashMatches(this.jwtService, shareId, share.password, pwHash)
      ? shareId
      : null;
  }

  async issueToken(shareId: string, pwHash: string) {
    const payload: IJwtShareInfo = { shareId, pwHash };
    return await this.jwtService.signAsync(payload);
  }

  async getShareViewInfo(shareId: string): Promise<IShareViewInfo> {
    const shareInfo = await this.findShareViewInfo(shareId);
    if (!shareInfo) {
      throw new CustomHttpException('Share view not found', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.shareAuth.shareViewNotFound',
        },
      });
    }
    return shareInfo;
  }

  async getLinkViewInfo(
    linkFieldId: string,
    caller: ILinkViewCaller = {}
  ): Promise<IShareViewInfo> {
    const target = await this.sharedViewAccessV2Service.findLinkShareTarget(linkFieldId);
    const { grant, departmentAccess } = await this.authorizeLinkFieldAccess(
      target.hostTableId,
      linkFieldId,
      caller
    );
    await this.assertTargetWithinGrant(grant, target.tableId);
    const targetAccess = departmentAccess
      ? await this.resolveTargetAccess(target.tableId)
      : undefined;
    return {
      shareId: linkFieldId,
      tableId: target.tableId,
      linkOptions: target.linkOptions,
      linkFieldId: target.linkFieldId,
      shareMeta: {
        allowCopy: true,
        includeRecords: true,
      },
      ...(targetAccess ? { targetAccess } : {}),
    };
  }

  private async authorizeLinkFieldAccess(
    tableId: string,
    fieldId: string,
    { templateHeader, shareViewHeader, baseShareHeader, cookieHeader }: ILinkViewCaller
  ): Promise<LinkFieldAuthorization> {
    if (templateHeader) {
      const templateId = this.permissionService.getTemplateIdByHeader(templateHeader);
      if (!templateId) {
        throw new CustomHttpException(
          `Template header is invalid`,
          HttpErrorCode.RESTRICTED_RESOURCE,
          {
            localization: {
              i18nKey: 'httpErrors.permission.templateHeaderInvalid',
            },
          }
        );
      }
    }
    // Authorize the lookup. Four legitimate callers:
    //   1. Template preview pages → templateHeader / cls.template carry the proof
    //   2. Project share pages → X-Tea-Base-Share names a share that covers this
    //      field's parent table
    //   3. Share-view pages → X-Tea-Share-View points at this field's parent
    //      table and the link field is visible in that shared view
    //   4. The caller is a base collaborator with table read access
    const hasTemplateContext = Boolean(templateHeader || this.cls.get('template'));
    if (hasTemplateContext) {
      await this.permissionService.validTemplatePermissions(tableId, [
        'table|read',
        'record|read',
        'field|read',
      ]);
      return { grant: undefined, departmentAccess: false };
    }
    const baseShareId = await this.validLinkFieldBaseShareContext(
      tableId,
      baseShareHeader,
      cookieHeader
    );
    if (baseShareId) {
      return { grant: { baseShareId }, departmentAccess: false };
    }
    const hasShareViewContext = await this.validLinkFieldShareViewContext(
      tableId,
      fieldId,
      shareViewHeader,
      cookieHeader
    );
    if (!hasShareViewContext) {
      const departmentAccess = await this.authorizeCollaborator(tableId, fieldId);
      const accessTokenId = this.cls.get('accessTokenId');
      return {
        grant: accessTokenId ? { accessTokenId } : undefined,
        departmentAccess,
      };
    }
    return { grant: undefined, departmentAccess: false };
  }

  /**
   * A link picker opened through a department grant must not turn the
   * target table into an unrestricted share. The guard deliberately marks these
   * reads as share-view context, so the EE matrix is applied here, from the
   * caller's own roles, and the resulting policy travels with the share info.
   */
  private async resolveTargetAccess(tableId: string): Promise<AttachedTargetAccess | undefined> {
    const access = await this.departmentLinkFieldAccess?.resolveTargetAccess(tableId);
    if (!access) return undefined;
    if (!access.allowed) {
      throw new CustomHttpException(
        'No permission to read linked records',
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: 'httpErrors.permission.deniedByEnabledAuthorityMatrix' } }
      );
    }
    return { rowFilter: access.rowFilter, hiddenFieldIds: access.hiddenFieldIds };
  }

  /**
   * Returns true when the caller was admitted through a department grant, which
   * is the path that applies the target table's matrix in this PR. Direct and
   * space collaborators keep the T6548 picker contract.
   */
  private async authorizeCollaborator(tableId: string, fieldId: string): Promise<boolean> {
    try {
      await this.permissionService.validPermissions(
        tableId,
        linkFieldReadActions,
        this.cls.get('accessTokenId')
      );
      return false;
    } catch (error) {
      const userId = this.cls.get('user.id');
      if (
        error instanceof CustomHttpException &&
        error.code === HttpErrorCode.RESTRICTED_RESOURCE &&
        this.departmentLinkFieldAccess &&
        userId &&
        !isAnonymous(userId) &&
        (await this.departmentLinkFieldAccess.canRead(tableId, fieldId, userId))
      ) {
        return true;
      }
      throw error;
    }
  }

  /**
   * A project share page shows the field's table, so its visitor reads the field's link view
   * as well, when the share covers that table. The share is the ceiling here as on any route,
   * so a share that does not cover the table refuses, whoever asks.
   */
  private async validLinkFieldBaseShareContext(
    tableId: string,
    baseShareHeader?: string,
    cookieHeader?: string
  ): Promise<string | undefined> {
    const shareId =
      baseShareHeader && this.permissionService.getBaseShareIdByHeader(baseShareHeader);
    if (!shareId) {
      return undefined;
    }
    if (!(await this.permissionService.baseSharePasswordPresented(shareId, cookieHeader))) {
      throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
    }
    if (!(await this.permissionService.isTableSharedByBaseShare(shareId, tableId))) {
      throw new CustomHttpException(
        `Table ${tableId} is not accessible via share ${shareId}`,
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
      );
    }
    return shareId;
  }

  private async assertTargetWithinGrant(grant: LinkTargetGrant, tableId: string) {
    if (!grant) return;
    if ('baseShareId' in grant) {
      await this.permissionService.validBaseSharePermissions(
        grant.baseShareId,
        tableId,
        linkFieldReadActions
      );
      return;
    }
    const actions = await this.permissionService.getPermissionsByAccessToken(
      tableId,
      grant.accessTokenId
    );
    if (!linkFieldReadActions.every((action) => actions.includes(action))) {
      throw new CustomHttpException(
        'No permission to read linked records',
        HttpErrorCode.RESTRICTED_RESOURCE
      );
    }
  }

  private async validLinkFieldShareViewContext(
    tableId: string,
    fieldId: string,
    shareViewHeader?: string,
    cookieHeader?: string
  ) {
    if (!shareViewHeader) {
      return false;
    }

    const shareId = this.permissionService.getShareViewIdByHeader(shareViewHeader);
    if (!shareId) {
      return false;
    }

    const shareInfo = await this.findShareViewInfo(shareId);
    if (!shareInfo || shareInfo.tableId !== tableId || !shareInfo.view) {
      return false;
    }

    const view = shareInfo.view;
    // Where a share carries records by default (every view type but form and plugin),
    // turning them off leaves a share with no record data at all. It then vouches for
    // no link picker either, so the caller needs their own read access.
    if (defaultShareMetaMap[view.type]?.includeRecords && !view.shareMeta?.includeRecords) {
      return false;
    }
    if (view.shareMeta?.password) {
      const token = cookie.parse(cookieHeader ?? '')[shareId];
      const valid = token
        ? await this.permissionService.validateShareViewPasswordToken(shareId, token)
        : false;
      if (!valid) {
        throw new CustomHttpException('Unauthorized', HttpErrorCode.UNAUTHORIZED_SHARE);
      }
    }

    if (!view.shareMeta?.includeHiddenField && !isNotHiddenField(fieldId, view)) {
      throw new CustomHttpException(
        'field is hidden, not allowed',
        HttpErrorCode.RESTRICTED_RESOURCE,
        {
          localization: {
            i18nKey: 'httpErrors.share.fieldHiddenNotAllowed',
          },
        }
      );
    }

    return true;
  }

  async findShareViewInfo(shareId: string): Promise<IShareViewInfo | undefined> {
    return (await this.sharedViewAccessV2Service.findByShareId(shareId)) ?? undefined;
  }
}
