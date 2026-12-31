import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { CreateFieldCommand } from '../../commands/CreateFieldCommand';
import { UpdateFieldCommand } from '../../commands/UpdateFieldCommand';
import { BaseId } from '../../domain/base/BaseId';
import { ActorId } from '../../domain/shared/ActorId';
import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { flattenAndSpecs } from '../../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import { isRecordsBatchUpdatedEvent } from '../../domain/table/events/RecordsBatchUpdated';
import { DbFieldName } from '../../domain/table/fields/DbFieldName';
import type { Field } from '../../domain/table/fields/Field';
import { FieldId } from '../../domain/table/fields/FieldId';
import { FieldName } from '../../domain/table/fields/FieldName';
import { NumberField } from '../../domain/table/fields/types/NumberField';
import { SingleLineTextField } from '../../domain/table/fields/types/SingleLineTextField';
import { getFieldConditionKind } from '../../domain/table/records/specs/FieldConditionSpecBuilder';
import type { ITableRecordConditionSpecVisitor } from '../../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import type { TableRecord } from '../../domain/table/records/TableRecord';
import type { ITableSpecVisitor } from '../../domain/table/specs/ITableSpecVisitor';
import { TableUpdateViewColumnMetaSpec } from '../../domain/table/specs/TableUpdateViewColumnMetaSpec';
import { TableUpdateViewQueryDefaultsSpec } from '../../domain/table/specs/TableUpdateViewQueryDefaultsSpec';
import { Table } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import { TableName } from '../../domain/table/TableName';
import type { TableSortKey } from '../../domain/table/TableSortKey';
import { GalleryView } from '../../domain/table/views/types/GalleryView';
import { GridView } from '../../domain/table/views/types/GridView';
import { ViewColumnMeta, type ViewColumnMetaEntry } from '../../domain/table/views/ViewColumnMeta';
import { ViewId } from '../../domain/table/views/ViewId';
import { ViewName } from '../../domain/table/views/ViewName';
import {
  ViewQueryDefaults,
  type ViewQueryDefaultsDTO,
} from '../../domain/table/views/ViewQueryDefaults';
import type { ICommandBus } from '../../ports/CommandBus';
import type { IEventBus } from '../../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../../ports/ExecutionContext';
import { startOperationAttribution } from '../../ports/ExecutionContext';
import {
  fieldTrashValuesMissing,
  loadedFieldTrashValues,
  type FieldTrashRecordValues,
} from '../../ports/FieldTrashRepository';
import { EventBusDomainWriteTransaction } from '../../ports/memory/EventBusDomainWriteTransaction';
import type { IFindOptions } from '../../ports/RepositoryQuery';
import type {
  ITableRecordQueryRepository,
  ITableRecordQueryStreamOptions,
} from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import {
  isUpdateManyStreamBatch,
  type PhysicalTableDuplicatePlan,
  type PhysicalTableDuplicateResult,
  type DeleteManyResult,
  type ITableRecordRepository,
  type UpdateManyStreamBatchInput,
  type UpdateManyStreamOptions,
  type UpdateManyStreamResult,
} from '../../ports/TableRecordRepository';
import type { ITableRepository, TableUpdatePersistResult } from '../../ports/TableRepository';
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../../ports/UnitOfWork';

import { FieldUndoRedoReplayService } from './FieldUndoRedoReplayService';
import type { TableUpdateFlow } from './TableUpdateFlow';

const buildContext = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('actor')._unsafeUnwrap(),
  windowId: 'window-1',
  requestId: 'req-1',
});

const buildTable = (
  withRestoredField: boolean,
  settingsOfRestoredField?: ViewColumnMetaEntry
): { table: Table; restoredFieldId: FieldId } => {
  const baseId = BaseId.create(`bse${'m'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'n'.repeat(16)}`)._unsafeUnwrap();
  const titleField = SingleLineTextField.create({
    id: FieldId.create(`fld${'o'.repeat(16)}`)._unsafeUnwrap(),
    name: FieldName.create('Title')._unsafeUnwrap(),
  })._unsafeUnwrap();
  titleField
    .setDbFieldName(DbFieldName.rehydrate(titleField.id().toString())._unsafeUnwrap())
    ._unsafeUnwrap();
  const restoredFieldId = FieldId.create(`fld${'p'.repeat(16)}`)._unsafeUnwrap();
  const fields: Field[] = [titleField];

  if (withRestoredField) {
    const restoredField = NumberField.create({
      id: restoredFieldId,
      name: FieldName.create('Score')._unsafeUnwrap(),
    })._unsafeUnwrap();
    restoredField
      .setDbFieldName(DbFieldName.rehydrate(restoredField.id().toString())._unsafeUnwrap())
      ._unsafeUnwrap();
    fields.push(restoredField);
  }

  const view = GridView.create({
    id: ViewId.create(`viw${'q'.repeat(16)}`)._unsafeUnwrap(),
    name: ViewName.create('Grid')._unsafeUnwrap(),
  })._unsafeUnwrap();
  const columnMeta = ViewColumnMeta.forView({
    viewType: view.type(),
    fields,
    primaryFieldId: titleField.id(),
  })._unsafeUnwrap();
  view
    .setColumnMeta(
      settingsOfRestoredField
        ? ViewColumnMeta.create({
            ...columnMeta.toDto(),
            [restoredFieldId.toString()]: settingsOfRestoredField,
          })._unsafeUnwrap()
        : columnMeta
    )
    ._unsafeUnwrap();
  view.setQueryDefaults(ViewQueryDefaults.empty())._unsafeUnwrap();

  return {
    table: Table.rehydrate({
      id: tableId,
      baseId,
      name: TableName.create('Undo Replay')._unsafeUnwrap(),
      fields,
      views: [view],
      primaryFieldId: titleField.id(),
    })._unsafeUnwrap(),
    restoredFieldId,
  };
};

class FakeTableRepository implements ITableRepository {
  constructor(private readonly tables: Table[]) {}
  private readIndex = 0;

  async insert(_: IExecutionContext, table: Table): Promise<Result<Table, DomainError>> {
    return ok(table);
  }

  async insertMany(
    _: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok([...tables]);
  }

  async findOne(): Promise<Result<Table, DomainError>> {
    const table = this.tables[Math.min(this.readIndex, this.tables.length - 1)];
    this.readIndex += 1;
    if (!table) {
      return err(domainError.notFound({ message: 'not found' }));
    }
    return ok(table);
  }

  async find(
    _: IExecutionContext,
    __: ISpecification<Table, ITableSpecVisitor>,
    ___?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok([]);
  }

  async updateOne(
    _: IExecutionContext,
    __: Table,
    ___: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<TableUpdatePersistResult | void, DomainError>> {
    return ok(undefined);
  }

  async restore(): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async delete(): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeCommandBus implements ICommandBus {
  readonly commands: unknown[] = [];

  async execute<TCommand, TResult>(
    _: IExecutionContext,
    command: TCommand
  ): Promise<Result<TResult, DomainError>> {
    this.commands.push(command);
    return ok(undefined as TResult);
  }
}

class FakeTableRecordQueryRepository implements ITableRecordQueryRepository {
  rows: TableRecordReadModel[] = [];

  async find(): Promise<
    Result<{ records: ReadonlyArray<TableRecordReadModel>; total: number }, DomainError>
  > {
    throw new Error('Not used in test');
  }

  async findOne(): Promise<Result<TableRecordReadModel, DomainError>> {
    throw new Error('Not used in test');
  }

  async *findStream(
    _: IExecutionContext,
    __: Table,
    ___?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    ____?: ITableRecordQueryStreamOptions
  ): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    for (const row of this.rows) {
      yield ok(row);
    }
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  async duplicatePhysicalRows(
    _context: IExecutionContext,
    _plan: PhysicalTableDuplicatePlan,
    _targetTable: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    throw new Error('Unexpected duplicatePhysicalRows in this test');
  }

  updatedBatches: UpdateManyStreamBatchInput[] = [];
  updateManyStreamUpdatedRecordIds?: ReadonlySet<string>;
  updateManyStreamVersions = new Map<string, number>();
  updateManyStreamConflictCount = 0;
  updateManyStreamCalls = 0;

  constructor(private readonly queryRepository?: FakeTableRecordQueryRepository) {}

  async insert(): Promise<Result<{ computedChanges?: ReadonlyMap<string, unknown> }, DomainError>> {
    throw new Error('Not used in test');
  }

  async insertMany(): Promise<
    Result<
      {
        computedChangesByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
        recordOrders?: ReadonlyMap<string, Record<string, number>>;
      },
      DomainError
    >
  > {
    throw new Error('Not used in test');
  }

  async insertManyStream(): Promise<Result<{ totalInserted: number }, DomainError>> {
    throw new Error('Not used in test');
  }

  async update(): Promise<Result<{ computedChanges?: ReadonlyMap<string, unknown> }, DomainError>> {
    throw new Error('Not used in test');
  }

  async updateOne(): Promise<
    Result<{ computedChanges?: ReadonlyMap<string, unknown> }, DomainError>
  > {
    throw new Error('Not used in test');
  }

  async updateMany(): Promise<
    Result<
      {
        totalUpdated: number;
        updatedRecordIds: readonly never[];
        updatedRecords: readonly never[];
      },
      DomainError
    >
  > {
    throw new Error('Not used in test');
  }

  async updateManyStream(
    _: IExecutionContext,
    __: Table,
    batches:
      | Iterable<Result<UpdateManyStreamBatchInput, DomainError>>
      | AsyncIterable<Result<UpdateManyStreamBatchInput, DomainError>>,
    options?: UpdateManyStreamOptions
  ): Promise<Result<UpdateManyStreamResult, DomainError>> {
    this.updateManyStreamCalls += 1;
    if (this.updateManyStreamConflictCount > 0) {
      this.updateManyStreamConflictCount -= 1;
      return err(
        domainError.conflict({
          code: 'view.version_conflict',
          message: 'View version conflict: viw0000000000000001',
        })
      );
    }
    let batchIndex = 0;
    const updatedRecords: Array<NonNullable<UpdateManyStreamResult['updatedRecords']>[number]> = [];
    for await (const batch of batches as AsyncIterable<
      Result<UpdateManyStreamBatchInput, DomainError>
    >) {
      if (batch.isErr()) {
        return err(batch.error);
      }
      this.updatedBatches.push(batch.value);
      const updates = isUpdateManyStreamBatch(batch.value) ? batch.value.updates : batch.value;
      const before = updatedRecords.length;
      for (const update of updates) {
        const recordId = update.record.id().toString();
        if (
          this.updateManyStreamUpdatedRecordIds &&
          !this.updateManyStreamUpdatedRecordIds.has(recordId)
        ) {
          continue;
        }
        const storedRecord = this.queryRepository?.rows.find((item) => item.id === recordId);
        const configuredNewVersion = this.updateManyStreamVersions.get(recordId);
        const oldVersion =
          storedRecord?.version ??
          (configuredNewVersion !== undefined ? configuredNewVersion - 1 : 0);
        const oldFieldValues: Record<string, unknown> = {};
        if (storedRecord) {
          for (const entry of update.record.fields().entries()) {
            const fieldId = entry.fieldId.toString();
            if (Object.prototype.hasOwnProperty.call(storedRecord.fields, fieldId)) {
              oldFieldValues[fieldId] = storedRecord.fields[fieldId];
            }
          }
        }
        updatedRecords.push({
          recordId: update.record.id(),
          oldVersion,
          newVersion: configuredNewVersion ?? (storedRecord ? storedRecord.version + 1 : 1),
          oldFieldValues,
        });
      }
      options?.onBatchUpdated?.({
        batchIndex: batchIndex++,
        updatedCount: updatedRecords.length - before,
        totalUpdated: updatedRecords.length,
        updatedRecords: updatedRecords.slice(before),
      });
    }
    return ok({
      totalUpdated: updatedRecords.length,
      updatedRecords,
    });
  }

  async deleteMany(): Promise<Result<DeleteManyResult, DomainError>> {
    throw new Error('Not used in test');
  }

  async deleteManyStream(
    ..._args: Parameters<ITableRecordRepository['deleteManyStream']>
  ): Promise<Result<{ totalDeleted: number }, DomainError>> {
    throw new Error('Unexpected deleteManyStream in this test');
  }
}

class FakeEventBus implements IEventBus {
  publishedMany: IDomainEvent[][] = [];

  async publish(): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async publishMany(
    _: IExecutionContext,
    events: ReadonlyArray<IDomainEvent>
  ): Promise<Result<void, DomainError>> {
    this.publishedMany.push([...events]);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    return work({ ...context, transaction });
  }
}

class FakeTableUpdateFlow {
  calls = 0;
  latestTable?: Table;
  mutateSpec?: ISpecification<Table, ITableSpecVisitor>;

  async execute(
    _: IExecutionContext,
    target: { table: Table },
    mutate: (
      table: Table
    ) => Result<
      { table: Table; mutateSpec?: ISpecification<Table, ITableSpecVisitor> },
      DomainError
    >
  ): Promise<
    Result<{ table: Table; events: IDomainEvent[]; postPersistEvents: IDomainEvent[] }, DomainError>
  > {
    this.calls += 1;
    const mutateResult = mutate(target.table);
    if (mutateResult.isErr()) {
      return err(mutateResult.error);
    }
    this.latestTable = mutateResult.value.table;
    this.mutateSpec = mutateResult.value.mutateSpec;
    return ok({ table: mutateResult.value.table, events: [], postPersistEvents: [] });
  }
}

const asTableUpdateFlow = (flow: FakeTableUpdateFlow): TableUpdateFlow =>
  flow as unknown as TableUpdateFlow;

describe('FieldUndoRedoReplayService', () => {
  it('replays snapshots onto an existing field via UpdateFieldCommand and table flow side effects', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const tableRepository = new FakeTableRepository([table, table]);
    const commandBus = new FakeCommandBus();
    const tableUpdateFlow = new FakeTableUpdateFlow();
    const service = new FieldUndoRedoReplayService(
      tableRepository,
      commandBus,
      new FakeTableRecordQueryRepository(),
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(tableUpdateFlow)
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: {
          id: restoredFieldId.toString(),
          name: 'Score Restored',
          type: 'number',
          notNull: false,
        },
        hasError: true,
        views: [
          {
            viewId: table.views()[0]!.id().toString(),
            columnMeta: { width: 420, order: 99 },
            query: { manualSort: true },
            orderedFieldIds: [restoredFieldId.toString(), table.primaryFieldId().toString()],
          },
        ],
      },
    });

    expect(result.isOk()).toBe(true);
    expect(commandBus.commands).toHaveLength(1);
    const command = commandBus.commands[0] as UpdateFieldCommand;
    expect(command).toBeInstanceOf(UpdateFieldCommand);
    expect(command.fieldId.toString()).toBe(restoredFieldId.toString());
    expect(command.fieldUpdate.name).toBe('Score Restored');
    expect(tableUpdateFlow.calls).toBe(2);
    const replayedMeta = tableUpdateFlow.latestTable
      ?.views()[0]
      ?.columnMeta()
      ._unsafeUnwrap()
      .toDto();
    expect(replayedMeta?.[restoredFieldId.toString()]?.order).toBe(0);
    expect(replayedMeta?.[restoredFieldId.toString()]?.width).toBe(420);
    expect(replayedMeta?.[table.primaryFieldId().toString()]?.order).toBe(1);
  });

  it('restores an attachment field saved private as private, though its snapshot omits isPublic', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const commandBus = new FakeCommandBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table, table]),
      commandBus,
      new FakeTableRecordQueryRepository(),
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: { id: restoredFieldId.toString(), name: 'Files', type: 'attachment', options: {} },
        views: [],
      },
    });

    // undoing "turn public links on" turns them off again
    const command = commandBus.commands[0] as UpdateFieldCommand;
    expect(command.fieldUpdate).toMatchObject({ options: { isPublic: false } });
  });

  it('leaves the public links as they are when a snapshot saved them on', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const commandBus = new FakeCommandBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table, table]),
      commandBus,
      new FakeTableRecordQueryRepository(),
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: {
          id: restoredFieldId.toString(),
          name: 'Files',
          type: 'attachment',
          options: { isPublic: true },
        },
        views: [],
      },
    });

    // undoing "turn public links off" (or redoing "on") does not publish: the user switches it
    const command = commandBus.commands[0] as UpdateFieldCommand;
    expect(command.fieldUpdate.options).not.toHaveProperty('isPublic');
  });

  it('brings a deleted attachment field back private', async () => {
    const initial = buildTable(false);
    const commandBus = new FakeCommandBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([initial.table, initial.table, initial.table]),
      commandBus,
      new FakeTableRecordQueryRepository(),
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    await service.replay(buildContext(), {
      baseId: initial.table.baseId().toString(),
      tableId: initial.table.id().toString(),
      snapshot: {
        field: {
          id: initial.restoredFieldId.toString(),
          name: 'Files',
          type: 'attachment',
          options: { isPublic: true },
        },
        views: [],
      },
    });

    const command = commandBus.commands[0] as CreateFieldCommand;
    expect(command).toBeInstanceOf(CreateFieldCommand);
    expect(command.field).toMatchObject({ type: 'attachment', options: {} });
    expect(command.field.options).not.toHaveProperty('isPublic');
  });

  it('creates a missing field, replays stored values, and defers constraint restoration until after data is restored', async () => {
    const initial = buildTable(false);
    const restored = buildTable(true);
    const tableRepository = new FakeTableRepository([
      initial.table,
      restored.table,
      restored.table,
    ]);
    const commandBus = new FakeCommandBus();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.rows = [
      {
        id: `rec${'r'.repeat(16)}`,
        fields: { [restored.restoredFieldId.toString()]: null },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    const eventBus = new FakeEventBus();
    const tableUpdateFlow = new FakeTableUpdateFlow();
    const service = new FieldUndoRedoReplayService(
      tableRepository,
      commandBus,
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(tableUpdateFlow)
    );

    const result = await service.replay(buildContext(), {
      baseId: initial.table.baseId().toString(),
      tableId: initial.table.id().toString(),
      snapshot: {
        field: {
          id: restored.restoredFieldId.toString(),
          name: 'Score',
          type: 'number',
          notNull: true,
        },
        views: [],
        records: [{ recordId: `rec${'r'.repeat(16)}`, value: 88 }],
      },
    });

    expect(result.isOk()).toBe(true);
    expect(commandBus.commands).toHaveLength(1);
    const command = commandBus.commands[0] as CreateFieldCommand;
    expect(command).toBeInstanceOf(CreateFieldCommand);
    expect(command.field.id).toBe(restored.restoredFieldId.toString());
    expect(command.field.notNull).toBe(false);
    expect(recordRepository.updatedBatches).toHaveLength(1);
    expect(eventBus.publishedMany).toHaveLength(1);
    const publishedEvent = eventBus.publishedMany[0]?.[0];
    if (!publishedEvent) {
      throw new Error('Expected replay to publish record update event');
    }
    expect(isRecordsBatchUpdatedEvent(publishedEvent)).toBe(true);
    expect(tableUpdateFlow.calls).toBe(1);
  });

  it('skips replay when current and snapshot cell values are structurally equal', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const queryRepository = new FakeTableRecordQueryRepository();
    const recordId = `rec${'s'.repeat(16)}`;
    queryRepository.rows = [
      {
        id: recordId,
        fields: {
          [restoredFieldId.toString()]: {
            id: 'usr1',
            title: 'Alice',
            email: 'alice@example.com',
          },
        },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table]),
      new FakeCommandBus(),
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: {
          id: restoredFieldId.toString(),
          name: 'Score',
          type: 'number',
        },
        views: [],
        records: [
          {
            recordId,
            value: {
              email: 'alice@example.com',
              title: 'Alice',
              id: 'usr1',
            },
          },
        ],
      },
    });

    expect(result.isOk()).toBe(true);
    expect(recordRepository.updatedBatches).toHaveLength(0);
    expect(eventBus.publishedMany).toHaveLength(0);
  });

  it('does not publish replay update event when storage skips the row', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const queryRepository = new FakeTableRecordQueryRepository();
    const recordId = `rec${'t'.repeat(16)}`;
    queryRepository.rows = [
      {
        id: recordId,
        fields: { [restoredFieldId.toString()]: null },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyStreamUpdatedRecordIds = new Set();
    const eventBus = new FakeEventBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table]),
      new FakeCommandBus(),
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: {
          id: restoredFieldId.toString(),
          name: 'Score',
          type: 'number',
        },
        views: [],
        records: [{ recordId, value: 88 }],
      },
    });

    expect(result.isOk()).toBe(true);
    expect(recordRepository.updatedBatches).toHaveLength(1);
    expect(eventBus.publishedMany).toHaveLength(0);
  });

  it('puts back the values of the records that are left when some were deleted since', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const left = `rec${'l'.repeat(16)}`;
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.rows = [
      {
        id: left,
        fields: { [restoredFieldId.toString()]: null },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table]),
      new FakeCommandBus(),
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: { id: restoredFieldId.toString(), name: 'Score', type: 'number' },
        views: [],
        records: [
          { recordId: `rec${'g'.repeat(16)}`, value: 11 },
          { recordId: left, value: 88 },
        ],
      },
    });

    result._unsafeUnwrap();
    const [event] = eventBus.publishedMany.flat();
    if (!event || !isRecordsBatchUpdatedEvent(event)) throw new Error('Expected an update event');
    expect(event.updates.map(({ recordId, changes }) => [recordId, changes[0]?.newValue])).toEqual([
      [left, 88],
    ]);
  });

  it('marks the parts of a long column as one change, without an operation of their own', async () => {
    const { table, restoredFieldId } = buildTable(true);
    const recordIds = Array.from(
      { length: 1100 },
      (_, index) => `rec${String(index).padStart(16, '0')}`
    );
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.rows = recordIds.map((id) => ({
      id,
      fields: { [restoredFieldId.toString()]: null },
      version: 1,
      createdByActorType: null,
      createdByActorId: null,
      lastModifiedByActorType: null,
      lastModifiedByActorId: null,
    }));
    const eventBus = new FakeEventBus();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table]),
      new FakeCommandBus(),
      queryRepository,
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: { id: restoredFieldId.toString(), name: 'Score', type: 'number' },
        views: [],
        records: recordIds.map((recordId) => ({ recordId, value: 1 })),
      },
    });

    result._unsafeUnwrap();
    const events = eventBus.publishedMany.flat().filter(isRecordsBatchUpdatedEvent);
    const whole = { totalRecordCount: 1100, totalChunkCount: 3, scope: 'chunk' };
    expect(events.map((event) => [event.updates.length, event.orchestration])).toEqual([
      [500, { ...whole, chunkIndex: 0 }],
      [500, { ...whole, chunkIndex: 1 }],
      [100, { ...whole, chunkIndex: 2 }],
    ]);
  });

  it('replays field values again when a concurrent metadata write bumps the view version', async () => {
    const initial = buildTable(false);
    const restored = buildTable(true);
    const tableRepository = new FakeTableRepository([
      initial.table,
      restored.table,
      restored.table,
      restored.table,
    ]);
    const commandBus = new FakeCommandBus();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.rows = [
      {
        id: `rec${'v'.repeat(16)}`,
        fields: { [restored.restoredFieldId.toString()]: null },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    recordRepository.updateManyStreamConflictCount = 1;
    const eventBus = new FakeEventBus();
    const service = new FieldUndoRedoReplayService(
      tableRepository,
      commandBus,
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), eventBus),
      asTableUpdateFlow(new FakeTableUpdateFlow())
    );

    const result = await service.replay(buildContext(), {
      baseId: initial.table.baseId().toString(),
      tableId: initial.table.id().toString(),
      snapshot: {
        field: {
          id: restored.restoredFieldId.toString(),
          name: 'Score',
          type: 'number',
        },
        views: [],
        records: [{ recordId: `rec${'v'.repeat(16)}`, value: 88 }],
      },
    });

    expect(result.isOk()).toBe(true);
    expect(recordRepository.updateManyStreamCalls).toBe(2);
    expect(eventBus.publishedMany).toHaveLength(1);
  });

  describe('of the values a delete put in the trash', () => {
    const [first, second] = [`rec${'v'.repeat(16)}`, `rec${'w'.repeat(16)}`];
    const setup = (cells: ReadonlyArray<number | null>, unitOfWork = new FakeUnitOfWork()) => {
      const initial = buildTable(false);
      const restored = buildTable(true);
      const fieldId = restored.restoredFieldId.toString();
      const recordIds =
        cells.length === 2
          ? [first, second]
          : cells.map((_, index) => `rec${String(index).padStart(16, '0')}`);
      const queryRepository = new FakeTableRecordQueryRepository();
      queryRepository.rows = recordIds.map((id, index) => ({
        id,
        fields: { [fieldId]: cells[index] },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      }));
      const recordRepository = new FakeTableRecordRepository(queryRepository);
      const eventBus = new FakeEventBus();
      const tableUpdateFlow = new FakeTableUpdateFlow();
      const service = new FieldUndoRedoReplayService(
        new FakeTableRepository([initial.table, ...Array(5).fill(restored.table)]),
        new FakeCommandBus(),
        queryRepository,
        recordRepository,
        new EventBusDomainWriteTransaction(unitOfWork, eventBus),
        asTableUpdateFlow(tableUpdateFlow)
      );
      const inTrash = loadedFieldTrashValues(
        recordIds.map((recordId, index) => ({ recordId, value: 88 - index }))
      );
      const replay = (options: Partial<Parameters<typeof service.replay>[1]>) =>
        service.replay(buildContext(), {
          baseId: initial.table.baseId().toString(),
          tableId: initial.table.id().toString(),
          snapshot: {
            field: { id: fieldId, name: 'Score', type: 'number', notNull: true },
            views: [],
          },
          values: inTrash,
          ...options,
        });
      const events = () => eventBus.publishedMany.flat().filter(isRecordsBatchUpdatedEvent);
      const written = () =>
        events().flatMap((event) => event.updates.map(({ recordId }) => recordId));
      return { recordRepository, tableUpdateFlow, inTrash, replay, events, written };
    };

    it('fails with the note that they are back, before anything hears of them', async () => {
      const { tableUpdateFlow, replay, written } = setup([null, null]);
      const result = await replay({
        onValuesWritten: async () => err(domainError.unexpected({ message: 'not noted' })),
      });

      expect(result._unsafeUnwrapErr().message).toBe('not noted');
      expect(written()).toEqual([]);
      expect(tableUpdateFlow.calls).toBe(0);
    });

    it('fills only the empty cells of a field that was back before', async () => {
      const { replay, written } = setup([99, null]);

      expect((await replay({ keeps: 'cells' })).isOk()).toBe(true);
      expect(written()).toEqual([second]);
    });

    it('notes nothing where all cells have their values already', async () => {
      const { recordRepository, replay, events } = setup([88, 87]);
      const onValuesWritten = vi.fn(async () => ok(undefined));

      expect((await replay({ onValuesWritten })).isOk()).toBe(true);
      expect(recordRepository.updatedBatches).toEqual([]);
      expect(onValuesWritten).not.toHaveBeenCalled();
      expect(events()).toEqual([]);
    });

    it('writes them once when what follows them has to be tried again', async () => {
      const { recordRepository, tableUpdateFlow, replay } = setup([null, null]);
      const onValuesWritten = vi.fn(async () => ok(undefined));
      vi.spyOn(tableUpdateFlow, 'execute').mockResolvedValueOnce(
        err(domainError.conflict({ code: 'view.version_conflict', message: 'conflict' })) as never
      );

      expect((await replay({ onValuesWritten })).isOk()).toBe(true);
      expect(recordRepository.updateManyStreamCalls).toBe(1);
      expect(onValuesWritten).toHaveBeenCalledTimes(1);
      expect(tableUpdateFlow.calls).toBe(1);
    });

    it('writes a page before it reads the next one, and tells of the column as one change', async () => {
      // The first record of the second page has its value already.
      const { recordRepository, inTrash, replay, events } = setup(
        Array.from({ length: 1100 }, (_, index) => (index === 500 ? 88 - index : null))
      );
      const steps: string[] = [];
      const values = {
        ...inTrash,
        pages: async function* (context: IExecutionContext) {
          expect(context.transaction).toBeDefined();
          for await (const page of inTrash.pages(context)) {
            steps.push(`read ${page._unsafeUnwrap().length}`);
            yield page;
          }
        },
      };
      const write = recordRepository.updateManyStream.bind(recordRepository);
      vi.spyOn(recordRepository, 'updateManyStream').mockImplementation(
        (context, table, batches, options) =>
          write(context, table, batches, {
            ...options,
            onBatchUpdated: (progress) => {
              steps.push(`wrote ${progress.updatedCount}`);
              options?.onBatchUpdated?.(progress);
            },
          })
      );
      const onValuesWritten = vi.fn(async () => ok(void steps.push('noted')));

      (await replay({ values, onValuesWritten }))._unsafeUnwrap();
      expect(steps).toEqual([
        ...['read 500', 'wrote 500', 'read 500', 'wrote 499', 'read 100', 'wrote 100'],
        'noted',
      ]);
      expect(recordRepository.updateManyStreamCalls).toBe(1);
      const whole = { totalRecordCount: 1099, totalChunkCount: 3, scope: 'chunk' };
      expect(events().map((event) => [event.updates.length, event.orchestration])).toEqual([
        [500, { ...whole, chunkIndex: 0 }],
        [499, { ...whole, chunkIndex: 1 }],
        [100, { ...whole, chunkIndex: 2 }],
      ]);
      const [update] = events()[0]!.updates;
      expect(update).toMatchObject({ oldVersion: 7, newVersion: 8 });
      expect(update?.changes).toMatchObject([{ oldValue: null, newValue: 88 }]);
    });

    it('fails as a whole when a later page of them is gone', async () => {
      const { tableUpdateFlow, inTrash, replay, events } = setup(Array(600).fill(null));
      const onValuesWritten = vi.fn(async () => ok(undefined));
      const values = {
        ...inTrash,
        pages: async function* (
          context: IExecutionContext
        ): ReturnType<FieldTrashRecordValues['pages']> {
          for await (const page of inTrash.pages(context)) {
            yield page;
            return yield err(fieldTrashValuesMissing());
          }
        },
      };

      const result = await replay({ values, onValuesWritten });
      expect(result._unsafeUnwrapErr().code).toBe(fieldTrashValuesMissing().code);
      expect(onValuesWritten).not.toHaveBeenCalled();
      expect(events()).toEqual([]);
      expect(tableUpdateFlow.calls).toBe(0);
    });

    it('starts from the first page again when the database gives up on the transaction', async () => {
      class DeadlockedOnce extends FakeUnitOfWork {
        override async withTransaction<T>(
          context: IExecutionContext,
          work: UnitOfWorkOperation<T>,
          options?: IUnitOfWorkOptions
        ): Promise<Result<T, DomainError>> {
          if (options?.retry !== false) await super.withTransaction(context, work);
          return super.withTransaction(context, work);
        }
      }
      const { recordRepository, replay, events } = setup(
        Array(600).fill(null),
        new DeadlockedOnce()
      );

      (await replay({}))._unsafeUnwrap();
      expect(recordRepository.updateManyStreamCalls).toBe(2);
      const whole = { totalRecordCount: 600, totalChunkCount: 2, scope: 'chunk' };
      expect(events().map((event) => [event.updates.length, event.orchestration])).toEqual([
        [500, { ...whole, chunkIndex: 0 }],
        [100, { ...whole, chunkIndex: 1 }],
      ]);
    });
  });

  it('knows on its retry which fields the first try changed along', async () => {
    const [title, amount, dependent] = ['x', 'y', 'z'].map((char) =>
      FieldId.create(`fld${char.repeat(16)}`)._unsafeUnwrap()
    ) as [FieldId, FieldId, FieldId];
    const grid = GridView.create({
      id: ViewId.create(`viw${'x'.repeat(16)}`)._unsafeUnwrap(),
      name: ViewName.create('Grid')._unsafeUnwrap(),
    })._unsafeUnwrap();
    grid.setColumnMeta(ViewColumnMeta.create({})._unsafeUnwrap())._unsafeUnwrap();
    grid.setQueryDefaults(ViewQueryDefaults.empty())._unsafeUnwrap();
    const fieldOf = (type: typeof NumberField | typeof SingleLineTextField, id: FieldId) => {
      const field = type
        .create({ id, name: FieldName.create(id.toString())._unsafeUnwrap() })
        ._unsafeUnwrap();
      field.setDbFieldName(DbFieldName.rehydrate(id.toString())._unsafeUnwrap())._unsafeUnwrap();
      return field;
    };
    const tableWith = (type: typeof NumberField | typeof SingleLineTextField) =>
      Table.rehydrate({
        id: TableId.create(`tbl${'x'.repeat(16)}`)._unsafeUnwrap(),
        baseId: BaseId.create(`bse${'x'.repeat(16)}`)._unsafeUnwrap(),
        name: TableName.create('Undo Replay Retry')._unsafeUnwrap(),
        fields: [
          fieldOf(SingleLineTextField, title),
          fieldOf(type, amount),
          fieldOf(type, dependent),
        ],
        views: [grid],
        primaryFieldId: title,
      })._unsafeUnwrap();
    const [converted, asSaved] = [tableWith(SingleLineTextField), tableWith(NumberField)];
    const queryRepository = new FakeTableRecordQueryRepository();
    const recordId = `rec${'v'.repeat(16)}`;
    queryRepository.rows = [
      {
        id: recordId,
        fields: { [amount.toString()]: null },
        version: 7,
        createdByActorType: null,
        createdByActorId: null,
        lastModifiedByActorType: null,
        lastModifiedByActorId: null,
      },
    ];
    const recordRepository = new FakeTableRecordRepository(queryRepository);
    recordRepository.updateManyStreamConflictCount = 1;
    const flow = new FakeTableUpdateFlow();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([converted, asSaved]),
      new FakeCommandBus(),
      queryRepository,
      recordRepository,
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(flow)
    );
    const query: ViewQueryDefaultsDTO = {
      filter: { fieldId: dependent.toString(), operator: 'isNot', value: 1 },
    };

    const result = await service.replay(buildContext(), {
      baseId: asSaved.baseId().toString(),
      tableId: asSaved.id().toString(),
      snapshot: {
        field: { id: amount.toString(), name: 'Amount', type: 'number' },
        views: [{ viewId: grid.id().toString(), columnMeta: {}, orderedFieldIds: [], query }],
        records: [{ recordId, value: 88 }],
      },
    });

    result._unsafeUnwrap();
    expect(recordRepository.updateManyStreamCalls).toBe(2);
    expect(
      flattenAndSpecs(flow.mutateSpec)
        .find((spec) => spec instanceof TableUpdateViewQueryDefaultsSpec)
        ?.updates()[0]
        ?.queryDefaults.toDto()
    ).toStrictEqual(query);
  });

  it('repairs a legacy hidden gallery primary while replaying a field snapshot', async () => {
    const titleField = SingleLineTextField.create({
      id: FieldId.create(`fld${'u'.repeat(16)}`)._unsafeUnwrap(),
      name: FieldName.create('Title')._unsafeUnwrap(),
    })._unsafeUnwrap();
    titleField
      .setDbFieldName(DbFieldName.rehydrate(titleField.id().toString())._unsafeUnwrap())
      ._unsafeUnwrap();
    const scoreField = NumberField.create({
      id: FieldId.create(`fld${'v'.repeat(16)}`)._unsafeUnwrap(),
      name: FieldName.create('Score')._unsafeUnwrap(),
    })._unsafeUnwrap();
    scoreField
      .setDbFieldName(DbFieldName.rehydrate(scoreField.id().toString())._unsafeUnwrap())
      ._unsafeUnwrap();
    const gallery = GalleryView.create({
      id: ViewId.create(`viw${'w'.repeat(16)}`)._unsafeUnwrap(),
      name: ViewName.create('Gallery')._unsafeUnwrap(),
    })._unsafeUnwrap();
    gallery
      .setColumnMeta(
        ViewColumnMeta.create({
          [titleField.id().toString()]: { order: 0, width: 200, visible: false },
          [scoreField.id().toString()]: { order: 1 },
        })._unsafeUnwrap()
      )
      ._unsafeUnwrap();
    gallery.setQueryDefaults(ViewQueryDefaults.empty())._unsafeUnwrap();
    const table = Table.rehydrate({
      id: TableId.create(`tbl${'w'.repeat(16)}`)._unsafeUnwrap(),
      baseId: BaseId.create(`bse${'w'.repeat(16)}`)._unsafeUnwrap(),
      name: TableName.create('Undo Replay Gallery')._unsafeUnwrap(),
      fields: [titleField, scoreField],
      views: [gallery],
      primaryFieldId: titleField.id(),
    })._unsafeUnwrap();

    const flow = new FakeTableUpdateFlow();
    const service = new FieldUndoRedoReplayService(
      new FakeTableRepository([table, table]),
      new FakeCommandBus(),
      new FakeTableRecordQueryRepository(),
      new FakeTableRecordRepository(),
      new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
      asTableUpdateFlow(flow)
    );

    const result = await service.replay(buildContext(), {
      baseId: table.baseId().toString(),
      tableId: table.id().toString(),
      snapshot: {
        field: {
          id: scoreField.id().toString(),
          name: 'Score',
          type: 'number',
        },
        views: [
          {
            viewId: gallery.id().toString(),
            columnMeta: { visible: false },
            orderedFieldIds: [],
          },
        ],
      },
    });

    expect(result.isOk()).toBe(true);
    const persisted = flattenAndSpecs(flow.mutateSpec).find(
      (spec): spec is TableUpdateViewColumnMetaSpec => spec instanceof TableUpdateViewColumnMetaSpec
    );
    const update = persisted?.updates().find((item) => item.viewId.equals(gallery.id()));
    const payload = update?.columnMeta.toDto();
    expect(payload?.[titleField.id().toString()]).toMatchObject({
      order: 0,
      width: 200,
      visible: true,
    });
    expect(payload?.[scoreField.id().toString()]).toMatchObject({
      order: 1,
      visible: false,
    });
  });

  it('gives a field it creates its saved settings only, one that is there keeps its other ones', async () => {
    const { restoredFieldId } = buildTable(true);
    const id = restoredFieldId.toString();
    /** The settings of the field a replay leaves in a view that hid it as a new one. */
    const replayed = async (isCreated: boolean, columnMeta: ViewColumnMetaEntry | null) => {
      const before = buildTable(!isCreated).table;
      const after = buildTable(true, { order: 9, hidden: true }).table;
      const view = after.views()[0]!;
      const flow = new FakeTableUpdateFlow();
      const service = new FieldUndoRedoReplayService(
        new FakeTableRepository([before, after]),
        new FakeCommandBus(),
        new FakeTableRecordQueryRepository(),
        new FakeTableRecordRepository(),
        new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
        asTableUpdateFlow(flow)
      );
      const result = await service.replay(buildContext(), {
        baseId: after.baseId().toString(),
        tableId: after.id().toString(),
        snapshot: {
          field: { id, name: 'Score', type: 'number' },
          views: [{ viewId: view.id().toString(), columnMeta, orderedFieldIds: [] }],
        },
      });
      result._unsafeUnwrap();
      return flattenAndSpecs(flow.mutateSpec)
        .find((spec) => spec instanceof TableUpdateViewColumnMetaSpec)
        ?.updates()[0]
        ?.columnMeta.toDto()[id];
    };

    expect(await replayed(true, { width: 120 })).toEqual({ order: 9, width: 120 });
    expect(await replayed(true, { width: 120, hidden: true })).toEqual({
      order: 9,
      width: 120,
      hidden: true,
    });
    expect(await replayed(true, null)).toEqual({ order: 9 });
    expect(await replayed(false, { width: 120 })).toEqual({ order: 9, width: 120, hidden: true });
  });

  it('puts back into a view query only what is about the field it replays', async () => {
    const title = SingleLineTextField.create({
      id: FieldId.create(`fld${'x'.repeat(16)}`)._unsafeUnwrap(),
      name: FieldName.create('Title')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const score = NumberField.create({
      id: FieldId.create(`fld${'y'.repeat(16)}`)._unsafeUnwrap(),
      name: FieldName.create('Score')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const [text, number, gone] = [
      title.id().toString(),
      score.id().toString(),
      `fld${'z'.repeat(16)}`,
    ];
    /** The query written by a replay of the field `about`. */
    const written = async (
      about: Field,
      now: ViewQueryDefaultsDTO,
      /** Missing for a view another window made since. */
      query: ViewQueryDefaultsDTO | undefined,
      conditionKinds?: Record<string, string>
    ) => {
      const grid = GridView.create({
        id: ViewId.create(`viw${'x'.repeat(16)}`)._unsafeUnwrap(),
        name: ViewName.create('Grid')._unsafeUnwrap(),
      })._unsafeUnwrap();
      grid.setColumnMeta(ViewColumnMeta.create({})._unsafeUnwrap())._unsafeUnwrap();
      grid.setQueryDefaults(ViewQueryDefaults.create(now)._unsafeUnwrap())._unsafeUnwrap();
      const table = Table.rehydrate({
        id: TableId.create(`tbl${'x'.repeat(16)}`)._unsafeUnwrap(),
        baseId: BaseId.create(`bse${'x'.repeat(16)}`)._unsafeUnwrap(),
        name: TableName.create('Undo Replay Query')._unsafeUnwrap(),
        fields: [title, score],
        views: [grid],
        primaryFieldId: title.id(),
      })._unsafeUnwrap();
      const flow = new FakeTableUpdateFlow();
      const service = new FieldUndoRedoReplayService(
        new FakeTableRepository([table, table]),
        new FakeCommandBus(),
        new FakeTableRecordQueryRepository(),
        new FakeTableRecordRepository(),
        new EventBusDomainWriteTransaction(new FakeUnitOfWork(), new FakeEventBus()),
        asTableUpdateFlow(flow)
      );
      const result = await service.replay(buildContext(), {
        baseId: table.baseId().toString(),
        tableId: table.id().toString(),
        snapshot: {
          field:
            about === title
              ? { id: text, name: 'Title', type: 'singleLineText' }
              : { id: number, name: 'Score', type: 'number' },
          views: query
            ? [{ viewId: grid.id().toString(), columnMeta: {}, orderedFieldIds: [], query }]
            : [],
          ...(conditionKinds ? { conditionKinds } : {}),
        },
      });
      result._unsafeUnwrap();
      return flattenAndSpecs(flow.mutateSpec)
        .find((spec) => spec instanceof TableUpdateViewQueryDefaultsSpec)
        ?.updates()[0]
        ?.queryDefaults.toDto();
    };
    const pinyin = (fieldId: string) =>
      ({ fieldId, order: 'desc', collation: 'zh-pinyin' }) as const;
    const plain = (fieldId: string) => ({ fieldId, order: 'desc' }) as const;
    const isEmpty = (fieldId: string) => ({ fieldId, operator: 'isEmpty' as const, value: null });

    // The rest is as the delete left it: as saved, though it does not say whether the sort is manual.
    const whole = { sort: [pinyin(text), plain(number)], group: [plain(number)] };
    expect(await written(score, { sort: [pinyin(text)], manualSort: false }, whole)).toStrictEqual(
      whole
    );

    // A view that names a field the table does not have cannot be read: neither from what was
    // saved nor from what it says now.
    expect(
      await written(
        title,
        { sort: [plain(gone)], group: [plain(gone)] },
        {
          filter: { conjunction: 'or', items: [isEmpty(gone), isEmpty(text)] },
          sort: [pinyin(gone), pinyin(text)],
          group: [plain(gone)],
          manualSort: true,
        }
      )
    ).toStrictEqual({
      filter: { conjunction: 'or', items: [isEmpty(text)] },
      sort: [pinyin(text)],
      manualSort: true,
    });

    // Made a number since: without its text condition and not in pinyin, as that left it.
    const numeric = { filter: null, sort: [plain(number)], manualSort: false };
    expect(
      await written(title, numeric, {
        filter: { fieldId: number, operator: 'contains', value: 'old' },
        sort: [pinyin(number)],
        manualSort: false,
      })
    ).toStrictEqual(numeric);

    // Its own condition only when it was made for values of the type the field has now.
    const own = { filter: isEmpty(number), sort: [plain(number)], manualSort: false };
    const kind = getFieldConditionKind(score);
    expect(await written(score, {}, own, { [number]: kind })).toStrictEqual(own);
    const { filter: _filter, ...sorted } = own;
    expect(await written(score, {}, own, { [number]: getFieldConditionKind(title) })).toStrictEqual(
      sorted
    );

    // A view that was not there to be saved is written only to take out what cannot be evaluated.
    const compared = { type: 'field' as const, fieldId: text };
    const comparison = { fieldId: number, operator: 'is' as const, value: compared };
    expect(await written(score, { filter: comparison }, undefined)).toStrictEqual({ filter: null });
    expect(await written(score, { filter: isEmpty(number) }, undefined)).toBeUndefined();

    // Grouped by, it can be in pinyin only while the sort is manual, which it no longer is.
    expect(
      await written(
        title,
        { sort: [plain(number)], manualSort: false },
        { sort: [pinyin(text)], group: [plain(text)], manualSort: true }
      )
    ).toStrictEqual({
      sort: [plain(number), plain(text)],
      group: [plain(text)],
      manualSort: false,
    });
  });
});
