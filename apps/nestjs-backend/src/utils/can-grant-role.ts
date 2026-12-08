import { canManageRole, type IRole } from '@teable/core';

/**
 * A role a user may grant others: the one they hold, or a lower one.
 *
 * Lives here rather than in collaborator.service: EE replaces that module, so a
 * named export from it does not reach the community modules that import it.
 */
export const canGrantRole = (userRole: IRole, role: string): boolean =>
  userRole === role || canManageRole(userRole, role);
