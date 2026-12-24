/* eslint-disable @typescript-eslint/naming-convention */
/**
 * T8854: conditional (filter) updates and deletes commit in bounded pages or
 * chunks instead of one transaction over every match, and each page waits at
 * most the write budget for a row lock. A page that fails stops the write;
 * pages already committed stay committed and the error reports their count.
 */
import {
  domainError,
  err,
  FieldId,
  FieldOperationKind,
  isRecordsBatchUpdatedEvent,
  ok,
  v2CoreTokens,
  type IFieldOperationPlugin,
  type ITableRecordRepository,
  type ITableSchemaCoordination,
} from '@teable/v2-core';
import { CompiledQuery, sql } from 'kysely';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';
import { executeRedo, executeUndo } from './undo-redo/shared/undoRedoE2eTestKit';

const SELECTOR_UPDATE_BATCH_SIZE = 1_000;
const DELETE_CHUNK_SIZE = 1_000;
const LOCK_BUDGET_MS = 5_000;

const isPgliteConnection = () => {
  const connectionString =
    process.env.TEABLE_V2_TEST_DATABASE_URL ??
    process.env.PRISMA_DATABASE_URL ??
    process.env.DATABASE_URL;
  return connectionString?.startsWith('pglite://') || connectionString === 'memory://';
};

const createStatusTable = async (ctx: SharedTestContext, name: string) => {
  const table = await ctx.createTable({
    baseId: ctx.baseId,
    name: `${name} ${Date.now()}`,
    fields: [
      { type: 'singleLineText', name: 'Title', isPrimary: true },
      { type: 'singleLineText', name: 'Status' },
    ],
    views: [{ type: 'grid' }],
  });
  const titleId = table.fields.find((field) => field.isPrimary)!.id;
  const statusId = table.fields.find((field) => field.name === 'Status')!.id;
  const tableMeta = await ctx.testContainer.db
    .selectFrom('table_meta')
    .select('db_table_name')
    .where('id', '=', table.id)
    .executeTakeFirstOrThrow();
  const statusMeta = await ctx.testContainer.db
    .selectFrom('field')
    .select('db_field_name')
    .where('id', '=', statusId)
    .executeTakeFirstOrThrow();
  return {
    table,
    titleId,
    statusId,
    dbTableName: tableMeta.db_table_name,
    statusColumn: statusMeta.db_field_name,
  };
};

type StatusTable = Awaited<ReturnType<typeof createStatusTable>>;

const seedRows = async (
  ctx: SharedTestContext,
  target: StatusTable,
  count: number,
  status: string
): Promise<string[]> => {
  const ids: string[] = [];
  for (let offset = 0; offset < count; offset += 1_000) {
    const size = Math.min(1_000, count - offset);
    const created = await ctx.createRecords(
      target.table.id,
      Array.from({ length: size }, (_, index) => ({
        fields: { [target.titleId]: `${status}-${offset + index}`, [target.statusId]: status },
      }))
    );
    ids.push(...created.map((record) => record.id));
  }
  return ids;
};

const countByStatus = async (ctx: SharedTestContext, target: StatusTable, status: string) => {
  const result = await sql<{ total: string }>`
    SELECT count(*)::text AS total FROM ${sql.table(target.dbTableName)}
    WHERE ${sql.ref(target.statusColumn)} = ${status}
  `.execute(ctx.testContainer.db);
  return Number(result.rows[0]!.total);
};

const statusFilter = (target: StatusTable, value: string) => ({
  fieldId: target.statusId,
  operator: 'is',
  value,
});

/** The update page events published for the table since `eventsBefore`. */
const updatePageEvents = (ctx: SharedTestContext, target: StatusTable, eventsBefore: number) =>
  ctx.testContainer.eventBus
    .events()
    .slice(eventsBefore)
    .filter(isRecordsBatchUpdatedEvent)
    .filter((event) => event.tableId.toString() === target.table.id);

const chunk = (
  operationId: string | undefined,
  position: { totalRecordCount: number; totalChunkCount: number; chunkIndex: number }
) => ({ operationId, groupId: operationId, ...position, scope: 'chunk' });

const postJson = (url: string, method: 'POST' | 'DELETE', body: unknown) =>
  fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Holds a row lock on another connection until `release` is called. */
const holdRowLock = async (ctx: SharedTestContext, target: StatusTable, recordId: string) => {
  const db = ctx.testContainer.db;
  const lockRow = sql`
    SELECT 1 FROM ${sql.table(target.dbTableName)} WHERE __id = ${recordId} FOR UPDATE
  `.compile(db);
  let signalLocked!: () => void;
  const locked = new Promise<void>((resolve) => (signalLocked = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const holder = db.connection().execute(async (connection) => {
    await connection.executeQuery(CompiledQuery.raw('BEGIN'));
    await connection.executeQuery(lockRow);
    signalLocked();
    await released;
    await connection.executeQuery(CompiledQuery.raw('ROLLBACK'));
  });
  await locked;
  return {
    release: async () => {
      release();
      await holder;
    },
  };
};

describe('T8854 conditional record writes in bounded batches (e2e)', () => {
  let ctx: SharedTestContext;

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  });

  it('updates every match across selector pages, including pages of unchanged rows', async () => {
    const target = await createStatusTable(ctx, 'Conditional Update Pages');
    const matched = SELECTOR_UPDATE_BATCH_SIZE * 2 + 350;
    await seedRows(ctx, target, matched, 'Open');
    await seedRows(ctx, target, 5, 'Keep');

    const eventsBefore = ctx.testContainer.eventBus.events().length;
    const first = await ctx.updateRecords({
      tableId: target.table.id,
      fields: { [target.statusId]: 'Done' },
      filter: statusFilter(target, 'Open'),
    });
    expect(first.updatedCount).toBe(matched);
    expect(await countByStatus(ctx, target, 'Done')).toBe(matched);
    expect(await countByStatus(ctx, target, 'Keep')).toBe(5);

    // Every page reports what was known when it committed: the rows matched so
    // far, and one more page while rows still matched after it. All pages share
    // the update's operation id; only the last page is the last chunk.
    const pageEvents = updatePageEvents(ctx, target, eventsBefore);
    expect(pageEvents.map((event) => event.updates.length)).toEqual([1_000, 1_000, 350]);
    const operationId = pageEvents[0]?.orchestration?.operationId;
    expect(operationId).toEqual(expect.any(String));
    expect(pageEvents.map((event) => event.orchestration)).toEqual([
      chunk(operationId, { totalRecordCount: 1_000, totalChunkCount: 2, chunkIndex: 0 }),
      chunk(operationId, { totalRecordCount: 2_000, totalChunkCount: 3, chunkIndex: 1 }),
      chunk(operationId, { totalRecordCount: 2_350, totalChunkCount: 3, chunkIndex: 2 }),
    ]);

    // Every page matches only rows that already hold the value: the cursor must
    // still advance past them and finish.
    const repeat = await ctx.updateRecords({
      tableId: target.table.id,
      fields: { [target.statusId]: 'Done' },
      filter: statusFilter(target, 'Done'),
    });
    expect(repeat.updatedCount).toBe(0);
  });

  it('marks a full last page as the last chunk', async () => {
    const target = await createStatusTable(ctx, 'Conditional Update Exact Pages');
    await seedRows(ctx, target, SELECTOR_UPDATE_BATCH_SIZE * 2, 'Open');

    const eventsBefore = ctx.testContainer.eventBus.events().length;
    const result = await ctx.updateRecords({
      tableId: target.table.id,
      fields: { [target.statusId]: 'Done' },
      filter: statusFilter(target, 'Open'),
    });
    expect(result.updatedCount).toBe(SELECTOR_UPDATE_BATCH_SIZE * 2);

    // The second page is full, but no row matches after it: it is the last chunk,
    // so clients refresh after it instead of waiting for a page that never comes.
    const pageEvents = updatePageEvents(ctx, target, eventsBefore);
    const operationId = pageEvents[0]?.orchestration?.operationId;
    expect(pageEvents.map((event) => event.orchestration)).toEqual([
      chunk(operationId, { totalRecordCount: 1_000, totalChunkCount: 2, chunkIndex: 0 }),
      chunk(operationId, { totalRecordCount: 2_000, totalChunkCount: 2, chunkIndex: 1 }),
    ]);
  });

  it('creates a typecast select option once when a conditional update spans pages', async () => {
    const target = await createStatusTable(ctx, 'Conditional Update Typecast Pages');
    const matched = SELECTOR_UPDATE_BATCH_SIZE + 200;
    await seedRows(ctx, target, matched, 'Open');
    await ctx.createField({
      baseId: ctx.baseId,
      tableId: target.table.id,
      field: {
        type: 'singleSelect',
        name: 'Stage',
        options: { choices: [{ name: 'Draft' }] },
      },
    });
    const withStage = await ctx.getTableById(target.table.id);
    const stageId = withStage.fields.find((field) => field.name === 'Stage')!.id;

    const result = await ctx.updateRecords({
      tableId: target.table.id,
      fields: { [stageId]: 'Shipped' },
      filter: statusFilter(target, 'Open'),
      typecast: true,
    });
    expect(result.updatedCount).toBe(matched);

    const after = await ctx.getTableById(target.table.id);
    const stage = after.fields.find((field) => field.id === stageId) as unknown as {
      options: { choices: Array<{ name: string }> };
    };
    expect(stage.options.choices.map((choice) => choice.name).sort()).toEqual(['Draft', 'Shipped']);
  });

  it('deletes matches beyond one chunk and reports every deleted id', async () => {
    const target = await createStatusTable(ctx, 'Conditional Delete Chunks');
    const removeIds = await seedRows(ctx, target, DELETE_CHUNK_SIZE * 2 + 50, 'remove');
    await seedRows(ctx, target, 3, 'keep');

    const response = await postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
      tableId: target.table.id,
      filter: statusFilter(target, 'remove'),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      data: {
        deletedCount: number;
        deletedRecordIds: string[];
        events: Array<{ name: string }>;
      };
    };
    expect(body.data.deletedCount).toBe(removeIds.length);
    expect([...body.data.deletedRecordIds].sort()).toEqual([...removeIds].sort());
    // Like a delete in one transaction, the response lists the batches' events.
    expect(body.data.events.length).toBeGreaterThanOrEqual(3);
    expect(new Set(body.data.events.map((event) => event.name))).toEqual(
      new Set(['RecordsDeleted'])
    );
    expect(await countByStatus(ctx, target, 'remove')).toBe(0);
    expect(await countByStatus(ctx, target, 'keep')).toBe(3);
  });

  describe('T9024: persisted v1 record ids', () => {
    const legacyIds = ["rec-imported_o'brien", 'legacy.imported-2', 'rec-imported-3'];

    const seedRestored = async (target: StatusTable, regularCount = 1) => {
      const ids = await seedRows(ctx, target, legacyIds.length + regularCount, 'Open');
      await ctx.drainOutbox();
      // Emulate an archive that retained its row ids. All later writes use the public API.
      for (const [index, id] of legacyIds.entries()) {
        // Include the final page when a write spans multiple transactions.
        const rowIndex = index === legacyIds.length - 1 ? ids.length - 1 : index;
        await sql`
          UPDATE ${sql.table(target.dbTableName)}
          SET __id = ${id}
          WHERE __id = ${ids[rowIndex]}
        `.execute(ctx.testContainer.db);
        ids[rowIndex] = id;
      }
      return ids;
    };

    const storedColumn = async (fieldId: string) => {
      const field = await ctx.testContainer.db
        .selectFrom('field')
        .select('db_field_name')
        .where('id', '=', fieldId)
        .executeTakeFirstOrThrow();
      return field.db_field_name;
    };

    const markDone = (target: StatusTable) =>
      ctx.updateRecords({
        tableId: target.table.id,
        fields: { [target.statusId]: 'Done' },
        filter: statusFilter(target, 'Open'),
      });

    it.each([1, SELECTOR_UPDATE_BATCH_SIZE])(
      'reports, undoes and redoes changes with %i regular rows',
      async (regularCount) => {
        const target = await createStatusTable(ctx, 'Mixed restored ids');
        const ids = await seedRestored(target, regularCount);
        const eventsBefore = ctx.testContainer.eventBus.events().length;
        const result = await markDone(target);
        expect(await countByStatus(ctx, target, 'Done')).toBe(ids.length);
        expect(result.updatedCount).toBe(ids.length);
        const updatedIds = updatePageEvents(ctx, target, eventsBefore).flatMap((event) =>
          event.updates.map((update) => update.recordId)
        );
        expect(updatedIds.sort()).toEqual([...ids].sort());
        await executeUndo(ctx, target.table.id);
        expect(await countByStatus(ctx, target, 'Open')).toBe(ids.length);
        await executeRedo(ctx, target.table.id);
        expect(await countByStatus(ctx, target, 'Done')).toBe(ids.length);
      }
    );

    it('keeps an earlier edit intact when undoing a filter matching only restored ids', async () => {
      const target = await createStatusTable(ctx, 'Restored ids only');
      const ids = await seedRestored(target, 0);
      const [unrelated] = await seedRows(ctx, target, 1, 'Draft');
      await ctx.updateRecord(target.table.id, unrelated!, { [target.statusId]: 'Approved' });

      const result = await markDone(target);
      expect(await countByStatus(ctx, target, 'Done')).toBe(ids.length);
      expect(result.updatedCount).toBe(ids.length);
      await executeUndo(ctx, target.table.id);
      expect(await countByStatus(ctx, target, 'Approved')).toBe(1);
      expect(await countByStatus(ctx, target, 'Open')).toBe(ids.length);
      expect(await countByStatus(ctx, target, 'Done')).toBe(0);
    });

    it('recalculates the stored formula for every changed row', async () => {
      const target = await createStatusTable(ctx, 'Restored formula');
      const ids = await seedRestored(target);
      const table = await ctx.createField({
        baseId: ctx.baseId,
        tableId: target.table.id,
        field: {
          type: 'formula',
          name: 'Echo',
          options: { expression: `UPPER({${target.statusId}})` },
        },
      });
      const formulaId = table.fields.find((field) => field.name === 'Echo')!.id;
      const column = await storedColumn(formulaId);
      const stored = async () => {
        await ctx.drainOutbox(20);
        const rows = await sql<{ echo: string }>`
          SELECT ${sql.ref(column)} AS echo FROM ${sql.table(target.dbTableName)}
        `.execute(ctx.testContainer.db);
        return rows.rows.map((row) => row.echo);
      };
      expect(await stored()).toEqual(ids.map(() => 'OPEN'));
      await markDone(target);
      expect(await countByStatus(ctx, target, 'Done')).toBe(ids.length);
      expect(await stored()).toEqual(ids.map(() => 'DONE'));
      await executeUndo(ctx, target.table.id);
      expect(await stored()).toEqual(ids.map(() => 'OPEN'));
      await executeRedo(ctx, target.table.id);
      expect(await stored()).toEqual(ids.map(() => 'DONE'));
    });

    const createLinkedRows = async () => {
      const child = await createStatusTable(ctx, 'Restored children');
      const parent = await createStatusTable(ctx, 'Parents');
      const childrenId = FieldId.generate()._unsafeUnwrap().toString();
      const amountId = FieldId.generate()._unsafeUnwrap().toString();
      const parentId = FieldId.generate()._unsafeUnwrap().toString();
      const lookupId = FieldId.generate()._unsafeUnwrap().toString();
      const totalId = FieldId.generate()._unsafeUnwrap().toString();
      const childTable = { baseId: ctx.baseId, tableId: child.table.id };
      const parentTable = { baseId: ctx.baseId, tableId: parent.table.id };
      await ctx.createField({
        ...childTable,
        field: { type: 'number', id: amountId, name: 'Amount' },
      });
      await ctx.createField({
        ...childTable,
        field: {
          type: 'link',
          id: parentId,
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parent.table.id,
            lookupFieldId: parent.titleId,
            symmetricFieldId: childrenId,
            isOneWay: false,
          },
        },
      });
      const config = {
        linkFieldId: childrenId,
        foreignTableId: child.table.id,
        lookupFieldId: amountId,
      };
      await ctx.createField({
        ...parentTable,
        field: { type: 'lookup', id: lookupId, name: 'Amounts', options: config },
      });
      await ctx.createField({
        ...parentTable,
        field: {
          type: 'rollup',
          id: totalId,
          name: 'Total',
          options: { expression: 'sum({values})' },
          config,
        },
      });

      // Pair distinct ids so a swapped source and target cannot pass the link checks.
      const ids = await seedRestored(child);
      const parents = (await seedRestored(parent)).reverse();
      for (const [index, id] of parents.entries()) {
        await ctx.updateRecords({
          tableId: child.table.id,
          fields: { [amountId]: 1, [parentId]: { id } },
          filter: { fieldId: child.titleId, operator: 'is', value: `Open-${index}` },
        });
      }
      const lookup = await storedColumn(lookupId);
      const total = await storedColumn(totalId);
      const children = await storedColumn(childrenId);
      const expectRelatedRows = async (state: number | 'clear' | 'delete') => {
        await ctx.drainOutbox(20);
        const amount = typeof state === 'number' ? state : null;
        const childRows = await ctx.listRecords(child.table.id);
        const links = new Map(
          childRows.map((row) => [
            row.id,
            (row.fields[parentId] as { id: string } | null)?.id ?? null,
          ])
        );
        expect(links).toEqual(
          state === 'delete'
            ? new Map()
            : new Map(ids.map((id, index) => [id, amount == null ? null : parents[index]]))
        );
        const result = await sql<{
          id: string;
          links: { id: string }[] | null;
          amounts: number[] | null;
          total: number;
        }>`
          SELECT __id AS id, ${sql.ref(children)} AS links,
                 ${sql.ref(lookup)} AS amounts, ${sql.ref(total)} AS total
          FROM ${sql.table(parent.dbTableName)}
        `.execute(ctx.testContainer.db);
        const byId = new Map(result.rows.map((row) => [row.id, row]));
        expect(new Set(byId.keys())).toEqual(new Set(parents));
        for (const [index, id] of parents.entries()) {
          const row = byId.get(id)!;
          expect(row.links?.map((item) => item.id) ?? []).toEqual(
            amount == null ? [] : [ids[index]]
          );
          expect(row.amounts ?? []).toEqual(amount == null ? [] : [amount]);
          expect(row.total).toBe(amount ?? 0);
        }
      };
      await expectRelatedRows(1);
      return { child, ids, amountId, parentId, expectRelatedRows };
    };

    it('refreshes the stored lookup and rollup of each related parent', async () => {
      const { child, amountId, expectRelatedRows } = await createLinkedRows();
      await ctx.updateRecords({
        tableId: child.table.id,
        fields: { [amountId]: 5 },
        filter: statusFilter(child, 'Open'),
      });
      await expectRelatedRows(5);
      await executeUndo(ctx, child.table.id);
      await expectRelatedRows(1);
      await executeRedo(ctx, child.table.id);
      await expectRelatedRows(5);
    });

    it.each(['clear', 'delete'] as const)(
      'replays a conditional %s with restored ids on both sides of a link',
      async (action) => {
        const { child, ids, parentId, expectRelatedRows } = await createLinkedRows();
        const selector = { tableId: child.table.id, filter: statusFilter(child, 'Open') };
        if (action === 'clear') {
          const result = await ctx.updateRecords({ ...selector, fields: { [parentId]: null } });
          expect(result.updatedCount).toBe(ids.length);
        } else {
          const response = await postJson(
            `${ctx.baseUrl}/tables/deleteRecords`,
            'DELETE',
            selector
          );
          expect(response.status).toBe(200);
          expect(await countByStatus(ctx, child, 'Open')).toBe(0);
        }
        await expectRelatedRows(action);
        await executeUndo(ctx, child.table.id);
        expect(await countByStatus(ctx, child, 'Open')).toBe(ids.length);
        await expectRelatedRows(1);
        await executeRedo(ctx, child.table.id);
        await expectRelatedRows(action);
      }
    );

    it.each([1, DELETE_CHUNK_SIZE])(
      'deletes, undoes and redoes matches with %i regular rows',
      async (regularCount) => {
        const target = await createStatusTable(ctx, 'Delete restored rows');
        const ids = await seedRestored(target, regularCount);
        const response = await postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
          tableId: target.table.id,
          filter: statusFilter(target, 'Open'),
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as { data: { deletedRecordIds: string[] } };
        expect([...body.data.deletedRecordIds].sort()).toEqual([...ids].sort());
        expect(await countByStatus(ctx, target, 'Open')).toBe(0);
        await executeUndo(ctx, target.table.id);
        const rows = await sql<{ id: string }>`
          SELECT __id AS id FROM ${sql.table(target.dbTableName)}
        `.execute(ctx.testContainer.db);
        expect(rows.rows.map((row) => row.id).sort()).toEqual([...ids].sort());
        expect(await countByStatus(ctx, target, 'Open')).toBe(ids.length);
        await executeRedo(ctx, target.table.id);
        expect(await countByStatus(ctx, target, 'Open')).toBe(0);
      }
    );
  });
});

describe.skipIf(isPgliteConnection())(
  'T8854 conditional record writes under the lock budget (e2e, postgres)',
  () => {
    let ctx: SharedTestContext;

    beforeAll(async () => {
      ctx = await getSharedTestContext({ dbMode: 'postgres' });
      expect(ctx.testContainer.connectionString).toMatch(/^postgres(?:ql)?:\/\//);
    }, 120_000);

    /**
     * A table with a one-way self link that every row leaves empty, and a filter on that
     * link with 65,000 values. The filter fits in a statement, but binding each id of a
     * batch as its own parameter on top of it exceeds PostgreSQL's 65,535 parameters.
     */
    const createLargeLinkFilter = async (name: string) => {
      const target = await createStatusTable(ctx, name);
      await ctx.createField({
        baseId: ctx.baseId,
        tableId: target.table.id,
        field: {
          type: 'link',
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: target.table.id,
            lookupFieldId: target.titleId,
            isOneWay: true,
          },
        },
      });
      const table = await ctx.getTableById(target.table.id);
      const parentId = table.fields.find(({ name }) => name === 'Parent')!.id;
      const value = Array.from(
        { length: 65_000 },
        (_, index) => `rec${String(index).padStart(16, '0')}`
      );
      return { target, filter: { fieldId: parentId, operator: 'isNoneOf' as const, value } };
    };

    it('keeps a filter update with a large link filter within the PostgreSQL bind limit', async () => {
      const { target, filter } = await createLargeLinkFilter('Large link filter update');
      await seedRows(ctx, target, SELECTOR_UPDATE_BATCH_SIZE, 'Open');

      const result = await ctx.updateRecords({
        tableId: target.table.id,
        fields: { [target.statusId]: 'Done' },
        filter,
      });
      expect(result.updatedCount).toBe(SELECTOR_UPDATE_BATCH_SIZE);
      expect(await countByStatus(ctx, target, 'Done')).toBe(SELECTOR_UPDATE_BATCH_SIZE);
    });

    it('keeps a batched filter delete with a large link filter within the PostgreSQL bind limit', async () => {
      const { target, filter } = await createLargeLinkFilter('Large link filter delete');
      // One row more than a batch, so the delete commits in batches.
      await seedRows(ctx, target, DELETE_CHUNK_SIZE + 1, 'Open');

      const response = await postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
        tableId: target.table.id,
        filter,
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: { deletedCount: number } };
      expect(body.data.deletedCount).toBe(DELETE_CHUNK_SIZE + 1);
      expect(await countByStatus(ctx, target, 'Open')).toBe(0);
    });

    it('stops a conditional update at a locked page and reports the committed count', async () => {
      const target = await createStatusTable(ctx, 'Conditional Update Lock Budget');
      await seedRows(ctx, target, SELECTOR_UPDATE_BATCH_SIZE + 500, 'Open');
      const ordered = await sql<{ id: string }>`
        SELECT __id AS id FROM ${sql.table(target.dbTableName)} ORDER BY __id
      `.execute(ctx.testContainer.db);
      // A row in the second page: the first page commits before the lock is reached.
      const lock = await holdRowLock(
        ctx,
        target,
        ordered.rows[SELECTOR_UPDATE_BATCH_SIZE + 100]!.id
      );

      const startedAt = Date.now();
      let response: Response;
      try {
        response = await postJson(`${ctx.baseUrl}/tables/updateRecords`, 'POST', {
          tableId: target.table.id,
          fields: { [target.statusId]: 'Done' },
          filter: statusFilter(target, 'Open'),
        });
      } finally {
        await lock.release();
      }
      const elapsedMs = Date.now() - startedAt;

      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        ok: boolean;
        error: { code: string; details?: Record<string, unknown> };
      };
      expect(body.error.code).toBe('db.lock_timeout');
      expect(body.error.details?.updatedCount).toBe(SELECTOR_UPDATE_BATCH_SIZE);
      expect(elapsedMs).toBeGreaterThanOrEqual(LOCK_BUDGET_MS - 500);
      expect(elapsedMs).toBeLessThan(LOCK_BUDGET_MS + 10_000);
      expect(await countByStatus(ctx, target, 'Done')).toBe(SELECTOR_UPDATE_BATCH_SIZE);

      // The committed page still got its undo entry.
      await executeUndo(ctx, target.table.id);
      expect(await countByStatus(ctx, target, 'Done')).toBe(0);
      expect(await countByStatus(ctx, target, 'Open')).toBe(SELECTOR_UPDATE_BATCH_SIZE + 500);
    });

    it('reports a lock wait in incoming link cleanup as a lock timeout', async () => {
      const parent = await createStatusTable(ctx, 'Conditional Delete Link Parent');
      const child = await createStatusTable(ctx, 'Conditional Delete Link Child');
      const [parentId] = await seedRows(ctx, parent, 1, 'remove');
      await ctx.createField({
        baseId: ctx.baseId,
        tableId: child.table.id,
        field: {
          type: 'link',
          name: 'Parent',
          options: {
            relationship: 'manyOne',
            foreignTableId: parent.table.id,
            lookupFieldId: parent.titleId,
            isOneWay: true,
          },
        },
      });
      const childWithLink = await ctx.getTableById(child.table.id);
      const parentLinkId = childWithLink.fields.find((field) => field.name === 'Parent')!.id;
      const linkedChild = await ctx.createRecord(child.table.id, {
        [child.titleId]: 'linked',
        [parentLinkId]: { id: parentId },
      });
      // Deleting the parent clears the child's link; that row is held elsewhere.
      const lock = await holdRowLock(ctx, child, linkedChild.id);

      let response: Response;
      try {
        response = await postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
          tableId: parent.table.id,
          filter: statusFilter(parent, 'remove'),
        });
      } finally {
        await lock.release();
      }

      expect(response.status).toBe(409);
      const body = (await response.json()) as { ok: boolean; error: { code: string } };
      expect(body.error.code).toBe('db.lock_timeout');
      expect(await countByStatus(ctx, parent, 'remove')).toBe(1);
    });

    // More rows than one write may change (20,000 by default): all of them, or the pages
    // committed before the second window read failed.
    it.each([
      { matched: 20_001, failSecondWindow: false, committed: 20_001 },
      { matched: 50_031, failSecondWindow: true, committed: 50_000 },
    ])(
      'undoes and redoes $committed rows of a filter update as one step (second window fails: $failSecondWindow)',
      async ({ matched, failSecondWindow, committed }) => {
        const target = await createStatusTable(ctx, 'Large conditional update undo');
        const db = ctx.testContainer.db;
        await sql`
          INSERT INTO ${sql.table(target.dbTableName)}
            ("__id", "__created_by", "__version", ${sql.id(target.statusColumn)})
          SELECT 'rec' || lpad(n::text, 16, '0'), 'system', 1, 'Open'
          FROM generate_series(1, ${matched}::int) AS n
        `.execute(db);

        const repo = ctx.testContainer.container.resolve<ITableRecordRepository>(
          v2CoreTokens.tableRecordRepository
        );
        const readWindow = repo.findMatchingRecordIds!.bind(repo);
        const hook = vi
          .spyOn(repo, 'findMatchingRecordIds')
          .mockImplementation(async (context, table, spec, window) => {
            if (failSecondWindow && window.afterRecordId) {
              return err(
                domainError.infrastructure({
                  code: 'test.window_failed',
                  message: 'Second window failed',
                })
              );
            }
            return readWindow(context, table, spec, window);
          });
        try {
          const response = await postJson(`${ctx.baseUrl}/tables/updateRecords`, 'POST', {
            tableId: target.table.id,
            fields: { [target.statusId]: 'Done' },
            filter: statusFilter(target, 'Open'),
          });
          const body = (await response.json()) as {
            data?: { updatedCount: number };
            error?: { code: string; details?: { updatedCount: number } };
          };
          if (failSecondWindow) {
            expect(response.ok).toBe(false);
            expect(body.error?.code).toBe('test.window_failed');
            expect(body.error?.details?.updatedCount).toBe(committed);
          } else {
            expect(response.ok).toBe(true);
            expect(body.data?.updatedCount).toBe(committed);
          }
        } finally {
          hook.mockRestore();
        }
        expect(await countByStatus(ctx, target, 'Done')).toBe(committed);
        await executeUndo(ctx, target.table.id);
        expect(await countByStatus(ctx, target, 'Open')).toBe(matched);
        await executeRedo(ctx, target.table.id);
        expect(await countByStatus(ctx, target, 'Done')).toBe(committed);
      },
      120_000
    );

    it('keeps a row changed to no longer match while the chunked delete runs', async () => {
      const target = await createStatusTable(ctx, 'Conditional Delete Recheck');
      const removeIds = await seedRows(ctx, target, DELETE_CHUNK_SIZE * 3, 'remove');
      const changedId = removeIds[removeIds.length - 1]!;
      const db = ctx.testContainer.db;
      const tableRef = sql.table(target.dbTableName);

      let signalLocked!: () => void;
      const locked = new Promise<void>((resolve) => (signalLocked = resolve));
      let releaseHolder!: () => void;
      const holderReleased = new Promise<void>((resolve) => (releaseHolder = resolve));
      const holder = db.connection().execute(async (connection) => {
        await connection.executeQuery(CompiledQuery.raw('BEGIN'));
        await connection.executeQuery(
          sql`SELECT 1 FROM ${tableRef} WHERE __id = ${changedId} FOR UPDATE`.compile(db)
        );
        signalLocked();
        await holderReleased;
        await connection.executeQuery(
          sql`UPDATE ${tableRef} SET ${sql.ref(target.statusColumn)} = 'keep' WHERE __id = ${changedId}`.compile(
            db
          )
        );
        await connection.executeQuery(CompiledQuery.raw('COMMIT'));
      });
      await locked;

      const request = postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
        tableId: target.table.id,
        filter: statusFilter(target, 'remove'),
      });
      // The changed row's chunk is waiting on the lock, so its id was read as a match.
      for (let attempt = 0; ; attempt += 1) {
        const waiting = await sql<{ total: string }>`
          SELECT count(*)::text AS total FROM pg_locks WHERE NOT granted
        `.execute(db);
        if (Number(waiting.rows[0]!.total) > 0) break;
        if (attempt > 200) throw new Error('The delete never waited on the held row');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      releaseHolder();
      await holder;
      const response = await request;

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: { deletedCount: number; deletedRecordIds: string[] };
      };
      expect(body.data.deletedCount).toBe(removeIds.length - 1);
      expect(body.data.deletedRecordIds).not.toContain(changedId);
      expect(await countByStatus(ctx, target, 'remove')).toBe(0);
      expect(await countByStatus(ctx, target, 'keep')).toBe(1);
    });

    it('lets a queued field creation finish before the next delete chunk', async () => {
      const target = await createStatusTable(ctx, 'Conditional Delete Yields To Schema');
      await seedRows(ctx, target, DELETE_CHUNK_SIZE * 3, 'remove');
      const tableId = target.table.id;
      const container = ctx.testContainer.container;
      const recordRepository = container.resolve<ITableRecordRepository>(
        v2CoreTokens.tableRecordRepository
      );
      const coordination = container.resolve<ITableSchemaCoordination>(
        v2CoreTokens.tableSchemaCoordination
      );
      const fieldPlugins = container.resolve<IFieldOperationPlugin[]>(
        v2CoreTokens.fieldOperationPlugins
      );

      // The first chunk stays open until the field creation holds its lease.
      const firstChunkGate = Promise.withResolvers<void>();
      const chunkStarts: number[] = [];
      const deleteMany = recordRepository.deleteMany.bind(recordRepository);
      const observeDeletion = vi
        .spyOn(recordRepository, 'deleteMany')
        .mockImplementation(async (...args) => {
          if (args[1].id().toString() !== tableId) return deleteMany(...args);
          chunkStarts.push(performance.now());
          const result = await deleteMany(...args);
          if (chunkStarts.length === 1) await firstChunkGate.promise;
          return result;
        });
      let creationLeased = false;
      const acquire = coordination.acquire.bind(coordination);
      const observeAcquisition = vi
        .spyOn(coordination, 'acquire')
        .mockImplementation(async (...args) => {
          const lease = await acquire(...args);
          if (args[1].includes(tableId) && args[2] === 'exclusive' && lease.isOk()) {
            creationLeased = true;
          }
          return lease;
        });
      // A slow creation: without yielding, the next chunk would start inside it.
      let creationCommittedAt = 0;
      const slowCreation: IFieldOperationPlugin = {
        name: `t8854-slow-create-${tableId}`,
        supports: (operation) => operation === FieldOperationKind.create,
        beforePersist: async ({ table }) => {
          if (table.id().toString() === tableId) {
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
          return ok(undefined);
        },
        afterCommit: async ({ table }) => {
          if (table.id().toString() === tableId) creationCommittedAt = performance.now();
          return ok(undefined);
        },
      };
      fieldPlugins.push(slowCreation);

      try {
        const deletion = postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
          tableId,
          filter: statusFilter(target, 'remove'),
        });
        await vi.waitFor(() => expect(chunkStarts).toHaveLength(1), {
          timeout: 15_000,
          interval: 10,
        });
        const creation = postJson(`${ctx.baseUrl}/tables/createField`, 'POST', {
          baseId: ctx.baseId,
          tableId,
          field: { type: 'singleLineText', name: 'Added during delete' },
        });
        await vi.waitFor(() => expect(creationLeased).toBe(true), {
          timeout: 15_000,
          interval: 10,
        });
        firstChunkGate.resolve();
        const [deleted, created] = await Promise.all([deletion, creation]);

        expect(created.status).toBe(200);
        expect(deleted.status).toBe(200);
        expect(chunkStarts.length).toBeGreaterThanOrEqual(3);
        expect(creationCommittedAt).toBeGreaterThan(0);
        expect(chunkStarts[1]!).toBeGreaterThan(creationCommittedAt);
        expect(await countByStatus(ctx, target, 'remove')).toBe(0);
      } finally {
        firstChunkGate.resolve();
        fieldPlugins.splice(fieldPlugins.indexOf(slowCreation), 1);
        observeDeletion.mockRestore();
        observeAcquisition.mockRestore();
      }
    });

    it('stops a conditional delete at a locked chunk and reports the deleted count', async () => {
      const target = await createStatusTable(ctx, 'Conditional Delete Lock Budget');
      const removeIds = await seedRows(ctx, target, DELETE_CHUNK_SIZE * 3, 'remove');
      // Chunks follow creation order, so the last row is in the last chunk.
      const lock = await holdRowLock(ctx, target, removeIds[removeIds.length - 1]!);

      let response: Response;
      try {
        response = await postJson(`${ctx.baseUrl}/tables/deleteRecords`, 'DELETE', {
          tableId: target.table.id,
          filter: statusFilter(target, 'remove'),
        });
      } finally {
        await lock.release();
      }

      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        ok: boolean;
        error: { code: string; details?: Record<string, unknown> };
      };
      expect(body.error.code).toBe('db.lock_timeout');
      const remaining = await countByStatus(ctx, target, 'remove');
      expect(body.error.details?.deletedCount).toBe(removeIds.length - remaining);
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThan(removeIds.length);

      // One undo restores every committed chunk of the stopped delete.
      await executeUndo(ctx, target.table.id);
      expect(await countByStatus(ctx, target, 'remove')).toBe(removeIds.length);
    });
  }
);
