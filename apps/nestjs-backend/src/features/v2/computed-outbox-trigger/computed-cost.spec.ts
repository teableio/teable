import { describe, expect, it } from 'vitest';
import { KyselyPGlite } from '../../../../../../packages/v2/adapter-db-postgres-pglite/src/kyselyPgliteBrowser';
import {
  buildComputedCostHistoryQuery,
  type ComputedCostHistoryRow,
} from '../../../global/computed-outbox-maintenance-query';
import { combineComputedCosts, COST_WINDOW_MS, summarizeComputedCosts } from './computed-cost';

const cost = {
  fieldId: 'result',
  computed: 1_000,
  changed: 10,
  requeued: 250,
  elapsedMs: 15_000,
  fullScan: true,
};
const batch = (parts: Partial<ComputedCostHistoryRow> = {}): ComputedCostHistoryRow => ({
  baseId: 'a',
  runId: 'run',
  rootRows: 10,
  sourceMs: 5_000,
  completedMs: 6_000,
  unfinished: false,
  steps: [{ tableId: 'orders', fieldIds: ['result'], cost: [cost] }],
  edges: [['key', 'result']],
  ...parts,
});

describe('computed field cost', () => {
  it('charges only committed work, folds continuation batches and times the last completed stage', () => {
    const summary = summarizeComputedCosts([
      batch({ completedMs: 66_000, rootRows: null, steps: [], edges: [] }),
      batch({ completedMs: 35_000, rootRows: null, edges: [[['source'], ['another', 'key']]] }),
      batch(),
      batch({ runId: 'r2' }),
      batch({ runId: 'r3' }),
    ]);
    expect(summary.partial).toBe(false);
    expect(summary.fields).toHaveLength(1);
    expect(summary.fields[0]).toMatchObject({
      fieldId: 'result',
      computed: 4_000,
      sourceRows: 30,
      changed: 40,
      requeued: 1_000,
      elapsedMs: 60_000,
      fullScanRuns: 3,
      maxLatencyMs: 61_000,
      alerts: expect.arrayContaining([
        'amplification',
        'lowYield',
        'requeue',
        'fullScans',
        'occupancy',
        'latency',
      ]),
    });
    expect(summary.fields[0].runs).toHaveLength(3);
    expect(summary.fields[0].runs[0]).toMatchObject({
      runId: 'run',
      path: ['source', 'key', 'result'],
      computed: 2_000,
      sourceRows: 10,
      changed: 20,
      requeued: 500,
      fullScan: true,
      elapsedMs: 30_000,
      latencyMs: 61_000,
    });
  });

  it('keeps measured work but suppresses ratios for fields with omitted batches', () => {
    const summary = summarizeComputedCosts([
      batch({
        rootRows: null,
        steps: [
          {
            tableId: 'orders',
            fieldIds: ['result', 'other'],
            cost: [{ ...cost, fieldId: 'other' }],
          },
        ],
      }),
      batch(),
    ]);
    expect(summary.partial).toBe(true);
    expect(summary.fields.find((field) => field.fieldId === 'result')).toMatchObject({
      computed: 1_000,
      changed: null,
      requeued: null,
      sourceRows: null,
      alerts: [],
      fullScanRuns: 1,
      runs: [{ changed: null, requeued: null, sourceRows: null, fullScan: true }],
    });
    expect(summary.fields.find((field) => field.fieldId === 'other')?.alerts).toContain('lowYield');
  });

  it('requires complete coverage to rule out scans and retains confirmed scan alerts', () => {
    const measured = batch({
      steps: [{ tableId: 'orders', fieldIds: ['result'], cost: [{ ...cost, fullScan: false }] }],
    });
    const missing = batch({
      rootRows: null,
      steps: [{ tableId: 'orders', fieldIds: ['result'] }],
    });
    expect(summarizeComputedCosts([measured]).fields[0]).toMatchObject({
      fullScanRuns: 0,
      runs: [{ fullScan: false }],
    });
    expect(summarizeComputedCosts([missing, measured]).fields[0]).toMatchObject({
      fullScanRuns: null,
      runs: [{ fullScan: null }],
    });
    const [field] = summarizeComputedCosts([
      measured,
      missing,
      ...['one', 'two', 'three'].map((runId) => batch({ runId })),
    ]).fields;
    expect(field.fullScanRuns).toBe(3);
    expect(field.alerts).toContain('fullScans');
  });

  it('does not turn an unmeasured run into a zero or invalidate measured run detail', () => {
    const summary = summarizeComputedCosts([
      batch({
        runId: 'unmeasured',
        steps: [{ tableId: 'orders', fieldIds: ['result'], cost: [] }],
      }),
      batch(),
    ]);
    expect(summary.partial).toBe(true);
    expect(summary.fields).toMatchObject([
      { computed: 1_000, alerts: [], changed: null, runs: [{ runId: 'run', changed: 10 }] },
    ]);
  });

  it('suppresses ratios for a capped payload without hiding known costs or other bases', () => {
    const summary = summarizeComputedCosts([
      batch({ rootRows: null, steps: null }),
      batch({ steps: [{ tableId: 'orders', cost: [{ ...cost, changed: 0 }] }] }),
      batch({ runId: 'complete' }),
      batch({ baseId: 'other' }),
    ]);
    expect(summary.partial).toBe(true);
    expect(summary.fields[0]).toMatchObject({
      computed: 2000,
      changed: null,
      requeued: null,
      sourceRows: null,
      alerts: [],
      runs: [
        { runId: 'run', computed: 1000, changed: null, requeued: null, sourceRows: null },
        { runId: 'complete', changed: 10, requeued: 250, sourceRows: 10 },
      ],
    });
    expect(summary.fields[1].alerts).toContain('lowYield');
  });

  it('keeps the distinct seed count of a root that merged before execution', () => {
    const root = batch({ rootRows: 1, originRunIds: ['absorbed'] });
    const inherited = batch({ rootRows: null, originRunIds: ['absorbed'] });
    const [field] = summarizeComputedCosts([inherited, root]).fields;
    expect(field).toMatchObject({ computed: 2000, sourceRows: 1, runs: [{ sourceRows: 1 }] });
    expect(field.alerts).toContain('amplification');
    const [shared] = summarizeComputedCosts([
      { ...inherited, originRunIds: ['absorbed', 'another'] },
      root,
    ]).fields;
    expect(shared.sourceRows).toBeNull();
    expect(shared.alerts).not.toContain('amplification');
  });

  it('charges a merged continuation once and waits for it on every origin in that base', () => {
    const shared = batch({
      runId: 'kept',
      originRunIds: ['absorbed'],
      rootRows: null,
      completedMs: 80_000,
    });
    const roots = [
      batch({ runId: 'kept' }),
      batch({ runId: 'absorbed' }),
      batch({ baseId: 'b', runId: 'absorbed' }),
    ];
    const [pending] = summarizeComputedCosts([{ ...shared, unfinished: true }, ...roots]).fields;
    expect(pending.runs.map((run) => run.latencyMs)).toEqual([null, null]);
    const [field, separate] = summarizeComputedCosts([shared, ...roots]).fields;
    expect(field.computed).toBe(3000);
    expect(field.sourceRows).toBeNull();
    expect(field.alerts).not.toContain('amplification');
    expect(field.runs).toMatchObject([
      { runId: 'kept', computed: 2000, latencyMs: 75_000, sourceRows: null },
      { runId: 'absorbed', computed: 1000, latencyMs: 75_000, sourceRows: 10 },
    ]);
    expect(separate.maxLatencyMs).toBe(1000);
  });

  it('keeps measured work but withholds completion times for capped lineage and its origins', () => {
    const summary = summarizeComputedCosts([
      batch({
        runId: 'successor',
        rootRows: null,
        originRunIds: ['run'],
        completedMs: 80_000,
        lineageIncomplete: true,
      }),
      batch(),
      batch({ baseId: 'separate' }),
    ]);
    expect(summary.partial).toBe(true);
    expect(summary.fields[0]).toMatchObject({
      computed: 2000,
      changed: 20,
      maxLatencyMs: null,
      runs: [
        { runId: 'successor', latencyMs: null },
        { runId: 'run', latencyMs: null },
      ],
    });
    expect(summary.fields[0].alerts).not.toContain('latency');
    expect(summary.fields[1].maxLatencyMs).toBe(1000);
  });

  it('connects same-record formulas across split stages without treating deferred fields as missing', () => {
    const summary = summarizeComputedCosts([
      batch({
        rootRows: null,
        steps: [
          { tableId: 'orders', fieldIds: ['result'], cost: [{ ...cost, sourceFieldIds: ['key'] }] },
        ],
        edges: [],
      }),
      batch({
        steps: [
          {
            tableId: 'orders',
            fieldIds: ['key'],
            cost: [{ ...cost, fieldId: 'key', sourceFieldIds: ['raw'] }],
          },
          { tableId: 'orders', fieldIds: ['result'], costFieldIds: [], cost: [] },
        ],
        edges: [],
      }),
    ]);
    expect(summary.partial).toBe(false);
    expect(summary.fields[0].runs[0].path).toEqual(['raw', 'key', 'result']);
  });

  it('preserves unknowns, incomplete runs and fan-in without charging every path', () => {
    const summary = summarizeComputedCosts([
      batch({
        rootRows: null,
        unfinished: true,
        edges: [
          ['a', 'key'],
          ['b', 'key'],
          ['key', 'result'],
        ],
        steps: [{ tableId: 'orders', cost: [{ ...cost, changed: null, requeued: null }] }],
      }),
      batch({ rootRows: null }),
      batch({
        baseId: 'b',
        sourceMs: null,
        edges: [
          ['result', 'key'],
          ['key', 'result'],
        ],
      }),
      batch({ runId: 'old', steps: [{ tableId: 'orders', fieldIds: ['result'] }] }),
      batch({
        runId: 'invalid',
        steps: [{ tableId: 'orders', cost: [{ ...cost, computed: -1 }] }],
      }),
    ]);
    expect(summary.partial).toBe(true);
    expect(summary.fields).toHaveLength(2);
    expect(summary.fields[0]).toMatchObject({
      baseId: 'a',
      alerts: [],
      computed: 2_000,
      changed: null,
      requeued: null,
      sourceRows: null,
      maxLatencyMs: null,
      runs: [expect.objectContaining({ path: ['key', 'result'], latencyMs: null })],
    });
    expect(summary.fields[1]).toMatchObject({
      baseId: 'b',
      computed: 1_000,
      changed: 10,
      maxLatencyMs: null,
    });
    const { overview } = combineComputedCosts([undefined, summarizeComputedCosts([batch()])]);
    expect(overview.partial).toBe(true);
  });

  it('keeps totals across the detail cap and prioritizes the alerted field above ordinary work', () => {
    const many = summarizeComputedCosts(
      Array.from({ length: 22 }, (_, i) => batch({ runId: `run${i}` }))
    );
    const ordinary = summarizeComputedCosts([
      batch({
        steps: [
          {
            tableId: 'orders',
            cost: Array.from({ length: 110 }, (_, i) => ({
              ...cost,
              fieldId: `cheap${i}`,
              computed: 1,
              changed: 1,
              requeued: 0,
              elapsedMs: 1,
            })),
          },
        ],
      }),
    ]);
    const { overview, alertCandidates } = combineComputedCosts([ordinary, many]);
    expect(overview.partial).toBe(true);
    expect(overview.fields).toHaveLength(100);
    expect(overview.fields[0]).toMatchObject({
      fieldId: 'result',
      computed: 22_000,
      sourceRows: 220,
      fullScanRuns: 22,
    });
    expect(overview.fields[0].runs).toHaveLength(20);
    expect(alertCandidates.map(({ fieldId }) => fieldId)).toEqual(['result']);
  });

  it('advances warnings by identity even when a partial sample interrupts the rotation', () => {
    const fieldIds = Array.from({ length: 102 }, (_, i) => `field${String(i).padStart(3, '0')}`);
    const sample = summarizeComputedCosts([
      batch({
        steps: [
          {
            tableId: 'orders',
            cost: fieldIds.map((fieldId, i) => ({ ...cost, fieldId, elapsedMs: i })),
          },
        ],
      }),
    ]);
    const first = combineComputedCosts([sample]);
    const partial = combineComputedCosts(
      [undefined, summarizeComputedCosts([batch()])],
      first.nextAlertCursor
    );
    const next = combineComputedCosts([sample], partial.nextAlertCursor);
    const cooled = new Set(fieldIds.slice(0, 100));
    const eligible = combineComputedCosts([sample], partial.nextAlertCursor, ({ fieldId }) =>
      cooled.has(fieldId)
    );

    expect(first.overview.partial).toBe(true);
    expect(first.overview.fields.map(({ fieldId }) => fieldId)).toEqual(
      fieldIds.slice(2).reverse()
    );
    expect(first.alertCandidates.map(({ fieldId }) => fieldId)).toEqual(fieldIds.slice(0, 100));
    expect(partial.alertCandidates.map(({ fieldId }) => fieldId)).toEqual(['result']);
    expect(next.overview).toEqual(first.overview);
    expect(next.alertCandidates.map(({ fieldId }) => fieldId)).toEqual([
      ...fieldIds.slice(100),
      ...fieldIds.slice(0, 98),
    ]);
    expect(eligible.overview).toEqual(first.overview);
    expect(eligible.alertCandidates.map(({ fieldId }) => fieldId)).toEqual(fieldIds.slice(100));
    expect(eligible.nextAlertCursor).toEqual(first.nextAlertCursor);
  });

  it('shares completion only along verified backfill predecessors within a storage target', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create schema tenant;
        create table tenant.computed_update_outbox (
          base_id text, run_id text, origin_run_ids text[], predecessor_task_id text
        );
        create table tenant.computed_update_dead_letter (like tenant.computed_update_outbox);
        create table tenant.computed_update_run_history (
          base_id text, run_id text, task_id text, predecessor_task_id text, stage_depth int,
          seed_table_id text default 'orders', change_type text default 'field-backfill',
          affected_field_ids text[] default '{result}', seed_record_count int default 0,
          origin_run_ids text[] default '{}', steps jsonb default '[]', edges jsonb default '[]',
          source_changed_at timestamptz default now() - interval '90 seconds', completed_at timestamptz
        );
        insert into tenant.computed_update_run_history
          (base_id, run_id, task_id, predecessor_task_id, stage_depth, completed_at) values
          ('a','run','first',null,0,now() - interval '80 seconds'),
          ('b','run','middle','first',1,now() - interval '40 seconds'),
          ('c','run','last','middle',2,now()),
          ('other','run','unrelated',null,0,now() - interval '70 seconds'),
          ('missing','run','orphan','absent',1,now());
        update tenant.computed_update_run_history set steps =
          '${JSON.stringify([{ tableId: 'orders', fieldIds: ['result'], cost: [cost] }])}';
        insert into tenant.computed_update_outbox values
          ('unrouted','run','{}','last'), ('next','run','{}','unrelated-task');
      `);
      const { sql, bindings } = buildComputedCostHistoryQuery(
        {
          storage: 'byodb',
          internalSchema: 'tenant',
          baseSpaceMapping: ['a', 'b', 'c', 'other', 'next', 'missing'].map((baseId) => ({
            baseId,
            spaceId: 'one',
          })),
        },
        COST_WINDOW_MS,
        32
      );
      let i = 0;
      const statement = sql.replaceAll('?', () => `$${++i}`);
      const read = async () => {
        const { rows } = await client.query<ComputedCostHistoryRow>(statement, bindings);
        const overview = summarizeComputedCosts(rows);
        const latency = Object.fromEntries(
          overview.fields.map((field) => [field.baseId, field.maxLatencyMs])
        );
        return { ...overview, latency };
      };
      const complete = await read();
      expect(complete.partial).toBe(true);
      expect(complete.latency).toEqual({
        a: 90_000,
        b: 90_000,
        c: 90_000,
        other: 20_000,
        missing: null,
      });
      for (const table of ['computed_update_outbox', 'computed_update_dead_letter']) {
        await client.exec(`insert into tenant.${table} values ('next','run','{}','last')`);
        const pending = await read();
        expect(pending.latency).toEqual({
          a: null,
          b: null,
          c: null,
          other: 20_000,
          missing: null,
        });
        expect(pending.fields.every((field) => field.computed === 1_000)).toBe(true);
        await client.exec(`delete from tenant.${table} where base_id = 'next'`);
      }
      await client.exec(`
        insert into tenant.computed_update_run_history
          (base_id,run_id,task_id,stage_depth,completed_at) values ('a','old','legacy',0,now());
        update tenant.computed_update_run_history
          set steps = jsonb_set(steps, '{0,cost,0,fullScan}', 'false') where task_id = 'first';
      `);
      const mixed = await read();
      expect(mixed.fields.find((field) => field.baseId === 'a')).toMatchObject({
        computed: 1_000,
        changed: null,
        fullScanRuns: null,
        runs: [{ runId: 'run', fullScan: false }],
      });
      expect(mixed.fields.find((field) => field.baseId === 'b')?.changed).toBe(10);

      await client.exec(`
        update tenant.computed_update_run_history set stage_depth = 0, run_id = 'repair',
          predecessor_task_id = 'first' where task_id = 'orphan';
      `);
      expect((await read()).latency.missing).toBe(90_000);
    } finally {
      await client.close();
    }
  });

  it('reads only routed history, excludes stale inputs and never treats a pending or dead run as complete', async () => {
    const { client } = await KyselyPGlite.create('memory://');
    try {
      await client.exec(`
        create schema "DataPlane";
        create table "base" (id text, space_id text);
        create table space_data_db_binding (space_id text, mode text);
        insert into "base" values ('moved', 'space');
        insert into space_data_db_binding values ('space','byodb');
        create table computed_update_outbox (
          base_id text, run_id text, origin_run_ids text[], predecessor_task_id text
        );
        create table computed_update_dead_letter (like computed_update_outbox);
        create table computed_update_run_history (
          base_id text, run_id text, task_id text, steps jsonb, edges jsonb, source_changed_at timestamp,
          completed_at timestamp, stage_depth int, predecessor_task_id text, seed_record_count int, origin_run_ids text[],
          change_type text, seed_table_id text, affected_field_ids text[]
        );
        insert into computed_update_run_history
        select b, 'run', b, '[]'::jsonb,
          '[{"fromFieldId":"key","toFieldId":"result","filterCondition":"private"}]'::jsonb,
          (now() - interval '1 minute') at time zone 'UTC',
          now() at time zone 'UTC', 0, null, 2, array['run']
        from unnest(array['moved','home','other']) b;
        insert into computed_update_run_history values ('home','old','old','[]','[]',null,
          (now() - interval '6 minutes') at time zone 'UTC',0,null,1,'{}');
        insert into computed_update_outbox values ('home','merged',array['run']);
        create table "DataPlane".computed_update_run_history as select * from computed_update_run_history;
        create table "DataPlane".computed_update_outbox (like computed_update_outbox);
        create table "DataPlane".computed_update_dead_letter (like computed_update_dead_letter);
        insert into "DataPlane".computed_update_dead_letter values ('moved','merged',array['run']);
      `);
      const query = async (target: Parameters<typeof buildComputedCostHistoryQuery>[0]) => {
        const { sql, bindings } = buildComputedCostHistoryQuery(target, COST_WINDOW_MS, 32);
        let i = 0;
        return (
          await client.query<ComputedCostHistoryRow>(
            sql.replaceAll('?', () => `$${++i}`),
            bindings
          )
        ).rows;
      };
      const normal = await query({ storage: 'default' });
      expect(normal).toHaveLength(2);
      expect(normal.find((row) => row.baseId === 'home')).toMatchObject({
        unfinished: true,
        rootRows: 2,
        edges: [['key', 'result']],
      });
      expect(normal.find((row) => row.baseId === 'other')?.unfinished).toBe(false);
      const tenant = await query({
        storage: 'byodb',
        internalSchema: 'DataPlane',
        baseSpaceMapping: [{ baseId: 'moved', spaceId: 'space' }],
      });
      expect(tenant).toMatchObject([{ baseId: 'moved', unfinished: true, rootRows: 2 }]);
      expect(tenant[0].completedMs - tenant[0].sourceMs!).toBe(60_000);

      // Repeated text compresses below the storage cap but expands on the wire.
      await client.exec(`update computed_update_run_history
        set steps = jsonb_build_array(jsonb_build_object('tableId', repeat('x', 180000)))
        where base_id = 'other'`);
      const bounded = await query({ storage: 'default' });
      expect(bounded.find((row) => row.baseId === 'other')).toMatchObject({
        steps: null,
        edges: [['key', 'result']],
      });
      expect(summarizeComputedCosts(bounded).partial).toBe(true);
    } finally {
      await client.close();
    }
  });
});
