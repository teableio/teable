import { inject, injectable } from '@teable/v2-di';
import { err, ok, Result } from 'neverthrow';

import { buildDeletedRecordSnapshot } from '../../commands/shared/buildDeletedRecordSnapshot';
import { persistDeletedTrashMarkers } from '../../commands/shared/persistDeletedTrashMarkers';
import { ensureRecordIdsWithinScope } from '../../commands/shared/recordWriteScope';
import { domainError, isNotFoundError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { generateUuid } from '../../domain/shared/IdGenerator';
import { OffsetPagination } from '../../domain/shared/pagination/OffsetPagination';
import { PageLimit } from '../../domain/shared/pagination/PageLimit';
import { PageOffset } from '../../domain/shared/pagination/PageOffset';
import { AndSpec } from '../../domain/shared/specification/AndSpec';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import {
  RecordsDeleted,
  type IDeletedRecordSnapshot,
  type IRecordsDeletedOrchestration,
} from '../../domain/table/events/RecordsDeleted';
import type { FieldId } from '../../domain/table/fields/FieldId';
import { RecordId } from '../../domain/table/records/RecordId';
import type { ITableRecordConditionSpecVisitor } from '../../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import { TableRecord } from '../../domain/table/records/TableRecord';
import type { Table } from '../../domain/table/Table';
import { domainWrite, type IDomainWriteTransaction } from '../../ports/DomainWriteTransaction';
import type {
  ExecutionContextBackgroundTask,
  IExecutionContext,
} from '../../ports/ExecutionContext';
import { RecordWriteOperationKind } from '../../ports/RecordWritePlugin';
import type { ITableRecordQueryRepository } from '../../ports/TableRecordQueryRepository';
import type { DeleteManyResult, ITableRecordRepository } from '../../ports/TableRecordRepository';
import type { ITableSchemaCoordination } from '../../ports/TableSchemaCoordination';
import { v2CoreTokens } from '../../ports/tokens';
import type { SpanAttributes } from '../../ports/Tracer';
import { TraceSpan } from '../../ports/TraceSpan';
import type { UndoEntryGroupInput } from '../../ports/UndoRedoStore';
import type { RecordFilter } from '../../queries/RecordFilterDto';
import {
  defaultConditionalRecordWriteConfig,
  type IConditionalRecordWriteConfig,
} from './ConditionalRecordWriteConfig';
import {
  collectSelfReferentialLinkFieldIds,
  computeNextAdaptiveChunkSize,
  drainBackgroundTasks,
  prepareDeleteChunkFromRecords,
  RecordIdBatchCursor,
  resolveInitialAdaptiveBatchSize,
  type DeletePersistOutcome,
  type DeletePluginOrchestration,
  type PreparedDeleteChunk,
  type SelfLinkSnapshotPatch,
} from './recordDeleteBatches';
import { requireStoredRecordSnapshots } from './RecordMutationSnapshotContract';
import type { RecordWritePluginExecution } from './RecordWritePluginRunner';
import { RecordWritePluginRunner } from './RecordWritePluginRunner';
import { TableQueryService } from './TableQueryService';
import { toUndoRedoStackAppendContext, UndoRedoStackService } from './UndoRedoStackService';

const MATCHED_RECORD_ID_PAGE_SIZE = 5_000;
const SELF_LINK_PREFETCH_BATCH_SIZE = 2_000;

/** Records to delete in one transaction, with the snapshots read before it. */
export type RecordDeleteBatch = {
  readonly table: Table;
  readonly recordIds: ReadonlyArray<RecordId>;
  readonly recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>;
};

export type RecordDeleteBatchOptions = {
  /**
   * Re-evaluated under the batch's row lock: a target that no longer satisfies
   * it stays, and only the rows actually deleted are reported.
   */
  readonly recheckSpec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;
  /** Fail on a long row-lock wait or statement instead of waiting (adapter bounds). */
  readonly boundedWrite?: boolean;
};

export interface IRecordBulkDeleteResult {
  readonly deletedRecordIds: ReadonlyArray<string>;
  /** The events of every committed batch, already published per batch. */
  readonly events: ReadonlyArray<IDomainEvent>;
}

/**
 * Deletes records in batches of separate transactions, the counterpart of
 * `RecordBulkUpdateService`. It runs the batched conditional delete end to end
 * and provides the per-batch steps (plugin preparation, the batch transaction,
 * undo entries) that the range delete stream composes with its own iteration.
 */
@injectable()
export class RecordBulkDeleteService {
  constructor(
    @inject(v2CoreTokens.recordWritePluginRunner)
    private readonly recordWritePluginRunner: RecordWritePluginRunner,
    @inject(v2CoreTokens.tableRecordRepository)
    private readonly tableRecordRepository: ITableRecordRepository,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: ITableRecordQueryRepository,
    @inject(v2CoreTokens.undoRedoService)
    private readonly undoRedoStackService: UndoRedoStackService,
    @inject(v2CoreTokens.domainWriteTransaction)
    private readonly domainWriteTransaction: IDomainWriteTransaction,
    @inject(v2CoreTokens.tableSchemaCoordination)
    private readonly tableSchemaCoordination: ITableSchemaCoordination,
    @inject(v2CoreTokens.tableQueryService)
    private readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.conditionalRecordWriteConfig)
    private readonly conditionalRecordWriteConfig: IConditionalRecordWriteConfig = defaultConditionalRecordWriteConfig
  ) {}

  /** Rows a conditional delete deletes per transaction. */
  get conditionalBatchSize(): number {
    return this.conditionalRecordWriteConfig.batchSize;
  }

  /**
   * Ids of the records matching a conditional delete, read before any row is
   * deleted. Keyset pages over the default auto-number order neither skip nor
   * repeat rows when rows change between pages; offset pages (the fallback) can
   * repeat one, so ids are deduplicated.
   */
  @TraceSpan()
  async collectMatchingRecordIds(
    context: IExecutionContext,
    table: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
  ): Promise<Result<ReadonlyArray<RecordId>, DomainError>> {
    const recordIds: RecordId[] = [];
    const seen = new Set<string>();
    const limit = PageLimit.create(MATCHED_RECORD_ID_PAGE_SIZE);
    if (limit.isErr()) return err(limit.error);
    let cursor: string | undefined;
    for (let offset = 0; ; offset += MATCHED_RECORD_ID_PAGE_SIZE) {
      const pageOffset = PageOffset.create(offset);
      if (pageOffset.isErr()) return err(pageOffset.error);
      // Not idsOnly: the auto-number cursor needs the system columns of each row.
      const page = await this.tableRecordQueryRepository.find(context, table, spec, {
        mode: 'stored',
        pagination: OffsetPagination.create(limit.value, pageOffset.value),
        ...(cursor ? { cursor } : {}),
        includeTotal: false,
        projectionFieldIds: [],
      });
      if (page.isErr()) return err(page.error);
      cursor = page.value.nextCursor;
      for (const record of page.value.records) {
        if (seen.has(record.id)) continue;
        seen.add(record.id);
        const recordId = RecordId.forLookup(record.id);
        if (recordId.isErr()) return err(recordId.error);
        recordIds.push(recordId.value);
      }
      if (page.value.hasMore === false || page.value.records.length < MATCHED_RECORD_ID_PAGE_SIZE) {
        return ok(recordIds);
      }
    }
  }

  /**
   * Deletes the matched records of a conditional delete in batches of at most
   * `conditionalBatchSize` rows, each in its own bounded transaction, so a batch
   * holds its row locks only briefly. Each batch re-evaluates `recheckSpec`
   * (the condition and write scope) under its row lock, so a row changed to no
   * longer match since the ids were read stays. The first failure stops the
   * delete; batches already committed stay deleted and the error details carry
   * their `deletedCount`.
   */
  @TraceSpan()
  async deleteMatchingRecordsInBatches(
    context: IExecutionContext,
    input: {
      readonly table: Table;
      readonly recordIds: ReadonlyArray<RecordId>;
      /** Operation-level execution the caller prepared and guarded. */
      readonly pluginExecution: RecordWritePluginExecution;
      readonly recheckSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;
    }
  ): Promise<Result<IRecordBulkDeleteResult, DomainError>> {
    const { recordIds, recheckSpec } = input;
    let table = input.table;
    const maxBatchSize = this.conditionalBatchSize;
    const totalCount = recordIds.length;
    const operationId = context.requestId ?? generateUuid();
    const undoGroup = { groupId: operationId, attempted: false };
    const deletedRecordIds: string[] = [];
    const events: IDomainEvent[] = [];
    const stop = (error: DomainError) =>
      err(domainError.withDetails(error, { deletedCount: deletedRecordIds.length }));

    let batchSize = resolveInitialAdaptiveBatchSize(
      table,
      Math.min(totalCount, maxBatchSize),
      totalCount,
      undefined
    );
    const selfLinkFieldIds = collectSelfReferentialLinkFieldIds(table);
    let selfLinkFieldsById: ReadonlyMap<string, Readonly<Record<string, unknown>>> | undefined;
    if (selfLinkFieldIds.length > 0 && totalCount > batchSize) {
      const selfLinks = await this.loadSelfLinkValues(context, table, recordIds, selfLinkFieldIds);
      if (selfLinks.isErr()) return stop(selfLinks.error);
      selfLinkFieldsById = selfLinks.value;
    }
    const selfLinkPatch: SelfLinkSnapshotPatch | undefined = selfLinkFieldsById?.size
      ? { fieldIds: selfLinkFieldIds, byRecordId: selfLinkFieldsById }
      : undefined;
    const cursor = RecordIdBatchCursor.create(table, recordIds, selfLinkFieldsById);

    let previousPluginExecution = input.pluginExecution;
    for (let batchIndex = 0; cursor.hasMore(); batchIndex += 1) {
      if (context.abortSignal?.aborted) {
        return stop(
          domainError.conflict({
            code: 'delete_records.aborted',
            message: 'The delete stopped before every target record was deleted.',
          })
        );
      }
      if (batchIndex > 0) {
        const yielded = await this.yieldToSchemaChanges(context, table);
        if (yielded.isErr()) return stop(yielded.error);
        table = yielded.value;
      }

      const slice = cursor.next(batchSize);
      const loaded = await this.loadBatchByIds(context, table, batchIndex, slice);
      if (loaded.isErr()) return stop(loaded.error);
      const batch = loaded.value;
      if (batch.recordIds.length === 0) continue;

      const remaining = cursor.remaining();
      const totalChunkCount = batchIndex + 1 + Math.ceil(remaining / batchSize);
      // The recheck spec carries the write scope into the row lock, so the
      // pre-batch scope check is skipped.
      const pluginExecution = await this.preparePluginExecution(
        context,
        table,
        batch.recordIds,
        batch.recordSnapshots,
        {
          mode: 'stream',
          scope: 'chunk',
          operationId,
          totalRecordCount: totalCount,
          totalChunkCount,
          chunkIndex: batchIndex,
        },
        { previousExecution: previousPluginExecution, skipScopeValidation: true }
      );
      if (pluginExecution.isErr()) return stop(pluginExecution.error);
      previousPluginExecution = pluginExecution.value ?? previousPluginExecution;

      const backgroundTasks: ExecutionContextBackgroundTask[] = [];
      const batchContext: IExecutionContext = {
        ...context,
        scheduleBackgroundTask: (task) => {
          backgroundTasks.push(task);
        },
      };
      // Per-batch spans keep each transaction's lock window and the post-commit
      // trash writes apart in a trace; without them every batch's SQL is flat.
      const persisted = await this.runInSpan(
        context,
        'teable.RecordBulkDeleteService.deleteBatch',
        {
          'teable.batch_index': batchIndex,
          'teable.chunk_record_count': batch.recordIds.length,
          'teable.total_record_count': totalCount,
          'teable.table_id': table.id().toString(),
        },
        () =>
          this.deleteBatchInTransaction(
            batchContext,
            { table, recordIds: batch.recordIds, recordSnapshots: batch.recordSnapshots },
            pluginExecution.value,
            operationId,
            {
              operationId,
              groupId: operationId,
              totalRecordCount: totalCount,
              totalChunkCount,
              chunkIndex: batchIndex,
              scope: 'chunk',
            },
            selfLinkPatch,
            { recheckSpec, boundedWrite: true }
          )
      );
      await this.runInSpan(
        context,
        'teable.RecordBulkDeleteService.drainBatchBackgroundTasks',
        {
          'teable.batch_index': batchIndex,
          'teable.background_task_count': backgroundTasks.length,
        },
        () => drainBackgroundTasks(backgroundTasks)
      );
      if (persisted.isErr()) return stop(persisted.error);

      const { recordSnapshots } = persisted.value;
      const batchDeletedIds = recordSnapshots.map((snapshot) => snapshot.id);
      deletedRecordIds.push(...batchDeletedIds);
      events.push(...persisted.value.events);

      const undo = await this.recordUndoEntry(
        context,
        table,
        recordSnapshots,
        batchDeletedIds,
        undoGroup
      );
      await pluginExecution.value?.afterCommit();
      if (undo.isErr()) return stop(undo.error);

      batchSize = computeNextAdaptiveChunkSize(recordSnapshots, batchSize, maxBatchSize);
    }

    return ok({ deletedRecordIds, events });
  }

  /**
   * Lets schema changes queued on the table (a field creation, for example) run
   * before the next batch of a multi-transaction delete. Returns the table to
   * use for that batch: reloaded when a schema change ran meanwhile, so the
   * batch cleans up links and snapshots the fields as they are now.
   */
  async yieldToSchemaChanges(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<Table, DomainError>> {
    const coordination = this.tableSchemaCoordination;
    if (!coordination.yieldToPendingSchemaChanges) return ok(table);
    const waited = await coordination.yieldToPendingSchemaChanges(
      context,
      [table.id().toString()],
      context.abortSignal
    );
    if (waited.isErr()) return err(waited.error);
    return waited.value ? this.tableQueryService.getById(context, table.id()) : ok(table);
  }

  /** Stored self-link values of the targets, restored into their delete snapshots. */
  async loadSelfLinkValues(
    context: IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<RecordId>,
    selfLinkFieldIds: ReadonlyArray<FieldId>
  ): Promise<Result<ReadonlyMap<string, Readonly<Record<string, unknown>>>, DomainError>> {
    const byRecordId = new Map<string, Readonly<Record<string, unknown>>>();
    for (let offset = 0; offset < recordIds.length; offset += SELF_LINK_PREFETCH_BATCH_SIZE) {
      if (context.abortSignal?.aborted) {
        return err(
          domainError.conflict({
            code: 'delete_by_range_stream.aborted',
            message: 'Delete stream aborted while reading self-link snapshots',
          })
        );
      }
      const sliceIds = recordIds.slice(offset, offset + SELF_LINK_PREFETCH_BATCH_SIZE);
      const queryResult = await this.tableRecordQueryRepository.find(
        context,
        table,
        RecordByIdsSpec.create(sliceIds),
        {
          mode: 'stored',
          projectionFieldIds: selfLinkFieldIds,
          valuesOnly: true,
          includeOrders: false,
          includeTotal: false,
        }
      );
      if (queryResult.isErr()) {
        return err(queryResult.error);
      }
      for (const row of queryResult.value.records) {
        byRecordId.set(row.id, row.fields);
      }
    }
    return ok(byRecordId);
  }

  /** The targets that still exist, in the given order. */
  async loadBatchByIds(
    context: IExecutionContext,
    table: Table,
    batchIndex: number,
    recordIds: ReadonlyArray<RecordId>,
    excludedRecordIds?: ReadonlySet<string>
  ): Promise<Result<PreparedDeleteChunk, DomainError>> {
    // Existence check only: ids-only read, and no SQL array_position
    // ordering (an O(ids²) sort per chunk) — the plan's id order is
    // restored in-process below.
    const queryResult = await this.tableRecordQueryRepository.find(
      context,
      table,
      RecordByIdsSpec.create(recordIds),
      {
        mode: 'stored',
        projectionFieldIds: [],
        includeOrders: false,
        includeTotal: false,
        idsOnly: true,
      }
    );
    if (queryResult.isErr()) {
      return err(queryResult.error);
    }

    const rowsById = new Map(queryResult.value.records.map((record) => [record.id, record]));
    const orderedRecords = recordIds.flatMap((recordId) => {
      const row = rowsById.get(recordId.toString());
      return row ? [row] : [];
    });

    return prepareDeleteChunkFromRecords(table, batchIndex, orderedRecords, excludedRecordIds, {
      includeFallbackSnapshots: false,
    });
  }

  async preparePluginExecution(
    context: IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<RecordId>,
    recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>,
    orchestration: DeletePluginOrchestration,
    options?: {
      previousExecution?: RecordWritePluginExecution;
      skipScopeValidation?: boolean;
      payloadRecordCount?: number;
      filter?: RecordFilter;
    }
  ): Promise<Result<RecordWritePluginExecution | undefined, DomainError>> {
    const pluginExecutionResult = await this.recordWritePluginRunner.prepare(
      {
        kind: RecordWriteOperationKind.deleteMany,
        executionContext: context,
        table,
        orchestration,
        payload: {
          recordIds,
          recordCount: options?.payloadRecordCount ?? recordIds.length,
          ...(options?.filter != null ? { filter: options.filter } : {}),
        },
        isTransactionBound: false,
      },
      { previousExecution: options?.previousExecution }
    );
    if (pluginExecutionResult.isErr()) {
      return err(pluginExecutionResult.error);
    }

    const pluginExecution = pluginExecutionResult.value;
    const guardResult = await pluginExecution.guard();
    if (guardResult.isErr()) {
      return err(guardResult.error);
    }

    const pluginRecordSpecResult = pluginExecution.getRecordSpec();
    if (pluginRecordSpecResult.isErr()) {
      return err(pluginRecordSpecResult.error);
    }

    if (!options?.skipScopeValidation) {
      const scopeResult = await this.ensureRecordsWithinPluginScope(
        table,
        recordSnapshots,
        pluginRecordSpecResult.value
      );
      if (scopeResult.isErr()) {
        return err(scopeResult.error);
      }
    }

    return ok(pluginExecution);
  }

  async validatePluginScope(
    context: IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<RecordId>,
    pluginExecution?: RecordWritePluginExecution
  ): Promise<Result<void, DomainError>> {
    if (!pluginExecution || !recordIds.length) {
      return ok(undefined);
    }

    const pluginRecordSpecResult = pluginExecution.getRecordSpec();
    if (pluginRecordSpecResult.isErr()) {
      return err(pluginRecordSpecResult.error);
    }

    if (!pluginRecordSpecResult.value) {
      return ok(undefined);
    }

    return ensureRecordIdsWithinScope(
      context,
      table,
      recordIds,
      pluginRecordSpecResult.value,
      this.tableRecordQueryRepository,
      RecordWriteOperationKind.deleteMany,
      { projectionFieldIds: [table.primaryFieldId()] }
    );
  }

  /**
   * Deletes one batch in its own transaction: plugin `beforePersist`, the delete,
   * trash markers and a `RecordsDeleted` event for the rows actually deleted.
   */
  async deleteBatchInTransaction(
    context: IExecutionContext,
    batch: RecordDeleteBatch,
    pluginExecution?: RecordWritePluginExecution,
    operationId?: string,
    orchestration?: IRecordsDeletedOrchestration,
    selfLinkPatch?: SelfLinkSnapshotPatch,
    options?: RecordDeleteBatchOptions
  ): Promise<Result<DeletePersistOutcome, DomainError>> {
    const recheckSpec = options?.recheckSpec;
    const committed = await this.domainWriteTransaction.execute<{
      recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>;
    }>(context, async (transactionContext) => {
      if (pluginExecution) {
        const beforePersistResult = await pluginExecution.beforePersist(transactionContext);
        if (beforePersistResult.isErr()) {
          return err(beforePersistResult.error);
        }
      }

      const idsSpec = RecordByIdsSpec.create(batch.recordIds);
      const deleteResult = await this.tableRecordRepository.deleteMany(
        transactionContext,
        batch.table,
        recheckSpec
          ? new AndSpec<TableRecord, ITableRecordConditionSpecVisitor>(idsSpec, recheckSpec)
          : idsSpec,
        options?.boundedWrite ? { boundedWrite: true } : undefined
      );
      let persistedDelete: DeleteManyResult;
      if (deleteResult.isErr()) {
        if (isNotFoundError(deleteResult.error)) {
          persistedDelete = {};
        } else {
          return err(deleteResult.error);
        }
      } else {
        persistedDelete = deleteResult.value;
        const deletedRecordIds = persistedDelete.deletedRecords?.map((record) => record.recordId);
        if (deletedRecordIds?.length) {
          const markerResult = await persistDeletedTrashMarkers(
            this.tableRecordRepository,
            transactionContext,
            batch.table,
            {
              recordIds: deletedRecordIds,
              createdBy: context.actorId.toString(),
              createdTime: new Date().toISOString(),
              operationId,
            }
          );
          if (markerResult.isErr()) {
            return err(markerResult.error);
          }
        }
      }

      // With a recheck spec, targets that stopped matching were left in place: expect
      // only the rows actually deleted, and treat a batch with none as unchanged.
      const deletedIds = new Set(
        persistedDelete.deletedRecords?.map((record) => record.recordId) ?? []
      );
      if (recheckSpec && deletedIds.size === 0) {
        return ok(domainWrite.fromEvents({ recordSnapshots: [] }, []));
      }
      const expectedSnapshots = recheckSpec
        ? batch.recordSnapshots.filter((snapshot) => deletedIds.has(snapshot.id))
        : batch.recordSnapshots;
      const snapshotsResult = this.resolveDeletedSnapshots(
        batch.table,
        expectedSnapshots,
        persistedDelete,
        selfLinkPatch
      );
      if (snapshotsResult.isErr()) {
        return err(snapshotsResult.error);
      }

      const recordSnapshots = snapshotsResult.value;
      const recordIdsResult = Result.combine(
        recordSnapshots.map((snapshot) => RecordId.forLookup(snapshot.id))
      );
      if (recordIdsResult.isErr()) return err(recordIdsResult.error);
      const recordIds = recordIdsResult.value;
      const events =
        recordSnapshots.length === 0
          ? []
          : [
              RecordsDeleted.create({
                tableId: batch.table.id(),
                baseId: batch.table.baseId(),
                recordIds,
                recordSnapshots,
                orchestration: orchestration ?? {
                  operationId,
                  totalRecordCount: recordIds.length,
                  totalChunkCount: 1,
                  chunkIndex: 0,
                  scope: 'operation',
                },
              }),
            ];

      return ok(domainWrite.fromEvents({ recordSnapshots }, events));
    });
    if (committed.isErr()) {
      return err(committed.error);
    }

    const write = committed.value;
    return ok({
      recordSnapshots: write.value.recordSnapshots,
      events: write.events,
    });
  }

  /**
   * Appends the undo entry of deleted records; batches of one operation share
   * `group` so they undo together.
   */
  async recordUndoEntry(
    context: IExecutionContext,
    table: Table,
    recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>,
    deletedRecordIds: ReadonlyArray<string>,
    group?: { groupId: string; attempted: boolean },
    deletionOperationId = group?.groupId
  ): Promise<Result<void, DomainError>> {
    if (!recordSnapshots.length) {
      return ok(undefined);
    }
    const groupInput: UndoEntryGroupInput = group
      ? { groupId: group.groupId, groupPosition: group.attempted ? 'continue' : 'start' }
      : {};
    if (group) group.attempted = true;

    return this.undoRedoStackService.appendRecordDelete(toUndoRedoStackAppendContext(context), {
      tableId: table.id(),
      ...(deletionOperationId ? { deletionOperationId } : {}),
      deletedRecords: recordSnapshots.map((snapshot) => ({
        recordId: snapshot.id,
        fields: snapshot.fields,
        ...(snapshot.version !== undefined ? { version: snapshot.version } : {}),
        ...(snapshot.orders ? { orders: snapshot.orders } : {}),
        ...(snapshot.autoNumber !== undefined ? { autoNumber: snapshot.autoNumber } : {}),
        ...(snapshot.createdTime ? { createdTime: snapshot.createdTime } : {}),
        ...(snapshot.createdBy ? { createdBy: snapshot.createdBy } : {}),
        createdByActorType: snapshot.createdByActorType,
        createdByActorId: snapshot.createdByActorId,
        ...(snapshot.lastModifiedTime ? { lastModifiedTime: snapshot.lastModifiedTime } : {}),
        ...(snapshot.lastModifiedBy ? { lastModifiedBy: snapshot.lastModifiedBy } : {}),
      })),
      deletedRecordIds,
      ...groupInput,
    });
  }

  private async ensureRecordsWithinPluginScope(
    table: Table,
    recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>,
    pluginRecordSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined
  ): Promise<Result<void, DomainError>> {
    if (!pluginRecordSpec || !recordSnapshots.length) {
      return ok(undefined);
    }

    let authorizedRecordCount = 0;
    for (const snapshot of recordSnapshots) {
      const recordResult = TableRecord.fromRawFieldValues({
        id: snapshot.id,
        tableId: table.id(),
        fields: snapshot.fields,
      });
      if (recordResult.isErr()) {
        return err(recordResult.error);
      }

      if (pluginRecordSpec.isSatisfiedBy(recordResult.value)) {
        authorizedRecordCount += 1;
      }
    }

    if (authorizedRecordCount === recordSnapshots.length) {
      return ok(undefined);
    }

    return err(
      domainError.forbidden({
        code: 'record_write_plugin.scope_forbidden',
        message: 'Record write target includes rows outside the allowed scope.',
        details: {
          operation: RecordWriteOperationKind.deleteMany,
          tableId: table.id().toString(),
          requestedRecordCount: recordSnapshots.length,
          authorizedRecordCount,
        },
      })
    );
  }

  private resolveDeletedSnapshots(
    table: Table,
    fallbackSnapshots: ReadonlyArray<IDeletedRecordSnapshot>,
    deleteResult: DeleteManyResult,
    selfLinkPatch?: SelfLinkSnapshotPatch
  ): Result<ReadonlyArray<IDeletedRecordSnapshot>, DomainError> {
    const persistedDeletedRecords = deleteResult.deletedRecords;

    const storedSnapshotsResult = requireStoredRecordSnapshots(
      {
        operation: 'delete',
        tableId: table.id().toString(),
        ...(fallbackSnapshots.length > 0 ? { expectedCount: fallbackSnapshots.length } : {}),
      },
      persistedDeletedRecords
    );
    if (storedSnapshotsResult.isOk()) {
      const snapshots = storedSnapshotsResult.value.map((snapshot) =>
        buildDeletedRecordSnapshot(table, snapshot)
      );
      if (!selfLinkPatch?.byRecordId || selfLinkPatch.fieldIds.length === 0) {
        return ok(snapshots);
      }
      return ok(
        snapshots.map((snapshot) => {
          const savedFields = selfLinkPatch.byRecordId?.get(snapshot.id);
          if (!savedFields) {
            return snapshot;
          }
          let updatedFields: Record<string, unknown> | undefined;
          for (const fieldId of selfLinkPatch.fieldIds) {
            const fieldKey = fieldId.toString();
            if (Object.prototype.hasOwnProperty.call(savedFields, fieldKey)) {
              if (!updatedFields) {
                updatedFields = { ...snapshot.fields };
              }
              updatedFields[fieldKey] = savedFields[fieldKey];
            }
          }
          return updatedFields ? { ...snapshot, fields: updatedFields } : snapshot;
        })
      );
    }
    if (Array.isArray(persistedDeletedRecords) && fallbackSnapshots.length > 0) {
      return ok(fallbackSnapshots);
    }
    return err(storedSnapshotsResult.error);
  }

  private async runInSpan<T>(
    context: IExecutionContext,
    name: `teable.${string}`,
    attributes: SpanAttributes,
    callback: () => Promise<T>
  ): Promise<T> {
    const tracer = context.tracer;
    const span = tracer?.startSpan(name, {
      'teable.version': 'v2',
      'teable.component': 'service',
      'teable.operation': name.replace(/^teable\./, ''),
      ...attributes,
    });

    if (!tracer || !span) {
      return callback();
    }

    return tracer.withSpan(span, async () => {
      try {
        return await callback();
      } finally {
        span.end();
      }
    });
  }
}
