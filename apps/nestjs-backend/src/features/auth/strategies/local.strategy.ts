/* eslint-disable sonarjs/no-duplicate-string */
import { HttpException, Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { HttpErrorCode } from '@teable/core';
import type { Request } from 'express';
import { Strategy } from 'passport-local';
import { CacheService } from '../../../cache/cache.service';
import { AuthConfig, IAuthConfig } from '../../../configs/auth.config';
import { CustomHttpException } from '../../../custom.exception';
import type { ISigninFailedReason } from '../../user/user.service';
import { UserService } from '../../user/user.service';
import { LocalAuthService, TurnstileRejectedException } from '../local-auth/local-auth.service';
import { signinLockoutKeys } from '../signin-lockout';
import { pickUserMe } from '../utils';

/**
 * Whether the sign-in was rejected because of the caller — wrong credentials, an account that
 * cannot sign in with a password, a failed captcha — rather than because the server could not
 * check it (database or cache outage, a bug). The credential checks reject callers with 4xx
 * exceptions; only those may count toward the lockout. Counting a server failure would turn a
 * short outage into a locked account for everyone who retried their correct password.
 */
const isRejectedByCredentials = (error: unknown): error is HttpException =>
  error instanceof HttpException && error.getStatus() < 500;

/** Whether the credential check rejected the attempt at the Turnstile captcha step. */
const isCaptchaRejection = (error: unknown) => error instanceof TurnstileRejectedException;

@Injectable()
export class LocalStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly userService: UserService,
    private readonly authService: LocalAuthService,
    private readonly cacheService: CacheService,
    @AuthConfig() private readonly authConfig: IAuthConfig
  ) {
    super({
      usernameField: 'email',
      passwordField: 'password',
      passReqToCallback: true,
    });
  }

  async validate(req: Request, email: string, password: string) {
    // Set where this method knows why the attempt failed; otherwise the audit row takes the
    // reason from the account's state (not registered, no password, system user).
    let reason: ISigninFailedReason | undefined;
    try {
      const turnstileToken = req.body?.turnstileToken;
      const remoteIp =
        req.ip || req.connection.remoteAddress || (req.headers['x-forwarded-for'] as string);
      const user = await this.authService
        .validateUserByEmailWithTurnstile(email, password, turnstileToken, remoteIp)
        .catch((error: unknown) => {
          // Turnstile rejects with its own captcha i18n keys, the account checks don't.
          if (isCaptchaRejection(error)) reason = 'captcha';
          throw error;
        });
      if (!user) {
        reason = 'wrong-password';
        throw new CustomHttpException(
          'Email or password is incorrect',
          HttpErrorCode.INVALID_CREDENTIALS,
          {
            localization: {
              i18nKey: 'httpErrors.auth.emailOrPasswordIncorrect',
            },
          }
        );
      }
      if (user.deactivatedTime) {
        reason = 'deactivated';
        throw new CustomHttpException(
          `Your account has been deactivated by the administrator`,
          HttpErrorCode.VALIDATION_ERROR,
          {
            localization: {
              i18nKey: 'httpErrors.auth.accountDeactivated',
            },
          }
        );
      }
      await this.userService.refreshLastSignTime(user.id);
      return pickUserMe(user);
    } catch (error) {
      // The server failed, not the caller: surface the real error and leave the attempt
      // counter alone, so a transient outage neither reads as a wrong password nor locks
      // the account.
      if (!isRejectedByCredentials(error)) {
        throw error;
      }
      // The password was never checked, so the attempt neither counts toward the lockout nor
      // reads as a wrong password; the user needs the captcha's own reason to retry.
      if (reason === 'captcha') {
        await this.userService.recordSigninFailure({ email, method: 'password', reason });
        throw error;
      }
      const { lockoutEnabled, maxLoginAttempts, accountLockoutMinutes } = this.authConfig.signin;
      if (!lockoutEnabled) {
        await this.userService.recordSigninFailure({ email, method: 'password', reason });
        throw new CustomHttpException(
          `Email or password is incorrect`,
          HttpErrorCode.INVALID_CREDENTIALS,
          {
            localization: {
              i18nKey: 'httpErrors.auth.emailOrPasswordIncorrect',
            },
          }
        );
      }
      const { lockout: lockoutKey, attempts: attemptsKey } = signinLockoutKeys(email);
      // Cache TTLs are in seconds
      const lockoutSeconds = accountLockoutMinutes * 60;
      const lockError = new CustomHttpException(
        `Your account has been locked out, please try again after ${accountLockoutMinutes} minutes`,
        HttpErrorCode.TOO_MANY_REQUESTS,
        {
          minutes: accountLockoutMinutes,
          localization: {
            i18nKey: 'httpErrors.auth.accountLockedOut',
          },
        }
      );
      const isLocked = await this.cacheService.get(lockoutKey);
      if (isLocked) {
        await this.userService.recordSigninFailure({ email, method: 'password', reason: 'locked' });
        throw lockError;
      }
      // Atomic increment prevents races; failures are counted over the same
      // window the lockout lasts, so slow guessing cannot slip under the limit
      const attempts = await this.cacheService.incr(attemptsKey, lockoutSeconds);
      if (attempts >= maxLoginAttempts) {
        await this.cacheService.set(lockoutKey, true, lockoutSeconds);
        await this.cacheService.expire(attemptsKey, 1);
        await this.userService.recordSigninFailure({
          email,
          method: 'password',
          reason,
          attempts,
          lockoutMinutes: accountLockoutMinutes,
        });
        throw lockError;
      }
      await this.userService.recordSigninFailure({ email, method: 'password', reason, attempts });
      throw new CustomHttpException(
        'Email or password is incorrect',
        HttpErrorCode.INVALID_CREDENTIALS,
        {
          attempts,
          localization: {
            i18nKey: 'httpErrors.auth.emailOrPasswordIncorrect',
          },
        }
      );
    }
  }
}
