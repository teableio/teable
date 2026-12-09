import { Role } from '@teable/core';
import { describe, expect, it } from 'vitest';
import { canGrantRole } from './can-grant-role';

describe('canGrantRole', () => {
  it('lets a user grant the role they hold', () => {
    expect(canGrantRole(Role.Creator, Role.Creator)).toBe(true);
  });

  it('lets a user grant a lower role', () => {
    expect(canGrantRole(Role.Creator, Role.Editor)).toBe(true);
    expect(canGrantRole(Role.Owner, Role.Viewer)).toBe(true);
  });

  it('refuses a role above the one the user holds', () => {
    expect(canGrantRole(Role.Creator, Role.Owner)).toBe(false);
    expect(canGrantRole(Role.Viewer, Role.Editor)).toBe(false);
  });
});
