import { inject, injectable } from '@teable/v2-di';
import { err, ok, Result, safeTry } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { generateUuid } from '../../domain/shared/IdGenerator';
import { AndSpec } from '../../domain/shared/specification/AndSpec';
import { resolveTableDataSafetyLimits } from '../../domain/shared/TableDataSafetyLimits';
import type {
  RecordFieldChangeDTO,
  RecordUpdateDTO,
} from '../../domain/table/events/RecordFieldValuesDTO';
import {
  RecordsBatchUpdated,
  type IRecordsBatchUpdatedOrchestration,
} from '../../domain/table/events/RecordsBatchUpdated';
import type { FieldKeyType } from '../../domain/table/fields/FieldKeyType';
import {
  isLastModifiedSystemField,
  isOmittedComputedEventField,
} from '../../domain/table/fields/fieldPredicates';
import { FieldType } from '../../domain/table/fields/FieldType';
import type { RecordWriteSideEffects } from '../../domain/table/fields/visitors/RecordWriteSideEffectVisitor';
import type {
  UpdateRecordTraceEvent,
  UpdateRecordTraceHook,
  UpdateRecordTracePhase,
  UpdateRecordsStreamTraceEvent,
  UpdateRecordsStreamTraceHook,
  UpdateRecordsStreamTracePhase,
} from '../../domain/table/methods/records';
import type { FieldKeyMapping } from '../../domain/table/records/RecordCreateResult';
import { RecordId } from '../../domain/table/records/RecordId';
import type { RecordInsertOrder } from '../../domain/table/records/RecordInsertOrder';
import { materializeRecordSpec } from '../../domain/table/records/RecordSpecMaterializer';
import { RecordUpdateResult } from '../../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import type { ICellValueSpec } from '../../domain/table/records/specs/values/ICellValueSpecVisitor';
import { TableRecord } from '../../domain/table/records/TableRecord';
import type { Table } from '../../domain/table/Table';
import type { TableId } from '../../domain/table/TableId';
import type { TableUpdateResult } from '../../domain/table/TableMutator';
import {
  domainWrite,
  type DomainWriteDecision,
  type IDomainWriteTransaction,
} from '../../ports/DomainWriteTransaction';
import {
  getUnitOfWorkTransaction,
  isUndoRedoReplay,
  type IExecutionContext,
} from '../../ports/ExecutionContext';
import type { ILogger } from '../../ports/Logger';
import {
  RecordWriteOperationKind,
  type RecordWriteFieldValues,
  type RecordWritePluginRunnerOptions,
} from '../../ports/RecordWritePlugin';
import type { ITableRecordQueryRepository } from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import type {
  ITableRecordRepository,
  RecordActorAttribution,
  UpdateManyStreamBatchInput,
} from '../../ports/TableRecordRepository';
import { v2CoreTokens } from '../../ports/tokens';
import {
  createTeableSpanAttributes,
  type ISpan,
  type ITracer,
  type SpanAttributes,
  TeableSpanAttributes,
} from '../../ports/Tracer';
import {
  composeUndoRedoCommands,
  createUndoRedoCommand,
  type UndoRedoCommandLeafData,
} from '../../ports/UndoRedoStore';
import type { IUnitOfWork } from '../../ports/UnitOfWork';
import { type RecordFilterNode } from '../../queries/RecordFilterDto';
import {
  loadBulkRecordExplicitScope,
  prepareBulkRecordExplicitScope,
  prepareBulkRecordSelector,
  resolveBulkRecordUpdates,
  type BulkRecordConditionSpec,
  type BulkRecordExplicitScope,
} from './BulkRecordPreparationService';
import {
  defaultConditionalRecordWriteConfig,
  type IConditionalRecordWriteConfig,
} from './ConditionalRecordWriteConfig';
import { FieldKeyResolverService } from './FieldKeyResolverService';
import {
  type IForeignTableLoaderService,
  NullForeignTableLoaderService,
} from './ForeignTableLoaderService';
import { type IRecordChangedValueDecoratorService } from './RecordChangedValueDecoratorService';
import { areRecordFieldValuesEqual } from './RecordFieldValueEquality';
import { RecordMutationSpecResolverService } from './RecordMutationSpecResolverService';
import { emptyRecordReorderResult, RecordReorderService } from './RecordReorderService';
import {
  preLeasePlan,
  sharedRecordWritePlan,
  exclusiveRecordWritePlan,
  type RecordWriteCoordinationPlan,
} from './RecordWriteCoordinationPlan';
import type { RecordWritePluginExecution } from './RecordWritePluginRunner';
import { RecordWritePluginRunner } from './RecordWritePluginRunner';
import { RecordWriteSideEffectService } from './RecordWriteSideEffectService';
import {
  RecordWriteUndoRedoPlanService,
  type RecordWriteUndoRedoPlan,
} from './RecordWriteUndoRedoPlanService';
import {
  createDefaultTableDataSafetyLimitComposer,
  type TableDataSafetyLimitComposer,
} from './TableDataSafetyLimitComposer';
import { TableUpdateFlow } from './TableUpdateFlow';
import { toUndoRedoStackAppendContext, UndoRedoStackService } from './UndoRedoStackService';

// A hard-coded id is safe here because it never leaves the aggregate/spec build path.
const BULK_UPDATE_SYNTHETIC_RECORD_ID = RecordId.create(`rec${'0'.repeat(16)}`)._unsafeUnwrap();
const EXPLICIT_UPDATE_MAX_BATCH_SIZE = 1000;

type BulkUpdateExecutionResult = {
  readonly updatedCount: number;
  readonly tableEvents: ReadonlyArray<IDomainEvent>;
  readonly extraEvents: ReadonlyArray<IDomainEvent>;
  readonly eventData: ReadonlyArray<RecordUpdateDTO>;
  readonly sideEffectUndoRedoPlan: RecordWriteUndoRedoPlan;
  readonly orderUndoCommands: ReadonlyArray<UndoRedoCommandLeafData>;
  readonly orderRedoCommands: ReadonlyArray<UndoRedoCommandLeafData>;
  readonly events: ReadonlyArray<IDomainEvent>;
  readonly pluginExecution: RecordWritePluginExecution;
  readonly records?: ReadonlyArray<TableRecord>;
  readonly fieldKeyMapping?: FieldKeyMapping;
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  /**
   * Set when a later selector page failed after earlier pages committed. The
   * committed pages still get their undo entry before the error is returned.
   */
  readonly partialFailure?: DomainError;
};

type BulkUpdateWriteResult = Omit<
  BulkUpdateExecutionResult,
  'pluginExecution' | 'events' | 'fieldKeyMapping' | 'partialFailure'
>;

export type ExplicitResolvedUpdate = {
  readonly recordId: RecordId;
  readonly fieldValues: RecordWriteFieldValues;
};

type PendingExplicitEventData = {
  readonly recordId: string;
  readonly changes: ReadonlyArray<RecordFieldChangeDTO>;
};

type PreparedWriteContext = {
  readonly tableForWrite: Table;
  readonly sideEffects: RecordWriteSideEffects;
  readonly tableUpdateResult?: TableUpdateResult;
  readonly tableEvents: ReadonlyArray<IDomainEvent>;
  readonly sideEffectUndoRedoPlan: RecordWriteUndoRedoPlan;
};

/**
 * Owned top-level response fields. The full TableRecord is materialized once
 * after storage/readback/decorator precedence has settled inside the transaction.
 */
type ResponseFields = Record<string, unknown>;

export interface IRecordBulkUpdateItem {
  readonly recordId: RecordId;
  readonly fieldValues: ReadonlyMap<string, unknown>;
}

export interface IRecordBulkUpdateInput {
  readonly table: Table;
  readonly fieldValues: ReadonlyMap<string, unknown>;
  readonly filter: RecordFilterNode | undefined;
  readonly recordIds: ReadonlyArray<RecordId> | undefined;
  readonly records: ReadonlyArray<IRecordBulkUpdateItem> | undefined;
  readonly typecast: boolean;
  readonly deferComputedUpdates?: boolean;
  readonly enqueueDeferredComputedUpdates?: boolean;
  readonly fieldKeyType: FieldKeyType;
  readonly order: RecordInsertOrder | undefined;
  readonly recordWritePluginRunnerOptions?: RecordWritePluginRunnerOptions;
}

type ExplicitUpdateSummary = {
  readonly recordCount: number;
  readonly recordsWithFieldChanges: number;
  readonly totalFieldAssignments: number;
  readonly uniqueFieldCount: number;
  readonly maxFieldsPerRecord: number;
};

export interface IRecordBulkUpdateResult {
  readonly updatedCount: number;
  readonly events: ReadonlyArray<IDomainEvent>;
  readonly records?: ReadonlyArray<TableRecord>;
  readonly fieldKeyMapping?: FieldKeyMapping;
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
}

/**
 * Explicit-record update executed inside a caller-owned transaction.
 *
 * The caller owns commit ordering, event publication and undo bookkeeping;
 * this variant therefore returns the commands instead of appending them.
 */
export interface IRecordBulkUpdateTransactionResult {
  readonly updatedCount: number;
  readonly events: ReadonlyArray<IDomainEvent>;
  readonly records: ReadonlyArray<TableRecord>;
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  /** Rows whose stored values actually changed (mutation applied by SQL). */
  readonly changedRecordIds: ReadonlyArray<RecordId>;
  readonly undoCommands: ReadonlyArray<UndoRedoCommandLeafData>;
  readonly redoCommands: ReadonlyArray<UndoRedoCommandLeafData>;
  readonly afterCommit: () => Promise<void>;
}

const emptyUndoRedoPlan = (): RecordWriteUndoRedoPlan => ({
  undoCommands: [],
  redoCommands: [],
});

const buildBulkUpdateDomainEvents = (
  table: Table,
  result: Pick<BulkUpdateWriteResult, 'tableEvents' | 'extraEvents' | 'eventData'>,
  orchestration?: IRecordsBatchUpdatedOrchestration
): IDomainEvent[] => {
  const events: IDomainEvent[] = [...result.tableEvents, ...result.extraEvents];
  if (result.eventData.length > 0) {
    events.push(
      RecordsBatchUpdated.create({
        tableId: table.id(),
        baseId: table.baseId(),
        updates: result.eventData,
        source: 'user',
        ...(orchestration ? { orchestration } : {}),
      })
    );
  }
  return events;
};

const toBulkUpdateWrite = <T extends BulkUpdateWriteResult>(
  table: Table,
  result: T,
  orchestration?: IRecordsBatchUpdatedOrchestration
) =>
  domainWrite.fromEvents(result, buildBulkUpdateDomainEvents(table, result, orchestration), {
    tables: [table],
  });

/**
 * Most matching record ids a filter update holds at once. One scan of the table
 * reads a window; its ids are then written a page at a time.
 */
const MATCHED_RECORD_ID_WINDOW_SIZE = 50_000;

/** Which page of a filter update to write. */
type SelectorPagePosition = {
  /** One id for every page of the same update. */
  readonly operationId: string;
  readonly index: number;
  /** Ids that matched when their window was read; the page rechecks the filter. */
  readonly recordIds: ReadonlyArray<string>;
  /** Whether ids matched after this page when its window was read. */
  readonly hasMore: boolean;
  /** Rows matched by the earlier pages of the same update. */
  readonly matchedBefore: number;
};

/** What a page found: its matched rows and whether more rows match after it. */
type SelectorPageFacts = {
  /** Rows matched by this page, including rows that already held the value. */
  readonly matchedCount: number;
  readonly hasMore: boolean;
};

type SelectorPageWrite = BulkUpdateWriteResult &
  SelectorPageFacts & {
    /** The table after this page, including typecast select options it added. */
    readonly tableAfterPage: Table;
  };

type CommittedSelectorPage = {
  readonly value: SelectorPageWrite;
  readonly events: ReadonlyArray<IDomainEvent>;
};

/**
 * Batch event metadata of one page of a filter update, as known when the page
 * commits. The total is open-ended: `totalRecordCount` counts the rows matched
 * so far, and `totalChunkCount` counts this page plus one more while rows still
 * match after it, so no page but the last has `chunkIndex === totalChunkCount - 1`.
 * A page that changes no row publishes no event, so an update that ends on such
 * a page has no event marking its last chunk. Every page carries the update's
 * operation id. An update that fits in one page reports none, like any single
 * update.
 */
const toSelectorPageOrchestration = (
  position: SelectorPagePosition,
  page: SelectorPageFacts
): IRecordsBatchUpdatedOrchestration | undefined =>
  position.index === 0 && !page.hasMore
    ? undefined
    : {
        operationId: position.operationId,
        groupId: position.operationId,
        totalRecordCount: position.matchedBefore + page.matchedCount,
        totalChunkCount: position.index + (page.hasMore ? 2 : 1),
        chunkIndex: position.index,
        scope: 'chunk',
      };

const mergeCommittedSelectorPages = (
  pages: ReadonlyArray<CommittedSelectorPage>,
  pluginExecution: RecordWritePluginExecution,
  partialFailure: DomainError | undefined
): BulkUpdateExecutionResult => ({
  updatedCount: pages.reduce((total, page) => total + page.value.updatedCount, 0),
  tableEvents: pages.flatMap((page) => page.value.tableEvents),
  extraEvents: [],
  eventData: pages.flatMap((page) => page.value.eventData),
  sideEffectUndoRedoPlan: {
    undoCommands: pages.flatMap((page) => page.value.sideEffectUndoRedoPlan.undoCommands),
    redoCommands: pages.flatMap((page) => page.value.sideEffectUndoRedoPlan.redoCommands),
  },
  orderUndoCommands: [],
  orderRedoCommands: [],
  recordActorsByRecord: new Map(
    pages.flatMap((page) => [...(page.value.recordActorsByRecord ?? [])])
  ),
  pluginExecution,
  events: pages.flatMap((page) => page.events),
  ...(partialFailure ? { partialFailure } : {}),
});

/**
 * Interprets a transaction body executed in the caller's transaction. Events stay
 * with the caller, which publishes one aggregate decision for the whole request.
 */
const runBoundExplicitUpdate = async <T>(
  body: Promise<Result<DomainWriteDecision<T>, DomainError>>
): Promise<
  Result<{ readonly value: T; readonly events: ReadonlyArray<IDomainEvent> }, DomainError>
> => {
  const decisionResult = await body;
  if (decisionResult.isErr()) return err(decisionResult.error);
  const decision = decisionResult.value;
  return ok({
    value: decision.value,
    events: decision.kind === 'changed' ? [...decision.events] : [],
  });
};

const buildUpdateRecordsUndoRedoCommand = (
  tableId: string,
  updates: ReadonlyArray<RecordUpdateDTO>,
  valueSelector: (change: RecordFieldChangeDTO) => unknown
): UndoRedoCommandLeafData =>
  createUndoRedoCommand('UpdateRecords', {
    tableId,
    fieldKeyType: 'id',
    typecast: false,
    records: updates.map((update) => ({
      id: update.recordId,
      fields: Object.fromEntries(
        update.changes.map((change) => [change.fieldId, valueSelector(change)])
      ),
    })),
  });

/**
 * Undo or redo commands for `updates`, at most `recordsPerCommand` records each. Each
 * command replays as its own write, bounded by the per-mutation record limit.
 */
const buildUpdateRecordsUndoRedoCommands = (
  tableId: string,
  updates: ReadonlyArray<RecordUpdateDTO>,
  valueSelector: (change: RecordFieldChangeDTO) => unknown,
  recordsPerCommand: number
): UndoRedoCommandLeafData[] => {
  const commands: UndoRedoCommandLeafData[] = [];
  for (let offset = 0; offset < updates.length; offset += recordsPerCommand) {
    commands.push(
      buildUpdateRecordsUndoRedoCommand(
        tableId,
        updates.slice(offset, offset + recordsPerCommand),
        valueSelector
      )
    );
  }
  return commands;
};

const summarizeExplicitUpdates = (
  updates: ReadonlyArray<Pick<ExplicitResolvedUpdate, 'fieldValues'>>
): ExplicitUpdateSummary => {
  const uniqueFieldIds = new Set<string>();
  let recordsWithFieldChanges = 0;
  let totalFieldAssignments = 0;
  let maxFieldsPerRecord = 0;

  for (const update of updates) {
    const fieldCount = update.fieldValues.size;
    if (fieldCount > 0) {
      recordsWithFieldChanges += 1;
    }
    totalFieldAssignments += fieldCount;
    maxFieldsPerRecord = Math.max(maxFieldsPerRecord, fieldCount);
    for (const fieldId of update.fieldValues.keys()) {
      uniqueFieldIds.add(fieldId);
    }
  }

  return {
    recordCount: updates.length,
    recordsWithFieldChanges,
    totalFieldAssignments,
    uniqueFieldCount: uniqueFieldIds.size,
    maxFieldsPerRecord,
  };
};

const traceRecordBulkUpdatePhase = async <T>(
  context: IExecutionContext,
  phase: string,
  attributes: SpanAttributes,
  callback: (span?: ISpan) => Promise<T> | T
): Promise<T> => {
  const tracer = context.tracer;
  if (!tracer) {
    return callback();
  }

  let span;
  try {
    span = tracer.startSpan(
      `teable.RecordBulkUpdateService.${phase}`,
      createTeableSpanAttributes('service', `RecordBulkUpdateService.${phase}`, {
        [TeableSpanAttributes.HANDLER]: 'RecordBulkUpdateService',
        ...attributes,
      })
    );
  } catch {
    return callback();
  }

  return tracer.withSpan(span, async () => {
    try {
      return await callback(span);
    } finally {
      span.end();
    }
  });
};

const GENERATE_UPDATE_BATCH_RECORD_TRACE_SAMPLE_LIMIT = 3;

const createHrTimer = (): (() => number) => {
  const start = Date.now();
  return () => Date.now() - start;
};

class BulkUpdateBatchTraceCollector {
  private readonly elapsedMs = createHrTimer();
  private readonly streamPhaseDurations = new Map<UpdateRecordsStreamTracePhase, number>();
  private readonly recordPhaseDurations = new Map<UpdateRecordTracePhase, number>();
  private readonly sampledRecords = new Set<number>();
  private recordCount = 0;
  private totalRecordFieldCount = 0;
  private maxRecordFieldCount = 0;

  constructor(
    private readonly tracer: ITracer | undefined,
    private readonly attributes: SpanAttributes
  ) {}

  traceStream: UpdateRecordsStreamTraceHook = <T>(
    event: UpdateRecordsStreamTraceEvent,
    callback: () => T
  ): T => {
    return this.traceSync(
      `teable.RecordBulkUpdateService.generateUpdateBatch.${event.phase}`,
      {
        ...this.attributes,
        'record.update.batchTracePhase': event.phase,
        'record.update.batchIndex': event.batchIndex,
        'record.update.batchSize': event.batchSize,
        'record.update.targetBatchSize': event.targetBatchSize,
        ...(event.recordIndex != null ? { 'record.update.recordIndex': event.recordIndex } : {}),
        ...(event.fieldCount != null ? { 'record.update.fieldCount': event.fieldCount } : {}),
      },
      this.shouldSampleStreamEvent(event),
      (durationMs) => {
        this.addDuration(this.streamPhaseDurations, event.phase, durationMs);
        if (event.phase === 'updateRecord') {
          this.recordCount += 1;
          this.totalRecordFieldCount += event.fieldCount ?? 0;
          this.maxRecordFieldCount = Math.max(this.maxRecordFieldCount, event.fieldCount ?? 0);
        }
      },
      callback
    );
  };

  traceRecord: UpdateRecordTraceHook = <T>(
    event: UpdateRecordTraceEvent,
    callback: () => Result<T, DomainError>
  ): Result<T, DomainError> => {
    return this.traceSync(
      `teable.RecordBulkUpdateService.generateUpdateBatch.updateRecord.${event.phase}`,
      {
        ...this.attributes,
        'record.update.recordTracePhase': event.phase,
        'record.update.fieldCount': event.fieldCount,
        ...(event.recordIndex != null ? { 'record.update.recordIndex': event.recordIndex } : {}),
        ...(event.editableFieldCount != null
          ? { 'record.update.editableFieldCount': event.editableFieldCount }
          : {}),
      },
      this.shouldSampleRecordEvent(event),
      (durationMs) => this.addDuration(this.recordPhaseDurations, event.phase, durationMs),
      callback
    );
  };

  flushToSpan(span: ISpan): void {
    const attrs: Record<string, number> = {
      'record.update.generateBatchTotalRecords': this.recordCount,
      'record.update.generateBatchTotalFieldAssignments': this.totalRecordFieldCount,
      'record.update.generateBatchMaxFieldsPerRecord': this.maxRecordFieldCount,
    };

    for (const [phase, durationMs] of this.streamPhaseDurations.entries()) {
      attrs[`record.update.generateBatch.stream.${phase}.ms`] = Number(durationMs.toFixed(3));
    }
    for (const [phase, durationMs] of this.recordPhaseDurations.entries()) {
      attrs[`record.update.generateBatch.record.${phase}.ms`] = Number(durationMs.toFixed(3));
    }
    span.setAttributes(attrs);
  }

  private traceSync<T>(
    spanName: string,
    attributes: SpanAttributes,
    shouldCreateSpan: boolean,
    onDone: (durationMs: number) => void,
    callback: () => T
  ): T {
    const startMs = this.elapsedMs();
    const span =
      shouldCreateSpan && this.tracer
        ? this.tryStartSpan(spanName, {
            ...attributes,
            'record.update.generateBatchElapsedMs': Number(startMs.toFixed(3)),
          })
        : undefined;

    try {
      return callback();
    } catch (error) {
      span?.recordError(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      const durationMs = this.elapsedMs() - startMs;
      onDone(durationMs);
      span?.setAttribute('record.update.phaseDurationMs', Number(durationMs.toFixed(3)));
      span?.end();
    }
  }

  private shouldSampleStreamEvent(event: UpdateRecordsStreamTraceEvent): boolean {
    if (event.phase === 'yieldBatch' || event.phase === 'yieldFinalBatch') {
      return true;
    }
    if (event.recordIndex == null) {
      return false;
    }
    return this.shouldSampleRecordIndex(event.recordIndex);
  }

  private shouldSampleRecordEvent(event: UpdateRecordTraceEvent): boolean {
    if (event.recordIndex == null) {
      return false;
    }
    return this.shouldSampleRecordIndex(event.recordIndex);
  }

  private shouldSampleRecordIndex(recordIndex: number): boolean {
    if (this.sampledRecords.has(recordIndex)) {
      return true;
    }
    if (this.sampledRecords.size >= GENERATE_UPDATE_BATCH_RECORD_TRACE_SAMPLE_LIMIT) {
      return false;
    }
    this.sampledRecords.add(recordIndex);
    return true;
  }

  private tryStartSpan(name: string, attributes: SpanAttributes): ISpan | undefined {
    try {
      return this.tracer?.startSpan(name, attributes);
    } catch {
      return undefined;
    }
  }

  private addDuration<T extends string>(durations: Map<T, number>, phase: T, durationMs: number) {
    durations.set(phase, (durations.get(phase) ?? 0) + durationMs);
  }
}

@injectable()
export class RecordBulkUpdateService {
  constructor(
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: ITableRecordRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: ITableRecordQueryRepository,
    @inject(v2CoreTokens.recordMutationSpecResolverService)
    private readonly recordMutationSpecResolver: RecordMutationSpecResolverService,
    @inject(v2CoreTokens.recordReorderService)
    private readonly recordReorderService: RecordReorderService,
    @inject(v2CoreTokens.recordWritePluginRunner)
    private readonly recordWritePluginRunner: RecordWritePluginRunner,
    @inject(v2CoreTokens.recordWriteSideEffectService)
    private readonly recordWriteSideEffectService: RecordWriteSideEffectService,
    @inject(v2CoreTokens.recordWriteUndoRedoPlanService)
    private readonly recordWriteUndoRedoPlanService: RecordWriteUndoRedoPlanService,
    @inject(v2CoreTokens.recordChangedValueDecoratorService)
    private readonly recordChangedValueDecoratorService: IRecordChangedValueDecoratorService,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow,
    @inject(v2CoreTokens.domainWriteTransaction)
    private readonly domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: IUnitOfWork,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.logger)
    private readonly logger: ILogger,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: IForeignTableLoaderService = new NullForeignTableLoaderService(),
    @inject(v2CoreTokens.conditionalRecordWriteConfig)
    private readonly conditionalRecordWriteConfig: IConditionalRecordWriteConfig = defaultConditionalRecordWriteConfig,
    @inject(v2CoreTokens.tableDataSafetyLimitComposer)
    private readonly tableDataSafetyLimitComposer: TableDataSafetyLimitComposer = createDefaultTableDataSafetyLimitComposer()
  ) {}

  async update(
    context: IExecutionContext,
    input: IRecordBulkUpdateInput
  ): Promise<Result<IRecordBulkUpdateResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const activeSpan = context.tracer?.getActiveSpan();
    activeSpan?.setAttributes({
      [TeableSpanAttributes.TABLE_ID]: input.table.id().toString(),
      'record.update.variant': input.records ? 'explicit' : 'selector',
      'record.update.typecast': input.typecast,
      'record.update.hasOrder': Boolean(input.order),
    });
    if (input.records) {
      const summary = summarizeExplicitUpdates(input.records);
      activeSpan?.setAttributes({
        'record.update.recordCount': summary.recordCount,
        'record.update.recordsWithFieldChanges': summary.recordsWithFieldChanges,
        'record.update.uniqueFieldCount': summary.uniqueFieldCount,
        'record.update.totalFieldAssignments': summary.totalFieldAssignments,
        'record.update.maxFieldsPerRecord': summary.maxFieldsPerRecord,
      });
    } else {
      activeSpan?.setAttributes({
        'record.update.selectorFieldCount': input.fieldValues.size,
        'record.update.selectorRecordIdCount': input.recordIds?.length ?? 0,
      });
    }

    return safeTry<IRecordBulkUpdateResult, DomainError>(async function* () {
      // A payload that cannot be recorded must not be built. Transaction-bound
      // callers still receive their commands from updateWithinTransaction.
      const shouldRecordUndo = Boolean(context.windowId) && !isUndoRedoReplay(context);
      // A filter update commits page by page and can change more rows than one write may, so it
      // is undone and redone in commands of at most a page and at most the records one write may
      // change. The limit is read before any page commits. Explicit records and a recordIds
      // selector commit in one transaction, so their undo and redo stay one command too.
      const recordsPerCommand =
        shouldRecordUndo && !input.records && input.filter !== undefined
          ? Math.min(
              service.conditionalRecordWriteConfig.batchSize,
              yield* await service.resolveMaxRecordsPerMutation(context)
            )
          : Number.POSITIVE_INFINITY;
      const executionResult = input.records
        ? yield* await service.executeExplicitRecordUpdates(context, input, input.records)
        : yield* await service.executeSelectorBulkUpdate(context, input);

      const tableIdText = input.table.id().toString();
      const updateUndoCommands = shouldRecordUndo
        ? buildUpdateRecordsUndoRedoCommands(
            tableIdText,
            executionResult.eventData,
            (change) => change.oldValue,
            recordsPerCommand
          )
        : [];
      const updateRedoCommands = shouldRecordUndo
        ? buildUpdateRecordsUndoRedoCommands(
            tableIdText,
            executionResult.eventData,
            (change) => change.newValue,
            recordsPerCommand
          )
        : [];

      if (
        shouldRecordUndo &&
        (updateUndoCommands.length > 0 ||
          executionResult.sideEffectUndoRedoPlan.undoCommands.length > 0 ||
          executionResult.sideEffectUndoRedoPlan.redoCommands.length > 0 ||
          executionResult.orderUndoCommands.length > 0 ||
          executionResult.orderRedoCommands.length > 0)
      ) {
        yield* await service.undoRedoStackService.appendEntry(
          toUndoRedoStackAppendContext(context),
          input.table.id(),
          {
            undoCommand: composeUndoRedoCommands([
              ...updateUndoCommands,
              ...executionResult.orderUndoCommands,
              ...executionResult.sideEffectUndoRedoPlan.undoCommands,
            ]),
            redoCommand: composeUndoRedoCommands([
              ...executionResult.sideEffectUndoRedoPlan.redoCommands,
              ...executionResult.orderRedoCommands,
              ...updateRedoCommands,
            ]),
          }
        );
      }

      await executionResult.pluginExecution.afterCommit();
      activeSpan?.setAttribute('record.update.updatedCount', executionResult.updatedCount);
      if (executionResult.partialFailure) {
        return err(executionResult.partialFailure);
      }
      return ok({
        updatedCount: executionResult.updatedCount,
        events: executionResult.events,
        recordActorsByRecord: executionResult.recordActorsByRecord,
        ...(executionResult.records ? { records: executionResult.records } : {}),
        ...(executionResult.fieldKeyMapping
          ? { fieldKeyMapping: executionResult.fieldKeyMapping }
          : {}),
      });
    });
  }

  /** Records one write may change in this context, as the record limit plugin enforces it. */
  private async resolveMaxRecordsPerMutation(
    context: IExecutionContext
  ): Promise<Result<number, DomainError>> {
    const config = await this.tableDataSafetyLimitComposer.compose(context);
    return config.map(
      (value) => resolveTableDataSafetyLimits(value).recordValues.maxRecordsPerMutation
    );
  }

  /**
   * Applies explicit per-record field updates inside the caller's transaction.
   *
   * Undo/redo commands and `afterCommit` are returned instead of appended so a
   * coordinating write (for example an upsert batch) can keep a single undo entry
   * and one event batch for the whole operation.
   */
  async updateWithinTransaction(
    context: IExecutionContext,
    input: IRecordBulkUpdateInput
  ): Promise<Result<IRecordBulkUpdateTransactionResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    if (!input.records) {
      return err(
        domainError.validation({
          code: 'record.update.explicit_records_required',
          message: 'updateWithinTransaction requires explicit record updates',
        })
      );
    }
    if (input.order) {
      return err(
        domainError.validation({
          code: 'record.update.order_not_supported',
          message: 'updateWithinTransaction does not support row-order changes',
        })
      );
    }
    if (!getUnitOfWorkTransaction(context, 'data')) {
      return err(
        domainError.infrastructure({
          code: 'domain_event.transaction_required',
          message: 'updateWithinTransaction requires an active data transaction',
        })
      );
    }

    const records = input.records;
    const executionResult = await service.executeExplicitRecordUpdates(context, input, records, {
      transactionBound: true,
    });
    if (executionResult.isErr()) {
      return err(executionResult.error);
    }

    const result = executionResult.value;
    const tableIdText = input.table.id().toString();
    const undoCommands: UndoRedoCommandLeafData[] =
      result.eventData.length > 0
        ? [
            buildUpdateRecordsUndoRedoCommand(
              tableIdText,
              result.eventData,
              (change) => change.oldValue
            ),
          ]
        : [];
    const redoCommands: UndoRedoCommandLeafData[] =
      result.eventData.length > 0
        ? [
            buildUpdateRecordsUndoRedoCommand(
              tableIdText,
              result.eventData,
              (change) => change.newValue
            ),
          ]
        : [];

    const changedRecordIds = Result.combine(
      result.eventData.map((update) => RecordId.forLookup(update.recordId))
    );
    if (changedRecordIds.isErr()) return err(changedRecordIds.error);

    return ok({
      updatedCount: result.updatedCount,
      events: result.events,
      records: result.records ?? [],
      recordActorsByRecord: result.recordActorsByRecord,
      changedRecordIds: changedRecordIds.value,
      undoCommands: [...undoCommands, ...result.sideEffectUndoRedoPlan.undoCommands],
      redoCommands: [...result.sideEffectUndoRedoPlan.redoCommands, ...redoCommands],
      afterCommit: async () => {
        await result.pluginExecution.afterCommit();
      },
    });
  }

  private async executeSelectorBulkUpdate(
    context: IExecutionContext,
    input: IRecordBulkUpdateInput
  ): Promise<Result<BulkUpdateExecutionResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<BulkUpdateExecutionResult, DomainError>(async function* () {
      const resolvedFields = yield* FieldKeyResolverService.resolveFieldKeys(
        input.table,
        Object.fromEntries(input.fieldValues),
        input.fieldKeyType
      );
      const resolvedFieldValues = new Map(Object.entries(resolvedFields));
      const pluginExecution = yield* await service.recordWritePluginRunner.prepare(
        {
          kind: RecordWriteOperationKind.updateMany,
          executionContext: context,
          table: input.table,
          payload: {
            variant: 'selector',
            fieldValues: resolvedFieldValues,
            filter: input.filter,
            fieldKeyType: input.fieldKeyType,
            typecast: input.typecast,
            recordIds: input.recordIds,
            recordCount: input.recordIds?.length,
          },
          isTransactionBound: false,
        },
        {
          runnerOptions: input.recordWritePluginRunnerOptions,
        }
      );
      yield* await pluginExecution.guard();
      const pluginRecordSpec = yield* pluginExecution.getRecordSpec();
      const selectorPreparation = yield* prepareBulkRecordSelector(
        input.table,
        { recordIds: input.recordIds, filter: input.filter },
        pluginRecordSpec
      );
      const filterSpec = selectorPreparation.scopedSpec;

      // An explicit recordIds selector keeps one transaction.
      if (input.filter === undefined) {
        const page = yield* await service.updateSelectorPage(context, input, {
          table: input.table,
          filterSpec,
          resolvedFieldValues,
          pluginExecution,
          position: undefined,
        });
        return ok(mergeCommittedSelectorPages([page], pluginExecution, undefined));
      }

      // A filter update reads the ids of its matches a window at a time, each
      // window in a short data transaction of its own and without locking the
      // rows, then commits them one page per transaction. A page looks its
      // rows up by id and rechecks the filter under the row lock, so its lock hold
      // stays small however large the table is, and a row changed to no longer
      // match since its window was read stays. A row that starts to match after
      // its window was read is left as it is. A failure stops the update; pages
      // already committed stay committed.
      const repository = service.tableRecordRepository;
      if (!repository.findMatchingRecordIds) {
        return err(
          domainError.notImplemented({
            code: 'record.bulk_update.matching_ids_not_supported',
            message: 'The record repository cannot read the ids a filter update matches',
          })
        );
      }
      const pageSize = service.conditionalRecordWriteConfig.batchSize;
      // Whole pages per window, so only the update's last page can be short.
      const windowSize = Math.ceil(MATCHED_RECORD_ID_WINDOW_SIZE / pageSize) * pageSize;
      const operationId = context.requestId ?? generateUuid();
      const pages: CommittedSelectorPage[] = [];
      let failure: DomainError | undefined;
      let table = input.table;
      let afterRecordId: string | undefined;
      let matchedBefore = 0;
      let index = 0;
      windows: for (;;) {
        const matching = await service.unitOfWork.withTransaction(
          context,
          (transactionContext) =>
            repository.findMatchingRecordIds!(transactionContext, table, filterSpec, {
              afterRecordId,
              limit: windowSize,
            }),
          { scope: 'data' }
        );
        if (matching.isErr()) {
          failure = matching.error;
          break;
        }
        const { recordIds, hasMore } = matching.value;
        // An update that matches nothing still writes one empty page, as any
        // update does, so its values are checked and its write plugins run.
        for (let offset = 0; offset < recordIds.length || pages.length === 0; offset += pageSize) {
          const pageResult = await service.updateSelectorPage(context, input, {
            table,
            filterSpec,
            resolvedFieldValues,
            pluginExecution,
            position: {
              operationId,
              index,
              recordIds: recordIds.slice(offset, offset + pageSize),
              hasMore: offset + pageSize < recordIds.length || hasMore,
              matchedBefore,
            },
          });
          if (pageResult.isErr()) {
            failure = pageResult.error;
            break windows;
          }
          const page = pageResult.value.value;
          pages.push(pageResult.value);
          table = page.tableAfterPage;
          matchedBefore += page.matchedCount;
          index += 1;
        }
        if (!hasMore) break;
        afterRecordId = recordIds.at(-1);
      }

      if (failure && pages.length === 0) return err(failure);
      const partialFailure =
        failure &&
        domainError.withDetails(failure, {
          updatedCount: pages.reduce((total, page) => total + page.value.updatedCount, 0),
        });
      return ok(mergeCommittedSelectorPages(pages, pluginExecution, partialFailure));
    });
  }

  /**
   * Writes one selector update page in its own transaction: the page's ids that
   * still match the filter, or every matched row when there is no position.
   */
  private async updateSelectorPage(
    context: IExecutionContext,
    input: IRecordBulkUpdateInput,
    page: {
      readonly table: Table;
      readonly filterSpec: BulkRecordConditionSpec;
      readonly resolvedFieldValues: RecordWriteFieldValues;
      readonly pluginExecution: RecordWritePluginExecution;
      readonly position: SelectorPagePosition | undefined;
    }
  ): Promise<Result<CommittedSelectorPage, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { table, filterSpec, resolvedFieldValues, pluginExecution, position } = page;

    return safeTry<CommittedSelectorPage, DomainError>(async function* () {
      let pageSpec = filterSpec;
      if (position) {
        // Ids read back from storage, legacy formats included.
        const recordIds: RecordId[] = [];
        for (const recordId of position.recordIds) {
          recordIds.push(yield* RecordId.forLookup(recordId));
        }
        pageSpec = new AndSpec<TableRecord, ITableRecordConditionSpecVisitor>(
          RecordByIdsSpec.create(recordIds),
          filterSpec
        );
      }
      const committed = yield* await service.domainWriteTransaction.execute(
        context,
        async (transactionContext) =>
          safeTry(async function* () {
            const preparedWrite = yield* await service.prepareTableForWrite(
              transactionContext,
              table,
              [resolvedFieldValues],
              input.typecast
            );
            const specBuildResult = yield* preparedWrite.tableForWrite.updateRecord(
              BULK_UPDATE_SYNTHETIC_RECORD_ID,
              resolvedFieldValues,
              {
                typecast: input.typecast,
              }
            );

            let mutateSpec = specBuildResult.mutateSpec;
            let updatedRecord = specBuildResult.record;
            if (!isUndoRedoReplay(transactionContext)) {
              const needsResolution =
                yield* service.recordMutationSpecResolver.needsResolution(mutateSpec);
              if (needsResolution) {
                mutateSpec = yield* await service.recordMutationSpecResolver.resolveAndReplace(
                  transactionContext,
                  preparedWrite.tableForWrite.id(),
                  mutateSpec
                );
                updatedRecord = yield* materializeRecordSpec({
                  id: updatedRecord.id(),
                  tableId: updatedRecord.tableId(),
                  spec: mutateSpec,
                  baseFields: updatedRecord.fields().entries(),
                });
              }
            }

            yield* await pluginExecution.beforePersist(transactionContext);
            const fillLinkTitleForeignTables = input.typecast
              ? yield* await service.foreignTableLoaderService.loadForLinkTitleFill(
                  transactionContext,
                  [mutateSpec]
                )
              : new Map();
            const mutationResult = yield* await service.tableRecordRepository.updateMany(
              transactionContext,
              preparedWrite.tableForWrite,
              pageSpec,
              mutateSpec,
              {
                deferComputedUpdates: input.deferComputedUpdates,
                enqueueDeferredComputedUpdates: input.enqueueDeferredComputedUpdates,
                ...(input.typecast ? { fillLinkTitles: true } : {}),
                ...(fillLinkTitleForeignTables.size > 0 ? { fillLinkTitleForeignTables } : {}),
                ...(position ? { boundedWrite: true } : {}),
              }
            );
            const pageInfo: SelectorPageFacts = {
              matchedCount: mutationResult.matchedCount ?? 0,
              hasMore: position?.hasMore ?? false,
            };
            const orchestration = position
              ? toSelectorPageOrchestration(position, pageInfo)
              : undefined;

            if (mutationResult.updatedRecordIds.length === 0) {
              return ok(
                toBulkUpdateWrite(table, {
                  updatedCount: 0,
                  tableEvents: [],
                  extraEvents: [],
                  eventData: [],
                  sideEffectUndoRedoPlan: emptyUndoRedoPlan(),
                  orderUndoCommands: [],
                  orderRedoCommands: [],
                  recordActorsByRecord: mutationResult.recordActorsByRecord,
                  ...pageInfo,
                  tableAfterPage: table,
                })
              );
            }

            const committedWrite = yield* await service.commitPreparedTableWrite(
              transactionContext,
              table,
              preparedWrite
            );

            const updatedFieldValues = new Map<string, unknown>();
            for (const entry of updatedRecord.fields().entries()) {
              updatedFieldValues.set(entry.fieldId.toString(), entry.value.toValue());
            }
            const computedFieldIds = new Set(
              table
                .getFields()
                .filter((field) => isOmittedComputedEventField(field))
                .map((field) => field.id().toString())
            );

            const eventData: RecordUpdateDTO[] = [];
            for (const record of mutationResult.updatedRecords) {
              const changes: RecordFieldChangeDTO[] = [];
              for (const [fieldId, newValue] of updatedFieldValues.entries()) {
                if (computedFieldIds.has(fieldId)) {
                  continue;
                }
                const persistedValue = record.changedFields?.has(fieldId)
                  ? record.changedFields.get(fieldId)
                  : newValue;
                if (areRecordFieldValuesEqual(record.oldFieldValues[fieldId], persistedValue)) {
                  continue;
                }
                changes.push({
                  fieldId,
                  oldValue: record.oldFieldValues[fieldId],
                  newValue: persistedValue,
                });
              }
              if (changes.length > 0) {
                eventData.push({
                  recordId: record.recordId.toString(),
                  oldVersion: record.oldVersion,
                  newVersion: record.newVersion,
                  changes,
                });
              }
            }

            return ok(
              toBulkUpdateWrite(
                table,
                {
                  updatedCount: mutationResult.totalUpdated,
                  tableEvents: committedWrite.tableEvents,
                  extraEvents: [],
                  eventData,
                  sideEffectUndoRedoPlan: committedWrite.sideEffectUndoRedoPlan,
                  orderUndoCommands: [],
                  orderRedoCommands: [],
                  recordActorsByRecord: mutationResult.recordActorsByRecord,
                  ...pageInfo,
                  tableAfterPage: committedWrite.tableForWrite,
                },
                orchestration
              )
            );
          })
      );
      return ok({ value: committed.value, events: committed.events });
    });
  }

  private async executeExplicitRecordUpdates(
    context: IExecutionContext,
    input: IRecordBulkUpdateInput,
    records: ReadonlyArray<IRecordBulkUpdateItem>,
    binding?: { readonly transactionBound: boolean }
  ): Promise<Result<BulkUpdateExecutionResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const explicitTraceAttributes: SpanAttributes = {
      [TeableSpanAttributes.TABLE_ID]: input.table.id().toString(),
      'record.update.variant': 'explicit',
      'record.update.inputRecordCount': records.length,
      'record.update.typecast': input.typecast,
      'record.update.hasOrder': Boolean(input.order),
    };

    return safeTry<BulkUpdateExecutionResult, DomainError>(async function* () {
      const resolvedUpdates = yield* await traceRecordBulkUpdatePhase(
        context,
        'resolveExplicitUpdates',
        explicitTraceAttributes,
        () => resolveBulkRecordUpdates(input.table, records, input.fieldKeyType)
      );
      const resolvedSummary = summarizeExplicitUpdates(resolvedUpdates);
      const resolvedTraceAttributes: SpanAttributes = {
        ...explicitTraceAttributes,
        'record.update.resolvedRecordCount': resolvedSummary.recordCount,
        'record.update.resolvedUniqueFieldCount': resolvedSummary.uniqueFieldCount,
        'record.update.resolvedTotalFieldAssignments': resolvedSummary.totalFieldAssignments,
        'record.update.resolvedMaxFieldsPerRecord': resolvedSummary.maxFieldsPerRecord,
      };
      const pluginExecution = yield* await traceRecordBulkUpdatePhase(
        context,
        'pluginPrepare',
        resolvedTraceAttributes,
        () =>
          service.recordWritePluginRunner.prepare(
            {
              kind: RecordWriteOperationKind.updateMany,
              executionContext: context,
              table: input.table,
              payload: {
                variant: 'explicit',
                recordUpdates: resolvedUpdates.map((update) => ({
                  recordId: update.recordId,
                  fieldValues: update.fieldValues,
                })),
                fieldKeyType: input.fieldKeyType,
                typecast: input.typecast,
                recordIds: resolvedUpdates.map((update) => update.recordId),
                recordCount: resolvedUpdates.length,
              },
              isTransactionBound: binding?.transactionBound ?? false,
            },
            {
              runnerOptions: input.recordWritePluginRunnerOptions,
            }
          )
      );
      yield* await traceRecordBulkUpdatePhase(context, 'pluginGuard', resolvedTraceAttributes, () =>
        pluginExecution.guard()
      );
      const pluginScope = yield* await traceRecordBulkUpdatePhase(
        context,
        'pluginGetRecordSpec',
        resolvedTraceAttributes,
        () => pluginExecution.getScope()
      );
      const activeSpan = context.tracer?.getActiveSpan();
      activeSpan?.setAttributes({
        'record.update.resolvedRecordCount': resolvedSummary.recordCount,
        'record.update.resolvedUniqueFieldCount': resolvedSummary.uniqueFieldCount,
        'record.update.resolvedTotalFieldAssignments': resolvedSummary.totalFieldAssignments,
      });

      const retainStoredUsers =
        context.config?.retainStoredUsersOnUpdate &&
        input.table
          .getFields()
          .some(
            (field) =>
              field.type().equals(FieldType.user()) &&
              !field.computed().toBoolean() &&
              resolvedUpdates.some(
                (update) => update.fieldValues.get(field.id().toString()) != null
              )
          );
      const requiresLockedScope = Boolean(
        retainStoredUsers ||
        pluginScope?.recordSpec ||
        (pluginScope?.resolveUpdateFieldIdsForRecord &&
          resolvedUpdates.some((update) => update.fieldValues.size > 0))
      );
      const prepareAuthorization = (readContext: IExecutionContext, lockForUpdate: boolean) =>
        safeTry<BulkRecordExplicitScope, DomainError>(async function* () {
          const loaded = yield* await traceRecordBulkUpdatePhase(
            readContext,
            'loadExplicitCurrentRecords',
            resolvedTraceAttributes,
            () =>
              loadBulkRecordExplicitScope(
                readContext,
                input.table,
                resolvedUpdates.map((update) => update.recordId),
                service.tableRecordQueryRepository,
                { includeOrders: Boolean(input.order), lockForUpdate }
              )
          );
          return await traceRecordBulkUpdatePhase(
            readContext,
            'filterAuthorizedExplicitUpdates',
            {
              ...resolvedTraceAttributes,
              'record.update.loadedCurrentRecordCount': loaded.records.length,
            },
            () =>
              prepareBulkRecordExplicitScope(
                input.table,
                resolvedUpdates,
                loaded,
                pluginScope?.recordSpec,
                pluginScope?.resolveUpdateFieldIdsForRecord
              )
          );
        });
      const emptyResult = (): BulkUpdateWriteResult => ({
        updatedCount: 0,
        tableEvents: [],
        extraEvents: [],
        eventData: [],
        sideEffectUndoRedoPlan: emptyUndoRedoPlan(),
        orderUndoCommands: [],
        orderRedoCommands: [],
        records: [],
        recordActorsByRecord: new Map(),
      });

      // Order-column preparation can require online DDL before acquiring row locks.
      const initialAuthorization = input.order
        ? yield* await prepareAuthorization(context, false)
        : undefined;
      if (initialAuthorization?.authorizedUpdates.length === 0) {
        return ok({ ...emptyResult(), pluginExecution, events: [] });
      }

      if (input.order && initialAuthorization) {
        yield* await service.recordReorderService.prepareOrders(
          context,
          input.table,
          input.order,
          initialAuthorization.authorizedUpdates.length
        );
      }

      const transactionBody = async (transactionContext: IExecutionContext) =>
        safeTry<DomainWriteDecision<BulkUpdateWriteResult>, DomainError>(async function* () {
          // Read actor snapshots in the write transaction and lock rows when authorization depends on them.
          const explicitAuthorization = yield* await prepareAuthorization(
            transactionContext,
            requiresLockedScope
          );
          const { authorizedUpdates, missingRecordIds, pluginFilteredRecordIds } =
            explicitAuthorization;
          if (missingRecordIds.length > 0 || pluginFilteredRecordIds.length > 0) {
            service.logger.debug('RecordBulkUpdateService.explicitUpdatesSkipped', {
              tableId: input.table.id().toString(),
              missingRecordIds: missingRecordIds.map((id) => id.toString()),
              pluginFilteredRecordIds: pluginFilteredRecordIds.map((id) => id.toString()),
            });
          }
          activeSpan?.setAttributes({
            'record.update.authorizedRecordCount': authorizedUpdates.length,
            'record.update.missingRecordCount': missingRecordIds.length,
            'record.update.pluginFilteredRecordCount': pluginFilteredRecordIds.length,
          });
          if (authorizedUpdates.length === 0) {
            return ok(toBulkUpdateWrite(input.table, emptyResult()));
          }

          let fieldUpdateTargets = authorizedUpdates.filter(
            (update) => update.fieldValues.size > 0
          );
          if (transactionContext.sharedUserPasteSkippedIds && fieldUpdateTargets.length) {
            const sharedRows =
              yield* await service.recordMutationSpecResolver.resolveSharedPasteRows(
                transactionContext,
                input.table.id(),
                fieldUpdateTargets.map(({ fieldValues }) => fieldValues)
              );
            fieldUpdateTargets = fieldUpdateTargets.flatMap((update, index) => {
              const fieldValues = sharedRows[index]!;
              return fieldValues.size ? [{ ...update, fieldValues }] : [];
            });
          }
          const transactionTraceAttributes: SpanAttributes = {
            ...resolvedTraceAttributes,
            'record.update.authorizedRecordCount': authorizedUpdates.length,
            'record.update.fieldUpdateTargetCount': fieldUpdateTargets.length,
            'record.update.missingRecordCount': missingRecordIds.length,
            'record.update.pluginFilteredRecordCount': pluginFilteredRecordIds.length,
          };
          const preparedWrite = yield* await traceRecordBulkUpdatePhase(
            transactionContext,
            'prepareTableForWrite',
            transactionTraceAttributes,
            () =>
              service.prepareTableForWrite(
                transactionContext,
                input.table,
                fieldUpdateTargets.map((update) => update.fieldValues),
                input.typecast
              )
          );

          yield* await traceRecordBulkUpdatePhase(
            transactionContext,
            'pluginBeforePersist',
            transactionTraceAttributes,
            () => pluginExecution.beforePersist(transactionContext)
          );

          const order = input.order;
          const reorderResult = order
            ? yield* await traceRecordBulkUpdatePhase(
                transactionContext,
                'reorderRecords',
                transactionTraceAttributes,
                () =>
                  service.recordReorderService.reorder(transactionContext, {
                    table: preparedWrite.tableForWrite,
                    recordIds: authorizedUpdates.map((update) => update.recordId),
                    currentRecords: authorizedUpdates.map((update) => update.currentRecord),
                    order,
                  })
              )
            : emptyRecordReorderResult();

          let updatedCount = reorderResult.updatedCount;
          const pendingEventData: PendingExplicitEventData[] = [];
          const eventData: RecordUpdateDTO[] = [];
          const recordActorsByRecord = new Map<string, RecordActorAttribution>(
            authorizedUpdates.map(({ currentRecord }) => [
              currentRecord.id,
              {
                createdByActorType: currentRecord.createdByActorType,
                createdByActorId: currentRecord.createdByActorId,
                lastModifiedByActorType: currentRecord.lastModifiedByActorType,
                lastModifiedByActorId: currentRecord.lastModifiedByActorId,
              },
            ])
          );
          for (const [recordId, actors] of reorderResult.recordActorsByRecord ?? []) {
            recordActorsByRecord.set(recordId, actors);
          }
          const responseFieldsByRecord = new Map<string, ResponseFields>();

          if (fieldUpdateTargets.length > 0) {
            const storedFieldsByRecord = retainStoredUsers
              ? new Map<string, TableRecordReadModel['fields']>()
              : undefined;
            if (storedFieldsByRecord) {
              for (const { currentRecord } of fieldUpdateTargets) {
                storedFieldsByRecord.set(currentRecord.id, currentRecord.fields);
              }
            }
            let currentBatchTraceCollector: BulkUpdateBatchTraceCollector | undefined;
            const updateBatches = yield* await traceRecordBulkUpdatePhase(
              transactionContext,
              'createUpdateRecordsStream',
              transactionTraceAttributes,
              () =>
                ok(
                  preparedWrite.tableForWrite.updateRecordsStream(
                    fieldUpdateTargets.map((update) => ({
                      recordId: update.recordId,
                      fieldValues: update.fieldValues,
                    })),
                    {
                      typecast: input.typecast,
                      maxBatchSize: EXPLICIT_UPDATE_MAX_BATCH_SIZE,
                      trace: (event, callback) =>
                        currentBatchTraceCollector
                          ? currentBatchTraceCollector.traceStream(event, callback)
                          : callback(),
                      traceRecord: (event, callback) =>
                        currentBatchTraceCollector
                          ? currentBatchTraceCollector.traceRecord(event, callback)
                          : callback(),
                    }
                  )
                )
            );

            const persistedBatches: Array<Result<UpdateManyStreamBatchInput, DomainError>> = [];
            const fillLinkTitleSpecs: ICellValueSpec[] = [];
            let resolvedIndex = 0;
            let maxBatchSize = 0;
            let batchIndex = 0;

            const updateBatchIterator = updateBatches[Symbol.iterator]();
            while (true) {
              const nextBatch = yield* await traceRecordBulkUpdatePhase(
                transactionContext,
                'generateUpdateBatch',
                {
                  ...transactionTraceAttributes,
                  'record.update.batchIndex': batchIndex,
                },
                (span) => {
                  currentBatchTraceCollector = new BulkUpdateBatchTraceCollector(
                    transactionContext.tracer,
                    {
                      ...transactionTraceAttributes,
                      'record.update.batchIndex': batchIndex,
                    }
                  );
                  try {
                    return ok(updateBatchIterator.next());
                  } finally {
                    if (span) {
                      currentBatchTraceCollector.flushToSpan(span);
                    }
                    currentBatchTraceCollector = undefined;
                  }
                }
              );
              if (nextBatch.done) {
                break;
              }
              const batchResult = nextBatch.value;
              if (batchResult.isErr()) {
                return err(batchResult.error);
              }

              const batchTraceAttributes: SpanAttributes = {
                ...transactionTraceAttributes,
                'record.update.batchIndex': batchIndex,
                'record.update.batchInputSize': batchResult.value.length,
              };
              const resolvedBatch = yield* await traceRecordBulkUpdatePhase(
                transactionContext,
                'resolveUpdateBatch',
                batchTraceAttributes,
                () =>
                  service.resolveUpdateBatch(
                    transactionContext,
                    preparedWrite.tableForWrite.id(),
                    batchResult.value,
                    storedFieldsByRecord
                  )
              );

              for (const updateResult of resolvedBatch) {
                fillLinkTitleSpecs.push(updateResult.mutateSpec);
              }

              persistedBatches.push(
                ok({
                  table: preparedWrite.tableForWrite,
                  updates: resolvedBatch,
                })
              );
              maxBatchSize = Math.max(maxBatchSize, resolvedBatch.length);

              yield* await traceRecordBulkUpdatePhase(
                transactionContext,
                'materializeResolvedBatch',
                {
                  ...batchTraceAttributes,
                  'record.update.resolvedBatchSize': resolvedBatch.length,
                },
                async () =>
                  safeTry<void, DomainError>(async function* () {
                    const pendingMaterialized: Array<{
                      recordId: RecordId;
                      changes: ReadonlyArray<RecordFieldChangeDTO>;
                      updatedFields: Map<string, unknown>;
                      currentFields: Record<string, unknown>;
                    }> = [];

                    for (const updateResult of resolvedBatch) {
                      const pending = fieldUpdateTargets[resolvedIndex];
                      if (!pending) {
                        return err(
                          domainError.unexpected({
                            code: 'record.update_many.event_mismatch',
                            message:
                              'Failed to map bulk record updates to resolved v2 batch results',
                          })
                        );
                      }

                      const changes = yield* service.buildRecordChangeCandidatesFromUpdateResult(
                        preparedWrite.tableForWrite,
                        pending.currentRecord,
                        updateResult
                      );
                      const updatedFields = new Map(
                        updateResult.record
                          .fields()
                          .entries()
                          .map((entry) => [entry.fieldId.toString(), entry.value.toValue()])
                      );
                      pendingMaterialized.push({
                        recordId: pending.recordId,
                        changes,
                        updatedFields,
                        currentFields: pending.currentRecord.fields,
                      });
                      resolvedIndex += 1;
                    }

                    for (const item of pendingMaterialized) {
                      const recordIdText = item.recordId.toString();
                      pendingEventData.push({
                        recordId: recordIdText,
                        changes: item.changes,
                      });
                      responseFieldsByRecord.set(recordIdText, {
                        ...Object.fromEntries(
                          Object.entries(item.currentFields).filter(
                            ([, value]) => value !== null && value !== undefined
                          )
                        ),
                        ...Object.fromEntries(item.updatedFields),
                      });
                    }

                    return ok(undefined);
                  })
              );
              batchIndex += 1;
            }

            const authorizedSummary = summarizeExplicitUpdates(authorizedUpdates);
            activeSpan?.setAttributes({
              'record.update.batchCount': persistedBatches.length,
              'record.update.maxBatchSize': maxBatchSize,
              'record.update.authorizedRecordsWithFieldChanges':
                authorizedSummary.recordsWithFieldChanges,
            });
            service.logger.info('RecordBulkUpdateService.explicitUpdatesPrepared', {
              tableId: input.table.id().toString(),
              recordCount: authorizedSummary.recordCount,
              recordsWithFieldChanges: authorizedSummary.recordsWithFieldChanges,
              uniqueFieldCount: authorizedSummary.uniqueFieldCount,
              totalFieldAssignments: authorizedSummary.totalFieldAssignments,
              batchCount: persistedBatches.length,
              maxBatchSize,
              typecast: input.typecast,
              hasOrder: Boolean(input.order),
            });

            if (resolvedIndex !== fieldUpdateTargets.length) {
              return err(
                domainError.unexpected({
                  code: 'record.update_many.count_mismatch',
                  message: 'Bulk record update results did not match the expected record count',
                })
              );
            }

            // ID-based links also need SQL-filled titles when typecast is off.
            // This follows updateOne: the collector loads only missing-title
            // foreign tables, and storage returns the final normalized values.
            const fillLinkTitleForeignTables = yield* await traceRecordBulkUpdatePhase(
              transactionContext,
              'loadForeignTablesForLinkTitleFill',
              {
                ...transactionTraceAttributes,
                'record.update.fillLinkTitleSpecCount': fillLinkTitleSpecs.length,
              },
              () =>
                service.foreignTableLoaderService.loadForLinkTitleFill(
                  transactionContext,
                  fillLinkTitleSpecs
                )
            );
            const persistResult = yield* await traceRecordBulkUpdatePhase(
              transactionContext,
              'updateManyStream',
              {
                ...transactionTraceAttributes,
                'record.update.batchCount': persistedBatches.length,
                'record.update.maxBatchSize': maxBatchSize,
                'record.update.fillLinkTitleForeignTableCount': fillLinkTitleForeignTables.size,
              },
              () =>
                service.tableRecordRepository.updateManyStream(
                  transactionContext,
                  preparedWrite.tableForWrite,
                  service.createSyncUpdateBatchesGenerator(persistedBatches),
                  {
                    deferComputedUpdates: input.deferComputedUpdates,
                    enqueueDeferredComputedUpdates: input.enqueueDeferredComputedUpdates,
                    ...(input.typecast || fillLinkTitleForeignTables.size > 0
                      ? { fillLinkTitles: true }
                      : {}),
                    ...(fillLinkTitleForeignTables.size > 0 ? { fillLinkTitleForeignTables } : {}),
                  }
                )
            );
            for (const [recordId, actors] of persistResult.recordActorsByRecord ?? []) {
              recordActorsByRecord.set(recordId, actors);
            }
            yield* await traceRecordBulkUpdatePhase(
              transactionContext,
              'buildPersistedEventData',
              {
                ...transactionTraceAttributes,
                'record.update.pendingEventCount': pendingEventData.length,
                'record.update.persistedRecordCount': persistResult.updatedRecords?.length ?? 0,
              },
              async () => {
                const persistedSnapshots = new Map(
                  (persistResult.updatedRecords ?? []).map((record) => [
                    record.recordId.toString(),
                    record,
                  ])
                );
                const computedFieldIds = new Set(
                  preparedWrite.tableForWrite
                    .getFields()
                    .filter((field) => isOmittedComputedEventField(field))
                    .map((field) => field.id().toString())
                );
                const lastModifiedSystemFieldIds = new Set(
                  preparedWrite.tableForWrite
                    .getFields()
                    .filter((field) => isLastModifiedSystemField(field))
                    .map((field) => field.id().toString())
                );
                const hasAttachmentResponseFields = preparedWrite.tableForWrite
                  .getFields()
                  .some((field) => field.type().equals(FieldType.attachment()));
                const persistedEventCandidates: Array<{
                  pendingEvent: PendingExplicitEventData;
                  snapshot: (typeof persistResult.updatedRecords)[number];
                  changes: ReadonlyArray<RecordFieldChangeDTO>;
                }> = [];
                const changedValuesByRecord = new Map<string, ReadonlyMap<string, unknown>>();
                const previousFieldsByRecord = new Map<string, Record<string, unknown>>();
                const readbackRecordIdTexts = new Set(
                  fieldUpdateTargets
                    .filter((target) => !persistedSnapshots.has(target.recordId.toString()))
                    .map((target) => target.recordId.toString())
                );
                for (const pendingEvent of pendingEventData) {
                  if (
                    hasAttachmentResponseFields ||
                    pendingEvent.changes.some((change) =>
                      lastModifiedSystemFieldIds.has(change.fieldId)
                    )
                  ) {
                    readbackRecordIdTexts.add(pendingEvent.recordId);
                  }
                }
                const readbackRecordIds = fieldUpdateTargets
                  .filter((target) => readbackRecordIdTexts.has(target.recordId.toString()))
                  .map((target) => target.recordId);
                const readbackCurrentRecords = new Map<string, TableRecordReadModel>();
                if (readbackRecordIds.length > 0) {
                  // Read through the same transaction: no-op responses and
                  // generated LastModified values both require after-images.
                  const readbackResult = await loadBulkRecordExplicitScope(
                    transactionContext,
                    preparedWrite.tableForWrite,
                    readbackRecordIds,
                    service.tableRecordQueryRepository
                  );
                  if (readbackResult.isErr()) return err(readbackResult.error);
                  for (const record of readbackResult.value.records) {
                    readbackCurrentRecords.set(record.id, record);
                  }
                }

                for (const pendingEvent of pendingEventData) {
                  const snapshot = persistedSnapshots.get(pendingEvent.recordId);
                  if (snapshot == null) {
                    const currentRecord = readbackCurrentRecords.get(pendingEvent.recordId);
                    if (!currentRecord) {
                      return err(
                        domainError.notFound({
                          code: 'record.not_found',
                          message: 'Record not found',
                          details: { recordId: pendingEvent.recordId },
                        })
                      );
                    }
                    // Explicit null is part of the v2 response contract, even
                    // when storage skips an unchanged/rejected typecast value.
                    const responseFieldEntries = Object.entries(currentRecord.fields).filter(
                      ([, value]) => value !== undefined
                    );
                    responseFieldsByRecord.set(
                      pendingEvent.recordId,
                      Object.fromEntries(responseFieldEntries)
                    );
                    // Response decoration uses only the authoritative readback,
                    // never the request or stale pre-read. It creates no event
                    // or undo candidate, and cannot infer a rename from stale A.
                    changedValuesByRecord.set(pendingEvent.recordId, new Map(responseFieldEntries));
                    previousFieldsByRecord.set(pendingEvent.recordId, currentRecord.fields);
                    continue;
                  }
                  const changedFields = snapshot.changedFields;
                  const updatedFields = responseFieldsByRecord.get(pendingEvent.recordId);
                  if (changedFields?.size && updatedFields) {
                    responseFieldsByRecord.set(pendingEvent.recordId, {
                      ...updatedFields,
                      ...Object.fromEntries(changedFields),
                    });
                  }
                  const responseReadback = readbackCurrentRecords.get(pendingEvent.recordId);
                  if (readbackRecordIdTexts.has(pendingEvent.recordId) && !responseReadback) {
                    return err(
                      domainError.notFound({
                        code: 'record.not_found',
                        message: 'Record not found',
                        details: { recordId: pendingEvent.recordId },
                      })
                    );
                  }
                  const responseValues = new Map<string, unknown>();
                  if (responseReadback) {
                    const responseFieldEntries = Object.entries(responseReadback.fields).filter(
                      ([, value]) => value !== undefined
                    );
                    responseFieldsByRecord.set(
                      pendingEvent.recordId,
                      Object.fromEntries(responseFieldEntries)
                    );
                    for (const [fieldId, value] of responseFieldEntries) {
                      responseValues.set(fieldId, value);
                    }
                  }

                  // Event gating compares storage-normalized mutation values,
                  // never response readback presentation (for example signed
                  // attachment URLs). Generated system fields are handled from
                  // authoritative readback in their dedicated branch below.
                  const candidateChanges = new Map(
                    pendingEvent.changes.map((change) => [change.fieldId, change])
                  );
                  for (const [fieldId, newValue] of changedFields ?? []) {
                    candidateChanges.set(fieldId, {
                      fieldId,
                      oldValue: snapshot.oldFieldValues[fieldId],
                      newValue,
                    });
                  }
                  const changes: RecordFieldChangeDTO[] = [];
                  const changedValues = responseValues;
                  for (const change of candidateChanges.values()) {
                    if (computedFieldIds.has(change.fieldId)) {
                      continue;
                    }
                    if (lastModifiedSystemFieldIds.has(change.fieldId)) {
                      const readbackRecord = readbackCurrentRecords.get(pendingEvent.recordId);
                      if (
                        !readbackRecord ||
                        !Object.hasOwn(readbackRecord.fields, change.fieldId)
                      ) {
                        return err(
                          domainError.infrastructure({
                            code: 'record.update_snapshot.missing',
                            message: 'Record repository returned an incomplete update after-image.',
                            details: {
                              tableId: input.table.id().toString(),
                              recordId: pendingEvent.recordId,
                              fieldId: change.fieldId,
                              reason: 'incomplete',
                            },
                          })
                        );
                      }
                      const hasCapturedOldValue = Object.hasOwn(
                        snapshot.oldFieldValues,
                        change.fieldId
                      );
                      if (!hasCapturedOldValue) {
                        return err(
                          domainError.infrastructure({
                            code: 'record.update_snapshot.missing',
                            message:
                              'Record repository returned an incomplete update before-image.',
                            details: {
                              tableId: input.table.id().toString(),
                              recordId: pendingEvent.recordId,
                              fieldId: change.fieldId,
                              reason: 'incomplete',
                            },
                          })
                        );
                      }
                      const oldValue = snapshot.oldFieldValues[change.fieldId];
                      const newValue = readbackRecord.fields[change.fieldId];
                      if (areRecordFieldValuesEqual(oldValue, newValue)) {
                        continue;
                      }
                      changes.push({ ...change, oldValue, newValue });
                      changedValues.set(change.fieldId, newValue);
                      continue;
                    }
                    if (!Object.hasOwn(snapshot.oldFieldValues, change.fieldId)) {
                      return err(
                        domainError.infrastructure({
                          code: 'record.update_snapshot.missing',
                          message: 'Record repository returned an incomplete update before-image.',
                          details: {
                            tableId: input.table.id().toString(),
                            recordId: pendingEvent.recordId,
                            fieldId: change.fieldId,
                            reason: 'incomplete',
                          },
                        })
                      );
                    }
                    const oldValue = snapshot.oldFieldValues[change.fieldId];
                    if (areRecordFieldValuesEqual(oldValue, change.newValue)) {
                      continue;
                    }
                    changes.push({ ...change, oldValue });
                    changedValues.set(change.fieldId, change.newValue);
                  }
                  changedValuesByRecord.set(pendingEvent.recordId, changedValues);
                  previousFieldsByRecord.set(pendingEvent.recordId, {
                    ...responseReadback?.fields,
                    ...snapshot.oldFieldValues,
                  });
                  if (changes.length > 0) {
                    persistedEventCandidates.push({ pendingEvent, snapshot, changes });
                  }
                }

                // Response presentation includes unchanged attachments; event
                // changes remain independently value-gated above. Keeping
                // decoration inside the transaction rolls persistence back on
                // permission or signing failures.
                const decoratedValuesResult =
                  await service.recordChangedValueDecoratorService.decorateChangedFieldsByRecord(
                    preparedWrite.tableForWrite,
                    changedValuesByRecord,
                    previousFieldsByRecord
                  );
                if (decoratedValuesResult.isErr()) return err(decoratedValuesResult.error);
                const decoratedValuesByRecord = decoratedValuesResult.value;
                for (const [recordId, decoratedValues] of decoratedValuesByRecord ?? []) {
                  const updatedFields = responseFieldsByRecord.get(recordId);
                  if (!decoratedValues.size || !updatedFields) {
                    continue;
                  }
                  responseFieldsByRecord.set(recordId, {
                    ...updatedFields,
                    ...Object.fromEntries(decoratedValues),
                  });
                }
                for (const { pendingEvent, snapshot, changes } of persistedEventCandidates) {
                  const decoratedValues = decoratedValuesByRecord?.get(pendingEvent.recordId);
                  const decoratedChanges = changes.map((change) => ({
                    ...change,
                    newValue: decoratedValues?.has(change.fieldId)
                      ? decoratedValues.get(change.fieldId)
                      : change.newValue,
                  }));
                  eventData.push({
                    recordId: pendingEvent.recordId,
                    oldVersion: snapshot.oldVersion,
                    newVersion: snapshot.newVersion,
                    changes: decoratedChanges,
                  });
                }
                return ok(undefined);
              }
            );
            // Reorder and field updates can target the same rows; max keeps row count semantics stable.
            updatedCount = Math.max(updatedCount, persistResult.totalUpdated);
          }

          const committedWrite =
            updatedCount > 0
              ? yield* await traceRecordBulkUpdatePhase(
                  transactionContext,
                  'commitPreparedTableWrite',
                  {
                    ...transactionTraceAttributes,
                    'record.update.updatedCount': updatedCount,
                    'record.update.sideEffectCount': preparedWrite.sideEffects.length,
                  },
                  () =>
                    service.commitPreparedTableWrite(transactionContext, input.table, preparedWrite)
                )
              : preparedWrite;

          const materializedRecords: TableRecord[] = [];
          yield* await traceRecordBulkUpdatePhase(
            transactionContext,
            'materializeResultRecords',
            {
              ...transactionTraceAttributes,
              'record.update.responseFieldsByRecordSize': responseFieldsByRecord.size,
            },
            async () =>
              safeTry<void, DomainError>(async function* () {
                for (const update of authorizedUpdates) {
                  const recordId = update.recordId.toString();
                  const responseFields = responseFieldsByRecord.get(recordId);
                  if (responseFields) {
                    const updatedRecord = yield* TableRecord.fromRawFieldValues({
                      id: recordId,
                      tableId: input.table.id(),
                      fields: responseFields,
                    });
                    materializedRecords.push(updatedRecord);
                    continue;
                  }

                  const currentRecordEntity = yield* TableRecord.fromRawFieldValues({
                    id: update.currentRecord.id,
                    tableId: input.table.id(),
                    fields: Object.fromEntries(
                      Object.entries(update.currentRecord.fields).filter(
                        ([, value]) => value !== null && value !== undefined
                      )
                    ),
                  });
                  materializedRecords.push(currentRecordEntity);
                }
                return ok(undefined);
              })
          );

          return ok(
            toBulkUpdateWrite(input.table, {
              updatedCount,
              tableEvents: committedWrite.tableEvents,
              extraEvents: reorderResult.events,
              eventData,
              sideEffectUndoRedoPlan: committedWrite.sideEffectUndoRedoPlan,
              orderUndoCommands: reorderResult.undoCommands,
              orderRedoCommands: reorderResult.redoCommands,
              records: materializedRecords,
              recordActorsByRecord,
            })
          );
        });

      const committed = binding?.transactionBound
        ? yield* await runBoundExplicitUpdate(transactionBody(context))
        : yield* await service.domainWriteTransaction.execute(context, transactionBody);

      const fieldKeyMapping =
        input.fieldKeyType === 'id'
          ? undefined
          : new Map(
              input.table
                .getFields()
                .map((field) => [
                  field.id().toString(),
                  FieldKeyResolverService.getFieldKey(field, input.fieldKeyType),
                ])
            );
      return ok({ ...committed.value, pluginExecution, fieldKeyMapping, events: committed.events });
    });
  }

  /** Prepare legacy order-column storage before the schema lease; recalculate values at write time. */
  prepareOrderStorage(
    context: IExecutionContext,
    table: Table,
    order: RecordInsertOrder
  ): Promise<Result<ReadonlyArray<number>, DomainError>> {
    return this.recordReorderService.prepareOrders(context, table, order, 1);
  }

  /**
   * Lease-selection probe for the command layer: would this bulk input add
   * select options, i.e. write table metadata? `typecast` alone never does.
   *
   * Input is probed before the write path narrows it (plugin filtering, missing
   * records, or a selector that matches no records), so a new option that would
   * not be persisted still reports `true`. That only widens the lease, never
   * weakens it. Errors are conservative: preparing the full superset can fail on
   * a record or legacy option the write path later filters out, while the
   * authorized subset still adds an option. Reporting `true` there keeps that
   * subset exclusive instead of letting it mutate metadata under a shared lease.
   */
  planCoordination(
    context: IExecutionContext,
    input: Pick<
      IRecordBulkUpdateInput,
      'table' | 'fieldValues' | 'records' | 'typecast' | 'fieldKeyType'
    > & { hasOrder: boolean }
  ): RecordWriteCoordinationPlan {
    const initialPlan = preLeasePlan(input);
    if (initialPlan.mode === 'none' || !input.typecast) return initialPlan;

    const recordFieldValues: Result<
      ReadonlyArray<ReadonlyMap<string, unknown>>,
      DomainError
    > = input.records
      ? resolveBulkRecordUpdates(input.table, input.records, input.fieldKeyType).map((updates) =>
          updates.map((update) => update.fieldValues)
        )
      : FieldKeyResolverService.resolveFieldKeys(
          input.table,
          Object.fromEntries(input.fieldValues),
          input.fieldKeyType
        ).map((resolved) => [new Map<string, unknown>(Object.entries(resolved))]);

    // Any unresolved input may still hide an authorized option write.
    if (recordFieldValues.isErr()) return exclusiveRecordWritePlan;

    const probe = this.recordWriteSideEffectService.wouldUpdateTableMetadata(
      context,
      input.table,
      recordFieldValues.value,
      true
    );
    return probe.isErr() || probe.value ? exclusiveRecordWritePlan : sharedRecordWritePlan;
  }

  private async prepareTableForWrite(
    context: IExecutionContext,
    table: Table,
    recordFieldValues: ReadonlyArray<RecordWriteFieldValues>,
    typecast: boolean
  ): Promise<Result<PreparedWriteContext, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<PreparedWriteContext, DomainError>(async function* () {
      if (recordFieldValues.length === 0) {
        return ok({
          tableForWrite: table,
          sideEffects: [],
          tableUpdateResult: undefined,
          tableEvents: [],
          sideEffectUndoRedoPlan: emptyUndoRedoPlan(),
        });
      }

      const sideEffectResult = yield* service.recordWriteSideEffectService.execute(
        context,
        table,
        recordFieldValues,
        typecast
      );

      const tableEvents: ReadonlyArray<IDomainEvent> = [];

      return ok({
        tableForWrite: sideEffectResult.table,
        sideEffects: sideEffectResult.effects,
        tableUpdateResult: sideEffectResult.updateResult,
        tableEvents,
        sideEffectUndoRedoPlan: emptyUndoRedoPlan(),
      });
    });
  }

  private async commitPreparedTableWrite(
    context: IExecutionContext,
    originalTable: Table,
    preparedWrite: PreparedWriteContext
  ): Promise<Result<PreparedWriteContext, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<PreparedWriteContext, DomainError>(async function* () {
      if (!preparedWrite.tableUpdateResult || preparedWrite.sideEffects.length === 0) {
        return ok(preparedWrite);
      }
      const tableUpdateResult = preparedWrite.tableUpdateResult;

      const tableFlowResult = yield* await service.tableUpdateFlow.execute(
        context,
        { table: originalTable },
        () => ok(tableUpdateResult),
        { publishEvents: false }
      );
      const sideEffectUndoRedoPlan =
        yield* await service.recordWriteUndoRedoPlanService.captureSelectOptionSideEffects(
          context,
          originalTable,
          preparedWrite.tableForWrite,
          preparedWrite.sideEffects
        );

      return ok({
        ...preparedWrite,
        tableForWrite: tableFlowResult.table,
        tableEvents: tableFlowResult.events,
        sideEffectUndoRedoPlan,
      });
    });
  }

  private async resolveUpdateBatch(
    context: IExecutionContext,
    tableId: TableId,
    batch: ReadonlyArray<RecordUpdateResult>,
    storedFieldsByRecord?: ReadonlyMap<string, Readonly<Record<string, unknown>>>
  ): Promise<Result<ReadonlyArray<RecordUpdateResult>, DomainError>> {
    // Explicit undo/redo batches contain server-persisted snapshots. Keep them verbatim so
    // historical users remain restorable after collaborator revocation or account deletion.
    // Public UpdateRecords calls never receive the replay context created by the stack service.
    if (isUndoRedoReplay(context)) {
      return ok(batch);
    }

    const resolveManyResult = await this.recordMutationSpecResolver.resolveAndReplaceMany(
      context,
      tableId,
      batch.map((updateResult) => updateResult.mutateSpec),
      storedFieldsByRecord &&
        ((index) => storedFieldsByRecord.get(batch[index]!.record.id().toString()))
    );
    if (resolveManyResult.isErr()) {
      return err(resolveManyResult.error);
    }

    const resolvedBatch: RecordUpdateResult[] = [];
    for (let index = 0; index < batch.length; index++) {
      const updateResult = batch[index]!;
      const mutateSpec = resolveManyResult.value[index] ?? updateResult.mutateSpec;
      // The original spec already produced this local record before resolution.
      if (mutateSpec === updateResult.mutateSpec) {
        resolvedBatch.push(updateResult);
        continue;
      }
      const mutateResult = materializeRecordSpec({
        id: updateResult.record.id(),
        tableId: updateResult.record.tableId(),
        spec: mutateSpec,
        baseFields: updateResult.record.fields().entries(),
      });
      if (mutateResult.isErr()) {
        return err(mutateResult.error);
      }
      resolvedBatch.push(
        RecordUpdateResult.create(
          mutateResult.value,
          mutateSpec,
          updateResult.fieldKeyMapping,
          updateResult.events
        )
      );
    }

    return ok(resolvedBatch);
  }

  private buildRecordChangeCandidatesFromUpdateResult(
    table: Table,
    currentRecord: TableRecordReadModel,
    updateResult: RecordUpdateResult
  ): Result<ReadonlyArray<RecordFieldChangeDTO>, DomainError> {
    const changes: RecordFieldChangeDTO[] = [];
    const computedFieldIds = new Set(
      table
        .getFields()
        .filter((field) => isOmittedComputedEventField(field))
        .map((field) => field.id().toString())
    );
    const requestedLastModifiedFieldIds = new Set(
      table
        .getFields()
        .filter((field) => isLastModifiedSystemField(field))
        .map((field) => field.id().toString())
    );
    const mutationFieldIds = new Set<string>();

    // The mapping mirrors every recognized request key, including ignored
    // read-only system fields. The mutated record contains only fields that
    // the domain mutation spec actually writes.
    for (const entry of updateResult.record.fields().entries()) {
      const fieldId = entry.fieldId.toString();
      mutationFieldIds.add(fieldId);
      if (computedFieldIds.has(fieldId)) {
        continue;
      }

      changes.push({
        fieldId,
        oldValue: currentRecord.fields[fieldId],
        newValue: entry.value.toValue(),
      });
    }
    // Preserve the established event contract for explicitly submitted
    // LastModified fields. Their authoritative values are substituted from
    // SQL evidence/readback after persistence; the submitted spoof is ignored.
    for (const [fieldId] of updateResult.fieldKeyMapping) {
      if (!requestedLastModifiedFieldIds.has(fieldId) || mutationFieldIds.has(fieldId)) {
        continue;
      }
      changes.push({
        fieldId,
        oldValue: currentRecord.fields[fieldId],
        newValue: currentRecord.fields[fieldId],
      });
    }

    // Only the repository's before-image can decide whether these assignments
    // changed storage; the pre-read is still used to gate value decoration.
    return ok(changes);
  }

  private createSyncUpdateBatchesGenerator(
    batches: ReadonlyArray<Result<UpdateManyStreamBatchInput, DomainError>>
  ): Generator<Result<UpdateManyStreamBatchInput, DomainError>> {
    return (function* () {
      for (const batch of batches) {
        yield batch;
      }
    })();
  }
}
