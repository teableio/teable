import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import { BaseId, FieldId, NoopHasher, TableId } from '@teable/v2-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { v2RecordRepositoryPostgresTokens } from '../../../../di/tokens';
import { buildFieldBackfillTaskInput } from '../FieldBackfillOutboxPayload';
import { isFieldBackfillOutboxItem } from '../IComputedUpdateOutbox';
import type { IComputedUpdateOutbox } from '../IComputedUpdateOutbox';

/**
 * T8884: an undo restore queues a repair for a dependent field whose source
 * column is being rebuilt by a deferred (cursor-batched) backfill. The repair
 * may only be claimed once every source chain it reads is done — not once its
 * first predecessor row is gone, because every later cursor batch still
 * rewrites the column the repair reads.
 */
describe('dependent repair claims wait for the whole source backfill chain (pglite)', () => {
  let testContainer: IV2NodeTestContainer;
  let outbox: IComputedUpdateOutbox;
  const hasher = new NoopHasher();

  beforeAll(async () => {
    testContainer = await createV2NodeTestContainer();
    outbox = testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
  });

  afterAll(async () => {
    await testContainer.dispose();
  });

  const buildTask = (params: {
    tableId: string;
    fieldId: string;
    runId: string;
    predecessorTaskId?: string;
    dependentRepair?: boolean;
    gateRunIds?: string[];
    originRunIds?: string[];
    cursor?: string;
  }) =>
    buildFieldBackfillTaskInput({
      baseId: BaseId.create(testContainer.baseId.toString())._unsafeUnwrap(),
      tableId: TableId.create(params.tableId)._unsafeUnwrap(),
      fieldIds: [FieldId.create(params.fieldId)._unsafeUnwrap()],
      hasher,
      runId: params.runId,
      predecessorTaskId: params.predecessorTaskId,
      dependentRepair: params.dependentRepair,
      dependentGateRunIds: params.gateRunIds,
      originRunIds: params.originRunIds,
      cursor: params.cursor,
    });

  const claimIds = async (workerId: string): Promise<string[]> => {
    const batch = (await outbox.claimBatch({ workerId, limit: 10 }))._unsafeUnwrap();
    return batch.map((task) => task.id);
  };

  const claimOne = async (taskId: string, workerId: string): Promise<string | null> => {
    const claimed = await outbox.claimById({ taskId, workerId }, undefined);
    return claimed.isOk() ? (claimed.value?.id ?? null) : null;
  };

  it('holds the repair after the first batch and releases it only after the last batch', async () => {
    const sourceTableId = `tbl${'a'.repeat(16)}`;
    const sourceFieldId = `fld${'c'.repeat(16)}`;
    const dependentTableId = `tbl${'b'.repeat(16)}`;
    const dependentFieldId = `fld${'d'.repeat(16)}`;
    const sourceRunId = 'run-source-chain';

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: sourceRunId,
        })
      )
    )._unsafeUnwrap();

    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-dependent-repair',
          dependentRepair: true,
          gateRunIds: [sourceRunId],
          predecessorTaskId: source.taskId,
        })
      )
    )._unsafeUnwrap();
    expect(repair.taskId).not.toBe(source.taskId);

    // First batch: only the source is claimable, the repair never is.
    expect(await claimIds('chain-worker')).toEqual([source.taskId]);

    // The worker enqueued the continuation for the next cursor batch while the
    // first batch was still processing, then committed the previous batch done.
    const continuation = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: sourceRunId,
          predecessorTaskId: source.taskId,
          cursor: `rec${'1'.padStart(16, '0')}`,
        })
      )
    )._unsafeUnwrap();
    expect(continuation.taskId).not.toBe(source.taskId);
    await outbox.markDone(source.taskId);

    // After the first batch the predecessor row is gone, but the chain is not:
    // the repair must stay held behind the remaining cursor batch.
    const afterFirstBatch = await claimIds('chain-worker');
    expect(afterFirstBatch).toEqual([continuation.taskId]);
    expect(afterFirstBatch).not.toContain(repair.taskId);

    await outbox.markDone(continuation.taskId);

    const afterChain = await claimIds('chain-worker');
    expect(afterChain).toEqual([repair.taskId]);
    await outbox.markDone(repair.taskId);
  });

  it('keeps repairs held through a dead-lettered source and its replayed chain', async () => {
    const sourceTableId = `tbl${'e'.repeat(16)}`;
    const sourceFieldId = `fld${'f'.repeat(16)}`;
    const dependentTableId = `tbl${'g'.repeat(16)}`;
    const dependentFieldId = `fld${'h'.repeat(16)}`;
    const sourceRunId = 'run-dead-letter-source';

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: sourceRunId })
      )
    )._unsafeUnwrap();
    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-dead-letter-repair',
          dependentRepair: true,
          gateRunIds: [sourceRunId],
          predecessorTaskId: source.taskId,
        })
      )
    )._unsafeUnwrap();

    // A repair queued before the chain gate existed carries only its recorded
    // predecessor row; it keeps that hold across an upgrade.
    const legacy = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: `tbl${'k'.repeat(16)}`,
          fieldId: `fld${'l'.repeat(16)}`,
          runId: 'run-legacy-repair',
          dependentRepair: true,
          predecessorTaskId: source.taskId,
        })
      )
    )._unsafeUnwrap();

    // A repair without gate runs (no outstanding source task at enqueue time)
    // stays claimable: nothing is outstanding for it to wait for.
    const ungated = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: `tbl${'i'.repeat(16)}`,
          fieldId: `fld${'j'.repeat(16)}`,
          runId: 'run-ungated-repair',
          dependentRepair: true,
        })
      )
    )._unsafeUnwrap();

    const first = (
      await outbox.claimBatch({ workerId: 'dead-letter-worker', limit: 10 })
    )._unsafeUnwrap();
    const firstIds = first.map((task) => task.id);
    expect(firstIds).toContain(source.taskId);
    expect(firstIds).toContain(ungated.taskId);
    expect(firstIds).not.toContain(repair.taskId);
    expect(firstIds).not.toContain(legacy.taskId);

    // A terminally failed source chain is not a completed chain: its row moves to
    // the dead-letter archive, and both the run-gated and predecessor-gated
    // repairs must keep waiting instead of reading the partially rebuilt column.
    const sourceItem = first.find((task) => task.id === source.taskId);
    if (!sourceItem) throw new Error('source task was not claimed');
    await outbox.markFailed(sourceItem, 'terminal failure', {}, { directDeadLetter: true });

    expect(await claimOne(repair.taskId, 'dead-letter-worker')).toBeNull();
    expect(await claimOne(legacy.taskId, 'dead-letter-worker')).toBeNull();
    // The ungated repair was already claimed by the first batch above; only the
    // dead-lettered source changes, so it can finish without waiting.
    await outbox.markDone(ungated.taskId);

    // Admin recovery re-executes the chain as a new run, carrying the archived run
    // in origin_run_ids. The hold follows the origin until that run completes.
    const replayRunId = 'run-dead-letter-source-replay';
    const replay = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: replayRunId,
          originRunIds: [replayRunId, sourceRunId],
        })
      )
    )._unsafeUnwrap();
    expect(await claimOne(repair.taskId, 'dead-letter-worker')).toBeNull();
    expect(await claimOne(legacy.taskId, 'dead-letter-worker')).toBeNull();

    await outbox.markDone(replay.taskId);
    // Recovery removes the archived row in the same transaction that inserts the
    // replay; model that so the predecessor gate can open too.
    await testContainer.db
      .deleteFrom('computed_update_dead_letter')
      .where('id', '=', source.taskId)
      .execute();

    expect(await claimOne(repair.taskId, 'dead-letter-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
    expect(await claimOne(legacy.taskId, 'dead-letter-worker')).toBe(legacy.taskId);
    await outbox.markDone(legacy.taskId);
  });

  it('discovers a source that dead-lettered before the repair was enqueued', async () => {
    const sourceTableId = `tbl${'s'.repeat(16)}`;
    const sourceFieldId = `fld${'t'.repeat(16)}`;
    const dependentTableId = `tbl${'u'.repeat(16)}`;
    const dependentFieldId = `fld${'v'.repeat(16)}`;
    const sourceRunId = 'run-already-dead-source';

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: sourceRunId })
      )
    )._unsafeUnwrap();
    const claimed = (
      await outbox.claimBatch({ workerId: 'dead-before-repair', limit: 10 })
    )._unsafeUnwrap();
    const sourceItem = claimed.find((task) => task.id === source.taskId);
    if (!sourceItem) throw new Error('source task was not claimed');
    await outbox.markFailed(sourceItem, 'terminal failure', {}, { directDeadLetter: true });

    // The source row is only in the archive now; a repair queued at this point
    // must still find it instead of coming out ungated.
    const outstanding = (
      await outbox.findOutstandingFieldBackfillTask({
        baseId: testContainer.baseId.toString(),
        tableId: sourceTableId,
        fieldIds: [sourceFieldId],
      })
    )._unsafeUnwrap();
    expect(outstanding?.runIds).toContain(sourceRunId);
    expect(outstanding?.taskIds).toContain(source.taskId);

    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-repair-after-dead',
          dependentRepair: true,
          gateRunIds: outstanding!.runIds,
        })
      )
    )._unsafeUnwrap();
    expect(await claimOne(repair.taskId, 'dead-before-repair')).toBeNull();

    // Recovery replays the chain under a new run id but keeps the archived run in
    // origin_run_ids; the repair follows the origin until that replay completes.
    const replayRunId = 'run-already-dead-source-replay';
    const replay = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: replayRunId,
          originRunIds: [replayRunId, sourceRunId],
        })
      )
    )._unsafeUnwrap();
    await testContainer.db
      .deleteFrom('computed_update_dead_letter')
      .where('id', '=', source.taskId)
      .execute();
    expect(await claimOne(repair.taskId, 'dead-before-repair')).toBeNull();
    await outbox.markDone(replay.taskId);
    expect(await claimOne(repair.taskId, 'dead-before-repair')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });

  it('releases the enqueue-after-dead gate only when the archive is explicitly discarded', async () => {
    const sourceTableId = `tbl${'w'.repeat(16)}`;
    const sourceFieldId = `fld${'x'.repeat(16)}`;
    const dependentTableId = `tbl${'y'.repeat(16)}`;
    const dependentFieldId = `fld${'z'.repeat(16)}`;
    const sourceRunId = 'run-discard-source';

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: sourceRunId })
      )
    )._unsafeUnwrap();
    const claimed = (
      await outbox.claimBatch({ workerId: 'discard-probe', limit: 10 })
    )._unsafeUnwrap();
    const sourceItem = claimed.find((task) => task.id === source.taskId);
    if (!sourceItem) throw new Error('source task was not claimed');
    await outbox.markFailed(sourceItem, 'terminal failure', {}, { directDeadLetter: true });

    const outstanding = (
      await outbox.findOutstandingFieldBackfillTask({
        baseId: testContainer.baseId.toString(),
        tableId: sourceTableId,
        fieldIds: [sourceFieldId],
      })
    )._unsafeUnwrap();
    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-discard-repair',
          dependentRepair: true,
          gateRunIds: outstanding!.runIds,
        })
      )
    )._unsafeUnwrap();
    expect(await claimOne(repair.taskId, 'discard-probe')).toBeNull();

    // Discard is explicit: dropping the archive row without a replay removes the
    // gate, so the dependent repair executes against the current source state.
    await testContainer.db
      .deleteFrom('computed_update_dead_letter')
      .where('id', '=', source.taskId)
      .execute();
    expect(await claimOne(repair.taskId, 'discard-probe')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });

  it('waits for every source run and never merges two gated repairs', async () => {
    const firstSource = {
      tableId: `tbl${'m'.repeat(16)}`,
      fieldId: `fld${'n'.repeat(16)}`,
      runId: 'run-multi-source-a',
    };
    const secondSource = {
      tableId: `tbl${'o'.repeat(16)}`,
      fieldId: `fld${'p'.repeat(16)}`,
      runId: 'run-multi-source-b',
    };
    const dependentTableId = `tbl${'q'.repeat(16)}`;
    const dependentFieldId = `fld${'r'.repeat(16)}`;

    const firstTask = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: firstSource.tableId,
          fieldId: firstSource.fieldId,
          runId: firstSource.runId,
        })
      )
    )._unsafeUnwrap();
    const secondTask = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: secondSource.tableId,
          fieldId: secondSource.fieldId,
          runId: secondSource.runId,
        })
      )
    )._unsafeUnwrap();

    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-multi-source-repair',
          dependentRepair: true,
          gateRunIds: [firstSource.runId, secondSource.runId],
          predecessorTaskId: firstTask.taskId,
        })
      )
    )._unsafeUnwrap();

    // A second repair for the same field is a separate row: merging would let
    // one of them inherit the other's wait without carrying its runs.
    const secondRepair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-multi-source-repair-2',
          dependentRepair: true,
          gateRunIds: [secondSource.runId],
        })
      )
    )._unsafeUnwrap();
    expect(secondRepair.merged).toBe(false);
    expect(secondRepair.taskId).not.toBe(repair.taskId);

    const first = (
      await outbox.claimBatch({ workerId: 'multi-worker', limit: 10 })
    )._unsafeUnwrap();
    const firstIds = first.map((task) => task.id);
    expect(firstIds).toContain(firstTask.taskId);
    expect(firstIds).toContain(secondTask.taskId);
    expect(firstIds).not.toContain(repair.taskId);

    await outbox.markDone(firstTask.taskId);
    // The first source settled; the second still holds both repairs.
    expect(await claimOne(repair.taskId, 'multi-worker')).toBeNull();
    expect(await claimOne(secondRepair.taskId, 'multi-worker')).toBeNull();

    await outbox.markDone(secondTask.taskId);
    expect(await claimOne(repair.taskId, 'multi-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
    expect(await claimOne(secondRepair.taskId, 'multi-worker')).toBe(secondRepair.taskId);
    await outbox.markDone(secondRepair.taskId);
  });

  it('reports a gated repair as deferred before any writer claim', async () => {
    const sourceTableId = `tbl${'W'.repeat(16)}`;
    const sourceFieldId = `fld${'X'.repeat(16)}`;
    const dependentTableId = `tbl${'Y'.repeat(16)}`;
    const dependentFieldId = `fld${'Z'.repeat(16)}`;

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-eligibility' })
      )
    )._unsafeUnwrap();
    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-eligibility-repair',
          dependentRepair: true,
          gateRunIds: ['run-eligibility'],
          predecessorTaskId: source.taskId,
        })
      )
    )._unsafeUnwrap();

    const sourceEligibility = await outbox.getTaskClaimEligibility(source.taskId);
    expect(sourceEligibility._unsafeUnwrap()).toMatchObject({ status: 'eligible' });

    // The wakeup precheck must see the hold, not an eligible task that would
    // burn a writer permit and open a doomed claim transaction.
    const heldEligibility = await outbox.getTaskClaimEligibility(repair.taskId);
    expect(heldEligibility._unsafeUnwrap()).toEqual({
      status: 'deferred',
      reason: 'dependent_gate',
      retryAt: null,
    });

    expect(await claimOne(source.taskId, 'eligibility-worker')).toBe(source.taskId);
    await outbox.markDone(source.taskId);

    const openEligibility = await outbox.getTaskClaimEligibility(repair.taskId);
    expect(openEligibility._unsafeUnwrap()).toMatchObject({ status: 'eligible' });
    expect(await claimOne(repair.taskId, 'eligibility-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });

  it('carries a merged run through the merged chain continuation', async () => {
    const sourceTableId = `tbl${'A'.repeat(16)}`;
    const sourceFieldId = `fld${'B'.repeat(16)}`;
    const dependentTableId = `tbl${'C'.repeat(16)}`;
    const dependentFieldId = `fld${'D'.repeat(16)}`;

    const firstRun = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-inline-a' })
      )
    )._unsafeUnwrap();
    // A second request for the same columns dedupes into the pending row; its
    // run survives only in origin_run_ids.
    const secondRun = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-inline-b' })
      )
    )._unsafeUnwrap();
    expect(secondRun.merged).toBe(true);
    expect(secondRun.taskId).toBe(firstRun.taskId);

    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-inline-repair',
          dependentRepair: true,
          gateRunIds: ['run-inline-b'],
          predecessorTaskId: firstRun.taskId,
        })
      )
    )._unsafeUnwrap();

    const [mergedTask] = (
      await outbox.claimBatch({ workerId: 'origin-worker', limit: 10 })
    )._unsafeUnwrap();
    if (!mergedTask || !isFieldBackfillOutboxItem(mergedTask)) {
      throw new Error('merged source task was not claimed');
    }
    expect(mergedTask.originRunIds).toContain('run-inline-b');

    // The worker copies the task's origins into the next cursor batch; the
    // absorbed run must stay matchable after the survivor row is deleted.
    const continuation = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: mergedTask.runId,
          cursor: `rec${'2'.padStart(16, '0')}`,
          originRunIds: mergedTask.originRunIds,
          predecessorTaskId: mergedTask.id,
        })
      )
    )._unsafeUnwrap();
    await outbox.markDone(mergedTask.id);

    expect(await claimOne(repair.taskId, 'origin-worker')).toBeNull();

    await outbox.markDone(continuation.taskId);
    expect(await claimOne(repair.taskId, 'origin-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });

  it('keeps absorbed runs through chained retry merges and their continuation', async () => {
    const sourceTableId = `tbl${'E'.repeat(16)}`;
    const sourceFieldId = `fld${'F'.repeat(16)}`;
    const dependentTableId = `tbl${'G'.repeat(16)}`;
    const dependentFieldId = `fld${'H'.repeat(16)}`;

    const repairedRun = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-retry-a' })
      )
    )._unsafeUnwrap();
    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-retry-repair',
          dependentRepair: true,
          gateRunIds: ['run-retry-a'],
          predecessorTaskId: repairedRun.taskId,
        })
      )
    )._unsafeUnwrap();

    const [claimed] = (
      await outbox.claimBatch({ workerId: 'retry-worker', limit: 10 })
    )._unsafeUnwrap();
    if (!claimed) throw new Error('source task was not claimed');

    // A refresh run for the same columns is pending when the source hands the
    // work back; releaseForRetry folds the retrying run into it.
    const firstMerge = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-retry-b' })
      )
    )._unsafeUnwrap();
    await outbox.releaseForRetry({
      task: claimed,
      reason: 'test.handoff',
      retryDelayMs: 0,
    });

    const firstMerged = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select(['id', 'run_id', 'origin_run_ids'])
      .where('id', '=', firstMerge.taskId)
      .executeTakeFirstOrThrow();
    expect(firstMerged.run_id).toBe('run-retry-b');
    expect(firstMerged.origin_run_ids).toContain('run-retry-a');

    const [secondClaimed] = (
      await outbox.claimBatch({ workerId: 'retry-worker', limit: 10 })
    )._unsafeUnwrap();
    if (!secondClaimed) throw new Error('merged source task was not claimed');

    // A second handoff merges the chain into another refresh run; both
    // absorbed runs must survive.
    const secondMerge = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: 'run-retry-c' })
      )
    )._unsafeUnwrap();
    await outbox.releaseForRetry({
      task: secondClaimed,
      reason: 'test.handoff-2',
      retryDelayMs: 0,
    });

    const secondMerged = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select(['id', 'run_id', 'origin_run_ids'])
      .where('id', '=', secondMerge.taskId)
      .executeTakeFirstOrThrow();
    expect(secondMerged.run_id).toBe('run-retry-c');
    expect(secondMerged.origin_run_ids).toEqual(
      expect.arrayContaining(['run-retry-a', 'run-retry-b'])
    );

    const [thirdClaimed] = (
      await outbox.claimBatch({ workerId: 'retry-worker', limit: 10 })
    )._unsafeUnwrap();
    if (!thirdClaimed || !isFieldBackfillOutboxItem(thirdClaimed)) {
      throw new Error('second merged source task was not claimed');
    }
    expect(thirdClaimed.originRunIds).toEqual(
      expect.arrayContaining(['run-retry-a', 'run-retry-b'])
    );

    const continuation = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: thirdClaimed.runId,
          cursor: `rec${'3'.padStart(16, '0')}`,
          originRunIds: thirdClaimed.originRunIds,
          predecessorTaskId: thirdClaimed.id,
        })
      )
    )._unsafeUnwrap();
    await outbox.markDone(thirdClaimed.id);

    expect(await claimOne(repair.taskId, 'retry-worker')).toBeNull();

    await outbox.markDone(continuation.taskId);
    expect(await claimOne(repair.taskId, 'retry-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });

  it('releases the repair when its own runs settle, even with another refresh run queued', async () => {
    const sourceTableId = `tbl${'s'.repeat(16)}`;
    const sourceFieldId = `fld${'t'.repeat(16)}`;
    const dependentTableId = `tbl${'u'.repeat(16)}`;
    const dependentFieldId = `fld${'v'.repeat(16)}`;
    const sourceRunId = 'run-owned-chain';

    const source = (
      await outbox.enqueueFieldBackfill(
        buildTask({ tableId: sourceTableId, fieldId: sourceFieldId, runId: sourceRunId })
      )
    )._unsafeUnwrap();
    const repair = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: dependentTableId,
          fieldId: dependentFieldId,
          runId: 'run-owning-repair',
          dependentRepair: true,
          gateRunIds: [sourceRunId],
          predecessorTaskId: source.taskId,
        })
      )
    )._unsafeUnwrap();
    expect(await claimOne(source.taskId, 'refresh-worker')).toBe(source.taskId);

    // A later refresh of the same source column uses a new run; it must not
    // starve the repair, which waits only for the runs it observed.
    const refresh = (
      await outbox.enqueueFieldBackfill(
        buildTask({
          tableId: sourceTableId,
          fieldId: sourceFieldId,
          runId: 'run-unrelated-refresh',
        })
      )
    )._unsafeUnwrap();
    expect(refresh.merged).toBe(false);

    await outbox.markDone(source.taskId);

    expect(await claimOne(repair.taskId, 'refresh-worker')).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
    expect(await claimOne(refresh.taskId, 'refresh-worker')).toBe(refresh.taskId);
    await outbox.markDone(refresh.taskId);
  });
});
