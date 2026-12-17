import { HttpErrorCode } from '@teable/core';
import {
  ActorId,
  createUndoRedoCommand,
  domainError,
  err,
  MemoryUndoRedoStore,
  ok,
  TableId,
  UndoRedoStackService,
} from '@teable/v2-core';
import type {
  UndoEntry,
  UndoEntryInput,
  UndoRedoCommandLeafData,
  UndoRedoReplayOptions,
} from '@teable/v2-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUndoAdmissionFixture,
  type UndoAdmissionFixture,
} from '../../../../test/utils/undo-admission-fixture';
import { CustomHttpException } from '../../../custom.exception';
import { UndoRedoService } from './undo-redo.service';

const tableId = `tbl${'a'.repeat(16)}`;
const windowId = 'winxxx';
const denied = new CustomHttpException(
  'not allowed to operate record|create on tblxxx',
  HttpErrorCode.RESTRICTED_RESOURCE
);

describe('UndoRedoService permission gate', () => {
  let admission: UndoAdmissionFixture;
  beforeAll(async () => {
    admission = await createUndoAdmissionFixture();
  });
  beforeEach(async () => {
    await admission.clear();
  });
  afterAll(async () => {
    await admission?.close();
  });
  const clsStore: Record<string, unknown> = {};
  const cls = {
    get: vi.fn((key: string) => clsStore[key]),
  };
  const permissionService = {
    validPermissions: vi.fn(),
    undoCredentialFingerprint: vi.fn().mockResolvedValue('fixture-signature'),
  };
  const v2StackService = { applyUndo: vi.fn(), applyRedo: vi.fn() };
  const v2ContainerService = {
    getContainerForTable: vi.fn(async () => admission.container(v2StackService)),
  };
  const v2ContextFactory = {
    createContext: vi.fn().mockResolvedValue({ actorId: 'usrxxx' }),
  };

  const permissionResolver = { resolveTableActions: vi.fn() };
  const txClient = { tx: 'data' };
  const dataPrisma = { txClient: () => txClient };
  const dataDbClientManager = { dataPrismaForTable: vi.fn().mockResolvedValue(dataPrisma) };
  const recordRemovalTombstoneService = { markRestored: vi.fn() };

  const service = (resolver?: typeof permissionResolver) =>
    new UndoRedoService(
      v2ContainerService as never,
      v2ContextFactory as never,
      cls as never,
      dataDbClientManager as never,
      recordRemovalTombstoneService as never,
      permissionService as never,
      undefined,
      resolver as never
    );

  beforeEach(() => {
    vi.clearAllMocks();
    dataDbClientManager.dataPrismaForTable.mockResolvedValue(dataPrisma);
    for (const key of Object.keys(clsStore)) {
      delete clsStore[key];
    }
    clsStore['user.id'] = 'usrxxx';
    clsStore['accessTokenId'] = 'acc_token';
    v2ContainerService.getContainerForTable
      .mockReset()
      .mockResolvedValue({ resolve: () => v2StackService });
    v2ContextFactory.createContext.mockReset().mockResolvedValue({ actorId: 'usrxxx' });
  });

  describe('v2 engine', () => {
    const entry: UndoEntryInput = {
      scope: {
        actorId: ActorId.create('usrxxx')._unsafeUnwrap(),
        tableId: TableId.create(tableId)._unsafeUnwrap(),
        windowId,
      },
      undoCommand: createUndoRedoCommand('RestoreRecords', {
        tableId,
        records: [{ recordId: `rec${'a'.repeat(16)}`, fields: {} }],
      }),
      redoCommand: createUndoRedoCommand('DeleteRecords', {
        tableId,
        recordIds: [`rec${'a'.repeat(16)}`],
      }),
      createdAt: new Date().toISOString(),
    };

    // Stand-in for the engine: runs the host veto the way applyStackEntry does
    // and reports whether the entry would have been replayed.
    const engineReplay = async (
      options: UndoRedoReplayOptions | undefined,
      mode: 'undo' | 'redo'
    ) => {
      const veto = await options?.beforeReplay?.(entry, mode);
      if (veto?.isErr()) {
        return err(veto.error);
      }
      await options?.onEntryReplayed?.(entry, mode);
      return ok({ entryCount: 1 });
    };

    beforeEach(() => {
      v2ContainerService.getContainerForTable.mockResolvedValue(
        admission.container(v2StackService)
      );
      v2StackService.applyUndo.mockImplementation((_ctx, _tableId, _windowId, options) =>
        engineReplay(options, 'undo')
      );
      v2StackService.applyRedo.mockImplementation((_ctx, _tableId, _windowId, options) =>
        engineReplay(options, 'redo')
      );
    });

    it.each(['role', 'token'] as const)(
      'rechecks %s revocation after append without replaying writes',
      async (revoked) => {
        const store = new MemoryUndoRedoStore();
        (await store.append(entry.scope, entry))._unsafeUnwrap();
        const execute = vi.fn();
        const stack = new UndoRedoStackService(store, { execute } as never);
        v2ContainerService.getContainerForTable.mockResolvedValue(
          admission.container(stack, store)
        );
        v2ContextFactory.createContext.mockResolvedValue({ actorId: entry.scope.actorId });

        // The history was accepted before this request. Current authority is
        // resolved only now, never retained in the persisted history entry.
        clsStore['accessTokenId'] = revoked === 'token' ? 'revoked_token' : 'acc_token';
        permissionService.validPermissions.mockRejectedValueOnce(denied);
        await expect(service().undo(tableId, windowId)).rejects.toBe(denied);

        expect(permissionService.validPermissions).toHaveBeenCalledWith(
          tableId,
          ['record|create'],
          clsStore['accessTokenId']
        );
        expect(execute).not.toHaveBeenCalled();
        expect((await store.list(entry.scope))._unsafeUnwrap()).toEqual([entry]);
        const reservation = (await store.reserve(entry.scope, 'undo'))._unsafeUnwrap();
        expect(reservation?.executedLeafIndex).toBe(0);
        expect(reservation?.entryCount).toBe(1);
      }
    );

    it.each(['matrix', 'share'] as const)(
      'honors current %s grants after append',
      async (authority) => {
        const store = new MemoryUndoRedoStore();
        (await store.append(entry.scope, entry))._unsafeUnwrap();
        const execute = vi.fn();
        const stack = new UndoRedoStackService(store, { execute } as never);
        v2ContainerService.getContainerForTable.mockResolvedValue(
          admission.container(stack, store)
        );
        v2ContextFactory.createContext.mockResolvedValue({ actorId: entry.scope.actorId });

        if (authority === 'share') {
          clsStore['shareViewId'] = `viw${'a'.repeat(16)}`;
          clsStore['permissions'] = ['table|read'];
        } else {
          permissionResolver.resolveTableActions.mockResolvedValueOnce(['table|read']);
        }
        await expect(service(permissionResolver).undo(tableId, windowId)).rejects.toMatchObject({
          code: HttpErrorCode.RESTRICTED_RESOURCE,
        });
        expect(permissionService.validPermissions).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        expect((await store.list(entry.scope))._unsafeUnwrap()).toEqual([entry]);
        if (authority === 'share') {
          expect(permissionResolver.resolveTableActions).not.toHaveBeenCalled();
        } else {
          expect(permissionResolver.resolveTableActions).toHaveBeenCalledWith(tableId);
        }
      }
    );

    it('vetoes the whole group before writes when a later entry loses permission', async () => {
      const store = new MemoryUndoRedoStore();
      const groupId = 'permission-group';
      const update = createUndoRedoCommand('UpdateRecord', {
        tableId,
        recordId: `rec${'a'.repeat(16)}`,
        fields: {},
        fieldKeyType: 'id',
        typecast: false,
      });
      const earlier: UndoEntry = {
        ...entry,
        groupId,
        undoCommand: update,
        redoCommand: update,
      };
      const latest: UndoEntry = { ...entry, groupId };
      (
        await store.append(entry.scope, { ...earlier, groupId, groupPosition: 'start' })
      )._unsafeUnwrap();
      (
        await store.append(entry.scope, { ...latest, groupId, groupPosition: 'continue' })
      )._unsafeUnwrap();
      const execute = vi.fn();
      const stack = new UndoRedoStackService(store, { execute } as never);
      v2ContainerService.getContainerForTable.mockResolvedValue(admission.container(stack, store));
      v2ContextFactory.createContext.mockResolvedValue({ actorId: entry.scope.actorId });
      permissionService.validPermissions
        .mockReset()
        .mockResolvedValueOnce(['record|create'])
        .mockRejectedValueOnce(denied);

      await expect(service().undo(tableId, windowId)).rejects.toBe(denied);

      expect(permissionService.validPermissions).toHaveBeenNthCalledWith(
        1,
        tableId,
        ['record|create'],
        'acc_token'
      );
      expect(permissionService.validPermissions).toHaveBeenNthCalledWith(
        2,
        tableId,
        ['record|update'],
        'acc_token'
      );
      expect(execute).not.toHaveBeenCalled();
      expect((await store.list(entry.scope))._unsafeUnwrap()).toEqual([earlier, latest]);
      const reservation = (await store.reserve(entry.scope, 'undo'))._unsafeUnwrap();
      expect(reservation?.entryCount).toBe(2);
      expect(reservation?.executedLeafIndex).toBe(0);
    });

    it('vetoes the reserved entry through the engine hook and answers 403', async () => {
      permissionService.validPermissions.mockRejectedValue(denied);

      await expect(service().undo(tableId, windowId)).rejects.toBe(denied);

      expect(permissionService.validPermissions).toHaveBeenCalledWith(
        tableId,
        ['record|create'],
        'acc_token'
      );
    });

    it('lets a permitted replay through', async () => {
      permissionService.validPermissions.mockResolvedValue(['record|delete']);

      await expect(service().redo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
        engine: 'v2',
      });
      expect(permissionService.validPermissions).toHaveBeenCalledWith(
        tableId,
        ['record|delete'],
        'acc_token'
      );
    });

    it('surfaces a refusal on the stream as an error event without engine attribution', async () => {
      permissionService.validPermissions.mockRejectedValue(denied);

      const events = [];
      for await (const event of service().undoStream(tableId, windowId)) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          id: 'error',
          mode: 'undo',
          message: denied.message,
          code: HttpErrorCode.RESTRICTED_RESOURCE,
        },
      ]);
    });

    it('keeps reporting engine failures as failed replays', async () => {
      v2StackService.applyUndo.mockResolvedValue(
        err(domainError.unexpected({ message: 'replay failed' }))
      );

      await expect(service().undo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'failed', errorMessage: 'replay failed' },
        engine: 'v2',
      });
    });

    it('carries the translation of a localized refusal on the stream', async () => {
      const localizedDenied = new CustomHttpException(
        denied.message,
        HttpErrorCode.RESTRICTED_RESOURCE,
        { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
      );
      permissionService.validPermissions.mockRejectedValue(localizedDenied);

      const events = [];
      for await (const event of service().undoStream(tableId, windowId)) {
        events.push(event);
      }

      expect(events).toEqual([
        expect.objectContaining({
          id: 'error',
          code: HttpErrorCode.RESTRICTED_RESOURCE,
          localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' },
        }),
      ]);
    });

    it('carries the domain error translation of a failed replay', async () => {
      const localization = { i18nKey: 'httpErrors.table.nameRequired' } as const;
      const failure = () =>
        err(domainError.validation({ message: 'Invalid TableName', localization }));
      v2StackService.applyUndo.mockResolvedValue(failure());

      await expect(service().undo(tableId, windowId)).resolves.toMatchObject({
        body: {
          status: 'failed',
          errorMessage: 'Invalid TableName',
          errorLocalization: localization,
        },
      });

      v2StackService.applyUndo.mockResolvedValue(failure());
      const events = [];
      for await (const event of service().undoStream(tableId, windowId)) {
        events.push(event);
      }
      expect(events.at(-1)).toMatchObject({
        id: 'error',
        engine: 'v2',
        message: 'Invalid TableName',
        localization,
      });
    });

    it('marks cold tombstones restored on both undo and redo when RestoreRecords replays', async () => {
      const restoredId = `rec${'a'.repeat(16)}`;
      const redoRestoreEntry: UndoEntryInput = {
        scope: entry.scope,
        undoCommand: createUndoRedoCommand('DeleteRecords', {
          tableId,
          recordIds: [restoredId],
        }),
        redoCommand: createUndoRedoCommand('RestoreRecords', {
          tableId,
          records: [{ recordId: restoredId, fields: {} }],
        }),
        createdAt: new Date().toISOString(),
      };

      v2StackService.applyUndo.mockImplementation((_ctx, _tableId, _windowId, options) =>
        engineReplay(options, 'undo')
      );
      permissionService.validPermissions.mockResolvedValue([]);
      await expect(service().undo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
      });
      expect(recordRemovalTombstoneService.markRestored).toHaveBeenCalledWith(txClient, tableId, [
        restoredId,
      ]);

      vi.clearAllMocks();
      permissionService.validPermissions.mockResolvedValue([]);
      v2StackService.applyRedo.mockImplementation(async (_ctx, _tableId, _windowId, options) => {
        const veto = await options?.beforeReplay?.(redoRestoreEntry, 'redo');
        if (veto?.isErr()) {
          return err(veto.error);
        }
        await options?.onEntryReplayed?.(redoRestoreEntry, 'redo');
        return ok({ entryCount: 1 });
      });

      await expect(service().redo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
      });
      expect(recordRemovalTombstoneService.markRestored).toHaveBeenCalledWith(txClient, tableId, [
        restoredId,
      ]);
    });

    it('fails closed when a v2 replay entry has no action mapping', async () => {
      const unknownLeaf = {
        type: 'UnknownReplayCommand',
        version: 1,
        payload: {},
      } as unknown as UndoRedoCommandLeafData;
      const unknownEntry: UndoEntryInput = {
        ...entry,
        undoCommand: unknownLeaf,
        redoCommand: unknownLeaf,
      };
      v2StackService.applyUndo.mockImplementation(async (_ctx, _tableId, _windowId, options) => {
        const veto = await options?.beforeReplay?.(unknownEntry, 'undo');
        if (veto?.isErr()) {
          return err(veto.error);
        }
        return ok({ entryCount: 1 });
      });

      await expect(service(permissionResolver).undo(tableId, windowId)).rejects.toMatchObject({
        code: HttpErrorCode.RESTRICTED_RESOURCE,
        data: { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } },
      });
      expect(permissionService.validPermissions).not.toHaveBeenCalled();
      expect(permissionResolver.resolveTableActions).not.toHaveBeenCalled();
    });

    it('lets share-scoped replays pass without permissionService when cls permissions satisfy actions', async () => {
      clsStore['shareViewId'] = `viw${'a'.repeat(16)}`;
      clsStore['permissions'] = ['record|create'];

      await expect(service(permissionResolver).undo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
        engine: 'v2',
      });
      expect(permissionService.validPermissions).not.toHaveBeenCalled();
      expect(permissionResolver.resolveTableActions).not.toHaveBeenCalled();
    });

    it('lets matrix-resolved actions override base role without falling through to permissionService', async () => {
      permissionResolver.resolveTableActions.mockResolvedValueOnce(['record|create']);

      await expect(service(permissionResolver).undo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
        engine: 'v2',
      });
      expect(permissionResolver.resolveTableActions).toHaveBeenCalledWith(tableId);
      expect(permissionService.validPermissions).not.toHaveBeenCalled();
    });

    it('falls back to permissionService when permissionResolver returns undefined', async () => {
      permissionResolver.resolveTableActions.mockResolvedValueOnce(undefined);
      permissionService.validPermissions.mockResolvedValueOnce(['record|create']);

      await expect(service(permissionResolver).undo(tableId, windowId)).resolves.toMatchObject({
        body: { status: 'fulfilled' },
        engine: 'v2',
      });
      expect(permissionResolver.resolveTableActions).toHaveBeenCalledWith(tableId);
      expect(permissionService.validPermissions).toHaveBeenCalledWith(
        tableId,
        ['record|create'],
        'acc_token'
      );
    });
  });
});
