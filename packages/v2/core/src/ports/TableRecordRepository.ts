import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type { IRecordRemovalReason } from '../domain/table/events/RecordsDeleted';
import type { RecordId } from '../domain/table/records/RecordId';
import type { RecordInsertOrder } from '../domain/table/records/RecordInsertOrder';
import type { RecordUpdateResult } from '../domain/table/records/RecordUpdateResult';
import type { ITableRecordConditionSpecVisitor } from '../domain/table/records/specs/ITableRecordConditionSpecVisitor';
import type { ICellValueSpec } from '../domain/table/records/specs/values/ICellValueSpecVisitor';
import type { TableRecord } from '../domain/table/records/TableRecord';
import type { Table } from '../domain/table/Table';
import type { TableId } from '../domain/table/TableId';
import type { IBatchMutationOrchestration } from './BatchMutationOrchestration';
import type { IExecutionContext } from './ExecutionContext';
import type { TableRecordReadModel } from './TableRecordReadModel';
import type { UndoRedoArchiveTrashRow } from './UndoRedoStore';

export type RecordActorAttribution = Pick<
  TableRecordReadModel,
  'createdByActorType' | 'createdByActorId' | 'lastModifiedByActorType' | 'lastModifiedByActorId'
>;

export interface RecordStoredSnapshot {
  /** Stringified record id from storage. */
  recordId: string;
  /** Stored field payload keyed by field id. */
  fields: Readonly<Record<string, unknown>>;
  /** Stored version captured from __version when available. */
  version?: number;
  /** Preserve per-view row-order snapshot when available. */
  orders?: Readonly<Record<string, number>>;
  autoNumber?: number;
  createdTime?: string;
  createdBy?: string;
  lastModifiedTime?: string;
  lastModifiedBy?: string;
  readonly createdByActorType?: NonNullable<IExecutionContext['initiator']>['type'] | null;
  readonly createdByActorId?: string | null;
  readonly lastModifiedByActorType?: NonNullable<IExecutionContext['initiator']>['type'] | null;
  readonly lastModifiedByActorId?: string | null;
}

export interface RecordUpdateSnapshot {
  /** Stored row image captured before the update statement. */
  previous: RecordStoredSnapshot;
  /** Stored row image captured after the update mutation finishes. */
  current: RecordStoredSnapshot;
  oldVersion: number;
  newVersion: number;
}

/**
 * Result of single record mutation operations (insert/update).
 * Contains computed field values that were updated as part of the operation.
 */
export interface RecordMutationResult {
  /** Actual persisted attribution frozen by the mutation transaction, including no-ops. */
  readonly recordActors?: RecordActorAttribution;
  /**
   * Whether the repository actually persisted a storage mutation.
   *
   * `false` is distinct from a missing snapshot: it means the requested mutation
   * was skipped because storage already matched the desired state.
   */
  mutationApplied?: boolean;

  /**
   * Final stored values for fields changed by this operation.
   * Map of fieldId -> persisted newValue.
   */
  changedFields?: ReadonlyMap<string, unknown>;

  /**
   * Computed field values that were updated during this operation.
   * Map of fieldId -> newValue.
   * Undefined if no computed fields were updated or if computed updates
   * are processed asynchronously.
   */
  computedChanges?: ReadonlyMap<string, unknown>;

  /**
   * Stored snapshot for insert/restore-style mutations after persistence completes.
   */
  recordSnapshot?: RecordStoredSnapshot;

  /**
   * Stored snapshot captured before an update statement is applied.
   */
  updateSnapshot?: RecordUpdateSnapshot;
}

/**
 * Result of batch record mutation operations (insertMany).
 * Contains computed field values for each record that was updated.
 */
export interface BatchRecordMutationResult {
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  /**
   * Map of recordId -> changed field values persisted for that record.
   * Each entry contains fieldId -> newValue mappings for fields changed by the operation.
   */
  changedFieldsByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;

  /**
   * Map of recordId -> computed field changes.
   * Each entry contains fieldId -> newValue mappings for that record.
   * Records without computed changes may be omitted.
   */
  computedChangesByRecord?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;

  /**
   * Map of recordId -> view order values.
   * Each entry contains viewId -> order mappings for that record.
   * Used for undo/redo operations to restore record positions.
   */
  recordOrders?: ReadonlyMap<string, Record<string, number>>;

  /**
   * Stored snapshots for records after persistence completes.
   */
  recordSnapshots?: ReadonlyArray<RecordStoredSnapshot>;
}

/**
 * Progress information for streaming insert operations.
 */
export interface InsertManyStreamProgress {
  /** Current batch index (0-based) */
  batchIndex: number;
  /** Number of records inserted in this batch */
  insertedCount: number;
  /** Total number of records inserted so far */
  totalInserted: number;
  /** Record orders from this batch (recordId -> viewId -> order) */
  recordOrders?: ReadonlyMap<string, Record<string, number>>;
}

/**
 * Options for streaming insert operations.
 */
export interface InsertManyStreamOptions {
  /**
   * Batch write orchestration metadata for realtime/computed projection grouping.
   */
  orchestration?: IBatchMutationOrchestration;

  /** Same-transaction owned schema IDs, forwarded to each inserted batch's computed planner. */
  scopedPendingTableIds?: ReadonlyArray<TableId>;

  /**
   * Callback invoked after the corresponding yielded batch is persisted.
   * `batchIndex` follows the source iterable emission order so callers can
   * safely align per-batch metadata with callback invocations.
   */
  onBatchInserted?: (progress: InsertManyStreamProgress) => void;
  /**
   * When true, computed field updates run after the data transaction commits
   * rather than inline after each inserted batch. Implementations stage only
   * bounded seed batches, not the complete imported record objects.
   *
   * Default: false (computed updates run inline after each batch)
   */
  deferComputedUpdates?: boolean;

  /**
   * When true with `deferComputedUpdates`, deferred computed work is enqueued
   * into the computed outbox in the same transaction instead of being started
   * as a legacy async compute call.
   */
  enqueueDeferredComputedUpdates?: boolean;

  /**
   * When true, computed field updates are skipped entirely for this stream.
   * Callers that restore raw data can run a separate full backfill after all
   * related tables and junction rows are present.
   */
  skipComputedUpdates?: boolean;

  /**
   * When true, adapters may skip returning per-field changed values for each
   * inserted record. Restore-style callers that only need persistence/progress
   * can avoid sending large inserted values back over the database connection.
   */
  skipChangedFields?: boolean;
}

/**
 * Result of streaming insert operations.
 */
export interface InsertManyStreamResult {
  /** Total number of records inserted */
  totalInserted: number;
}

export interface InsertManyStreamBatch {
  /** Optional table snapshot for this batch when field metadata changed mid-stream. */
  table?: Table;
  /** Records to insert for this batch. */
  records: ReadonlyArray<TableRecord>;
  /** Optional system/raw column restore values for records in this batch. */
  restoreRecordsById?: ReadonlyMap<string, RecordRestoreSystemValues>;
}

export type InsertManyStreamBatchInput = ReadonlyArray<TableRecord> | InsertManyStreamBatch;

export const isInsertManyStreamBatch = (
  batch: InsertManyStreamBatchInput
): batch is InsertManyStreamBatch =>
  typeof batch === 'object' && batch != null && 'records' in batch;

/**
 * Result of bulk update operations driven by a filter specification.
 */
export interface UpdateManyResult {
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  /** Total number of records updated */
  totalUpdated: number;
  /** IDs of records updated by the statement */
  updatedRecordIds: ReadonlyArray<RecordId>;
  /** Per-record snapshot captured directly by the bulk update statement. */
  updatedRecords: ReadonlyArray<{
    recordId: RecordId;
    oldVersion: number;
    newVersion: number;
    oldFieldValues: Readonly<Record<string, unknown>>;
    /** Persisted values normalized by storage, such as SQL-filled link titles. */
    changedFields?: ReadonlyMap<string, unknown>;
  }>;
  /** Rows matched by the selector, including rows whose values were already equal. */
  readonly matchedCount?: number;
}

/**
 * Where a window of matching record ids starts and how many ids it may hold.
 */
export interface MatchingRecordIdWindowRequest {
  /** Exclusive lower bound on the record id, in storage record id order. */
  readonly afterRecordId?: string;
  /** Most ids the window returns. */
  readonly limit: number;
}

/**
 * Ids of rows that matched a condition when read, in storage record id order.
 */
export interface MatchingRecordIdWindow {
  readonly recordIds: ReadonlyArray<string>;
  /** Whether rows after the last returned id matched as well. */
  readonly hasMore: boolean;
}

/**
 * Progress information for streaming update operations.
 */
export interface UpdateManyStreamProgress {
  /** Current batch index (0-based) */
  batchIndex: number;
  /** Number of records updated in this batch */
  updatedCount: number;
  /** Total number of records updated so far */
  totalUpdated: number;
  /** Those of this batch, as {@link UpdateManyStreamResult.updatedRecords} has them. */
  updatedRecords: UpdateManyStreamResult['updatedRecords'];
}

/**
 * Options for streaming update operations.
 */
export interface UpdateManyStreamOptions {
  /**
   * Batch write orchestration metadata for realtime/computed projection grouping.
   */
  orchestration?: IBatchMutationOrchestration;

  /**
   * Pending schemas successfully changed by this same transaction before the write.
   * Computed planning may include only these owned tables; other pending tables stay excluded.
   * This scope must not outlive the schema-owning transaction/chunk.
   */
  scopedPendingTableIds?: ReadonlyArray<TableId>;

  /** Callback invoked after each batch is updated */
  onBatchUpdated?: (progress: UpdateManyStreamProgress) => void;

  /**
   * For a stream that may have more than fits in memory. What a batch wrote is let go of once
   * `onBatchUpdated` had it: `updatedRecords` of the result is empty, and `recordActorsByRecord`
   * absent. The old values that conditional fields are matched by are kept only up to a limit.
   * Past it there are none, and those fields are computed for all of their records.
   */
  unbounded?: boolean;

  /**
   * When true, computed field updates are deferred to a background worker
   * instead of being processed inline after the streamed update batches.
   */
  deferComputedUpdates?: boolean;

  /**
   * When true with `deferComputedUpdates`, deferred computed work is enqueued
   * into the computed outbox in the same transaction.
   */
  enqueueDeferredComputedUpdates?: boolean;

  /**
   * When true, computed field updates are skipped entirely for this stream.
   */
  skipComputedUpdates?: boolean;

  /** Restore complete link cells under a write scope bounded by their tables, regardless of fan-out. */
  restoreLinkCells?: boolean;
  /** Positions captured before a two-way field deletion, keyed by the restored edge. */
  snapshotLinkOrder?: (recordId: string, fieldId: string, targetId: string) => number | undefined;

  /**
   * When true, generate SQL to fill missing link titles by JOINing
   * the foreign table's primary field.
   */
  fillLinkTitles?: boolean;

  /**
   * Foreign tables referenced by missing-title link payloads.
   */
  fillLinkTitleForeignTables?: ReadonlyMap<string, Table>;

  /**
   * When true, link fields in the batch are known to have no existing persisted
   * relation state, so adapters can skip loading old link ids while collecting
   * relation impact.
   */
  assumeEmptyLinkState?: boolean;
}

/**
 * Result of streaming update operations.
 */
export interface UpdateManyStreamResult {
  readonly recordActorsByRecord?: ReadonlyMap<string, RecordActorAttribution>;
  /** Total number of records updated */
  totalUpdated: number;
  /** Main statement before/after snapshots captured for each row actually updated by SQL. */
  updatedRecords: ReadonlyArray<{
    recordId: RecordId;
    oldVersion: number;
    newVersion: number;
    /**
     * Authoritative before-values for every mutable field requested for this row.
     * Empty cells must be present as null; an absent key is incomplete capture,
     * not permission to reconstruct the old value from a planning pre-read.
     */
    oldFieldValues: Readonly<Record<string, unknown>>;
    /** Persisted values normalized by storage, such as SQL-filled link titles. */
    changedFields?: ReadonlyMap<string, unknown>;
  }>;
}

export interface DeleteManyStreamProgress {
  /** Current batch index (0-based) */
  batchIndex: number;
  /** Number of records deleted in this batch */
  deletedCount: number;
  /** Total number of records deleted so far */
  totalDeleted: number;
}

export interface DeleteManyStreamOptions {
  /** Callback invoked after each batch is deleted */
  onBatchDeleted?: (progress: DeleteManyStreamProgress) => void;
}

export interface DeleteManyStreamResult {
  /** Total number of records deleted */
  totalDeleted: number;
}

export interface DeleteManyResult {
  /** Actual deleted row count when supplied by persistence, independent of snapshot capture. */
  deletedCount?: number;
  /** Stored snapshots captured before deletion. */
  deletedRecords?: ReadonlyArray<RecordStoredSnapshot>;
}

export const hasDeletedRecordSnapshots = (
  result: DeleteManyResult
): result is DeleteManyResult & { deletedRecords: ReadonlyArray<RecordStoredSnapshot> } =>
  typeof result === 'object' &&
  result != null &&
  Array.isArray((result as { deletedRecords?: unknown }).deletedRecords);

export interface UpdateManyStreamBatch {
  /** Optional table snapshot for this batch when field metadata changed mid-stream. */
  table?: Table;
  /** Resolved record updates to persist for this batch. */
  updates: ReadonlyArray<RecordUpdateResult>;
}

export type UpdateManyStreamBatchInput = ReadonlyArray<RecordUpdateResult> | UpdateManyStreamBatch;

export const isUpdateManyStreamBatch = (
  batch: UpdateManyStreamBatchInput
): batch is UpdateManyStreamBatch =>
  typeof batch === 'object' && batch != null && 'updates' in batch;

export interface RecordRestoreSystemValues {
  /** Preserve legacy record identity fields during undo/redo restore. */
  version?: number;
  autoNumber?: number;
  createdTime?: string;
  createdBy?: string;
  /** Only a trusted server-owned snapshot may restore created attribution. */
  readonly createdByActor?: IExecutionContext['initiator'] | null;
  lastModifiedTime?: string | null;
  lastModifiedBy?: string | null;
  /** Preserve per-view row-order snapshot during undo/redo restore. */
  orders?: Readonly<Record<string, number>>;
  /** Historical order for a view whose manual order column was absent at capture. */
  defaultOrder?: number;
  /**
   * Preserve raw storage columns during bulk restore/import.
   * Used by `.tea` imports for db-field columns and relation/order helper columns
   * that are not represented as editable domain field values.
   * Actor columns are reserved and must never be supplied through this map.
   */
  extraColumnValues?: Readonly<Record<string, unknown>>;
}

/**
 * Options for insert operations.
 */
export interface InsertOptions {
  /**
   * Batch write orchestration metadata for realtime/computed projection grouping.
   */
  orchestration?: IBatchMutationOrchestration;

  /** Transaction-owned pending schema IDs for computed planning; never a global pending bypass. */
  scopedPendingTableIds?: ReadonlyArray<TableId>;

  /**
   * Optional ordering specification for the inserted record(s).
   * When provided, records will be positioned relative to an anchor record
   * in the specified view, rather than appending to the end.
   */
  order?: RecordInsertOrder;

  /**
   * Optional system column overrides used by undo/redo restore.
   * Keys are stringified record ids.
   */
  restoreRecordsById?: ReadonlyMap<string, RecordRestoreSystemValues>;

  /**
   * When true, computed field updates are skipped for this insert call so the
   * caller can run computed updates once after same-transaction link restoration.
   */
  skipComputedUpdates?: boolean;

  /**
   * When true, computed planning for this insert may include tables whose
   * schema/data provisioning is still pending. Used by create-table flows while
   * inserting initial records before the table is marked ready.
   */
  allowPendingTableProvisionForComputedUpdates?: boolean;

  /**
   * Optional record ids whose table trash metadata should be removed within
   * the same transaction after the records are restored.
   */
  cleanupTrashRecordIds?: ReadonlyArray<string>;
  deletionOperationId?: string;

  /** IDs rejected by the delete-undo purge guard whose stale indexes must be removed. */
  discardedTrashIndexRecordIds?: ReadonlyArray<string>;

  /**
   * Optional record ids whose attachments_table reference rows must be deleted
   * BEFORE the insert writes new ones (restore of archived records: archiving kept
   * the reference rows and the insert rebuilds them — skipping the cleanup would
   * double-count attachment usage).
   */
  cleanupAttachmentRefRecordIds?: ReadonlyArray<string>;

  /**
   * When true, generate SQL to fill missing link titles by JOINing
   * the foreign table's primary field. Used in typecast mode when
   * API clients provide link IDs without titles.
   */
  fillLinkTitles?: boolean;

  /**
   * Foreign tables referenced by missing-title link payloads.
   * Repository adapters use the real foreign db_table_name/db_field_name
   * instead of assuming physical names match table ids.
   */
  fillLinkTitleForeignTables?: ReadonlyMap<string, Table>;
}

export interface UpdateOptions {
  /**
   * Optional optimistic-concurrency guard.
   *
   * The adapter must apply the mutation only when the stored __version equals
   * this value and report mutationApplied=false on a mismatch.
   */
  expectedVersion?: number;

  /**
   * Batch write orchestration metadata for realtime/computed projection grouping.
   */
  orchestration?: IBatchMutationOrchestration;

  /**
   * When true, computed field updates are deferred to a background worker
   * instead of being processed inline after the update statement.
   */
  deferComputedUpdates?: boolean;

  /**
   * When true with `deferComputedUpdates`, deferred computed work is enqueued
   * into the computed outbox in the same transaction.
   */
  enqueueDeferredComputedUpdates?: boolean;

  /**
   * When true, computed field updates are skipped entirely for this update.
   */
  skipComputedUpdates?: boolean;

  /**
   * When true, generate SQL to fill missing link titles by JOINing
   * the foreign table's primary field.
   */
  fillLinkTitles?: boolean;

  /**
   * Foreign tables referenced by missing-title link payloads.
   */
  fillLinkTitleForeignTables?: ReadonlyMap<string, Table>;

  /**
   * Bounded write: the selector statement fails with `db.lock_timeout` or
   * `db.statement_timeout` instead of waiting long on row locks or running long.
   * For writes committed in batches, where one stuck batch should stop the write
   * rather than hold it open. The bounds belong to the adapter.
   */
  boundedWrite?: boolean;
}

export interface DeleteManyOptions {
  /**
   * Bounded write: the delete's locking and rewriting statements fail with
   * `db.lock_timeout` or `db.statement_timeout` instead of waiting long on row
   * locks or running long. The bounds belong to the adapter.
   */
  boundedWrite?: boolean;
}

/**
 * Column mapping for server-side table row duplication (`INSERT … SELECT`).
 * `sourceSql` is a SQL expression (quoted column or constant like `1`).
 */
export type PhysicalTableDuplicateColumn = {
  readonly targetColumn: string;
  readonly sourceSql: string;
};

/**
 * Junction (or multi-host) table copy: `INSERT INTO target (self, foreign)
 * SELECT self, foreign FROM source`. Used for manyMany / one-way oneMany links.
 */
export type PhysicalJunctionCopy = {
  readonly sourceJunctionTable: string;
  readonly targetJunctionTable: string;
  readonly sourceSelfKey: string;
  readonly sourceForeignKey: string;
  readonly targetSelfKey: string;
  readonly targetForeignKey: string;
};

/**
 * Plan for copying rows between two physical tables in the same database
 * without hydrating domain records.
 */
export type PhysicalTableDuplicatePlan = {
  readonly sourceTableId: TableId;
  readonly sourceTableName: string;
  readonly targetTableName: string;
  readonly columns: ReadonlyArray<PhysicalTableDuplicateColumn>;
  /**
   * Target view-order columns (`__row_{viewId}`) that must exist before copy.
   */
  readonly ensureTargetOrderColumns: ReadonlyArray<string>;
  /**
   * Optional junction/host-table copies for external link storage (T6156).
   */
  readonly junctionCopies: ReadonlyArray<PhysicalJunctionCopy>;
};

export type PhysicalTableDuplicateResult = {
  readonly rowCount: number;
  readonly recordIds: ReadonlyArray<string>;
};

export interface ITableRecordRepository {
  insert(
    context: IExecutionContext,
    table: Table,
    record: TableRecord,
    options?: InsertOptions
  ): Promise<Result<RecordMutationResult, DomainError>>;
  insertMany(
    context: IExecutionContext,
    table: Table,
    records: ReadonlyArray<TableRecord>,
    options?: InsertOptions
  ): Promise<Result<BatchRecordMutationResult, DomainError>>;

  /**
   * Copy rows from a source physical table into a target table via a single
   * server-side `INSERT … SELECT` (no per-row domain hydration).
   *
   * Used by table duplicate for bulk data clone when the plan is fully
   * expressible in SQL (column remap, constants). Callers are responsible for
   * building a safe plan (excluding computed/button columns, remapping view
   * order columns, etc.).
   */
  duplicatePhysicalRows(
    context: IExecutionContext,
    plan: PhysicalTableDuplicatePlan,
    targetTable: Table
  ): Promise<Result<PhysicalTableDuplicateResult, DomainError>>;

  /**
   * Insert records from a streaming/batched source.
   *
   * This method is memory-friendly for large record sets:
   * - Consumes batches from the iterable one at a time
   * - Only keeps one batch in memory during processing
   * - Reports progress via optional callback
   * - Supports both sync and async iterables (for URL/stream sources)
   *
   * @param context - Execution context (may contain transaction)
   * @param table - Target table
   * @param batches - Iterable or AsyncIterable of record batches to insert
   * @param options - Optional configuration including progress callback
   * @returns Result with total inserted count or error
   */
  insertManyStream(
    context: IExecutionContext,
    table: Table,
    batches: Iterable<InsertManyStreamBatchInput> | AsyncIterable<InsertManyStreamBatchInput>,
    options?: InsertManyStreamOptions
  ): Promise<Result<InsertManyStreamResult, DomainError>>;

  /**
   * Update a single record using a mutation specification.
   *
   * The mutation spec describes what changes to apply to the record.
   * Repository adapters convert the spec into optimized SQL statements
   * (e.g., atomic increments, junction table updates for links).
   *
   * @param context - Execution context (may contain transaction)
   * @param table - Target table
   * @param recordId - ID of the record to update
   * @param mutateSpec - Specification describing the mutations to apply
   * @returns Result with computed changes or error
   */
  updateOne(
    context: IExecutionContext,
    table: Table,
    recordId: RecordId,
    mutateSpec: ICellValueSpec,
    options?: UpdateOptions
  ): Promise<Result<RecordMutationResult, DomainError>>;

  /**
   * Update multiple records matching a filter specification using a single mutate spec.
   *
   * Repository adapters are expected to translate this into an efficient
   * `UPDATE ... SET ... WHERE ... RETURNING __id` statement when possible.
   *
   * @param context - Execution context (may contain transaction)
   * @param table - Target table
   * @param spec - Filter specification describing which records to update
   * @param mutateSpec - Specification describing the mutations to apply
   * @returns Result with updated count and updated record ids or error
   */
  updateMany(
    context: IExecutionContext,
    table: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    mutateSpec: ICellValueSpec,
    options?: UpdateOptions
  ): Promise<Result<UpdateManyResult, DomainError>>;

  /**
   * Update multiple records from a streaming/batched source.
   *
   * This method is memory-friendly for bulk updates:
   * - Consumes batches of RecordUpdateResult from the generator
   * - Uses batch SQL (UPDATE ... FROM VALUES) for efficiency
   * - Only keeps one batch in memory during processing
   * - Reports progress via optional callback
   * - Triggers computed field updates after all batches complete
   *
   * @param context - Execution context (may contain transaction)
   * @param table - Target table
   * @param batches - Generator yielding batches of RecordUpdateResult (from Table.updateRecordsStream)
   * @param options - Optional configuration including progress callback
   * @returns Result with total updated count or error
   */
  updateManyStream(
    context: IExecutionContext,
    table: Table,
    batches:
      | Iterable<Result<UpdateManyStreamBatchInput, DomainError>>
      | AsyncIterable<Result<UpdateManyStreamBatchInput, DomainError>>,
    options?: UpdateManyStreamOptions
  ): Promise<Result<UpdateManyStreamResult, DomainError>>;

  deleteMany(
    context: IExecutionContext,
    table: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    options?: DeleteManyOptions
  ): Promise<Result<DeleteManyResult, DomainError>>;

  deleteManyStream(
    context: IExecutionContext,
    table: Table,
    recordIdBatches: Iterable<ReadonlyArray<RecordId>> | AsyncIterable<ReadonlyArray<RecordId>>,
    options?: DeleteManyStreamOptions
  ): Promise<Result<DeleteManyStreamResult, DomainError>>;

  /**
   * Optional: insert archive snapshot rows into record_trash (reason 'archived').
   * Used by the redo replay of an archive operation to re-persist the snapshot
   * (write-ahead, inside the delete transaction) that the undo removed.
   */
  insertArchiveTrashRows?(
    context: IExecutionContext,
    table: Table,
    rows: ReadonlyArray<ArchiveTrashRowInput>
  ): Promise<Result<void, DomainError>>;

  /**
   * Optional: index deleted ids in table_trash for restorePurgeGuard. The NestJS
   * RecordsDeleted projection fills record_trash in the same data transaction.
   */
  insertDeletedTrashRows?(
    context: IExecutionContext,
    table: Table,
    input: DeletedTrashMarkerInput
  ): Promise<Result<void, DomainError>>;

  /**
   * Optional: of the given record ids, return those that still survive in trash.
   * Prefer record_trash rows with the given reason (markers or filled snapshots).
   * For reason 'deleted', if none of those rows exist yet, fall back to ids listed
   * in table_trash snapshots for legacy or index-only writes. A partial purge
   * must not be undone from a stale index.
   * Undo replay uses this to skip records whose trash disappeared after the
   * stack entry was written (purged, or restored through another path).
   */
  listTrashedRecordIds?(
    context: IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<string>,
    reason: IRecordRemovalReason,
    deletionOperationId?: string
  ): Promise<Result<ReadonlySet<string>, DomainError>>;

  recordDeleteUndoOutcome?(
    context: IExecutionContext,
    table: Table,
    deletionId: string | undefined,
    recordIds: ReadonlyArray<string>,
    outcome: 'restored' | 'alreadyPresent' | 'missing'
  ): Promise<Result<void, DomainError>>;

  /**
   * Optional: of the given record ids, return those that already exist in the
   * live table. Restore replay uses this so a retry does not insert the same
   * ids twice.
   */
  listExistingRecordIds?(
    context: IExecutionContext,
    table: Table,
    recordIds: ReadonlyArray<string>
  ): Promise<Result<ReadonlySet<string>, DomainError>>;

  /**
   * Optional: the next window of ids of rows matching `spec`, read without locking
   * them and evaluated like the `spec` of `updateMany`. A filter update reads its
   * matches in windows and then writes them by id, so one scan serves a whole
   * window instead of one scan per written page. Runs in the caller's data
   * transaction.
   */
  findMatchingRecordIds?(
    context: IExecutionContext,
    table: Table,
    spec: ISpecification<TableRecord, ITableRecordConditionSpecVisitor>,
    window: MatchingRecordIdWindowRequest
  ): Promise<Result<MatchingRecordIdWindow, DomainError>>;

  /**
   * Optional: second-phase link restore for self-referential link fields after
   * multi-chunk record inserts finish, avoiding foreign-key failures across
   * chunk boundaries during bulk or grouped undo.
   */
  restoreSelfReferentialLinks?(
    context: IExecutionContext,
    table: Table,
    records: ReadonlyArray<{
      readonly recordId: RecordId;
      readonly fields: Readonly<Record<string, unknown>>;
    }>,
    options?: RestoreSelfReferentialLinksOptions
  ): Promise<Result<ReadonlyArray<RestoredSelfReferentialLinkRecord>, DomainError>>;
}

export type RestoredSelfReferentialLinkChange = {
  readonly fieldId: string;
  readonly oldValue: unknown;
  readonly newValue: unknown;
};

export type RestoredSelfReferentialLinkRecord = {
  readonly recordId: string;
  readonly oldVersion: number;
  readonly newVersion: number;
  readonly changes: ReadonlyArray<RestoredSelfReferentialLinkChange>;
  readonly computedChanges?: ReadonlyMap<string, unknown>;
};

export type RestoreSelfReferentialLinksOptions = {
  readonly cleanupTrashRecordIds?: ReadonlyArray<string>;
  /**
   * Provided when Phase 1 `insertMany` ran in the same transaction with
   * `skipComputedUpdates: true`. Leaves `__version` at the inserted version,
   * runs `insert` computed updates once across `atomicInsertRecords` (merged
   * with restored self-links), and returns inline `computedChanges` for
   * `RecordsBatchCreated` without emitting duplicate update events.
   */
  readonly atomicInsertRecords?: ReadonlyArray<TableRecord>;
};

export type ArchiveTrashRowInput = UndoRedoArchiveTrashRow;

/**
 * Stub snapshot written with the delete transaction so restorePurgeGuard can
 * test existence without waiting for the full recycle-bin JSON payload.
 */
export const DELETED_RECORD_TRASH_MARKER_SNAPSHOT = '{}';

export type DeletedTrashMarkerInput = {
  readonly recordIds: ReadonlyArray<string>;
  readonly createdBy: string;
  readonly createdTime: string;
  readonly operationId?: string;
};
