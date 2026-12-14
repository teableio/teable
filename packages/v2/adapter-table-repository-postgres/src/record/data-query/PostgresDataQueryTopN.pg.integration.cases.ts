import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import {
  inspectMatchingPublishedQueryIndexes,
  inspectPublishedQueryEvidence,
  readPublishedQueryRelationIndexes,
} from '@teable/v2-adapter-table-query-ops-postgres';
import {
  ActorId,
  buildRecordConditionSpec,
  DefaultTableMapper,
  type ITablePersistenceDTO,
  type RecordQueryPluginScope,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  DataQueryDefinition,
  DataQueryRelationBinding,
  type BoundDataQuery,
} from '@teable/v2-data-query';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { TableQueryShapeInput } from '@teable/v2-table-query-ops';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { CompiledQuery, sql, type Kysely } from 'kysely';
import type { Result } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresDataQueryExecutor } from './PostgresDataQueryExecutor';
import {
  projectPublishedDataQueryPlan,
  type PublishedDataQueryCatalogRead,
  type PublishedDataQueryPlan,
} from './publishedDataQueryPlan';

const integrationEnabled = process.env.TEABLE_V2_RUN_PG_INTEGRATION === '1';

const baseId = `bse${'t'.repeat(16)}`;
const tableId = `tbl${'t'.repeat(16)}`;
const categoryId = `fld${'t'.repeat(16)}`;
const scoreId = `fld${'u'.repeat(16)}`;
const cohortId = `fld${'v'.repeat(16)}`;
const schema = `topn_${process.pid}`;
const physicalTable = 'ranked_records';
const relation = `${schema}.${physicalTable}`;
const context = {
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create(`usr${'t'.repeat(16)}`)._unsafeUnwrap(),
};
const tableDto: ITablePersistenceDTO = {
  id: tableId,
  baseId,
  name: 'Top-N scale fixture',
  dbTableName: relation,
  primaryFieldId: categoryId,
  fields: [
    { id: categoryId, name: 'Category', type: 'singleLineText', dbFieldName: 'category' },
    { id: cohortId, name: 'Cohort', type: 'singleLineText', dbFieldName: 'cohort' },
    {
      id: scoreId,
      name: 'Score',
      type: 'number',
      dbFieldName: 'score',
      options: { formatting: { type: 'decimal', precision: 0 } },
    },
  ],
  views: [{ id: `viw${'t'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
};

function requireOk<T, E extends { message: string }>(result: Result<T, E>): T {
  if (result.isErr()) throw new Error(result.error.message, { cause: result.error });
  return result.value;
}

type Db = Kysely<V1TeableDatabase>;

async function explainPublishedPlan(data: Db, compiled: Pick<CompiledQuery, 'sql' | 'parameters'>) {
  const explained = await data.executeQuery<{ 'QUERY PLAN': unknown }>(
    CompiledQuery.raw(`explain (format json, verbose) ${compiled.sql}`, compiled.parameters)
  );
  const plan = projectPublishedDataQueryPlan(explained.rows[0]?.['QUERY PLAN'], {
    schema,
    tableName: physicalTable,
  });
  if (!plan) throw new Error('Expected a scan of the fixture table');
  return plan;
}

export const registerTopNPostgresCases = () =>
  describe.skipIf(!integrationEnabled)('PostgresDataQueryExecutor topN integration', () => {
    let container: StartedPostgreSqlContainer | undefined;
    let db: Db | undefined;
    let executor: PostgresDataQueryExecutor;
    let sampleTime = 0;
    const table = new DefaultTableMapper().toDomain(tableDto)._unsafeUnwrap();

    beforeAll(async () => {
      if (!integrationEnabled) return;
      container = await new PostgreSqlContainer(
        process.env.TEABLE_V2_TEST_PG_IMAGE ?? 'postgres:16-alpine'
      ).start();
      db = await createV2PostgresDb<V1TeableDatabase>({
        pg: { connectionString: container.getConnectionUri(), pool: { max: 1 } },
      });
      sampleTime = performance.now();
      executor = new PostgresDataQueryExecutor(db, { cursorSigningKey: 'test-cursor-signing-key' });
      await sql`create schema ${sql.id(schema)}`.execute(db);
      await sql`create table ${sql.id(schema, physicalTable)} (
      __id text primary key,
      category text not null,
      cohort text not null,
      score double precision
    )`.execute(db);
      await sql`insert into ${sql.id(schema, physicalTable)} (__id, category, cohort, score)
      select 'rec' || lpad(n::text, 16, '0'),
        'customer-' || ((n - 1) / 100 % 10)::text,
        case when n % 100 = 0 then 'rare' else 'common' end,
        case when n % 17 = 0 then null else (n - 1) / 1000 end
      from generate_series(1, 20000) as n`.execute(db);
      await sql`analyze ${sql.id(schema, physicalTable)}`.execute(db);
    }, 120_000);

    afterAll(async () => {
      await db?.destroy();
      await container?.stop();
    });

    it('samples exact published reads across a real index change and under a restricted scope', async () => {
      const data = db!;
      const definition = requireOk(
        DataQueryDefinition.create({
          version: 5,
          kind: 'records',
          tableId,
          filter: { fieldId: cohortId, operator: 'is', value: 'rare' },
          select: [
            { fieldId: categoryId, alias: 'category' },
            { fieldId: scoreId, alias: 'score' },
            { system: 'id', alias: 'id' },
          ],
          sort: [{ fieldId: scoreId, order: 'desc', nulls: 'last' }],
          page: { limit: 10 },
        })
      );
      const query = requireOk(definition.bind({}));
      const recordSpec = requireOk(
        buildRecordConditionSpec(table, {
          fieldId: categoryId,
          operator: 'is',
          value: 'customer-9',
        })
      );
      const columns = new Map([
        [cohortId, 'cohort'],
        [scoreId, 'score'],
      ]);
      const shape: Pick<TableQueryShapeInput, 'publishedQuery' | 'whereShape' | 'orderShape'> = {
        publishedQuery: {
          queryId: 'published-fixture',
          revision: 1,
          executionScope: 'unrestricted',
          indexable: true,
        },
        whereShape: {
          conditionCount: 1,
          andDepth: 0,
          orDepth: 0,
          fields: [
            {
              fieldId: cohortId,
              fieldType: 'singleLineText',
              operatorFamily: 'equality',
              sourceKind: 'direct_field',
            },
          ],
        },
        orderShape: {
          fields: [{ fieldId: scoreId, direction: 'desc', nulls: 'last', source: 'sort' }],
        },
      };
      const coverage = async (tableName = physicalTable) =>
        inspectPublishedQueryEvidence(
          await readPublishedQueryRelationIndexes(data, schema, tableName),
          columns,
          shape
        );
      const catalog = vi.fn<PublishedDataQueryCatalogRead>((connection, relation) =>
        inspectMatchingPublishedQueryIndexes(
          connection,
          relation.schema,
          relation.tableName,
          columns,
          shape
        )
      );
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => sampleTime);
      const readAndSample = async (scope: RecordQueryPluginScope = {}, revision = 1) => {
        let sampled: Promise<PublishedDataQueryPlan | undefined> | undefined;
        const result = await executor.execute(
          context,
          table,
          query,
          scope,
          undefined,
          undefined,
          (sample) => {
            sampled = sample;
          },
          catalog,
          { queryId: 'published-orders', revision, structureHash: 'a'.repeat(64) }
        );
        return { result: requireOk(result), plan: await sampled };
      };
      const restrictedScope = { recordSpec };
      const restrictedStatement = requireOk(
        executor.compile(
          context,
          table,
          query,
          restrictedScope,
          undefined,
          restrictedScope,
          'driver'
        )
      );
      const target = sql.id(schema, physicalTable);
      const unsupportedIndexes = [
        'published_partial',
        'published_include',
        'published_wrong_nulls',
        'published_wrong_prefix',
        'published_invalid',
      ];
      try {
        const before = await readAndSample();
        const beforeRestricted = await readAndSample(restrictedScope);
        expect(before.plan).toMatchObject({
          scope: 'unrestricted',
          indexCoverage: 'uncovered',
          estimatedRelationRows: 20_000,
        });
        expect(before.plan?.estimatedRows).toBeGreaterThan(100);
        expect(before.plan?.estimatedRows).toBeLessThan(300);
        expect(beforeRestricted.plan).toMatchObject({
          ...(await explainPublishedPlan(data, restrictedStatement)),
          scope: 'restricted',
        });
        expect(beforeRestricted.plan?.indexCoverage).toBeUndefined();
        expect(beforeRestricted.result.rows.map(({ category }) => category)).toEqual(
          Array.from({ length: 10 }, () => 'customer-9')
        );
        expect(before.result.rows).not.toEqual(beforeRestricted.result.rows);
        expect(catalog).toHaveBeenCalledTimes(1);
        expect((await readAndSample()).plan).toBeUndefined();
        expect((await readAndSample({}, 2)).plan).toMatchObject({ indexCoverage: 'uncovered' });
        expect(await coverage('missing_records')).toEqual({ indexCoverage: 'unknown' });
        expect(await coverage()).toMatchObject({ indexCoverage: 'uncovered' });

        await sql`create index published_partial on ${target} (cohort, score desc nulls last, __id)
          where cohort = 'rare'`.execute(data);
        await sql`create index published_include on ${target} (cohort, score desc nulls last)
          include (__id)`.execute(data);
        await sql`create index published_wrong_nulls on ${target}
          (cohort, score desc nulls first, __id)`.execute(data);
        await sql`create index published_wrong_prefix on ${target}
          (score desc nulls last, cohort, __id)`.execute(data);
        // A failed concurrent build persists the matching prefix with indisvalid = false.
        await expect(
          sql`create index concurrently published_invalid on ${target}
            (cohort, score desc nulls last, __id, (1 / (score - score)))`.execute(data)
        ).rejects.toThrow(/division by zero/i);
        expect(await coverage()).toMatchObject({ indexCoverage: 'uncovered' });
        for (const index of unsupportedIndexes) {
          await sql`drop index ${sql.id(schema, index)}`.execute(data);
        }

        // A complete backward scan inverts direction and null placement on every sort key.
        await sql`create index published_fixture on ${target}
          (cohort desc nulls first, score asc nulls first, __id desc nulls first)`.execute(data);
        sampleTime += 30_001;
        const after = await readAndSample();
        expect(after.result).toEqual(before.result);
        expect(after.plan).toMatchObject({
          scope: 'unrestricted',
          scan: 'index',
          indexCoverage: 'covered',
          matchingIndexUsed: true,
          candidateSignature: before.plan?.candidateSignature,
        });
        expect(after.plan?.candidateSignature).toMatch(/^[a-f0-9]{64}$/);
        expect(await coverage()).toMatchObject({
          indexCoverage: 'covered',
          candidateSignature: after.plan?.candidateSignature,
        });
        expect(after.plan?.totalCost).toBeLessThan(before.plan!.totalCost!);
        const afterRestricted = await readAndSample(restrictedScope);
        expect(afterRestricted.result).toEqual(beforeRestricted.result);
        expect(afterRestricted.plan).toMatchObject({
          ...(await explainPublishedPlan(data, restrictedStatement)),
          scope: 'restricted',
        });
        expect(afterRestricted.plan?.matchingIndexUsed).toBeUndefined();
        expect(catalog).toHaveBeenCalledTimes(3);

        await sql`alter table ${target} enable row level security`.execute(data);
        sampleTime += 30_001;
        const nativePolicy = await readAndSample();
        expect(nativePolicy.plan).toBeUndefined();
        expect(await coverage()).toEqual({ indexCoverage: 'unknown' });
        expect(catalog).toHaveBeenCalledTimes(3);
        await sql`alter table ${target} disable row level security`.execute(data);
        expect((await readAndSample()).plan).toMatchObject({ indexCoverage: 'covered' });
      } finally {
        clock.mockRestore();
        await sql`alter table ${target} disable row level security`.execute(data);
        for (const index of ['published_fixture', ...unsupportedIndexes]) {
          await sql`drop index if exists ${sql.id(schema, index)}`.execute(data);
        }
      }
    });

    it.each(['direct', 'relation'] as const)(
      'samples the first %s cursor page with the actual scoped plan and preserves pagination',
      async (mode) => {
        const data = db!;
        const definition = requireOk(
          DataQueryDefinition.create({
            version: 7,
            kind: 'records',
            tableId,
            filter: { fieldId: cohortId, operator: 'is', value: 'rare' },
            select: [
              {
                fieldId: categoryId,
                alias: 'category',
                ...(mode === 'relation' ? { source: 'root' } : {}),
              },
              { fieldId: scoreId, alias: 'score' },
              { system: 'id', alias: 'id' },
            ],
            sort: [{ fieldId: scoreId, order: 'desc', nulls: 'last' }],
            parameters: { after: { type: 'string' } },
            page: {
              limit: 5,
              after: { type: 'parameter', name: 'after' },
              includeTotal: true,
            },
          })
        );
        const rootScope = {
          recordSpec: requireOk(
            buildRecordConditionSpec(table, {
              fieldId: categoryId,
              operator: 'is',
              value: 'customer-9',
            })
          ),
        };
        const relationPlan = (query: BoundDataQuery) => ({
          rootTable: table,
          rootScope,
          sources: [],
          plan: requireOk(DataQueryRelationBinding.prepare(definition, table, new Map())).plan,
          query,
        });
        let sample: Promise<PublishedDataQueryPlan | undefined> | undefined;
        const onSample = vi.fn((plan: Promise<PublishedDataQueryPlan | undefined>) => {
          sample = plan;
        });
        const read = (query: BoundDataQuery, sampleRead = false) =>
          mode === 'relation'
            ? executor.executeRelation(
                context,
                relationPlan(query),
                undefined,
                sampleRead ? onSample : undefined
              )
            : executor.execute(
                context,
                table,
                query,
                rootScope,
                undefined,
                undefined,
                sampleRead ? onSample : undefined
              );
        const firstPage = requireOk(definition.bind({}));
        const reference = requireOk(await read(firstPage));
        const signedCursor =
          reference.page && 'nextCursor' in reference.page ? reference.page.nextCursor : null;
        if (!signedCursor) throw new Error('Expected a signed next-page cursor');
        expect(reference.rows).toHaveLength(5);
        expect(reference.rows.every(({ category }) => category === 'customer-9')).toBe(true);
        expect(reference.page?.total).toBe(20);

        const compiled =
          mode === 'relation'
            ? requireOk(
                await executor.compileRelation(
                  context,
                  relationPlan(firstPage),
                  undefined,
                  'driver'
                )
              ).rows
            : requireOk(
                executor.compile(
                  context,
                  table,
                  firstPage,
                  rootScope,
                  undefined,
                  rootScope,
                  'driver'
                )
              );
        const expectedPlan = await explainPublishedPlan(data, compiled);
        expect(expectedPlan).toMatchObject({
          scan: 'sequential',
          estimatedRows: expect.any(Number),
        });

        const clock = vi.spyOn(performance, 'now').mockImplementation(() => sampleTime);
        try {
          sampleTime += 30_001;
          expect(requireOk(await read(firstPage, true))).toEqual(reference);
          expect(await sample).toMatchObject({ ...expectedPlan, scope: 'restricted' });

          sampleTime += 30_001;
          const continuation = requireOk(definition.bind({ after: signedCursor }));
          const nextPage = requireOk(await read(continuation, true));
          expect(nextPage).toEqual(requireOk(await read(continuation)));
          expect(nextPage.rows).toHaveLength(5);
          expect(nextPage.rows[0]).not.toEqual(reference.rows[0]);
          expect(onSample).toHaveBeenCalledTimes(1);
        } finally {
          clock.mockRestore();
        }
      }
    );

    for (const cohort of ['rare', 'common'] as const) {
      const caseName = cohort === 'rare' ? 'high-selectivity' : 'low-selectivity';
      it(`matches reference SQL at 20k rows: ${caseName}`, async () => {
        const definition = DataQueryDefinition.create({
          version: 9,
          kind: 'records',
          tableId,
          filter: { fieldId: cohortId, operator: 'is', value: cohort },
          select: [
            { fieldId: categoryId, alias: 'category' },
            { fieldId: scoreId, alias: 'score' },
            { system: 'id', alias: 'id' },
          ],
          topN: {
            partitionBy: ['category'],
            orderBy: [{ alias: 'score', order: 'desc', nulls: 'last' }],
            limit: 3,
          },
          sort: [
            { alias: 'category', order: 'asc', nulls: 'first' },
            { alias: 'score', order: 'desc', nulls: 'last' },
          ],
          page: { limit: 10, offset: 0, includeTotal: true },
        })._unsafeUnwrap();
        const query = definition.bind({})._unsafeUnwrap();
        const actual = (await executor.execute(context, table, query, {}))._unsafeUnwrap();
        const compiled = executor.compile(context, table, query, {})._unsafeUnwrap();
        const explained = await db!.executeQuery<{ 'QUERY PLAN': [{ Plan: unknown }] }>(
          CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${compiled.sql}`, [
            ...compiled.parameters,
          ])
        );
        const [report] = explained.rows[0]['QUERY PLAN'];
        console.info(JSON.stringify({ diagnostic: 'top-n-plan', cohort, report }));
        expect(JSON.stringify(report.Plan)).toContain('"Node Type":"WindowAgg"');
        const reference = await sql<{
          category: string;
          score: number | string | null;
          id: string;
        }>`with selected as (
        select category, score, __id as id
        from ${sql.id(schema, physicalTable)}
        where cohort = ${cohort}
      ), ranked as (
        select selected.*,
          row_number() over (
            partition by category
            order by score desc nulls last, id asc
          ) as rank
        from selected
      )
      select category, score, id
      from ranked
      where rank <= 3
      order by category asc nulls first, score desc nulls last, id asc
      limit 10 offset 0`.execute(db!);
        const count = await sql<{ total: string }>`with selected as (
        select category, score, __id as id
        from ${sql.id(schema, physicalTable)}
        where cohort = ${cohort}
      ), ranked as (
        select row_number() over (
          partition by category
          order by score desc nulls last, id asc
        ) as rank
        from selected
      )
      select count(*) as total from ranked where rank <= 3`.execute(db!);

        expect(actual.rows).toEqual(
          reference.rows.map((row) => ({
            ...row,
            score: row.score === null ? null : Number(row.score),
          }))
        );
        expect(actual.page?.total).toBe(Number(count.rows[0]?.total));
        expect(actual.page?.total).toBe(30);
      });
    }
  });
