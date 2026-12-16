import { inject, injectable } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { RecordGroupByValue } from '../../commands/DeleteByRangeCommand';
import { normalizeRanges, type RangeType } from '../../commands/RangeUtils';
import { buildDeletedRecordSnapshot } from '../../commands/shared/buildDeletedRecordSnapshot';
import {
  mergeOrderByWithViewRowTieBreaker,
  resolveGroupByToOrderBy,
  resolveOrderBy,
} from '../../commands/shared/orderBy';
import { resolveDeleteStreamBatchSize } from '../../commands/shared/streamBatchSize';
import {
  domainError,
  type DomainError,
  type IDomainErrorLocalization,
} from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { generateUuid } from '../../domain/shared/IdGenerator';
import { OffsetPagination } from '../../domain/shared/pagination/OffsetPagination';
import { PageLimit } from '../../domain/shared/pagination/PageLimit';
import { PageOffset } from '../../domain/shared/pagination/PageOffset';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import type { IDeletedRecordSnapshot } from '../../domain/table/events/RecordsDeleted';
import type { FieldId } from '../../domain/table/fields/FieldId';
import { RecordId } from '../../domain/table/records/RecordId';
import type { ITableRecordConditionSpecVisitor } from '../../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import type { TableRecord } from '../../domain/table/records/TableRecord';
import type { Table } from '../../domain/table/Table';
import type { TableId } from '../../domain/table/TableId';
import type { ViewId } from '../../domain/table/views/ViewId';
import type {
  ExecutionContextBackgroundTask,
  IExecutionContext,
} from '../../ports/ExecutionContext';
import type {
  ITableRecordQueryRepository,
  TableRecordOrderBy,
} from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import { v2CoreTokens } from '../../ports/tokens';
import type { SpanAttributes } from '../../ports/Tracer';
import type { RecordSortValue } from '../../queries/ListTableRecordsQuery';
import type { RecordFilter } from '../../queries/RecordFilterDto';
import {
  buildSanitizedRecordConditionSpec,
  replaceCurrentUserTagInFilter,
} from '../../queries/RecordFilterMapper';
import {
  resolveVisibleRowSearch,
  type RecordQuerySearch,
  type RecordSearch,
} from '../../queries/RecordSearch';
import { RecordBulkDeleteService } from './RecordBulkDeleteService';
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
import type { RecordWritePluginExecution } from './RecordWritePluginRunner';
import { TableQueryService } from './TableQueryService';

const DEFAULT_DELETE_QUERY_PAGE_SIZE = 500;
const MAX_DELETE_STREAM_ID_PAGE_SIZE = 2_000;
const MAX_STREAM_DONE_DELETED_RECORD_IDS = 5_000;

const toRangeTypeSpanAttribute = (rangeType: RangeType): 'columns' | 'rows' | 'cells' =>
  rangeType ?? 'cells';

export type DeleteByRangeCommandLike = {
  readonly tableId: TableId;
  readonly viewId: ViewId;
  readonly rawRanges: ReadonlyArray<readonly [number, number]>;
  readonly rangeType: RangeType;
  readonly filter: RecordFilter | undefined;
  readonly sort: ReadonlyArray<RecordSortValue> | undefined;
  readonly search: RecordSearch | undefined;
  readonly groupBy: ReadonlyArray<RecordGroupByValue> | undefined;
  readonly ignoreViewQuery: boolean;
};

type DeleteByRangeStreamCommandLike = DeleteByRangeCommandLike & {
  readonly targetRecordIds?: ReadonlyArray<string>;
  readonly excludedTargetRecordIds?: ReadonlyArray<string>;
  readonly batchSize?: number;
  readonly selectAllRecords?: boolean;
};

export type PreparedDeletePlan = {
  readonly table: Table;
  readonly recordIds: ReadonlyArray<RecordId>;
  readonly deletedRecordIds: ReadonlyArray<string>;
  readonly recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>;
};

type PreparedDeleteStreamPlan =
  | {
      readonly mode: 'ids';
      readonly table: Table;
      readonly totalCount: number;
      readonly batchSize: number;
      readonly targetRecordIds: ReadonlyArray<RecordId>;
      readonly excludedRecordIds?: ReadonlySet<string>;
      readonly rawEffectiveFilter?: RecordFilter;
    }
  | {
      readonly mode: 'ranges';
      readonly table: Table;
      readonly totalCount: number;
      readonly batchSize: number;
      readonly filterSpec:
        | ISpecification<TableRecord, ITableRecordConditionSpecVisitor>
        | undefined;
      readonly rawEffectiveFilter: RecordFilter | undefined;
      readonly orderBy: ReadonlyArray<TableRecordOrderBy> | undefined;
      readonly search: RecordQuerySearch | undefined;
      readonly sortedRanges: ReadonlyArray<readonly [number, number]>;
      readonly excludedRecordIds: ReadonlySet<string>;
    };

export interface DeleteByRangeResult {
  deletedCount: number;
  deletedRecordIds: ReadonlyArray<string>;
  events: ReadonlyArray<IDomainEvent>;
}

export interface DeleteByRangeStreamProgressEvent {
  id: 'progress';
  phase: 'preparing' | 'deleting';
  batchIndex: number;
  totalCount: number;
  deletedCount: number;
  batchDeletedCount: number;
}

export interface DeleteByRangeStreamDoneEvent {
  id: 'done';
  totalCount: number;
  deletedCount: number;
  data: {
    deletedCount: number;
    deletedRecordIds: string[];
  };
}

export interface DeleteByRangeStreamErrorEvent {
  id: 'error';
  phase: 'preparing' | 'guarding' | 'deleting' | 'publishing' | 'finalizing';
  batchIndex: number;
  totalCount: number;
  deletedCount: number;
  recordIds: string[];
  message: string;
  code?: string;
  localization?: IDomainErrorLocalization;
}

export type DeleteByRangeStreamEvent =
  | DeleteByRangeStreamProgressEvent
  | DeleteByRangeStreamDoneEvent
  | DeleteByRangeStreamErrorEvent;

@injectable()
export class DeleteByRangeApplicationService {
  constructor(
    @inject(v2CoreTokens.tableQueryService)
    private readonly tableQueryService: TableQueryService,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: ITableRecordQueryRepository,
    @inject(v2CoreTokens.recordBulkDeleteService)
    private readonly recordBulkDeleteService: RecordBulkDeleteService
  ) {}

  async delete(
    context: IExecutionContext,
    command: DeleteByRangeCommandLike
  ): Promise<Result<DeleteByRangeResult, DomainError>> {
    const planResult = await this.runInSpan(
      context,
      'teable.DeleteByRangeApplicationService.prepareDeletePlan',
      {
        'teable.table_id': command.tableId.toString(),
        'teable.view_id': command.viewId.toString(),
        'teable.range_type': toRangeTypeSpanAttribute(command.rangeType),
        'teable.range_count': command.rawRanges.length,
        'teable.delete_mode': 'direct',
      },
      () => this.prepareDelete(context, command, DEFAULT_DELETE_QUERY_PAGE_SIZE)
    );
    if (planResult.isErr()) {
      return err(planResult.error);
    }

    const plan = planResult.value;
    if (!plan.recordIds.length) {
      return ok({
        deletedCount: 0,
        deletedRecordIds: [],
        events: [],
      });
    }

    const operationId = context.requestId ?? generateUuid();
    const pluginExecutionResult = await this.runInSpan(
      context,
      'teable.DeleteByRangeApplicationService.prepareDeletePlugins',
      {
        'teable.table_id': plan.table.id().toString(),
        'teable.record_count': plan.recordIds.length,
        'teable.delete_mode': 'direct',
      },
      () =>
        this.recordBulkDeleteService.preparePluginExecution(
          context,
          plan.table,
          plan.recordIds,
          plan.recordSnapshots,
          this.createDeletePluginOrchestration({
            mode: 'direct',
            scope: 'operation',
            operationId,
            totalRecordCount: plan.recordIds.length,
            totalChunkCount: 1,
          }),
          { skipScopeValidation: true }
        )
    );
    if (pluginExecutionResult.isErr()) {
      return err(pluginExecutionResult.error);
    }

    const scopeValidationResult = await this.runInSpan(
      context,
      'teable.DeleteByRangeApplicationService.validateDeletePluginScope',
      {
        'teable.table_id': plan.table.id().toString(),
        'teable.record_count': plan.recordIds.length,
        'teable.delete_mode': 'direct',
      },
      () =>
        this.recordBulkDeleteService.validatePluginScope(
          context,
          plan.table,
          plan.recordIds,
          pluginExecutionResult.value
        )
    );
    if (scopeValidationResult.isErr()) {
      return err(scopeValidationResult.error);
    }

    const persistResult = await this.runInSpan(
      context,
      'teable.DeleteByRangeApplicationService.deleteRecords',
      {
        'teable.table_id': plan.table.id().toString(),
        'teable.record_count': plan.recordIds.length,
        'teable.delete_mode': 'direct',
      },
      () =>
        this.recordBulkDeleteService.deleteBatchInTransaction(
          context,
          plan,
          pluginExecutionResult.value,
          operationId
        )
    );
    if (persistResult.isErr()) {
      return err(persistResult.error);
    }

    return this.runInSpan(
      context,
      'teable.DeleteByRangeApplicationService.finalizeDeletePlan',
      {
        'teable.table_id': plan.table.id().toString(),
        'teable.record_count': plan.recordIds.length,
        'teable.delete_mode': 'direct',
      },
      () =>
        this.finalizeDeletePlan(
          context,
          plan,
          persistResult.value,
          operationId,
          pluginExecutionResult.value
        )
    );
  }

  async *createStream(
    context: IExecutionContext,
    command: DeleteByRangeStreamCommandLike
  ): AsyncIterable<DeleteByRangeStreamEvent> {
    yield this.createProgressEvent('preparing', 0, 0, 0, -1);

    if (context.abortSignal?.aborted) {
      return;
    }

    try {
      const planResult = await this.runInSpan(
        context,
        'teable.DeleteByRangeApplicationService.prepareDeleteStreamPlan',
        {
          'teable.table_id': command.tableId.toString(),
          'teable.view_id': command.viewId.toString(),
          'teable.range_type': toRangeTypeSpanAttribute(command.rangeType),
          'teable.range_count': command.rawRanges.length,
          'teable.delete_mode': 'stream',
        },
        () => this.prepareDeleteStreamPlan(context, command)
      );
      if (planResult.isErr()) {
        if (context.abortSignal?.aborted) {
          return;
        }
        yield this.createErrorEvent(planResult.error, {
          phase: 'preparing',
          batchIndex: -1,
          totalCount: 0,
          deletedCount: 0,
          recordIds: [],
        });
        return;
      }

      // Reassigned with the reloaded table after a schema change ran between chunks.
      let plan = planResult.value;
      yield this.createProgressEvent('preparing', plan.totalCount, 0, 0, -1);

      if (!plan.totalCount) {
        yield this.createDoneEvent(
          {
            deletedCount: 0,
            deletedRecordIds: [],
            events: [],
          },
          0
        );
        return;
      }

      const operationId = context.requestId ?? generateUuid();
      const deletedRecordIds: string[] = [];
      let deletedCount = 0;
      const undoGroup = { groupId: operationId, attempted: false };
      let currentBatchSize = resolveInitialAdaptiveBatchSize(
        plan.table,
        plan.batchSize,
        plan.totalCount,
        command.batchSize
      );
      const initialChunkCount = Math.max(
        1,
        Math.ceil(plan.totalCount / Math.max(1, currentBatchSize))
      );

      const operationPluginExecutionResult = await this.runInSpan(
        context,
        'teable.DeleteByRangeApplicationService.prepareDeleteStreamPlugins',
        {
          'teable.table_id': plan.table.id().toString(),
          'teable.total_record_count': plan.totalCount,
          'teable.total_chunk_count': initialChunkCount,
          'teable.delete_mode': 'stream',
          'teable.plugin_scope': 'operation',
        },
        () =>
          this.recordBulkDeleteService.preparePluginExecution(
            context,
            plan.table,
            [],
            [],
            this.createDeletePluginOrchestration({
              mode: 'stream',
              scope: 'operation',
              operationId,
              totalRecordCount: plan.totalCount,
              totalChunkCount: initialChunkCount,
            }),
            {
              skipScopeValidation: true,
              payloadRecordCount: plan.totalCount,
              filter: plan.rawEffectiveFilter,
            }
          )
      );
      if (operationPluginExecutionResult.isErr()) {
        yield this.createErrorEvent(operationPluginExecutionResult.error, {
          phase: 'guarding',
          batchIndex: -1,
          totalCount: plan.totalCount,
          deletedCount,
          recordIds: [],
        });
        return;
      }

      const selfLinkFieldIds = collectSelfReferentialLinkFieldIds(plan.table);
      let selfLinkFieldsById: ReadonlyMap<string, Readonly<Record<string, unknown>>> | undefined;
      if (
        plan.mode === 'ids' &&
        selfLinkFieldIds.length > 0 &&
        plan.targetRecordIds.length > currentBatchSize
      ) {
        const selfLinkResult = await this.recordBulkDeleteService.loadSelfLinkValues(
          context,
          plan.table,
          plan.targetRecordIds,
          selfLinkFieldIds
        );
        if (selfLinkResult.isErr()) {
          yield this.createErrorEvent(selfLinkResult.error, {
            phase: 'preparing',
            batchIndex: -1,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [],
          });
          return;
        }
        selfLinkFieldsById = selfLinkResult.value;
      }

      const selfLinkPatch: SelfLinkSnapshotPatch | undefined =
        selfLinkFieldIds.length > 0 && selfLinkFieldsById?.size
          ? { fieldIds: selfLinkFieldIds, byRecordId: selfLinkFieldsById }
          : undefined;

      const idBatches =
        plan.mode === 'ids'
          ? RecordIdBatchCursor.create(plan.table, plan.targetRecordIds, selfLinkFieldsById)
          : undefined;

      let previousPluginExecution = operationPluginExecutionResult.value;
      let chunkIndex = 0;

      // Mutable iteration cursor covering dynamic range pages; explicit ids use idBatches.
      let rangeIndex = 0;
      let rangeRemaining =
        plan.mode === 'ranges' && plan.sortedRanges.length > 0
          ? plan.sortedRanges[0]![1] - plan.sortedRanges[0]![0] + 1
          : 0;
      let rangeSkippedOrFailed = 0;
      let rangeTotalRemaining =
        plan.mode === 'ranges'
          ? plan.sortedRanges.reduce((sum, [start, end]) => sum + (end - start + 1), 0)
          : 0;

      const advanceEmptyRange = () => {
        if (plan.mode !== 'ranges') return;
        while (rangeIndex < plan.sortedRanges.length && rangeRemaining <= 0) {
          rangeIndex += 1;
          rangeSkippedOrFailed = 0;
          rangeRemaining =
            rangeIndex < plan.sortedRanges.length
              ? plan.sortedRanges[rangeIndex]![1] - plan.sortedRanges[rangeIndex]![0] + 1
              : 0;
        }
      };

      const hasMoreChunks = () =>
        idBatches
          ? idBatches.hasMore()
          : plan.mode === 'ranges' && rangeIndex < plan.sortedRanges.length && rangeRemaining > 0;

      while (hasMoreChunks()) {
        if (context.abortSignal?.aborted) {
          return;
        }
        if (chunkIndex > 0) {
          // Schema changes queued on the table run before the next chunk instead of
          // waiting behind the whole stream; the chunk then uses the table as it is.
          const yielded = await this.recordBulkDeleteService.yieldToSchemaChanges(
            context,
            plan.table
          );
          if (yielded.isErr()) {
            if (context.abortSignal?.aborted) {
              return;
            }
            yield this.createErrorEvent(yielded.error, {
              phase: 'preparing',
              batchIndex: chunkIndex,
              totalCount: plan.totalCount,
              deletedCount,
              recordIds: [],
            });
            return;
          }
          plan = { ...plan, table: yielded.value };
        }

        let requestedRowCount = 0;
        let activeRangeStartRow = 0;
        let rangePullCount = 0;
        let sliceRecordIds: ReadonlyArray<RecordId> = [];

        if (idBatches) {
          sliceRecordIds = idBatches.next(currentBatchSize);
          requestedRowCount = sliceRecordIds.length;
        } else if (plan.mode === 'ranges') {
          const [startRow] = plan.sortedRanges[rangeIndex]!;
          activeRangeStartRow = startRow + rangeSkippedOrFailed;
          rangePullCount = Math.min(currentBatchSize, rangeRemaining);
          rangeRemaining -= rangePullCount;
          rangeTotalRemaining -= rangePullCount;
          requestedRowCount = rangePullCount;
        }

        const remainingCount = idBatches ? idBatches.remaining() : rangeTotalRemaining;
        const estimatedTotalChunks = Math.max(
          chunkIndex + 1 + (remainingCount > 0 ? Math.ceil(remainingCount / currentBatchSize) : 0),
          chunkIndex + 1
        );

        const chunkResult = await this.runInSpan(
          context,
          'teable.DeleteByRangeApplicationService.loadDeleteChunk',
          {
            'teable.batch_index': chunkIndex,
            'teable.chunk_row_count': requestedRowCount,
            'teable.total_record_count': plan.totalCount,
            'teable.table_id': plan.table.id().toString(),
          },
          () =>
            plan.mode === 'ids'
              ? this.recordBulkDeleteService.loadBatchByIds(
                  context,
                  plan.table,
                  chunkIndex,
                  sliceRecordIds,
                  plan.excludedRecordIds
                )
              : this.loadDeleteChunkByRange(
                  context,
                  plan,
                  chunkIndex,
                  activeRangeStartRow,
                  rangePullCount
                )
        );
        if (chunkResult.isErr()) {
          if (plan.mode === 'ranges') {
            rangeSkippedOrFailed += rangePullCount;
            advanceEmptyRange();
          }
          yield this.createErrorEvent(chunkResult.error, {
            phase: 'preparing',
            batchIndex: chunkIndex,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [],
          });
          chunkIndex += 1;
          continue;
        }

        const chunk = chunkResult.value;
        if (!chunk.recordIds.length) {
          if (plan.mode === 'ranges') {
            if (chunk.skippedRowCount === 0) {
              // No more rows matched in the current view range: finish remaining tail cleanly.
              rangeTotalRemaining -= rangeRemaining;
              rangeRemaining = 0;
            } else {
              rangeSkippedOrFailed += chunk.skippedRowCount;
            }
            advanceEmptyRange();
          }
          chunkIndex += 1;
          continue;
        }

        const pluginExecutionResult = await this.runInSpan(
          context,
          'teable.DeleteByRangeApplicationService.prepareDeleteChunkPlugins',
          {
            'teable.batch_index': chunk.batchIndex,
            'teable.chunk_record_count': chunk.recordIds.length,
            'teable.total_record_count': plan.totalCount,
            'teable.total_chunk_count': estimatedTotalChunks,
            'teable.table_id': plan.table.id().toString(),
            'teable.delete_mode': 'stream',
            'teable.plugin_scope': 'chunk',
          },
          () =>
            this.recordBulkDeleteService.preparePluginExecution(
              context,
              plan.table,
              chunk.recordIds,
              chunk.recordSnapshots,
              this.createDeletePluginOrchestration({
                mode: 'stream',
                scope: 'chunk',
                operationId,
                totalRecordCount: plan.totalCount,
                totalChunkCount: estimatedTotalChunks,
                chunkIndex: chunk.batchIndex,
              }),
              {
                previousExecution: previousPluginExecution,
                skipScopeValidation: true,
                filter: plan.rawEffectiveFilter,
              }
            )
        );
        if (pluginExecutionResult.isErr()) {
          if (plan.mode === 'ranges') {
            rangeSkippedOrFailed += chunk.recordIds.length + chunk.skippedRowCount;
            advanceEmptyRange();
          }
          yield this.createErrorEvent(pluginExecutionResult.error, {
            phase: 'guarding',
            batchIndex: chunk.batchIndex,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [...chunk.deletedRecordIds],
          });
          chunkIndex += 1;
          continue;
        }

        const pluginExecution = pluginExecutionResult.value;
        const scopeValidationResult = await this.runInSpan(
          context,
          'teable.DeleteByRangeApplicationService.validateDeleteChunkPluginScope',
          {
            'teable.batch_index': chunk.batchIndex,
            'teable.chunk_record_count': chunk.recordIds.length,
            'teable.total_record_count': plan.totalCount,
            'teable.table_id': plan.table.id().toString(),
            'teable.delete_mode': 'stream',
          },
          () =>
            this.recordBulkDeleteService.validatePluginScope(
              context,
              plan.table,
              chunk.recordIds,
              pluginExecution
            )
        );
        if (scopeValidationResult.isErr()) {
          if (plan.mode === 'ranges') {
            rangeSkippedOrFailed += chunk.recordIds.length + chunk.skippedRowCount;
            advanceEmptyRange();
          }
          yield this.createErrorEvent(scopeValidationResult.error, {
            phase: 'guarding',
            batchIndex: chunk.batchIndex,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [...chunk.deletedRecordIds],
          });
          chunkIndex += 1;
          continue;
        }

        previousPluginExecution = pluginExecution;
        const chunkBackgroundTasks: ExecutionContextBackgroundTask[] = [];
        const chunkContext: IExecutionContext = {
          ...context,
          scheduleBackgroundTask: (task) => {
            chunkBackgroundTasks.push(task);
          },
        };

        const deleteResult = await this.runInSpan(
          context,
          'teable.DeleteByRangeApplicationService.deleteChunk',
          {
            'teable.batch_index': chunk.batchIndex,
            'teable.chunk_record_count': chunk.recordIds.length,
            'teable.total_record_count': plan.totalCount,
            'teable.table_id': plan.table.id().toString(),
          },
          () =>
            this.recordBulkDeleteService.deleteBatchInTransaction(
              chunkContext,
              { ...chunk, table: plan.table },
              pluginExecution,
              operationId,
              {
                operationId,
                groupId: operationId,
                totalRecordCount: plan.totalCount,
                totalChunkCount: estimatedTotalChunks,
                chunkIndex: chunk.batchIndex,
                scope: 'chunk',
              },
              selfLinkPatch
            )
        );

        await drainBackgroundTasks(chunkBackgroundTasks);

        if (deleteResult.isErr()) {
          if (plan.mode === 'ranges') {
            rangeSkippedOrFailed += chunk.recordIds.length + chunk.skippedRowCount;
            advanceEmptyRange();
          }
          yield this.createErrorEvent(deleteResult.error, {
            phase: 'deleting',
            batchIndex: chunk.batchIndex,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [...chunk.deletedRecordIds],
          });
          chunkIndex += 1;
          continue;
        }

        if (plan.mode === 'ranges') {
          rangeSkippedOrFailed += chunk.skippedRowCount;
          advanceEmptyRange();
        }

        const persistedRecordSnapshots = deleteResult.value.recordSnapshots;
        const persistedDeletedRecordIds = persistedRecordSnapshots.map((snapshot) => snapshot.id);

        for (const id of persistedDeletedRecordIds) {
          if (deletedRecordIds.length >= MAX_STREAM_DONE_DELETED_RECORD_IDS) {
            break;
          }
          deletedRecordIds.push(id);
        }
        deletedCount += persistedDeletedRecordIds.length;

        const undoRedoResult = await this.runInSpan(
          context,
          'teable.DeleteByRangeApplicationService.recordDeleteChunkUndoRedo',
          {
            'teable.batch_index': chunk.batchIndex,
            'teable.chunk_record_count': chunk.deletedRecordIds.length,
            'teable.total_record_count': plan.totalCount,
            'teable.table_id': plan.table.id().toString(),
          },
          () =>
            this.recordBulkDeleteService.recordUndoEntry(
              context,
              plan.table,
              persistedRecordSnapshots,
              persistedDeletedRecordIds,
              undoGroup
            )
        );
        if (undoRedoResult.isErr()) {
          yield this.createErrorEvent(undoRedoResult.error, {
            phase: 'finalizing',
            batchIndex: chunk.batchIndex,
            totalCount: plan.totalCount,
            deletedCount,
            recordIds: [...persistedDeletedRecordIds],
          });
        }

        if (pluginExecution) {
          await pluginExecution.afterCommit();
        }

        if (command.batchSize === undefined) {
          currentBatchSize = computeNextAdaptiveChunkSize(
            persistedRecordSnapshots,
            currentBatchSize
          );
        }

        yield this.createProgressEvent(
          'deleting',
          plan.totalCount,
          deletedCount,
          persistedDeletedRecordIds.length,
          chunk.batchIndex
        );

        chunkIndex += 1;
      }

      if (context.abortSignal?.aborted) {
        return;
      }

      yield this.createDoneEvent(
        {
          deletedCount,
          deletedRecordIds,
          events: [],
        },
        plan.totalCount
      );
    } catch (error) {
      yield this.createErrorEvent(
        domainError.fromUnknown(error, {
          code: 'delete_by_range_stream.failed',
        }),
        {
          phase: 'deleting',
          batchIndex: -1,
          totalCount: 0,
          deletedCount: 0,
          recordIds: [],
        }
      );
    }
  }

  async prepareDelete(
    context: IExecutionContext,
    command: DeleteByRangeCommandLike,
    pageSize: number = DEFAULT_DELETE_QUERY_PAGE_SIZE
  ): Promise<Result<PreparedDeletePlan, DomainError>> {
    const tableResult = await this.tableQueryService.getById(context, command.tableId);
    if (tableResult.isErr()) {
      return err(tableResult.error);
    }
    const table = tableResult.value;

    const orderedFieldIdsResult = table.getOrderedVisibleFieldIds(command.viewId.toString());
    if (orderedFieldIdsResult.isErr()) {
      return err(orderedFieldIdsResult.error);
    }

    const viewResult = table.getView(command.viewId);
    if (viewResult.isErr()) {
      return err(viewResult.error);
    }
    const view = viewResult.value;

    const viewDefaultsResult = view.queryDefaults();
    if (viewDefaultsResult.isErr()) {
      return err(viewDefaultsResult.error);
    }
    const mergedDefaults = viewDefaultsResult.value.merge({
      filter: command.filter,
      sort: command.sort,
      group: command.groupBy,
    });

    const effectiveFilter = command.ignoreViewQuery
      ? (command.filter ?? undefined)
      : (mergedDefaults.filter() ?? undefined);
    const effectiveSort = command.ignoreViewQuery
      ? (command.sort ?? undefined)
      : mergedDefaults.sort();
    const effectiveGroup = command.ignoreViewQuery
      ? (command.groupBy ?? undefined)
      : mergedDefaults.group();

    const actorResolvedFilter = replaceCurrentUserTagInFilter(
      table,
      effectiveFilter,
      context.actorId.toString()
    );
    const filterSpecResult = buildSanitizedRecordConditionSpec(table, actorResolvedFilter);
    if (filterSpecResult.isErr()) {
      return err(filterSpecResult.error);
    }
    const filterSpec = filterSpecResult.value;

    const visibleRowSearch = resolveVisibleRowSearch(command.search, orderedFieldIdsResult.value);
    const groupByOrderByResult = resolveGroupByToOrderBy(effectiveGroup);
    if (groupByOrderByResult.isErr()) {
      return err(groupByOrderByResult.error);
    }
    const sortOrderByResult = resolveOrderBy(effectiveSort, table, effectiveGroup);
    if (sortOrderByResult.isErr()) {
      return err(sortOrderByResult.error);
    }

    const orderBy = mergeOrderByWithViewRowTieBreaker(
      groupByOrderByResult.value,
      sortOrderByResult.value,
      command.viewId.toString()
    );

    const recordsResult = await this.collectRecordsToDelete(context, table, command, {
      filterSpec,
      orderBy,
      search: visibleRowSearch,
      totalCols: orderedFieldIdsResult.value.length,
      pageSize,
      projectionFieldIds: this.resolveDeletePreReadProjectionFieldIds(table),
      // Undo/redo restore snapshots now come from repository capture instead of
      // the pre-read query, so we do not pay the extra row-order join here.
      includeOrders: false,
      includeTotal: false,
    });
    if (recordsResult.isErr()) {
      return err(recordsResult.error);
    }

    if (!recordsResult.value.length) {
      return ok({
        table,
        recordIds: [],
        deletedRecordIds: [],
        recordSnapshots: [],
      });
    }

    const recordIds: RecordId[] = [];
    const recordSnapshots: IDeletedRecordSnapshot[] = [];
    for (const record of recordsResult.value) {
      const recordIdResult = RecordId.create(record.id);
      if (recordIdResult.isErr()) {
        return err(recordIdResult.error);
      }

      recordIds.push(recordIdResult.value);
      recordSnapshots.push(buildDeletedRecordSnapshot(table, record));
    }

    return ok({
      table,
      recordIds,
      deletedRecordIds: recordSnapshots.map((snapshot) => snapshot.id),
      recordSnapshots,
    });
  }

  private async prepareDeleteStreamPlan(
    context: IExecutionContext,
    command: DeleteByRangeStreamCommandLike
  ): Promise<Result<PreparedDeleteStreamPlan, DomainError>> {
    const tableResult = await this.tableQueryService.getById(context, command.tableId);
    if (tableResult.isErr()) {
      return err(tableResult.error);
    }
    const table = tableResult.value;

    const excludedRecordIdsResult = this.parseTargetRecordIdSet(command.excludedTargetRecordIds);
    if (excludedRecordIdsResult.isErr()) {
      return err(excludedRecordIdsResult.error);
    }
    const excludedRecordIds = excludedRecordIdsResult.value;

    const hasExplicitTargetIds = command.targetRecordIds !== undefined;
    if (hasExplicitTargetIds && command.targetRecordIds!.length > 0) {
      const parsedRecordIdsResult = this.parseTargetRecordIds(command.targetRecordIds!);
      if (parsedRecordIdsResult.isErr()) {
        return err(parsedRecordIdsResult.error);
      }
      const recordIds = parsedRecordIdsResult.value.filter(
        (recordId) => !excludedRecordIds.has(recordId.toString())
      );
      const batchSize = resolveDeleteStreamBatchSize(recordIds.length, command.batchSize);

      return ok({
        mode: 'ids',
        table,
        totalCount: recordIds.length,
        batchSize,
        targetRecordIds: recordIds,
        excludedRecordIds,
      });
    }

    const isSelectAll =
      hasExplicitTargetIds &&
      (command.selectAllRecords === true ||
        (command.selectAllRecords === undefined && excludedRecordIds.size > 0));
    if (hasExplicitTargetIds && !isSelectAll) {
      return ok({
        mode: 'ids',
        table,
        totalCount: 0,
        batchSize: resolveDeleteStreamBatchSize(0, command.batchSize),
        targetRecordIds: [],
        excludedRecordIds,
      });
    }

    const orderedFieldIdsResult = table.getOrderedVisibleFieldIds(command.viewId.toString());
    if (orderedFieldIdsResult.isErr()) {
      return err(orderedFieldIdsResult.error);
    }

    const viewResult = table.getView(command.viewId);
    if (viewResult.isErr()) {
      return err(viewResult.error);
    }
    const view = viewResult.value;

    const viewDefaultsResult = view.queryDefaults();
    if (viewDefaultsResult.isErr()) {
      return err(viewDefaultsResult.error);
    }
    const mergedDefaults = viewDefaultsResult.value.merge({
      filter: command.filter,
      sort: command.sort,
      group: command.groupBy,
    });

    const effectiveFilter = command.ignoreViewQuery
      ? (command.filter ?? undefined)
      : (mergedDefaults.filter() ?? undefined);
    const effectiveSort = command.ignoreViewQuery
      ? (command.sort ?? undefined)
      : mergedDefaults.sort();
    const effectiveGroup = command.ignoreViewQuery
      ? (command.groupBy ?? undefined)
      : mergedDefaults.group();

    const actorResolvedFilter = replaceCurrentUserTagInFilter(
      table,
      effectiveFilter,
      context.actorId.toString()
    );
    const filterSpecResult = buildSanitizedRecordConditionSpec(table, actorResolvedFilter);
    if (filterSpecResult.isErr()) {
      return err(filterSpecResult.error);
    }
    const filterSpec = filterSpecResult.value;

    const visibleRowSearch = resolveVisibleRowSearch(command.search, orderedFieldIdsResult.value);
    const groupByOrderByResult = resolveGroupByToOrderBy(effectiveGroup);
    if (groupByOrderByResult.isErr()) {
      return err(groupByOrderByResult.error);
    }
    const sortOrderByResult = resolveOrderBy(effectiveSort, table, effectiveGroup);
    if (sortOrderByResult.isErr()) {
      return err(sortOrderByResult.error);
    }

    const orderBy = mergeOrderByWithViewRowTieBreaker(
      groupByOrderByResult.value,
      sortOrderByResult.value,
      command.viewId.toString()
    );

    const totalRowsResult = await this.countRecordsInScope(
      context,
      table,
      filterSpec,
      visibleRowSearch
    );
    if (totalRowsResult.isErr()) {
      return err(totalRowsResult.error);
    }

    const rowRanges = hasExplicitTargetIds
      ? totalRowsResult.value > 0
        ? ([[0, totalRowsResult.value - 1]] as const)
        : []
      : this.resolveDeleteStreamRowRanges(
          command,
          totalRowsResult.value,
          orderedFieldIdsResult.value.length
        );
    const rawRangeRowCount = rowRanges.reduce(
      (sum, [startRow, endRow]) => sum + (endRow - startRow + 1),
      0
    );
    if (rawRangeRowCount === 0) {
      return ok({
        mode: 'ids',
        table,
        totalCount: 0,
        batchSize: resolveDeleteStreamBatchSize(0, command.batchSize),
        targetRecordIds: [],
        excludedRecordIds,
      });
    }

    const sortedRanges = this.sortRowRangesDescending(rowRanges);
    const rawEffectiveFilter = (actorResolvedFilter ?? undefined) as RecordFilter | undefined;

    // Resolve the selection before deleting any rows. Once resolved, later
    // edits to the view's membership do not change the IDs being deleted.
    const frozenIdsResult = await this.collectFrozenRangeRecordIds(
      context,
      table,
      filterSpec,
      orderBy,
      visibleRowSearch,
      sortedRanges,
      excludedRecordIds
    );
    if (frozenIdsResult.isErr()) {
      return err(frozenIdsResult.error);
    }

    const targetRecordIds = frozenIdsResult.value;
    const batchSize = resolveDeleteStreamBatchSize(targetRecordIds.length, command.batchSize);

    return ok({
      mode: 'ids',
      table,
      totalCount: targetRecordIds.length,
      batchSize,
      targetRecordIds,
      excludedRecordIds,
      rawEffectiveFilter,
    });
  }

  private sortRowRangesDescending(
    rowRanges: ReadonlyArray<readonly [number, number]>
  ): ReadonlyArray<readonly [number, number]> {
    return [...rowRanges].sort((left, right) => {
      if (left[0] !== right[0]) {
        return right[0] - left[0];
      }
      return right[1] - left[1];
    });
  }

  private async collectFrozenRangeRecordIds(
    context: IExecutionContext,
    table: Table,
    filterSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined,
    orderBy: ReadonlyArray<TableRecordOrderBy> | undefined,
    search: RecordQuerySearch | undefined,
    sortedRanges: ReadonlyArray<readonly [number, number]>,
    excludedRecordIds: ReadonlySet<string>
  ): Promise<Result<ReadonlyArray<RecordId>, DomainError>> {
    const collectedIds: RecordId[] = [];
    const seen = new Set<string>();

    for (const [startRow, endRow] of sortedRanges) {
      for (let offset = startRow; offset <= endRow; offset += MAX_DELETE_STREAM_ID_PAGE_SIZE) {
        if (context.abortSignal?.aborted) {
          return err(
            domainError.conflict({
              code: 'delete_by_range_stream.aborted',
              message: 'Delete stream aborted while freezing target record ids',
            })
          );
        }

        const pageEnd = Math.min(endRow, offset + MAX_DELETE_STREAM_ID_PAGE_SIZE - 1);
        const pageResult = await this.queryRecordsForRange(
          context,
          table,
          filterSpec,
          orderBy,
          search,
          offset,
          pageEnd,
          {
            projectionFieldIds: [],
            includeOrders: false,
            includeTotal: false,
            idsOnly: true,
          }
        );
        if (pageResult.isErr()) {
          return err(pageResult.error);
        }

        const rows = pageResult.value;
        if (rows.length === 0) {
          break;
        }
        for (const row of rows) {
          if (excludedRecordIds.has(row.id) || seen.has(row.id)) {
            continue;
          }
          seen.add(row.id);
          const recordIdResult = RecordId.create(row.id);
          if (recordIdResult.isErr()) {
            return err(recordIdResult.error);
          }
          collectedIds.push(recordIdResult.value);
        }
      }
    }

    return ok(collectedIds);
  }

  private parseTargetRecordIds(
    recordIds: ReadonlyArray<string>
  ): Result<ReadonlyArray<RecordId>, DomainError> {
    const parsed: RecordId[] = [];
    for (const rawId of recordIds) {
      const recordIdResult = RecordId.create(rawId);
      if (recordIdResult.isErr()) {
        return err(recordIdResult.error);
      }
      parsed.push(recordIdResult.value);
    }
    return ok(parsed);
  }

  private parseTargetRecordIdSet(
    recordIds: ReadonlyArray<string> | undefined
  ): Result<ReadonlySet<string>, DomainError> {
    const parsed = new Set<string>();
    for (const rawId of recordIds ?? []) {
      const recordIdResult = RecordId.create(rawId);
      if (recordIdResult.isErr()) {
        return err(recordIdResult.error);
      }
      parsed.add(recordIdResult.value.toString());
    }
    return ok(parsed);
  }

  private async loadDeleteChunkByRange(
    context: IExecutionContext,
    plan: Extract<PreparedDeleteStreamPlan, { mode: 'ranges' }>,
    batchIndex: number,
    queryStartRow: number,
    rowCount: number
  ): Promise<Result<PreparedDeleteChunk, DomainError>> {
    const queryResult = await this.queryRecordsForRange(
      context,
      plan.table,
      plan.filterSpec,
      plan.orderBy,
      plan.search,
      queryStartRow,
      queryStartRow + rowCount - 1,
      {
        projectionFieldIds: [],
        includeOrders: false,
        includeTotal: false,
        idsOnly: true,
      }
    );
    if (queryResult.isErr()) {
      return err(queryResult.error);
    }

    return ok(
      prepareDeleteChunkFromRecords(
        plan.table,
        batchIndex,
        queryResult.value,
        plan.excludedRecordIds,
        { includeFallbackSnapshots: false }
      )
    );
  }

  private async collectRecordsToDelete(
    context: IExecutionContext,
    table: Table,
    command: DeleteByRangeCommandLike,
    options: {
      filterSpec?: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>;
      orderBy?: ReadonlyArray<TableRecordOrderBy>;
      search?: RecordQuerySearch;
      totalCols: number;
      pageSize: number;
      projectionFieldIds?: ReadonlyArray<FieldId>;
      includeOrders?: boolean;
      includeTotal?: boolean;
    }
  ): Promise<Result<ReadonlyArray<TableRecordReadModel>, DomainError>> {
    const records: TableRecordReadModel[] = [];
    const pageSize = Math.max(1, options.pageSize);

    const appendRecords = async (start: number, end: number) => {
      for (let cursor = start; cursor <= end; cursor += pageSize) {
        const pageEnd = Math.min(end, cursor + pageSize - 1);
        const pageResult = await this.queryRecordsForRange(
          context,
          table,
          options.filterSpec,
          options.orderBy,
          options.search,
          cursor,
          pageEnd,
          {
            projectionFieldIds: options.projectionFieldIds,
            includeOrders: options.includeOrders,
            includeTotal: options.includeTotal,
          }
        );
        if (pageResult.isErr()) {
          return err(pageResult.error);
        }

        records.push(...pageResult.value);
      }

      return ok(undefined);
    };

    if (command.rangeType === 'rows') {
      for (const [startRow, endRow] of command.rawRanges) {
        const appendResult = await appendRecords(startRow, endRow);
        if (appendResult.isErr()) {
          return err(appendResult.error);
        }
      }
      return ok(records);
    }

    if (command.rangeType === 'columns') {
      const countLimitResult = PageLimit.create(1);
      if (countLimitResult.isErr()) {
        return ok(records);
      }

      const countPagination = OffsetPagination.create(countLimitResult.value, PageOffset.zero());
      const countResult = await this.tableRecordQueryRepository.find(
        context,
        table,
        options.filterSpec,
        {
          mode: 'stored',
          pagination: countPagination,
          orderBy: options.orderBy,
          search: options.search,
          includeTotal: true,
        }
      );
      if (countResult.isErr()) {
        return err(countResult.error);
      }

      const totalRows = countResult.value.total;
      if (totalRows <= 0) {
        return ok(records);
      }

      const appendResult = await appendRecords(0, totalRows - 1);
      if (appendResult.isErr()) {
        return err(appendResult.error);
      }
      return ok(records);
    }

    const normalizedRanges = normalizeRanges(
      command.rawRanges,
      command.rangeType,
      0,
      options.totalCols
    );
    const [[, startRow], [, endRow]] = normalizedRanges;
    const appendResult = await appendRecords(startRow, endRow);
    if (appendResult.isErr()) {
      return err(appendResult.error);
    }

    return ok(records);
  }

  private async queryRecordsForRange(
    context: IExecutionContext,
    table: Table,
    filterSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined,
    orderBy: ReadonlyArray<TableRecordOrderBy> | undefined,
    search: RecordQuerySearch | undefined,
    start: number,
    end: number,
    options?: {
      projectionFieldIds?: ReadonlyArray<FieldId>;
      includeOrders?: boolean;
      includeTotal?: boolean;
      idsOnly?: boolean;
    }
  ): Promise<Result<ReadonlyArray<TableRecordReadModel>, DomainError>> {
    const count = end - start + 1;
    if (count <= 0) {
      return ok([]);
    }

    const limitResult = PageLimit.create(count);
    if (limitResult.isErr()) {
      return ok([]);
    }

    const offsetResult = PageOffset.create(start);
    if (offsetResult.isErr()) {
      return ok([]);
    }

    const pagination = OffsetPagination.create(limitResult.value, offsetResult.value);
    const queryResult = await this.tableRecordQueryRepository.find(context, table, filterSpec, {
      mode: 'stored',
      pagination,
      orderBy,
      search,
      includeOrders: options?.includeOrders,
      includeTotal: options?.includeTotal,
      projectionFieldIds: options?.projectionFieldIds,
      idsOnly: options?.idsOnly,
    });
    if (queryResult.isErr()) {
      return err(queryResult.error);
    }

    return ok(queryResult.value.records);
  }

  private async countRecordsInScope(
    context: IExecutionContext,
    table: Table,
    filterSpec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor> | undefined,
    search: RecordQuerySearch | undefined
  ): Promise<Result<number, DomainError>> {
    const countLimitResult = PageLimit.create(1);
    if (countLimitResult.isErr()) {
      return ok(0);
    }

    const countResult = await this.tableRecordQueryRepository.find(context, table, filterSpec, {
      mode: 'stored',
      pagination: OffsetPagination.create(countLimitResult.value, PageOffset.zero()),
      search,
      includeTotal: true,
      idsOnly: true,
    });
    if (countResult.isErr()) {
      return err(countResult.error);
    }

    return ok(countResult.value.total);
  }

  private resolveDeleteStreamRowRanges(
    command: DeleteByRangeCommandLike,
    totalRows: number,
    totalCols: number
  ): ReadonlyArray<readonly [number, number]> {
    if (totalRows <= 0) {
      return [];
    }

    if (command.rangeType === 'columns') {
      return [[0, totalRows - 1]];
    }

    if (command.rangeType === 'rows') {
      const clamped = command.rawRanges
        .map(([startRow, endRow]) => this.clampDeleteRowRange(startRow, endRow, totalRows))
        .filter((range): range is readonly [number, number] => Boolean(range))
        .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
      const merged: Array<readonly [number, number]> = [];
      for (const [startRow, endRow] of clamped) {
        const previous = merged.at(-1);
        if (previous && startRow <= previous[1] + 1) {
          merged[merged.length - 1] = [previous[0], Math.max(previous[1], endRow)];
        } else {
          merged.push([startRow, endRow]);
        }
      }
      return merged;
    }

    const [[, startRow], [, endRow]] = normalizeRanges(
      command.rawRanges,
      command.rangeType,
      totalRows,
      totalCols
    );
    const normalizedRange = this.clampDeleteRowRange(startRow, endRow, totalRows);
    return normalizedRange ? [normalizedRange] : [];
  }

  private clampDeleteRowRange(
    startRow: number,
    endRow: number,
    totalRows: number
  ): readonly [number, number] | null {
    if (totalRows <= 0) {
      return null;
    }

    const normalizedStart = Math.max(0, Math.min(startRow, endRow));
    const normalizedEnd = Math.min(totalRows - 1, Math.max(startRow, endRow));
    if (normalizedEnd < normalizedStart) {
      return null;
    }

    return [normalizedStart, normalizedEnd] as const;
  }

  private async finalizeDeletePlan(
    context: IExecutionContext,
    plan: PreparedDeletePlan,
    persist: DeletePersistOutcome,
    deletionOperationId: string,
    pluginExecution?: RecordWritePluginExecution
  ): Promise<Result<DeleteByRangeResult, DomainError>> {
    const { recordSnapshots, events } = persist;
    const undoRedoResult = await this.recordBulkDeleteService.recordUndoEntry(
      context,
      plan.table,
      recordSnapshots,
      recordSnapshots.map((snapshot) => snapshot.id),
      undefined,
      deletionOperationId
    );
    if (undoRedoResult.isErr()) {
      return err(undoRedoResult.error);
    }

    if (pluginExecution) {
      await pluginExecution.afterCommit();
    }

    return ok({
      deletedCount: recordSnapshots.length,
      deletedRecordIds: recordSnapshots.map((snapshot) => snapshot.id),
      events,
    });
  }

  private resolveDeletePreReadProjectionFieldIds(table: Table): ReadonlyArray<FieldId> {
    return [table.primaryFieldId()];
  }

  private createProgressEvent(
    phase: DeleteByRangeStreamProgressEvent['phase'],
    totalCount: number,
    deletedCount: number,
    batchDeletedCount: number,
    batchIndex: number
  ): DeleteByRangeStreamProgressEvent {
    return {
      id: 'progress',
      phase,
      batchIndex,
      totalCount,
      deletedCount,
      batchDeletedCount,
    };
  }

  private createDeletePluginOrchestration(
    input: DeletePluginOrchestration
  ): DeletePluginOrchestration {
    return input;
  }

  private createDoneEvent(
    result: DeleteByRangeResult,
    totalCount: number = result.deletedCount
  ): DeleteByRangeStreamDoneEvent {
    return {
      id: 'done',
      totalCount,
      deletedCount: result.deletedCount,
      data: {
        deletedCount: result.deletedCount,
        deletedRecordIds: [...result.deletedRecordIds],
      },
    };
  }

  private createErrorEvent(
    error: DomainError,
    details: Omit<DeleteByRangeStreamErrorEvent, 'id' | 'message' | 'code' | 'localization'>
  ): DeleteByRangeStreamErrorEvent {
    return {
      id: 'error',
      ...details,
      code: error.code,
      message: error.message,
      ...(error.localization && { localization: error.localization }),
    };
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
