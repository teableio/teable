import { createHash } from 'node:crypto';
import { HttpErrorCode } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import type { IAuthConfig } from '../../configs/auth.config';
import { encodeSharePasswordRecord, hashSharePassword } from '../../utils/share-password-hash';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { BaseShareAuthService } from './base-share-auth.service';

// The unkeyed hash that cookies issued before the HMAC carry
const legacyHash = (shareId: string, password: string) =>
  createHash('sha256').update(`${shareId}:${password}`).digest('hex');

const createFixture = (
  share: { password: string | null; enabled: boolean; baseId: string } | null,
  signedInUserId?: string
) => {
  const prismaService = {
    baseShare: {
      findUnique: vi.fn().mockResolvedValue(share && { shareId: 'shrBase', ...share }),
    },
    // The project and its space are out of the trash unless a case says otherwise.
    base: { findFirst: vi.fn().mockResolvedValue({ id: share?.baseId }) },
  };
  const cls = { get: vi.fn((key: string) => (key === 'user.id' ? signedInUserId : undefined)) };
  const audit = { emitAtomic: vi.fn().mockResolvedValue(undefined) };
  const jwtService = new TeableJwtService({
    jwt: { secret: 'test-secret', expiresIn: '1h' },
  } as IAuthConfig);
  const service = new BaseShareAuthService(
    prismaService as never,
    jwtService,
    cls as never,
    audit as never,
    { attempt: (_kind: string, _id: string, matches: () => Promise<boolean>) => matches() } as never
  );
  const rows = () => audit.emitAtomic.mock.calls.map(([row]) => row);
  return { service, audit, rows, jwtService, prismaService };
};

describe('BaseShareAuthService password audit', () => {
  it('writes share.base.auth-failed for a wrong password, attributed to anonymous', async () => {
    const fixture = createFixture({ password: 'secret', enabled: true, baseId: 'bseShared' });

    await expect(fixture.service.authBaseShare('shrBase', 'guess')).resolves.toBeNull();

    expect(fixture.rows()).toEqual([
      {
        action: 'share.base.auth-failed',
        resourceId: 'shrBase',
        userId: 'anonymous',
        params: { shareId: 'shrBase', baseId: 'bseShared' },
      },
    ]);
    expect(JSON.stringify(fixture.rows())).not.toContain('guess');
  });

  it('writes share.base.auth for the right password, attributed to the session user', async () => {
    const fixture = createFixture({ password: 'secret', enabled: true, baseId: 'bseShared' });

    await expect(fixture.service.authBaseShare('shrBase', 'secret', 'usrVisitor')).resolves.toBe(
      hashSharePassword(fixture.jwtService, 'shrBase', 'secret')
    );

    expect(fixture.rows()).toEqual([
      {
        action: 'share.base.auth',
        resourceId: 'shrBase',
        userId: 'usrVisitor',
        params: { shareId: 'shrBase', baseId: 'bseShared' },
      },
    ]);
    expect(JSON.stringify(fixture.rows())).not.toContain('secret');
  });

  it('falls back to the CLS user when no session user is passed', async () => {
    const fixture = createFixture(
      { password: 'secret', enabled: true, baseId: 'bseShared' },
      'usrCls'
    );

    await fixture.service.authBaseShare('shrBase', 'secret');

    expect(fixture.rows()[0]).toMatchObject({ userId: 'usrCls' });
  });

  it('writes nothing for a missing or disabled share', async () => {
    const missing = createFixture(null);
    const disabled = createFixture({ password: 'secret', enabled: false, baseId: 'bseShared' });

    await expect(missing.service.authBaseShare('shrBase', 'secret')).resolves.toBeNull();
    await expect(disabled.service.authBaseShare('shrBase', 'secret')).resolves.toBeNull();

    expect(missing.audit.emitAtomic).not.toHaveBeenCalled();
    expect(disabled.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('writes nothing when the share has no password restriction', async () => {
    const fixture = createFixture({ password: null, enabled: true, baseId: 'bseShared' });

    await expect(fixture.service.authBaseShare('shrBase', 'secret')).rejects.toMatchObject({
      code: HttpErrorCode.VALIDATION_ERROR,
    });
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('does not audit the cookie check of an already unlocked share', async () => {
    const fixture = createFixture({ password: 'secret', enabled: true, baseId: 'bseShared' });

    await fixture.service.authBaseShareByHash('shrBase', 'whatever');

    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('accepts the keyed cookie hash and the one issued before it, nothing else', async () => {
    const fixture = createFixture({ password: 'secret', enabled: true, baseId: 'bseShared' });
    const byHash = (pwHash: string) => fixture.service.authBaseShareByHash('shrBase', pwHash);

    await expect(byHash(hashSharePassword(fixture.jwtService, 'shrBase', 'secret'))).resolves.toBe(
      'shrBase'
    );
    await expect(byHash(legacyHash('shrBase', 'secret'))).resolves.toBe('shrBase');
    await expect(byHash(hashSharePassword(fixture.jwtService, 'shrBase', 'old'))).resolves.toBe(
      null
    );
    await expect(byHash('whatever')).resolves.toBe(null);
  });

  it.each([
    ['plain text', async () => 'secret'],
    ['hashed', () => encodeSharePasswordRecord('secret', ['a'.repeat(64)])],
  ])('unlocks a share whose password is stored %s, for later visits too', async (_form, store) => {
    const stored = await store();
    const fixture = createFixture({ password: stored, enabled: true, baseId: 'bseShared' });

    const pwHash = await fixture.service.authBaseShare('shrBase', 'secret');
    const token = await fixture.service.issueToken('shrBase', pwHash!);

    const payload = await fixture.service.validateJwtToken(token);
    expect(payload).toMatchObject({ shareId: 'shrBase', pwHash });
    await expect(
      fixture.service.authBaseShareByHash(payload.shareId, payload.pwHash)
    ).resolves.toBe('shrBase');
    await expect(fixture.service.authBaseShare('shrBase', 'wrong')).resolves.toBeNull();
  });
});

describe('BaseShareAuthService.getBaseShareInfo', () => {
  it('refuses a share whose project, or its space, is in the trash', async () => {
    const fixture = createFixture({ password: null, enabled: true, baseId: 'bse1' });
    fixture.prismaService.base.findFirst.mockResolvedValue(null);

    await expect(fixture.service.getBaseShareInfo('shrBase')).rejects.toMatchObject({
      code: HttpErrorCode.NOT_FOUND,
    });
    expect(fixture.prismaService.base.findFirst).toHaveBeenCalledWith({
      where: { id: 'bse1', deletedTime: null, space: { deletedTime: null } },
      select: { id: true },
    });
  });

  it('returns the share of a project in use', async () => {
    const fixture = createFixture({ password: null, enabled: true, baseId: 'bse1' });

    await expect(fixture.service.getBaseShareInfo('shrBase')).resolves.toMatchObject({
      shareId: 'shrBase',
      baseId: 'bse1',
    });
  });
});
