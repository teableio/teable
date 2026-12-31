import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { FieldDeletionPreparationService } from '../application/services/FieldDeletionPreparationService';
import { FieldDeletionSideEffectService } from '../application/services/FieldDeletionSideEffectService';
import { withFieldDeletionBoundaries } from '../application/services/FieldDeletionUndo';
import type { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { DomainEventName } from '../domain/shared/DomainEventName';
import { OccurredAt } from '../domain/shared/OccurredAt';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { createNewLinkField } from '../domain/table/fields/FieldFactory';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import { ForeignTable } from '../domain/table/ForeignTable';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import type { FieldDeleteSnapshotSinkInput } from '../ports/FieldDeleteSnapshotSink';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import type { IFieldTrashRepository } from '../ports/FieldTrashRepository';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRepository } from '../ports/TableRepository';
import {
  createTableSchemaCoordinationLease,
  type ITableSchemaCoordination,
  type TableSchemaCoordinationMode,
} from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import {
  createUndoRedoCommand,
  flattenUndoRedoCommands,
  type UndoRedoCommandData,
} from '../ports/UndoRedoStore';
import type { IUnitOfWork, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { DeleteFieldCommand } from './DeleteFieldCommand';
import { DeleteFieldHandler } from './DeleteFieldHandler';
import {
  createFieldOperationPluginRunner,
  createTrackedFieldOperationPlugin,
  expectFieldOperationPluginToBeSkipped,
} from './fieldOperationPluginRunnerTestUtils';
import { createNoopUndoRedoStackService } from './undoRedoStackServiceTestUtils';

const createContext = (): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return { operationAttribution: startOperationAttribution(), actorId };
};

const noopUndoRedoService = createNoopUndoRedoStackService();

class RecordingTableSchemaCoordination implements ITableSchemaCoordination {
  readonly calls: Array<{ tableIds: ReadonlyArray<string>; mode: TableSchemaCoordinationMode }> =
    [];
  releaseCount = 0;

  async acquire(
    _context: IExecutionContext,
    tableIds: ReadonlyArray<string>,
    mode: TableSchemaCoordinationMode
  ) {
    this.calls.push({ tableIds, mode });
    return ok(
      createTableSchemaCoordinationLease(mode, tableIds, async () => {
        this.releaseCount += 1;
      })
    );
  }
}

class FakeFieldDeleteSnapshotSink {
  newTrashId?: string;
  calls: FieldDeleteSnapshotSinkInput[] = [];
  completions = 0;
  /** What each completion was told the undos of earlier deletes need. */
  earlierUndoHolds: Array<number | undefined> = [];
  completedReplayId?: string;

  async hasCompletedReplay(context: IExecutionContext) {
    const operationId = context.undoRedo?.operationId;
    return ok(operationId !== undefined && operationId === this.completedReplayId);
  }

  async prepare(_: IExecutionContext, input: FieldDeleteSnapshotSinkInput) {
    this.calls.push(input);
    return ok({
      trashId: input.trashId ?? this.newTrashId,
      complete: (_context: IExecutionContext, earlierUndoHoldSeconds?: number) => {
        this.completions += 1;
        this.earlierUndoHolds.push(earlierUndoHoldSeconds);
        return Promise.resolve(ok(undefined));
      },
    });
  }
}

class FakeFieldUndoRedoSnapshotService {
  captured: Array<{
    tableId: TableId;
    fieldId: FieldId;
    includeRecords?: boolean;
    hasError: boolean;
  }> = [];

  async capture(
    _context: IExecutionContext,
    table: Table,
    fieldId: FieldId,
    options?: { includeRecords?: boolean }
  ) {
    const field = table.getField((candidate) => candidate.id().equals(fieldId))._unsafeUnwrap();
    this.captured.push({
      tableId: table.id(),
      fieldId,
      includeRecords: options?.includeRecords,
      hasError: field.hasError().isError(),
    });
    return ok({
      field: {
        id: fieldId.toString(),
        name: 'Undo Snapshot',
        type: 'singleLineText',
      },
      views: [],
    });
  }
}

const buildTable = () => {
  const baseId = BaseId.create(`bse${'d'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'e'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Fields Table')._unsafeUnwrap();
  const primaryFieldId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
  const secondaryFieldId = FieldId.create(`fld${'s'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(primaryFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .number()
    .withId(secondaryFieldId)
    .withName(FieldName.create('Amount')._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();

  return {
    table: builder.build()._unsafeUnwrap(),
    baseId,
    tableId,
    primaryFieldId,
    secondaryFieldId,
  };
};

const buildSelfLinkedTable = () => {
  const baseId = BaseId.create(`bse${'u'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'u'.repeat(16)}`)._unsafeUnwrap();
  const primaryFieldId = FieldId.create(`fld${'u'.repeat(16)}`)._unsafeUnwrap();
  const directFieldId = FieldId.create(`fld${'v'.repeat(16)}`)._unsafeUnwrap();
  const symmetricFieldId = FieldId.create(`fld${'w'.repeat(16)}`)._unsafeUnwrap();
  const builder = Table.builder()
    .withId(tableId)
    .withBaseId(baseId)
    .withName(TableName.create('Self links')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(primaryFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder.view().defaultGrid().done();
  const seedTable = builder.build()._unsafeUnwrap();
  const directFieldResult = createNewLinkField({
    id: directFieldId,
    name: FieldName.create('Related records')._unsafeUnwrap(),
    config: LinkFieldConfig.create({
      relationship: 'manyMany',
      foreignTableId: tableId.toString(),
      lookupFieldId: primaryFieldId.toString(),
      isOneWay: false,
      symmetricFieldId: symmetricFieldId.toString(),
    })._unsafeUnwrap(),
    baseId,
    hostTableId: tableId,
  });
  expect(directFieldResult.isOk(), JSON.stringify(directFieldResult)).toBe(true);
  const directField = directFieldResult._unsafeUnwrap() as LinkField;
  const symmetricFieldResult = directField.buildSymmetricField({
    foreignTable: ForeignTable.from(seedTable),
    hostTable: seedTable,
    symmetricFieldId,
  });
  expect(symmetricFieldResult.isOk(), JSON.stringify(symmetricFieldResult)).toBe(true);
  const symmetricField = symmetricFieldResult._unsafeUnwrap();
  const table = Table.rehydrate({
    id: tableId,
    baseId,
    name: seedTable.name(),
    fields: [...seedTable.getFields(), directField, symmetricField],
    views: seedTable.views(),
    primaryFieldId,
  })._unsafeUnwrap();

  return { table, baseId, tableId, directFieldId, symmetricFieldId };
};

class FakeTableRepository implements ITableRepository {
  tables: Table[] = [];
  updated: Table[] = [];

  async insert(_: IExecutionContext, table: Table): Promise<Result<Table, DomainError>> {
    this.tables.push(table);
    return ok(table);
  }

  async insertMany(
    _: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    this.tables.push(...tables);
    return ok([...tables]);
  }

  async findOne(
    _: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    if (!match) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(match);
  }

  async find(
    _: IExecutionContext,
    __: ISpecification<Table, ITableSpecVisitor>,
    ___?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok(this.tables);
  }

  async updateOne(
    _: IExecutionContext,
    table: Table,
    __: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    this.updated.push(table);
    const persisted = table.clone(new DefaultTableMapper())._unsafeUnwrap();
    this.tables = this.tables.map((current) =>
      current.id().equals(persisted.id()) ? persisted : current
    );
    return ok(undefined);
  }

  async restore(_: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const index = this.tables.findIndex((entry) => entry.id().equals(table.id()));
    if (index === -1) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  updated: Table[] = [];
  metadataUpdated: Table[] = [];
  async ensureActorColumns(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insert(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insertMany(
    _: IExecutionContext,
    __: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async update(
    _: IExecutionContext,
    table: Table,
    __: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    this.updated.push(table);
    return ok(table);
  }

  async updateMetadataAfterDataCommit(_: IExecutionContext, table: Table) {
    this.metadataUpdated.push(table);
    return ok(table);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeEventBus implements IEventBus {
  published: IDomainEvent[] = [];

  async publish(_: IExecutionContext, event: IDomainEvent) {
    this.published.push(event);
    return ok(undefined);
  }

  async publishMany(_: IExecutionContext, events: ReadonlyArray<IDomainEvent>) {
    this.published.push(...events);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    this.transactions.push(transactionContext);
    return work(transactionContext);
  }
}

class FakeFieldDeletionSideEffectService {
  calls: Array<{ table: Table; fields: ReadonlyArray<FieldId> }> = [];
  events: IDomainEvent[] = [];

  async execute(
    _: IExecutionContext,
    input: { table: Table; fields: ReadonlyArray<{ id: () => FieldId }>; foreignTables: Table[] }
  ): Promise<Result<{ events: ReadonlyArray<IDomainEvent>; appliedDeletions: [] }, DomainError>> {
    this.calls.push({
      table: input.table,
      fields: input.fields.map((field) => field.id()),
    });
    return ok({ events: [...this.events], appliedDeletions: [] });
  }
}

class FakeForeignTableLoaderService {
  lastBaseId: BaseId | undefined;
  lastReferences: unknown[] | undefined;

  constructor(private readonly tables: ReadonlyArray<Table> = []) {}

  async load(
    _: IExecutionContext,
    input: { baseId?: BaseId; references: ReadonlyArray<unknown> }
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    this.lastBaseId = input.baseId;
    this.lastReferences = [...input.references];
    return ok(this.tables);
  }
}
const buildEvent = (): IDomainEvent => ({
  name: DomainEventName.fieldDeleted(),
  occurredAt: OccurredAt.now(),
});

describe('DeleteFieldHandler', () => {
  it('deletes a field and runs side effects', async () => {
    const { table, baseId, tableId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const schemaRepository = new FakeTableSchemaRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      schemaRepository,
      eventBus,
      unitOfWork
    );

    const sideEffectService = new FakeFieldDeletionSideEffectService();
    sideEffectService.events = [buildEvent()];

    const foreignTableLoader = new FakeForeignTableLoaderService();
    const fieldUndoRedoSnapshotService = new FakeFieldUndoRedoSnapshotService();
    const fieldDeleteSnapshotSink = new FakeFieldDeleteSnapshotSink();

    const handler = new DeleteFieldHandler(
      tableRepository,
      tableUpdateFlow,
      sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      fieldUndoRedoSnapshotService as unknown as FieldUndoRedoSnapshotService,
      fieldDeleteSnapshotSink
    );

    const commandResult = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: secondaryFieldId.toString(),
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    const payload = result._unsafeUnwrap();

    expect(payload.table.getFields((field) => field.id().equals(secondaryFieldId))).toHaveLength(0);
    expect(sideEffectService.calls.length).toBe(1);
    expect(sideEffectService.calls[0]?.fields[0]?.equals(secondaryFieldId)).toBe(true);
    expect(eventBus.published.length).toBeGreaterThan(0);
    expect(unitOfWork.transactions.length).toBe(2);
    expect(foreignTableLoader.lastBaseId).toBeUndefined();
    expect(fieldUndoRedoSnapshotService.captured).toHaveLength(1);
    expect(fieldDeleteSnapshotSink.calls).toHaveLength(1);
    expect(fieldDeleteSnapshotSink.calls[0]?.fieldIds).toEqual([secondaryFieldId.toString()]);
    expect(fieldDeleteSnapshotSink.calls[0]?.snapshots[0]?.snapshot.field.id).toBe(
      secondaryFieldId.toString()
    );
    expect(fieldDeleteSnapshotSink.completions).toBe(1);
  });

  describe('with a sink that stores the values', () => {
    const deleteWithSink = async (trashId: string | undefined, { inWindow = true } = {}) => {
      const { table, baseId, tableId, secondaryFieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const schemaRepository = new FakeTableSchemaRepository();
      const fieldUndoRedoSnapshotService = new FakeFieldUndoRedoSnapshotService();
      const schemaUpdatesBeforeCompletion: number[] = [];
      const sinkInputs: FieldDeleteSnapshotSinkInput[] = [];
      const fieldDeleteSnapshotSink = {
        storesRecordValues: true,
        prepare: async (_context: IExecutionContext, input: FieldDeleteSnapshotSinkInput) => {
          sinkInputs.push(input);
          return ok({
            trashId,
            undoHoldSeconds: 86700,
            complete: async () => {
              schemaUpdatesBeforeCompletion.push(schemaRepository.updated.length);
              return ok(undefined);
            },
          });
        },
      };
      const handler = new DeleteFieldHandler(
        tableRepository,
        new TableUpdateFlow(
          tableRepository,
          schemaRepository,
          new FakeEventBus(),
          new FakeUnitOfWork()
        ),
        new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
        new FieldDeletionPreparationService(
          tableRepository,
          new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
          { prepare: FieldDeletionSideEffectService.prepare },
          new DefaultTableMapper()
        ),
        createFieldOperationPluginRunner(),
        noopUndoRedoService,
        fieldUndoRedoSnapshotService as unknown as FieldUndoRedoSnapshotService,
        fieldDeleteSnapshotSink
      );
      const command = DeleteFieldCommand.create({
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        fieldId: secondaryFieldId.toString(),
      })._unsafeUnwrap();
      return {
        tableId,
        result: await handler.handle(
          { ...createContext(), ...(inWindow ? { windowId: 'window-1' } : {}) },
          command
        ),
        includeRecords: fieldUndoRedoSnapshotService.captured.map((call) => call.includeRecords),
        sinkInputs,
        schemaUpdatesBeforeCompletion,
        schemaRepository,
      };
    };

    it('copies the values before the column is dropped', async () => {
      const trashId = 'trsValuesInTrash01';
      const deleted = await deleteWithSink(trashId);

      expect(deleted.includeRecords).toEqual([false]);
      expect(deleted.sinkInputs).toEqual([
        expect.objectContaining({ copyRecordValues: true, undoReadsTrash: true }),
      ]);
      // The copy reads the column, so it runs before the schema update drops it.
      expect(deleted.schemaUpdatesBeforeCompletion).toEqual([0]);
      expect(deleted.schemaRepository.updated).toHaveLength(1);
      // The restore reads the row and leaves it to the last leaf: a retry of the restore can
      // still read the values.
      const [restore, consume, ...rest] = flattenUndoRedoCommands(
        deleted.result._unsafeUnwrap().undoCommand
      );
      expect(restore).toMatchObject({
        type: 'ApplyFieldSnapshots',
        payload: {
          recordValuesTrashId: trashId,
          valueFieldIds: [expect.any(String)],
          snapshots: [expect.not.objectContaining({ records: expect.anything() })],
        },
      });
      expect(consume).toMatchObject({
        type: 'ConsumeFieldTrash',
        payload: { tableId: deleted.tableId.toString(), trashId },
      });
      expect(rest).toEqual([]);
      // A redo can run under other settings; it tells the sink what this undo still reads and
      // how long the row is held for it.
      expect(deleted.result._unsafeUnwrap().redoCommand).toMatchObject({
        type: 'DeleteField',
        payload: { trashId, undoReadsTrash: true, undoHoldSeconds: 86700 },
      });
    });

    it('holds the row for no undo when the delete records none', async () => {
      const deleted = await deleteWithSink('trsValuesInTrash02', { inWindow: false });

      expect(deleted.result.isOk()).toBe(true);
      expect(deleted.sinkInputs).toEqual([
        expect.objectContaining({ copyRecordValues: true, undoReadsTrash: false }),
      ]);
    });

    it('deletes nothing when the sink does not name the trash row', async () => {
      const deleted = await deleteWithSink(undefined);

      expect(deleted.result._unsafeUnwrapErr().tags).toContain('invariant');
      expect(deleted.schemaUpdatesBeforeCompletion).toEqual([]);
      expect(deleted.schemaRepository.updated).toEqual([]);
    });
  });

  it('deletes both sides of a self many-many link without restoring the direct field', async () => {
    const { table, baseId, tableId, directFieldId, symmetricFieldId } = buildSelfLinkedTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const sideEffectService = new FieldDeletionSideEffectService(tableUpdateFlow);
    const foreignTableLoader = new FakeForeignTableLoaderService([table]);
    const handler = new DeleteFieldHandler(
      tableRepository,
      tableUpdateFlow,
      sideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        foreignTableLoader as unknown as ForeignTableLoaderService,
        sideEffectService,
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );
    const command = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: directFieldId.toString(),
    })._unsafeUnwrap();

    const handleResult = await handler.handle(createContext(), command);
    expect(handleResult.isOk(), JSON.stringify(handleResult)).toBe(true);
    const result = handleResult._unsafeUnwrap();
    const persisted = tableRepository.tables.find((candidate) => candidate.id().equals(tableId))!;

    for (const deletedFieldId of [directFieldId, symmetricFieldId]) {
      expect(result.table.getFields((field) => field.id().equals(deletedFieldId))).toHaveLength(0);
      expect(persisted.getFields((field) => field.id().equals(deletedFieldId))).toHaveLength(0);
    }
    expect(result.table.getFields().map((field) => field.id().toString())).toEqual(
      persisted.getFields().map((field) => field.id().toString())
    );
  });

  describe('of fields the trash says are back', () => {
    const deleteLink = async ({
      undoRedo,
      replayTrashId,
      noted = ok(undefined),
    }: {
      undoRedo?: IExecutionContext['undoRedo'];
      replayTrashId?: string;
      noted?: Result<number | undefined, DomainError>;
    } = {}) => {
      const fixture = buildSelfLinkedTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(fixture.table);
      const schemaRepository = new FakeTableSchemaRepository();
      const tableUpdateFlow = new TableUpdateFlow(
        tableRepository,
        schemaRepository,
        new FakeEventBus(),
        new FakeUnitOfWork()
      );
      const sideEffectService = new FieldDeletionSideEffectService(tableUpdateFlow);
      const notes: unknown[] = [];
      const trash: Pick<IFieldTrashRepository, 'noteDeletedFields'> = {
        noteDeletedFields: async (context, fields, trashId) => {
          notes.push({
            fields: fields.map(({ tableId, fieldId }) => [tableId, fieldId]),
            trashId,
            inTransaction: context.transaction !== undefined,
            updatesBefore: schemaRepository.updated.length,
          });
          return noted;
        },
      };
      const sink = new FakeFieldDeleteSnapshotSink();
      sink.newTrashId = 'new-entry';
      const handler = new DeleteFieldHandler(
        tableRepository,
        tableUpdateFlow,
        sideEffectService,
        new FieldDeletionPreparationService(
          tableRepository,
          new FakeForeignTableLoaderService([
            fixture.table,
          ]) as unknown as ForeignTableLoaderService,
          sideEffectService,
          new DefaultTableMapper()
        ),
        createFieldOperationPluginRunner(),
        noopUndoRedoService,
        new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
        sink,
        undefined,
        trash as IFieldTrashRepository
      );
      const result = await handler.handle(
        { ...createContext(), ...(undoRedo ? { undoRedo } : {}) },
        DeleteFieldCommand.create(
          {
            baseId: fixture.baseId.toString(),
            tableId: fixture.tableId.toString(),
            fieldId: fixture.directFieldId.toString(),
          },
          { replayTrashId }
        )._unsafeUnwrap()
      );
      return { fixture, notes, result, schemaRepository, sink };
    };

    it.each([
      ['a delete', {}, 'new-entry'],
      [
        'its redo',
        { undoRedo: { mode: 'redo', operationId: 'redo-1' }, replayTrashId: 'field-trash' },
        'field-trash',
      ],
      [
        'the undo of a restore, which puts nothing there',
        { undoRedo: { mode: 'undo' } },
        undefined,
      ],
    ] as const)(
      'notes there where both halves of a link are now, before the columns are dropped (%s)',
      async (_what, input, trashId) => {
        const { fixture, notes, result } = await deleteLink(input);

        expect(result.isOk()).toBe(true);
        expect(notes).toEqual([
          {
            fields: [fixture.directFieldId, fixture.symmetricFieldId].map((fieldId) => [
              fixture.tableId.toString(),
              fieldId.toString(),
            ]),
            trashId,
            inTransaction: true,
            updatesBefore: 0,
          },
        ]);
      }
    );

    it('has its row kept for as long as the undo of an earlier delete reads it', async () => {
      const { sink } = await deleteLink({ noted: ok(86700) });

      expect(sink.earlierUndoHolds).toEqual([86700]);
    });

    it('deletes nothing when that cannot be noted', async () => {
      const { result, schemaRepository } = await deleteLink({
        noted: err(domainError.unexpected({ message: 'trash write failed' })),
      });

      expect(result._unsafeUnwrapErr().message).toBe('trash write failed');
      expect(schemaRepository.updated).toHaveLength(0);
    });
  });

  it('holds an exclusive lease through field deletion', async () => {
    const { table, baseId, tableId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const coordination = new RecordingTableSchemaCoordination();
    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink(),
      coordination
    );

    const commandResult = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: secondaryFieldId.toString(),
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    result._unsafeUnwrap();

    expect(coordination.calls).toEqual([{ tableIds: [tableId.toString()], mode: 'exclusive' }]);
    expect(coordination.releaseCount).toBe(1);
  });

  it('returns not found when field is missing', async () => {
    const { table, baseId, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );

    const commandResult = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: `fld${'x'.repeat(16)}`,
    });

    const result = await handler.handle(createContext(), commandResult._unsafeUnwrap());
    expect(result._unsafeUnwrapErr().message).toBe('Field not found');
  });

  it('treats a missing field as success when replaying undo or redo', async () => {
    const { table, baseId, tableId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );

    const commandResult = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: `fld${'x'.repeat(16)}`,
    });

    const result = await handler.handle(
      {
        ...createContext(),
        undoRedo: { mode: 'undo', operationId: 'op-delete-field-1' },
      },
      commandResult._unsafeUnwrap()
    );
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().events).toHaveLength(0);
  });

  it('skips the target undo snapshot when the caller already captured it', async () => {
    const { table, baseId, tableId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const snapshotService = new FakeFieldUndoRedoSnapshotService();
    const fieldDeleteSnapshotSink = new FakeFieldDeleteSnapshotSink();
    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      snapshotService as unknown as FieldUndoRedoSnapshotService,
      fieldDeleteSnapshotSink
    );

    const command = DeleteFieldCommand.create(
      {
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        fieldId: secondaryFieldId.toString(),
      },
      { skipUndoRedo: true, skipTargetSnapshot: true }
    )._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expect(snapshotService.captured).toHaveLength(0);
    expect(fieldDeleteSnapshotSink.calls).toHaveLength(0);
    expect(fieldDeleteSnapshotSink.completions).toBe(0);
    expect(flattenUndoRedoCommands(result._unsafeUnwrap().undoCommand)).toEqual([]);
  });

  it('does not prepare delete snapshots during undo/redo replay', async () => {
    const { table, baseId, tableId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const fieldDeleteSnapshotSink = new FakeFieldDeleteSnapshotSink();

    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      fieldDeleteSnapshotSink
    );

    const commandResult = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: secondaryFieldId.toString(),
    });

    const result = await handler.handle(
      { ...createContext(), undoRedo: { mode: 'redo' } },
      commandResult._unsafeUnwrap()
    );

    expect(result.isOk()).toBe(true);
    expect(fieldDeleteSnapshotSink.calls).toHaveLength(0);
  });

  it('finishes single-field metadata when the same redo already committed its snapshot', async () => {
    const { table, baseId, tableId, primaryFieldId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const schemaRepository = new FakeTableSchemaRepository();
    const snapshotService = new FakeFieldUndoRedoSnapshotService();
    const sink = new FakeFieldDeleteSnapshotSink();
    sink.completedReplayId = 'redo-operation';
    const view = table.defaultView()._unsafeUnwrap();
    view.setOptions({ frozenFieldId: secondaryFieldId.toString() })._unsafeUnwrap();
    let inverse: UndoRedoCommandData = createUndoRedoCommand('ApplyFieldSnapshot', {
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      snapshot: {
        field: { id: secondaryFieldId.toString(), name: 'Amount', type: 'number' },
        views: [{ viewId: view.id().toString() }],
      },
    });
    const handler = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        schemaRepository,
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      snapshotService as unknown as FieldUndoRedoSnapshotService,
      sink
    );
    const command = DeleteFieldCommand.create(
      {
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        fieldId: secondaryFieldId.toString(),
      },
      {
        replayTrashId: 'field-trash',
        refreshInverse: async (preparation) => {
          inverse = withFieldDeletionBoundaries(inverse, preparation, true);
          return ok(undefined);
        },
      }
    )._unsafeUnwrap();

    const result = await handler.handle(
      { ...createContext(), undoRedo: { mode: 'redo', operationId: 'redo-operation' } },
      command
    );
    expect(inverse).toMatchObject({
      payload: { snapshot: { views: [{ frozenBoundaryAfterDelete: primaryFieldId.toString() }] } },
    });

    expect(
      result
        ._unsafeUnwrap()
        .table.getFields()
        .map((field) => field.id())
    ).toEqual([primaryFieldId]);
    expect(
      schemaRepository.metadataUpdated.at(-1)?.defaultView()._unsafeUnwrap().options()
    ).toMatchObject({
      frozenFieldId: primaryFieldId.toString(),
    });
    expect(schemaRepository.updated).toHaveLength(0);
    expect(snapshotService.captured).toHaveLength(0);
    expect(sink.calls).toHaveLength(0);
    expect(sink.completions).toBe(0);
  });

  describe('a redo of a delete whose undo reads the trash row', () => {
    const redoDelete = async ({
      undoReadsTrash = true,
      refreshInverse,
    }: {
      undoReadsTrash?: boolean;
      refreshInverse?: DeleteFieldCommand['refreshInverse'];
    } = {}) => {
      const { table, baseId, tableId, secondaryFieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const schemaRepository = new FakeTableSchemaRepository();
      const sink = new FakeFieldDeleteSnapshotSink();
      const handler = new DeleteFieldHandler(
        tableRepository,
        new TableUpdateFlow(
          tableRepository,
          schemaRepository,
          new FakeEventBus(),
          new FakeUnitOfWork()
        ),
        new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
        new FieldDeletionPreparationService(
          tableRepository,
          new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
          { prepare: FieldDeletionSideEffectService.prepare },
          new DefaultTableMapper()
        ),
        createFieldOperationPluginRunner(),
        noopUndoRedoService,
        new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
        sink
      );
      const recorded: Array<{ undo: UndoRedoCommandData; schemaUpdates: number }> = [];
      const command = DeleteFieldCommand.create(
        {
          baseId: baseId.toString(),
          tableId: tableId.toString(),
          fieldId: secondaryFieldId.toString(),
        },
        {
          replayTrashId: 'field-trash',
          undoReadsTrash,
          undoHoldSeconds: 86700,
          refreshInverse:
            refreshInverse ??
            (async (_preparation, undo) => {
              if (undo) recorded.push({ undo, schemaUpdates: schemaRepository.updated.length });
              return ok(undefined);
            }),
        }
      )._unsafeUnwrap();
      const result = await handler.handle(
        { ...createContext(), undoRedo: { mode: 'redo', operationId: 'redo-operation' } },
        command
      );
      const scope = { baseId: baseId.toString(), tableId: tableId.toString() };
      return { scope, fieldId: secondaryFieldId, result, recorded, schemaRepository, sink };
    };

    it('passes the hold it carries to the sink', async () => {
      const { result, sink } = await redoDelete();

      expect(result.isOk()).toBe(true);
      expect(sink.calls).toEqual([
        expect.objectContaining({
          trashId: 'field-trash',
          undoReadsTrash: true,
          undoHoldSeconds: 86700,
        }),
      ]);
    });

    it('records what it deletes as its undo before the column goes', async () => {
      const { scope, fieldId, recorded, schemaRepository } = await redoDelete();

      expect(recorded.map(({ schemaUpdates }) => schemaUpdates)).toEqual([0]);
      expect(schemaRepository.updated).toHaveLength(1);
      expect(
        flattenUndoRedoCommands(recorded[0]!.undo).map((leaf) => [leaf.type, leaf.payload])
      ).toEqual([
        [
          'ApplyFieldSnapshots',
          {
            ...scope,
            recordValuesTrashId: 'field-trash',
            valueFieldIds: [fieldId.toString()],
            snapshots: [{ field: expect.objectContaining({ id: fieldId.toString() }), views: [] }],
          },
        ],
        ['ConsumeFieldTrash', { tableId: scope.tableId, trashId: 'field-trash' }],
      ]);
    });

    it('deletes nothing when its undo cannot be recorded', async () => {
      const { result, schemaRepository } = await redoDelete({
        refreshInverse: async () =>
          err(domainError.conflict({ message: 'The reservation was lost' })),
      });

      expect(result._unsafeUnwrapErr().message).toBe('The reservation was lost');
      expect(schemaRepository.updated).toEqual([]);
    });

    it('leaves an undo that has its values in the entry as it is', async () => {
      const { result, recorded } = await redoDelete({ undoReadsTrash: false });

      expect(result.isOk()).toBe(true);
      expect(recorded).toEqual([]);
    });
  });

  it.each([
    ['a delete', false],
    ['a redo that records its undo', true],
  ] as const)('captures the fields that %s leaves behind without a source', async (_by, isRedo) => {
    const baseId = BaseId.create(`bse${'f'.repeat(16)}`)._unsafeUnwrap();
    const sourceTableId = TableId.create(`tbl${'g'.repeat(16)}`)._unsafeUnwrap();
    const hostTableId = TableId.create(`tbl${'h'.repeat(16)}`)._unsafeUnwrap();
    const sourcePrimaryFieldId = FieldId.create(`fld${'i'.repeat(16)}`)._unsafeUnwrap();
    const sourceDisplayFieldId = FieldId.create(`fld${'j'.repeat(16)}`)._unsafeUnwrap();
    const hostPrimaryFieldId = FieldId.create(`fld${'k'.repeat(16)}`)._unsafeUnwrap();
    const hostLinkFieldId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();

    const sourceBuilder = Table.builder()
      .withId(sourceTableId)
      .withBaseId(baseId)
      .withName(TableName.create('Source')._unsafeUnwrap());
    sourceBuilder
      .field()
      .singleLineText()
      .withId(sourcePrimaryFieldId)
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    sourceBuilder
      .field()
      .singleLineText()
      .withId(sourceDisplayFieldId)
      .withName(FieldName.create('Display')._unsafeUnwrap())
      .done();
    sourceBuilder.view().defaultGrid().done();
    const sourceTable = sourceBuilder.build()._unsafeUnwrap();

    const hostBuilder = Table.builder()
      .withId(hostTableId)
      .withBaseId(baseId)
      .withName(TableName.create('Host')._unsafeUnwrap());
    hostBuilder
      .field()
      .singleLineText()
      .withId(hostPrimaryFieldId)
      .withName(FieldName.create('Host Title')._unsafeUnwrap())
      .primary()
      .done();
    hostBuilder.view().defaultGrid().done();
    const hostBaseTable = hostBuilder.build()._unsafeUnwrap();

    const hostLinkField = LinkField.create({
      id: hostLinkFieldId,
      name: FieldName.create('Source Link')._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'oneOne',
        foreignTableId: sourceTableId.toString(),
        lookupFieldId: sourceDisplayFieldId.toString(),
        isOneWay: true,
        fkHostTableName: 'host_source_link',
        selfKeyName: '__id',
        foreignKeyName: '__fk_source_link',
      })._unsafeUnwrap(),
    })._unsafeUnwrap();

    const hostTable = hostBaseTable
      .addField(hostLinkField, { foreignTables: [sourceTable] })
      ._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(sourceTable, hostTable);

    const snapshotService = new FakeFieldUndoRedoSnapshotService();
    const handlerWithSnapshots = new DeleteFieldHandler(
      tableRepository,
      new TableUpdateFlow(
        tableRepository,
        new FakeTableSchemaRepository(),
        new FakeEventBus(),
        new FakeUnitOfWork()
      ),
      new FakeFieldDeletionSideEffectService() as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        new FakeForeignTableLoaderService() as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      noopUndoRedoService,
      snapshotService as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );

    let undo: UndoRedoCommandData | undefined;
    const command = DeleteFieldCommand.create(
      {
        baseId: baseId.toString(),
        tableId: sourceTableId.toString(),
        fieldId: sourceDisplayFieldId.toString(),
      },
      isRedo
        ? {
            replayTrashId: 'field-trash',
            undoReadsTrash: true,
            refreshInverse: async (_preparation, inverse) => {
              undo = inverse;
              return ok(undefined);
            },
          }
        : undefined
    )._unsafeUnwrap();

    const result = await handlerWithSnapshots.handle(
      {
        ...createContext(),
        ...(isRedo ? { undoRedo: { mode: 'redo', operationId: 'redo-operation' } } : {}),
      },
      command
    );
    undo ??= result._unsafeUnwrap().undoCommand;
    expect(
      flattenUndoRedoCommands(undo!).flatMap((leaf) =>
        leaf.type === 'ApplyFieldSnapshot' ? [leaf.payload.snapshot.field.id] : []
      )
    ).toEqual([
      // A delete that keeps the values in the entry restores the field itself this way too.
      ...(isRedo ? [] : [sourceDisplayFieldId.toString()]),
      hostLinkFieldId.toString(),
    ]);

    expect(
      snapshotService.captured.map(({ tableId, fieldId, includeRecords }) => ({
        tableId: tableId.toString(),
        fieldId: fieldId.toString(),
        includeRecords,
      }))
    ).toEqual([
      {
        tableId: sourceTableId.toString(),
        fieldId: sourceDisplayFieldId.toString(),
        includeRecords: true,
      },
      {
        tableId: hostTableId.toString(),
        fieldId: hostLinkFieldId.toString(),
        includeRecords: false,
      },
    ]);
    expect(snapshotService.captured[1]?.hasError).toBe(false);
  });

  it('skips plugins that do not support delete', async () => {
    const { table, baseId, tableId, secondaryFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const sideEffectService = new FakeFieldDeletionSideEffectService();
    const foreignTableLoader = new FakeForeignTableLoaderService();
    const fieldUndoRedoSnapshotService = new FakeFieldUndoRedoSnapshotService();
    const { plugin, calls } = createTrackedFieldOperationPlugin([FieldOperationKind.create]);

    const handler = new DeleteFieldHandler(
      tableRepository,
      tableUpdateFlow,
      sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner([plugin]),
      noopUndoRedoService,
      fieldUndoRedoSnapshotService as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );

    const command = DeleteFieldCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldId: secondaryFieldId.toString(),
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    expectFieldOperationPluginToBeSkipped(calls, FieldOperationKind.delete);
  });

  it('vetoes reciprocal field deletion before either table is persisted', async () => {
    const baseId = BaseId.create(`bse${'v'.repeat(16)}`)._unsafeUnwrap();
    const hostTableId = TableId.create(`tbl${'w'.repeat(16)}`)._unsafeUnwrap();
    const foreignTableId = TableId.create(`tbl${'x'.repeat(16)}`)._unsafeUnwrap();
    const hostPrimaryId = FieldId.create(`fld${'a'.repeat(16)}`)._unsafeUnwrap();
    const foreignPrimaryId = FieldId.create(`fld${'b'.repeat(16)}`)._unsafeUnwrap();
    const hostLinkId = FieldId.create(`fld${'c'.repeat(16)}`)._unsafeUnwrap();
    const foreignLinkId = FieldId.create(`fld${'d'.repeat(16)}`)._unsafeUnwrap();

    const hostTable = Table.builder()
      .withId(hostTableId)
      .withBaseId(baseId)
      .withName(TableName.create('Host')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(hostPrimaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .link()
      .withId(hostLinkId)
      .withName(FieldName.create('Foreign')._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          relationship: 'manyMany',
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: foreignPrimaryId.toString(),
          symmetricFieldId: foreignLinkId.toString(),
          isOneWay: false,
          fkHostTableName: 'host_foreign_link',
          selfKeyName: '__fk_host',
          foreignKeyName: '__fk_foreign',
        })._unsafeUnwrap()
      )
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();
    const foreignTable = Table.builder()
      .withId(foreignTableId)
      .withBaseId(baseId)
      .withName(TableName.create('Foreign')._unsafeUnwrap())
      .field()
      .singleLineText()
      .withId(foreignPrimaryId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done()
      .field()
      .link()
      .withId(foreignLinkId)
      .withName(FieldName.create('Host')._unsafeUnwrap())
      .withConfig(
        LinkFieldConfig.create({
          relationship: 'manyMany',
          foreignTableId: hostTableId.toString(),
          lookupFieldId: hostPrimaryId.toString(),
          symmetricFieldId: hostLinkId.toString(),
          isOneWay: false,
          fkHostTableName: 'host_foreign_link',
          selfKeyName: '__fk_foreign',
          foreignKeyName: '__fk_host',
        })._unsafeUnwrap()
      )
      .done()
      .view()
      .defaultGrid()
      .done()
      .build()
      ._unsafeUnwrap();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(hostTable, foreignTable);
    const tableUpdateFlow = new TableUpdateFlow(
      tableRepository,
      new FakeTableSchemaRepository(),
      new FakeEventBus(),
      new FakeUnitOfWork()
    );
    const fieldDeletionSideEffectService = new FieldDeletionSideEffectService(tableUpdateFlow);
    const foreignTableLoaderService = new ForeignTableLoaderService(tableRepository);
    const handler = new DeleteFieldHandler(
      tableRepository,
      tableUpdateFlow,
      fieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        tableRepository,
        foreignTableLoaderService,
        fieldDeletionSideEffectService,
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner([
        {
          name: 'reciprocal-delete-veto',
          supports: (kind) => kind === FieldOperationKind.delete,
          guard: (pluginContext) =>
            pluginContext.target.kind === 'sideEffect'
              ? err(domainError.forbidden({ message: 'reciprocal delete forbidden' }))
              : ok(undefined),
        },
      ]),
      noopUndoRedoService,
      new FakeFieldUndoRedoSnapshotService() as unknown as FieldUndoRedoSnapshotService,
      new FakeFieldDeleteSnapshotSink()
    );

    const result = await handler.handle(
      createContext(),
      DeleteFieldCommand.create({
        baseId: baseId.toString(),
        tableId: hostTableId.toString(),
        fieldId: hostLinkId.toString(),
      })._unsafeUnwrap()
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('reciprocal delete forbidden');
    expect(tableRepository.updated).toHaveLength(0);
  });
});
