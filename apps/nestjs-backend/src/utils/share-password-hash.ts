import { createHash, timingSafeEqual } from 'node:crypto';
import type { TeableJwtService } from '../features/auth/jwt/teable-jwt.service';

type IShareHmac = Pick<TeableJwtService, 'hmac' | 'matchesHmac'>;

const SHARE_PASSWORD_HMAC_PURPOSE = 'share-password';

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
 * Whether a token's hash matches the password: keyed by any listed JWT secret,
 * so a planned secret rotation keeps tokens valid, or in the legacy unkeyed form.
 */
export const sharePasswordHashMatches = (
  jwtService: IShareHmac,
  shareId: string,
  password: string,
  pwHash: unknown
): boolean =>
  typeof pwHash === 'string' &&
  (jwtService.matchesHmac(SHARE_PASSWORD_HMAC_PURPOSE, hashInput(shareId, password), pwHash) ||
    sameHash(legacySharePasswordHash(shareId, password), pwHash));
