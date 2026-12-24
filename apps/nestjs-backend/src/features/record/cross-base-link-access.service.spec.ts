import { ForbiddenException } from '@nestjs/common';
import { APP_ROBOT_ID } from '@teable/core';
import { ok } from '@teable/v2-core';
import type { ClsService } from 'nestjs-cls';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { collectLinkPicks } from '../v2/link-picks';
import { CrossBaseLinkAccessService } from './cross-base-link-access.service';

const HOST_TABLE_ID = `tbl${'h'.repeat(16)}`;
const FOREIGN_TABLE_ID = `tbl${'f'.repeat(16)}`;
const OTHER_FOREIGN_TABLE_ID = `tbl${'o'.repeat(16)}`;
const HOST_BASE_ID = `bse${'h'.repeat(16)}`;
const FOREIGN_BASE_ID = `bse${'f'.repeat(16)}`;
const CALLER_ID = `usr${'c'.repeat(16)}`;
const ACCESS_TOKEN_ID = `tkn${'a'.repeat(16)}`;

type LinkFieldRow = {
  id: string;
  name: string;
  dbFieldName: string;
  options: string | null;
  isLookup: boolean | null;
};

const buildService = (
  options: {
    userId?: string | undefined;
    clsValues?: Record<string, unknown>;
    tableMeta?: Array<{ id: string; baseId: string }>;
    linkFields?: LinkFieldRow[];
    validPermissions?: Mock;
    sharedTableIds?: string[];
  } = {}
) => {
  const fieldFindMany = vi.fn().mockResolvedValue(options.linkFields ?? []);
  const tableMetaFindMany = vi.fn().mockResolvedValue(options.tableMeta ?? []);
  const validPermissions = options.validPermissions ?? vi.fn().mockResolvedValue(['record|read']);
  const clsValues: Record<string, unknown> = {
    'user.id': 'userId' in options ? options.userId : CALLER_ID,
    accessTokenId: ACCESS_TOKEN_ID,
    ...options.clsValues,
  };
  const cls = { get: (key: string) => clsValues[key] } as unknown as ClsService;
  const isTableSharedByBaseShare = vi.fn(
    async (_shareId: string, tableId: string) => options.sharedTableIds?.includes(tableId) ?? false
  );
  const validBaseSharePermissions = vi.fn(async (shareId: string, tableId: string) => {
    if (!(await isTableSharedByBaseShare(shareId, tableId))) {
      throw new ForbiddenException(`${tableId} is not accessible via share ${shareId}`);
    }
    return ['record|read'];
  });
  const service = new CrossBaseLinkAccessService(
    {
      txClient: () => ({
        field: { findMany: fieldFindMany },
        tableMeta: { findMany: tableMetaFindMany },
      }),
    } as never,
    { validPermissions, validBaseSharePermissions, isTableSharedByBaseShare } as never,
    cls
  );
  return {
    service,
    fieldFindMany,
    tableMetaFindMany,
    validPermissions,
    validBaseSharePermissions,
  };
};

describe('CrossBaseLinkAccessService', () => {
  it('validates record|read on a foreign table from another base', async () => {
    const { service, validPermissions } = buildService({
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
    });

    await service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID);

    expect(validPermissions).toHaveBeenCalledTimes(1);
    expect(validPermissions).toHaveBeenCalledWith(
      FOREIGN_TABLE_ID,
      ['record|read'],
      ACCESS_TOKEN_ID
    );
  });

  it('propagates the foreign-table rejection to the caller', async () => {
    const rejection = new Error('not allowed to operate record|read');
    const { service } = buildService({
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
      validPermissions: vi.fn().mockRejectedValue(rejection),
    });

    await expect(service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID)).rejects.toBe(
      rejection
    );
  });

  it.each([
    ['a foreign table in the same base', { id: FOREIGN_TABLE_ID, baseId: HOST_BASE_ID }],
    ['the host table itself', { id: HOST_TABLE_ID, baseId: HOST_BASE_ID }],
  ])('skips the permission check for %s', async (_label, extraTableMeta) => {
    const { service, validPermissions } = buildService({
      tableMeta: [{ id: HOST_TABLE_ID, baseId: HOST_BASE_ID }, extraTableMeta],
    });

    await service.assertForeignTableReadable(HOST_TABLE_ID, extraTableMeta.id);

    expect(validPermissions).not.toHaveBeenCalled();
  });

  it('leaves a missing foreign table to the caller not-found handling', async () => {
    const { service, validPermissions } = buildService({
      tableMeta: [{ id: HOST_TABLE_ID, baseId: HOST_BASE_ID }],
    });

    await service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID);

    expect(validPermissions).not.toHaveBeenCalled();
  });

  it.each([
    ['an internal job without a user', undefined],
    ['an app robot token', APP_ROBOT_ID],
  ])('skips both the query and the check for %s', async (_label, userId) => {
    const { service, tableMetaFindMany, validPermissions } = buildService({
      userId,
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
    });

    await service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID);

    expect(validPermissions).not.toHaveBeenCalled();
    expect(tableMetaFindMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a temp-auth base context', 'tempAuthBaseId'],
    ['a share view', 'shareViewId'],
  ])('skips principals scoped by %s', async (_label, clsKey) => {
    const { service, validPermissions } = buildService({
      clsValues: { [clsKey]: 'scoped-value' },
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
    });

    await service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID);

    expect(validPermissions).not.toHaveBeenCalled();
  });

  it("checks a script's base-scoped token like the user it carries", async () => {
    const { service, validPermissions } = buildService({
      clsValues: { tempAuthBaseId: HOST_BASE_ID, baseScopedUserToken: true },
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
      validPermissions: vi.fn().mockRejectedValue(new ForbiddenException()),
    });

    await expect(
      service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID)
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(validPermissions).toHaveBeenCalledTimes(1);
  });

  it('checks only the written link fields and ignores lookups and untouched links', async () => {
    const writtenLinkField: LinkFieldRow = {
      id: `fld${'w'.repeat(16)}`,
      name: 'Written Link',
      dbFieldName: 'col_written_link',
      // The client-supplied baseId claims the host base; the check must trust
      // the table row instead, which places the target in another base.
      options: JSON.stringify({ foreignTableId: FOREIGN_TABLE_ID, baseId: HOST_BASE_ID }),
      isLookup: null,
    };
    const untouchedLinkField: LinkFieldRow = {
      id: `fld${'u'.repeat(16)}`,
      name: 'Untouched Link',
      dbFieldName: 'col_untouched_link',
      options: JSON.stringify({ foreignTableId: OTHER_FOREIGN_TABLE_ID }),
      isLookup: null,
    };
    const lookupField: LinkFieldRow = {
      id: writtenLinkField.id,
      name: writtenLinkField.name,
      dbFieldName: writtenLinkField.dbFieldName,
      options: JSON.stringify({ foreignTableId: OTHER_FOREIGN_TABLE_ID }),
      isLookup: true,
    };
    const { service, validPermissions } = buildService({
      linkFields: [writtenLinkField, untouchedLinkField, lookupField],
      tableMeta: [
        { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
        { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
        { id: OTHER_FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      ],
    });

    await service.assertForeignTablesReadable(HOST_TABLE_ID, [writtenLinkField.id]);

    expect(validPermissions).toHaveBeenCalledTimes(1);
    expect(validPermissions).toHaveBeenCalledWith(
      FOREIGN_TABLE_ID,
      ['record|read'],
      ACCESS_TOKEN_ID
    );
  });
  describe('readableForeignTableIds', () => {
    const SAME_BASE_TABLE_ID = `tbl${'s'.repeat(16)}`;
    const tableMeta = [
      { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
      { id: SAME_BASE_TABLE_ID, baseId: HOST_BASE_ID },
      { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
      { id: OTHER_FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
    ];
    const candidates = [SAME_BASE_TABLE_ID, FOREIGN_TABLE_ID, OTHER_FOREIGN_TABLE_ID];

    it('keeps the host base and the foreign tables the caller can read, and drops the rest', async () => {
      const validPermissions = vi.fn(async (tableId: string) => {
        if (tableId === OTHER_FOREIGN_TABLE_ID) {
          throw new ForbiddenException('not allowed to operate record|read');
        }
        return ['record|read'];
      });
      const { service } = buildService({ tableMeta, validPermissions });

      const readable = await service.readableForeignTableIds(HOST_TABLE_ID, candidates);

      expect([...readable]).toEqual([SAME_BASE_TABLE_ID, FOREIGN_TABLE_ID]);
      expect(validPermissions).toHaveBeenCalledTimes(2);
      expect(validPermissions).toHaveBeenCalledWith(
        FOREIGN_TABLE_ID,
        ['record|read'],
        ACCESS_TOKEN_ID
      );
      expect(validPermissions).not.toHaveBeenCalledWith(
        SAME_BASE_TABLE_ID,
        expect.anything(),
        expect.anything()
      );
    });

    it('places a trashed table in its base as well', async () => {
      const { service, tableMetaFindMany } = buildService({ tableMeta });

      await service.readableForeignTableIds(HOST_TABLE_ID, candidates);

      expect(tableMetaFindMany.mock.calls[0][0].where).toEqual({
        id: { in: [HOST_TABLE_ID, ...candidates] },
      });
    });

    it('leaves out a table that cannot be placed in a base', async () => {
      const { service, validPermissions } = buildService({
        tableMeta: [{ id: HOST_TABLE_ID, baseId: HOST_BASE_ID }],
      });

      const readable = await service.readableForeignTableIds(HOST_TABLE_ID, [FOREIGN_TABLE_ID]);

      expect(readable.size).toBe(0);
      expect(validPermissions).not.toHaveBeenCalled();
    });

    it('returns nothing when the host table itself is unknown', async () => {
      const { service } = buildService({
        tableMeta: [{ id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID }],
      });

      const readable = await service.readableForeignTableIds(HOST_TABLE_ID, [FOREIGN_TABLE_ID]);

      expect(readable.size).toBe(0);
    });

    it('does not turn an infrastructure failure into a refusal', async () => {
      const failure = new Error('connection terminated');
      const { service } = buildService({
        tableMeta,
        validPermissions: vi.fn().mockRejectedValue(failure),
      });

      await expect(service.readableForeignTableIds(HOST_TABLE_ID, candidates)).rejects.toBe(
        failure
      );
    });

    it.each([
      ['an internal job without a user', { userId: undefined }],
      ['a robot', { userId: APP_ROBOT_ID }],
      ['a base-scoped token', { clsValues: { tempAuthBaseId: HOST_BASE_ID } }],
      ['a share view', { clsValues: { shareViewId: 'shrShareView' } }],
    ])('keeps everything for %s, whose reach is decided elsewhere', async (_label, options) => {
      const { service, tableMetaFindMany, validPermissions } = buildService({
        tableMeta,
        validPermissions: vi.fn().mockRejectedValue(new ForbiddenException()),
        ...options,
      });

      const readable = await service.readableForeignTableIds(HOST_TABLE_ID, candidates);

      expect([...readable]).toEqual(candidates);
      expect(tableMetaFindMany).not.toHaveBeenCalled();
      expect(validPermissions).not.toHaveBeenCalled();
    });
  });

  describe('through a project share', () => {
    const shareId = `shr${'s'.repeat(16)}`;
    // both linked tables are in the project of the host table
    const tableMeta = [HOST_TABLE_ID, FOREIGN_TABLE_ID, OTHER_FOREIGN_TABLE_ID].map((id) => ({
      id,
      baseId: HOST_BASE_ID,
    }));
    const linkTo = (id: string, foreignTableId: string): LinkFieldRow => ({
      id,
      name: id,
      dbFieldName: id,
      options: JSON.stringify({ foreignTableId }),
      isLookup: false,
    });
    const linkFields = [
      linkTo('fldShared', FOREIGN_TABLE_ID),
      linkTo('fldUnshared', OTHER_FOREIGN_TABLE_ID),
    ];
    const build = (
      clsValues: Record<string, unknown> = { baseShareId: shareId },
      userId: string = CALLER_ID
    ) =>
      buildService({
        userId,
        tableMeta,
        linkFields,
        clsValues,
        sharedTableIds: [HOST_TABLE_ID, FOREIGN_TABLE_ID],
      });

    /** The shared table shows one record of the table the share leaves out. */
    const shownRecordId = 'recShown';
    const readShownRecords = () => {
      const execute = vi.fn().mockResolvedValue(
        ok({
          records: [{ id: 'recHost', fields: { fldUnshared: [{ id: shownRecordId }] } }],
        })
      );
      return { execute, reader: { queryBus: { execute }, context: {} } as never };
    };
    const picks = (cells: Record<string, unknown>) => collectLinkPicks([Object.entries(cells)]);

    it('lets a caller pick any record of a table the share covers', async () => {
      const { service } = build();
      const { execute, reader } = readShownRecords();

      for (const cell of ['Acme', [{ id: 'recAny' }]]) {
        await service.assertLinkTargetsShared(HOST_TABLE_ID, picks({ fldShared: cell }), reader);
      }
      expect(execute).not.toHaveBeenCalled();
    });

    it('lets a caller pick only the records of another table that the shared one shows', async () => {
      const { service } = build();
      const { reader } = readShownRecords();
      const pick = (cell: unknown) =>
        service.assertLinkTargetsShared(
          HOST_TABLE_ID,
          picks({ fldShared: 'Acme', fldUnshared: cell }),
          reader
        );

      await expect(pick([{ id: shownRecordId }])).resolves.toBeUndefined();
      for (const cell of [
        [{ id: 'recElsewhere' }],
        [{ id: shownRecordId }, { id: 'recElsewhere' }],
        // a title is looked up over there, whichever records the shared table shows
        'Acme',
        [{ id: shownRecordId }, 'Acme'],
      ]) {
        await expect(pick(cell), JSON.stringify(cell)).rejects.toThrow(OTHER_FOREIGN_TABLE_ID);
      }
    });

    it('does not go by what the visitor may read in another project', async () => {
      const { service, validPermissions } = buildService({
        clsValues: { baseShareId: shareId },
        tableMeta: [
          { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
          { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
        ],
        linkFields: [linkTo('fldOtherProject', FOREIGN_TABLE_ID)],
        sharedTableIds: [HOST_TABLE_ID],
      });

      await expect(
        service.assertLinkTargetsShared(
          HOST_TABLE_ID,
          picks({ fldOtherProject: 'Acme' }),
          readShownRecords().reader
        )
      ).rejects.toThrow(FOREIGN_TABLE_ID);
      expect(validPermissions).not.toHaveBeenCalled();
    });

    it('checks nothing without a share, or when no link field is written', async () => {
      const { execute, reader } = readShownRecords();
      const member = build({});
      await member.service.assertLinkTargetsShared(
        HOST_TABLE_ID,
        picks({ fldUnshared: 'Acme' }),
        reader
      );
      const visitor = build();
      await visitor.service.assertLinkTargetsShared(HOST_TABLE_ID, picks({}), reader);
      await visitor.service.assertLinkTargetsShared(
        HOST_TABLE_ID,
        picks({ fldText: 'Acme', fldUnshared: null }),
        reader
      );

      expect(member.fieldFindMany).not.toHaveBeenCalled();
      expect(member.validBaseSharePermissions).not.toHaveBeenCalled();
      expect(visitor.validBaseSharePermissions).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it('reads one linked table only when the share covers it', async () => {
      const { service } = build();

      await expect(
        service.assertForeignTableReadable(HOST_TABLE_ID, FOREIGN_TABLE_ID)
      ).resolves.toBeUndefined();
      await expect(
        service.assertForeignTableReadable(HOST_TABLE_ID, OTHER_FOREIGN_TABLE_ID)
      ).rejects.toThrow(OTHER_FOREIGN_TABLE_ID);
    });

    it.each([
      ['a visitor', CALLER_ID, {}],
      ['a robot', APP_ROBOT_ID, {}],
      ['a base-scoped internal token', CALLER_ID, { tempAuthBaseId: HOST_BASE_ID }],
    ])('keeps the linked tables the share covers for %s', async (_, userId, clsValues) => {
      const { service, validPermissions } = build({ baseShareId: shareId, ...clsValues }, userId);

      const readable = await service.readableForeignTableIds(HOST_TABLE_ID, [
        FOREIGN_TABLE_ID,
        OTHER_FOREIGN_TABLE_ID,
      ]);

      expect([...readable]).toEqual([FOREIGN_TABLE_ID]);
      expect(validPermissions).not.toHaveBeenCalled();
    });
  });

  describe('readableTableIdsFromBase', () => {
    const sameBaseTableId = `tbl${'s'.repeat(16)}`;
    const tableMeta = [
      { id: sameBaseTableId, baseId: HOST_BASE_ID },
      { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
    ];
    const candidates = [sameBaseTableId, FOREIGN_TABLE_ID];
    const refuse = () => vi.fn().mockRejectedValue(new ForbiddenException());

    it('keeps the tables of the base and drops another base the caller cannot read', async () => {
      const { service, validPermissions } = buildService({
        tableMeta,
        validPermissions: refuse(),
      });

      const readable = await service.readableTableIdsFromBase(HOST_BASE_ID, candidates);

      expect([...readable]).toEqual([sameBaseTableId]);
      expect(validPermissions).toHaveBeenCalledTimes(1);
      expect(validPermissions).toHaveBeenCalledWith(
        FOREIGN_TABLE_ID,
        ['record|read'],
        ACCESS_TOKEN_ID
      );
    });

    // Owner of the base it is scoped to, and of nothing else.
    it.each([
      ['an automation or app robot', { userId: APP_ROBOT_ID }],
      [
        'a base-scoped internal token carrying a real user',
        { clsValues: { tempAuthBaseId: HOST_BASE_ID } },
      ],
    ])('checks %s against the other base', async (_label, extra) => {
      const { service } = buildService({ ...extra, tableMeta, validPermissions: refuse() });

      const readable = await service.readableTableIdsFromBase(HOST_BASE_ID, candidates);

      expect([...readable]).toEqual([sameBaseTableId]);
    });

    it.each([
      ['an internal job without a user', { userId: undefined }],
      ['a share view', { clsValues: { shareViewId: 'shrShareView' } }],
    ])('keeps everything for %s', async (_label, extra) => {
      const { service, validPermissions } = buildService({
        ...extra,
        tableMeta,
        validPermissions: refuse(),
      });

      const readable = await service.readableTableIdsFromBase(HOST_BASE_ID, candidates);

      expect([...readable]).toEqual(candidates);
      expect(validPermissions).not.toHaveBeenCalled();
    });
  });

  describe('assertForeignTablesReadableFromBase', () => {
    it('checks record|read on each foreign table outside the base the table is created in', async () => {
      const { service, validPermissions, tableMetaFindMany } = buildService({
        tableMeta: [
          { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
          { id: OTHER_FOREIGN_TABLE_ID, baseId: HOST_BASE_ID },
        ],
      });

      await service.assertForeignTablesReadableFromBase(HOST_BASE_ID, [
        FOREIGN_TABLE_ID,
        OTHER_FOREIGN_TABLE_ID,
      ]);

      expect(tableMetaFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: [FOREIGN_TABLE_ID, OTHER_FOREIGN_TABLE_ID] }, deletedTime: null },
        })
      );
      expect(validPermissions).toHaveBeenCalledTimes(1);
      expect(validPermissions).toHaveBeenCalledWith(
        FOREIGN_TABLE_ID,
        ['record|read'],
        ACCESS_TOKEN_ID
      );
    });

    it('propagates the refusal', async () => {
      const rejection = new ForbiddenException('not allowed to operate record|read');
      const { service } = buildService({
        tableMeta: [{ id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID }],
        validPermissions: vi.fn().mockRejectedValue(rejection),
      });

      await expect(
        service.assertForeignTablesReadableFromBase(HOST_BASE_ID, [FOREIGN_TABLE_ID])
      ).rejects.toBe(rejection);
    });

    it('leaves a missing foreign table to the caller not-found handling', async () => {
      const { service, validPermissions } = buildService({ tableMeta: [] });

      await service.assertForeignTablesReadableFromBase(HOST_BASE_ID, [FOREIGN_TABLE_ID]);

      expect(validPermissions).not.toHaveBeenCalled();
    });

    it('does not check a user-less internal job (import, duplication)', async () => {
      const { service, tableMetaFindMany, validPermissions } = buildService({
        userId: undefined,
        tableMeta: [{ id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID }],
      });

      await service.assertForeignTablesReadableFromBase(HOST_BASE_ID, [FOREIGN_TABLE_ID]);

      expect(tableMetaFindMany).not.toHaveBeenCalled();
      expect(validPermissions).not.toHaveBeenCalled();
    });

    it.each([
      ['an app robot (scoped to one base)', { userId: APP_ROBOT_ID }],
      [
        'a base-scoped internal token carrying a real user',
        { clsValues: { tempAuthBaseId: HOST_BASE_ID } },
      ],
    ])('still checks %s against the foreign base', async (_label, extra) => {
      const { service, validPermissions } = buildService({
        ...extra,
        tableMeta: [{ id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID }],
      });

      await service.assertForeignTablesReadableFromBase(HOST_BASE_ID, [FOREIGN_TABLE_ID]);

      expect(validPermissions).toHaveBeenCalledWith(
        FOREIGN_TABLE_ID,
        ['record|read'],
        ACCESS_TOKEN_ID
      );
    });
  });

  describe('assertNewForeignTableReference', () => {
    const tableMeta = [
      { id: HOST_TABLE_ID, baseId: HOST_BASE_ID },
      { id: FOREIGN_TABLE_ID, baseId: FOREIGN_BASE_ID },
    ];

    it.each([
      ['a robot', { userId: APP_ROBOT_ID }],
      ['a base-scoped token with a real user', { clsValues: { tempAuthBaseId: HOST_BASE_ID } }],
    ])('checks the foreign base for %s', async (_label, extra) => {
      const { service, validPermissions } = buildService({ ...extra, tableMeta });

      await service.assertNewForeignTableReference(HOST_TABLE_ID, FOREIGN_TABLE_ID);

      expect(validPermissions).toHaveBeenCalledWith(
        FOREIGN_TABLE_ID,
        ['record|read'],
        ACCESS_TOKEN_ID
      );
    });

    it.each([
      ['a user-less internal job', { userId: undefined }],
      ['a share view', { clsValues: { shareViewId: 'shrShareView' } }],
    ])('does not check %s', async (_label, extra) => {
      const { service, validPermissions } = buildService({ ...extra, tableMeta });

      await service.assertNewForeignTableReference(HOST_TABLE_ID, FOREIGN_TABLE_ID);

      expect(validPermissions).not.toHaveBeenCalled();
    });
  });
});
