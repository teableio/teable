/* eslint-disable require-yield */
import { setImmediate } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PGlite } from '@electric-sql/pglite';
import {
  PostgresUnitOfWork,
  PostgresUnitOfWorkTransaction,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  ActorId,
  AndSpec,
  BaseId,
  DbFieldName,
  FieldId,
  FieldName,
  LinkFieldConfig,
  RecordByIdsSpec,
  RecordId,
  Table,
  TableId,
  TableName,
  ViewName,
  buildRecordConditionSpec,
  ok,
  startOperationAttribution,
} from '@teable/v2-core';
import type {
  IHasher,
  ILogger,
  IRecordOrderCalculator,
  ISpecification,
  ITableRecordConditionSpecVisitor,
  TableRecord,
  UpdateManyStreamProgress,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Dialect, QueryResult } from 'kysely';
import {
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { installUndoCaptureGlobals } from '../../schema/visitors/__tests__/helpers/installUndoCaptureGlobals';
import type {
  ComputedFieldUpdater,
  ComputedUpdatePlanner,
  IComputedUpdateOutbox,
  IUpdateStrategy,
} from '../computed';
import type { DynamicDB } from '../query-builder';
import { createNoopEventBus } from './__tests__/helpers/createNoopEventBus';
import { UNBOUNDED_STREAM_BEFORE_IMAGE_LIMIT } from './BeforeImageBuffer';
import { PostgresRecordMutationSnapshotCaptureService } from './PostgresRecordMutationSnapshotCaptureService';
import { PostgresTableRecordRepository } from './PostgresTableRecordRepository';

class PGliteDriver {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  async acquireConnection() {
    return new PGliteConnection(this.#client);
  }

  async beginTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('BEGIN'));
  }

  async commitTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('COMMIT'));
  }

  async rollbackTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('ROLLBACK'));
  }

  async destroy() {
    await this.#client.close();
  }

  async init() {}

  async releaseConnection() {}
}

class PGliteConnection {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const result = await this.#client.query<R>(compiledQuery.sql, [...compiledQuery.parameters]);
    return {
      rows: result.rows,
      numAffectedRows: result.affectedRows ? BigInt(result.affectedRows) : undefined,
    };
  }

  async *streamQuery(): AsyncGenerator<never> {
    throw new Error('PGlite does not support streaming.');
  }
}

class KyselyPGliteDialect implements Dialect {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  createAdapter() {
    return new PostgresAdapter();
  }

  createDriver() {
    return new PGliteDriver(this.#client);
  }

  createIntrospector(db: Kysely<unknown>) {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler() {
    return new PostgresQueryCompiler();
  }
}

const sanitizeIdSeed = (seed: string): string => seed.replace(/[^0-9a-z]/gi, '0');
const createId = (prefix: string, seed: string): string =>
  `${prefix}${sanitizeIdSeed(seed).padEnd(16, '0').slice(0, 16)}`;

const createLogger = (): ILogger => {
  const logger: ILogger = {
    child: () => logger,
    scope: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger;
};

const createNoopComputedPlanner = (table: Table): ComputedUpdatePlanner => {
  const plan = {
    baseId: table.baseId(),
    seedTableId: table.id(),
    seedRecordIds: [],
    extraSeedRecords: [],
    steps: [],
    edges: [],
    estimatedComplexity: 0,
    changeType: 'update' as const,
  };
  return {
    plan: async () => ok(plan),
    planStage: async () => ok(plan),
    resolveBeforeImageRequirements: async () =>
      ok({
        needsBeforeImage: false,
        requiredFieldIds: [],
      }),
    hasWritableComputedWork: () => true,
  } as unknown as ComputedUpdatePlanner;
};

const createNoopStrategy = (): IUpdateStrategy => {
  return {
    mode: 'sync',
    name: 'noop',
    execute: async () => ok(undefined),
    scheduleDispatch: () => undefined,
  };
};

const createNoopOutbox = (): IComputedUpdateOutbox => {
  return {
    enqueueOrMerge: async () => ok({ taskId: 'test', merged: false }),
    enqueueSeedTask: async () => ok({ taskId: 'test', merged: false }),
    enqueueFieldBackfill: async () => ok({ taskId: 'test', merged: false }),
    claimBatch: async () => ok([]),
    claimById: async () => ok(null),
    renewLease: async () => ok([]),
    markDone: async () => ok(true),
    markFailed: async () => ok(true),
  };
};

const createNoopHasher = (): IHasher => {
  return {
    sha256: () => 'test-hash',
  };
};

const createNoopRecordOrderCalculator = (): IRecordOrderCalculator => {
  return {
    calculateOrders: async () => ok([]),
  };
};

const createRepository = (
  db: Kysely<DynamicDB>,
  table: Table,
  computed: {
    planner?: Partial<ComputedUpdatePlanner>;
    strategy?: Partial<IUpdateStrategy>;
    outbox?: Partial<IComputedUpdateOutbox>;
  } = {}
) => {
  const logger = createLogger();
  const computedUpdatePlanner = Object.assign(createNoopComputedPlanner(table), computed.planner);
  const computedFieldUpdater = {} as ComputedFieldUpdater;
  const computedUpdateStrategy = { ...createNoopStrategy(), ...computed.strategy };
  const computedUpdateOutbox = { ...createNoopOutbox(), ...computed.outbox };
  const hasher = createNoopHasher();

  return new PostgresTableRecordRepository(
    db as unknown as Kysely<V1TeableDatabase>,
    logger,
    createNoopRecordOrderCalculator(),
    computedUpdatePlanner,
    computedFieldUpdater,
    computedUpdateStrategy,
    computedUpdateOutbox,
    new PostgresRecordMutationSnapshotCaptureService(
      db as unknown as Kysely<V1TeableDatabase>,
      logger
    ),
    createNoopEventBus(),
    hasher
  );
};

// Meta and data share the one PGlite database.
const createUnitOfWork = (db: Kysely<DynamicDB>) => {
  const config = { pg: { connectionString: 'postgresql://local/teable' } };
  return new PostgresUnitOfWork(db, db, config, config);
};

const createTableWithStorage = async (
  db: Kysely<V1TeableDatabase>,
  seed: string
): Promise<{
  table: Table;
  schemaName: string;
  tableName: string;
  titleFieldId: string;
  amountFieldId: string;
  statusFieldId: string;
}> => {
  const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
  const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();

  const builder = Table.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create(`UpdateMany-${seed}`)._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder.field().number().withName(FieldName.create('Amount')._unsafeUnwrap()).done();
  builder.field().singleLineText().withName(FieldName.create('Status')._unsafeUnwrap()).done();
  builder.view().grid().withName(ViewName.create('Grid')._unsafeUnwrap()).done();
  const table = builder.build()._unsafeUnwrap();

  const [titleField, amountField, statusField] = table.getFields();
  titleField!.setDbFieldName(DbFieldName.rehydrate('col_title')._unsafeUnwrap())._unsafeUnwrap();
  amountField!.setDbFieldName(DbFieldName.rehydrate('col_amount')._unsafeUnwrap())._unsafeUnwrap();
  statusField!.setDbFieldName(DbFieldName.rehydrate('col_status')._unsafeUnwrap())._unsafeUnwrap();

  const schemaName = baseId.toString();
  const tableName = tableId.toString();
  const fullTableName = `${schemaName}.${tableName}`;

  await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
  await sql`
    CREATE TABLE ${sql.table(fullTableName)} (
      __id text PRIMARY KEY,
      __created_time timestamptz NOT NULL,
      __created_by text NOT NULL,
      __last_modified_time timestamptz NOT NULL,
      __last_modified_by text NOT NULL,
      __version integer NOT NULL,
      __auto_number serial NOT NULL,
      col_title text,
      col_amount double precision,
      col_status text
    )
  `.execute(db);

  await sql`
    INSERT INTO table_meta (id, last_modified_time, last_modified_by)
    VALUES (${table.id().toString()}, NOW(), 'seed')
    ON CONFLICT (id) DO NOTHING
  `.execute(db);

  return {
    table,
    schemaName,
    tableName,
    titleFieldId: titleField!.id().toString(),
    amountFieldId: amountField!.id().toString(),
    statusFieldId: statusField!.id().toString(),
  };
};

describe('PostgresTableRecordRepository.updateMany (pglite)', () => {
  let pglite: PGlite;
  let db: Kysely<V1TeableDatabase>;
  const createdSchemas: string[] = [];
  const queries: string[] = [];

  beforeAll(async () => {
    pglite = await PGlite.create();
    db = new Kysely<V1TeableDatabase>({
      dialect: new KyselyPGliteDialect(pglite),
      log: (event) => {
        if (event.level === 'query') queries.push(event.query.sql);
      },
    });

    await sql`
      CREATE TABLE IF NOT EXISTS table_meta (
        id text PRIMARY KEY,
        last_modified_time timestamptz,
        last_modified_by text
      )
    `.execute(db);

    await installUndoCaptureGlobals(db);
  });

  afterEach(async () => {
    for (const schemaName of createdSchemas) {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schemaName)} CASCADE`.execute(db);
    }
    createdSchemas.length = 0;
    queries.length = 0;
  });

  afterAll(async () => {
    await db.destroy();
  });

  it('updates matching rows with a single update-set-where statement', async () => {
    const { table, schemaName, tableName, amountFieldId, statusFieldId } =
      await createTableWithStorage(db, 'update-many');
    createdSchemas.push(schemaName);

    const fullTableName = `${schemaName}.${tableName}`;
    const recordA = createId('rec', 'update-many-a');
    const recordB = createId('rec', 'update-many-b');
    const actorId = ActorId.create('tester')._unsafeUnwrap();

    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        __version,
        col_title,
        col_amount,
        col_status
      )
      VALUES
        (
          ${recordA},
          NOW(),
          'seed',
          NOW(),
          'seed',
          1,
          'Low',
          2,
          'Open'
        ),
        (
          ${recordB},
          NOW(),
          'seed',
          NOW(),
          'seed',
          3,
          'High',
          10,
          'Open'
        )
    `.execute(db);

    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'isGreater',
      value: 5,
    })._unsafeUnwrap();

    const mutateSpec = table
      .updateRecord(RecordId.create(recordA)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
      ._unsafeUnwrap().mutateSpec;

    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const result = await repository.updateMany(
      { operationAttribution: startOperationAttribution(), actorId },
      table,
      filterSpec,
      mutateSpec
    );

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().totalUpdated).toBe(1);
    expect(result._unsafeUnwrap().updatedRecordIds.map((recordId) => recordId.toString())).toEqual([
      recordB,
    ]);
    expect(
      result._unsafeUnwrap().updatedRecords.map((record) => ({
        recordId: record.recordId.toString(),
        oldVersion: record.oldVersion,
        newVersion: record.newVersion,
        oldFieldValues: record.oldFieldValues,
      }))
    ).toEqual([
      {
        recordId: recordB,
        oldVersion: 3,
        newVersion: 4,
        oldFieldValues: {
          [statusFieldId]: 'Open',
        },
      },
    ]);

    const rows = await sql<{
      __id: string;
      col_status: string | null;
      __version: number;
      __last_modified_by: string;
    }>`
      SELECT __id, col_status, __version, __last_modified_by
      FROM ${sql.table(fullTableName)}
      ORDER BY __id
    `.execute(db);

    expect(rows.rows).toEqual([
      {
        __id: recordA,
        col_status: 'Open',
        __version: 1,
        __last_modified_by: 'seed',
      },
      {
        __id: recordB,
        col_status: 'Done',
        __version: 4,
        __last_modified_by: 'tester',
      },
    ]);
  });

  it('updates selector-matched rows through a schema-scoped handle', async () => {
    // BYODB data databases hand the repository `db.withSchema(internalSchema)`.
    const internalSchema = 'teable_internal_scope';
    const { table, schemaName, tableName, amountFieldId, statusFieldId } =
      await createTableWithStorage(db, 'update-many-scoped');
    createdSchemas.push(schemaName, internalSchema);
    await sql`CREATE SCHEMA ${sql.id(internalSchema)}`.execute(db);

    const fullTableName = `${schemaName}.${tableName}`;
    const recordA = createId('rec', 'scoped-a');
    const recordB = createId('rec', 'scoped-b');
    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
        __version, col_title, col_amount, col_status
      )
      VALUES
        (${recordA}, NOW(), 'seed', NOW(), 'seed', 1, 'Low', 2, 'Open'),
        (${recordB}, NOW(), 'seed', NOW(), 'seed', 1, 'High', 10, 'Open')
    `.execute(db);

    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'isGreater',
      value: 5,
    })._unsafeUnwrap();
    const mutateSpec = table
      .updateRecord(RecordId.create(recordA)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
      ._unsafeUnwrap().mutateSpec;

    const scopedDb = db.withSchema(internalSchema) as unknown as Kysely<DynamicDB>;
    const repository = createRepository(scopedDb, table);
    const result = await repository.updateMany(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('tester')._unsafeUnwrap(),
      },
      table,
      filterSpec,
      mutateSpec
    );

    expect(result.isErr() ? result.error.message : undefined).toBeUndefined();
    expect(result._unsafeUnwrap().updatedRecordIds.map((id) => id.toString())).toEqual([recordB]);
    const rows = await sql<{ __id: string; col_status: string | null }>`
      SELECT __id, col_status FROM ${sql.table(fullTableName)} ORDER BY __id
    `.execute(db);
    expect(rows.rows).toEqual([
      { __id: recordA, col_status: 'Open' },
      { __id: recordB, col_status: 'Done' },
    ]);
  });

  it('reads matching record ids a window at a time in record id order', async () => {
    // BYODB data databases hand the repository `db.withSchema(internalSchema)`.
    const internalSchema = 'teable_internal_windows';
    const { table, schemaName, tableName, amountFieldId } = await createTableWithStorage(
      db,
      'update-many-windows'
    );
    createdSchemas.push(schemaName, internalSchema);
    await sql`CREATE SCHEMA ${sql.id(internalSchema)}`.execute(db);
    const fullTableName = `${schemaName}.${tableName}`;
    const ids = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((seed) => createId('rec', seed));
    // w3 does not match.
    for (const [index, id] of ids.entries()) {
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
          __version, col_title, col_amount, col_status
        )
        VALUES (${id}, NOW(), 'seed', NOW(), 'seed', 1, 'Row', ${index === 2 ? 2 : 1}, 'Open')
      `.execute(db);
    }
    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'is',
      value: 1,
    })._unsafeUnwrap();
    const dataDb = db.withSchema(internalSchema) as unknown as Kysely<DynamicDB>;
    const repository = createRepository(dataDb, table);
    const unitOfWork = createUnitOfWork(dataDb);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    // As a filter update reads it: each window in a data transaction of its own.
    const readWindow = async (afterRecordId?: string) =>
      (
        await unitOfWork.withTransaction(
          context,
          (transactionContext) =>
            repository.findMatchingRecordIds(transactionContext, table, filterSpec, {
              afterRecordId,
              limit: 2,
            }),
          { scope: 'data' }
        )
      )._unsafeUnwrap();

    expect(await readWindow()).toEqual({ recordIds: [ids[0], ids[1]], hasMore: true });
    expect(await readWindow(ids[1])).toEqual({ recordIds: [ids[3], ids[4]], hasMore: true });
    expect(await readWindow(ids[4])).toEqual({ recordIds: [ids[5]], hasMore: false });
    // A full window with nothing after it is the last window too.
    expect(await readWindow(ids[3])).toEqual({ recordIds: [ids[4], ids[5]], hasMore: false });
    expect(await readWindow(ids[5])).toEqual({ recordIds: [], hasMore: false });
    // The read takes no row lock.
    expect(queries.filter((query) => query.includes('for no key update'))).toEqual([]);
  });

  it('reads a window under the bounded write limits, in the caller data transaction', async () => {
    const { table, schemaName, tableName, amountFieldId } = await createTableWithStorage(
      db,
      'update-many-window-budget'
    );
    createdSchemas.push(schemaName);
    const fullTableName = `${schemaName}.${tableName}`;
    const insertRow = (executor: Kysely<V1TeableDatabase>, id: string) =>
      sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
          __version, col_title, col_amount, col_status
        )
        VALUES (${id}, NOW(), 'seed', NOW(), 'seed', 1, 'Row', 1, 'Open')
      `.execute(executor);
    const committedId = createId('rec', 'wb1');
    const uncommittedId = createId('rec', 'wb2');
    await insertRow(db, committedId);
    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'is',
      value: 1,
    })._unsafeUnwrap();
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const readSettings = async (executor: Kysely<V1TeableDatabase>) =>
      (
        await sql<{ lock_timeout: string; statement_timeout: string }>`
          SELECT current_setting('lock_timeout') AS lock_timeout,
                 current_setting('statement_timeout') AS statement_timeout
        `.execute(executor)
      ).rows[0];

    // In a short data transaction of its own, as a filter update reads it, the
    // limits end with that transaction.
    const ownQueryStart = queries.length;
    const own = await createUnitOfWork(db as unknown as Kysely<DynamicDB>).withTransaction(
      context,
      (transactionContext) =>
        repository.findMatchingRecordIds(transactionContext, table, filterSpec, { limit: 10 }),
      { scope: 'data' }
    );
    expect(own._unsafeUnwrap()).toEqual({ recordIds: [committedId], hasMore: false });
    expect(queries.slice(ownQueryStart).some((query) => query.includes('set_config'))).toBe(true);
    expect(await readSettings(db)).toEqual({ lock_timeout: '0', statement_timeout: '0' });

    // Inside the caller's transaction it sees that transaction's own rows and
    // leaves its settings as they were.
    const outcome = await db.transaction().execute(async (trx) => {
      await insertRow(trx, uncommittedId);
      await sql`SELECT set_config('statement_timeout', '2s', true)`.execute(trx);
      const before = await readSettings(trx);
      const result = await repository.findMatchingRecordIds(
        { ...context, transaction: new PostgresUnitOfWorkTransaction(trx, 'data') },
        table,
        filterSpec,
        { limit: 10 }
      );
      return { result, before, after: await readSettings(trx) };
    });
    expect([...outcome.result._unsafeUnwrap().recordIds].sort()).toEqual(
      [committedId, uncommittedId].sort()
    );
    expect(outcome.after).toEqual(outcome.before);
  });

  it('refuses to read a window outside a data transaction', async () => {
    const { table, schemaName, amountFieldId } = await createTableWithStorage(
      db,
      'update-many-window-no-tx'
    );
    createdSchemas.push(schemaName);
    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'is',
      value: 1,
    })._unsafeUnwrap();
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const queryStart = queries.length;

    const result = await repository.findMatchingRecordIds(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('tester')._unsafeUnwrap(),
      },
      table,
      filterSpec,
      { limit: 10 }
    );

    // Its limits are transaction-local, so without a transaction it would read unbounded.
    expect(result._unsafeUnwrapErr().code).toBe('unit_of_work.transaction_required');
    expect(queries.slice(queryStart)).toEqual([]);
  });

  it('rejects a window read whose filter builds no condition', async () => {
    const { table, schemaName } = await createTableWithStorage(db, 'update-many-window-empty');
    createdSchemas.push(schemaName);
    const emptySpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> = {
      isSatisfiedBy: () => true,
      mutate: (record) => ok(record),
      accept: () => ok(undefined),
    };
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const queryStart = queries.length;

    const result = await repository.findMatchingRecordIds(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('tester')._unsafeUnwrap(),
      },
      table,
      emptySpec,
      { limit: 10 }
    );

    // Its pages would then be bounded by their ids alone and write every row.
    expect(result._unsafeUnwrapErr().code).toBe('record.bulk_update.empty_filter');
    expect(queries.slice(queryStart)).toEqual([]);
  });

  it('writes a page of ids that still match the filter and counts unchanged matches', async () => {
    const { table, schemaName, tableName, amountFieldId, statusFieldId } =
      await createTableWithStorage(db, 'update-many-id-page');
    createdSchemas.push(schemaName);
    const fullTableName = `${schemaName}.${tableName}`;
    const ids = ['p1', 'p2', 'p3', 'p4'].map((seed) => createId('rec', seed));
    // p2 already holds the target value: matched, but not updated. p3 no longer
    // matches since its window was read. p4 is not on the page.
    for (const [index, id] of ids.entries()) {
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
          __version, col_title, col_amount, col_status
        )
        VALUES (
          ${id}, NOW(), 'seed', NOW(), 'seed', 1, 'Row',
          ${index === 2 ? 2 : 1}, ${index === 1 ? 'Done' : 'Open'}
        )
      `.execute(db);
    }
    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'is',
      value: 1,
    })._unsafeUnwrap();
    const pageSpec = new AndSpec(
      RecordByIdsSpec.create(ids.slice(0, 3).map((id) => RecordId.create(id)._unsafeUnwrap())),
      filterSpec
    );
    const mutateSpec = table
      .updateRecord(RecordId.create(ids[0]!)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
      ._unsafeUnwrap().mutateSpec;
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);

    const result = (
      await repository.updateMany(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('tester')._unsafeUnwrap(),
        },
        table,
        pageSpec,
        mutateSpec,
        { skipComputedUpdates: true }
      )
    )._unsafeUnwrap();

    expect(result.matchedCount).toBe(2);
    expect(result.updatedRecordIds.map((id) => id.toString())).toEqual([ids[0]]);
    const rows = await sql<{ col_status: string }>`
      SELECT col_status FROM ${sql.table(fullTableName)} ORDER BY __id
    `.execute(db);
    expect(rows.rows.map((row) => row.col_status)).toEqual(['Done', 'Done', 'Open', 'Open']);
  });

  it('restores the transaction lock and statement settings after a bounded update', async () => {
    const { table, schemaName, tableName, amountFieldId, statusFieldId } =
      await createTableWithStorage(db, 'update-many-budget');
    createdSchemas.push(schemaName);
    const recordId = createId('rec', 'budget-a');
    await sql`
      INSERT INTO ${sql.table(`${schemaName}.${tableName}`)} (
        __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
        __version, col_title, col_amount, col_status
      )
      VALUES (${recordId}, NOW(), 'seed', NOW(), 'seed', 1, 'Row', 10, 'Open')
    `.execute(db);
    const filterSpec = buildRecordConditionSpec(table, {
      fieldId: amountFieldId,
      operator: 'isGreater',
      value: 5,
    })._unsafeUnwrap();
    const mutateSpec = table
      .updateRecord(RecordId.create(recordId)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
      ._unsafeUnwrap().mutateSpec;
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const readSettings = async (executor: Kysely<V1TeableDatabase>) =>
      (
        await sql<{ lock_timeout: string; statement_timeout: string }>`
          SELECT current_setting('lock_timeout') AS lock_timeout,
                 current_setting('statement_timeout') AS statement_timeout
        `.execute(executor)
      ).rows[0];

    const outcome = await db.transaction().execute(async (trx) => {
      // A stricter statement bound already in effect must survive the budget.
      await sql`SELECT set_config('statement_timeout', '2s', true)`.execute(trx);
      const before = await readSettings(trx);
      const budgetQueryStart = queries.length;
      const result = await repository.updateMany(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('tester')._unsafeUnwrap(),
          transaction: new PostgresUnitOfWorkTransaction(trx, 'data'),
        },
        table,
        filterSpec,
        mutateSpec,
        {
          boundedWrite: true,
          skipComputedUpdates: true,
        }
      );
      return {
        result,
        before,
        after: await readSettings(trx),
        budgetQueries: queries.slice(budgetQueryStart),
      };
    });

    expect(outcome.result._unsafeUnwrap().totalUpdated).toBe(1);
    expect(outcome.after).toEqual(outcome.before);
    expect(outcome.before).toEqual({ lock_timeout: '0', statement_timeout: '2s' });
    expect(outcome.budgetQueries.some((query) => query.includes('set_config'))).toBe(true);
  });

  it('updates explicit recordIds without touching other rows', async () => {
    const { table, schemaName, tableName, statusFieldId } = await createTableWithStorage(
      db,
      'update-many-ids'
    );
    createdSchemas.push(schemaName);

    const fullTableName = `${schemaName}.${tableName}`;
    const recordA = createId('rec', 'ids-a');
    const recordB = createId('rec', 'ids-b');
    const recordC = createId('rec', 'ids-c');
    const actorId = ActorId.create('tester')._unsafeUnwrap();

    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        __version,
        col_title,
        col_amount,
        col_status
      )
      VALUES
        (${recordA}, NOW(), 'seed', NOW(), 'seed', 1, 'Alpha', 1, 'Open'),
        (${recordB}, NOW(), 'seed', NOW(), 'seed', 2, 'Beta', 2, 'Open'),
        (${recordC}, NOW(), 'seed', NOW(), 'seed', 3, 'Gamma', 3, 'Open')
    `.execute(db);

    const targetSpec = RecordByIdsSpec.create([
      RecordId.create(recordA)._unsafeUnwrap(),
      RecordId.create(recordC)._unsafeUnwrap(),
    ]);
    const mutateSpec = table
      .updateRecord(RecordId.create(recordA)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
      ._unsafeUnwrap().mutateSpec;

    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const result = await repository.updateMany(
      { operationAttribution: startOperationAttribution(), actorId },
      table,
      targetSpec,
      mutateSpec
    );

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().totalUpdated).toBe(2);
    expect(result._unsafeUnwrap().updatedRecordIds.map((recordId) => recordId.toString())).toEqual([
      recordA,
      recordC,
    ]);

    const rows = await sql<{
      __id: string;
      col_status: string | null;
      __version: number;
    }>`
      SELECT __id, col_status, __version
      FROM ${sql.table(fullTableName)}
      ORDER BY __id
    `.execute(db);

    expect(rows.rows).toEqual([
      {
        __id: recordA,
        col_status: 'Done',
        __version: 2,
      },
      {
        __id: recordB,
        col_status: 'Open',
        __version: 2,
      },
      {
        __id: recordC,
        col_status: 'Done',
        __version: 4,
      },
    ]);
  });

  it('does not update selector-matched rows when requested values are unchanged', async () => {
    const { table, schemaName, tableName, statusFieldId } = await createTableWithStorage(
      db,
      'update-many-noop'
    );
    createdSchemas.push(schemaName);

    const fullTableName = `${schemaName}.${tableName}`;
    const recordId = createId('rec', 'noop-selector');
    const actorId = ActorId.create('tester')._unsafeUnwrap();

    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        __version,
        col_title,
        col_amount,
        col_status
      )
      VALUES (${recordId}, NOW(), 'seed', NOW(), 'seed', 1, 'Alpha', 1, 'Open')
    `.execute(db);

    const targetSpec = RecordByIdsSpec.create([RecordId.create(recordId)._unsafeUnwrap()]);
    const mutateSpec = table
      .updateRecord(RecordId.create(recordId)._unsafeUnwrap(), new Map([[statusFieldId, 'Open']]))
      ._unsafeUnwrap().mutateSpec;

    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const result = await repository.updateMany(
      { operationAttribution: startOperationAttribution(), actorId },
      table,
      targetSpec,
      mutateSpec
    );

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toMatchObject({
      totalUpdated: 0,
      updatedRecordIds: [],
      updatedRecords: [],
    });

    const rows = await sql<{
      __id: string;
      col_status: string | null;
      __version: number;
      __last_modified_by: string;
    }>`
      SELECT __id, col_status, __version, __last_modified_by
      FROM ${sql.table(fullTableName)}
      ORDER BY __id
    `.execute(db);

    expect(rows.rows).toEqual([
      {
        __id: recordId,
        col_status: 'Open',
        __version: 1,
        __last_modified_by: 'seed',
      },
    ]);
  });

  it('returns stream snapshots for changed v1 ids and excludes unchanged rows', async () => {
    const { table, schemaName, tableName, statusFieldId } = await createTableWithStorage(
      db,
      'update-stream-restored'
    );
    createdSchemas.push(schemaName);
    const changed = [
      "rec-imported_o'brien",
      'legacy.imported-2',
      'rec-imported-3',
      createId('rec', 'regular'),
    ];
    const unchanged = 'legacy.imported-unchanged';
    const ids = [...changed, unchanged];
    await sql`
      INSERT INTO ${sql.table(`${schemaName}.${tableName}`)} (
        __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
        __version, col_status
      ) VALUES ${sql.join(
        ids.map(
          (id) =>
            sql`(${id}, NOW(), 'seed', NOW(), 'seed', 1, ${id === unchanged ? 'Done' : 'Open'})`
        )
      )}
    `.execute(db);

    const updates = ids.map((id) =>
      table
        .updateRecord(RecordId.forLookup(id)._unsafeUnwrap(), new Map([[statusFieldId, 'Done']]))
        ._unsafeUnwrap()
    );
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const result = await repository.updateManyStream(
      {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('tester')._unsafeUnwrap(),
      },
      table,
      (function* () {
        yield ok(updates);
      })()
    );

    const { totalUpdated, updatedRecords, recordActorsByRecord } = result._unsafeUnwrap();
    expect(totalUpdated).toBe(changed.length);
    expect(updatedRecords.map((row) => row.recordId.toString()).sort()).toEqual(
      [...changed].sort()
    );
    expect(recordActorsByRecord?.has(unchanged)).toBe(true);
    for (const snapshot of updatedRecords) {
      expect(snapshot).toMatchObject({
        oldVersion: 1,
        newVersion: 2,
        oldFieldValues: { [statusFieldId.toString()]: 'Open' },
      });
    }
  });

  describe('with a stream that may not fit in memory', () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;

    /** Each batch gives one record an amount, and a condition reads its status too. */
    const giveAmounts = async (seed: string, count: number, statusLength: number) => {
      const storage = await createTableWithStorage(db, seed);
      const { table, schemaName, tableName, amountFieldId, statusFieldId } = storage;
      createdSchemas.push(schemaName);
      const ids = Array.from({ length: count }, (_, index) => createId('rec', String(index)));
      await sql`
        INSERT INTO ${sql.table(`${schemaName}.${tableName}`)} (
          __id, __created_time, __created_by, __last_modified_time, __last_modified_by,
          __version, col_status
        )
        SELECT id, NOW(), 'seed', NOW(), 'seed', 1, repeat('x', ${statusLength}::int)
        FROM unnest(${ids}::text[]) id
      `.execute(db);

      let asked = 0;
      const tasks: Array<Parameters<IComputedUpdateOutbox['enqueueSeedTask']>[0]> = [];
      const repository = createRepository(db as unknown as Kysely<DynamicDB>, table, {
        planner: {
          resolveBeforeImageRequirements: async () => {
            asked++;
            return ok({
              needsBeforeImage: true,
              requiredFieldIds: [amountFieldId, statusFieldId].map((id) =>
                FieldId.create(id)._unsafeUnwrap()
              ),
            });
          },
        },
        strategy: { mode: 'async' },
        outbox: {
          enqueueSeedTask: async (task) => {
            tasks.push(task);
            return ok({ taskId: 'test', merged: false });
          },
        },
      });
      const told: Array<{ recordId: string; oldFields: string[] }> = [];
      let first: WeakRef<object> | undefined;
      const result = await repository.updateManyStream(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('tester')._unsafeUnwrap(),
        },
        table,
        (async function* () {
          for (const [index, id] of ids.entries()) {
            yield ok([
              table
                .updateRecord(
                  RecordId.create(id)._unsafeUnwrap(),
                  new Map([[amountFieldId, index]])
                )
                ._unsafeUnwrap(),
            ]);
          }
          await setImmediate();
          collectGarbage();
        })(),
        {
          unbounded: true,
          onBatchUpdated: ({ updatedRecords: [record] }: UpdateManyStreamProgress) => {
            first ??= new WeakRef(record!.oldFieldValues);
            told.push({
              recordId: record!.recordId.toString(),
              oldFields: Object.keys(record!.oldFieldValues),
            });
          },
        }
      );
      expect(told.map(({ recordId }) => recordId)).toEqual(ids);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.seedRecordIds).toEqual(ids);
      return {
        ...storage,
        ids,
        asked,
        told,
        first,
        task: tasks[0]!,
        result: result._unsafeUnwrap(),
      };
    };

    it('leaves what it wrote to who hears of the batches', async () => {
      const { ids, result, first, task } = await giveAmounts('unbounded-small', 3, 4);

      expect(result).toEqual({ totalUpdated: 3, updatedRecords: [] });
      expect(first?.deref(), 'the old values of a batch must be collectible').toBeUndefined();
      expect(task.beforeImageRecords).toEqual(
        ids.map((recordId) => ({
          recordId,
          fieldValuesByDbName: { col_amount: null, col_status: 'xxxx' },
        }))
      );
    });

    it('lets go of all old values for conditions once they are too much', async () => {
      const length = Math.ceil(UNBOUNDED_STREAM_BEFORE_IMAGE_LIMIT / 3);
      const { amountFieldId, statusFieldId, asked, told, task } = await giveAmounts(
        'unbounded-large',
        5,
        length
      );

      // Those of the third record are over the limit, so nobody reads them of the last two.
      expect(asked).toBe(3);
      expect(told.map(({ oldFields }) => oldFields.sort())).toEqual([
        ...Array(3).fill([amountFieldId, statusFieldId].sort()),
        ...Array(2).fill([amountFieldId]),
      ]);
      expect(task.beforeImageRecords).toEqual([]);
    });
  });

  it('does not update explicit stream rows when requested values are unchanged', async () => {
    const { table, schemaName, tableName, statusFieldId } = await createTableWithStorage(
      db,
      'update-stream-noop'
    );
    createdSchemas.push(schemaName);

    const fullTableName = `${schemaName}.${tableName}`;
    const recordId = createId('rec', 'noop-stream');
    const actorId = ActorId.create('tester')._unsafeUnwrap();
    const typedRecordId = RecordId.create(recordId)._unsafeUnwrap();

    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        __version,
        col_title,
        col_amount,
        col_status
      )
      VALUES (${recordId}, NOW(), 'seed', NOW(), 'seed', 1, 'Alpha', 1, 'Open')
    `.execute(db);

    const updateResult = table
      .updateRecord(typedRecordId, new Map([[statusFieldId, 'Open']]))
      ._unsafeUnwrap();
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const result = await repository.updateManyStream(
      { operationAttribution: startOperationAttribution(), actorId },
      table,
      (function* () {
        yield ok([updateResult]);
      })()
    );

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toMatchObject({ totalUpdated: 0, updatedRecords: [] });
    expect(result._unsafeUnwrap().recordActorsByRecord?.get(recordId)).toEqual({
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    });

    const rows = await sql<{
      __id: string;
      col_status: string | null;
      __version: number;
      __last_modified_by: string;
    }>`
      SELECT __id, col_status, __version, __last_modified_by
      FROM ${sql.table(fullTableName)}
      ORDER BY __id
    `.execute(db);

    expect(rows.rows).toEqual([
      {
        __id: recordId,
        col_status: 'Open',
        __version: 1,
        __last_modified_by: 'seed',
      },
    ]);
  });

  it('replaces two junctions in four statements for 250 changed source rows', async () => {
    const targets = await createTableWithStorage(db, 'junction-targets');
    createdSchemas.push(targets.schemaName);
    const targetTableName = `${targets.schemaName}.${targets.tableName}`;
    const {
      table: sourceFixture,
      schemaName,
      tableName,
    } = await createTableWithStorage(db, 'junction-sources');
    createdSchemas.push(schemaName);
    const sourceTableName = `${schemaName}.${tableName}`;
    const builder = Table.builder()
      .withBaseId(sourceFixture.baseId())
      .withId(sourceFixture.id())
      .withName(sourceFixture.name());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();

    const [retained, removed, added] = ['retained', 'removed', 'added'].map((title) => ({
      id: createId('rec', title),
      title,
    }));
    const initial = [retained, removed];
    const replacement = [added, retained];
    const links = ['a', 'b'].map((suffix) => ({
      fieldId: createId('fld', `link-${suffix}`),
      column: `col_link_${suffix}`,
      junction: `${schemaName}.junction_${suffix}`,
      isOneWay: suffix === 'a',
    }));
    for (const link of links) {
      builder
        .field()
        .link()
        .withId(FieldId.create(link.fieldId)._unsafeUnwrap())
        .withName(FieldName.create(link.column)._unsafeUnwrap())
        .withConfig(
          LinkFieldConfig.create({
            relationship: 'manyMany',
            foreignTableId: targets.table.id().toString(),
            lookupFieldId: targets.titleFieldId,
            fkHostTableName: link.junction,
            selfKeyName: 'source_id',
            foreignKeyName: 'target_id',
            isOneWay: link.isOneWay,
          })._unsafeUnwrap()
        )
        .done();
    }
    const table = builder.view().defaultGrid().done().build()._unsafeUnwrap();
    const [title, ...linkFields] = table.getFields();
    title.setDbFieldName(DbFieldName.rehydrate('col_title')._unsafeUnwrap())._unsafeUnwrap();
    for (const [index, field] of linkFields.entries()) {
      field
        .setDbFieldName(DbFieldName.rehydrate(links[index].column)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const recordIds = Array.from({ length: 252 }, (_, i) =>
      createId('rec', `source-${i.toString().padStart(3, '0')}`)
    );
    const noopId = recordIds[250];
    const existingIds = recordIds.slice(0, 251);
    await sql`
      insert into ${sql.table(targetTableName)}
        (__id, __created_time, __created_by, __last_modified_time, __last_modified_by, __version)
      select id, now(), 'seed', now(), 'seed', 1
      from unnest(${[retained.id, removed.id, added.id]}::text[]) as ids(id)
    `.execute(db);
    await sql`
      insert into ${sql.table(sourceTableName)}
        (__id, __created_time, __created_by, __last_modified_time, __last_modified_by, __version)
      select id, now(), 'seed', now(), 'seed', 1
      from unnest(${existingIds}::text[]) as ids(id)
    `.execute(db);

    const getNoopEdges = (junction: string) =>
      sql<{ id: number }>`
        select id from ${sql.table(junction)} where source_id = ${noopId} order by id
      `.execute(db);
    const originalNoopEdges = [];
    for (const link of links) {
      await sql`
        alter table ${sql.table(sourceTableName)} add column ${sql.id(link.column)} jsonb
      `.execute(db);
      await sql`
        update ${sql.table(sourceTableName)} set ${sql.id(link.column)} = ${JSON.stringify(initial)}::jsonb
      `.execute(db);
      await sql`
        create table ${sql.table(link.junction)} (
          id serial primary key,
          source_id text references ${sql.table(sourceTableName)} (__id),
          target_id text references ${sql.table(targetTableName)} (__id),
          __order integer not null,
          unique (source_id, target_id)
        )
      `.execute(db);
      await sql`
        insert into ${sql.table(link.junction)} (source_id, target_id, __order)
        select id, edge.target_id, edge.position
        from unnest(${existingIds}::text[]) as ids(id)
        cross join (values (${retained.id}::text, 1), (${removed.id}::text, 2)) as edge(target_id, position)
      `.execute(db);
      originalNoopEdges.push((await getNoopEdges(link.junction)).rows);
    }

    const updates = recordIds.map((id, index) =>
      table
        .updateRecord(
          RecordId.create(id)._unsafeUnwrap(),
          new Map([
            [links[0].fieldId, id === noopId ? initial : replacement],
            [links[1].fieldId, id === noopId ? initial : index < 125 ? null : replacement],
          ])
        )
        ._unsafeUnwrap()
    );
    const repository = createRepository(db as unknown as Kysely<DynamicDB>, table);
    const writeStart = queries.length;
    const result = await db.transaction().execute((trx) =>
      repository.updateManyStream(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create('tester')._unsafeUnwrap(),
          transaction: new PostgresUnitOfWorkTransaction(trx, 'data'),
        },
        table,
        (function* () {
          yield ok(updates);
        })(),
        { skipComputedUpdates: true }
      )
    );
    expect(result._unsafeUnwrap().totalUpdated).toBe(250);
    const junctionWrites = queries
      .slice(writeStart)
      .filter(
        (query) => /^(?:delete from|insert into)\b/i.test(query) && /"junction_[ab]"/.test(query)
      );
    expect(junctionWrites).toHaveLength(4);

    for (const [index, link] of links.entries()) {
      expect((await getNoopEdges(link.junction)).rows).toEqual(originalNoopEdges[index]);
      const { rows } = await sql<{ source_id: string; targets: string[] }>`
        select source_id, array_agg(target_id order by __order) as targets
        from ${sql.table(link.junction)}
        group by source_id
      `.execute(db);
      const bySource = new Map(rows.map((row) => [row.source_id, row.targets]));
      expect(bySource.size).toBe(index === 0 ? 251 : 126);
      for (const [sourceIndex, sourceId] of existingIds.entries()) {
        const expected =
          sourceId === noopId
            ? [retained.id, removed.id]
            : index === 1 && sourceIndex < 125
              ? undefined
              : [added.id, retained.id];
        expect(bySource.get(sourceId)).toEqual(expected);
      }
    }
  });
});
