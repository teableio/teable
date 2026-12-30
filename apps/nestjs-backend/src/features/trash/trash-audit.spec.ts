/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Prisma } from '@teable/db-main-prisma';
import { SettingKey, TableTrashType, TrashType } from '@teable/openapi';
import { domainError } from '@teable/v2-core';
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseTrashHandler } from '../base/base.trash-handler';
import { BaseNodeFolderService } from '../base-node/folder/base-node-folder.service';
import { FolderTrashHandler } from '../base-node/folder/folder.trash-handler';
import { DashboardService } from '../dashboard/dashboard.service';
import { DashboardTrashHandler } from '../dashboard/dashboard.trash-handler';
import { SpaceTrashHandler } from '../space/space.trash-handler';
import { TableTrashHandler } from '../table/table.trash-handler';
import { TrustedRetentionContextService } from '../table-lifecycle/trusted-retention-context.service';
import { TrashEntryService } from './entry/trash-entry.service';
import {
  DELETE_EMPTIED_FIELD_TRASH_SQL,
  DELETE_FIELD_TRASH_RECORDS_SQL,
  FIELD_TRASH_RECORD_TABLE,
  FIELD_TRASH_RECORD_VALUES_KEY,
  FIELD_TRASH_UNDO_READS_KEY,
  FIELD_TRASH_UNDO_TYPE,
  HOLD_EMPTIED_FIELD_TRASH_SQL,
  MARK_EMPTIED_FIELD_REDO_SQL,
  SWEEP_HELD_FIELD_TRASH_SQL,
} from './field-trash-record';
import { TrashResourceHandlerRegistry } from './resource/trash-resource-handler.registry';
import { TrashService } from './trash.service';

describe('TrashService audit rows', () => {
  const audit = {
    emitAtomic: vi.fn(async () => undefined),
    withOperation: vi.fn(async (_input: unknown, fn: () => Promise<unknown>) => fn()),
  };
  // What a trash row names is deleted here: it exists, but none is found in use.
  const deletedRows = () =>
    vi.fn(async (args?: { where?: { id?: { in?: string[] }; deletedTime?: null } }) =>
      args?.where && 'deletedTime' in args.where
        ? []
        : (args?.where?.id?.in ?? []).map((id) => ({ id }))
    );
  const txClient = {
    trash: {
      findUnique: vi.fn().mockResolvedValue(null),
      findUniqueOrThrow: vi.fn(),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    space: { update: vi.fn(), findMany: deletedRows() },
    base: {
      findUnique: vi.fn(async () => ({ spaceId: 'spc1', v2Enabled: true })),
      findMany: deletedRows(),
    },
    tableMeta: { findUnique: vi.fn(async () => null), findMany: deletedRows() },
    dashboard: { findUnique: vi.fn(async () => null), findMany: deletedRows() },
    baseNodeFolder: { findUnique: vi.fn(async () => null), findMany: deletedRows() },
    baseNode: { findMany: vi.fn(async () => []) },
  };
  const prismaService = {
    $tx: vi.fn(async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)),
    $transaction:
      vi.fn<(fn: (client: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>>(),
    field: { findMany: vi.fn() },
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    txClient: vi.fn(() => txClient),
    trash: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    space: { findUnique: vi.fn() },
    base: { findUnique: vi.fn() },
    baseNodeFolder: { findMany: vi.fn(async () => []) },
  };
  const spaceService = { permanentDeleteSpace: vi.fn(), restoreSpace: vi.fn() };
  const baseService = { permanentDeleteBase: vi.fn() };
  const tableOpenApiV2Service = { permanentDeleteTables: vi.fn() };
  const permissionService = { validPermissions: vi.fn() };

  const createService = () => {
    const service = new TrashService(
      { del: vi.fn() } as never,
      prismaService as never,
      { get: vi.fn().mockReturnValue(undefined) } as never,
      {} as never,
      permissionService as never,
      spaceService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    (service as any).audit = audit;
    const cls = { get: vi.fn().mockReturnValue(undefined) };
    (service as any).resourceHandlers = new TrashResourceHandlerRegistry([
      new TableTrashHandler(prismaService as never, tableOpenApiV2Service as never),
      new DashboardTrashHandler(
        prismaService as never,
        new DashboardService(
          prismaService as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          { deleteForResources: vi.fn() } as never,
          {} as never
        )
      ),
      new FolderTrashHandler(
        prismaService as never,
        cls as never,
        permissionService as never,
        new BaseNodeFolderService(
          prismaService as never,
          cls as never,
          new TrashEntryService(prismaService as never)
        ),
        {} as never
      ),
      new SpaceTrashHandler(prismaService as never, spaceService as never),
      new BaseTrashHandler(prismaService as never, baseService as never),
    ]);
    return service;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('restore', () => {
    it('writes space.restore once the restore committed', async () => {
      txClient.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'spc1',
        resourceType: TrashType.Space,
        parentId: null,
      });
      prismaService.space.findUnique.mockResolvedValue({ name: 'Sales' });

      await createService().restoreTrash('trh1');

      // The space service brings it back, so the edition can follow the restore.
      expect(spaceService.restoreSpace).toHaveBeenCalledWith('spc1');
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'space.restore',
        resourceId: 'spc1',
        params: { spaceId: 'spc1', name: 'Sales', trashId: 'trh1' },
      });
    });

    it('writes base.restore scoped to its space', async () => {
      txClient.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh2',
        resourceId: 'bse1',
        resourceType: TrashType.Base,
        parentId: 'spc1',
      });
      const service = createService();
      vi.spyOn(service as any, 'assertParentNotTrashed').mockResolvedValue(undefined);
      vi.spyOn(service as any, 'restoreResource').mockResolvedValue([]);
      prismaService.base.findUnique.mockResolvedValue({ name: 'CRM', spaceId: 'spc1' });

      await service.restoreTrash('trh2');

      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'base.restore',
        resourceId: 'bse1',
        params: { baseId: 'bse1', spaceId: 'spc1', name: 'CRM', trashId: 'trh2' },
      });
    });

    it('leaves a table restore to its own table.restore row', async () => {
      txClient.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh3',
        resourceId: 'tbl1',
        resourceType: TrashType.Table,
        parentId: 'bse1',
      });
      const service = createService();
      vi.spyOn(service as any, 'assertParentNotTrashed').mockResolvedValue(undefined);
      vi.spyOn(service as any, 'restoreResource').mockResolvedValue([]);

      await service.restoreTrash('trh3');

      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });

    it('writes nothing when the restore fails', async () => {
      txClient.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'spc1',
        resourceType: TrashType.Space,
        parentId: null,
      });
      const service = createService();
      vi.spyOn(service as any, 'restoreResource').mockRejectedValue(new Error('boom'));

      await expect(service.restoreTrash('trh1')).rejects.toThrow('boom');
      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });
  });

  describe('permanent delete', () => {
    // The purge reads its row again under the project's lock.
    beforeEach(() => {
      prismaService.trash.findUnique.mockImplementation(() =>
        prismaService.trash.findUniqueOrThrow()
      );
      txClient.trash.findUnique.mockImplementation(() => prismaService.trash.findUniqueOrThrow());
    });

    it('writes base.permanent-delete with the name read before the purge', async () => {
      prismaService.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'bse1',
        resourceType: TrashType.Base,
        parentId: 'spc1',
      });
      prismaService.base.findUnique.mockResolvedValue({ name: 'CRM', spaceId: 'spc1' });

      await createService().delete('trh1');

      expect(baseService.permanentDeleteBase).toHaveBeenCalledWith('bse1', false, {
        requireTrashed: true,
      });
      expect(prismaService.base.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
        baseService.permanentDeleteBase.mock.invocationCallOrder[0]
      );
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'base.permanent-delete',
        resourceId: 'bse1',
        params: { baseId: 'bse1', spaceId: 'spc1', name: 'CRM', trashId: 'trh1' },
      });
    });

    it('writes space.permanent-delete, flagged when a BYODB space is force removed', async () => {
      prismaService.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'spc1',
        resourceType: TrashType.Space,
        parentId: null,
      });
      prismaService.space.findUnique.mockResolvedValue({ name: 'Sales' });

      await createService().delete('trh1', false, { force: true });

      expect(spaceService.permanentDeleteSpace).toHaveBeenCalledWith('spc1', false, {
        force: true,
      });
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'space.permanent-delete',
        resourceId: 'spc1',
        params: { spaceId: 'spc1', name: 'Sales', trashId: 'trh1', force: true },
      });
    });

    it('leaves a table purge to the table service row', async () => {
      prismaService.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'tbl1',
        resourceType: TrashType.Table,
        parentId: 'bse1',
      });

      await createService().delete('trh1');

      expect(tableOpenApiV2Service.permanentDeleteTables).toHaveBeenCalledWith('bse1', ['tbl1']);
      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });

    it('writes nothing for the retention sweep, which has no user', async () => {
      prismaService.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'bse1',
        resourceType: TrashType.Base,
        parentId: 'spc1',
        deletedTime: new Date(0),
      });

      const retention = new TrustedRetentionContextService(
        prismaService as never,
        {
          getSetting: vi.fn(async () => ({
            [SettingKey.TRASH_CLEANUP_ENABLED_AT]: new Date(0).toISOString(),
          })),
        } as never,
        { retention: 1000 } as never
      );
      const service = createService();
      Object.assign(service, { trustedRetentionContextService: retention });
      const capability = await retention.issueForExpiredTrash('trh1');

      await service.delete('trh1', true, undefined, capability);

      expect(baseService.permanentDeleteBase).toHaveBeenCalledWith('bse1', true, {
        requireTrashed: true,
      });
      expect(prismaService.base.findUnique).not.toHaveBeenCalled();
      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });

    it('still purges when the name lookup fails', async () => {
      prismaService.trash.findUniqueOrThrow.mockResolvedValue({
        id: 'trh1',
        resourceId: 'bse1',
        resourceType: TrashType.Base,
        parentId: 'spc1',
      });
      prismaService.base.findUnique.mockRejectedValueOnce(new Error('db down'));

      await createService().delete('trh1');

      expect(baseService.permanentDeleteBase).toHaveBeenCalled();
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'base.permanent-delete',
        resourceId: 'bse1',
        params: { trashId: 'trh1' },
      });
    });
  });

  describe('reset', () => {
    it('writes one trash.reset row per base with what the trash held, in its own operation', async () => {
      prismaService.trash.findMany.mockResolvedValue([
        { resourceType: TrashType.Table },
        { resourceType: TrashType.Table },
        { resourceType: TrashType.App },
      ]);
      const service = createService();
      const resetBase = vi
        .spyOn(service as any, 'resetBaseTrashResource')
        .mockResolvedValue(undefined);

      await service.resetTrashItems({ resourceType: TrashType.Base, resourceId: 'bse1' });

      expect(audit.withOperation).toHaveBeenCalledWith(
        { rootAction: 'trash.reset', resourceId: 'bse1' },
        expect.any(Function)
      );
      expect(resetBase).toHaveBeenCalled();
      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'trash.reset',
        resourceId: 'bse1',
        params: {
          resourceType: TrashType.Base,
          baseId: 'bse1',
          counts: { table: 2, app: 1 },
        },
      });
    });

    it('counts what the trashed folders hold, as the reset purges it too', async () => {
      prismaService.baseNodeFolder.findMany.mockResolvedValue([{ id: 'bnf1' }] as never);
      prismaService.trash.findMany.mockResolvedValue([
        { resourceType: TrashType.Folder },
        { resourceType: TrashType.Dashboard },
        { resourceType: TrashType.Table },
      ]);
      const service = createService();
      vi.spyOn(service as any, 'resetBaseTrashResource').mockResolvedValue(undefined);

      await service.resetTrashItems({ resourceType: TrashType.Base, resourceId: 'bse1' });

      expect(prismaService.trash.findMany).toHaveBeenCalledWith({
        where: { parentId: { in: ['bse1', 'bnf1'] } },
        select: { resourceType: true },
      });
      expect(audit.emitAtomic).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'trash.reset',
          params: expect.objectContaining({ counts: { folder: 1, dashboard: 1, table: 1 } }),
        })
      );
    });

    it('writes nothing when the base trash was already empty', async () => {
      prismaService.trash.findMany.mockResolvedValue([]);
      const service = createService();
      vi.spyOn(service as any, 'resetBaseTrashResource').mockResolvedValue(undefined);

      await service.resetTrashItems({ resourceType: TrashType.Base, resourceId: 'bse1' });

      expect(audit.emitAtomic).not.toHaveBeenCalled();
    });

    it('counts the views, fields and records purged from a table trash', async () => {
      const service = createService();
      // Only this unit fixture substitutes the private reset executor.
      const executor = service as unknown as {
        resetTableTrashItems: TrashService['resetTableTrashItems'];
      };
      vi.spyOn(executor, 'resetTableTrashItems').mockResolvedValue({
        view: 1,
        field: 2,
        record: 30,
      });

      await service.resetTrashItems({ resourceType: TrashType.Table, resourceId: 'tbl1' });

      expect(audit.emitAtomic).toHaveBeenCalledWith({
        action: 'trash.reset',
        resourceId: 'tbl1',
        params: {
          resourceType: TrashType.Table,
          tableId: 'tbl1',
          counts: { view: 1, field: 2, record: 30 },
        },
      });
    });

    const fieldTrashTime = new Date('2026-11-24T08:00:00.000Z');
    const tombstone = { id: 'fld2', deletedTime: fieldTrashTime, version: 2 };

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const setupMetadataCleanup = (isMetaFallback = false) => {
      vi.stubEnv('PRISMA_META_DATABASE_URL', 'postgresql://localhost/metadata?schema=tenant_meta');
      const service = createService();
      const data = {
        attachmentsTable: { deleteMany: vi.fn() },
        $executeRawUnsafe: vi.fn(),
        $queryRawUnsafe: vi.fn().mockResolvedValue([]),
      };
      const schedule = vi.fn();
      const acquire = vi.fn().mockResolvedValue(ok({ tableIds: ['tbl1'], release: vi.fn() }));
      const dataTransaction = vi.fn(async (fn: (client: typeof data) => Promise<unknown>) =>
        fn(data)
      );
      const resetClient = {
        ...txClient,
        attachmentsTable: { deleteMany: vi.fn() },
        field: { findMany: vi.fn().mockResolvedValue([]) },
        view: { deleteMany: vi.fn() },
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, _schema: Prisma.Sql) =>
          strings.join('').includes('RETURNING') ? [{ id: tombstone.id }] : [{ id: 'tbl1' }]
        ),
        taskReference: { deleteMany: vi.fn() },
        ops: { deleteMany: vi.fn() },
      };
      prismaService.$tx.mockImplementation(
        async (fn: (client: typeof resetClient) => Promise<unknown>) => fn(resetClient)
      );
      (service as any).recordCommentCleanupService = { purgeRecordComments: vi.fn() };
      (service as any).thresholdConfig = { bigTransactionTimeout: 1000 };
      Object.assign(service, {
        trashDataPrismaForTable: vi.fn().mockResolvedValue({ ...data, $tx: dataTransaction }),
        dataDbClientManager: {
          getDataDatabaseForTable: vi.fn().mockResolvedValue({ isMetaFallback }),
        },
        fieldTrashUndoCleanup: { schedule },
        v2ContainerService: {
          getContainerForTable: async () => ({ resolve: () => ({ acquire }) }),
        },
      });
      return { service, resetClient, data, dataTransaction, schedule, acquire };
    };

    const fieldTombstones = new Map([
      [tombstone.id, { deletedTime: fieldTrashTime.toISOString(), version: tombstone.version }],
    ]);

    it('returns the purged counts from the table trash reset', async () => {
      const { service, resetClient, data } = setupMetadataCleanup();
      resetClient.field.findMany.mockResolvedValue([tombstone]);
      const receipts = [
        { outcome: 'clearedView', record_id: 'viw1' },
        { outcome: 'clearedField', record_id: 'fld2' },
        { outcome: 'cleared', record_id: 'rec1' },
      ];
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await expect(
        service['cleanResetMetadata'](
          { tableId: 'tbl1', id: 'act1' },
          receipts,
          fieldTombstones,
          dataPrisma
        )
      ).resolves.toEqual({ view: 1, field: 1, record: 1 });
      expect(resetClient.taskReference.deleteMany).toHaveBeenCalledWith({
        where: { OR: [{ fromFieldId: { in: ['fld2'] } }, { toFieldId: { in: ['fld2'] } }] },
      });
      expect(resetClient.attachmentsTable.deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { tableId: 'tbl1', fieldId: { in: ['fld2'] } },
      });
      expect(data.attachmentsTable.deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { tableId: 'tbl1', fieldId: { in: ['fld2'] } },
      });
      expect(resetClient.ops.deleteMany).toHaveBeenCalledWith({
        where: { collection: 'tbl1', docId: { in: ['viw1', 'fld2', 'rec1'] } },
      });
      expect((service as any).recordCommentCleanupService.purgeRecordComments).toHaveBeenCalledWith(
        'tbl1',
        ['rec1']
      );
    });

    it('keeps co-located attachment cleanup in the metadata transaction', async () => {
      const { service, resetClient, data, dataTransaction } = setupMetadataCleanup(true);
      resetClient.field.findMany.mockResolvedValue([tombstone]);
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await service['cleanResetMetadata'](
        { tableId: 'tbl1', id: 'act1' },
        [{ outcome: 'clearedField', record_id: 'fld2' }],
        fieldTombstones,
        dataPrisma
      );

      expect(resetClient.attachmentsTable.deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { tableId: 'tbl1', fieldId: { in: ['fld2'] } },
      });
      expect(data.attachmentsTable.deleteMany).not.toHaveBeenCalled();
      expect(dataTransaction).not.toHaveBeenCalled();
    });

    it('skips a live field and removes its receipt from the purge counts', async () => {
      const { service, resetClient, data } = setupMetadataCleanup();
      resetClient.field.findMany.mockResolvedValue([
        { id: 'fld2', deletedTime: null, version: tombstone.version },
      ]);
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await expect(
        service['cleanResetMetadata'](
          { tableId: 'tbl1', id: 'act1' },
          [{ outcome: 'clearedField', record_id: 'fld2' }],
          fieldTombstones,
          dataPrisma
        )
      ).resolves.toEqual({ view: 0, field: 0, record: 0 });
      expect(resetClient.taskReference.deleteMany).not.toHaveBeenCalled();
      expect(resetClient.attachmentsTable.deleteMany).not.toHaveBeenCalled();
      expect(data.attachmentsTable.deleteMany).not.toHaveBeenCalled();
      expect(dataPrisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining(`outcome = 'retainedField'`),
        'tbl1',
        'act1',
        ['fld2']
      );
    });

    it('retains the observed index while a newer tombstone exists', async () => {
      const { service, resetClient, data } = setupMetadataCleanup();
      resetClient.field.findMany.mockResolvedValue([
        { id: 'fld2', deletedTime: new Date('2026-11-24T09:00:00.000Z'), version: 3 },
      ]);
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await expect(
        service['cleanResetMetadata'](
          { tableId: 'tbl1', id: 'act1' },
          [{ outcome: 'clearedField', record_id: 'fld2' }],
          fieldTombstones,
          dataPrisma
        )
      ).resolves.toEqual({ view: 0, field: 0, record: 0 });
      expect(resetClient.$queryRaw).not.toHaveBeenCalled();
      expect(resetClient.taskReference.deleteMany).not.toHaveBeenCalled();
      expect(resetClient.attachmentsTable.deleteMany).not.toHaveBeenCalled();
      expect(data.attachmentsTable.deleteMany).not.toHaveBeenCalled();
    });

    it('retries routed attachment cleanup after the metadata row was purged', async () => {
      const { service, resetClient, data } = setupMetadataCleanup();
      resetClient.field.findMany.mockResolvedValue([tombstone]);
      data.attachmentsTable.deleteMany.mockRejectedValueOnce(
        new Error('data database unavailable')
      );
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await expect(
        service['cleanResetMetadata'](
          { tableId: 'tbl1', id: 'act1' },
          [{ outcome: 'clearedField', record_id: 'fld2' }],
          fieldTombstones,
          dataPrisma
        )
      ).rejects.toThrow('data database unavailable');
      expect(audit.emitAtomic).toHaveBeenCalledExactlyOnceWith({
        action: 'trash.reset',
        resourceId: 'tbl1',
        params: {
          resourceType: TrashType.Table,
          tableId: 'tbl1',
          counts: { view: 0, field: 1, record: 0 },
        },
      });

      resetClient.field.findMany.mockResolvedValue([]);
      await expect(
        service['cleanResetMetadata'](
          { tableId: 'tbl1', id: 'act1' },
          [{ outcome: 'clearedField', record_id: 'fld2' }],
          fieldTombstones,
          dataPrisma
        )
      ).resolves.toEqual({ view: 0, field: 1, record: 0 });
      expect(data.attachmentsTable.deleteMany).toHaveBeenLastCalledWith({
        where: { tableId: 'tbl1', fieldId: { in: ['fld2'] } },
      });
    });

    it('purges ops for a trash larger than the postgres bind parameter limit', async () => {
      const { service, resetClient } = setupMetadataCleanup();
      const recordIds = Array.from({ length: 70_000 }, (_, i) => `rec${i}`);
      const receipts = [
        { outcome: 'clearedView', record_id: 'viw1' },
        ...recordIds.map((id) => ({ outcome: 'cleared', record_id: id })),
      ];
      const dataPrisma = { $executeRawUnsafe: vi.fn() };

      await service['cleanResetMetadata'](
        { tableId: 'tbl1', id: 'act1' },
        receipts,
        new Map(),
        dataPrisma
      );

      const batches = resetClient.ops.deleteMany.mock.calls.map(
        ([args]: any[]) => args.where.docId.in
      );
      expect(batches.every((ids) => ids.length <= 32767)).toBe(true);
      expect(new Set(batches.flat())).toEqual(new Set(['viw1', ...recordIds]));
      expect(
        resetClient.ops.deleteMany.mock.calls.every(
          ([args]: any[]) => args.where.collection === 'tbl1'
        )
      ).toBe(true);
    });

    const fieldHeadRow = (snapshot: unknown, createdTime = fieldTrashTime) => ({
      id: 'opr1',
      generation: '7/(0,1)',
      snapshot: JSON.stringify(snapshot),
      createdTime,
    });

    const sweep = (holdSeconds: number) => [
      SWEEP_HELD_FIELD_TRASH_SQL,
      'tbl1',
      FIELD_TRASH_UNDO_TYPE,
      holdSeconds,
    ];
    // Only the entry as it was read: a redo can have written it again under the same id.
    const asRead = ['tbl1', TableTrashType.Field, ['opr1'], ['7/(0,1)']];
    const purge = [DELETE_EMPTIED_FIELD_TRASH_SQL, ...asRead];

    const heldEntry = { [FIELD_TRASH_UNDO_READS_KEY]: true };
    const redoOfInlineUndo = {
      replayOperationId: 'op1',
      [FIELD_TRASH_RECORD_VALUES_KEY]: FIELD_TRASH_RECORD_TABLE,
    };
    it.each([
      [
        'holds an emptied field entry whose values an undo still reads',
        heldEntry,
        HOLD_EMPTIED_FIELD_TRASH_SQL,
        86400,
        [{ id: 'opr1', holdSeconds: 90000 }],
      ],
      [
        'keeps only the mark of an emptied redo whose undo carries the values',
        redoOfInlineUndo,
        MARK_EMPTIED_FIELD_REDO_SQL,
        86400,
        [{ id: 'opr1', holdSeconds: 90000 }],
      ],
      [
        'keeps the values of such a redo that was written again since it was read',
        redoOfInlineUndo,
        MARK_EMPTIED_FIELD_REDO_SQL,
        86400,
        [],
      ],
      [
        'keeps no mark of such a redo while copies are not written',
        redoOfInlineUndo,
        undefined,
        86400,
        [],
        false,
      ],
      [
        'asks for no hold of its own on an entry an undo reads under a history that never expires',
        heldEntry,
        HOLD_EMPTIED_FIELD_TRASH_SQL,
        0,
        [],
      ],
    ])('%s', async (_name, snapshot, statement, undoExpirationTime, kept, writes = true) => {
      vi.stubEnv('TEABLE_FIELD_TRASH_RECORD_WRITES', String(writes));
      const { service, data, schedule } = setupMetadataCleanup();
      (service as any).thresholdConfig = { bigTransactionTimeout: 1000, undoExpirationTime };
      data.$executeRawUnsafe.mockResolvedValue(1);
      data.$queryRawUnsafe.mockResolvedValue(kept);
      const observedHeads = [{ id: 'opr1', createdTime: fieldTrashTime.toISOString() }];
      const dataPrisma = {
        $queryRawUnsafe: vi
          .fn()
          .mockResolvedValue([fieldHeadRow({ fields: [{ id: 'fld2' }], ...snapshot })]),
      };
      prismaService.field.findMany.mockResolvedValue([]);

      await service['cleanupFieldTrashHeads'](
        { tableId: 'tbl1', id: 'act1' },
        dataPrisma as never,
        observedHeads
      );

      const holdSeconds = undoExpirationTime ? 86700 : 0;
      expect(data.$queryRawUnsafe.mock.calls).toEqual(
        statement ? [[statement, ...asRead, FIELD_TRASH_UNDO_TYPE, holdSeconds]] : []
      );
      // The purge follows and leaves what was kept, without the values of a mark.
      const marked = statement === MARK_EMPTIED_FIELD_REDO_SQL && kept.length > 0;
      expect(data.$executeRawUnsafe.mock.calls).toEqual([
        sweep(holdSeconds),
        ...(marked ? [[DELETE_FIELD_TRASH_RECORDS_SQL, ['opr1']]] : []),
        purge,
      ]);
      expect(schedule.mock.calls).toEqual(kept.length ? [['tbl1', 90000]] : []);
    });

    it('keeps a field redo snapshot while its metadata recovery is pending', async () => {
      const { service, data, dataTransaction } = setupMetadataCleanup();
      const observedHeads = [{ id: 'opr1', createdTime: fieldTrashTime.toISOString() }];
      const dataPrisma = {
        $queryRawUnsafe: vi.fn().mockResolvedValue([
          fieldHeadRow({
            fields: [{ id: 'fld1' }, { id: 'fld2' }],
            replayOperationId: 'redo-operation',
          }),
        ]),
      };
      prismaService.field.findMany.mockResolvedValue([
        { id: 'fld1', deletedTime: null },
        { id: 'fld2', deletedTime: null },
      ]);

      await service['cleanupFieldTrashHeads'](
        { tableId: 'tbl1', id: 'act1' },
        dataPrisma as never,
        observedHeads
      );

      // Nothing but the sweep of entries held for an undo that can no longer exist.
      expect(data.$executeRawUnsafe.mock.calls).toEqual([sweep(0)]);
      expect(dataTransaction).toHaveBeenCalledOnce();
    });

    it('purges a field redo snapshot after its fields are absent', async () => {
      const { service, data } = setupMetadataCleanup();
      const observedHeads = [{ id: 'opr1', createdTime: fieldTrashTime.toISOString() }];
      const dataPrisma = {
        $queryRawUnsafe: vi.fn().mockResolvedValue([
          fieldHeadRow({
            fields: [{ id: 'fld2' }],
            replayOperationId: 'redo-operation',
          }),
        ]),
      };
      prismaService.field.findMany.mockResolvedValue([]);

      await service['cleanupFieldTrashHeads'](
        { tableId: 'tbl1', id: 'act1' },
        dataPrisma as never,
        observedHeads
      );

      expect(data.$executeRawUnsafe.mock.calls).toEqual([sweep(0), purge]);
    });

    it('deletes a historical field snapshot whose live field needs no cleanup', async () => {
      const { service, data } = setupMetadataCleanup();
      const observedHeads = [{ id: 'opr1', createdTime: fieldTrashTime.toISOString() }];
      const dataPrisma = {
        $queryRawUnsafe: vi
          .fn()
          .mockResolvedValue([fieldHeadRow({ fields: [{ id: 'fld1' }, { id: 'fld2' }] })]),
      };
      prismaService.field.findMany.mockResolvedValue([
        { id: 'fld1', deletedTime: null },
        { id: 'fld2', deletedTime: null },
      ]);

      await service['cleanupFieldTrashHeads'](
        { tableId: 'tbl1', id: 'act1' },
        dataPrisma as never,
        observedHeads
      );

      expect(data.$executeRawUnsafe.mock.calls).toEqual([sweep(0), purge]);
    });

    it('empties the trash without removing held values while an undo restores fields', async () => {
      const { service, data, acquire } = setupMetadataCleanup();
      acquire.mockResolvedValue(err(domainError.conflict({ message: 'busy' })));
      prismaService.field.findMany.mockResolvedValue([]);

      await service['cleanupFieldTrashHeads'](
        { tableId: 'tbl1', id: 'act1' },
        {
          $queryRawUnsafe: vi.fn().mockResolvedValue([fieldHeadRow({ fields: [{ id: 'fld2' }] })]),
        } as never,
        [{ id: 'opr1', createdTime: fieldTrashTime.toISOString() }]
      );

      expect(acquire.mock.lastCall!.slice(1, 3)).toEqual([['tbl1'], 'shared']);
      expect(data.$executeRawUnsafe.mock.calls).toEqual([purge]);
    });
  });
});
