import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import { BaseId, FieldId, NoopHasher, TableId } from '@teable/v2-core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { v2RecordRepositoryPostgresTokens } from '../../../../di/tokens';
import { buildFieldBackfillTaskInput } from '../FieldBackfillOutboxPayload';
import type { IComputedUpdateOutbox } from '../IComputedUpdateOutbox';

/**
 * T8884: a legacy data database may not have computed_update_dead_letter yet.
 * The gate must degrade to the live-row hold instead of failing every claim, and
 * the enqueue-side source lookup must keep finding live backfills.
 */
describe('dependent repair gate without a dead-letter archive table (pglite)', () => {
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
    dependentRepair?: boolean;
    gateRunIds?: string[];
  }) =>
    buildFieldBackfillTaskInput({
      baseId: BaseId.create(testContainer.baseId.toString())._unsafeUnwrap(),
      tableId: TableId.create(params.tableId)._unsafeUnwrap(),
      fieldIds: [FieldId.create(params.fieldId)._unsafeUnwrap()],
      hasher,
      runId: params.runId,
      dependentRepair: params.dependentRepair,
      dependentGateRunIds: params.gateRunIds,
    });

  it('falls back to the live-row gate when the archive table is missing', async () => {
    const sourceTableId = `tbl${'a'.repeat(16)}`;
    const sourceFieldId = `fld${'b'.repeat(16)}`;
    const dependentTableId = `tbl${'c'.repeat(16)}`;
    const dependentFieldId = `fld${'d'.repeat(16)}`;
    const sourceRunId = 'run-legacy-schema-source';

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
          runId: 'run-legacy-schema-repair',
          dependentRepair: true,
          gateRunIds: [sourceRunId],
        })
      )
    )._unsafeUnwrap();

    // Drop what a legacy schema never had. CASCADE also removes the archive's
    // triggers and dependent seed constraints in this isolated test database.
    await sql`drop table computed_update_dead_letter cascade`.execute(testContainer.db);

    // The first claim touches the missing archive and retries with the live-row
    // gate; it must neither fail nor release the repair early.
    const held = await outbox.claimById(
      { taskId: repair.taskId, workerId: 'legacy-schema-probe' },
      undefined
    );
    expect(held._unsafeUnwrap()).toBeNull();

    // Enqueue-side lookup also degrades to the live outbox.
    const outstanding = (
      await outbox.findOutstandingFieldBackfillTask({
        baseId: testContainer.baseId.toString(),
        tableId: sourceTableId,
        fieldIds: [sourceFieldId],
      })
    )._unsafeUnwrap();
    expect(outstanding?.runIds).toContain(sourceRunId);

    await outbox.markDone(source.taskId);
    const claimed = await outbox.claimById(
      { taskId: repair.taskId, workerId: 'legacy-schema-probe' },
      undefined
    );
    expect(claimed._unsafeUnwrap()?.id).toBe(repair.taskId);
    await outbox.markDone(repair.taskId);
  });
});
