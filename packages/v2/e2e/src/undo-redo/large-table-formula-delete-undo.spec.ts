/**
 * Undo restores a deleted field and the fields that read it as separate
 * commands. When the source field's backfill is deferred (its table is over the
 * hybrid threshold), the restored referencing field used to compute straight
 * away from the still-empty source column and stay empty after the queue had
 * finished (T8884). The restored dependent is now queued behind that deferred
 * backfill; a small source table keeps the inline behavior.
 */
import { getRandomString } from '@teable/v2-core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from '../shared/globalTestContext';
import { executeUndo } from './shared/undoRedoE2eTestKit';

const createFieldId = () => `fld${getRandomString(16)}`;

describe('undo-redo: delete a formula field on a large table', () => {
  let ctx: SharedTestContext;
  const createdTables: string[] = [];

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  afterAll(async () => {
    if (!ctx) return;
    for (const tableId of createdTables) {
      await ctx.deleteTable(tableId).catch(() => undefined);
    }
  });

  const getDbFieldName = async (fieldId: string): Promise<string> => {
    const row = await ctx.testContainer.metaDb
      .selectFrom('field')
      .select('db_field_name')
      .where('id', '=', fieldId)
      .executeTakeFirst();
    if (!row?.db_field_name) throw new Error(`Missing db field name for field ${fieldId}`);
    return row.db_field_name;
  };

  const readStoredValues = async (
    tableId: string,
    dbFieldName: string,
    recordIds: ReadonlyArray<string>
  ): Promise<unknown[]> => {
    const result = await sql<{ id: string; value: unknown }>`
      SELECT "__id" AS id, ${sql.ref(dbFieldName)} AS value
      FROM ${sql.table(`${ctx.baseId}.${tableId}`)}
      WHERE "__id" IN (${sql.join(
        recordIds.map((recordId) => sql.val(recordId)),
        sql`, `
      )})
    `.execute(ctx.testContainer.db);
    const byId = new Map(result.rows.map((row) => [String(row.id), row.value]));
    return recordIds.map((recordId) => byId.get(recordId));
  };

  /** The pending source backfill and the dependent repairs gated behind it. */
  const gatedRepairs = async (sourceTableId: string, dependentTableId: string) => {
    const sourceTasks = await ctx.testContainer.db
      .selectFrom('computed_update_outbox')
      .select('id')
      .where('base_id', '=', ctx.baseId)
      .where('seed_table_id', '=', sourceTableId)
      .where('change_type', '=', 'field-backfill')
      .where('status', '=', 'pending')
      .execute();
    const sourceTaskIds = sourceTasks.map((row) => String(row.id));
    if (sourceTaskIds.length === 0) return { sourceTaskIds, repairTaskIds: [] as string[] };

    const repairs = await ctx.testContainer.db
      .selectFrom('computed_update_outbox')
      .select(['id', 'predecessor_task_id'])
      .where('base_id', '=', ctx.baseId)
      .where('seed_table_id', '=', dependentTableId)
      .where('change_type', '=', 'field-backfill')
      .where('status', 'in', ['pending', 'processing'])
      .execute();
    return {
      sourceTaskIds,
      repairTaskIds: repairs
        .filter((row) => sourceTaskIds.includes(String(row.predecessor_task_id)))
        .map((row) => String(row.id)),
    };
  };

  const setup = async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = await ctx.createTable({
      baseId: ctx.baseId,
      name: `Large source ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
        {
          type: 'formula',
          id: sourceFormulaId,
          name: 'Code',
          options: { expression: `UPPER({${sourceNameId}})` },
        },
      ],
    });
    createdTables.push(source.id);
    const sourceRecords = await ctx.createRecords(source.id, [
      { fields: { [sourceNameId]: 'first' } },
      { fields: { [sourceNameId]: 'second' } },
    ]);

    const readerNameId = createFieldId();
    const readerLinkId = createFieldId();
    const readerLookupId = createFieldId();
    const reader = await ctx.createTable({
      baseId: ctx.baseId,
      name: `Reader ${getRandomString(6)}`,
      fields: [
        { type: 'singleLineText', id: readerNameId, name: 'Label', isPrimary: true },
        {
          type: 'link',
          id: readerLinkId,
          name: 'Source',
          options: {
            relationship: 'manyOne',
            foreignTableId: source.id,
            lookupFieldId: sourceNameId,
          },
        },
        {
          type: 'lookup',
          id: readerLookupId,
          name: 'Code',
          options: {
            linkFieldId: readerLinkId,
            foreignTableId: source.id,
            lookupFieldId: sourceFormulaId,
          },
        },
      ],
    });
    createdTables.push(reader.id);
    const readerRecords = await ctx.createRecords(
      reader.id,
      sourceRecords.map((record) => ({
        fields: { [readerNameId]: 'row', [readerLinkId]: { id: record.id } },
      }))
    );
    await ctx.drainOutbox();

    return { source, sourceFormulaId, reader, readerLookupId, sourceRecords, readerRecords };
  };

  /**
   * The hybrid threshold reads `pg_class` by (base schema, table name), while
   * the v2 physical relation is a dotted name in `public`. Seed the catalog
   * shape the estimator looks for so the deferral decision is deterministic:
   * 20000 defers the source backfill, 0 keeps the reader inline.
   */
  const installRowCountEstimate = async (tableId: string, reltuples: number) => {
    const db = ctx.testContainer.dataDb;
    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(ctx.baseId)}`.execute(db);
    await sql`CREATE TABLE IF NOT EXISTS ${sql.id(ctx.baseId, tableId)} (id int)`.execute(db);

    const schema = await sql<{ present: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${ctx.baseId}) AS present
    `.execute(db);
    if (!schema.rows[0]?.present) {
      throw new Error(`Row-count fixture did not create schema ${ctx.baseId}`);
    }

    const updated = await sql`
      UPDATE pg_class c
      SET reltuples = ${reltuples}
      FROM pg_namespace n
      WHERE n.oid = c.relnamespace
        AND n.nspname = ${ctx.baseId}
        AND c.relname = ${tableId}
    `.execute(db);
    if (Number(updated.numAffectedRows ?? 0n) === 0) {
      const relations = await sql<{ schema: string; name: string }>`
        SELECT n.nspname AS schema, c.relname AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname LIKE ${`%${tableId}%`}
        ORDER BY n.nspname
      `.execute(db);
      throw new Error(
        `Row-count fixture found no relation ${ctx.baseId}.${tableId}; candidates: ${JSON.stringify(
          relations.rows
        )}`
      );
    }
  };

  it('recomputes the referencing lookup after the deferred source backfill completes', async () => {
    const { source, sourceFormulaId, reader, readerLookupId, sourceRecords, readerRecords } =
      await setup();
    const sourceRecordIds = sourceRecords.map((record) => record.id);
    const readerRecordIds = readerRecords.map((record) => record.id);
    const sourceFieldDbName = await getDbFieldName(sourceFormulaId);
    const readerFieldDbName = await getDbFieldName(readerLookupId);

    expect(await readStoredValues(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);

    // The reader stays small so its lookup is computed inline; only the source
    // defers, which is the reported shape.
    await installRowCountEstimate(reader.id, 0);
    await installRowCountEstimate(source.id, 20000);

    await ctx.deleteField({ tableId: source.id, fieldId: sourceFormulaId });
    await executeUndo(ctx, source.id);

    // The deferred backfill has not run yet: the formula column is empty, and
    // the referencing lookup must have a repair queued behind that backfill.
    expect(await readStoredValues(source.id, sourceFieldDbName, sourceRecordIds)).toEqual([
      null,
      null,
    ]);
    const repairs = await gatedRepairs(source.id, reader.id);
    expect(repairs.sourceTaskIds.length).toBeGreaterThan(0);
    expect(repairs.repairTaskIds.length).toBeGreaterThan(0);

    await ctx.drainOutbox();

    expect(await readStoredValues(source.id, sourceFieldDbName, sourceRecordIds)).toEqual([
      'FIRST',
      'SECOND',
    ]);
    expect(await readStoredValues(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);
  }, 120_000);

  it('keeps the inline restore for a small source table', async () => {
    const { source, sourceFormulaId, reader, readerLookupId, sourceRecords, readerRecords } =
      await setup();
    const sourceRecordIds = sourceRecords.map((record) => record.id);
    const readerRecordIds = readerRecords.map((record) => record.id);
    const sourceFieldDbName = await getDbFieldName(sourceFormulaId);
    const readerFieldDbName = await getDbFieldName(readerLookupId);

    await installRowCountEstimate(source.id, 0);
    await installRowCountEstimate(reader.id, 0);

    await ctx.deleteField({ tableId: source.id, fieldId: sourceFormulaId });
    await executeUndo(ctx, source.id);

    // A small table restores both fields inline, so nothing is queued for it.
    const repairs = await gatedRepairs(source.id, reader.id);
    expect(repairs.sourceTaskIds).toEqual([]);
    expect(repairs.repairTaskIds).toEqual([]);
    expect(await readStoredValues(source.id, sourceFieldDbName, sourceRecordIds)).toEqual([
      'FIRST',
      'SECOND',
    ]);
    expect(await readStoredValues(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);
  }, 120_000);
});
