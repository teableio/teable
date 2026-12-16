import { createHash } from 'node:crypto';
import { HttpErrorCode } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import type { IAuthConfig } from '../../configs/auth.config';
import { CustomHttpException } from '../../custom.exception';
import { encodeSharePasswordRecord, hashSharePassword } from '../../utils/share-password-hash';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { ShareAuthService } from './share-auth.service';

// The unkeyed hash that cookies issued before the HMAC carry
const legacyHash = (shareId: string, password: string) =>
  createHash('sha256').update(`${shareId}:${password}`).digest('hex');

const createFixture = (shareInfo?: {
  shareId: string;
  tableId: string;
  shareMeta?: { password?: string };
}) => {
  const sharedViewAccessV2Service = {
    findByShareId: vi.fn().mockResolvedValue(shareInfo),
  };
  const cls = { get: vi.fn().mockReturnValue(undefined) };
  const audit = { emitAtomic: vi.fn().mockResolvedValue(undefined) };
  const jwtService = new TeableJwtService({
    jwt: { secret: 'test-secret', expiresIn: '1h' },
  } as IAuthConfig);
  const service = new ShareAuthService(
    {} as never,
    jwtService,
    cls as never,
    sharedViewAccessV2Service as never,
    audit as never,
    { attempt: (_kind: string, _id: string, matches: () => Promise<boolean>) => matches() } as never
  );
  return { service, sharedViewAccessV2Service, audit, jwtService };
};

describe('ShareAuthService v2 View access', () => {
  it('returns aggregate-backed share information through v2 access', async () => {
    const shareInfo = {
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    };
    const fixture = createFixture(shareInfo);

    await expect(fixture.service.getShareViewInfo('shrShared')).resolves.toBe(shareInfo);
    expect(fixture.sharedViewAccessV2Service.findByShareId).toHaveBeenCalledWith('shrShared');
  });

  it('preserves missing-share behavior for metadata and password authentication', async () => {
    const fixture = createFixture();

    await expect(fixture.service.getShareViewInfo('shrMissing')).rejects.toMatchObject({
      code: HttpErrorCode.VALIDATION_ERROR,
    });
    await expect(fixture.service.authShareView('shrMissing', 'secret')).resolves.toBeNull();
    // No live share, nothing to attribute the attempt to.
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('accepts only the aggregate-backed password', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });

    await expect(fixture.service.authShareView('shrShared', 'secret')).resolves.toBe(
      hashSharePassword(fixture.jwtService, 'shrShared', 'secret')
    );
    await expect(fixture.service.authShareView('shrShared', 'wrong')).resolves.toBeNull();
  });

  it.each([
    ['plain text', async () => 'secret'],
    ['hashed', () => encodeSharePasswordRecord('secret', ['a'.repeat(64)])],
  ])('unlocks a share whose password is stored %s, for later visits too', async (_form, store) => {
    const stored = await store();
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: stored },
    });

    const pwHash = await fixture.service.authShareView('shrShared', 'secret');
    const token = await fixture.service.issueToken('shrShared', pwHash!);

    const payload = await fixture.service.validateJwtToken(token);
    expect(payload).toMatchObject({ shareId: 'shrShared', pwHash });
    await expect(
      fixture.service.authShareViewByHash(payload.shareId, payload.pwHash)
    ).resolves.toBe('shrShared');
    await expect(fixture.service.authShareView('shrShared', 'wrong')).resolves.toBeNull();
  });

  it('audits every password attempt on a live share, never the password', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });

    await fixture.service.authShareView('shrShared', 'wrong');
    await fixture.service.authShareView('shrShared', 'secret', 'usrVisitor');

    expect(fixture.audit.emitAtomic.mock.calls.map(([row]) => row)).toEqual([
      {
        action: 'share.view.auth-failed',
        resourceId: 'shrShared',
        userId: 'anonymous',
        params: { shareId: 'shrShared', tableId: 'tblShared', viewId: undefined },
      },
      {
        action: 'share.view.auth',
        resourceId: 'shrShared',
        userId: 'usrVisitor',
        params: { shareId: 'shrShared', tableId: 'tblShared', viewId: undefined },
      },
    ]);
    expect(JSON.stringify(fixture.audit.emitAtomic.mock.calls)).not.toContain('secret"');
  });

  it('does not audit the cookie check of an already unlocked share', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });

    await fixture.service.authShareViewByHash('shrShared', 'whatever');

    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('accepts the keyed cookie hash and the one issued before it, nothing else', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });
    const byHash = (pwHash: string) => fixture.service.authShareViewByHash('shrShared', pwHash);

    await expect(
      byHash(hashSharePassword(fixture.jwtService, 'shrShared', 'secret'))
    ).resolves.toBe('shrShared');
    await expect(byHash(legacyHash('shrShared', 'secret'))).resolves.toBe('shrShared');
    await expect(byHash(hashSharePassword(fixture.jwtService, 'shrShared', 'old'))).resolves.toBe(
      null
    );
    await expect(byHash('whatever')).resolves.toBe(null);
  });

  it('preserves the password-not-enabled validation branch', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
    });

    await expect(fixture.service.authShareView('shrShared', 'secret')).rejects.toMatchObject({
      code: HttpErrorCode.VALIDATION_ERROR,
    });
  });
});

describe('ShareAuthService.getLinkViewInfo', () => {
  const createLinkFixture = (
    v2Target?: {
      hostTableId: string;
      tableId: string;
      linkFieldId?: string;
      linkOptions: unknown;
    },
    departmentLinkFieldAccess?: object
  ) => {
    const permissionService = {
      getTemplateIdByHeader: vi.fn(),
      validTemplatePermissions: vi.fn(),
      validPermissions: vi.fn().mockResolvedValue(undefined),
      getPermissionsByAccessToken: vi.fn(),
      getShareViewIdByHeader: vi.fn(),
      getBaseShareIdByHeader: vi.fn((header: string) => header),
      baseSharePasswordPresented: vi.fn().mockResolvedValue(true),
      isTableSharedByBaseShare: vi.fn().mockResolvedValue(true),
      validBaseSharePermissions: vi.fn().mockResolvedValue(['table|read']),
    };
    const cls = { get: vi.fn().mockReturnValue(undefined) };
    const sharedViewAccessV2Service = {
      findByShareId: vi.fn(),
      findLinkShareTarget: vi.fn().mockResolvedValue(v2Target),
    };
    const service = new ShareAuthService(
      permissionService as never,
      {} as never,
      cls as never,
      sharedViewAccessV2Service as never,
      { emitAtomic: vi.fn() } as never,
      {} as never,
      departmentLinkFieldAccess as never
    );
    return { service, cls, permissionService, sharedViewAccessV2Service };
  };

  it('enforces the credential range on the target table', async () => {
    const fixture = createLinkFixture({
      hostTableId: 'tblHost',
      tableId: 'tblTarget',
      linkOptions: {},
    });
    fixture.cls.get.mockImplementation((key) =>
      key === 'accessTokenId' ? 'testToken' : undefined
    );
    fixture.permissionService.getPermissionsByAccessToken.mockResolvedValue([]);
    await expect(fixture.service.getLinkViewInfo('fldLink', {})).rejects.toMatchObject({
      code: HttpErrorCode.RESTRICTED_RESOURCE,
    });
    expect(fixture.permissionService.getPermissionsByAccessToken).toHaveBeenCalledWith(
      'tblTarget',
      'testToken'
    );
  });

  it('attaches the target matrix policy to a collaborator link picker', async () => {
    const rowFilter = {
      conjunction: 'and',
      filterSet: [{ fieldId: 'fldTitle', operator: 'is', value: 'keep' }],
    };
    const access = {
      canRead: vi.fn().mockResolvedValue(true),
      resolveTargetAccess: vi.fn().mockResolvedValue({
        allowed: true,
        rowFilter,
        hiddenFieldIds: ['fldHidden'],
      }),
    };
    const fixture = createLinkFixture(
      { hostTableId: 'tblHost', tableId: 'tblTarget', linkOptions: {} },
      access
    );
    fixture.cls.get.mockImplementation((key?: string) =>
      key === 'user.id' ? 'member' : undefined
    );
    fixture.permissionService.validPermissions.mockRejectedValue(
      new CustomHttpException('denied', HttpErrorCode.RESTRICTED_RESOURCE)
    );
    const info = await fixture.service.getLinkViewInfo('fldLink', {});
    expect(info.targetAccess).toEqual({ rowFilter, hiddenFieldIds: ['fldHidden'] });
    expect(access.resolveTargetAccess).toHaveBeenCalledWith('tblTarget');
  });

  it('rejects a collaborator link picker when the target matrix denies the table', async () => {
    const access = {
      canRead: vi.fn().mockResolvedValue(true),
      resolveTargetAccess: vi.fn().mockResolvedValue({ allowed: false }),
    };
    const fixture = createLinkFixture(
      { hostTableId: 'tblHost', tableId: 'tblTarget', linkOptions: {} },
      access
    );
    fixture.cls.get.mockImplementation((key?: string) =>
      key === 'user.id' ? 'member' : undefined
    );
    fixture.permissionService.validPermissions.mockRejectedValue(
      new CustomHttpException('denied', HttpErrorCode.RESTRICTED_RESOURCE)
    );
    await expect(fixture.service.getLinkViewInfo('fldLink', {})).rejects.toMatchObject({
      code: HttpErrorCode.RESTRICTED_RESOURCE,
    });
  });

  it('resolves v2 link shares through SharedViewAccessV2Service', async () => {
    const fixture = createLinkFixture({
      hostTableId: 'tblHost',
      tableId: 'tblTarget',
      linkFieldId: 'fldInnerLink',
      linkOptions: { filterByViewId: 'viwTarget' },
    });

    await expect(fixture.service.getLinkViewInfo('fldLookupOfLink', {})).resolves.toMatchObject({
      shareId: 'fldLookupOfLink',
      tableId: 'tblTarget',
      linkFieldId: 'fldInnerLink',
      linkOptions: { filterByViewId: 'viwTarget' },
    });
    expect(fixture.sharedViewAccessV2Service.findLinkShareTarget).toHaveBeenCalledWith(
      'fldLookupOfLink'
    );
  });

  describe('through a project share', () => {
    const v2Target = { hostTableId: 'tblHost', tableId: 'tblTarget', linkOptions: {} };
    const caller = { baseShareHeader: 'shrBase' };

    it("answers a visitor whose share covers both the field's table and the one it links to", async () => {
      const fixture = createLinkFixture(v2Target);

      await expect(fixture.service.getLinkViewInfo('fldLink', caller)).resolves.toMatchObject({
        tableId: 'tblTarget',
      });

      const { permissionService } = fixture;
      expect(permissionService.isTableSharedByBaseShare).toHaveBeenCalledWith('shrBase', 'tblHost');
      expect(permissionService.validBaseSharePermissions).toHaveBeenCalledWith(
        'shrBase',
        'tblTarget',
        ['table|read', 'record|read', 'field|read']
      );
      // the share vouches for the visitor, who need not be a collaborator
      expect(permissionService.validPermissions).not.toHaveBeenCalled();
    });

    it('refuses a field of a table the share does not cover', async () => {
      const fixture = createLinkFixture(v2Target);
      fixture.permissionService.isTableSharedByBaseShare.mockResolvedValue(false);

      await expect(fixture.service.getLinkViewInfo('fldLink', caller)).rejects.toThrow(
        'Table tblHost is not accessible via share shrBase'
      );
    });

    it('refuses a link into a table beyond the share, such as one of another base', async () => {
      const fixture = createLinkFixture(v2Target);
      fixture.permissionService.validBaseSharePermissions.mockRejectedValue(
        new Error('Resource tblTarget is not accessible via share shrBase')
      );

      await expect(fixture.service.getLinkViewInfo('fldLink', caller)).rejects.toThrow(
        'Resource tblTarget is not accessible via share shrBase'
      );
    });

    it('asks for the password of a protected share', async () => {
      const fixture = createLinkFixture(v2Target);
      fixture.permissionService.baseSharePasswordPresented.mockResolvedValue(false);
      const cookieHeader = 'theme=dark';

      await expect(
        fixture.service.getLinkViewInfo('fldLink', { ...caller, cookieHeader })
      ).rejects.toMatchObject({ code: HttpErrorCode.UNAUTHORIZED_SHARE });
      // judged on the cookies the visitor sent, before anything is said about the table
      expect(fixture.permissionService.baseSharePasswordPresented).toHaveBeenCalledWith(
        'shrBase',
        cookieHeader
      );
      expect(fixture.permissionService.isTableSharedByBaseShare).not.toHaveBeenCalled();
    });
  });

  describe('through a parent share named in the share-view header', () => {
    const v2Target = { hostTableId: 'tblHost', tableId: 'tblTarget', linkOptions: {} };
    const refusal = new Error('not allowed to operate table|read');

    // The link field is visible in every one of these parent views.
    const parentShare = (view: { type: string; shareMeta?: object; columnMeta?: object }) => ({
      shareId: 'shrParent',
      tableId: 'tblHost',
      shareMeta: view.shareMeta,
      view: { id: 'viwParent', columnMeta: { fldLink: { visible: true } }, ...view },
    });

    const resolveThroughShare = (view: Parameters<typeof parentShare>[0]) => {
      const fixture = createLinkFixture(v2Target);
      fixture.permissionService.getShareViewIdByHeader.mockReturnValue('shrParent');
      fixture.permissionService.validPermissions.mockRejectedValue(refusal);
      fixture.sharedViewAccessV2Service.findByShareId.mockResolvedValue(parentShare(view));
      return {
        fixture,
        result: fixture.service.getLinkViewInfo('fldLink', { shareViewHeader: 'header' }),
      };
    };

    it.each([
      ['a grid share with records on', { type: 'grid', shareMeta: { includeRecords: true } }],
      ['a form share, which never carries the flag', { type: 'form', shareMeta: {} }],
      ['a plugin view share, which has no share meta', { type: 'plugin' }],
    ])('lets %s vouch for the link picker', async (_label, view) => {
      const { fixture, result } = resolveThroughShare(view);

      await expect(result).resolves.toMatchObject({ shareId: 'fldLink', tableId: 'tblTarget' });
      expect(fixture.permissionService.validPermissions).not.toHaveBeenCalled();
    });

    it.each([
      ['grid', { includeRecords: false }],
      ['kanban', { includeRecords: false }],
      ['gallery', {}],
      ['calendar', undefined],
    ])(
      'falls back to the caller own access when a %s share has records off',
      async (type, shareMeta) => {
        const { fixture, result } = resolveThroughShare({ type, shareMeta });

        await expect(result).rejects.toBe(refusal);
        expect(fixture.permissionService.validPermissions).toHaveBeenCalledWith(
          'tblHost',
          ['table|read', 'record|read', 'field|read'],
          undefined
        );
      }
    );
  });
});
