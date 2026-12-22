import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import {
  generateAccountId,
  generateSpaceId,
  generateUserId,
  HttpErrorCode,
  minidenticon,
  Role,
} from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import { PrismaService } from '@teable/db-main-prisma';
import {
  CollaboratorType,
  isAppSignupBlocked,
  isAppSignupBlockedQuery,
  isEmailDomainBanned,
  PrincipalType,
  UploadType,
} from '@teable/openapi';
import type { IUserInfoVo, ICreateSpaceRo, IUserNotifyMeta } from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { I18nContext } from 'nestjs-i18n';
import sharp from 'sharp';
import { CacheService } from '../../cache/cache.service';
import { BaseConfig, IBaseConfig } from '../../configs/base.config';
import { CustomHttpException } from '../../custom.exception';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events, SpaceSignupCreateEvent } from '../../event-emitter/events';
import { UserSignUpEvent } from '../../event-emitter/events/user/user.event';
import type { IClsStore } from '../../types/cls';
import { AVATAR_OUTPUT_MIMETYPE, AVATAR_SIZE, cropSquareAvatarImage } from '../../utils/avatar';
import { safeFetch } from '../../utils/ssrf-http';
import StorageAdapter from '../attachments/plugins/adapter';
import { InjectStorageAdapter } from '../attachments/plugins/storage';
import { getPublicFullStorageUrl } from '../attachments/plugins/utils';
import { AuditScope } from '../audit/audit-scope';
import { Audit } from '../audit/audit.decorator';
import { AppSignupUnavailableException } from '../auth/app-signup-unavailable.exception';
import { UserModel } from '../model/user';
import type { IRiskCheckType } from '../risk-control/risk-control.service';
import { RiskControlService } from '../risk-control/risk-control.service';
import { SettingService } from '../setting/setting.service';

/** The login page query a password signup came from, out of its serialized `refMeta`. */
const readRefMetaQuery = (refMeta: Prisma.UserCreateInput['refMeta']): string | undefined => {
  if (!refMeta) return undefined;
  try {
    const query = (JSON.parse(refMeta) as { query?: unknown } | null)?.query;
    return typeof query === 'string' ? query : undefined;
  } catch {
    return undefined;
  }
};

/** Why a sign-in attempt failed, as recorded in the `user.signin-failed` audit row. */
export type ISigninFailedReason =
  | 'wrong-password'
  | 'bad-code'
  | 'not-registered'
  | 'password-not-set'
  | 'system-user'
  | 'deactivated'
  | 'locked'
  | 'captcha'
  | 'error';

export interface ISigninFailure {
  email: string;
  method: 'password' | 'email-code';
  /** Omit when the account's state explains the failure (see `resolveSigninFailedReason`). */
  reason?: ISigninFailedReason;
  /** Failures counted so far in the lockout window, when lockout is enabled. */
  attempts?: number;
  /** Set when this failure locked the account: the lockout window in minutes. */
  lockoutMinutes?: number;
}

type IUserWithAccounts = NonNullable<Awaited<ReturnType<UserService['getUserByEmail']>>>;

/** The account checks of both sign-in methods, in the order they reject an attempt. */
const resolveSigninFailedReason = (
  user: IUserWithAccounts | null,
  method: ISigninFailure['method']
): ISigninFailedReason => {
  if (!user || (user.accounts.length === 0 && user.password == null)) return 'not-registered';
  if (method === 'password' && !user.password) return 'password-not-set';
  if (user.isSystem) return 'system-user';
  if (user.deactivatedTime) return 'deactivated';
  return 'error';
};

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly eventEmitterService: EventEmitterService,
    private readonly settingService: SettingService,
    private readonly cacheService: CacheService,
    private readonly userModel: UserModel,
    private readonly riskControlService: RiskControlService,
    @BaseConfig() private readonly baseConfig: IBaseConfig,
    @InjectStorageAdapter() readonly storageAdapter: StorageAdapter,
    private readonly audit: AuditScope
  ) {}

  async getUserById(id: string) {
    const userRaw = await this.userModel.getUserRawById(id);

    return (
      userRaw && {
        ...userRaw,
        avatar: userRaw.avatar && getPublicFullStorageUrl(userRaw.avatar),
        notifyMeta: userRaw.notifyMeta && JSON.parse(userRaw.notifyMeta),
      }
    );
  }

  async getUsersByIdsOrEmails(params: { ids?: string[]; emails?: string[] }) {
    const { ids = [], emails = [] } = params;
    const conditions = [];
    if (ids.length > 0) conditions.push({ id: { in: ids } });
    if (emails.length > 0) conditions.push({ email: { in: emails.map((e) => e.toLowerCase()) } });
    if (conditions.length === 0) return [];

    const users = await this.prismaService.user.findMany({
      where: { OR: conditions, deletedTime: null },
    });
    return users.map((u) => ({
      ...u,
      avatar: u.avatar && getPublicFullStorageUrl(u.avatar),
      notifyMeta: u.notifyMeta ? (JSON.parse(u.notifyMeta) as IUserNotifyMeta) : null,
    }));
  }

  async getUserByEmail(email: string) {
    return await this.prismaService.txClient().user.findUnique({
      where: { email: email.toLowerCase(), deletedTime: null },
      include: { accounts: true },
    });
  }

  /**
   * The user an OAuth account is linked to, by the provider's own subject id. The identity
   * an identity provider guarantees is this pair; an email is an optional profile field.
   */
  async getUserByAccount(provider: string, providerId: string) {
    const account = await this.prismaService.txClient().account.findFirst({
      where: { provider, providerId, connectionId: '' },
    });
    return account ? await this.getUserById(account.userId) : undefined;
  }

  async createSpaceBySignup(createSpaceRo: ICreateSpaceRo) {
    const userId = this.cls.get('user.id');
    const uniqName = createSpaceRo.name ?? 'Space';

    const space = await this.prismaService.txClient().space.create({
      select: {
        id: true,
        name: true,
      },
      data: {
        id: generateSpaceId(),
        name: uniqName,
        createdBy: userId,
      },
    });
    await this.prismaService.txClient().collaborator.create({
      data: {
        resourceId: space.id,
        resourceType: CollaboratorType.Space,
        roleName: Role.Owner,
        principalType: PrincipalType.User,
        principalId: userId,
        createdBy: userId,
      },
    });
    // Awaited so synchronous listeners write within the caller's transaction.
    await this.eventEmitterService.emitAsync(
      Events.SPACE_SIGNUP_CREATE,
      new SpaceSignupCreateEvent(space.id, userId)
    );
    return space;
  }

  /**
   * NOTE: callers run this inside a Prisma transaction, so it must not await
   * external I/O — run the (remote) risk control check before the transaction
   * via `throwIfEmailDeniedByRiskControl` instead.
   */
  /**
   * Merges signup-time attribution into refMeta at the self-signup choke
   * point so password and OAuth/SSO paths store one shape:
   * - `attribution.via` — affiliate token (teable_affiliate_via cookie via CLS,
   *   see apps/nextjs-app/src/lib/affiliate-cookie.ts)
   * - `attribution.params` — first-touch utm/click-id params (teable_attribution
   *   cookie via CLS, contract in @teable/core attribution.ts)
   * - `attribution.fbp` / `fbc` — Meta pixel cookies as of signup
   *
   * Public because signup has TWO write paths: creation here, and the
   * password flow CLAIMING a user pre-created by an email invitation
   * (local-auth's existing-user update branch) — both must merge, or
   * invitees lose their first-touch attribution.
   */
  applySignupAttribution(
    refMeta: Prisma.UserCreateInput['refMeta']
  ): Prisma.UserCreateInput['refMeta'] {
    const via = this.cls.get('affiliateVia');
    // Banner ad consent + signup IP/country: they feed the analytics event and
    // the backend's own ad conversion uploads, so ad-platform forwarding can be
    // scoped by consent and geo (adUserDataConsent) — none is readable at
    // event time, hence the refMeta snapshot.
    const adConsent = this.cls.get('marketingAdConsent');
    const country = this.cls.get('requestCountry');
    const origin = this.cls.get('origin');
    const attribution = {
      ...(via ? { via } : {}),
      ...this.cls.get('signupAttribution'),
      ...(adConsent ? { adConsent } : {}),
      ...(country ? { country } : {}),
      ...(origin?.ip ? { ip: origin.ip } : {}),
      // UA of the signup request — forwarded to ad platforms as a match key.
      ...(origin?.userAgent ? { ua: origin.userAgent.slice(0, 500) } : {}),
    };
    const hasAttribution = Object.keys(attribution).length > 0;
    // OAuth signups have no signup-page query snapshot; the oauth state's
    // redirectUri is the equivalent signal, stored in the same `query` shape.
    const oauthRedirect = this.cls.get('oauthRedirectUri');
    if (!hasAttribution && !oauthRedirect) {
      return refMeta;
    }
    try {
      // `?? {}`: the column could hold the literal JSON "null".
      const parsed = refMeta ? (JSON.parse(refMeta) ?? {}) : {};
      return JSON.stringify({
        ...parsed,
        ...(oauthRedirect && typeof parsed.query !== 'string'
          ? { query: `?redirect=${encodeURIComponent(oauthRedirect)}` }
          : {}),
        ...(hasAttribution ? { attribution } : {}),
      });
    } catch {
      // Attribution must never break account creation — keep refMeta as-is.
      return refMeta;
    }
  }

  /**
   * No account is created from a sign-in the iOS app started (App Review 3.1.1): an OAuth or SSO
   * one is recognised by its verified state's `redirect_uri`, a password signup by the login
   * page query it was sent from (`signupQuery`, its `refMeta.query`). Only new accounts are
   * refused: someone claiming the account a customer's invitation made for them may do it in
   * the app, so the claim paths (`findOrCreateUser`, `LocalAuthService.signup`) never ask.
   */
  assertSignupAllowedHere(signupQuery?: string) {
    const oauthRedirect = this.cls.get('oauthRedirectUri');
    if (isAppSignupBlocked(oauthRedirect)) {
      throw new AppSignupUnavailableException(oauthRedirect);
    }
    if (isAppSignupBlockedQuery(signupQuery)) {
      const redirect = new URLSearchParams(signupQuery).get('redirect') ?? undefined;
      throw new AppSignupUnavailableException(redirect);
    }
  }

  async createUserWithSettingCheck(
    user: Omit<Prisma.UserCreateInput, 'name'> & { name?: string },
    account?: Omit<Prisma.AccountUncheckedCreateInput, 'userId'>,
    defaultSpaceName?: string,
    inviteCode?: string,
    autoSpaceCreation: boolean = true
  ) {
    this.assertSignupAllowedHere(readRefMetaQuery(user.refMeta));
    user = { ...user, refMeta: this.applySignupAttribution(user.refMeta) };
    const setting = await this.settingService.getSetting();
    if (setting?.disallowSignUp) {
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
    this.throwIfEmailDomainBanned(user.email, setting.bannedEmailDomains);
    if (setting.enableWaitlist) {
      await this.checkWaitlistInviteCode(inviteCode);
    }

    // A social login returning to an invitation must not provision an extra space.
    const returnTo = this.cls.get('oauthRedirectUri');
    const invited =
      returnTo &&
      /^\/invite\?/.test(returnTo) &&
      new URLSearchParams(returnTo.slice(8)).has('invitationId');
    return await this.createUser(user, account, defaultSpaceName, autoSpaceCreation && !invited);
  }

  throwIfEmailDomainBanned(email: string, bannedEmailDomains?: string[] | null) {
    if (isEmailDomainBanned(email, bannedEmailDomains)) {
      this.logger.log(`[banned-domain] rejected email=${email}`);
      throw new CustomHttpException(
        'This email domain has been banned due to policy violations',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.user.emailDomainBanned',
          },
        }
      );
    }
  }

  /** Same rejection as the local banned list, but backed by the external risk service. */
  async throwIfEmailDeniedByRiskControl(type: IRiskCheckType, email: string) {
    if (await this.riskControlService.isEmailDenied(type, email)) {
      throw new CustomHttpException(
        'This email domain has been banned due to policy violations',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.user.emailDomainBanned',
          },
        }
      );
    }
  }

  async checkWaitlistInviteCode(inviteCode?: string) {
    if (!inviteCode) {
      throw new CustomHttpException(
        'Waitlist is enabled, invite code is required',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.user.waitlistInviteCodeRequired',
          },
        }
      );
    }

    const times = await this.cacheService.get(`waitlist:invite-code:${inviteCode}`);
    if (!times || times <= 0) {
      throw new CustomHttpException(
        'Waitlist is enabled, invite code is invalid',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.user.waitlistInviteCodeInvalid',
          },
        }
      );
    }

    await this.cacheService.set(`waitlist:invite-code:${inviteCode}`, times - 1, '30d');

    return true;
  }

  async createUser(
    user: Omit<Prisma.UserCreateInput, 'name'> & { name?: string },
    account?: Omit<Prisma.AccountUncheckedCreateInput, 'userId'>,
    defaultSpaceName?: string,
    autoSpaceCreation: boolean = true
  ) {
    // defaults
    const defaultNotifyMeta: IUserNotifyMeta = {
      email: true,
    };

    user = {
      ...user,
      id: user.id ?? generateUserId(),
      email: user.email.toLowerCase(),
      notifyMeta: JSON.stringify(defaultNotifyMeta),
    };

    const adminUser = await this.prismaService.txClient().user.findFirst({
      where: { isSystem: null },
      select: { id: true },
    });

    const hasAdminUser = !!adminUser;

    if (!user?.avatar) {
      const avatar = await this.generateDefaultAvatar(user.id!);
      user = {
        ...user,
        avatar,
      };
    }
    // default space created
    const newUser = await this.prismaService.txClient().user.create({
      data: {
        ...user,
        name: user.name ?? user.email.split('@')[0],
        isAdmin: hasAdminUser ? null : true,
        lang: I18nContext.current()?.lang,
      },
    });
    const { id, name } = newUser;
    if (account) {
      await this.prismaService.txClient().account.create({
        data: { id: generateAccountId(), ...account, userId: id },
      });
    }
    if (this.baseConfig.isCloud && autoSpaceCreation) {
      // Run the signup space creation as the new user on a COPY of the store: runWith(cls.get())
      // shares the caller's store object, so setting user.id there leaked the new user's id back
      // to the caller (e.g. an inviter creating accounts by email), misattributing its audit rows
      // and createdBy columns.
      const store = this.cls.get();
      await this.cls.runWith(
        { ...store, user: { ...store.user, id } as IClsStore['user'] },
        async () => {
          await this.createSpaceBySignup({ name: defaultSpaceName || `${name}'s space` });
        }
      );
    }
    return newUser;
  }

  async updateUserName(id: string, name: string) {
    const user: IUserInfoVo = await this.prismaService.txClient().user.update({
      data: {
        name,
      },
      where: { id, deletedTime: null },
      select: {
        id: true,
        name: true,
        email: true,
        avatar: true,
      },
    });
    // Consumed by the SigNoz spam-name alert pipeline: it filters on `event`
    // and groups by `userId`/`newName`, so these keys are a downstream
    // contract. Keep fields as structured attributes — never concatenate
    // `name` into the message (attacker-controlled input).
    this.logger.log({
      event: 'user.name.set',
      userId: id,
      newName: name,
      msg: 'user name set',
    });
    this.eventEmitterService.emitAsync(Events.USER_RENAME, user);
  }

  async updateAvatar(id: string, avatarFile: { path: string; mimetype: string; size: number }) {
    const storagePath = join(StorageAdapter.getDir(UploadType.Avatar), id);
    const bucket = StorageAdapter.getBucket(UploadType.Avatar);

    // Crop the image to a square before uploading
    const croppedImageBuffer = await cropSquareAvatarImage(avatarFile.path, AVATAR_SIZE);

    // Upload the cropped image buffer directly
    const { hash } = await this.storageAdapter.uploadFile(bucket, storagePath, croppedImageBuffer, {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Content-Type': AVATAR_OUTPUT_MIMETYPE,
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Cache-Control': StorageAdapter.getCacheControl(UploadType.Avatar),
    });

    await this.mountAttachment(id, {
      hash,
      size: croppedImageBuffer.length,
      mimetype: AVATAR_OUTPUT_MIMETYPE,
      token: id,
      path: storagePath,
    });

    // Append a version query so re-uploads bust the browser cache. The storage
    // path itself is stable (one file per user), only the URL string varies.
    // getPublicFullStorageUrl passes the query through; storage providers
    // ignore unknown query params when serving objects.
    await this.prismaService.txClient().user.update({
      data: {
        avatar: `${storagePath}?v=${Date.now()}`,
      },
      where: { id, deletedTime: null },
    });
  }

  private async mountAttachment(
    userId: string,
    input: Prisma.AttachmentsCreateInput | Prisma.AttachmentsUpdateInput
  ) {
    await this.prismaService.txClient().attachments.upsert({
      create: {
        ...input,
        createdBy: userId,
      } as Prisma.AttachmentsCreateInput,
      update: input as Prisma.AttachmentsUpdateInput,
      where: {
        token: userId,
        deletedTime: null,
      },
    });
  }

  async updateNotifyMeta(id: string, notifyMetaRo: IUserNotifyMeta) {
    await this.prismaService.$tx(async () => {
      const [user] = await this.prismaService.txClient().$queryRaw<
        Array<{ notifyMeta: string | null }>
      >`
        SELECT "notify_meta" AS "notifyMeta"
        FROM "users"
        WHERE "id" = ${id}
          AND "deleted_time" IS NULL
        FOR UPDATE
      `;
      const prevNotifyMeta = this.parseNotifyMeta(user?.notifyMeta);

      await this.prismaService.txClient().user.update({
        data: {
          notifyMeta: JSON.stringify({ ...prevNotifyMeta, ...notifyMetaRo }),
        },
        where: { id, deletedTime: null },
      });
    });
  }

  async getNotifyMeta(id: string): Promise<IUserNotifyMeta> {
    const user = await this.prismaService.txClient().user.findUnique({
      where: { id },
      select: { notifyMeta: true },
    });
    return this.parseNotifyMeta(user?.notifyMeta);
  }

  /** Turn one OAuth app's notifications to the user off, or back on. */
  async setAppNotificationsMuted(id: string, clientId: string, muted: boolean) {
    await this.prismaService.$tx(async () => {
      const [user] = await this.prismaService.txClient().$queryRaw<
        Array<{ notifyMeta: string | null }>
      >`
        SELECT "notify_meta" AS "notifyMeta"
        FROM "users"
        WHERE "id" = ${id}
          AND "deleted_time" IS NULL
        FOR UPDATE
      `;
      const prevNotifyMeta = this.parseNotifyMeta(user?.notifyMeta);
      const mutedApps = new Set(prevNotifyMeta.mutedApps ?? []);
      if (muted) {
        mutedApps.add(clientId);
      } else {
        mutedApps.delete(clientId);
      }

      await this.prismaService.txClient().user.update({
        data: {
          notifyMeta: JSON.stringify({ ...prevNotifyMeta, mutedApps: [...mutedApps] }),
        },
        where: { id, deletedTime: null },
      });
    });
  }

  private parseNotifyMeta(notifyMeta?: string | null): IUserNotifyMeta {
    if (!notifyMeta) {
      return {};
    }

    try {
      return JSON.parse(notifyMeta) as IUserNotifyMeta;
    } catch {
      return {};
    }
  }

  async updateLang(id: string, lang: string) {
    await this.prismaService.txClient().user.update({
      data: {
        lang,
      },
      where: { id, deletedTime: null },
    });
  }

  private async generateDefaultAvatar(id: string) {
    const path = join(StorageAdapter.getDir(UploadType.Avatar), id);
    const bucket = StorageAdapter.getBucket(UploadType.Avatar);

    const svgSize = [410, 410];
    const svgString = minidenticon(id);
    const svgObject = sharp(Buffer.from(svgString))
      .resize(svgSize[0], svgSize[1])
      .flatten({ background: '#f0f0f0' })
      .png({ quality: 90 });
    const mimetype = 'image/png';
    const { size } = await svgObject.metadata();
    const svgBuffer = await svgObject.toBuffer();

    const { hash } = await this.storageAdapter.uploadFile(bucket, path, svgBuffer, {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Content-Type': mimetype,
    });

    await this.mountAttachment(id, {
      hash: hash,
      size: size,
      mimetype: mimetype,
      token: id,
      path: path,
      width: svgSize[0],
      height: svgSize[1],
    });

    return path;
  }

  private async uploadAvatarByUrl(userId: string, url: string) {
    // The URL comes from the identity provider's profile, which a tenant-configured
    // SSO provider controls: fetch it through the SSRF-filtering client. Self-hosted
    // identity providers often live on the private network, so only cloud is strict.
    const response = await safeFetch(url, undefined, {
      allowPrivateNetwork: !this.baseConfig.isCloud,
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch avatar: ${response.status}`);
    }
    const imageBuffer = Buffer.from(await response.arrayBuffer());

    // Crop the image to square and resize
    const croppedBuffer = await this.cropAvatarBuffer(imageBuffer);

    const storagePath = join(StorageAdapter.getDir(UploadType.Avatar), userId);
    const bucket = StorageAdapter.getBucket(UploadType.Avatar);
    const { hash } = await this.storageAdapter.uploadFile(bucket, storagePath, croppedBuffer, {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      'Content-Type': AVATAR_OUTPUT_MIMETYPE,
    });

    await this.mountAttachment(userId, {
      hash: hash,
      size: croppedBuffer.length,
      mimetype: AVATAR_OUTPUT_MIMETYPE,
      token: userId,
      path: storagePath,
    });
    return storagePath;
  }

  /**
   * Crop avatar image buffer to a square (center crop) and resize to AVATAR_SIZE
   * Output format is WebP for better compression
   */
  private async cropAvatarBuffer(imageBuffer: Buffer): Promise<Buffer> {
    const image = sharp(imageBuffer, { failOn: 'none' });
    const metadata = await image.metadata();

    if (!metadata.width || !metadata.height) {
      // If we can't get metadata, just resize without center crop
      return image.resize(AVATAR_SIZE, AVATAR_SIZE).webp({ quality: 85 }).toBuffer();
    }

    // Center crop to square
    const size = Math.min(metadata.width, metadata.height);
    const left = Math.floor((metadata.width - size) / 2);
    const top = Math.floor((metadata.height - size) / 2);

    return image
      .extract({ left, top, width: size, height: size })
      .resize(AVATAR_SIZE, AVATAR_SIZE)
      .webp({ quality: 85 })
      .toBuffer();
  }

  async findOrCreateUser(
    user: {
      name: string;
      email: string;
      provider: string;
      providerId: string;
      /**
       * The identity-provider instance that issued providerId (see Account.connectionId).
       * Omitted for instance-wide providers.
       */
      connectionId?: string;
      type: string;
      avatarUrl?: string;
    },
    autoSpaceCreation: boolean = true,
    onCreateNewUser?: () => void,
    /**
     * A caller wrapping this method in its own transaction (space-bound SSO)
     * must not emit USER_SIGNUP in here — listeners are awaited and read
     * non-transactionally. It gets the id and fires recordSignup post-commit.
     */
    deferSignupEvent?: (userId: string) => void
  ) {
    let isNewUser = false;
    // "Claim": the provider login that first activates a row PRE-CREATED by an
    // email invitation / provisioning. Distinct from account-linking on an
    // already-active user — see the existUser branch below.
    let isClaimedSignup = false;
    // Risk control first, before the transaction — a slow risk service must
    // never hold a database connection.
    await this.throwIfEmailDeniedByRiskControl('signup', user.email);
    const res = await this.prismaService.$tx(async () => {
      const { email, name, provider, providerId, connectionId = '', type, avatarUrl } = user;
      // account exist check
      const existAccount = await this.prismaService.txClient().account.findFirst({
        where: { provider, providerId, connectionId },
      });
      if (existAccount) {
        return await this.getUserById(existAccount.userId);
      }

      // user exist check
      const existUser = await this.getUserByEmail(email);
      if (existUser?.isSystem) {
        throw new CustomHttpException('User is system user', HttpErrorCode.UNAUTHORIZED, {
          localization: {
            i18nKey: 'httpErrors.user.systemUser',
          },
        });
      }
      if (!existUser) {
        const userId = generateUserId();
        let avatar: string | undefined = undefined;
        if (avatarUrl) {
          try {
            avatar = await this.uploadAvatarByUrl(userId, avatarUrl);
          } catch {
            // Ignore avatar upload errors, don't block user login
          }
        }
        isNewUser = true;
        onCreateNewUser?.();
        return await this.createUserWithSettingCheck(
          { id: userId, email, name, avatar },
          { provider, providerId, connectionId, type },
          undefined,
          undefined,
          autoSpaceCreation
        );
      }

      // No password AND no linked provider = this row could never have
      // authenticated before — it was pre-created (email invitation /
      // provisioning) and THIS login is the person's real signup moment.
      // Fire the same signup side effects the password-claim path gets
      // (USER_SIGNUP event + audit row + first-touch attribution). A plain
      // account-link on an already-active user (has a password or another
      // provider) must NOT re-fire signup.
      if (!existUser.password && existUser.accounts.length === 0) {
        isClaimedSignup = true;
        const mergedRefMeta = this.applySignupAttribution(existUser.refMeta);
        if (mergedRefMeta !== existUser.refMeta) {
          await this.prismaService.txClient().user.update({
            where: { id: existUser.id },
            data: { refMeta: mergedRefMeta },
          });
        }
      }
      await this.prismaService.txClient().account.create({
        data: {
          id: generateAccountId(),
          provider,
          providerId,
          connectionId,
          type,
          userId: existUser.id,
        },
      });
      return existUser;
    });
    if (res && (isNewUser || isClaimedSignup)) {
      if (deferSignupEvent) {
        deferSignupEvent(res.id);
      } else {
        await this.recordSignup(res.id);
      }
    }
    return res;
  }

  /**
   * Tiny decorated helper that fires USER_SIGNUP (for non-audit subscribers like
   * auto-join-space / space.listener) and writes the signup audit row. Split out from
   * the various signup entry points so the decorator can read `userId` as a parameter
   * (resourceId can't be known at the caller method's entry — it's the row id we just
   * created).
   */
  @Audit({
    action: Events.USER_SIGNUP,
    resourceId: (userId: string) => userId,
    userId: (userId: string) => userId,
    emit: true,
  })
  async recordSignup(userId: string) {
    // Listener failures must neither fail an already-committed signup nor
    // suppress the audit (@Audit emits only after this method resolves).
    try {
      await this.eventEmitterService.emitAsync(Events.USER_SIGNUP, new UserSignUpEvent(userId));
    } catch (err) {
      this.logger.error(
        `USER_SIGNUP listener failed for ${userId}: ${(err as Error)?.message ?? err}`
      );
    }
  }

  // The `user.signin` audit row is written by SessionService.recordSignin once the session
  // exists, so it can carry the session id.
  async refreshLastSignTime(userId: string) {
    await this.prismaService.txClient().user.update({
      where: { id: userId, deletedTime: null },
      data: { lastSignTime: new Date().toISOString() },
    });
  }

  /**
   * One `user.signin-failed` row per failed attempt, plus `user.lockout` when the attempt locked
   * the account. Rows belong to the targeted account when it exists; attempts on an address
   * nobody registered go to 'anonymous' and carry only a SHA-256 of the lowercased email, never
   * the address itself. Never throws: the caller is failing the sign-in with its own error.
   */
  async recordSigninFailure(failure: ISigninFailure): Promise<void> {
    try {
      const user = await this.getUserByEmail(failure.email);
      const actorId = user?.id ?? 'anonymous';
      const identity = user
        ? {}
        : {
            emailHash: createHash('sha256')
              .update(failure.email.trim().toLowerCase())
              .digest('hex'),
          };
      const attempts = failure.attempts == null ? {} : { attempts: failure.attempts };
      await this.audit.emitAtomic({
        action: 'user.signin-failed',
        resourceId: actorId,
        userId: actorId,
        params: {
          reason: failure.reason ?? resolveSigninFailedReason(user, failure.method),
          method: failure.method,
          ...attempts,
          ...identity,
        },
      });
      if (failure.lockoutMinutes != null) {
        await this.audit.emitAtomic({
          action: 'user.lockout',
          resourceId: actorId,
          userId: actorId,
          params: { lockoutMinutes: failure.lockoutMinutes, ...attempts, ...identity },
        });
      }
    } catch (err) {
      this.logger.error(`sign-in failure audit failed: ${(err as Error)?.message ?? err}`);
    }
  }

  async getUserInfoList(userIds: string[]) {
    const userList = await this.prismaService.user.findMany({
      where: {
        id: { in: userIds },
      },
      select: {
        id: true,
        name: true,
        email: true,
        avatar: true,
      },
    });
    return userList.map((user) => {
      const { avatar } = user;
      return {
        ...user,
        avatar: avatar && getPublicFullStorageUrl(avatar),
      };
    });
  }

  async createSystemUser({
    id = generateUserId(),
    email,
    name,
    avatar,
  }: {
    id?: string;
    email: string;
    name: string;
    avatar?: string;
  }) {
    return this.prismaService.$tx(async () => {
      if (!avatar) {
        avatar = await this.generateDefaultAvatar(id);
      }
      return this.prismaService.txClient().user.create({
        data: {
          id,
          email,
          name,
          avatar,
          isSystem: true,
        },
      });
    });
  }
}
