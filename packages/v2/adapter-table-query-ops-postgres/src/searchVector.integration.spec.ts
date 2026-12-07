/* eslint-disable @typescript-eslint/naming-convention */
import { createV2PostgresDb } from '@teable/v2-adapter-db-postgres-pg';
import { buildIndexedSearchExpression } from '@teable/v2-adapter-db-postgres-shared';
import {
  BaseId,
  DbFieldName,
  DbTableName,
  FieldId,
  FieldName,
  Table,
  TableId,
  TableName,
  ViewName,
  type ITableRepository,
  type ITableSearchIndex,
} from '@teable/v2-core';
import { TableQueryObservationWindow, TableQueryShape } from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makePhysicalTableSql, quoteIdentifier } from './helpers';
import { ensureTableQueryOpsSchema, type TableQueryOpsDatabase } from './schema';
import {
  PostgresTableSearchVectorAdvisor,
  PostgresTableSearchVectorExecutor,
  PostgresTableSearchVectorReconciler,
} from './searchVector';
import { PostgresTableSearchAccessPathMetadataPublisher } from './searchVectorMetadata';
import type { UnknownPostgresDatabase } from './types';

const runPostgresAcceptance = process.env.TEABLE_V2_RUN_SEARCH_VECTOR_PG_INTEGRATION === '1';
const testDatabaseUrl = process.env.PRISMA_DATABASE_URL;
if (runPostgresAcceptance && !testDatabaseUrl) {
  throw new Error('TEABLE_V2_RUN_SEARCH_VECTOR_PG_INTEGRATION=1 requires PRISMA_DATABASE_URL');
}
const describeWithPostgres = runPostgresAcceptance ? describe : describe.skip;

describeWithPostgres('PostgresTableSearchVectorAdvisor', () => {
  let db: Kysely<UnknownPostgresDatabase>;

  beforeAll(async () => {
    db = await createV2PostgresDb<UnknownPostgresDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: {
          max: 1,
          allowExitOnIdle: true,
        },
      },
    });
    await sql.raw('CREATE EXTENSION IF NOT EXISTS pg_trgm').execute(db);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('builds an indexed rounded numeric-list document and maintains it on source updates', async () => {
    const schemaName = `tqops_numeric_${process.pid}_${Date.now()}`;
    const physicalTableSql = makePhysicalTableSql(schemaName, 'records');
    const tableId = createTestId('tbl');
    await sql.raw(`CREATE SCHEMA ${quoteIdentifier(schemaName)}`).execute(db);
    try {
      await sql
        .raw(`CREATE TABLE ${physicalTableSql} ("__id" text PRIMARY KEY, amounts jsonb)`)
        .execute(db);
      await sql
        .raw(
          `INSERT INTO ${physicalTableSql} SELECT 'rec_' || n, jsonb_build_array(n % 100) FROM generate_series(1, 30000) n`
        )
        .execute(db);
      await sql
        .raw(
          `UPDATE ${physicalTableSql} SET amounts = '[987654.325, null, -2.345]'::jsonb WHERE "__id" = 'rec_1'`
        )
        .execute(db);
      await sql.raw(`ANALYZE ${physicalTableSql}`).execute(db);
      await ensureExecutorMeta({
        db,
        tableId,
        baseId: schemaName,
        dbTableName: `${schemaName}.records`,
      });
      await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);
      const result = await new PostgresTableSearchVectorExecutor(db, db).execute({
        tableId,
        payload: {
          candidateKey: 'numeric_list',
          languageConfig: 'simple',
          generatedColumnName: '__tqops_search_numeric',
          indexName: 'idx_tqops_search_numeric',
          provider: 'pg_trgm',
          operatorClass: 'gin_trgm_ops',
          fields: [
            {
              fieldId: 'fldTqOpsAmounts',
              fieldDbName: 'amounts',
              fieldType: 'number',
              textProjection: { kind: 'rounded_number_list', precision: 2 },
            },
          ],
          allowLargeTableRewrite: true,
          validationMode: 'real_ddl',
          searchProbe: '987654.33',
        },
      });
      expect(result.planEvidence).toMatchObject({
        usesCandidateIndex: true,
        semanticsCompatible: true,
      });
      const matches = () =>
        sql<{
          __id: string;
          document: string;
        }>`SELECT "__id", __tqops_search_numeric AS document FROM ${sql.raw(physicalTableSql)} WHERE __tqops_search_numeric LIKE '%987654.33%' ORDER BY "__id"`.execute(
          db
        );
      expect((await matches()).rows).toEqual([{ __id: 'rec_1', document: '987654.33, -2.35' }]);
      await sql
        .raw(
          `UPDATE ${physicalTableSql} SET amounts = '[765432.105, null, 1.234]'::jsonb WHERE "__id" = 'rec_1'`
        )
        .execute(db);
      expect((await matches()).rows).toEqual([]);
      const updated =
        await sql`SELECT "__id", __tqops_search_numeric AS document FROM ${sql.raw(physicalTableSql)} WHERE __tqops_search_numeric LIKE '%765432.11%'`.execute(
          db
        );
      expect(updated.rows).toEqual([{ __id: 'rec_1', document: '765432.11, 1.23' }]);
    } finally {
      await cleanupExecutorMeta({ db, tableId, baseId: schemaName });
      await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
    }
  }, 60_000);

  it.skipIf(process.env.TEABLE_V2_RUN_PG_BIGM_INTEGRATION !== '1')(
    'validates real pg_bigm GIN for a single Unicode character',
    async () => {
      const schemaName = `tqops_bigm_${process.pid}_${Date.now()}`;
      const tableId = createTestId('tbl');
      const physicalTableSql = makePhysicalTableSql(schemaName, 'records');
      await sql.raw('CREATE EXTENSION IF NOT EXISTS pg_bigm').execute(db);
      await createSearchVectorFixture({
        db,
        schemaName,
        physicalTableName: 'records',
        rowCount: 30_000,
      });
      try {
        await sql
          .raw(`UPDATE ${physicalTableSql} SET fld_title = repeat(md5("__id"), 20)`)
          .execute(db);
        await sql
          .raw(`UPDATE ${physicalTableSql} SET fld_title = '订单' WHERE "__id" = 'rec_1'`)
          .execute(db);
        await sql.raw(`ANALYZE ${physicalTableSql}`).execute(db);
        await ensureExecutorMeta({
          db,
          tableId,
          baseId: schemaName,
          dbTableName: `${schemaName}.records`,
        });
        await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);
        const result = await new PostgresTableSearchVectorExecutor(db, db).execute({
          tableId,
          payload: {
            candidateKey: 'bigm_short',
            languageConfig: 'simple',
            generatedColumnName: '__tqops_search_bigm',
            indexName: 'idx_tqops_search_bigm',
            provider: 'pg_bigm',
            operatorClass: 'gin_bigm_ops',
            fields: [
              {
                fieldId: 'fldTqOpsSearchTitle',
                fieldDbName: 'fld_title',
                fieldType: 'singleLineText',
              },
            ],
            allowLargeTableRewrite: true,
            validationMode: 'real_ddl',
            searchProbe: '订',
          },
        });
        expect(result.planEvidence).toMatchObject({
          usesCandidateIndex: true,
          semanticsCompatible: true,
        });
        const legacy =
          await sql`SELECT "__id" FROM ${sql.raw(physicalTableSql)} WHERE fld_title ILIKE '%订%' ORDER BY "__id"`.execute(
            db
          );
        const generated =
          await sql`SELECT "__id" FROM ${sql.raw(physicalTableSql)} WHERE __tqops_search_bigm LIKE '%订%' AND fld_title ILIKE '%订%' ORDER BY "__id"`.execute(
            db
          );
        expect(legacy.rows).toEqual([{ __id: 'rec_1' }]);
        expect(generated.rows).toEqual(legacy.rows);
      } finally {
        await cleanupExecutorMeta({ db, tableId, baseId: schemaName });
        await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
      }
    },
    60_000
  );

  it('drops retained definitions on table cleanup while keeping scoped reclaim isolated', async () => {
    const schemaName = `tqops_drop_${process.pid}_${Date.now()}`;
    const tableId = createTestId('tbl');
    const physicalTableSql = makePhysicalTableSql(schemaName, 'records');
    await createSearchVectorFixture({
      db,
      schemaName,
      physicalTableName: 'records',
      rowCount: 100,
    });
    try {
      await ensureExecutorMeta({
        db,
        tableId,
        baseId: schemaName,
        dbTableName: `${schemaName}.records`,
      });
      await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);
      const executor = new PostgresTableSearchVectorExecutor(db, db);
      const table = createSearchVectorTableAggregate({
        baseId: schemaName,
        tableId,
        physicalTableName: 'records',
      });
      const advisor = new PostgresTableSearchVectorAdvisor(db);
      const generations: Array<{
        candidateKey: string;
        generatedColumnName: string;
        indexName: string;
      }> = [];
      for (const fieldIds of [
        ['fldTqOpsSearchTitle'],
        ['fldTqOpsSearchNotes'],
        ['fldTqOpsSearchTitle', 'fldTqOpsSearchNotes'],
      ]) {
        const recommendation = (
          await advisor.analyze({} as never, {
            table,
            provider: 'pg_trgm',
            fieldIds,
            maxRecommendations: 1,
          })
        ).recommendations[0];
        if (!recommendation?.generatedColumnName) {
          throw new Error('Expected a canonical generated-document recommendation');
        }
        await executor.execute({
          tableId,
          payload: {
            candidateKey: recommendation.candidateKey,
            languageConfig: recommendation.languageConfig,
            generatedColumnName: recommendation.generatedColumnName,
            indexName: recommendation.indexName,
            provider: recommendation.provider,
            operatorClass: recommendation.operatorClass,
            fields: recommendation.coveredFields.map((field) => ({
              ...field,
              fieldDbName: field.fieldDbName!,
            })),
            rebuild: generations.length > 0,
            allowLargeTableRewrite: true,
          },
        });
        generations.push({
          candidateKey: recommendation.candidateKey,
          generatedColumnName: recommendation.generatedColumnName,
          indexName: recommendation.indexName,
        });
      }
      const [old, retained, active] = generations;
      await sql`
        UPDATE table_query_search_vector_config
        SET status = 'disabled', reclaim_drop_after = now() - interval '1 minute',
            reclaim_drop_queued_at = now()
        WHERE table_id = ${tableId} AND candidate_key = ${old.candidateKey}
      `.execute(db);
      await executor.drop(tableId, old.candidateKey);
      const columns = async () =>
        (
          await sql<{ attname: string }>`
        SELECT attname FROM pg_attribute
        WHERE attrelid = to_regclass(${`${schemaName}.records`}) AND NOT attisdropped
          AND attname = ANY(${generations.map((generation) => generation.generatedColumnName)}::text[])
        ORDER BY attname
      `.execute(db)
        ).rows.map((row) => row.attname);
      expect(await columns()).toEqual(
        [active.generatedColumnName, retained.generatedColumnName].sort()
      );
      expect((await executor.currentConfig(tableId))?.candidate_key).toBe(active.candidateKey);
      // Recover previously disabled but physically stranded definitions too.
      await sql`
        UPDATE table_query_search_vector_config SET status = 'disabled'
        WHERE table_id = ${tableId} AND candidate_key = ${retained.candidateKey}
      `.execute(db);
      await executor.drop(tableId);
      expect(await columns()).toEqual([]);
      const indexes = await sql<{ count: string }>`
        SELECT count(*) FROM pg_indexes WHERE schemaname = ${schemaName}
          AND indexname = ANY(${generations.map((generation) => generation.indexName)}::text[])
      `.execute(db);
      expect(Number(indexes.rows[0].count)).toBe(0);
      const rows = await sql<{
        count: string;
      }>`SELECT count(*) FROM ${sql.raw(physicalTableSql)}`.execute(db);
      expect(Number(rows.rows[0].count)).toBe(100);
      const configs = await sql<{ status: string }>`
        SELECT status FROM table_query_search_vector_config WHERE table_id = ${tableId}
      `.execute(db);
      expect(configs.rows).toEqual([
        { status: 'disabled' },
        { status: 'disabled' },
        { status: 'disabled' },
      ]);
      await executor.drop(tableId);
      expect(await columns()).toEqual([]);
    } finally {
      await cleanupExecutorMeta({ db, tableId, baseId: schemaName });
      await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
    }
  }, 60_000);

  it('adopts an existing index without rebuilding and rejects stale refresh publication', async () => {
    const schemaName = `tqops_refresh_${process.pid}_${Date.now()}`;
    const tableId = createTestId('tbl');
    const table = createSearchVectorTableAggregate({
      baseId: schemaName,
      tableId,
      physicalTableName: 'records',
    });
    const concurrentDb = await createV2PostgresDb<UnknownPostgresDatabase>({
      pg: {
        connectionString: testDatabaseUrl!,
        pool: { max: 1, allowExitOnIdle: true },
      },
    });
    await createSearchVectorFixture({ db, schemaName, physicalTableName: 'records', rowCount: 20 });
    try {
      await ensureExecutorMeta({
        db,
        tableId,
        baseId: schemaName,
        dbTableName: `${schemaName}.records`,
      });
      await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);
      const executor = new PostgresTableSearchVectorExecutor(db, db);
      const payload = {
        candidateKey: 'existing',
        languageConfig: 'simple',
        generatedColumnName: '__tqops_search_existing',
        indexName: 'idx_tqops_search_existing',
        provider: 'pg_trgm' as const,
        operatorClass: 'gin_trgm_ops' as const,
        fields: [
          {
            fieldId: 'fldTqOpsSearchTitle',
            fieldDbName: 'fld_title',
            textProjection: { kind: 'plain' as const },
          },
        ],
        allowLargeTableRewrite: true,
      };
      await executor.execute({ tableId, payload });
      const before = await sql<{
        oid: string;
      }>`SELECT to_regclass(${`${schemaName}.${payload.indexName}`})::oid::text AS oid`.execute(db);
      await sql`UPDATE table_meta SET search_index = NULL, version = version + 1 WHERE id = ${tableId}`.execute(
        db
      );
      let changeVersionDuringHydration = false;
      let changeConfigDuringHydration = false;
      const tableRepository = {
        findOne: async () => {
          if (changeVersionDuringHydration) {
            await sql`UPDATE table_meta SET version = version + 1 WHERE id = ${tableId}`.execute(
              concurrentDb
            );
          }
          if (changeConfigDuringHydration) {
            await sql`UPDATE table_query_search_vector_config SET status = 'stale' WHERE table_id = ${tableId}`.execute(
              concurrentDb
            );
          }
          return ok(table);
        },
      } as unknown as ITableRepository;
      const publisher = new PostgresTableSearchAccessPathMetadataPublisher(db, db, tableRepository);
      const adopted = (await publisher.refresh({} as never, tableId))._unsafeUnwrap();
      expect(adopted).toMatchObject({
        kind: 'generated_text',
        document: { ready: true, generatedColumnName: payload.generatedColumnName },
      });
      if (adopted?.kind !== 'generated_text')
        throw new Error('Expected generated text access path');
      expect((adopted.document?.coveredFieldIds ?? []).map((id) => id.toString())).toEqual([
        'fldTqOpsSearchTitle',
      ]);
      const after = await sql<{
        oid: string;
      }>`SELECT to_regclass(${`${schemaName}.${payload.indexName}`})::oid::text AS oid`.execute(db);
      expect(after.rows).toEqual(before.rows);
      const serving = await sql<{
        search_index: ITableSearchIndex;
      }>`SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      const physical = { schema: schemaName, tableName: 'records' };
      const publishedSnapshot = serving.rows[0]!.search_index;
      expect(
        await PostgresTableSearchAccessPathMetadataPublisher.isPublishedSnapshotServing(
          db,
          physical,
          publishedSnapshot
        )
      ).toBe(true);

      changeVersionDuringHydration = true;
      expect((await publisher.refresh({} as never, tableId)).isErr()).toBe(true);
      const afterConflict = await sql<{
        search_index: ITableSearchIndex;
      }>`SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(afterConflict.rows).toEqual(serving.rows);
      changeVersionDuringHydration = false;
      changeConfigDuringHydration = true;
      expect((await publisher.refresh({} as never, tableId)).isErr()).toBe(true);
      const afterConfigConflict = await sql<{
        search_index: ITableSearchIndex;
      }>`SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(afterConfigConflict.rows).toEqual(serving.rows);
      changeConfigDuringHydration = false;
      const rebuilt = await executor.execute({ tableId, payload: { ...payload, rebuild: true } });
      expect(rebuilt.generatedColumnName).not.toBe(payload.generatedColumnName);
      const retainedIndex = await sql<{
        oid: string;
      }>`SELECT to_regclass(${`${schemaName}.${payload.indexName}`})::oid::text AS oid`.execute(db);
      expect(retainedIndex.rows).toEqual(before.rows);
      const generations = await sql<{ index_name: string; status: string }>`
        SELECT index_name, status FROM table_query_search_vector_config WHERE table_id = ${tableId} ORDER BY status
      `.execute(db);
      expect(generations.rows).toEqual([
        { index_name: rebuilt.indexName, status: 'ready' },
        { index_name: payload.indexName, status: 'stale' },
      ]);
      expect(
        await PostgresTableSearchAccessPathMetadataPublisher.isPublishedSnapshotServing(
          db,
          physical,
          publishedSnapshot
        )
      ).toBe(true);
      await sql
        .raw(`DROP INDEX ${quoteIdentifier(schemaName)}.${quoteIdentifier(rebuilt.indexName)}`)
        .execute(db);

      await sql
        .raw(`DROP INDEX ${quoteIdentifier(schemaName)}.${quoteIdentifier(payload.indexName)}`)
        .execute(db);
      expect(
        await PostgresTableSearchAccessPathMetadataPublisher.isPublishedSnapshotServing(
          db,
          physical,
          publishedSnapshot
        )
      ).toBe(false);
      expect((await publisher.refresh({} as never, tableId))._unsafeUnwrap()).toMatchObject({
        document: { ready: false },
      });
      const fallback = await sql<{
        search_index: ITableSearchIndex;
      }>`SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(fallback.rows[0]?.search_index).toMatchObject({
        definitionKey: 'existing',
        document: { ready: false },
      });
      const residualFields = [
        {
          fieldId: 'fldTqOpsSearchTitle',
          fieldDbName: 'fld_title',
          textProjection: { kind: 'plain' as const },
        },
      ];
      const missingResidual = {
        ...fallback.rows[0]!.search_index,
        residual: {
          provider: 'pg_trgm' as const,
          indexName: 'idx_tqops_search_residual_missing',
          ready: true,
          fields: residualFields,
          expression: buildIndexedSearchExpression(residualFields),
        },
      };
      expect(
        await PostgresTableSearchAccessPathMetadataPublisher.isPublishedSnapshotServing(
          db,
          physical,
          missingResidual
        )
      ).toBe(false);
      await sql`UPDATE table_query_search_vector_config
        SET serving_snapshot = ${JSON.stringify(missingResidual)}::jsonb
        WHERE table_id = ${tableId} AND index_name = ${rebuilt.indexName}`.execute(db);
      const degraded = (await publisher.refresh({} as never, tableId))._unsafeUnwrap();
      expect(degraded).toMatchObject({
        kind: 'generated_text',
        document: { ready: false },
        residual: { ready: false, coveredFieldIds: [] },
      });
      const persistedDegraded = await sql<{ search_index: ITableSearchIndex }>`
        SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(persistedDegraded.rows[0]?.search_index.residual?.ready).toBe(false);
      await executor.drop(tableId);
      const cleared = await sql<{
        search_index: ITableSearchIndex | null;
      }>`SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(cleared.rows[0]?.search_index).toBeNull();
      expect((await publisher.refresh({} as never, tableId))._unsafeUnwrap()).toBeUndefined();
      const unconfigured = await sql<{ search_index: ITableSearchIndex | null }>`
        SELECT search_index FROM table_meta WHERE id = ${tableId}`.execute(db);
      expect(unconfigured.rows[0]?.search_index).toBeNull();
      const remainingColumns = await sql<{ attname: string }>`
        SELECT attname FROM pg_attribute WHERE attrelid = to_regclass(${`${schemaName}.records`})
          AND attname IN (${payload.generatedColumnName}, ${rebuilt.generatedColumnName}) AND NOT attisdropped
      `.execute(db);
      expect(remainingColumns.rows).toEqual([]);
    } finally {
      await concurrentDb.destroy();
      await cleanupExecutorMeta({ db, tableId, baseId: schemaName });
      await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
    }
  }, 60_000);

  it.each(['success', 'validation_failure', 'publish_failure'] as const)(
    'preserves the previous search path when replacing an independent definition: %s',
    async (outcome) => {
      const schemaName = `tqops_replace_${process.pid}_${Date.now()}`;
      const physicalTableName = 'records';
      const physicalTableSql = makePhysicalTableSql(schemaName, physicalTableName);
      const tableId = createTestId('tbl');
      await createSearchVectorFixture({ db, schemaName, physicalTableName, rowCount: 30_000 });
      await ensureExecutorMeta({
        db,
        tableId,
        baseId: schemaName,
        dbTableName: `${schemaName}.${physicalTableName}`,
      });
      await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);
      const executor = new PostgresTableSearchVectorExecutor(db, db);
      const oldPayload = {
        candidateKey: 'old',
        languageConfig: 'simple',
        generatedColumnName: '__tqops_search_old',
        indexName: 'idx_tqops_search_old',
        provider: 'pg_trgm' as const,
        operatorClass: 'gin_trgm_ops' as const,
        fields: [
          { fieldId: 'fldTqOpsSearchTitle', fieldDbName: 'fld_title', fieldType: 'singleLineText' },
        ],
        allowLargeTableRewrite: true,
      };
      const nextPayload = {
        ...oldPayload,
        candidateKey: 'next',
        generatedColumnName: '__tqops_search_next',
        indexName: 'idx_tqops_search_next',
        fields: [
          ...oldPayload.fields,
          {
            fieldId: 'fldTqOpsSearchNotes',
            fieldDbName: 'fld_notes',
            fieldType: 'singleLineText',
          },
        ],
        rebuild: true,
        validationMode: 'real_ddl' as const,
        searchProbe: 'needle package',
      };
      const constraintName = `reject_candidate_${tableId}`;
      try {
        await executor.execute({ tableId, payload: oldPayload });
        const beforeMetadata = await sql<{ search_index: ITableSearchIndex; version: number }>`
          SELECT search_index, version FROM table_meta WHERE id = ${tableId}
        `.execute(db);
        expect(beforeMetadata.rows[0]?.search_index).toMatchObject({
          definitionKey: 'old',
          document: {
            ready: true,
            fields: [
              {
                fieldId: 'fldTqOpsSearchTitle',
                fieldDbName: 'fld_title',
                textProjection: { kind: 'plain' },
              },
            ],
          },
        });
        // A newer stale candidate must not hide the active definition.
        await sql`
          INSERT INTO table_query_search_vector_config (
            id, table_id, base_id, candidate_key, generated_column_name, index_name,
            field_ids, field_db_names, status, last_modified_time
          ) VALUES (
            ${`stale_${tableId}`}, ${tableId}, ${schemaName}, 'unrelated_stale',
            '__tqops_search_missing', 'idx_tqops_search_missing', '[]', '[]', 'stale',
            now() + interval '1 hour'
          )
        `.execute(db);
        expect((await executor.currentConfig(tableId))?.candidate_key).toBe('old');

        if (outcome === 'validation_failure') {
          // Every row matches: the candidate cannot produce a selective index plan.
          await sql.raw(`UPDATE ${physicalTableSql} SET fld_notes = 'ordinary common'`).execute(db);
          await sql.raw(`ANALYZE ${physicalTableSql}`).execute(db);
        }
        if (outcome === 'publish_failure') {
          // Reject publication after real DDL validation, testing atomic rollback
          // of the old config's retirement as well as new-object cleanup.
          await sql
            .raw(
              `ALTER TABLE table_query_search_vector_config ADD CONSTRAINT
            ${quoteIdentifier(constraintName)} CHECK (
              table_id <> '${tableId}' OR candidate_key <> 'next'
            )`
            )
            .execute(db);
        }
        const result = executor.execute({
          tableId,
          payload: {
            ...nextPayload,
            searchProbe: outcome === 'validation_failure' ? 'ordinary common' : 'needle package',
          },
        });
        if (outcome === 'success') {
          expect((await result).planEvidence).toMatchObject({
            usesCandidateIndex: true,
            semanticsCompatible: true,
          });
        } else {
          await expect(result).rejects.toThrow();
        }

        const configs = await sql<{ candidate_key: string; status: string }>`
          SELECT candidate_key, status FROM table_query_search_vector_config
          WHERE table_id = ${tableId} ORDER BY candidate_key
        `.execute(db);
        expect(configs.rows).toEqual(
          outcome === 'success'
            ? [
                { candidate_key: 'next', status: 'ready' },
                { candidate_key: 'old', status: 'stale' },
                { candidate_key: 'unrelated_stale', status: 'stale' },
              ]
            : [
                { candidate_key: 'old', status: 'ready' },
                { candidate_key: 'unrelated_stale', status: 'stale' },
              ]
        );
        const afterMetadata = await sql<{ search_index: ITableSearchIndex; version: number }>`
          SELECT search_index, version FROM table_meta WHERE id = ${tableId}
        `.execute(db);
        if (outcome === 'success') {
          expect(afterMetadata.rows[0]?.search_index).toMatchObject({
            definitionKey: 'next',
            document: { ready: true },
          });
          expect(afterMetadata.rows[0]?.version).toBe(beforeMetadata.rows[0]!.version + 1);
        } else {
          expect(afterMetadata.rows).toEqual(beforeMetadata.rows);
        }
        const oldMatches = await sql<{ count: string }>`
          SELECT count(*) FROM ${sql.raw(physicalTableSql)}
          WHERE ${sql.ref(oldPayload.generatedColumnName)} LIKE '%needle package%'
        `.execute(db);
        expect(Number(oldMatches.rows[0]?.count)).toBe(1);
        const indexes = await sql<{
          old_valid: boolean;
          next_exists: boolean;
          next_column_exists: boolean;
        }>`
          SELECT
            (SELECT indisvalid FROM pg_index WHERE indexrelid =
              to_regclass(${`${schemaName}.${oldPayload.indexName}`})) AS old_valid,
            to_regclass(${`${schemaName}.${nextPayload.indexName}`}) IS NOT NULL AS next_exists,
            EXISTS (SELECT 1 FROM pg_attribute
              WHERE attrelid = to_regclass(${`${schemaName}.${physicalTableName}`})
                AND attname = ${nextPayload.generatedColumnName} AND NOT attisdropped
            ) AS next_column_exists
        `.execute(db);
        expect(indexes.rows[0]).toEqual({
          old_valid: true,
          next_exists: outcome === 'success',
          next_column_exists: outcome === 'success',
        });
      } finally {
        await sql
          .raw(
            `ALTER TABLE table_query_search_vector_config DROP CONSTRAINT IF EXISTS ${quoteIdentifier(constraintName)}`
          )
          .execute(db);
        await cleanupExecutorMeta({ db, tableId, baseId: schemaName });
        await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
      }
    },
    60_000
  );

  it('recommends a generated substring document and validates result-compatible real GIN', async () => {
    const schemaName = `tqops_search_vector_${process.pid}_${Date.now()}`;
    const physicalTableName = 'records';
    const physicalTableSql = makePhysicalTableSql(schemaName, physicalTableName);
    const tableId = createTestId('tbl');
    const table = createSearchVectorTableAggregate({
      baseId: schemaName,
      tableId,
      physicalTableName,
    });

    await createSearchVectorFixture({ db, schemaName, physicalTableName, rowCount: 30_000 });

    try {
      const advisor = new PostgresTableSearchVectorAdvisor(db);
      const titleFieldId = 'fldTqOpsSearchTitle';
      const observedShape = TableQueryShape.create({
        queryKind: 'search',
        searchShape: {
          fieldCount: 1,
          allFields: false,
          searchedFieldIds: [titleFieldId],
          searchMode: 'ilike',
          searchScope: 'selected_fields',
          languageConfig: 'simple',
          valueLengthBucket: 'medium',
        },
        executionShape: {
          durationMs: 500,
          timedOut: false,
          resultCountBucket: 'small',
        },
      })._unsafeUnwrap();
      const observation = TableQueryObservationWindow.create({
        baseId: table.baseId().toString(),
        tableId: table.id().toString(),
        windowStart: new Date('2026-07-14T00:00:00.000Z'),
        windowSizeSeconds: 300,
        shape: observedShape,
        requestCount: 120,
        slowCount: 25,
        timeoutCount: 0,
        dbErrorCount: 0,
        totalDurationMs: 60_000,
        maxDurationMs: 3_500,
      })._unsafeUnwrap();
      const result = await advisor.analyze({} as never, {
        table,
        provider: 'pg_trgm',
        languageConfig: 'simple',
        searchProbe: 'needle package',
        observations: [observation],
      });
      const recommendation = result.recommendations[0];
      if (!recommendation) {
        throw new Error('Expected generated substring recommendation');
      }

      expect({
        accessPath: recommendation.accessPath,
        semantics: recommendation.semantics,
        provider: recommendation.provider,
        operatorClass: recommendation.operatorClass,
        minimumProbeLength: recommendation.minimumProbeLength,
        indexKind: recommendation.indexKind,
        languageConfig: recommendation.languageConfig,
        coveredFieldDbNames: recommendation.coveredFields.map((field) => field.fieldDbName),
        skippedReasons: recommendation.skippedFields.map((field) => field.skippedReason),
        planStatus: recommendation.planEvidence.explainStatus,
      }).toMatchInlineSnapshot(`
          {
            "accessPath": "generated_text",
            "coveredFieldDbNames": [
              "fld_title",
              "fld_notes",
              "fld_count",
            ],
            "indexKind": "gin_trgm",
            "languageConfig": "simple",
            "minimumProbeLength": 3,
            "operatorClass": "gin_trgm_ops",
            "planStatus": "validated",
            "provider": "pg_trgm",
            "semantics": "substring",
            "skippedReasons": [],
          }
        `);
      expect([
        'ready_for_confirmation',
        'needs_plan_validation',
        'candidate_not_recommended',
      ]).toContain(recommendation.nextAction);
      expect(recommendation.planEvidence.sqlDetails).toMatchObject({
        placeholders: {
          likePattern: ':search_probe_like_pattern',
          tsquery: ':search_probe',
        },
        redaction: 'search_probe_parameterized',
      });
      expect(recommendation.planEvidence.sqlDetails?.beforeSql).toContain('ILIKE');
      expect(recommendation.planEvidence.sqlDetails?.afterSql).toContain('LIKE lower');
      expect(JSON.stringify(recommendation.planEvidence.sqlDetails)).not.toContain(
        'needle package'
      );
      expect(result.scopeHeatReport).toMatchObject({
        tableId: table.id().toString(),
        scannedObservationCount: 1,
        scopes: [
          {
            searchedFieldIds: [titleFieldId],
            requestCount: 120,
            hot: true,
          },
        ],
      });
      expect(result.scopedExpressionRecommendations[0]).toMatchObject({
        indexKind: 'gin_trgm_expression',
        accessPath: 'scoped_expression_gin',
        searchedFieldIds: [titleFieldId],
        coveredFields: [{ fieldId: titleFieldId, fieldDbName: 'fld_title' }],
        planEvidence: {
          explainStatus: 'skipped',
          explainReason: 'global_search_vector_not_ready',
        },
      });

      await ensureExecutorMeta({
        db,
        tableId: table.id().toString(),
        baseId: schemaName,
        dbTableName: `${schemaName}.${physicalTableName}`,
      });
      await ensureTableQueryOpsSchema(db as unknown as Kysely<TableQueryOpsDatabase>);

      const executor = new PostgresTableSearchVectorExecutor(db, db);
      const execution = await executor.execute({
        tableId: table.id().toString(),
        payload: {
          candidateKey: recommendation.candidateKey,
          languageConfig: recommendation.languageConfig,
          searchProbe: 'needle package',
          validationMode: 'real_ddl',
          generatedColumnName: recommendation.generatedColumnName,
          indexName: recommendation.indexName,
          provider: recommendation.provider,
          operatorClass: recommendation.operatorClass,
          fields: recommendation.coveredFields.map((field) => ({
            fieldId: field.fieldId,
            fieldDbName: field.fieldDbName ?? '',
            fieldType: field.fieldType,
            ...(field.textProjection ? { textProjection: field.textProjection } : {}),
          })),
          allowLargeTableRewrite: true,
        },
      });

      expect(execution.inventory.state).toBe('ready');
      expect(execution.action).toBe('created');
      expect(execution.planEvidence).toMatchObject({
        explainStatus: 'validated',
        explainMethod: 'real_index',
        usesCandidateIndex: true,
        semanticsCompatible: true,
      });
      expect(execution.planEvidence?.costAfter).toBeLessThan(
        execution.planEvidence?.costBefore ?? 0
      );
      expect(execution.planEvidence?.sqlDetails?.afterSql).toContain(
        recommendation.generatedColumnName
      );
      expect(JSON.stringify(execution.planEvidence?.sqlDetails)).not.toContain('needle package');
      const managedState = await sql<{
        data_type: string;
        generated_kind: string;
        operator_class: string;
        access_method: string;
        indexed_column: string;
      }>`
        SELECT
          format_type(a.atttypid, a.atttypmod) AS data_type,
          a.attgenerated AS generated_kind,
          opc.opcname AS operator_class,
          am.amname AS access_method,
          indexed_attribute.attname AS indexed_column
        FROM pg_attribute a
        JOIN pg_class t ON t.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_index i ON i.indrelid = t.oid
        JOIN pg_class idx ON idx.oid = i.indexrelid AND idx.relname = ${recommendation.indexName}
        JOIN pg_am am ON am.oid = idx.relam
        JOIN pg_opclass opc ON opc.oid = i.indclass[0]
        JOIN pg_attribute indexed_attribute
          ON indexed_attribute.attrelid = i.indrelid
          AND indexed_attribute.attnum = i.indkey[0]
        WHERE n.nspname = ${schemaName}
          AND t.relname = ${physicalTableName}
          AND a.attname = ${recommendation.generatedColumnName}
      `.execute(db);
      expect(managedState.rows[0]).toEqual({
        data_type: 'text',
        generated_kind: 's',
        operator_class: 'gin_trgm_ops',
        access_method: 'gin',
        indexed_column: recommendation.generatedColumnName,
      });

      if (!recommendation.generatedColumnName)
        throw new Error('Expected a generated document for the scalar projection fixture');
      const resultCases = [
        { search: 'needle package', expectedRecordIds: ['rec_4242'] },
        { search: 'shipment note', expectedRecordIds: ['rec_4242'] },
        { search: 'customer billing', expectedRecordIds: ['rec_8424'] },
        { search: 'target', expectedRecordIds: ['rec_4242', 'rec_8424'] },
        { search: '上', expectedRecordIds: ['rec_126'] },
        { search: '订单', expectedRecordIds: ['rec_126'] },
        { search: '订单已', expectedRecordIds: ['rec_126'] },
        { search: 'mixedcasesku', expectedRecordIds: ['rec_129'] },
        { search: 'MIXEDCASESKU', expectedRecordIds: ['rec_129'] },
        { search: 'مرحبا', expectedRecordIds: ['rec_128'] },
        { search: '%', expectedRecordIds: ['rec_127'] },
        { search: '_', expectedRecordIds: ['rec_127'] },
        { search: 'scope-only', expectedRecordIds: ['rec_130'] },
      ] as const;
      for (const resultCase of resultCases) {
        const defaultRecordIds = await querySearchRecordIds({
          db,
          physicalTableSql,
          fieldDbNames: ['fld_title', 'fld_notes'],
          generatedColumnName: recommendation.generatedColumnName,
          languageConfig: recommendation.languageConfig,
          search: resultCase.search,
          accessPath: 'default',
        });
        const generatedRecordIds = await querySearchRecordIds({
          db,
          physicalTableSql,
          fieldDbNames: ['fld_title', 'fld_notes'],
          generatedColumnName: recommendation.generatedColumnName,
          languageConfig: recommendation.languageConfig,
          search: resultCase.search,
          accessPath: 'generated_text',
        });

        expect(defaultRecordIds, `default results for ${resultCase.search}`).toEqual(
          resultCase.expectedRecordIds
        );
        expect(generatedRecordIds, `generated results for ${resultCase.search}`).toEqual(
          resultCase.expectedRecordIds
        );
      }

      const selectedFieldDefaultIds = await querySearchRecordIds({
        db,
        physicalTableSql,
        fieldDbNames: ['fld_title'],
        generatedColumnName: recommendation.generatedColumnName,
        languageConfig: recommendation.languageConfig,
        search: 'scope-only',
        accessPath: 'default',
      });
      const selectedFieldGeneratedIds = await querySearchRecordIds({
        db,
        physicalTableSql,
        fieldDbNames: ['fld_title'],
        generatedColumnName: recommendation.generatedColumnName,
        languageConfig: recommendation.languageConfig,
        search: 'scope-only',
        accessPath: 'generated_text',
      });
      expect(selectedFieldDefaultIds).toEqual([]);
      expect(selectedFieldGeneratedIds).toEqual(selectedFieldDefaultIds);

      const performance = await compareMedianSearchDuration({
        db,
        physicalTableSql,
        fieldDbNames: ['fld_title', 'fld_notes'],
        generatedColumnName: recommendation.generatedColumnName,
        languageConfig: recommendation.languageConfig,
        search: 'needle package',
      });
      expect(performance.generatedTextMedianMs).toBeLessThan(performance.defaultMedianMs);

      const scopedResult = await advisor.analyze({} as never, {
        table,
        provider: 'pg_trgm',
        languageConfig: 'simple',
        searchProbe: 'needle package',
        observations: [observation],
      });
      const scopedRecommendation = scopedResult.scopedExpressionRecommendations[0];
      expect(scopedRecommendation?.planEvidence.sqlDetails).toMatchObject({
        redaction: 'search_probe_parameterized',
      });
      expect(scopedRecommendation?.planEvidence.sqlDetails?.beforeSql).toContain(
        recommendation.generatedColumnName
      );
      expect(scopedRecommendation?.planEvidence.sqlDetails?.beforeSql).toContain('LIKE lower');
      expect(scopedRecommendation?.planEvidence.sqlDetails?.afterSql).toBe(
        scopedRecommendation?.planEvidence.sqlDetails?.beforeSql
      );
      expect(JSON.stringify(scopedRecommendation?.planEvidence.sqlDetails)).not.toContain(
        'needle package'
      );
      const persistedConfig = await sql<{
        space_id: string | null;
        base_id: string;
        table_id: string;
        status: string;
        semantics: string;
        access_path: string;
        provider: string;
        operator_class: string | null;
      }>`
        SELECT space_id, base_id, table_id, status, semantics, access_path, provider, operator_class
        FROM table_query_search_vector_config
        WHERE table_id = ${table.id().toString()}
          AND candidate_key = ${recommendation.candidateKey}
        LIMIT 1
      `.execute(db);
      expect(persistedConfig.rows[0]).toEqual({
        space_id: createMetaSpaceId(schemaName),
        base_id: schemaName,
        table_id: table.id().toString(),
        status: 'ready',
        semantics: 'substring',
        access_path: 'generated_text',
        provider: 'pg_trgm',
        operator_class: 'gin_trgm_ops',
      });

      const reconciler = new PostgresTableSearchVectorReconciler(db, db);
      const changedCandidate = await reconciler.reconcile({} as never, {
        table,
        mode: 'create',
        expectedDefinitionKey: 'search_document:stale-confirmation',
        provider: recommendation.provider,
        searchProbe: 'needle package',
        validationMode: 'real_ddl',
      });
      expect(changedCandidate.isErr()).toBe(true);
      expect(changedCandidate._unsafeUnwrapErr().message).toContain('analyze and confirm again');

      const repeatedCreate = await reconciler.reconcile({} as never, {
        table,
        mode: 'create',
        expectedDefinitionKey: recommendation.candidateKey,
        provider: recommendation.provider,
        languageConfig: 'simple',
        searchProbe: 'needle package',
        validationMode: 'real_ddl',
      });
      expect(repeatedCreate._unsafeUnwrap().action).toBe('verified');

      const rebuilt = await reconciler.reconcile({} as never, {
        table,
        mode: 'rebuild',
        provider: 'pg_trgm',
        languageConfig: 'simple',
        searchProbe: 'needle package',
        validationMode: 'real_ddl',
        allowLargeTableRewrite: true,
      });
      expect(rebuilt._unsafeUnwrap().action).toBe('rebuilt');
      const serving = rebuilt._unsafeUnwrap();
      if (!serving.generatedColumnName)
        throw new Error('Expected the rebuilt scalar document to remain available');

      await sql
        .raw(
          `UPDATE ${physicalTableSql} SET ${quoteIdentifier(
            'fld_title'
          )} = 'fresh generated search token' WHERE "__id" = 'rec_1'`
        )
        .execute(db);
      const generatedCount = await sql<{ count: string | number }>`
          SELECT count(*) AS count
          FROM ${sql.raw(physicalTableSql)}
          WHERE ${sql.raw(quoteIdentifier(serving.generatedColumnName!))} LIKE lower('%fresh generated search token%')
        `.execute(db);

      expect(Number(generatedCount.rows[0]?.count ?? 0)).toBe(1);

      await sql
        .raw(`DROP INDEX ${quoteIdentifier(schemaName)}.${quoteIdentifier(serving.indexName)}`)
        .execute(db);
      await sql
        .raw(
          `CREATE INDEX ${quoteIdentifier(serving.indexName)} ON ${physicalTableSql} (${quoteIdentifier(
            serving.generatedColumnName
          )})`
        )
        .execute(db);
      await expect(
        executor.execute({
          tableId: table.id().toString(),
          payload: {
            candidateKey: recommendation.candidateKey,
            languageConfig: recommendation.languageConfig,
            generatedColumnName: serving.generatedColumnName,
            indexName: serving.indexName,
            provider: recommendation.provider,
            operatorClass: recommendation.operatorClass,
            fields: recommendation.coveredFields.map((field) => ({
              fieldId: field.fieldId,
              fieldDbName: field.fieldDbName ?? '',
              fieldType: field.fieldType,
              ...(field.textProjection ? { textProjection: field.textProjection } : {}),
            })),
          },
        })
      ).rejects.toThrow(/managed substring search objects are stale/i);
    } finally {
      await cleanupExecutorMeta({
        db,
        tableId,
        baseId: schemaName,
      });
      await sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`).execute(db);
    }
  }, 60_000);
});

const createTestId = (prefix: string): string => {
  const seed = `${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `${prefix}${seed
    .replace(/[^0-9a-z]/gi, '')
    .padEnd(16, '0')
    .slice(0, 16)}`;
};

const ensureExecutorMeta = async (input: {
  readonly db: Kysely<UnknownPostgresDatabase>;
  readonly tableId: string;
  readonly baseId: string;
  readonly dbTableName: string;
}): Promise<void> => {
  const spaceId = createMetaSpaceId(input.baseId);
  await sql`
    CREATE TABLE IF NOT EXISTS space (
      id text PRIMARY KEY,
      name text NOT NULL,
      credit integer,
      deleted_time timestamp with time zone,
      created_by text NOT NULL DEFAULT 'test',
      created_time timestamp with time zone NOT NULL DEFAULT now(),
      last_modified_by text,
      last_modified_time timestamp with time zone,
      is_template boolean
    )
  `.execute(input.db);
  await sql`
    CREATE TABLE IF NOT EXISTS base (
      id text PRIMARY KEY,
      space_id text NOT NULL REFERENCES space(id),
      name text NOT NULL,
      "order" double precision NOT NULL DEFAULT 0,
      icon text,
      schema_pass text,
      provision_state text NOT NULL DEFAULT 'ready',
      deleted_time timestamp with time zone,
      created_by text NOT NULL DEFAULT 'test',
      created_time timestamp with time zone NOT NULL DEFAULT now(),
      last_modified_by text,
      last_modified_time timestamp with time zone
    )
  `.execute(input.db);
  await sql`
    CREATE TABLE IF NOT EXISTS table_meta (
      id text PRIMARY KEY,
      base_id text NOT NULL,
      name text NOT NULL DEFAULT 'Search Vector Test',
      description text,
      icon text,
      db_table_name text NOT NULL,
      db_view_name text,
      provision_state text NOT NULL DEFAULT 'ready',
      version integer NOT NULL DEFAULT 1,
      search_index jsonb,
      "order" double precision NOT NULL DEFAULT 0,
      created_time timestamp with time zone NOT NULL DEFAULT now(),
      last_modified_time timestamp with time zone,
      deleted_time timestamp with time zone,
      created_by text NOT NULL DEFAULT 'test',
      last_modified_by text
    )
  `.execute(input.db);
  await sql`ALTER TABLE table_meta ADD COLUMN IF NOT EXISTS search_index jsonb`.execute(input.db);
  await sql`
    INSERT INTO space (id, name, created_by)
    VALUES (${spaceId}, 'Search Vector Test Space', 'test')
    ON CONFLICT (id)
    DO UPDATE SET name = EXCLUDED.name
  `.execute(input.db);
  await sql`
    INSERT INTO base (id, space_id, name, "order", created_by)
    VALUES (${input.baseId}, ${spaceId}, 'Search Vector Test Base', 0, 'test')
    ON CONFLICT (id)
    DO UPDATE SET
      space_id = EXCLUDED.space_id,
      name = EXCLUDED.name
  `.execute(input.db);
  await sql`
    INSERT INTO table_meta (id, base_id, name, db_table_name, version, "order", created_by)
    VALUES (${input.tableId}, ${input.baseId}, 'Search Vector Test', ${input.dbTableName}, 1, 0, 'test')
    ON CONFLICT (id)
    DO UPDATE SET
      base_id = EXCLUDED.base_id,
      db_table_name = EXCLUDED.db_table_name
  `.execute(input.db);
};

const cleanupExecutorMeta = async (input: {
  readonly db: Kysely<UnknownPostgresDatabase>;
  readonly tableId: string;
  readonly baseId: string;
}): Promise<void> => {
  if (await relationExists(input.db, 'table_query_search_vector_config')) {
    await sql`DELETE FROM table_query_search_vector_config WHERE table_id = ${input.tableId}`.execute(
      input.db
    );
  }
  if (await relationExists(input.db, 'table_meta')) {
    await sql`DELETE FROM table_meta WHERE id = ${input.tableId}`.execute(input.db);
  }
  if (await relationExists(input.db, 'base')) {
    await sql`DELETE FROM base WHERE id = ${input.baseId}`.execute(input.db);
  }
  if (await relationExists(input.db, 'space')) {
    await sql`DELETE FROM space WHERE id = ${createMetaSpaceId(input.baseId)}`.execute(input.db);
  }
};

const createMetaSpaceId = (baseId: string): string => `spc_${baseId}`;

const relationExists = async (
  db: Kysely<UnknownPostgresDatabase>,
  relationName: string
): Promise<boolean> => {
  const result = await sql<{ exists: boolean }>`
    SELECT to_regclass(${relationName}) IS NOT NULL AS exists
  `.execute(db);
  return Boolean(result.rows[0]?.exists);
};

const createSearchVectorFixture = async (input: {
  readonly db: Kysely<UnknownPostgresDatabase>;
  readonly schemaName: string;
  readonly physicalTableName: string;
  readonly rowCount: number;
}): Promise<void> => {
  const physicalTableSql = makePhysicalTableSql(input.schemaName, input.physicalTableName);
  await sql.raw(`CREATE SCHEMA ${quoteIdentifier(input.schemaName)}`).execute(input.db);
  await sql
    .raw(
      `CREATE TABLE ${physicalTableSql} (
        "__id" text PRIMARY KEY,
        ${quoteIdentifier('fld_title')} text,
        ${quoteIdentifier('fld_notes')} text,
        ${quoteIdentifier('fld_count')} integer
      )`
    )
    .execute(input.db);
  await sql
    .raw(
      `INSERT INTO ${physicalTableSql} ("__id", ${quoteIdentifier('fld_title')}, ${quoteIdentifier(
        'fld_notes'
      )}, ${quoteIdentifier('fld_count')})
       SELECT 'rec_' || i::text,
              CASE WHEN i = 4242 THEN 'needle package target'
                   WHEN i = 8424 THEN 'invoice alpha target'
                   WHEN i = 126 THEN '上海订单已完成'
                   WHEN i = 127 THEN '客户_100%确认'
                   WHEN i = 128 THEN 'مرحبا طلب'
                   WHEN i = 129 THEN 'MixedCaseSKU-AbC123'
                   ELSE md5(i::text) || md5((i + 100000)::text)
              END,
              CASE WHEN i = 4242 THEN 'shipment note target'
                   WHEN i = 8424 THEN 'customer billing target'
                   WHEN i = 130 THEN 'scope-only note value'
                   ELSE md5((i + 200000)::text)
              END,
              i
       FROM generate_series(1, ${input.rowCount}) AS i`
    )
    .execute(input.db);
  await sql.raw(`ANALYZE ${physicalTableSql}`).execute(input.db);
};

const createSearchVectorTableAggregate = (input: {
  readonly baseId: string;
  readonly tableId: string;
  readonly physicalTableName: string;
}): Table => {
  const builder = Table.builder()
    .withId(TableId.create(input.tableId)._unsafeUnwrap())
    .withBaseId(BaseId.create(input.baseId)._unsafeUnwrap())
    .withName(TableName.create('Query Ops Search Vector')._unsafeUnwrap())
    .withDbTableName(
      DbTableName.rehydrate(`${input.baseId}.${input.physicalTableName}`)._unsafeUnwrap()
    );

  builder
    .field()
    .singleLineText()
    .withId(FieldId.create('fldTqOpsSearchTitle')._unsafeUnwrap())
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .longText()
    .withId(FieldId.create('fldTqOpsSearchNotes')._unsafeUnwrap())
    .withName(FieldName.create('Notes')._unsafeUnwrap())
    .done();
  builder
    .field()
    .number()
    .withId(FieldId.create('fldTqOpsSearchCount')._unsafeUnwrap())
    .withName(FieldName.create('Count')._unsafeUnwrap())
    .done();
  builder.view().grid().withName(ViewName.create('Grid')._unsafeUnwrap()).done();

  const table = builder.build()._unsafeUnwrap();
  const [titleField, notesField, countField] = table.getFields();
  titleField?.setDbFieldName(DbFieldName.rehydrate('fld_title')._unsafeUnwrap())._unsafeUnwrap();
  notesField?.setDbFieldName(DbFieldName.rehydrate('fld_notes')._unsafeUnwrap())._unsafeUnwrap();
  countField?.setDbFieldName(DbFieldName.rehydrate('fld_count')._unsafeUnwrap())._unsafeUnwrap();
  return table;
};

type SearchQueryInput = {
  readonly db: Kysely<UnknownPostgresDatabase>;
  readonly physicalTableSql: string;
  readonly fieldDbNames: readonly string[];
  readonly generatedColumnName: string;
  readonly languageConfig: string;
  readonly search: string;
};

const escapeLikePattern = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');

const buildDefaultSearchPredicate = (fieldDbNames: readonly string[], search: string) =>
  sql.join(
    fieldDbNames.map(
      (fieldDbName) =>
        sql`COALESCE(${sql.ref(fieldDbName)}, '') ILIKE ${`%${escapeLikePattern(
          search
        )}%`} ESCAPE '\\'`
    ),
    sql` OR `
  );

const querySearchRecordIds = async (
  input: SearchQueryInput & {
    readonly accessPath: 'default' | 'generated_text';
  }
): Promise<string[]> => {
  const predicate =
    input.accessPath === 'default'
      ? buildDefaultSearchPredicate(input.fieldDbNames, input.search)
      : sql`${sql.ref(input.generatedColumnName)} LIKE lower(${`%${escapeLikePattern(
          input.search
        )}%`}) ESCAPE '\\' AND (${buildDefaultSearchPredicate(input.fieldDbNames, input.search)})`;
  const result = await sql<{ id: string }>`
    SELECT "__id" AS id
    FROM ${sql.raw(input.physicalTableSql)}
    WHERE ${predicate}
    ORDER BY "__id"
  `.execute(input.db);
  return result.rows.map((row) => row.id);
};

const querySearchCount = async (
  input: SearchQueryInput & {
    readonly accessPath: 'default' | 'generated_text';
  }
): Promise<void> => {
  const predicate =
    input.accessPath === 'default'
      ? buildDefaultSearchPredicate(input.fieldDbNames, input.search)
      : sql`${sql.ref(input.generatedColumnName)} LIKE lower(${`%${escapeLikePattern(
          input.search
        )}%`}) ESCAPE '\\' AND (${buildDefaultSearchPredicate(input.fieldDbNames, input.search)})`;
  await sql`
    SELECT count(*)
    FROM ${sql.raw(input.physicalTableSql)}
    WHERE ${predicate}
  `.execute(input.db);
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const measureSearchDurations = async (
  input: SearchQueryInput & {
    readonly accessPath: 'default' | 'generated_text';
  }
): Promise<number[]> => {
  for (let warmup = 0; warmup < 2; warmup += 1) {
    await querySearchCount(input);
  }

  const durations: number[] = [];
  for (let iteration = 0; iteration < 7; iteration += 1) {
    const startedAt = process.hrtime.bigint();
    await querySearchCount(input);
    durations.push(Number(process.hrtime.bigint() - startedAt) / 1_000_000);
  }
  return durations;
};

const compareMedianSearchDuration = async (
  input: SearchQueryInput
): Promise<{
  readonly defaultMedianMs: number;
  readonly generatedTextMedianMs: number;
}> => {
  const defaultDurations = await measureSearchDurations({ ...input, accessPath: 'default' });
  const generatedTextDurations = await measureSearchDurations({
    ...input,
    accessPath: 'generated_text',
  });
  return {
    defaultMedianMs: median(defaultDurations),
    generatedTextMedianMs: median(generatedTextDurations),
  };
};
