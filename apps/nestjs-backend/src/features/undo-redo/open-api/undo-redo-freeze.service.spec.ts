import { HttpErrorCode } from '@teable/core';
import { createUndoRedoCommand, ok } from '@teable/v2-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUndoAdmissionFixture,
  type UndoAdmissionFixture,
} from '../../../../test/utils/undo-admission-fixture';
import { CustomHttpException } from '../../../custom.exception';
import { UndoRedoService } from './undo-redo.service';

describe('UndoRedoService write freeze', () => {
  let admission: UndoAdmissionFixture;
  beforeAll(async () => {
    admission = await createUndoAdmissionFixture();
  });
  afterAll(async () => {
    await admission?.close();
  });
  const freezeError = new CustomHttpException(
    'Space data database migration is in progress',
    HttpErrorCode.CONFLICT,
    {
      errorCode: 'SPACE_DATA_DB_MIGRATING',
      migrationJobId: 'sdmjxxx',
    }
  );
  const v2StackService = {
    applyUndo: vi.fn(),
    applyRedo: vi.fn(),
  };
  const v2ContainerService = {
    getContainerForTable: vi.fn(),
  };
  const v2ContextFactory = {
    createContext: vi.fn(),
  };
  const cls = {
    get: vi.fn(),
  };
  const migrationGuard = {
    assertTableWritable: vi.fn(),
  };
  const permissionService = {
    validPermissions: vi.fn(),
    undoCredentialFingerprint: vi.fn().mockResolvedValue('fixture-signature'),
  };

  const service = () =>
    new UndoRedoService(
      v2ContainerService as never,
      v2ContextFactory as never,
      cls as never,
      { dataPrismaForTable: vi.fn() } as never,
      { markRestored: vi.fn() } as never,
      permissionService as never,
      migrationGuard as never
    );

  beforeEach(async () => {
    vi.clearAllMocks();
    await admission.clear();
    migrationGuard.assertTableWritable.mockRejectedValue(freezeError);
  });

  it('rejects undo before starting v2 stack replay', async () => {
    await expect(service().undo('tblaaaaaaaaaaaaaaaa', 'winxxx')).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(cls.get).not.toHaveBeenCalled();
    expect(v2ContainerService.getContainerForTable).not.toHaveBeenCalled();
  });

  it('rejects redo before starting v2 stack replay', async () => {
    await expect(service().redo('tblaaaaaaaaaaaaaaaa', 'winxxx')).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(cls.get).not.toHaveBeenCalled();
    expect(v2ContainerService.getContainerForTable).not.toHaveBeenCalled();
  });

  it('rejects streaming undo and redo before starting stack replay', async () => {
    const undoIterator = service()
      .undoStream('tblaaaaaaaaaaaaaaaa', 'winxxx')
      [Symbol.asyncIterator]();
    const redoIterator = service()
      .redoStream('tblaaaaaaaaaaaaaaaa', 'winxxx')
      [Symbol.asyncIterator]();

    await expect(undoIterator.next()).rejects.toBe(freezeError);
    await expect(redoIterator.next()).rejects.toBe(freezeError);

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledTimes(2);
    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith('tblaaaaaaaaaaaaaaaa');
    expect(cls.get).not.toHaveBeenCalled();
    expect(v2ContainerService.getContainerForTable).not.toHaveBeenCalled();
  });

  it('allows non-migrating undo to continue through the v2 stack path', async () => {
    const tableId = 'tblaaaaaaaaaaaaaaaa';
    const command = createUndoRedoCommand('UpdateRecord', {
      tableId,
      recordId: 'recaaaaaaaaaaaaaaaa',
      fields: {},
      fieldKeyType: 'id',
      typecast: false,
    });

    migrationGuard.assertTableWritable.mockResolvedValue(undefined);
    v2ContainerService.getContainerForTable.mockResolvedValue(admission.container(v2StackService));
    v2ContextFactory.createContext.mockResolvedValue({ actorId: 'usrxxx' });
    v2StackService.applyUndo.mockResolvedValue(
      ok({
        scope: {},
        undoCommand: command,
        redoCommand: command,
        createdAt: new Date().toISOString(),
      })
    );

    await expect(service().undo(tableId, 'winxxx')).resolves.toEqual({
      body: {
        status: 'fulfilled',
      },
      engine: 'v2',
    });

    expect(migrationGuard.assertTableWritable).toHaveBeenCalledWith(tableId);
    expect(v2StackService.applyUndo).toHaveBeenCalledOnce();
  });
});
