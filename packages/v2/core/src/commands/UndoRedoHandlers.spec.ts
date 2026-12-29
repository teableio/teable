import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type { FieldUndoRedoReplayService } from '../application/services/FieldUndoRedoReplayService';
import type {
  UndoRedoReplayResult,
  UndoRedoStackReplayContext,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldName } from '../domain/table/fields/FieldName';
import type { Table } from '../domain/table/Table';
import { Table as TableAggregate } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { IExecutionContext } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import type { IFieldTrashRepository } from '../ports/FieldTrashRepository';
import type { ITableSchemaCoordination } from '../ports/TableSchemaCoordination';
import { createUndoRedoCommand, isSupportedUndoRedoCommandVersion } from '../ports/UndoRedoStore';
import { ApplyFieldSnapshotCommand } from './ApplyFieldSnapshotCommand';
import { ApplyFieldSnapshotHandler } from './ApplyFieldSnapshotHandler';
import { RedoCommand } from './RedoCommand';
import { RedoHandler } from './RedoHandler';
import { ReplayFieldTypeConversionCommand } from './ReplayFieldTypeConversionCommand';
import { ReplayFieldTypeConversionHandler } from './ReplayFieldTypeConversionHandler';
import { UndoCommand } from './UndoCommand';
import { UndoHandler } from './UndoHandler';

const buildContext = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('actor')._unsafeUnwrap(),
  windowId: 'window-1',
  requestId: 'req-1',
});

const buildTable = (): Table => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'b'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Undo Redo')._unsafeUnwrap();
  const fieldName = FieldName.create('Title')._unsafeUnwrap();

  const builder = TableAggregate.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder.field().singleLineText().withName(fieldName).primary().done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

class FakeUndoRedoService {
  undoCalls: Array<{ context: UndoRedoStackReplayContext; tableId: string; windowId?: string }> =
    [];
  redoCalls: Array<{ context: UndoRedoStackReplayContext; tableId: string; windowId?: string }> =
    [];
  undoReplay: UndoRedoReplayResult | null = null;
  redoReplay: UndoRedoReplayResult | null = null;

  async applyUndo(
    context: UndoRedoStackReplayContext,
    tableId: TableId,
    windowId?: string
  ): Promise<Result<UndoRedoReplayResult | null, DomainError>> {
    this.undoCalls.push({ context, tableId: tableId.toString(), windowId });
    return ok(this.undoReplay);
  }

  async applyRedo(
    context: UndoRedoStackReplayContext,
    tableId: TableId,
    windowId?: string
  ): Promise<Result<UndoRedoReplayResult | null, DomainError>> {
    this.redoCalls.push({ context, tableId: tableId.toString(), windowId });
    return ok(this.redoReplay);
  }
}

class FakeFieldUndoRedoReplayService {
  readonly calls: Array<{
    context: IExecutionContext;
    params: { baseId: string; tableId: string; snapshot: ApplyFieldSnapshotCommand['snapshot'] };
  }> = [];

  onReplay?: () => void;

  constructor(
    private readonly table: Table,
    private readonly failure?: DomainError
  ) {}

  async replay(
    context: IExecutionContext,
    params: { baseId: string; tableId: string; snapshot: ApplyFieldSnapshotCommand['snapshot'] }
  ): Promise<Result<Table, DomainError>> {
    this.calls.push({ context, params });
    this.onReplay?.();
    return this.failure ? err(this.failure) : ok(this.table);
  }
}

class FakeFieldTrashRepository {
  readonly deleted: Array<{ tableId: string; trashId: string }> = [];

  async deleteFieldTrash(
    _context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<void, DomainError>> {
    this.deleted.push({ tableId, trashId });
    return ok(undefined);
  }
}

describe('undo/redo commands and handlers', () => {
  it('creates undo and redo commands from valid raw input and rejects invalid table ids', () => {
    const tableId = `tbl${'z'.repeat(16)}`;

    const undo = UndoCommand.create({ tableId, windowId: 'window-1' });
    const redo = RedoCommand.create({ tableId });

    expect(undo.isOk()).toBe(true);
    expect(undo._unsafeUnwrap().tableId.toString()).toBe(tableId);
    expect(undo._unsafeUnwrap().windowId).toBe('window-1');
    expect(redo.isOk()).toBe(true);
    expect(redo._unsafeUnwrap().tableId.toString()).toBe(tableId);

    const invalidUndo = UndoCommand.create({ tableId: 'bad' });
    const invalidRedo = RedoCommand.create({ tableId: 'bad' });

    expect(invalidUndo.isErr()).toBe(true);
    expect(invalidUndo._unsafeUnwrapErr().message).toContain('Invalid');
    expect(invalidRedo.isErr()).toBe(true);
    expect(invalidRedo._unsafeUnwrapErr().message).toContain('Invalid');
  });

  it('delegates undo and redo handling to the undo/redo service', async () => {
    const context = buildContext();
    const replay = { entryCount: 3 };
    const service = new FakeUndoRedoService();
    service.undoReplay = replay;
    service.redoReplay = replay;
    const tableId = `tbl${'c'.repeat(16)}`;

    const undoHandler = new UndoHandler(service as unknown as UndoRedoStackService);
    const redoHandler = new RedoHandler(service as unknown as UndoRedoStackService);
    const undoCommand = UndoCommand.create({ tableId, windowId: 'window-2' })._unsafeUnwrap();
    const redoCommand = RedoCommand.create({ tableId })._unsafeUnwrap();

    const undoResult = await undoHandler.handle(context, undoCommand);
    const redoResult = await redoHandler.handle(context, redoCommand);

    expect(undoResult._unsafeUnwrap().replay).toBe(replay);
    expect(redoResult._unsafeUnwrap().replay).toBe(replay);
    expect(service.undoCalls).toHaveLength(1);
    expect(service.undoCalls[0]?.tableId).toBe(tableId);
    expect(service.undoCalls[0]?.windowId).toBe('window-2');
    expect(service.undoCalls[0]?.context.actorId).toBe(context.actorId);
    expect(service.undoCalls[0]?.context.windowId).toBe(context.windowId);
    expect(service.undoCalls[0]?.context.requestId).toBe(context.requestId);
    expect(service.redoCalls).toHaveLength(1);
    expect(service.redoCalls[0]?.tableId).toBe(tableId);
    expect(service.redoCalls[0]?.windowId).toBeUndefined();
    expect(service.redoCalls[0]?.context.actorId).toBe(context.actorId);
    expect(service.redoCalls[0]?.context.windowId).toBe(context.windowId);
    expect(service.redoCalls[0]?.context.requestId).toBe(context.requestId);
  });

  it('routes field snapshot replay commands through the replay service', async () => {
    const context = buildContext();
    const table = buildTable();
    const replayService = new FakeFieldUndoRedoReplayService(table);
    const trashRepository = new FakeFieldTrashRepository();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const fieldId = table.getFields()[0]!.id().toString();
    const snapshot = {
      field: {
        id: fieldId,
        name: 'Title',
        type: 'singleLineText' as const,
      },
      views: [],
    };

    const applyHandler = new ApplyFieldSnapshotHandler(
      replayService as unknown as FieldUndoRedoReplayService,
      trashRepository as unknown as IFieldTrashRepository
    );
    const replayHandler = new ReplayFieldTypeConversionHandler(
      replayService as unknown as FieldUndoRedoReplayService
    );

    const applyCommand = ApplyFieldSnapshotCommand.create({
      baseId,
      tableId,
      snapshot,
    })._unsafeUnwrap();
    const replayCommand = ReplayFieldTypeConversionCommand.create({
      baseId,
      tableId,
      snapshot: {
        ...snapshot,
        records: [{ recordId: `rec${'e'.repeat(16)}`, value: 'restored' }],
      },
    })._unsafeUnwrap();

    const applyResult = await applyHandler.handle(context, applyCommand);
    const replayResult = await replayHandler.handle(context, replayCommand);

    expect(applyResult._unsafeUnwrap().table).toBe(table);
    expect(replayResult._unsafeUnwrap().table).toBe(table);
    expect(trashRepository.deleted).toEqual([]);
    expect(replayService.calls).toHaveLength(2);
    expect(replayService.calls[0]?.params).toEqual({ baseId, tableId, snapshot });
    expect(replayService.calls[1]?.params.snapshot.records).toEqual([
      { recordId: `rec${'e'.repeat(16)}`, value: 'restored' },
    ]);
  });

  it('consumes the delete trash entry after restoring the field', async () => {
    const context = buildContext();
    const table = buildTable();
    const replayService = new FakeFieldUndoRedoReplayService(table);
    const trashRepository = new FakeFieldTrashRepository();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const fieldId = table.getFields()[0]!.id().toString();
    const trashId = 'trash-field-delete-1';

    const applyHandler = new ApplyFieldSnapshotHandler(
      replayService as unknown as FieldUndoRedoReplayService,
      trashRepository as unknown as IFieldTrashRepository
    );
    const applyCommand = ApplyFieldSnapshotCommand.create({
      baseId,
      tableId,
      trashId,
      snapshot: {
        field: { id: fieldId, name: 'Title', type: 'singleLineText' as const },
        views: [],
      },
    })._unsafeUnwrap();

    const applyResult = await applyHandler.handle(context, applyCommand);

    expect(applyResult._unsafeUnwrap().table).toBe(table);
    expect(trashRepository.deleted).toEqual([{ tableId, trashId }]);
  });

  it('versions trash-aware field commands above what older workers accept', () => {
    const baseId = `bse${'v'.repeat(16)}`;
    const tableId = `tbl${'v'.repeat(16)}`;
    const fieldId = `fld${'v'.repeat(16)}`;
    const snapshot = {
      field: { id: fieldId, name: 'Title', type: 'singleLineText' as const },
      views: [],
    };

    const plainSnapshot = createUndoRedoCommand('ApplyFieldSnapshot', {
      baseId,
      tableId,
      snapshot,
    });
    const trashSnapshot = createUndoRedoCommand('ApplyFieldSnapshot', {
      baseId,
      tableId,
      snapshot,
      trashId: 'trash-field-1',
    });
    const plainDelete = createUndoRedoCommand('DeleteField', { baseId, tableId, fieldId });
    const trashDelete = createUndoRedoCommand('DeleteField', {
      baseId,
      tableId,
      fieldId,
      trashId: 'trash-field-1',
    });
    const plainDeleteMany = createUndoRedoCommand('DeleteFields', {
      baseId,
      tableId,
      fieldIds: [fieldId],
    });
    const trashDeleteMany = createUndoRedoCommand('DeleteFields', {
      baseId,
      tableId,
      fieldIds: [fieldId],
      trashId: 'trash-field-1',
    });

    expect(plainSnapshot.version).toBe(1);
    expect(trashSnapshot.version).toBe(2);
    expect(plainDelete.version).toBe(1);
    expect(trashDelete.version).toBe(2);
    expect(plainDeleteMany.version).toBe(1);
    expect(trashDeleteMany.version).toBe(2);
    // Entries written before the trash-aware replay stay readable.
    expect(isSupportedUndoRedoCommandVersion({ ...trashSnapshot, version: 1 })).toBe(true);
    expect(isSupportedUndoRedoCommandVersion(trashSnapshot)).toBe(true);
    expect(isSupportedUndoRedoCommandVersion({ ...trashDeleteMany, version: 1 })).toBe(true);
  });

  it.each([undefined, 'trash-link'])(
    'requires reciprocal-aware replay with trash %s',
    (trashId) => {
      const symmetricFieldId = `fld${'r'.repeat(16)}`;
      const command = createUndoRedoCommand('ApplyFieldSnapshot', {
        baseId: `bse${'a'.repeat(16)}`,
        tableId: `tbl${'b'.repeat(16)}`,
        trashId,
        snapshot: {
          field: {
            id: `fld${'l'.repeat(16)}`,
            name: 'Project',
            type: 'link',
            options: {
              relationship: 'manyOne',
              foreignTableId: `tbl${'c'.repeat(16)}`,
              symmetricFieldId,
            },
          },
          symmetricField: { id: symmetricFieldId, name: 'Tasks', description: null, views: [] },
          views: [],
        },
      });
      expect(command.version).toBe(3);
      expect(isSupportedUndoRedoCommandVersion(command)).toBe(true);
      expect(isSupportedUndoRedoCommandVersion({ ...command, version: 4 })).toBe(false);
    }
  );

  it('validates field snapshot replay input before handler execution', () => {
    const invalidSnapshot = ApplyFieldSnapshotCommand.create({
      baseId: `bse${'f'.repeat(16)}`,
      tableId: `tbl${'f'.repeat(16)}`,
      snapshot: {
        field: {
          id: `fld${'g'.repeat(16)}`,
          name: 'Broken',
          type: 'singleLineText',
        },
        views: [{}],
      },
    });

    expect(invalidSnapshot.isErr()).toBe(true);
    expect(invalidSnapshot._unsafeUnwrapErr().message).toContain('Invalid');
  });

  it('consumes the trash row only after a successful field snapshot replay', async () => {
    const context = buildContext();
    const table = buildTable();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const snapshot = {
      field: {
        id: table.getFields()[0]!.id().toString(),
        name: 'Title',
        type: 'singleLineText' as const,
      },
      views: [],
    };
    const order: string[] = [];
    const deleteFieldTrash = vi.fn(async () => {
      order.push('consume');
      return ok(undefined);
    });
    const trashRepository = {
      getFieldTrash: vi.fn(),
      deleteFieldTrashIfCurrent: vi.fn(),
      deleteFieldTrash,
    } as unknown as IFieldTrashRepository;
    const replayService = new FakeFieldUndoRedoReplayService(table);
    replayService.onReplay = () => order.push('replay');
    const handler = new ApplyFieldSnapshotHandler(
      replayService as unknown as FieldUndoRedoReplayService,
      trashRepository
    );
    const command = ApplyFieldSnapshotCommand.create({
      baseId,
      tableId,
      snapshot,
      trashId: 'optrhRestore01',
    })._unsafeUnwrap();

    const result = await handler.handle(context, command);

    expect(result.isOk()).toBe(true);
    expect(order).toEqual(['replay', 'consume']);
    expect(deleteFieldTrash).toHaveBeenCalledTimes(1);
    // The lease wrapper passes a scoped copy of the context; match what the
    // repository reads instead of the absent symbol.
    expect(deleteFieldTrash).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: context.actorId,
        requestId: context.requestId,
        windowId: context.windowId,
      }),
      tableId,
      'optrhRestore01'
    );
  });

  it('does not consume the trash row when the field snapshot replay fails', async () => {
    const context = buildContext();
    const table = buildTable();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const snapshot = {
      field: {
        id: table.getFields()[0]!.id().toString(),
        name: 'Title',
        type: 'singleLineText' as const,
      },
      views: [],
    };
    const deleteFieldTrash = vi.fn(async () => ok(undefined));
    const trashRepository = {
      getFieldTrash: vi.fn(),
      deleteFieldTrashIfCurrent: vi.fn(),
      deleteFieldTrash,
    } as unknown as IFieldTrashRepository;
    const handler = new ApplyFieldSnapshotHandler(
      new FakeFieldUndoRedoReplayService(
        table,
        domainError.conflict({ message: 'Field changed during replay' })
      ) as unknown as FieldUndoRedoReplayService,
      trashRepository
    );
    const command = ApplyFieldSnapshotCommand.create({
      baseId,
      tableId,
      snapshot,
      trashId: 'optrhRestore01',
    })._unsafeUnwrap();

    const result = await handler.handle(context, command);

    expect(result.isErr()).toBe(true);
    expect(deleteFieldTrash).not.toHaveBeenCalled();
  });

  it('takes the table lease only for a leaf that consumes a trash row', async () => {
    const context = buildContext();
    const table = buildTable();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const snapshot = {
      field: {
        id: table.getFields()[0]!.id().toString(),
        name: 'Title',
        type: 'singleLineText' as const,
      },
      views: [],
    };
    const order: string[] = [];
    const release = vi.fn(async () => {
      order.push('release');
    });
    const coordination = {
      acquire: vi.fn(async (_context: IExecutionContext, tableIds: ReadonlyArray<string>) => {
        order.push('acquire');
        return ok({
          mode: 'exclusive' as const,
          tableIds: [...tableIds],
          release,
        });
      }),
    } as unknown as ITableSchemaCoordination;
    const replayService = new FakeFieldUndoRedoReplayService(table);
    replayService.onReplay = () => order.push('replay');
    const trashRepository = {
      getFieldTrash: vi.fn(),
      deleteFieldTrashIfCurrent: vi.fn(),
      deleteFieldTrash: vi.fn(async () => {
        order.push('consume');
        return ok(undefined);
      }),
    } as unknown as IFieldTrashRepository;
    const handler = new ApplyFieldSnapshotHandler(
      replayService as unknown as FieldUndoRedoReplayService,
      trashRepository,
      coordination
    );

    const schemaOnly = await handler.handle(
      context,
      ApplyFieldSnapshotCommand.create({ baseId, tableId, snapshot })._unsafeUnwrap()
    );
    expect(schemaOnly.isOk()).toBe(true);
    expect(coordination.acquire).not.toHaveBeenCalled();

    order.length = 0;
    const consuming = await handler.handle(
      context,
      ApplyFieldSnapshotCommand.create({
        baseId,
        tableId,
        snapshot,
        trashId: 'optrhRestore01',
      })._unsafeUnwrap()
    );
    expect(consuming.isOk()).toBe(true);
    expect(order).toEqual(['acquire', 'replay', 'consume', 'release']);
  });
});
