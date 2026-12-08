/* eslint-disable @typescript-eslint/naming-convention */
import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import {
  TablePhysicalStats,
  TableQueryDecisionLogEntry,
  TableQueryIndexInspection,
  TableQueryObservationWindow,
  TableQueryRecommendation,
  TableQueryRiskPolicy,
  TableQueryShape,
  type TableQueryPublishedPlan,
} from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { PostgresQueryCompiler, sql } from 'kysely';
import type { Result } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PostgresTableQueryDecisionLogRepository,
  PostgresTableQueryObservationRepository,
  PostgresTableQueryRecommendationRepository,
} from './repositories';
import {
  ensureTableQueryObservationSchema,
  ensureTableQueryOpsSchema,
  type TableQueryObservationDatabase,
  type TableQueryOpsDatabase,
} from './schema';
const testDatabaseUrl = process.env.PRISMA_DATABASE_URL;
const describeWithPostgres = testDatabaseUrl ? describe : describe.skip;

const unwrap = <T, E>(result: Result<T, E>, label: string): T => {
  if (result.isErr()) {
    throw new Error(`${label}: ${JSON.stringify(result.error)}`);
  }
  return result.value;
};

describeWithPostgres('PostgresTableQueryRecommendationRepository', () => {
  let db: Kysely<TableQueryOpsDatabase>;

  beforeAll(async () => {
    db = await createV2PostgresDb<TableQueryOpsDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: {
          max: 1,
          allowExitOnIdle: true,
        },
      },
    });
    await ensureTableQueryOpsSchema(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('upserts open recommendations by table, shape, and policy', async () => {
    const tableId = `tblTqOpsRepo${process.pid}`;
    await sql`DELETE FROM table_query_recommendation WHERE table_id = ${tableId}`.execute(db);

    const repository = new PostgresTableQueryRecommendationRepository(db);
    const observation = unwrap(
      TableQueryObservationWindow.create({
        baseId: `bseTqOpsRepo${process.pid}`,
        tableId,
        windowStart: new Date('2026-06-01T00:00:00.000Z'),
        windowSizeSeconds: 300,
        shape: unwrap(
          TableQueryShape.create({
            queryKind: 'filter',
            whereShape: {
              conditionCount: 1,
              andDepth: 1,
              orDepth: 0,
              fields: [
                {
                  fieldId: 'fldTqOpsRepoText',
                  fieldType: 'singleLineText',
                  operatorFamily: 'text_contains',
                },
              ],
            },
            executionShape: {
              durationMs: 12_000,
              dbDurationMs: 11_500,
              timedOut: false,
              resultCountBucket: 'small',
            },
          }),
          'shape'
        ),
        requestCount: 6,
        slowCount: 6,
        timeoutCount: 0,
        dbErrorCount: 0,
        totalDurationMs: 72_000,
        maxDurationMs: 12_000,
      }),
      'observation'
    );
    const report = new TableQueryRiskPolicy()
      .evaluate({
        observation,
        physicalStats: unwrap(
          TablePhysicalStats.create({
            estimatedRows: 100_000,
            totalBytes: 1024,
          }),
          'physicalStats'
        ),
        indexInspection: unwrap(
          TableQueryIndexInspection.create({
            state: 'missing',
            usefulIndexes: [],
            missingIndexCandidates: [
              {
                fieldId: 'fldTqOpsRepoText',
                fieldDbName: 'fld_text',
                kind: 'gin_trgm',
                reason: 'text contains filter needs trigram index',
              },
            ],
            abnormalIndexes: [],
          }),
          'indexInspection'
        ),
      })
      .match(
        (value) => value,
        (error) => {
          throw new Error(`report: ${JSON.stringify(error)}`);
        }
      );

    const first = unwrap(
      TableQueryRecommendation.createOpen({
        observation,
        report,
        now: new Date('2026-06-01T00:05:00.000Z'),
      }),
      'firstRecommendation'
    );
    const second = unwrap(
      TableQueryRecommendation.createOpen({
        observation,
        report,
        now: new Date('2026-06-01T00:06:00.000Z'),
      }),
      'secondRecommendation'
    );

    const savedFirst = unwrap(await repository.save({} as never, first), 'saveFirst');
    const savedSecond = unwrap(await repository.save({} as never, second), 'saveSecond');
    const rows = await db
      .selectFrom('table_query_recommendation')
      .select(['id', 'shape_hash'])
      .where('table_id', '=', tableId)
      .execute();

    expect(first.snapshot().id).not.toBe(second.snapshot().id);
    expect(savedSecond.snapshot().id).toBe(savedFirst.snapshot().id);
    expect(rows).toEqual([{ id: savedFirst.snapshot().id, shape_hash: observation.shapeHash() }]);

    await sql`DELETE FROM table_query_recommendation WHERE table_id = ${tableId}`.execute(db);
  });
});
describeWithPostgres('PostgresTableQueryDecisionLogRepository', () => {
  let db: Kysely<TableQueryOpsDatabase>;

  beforeAll(async () => {
    db = await createV2PostgresDb<TableQueryOpsDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: {
          max: 1,
          allowExitOnIdle: true,
        },
      },
    });
    await ensureTableQueryOpsSchema(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('persists decisions, updates outcomes by id, and reads newest-first by scope', async () => {
    const tableId = `tblTqOpsDecision${process.pid}`;
    await sql`DELETE FROM table_query_decision_log WHERE table_id = ${tableId}`.execute(db);

    const repository = new PostgresTableQueryDecisionLogRepository(db);
    const now = new Date('2026-06-01T00:00:00.000Z');
    const entryAt = (decidedAt: Date) =>
      unwrap(
        TableQueryDecisionLogEntry.create({
          baseId: `bseTqOpsDecision${process.pid}`,
          tableId,
          scopeKey: 'scope-a',
          decision: {
            action: 'auto_accept',
            wouldAutoAccept: true,
            reasonCodes: ['auto_accept_criteria_met'],
            cooldownUntil: new Date(decidedAt.getTime() + 7 * 24 * 60 * 60 * 1000),
          },
          actor: 'system_policy',
          recommendationId: 'tqr_decision_spec',
          now: decidedAt,
        }),
        'entry'
      );

    const first = unwrap(await repository.save({} as never, entryAt(now)), 'saveFirst');
    const second = unwrap(
      await repository.save({} as never, entryAt(new Date(now.getTime() + 60_000))),
      'saveSecond'
    );

    const failed = unwrap(
      first.withOutcome('post_verify_failed', new Date(now.getTime() + 120_000)),
      'withOutcome'
    );
    const savedFailed = unwrap(await repository.save({} as never, failed), 'saveFailed');
    expect(savedFailed.snapshot().outcome).toBe('post_verify_failed');

    const entries = unwrap(
      await repository.findRecentByScope({} as never, {
        tableId,
        scopeKey: 'scope-a',
        limit: 10,
      }),
      'findRecentByScope'
    );
    expect(entries.map((entry) => entry.snapshot().id)).toEqual([
      second.snapshot().id,
      first.snapshot().id,
    ]);
    expect(entries[1].snapshot().outcome).toBe('post_verify_failed');
    expect(entries[0].snapshot().recommendationId).toBe('tqr_decision_spec');

    const otherScope = unwrap(
      await repository.findRecentByScope({} as never, {
        tableId,
        scopeKey: 'scope-b',
        limit: 10,
      }),
      'findOtherScope'
    );
    expect(otherScope).toEqual([]);

    await sql`DELETE FROM table_query_decision_log WHERE table_id = ${tableId}`.execute(db);
  });
});

describeWithPostgres('PostgresTableQueryObservationRepository', () => {
  let db: Kysely<TableQueryObservationDatabase>;

  beforeAll(async () => {
    db = await createV2PostgresDb<TableQueryObservationDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: {
          max: 1,
          allowExitOnIdle: true,
        },
      },
    });
    await ensureTableQueryObservationSchema(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('identifies a missing published shard before the first observation initializes it', async () => {
    const legacy = await createV2PostgresDb<TableQueryObservationDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: { max: 1 },
      },
    });
    try {
      await sql`set search_path to pg_catalog`.execute(legacy);
      const result = await new PostgresTableQueryObservationRepository(
        legacy
      ).findPublishedQueryWorkload({} as never, {
        baseId: 'legacy',
        since: new Date(0),
        until: new Date(),
        sortBy: 'requestCount',
        limit: 1,
      });
      expect(result.isErr() && result.error.code).toBe('published_query.observation_table_missing');
    } finally {
      await legacy.destroy();
    }
  });

  it('retains diagnostic fingerprints without persisting unsampled SQL text', async () => {
    const tableId = `tblTqOpsDiagnostics${process.pid}`;
    const metadata = {
      source: 'base_sql_executor',
      statementKind: 'select',
      fingerprint: 'neutral-shape',
      parameterCount: 0,
      sampled: false,
    };
    const sampled = {
      source: 'sql_sampler',
      statementKind: 'select',
      fingerprint: 'sampled-shape',
      parameterCount: 1,
      sampled: true,
      normalizedSql: 'SELECT $1',
    };
    const observation = unwrap(
      TableQueryObservationWindow.create({
        tableId,
        baseId: `bseTqOpsDiagnostics${process.pid}`,
        windowStart: new Date('2026-06-01T00:00:00Z'),
        windowSizeSeconds: 300,
        shape: unwrap(
          TableQueryShape.create({
            queryKind: 'recordList',
            executionShape: { durationMs: 10, timedOut: false },
          }),
          'shape'
        ),
        requestCount: 1,
        slowCount: 0,
        timeoutCount: 0,
        dbErrorCount: 0,
        totalDurationMs: 10,
        maxDurationMs: 10,
        sqlDiagnostics: [{ ...metadata, normalizedSql: "SELECT 'private-sentinel'" }, sampled],
      }),
      'observation'
    );
    const repository = new PostgresTableQueryObservationRepository(db);
    try {
      unwrap(await repository.record({} as never, observation), 'record');
      const stored = await db
        .selectFrom('table_query_observation_shard')
        .select('sql_diagnostics')
        .where('table_id', '=', tableId)
        .executeTakeFirstOrThrow();
      expect(stored.sql_diagnostics).toEqual([metadata, sampled]);
      const recent = unwrap(
        await repository.findRecent({} as never, {
          tableId,
          since: new Date('2026-06-01T00:00:00Z'),
          limit: 1,
        }),
        'findRecent'
      );
      expect(recent[0].snapshot().sqlDiagnostics).toEqual([metadata, sampled]);
      const metadataOnly = unwrap(
        TableQueryObservationWindow.create({
          ...observation.snapshot(),
          shape: observation.shape(),
          sqlDiagnostics: [metadata],
        }),
        'metadataOnly'
      );
      unwrap(await repository.record({} as never, metadataOnly), 'recordMetadataOnly');
      const retained = await db
        .selectFrom('table_query_observation_shard')
        .select('sql_diagnostics')
        .where('table_id', '=', tableId)
        .executeTakeFirstOrThrow();
      expect(retained.sql_diagnostics).toEqual([metadata, sampled]);
    } finally {
      await sql`DELETE FROM table_query_observation_shard WHERE table_id = ${tableId}`.execute(db);
    }
  });

  it('ranks published workload across shards and windows without storing execution inputs', async () => {
    const tableId = `tblTqOpsPublished${process.pid}`;
    const otherTableId = `${tableId}Other`;
    const baseId = `bseTqOpsPublished${process.pid}`;
    const spaceId = `spcTqOpsPublished${process.pid}`;
    const since = new Date('2026-06-01T00:00:00Z');
    const later = new Date('2026-06-01T00:05:00Z');
    const until = new Date('2026-06-01T00:10:00Z');
    const queryId = 'qlb0123456789abcdef';
    const secret = 'private-published-execution-sentinel';
    const makeWindow = (input: {
      tableId?: string;
      baseId?: string;
      spaceId?: string;
      start?: Date;
      queryId?: string;
      revision?: number;
      structureHash?: string;
      executionScope?: 'restricted' | 'unrestricted';
      duration: number;
      legacy?: boolean;
      evidence?: TableQueryPublishedPlan;
      observedAtMs?: number;
    }) =>
      unwrap(
        TableQueryObservationWindow.create({
          tableId: input.tableId ?? tableId,
          baseId: input.baseId ?? baseId,
          spaceId: input.spaceId ?? spaceId,
          windowStart: input.start ?? since,
          windowSizeSeconds: 300,
          shapeHash: 'caller-override',
          shape: unwrap(
            TableQueryShape.create({
              queryKind: 'search',
              searchShape: { fieldCount: 40, allFields: true, valueLengthBucket: 'medium' },
              publishedQuery: input.legacy
                ? undefined
                : {
                    queryId: input.queryId ?? queryId,
                    revision: input.revision ?? 1,
                    executionScope: input.executionScope ?? 'unrestricted',
                    structureHash: input.structureHash ?? 'a'.repeat(64),
                    label: secret,
                  },
              recordId: secret,
              executionShape: {
                durationMs: input.duration,
                timedOut: false,
                resultCountBucket: 'small',
              },
            }),
            'shape'
          ),
          requestCount: 1,
          slowCount: input.legacy ? 1 : 0,
          timeoutCount: 0,
          dbErrorCount: 0,
          totalDurationMs: input.duration,
          maxDurationMs: input.duration,
          sqlDiagnostics: input.legacy
            ? undefined
            : [
                {
                  source: 'sql_sampler',
                  statementKind: 'select',
                  fingerprint: secret,
                  parameterCount: 1,
                  sampled: true,
                  normalizedSql: secret,
                },
              ],
          publishedQueryPlan: input.evidence,
          publishedQueryPlanObservedAtMs: input.observedAtMs,
        }),
        'published observation'
      );
    const candidateSignature = 'c'.repeat(64);
    const firstPlan = {
      scan: 'sequential',
      scope: 'unrestricted',
      indexCoverage: 'uncovered',
      candidateSignature,
      totalCost: 100,
    } as const;
    const lastPlan = {
      scan: 'index',
      scope: 'unrestricted',
      indexCoverage: 'covered',
      matchingIndexUsed: true,
      candidateSignature,
      totalCost: 10,
    } as const;
    const lastPlanWithPrivateData = { ...lastPlan, actorId: secret };
    const publishedInsertTables: string[][] = [];
    const repository = new PostgresTableQueryObservationRepository(
      db.withPlugin({
        transformQuery({ node, queryId }) {
          if (node.kind === 'InsertQueryNode') {
            const query = new PostgresQueryCompiler().compileQuery(node, queryId);
            if (query.sql.startsWith('insert into "table_query_published_observation_shard"')) {
              publishedInsertTables.push(
                query.parameters.filter(
                  (value): value is string => value === tableId || value === otherTableId
                )
              );
            }
          }
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      })
    );
    const context = {} as never;
    try {
      const first = makeWindow({ duration: 2, evidence: firstPlan, observedAtMs: 100 });
      const sameShape = makeWindow({
        duration: 3,
        evidence: lastPlanWithPrivateData,
        observedAtMs: 200,
      });
      const nextWindow = makeWindow({ duration: 6, start: later });
      expect(first.shapeHash()).toBe(sameShape.shapeHash());
      expect(first.shapeHash()).toBe(nextWindow.shapeHash());
      expect(first.shapeHash()).not.toBe('caller-override');

      unwrap(await repository.record(context, sameShape), 'record same shape');
      unwrap(await repository.record(context, first), 'record earlier evidence out of order');
      unwrap(
        await repository.record(
          context,
          makeWindow({ duration: 4, evidence: { ...lastPlan, totalCost: Number.NaN } })
        ),
        'record despite invalid optional evidence'
      );
      unwrap(
        await repository.recordBatch(context, {
          writerId: 'another-writer',
          observations: [
            makeWindow({ duration: 5 }),
            nextWindow,
            makeWindow({ duration: 30, revision: 2 }),
            makeWindow({ duration: 8, structureHash: 'b'.repeat(64) }),
            makeWindow({ duration: 9, executionScope: 'restricted' }),
            makeWindow({ duration: 10, tableId: otherTableId }),
            makeWindow({ duration: 11, spaceId: `${spaceId}Other` }),
            makeWindow({ duration: 90, baseId: `${baseId}Other` }),
            makeWindow({ duration: 80, start: until }),
            makeWindow({ duration: 7, queryId: 'qlbfedcba9876543210' }),
            makeWindow({ duration: 50, legacy: true }),
          ],
        }),
        'record other shards and scopes'
      );
      const batchTables = publishedInsertTables.find((tables) => tables.includes(otherTableId));
      expect(batchTables).toHaveLength(10);
      expect(batchTables?.slice(0, -2)).toEqual(Array(8).fill(tableId));
      expect(batchTables?.slice(-2)).toEqual([otherTableId, tableId]);
      const input = { baseId, since, until, limit: 10 };
      const byCount = unwrap(
        await repository.findPublishedQueryWorkload(context, { ...input, sortBy: 'requestCount' }),
        'rank by count'
      );
      expect(byCount).toHaveLength(7);
      expect(byCount[0]).toMatchObject({
        spaceId,
        baseId,
        tableId,
        queryId,
        revision: 1,
        shapeHash: first.shapeHash(),
        requestCount: 5,
        totalDurationMs: 20,
        maxDurationMs: 6,
        windowStart: later,
        publishedQueryPlan: lastPlan,
        publishedQueryPlans: { covered: lastPlan, uncovered: firstPlan },
      });
      expect(byCount.slice(1).map(({ requestCount }) => requestCount)).toEqual([1, 1, 1, 1, 1, 1]);
      const byDuration = unwrap(
        await repository.findPublishedQueryWorkload(context, {
          ...input,
          tableId,
          limit: 1,
          sortBy: 'totalDurationMs',
        }),
        'rank by elapsed time'
      );
      expect(byDuration).toMatchObject([{ revision: 2, requestCount: 1, totalDurationMs: 30 }]);
      const onlyOtherTable = unwrap(
        await repository.findPublishedQueryWorkload(context, {
          ...input,
          tableId: otherTableId,
          sortBy: 'requestCount',
        }),
        'scope by table'
      );
      expect(onlyOtherTable).toMatchObject([{ tableId: otherTableId, requestCount: 1 }]);

      const stored = await db
        .selectFrom('table_query_published_observation_shard')
        .select(['shape', 'plan', 'covered_plan', 'uncovered_plan'])
        .where('table_id', '=', tableId)
        .execute();
      expect(stored.length).toBeGreaterThan(1);
      expect(JSON.stringify(stored)).not.toContain(secret);
      expect(JSON.stringify(byCount)).not.toContain('resultCountBucket');
      const legacyStored = await db
        .selectFrom('table_query_observation_shard')
        .select('shape_hash')
        .where('table_id', 'in', [tableId, otherTableId])
        .execute();
      expect(legacyStored).toEqual([{ shape_hash: 'caller-override' }]);
      const recent = unwrap(
        await repository.findRecent(context, { since, tableId, limit: 10 }),
        'managed observation reader'
      );
      expect(recent.map((window) => window.shapeHash())).toEqual(['caller-override']);
      const heat = unwrap(
        await repository.findSearchHeatByTable(context, {
          since,
          minSlowCount: 1,
          limit: 100,
          wideSearchFields: 30,
        }),
        'managed search heat'
      );
      expect(heat.find((row) => row.tableId === tableId)?.requestCount).toBe(1);

      unwrap(await repository.pruneBefore(later), 'prune published shards');
      const retained = unwrap(
        await repository.findPublishedQueryWorkload(context, { ...input, sortBy: 'requestCount' }),
        'read after prune'
      );
      expect(retained).toMatchObject([
        { tableId, requestCount: 1, totalDurationMs: 6, windowStart: later },
      ]);
      expect(retained[0]?.publishedQueryPlan).toBeUndefined();
      expect(retained[0]?.publishedQueryPlans).toBeUndefined();
    } finally {
      await sql`DELETE FROM table_query_observation_shard WHERE table_id IN (${tableId}, ${otherTableId})`.execute(
        db
      );
      await sql`DELETE FROM table_query_published_observation_shard WHERE table_id IN (${tableId}, ${otherTableId})`.execute(
        db
      );
    }
  });

  it('persists batches in writer shards and aggregates them into logical windows', async () => {
    const tableId = `tblTqOpsObservation${process.pid}`;
    const otherTableId = `tblTqOpsObservationBatch${process.pid}`;
    const baseId = `bseTqOpsObservation${process.pid}`;
    const windowStart = new Date('2026-06-01T00:00:00.000Z');
    await sql`DELETE FROM table_query_observation_shard WHERE table_id IN (${tableId}, ${otherTableId})`.execute(
      db
    );

    const shape = unwrap(
      TableQueryShape.create({
        queryKind: 'filter',
        whereShape: {
          conditionCount: 1,
          andDepth: 1,
          orDepth: 0,
          fields: [
            {
              fieldId: 'fldTqOpsObservationText',
              fieldType: 'singleLineText',
              operatorFamily: 'text_contains',
            },
          ],
        },
        executionShape: {
          durationMs: 100,
          dbDurationMs: 80,
          timedOut: false,
          resultCountBucket: 'small',
        },
      }),
      'shape'
    );
    const observation = (
      targetTableId: string,
      requestCount: number,
      totalDurationMs: number,
      maxDurationMs: number,
      observedAt: Date = windowStart,
      spaceId?: string
    ) =>
      unwrap(
        TableQueryObservationWindow.create({
          spaceId,
          baseId,
          tableId: targetTableId,
          windowStart: observedAt,
          windowSizeSeconds: 300,
          shape,
          requestCount,
          slowCount: requestCount - 1,
          timeoutCount: requestCount > 2 ? 1 : 0,
          dbErrorCount: requestCount > 2 ? 1 : 0,
          totalDurationMs,
          maxDurationMs,
          totalDbDurationMs: totalDurationMs - 10,
          maxDbDurationMs: maxDurationMs - 5,
        }),
        'observation'
      );

    const repository = new PostgresTableQueryObservationRepository(db, {
      directWriterId: 'direct',
    });
    unwrap(
      await repository.recordBatch({} as never, {
        writerId: 'writer-a',
        observations: [observation(tableId, 2, 200, 120), observation(otherTableId, 1, 90, 90)],
      }),
      'recordBatchA'
    );
    unwrap(
      await repository.recordBatch({} as never, {
        writerId: 'writer-b',
        observations: [observation(tableId, 3, 450, 200, windowStart, 'spc-observation')],
      }),
      'recordBatchB'
    );
    unwrap(
      await repository.record({} as never, observation(otherTableId, 1, 80, 80)),
      'recordDirect'
    );

    const physicalRows = await db
      .selectFrom('table_query_observation_shard')
      .select(['writer_id', 'request_count'])
      .where('table_id', '=', tableId)
      .orderBy('writer_id')
      .execute();
    expect(physicalRows).toEqual([
      { writer_id: 'writer-a', request_count: 2 },
      { writer_id: 'writer-b', request_count: 3 },
    ]);
    const otherTableRows = await db
      .selectFrom('table_query_observation_shard')
      .select('writer_id')
      .where('table_id', '=', otherTableId)
      .orderBy('writer_id')
      .execute();
    expect(otherTableRows).toEqual([{ writer_id: 'direct' }, { writer_id: 'writer-a' }]);

    const logical = unwrap(
      await repository.findRecent({} as never, {
        since: new Date('2026-05-31T23:59:00.000Z'),
        limit: 10,
        tableId,
      }),
      'findRecent'
    );
    expect(logical).toHaveLength(1);
    expect(logical[0].snapshot()).toMatchObject({
      spaceId: 'spc-observation',
      requestCount: 5,
      slowCount: 3,
      timeoutCount: 1,
      dbErrorCount: 1,
      totalDurationMs: 650,
      maxDurationMs: 200,
      totalDbDurationMs: 630,
      maxDbDurationMs: 195,
    });
    const searchShape = unwrap(
      TableQueryShape.create({
        queryKind: 'search',
        executionShape: {
          durationMs: 25,
          timedOut: false,
          resultCountBucket: 'small',
        },
      }),
      'searchShape'
    );
    const searchObservation = (observedAt: Date) =>
      unwrap(
        TableQueryObservationWindow.create({
          baseId,
          tableId,
          windowStart: observedAt,
          windowSizeSeconds: 300,
          shape: searchShape,
          requestCount: 1,
          slowCount: 0,
          timeoutCount: 0,
          dbErrorCount: 0,
          totalDurationMs: 25,
          maxDurationMs: 25,
        }),
        'searchObservation'
      );
    unwrap(
      await repository.recordBatch({} as never, {
        writerId: 'writer-a',
        observations: [
          searchObservation(new Date('2026-04-01T00:00:00.000Z')),
          searchObservation(new Date('2026-04-02T00:00:00.000Z')),
        ],
      }),
      'recordSearchActivity'
    );
    unwrap(
      await repository.recordBatch({} as never, {
        writerId: 'writer-a',
        observations: [observation(tableId, 1, 50, 50, new Date('2026-04-01T00:00:00.000Z'))],
      }),
      'recordExpired'
    );
    expect(
      unwrap(await repository.pruneBefore(new Date('2026-05-01T00:00:00.000Z')), 'pruneBefore')
    ).toBe(2);
    const remaining = await db
      .selectFrom('table_query_observation_shard')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('table_id', '=', tableId)
      .executeTakeFirstOrThrow();
    expect(Number(remaining.count)).toBe(3);
    const retainedSearch = await db
      .selectFrom('table_query_observation_shard')
      .select('window_start')
      .where('table_id', '=', tableId)
      .where('query_kind', '=', 'search')
      .execute();
    expect(retainedSearch).toEqual([{ window_start: new Date('2026-04-02T00:00:00.000Z') }]);
    const batchTableId = `tblTqOpsObservationPrune${process.pid}`;
    await sql`
      INSERT INTO table_query_observation_shard (
        base_id, table_id, query_kind, shape_hash, window_start, writer_id,
        window_size_seconds, request_count, slow_count, timeout_count, db_error_count,
        total_duration_ms, max_duration_ms, shape
      )
      SELECT
        ${baseId},
        ${batchTableId},
        'filter',
        'shape-' || value,
        '2026-03-01T00:00:00.000Z'::timestamptz + value * interval '1 second',
        'writer-batch',
        300, 1, 0, 0, 0, 10, 10, '{}'::jsonb
      FROM generate_series(1, 1001) AS value
    `.execute(db);
    expect(
      unwrap(await repository.pruneBefore(new Date('2026-05-01T00:00:00.000Z')), 'pruneBatch')
    ).toBe(1001);
    const prunedBatch = await db
      .selectFrom('table_query_observation_shard')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('table_id', '=', batchTableId)
      .executeTakeFirstOrThrow();
    expect(Number(prunedBatch.count)).toBe(0);

    await sql`DELETE FROM table_query_observation_shard WHERE table_id IN (${tableId}, ${otherTableId})`.execute(
      db
    );
  });

  it('drains published rows across separate bounded passes after managed pruning times out', async () => {
    const tableId = `tblTqOpsObservationPruneFailure${process.pid}`;
    await sql`
      INSERT INTO table_query_observation_shard (
        base_id, table_id, query_kind, shape_hash, window_start, writer_id,
        window_size_seconds, request_count, slow_count, timeout_count, db_error_count,
        total_duration_ms, max_duration_ms, shape
      )
      SELECT
        'bse-prune-failure',
        ${tableId},
        'filter',
        'shape-' || value,
        '1899-01-01T00:00:00.000Z'::timestamptz + value * interval '1 second',
        'writer-prune-failure',
        300, 1, 0, 0, 0, 10, 10, '{}'::jsonb
      FROM generate_series(1, 1001) AS value
    `.execute(db);
    await sql`
      INSERT INTO table_query_published_observation_shard (
        base_id, table_id, query_id, revision, shape_hash, window_start, writer_id,
        request_count, total_duration_ms, max_duration_ms, shape
      )
      SELECT
        'bse-prune-failure', ${tableId}, 'qlb0123456789abcdef', 1, 'shape-' || value,
        '1899-01-01T00:00:00.000Z'::timestamptz + value * interval '1 second',
        'writer-prune-failure', 1, 10, 10, '{}'::jsonb
      FROM generate_series(1, 10001) AS value
    `.execute(db);
    await sql`
      CREATE OR REPLACE FUNCTION table_query_observation_prune_failure_test()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF OLD.table_id LIKE 'tblTqOpsObservationPruneFailure%'
          AND OLD.shape_hash = 'shape-1001' THEN
          RAISE EXCEPTION 'forced second prune batch timeout' USING ERRCODE = '57014';
        END IF;
        RETURN OLD;
      END
      $$
    `.execute(db);
    await sql`
      DROP TRIGGER IF EXISTS table_query_observation_prune_failure_test
      ON table_query_observation_shard
    `.execute(db);
    await sql`
      CREATE TRIGGER table_query_observation_prune_failure_test
      BEFORE DELETE ON table_query_observation_shard
      FOR EACH ROW EXECUTE FUNCTION table_query_observation_prune_failure_test()
    `.execute(db);

    try {
      const locks: Array<{ operation: string; key: unknown }> = [];
      const repository = new PostgresTableQueryObservationRepository(
        db.withPlugin({
          transformQuery({ node, queryId }) {
            if (node.kind === 'RawNode') {
              const query = new PostgresQueryCompiler().compileQuery(node, queryId);
              const operation = query.sql.match(/pg_(try_advisory_lock|advisory_unlock)\(/)?.[1];
              if (operation) locks.push({ operation, key: query.parameters[0] });
            }
            return node;
          },
          async transformResult({ result }) {
            return result;
          },
        })
      );
      const result = await repository.pruneBefore(new Date('1900-01-01T00:00:00.000Z'));
      expect(result.isErr()).toBe(true);
      const remaining = await db
        .selectFrom('table_query_observation_shard')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('table_id', '=', tableId)
        .executeTakeFirstOrThrow();
      expect(Number(remaining.count)).toBe(1);
      const publishedRemaining = await db
        .selectFrom('table_query_published_observation_shard')
        .select('shape_hash')
        .where('table_id', '=', tableId)
        .execute();
      expect(publishedRemaining).toEqual([]);
      const managed = 'teable:table_query_observation:prune';
      const published = 'teable:table_query_published_observation:prune';
      expect(locks).toEqual([
        { operation: 'try_advisory_lock', key: managed },
        { operation: 'advisory_unlock', key: managed },
        { operation: 'try_advisory_lock', key: published },
        { operation: 'advisory_unlock', key: published },
        { operation: 'try_advisory_lock', key: published },
        { operation: 'advisory_unlock', key: published },
      ]);
    } finally {
      await sql`
        DROP TRIGGER IF EXISTS table_query_observation_prune_failure_test
        ON table_query_observation_shard
      `.execute(db);
      await sql`DROP FUNCTION IF EXISTS table_query_observation_prune_failure_test()`.execute(db);
      await sql`DELETE FROM table_query_observation_shard WHERE table_id = ${tableId}`.execute(db);
      await sql`DELETE FROM table_query_published_observation_shard WHERE table_id = ${tableId}`.execute(
        db
      );
    }
  });
});
