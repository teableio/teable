import {
  ActorId,
  BaseId,
  DefaultTableMapper,
  FieldName,
  Table,
  TableId,
  TableName,
  type IExecutionContext,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensureV1MetaSchema } from '../db/schema';
import { PostgresSchemaOperationRepository } from './PostgresSchemaOperationRepository';
import { PostgresTableRepository } from './PostgresTableRepository';

type StartedPostgreSqlContainer = Awaited<ReturnType<PostgreSqlContainer['start']>>;

const createPgDb = async (connectionString: string): Promise<Kysely<V1TeableDatabase>> => {
  const pg = (await import('pg')) as typeof import('pg') & { default?: typeof import('pg') };
  const Pool = pg.Pool ?? pg.default?.Pool;
  if (!Pool) {
    throw new Error('Missing pg.Pool');
  }

  return new Kysely<V1TeableDatabase>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString }),
    }),
  });
};

const context = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
});

describe('PostgresSchemaOperationRepository (pg)', () => {
  let pgContainer: StartedPostgreSqlContainer | undefined;
  let db: Kysely<V1TeableDatabase>;

  beforeAll(async () => {
    const envConnectionString = process.env.TEABLE_V2_TEST_DATABASE_URL;
    if (envConnectionString) {
      db = await createPgDb(envConnectionString);
    } else {
      pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('teable_v2_schema_operation_test')
        .withUsername('teable')
        .withPassword('teable')
        .start();
      db = await createPgDb(pgContainer.getConnectionUri());
    }
    await ensureV1MetaSchema(db);
  });

  afterAll(async () => {
    await db?.destroy();
    await pgContainer?.stop();
  });

  it('claims due operations by supported type and releases the lock when advanced', async () => {
    const repository = new PostgresSchemaOperationRepository(db);
    const now = new Date('2026-04-28T00:00:00.000Z');
    await repository.upsert(context(), {
      type: 'table.create',
      status: 'error',
      phase: 'error',
      target: {
        resourceType: 'table',
        resourceId: 'tblClaim000000001',
        tableId: 'tblClaim000000001',
      },
      idempotencyKey: 'claim-create:table:tblClaim000000001',
      payload: { tableId: 'tblClaim000000001' },
      lastError: 'schema repair needed',
      nextRunAt: now,
    });
    await repository.upsert(context(), {
      type: 'table.update',
      status: 'pending',
      phase: 'metadata_pending',
      target: {
        resourceType: 'table',
        resourceId: 'tblClaim000000002',
        tableId: 'tblClaim000000002',
      },
      idempotencyKey: 'claim-update:table:tblClaim000000002',
      payload: { tableId: 'tblClaim000000002' },
      nextRunAt: now,
    });

    const claimed = await repository.claimNextRunnable(context(), {
      lockedBy: 'worker-1',
      now,
      types: ['table.create'],
    });

    const operation = claimed._unsafeUnwrap();
    expect(operation).toMatchObject({
      idempotencyKey: 'claim-create:table:tblClaim000000001',
      lockedBy: 'worker-1',
      phase: 'running',
      status: 'running',
    });

    const secondClaim = await repository.claimNextRunnable(context(), {
      lockedBy: 'worker-2',
      now,
      types: ['table.create'],
    });
    expect(secondClaim._unsafeUnwrap()).toBeUndefined();

    const completed = await repository.advance(context(), operation!.idempotencyKey, {
      status: 'ready',
      phase: 'ready',
      result: { repaired: true },
      nextRunAt: now,
    });

    expect(completed._unsafeUnwrap()).toMatchObject({
      lockedAt: null,
      lockedBy: null,
      result: { repaired: true },
      status: 'ready',
    });
  });

  it('reclaims a lock-deferred receipt when due while a fresh foreground receipt stays pending', async () => {
    const repository = new PostgresSchemaOperationRepository(db);
    const now = new Date();
    const due = new Date(now.getTime() + 60_000);
    const type = 'test.lock_deferral';
    const options = {
      lockedBy: 'worker',
      types: [type],
      staleRunningBefore: new Date(now.getTime() - 300_000),
    };
    for (const key of ['foreground', 'deferred']) {
      const receipt = await repository.upsert(context(), {
        type,
        idempotencyKey: key,
        target: { resourceType: 'table', resourceId: key },
        status: 'pending',
        phase: 'metadata_pending',
        nextRunAt: now,
      });
      receipt._unsafeUnwrap();
    }
    const deferred = await repository.advance(context(), 'deferred', {
      status: 'pending',
      phase: 'waiting_for_lock',
      nextRunAt: due,
    });
    deferred._unsafeUnwrap();
    const early = await repository.claimNextRunnable(context(), { ...options, now });
    expect(early._unsafeUnwrap()).toBeUndefined();
    const claim = await repository.claimNextRunnable(context(), { ...options, now: due });
    expect(claim._unsafeUnwrap()).toMatchObject({ idempotencyKey: 'deferred', attempts: 0 });
    const remaining = await repository.claimNextRunnable(context(), { ...options, now: due });
    expect(remaining._unsafeUnwrap()).toBeUndefined();
  });

  it('does not claim stale pending CSV imports that are not automatically repairable', async () => {
    const repository = new PostgresSchemaOperationRepository(db);
    const now = new Date();
    const staleRunningBefore = new Date(now.getTime() + 60_000);
    await repository.upsert(context(), {
      type: 'table.import',
      status: 'pending',
      phase: 'metadata_pending',
      target: {
        resourceType: 'table',
        resourceId: 'tblCsvPending000001',
        tableId: 'tblCsvPending000001',
      },
      idempotencyKey: 'claim-csv:table:tblCsvPending000001',
      payload: { source: 'csv', durableSource: false, tableId: 'tblCsvPending000001' },
      nextRunAt: now,
    });
    await repository.upsert(context(), {
      type: 'table.import',
      status: 'pending',
      phase: 'metadata_pending',
      target: {
        resourceType: 'table',
        resourceId: 'tblDotTeaPending0001',
        tableId: 'tblDotTeaPending0001',
      },
      idempotencyKey: 'claim-dottea:table:tblDotTeaPending0001',
      payload: { source: 'dottea', tableId: 'tblDotTeaPending0001' },
      nextRunAt: now,
    });

    const claimed = await repository.claimNextRunnable(context(), {
      lockedBy: 'worker-csv',
      now,
      staleRunningBefore,
      types: ['table.import'],
    });

    expect(claimed._unsafeUnwrap()).toMatchObject({
      idempotencyKey: 'claim-dottea:table:tblDotTeaPending0001',
      status: 'running',
    });

    const leftover = await repository.list(context(), {
      types: ['table.import'],
      tableIds: ['tblCsvPending000001'],
      limit: 1,
    });
    expect(leftover._unsafeUnwrap().items[0]).toMatchObject({
      idempotencyKey: 'claim-csv:table:tblCsvPending000001',
      status: 'pending',
    });
  });

  it('lists operations and supports manual retry and mark-dead controls', async () => {
    const repository = new PostgresSchemaOperationRepository(db);
    const now = new Date('2026-04-28T02:00:00.000Z');
    const retryKey = 'manual-retry:table:tblManualRetry0001';
    const deadKey = 'manual-dead:table:tblManualDead00001';

    await repository.upsert(context(), {
      type: 'table.create',
      status: 'dead',
      phase: 'error',
      target: {
        resourceType: 'table',
        resourceId: 'tblManualRetry0001',
        baseId: 'bseManualControls',
        tableId: 'tblManualRetry0001',
      },
      idempotencyKey: retryKey,
      payload: { tableId: 'tblManualRetry0001', recordCount: 0 },
      lastError: 'unsupported before manual retry',
      nextRunAt: now,
    });
    await repository.upsert(context(), {
      type: 'table.import',
      status: 'error',
      phase: 'error',
      target: {
        resourceType: 'table',
        resourceId: 'tblManualDead00001',
        baseId: 'bseManualControls',
        tableId: 'tblManualDead00001',
      },
      idempotencyKey: deadKey,
      payload: { tableId: 'tblManualDead00001', recordCount: 0 },
      lastError: 'needs manual decision',
      nextRunAt: now,
    });

    const listed = await repository.list(context(), {
      statuses: ['dead', 'error'],
      baseIds: ['bseManualControls'],
      limit: 10,
    });

    expect(listed._unsafeUnwrap()).toMatchObject({
      total: 2,
      items: expect.arrayContaining([
        expect.objectContaining({ idempotencyKey: retryKey, status: 'dead' }),
        expect.objectContaining({ idempotencyKey: deadKey, status: 'error' }),
      ]),
    });

    const retried = await repository.manualRetry(context(), {
      selector: { idempotencyKey: retryKey },
      now,
    });

    expect(retried._unsafeUnwrap()).toMatchObject({
      attempts: 0,
      idempotencyKey: retryKey,
      lastError: null,
      lockedAt: null,
      lockedBy: null,
      nextRunAt: now,
      phase: 'error',
      status: 'error',
    });

    const markedDead = await repository.markDead(context(), {
      selector: { idempotencyKey: deadKey },
      now,
      reason: 'manual terminal decision',
    });

    expect(markedDead._unsafeUnwrap()).toMatchObject({
      idempotencyKey: deadKey,
      lastError: 'manual terminal decision',
      lockedAt: null,
      lockedBy: null,
      phase: 'error',
      status: 'dead',
    });
  });

  it('isolates upsert, claimNextRunnable, list, and manualRetry by workerLane', async () => {
    const prodRepo = new PostgresSchemaOperationRepository(db, 'production');
    const stagingRepo = new PostgresSchemaOperationRepository(db, 'staging');
    const prodType = 'test.lane_isolation.create';
    const stagingType = 'test.lane_isolation.update';
    const now = new Date('2026-12-07T10:00:00.000Z');
    const staleBefore = new Date('2026-12-07T09:55:00.000Z');

    const prodCreated = (
      await prodRepo.upsert(context(), {
        type: prodType,
        status: 'error',
        phase: 'error',
        target: {
          resourceType: 'table',
          resourceId: 'tblLaneProd0000001',
          baseId: 'bseLaneIsolation',
          tableId: 'tblLaneProd0000001',
        },
        idempotencyKey: 'lane-prod:table:tblLaneProd0000001',
        payload: { tableId: 'tblLaneProd0000001', recordCount: 0 },
        lastError: 'prod needs repair',
        nextRunAt: now,
      })
    )._unsafeUnwrap();
    expect(prodCreated.workerLane).toBe('production');

    const stagingCreated = (
      await stagingRepo.upsert(context(), {
        type: stagingType,
        status: 'pending',
        phase: 'waiting_for_lock',
        target: {
          resourceType: 'table',
          resourceId: 'tblLaneStaging0001',
          baseId: 'bseLaneIsolation',
          tableId: 'tblLaneStaging0001',
        },
        idempotencyKey: 'lane-staging:table:tblLaneStaging0001',
        payload: { tableId: 'tblLaneStaging0001' },
        nextRunAt: now,
      })
    )._unsafeUnwrap();
    expect(stagingCreated.workerLane).toBe('staging');

    // Staging worker must only claim staging rows, never production rows.
    const stagingClaim = (
      await stagingRepo.claimNextRunnable(context(), {
        lockedBy: 'staging-worker',
        now,
        staleRunningBefore: staleBefore,
        types: [prodType, stagingType],
      })
    )._unsafeUnwrap();
    expect(stagingClaim).toMatchObject({
      id: stagingCreated.id,
      workerLane: 'staging',
      status: 'running',
    });

    const stagingSecondClaim = (
      await stagingRepo.claimNextRunnable(context(), {
        lockedBy: 'staging-worker',
        now,
        staleRunningBefore: staleBefore,
        types: [prodType, stagingType],
      })
    )._unsafeUnwrap();
    expect(stagingSecondClaim).toBeUndefined();

    // Production worker cannot steal stale running staging rows even past staleBefore.
    const futureNow = new Date('2026-12-07T10:10:00.000Z');
    const prodClaim = (
      await prodRepo.claimNextRunnable(context(), {
        lockedBy: 'prod-worker',
        now: futureNow,
        staleRunningBefore: new Date('2026-12-07T10:05:00.000Z'),
        types: [prodType, stagingType],
      })
    )._unsafeUnwrap();
    expect(prodClaim).toMatchObject({
      id: prodCreated.id,
      workerLane: 'production',
      status: 'running',
    });

    const prodSecondClaim = (
      await prodRepo.claimNextRunnable(context(), {
        lockedBy: 'prod-worker',
        now: futureNow,
        staleRunningBefore: new Date('2026-12-07T10:05:00.000Z'),
        types: [prodType, stagingType],
      })
    )._unsafeUnwrap();
    expect(prodSecondClaim).toBeUndefined();

    // Listing without workerLanes sees all lanes; filtering by workerLanes narrows cleanly.
    const allListed = (
      await prodRepo.list(context(), {
        baseIds: ['bseLaneIsolation'],
        limit: 10,
      })
    )._unsafeUnwrap();
    expect(allListed.total).toBe(2);

    const stagingListed = (
      await prodRepo.list(context(), {
        baseIds: ['bseLaneIsolation'],
        workerLanes: ['staging'],
        limit: 10,
      })
    )._unsafeUnwrap();
    expect(stagingListed.total).toBe(1);
    expect(stagingListed.items[0]?.id).toBe(stagingCreated.id);

    // manualRetry preserves the persisted lane even if called from a different lane repository.
    const retriedFromProd = (
      await prodRepo.manualRetry(context(), {
        selector: { id: stagingCreated.id },
        now: futureNow,
      })
    )._unsafeUnwrap();
    expect(retriedFromProd).toMatchObject({
      id: stagingCreated.id,
      workerLane: 'staging',
      status: 'error',
    });

    // Cross-lane upsert fails closed without mutating active pending/running rows on another lane.
    const activeStagingOp = (
      await stagingRepo.upsert(context(), {
        type: 'table.update',
        status: 'pending',
        phase: 'metadata_pending',
        target: {
          resourceType: 'table',
          resourceId: 'tblActiveLaneGuard1',
          baseId: 'bseLaneIsolation',
          tableId: 'tblActiveLaneGuard1',
        },
        idempotencyKey: 'lane-active:table:tblActiveLaneGuard1',
        nextRunAt: now,
      })
    )._unsafeUnwrap();
    const conflictWhileActive = await prodRepo.upsert(context(), {
      type: 'table.update',
      status: 'error',
      phase: 'error',
      lastError: 'should not overwrite active staging op',
      target: {
        resourceType: 'table',
        resourceId: 'tblActiveLaneGuard1',
        baseId: 'bseLaneIsolation',
        tableId: 'tblActiveLaneGuard1',
      },
      idempotencyKey: 'lane-active:table:tblActiveLaneGuard1',
      nextRunAt: now,
    });
    expect(conflictWhileActive.isErr()).toBe(true);
    expect(conflictWhileActive._unsafeUnwrapErr().code).toBe(
      'schema_operation.worker_lane_conflict'
    );
    const activeAfterConflict = (
      await stagingRepo.list(context(), { tableIds: ['tblActiveLaneGuard1'], limit: 1 })
    )._unsafeUnwrap().items[0];
    expect(activeAfterConflict).toMatchObject({
      id: activeStagingOp.id,
      workerLane: 'staging',
      status: 'pending',
      phase: 'metadata_pending',
      lastError: null,
    });

    // Real actor-columns row: enqueueActorColumns preserves active lane on conflict and
    // failActorColumns rejects cross-lane settlement while allowing same-lane settlement.
    const actorBaseId = 'bseLaneActorBase1';
    const actorTableId = 'tblLaneActorTbl01';
    await db
      .insertInto('space')
      .values({ id: 'spcLaneActor0001', name: 'Lane Actor Space', created_by: 'system' })
      .execute();
    await db
      .insertInto('base')
      .values({
        id: actorBaseId,
        space_id: 'spcLaneActor0001',
        name: 'Lane Actor Base',
        order: 1,
        created_by: 'system',
      })
      .execute();
    await db
      .insertInto('table_meta')
      .values({
        id: actorTableId,
        base_id: actorBaseId,
        name: 'Lane Actor Table',
        db_table_name: `${actorBaseId}.${actorTableId}`,
        version: 1,
        order: 1,
        created_by: 'system',
      })
      .execute();

    const stagingTarget = (
      await stagingRepo.getActorColumnsTarget(context(), actorBaseId, actorTableId, 'staging-route')
    )._unsafeUnwrap();
    const prodTarget = (
      await prodRepo.getActorColumnsTarget(context(), actorBaseId, actorTableId, 'prod-route')
    )._unsafeUnwrap();
    const enqueuedActor = (
      await stagingRepo.enqueueActorColumns(context(), stagingTarget)
    )._unsafeUnwrap();
    expect(enqueuedActor.workerLane).toBe('staging');

    const conflictActor = (
      await prodRepo.enqueueActorColumns(context(), prodTarget)
    )._unsafeUnwrap();
    expect(conflictActor.id).toBe(enqueuedActor.id);
    expect(conflictActor.workerLane).toBe('staging');
    expect(conflictActor.payload).toMatchObject({ runtimeRouteKey: 'staging-route' });

    const claimedActor = (
      await stagingRepo.claimNextRunnable(context(), {
        lockedBy: 'staging-actor-worker',
        now: new Date(enqueuedActor.nextRunAt.getTime() + 1_000),
        staleRunningBefore: staleBefore,
        types: ['table.actor_columns.enable'],
      })
    )._unsafeUnwrap();
    expect(claimedActor).toMatchObject({
      id: enqueuedActor.id,
      workerLane: 'staging',
      status: 'running',
    });

    const crossLaneFail = await prodRepo.failActorColumns(context(), claimedActor!, {
      status: 'error',
      phase: 'error',
      lastError: 'should not settle',
    });
    expect(crossLaneFail.isErr()).toBe(true);
    expect(crossLaneFail._unsafeUnwrapErr().code).toBe('actor_columns.fence_lost');

    const sameLaneFail = await stagingRepo.failActorColumns(context(), claimedActor!, {
      status: 'error',
      phase: 'error',
      lastError: 'settled on owning lane',
    });
    expect(sameLaneFail.isOk()).toBe(true);
    expect(sameLaneFail._unsafeUnwrap()).toMatchObject({
      id: enqueuedActor.id,
      workerLane: 'staging',
      status: 'error',
      lastError: 'settled on owning lane',
    });

    const preservedError = (
      await stagingRepo.enqueueActorColumns(context(), stagingTarget, { preserveFailed: true })
    )._unsafeUnwrap();
    expect(preservedError).toMatchObject({
      id: enqueuedActor.id,
      status: 'error',
      lastError: 'settled on owning lane',
    });

    const operatorRetry = (
      await stagingRepo.enqueueActorColumns(context(), stagingTarget)
    )._unsafeUnwrap();
    expect(operatorRetry).toMatchObject({
      id: enqueuedActor.id,
      status: 'pending',
      attempts: 0,
      lastError: null,
    });
  });

  it('stamps and guards worker_lane in PostgresTableRepository.setProvisionState', async () => {
    const mapper = new DefaultTableMapper();
    const builder = Table.builder()
      .withBaseId(BaseId.create(`bse${'t'.repeat(16)}`)._unsafeUnwrap())
      .withId(TableId.create(`tbl${'t'.repeat(16)}`)._unsafeUnwrap())
      .withName(TableName.create('Provision Lane Test')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    const tableId = table.id().toString();
    const baseId = table.baseId().toString();
    const idempotencyKey = `table.update:table:${tableId}:provision-lane`;

    const stagingTableRepo = new PostgresTableRepository(db, mapper, undefined, 'staging');
    const prodTableRepo = new PostgresTableRepository(db, mapper, undefined, 'production');
    const opsRepo = new PostgresSchemaOperationRepository(db, 'production');

    (
      await stagingTableRepo.setProvisionState(context(), table, 'pending', {
        operationType: 'table.update',
        idempotencyKey,
        status: 'pending',
        phase: 'metadata_pending',
      })
    )._unsafeUnwrap();

    const initial = (
      await opsRepo.list(context(), { tableIds: [tableId], limit: 1 })
    )._unsafeUnwrap().items[0];
    expect(initial).toMatchObject({
      target: {
        baseId,
        tableId,
      },
      workerLane: 'staging',
      status: 'pending',
      phase: 'metadata_pending',
    });

    // Active pending operation preserves all fields of staging ownership on conflict from production.
    (
      await prodTableRepo.setProvisionState(context(), table, 'error', {
        operationType: 'table.update',
        idempotencyKey,
        status: 'error',
        phase: 'error',
        lastError: 'should not overwrite active staging operation',
      })
    )._unsafeUnwrap();
    const duringActive = (
      await opsRepo.list(context(), { tableIds: [tableId], limit: 1 })
    )._unsafeUnwrap().items[0];
    expect(duringActive).toMatchObject({
      workerLane: 'staging',
      status: 'pending',
      phase: 'metadata_pending',
      lastError: null,
    });

    // Terminal operation adopts the re-enqueuing lane.
    (
      await opsRepo.markDead(context(), { selector: { idempotencyKey }, reason: 'done' })
    )._unsafeUnwrap();
    (
      await prodTableRepo.setProvisionState(context(), table, 'pending', {
        operationType: 'table.update',
        idempotencyKey,
        status: 'pending',
        phase: 'metadata_pending',
      })
    )._unsafeUnwrap();
    const afterTerminal = (
      await opsRepo.list(context(), { tableIds: [tableId], limit: 1 })
    )._unsafeUnwrap().items[0];
    expect(afterTerminal?.workerLane).toBe('production');
  });

  it('backfills worker_lane and index when ensureV1MetaSchema upgrades a legacy schema_operation table', async () => {
    const legacySchema = 'legacy_schema_op_upgrade';
    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(legacySchema)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(`${legacySchema}.schema_operation`)} (
        id text PRIMARY KEY,
        type text NOT NULL,
        status text NOT NULL,
        phase text NOT NULL,
        resource_type text NOT NULL,
        resource_id text NOT NULL,
        base_id text,
        table_id text,
        idempotency_key text NOT NULL UNIQUE,
        payload jsonb,
        result jsonb,
        attempts integer NOT NULL DEFAULT 0,
        max_attempts integer NOT NULL DEFAULT 8,
        next_run_at timestamptz NOT NULL DEFAULT now(),
        locked_at timestamptz,
        locked_by text,
        last_error text,
        created_time timestamptz NOT NULL DEFAULT now(),
        created_by text NOT NULL,
        last_modified_time timestamptz,
        last_modified_by text
      )
    `.execute(db);

    await sql`
      INSERT INTO ${sql.table(`${legacySchema}.schema_operation`)} (
        id, type, status, phase, resource_type, resource_id, idempotency_key, created_by
      ) VALUES (
        'sgoLegacyRow000001', 'table.create', 'pending', 'metadata_pending',
        'table', 'tblLegacyRow000001', 'legacy:table:tblLegacyRow000001', 'system'
      )
    `.execute(db);

    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('search_path', ${legacySchema}, true)`.execute(trx);
      await ensureV1MetaSchema(trx);
      await ensureV1MetaSchema(trx);
    });

    const columnInfo = await sql<{ column_default: string | null; is_nullable: string }>`
      SELECT column_default, is_nullable
      FROM information_schema.columns
      WHERE table_schema = ${legacySchema}
        AND table_name = 'schema_operation'
        AND column_name = 'worker_lane'
    `.execute(db);
    expect(columnInfo.rows[0]).toMatchObject({
      is_nullable: 'NO',
    });
    expect(columnInfo.rows[0]?.column_default).toContain('production');

    const backfilledRow = await sql<{ worker_lane: string }>`
      SELECT worker_lane
      FROM ${sql.table(`${legacySchema}.schema_operation`)}
      WHERE id = 'sgoLegacyRow000001'
    `.execute(db);
    expect(backfilledRow.rows[0]?.worker_lane).toBe('production');

    const indexInfo = await sql<{ indexname: string }>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = ${legacySchema}
        AND tablename = 'schema_operation'
        AND indexname = 'schema_operation_worker_lane_status_next_run_at_idx'
    `.execute(db);
    expect(indexInfo.rows).toHaveLength(1);
  });
});
