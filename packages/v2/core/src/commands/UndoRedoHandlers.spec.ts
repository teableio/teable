import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type {
  FieldTypeNow,
  FieldUndoRedoReplayService,
} from '../application/services/FieldUndoRedoReplayService';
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
import { ViewQueryDefaults } from '../domain/table/views/ViewQueryDefaults';
import type { IExecutionContext } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import type {
  FieldTrashLaterDelete,
  FieldTrashRecordValues,
  FieldTrashRestored,
  FieldTrashRestoreStep,
  IFieldTrashRepository,
} from '../ports/FieldTrashRepository';
import { fieldTrashValuesMissing, loadedFieldTrashValues } from '../ports/FieldTrashRepository';
import type {
  ITableSchemaCoordination,
  TableSchemaCoordinationMode,
} from '../ports/TableSchemaCoordination';
import {
  createUndoRedoCommand,
  isSupportedUndoRedoCommandVersion,
  type UndoRedoFieldRecordValue,
} from '../ports/UndoRedoStore';
import { ApplyFieldSnapshotCommand } from './ApplyFieldSnapshotCommand';
import { ApplyFieldSnapshotHandler } from './ApplyFieldSnapshotHandler';
import { ApplyFieldSnapshotsCommand } from './ApplyFieldSnapshotsCommand';
import { ApplyFieldSnapshotsHandler } from './ApplyFieldSnapshotsHandler';
import { ConsumeFieldTrashCommand } from './ConsumeFieldTrashCommand';
import { ConsumeFieldTrashHandler } from './ConsumeFieldTrashHandler';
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

  /** Values that are read by pages are noted as the records of the snapshot. */
  async replay(
    context: IExecutionContext,
    params: {
      baseId: string;
      tableId: string;
      snapshot: ApplyFieldSnapshotCommand['snapshot'];
      values?: FieldTrashRecordValues;
    }
  ): Promise<Result<Table, DomainError>> {
    const { values, snapshot } = params;
    const records: UndoRedoFieldRecordValue[] = [];
    for await (const page of values?.pages(context) ?? []) records.push(...page._unsafeUnwrap());
    this.calls.push({
      context,
      params: { ...params, snapshot: values ? { ...snapshot, records } : snapshot },
    });
    this.onReplay?.();
    return this.failure ? err(this.failure) : ok(this.table);
  }

  /** The types of the fields the table has before the undo. */
  typesBefore = new Map<string, string>();
  readonly constrained: string[] = [];

  async fieldTypes(): Promise<Result<ReadonlyMap<string, FieldTypeNow>, DomainError>> {
    return ok(
      new Map([...this.typesBefore].map(([id, type]) => [id, { type, isMultipleUser: false }]))
    );
  }

  /** The links whose other half is another field by now. */
  readonly withoutOtherHalf = new Set<string>();

  async isOtherHalfTaken(
    _context: IExecutionContext,
    field: ApplyFieldSnapshotCommand['snapshot']['field']
  ): Promise<Result<boolean, DomainError>> {
    return ok(this.withoutOtherHalf.has(field.id));
  }

  async replayConstraints(
    _context: IExecutionContext,
    params: { field: ApplyFieldSnapshotCommand['snapshot']['field'] }
  ): Promise<Result<Table, DomainError>> {
    this.constrained.push(params.field.id);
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

  it.each<[string, string | undefined, boolean, unknown[] | undefined, 'field' | undefined]>([
    ['is not there', undefined, true, [null, 5], undefined],
    ['is there', 'number', true, [5], 'field'],
    ['is there, converted', 'singleLineText', true, undefined, 'field'],
    ['is there, and another change of it is redone', 'number', false, [null, 5], undefined],
  ])(
    'replays the snapshot of a field that %s',
    async (_where, typeNow, isCreationRedo, written, keeps) => {
      const table = buildTable();
      const [baseId, tableId] = [table.baseId().toString(), table.id().toString()];
      const replayService = new FakeFieldUndoRedoReplayService(table);
      const id = `fld${'k'.repeat(16)}`;
      if (typeNow) replayService.typesBefore = new Map([[id, typeNow]]);
      const handler = new ApplyFieldSnapshotHandler(
        replayService as unknown as FieldUndoRedoReplayService,
        new FakeFieldTrashRepository() as unknown as IFieldTrashRepository
      );
      const snapshot = {
        field: { id, name: 'Made', type: 'number' as const },
        views: [],
        records: [null, 5].map((value, index) => ({
          recordId: `rec${String(index).repeat(16)}`,
          value,
        })),
      };
      const command = ApplyFieldSnapshotCommand.create(
        { baseId, tableId, snapshot },
        { isCreationRedo }
      )._unsafeUnwrap();

      expect((await handler.handle(buildContext(), command)).isOk()).toBe(true);
      const [{ params }] = replayService.calls;
      expect(params.snapshot.records?.map(({ value }) => value)).toEqual(written);
      expect(params).toMatchObject({ snapshot: { field: snapshot.field } });
      expect((params as { keeps?: string }).keeps).toBe(keeps);
    }
  );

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

    const valuesInTrash = createUndoRedoCommand('ApplyFieldSnapshots', {
      baseId,
      tableId,
      snapshots: [snapshot],
      recordValuesTrashId: 'trash-field-1',
      valueFieldIds: [fieldId],
    });

    expect(plainSnapshot.version).toBe(1);
    expect(trashSnapshot.version).toBe(2);
    expect(valuesInTrash.version).toBe(1);
    expect(plainDelete.version).toBe(1);
    expect(trashDelete.version).toBe(2);
    expect(plainDeleteMany.version).toBe(1);
    expect(trashDeleteMany.version).toBe(2);
    // Entries written before the trash-aware replay stay readable.
    expect(isSupportedUndoRedoCommandVersion({ ...trashSnapshot, version: 1 })).toBe(true);
    expect(isSupportedUndoRedoCommandVersion(trashSnapshot)).toBe(true);
    expect(isSupportedUndoRedoCommandVersion(valuesInTrash)).toBe(true);
    // A worker that knows trash rows but not copied values must not restore an empty field.
    expect(isSupportedUndoRedoCommandVersion({ ...valuesInTrash, type: 'NotKnownHere' })).toBe(
      false
    );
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

  it('takes the query of a view as the view keeps it, with an empty group of conditions', () => {
    const [baseId, tableId] = [`bse${'f'.repeat(16)}`, `tbl${'f'.repeat(16)}`];
    const id = `fld${'g'.repeat(16)}`;
    const query = {
      filter: {
        conjunction: 'and' as const,
        items: [
          { fieldId: id, operator: 'isEmpty' as const, value: null },
          { conjunction: 'or' as const, items: [] },
        ],
      },
    };
    expect(ViewQueryDefaults.create(query)._unsafeUnwrap().toDto()).toEqual(query);

    const snapshot = {
      field: { id, name: 'Title', type: 'singleLineText' as const },
      views: [{ viewId: `viw${'g'.repeat(16)}`, columnMeta: {}, query }],
    };
    for (const command of [ApplyFieldSnapshotCommand, ReplayFieldTypeConversionCommand]) {
      const created = command.create({ baseId, tableId, snapshot })._unsafeUnwrap();
      expect(created.snapshot.views[0]?.query).toEqual(query);
    }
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
      getFieldTrashRecordValues: vi.fn(),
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

  describe('ApplyFieldSnapshots', () => {
    const table = buildTable();
    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    const fieldIds = ['a', 'b', 'c'].map((letter) => `fld${letter.repeat(16)}`) as [
      string,
      string,
      string,
    ];
    const number = (id: string, name: string) => ({ id, name, type: 'number' as const });
    const setup = (restored: ReadonlyArray<readonly [string, FieldTrashRestored]> = []) => {
      const repository = {
        getFieldTrashRestoredFields: vi.fn(
          async (): Promise<Result<ReadonlyMap<string, FieldTrashRestored>, DomainError>> =>
            ok(new Map(restored))
        ),
        getFieldTrashLaterDeletes: vi.fn(
          async (): Promise<Result<ReadonlyMap<string, FieldTrashLaterDelete>, DomainError>> =>
            ok(new Map())
        ),
        markFieldTrashFieldRestored: vi.fn(async () => ok(undefined)),
        getFieldTrashRecordValues: vi.fn(
          async (
            _context: unknown,
            _tableId: string,
            trashId: string,
            id: string
          ): Promise<Result<FieldTrashRecordValues, DomainError>> =>
            ok(
              loadedFieldTrashValues([
                { recordId: 'recValueInTrash01', value: `value of ${id} in ${trashId}` },
              ])
            )
        ),
        noteDeletedFields: vi.fn(async (): Promise<Result<number | undefined, DomainError>> =>
          ok(undefined)
        ),
      };
      const replayService = new FakeFieldUndoRedoReplayService(table);
      const handler = new ApplyFieldSnapshotsHandler(
        replayService as unknown as FieldUndoRedoReplayService,
        repository as unknown as IFieldTrashRepository
      );
      const run = (
        fields: ReadonlyArray<ApplyFieldSnapshotCommand['snapshot']['field']>,
        valueFieldIds: ReadonlyArray<string> = fields.map((field) => field.id),
        rest: Omit<ApplyFieldSnapshotCommand['snapshot'], 'field'> = { views: [] }
      ) =>
        handler.handle(
          buildContext(),
          ApplyFieldSnapshotsCommand.create({
            baseId,
            tableId,
            snapshots: fields.map((field) => ({ field, ...rest })),
            recordValuesTrashId: 'optrhValues01',
            valueFieldIds,
          })._unsafeUnwrap()
        );
      const replayed = () => replayService.calls.map((call) => call.params.snapshot);
      const marked = () =>
        repository.markFieldTrashFieldRestored.mock.calls.map(
          (call) => (call as unknown[]).slice(3, 5) as [string, FieldTrashRestoreStep]
        );
      /** The rows of later deletes each note goes into as well. */
      const markedLater = () =>
        repository.markFieldTrashFieldRestored.mock.calls.map((call) => (call as unknown[])[5]);
      return { repository, replayService, run, replayed, marked, markedLater };
    };

    it('reads the values a delete copied into the trash before replaying each field', async () => {
      const { repository, run, replayed } = setup();
      const [stored, computed] = fieldIds;
      const formula = {
        id: computed,
        name: 'Formula',
        type: 'formula' as const,
        options: { expression: `{${stored}}` },
      };

      expect((await run([number(stored, 'Amount'), formula], [stored])).isOk()).toBe(true);
      // A computed field has no values in the row.
      expect(repository.getFieldTrashRecordValues).toHaveBeenCalledTimes(1);
      expect(repository.getFieldTrashRecordValues).toHaveBeenCalledWith(
        expect.anything(),
        tableId,
        'optrhValues01',
        stored
      );
      expect(replayed()).toEqual([
        { field: number(stored, 'Amount'), views: [], records: [expect.anything()] },
        { field: formula, views: [] },
      ]);
    });

    it('stops before the first write when values are gone from the trash', async () => {
      const { repository, run, replayed } = setup();
      repository.getFieldTrashRestoredFields.mockResolvedValue(err(fieldTrashValuesMissing()));
      const formula = {
        id: fieldIds[1],
        name: 'Formula',
        type: 'formula' as const,
        options: { expression: '1' },
      };

      // One field with values is enough, whichever of them comes first.
      const result = await run([formula, number(fieldIds[0], 'Amount')], [fieldIds[0]]);
      expect(result._unsafeUnwrapErr().code).toBe(fieldTrashValuesMissing().code);
      expect(replayed()).toEqual([]);

      // Fields that held no values can do without the row.
      expect((await run([formula], [])).isOk()).toBe(true);
      expect(replayed()).toHaveLength(1);
      expect(repository.getFieldTrashRecordValues).not.toHaveBeenCalled();
    });

    it('stops when the row cannot be read, whether or not its values are needed', async () => {
      const { repository, run, replayed } = setup();
      repository.getFieldTrashRestoredFields.mockResolvedValue(
        err(domainError.infrastructure({ message: 'Failed to load field trash' }))
      );

      expect((await run([number(fieldIds[0], 'Amount')], [])).isErr()).toBe(true);
      expect(replayed()).toEqual([]);
    });

    it('gives each field the types kept once for all of them, or its own', () => {
      const [first, second] = fieldIds;
      const [shared, own] = [{ [first]: 'number:number' }, { [first]: 'singleLineText:string' }];
      const typesGiven = (ofAll: object, ofEach: object) =>
        ApplyFieldSnapshotsCommand.create({
          baseId,
          tableId,
          snapshots: [first, second].map((id) => ({ field: number(id, id), views: [], ...ofEach })),
          ...ofAll,
          recordValuesTrashId: 'optrhValues01',
          valueFieldIds: [],
        })
          ._unsafeUnwrap()
          .snapshots.map((snapshot) => snapshot.conditionKinds);

      expect(typesGiven({ conditionKinds: shared }, {})).toEqual([shared, shared]);
      expect(typesGiven({ conditionKinds: shared }, { conditionKinds: own })).toEqual([own, own]);
      expect(typesGiven({}, { conditionKinds: own })).toEqual([own, own]);
      expect(typesGiven({}, {})).toEqual([undefined, undefined]);
    });

    it('restores the fields as the command has them, in its order', async () => {
      const { run, replayed } = setup();
      const recorded = fieldIds.map((id) => number(id, id));

      expect((await run([...recorded].reverse())).isOk()).toBe(true);
      expect(replayed().map((snapshot) => snapshot.field)).toEqual([...recorded].reverse());
    });

    it('notes each field it restored, and a retry goes on after it', async () => {
      const [extra, amount, other] = fieldIds;
      const double = `fld${'d'.repeat(16)}`;
      const recorded = [
        number(other, 'Other'),
        {
          id: double,
          name: 'Double',
          type: 'formula' as const,
          options: { expression: `{${other}} * 2` },
        },
        number(extra, 'Extra'),
        number(amount, 'Amount'),
      ];
      const inOrder = [other, double, extra, amount];
      const withValues = [extra, amount, other];
      const failing = setup();
      // Other is back; the formula over it fails, with two fields still to come.
      const replay = failing.replayService.replay.bind(failing.replayService);
      failing.replayService.replay = async (context, params) =>
        params.snapshot.field.id === double
          ? err(domainError.notFound({ message: 'Record not found' }))
          : replay(context, params);
      expect((await failing.run(recorded, withValues)).isErr()).toBe(true);
      expect(failing.marked()).toEqual([[other, 'field']]);

      const retry = setup(failing.marked());
      retry.replayService.typesBefore = new Map([[other, 'number']]);
      expect((await retry.run(recorded, withValues)).isOk()).toBe(true);
      // Writing Other again would put its values back over later edits.
      expect(retry.replayed().map((snapshot) => snapshot.field.id)).toEqual(inOrder.slice(1));
      expect(retry.repository.getFieldTrashRecordValues).toHaveBeenCalledTimes(2);
      const noted = inOrder.map((id) => [id, 'field'] as const);
      expect(retry.marked()).toEqual(noted.slice(1));

      const done = setup(noted);
      done.replayService.typesBefore = new Map(recorded.map(({ id, type }) => [id, type]));
      const result = await done.run(recorded, withValues);
      expect(result._unsafeUnwrap().table).toBeUndefined();
      expect(done.replayed()).toEqual([]);
    });

    it('finishes a field whose values an earlier attempt wrote without them', async () => {
      const [amount, other] = fieldIds;
      const { repository, replayService, run, replayed, marked } = setup([[amount, 'values']]);
      replayService.typesBefore = new Map([[amount, 'number']]);

      expect((await run([number(amount, 'Amount'), number(other, 'Other')])).isOk()).toBe(true);
      expect(replayService.constrained).toEqual([amount]);
      expect(replayed().map((snapshot) => snapshot.field.id)).toEqual([other]);
      expect(repository.getFieldTrashRecordValues).toHaveBeenCalledTimes(1);
      expect(marked()).toEqual([
        [amount, 'field'],
        [other, 'field'],
      ]);
    });

    it('keeps a field that is back already, but only the cells of a link', async () => {
      const [amount, other, related] = fieldIds;
      const { replayService, run } = setup();
      replayService.typesBefore = new Map([
        [amount, 'number'],
        [related, 'link'],
      ]);
      const link = {
        id: related,
        name: 'Related',
        type: 'link' as const,
        options: {
          relationship: 'manyMany' as const,
          foreignTableId: tableId,
          lookupFieldId: amount,
        },
      };

      expect((await run([number(amount, 'Amount'), number(other, 'Other'), link])).isOk()).toBe(
        true
      );
      expect(replayService.calls.map(({ params }) => (params as { keeps?: string }).keeps)).toEqual(
        ['field', undefined, 'cells']
      );
    });

    it('puts a field that is back elsewhere into the views only, and leaves a converted one', async () => {
      const [amount, other] = fieldIds;
      const elsewhere = setup([
        [amount, 'elsewhere'],
        [other, 'elsewhere'],
      ]);
      elsewhere.replayService.typesBefore = new Map([
        [amount, 'number'],
        [other, 'singleLineText'],
      ]);

      const result = await elsewhere.run([amount, other].map((id) => number(id, id)));
      expect(result.isOk()).toBe(true);
      expect(elsewhere.replayed()).toEqual([{ field: number(amount, amount), views: [] }]);
      expect(elsewhere.repository.getFieldTrashRecordValues).not.toHaveBeenCalled();
      expect(elsewhere.repository.noteDeletedFields).not.toHaveBeenCalled();
      expect(elsewhere.marked()).toEqual([
        [amount, 'field'],
        [other, 'field'],
      ]);
    });

    it.each(['values', 'field', 'elsewhere', 'cells', 'named'] as const)(
      'creates a field that was back (%s) and went with its other half since, with its values',
      async (step) => {
        const [amount] = fieldIds;
        const { repository, replayService, run, replayed } = setup([[amount, step]]);
        // Before it is there again: a retry would find it with the note, and leave it empty.
        replayService.onReplay = () =>
          expect(repository.noteDeletedFields).toHaveBeenCalledWith(expect.anything(), [
            { tableId, fieldId: amount },
          ]);

        expect((await run([number(amount, 'Amount')])).isOk()).toBe(true);
        expect(replayed()).toEqual([
          { field: number(amount, 'Amount'), views: [], records: [expect.anything()] },
        ]);
      }
    );

    it.each(['cells', 'named'] as const)(
      'gives a link that its other half brought back (%s) what it still lacks',
      async (step) => {
        const [amount, related] = fieldIds;
        const { repository, replayService, run, replayed, marked } = setup([[related, step]]);
        replayService.typesBefore = new Map([[related, 'link']]);
        const options = {
          relationship: 'manyMany' as const,
          foreignTableId: tableId,
          lookupFieldId: amount,
        };
        const settings = { id: related, type: 'link' as const, options };
        const link = { ...settings, name: 'Related', description: 'Of a' };
        const viewId = `viw${'g'.repeat(16)}`;
        const query = { group: [{ fieldId: related, order: 'asc' as const }] };
        const views = [{ viewId, columnMeta: { width: 300 }, query }];

        expect((await run([link], [related], { views })).isOk()).toBe(true);
        // A name or a width it has by now may have been given to it since.
        expect(replayed()).toEqual([
          step === 'cells'
            ? { field: link, views }
            : { field: settings, views: [{ viewId, query }] },
        ]);
        expect(replayService.calls[0]?.params).toMatchObject({ keeps: 'cells' });
        expect(repository.getFieldTrashRecordValues).not.toHaveBeenCalled();
        expect(marked()).toEqual([[related, 'field']]);
      }
    );

    it('brings a field deleted again since back as that delete found it', async () => {
      const [amount, other] = fieldIds;
      const { repository, run, replayed, marked, markedLater } = setup();
      const last = { ...number(amount, 'As it was last'), description: 'Since' };
      repository.getFieldTrashLaterDeletes.mockResolvedValue(
        ok(new Map([[amount, { trashId: 'optrhLater01', field: last }]]))
      );

      expect((await run([number(amount, 'Amount'), number(other, 'Other')])).isOk()).toBe(true);
      expect(replayed()).toEqual([
        {
          field: expect.objectContaining(last),
          views: [],
          records: [expect.objectContaining({ value: `value of ${amount} in optrhLater01` })],
        },
        {
          field: number(other, 'Other'),
          views: [],
          records: [expect.objectContaining({ value: `value of ${other} in optrhValues01` })],
        },
      ]);
      expect(marked()).toEqual([
        [amount, 'field'],
        [other, 'field'],
      ]);
      expect(markedLater()).toEqual([['optrhLater01'], []]);
    });

    it('reads no values for a computed one, which can have had an error', async () => {
      const [total] = fieldIds;
      const { repository, run, replayed, markedLater } = setup();
      const formula = (name: string) => ({
        ...{ id: total, name, type: 'formula' as const },
        options: { expression: '1 + 1' },
      });
      const last = { ...formula('As it was last'), isComputed: true, hasError: true };
      repository.getFieldTrashLaterDeletes.mockResolvedValue(
        ok(new Map([[total, { trashId: 'optrhLater01', field: last }]]))
      );

      expect((await run([formula('Total')], [])).isOk()).toBe(true);
      expect(replayed()).toEqual([{ field: formula('As it was last'), views: [], hasError: true }]);
      expect(repository.getFieldTrashRecordValues).not.toHaveBeenCalled();
      expect(markedLater()).toEqual([['optrhLater01']]);
    });

    it('brings its columns and the other half of a link back as the later delete found them', async () => {
      const [related, other] = fieldIds;
      const views = ['g', 'h'].map((letter, index) => ({
        viewId: `viw${letter.repeat(16)}`,
        columnMeta: { width: 100 },
        query: { group: [{ fieldId: related, order: 'asc' as const }] },
        orderedFieldIds: index ? [related, other] : [other, related],
      }));
      const columnMeta = { [views[0]!.viewId]: { width: 300, hidden: true } };
      const half = (name: string) => ({ id: other, name, description: null, views: [] });
      const link = {
        ...{ id: related, name: 'Related', type: 'link' as const },
        options: {
          relationship: 'manyMany' as const,
          foreignTableId: tableId,
          lookupFieldId: other,
        },
      };
      const replayedWith = async (stored: object) => {
        const { repository, run, replayed } = setup();
        repository.getFieldTrashLaterDeletes.mockResolvedValue(
          ok(new Map([[related, { trashId: 'optrhLater01', field: { ...link, ...stored } }]]))
        );
        const rest = { views, symmetricField: half('Before') };
        expect((await run([link], [related], rest)).isOk()).toBe(true);
        return replayed()[0];
      };

      // What a view filters, sorts and groups by, and the place of the column, are of this delete.
      expect(await replayedWith({ columnMeta, symmetricField: half('Since') })).toMatchObject({
        symmetricField: half('Since'),
        views: views.map((view) => ({ ...view, columnMeta: columnMeta[view.viewId] ?? null })),
      });
      // A row from before the other half was saved with the delete.
      expect(await replayedWith({})).toMatchObject({
        symmetricField: half('Before'),
        views: views.map((view) => ({ ...view, columnMeta: null })),
      });
    });

    it('stops before the first write at a field a later delete found as something else', async () => {
      const [amount, other] = fieldIds;
      const recorded = [number(amount, 'Amount'), number(other, 'Other')];
      const later = ok(new Map([[other, { trashId: 'optrhLater01' }]]));
      const stopped = setup();
      stopped.repository.getFieldTrashLaterDeletes.mockResolvedValue(later);
      const result = await stopped.run(recorded);
      expect(result._unsafeUnwrapErr().code).toBe('undo_redo.field_snapshot_conflict');
      expect([stopped.replayed(), stopped.marked()]).toEqual([[], []]);

      // Until that delete is undone.
      const undone = setup([[other, 'elsewhere']]);
      undone.repository.getFieldTrashLaterDeletes.mockResolvedValue(later);
      undone.replayService.typesBefore = new Map([[other, 'formula']]);
      expect((await undone.run(recorded)).isOk()).toBe(true);
      expect(undone.replayed().map((snapshot) => snapshot.field.id)).toEqual([amount]);
    });

    it('stops before the first write at a link whose other half is another field by now', async () => {
      const [amount, related] = fieldIds;
      const recorded = [number(amount, 'Amount'), number(related, 'Related')];
      for (const step of [undefined, 'field', 'elsewhere'] as const) {
        const { repository, replayService, run, replayed, marked } = setup(
          step ? [[related, step]] : []
        );
        replayService.withoutOtherHalf.add(related);
        const result = await run(recorded);
        expect(result._unsafeUnwrapErr().code).toBe('undo_redo.field_snapshot_conflict');
        expect([replayed(), marked()]).toEqual([[], []]);
        // It is back again once that is undone, with what the note says of it.
        expect(repository.noteDeletedFields).not.toHaveBeenCalled();
      }
    });

    it('stops before the first write when what a later delete found is lost', async () => {
      const [amount, other] = fieldIds;
      const recorded = [number(amount, 'Amount'), number(other, 'Other')];
      const { repository, run, replayed, marked } = setup();
      const later = (found: FieldTrashLaterDelete) =>
        repository.getFieldTrashLaterDeletes.mockResolvedValueOnce(ok(new Map([[other, found]])));
      // Its own values are not what was there last.
      later({});
      expect((await run(recorded))._unsafeUnwrapErr().code).toBe(fieldTrashValuesMissing().code);
      expect([replayed(), marked()]).toEqual([[], []]);

      // Also when they go after that was checked.
      later({ trashId: 'optrhLater01', field: number(other, 'Other') });
      repository.getFieldTrashRecordValues.mockResolvedValue(err(fieldTrashValuesMissing()));
      expect((await run([recorded[1]!]))._unsafeUnwrapErr().code).toBe(
        fieldTrashValuesMissing().code
      );
      expect([replayed(), marked()]).toEqual([[], []]);
    });

    it('stops before the first write at a field without its values that was converted', async () => {
      const [amount, other] = fieldIds;
      const { replayService, run, replayed, marked } = setup();
      replayService.typesBefore = new Map([[other, 'singleLineText']]);
      const recorded = [number(amount, 'Amount'), number(other, 'Other')];

      const result = await run(recorded, [amount, other]);
      expect(result._unsafeUnwrapErr().code).toBe('undo_redo.field_snapshot_conflict');
      expect([replayed(), marked()]).toEqual([[], []]);

      // Without values there is nothing to lose: the other fields come back.
      expect((await run(recorded, [amount])).isOk()).toBe(true);
      expect(replayed().map((snapshot) => snapshot.field.id)).toEqual([amount]);
      expect(marked()).toEqual([
        [amount, 'field'],
        [other, 'field'],
      ]);
    });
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
      getFieldTrashRecordValues: vi.fn(),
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

  it('takes the table lease only for a leaf that reads or consumes a trash row', async () => {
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
      acquire: vi.fn(
        async (
          _context: IExecutionContext,
          tableIds: ReadonlyArray<string>,
          mode: TableSchemaCoordinationMode
        ) => {
          order.push(mode);
          return ok({ mode, tableIds: [...tableIds], release });
        }
      ),
    } as unknown as ITableSchemaCoordination;
    const replayService = new FakeFieldUndoRedoReplayService(table);
    replayService.onReplay = () => order.push('replay');
    const trashRepository = {
      getFieldTrash: vi.fn(),
      getFieldTrashRestoredFields: vi.fn(async () => ok(new Map())),
      getFieldTrashLaterDeletes: vi.fn(async () => ok(new Map())),
      markFieldTrashFieldRestored: vi.fn(async () => ok(undefined)),
      getFieldTrashRecordValues: vi.fn(async () => {
        order.push('read');
        return ok(loadedFieldTrashValues([]));
      }),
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
    expect(order).toEqual(['exclusive', 'replay', 'consume', 'release']);

    // Values copied into the row are read and replayed under the same lease. The row stays:
    // this leaf may have to run again.
    order.length = 0;
    const reading = await new ApplyFieldSnapshotsHandler(
      replayService as unknown as FieldUndoRedoReplayService,
      trashRepository,
      coordination
    ).handle(
      context,
      ApplyFieldSnapshotsCommand.create({
        baseId,
        tableId,
        snapshots: [snapshot],
        recordValuesTrashId: 'optrhRestore01',
        valueFieldIds: [snapshot.field.id],
      })._unsafeUnwrap()
    );
    expect(reading.isOk()).toBe(true);
    expect(order).toEqual(['exclusive', 'read', 'replay', 'release']);

    // A recalculation of what the fields that are back feed holds a shared lease by now.
    order.length = 0;
    const consumed = await new ConsumeFieldTrashHandler(trashRepository, coordination).handle(
      context,
      ConsumeFieldTrashCommand.create({ tableId, trashId: 'optrhRestore01' })._unsafeUnwrap()
    );
    expect(consumed.isOk()).toBe(true);
    expect(order).toEqual(['shared', 'consume', 'release']);
    expect(trashRepository.deleteFieldTrash).toHaveBeenLastCalledWith(
      expect.objectContaining({ actorId: context.actorId }),
      tableId,
      'optrhRestore01'
    );
  });
});
