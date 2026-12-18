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
  getTableByIdOkResponseSchema,
  listTableRecordsOkResponseSchema,
  updateFieldOkResponseSchema,
} from '@teable/v2-contract-http';
import { createV2ExpressRouter } from '@teable/v2-contract-http-express';
import {
  ActorId,
  domainError,
  FieldId,
  v2CoreTokens,
  type ITableRepository,
  type ITableSchemaCoordination,
  type ITableSchemaCoordinationLease,
  type IUnitOfWork,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import express from 'express';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { ensureV1MetaSchema } from '../../adapter-repository-postgres/src/db/schema';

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
  const nameFieldId = FieldId.mustGenerate().toString();
  const formulaFieldId = FieldId.mustGenerate().toString();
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
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(201);
  return createRecordOkResponseSchema.parse(body).data.record;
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

  const withSplitDatabases = async (
    run: (created: IV2NodeTestContainer, baseUrl: string) => Promise<void>
  ) => {
    const dataDatabaseName = `byodb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let metaUrl: string | undefined;
    let runtime: IV2NodeTestContainer | undefined;
    let httpServer: Server | undefined;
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
          // Record writes also access the empty legacy tables on the data connection.
          await ensureV1MetaSchema(dataDb);
          container.registerInstance(v2PostgresDbTokens.db, dataDb);
          container.registerInstance(v2PostgresDbTokens.config, {
            pg: { connectionString: dataConnectionString },
          });
        },
      });
      const created = runtime;
      const started = await startServer(created);
      httpServer = started.server;
      const metaDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(created.metaDb);
      const dataDatabase = await sql<{ name: string }>`
        SELECT current_database() AS name
      `.execute(created.dataDb);
      expect(metaDatabase.rows[0]?.name).not.toBe(dataDatabase.rows[0]?.name);
      await run(created, started.baseUrl);
    } finally {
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
  };

  const withSingleDatabase = async (run: Parameters<typeof withSplitDatabases>[0]) => {
    const runtime = await createE2eTestContainer({ dbMode: 'postgres' });
    try {
      const unitOfWork = runtime.container.resolve<IUnitOfWork>(v2CoreTokens.unitOfWork);
      expect(unitOfWork.usesSinglePhysicalDatabase?.()).toBe(true);
      const { server, baseUrl } = await startServer(runtime);
      try {
        await run(runtime, baseUrl);
      } finally {
        const closed = Promise.withResolvers<void>();
        server.close((error) => (error ? closed.reject(error) : closed.resolve()));
        await closed.promise;
      }
    } finally {
      await runtime.dispose();
    }
  };

  it('coordinates a field update when metadata and data live in separate databases', async () => {
    await withSplitDatabases(async (created, baseUrl) => {
      let lease: ITableSchemaCoordinationLease | undefined;
      const independent = new V2PgTableSchemaCoordination({
        connectionString: created.connectionString,
        lockTimeoutMillis: 150,
      });
      try {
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
        await independent.destroy();
      }
    });
  }, 120_000);

  const tableCreator =
    (baseUrl: string, baseId: string) => async (name: string, fields: unknown[]) => {
      const response = await fetch(`${baseUrl}/tables/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseId,
          name,
          fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }, ...fields],
          views: [{ type: 'grid' }],
        }),
      });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(201);
      return createTableOkResponseSchema.parse(body).data.table;
    };

  const convert = (
    baseUrl: string,
    source: { tableId: string; other: string },
    target: { tableId: string; primary: string }
  ) =>
    fetch(`${baseUrl}/tables/updateField`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        tableId: source.tableId,
        fieldId: source.other,
        field: {
          type: 'link',
          updateMode: 'full',
          options: {
            relationship: 'manyOne',
            foreignTableId: target.tableId,
            lookupFieldId: target.primary,
            isOneWay: false,
          },
        },
      }),
    });

  it.each([
    { issue: 'T8881', mode: 'BYODB', timing: 'stale', first: 'East' },
    { issue: 'T8881', mode: 'BYODB', timing: 'stale', first: 'West' },
    { issue: 'T16431', mode: 'single', timing: 'locked', first: 'East' },
    { issue: 'T16431', mode: 'single', timing: 'locked', first: 'West' },
    { issue: 'T16431', mode: 'single', timing: 'stale', first: 'East' },
    { issue: 'T16431', mode: 'single', timing: 'stale', first: 'West' },
  ])(
    '$issue retries reciprocal conversions on $mode ($timing, $first first)',
    async ({ mode, timing, first }) => {
      const run = mode === 'single' ? withSingleDatabase : withSplitDatabases;
      await run(async (runtime, baseUrl) => {
        const baseId = runtime.baseId.toString();
        const create = tableCreator(baseUrl, baseId);
        const sides = [];
        for (const name of ['East', 'West']) {
          const table = await create(name, [{ type: 'singleLineText', name: 'Other' }]);
          const primary = table.fields[0]!.id;
          const other = table.fields.find((field) => field.name === 'Other')!.id;
          const row = await createRecord(baseUrl, table.id, {
            [primary]: name.toLowerCase(),
            [other]: name === 'East' ? 'west' : 'east',
          });
          const link = FieldId.mustGenerate().toString();
          sides.push({ name, tableId: table.id, primary, other, rowId: row.id, link });
        }
        const observer = await create('Observer', [
          { type: 'singleLineText', name: 'Note' },
          ...sides.flatMap(({ name, tableId, primary, other, link }) => [
            {
              type: 'link',
              name,
              id: link,
              options: {
                relationship: 'manyOne',
                isOneWay: true,
                foreignTableId: tableId,
                lookupFieldId: primary,
              },
            },
            {
              type: 'lookup',
              name: `${name} value`,
              legacyMultiplicityDerivation: true,
              options: { foreignTableId: tableId, lookupFieldId: other, linkFieldId: link },
            },
          ]),
        ]);
        const note = observer.fields.find((field) => field.name === 'Note')!.id;
        const child = await createRecord(baseUrl, observer.id, {
          [observer.fields[0]!.id]: 'watch',
          ...Object.fromEntries(sides.map((side) => [side.link, { id: side.rowId }])),
        });
        await drainOutbox(runtime);
        const [east, west] = sides;
        const [a, b] = first === 'East' ? [east!, west!] : [west!, east!];
        const locked = timing === 'locked';
        const [winner, loser] = locked ? [a, b] : [b, a];
        const readFields = async (id: string) => {
          const response = await fetch(`${baseUrl}/tables/get?baseId=${baseId}&tableId=${id}`);
          return getTableByIdOkResponseSchema.parse(await response.json()).data.table.fields;
        };
        const [initial] = await listRecords(baseUrl, baseId, observer.id);
        for (const [source, target] of [
          [a, b],
          [b, a],
        ] as const) {
          const lookup = observer.fields.find((field) => field.name === `${source.name} value`)!;
          expect(initial!.fields[lookup.id]).toBe(target.name.toLowerCase());
        }

        // Pause just after acquiring both roots, or just before acquisition so
        // a competing commit makes the prepared field snapshots stale.
        const repo = runtime.container.resolve<
          Required<Pick<ITableRepository, 'tryLockSchemaUpdates'>>
        >(v2CoreTokens.tableRepository);
        const reserve = repo.tryLockSchemaUpdates.bind(repo);
        const prepared = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const gate = vi
          .spyOn(repo, 'tryLockSchemaUpdates')
          .mockImplementationOnce(async (...args) => {
            const reservation = locked ? await reserve(...args) : undefined;
            prepared.resolve();
            await release.promise;
            return reservation ?? reserve(...args);
          });
        const pending = convert(baseUrl, a, b);
        let firstResult: Response;
        let second: Response;
        try {
          expect(await Promise.race([prepared.promise, pending])).toBeUndefined();
          const writing = fetch(`${baseUrl}/tables/updateRecord`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tableId: observer.id,
              recordId: child.id,
              fields: { [note]: 'saved' },
            }),
          });
          // A held reservation must reject the other conversion even while the
          // note is being written. In the stale case allow the other DDL to commit.
          const competing = locked
            ? convert(baseUrl, b, a)
            : writing.then(() => convert(baseUrl, b, a));
          const [write, response] = await Promise.all([writing, competing]);
          expect(write.status, await write.text()).toBe(200);
          second = response;
        } finally {
          release.resolve();
          gate.mockRestore();
          firstResult = await pending;
        }
        const committed = locked ? firstResult : second;
        const rejected = locked ? second : firstResult;
        expect(committed.status, await committed.text()).toBe(200);
        expect(rejected.status).toBe(409);
        expect(apiErrorResponseDtoSchema.parse(await rejected.json()).error.code).toBe(
          'schema_coordination.busy'
        );
        const beforeRetry = await readFields(loser.tableId);
        expect(beforeRetry.find((field) => field.id === loser.other)?.type).toBe('singleLineText');
        expect(beforeRetry.filter((field) => field.type === 'link')).toHaveLength(1);
        const winnerLinks = (await readFields(winner.tableId)).filter((f) => f.type === 'link');
        expect(winnerLinks.map((field) => field.id)).toEqual([winner.other]);
        const [unchanged] = await listRecords(baseUrl, baseId, loser.tableId);
        expect(unchanged!.fields[loser.other]).toBe(winner.name.toLowerCase());
        const [partial] = await listRecords(baseUrl, baseId, observer.id);
        const original = observer.fields.find((field) => field.name === `${loser.name} value`)!;
        expect(partial!.fields[original.id]).toBe(winner.name.toLowerCase());
        expect(partial!.fields[note]).toBe('saved');
        const retry = await convert(baseUrl, loser, winner);
        expect(retry.status, await retry.text()).toBe(200);
        await drainOutbox(runtime);

        const meta = await createV2PostgresDb<V1TeableDatabase>({
          pg: { connectionString: runtime.connectionString },
        });
        try {
          const fields = await meta
            .selectFrom('field')
            .select(['id', 'type'])
            .where('table_id', '=', observer.id)
            .where('deleted_time', 'is', null)
            .execute();
          const [saved] = await listRecords(baseUrl, baseId, observer.id);
          expect(saved!.fields[note]).toBe('saved');
          for (const [source, target] of [
            [loser, winner],
            [winner, loser],
          ] as const) {
            const links = (await readFields(source.tableId)).filter(
              (field) => field.type === 'link'
            );
            expect(links).toHaveLength(2);
            const inverse = links.find((field) => field.id !== source.other)!;
            expect(inverse).toMatchObject({ options: { symmetricFieldId: target.other } });
            expect(links.find((field) => field.id === source.other)).toMatchObject({
              options: { relationship: 'manyOne', foreignTableId: target.tableId },
            });
            const lookup = observer.fields.find(
              (field) => field.name === `${source.name} value`
            )!.id;
            expect(fields).toContainEqual({ id: lookup, type: 'link' });
            const [row] = await listRecords(baseUrl, baseId, source.tableId);
            const value = { id: target.rowId, title: target.name.toLowerCase() };
            expect(row!.fields[source.other]).toEqual(value);
            expect(row!.fields[inverse.id]).toEqual([value]);
            expect(saved!.fields[lookup]).toEqual(value);
          }
        } finally {
          await meta.destroy();
        }
      });
    },
    120_000
  );

  it('T16431 returns 409 after single-database deadlock retries roll back reciprocal DDL', async () => {
    await withSingleDatabase(async (runtime, baseUrl) => {
      const baseId = runtime.baseId.toString();
      const create = tableCreator(baseUrl, baseId);
      const source = await create('Source', [{ type: 'singleLineText', name: 'Other' }]);
      const target = await create('Target', []);
      const other = source.fields.find((field) => field.name === 'Other')!.id;
      const primary = target.fields[0]!.id;
      const parent = await createRecord(baseUrl, target.id, { [primary]: 'Apple' });
      await createRecord(baseUrl, source.id, {
        [source.fields[0]!.id]: 'Source',
        [other]: 'Apple',
      });
      const change = () =>
        convert(baseUrl, { tableId: source.id, other }, { tableId: target.id, primary });
      const repository = runtime.container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
      const setState = repository.setProvisionState!.bind(repository);
      let attempts = 0;
      // The host enters pending after prepare has written the reciprocal column.
      const fault = vi.spyOn(repository, 'setProvisionState').mockImplementation((...args) => {
        const [, table, state] = args;
        if (table.id().toString() === source.id && state === 'pending') {
          attempts++;
          return Promise.resolve(
            err(
              domainError.infrastructure({
                message: 'Failed to set table provision state: error: deadlock detected',
              })
            )
          );
        }
        return setState(...args);
      });
      try {
        const rejected = await change();
        expect(rejected.status).toBe(409);
        expect(apiErrorResponseDtoSchema.parse(await rejected.json()).error.code).toBe(
          'schema_coordination.busy'
        );
        expect(attempts).toBeGreaterThan(1);
      } finally {
        fault.mockRestore();
      }
      const metadata = await fetch(`${baseUrl}/tables/get?baseId=${baseId}&tableId=${target.id}`);
      const fields = getTableByIdOkResponseSchema.parse(await metadata.json()).data.table.fields;
      expect(fields.map((field) => field.id)).toEqual([primary]);
      const [original] = await listRecords(baseUrl, baseId, source.id);
      expect(original!.fields[other]).toBe('Apple');
      const retry = await change();
      expect(retry.status, await retry.text()).toBe(200);
      const [updated] = await listRecords(baseUrl, baseId, source.id);
      expect(updated!.fields[other]).toEqual({ id: parent.id, title: 'Apple' });
    });
  }, 120_000);

  it('T8881 rolls back reciprocal DDL when a referencing table is busy on BYODB', async () => {
    await withSplitDatabases(async (runtime, baseUrl) => {
      const baseId = runtime.baseId.toString();
      const create = tableCreator(baseUrl, baseId);
      const target = await create('Target', []);
      const source = await create('Source', [{ type: 'singleLineText', name: 'To convert' }]);
      const fieldId = source.fields.find((field) => field.name === 'To convert')!.id;
      const linkFieldId = FieldId.mustGenerate().toString();
      const dependent = await create('Dependent', [
        {
          type: 'link',
          id: linkFieldId,
          name: 'Source',
          options: {
            relationship: 'manyOne',
            isOneWay: true,
            foreignTableId: source.id,
            lookupFieldId: source.fields[0]!.id,
          },
        },
        {
          type: 'lookup',
          name: 'Value',
          legacyMultiplicityDerivation: true,
          options: { foreignTableId: source.id, lookupFieldId: fieldId, linkFieldId },
        },
      ]);
      const lookupId = dependent.fields.find((field) => field.name === 'Value')!.id;
      const parent = await createRecord(baseUrl, target.id, { [target.fields[0]!.id]: 'Apple' });
      const original = await createRecord(baseUrl, source.id, {
        [source.fields[0]!.id]: 'Source row',
        [fieldId]: 'Apple',
      });
      const child = await createRecord(baseUrl, dependent.id, {
        [linkFieldId]: { id: original.id },
      });
      await drainOutbox(runtime);
      const readFields = async (id: string) => {
        const response = await fetch(`${baseUrl}/tables/get?baseId=${baseId}&tableId=${id}`);
        return getTableByIdOkResponseSchema.parse(await response.json()).data.table.fields;
      };
      const readRow = async (tableId: string, id: string) => {
        const rows = await listRecords(baseUrl, baseId, tableId);
        return rows.find((row) => row.id === id)!.fields;
      };
      const convert = () =>
        fetch(`${baseUrl}/tables/updateField`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tableId: source.id,
            fieldId,
            field: {
              type: 'link',
              options: {
                relationship: 'manyOne',
                foreignTableId: target.id,
                lookupFieldId: target.fields[0]!.id,
                isOneWay: false,
              },
            },
          }),
          signal: AbortSignal.timeout(10_000),
        });
      const physical = await runtime.metaDb
        .selectFrom('table_meta')
        .select(['id', 'db_table_name'])
        .where('id', 'in', [target.id, dependent.id])
        .execute();
      const targetName = physical.find((row) => row.id === target.id)!.db_table_name;
      const dependentName = physical.find((row) => row.id === dependent.id)!.db_table_name;
      const columns = async () =>
        (
          await sql<{ name: string }>`
        SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema || '.' || table_name = ${targetName} ORDER BY ordinal_position
      `.execute(runtime.dataDb)
        ).rows;
      const before = await columns();
      expect(before.length).toBeGreaterThan(0);
      const assertBusy = async () => {
        const result = await convert();
        const body = await result.json();
        expect(result.status, JSON.stringify(body)).toBe(409);
        expect(apiErrorResponseDtoSchema.parse(body).error.code).toBe('schema_coordination.busy');
      };
      const assertOriginal = async () => {
        expect(await columns()).toEqual(before);
        expect((await readFields(target.id)).map((field) => field.id)).toEqual([
          target.fields[0]!.id,
        ]);
        expect((await readFields(source.id)).find((field) => field.id === fieldId)?.type).toBe(
          'singleLineText'
        );
        expect((await readRow(source.id, original.id))[fieldId]).toBe('Apple');
        expect((await readRow(dependent.id, child.id))[lookupId]).toBe('Apple');
      };
      await assertOriginal();
      // Another conversion can target our source as its reciprocal table. Either
      // end of the link must conflict before DDL, even with disjoint source leases.
      for (const id of [source.id, target.id, dependent.id]) {
        await runtime.metaDb.transaction().execute(async (tx) => {
          await sql`SELECT id FROM table_meta WHERE id = ${id} FOR UPDATE`.execute(tx);
          await assertBusy();
        });
        await assertOriginal();
      }
      await runtime.dataDb.transaction().execute(async (tx) => {
        await sql`LOCK TABLE ${sql.table(dependentName)} IN ROW EXCLUSIVE MODE`.execute(tx);
        await assertBusy();
      });
      await assertOriginal();
      const retried = await convert();
      const result = await retried.json();
      expect(retried.status, JSON.stringify(result)).toBe(200);
      updateFieldOkResponseSchema.parse(result);
      expect(await columns()).toHaveLength(before.length + 1);
      const link = (await readFields(source.id)).find((field) => field.id === fieldId);
      const inverse = (await readFields(target.id)).find((field) => field.type === 'link');
      expect(inverse).toMatchObject({ options: { symmetricFieldId: fieldId } });
      expect(link).toMatchObject({ type: 'link', options: { symmetricFieldId: inverse!.id } });
      const expected = { id: parent.id, title: 'Apple' };
      expect((await readRow(source.id, original.id))[fieldId]).toEqual(expected);
      expect((await readRow(target.id, parent.id))[inverse!.id]).toEqual([
        { id: original.id, title: 'Source row' },
      ]);
      expect((await readRow(dependent.id, child.id))[lookupId]).toEqual(expected);
    });
  }, 120_000);
});
