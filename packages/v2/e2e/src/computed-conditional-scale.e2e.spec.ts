import {
  buildFieldBackfillTaskInput,
  v2RecordRepositoryPostgresTokens,
  type ComputedUpdateWorker,
  type IComputedUpdateOutbox,
} from '@teable/v2-adapter-table-repository-postgres';
import { FieldId, TableId, v2CoreTokens, type IHasher } from '@teable/v2-core';
import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { createConvergenceHarness } from './shared/computedConvergence';

for (const mode of ['hybrid', 'sync'] as const) {
  it.skipIf(!process.env.COMPUTED_DATABASE_URL)(
    `Y7325 ${mode} moves a computed key between two groups without recalculating 118,000 unrelated rows`,
    async () => {
      const h = await createConvergenceHarness({
        name: `conditional-scale-${mode}`,
        config:
          mode === 'sync'
            ? { mode }
            : {
                mode,
                hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
              },
      });
      try {
        const name = h.fieldId();
        const email = h.fieldId();
        const people = await h.createTable('People', [
          { id: name, name: 'Name', type: 'singleLineText', isPrimary: true },
          { id: email, name: 'Contact', type: 'singleLineText' },
        ]);
        const amount = h.fieldId();
        const link = h.fieldId();
        const lookup = h.fieldId();
        const normalized = h.fieldId();
        const lines = await h.createTable('Lines', [
          { id: h.fieldId(), name: 'Title', type: 'singleLineText', isPrimary: true },
          { id: amount, name: 'Amount', type: 'number' },
          {
            id: link,
            name: 'Person',
            type: 'link',
            options: {
              relationship: 'manyOne',
              isOneWay: true,
              foreignTableId: people.id,
              lookupFieldId: name,
            },
          },
          {
            id: lookup,
            name: 'Contact',
            type: 'lookup',
            options: {
              linkFieldId: link,
              foreignTableId: people.id,
              lookupFieldId: email,
            },
          },
          {
            id: normalized,
            name: 'Key',
            type: 'formula',
            options: {
              expression: `LOWER(ARRAYJOIN({${lookup}}, ""))`,
            },
          },
        ]);
        const key = h.fieldId();
        const total = h.fieldId();
        const groups = await h.createTable('Groups', [
          { id: key, name: 'Key', type: 'singleLineText', isPrimary: true },
          {
            id: total,
            name: 'Total',
            type: 'conditionalRollup',
            options: { expression: 'sum({values})' },
            config: {
              foreignTableId: lines.id,
              lookupFieldId: amount,
              condition: {
                filter: {
                  conjunction: 'and',
                  filterSet: [{ fieldId: normalized, operator: 'is', value: key, isSymbol: true }],
                },
              },
            },
          },
        ]);
        const oldGroup = await h.createRecord(groups, { [key]: 'a' });
        const newGroup = await h.createRecord(groups, { [key]: 'b' });
        const person = await h.createRecord(people, { [name]: 'P', [email]: 'A' });
        await h.createRecord(lines, { [amount]: 7, [link]: { id: person } });
        await h.drain();
        const { db, spyLogger } = h.testContainer;
        const table = await db
          .selectFrom('table_meta')
          .select('db_table_name')
          .where('id', '=', groups.id)
          .executeTakeFirstOrThrow();
        const column = async (id: string) =>
          sql.id(
            (
              await db
                .selectFrom('field')
                .select('db_field_name')
                .where('id', '=', id)
                .executeTakeFirstOrThrow()
            ).db_field_name
          );
        const physical = sql.table(table.db_table_name);
        const keyColumn = await column(key);
        const totalColumn = await column(total);
        const totals = async () =>
          (
            await sql<{ id: string; value: number }>`
        select __id as id, coalesce(${totalColumn}, 0)::int as value from ${physical}
        where __id in (${oldGroup}, ${newGroup}) order by ${keyColumn}`.execute(db)
          ).rows;
        expect(await totals()).toEqual([
          { id: oldGroup, value: 7 },
          { id: newGroup, value: 0 },
        ]);
        // Build the index on two rows. The backend can still have the index
        // build's unflushed scan counters when the HTTP transaction starts.
        if (mode === 'sync') await sql`create index on ${physical} (${keyColumn})`.execute(db);
        // Only inert rows use a bulk insert. The change under test goes through HTTP.
        const unrelated = 118_000;
        await sql`insert into ${physical} (__id, __created_by, __version, ${keyColumn})
        select 'rec' || lpad(n::text, 16, '0'), 'system', 1, 'unrelated-' || n
        from generate_series(1, ${unrelated}::int) as n`.execute(db);
        // Keep the hybrid case unindexed. On the synchronous path the matching
        // SELECT and the two target writes share a transaction, so its own
        // counters catch a full target scan even if only two rows were dirtied.
        const groupReads = sql.id(h.baseId, 'group_reads');
        if (mode === 'sync') {
          const checkReads = sql.id(h.baseId, 'check_group_reads');
          await sql`create table ${groupReads} (sequential_reads bigint not null)`.execute(db);
          await sql`create function ${checkReads}() returns trigger language plpgsql as $$
          begin
            insert into ${groupReads} select seq_tup_read from pg_stat_xact_user_tables where relid = tg_relid;
            return null;
          end $$`.execute(db);
          await sql`create constraint trigger check_group_reads after update on ${physical}
          deferrable initially deferred for each row execute function ${checkReads}()`.execute(db);
        }
        await sql`analyze ${physical}`.execute(db);
        h.testContainer.clearLogs();
        const start = performance.now();
        await h.updateRecord(people, person, { [email]: 'B' });
        if (mode === 'hybrid') await h.drain();
        const elapsedMs = performance.now() - start;
        expect(await totals()).toEqual([
          { id: oldGroup, value: 0 },
          { id: newGroup, value: 7 },
        ]);
        const batches = spyLogger.getEntriesByMessage(/^computed:dirtyStats$/);
        const dirty = batches.reduce((n, entry) => n + Number(entry.context?.totalDirtyRecords), 0);
        const sequentialReads =
          mode === 'sync'
            ? (
                await sql<{
                  count: number | null;
                }>`select max(sequential_reads)::int as count from ${groupReads}`.execute(db)
              ).rows[0].count
            : undefined;
        console.info('Y7325 scale', {
          mode,
          sequentialReads,
          rows: unrelated + 2,
          dirty,
          batches: batches.length,
          elapsedMs,
        });
        if (mode === 'sync') {
          expect(sequentialReads).toBeTypeOf('number');
          expect(sequentialReads).toBeLessThan(1000);
        }
        expect(elapsedMs).toBeLessThan(15_000);
        expect(dirty).toBeGreaterThan(0);
        expect(dirty).toBeLessThanOrEqual(16);
        expect(batches.length).toBeLessThanOrEqual(8);
        const untouched = await sql<{
          count: number;
        }>`select count(*)::int as count from ${physical}
        where ${keyColumn} like 'unrelated-%' and __version = 1`.execute(db);
        expect(untouched.rows[0].count).toBe(unrelated);
      } finally {
        await h.close();
      }
    }
  );
}

it('Y7325 moves a sum between distinct host and source keys on the same table', async () => {
  const h = await createConvergenceHarness({
    name: 'conditional-self-keys',
    config: {
      mode: 'hybrid',
      hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
      outboxConfig: { stageMaxSteps: 1 },
    },
  });
  try {
    const host = h.fieldId();
    const raw = h.fieldId();
    const source = h.fieldId();
    const amount = h.fieldId();
    const sum = h.fieldId();
    const orders = await h.createTable('Orders', [
      { id: host, name: 'Group', type: 'singleLineText', isPrimary: true },
      { id: raw, name: 'Destination', type: 'singleLineText' },
      { id: source, name: 'Key', type: 'formula', options: { expression: `LOWER({${raw}})` } },
      { id: amount, name: 'Amount', type: 'number' },
    ]);
    await h.createField(orders, {
      id: sum,
      name: 'Incoming',
      type: 'conditionalRollup',
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: orders.id,
        lookupFieldId: amount,
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: host, operator: 'is', value: source, isSymbol: true }],
          },
        },
      },
    });
    const a = await h.createRecord(orders, { [host]: 'a' });
    const b = await h.createRecord(orders, { [host]: 'b' });
    const line = await h.createRecord(orders, { [host]: 'line', [raw]: 'A', [amount]: 7 });
    const check = async (first: number, second: number) => {
      await h.drain();
      await h.assertStored(
        orders,
        [
          { id: a, cells: { [sum]: first } },
          { id: b, cells: { [sum]: second } },
          { id: line, cells: { [sum]: 0 } },
        ],
        'distinct host and source keys'
      );
    };
    await check(7, 0);
    await h.updateRecord(orders, line, { [raw]: 'B' });
    await check(0, 7);
  } finally {
    await h.close();
  }
});

it.each(['seedTableOnly', 'none'] as const)(
  'Y7325 clears the intermediate conditional sum after two queued filter edits (%s)',
  async (syncPolicy) => {
    const h = await createConvergenceHarness({
      name: `queued-filter-edits-${syncPolicy}`,
      config: {
        mode: 'hybrid',
        hybridConfig: { dispatchMode: 'external', syncPolicy },
        outboxConfig: { stageMaxSteps: 1, stageSmallRunComplexityThreshold: 0 },
      },
    });
    try {
      const code = h.fieldId();
      const region = h.fieldId();
      const amount = h.fieldId();
      const codeKey = h.fieldId();
      const regionKey = h.fieldId();
      const lines = await h.createTable('Lines', [
        { id: code, name: 'Code', type: 'singleLineText', isPrimary: true },
        { id: region, name: 'Region', type: 'singleLineText' },
        { id: amount, name: 'Amount', type: 'number' },
        {
          id: codeKey,
          name: 'Normalized code',
          type: 'formula',
          options: { expression: `LOWER({${code}})` },
        },
        {
          id: regionKey,
          name: 'Normalized region',
          type: 'formula',
          options: { expression: `LOWER({${region}})` },
        },
      ]);
      const groupCode = h.fieldId();
      const groupRegion = h.fieldId();
      const sum = h.fieldId();
      const groups = await h.createTable('Groups', [
        { id: groupCode, name: 'Code', type: 'singleLineText', isPrimary: true },
        { id: groupRegion, name: 'Region', type: 'singleLineText' },
        {
          id: sum,
          name: 'Total',
          type: 'conditionalRollup',
          options: { expression: 'sum({values})' },
          config: {
            foreignTableId: lines.id,
            lookupFieldId: amount,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [
                  { fieldId: codeKey, operator: 'is', value: groupCode, isSymbol: true },
                  { fieldId: regionKey, operator: 'is', value: groupRegion, isSymbol: true },
                ],
              },
            },
          },
        },
      ]);
      const ax = await h.createRecord(groups, { [groupCode]: 'a', [groupRegion]: 'x' });
      const bx = await h.createRecord(groups, { [groupCode]: 'b', [groupRegion]: 'x' });
      const by = await h.createRecord(groups, { [groupCode]: 'b', [groupRegion]: 'y' });
      // Each unrelated group matches only one of the two filter terms.
      const unrelated = [];
      for (const [group, area] of [
        ['a', 'z'],
        ['c', 'x'],
        ['b', 'z'],
        ['d', 'y'],
      ]) {
        const id = await h.createRecord(groups, { [groupCode]: group, [groupRegion]: area });
        unrelated.push({ id, cells: { [sum]: 0 } });
      }
      const line = await h.createRecord(lines, { [code]: 'A', [region]: 'X', [amount]: 7 });
      await h.drain();
      await h.assertStored(
        groups,
        [
          { id: ax, cells: { [sum]: 7 } },
          { id: bx, cells: { [sum]: 0 } },
          { id: by, cells: { [sum]: 0 } },
          ...unrelated,
        ],
        'initial A/X group'
      );

      h.testContainer.clearLogs();
      await h.updateRecord(lines, line, { [code]: 'B' });
      await h.updateRecord(lines, line, { [region]: 'Y' });
      await h.drain();
      await h.assertStored(
        groups,
        [
          { id: ax, cells: { [sum]: 0 } },
          { id: bx, cells: { [sum]: 0 } },
          { id: by, cells: { [sum]: 7 } },
          ...unrelated,
        ],
        'only B/Y retains the amount'
      );
      const batches = h.testContainer.spyLogger.getEntriesByMessage('computed:dirtyStats');
      let dirtyGroups = 0;
      for (const batch of batches) {
        const tables = batch.context?.affectedTables as { tableId: string; recordCount: number }[];
        const count = tables.find((table) => table.tableId === groups.id)?.recordCount ?? 0;
        expect(count).toBeLessThanOrEqual(3);
        dirtyGroups += count;
      }
      expect(dirtyGroups).toBeGreaterThanOrEqual(2);
      expect(dirtyGroups).toBeLessThanOrEqual(6);
    } finally {
      await h.close();
    }
  }
);

it('Y7325 clears a group backfilled between two merged bulk filter edits', async () => {
  const h = await createConvergenceHarness({
    name: 'merged-filter-backfill',
    config: {
      mode: 'hybrid',
      hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
      outboxConfig: { stageMaxSteps: 1, stageSmallRunComplexityThreshold: 0, seedInlineLimit: 0 },
    },
  });
  try {
    const code = h.fieldId();
    const region = h.fieldId();
    const normalized = h.fieldId();
    const amount = h.fieldId();
    const lines = await h.createTable('Lines', [
      { id: code, name: 'Code', type: 'singleLineText', isPrimary: true },
      { id: region, name: 'Region', type: 'singleLineText' },
      {
        id: normalized,
        name: 'Key',
        type: 'formula',
        options: { expression: `LOWER({${region}})` },
      },
      { id: amount, name: 'Amount', type: 'number' },
    ]);
    const key = h.fieldId();
    const sum = h.fieldId();
    const groups = await h.createTable('Groups', [
      { id: key, name: 'Code', type: 'singleLineText', isPrimary: true },
      {
        id: sum,
        name: 'Total',
        type: 'conditionalRollup',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId: lines.id,
          lookupFieldId: amount,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [
                { fieldId: code, operator: 'is', value: key, isSymbol: true },
                { fieldId: normalized, operator: 'is', value: 'x' },
              ],
            },
          },
        },
      },
    ]);
    const a = await h.createRecord(groups, { [key]: 'A' });
    const b = await h.createRecord(groups, { [key]: 'B' });
    const c = await h.createRecord(groups, { [key]: 'C' });
    const ids = [
      await h.createRecord(lines, { [code]: 'A', [region]: 'X', [amount]: 3 }),
      await h.createRecord(lines, { [code]: 'A', [region]: 'X', [amount]: 4 }),
    ];
    const check = (active: string) =>
      h.assertStored(
        groups,
        [a, b, c].map((id) => ({ id, cells: { [sum]: id === active ? 7 : 0 } })),
        `only ${active} holds the sum`
      );
    await h.drain();
    await check(a);

    // Both writes change a direct predicate and touch a formula whose value stays 'x'.
    await h.updateRecords(
      lines,
      ids.map((id) => ({ id, fields: { [code]: 'B', [region]: 'x' } }))
    );
    const { container, baseId, db } = h.testContainer;
    const outbox = container.resolve<IComputedUpdateOutbox>(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox
    );
    const task = await outbox.enqueueFieldBackfill(
      buildFieldBackfillTaskInput({
        baseId,
        tableId: TableId.create(groups.id)._unsafeUnwrap(),
        fieldIds: [FieldId.create(sum)._unsafeUnwrap()],
        hasher: container.resolve<IHasher>(v2CoreTokens.hasher),
        runId: 'merged-filter-backfill',
        estimatedRowCount: 3,
      })
    );
    const worker = container.resolve<ComputedUpdateWorker>(
      v2RecordRepositoryPostgresTokens.computedUpdateWorker
    );
    const backfill = await worker.runTaskById({
      taskId: task._unsafeUnwrap().taskId,
      workerId: 'backfill',
    });
    expect(backfill._unsafeUnwrap()).toBe(true);
    await check(b);
    await h.updateRecords(
      lines,
      ids.map((id) => ({ id, fields: { [code]: 'C', [region]: 'X' } }))
    );
    const seeds = await sql`
      select id from computed_update_outbox where base_id = ${h.baseId}
        and seed_table_id = ${lines.id} and change_type = 'seed'
    `.execute(db);
    expect(seeds.rows).toHaveLength(1);
    await h.drain();
    await check(c);
  } finally {
    await h.close();
  }
});

it('Y7325 refreshes a second conditional sum when deleting a row changes a surviving key', async () => {
  const h = await createConvergenceHarness({
    name: 'conditional-survivor',
    config: {
      mode: 'hybrid',
      hybridConfig: { dispatchMode: 'external', syncPolicy: 'none' },
      outboxConfig: { stageMaxSteps: 1 },
    },
  });
  try {
    const group = h.fieldId();
    const rank = h.fieldId();
    const amount = h.fieldId();
    const later = h.fieldId();
    const qualifying = h.fieldId();
    const orders = await h.createTable('Orders', [
      { id: group, name: 'Group', type: 'singleLineText', isPrimary: true },
      { id: rank, name: 'Rank', type: 'number' },
      { id: amount, name: 'Amount', type: 'number' },
    ]);
    const sum = (id: string, name: string, filterSet: Record<string, unknown>[]) =>
      h.createField(orders, {
        id,
        name,
        type: 'conditionalRollup',
        options: { expression: 'sum({values})' },
        config: {
          foreignTableId: orders.id,
          lookupFieldId: amount,
          condition: { filter: { conjunction: 'and', filterSet } },
        },
      });
    await sum(later, 'Later amounts', [
      { fieldId: group, operator: 'is', value: group, isSymbol: true },
      { fieldId: rank, operator: 'isGreater', value: rank, isSymbol: true },
    ]);
    await sum(qualifying, 'Amounts with five remaining', [
      { fieldId: later, operator: 'is', value: 5 },
    ]);
    const first = await h.createRecord(orders, { [group]: 'A', [rank]: 1, [amount]: 7 });
    const second = await h.createRecord(orders, { [group]: 'A', [rank]: 2, [amount]: 5 });
    const other = await h.createRecord(orders, { [group]: 'B', [rank]: 1, [amount]: 3 });
    await h.drain();
    await h.assertStored(
      orders,
      [
        { id: first, cells: { [later]: 5, [qualifying]: 7 } },
        { id: second, cells: { [later]: 0, [qualifying]: 7 } },
        { id: other, cells: { [later]: 0, [qualifying]: 7 } },
      ],
      'before delete'
    );
    await h.deleteRecord(orders, second);
    await h.drain();
    await h.assertStored(
      orders,
      [
        { id: first, cells: { [later]: 0, [qualifying]: 0 } },
        { id: other, cells: { [later]: 0, [qualifying]: 0 } },
      ],
      'after delete'
    );
  } finally {
    await h.close();
  }
});
