import type { Action, IFilter } from '@teable/core';

export const linkFieldReadActions: Action[] = ['table|read', 'record|read', 'field|read'];

/**
 * Target-side authority matrix policy for an authenticated collaborator's link
 * picker. `null` from resolveTargetAccess means no enabled matrix restricts the
 * target base, so the existing share credential is the ceiling.
 */
export type LinkPickerTargetAccess =
  | { allowed: false }
  | { allowed: true; rowFilter: IFilter | null; hiddenFieldIds: string[] };

// The enterprise edition can authorize a collaborator through department membership
// and resolve the target table's authority matrix for link picker reads.
export abstract class DepartmentLinkFieldAccess {
  abstract canRead(tableId: string, fieldId: string, userId: string): Promise<boolean>;

  /**
   * Resolve the target table's matrix for the current caller. The community
   * edition has no matrix and does not provide this service.
   */
  abstract resolveTargetAccess(tableId: string): Promise<LinkPickerTargetAccess | null>;
}
