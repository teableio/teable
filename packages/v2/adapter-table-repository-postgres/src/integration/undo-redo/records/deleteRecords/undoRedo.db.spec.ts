/* eslint-disable @typescript-eslint/naming-convention */
import {
  ArchiveRecordsCommand,
  CreateFieldCommand,
  CreateRecordsCommand,
  DeleteRecordsCommand,
  RECORD_REMOVAL_REASON,
  UpdateRecordCommand,
  v2CoreTokens,
  type ArchiveRecordsResult,
  type CreateFieldResult,
  type CreateRecordsResult,
  type DeleteRecordsResult,
  type IUndoRedoStore,
  type UpdateRecordResult,
} from '@teable/v2-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createBasicTable,
  createUndoRedoDbHarness,
  disposeHarness,
  fetchRowById,
  findField,
  getFieldDbName,
  listRows,
  loadTable,
  type UndoRedoDbHarness,
} from '../../shared/undoRedoDbTestKit';

describe('undo-redo/deleteRecords (db)', () => {
  let harness: UndoRedoDbHarness | undefined;

  beforeEach(async () => {
    harness = await createUndoRedoDbHarness();
  });

  afterEach(async () => {
    await disposeHarness(harness);
    harness = undefined;
  });

  it('replays restore on undo and delete on redo', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Undo Delete Records');
    const titleField = findField(table, 'Title');
    const amountField = findField(table, 'Amount');
    const store = harness.container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId: table.id().toString(),
        records: [
          {
            fields: {
              [titleField.id().toString()]: 'Alpha',
              [amountField.id().toString()]: 1,
            },
          },
          {
            fields: {
              [titleField.id().toString()]: 'Beta',
              [amountField.id().toString()]: 2,
            },
          },
        ],
      })._unsafeUnwrap()
    );

    const deletedId = createResult.records[0]!.id().toString();

    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({
        tableId: table.id().toString(),
        recordIds: [deletedId],
      })._unsafeUnwrap()
    );

    const entry = (
      await store.list({
        actorId: harness.context.actorId,
        tableId: table.id(),
        windowId: harness.context.windowId!,
      })
    )
      ._unsafeUnwrap()
      .at(-1);

    expect(entry?.undoCommand.type).toBe('RestoreRecords');
    expect(entry?.redoCommand.type).toBe('DeleteRecords');
    expect(await fetchRowById(harness.db, table, deletedId)).toBeUndefined();
    expect(
      await harness.db
        .selectFrom('record_trash')
        .select(['record_id', 'snapshot', 'reason'])
        .where('table_id', '=', table.id().toString())
        .where('record_id', '=', deletedId)
        .execute()
    ).toEqual([]);
    expect(
      (
        await harness.db
          .selectFrom('table_trash')
          .select('snapshot')
          .where('table_id', '=', table.id().toString())
          .where('resource_type', '=', 'record')
          .execute()
      ).flatMap((row) => JSON.parse(row.snapshot as string) as string[])
    ).toContain(deletedId);

    await harness.undo(table.id().toString());
    expect(harness.probe.names()).toEqual(['UndoCommand', 'RestoreRecordsCommand']);
    expect(await fetchRowById(harness.db, table, deletedId)).toBeDefined();

    await harness.redo(table.id().toString());
    expect(harness.probe.names()).toEqual(['RedoCommand', 'DeleteRecordsCommand']);
    expect(await fetchRowById(harness.db, table, deletedId)).toBeUndefined();
  });

  it('[Y5901] restores live members and leaves a purged member deleted before projection', async () => {
    if (!harness) throw new Error('Missing harness');
    vi.stubEnv('TEABLE_RECORD_TRASH_MEMBER_WRITES', 'true');
    try {
      const table = await createBasicTable(harness, 'Member-backed restore');
      const tableId = table.id().toString();
      const title = findField(table, 'Title').id().toString();
      const result = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
        CreateRecordsCommand.create({
          tableId,
          records: ['keep', 'purge'].map((value) => ({ fields: { [title]: value } })),
        })._unsafeUnwrap()
      );
      const [keep, purge] = result.records.map((record) => record.id().toString());
      await harness.execute(
        DeleteRecordsCommand.create({ tableId, recordIds: [keep!, purge!] })._unsafeUnwrap()
      );
      const purged = await harness.db
        .deleteFrom('record_trash_member')
        .where('table_id', '=', tableId)
        .where('record_id', '=', purge!)
        .returning('record_id')
        .execute();
      expect(purged).toEqual([{ record_id: purge }]);
      await harness.undo(tableId);
      expect(await fetchRowById(harness.db, table, keep!)).toBeDefined();
      expect(await fetchRowById(harness.db, table, purge!)).toBeUndefined();
      expect(
        await harness.db
          .selectFrom('table_trash')
          .select('id')
          .where('table_id', '=', tableId)
          .execute()
      ).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The undo entry embeds full snapshots; the replay must consult trash so
  // records the user purged after the delete (emptied recycle bin, permanently
  // deleted items) stay gone instead of resurrecting from the stack payload.
  // Before recycle-bin JSON lands, purge is expressed by shrinking the
  // table_trash index snapshot.
  it('restores only records whose trash rows survived a partial purge', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Undo Partially Purged');
    const titleField = findField(table, 'Title');

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId: table.id().toString(),
        records: [
          { fields: { [titleField.id().toString()]: 'Survivor' } },
          { fields: { [titleField.id().toString()]: 'Purged' } },
        ],
      })._unsafeUnwrap()
    );
    const survivorId = createResult.records[0]!.id().toString();
    const purgedId = createResult.records[1]!.id().toString();

    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({
        tableId: table.id().toString(),
        recordIds: [survivorId, purgedId],
      })._unsafeUnwrap()
    );

    const trashIndex = await harness.db
      .selectFrom('table_trash')
      .select(['id', 'snapshot'])
      .where('table_id', '=', table.id().toString())
      .where('resource_type', '=', 'record')
      .executeTakeFirstOrThrow();
    await harness.db
      .updateTable('table_trash')
      .set({ snapshot: JSON.stringify([survivorId]) })
      .where('id', '=', trashIndex.id as string)
      .execute();

    await harness.undo(table.id().toString());
    expect(await fetchRowById(harness.db, table, survivorId)).toBeDefined();
    expect(await fetchRowById(harness.db, table, purgedId)).toBeUndefined();
  });

  it('does not restore purged records from the table_trash index after snapshots land', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Undo Purged After Snapshots');
    const titleField = findField(table, 'Title');
    const tableId = table.id().toString();

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId,
        records: [
          { fields: { [titleField.id().toString()]: 'Survivor' } },
          { fields: { [titleField.id().toString()]: 'Purged' } },
        ],
      })._unsafeUnwrap()
    );
    const survivorId = createResult.records[0]!.id().toString();
    const purgedId = createResult.records[1]!.id().toString();

    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({
        tableId,
        recordIds: [survivorId, purgedId],
      })._unsafeUnwrap()
    );

    const createdTime = new Date();
    await harness.db
      .insertInto('record_trash')
      .values([
        {
          id: 'rtrSurvivorTrash01',
          table_id: tableId,
          record_id: survivorId,
          snapshot: JSON.stringify({ id: survivorId }),
          created_by: harness.context.actorId.toString(),
          created_time: createdTime,
          reason: RECORD_REMOVAL_REASON.Deleted,
        },
        {
          id: 'rtrPurgedTrash0001',
          table_id: tableId,
          record_id: purgedId,
          snapshot: JSON.stringify({ id: purgedId }),
          created_by: harness.context.actorId.toString(),
          created_time: createdTime,
          reason: RECORD_REMOVAL_REASON.Deleted,
        },
      ])
      .execute();

    await harness.db
      .deleteFrom('record_trash')
      .where('table_id', '=', tableId)
      .where('record_id', '=', purgedId)
      .execute();

    await harness.undo(tableId);
    expect(await fetchRowById(harness.db, table, survivorId)).toBeDefined();
    expect(await fetchRowById(harness.db, table, purgedId)).toBeUndefined();

    await harness.redo(tableId);
    expect(await fetchRowById(harness.db, table, survivorId)).toBeUndefined();

    // The redo index is already committed while its record snapshots are still pending.
    await harness.undo(tableId);
    expect(await fetchRowById(harness.db, table, survivorId)).toBeDefined();
    expect(await fetchRowById(harness.db, table, purgedId)).toBeUndefined();
  });

  // Archive redo replays the carried write-ahead rows. It must (a) skip rows whose
  // archive snapshot the user purged between undo and redo — resurrecting them would
  // override an explicit permanent delete — and (b) stamp the replayed rows with the
  // replay time: the undo wrote a restore tombstone, and a row keeping its original
  // (older) archive time would be suppressed by that tombstone once it reaches cold
  // storage, then physically dropped by compaction.
  it('archive redo re-persists only surviving rows and stamps them with the replay time', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Redo Archived Partial Purge');
    const titleField = findField(table, 'Title');
    const tableId = table.id().toString();

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId,
        records: [
          { fields: { [titleField.id().toString()]: 'Survivor' } },
          { fields: { [titleField.id().toString()]: 'Purged' } },
        ],
      })._unsafeUnwrap()
    );
    const survivorId = createResult.records[0]!.id().toString();
    const purgedId = createResult.records[1]!.id().toString();

    // The archive command persists its snapshot rows inside the delete transaction,
    // building them from the delete capture.
    const archiveResult = await harness.execute<ArchiveRecordsCommand, ArchiveRecordsResult>(
      ArchiveRecordsCommand.create(
        { tableId, recordIds: [survivorId, purgedId] },
        { operationId: 'oprredoarchivetest1' }
      )._unsafeUnwrap()
    );
    expect([...archiveResult.archivedRecordIds].sort()).toEqual([survivorId, purgedId].sort());

    const archiveRowsAfterArchive = await harness.db
      .selectFrom('record_trash')
      .select(['record_id', 'created_time', 'operation_id', 'snapshot'])
      .where('table_id', '=', tableId)
      .where('reason', '=', RECORD_REMOVAL_REASON.Archived)
      .execute();
    expect(archiveRowsAfterArchive).toHaveLength(2);
    expect(archiveRowsAfterArchive.map((row) => row.operation_id)).toEqual([
      'oprredoarchivetest1',
      'oprredoarchivetest1',
    ]);
    const survivorSnapshot = JSON.parse(
      archiveRowsAfterArchive.find((row) => row.record_id === survivorId)!.snapshot as string
    ) as { id: string; fields: Record<string, unknown> };
    expect(survivorSnapshot.id).toBe(survivorId);
    expect(survivorSnapshot.fields[titleField.id().toString()]).toBe('Survivor');
    const originalArchiveTime = new Date(archiveRowsAfterArchive[0]!.created_time as Date);

    // permanently delete one archived record while both sit in the archive
    await harness.db
      .deleteFrom('record_trash')
      .where('table_id', '=', tableId)
      .where('record_id', '=', purgedId)
      .execute();

    await harness.undo(tableId);
    expect(await fetchRowById(harness.db, table, survivorId)).toBeDefined();
    expect(await fetchRowById(harness.db, table, purgedId)).toBeUndefined();

    await harness.redo(tableId);
    expect(await fetchRowById(harness.db, table, survivorId)).toBeUndefined();
    expect(await fetchRowById(harness.db, table, purgedId)).toBeUndefined();

    const archiveRowsAfterRedo = await harness.db
      .selectFrom('record_trash')
      .select(['record_id', 'created_time'])
      .where('table_id', '=', tableId)
      .where('reason', '=', RECORD_REMOVAL_REASON.Archived)
      .execute();
    expect(archiveRowsAfterRedo.map((row) => row.record_id)).toEqual([survivorId]);
    expect(new Date(archiveRowsAfterRedo[0]!.created_time as Date).getTime()).toBeGreaterThan(
      originalArchiveTime.getTime()
    );
  });

  // A concurrent delete winning the race must not leave ghost archive rows: the
  // command reports zero archived ids and persists nothing.
  it('archiving already-deleted records succeeds with an empty result and no snapshot rows', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Archive Already Deleted');
    const titleField = findField(table, 'Title');
    const tableId = table.id().toString();

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId,
        records: [{ fields: { [titleField.id().toString()]: 'Racer' } }],
      })._unsafeUnwrap()
    );
    const recordId = createResult.records[0]!.id().toString();

    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({ tableId, recordIds: [recordId] })._unsafeUnwrap()
    );

    const archiveResult = await harness.execute<ArchiveRecordsCommand, ArchiveRecordsResult>(
      ArchiveRecordsCommand.create(
        { tableId, recordIds: [recordId] },
        { operationId: 'oprarchiveracetest1' }
      )._unsafeUnwrap()
    );
    expect(archiveResult.archivedRecordIds).toEqual([]);

    const archivedRows = await harness.db
      .selectFrom('record_trash')
      .select(['record_id'])
      .where('table_id', '=', tableId)
      .where('reason', '=', RECORD_REMOVAL_REASON.Archived)
      .execute();
    expect(archivedRows).toEqual([]);
  });

  it('undo is a successful no-op after every trash row was purged', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Undo Fully Purged');
    const titleField = findField(table, 'Title');

    const createResult = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId: table.id().toString(),
        records: [{ fields: { [titleField.id().toString()]: 'Gone' } }],
      })._unsafeUnwrap()
    );
    const recordId = createResult.records[0]!.id().toString();

    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({
        tableId: table.id().toString(),
        recordIds: [recordId],
      })._unsafeUnwrap()
    );

    await harness.db
      .deleteFrom('record_trash')
      .where('table_id', '=', table.id().toString())
      .execute();
    await harness.db
      .deleteFrom('table_trash')
      .where('table_id', '=', table.id().toString())
      .where('resource_type', '=', 'record')
      .execute();

    await harness.undo(table.id().toString());
    expect(harness.probe.names()).toEqual(['UndoCommand', 'RestoreRecordsCommand']);
    expect(await fetchRowById(harness.db, table, recordId)).toBeUndefined();
  });

  it('restores multi-batch (>500) self-referential links, increments __version, and cleans table_trash before record_trash lands', async () => {
    if (!harness) throw new Error('Missing harness');

    const table = await createBasicTable(harness, 'Undo MultiBatch SelfLink');
    const titleField = findField(table, 'Title');
    const tableId = table.id().toString();
    const parentFieldId = `fld${'p'.repeat(16)}`;

    await harness.execute<CreateFieldCommand, CreateFieldResult>(
      CreateFieldCommand.create({
        baseId: harness.testContainer.baseId.toString(),
        tableId,
        field: {
          id: parentFieldId,
          type: 'link',
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: tableId,
            lookupFieldId: titleField.id().toString(),
          },
        },
      })._unsafeUnwrap()
    );

    const updatedTable = await loadTable(harness, table);
    const parentDbName = getFieldDbName(updatedTable, 'Parent');
    const titleFieldIdStr = titleField.id().toString();

    const batchA = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId,
        records: Array.from({ length: 251 }, (_, index) => ({
          fields: { [titleFieldIdStr]: `Row A-${index}` },
        })),
      })._unsafeUnwrap()
    );
    const batchB = await harness.execute<CreateRecordsCommand, CreateRecordsResult>(
      CreateRecordsCommand.create({
        tableId,
        records: Array.from({ length: 251 }, (_, index) => ({
          fields: { [titleFieldIdStr]: `Row B-${index}` },
        })),
      })._unsafeUnwrap()
    );

    const parentId = batchA.records[0]!.id().toString();
    const childId = batchB.records[250]!.id().toString();

    await harness.execute<UpdateRecordCommand, UpdateRecordResult>(
      UpdateRecordCommand.create({
        tableId,
        recordId: childId,
        fields: { [parentFieldId]: { id: parentId } },
      })._unsafeUnwrap()
    );

    const preDeleteChild = await fetchRowById(harness.db, updatedTable, childId);
    expect(Number(preDeleteChild?.__version)).toBe(2);

    const allIds = [...batchA.records, ...batchB.records].map((record) => record.id().toString());
    await harness.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      DeleteRecordsCommand.create({
        tableId,
        recordIds: allIds,
      })._unsafeUnwrap()
    );

    const recordTrashRows = await harness.db
      .selectFrom('record_trash')
      .select('id')
      .where('table_id', '=', tableId)
      .execute();
    const tableTrashBeforeUndo = await harness.db
      .selectFrom('table_trash')
      .select('id')
      .where('table_id', '=', tableId)
      .where('resource_type', '=', 'record')
      .execute();
    expect(recordTrashRows).toHaveLength(0);
    expect(tableTrashBeforeUndo.length).toBeGreaterThanOrEqual(1);

    await harness.undo(tableId);

    const restoredRows = await listRows(harness.db, updatedTable);
    expect(restoredRows).toHaveLength(502);

    const restoredChild = await fetchRowById(harness.db, updatedTable, childId);
    expect(restoredChild).toBeDefined();
    const rawParent = restoredChild?.[parentDbName];
    const parsedParent = (typeof rawParent === 'string' ? JSON.parse(rawParent) : rawParent) as
      | { id?: string }
      | null
      | undefined;
    expect(parsedParent?.id).toBe(parentId);
    expect(Number(restoredChild?.__version)).toBe(3);

    const tableTrashAfterUndo = await harness.db
      .selectFrom('table_trash')
      .select('id')
      .where('table_id', '=', tableId)
      .where('resource_type', '=', 'record')
      .execute();
    expect(tableTrashAfterUndo).toHaveLength(0);
  });
});
