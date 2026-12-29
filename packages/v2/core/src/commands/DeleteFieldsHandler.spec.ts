import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { FieldDeletionPreparationService } from '../application/services/FieldDeletionPreparationService';
import { FieldDeletionSideEffectService } from '../application/services/FieldDeletionSideEffectService';
import { withFieldDeletionBoundaries } from '../application/services/FieldDeletionUndo';
import type { FieldUndoRedoSnapshotService } from '../application/services/FieldUndoRedoSnapshotService';
import type { ForeignTableLoaderService } from '../application/services/ForeignTableLoaderService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type {
  UndoRedoStackEntryInput,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { DomainEventName } from '../domain/shared/DomainEventName';
import { OccurredAt } from '../domain/shared/OccurredAt';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type { Field } from '../domain/table/fields/Field';
import { createNewLinkField } from '../domain/table/fields/FieldFactory';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { LastModifiedByField } from '../domain/table/fields/types/LastModifiedByField';
import { LastModifiedTimeField } from '../domain/table/fields/types/LastModifiedTimeField';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import { LinkFieldConfig } from '../domain/table/fields/types/LinkFieldConfig';
import { ForeignTable } from '../domain/table/ForeignTable';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import { ViewName } from '../domain/table/views/ViewName';
import type { IEventBus } from '../ports/EventBus';
import {
  bindUnitOfWorkTransaction,
  startOperationAttribution,
  type IExecutionContext,
  type IUnitOfWorkTransaction,
} from '../ports/ExecutionContext';
import type { FieldDeleteSnapshotSinkInput } from '../ports/FieldDeleteSnapshotSink';
import { FieldOperationKind } from '../ports/FieldOperationPlugin';
import { DefaultTableMapper } from '../ports/mappers/defaults/DefaultTableMapper';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type { ITableRepository } from '../ports/TableRepository';
import type { TableProvisionOperationOptions, TableProvisionState } from '../ports/TableRepository';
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
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../ports/UnitOfWork';
import { DeleteFieldsCommand } from './DeleteFieldsCommand';
import { DeleteFieldsHandler } from './DeleteFieldsHandler';
import {
  createFieldOperationPluginRunner,
  createTrackedFieldOperationPlugin,
} from './fieldOperationPluginRunnerTestUtils';

const createContext = (): IExecutionContext => ({
  operationAttribution: startOperationAttribution(),
  actorId: ActorId.create('system')._unsafeUnwrap(),
});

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

const createBaseId = (seed: string) => BaseId.create(`bse${seed.repeat(16)}`)._unsafeUnwrap();
const createTableId = (seed: string) => TableId.create(`tbl${seed.repeat(16)}`)._unsafeUnwrap();
const createFieldId = (seed: string) => FieldId.create(`fld${seed.repeat(16)}`)._unsafeUnwrap();

const buildEvent = (): IDomainEvent => ({
  name: DomainEventName.fieldDeleted(),
  occurredAt: OccurredAt.now(),
});

const fieldIdsFromDeleteContexts = (
  contexts: ReadonlyArray<{ kind: string; payload: unknown }>
): string[] =>
  contexts.map((context) => {
    expect(context.kind).toBe(FieldOperationKind.delete);
    return (context.payload as { fieldId: FieldId }).fieldId.toString();
  });

const snapshotFieldIds = (commands: ReadonlyArray<UndoRedoCommandData>): string[] =>
  commands.map((command) => {
    expect(command.type).toBe('ApplyFieldSnapshot');
    if (command.type !== 'ApplyFieldSnapshot') {
      throw new Error('Expected ApplyFieldSnapshot command');
    }
    return command.payload.snapshot.field.id;
  });

const deleteFieldsLeafIds = (commands: ReadonlyArray<UndoRedoCommandData>): string[] => {
  const [leaf] = commands;
  if (leaf?.type !== 'DeleteFields') {
    throw new Error(
      `Expected one DeleteFields command, got ${commands.map((command) => command.type).join(', ')}`
    );
  }
  return [...leaf.payload.fieldIds];
};

const buildTable = (baseId: BaseId, tableId: TableId, fieldIds: readonly FieldId[]) => {
  const builder = Table.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create('Delete Fields Table')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(createFieldId('p'))
    .withName(FieldName.create('Primary')._unsafeUnwrap())
    .primary()
    .done();

  for (const [index, fieldId] of fieldIds.entries()) {
    builder
      .field()
      .number()
      .withId(fieldId)
      .withName(FieldName.create(`Field ${index + 1}`)._unsafeUnwrap())
      .done();
  }

  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

const buildSelfLinkedAuditTable = () => {
  const baseId = createBaseId('m');
  const tableId = createTableId('m');
  const primaryFieldId = createFieldId('n');
  const directFieldA = createFieldId('o');
  const symmetricFieldA = createFieldId('q');
  const directFieldB = createFieldId('r');
  const symmetricFieldB = createFieldId('s');
  const lastModifiedTimeFieldId = createFieldId('t');
  const lastModifiedByFieldId = createFieldId('u');
  const builder = Table.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create('Self-linked audit table')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(primaryFieldId)
    .withName(FieldName.create('Primary')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .lastModifiedTime()
    .withId(lastModifiedTimeFieldId)
    .withName(FieldName.create('Last modified time')._unsafeUnwrap())
    .withTrackedFieldIds([symmetricFieldA, symmetricFieldB])
    .done();
  builder
    .field()
    .lastModifiedBy()
    .withId(lastModifiedByFieldId)
    .withName(FieldName.create('Last modified by')._unsafeUnwrap())
    .withTrackedFieldIds([symmetricFieldA, symmetricFieldB])
    .done();
  builder.view().grid().withName(ViewName.create('Frozen A')._unsafeUnwrap()).done();
  builder.view().grid().withName(ViewName.create('Frozen B')._unsafeUnwrap()).done();
  const seedResult = builder.build();
  expect(seedResult.isOk(), `Building audit table: ${JSON.stringify(seedResult)}`).toBe(true);
  const seedTable = seedResult._unsafeUnwrap();

  const createSelfLinkPair = (
    directId: FieldId,
    symmetricId: FieldId,
    directName: string,
    symmetricName: string
  ) => {
    const directResult = createNewLinkField({
      id: directId,
      name: FieldName.create(directName)._unsafeUnwrap(),
      config: LinkFieldConfig.create({
        relationship: 'manyMany',
        foreignTableId: tableId.toString(),
        lookupFieldId: primaryFieldId.toString(),
        isOneWay: false,
        symmetricFieldId: symmetricId.toString(),
      })._unsafeUnwrap(),
      baseId,
      hostTableId: tableId,
    });
    expect(directResult.isOk(), JSON.stringify(directResult)).toBe(true);
    const direct = directResult._unsafeUnwrap() as LinkField;
    const symmetricResult = direct
      .buildSymmetricField({
        foreignTable: ForeignTable.from(seedTable),
        hostTable: seedTable,
        symmetricFieldId: symmetricId,
      })
      .andThen((field) =>
        field.withName({
          newId: symmetricId,
          newName: FieldName.create(symmetricName)._unsafeUnwrap(),
          baseId,
          tableId,
        })
      );
    expect(symmetricResult.isOk(), JSON.stringify(symmetricResult)).toBe(true);
    const symmetric = symmetricResult._unsafeUnwrap() as LinkField;
    return { direct, symmetric };
  };
  const pairA = createSelfLinkPair(directFieldA, symmetricFieldA, 'Direct A', 'Symmetric A');
  const pairB = createSelfLinkPair(directFieldB, symmetricFieldB, 'Direct B', 'Symmetric B');
  const tableResult = Table.rehydrate({
    id: tableId,
    baseId,
    name: seedTable.name(),
    fields: [
      ...seedTable.getFields(),
      pairA.direct,
      pairA.symmetric,
      pairB.direct,
      pairB.symmetric,
    ],
    views: seedTable.views(),
    primaryFieldId,
  });
  expect(tableResult.isOk(), `Rehydrating self links: ${JSON.stringify(tableResult)}`).toBe(true);
  const table = tableResult._unsafeUnwrap();
  const orderedFieldIds = [
    primaryFieldId,
    directFieldA,
    symmetricFieldA,
    directFieldB,
    symmetricFieldB,
    lastModifiedTimeFieldId,
    lastModifiedByFieldId,
  ];
  const mapper = new DefaultTableMapper();
  const dtoResult = mapper.toDTO(table);
  expect(dtoResult.isOk(), JSON.stringify(dtoResult)).toBe(true);
  const dto = dtoResult._unsafeUnwrap();
  const configuredResult = mapper.toDomain({
    ...dto,
    views: dto.views.map((view, index) => ({
      ...view,
      columnMeta: Object.fromEntries(
        orderedFieldIds.map((fieldId, order) => [fieldId.toString(), { order }])
      ),
      options: {
        frozenFieldId: (index === 0 ? symmetricFieldA : symmetricFieldB).toString(),
      },
    })),
  });
  expect(configuredResult.isOk(), JSON.stringify(configuredResult)).toBe(true);

  return {
    table: configuredResult._unsafeUnwrap(),
    baseId,
    tableId,
    primaryFieldId,
    directFieldIds: [directFieldA, directFieldB] as const,
    symmetricFieldIds: [symmetricFieldA, symmetricFieldB] as const,
    lastModifiedTimeFieldId,
    lastModifiedByFieldId,
  };
};

class FakeTableRepository implements ITableRepository {
  tables: Table[] = [];
  updated: Table[] = [];
  provisionStates: Array<{ table: Table; state: TableProvisionState }> = [];
  findCalls = 0;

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
    spec: ISpecification<Table, ITableSpecVisitor>,
    ___?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    this.findCalls += 1;
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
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

  async restore(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async setProvisionState(
    _: IExecutionContext,
    table: Table,
    state: TableProvisionState,
    __?: TableProvisionOperationOptions
  ): Promise<Result<void, DomainError>> {
    this.provisionStates.push({ table, state });
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  updated: Table[] = [];
  updateContexts: IExecutionContext[] = [];
  readonly metadataRecoveryContexts: IExecutionContext[] = [];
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
    context: IExecutionContext,
    table: Table,
    __: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    this.updated.push(table);
    this.updateContexts.push(context);
    return ok(table);
  }

  async updateMetadataAfterDataCommit(context: IExecutionContext, table: Table) {
    this.metadataRecoveryContexts.push(context);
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
  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    return work(transactionContext);
  }
}

class SplitDeleteUnitOfWork implements IUnitOfWork {
  private interruptDataCommitCallback = true;

  constructor(private readonly tableRepository: FakeTableRepository) {}

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<T, DomainError>> {
    const scope = options?.scope ?? 'data';
    if (context.transactions?.[scope]) return work(context);
    const initialMetadata = this.tableRepository.tables;
    const bound = bindUnitOfWorkTransaction(context, { kind: 'unitOfWorkTransaction', scope });
    const result = await work(bound);
    if (scope === 'meta' && result.isErr()) this.tableRepository.tables = initialMetadata;
    if (scope === 'data' && result.isOk() && this.interruptDataCommitCallback) {
      this.interruptDataCommitCallback = false;
      expect(options?.retry).toBe(false);
      return err(domainError.infrastructure({ message: 'data after-commit callback interrupted' }));
    }
    return result;
  }
}

class FakeFieldDeletionSideEffectService {
  calls: Array<{ table: Table; fields: ReadonlyArray<FieldId> }> = [];
  events: IDomainEvent[] = [];

  async execute(
    _: IExecutionContext,
    input: { table: Table; fields: ReadonlyArray<Field>; foreignTables: ReadonlyArray<Table> }
  ): Promise<Result<{ events: ReadonlyArray<IDomainEvent>; appliedDeletions: [] }, DomainError>> {
    this.calls.push({
      table: input.table,
      fields: input.fields.map((field) => field.id()),
    });
    return ok({ events: [...this.events], appliedDeletions: [] });
  }
}

class FakeForeignTableLoaderService {
  calls: Array<{ references: ReadonlyArray<unknown> }> = [];

  constructor(private readonly tables: ReadonlyArray<Table> = []) {}

  async load(
    _: IExecutionContext,
    input: { references: ReadonlyArray<unknown> }
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    this.calls.push({ references: [...input.references] });
    return ok(this.tables);
  }
}

class FakeFieldUndoRedoSnapshotService {
  captured: Array<{ tableId: TableId; fieldId: FieldId; includeRecords?: boolean }> = [];
  captureManyCalls: Array<{ tableId: TableId; fieldIds: ReadonlyArray<FieldId> }> = [];
  records: Array<{ recordId: string; value: number }> = [];

  async capture(
    _: IExecutionContext,
    table: Table,
    fieldId: FieldId,
    options?: { includeRecords?: boolean }
  ) {
    this.captured.push({
      tableId: table.id(),
      fieldId,
      includeRecords: options?.includeRecords,
    });
    return ok({
      field: {
        id: fieldId.toString(),
        name: `Snapshot ${fieldId.toString()}`,
        type: 'singleLineText',
      },
      views: [],
    });
  }

  async captureMany(_: IExecutionContext, table: Table, fieldIds: ReadonlyArray<FieldId>) {
    this.captureManyCalls.push({ tableId: table.id(), fieldIds: [...fieldIds] });
    return ok(
      fieldIds.map((fieldId) => ({
        field: {
          id: fieldId.toString(),
          name: `Snapshot ${fieldId.toString()}`,
          type: 'singleLineText',
        },
        views: [],
        records: this.records,
      }))
    );
  }
}

class FakeUndoRedoService {
  entries: Array<{
    tableId: TableId;
    entry: UndoRedoStackEntryInput;
  }> = [];

  async appendEntry(_: IExecutionContext, tableId: TableId, entry: UndoRedoStackEntryInput) {
    this.entries.push({ tableId, entry });
    return ok(undefined);
  }
}

class FakeFieldDeleteSnapshotSink {
  calls: FieldDeleteSnapshotSinkInput[] = [];
  completions = 0;
  readonly completionContexts: IExecutionContext[] = [];
  readonly completedOperations = new Map<string, FieldDeleteSnapshotSinkInput>();
  failCompletion = false;

  async hasCompletedReplay(context: IExecutionContext, tableId: string, trashId: string) {
    return ok(
      this.completedOperations.has(`${tableId}:${trashId}:${context.undoRedo?.operationId}`)
    );
  }

  async prepare(_: IExecutionContext, input: FieldDeleteSnapshotSinkInput) {
    this.calls.push(input);
    return ok({
      trashId: input.trashId ?? 'field-trash',
      complete: async (context: IExecutionContext) => {
        this.completions += 1;
        this.completionContexts.push(context);
        if (this.failCompletion)
          return err(domainError.unexpected({ message: 'trash write failed' }));
        const operationId = context.undoRedo?.operationId;
        if (input.trashId && operationId) {
          this.completedOperations.set(`${input.tableId}:${input.trashId}:${operationId}`, input);
        }
        return ok(undefined);
      },
    });
  }
}

const createHarness = (table: Table, splitTransactions = false) => {
  const tableRepository = new FakeTableRepository();
  tableRepository.tables.push(table);
  const schemaRepository = new FakeTableSchemaRepository();
  const eventBus = new FakeEventBus();
  const unitOfWork = splitTransactions
    ? new SplitDeleteUnitOfWork(tableRepository)
    : new FakeUnitOfWork();
  const tableUpdateFlow = new TableUpdateFlow(
    tableRepository,
    schemaRepository,
    eventBus,
    unitOfWork
  );
  const sideEffectService = new FakeFieldDeletionSideEffectService();
  sideEffectService.events = [buildEvent()];
  const foreignTableLoader = new FakeForeignTableLoaderService();
  const snapshotService = new FakeFieldUndoRedoSnapshotService();
  const undoRedoService = new FakeUndoRedoService();
  const fieldDeleteSnapshotSink = new FakeFieldDeleteSnapshotSink();

  return {
    tableRepository,
    schemaRepository,
    eventBus,
    tableUpdateFlow,
    sideEffectService,
    foreignTableLoader,
    snapshotService,
    undoRedoService,
    fieldDeleteSnapshotSink,
  };
};

describe('DeleteFieldsHandler', () => {
  it('bulk deletes fields once while preserving plugins and undo/redo commands', async () => {
    const baseId = createBaseId('a');
    const tableId = createTableId('a');
    const targetFieldA = createFieldId('b');
    const targetFieldB = createFieldId('c');
    const initialTable = buildTable(baseId, tableId, [targetFieldA, targetFieldB]);
    const harness = createHarness(initialTable);
    const { plugin, calls } = createTrackedFieldOperationPlugin([FieldOperationKind.delete]);
    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      harness.sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        harness.tableRepository,
        harness.foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner([plugin]),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );

    const command = DeleteFieldsCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldIds: [targetFieldA.toString(), targetFieldB.toString(), targetFieldA.toString()],
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    const payload = result._unsafeUnwrap();
    expect(payload.table.getFields((field) => field.id().equals(targetFieldA))).toHaveLength(0);
    expect(payload.table.getFields((field) => field.id().equals(targetFieldB))).toHaveLength(0);
    expect(payload.events.length).toBeGreaterThan(0);

    expect(harness.tableRepository.updated).toHaveLength(1);
    expect(harness.schemaRepository.updated).toHaveLength(1);
    expect(harness.tableRepository.findCalls).toBe(1);
    expect(harness.sideEffectService.calls).toHaveLength(1);
    expect(harness.sideEffectService.calls[0]?.fields.map((fieldId) => fieldId.toString())).toEqual(
      [targetFieldA.toString(), targetFieldB.toString()]
    );

    expect(harness.snapshotService.captureManyCalls).toHaveLength(1);
    expect(
      harness.snapshotService.captureManyCalls[0]?.fieldIds.map((fieldId) => fieldId.toString())
    ).toEqual([targetFieldA.toString(), targetFieldB.toString()]);
    expect(harness.snapshotService.captured).toHaveLength(0);
    expect(harness.fieldDeleteSnapshotSink.calls).toHaveLength(1);
    expect(harness.fieldDeleteSnapshotSink.calls[0]?.fieldIds).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
    expect(
      harness.fieldDeleteSnapshotSink.calls[0]?.snapshots.map((item) => item.snapshot.field.id)
    ).toEqual([targetFieldA.toString(), targetFieldB.toString()]);
    expect(harness.fieldDeleteSnapshotSink.completions).toBe(1);
    expect(harness.fieldDeleteSnapshotSink.completionContexts[0]).toBe(
      harness.schemaRepository.updateContexts[0]
    );

    expect(fieldIdsFromDeleteContexts(calls.prepare)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
    expect(fieldIdsFromDeleteContexts(calls.guard)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
    expect(fieldIdsFromDeleteContexts(calls.beforePersist)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
    expect(calls.beforePersist.every((context) => context.isTransactionBound)).toBe(true);
    expect(fieldIdsFromDeleteContexts(calls.afterCommit)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);

    expect(harness.undoRedoService.entries).toHaveLength(1);
    const entry = harness.undoRedoService.entries[0];
    expect(entry?.tableId.equals(tableId)).toBe(true);

    const undoLeaves = flattenUndoRedoCommands(entry!.entry.undoCommand);
    expect(undoLeaves.map((leaf) => leaf.type)).toEqual([
      'ApplyFieldSnapshot',
      'ApplyFieldSnapshot',
    ]);
    expect(snapshotFieldIds(undoLeaves)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
    expect(undoLeaves.map((leaf) => leaf.payload)).toEqual([
      expect.not.objectContaining({ trashId: 'field-trash' }),
      expect.objectContaining({ trashId: 'field-trash' }),
    ]);

    const redoLeaves = flattenUndoRedoCommands(entry!.entry.redoCommand);
    expect(redoLeaves.map((leaf) => leaf.type)).toEqual(['DeleteFields']);
    expect(deleteFieldsLeafIds(redoLeaves)).toEqual([
      targetFieldA.toString(),
      targetFieldB.toString(),
    ]);
  });

  it('accumulates cleanup for multiple self-link symmetric deletions on one table', async () => {
    const fixture = buildSelfLinkedAuditTable();
    const harness = createHarness(fixture.table);
    const sideEffectService = new FieldDeletionSideEffectService(harness.tableUpdateFlow);
    const foreignTableLoader = new FakeForeignTableLoaderService([fixture.table]);
    const preparationService = new FieldDeletionPreparationService(
      harness.tableRepository,
      foreignTableLoader as unknown as ForeignTableLoaderService,
      sideEffectService,
      new DefaultTableMapper()
    );
    const previewResult = await preparationService.prepare(
      createContext(),
      {
        baseId: fixture.baseId,
        tableId: fixture.tableId,
        fieldIds: fixture.directFieldIds,
      },
      { table: fixture.table }
    );
    expect(previewResult.isOk(), JSON.stringify(previewResult)).toBe(true);
    const preview = previewResult._unsafeUnwrap();

    expect(harness.tableRepository.updated).toHaveLength(0);
    expect(preview.symmetricTargets.map((target) => target.fieldId)).toEqual(
      fixture.symmetricFieldIds.map((fieldId) => fieldId.toString())
    );

    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      sideEffectService,
      preparationService,
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );
    const command = DeleteFieldsCommand.create({
      baseId: fixture.baseId.toString(),
      tableId: fixture.tableId.toString(),
      fieldIds: fixture.directFieldIds.map((fieldId) => fieldId.toString()),
    })._unsafeUnwrap();
    const handleResult = await handler.handle(createContext(), command);
    expect(handleResult.isOk(), JSON.stringify(handleResult)).toBe(true);
    const result = handleResult._unsafeUnwrap();
    const persisted = harness.tableRepository.tables.find((table) =>
      table.id().equals(fixture.tableId)
    )!;
    const deletedFieldIds = [...fixture.directFieldIds, ...fixture.symmetricFieldIds];

    const expectCleanAggregate = (table: Table) => {
      for (const deletedFieldId of deletedFieldIds) {
        expect(table.getFields((field) => field.id().equals(deletedFieldId))).toHaveLength(0);
      }
      const lastModifiedTime = table
        .getField((field) => field.id().equals(fixture.lastModifiedTimeFieldId))
        ._unsafeUnwrap();
      const lastModifiedBy = table
        .getField((field) => field.id().equals(fixture.lastModifiedByFieldId))
        ._unsafeUnwrap();
      expect(lastModifiedTime).toBeInstanceOf(LastModifiedTimeField);
      expect(lastModifiedBy).toBeInstanceOf(LastModifiedByField);
      expect(
        (lastModifiedTime as LastModifiedTimeField)
          .trackedFieldIds()
          .map((fieldId) => fieldId.toString())
      ).toEqual([]);
      expect(
        (lastModifiedBy as LastModifiedByField)
          .trackedFieldIds()
          .map((fieldId) => fieldId.toString())
      ).toEqual([]);
      for (const view of table.views()) {
        expect(view.options()).toEqual({ frozenFieldId: fixture.primaryFieldId.toString() });
        const columnMeta = view.columnMeta()._unsafeUnwrap().toDto();
        for (const deletedFieldId of deletedFieldIds) {
          expect(columnMeta).not.toHaveProperty(deletedFieldId.toString());
        }
      }
    };

    expectCleanAggregate(result.table);
    expectCleanAggregate(persisted);
    const mapper = new DefaultTableMapper();
    expect(mapper.toDTO(persisted)._unsafeUnwrap()).toEqual(
      mapper.toDTO(result.table)._unsafeUnwrap()
    );
  });

  it('deletes both halves of one self link once without obsolete symmetric side effects', async () => {
    const fixture = buildSelfLinkedAuditTable();
    const harness = createHarness(fixture.table);
    const sideEffectService = new FieldDeletionSideEffectService(harness.tableUpdateFlow);
    const foreignTableLoader = new FakeForeignTableLoaderService([fixture.table]);
    const preparationService = new FieldDeletionPreparationService(
      harness.tableRepository,
      foreignTableLoader as unknown as ForeignTableLoaderService,
      sideEffectService,
      new DefaultTableMapper()
    );
    const bothHalves = [fixture.directFieldIds[0], fixture.symmetricFieldIds[0]] as const;
    const previewResult = await preparationService.prepare(
      createContext(),
      {
        baseId: fixture.baseId,
        tableId: fixture.tableId,
        fieldIds: bothHalves,
      },
      { table: fixture.table }
    );
    expect(previewResult.isOk(), JSON.stringify(previewResult)).toBe(true);
    const preview = previewResult._unsafeUnwrap();
    expect(preview.symmetricTargets).toEqual([]);
    expect(preview.sideEffects.sideEffects).toEqual([]);
    expect(harness.tableRepository.updated).toHaveLength(0);

    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      sideEffectService,
      preparationService,
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );
    const command = DeleteFieldsCommand.create({
      baseId: fixture.baseId.toString(),
      tableId: fixture.tableId.toString(),
      fieldIds: bothHalves.map((fieldId) => fieldId.toString()),
    })._unsafeUnwrap();
    const handleResult = await handler.handle(createContext(), command);
    expect(handleResult.isOk(), JSON.stringify(handleResult)).toBe(true);
    const result = handleResult._unsafeUnwrap();
    const persisted = harness.tableRepository.tables.find((table) =>
      table.id().equals(fixture.tableId)
    )!;

    for (const deletedFieldId of bothHalves) {
      expect(result.table.getFields((field) => field.id().equals(deletedFieldId))).toHaveLength(0);
      expect(persisted.getFields((field) => field.id().equals(deletedFieldId))).toHaveLength(0);
    }
    expect(
      result.events.filter((event) => event.name.equals(DomainEventName.fieldDeleted()))
    ).toHaveLength(2);
    expect(harness.undoRedoService.entries).toHaveLength(1);
    const undoLeaves = flattenUndoRedoCommands(
      harness.undoRedoService.entries[0]!.entry.undoCommand
    );
    const undoFieldIds = snapshotFieldIds(undoLeaves);
    for (const targetField of bothHalves) {
      expect(undoFieldIds.filter((fieldId) => fieldId === targetField.toString())).toHaveLength(1);
    }
    expect(
      deleteFieldsLeafIds(
        flattenUndoRedoCommands(harness.undoRedoService.entries[0]!.entry.redoCommand)
      )
    ).toEqual(bothHalves.map((fieldId) => fieldId.toString()));
  });

  it.each(['cancel', 'timeout', 'late grant', 'release'] as const)(
    'handles a contended bulk field deletion on %s without replaying writes',
    async (outcome) => {
      const baseId = createBaseId('j');
      const tableId = createTableId('j');
      const targetFieldA = createFieldId('k');
      const targetFieldB = createFieldId('l');
      const initialTable = buildTable(baseId, tableId, [targetFieldA, targetFieldB]);
      const harness = createHarness(initialTable);
      const coordination = new RecordingTableSchemaCoordination();
      const controller = new AbortController();
      const busy = domainError.conflict({ code: 'schema_coordination.busy', message: 'busy' });
      const grant = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      let first = true;
      const contended: ITableSchemaCoordination = {
        acquire: async (context, tableIds, mode, signal) => {
          if (first) {
            first = false;
            return err(busy);
          }
          waiting.resolve();
          await grant.promise;
          expect(signal?.aborted).toBe(outcome === 'cancel' || outcome === 'timeout');
          return coordination.acquire(context, tableIds, mode);
        },
      };
      const handler = new DeleteFieldsHandler(
        harness.tableRepository,
        harness.tableUpdateFlow,
        harness.sideEffectService as unknown as FieldDeletionSideEffectService,
        new FieldDeletionPreparationService(
          harness.tableRepository,
          harness.foreignTableLoader as unknown as ForeignTableLoaderService,
          { prepare: FieldDeletionSideEffectService.prepare },
          new DefaultTableMapper()
        ),
        createFieldOperationPluginRunner(),
        harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
        harness.undoRedoService as unknown as UndoRedoStackService,
        harness.fieldDeleteSnapshotSink,
        contended
      );

      const command = DeleteFieldsCommand.create({
        baseId: baseId.toString(),
        tableId: tableId.toString(),
        fieldIds: [targetFieldA.toString(), targetFieldB.toString()],
      })._unsafeUnwrap();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
      try {
        const deletion = handler.handle(
          { ...createContext(), abortSignal: controller.signal },
          command
        );
        await Promise.race([waiting.promise, deletion]);
        if (outcome === 'cancel') controller.abort();
        if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(15_000);
        if (outcome === 'late grant') clock.mockReturnValue(15_350);
        // The coordinator may grant a lease concurrently with cancellation.
        grant.resolve();
        const result = await deletion;
        if (outcome === 'release') {
          result._unsafeUnwrap();
          expect(harness.schemaRepository.updated).toHaveLength(1);
          expect(harness.undoRedoService.entries).toHaveLength(1);
        } else {
          expect(result._unsafeUnwrapErr().code).toBe(
            outcome === 'cancel' ? 'schema_coordination.cancelled' : 'schema_coordination.busy'
          );
          expect(harness.tableRepository.findCalls).toBe(0);
          expect(harness.schemaRepository.updated).toHaveLength(0);
          expect(harness.undoRedoService.entries).toHaveLength(0);
        }
        expect(coordination.calls).toEqual([{ tableIds: [tableId.toString()], mode: 'exclusive' }]);
        expect(coordination.releaseCount).toBe(1);
      } finally {
        grant.resolve();
        clock.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  it('returns not found before updating or recording undo/redo when a target field is missing', async () => {
    const baseId = createBaseId('f');
    const tableId = createTableId('f');
    const targetFieldA = createFieldId('g');
    const missingField = createFieldId('h');
    const initialTable = buildTable(baseId, tableId, [targetFieldA]);
    const harness = createHarness(initialTable);
    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      harness.sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        harness.tableRepository,
        harness.foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );

    const command = DeleteFieldsCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldIds: [targetFieldA.toString(), missingField.toString()],
    })._unsafeUnwrap();
    const result = await handler.handle(createContext(), command);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe('Field not found');
    expect(harness.tableRepository.updated).toHaveLength(0);
    expect(harness.schemaRepository.updated).toHaveLength(0);
    expect(harness.snapshotService.captureManyCalls).toHaveLength(0);
    expect(harness.fieldDeleteSnapshotSink.calls).toHaveLength(0);
    expect(harness.undoRedoService.entries).toHaveLength(0);
  });

  it('requires this redo operation’s snapshot before accepting missing targets', async () => {
    const baseId = createBaseId('i');
    const tableId = createTableId('i');
    const fieldId = createFieldId('j');
    const missingFieldId = createFieldId('k');
    const harness = createHarness(buildTable(baseId, tableId, [fieldId]));
    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      harness.sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        harness.tableRepository,
        harness.foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );
    const context: IExecutionContext = {
      ...createContext(),
      undoRedo: { mode: 'redo', operationId: 'redo-operation' },
    };
    const scope = { baseId: baseId.toString(), tableId: tableId.toString() };
    const command = (fieldIds: string[]) =>
      DeleteFieldsCommand.create({ ...scope, fieldIds }, 'field-trash')._unsafeUnwrap();
    const result = await handler.handle(
      context,
      command([fieldId.toString(), missingFieldId.toString()])
    );
    expect(result._unsafeUnwrapErr().message).toBe('Field not found');
    expect(harness.tableRepository.updated).toHaveLength(0);
    expect(harness.fieldDeleteSnapshotSink.calls).toHaveLength(0);

    const redo = command([fieldId.toString()]);
    harness.fieldDeleteSnapshotSink.failCompletion = true;
    const failed = await handler.handle(context, redo);
    expect(failed._unsafeUnwrapErr().message).toBe('trash write failed');
    expect(harness.fieldDeleteSnapshotSink.completionContexts[0]).toBe(
      harness.schemaRepository.updateContexts[0]
    );
    expect(harness.eventBus.published).toHaveLength(0);
    expect(harness.undoRedoService.entries).toHaveLength(0);

    // This repository double exposes its attempted update even when the transaction fails.
    const missing = await handler.handle(context, redo);
    expect(missing._unsafeUnwrapErr().message).toBe('Field not found');
    harness.tableRepository.tables = [buildTable(baseId, tableId, [fieldId])];
    harness.fieldDeleteSnapshotSink.failCompletion = false;
    (await handler.handle(context, redo))._unsafeUnwrap();

    const sameOperation = await handler.handle(context, redo);
    expect(sameOperation._unsafeUnwrap().events).toEqual([]);
    const anotherOperation = await handler.handle(
      { ...context, undoRedo: { mode: 'redo', operationId: 'other-operation' } },
      redo
    );
    expect(anotherOperation._unsafeUnwrapErr().message).toBe('Field not found');
    expect(harness.fieldDeleteSnapshotSink.completions).toBe(2);
  });

  it('keeps committed field values when a BYODB data callback interrupts the metadata transaction', async () => {
    const baseId = createBaseId('v');
    const tableId = createTableId('v');
    const fieldIds = [createFieldId('w'), createFieldId('x')];
    const initialTable = buildTable(baseId, tableId, fieldIds);
    const harness = createHarness(initialTable, true);
    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      harness.sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        harness.tableRepository,
        harness.foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );
    const context: IExecutionContext = {
      ...createContext(),
      undoRedo: { mode: 'redo', operationId: 'retry-redo' },
    };
    const view = initialTable.defaultView()._unsafeUnwrap();
    const boundary = fieldIds[1]!.toString();
    let inverse: UndoRedoCommandData = createUndoRedoCommand('ApplyFieldSnapshot', {
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      snapshot: {
        field: { id: boundary, name: 'Field 2', type: 'number' },
        views: [{ viewId: view.id().toString() }],
      },
    });
    const command = DeleteFieldsCommand.create(
      { baseId: baseId.toString(), tableId: tableId.toString(), fieldIds: fieldIds.map(String) },
      'field-trash',
      async (preparation) => {
        inverse = withFieldDeletionBoundaries(inverse, preparation, true);
        return ok(undefined);
      }
    )._unsafeUnwrap();
    const records = [{ recordId: 'recRecovered0000001', value: 42 }];
    harness.snapshotService.records = records;

    const failed = await handler.handle(context, command);
    expect(failed._unsafeUnwrapErr().message).toBe('data after-commit callback interrupted');
    expect(harness.tableRepository.tables).toEqual([initialTable]);
    expect(harness.schemaRepository.updated).toHaveLength(1);
    expect(harness.eventBus.published).toHaveLength(0);
    const storedSnapshot = () =>
      harness.fieldDeleteSnapshotSink.completedOperations.get(`${tableId}:field-trash:retry-redo`);
    expect(storedSnapshot()?.snapshots.map(({ snapshot }) => snapshot.records)).toEqual([
      records,
      records,
    ]);

    // Another window freezes a column between data commit and metadata recovery.
    view.setOptions({ frozenFieldId: boundary })._unsafeUnwrap();
    // The physical columns are gone; recapturing now would return no values.
    harness.snapshotService.records = [];
    const retried = (await handler.handle(context, command))._unsafeUnwrap();
    expect(inverse).toMatchObject({
      payload: {
        snapshot: { views: [{ frozenBoundaryAfterDelete: createFieldId('p').toString() }] },
      },
    });
    expect(retried.table.getFields().map((field) => field.id())).toEqual([createFieldId('p')]);
    expect(harness.schemaRepository.updated).toHaveLength(1);
    expect(retried.table.defaultView()._unsafeUnwrap().options()).toMatchObject({
      frozenFieldId: createFieldId('p').toString(),
    });
    // The delete and the frozen-column cleanup must both stay in the metadata transaction.
    const recovery = harness.schemaRepository.metadataRecoveryContexts;
    expect(recovery).toHaveLength(2);
    for (const { transactions } of recovery) {
      expect(transactions?.meta).toBeDefined();
      expect(transactions?.data).toBeUndefined();
    }
    expect(harness.snapshotService.captureManyCalls).toHaveLength(1);
    expect(harness.fieldDeleteSnapshotSink.completions).toBe(1);
    expect(storedSnapshot()?.snapshots.map(({ snapshot }) => snapshot.records)).toEqual([
      records,
      records,
    ]);
  });

  it('does not prepare delete snapshots during undo/redo replay', async () => {
    const baseId = createBaseId('i');
    const tableId = createTableId('i');
    const targetFieldA = createFieldId('j');
    const initialTable = buildTable(baseId, tableId, [targetFieldA]);
    const harness = createHarness(initialTable);
    const handler = new DeleteFieldsHandler(
      harness.tableRepository,
      harness.tableUpdateFlow,
      harness.sideEffectService as unknown as FieldDeletionSideEffectService,
      new FieldDeletionPreparationService(
        harness.tableRepository,
        harness.foreignTableLoader as unknown as ForeignTableLoaderService,
        { prepare: FieldDeletionSideEffectService.prepare },
        new DefaultTableMapper()
      ),
      createFieldOperationPluginRunner(),
      harness.snapshotService as unknown as FieldUndoRedoSnapshotService,
      harness.undoRedoService as unknown as UndoRedoStackService,
      harness.fieldDeleteSnapshotSink
    );

    const commandResult = DeleteFieldsCommand.create({
      baseId: baseId.toString(),
      tableId: tableId.toString(),
      fieldIds: [targetFieldA.toString()],
    });

    const result = await handler.handle(
      { ...createContext(), undoRedo: { mode: 'redo' } },
      commandResult._unsafeUnwrap()
    );

    expect(result.isOk()).toBe(true);
    expect(harness.fieldDeleteSnapshotSink.calls).toHaveLength(0);
  });
});
