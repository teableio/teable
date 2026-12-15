/* eslint-disable @typescript-eslint/naming-convention */
/**
 * Dependency-frontier stage budget (BYODB OOM mitigation).
 *
 * Wide/deep computed plans must not execute as one transaction: with a stage
 * budget configured, the worker runs a level-ordered prefix per outbox task and
 * continues via a deferred-stage task committed atomically with the stage.
 * This spec forces stageMaxSteps=1 so a lookup + formula chain crosses several
 * stages, then asserts the values still converge and no dead letters appear.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  createRecordOkResponseSchema,
  createTableOkResponseSchema,
  listTableRecordsOkResponseSchema,
  updateRecordOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import { getRandomString } from '@teable/v2-core';
import express from 'express';
import { sql } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';

import {
  v2RecordRepositoryPostgresTokens,
  type ComputedUpdateOutboxConfig,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
} from '../../adapter-table-repository-postgres/src';

import { createE2eTestContainer } from './shared/createE2eTestContainer';

type TestHarness = {
  testContainer: IV2NodeTestContainer;
  baseId: string;
  baseUrl: string;
  close(): Promise<void>;
};

const activeHarnesses = new Set<TestHarness>();

const createFieldId = () => `fld${getRandomString(16)}`;

const createHarness = async (
  outboxConfig: Partial<ComputedUpdateOutboxConfig> = { stageMaxSteps: 1 },
  fieldBackfillConfig?: { mode: 'async' }
): Promise<TestHarness> => {
  const testContainer = await createE2eTestContainer({
    dbMode: 'pglite',
    computedUpdate: {
      hybridConfig: {
        dispatchMode: 'external',
        // Full async so every stage runs through the outbox worker.
        syncPolicy: 'none',
      },
      outboxConfig,
      fieldBackfillConfig,
    },
  });

  const executionContext = await createStandaloneExecutionContext(testContainer);
  const app = express();
  app.use(
    createV2ExpressRouter({
      createContainer: () => testContainer.container,
      createExecutionContext: () => executionContext,
    })
  );

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  // Outbox drains run CPU-heavy PGlite work between HTTP requests. Keep the
  // test connection alive until close() rather than racing an idle timeout
  // against fetch reusing it after a long drain on a slower runner.
  server.keepAliveTimeout = 0;

  const address = server.address() as AddressInfo;
  const harness: TestHarness = {
    testContainer,
    baseId: testContainer.baseId.toString(),
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      await testContainer.dispose();
      activeHarnesses.delete(harness);
    },
  };

  activeHarnesses.add(harness);
  return harness;
};

afterEach(async () => {
  while (activeHarnesses.size > 0) {
    const harnesses = [...activeHarnesses];
    const harness = harnesses[harnesses.length - 1];
    if (!harness) break;
    await harness.close();
  }
});

const createTable = async (harness: TestHarness, payload: Record<string, unknown>) => {
  const response = await fetch(`${harness.baseUrl}/tables/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const rawBody = await response.json();
  expect(response.status, JSON.stringify(rawBody)).toBe(201);
  const parsed = createTableOkResponseSchema.safeParse(rawBody);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Failed to create table: ${JSON.stringify(rawBody)}`);
  }
  return parsed.data.data.table;
};

const createRecord = async (
  harness: TestHarness,
  tableId: string,
  fields: Record<string, unknown>
) => {
  const response = await fetch(`${harness.baseUrl}/tables/createRecord`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, fields }),
  });
  const rawBody = await response.json();
  expect(response.status, JSON.stringify(rawBody)).toBe(201);
  const parsed = createRecordOkResponseSchema.safeParse(rawBody);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Failed to create record: ${JSON.stringify(rawBody)}`);
  }
  return parsed.data.data.record;
};

const createField = async (
  harness: TestHarness,
  tableId: string,
  field: { id: string } & Record<string, unknown>
) => {
  const response = await fetch(`${harness.baseUrl}/tables/createField`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseId: harness.baseId, tableId, field }),
  });
  const rawBody: unknown = await response.json();
  expect(response.ok, JSON.stringify(rawBody)).toBe(true);
  return field.id;
};

const updateRecord = async (
  harness: TestHarness,
  tableId: string,
  recordId: string,
  fields: Record<string, unknown>
) => {
  const response = await fetch(`${harness.baseUrl}/tables/updateRecord`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, recordId, fields }),
  });
  const rawBody = await response.json();
  expect(response.status, JSON.stringify(rawBody)).toBe(200);
  const parsed = updateRecordOkResponseSchema.safeParse(rawBody);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Failed to update record: ${JSON.stringify(rawBody)}`);
  }
  return parsed.data.data.record;
};

const listRecords = async (
  harness: TestHarness,
  tableId: string
): Promise<Array<{ id: string; fields: Record<string, unknown> }>> => {
  const params = new URLSearchParams({ tableId });
  const response = await fetch(`${harness.baseUrl}/tables/listRecords?${params.toString()}`, {
    method: 'GET',
    headers: { 'content-type': 'application/json' },
  });
  const rawBody = await response.json();
  expect(response.status, JSON.stringify(rawBody)).toBe(200);
  const parsed = listTableRecordsOkResponseSchema.safeParse(rawBody);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Failed to list records: ${JSON.stringify(rawBody)}`);
  }
  return parsed.data.data.records;
};

const parseArrayCell = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const cellText = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((entry) => cellText(entry)).join(',');
  }
  if (typeof value === 'object' && value && 'title' in value) {
    return String((value as { title?: unknown }).title ?? '');
  }
  return String(value);
};

type CostHistoryRow = {
  taskId: string;
  runId: string;
  predecessorTaskId: string | null;
  steps: Array<{
    tableId: string;
    level: number;
    fieldIds: string[];
    costFieldIds?: string[];
    cost?: Array<{
      fieldId: string;
      sourceFieldIds?: string[];
      computed: number;
      changed: number | null;
      requeued: number | null;
      elapsedMs: number;
      fullScan: boolean;
    }>;
  }>;
};

const readCostHistory = async (harness: TestHarness, seedTableId: string) =>
  (
    await sql<CostHistoryRow>`
      SELECT task_id AS "taskId", run_id AS "runId", predecessor_task_id AS "predecessorTaskId", steps
      FROM computed_update_run_history
      WHERE seed_table_id = ${seedTableId}
    `.execute(harness.testContainer.db)
  ).rows;

/** Drain the outbox to empty, returning the total number of processed tasks. */
const drainOutbox = async (harness: TestHarness, rounds = 120): Promise<number> => {
  let totalProcessed = 0;
  for (let i = 0; i < rounds; i += 1) {
    const processed = await harness.testContainer.processOutboxOnce();
    totalProcessed += processed;
    if (processed > 0) continue;

    const counts = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt
      FROM computed_update_outbox
      WHERE status IN ('pending', 'processing')
    `.execute(harness.testContainer.db);
    if (Number(counts.rows[0]?.cnt ?? 0) === 0) {
      return totalProcessed;
    }
    // Requeued tasks schedule next_run_at slightly in the future.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Outbox did not quiesce under stage budget');
};

describe('[C14][S19] computed stage budget continuation (e2e)', () => {
  it('batches async filtered rollup backfills across continuation tasks T7075', async () => {
    const harness = await createHarness({ fieldBackfillBatchSize: 2 }, { mode: 'async' });

    const sourceNameFieldId = createFieldId();
    const sourceAmountFieldId = createFieldId();
    const sourceKindFieldId = createFieldId();
    const hostNameFieldId = createFieldId();
    const hostLinkFieldId = createFieldId();
    const hostRollupFieldId = createFieldId();

    const sourceTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'AsyncRollupSources',
      fields: [
        {
          type: 'singleLineText',
          id: sourceNameFieldId,
          name: 'Name',
          isPrimary: true,
        },
        { type: 'number', id: sourceAmountFieldId, name: 'Amount' },
        { type: 'singleLineText', id: sourceKindFieldId, name: 'Kind' },
      ],
      views: [{ type: 'grid' }],
    });
    const hostTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'AsyncRollupHosts',
      fields: [
        { type: 'singleLineText', id: hostNameFieldId, name: 'Name', isPrimary: true },
        {
          type: 'link',
          id: hostLinkFieldId,
          name: 'Lines',
          options: {
            relationship: 'oneMany',
            foreignTableId: sourceTable.id,
            lookupFieldId: sourceNameFieldId,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const expectedByHostId = new Map<string, number>();
    for (let index = 0; index < 5; index += 1) {
      const isDebit = index % 2 === 0;
      const amount = (index + 1) * 10;
      const source = await createRecord(harness, sourceTable.id, {
        [sourceNameFieldId]: `Line ${index + 1}`,
        [sourceAmountFieldId]: amount,
        [sourceKindFieldId]: isDebit ? 'debit' : 'credit',
      });
      const host = await createRecord(harness, hostTable.id, {
        [hostNameFieldId]: `Host ${index + 1}`,
        [hostLinkFieldId]: [{ id: source.id }],
      });
      expectedByHostId.set(host.id, isDebit ? amount : 0);
    }
    await drainOutbox(harness);

    await createField(harness, hostTable.id, {
      id: hostRollupFieldId,
      type: 'rollup',
      name: 'Debit total',
      options: { expression: 'sum({values})' },
      config: {
        linkFieldId: hostLinkFieldId,
        foreignTableId: sourceTable.id,
        lookupFieldId: sourceAmountFieldId,
        filter: {
          conjunction: 'and',
          filterSet: [{ fieldId: sourceKindFieldId, operator: 'is', value: 'debit' }],
        },
      },
    });

    const processed = await drainOutbox(harness);
    expect(processed).toBe(3);

    const history = await readCostHistory(harness, hostTable.id);
    const costs = history.flatMap(({ steps }) =>
      steps.flatMap(
        (step) => step.cost?.filter((field) => field.fieldId === hostRollupFieldId) ?? []
      )
    );
    expect(costs.map((field) => field.computed).sort()).toEqual([1, 2, 2]);
    for (const field of costs) {
      expect(field).toMatchObject({ changed: null, requeued: 0, fullScan: true });
      expect(field.elapsedMs).toBeGreaterThan(0);
    }

    const records = await listRecords(harness, hostTable.id);
    for (const [hostId, expected] of expectedByHostId) {
      const row = records.find((record) => record.id === hostId);
      expect(row).toBeDefined();
      expect(row?.fields[hostRollupFieldId]).toBe(expected);
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('batches async lookup field backfills across continuation tasks', async () => {
    const harness = await createHarness({ fieldBackfillBatchSize: 2 }, { mode: 'async' });

    const parentNameFieldId = createFieldId();
    const childLinkFieldId = createFieldId();
    const childLookupFieldId = createFieldId();

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'BackfillParents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'BackfillChildren',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'link',
          id: childLinkFieldId,
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'Parent A',
    });
    const childIds: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const child = await createRecord(harness, childTable.id, {
        Title: `Child ${index + 1}`,
        [childLinkFieldId]: { id: parent.id },
      });
      childIds.push(child.id);
    }
    await drainOutbox(harness);

    await createField(harness, childTable.id, {
      id: childLookupFieldId,
      type: 'lookup',
      name: 'ParentName',
      options: {
        linkFieldId: childLinkFieldId,
        foreignTableId: parentTable.id,
        lookupFieldId: parentNameFieldId,
      },
    });

    const processed = await drainOutbox(harness);
    expect(processed).toBe(3);

    const records = await listRecords(harness, childTable.id);
    for (const childId of childIds) {
      const row = records.find((record) => record.id === childId);
      expect(row).toBeDefined();
      expect(
        cellText(
          parseArrayCell(row?.fields[childLookupFieldId])[0] ?? row?.fields[childLookupFieldId]
        )
      ).toBe('Parent A');
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it.each([0, 512])(
    'converges a lookup + formula chain split across multiple bounded stages (adaptive threshold: %s)',
    async (stageSmallRunComplexityThreshold) => {
      // Cross-table work must retain the configured cap at the default small-run threshold;
      // both paths must durably converge through the public HTTP write/read APIs.
      const harness = await createHarness({
        stageMaxSteps: 1,
        stageSmallRunComplexityThreshold,
      });

      const parentNameFieldId = createFieldId();
      const childLinkFieldId = createFieldId();
      const childLookupFieldId = createFieldId();
      const childL1FieldId = createFieldId();
      const childL2FieldId = createFieldId();

      const parentTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Parents',
        fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
        views: [{ type: 'grid' }],
      });

      const childTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Children',
        fields: [
          { type: 'singleLineText', name: 'Title', isPrimary: true },
          {
            type: 'link',
            id: childLinkFieldId,
            name: 'Parent',
            options: {
              relationship: 'manyOne',
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
          {
            type: 'lookup',
            id: childLookupFieldId,
            name: 'ParentName',
            options: {
              linkFieldId: childLinkFieldId,
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
          {
            type: 'formula',
            id: childL1FieldId,
            name: 'L1',
            options: { expression: `CONCATENATE({${childLookupFieldId}}, "-L1")` },
          },
          {
            type: 'formula',
            id: childL2FieldId,
            name: 'L2',
            options: { expression: `CONCATENATE({${childL1FieldId}}, "-L2")` },
          },
        ],
        views: [{ type: 'grid' }],
      });

      const parent = await createRecord(harness, parentTable.id, {
        [parentNameFieldId]: 'Alpha',
      });
      const childA = await createRecord(harness, childTable.id, {
        Title: 'A',
        [childLinkFieldId]: { id: parent.id },
      });
      const childB = await createRecord(harness, childTable.id, {
        Title: 'B',
        [childLinkFieldId]: { id: parent.id },
      });

      await drainOutbox(harness);

      const assertChildren = async (expected: string) => {
        const records = await listRecords(harness, childTable.id);
        for (const childId of [childA.id, childB.id]) {
          const row = records.find((record) => record.id === childId);
          expect(row).toBeDefined();
          const lookup = cellText(
            parseArrayCell(row?.fields[childLookupFieldId])[0] ?? row?.fields[childLookupFieldId]
          );
          expect(lookup).toBe(expected);
          expect(cellText(row?.fields[childL1FieldId])).toBe(`${expected}-L1`);
          expect(cellText(row?.fields[childL2FieldId])).toBe(`${expected}-L1-L2`);
        }
      };

      await assertChildren('Alpha');

      await updateRecord(harness, parentTable.id, parent.id, {
        [parentNameFieldId]: 'Alpha-updated',
      });

      // stageMaxSteps=1 forces the seed task plus at least one deferred continuation.
      const processed = await drainOutbox(harness);
      expect(processed).toBeGreaterThanOrEqual(2);

      await assertChildren('Alpha-updated');

      const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
      expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
    },
    120_000
  );

  it('fills existing order formulas after staged source INSERT T7152', async () => {
    const harness = await createHarness({
      stageMaxSteps: 2,
      stageSmallRunComplexityThreshold: 0,
    });

    const detailNameFieldId = createFieldId();
    const detailProductNameFieldId = createFieldId();
    const detailOrderKeyFieldId = createFieldId();
    const orderKeyFieldId = createFieldId();
    const productNameFieldId = createFieldId();
    const productNameDisplayFieldId = createFieldId();
    const orderSummaryFieldId = createFieldId();

    const details = await createTable(harness, {
      baseId: harness.baseId,
      name: 'T7152 Order Details',
      fields: [
        {
          type: 'singleLineText',
          id: detailNameFieldId,
          name: 'product_label',
          isPrimary: true,
        },
        { type: 'singleLineText', id: detailOrderKeyFieldId, name: 'order_key' },
        {
          type: 'formula',
          id: detailProductNameFieldId,
          name: 'product_name',
          options: { expression: `CONCATENATE({${detailNameFieldId}})` },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const orders = await createTable(harness, {
      baseId: harness.baseId,
      name: 'T7152 Orders',
      fields: [
        { type: 'singleLineText', id: orderKeyFieldId, name: 'order_key', isPrimary: true },
        {
          type: 'conditionalLookup',
          id: productNameFieldId,
          name: 'product_name',
          options: {
            foreignTableId: details.id,
            lookupFieldId: detailProductNameFieldId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: detailOrderKeyFieldId,
                    operator: 'is',
                    value: orderKeyFieldId,
                    isSymbol: true,
                  },
                ],
              },
            },
          },
        },
        {
          type: 'formula',
          id: productNameDisplayFieldId,
          name: 'product_name_display',
          options: {
            expression: `IF(COUNTA({${productNameFieldId}}) > 0, ARRAYJOIN({${productNameFieldId}}, ", "), BLANK())`,
          },
        },
        {
          type: 'formula',
          id: orderSummaryFieldId,
          name: 'order_summary',
          options: {
            expression: `CONCATENATE({${productNameDisplayFieldId}}, "-summary")`,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    // A second dependent table keeps each clamped dependency level above the
    // one-step floor, which migrates seeds to the ledger and masks the bug.
    const peerKeyFieldId = createFieldId();
    const peerLookupFieldId = createFieldId();
    const peerDisplayFieldId = createFieldId();
    const peer = await createTable(harness, {
      baseId: harness.baseId,
      name: 'T7152 Order Mirror',
      fields: [
        { type: 'singleLineText', id: peerKeyFieldId, name: 'order_key', isPrimary: true },
        {
          type: 'conditionalLookup',
          id: peerLookupFieldId,
          name: 'product_name',
          options: {
            foreignTableId: details.id,
            lookupFieldId: detailProductNameFieldId,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [
                  {
                    fieldId: detailOrderKeyFieldId,
                    operator: 'is',
                    value: peerKeyFieldId,
                    isSymbol: true,
                  },
                ],
              },
            },
          },
        },
        {
          type: 'formula',
          id: peerDisplayFieldId,
          name: 'product_name_display',
          options: { expression: `ARRAYJOIN({${peerLookupFieldId}}, ", ")` },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const peerRecord = await createRecord(harness, peer.id, { [peerKeyFieldId]: '1001' });

    await createRecord(harness, details.id, {
      [detailNameFieldId]: 'Unrelated Product',
      [detailOrderKeyFieldId]: 'OTHER',
    });
    await drainOutbox(harness);
    const target = await createRecord(harness, orders.id, { [orderKeyFieldId]: '1001' });
    const unrelated = await createRecord(harness, orders.id, { [orderKeyFieldId]: 'OTHER' });
    await drainOutbox(harness);

    const before = await listRecords(harness, orders.id);
    const targetBefore = before.find((record) => record.id === target.id);
    const unrelatedBefore = before.find((record) => record.id === unrelated.id);
    expect(targetBefore).toBeDefined();
    expect(targetBefore?.fields[productNameFieldId] ?? null).toBeNull();
    expect(targetBefore?.fields[productNameDisplayFieldId] ?? null).toBeNull();
    expect(unrelatedBefore?.fields).toEqual({
      [orderKeyFieldId]: 'OTHER',
      [productNameFieldId]: ['Unrelated Product'],
      [productNameDisplayFieldId]: 'Unrelated Product',
      [orderSummaryFieldId]: 'Unrelated Product-summary',
    });

    // Both target lookups and then both displays run as multi-step levels.
    await createRecord(harness, details.id, {
      [detailNameFieldId]: 'Widget Alpha',
      [detailOrderKeyFieldId]: '1001',
    });
    await drainOutbox(harness);

    const after = await listRecords(harness, orders.id);
    const targetAfter = after.find((record) => record.id === target.id);
    expect(targetAfter?.fields[productNameFieldId]).toEqual(['Widget Alpha']);
    expect(targetAfter?.fields[productNameDisplayFieldId]).toBe('Widget Alpha');
    const peerAfter = (await listRecords(harness, peer.id)).find(
      (record) => record.id === peerRecord.id
    );
    expect(peerAfter?.fields[peerDisplayFieldId]).toBe('Widget Alpha');
    expect(targetAfter?.fields[orderSummaryFieldId]).toBe('Widget Alpha-summary');
    expect(after.find((record) => record.id === unrelated.id)?.fields).toEqual(
      unrelatedBefore?.fields
    );

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('hard-splits a wide same-level field fan across stages', async () => {
    // One table, five same-level formulas on the same source field: the planner
    // merges them into a single step, so only the field budget can split it.
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 2,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 0,
      // This case exercises STATIC field splitting; small-run adaptivity would
      // scale the 2-field budget past the whole five-field fan.
      stageSmallRunComplexityThreshold: 0,
    });

    const sourceFieldId = createFieldId();
    const formulaFieldIds = Array.from({ length: 5 }, () => createFieldId());

    const table = await createTable(harness, {
      baseId: harness.baseId,
      name: 'WideFan',
      fields: [
        { type: 'singleLineText', id: sourceFieldId, name: 'Source', isPrimary: true },
        ...formulaFieldIds.map((fieldId, index) => ({
          type: 'formula',
          id: fieldId,
          name: `F${index}`,
          options: {
            expression:
              index === 0
                ? `LEN({${sourceFieldId}})`
                : `CONCATENATE({${sourceFieldId}}, "-F${index}")`,
          },
        })),
      ],
      views: [{ type: 'grid' }],
    });

    const record = await createRecord(harness, table.id, { [sourceFieldId]: 'Seed' });
    await drainOutbox(harness);
    const earlierTasks = new Set(
      (await readCostHistory(harness, table.id)).map((row) => row.taskId)
    );

    await updateRecord(harness, table.id, record.id, { [sourceFieldId]: 'Next' });

    // 5 fields at 2 per stage: at least the seed task plus two continuations.
    const processed = await drainOutbox(harness);
    expect(processed).toBeGreaterThanOrEqual(3);

    const rows = await listRecords(harness, table.id);
    const row = rows.find((entry) => entry.id === record.id);
    expect(row).toBeDefined();
    for (const [index, fieldId] of formulaFieldIds.entries()) {
      expect(cellText(row?.fields[fieldId])).toBe(index === 0 ? '4' : `Next-F${index}`);
    }

    const history = (await readCostHistory(harness, table.id)).filter(
      ({ taskId }) => !earlierTasks.has(taskId)
    );
    // Field IDs are random, so the last stage may contain only the unchanged LEN.
    // Check re-entry against actual committed successors, independent of field order.
    const continued = new Set(history.map(({ predecessorTaskId }) => predecessorTaskId));
    const fields = history.flatMap(({ taskId, steps }) =>
      steps.flatMap((step) => {
        expect(step.tableId).toBe(table.id);
        for (const field of step.cost ?? []) {
          expect(step.fieldIds).toContain(field.fieldId);
          expect(field.sourceFieldIds).toEqual([sourceFieldId]);
          if (!continued.has(taskId)) expect(field.requeued).toBe(0);
          else if (field.changed === 1) expect(field.requeued).toBe(1);
        }
        expect(step.cost?.map((field) => field.fieldId)).toEqual(
          step.costFieldIds ?? step.fieldIds
        );
        return step.cost ?? [];
      })
    );
    for (const [index, fieldId] of formulaFieldIds.entries()) {
      expect(fields.filter((field) => field.fieldId === fieldId)).toEqual([
        expect.objectContaining({ computed: 1, changed: index === 0 ? 0 : 1, fullScan: false }),
      ]);
    }
    expect(fields.some((field) => field.requeued === 1)).toBe(true);
    expect(fields.some((field) => field.requeued === 0)).toBe(true);

    // A stale seed has no physical record and unchanged values produce no UPDATE
    // RETURNING rows. The history still counts the one real evaluation per field.
    const outbox = harness.testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const replayRunId = `bfr${getRandomString(16)}`;
    (
      await outbox.enqueueSeedTask({
        taskType: 'seed',
        baseId: harness.baseId,
        seedTableId: table.id,
        seedRecordIds: [record.id, `rec${getRandomString(16)}`],
        extraSeedRecords: [],
        beforeImageRecords: [],
        changedFieldIds: [sourceFieldId],
        changeType: 'update',
        runId: replayRunId,
        planHash: `bfp${getRandomString(16)}`,
      })
    )._unsafeUnwrap();
    await drainOutbox(harness);
    const unchanged = (await readCostHistory(harness, table.id))
      .filter(({ runId }) => runId === replayRunId)
      .flatMap(({ steps }) => steps.flatMap(({ cost }) => cost ?? []));
    expect(unchanged.map((field) => field.fieldId).sort()).toEqual([...formulaFieldIds].sort());
    for (const field of unchanged) {
      expect(field).toMatchObject({ computed: 1, changed: 0, fullScan: false });
      expect(field.elapsedMs).toBeGreaterThan(0);
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('reaches targets only later edge chunks touch, across partial batches (AJ shape)', async () => {
    // Two parents share one queued update, so a partial batch retires the first
    // source while the second remains. A single parent can survive in the final
    // dirty temp table even if consumed-source preservation is broken.
    // Three link/lookup pairs exceed the two-edge budget; some children are
    // reachable only through a deferred edge and need the earlier source again.
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 2,
      stageMaxDirtyRecords: 2,
      // Otherwise small-run scaling turns two edges into eight: no deferred edge.
      stageSmallRunComplexityThreshold: 0,
    });

    const parentNameFieldId = createFieldId();
    const linkFieldIds = [createFieldId(), createFieldId(), createFieldId()];
    const lookupFieldIds = [createFieldId(), createFieldId(), createFieldId()];

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'FanParents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'FanChildren',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        ...linkFieldIds.flatMap((linkFieldId, index) => [
          {
            type: 'link',
            id: linkFieldId,
            name: `Link${index}`,
            options: {
              relationship: 'manyOne',
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
          {
            type: 'lookup',
            id: lookupFieldIds[index],
            name: `Lookup${index}`,
            options: {
              linkFieldId,
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
        ]),
      ],
      views: [{ type: 'grid' }],
    });

    const parents = [];
    const allLinkChildren = [];
    const lastLinkChildren = [];
    for (const name of ['Fan', 'Other']) {
      const parent = await createRecord(harness, parentTable.id, {
        [parentNameFieldId]: name,
      });
      parents.push({ id: parent.id, expected: `${name}-updated` });
      // Per parent: children reached by every edge, and only by the last edge.
      for (let i = 0; i < 3; i += 1) {
        allLinkChildren.push({
          ...(await createRecord(harness, childTable.id, {
            Title: `${name}-All${i}`,
            [linkFieldIds[0]]: { id: parent.id },
            [linkFieldIds[1]]: { id: parent.id },
            [linkFieldIds[2]]: { id: parent.id },
          })),
          expected: `${name}-updated`,
        });
        lastLinkChildren.push({
          ...(await createRecord(harness, childTable.id, {
            Title: `${name}-Last${i}`,
            [linkFieldIds[2]]: { id: parent.id },
          })),
          expected: `${name}-updated`,
        });
      }
    }
    await drainOutbox(harness);

    const updateResponse = await fetch(`${harness.baseUrl}/tables/updateRecords`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tableId: parentTable.id,
        records: parents.map((parent) => ({
          id: parent.id,
          fields: { [parentNameFieldId]: parent.expected },
        })),
      }),
    });
    const updateBody = await updateResponse.json();
    expect(updateResponse.status, JSON.stringify(updateBody)).toBe(200);
    expect(updateBody.data.updatedCount).toBe(2);
    await drainOutbox(harness);

    const records = await listRecords(harness, childTable.id);
    for (const child of allLinkChildren) {
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      for (const lookupFieldId of lookupFieldIds) {
        const lookup = cellText(
          parseArrayCell(row?.fields[lookupFieldId])[0] ?? row?.fields[lookupFieldId]
        );
        expect(lookup, 'COMPUTED_DEFERRED_EDGE_VALUE').toBe(child.expected);
      }
    }
    // The rows only the deferred chunk's edge reaches must not be stale.
    for (const child of lastLinkChildren) {
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[lookupFieldIds[2]])[0] ?? row?.fields[lookupFieldIds[2]]
      );
      expect(lookup, 'COMPUTED_DEFERRED_EDGE_VALUE').toBe(child.expected);
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
    // The stage ledger fully drains once the chain completes.
    const ledger = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_stage_ledger
    `.execute(harness.testContainer.db);
    expect(Number(ledger.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('clears lookups after a parent delete under active stage budgets', async () => {
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 2,
      stageMaxDirtyRecords: 2,
    });

    const parentNameFieldId = createFieldId();
    const linkFieldIds = [createFieldId(), createFieldId(), createFieldId()];
    const lookupFieldIds = [createFieldId(), createFieldId(), createFieldId()];

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'DelParents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'DelChildren',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        ...linkFieldIds.flatMap((linkFieldId, index) => [
          {
            type: 'link',
            id: linkFieldId,
            name: `Link${index}`,
            options: {
              relationship: 'manyOne',
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
          {
            type: 'lookup',
            id: lookupFieldIds[index],
            name: `Lookup${index}`,
            options: {
              linkFieldId,
              foreignTableId: parentTable.id,
              lookupFieldId: parentNameFieldId,
            },
          },
        ]),
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, { [parentNameFieldId]: 'Fan' });
    const children = [];
    for (let i = 0; i < 3; i += 1) {
      children.push(
        await createRecord(harness, childTable.id, {
          Title: `C${i}`,
          [linkFieldIds[0]]: { id: parent.id },
          [linkFieldIds[1]]: { id: parent.id },
          [linkFieldIds[2]]: { id: parent.id },
        })
      );
    }
    await drainOutbox(harness);

    const deleteResponse = await fetch(`${harness.baseUrl}/tables/deleteRecords`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tableId: parentTable.id, recordIds: [parent.id] }),
    });
    expect(deleteResponse.status).toBe(200);
    await drainOutbox(harness);

    const afterDelete = await listRecords(harness, childTable.id);
    const staleCells: string[] = [];
    for (const child of children) {
      const row = afterDelete.find((record) => record.id === child.id);
      for (const [index, lookupFieldId] of lookupFieldIds.entries()) {
        const lookup = cellText(
          parseArrayCell(row?.fields[lookupFieldId])[0] ?? row?.fields[lookupFieldId]
        );
        if (lookup !== '') staleCells.push(`${child.id}/lookup${index}=${lookup}`);
      }
    }
    expect(staleCells, 'stale lookups after parent delete').toEqual([]);
  }, 120_000);

  it.each([true, false])(
    'settles mixed linked and unlinked parent updates with history enabled=%s',
    async (runHistoryEnabled) => {
      const harness = await createHarness({
        stageMaxSteps: 0,
        stageMaxFields: 0,
        stageMaxEdges: 0,
        stageMaxDirtyRecords: 0,
        runHistoryEnabled,
      });
      const parentName = createFieldId();
      const childLink = createFieldId();
      const childLookup = createFieldId();
      const parentTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Cost parents',
        fields: [{ type: 'singleLineText', id: parentName, name: 'Name', isPrimary: true }],
        views: [{ type: 'grid' }],
      });
      const childTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Cost children',
        fields: [
          { type: 'singleLineText', name: 'Title', isPrimary: true },
          {
            type: 'link',
            id: childLink,
            name: 'Parent',
            options: {
              relationship: 'manyOne',
              foreignTableId: parentTable.id,
              lookupFieldId: parentName,
            },
          },
          {
            type: 'lookup',
            id: childLookup,
            name: 'Parent name',
            options: {
              linkFieldId: childLink,
              foreignTableId: parentTable.id,
              lookupFieldId: parentName,
            },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const linked = await createRecord(harness, parentTable.id, { [parentName]: 'Linked' });
      const unlinked = await createRecord(harness, parentTable.id, { [parentName]: 'Unlinked' });
      const child = await createRecord(harness, childTable.id, {
        Title: 'Child',
        [childLink]: { id: linked.id },
      });
      await drainOutbox(harness);
      const prior = new Set(
        (await readCostHistory(harness, parentTable.id)).map(({ taskId }) => taskId)
      );

      // Drain each edit so merged seeds cannot mask the unlinked parent's empty batch.
      await updateRecord(harness, parentTable.id, unlinked.id, { [parentName]: 'No children' });
      await drainOutbox(harness);
      await updateRecord(harness, parentTable.id, linked.id, { [parentName]: 'Renamed' });
      await drainOutbox(harness);

      const children = await listRecords(harness, childTable.id);
      const lookup = children.find(({ id }) => id === child.id)?.fields[childLookup];
      expect(cellText(parseArrayCell(lookup)[0] ?? lookup)).toBe('Renamed');
      const history = (await readCostHistory(harness, parentTable.id)).filter(
        ({ taskId }) => !prior.has(taskId)
      );
      if (!runHistoryEnabled) {
        expect(history).toEqual([]);
        return;
      }
      const lookupSteps = history
        .flatMap(({ steps }) => steps)
        .filter(
          (step) =>
            step.tableId === childTable.id &&
            (step.costFieldIds ?? step.fieldIds).includes(childLookup)
        );
      expect(lookupSteps).toHaveLength(2);
      const costs = lookupSteps
        .map((step) => step.cost?.find(({ fieldId }) => fieldId === childLookup))
        .sort((a, b) => (a?.computed ?? -1) - (b?.computed ?? -1));
      expect(costs).toEqual([
        expect.objectContaining({ computed: 0, changed: 0, requeued: 0, fullScan: false }),
        expect.objectContaining({ computed: 1, changed: 1, requeued: 0, fullScan: false }),
      ]);
    },
    120_000
  );

  it('records whole-table scan costs only when the upstream link finds a target', async () => {
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 0,
      runHistoryEnabled: true,
    });
    const name = createFieldId();
    const link = createFieldId();
    const lookup = createFieldId();
    const linkedName = createFieldId();
    const summary = createFieldId();
    const source = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Scan sources',
      fields: [{ type: 'singleLineText', id: name, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const linked = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Scan links',
      fields: [
        { type: 'singleLineText', id: linkedName, name: 'Name', isPrimary: true },
        {
          type: 'link',
          id: link,
          name: 'Source',
          options: { relationship: 'manyOne', foreignTableId: source.id, lookupFieldId: name },
        },
        {
          type: 'lookup',
          id: lookup,
          name: 'Source name',
          options: { linkFieldId: link, foreignTableId: source.id, lookupFieldId: name },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const target = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Scan targets',
      fields: [
        { type: 'singleLineText', name: 'Name', isPrimary: true },
        {
          type: 'conditionalRollup',
          id: summary,
          name: 'Matching names',
          options: { expression: 'countall({values})' },
          config: {
            foreignTableId: linked.id,
            lookupFieldId: linkedName,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: lookup, operator: 'isNotEmpty', value: null }],
              },
            },
          },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const matched = await createRecord(harness, source.id, { [name]: 'Matched' });
    const unmatched = await createRecord(harness, source.id, { [name]: 'Unmatched' });
    await createRecord(harness, linked.id, { Name: 'Link', [link]: { id: matched.id } });
    const firstTarget = await createRecord(harness, target.id, { Name: 'First' });
    await createRecord(harness, target.id, { Name: 'Second' });
    await drainOutbox(harness);

    const outbox = harness.testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const measure = async (recordId: string, targetSeed?: string) => {
      const runId = `bfr${getRandomString(16)}`;
      // Replay a persisted coarse plan so the all-target edge cannot be replaced
      // by pending old/new match resolution before the worker executes it.
      (
        await outbox.enqueueOrMerge({
          baseId: harness.baseId,
          seedTableId: source.id,
          seedRecordIds: [recordId],
          extraSeedRecords: targetSeed ? [{ tableId: target.id, recordIds: [targetSeed] }] : [],
          beforeImageRecords: [],
          steps: [
            { tableId: linked.id, fieldIds: [lookup], level: 0 },
            { tableId: target.id, fieldIds: [summary], level: 1 },
          ],
          edges: [
            {
              fromTableId: source.id,
              toTableId: linked.id,
              fromFieldId: name,
              toFieldId: lookup,
              linkFieldId: link,
              propagationMode: 'linkTraversal',
              order: 0,
            },
            {
              fromTableId: linked.id,
              toTableId: target.id,
              fromFieldId: lookup,
              toFieldId: summary,
              propagationMode: 'allTargetRecords',
              allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
              order: 1,
            },
          ],
          estimatedComplexity: 5,
          changeType: 'update',
          runId,
          originRunIds: [runId],
          runTotalSteps: 2,
          runCompletedStepsBefore: 0,
          planHash: `bfp${getRandomString(16)}`,
          affectedTableIds: [linked.id, target.id],
          affectedFieldIds: [lookup, summary],
          syncMaxLevel: -1,
        })
      )._unsafeUnwrap();
      await drainOutbox(harness);
      return (await readCostHistory(harness, source.id))
        .filter((row) => row.runId === runId)
        .flatMap(({ steps }) => steps.flatMap((step) => step.cost ?? []))
        .filter((cost) => cost.fieldId === summary);
    };

    for (let run = 0; run < 3; run += 1) {
      expect(await measure(unmatched.id)).toEqual([
        expect.objectContaining({ computed: 0, changed: 0, requeued: 0, fullScan: false }),
      ]);
    }
    expect(await measure(unmatched.id, firstTarget.id)).toEqual([
      expect.objectContaining({ computed: 1, requeued: 0, fullScan: false }),
    ]);
    expect(await measure(matched.id)).toEqual([
      expect.objectContaining({ computed: 2, requeued: 0, fullScan: true }),
    ]);
  }, 120_000);

  it('converges when a continuation carries only a seed-all table', async () => {
    // Low seed-all threshold turns the stage's dirty rows into seedAllTableIds and
    // seed narrowing drops the original seeds — the continuation must not be
    // mistaken for a schema-update "seed everything" run (which would seed the
    // wrong table and leave downstream fields stale).
    const harness = await createHarness({
      stageMaxSteps: 1,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 0,
      stageSeedAllThreshold: 2,
      stageSmallRunComplexityThreshold: 0,
    });

    const parentNameFieldId = createFieldId();
    const childLinkFieldId = createFieldId();
    const childLookupFieldId = createFieldId();
    const childL1FieldId = createFieldId();

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Parents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Children',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'link',
          id: childLinkFieldId,
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
        {
          type: 'lookup',
          id: childLookupFieldId,
          name: 'ParentName',
          options: {
            linkFieldId: childLinkFieldId,
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
        {
          type: 'formula',
          id: childL1FieldId,
          name: 'L1',
          options: { expression: `CONCATENATE({${childLookupFieldId}}, "-L1")` },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'Root',
    });
    const children = [];
    for (let i = 0; i < 4; i += 1) {
      children.push(
        await createRecord(harness, childTable.id, {
          Title: `C${i}`,
          [childLinkFieldId]: { id: parent.id },
        })
      );
    }

    await drainOutbox(harness);

    await updateRecord(harness, parentTable.id, parent.id, {
      [parentNameFieldId]: 'Root-updated',
    });

    const processed = await drainOutbox(harness);
    expect(processed).toBeGreaterThanOrEqual(2);

    const records = await listRecords(harness, childTable.id);
    for (const child of children) {
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[childLookupFieldId])[0] ?? row?.fields[childLookupFieldId]
      );
      expect(lookup).toBe('Root-updated');
      expect(cellText(row?.fields[childL1FieldId])).toBe('Root-updated-L1');
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('makes progress when a seed-all source table exceeds the dirty budget', async () => {
    // The continuation carries seedAllTableIds for a SOURCE table whose step lives
    // downstream: bounded seeding truncates, and propagation must still run so the
    // batch produces targets and exclusions — otherwise the continuation repeats
    // the same first rows forever without progress.
    const harness = await createHarness({
      stageMaxSteps: 1,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 2,
      stageSeedAllThreshold: 2,
    });

    const parentNameFieldId = createFieldId();
    const midLinkFieldId = createFieldId();
    const midLookupFieldId = createFieldId();
    const leafLinkFieldId = createFieldId();
    const leafLookupFieldId = createFieldId();

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Parents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const midTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Mids',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'link',
          id: midLinkFieldId,
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
        {
          type: 'lookup',
          id: midLookupFieldId,
          name: 'ParentName',
          options: {
            linkFieldId: midLinkFieldId,
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const leafTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Leaves',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'link',
          id: leafLinkFieldId,
          name: 'Mid',
          options: {
            relationship: 'manyOne',
            foreignTableId: midTable.id,
            lookupFieldId: midLookupFieldId,
          },
        },
        {
          type: 'lookup',
          id: leafLookupFieldId,
          name: 'MidParentName',
          options: {
            linkFieldId: leafLinkFieldId,
            foreignTableId: midTable.id,
            lookupFieldId: midLookupFieldId,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'Origin',
    });
    const leaves = [];
    for (let i = 0; i < 4; i += 1) {
      const mid = await createRecord(harness, midTable.id, {
        Title: `M${i}`,
        [midLinkFieldId]: { id: parent.id },
      });
      leaves.push(
        await createRecord(harness, leafTable.id, {
          Title: `L${i}`,
          [leafLinkFieldId]: { id: mid.id },
        })
      );
    }

    await drainOutbox(harness);

    await updateRecord(harness, parentTable.id, parent.id, {
      [parentNameFieldId]: 'Origin-updated',
    });

    const processed = await drainOutbox(harness);
    expect(processed).toBeGreaterThanOrEqual(2);

    const records = await listRecords(harness, leafTable.id);
    for (const leaf of leaves) {
      const row = records.find((record) => record.id === leaf.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[leafLookupFieldId])[0] ?? row?.fields[leafLookupFieldId]
      );
      expect(lookup).toBe('Origin-updated');
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('finishes a terminal same-table lookup without reseeding each output batch', async () => {
    const harness = await createHarness({ stageMaxSteps: 1, stageMaxDirtyRecords: 3 });
    const name = createFieldId();
    const key = createFieldId();
    const table = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Terminal lookup',
      fields: [
        { type: 'singleLineText', id: name, name: 'Name', isPrimary: true },
        {
          type: 'formula',
          id: key,
          name: 'Key',
          options: { expression: `CONCATENATE({${name}})` },
        },
      ],
      views: [{ type: 'grid' }],
    });
    const source = await createRecord(harness, table.id, { [name]: 'initial' });
    for (let i = 1; i < 10; i += 1) {
      await createRecord(harness, table.id, { [name]: `row-${i}` });
    }
    await drainOutbox(harness);
    const lookup = await createField(harness, table.id, {
      type: 'conditionalLookup',
      id: createFieldId(),
      name: 'Matches',
      options: {
        foreignTableId: table.id,
        lookupFieldId: name,
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: key, operator: 'is', value: 'match' }],
          },
        },
      },
    });
    await drainOutbox(harness);

    const earlierTasks = new Set(
      (await readCostHistory(harness, table.id)).map((row) => row.taskId)
    );
    await updateRecord(harness, table.id, source.id, { [name]: 'match' });
    const { db, container } = harness.testContainer;
    const worker = container.resolve<ComputedUpdateWorker>(
      v2RecordRepositoryPostgresTokens.computedUpdateWorker
    );
    let partialBatches = 0;
    // Yield between stages to observe the ledger before the worker drains the queue.
    for (let i = 0; i < 10; i += 1) {
      const pending = await sql<{ id: string }>`
        SELECT id FROM computed_update_outbox
        WHERE base_id = ${harness.baseId} AND status = 'pending'
        ORDER BY created_at, id LIMIT 1
      `.execute(db);
      if (pending.rows.length === 0) break;
      const result = await worker.runTaskById({
        taskId: pending.rows[0].id,
        workerId: 'lookup-worker',
        yieldAfterTask: true,
      });
      expect(result._unsafeUnwrap()).toBe(true);
      const ledger = await sql<{ excluded: number; generated: number }>`
        SELECT count(*) FILTER (WHERE kind = 'excluded')::int AS excluded,
          count(*) FILTER (WHERE kind = 'frontier' AND record_id <> ${source.id})::int AS generated
        FROM computed_update_stage_ledger WHERE table_id = ${table.id}
      `.execute(db);
      if (ledger.rows[0].excluded > 0) {
        partialBatches += 1;
        expect(ledger.rows[0].generated).toBe(0);
      }
    }
    await drainOutbox(harness);
    const records = await listRecords(harness, table.id);
    expect(records).toHaveLength(10);
    for (const record of records) {
      expect(record.fields[lookup]).toEqual(['match']);
    }
    expect(partialBatches).toBeGreaterThan(1);
    const costs = (await readCostHistory(harness, table.id))
      .filter(({ taskId }) => !earlierTasks.has(taskId))
      .flatMap(({ steps }) =>
        steps.flatMap((step) => step.cost?.filter((field) => field.fieldId === lookup) ?? [])
      );
    expect(costs.reduce((total, field) => total + (field.changed ?? 0), 0)).toBe(10);
    expect(costs.every((field) => field.fullScan && field.requeued === 0)).toBe(true);
    const ledger =
      await sql`SELECT 1 FROM computed_update_stage_ledger WHERE table_id = ${table.id}`.execute(
        db
      );
    expect(ledger.rows).toHaveLength(0);
  }, 120_000);

  it('converges a self-referential link chain under the dirty budget', async () => {
    // Self-link lookups propagate generation by generation within one table; the
    // budgeted floor re-seeds processed batches as dirty so later generations are
    // still reachable instead of running unguarded.
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 2,
    });

    const nameFieldId = createFieldId();
    const table = await createTable(harness, {
      baseId: harness.baseId,
      name: 'SelfChain',
      fields: [{ type: 'singleLineText', id: nameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const createField = async (field: { id: string } & Record<string, unknown>) => {
      const response = await fetch(`${harness.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseId: harness.baseId, tableId: table.id, field }),
      });
      const rawBody: unknown = await response.json();
      expect(response.ok, JSON.stringify(rawBody)).toBe(true);
      return String(field.id);
    };

    const selfLinkFieldId = await createField({
      id: createFieldId(),
      type: 'link',
      name: 'Parent',
      options: {
        relationship: 'manyOne',
        foreignTableId: table.id,
        lookupFieldId: nameFieldId,
      },
    });
    const parentNameLookupId = await createField({
      id: createFieldId(),
      type: 'lookup',
      name: 'ParentName',
      options: {
        linkFieldId: selfLinkFieldId,
        foreignTableId: table.id,
        lookupFieldId: nameFieldId,
      },
    });

    const root = await createRecord(harness, table.id, { [nameFieldId]: 'N0' });
    let parentId = root.id;
    const chain = [root];
    for (let i = 1; i <= 3; i += 1) {
      const record = await createRecord(harness, table.id, {
        [nameFieldId]: `N${i}`,
        [selfLinkFieldId]: { id: parentId },
      });
      chain.push(record);
      parentId = record.id;
    }

    await drainOutbox(harness);

    await updateRecord(harness, table.id, root.id, { [nameFieldId]: 'N0-updated' });
    await drainOutbox(harness);

    const records = await listRecords(harness, table.id);
    const lookupOf = (recordId: string) => {
      const row = records.find((record) => record.id === recordId);
      expect(row).toBeDefined();
      return cellText(
        parseArrayCell(row?.fields[parentNameLookupId])[0] ?? row?.fields[parentNameLookupId]
      );
    };
    // Only the direct child's lookup shows the changed name; deeper rows keep
    // their own parents' names, which must all still be consistent.
    expect(lookupOf(chain[1].id)).toBe('N0-updated');
    expect(lookupOf(chain[2].id)).toBe('N1');
    expect(lookupOf(chain[3].id)).toBe('N2');

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('converges a wide self-referential fan under consecutive propagation truncation', async () => {
    // One root with many self-linked children: a single generation wider than the
    // propagation pool forces consecutive truncated batches; the bounded frontier
    // prefix must keep re-seeding until every child's lookup lands.
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 2,
    });

    const nameFieldId = createFieldId();
    const table = await createTable(harness, {
      baseId: harness.baseId,
      name: 'WideSelfFan',
      fields: [{ type: 'singleLineText', id: nameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const createField = async (field: { id: string } & Record<string, unknown>) => {
      const response = await fetch(`${harness.baseUrl}/tables/createField`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ baseId: harness.baseId, tableId: table.id, field }),
      });
      const rawBody: unknown = await response.json();
      expect(response.ok, JSON.stringify(rawBody)).toBe(true);
      return String(field.id);
    };

    const selfLinkFieldId = await createField({
      id: createFieldId(),
      type: 'link',
      name: 'Parent',
      options: {
        relationship: 'manyOne',
        foreignTableId: table.id,
        lookupFieldId: nameFieldId,
      },
    });
    const parentNameLookupId = await createField({
      id: createFieldId(),
      type: 'lookup',
      name: 'ParentName',
      options: {
        linkFieldId: selfLinkFieldId,
        foreignTableId: table.id,
        lookupFieldId: nameFieldId,
      },
    });

    const root = await createRecord(harness, table.id, { [nameFieldId]: 'Hub' });
    const children = [];
    for (let i = 0; i < 6; i += 1) {
      children.push(
        await createRecord(harness, table.id, {
          [nameFieldId]: `Child${i}`,
          [selfLinkFieldId]: { id: root.id },
        })
      );
    }

    await drainOutbox(harness);

    const earlierTasks = new Set(
      (await readCostHistory(harness, table.id)).map((row) => row.taskId)
    );
    await updateRecord(harness, table.id, root.id, { [nameFieldId]: 'Hub-updated' });
    const processed = await drainOutbox(harness);
    // Width 6 against a 2-row pool: several truncated batches are required.
    expect(processed).toBeGreaterThanOrEqual(3);

    const history = (await readCostHistory(harness, table.id)).filter(
      ({ taskId }) => !earlierTasks.has(taskId)
    );
    const lookupCosts = history.flatMap(({ steps }) =>
      steps.flatMap(
        (step) => step.cost?.filter((field) => field.fieldId === parentNameLookupId) ?? []
      )
    );
    expect(lookupCosts.filter((field) => field.computed > 0).length).toBeGreaterThan(1);
    expect(lookupCosts.reduce((total, field) => total + (field.changed ?? 0), 0)).toBe(
      children.length
    );
    for (const field of lookupCosts) {
      expect(field.fullScan).toBe(false);
      if (field.computed === 0) expect(field).toMatchObject({ changed: 0, requeued: 0 });
    }
    expect(history.some(({ predecessorTaskId }) => predecessorTaskId !== null)).toBe(true);

    const records = await listRecords(harness, table.id);
    for (const child of children) {
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[parentNameLookupId])[0] ?? row?.fields[parentNameLookupId]
      );
      expect(lookup).toBe('Hub-updated');
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  it('converges under a tiny dirty-record budget via shrink-and-continue', async () => {
    // Static staging off: only the runtime dirty budget drives the stage cuts.
    // seedInlineLimit forces the exclusion ledger / frontier queue onto the
    // per-row spill path (computed_update_outbox_seed) instead of payload JSON.
    const harness = await createHarness({
      stageMaxSteps: 0,
      stageMaxFields: 0,
      stageMaxEdges: 0,
      stageMaxDirtyRecords: 2,
      seedInlineLimit: 2,
    });

    const parentNameFieldId = createFieldId();
    const childLinkFieldId = createFieldId();
    const childLookupFieldId = createFieldId();
    const childL1FieldId = createFieldId();

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Parents',
      fields: [{ type: 'singleLineText', id: parentNameFieldId, name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Children',
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        {
          type: 'link',
          id: childLinkFieldId,
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
        {
          type: 'lookup',
          id: childLookupFieldId,
          name: 'ParentName',
          options: {
            linkFieldId: childLinkFieldId,
            foreignTableId: parentTable.id,
            lookupFieldId: parentNameFieldId,
          },
        },
        {
          type: 'formula',
          id: childL1FieldId,
          name: 'L1',
          options: { expression: `CONCATENATE({${childLookupFieldId}}, "-L1")` },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'Base',
    });
    // Fan-out (4 children) exceeds the dirty budget (2) in a single propagation hop,
    // exercising the shrink loop down to the unguarded single-step floor.
    const children = [];
    for (let i = 0; i < 4; i += 1) {
      children.push(
        await createRecord(harness, childTable.id, {
          Title: `C${i}`,
          [childLinkFieldId]: { id: parent.id },
        })
      );
    }

    await drainOutbox(harness);
    const prior = new Set(
      (await readCostHistory(harness, parentTable.id)).map((row) => row.taskId)
    );

    await updateRecord(harness, parentTable.id, parent.id, {
      [parentNameFieldId]: 'Base-updated',
    });

    const processed = await drainOutbox(harness);
    expect(processed).toBeGreaterThanOrEqual(2);
    const lookupBatches = (await readCostHistory(harness, parentTable.id))
      .filter((row) => !prior.has(row.taskId))
      .flatMap(({ steps }) => steps.flatMap(({ cost }) => cost ?? []))
      .filter((item) => item.fieldId === childLookupFieldId && item.computed > 0);
    expect(lookupBatches.length).toBeGreaterThan(1);
    expect(lookupBatches.some((item) => item.requeued === null)).toBe(true);
    expect(lookupBatches.every((item) => item.requeued !== 0)).toBe(true);

    const records = await listRecords(harness, childTable.id);
    for (const child of children) {
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[childLookupFieldId])[0] ?? row?.fields[childLookupFieldId]
      );
      expect(lookup).toBe('Base-updated');
      expect(cellText(row?.fields[childL1FieldId])).toBe('Base-updated-L1');
    }

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);
});
