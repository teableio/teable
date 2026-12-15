import { describe, expect, it } from 'vitest';

import { KyselyPGlite } from '../../../../packages/v2/adapter-db-postgres-pglite/src/kyselyPgliteBrowser';
import {
  buildComputedCostHistoryQuery,
  buildComputedOutboxAnomalyListQuery,
  buildComputedOutboxDeadLetterBatchSelectionQuery,
  buildComputedOutboxLineageRunChainQuery,
  buildComputedOutboxLineageTaskLookupQuery,
  buildComputedOutboxMaintenanceSnapshotQuery,
  buildComputedOutboxOrphanedDeferralRestoreQuery,
  buildComputedOutboxRecoveryPlanHash,
  buildComputedOutboxRoutedFilter,
  buildComputedOutboxRunHistoryExistsQuery,
  buildComputedOutboxStaleRecoverySelectQuery,
  buildComputedOutboxTaskStatesQuery,
  buildComputedOutboxWakeupCandidatesQuery,
  normalizeComputedOutboxErrorSignature,
  type ComputedCostHistoryRow,
  type ComputedOutboxWakeupCandidateQueryTarget,
} from './computed-outbox-maintenance-query';

const createCostLedger = (schema: string) => `
  create table ${schema}.computed_update_outbox (
    base_id text, run_id text, origin_run_ids text[], predecessor_task_id text
  );
  create table ${schema}.computed_update_dead_letter (like ${schema}.computed_update_outbox);
  create table ${schema}.computed_update_run_history (
    base_id text, run_id text, task_id text primary key, origin_run_ids text[], steps jsonb, edges jsonb,
    source_changed_at timestamp, completed_at timestamp, stage_depth int, predecessor_task_id text,
    seed_record_count int, change_type text, seed_table_id text, affected_field_ids text[]
  );`;

const readCostHistory = async (
  client: KyselyPGlite['client'],
  target: ComputedOutboxWakeupCandidateQueryTarget
) => {
  const { sql, bindings } = buildComputedCostHistoryQuery(target, 300_000, 100);
  let parameter = 0;
  return (
    await client.query<ComputedCostHistoryRow>(
      sql.replaceAll('?', () => `$${++parameter}`),
      bindings
    )
  ).rows;
};

describe('buildComputedCostHistoryQuery', () => {
  it.each(['Pacific/Kiritimati', 'Etc/GMT+12'])(
    'selects only the last five minutes of timestamptz history in %s',
    async (zone) => {
      const { client } = await KyselyPGlite.create('memory://');
      try {
        await client.exec(`
          set time zone '${zone}';
          create schema tenant;
          ${createCostLedger('tenant')}
          alter table tenant.computed_update_run_history alter column completed_at type timestamptz;
          insert into tenant.computed_update_run_history (base_id, run_id, task_id, completed_at)
          values ('a', 'old', 'old', now() - interval '6 minutes'),
                 ('a', 'new', 'new', now() - interval '4 minutes');
        `);
        const rows = await readCostHistory(client, {
          storage: 'byodb',
          internalSchema: 'tenant',
          baseSpaceMapping: [{ baseId: 'a', spaceId: 'one' }],
        });
        expect(rows.map((row) => row.runId)).toEqual(['new']);
      } finally {
        await client.close();
      }
    }
  );

  it('does not use the overflow sentinel as proof of an intact backfill chain', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create schema tenant;
        ${createCostLedger('tenant')}
        insert into tenant.computed_update_run_history
          (base_id, run_id, task_id, completed_at, stage_depth, predecessor_task_id, change_type)
        select 'a', 'backfill', n::text,
          (now() - n * interval '1 second') at time zone 'UTC',
          102 - n, (n + 1)::text, 'field-backfill' from generate_series(1, 101) n;
      `);
      const rows = await readCostHistory(client, {
        storage: 'byodb',
        internalSchema: 'tenant',
        baseSpaceMapping: [{ baseId: 'a', spaceId: 'one' }],
      });
      expect(rows[98].lineageIncomplete).toBe(false);
      expect(rows[99].lineageIncomplete).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('limits expanded JSONB columns and their combined wire size while retaining the sampled rows', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create table "base" (id text, space_id text);
        create table space_data_db_binding (space_id text, mode text);
        ${createCostLedger('public')}
        insert into computed_update_run_history
        select 'b', 'run-' || n, 'task-' || n, '{}',
          jsonb_build_array(jsonb_build_object('tableId', 'table', 'fieldIds', jsonb_build_array(repeat('é', 15000)))),
          jsonb_build_array(jsonb_build_object('fromFieldId', repeat('界', 9000), 'toFieldId', 'target', 'filterCondition', 'private')),
          null, (now() - n * interval '1 second') at time zone 'UTC', 0, null, 1
        from generate_series(1, 80) n;
        insert into computed_update_run_history values
          ('b', 'oversized-steps', 'oversized-steps', '{}', to_jsonb(array[repeat('é', 40000)]),
            '[]', null, now() at time zone 'UTC', 0, null, 1),
          ('b', 'oversized-edges', 'oversized-edges', '{}', '[]',
            jsonb_build_array(jsonb_build_object('fromFieldId', repeat('界', 25000), 'toFieldId', 'target')),
            null, now() at time zone 'UTC', 0, null, 1);
      `);

      // Both values fit the old storage-size check because TOAST compresses them.
      const { rows: stored } = await client.query(`
        select pg_column_size(steps) <= 65536 and pg_column_size(edges) <= 65536 as fits
        from computed_update_run_history where task_id in ('oversized-steps', 'oversized-edges')
      `);
      expect(stored).toEqual([{ fits: true }, { fits: true }]);

      const rows = await readCostHistory(client, { storage: 'default' });
      expect(rows).toHaveLength(82);
      expect(rows.find(({ runId }) => runId === 'oversized-steps')).toMatchObject({
        steps: null,
        edges: [],
        rootRows: 1,
      });
      expect(rows.find(({ runId }) => runId === 'oversized-edges')).toMatchObject({
        steps: [],
        edges: null,
      });
      expect(rows[2]).toMatchObject({ runId: 'run-1', edges: [['界'.repeat(9000), 'target']] });
      expect(rows.at(-1)).toMatchObject({ runId: 'run-80', steps: null, edges: null, rootRows: 1 });
      const bytes = rows.reduce(
        (total, { steps, edges }) =>
          total +
          (steps === null ? 0 : Buffer.byteLength(JSON.stringify(steps))) +
          (edges === null ? 0 : Buffer.byteLength(JSON.stringify(edges))),
        0
      );
      expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    } finally {
      await client.close();
    }
  });

  it('matches open lineage in the routed base and marks capped origins unknown', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create schema "DataPlane";
        ${createCostLedger('"DataPlane"')}
        insert into "DataPlane".computed_update_run_history
        select base_id, run_id, run_id, origin_run_ids, '[]', '[]', null,
          now() at time zone 'UTC', 0, null, 1
        from (values
          ('b', 'merged-pending', '{}'::text[]),
          ('b', 'merged-dead', '{ancestor}'::text[]),
          ('b', 'malformed', '{}'::text[]),
          ('b', 'primary-dead', '{current-origin}'::text[]),
          ('b', 'direct-pending', null),
          ('b', 'closed', '{other-base-origin}'::text[]),
          ('b', 'too-many', array(select 'ancestor-' || n from generate_series(1, 65) n)),
          ('orphan', 'unrouted', '{}'::text[])
        ) as h(base_id, run_id, origin_run_ids);
        update "DataPlane".computed_update_run_history
          set steps = '{"tableId":"table"}', edges = 'null' where task_id = 'malformed';
        insert into "DataPlane".computed_update_outbox values
          ('b', 'absorbed-by', '{merged-pending}'),
          ('b', 'direct-pending', null),
          ('other-base', 'closed', '{other-base-origin}');
        insert into "DataPlane".computed_update_dead_letter values
          ('b', 'failed', '{ancestor}'),
          ('b', 'current-origin', '{}');
      `);

      const rows = await readCostHistory(client, {
        storage: 'byodb',
        internalSchema: 'DataPlane',
        baseSpaceMapping: [{ baseId: 'b', spaceId: 's' }],
      });
      expect(
        rows.map(({ runId, originRunIds, unfinished }) => [runId, originRunIds, unfinished])
      ).toEqual([
        ['too-many', null, true],
        ['primary-dead', ['current-origin'], true],
        ['merged-pending', [], true],
        ['merged-dead', ['ancestor'], true],
        ['malformed', [], false],
        ['direct-pending', [], true],
        ['closed', ['other-base-origin'], false],
      ]);
      expect(rows.find(({ runId }) => runId === 'malformed')).toMatchObject({
        steps: null,
        edges: null,
        lineageIncomplete: false,
      });
    } finally {
      await client.close();
    }
  });

  it('marks all runs on an overflowing base incomplete and resolves members at the queue limit', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create schema "DataPlane";
        ${createCostLedger('"DataPlane"')}
        insert into "DataPlane".computed_update_run_history
        select base_id, run_id, base_id || '/' || run_id, '{}', '[]', '[]', null,
          now() at time zone 'UTC', 0, null, 7
        from (values
          ('hot', 'pending'), ('hot', 'dead'), ('hot', 'merged'), ('hot', 'closed'),
          ('small', 'merged'), ('small', 'closed'),
          ('oversized', 'large-origin'), ('oversized', 'large-successor')
        ) as h(base_id, run_id);
        insert into "DataPlane".computed_update_outbox
        select base_id, 'unrelated-' || n, '{}'
        from (values ('hot'), ('small')) b(base_id) cross join generate_series(1, 1023) n;
        insert into "DataPlane".computed_update_outbox values
          ('hot', 'pending', '{}'),
          ('oversized', 'large-successor', array['large-origin', repeat('é', 3000)]);
        insert into "DataPlane".computed_update_dead_letter values
          ('hot', 'dead', '{merged}'),
          ('small', 'absorbed-by', '{merged}');
      `);

      const rows = await readCostHistory(client, {
        storage: 'byodb',
        internalSchema: 'DataPlane',
        baseSpaceMapping: ['hot', 'small', 'oversized'].map((baseId) => ({ baseId, spaceId: 's' })),
      });
      expect(
        rows.map(({ baseId, runId, unfinished, lineageIncomplete, rootRows }) => [
          baseId,
          runId,
          unfinished,
          lineageIncomplete,
          rootRows,
        ])
      ).toEqual([
        ['small', 'merged', true, false, 7],
        ['small', 'closed', false, false, 7],
        ['oversized', 'large-successor', true, true, 7],
        ['oversized', 'large-origin', false, true, 7],
        ['hot', 'pending', false, true, 7],
        ['hot', 'merged', false, true, 7],
        ['hot', 'dead', false, true, 7],
        ['hot', 'closed', false, true, 7],
      ]);
    } finally {
      await client.close();
    }
  });
});

describe('buildComputedOutboxOrphanedDeferralRestoreQuery', () => {
  it('restores only far-future pending rows not covered by an active pause', () => {
    const query = buildComputedOutboxOrphanedDeferralRestoreQuery({ storage: 'default' }, 600_000);

    expect(query.sql).toContain('set next_run_at =');
    expect(query.sql).toContain("o.status = 'pending'");
    expect(query.sql).toContain('o.next_run_at >');
    // Rows still covered by an active pause keep their deferred schedule.
    expect(query.sql).toContain('not exists');
    expect(query.sql).toContain('cps.resume_at is null or cps.resume_at >');
    // Bases routed to a foreign data db stay untouched on default storage.
    expect(query.sql).toContain('space_data_db_binding');
    expect(query.bindings).toEqual([600_000]);
  });

  it('binds the base-space mapping for byodb targets', () => {
    const query = buildComputedOutboxOrphanedDeferralRestoreQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_internal',
        baseSpaceMapping: [{ baseId: 'bse-1', spaceId: 'spc-1' }],
      },
      600_000
    );

    expect(query.sql).toContain('"teable_internal"."computed_update_outbox"');
    expect(query.bindings[0]).toBe(600_000);
    expect(String(query.bindings[1])).toContain('bse-1');
  });
});

describe('buildComputedOutboxMaintenanceSnapshotQuery', () => {
  it('restricts every actionable count and age to rows still routed to this storage', () => {
    const query = buildComputedOutboxMaintenanceSnapshotQuery({ storage: 'default' }, 300_000);

    // A base that moved to another data database leaves its old ledger row on the
    // meta storage; claim and redrive both fence it out there, so the snapshot must
    // not report it as due and must not age oldest_due_age on it forever.
    expect(query.sql.match(/and actionable and routed/g)).toHaveLength(3);
    expect(query.sql.match(/not actionable and routed/g)).toHaveLength(2);
    expect(query.sql).toMatch(/and routed\s+\) as active_processing/);
    expect(query.sql).toContain('from space_data_db_binding as sdb');
    expect(query.sql).toContain(`sdb.mode = 'byodb'`);
    expect(query.bindings).toEqual([300_000, 300_000, 300_000]);
  });

  it('routes BYODB targets through the supplied base mapping', () => {
    const query = buildComputedOutboxMaintenanceSnapshotQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_data',
        baseSpaceMapping: [{ baseId: 'bse_a', spaceId: 'spc_a' }],
      },
      300_000
    );

    expect(query.sql).toContain('routable as (');
    expect(query.sql).not.toContain('space_data_db_binding');
    expect(query.sql).toContain('from "teable_data"."computed_update_outbox" as o');
    expect(query.bindings).toEqual([
      '[{"base_id":"bse_a","space_id":"spc_a"}]',
      '[{"base_id":"bse_a","space_id":"spc_a"}]',
      300_000,
      300_000,
      300_000,
    ]);
  });
});

describe('buildComputedOutboxWakeupCandidatesQuery', () => {
  it('excludes every active pause scope and limits periodic scans to actionable work', () => {
    const query = buildComputedOutboxWakeupCandidatesQuery(
      { storage: 'default' },
      120_000,
      500,
      undefined,
      { actionableOnly: true }
    );

    expect(query.sql).toContain('not exists');
    expect(query.sql).toContain("cps.scope_type = 'base'");
    expect(query.sql).toContain("cps.scope_type = 'table'");
    expect(query.sql).toContain("cps.scope_type = 'space'");
    expect(query.sql).toContain('cps.resume_at >');
    expect(query.sql).toContain('o.next_run_at <=');
    expect(query.sql).toMatch(/o\.locked_at <= [\s\S]+- \(\? \* interval '1 millisecond'\)/);
    expect(query.sql).toContain('left join "base" as cb');
    expect(query.bindings).toEqual([120_000, 500]);
  });

  it('excludes tasks of externally bound spaces on the default storage', () => {
    const query = buildComputedOutboxWakeupCandidatesQuery({ storage: 'default' }, 120_000, 500);

    expect(query.sql).toContain('join "space_data_db_binding" as sdb');
    expect(query.sql).toContain(`sdb."mode" <> 'default'`);
  });

  it('does not add the foreign-binding exclusion on BYODB storages', () => {
    const query = buildComputedOutboxWakeupCandidatesQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_data',
        baseSpaceMapping: [],
      },
      120_000,
      500
    );

    expect(query.sql).not.toContain('space_data_db_binding');
  });

  it('uses the supplied base-to-space mapping for BYODB pause scopes', () => {
    const query = buildComputedOutboxWakeupCandidatesQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_data',
        baseSpaceMapping: [{ baseId: 'bse_a', spaceId: 'spc_a' }],
      },
      120_000,
      500
    );

    expect(query.sql).toContain('jsonb_to_recordset(?::jsonb)');
    expect(query.sql).toContain('from "teable_data"."computed_update_outbox" as o');
    expect(query.sql).toContain('from "teable_data"."computed_update_pause_scope" as cps');
    expect(query.bindings).toEqual(['[{"base_id":"bse_a","space_id":"spc_a"}]', 500]);
  });
});

describe('buildComputedOutboxRoutedFilter', () => {
  it('excludes every BYODB-bound base from default storage, including disabled connections', () => {
    const filter = buildComputedOutboxRoutedFilter({ storage: 'default' });

    expect(filter.cte).toContain('routed_away as (');
    expect(filter.cte).toContain("sdb.mode = 'byodb'");
    expect(filter.cte).not.toContain('data_db_connection');
    expect(filter.cte).not.toContain("sdb.state = 'ready'");
    expect(filter.cte).not.toContain("dc.status = 'ready'");
    expect(filter.cte).not.toContain('deleted_time');
    expect(filter.condition('base_id')).toBe('base_id not in (select base_id from routed_away)');
    expect(filter.bindings).toEqual([]);
  });

  it('keeps only bases in the current space bindings on a BYODB storage', () => {
    const filter = buildComputedOutboxRoutedFilter({
      storage: 'byodb',
      internalSchema: 'teable_data',
      baseSpaceMapping: [{ baseId: 'bse_a', spaceId: 'spc_a' }],
    });

    expect(filter.cte).toContain('routable as (');
    expect(filter.cte).toContain('jsonb_to_recordset(?::jsonb)');
    expect(filter.condition('o.base_id')).toBe('o.base_id in (select base_id from routable)');
    expect(filter.bindings).toEqual(['[{"base_id":"bse_a","space_id":"spc_a"}]']);
  });
});

describe('buildComputedOutboxTaskStatesQuery', () => {
  it('schema-qualifies BYODB ledger tables so lookup does not depend on search_path', () => {
    const query = buildComputedOutboxTaskStatesQuery(
      { storage: 'byodb', internalSchema: 'teable_data' },
      ['cuo-1', 'cuo-2']
    );

    expect(query.sql).toContain('from "teable_data"."computed_update_dead_letter"');
    expect(query.sql).toContain('from "teable_data"."computed_update_outbox"');
    expect(query.bindings).toEqual([
      ['cuo-1', 'cuo-2'],
      ['cuo-1', 'cuo-2'],
    ]);
  });

  it('quotes default-storage tables without an internal schema', () => {
    const query = buildComputedOutboxTaskStatesQuery({ storage: 'default' }, ['cuo-1']);

    expect(query.sql).toContain('from "computed_update_dead_letter"');
    expect(query.sql).toContain('from "computed_update_outbox"');
    expect(query.sql).not.toContain('teable_');
  });
});

describe('buildComputedOutboxAnomalyListQuery', () => {
  it('schema-qualifies BYODB anomaly tables and keeps the routed-base filter', () => {
    const query = buildComputedOutboxAnomalyListQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_data',
        baseSpaceMapping: [{ baseId: 'bse_a', spaceId: 'spc_a' }],
      },
      120_000,
      50
    );

    expect(query.sql).toContain('from "teable_data"."computed_update_dead_letter"');
    expect(query.sql).toContain('from "teable_data"."computed_update_outbox" as o');
    expect(query.sql).toContain('from "teable_data"."computed_update_pause_scope" as cps');
    expect(query.sql).toContain('base_id in (select base_id from routable)');
    expect(query.bindings).toEqual([
      '[{"base_id":"bse_a","space_id":"spc_a"}]',
      '[{"base_id":"bse_a","space_id":"spc_a"}]',
      120_000,
      50,
    ]);
  });

  it('hides default-storage leftovers for any BYODB binding, including disabled connections', () => {
    const query = buildComputedOutboxAnomalyListQuery({ storage: 'default' }, 120_000, 50);

    expect(query.sql).toContain('base_id not in (select base_id from routed_away)');
    expect(query.sql).toContain("sdb.mode = 'byodb'");
    expect(query.sql).not.toContain('data_db_connection');
    expect(query.sql).not.toContain("dc.status = 'ready'");
  });
});

describe('buildComputedOutboxStaleRecoverySelectQuery', () => {
  it('schema-qualifies BYODB outbox and pause-scope tables', () => {
    const query = buildComputedOutboxStaleRecoverySelectQuery(
      {
        storage: 'byodb',
        internalSchema: 'teable_data',
        baseSpaceMapping: [{ baseId: 'bse_a', spaceId: 'spc_a' }],
      },
      'cuo-stale',
      120_000
    );

    expect(query.sql).toContain('from "teable_data"."computed_update_outbox" as o');
    expect(query.sql).toContain('from "teable_data"."computed_update_pause_scope" as cps');
    expect(query.bindings).toEqual([
      '[{"base_id":"bse_a","space_id":"spc_a"}]',
      'cuo-stale',
      120_000,
    ]);
  });
});

describe('buildComputedOutboxDeadLetterBatchSelectionQuery', () => {
  it('locks the entire exact problem group by id only in oldest-first order', () => {
    const query = buildComputedOutboxDeadLetterBatchSelectionQuery(
      { storage: 'byodb', internalSchema: 'teable_data' },
      {
        baseId: 'bse1',
        seedTableId: 'tbl1',
        errorSignature: 'statement timeout',
      }
    );

    expect(query.sql).toContain('select id as "taskId"');
    expect(query.sql).not.toContain('steps');
    expect(query.sql).toContain('from "teable_data"."computed_update_dead_letter"');
    expect(query.sql).toContain('base_id = ?');
    expect(query.sql).toContain('seed_table_id = ?');
    expect(query.sql).toContain(
      "regexp_replace(left(coalesce(last_error, ''), 500), '[0-9]+', '#', 'g') = ?"
    );
    expect(query.sql).toContain('order by failed_at asc, id asc');
    expect(query.sql).toContain('for update');
    expect(query.sql).not.toContain('limit ?');
    expect(query.sql).not.toContain('skip locked');
    expect(query.bindings).toEqual(['bse1', 'tbl1', 'statement timeout']);
  });

  it('normalizes a raw legacy signature so an older client still matches the group', () => {
    const query = buildComputedOutboxDeadLetterBatchSelectionQuery(
      { storage: 'default' },
      {
        baseId: 'bse1',
        seedTableId: 'tbl1',
        errorSignature:
          'Failed to create dirty table: error: could not create file "base/16385/t50_1262301": No space left on device',
      }
    );

    expect(query.bindings[2]).toBe(
      'Failed to create dirty table: error: could not create file "base/#/t#_#": No space left on device'
    );
  });
});

describe('normalizeComputedOutboxErrorSignature', () => {
  it('collapses digit runs so volatile numeric identifiers do not fragment groups', () => {
    expect(
      normalizeComputedOutboxErrorSignature('could not create file "base/16385/t50_1262301"')
    ).toBe('could not create file "base/#/t#_#"');
    expect(normalizeComputedOutboxErrorSignature(null)).toBe('');
  });

  it('keeps letter-based ids apart and stays idempotent', () => {
    const left = normalizeComputedOutboxErrorSignature('Field fld1Aa not found');
    const right = normalizeComputedOutboxErrorSignature('Field fld2Bb not found');
    expect(left).not.toBe(right);
    expect(normalizeComputedOutboxErrorSignature(left)).toBe(left);
  });

  it('truncates before collapsing, matching left(..., 500) in SQL', () => {
    const error = `${'9'.repeat(499)}ab`;
    expect(normalizeComputedOutboxErrorSignature(error)).toBe('#a');
  });
});

describe('buildComputedOutboxRecoveryPlanHash', () => {
  it('keeps equivalent recovered plans independently pending by task id', () => {
    expect(buildComputedOutboxRecoveryPlanHash('plan-a', 'cuo-1')).toBe(
      'plan-a:nolock:replay_cuo-1'
    );
    expect(buildComputedOutboxRecoveryPlanHash('plan-a:nolock:old', 'cuo-2')).toBe(
      'plan-a:nolock:replay_cuo-2'
    );
  });
});

describe('buildComputedOutboxLineageTaskLookupQuery', () => {
  it('unions the live, dead and history ledgers with a normalized projection', () => {
    const query = buildComputedOutboxLineageTaskLookupQuery({ storage: 'default' }, 'cuo123', true);

    expect(query.sql).toContain(`'live'::text as "source"`);
    expect(query.sql).toContain(`'dead'::text as "source"`);
    expect(query.sql).toContain(`'history'::text as "source"`);
    expect(query.sql).toContain('"computed_update_run_history"');
    // Spilled seeds count from the seed table only for live rows.
    expect(query.sql).toContain('"computed_update_outbox_seed"');
    expect(query.bindings).toEqual(['cuo123', 'cuo123', 'cuo123']);
  });

  it('skips the history arm when the ledger table is absent', () => {
    const query = buildComputedOutboxLineageTaskLookupQuery(
      { storage: 'default' },
      'cuo123',
      false
    );

    expect(query.sql).not.toContain('computed_update_run_history');
    expect(query.bindings).toEqual(['cuo123', 'cuo123']);
  });

  it('schema-qualifies byodb targets', () => {
    const query = buildComputedOutboxLineageTaskLookupQuery(
      { storage: 'byodb', internalSchema: 'teable_internal' },
      'cuo123',
      true
    );

    expect(query.sql).toContain('"teable_internal"."computed_update_outbox"');
    expect(query.sql).toContain('"teable_internal"."computed_update_dead_letter"');
    expect(query.sql).toContain('"teable_internal"."computed_update_run_history"');
  });
});

describe('buildComputedOutboxLineageRunChainQuery', () => {
  it('matches run lineage by run id and origin overlap, ordered by stage progress', () => {
    const query = buildComputedOutboxLineageRunChainQuery(
      { storage: 'default' },
      ['run-1', 'run-2'],
      true,
      200
    );

    expect(query.sql).toContain('t.run_id = any(?::text[])');
    expect(query.sql).toContain('t.origin_run_ids && ?::text[]');
    expect(query.sql).toContain('order by "runCompletedStepsBefore" asc');
    // 3 arms x (run ids, origin overlap) + limit
    expect(query.bindings).toHaveLength(7);
    expect(query.bindings.at(-1)).toBe(200);
  });

  it('clamps the chain limit', () => {
    const query = buildComputedOutboxLineageRunChainQuery(
      { storage: 'default' },
      ['run-1'],
      false,
      9999
    );
    expect(query.bindings.at(-1)).toBe(500);
  });
});

describe('buildComputedOutboxRunHistoryExistsQuery', () => {
  it('probes the schema-qualified regclass', () => {
    expect(
      buildComputedOutboxRunHistoryExistsQuery({
        storage: 'byodb',
        internalSchema: 'teable_internal',
      }).bindings
    ).toEqual(['teable_internal.computed_update_run_history']);
    expect(buildComputedOutboxRunHistoryExistsQuery({ storage: 'default' }).bindings).toEqual([
      'computed_update_run_history',
    ]);
  });
});
