import { randomUUID } from 'node:crypto';

import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assembleComputedOutboxBasePendingCapacityPage,
  buildComputedOutboxBasePendingCapacityQuery,
  buildComputedOutboxOrphanedDeferralRestoreQuery,
  buildComputedOutboxStaleRecoverySelectQuery,
  buildComputedOutboxWakeupCandidatesQuery,
} from './computed-outbox-maintenance-query';
import type { IComputedOutboxMaintenanceTarget } from './data-db-client-manager.service';

// Opt-in real PostgreSQL coverage. The monitor compares base ids with JS string
// operators (UTF-16 code units), so the SQL page order and cursor membership must
// use C collation even when the column uses a locale or ICU collation.
const describePg = process.env.TEABLE_V2_RUN_PG_INTEGRATION === '1' ? describe : describe.skip;
const connectionString =
  process.env.TEABLE_V2_TEST_DATABASE_URL ??
  process.env.PRISMA_DATABASE_URL ??
  process.env.DATABASE_URL;
const schema = `computed_capacity_${randomUUID().replaceAll('-', '')}`;
const baseIds = [
  `bse${'A'.repeat(16)}`,
  `bse${'B'.repeat(16)}`,
  `bse${'Z'.repeat(16)}`,
  `bse${'a'.repeat(16)}`,
];
const byteOrder = [...baseIds].sort();

const quoteCollation = (name: string) => `"${name.replaceAll('"', '""')}"`;

const positionSql = (sql: string, bindings: ReadonlyArray<unknown>) => {
  let next = 0;
  return {
    text: sql.replaceAll('?', () => `$${(next += 1)}`),
    parameters: [...bindings],
  };
};

describePg('computed outbox base capacity paging collation (PostgreSQL)', () => {
  let pool: Pool;
  let client: PoolClient;
  let collation: string;

  const orderedIds = async (name: string): Promise<string[]> => {
    const result = await client.query<{ id: string }>(
      `select id from unnest($1::text[]) as id order by id collate ${quoteCollation(name)}`,
      [baseIds]
    );
    return result.rows.map((row) => row.id);
  };

  beforeAll(async () => {
    if (!connectionString) {
      throw new Error(
        'Set TEABLE_V2_TEST_DATABASE_URL, PRISMA_DATABASE_URL or DATABASE_URL for the opt-in PostgreSQL test'
      );
    }
    pool = new Pool({ connectionString, max: 1 });
    client = await pool.connect();
    // Inspect the server's catalog instead of assuming ICU or a named locale.
    const candidates = await client.query<{ collname: string; collprovider: string }>(
      `select collname, collprovider from pg_collation
       where collname in ('en-US-x-icu', 'en_US.utf8', 'en_GB.utf8', 'und-x-icu')
       order by array_position(
         array['en-US-x-icu', 'en_US.utf8', 'en_GB.utf8', 'und-x-icu'],
         collname
       )`
    );
    for (const candidate of candidates.rows) {
      const order = await orderedIds(candidate.collname);
      if (order.join(',') !== byteOrder.join(',')) {
        collation = candidate.collname;
        break;
      }
    }
    if (!collation) {
      throw new Error('No available non-C collation orders the mixed-case fixture differently');
    }

    await client.query(`create schema ${schema}`);
    await client.query(`set search_path to ${schema}`);
    await client.query(`create table "base" (id text primary key, space_id text)`);
    await client.query(`create table space_data_db_binding (space_id text, mode text)`);
    await client.query(
      `create table computed_update_pause_scope (
         id text primary key,
         scope_type text not null,
         scope_id text not null,
         resume_at timestamptz
       )`
    );
    await client.query(
      `create table computed_update_outbox (
         id text primary key,
         base_id text collate ${quoteCollation(collation)} not null,
         seed_table_id text not null,
         affected_table_ids text[],
         affected_field_ids text[],
         change_type text,
         dirty_stats jsonb,
         steps jsonb,
         edges jsonb,
         status text not null,
         next_run_at timestamptz not null default now()
       )`
    );
    await client.query(
      `insert into space_data_db_binding (space_id, mode) values ('spc-main', 'default')`
    );
    for (const [index, baseId] of baseIds.entries()) {
      await client.query(`insert into "base" (id, space_id) values ($1, 'spc-main')`, [baseId]);
      await client.query(
        `insert into computed_update_outbox
           (id, base_id, seed_table_id, affected_table_ids, status)
         values ($1, $2, 'tbl-seed', array['tbl-seed']::text[], 'pending'),
                ($3, $2, 'tbl-seed', array['tbl-seed']::text[], 'pending')`,
        [`first-${index}`, baseId, `second-${index}`]
      );
    }
  });

  afterAll(async () => {
    if (client) {
      await client.query(`drop schema if exists ${schema} cascade`);
      client.release();
    }
    if (pool) await pool.end();
  });

  const target: IComputedOutboxMaintenanceTarget = {
    cacheKey: 'default',
    url: 'postgresql://isolated/default',
    isMetaFallback: true,
    storage: 'default',
  };

  const runPage = async (afterBaseId?: string) => {
    const request = { threshold: 2, limit: 2, afterBaseId };
    const query = buildComputedOutboxBasePendingCapacityQuery(target, request);
    const positioned = positionSql(query.sql, query.bindings);
    const result = await client.query<{ baseId: string; pending: number | string }>(
      positioned.text,
      positioned.parameters
    );
    return assembleComputedOutboxBasePendingCapacityPage(
      result.rows.map((row) => ({ baseId: row.baseId, pending: Number(row.pending) })),
      request
    );
  };

  it('Y7325 preserves a retry, pause and live heartbeat across the repeated Los Angeles hour', async () => {
    const tenant = { storage: 'byodb' as const, internalSchema: schema };
    const runAt = (query: { sql: string; bindings: unknown[] }, instant: string) => {
      const sql = query.sql.replaceAll('statement_timestamp()', `timestamptz '${instant}'`);
      const { text, parameters } = positionSql(sql, query.bindings);
      return client.query(text, parameters);
    };
    await client.query('begin');
    try {
      await client.query(`select set_config('TimeZone', 'America/Los_Angeles', true)`);
      await client.query(`truncate computed_update_outbox;
        alter table computed_update_outbox alter column next_run_at type timestamp(3),
          add locked_at timestamp(3), add updated_at timestamp(3), add attempts int default 0;
        alter table computed_update_pause_scope alter column resume_at type timestamp(3);
        insert into computed_update_pause_scope (id, scope_type, scope_id, resume_at)
        values ('dst-pause', 'field', 'fld_dst', '2026-11-01 09:03:00');
        insert into computed_update_outbox
          (id, base_id, seed_table_id, status, change_type, affected_field_ids, next_run_at, locked_at)
        values ('retry', 'base', 'seed', 'pending', 'update', array['fld_other'], '2026-11-01 08:58:00', null),
               ('paused', 'base', 'seed', 'pending', 'update', array['fld_dst'], '2026-11-01 09:03:00', null),
               ('active', 'base', 'seed', 'processing', 'update', array['fld_other'], 'epoch', '2026-11-01 09:00:30')`);
      const restore = buildComputedOutboxOrphanedDeferralRestoreQuery(tenant, 600_000);
      expect((await runAt(restore, '2026-11-01 01:55-07')).rowCount).toBe(0);
      const wakeup = buildComputedOutboxWakeupCandidatesQuery(tenant, 120_000, 10, undefined, {
        actionableOnly: false,
      });
      expect((await runAt(wakeup, '2026-11-01 01:58:05-07')).rows.map((r) => r.taskId)).toEqual([
        'active',
        'retry',
      ]);
      expect((await runAt(wakeup, '2026-11-01 01:03:01-08')).rows.map((r) => r.taskId)).toEqual([
        'active',
        'paused',
        'retry',
      ]);
      const stale = buildComputedOutboxStaleRecoverySelectQuery(tenant, 'active', 120_000);
      expect((await runAt(stale, '2026-11-01 01:01-08')).rows).toEqual([]);
      expect((await runAt(stale, '2026-11-01 01:03-08')).rows).toEqual([{ baseId: 'base' }]);
    } finally {
      await client.query('rollback');
    }
  });

  it.each(['UTC', 'America/Los_Angeles', 'Asia/Singapore'])(
    'Y7325 restores and redrives only released BYODB fields in a %s session',
    async (zone) => {
      const tenant = { storage: 'byodb' as const, internalSchema: schema };
      const run = (query: { sql: string; bindings: unknown[] }) => {
        const { text, parameters } = positionSql(query.sql, query.bindings);
        return client.query(text, parameters);
      };
      await client.query('begin');
      try {
        await client.query(`select set_config('TimeZone', $1, true)`, [zone]);
        await client.query(`
          truncate computed_update_outbox;
          alter table computed_update_outbox
            alter column next_run_at type timestamp(3), add locked_at timestamp(3),
            add updated_at timestamp(3) default now(), add attempts int default 0;
          alter table computed_update_pause_scope alter column resume_at type timestamp(3);
          insert into computed_update_pause_scope (id, scope_type, scope_id, resume_at) values
            ('one', 'field', 'released', (now() at time zone 'UTC') - interval '1 minute'),
            ('two', 'field', 'held', (now() at time zone 'UTC') + interval '5 minutes');
          insert into computed_update_outbox
            (id, base_id, seed_table_id, status, change_type, affected_field_ids, next_run_at)
            select scope_id, 'base', 'seed', 'pending', 'update', array[scope_id], resume_at
            from computed_update_pause_scope;
          insert into computed_update_outbox
            (id, base_id, seed_table_id, status, change_type, affected_field_ids, next_run_at)
            values ('orphan', 'base', 'seed', 'pending', 'update', array['other'],
              (now() at time zone 'UTC') + interval '30 minutes');
        `);
        expect(
          (await run(buildComputedOutboxOrphanedDeferralRestoreQuery(tenant, 600_000))).rowCount
        ).toBe(1);
        const restored = await client.query(`select id from computed_update_outbox
          where next_run_at <= (statement_timestamp() at time zone 'UTC')::timestamp(3) order by id`);
        expect(restored.rows).toEqual([{ id: 'orphan' }, { id: 'released' }]);
        for (const actionableOnly of [true, false]) {
          const result = await run(
            buildComputedOutboxWakeupCandidatesQuery(tenant, 120_000, 10, undefined, {
              actionableOnly,
            })
          );
          expect(result.rows.map((row) => row.taskId)).toEqual(['orphan', 'released']);
        }
        await client.query(`update computed_update_outbox set status = 'processing',
          locked_at = now() at time zone 'UTC' where id = 'released'`);
        const stale = buildComputedOutboxStaleRecoverySelectQuery(tenant, 'released', 120_000);
        expect((await run(stale)).rows).toEqual([]);
        await client.query(
          `update computed_update_outbox set locked_at = locked_at - interval '3 minutes'`
        );
        expect((await run(stale)).rows).toEqual([{ baseId: 'base' }]);
      } finally {
        await client.query('rollback');
      }
    }
  );

  it('pages mixed-case ids in the same byte order the monitor compares', async () => {
    expect(await orderedIds(collation)).not.toEqual(byteOrder);
    expect(await orderedIds('C')).toEqual(byteOrder);

    const first = await runPage();
    expect(first.bases).toEqual([
      { baseId: baseIds[0], pending: 2 },
      { baseId: baseIds[1], pending: 2 },
    ]);
    expect(first.truncated).toBe(true);
    expect(first.scannedToEnd).toBe(false);
    expect(first.nextBaseId).toBe(baseIds[1]);

    const second = await runPage(first.nextBaseId);
    expect(second.bases).toEqual([
      { baseId: baseIds[2], pending: 2 },
      { baseId: baseIds[3], pending: 2 },
    ]);
    expect(second.scannedToEnd).toBe(true);
    expect(second.nextBaseId).toBeUndefined();
  });

  it('keeps cursor membership exclusive in byte order', async () => {
    const afterFirst = await runPage(baseIds[0]);
    expect(afterFirst.bases.map((item) => item.baseId)).toEqual([baseIds[1], baseIds[2]]);
    expect(afterFirst.afterBaseId).toBe(baseIds[0]);
    expect(afterFirst.scannedToEnd).toBe(false);

    const afterThird = await runPage(baseIds[2]);
    expect(afterThird.bases).toEqual([{ baseId: baseIds[3], pending: 2 }]);
    expect(afterThird.scannedToEnd).toBe(true);

    // Nothing sorts after the highest byte-order id.
    const afterLast = await runPage(baseIds[3]);
    expect(afterLast.bases).toEqual([]);
    expect(afterLast.scannedToEnd).toBe(true);
  });
});
