import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FieldKeyType,
  FieldType,
  generateRecordId,
  type IRecord,
  type ISnapshotBase,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { axios, tableActorColumnsVoSchema, type ITableFullVo } from '@teable/openapi';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-shared';
import { createV2NodePgContainer, disposeV2NodePgContainer } from '@teable/v2-container-node';
import {
  v2CoreTokens,
  type IExecutionContext,
  type ISchemaOperationRepository,
  type SchemaOperationRunnerService,
  ActorId,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { CrossSpaceLinkConversionRecoveryService } from '../src/features/table-lifecycle/cross-space-link-conversion-recovery.service';
import {
  actorColumnsRuntimeRouteKey,
  registerActorColumnsEnableHandler,
} from '../src/features/v2/v2-actor-columns-registration';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import { V2SchemaOperationRunnerService } from '../src/features/v2/v2-schema-operation-runner.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import {
  DataDbRuntimeCacheService,
  V2_CONTAINER_CACHE_NAMESPACE,
} from '../src/global/data-db-runtime-cache.service';
import { ShareDbService } from '../src/share-db/share-db.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import {
  createRecords,
  createTable,
  getRecord,
  getRecords,
  initApp,
  permanentDeleteTable,
  updateRecord,
} from './utils/init-app';

const actorColumns = [
  '__created_by_actor_type',
  '__created_by_actor_id',
  '__last_modified_by_actor_type',
  '__last_modified_by_actor_id',
];

describe('Table actor enable API (real PostgreSQL)', () => {
  let app: INestApplication;
  let table: ITableFullVo;
  let historicalRecordId: string;
  const historicalTitle = 'before enable';
  const historicalVersion = 7;
  const runnerPrototype = V2SchemaOperationRunnerService.prototype as unknown as {
    drainRunnableOperations(): Promise<void>;
    claimRunnableOperation(runner: SchemaOperationRunnerService, now: Date): Promise<unknown>;
  };
  const originalDrain = runnerPrototype.drainRunnableOperations;
  const originalClaim = runnerPrototype.claimRunnableOperation;
  let manualWorker: V2SchemaOperationRunnerService | undefined;
  let restoreBackgroundWorker: (() => void) | undefined;
  const baseId = globalThis.testConfig.baseId;
  const statusPath = () => `/base/${baseId}/table/${table.id}/actor-columns`;
  const enablePath = () => `${statusPath()}/enable`;

  beforeAll(async () => {
    // Other Nest apps in this serial worker share the database and can retain timers.
    // Guard claims too: a drain already in flight must not claim this fixture's later rows.
    const claims = vi.spyOn(runnerPrototype, 'claimRunnableOperation').mockImplementation(function (
      this: V2SchemaOperationRunnerService,
      runner,
      now
    ) {
      return this === manualWorker
        ? originalClaim.call(this, runner, now)
        : Promise.resolve(undefined);
    });
    const drains = vi
      .spyOn(runnerPrototype, 'drainRunnableOperations')
      .mockResolvedValue(undefined);
    restoreBackgroundWorker = () => {
      drains.mockRestore();
      claims.mockRestore();
    };
    vi.stubEnv('V2_SCHEMA_OPERATION_RUNNER_ENABLED', 'false');
    app = (await initApp()).app;
  });
  beforeEach(async () => {
    table = await createTable(baseId, {
      name: 'Actor opt-in legacy fixture',
      fields: [{ name: 'Title', type: FieldType.SingleLineText }],
      records: [],
    });
    const prisma = app.get(PrismaService);
    await prisma.tableMeta.update({ where: { id: table.id }, data: { actorStorageVersion: 0 } });
    const container = await app.get(V2ContainerService).getContainerForBase(baseId);
    const data = container.resolve<Kysely<V1TeableDatabase>>(v2DataDbTokens.db);
    const physical = sql.table(table.dbTableName);
    for (const name of actorColumns) {
      await sql`ALTER TABLE ${physical} DROP COLUMN IF EXISTS ${sql.id(name)} CASCADE`.execute(
        data
      );
    }
    // Seed the pre-actor table directly so both the API and the enable worker start with old data.
    historicalRecordId = generateRecordId();
    const title = sql.id(table.fields[0].dbFieldName);
    await sql`INSERT INTO ${physical} (__id, __created_by, __version, ${title})
      VALUES (${historicalRecordId}, ${globalThis.testConfig.userId}, ${historicalVersion}, ${historicalTitle})`.execute(
      data
    );
  });
  afterEach(async () => {
    await permanentDeleteTable(baseId, table.id);
    await app.get(PrismaService).schemaOperation.deleteMany({
      where: { tableId: table.id, type: 'table.actor_columns.enable' },
    });
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      restoreBackgroundWorker?.();
      vi.unstubAllEnvs();
    }
  });

  it('requires actual login for status and enable despite TableController anonymous compatibility', async () => {
    const origin = await app.getUrl();
    for (const [path, method] of [
      [statusPath(), 'GET'],
      [enablePath(), 'POST'],
    ] as const) {
      const response = await fetch(`${origin}/api${path}`, {
        method,
        headers: new Headers([['content-type', 'application/json']]),
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect(response.status).toBe(401);
    }
  });

  it('does not grant status or enable to an authenticated principal without table permission', async () => {
    const outsider = await createNewUserAxios({
      email: `actor-outsider-${Date.now()}@example.com`,
      password: 'app-platform-test-actor-123',
    });
    for (const request of [
      () => outsider.get(statusPath()),
      () => outsider.post(enablePath(), {}),
    ]) {
      await expect(request()).rejects.toMatchObject({ status: 403, code: 'restricted_resource' });
    }
    expect((await axios.get(statusPath())).data.state).toBe('disabled');
  });

  it('rejects any nonempty enable body using the frozen strict schema', async () => {
    for (const body of [{ actorStorageVersion: 1 }, { connectionId: 'forged' }, { force: true }]) {
      await expect(axios.post(enablePath(), body)).rejects.toMatchObject({ status: 400 });
    }
    expect((await axios.get(statusPath())).data.state).toBe('disabled');
  });

  it('keeps disabled native CRUD and null actor output, then enqueues HTTP200 without hiding the table', async () => {
    const title = table.fields[0].id;
    const recordId = historicalRecordId;
    const actorFields = {
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    };
    const before = {
      id: recordId,
      createdBy: globalThis.testConfig.userId,
      fields: { [title]: historicalTitle },
      ...actorFields,
    };
    const snapshotUrl = `/table/${table.id}/record/socket/snapshot-bulk`;
    const snapshotRequest = { ids: [recordId], projection: { [title]: true } };

    expect(await getRecord(table.id, recordId)).toMatchObject(before);
    const beforeSnapshot = await axios.post<ISnapshotBase<IRecord>[]>(snapshotUrl, snapshotRequest);
    expect(beforeSnapshot.data).toMatchObject([
      { id: recordId, v: historicalVersion, type: 'json0', data: before },
    ]);

    const after = { ...before, fields: { [title]: 'still native' } };
    expect(
      await updateRecord(table.id, recordId, {
        fieldKeyType: FieldKeyType.Id,
        record: { fields: after.fields },
      })
    ).toMatchObject(after);
    const records = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
    expect(records.records.find((item) => item.id === recordId)).toMatchObject(after);
    const afterSnapshot = await axios.post<ISnapshotBase<IRecord>[]>(snapshotUrl, snapshotRequest);
    expect(afterSnapshot.data).toMatchObject([
      { id: recordId, v: historicalVersion + 1, type: 'json0', data: after },
    ]);

    const fields = { [title]: 'created while disabled' };
    const {
      records: [created],
    } = await createRecords(table.id, { records: [{ fields }] });
    expect(await getRecord(table.id, created.id)).toMatchObject({
      id: created.id,
      fields,
      ...actorFields,
    });
    const disabled = await axios.get(statusPath());
    expect(tableActorColumnsVoSchema.parse(disabled.data)).toMatchObject({
      actorStorageVersion: 0,
      state: 'disabled',
    });
    const accepted = await axios.post(enablePath(), {});
    expect(accepted.status).toBe(200);
    expect(tableActorColumnsVoSchema.parse(accepted.data)).toMatchObject({
      actorStorageVersion: 0,
      state: 'pending',
      operation: { status: 'pending' },
    });
    const prisma = app.get(PrismaService);
    expect(await prisma.tableMeta.findUnique({ where: { id: table.id } })).toMatchObject({
      actorStorageVersion: 0,
      provisionState: 'ready',
    });
    const pending = await getRecords(table.id, { fieldKeyType: FieldKeyType.Id });
    expect(pending.records.find((item) => item.id === recordId)).toMatchObject(after);
  });

  it('reuses one actual persisted operation for concurrent pending and running duplicates', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => axios.post(enablePath(), {}))
    );
    const ids = new Set(results.map((result) => result.data.operation.id));
    expect(ids.size).toBe(1);
    const operationId = results[0].data.operation.id;
    const prisma = app.get(PrismaService);
    await prisma.schemaOperation.update({
      where: { id: operationId },
      data: { status: 'running', lockedBy: 'api-duplicate-owner', lockedAt: new Date() },
    });
    const repeated = await axios.post(enablePath(), {});
    expect(repeated.data.operation).toMatchObject({ id: operationId, status: 'running' });
    expect(await prisma.schemaOperation.findUnique({ where: { id: operationId } })).toMatchObject({
      lockedBy: 'api-duplicate-owner',
    });
  });

  it('same POST retries error and dead without manufacturing another operation or leaking driver text', async () => {
    const first = await axios.post(enablePath(), {});
    const id = first.data.operation.id;
    const prisma = app.get(PrismaService);
    for (const status of ['error', 'dead']) {
      // This assertion owns the retry transition, not an independently running worker's claim.
      const backoffUntil = new Date(Date.now() + 24 * 60 * 60 * 1_000);
      await prisma.schemaOperation.update({
        where: { id },
        data: {
          status,
          lastError: 'postgres://private:secret@db SQL ALTER TABLE',
          attempts: 8,
          nextRunAt: backoffUntil,
          lockedBy: null,
          lockedAt: null,
        },
      });
      const failed = await axios.get(statusPath());
      expect(failed.data.state).toBe('error');
      expect(JSON.stringify(failed.data)).not.toContain('postgres://');
      expect(JSON.stringify(failed.data)).not.toContain('ALTER TABLE');
      const retried = await axios.post(enablePath(), {});
      expect(retried.data.operation).toMatchObject({
        id,
        status: 'pending',
        attempts: 0,
        lastError: null,
      });
      expect(new Date(retried.data.operation.nextRunAt).getTime()).toBeLessThan(
        backoffUntil.getTime()
      );
      expect(new Date(retried.data.operation.nextRunAt).getTime()).toBeLessThanOrEqual(Date.now());
    }
  });

  const claimAcceptedOperation = async (operationId: string, workerId: string) => {
    const prisma = app.get(PrismaService);
    const operation = await prisma.schemaOperation.findUniqueOrThrow({
      where: { id: operationId },
    });
    expect(operation.status).toBe('pending');
    expect(operation.nextRunAt.getTime()).toBeLessThanOrEqual(Date.now());

    // Only this fixture is due at the claim clock, even if other suites left pending work.
    const now = new Date(0);
    await prisma.schemaOperation.update({ where: { id: operationId }, data: { nextRunAt: now } });
    const container = await app.get(V2ContainerService).getContainerForBase(baseId);
    const runner = container.resolve<SchemaOperationRunnerService>(
      v2CoreTokens.schemaOperationRunnerService
    );
    const context: IExecutionContext = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const claimed = (await runner.claimNext(context, { workerId, now }))._unsafeUnwrap();
    if (claimed.status !== 'claimed') throw new Error('Enable should be immediately claimable');
    expect(claimed.operation.id).toBe(operationId);
    return { runner, context, operation: claimed.operation };
  };

  it('real registered worker completes capability and repeated POST returns ready', async () => {
    const accepted = await axios.post(enablePath(), {});
    const { runner, context, operation } = await claimAcceptedOperation(
      accepted.data.operation.id,
      'api-enable-consumer'
    );
    expect((await runner.runOperation(context, operation))._unsafeUnwrap().status).toBe(
      'completed'
    );
    expect((await axios.get(statusPath())).data).toMatchObject({
      actorStorageVersion: 1,
      state: 'ready',
      operation: { status: 'ready' },
    });
    expect((await axios.post(enablePath(), {})).data).toMatchObject({
      actorStorageVersion: 1,
      state: 'ready',
      operation: { id: accepted.data.operation.id },
    });
  });

  it('ready GET retries failed metadata OT delivery without rerunning DDL or changing ready operation', async () => {
    const accepted = await axios.post(enablePath(), {});
    const { runner, context, operation } = await claimAcceptedOperation(
      accepted.data.operation.id,
      'api-notification-consumer'
    );
    const publish = vi
      .spyOn(app.get(ShareDbService), 'publishOpsMap')
      .mockRejectedValueOnce(new Error('Injected metadata transport failure'));
    try {
      expect((await runner.runOperation(context, operation))._unsafeUnwrap().status).toBe(
        'completed'
      );
      const prisma = app.get(PrismaService);
      expect(
        await prisma.schemaOperation.findUnique({ where: { id: accepted.data.operation.id } })
      ).toMatchObject({ status: 'ready', result: { notificationDelivered: false } });
      expect((await axios.get(statusPath())).data).toMatchObject({
        actorStorageVersion: 1,
        state: 'ready',
      });
      expect(
        await prisma.schemaOperation.findUnique({ where: { id: accepted.data.operation.id } })
      ).toMatchObject({ status: 'ready', result: { notificationDelivered: true } });
      expect(publish).toHaveBeenCalledTimes(2);
    } finally {
      publish.mockRestore();
    }
  });

  it('continues accepted enable after storage cutover retires the bootstrapped claim container', async () => {
    const accepted = await axios.post(enablePath(), {});
    const containers = app.get(V2ContainerService);
    const worker = new V2SchemaOperationRunnerService(
      containers,
      new ConfigService({
        V2_SCHEMA_OPERATION_RUNNER_ENABLED: true,
      }),
      app.get(CrossSpaceLinkConversionRecoveryService)
    );
    // Suppress only the timer, not claim/run/storage: drive one real drain deterministically.
    const lifecycle = worker as unknown as {
      schedule(delayMs: number): void;
      drainRunnableOperations(): Promise<void>;
    };
    const scheduling = vi.spyOn(lifecycle, 'schedule').mockImplementation(() => undefined);
    manualWorker = worker;
    try {
      await worker.onApplicationBootstrap();
      await app.get(DataDbRuntimeCacheService).deleteByNamespace(V2_CONTAINER_CACHE_NAMESPACE);
      await originalDrain.call(worker);
      expect((await axios.get(statusPath())).data).toMatchObject({
        actorStorageVersion: 1,
        state: 'ready',
        operation: { id: accepted.data.operation.id, status: 'ready' },
      });
    } finally {
      manualWorker = undefined;
      worker.onModuleDestroy();
      scheduling.mockRestore();
    }
  });

  const createStagingLaneContainer = async (options?: { useEnvLane?: boolean }) => {
    const configService = app.get(ConfigService);
    const metaConnectionString =
      configService.get<string>('PRISMA_META_DATABASE_URL') ??
      configService.get<string>('PRISMA_DATABASE_URL') ??
      configService.getOrThrow<string>('DATABASE_URL');
    const database = await app.get(DataDbClientManager).getDataDatabaseForBase(baseId);
    const baseDataUrl = database.connectionUrl ?? database.url;
    const stagingUrl = new URL(baseDataUrl);
    stagingUrl.searchParams.set('application_name', 'teable-staging-lane-e2e');
    const stagingDataUrl = stagingUrl.toString();
    expect(actorColumnsRuntimeRouteKey(stagingDataUrl, database.internalSchema)).not.toBe(
      actorColumnsRuntimeRouteKey(baseDataUrl, database.internalSchema)
    );
    const stagingContainer = await createV2NodePgContainer({
      metaConnectionString,
      dataConnectionString: stagingDataUrl,
      dataSchema: database.internalSchema,
      ensureSchema: false,
      ...(options?.useEnvLane ? {} : { runtime: { workerLane: 'staging' } }),
    });
    try {
      registerActorColumnsEnableHandler(stagingContainer, stagingDataUrl, database.internalSchema);
    } catch (error) {
      await disposeV2NodePgContainer(stagingContainer);
      throw error;
    }
    return {
      stagingContainer,
      stagingRouteKey: actorColumnsRuntimeRouteKey(stagingDataUrl, database.internalSchema),
    };
  };

  it('prevents a staging-lane worker with a different route key from claiming or killing a production actor-columns enable', async () => {
    const accepted = await axios.post(enablePath(), {});
    expect(accepted.status).toBe(200);
    const operationId = accepted.data.operation.id as string;
    const prisma = app.get(PrismaService);
    const initial = await prisma.schemaOperation.findUniqueOrThrow({ where: { id: operationId } });
    expect(initial.workerLane).toBe('production');
    expect(initial.status).toBe('pending');

    const previousWorkerLane = process.env.TEABLE_WORKER_LANE;
    process.env.TEABLE_WORKER_LANE = 'staging';
    let stagingContainer:
      | Awaited<ReturnType<typeof createStagingLaneContainer>>['stagingContainer']
      | undefined;
    try {
      ({ stagingContainer } = await createStagingLaneContainer({ useEnvLane: true }));
      const stagingRunner = stagingContainer.resolve<SchemaOperationRunnerService>(
        v2CoreTokens.schemaOperationRunnerService
      );
      const context: IExecutionContext = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      };
      const due = new Date(0);
      await prisma.schemaOperation.update({ where: { id: operationId }, data: { nextRunAt: due } });

      const crossLaneClaim = (
        await stagingRunner.claimNext(context, { workerId: 'staging-lane-worker', now: due })
      )._unsafeUnwrap();
      expect(crossLaneClaim).toEqual({ status: 'idle', reason: 'empty' });

      const untouched = await prisma.schemaOperation.findUniqueOrThrow({
        where: { id: operationId },
      });
      expect(untouched).toMatchObject({
        status: 'pending',
        attempts: 0,
        lastError: null,
        workerLane: 'production',
      });

      const prodClaim = await claimAcceptedOperation(operationId, 'production-lane-worker');
      expect(
        (
          await prodClaim.runner.runOperation(prodClaim.context, prodClaim.operation)
        )._unsafeUnwrap().status
      ).toBe('completed');
      expect((await axios.get(statusPath())).data).toMatchObject({
        actorStorageVersion: 1,
        state: 'ready',
        operation: { id: operationId, status: 'ready' },
      });
    } finally {
      if (previousWorkerLane === undefined) {
        delete process.env.TEABLE_WORKER_LANE;
      } else {
        process.env.TEABLE_WORKER_LANE = previousWorkerLane;
      }
      if (stagingContainer) {
        await disposeV2NodePgContainer(stagingContainer);
      }
    }
  });

  it('normalizes whitespace runtime workerLane to production without failing container bootstrap', async () => {
    const configService = app.get(ConfigService);
    const metaConnectionString =
      configService.get<string>('PRISMA_META_DATABASE_URL') ??
      configService.get<string>('PRISMA_DATABASE_URL') ??
      configService.getOrThrow<string>('DATABASE_URL');
    const database = await app.get(DataDbClientManager).getDataDatabaseForBase(baseId);
    const dataConnectionString = database.connectionUrl ?? database.url;
    const whitespaceContainer = await createV2NodePgContainer({
      metaConnectionString,
      dataConnectionString,
      dataSchema: database.internalSchema,
      ensureSchema: false,
      runtime: { workerLane: '   ' },
    });
    try {
      const ops = whitespaceContainer.resolve<ISchemaOperationRepository>(
        v2CoreTokens.schemaOperationRepository
      );
      expect(ops.workerLane).toBe('production');
    } finally {
      await disposeV2NodePgContainer(whitespaceContainer);
    }
  });

  it('prevents production workers from claiming staging-lane actor-columns enables while staging completes them', async () => {
    const { stagingContainer, stagingRouteKey } = await createStagingLaneContainer();
    try {
      const stagingOps = stagingContainer.resolve<ISchemaOperationRepository>(
        v2CoreTokens.schemaOperationRepository
      );
      const stagingRunner = stagingContainer.resolve<SchemaOperationRunnerService>(
        v2CoreTokens.schemaOperationRunnerService
      );
      const context: IExecutionContext = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      };
      const target = (
        await stagingOps.getActorColumnsTarget!(context, baseId, table.id, stagingRouteKey)
      )._unsafeUnwrap();
      const enqueued = (await stagingOps.enqueueActorColumns!(context, target))._unsafeUnwrap();
      expect(enqueued.workerLane).toBe('staging');

      // Production enable call short-circuits on active staging work without overwriting workerLane.
      const reEnqueued = await axios.post(enablePath(), {});
      expect(reEnqueued.status).toBe(200);
      const prisma = app.get(PrismaService);
      expect(
        (await prisma.schemaOperation.findUniqueOrThrow({ where: { id: enqueued.id } })).workerLane
      ).toBe('staging');

      const due = new Date(0);
      await prisma.schemaOperation.update({ where: { id: enqueued.id }, data: { nextRunAt: due } });

      const prodContainer = await app.get(V2ContainerService).getContainerForBase(baseId);
      const prodRunner = prodContainer.resolve<SchemaOperationRunnerService>(
        v2CoreTokens.schemaOperationRunnerService
      );
      const prodClaim = (
        await prodRunner.claimNext(context, { workerId: 'production-lane-worker', now: due })
      )._unsafeUnwrap();
      expect(prodClaim).toEqual({ status: 'idle', reason: 'empty' });

      const stagingClaim = (
        await stagingRunner.claimNext(context, { workerId: 'staging-lane-worker', now: due })
      )._unsafeUnwrap();
      if (stagingClaim.status !== 'claimed') {
        throw new Error('Expected staging worker to claim its own operation');
      }
      expect(stagingClaim.operation.id).toBe(enqueued.id);
      expect(
        (await stagingRunner.runOperation(context, stagingClaim.operation))._unsafeUnwrap().status
      ).toBe('completed');
      expect((await axios.get(statusPath())).data).toMatchObject({
        actorStorageVersion: 1,
        state: 'ready',
        operation: { id: enqueued.id, status: 'ready' },
      });
    } finally {
      await disposeV2NodePgContainer(stagingContainer);
    }
  });

  it('adopts the production lane when re-enqueuing a dead staging-lane actor-columns operation', async () => {
    const { stagingContainer, stagingRouteKey } = await createStagingLaneContainer();
    try {
      const stagingOps = stagingContainer.resolve<ISchemaOperationRepository>(
        v2CoreTokens.schemaOperationRepository
      );
      const context: IExecutionContext = {
        operationAttribution: startOperationAttribution(),
        actorId: ActorId.create('system')._unsafeUnwrap(),
      };
      const target = (
        await stagingOps.getActorColumnsTarget!(context, baseId, table.id, stagingRouteKey)
      )._unsafeUnwrap();
      const enqueued = (await stagingOps.enqueueActorColumns!(context, target))._unsafeUnwrap();
      (
        await stagingOps.markDead(context, {
          selector: { id: enqueued.id },
          reason: 'simulated cross-lane terminal failure',
        })
      )._unsafeUnwrap();

      const retried = await axios.post(enablePath(), {});
      expect(retried.status).toBe(200);
      const prisma = app.get(PrismaService);
      const updated = await prisma.schemaOperation.findUniqueOrThrow({
        where: { id: enqueued.id },
      });
      expect(updated).toMatchObject({
        workerLane: 'production',
        status: 'pending',
        attempts: 0,
        lastError: null,
      });

      const prodClaim = await claimAcceptedOperation(enqueued.id, 'production-lane-worker');
      expect(
        (
          await prodClaim.runner.runOperation(prodClaim.context, prodClaim.operation)
        )._unsafeUnwrap().status
      ).toBe('completed');
      expect((await axios.get(statusPath())).data).toMatchObject({
        actorStorageVersion: 1,
        state: 'ready',
        operation: { id: enqueued.id, status: 'ready' },
      });
    } finally {
      await disposeV2NodePgContainer(stagingContainer);
    }
  });
});
