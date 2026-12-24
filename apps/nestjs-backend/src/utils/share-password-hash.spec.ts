import { createHash, scryptSync } from 'node:crypto';
import { newSharePasswordSchema } from '@teable/core';
import { describe, expect, it } from 'vitest';
import type { IAuthConfig } from '../configs/auth.config';
import { TeableJwtService } from '../features/auth/jwt/teable-jwt.service';
import {
  encodeNewSharePassword,
  encodeSharePasswordRecord,
  encodeUsedSharePassword,
  hashSharePassword,
  isSharePasswordRecord,
  nextStoredSharePassword,
  sharePasswordCookieHash,
  sharePasswordHashMatches,
  verifySharePassword,
} from './share-password-hash';

const makeService = (secret: string, oldSecret?: string) =>
  new TeableJwtService({ jwt: { secret, oldSecret, expiresIn: '1h' } } as IAuthConfig);

describe('share-password hash', () => {
  it('is keyed by the signing secret and accepted under every listed one', () => {
    const service = makeService('primary', 'old');
    const hash = hashSharePassword(service, 'shr1', 'pw');
    const legacy = createHash('sha256').update('shr1:pw').digest('hex');

    expect(hash).not.toBe(legacy);
    expect(sharePasswordHashMatches(service, 'shr1', 'pw', hash)).toBe(true);
    // issued before a planned rotation, and before the hash was keyed
    const beforeRotation = hashSharePassword(makeService('old'), 'shr1', 'pw');
    expect(beforeRotation).not.toBe(hash);
    expect(sharePasswordHashMatches(service, 'shr1', 'pw', beforeRotation)).toBe(true);
    expect(sharePasswordHashMatches(service, 'shr1', 'pw', legacy)).toBe(true);
  });

  it('rejects another password, another share, an unlisted secret and a non-string', () => {
    const service = makeService('primary', 'old');
    const hash = hashSharePassword(service, 'shr1', 'pw');

    expect(sharePasswordHashMatches(service, 'shr1', 'other', hash)).toBe(false);
    expect(sharePasswordHashMatches(service, 'shr2', 'pw', hash)).toBe(false);
    expect(
      sharePasswordHashMatches(
        makeService('primary'),
        'shr1',
        'pw',
        hashSharePassword(makeService('old'), 'shr1', 'pw')
      )
    ).toBe(false);
    expect(sharePasswordHashMatches(service, 'shr1', 'pw', undefined)).toBe(false);
    expect(sharePasswordHashMatches(service, 'shr1', 'pw', 42)).toBe(false);
  });
});

describe('a plain-text share password', () => {
  it('is checked as it is stored', async () => {
    await expect(verifySharePassword('secret', 'secret')).resolves.toBe(true);
    await expect(verifySharePassword('secret', 'Secret')).resolves.toBe(false);
    await expect(verifySharePassword('secret', undefined)).resolves.toBe(false);
  });

  it('gives cookies its keyed hash', () => {
    const service = makeService('primary');
    expect(sharePasswordCookieHash(service, 'shr1', 'secret')).toBe(
      hashSharePassword(service, 'shr1', 'secret')
    );
  });

  // Typed before the prefix was reserved: no version follows it, so it is not a record.
  it.each([
    'hashed-share-password:',
    'hashed-share-password:my password',
    'hashed-share-password:v1',
  ])('stays plain text when it starts with the prefix alone: %s', async (stored) => {
    const service = makeService('primary');
    await expect(verifySharePassword(stored, stored)).resolves.toBe(true);
    await expect(verifySharePassword(stored, 'other')).resolves.toBe(false);
    const pwHash = sharePasswordCookieHash(service, 'shr1', stored);
    expect(pwHash).toBe(hashSharePassword(service, 'shr1', stored));
    expect(sharePasswordHashMatches(service, 'shr1', stored, pwHash)).toBe(true);
  });

  it('may not be set in the form of a record', () => {
    expect(newSharePasswordSchema.safeParse('hashed-share-password:x').success).toBe(false);
    expect(newSharePasswordSchema.safeParse('my hashed-share-password:x').success).toBe(true);
  });
});

describe('a hashed share password', () => {
  const shareId = 'shr1';
  const password = 'secret';
  const service = makeService('primary', 'old');
  const keyed = hashSharePassword(service, shareId, password);
  const keyedByOld = hashSharePassword(makeService('old'), shareId, password);
  const unkeyed = createHash('sha256').update(`${shareId}:${password}`).digest('hex');
  const cookieHashes = [keyed, keyedByOld, service.hmac('share-password-legacy-cookie', unkeyed)];
  const salt = Buffer.alloc(16, 7);
  // Spelled out, not built from the module: another version reads what one version stored.
  const recordOf = (pw: string, hashes = cookieHashes) => {
    const key = scryptSync(pw, salt, 32, { N: 2 ** 14, r: 8, p: 1 });
    return `hashed-share-password:v1:14,8,1:${salt.toString('base64url')}:${key.toString('base64url')}:${hashes.join(',')}`;
  };
  const stored = recordOf(password);

  it('accepts the password it was made from, not its own text', async () => {
    await expect(verifySharePassword(stored, password)).resolves.toBe(true);
    await expect(verifySharePassword(stored, 'other')).resolves.toBe(false);
    await expect(verifySharePassword(stored, stored)).resolves.toBe(false);
    await expect(verifySharePassword(stored, undefined)).resolves.toBe(false);
  });

  it.each([
    ['multibyte', '密码'.repeat(14) + 'é'],
    ['long', 'x'.repeat(2050) + 'y'],
  ])('checks a %s password to its last character', async (_case, long) => {
    const changed = long.slice(0, -1) + 'z';
    expect(Buffer.byteLength(long)).toBeGreaterThan(72);
    await expect(verifySharePassword(recordOf(long), long)).resolves.toBe(true);
    await expect(verifySharePassword(recordOf(long), changed)).resolves.toBe(false);
  });

  it('keeps every cookie issued while the password was plain text', () => {
    for (const pwHash of [keyed, keyedByOld, unkeyed]) {
      expect(sharePasswordHashMatches(service, shareId, password, pwHash)).toBe(true);
      expect(sharePasswordHashMatches(service, shareId, stored, pwHash)).toBe(true);
    }
  });

  it('keeps its cookies when the secret that keyed them is gone', () => {
    const rotated = makeService('next');
    expect(sharePasswordHashMatches(rotated, shareId, stored, keyed)).toBe(true);
    expect(sharePasswordCookieHash(rotated, shareId, stored)).toBe(keyed);
  });

  it('rejects the cookies of another password', () => {
    const other = hashSharePassword(service, shareId, 'other');
    expect(sharePasswordHashMatches(service, shareId, stored, other)).toBe(false);
    expect(sharePasswordHashMatches(service, shareId, stored, stored)).toBe(false);
    expect(sharePasswordHashMatches(service, shareId, stored, undefined)).toBe(false);
  });

  it('is what a password in use turns into, with every cookie it was given', async () => {
    const written = await encodeUsedSharePassword(service, shareId, password);
    expect(written.split(':').at(-1)).toBe(cookieHashes.join(','));
    await expect(verifySharePassword(written, password)).resolves.toBe(true);
    // Its new cookies are what they were, so a version still reading plain text knows them too.
    expect(sharePasswordCookieHash(service, shareId, written)).toBe(keyed);
    for (const pwHash of [keyed, keyedByOld, unkeyed]) {
      expect(sharePasswordHashMatches(service, shareId, written, pwHash)).toBe(true);
    }
  });

  it('gives a new password cookies of its own', async () => {
    const [first, second, unshared] = await Promise.all([
      encodeNewSharePassword(password),
      encodeNewSharePassword(password),
      encodeUsedSharePassword(service, null, password),
    ]);
    const cookie = sharePasswordCookieHash(service, shareId, first);
    await expect(verifySharePassword(first, password)).resolves.toBe(true);
    expect(sharePasswordHashMatches(service, shareId, first, cookie)).toBe(true);
    for (const pwHash of [keyed, keyedByOld, unkeyed]) {
      expect(sharePasswordHashMatches(service, shareId, first, pwHash)).toBe(false);
      expect(sharePasswordHashMatches(service, shareId, unshared, pwHash)).toBe(false);
    }
    expect(sharePasswordHashMatches(service, shareId, second, cookie)).toBe(false);
  });

  it('keeps its visitors when the same password is set again, hashed before or not', async () => {
    const set = (before: string | null, typed: string) =>
      nextStoredSharePassword(service, shareId, before, typed);

    await expect(set(stored, password)).resolves.toBe(stored);
    const hashed = await set(password, password);
    expect(hashed.split(':').at(-1)).toBe(cookieHashes.join(','));
    await expect(verifySharePassword(hashed, password)).resolves.toBe(true);

    for (const before of [stored, password, null]) {
      const next = await set(before, 'another');
      await expect(verifySharePassword(next, 'another')).resolves.toBe(true);
      expect(sharePasswordHashMatches(service, shareId, next, keyed)).toBe(false);
    }
  });

  it('is told apart from plain text, readable or not', () => {
    for (const record of [stored, 'hashed-share-password:v1:', 'hashed-share-password:v2:x']) {
      expect(isSharePasswordRecord(record)).toBe(true);
    }
    for (const plain of ['secret', 'hashed-share-password:typed by hand']) {
      expect(isSharePasswordRecord(plain)).toBe(false);
    }
  });

  it('is written at the current cost, for cookie hashes in the right form', async () => {
    const written = await encodeSharePasswordRecord(password, cookieHashes);
    expect(written).toMatch(/^hashed-share-password:v1:15,8,1:/);
    await expect(verifySharePassword(written, password)).resolves.toBe(true);
    await expect(verifySharePassword(written, 'other')).resolves.toBe(false);
    expect(sharePasswordCookieHash(service, shareId, written)).toBe(keyed);
    for (const pwHash of [keyed, keyedByOld, unkeyed]) {
      expect(sharePasswordHashMatches(service, shareId, written, pwHash)).toBe(true);
    }
    await expect(encodeSharePasswordRecord(password, [])).rejects.toThrow();
    await expect(encodeSharePasswordRecord(password, [keyed.toUpperCase()])).rejects.toThrow();
  });

  describe('that does not read in full', () => {
    // hashed-share-password : v1 : cost : salt : key : cookie hashes
    const [, version, cost, saltText, key, hashes] = stored.split(':');
    const body = (...parts: string[]) => `hashed-share-password:${parts.join(':')}`;
    it.each([
      ['no cookie hash', body(version, cost, saltText, key, '')],
      ['no key', body(version, cost, saltText, '', hashes)],
      ['no key at all', body(version, cost, saltText, hashes)],
      ['an extra part', body(version, cost, saltText, key, hashes, 'extra')],
      ['a short salt', body(version, cost, saltText.slice(1), key, hashes)],
      ['a cookie hash of another kind', body(version, cost, saltText, key, `${hashes},abc`)],
      ['a cost above the memory bound', body(version, '22,8,1', saltText, key, hashes)],
      ['a version this one cannot read', body('v2', cost, saltText, key, hashes)],
      ['the version alone', 'hashed-share-password:v1:'],
    ])('opens to nobody, with %s', async (_case, unreadable) => {
      for (const typed of [password, unreadable, '']) {
        await expect(verifySharePassword(unreadable, typed)).resolves.toBe(false);
      }
      for (const pwHash of [keyed, keyedByOld, unkeyed, unreadable]) {
        expect(sharePasswordHashMatches(service, shareId, unreadable, pwHash)).toBe(false);
      }
      expect(() => sharePasswordCookieHash(service, shareId, unreadable)).toThrow();
    });
  });
});
