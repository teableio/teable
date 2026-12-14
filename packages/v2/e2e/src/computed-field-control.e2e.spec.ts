import {
  type IComputedUpdatePauseRegistry,
  v2RecordRepositoryPostgresTokens,
} from '@teable/v2-adapter-table-repository-postgres';
import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { createConvergenceHarness, type ConvergenceHarness } from './shared/computedConvergence';

const createTotals = async (h: ConvergenceHarness) => {
  const key = h.fieldId();
  const amount = h.fieldId();
  const units = h.fieldId();
  const lines = await h.createTable('Lines', [
    { id: key, name: 'Key', type: 'singleLineText', isPrimary: true },
    { id: amount, name: 'Amount', type: 'number' },
    { id: units, name: 'Units', type: 'number' },
  ]);
  const groupKey = h.fieldId();
  const total = h.fieldId();
  const count = h.fieldId();
  const groups = await h.createTable('Groups', [
    { id: groupKey, name: 'Key', type: 'singleLineText', isPrimary: true },
    ...[amount, units].map((lookupFieldId, index) => ({
      id: index ? count : total,
      name: index ? 'Units' : 'Total',
      type: 'conditionalRollup',
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: lines.id,
        lookupFieldId,
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: key, operator: 'is', value: groupKey, isSymbol: true }],
          },
        },
      },
    })),
  ]);
  const group = await h.createRecord(groups, { [groupKey]: 'A' });
  const first = await h.createRecord(lines, { [key]: 'A', [amount]: 2, [units]: 1 });
  const second = await h.createRecord(lines, { [key]: 'A', [amount]: 3, [units]: 1 });
  const assertTotals = (sum: number, quantity: number, checkpoint: string) =>
    h.assertStored(groups, [{ id: group, cells: { [total]: sum, [count]: quantity } }], checkpoint);
  await h.drain();
  await assertTotals(5, 2, 'initial');
  const registry = h.testContainer.container.resolve<IComputedUpdatePauseRegistry>(
    v2RecordRepositoryPostgresTokens.computedUpdatePauseRegistry
  );
  const lease = (await registry.pauseScope({ scopeType: 'field', scopeId: total }))._unsafeUnwrap();
  return { registry, lease, lines, first, second, amount, units, total, assertTotals };
};

it('Y7325 parks inline and plan-free work, runs unrelated increments and resumes both inputs', async () => {
  const h = await createConvergenceHarness({
    name: 'field-pause',
    config: { mode: 'hybrid', hybridConfig: { dispatchMode: 'external', syncPolicy: 'threshold' } },
  });
  try {
    const { registry, lease, lines, first, second, amount, units, total, assertTotals } =
      await createTotals(h);
    await h.updateRecord(lines, first, { [amount]: 8 });
    await h.testContainer.processOutboxOnce();
    await assertTotals(5, 2, 'paused single write');
    await h.updateRecords(lines, [
      { id: first, fields: { [amount]: 10 } },
      { id: second, fields: { [amount]: 20 } },
    ]);
    await h.testContainer.processOutboxOnce();
    const parked = await sql<{ id: string }>`select id from computed_update_outbox
      where base_id = ${h.baseId} and status = 'pending' and change_type = 'seed'
        and dirty_stats->>'pausedFieldId' = ${total} and next_run_at > now()
        and locked_by is null and attempts = 0`.execute(h.testContainer.db);
    expect(parked.rows).toHaveLength(1);
    await h.updateRecord(lines, first, { [units]: 7 });
    await h.testContainer.processOutboxOnce();
    await assertTotals(5, 8, 'unrelated increment');
    expect((await registry.releaseLease({ leaseId: lease.id }))._unsafeUnwrap()).toBe(true);
    await h.drain();
    await assertTotals(30, 8, 'early resume');
  } finally {
    await h.close();
  }
});

it('Y7325 rejects cancellation when a parked seed also updates another rollup', async () => {
  const h = await createConvergenceHarness({
    name: 'mixed-seed-pause',
    config: { mode: 'hybrid', hybridConfig: { dispatchMode: 'external', syncPolicy: 'threshold' } },
  });
  try {
    const { registry, lease, lines, first, second, amount, units, total, assertTotals } =
      await createTotals(h);
    await h.updateRecords(lines, [
      { id: first, fields: { [amount]: 8, [units]: 4 } },
      { id: second, fields: { [amount]: 9, [units]: 3 } },
    ]);
    await h.testContainer.processOutboxOnce();
    const cancellation = await registry.cancelField({ fieldId: total });
    expect(cancellation._unsafeUnwrapErr().code).toBe('computed.field_cancel_unsafe');
    expect((await registry.releaseLease({ leaseId: lease.id }))._unsafeUnwrap()).toBe(true);
    await h.drain();
    await assertTotals(17, 7, 'both rollups survive rejected cancellation');
  } finally {
    await h.close();
  }
});

it('Y7325 rolls back a synchronous write whose target cannot run', async () => {
  const h = await createConvergenceHarness({ name: 'sync-pause', config: { mode: 'sync' } });
  try {
    const { registry, lease, lines, first, second, amount, assertTotals } = await createTotals(h);
    await expect(h.updateRecord(lines, first, { [amount]: 8 })).rejects.toThrow(/paused/i);
    await h.assertStored(
      lines,
      [
        { id: first, cells: { [amount]: 2 } },
        { id: second, cells: { [amount]: 3 } },
      ],
      'rolled back'
    );
    expect((await registry.releaseLease({ leaseId: lease.id }))._unsafeUnwrap()).toBe(true);
    await h.updateRecord(lines, first, { [amount]: 8 });
    await assertTotals(11, 2, 'synchronous retry');
  } finally {
    await h.close();
  }
});
