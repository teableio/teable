import type { Server } from 'node:http';

import {
  createV2PostgresDb,
  registerV2PostgresDataDb,
  registerV2PostgresMetaDb,
  V2PgTableSchemaCoordination,
  v2DataDbTokens,
  v2PostgresDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
import {
  createStandaloneExecutionContext,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  apiErrorResponseDtoSchema,
  createRecordOkResponseSchema,
  createTableOkResponseSchema,
  listTableRecordsOkResponseSchema,
  updateFieldOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  ActorId,
  v2CoreTokens,
  type ITableSchemaCoordination,
  type ITableSchemaCoordinationLease,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import express from 'express';
import { Kysely, sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { createE2eTestContainer } from './shared/createE2eTestContainer';

const startServer = async (runtime: IV2NodeTestContainer) => {
  const executionContext = await createStandaloneExecutionContext(runtime);
  const app = express();
  app.use(
    createV2ExpressRouter({
      createContainer: () => runtime.container,
      createExecutionContext: () => executionContext,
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

const createTableWithFormula = async (baseUrl: string, baseId: string) => {
  const nameFieldId = `fld${'n'.repeat(16)}`;
  const formulaFieldId = `fld${'f'.repeat(16)}`;
  const response = await fetch(`${baseUrl}/tables/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseId,
      name: 'Field update coordination',
      fields: [
        { id: nameFieldId, name: 'Name', type: 'singleLineText', isPrimary: true },
        {
          id: formulaFieldId,
          name: 'F',
          type: 'formula',
          options: { expression: `UPPER({${nameFieldId}})` },
        },
      ],
      views: [{ type: 'grid' }],
    }),
  });
  expect(response.status).toBe(201);
  const body = createTableOkResponseSchema.parse(await response.json());
  return { tableId: body.data.table.id, nameFieldId, formulaFieldId };
};

const createRecord = async (baseUrl: string, tableId: string, fields: Record<string, unknown>) => {
  const response = await fetch(`${baseUrl}/tables/createRecord`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, fields }),
  });
  expect(response.status).toBe(201);
  return createRecordOkResponseSchema.parse(await response.json()).data.record;
};

const listRecords = async (baseUrl: string, baseId: string, tableId: string) => {
  const params = new URLSearchParams({ baseId, tableId });
  const response = await fetch(`${baseUrl}/tables/listRecords?${params.toString()}`);
  expect(response.status).toBe(200);
  return listTableRecordsOkResponseSchema.parse(await response.json()).data.records;
};

const updateFormula = (
  baseUrl: string,
  tableId: string,
  fieldId: string,
  expression: string,
  signal?: AbortSignal
) =>
  fetch(`${baseUrl}/tables/updateField`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tableId, fieldId, field: { options: { expression } } }),
    signal,
  });

const drainOutbox = async (runtime: IV2NodeTestContainer) => {
  for (let round = 0; round < 20; round += 1) {
    if ((await runtime.processOutbox()) === 0) return;
  }
};

describe('T8882 field update schema coordination', () => {
  it('rejects a field update while a record write holds the shared lease', async () => {
    const runtime = await createE2eTestContainer({
      dbMode: 'postgres',
      schemaCoordination: { lockTimeoutMillis: 150 },
    });
    let httpServer: Server | undefined;
    let lease: ITableSchemaCoordinationLease | undefined;
    try {
      const started = await startServer(runtime);
      httpServer = started.server;
      const baseUrl = started.baseUrl;
      const { tableId, nameFieldId, formulaFieldId } = await createTableWithFormula(
        baseUrl,
        runtime.baseId.toString()
      );
      const lowerExpression = `LOWER({${nameFieldId}})`;
      await createRecord(baseUrl, tableId, { [nameFieldId]: 'After' });
      await drainOutbox(runtime);

      const coordination = runtime.container.resolve<ITableSchemaCoordination>(
        v2CoreTokens.tableSchemaCoordination
      );
      lease = (
        await coordination.acquire(
          {
            operationAttribution: startOperationAttribution(),
            actorId: ActorId.create('system')._unsafeUnwrap(),
          },
          [tableId],
          'shared'
        )
      )._unsafeUnwrap();

      const blocked = await updateFormula(
        baseUrl,
        tableId,
        formulaFieldId,
        lowerExpression,
        AbortSignal.timeout(5_000)
      );
      expect(blocked.status).toBe(409);
      expect(apiErrorResponseDtoSchema.parse(await blocked.json()).error).toMatchObject({
        code: 'schema_coordination.busy',
        details: { tableIds: [tableId], mode: 'exclusive' },
      });

      const [unchanged] = await listRecords(baseUrl, runtime.baseId.toString(), tableId);
      expect(unchanged?.fields[formulaFieldId]).toBe('AFTER');

      await lease.release();
      lease = undefined;

      const updated = await updateFormula(
        baseUrl,
        tableId,
        formulaFieldId,
        lowerExpression,
        AbortSignal.timeout(5_000)
      );
      expect(updated.status).toBe(200);
      updateFieldOkResponseSchema.parse(await updated.json());
      await drainOutbox(runtime);

      const [recomputed] = await listRecords(baseUrl, runtime.baseId.toString(), tableId);
      expect(recomputed?.fields[formulaFieldId]).toBe('after');
    } finally {
      await lease?.release();
      if (httpServer) {
        const closed = Promise.withResolvers<void>();
        httpServer.close((error: Error | undefined) =>
          error ? closed.reject(error) : closed.resolve()
        );
        await closed.promise;
      }
      await runtime.dispose();
    }
  }, 120_000);

  it('coordinates a field update when metadata and data live in separate databases', async () => {
    const dataDatabaseName = `byodb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let metaUrl: string | undefined;
    let runtime: IV2NodeTestContainer | undefined;
    let httpServer: Server | undefined;
    let lease: ITableSchemaCoordinationLease | undefined;
    let independent: V2PgTableSchemaCoordination | undefined;
    try {
      runtime = await createE2eTestContainer({
        dbMode: 'postgres',
        schemaCoordination: { lockTimeoutMillis: 150 },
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
          container.registerInstance(v2PostgresDbTokens.db, dataDb);
          container.registerInstance(v2PostgresDbTokens.config, {
            pg: { connectionString: dataConnectionString },
          });
        },
      });
      const created = runtime;
      const started = await startServer(created);
      httpServer = started.server;
      const baseUrl = started.baseUrl;
      independent = new V2PgTableSchemaCoordination({
        connectionString: created.connectionString,
        lockTimeoutMillis: 150,
      });
      const metaDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(created.metaDb);
      const dataDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(created.dataDb);
      expect(metaDatabase.rows[0]?.name).not.toBe(dataDatabase.rows[0]?.name);

      const { tableId, nameFieldId, formulaFieldId } = await createTableWithFormula(
        baseUrl,
        created.baseId.toString()
      );
      lease = (
        await independent.acquire(
          {
            operationAttribution: startOperationAttribution(),
            actorId: ActorId.create('system')._unsafeUnwrap(),
          },
          [tableId],
          'shared'
        )
      )._unsafeUnwrap();

      const blocked = await updateFormula(
        baseUrl,
        tableId,
        formulaFieldId,
        `LOWER({${nameFieldId}})`,
        AbortSignal.timeout(5_000)
      );
      expect(blocked.status).toBe(409);
      expect(apiErrorResponseDtoSchema.parse(await blocked.json()).error).toMatchObject({
        code: 'schema_coordination.busy',
        details: { tableIds: [tableId], mode: 'exclusive' },
      });

      await lease.release();
      lease = undefined;
      const updated = await updateFormula(
        baseUrl,
        tableId,
        formulaFieldId,
        `LOWER({${nameFieldId}})`,
        AbortSignal.timeout(5_000)
      );
      expect(updated.status).toBe(200);
      updateFieldOkResponseSchema.parse(await updated.json());
    } finally {
      await lease?.release();
      await independent?.destroy();
      if (httpServer) {
        const closed = Promise.withResolvers<void>();
        httpServer.close((error: Error | undefined) =>
          error ? closed.reject(error) : closed.resolve()
        );
        await closed.promise;
      }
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
