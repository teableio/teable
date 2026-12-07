import { CellValueType, DbFieldType, FieldType, HttpErrorCode } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import { ShareAuthService } from './share-auth.service';

const createFixture = (shareInfo?: {
  shareId: string;
  tableId: string;
  shareMeta?: { password?: string };
}) => {
  const prismaService = {
    view: { findFirst: vi.fn().mockResolvedValue(undefined) },
  };
  const sharedViewAccessV2Service = {
    findByShareId: vi.fn().mockResolvedValue(shareInfo),
  };
  const cls = { get: vi.fn().mockReturnValue(undefined) };
  const audit = { emitAtomic: vi.fn().mockResolvedValue(undefined) };
  const service = new ShareAuthService(
    {} as never,
    prismaService as never,
    {} as never,
    cls as never,
    sharedViewAccessV2Service as never,
    audit as never,
    { attempt: (_kind: string, _id: string, matches: () => boolean) => matches() } as never
  );
  return { service, prismaService, sharedViewAccessV2Service, audit };
};

describe('ShareAuthService v2 View access', () => {
  it('returns aggregate-backed share information without querying Prisma View', async () => {
    const shareInfo = {
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    };
    const fixture = createFixture(shareInfo);

    await expect(fixture.service.getShareViewInfo('shrShared', true)).resolves.toBe(shareInfo);
    expect(fixture.sharedViewAccessV2Service.findByShareId).toHaveBeenCalledWith('shrShared');
    expect(fixture.prismaService.view.findFirst).not.toHaveBeenCalled();
  });

  it('preserves missing-share behavior for metadata and password authentication', async () => {
    const fixture = createFixture();

    await expect(fixture.service.getShareViewInfo('shrMissing', true)).rejects.toMatchObject({
      code: HttpErrorCode.VALIDATION_ERROR,
    });
    await expect(fixture.service.authShareView('shrMissing', 'secret', true)).resolves.toBeNull();
    expect(fixture.prismaService.view.findFirst).not.toHaveBeenCalled();
    // No live share, nothing to attribute the attempt to.
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('accepts only the aggregate-backed password', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });

    await expect(fixture.service.authShareView('shrShared', 'secret', true)).resolves.toBe(
      'shrShared'
    );
    await expect(fixture.service.authShareView('shrShared', 'wrong', true)).resolves.toBeNull();
  });

  it('audits every password attempt on a live share, never the password', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
      shareMeta: { password: 'secret' },
    });

    await fixture.service.authShareView('shrShared', 'wrong', true);
    await fixture.service.authShareView('shrShared', 'secret', true, 'usrVisitor');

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

    await fixture.service.authShareViewByHash('shrShared', 'whatever', true);

    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('preserves the password-not-enabled validation branch', async () => {
    const fixture = createFixture({
      shareId: 'shrShared',
      tableId: 'tblShared',
    });

    await expect(fixture.service.authShareView('shrShared', 'secret', true)).rejects.toMatchObject({
      code: HttpErrorCode.VALIDATION_ERROR,
    });
  });

  it('uses the legacy Prisma lookup when v2 is not selected', async () => {
    const fixture = createFixture({
      shareId: 'shrV2MustNotRun',
      tableId: 'tblV2MustNotRun',
      shareMeta: { password: 'wrong-source' },
    });
    fixture.prismaService.view.findFirst.mockResolvedValue({
      id: 'viwLegacy',
      tableId: 'tblLegacy',
      name: 'Legacy shared View',
      type: 'grid',
      description: null,
      options: 'null',
      filter: 'null',
      sort: 'null',
      group: 'null',
      shareId: 'shrLegacy',
      shareMeta: JSON.stringify({ password: 'legacy-secret' }),
      enableShare: true,
      createdBy: 'usrLegacy',
      lastModifiedBy: null,
      createdTime: new Date('2026-01-01T00:00:00.000Z'),
      lastModifiedTime: null,
      columnMeta: '{}',
      isLocked: null,
    });

    await expect(fixture.service.getShareViewInfo('shrLegacy')).resolves.toMatchObject({
      shareId: 'shrLegacy',
      tableId: 'tblLegacy',
      shareMeta: { password: 'legacy-secret' },
    });
    await expect(fixture.service.authShareView('shrLegacy', 'legacy-secret')).resolves.toBe(
      'shrLegacy'
    );
    await expect(fixture.service.authShareView('shrLegacy', 'wrong')).resolves.toBeNull();
    expect(fixture.audit.emitAtomic).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'share.view.auth-failed',
        params: { shareId: 'shrLegacy', tableId: 'tblLegacy', viewId: 'viwLegacy' },
      })
    );
    expect(fixture.prismaService.view.findFirst).toHaveBeenCalledWith({
      where: { shareId: 'shrLegacy', enableShare: true, deletedTime: null },
    });
    expect(fixture.sharedViewAccessV2Service.findByShareId).not.toHaveBeenCalled();
  });
});

const linkFieldRaw = (overrides: Record<string, unknown>) => ({
  id: 'fldLink',
  dbFieldName: 'link',
  name: 'link',
  type: FieldType.Link,
  description: null,
  options: JSON.stringify({ relationship: 'manyOne', foreignTableId: 'tblTarget' }),
  meta: null,
  aiConfig: null,
  notNull: false,
  unique: false,
  isComputed: false,
  isPrimary: false,
  isPending: false,
  isLookup: false,
  isConditionalLookup: false,
  hasError: false,
  lookupOptions: null,
  cellValueType: CellValueType.String,
  isMultipleCellValue: false,
  dbFieldType: DbFieldType.Json,
  tableId: 'tblHost',
  ...overrides,
});

describe('ShareAuthService.getLinkViewInfo', () => {
  const createLinkFixture = (
    fieldRaw: object,
    innerRaw?: object,
    v2Target?: { hostTableId: string; tableId: string; linkOptions: unknown }
  ) => {
    const prismaService = {
      field: {
        findFirstOrThrow: vi.fn().mockResolvedValue(fieldRaw),
        findFirst: vi.fn().mockResolvedValue(innerRaw ?? null),
      },
    };
    const permissionService = {
      getTemplateIdByHeader: vi.fn(),
      validTemplatePermissions: vi.fn(),
      validPermissions: vi.fn().mockResolvedValue(undefined),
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
      prismaService as never,
      {} as never,
      cls as never,
      sharedViewAccessV2Service as never,
      { emitAtomic: vi.fn() } as never,
      {} as never
    );
    return { service, prismaService, permissionService, sharedViewAccessV2Service };
  };

  it('follows lookup-of-link fields whose options omit foreignTableId', async () => {
    const innerLink = linkFieldRaw({
      id: 'fldInnerLink',
      tableId: 'tblMiddle',
      options: JSON.stringify({
        relationship: 'manyOne',
        foreignTableId: 'tblTarget',
        filterByViewId: 'viwTarget',
      }),
    });
    const lookupOfLink = linkFieldRaw({
      id: 'fldLookupOfLink',
      tableId: 'tblHost',
      isLookup: true,
      isComputed: true,
      options: null,
      lookupOptions: JSON.stringify({
        foreignTableId: 'tblMiddle',
        linkFieldId: 'fldHostLink',
        lookupFieldId: 'fldInnerLink',
      }),
    });
    const fixture = createLinkFixture(lookupOfLink, innerLink);

    await expect(fixture.service.getLinkViewInfo('fldLookupOfLink')).resolves.toMatchObject({
      shareId: 'fldLookupOfLink',
      tableId: 'tblTarget',
      linkOptions: { filterByViewId: 'viwTarget' },
    });
    expect(fixture.prismaService.field.findFirst).toHaveBeenCalledWith({
      where: { id: 'fldInnerLink', deletedTime: null },
    });
  });

  it.each([
    ['a lookup', { isLookup: true }],
    ['a conditional lookup', { isLookup: true, isConditionalLookup: true }],
  ])("follows the link %s looks up even when its options copy the link's", async (_kind, flags) => {
    const innerLink = linkFieldRaw({
      id: 'fldInnerLink',
      tableId: 'tblMiddle',
      options: JSON.stringify({
        relationship: 'manyOne',
        foreignTableId: 'tblTarget',
        filterByViewId: 'viwTarget',
      }),
    });
    // Persisted lookups of a link carry a copy of the link's options, foreignTableId too.
    const lookupOfLink = linkFieldRaw({
      id: 'fldLookupOfLink',
      tableId: 'tblHost',
      isComputed: true,
      ...flags,
      options: JSON.stringify({ relationship: 'manyOne', foreignTableId: 'tblTarget' }),
      lookupOptions: JSON.stringify({
        foreignTableId: 'tblMiddle',
        linkFieldId: 'fldHostLink',
        lookupFieldId: 'fldInnerLink',
      }),
    });
    const fixture = createLinkFixture(lookupOfLink, innerLink);

    await expect(fixture.service.getLinkViewInfo('fldLookupOfLink')).resolves.toMatchObject({
      shareId: 'fldLookupOfLink',
      tableId: 'tblTarget',
      linkFieldId: 'fldInnerLink',
      linkOptions: { filterByViewId: 'viwTarget' },
    });
  });

  it('resolves v2 link shares through Kysely without Prisma Field', async () => {
    const fixture = createLinkFixture({}, undefined, {
      hostTableId: 'tblHost',
      tableId: 'tblTarget',
      linkOptions: { filterByViewId: 'viwTarget' },
    });

    await expect(
      fixture.service.getLinkViewInfo('fldLookupOfLink', {}, true)
    ).resolves.toMatchObject({
      shareId: 'fldLookupOfLink',
      tableId: 'tblTarget',
      linkOptions: { filterByViewId: 'viwTarget' },
    });
    expect(fixture.sharedViewAccessV2Service.findLinkShareTarget).toHaveBeenCalledWith(
      'fldLookupOfLink'
    );
    expect(fixture.prismaService.field.findFirstOrThrow).not.toHaveBeenCalled();
    expect(fixture.prismaService.field.findFirst).not.toHaveBeenCalled();
  });

  describe('through a project share', () => {
    const v2Target = { hostTableId: 'tblHost', tableId: 'tblTarget', linkOptions: {} };
    const caller = { baseShareHeader: 'shrBase' };

    it("answers a visitor whose share covers both the field's table and the one it links to", async () => {
      const fixture = createLinkFixture({}, undefined, v2Target);

      await expect(fixture.service.getLinkViewInfo('fldLink', caller, true)).resolves.toMatchObject(
        { tableId: 'tblTarget' }
      );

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
      const fixture = createLinkFixture({}, undefined, v2Target);
      fixture.permissionService.isTableSharedByBaseShare.mockResolvedValue(false);

      await expect(fixture.service.getLinkViewInfo('fldLink', caller, true)).rejects.toThrow(
        'Table tblHost is not accessible via share shrBase'
      );
    });

    it('refuses a link into a table beyond the share, such as one of another base', async () => {
      const fixture = createLinkFixture({}, undefined, v2Target);
      fixture.permissionService.validBaseSharePermissions.mockRejectedValue(
        new Error('Resource tblTarget is not accessible via share shrBase')
      );

      await expect(fixture.service.getLinkViewInfo('fldLink', caller, true)).rejects.toThrow(
        'Resource tblTarget is not accessible via share shrBase'
      );
    });

    it('asks for the password of a protected share', async () => {
      const fixture = createLinkFixture({}, undefined, v2Target);
      fixture.permissionService.baseSharePasswordPresented.mockResolvedValue(false);
      const cookieHeader = 'theme=dark';

      await expect(
        fixture.service.getLinkViewInfo('fldLink', { ...caller, cookieHeader }, true)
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
      const fixture = createLinkFixture({}, undefined, v2Target);
      fixture.permissionService.getShareViewIdByHeader.mockReturnValue('shrParent');
      fixture.permissionService.validPermissions.mockRejectedValue(refusal);
      fixture.sharedViewAccessV2Service.findByShareId.mockResolvedValue(parentShare(view));
      return {
        fixture,
        result: fixture.service.getLinkViewInfo('fldLink', { shareViewHeader: 'header' }, true),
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
        expect(fixture.permissionService.validPermissions).toHaveBeenCalledWith('tblHost', [
          'table|read',
          'record|read',
          'field|read',
        ]);
      }
    );

    it('applies the same rule on the legacy path', async () => {
      const fixture = createLinkFixture(linkFieldRaw({}));
      fixture.permissionService.getShareViewIdByHeader.mockReturnValue('shrParent');
      fixture.permissionService.validPermissions.mockRejectedValue(refusal);
      (fixture.prismaService as unknown as { view: object }).view = {
        findFirst: vi.fn().mockResolvedValue({
          id: 'viwParent',
          tableId: 'tblHost',
          name: 'Shared grid',
          type: 'grid',
          description: null,
          options: 'null',
          filter: 'null',
          sort: 'null',
          group: 'null',
          shareId: 'shrParent',
          shareMeta: JSON.stringify({ includeRecords: false }),
          enableShare: true,
          createdBy: 'usrOwner',
          lastModifiedBy: null,
          createdTime: new Date('2026-01-01T00:00:00.000Z'),
          lastModifiedTime: null,
          columnMeta: '{}',
          isLocked: null,
        }),
      };

      await expect(
        fixture.service.getLinkViewInfo('fldLink', { shareViewHeader: 'header' })
      ).rejects.toBe(refusal);
    });
  });
});
