import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { HttpErrorCode } from '@teable/core';
import { isBlockedAddress, isCloudMetadataAddress } from '@teable/v2-utils';
import { CustomHttpException } from '../../custom.exception';

/** Where to connect for a mail server a caller named, and the name to keep for TLS. */
export interface IPinnedMailServer {
  /** The checked address, or the host unchanged when no check applies. */
  host: string;
  /** The host's name, for SNI and the certificate check, once `host` is an address. */
  servername?: string;
}

// Read per call, like the AI provider guard, so env set after start-up is honoured.
const isSsrfProtectionDisabled = () => process.env.TEABLE_SSRF_PROTECTION_DISABLED === 'true';
const isCloudEdition = () => process.env.NEXT_BUILD_ENV_EDITION?.toUpperCase() === 'CLOUD';

const bareHost = (host: string) =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

const MAIL_SCHEMES = new Set(['smtp:', 'smtps:', 'imap:', 'imaps:']);

/**
 * A host the operator lists in TEABLE_SSRF_TRUSTED_ORIGINS under a mail scheme
 * (`smtp://relay.internal:25`, `imaps://mail.internal`); a port, when the entry
 * names one, has to match too. An http(s) entry trusts a web origin, not every
 * port of its host: URL drops the default port of those schemes, so it would.
 * Origins of mail schemes are opaque, so the entry is compared by host and port.
 */
const isTrustedMailHost = (host: string, port: number): boolean =>
  (process.env.TEABLE_SSRF_TRUSTED_ORIGINS?.split(',') ?? []).some((entry) => {
    try {
      const url = new URL(entry.trim());
      return (
        MAIL_SCHEMES.has(url.protocol) &&
        bareHost(url.hostname).toLowerCase() === host.toLowerCase() &&
        (!url.port || Number(url.port) === port)
      );
    } catch {
      return false;
    }
  });

const mailServerHostBlocked = (host: string) =>
  new CustomHttpException(
    `Mail server ${host} points to a private or unresolvable network address`,
    HttpErrorCode.VALIDATION_ERROR,
    {
      localization: {
        i18nKey: 'httpErrors.email.mailServerHostBlocked',
        context: { host },
      },
    }
  );

/**
 * A mail server named by a caller (the SMTP server of a base's send or an automation's
 * email action, the IMAP server of an email trigger) is tenant input, held to the rule a
 * space's AI provider URLs follow: on cloud it may only be a public address; self-hosted,
 * the private network too, but never a cloud-metadata address. The host is resolved once
 * and the caller connects to the address that was checked, keeping the name for TLS, so a
 * DNS answer that changes after the check cannot move the connection.
 * The operator's own mail settings are not held to this. TEABLE_SSRF_TRUSTED_ORIGINS and
 * TEABLE_SSRF_PROTECTION_DISABLED lift the check as they do for other outbound requests.
 */
export const pinCallerMailServer = async (
  rawHost: string,
  port: number
): Promise<IPinnedMailServer> => {
  const named = typeof rawHost === 'string' ? rawHost : '';
  const host = bareHost(named.trim()).trim();
  // Mail clients take an empty host for localhost.
  if (!host) throw mailServerHostBlocked(named);
  if (isSsrfProtectionDisabled() || isTrustedMailHost(host, port)) {
    return { host };
  }
  const isRejected = isCloudEdition() ? isBlockedAddress : isCloudMetadataAddress;
  if (isIP(host)) {
    if (isRejected(host)) throw mailServerHostBlocked(rawHost);
    return { host };
  }
  let addresses: { address: string }[];
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw mailServerHostBlocked(rawHost);
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isRejected(address))) {
    throw mailServerHostBlocked(rawHost);
  }
  // Only one address can be pinned, so take IPv4 when there is one: `localhost` and dual-stack
  // servers may list IPv6 first, which a relay listening on IPv4 only or a network without
  // IPv6 egress cannot reach.
  const pinned = addresses.find(({ address }) => isIP(address) === 4) ?? addresses[0];
  return { host: pinned.address, servername: host };
};
