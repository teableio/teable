import { createHmac } from 'node:crypto';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import { describe, expect, it } from 'vitest';
import type { IAuthConfig } from '../../../configs/auth.config';
import { TeableJwtService } from './teable-jwt.service';

const makeService = (secret: string, oldSecret?: string) =>
  new TeableJwtService({ jwt: { secret, oldSecret, expiresIn: '1h' } } as IAuthConfig);

describe('TeableJwtService', () => {
  it('signs with the primary secret', async () => {
    const service = makeService('primary', 'old');
    const token = await service.signAsync({ a: 1 }, { expiresIn: '1h' });
    await expect(new JwtService({ secret: 'primary' }).verifyAsync(token)).resolves.toMatchObject({
      a: 1,
    });
    await expect(new JwtService({ secret: 'old' }).verifyAsync(token)).rejects.toThrow();
  });

  it('applies the configured default expiry when the sign site passes none', async () => {
    const service = makeService('primary');
    const token = await service.signAsync({ sub: 'x' });
    const payload = await service.verifyAsync<{ exp: number; iat: number }>(token);
    expect(payload.exp - payload.iat).toBe(3600);
  });

  it('does not inject the default expiry when the payload carries an absolute exp', async () => {
    // The ai-proxy api-key JWT sets exp directly from the DB row; jsonwebtoken
    // rejects expiresIn when the payload already has exp.
    const service = makeService('primary');
    const exp = Math.floor(Date.now() / 1000) + 999;
    const token = await service.signAsync({ sub: 'x', exp }, { noTimestamp: true });
    const payload = await service.verifyAsync<{ exp: number }>(token);
    expect(payload.exp).toBe(exp);
  });

  it('verifies tokens signed with any listed secret', async () => {
    const service = makeService('primary', 'old');
    const oldToken = await new JwtService({ secret: 'old' }).signAsync(
      { b: 2 },
      { expiresIn: '1h' }
    );
    await expect(service.verifyAsync(oldToken)).resolves.toMatchObject({ b: 2 });
  });

  it('rejects tokens signed with an unlisted secret', async () => {
    const service = makeService('primary', 'old');
    const foreign = await new JwtService({ secret: 'leaked' }).signAsync({ c: 3 });
    await expect(service.verifyAsync(foreign)).rejects.toThrow();
  });

  it('stops accepting old-secret tokens once oldSecret is dropped (hard cut)', async () => {
    const withOld = makeService('primary', 'old');
    const oldToken = await new JwtService({ secret: 'old' }).signAsync(
      { d: 4 },
      { expiresIn: '1h' }
    );
    await expect(withOld.verifyAsync(oldToken)).resolves.toBeDefined();
    const hardCut = makeService('primary');
    await expect(hardCut.verifyAsync(oldToken)).rejects.toThrow();
  });

  it('surfaces expiry of a primary-signed token instead of retrying older secrets', async () => {
    const service = makeService('primary', 'old');
    const expired = await new JwtService({ secret: 'primary' }).signAsync(
      { e: 5 },
      { expiresIn: '-1s' }
    );
    await expect(service.verifyAsync(expired)).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it('classifySigningSecret attributes tokens to their signing secret, ignoring expiry', async () => {
    const service = makeService('primary', 'old');
    const current = await service.signAsync({ a: 1 });
    const oldToken = await new JwtService({ secret: 'old' }).signAsync({ b: 2 });
    // An EXPIRED old-secret token must still classify as 'old' — rotation
    // tooling needs signature attribution, not validity.
    const expiredOld = await new JwtService({ secret: 'old' }).signAsync(
      { c: 3 },
      { expiresIn: '-1s' }
    );
    const foreign = await new JwtService({ secret: 'leaked' }).signAsync({ d: 4 });
    await expect(service.classifySigningSecret(current)).resolves.toBe('current');
    await expect(service.classifySigningSecret(oldToken)).resolves.toBe('old');
    await expect(service.classifySigningSecret(expiredOld)).resolves.toBe('old');
    await expect(service.classifySigningSecret(foreign)).resolves.toBe('none');
  });

  it('classifySigningSecret rejects a tampered or malformed token, and leaves other algorithms to jsonwebtoken', async () => {
    const service = makeService('primary', 'old');
    const current = await service.signAsync({ a: 1 });
    const [header, payload, signature] = current.split('.');
    const otherPayload = Buffer.from(JSON.stringify({ a: 2 })).toString('base64url');
    const flipped = `${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BB' : 'AA'}`;
    await expect(
      service.classifySigningSecret(`${header}.${otherPayload}.${signature}`)
    ).resolves.toBe('none');
    await expect(service.classifySigningSecret(`${header}.${payload}.${flipped}`)).resolves.toBe(
      'none'
    );
    await expect(service.classifySigningSecret(`${header}.${payload}`)).resolves.toBe('none');
    await expect(service.classifySigningSecret('not-a-jwt')).resolves.toBe('none');

    // Not HS256: attributed by a full verify, as before the HMAC shortcut.
    const hs512Old = await new JwtService({
      secret: 'old',
      signOptions: { algorithm: 'HS512' },
    }).signAsync({ e: 5 });
    await expect(service.classifySigningSecret(hs512Old)).resolves.toBe('old');
  });

  it('passportSecretProvider hands back whichever secret verifies', async () => {
    const service = makeService('primary', 'old');
    const oldToken = await new JwtService({ secret: 'old' }).signAsync(
      { f: 6 },
      { expiresIn: '1h' }
    );
    const provider = service.passportSecretProvider();
    const secret = await new Promise((resolve, reject) =>
      provider(null, oldToken, (err, s) => (err ? reject(err) : resolve(s)))
    );
    expect(secret).toBe('old');
  });

  it('passportSecretProvider attributes an EXPIRED old-secret token to the old secret', async () => {
    // Attribution ignores expiry: passport re-verifies with the returned
    // secret, so the client sees "jwt expired" instead of "invalid signature".
    const service = makeService('primary', 'old');
    const expiredOld = await new JwtService({ secret: 'old' }).signAsync(
      { h: 8 },
      { expiresIn: '-1s' }
    );
    const provider = service.passportSecretProvider();
    const secret = await new Promise((resolve, reject) =>
      provider(null, expiredOld, (err, s) => (err ? reject(err) : resolve(s)))
    );
    expect(secret).toBe('old');
  });

  it('passportSecretProvider falls back to the primary for unverifiable tokens', async () => {
    const service = makeService('primary', 'old');
    const foreign = await new JwtService({ secret: 'leaked' }).signAsync({ g: 7 });
    const provider = service.passportSecretProvider();
    const secret = await new Promise((resolve, reject) =>
      provider(null, foreign, (err, s) => (err ? reject(err) : resolve(s)))
    );
    expect(secret).toBe('primary');
  });

  it('derives a separate HMAC key per purpose from the signing secret', () => {
    const service = makeService('primary', 'old');
    const digest = service.hmac('purpose-a', 'input');

    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(makeService('primary').hmac('purpose-a', 'input'));
    expect(service.hmac('purpose-b', 'input')).not.toBe(digest);
    expect(makeService('old').hmac('purpose-a', 'input')).not.toBe(digest);
    expect(digest).not.toBe(createHmac('sha256', 'primary').update('input').digest('hex'));
  });

  it('gives the digest under every listed secret, the signing one first', () => {
    const digests = makeService('primary', 'old').hmacs('purpose-a', 'input');

    expect(digests).toEqual([
      makeService('primary').hmac('purpose-a', 'input'),
      makeService('old').hmac('purpose-a', 'input'),
    ]);
    expect(makeService('primary').hmacs('purpose-a', 'input')).toEqual([digests[0]]);
  });

  it('matches a digest made under any listed secret, for the same purpose and input only', () => {
    const service = makeService('primary', 'old');
    const beforeRotation = makeService('old').hmac('purpose-a', 'input');

    expect(service.matchesHmac('purpose-a', 'input', service.hmac('purpose-a', 'input'))).toBe(
      true
    );
    expect(service.matchesHmac('purpose-a', 'input', beforeRotation)).toBe(true);
    expect(makeService('primary').matchesHmac('purpose-a', 'input', beforeRotation)).toBe(false);
    expect(service.matchesHmac('purpose-b', 'input', beforeRotation)).toBe(false);
    expect(service.matchesHmac('purpose-a', 'other', beforeRotation)).toBe(false);
    expect(service.matchesHmac('purpose-a', 'input', '')).toBe(false);
  });
});
