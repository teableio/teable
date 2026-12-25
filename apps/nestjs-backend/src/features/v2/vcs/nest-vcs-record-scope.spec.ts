import type { Action } from '@teable/core';
import type { PrismaService } from '@teable/db-main-prisma';
import { ActorId, BaseId, ok, startOperationAttribution, v2CoreTokens } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { ClsService } from 'nestjs-cls';
import { describe, expect, it, vi } from 'vitest';

import type { IClsStore } from '../../../types/cls';
import type { PermissionService } from '../../auth/permission.service';
import { NestVcsAccessPolicy } from './nest-vcs-access-policy.service';

const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
const ctx = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('usr_scope')._unsafeUnwrap(),
};
const table = { id: () => 'tblScoped' };

const accessWith = (granted: Action[], visible?: string[]) => {
  const getPermissions = vi.fn(async () => granted);
  const policy = new NestVcsAccessPolicy(
    {
      tableMeta: { findMany: async () => [{ id: 'tblScoped', baseId: baseId.toString() }] },
    } as unknown as PrismaService,
    {
      getPermissions,
      validPermissions: async () => granted,
      getBaseShareVisibleResourceIds: async () => visible,
    } as unknown as PermissionService,
    {
      get: (key: string) => (key === 'accessTokenId' ? 'acoScoped' : undefined),
    } as unknown as ClsService<IClsStore>
  );
  const container = {
    resolve: () => ({
      execute: async () => ok({ tables: [table] }),
      prepare: async () => ok({ guard: async () => ok(undefined), getScope: () => ok(undefined) }),
    }),
    isRegistered: (token: unknown) => token === v2CoreTokens.recordQueryPluginRunner,
  } as unknown as DependencyContainer;
  return { access: policy.forContainer(container), getPermissions };
};

const resolve = async (granted: Action[]) => {
  const { access, getPermissions } = accessWith(granted);
  const scopes = await access.resolveReadableTables(ctx, baseId);
  expect(getPermissions).toHaveBeenCalledWith('tblScoped', 'acoScoped');
  return scopes._unsafeUnwrap();
};

describe('Nest VCS record scope', () => {
  it('serves the records of a table the caller may read in full', async () => {
    expect(await resolve(['table|read', 'field|read', 'record|read'])).toEqual([
      { table, tableId: 'tblScoped', isRowFiltered: false },
    ]);
  });

  it.each<[string, Action[]]>([
    ['records', ['table|read', 'field|read']],
    ['fields', ['table|read', 'record|read']],
  ])('keeps a table to its schema when its %s are out of reach', async (_what, granted) => {
    expect(await resolve(granted)).toMatchObject([
      { tableId: 'tblScoped', readableFieldIds: [], isRowFiltered: true },
    ]);
  });

  it('leaves out a table the caller may not see', async () => {
    expect(await resolve(['field|read', 'record|read'])).toEqual([]);
  });

  it.each<[string, Action[], string[] | undefined, boolean]>([
    ['the caller reads', ['table|read', 'field|read', 'record|read'], undefined, true],
    ['the token does not show', ['field|read', 'record|read'], undefined, false],
    ['the share does not show', ['table|read', 'field|read', 'record|read'], [], false],
  ])('decides on edits to a table %s', async (_what, reads, visible, allowed) => {
    const { access } = accessWith([...reads, 'record|update', 'record|delete'], visible);
    const none = {
      ...{ fieldsAdded: [], fieldsUpdated: [], fieldsDeleted: [] },
      ...{ viewsAdded: [], viewsUpdated: [], viewsDeleted: [] },
      ...{ recordsAdded: [], recordsUpdated: [], recordsDeleted: [] },
      tableId: 'tblScoped',
    };
    const cellChanges = [{ fieldId: 'fldScoped', before: 'a guess', after: 'x' }];
    const before = { id: 'recScoped', fields: { fldScoped: 'a guess' } };
    for (const edit of [
      { recordsUpdated: [{ recordId: 'recScoped', cellChanges }] },
      { recordsDeleted: [{ recordId: 'recScoped', before }] },
    ]) {
      const tablesUpdated = [{ ...none, ...edit }];
      const patch = { tablesAdded: [], tablesDeleted: [], tablesUpdated };
      const result = await access.assertCanApplyPatch(ctx, baseId, patch);
      expect(result.isOk()).toBe(allowed);
      if (result.isErr()) expect(result.error).toMatchObject({ code: 'vcs.forbidden' });
    }
  });
});
