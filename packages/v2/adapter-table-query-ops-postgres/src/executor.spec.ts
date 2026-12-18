import { ActorId, type IExecutionContext, startOperationAttribution } from '@teable/v2-core';
import { TableQueryRemediationTask } from '@teable/v2-table-query-ops';
import { ok } from 'neverthrow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeSearchVector: vi.fn(),
}));

vi.mock('./searchVector', () => ({
  PostgresTableSearchVectorExecutor: class PostgresTableSearchVectorExecutor {
    execute = mocks.executeSearchVector;
  },
}));

import { PostgresTableQueryRemediationExecutor } from './executor';
import { ordinaryIndexName } from './ordinaryIndex';

const context: IExecutionContext = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
};

describe('ordinaryIndexName', () => {
  it('distinguishes ordered physical definitions even when sanitized column prefixes collide', () => {
    const first = { fieldDbName: 'long_column_name_with_a_common_prefix_a' };
    const second = { fieldDbName: 'long_column_name_with_a_common_prefix_b' };
    const names = [
      ordinaryIndexName('tblExample', 'btree', [first]),
      ordinaryIndexName('tblExample', 'btree', [second]),
      ordinaryIndexName('tblOther', 'btree', [first]),
      ordinaryIndexName('tblExample', 'gin_trgm', [first]),
      ordinaryIndexName('tblExample', 'btree', [first, second]),
      ordinaryIndexName('tblExample', 'btree', [second, first]),
      ordinaryIndexName('tblExample', 'btree', [first, { ...second, direction: 'desc' }]),
      ordinaryIndexName('tblExample', 'btree', [first, { ...second, nulls: 'first' }]),
    ];
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z0-9_]{1,63}$/);
  });

  it('normalizes implicit PostgreSQL sort defaults for retries', () => {
    expect(
      ordinaryIndexName('tblExample', 'btree', [
        { fieldDbName: 'a' },
        { fieldDbName: 'b', direction: 'desc' },
      ])
    ).toEqual(
      ordinaryIndexName('tblExample', 'btree', [
        { fieldDbName: 'a', direction: 'asc', nulls: 'last' },
        { fieldDbName: 'b', direction: 'desc', nulls: 'first' },
      ])
    );
  });
});

describe('PostgresTableQueryRemediationExecutor', () => {
  beforeEach(() => {
    mocks.executeSearchVector.mockReset();
  });

  it('routes manual search-vector rebuilds to the search-vector executor', async () => {
    mocks.executeSearchVector.mockResolvedValue({ action: 'rebuilt' });
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblExample',
      baseId: 'bseExample',
      kind: 'rebuild_search_vector',
      payload: {
        candidateKey: 'search_vector:tblExample:1234',
        languageConfig: 'simple',
        generatedColumnName: '__tqops_tsv_1234',
        indexName: 'idx_tqops_tsv_tblExample_1234',
        fields: [{ fieldId: 'fldExample', fieldDbName: 'fld_example' }],
        rebuild: true,
      },
      now: new Date('2026-07-20T00:00:00.000Z'),
    })
      ._unsafeUnwrap()
      .start('worker', new Date('2026-07-20T00:00:00.000Z'))
      ._unsafeUnwrap();
    const executor = new PostgresTableQueryRemediationExecutor({} as never, {} as never);

    const result = await executor.execute(context, {
      task,
      allowManualIndexExecution: true,
    });

    expect(result._unsafeUnwrap()).toEqual({ action: 'rebuilt' });
    expect(mocks.executeSearchVector).toHaveBeenCalledWith({
      tableId: 'tblExample',
      execution: {
        taskId: task.snapshot().id,
        workerId: 'worker',
        lockedAt: task.snapshot().lockedAt,
      },
      payload: task.snapshot().payload,
    });
  });

  it('rejects index work when index execution is disabled', async () => {
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblExample',
      baseId: 'bseExample',
      kind: 'create_filter_index',
      payload: {
        fieldId: 'fldExample',
        fieldDbName: 'fld_example',
        indexKind: 'btree',
      },
      now: new Date('2026-07-20T00:00:00.000Z'),
    })._unsafeUnwrap();
    const executor = new PostgresTableQueryRemediationExecutor({} as never, {} as never);

    const result = await executor.execute(context, {
      task,
      allowManualIndexExecution: false,
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.code).toBe('table_query_ops.index_execution_disabled');
    }
  });

  it.each([
    { indexKind: 'btree', fields: [{ fieldDbName: 'a' }, { fieldId: 'missing' }] },
    { indexKind: 'btree', fields: [{ fieldDbName: 'a', direction: 'invalid' }] },
    { indexKind: 'btree', fields: [{ fieldDbName: 'a', nulls: 'invalid' }] },
    { indexKind: 'gin_trgm', fields: [{ fieldDbName: 'a' }, { fieldDbName: 'b' }] },
    { indexKind: 'unsupported', fieldDbName: 'a' },
  ])('rejects unsupported or incomplete definitions before DDL: %j', async (payload) => {
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblExample',
      baseId: 'bseExample',
      kind: 'create_filter_index',
      payload,
      now: new Date('2026-07-20T00:00:00.000Z'),
    })._unsafeUnwrap();
    const executor = new PostgresTableQueryRemediationExecutor({} as never, {} as never);
    const result = await executor.execute(context, { task, allowManualIndexExecution: true });
    expect(result._unsafeUnwrapErr().code).toBe('table_query_ops.invalid_index_task_payload');
  });

  it('pins a reclaim drop to the candidate that completed its grace period', async () => {
    const table = {} as never;
    const reconcile = vi.fn().mockResolvedValue(ok({ action: 'dropped' }));
    const lockedAt = new Date('2026-07-20T00:00:00.000Z');
    const task = TableQueryRemediationTask.createQueued({
      tableId: 'tblTqOpsText0000001',
      baseId: 'bseExample',
      kind: 'drop_search_access_path',
      payload: { trigger: 'reclaim', scopeKey: 'search:all' },
      now: lockedAt,
    })
      ._unsafeUnwrap()
      .start('reclaim-worker', lockedAt)
      ._unsafeUnwrap();
    const executor = new PostgresTableQueryRemediationExecutor(
      {} as never,
      {} as never,
      { findOne: vi.fn().mockResolvedValue(ok(table)) } as never,
      { reconcile } as never
    );

    const result = await executor.execute(context, {
      task,
      allowManualIndexExecution: false,
    });

    expect(result.isOk()).toBe(true);
    expect(reconcile).toHaveBeenCalledWith(context, {
      table,
      mode: 'drop',
      expectedDefinitionKey: 'search:all',
      reclaim: true,
      execution: { taskId: task.snapshot().id, workerId: 'reclaim-worker', lockedAt },
    });
  });
});
