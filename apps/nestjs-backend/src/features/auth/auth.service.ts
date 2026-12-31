/* eslint-disable sonarjs/no-duplicate-string */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { type ITokenUserInfoVo, type IUserMeVo } from '@teable/openapi';
import { omit, pick } from 'lodash';
import ms from 'ms';
import { ClsService } from 'nestjs-cls';
import type { IClsStore } from '../../types/cls';
import { TeableJwtService } from './jwt/teable-jwt.service';
import { PermissionService } from './permission.service';
import { JwtAuthInternalType, USER_TOKEN_PURPOSE } from './strategies/types';
import type { IJwtAuthInternalInfo, IJwtAuthInfo } from './strategies/types';
import { USER_PLANS_RESOLVER, type IUserPlansResolver } from './user-plans-resolver';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly cls: ClsService<IClsStore>,
    private readonly permissionService: PermissionService,
    private readonly jwtService: TeableJwtService,
    @Optional()
    @Inject(USER_PLANS_RESOLVER)
    private readonly userPlansResolver?: IUserPlansResolver
  ) {}

  async getUserInfo(user: IUserMeVo): Promise<ITokenUserInfoVo> {
    const res = pick(user, ['id', 'email', 'avatar', 'name']);
    const accessTokenId = this.cls.get('accessTokenId');
    if (!accessTokenId) {
      return res;
    }
    const { scopes } = await this.permissionService.getAccessToken(accessTokenId);
    const resolver = this.userPlansResolver;
    const [spaces, selfHostedLicenses] = await Promise.all([
      scopes.includes('user|spaces_read') && resolver
        ? this.readPlans('spaces', () => resolver.getSpaces(user.id))
        : undefined,
      scopes.includes('user|self_hosted_licenses_read') && resolver
        ? this.readPlans('self-hosted licenses', () => resolver.getSelfHostedLicenses(user.id))
        : undefined,
    ]);
    return {
      ...(scopes.includes('user|email_read') ? res : omit(res, 'email')),
      ...(spaces ? { spaces } : {}),
      ...(selfHostedLicenses ? { selfHostedLicenses } : {}),
    };
  }

  // Plans ride along with the user an app signs in; a billing read that fails leaves them out
  // rather than failing the sign-in.
  private async readPlans<T>(what: string, read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch (error) {
      this.logger.error(`Could not read the user's ${what} for the userinfo`, error);
      return undefined;
    }
  }

  async validateJwtToken(token: string) {
    try {
      return await this.jwtService.verifyAsync<IJwtAuthInfo>(token);
    } catch {
      throw new UnauthorizedException();
    }
  }

  async getTempToken(
    options: {
      expiresIn?: string;
      /** Defaults to the current user. */
      userId?: string;
      allowSystemUser?: boolean;
      source?: IJwtAuthInfo['source'];
      sandboxPrincipal?: IJwtAuthInfo['sandboxPrincipal'];
      /** Named only by the code starting the turn: a token minted from another never inherits it. */
      chatTurn?: IJwtAuthInfo['chatTurn'];
      /** Epoch seconds the token must not outlive, however long `expiresIn` is. */
      notAfter?: number;
    } = {}
  ) {
    const { expiresIn = '10m', userId, allowSystemUser, source, notAfter } = options;
    // a token minted inside a sandbox keeps its source and principal on a fresh temp token
    const effectiveSource = source ?? this.cls.get('authSource');
    const sandboxPrincipal = options.sandboxPrincipal ?? this.cls.get('sandboxPrincipal');
    const payload: IJwtAuthInfo & { purpose: typeof USER_TOKEN_PURPOSE } = {
      purpose: USER_TOKEN_PURPOSE,
      userId: userId ?? this.cls.get('user.id'),
      ...(allowSystemUser ? { allowSystemUser: true } : {}),
      ...(effectiveSource ? { source: effectiveSource } : {}),
      ...(sandboxPrincipal ? { sandboxPrincipal } : {}),
      ...(options.chatTurn ? { chatTurn: options.chatTurn } : {}),
    };
    const expiresAt = Date.now() + ms(expiresIn);
    if (notAfter !== undefined) {
      // One absolute `exp`, whichever limit comes first: a lifetime counts from the moment of
      // signing, which is later than this and could carry the token past `notAfter`.
      const exp = Math.min(notAfter, Math.floor(expiresAt / 1000));
      return {
        accessToken: await this.jwtService.signAsync({ ...payload, exp }),
        expiresTime: new Date(exp * 1000).toISOString(),
      };
    }
    return {
      accessToken: await this.jwtService.signAsync(payload, { expiresIn }),
      expiresTime: new Date(expiresAt).toISOString(),
    };
  }

  async getTempInternalToken(
    baseId: string,
    type: JwtAuthInternalType,
    expiresIn: string = '10m',
    context?: IJwtAuthInternalInfo['context']
  ) {
    // For User type tokens, userId is required
    const userId = this.cls.get('user.id');
    if (type === JwtAuthInternalType.User && !userId) {
      throw new UnauthorizedException('User identity is required for User type tokens');
    }

    const payload = {
      type,
      baseId,
      // Include userId for User type tokens to maintain user identity
      ...(type === JwtAuthInternalType.User ? { userId } : {}),
      ...(context ? { context } : {}),
    } as IJwtAuthInternalInfo;
    return {
      accessToken: await this.jwtService.signAsync(payload, {
        expiresIn,
        // An App token is stored on its app and accepted only while it matches
        // (EE): the random jti keeps apps minted in the same second apart.
        ...(type === JwtAuthInternalType.App ? { jwtid: randomUUID() } : {}),
      }),
      expiresTime: new Date(Date.now() + ms(expiresIn)).toISOString(),
    };
  }
}
