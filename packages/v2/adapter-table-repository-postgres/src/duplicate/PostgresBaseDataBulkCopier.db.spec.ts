/* eslint-disable @typescript-eslint/naming-convention */
import { v2PostgresDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { createV2NodeTestContainer } from '@teable/v2-container-node-test';
import type {
  BaseDataBulkCopyPlan,
  BaseDataBulkCopyProgress,
  IBaseDataBulkCopier,
  IDurableSubscriptionCatalog,
  ITransactionalProjectionMessageJournal,
} from '@teable/v2-core';
import {
  ActorId,
  TableId,
  domainError,
  startOperationAttribution,
  v2CoreTokens,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok } from 'neverthrow';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getV2NodeTestContainer,
  setV2NodeTestContainer,
} from '../integration/testkit/v2NodeTestContainer';
import { PostgresBaseDataBulkCopier } from './PostgresBaseDataBulkCopier';

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;

const qualified = (dbTableName: string): string =>
  dbTableName.split('.').map(quoteIdentifier).join('.');

describe('PostgresBaseDataBulkCopier (db)', () => {
  it.each([false, true])(
    'journals physical create summaries in the copy transaction (append failure %s)',
    async (failAppend) => {
      const { container, baseId } = getV2NodeTestContainer();
      const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
      const realJournal = container.resolve<ITransactionalProjectionMessageJournal>(
        v2CoreTokens.projectionMessageJournal
      );
      const schema = baseId.toString();
      await createDataTables(db, schema);
      if (!failAppend) {
        await sql`INSERT INTO ${sql.raw(qualified(`${schema}.bulk_src_a`))} ("__id", "__version", "title")
        SELECT 'recExtra' || n, 1, 'large copied value' FROM generate_series(1, 301) AS n`.execute(
          db
        );
      }
      const catalog: IDurableSubscriptionCatalog = {
        snapshot: () =>
          ok({
            generation: 1,
            resolve: () =>
              ok({
                messageName: 'table.records.batch-created.v1',
                durableMode: 'active',
                sameTxTargets: [],
                directTargets: [],
                durableTargets: [
                  {
                    consumerId: 'test.copy-operation-audit',
                    consumerGeneration: 1,
                    retry: { maxAttempts: 3, policy: 'exponential-jitter' },
                    ordering: 'none',
                    idempotency: 'destination-inbox',
                    replay: 'safe',
                  },
                ],
              }),
          }),
      };
      const journal: ITransactionalProjectionMessageJournal = {
        append: async (context, messages) => {
          expect(context.transaction?.scope).toBe('data');
          const appended = await realJournal.append(context, messages);
          if (appended.isErr()) return appended;
          return failAppend
            ? err(
                domainError.infrastructure({
                  code: 'test.copy_audit_failed',
                  message: 'injected journal failure',
                })
              )
            : appended;
        },
      };
      const copier = new PostgresBaseDataBulkCopier(db, catalog, journal);
      const result = await copier.copyBaseData(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('usrExecutor')._unsafeUnwrap(),
          initiator: { type: 'appUser', id: 'apuCurrent' },
        },
        buildPlan(schema)
      );
      expect(result.isErr()).toBe(failAppend);
      const copied = await sql<{
        count: string;
      }>`SELECT count(*) AS count FROM ${sql.raw(qualified(`${schema}.bulk_tgt_a`))}`.execute(db);
      expect(Number(copied.rows[0]?.count)).toBe(failAppend ? 0 : 304);
      const messages = await sql<{
        payload: { recordCount: number; records: Array<{ recordId: string; fields: unknown[] }> };
        attribution: {
          operationId: string;
          context: { actorId: string; initiator: { type: string; id: string } };
        };
      }>`SELECT payload, attribution FROM domain_event_outbox WHERE base_id = ${schema}`.execute(
        db
      );
      expect(messages.rows).toHaveLength(failAppend ? 0 : 2);
      if (!failAppend) {
        expect(messages.rows.map((row) => row.payload.recordCount).sort((a, b) => a - b)).toEqual([
          1, 304,
        ]);
        expect(
          messages.rows.find((row) => row.payload.recordCount === 304)?.payload.records
        ).toHaveLength(200);
        expect(new Set(messages.rows.map((row) => row.attribution.operationId)).size).toBe(1);
        for (const row of messages.rows) {
          expect(row.attribution.context.actorId).toBe('usrExecutor');
          expect(row.attribution.context.initiator).toEqual({ type: 'appUser', id: 'apuCurrent' });
          expect(row.payload.records.length).toBeLessThanOrEqual(200);
          expect(row.payload.records.every((record) => record.fields.length === 0)).toBe(true);
        }
      }
    }
  );

  it.each([
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
  ])(
    'preserves source creator capability %s into destination capability %s and resets modifiers',
    async (sourceVersion, targetVersion) => {
      const { container, baseId } = getV2NodeTestContainer();
      const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
      const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
      const schema = baseId.toString();
      await createDataTables(db, schema);
      const plan = buildPlan(schema);
      const source = `${schema}.bulk_src_a`;
      const target = `${schema}.bulk_tgt_a`;
      const columns = [
        '__created_by_actor_type',
        '__created_by_actor_id',
        '__last_modified_by_actor_type',
        '__last_modified_by_actor_id',
      ];
      for (const table of [source, target]) {
        await sql
          .raw(`ALTER TABLE ${qualified(table)}
          ADD COLUMN "__created_by" text,
          ADD COLUMN "__last_modified_by" text,
          ADD COLUMN "__last_modified_time" timestamptz`)
          .execute(db);
      }
      for (const table of [
        ...(sourceVersion === 1 ? [source] : []),
        ...(targetVersion === 1 ? [target] : []),
      ]) {
        for (const column of columns) {
          await sql
            .raw(`ALTER TABLE ${qualified(table)} ADD COLUMN ${quoteIdentifier(column)} text`)
            .execute(db);
        }
      }
      await sql`UPDATE ${sql.raw(qualified(source))}
        SET "__created_by" = 'usrOriginal', "__last_modified_by" = 'usrModifier',
            "__last_modified_time" = '2020-01-02T00:00:00Z'::timestamptz`.execute(db);
      if (sourceVersion === 1) {
        await sql`UPDATE ${sql.raw(qualified(source))}
          SET "__created_by_actor_type" = 'appUser',
              "__created_by_actor_id" = ${"apuOriginal'quoted"},
              "__last_modified_by_actor_type" = 'user',
              "__last_modified_by_actor_id" = 'usrModifier'
          WHERE "__id" <> 'reca3'`.execute(db);
      }
      plan.tables[0]!.targetActorStorageVersion = targetVersion;
      const result = await copier.copyBaseData(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('usrExecutor')._unsafeUnwrap(),
          initiator: { type: 'appUser', id: 'apuCurrent' },
        },
        plan,
        () => undefined
      );
      expect(result.isOk()).toBe(true);
      const actorSelect =
        targetVersion === 1 ? sql`, ${sql.join(columns.map((column) => sql.ref(column)))}` : sql``;
      const copied = await sql<Record<string, unknown>>`
        SELECT "__id", "__created_by", "__last_modified_by", "__last_modified_time"${actorSelect}
        FROM ${sql.raw(qualified(target))} ORDER BY "__id"`.execute(db);
      expect(copied.rows).toHaveLength(3);
      for (const row of copied.rows) {
        expect(row.__created_by).toBe('usrOriginal');
        expect(row.__last_modified_by).toBeNull();
        expect(row.__last_modified_time).toBeNull();
        if (targetVersion === 1) {
          const hasCreator = sourceVersion === 1 && row.__id !== 'reca3';
          expect(row.__created_by_actor_type).toBe(hasCreator ? 'appUser' : null);
          expect(row.__created_by_actor_id).toBe(hasCreator ? "apuOriginal'quoted" : null);
          expect(row.__last_modified_by_actor_type).toBeNull();
          expect(row.__last_modified_by_actor_id).toBeNull();
        }
      }
    }
  );

  beforeEach(async () => {
    setV2NodeTestContainer(await createV2NodeTestContainer());
  });

  const createDataTables = async (db: Kysely<V1TeableDatabase>, schema: string) => {
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`).execute(db);
    // Ordinary table: full copy including the remapped link fk column.
    for (const table of [`${schema}.bulk_src_a`, `${schema}.bulk_tgt_a`]) {
      await sql
        .raw(
          `CREATE TABLE ${qualified(table)} (
            "__id" text PRIMARY KEY,
            "__auto_number" serial,
            "__version" integer,
            "title" text,
            "__fk_fldoldlink000001" text,
            "computed_col" text,
            "__created_time" timestamptz DEFAULT now()
          )`
        )
        .execute(db);
    }
    // Table with a cross-base link value column (json) that downgrades to text.
    for (const [table, linkColumnType] of [
      [`${schema}.bulk_src_b`, 'jsonb'],
      [`${schema}.bulk_tgt_b`, 'text'],
    ] as const) {
      await sql
        .raw(
          `CREATE TABLE ${qualified(table)} (
            "__id" text PRIMARY KEY,
            "__auto_number" serial,
            "__version" integer,
            "name" text,
            "link_ext" ${linkColumnType},
            "__created_time" timestamptz DEFAULT now()
          )`
        )
        .execute(db);
    }
    await sql
      .raw(
        `INSERT INTO ${qualified(`${schema}.bulk_src_a`)} ("__id", "__version", "title", "__fk_fldoldlink000001", "computed_col")
         VALUES ('reca1', 5, 'alpha', 'recx1', 'computed-1'),
                ('reca2', 5, 'beta', 'recx2', 'computed-2'),
                ('reca3', 5, 'gamma', NULL, 'computed-3')`
      )
      .execute(db);
    await sql
      .raw(
        `INSERT INTO ${qualified(`${schema}.bulk_src_b`)} ("__id", "__version", "name", "link_ext")
         VALUES ('recb1', 2, 'delta', '{"id":"recExt","title":"Ext Title"}'::jsonb)`
      )
      .execute(db);
    // The production T6990 shape: a same-named foreign key on several tables in
    // one schema (v2 names link FKs `fk_{column}`, legacy bases carry a bogus
    // self-FK `fk___id` on the record id column).
    for (const table of [
      `${schema}.bulk_src_a`,
      `${schema}.bulk_tgt_a`,
      `${schema}.bulk_src_b`,
      `${schema}.bulk_tgt_b`,
    ]) {
      await sql
        .raw(
          `ALTER TABLE ${qualified(table)} ADD CONSTRAINT "fk___id" FOREIGN KEY ("__id") REFERENCES ${qualified(table)} ("__id") ON DELETE SET NULL`
        )
        .execute(db);
    }
    await sql
      .raw(
        `CREATE TABLE ${qualified(`${schema}.junction_bulk_old`)} ("__fk_old_self" text, "__fk_old_foreign" text)`
      )
      .execute(db);
    await sql
      .raw(
        `CREATE TABLE ${qualified(`${schema}.junction_bulk_new`)} ("__fk_new_self" text, "__fk_new_foreign" text)`
      )
      .execute(db);
    await sql
      .raw(
        `INSERT INTO ${qualified(`${schema}.junction_bulk_old`)} VALUES ('reca1', 'recb1'), ('reca2', 'recb1')`
      )
      .execute(db);
  };

  const buildPlan = (schema: string): BaseDataBulkCopyPlan => ({
    targetBaseId: schema,
    tables: [
      {
        sourceTableId: 'tblSrcA',
        targetTableId: `tbl${'a'.repeat(16)}`,
        targetTableName: 'Target A',
        sourceDbTableName: `${schema}.bulk_src_a`,
        targetDbTableName: `${schema}.bulk_tgt_a`,
        excludedTargetColumns: ['computed_col'],
        linkValueColumns: [],
      },
      {
        sourceTableId: 'tblSrcB',
        targetTableId: `tbl${'b'.repeat(16)}`,
        targetTableName: 'Target B',
        sourceDbTableName: `${schema}.bulk_src_b`,
        targetDbTableName: `${schema}.bulk_tgt_b`,
        excludedTargetColumns: [],
        linkValueColumns: [
          { dbFieldName: 'link_ext', selfKeyName: '__id', isMultipleCellValue: false },
        ],
      },
    ],
    junctions: [
      {
        sourceJunctionDbTableName: `${schema}.junction_bulk_old`,
        targetJunctionDbTableName: `${schema}.junction_bulk_new`,
        sourceSelfKeyName: '__fk_old_self',
        sourceForeignKeyName: '__fk_old_foreign',
        targetSelfKeyName: '__fk_new_self',
        targetForeignKeyName: '__fk_new_foreign',
      },
    ],
    viewIdMap: {},
    fieldIdMap: { fldoldlink000001: 'fldnewlink000001' },
    batchSize: 2,
  });

  it('relocates date columns using PostgreSQL gap and overlap rules without changing the source', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`).execute(db);
    for (const name of ['date_src', 'date_target']) {
      await sql
        .raw(`CREATE TABLE ${qualified(`${schema}.${name}`)} (
        "__id" text PRIMARY KEY, "__auto_number" serial, "__version" integer,
        "start" timestamptz, "unchanged" timestamptz
      )`)
        .execute(db);
    }
    await sql
      .raw(`INSERT INTO ${qualified(`${schema}.date_src`)}
      ("__id", "__version", "start", "unchanged") VALUES
      ('recSpring', 1, '2027-03-14T02:30:00Z', '2027-03-14T02:30:00Z'),
      ('recFall', 1, '2027-11-07T01:30:00Z', '2027-11-07T01:30:00Z'),
      ('recEmpty', 1, NULL, NULL)`)
      .execute(db);
    const plan: BaseDataBulkCopyPlan = {
      targetBaseId: baseId.toString(),
      tables: [
        {
          sourceTableId: 'tblSource',
          targetTableId: TableId.generate()._unsafeUnwrap().toString(),
          targetTableName: 'Dates',
          sourceDbTableName: `${schema}.date_src`,
          targetDbTableName: `${schema}.date_target`,
          excludedTargetColumns: [],
          linkValueColumns: [],
          dateTimeZoneConversions: [
            {
              dbFieldName: 'start',
              sourceTimeZone: 'UTC',
              targetTimeZone: 'America/Los_Angeles',
            },
          ],
        },
      ],
      junctions: [],
      viewIdMap: {},
      fieldIdMap: {},
      batchSize: 2,
    };
    const result = await copier.copyBaseData(context, plan);
    expect(
      result.isOk(),
      result.isErr() ? `${result.error.code}:${result.error.message}` : ''
    ).toBe(true);
    expect(result._unsafeUnwrap().recordsLength).toBe(3);
    const copied = await sql<{ id: string; start: Date | null; unchanged: Date | null }>`
      SELECT "__id" AS id, "start", "unchanged"
      FROM ${sql.raw(qualified(`${schema}.date_target`))} ORDER BY "__auto_number"
    `.execute(db);
    expect(
      copied.rows.map((row) => ({
        id: row.id,
        start: row.start?.toISOString() ?? null,
        unchanged: row.unchanged?.toISOString() ?? null,
      }))
    ).toEqual([
      { id: 'recSpring', start: '2027-03-14T10:30:00.000Z', unchanged: '2027-03-14T02:30:00.000Z' },
      { id: 'recFall', start: '2027-11-07T09:30:00.000Z', unchanged: '2027-11-07T01:30:00.000Z' },
      { id: 'recEmpty', start: null, unchanged: null },
    ]);
    const source = await sql<{ unchanged: boolean }>`
      SELECT "start" IS NOT DISTINCT FROM "unchanged" AS unchanged
      FROM ${sql.raw(qualified(`${schema}.date_src`))}
    `.execute(db);
    expect(source.rows.every((row) => row.unchanged)).toBe(true);
  });

  it('copies rows, remapped columns and junctions while preserving same-named foreign keys', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await createDataTables(db, schema);
    const plan = buildPlan(schema);

    const supported = await copier.isSupported(context, plan);
    expect(supported._unsafeUnwrap()).toBe(true);

    const progressEvents: BaseDataBulkCopyProgress[] = [];
    const result = await copier.copyBaseData(context, plan, (progress) =>
      progressEvents.push(progress)
    );
    expect(result._unsafeUnwrap().recordsLength).toBe(4);

    const targetARows = await sql<{
      id: string;
      version: number;
      title: string;
      fk: string | null;
      computed: string | null;
    }>`
      SELECT "__id" AS id, "__version" AS version, "title",
             "__fk_fldnewlink000001" AS fk, "computed_col" AS computed
      FROM ${sql.raw(qualified(`${schema}.bulk_tgt_a`))}
      ORDER BY "__auto_number"
    `.execute(db);
    expect(targetARows.rows).toEqual([
      { id: 'reca1', version: 1, title: 'alpha', fk: 'recx1', computed: null },
      { id: 'reca2', version: 1, title: 'beta', fk: 'recx2', computed: null },
      { id: 'reca3', version: 1, title: 'gamma', fk: null, computed: null },
    ]);

    const targetBRows = await sql<{ id: string; name: string; linkExt: string | null }>`
      SELECT "__id" AS id, "name", "link_ext" AS "linkExt"
      FROM ${sql.raw(qualified(`${schema}.bulk_tgt_b`))}
    `.execute(db);
    expect(targetBRows.rows).toEqual([{ id: 'recb1', name: 'delta', linkExt: 'Ext Title' }]);

    const junctionRows = await sql<{ self: string; foreign: string }>`
      SELECT "__fk_new_self" AS self, "__fk_new_foreign" AS foreign
      FROM ${sql.raw(qualified(`${schema}.junction_bulk_new`))}
      ORDER BY "__fk_new_self"
    `.execute(db);
    expect(junctionRows.rows).toEqual([
      { self: 'reca1', foreign: 'recb1' },
      { self: 'reca2', foreign: 'recb1' },
    ]);

    // Every same-named FK survived the drop→rebuild cycle with its delete rule.
    const fkRows = await sql<{ tableName: string; deleteRule: string; validated: boolean }>`
      SELECT rel.relname AS "tableName",
             CASE con.confdeltype
               WHEN 'a' THEN 'NO ACTION'
               WHEN 'r' THEN 'RESTRICT'
               WHEN 'c' THEN 'CASCADE'
               WHEN 'n' THEN 'SET NULL'
               WHEN 'd' THEN 'SET DEFAULT'
             END AS "deleteRule",
             con.convalidated AS validated
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      WHERE con.contype = 'f' AND nsp.nspname = ${schema} AND con.conname = 'fk___id'
      ORDER BY rel.relname
    `.execute(db);
    // Clean copied rows keep a validated FK on the target: only dangling source
    // values may cost the constraint its validated state.
    expect(fkRows.rows).toEqual([
      { tableName: 'bulk_src_a', deleteRule: 'SET NULL', validated: true },
      { tableName: 'bulk_src_b', deleteRule: 'SET NULL', validated: true },
      { tableName: 'bulk_tgt_a', deleteRule: 'SET NULL', validated: true },
      { tableName: 'bulk_tgt_b', deleteRule: 'SET NULL', validated: true },
    ]);

    // Source tables are untouched.
    const sourceCount = await sql<{ count: string }>`
      SELECT COUNT(*) AS count FROM ${sql.raw(qualified(`${schema}.bulk_src_a`))}
    `.execute(db);
    expect(Number(sourceCount.rows[0]?.count)).toBe(3);

    expect(progressEvents[0]).toEqual({
      phase: 'table_data_start',
      processedRows: 0,
      totalRows: 4,
    });
    expect(
      progressEvents.filter((event) => event.phase === 'table_data_progress').length
    ).toBeGreaterThanOrEqual(3);
    expect(progressEvents[progressEvents.length - 1]).toEqual({
      phase: 'table_data_done',
      processedRows: 4,
      totalRows: 4,
    });
  });

  it('reports unsupported when a source schema is not reachable', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    const plan = buildPlan(schema);
    const unreachablePlan: BaseDataBulkCopyPlan = {
      ...plan,
      tables: [
        {
          ...plan.tables[0]!,
          sourceDbTableName: 'bseMissingSchema0000.bulk_src_a',
        },
      ],
      junctions: [],
    };

    const supported = await copier.isSupported(context, unreachablePlan);
    expect(supported._unsafeUnwrap()).toBe(false);
  });

  it('rejects an empty source schema left behind after a database move', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`).execute(db);

    const supported = await copier.isSupported(context, buildPlan(schema));

    expect(supported._unsafeUnwrap()).toBe(false);
  });

  it('rejects a plan whose source tables exist but source junction is absent', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await createDataTables(db, schema);
    await sql.raw(`DROP TABLE ${qualified(`${schema}.junction_bulk_old`)}`).execute(db);

    const supported = await copier.isSupported(context, buildPlan(schema));

    expect(supported._unsafeUnwrap()).toBe(false);
  });

  // T7655: legacy bases carry link FKs created NOT VALID (the import paths add
  // them that way to skip validating existing data), so such a table can hold
  // link values whose record no longer exists. The copier drops every FK of the
  // source and target tables and rebuilds them afterwards; rebuilding the source
  // FK as validated re-checks the source's own dangling rows, and rebuilding the
  // target FK as validated re-checks the dangling rows the copy just brought
  // over — both abort the copy with PG 23503. The source FK has to come back in
  // the state it had; the target FK has to fall back to NOT VALID instead.
  it('keeps a NOT VALID source link FK and falls back for the target FK', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`).execute(db);

    const sourceLinkColumn = '__fk_fldsrclink00000001';
    const targetLinkColumn = '__fk_fldtgtlink00000001';
    const cleanSourceLinkColumn = '__fk_fldsrclink00000002';
    const cleanTargetLinkColumn = '__fk_fldtgtlink00000002';
    const orphanSourceLinkColumn = '__fk_fldsrclink00000003';
    const orphanTargetLinkColumn = '__fk_fldtgtlink00000003';
    const sourceConstraint = `fk_${sourceLinkColumn}`;
    const targetConstraint = `fk_${targetLinkColumn}`;
    const cleanSourceConstraint = `fk_${cleanSourceLinkColumn}`;
    const cleanTargetConstraint = `fk_${cleanTargetLinkColumn}`;
    const orphanTargetConstraint = `fk_${orphanTargetLinkColumn}`;

    for (const table of ['fk_src_parent', 'fk_tgt_parent']) {
      await sql
        .raw(
          `CREATE TABLE ${qualified(`${schema}.${table}`)} (
            "__id" text PRIMARY KEY,
            "__auto_number" serial,
            "name" text
          )`
        )
        .execute(db);
    }
    for (const [table, linkColumns] of [
      ['fk_src_child', [sourceLinkColumn, cleanSourceLinkColumn, orphanSourceLinkColumn]],
      ['fk_tgt_child', [targetLinkColumn, cleanTargetLinkColumn, orphanTargetLinkColumn]],
    ] as const) {
      await sql
        .raw(
          `CREATE TABLE ${qualified(`${schema}.${table}`)} (
            "__id" text PRIMARY KEY,
            "__auto_number" serial,
            "name" text,
            ${linkColumns.map((column) => `${quoteIdentifier(column)} text`).join(',\n            ')}
          )`
        )
        .execute(db);
    }
    await sql
      .raw(
        `INSERT INTO ${qualified(`${schema}.fk_src_parent`)} ("__id", "name") VALUES ('recparent00000001', 'Parent')`
      )
      .execute(db);
    await sql
      .raw(
        `INSERT INTO ${qualified(`${schema}.fk_src_child`)} ("__id", "name", ${quoteIdentifier(sourceLinkColumn)}, ${quoteIdentifier(cleanSourceLinkColumn)}, ${quoteIdentifier(orphanSourceLinkColumn)})
         VALUES ('recchild000000001', 'Linked', 'recparent00000001', 'recparent00000001', 'recparent00000001'),
                ('recchild000000002', 'Dangling', 'recmissing0000001', 'recparent00000001', 'recmissing0000002')`
      )
      .execute(db);
    // The reported production shape: a source FK created NOT VALID, here over a
    // row whose link value has no matching record; a second NOT VALID source FK
    // covers clean rows only, and a third link column has no source FK at all.
    for (const [constraint, column] of [
      [sourceConstraint, sourceLinkColumn],
      [cleanSourceConstraint, cleanSourceLinkColumn],
    ] as const) {
      await sql
        .raw(
          `ALTER TABLE ${qualified(`${schema}.fk_src_child`)} ADD CONSTRAINT ${quoteIdentifier(constraint)} FOREIGN KEY (${quoteIdentifier(column)}) REFERENCES ${qualified(`${schema}.fk_src_parent`)} ("__id") NOT VALID`
        )
        .execute(db);
    }
    // v2 creates target link FKs validated on the still empty target table.
    for (const [constraint, column] of [
      [targetConstraint, targetLinkColumn],
      [cleanTargetConstraint, cleanTargetLinkColumn],
      [orphanTargetConstraint, orphanTargetLinkColumn],
    ] as const) {
      await sql
        .raw(
          `ALTER TABLE ${qualified(`${schema}.fk_tgt_child`)} ADD CONSTRAINT ${quoteIdentifier(constraint)} FOREIGN KEY (${quoteIdentifier(column)}) REFERENCES ${qualified(`${schema}.fk_tgt_parent`)} ("__id")`
        )
        .execute(db);
    }

    const plan: BaseDataBulkCopyPlan = {
      targetBaseId: schema,
      tables: [
        {
          sourceTableId: 'tblSrcParent',
          targetTableId: `tbl${'c'.repeat(16)}`,
          targetTableName: 'Target parent',
          sourceDbTableName: `${schema}.fk_src_parent`,
          targetDbTableName: `${schema}.fk_tgt_parent`,
          excludedTargetColumns: [],
          linkValueColumns: [],
        },
        {
          sourceTableId: 'tblSrcChild',
          targetTableId: `tbl${'d'.repeat(16)}`,
          targetTableName: 'Target child',
          sourceDbTableName: `${schema}.fk_src_child`,
          targetDbTableName: `${schema}.fk_tgt_child`,
          excludedTargetColumns: [],
          linkValueColumns: [],
        },
      ],
      junctions: [],
      viewIdMap: {},
      fieldIdMap: {
        fldsrclink00000001: 'fldtgtlink00000001',
        fldsrclink00000002: 'fldtgtlink00000002',
        fldsrclink00000003: 'fldtgtlink00000003',
      },
      batchSize: 100,
    };

    const result = await copier.copyBaseData(context, plan);
    expect(result._unsafeUnwrap().recordsLength).toBe(3);

    const copiedRows = await sql<{
      id: string;
      link: string | null;
      cleanLink: string | null;
      orphanLink: string | null;
    }>`
      SELECT "__id" AS id, ${sql.ref(targetLinkColumn)} AS link,
             ${sql.ref(cleanTargetLinkColumn)} AS "cleanLink",
             ${sql.ref(orphanTargetLinkColumn)} AS "orphanLink"
      FROM ${sql.raw(qualified(`${schema}.fk_tgt_child`))}
      ORDER BY "__auto_number"
    `.execute(db);
    expect(copiedRows.rows).toEqual([
      {
        id: 'recchild000000001',
        link: 'recparent00000001',
        cleanLink: 'recparent00000001',
        orphanLink: 'recparent00000001',
      },
      {
        id: 'recchild000000002',
        link: 'recmissing0000001',
        cleanLink: 'recparent00000001',
        orphanLink: 'recmissing0000002',
      },
    ]);

    const fkState = async (table: string, constraintName: string) => {
      const rows = await sql<{ validated: boolean }>`
        SELECT con.convalidated AS validated
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE con.contype = 'f' AND nsp.nspname = ${schema}
          AND rel.relname = ${table} AND con.conname = ${constraintName}
      `.execute(db);
      return rows.rows;
    };

    // Source FKs come back exactly as they were, and the source column that had
    // no FK still has none.
    expect(await fkState('fk_src_child', sourceConstraint)).toEqual([{ validated: false }]);
    expect(await fkState('fk_src_child', cleanSourceConstraint)).toEqual([{ validated: false }]);
    expect(await fkState('fk_src_child', `fk_${orphanSourceLinkColumn}`)).toEqual([]);
    // Target FKs: the one over copied dangling values falls back to NOT VALID,
    // while clean copied values keep the constraint validated — including the
    // column whose source FK is missing, where only the data decides.
    expect(await fkState('fk_tgt_child', targetConstraint)).toEqual([{ validated: false }]);
    expect(await fkState('fk_tgt_child', cleanTargetConstraint)).toEqual([{ validated: true }]);
    expect(await fkState('fk_tgt_child', orphanTargetConstraint)).toEqual([{ validated: false }]);
  });

  it('preserves internal FKs and view row orders while downgrading cross-base links and skipping legacy pending order columns', async () => {
    const { container, baseId } = getV2NodeTestContainer();
    const copier = container.resolve<IBaseDataBulkCopier>(v2CoreTokens.baseDataBulkCopier);
    const db = container.resolve<Kysely<V1TeableDatabase>>(v2PostgresDbTokens.db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const schema = baseId.toString();
    await sql.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`).execute(db);

    const src = `${schema}.legacy_mixed_src`;
    const tgt = `${schema}.legacy_mixed_tgt`;
    await sql
      .raw(
        `CREATE TABLE ${qualified(src)} (
          "__id" text PRIMARY KEY,
          "__auto_number" serial,
          "__version" integer,
          "__row_viwsrc0000000001" double precision,
          "__pending_row_order_viwsrc0000000001" double precision,
          "title" text,
          "vendor" jsonb,
          "orders" jsonb,
          "__fk_fldcross00000001" text,
          "__fk_fldcross00000001_order" double precision,
          "__fk_fldlocal00000001" text,
          "__fk_fld_custom_order" text DEFAULT 'Pending',
          "__fk_fldhistoric00001_order" text DEFAULT '12.75',
          "__fk_fldlegacyv1_order" varchar(255) DEFAULT '-1.5',
          "__fk_fldlocal00000001_order" double precision
        )`
      )
      .execute(db);
    await sql
      .raw(
        `CREATE TABLE ${qualified(tgt)} (
          "__id" text PRIMARY KEY,
          "__auto_number" serial,
          "__version" integer,
          "__row_viwtgt0000000001" double precision,
          "title" text,
          "vendor" text,
          "orders" text,
          "__fk_fld_custom_order" text,
          "__fk_fldlocalnew00001" text
        )`
      )
      .execute(db);
    await sql
      .raw(
        `INSERT INTO ${qualified(src)} (
          "__id", "__version", "__row_viwsrc0000000001", "__pending_row_order_viwsrc0000000001",
          "title", "vendor", "orders",
          "__fk_fldcross00000001", "__fk_fldcross00000001_order",
          "__fk_fldlocal00000001", "__fk_fldlocal00000001_order"
        ) VALUES (
          'recmix1', 1, 42.5, 99.0,
          'Row 1',
          '{"id":"recV1","title":"供应商甲"}'::jsonb,
          '[{"id":"recO1","title":"订单1"},{"id":"recO2","title":"订单2"}]'::jsonb,
          'recV1', 3.0,
          'recLocal1', 7.5
        )`
      )
      .execute(db);

    const plan: BaseDataBulkCopyPlan = {
      targetBaseId: schema,
      tables: [
        {
          sourceTableId: 'tblLegacySrc',
          targetTableId: TableId.generate()._unsafeUnwrap().toString(),
          targetTableName: 'Mixed Legacy',
          sourceDbTableName: src,
          targetDbTableName: tgt,
          excludedTargetColumns: [],
          linkValueColumns: [
            {
              dbFieldName: 'vendor',
              selfKeyName: '__id',
              foreignKeyName: '__fk_fldcross00000001',
              isMultipleCellValue: false,
            },
            {
              dbFieldName: 'orders',
              selfKeyName: '__fk_fldrev0000000001',
              foreignKeyName: '__fk_fldorders0000001',
              isMultipleCellValue: true,
            },
          ],
        },
      ],
      junctions: [],
      viewIdMap: { viwsrc0000000001: 'viwtgt0000000001' },
      fieldIdMap: {
        fldcross00000001: 'fldcrossnew00001',
        fldlocal00000001: 'fldlocalnew00001',
      },
      batchSize: 10,
    };

    const result = await copier.copyBaseData(context, plan);
    expect(
      result.isOk(),
      result.isErr() ? `${result.error.code}:${result.error.message}` : ''
    ).toBe(true);

    const rows = await sql<{
      id: string;
      rowOrder: number;
      vendor: string | null;
      orders: string | null;
      localFk: string | null;
      localFkOrder: number | null;
      historicalOrder: number;
      legacyV1Order: number;
      customText: string;
    }>`
      SELECT "__id" AS id,
             "__row_viwtgt0000000001" AS "rowOrder",
             "vendor",
             "orders",
             "__fk_fldlocalnew00001" AS "localFk",
             "__fk_fld_custom_order" AS "customText",
             "__fk_fldhistoric00001_order" AS "historicalOrder",
             "__fk_fldlegacyv1_order" AS "legacyV1Order",
             "__fk_fldlocalnew00001_order" AS "localFkOrder"
      FROM ${sql.raw(qualified(tgt))}
    `.execute(db);
    expect(rows.rows).toEqual([
      {
        id: 'recmix1',
        rowOrder: 42.5,
        vendor: '供应商甲',
        orders: '订单1, 订单2',
        localFk: 'recLocal1',
        historicalOrder: 12.75,
        legacyV1Order: -1.5,
        customText: 'Pending',
        localFkOrder: 7.5,
      },
    ]);

    const targetColumns = await sql<{ columnName: string; dataType: string }>`
      SELECT column_name AS "columnName", data_type AS "dataType"
      FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = 'legacy_mixed_tgt'
    `.execute(db);
    const columnNames = targetColumns.rows.map((row) => row.columnName);
    const columnTypes = new Map(targetColumns.rows.map((row) => [row.columnName, row.dataType]));
    expect(columnNames).toContain('__fk_fldlocalnew00001_order');
    expect(columnTypes.get('__fk_fldlocalnew00001_order')).toBe('double precision');
    expect(columnNames).not.toContain('__fk_fldlocal00000001_order');
    expect(columnNames).not.toContain('__fk_fldcrossnew00001');
    expect(columnNames).not.toContain('__fk_fldcrossnew00001_order');
    expect(columnNames).not.toContain('__fk_fldcross00000001');
    expect(columnNames).not.toContain('__fk_fldcross00000001_order');
    expect(columnNames).not.toContain('__pending_row_order_viwsrc0000000001');
  });
});
