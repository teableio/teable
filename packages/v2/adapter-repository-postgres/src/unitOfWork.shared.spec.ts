import {
  getPostgresTransaction,
  PostgresUnitOfWork,
  PostgresUnitOfWorkTransaction,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  domainError,
  EventBusDomainWriteTransaction,
  NoopSameTxProjectionDispatcher,
  type IEventBus,
  type IExecutionContext,
  type IUnitOfWorkTransaction,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

const createContext = (transaction?: IUnitOfWorkTransaction): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: 'usrTest' as never,
  ...(transaction ? { transaction } : {}),
});

describe('shared Postgres unit of work helpers', () => {
  it('runs afterCommit handlers registered after the transaction has committed', async () => {
    const transaction = new PostgresUnitOfWorkTransaction(
      {} as unknown as Transaction<unknown>,
      'data'
    );
    const calls: string[] = [];

    transaction.afterCommit(() => {
      calls.push('before');
    });
    await transaction.runAfterCommitHandlers();
    transaction.afterCommit(() => {
      calls.push('after');
    });

    expect(transaction.committed).toBe(true);
    expect(calls).toEqual(['before', 'after']);
  });

  it('awaits afterCommit handlers registered while commit handlers are running', async () => {
    const transaction = new PostgresUnitOfWorkTransaction(
      {} as unknown as Transaction<unknown>,
      'data'
    );
    const calls: string[] = [];

    transaction.afterCommit(() => {
      calls.push('outer');
      transaction.afterCommit(() => {
        calls.push('inner');
      });
    });

    await transaction.runAfterCommitHandlers();

    expect(transaction.committed).toBe(true);
    expect(calls).toEqual(['outer', 'inner']);
  });

  it('ignores afterCommit handlers registered after rollback', async () => {
    const transaction = new PostgresUnitOfWorkTransaction(
      {} as unknown as Transaction<unknown>,
      'data'
    );
    const calls: string[] = [];

    transaction.afterRollback(() => {
      calls.push('rollback');
    });
    await transaction.runAfterRollbackHandlers();
    transaction.afterCommit(() => {
      calls.push('commit');
    });

    expect(transaction.rolledBack).toBe(true);
    expect(calls).toEqual(['rollback']);
  });

  it('recognizes transaction-like objects from another package instance', () => {
    const db = { marker: 'data' } as unknown as Transaction<unknown>;
    const transaction = {
      kind: 'unitOfWorkTransaction',
      scope: 'data',
      db,
    } as IUnitOfWorkTransaction & { db: Transaction<unknown> };

    expect(getPostgresTransaction(createContext(transaction))).toBe(db);
  });

  it('reuses a sibling scope transaction when meta and data share the same physical database', async () => {
    const db = { marker: 'shared' } as unknown as Transaction<unknown>;
    const transaction = {
      kind: 'unitOfWorkTransaction',
      scope: 'data',
      db,
    } as IUnitOfWorkTransaction & { db: Transaction<unknown> };
    const metaDb = {
      transaction: vi.fn(),
    };
    const unitOfWork = new PostgresUnitOfWork(
      metaDb as never,
      {} as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );

    let observedContext: IExecutionContext | undefined;
    const result = await unitOfWork.withTransaction(
      {
        ...createContext(transaction),
        transactions: { data: transaction },
      },
      async (transactionContext) => {
        observedContext = transactionContext;
        return ok('done');
      },
      { scope: 'meta' }
    );

    expect(result.isOk()).toBe(true);
    expect(metaDb.transaction).not.toHaveBeenCalled();
    expect(observedContext?.transaction).toBe(transaction);
    expect(observedContext?.transactions?.meta).toBe(transaction);
    expect(getPostgresTransaction(observedContext, 'meta')).toBe(db);
  });

  it('preserves automatic deadlock retry for ordinary replayable writes', async () => {
    let writes = 0;
    let calls = 0;
    let rollbacks = 0;
    const db = {
      transaction: () => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) => {
          const originalWrites = writes;
          try {
            return await work({} as Transaction<unknown>);
          } catch (error) {
            writes = originalWrites;
            rollbacks++;
            throw error;
          }
        },
      }),
    };
    const unitOfWork = new PostgresUnitOfWork(
      db as never,
      db as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );
    const result = await unitOfWork.withTransaction(createContext(), async () => {
      writes++;
      calls++;
      return calls === 1
        ? err(domainError.infrastructure({ message: 'deadlock detected' }))
        : ok('committed');
    });
    expect(result._unsafeUnwrap()).toBe('committed');
    expect(calls).toBe(2);
    expect(writes).toBe(1);
    expect(rollbacks).toBe(1);
  });

  it('binds a new transaction to both scopes when meta and data share one database', async () => {
    const db = { marker: 'shared' } as unknown as Transaction<unknown>;
    const metaDb = { transaction: vi.fn() };
    const dataDb = {
      transaction: () => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) => work(db),
      }),
    };
    const unitOfWork = new PostgresUnitOfWork(
      metaDb as never,
      dataDb as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );

    let observedMetaTransaction: Transaction<unknown> | null = null;
    const result = await unitOfWork.withTransaction(createContext(), async (transactionContext) => {
      observedMetaTransaction = getPostgresTransaction(transactionContext, 'meta');
      return ok('done');
    });

    expect(result.isOk()).toBe(true);
    expect(metaDb.transaction).not.toHaveBeenCalled();
    expect(observedMetaTransaction).toBe(db);
  });

  it('keeps meta and data scopes separate when they use different databases', async () => {
    const dataTransaction = { marker: 'data' } as unknown as Transaction<unknown>;
    const dataDb = {
      transaction: () => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) =>
          work(dataTransaction),
      }),
    };
    const unitOfWork = new PostgresUnitOfWork(
      { transaction: vi.fn() } as never,
      dataDb as never,
      { pg: { connectionString: 'postgresql://local/meta' } },
      { pg: { connectionString: 'postgresql://local/data' } }
    );

    let observedMetaTransaction: Transaction<unknown> | null = dataTransaction;
    const result = await unitOfWork.withTransaction(createContext(), async (transactionContext) => {
      observedMetaTransaction = getPostgresTransaction(transactionContext, 'meta');
      return ok('done');
    });

    expect(result.isOk()).toBe(true);
    expect(observedMetaTransaction).toBeNull();
  });

  it('does not reuse a sibling transaction when the same database uses different schemas', async () => {
    const siblingTransaction = {
      kind: 'unitOfWorkTransaction',
      scope: 'data',
      db: { marker: 'data' },
    } as unknown as IUnitOfWorkTransaction;
    const execute = vi.fn().mockRejectedValue(new Error('stop after opening transaction'));
    const metaDb = {
      transaction: vi.fn(() => ({ execute })),
    };
    const unitOfWork = new PostgresUnitOfWork(
      metaDb as never,
      {} as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable', schema: 'teable_data' } }
    );

    const result = await unitOfWork.withTransaction(
      {
        ...createContext(siblingTransaction),
        transactions: { data: siblingTransaction },
      },
      async () => ok('done'),
      { scope: 'meta' }
    );

    expect(result.isErr()).toBe(true);
    expect(metaDb.transaction).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('returns the transaction db while pending and null once rolled back or committed', async () => {
    const db = { marker: 'data' } as unknown as Transaction<unknown>;
    const rolledBackTransaction = new PostgresUnitOfWorkTransaction(db, 'data');
    const committedTransaction = new PostgresUnitOfWorkTransaction(db, 'data');

    expect(getPostgresTransaction(createContext(rolledBackTransaction))).toBe(db);
    expect(getPostgresTransaction(createContext(committedTransaction))).toBe(db);

    await rolledBackTransaction.runAfterRollbackHandlers();
    await committedTransaction.runAfterCommitHandlers();

    expect(getPostgresTransaction(createContext(rolledBackTransaction))).toBeNull();
    expect(getPostgresTransaction(createContext(committedTransaction))).toBeNull();
  });

  it('returns null while afterCommit handlers are running', async () => {
    const db = { marker: 'data' } as unknown as Transaction<unknown>;
    const transaction = new PostgresUnitOfWorkTransaction(db, 'data');
    const observed: Array<Transaction<unknown> | null> = [];

    transaction.afterCommit(() => {
      observed.push(getPostgresTransaction(createContext(transaction)));
    });

    await transaction.runAfterCommitHandlers();

    expect(observed).toEqual([null]);
  });

  it('opens a fresh transaction for withTransaction calls inside afterCommit handlers', async () => {
    const handles: Array<{ marker: string }> = [];
    const dataDb = {
      transaction: vi.fn(() => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) => {
          const handle = { marker: `trx-${handles.length}` };
          handles.push(handle);
          return work(handle as unknown as Transaction<unknown>);
        },
      })),
    };
    const unitOfWork = new PostgresUnitOfWork(
      dataDb as never,
      dataDb as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );

    let outerHandle: Transaction<unknown> | null = null;
    let innerHandle: Transaction<unknown> | null = null;
    let innerError: string | null = null;
    const result = await unitOfWork.withTransaction(createContext(), async (outerContext) => {
      outerHandle = getPostgresTransaction(outerContext);
      outerContext.transaction?.afterCommit?.(async () => {
        const innerResult = await unitOfWork.withTransaction(outerContext, async (innerContext) => {
          innerHandle = getPostgresTransaction(innerContext);
          return ok('inner');
        });
        if (innerResult.isErr()) {
          innerError = innerResult.error.message;
        }
      });
      return ok('outer');
    });

    expect(result.isOk()).toBe(true);
    expect(innerError).toBeNull();
    expect(dataDb.transaction).toHaveBeenCalledTimes(2);
    expect(outerHandle).toBe(handles[0]);
    expect(innerHandle).toBe(handles[1]);
    expect(innerHandle).not.toBe(outerHandle);
  });

  it('opens a new transaction instead of reusing a dead sibling scope transaction', async () => {
    const freshHandle = { marker: 'fresh' } as unknown as Transaction<unknown>;
    const sharedDb = {
      transaction: vi.fn(() => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) => work(freshHandle),
      })),
    };
    const unitOfWork = new PostgresUnitOfWork(
      sharedDb as never,
      sharedDb as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );
    const deadTransaction = new PostgresUnitOfWorkTransaction(
      { marker: 'dead' } as unknown as Transaction<unknown>,
      'data'
    );
    await deadTransaction.runAfterCommitHandlers();

    let observedMetaTransaction: Transaction<unknown> | null = null;
    const result = await unitOfWork.withTransaction(
      {
        ...createContext(deadTransaction),
        transactions: { data: deadTransaction },
      },
      async (transactionContext) => {
        observedMetaTransaction = getPostgresTransaction(transactionContext, 'meta');
        return ok('done');
      },
      { scope: 'meta' }
    );

    expect(result.isOk()).toBe(true);
    expect(sharedDb.transaction).toHaveBeenCalledOnce();
    expect(observedMetaTransaction).toBe(freshHandle);
  });

  const createSavepointHarness = () => {
    const executedSql: string[] = [];
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
        executedSql.push(query.sql);
        return { rows: [] };
      },
      async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
        yield { rows: [] };
      },
    };
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };
    const fakeKysely = new Kysely<unknown>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const fakeDb = {
      transaction: () => ({
        execute: async <T>(work: (trx: Transaction<unknown>) => Promise<T>) =>
          work(fakeKysely as unknown as Transaction<unknown>),
      }),
    };
    const unitOfWork = new PostgresUnitOfWork(
      fakeDb as never,
      fakeDb as never,
      { pg: { connectionString: 'postgresql://local/teable' } },
      { pg: { connectionString: 'postgresql://local/teable' } }
    );
    const eventBus: IEventBus = {
      publish: async () => ok(undefined),
      publishMany: async () => ok(undefined),
    };
    const domainWriteTx = new EventBusDomainWriteTransaction(
      unitOfWork,
      eventBus,
      new NoopSameTxProjectionDispatcher()
    );
    return {
      executedSql,
      unitOfWork,
      domainWriteTx,
      dispose: () => fakeKysely.destroy(),
    };
  };

  it('savepoint isolates batch rollback-only when an inner withTransaction fails inside savepoint', async () => {
    const harness = createSavepointHarness();
    try {
      const batchRes = await harness.domainWriteTx.withBatchTransaction(
        createContext(),
        async (batchCtx) => {
          // Simulate RecordUpsertService.savepoint() containing an inner withTransaction() that fails with 23505
          const spRes = await harness.domainWriteTx.savepoint(batchCtx, () =>
            harness.unitOfWork.withTransaction(batchCtx, async () =>
              err(domainError.validation({ code: 'validation.field.unique', message: 'dup key' }))
            )
          );
          expect(spRes.isErr()).toBe(true);

          // Recovery write after savepoint rollback must NOT see batch rollback-only poison
          const recovered = await harness.unitOfWork.withTransaction(batchCtx, async () =>
            ok('recovered')
          );
          expect(recovered.isOk()).toBe(true);
          return recovered;
        }
      );

      expect(batchRes.isOk()).toBe(true);
      expect(batchRes._unsafeUnwrap()).toBe('recovered');
      expect(harness.executedSql.some((s) => s.startsWith('savepoint '))).toBe(true);
      expect(harness.executedSql.some((s) => s.startsWith('rollback to savepoint '))).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  it('savepoint rollback discards transaction.afterCommit handlers registered inside the failed savepoint while preserving outer and successful retry callbacks', async () => {
    const harness = createSavepointHarness();
    const callbackLog: string[] = [];
    let afterFailedSavepoint: string[] = [];
    try {
      const result = await harness.unitOfWork.withTransaction(createContext(), async (txCtx) => {
        txCtx.transaction?.afterCommit?.(() => {
          callbackLog.push('outerCommit');
        });
        txCtx.transaction?.afterRollback?.(() => {
          callbackLog.push('outerRollback');
        });

        const failedSp = await harness.unitOfWork.savepoint(txCtx, async (spCtx) => {
          spCtx.transaction?.afterCommit?.(() => {
            callbackLog.push('failedSpCommit');
          });
          spCtx.transaction?.afterRollback?.(() => {
            callbackLog.push('failedSpRollback');
          });
          return err(domainError.validation({ code: 'validation.field.unique', message: 'dup' }));
        });
        expect(failedSp.isErr()).toBe(true);
        afterFailedSavepoint = [...callbackLog];

        const retrySp = await harness.unitOfWork.savepoint(txCtx, async (spCtx) => {
          spCtx.transaction?.afterCommit?.(() => {
            callbackLog.push('retrySpCommit');
          });
          spCtx.transaction?.afterRollback?.(() => {
            callbackLog.push('retrySpRollback');
          });
          return ok('retried');
        });
        expect(retrySp.isOk()).toBe(true);

        return ok('done');
      });

      expect(result.isOk()).toBe(true);
      expect(afterFailedSavepoint).toEqual(['failedSpRollback']);
      expect(callbackLog).toEqual(['failedSpRollback', 'outerCommit', 'retrySpCommit']);
    } finally {
      await harness.dispose();
    }
  });

  it('outer rollback after a failed savepoint and a succeeded savepoint runs outer and succeeded-savepoint afterRollback handlers once without re-running failed savepoint rollback', async () => {
    const harness = createSavepointHarness();
    const callbackLog: string[] = [];
    try {
      const result = await harness.unitOfWork.withTransaction(createContext(), async (txCtx) => {
        txCtx.transaction?.afterCommit?.(() => {
          callbackLog.push('outerCommit');
        });
        txCtx.transaction?.afterRollback?.(() => {
          callbackLog.push('outerRollback');
        });

        const failedSp = await harness.unitOfWork.savepoint(txCtx, async (spCtx) => {
          spCtx.transaction?.afterCommit?.(() => {
            callbackLog.push('failedSpCommit');
          });
          spCtx.transaction?.afterRollback?.(() => {
            callbackLog.push('failedSpRollback');
          });
          return err(domainError.validation({ code: 'validation.field.unique', message: 'dup' }));
        });
        expect(failedSp.isErr()).toBe(true);

        const retrySp = await harness.unitOfWork.savepoint(txCtx, async (spCtx) => {
          spCtx.transaction?.afterCommit?.(() => {
            callbackLog.push('retrySpCommit');
          });
          spCtx.transaction?.afterRollback?.(() => {
            callbackLog.push('retrySpRollback');
          });
          return ok('retried');
        });
        expect(retrySp.isOk()).toBe(true);

        return err(domainError.conflict({ code: 'outer.abort', message: 'outer failed' }));
      });

      expect(result.isErr()).toBe(true);
      expect(callbackLog).toEqual(['failedSpRollback', 'outerRollback', 'retrySpRollback']);
    } finally {
      await harness.dispose();
    }
  });
});
