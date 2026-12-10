import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { MailTransporterType, MailType } from '@teable/openapi';
import { omit } from 'lodash';
import ms from 'ms';
import { Events } from '../../../event-emitter/events';
import { CoalesceMode, CoalesceService } from '../../coalesce/coalesce.service';
import { SettingOpenApiService } from '../../setting/open-api/setting-open-api.service';
import { MailMergeGroup, type ISendMailOptions } from '../mail-helpers';
import { MailSenderService } from '../mail-sender.service';

// Only a mail that names its group is handed here (MailSenderService.sendMailByTransporterName)
type IMailSenderMergePayload = Omit<ISendMailOptions, 'to' | 'mergeGroup'> & {
  mailType: MailType;
  to: string;
  mergeGroup: MailMergeGroup;
};

/** How long a group's window stays open after the mail that opened it went out at once. */
const MERGE_GROUP_WINDOW_MS: Record<MailMergeGroup, number> = {
  [MailMergeGroup.Default]: ms('1m'),
  [MailMergeGroup.FailureAlert]: ms('1h'),
};

const mergeScope = (group: MailMergeGroup) => `mail-merge:${group}`;

// The connection broke or timed out once connected, with no reply refusing the mail: the server
// may have taken it. A reply code, a failure to connect, auth, DNS or TLS means it did not.
const UNCONFIRMED_SEND_CODES = new Set(['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'EPROTOCOL']);

const mayHaveBeenSent = (error: unknown) => {
  const { code, responseCode, command } = (error ?? {}) as {
    code?: unknown;
    responseCode?: unknown;
    command?: unknown;
  };
  return (
    responseCode === undefined &&
    command !== 'CONN' &&
    typeof code === 'string' &&
    UNCONFIRMED_SEND_CODES.has(code)
  );
};

/**
 * Merges notify mails per recipient and group, on a fixed window: the first mail goes out at
 * once, the rest arrive as one mail once the window closes.
 */
@Injectable()
export class MailSenderMergeService {
  private readonly logger = new Logger(MailSenderMergeService.name);

  constructor(
    private readonly mailSenderService: MailSenderService,
    private readonly settingOpenApiService: SettingOpenApiService,
    private readonly coalesceService: CoalesceService
  ) {
    for (const group of Object.values(MailMergeGroup)) {
      this.coalesceService.onFlush<IMailSenderMergePayload>(
        mergeScope(group),
        (to, list, flushId) => this.deliver(to, list, flushId)
      );
    }
  }

  // Reached by event: MailSenderService hands a mail here without depending on this service
  @OnEvent(Events.NOTIFY_MAIL_MERGE)
  async onNotifyMailMerge(event: { payload: IMailSenderMergePayload }) {
    const { payload } = event;
    const group = payload.mergeGroup;
    try {
      const opened = await this.coalesceService.add(mergeScope(group), payload.to, payload, {
        mode: CoalesceMode.Fixed,
        windowMs: MERGE_GROUP_WINDOW_MS[group],
      });
      if (opened) {
        await this.send(payload);
      }
    } catch (error) {
      this.logger.error(`notify mail to merge group ${group} not sent: ${String(error)}`);
    }
  }

  private async deliver(to: string, list: IMailSenderMergePayload[], flushId: string) {
    let mail: ISendMailOptions = list[0];
    if (list.length > 1) {
      const { brandName, brandLogo } = await this.settingOpenApiService.getServerBrand();
      const mailOptions = await this.mailSenderService.notifyMergeOptions(
        list,
        brandName,
        brandLogo
      );
      mail = { ...mailOptions, to };
    }
    // Claimed before the send, so a re-run of a flush that stopped after it does not send again
    if (!(await this.coalesceService.claimFlush(flushId))) {
      return;
    }
    try {
      await this.send(mail);
    } catch (error) {
      if (mayHaveBeenSent(error)) {
        // Not thrown: a retry could send it a second time
        this.logger.error(`merged notify mail not confirmed: ${String(error)}`);
        return;
      }
      await this.coalesceService.releaseFlush(flushId);
      throw error;
    }
  }

  /** Straight to the transport: without its merge group the mail is not merged again. */
  private async send(mail: ISendMailOptions) {
    await this.mailSenderService.sendMailByTransporterName(
      omit(mail, 'mergeGroup'),
      MailTransporterType.Notify,
      MailType.NotifyMerge
    );
  }
}
