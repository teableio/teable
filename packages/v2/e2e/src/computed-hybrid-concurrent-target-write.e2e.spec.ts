/* eslint-disable @typescript-eslint/naming-convention */
/**
 * T6300 — hybrid dual-worker concurrent writeback must not leave stale formulas.
 *
 * Sanitized structure-equivalent of the perf-lab race:
 * - Parent table (users) with a text source field
 * - Child table (orders) with status, link, lookup of parent text, and a same-table
 *   formula chain that reads the stored lookup column
 * - Hybrid outbox with per-base concurrency >= 2
 * - Concurrent parent update + child update processed by two workers in parallel
 *
 * Retained structural facts only (no customer ids/values):
 * - Cross-table lookup + multi-level same-table formulas on the child
 * - Different seed tables whose computed write targets overlap
 * - Dual workers claiming distinct seed tasks for the same base
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  apiErrorResponseDtoSchema,
  createRecordOkResponseSchema,
  createTableOkResponseSchema,
  getTableByIdOkResponseSchema,
  listTableRecordsOkResponseSchema,
  updateFieldOkResponseSchema,
  updateRecordOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  BaseId,
  FieldId,
  TableId,
  getRandomString,
  v2CoreTokens,
  type DomainError,
  type IHasher,
  type ITableRecordRepository,
  type ITableSchemaRepository,
} from '@teable/v2-core';
import express from 'express';
import { sql } from 'kysely';
import type { Result } from 'neverthrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildFieldBackfillTaskInput,
  v2RecordRepositoryPostgresTokens,
  type ComputedFieldUpdater,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
  type PeriodicFieldRefreshEngine,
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
  options: Parameters<typeof createE2eTestContainer>[0] = {},
  existingBaseId?: IV2NodeTestContainer['baseId']
): Promise<TestHarness> => {
  const testContainer = await createE2eTestContainer({
    dbMode: 'postgres',
    ...options,
  });

  const baseId = existingBaseId ?? testContainer.baseId;
  const executionContext = await createStandaloneExecutionContext({ ...testContainer, baseId });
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
  // Outbox drains run CPU-heavy work between requests; keep the connection open until
  // close() so fetch never reuses a socket the idle timeout is closing (see globalTestContext.ts).
  server.keepAliveTimeout = 0;

  const address = server.address() as AddressInfo;
  const harness: TestHarness = {
    testContainer,
    baseId: baseId.toString(),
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

const listRecordsWithoutDrain = async (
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

const waitForOutboxQuiesce = async (harness: TestHarness, rounds = 80) => {
  for (let i = 0; i < rounds; i += 1) {
    const counts = await sql<{ status: string; cnt: number }>`
      SELECT status, count(*)::int as cnt
      FROM computed_update_outbox
      GROUP BY status
    `.execute(harness.testContainer.db);

    const byStatus = new Map(counts.rows.map((row) => [row.status, Number(row.cnt)]));
    const pending = byStatus.get('pending') ?? 0;
    const processing = byStatus.get('processing') ?? 0;
    if (pending === 0 && processing === 0) {
      return;
    }

    // Lock-unavailable requeues schedule next_run_at a few hundred ms in the future.
    // Sleep so claimBatch can pick them up instead of exiting while status=pending.
    if (pending > 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await harness.testContainer.processOutboxOnce();
  }

  const leftover = await sql<{ status: string; cnt: number; next_run_at: Date | null }>`
    SELECT status, count(*)::int as cnt, min(next_run_at) as next_run_at
    FROM computed_update_outbox
    GROUP BY status
  `.execute(harness.testContainer.db);
  throw new Error(`Outbox did not quiesce: ${JSON.stringify(leftover.rows)}`);
};

describe('[C14][S19] computed hybrid concurrent target writeback (e2e) T6300', () => {
  it('converges exact values after source and target writes overtake a claimed worker', async () => {
    const harness = await createHarness({
      computedUpdate: {
        hybridConfig: {
          dispatchMode: 'external',
          // Force full async so parent and child seeds become concurrent outbox tasks.
          syncPolicy: 'none',
        },
        outboxConfig: {
          maxConcurrentProcessingPerBase: 2,
          maxConcurrentProcessingPerSeedTable: 2,
        },
      },
    });

    const parentNameFieldId = createFieldId();
    const childStatusFieldId = createFieldId();
    const childLinkFieldId = createFieldId();
    const childLookupFieldId = createFieldId();
    const profileSeedFieldId = createFieldId();
    const profileL2FieldId = createFieldId();
    const profileL3FieldId = createFieldId();
    const orderCardFieldId = createFieldId();

    const parentTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Parents',
      fields: [
        { type: 'singleLineText', id: parentNameFieldId, name: 'FirstName', isPrimary: true },
      ],
      views: [{ type: 'grid' }],
    });

    const childTable = await createTable(harness, {
      baseId: harness.baseId,
      name: 'Children',
      fields: [
        { type: 'singleLineText', id: childStatusFieldId, name: 'Status', isPrimary: true },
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
          id: profileSeedFieldId,
          name: 'ProfileSeed',
          options: {
            expression: `{${childLookupFieldId}}`,
          },
        },
        {
          type: 'formula',
          id: profileL2FieldId,
          name: 'ProfileL2',
          options: {
            expression: `CONCATENATE({${profileSeedFieldId}}, "-L2")`,
          },
        },
        {
          type: 'formula',
          id: profileL3FieldId,
          name: 'ProfileL3',
          options: {
            expression: `CONCATENATE({${profileL2FieldId}}, "-L3")`,
          },
        },
        {
          type: 'formula',
          id: orderCardFieldId,
          name: 'OrderCard',
          options: {
            expression: `CONCATENATE({${childStatusFieldId}}, "|", {${profileL3FieldId}})`,
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const parent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'First-020',
    });
    const child = await createRecord(harness, childTable.id, {
      [childStatusFieldId]: 'Open',
      [childLinkFieldId]: { id: parent.id },
    });

    const unrelatedParent = await createRecord(harness, parentTable.id, {
      [parentNameFieldId]: 'Untouched',
    });
    const unrelatedChild = await createRecord(harness, childTable.id, {
      [childStatusFieldId]: 'Draft',
      [childLinkFieldId]: { id: unrelatedParent.id },
    });
    await waitForOutboxQuiesce(harness);

    const baseline = await listRecordsWithoutDrain(harness, childTable.id);
    const baselineChild = baseline.find((record) => record.id === child.id);
    expect(baselineChild).toBeDefined();
    expect(
      cellText(
        parseArrayCell(baselineChild?.fields[childLookupFieldId])[0] ??
          baselineChild?.fields[childLookupFieldId]
      )
    ).toBe('First-020');
    expect(cellText(baselineChild?.fields[orderCardFieldId])).toBe('Open|First-020-L2-L3');

    // Commit a source task, then stop its worker after the real claim transaction
    // but before any computed writes. New source/target writes must overtake it.
    await updateRecord(harness, parentTable.id, parent.id, {
      [parentNameFieldId]: 'First-020-updated',
    });

    const worker = harness.testContainer.container.resolve(
      v2RecordRepositoryPostgresTokens.computedUpdateWorker
    ) as ComputedUpdateWorker;

    const outbox = harness.testContainer.container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const realClaim = outbox.claimBatch;
    let announceClaim!: () => void;
    let releaseClaim!: () => void;
    let announceSecondClaim!: () => void;
    const claimed = new Promise<void>((resolve) => {
      announceClaim = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const secondClaimed = new Promise<void>((resolve) => {
      announceSecondClaim = resolve;
    });
    let blocked = false;
    outbox.claimBatch = async function (params, context) {
      const result = await realClaim.call(this, params, context);
      if (
        !blocked &&
        params.workerId === 't6300-worker-a' &&
        result.isOk() &&
        result.value.length > 0
      ) {
        blocked = true;
        announceClaim();
        await released;
      }
      if (params.workerId === 't6300-worker-b' && result.isOk() && result.value.length > 0) {
        announceSecondClaim();
      }
      return result;
    };
    const firstRun = worker.runOnce({ workerId: 't6300-worker-a', limit: 1 });
    let secondRun: Promise<Result<number, DomainError>> | undefined;
    try {
      await Promise.race([
        claimed,
        firstRun.then(() => {
          throw new Error('Worker finished without reaching the claim barrier');
        }),
      ]);
      const processing = await harness.testContainer.db
        .selectFrom('computed_update_outbox')
        .select('id')
        .where('status', '=', 'processing')
        .execute();
      expect(processing.length).toBeGreaterThan(0);
      await Promise.all([
        updateRecord(harness, parentTable.id, parent.id, {
          [parentNameFieldId]: 'First-020-latest',
        }),
        updateRecord(harness, childTable.id, child.id, {
          [childStatusFieldId]: 'Paid',
        }),
      ]);
      // Keep A's real claim held until B owns a distinct nonempty claim.
      secondRun = worker.runOnce({ workerId: 't6300-worker-b', limit: 1 });
      await Promise.race([
        secondClaimed,
        secondRun.then(() => {
          throw new Error('Second worker finished without claiming concurrent work');
        }),
      ]);
      releaseClaim();
      const [first, second] = await Promise.all([firstRun, secondRun]);
      expect(first.isOk()).toBe(true);
      expect(second.isOk()).toBe(true);
    } finally {
      releaseClaim();
      outbox.claimBatch = realClaim;
      await Promise.allSettled(secondRun ? [firstRun, secondRun] : [firstRun]);
    }

    const reader = await createHarness(
      {
        connectionString: harness.testContainer.connectionString,
        seedBase: false,
        computedUpdate: {
          hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
        },
      },
      harness.testContainer.baseId
    );
    await waitForOutboxQuiesce(reader);

    const expectedCard = 'Paid|First-020-latest-L2-L3';
    const expectedLookup = 'First-020-latest';

    const assertConverged = async () => {
      const records = await listRecordsWithoutDrain(reader, childTable.id);
      const row = records.find((record) => record.id === child.id);
      expect(row).toBeDefined();
      const lookup = cellText(
        parseArrayCell(row?.fields[childLookupFieldId])[0] ?? row?.fields[childLookupFieldId]
      );
      const seed = cellText(row?.fields[profileSeedFieldId]);
      const l2 = cellText(row?.fields[profileL2FieldId]);
      const l3 = cellText(row?.fields[profileL3FieldId]);
      const card = cellText(row?.fields[orderCardFieldId]);

      expect(lookup).toBe(expectedLookup);
      expect(seed).toBe(expectedLookup);
      expect(l2).toBe(`${expectedLookup}-L2`);
      expect(l3).toBe(`${expectedLookup}-L2-L3`);
      expect(card).toBe(expectedCard);
      const untouched = records.find((record) => record.id === unrelatedChild.id);
      expect(cellText(untouched?.fields[childStatusFieldId])).toBe('Draft');
      expect(parseArrayCell(untouched?.fields[childLookupFieldId])).toEqual(['Untouched']);
      expect(cellText(untouched?.fields[profileSeedFieldId])).toBe('Untouched');
      expect(cellText(untouched?.fields[profileL2FieldId])).toBe('Untouched-L2');
      expect(cellText(untouched?.fields[profileL3FieldId])).toBe('Untouched-L2-L3');
      expect(cellText(untouched?.fields[orderCardFieldId])).toBe('Draft|Untouched-L2-L3');
    };

    await assertConverged();

    // A fresh drain is a no-op on the settled values, without a timing window.
    await reader.testContainer.processOutbox();
    await assertConverged();
    const parents = await listRecordsWithoutDrain(reader, parentTable.id);
    expect(parents.find((record) => record.id === parent.id)?.fields[parentNameFieldId]).toBe(
      expectedLookup
    );
    expect(
      parents.find((record) => record.id === unrelatedParent.id)?.fields[parentNameFieldId]
    ).toBe('Untouched');
    expect(
      await reader.testContainer.db.selectFrom('computed_update_outbox').select('id').execute()
    ).toEqual([]);

    const dead = await sql<{ cnt: number }>`
      SELECT count(*)::int as cnt FROM computed_update_dead_letter
    `.execute(harness.testContainer.db);
    expect(Number(dead.rows[0]?.cnt ?? 0)).toBe(0);
  }, 120_000);

  describe('T8881 synchronous cross-table field changes', () => {
    const setup = async () => {
      const harness = await createHarness({
        computedUpdate: { hybridConfig: { dispatchMode: 'external' } },
      });
      const name = createFieldId();
      const formula = createFieldId();
      const link = createFieldId();
      const lookup = createFieldId();
      const a = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Parents',
        fields: [
          { id: name, name: 'Name', type: 'singleLineText', isPrimary: true },
          {
            id: formula,
            name: 'Case',
            type: 'formula',
            options: { expression: `UPPER({${name}})` },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const b = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Children',
        fields: [
          { id: createFieldId(), name: 'Name', type: 'singleLineText', isPrimary: true },
          {
            id: link,
            name: 'Parent',
            type: 'link',
            options: {
              relationship: 'manyOne',
              isOneWay: true,
              foreignTableId: a.id,
              lookupFieldId: name,
            },
          },
          {
            id: lookup,
            name: 'Computed name',
            type: 'lookup',
            legacyMultiplicityDerivation: true,
            options: { linkFieldId: link, foreignTableId: a.id, lookupFieldId: formula },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const first = await createRecord(harness, a.id, { [name]: 'First' });
      const second = await createRecord(harness, a.id, { [name]: 'Second' });
      const numeric = await createRecord(harness, a.id, { [name]: '123' });
      const child = await createRecord(harness, b.id, { [link]: { id: first.id } });
      const unchanged = await createRecord(harness, b.id, { [link]: { id: numeric.id } });
      await waitForOutboxQuiesce(harness);

      const check = async (id: string, parentId: string, expected: string) => {
        const rows = await listRecordsWithoutDrain(harness, b.id);
        const row = rows.find((record) => record.id === id);
        expect(row?.fields[link]).toMatchObject({ id: parentId });
        expect(row?.fields[lookup]).toBe(expected);
      };
      await check(child.id, first.id, 'FIRST');
      await check(unchanged.id, numeric.id, '123');
      const checkFormula = async (fn: 'UPPER' | 'LOWER') => {
        const response = await fetch(
          `${harness.baseUrl}/tables/get?baseId=${harness.baseId}&tableId=${a.id}`
        );
        const { table } = getTableByIdOkResponseSchema.parse(await response.json()).data;
        expect(table.fields.find((field) => field.id === formula)).toMatchObject({
          options: { expression: `${fn}({${name}})` },
        });
      };
      const changeFormula = () =>
        fetch(`${harness.baseUrl}/tables/updateField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tableId: a.id,
            fieldId: formula,
            field: {
              type: 'formula',
              name: 'Case',
              updateMode: 'full',
              options: { expression: `LOWER({${name}})` },
            },
          }),
          signal: AbortSignal.timeout(15_000),
        });
      const write = (operation: string, id: string) => {
        const fields = { [link]: { id: second.id } };
        return operation === 'insert'
          ? createRecord(harness, b.id, fields)
          : updateRecord(harness, b.id, id, fields);
      };
      return {
        harness,
        a,
        b,
        first,
        second,
        child,
        unchanged,
        formula,
        check,
        checkFormula,
        changeFormula,
        write,
      };
    };

    // Pause a real repository call after its SQL has run but before the caller can commit.
    const commitGate = () => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hold = async <T>(work: Promise<T>) => {
        const result = await work;
        held.resolve();
        await release.promise;
        return result;
      };
      return { hold, held: held.promise, release: release.resolve };
    };

    it.each(['relink', 'insert'])(
      'retries the field change after an uncommitted %s and immediately reads second',
      async (operation) => {
        const { harness, a, second, child, formula, check, checkFormula, changeFormula, write } =
          await setup();
        const records = harness.testContainer.container.resolve<ITableRecordRepository>(
          v2CoreTokens.tableRecordRepository
        );
        const gate = commitGate();
        const insert = records.insert.bind(records);
        const update = records.updateOne.bind(records);
        const hook =
          operation === 'insert'
            ? vi
                .spyOn(records, 'insert')
                .mockImplementationOnce((...args) => gate.hold(insert(...args)))
            : vi
                .spyOn(records, 'updateOne')
                .mockImplementationOnce((...args) => gate.hold(update(...args)));
        const writing = write(operation, child.id);
        try {
          expect(await Promise.race([gate.held, writing])).toBeUndefined();
          const blocked = await changeFormula();
          expect(blocked.status).toBe(409);
          expect(apiErrorResponseDtoSchema.parse(await blocked.json()).error.code).toBe(
            'schema_coordination.busy'
          );
          const parents = await listRecordsWithoutDrain(harness, a.id);
          expect(parents.find((row) => row.id === second.id)?.fields[formula]).toBe('SECOND');
        } finally {
          gate.release();
          hook.mockRestore();
          await writing;
        }
        const written = await writing;
        await check(written.id, second.id, 'SECOND');
        await checkFormula('UPPER');
        const retried = await changeFormula();
        expect(retried.status).toBe(200);
        updateFieldOkResponseSchema.parse(await retried.json());
        await checkFormula('LOWER');
        await check(written.id, second.id, 'second');
      },
      120_000
    );

    it.each(['relink', 'insert'])(
      'keeps a concurrent %s behind the completed backfill until the field commits',
      async (operation) => {
        const { harness, b, first, second, child, unchanged, check, changeFormula, write } =
          await setup();
        const { container, db } = harness.testContainer;
        const schema = container.resolve<ITableSchemaRepository>(
          v2CoreTokens.tableSchemaRepository
        );
        const gate = commitGate();
        const update = schema.update.bind(schema);
        const hook = vi
          .spyOn(schema, 'update')
          .mockImplementationOnce((...args) => gate.hold(update(...args)));
        const changing = changeFormula();
        let writing: Promise<{ id: string }> | undefined;
        try {
          expect(await Promise.race([gate.held, changing])).toBeUndefined();
          // LOWER('123') is unchanged, so the backfill UPDATE itself takes no row lock here.
          writing = write(operation, unchanged.id);
          const waitingOnChild = async () => {
            const result = await sql<{ waiting: boolean }>`
              SELECT EXISTS (
                SELECT 1 FROM pg_locks l
                JOIN pg_class c ON c.oid = l.relation
                JOIN pg_namespace n ON n.oid = c.relnamespace
                JOIN table_meta t ON t.db_table_name = n.nspname || '.' || c.relname
                WHERE t.id = ${b.id} AND NOT l.granted AND l.locktype = 'relation'
              ) AS waiting
            `.execute(db);
            return result.rows[0]?.waiting;
          };
          await Promise.race([
            expect.poll(waitingOnChild, { timeout: 5_000, interval: 25 }).toBe(true),
            writing.then(() => {
              throw new Error('Record write committed before the field change');
            }),
          ]);
        } finally {
          gate.release();
          hook.mockRestore();
          await Promise.allSettled([changing, writing]);
        }
        const changed = await changing;
        expect(changed.status).toBe(200);
        updateFieldOkResponseSchema.parse(await changed.json());
        const written = await writing;
        await check(child.id, first.id, 'first');
        await check(written.id, second.id, 'second');
      },
      120_000
    );
  });

  // T8826: a cell can be written by a record update and again by background work. Background work
  // that read its inputs before the record update committed must not put the old value back.
  describe('background work overtaken by a record update', () => {
    const createLinkedTables = async (harness: TestHarness) => {
      const targetNameFieldId = createFieldId();
      const sourceNameFieldId = createFieldId();
      const linkFieldId = createFieldId();
      const targetTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Targets',
        fields: [{ type: 'singleLineText', id: targetNameFieldId, name: 'Name', isPrimary: true }],
        views: [{ type: 'grid' }],
      });
      const sourceTable = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Sources',
        fields: [
          { type: 'singleLineText', id: sourceNameFieldId, name: 'Name', isPrimary: true },
          {
            type: 'link',
            id: linkFieldId,
            name: 'Targets',
            options: {
              relationship: 'manyMany',
              foreignTableId: targetTable.id,
              lookupFieldId: targetNameFieldId,
            },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const first = await createRecord(harness, targetTable.id, { [targetNameFieldId]: 'First' });
      const second = await createRecord(harness, targetTable.id, { [targetNameFieldId]: 'Second' });
      const createSource = async (links: ReadonlyArray<{ id: string }>) => {
        const source = await createRecord(harness, sourceTable.id, {
          [sourceNameFieldId]: 'Source',
          [linkFieldId]: links,
        });
        await waitForOutboxQuiesce(harness);
        return source;
      };
      const readLinks = async (sourceId: string) => {
        const records = await listRecordsWithoutDrain(harness, sourceTable.id);
        return records.find((record) => record.id === sourceId)?.fields[linkFieldId];
      };
      return {
        sourceTableId: sourceTable.id,
        linkFieldId,
        first: { id: first.id },
        second: { id: second.id },
        bothLinks: [
          { id: first.id, title: 'First' },
          { id: second.id, title: 'Second' },
        ],
        createSource,
        readLinks,
      };
    };

    /**
     * Holds `write` after it has changed its row and before it asks for the computed locks, runs
     * `work` until it reaches that row, then lets both finish.
     */
    const runDuringWrite = async <T, R>(
      harness: TestHarness,
      write: () => Promise<T>,
      work: () => Promise<R>
    ): Promise<[T, R]> => {
      const { container, db } = harness.testContainer;
      const updater = container.resolve<ComputedFieldUpdater>(
        v2RecordRepositoryPostgresTokens.computedFieldUpdater
      );
      const realAcquire = updater.acquireLocks;
      const writeHeld = Promise.withResolvers<void>();
      const writeReleased = Promise.withResolvers<void>();
      let held = false;
      updater.acquireLocks = async function (...args) {
        if (!held) {
          held = true;
          writeHeld.resolve();
          await writeReleased.promise;
        }
        return realAcquire.apply(this, args);
      };

      const writing = write();
      let working: Promise<R> | undefined;
      try {
        await Promise.race([writeHeld.promise, writing]);
        expect(held).toBe(true);
        working = work();
        const isWaitingForRow = async () => {
          const waiting = await sql<{ cnt: number }>`
            SELECT count(*)::int as cnt
            FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.datname = current_database()
              AND NOT l.granted
              AND l.locktype = 'transactionid'
          `.execute(db);
          return Number(waiting.rows[0]?.cnt ?? 0) > 0;
        };
        await expect.poll(isWaitingForRow, { timeout: 20_000, interval: 25 }).toBe(true);
        writeReleased.resolve();
        return await Promise.all([writing, working]);
      } finally {
        writeReleased.resolve();
        updater.acquireLocks = realAcquire;
        await Promise.allSettled([writing, working]);
      }
    };

    const runQueuedTaskDuringWrite = async <T>(harness: TestHarness, write: () => Promise<T>) => {
      const worker = harness.testContainer.container.resolve<ComputedUpdateWorker>(
        v2RecordRepositoryPostgresTokens.computedUpdateWorker
      );
      const [written, ran] = await runDuringWrite(harness, write, () =>
        worker.runOnce({ workerId: 't8826-older', limit: 1 })
      );
      expect(ran._unsafeUnwrap()).toBe(1);
      return written;
    };

    const storeCell = async (
      { testContainer: { db } }: TestHarness,
      cell: { fieldId: string; recordId: string; value: string | null }
    ) => {
      const { rows: columns } = await sql<{ tableName: string; columnName: string }>`
        SELECT t.db_table_name as "tableName", f.db_field_name as "columnName"
        FROM field f
        JOIN table_meta t ON t.id = f.table_id
        WHERE f.id = ${cell.fieldId}
      `.execute(db);
      const { tableName, columnName } = columns[0]!;
      await sql`
        UPDATE ${sql.id(...tableName.split('.'))}
        SET ${sql.id(columnName)} = ${cell.value}
        WHERE __id = ${cell.recordId}
      `.execute(db);
    };

    /** What a backfill is for: the inputs exist, the cell has not been filled from them yet. */
    const queueBackfillOfEmptyCell = async (
      harness: TestHarness,
      cell: { tableId: string; fieldId: string; recordId: string }
    ) => {
      await storeCell(harness, { ...cell, value: null });
      const { container } = harness.testContainer;
      const outbox = container.resolve<IComputedUpdateOutbox>(
        v2RecordRepositoryPostgresTokens.computedUpdateOutbox
      );
      const enqueued = await outbox.enqueueFieldBackfill(
        buildFieldBackfillTaskInput({
          baseId: BaseId.create(harness.baseId)._unsafeUnwrap(),
          tableId: TableId.create(cell.tableId)._unsafeUnwrap(),
          fieldIds: [FieldId.create(cell.fieldId)._unsafeUnwrap()],
          hasher: container.resolve<IHasher>(v2CoreTokens.hasher),
          runId: 't8826-backfill',
          estimatedRowCount: 1,
        }),
        await createStandaloneExecutionContext(harness.testContainer)
      );
      enqueued._unsafeUnwrap();
    };

    it('keeps the committed links when an older recompute of the cell finishes last', async () => {
      const harness = await createHarness({
        computedUpdate: {
          // Every recompute is queued, and only the worker call below runs one.
          hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
        },
      });
      const tables = await createLinkedTables(harness);
      const { sourceTableId, linkFieldId, first, second, bothLinks } = tables;
      const source = await tables.createSource([first, second]);
      expect(await tables.readLinks(source.id)).toEqual(bothLinks);

      // The older work: clearing the cell queues its recompute.
      await updateRecord(harness, sourceTableId, source.id, { [linkFieldId]: null });
      const written = await runQueuedTaskDuringWrite(harness, () =>
        updateRecord(harness, sourceTableId, source.id, { [linkFieldId]: [first, second] })
      );
      expect(written.fields[linkFieldId]).toEqual(bothLinks);

      // Read before the write's own queued recompute runs: the committed links are already there.
      expect(await tables.readLinks(source.id)).toEqual(bothLinks);
      await waitForOutboxQuiesce(harness);
      expect(await tables.readLinks(source.id)).toEqual(bothLinks);
    }, 120_000);

    it('keeps the committed links when a field backfill of the cell finishes last', async () => {
      const harness = await createHarness({
        computedUpdate: { hybridConfig: { dispatchMode: 'external' } },
      });
      const tables = await createLinkedTables(harness);
      const { sourceTableId, linkFieldId, first, second, bothLinks } = tables;
      const source = await tables.createSource([first]);
      await queueBackfillOfEmptyCell(harness, {
        tableId: sourceTableId,
        fieldId: linkFieldId,
        recordId: source.id,
      });

      await runQueuedTaskDuringWrite(harness, () =>
        updateRecord(harness, sourceTableId, source.id, { [linkFieldId]: [first, second] })
      );

      // Nothing recomputes the cell after a backfill, so a stale value would stay.
      await waitForOutboxQuiesce(harness);
      expect(await tables.readLinks(source.id)).toEqual(bothLinks);
    }, 120_000);

    it('keeps the committed formula value when a field backfill of the cell finishes last', async () => {
      const harness = await createHarness({
        computedUpdate: { hybridConfig: { dispatchMode: 'external' } },
      });
      const nameFieldId = createFieldId();
      const formulaFieldId = createFieldId();
      const table = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Formulas',
        fields: [
          { type: 'singleLineText', id: nameFieldId, name: 'Name', isPrimary: true },
          {
            type: 'formula',
            id: formulaFieldId,
            name: 'Upper',
            options: { expression: `UPPER({${nameFieldId}})` },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const record = await createRecord(harness, table.id, { [nameFieldId]: 'before' });
      await waitForOutboxQuiesce(harness);
      await queueBackfillOfEmptyCell(harness, {
        tableId: table.id,
        fieldId: formulaFieldId,
        recordId: record.id,
      });

      await runQueuedTaskDuringWrite(harness, () =>
        updateRecord(harness, table.id, record.id, { [nameFieldId]: 'after' })
      );

      // The update computed the formula itself and queued nothing that would repair the cell.
      await waitForOutboxQuiesce(harness);
      const records = await listRecordsWithoutDrain(harness, table.id);
      expect(records[0]?.fields[formulaFieldId]).toBe('AFTER');
    }, 120_000);

    it('keeps the committed formula value when a periodic refresh of the cell finishes last', async () => {
      const harness = await createHarness({
        computedUpdate: { hybridConfig: { dispatchMode: 'external' } },
      });
      const { container } = harness.testContainer;
      const nameFieldId = createFieldId();
      const dueFieldId = createFieldId();
      const stateFieldId = createFieldId();
      const table = await createTable(harness, {
        baseId: harness.baseId,
        name: 'Tasks',
        fields: [
          { type: 'singleLineText', id: nameFieldId, name: 'Name', isPrimary: true },
          { type: 'date', id: dueFieldId, name: 'Due' },
          {
            type: 'formula',
            id: stateFieldId,
            name: 'State',
            options: { expression: `IF(IS_BEFORE({${dueFieldId}}, TODAY()), "late", "open")` },
          },
        ],
        views: [{ type: 'grid' }],
      });
      const record = await createRecord(harness, table.id, {
        [nameFieldId]: 'Task',
        [dueFieldId]: '2020-01-01T00:00:00.000Z',
      });
      await waitForOutboxQuiesce(harness);
      // What a refresh is for: the due date has passed since the state was stored.
      await storeCell(harness, { fieldId: stateFieldId, recordId: record.id, value: 'open' });

      const engine = container.resolve<PeriodicFieldRefreshEngine>(
        v2RecordRepositoryPostgresTokens.periodicFieldRefreshEngine
      );
      const context = await createStandaloneExecutionContext(harness.testContainer);
      const [, refreshed] = await runDuringWrite(
        harness,
        () =>
          updateRecord(harness, table.id, record.id, { [dueFieldId]: '2099-01-01T00:00:00.000Z' }),
        () =>
          engine.refreshField(context, {
            baseId: BaseId.create(harness.baseId)._unsafeUnwrap(),
            tableId: TableId.create(table.id)._unsafeUnwrap(),
            fieldId: FieldId.create(stateFieldId)._unsafeUnwrap(),
          })
      );
      expect(refreshed._unsafeUnwrap().mode).toBe('sync');

      await waitForOutboxQuiesce(harness);
      const records = await listRecordsWithoutDrain(harness, table.id);
      expect(records[0]?.fields[stateFieldId]).toBe('open');
    }, 120_000);
  });
});
