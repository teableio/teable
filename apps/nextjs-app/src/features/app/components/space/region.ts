export const sites = { global: 'https://app.teable.ai', cn: 'https://app.teable.cn' } as const;
export type ISite = keyof typeof sites;

export function siteOf(origin?: string): ISite | undefined {
  if (origin === sites.global) return 'global';
  if (origin === sites.cn) return 'cn';
}

// A region change is navigation only. Never copy a draft, credentials, a redirect
// or the query of an invitation to the other origin.
export function regionUrl(region: ISite, signup: boolean) {
  return (
    sites[region] +
    (signup ? '/auth/signup?region=' + region : '/space?view=projects&createSpace=1')
  );
}

// The app home sends first-time visitors to /auth/signup?redirect=/space.
// That path carries no destination. A specific space, project or invitation does.
export function isSignupHome(query: Record<string, string | string[] | undefined>) {
  return Object.entries(query).every(([key, value]) => {
    if (key === 'region') return value === 'cn' || value === 'global';
    return key === 'redirect' && (value === '/' || value === '/space' || value === '/space/');
  });
}

export function signupSite(country?: string, timeZone?: string) {
  if (country && /^[A-Z]{2}$/.test(country) && country !== 'XX')
    return country === 'CN' ? 'cn' : 'global';
  return timeZone === 'Asia/Shanghai' || timeZone === 'Asia/Urumqi' ? 'cn' : undefined;
}

export interface ILinkedSpace {
  id: string;
  name: string;
  region: ISite;
  isPaired?: boolean;
  loginFrom?: string;
}

const pairedSpace = /^spc[A-Za-z0-9]{16}$/;
const legacySpace = /^spc[A-Za-z0-9]{10}$/;
export function spaceUrl(row: ILinkedSpace) {
  if (!pairedSpace.test(row.id) && !legacySpace.test(row.id)) return;
  if (
    row.region === 'cn' &&
    row.loginFrom &&
    pairedSpace.test(row.id) &&
    pairedSpace.test(row.loginFrom)
  ) {
    const query = new URLSearchParams({ from: row.loginFrom, to: row.id });
    return sites.cn + '/api/teable-next/china/sso/start?' + query;
  }
  if (row.region === 'cn' || row.region === 'global') {
    return sites[row.region] + '/space/' + row.id + '?view=projects';
  }
}

class TransientDirectoryError extends Error {}

export function retryDirectory(failures: number, error: unknown) {
  return failures === 0 && error instanceof TransientDirectoryError;
}

export async function otherSpaces(site: ISite, signal: AbortSignal) {
  const res = await fetch('/api/teable-next/regions/spaces', {
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  if ([502, 503, 504].includes(res.status))
    throw new TransientDirectoryError('Other spaces unavailable');
  if (!res.ok) throw new Error('Other spaces unavailable');
  const spaces: ILinkedSpace[] = await res.json();
  return spaces.flatMap((row) => {
    const href = spaceUrl(row);
    return href && row.region !== site && typeof row.name === 'string' ? [{ ...row, href }] : [];
  });
}
