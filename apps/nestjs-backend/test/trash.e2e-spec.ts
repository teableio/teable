/* eslint-disable sonarjs/no-duplicate-string */
import net from 'node:net';
import type { INestApplication } from '@nestjs/common';
import {
  FieldType,
  generateBaseId,
  generateDashboardId,
  Relationship,
  ViewType,
} from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITrashItemVo } from '@teable/openapi';
import {
  axios,
  BASE_SHARE_ID_HEADER,
  BaseNodeResourceType,
  CREATE_RECORD,
  createBaseShare,
  enableShareView,
  GET_BASE_SHARE,
  shareViewFormSubmit,
  updateBaseShare,
  urlBuilder,
  createBaseNode,
  deleteBaseNode,
  deleteTrash,
  getTrash,
  getTrashItems,
  LastVisitResourceType,
  permanentDeleteBaseNode,
  PinType,
  PluginPosition,
  ShortLinkType,
  resetTrashItems,
  restoreTrash,
  TrashType,
  SettingKey,
  trashVoSchema,
} from '@teable/openapi';
import { vi } from 'vitest';
import type { ITrashConfig } from '../src/configs/trash.config';
import { trashConfig } from '../src/configs/trash.config';
import { EventEmitterService } from '../src/event-emitter/event-emitter.service';
import { Events } from '../src/event-emitter/events';
import { BaseService } from '../src/features/base/base.service';
import { DataDbHealthService } from '../src/features/space/data-db-health.service';
import { encryptDataDbUrl } from '../src/features/space/data-db-url-secret';
import { SpaceService } from '../src/features/space/space.service';
import { TrustedRetentionContextService } from '../src/features/table-lifecycle/trusted-retention-context.service';
import { TrashService } from '../src/features/trash/trash.service';
import { DataDbClientManager } from '../src/global/data-db-client-manager.service';
import { createNewUserAxios } from './utils/axios-instance/new-user';
import { createAwaitWithEvent } from './utils/event-promise';
import { verifyFieldlessRestore } from './utils/fieldless-restore';
import { verifyFieldlessPurge, verifyTrashedBaseReference } from './utils/fieldless-table-trash';
import { getError } from './utils/get-error';
import {
  initApp,
  createSpace,
  createBase,
  permanentDeleteBase,
  permanentDeleteSpace,
  deleteSpace,
  deleteBase,
  deleteTable,
  createTable,
  createField,
  createView,
} from './utils/init-app';

const isForceV2 = process.env.FORCE_V2_ALL === 'true';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForBaseTrashItems = async (baseId: string, expectedCount = 1, maxRetries = 100) => {
  for (let i = 0; i < maxRetries; i++) {
    const result = await getTrashItems({ resourceId: baseId, resourceType: TrashType.Base });
    if (result.data.trashItems.length >= expectedCount) {
      return result;
    }
    await sleep(100);
  }

  return await getTrashItems({ resourceId: baseId, resourceType: TrashType.Base });
};

const buildPostgresErrorResponse = (message: string) => {
  const fields = [
    Buffer.from('SFATAL\0'),
    Buffer.from('CXX000\0'),
    Buffer.from(`M${message}\0`),
    Buffer.from('\0'),
  ];
  const payload = Buffer.concat(fields);
  const response = Buffer.alloc(5 + payload.length);
  response[0] = 'E'.charCodeAt(0);
  response.writeInt32BE(4 + payload.length, 1);
  payload.copy(response, 5);
  return response;
};

const SSL_REQUEST_CODE = 80877103;

/**
 * A Supavisor pooler whose Supabase project has been deleted: every login is
 * rejected with "(ENOTFOUND) tenant/user postgres.<ref> not found".
 */
const createDeadSupavisor = async (
  tenantRef: string,
  message = `(ENOTFOUND) tenant/user postgres.${tenantRef} not found`
) => {
  const sockets = new Set<net.Socket>();
  let rejectedLogins = 0;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      if (chunk.length === 8 && chunk.readInt32BE(4) === SSL_REQUEST_CODE) {
        socket.write('N');
        return;
      }
      rejectedLogins += 1;
      socket.end(buildPostgresErrorResponse(message));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    url: `postgresql://postgres.${tenantRef}:secret@127.0.0.1:${port}/postgres`,
    rejectedLogins: () => rejectedLogins,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

describe('Trash (e2e)', () => {
  let app: INestApplication;
  let eventEmitterService: EventEmitterService;
  let prisma: PrismaService;

  let awaitWithSpaceEvent: <T>(fn: () => Promise<T>) => Promise<T>;
  let awaitWithBaseEvent: <T>(fn: () => Promise<T>) => Promise<T>;
  let awaitWithTableEvent: <T>(fn: () => Promise<T>) => Promise<T>;
  const isBaseV2Mode = async (baseId: string) => {
    if (isForceV2) {
      return true;
    }

    const base = await prisma.base.findUnique({
      where: { id: baseId },
      select: { v2Enabled: true },
    });
    return Boolean(base?.v2Enabled);
  };

  const awaitWithTableDeleteSync = async <T>(baseId: string, fn: () => Promise<T>) =>
    (await isBaseV2Mode(baseId)) ? await fn() : awaitWithTableEvent(fn);

  const withExpiredTrash = async (trashId: string, cleanup: () => Promise<void>) => {
    const { retention } = app.get<ITrashConfig>(trashConfig.KEY);
    expect(retention).toBeGreaterThan(0);
    const name = SettingKey.TRASH_CLEANUP_ENABLED_AT;
    const previous = await prisma.setting.findUnique({ where: { name } });
    const content = JSON.stringify(new Date(Date.now() - retention * 2).toISOString());
    try {
      await prisma.setting.upsert({
        where: { name },
        create: { name, content, createdBy: globalThis.testConfig.userId },
        update: { content },
      });
      const deletedTime = new Date(Date.now() - retention - 60_000);
      const trash = await prisma.trash.update({
        where: { id: trashId },
        data: { deletedTime },
      });
      if (trash.resourceType === TrashType.Table) {
        await prisma.tableMeta.update({ where: { id: trash.resourceId }, data: { deletedTime } });
      } else if (trash.resourceType === TrashType.Space) {
        await prisma.space.update({ where: { id: trash.resourceId }, data: { deletedTime } });
        await prisma.base.updateMany({
          where: { spaceId: trash.resourceId, deletedTime: { not: null } },
          data: { deletedTime },
        });
        await prisma.tableMeta.updateMany({
          where: { base: { spaceId: trash.resourceId }, deletedTime: { not: null } },
          data: { deletedTime },
        });
      }
      await cleanup();
    } finally {
      if (previous) {
        await prisma.setting.update({ where: { name }, data: { content: previous.content } });
      } else {
        await prisma.setting.deleteMany({ where: { name } });
      }
    }
  };

  beforeAll(async () => {
    const appCtx = await initApp();

    app = appCtx.app;
    eventEmitterService = app.get(EventEmitterService);
    prisma = app.get(PrismaService);

    awaitWithSpaceEvent = createAwaitWithEvent(eventEmitterService, Events.SPACE_DELETE);
    awaitWithBaseEvent = createAwaitWithEvent(eventEmitterService, Events.BASE_DELETE);
    awaitWithTableEvent = createAwaitWithEvent(eventEmitterService, Events.TABLE_DELETE);
  });

  afterAll(async () => {
    await app.close();
  });

  type RoutedDataClient = {
    $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>;
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): PromiseLike<T>;
  };

  const insertVersionedArchive = async (
    client: RoutedDataClient,
    input: { taskId: string; baseId: string; seedTableId: string; recordId: string }
  ) => {
    const { taskId, baseId, seedTableId, recordId } = input;
    await client.$executeRawUnsafe(
      `insert into computed_update_dead_letter
        (id,worker_lane,base_id,seed_table_id,seed_record_ids,change_type,steps,edges,status,
         attempts,max_attempts,next_run_at,estimated_complexity,plan_hash,dirty_stats,run_id,
         origin_run_ids,run_total_steps,run_completed_steps_before,affected_table_ids,
         affected_field_ids,stage_depth,failed_at,created_at,updated_at)
       values($1,'production',$2,$3,null,'update','[]'::jsonb,'[]'::jsonb,'dead',1,8,now(),1,$1,
         '{"rerunInputs":{"version":1,"complete":true,"seedCount":"1"}}'::jsonb,$1,
         array[$1],0,0,array[$3],array[]::text[],0,now(),now(),now())`,
      taskId,
      baseId,
      seedTableId
    );
    await client.$executeRawUnsafe(
      `insert into computed_update_dead_letter_seed(task_id,table_id,record_id)
       values($1,$2,$3)`,
      taskId,
      seedTableId,
      recordId
    );
  };

  const readArchiveFamilyCounts = async (
    client: RoutedDataClient,
    removedTaskIds: string[],
    retainedTaskIds: string[]
  ) => {
    const rows = await client.$queryRawUnsafe<
      Array<{
        removedArchives: number;
        removedChildren: number;
        retainedArchives: number;
        retainedChildren: number;
      }>
    >(
      `select
        (select count(*)::int from computed_update_dead_letter where id=any($1::text[])) as "removedArchives",
        (select count(*)::int from computed_update_dead_letter_seed where task_id=any($1::text[])) as "removedChildren",
        (select count(*)::int from computed_update_dead_letter where id=any($2::text[])) as "retainedArchives",
        (select count(*)::int from computed_update_dead_letter_seed where task_id=any($2::text[])) as "retainedChildren"`,
      removedTaskIds,
      retainedTaskIds
    );
    return rows[0];
  };

  const discardArchiveFixtures = async (client: RoutedDataClient, taskIds: string[]) => {
    await client.$queryRawUnsafe('select computed_outbox_discard_existing($1::text[])', taskIds);
  };

  const pendingPauseScopeId = (taskId: string) => `cup-pending-${taskId}`;

  const insertPendingOutboxTask = async (
    client: RoutedDataClient,
    input: { taskId: string; baseId: string; seedTableId: string }
  ) => {
    const { taskId, baseId, seedTableId } = input;
    // The orphan redrive makes a long-pending row due again. The active table pause
    // keeps this fixture unclaimable for the whole assertion window, so the test
    // observes the rows it inserted instead of a claim/redrive racing the check.
    await client.$executeRawUnsafe(
      `insert into computed_update_pause_scope (id, scope_type, scope_id, resume_at, updated_at)
       values ($1, 'table', $2, null, now())`,
      pendingPauseScopeId(taskId),
      seedTableId
    );
    await client.$executeRawUnsafe(
      `insert into computed_update_outbox
        (id,worker_lane,base_id,seed_table_id,seed_record_ids,change_type,steps,edges,status,
         attempts,max_attempts,next_run_at,estimated_complexity,plan_hash,dirty_stats,run_id,
         origin_run_ids,run_total_steps,run_completed_steps_before,affected_table_ids,
         affected_field_ids,stage_depth,created_at,updated_at)
       values($1,'production',$2,$3,null,'update','[]'::jsonb,'[]'::jsonb,'pending',0,8,now() + interval '1 day',1,$1,
         '{}'::jsonb,$1,array[$1],0,0,array[$3],array[]::text[],0,now(),now())`,
      taskId,
      baseId,
      seedTableId
    );
    await client.$executeRawUnsafe(
      `insert into computed_update_outbox_seed(id,task_id,table_id,record_id)
       values($1,$2,$3,$4)`,
      `${taskId}-seed`,
      taskId,
      seedTableId,
      'rec-pending-seed'
    );
  };

  const readLiveOutboxCounts = async (
    client: RoutedDataClient,
    removedTaskIds: string[],
    retainedTaskIds: string[]
  ) => {
    const rows = await client.$queryRawUnsafe<
      Array<{
        removedTasks: number;
        removedSeeds: number;
        retainedTasks: number;
        retainedSeeds: number;
      }>
    >(
      `select
        (select count(*)::int from computed_update_outbox where id=any($1::text[])) as "removedTasks",
        (select count(*)::int from computed_update_outbox_seed where task_id=any($1::text[])) as "removedSeeds",
        (select count(*)::int from computed_update_outbox where id=any($2::text[])) as "retainedTasks",
        (select count(*)::int from computed_update_outbox_seed where task_id=any($2::text[])) as "retainedSeeds"`,
      removedTaskIds,
      retainedTaskIds
    );
    return rows[0];
  };

  const readPauseScopeCounts = async (
    client: RoutedDataClient,
    removedTableIds: string[],
    retainedTableIds: string[]
  ) => {
    const rows = await client.$queryRawUnsafe<
      Array<{ removedScopes: number; retainedScopes: number }>
    >(
      `select
        (select count(*)::int from computed_update_pause_scope
          where scope_type = 'table' and scope_id = any($1::text[])) as "removedScopes",
        (select count(*)::int from computed_update_pause_scope
          where scope_type = 'table' and scope_id = any($2::text[])) as "retainedScopes"`,
      removedTableIds,
      retainedTableIds
    );
    return rows[0];
  };

  const discardOutboxFixtures = async (client: RoutedDataClient, taskIds: string[]) => {
    await client.$executeRawUnsafe(
      'delete from computed_update_outbox where id=any($1::text[])',
      taskIds
    );
    // Remove only this fixture's pause rows. Pauses created by other tests or by the
    // product stay untouched, and this is still safe when the target purge, space
    // deletion or a retried cleanup already removed them.
    await client.$executeRawUnsafe(
      'delete from computed_update_pause_scope where id=any($1::text[])',
      taskIds.map(pendingPauseScopeId)
    );
  };

  describe('Retrieving trash items', () => {
    let spaceId: string;
    let baseId: string;

    beforeEach(async () => {
      spaceId = (await createSpace({})).id;
      baseId = (await createBase({ spaceId })).id;
    });

    afterEach(async () => {
      try {
        await permanentDeleteSpace(spaceId);
      } catch (e) {
        console.log('Space not found');
      }
    });

    it('should get trash for space', async () => {
      await awaitWithSpaceEvent(() => deleteSpace(spaceId));

      const res = await getTrash({ resourceType: TrashType.Space });

      expect(trashVoSchema.safeParse(res.data).success).toEqual(true);
    });

    it('should get trash for base', async () => {
      await awaitWithBaseEvent(() => deleteBase(baseId));

      const res = await getTrash({ resourceType: TrashType.Base });

      expect(trashVoSchema.safeParse(res.data).success).toEqual(true);
    });

    it('should retrieve trash items for base when a table is deleted', async () => {
      const tableId = (await createTable(baseId, {})).id;
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId));

      const res = await waitForBaseTrashItems(baseId, 1);

      expect(res.data.trashItems.length).toBe(1);
      expect((res.data.trashItems[0] as ITrashItemVo).resourceId).toBe(tableId);
    });

    it('should retrieve trash items for base when a linked foreign table is deleted', async () => {
      const mainTableId = (await createTable(baseId, {})).id;
      const foreignTableId = (await createTable(baseId, {})).id;

      await createField(mainTableId, {
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId,
        },
      });

      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, foreignTableId));

      const res = await waitForBaseTrashItems(baseId, 1);

      expect(res.data.trashItems.length).toBe(1);
      expect((res.data.trashItems[0] as ITrashItemVo).resourceId).toBe(foreignTableId);
    });
  });

  describe('Restoring trash items', () => {
    let spaceId: string;
    let baseId: string;
    let tableId: string;

    beforeEach(async () => {
      spaceId = (await createSpace({})).id;
      baseId = (await createBase({ spaceId })).id;
      tableId = (await createTable(baseId, {})).id;
    });

    afterEach(async () => {
      try {
        await permanentDeleteSpace(spaceId);
      } catch (e) {
        console.log('Space not found');
      }
    });

    it('should restore space successfully', async () => {
      await awaitWithSpaceEvent(() => deleteSpace(spaceId));

      const findTrash = async () =>
        (await getTrash({ resourceType: TrashType.Space })).data.trashItems.find(
          (item) => item.resourceId === spaceId
        );
      await expect.poll(findTrash).toBeDefined();
      const trash = await findTrash();
      if (!trash) throw new Error('space trash was not persisted');
      const restored = await restoreTrash(trash.id);

      expect(restored.status).toEqual(201);
    });

    it('should restore base successfully', async () => {
      await awaitWithBaseEvent(() => deleteBase(baseId));

      const findTrash = async () =>
        (await getTrash({ resourceType: TrashType.Base })).data.trashItems.find(
          (item) => item.resourceId === baseId
        );
      await expect.poll(findTrash).toBeDefined();
      const trash = await findTrash();
      if (!trash) throw new Error('base trash was not persisted');
      const restored = await restoreTrash(trash.id);

      expect(restored.status).toEqual(201);
    });

    it('should restore table successfully', async () => {
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId));

      const trash = (await waitForBaseTrashItems(baseId, 1)).data;
      const restored = await restoreTrash(trash.trashItems[0].id);

      expect(restored.status).toEqual(201);
    });

    it.each(['absent', 'archived'] as const)(
      'Y6529 restores the original view and records for a Creator when legacy fields are %s',
      async (state) => verifyFieldlessRestore(app.get(PrismaService), spaceId, baseId, state)
    );

    it('Y7246 purges fieldless legacy tables individually and with healthy trash', async () => {
      await verifyFieldlessPurge(app, baseId);
    });

    it('Y7247 excludes references owned by a trashed project', async () => {
      await verifyTrashedBaseReference(app, spaceId, baseId);
    });

    it('should expose restore-table canary headers when restoring a table trash item', async () => {
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId));

      const trash = (await waitForBaseTrashItems(baseId, 1)).data;
      const previousForceV2All = process.env.FORCE_V2_ALL;
      const restored = await (async () => {
        process.env.FORCE_V2_ALL = 'true';
        try {
          return await restoreTrash(trash.trashItems[0].id);
        } finally {
          if (previousForceV2All == null) {
            delete process.env.FORCE_V2_ALL;
          } else {
            process.env.FORCE_V2_ALL = previousForceV2All;
          }
        }
      })();

      expect(restored.status).toEqual(201);
      expect(restored.headers['x-teable-v2']).toBe('true');
      expect(restored.headers['x-teable-v2-feature']).toBe('restoreTable');
      expect(restored.headers['x-teable-v2-reason']).toBe('env_force_v2_all');
    });

    it('should restore a v2 table that waits on a lock longer than a transaction may run', async () => {
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId));

      const trash = (await waitForBaseTrashItems(baseId, 1)).data;
      const trashId = trash.trashItems[0].id;
      const txTimeout = Number(process.env.PRISMA_TRANSACTION_TIMEOUT ?? 5000);
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const lock = prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe('SELECT id FROM table_meta WHERE id = $1 FOR UPDATE', tableId);
          locked();
          await sleep(txTimeout + 1000);
        },
        { timeout: txTimeout + 10_000 }
      );
      await lockTaken;

      const previousForceV2All = process.env.FORCE_V2_ALL;
      process.env.FORCE_V2_ALL = 'true';
      try {
        const restored = await restoreTrash(trashId);
        expect(restored.status).toEqual(201);
      } finally {
        if (previousForceV2All == null) {
          delete process.env.FORCE_V2_ALL;
        } else {
          process.env.FORCE_V2_ALL = previousForceV2All;
        }
        await lock;
      }

      const table = await prisma.tableMeta.findUnique({
        where: { id: tableId },
        select: { deletedTime: true },
      });
      expect(table?.deletedTime).toBeNull();
      expect(await prisma.trash.findUnique({ where: { id: trashId } })).toBeNull();
    }, 60_000);
  });

  describe('Reset trash items for base', () => {
    let spaceId: string;
    let baseId: string;

    beforeEach(async () => {
      spaceId = (await createSpace({})).id;
      baseId = (await createBase({ spaceId })).id;
    });

    afterEach(async () => {
      try {
        await permanentDeleteSpace(spaceId);
      } catch (e) {
        console.log('Space not found');
      }
    });

    it('should reset trash items successfully', async () => {
      const tableId1 = (await createTable(baseId, {})).id;
      const tableId2 = (await createTable(baseId, {})).id;
      const tableId3 = (await createTable(baseId, {})).id;

      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId1));
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId2));
      await awaitWithTableDeleteSync(baseId, () => deleteTable(baseId, tableId3));

      const trash = (await waitForBaseTrashItems(baseId, 3)).data;

      expect(trash.trashItems.length).toEqual(3);

      await resetTrashItems({ resourceType: TrashType.Base, resourceId: baseId });

      const resetTrash = (await getTrashItems({ resourceId: baseId, resourceType: TrashType.Base }))
        .data;

      expect(resetTrash.trashItems.length).toEqual(0);
    });
  });

  describe('Purges racing a delete, and entries whose resource is gone', () => {
    let spaceId: string;
    let baseId: string;

    beforeEach(async () => {
      spaceId = (await createSpace({})).id;
      baseId = (await createBase({ spaceId })).id;
    });

    afterEach(async () => {
      await permanentDeleteSpace(spaceId).catch(() => undefined);
    });

    /** Takes a lock in a transaction of its own, held until `release`. */
    const holdLock = async (take: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let taken!: (pid: number) => void;
      const isTaken = new Promise<number>((resolve) => (taken = resolve));
      const held = prisma.$transaction(
        async (tx) => {
          await take(tx);
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          taken(pid);
          await released;
        },
        { timeout: 30_000 }
      );
      const pid = await isTaken;
      return {
        pid,
        release: async () => {
          release();
          await held;
        },
      };
    };

    /** Waits until `count` sessions wait on the holder's lock, directly or behind each other. */
    const waitForLockWaiters = async (holderPid: number, count: number) => {
      for (let i = 0; i < 500; i++) {
        const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
          WITH RECURSIVE blocked AS (
            SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
            UNION
            SELECT activity.pid FROM pg_stat_activity activity
            JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
          )
          SELECT count(*)::int AS waiting FROM blocked
        `;
        if (waiting >= count) return;
        await sleep(20);
      }
      throw new Error(`expected ${count} requests waiting on a lock`);
    };

    it('leaves no trash entry when a purge waits behind the delete that trashes the resource', async () => {
      const node = (
        await createBaseNode(baseId, {
          resourceType: BaseNodeResourceType.Dashboard,
          name: 'Raced',
        })
      ).data;
      const dashboardId = node.resourceId;
      const lock = await holdLock(
        (tx) => tx.$queryRaw`SELECT "id" FROM "dashboard" WHERE "id" = ${dashboardId} FOR UPDATE`
      );
      const settle = (request: Promise<unknown>) => request.catch(() => undefined);
      const requests: Promise<unknown>[] = [];
      try {
        requests.push(settle(deleteBaseNode(baseId, node.id)));
        await waitForLockWaiters(lock.pid, 1);
        requests.push(settle(permanentDeleteBaseNode(baseId, node.id)));
        await waitForLockWaiters(lock.pid, 2);
      } finally {
        await lock.release();
      }
      await Promise.all(requests);

      expect(await prisma.dashboard.findUnique({ where: { id: dashboardId } })).toBeNull();
      expect(await prisma.trash.findMany({ where: { resourceId: dashboardId } })).toEqual([]);
    });

    it('refuses writes into a project in use while its permanent delete runs', async () => {
      let entered!: () => void;
      const isEntered = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const dropBase = BaseService.prototype.dropBase;
      // The EE app inherits this method without registering the community service token.
      const dropSpy = vi
        .spyOn(BaseService.prototype, 'dropBase')
        .mockImplementationOnce(async function (this: BaseService, ...args) {
          entered();
          await released;
          return dropBase.apply(this, args);
        });
      const purged = axios.delete(`/base/${baseId}/permanent`, { validateStatus: () => true });
      try {
        await isEntered;
        await expect(
          createBaseNode(baseId, { resourceType: BaseNodeResourceType.Dashboard, name: 'Late' })
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        release();
        dropSpy.mockRestore();
      }

      expect((await purged).status).toBe(200);
      expect(await prisma.base.findUnique({ where: { id: baseId } })).toBeNull();
      expect(await prisma.trash.findMany({ where: { resourceId: baseId } })).toEqual([]);
    });

    it('refuses to restore a space while its permanent delete runs', async () => {
      let entered!: () => void;
      const isEntered = new Promise<void>((resolve) => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const dropBase = BaseService.prototype.dropBase;
      const dropSpy = vi
        .spyOn(BaseService.prototype, 'dropBase')
        .mockImplementationOnce(async function (this: BaseService, ...args) {
          entered();
          await released;
          return dropBase.apply(this, args);
        });
      const purged = axios.delete(`/space/${spaceId}/permanent`, { validateStatus: () => true });
      let restored: Promise<string> | undefined;
      try {
        await isEntered;
        const { id: trashId } = await prisma.trash.findFirstOrThrow({
          where: { resourceType: TrashType.Space, resourceId: spaceId },
          select: { id: true },
        });
        restored = restoreTrash(trashId).then(
          () => 'restored',
          () => 'refused'
        );
        // The restore waits on the space row the purge holds.
        await vi.waitFor(
          async () => {
            const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND query ILIKE '%update%"space"%'
            `;
            expect(waiting).toBe(1);
          },
          { timeout: 10_000 }
        );
      } finally {
        release();
        dropSpy.mockRestore();
      }

      expect((await purged).status).toBe(200);
      expect(await restored).toBe('refused');
      expect(await prisma.space.findUnique({ where: { id: spaceId } })).toBeNull();
    });

    it('keeps a project restored before its permanent delete locks it', async () => {
      const purge = BaseService.prototype.permanentDeleteBase;
      const purgeSpy = vi
        .spyOn(BaseService.prototype, 'permanentDeleteBase')
        .mockImplementationOnce(async function (this: BaseService, ...args) {
          const { id: trashId } = await prisma.trash.findFirstOrThrow({
            where: { resourceType: TrashType.Base, resourceId: baseId },
            select: { id: true },
          });
          await restoreTrash(trashId);
          return purge.apply(this, args);
        });
      const emitSpy = vi.spyOn(eventEmitterService, 'emitAsync');
      try {
        const res = await axios.delete(`/base/${baseId}/permanent`, { validateStatus: () => true });
        expect(res.status).toBe(409);
        expect(emitSpy.mock.calls.map(([name]) => name)).not.toContain(Events.BASE_DELETE);
      } finally {
        purgeSpy.mockRestore();
        emitSpy.mockRestore();
      }
      expect(
        await prisma.base.findUnique({ where: { id: baseId }, select: { deletedTime: true } })
      ).toEqual({ deletedTime: null });
    });

    it('keeps a space restored before its purge from the trash locks it', async () => {
      await deleteSpace(spaceId);
      const { id: trashId } = await prisma.trash.findFirstOrThrow({
        where: { resourceType: TrashType.Space, resourceId: spaceId },
        select: { id: true },
      });
      const purge = SpaceService.prototype.permanentDeleteSpace;
      const purgeSpy = vi
        .spyOn(SpaceService.prototype, 'permanentDeleteSpace')
        .mockImplementationOnce(async function (this: SpaceService, ...args) {
          await restoreTrash(trashId);
          return purge.apply(this, args);
        });
      try {
        const res = await axios.delete(`/trash/${trashId}`, { validateStatus: () => true });
        expect(res.status).toBe(409);
      } finally {
        purgeSpy.mockRestore();
      }
      expect(
        await prisma.space.findUnique({ where: { id: spaceId }, select: { deletedTime: true } })
      ).toEqual({ deletedTime: null });
      expect(await prisma.base.findUnique({ where: { id: baseId } })).not.toBeNull();
    });

    /** What names a resource by id alone, with no foreign key: only a purge removes it. */
    const addReferences = async (
      pins: { type: PinType; resourceId: string }[],
      visits: {
        resourceType: LastVisitResourceType;
        resourceId: string;
        parentResourceId: string;
      }[]
    ) => {
      const userId = globalThis.testConfig.userId;
      // The delete's listeners run after its event: once the project's own visit is gone they
      // have run, and neither collide with nor remove what is seeded here.
      await vi.waitFor(
        async () =>
          expect(
            await prisma.userLastVisit.count({
              where: { userId, resourceType: LastVisitResourceType.Base, resourceId: baseId },
            })
          ).toBe(0),
        { timeout: 10_000 }
      );
      await prisma.pinResource.createMany({
        data: pins.map((pin, order) => ({ ...pin, createdBy: userId, order })),
      });
      await prisma.userLastVisit.createMany({
        data: visits.map((visit) => ({ ...visit, userId })),
      });
      const references = {
        pins: () =>
          prisma.pinResource.count({
            where: {
              createdBy: userId,
              resourceId: { in: pins.map(({ resourceId }) => resourceId) },
            },
          }),
        visits: () =>
          prisma.userLastVisit.count({
            where: { userId, resourceId: { in: visits.map(({ resourceId }) => resourceId) } },
          }),
      };
      expect(await references.pins()).toBe(pins.length);
      expect(await references.visits()).toBe(visits.length);
      return references;
    };

    it('refuses shares of a project in the trash: edits, form submissions and the share itself', async () => {
      const table = await createTable(baseId, { name: 'share-write' });
      const share = await createBaseShare(baseId, {});
      await updateBaseShare(baseId, share.data.shareId, { allowEdit: true });
      const form = await createView(table.id, { type: ViewType.Form, name: 'shared form' });
      const formShareId = (await enableShareView({ tableId: table.id, viewId: form.id })).data
        .shareId;
      const editor = await createNewUserAxios({
        email: 'trashed-share-editor@example.com',
        password: 'test-password-123',
      });
      const write = () =>
        editor.post(
          urlBuilder(CREATE_RECORD, { tableId: table.id }),
          { records: [{ fields: {} }] },
          { headers: { [BASE_SHARE_ID_HEADER]: share.data.shareId }, validateStatus: () => true }
        );
      const shareInfo = () =>
        editor.get(urlBuilder(GET_BASE_SHARE, { shareId: share.data.shareId }), {
          validateStatus: () => true,
        });
      const submit = () => shareViewFormSubmit({ shareId: formShareId, fields: {} });
      expect((await write()).status).toBe(201);
      expect((await shareInfo()).status).toBe(200);
      expect((await submit()).status).toBe(201);

      await deleteBase(baseId);

      expect((await write()).status).toBeGreaterThanOrEqual(400);
      expect((await shareInfo()).status).toBe(404);
      expect((await getError(submit))?.status).toBeGreaterThanOrEqual(400);
    });

    it('removes the pins, last visits, share links and plugins of a project purged from the trash', async () => {
      const tableId = (await createTable(baseId, {})).id;
      const { id: viewId } = await prisma.view.findFirstOrThrow({ where: { tableId } });
      const dashboardId = (
        await createBaseNode(baseId, {
          resourceType: BaseNodeResourceType.Dashboard,
          name: 'Pinned',
        })
      ).data.resourceId;
      await awaitWithBaseEvent(() => deleteBase(baseId));

      const references = await addReferences(
        [
          { type: PinType.Base, resourceId: baseId },
          { type: PinType.Table, resourceId: tableId },
          { type: PinType.View, resourceId: viewId },
          { type: PinType.Dashboard, resourceId: dashboardId },
        ],
        [
          {
            resourceType: LastVisitResourceType.Base,
            resourceId: baseId,
            parentResourceId: spaceId,
          },
          {
            resourceType: LastVisitResourceType.Table,
            resourceId: tableId,
            parentResourceId: baseId,
          },
          {
            resourceType: LastVisitResourceType.View,
            resourceId: viewId,
            parentResourceId: tableId,
          },
          {
            resourceType: LastVisitResourceType.Dashboard,
            resourceId: dashboardId,
            parentResourceId: baseId,
          },
        ]
      );
      const createdBy = globalThis.testConfig.userId;
      const shareId = `shr${baseId.slice(3)}`;
      await prisma.baseShare.create({ data: { baseId, shareId, createdBy } });
      const shortLink = await prisma.shortLink.create({
        data: {
          code: `t${baseId.slice(3)}`,
          type: ShortLinkType.BaseShare,
          resourceId: shareId,
          createdBy,
        },
      });
      const { id: pluginId } = await prisma.plugin.findFirstOrThrow({ select: { id: true } });
      await prisma.pluginInstall.createMany({
        data: [PluginPosition.View, PluginPosition.Panel].map((position) => ({
          pluginId,
          baseId,
          name: position,
          position,
          positionId: viewId,
          createdBy,
        })),
      });

      const trash = await prisma.trash.findFirstOrThrow({
        where: { resourceId: baseId, resourceType: TrashType.Base },
      });
      await deleteTrash(trash.id);

      expect(await references.pins()).toBe(0);
      expect(await references.visits()).toBe(0);
      expect(await prisma.baseShare.count({ where: { baseId } })).toBe(0);
      await expect(
        prisma.shortLink.findUniqueOrThrow({ where: { id: shortLink.id } })
      ).resolves.toMatchObject({ deletedTime: expect.any(Date) });
      expect(await prisma.pluginInstall.count({ where: { baseId } })).toBe(0);
    });

    it('removes the pins and last visits of a space purged from the trash, and of its projects', async () => {
      await awaitWithSpaceEvent(() => deleteSpace(spaceId));
      const references = await addReferences(
        [
          { type: PinType.Space, resourceId: spaceId },
          { type: PinType.Base, resourceId: baseId },
        ],
        [
          {
            resourceType: LastVisitResourceType.Space,
            resourceId: spaceId,
            parentResourceId: '',
          },
          {
            resourceType: LastVisitResourceType.Base,
            resourceId: baseId,
            parentResourceId: spaceId,
          },
        ]
      );

      const trash = await prisma.trash.findFirstOrThrow({
        where: { resourceId: spaceId, resourceType: TrashType.Space },
      });
      await deleteTrash(trash.id);

      expect(await references.pins()).toBe(0);
      expect(await references.visits()).toBe(0);
    });

    it('drops an entry whose resource is gone, on its own and when the trash is emptied', async () => {
      const deletedBy = globalThis.testConfig.userId;
      const entry = (resourceType: TrashType, resourceId: string, parentId: string) =>
        prisma.trash.create({ data: { resourceType, resourceId, parentId, deletedBy } });
      const goneProject = await entry(TrashType.Base, generateBaseId(), spaceId);
      const inGoneProject = await entry(
        TrashType.Dashboard,
        generateDashboardId(),
        generateBaseId()
      );
      const inThisProject = await entry(TrashType.Dashboard, generateDashboardId(), baseId);

      await deleteTrash(goneProject.id);
      await deleteTrash(inGoneProject.id);
      await resetTrashItems({ resourceType: TrashType.Base, resourceId: baseId });

      const ids = [goneProject.id, inGoneProject.id, inThisProject.id];
      expect(await prisma.trash.findMany({ where: { id: { in: ids } } })).toEqual([]);
    });
  });

  describe('Versioned archive permanent deletion (real PostgreSQL)', () => {
    it('rejects an overlapping Base trash purge and removes only the deleted Base outbox', async () => {
      const space = await createSpace({ name: 'archive base deletion' });
      const deletedBase = await createBase({ spaceId: space.id, name: 'deleted archive base' });
      const retainedBase = await createBase({ spaceId: space.id, name: 'retained archive base' });
      const deletedTable = await createTable(deletedBase.id, { name: 'deleted archive table' });
      const retainedTable = await createTable(retainedBase.id, { name: 'retained archive table' });
      const deletedTaskId = `cuo${deletedTable.id.slice(3)}`;
      const retainedTaskId = `cuo${retainedTable.id.slice(3)}`;
      const deletedPendingTaskId = `cuo-pending-${deletedTable.id}`;
      const retainedPendingTaskId = `cuo-pending-${retainedTable.id}`;
      const dataClient = await app.get(DataDbClientManager).dataPrismaForBase(deletedBase.id);

      try {
        await insertVersionedArchive(dataClient, {
          taskId: deletedTaskId,
          baseId: deletedBase.id,
          seedTableId: deletedTable.id,
          recordId: 'rec-deleted-base',
        });
        await insertVersionedArchive(dataClient, {
          taskId: retainedTaskId,
          baseId: retainedBase.id,
          seedTableId: retainedTable.id,
          recordId: 'rec-retained-base',
        });
        await insertPendingOutboxTask(dataClient, {
          taskId: deletedPendingTaskId,
          baseId: deletedBase.id,
          seedTableId: deletedTable.id,
        });
        await insertPendingOutboxTask(dataClient, {
          taskId: retainedPendingTaskId,
          baseId: retainedBase.id,
          seedTableId: retainedTable.id,
        });

        await awaitWithBaseEvent(() => deleteBase(deletedBase.id));
        const findTrash = async () =>
          (await getTrash({ resourceType: TrashType.Base })).data.trashItems.find(
            (item) => item.resourceId === deletedBase.id
          );
        await expect.poll(findTrash).toBeDefined();
        const trash = (await findTrash())!;

        const dropBase = BaseService.prototype.dropBase;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        // The EE app inherits this method without registering the community service token.
        const dropSpy = vi
          .spyOn(BaseService.prototype, 'dropBase')
          .mockImplementationOnce(async function (this: BaseService, ...args) {
            entered.resolve();
            await release.promise;
            return dropBase.apply(this, args);
          });
        const purge = () => axios.delete(`/trash/${trash.id}`, { validateStatus: () => true });
        const first = purge();
        try {
          await Promise.race([
            entered.promise,
            first.then(({ status }) => {
              throw new Error(`First purge returned ${status} before reaching physical cleanup`);
            }),
          ]);
          expect((await purge()).status).toBe(409);
        } finally {
          release.resolve();
          dropSpy.mockRestore();
          await first;
        }
        expect((await first).status).toBe(200);
        expect((await purge()).status).toBe(404);
        await expect(prisma.trash.findUnique({ where: { id: trash.id } })).resolves.toBeNull();

        await expect(
          readArchiveFamilyCounts(dataClient, [deletedTaskId], [retainedTaskId])
        ).resolves.toEqual({
          removedArchives: 0,
          removedChildren: 0,
          retainedArchives: 1,
          retainedChildren: 1,
        });
        await expect(
          readLiveOutboxCounts(dataClient, [deletedPendingTaskId], [retainedPendingTaskId])
        ).resolves.toEqual({
          removedTasks: 0,
          removedSeeds: 0,
          retainedTasks: 1,
          retainedSeeds: 1,
        });
        await expect(
          readPauseScopeCounts(dataClient, [deletedTable.id], [retainedTable.id])
        ).resolves.toEqual({ removedScopes: 0, retainedScopes: 1 });
        await expect(
          dataClient.$queryRawUnsafe<Array<{ schemaName: string }>>(
            'select nspname as "schemaName" from pg_namespace where nspname=any($1::text[])',
            [deletedBase.id, retainedBase.id]
          )
        ).resolves.toEqual([{ schemaName: retainedBase.id }]);
        await expect(prisma.base.findUnique({ where: { id: deletedBase.id } })).resolves.toBeNull();
        await expect(
          prisma.base.findUnique({ where: { id: retainedBase.id } })
        ).resolves.not.toBeNull();
      } finally {
        await discardOutboxFixtures(dataClient, [
          deletedPendingTaskId,
          retainedPendingTaskId,
        ]).catch(() => undefined);
        await discardArchiveFixtures(dataClient, [deletedTaskId, retainedTaskId]).catch(
          () => undefined
        );
        for (const baseId of [deletedBase.id, retainedBase.id]) {
          if (await prisma.base.findUnique({ where: { id: baseId } })) {
            await permanentDeleteBase(baseId).catch(() => undefined);
          }
        }
        if (await prisma.space.findUnique({ where: { id: space.id } })) {
          await permanentDeleteSpace(space.id).catch(() => undefined);
        }
      }
    });

    it('preserves a Space when any Base is busy and cleans its outbox on retry', async () => {
      const deletedSpace = await createSpace({ name: 'deleted archive space' });
      const retainedSpace = await createSpace({ name: 'retained archive space' });
      const firstDeletedBase = await createBase({
        spaceId: deletedSpace.id,
        name: 'first deleted archive base',
      });
      const secondDeletedBase = await createBase({
        spaceId: deletedSpace.id,
        name: 'second deleted archive base',
      });
      const retainedBase = await createBase({
        spaceId: retainedSpace.id,
        name: 'retained archive space base',
      });
      const firstDeletedTable = await createTable(firstDeletedBase.id, {
        name: 'first deleted archive table',
      });
      const secondDeletedTable = await createTable(secondDeletedBase.id, {
        name: 'second deleted archive table',
      });
      const retainedTable = await createTable(retainedBase.id, {
        name: 'retained archive space table',
      });
      const firstDeletedTaskId = `cuo${firstDeletedTable.id.slice(3)}`;
      const secondDeletedTaskId = `cuo${secondDeletedTable.id.slice(3)}`;
      const retainedTaskId = `cuo${retainedTable.id.slice(3)}`;
      const firstDeletedPendingTaskId = `cuo-pending-${firstDeletedTable.id}`;
      const secondDeletedPendingTaskId = `cuo-pending-${secondDeletedTable.id}`;
      const retainedPendingTaskId = `cuo-pending-${retainedTable.id}`;
      const dataClient = await app.get(DataDbClientManager).dataPrismaForBase(firstDeletedBase.id);

      try {
        for (const fixture of [
          {
            taskId: firstDeletedTaskId,
            baseId: firstDeletedBase.id,
            seedTableId: firstDeletedTable.id,
            recordId: 'rec-first-deleted-space',
          },
          {
            taskId: secondDeletedTaskId,
            baseId: secondDeletedBase.id,
            seedTableId: secondDeletedTable.id,
            recordId: 'rec-second-deleted-space',
          },
          {
            taskId: retainedTaskId,
            baseId: retainedBase.id,
            seedTableId: retainedTable.id,
            recordId: 'rec-retained-space',
          },
        ]) {
          await insertVersionedArchive(dataClient, fixture);
        }
        for (const fixture of [
          {
            taskId: firstDeletedPendingTaskId,
            baseId: firstDeletedBase.id,
            seedTableId: firstDeletedTable.id,
          },
          {
            taskId: secondDeletedPendingTaskId,
            baseId: secondDeletedBase.id,
            seedTableId: secondDeletedTable.id,
          },
          {
            taskId: retainedPendingTaskId,
            baseId: retainedBase.id,
            seedTableId: retainedTable.id,
          },
        ]) {
          await insertPendingOutboxTask(dataClient, fixture);
        }

        const dropSpy = vi.spyOn(BaseService.prototype, 'dropBase');
        try {
          await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`
              SELECT "id" FROM "base" WHERE "id" = ${secondDeletedBase.id} FOR NO KEY UPDATE
            `;
            const { status } = await axios.delete(`/space/${deletedSpace.id}/permanent`, {
              validateStatus: () => true,
            });
            expect(status).toBe(409);
            expect(dropSpy).not.toHaveBeenCalled();
          });
        } finally {
          dropSpy.mockRestore();
        }
        // The space went to the trash before its purge found the busy project.
        await expect(
          prisma.space.findUniqueOrThrow({ where: { id: deletedSpace.id } })
        ).resolves.toMatchObject({ deletedTime: expect.any(Date) });

        await permanentDeleteSpace(deletedSpace.id);

        await expect(
          readArchiveFamilyCounts(
            dataClient,
            [firstDeletedTaskId, secondDeletedTaskId],
            [retainedTaskId]
          )
        ).resolves.toEqual({
          removedArchives: 0,
          removedChildren: 0,
          retainedArchives: 1,
          retainedChildren: 1,
        });
        await expect(
          readLiveOutboxCounts(
            dataClient,
            [firstDeletedPendingTaskId, secondDeletedPendingTaskId],
            [retainedPendingTaskId]
          )
        ).resolves.toEqual({
          removedTasks: 0,
          removedSeeds: 0,
          retainedTasks: 1,
          retainedSeeds: 1,
        });
        await expect(
          readPauseScopeCounts(
            dataClient,
            [firstDeletedTable.id, secondDeletedTable.id],
            [retainedTable.id]
          )
        ).resolves.toEqual({ removedScopes: 0, retainedScopes: 1 });
        await expect(
          dataClient.$queryRawUnsafe<Array<{ schemaName: string }>>(
            'select nspname as "schemaName" from pg_namespace where nspname=any($1::text[])',
            [firstDeletedBase.id, secondDeletedBase.id, retainedBase.id]
          )
        ).resolves.toEqual([{ schemaName: retainedBase.id }]);
        await expect(
          prisma.space.findUnique({ where: { id: deletedSpace.id } })
        ).resolves.toBeNull();
        await expect(
          prisma.space.findUnique({ where: { id: retainedSpace.id } })
        ).resolves.not.toBeNull();
      } finally {
        await discardOutboxFixtures(dataClient, [
          firstDeletedPendingTaskId,
          secondDeletedPendingTaskId,
          retainedPendingTaskId,
        ]).catch(() => undefined);
        await discardArchiveFixtures(dataClient, [
          firstDeletedTaskId,
          secondDeletedTaskId,
          retainedTaskId,
        ]).catch(() => undefined);
        for (const spaceId of [deletedSpace.id, retainedSpace.id]) {
          if (await prisma.space.findUnique({ where: { id: spaceId } })) {
            await permanentDeleteSpace(spaceId).catch(() => undefined);
          }
        }
      }
    });
  });

  describe('Cleanup on a dead BYODB', () => {
    let deadDb: Awaited<ReturnType<typeof createDeadSupavisor>>;

    beforeAll(async () => {
      deadDb = await createDeadSupavisor('sztvxe2efake');
    });

    afterAll(async () => {
      await deadDb.close();
    });

    it('purges a table trash row even though every login to the bound DB fails', async () => {
      const space = await createSpace({ name: 'dead byodb space' });
      const base = await createBase({ spaceId: space.id, name: 'dead byodb base' });
      const table = await createTable(base.id, { name: 'victim table' });
      await deleteTable(base.id, table.id);

      // The TableTrashed listener writes the trash row asynchronously
      // (delete+insert replace), so poll until it lands.
      let trash: { id: string; parentId: string | null } | null = null;
      for (let i = 0; i < 100 && !trash; i++) {
        trash = await prisma.trash.findFirst({ where: { resourceId: table.id } });
        if (!trash) await sleep(100);
      }
      if (!trash) throw new Error('trash row for the deleted table never appeared');
      expect(trash.parentId).toBe(base.id);

      // Bind the space to the dead database only after the table exists on the
      // meta-fallback DB — mirrors production, where the customer's project
      // died after the tables were created.
      const connection = await prisma.dataDbConnection.create({
        data: {
          encryptedUrl: encryptDataDbUrl(deadDb.url),
          urlFingerprint: `dead-e2e-${Date.now()}`,
          internalSchema: '__teable_internal',
          status: 'ready',
          createdBy: 'e2e',
        },
      });
      await prisma.spaceDataDbBinding.create({
        data: {
          spaceId: space.id,
          dataDbConnectionId: connection.id,
          mode: 'byodb',
          state: 'ready',
          createdBy: 'e2e',
        },
      });

      const trashService = app.get(TrashService);
      await expect(trashService.delete(trash.id, true)).rejects.toThrow(
        'Retention cleanup requires an admitted expired-trash capability'
      );
      const ordinary = await axios.delete(`/trash/${trash.id}`, {
        validateStatus: () => true,
      });
      expect(ordinary.status).toBe(500);
      expect(await prisma.tableMeta.findUnique({ where: { id: table.id } })).not.toBeNull();
      expect(await prisma.trash.findUnique({ where: { id: trash.id } })).not.toBeNull();

      await withExpiredTrash(trash.id, async () => {
        await prisma.tableMeta.update({
          where: { id: table.id },
          data: { deletedTime: new Date() },
        });
        const capability = await app
          .get(TrustedRetentionContextService)
          .issueForExpiredTrash(trash.id);
        const attempts = deadDb.rejectedLogins();
        await expect(trashService.delete(trash.id, true, undefined, capability)).rejects.toThrow(
          'Retention table is no longer eligible'
        );
        expect(deadDb.rejectedLogins()).toBe(attempts);
        expect(await prisma.tableMeta.findUnique({ where: { id: table.id } })).not.toBeNull();
      });
      // Exercise the same real admission and single-use capability as the cleanup processor.
      await withExpiredTrash(trash.id, async () => {
        const capability = await app
          .get(TrustedRetentionContextService)
          .issueForExpiredTrash(trash.id);
        await trashService.delete(trash.id, true, undefined, capability);
      });

      expect(deadDb.rejectedLogins()).toBeGreaterThan(0);
      await expect(prisma.trash.findUnique({ where: { id: trash.id } })).resolves.toBeNull();
      await expect(prisma.tableMeta.findUnique({ where: { id: table.id } })).resolves.toBeNull();
    });

    it.each([
      ['schema permissions', 'permission denied for schema public'],
      ['a transient timeout', 'connect ETIMEDOUT'],
      ['an unclassified failure', 'unexpected database catalog corruption'],
    ])('retains admitted table metadata after %s', async (_kind, message) => {
      const unavailableDb = await createDeadSupavisor('retention_failure_fixture', message);
      const space = await createSpace({ name: 'failed retention space' });
      const base = await createBase({ spaceId: space.id, name: 'failed retention base' });
      const table = await createTable(base.id, { name: 'retained table' });
      let connectionId: string | undefined;
      try {
        await deleteTable(base.id, table.id);
        await waitForBaseTrashItems(base.id);
        const trash = await prisma.trash.findFirstOrThrow({ where: { resourceId: table.id } });
        const connection = await prisma.dataDbConnection.create({
          data: {
            encryptedUrl: encryptDataDbUrl(unavailableDb.url),
            urlFingerprint: `failed-retention-e2e-${Date.now()}`,
            internalSchema: '__teable_internal',
            status: 'ready',
            createdBy: 'e2e',
          },
        });
        connectionId = connection.id;
        await prisma.spaceDataDbBinding.create({
          data: {
            spaceId: space.id,
            dataDbConnectionId: connection.id,
            mode: 'byodb',
            state: 'ready',
            createdBy: 'e2e',
          },
        });

        await withExpiredTrash(trash.id, async () => {
          const capability = await app
            .get(TrustedRetentionContextService)
            .issueForExpiredTrash(trash.id);
          await expect(
            app.get(TrashService).delete(trash.id, true, undefined, capability)
          ).rejects.toThrow(message);
        });
        expect(unavailableDb.rejectedLogins()).toBeGreaterThan(0);
        expect(await prisma.tableMeta.findUnique({ where: { id: table.id } })).not.toBeNull();
        expect(await prisma.trash.findUnique({ where: { id: trash.id } })).not.toBeNull();
      } finally {
        await prisma.spaceDataDbBinding.deleteMany({ where: { spaceId: space.id } });
        if (connectionId) {
          await app.get(DataDbClientManager).invalidateConnection(connectionId);
          await prisma.dataDbConnection.delete({ where: { id: connectionId } });
        }
        await permanentDeleteSpace(space.id);
        await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${base.id}" CASCADE`);
        await unavailableDb.close();
      }
    });
  });

  describe('Explicit BYODB space removal', () => {
    it.each([
      [
        'Supabase',
        '(EAUTHQUERY) authentication query failed: connection to database not available',
      ],
      [
        'Neon',
        'Your account or project has exceeded the compute time quota. Upgrade your plan to increase limits.',
      ],
    ])(
      'requires explicit force to remove a space after %s rejects login',
      async (_provider, message) => {
        const deadDb = await createDeadSupavisor('force_removal_fixture', message);
        const space = await createSpace({ name: 'unreachable database space' });
        const sibling = await createSpace({ name: 'shared connection space' });
        const bases = await Promise.all([
          createBase({ spaceId: space.id, name: 'first base' }),
          createBase({ spaceId: space.id, name: 'second base' }),
        ]);
        const tables = await Promise.all(bases.map((base) => createTable(base.id, {})));
        const tableIds = tables.map((table) => table.id);
        const fieldIds = tables.flatMap((table) => table.fields.map((field) => field.id));
        let connectionId: string | undefined;
        try {
          await awaitWithSpaceEvent(() => deleteSpace(space.id));
          await expect
            .poll(() =>
              prisma.trash.findFirst({
                where: { resourceId: space.id, resourceType: TrashType.Space },
              })
            )
            .not.toBeNull();
          const trash = await prisma.trash.findFirstOrThrow({
            where: { resourceId: space.id, resourceType: TrashType.Space },
          });
          const connection = await prisma.dataDbConnection.create({
            data: {
              encryptedUrl: encryptDataDbUrl(deadDb.url),
              urlFingerprint: `force-removal-${space.id}`,
              internalSchema: '__teable_internal',
              status: 'ready',
              createdBy: 'e2e',
            },
          });
          connectionId = connection.id;
          await prisma.spaceDataDbBinding.createMany({
            data: [space.id, sibling.id].map((spaceId) => ({
              spaceId,
              dataDbConnectionId: connection.id,
              mode: 'byodb',
              state: 'ready',
              createdBy: 'e2e',
            })),
          });

          const listed = await getTrash({ resourceType: TrashType.Space });
          expect(listed.data.trashItems.find((item) => item.id === trash.id)).toMatchObject({
            isByodb: true,
          });

          const ordinary = await axios.delete(`/trash/${trash.id}`, {
            params: { force: false },
            validateStatus: () => true,
          });
          expect(ordinary.status).toBe(500);
          expect(deadDb.rejectedLogins()).toBeGreaterThan(0);
          await expect(
            prisma.space.findUnique({ where: { id: space.id } })
          ).resolves.not.toBeNull();
          await expect(
            prisma.trash.findUnique({ where: { id: trash.id } })
          ).resolves.not.toBeNull();
          // Automatic retention cleanup must retain the ordinary, strict policy.
          await withExpiredTrash(trash.id, async () => {
            const capability = await app
              .get(TrustedRetentionContextService)
              .issueForExpiredTrash(trash.id);
            await expect(
              app.get(TrashService).delete(trash.id, true, undefined, capability)
            ).rejects.toThrow(message);
            await expect(
              app.get(TrashService).delete(trash.id, true, undefined, capability)
            ).rejects.toThrow('Retention capability was not issued or was already used');
          });

          const forced = await axios.delete(`/trash/${trash.id}`, {
            params: { force: true },
            validateStatus: () => true,
          });
          expect(forced.status).toBe(200);
          await expect(prisma.space.findUnique({ where: { id: space.id } })).resolves.toBeNull();
          await expect(
            prisma.spaceDataDbBinding.findUnique({ where: { spaceId: space.id } })
          ).resolves.toBeNull();
          await expect(prisma.base.count({ where: { spaceId: space.id } })).resolves.toBe(0);
          await expect(prisma.tableMeta.count({ where: { id: { in: tableIds } } })).resolves.toBe(
            0
          );
          await expect(prisma.field.count({ where: { id: { in: fieldIds } } })).resolves.toBe(0);
          await expect(prisma.view.count({ where: { tableId: { in: tableIds } } })).resolves.toBe(
            0
          );
          await expect(prisma.trash.findUnique({ where: { id: trash.id } })).resolves.toBeNull();
          await expect(
            prisma.space.findUnique({ where: { id: sibling.id } })
          ).resolves.not.toBeNull();
          await expect(
            prisma.spaceDataDbBinding.findUnique({ where: { spaceId: sibling.id } })
          ).resolves.toMatchObject({ dataDbConnectionId: connection.id });
          await expect(
            prisma.dataDbConnection.findUnique({ where: { id: connection.id } })
          ).resolves.not.toBeNull();
        } finally {
          await prisma.spaceDataDbBinding.deleteMany({
            where: { spaceId: { in: [space.id, sibling.id] } },
          });
          if (connectionId) {
            await app.get(DataDbClientManager).invalidateConnection(connectionId);
            await prisma.dataDbConnection.delete({ where: { id: connectionId } });
          }
          for (const id of [space.id, sibling.id]) {
            if (await prisma.space.findUnique({ where: { id } })) await permanentDeleteSpace(id);
          }
          // These fixtures start on the local default DB before their unavailable BYODB binding is added.
          for (const base of bases) {
            await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${base.id}" CASCADE`);
          }
          await deadDb.close();
        }
      }
    );

    it('rejects force removal of default spaces, bases and tables', async () => {
      const space = await createSpace({ name: 'default database space' });
      const base = await createBase({ spaceId: space.id });
      const table = await createTable(base.id, {});
      try {
        await deleteTable(base.id, table.id);
        await awaitWithBaseEvent(() => deleteBase(base.id));
        await awaitWithSpaceEvent(() => deleteSpace(space.id));
        const resourceIds = [space.id, base.id, table.id];
        await expect
          .poll(() =>
            prisma.trash.count({
              where: { resourceId: { in: resourceIds } },
            })
          )
          .toBe(3);
        const trashItems = await prisma.trash.findMany({
          where: { resourceId: { in: resourceIds } },
        });
        for (const item of trashItems) {
          const result = await axios.delete(`/trash/${item.id}`, {
            params: { force: true },
            validateStatus: () => true,
          });
          expect(result.status).toBe(400);
          await expect(prisma.trash.findUnique({ where: { id: item.id } })).resolves.not.toBeNull();
        }
        const listed = await getTrash({ resourceType: TrashType.Space });
        expect(
          listed.data.trashItems.find((item) => item.resourceId === space.id)
        ).not.toMatchObject({ isByodb: true });
      } finally {
        await permanentDeleteSpace(space.id);
      }
    });

    it('preserves authorization and migration freezes when removing a disabled read-only BYODB space', async () => {
      const space = await createSpace({ name: 'disabled database space' });
      const base = await createBase({ spaceId: space.id });
      const table = await createTable(base.id, {});
      const connection = await prisma.dataDbConnection.create({
        data: {
          encryptedUrl: encryptDataDbUrl('postgresql://unused:unused@127.0.0.1:1/unavailable'),
          urlFingerprint: `disabled-force-${space.id}`,
          internalSchema: '__teable_internal',
          status: 'disabled',
          createdBy: 'e2e',
        },
      });
      try {
        await awaitWithSpaceEvent(() => deleteSpace(space.id));
        await expect
          .poll(() => prisma.trash.findFirst({ where: { resourceId: space.id } }))
          .not.toBeNull();
        const trash = await prisma.trash.findFirstOrThrow({ where: { resourceId: space.id } });
        await prisma.spaceDataDbBinding.create({
          data: {
            spaceId: space.id,
            dataDbConnectionId: connection.id,
            mode: 'byodb',
            state: 'ready',
            createdBy: 'e2e',
          },
        });
        await app.get(DataDbHealthService).reportConnectionFailure({
          connectionId: connection.id,
          message: 'cannot execute INSERT in a read-only transaction',
        });
        await expect(app.get(DataDbHealthService).getHealthStateForSpace(space.id)).resolves.toBe(
          'read_only'
        );
        const outsider = await createNewUserAxios({
          email: 'force-removal-outsider@example.com',
          password: 'test-password-123',
        });
        const unauthorized = await outsider.delete(`/trash/${trash.id}`, {
          params: { force: true },
          validateStatus: () => true,
        });
        expect(unauthorized.status).toBe(403);
        await expect(prisma.space.findUnique({ where: { id: space.id } })).resolves.not.toBeNull();

        const job = await prisma.spaceDataDbMigrationJob.create({
          data: {
            spaceId: space.id,
            state: 'freezing_writes',
            switchOnCompletion: true,
            targetUrlFingerprint: `freeze-force-${space.id}`,
            targetInternalSchema: '__teable_internal',
            createdBy: 'e2e',
          },
        });
        const frozen = await axios.delete(`/trash/${trash.id}`, {
          params: { force: true },
          validateStatus: () => true,
        });
        expect(frozen.status).toBe(409);
        expect(frozen.data.data.errorCode).toBe('SPACE_DATA_DB_MIGRATING');
        await expect(
          prisma.spaceDataDbMigrationJob.findUnique({ where: { id: job.id } })
        ).resolves.not.toBeNull();
        await prisma.spaceDataDbMigrationJob.delete({ where: { id: job.id } });

        const forced = await axios.delete(`/trash/${trash.id}`, {
          params: { force: true },
          validateStatus: () => true,
        });
        expect(forced.status).toBe(200);
        await expect(prisma.space.findUnique({ where: { id: space.id } })).resolves.toBeNull();
        await expect(prisma.base.findUnique({ where: { id: base.id } })).resolves.toBeNull();
        await expect(prisma.tableMeta.findUnique({ where: { id: table.id } })).resolves.toBeNull();
      } finally {
        await prisma.spaceDataDbMigrationJob.deleteMany({ where: { spaceId: space.id } });
        await app.get(DataDbHealthService).reportConnectionRecovered(connection.id);
        await prisma.spaceDataDbBinding.deleteMany({ where: { spaceId: space.id } });
        await prisma.dataDbConnection.delete({ where: { id: connection.id } });
        if (await prisma.space.findUnique({ where: { id: space.id } }))
          await permanentDeleteSpace(space.id);
        await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${base.id}" CASCADE`);
      }
    });
  });
});
