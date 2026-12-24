import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { SHARE_PASSWORD_RECORD_PREFIX } from '@teable/core';
import type { TeableJwtService } from '../features/auth/jwt/teable-jwt.service';

type IShareHmac = Pick<TeableJwtService, 'hmac' | 'hmacs' | 'matchesHmac'>;

const SHARE_PASSWORD_HMAC_PURPOSE = 'share-password';
const LEGACY_COOKIE_HMAC_PURPOSE = 'share-password-legacy-cookie';

const hashInput = (shareId: string, password: string) => `${shareId}:${password}`;

/**
 * Share-password cookies are JWTs, and a JWT is signed, not encrypted: the
 * browser (and anything able to read the cookie) sees its payload. The cookie
 * therefore carries a hash bound to the share rather than the plaintext
 * password, so a password change still invalidates every cookie issued under
 * the old one. The hash is an HMAC keyed by the instance JWT secret: an
 * unkeyed hash of a short password can be brute-forced from a leaked cookie.
 */
export const hashSharePassword = (jwtService: IShareHmac, shareId: string, password: string) =>
  jwtService.hmac(SHARE_PASSWORD_HMAC_PURPOSE, hashInput(shareId, password));

/**
 * The unkeyed hash that tokens issued before the HMAC carry. Still accepted so
 * that visitors who unlocked a share before the upgrade are not asked again,
 * until every such token has expired: base-share tokens live 7 days, view-share
 * tokens BACKEND_JWT_EXPIRES_IN (20 days by default). View-share tokens are also
 * returned in the response body of the view auth endpoints, so non-browser
 * callers can hold them past the 7-day cookie lifetime.
 * TODO: remove once max(7 days, BACKEND_JWT_EXPIRES_IN) has passed since release.
 */
const legacySharePasswordHash = (shareId: string, password: string) =>
  createHash('sha256').update(hashInput(shareId, password)).digest('hex');

const sameHash = (expected: string, given: string) => {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * A share password is stored as the plain text or, hashed, as a record:
 *
 *   hashed-share-password:v1:<log2 N>,<r>,<p>:<salt>:<key>:<cookie hash>[,<cookie hash>...]
 *
 * `key` is the scrypt key of the whole password under `salt` (base64url, 16 and 32 bytes). It checks
 * a typed password and depends on no instance secret, so it outlives a rotation. It cannot check a
 * cookie, whose hash is of another kind: the hashes a cookie may carry are listed after it, the
 * first being the one new cookies get. A password hashed after visitors unlocked the share lists the
 * hashes their cookies already carry, so they are not asked again. The unkeyed one among those is
 * listed as an HMAC, being easy to brute-force as it is.
 *
 * A record starts with the prefix and a version (`v1:`). A stored value that starts with the prefix
 * alone was typed by someone before the prefix was reserved (`newSharePasswordSchema` refuses it
 * since), so it stays plain text. A record that does not parse in full, or of a version this one
 * cannot read, matches nothing.
 *
 * New passwords are stored as records. One stored as plain text before stays that way, and goes on
 * working, until its share settings are saved again. Versions before the one that reads records
 * refuse such a password, so a rollback past it needs the shares' passwords set again.
 */
const RECORD_VERSION = /^v\d+:/;
const V1_RECORD =
  /^v1:(\d{2}),(\d{1,2}),(\d):([\w-]{22}):([\w-]{43}):([\da-f]{64}(?:,[\da-f]{64})*)$/;
const COOKIE_HASH = /^[\da-f]{64}$/;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
/** The scrypt cost new records get: 32 MiB and tens of milliseconds a check. */
const SCRYPT_COST = { log2N: 15, r: 8, p: 1 };
/** The most memory a stored record may ask a check for. */
const SCRYPT_MAX_MEMORY = 128 * 1024 * 1024;

type IScryptCost = typeof SCRYPT_COST;

type IStoredSharePassword =
  | { readonly form: 'plain' }
  | {
      readonly form: 'hashed';
      readonly cost: IScryptCost;
      readonly salt: Buffer;
      readonly key: Buffer;
      readonly cookieHashes: readonly string[];
    }
  | { readonly form: 'unreadable' };

const scryptMemory = ({ log2N, r }: IScryptCost) => 128 * 2 ** log2N * r;

const scryptKey = (password: string, salt: Buffer, cost: IScryptCost) =>
  new Promise<Buffer>((resolve, reject) => {
    const { log2N, r, p } = cost;
    const options = { N: 2 ** log2N, r, p, maxmem: 2 * scryptMemory(cost) };
    scrypt(password, salt, KEY_BYTES, options, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });

const parseStoredSharePassword = (stored: string): IStoredSharePassword => {
  const body = stored.startsWith(SHARE_PASSWORD_RECORD_PREFIX)
    ? stored.slice(SHARE_PASSWORD_RECORD_PREFIX.length)
    : undefined;
  if (body === undefined || !RECORD_VERSION.test(body)) return { form: 'plain' };
  const match = V1_RECORD.exec(body);
  if (!match) return { form: 'unreadable' };
  const [, log2N, r, p, salt, key, cookieHashes] = match;
  const cost = { log2N: Number(log2N), r: Number(r), p: Number(p) };
  if (
    cost.log2N < 14 ||
    cost.r < 1 ||
    cost.p < 1 ||
    cost.p > 4 ||
    scryptMemory(cost) > SCRYPT_MAX_MEMORY
  ) {
    return { form: 'unreadable' };
  }
  return {
    form: 'hashed',
    cost,
    salt: Buffer.from(salt, 'base64url'),
    key: Buffer.from(key, 'base64url'),
    cookieHashes: cookieHashes.split(','),
  };
};

/** Whether a stored value is a record, readable or not, rather than plain text. */
export const isSharePasswordRecord = (stored: string): boolean =>
  parseStoredSharePassword(stored).form !== 'plain';

/**
 * The record of a password. `cookieHashes` are the hashes the cookies of visitors who typed it may
 * carry (see above), the one new cookies are to get first.
 */
export const encodeSharePasswordRecord = async (
  password: string,
  cookieHashes: readonly string[]
): Promise<string> => {
  if (!cookieHashes.length || !cookieHashes.every((hash) => COOKIE_HASH.test(hash))) {
    throw new Error('A share password record needs the cookie hashes, as lowercase hex SHA-256');
  }
  const salt = randomBytes(SALT_BYTES);
  const key = await scryptKey(password, salt, SCRYPT_COST);
  const { log2N, r, p } = SCRYPT_COST;
  const record = `${SHARE_PASSWORD_RECORD_PREFIX}v1:${log2N},${r},${p}:${salt.toString('base64url')}:${key.toString('base64url')}:${cookieHashes.join(',')}`;
  if (parseStoredSharePassword(record).form !== 'hashed') {
    throw new Error('Wrote a share password record that does not read back');
  }
  return record;
};

/**
 * The record of a password being set. No visitor has typed it yet, so its cookies can carry a value
 * of their own: it says nothing about the password, and no cookie of an earlier one matches it.
 */
export const encodeNewSharePassword = (password: string): Promise<string> =>
  encodeSharePasswordRecord(password, [randomBytes(KEY_BYTES).toString('hex')]);

/**
 * The record of a password stored as plain text so far. It lists every hash a cookie issued under
 * it may carry, so that visitors who already entered it are not asked again. Without a share id
 * there is no link, and so no such cookie.
 */
export const encodeUsedSharePassword = (
  jwtService: IShareHmac,
  shareId: string | null,
  password: string
): Promise<string> =>
  shareId === null
    ? encodeNewSharePassword(password)
    : encodeSharePasswordRecord(password, [
        ...jwtService.hmacs(SHARE_PASSWORD_HMAC_PURPOSE, hashInput(shareId, password)),
        jwtService.hmac(LEGACY_COOKIE_HMAC_PURPOSE, legacySharePasswordHash(shareId, password)),
      ]);

/**
 * What to store when `typed` is set over `stored`. The same password again keeps the visitors who
 * already entered it: a record stays as it is, plain text becomes one that knows their cookies.
 */
export const nextStoredSharePassword = async (
  jwtService: IShareHmac,
  shareId: string,
  stored: string | null,
  typed: string
): Promise<string> => {
  if (!stored || !(await verifySharePassword(stored, typed))) return encodeNewSharePassword(typed);
  return isSharePasswordRecord(stored)
    ? stored
    : encodeUsedSharePassword(jwtService, shareId, stored);
};

/** Whether a visitor typed the stored password. */
export const verifySharePassword = async (stored: string, typed: unknown): Promise<boolean> => {
  if (typeof typed !== 'string') return false;
  const parsed = parseStoredSharePassword(stored);
  switch (parsed.form) {
    case 'plain':
      return typed === stored;
    case 'hashed':
      return timingSafeEqual(await scryptKey(typed, parsed.salt, parsed.cost), parsed.key);
    case 'unreadable':
      return false;
  }
};

/**
 * The hash the cookie of a visitor who typed the stored password carries. Asked only once
 * `verifySharePassword` accepted the password, which it never does for an unreadable record.
 */
export const sharePasswordCookieHash = (
  jwtService: IShareHmac,
  shareId: string,
  stored: string
): string => {
  const parsed = parseStoredSharePassword(stored);
  switch (parsed.form) {
    case 'plain':
      return hashSharePassword(jwtService, shareId, stored);
    case 'hashed':
      return parsed.cookieHashes[0];
    case 'unreadable':
      throw new Error('An unreadable share password record has no cookie hash');
  }
};

/**
 * Whether a token's hash matches the stored password. Under a plain-text one: keyed by any listed
 * JWT secret, so a planned secret rotation keeps tokens valid, or in the legacy unkeyed form.
 */
export const sharePasswordHashMatches = (
  jwtService: IShareHmac,
  shareId: string,
  stored: string,
  pwHash: unknown
): boolean => {
  if (typeof pwHash !== 'string') return false;
  const parsed = parseStoredSharePassword(stored);
  switch (parsed.form) {
    case 'plain':
      return (
        jwtService.matchesHmac(SHARE_PASSWORD_HMAC_PURPOSE, hashInput(shareId, stored), pwHash) ||
        sameHash(legacySharePasswordHash(shareId, stored), pwHash)
      );
    case 'hashed':
      return parsed.cookieHashes.some(
        (hash) =>
          sameHash(hash, pwHash) || jwtService.matchesHmac(LEGACY_COOKIE_HMAC_PURPOSE, pwHash, hash)
      );
    case 'unreadable':
      return false;
  }
};
