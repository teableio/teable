import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { HttpErrorCode } from '@teable/core';
import type { Profile } from 'passport-google-oauth20';
import { Strategy } from 'passport-google-oauth20';
import { AuthConfig, mockatooOAuthConfig } from '../../../configs/auth.config';
import type { authConfig } from '../../../configs/auth.config';
import { CustomHttpException } from '../../../custom.exception';
import { UserService } from '../../user/user.service';
import { OauthStoreService } from '../oauth/oauth.store';
import { pickUserMe } from '../utils';

@Injectable()
// `@nestjs/passport` 12 checks the constructor arguments against `@types/passport-google-oauth20`,
// which models `store` with stricter callbacks than passport-oauth2 accepts at runtime. Widen
// the strategy type so the options keep their runtime shape.
export class GoogleStrategy extends PassportStrategy(Strategy as Type<Strategy>, 'google') {
  constructor(
    @AuthConfig() readonly config: ConfigType<typeof authConfig>,
    private readonly userService: UserService,
    oauthStoreService: OauthStoreService
  ) {
    const { clientID, clientSecret, callbackURL } = config.google;
    super({
      clientID,
      clientSecret,
      state: true,
      store: oauthStoreService,
      scope: ['profile', 'email'],
      callbackURL,
      ...mockatooOAuthConfig('google', config.mockatoo),
    });
  }

  async validate(_accessToken: string, _refreshToken: string, profile: Profile) {
    const { id, emails, displayName, photos } = profile;
    const email = emails?.[0].value;
    if (!email) {
      throw new UnauthorizedException('No email provided from Google');
    }
    const user = await this.userService.findOrCreateUser({
      name: displayName,
      email,
      provider: 'google',
      providerId: id,
      type: 'oauth',
      avatarUrl: photos?.[0].value,
    });
    if (!user) {
      throw new UnauthorizedException('Failed to create user from Google profile');
    }
    if (user.deactivatedTime) {
      throw new CustomHttpException(
        'Your account has been deactivated by the administrator',
        HttpErrorCode.VALIDATION_ERROR,
        { localization: { i18nKey: 'httpErrors.auth.accountDeactivated' } }
      );
    }
    await this.userService.refreshLastSignTime(user.id);
    return pickUserMe(user);
  }
}
