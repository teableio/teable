import { inject, injectable } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  domainError,
  isDomainError,
  type DomainError,
  type DomainErrorTag,
} from '../../domain/shared/DomainError';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import * as SchemaOperationRepositoryPort from '../../ports/SchemaOperationRepository';
import {
  normalizeSchemaOperationWorkerLane,
  type SchemaOperationPhase,
  type SchemaOperationRecord,
  type SchemaOperationStatus,
  type SchemaOperationType,
} from '../../ports/SchemaOperationRepository';
import { v2CoreTokens } from '../../ports/tokens';

export type SchemaOperationHandlerResult = {
  phase?: SchemaOperationPhase;
  result?: unknown;
  /** Handler atomically published capability + completed its fenced operation. */
  managedCompletion?: SchemaOperationRecord;
};

export interface ISchemaOperationHandler {
  readonly type: SchemaOperationType | ReadonlyArray<SchemaOperationType>;
  run(
    context: IExecutionContext,
    operation: SchemaOperationRecord
  ): Promise<Result<SchemaOperationHandlerResult | void, DomainError>>;
}

export type SchemaOperationRunnerOptions = {
  workerId?: string;
  workerLane?: string;
  now?: Date;
  staleRunningBefore?: Date;
};

export type SchemaOperationRunNextResult =
  | {
      status: 'idle';
      reason: 'no_handler' | 'unsupported' | 'empty';
    }
  | {
      status: 'completed';
      operation: SchemaOperationRecord;
    }
  | {
      status: 'failed';
      operation: SchemaOperationRecord;
      terminal: boolean;
      retryable: boolean;
      error: DomainError;
      originalLastError?: string | null;
    };

export type SchemaOperationClaimNextResult =
  | {
      status: 'idle';
      reason: 'no_handler' | 'unsupported' | 'empty';
    }
  | {
      status: 'claimed';
      operation: SchemaOperationRecord;
    };

const retryDelayMs = (attempts: number): number => Math.min(60_000, 1_000 * 2 ** attempts);
const nonRetryableTags = new Set<DomainErrorTag>([
  'validation',
  'conflict',
  'not-found',
  'invariant',
  'not-implemented',
  'unauthorized',
  'forbidden',
]);
const nonRetryableCodes = new Set(['schema_operation.repair_not_supported']);

const handlerTypes = (handler: ISchemaOperationHandler): ReadonlyArray<SchemaOperationType> =>
  typeof handler.type === 'string' ? [handler.type] : handler.type;

const describeError = (error: unknown): string => {
  if (isDomainError(error)) return error.message;
  if (error instanceof Error) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
};

const isRetryableFailure = (error: DomainError): boolean => {
  if (nonRetryableCodes.has(error.code)) return false;
  // Repairs reload metadata, so a stale view version can succeed on a later attempt.
  if (error.code === 'view.version_conflict') return true;
  // Transient table schema lease contention or lease/fence loss should retry with backoff.
  if (
    error.code === 'schema_coordination.busy' ||
    error.code === 'actor_columns.lease_lost' ||
    error.code === 'actor_columns.fence_lost'
  ) {
    return true;
  }
  return !error.tags.some((tag) => nonRetryableTags.has(tag));
};

@injectable()
export class SchemaOperationRunnerService {
  private readonly hostHandlers = new Map<SchemaOperationType, ISchemaOperationHandler>();

  /** Register a host-owned durable operation on each routed runner instance. */
  registerHandler(handler: ISchemaOperationHandler): void {
    for (const type of handlerTypes(handler)) {
      if (this.handlers.some((existing) => handlerTypes(existing).includes(type))) {
        throw new Error(`Schema operation handler is already registered for ${type}`);
      }
      this.hostHandlers.set(type, handler);
    }
  }

  constructor(
    @inject(v2CoreTokens.schemaOperationRepository)
    private readonly schemaOperationRepository: SchemaOperationRepositoryPort.ISchemaOperationRepository,
    @inject(v2CoreTokens.schemaOperationHandlers)
    private readonly handlers: ReadonlyArray<ISchemaOperationHandler>
  ) {}

  // The runner host claims through one container and executes through another
  // one scoped to the operation's data database (BYODB). claimNext/runOperation
  // expose that seam; runNext keeps the single-container behavior.
  async claimNext(
    context: IExecutionContext,
    options: SchemaOperationRunnerOptions = {}
  ): Promise<Result<SchemaOperationClaimNextResult, DomainError>> {
    const repository = this.schemaOperationRepository;
    if (!repository.claimNextRunnable) {
      return ok({ status: 'idle', reason: 'unsupported' });
    }

    const claimTypes = [
      ...new Set([
        ...this.handlers.flatMap((handler) => handlerTypes(handler)),
        ...this.hostHandlers.keys(),
      ]),
    ];
    if (claimTypes.length === 0) {
      return ok({ status: 'idle', reason: 'no_handler' });
    }

    const requestedLane =
      options.workerLane !== undefined
        ? normalizeSchemaOperationWorkerLane(options.workerLane)
        : undefined;
    if (
      requestedLane !== undefined &&
      repository.workerLane !== undefined &&
      requestedLane !== normalizeSchemaOperationWorkerLane(repository.workerLane)
    ) {
      return err(
        domainError.conflict({
          code: 'schema_operation.worker_lane_mismatch',
          message: 'Schema operation claim lane does not match repository worker lane',
        })
      );
    }

    const now = options.now ?? new Date();
    const claimed = await repository.claimNextRunnable(context, {
      lockedBy: options.workerId ?? context.requestId ?? context.actorId.toString(),
      ...(requestedLane !== undefined ? { workerLane: requestedLane } : {}),
      now,
      staleRunningBefore: options.staleRunningBefore,
      types: claimTypes,
    });
    if (claimed.isErr()) {
      return err(claimed.error);
    }
    const operation = claimed.value;
    if (!operation) {
      return ok({ status: 'idle', reason: 'empty' });
    }
    return ok({ status: 'claimed', operation });
  }

  async runOperation(
    context: IExecutionContext,
    operation: SchemaOperationRecord,
    options: SchemaOperationRunnerOptions = {}
  ): Promise<Result<SchemaOperationRunNextResult, DomainError>> {
    const repository = this.schemaOperationRepository;
    const now = options.now ?? new Date();

    const requestedLane =
      options.workerLane !== undefined
        ? normalizeSchemaOperationWorkerLane(options.workerLane)
        : undefined;
    const repositoryLane =
      repository.workerLane !== undefined
        ? normalizeSchemaOperationWorkerLane(repository.workerLane)
        : undefined;
    if (
      requestedLane !== undefined &&
      repositoryLane !== undefined &&
      requestedLane !== repositoryLane
    ) {
      return err(
        domainError.conflict({
          code: 'schema_operation.worker_lane_mismatch',
          message: 'Schema operation execution lane does not match repository worker lane',
        })
      );
    }
    const expectedLane = requestedLane ?? repositoryLane;
    if (
      expectedLane !== undefined &&
      operation.workerLane !== undefined &&
      normalizeSchemaOperationWorkerLane(operation.workerLane) !== expectedLane
    ) {
      return err(
        domainError.conflict({
          code: 'schema_operation.worker_lane_mismatch',
          message: 'Schema operation belongs to a different worker lane',
        })
      );
    }

    const handler =
      this.hostHandlers.get(operation.type) ??
      this.handlers.find((handler) => handlerTypes(handler).includes(operation.type));
    if (!handler) {
      return ok({ status: 'idle', reason: 'no_handler' });
    }

    const handlerResult = await invokeHandler(handler, context, operation);
    if (handlerResult.isErr()) {
      const failed = await markOperationFailed(
        repository,
        context,
        operation,
        handlerResult.error,
        now
      );
      if (failed.isErr()) {
        return err(failed.error);
      }
      return ok({
        status: 'failed',
        operation: failed.value.operation,
        terminal: failed.value.terminal,
        retryable: failed.value.retryable,
        error: handlerResult.error,
        originalLastError: failed.value.originalLastError,
      });
    }

    const value = handlerResult.value ?? {};
    if (value.managedCompletion) {
      return ok({ status: 'completed', operation: value.managedCompletion });
    }
    if (operation.type === 'table.actor_columns.enable') {
      return err(
        domainError.invariant({
          message: 'Record attribution handler did not publish a fenced completion',
        })
      );
    }
    const completed = await repository.advance(context, operation.idempotencyKey, {
      status: 'ready',
      phase: value.phase ?? 'ready',
      result: value.result,
      nextRunAt: now,
    });
    if (completed.isErr()) {
      return err(completed.error);
    }
    return ok({ status: 'completed', operation: completed.value });
  }

  async runNext(
    context: IExecutionContext,
    options: SchemaOperationRunnerOptions = {}
  ): Promise<Result<SchemaOperationRunNextResult, DomainError>> {
    const claimed = await this.claimNext(context, options);
    if (claimed.isErr()) {
      return err(claimed.error);
    }
    if (claimed.value.status !== 'claimed') {
      return ok(claimed.value);
    }
    return this.runOperation(context, claimed.value.operation, options);
  }
}

const invokeHandler = async (
  handler: ISchemaOperationHandler,
  context: IExecutionContext,
  operation: SchemaOperationRecord
): Promise<Result<SchemaOperationHandlerResult | void, DomainError>> => {
  try {
    return await handler.run(context, operation);
  } catch (error) {
    return err(
      domainError.infrastructure({
        message: `Schema operation handler threw: ${describeError(error)}`,
      })
    );
  }
};

const markOperationFailed = async (
  repository: SchemaOperationRepositoryPort.ISchemaOperationRepository,
  context: IExecutionContext,
  operation: SchemaOperationRecord,
  error: DomainError,
  now: Date
): Promise<
  Result<
    {
      operation: SchemaOperationRecord;
      terminal: boolean;
      retryable: boolean;
      originalLastError?: string | null;
    },
    DomainError
  >
> => {
  // No repair could run while the required lock was held. A pending transition
  // releases the claim without consuming a failure attempt.
  if (error.code === 'schema_operation.lock_unavailable') {
    const deferred = await repository.advance(context, operation.idempotencyKey, {
      status: 'pending',
      phase: 'waiting_for_lock',
      nextRunAt: new Date(now.getTime() + 60_000),
      lastError: error.message,
    });
    if (deferred.isErr()) return err(deferred.error);
    return ok({
      operation: deferred.value,
      terminal: false,
      retryable: true,
      originalLastError: operation.lastError,
    });
  }
  const retryable = isRetryableFailure(error);
  const nextAttempt = operation.attempts + 1;
  const terminal = !retryable || nextAttempt >= operation.maxAttempts;
  const status: SchemaOperationStatus = terminal ? 'dead' : 'error';
  const nextRunAt = terminal ? now : new Date(now.getTime() + retryDelayMs(operation.attempts));
  const originalLastError = operation.lastError;
  const advanceInput = {
    status,
    phase: 'error' as const,
    lastError:
      operation.type === 'table.actor_columns.enable'
        ? error.code.startsWith('actor_columns.')
          ? error.message
          : 'Record attribution enable failed'
        : error.message,
    result: {
      ...(operation.type === 'table.actor_columns.enable'
        ? { actorColumnsFailureCode: error.code }
        : {}),
      schemaOperationFailure: {
        originalLastError,
        runnerError: error.message,
        retryable,
        terminal,
      },
    },
    nextRunAt,
  };
  if (operation.type === 'table.actor_columns.enable' && !repository.failActorColumns) {
    return err(
      domainError.notImplemented({ message: 'Fenced schema operation settlement is unavailable' })
    );
  }
  const advanced =
    operation.type === 'table.actor_columns.enable'
      ? await repository.failActorColumns!(context, operation, advanceInput)
      : await repository.advance(context, operation.idempotencyKey, advanceInput);
  if (advanced.isErr()) {
    return err(advanced.error);
  }
  return ok({ operation: advanced.value, terminal, retryable, originalLastError });
};
