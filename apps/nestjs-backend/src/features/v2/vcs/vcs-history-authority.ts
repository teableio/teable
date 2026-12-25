import type { Action } from '@teable/core';
import type { ActorId, BaseId, DomainError, Result } from '@teable/v2-core';
import type { IVcsHistoryTableScope, IVcsRecordHistoryWindow } from '@teable/v2-vcs/server';

export const VCS_TABLE_VISIBILITY = Symbol('VCS_TABLE_VISIBILITY');

export interface IVcsTableVisibility {
  /** Undefined leaves candidate selection to the caller's role, token and share checks. */
  resolveReadableTableIds(
    baseId: BaseId,
    actorId: ActorId,
    tableIds: readonly string[]
  ): Promise<Result<ReadonlySet<string> | undefined, DomainError>>;
}

export const VCS_HISTORY_AUTHORITY = Symbol('VCS_HISTORY_AUTHORITY');

export interface IVcsHistoryAuthority {
  resolveRecordHistoryWindow(spaceId: string): Promise<IVcsRecordHistoryWindow>;
  resolveTableGrant(
    baseId: string,
    tableId: string
  ): Promise<{
    readonly actions: readonly Action[];
    readonly historyFieldsForRecords?: IVcsHistoryTableScope['historyFieldsForRecords'];
  }>;
}
