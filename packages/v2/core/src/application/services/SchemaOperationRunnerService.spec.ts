import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { ActorId } from '../../domain/shared/ActorId';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import type {
  ISchemaOperationRepository,
  SchemaOperationAdvanceInput,
  SchemaOperationClaimInput,
  SchemaOperationRecord,
} from '../../ports/SchemaOperationRepository';
import {
  SchemaOperationRunnerService,
  type ISchemaOperationHandler,
} from './SchemaOperationRunnerService';

const context = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
  requestId: 'req-runner',
});

const operation = (overrides: Partial<SchemaOperationRecord> = {}): SchemaOperationRecord => ({
  id: 'sgoRunner000000001',
  type: 'table.create',
  status: 'pending',
  phase: 'metadata_pending',
  target: {
    resourceType: 'table',
    resourceId: 'tblRunner000000001',
    tableId: 'tblRunner000000001',
  },
  idempotencyKey: 'req-runner:table:tblRunner000000001',
  attempts: 0,
  maxAttempts: 8,
  nextRunAt: new Date('2026-04-28T00:00:00.000Z'),
  lockedAt: null,
  lockedBy: null,
  lastError: null,
  createdTime: new Date('2026-04-28T00:00:00.000Z'),
  createdBy: 'system',
  lastModifiedTime: null,
  lastModifiedBy: null,
  ...overrides,
});

class FakeSchemaOperationRepository implements ISchemaOperationRepository {
  readonly claimNextRunnable = vi.fn(
    async (
      _: IExecutionContext,
      __: SchemaOperationClaimInput
    ): Promise<Result<SchemaOperationRecord | undefined, DomainError>> => ok(this.nextOperation)
  );

  readonly advance = vi.fn(
    async (
      _: IExecutionContext,
      __: string,
      input: SchemaOperationAdvanceInput
    ): Promise<Result<SchemaOperationRecord, DomainError>> =>
      ok({
        ...(this.nextOperation ?? operation()),
        status: input.status,
        phase: input.phase,
        result: input.result,
        lastError: input.lastError ?? null,
        nextRunAt: input.nextRunAt ?? new Date('2026-04-28T00:00:00.000Z'),
      })
  );

  constructor(private readonly nextOperation?: SchemaOperationRecord) {}

  async upsert(): Promise<Result<SchemaOperationRecord, DomainError>> {
    return ok(this.nextOperation ?? operation());
  }

  async list(): Promise<
    Result<{ items: ReadonlyArray<SchemaOperationRecord>; total: number }, DomainError>
  > {
    const item = this.nextOperation ?? operation();
    return ok({ items: [item], total: 1 });
  }

  async manualRetry(): Promise<Result<SchemaOperationRecord, DomainError>> {
    return ok(this.nextOperation ?? operation());
  }

  async markDead(): Promise<Result<SchemaOperationRecord, DomainError>> {
    return ok(this.nextOperation ?? operation());
  }
}

describe('SchemaOperationRunnerService', () => {
  it('does not claim operations when no handlers are registered', async () => {
    const repository = new FakeSchemaOperationRepository(operation());
    const runner = new SchemaOperationRunnerService(repository, []);

    const result = await runner.runNext(context());

    expect(result._unsafeUnwrap()).toEqual({ status: 'idle', reason: 'no_handler' });
    expect(repository.claimNextRunnable).not.toHaveBeenCalled();
  });

  it('claims supported operation types and marks successful operations ready', async () => {
    const repository = new FakeSchemaOperationRepository(operation());
    const handler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => ok({ result: { repaired: true } })),
    };
    const now = new Date('2026-04-28T01:00:00.000Z');
    const runner = new SchemaOperationRunnerService(repository, [handler]);

    const result = await runner.runNext(context(), { workerId: 'repair-worker', now });

    expect(result._unsafeUnwrap()).toMatchObject({ status: 'completed' });
    expect(repository.claimNextRunnable).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        lockedBy: 'repair-worker',
        now,
        types: ['table.create'],
      })
    );
    expect(repository.advance).toHaveBeenCalledWith(
      expect.any(Object),
      'req-runner:table:tblRunner000000001',
      expect.objectContaining({
        phase: 'ready',
        result: { repaired: true },
        status: 'ready',
      })
    );
  });

  it('marks exhausted failures dead', async () => {
    const repository = new FakeSchemaOperationRepository(
      operation({ attempts: 7, maxAttempts: 8 })
    );
    const failure = domainError.infrastructure({ message: 'data repair failed' });
    const handler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => err(failure)),
    };
    const runner = new SchemaOperationRunnerService(repository, [handler]);

    const result = await runner.runNext(context(), {
      now: new Date('2026-04-28T01:00:00.000Z'),
    });

    expect(result._unsafeUnwrap()).toMatchObject({
      status: 'failed',
      terminal: true,
      retryable: true,
    });
    expect(repository.advance).toHaveBeenCalledWith(
      expect.any(Object),
      'req-runner:table:tblRunner000000001',
      expect.objectContaining({
        lastError: 'data repair failed',
        phase: 'error',
        status: 'dead',
      })
    );
  });

  it('schedules retryable failures with backoff while attempts remain', async () => {
    const repository = new FakeSchemaOperationRepository(
      operation({ attempts: 1, maxAttempts: 8 })
    );
    const failure = domainError.infrastructure({ message: 'database temporarily unavailable' });
    const handler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => err(failure)),
    };
    const now = new Date('2026-04-28T01:00:00.000Z');
    const runner = new SchemaOperationRunnerService(repository, [handler]);

    const result = await runner.runNext(context(), { now });

    expect(result._unsafeUnwrap()).toMatchObject({
      status: 'failed',
      terminal: false,
      retryable: true,
    });
    expect(repository.advance).toHaveBeenCalledWith(
      expect.any(Object),
      'req-runner:table:tblRunner000000001',
      expect.objectContaining({
        lastError: 'database temporarily unavailable',
        phase: 'error',
        status: 'error',
        nextRunAt: new Date('2026-04-28T01:00:02.000Z'),
      })
    );
  });

  it('keeps a lock-blocked operation runnable even on its final attempt', async () => {
    const repository = new FakeSchemaOperationRepository(
      operation({ attempts: 7, maxAttempts: 8 })
    );
    const failure = domainError.infrastructure({
      code: 'schema_operation.lock_unavailable',
      message: 'busy',
    });
    const runner = new SchemaOperationRunnerService(repository, [
      { type: 'table.create', run: async () => err(failure) },
    ]);
    const now = new Date('2026-04-28T01:00:00.000Z');
    const result = (await runner.runNext(context(), { now }))._unsafeUnwrap();
    expect(result).toMatchObject({
      status: 'failed',
      terminal: false,
      operation: { status: 'pending', nextRunAt: new Date('2026-04-28T01:01:00.000Z') },
    });
  });

  it.each([
    {
      code: 'view.version_conflict',
      attempts: 1,
      retryable: true,
      terminal: false,
      status: 'error',
      delayMs: 2_000,
    },
    {
      code: 'view.version_conflict',
      attempts: 7,
      retryable: true,
      terminal: true,
      status: 'dead',
      delayMs: 0,
    },
    {
      code: 'schema_coordination.busy',
      attempts: 1,
      retryable: true,
      terminal: false,
      status: 'error',
      delayMs: 2_000,
    },
    {
      code: 'schema_coordination.busy',
      attempts: 7,
      retryable: true,
      terminal: true,
      status: 'dead',
      delayMs: 0,
    },
    {
      code: 'actor_columns.lease_lost',
      attempts: 1,
      retryable: true,
      terminal: false,
      status: 'error',
      delayMs: 2_000,
    },
    {
      code: 'actor_columns.fence_lost',
      attempts: 1,
      retryable: true,
      terminal: false,
      status: 'error',
      delayMs: 2_000,
    },
    {
      code: 'conflict',
      attempts: 1,
      retryable: false,
      terminal: true,
      status: 'dead',
      delayMs: 0,
    },
  ])(
    'classifies $code at attempt $attempts without bypassing the retry limit',
    async ({ code, attempts, retryable, terminal, status, delayMs }) => {
      const repository = new FakeSchemaOperationRepository(operation({ attempts, maxAttempts: 8 }));
      const handler: ISchemaOperationHandler = {
        type: 'table.create',
        run: async () => err(domainError.conflict({ code, message: 'Metadata conflict' })),
      };
      const runner = new SchemaOperationRunnerService(repository, [handler]);
      const now = new Date('2026-04-28T01:00:00.000Z');

      const result = await runner.runNext(context(), { now });

      expect(result._unsafeUnwrap()).toMatchObject({
        status: 'failed',
        retryable,
        terminal,
        operation: {
          status,
          phase: 'error',
          lastError: 'Metadata conflict',
          nextRunAt: new Date(now.getTime() + delayMs),
        },
      });
    }
  );

  it('marks non-retryable failures dead immediately', async () => {
    const repository = new FakeSchemaOperationRepository(
      operation({
        attempts: 1,
        maxAttempts: 8,
        lastError: 'computed backfill failed: too many range table entries',
      })
    );
    const failure = domainError.notImplemented({
      code: 'schema_operation.repair_not_supported',
      message: 'Schema operation with records requires durable record replay payload',
    });
    const handler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => err(failure)),
    };
    const now = new Date('2026-04-28T01:00:00.000Z');
    const runner = new SchemaOperationRunnerService(repository, [handler]);

    const result = await runner.runNext(context(), { now });

    expect(result._unsafeUnwrap()).toMatchObject({
      status: 'failed',
      terminal: true,
      retryable: false,
      originalLastError: 'computed backfill failed: too many range table entries',
    });
    expect(repository.advance).toHaveBeenCalledWith(
      expect.any(Object),
      'req-runner:table:tblRunner000000001',
      expect.objectContaining({
        lastError: 'Schema operation with records requires durable record replay payload',
        phase: 'error',
        result: {
          schemaOperationFailure: {
            originalLastError: 'computed backfill failed: too many range table entries',
            retryable: false,
            runnerError: 'Schema operation with records requires durable record replay payload',
            terminal: true,
          },
        },
        status: 'dead',
        nextRunAt: now,
      })
    );
  });

  it('claims on one container and runs the handler on another (BYODB routing seam)', async () => {
    const claimRepository = new FakeSchemaOperationRepository(operation());
    const claimSideHandler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => ok({ result: { repaired: false } })),
    };
    const claimRunner = new SchemaOperationRunnerService(claimRepository, [claimSideHandler]);

    const runRepository = new FakeSchemaOperationRepository();
    const runSideHandler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => ok({ result: { repaired: true } })),
    };
    const runRunner = new SchemaOperationRunnerService(runRepository, [runSideHandler]);

    const now = new Date('2026-04-28T01:00:00.000Z');
    const claimed = await claimRunner.claimNext(context(), { workerId: 'repair-worker', now });

    expect(claimed._unsafeUnwrap()).toMatchObject({ status: 'claimed' });
    expect(claimRepository.claimNextRunnable).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ lockedBy: 'repair-worker', now, types: ['table.create'] })
    );
    expect(claimSideHandler.run).not.toHaveBeenCalled();

    const claim = claimed._unsafeUnwrap();
    if (claim.status !== 'claimed') {
      throw new Error('expected a claimed operation');
    }
    const result = await runRunner.runOperation(context(), claim.operation, { now });

    expect(result._unsafeUnwrap()).toMatchObject({ status: 'completed' });
    expect(runSideHandler.run).toHaveBeenCalledTimes(1);
    expect(runRepository.advance).toHaveBeenCalledWith(
      expect.any(Object),
      'req-runner:table:tblRunner000000001',
      expect.objectContaining({ status: 'ready', result: { repaired: true } })
    );
    expect(claimRepository.advance).not.toHaveBeenCalled();
  });

  it('normalizes whitespace workerLane and fails closed before running a mismatched-lane operation', async () => {
    const repository = new FakeSchemaOperationRepository(
      operation()
    ) as FakeSchemaOperationRepository & {
      workerLane?: string;
    };
    repository.workerLane = 'production';
    const handler: ISchemaOperationHandler = {
      type: 'table.create',
      run: vi.fn(async () => ok({ result: { repaired: true } })),
    };
    const runner = new SchemaOperationRunnerService(repository, [handler]);
    const now = new Date('2026-04-28T01:00:00.000Z');

    await runner.claimNext(context(), { workerId: 'ws-worker', workerLane: '   ', now });
    expect(repository.claimNextRunnable).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ workerLane: 'production' })
    );

    const claimMismatch = await runner.claimNext(context(), {
      workerId: 'staging-worker',
      workerLane: 'staging',
      now,
    });
    expect(claimMismatch.isErr()).toBe(true);
    expect(claimMismatch._unsafeUnwrapErr().code).toBe('schema_operation.worker_lane_mismatch');

    const runMismatch = await runner.runOperation(
      context(),
      { ...operation(), workerLane: 'staging' },
      { now }
    );
    expect(runMismatch.isErr()).toBe(true);
    expect(runMismatch._unsafeUnwrapErr().code).toBe('schema_operation.worker_lane_mismatch');
    expect(handler.run).not.toHaveBeenCalled();
  });
});
