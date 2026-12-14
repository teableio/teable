import {
  COMPUTE_PAUSED_WRITE_BLOCKED_CODE,
  domainError,
  type ComputedOutboxPauseWritePolicy,
  type DomainError,
  type IExecutionContext,
} from '@teable/v2-core';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

export const COMPUTED_UPDATE_PAUSE_SCOPE_TABLE = 'computed_update_pause_scope';

export const computedUpdatePauseScopeTypes = ['space', 'base', 'table', 'field'] as const;

export type ComputedUpdatePauseScopeType = (typeof computedUpdatePauseScopeTypes)[number];

export const computedUpdatePauseModes = ['pause', 'cancel'] as const;
export type ComputedUpdatePauseMode = (typeof computedUpdatePauseModes)[number];

export { computedOutboxPauseWritePolicies as computedUpdatePauseWritePolicies } from '@teable/v2-core';
export type ComputedUpdatePauseWritePolicy = ComputedOutboxPauseWritePolicy;

export const DEFAULT_COMPUTED_PAUSE_WRITE_POLICY: ComputedUpdatePauseWritePolicy = 'allow_bounded';

/** Pending outbox rows at which an `allow_bounded` pause auto-releases instead of 503ing writes. */
export const DEFAULT_COMPUTED_PAUSE_BACKLOG_WATERMARK = 1000;

export type ComputedUpdatePauseScope = {
  id: string;
  scopeType: ComputedUpdatePauseScopeType;
  scopeId: string;
  scopeName: string | null;
  tableId: string | null;
  mode: ComputedUpdatePauseMode;
  baseId: string | null;
  baseName: string | null;
  spaceId: string | null;
  spaceName: string | null;
  pausedAt: Date;
  pausedBy: string | null;
  resumeAt: Date | null;
  reason: string | null;
  writePolicy: ComputedUpdatePauseWritePolicy;
  updatedAt: Date;
  updatedBy: string | null;
  active: boolean;
};

export type PauseComputedUpdateScopeParams = {
  scopeType: ComputedUpdatePauseScopeType;
  scopeId: string;
  resumeAt?: Date | null;
  /** Relative to the routed database clock when no absolute expiry is supplied. */
  durationMs?: number;
  reason?: string | null;
  actor?: string | null;
  writePolicy?: ComputedUpdatePauseWritePolicy;
};

export type CancelComputedUpdateFieldParams = {
  fieldId: string;
  actor?: string | null;
  reason?: string | null;
};

export type ResumeComputedUpdateScopeParams = {
  scopeType: ComputedUpdatePauseScopeType;
  scopeId: string;
  actor?: string | null;
  releaseReason?: string | null;
};

export type ReleaseComputedUpdatePauseLeaseParams = {
  leaseId: string;
  actor?: string | null;
  releaseReason?: string | null;
};

export type ExtendComputedUpdatePauseLeaseParams = {
  leaseId: string;
  durationMs: number;
  actor?: string | null;
};

export type ListComputedUpdatePauseScopesParams = {
  activeOnly?: boolean;
  scopeTypes?: ReadonlyArray<ComputedUpdatePauseScopeType>;
};

export type AdmitComputedWriteParams = {
  tableId: string;
  baseId: string;
  backlogWatermark?: number;
};

export const parseComputedUpdatePauseWritePolicy = (
  value: string | null | undefined
): ComputedUpdatePauseWritePolicy =>
  value === 'block' ? 'block' : DEFAULT_COMPUTED_PAUSE_WRITE_POLICY;

export const computedPausedWriteBlockedError = (details: {
  leaseId: string;
  scopeType: ComputedUpdatePauseScopeType;
  scopeId: string;
  reason: string | null;
  retryAt: string | null;
}): DomainError =>
  domainError.conflict({
    code: COMPUTE_PAUSED_WRITE_BLOCKED_CODE,
    message:
      'Computation is paused; writes that require computed propagation are blocked until the pause resumes',
    localization: { i18nKey: 'httpErrors.computed.pausedWriteBlocked' },
    details: {
      ...details,
      writePolicy: 'block' as const,
    },
  });

export interface IComputedUpdatePauseRegistry {
  pauseScope(
    params: PauseComputedUpdateScopeParams,
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope, DomainError>>;

  cancelField(
    params: CancelComputedUpdateFieldParams,
    context?: IExecutionContext
  ): Promise<Result<{ lease: ComputedUpdatePauseScope; parkedTaskCount: number }, DomainError>>;

  /** Hold field control fences for the caller's computation transaction. */
  getActiveFieldPause(
    fieldIds: readonly string[],
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>>;

  resumeScope(
    params: ResumeComputedUpdateScopeParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>>;

  releaseLease(
    params: ReleaseComputedUpdatePauseLeaseParams,
    context?: IExecutionContext
  ): Promise<Result<boolean, DomainError>>;

  extendLease(
    params: ExtendComputedUpdatePauseLeaseParams,
    context?: IExecutionContext
  ): Promise<Result<ComputedUpdatePauseScope | null, DomainError>>;

  listScopes(
    params?: ListComputedUpdatePauseScopesParams,
    context?: IExecutionContext
  ): Promise<Result<ReadonlyArray<ComputedUpdatePauseScope>, DomainError>>;

  /**
   * User-write admission for a seed table. `block` fails with
   * COMPUTE_PAUSED_WRITE_BLOCKED. `allow_bounded` auto-releases at the backlog
   * watermark so a pause cannot grow into a generic 503.
   *
   * Must run on the caller transaction's connection when `context` carries one:
   * a nested checkout already holds that connection, and a second checkout from
   * a small (BYODB) pool would wait on itself until it times out. Outside a
   * transaction the pool handle keeps the auto-release committing on its own.
   */
  admitComputedWrite(
    params: AdmitComputedWriteParams,
    context?: IExecutionContext
  ): Promise<Result<void, DomainError>>;
}

export const noopComputedUpdatePauseRegistry: IComputedUpdatePauseRegistry = {
  pauseScope: async () =>
    err(domainError.notImplemented({ message: 'Computed pause registry is not configured' })),
  cancelField: async () =>
    err(domainError.notImplemented({ message: 'Computed field cancellation is not configured' })),
  getActiveFieldPause: async () => ok(null),
  resumeScope: async () => ok(false),
  releaseLease: async () => ok(false),
  extendLease: async () => ok(null),
  listScopes: async () => ok([]),
  admitComputedWrite: async () => ok(undefined),
};
