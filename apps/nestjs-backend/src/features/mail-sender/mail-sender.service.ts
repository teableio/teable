/* eslint-disable sonarjs/no-duplicate-string */
import { createHash } from 'node:crypto';
import type { OnModuleDestroy } from '@nestjs/common';
import { Injectable, Logger } from '@nestjs/common';
import { MailerService } from '@nestjs-modules/mailer';
import { HttpErrorCode } from '@teable/core';
import type { IMailTransportConfig } from '@teable/openapi';
import {
  MailType,
  CollaboratorType,
  SettingKey,
  MailTransporterType,
  EmailVerifyCodeType,
} from '@teable/openapi';
import { escape, isString } from 'lodash';
import { LRUCache } from 'lru-cache';
import ms from 'ms';
import { I18nService } from 'nestjs-i18n';
import type { Transporter } from 'nodemailer';
import { createTransport } from 'nodemailer';
import { CacheService } from '../../cache/cache.service';
import { BaseConfig, IBaseConfig } from '../../configs/base.config';
import { IMailConfig, MailConfig } from '../../configs/mail.config';
import { CustomHttpException } from '../../custom.exception';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events } from '../../event-emitter/events';
import type { I18nTranslations } from '../../types/i18n.generated';
import { SettingOpenApiService } from '../setting/open-api/setting-open-api.service';
import { toMailDeliveryException } from './mail-delivery-error';
import { buildEmailFrom, truncateMailName, type ISendMailOptions } from './mail-helpers';
import { pinCallerMailServer } from './mail-server-host';

/** A transport whose host may be the checked address of a named server, kept in `servername`. */
type IConnectableTransportConfig = IMailTransportConfig & { servername?: string };

interface IPooledTransporter {
  transporter: Transporter;
  pendingSends: number;
  evicted: boolean;
}

@Injectable()
export class MailSenderService implements OnModuleDestroy {
  private readonly logger = new Logger(MailSenderService.name);
  private readonly defaultTransportConfig: IMailTransportConfig;
  private readonly isMailConfigured: boolean;
  private destroyed = false;
  // Connection pool per SMTP config: transporter objects hold live sockets, so this
  // must live in process memory (not in the shared cache service)
  private readonly transporterCache = new LRUCache<string, IPooledTransporter>({
    max: 200,
    ttl: ms('30m'),
    updateAgeOnGet: true,
    // Closing a nodemailer pool rejects its queued sends, so busy entries are
    // only marked here; the last send's finally closes them once drained
    dispose: (entry) => {
      entry.evicted = true;
      if (entry.pendingSends === 0) {
        entry.transporter.close();
      }
    },
  });

  constructor(
    private readonly mailService: MailerService,
    @MailConfig() private readonly mailConfig: IMailConfig,
    @BaseConfig() private readonly baseConfig: IBaseConfig,
    private readonly settingOpenApiService: SettingOpenApiService,
    private readonly eventEmitterService: EventEmitterService,
    private readonly cacheService: CacheService,
    private readonly i18n: I18nService<I18nTranslations>
  ) {
    const { host, port, secure, auth, sender, senderName, isConfigured } = this.mailConfig;
    this.isMailConfigured = isConfigured;
    this.defaultTransportConfig = {
      senderName,
      sender,
      host,
      port,
      secure,
      auth: {
        user: auth.user || '',
        pass: auth.pass || '',
      },
    };
  }

  /**
   * Log email content when mail is not configured.
   * This helps developers debug email sending without actually sending emails.
   */
  private logEmailContent(mailOptions: ISendMailOptions, from?: string): void {
    const emailInfo = {
      from: from ?? mailOptions.from,
      to: mailOptions.to,
      subject: mailOptions.subject,
      template: mailOptions.template,
      context: mailOptions.context,
      body: mailOptions.html ?? mailOptions.text,
    };

    this.logger.log(
      `[Mail Not Configured] Would send email:\n${JSON.stringify(emailInfo, null, 2)}`
    );
  }

  async checkSendMailRateLimit<T>(
    options: { email: string; rateLimitKey: string; rateLimit: number },
    fn: () => Promise<T>
  ) {
    const { email, rateLimitKey: _rateLimitKey, rateLimit: _rateLimit } = options;
    // If rate limit is 0, skip rate limiting entirely
    if (_rateLimit <= 0) {
      return await fn();
    }
    const rateLimit = Math.max(_rateLimit - 2, 1); // 2 seconds for network latency
    const rateLimitKey = `send-mail-rate-limit:${_rateLimitKey}:${email}` as const;
    // Reserve the cooldown before sending: writing it only after delivery let
    // every concurrent request for the same email reach the mailer.
    const reserved = await this.cacheService.setnx(rateLimitKey, true, rateLimit);
    if (!reserved) {
      throw new CustomHttpException(
        `Reached the rate limit of sending mail, please try again after ${rateLimit} seconds`,
        HttpErrorCode.TOO_MANY_REQUESTS,
        {
          seconds: _rateLimit,
        }
      );
    }
    try {
      return await fn();
    } catch (error) {
      // Nothing was sent (unknown email, mailer failure): let the caller retry at once.
      await this.cacheService.del(rateLimitKey);
      throw error;
    }
  }

  // https://nodemailer.com/smtp#connection-options
  async createTransporter(config: IConnectableTransportConfig) {
    const { connectionTimeout, greetingTimeout, dnsTimeout } = this.mailConfig;
    // Sonar S5332: STARTTLS/TLS comes from the SMTP config: the instance setting, or the custom SMTP a base
    // editor or automation supplies for its own mail server; the owner of that server decides its TLS mode
    const transporter = /* NOSONAR typescript:S5332 */ createTransport({
      ...config,
      pool: true,
      connectionTimeout,
      greetingTimeout,
      dnsTimeout,
    });
    const templateAdapter = this.mailService['templateAdapter'];
    this.mailService['initTemplateAdapter'](templateAdapter, transporter);
    return transporter;
  }

  private getTransporterCacheKey(config: IConnectableTransportConfig): string {
    // Only connection-level fields: sender/senderName don't affect the SMTP session
    const { host, port, secure, auth, servername } = config;
    return createHash('sha256')
      .update(JSON.stringify([host, port, secure, auth?.user, auth?.pass, servername]))
      .digest('hex');
  }

  private async acquirePooledTransporter(
    config: IConnectableTransportConfig
  ): Promise<IPooledTransporter> {
    const key = this.getTransporterCacheKey(config);
    let entry = this.transporterCache.get(key);
    if (!entry) {
      // Don't log the key: it hashes the password, so even a prefix is an
      // offline-testable verifier
      this.logger.debug(
        `Transporter cache miss (host=${config.host}, size=${this.transporterCache.size})`
      );
      const created = await this.createTransporter(config);
      // A concurrent request may have populated the same key while we created ours;
      // reuse theirs so set() does not dispose (close) a transporter that is mid-send
      const raced = this.transporterCache.get(key);
      if (raced) {
        created.close();
        entry = raced;
      } else if (this.destroyed) {
        entry = { transporter: created, pendingSends: 0, evicted: true };
      } else {
        entry = { transporter: created, pendingSends: 0, evicted: false };
        this.transporterCache.set(key, entry);
      }
    }
    // Same sync block as the get/set above: an await here would let LRU
    // eviction close this entry while it still looks idle
    entry.pendingSends++;
    return entry;
  }

  onModuleDestroy() {
    this.destroyed = true;
    this.transporterCache.clear();
  }

  /**
   * Check if a transport config is valid (has required SMTP settings)
   */
  private isTransportConfigValid(config: IMailTransportConfig): boolean {
    return Boolean(config.host && config.auth?.user && config.auth?.pass);
  }

  async sendMailByConfig(mailOptions: ISendMailOptions, config: IConnectableTransportConfig) {
    // Check if the provided config is valid (could be from env vars or backend settings)
    if (!this.isTransportConfigValid(config)) {
      const from =
        mailOptions.from ??
        buildEmailFrom(config.sender, mailOptions.senderName ?? config.senderName);
      this.logEmailContent(mailOptions, from as string);
      return { messageId: 'mock-message-id-not-configured' };
    }

    const from =
      mailOptions.from ??
      buildEmailFrom(config.sender, mailOptions.senderName ?? config.senderName);
    const entry = await this.acquirePooledTransporter(config);
    try {
      return await entry.transporter.sendMail({ ...mailOptions, from });
    } finally {
      entry.pendingSends--;
      if (entry.evicted && entry.pendingSends === 0) {
        entry.transporter.close();
      }
    }
  }

  /** A caller's SMTP host is checked and pinned to its resolved address (pinCallerMailServer). */
  private async resolveTransportConfig(
    config: IMailTransportConfig,
    operatorTransport?: boolean
  ): Promise<IConnectableTransportConfig> {
    if (operatorTransport || !this.isTransportConfigValid(config)) return config;
    const { host, servername } = await pinCallerMailServer(config.host, config.port);
    return servername ? { ...config, host, servername } : { ...config, host };
  }

  async getTransportConfigByName(name?: MailTransporterType) {
    const setting = await this.settingOpenApiService.getSetting([
      SettingKey.NOTIFY_MAIL_TRANSPORT_CONFIG,
      SettingKey.AUTOMATION_MAIL_TRANSPORT_CONFIG,
    ]);
    const defaultConfig = this.defaultTransportConfig;
    const notifyConfig = setting[SettingKey.NOTIFY_MAIL_TRANSPORT_CONFIG];
    const automationConfig = setting[SettingKey.AUTOMATION_MAIL_TRANSPORT_CONFIG];

    const notifyTransport = notifyConfig || defaultConfig;
    const automationTransport = automationConfig || notifyTransport || defaultConfig;

    let config = defaultConfig;
    if (name === MailTransporterType.Automation) {
      config = automationTransport;
    } else if (name === MailTransporterType.Notify) {
      config = notifyTransport;
    }

    return config;
  }

  async notifyMergeOptions(
    list: ISendMailOptions & { mailType: MailType }[],
    brandName: string,
    brandLogo: string
  ) {
    return {
      subject: this.i18n.t('common.email.templates.notify.subject', {
        args: { brandName },
      }),
      template: 'normal',
      context: {
        partialBody: 'notify-merge-body',
        brandName,
        brandLogo,
        list: list.map((item) => ({
          ...item,
          mailType: item.mailType,
        })),
      },
    };
  }

  async sendMailByTransporterName(
    mailOptions: ISendMailOptions,
    transporterName?: MailTransporterType,
    type?: MailType
  ) {
    // Only a mail that names its merge group is merged; the rest go out as they are.
    if (
      mailOptions.mergeGroup &&
      transporterName === MailTransporterType.Notify &&
      isString(mailOptions.to)
    ) {
      this.eventEmitterService.emit(Events.NOTIFY_MAIL_MERGE, {
        payload: { ...mailOptions, mailType: type },
      });
      return true;
    }
    const config = await this.getTransportConfigByName(transporterName);
    return await this.sendMailByConfig(mailOptions, config);
  }

  async sendMail(
    mailOptions: ISendMailOptions,
    extra?: {
      shouldThrow?: boolean;
      type?: MailType;
      transportConfig?: IMailTransportConfig;
      /**
       * The transport comes from the instance's own settings, which only an admin writes, so
       * its host is used as is. Any other transportConfig is a caller's, and its host is checked.
       */
      operatorTransport?: boolean;
      transporterName?: MailTransporterType;
    }
  ): Promise<boolean> {
    const { type, transportConfig, transporterName, operatorTransport } = extra || {};

    let sender: Promise<boolean>;
    if (transportConfig) {
      // Explicit transport config provided - sendMailByConfig will validate it
      sender = this.resolveTransportConfig(transportConfig, operatorTransport)
        .then((config) => this.sendMailByConfig(mailOptions, config))
        .then(() => true)
        .catch((reason) => {
          throw toMailDeliveryException(reason, transportConfig) ?? reason;
        });
    } else if (transporterName) {
      // Named transporter - may have config from backend settings, sendMailByTransporterName will validate
      sender = this.sendMailByTransporterName(mailOptions, transporterName, type).then(() => true);
    } else {
      // No custom config - use default mailer service
      // If env vars not configured, log the email instead
      if (!this.isMailConfigured) {
        const from =
          mailOptions.from ??
          buildEmailFrom(
            this.mailConfig.sender,
            mailOptions.senderName ?? this.mailConfig.senderName
          );
        this.logEmailContent(mailOptions, from as string);
        return true;
      }

      const from =
        mailOptions.from ??
        buildEmailFrom(
          this.mailConfig.sender,
          mailOptions.senderName ?? this.mailConfig.senderName
        );

      sender = this.mailService.sendMail({ ...mailOptions, from }).then(() => true);
    }

    if (extra?.shouldThrow) {
      return sender;
    }

    return sender.catch((reason) => {
      if (reason) {
        console.error(reason);
        this.logger.error(`Mail sending failed: ${reason.message}`, reason.stack);
      }
      return false;
    });
  }

  generateInviteUrl(invitationId: string, invitationCode: string) {
    return `${this.mailConfig.origin}/invite?invitationId=${invitationId}&invitationCode=${invitationCode}`;
  }

  async inviteEmailOptions(info: {
    name: string;
    email: string;
    resourceName: string;
    resourceType: CollaboratorType;
    inviteUrl: string;
  }) {
    const { name, email, inviteUrl, resourceName, resourceType } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    const resourceAlias = resourceType === CollaboratorType.Space ? 'Space' : 'Project';
    const { userNameMaxLength, spaceNameMaxLength } = this.mailConfig.invite;

    return {
      subject: this.i18n.t('common.email.templates.invite.subject', {
        args: {
          name: truncateMailName(name, userNameMaxLength),
          email,
          resourceAlias,
          resourceName: truncateMailName(resourceName, spaceNameMaxLength),
          brandName,
        },
      }),
      template: 'normal',
      context: {
        name,
        email,
        resourceName,
        resourceAlias,
        inviteUrl,
        partialBody: 'invite',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.invite.title'),
        // the partial renders the message unescaped to keep the template's own
        // markup, so the user-controlled values must not carry markup of their own
        message: this.i18n.t('common.email.templates.invite.message', {
          args: {
            name: escape(name),
            email: escape(email),
            resourceAlias,
            resourceName: escape(resourceName),
          },
        }),
        buttonText: this.i18n.t('common.email.templates.invite.buttonText'),
      },
    };
  }

  async collaboratorCellTagEmailOptions(info: {
    notifyId: string;
    fromUserName: string;
    refRecord: {
      baseId: string;
      tableId: string;
      tableName: string;
      fieldName: string;
      recordIds: string[];
      recordTitles: { id: string; title: string }[];
    };
  }) {
    const {
      notifyId,
      fromUserName,
      refRecord: { baseId, tableId, fieldName, tableName, recordIds, recordTitles },
    } = info;
    let subject, title, buttonText, moreText, partialBody;
    const refLength = recordIds.length;

    const viewRecordUrlPrefix = `${this.mailConfig.origin}/base/${baseId}/table/${tableId}`;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    if (refLength <= 1) {
      subject = this.i18n.t('common.email.templates.collaboratorCellTag.subject', {
        args: { fromUserName, fieldName, tableName },
      });
      // title lands in an unescaped template slot; the subject is plain text
      title = this.i18n.t('common.email.templates.collaboratorCellTag.title', {
        args: {
          fromUserName: escape(fromUserName),
          fieldName: escape(fieldName),
          tableName: escape(tableName),
        },
      });
      buttonText = this.i18n.t('common.email.templates.collaboratorCellTag.buttonText');
      partialBody = 'collaborator-cell-tag';
    } else {
      subject = this.i18n.t('common.email.templates.collaboratorMultiRowTag.subject', {
        args: { fromUserName, refLength, tableName },
      });
      title = this.i18n.t('common.email.templates.collaboratorMultiRowTag.title', {
        args: { fromUserName: escape(fromUserName), refLength, tableName: escape(tableName) },
      });
      buttonText = this.i18n.t('common.email.templates.collaboratorMultiRowTag.buttonText');
      if (refLength > recordTitles.length) {
        moreText = this.i18n.t('common.email.templates.collaboratorMultiRowTag.more', {
          args: { remaining: refLength - recordTitles.length },
        });
      }
      partialBody = 'collaborator-multi-row-tag';
    }

    return {
      notifyMessage: subject,
      subject: `${subject} - ${brandName}`,
      template: 'normal',
      context: {
        notifyId,
        fromUserName,
        refLength,
        tableName,
        fieldName,
        recordIds,
        recordTitles: recordTitles.map((r) => {
          return {
            ...r,
            title: r.title || this.i18n.t('sdk.common.unnamedRecord'),
          };
        }),
        viewRecordUrlPrefix,
        partialBody,
        brandName,
        brandLogo,
        title,
        buttonText,
        moreText,
      },
    };
  }

  async htmlEmailOptions(info: {
    to: string;
    title: string;
    message: string;
    buttonUrl: string;
    buttonText: string;
  }) {
    const { title, message } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      notifyMessage: message,
      subject: `${title} - ${brandName}`,
      template: 'normal',
      context: {
        partialBody: 'html-body',
        brandName,
        brandLogo,
        ...info,
      },
    };
  }

  async commonEmailOptions(info: {
    to: string;
    title: string;
    message: string;
    buttonUrl: string;
    buttonText: string;
  }) {
    const { title, message } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      notifyMessage: message,
      subject: `${title} - ${brandName}`,
      template: 'normal',
      context: {
        partialBody: 'common-body',
        brandName,
        brandLogo,
        ...info,
      },
    };
  }

  async sendTestEmailOptions(info: { message?: string }) {
    const { message } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t('common.email.templates.test.subject', {
        args: { brandName },
      }),
      template: 'normal',
      context: {
        partialBody: 'html-body',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.test.title'),
        message: message || this.i18n.t('common.email.templates.test.message'),
      },
    };
  }

  async waitlistInviteEmailOptions(info: {
    code: string;
    times: number;
    name: string;
    email: string;
    waitlistInviteUrl: string;
  }) {
    const { code, times, name, email, waitlistInviteUrl } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t('common.email.templates.waitlistInvite.subject', {
        args: { name, email, brandName },
      }),
      template: 'normal',
      context: {
        ...info,
        partialBody: 'common-body',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.waitlistInvite.title'),
        message: this.i18n.t('common.email.templates.waitlistInvite.message', {
          args: { brandName, code, times },
        }),
        buttonText: this.i18n.t('common.email.templates.waitlistInvite.buttonText'),
        buttonUrl: waitlistInviteUrl,
      },
    };
  }

  async resetPasswordEmailOptions(info: { name: string; email: string; resetPasswordUrl: string }) {
    const { resetPasswordUrl } = info;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();

    return {
      subject: this.i18n.t('common.email.templates.resetPassword.subject', {
        args: {
          brandName,
        },
      }),
      template: 'normal',
      context: {
        partialBody: 'reset-password',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.resetPassword.title'),
        message: this.i18n.t('common.email.templates.resetPassword.message'),
        buttonText: this.i18n.t('common.email.templates.resetPassword.buttonText'),
        buttonUrl: resetPasswordUrl,
      },
    };
  }

  async sendEmailVerifyCodeEmailOptions(
    payload:
      | {
          code: string;
          expiresIn: string;
          type:
            | EmailVerifyCodeType.Signup
            | EmailVerifyCodeType.Signin
            | EmailVerifyCodeType.ChangeEmail;
        }
      | {
          domain: string;
          name: string;
          code: string;
          expiresIn: string;
          type: EmailVerifyCodeType.DomainVerification;
        }
  ) {
    const { type, code, expiresIn } = payload;
    if (this.baseConfig.enableEmailCodeConsole) {
      this.logger.log(`${type} Verification code: ${code} expiresIn ${expiresIn}`);
    }
    switch (type) {
      case EmailVerifyCodeType.Signup:
        return this.sendSignupVerificationEmailOptions(payload);
      case EmailVerifyCodeType.Signin:
        return this.sendSigninVerificationEmailOptions(payload);
      case EmailVerifyCodeType.ChangeEmail:
        return this.sendChangeEmailCodeEmailOptions(payload);
      case EmailVerifyCodeType.DomainVerification:
        return this.sendDomainVerificationEmailOptions(payload);
    }
  }

  private async sendSignupVerificationEmailOptions(payload: { code: string; expiresIn: string }) {
    const { code, expiresIn } = payload;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t('common.email.templates.emailVerifyCode.signupVerification.subject', {
        args: {
          brandName,
        },
      }),
      template: 'normal',
      context: {
        partialBody: 'email-verify-code',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.emailVerifyCode.signupVerification.title'),
        message: this.i18n.t('common.email.templates.emailVerifyCode.signupVerification.message', {
          args: {
            code,
            expiresIn: Number.parseInt(expiresIn),
          },
        }),
      },
    };
  }

  private async sendSigninVerificationEmailOptions(payload: { code: string; expiresIn: string }) {
    const { code, expiresIn } = payload;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t('common.email.templates.emailVerifyCode.signinVerification.subject', {
        args: {
          brandName,
        },
      }),
      template: 'normal',
      context: {
        partialBody: 'email-verify-code',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.emailVerifyCode.signinVerification.title'),
        message: this.i18n.t('common.email.templates.emailVerifyCode.signinVerification.message', {
          args: {
            code,
            expiresIn: Number.parseInt(expiresIn),
          },
        }),
      },
    };
  }

  private async sendChangeEmailCodeEmailOptions(payload: { code: string; expiresIn: string }) {
    const { code, expiresIn } = payload;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t(
        'common.email.templates.emailVerifyCode.changeEmailVerification.subject',
        {
          args: { brandName },
        }
      ),
      template: 'normal',
      context: {
        partialBody: 'email-verify-code',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.emailVerifyCode.changeEmailVerification.title'),
        message: this.i18n.t(
          'common.email.templates.emailVerifyCode.changeEmailVerification.message',
          {
            args: {
              code,
              expiresIn: Number.parseInt(expiresIn),
            },
          }
        ),
      },
    };
  }

  private async sendDomainVerificationEmailOptions(payload: {
    domain: string;
    name: string;
    code: string;
    expiresIn: string;
  }) {
    const { domain, name, code, expiresIn } = payload;
    const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
    return {
      subject: this.i18n.t('common.email.templates.emailVerifyCode.domainVerification.subject', {
        args: {
          brandName,
        },
      }),
      template: 'normal',
      context: {
        partialBody: 'email-verify-code',
        brandName,
        brandLogo,
        title: this.i18n.t('common.email.templates.emailVerifyCode.domainVerification.title', {
          args: { domain: escape(domain), name: escape(name) },
        }),
        message: this.i18n.t('common.email.templates.emailVerifyCode.domainVerification.message', {
          args: {
            code,
            expiresIn: Number.parseInt(expiresIn),
          },
        }),
      },
    };
  }
}
