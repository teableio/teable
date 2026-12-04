import { isPlainRecord } from './primitives';

export type DomainEmailSendOpts = {
  readonly to: string | ReadonlyArray<string>;
  readonly from?: string;
  readonly cc?: string | ReadonlyArray<string>;
  readonly bcc?: string | ReadonlyArray<string>;
  readonly replyTo?: string;
  readonly subject: string;
  readonly body: string;
};

export type DomainEmailSendResult = {
  readonly messageId: string;
  readonly accepted: boolean;
};

export type EmailTransportOptions = { readonly fetch?: typeof fetch };
export type EmailWebhookOptions = EmailTransportOptions & {
  readonly url: string;
  readonly secret?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly defaultFrom?: string;
};
export type EmailResendOptions = EmailTransportOptions & {
  readonly apiKey?: string;
  readonly from?: string;
  readonly baseUrl?: string;
};

export function readDomainRuntimeEnv(key: string): string | undefined {
  const proc: unknown = Reflect.get(globalThis, 'process');
  const env = isPlainRecord(proc) ? proc.env : undefined;
  const value = isPlainRecord(env) ? env[key] : undefined;
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function emailSendResult(raw: unknown): DomainEmailSendResult {
  const data = isPlainRecord(raw) && isPlainRecord(raw.data) ? raw.data : raw;
  const record = isPlainRecord(data) ? data : {};
  const id = record.messageId ?? record.message_id ?? record.id;
  return { messageId: typeof id === 'string' ? id : '', accepted: record.accepted !== false };
}

async function postDomainEmail(
  url: string,
  headers: HeadersInit,
  body: unknown,
  fetchImpl = globalThis.fetch
) {
  const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!response.ok) throw new Error('Email provider returned HTTP ' + response.status);
  const raw: unknown = await response.json().catch(() => undefined);
  return emailSendResult(raw);
}

export function sendDomainEmailToWebhook(mail: DomainEmailSendOpts, opts: EmailWebhookOptions) {
  return postDomainEmail(
    opts.url,
    {
      'content-type': 'application/json',
      ...(opts.secret ? { authorization: 'Bearer ' + opts.secret } : {}),
      ...opts.headers,
    },
    { ...mail, from: mail.from ?? opts.defaultFrom },
    opts.fetch
  );
}

export function sendDomainEmailToResend(mail: DomainEmailSendOpts, opts: EmailResendOptions) {
  const apiKey = opts.apiKey ?? readDomainRuntimeEnv('RESEND_API_KEY');
  const from =
    mail.from ??
    opts.from ??
    readDomainRuntimeEnv('TEABLE_EMAIL_FROM') ??
    readDomainRuntimeEnv('RESEND_FROM_EMAIL');
  if (!apiKey || !from)
    throw new Error(
      'Direct DomainEmailService is not configured. Resend requires an API key and sender.'
    );
  const { body, replyTo, ...fields } = mail;
  return postDomainEmail(
    (opts.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '') + '/emails',
    { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    { ...fields, from, text: body, reply_to: replyTo },
    opts.fetch
  );
}

export async function sendDomainEmailFromEnv(
  mail: DomainEmailSendOpts,
  opts: EmailTransportOptions = {}
) {
  const url = readDomainRuntimeEnv('TEABLE_EMAIL_WEBHOOK_URL');
  if (url)
    return sendDomainEmailToWebhook(mail, {
      ...opts,
      url,
      secret: readDomainRuntimeEnv('TEABLE_EMAIL_WEBHOOK_SECRET'),
      defaultFrom: readDomainRuntimeEnv('TEABLE_EMAIL_FROM'),
    });
  const apiKey = readDomainRuntimeEnv('RESEND_API_KEY');
  const from =
    readDomainRuntimeEnv('TEABLE_EMAIL_FROM') ?? readDomainRuntimeEnv('RESEND_FROM_EMAIL');
  if (apiKey && from) return sendDomainEmailToResend(mail, { ...opts, apiKey, from });
  throw new Error(
    'Direct DomainEmailService is not configured. Set TEABLE_EMAIL_WEBHOOK_URL or RESEND_API_KEY and TEABLE_EMAIL_FROM / RESEND_FROM_EMAIL.'
  );
}

export function emailIntegrationArguments(
  toolSlug: string,
  mail: DomainEmailSendOpts
): Readonly<Record<string, unknown>> {
  const { to, from, cc, bcc, replyTo, subject, body } = mail;
  const list = (value: DomainEmailSendOpts['to']) => (typeof value === 'string' ? [value] : value);
  if (toolSlug === 'GMAIL_SEND_EMAIL') {
    const [recipient, ...rest] = list(to);
    return {
      recipient_email: recipient,
      ...(rest.length ? { extra_recipients: rest } : {}),
      subject,
      body,
      ...(cc ? { cc: list(cc) } : {}),
      ...(bcc ? { bcc: list(bcc) } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
    };
  }
  if (toolSlug === 'RESEND_SEND_EMAIL')
    return { to: list(to), from, subject, text: body, cc, bcc, reply_to: replyTo };
  if (toolSlug === 'SENDGRID_SEND_EMAIL') {
    const addresses = (value: DomainEmailSendOpts['to']) => list(value).map((email) => ({ email }));
    return {
      personalizations: [
        {
          to: addresses(to),
          ...(cc ? { cc: addresses(cc) } : {}),
          ...(bcc ? { bcc: addresses(bcc) } : {}),
        },
      ],
      from: { email: from },
      subject,
      content: [{ type: 'text/plain', value: body }],
      ...(replyTo ? { reply_to: { email: replyTo } } : {}),
    };
  }
  return { to_email_address: list(to).join(','), subject, body, cc, bcc, reply_to: replyTo };
}
