/* eslint-disable sonarjs/no-duplicate-string */
import { Injectable, Logger } from '@nestjs/common';
import { generateUserId, getRandomString, HttpErrorCode, RandomType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  EmailVerifyCodeType,
  IChangePasswordRo,
  MailTransporterType,
  MailType,
} from '@teable/openapi';
import type { IInviteWaitlistVo, ISignup } from '@teable/openapi';
import * as bcrypt from 'bcrypt';
import { isEmpty } from 'lodash';
import ms from 'ms';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../../cache/cache.service';
import { AuthConfig, type IAuthConfig } from '../../../configs/auth.config';
import { BaseConfig, IBaseConfig } from '../../../configs/base.config';
import { MailConfig, type IMailConfig } from '../../../configs/mail.config';
import { IThresholdConfig, ThresholdConfig } from '../../../configs/threshold.config';
import { CustomHttpException } from '../../../custom.exception';
import { EventEmitterService } from '../../../event-emitter/event-emitter.service';
import { Events } from '../../../event-emitter/events';
import { UserEmailChangeEvent } from '../../../event-emitter/events/user/user.event';
import type { IClsStore } from '../../../types/cls';
import { isValidInvitationCode } from '../../../utils/code-generate';
import { second } from '../../../utils/second';
import { AuditScope } from '../../audit/audit-scope';
import { Audit, type IAuditCtx } from '../../audit/audit.decorator';
import { MailSenderService } from '../../mail-sender/mail-sender.service';
import { SettingService } from '../../setting/setting.service';
import type { ISigninFailedReason } from '../../user/user.service';
import { UserService } from '../../user/user.service';
import { TeableJwtService } from '../jwt/teable-jwt.service';
import { SessionStoreService } from '../session/session-store.service';
import { signinLockoutKeys } from '../signin-lockout';
import { TurnstileService } from '../turnstile/turnstile.service';

type EmailCodeKind = 'signin' | 'signup' | 'change-email';

/**
 * The request stopped at the Turnstile captcha, before any credential was checked. Sign-in
 * tells it apart by type: some of these carry no localization (they only reach API callers).
 */
export class TurnstileRejectedException extends CustomHttpException {}

const TURNSTILE_UNAVAILABLE_REASONS = new Set([
  'turnstile_disabled',
  'api_error',
  'internal_error',
  'max_retries_exceeded',
]);

@Injectable()
export class LocalAuthService {
  private readonly logger = new Logger(LocalAuthService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly userService: UserService,
    private readonly cls: ClsService<IClsStore>,
    private readonly sessionStoreService: SessionStoreService,
    private readonly mailSenderService: MailSenderService,
    private readonly cacheService: CacheService,
    private readonly eventEmitterService: EventEmitterService,
    @AuthConfig() private readonly authConfig: IAuthConfig,
    @MailConfig() private readonly mailConfig: IMailConfig,
    @BaseConfig() private readonly baseConfig: IBaseConfig,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig,
    private readonly jwtService: TeableJwtService,
    private readonly settingService: SettingService,
    private readonly turnstileService: TurnstileService,
    // Host contract of @Audit (it reads this.audit / this.cls).
    private readonly audit: AuditScope
  ) {}

  private async encodePassword(password: string) {
    const salt = await bcrypt.genSalt(10);
    const hashPassword = await bcrypt.hash(password, salt);
    return { salt, hashPassword };
  }

  private async comparePassword(
    password: string,
    hashPassword: string | null,
    salt: string | null
  ) {
    const _hashPassword = await bcrypt.hash(password || '', salt || '');
    return _hashPassword === hashPassword;
  }

  /**
   * Forgets the wrong passwords tried on an account once it has a new one. They were about the old
   * one, and its owner, signed out everywhere by then, would find one typo in the new password
   * answered with a lockout.
   */
  private async clearSigninLockout(email: string) {
    const { attempts, lockout } = signinLockoutKeys(email);
    await Promise.all([this.cacheService.del(attempts), this.cacheService.del(lockout)]);
  }

  private async getUserByIdOrThrow(userId: string) {
    const user = await this.userService.getUserById(userId);
    if (!user) {
      throw new CustomHttpException(`User not found`, HttpErrorCode.NOT_FOUND, {
        localization: {
          i18nKey: 'httpErrors.user.notFound',
        },
      });
    }
    return user;
  }

  async validateUserByEmail(email: string, pass: string) {
    const user = await this.userService.getUserByEmail(email);
    if (!user || (user.accounts.length === 0 && user.password == null)) {
      throw new CustomHttpException(`${email} not registered`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.emailNotRegistered',
        },
      });
    }

    if (!user.password) {
      throw new CustomHttpException(`Password is not set`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.passwordNotSet',
        },
      });
    }

    if (user.isSystem) {
      throw new CustomHttpException(`User is system user`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.systemUser',
        },
      });
    }

    const { password, salt, ...result } = user;
    return (await this.comparePassword(pass, password, salt)) ? { ...result, password } : null;
  }

  /**
   * Validate user by email and password with Turnstile verification
   */
  async validateUserByEmailWithTurnstile(
    email: string,
    pass: string,
    turnstileToken?: string,
    remoteIp?: string
  ) {
    // Validate Turnstile token if enabled
    await this.validateTurnstileIfEnabled(turnstileToken, remoteIp);

    // Proceed with normal user validation
    return this.validateUserByEmail(email, pass);
  }

  // The signup token only binds the email the code was mailed to. The code
  // itself never enters a token: a JWT is signed, not encrypted, so whatever
  // is placed in it is readable by the client that holds it.
  private jwtSignupToken(email: string) {
    return this.jwtService.signAsync(
      { email },
      { expiresIn: this.authConfig.signupVerificationExpiresIn }
    );
  }

  private jwtVerifySignupToken(token: string) {
    return this.jwtService.verifyAsync<{ email: string }>(token).catch(() => {
      throw new CustomHttpException('Verification code is invalid', HttpErrorCode.INVALID_CAPTCHA, {
        localization: { i18nKey: 'httpErrors.auth.verificationCodeInvalid' },
      });
    });
  }

  private invalidCodeError() {
    return new CustomHttpException('Verification code is invalid', HttpErrorCode.INVALID_CAPTCHA, {
      localization: {
        i18nKey: 'httpErrors.auth.verificationCodeInvalid',
      },
    });
  }

  private emailCodeKeys(kind: EmailCodeKind, id: string) {
    return {
      codeKey: `auth:${kind}-code:${id}` as const,
      attemptsKey: `auth:${kind}-code-attempts:${id}` as const,
    };
  }

  /**
   * Mint a one-time code and keep it server-side under `id`, bound to the
   * address it is mailed to. A fresh code replaces the previous one and resets
   * its guess budget.
   */
  private async issueEmailCode(kind: EmailCodeKind, id: string, email: string, expiresIn: string) {
    const { codeKey, attemptsKey } = this.emailCodeKeys(kind, id);
    const code = getRandomString(6, RandomType.Number);
    await this.cacheService.set(codeKey, { code, email }, second(expiresIn));
    await this.cacheService.del(attemptsKey);
    return code;
  }

  /**
   * Consume a one-time code. Every wrong guess counts against a small budget;
   * exhausting it discards the code so a 6-digit code cannot be brute-forced
   * within its lifetime. Consumption is atomic so concurrent requests carrying
   * the same code cannot both succeed.
   */
  private async consumeEmailCode(
    kind: EmailCodeKind,
    id: string,
    email: string,
    code: string,
    expiresIn: string
  ) {
    const { codeKey, attemptsKey } = this.emailCodeKeys(kind, id);
    const cached = await this.cacheService.get(codeKey);
    if (!cached || cached.email !== email) {
      throw this.invalidCodeError();
    }
    if (cached.code !== code) {
      const attempts = await this.cacheService.incr(attemptsKey, second(expiresIn));
      if (attempts >= this.authConfig.signinVerificationMaxAttempts) {
        await this.cacheService.del(codeKey);
      }
      throw this.invalidCodeError();
    }
    const consumed = await this.cacheService.del(codeKey);
    if (!consumed) {
      throw this.invalidCodeError();
    }
    await this.cacheService.del(attemptsKey);
  }

  private async verifySignup(body: ISignup) {
    const setting = await this.settingService.getSetting();
    if (!setting?.enableEmailVerification) {
      return;
    }
    const { email, verification } = body;
    if (!verification) {
      const { token, expiresTime } = await this.sendSignupVerificationCode(email);
      throw new CustomHttpException(
        'Verification is required',
        HttpErrorCode.UNPROCESSABLE_ENTITY,
        {
          token,
          expiresTime,
        }
      );
    }
    const { email: _email } = await this.jwtVerifySignupToken(verification.token);
    if (_email !== email) {
      throw new CustomHttpException('Verification code is invalid', HttpErrorCode.INVALID_CAPTCHA, {
        localization: { i18nKey: 'httpErrors.auth.verificationCodeInvalid' },
      });
    }
    await this.consumeEmailCode(
      'signup',
      email,
      email,
      verification.code,
      this.authConfig.signupVerificationExpiresIn
    );
  }

  /**
   * An email invitation creates an account for the address, without a password, and signing up
   * with that address claims it together with the roles the invitation gave. With sign-up open
   * the address is all that is asked (Email Verification makes that the mailbox). With sign-up
   * closed, the invitation is the only way in, so the claim must show it: the link mailed for
   * this account, or the code mailed to the address when Email Verification is on, which
   * verifySignup has already checked.
   */
  private async assertCanClaimInvitedUser(userId: string, invitation: ISignup['invitation']) {
    const setting = await this.settingService.getSetting();
    if (!setting?.disallowSignUp || setting.enableEmailVerification) {
      return;
    }
    if (invitation && (await this.isEmailInvitationOf(userId, invitation))) {
      return;
    }
    // The answer for an address nobody invited, so the two cannot be told apart.
    throw new CustomHttpException(
      'The current instance disallow sign up by the administrator',
      HttpErrorCode.VALIDATION_ERROR,
      {
        localization: {
          i18nKey: 'httpErrors.user.disallowSignUp',
        },
      }
    );
  }

  /**
   * Whether the link is an email invitation, not withdrawn, that was sent to this account. Its
   * expiry is not checked: the month an email invitation lasts bounds accepting the link, while
   * the account it created waits for its owner past that, as it always has.
   */
  private async isEmailInvitationOf(
    userId: string,
    { invitationId, invitationCode }: NonNullable<ISignup['invitation']>
  ) {
    if (!isValidInvitationCode(invitationId, invitationCode)) {
      return false;
    }
    const emailInvitation = await this.prismaService.invitation.findFirst({
      where: { id: invitationId, type: 'email', deletedTime: null },
      select: { id: true },
    });
    if (!emailInvitation) {
      return false;
    }
    const sentToUser = await this.prismaService.invitationRecord.findFirst({
      where: { invitationId, accepter: userId, type: 'email' },
      select: { id: true },
    });
    return Boolean(sentToUser);
  }

  private isRegisteredValidate(user: Awaited<ReturnType<typeof this.userService.getUserByEmail>>) {
    if (user && (user.password !== null || user.accounts.length > 0)) {
      throw new CustomHttpException(
        `User ${user.email} is already registered`,
        HttpErrorCode.CONFLICT,
        {
          localization: {
            i18nKey: 'httpErrors.auth.alreadyRegistered',
          },
        }
      );
    }
    if (user?.isSystem) {
      throw new CustomHttpException(
        `User ${user.email} is system user`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.auth.systemUser',
          },
        }
      );
    }
  }

  /**
   * Validate Turnstile token if Turnstile is enabled
   */
  private async validateTurnstileIfEnabled(
    turnstileToken?: string,
    remoteIp?: string
  ): Promise<void> {
    const isTurnstileEnabled = this.turnstileService.isTurnstileEnabled();

    this.logger.log(
      `Turnstile validation check - enabled: ${isTurnstileEnabled}, hasToken: ${!!turnstileToken}, tokenLength: ${turnstileToken?.length}, remoteIp: ${remoteIp}`
    );

    if (!isTurnstileEnabled) {
      return;
    }

    if (!turnstileToken) {
      this.logger.error(
        `Turnstile token is missing - enabled: ${isTurnstileEnabled}, remoteIp: ${remoteIp}`
      );
      throw new TurnstileRejectedException(
        'Turnstile token is required',
        HttpErrorCode.VALIDATION_ERROR
      );
    }

    const validation = await this.turnstileService.validateTurnstileTokenWithRetry(
      turnstileToken,
      remoteIp
    );

    if (!validation.valid) {
      this.logger.warn('Turnstile validation failed', {
        reason: validation.reason,
        remoteIp,
      });

      let errorMessage = 'Verification failed. Please try again.';

      switch (validation.reason) {
        case 'turnstile_disabled':
          errorMessage = 'Verification service is not available';
          break;
        case 'invalid_token_format':
        case 'token_too_long':
          errorMessage = 'Invalid verification token';
          break;
        case 'turnstile_failed':
          errorMessage = 'Verification failed. Please refresh and try again.';
          break;
        case 'api_error':
        case 'internal_error':
        case 'max_retries_exceeded':
          errorMessage = 'Verification service temporarily unavailable. Please try again.';
          break;
      }

      throw new TurnstileRejectedException(errorMessage, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          // Retrying cannot help while Turnstile itself is down, so the user is told to wait
          i18nKey: TURNSTILE_UNAVAILABLE_REASONS.has(validation.reason ?? '')
            ? 'httpErrors.auth.captchaServiceUnavailable'
            : 'httpErrors.auth.captchaFailed',
        },
      });
    }
  }

  async signup(body: ISignup, remoteIp?: string) {
    const { email, password, defaultSpaceName, refMeta, inviteCode, turnstileToken } = body;

    this.logger.log(
      `Signup attempt - email: ${email}, hasPassword: ${!!password}, hasTurnstileToken: ${!!turnstileToken}, tokenLength: ${turnstileToken?.length}, hasVerification: ${!!body.verification}, remoteIp: ${remoteIp}`
    );

    await this.validateTurnstileIfEnabled(turnstileToken, remoteIp);

    await this.verifySignup(body);

    const user = await this.userService.getUserByEmail(email);
    this.isRegisteredValidate(user);
    if (user) {
      await this.assertCanClaimInvitedUser(user.id, body.invitation);
    }
    // Risk control first, before any write and outside the transaction below —
    // a slow risk service must never hold a database connection.
    await this.userService.throwIfEmailDeniedByRiskControl('signup', email);
    const { salt, hashPassword } = await this.encodePassword(password);
    const res = await this.prismaService.$tx(async (prisma) => {
      if (user) {
        return await prisma.user.update({
          where: { id: user.id, deletedTime: null },
          data: {
            salt,
            password: hashPassword,
            lastSignTime: new Date().toISOString(),
            // Same first-touch attribution merge as fresh creation: this
            // branch CLAIMS a user pre-created by an email invitation, and
            // it is that person's real signup moment.
            refMeta: this.userService.applySignupAttribution(
              refMeta ? JSON.stringify(refMeta) : undefined
            ),
          },
        });
      }
      return await this.userService.createUserWithSettingCheck(
        {
          id: generateUserId(),
          name: email.split('@')[0],
          email,
          salt,
          password: hashPassword,
          lastSignTime: new Date().toISOString(),
          refMeta: isEmpty(refMeta) ? undefined : JSON.stringify(refMeta),
        },
        undefined,
        defaultSpaceName,
        inviteCode,
        !body.invitation
      );
    });
    await this.userService.recordSignup(res.id);
    return res;
  }

  async sendSignupVerificationCodeWithTurnstile(
    email: string,
    turnstileToken?: string,
    remoteIp?: string
  ) {
    this.logger.log(
      `Send verification code attempt - email: ${email}, hasTurnstileToken: ${!!turnstileToken}, tokenLength: ${turnstileToken?.length}, remoteIp: ${remoteIp}`
    );

    // Validate Turnstile token if enabled
    await this.validateTurnstileIfEnabled(turnstileToken, remoteIp);
    return this.sendSignupVerificationCode(email);
  }

  async sendSignupVerificationCode(email: string) {
    // Reject banned domains before any mail goes out — otherwise the
    // verification-code mail itself becomes a spam channel and the user only
    // learns about the ban after entering the code.
    const { bannedEmailDomains } = await this.settingService.getSetting();
    this.userService.throwIfEmailDomainBanned(email, bannedEmailDomains);
    await this.userService.throwIfEmailDeniedByRiskControl('signup', email);

    return await this.mailSenderService.checkSendMailRateLimit(
      {
        email,
        rateLimitKey: 'signup-verification',
        rateLimit: this.thresholdConfig.signupVerificationSendCodeMailRate,
      },
      async () => {
        const user = await this.userService.getUserByEmail(email);
        this.isRegisteredValidate(user);

        const code = await this.issueEmailCode(
          'signup',
          email,
          email,
          this.authConfig.signupVerificationExpiresIn
        );
        const token = await this.jwtSignupToken(email);

        // Log verification code sending
        this.logger.log(
          `Sending signup verification code - email: ${email}, timestamp: ${new Date().toISOString()}`
        );

        const emailOptions = await this.mailSenderService.sendEmailVerifyCodeEmailOptions({
          code,
          expiresIn: this.authConfig.signupVerificationExpiresIn,
          type: EmailVerifyCodeType.Signup,
        });

        await this.mailSenderService.sendMail(
          {
            to: email,

            ...emailOptions,
          },
          {
            type: MailType.VerifyCode,
            transporterName: MailTransporterType.Notify,
          }
        );
        return {
          token,
          expiresTime: new Date(
            ms(this.authConfig.signupVerificationExpiresIn) + Date.now()
          ).toISOString(),
        };
      }
    );
  }

  /**
   * Email-code sign-in, step 1: mail a one-time code to an already registered
   * account. Guarded by Turnstile like password sign-in and signup, only ever
   * mails registered users, and is throttled per email like the other code mails.
   */
  async sendSigninVerificationCode(email: string, turnstileToken?: string, remoteIp?: string) {
    await this.validateTurnstileIfEnabled(turnstileToken, remoteIp);
    return await this.mailSenderService.checkSendMailRateLimit(
      {
        email,
        rateLimitKey: 'signin-verification',
        rateLimit: this.thresholdConfig.signupVerificationSendCodeMailRate,
      },
      async () => {
        const user = await this.userService.getUserByEmail(email);
        this.assertSigninWithCodeAllowed(email, user);

        const expiresIn = this.authConfig.signinVerificationExpiresIn;
        const code = await this.issueEmailCode('signin', email, email, expiresIn);

        this.logger.log(
          `Sending signin verification code - email: ${email}, timestamp: ${new Date().toISOString()}`
        );

        const emailOptions = await this.mailSenderService.sendEmailVerifyCodeEmailOptions({
          code,
          expiresIn,
          type: EmailVerifyCodeType.Signin,
        });

        await this.mailSenderService.sendMail(
          {
            to: user.email,
            ...emailOptions,
          },
          {
            type: MailType.VerifyCode,
            transporterName: MailTransporterType.Notify,
          }
        );
        return {
          expiresTime: new Date(ms(expiresIn) + Date.now()).toISOString(),
        };
      }
    );
  }

  /**
   * Email-code sign-in, step 2: consume the code. No Turnstile here: issuing
   * the code is already captcha-gated, and every wrong guess counts against a
   * small budget; exhausting it discards the code so a 6-digit code cannot be
   * brute-forced within its lifetime.
   */
  async signinWithCode(email: string, code: string) {
    // Past the code, the account's state explains a failure (see recordSigninFailure).
    let reason: ISigninFailedReason | undefined = 'bad-code';
    try {
      await this.consumeEmailCode(
        'signin',
        email,
        email,
        code,
        this.authConfig.signinVerificationExpiresIn
      );
      reason = undefined;
      const user = await this.userService.getUserByEmail(email);
      this.assertSigninWithCodeAllowed(email, user);
      await this.userService.refreshLastSignTime(user.id);
      return user;
    } catch (error) {
      await this.userService.recordSigninFailure({ email, method: 'email-code', reason });
      throw error;
    }
  }

  private assertSigninWithCodeAllowed(
    email: string,
    user: Awaited<ReturnType<UserService['getUserByEmail']>>
  ): asserts user is NonNullable<Awaited<ReturnType<UserService['getUserByEmail']>>> {
    if (!user || (user.accounts.length === 0 && user.password == null)) {
      throw new CustomHttpException(`${email} not registered`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.emailNotRegistered',
        },
      });
    }
    if (user.isSystem) {
      throw new CustomHttpException(`User is system user`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.systemUser',
        },
      });
    }
    if (user.deactivatedTime) {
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
  }

  @Audit({
    action: 'user.password.change',
    resourceId: (_ro: IChangePasswordRo, ctx: IAuditCtx) => ctx.cls.get('user.id'),
    emit: true,
  })
  async changePassword({ password, newPassword }: IChangePasswordRo) {
    const userId = this.cls.get('user.id');
    const user = await this.getUserByIdOrThrow(userId);

    const { password: currentHashPassword, salt } = user;
    // A social-only account has no hash or salt to compare against: it sets one with add-password.
    if (!currentHashPassword || !salt) {
      throw new CustomHttpException(`Password is not set`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.passwordNotSet',
        },
      });
    }
    if (!(await this.comparePassword(password, currentHashPassword, salt))) {
      throw new CustomHttpException(`Password is incorrect`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.passwordIncorrect',
        },
      });
    }
    if (newPassword === password) {
      throw new CustomHttpException(
        'New password must differ from the current one',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.auth.newPasswordSameAsCurrent',
          },
        }
      );
    }
    const { salt: newSalt, hashPassword: newHashPassword } = await this.encodePassword(newPassword);
    await this.prismaService.txClient().user.update({
      where: { id: userId, deletedTime: null },
      data: {
        password: newHashPassword,
        salt: newSalt,
      },
    });
    // clear session
    await this.sessionStoreService.clearByUserId(userId);
    await this.clearSigninLockout(user.email);
  }

  async sendResetPasswordEmail(email: string) {
    return await this.mailSenderService.checkSendMailRateLimit(
      {
        email,
        rateLimitKey: 'send-reset-password-email',
        rateLimit: this.thresholdConfig.resetPasswordSendMailRate,
      },
      async () => {
        const user = await this.userService.getUserByEmail(email);
        if (!user || (user.accounts.length === 0 && user.password == null)) {
          throw new CustomHttpException(`${email} not registered`, HttpErrorCode.VALIDATION_ERROR, {
            localization: {
              i18nKey: 'httpErrors.auth.emailNotRegistered',
            },
          });
        }

        const resetPasswordCode = getRandomString(30);

        const url = `${this.mailConfig.origin}/auth/reset-password?code=${resetPasswordCode}`;
        const resetPasswordEmailOptions = await this.mailSenderService.resetPasswordEmailOptions({
          name: user.name,
          email: user.email,
          resetPasswordUrl: url,
        });
        await this.mailSenderService.sendMail(
          {
            to: user.email,
            ...resetPasswordEmailOptions,
          },
          {
            type: MailType.ResetPassword,
            transporterName: MailTransporterType.Notify,
          }
        );
        await this.cacheService.set(
          `reset-password-email:${resetPasswordCode}`,
          { userId: user.id },
          second(this.authConfig.resetPasswordEmailExpiresIn)
        );
      }
    );
  }

  async resetPassword(code: string, newPassword: string) {
    const resetPasswordEmail = await this.cacheService.get(`reset-password-email:${code}`);
    if (!resetPasswordEmail) {
      throw new CustomHttpException(`Token is invalid`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.tokenInvalid',
        },
      });
    }
    const { userId } = resetPasswordEmail;
    // Consume the one-time code atomically before updating the password so
    // concurrent requests carrying the same code cannot both reset it.
    const consumed = await this.cacheService.del(`reset-password-email:${code}`);
    if (!consumed) {
      throw new CustomHttpException(`Token is invalid`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.tokenInvalid',
        },
      });
    }
    const { salt, hashPassword } = await this.encodePassword(newPassword);
    const { email } = await this.prismaService.txClient().user.update({
      where: { id: userId, deletedTime: null },
      data: {
        password: hashPassword,
        salt,
      },
      select: { email: true },
    });
    // clear session
    await this.sessionStoreService.clearByUserId(userId);
    await this.clearSigninLockout(email);
    // Signed out and identified only by the emailed code: the row belongs to its owner.
    await this.audit.emitAtomic({
      action: 'user.password.reset',
      resourceId: userId,
      userId,
    });
  }

  @Audit({
    action: 'user.password.create',
    resourceId: (_newPassword: string, ctx: IAuditCtx) => ctx.cls.get('user.id'),
    emit: true,
  })
  async addPassword(newPassword: string) {
    const userId = this.cls.get('user.id');
    const user = await this.getUserByIdOrThrow(userId);

    if (user.password) {
      throw new CustomHttpException(`Password is already set`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.passwordAlreadyExists',
        },
      });
    }
    const { salt, hashPassword } = await this.encodePassword(newPassword);
    await this.prismaService.txClient().user.update({
      where: { id: userId, deletedTime: null, password: null },
      data: {
        password: hashPassword,
        salt,
      },
    });
    // clear session
    await this.sessionStoreService.clearByUserId(userId);
    await this.clearSigninLockout(user.email);
  }

  async changeEmail(email: string, token: string, code: string) {
    const currentEmail = this.cls.get('user.email');
    const { email: _currentEmail, newEmail } = await this.jwtService
      .verifyAsync<{ email: string; newEmail: string }>(token)
      .catch(() => {
        throw new CustomHttpException(
          'Verification code is invalid',
          HttpErrorCode.INVALID_CAPTCHA,
          { localization: { i18nKey: 'httpErrors.auth.verificationCodeInvalid' } }
        );
      });
    if (newEmail.toLowerCase() !== email.toLowerCase() || _currentEmail !== currentEmail) {
      throw this.invalidCodeError();
    }
    const user = this.cls.get('user');
    await this.consumeEmailCode(
      'change-email',
      user.id,
      newEmail,
      code,
      this.baseConfig.emailCodeExpiresIn
    );
    const normalizedEmail = newEmail.toLowerCase();
    await this.prismaService.txClient().user.update({
      where: { id: user.id, deletedTime: null, deactivatedTime: null },
      data: { email: normalizedEmail },
    });
    this.eventEmitterService.emitAsync(
      Events.USER_EMAIL_CHANGE,
      new UserEmailChangeEvent(user.id, currentEmail, normalizedEmail)
    );
    // clear session
    await this.sessionStoreService.clearByUserId(user.id);
  }

  async sendChangeEmailCode(newEmail: string, password: string) {
    const email = this.cls.get('user.email');
    if (newEmail.toLowerCase() === email.toLowerCase()) {
      throw new CustomHttpException(
        'New email is the same as the current email',
        HttpErrorCode.CONFLICT,
        {
          localization: {
            i18nKey: 'httpErrors.auth.newEmailSameAsCurrentEmail',
          },
        }
      );
    }
    const invalidPasswordError = new CustomHttpException(
      'Password is incorrect',
      HttpErrorCode.INVALID_CREDENTIALS,
      {
        localization: {
          i18nKey: 'httpErrors.auth.passwordIncorrect',
        },
      }
    );

    return await this.mailSenderService.checkSendMailRateLimit(
      {
        email: newEmail,
        rateLimitKey: 'send-change-email-code',
        rateLimit: this.thresholdConfig.changeEmailSendCodeMailRate,
      },
      async () => {
        const user = await this.validateUserByEmail(email, password).catch(() => {
          throw invalidPasswordError;
        });
        if (!user) {
          throw invalidPasswordError;
        }
        const userByNewEmail = await this.userService.getUserByEmail(newEmail);
        if (userByNewEmail) {
          throw new CustomHttpException(`New email is already registered`, HttpErrorCode.CONFLICT, {
            localization: {
              i18nKey: 'httpErrors.auth.emailAlreadyRegistered',
            },
          });
        }
        const code = await this.issueEmailCode(
          'change-email',
          user.id,
          newEmail,
          this.baseConfig.emailCodeExpiresIn
        );
        // Binds current + new email only; the code stays server-side.
        const token = await this.jwtService.signAsync(
          { email, newEmail },
          { expiresIn: this.baseConfig.emailCodeExpiresIn }
        );
        const emailOptions = await this.mailSenderService.sendEmailVerifyCodeEmailOptions({
          code,
          expiresIn: this.baseConfig.emailCodeExpiresIn,
          type: EmailVerifyCodeType.ChangeEmail,
        });
        await this.mailSenderService.sendMail(
          {
            to: newEmail,
            ...emailOptions,
          },
          {
            type: MailType.VerifyCode,
            transporterName: MailTransporterType.Notify,
          }
        );
        return { token };
      }
    );
  }

  async joinWaitlist(email: string) {
    const setting = await this.settingService.getSetting();
    if (!setting?.enableWaitlist) {
      throw new CustomHttpException(`Waitlist is not enabled`, HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.auth.waitlistNotEnabled',
        },
      });
    }
    const user = await this.userService.getUserByEmail(email);
    if (user) {
      throw new CustomHttpException(`Email already registered`, HttpErrorCode.CONFLICT, {
        localization: {
          i18nKey: 'httpErrors.auth.emailAlreadyRegistered',
        },
      });
    }
    const find = await this.prismaService.txClient().waitlist.findFirst({
      where: { email },
    });
    if (find) {
      return find;
    }
    return await this.prismaService.txClient().waitlist.create({
      data: { email },
    });
  }

  async getWaitlist() {
    return await this.prismaService.txClient().waitlist.findMany({
      orderBy: { createdTime: 'desc' },
    });
  }

  async inviteWaitlist(emails: string[]) {
    const list = await this.prismaService.txClient().waitlist.findMany({
      where: { email: { in: emails } },
    });

    const updateList = list.filter((item) => !item.invite);

    if (updateList.length === 0) {
      return [];
    }

    await this.prismaService.txClient().waitlist.updateMany({
      where: { email: { in: updateList.map((item) => item.email) } },
      data: { invite: true, inviteTime: new Date().toISOString() },
    });

    const res: IInviteWaitlistVo = [];
    for (const item of updateList) {
      const times = 10;
      const code = await this.genWaitlistInviteCode(times);
      const mailOptions = await this.mailSenderService.waitlistInviteEmailOptions({
        email: item.email,
        code,
        times,
        name: 'Guest',
        waitlistInviteUrl: `${this.mailConfig.origin}/auth/signup?inviteCode=${code}`,
      });
      res.push({
        email: item.email,
        code,
        times,
      });
      this.mailSenderService.sendMail(
        {
          to: item.email,
          ...mailOptions,
        },
        {
          transporterName: MailTransporterType.Notify,
          type: MailType.WaitlistInvite,
        }
      );
    }

    return res;
  }

  async genWaitlistInviteCode(limit: number) {
    const code = `${getRandomString(4)}-${getRandomString(4)}`;
    await this.cacheService.set(`waitlist:invite-code:${code}`, limit, '30d');
    return code;
  }
}
