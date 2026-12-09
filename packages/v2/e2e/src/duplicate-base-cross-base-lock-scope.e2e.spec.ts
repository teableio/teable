/**
 * T8883 — a base duplicate's final computed completion must not lock a retained
 * cross-base link's storage in the foreign base.
 *
 * A two-way OneMany link keeps its FK on the foreign table; for a cross-base
 * link that schema is another base (and, on a split deployment, may not exist on
 * the target data connection). Locks are scoped to the completed base.
 */
import type { Server } from 'node:http';

import {
  createV2PostgresDb,
  registerV2PostgresDataDb,
  registerV2PostgresMetaDb,
  v2DataDbTokens,
  v2PostgresDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  createBaseOkResponseSchema,
  createRecordOkResponseSchema,
  createTableOkResponseSchema,
  duplicateBaseOkResponseSchema,
  listTableRecordsOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  TableByIdSpec,
  TableId,
  v2CoreTokens,
  type IComputedFieldBackfillService,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import express from 'express';
import { Kysely, sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { ensureV1MetaSchema } from '../../adapter-repository-postgres/src/db/schema';

import { createE2eTestContainer } from './shared/createE2eTestContainer';
import { createExpressBasesHost } from './shared/expressBasesHost';

const startProductServer = async (runtime: IV2NodeTestContainer) => {
  const executionContext = await createStandaloneExecutionContext(runtime);
  const app = express();
  app.use(
    createV2ExpressRouter({
      createContainer: () => runtime.container,
      createExecutionContext: () => executionContext,
      basesHost: createExpressBasesHost(runtime, executionContext),
    })
  );
  const listening = Promise.withResolvers<Server>();
  const server = app.listen(0, '127.0.0.1', () => listening.resolve(server));
  server.once('error', listening.reject);
  await listening.promise;
  server.keepAliveTimeout = 0;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
};

const closeServer = async (server: Server | undefined) => {
  if (!server) return;
  const closed = Promise.withResolvers<void>();
  server.close((error: Error | undefined) => (error ? closed.reject(error) : closed.resolve()));
  await closed.promise;
};

const createBase = async (baseUrl: string, spaceId: string, name: string) => {
  const response = await fetch(`${baseUrl}/bases/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, spaceId }),
  });
  const raw = await response.json();
  expect(response.status, JSON.stringify(raw)).toBe(201);
  return createBaseOkResponseSchema.parse(raw).data.base.id;
};

const createTable = async (baseUrl: string, baseId: string, payload: Record<string, unknown>) => {
  const response = await fetch(`${baseUrl}/tables/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseId, views: [{ type: 'grid' }], ...payload }),
  });
  const raw = await response.json();
  expect(response.status, JSON.stringify(raw)).toBe(201);
  return createTableOkResponseSchema.parse(raw).data.table;
};

const createRecord = async (baseUrl: string, tableId: string, fields: Record<string, unknown>) => {
  const response = await fetch(`${baseUrl}/tables/createRecord`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, fields }),
  });
  const raw = await response.json();
  expect(response.status, JSON.stringify(raw)).toBe(201);
  return createRecordOkResponseSchema.parse(raw).data.record;
};

const listRecords = async (baseUrl: string, baseId: string, tableId: string) => {
  const params = new URLSearchParams({ baseId, tableId });
  const response = await fetch(`${baseUrl}/tables/listRecords?${params.toString()}`);
  expect(response.status).toBe(200);
  return listTableRecordsOkResponseSchema.parse(await response.json()).data.records;
};

let fixtureCounter = 0;

const nextFieldId = () => `fld${(fixtureCounter++).toString(36).padStart(16, '0')}`;

type CrossBaseFixture = {
  sourceBaseId: string;
  sourceTableId: string;
  sourceLinkFieldId: string;
  externalBaseId: string;
  externalTableId: string;
  externalRecordId: string;
  unrelatedRecordId: string;
  externalNameFieldId: string;
};

const createCrossBaseFixture = async (
  runtime: IV2NodeTestContainer,
  baseUrl: string
): Promise<CrossBaseFixture> => {
  const fixtureIndex = fixtureCounter;
  const space = await runtime.metaDb
    .selectFrom('base')
    .select('space_id')
    .where('id', '=', runtime.baseId.toString())
    .executeTakeFirstOrThrow();
  const spaceId = space.space_id!;
  const externalBaseId = await createBase(baseUrl, spaceId, 'T8883 external');

  const externalNameFieldId = nextFieldId();
  const external = await createTable(baseUrl, externalBaseId, {
    name: `External ${fixtureIndex}`,
    fields: [{ id: externalNameFieldId, name: 'Name', type: 'singleLineText', isPrimary: true }],
  });
  const externalRecord = await createRecord(baseUrl, external.id, {
    [externalNameFieldId]: 'External linked',
  });
  const unrelatedRecord = await createRecord(baseUrl, external.id, {
    [externalNameFieldId]: 'External unrelated',
  });

  const sourceBaseId = runtime.baseId.toString();
  const nameFieldId = nextFieldId();
  const formulaFieldId = nextFieldId();
  const sourceLinkFieldId = nextFieldId();
  const source = await createTable(baseUrl, sourceBaseId, {
    name: `Orders ${fixtureIndex}`,
    fields: [
      { id: nameFieldId, name: 'Name', type: 'singleLineText', isPrimary: true },
      {
        id: formulaFieldId,
        name: 'F',
        type: 'formula',
        options: { expression: `UPPER({${nameFieldId}})` },
      },
      {
        id: sourceLinkFieldId,
        name: 'Customer',
        type: 'link',
        options: {
          baseId: externalBaseId,
          relationship: 'oneMany',
          foreignTableId: external.id,
          lookupFieldId: externalNameFieldId,
        },
      },
    ],
  });
  await createRecord(baseUrl, source.id, {
    [nameFieldId]: 'Order 1',
    [sourceLinkFieldId]: [{ id: externalRecord.id }],
  });

  const { rows: linkConfig } = await sql<{
    fkHostTableName: string | null;
    foreignBaseId: string | null;
    isOneWay: string | null;
  }>`
    SELECT options::jsonb->>'fkHostTableName' AS "fkHostTableName",
           options::jsonb->>'baseId' AS "foreignBaseId",
           options::jsonb->>'isOneWay' AS "isOneWay"
    FROM field
    WHERE id = ${sourceLinkFieldId}
  `.execute(runtime.metaDb);
  const link = linkConfig[0]!;
  expect(link.isOneWay).not.toBe('true');
  expect(link.foreignBaseId).toBe(externalBaseId);
  expect(link.fkHostTableName?.split('.')[0]).toBe(externalBaseId);

  return {
    sourceBaseId,
    sourceTableId: source.id,
    sourceLinkFieldId,
    externalBaseId,
    externalTableId: external.id,
    externalRecordId: externalRecord.id,
    unrelatedRecordId: unrelatedRecord.id,
    externalNameFieldId,
  };
};

const duplicateCrossBase = async (runtime: IV2NodeTestContainer) => {
  const { baseUrl, server } = await startProductServer(runtime);
  try {
    const fixture = await createCrossBaseFixture(runtime, baseUrl);
    const response = await fetch(`${baseUrl}/bases/duplicate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceBaseId: fixture.sourceBaseId,
        name: 'Orders copy',
        withRecords: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    const data = duplicateBaseOkResponseSchema.parse(body).data;
    const targetTableId = data.tableIdMap[fixture.sourceTableId];
    const targetLinkFieldId = data.fieldIdMap[fixture.sourceLinkFieldId];
    expect(targetTableId).toBeDefined();
    expect(targetLinkFieldId).toBeDefined();
    if (!targetTableId || !targetLinkFieldId) return;

    const { rows: targetLinkConfig } = await sql<{ fkHostTableName: string | null }>`
      SELECT options::jsonb->>'fkHostTableName' AS "fkHostTableName"
      FROM field
      WHERE id = ${targetLinkFieldId}
    `.execute(runtime.metaDb);
    expect(targetLinkConfig[0]?.fkHostTableName?.split('.')[0]).toBe(fixture.externalBaseId);

    const copied = await listRecords(baseUrl, data.base.id, targetTableId);
    expect(copied).toHaveLength(1);
    expect(JSON.stringify(copied[0]?.fields[targetLinkFieldId])).toContain(
      fixture.externalRecordId
    );
  } finally {
    await closeServer(server);
  }
};

/**
 * The completion reads the copied table and its link titles, but the retained
 * link's FK storage is the foreign base. A writer holding an unrelated foreign
 * row must not stall it, and the completion must not take that table's lock.
 */
const completePastForeignWriter = async (runtime: IV2NodeTestContainer) => {
  const { baseUrl, server } = await startProductServer(runtime);
  const writeGate = Promise.withResolvers<void>();
  let writer: Promise<void> | undefined;
  let completion: ReturnType<IComputedFieldBackfillService['executeSyncTables']> | undefined;
  try {
    const fixture = await createCrossBaseFixture(runtime, baseUrl);
    const { rows: columns } = await sql<{ tableName: string; columnName: string }>`
      SELECT t.db_table_name AS "tableName", f.db_field_name AS "columnName"
      FROM field f
      JOIN table_meta t ON t.id = f.table_id
      WHERE f.id = ${fixture.externalNameFieldId}
    `.execute(runtime.metaDb);
    const { tableName, columnName } = columns[0]!;

    const writeHeld = Promise.withResolvers<void>();
    writer = runtime.dataDb.transaction().execute(async (trx) => {
      await sql`
        UPDATE ${sql.id(...tableName.split('.'))}
        SET ${sql.id(columnName)} = ${'External held'}
        WHERE __id = ${fixture.unrelatedRecordId}
      `.execute(trx);
      writeHeld.resolve();
      await writeGate.promise;
    });
    await writeHeld.promise;

    const context = await createStandaloneExecutionContext(runtime);
    const table = (
      await runtime.tableRepository.findOne(
        context,
        TableByIdSpec.create(TableId.create(fixture.sourceTableId)._unsafeUnwrap())
      )
    )._unsafeUnwrap();
    const backfill = runtime.container.resolve<IComputedFieldBackfillService>(
      v2CoreTokens.computedFieldBackfillService
    );
    const running = backfill.executeSyncTables(context, {
      tables: [table],
      skipDistinctFilter: true,
      includeOneManyTwoWay: true,
      serializeWithWriters: true,
    });
    completion = running;
    const timeout = Promise.withResolvers<string>();
    const timer = setTimeout(() => timeout.resolve('timeout'), 10_000);
    const outcome = await Promise.race([
      running.then((result) => (result.isOk() ? 'ok' : 'err')),
      timeout.promise,
    ]);
    clearTimeout(timer);
    writeGate.resolve();
    await writer;
    writer = undefined;
    expect(outcome).toBe('ok');

    const records = await listRecords(baseUrl, fixture.sourceBaseId, fixture.sourceTableId);
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records[0]?.fields[fixture.sourceLinkFieldId])).toContain(
      fixture.externalRecordId
    );

    const externalRows = await listRecords(
      baseUrl,
      fixture.externalBaseId,
      fixture.externalTableId
    );
    expect(externalRows).toHaveLength(2);
    const unrelated = externalRows.find((row) => row.id === fixture.unrelatedRecordId);
    expect(unrelated?.fields[fixture.externalNameFieldId]).toBe('External held');
  } finally {
    writeGate.resolve();
    await writer?.catch(() => undefined);
    await completion?.catch(() => undefined);
    await closeServer(server);
  }
};

describe('T8883 cross-base link lock scope', () => {
  it('duplicates a base that retains a cross-base two-way OneMany link', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    try {
      await duplicateCrossBase(runtime);
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('completes while a writer holds an unrelated foreign-base row', async () => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    try {
      await completePastForeignWriter(runtime);
    } finally {
      await runtime.dispose();
    }
  }, 120_000);

  it('keeps the scope on a split metadata/data deployment', async () => {
    const dataDatabaseName = `byodb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let metaUrl: string | undefined;
    let runtime: IV2NodeTestContainer | undefined;
    try {
      runtime = await createE2eTestContainer({
        dbMode: 'postgres',
        registerDb: async (container, config) => {
          metaUrl = config.pg.connectionString;
          if (!metaUrl) throw new Error('Missing metadata connection string');
          const admin = await createV2PostgresDb({ pg: { connectionString: metaUrl } });
          try {
            await sql`create database ${sql.id(dataDatabaseName)}`.execute(admin);
          } finally {
            await admin.destroy();
          }
          const dataUrl = new URL(metaUrl);
          dataUrl.pathname = `/${dataDatabaseName}`;
          const dataConnectionString = dataUrl.toString();
          await registerV2PostgresMetaDb(container, { pg: { connectionString: metaUrl } });
          await registerV2PostgresDataDb(container, {
            pg: { connectionString: dataConnectionString },
          });
          const dataDb = container.resolve<Kysely<V1TeableDatabase>>(v2DataDbTokens.db);
          await ensureV1MetaSchema(dataDb);
          container.registerInstance(v2PostgresDbTokens.db, dataDb);
          container.registerInstance(v2PostgresDbTokens.config, {
            pg: { connectionString: dataConnectionString },
          });
        },
      });
      const metaDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(runtime.metaDb);
      const dataDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(runtime.dataDb);
      expect(metaDatabase.rows[0]?.name).not.toBe(dataDatabase.rows[0]?.name);

      await duplicateCrossBase(runtime);
      await completePastForeignWriter(runtime);
    } finally {
      await runtime?.dispose();
      if (metaUrl) {
        const admin = await createV2PostgresDb({ pg: { connectionString: metaUrl } }).catch(
          () => undefined
        );
        if (admin) {
          await sql`drop database if exists ${sql.id(dataDatabaseName)}`
            .execute(admin)
            .catch(() => undefined);
          await admin.destroy();
        }
      }
    }
  }, 120_000);
});
