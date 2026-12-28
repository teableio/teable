/* eslint-disable @typescript-eslint/naming-convention */
/**
 * T8884 follow-up: with a cursor-batched (deferred) source backfill it is not
 * enough to hold the restored dependent repair behind the source's first batch.
 * This isolated harness forces one record per batch so the source chain has a
 * continuation task, then checks that the repair stays unclaimed until the chain
 * is gone and that both restored columns read back correctly.
 */
import type { Server } from 'node:http';

import {
  buildFieldBackfillTaskInput,
  v2RecordRepositoryPostgresTokens,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  createRecordsOkResponseSchema,
  createTableOkResponseSchema,
  deleteFieldOkResponseSchema,
  listTableRecordsOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  ActorId,
  BaseId,
  FieldId,
  MemoryUndoRedoStore,
  NoopHasher,
  TableId,
  UndoCommand,
  getRandomString,
  v2CoreTokens,
  type ICommandBus,
  startOperationAttribution,
} from '@teable/v2-core';
import express from 'express';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createE2eTestContainer } from '../shared/createE2eTestContainer';

const WINDOW_ID = 'e2e-window';
const createFieldId = () => `fld${getRandomString(16)}`;
const createTableId = () => `tbl${getRandomString(16)}`;

describe('undo-redo: dependent repair waits for every source backfill batch', () => {
  let testContainer: IV2NodeTestContainer;
  let baseId: string;
  let actorId: ActorId;
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    testContainer = await createE2eTestContainer({
      computedUpdate: { outboxConfig: { fieldBackfillBatchSize: 1 } },
    });
    baseId = testContainer.baseId.toString();
    // The isolated container has no undo store by default; the shared e2e
    // context registers one for the same reason.
    testContainer.container.registerInstance(v2CoreTokens.undoRedoStore, new MemoryUndoRedoStore());

    const executionContext = await createStandaloneExecutionContext(testContainer);
    actorId = executionContext.actorId;
    const scopedContext = { ...executionContext, windowId: WINDOW_ID };

    const app = express();
    app.use(
      createV2ExpressRouter({
        createContainer: () => testContainer.container,
        createExecutionContext: () => scopedContext,
      })
    );
    const listening = Promise.withResolvers<Server>();
    const pendingServer = app.listen(0, '127.0.0.1', () => listening.resolve(pendingServer));
    pendingServer.once('error', listening.reject);
    server = await listening.promise;
    server.keepAliveTimeout = 0;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP listen address');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    try {
      if (server) {
        const closed = Promise.withResolvers<void>();
        server.close((error) => (error ? closed.reject(error) : closed.resolve()));
        await closed.promise;
      }
    } finally {
      await testContainer?.dispose();
    }
  });

  const request = async (path: string, payload: unknown, method = 'POST') => {
    const response = await fetch(`${baseUrl}/tables/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body: unknown = await response.json();
    if (!response.ok) throw new Error(`${path} ${response.status}: ${JSON.stringify(body)}`);
    return body;
  };

  /**
   * Force the hybrid estimator to see a large source table. The estimator splits
   * `db_table_name` at the first dot and reads `pg_class.reltuples`, so the
   * fixture creates exactly that relation and updates its statistics.
   */
  const installLargeTableEstimate = async (tableId: string, reltuples: number) => {
    const db = testContainer.dataDb;
    const meta = await testContainer.metaDb
      .selectFrom('table_meta')
      .select('db_table_name')
      .where('id', '=', tableId)
      .executeTakeFirst();
    if (!meta?.db_table_name) throw new Error(`Missing db_table_name for ${tableId}`);
    const name = String(meta.db_table_name);
    const dot = name.indexOf('.');
    const schema = dot === -1 ? 'public' : name.slice(0, dot);
    const tableName = dot === -1 ? name : name.slice(dot + 1);
    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(schema)}`.execute(db);
    await sql`CREATE TABLE IF NOT EXISTS ${sql.id(schema, tableName)} (id int)`.execute(db);
    const updated = await sql`
      UPDATE pg_class c
      SET reltuples = ${reltuples}
      FROM pg_namespace n
      WHERE n.oid = c.relnamespace AND n.nspname = ${schema} AND c.relname = ${tableName}
    `.execute(db);
    if (Number(updated.numAffectedRows ?? 0n) === 0) {
      throw new Error(`Row-count fixture found no relation ${schema}.${tableName}`);
    }
  };

  const readRepairRows = async () => {
    const rows = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select([
        'id',
        'seed_table_id',
        'run_id',
        'origin_run_ids',
        'affected_field_ids',
        'change_type',
        'plan_hash',
        'status',
        'dirty_stats',
      ])
      .where('base_id', '=', baseId)
      .execute();
    return rows.map((row) => ({
      id: String(row.id),
      seedTableId: String(row.seed_table_id),
      runId: String(row.run_id),
      originRunIds: (row.origin_run_ids ?? []) as string[],
      fieldIds: (row.affected_field_ids ?? []) as string[],
      changeType: String(row.change_type),
      planHash: String(row.plan_hash),
      status: String(row.status),
      gateRunIds: (() => {
        const stats = (row.dirty_stats ?? {}) as Record<string, unknown>;
        return Array.isArray(stats.dependentGateRunIds)
          ? stats.dependentGateRunIds.map(String)
          : [];
      })(),
    }));
  };

  const flattenValues = (values: ReadonlyArray<unknown>): string[] =>
    values.flatMap((value) => {
      if (value == null) return [];
      if (Array.isArray(value)) return flattenValues(value);
      return [String(value)];
    });

  const createLookupPair = async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Chain source ${getRandomString(6)}`,
        fields: [
          { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: sourceFormulaId,
            name: 'Code',
            options: { expression: `UPPER({${sourceNameId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    const sourceRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: source.id,
        records: [
          { fields: { [sourceNameId]: 'first' } },
          { fields: { [sourceNameId]: 'second' } },
        ],
      })
    ).data.records;
    expect(sourceRecords).toHaveLength(2);

    const readerNameId = createFieldId();
    const readerLinkId = createFieldId();
    const readerLookupId = createFieldId();
    const reader = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Chain reader ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: readerNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'link',
        id: readerLinkId,
        name: 'Source',
        options: {
          relationship: 'manyOne',
          foreignTableId: source.id,
          lookupFieldId: sourceNameId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'lookup',
        id: readerLookupId,
        name: 'Code',
        options: {
          linkFieldId: readerLinkId,
          foreignTableId: source.id,
          lookupFieldId: sourceFormulaId,
        },
      },
    });
    const readerRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: reader.id,
        records: sourceRecords.map((record) => ({
          fields: { [readerNameId]: 'row', [readerLinkId]: { id: record.id } },
        })),
      })
    ).data.records;

    await testContainer.processOutbox();
    return {
      source,
      sourceNameId,
      sourceFormulaId,
      sourceRecords,
      reader,
      readerLookupId,
      readerRecords,
    };
  };

  it.each([
    { when: 'during', edit: false },
    { when: 'after', edit: false },
    { when: 'during', edit: true },
  ])(
    'undo $when paged lookup cleanup restores values (source edit: $edit)',
    async ({ when, edit }) => {
      const {
        source,
        sourceNameId,
        sourceFormulaId,
        sourceRecords,
        reader,
        readerLookupId,
        readerRecords,
      } = await createLookupPair();
      const column = await getDbFieldName(reader.id, readerLookupId);
      const ids = readerRecords.map((record) => record.id);
      const readValues = () => readColumn(reader.id, column, ids);
      const blank = createRecordsOkResponseSchema.parse(
        await request('createRecords', { tableId: reader.id, records: [{ fields: {} }] })
      ).data.records[0]!;
      await testContainer.processOutbox();
      const blankVersion = async () => {
        const result = await sql<{ version: string; value: unknown }>`
        SELECT xmin::text AS version, ${sql.id(column)} AS value
        FROM ${sql.table(`${baseId}.${reader.id}`)} WHERE __id = ${blank.id}
      `.execute(testContainer.dataDb);
        expect(result.rows[0]!.value).toBeNull();
        return result.rows[0]!.version;
      };
      const before = await blankVersion();
      await installLargeTableEstimate(reader.id, 20_000);
      await request(
        'deleteField',
        { baseId, tableId: source.id, fieldId: sourceFormulaId },
        'DELETE'
      );

      // Stored reads must hide stale values even before the first physical cleanup page.
      const params = new URLSearchParams({
        baseId,
        tableId: reader.id,
        filter: JSON.stringify({ fieldId: readerLookupId, operator: 'isEmpty' }),
      });
      const response = await fetch(`${baseUrl}/tables/listRecords?${params}`);
      const { records } = listTableRecordsOkResponseSchema.parse(await response.json()).data;
      expect(records).toHaveLength(3);
      for (const row of records) expect(row.fields[readerLookupId] ?? null).toBeNull();
      expect(await readValues()).toEqual([['FIRST'], ['SECOND']]);
      const task = (await readRepairRows()).find(
        (row) =>
          row.seedTableId === reader.id &&
          row.changeType === 'field-backfill' &&
          row.fieldIds.includes(readerLookupId)
      );
      if (!task) throw new Error('Missing lookup cleanup task');
      const worker = testContainer.container.resolve<ComputedUpdateWorker>(
        v2RecordRepositoryPostgresTokens.computedUpdateWorker
      );
      const page = await worker.runTaskById({
        taskId: task.id,
        workerId: 'cleanup-page',
        yieldAfterTask: true,
      });
      expect(page._unsafeUnwrap()).toBe(true);
      const afterFirstPage = await readValues();
      expect(afterFirstPage.filter((value) => value === null)).toHaveLength(1);
      const nextCleanup = async () =>
        (await readRepairRows()).find(
          (row) =>
            row.runId === task.runId && row.seedTableId === reader.id && row.status === 'pending'
        );
      const continuation = await nextCleanup();
      if (!continuation) throw new Error('Missing cleanup continuation');
      if (when === 'after') {
        await testContainer.processOutbox();
        expect(await readValues()).toEqual([null, null]);
      }
      expect(await blankVersion()).toBe(before);

      const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
      const undo = await commandBus.execute(
        { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
        UndoCommand.create({ tableId: source.id, windowId: WINDOW_ID })._unsafeUnwrap()
      );
      if (undo.isErr()) throw new Error(undo.error.message);
      if (when === 'during') {
        // Inspect the old cursor before a fresh repair can hide a destructive clear.
        const survivor = afterFirstPage.findIndex((value) => value !== null);
        // Once restored, the blank row can sort before the surviving row. Drain
        // only this run, checking each page before any new repair is processed.
        let cursor: typeof continuation | undefined = continuation;
        for (let i = 0; cursor && i < ids.length; i++) {
          const resumed = await worker.runTaskById({
            taskId: cursor.id,
            workerId: 'cleanup-resumed',
            yieldAfterTask: true,
          });
          expect(resumed._unsafeUnwrap()).toBe(true);
          expect((await readValues())[survivor]).toEqual(afterFirstPage[survivor]);
          cursor = await nextCleanup();
        }
        expect(cursor).toBeUndefined();
      }
      if (edit) {
        await request('updateRecord', {
          tableId: source.id,
          recordId: sourceRecords[0]!.id,
          fields: { [sourceNameId]: 'latest' },
        });
      }
      await testContainer.processOutbox();
      expect(await readValues()).toEqual([[edit ? 'LATEST' : 'FIRST'], ['SECOND']]);
    }
  );

  it('recomputes the lookup after a two-batch source backfill chain', async () => {
    const { source, sourceFormulaId, sourceRecords, reader, readerLookupId, readerRecords } =
      await createLookupPair();
    await installLargeTableEstimate(source.id, 20_000);

    const sourceFieldDbName = await getDbFieldName(source.id, sourceFormulaId);
    const readerFieldDbName = await getDbFieldName(reader.id, readerLookupId);
    const readerRecordIds = readerRecords.map((record) => record.id);

    expect(
      await readColumn(
        source.id,
        sourceFieldDbName,
        sourceRecords.map((r) => r.id)
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(await readColumn(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);

    deleteFieldOkResponseSchema.parse(
      await request(
        'deleteField',
        { baseId, tableId: source.id, fieldId: sourceFormulaId },
        'DELETE'
      )
    );

    const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const undoResult = await commandBus.execute(
      { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
      UndoCommand.create({ tableId: source.id, windowId: WINDOW_ID })._unsafeUnwrap()
    );
    if (undoResult.isErr()) throw new Error(`Undo failed: ${undoResult.error.message}`);

    const chain = await readChainRows(source.id, reader.id);
    expect(chain.sourceRunIds.length).toBeGreaterThan(0);
    expect(chain.repairTaskIds.length).toBeGreaterThan(0);
    for (const gateRunIds of chain.repairGateRunIds) {
      expect(gateRunIds.length).toBeGreaterThan(0);
      expect(gateRunIds).toContain(chain.sourceRunIds[0]);
    }

    // The chain is still outstanding, so the repair is not claimable yet.
    const outbox = testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const probe = await outbox.claimById(
      { taskId: chain.repairTaskIds[0]!, workerId: 'gate-probe' },
      undefined
    );
    expect(probe._unsafeUnwrap()).toBeNull();

    await testContainer.processOutbox();

    // One record per batch: the source chain ran at least two tasks.
    const runHistory = await sql<{ count: number; predecessor: string | null }>`
      SELECT count(*)::int AS count, max(predecessor_task_id) AS predecessor
      FROM computed_update_run_history
      WHERE base_id = ${baseId} AND run_id = ${chain.sourceRunIds[0]} AND change_type = 'field-backfill'
    `.execute(testContainer.db);
    expect(runHistory.rows[0]?.count ?? 0).toBeGreaterThanOrEqual(2);

    expect(
      await readColumn(
        source.id,
        sourceFieldDbName,
        sourceRecords.map((r) => r.id)
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(await readColumn(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);

    const dead = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM computed_update_dead_letter
    `.execute(testContainer.db);
    expect(dead.rows[0]?.count ?? 0).toBe(0);
  }, 120_000);

  it('holds the repair when the source backfill dead-letters and releases it after the replay', async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Dead letter source ${getRandomString(6)}`,
        fields: [
          { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: sourceFormulaId,
            name: 'Code',
            options: { expression: `UPPER({${sourceNameId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    const sourceRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: source.id,
        records: [
          { fields: { [sourceNameId]: 'first' } },
          { fields: { [sourceNameId]: 'second' } },
        ],
      })
    ).data.records;

    const readerNameId = createFieldId();
    const readerLinkId = createFieldId();
    const readerLookupId = createFieldId();
    const reader = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Dead letter reader ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: readerNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'link',
        id: readerLinkId,
        name: 'Source',
        options: {
          relationship: 'manyOne',
          foreignTableId: source.id,
          lookupFieldId: sourceNameId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'lookup',
        id: readerLookupId,
        name: 'Code',
        options: {
          linkFieldId: readerLinkId,
          foreignTableId: source.id,
          lookupFieldId: sourceFormulaId,
        },
      },
    });
    const readerRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: reader.id,
        records: sourceRecords.map((record) => ({
          fields: { [readerNameId]: 'row', [readerLinkId]: { id: record.id } },
        })),
      })
    ).data.records;
    const readerRecordIds = readerRecords.map((record) => record.id);

    await testContainer.processOutbox();
    await installLargeTableEstimate(source.id, 20_000);
    const sourceFieldDbName = await getDbFieldName(source.id, sourceFormulaId);
    const readerFieldDbName = await getDbFieldName(reader.id, readerLookupId);

    deleteFieldOkResponseSchema.parse(
      await request(
        'deleteField',
        { baseId, tableId: source.id, fieldId: sourceFormulaId },
        'DELETE'
      )
    );
    const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const undoResult = await commandBus.execute(
      { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
      UndoCommand.create({ tableId: source.id, windowId: WINDOW_ID })._unsafeUnwrap()
    );
    if (undoResult.isErr()) throw new Error(`Undo failed: ${undoResult.error.message}`);

    const chain = await readChainRows(source.id, reader.id);
    expect(chain.sourceTaskIds.length).toBeGreaterThan(0);
    expect(chain.repairTaskIds.length).toBeGreaterThan(0);

    const outbox = testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const sourceClaim = await outbox.claimById(
      { taskId: chain.sourceTaskIds[0]!, workerId: 'dead-letter-probe' },
      undefined
    );
    const sourceItem = sourceClaim._unsafeUnwrap();
    if (!sourceItem) throw new Error('source backfill was not claimable');
    await outbox.markFailed(sourceItem, 'forced terminal failure', {}, { directDeadLetter: true });

    // A dead-lettered source is not a finished chain: its dependent repair must not
    // run on the partially rebuilt column.
    expect(
      (
        await outbox.claimById(
          { taskId: chain.repairTaskIds[0]!, workerId: 'dead-letter-probe' },
          undefined
        )
      )._unsafeUnwrap()
    ).toBeNull();

    // Admin recovery re-executes the chain as a new run whose origin includes the
    // archived run; the repair keeps waiting until that chain completes.
    const replayRunId = `cur${getRandomString(16)}`;
    const replay = buildFieldBackfillTaskInput({
      baseId: BaseId.create(baseId)._unsafeUnwrap(),
      tableId: TableId.create(source.id)._unsafeUnwrap(),
      fieldIds: [FieldId.create(sourceFormulaId)._unsafeUnwrap()],
      hasher: new NoopHasher(),
      runId: replayRunId,
      originRunIds: [replayRunId, chain.sourceRunIds[0]!],
      estimatedRowCount: 2,
    });
    await outbox.enqueueFieldBackfill(replay);
    await testContainer.db
      .deleteFrom('computed_update_dead_letter')
      .where('id', '=', chain.sourceTaskIds[0]!)
      .execute();
    expect(
      (
        await outbox.claimById(
          { taskId: chain.repairTaskIds[0]!, workerId: 'dead-letter-probe' },
          undefined
        )
      )._unsafeUnwrap()
    ).toBeNull();

    await testContainer.processOutbox();

    expect(
      await readColumn(
        source.id,
        sourceFieldDbName,
        sourceRecords.map((r) => r.id)
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(await readColumn(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);
    const repairLeft = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM computed_update_outbox
      WHERE id = ${chain.repairTaskIds[0]!}
    `.execute(testContainer.db);
    expect(repairLeft.rows[0]?.count ?? 0).toBe(0);
  }, 120_000);

  it('gates a repair queued after the source dead-lettered and converges after the replay', async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Late repair source ${getRandomString(6)}`,
        fields: [
          { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: sourceFormulaId,
            name: 'Code',
            options: { expression: `UPPER({${sourceNameId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    const sourceRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: source.id,
        records: [
          { fields: { [sourceNameId]: 'first' } },
          { fields: { [sourceNameId]: 'second' } },
        ],
      })
    ).data.records;

    const readerNameId = createFieldId();
    const readerLinkId = createFieldId();
    const readerLookupId = createFieldId();
    const reader = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Late repair reader ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: readerNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'link',
        id: readerLinkId,
        name: 'Source',
        options: {
          relationship: 'manyOne',
          foreignTableId: source.id,
          lookupFieldId: sourceNameId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'lookup',
        id: readerLookupId,
        name: 'Code',
        options: {
          linkFieldId: readerLinkId,
          foreignTableId: source.id,
          lookupFieldId: sourceFormulaId,
        },
      },
    });
    const readerRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: reader.id,
        records: sourceRecords.map((record) => ({
          fields: { [readerNameId]: 'row', [readerLinkId]: { id: record.id } },
        })),
      })
    ).data.records;

    await testContainer.processOutbox();
    await installLargeTableEstimate(source.id, 20_000);
    const sourceFieldDbName = await getDbFieldName(source.id, sourceFormulaId);
    const readerFieldDbName = await getDbFieldName(reader.id, readerLookupId);
    const readerRecordIds = readerRecords.map((record) => record.id);

    const readRepairIds = async (tableId: string): Promise<string[]> => {
      const rows = await testContainer.db
        .selectFrom('computed_update_outbox')
        .select('id')
        .where('base_id', '=', baseId)
        .where('seed_table_id', '=', tableId)
        .where('plan_hash', 'like', '%dependent-repair:%')
        .execute();
      return rows.map((row) => String(row.id));
    };

    const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const undoTable = async (tableId: string) => {
      const result = await commandBus.execute(
        { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
        UndoCommand.create({ tableId, windowId: WINDOW_ID })._unsafeUnwrap()
      );
      if (result.isErr()) throw new Error(`Undo failed: ${result.error.message}`);
    };

    deleteFieldOkResponseSchema.parse(
      await request(
        'deleteField',
        { baseId, tableId: source.id, fieldId: sourceFormulaId },
        'DELETE'
      )
    );
    await undoTable(source.id);
    const chain = await readChainRows(source.id, reader.id);
    expect(chain.sourceRunIds.length).toBeGreaterThan(0);

    const outbox = testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const sourceClaim = await outbox.claimById(
      { taskId: chain.sourceTaskIds[0]!, workerId: 'late-repair-probe' },
      undefined
    );
    const sourceItem = sourceClaim._unsafeUnwrap();
    if (!sourceItem) throw new Error('source backfill was not claimable');
    await outbox.markFailed(sourceItem, 'forced terminal failure', {}, { directDeadLetter: true });

    // Queue a second repair only now, when the source row exists solely in the
    // archive. The enqueue-side lookup must still discover it.
    const repairsBefore = await readRepairIds(reader.id);
    deleteFieldOkResponseSchema.parse(
      await request(
        'deleteField',
        { baseId, tableId: reader.id, fieldId: readerLookupId },
        'DELETE'
      )
    );
    await undoTable(reader.id);
    const lateRepairId = (await readRepairIds(reader.id)).find((id) => !repairsBefore.includes(id));
    if (!lateRepairId) throw new Error('late repair was not queued');
    const lateRepair = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select('dirty_stats')
      .where('id', '=', lateRepairId)
      .executeTakeFirstOrThrow();
    const lateGateRunIds = ((lateRepair.dirty_stats ?? {}) as { dependentGateRunIds?: unknown })
      .dependentGateRunIds;
    expect(Array.isArray(lateGateRunIds)).toBe(true);
    expect((lateGateRunIds as string[]).length).toBeGreaterThan(0);
    expect(lateGateRunIds as string[]).toContain(chain.sourceRunIds[0]);
    expect(
      (
        await outbox.claimById({ taskId: lateRepairId, workerId: 'late-repair-probe' }, undefined)
      )._unsafeUnwrap()
    ).toBeNull();

    // Recovery replays the source under a new run id with the archived run in
    // origin_run_ids; the late repair waits for that replay too.
    const replayRunId = `cur${getRandomString(16)}`;
    const replay = buildFieldBackfillTaskInput({
      baseId: BaseId.create(baseId)._unsafeUnwrap(),
      tableId: TableId.create(source.id)._unsafeUnwrap(),
      fieldIds: [FieldId.create(sourceFormulaId)._unsafeUnwrap()],
      hasher: new NoopHasher(),
      runId: replayRunId,
      originRunIds: [replayRunId, chain.sourceRunIds[0]!],
      estimatedRowCount: 2,
    });
    await outbox.enqueueFieldBackfill(replay);
    await testContainer.db
      .deleteFrom('computed_update_dead_letter')
      .where('id', '=', chain.sourceTaskIds[0]!)
      .execute();
    expect(
      (
        await outbox.claimById({ taskId: lateRepairId, workerId: 'late-repair-probe' }, undefined)
      )._unsafeUnwrap()
    ).toBeNull();

    await testContainer.processOutbox();

    expect(
      await readColumn(
        source.id,
        sourceFieldDbName,
        sourceRecords.map((r) => r.id)
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(await readColumn(reader.id, readerFieldDbName, readerRecordIds)).toEqual([
      ['FIRST'],
      ['SECOND'],
    ]);
    const left = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select('id')
      .where('id', '=', lateRepairId)
      .executeTakeFirst();
    expect(left).toBeUndefined();
    const dead = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM computed_update_dead_letter
    `.execute(testContainer.db);
    expect(dead.rows[0]?.count ?? 0).toBe(0);
  }, 120_000);

  const getDbFieldName = async (tableId: string, fieldId: string): Promise<string> => {
    const row = await testContainer.metaDb
      .selectFrom('field')
      .select('db_field_name')
      .where('id', '=', fieldId)
      .where('table_id', '=', tableId)
      .executeTakeFirst();
    if (!row?.db_field_name) throw new Error(`Missing db field name for field ${fieldId}`);
    return row.db_field_name;
  };

  const readColumn = async (
    tableId: string,
    dbFieldName: string,
    recordIds: ReadonlyArray<string>
  ): Promise<unknown[]> => {
    const result = await sql<{ id: string; value: unknown }>`
      SELECT "__id" AS id, ${sql.ref(dbFieldName)} AS value
      FROM ${sql.table(`${baseId}.${tableId}`)}
      WHERE "__id" IN (${sql.join(
        recordIds.map((recordId) => sql.val(recordId)),
        sql`, `
      )})
    `.execute(testContainer.db);
    const byId = new Map(result.rows.map((row) => [String(row.id), row.value]));
    return recordIds.map((recordId) => byId.get(recordId));
  };

  const readChainRows = async (sourceTableId: string, dependentTableId: string) => {
    const sourceRows = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select(['id', 'run_id'])
      .where('base_id', '=', baseId)
      .where('seed_table_id', '=', sourceTableId)
      .where('change_type', '=', 'field-backfill')
      .where('status', 'in', ['pending', 'processing'])
      .execute();
    const repairRows = await testContainer.db
      .selectFrom('computed_update_outbox')
      .select(['id', 'dirty_stats'])
      .where('base_id', '=', baseId)
      .where('seed_table_id', '=', dependentTableId)
      .where('change_type', '=', 'field-backfill')
      .where('plan_hash', 'like', '%dependent-repair:%')
      .where('status', 'in', ['pending', 'processing'])
      .execute();
    return {
      sourceRunIds: [...new Set(sourceRows.map((row) => String(row.run_id)))],
      sourceTaskIds: sourceRows.map((row) => String(row.id)),
      repairTaskIds: repairRows.map((row) => String(row.id)),
      repairGateRunIds: repairRows.map((row) => {
        const stats = (row.dirty_stats ?? {}) as Record<string, unknown>;
        return Array.isArray(stats.dependentGateRunIds)
          ? stats.dependentGateRunIds.map(String)
          : [];
      }),
    };
  };

  it('recomputes multi-hop dependents after the deferred source chain', async () => {
    const sourceNameId = createFieldId();
    const sourceFormulaId = createFieldId();
    const source = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Hop source ${getRandomString(6)}`,
        fields: [
          { type: 'singleLineText', id: sourceNameId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: sourceFormulaId,
            name: 'Code',
            options: { expression: `UPPER({${sourceNameId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    const sourceRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: source.id,
        records: [
          { fields: { [sourceNameId]: 'first' } },
          { fields: { [sourceNameId]: 'second' } },
        ],
      })
    ).data.records;

    const hopNameId = createFieldId();
    const hopLinkId = createFieldId();
    const hopLookupId = createFieldId();
    const hopFormulaId = createFieldId();
    const hop = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Hop middle ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: hopNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: hop.id,
      field: {
        type: 'link',
        id: hopLinkId,
        name: 'Source',
        options: {
          relationship: 'manyOne',
          foreignTableId: source.id,
          lookupFieldId: sourceNameId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: hop.id,
      field: {
        type: 'lookup',
        id: hopLookupId,
        name: 'LookF',
        options: {
          linkFieldId: hopLinkId,
          foreignTableId: source.id,
          lookupFieldId: sourceFormulaId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: hop.id,
      field: {
        type: 'formula',
        id: hopFormulaId,
        name: 'BForm',
        options: { expression: `CONCATENATE({${hopLookupId}}, "-B")` },
      },
    });
    const hopRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: hop.id,
        records: sourceRecords.map((record) => ({
          fields: { [hopNameId]: 'row', [hopLinkId]: { id: record.id } },
        })),
      })
    ).data.records;

    const tailNameId = createFieldId();
    const tailLinkId = createFieldId();
    const tailLookupId = createFieldId();
    const tailLookupFormulaId = createFieldId();
    const tail = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Hop tail ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: tailNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: tail.id,
      field: {
        type: 'link',
        id: tailLinkId,
        name: 'Middle',
        options: {
          relationship: 'manyOne',
          foreignTableId: hop.id,
          lookupFieldId: hopNameId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: tail.id,
      field: {
        type: 'lookup',
        id: tailLookupId,
        name: 'CLookLook',
        options: {
          linkFieldId: tailLinkId,
          foreignTableId: hop.id,
          lookupFieldId: hopLookupId,
        },
      },
    });
    await request('createField', {
      baseId,
      tableId: tail.id,
      field: {
        type: 'lookup',
        id: tailLookupFormulaId,
        name: 'CLookForm',
        options: {
          linkFieldId: tailLinkId,
          foreignTableId: hop.id,
          lookupFieldId: hopFormulaId,
        },
      },
    });
    const tailRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: tail.id,
        records: hopRecords.map((record) => ({
          fields: { [tailNameId]: 'row', [tailLinkId]: { id: record.id } },
        })),
      })
    ).data.records;

    await testContainer.processOutbox();
    await installLargeTableEstimate(source.id, 20_000);

    expect(
      flattenValues(
        await readColumn(
          hop.id,
          await getDbFieldName(hop.id, hopLookupId),
          hopRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST', 'SECOND']);

    deleteFieldOkResponseSchema.parse(
      await request(
        'deleteField',
        { baseId, tableId: source.id, fieldId: sourceFormulaId },
        'DELETE'
      )
    );
    expect(
      await readColumn(
        tail.id,
        await getDbFieldName(tail.id, tailLookupId),
        tailRecords.map((record) => record.id)
      )
    ).toEqual([null, null]);
    const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const undoResult = await commandBus.execute(
      { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
      UndoCommand.create({ tableId: source.id, windowId: WINDOW_ID })._unsafeUnwrap()
    );
    if (undoResult.isErr()) throw new Error(`Undo failed: ${undoResult.error.message}`);

    const repairs = (await readRepairRows()).filter((row) =>
      row.planHash.includes('dependent-repair:')
    );
    const lookFRepair = repairs.find((row) => row.fieldIds.includes(hopLookupId));
    const bFormRepair = repairs.find((row) => row.fieldIds.includes(hopFormulaId));
    const tailRepair = repairs.find((row) => row.fieldIds.includes(tailLookupFormulaId));
    expect(
      {
        hasLookFRepair: Boolean(lookFRepair),
        hasBFormRepair: Boolean(bFormRepair),
        hasTailRepair: Boolean(tailRepair),
      },
      JSON.stringify(repairs)
    ).toEqual({ hasLookFRepair: true, hasBFormRepair: true, hasTailRepair: true });
    expect(bFormRepair?.gateRunIds, JSON.stringify(repairs)).toContain(lookFRepair!.runId);
    expect(tailRepair?.gateRunIds, JSON.stringify(repairs)).toContain(bFormRepair!.runId);

    await testContainer.processOutbox();

    expect(
      flattenValues(
        await readColumn(
          source.id,
          await getDbFieldName(source.id, sourceFormulaId),
          sourceRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(
      flattenValues(
        await readColumn(
          hop.id,
          await getDbFieldName(hop.id, hopLookupId),
          hopRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(
      flattenValues(
        await readColumn(
          hop.id,
          await getDbFieldName(hop.id, hopFormulaId),
          hopRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST-B', 'SECOND-B']);
    expect(
      flattenValues(
        await readColumn(
          tail.id,
          await getDbFieldName(tail.id, tailLookupId),
          tailRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST', 'SECOND']);
    expect(
      flattenValues(
        await readColumn(
          tail.id,
          await getDbFieldName(tail.id, tailLookupFormulaId),
          tailRecords.map((r) => r.id)
        )
      )
    ).toEqual(['FIRST-B', 'SECOND-B']);

    const dead = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM computed_update_dead_letter
    `.execute(testContainer.db);
    expect(dead.rows[0]?.count ?? 0).toBe(0);
  }, 120_000);

  it('recomputes a conditional rollup that references the formula only in its filter', async () => {
    const nameId = createFieldId();
    const tagId = createFieldId();
    const source = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Conditional source ${getRandomString(6)}`,
        fields: [
          { type: 'singleLineText', id: nameId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: tagId,
            name: 'Tag',
            options: { expression: `UPPER({${nameId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    const sourceRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: source.id,
        records: [{ fields: { [nameId]: 'omega_tail' } }],
      })
    ).data.records;

    const readerNameId = createFieldId();
    const rollupId = createFieldId();
    const reader = createTableOkResponseSchema.parse(
      await request('create', {
        baseId,
        tableId: createTableId(),
        name: `Conditional reader ${getRandomString(6)}`,
        fields: [{ type: 'singleLineText', id: readerNameId, name: 'Label', isPrimary: true }],
        views: [{ type: 'grid' }],
      })
    ).data.table;
    await request('createField', {
      baseId,
      tableId: reader.id,
      field: {
        type: 'conditionalRollup',
        id: rollupId,
        name: 'RollNameByTag',
        options: { expression: 'array_join({values})' },
        config: {
          foreignTableId: source.id,
          lookupFieldId: nameId,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: tagId, operator: 'is', value: 'OMEGA_TAIL' }],
            },
          },
        },
      },
    });
    const readerRecords = createRecordsOkResponseSchema.parse(
      await request('createRecords', {
        tableId: reader.id,
        records: [{ fields: { [readerNameId]: 'row' } }],
      })
    ).data.records;

    await testContainer.processOutbox();
    await installLargeTableEstimate(source.id, 20_000);

    const rollupDbName = await getDbFieldName(reader.id, rollupId);
    const readerRecordIds = readerRecords.map((record) => record.id);
    expect(await readColumn(reader.id, rollupDbName, readerRecordIds)).toEqual(['omega_tail']);

    deleteFieldOkResponseSchema.parse(
      await request('deleteField', { baseId, tableId: source.id, fieldId: tagId }, 'DELETE')
    );
    const commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const undoResult = await commandBus.execute(
      { operationAttribution: startOperationAttribution(), actorId, windowId: WINDOW_ID },
      UndoCommand.create({ tableId: source.id, windowId: WINDOW_ID })._unsafeUnwrap()
    );
    if (undoResult.isErr()) throw new Error(`Undo failed: ${undoResult.error.message}`);

    const rows = await readRepairRows();
    const repairs = rows.filter((row) => row.planHash.includes('dependent-repair:'));
    const tagSource = rows.find(
      (row) => row.changeType === 'field-backfill' && row.fieldIds.includes(tagId)
    );
    const rollupRepair = repairs.find((row) => row.fieldIds.includes(rollupId));
    expect(
      { hasTagSource: Boolean(tagSource), hasRollupRepair: Boolean(rollupRepair) },
      JSON.stringify(rows)
    ).toEqual({ hasTagSource: true, hasRollupRepair: true });
    expect(rollupRepair?.gateRunIds, JSON.stringify(rows)).toContain(tagSource!.runId);

    await testContainer.processOutbox();

    expect(
      flattenValues(
        await readColumn(
          source.id,
          await getDbFieldName(source.id, tagId),
          sourceRecords.map((r) => r.id)
        )
      )
    ).toEqual(['OMEGA_TAIL']);
    expect(await readColumn(reader.id, rollupDbName, readerRecordIds)).toEqual(['omega_tail']);
  }, 120_000);
});
