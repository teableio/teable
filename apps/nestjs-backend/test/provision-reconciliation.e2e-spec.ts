/* eslint-disable sonarjs/no-duplicate-string */
import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FieldType } from '@teable/core';
import { PrismaService, ProvisionState } from '@teable/db-main-prisma';
import { createTable as apiCreateTable } from '@teable/openapi';
import type { ITableFullVo } from '@teable/openapi';
import Knex from 'knex';
import type { Knex as KnexType } from 'knex';
import { DB_PROVIDER_SYMBOL } from '../src/db-provider/db.provider';
import type { IDbProvider } from '../src/db-provider/db.provider.interface';
import { DistributedLockService } from '../src/distributed-lock';
import { ProvisionAttemptService } from '../src/features/table-provision/provision-attempt.service';
import { TableProvisionReconciliationService } from '../src/features/table-provision/table-provision-reconciliation.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import {
  createBase,
  createSpace,
  initApp,
  permanentDeleteBase,
  permanentDeleteSpace,
} from './utils/init-app';

process.env.TABLE_PROVISION_RECONCILIATION_ENABLED = 'false';
process.env.TABLE_PROVISION_RECONCILIATION_CONFIRMATION_MS = '0';

const staleBeforeInterval = "now() - interval '2 hours'";
const owner = 'e2e-provision-reconciliation';

const splitDbTableName = (dbTableName: string) => {
  const [schema, table] = dbTableName.split('.');
  if (!schema || !table) throw new Error(`Invalid dbTableName: ${dbTableName}`);
  return { schema, table };
};

const quoteIdent = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

const alertLogs: Array<Record<string, unknown>> = [];
let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

const alertsFor = (resourceId: string) =>
  alertLogs.filter((entry) => entry.resourceId === resourceId);

beforeEach(() => {
  alertLogs.length = 0;
  warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
    if (typeof message !== 'string') return;
    try {
      const parsed = JSON.parse(message) as Record<string, unknown>;
      if (parsed?.event === 'provision.reconciliation.alert') alertLogs.push(parsed);
    } catch {
      // Not one of our structured alerts.
    }
  });
});

afterEach(() => {
  warnSpy?.mockRestore();
});

describe('Table provision reconciliation (e2e)', () => {
  let app: INestApplication;
  let metaPrisma: PrismaService;
  let dbProvider: IDbProvider;
  let dataDbClientManager: DataDbClientManager;
  let reconciliation: TableProvisionReconciliationService;
  let attemptService: ProvisionAttemptService;
  let secondReconciliation: TableProvisionReconciliationService;
  let dataKnex: KnexType;

  const baseId = globalThis.testConfig.baseId;
  const createdTableIds: string[] = [];
  let testBaseId: string | undefined;

  const createRealTable = async (name: string): Promise<ITableFullVo> => {
    const { data } = await apiCreateTable(testBaseId ?? baseId, {
      name,
      fields: [{ name: 'Name', type: FieldType.SingleLineText, isPrimary: true }],
      records: [],
    });
    createdTableIds.push(data.id);
    // This suite models v1 provisioning: drop the v2 operation the API may have
    // recorded so the reconciler sees a table no schema-operation runner owns.
    await metaPrisma.schemaOperation.deleteMany({ where: { tableId: data.id } });
    return data;
  };

  const markStalePending = async (tableId: string) => {
    await metaPrisma.$executeRawUnsafe(
      `UPDATE "table_meta" SET "provision_state" = 'pending', "last_modified_time" = ${staleBeforeInterval} WHERE id = $1`,
      tableId
    );
  };

  const recordStaleAttempt = async (tableId: string, startedAt = staleBeforeInterval) => {
    await metaPrisma.$executeRawUnsafe(
      `INSERT INTO "provision_attempt" ("resource_type", "resource_id", "base_id", "attempt_id", "owner", "started_time", "heartbeat_time")
       VALUES ('table', $1, $2, $3, $4, ${startedAt}, ${startedAt})
       ON CONFLICT ("resource_type", "resource_id") DO UPDATE SET "attempt_id" = EXCLUDED."attempt_id", "started_time" = EXCLUDED."started_time", "heartbeat_time" = EXCLUDED."heartbeat_time"`,
      tableId,
      testBaseId ?? baseId,
      `attempt-${tableId}-${Date.now()}`,
      owner
    );
  };

  const provisionState = async (tableId: string) =>
    (
      await metaPrisma.tableMeta.findUniqueOrThrow({
        where: { id: tableId },
        select: { provisionState: true },
      })
    ).provisionState;

  const attemptCount = async (tableId: string) =>
    metaPrisma.provisionAttempt.count({
      where: { resourceType: 'table', resourceId: tableId },
    });

  beforeAll(async () => {
    const appCtx = await initApp();
    app = appCtx.app;
    metaPrisma = app.get(PrismaService);
    dbProvider = app.get<IDbProvider>(DB_PROVIDER_SYMBOL);
    dataDbClientManager = app.get(DataDbClientManager);
    reconciliation = app.get(TableProvisionReconciliationService);
    attemptService = app.get(ProvisionAttemptService);
    // A second instance stands in for another pod: the Redis lock serializes
    // them, and the generation claim must keep the flip single even if it does not.
    secondReconciliation = new TableProvisionReconciliationService(
      app.get(PrismaService),
      app.get(DataDbClientManager),
      app.get<DistributedLockService>(DistributedLockService),
      app.get(ProvisionAttemptService),
      app.get(ConfigService)
    );
    dataKnex = await dataDbClientManager.dataKnexForBase(baseId);

    const base = await metaPrisma.base.findUniqueOrThrow({
      where: { id: baseId },
      select: { spaceId: true, name: true },
    });
    const created = await createBase({
      spaceId: base.spaceId,
      name: `T8842 reconciliation ${Date.now()}`,
    });
    testBaseId = created.id;
  }, 120_000);

  afterAll(async () => {
    for (const tableId of createdTableIds) {
      await metaPrisma.provisionAttempt.deleteMany({ where: { resourceId: tableId } });
    }
    await metaPrisma.tableMeta.updateMany({
      where: { id: { in: createdTableIds } },
      data: { provisionState: ProvisionState.ready },
    });
    if (testBaseId) {
      await permanentDeleteBase(testBaseId).catch(() => undefined);
    }
    await dataKnex?.destroy().catch(() => undefined);
    await app?.close();
  }, 120_000);

  it('alerts on a dead attempt with missing storage and never writes its state', async () => {
    const table = await createRealTable('T8842 missing storage');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);

    await reconciliation.runOnce();
    expect(alertsFor(table.id).map((entry) => entry.decision)).toEqual([
      'alert_termination_unconfirmed',
    ]);
    await reconciliation.runOnce();
    expect(alertsFor(table.id).map((entry) => entry.decision)).toEqual([
      'alert_termination_unconfirmed',
      'alert_termination_observed',
    ]);

    // Alert-only: the row stays pending and keeps its attempt as evidence.
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
    await expect(attemptCount(table.id)).resolves.toBe(1);

    // The cooldown suppresses the duplicate warning.
    await reconciliation.runOnce();
    expect(alertsFor(table.id)).toHaveLength(2);
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
  });

  it('is idempotent under two concurrent rounds', async () => {
    const table = await createRealTable('T8842 concurrent');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);

    const [first, second] = await Promise.all([
      reconciliation.runOnce(),
      secondReconciliation.runOnce(),
    ]);
    // The Redis lock lets one contender skip the sweep; either outcome is fine.
    expect([first, second].some(Boolean)).toBe(true);
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);

    // Later rounds keep alerting and still never write the state.
    await reconciliation.runOnce();
    await reconciliation.runOnce();
    expect(alertsFor(table.id).map((entry) => entry.decision)).toContain(
      'alert_termination_observed'
    );
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
    await expect(attemptCount(table.id)).resolves.toBe(1);
  });

  it('does not alert a likely orphan while the creating DDL is still in flight', async () => {
    const table = await createRealTable('T8842 in flight ddl');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);

    // The first inert round records the generation; the next would otherwise
    // be allowed to report it as a likely orphan.
    await reconciliation.runOnce();
    expect(alertsFor(table.id).map((entry) => entry.decision)).toEqual([
      'alert_termination_unconfirmed',
    ]);

    const { schema, table: physicalName } = splitDbTableName(table.dbTableName);
    const inFlightDdl = await dataKnex.transaction();
    try {
      await inFlightDdl.raw(
        `CREATE TABLE ${quoteIdent(schema)}.${quoteIdent(physicalName)} (__id text)`
      );
      // The DDL is uncommitted: other connections see no storage, but the
      // routed database still shows the statement on this session, so a round
      // that already has the inert confirmation must still refuse to flip.
      await reconciliation.runOnce();
      expect(alertsFor(table.id).map((entry) => entry.decision)).toContain('alert_writer_activity');
      await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
      await expect(attemptCount(table.id)).resolves.toBe(1);
    } finally {
      await inFlightDdl.rollback();
    }

    // Detecting live DDL invalidates the earlier inert observation: the next
    // quiet rounds only rebuild it, and the state still never changes.
    await reconciliation.runOnce();
    await reconciliation.runOnce();
    await reconciliation.runOnce();
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
  });

  it("treats a paused writer's expired lease as lost before any DDL", async () => {
    const table = await createRealTable('T8842 paused writer');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);
    const attempt = await metaPrisma.provisionAttempt.findUniqueOrThrow({
      // eslint-disable-next-line teable/naming-convention -- Prisma composite-key name
      where: { resourceType_resourceId: { resourceType: 'table', resourceId: table.id } },
    });

    // The paused writer's own pre-DDL check refuses before the flip: its lease
    // stopped being renewed for longer than the lease.
    await expect(attemptService.assertLease('table', table.id, attempt.attemptId)).resolves.toBe(
      false
    );

    await reconciliation.runOnce();
    await reconciliation.runOnce();
    expect(alertsFor(table.id).map((entry) => entry.decision)).toContain(
      'alert_termination_observed'
    );
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
    await expect(attemptCount(table.id)).resolves.toBe(1);

    // Alert-only means the attempt is never claimed away; the resume check keeps
    // reporting the expired lease.
    await expect(attemptService.assertLease('table', table.id, attempt.attemptId)).resolves.toBe(
      false
    );
  });

  it('keeps a writer whose lease is fresh from being alerted as an orphan', async () => {
    const table = await createRealTable('T8842 fresh lease');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await metaPrisma.$executeRawUnsafe(
      `INSERT INTO "provision_attempt" ("resource_type", "resource_id", "base_id", "attempt_id", "owner", "started_time", "heartbeat_time")
       VALUES ('table', $1, $2, $3, $4, ${staleBeforeInterval}, now())`,
      table.id,
      testBaseId ?? baseId,
      `attempt-${table.id}`,
      owner
    );

    await reconciliation.runOnce();
    await reconciliation.runOnce();
    expect(alertsFor(table.id)).toHaveLength(0);
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);

    await expect(
      attemptService.assertLease('table', table.id, `attempt-${table.id}`)
    ).resolves.toBe(true);
  });

  it('alerts and leaves pending when physical storage still exists', async () => {
    const table = await createRealTable('T8842 storage present');
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);

    await reconciliation.runOnce();

    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
    await expect(attemptCount(table.id)).resolves.toBe(1);
  });

  it('never rewrites a stock pending row without an attempt', async () => {
    const table = await createRealTable('T8842 stock pending');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);

    await reconciliation.runOnce();

    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
  });

  it('leaves a row owned by an in-flight schema operation to the v2 runner', async () => {
    const table = await createRealTable('T8842 v2 owned');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await markStalePending(table.id);
    await recordStaleAttempt(table.id);
    await metaPrisma.schemaOperation.create({
      data: {
        id: `so${table.id}`,
        type: 'table.create',
        status: 'running',
        phase: 'execute',
        resourceType: 'table',
        resourceId: table.id,
        tableId: table.id,
        baseId: testBaseId ?? baseId,
        idempotencyKey: `e2e-${table.id}`,
        createdBy: 'system',
      },
    });

    await reconciliation.runOnce();
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
    await expect(attemptCount(table.id)).resolves.toBe(1);
  });

  it('treats a row touched inside the staleness window as live even with an old attempt', async () => {
    const table = await createRealTable('T8842 touched');
    await dataKnex.raw(dbProvider.dropTable(table.dbTableName));
    await metaPrisma.tableMeta.update({
      where: { id: table.id },
      data: { provisionState: ProvisionState.pending },
    });
    await recordStaleAttempt(table.id);

    await reconciliation.runOnce();
    await expect(provisionState(table.id)).resolves.toBe(ProvisionState.pending);
  });
});

const byodbDataDatabaseUrl = process.env.BYODB_E2E_DATA_DATABASE_URL;
const metaDatabaseUrl =
  process.env.PRISMA_META_DATABASE_URL ??
  process.env.PRISMA_DATABASE_URL ??
  process.env.DATABASE_URL;

const databaseIdentity = (url?: string) => {
  if (!url) return undefined;
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
};

const hasIndependentByodb =
  databaseIdentity(metaDatabaseUrl) != null &&
  databaseIdentity(byodbDataDatabaseUrl) != null &&
  databaseIdentity(metaDatabaseUrl) !== databaseIdentity(byodbDataDatabaseUrl);

const describeByodbRouting = hasIndependentByodb ? describe : describe.skip;

describeByodbRouting('Table provision reconciliation BYODB routing (e2e)', () => {
  let app: INestApplication;
  let metaPrisma: PrismaService;
  let reconciliation: TableProvisionReconciliationService;
  let metaKnex: KnexType;
  let byodbKnex: KnexType;
  let spaceId: string | undefined;
  let baseId: string | undefined;
  const tableIds: string[] = [];
  const internalSchema = `t8842_reconcile_e2e_${Date.now().toString(36)}`;

  const insertPendingTable = async (name: string) => {
    const id = `tbl${Math.random().toString(36).slice(2, 18)}`;
    await metaPrisma.tableMeta.create({
      data: {
        id,
        baseId: baseId!,
        name,
        dbTableName: `${baseId}.${id}`,
        version: 1,
        order: 0,
        createdBy: 'system',
        provisionState: ProvisionState.pending,
        actorStorageVersion: 0,
      },
    });
    await metaPrisma.$executeRawUnsafe(
      `UPDATE "table_meta" SET "last_modified_time" = now() - interval '2 hours' WHERE id = $1`,
      id
    );
    tableIds.push(id);
    return id;
  };

  const recordAttempt = async (id: string) => {
    await metaPrisma.$executeRawUnsafe(
      `INSERT INTO "provision_attempt" ("resource_type", "resource_id", "base_id", "attempt_id", "owner", "started_time", "heartbeat_time")
       VALUES ('table', $1, $2, $3, $4, now() - interval '2 hours', now() - interval '2 hours')`,
      id,
      baseId!,
      `attempt-${id}`,
      'e2e-byodb-routing'
    );
  };

  beforeAll(async () => {
    metaKnex = Knex({ client: 'pg', connection: metaDatabaseUrl });
    byodbKnex = Knex({ client: 'pg', connection: byodbDataDatabaseUrl });

    const appCtx = await initApp();
    app = appCtx.app;
    metaPrisma = app.get(PrismaService);
    reconciliation = app.get(TableProvisionReconciliationService);

    const space = await createSpace({
      name: 'T8842 reconciliation BYODB',
      dataDb: {
        mode: 'byodb',
        url: byodbDataDatabaseUrl!,
        targetMode: 'initialize-empty',
        internalSchema,
      },
    });
    spaceId = space.id;
    const base = await createBase({ spaceId: space.id, name: 'T8842 reconciliation BYODB base' });
    baseId = base.id;
  }, 120_000);

  afterAll(async () => {
    if (baseId) {
      for (const id of tableIds) {
        await metaPrisma.provisionAttempt.deleteMany({ where: { resourceId: id } });
      }
      await metaPrisma.tableMeta.updateMany({
        where: { id: { in: tableIds } },
        data: { provisionState: ProvisionState.ready },
      });
      await metaPrisma.tableMeta.deleteMany({ where: { id: { in: tableIds } } });
    }
    await byodbKnex
      ?.raw(`DROP SCHEMA IF EXISTS ${quoteIdent(baseId ?? 'none')} CASCADE`)
      .catch(() => undefined);
    await metaKnex
      ?.raw(`DROP SCHEMA IF EXISTS ${quoteIdent(baseId ?? 'none')} CASCADE`)
      .catch(() => undefined);
    await byodbKnex
      ?.raw(`DROP SCHEMA IF EXISTS ${quoteIdent(internalSchema)} CASCADE`)
      .catch(() => undefined);
    if (baseId) await permanentDeleteBase(baseId).catch(() => undefined);
    if (spaceId) await permanentDeleteSpace(spaceId).catch(() => undefined);
    await byodbKnex?.destroy().catch(() => undefined);
    await metaKnex?.destroy().catch(() => undefined);
    await app?.close();
  }, 120_000);

  it('judges storage in the bound database, not the metadata database', async () => {
    // Exists on the metadata DB only: a meta-DB probe would call this present.
    const metaOnly = await insertPendingTable('T8842 only on meta');
    await recordAttempt(metaOnly);
    const metaOnlyName = splitDbTableName(`${baseId}.${metaOnly}`);
    // The base schema is provisioned only on the bound BYODB database; this
    // decoy environment is deliberately metadata-only.
    await metaKnex.raw(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(metaOnlyName.schema)}`);
    await metaKnex.raw(
      `CREATE TABLE IF NOT EXISTS ${quoteIdent(metaOnlyName.schema)}.${quoteIdent(metaOnlyName.table)} (__id text)`
    );

    // Exists on the bound BYODB database only.
    const byodbPresent = await insertPendingTable('T8842 present on byodb');
    await recordAttempt(byodbPresent);
    const byodbName = splitDbTableName(`${baseId}.${byodbPresent}`);
    await byodbKnex.raw(
      `CREATE TABLE IF NOT EXISTS ${quoteIdent(byodbName.schema)}.${quoteIdent(byodbName.table)} (__id text)`
    );

    await reconciliation.runOnce();
    await reconciliation.runOnce();

    // The metadata-only decoy is missing on the routed database, so it is a
    // likely orphan; the bound-database row is present and only alerted on.
    expect(alertsFor(metaOnly).map((entry) => entry.decision)).toContain(
      'alert_termination_observed'
    );
    expect(alertsFor(byodbPresent).map((entry) => entry.decision)).toContain(
      'alert_storage_present'
    );

    // Alert-only: neither row is rewritten, whatever the probe saw.
    await expect(
      metaPrisma.tableMeta.findUniqueOrThrow({
        where: { id: metaOnly },
        select: { provisionState: true },
      })
    ).resolves.toEqual({ provisionState: ProvisionState.pending });
    await expect(
      metaPrisma.tableMeta.findUniqueOrThrow({
        where: { id: byodbPresent },
        select: { provisionState: true },
      })
    ).resolves.toEqual({ provisionState: ProvisionState.pending });
  });
});
