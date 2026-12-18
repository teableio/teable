/**
 * `X-Teable-Client: <name>/<version>` identifies first-party non-browser clients (the
 * mobile app sends `mobile/<app version>` on every request). Browsers never send it, so it
 * is a cleaner signal than the user agent for logs, audit rows and sessions.
 *
 * On its OAuth requests the CLI appends the AI agent that runs it, `cli/<version>; host=<agent>`
 * (e.g. `host=claude-code`), so a CLI sign-in can be attributed to the agent behind it.
 */
export interface IClientHeader {
  name: string;
  version: string;
  host?: string;
}

const CLIENT_HEADER_RE =
  /^([a-z][a-z0-9-]{0,31})\/([0-9A-Za-z.+-]{1,32})(?:;\s*host=([a-z0-9][a-z0-9-]{0,31}))?$/;

export const parseClientHeader = (
  value: string | string[] | undefined
): IClientHeader | undefined => {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  const match = raw ? CLIENT_HEADER_RE.exec(raw) : null;
  if (!match) return undefined;
  const [, name, version, host] = match;
  return host ? { name, version, host } : { name, version };
};

/** Canonical `name/version[; host=agent]` string, or undefined for missing / malformed headers. */
export const formatClientHeader = (value: string | string[] | undefined): string | undefined => {
  const parsed = parseClientHeader(value);
  if (!parsed) return undefined;
  const { name, version, host } = parsed;
  return host ? `${name}/${version}; host=${host}` : `${name}/${version}`;
};
