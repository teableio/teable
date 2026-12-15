/* eslint-disable @typescript-eslint/naming-convention */
/**
 * Sanitized production-shaped regression for same-table conditional order chains.
 *
 * Orders derive a normalized customer key and order day from cross-table lookups.
 * A same-table conditional lookup selects one newer order by descending rank.
 * A conditional rollup and downstream formulas consume the same key/date predicate.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  v2RecordRepositoryPostgresTokens,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  createFieldOkResponseSchema,
  createRecordOkResponseSchema,
  createRecordsOkResponseSchema,
  createTableOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import { domainError, getRandomString } from '@teable/v2-core';
import express from 'express';
import { sql } from 'kysely';
import { err } from 'neverthrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createE2eTestContainer } from './shared/createE2eTestContainer';

type Table = { id: string };
type StoredRow = { id: string; cells: Record<string, unknown> };
type OrderState = {
  id: string;
  sourceId: string;
  rawEmail: string;
  date: string;
  amount: number;
  rank: number;
};
type Harness = {
  testContainer: IV2NodeTestContainer;
  baseId: string;
  baseUrl: string;
  close: () => Promise<void>;
};

const activeHarnesses = new Set<Harness>();
const createFieldId = () => `fld${getRandomString(16)}`;
const headers = { 'content-type': 'application/json' };

const createHarness = async (): Promise<Harness> => {
  const connectionString = process.env.COMPUTED_DATABASE_URL;
  const testContainer = await createE2eTestContainer({
    dbMode: connectionString ? 'postgres' : 'pglite',
    ...(connectionString ? { connectionString } : {}),
    computedUpdate: {
      mode: 'hybrid',
      hybridConfig: { dispatchMode: 'external', syncPolicy: 'seedTableOnly' },
      outboxConfig: {
        runHistoryEnabled: true,
        workerLane: `orders-${getRandomString(10)}`,
        baseBackoffMs: 1,
        stageMaxSteps: 1,
        stageSmallRunComplexityThreshold: 0,
      },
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
  const serverReady = Promise.withResolvers<Server>();
  const listening = app.listen(0, '127.0.0.1', () => serverReady.resolve(listening));
  listening.once('error', serverReady.reject);
  const server = await serverReady.promise;
  server.keepAliveTimeout = 0;
  const address = server.address() as AddressInfo;
  const harness: Harness = {
    testContainer,
    baseId: testContainer.baseId.toString(),
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      await closed.promise;
      await testContainer.dispose();
      activeHarnesses.delete(harness);
    },
  };
  activeHarnesses.add(harness);
  return harness;
};

afterEach(async () => {
  for (const harness of [...activeHarnesses]) await harness.close();
});

const request = async (
  harness: Harness,
  path: string,
  method: 'POST' | 'DELETE',
  body: unknown
) => {
  const response = await fetch(`${harness.baseUrl}${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  const rawBody: unknown = await response.json();
  if (!response.ok) {
    throw new Error(`${method} ${path} ${response.status}: ${JSON.stringify(rawBody)}`);
  }
  return rawBody;
};

const createTable = async (
  harness: Harness,
  name: string,
  fields: Array<Record<string, unknown>>
): Promise<Table> => {
  const body = await request(harness, '/tables/create', 'POST', {
    baseId: harness.baseId,
    name,
    fields,
    views: [{ type: 'grid' }],
  });
  const parsed = createTableOkResponseSchema.safeParse(body);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Invalid table response: ${JSON.stringify(body)}`);
  }
  return parsed.data.data.table;
};

const createField = async (
  harness: Harness,
  tableId: string,
  field: Record<string, unknown>
): Promise<void> => {
  const body = await request(harness, '/tables/createField', 'POST', {
    baseId: harness.baseId,
    tableId,
    field,
  });
  const parsed = createFieldOkResponseSchema.safeParse(body);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Invalid field response: ${JSON.stringify(body)}`);
  }
};

const createRecord = async (
  harness: Harness,
  tableId: string,
  fields: Record<string, unknown>
): Promise<{ id: string }> => {
  const body = await request(harness, '/tables/createRecord', 'POST', { tableId, fields });
  const parsed = createRecordOkResponseSchema.safeParse(body);
  expect(parsed.success).toBe(true);
  if (!parsed.success || !parsed.data.ok) {
    throw new Error(`Invalid record response: ${JSON.stringify(body)}`);
  }
  return parsed.data.data.record;
};

const updateRecord = async (
  harness: Harness,
  tableId: string,
  recordId: string,
  fields: Record<string, unknown>
) => request(harness, '/tables/updateRecord', 'POST', { tableId, recordId, fields });

const deleteRecord = async (harness: Harness, tableId: string, recordId: string) => {
  await request(harness, '/tables/deleteRecords', 'DELETE', { tableId, recordIds: [recordId] });
};

const drain = async (harness: Harness, maxRounds = 120, dirtyLimit = Infinity) => {
  let rounds = 0;
  let processedTasks = 0;
  for (; rounds < maxRounds; rounds += 1) {
    const processed = await harness.testContainer.processOutboxOnce();
    processedTasks += processed;
    if (dirtyLimit !== Infinity && dirtyWorkTotal(harness) >= dirtyLimit) break;
    const pending = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM computed_update_outbox
      WHERE base_id = ${harness.baseId} AND status IN ('pending', 'processing')
    `.execute(harness.testContainer.db);
    if (Number(pending.rows[0]?.count ?? 0) === 0) {
      const dead = await sql<{ count: number }>`
        SELECT count(*)::int AS count
        FROM computed_update_dead_letter
        WHERE base_id = ${harness.baseId}
      `.execute(harness.testContainer.db);
      expect(Number(dead.rows[0]?.count ?? 0), 'computed work must not dead-letter').toBe(0);
      return { rounds: rounds + 1, processedTasks };
    }
    if (processed === 0) {
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, 5);
      await delay.promise;
    }
  }
  const tasks = await sql`
    select change_type, status, attempts, last_error, stage_depth, edges
    from computed_update_outbox where base_id = ${harness.baseId} limit 3
  `.execute(harness.testContainer.db);
  throw new Error(
    `Outbox exceeded bounds after ${Math.min(rounds + 1, maxRounds)} rounds, ${processedTasks} tasks, ${dirtyWorkTotal(harness)} dirty rows: ${JSON.stringify(tasks.rows)}`
  );
};

// Copy a settled order with a disjoint key and a tied date. The extra orders
// cannot change one another's strictly-later matches. Keep PostgreSQL-generated
// columns and row identities under database control.
const bulkPrefix = 'rec00000000';
const addUnrelatedOrders = async (harness: Harness, tableId: string, sampleId: string) => {
  const db = harness.testContainer.db;
  const { db_table_name: tableName } = await db
    .selectFrom('table_meta')
    .select('db_table_name')
    .where('id', '=', tableId)
    .executeTakeFirstOrThrow();
  const table = sql.table(tableName);
  const columns = await sql<{ name: string }>`
    select attname as name from pg_attribute
    where attrelid = (select tableoid from ${table} where __id = ${sampleId})
      and attnum > 0 and not attisdropped and attgenerated = '' and attidentity = ''
      and (left(attname, 2) <> '__' or starts_with(attname, '__fk_'))
    order by attnum`.execute(db);
  const names = columns.rows.map(({ name }) => sql.id(name));
  const copies = 118_000;
  await sql`insert into ${table} (__id, __version, __created_by, ${sql.join(names)})
    select ${bulkPrefix}::text || lpad(series.n::text, 8, '0'), 1, 'system',
      ${sql.join(columns.rows.map(({ name }) => sql.id('sample', name)))}
    from ${table} sample cross join generate_series(1, ${copies}::int) series(n)
    where sample.__id = ${sampleId}`.execute(db);
  await sql`analyze ${table}`.execute(db);
  return async () => {
    const result = await sql<{ unchanged: number }>`
      select count(*)::int as unchanged from ${table}
      where starts_with(__id, ${bulkPrefix}) and __version = 1`.execute(db);
    expect(result.rows[0].unchanged).toBe(copies);
  };
};

const readStoredRows = async (
  harness: Harness,
  tableId: string,
  fieldIds: string[]
): Promise<StoredRow[]> => {
  const table = await harness.testContainer.db
    .selectFrom('table_meta')
    .select('db_table_name')
    .where('id', '=', tableId)
    .executeTakeFirstOrThrow();
  const fields = await harness.testContainer.db
    .selectFrom('field')
    .select(['id', 'db_field_name'])
    .where('table_id', '=', tableId)
    .where('deleted_time', 'is', null)
    .execute();
  const names = new Map(fields.map((field) => [field.id, field.db_field_name]));
  const selected = fieldIds.map((fieldId) => {
    const column = names.get(fieldId);
    if (!column) throw new Error(`Missing physical field column for ${fieldId}`);
    return sql`${sql.ref(column)} AS ${sql.id(fieldId)}`;
  });
  const result = await sql<Record<string, unknown>>`
    SELECT __id${selected.length ? sql`, ${sql.join(selected)}` : sql``}
    FROM ${sql.table(table.db_table_name)}
    WHERE NOT starts_with(__id, ${bulkPrefix})
    ORDER BY __id
  `.execute(harness.testContainer.db);
  return result.rows.map((row) => {
    const { __id: id, ...cells } = row;
    return { id: String(id), cells };
  });
};

const decodeCell = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text.startsWith('[') && !text.startsWith('{')) return value;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return value;
  }
};

const scalarCell = (value: unknown): unknown => {
  const decoded = decodeCell(value);
  return Array.isArray(decoded) && decoded.length === 1 ? decoded[0] : decoded;
};

const dateCell = (value: unknown) => String(scalarCell(value) ?? '').slice(0, 10);

const optionalNumberCell = (value: unknown): number | null => {
  const decoded = decodeCell(value);
  if (
    decoded === null ||
    decoded === undefined ||
    decoded === '' ||
    (Array.isArray(decoded) && decoded.length === 0)
  ) {
    return null;
  }
  const scalar = scalarCell(decoded);
  if (typeof scalar === 'number' || (typeof scalar === 'string' && scalar.trim())) {
    const number = Number(scalar);
    if (Number.isFinite(number)) return number;
  }
  throw new Error(`Expected numeric cell, received ${JSON.stringify(value)}`);
};

const oracleFor = (rows: OrderState[]) => {
  const prepared = rows.map((row) => ({ ...row, customerKey: row.rawEmail.trim().toLowerCase() }));
  return new Map(
    prepared.map((row) => {
      const matches = prepared.filter(
        (candidate) => candidate.customerKey === row.customerKey && candidate.date > row.date
      );
      // On ties the first insert wins. The fixture records inserts in sequence order.
      const winner = matches.reduce<OrderState | undefined>(
        (best, candidate) => (!best || candidate.rank > best.rank ? candidate : best),
        undefined
      );
      const total = matches.reduce((sum, candidate) => sum + candidate.amount, 0);
      return [row.id, { ...row, nextAmount: winner?.amount ?? null, total }];
    })
  );
};

const dirtyWorkTotal = (harness: Harness) => {
  let total = 0;
  for (const entry of harness.testContainer.spyLogger.getEntriesByMessage('computed:dirtyStats')) {
    const context = entry.context;
    if (!context || typeof context !== 'object' || !('totalDirtyRecords' in context)) continue;
    const value = context.totalDirtyRecords;
    if (typeof value === 'number' && Number.isFinite(value)) total += value;
  }
  return total;
};

describe('Y7325 conditional order lookup across asynchronous stages', () => {
  it('keeps old/new groups correct across email normalization, date boundaries, interleaved writes, and delete', async () => {
    const harness = await createHarness();
    const field = {
      sourceName: createFieldId(),
      sourceEmail: createFieldId(),
      sourceOrderDate: createFieldId(),
      orderName: createFieldId(),
      amount: createFieldId(),
      rank: createFieldId(),
      sourceLink: createFieldId(),
      emailLookup: createFieldId(),
      orderDateLookup: createFieldId(),
      trimmedEmail: createFieldId(),
      normalizedKey: createFieldId(),
      orderDayText: createFieldId(),
      normalizedDay: createFieldId(),
      nextAmount: createFieldId(),
      nextAmountFormula: createFieldId(),
      futureTotal: createFieldId(),
      futureTotalFormula: createFieldId(),
    };

    const sources = await createTable(harness, 'Order regression source events', [
      { id: field.sourceName, type: 'singleLineText', name: 'Source', isPrimary: true },
      {
        id: field.sourceEmail,
        type: 'singleLineText',
        name: 'Email',
        options: { showAs: { type: 'email' } },
      },
      {
        id: field.sourceOrderDate,
        type: 'date',
        name: 'Order date',
        options: { formatting: { date: 'YYYY-MM-DD', time: 'None', timeZone: 'utc' } },
      },
    ]);
    const orders = await createTable(harness, 'Order regression orders', [
      { id: field.orderName, type: 'singleLineText', name: 'Order', isPrimary: true },
      { id: field.amount, type: 'number', name: 'Amount' },
      { id: field.rank, type: 'number', name: 'Rank' },
    ]);

    await createField(harness, orders.id, {
      id: field.sourceLink,
      type: 'link',
      name: 'Source event',
      options: {
        relationship: 'manyOne',
        foreignTableId: sources.id,
        lookupFieldId: field.sourceName,
      },
    });
    await createField(harness, orders.id, {
      id: field.emailLookup,
      type: 'lookup',
      name: 'Customer email',
      options: {
        linkFieldId: field.sourceLink,
        foreignTableId: sources.id,
        lookupFieldId: field.sourceEmail,
      },
    });
    await createField(harness, orders.id, {
      id: field.orderDateLookup,
      type: 'lookup',
      name: 'Order date',
      options: {
        linkFieldId: field.sourceLink,
        foreignTableId: sources.id,
        lookupFieldId: field.sourceOrderDate,
      },
    });
    await createField(harness, orders.id, {
      id: field.trimmedEmail,
      type: 'formula',
      name: 'Trimmed customer email',
      options: { expression: `TRIM({${field.emailLookup}} & "")` },
    });
    await createField(harness, orders.id, {
      id: field.normalizedKey,
      type: 'formula',
      name: 'Normalized customer key',
      options: { expression: `LOWER({${field.trimmedEmail}})` },
    });
    await createField(harness, orders.id, {
      id: field.orderDayText,
      type: 'formula',
      name: 'Order day text',
      options: {
        expression: `DATETIME_FORMAT({${field.orderDateLookup}}, "YYYY-MM-DD")`,
        timeZone: 'utc',
      },
    });
    await createField(harness, orders.id, {
      id: field.normalizedDay,
      type: 'formula',
      name: 'Normalized order day',
      options: {
        expression: `DATETIME_PARSE({${field.orderDayText}}, "YYYY-MM-DD")`,
        timeZone: 'utc',
      },
    });
    const filter = {
      conjunction: 'and',
      filterSet: [
        {
          fieldId: field.normalizedKey,
          operator: 'is',
          value: field.normalizedKey,
          isSymbol: true,
        },
        {
          fieldId: field.normalizedDay,
          operator: 'isAfter',
          value: field.normalizedDay,
          isSymbol: true,
        },
      ],
    };
    await createField(harness, orders.id, {
      id: field.nextAmount,
      type: 'conditionalLookup',
      name: 'Next newer order amount',
      options: {
        foreignTableId: orders.id,
        lookupFieldId: field.amount,
        condition: { filter, sort: { fieldId: field.rank, order: 'desc' }, limit: 1 },
      },
    });
    await createField(harness, orders.id, {
      id: field.nextAmountFormula,
      type: 'formula',
      name: 'Next newer amount formula',
      options: { expression: `IF({${field.nextAmount}}, SUM({${field.nextAmount}}), 0)` },
    });
    await createField(harness, orders.id, {
      id: field.futureTotal,
      type: 'conditionalRollup',
      name: 'Future order total',
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: orders.id,
        lookupFieldId: field.amount,
        condition: { filter },
      },
    });
    await createField(harness, orders.id, {
      id: field.futureTotalFormula,
      type: 'formula',
      name: 'Future order total downstream',
      options: { expression: `{${field.futureTotal}} * 2` },
    });

    const states: OrderState[] = [];
    const addOrder = async (
      name: string,
      email: string,
      date: string,
      amount: number,
      rank: number
    ) => {
      const source = await createRecord(harness, sources.id, {
        [field.sourceName]: `${name} source`,
        [field.sourceEmail]: email,
        [field.sourceOrderDate]: date,
      });
      const order = await createRecord(harness, orders.id, {
        [field.orderName]: name,
        [field.amount]: amount,
        [field.rank]: rank,
        [field.sourceLink]: { id: source.id },
      });
      const state = { id: order.id, sourceId: source.id, rawEmail: email, date, amount, rank };
      states.push(state);
      return state;
    };

    const a = 'Alice@Example.com';
    const b = 'bob@example.com';
    const aOld = await addOrder('A-old', a, '2026-01-10', 10, 10);
    await addOrder('A-boundary', a, '2026-01-11', 20, 20);
    await addOrder('A first at rank 40', a, '2026-01-12', 30, 40);
    await addOrder('A second at rank 40', a, '2026-01-12', 40, 40);
    const bOld = await addOrder('B-old', b, '2026-01-10', 5, 5);
    const bBoundary = await addOrder('B-boundary', b, '2026-01-11', 15, 15);
    const bNext = await addOrder('B-next', b, '2026-01-12', 25, 25);

    const fillerCount = 64;
    const fillerDate = '2026-01-10';
    const fillerEmail = 'filler@example.com';
    const fillerSource = await createRecord(harness, sources.id, {
      [field.sourceName]: 'Filler source',
      [field.sourceEmail]: fillerEmail,
      [field.sourceOrderDate]: fillerDate,
    });
    const fillerRecords = createRecordsOkResponseSchema.parse(
      await request(harness, '/tables/createRecords', 'POST', {
        tableId: orders.id,
        records: Array.from({ length: fillerCount }, (_, index) => ({
          fields: {
            [field.orderName]: `Unrelated ${index}`,
            [field.amount]: 100,
            [field.rank]: 100,
            [field.sourceLink]: { id: fillerSource.id },
          },
        })),
      })
    ).data.records;
    for (const record of fillerRecords) {
      states.push({
        id: record.id,
        sourceId: fillerSource.id,
        rawEmail: fillerEmail,
        date: fillerDate,
        amount: 100,
        rank: 100,
      });
    }

    const assertOracle = async () => {
      const expected = oracleFor(states);
      const rows = await readStoredRows(harness, orders.id, [
        field.emailLookup,
        field.orderDateLookup,
        field.normalizedKey,
        field.normalizedDay,
        field.nextAmount,
        field.nextAmountFormula,
        field.futureTotal,
        field.futureTotalFormula,
      ]);
      expect(rows).toHaveLength(states.length);
      for (const row of rows) {
        const want = expected.get(row.id);
        if (!want) throw new Error(`Unexpected persisted order ${row.id}`);
        expect(scalarCell(row.cells[field.emailLookup])).toBe(want.rawEmail);
        expect(dateCell(row.cells[field.orderDateLookup])).toBe(want.date);
        expect(scalarCell(row.cells[field.normalizedKey])).toBe(want.customerKey);
        expect(dateCell(row.cells[field.normalizedDay])).toBe(want.date);
        expect(optionalNumberCell(row.cells[field.nextAmount]), `Lookup on ${row.id}`).toBe(
          want.nextAmount
        );
        expect(optionalNumberCell(row.cells[field.nextAmountFormula])).toBe(want.nextAmount ?? 0);
        expect(optionalNumberCell(row.cells[field.futureTotal])).toBe(want.total);
        expect(optionalNumberCell(row.cells[field.futureTotalFormula])).toBe(want.total * 2);
      }
    };

    // Drain fixture creation before measuring mutation work.
    await drain(harness);
    await assertOracle();
    const assertUnrelated = process.env.COMPUTED_DATABASE_URL
      ? await addUnrelatedOrders(harness, orders.id, fillerRecords[0].id)
      : undefined;

    const mutateAndSettle = async <T>(label: string, mutate: () => Promise<T>) => {
      harness.testContainer.clearLogs();
      const started = performance.now();
      const result = await mutate();
      const { rounds, processedTasks } = await drain(harness, 50, fillerCount);
      const elapsedMs = performance.now() - started;
      const dirtyRows = dirtyWorkTotal(harness);
      console.info(
        `[computed-conditional-orders] ${label}: ${rounds} rounds, ${processedTasks} tasks, ${dirtyRows} dirty rows, ${elapsedMs.toFixed(1)}ms to settle`
      );
      await assertOracle();
      await assertUnrelated?.();
      // Count all stages, including repeated visits to the same rows.
      expect(dirtyRows, `${label} did not record work`).toBeGreaterThan(0);
      expect(dirtyRows, `${label} total dirty rows`).toBeLessThan(fillerCount);
      expect(elapsedMs, `${label} settlement safety limit`).toBeLessThan(20_000);
      return { result, processedTasks };
    };

    const { result: moving } = await mutateAndSettle('create', () =>
      addOrder('Moving order', a, '2026-01-13', 50, 50)
    );

    // Y7327: a source edit can evaluate a key without changing its stored value.
    // Compare the committed ledger across mutations, including a failed attempt.
    const keyCost = async () => {
      const { rows } = await sql<{ computed: number; changed: number; missing: number }>`
        select coalesce(sum((cost->>'computed')::int), 0)::int as computed,
          coalesce(sum((cost->>'changed')::int), 0)::int as changed,
          count(*) filter (where cost->>'changed' is null)::int as missing
        from computed_update_run_history h,
          jsonb_array_elements(h.steps) step, jsonb_array_elements(step->'cost') cost
        where h.base_id = ${harness.baseId} and step->>'tableId' = ${orders.id}
          and cost->>'fieldId' = ${field.normalizedKey}
      `.execute(harness.testContainer.db);
      return rows[0];
    };
    const baseline = await keyCost();
    await mutateAndSettle('unchanged normalized key', async () => {
      aOld.rawEmail = 'alice@example.com';
      await updateRecord(harness, sources.id, aOld.sourceId, {
        [field.sourceEmail]: aOld.rawEmail,
      });
    });

    const normalized = await keyCost();
    expect(normalized.computed).toBeGreaterThan(baseline.computed);
    expect(normalized.changed).toBe(baseline.changed);
    expect(normalized.missing).toBe(baseline.missing);

    const { processedTasks: migrationTasks } = await mutateAndSettle(
      'email group A to B',
      async () => {
        moving.rawEmail = b;
        await updateRecord(harness, sources.id, moving.sourceId, { [field.sourceEmail]: b });
      }
    );
    expect(
      migrationTasks,
      'the lookup and formula chain must execute across worker stages'
    ).toBeGreaterThan(1);

    const migrated = await keyCost();
    expect(migrated.changed - normalized.changed).toBe(1);
    expect(migrated.missing).toBe(normalized.missing);

    await mutateAndSettle('date boundary', async () => {
      moving.date = bBoundary.date;
      await updateRecord(harness, sources.id, moving.sourceId, {
        [field.sourceOrderDate]: moving.date,
      });
    });

    const selectedAmount = async () => {
      const rows = await readStoredRows(harness, orders.id, [field.nextAmountFormula]);
      const oldest = rows.find((row) => row.id === bOld.id);
      return optionalNumberCell(oldest?.cells[field.nextAmountFormula]);
    };
    expect(await selectedAmount()).toBe(moving.amount);
    await mutateAndSettle('sort-only edit', async () => {
      bNext.rank = 60;
      await updateRecord(harness, orders.id, bNext.id, { [field.rank]: bNext.rank });
    });
    expect(await selectedAmount()).toBe(bNext.amount);

    await mutateAndSettle('interleaved group and date edits', async () => {
      moving.rawEmail = a;
      bNext.date = bBoundary.date;
      const changeEmail = () =>
        updateRecord(harness, sources.id, moving.sourceId, { [field.sourceEmail]: a });
      const changeDate = () =>
        updateRecord(harness, sources.id, bNext.sourceId, { [field.sourceOrderDate]: bNext.date });
      // Real PG overlaps independent writes. PGlite has a single connection.
      if (process.env.COMPUTED_DATABASE_URL) {
        await Promise.all([changeEmail(), changeDate()]);
      } else {
        await changeEmail();
        await changeDate();
      }
    });

    const beforeRetry = await keyCost();
    await mutateAndSettle('same order edited during retry', async () => {
      const { db, container } = harness.testContainer;
      const worker = container.resolve<ComputedUpdateWorker>(
        v2RecordRepositoryPostgresTokens.computedUpdateWorker
      );
      const outbox = container.resolve<IComputedUpdateOutbox>(
        v2RecordRepositoryPostgresTokens.computedUpdateOutbox
      );
      const nextTask = async () => {
        const pending = await sql<{ id: string }>`select id from computed_update_outbox
          where base_id = ${harness.baseId} and status = 'pending' order by created_at, id limit 1`.execute(
          db
        );
        if (!pending.rows.length) throw new Error('Expected a pending order stage');
        return { taskId: pending.rows[0].id, workerId: 'order-retry' };
      };
      moving.rawEmail = b;
      await updateRecord(harness, sources.id, moving.sourceId, { [field.sourceEmail]: b });
      // Fail after the real UPDATE and history INSERT, while both can still roll back.
      const complete = outbox.markDone.bind(outbox);
      let interrupted: string | undefined;
      const completion = vi
        .spyOn(outbox, 'markDone')
        .mockImplementation(async (task, ctx, opts) => {
          const result = await complete(task, ctx, opts);
          const steps = opts?.runHistoryPlan?.steps;
          if (
            !interrupted &&
            result.isOk() &&
            result.value &&
            Array.isArray(steps) &&
            steps.some((step) =>
              step.cost?.some(
                (item: { fieldId: string; changed: number }) =>
                  item.fieldId === field.normalizedKey && item.changed === 1
              )
            )
          ) {
            interrupted = typeof task === 'string' ? task : task.id;
            return err(
              domainError.infrastructure({ message: 'transient interruption after writeback' })
            );
          }
          return result;
        });
      let key: unknown;
      try {
        for (let stage = 0; stage < 8 && key !== b; stage++) {
          const pending = await nextTask();
          const result = await worker.runTaskById({ ...pending, yieldAfterTask: true });
          if (result.isErr()) throw new Error(result.error.message);
          const rows = await readStoredRows(harness, orders.id, [field.normalizedKey]);
          key = scalarCell(rows.find((row) => row.id === moving.id)?.cells[field.normalizedKey]);
          if (pending.taskId === interrupted && !result.value) {
            expect(key).toBe(a.toLowerCase());
            expect((await keyCost()).changed).toBe(beforeRetry.changed);
            expect((await nextTask()).taskId).toBe(interrupted);
          }
        }
      } finally {
        completion.mockRestore();
      }
      expect(interrupted).toBeDefined();
      expect(key).toBe(b);
      const retried = await sql<{
        attempts: number;
      }>`select attempts from computed_update_run_history
        where task_id = ${interrupted}`.execute(db);
      expect(retried.rows).toEqual([{ attempts: 1 }]);
      const task = (await outbox.claimById(await nextTask()))._unsafeUnwrap();
      if (!task) throw new Error('Missing conditional retry task');
      expect(
        (
          await outbox.markFailed(task, 'transient interruption', undefined, { retryable: true })
        )._unsafeUnwrap()
      ).toBe(true);
      moving.date = '2026-01-13';
      await updateRecord(harness, sources.id, moving.sourceId, {
        [field.sourceOrderDate]: moving.date,
      });
    });

    const afterRetry = await keyCost();
    expect(afterRetry.changed - beforeRetry.changed).toBe(1);
    expect(afterRetry.missing).toBe(beforeRetry.missing);

    await mutateAndSettle('delete', async () => {
      await deleteRecord(harness, orders.id, moving.id);
      states.splice(states.indexOf(moving), 1);
    });
  }, 120_000);
});
