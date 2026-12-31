import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { AUTOMATION_ROBOT_USER, APP_ROBOT_USER } from '@teable/core';
import type { Request } from 'express';
import { ClsService } from 'nestjs-cls';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { IClsStore } from '../../../types/cls';
import { UserService } from '../../user/user.service';
import { TeableJwtService } from '../jwt/teable-jwt.service';
import { pickUserMe } from '../utils';
import { JWT_TOKEN_STRATEGY_NAME } from './constant';
import type { IJwtAuthInternalInfo, IJwtAuthInfo } from './types';
import { JwtAuthInternalType, jwtAuthInternalInfoSchema, jwtUserTokenSchema } from './types';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, JWT_TOKEN_STRATEGY_NAME) {
  constructor(
    teableJwtService: TeableJwtService,
    private readonly userService: UserService,
    private readonly cls: ClsService<IClsStore>
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      // Array semantics (current secret signs, current + _OLD verify) so
      // long-lived internal JWTs — e.g. App.accessToken — survive a planned
      // BACKEND_JWT_SECRET rotation like every other verify site.
      secretOrKeyProvider: teableJwtService.passportSecretProvider(),
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: (IJwtAuthInfo | IJwtAuthInternalInfo) & { exp?: number }) {
    this.cls.set('jwtExpiresAt', payload.exp);
    if ('baseId' in payload) {
      // A base-scoped token is only ever minted by getTempInternalToken with an
      // explicit `type`. Anything else that merely carries a baseId (e.g. a
      // forged `{ baseId }` payload) must not fall through to the automation
      // robot branch, which would grant owner authority on that base.
      const parsed = jwtAuthInternalInfoSchema.safeParse(payload);
      if (!parsed.success) {
        throw new UnauthorizedException('Invalid internal token');
      }
      return this.validateInternalToken(parsed.data, req);
    }
    const parsed = jwtUserTokenSchema.safeParse(payload);
    if (!parsed.success) {
      throw new UnauthorizedException('Not a user token');
    }
    return this.validateUserToken(parsed.data);
  }

  private async validateInternalToken(payload: IJwtAuthInternalInfo, req: Request) {
    this.cls.set('tempAuthBaseId', payload.baseId);

    // Handle User type tokens - use real user identity
    if (payload.type === JwtAuthInternalType.User) {
      if (!payload.userId) {
        throw new UnauthorizedException('User ID is required for User type tokens');
      }
      const user = await this.userService.getUserById(payload.userId);
      if (!user) {
        throw new UnauthorizedException();
      }
      if (user.deactivatedTime) {
        throw new UnauthorizedException('Your account has been deactivated by the administrator');
      }
      if (user.isSystem) {
        throw new UnauthorizedException('User is system user');
      }
      this.cls.set('user.id', user.id);
      this.cls.set('user.name', user.name);
      this.cls.set('user.email', user.email);
      this.cls.set('user.isAdmin', user.isAdmin);
      this.cls.set('recordInitiator', { type: 'user', id: user.id });
      this.cls.set('baseScopedUserToken', true);
      return pickUserMe(user);
    }

    // Handle App and Automation type tokens - use robot users
    const user = payload.type === JwtAuthInternalType.App ? APP_ROBOT_USER : AUTOMATION_ROBOT_USER;
    this.cls.set('user', user);
    this.cls.set('recordInitiator', undefined);
    this.cls.set('tempAuthBaseId', payload.baseId);

    if (payload.type === JwtAuthInternalType.App) {
      await this.authenticateAppToken(payload.baseId, req);
    }
    if (payload.type === JwtAuthInternalType.Automation) {
      this.cls.set('workflowContext', payload.context);
      this.cls.set(
        'recordInitiator',
        payload.context?.workflowId
          ? { type: 'automation', id: payload.context.workflowId }
          : { type: 'system', id: 'automation' }
      );
    }

    return user;
  }

  protected async authenticateAppToken(_baseId: string, req: Request) {
    // EE overrides this with live AppToken and opaque-session validation. CE has no App metadata.
    if (req.headers?.['x-teable-app-session'] !== undefined) {
      throw new UnauthorizedException('App sessions are not available in this edition');
    }
  }

  private async validateUserToken(payload: IJwtAuthInfo) {
    const user = await this.userService.getUserById(payload.userId);
    if (!user) {
      throw new UnauthorizedException();
    }
    if (user.deactivatedTime) {
      throw new UnauthorizedException('Your account has been deactivated by the administrator');
    }

    if (user.isSystem && payload.allowSystemUser !== true) {
      throw new UnauthorizedException('User is system user');
    }

    this.cls.set('user.id', user.id);
    this.cls.set('user.name', user.name);
    this.cls.set('user.email', user.email);
    this.cls.set('user.isAdmin', user.isAdmin);
    this.cls.set('recordInitiator', user.isSystem ? undefined : { type: 'user', id: user.id });
    if (payload.source) {
      this.cls.set('authSource', payload.source);
    }
    if (payload.sandboxPrincipal) {
      this.cls.set('sandboxPrincipal', payload.sandboxPrincipal);
    }
    if (payload.chatTurn) {
      this.cls.set('chatTurn', payload.chatTurn);
    }
    return pickUserMe(user);
  }
}
