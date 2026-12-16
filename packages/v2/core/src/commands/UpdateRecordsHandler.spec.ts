import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { RecordBulkUpdateService } from '../application/services/RecordBulkUpdateService';
import type { IRecordChangedValueDecoratorService } from '../application/services/RecordChangedValueDecoratorService';
import type { RecordMutationSpecResolverService } from '../application/services/RecordMutationSpecResolverService';
import { RecordReorderService } from '../application/services/RecordReorderService';
import { RecordWriteSideEffectService } from '../application/services/RecordWriteSideEffectService';
import type { RecordWriteUndoRedoPlanService } from '../application/services/RecordWriteUndoRedoPlanService';
import {
  StaticTableDataSafetyLimitPlugin,
  TableDataSafetyLimitComposer,
} from '../application/services/TableDataSafetyLimitComposer';
import { TableQueryService } from '../application/services/TableQueryService';
import { TableUpdateFlow } from '../application/services/TableUpdateFlow';
import type {
  UndoRedoStackEntryInput,
  UndoRedoStackService,
} from '../application/services/UndoRedoStackService';
import { BaseId } from '../domain/base/BaseId';
import { ActorId } from '../domain/shared/ActorId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IDomainEvent } from '../domain/shared/DomainEvent';
import { AndSpec } from '../domain/shared/specification/AndSpec';
import { flattenAndSpecs } from '../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import { RecordReordered } from '../domain/table/events/RecordReordered';
import { isRecordsBatchUpdatedEvent } from '../domain/table/events/RecordsBatchUpdated';
import { FieldId } from '../domain/table/fields/FieldId';
import { FieldName } from '../domain/table/fields/FieldName';
import { SelectOption } from '../domain/table/fields/types/SelectOption';
import type { SingleSelectField } from '../domain/table/fields/types/SingleSelectField';
import { RecordId } from '../domain/table/records/RecordId';
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import { RecordByIdsSpec } from '../domain/table/records/specs/RecordByIdsSpec';
import type { ICellValueSpec } from '../domain/table/records/specs/values/ICellValueSpecVisitor';
import {
  SetAttachmentValueSpec,
  type AttachmentItem,
} from '../domain/table/records/specs/values/SetAttachmentValueSpec';
import type { TableRecord } from '../domain/table/records/TableRecord';
import { CellValue } from '../domain/table/records/values/CellValue';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import { Table } from '../domain/table/Table';
import { TableId } from '../domain/table/TableId';
import { TableName } from '../domain/table/TableName';
import type { TableSortKey } from '../domain/table/TableSortKey';
import { NoopLogger } from '../ports/defaults/NoopLogger';
import type { IEventBus } from '../ports/EventBus';
import type { IExecutionContext, IUnitOfWorkTransaction } from '../ports/ExecutionContext';
import { startOperationAttribution } from '../ports/ExecutionContext';
import { EventBusDomainWriteTransaction } from '../ports/memory/EventBusDomainWriteTransaction';
import type { IRecordOrderCalculator } from '../ports/RecordOrderCalculator';
import type { IRecordOrderColumnPreparer } from '../ports/RecordOrderColumnPreparer';
import { RecordWriteOperationKind } from '../ports/RecordWritePlugin';
import type { IFindOptions } from '../ports/RepositoryQuery';
import type {
  ITableRecordQueryOptions,
  ITableRecordQueryRepository,
  ITableRecordQueryResult,
} from '../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../ports/TableRecordReadModel';
import type {
  ITableRecordRepository,
  MatchingRecordIdWindow,
  MatchingRecordIdWindowRequest,
  PhysicalTableDuplicateResult,
  RecordMutationResult,
  RecordActorAttribution,
  BatchRecordMutationResult,
  UpdateManyStreamBatchInput,
  UpdateManyResult,
  UpdateManyStreamResult,
  UpdateOptions,
} from '../ports/TableRecordRepository';
import type { ITableRepository } from '../ports/TableRepository';
import {
  createTableSchemaCoordinationLease,
  type ITableSchemaCoordination,
  type TableSchemaCoordinationMode,
} from '../ports/TableSchemaCoordination';
import type { ITableSchemaRepository } from '../ports/TableSchemaRepository';
import type { ISpan, ITracer, SpanAttributes } from '../ports/Tracer';
import {
  flattenUndoRedoCommands,
  type UndoRedoCommandData,
  type UndoRedoUpdateRecordsCommandData,
} from '../ports/UndoRedoStore';
import type { IUnitOfWork, IUnitOfWorkOptions, UnitOfWorkOperation } from '../ports/UnitOfWork';
import {
  createRecordWritePluginRunner,
  createTrackedRecordWritePlugin,
  expectRecordWritePluginToBeSkipped,
} from './recordWritePluginRunnerTestUtils';
import { UpdateRecordsApplicationService } from './UpdateRecordsApplicationService';
import { UpdateRecordsCommand } from './UpdateRecordsCommand';
import { UpdateRecordsHandler } from './UpdateRecordsHandler';

const createContext = (config?: IExecutionContext['config']): IExecutionContext => {
  const actorId = ActorId.create('system')._unsafeUnwrap();
  return {
    operationAttribution: startOperationAttribution(),
    actorId,
    windowId: 'test-window',
    config,
  };
};

class FakeSpan implements ISpan {
  ended = false;
  readonly errors: string[] = [];

  constructor(
    readonly name: string,
    readonly attributes: Record<string, string | number | boolean> = {}
  ) {}

  setAttribute(key: string, value: string | number | boolean): void {
    this.attributes[key] = value;
  }

  setAttributes(attributes: SpanAttributes): void {
    Object.assign(this.attributes, attributes);
  }

  recordError(message: string): void {
    this.errors.push(message);
  }

  end(): void {
    this.ended = true;
  }
}

class FakeTracer implements ITracer {
  readonly spans: FakeSpan[] = [];
  private readonly activeSpans: FakeSpan[] = [];

  startSpan(name: string, attributes?: SpanAttributes): ISpan {
    const span = new FakeSpan(name, attributes ? { ...attributes } : {});
    this.spans.push(span);
    return span;
  }

  async withSpan<T>(span: ISpan, callback: () => Promise<T>): Promise<T> {
    this.activeSpans.push(span as FakeSpan);
    try {
      return await callback();
    } finally {
      this.activeSpans.pop();
    }
  }

  getActiveSpan(): ISpan | undefined {
    return this.activeSpans[this.activeSpans.length - 1];
  }
}

const createTableUpdateFlow = (
  tableRepository: FakeTableRepository,
  eventBus: FakeEventBus,
  unitOfWork: FakeUnitOfWork
) => new TableUpdateFlow(tableRepository, new FakeTableSchemaRepository(), eventBus, unitOfWork);

const noopRecordWriteUndoRedoPlanService = {
  captureSelectOptionSideEffects: async () => ok({ undoCommands: [], redoCommands: [] }),
} as unknown as RecordWriteUndoRedoPlanService;

const noopRecordChangedValueDecoratorService = {
  decorateChangedFields: async (
    _table: Table,
    _recordId: string,
    changedFields?: ReadonlyMap<string, unknown>
  ) => ok(changedFields),
  decorateChangedFieldsByRecord: async (
    _table: Table,
    changedFieldsByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>
  ) => ok(changedFieldsByRecord),
} as unknown as IRecordChangedValueDecoratorService;

const buildTable = (includeAttachments = true) => {
  const baseId = BaseId.create(`bse${'u'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'v'.repeat(16)}`)._unsafeUnwrap();
  const tableName = TableName.create('Bulk Update Records')._unsafeUnwrap();
  const textFieldId = FieldId.create(`fld${'t'.repeat(16)}`)._unsafeUnwrap();
  const numberFieldId = FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap();
  const singleSelectFieldId = FieldId.create(`fld${'s'.repeat(16)}`)._unsafeUnwrap();
  const attachmentFieldId = FieldId.create(`fld${'a'.repeat(16)}`)._unsafeUnwrap();

  const builder = Table.builder().withId(tableId).withBaseId(baseId).withName(tableName);
  builder
    .field()
    .singleLineText()
    .withId(textFieldId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .number()
    .withId(numberFieldId)
    .withName(FieldName.create('Amount')._unsafeUnwrap())
    .done();
  builder
    .field()
    .singleSelect()
    .withId(singleSelectFieldId)
    .withName(FieldName.create('Status')._unsafeUnwrap())
    .withOptions([])
    .done();
  if (includeAttachments) {
    builder
      .field()
      .attachment()
      .withId(attachmentFieldId)
      .withName(FieldName.create('Attachments')._unsafeUnwrap())
      .done();
  }
  builder.view().defaultGrid().done();

  return {
    table: builder.build()._unsafeUnwrap(),
    tableId,
    textFieldId,
    numberFieldId,
    singleSelectFieldId,
    attachmentFieldId,
  };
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

  findOneCalls = 0;

  async findOne(
    _: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    this.findOneCalls += 1;
    const match = this.tables.find((table) => spec.isSatisfiedBy(table));
    if (!match) return err(domainError.notFound({ message: 'Table not found' }));
    return ok(match);
  }

  async find(
    _: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    __?: IFindOptions<TableSortKey>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    return ok(this.tables.filter((table) => spec.isSatisfiedBy(table)));
  }

  async updateOne(
    _: IExecutionContext,
    table: Table,
    ___: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<void, DomainError>> {
    this.updated.push(table);
    return ok(undefined);
  }

  async restore(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async delete(_: IExecutionContext, __: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableSchemaRepository implements ITableSchemaRepository {
  async ensureActorColumns(
    _context: IExecutionContext,
    _table: Table
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insert(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async insertMany(
    _context: IExecutionContext,
    _tables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async update(
    _context: IExecutionContext,
    table: Table,
    _mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    return ok(table);
  }

  async delete(_context: IExecutionContext, _table: Table): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}

class FakeTableRecordRepository implements ITableRecordRepository {
  updateManyCalls = 0;
  updateManyStreamCalls = 0;
  lastSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined;
  lastMutateSpec: ICellValueSpec | undefined;
  lastUpdateManyStreamBatches: UpdateManyStreamBatchInput[] = [];
  updateManyStreamVersions = new Map<string, number>();
  updateManyStreamOldVersions = new Map<string, number>();
  updateManyStreamOldFieldValues = new Map<string, Readonly<Record<string, unknown>>>();
  updateManyStreamChangedFields = new Map<string, ReadonlyMap<string, unknown>>();
  omitUpdateManyStreamOldFieldValues = false;
  updateManyStreamUpdatedRecordIds: Set<string> | undefined;
  recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  updateManyResult: UpdateManyResult = {
    totalUpdated: 0,
    updatedRecordIds: [],
    updatedRecords: [],
  };

  async insert(
    _: IExecutionContext,
    __: Table,
    ___: TableRecord
  ): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
  }

  async insertMany(
    _: IExecutionContext,
    __: Table,
    ___: ReadonlyArray<TableRecord>
  ): Promise<Result<BatchRecordMutationResult, DomainError>> {
    return ok({});
  }

  async insertManyStream(
    _: IExecutionContext,
    __: Table,
    ___: Iterable<ReadonlyArray<TableRecord>>
  ): Promise<Result<{ totalInserted: number }, DomainError>> {
    return ok({ totalInserted: 0 });
  }

  async updateOne(): Promise<Result<RecordMutationResult, DomainError>> {
    return ok({});
  }

  /** Results returned by successive updateMany calls before falling back to updateManyResult. */
  updateManyResultQueue: UpdateManyResult[] = [];
  readonly updateManyOptions: Array<UpdateOptions | undefined> = [];
  readonly updateManySpecs: Array<ISpecification<TableRecord, ITableRecordConditionSpecVisitor>> =
    [];

  async updateMany(
    _: IExecutionContext,
    __: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    mutateSpec: ICellValueSpec,
    options?: UpdateOptions
  ): Promise<Result<UpdateManyResult, DomainError>> {
    this.updateManyCalls += 1;
    this.lastSpec = spec;
    this.lastMutateSpec = mutateSpec;
    this.updateManyOptions.push(options);
    this.updateManySpecs.push(spec);
    return ok(this.updateManyResultQueue.shift() ?? this.updateManyResult);
  }

  /** Ids a filter matches, in id order; by default the rows updateMany reports as updated. */
  matchingRecordIds: ReadonlyArray<string> | undefined;
  readonly matchingRecordIdWindows: MatchingRecordIdWindowRequest[] = [];
  readonly matchingRecordIdContexts: IExecutionContext[] = [];

  async findMatchingRecordIds(
    context: IExecutionContext,
    __: Table,
    ___: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    window: MatchingRecordIdWindowRequest
  ): Promise<Result<MatchingRecordIdWindow, DomainError>> {
    this.matchingRecordIdContexts.push(context);
    this.matchingRecordIdWindows.push(window);
    const matching =
      this.matchingRecordIds ??
      this.updateManyResult.updatedRecordIds.map((recordId) => recordId.toString());
    const start =
      window.afterRecordId === undefined ? 0 : matching.indexOf(window.afterRecordId) + 1;
    return ok({
      recordIds: matching.slice(start, start + window.limit),
      hasMore: start + window.limit < matching.length,
    });
  }

  async updateManyStream(
    _: IExecutionContext,
    __: Table,
    batches:
      | Iterable<Result<UpdateManyStreamBatchInput, DomainError>>
      | AsyncIterable<Result<UpdateManyStreamBatchInput, DomainError>>
  ): Promise<Result<UpdateManyStreamResult, DomainError>> {
    this.updateManyStreamCalls += 1;
    this.lastUpdateManyStreamBatches = [];
    let totalUpdated = 0;
    const updatedRecords: Array<NonNullable<UpdateManyStreamResult['updatedRecords']>[number]> = [];

    if (Symbol.asyncIterator in batches) {
      for await (const batch of batches as AsyncIterable<
        Result<UpdateManyStreamBatchInput, DomainError>
      >) {
        if (batch.isErr()) {
          return err(batch.error);
        }
        this.lastUpdateManyStreamBatches.push(batch.value);
        const updates = Array.isArray(batch.value)
          ? batch.value
          : 'updates' in batch.value
            ? batch.value.updates
            : [];
        totalUpdated += updates.length;
        for (const update of updates) {
          const recordId = update.record.id();
          if (
            this.updateManyStreamUpdatedRecordIds &&
            !this.updateManyStreamUpdatedRecordIds.has(recordId.toString())
          ) {
            totalUpdated -= 1;
            continue;
          }
          updatedRecords.push(this.createStreamSnapshot(update));
        }
      }
    } else {
      for (const batch of batches as Iterable<Result<UpdateManyStreamBatchInput, DomainError>>) {
        if (batch.isErr()) {
          return err(batch.error);
        }
        this.lastUpdateManyStreamBatches.push(batch.value);
        const updates = Array.isArray(batch.value)
          ? batch.value
          : 'updates' in batch.value
            ? batch.value.updates
            : [];
        totalUpdated += updates.length;
        for (const update of updates) {
          const recordId = update.record.id();
          if (
            this.updateManyStreamUpdatedRecordIds &&
            !this.updateManyStreamUpdatedRecordIds.has(recordId.toString())
          ) {
            totalUpdated -= 1;
            continue;
          }
          updatedRecords.push(this.createStreamSnapshot(update));
        }
      }
    }

    return ok({ totalUpdated, updatedRecords, recordActorsByRecord: this.recordActorsByRecord });
  }

  private createStreamSnapshot(update: RecordUpdateResult) {
    const recordId = update.record.id();
    const id = recordId.toString();
    return {
      recordId,
      oldVersion: this.updateManyStreamOldVersions.get(id) ?? 0,
      newVersion: this.updateManyStreamVersions.get(id) ?? 1,
      changedFields: this.updateManyStreamChangedFields.get(id),
      oldFieldValues: this.omitUpdateManyStreamOldFieldValues
        ? {}
        : {
            ...Object.fromEntries(
              update.record
                .fields()
                .entries()
                .map(({ fieldId }) => [fieldId.toString(), null])
            ),
            ...this.updateManyStreamOldFieldValues.get(id),
          },
    };
  }

  async deleteMany(
    _: IExecutionContext,
    __: Table,
    ___: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ) {
    return ok({});
  }

  async deleteManyStream(): Promise<Result<{ totalDeleted: number }, DomainError>> {
    return ok({ totalDeleted: 0 });
  }

  async duplicatePhysicalRows(): Promise<Result<PhysicalTableDuplicateResult, DomainError>> {
    return err(
      domainError.unexpected({
        message: 'duplicatePhysicalRows is not used by update records tests',
      })
    );
  }
}

class FakeRecordMutationSpecResolverService {
  constructor(private readonly resolvedSpecs?: ReadonlyArray<ICellValueSpec | null>) {}

  needsResolution(_: ICellValueSpec): Result<boolean, DomainError> {
    return ok(false);
  }

  async resolveAndReplace(
    _: IExecutionContext,
    _tableId: TableId,
    spec: ICellValueSpec
  ): Promise<Result<ICellValueSpec, DomainError>> {
    return ok(spec);
  }

  async resolveAndReplaceMany(
    _: IExecutionContext,
    _tableId: TableId,
    specs: ReadonlyArray<ICellValueSpec | null>
  ): Promise<Result<ReadonlyArray<ICellValueSpec | null>, DomainError>> {
    return ok(this.resolvedSpecs ?? specs);
  }
}

type FakeQueryRecord = Omit<
  TableRecordReadModel,
  'createdByActorType' | 'createdByActorId' | 'lastModifiedByActorType' | 'lastModifiedByActorId'
>;

const withUnknownActor = (record: FakeQueryRecord): TableRecordReadModel => ({
  createdByActorType: null,
  createdByActorId: null,
  lastModifiedByActorType: null,
  lastModifiedByActorId: null,
  ...record,
});

class FakeTableRecordQueryRepository implements ITableRecordQueryRepository {
  records: FakeQueryRecord[] = [];
  lastFindOptions?: ITableRecordQueryOptions;

  async find(
    _context: IExecutionContext,
    _table: Table,
    _spec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    options?: ITableRecordQueryOptions
  ): Promise<Result<ITableRecordQueryResult, DomainError>> {
    this.lastFindOptions = options;
    return ok({
      records: this.records.map(withUnknownActor),
      total: this.records.length,
    });
  }

  async findOne(): Promise<Result<TableRecordReadModel, DomainError>> {
    const record = this.records[0];
    if (!record) {
      return err(domainError.notFound({ message: 'Record not found' }));
    }
    return ok(withUnknownActor(record));
  }

  async *findStream(): AsyncIterable<Result<TableRecordReadModel, DomainError>> {
    for (const record of this.records) {
      yield ok(withUnknownActor(record));
    }
  }
}

class FakeRecordOrderCalculator implements IRecordOrderCalculator {
  orderValues: number[] = [];

  async calculateOrders(): Promise<Result<ReadonlyArray<number>, DomainError>> {
    return ok(this.orderValues);
  }
}

class FakeEventBus implements IEventBus {
  published: IDomainEvent[] = [];
  calls?: string[];

  async publish(_: IExecutionContext, event: IDomainEvent) {
    this.calls?.push('publish');
    this.published.push(event);
    return ok(undefined);
  }

  async publishMany(_: IExecutionContext, events: ReadonlyArray<IDomainEvent>) {
    this.calls?.push('publishMany');
    this.published.push(...events);
    return ok(undefined);
  }
}

class FakeUnitOfWork implements IUnitOfWork {
  transactions: IExecutionContext[] = [];
  readonly transactionOptions: Array<IUnitOfWorkOptions | undefined> = [];

  async withTransaction<T>(
    context: IExecutionContext,
    work: UnitOfWorkOperation<T>,
    options?: IUnitOfWorkOptions
  ): Promise<Result<T, DomainError>> {
    const transaction: IUnitOfWorkTransaction = { kind: 'unitOfWorkTransaction' };
    const transactionContext = { ...context, transaction };
    this.transactions.push(transactionContext);
    this.transactionOptions.push(options);
    return work(transactionContext);
  }
}

class FakeUndoRedoService {
  entries: UndoRedoStackEntryInput[] = [];
  calls?: string[];

  async recordEntry(
    _context: IExecutionContext,
    _tableId: TableId,
    entry: UndoRedoStackEntryInput
  ) {
    this.calls?.push('undoRedo.append');
    this.entries.push(entry);
    return ok(undefined);
  }

  async appendEntry(
    _context: IExecutionContext,
    _tableId: TableId,
    entry: UndoRedoStackEntryInput
  ) {
    this.calls?.push('undoRedo.append');
    this.entries.push(entry);
    return ok(undefined);
  }
}
class RecordingTableSchemaCoordination implements ITableSchemaCoordination {
  readonly calls: Array<{ tableIds: ReadonlyArray<string>; mode: TableSchemaCoordinationMode }> =
    [];
  readonly events: string[] = [];
  releaseCount = 0;
  failMode?: TableSchemaCoordinationMode;
  onAcquire?: (mode: TableSchemaCoordinationMode) => void;

  constructor(private readonly failure?: DomainError) {}

  async acquire(
    _context: IExecutionContext,
    tableIds: ReadonlyArray<string>,
    mode: TableSchemaCoordinationMode
  ) {
    this.calls.push({ tableIds, mode });
    this.events.push(`acquire:${mode}`);
    if (this.failure && (this.failMode === undefined || this.failMode === mode)) {
      return err(this.failure);
    }
    this.onAcquire?.(mode);
    return ok(
      createTableSchemaCoordinationLease(mode, tableIds, async () => {
        this.releaseCount += 1;
        this.events.push(`release:${mode}`);
      })
    );
  }
}

const createHandler = (
  tableRepository: FakeTableRepository,
  recordRepository: FakeTableRecordRepository,
  eventBus: FakeEventBus,
  unitOfWork: FakeUnitOfWork,
  undoRedoService: FakeUndoRedoService,
  options?: {
    queryRepository?: FakeTableRecordQueryRepository;
    orderCalculator?: FakeRecordOrderCalculator;
    plugins?: Parameters<typeof createRecordWritePluginRunner>[0];
    recordMutationSpecResolver?: FakeRecordMutationSpecResolverService;
    recordChangedValueDecoratorService?: IRecordChangedValueDecoratorService;
    tableSchemaCoordination?: ITableSchemaCoordination;
    orderColumnPreparer?: IRecordOrderColumnPreparer;
    conditionalBatchSize?: number;
    maxRecordsPerMutation?: number;
  }
) => {
  for (const record of options?.queryRepository?.records ?? []) {
    if (!recordRepository.updateManyStreamOldFieldValues.has(record.id)) {
      recordRepository.updateManyStreamOldFieldValues.set(record.id, record.fields);
    }
  }
  const orderCalculator = options?.orderCalculator ?? new FakeRecordOrderCalculator();
  const recordReorderService = new RecordReorderService(recordRepository, orderCalculator);
  const recordBulkUpdateService = new RecordBulkUpdateService(
    recordRepository,
    options?.queryRepository ?? new FakeTableRecordQueryRepository(),
    (options?.recordMutationSpecResolver ??
      new FakeRecordMutationSpecResolverService()) as unknown as RecordMutationSpecResolverService,
    recordReorderService,
    createRecordWritePluginRunner(options?.plugins),
    new RecordWriteSideEffectService(),
    noopRecordWriteUndoRedoPlanService,
    options?.recordChangedValueDecoratorService ?? noopRecordChangedValueDecoratorService,
    createTableUpdateFlow(tableRepository, eventBus, unitOfWork),
    new EventBusDomainWriteTransaction(unitOfWork, eventBus),
    unitOfWork,
    undoRedoService as unknown as UndoRedoStackService,
    new NoopLogger(),
    undefined,
    options?.conditionalBatchSize ? { batchSize: options.conditionalBatchSize } : undefined,
    options?.maxRecordsPerMutation
      ? new TableDataSafetyLimitComposer([
          new StaticTableDataSafetyLimitPlugin({
            recordValues: { maxRecordsPerMutation: options.maxRecordsPerMutation },
          }),
        ])
      : undefined
  );

  return new UpdateRecordsHandler(
    new UpdateRecordsApplicationService(
      new TableQueryService(tableRepository),
      recordBulkUpdateService,
      options?.tableSchemaCoordination,
      options?.orderColumnPreparer
    )
  );
};

describe('UpdateRecordsHandler', () => {
  it.each([true, false])(
    'returns stored mutation actors for changed=%s rows inside the write transaction',
    async (changed) => {
      const fixture = buildTable();
      const { tableId, numberFieldId } = fixture;
      // Attachment presentation already requires a transactional response readback;
      // isolate scalar updates here so an attribution-only query would be observable.
      const attachment = fixture.table
        .getFields()
        .find((field) => field.type().toString() === 'attachment')!;
      const table = fixture.table.removeField(attachment.id())._unsafeUnwrap();
      const recordId = `rec${'z'.repeat(16)}`;
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      const actors: RecordActorAttribution = {
        createdByActorType: 'appUser',
        createdByActorId: 'apu_creator',
        lastModifiedByActorType: 'user',
        lastModifiedByActorId: 'usr_persisted',
      };
      recordRepository.recordActorsByRecord = new Map([[recordId, actors]]);
      if (!changed) recordRepository.updateManyStreamUpdatedRecordIds = new Set();
      const queryRepository = new FakeTableRecordQueryRepository();
      queryRepository.records = [
        { id: recordId, version: 4, fields: { [numberFieldId.toString()]: 1 } },
      ];
      const find = queryRepository.find.bind(queryRepository);
      const read = vi
        .spyOn(queryRepository, 'find')
        .mockImplementation(async (context, ...args) => {
          expect(context.transaction?.kind).toBe('unitOfWorkTransaction');
          return find(context, ...args);
        });
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const handler = createHandler(
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork,
        new FakeUndoRedoService(),
        { queryRepository }
      );

      const result = (
        await handler.handle(
          createContext(),
          UpdateRecordsCommand.create({
            tableId: tableId.toString(),
            fieldKeyType: 'id',
            records: [{ id: recordId, fields: { [numberFieldId.toString()]: changed ? 2 : 1 } }],
          })._unsafeUnwrap()
        )
      )._unsafeUnwrap();

      expect(result.updatedCount).toBe(changed ? 1 : 0);
      expect(result.recordActorsByRecord?.get(recordId)).toEqual(actors);
      expect(read).toHaveBeenCalledTimes(changed ? 1 : 2);
    }
  );

  it('uses the existing transactional read for an empty-field noop without a mutation query', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordId = `rec${'y'.repeat(16)}`;
    const actors: RecordActorAttribution = {
      createdByActorType: 'appUser',
      createdByActorId: 'apu_original',
      lastModifiedByActorType: 'automation',
      lastModifiedByActorId: 'workflow_last',
    };
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    const read = vi.spyOn(queryRepository, 'find').mockImplementation(async (context) => {
      expect(context.transaction?.kind).toBe('unitOfWorkTransaction');
      return ok({
        records: [
          { id: recordId, version: 4, fields: { [numberFieldId.toString()]: 1 }, ...actors },
        ],
        total: 1,
      });
    });
    const handler = createHandler(
      tableRepository,
      recordRepository,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      new FakeUndoRedoService(),
      { queryRepository }
    );

    const result = (
      await handler.handle(
        createContext(),
        UpdateRecordsCommand.create({
          tableId: tableId.toString(),
          fieldKeyType: 'id',
          records: [{ id: recordId, fields: {} }],
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap();

    expect(result.updatedCount).toBe(0);
    expect(result.recordActorsByRecord?.get(recordId)).toEqual(actors);
    expect(recordRepository.updateManyStreamCalls).toBe(0);
    expect(read).toHaveBeenCalledOnce();
  });

  it('updates matched records and publishes batch event', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const recordIdA = `rec${'a'.repeat(16)}`;
    const recordIdB = `rec${'b'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyResult = {
      totalUpdated: 2,
      updatedRecordIds: [
        RecordId.create(recordIdA)._unsafeUnwrap(),
        RecordId.create(recordIdB)._unsafeUnwrap(),
      ],
      updatedRecords: [
        {
          recordId: RecordId.create(recordIdA)._unsafeUnwrap(),
          oldVersion: 2,
          newVersion: 3,
          oldFieldValues: { [numberFieldId.toString()]: 1 },
        },
        {
          recordId: RecordId.create(recordIdB)._unsafeUnwrap(),
          oldVersion: 7,
          newVersion: 8,
          oldFieldValues: { [numberFieldId.toString()]: 2 },
        },
      ],
    };

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService
    );

    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 99 },
      filter: {
        fieldId: textFieldId.toString(),
        operator: 'contains',
        value: 'task',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    const payload = result._unsafeUnwrap();

    expect(payload.updatedCount).toBe(2);
    expect(recordRepository.updateManyCalls).toBe(1);
    expect(recordRepository.lastSpec).toBeDefined();
    expect(recordRepository.lastMutateSpec).toBeDefined();
    // One window read and one page, each in a transaction of its own.
    expect(unitOfWork.transactions).toHaveLength(2);
    expect(undoRedoService.entries).toHaveLength(1);

    const batchEvent = eventBus.published.find(isRecordsBatchUpdatedEvent);
    expect(batchEvent).toBeDefined();
    expect(batchEvent?.updates).toHaveLength(2);
    expect(batchEvent?.updates[0]?.changes).toMatchObject([
      {
        fieldId: numberFieldId.toString(),
        oldValue: 1,
        newValue: 99,
      },
    ]);
  });

  it('reads the matches of a filter update a window at a time and writes them by id a page at a time', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    // Two windows: the first 50,000 ids, then the 10,001 after them.
    const matchingRecordIds = Array.from(
      { length: 60_001 },
      (_, index) => `rec${String(index).padStart(16, '0')}`
    );
    recordRepository.matchingRecordIds = matchingRecordIds;
    const pageStarts = [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000];
    // Each page changes its first row, so every page publishes its batch event.
    recordRepository.updateManyResultQueue = pageStarts.map((pageStart) => {
      const recordId = RecordId.create(matchingRecordIds[pageStart])._unsafeUnwrap();
      return {
        totalUpdated: 1,
        updatedRecordIds: [recordId],
        updatedRecords: [
          {
            recordId,
            oldVersion: 1,
            newVersion: 2,
            oldFieldValues: { [numberFieldId.toString()]: 1 },
          },
        ],
        matchedCount: Math.min(10_000, matchingRecordIds.length - pageStart),
      };
    });
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      new FakeUndoRedoService(),
      { conditionalBatchSize: 10_000 }
    );
    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 99 },
      filter: { fieldId: textFieldId.toString(), operator: 'contains', value: 'task' },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrap().updatedCount).toBe(pageStarts.length);
    expect(recordRepository.matchingRecordIdWindows).toEqual([
      { afterRecordId: undefined, limit: 50_000 },
      { afterRecordId: matchingRecordIds[49_999], limit: 50_000 },
    ]);
    // Each window is read in a data transaction of its own ahead of its pages
    // (five, then two), and every page is its own transaction: its ids,
    // rechecked against the filter.
    const windowTransactions = recordRepository.matchingRecordIdContexts.map((readContext) =>
      unitOfWork.transactions.indexOf(readContext)
    );
    expect(windowTransactions).toEqual([0, 6]);
    expect(windowTransactions.map((index) => unitOfWork.transactionOptions[index])).toEqual([
      { scope: 'data' },
      { scope: 'data' },
    ]);
    expect(unitOfWork.transactions).toHaveLength(2 + pageStarts.length);
    const pageSpecs = recordRepository.updateManySpecs as Array<
      AndSpec<TableRecord, ITableRecordConditionSpecVisitor>
    >;
    const filterSpec = pageSpecs[0]!.rightSpec();
    expect(filterSpec).not.toBeInstanceOf(RecordByIdsSpec);
    expect(
      pageSpecs.map((spec) => {
        expect(spec).toBeInstanceOf(AndSpec);
        expect(spec.rightSpec()).toBe(filterSpec);
        return (spec.leftSpec() as RecordByIdsSpec).recordIds().map(String);
      })
    ).toEqual(
      pageStarts.map((pageStart) => matchingRecordIds.slice(pageStart, pageStart + 10_000))
    );
    expect(recordRepository.updateManyOptions.map((options) => options?.boundedWrite)).toEqual(
      pageStarts.map(() => true)
    );
    // The last page of the first window still has pages after it.
    expect(
      eventBus.published.filter(isRecordsBatchUpdatedEvent).map((event) => ({
        chunkIndex: event.orchestration?.chunkIndex,
        totalChunkCount: event.orchestration?.totalChunkCount,
        totalRecordCount: event.orchestration?.totalRecordCount,
      }))
    ).toEqual([
      { chunkIndex: 0, totalChunkCount: 2, totalRecordCount: 10_000 },
      { chunkIndex: 1, totalChunkCount: 3, totalRecordCount: 20_000 },
      { chunkIndex: 2, totalChunkCount: 4, totalRecordCount: 30_000 },
      { chunkIndex: 3, totalChunkCount: 5, totalRecordCount: 40_000 },
      { chunkIndex: 4, totalChunkCount: 6, totalRecordCount: 50_000 },
      { chunkIndex: 5, totalChunkCount: 7, totalRecordCount: 60_000 },
      { chunkIndex: 6, totalChunkCount: 7, totalRecordCount: 60_001 },
    ]);
  });

  it.each(['page write', 'window read'] as const)(
    'stops a filter update at a failed %s and keeps the pages already committed',
    async (failingStep) => {
      const { table, tableId, textFieldId, numberFieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      // Two windows of 10,000-row pages: five pages, then 1 id after them.
      const matchingRecordIds = Array.from(
        { length: 50_001 },
        (_, index) => `rec${String(index).padStart(16, '0')}`
      );
      recordRepository.matchingRecordIds = matchingRecordIds;
      const committedPages = failingStep === 'page write' ? 2 : 5;
      recordRepository.updateManyResultQueue = Array.from({ length: committedPages }, (_, page) => {
        const recordId = RecordId.create(matchingRecordIds[page * 10_000])._unsafeUnwrap();
        return {
          totalUpdated: 1,
          updatedRecordIds: [recordId],
          updatedRecords: [
            {
              recordId,
              oldVersion: 1,
              newVersion: 2,
              oldFieldValues: { [numberFieldId.toString()]: 1 },
            },
          ],
          matchedCount: 10_000,
        };
      });
      const timeout = domainError.conflict({
        code: 'db.lock_timeout',
        message: 'Timed out waiting for a row lock',
      });
      if (failingStep === 'page write') {
        const updateMany = recordRepository.updateMany.bind(recordRepository);
        recordRepository.updateMany = async (...args) =>
          recordRepository.updateManyCalls === committedPages ? err(timeout) : updateMany(...args);
      } else {
        const findMatchingRecordIds = recordRepository.findMatchingRecordIds.bind(recordRepository);
        recordRepository.findMatchingRecordIds = async (...args) =>
          recordRepository.matchingRecordIdWindows.length === 1
            ? err(timeout)
            : findMatchingRecordIds(...args);
      }
      const undoRedoService = new FakeUndoRedoService();
      const handler = createHandler(
        tableRepository,
        recordRepository,
        new FakeEventBus(),
        new FakeUnitOfWork(),
        undoRedoService,
        { conditionalBatchSize: 10_000 }
      );
      const command = UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fields: { [numberFieldId.toString()]: 99 },
        filter: { fieldId: textFieldId.toString(), operator: 'contains', value: 'task' },
      })._unsafeUnwrap();

      const result = await handler.handle(createContext(), command);

      const error = result._unsafeUnwrapErr();
      expect(error.code).toBe('db.lock_timeout');
      expect(error.details).toMatchObject({ updatedCount: committedPages });
      // The committed pages stay undoable as one step.
      expect(undoRedoService.entries).toHaveLength(1);
    }
  );

  it.each([
    { case: 'a page', batchSize: 2, maxRecordsPerMutation: undefined },
    { case: 'the records one write may change', batchSize: 5, maxRecordsPerMutation: 2 },
  ])(
    'undoes and redoes a filter update in commands of at most $case',
    async ({ batchSize, maxRecordsPerMutation }) => {
      const { table, tableId, textFieldId, numberFieldId } = buildTable();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      const matchingRecordIds = Array.from(
        { length: 5 },
        (_, index) => `rec${String(index).padStart(16, '0')}`
      );
      recordRepository.matchingRecordIds = matchingRecordIds;
      const chunk = (ids: ReadonlyArray<string>, size: number) =>
        Array.from({ length: Math.ceil(ids.length / size) }, (_, index) =>
          ids.slice(index * size, (index + 1) * size)
        );
      const fieldId = numberFieldId.toString();
      // Each page changes every row it holds.
      recordRepository.updateManyResultQueue = chunk(matchingRecordIds, batchSize).map(
        (pageIds) => {
          const recordIds = pageIds.map((id) => RecordId.create(id)._unsafeUnwrap());
          return {
            totalUpdated: recordIds.length,
            updatedRecordIds: recordIds,
            updatedRecords: recordIds.map((recordId) => ({
              recordId,
              oldVersion: 1,
              newVersion: 2,
              oldFieldValues: { [fieldId]: 1 },
            })),
            matchedCount: recordIds.length,
          };
        }
      );
      const undoRedoService = new FakeUndoRedoService();
      const handler = createHandler(
        tableRepository,
        recordRepository,
        new FakeEventBus(),
        new FakeUnitOfWork(),
        undoRedoService,
        { conditionalBatchSize: batchSize, maxRecordsPerMutation }
      );
      const command = UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fields: { [fieldId]: 99 },
        filter: { fieldId: textFieldId.toString(), operator: 'contains', value: 'task' },
      })._unsafeUnwrap();

      const result = await handler.handle(createContext(), command);

      expect(result._unsafeUnwrap().updatedCount).toBe(matchingRecordIds.length);
      expect(undoRedoService.entries).toHaveLength(1);
      // Each command is replayed as one write, so it holds no more records than a write may.
      const recordsPerCommand = (undoRedoCommand: UndoRedoCommandData) =>
        flattenUndoRedoCommands(undoRedoCommand).map((leaf) => {
          expect(leaf.type).toBe('UpdateRecords');
          return (leaf as UndoRedoUpdateRecordsCommandData).payload.records;
        });
      const commands = chunk(matchingRecordIds, 2);
      const [entry] = undoRedoService.entries;
      expect(recordsPerCommand(entry!.undoCommand)).toEqual(
        commands.map((ids) => ids.map((id) => ({ id, fields: { [fieldId]: 1 } })))
      );
      expect(recordsPerCommand(entry!.redoCommand)).toEqual(
        commands.map((ids) => ids.map((id) => ({ id, fields: { [fieldId]: 99 } })))
      );
    }
  );

  it('undoes and redoes a recordIds update larger than a page in one command', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const recordIds = Array.from(
      { length: 5 },
      (_, index) => `rec${String(index).padStart(16, '0')}`
    );
    const fieldId = numberFieldId.toString();
    const updatedRecordIds = recordIds.map((id) => RecordId.create(id)._unsafeUnwrap());
    recordRepository.updateManyResultQueue = [
      {
        totalUpdated: updatedRecordIds.length,
        updatedRecordIds,
        updatedRecords: updatedRecordIds.map((recordId) => ({
          recordId,
          oldVersion: 1,
          newVersion: 2,
          oldFieldValues: { [fieldId]: 1 },
        })),
        matchedCount: updatedRecordIds.length,
      },
    ];
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      undoRedoService,
      { conditionalBatchSize: 2 }
    );
    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [fieldId]: 99 },
      recordIds,
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrap().updatedCount).toBe(recordIds.length);
    expect(undoRedoService.entries).toHaveLength(1);
    // The update commits in one transaction, so its undo and redo replay as one write each: a
    // failure partway must not leave some of the records changed.
    const [entry] = undoRedoService.entries;
    for (const [undoRedoCommand, value] of [
      [entry!.undoCommand, 1],
      [entry!.redoCommand, 99],
    ] as const) {
      const leaves = flattenUndoRedoCommands(undoRedoCommand);
      expect(leaves).toHaveLength(1);
      expect((leaves[0] as UndoRedoUpdateRecordsCommandData).payload.records).toEqual(
        recordIds.map((id) => ({ id, fields: { [fieldId]: value } }))
      );
    }
  });

  it('skips plugins that do not support updateMany', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const recordId = `rec${'z'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyResult = {
      totalUpdated: 1,
      updatedRecordIds: [RecordId.create(recordId)._unsafeUnwrap()],
      updatedRecords: [
        {
          recordId: RecordId.create(recordId)._unsafeUnwrap(),
          oldVersion: 1,
          newVersion: 2,
          oldFieldValues: { [numberFieldId.toString()]: 1 },
        },
      ],
    };

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.createOne]);

    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        plugins: [plugin],
      }
    );

    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 99 },
      filter: {
        fieldId: textFieldId.toString(),
        operator: 'contains',
        value: 'task',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);
    result._unsafeUnwrap();

    expectRecordWritePluginToBeSkipped(calls, RecordWriteOperationKind.updateMany);
  });

  it('uses RecordByIdsSpec when recordIds are provided', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordIdA = `rec${'c'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyResult = {
      totalUpdated: 1,
      updatedRecordIds: [RecordId.create(recordIdA)._unsafeUnwrap()],
      updatedRecords: [
        {
          recordId: RecordId.create(recordIdA)._unsafeUnwrap(),
          oldVersion: 4,
          newVersion: 5,
          oldFieldValues: { [numberFieldId.toString()]: 10 },
        },
      ],
    };

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService
    );

    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 99 },
      recordIds: [recordIdA],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    expect(recordRepository.lastSpec).toBeInstanceOf(RecordByIdsSpec);
    expect(
      (recordRepository.lastSpec as RecordByIdsSpec)
        .recordIds()
        .map((recordId) => recordId.toString())
    ).toEqual([recordIdA]);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(true);
    expect(undoRedoService.entries).toHaveLength(1);
  });

  it('composes explicit recordIds with plugin scope', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordIdA = `rec${'q'.repeat(16)}`;
    const scopedSpec = {
      isSatisfiedBy: () => true,
      mutate: (candidate: TableRecord) => ok(candidate),
      accept: () => ok(undefined),
    } satisfies ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyResult = {
      totalUpdated: 1,
      updatedRecordIds: [RecordId.create(recordIdA)._unsafeUnwrap()],
      updatedRecords: [
        {
          recordId: RecordId.create(recordIdA)._unsafeUnwrap(),
          oldVersion: 1,
          newVersion: 2,
          oldFieldValues: { [numberFieldId.toString()]: 10 },
        },
      ],
    };
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const plugin = {
      name: 'scoped-update',
      supports: (operation: RecordWriteOperationKind) =>
        operation === RecordWriteOperationKind.updateMany,
      scope: () => ok({ recordSpec: scopedSpec }),
    };

    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        plugins: [plugin],
      }
    );

    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 99 },
      recordIds: [recordIdA],
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result.isOk()).toBe(true);
    const specs = flattenAndSpecs(recordRepository.lastSpec);
    expect(specs.some((spec) => spec instanceof RecordByIdsSpec)).toBe(true);
    expect(specs).toContain(scopedSpec);
  });

  it('updates explicit records through updateManyStream', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const recordIdA = `rec${'m'.repeat(16)}`;
    const recordIdB = `rec${'n'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordIdB,
        version: 5,
        fields: {
          [numberFieldId.toString()]: 2,
          [textFieldId.toString()]: 'before-b',
        },
      },
      {
        id: recordIdA,
        version: 2,
        fields: {
          [numberFieldId.toString()]: 1,
          [textFieldId.toString()]: 'before-a',
        },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const { plugin, calls } = createTrackedRecordWritePlugin([RecordWriteOperationKind.updateMany]);
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
        plugins: [plugin],
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          {
            id: recordIdA,
            fields: { [numberFieldId.toString()]: 99 },
          },
          {
            id: recordIdB,
            fields: { [textFieldId.toString()]: 'after-b' },
          },
        ],
      })._unsafeUnwrap()
    );

    const payload = result._unsafeUnwrap();

    expect(payload.updatedCount).toBe(2);
    expect(
      payload.records?.map((record) => ({
        id: record.id().toString(),
        fields: Object.fromEntries(
          record
            .fields()
            .entries()
            .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
        ),
      }))
    ).toMatchObject([
      {
        id: recordIdA,
        fields: {
          [numberFieldId.toString()]: 99,
          [textFieldId.toString()]: 'before-a',
        },
      },
      {
        id: recordIdB,
        fields: {
          [numberFieldId.toString()]: 2,
          [textFieldId.toString()]: 'after-b',
        },
      },
    ]);
    expect(recordRepository.updateManyCalls).toBe(0);
    expect(recordRepository.updateManyStreamCalls).toBe(1);
    expect(queryRepository.lastFindOptions).toMatchObject({
      mode: 'stored',
      includeOrders: false,
      includeTotal: false,
    });
    expect(queryRepository.lastFindOptions?.recordIdsOrder).toBeUndefined();
    expect(calls.prepare[0]?.payload).toMatchObject({
      variant: 'explicit',
      recordCount: 2,
      recordIds: [
        RecordId.create(recordIdA)._unsafeUnwrap(),
        RecordId.create(recordIdB)._unsafeUnwrap(),
      ],
    });
    expect(calls.prepare[0]?.payload).toHaveProperty('recordUpdates');

    const batchEvent = eventBus.published.find(isRecordsBatchUpdatedEvent);
    expect(batchEvent?.updates.map((update) => update.changes)).toMatchObject([
      [
        {
          fieldId: numberFieldId.toString(),
          oldValue: 1,
          newValue: 99,
        },
      ],
      [
        {
          fieldId: textFieldId.toString(),
          oldValue: 'before-b',
          newValue: 'after-b',
        },
      ],
    ]);
  });

  it('rejects incomplete explicit before-images without publishing or recording undo', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordId = `rec${'m'.repeat(16)}`;
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.omitUpdateManyStreamOldFieldValues = true;
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      { id: recordId, version: 2, fields: { [numberFieldId.toString()]: 1 } },
    ];
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      new FakeUnitOfWork(),
      undoRedoService,
      { queryRepository }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [{ id: recordId, fields: { [numberFieldId.toString()]: 99 } }],
      })._unsafeUnwrap()
    );

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().code).toBe('record.update_snapshot.missing');
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(false);
    expect(undoRedoService.entries).toHaveLength(0);
  });

  it('traces explicit bulk-update preparation phases', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const recordIdA = `rec${'m'.repeat(16)}`;
    const recordIdB = `rec${'n'.repeat(16)}`;
    const tracer = new FakeTracer();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordIdA,
        version: 2,
        fields: {
          [numberFieldId.toString()]: 1,
          [textFieldId.toString()]: 'before-a',
        },
      },
      {
        id: recordIdB,
        version: 5,
        fields: {
          [numberFieldId.toString()]: 2,
          [textFieldId.toString()]: 'before-b',
        },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      { ...createContext(), tracer },
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          {
            id: recordIdA,
            fields: { [numberFieldId.toString()]: 99 },
          },
          {
            id: recordIdB,
            fields: { [textFieldId.toString()]: 'after-b' },
          },
        ],
      })._unsafeUnwrap()
    );

    expect(result.isOk()).toBe(true);
    expect(tracer.spans.map((span) => span.name)).toEqual(
      expect.arrayContaining([
        'teable.RecordBulkUpdateService.resolveExplicitUpdates',
        'teable.RecordBulkUpdateService.pluginPrepare',
        'teable.RecordBulkUpdateService.loadExplicitCurrentRecords',
        'teable.RecordBulkUpdateService.prepareTableForWrite',
        'teable.RecordBulkUpdateService.createUpdateRecordsStream',
        'teable.RecordBulkUpdateService.generateUpdateBatch',
        'teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord',
        'teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord.resolveFieldKeys',
        'teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord.configureMutationSpec',
        'teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord.buildMutationSpec',
        'teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord.mutateRecord',
        'teable.RecordBulkUpdateService.generateUpdateBatch.yieldFinalBatch',
        'teable.RecordBulkUpdateService.resolveUpdateBatch',
        'teable.RecordBulkUpdateService.materializeResolvedBatch',
        'teable.RecordBulkUpdateService.updateManyStream',
        'teable.RecordBulkUpdateService.buildPersistedEventData',
        'teable.RecordBulkUpdateService.materializeResultRecords',
      ])
    );
    const updateManyStreamSpan = tracer.spans.find(
      (span) => span.name === 'teable.RecordBulkUpdateService.updateManyStream'
    );
    expect(updateManyStreamSpan?.attributes).toMatchObject({
      'record.update.batchCount': 1,
      'record.update.maxBatchSize': 2,
      'record.update.authorizedRecordCount': 2,
    });
    const generateBatchSpan = tracer.spans.find(
      (span) => span.name === 'teable.RecordBulkUpdateService.generateUpdateBatch'
    );
    expect(generateBatchSpan?.attributes).toMatchObject({
      'record.update.generateBatchTotalRecords': 2,
      'record.update.generateBatchTotalFieldAssignments': 2,
      'record.update.generateBatchMaxFieldsPerRecord': 1,
    });
    expect(
      Object.keys(generateBatchSpan?.attributes ?? {}).some((key) =>
        key.startsWith('record.update.generateBatch.record.resolveFieldKeys.ms')
      )
    ).toBe(true);
    expect(tracer.spans.every((span) => span.ended)).toBe(true);
  });

  it('uses repository-returned versions for explicit bulk-update events', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordId = `rec${'w'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyStreamOldVersions.set(recordId, 5);
    recordRepository.updateManyStreamVersions.set(recordId, 6);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordId,
        version: 3,
        fields: { [numberFieldId.toString()]: 1 },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [{ id: recordId, fields: { [numberFieldId.toString()]: 99 } }],
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    const batchEvent = eventBus.published.find(isRecordsBatchUpdatedEvent);
    expect(batchEvent?.updates[0]).toMatchObject({
      recordId,
      oldVersion: 5,
      newVersion: 6,
    });
  });

  it('publishes committed bulk-update events before recording the undo entry', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordId = `rec${'o'.repeat(16)}`;
    const calls: string[] = [];

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordId,
        version: 3,
        fields: { [numberFieldId.toString()]: 1 },
      },
    ];

    const eventBus = new FakeEventBus();
    eventBus.calls = calls;
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    undoRedoService.calls = calls;
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [{ id: recordId, fields: { [numberFieldId.toString()]: 99 } }],
      })._unsafeUnwrap()
    );

    result._unsafeUnwrap();

    expect(calls).toEqual(['publishMany', 'undoRedo.append']);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(true);
    expect(undoRedoService.entries).toHaveLength(1);
  });

  it('does not publish explicit update events for rows skipped by storage as no-ops', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordId = `rec${'x'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyStreamUpdatedRecordIds = new Set();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordId,
        version: 3,
        fields: { [numberFieldId.toString()]: 1 },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [{ id: recordId, fields: { [numberFieldId.toString()]: 1 } }],
      })._unsafeUnwrap()
    );

    const payload = result._unsafeUnwrap();
    expect(payload.updatedCount).toBe(0);
    expect(recordRepository.updateManyStreamCalls).toBe(1);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(false);
    expect(undoRedoService.entries).toHaveLength(0);
  });

  it('overlays normalized storage values including null before decorating owned response fields', async () => {
    const { table, tableId, textFieldId, numberFieldId, singleSelectFieldId } = buildTable(false);
    const recordId = `rec${'d'.repeat(16)}`;
    const previousFields = Object.freeze({
      [numberFieldId.toString()]: 5,
      invalidFieldId: 'legacy value',
      [textFieldId.toString()]: 'before',
      [singleSelectFieldId.toString()]: null,
    });
    const normalizedFields = new Map<string, unknown>([
      [textFieldId.toString(), 'normalized'],
      [numberFieldId.toString(), null],
      [singleSelectFieldId.toString(), null],
    ]);
    const decoratedFields = new Map<string, unknown>([
      [textFieldId.toString(), 'Presented title'],
      ['invalidDecoratedFieldId', 'ignored'],
    ]);
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyStreamChangedFields.set(recordId, normalizedFields);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [{ id: recordId, version: 1, fields: previousFields }];
    const decorate = vi.fn<IRecordChangedValueDecoratorService['decorateChangedFieldsByRecord']>(
      async (_table, changedFieldsByRecord) => {
        expect([...(changedFieldsByRecord?.get(recordId) ?? [])]).toEqual([
          [textFieldId.toString(), 'normalized'],
          [numberFieldId.toString(), null],
        ]);
        return ok(new Map([[recordId, decoratedFields]]));
      }
    );
    const eventBus = new FakeEventBus();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      new FakeUnitOfWork(),
      undoRedoService,
      {
        queryRepository,
        recordChangedValueDecoratorService: {
          ...noopRecordChangedValueDecoratorService,
          decorateChangedFieldsByRecord: decorate,
        },
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          {
            id: recordId,
            fields: { [textFieldId.toString()]: 'requested', [numberFieldId.toString()]: 99 },
          },
        ],
      })._unsafeUnwrap()
    );

    const record = result._unsafeUnwrap().records?.[0];
    expect(
      record
        ?.fields()
        .entries()
        .map(({ fieldId, value }) => [fieldId.toString(), value.toValue()])
    ).toEqual([
      [numberFieldId.toString(), null],
      [textFieldId.toString(), 'Presented title'],
      [singleSelectFieldId.toString(), null],
    ]);
    expect(previousFields).toEqual({
      [numberFieldId.toString()]: 5,
      invalidFieldId: 'legacy value',
      [textFieldId.toString()]: 'before',
      [singleSelectFieldId.toString()]: null,
    });
    expect([...normalizedFields]).toEqual([
      [textFieldId.toString(), 'normalized'],
      [numberFieldId.toString(), null],
      [singleSelectFieldId.toString(), null],
    ]);
    expect([...decoratedFields]).toEqual([
      [textFieldId.toString(), 'Presented title'],
      ['invalidDecoratedFieldId', 'ignored'],
    ]);
    expect(eventBus.published.find(isRecordsBatchUpdatedEvent)?.updates[0]?.changes).toEqual([
      { fieldId: textFieldId.toString(), oldValue: 'before', newValue: 'Presented title' },
      { fieldId: numberFieldId.toString(), oldValue: 5, newValue: null },
    ]);
    expect(undoRedoService.entries).toHaveLength(1);
  });

  it.each([false, true])(
    'decorates authoritative readback without retaining stale fields or emitting presentation-only changes (storage changes=%s)',
    async (storageChanges) => {
      const { table, tableId, textFieldId, numberFieldId, attachmentFieldId } = buildTable();
      const recordId = `rec${'e'.repeat(16)}`;
      const attachment = Object.freeze({
        id: 'att-current',
        name: 'current.png',
        token: 'tok-current',
        path: '/attachments/current.png',
        size: 12,
        mimetype: 'image/png',
      });
      const storedAttachments = Object.freeze([attachment]);
      const presentedAttachment = Object.freeze({
        ...attachment,
        presignedUrl: 'https://example.test/fresh.png',
      });
      const presentedAttachments = Object.freeze([presentedAttachment]);
      const beforeFields = Object.freeze({
        [textFieldId.toString()]: 'stale field absent from readback',
        [numberFieldId.toString()]: 1,
        [attachmentFieldId.toString()]: storedAttachments,
      });
      const readbackFields = Object.freeze({
        [attachmentFieldId.toString()]: storedAttachments,
        [numberFieldId.toString()]: storageChanges ? 2 : 1,
      });
      const decoratedFields = new Map<string, unknown>([
        [attachmentFieldId.toString(), presentedAttachments],
      ]);
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      recordRepository.updateManyStreamOldFieldValues.set(recordId, beforeFields);
      if (!storageChanges) {
        recordRepository.updateManyStreamUpdatedRecordIds = new Set();
      }
      const queryRepository = new FakeTableRecordQueryRepository();
      vi.spyOn(queryRepository, 'find')
        .mockResolvedValueOnce(
          ok({
            records: [
              {
                id: recordId,
                version: 1,
                fields: beforeFields,
                createdByActorType: null,
                createdByActorId: null,
                lastModifiedByActorType: null,
                lastModifiedByActorId: null,
              },
            ],
            total: 1,
          })
        )
        .mockResolvedValueOnce(
          ok({
            records: [
              {
                id: recordId,
                version: 2,
                fields: readbackFields,
                createdByActorType: null,
                createdByActorId: null,
                lastModifiedByActorType: null,
                lastModifiedByActorId: null,
              },
            ],
            total: 1,
          })
        );
      const eventBus = new FakeEventBus();
      const undoRedoService = new FakeUndoRedoService();
      const handler = createHandler(
        tableRepository,
        recordRepository,
        eventBus,
        new FakeUnitOfWork(),
        undoRedoService,
        {
          queryRepository,
          recordChangedValueDecoratorService: {
            ...noopRecordChangedValueDecoratorService,
            decorateChangedFieldsByRecord: async (_table, changedFieldsByRecord) => {
              expect(changedFieldsByRecord?.get(recordId)?.get(attachmentFieldId.toString())).toBe(
                storedAttachments
              );
              return ok(new Map([[recordId, decoratedFields]]));
            },
          },
        }
      );

      const result = await handler.handle(
        createContext(),
        UpdateRecordsCommand.create({
          tableId: tableId.toString(),
          fieldKeyType: 'id',
          records: [
            { id: recordId, fields: { [numberFieldId.toString()]: storageChanges ? 2 : 1 } },
          ],
        })._unsafeUnwrap()
      );

      const payload = result._unsafeUnwrap();
      expect(
        payload.records?.[0]
          ?.fields()
          .entries()
          .map(({ fieldId, value }) => [fieldId.toString(), value.toValue()])
      ).toEqual([
        [attachmentFieldId.toString(), presentedAttachments],
        [numberFieldId.toString(), storageChanges ? 2 : 1],
      ]);
      expect(beforeFields[attachmentFieldId.toString()]).toBe(storedAttachments);
      expect(readbackFields[attachmentFieldId.toString()]).toBe(storedAttachments);
      expect(attachment).not.toHaveProperty('presignedUrl');
      expect([...decoratedFields]).toEqual([[attachmentFieldId.toString(), presentedAttachments]]);
      expect(
        eventBus.published.find(isRecordsBatchUpdatedEvent)?.updates[0]?.changes ?? []
      ).toEqual(
        storageChanges ? [{ fieldId: numberFieldId.toString(), oldValue: 1, newValue: 2 }] : []
      );
      expect(payload.updatedCount).toBe(storageChanges ? 1 : 0);
      expect(undoRedoService.entries).toHaveLength(storageChanges ? 1 : 0);
    }
  );

  it.each([false, true])(
    'preserves authoritative nulls without restoring stale attachments when storage changes=%s',
    async (storageChanges) => {
      const { table, tableId, numberFieldId, singleSelectFieldId, attachmentFieldId } =
        buildTable();
      const recordId = `rec${'x'.repeat(16)}`;
      const requestedAmount = storageChanges ? 2 : 1;
      const staleAttachment: AttachmentItem = {
        id: 'att-stale',
        name: 'stale.png',
        path: '/attachments/stale.png',
        token: 'tok-stale',
        size: 12,
        mimetype: 'image/png',
        presignedUrl: 'https://example.test/expired.png',
      };
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      if (!storageChanges) {
        recordRepository.updateManyStreamUpdatedRecordIds = new Set();
      }
      recordRepository.updateManyStreamOldFieldValues.set(recordId, {
        [numberFieldId.toString()]: 1,
        [singleSelectFieldId.toString()]: null,
      });
      const queryRepository = new FakeTableRecordQueryRepository();
      const find = vi
        .spyOn(queryRepository, 'find')
        .mockResolvedValueOnce(
          ok({
            records: [
              {
                id: recordId,
                version: 1,
                fields: {
                  [numberFieldId.toString()]: 1,
                  [singleSelectFieldId.toString()]: null,
                  [attachmentFieldId.toString()]: [staleAttachment],
                },
                createdByActorType: null,
                createdByActorId: null,
                lastModifiedByActorType: null,
                lastModifiedByActorId: null,
              },
            ],
            total: 1,
          })
        )
        .mockResolvedValueOnce(
          ok({
            records: [
              {
                id: recordId,
                version: 2,
                fields: {
                  [numberFieldId.toString()]: requestedAmount,
                  [singleSelectFieldId.toString()]: null,
                  [attachmentFieldId.toString()]: null,
                },
                createdByActorType: null,
                createdByActorId: null,
                lastModifiedByActorType: null,
                lastModifiedByActorId: null,
              },
            ],
            total: 1,
          })
        );
      const eventBus = new FakeEventBus();
      const unitOfWork = new FakeUnitOfWork();
      const undoRedoService = new FakeUndoRedoService();
      const handler = createHandler(
        tableRepository,
        recordRepository,
        eventBus,
        unitOfWork,
        undoRedoService,
        { queryRepository }
      );

      const result = await handler.handle(
        createContext(),
        UpdateRecordsCommand.create({
          tableId: tableId.toString(),
          fieldKeyType: 'id',
          records: [
            {
              id: recordId,
              fields: {
                [numberFieldId.toString()]: requestedAmount,
                [singleSelectFieldId.toString()]: null,
              },
            },
          ],
        })._unsafeUnwrap()
      );

      const payload = result._unsafeUnwrap();
      const fields = payload.records?.[0]?.fields();
      expect(fields?.get(numberFieldId)?.toValue()).toBe(requestedAmount);
      expect(fields?.get(singleSelectFieldId)?.toValue()).toBeNull();
      expect(fields?.get(attachmentFieldId)?.toValue()).toBeNull();
      expect(find).toHaveBeenCalledTimes(2);
      expect(find.mock.calls[1]?.[0].transaction?.kind).toBe('unitOfWorkTransaction');
      expect(payload.updatedCount).toBe(storageChanges ? 1 : 0);
      expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(storageChanges);
      expect(undoRedoService.entries).toHaveLength(storageChanges ? 1 : 0);
    }
  );

  it('skips explicit records that are missing from storage while updating the rest', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const existingRecordId = `rec${'h'.repeat(16)}`;
    const missingRecordId = `rec${'i'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: existingRecordId,
        version: 3,
        fields: {
          [numberFieldId.toString()]: 12,
        },
      },
    ];
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          {
            id: existingRecordId,
            fields: { [numberFieldId.toString()]: 99 },
          },
          {
            id: missingRecordId,
            fields: { [numberFieldId.toString()]: 100 },
          },
        ],
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    expect(recordRepository.updateManyStreamCalls).toBe(1);
    const batchEvent = eventBus.published.find(isRecordsBatchUpdatedEvent);
    expect(batchEvent?.updates).toHaveLength(1);
    expect(batchEvent?.updates[0]?.recordId).toBe(existingRecordId);
  });

  it('filters explicit records through plugin scope before persisting', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const allowedRecordId = `rec${'j'.repeat(16)}`;
    const blockedRecordId = `rec${'k'.repeat(16)}`;
    const scopedSpec = {
      isSatisfiedBy: (record: TableRecord) => record.id().toString() === allowedRecordId,
      mutate: (candidate: TableRecord) => ok(candidate),
      accept: () => ok(undefined),
    } satisfies ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: allowedRecordId,
        version: 1,
        fields: { [numberFieldId.toString()]: 10 },
      },
      {
        id: blockedRecordId,
        version: 1,
        fields: { [numberFieldId.toString()]: 20 },
      },
    ];
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const plugin = {
      name: 'explicit-scope',
      supports: (operation: RecordWriteOperationKind) =>
        operation === RecordWriteOperationKind.updateMany,
      scope: () => ok({ recordSpec: scopedSpec }),
    };
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
        plugins: [plugin],
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          {
            id: allowedRecordId,
            fields: { [numberFieldId.toString()]: 99 },
          },
          {
            id: blockedRecordId,
            fields: { [numberFieldId.toString()]: 88 },
          },
        ],
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    expect(recordRepository.updateManyStreamCalls).toBe(1);
    const streamedUpdates = recordRepository.lastUpdateManyStreamBatches.flatMap((batch) => {
      if (Array.isArray(batch)) {
        return batch;
      }
      return 'updates' in batch ? batch.updates : [];
    });
    expect(streamedUpdates).toHaveLength(1);
    expect(streamedUpdates[0]?.record.id().toString()).toBe(allowedRecordId);
  });

  it.each(['allowed', 'denied'] as const)(
    'authorizes every explicit update using the current locked record (%s)',
    async (secondAssignment) => {
      const { table, tableId, textFieldId, numberFieldId } = buildTable();
      const firstId = `rec${'a'.repeat(16)}`;
      const secondId = `rec${'b'.repeat(16)}`;
      const numberId = numberFieldId.toString();
      const textId = textFieldId.toString();
      const tableRepository = new FakeTableRepository();
      tableRepository.tables.push(table);
      const recordRepository = new FakeTableRecordRepository();
      const queryRepository = new FakeTableRecordQueryRepository();
      const records = [
        { id: firstId, version: 1, fields: { [numberId]: 10, [textId]: 'first' } },
        { id: secondId, version: 1, fields: { [numberId]: 20, [textId]: 'second' } },
      ];
      vi.spyOn(queryRepository, 'find').mockImplementation(
        async (context, _table, _spec, options) => {
          // The second row has changed by the time a transactional read locks it.
          const visibleRecords =
            context.transaction && options?.lockForUpdate
              ? records
              : [records[0]!, { ...records[1]!, version: 0, fields: { [textId]: 'first' } }];
          return ok({ records: visibleRecords, total: visibleRecords.length });
        }
      );
      const eventBus = new FakeEventBus();
      const undoRedoService = new FakeUndoRedoService();
      const firstFields = new Set([numberId]);
      const secondFields = new Set([textId]);
      const handler = createHandler(
        tableRepository,
        recordRepository,
        eventBus,
        new FakeUnitOfWork(),
        undoRedoService,
        {
          queryRepository,
          plugins: [
            {
              name: 'per-record-field-scope',
              supports: (operation) => operation === RecordWriteOperationKind.updateMany,
              scope: () =>
                ok({
                  resolveUpdateFieldIdsForRecord: (record) =>
                    record.fields().get(textFieldId)?.toValue() === 'first'
                      ? firstFields
                      : secondFields,
                }),
            },
          ],
        }
      );

      const result = await handler.handle(
        createContext(),
        UpdateRecordsCommand.create({
          tableId: tableId.toString(),
          fieldKeyType: 'id',
          records: [
            { id: firstId, fields: { [numberId]: 11 } },
            {
              id: secondId,
              fields: secondAssignment === 'allowed' ? { [textId]: 'updated' } : { [numberId]: 21 },
            },
          ],
        })._unsafeUnwrap()
      );

      if (secondAssignment === 'allowed') {
        expect(result._unsafeUnwrap().updatedCount).toBe(2);
        return;
      }
      expect(result._unsafeUnwrapErr()).toMatchObject({
        code: 'record_write_plugin.update_fields_forbidden',
        details: { deniedFieldIds: [numberId] },
      });
      expect(recordRepository.updateManyStreamCalls).toBe(0);
      expect(eventBus.published).toEqual([]);
      expect(undoRedoService.entries).toEqual([]);
    }
  );

  it('reorders explicit records through native v2 updateRecords', async () => {
    const { table, tableId, numberFieldId } = buildTable();
    const recordIdA = `rec${'o'.repeat(16)}`;
    const recordIdB = `rec${'p'.repeat(16)}`;
    const viewId = table.views()[0]!.id().toString();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const actors: RecordActorAttribution = {
      createdByActorType: 'appUser',
      createdByActorId: 'apu_before_order',
      lastModifiedByActorType: 'automation',
      lastModifiedByActorId: 'workflow_before_order',
    };
    recordRepository.recordActorsByRecord = new Map([
      [recordIdA, actors],
      [recordIdB, actors],
    ]);
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordIdA,
        version: 1,
        fields: { [numberFieldId.toString()]: 1 },
        autoNumber: 10,
        orders: { [viewId]: 10 },
      },
      {
        id: recordIdB,
        version: 2,
        fields: { [numberFieldId.toString()]: 2 },
        autoNumber: 20,
        orders: { [viewId]: 20 },
      },
    ];
    const orderCalculator = new FakeRecordOrderCalculator();
    orderCalculator.orderValues = [100, 101];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
        orderCalculator,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        records: [
          { id: recordIdA, fields: {} },
          { id: recordIdB, fields: {} },
        ],
        order: {
          viewId,
          anchorId: recordIdA,
          position: 'after',
        },
      })._unsafeUnwrap()
    );

    const payload = result._unsafeUnwrap();

    expect(payload.updatedCount).toBe(2);
    expect(payload.recordActorsByRecord?.get(recordIdA)).toEqual(actors);
    expect(payload.recordActorsByRecord?.get(recordIdB)).toEqual(actors);
    expect(
      payload.records?.map((record) => ({
        id: record.id().toString(),
        fields: Object.fromEntries(
          record
            .fields()
            .entries()
            .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
        ),
      }))
    ).toMatchObject([
      {
        id: recordIdA,
        fields: {
          [numberFieldId.toString()]: 1,
        },
      },
      {
        id: recordIdB,
        fields: {
          [numberFieldId.toString()]: 2,
        },
      },
    ]);
    expect(recordRepository.updateManyStreamCalls).toBe(1);
    expect(eventBus.published.some((event) => event instanceof RecordReordered)).toBe(true);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(false);
    expect(undoRedoService.entries).toHaveLength(1);
  });

  it('propagates typecast side effects for explicit updates before persisting rows', async () => {
    const { table, tableId, singleSelectFieldId } = buildTable();
    const recordId = `rec${'r'.repeat(16)}`;

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordId,
        version: 1,
        fields: { [singleSelectFieldId.toString()]: null },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        typecast: true,
        records: [
          {
            id: recordId,
            fields: { [singleSelectFieldId.toString()]: 'Closed' },
          },
        ],
      })._unsafeUnwrap()
    );

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    expect(tableRepository.updated).toHaveLength(1);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(true);
  });

  it('persists resolved attachment values for explicit typecast updates', async () => {
    const { table, tableId, attachmentFieldId } = buildTable();
    const recordId = `rec${'a'.repeat(15)}1`;
    const resolvedAttachment: AttachmentItem = {
      id: 'att-1',
      name: 'image.png',
      path: '/attachments/image.png',
      token: 'tok-1',
      size: 12,
      mimetype: 'image/png',
    };
    const decoratedAttachment: AttachmentItem = {
      ...resolvedAttachment,
      presignedUrl: 'https://example.test/image.png',
      smThumbnailUrl: 'https://example.test/sm.png',
      lgThumbnailUrl: 'https://example.test/lg.png',
    };

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const queryRepository = new FakeTableRecordQueryRepository();
    queryRepository.records = [
      {
        id: recordId,
        version: 1,
        fields: { [attachmentFieldId.toString()]: null },
      },
    ];

    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService,
      {
        queryRepository,
        recordMutationSpecResolver: new FakeRecordMutationSpecResolverService([
          new SetAttachmentValueSpec(
            attachmentFieldId,
            CellValue.fromValidated<AttachmentItem[]>([resolvedAttachment])
          ),
        ]),
        recordChangedValueDecoratorService: {
          decorateChangedFields: async (_table, _recordId, changedFields) =>
            ok(
              changedFields
                ? new Map([[attachmentFieldId.toString(), [decoratedAttachment]]])
                : changedFields
            ),
          decorateChangedFieldsByRecord: async (_table, changedFieldsByRecord) =>
            ok(
              changedFieldsByRecord
                ? new Map(
                    [...changedFieldsByRecord.entries()].map(([recordId, changedFields]) => [
                      recordId,
                      changedFields.has(attachmentFieldId.toString())
                        ? new Map([[attachmentFieldId.toString(), [decoratedAttachment]]])
                        : changedFields,
                    ])
                  )
                : changedFieldsByRecord
            ),
        },
      }
    );

    const result = await handler.handle(
      createContext(),
      UpdateRecordsCommand.create({
        tableId: tableId.toString(),
        fieldKeyType: 'id',
        typecast: true,
        records: [
          {
            id: recordId,
            fields: { [attachmentFieldId.toString()]: [{ token: 'tok-1' }] },
          },
        ],
      })._unsafeUnwrap()
    );

    const payload = result._unsafeUnwrap();
    const persistedBatch = recordRepository.lastUpdateManyStreamBatches[0];
    const persistedUpdates =
      persistedBatch && 'updates' in persistedBatch ? persistedBatch.updates : [];
    const persistedValue = persistedUpdates[0]?.record.fields().get(attachmentFieldId)?.toValue();

    expect(payload.records?.[0]?.fields().get(attachmentFieldId)?.toValue()).toEqual([
      decoratedAttachment,
    ]);
    expect(persistedValue).toEqual([resolvedAttachment]);
    const batchEvent = eventBus.published.find(isRecordsBatchUpdatedEvent);
    expect(batchEvent?.updates[0]?.changes[0]?.newValue).toEqual([decoratedAttachment]);
  });

  it('writes one empty page when the filter matches no records', async () => {
    const { table, tableId, textFieldId, singleSelectFieldId } = buildTable();

    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);

    const recordRepository = new FakeTableRecordRepository();
    const eventBus = new FakeEventBus();
    const unitOfWork = new FakeUnitOfWork();
    const undoRedoService = new FakeUndoRedoService();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      eventBus,
      unitOfWork,
      undoRedoService
    );

    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      typecast: true,
      fields: { [singleSelectFieldId.toString()]: 'Closed' },
      filter: {
        fieldId: textFieldId.toString(),
        operator: 'is',
        value: 'missing',
      },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrap().updatedCount).toBe(0);
    // The page matches no id, so it writes nothing, but the update still ran
    // its checks in a transaction like any other, after the window read's own.
    expect(recordRepository.updateManyCalls).toBe(1);
    expect(unitOfWork.transactions).toHaveLength(2);
    const pageSpec = recordRepository.lastSpec as AndSpec<
      TableRecord,
      ITableRecordConditionSpecVisitor
    >;
    expect((pageSpec.leftSpec() as RecordByIdsSpec).recordIds()).toEqual([]);
    expect(tableRepository.updated).toHaveLength(0);
    expect(eventBus.published.some(isRecordsBatchUpdatedEvent)).toBe(false);
    expect(undoRedoService.entries).toHaveLength(0);
  });

  it('checks the values of a filter update even when the filter matches no records', async () => {
    const { table, tableId, textFieldId, numberFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    tableRepository.tables.push(table);
    const recordRepository = new FakeTableRecordRepository();
    const handler = createHandler(
      tableRepository,
      recordRepository,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      new FakeUndoRedoService()
    );
    const command = UpdateRecordsCommand.create({
      tableId: tableId.toString(),
      fields: { [numberFieldId.toString()]: 'not a number' },
      filter: { fieldId: textFieldId.toString(), operator: 'is', value: 'missing' },
    })._unsafeUnwrap();

    const result = await handler.handle(createContext(), command);

    expect(result._unsafeUnwrapErr().code).toBe('validation.field.invalid_value');
    expect(recordRepository.updateManyCalls).toBe(0);
  });
});

describe('UpdateRecordsHandler schema coordination', () => {
  const recordId = `rec${'q'.repeat(16)}`;

  const setup = (
    coordination: ITableSchemaCoordination,
    options: {
      omitTable?: boolean;
      plugins?: Parameters<typeof createRecordWritePluginRunner>[0];
      orderColumnPreparer?: IRecordOrderColumnPreparer;
    } = {}
  ) => {
    const { table, tableId, textFieldId, numberFieldId, singleSelectFieldId } = buildTable();
    const tableRepository = new FakeTableRepository();
    if (!options.omitTable) {
      tableRepository.tables.push(table);
    }

    const recordRepository = new FakeTableRecordRepository();
    recordRepository.updateManyResult = {
      totalUpdated: 1,
      updatedRecordIds: [RecordId.create(recordId)._unsafeUnwrap()],
      updatedRecords: [
        {
          recordId: RecordId.create(recordId)._unsafeUnwrap(),
          oldVersion: 1,
          newVersion: 2,
          oldFieldValues: { [numberFieldId.toString()]: 1 },
        },
      ],
    };

    const handler = createHandler(
      tableRepository,
      recordRepository,
      new FakeEventBus(),
      new FakeUnitOfWork(),
      new FakeUndoRedoService(),
      {
        tableSchemaCoordination: coordination,
        plugins: options.plugins,
        orderColumnPreparer: options.orderColumnPreparer,
      }
    );

    return {
      table,
      tableId,
      textFieldId,
      numberFieldId,
      singleSelectFieldId,
      tableRepository,
      handler,
    };
  };

  const createCommand = (input: Record<string, unknown>) =>
    UpdateRecordsCommand.create(input)._unsafeUnwrap();

  const selectorInput = (tableId: TableId, fields: Record<string, unknown>) => ({
    tableId: tableId.toString(),
    fields,
    filter: { fieldId: `fld${'t'.repeat(16)}`, operator: 'is', value: 'task' },
  });

  it('holds a shared lease for an ordinary bulk update', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, numberFieldId, handler } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand(selectorInput(tableId, { [numberFieldId.toString()]: 99 }))
    );

    expect(result.isOk()).toBe(true);
    expect(coordination.calls).toEqual([{ tableIds: [tableId.toString()], mode: 'shared' }]);
    expect(coordination.releaseCount).toBe(1);
  });

  it('keeps a shared lease for typecast bulk updates that do not change metadata', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, textFieldId, handler, tableRepository } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [textFieldId.toString()]: 'Renamed' }),
        typecast: true,
      })
    );

    expect(result.isOk()).toBe(true);
    expect(coordination.calls).toEqual([{ tableIds: [tableId.toString()], mode: 'shared' }]);
    expect(coordination.events).toEqual(['acquire:shared', 'release:shared']);
    expect(tableRepository.findOneCalls).toBe(1);
  });

  it('releases the shared lease before acquiring exclusive for new select options', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, singleSelectFieldId, handler, tableRepository } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    expect(result.isOk()).toBe(true);
    expect(coordination.calls).toEqual([
      { tableIds: [tableId.toString()], mode: 'shared' },
      { tableIds: [tableId.toString()], mode: 'exclusive' },
    ]);
    expect(coordination.events).toEqual([
      'acquire:shared',
      'release:shared',
      'acquire:exclusive',
      'release:exclusive',
    ]);
    expect(tableRepository.updated).toHaveLength(1);
    expect(tableRepository.findOneCalls).toBe(2);
  });

  it('reloads table metadata after the lease gap and keeps a concurrent option', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { table, tableId, singleSelectFieldId, handler, tableRepository } = setup(coordination);
    const tableWithClosedOption = table
      .update((mutator) =>
        mutator.addSelectOptions(singleSelectFieldId, [
          SelectOption.create({ name: 'Closed', color: 'red' })._unsafeUnwrap(),
        ])
      )
      ._unsafeUnwrap().table;
    // Another writer created the option while this command held only the shared
    // lease. The exclusive attempt must see it instead of persisting its own.
    coordination.onAcquire = (mode) => {
      if (mode === 'exclusive') {
        tableRepository.tables = [tableWithClosedOption];
      }
    };

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    expect(result._unsafeUnwrap().updatedCount).toBe(1);
    expect(coordination.events).toEqual([
      'acquire:shared',
      'release:shared',
      'acquire:exclusive',
      'release:exclusive',
    ]);
    expect(tableRepository.updated).toHaveLength(0);
    const statusField = tableRepository.tables[0]!.getField((field) =>
      field.id().equals(singleSelectFieldId)
    )._unsafeUnwrap() as SingleSelectField;
    expect(statusField.selectOptions().map((option) => option.name().toString())).toEqual([
      'Closed',
    ]);
  });

  it('considers explicit record fields when choosing the exclusive lease', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, singleSelectFieldId, handler } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand({
        tableId: tableId.toString(),
        typecast: true,
        records: [
          {
            id: recordId,
            fields: { [singleSelectFieldId.toString()]: 'Closed' },
          },
        ],
      })
    );

    expect(result.isOk()).toBe(true);
    expect(coordination.calls).toEqual([
      { tableIds: [tableId.toString()], mode: 'shared' },
      { tableIds: [tableId.toString()], mode: 'exclusive' },
    ]);
  });

  it('keeps unsupported bulk input on the exclusive lease when the full-input probe errors', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, singleSelectFieldId, handler } = setup(coordination);

    const result = await handler.handle(
      createContext({ allowSelectOptionAutoCreate: false }),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    // The full input errors, but filtering can remove that record while another
    // authorized record still adds an option. Widen the lease instead of
    // assuming the error means no metadata write.
    expect(result._unsafeUnwrapErr().code).toBe(
      'permission.field.update_required_for_select_options'
    );
    expect(coordination.calls.map((call) => call.mode)).toEqual(['shared', 'exclusive']);
    expect(coordination.releaseCount).toBe(2);
  });

  it('releases the shared lease when the exclusive acquisition fails', async () => {
    const coordination = new RecordingTableSchemaCoordination(
      domainError.infrastructure({
        code: 'schema_coordination.acquire_failed',
        message: 'Failed to acquire table schema coordination locks',
      })
    );
    coordination.failMode = 'exclusive';
    const { tableId, singleSelectFieldId, handler } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    expect(result._unsafeUnwrapErr().code).toBe('schema_coordination.acquire_failed');
    expect(coordination.events).toEqual(['acquire:shared', 'release:shared', 'acquire:exclusive']);
    expect(coordination.releaseCount).toBe(1);
  });

  it('releases the exclusive lease when table metadata disappears during the gap', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, singleSelectFieldId, handler, tableRepository } = setup(coordination);
    coordination.onAcquire = (mode) => {
      if (mode === 'exclusive') {
        tableRepository.tables = [];
      }
    };

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    expect(result.isErr()).toBe(true);
    expect(coordination.releaseCount).toBe(2);
    expect(tableRepository.updated).toHaveLength(0);
  });

  it('runs plugin prepare and guard once while upgrading to the exclusive lease', async () => {
    const tracked = createTrackedRecordWritePlugin([RecordWriteOperationKind.updateMany]);
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, singleSelectFieldId, handler } = setup(coordination, {
      plugins: [tracked.plugin],
    });

    const result = await handler.handle(
      createContext(),
      createCommand({
        ...selectorInput(tableId, { [singleSelectFieldId.toString()]: 'Closed' }),
        typecast: true,
      })
    );

    expect(result.isOk()).toBe(true);
    expect(coordination.calls.map((call) => call.mode)).toEqual(['shared', 'exclusive']);
    expect(tracked.calls.prepare).toHaveLength(1);
    expect(tracked.calls.guard).toHaveLength(1);
  });

  it('prepares ordered bulk storage before acquiring and reloads newly enabled actor metadata', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const tracked = createTrackedRecordWritePlugin([RecordWriteOperationKind.updateMany]);
    const preparationVersions: number[] = [];
    const { table, tableId, numberFieldId, handler, tableRepository } = setup(coordination, {
      plugins: [tracked.plugin],
      orderColumnPreparer: {
        prepareOrderColumn: async (_context, candidate) => {
          expect(coordination.calls).toEqual([]);
          preparationVersions.push(candidate.actorStorageVersion());
          return ok(true);
        },
      },
    });
    const enabled = Table.rehydrate({
      id: table.id(),
      baseId: table.baseId(),
      name: table.name(),
      fields: table.getFields(),
      views: table.views(),
      primaryFieldId: table.primaryFieldId(),
      actorStorageVersion: 1,
    })._unsafeUnwrap();
    coordination.onAcquire = () => {
      tableRepository.tables = [enabled];
    };

    const result = await handler.handle(
      createContext(),
      createCommand({
        tableId: tableId.toString(),
        records: [
          {
            id: recordId,
            fields: { [numberFieldId.toString()]: 99 },
          },
        ],
        order: {
          viewId: table.views()[0]!.id().toString(),
          anchorId: recordId,
          position: 'after',
        },
      })
    );

    expect(result.isOk()).toBe(true);
    expect(preparationVersions).toEqual([0]);
    expect(coordination.calls.map((call) => call.mode)).toEqual(['shared']);
    expect(coordination.releaseCount).toBe(1);
    expect(tracked.calls.prepare[0]?.table.actorStorageVersion()).toBe(1);
  });

  it('returns the coordination failure before reading table metadata', async () => {
    const coordination = new RecordingTableSchemaCoordination(
      domainError.infrastructure({
        code: 'schema_coordination.acquire_failed',
        message: 'Failed to acquire table schema coordination locks',
      })
    );
    const { tableId, numberFieldId, tableRepository, handler } = setup(coordination);

    const result = await handler.handle(
      createContext(),
      createCommand(selectorInput(tableId, { [numberFieldId.toString()]: 99 }))
    );

    expect(result._unsafeUnwrapErr().code).toBe('schema_coordination.acquire_failed');
    expect(tableRepository.findOneCalls).toBe(0);
    expect(coordination.releaseCount).toBe(0);
  });

  it('releases the lease when the bulk update fails', async () => {
    const coordination = new RecordingTableSchemaCoordination();
    const { tableId, numberFieldId, handler } = setup(coordination, { omitTable: true });

    const result = await handler.handle(
      createContext(),
      createCommand(selectorInput(tableId, { [numberFieldId.toString()]: 99 }))
    );

    expect(result.isErr()).toBe(true);
    expect(coordination.releaseCount).toBe(1);
  });
});
