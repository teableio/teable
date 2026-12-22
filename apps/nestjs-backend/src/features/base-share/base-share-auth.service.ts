import { Injectable, UnauthorizedException } from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import {
  sharePasswordCookieHash,
  sharePasswordHashMatches,
  verifySharePassword,
} from '../../utils/share-password-hash';
import { AuditScope } from '../audit/audit-scope';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { SharePasswordAttemptsService } from '../share/share-password-attempts.service';

export interface IBaseShareInfo {
  shareId: string;
  baseId: string;
  nodeId: string | null;
  allowSave: boolean | null;
  allowCopy: boolean | null;
  allowEdit: boolean | null;
}

export interface IJwtBaseShareInfo {
  shareId: string;
  // Keyed hash of shareId + password (utils/share-password-hash.ts), never the password.
  pwHash: string;
}

@Injectable()
export class BaseShareAuthService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly jwtService: TeableJwtService,
    private readonly cls: ClsService<IClsStore>,
    private readonly audit: AuditScope,
    private readonly passwordAttempts: SharePasswordAttemptsService
  ) {}

  async validateJwtToken(token: string) {
    try {
      return await this.jwtService.verifyAsync<IJwtBaseShareInfo>(token);
    } catch {
      throw new UnauthorizedException();
    }
  }

  private async getSharePassword(
    shareId: string
  ): Promise<{ password: string; baseId: string } | null> {
    const share = await this.prismaService.baseShare.findUnique({
      where: { shareId },
      select: { shareId: true, password: true, enabled: true, baseId: true },
    });

    if (!share?.enabled) {
      return null;
    }

    const password = share.password;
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
    return { password, baseId: share.baseId };
  }

  /**
   * The password form of a shared project. Every attempt on a live share is audited, the wrong
   * ones as `share.base.auth-failed` so a guessing run stays visible; `actorId` is the visitor's
   * own session user when they are signed in, else the row goes to 'anonymous'. Past the limit on
   * guesses it throws without comparing, and without a row.
   *
   * Returns the hash the visitor's token is to carry (`issueToken`), or null.
   */
  async authBaseShare(shareId: string, pass: string, actorId?: string): Promise<string | null> {
    const share = await this.getSharePassword(shareId);
    if (!share) {
      return null;
    }
    const userId = actorId ?? this.cls.get('user.id') ?? 'anonymous';
    const params = { shareId, baseId: share.baseId };
    const matches = () => verifySharePassword(share.password, pass);
    if (!(await this.passwordAttempts.attempt('base', shareId, matches))) {
      await this.audit.emitAtomic({
        action: 'share.base.auth-failed',
        resourceId: shareId,
        userId,
        params,
      });
      return null;
    }
    await this.audit.emitAtomic({
      action: 'share.base.auth',
      resourceId: shareId,
      userId,
      params,
    });
    return sharePasswordCookieHash(this.jwtService, shareId, share.password);
  }

  /** Cookie counterpart of authBaseShare: compares the hash the cookie carries. */
  async authBaseShareByHash(shareId: string, pwHash: string): Promise<string | null> {
    const share = await this.getSharePassword(shareId);
    return share !== null &&
      sharePasswordHashMatches(this.jwtService, shareId, share.password, pwHash)
      ? shareId
      : null;
  }

  async issueToken(shareId: string, pwHash: string) {
    const payload: IJwtBaseShareInfo = { shareId, pwHash };
    // Same lifetime the BaseShareModule JwtModule registration used to apply.
    return await this.jwtService.signAsync(payload, { expiresIn: '7d' });
  }

  async getBaseShareInfo(shareId: string): Promise<IBaseShareInfo> {
    const share = await this.prismaService.baseShare.findUnique({
      where: { shareId },
    });

    // A share of a project in the trash, or in a trashed space, goes with it.
    if (!share?.enabled || !(await this.isProjectLive(share.baseId))) {
      throw new CustomHttpException('Project share not found', HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.baseShare.notFound',
        },
      });
    }

    return {
      shareId: share.shareId,
      baseId: share.baseId,
      nodeId: share.nodeId ?? null,
      allowSave: share.allowSave,
      allowCopy: share.allowCopy,
      allowEdit: share.allowEdit,
    };
  }

  private async isProjectLive(baseId: string): Promise<boolean> {
    const base = await this.prismaService.base.findFirst({
      where: { id: baseId, deletedTime: null, space: { deletedTime: null } },
      select: { id: true },
    });
    return Boolean(base);
  }

  async hasPassword(shareId: string): Promise<boolean> {
    const share = await this.prismaService.baseShare.findUnique({
      where: { shareId },
      select: { password: true, enabled: true },
    });

    if (!share?.enabled) {
      return false;
    }

    return !!share.password;
  }
}
