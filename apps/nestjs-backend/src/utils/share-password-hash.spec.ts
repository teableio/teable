import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { IAuthConfig } from '../configs/auth.config';
import { TeableJwtService } from '../features/auth/jwt/teable-jwt.service';
import { hashSharePassword, sharePasswordHashMatches } from './share-password-hash';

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
