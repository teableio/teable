import { TemplateRolePermission } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import { TablePermissionService } from './table-permission.service';

describe('TablePermissionService.getPermission', () => {
  const createService = (
    permissionService: Record<string, unknown>,
    clsValues: Record<string, unknown> = {}
  ) => {
    const cls = { get: vi.fn((key: string) => clsValues[key]) };
    const service = new TablePermissionService(
      cls as never,
      {} as never,
      permissionService as never
    );
    return { service, cls };
  };

  it('uses the higher space role when a department grants a lower base role', async () => {
    const { service } = createService({
      getUpperIdByBaseId: vi.fn().mockResolvedValue({ spaceId: 'spcA' }),
      getRoleByBaseId: vi.fn().mockResolvedValue('viewer'),
      getRoleBySpaceId: vi.fn().mockResolvedValue('owner'),
    });
    const getPermissionByRole = vi
      .spyOn(service, 'getPermissionByRole')
      .mockResolvedValue({} as never);

    await service.getPermission('bseA', 'tblA');

    expect(getPermissionByRole).toHaveBeenCalledWith('tblA', 'owner');
  });

  it('keeps the base role when it is higher than the space role', async () => {
    const { service } = createService({
      getUpperIdByBaseId: vi.fn().mockResolvedValue({ spaceId: 'spcA' }),
      getRoleByBaseId: vi.fn().mockResolvedValue('editor'),
      getRoleBySpaceId: vi.fn().mockResolvedValue('viewer'),
    });
    const getPermissionByRole = vi
      .spyOn(service, 'getPermissionByRole')
      .mockResolvedValue({} as never);

    await service.getPermission('bseA', 'tblA');

    expect(getPermissionByRole).toHaveBeenCalledWith('tblA', 'editor');
  });

  it('falls back to the space role for a user without a base collaborator', async () => {
    const { service } = createService({
      getUpperIdByBaseId: vi.fn().mockResolvedValue({ spaceId: 'spcA' }),
      getRoleByBaseId: vi.fn().mockResolvedValue(null),
      getRoleBySpaceId: vi.fn().mockResolvedValue('creator'),
    });
    const getPermissionByRole = vi
      .spyOn(service, 'getPermissionByRole')
      .mockResolvedValue({} as never);

    await service.getPermission('bseA', 'tblA');

    expect(getPermissionByRole).toHaveBeenCalledWith('tblA', 'creator');
  });

  it('rejects a user with neither a base nor a space role', async () => {
    const { service } = createService({
      getUpperIdByBaseId: vi.fn().mockResolvedValue({ spaceId: 'spcA' }),
      getRoleByBaseId: vi.fn().mockResolvedValue(null),
      getRoleBySpaceId: vi.fn().mockResolvedValue(null),
    });

    await expect(service.getPermission('bseA', 'tblA')).rejects.toThrow('Role not found');
  });

  it('returns template read-only permissions for template requests', async () => {
    const getUpperIdByBaseId = vi.fn();
    const { service } = createService({ getUpperIdByBaseId }, { template: { baseId: 'bseA' } });

    const result = await service.getPermission('bseA', 'tblA');

    expect(getUpperIdByBaseId).not.toHaveBeenCalled();
    expect(result.table['table|read']).toBe(TemplateRolePermission['table|read']);
    expect(result.table['table|delete']).toBe(false);
    expect(result.record['record|create']).toBe(false);
  });

  it('augments template permissions with CLS permissions for base share requests', async () => {
    const getUpperIdByBaseId = vi.fn();
    const { service } = createService(
      { getUpperIdByBaseId },
      {
        baseShare: { baseId: 'bseA' },
        permissions: ['record|create', 'record|comment'],
      }
    );

    const result = await service.getPermission('bseA', 'tblA');

    expect(getUpperIdByBaseId).not.toHaveBeenCalled();
    expect(result.record['record|create']).toBe(true);
    expect(result.record['record|comment']).toBe(true);
    expect(result.record['record|delete']).toBe(false);
  });

  it('maps role permissions into table, field, record, and view groups', async () => {
    const { service } = createService({});

    const result = await service.getPermissionByRole('tblA', 'owner');

    expect(result.table['table|update']).toBe(true);
    expect(result.field['field|create']).toBe(true);
    expect(result.record['record|delete']).toBe(true);
    expect(result.view['view|create']).toBe(true);
  });
});
