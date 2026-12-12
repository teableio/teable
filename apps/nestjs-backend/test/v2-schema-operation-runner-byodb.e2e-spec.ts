/* eslint-disable sonarjs/no-duplicate-string */
import { setTimeout as delay } from 'node:timers/promises';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType } from '@teable/core';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import {
  createTable as apiCreateTable,
  getBaseNodeList,
  getRowCount,
  getTableList,
} from '@teable/openapi';
import {
  ActorId,
  ImportCsvCommand,
  domainError,
  err,
  createEventDispatchScope,
  v2CoreTokens,
  type ICommandBus,
  type ITableRepository,
  startOperationAttribution,
} from '@teable/v2-core';
import {
  v2RecordRepositoryPostgresTokens,
  type DomainEventOutboxWorker,
} from '@teable/v2-adapter-table-repository-postgres';
import type { Queue } from 'bullmq';
import Knex from 'knex';
import type { Knex as KnexType } from 'knex';
import { DB_PROVIDER_SYMBOL } from '../src/db-provider/db.provider';
import type { IDbProvider } from '../src/db-provider/db.provider.interface';
import { DOMAIN_EVENT_OUTBOX_WAKEUP_QUEUE } from '../src/features/v2/domain-event-outbox-trigger/constants';
import { DomainEventOutboxRelayService } from '../src/features/v2/domain-event-outbox-trigger/domain-event-outbox-relay.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import {
  importPublicationAudit,
  V2ImportReceiptProjection,
} from '../src/features/v2/v2-import-receipt.service';
import { V2ContainerService } from '../src/features/v2/v2-container.service';
import {
  createBase,
  createSpace,
  getRecords,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
} from './utils/init-app';

process.env.V2_TABLE_PROVISION_READY_WAIT_MS = '50';
process.env.V2_SCHEMA_OPERATION_RUNNER_POLL_INTERVAL_MS = '50';
process.env.V2_SCHEMA_OPERATION_RUNNER_MAX_BATCH = '5';

const databaseIdentity = (url?: string) => {
  if (!url) {
    return undefined;
  }

  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
};

const metaDatabaseUrl =
  process.env.PRISMA_META_DATABASE_URL ??
  process.env.PRISMA_DATABASE_URL ??
  process.env.DATABASE_URL;
const byodbDataDatabaseUrl = process.env.BYODB_E2E_DATA_DATABASE_URL;
const isIndependentByodbDataDb =
  databaseIdentity(metaDatabaseUrl) != null &&
  databaseIdentity(byodbDataDatabaseUrl) != null &&
  databaseIdentity(metaDatabaseUrl) !== databaseIdentity(byodbDataDatabaseUrl);
const isForceV2 = process.env.FORCE_V2_ALL === 'true';
const describeByodbRunner = isForceV2 && isIndependentByodbDataDb ? describe : describe.skip;

const tableExists = async (client: KnexType, dbTableName: string) => {
  const [schemaName, tableName] = dbTableName.split('.');
  const rows = await client.raw(
    `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = ?
          AND table_name = ?
      ) AS "exists"
    `,
    [schemaName, tableName]
  );

  return Boolean(rows.rows[0]?.exists);
};

const safeDropSchema = async (client: KnexType, schema?: string) => {
  if (!schema) {
    return;
  }

  await client
    .raw(`DROP SCHEMA IF EXISTS "${schema.replace(/"/g, '""')}" CASCADE`)
    .catch(() => undefined);
};

describeByodbRunner('V2 schema operation runner BYODB routing (e2e)', () => {
  let app: INestApplication;
  let metaPrisma: PrismaService;
  let dbProvider: IDbProvider;
  let metaDb: KnexType;
  let byodbDb: KnexType;
  let spaceId: string | undefined;
  let baseId: string | undefined;
  const internalSchema = `byodb_runner_e2e_${Date.now().toString(36)}`;

  beforeAll(async () => {
    metaDb = Knex({ client: 'pg', connection: metaDatabaseUrl });
    byodbDb = Knex({ client: 'pg', connection: byodbDataDatabaseUrl });

    const appCtx = await initApp();
    app = appCtx.app;
    metaPrisma = app.get(PrismaService);
    dbProvider = app.get<IDbProvider>(DB_PROVIDER_SYMBOL);
    const space = await createSpace({
      name: 'BYODB runner e2e',
      dataDb: {
        mode: 'byodb',
        url: byodbDataDatabaseUrl!,
        targetMode: 'initialize-empty',
        internalSchema,
      },
    });
    spaceId = space.id;

    const base = await createBase({ spaceId: space.id, name: 'BYODB runner base' });
    baseId = base.id;
  }, 60_000);

  afterAll(async () => {
    if (baseId) {
      await permanentDeleteBase(baseId).catch(() => undefined);
    }
    if (spaceId) {
      await permanentDeleteSpace(spaceId).catch(() => undefined);
    }

    // A misrouted repair lands on the meta DB; clean both sides either way.
    await safeDropSchema(byodbDb, baseId);
    await safeDropSchema(metaDb, baseId);
    await safeDropSchema(byodbDb, internalSchema);
    await safeDropSchema(metaDb, internalSchema);

    await byodbDb?.destroy().catch(() => undefined);
    await metaDb?.destroy().catch(() => undefined);
    await app?.close();
  }, 60_000);

  const waitForRecoveredTable = async (
    table: { id: string; dbTableName: string },
    timeoutMs = 8_000
  ) => {
    const startedAt = Date.now();
    let lastStatus: unknown;
    let lastProvisionState: unknown;
    let lastTableExists = false;

    do {
      const [operation, tableMeta, exists] = await Promise.all([
        metaPrisma.schemaOperation.findFirst({
          where: { tableId: table.id, type: 'table.create' },
          orderBy: { createdTime: 'desc' },
        }),
        metaPrisma.tableMeta.findUnique({
          where: { id: table.id },
          select: { provisionState: true },
        }),
        tableExists(byodbDb, table.dbTableName),
      ]);

      lastStatus = operation?.status;
      lastProvisionState = tableMeta?.provisionState;
      lastTableExists = exists;

      if (operation?.status === 'ready' && tableMeta?.provisionState === 'ready' && exists) {
        return operation;
      }

      await delay(100);
    } while (Date.now() - startedAt < timeoutMs);

    throw new Error(
      `Timed out waiting for BYODB schema operation recovery: status=${String(
        lastStatus
      )}, provisionState=${String(lastProvisionState)}, tableExistsOnByodb=${String(
        lastTableExists
      )}`
    );
  };

  it('repairs a failed table create on the bound BYODB data DB, not the meta DB', async () => {
    const createRes = await apiCreateTable(baseId!, {
      name: 'BYODB runner recovery',
      fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
      records: [],
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers['x-teable-v2']).toBe('true');

    const table = createRes.data;

    // The synchronous create path already routes to the bound data DB.
    await expect(tableExists(byodbDb, table.dbTableName)).resolves.toBe(true);
    await expect(tableExists(metaDb, table.dbTableName)).resolves.toBe(false);

    const operation = await metaPrisma.schemaOperation.findFirstOrThrow({
      where: { tableId: table.id, type: 'table.create' },
      orderBy: { createdTime: 'desc' },
    });
    expect(operation.status).toBe('ready');

    // Simulate the production failure: metadata committed, then the data
    // transaction that creates the physical table on the bound BYODB database
    // failed, leaving the schema operation in error for the runner to repair.
    await byodbDb.raw(dbProvider.dropTable(table.dbTableName));
    await expect(tableExists(byodbDb, table.dbTableName)).resolves.toBe(false);

    await metaPrisma.tableMeta.update({
      where: { id: table.id },
      data: { provisionState: ProvisionState.error },
    });
    await metaPrisma.schemaOperation.update({
      where: { idempotencyKey: operation.idempotencyKey },
      data: {
        status: 'error',
        phase: 'error',
        payload: { tableId: table.id, recordCount: 0 },
        attempts: 1,
        maxAttempts: 8,
        nextRunAt: new Date(Date.now() - 1_000),
        lockedAt: null,
        lockedBy: null,
        lastError: 'e2e simulated BYODB data schema loss',
      },
    });

    const repairedOperation = await waitForRecoveredTable(table);
    expect(repairedOperation.result).toMatchObject({
      repaired: 'table_schema',
      tableIds: [table.id],
    });

    const primaryField = table.fields.find((field) => field.name === 'Name');
    expect(primaryField?.dbFieldName).toBeTruthy();
    const columns = await byodbDb
      .raw(dbProvider.columnInfo(table.dbTableName))
      .then((result) => result.rows.map((row: { name: string }) => row.name));
    expect(columns).toContain(primaryField!.dbFieldName);

    // The repair must not leak the physical table into the meta DB.
    await expect(tableExists(metaDb, table.dbTableName)).resolves.toBe(false);
  });

  it('recovers a committed 20,000-key import from its durable receipt after the writer is interrupted and consumers restart (T8768/Y5443)', async () => {
    const container = await app.get(V2ContainerService).getContainerForBase(baseId!);
    const repository = container.resolve<ITableRepository>(v2CoreTokens.tableRepository);
    const bus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const normal = repository.setProvisionState!.bind(repository);
    const name = 'Recover completed 20k CSV';
    const keys = Array.from(
      { length: 20_000 },
      (_, index) => `key-${index.toString().padStart(5, '0')}`
    );
    const injected = vi
      .spyOn(repository, 'setProvisionState')
      .mockImplementation((ctx, table, state, op) =>
        table.name().toString() === name && state === 'ready'
          ? Promise.resolve(err(domainError.infrastructure({ message: 'publication interrupted' })))
          : normal(ctx, table, state, op)
      );
    const routes = app.get(DataDbClientManager);
    const route = vi.spyOn(routes, 'dataPrismaForBasePreviewReadOnly').mockResolvedValue(null);
    // Pause every automatic consumer so only the restart scan below can settle
    // the receipt the interrupted writer left behind.
    const relay = app.get(DomainEventOutboxRelayService);
    const wakeupQueue = app.get<Queue>(getQueueToken(DOMAIN_EVENT_OUTBOX_WAKEUP_QUEUE));
    relay.onModuleDestroy();
    try {
      await wakeupQueue.pause();
      // The writer commits all 20,000 rows and the completion receipt, then dies
      // before it can publish. The original Case observed the pending table here.
      const command = ImportCsvCommand.createFromString({
        baseId: baseId!,
        tableName: name,
        csvData: `Key\n${keys.join('\n')}`,
      })._unsafeUnwrap();
      const result = await bus.execute(
        {
          operationAttribution: startOperationAttribution(),
          actorId: ActorId.create(globalThis.testConfig.userId)._unsafeUnwrap(),
        },
        command
      );
      expect(result._unsafeUnwrapErr().details).toMatchObject({ committed: true });
      const pending = await metaPrisma.tableMeta.findFirstOrThrow({ where: { baseId, name } });
      expect(pending.provisionState).toBe(ProvisionState.pending);
      expect(await metaPrisma.tableMeta.count({ where: { baseId, name } })).toBe(1);
      expect((await getTableList(baseId!)).data.map(({ id }) => id)).not.toContain(pending.id);
      expect(
        (await getBaseNodeList(baseId!)).data.filter((node) => node.resourceId === pending.id)
      ).toHaveLength(0);
      // The original Case read records from the pending table and received 503.
      await expect(
        getRecords(pending.id, { fieldKeyType: FieldKeyType.Id, take: 1 })
      ).rejects.toMatchObject({
        status: 503,
        data: { domainCode: 'table.provision_pending' },
      });
      const receipt = await byodbDb
        .withSchema(internalSchema)
        .table('domain_event_outbox')
        .where({ table_id: pending.id, message_name: 'table.import.completed.v1' })
        .first('id', 'payload');
      const projection = container.resolve(V2ImportReceiptProjection);
      const delivery = {
        eventId: receipt.id as string,
        actorId: globalThis.testConfig.userId,
        occurredAt: new Date(),
        deliveryId: 'probe',
        consumerId: 'table.import.publish.v1',
        consumerGeneration: 1,
        catalogGeneration: 1,
        replayGeneration: 0,
        invocationAttempt: 1,
        leaseSignal: new AbortController().signal,
        dispatchScope: createEventDispatchScope(),
      };
      // While the interrupted writer's route is unavailable nothing publishes.
      expect((await projection.handle(delivery, receipt.payload))._unsafeUnwrapErr()).toMatchObject(
        {
          code: 'import.route_unavailable',
          retryability: 'deferred',
        }
      );
      route.mockRejectedValueOnce(new Error('Data connection temporarily unavailable'));
      expect(
        (await projection.handle(delivery, receipt.payload))._unsafeUnwrapErr().retryability
      ).toBe('deferred');
      // A missing receipt can only be established on a readable route. The
      // positive fixture still publishes only through the durable consumer.
      route.mockRestore();
      // This second table has no data-side completion event and must stay hidden.
      const unconfirmed = (await apiCreateTable(baseId!, { name: 'Unconfirmed CSV', records: [] }))
        .data;
      const otherReceipt = crypto.randomUUID();
      await metaPrisma.$tx(async (tx) => {
        await tx.tableMeta.update({
          where: { id: unconfirmed.id },
          data: { provisionState: 'pending', actorStorageVersion: 0 },
        });
        await tx.schemaOperation.create({
          data: {
            id: crypto.randomUUID(),
            type: 'table.import',
            status: 'pending',
            phase: 'pending',
            resourceType: 'table',
            resourceId: unconfirmed.id,
            tableId: unconfirmed.id,
            baseId,
            createdBy: delivery.actorId,
            idempotencyKey: `table.import:${otherReceipt}`,
            payload: { receiptId: otherReceipt, durableSource: false, source: 'csv' },
          },
        });
      });
      const other = { baseId: baseId!, tableId: unconfirmed.id, receiptId: otherReceipt };
      for (const [ctx, payload] of [
        [{ ...delivery, eventId: 'absent' }, other],
        [delivery, other],
        [delivery, { ...other, receiptId: receipt.payload.receiptId }],
      ] as const) {
        expect((await projection.handle(ctx, payload))._unsafeUnwrap().kind).toBe('noop');
      }
      expect((await getTableList(baseId!)).data.map(({ id }) => id)).not.toContain(unconfirmed.id);
      await getBaseNodeList(baseId!); // Populate the directory cache before publishing.
      // The writer is gone. A restarted process has no writer state: it can only
      // read the durable receipt. No automatic consumer is left to claim it.
      const worker = container.resolve<DomainEventOutboxWorker>(
        v2RecordRepositoryPostgresTokens.domainEventOutboxWorker
      );
      await vi.waitFor(
        async () => {
          (await worker.pollOnce())._unsafeUnwrap();
          const state = await metaPrisma.tableMeta.findUniqueOrThrow({ where: { id: pending.id } });
          expect(state).toMatchObject({ provisionState: 'ready', actorStorageVersion: 1 });
          const deliveries = await byodbDb
            .withSchema(internalSchema)
            .table('domain_event_delivery')
            .where({ event_id: receipt.id })
            .select('status');
          expect(deliveries.length).toBeGreaterThan(0);
          for (const entry of deliveries) {
            expect(entry.status).toBe('succeeded');
          }
        },
        { timeout: 30_000 }
      );
      // A second restart scan and an explicit redelivery stay convergent.
      (await worker.pollOnce())._unsafeUnwrap();
      expect((await projection.handle(delivery, receipt.payload))._unsafeUnwrap().kind).toBe(
        'applied'
      );
      const table = await metaPrisma.tableMeta.findUniqueOrThrow({ where: { id: pending.id } });
      expect(table.provisionState).toBe(ProvisionState.ready);
      expect(await metaPrisma.tableMeta.count({ where: { baseId, name } })).toBe(1);
      const [schemaName, physicalTable] = table.dbTableName.split('.');
      const primary = await metaPrisma.field.findFirstOrThrow({
        where: { tableId: table.id, isPrimary: true },
      });
      const counted = await byodbDb.raw(
        `SELECT COUNT(*)::int AS total, COUNT(DISTINCT "${primary.dbFieldName}"::text)::int AS distinct FROM "${schemaName}"."${physicalTable}"`
      );
      expect(counted.rows[0]).toEqual({ total: 20_000, distinct: 20_000 });
      const storedKeys = (await byodbDb.raw(
        `SELECT "${primary.dbFieldName}"::text AS value FROM "${schemaName}"."${physicalTable}"`
      )) as { rows: Array<{ value: string }> };
      expect(storedKeys.rows.map((row) => row.value).sort()).toEqual([...keys].sort());
      const listed = (await getTableList(baseId!)).data.filter((entry) => entry.id === table.id);
      expect(listed).toHaveLength(1);
      const nodes = (await getBaseNodeList(baseId!)).data.filter(
        (node) => node.resourceId === table.id
      );
      expect(nodes).toHaveLength(1);
      const { records } = await getRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        take: 100,
      });
      expect(records).toHaveLength(100);
      expect(new Set(records.map((row) => row.fields[primary.id])).size).toBe(100);
      expect((await getRowCount(table.id)).data.rowCount).toBe(20_000);
      if (container.isRegistered(importPublicationAudit, true)) {
        const audit = await metaDb('audit_log')
          .select('user_id', 'event_id')
          .where({ action: 'table.create', resource_id: table.id });
        expect(audit).toEqual([{ user_id: globalThis.testConfig.userId, event_id: receipt.id }]);
      }
      expect(
        await metaPrisma.schemaOperation.findMany({
          where: { tableId: table.id, type: 'table.import' },
          select: { status: true },
        })
      ).toEqual([{ status: 'ready' }]);
      const deliveries = await byodbDb
        .withSchema(internalSchema)
        .table('domain_event_delivery')
        .where({ event_id: receipt.id })
        .select('consumer_id', 'status');
      expect(deliveries.length).toBeGreaterThanOrEqual(1);
      for (const entry of deliveries) {
        expect(entry.status).toBe('succeeded');
      }
      expect(deliveries.filter((entry) => entry.consumer_id === 'table.import.publish.v1')).toEqual(
        [{ consumer_id: 'table.import.publish.v1', status: 'succeeded' }]
      );
      const completion = await byodbDb
        .withSchema(internalSchema)
        .table('domain_event_outbox')
        .where({ table_id: table.id, message_name: 'table.import.completed.v1' })
        .select('id', 'settled');
      expect(completion).toEqual([{ id: receipt.id, settled: 'succeeded' }]);
    } finally {
      route.mockRestore();
      injected.mockRestore();
      try {
        await wakeupQueue.resume();
      } finally {
        relay.onModuleInit();
      }
    }
  }, 180_000);
});
