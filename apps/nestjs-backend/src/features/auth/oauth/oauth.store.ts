import { timingSafeEqual } from 'crypto';
import { Injectable } from '@nestjs/common';
import { getRandomString } from '@teable/core';
import cookie from 'cookie';
import type { CookieOptions, Request } from 'express';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../../cache/cache.service';
import type { IOauth2State } from '../../../cache/types';
import { BaseConfig, IBaseConfig } from '../../../configs/base.config';
import type { IClsStore } from '../../../types/cls';
import { second } from '../../../utils/second';

const STATE_TTL = second('12h');

/**
 * Binds an OAuth `state` to the browser that started the flow. Without it, a state is
 * just a key in Redis: whoever presents the callback URL is signed in as the account
 * that completed the provider flow, so an attacker can hand a victim the callback of
 * their own login (login CSRF). The cookie never leaves `/api/auth`.
 *
 * One cookie per browser, as passport's own session store keeps one state per provider:
 * when two sign-ins are started side by side, only the later one completes.
 */
export const OAUTH_STATE_COOKIE_NAME = 'oauth_state';
const OAUTH_STATE_COOKIE_PATH = '/api/auth';

const isHttpsOrigin = (origin: string | undefined) => {
  try {
    return new URL(origin ?? '').protocol === 'https:';
  } catch {
    return false;
  }
};

@Injectable()
export class OauthStoreService {
  key: string = 'oauth2:';

  constructor(
    private readonly cacheService: CacheService,
    private readonly cls: ClsService<IClsStore>,
    @BaseConfig() private readonly baseConfig: IBaseConfig
  ) {}

  /**
   * Sign in with Apple answers with a cross-site form POST, which carries only
   * `SameSite=None` cookies, and those must be `Secure`. Apple only accepts https return
   * URLs, so an https public origin gets `None; Secure`; a plain-http deployment keeps
   * `Lax`, which the redirect callbacks (Google, GitHub, OIDC, SSO) carry as well.
   */
  private stateCookieOptions(): CookieOptions {
    const https = isHttpsOrigin(this.baseConfig.publicOrigin);
    return {
      httpOnly: true,
      path: OAUTH_STATE_COOKIE_PATH,
      sameSite: https ? 'none' : 'lax',
      secure: https,
    };
  }

  // `state` comes from the query string or form body, which the extended parser can
  // turn into an array or object, so its type is checked before it is compared.
  private stateCookieMatches(req: Request, stateId: unknown) {
    const header = req.headers?.cookie;
    const cookieState = header ? cookie.parse(header)[OAUTH_STATE_COOKIE_NAME] : undefined;
    if (typeof stateId !== 'string' || !stateId || !cookieState) {
      return false;
    }
    const expected = Buffer.from(cookieState);
    const actual = Buffer.from(stateId);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async store(req: Request, callback: (err: unknown, stateId: string) => void, ...args: unknown[]) {
    if (args.length === 3 && typeof args[2] === 'function') {
      callback = args[2] as (err: unknown, stateId: string) => void;
    }
    const random = getRandomString(16);
    await this.cacheService.set(
      `oauth2:${random}`,
      {
        redirectUri: req.query.redirect_uri as string,
      },
      STATE_TTL
    );
    req.res?.cookie(OAUTH_STATE_COOKIE_NAME, random, {
      ...this.stateCookieOptions(),
      maxAge: STATE_TTL * 1000,
    });
    callback(null, random);
  }

  async verify(
    req: Request,
    stateId: string,
    callback: (err: unknown, ok: boolean, state: IOauth2State | string) => void
  ) {
    // Checked before the state is looked up, so a callback opened in another browser
    // neither signs it in nor uses up the flow it belongs to.
    if (!this.stateCookieMatches(req, stateId)) {
      callback(null, false, 'Invalid authorization request state');
      return;
    }
    // The cookie is this browser's and names this state: it is spent either way, whether
    // the state signs in now or has already expired.
    req.res?.clearCookie(OAUTH_STATE_COOKIE_NAME, this.stateCookieOptions());
    const state = await this.cacheService.get(`oauth2:${stateId}`);
    if (state) {
      await this.cacheService.del(`oauth2:${stateId}`);
      // The login destination is the only signup-time trace of a link-invite
      // flow on OAuth paths; best-effort, never fails a login.
      try {
        if (state.redirectUri) {
          this.cls.set('oauthRedirectUri', state.redirectUri);
        }
      } catch {
        // outside a CLS context (non-HTTP caller) — nothing to stash.
      }
      callback(null, true, state);
    } else {
      callback(null, false, 'Invalid authorization request state');
    }
  }
}
