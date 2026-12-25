import { getActionTriggerChannel } from '@teable/core';
import { TableTrashType } from '@teable/openapi';
import { v2ShareDbTokens } from '@teable/v2-adapter-realtime-sharedb';
import type {
  RestoreRecordsStreamCommand,
  RestoreRecordsStreamDoneEvent,
  RestoreRecordsStreamErrorEvent,
} from '@teable/v2-core';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';
import { TrashService } from './trash.service';

describe('TrashService trusted stream creator provenance', () => {
  const tableId = `tbl${'t'.repeat(16)}`;
  const runRestore = async (
    terminal: RestoreRecordsStreamDoneEvent | RestoreRecordsStreamErrorEvent,
    viaHttpHandler = false
  ) => {
    const publish = vi.fn(async () => ok(undefined));
    const knownId = `rec${'a'.repeat(16)}`;
    const unknownId = `rec${'b'.repeat(16)}`;
    const time = new Date('2026-01-01T00:00:00Z');
    const snapshots = [
      { id: knownId, fields: {}, createdByActorType: 'user', createdByActorId: 'usrOriginal' },
      { id: unknownId, fields: {} },
    ];
    const rows = snapshots.map((snapshot, index) => ({
      id: `trashRow${index}`,
      recordId: snapshot.id,
      createdTime: time,
      snapshot: JSON.stringify(snapshot),
    }));
    let captured: RestoreRecordsStreamCommand | undefined;
    const execute = vi.fn(async (_context: unknown, command: RestoreRecordsStreamCommand) => {
      captured = command;
      expect(command.trustedCreatedActorsByRecordId?.get(knownId)).toEqual({
        type: 'user',
        id: 'usrOriginal',
      });
      expect(command.trustedCreatedActorsByRecordId?.get(unknownId)).toBeNull();
      const records: unknown[] = [];
      for await (const record of command.records) records.push(record);
      expect(records).toHaveLength(2);
      expect(records.every((record) => !Object.hasOwn(record as object, 'createdByActorId'))).toBe(
        true
      );
      return ok(
        (async function* () {
          const count = terminal.id === 'done' ? terminal.restoredCount : terminal.totalInserted;
          for (let i = 0; i < count; i++) {
            yield {
              id: 'progress',
              phase: 'restoring',
              batchIndex: i,
              insertedCount: 1,
              totalInserted: i + 1,
            };
          }
          yield terminal;
        })()
      );
    });
    const data = {
      tableTrash: {
        findUniqueOrThrow: async () => ({
          tableId,
          resourceType: TableTrashType.Record,
          snapshot: JSON.stringify([knownId, unknownId]),
          createdTime: time,
        }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      recordTrash: { findMany: async () => rows, deleteMany: vi.fn() },
    };
    const service = Object.create(TrashService.prototype) as {
      restoreTableResourceV2: TrashService['restoreTableResourceV2'];
      restoreRecordTableResourceV2Stream: (
        trashId: string,
        tableId: string
      ) => AsyncIterable<unknown>;
    };
    const stripDanglingLinks = vi.fn(async (_tableId: string, rows: unknown[]) => rows);
    Object.assign(service, {
      cls: { get: vi.fn() },
      assertTableWritable: vi.fn(),
      trashDataPrismaForTable: async () => data,
      permissionService: { validPermissions: vi.fn() },
      recordRestoreService: { stripDanglingLinks },
      v2ContainerService: {
        getContainerForTable: async () => ({
          resolve: (token: symbol) =>
            token === v2ShareDbTokens.presence ? { publish } : { execute },
        }),
      },
      v2ExecutionContextFactory: {
        createContext: async () => ({ initiator: { type: 'appUser', id: 'apuCurrent' } }),
      },
      trashDataPrismaTransactionForTable: async (
        _tableId: string,
        action: (prisma: typeof data) => Promise<void>
      ) => action(data),
      trashTombstoneClientForTable: async () => data,
      recordRemovalTombstoneService: { markRestored: vi.fn() },
    });
    if (viaHttpHandler) {
      Object.assign(service, {
        prismaService: {
          txClient: () => ({
            tableMeta: { findFirst: async () => ({ base: { spaceId: 'spc1', v2Enabled: true } }) },
          }),
        },
        canaryService: { shouldUseV2ForBaseWithReason: async () => ({ useV2: true }) },
      });
      await service.restoreTableResourceV2('opr' + 'a'.repeat(16), tableId);
      return { publish, cleanup: data.recordTrash.deleteMany };
    }
    for await (const event of service.restoreRecordTableResourceV2Stream(
      'trashOperation',
      tableId
    )) {
      void event;
    }
    expect(captured).toBeDefined();
    expect(stripDanglingLinks).toHaveBeenCalledWith(tableId, snapshots);
    expect(execute).toHaveBeenCalledOnce();
    return { publish, cleanup: data.recordTrash.deleteMany };
  };

  it.each([
    'authority_matrix.record_create_forbidden',
    'authority_matrix.record_create_fields_forbidden',
  ])('returns HTTP 403 when record restoration reports %s', async (code) => {
    await expect(
      runRestore(
        {
          id: 'error',
          phase: 'restoring',
          batchIndex: 0,
          totalInserted: 0,
          message: 'Record creation denied',
          code,
        },
        true
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it('keeps persisted creators and refreshes the grid once across committed batches', async () => {
    const { publish, cleanup } = await runRestore({ id: 'done', restoredCount: 2 });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(getActionTriggerChannel(tableId), [
      { actionKey: 'addRecord', payload: { tableId, skipRealtime: true } },
    ]);
  });

  it.each([0, 1])('refreshes only committed rows on failure after %i batches', async (count) => {
    const { publish, cleanup } = await runRestore({
      id: 'error',
      phase: 'restoring',
      batchIndex: count,
      totalInserted: count,
      message: 'Failed batch',
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(count ? 1 : 0);
  });
});
