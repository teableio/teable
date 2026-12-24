import { HttpException, Injectable } from '@nestjs/common';
import { FieldType, isRobot } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import type { IClsStore } from '../../types/cls';
import { PermissionService } from '../auth/permission.service';

interface ILinkFieldRow {
  id: string;
  name: string;
  dbFieldName: string;
  options: string | null;
  isLookup: boolean | null;
}

const matchesKey = (field: ILinkFieldRow, keys: Set<string> | undefined) =>
  !keys || keys.has(field.id) || keys.has(field.name) || keys.has(field.dbFieldName);

const collectForeignTableIds = (
  fields: ILinkFieldRow[],
  keys: Set<string> | undefined
): Set<string> => {
  const foreignTableIds = new Set<string>();
  for (const field of fields) {
    if (field.isLookup || !field.options || !matchesKey(field, keys)) {
      continue;
    }
    const options = JSON.parse(field.options) as { foreignTableId?: string };
    if (options.foreignTableId) {
      foreignTableIds.add(options.foreignTableId);
    }
  }
  return foreignTableIds;
};

export const CROSS_BASE_LINK_FOREIGN_TABLE_READ_FORBIDDEN =
  'cross_base_link.foreign_table_read_forbidden';

/**
 * Inside one base, reading a foreign table is covered by the caller's role on
 * the base; across bases it is not, and the request guard only checks the host
 * table. Two places reach into the foreign table and repeat that check here:
 * - writing a link cell by title (typecast, paste) looks the titles up there,
 *   an existence and title oracle otherwise (GHSA-vqm3-2pqv-cx89);
 * - creating or converting a link, lookup or rollup field makes the foreign
 *   values readable through the host table (GHSA-p8x2-vpf5-3f6x).
 * Whether a foreign table is in another base comes from the table itself, never
 * from the `baseId` a client put in the link options.
 *
 * Callers:
 * - v1 write paths call this service directly (typecast, field supplement);
 * - v2 record writes reach it through `CrossBaseLinkAccessRecordWritePlugin`,
 *   so no v2 entry point has to remember the call itself.
 */
@Injectable()
export class CrossBaseLinkAccessService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly permissionService: PermissionService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  /**
   * Principals whose reach is decided elsewhere are not checked here:
   * - no user: an internal job (import, duplication, ...), not a caller probing another base;
   * - robots (automation/app tokens): no collaborator rows, scoped by tempAuthBaseId (a
   *   script's base-scoped token carries a real user and is checked like that user);
   * - share views: the share decides which linked records its visitors may pick.
   */
  private isExempt(): boolean {
    const userId = this.cls.get('user.id');
    return (
      !userId ||
      isRobot(userId) ||
      (Boolean(this.cls.get('tempAuthBaseId')) && !this.cls.get('baseScopedUserToken')) ||
      Boolean(this.cls.get('shareViewId'))
    );
  }

  /**
   * Admission exemption for introducing a NEW cross-base reference. Unlike {@link isExempt}
   * it does not wave through robots or base-scoped internal tokens: those are the principals
   * that must still be checked against the foreign base. Only a user-less internal job and a
   * share context are exempt.
   */
  private isAdmissionExempt(): boolean {
    return !this.cls.get('user.id') || Boolean(this.cls.get('shareViewId'));
  }

  /**
   * @param fieldKeys the fields the write touches, as ids, names or db field
   * names; omit to check every link field of the table.
   */
  async assertForeignTablesReadable(tableId: string, fieldKeys?: Iterable<string>) {
    if (this.isExempt()) {
      return;
    }
    const keys = fieldKeys ? new Set(fieldKeys) : undefined;
    if (keys?.size === 0) {
      return;
    }

    const prisma = this.prismaService.txClient();
    const linkFields = await prisma.field.findMany({
      where: { tableId, type: FieldType.Link, deletedTime: null },
      select: { id: true, name: true, dbFieldName: true, options: true, isLookup: true },
    });
    await this.assertReadableAcrossBases(tableId, collectForeignTableIds(linkFields, keys));
  }

  /**
   * A caller-facing read of one foreign table (filter-link, field read). The same
   * exemptions as the link-cell write path: a robot or share reading inside what it
   * was already scoped to is settled elsewhere.
   */
  async assertForeignTableReadable(tableId: string, foreignTableId: string) {
    if (this.isExempt()) {
      return;
    }
    await this.assertReadableAcrossBases(tableId, new Set([foreignTableId]));
  }

  /**
   * Admission of a NEW foreign-table reference on a field being created or converted.
   * Narrower than {@link isExempt}: a base-scoped internal token (chat script) carries
   * a real user whose own `record|read` must decide, and an App/automation robot is
   * scoped to one base, so a reference reaching another base is denied by the same
   * permission check (the robot holds no role on the foreign base). Only a user-less
   * internal job (import, duplication) and a share context stay exempt.
   */
  async assertNewForeignTableReference(tableId: string, foreignTableId: string) {
    if (this.isAdmissionExempt()) {
      return;
    }
    await this.assertReadableAcrossBases(tableId, new Set([foreignTableId]));
  }

  /**
   * The foreign tables among `foreignTableIds` whose records the caller may read
   * through `tableId`: those of the host's own base, and those of another base
   * where the caller holds record|read. For a read that spans several link fields
   * at once (the titles behind a filter), where one unreadable foreign base should
   * cost its own rows and not the whole response. A table that cannot be placed in
   * a base is left out.
   */
  async readableForeignTableIds(
    tableId: string,
    foreignTableIds: Iterable<string>
  ): Promise<Set<string>> {
    const candidates = new Set(foreignTableIds);
    if (this.isExempt() || !candidates.size) {
      return candidates;
    }
    // Trashed tables included: their base still decides who may read them.
    const tables = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: [tableId, ...candidates] } },
      select: { id: true, baseId: true },
    });
    const baseIdByTable = new Map(tables.map(({ id, baseId }) => [id, baseId]));
    const hostBaseId = baseIdByTable.get(tableId);
    if (!hostBaseId) {
      return new Set();
    }
    return this.readableFromBase(hostBaseId, candidates, baseIdByTable);
  }

  /**
   * The same for a read made from a whole base rather than one of its tables (the base's
   * diagram): the tables of `baseId` itself, and those of another base the caller may read.
   * Exempt only as admission is: a robot or a base-scoped internal token holds owner on
   * `baseId` alone, so another base's schema is still its own access to decide.
   */
  async readableTableIdsFromBase(baseId: string, tableIds: Iterable<string>): Promise<Set<string>> {
    const candidates = new Set(tableIds);
    if (this.isAdmissionExempt() || !candidates.size) {
      return candidates;
    }
    const tables = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: [...candidates] } },
      select: { id: true, baseId: true },
    });
    return this.readableFromBase(
      baseId,
      candidates,
      new Map(tables.map(({ id, baseId: tableBaseId }) => [id, tableBaseId]))
    );
  }

  private async readableFromBase(
    hostBaseId: string,
    candidates: Set<string>,
    baseIdByTable: ReadonlyMap<string, string>
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    for (const foreignTableId of candidates) {
      const foreignBaseId = baseIdByTable.get(foreignTableId);
      if (!foreignBaseId) {
        continue;
      }
      if (foreignBaseId === hostBaseId || (await this.canReadRecords(foreignTableId))) {
        readable.add(foreignTableId);
      }
    }
    return readable;
  }

  private async canReadRecords(tableId: string): Promise<boolean> {
    try {
      await this.permissionService.validPermissions(
        tableId,
        ['record|read'],
        this.cls.get('accessTokenId')
      );
      return true;
    } catch (error) {
      // A refusal is an answer; anything else (the database, say) is not.
      if (error instanceof HttpException) {
        return false;
      }
      throw error;
    }
  }

  /**
   * For the fields of a table about to be created in `baseId`. The table has no
   * row yet, so the base it is created in stands in for it.
   */
  async assertForeignTablesReadableFromBase(baseId: string, foreignTableIds: Iterable<string>) {
    if (this.isAdmissionExempt()) {
      return;
    }
    const candidates = new Set(foreignTableIds);
    if (!candidates.size) {
      return;
    }
    const tables = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: [...candidates] }, deletedTime: null },
      select: { id: true, baseId: true },
    });
    await this.assertReadableFromBase(
      baseId,
      candidates,
      new Map(tables.map(({ id, baseId: tableBaseId }) => [id, tableBaseId]))
    );
  }

  private async assertReadableAcrossBases(tableId: string, foreignTableIds: Set<string>) {
    foreignTableIds.delete(tableId);
    if (!foreignTableIds.size) {
      return;
    }
    const tables = await this.prismaService.txClient().tableMeta.findMany({
      where: { id: { in: [tableId, ...foreignTableIds] }, deletedTime: null },
      select: { id: true, baseId: true },
    });
    const baseIdByTable = new Map(tables.map(({ id, baseId }) => [id, baseId]));
    const hostBaseId = baseIdByTable.get(tableId);
    if (!hostBaseId) {
      return;
    }
    await this.assertReadableFromBase(hostBaseId, foreignTableIds, baseIdByTable);
  }

  private async assertReadableFromBase(
    hostBaseId: string,
    foreignTableIds: Iterable<string>,
    baseIdByTable: ReadonlyMap<string, string>
  ) {
    for (const foreignTableId of foreignTableIds) {
      const foreignBaseId = baseIdByTable.get(foreignTableId);
      // A missing foreign table is left to the caller's own not-found handling.
      if (!foreignBaseId || foreignBaseId === hostBaseId) {
        continue;
      }
      await this.permissionService.validPermissions(
        foreignTableId,
        ['record|read'],
        this.cls.get('accessTokenId')
      );
    }
  }
}
