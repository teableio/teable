import { err, ok, type Result } from 'neverthrow';

import { buildDeletedRecordSnapshot } from '../../commands/shared/buildDeletedRecordSnapshot';
import { DEFAULT_DELETE_STREAM_BATCH_SIZE } from '../../commands/shared/streamBatchSize';
import type { DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { measureJsonBytes } from '../../domain/shared/TableDataSafetyLimits';
import type { IDeletedRecordSnapshot } from '../../domain/table/events/RecordsDeleted';
import type { FieldId } from '../../domain/table/fields/FieldId';
import { FieldType } from '../../domain/table/fields/FieldType';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { RecordId } from '../../domain/table/records/RecordId';
import type { Table } from '../../domain/table/Table';
import type { ExecutionContextBackgroundTask } from '../../ports/ExecutionContext';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';

/**
 * Pure planning helpers for deleting records in batches of separate
 * transactions, shared by the range (grid) delete stream and the batched
 * conditional delete.
 */

const WIDE_TABLE_INITIAL_DELETE_STREAM_BATCH_SIZE = 50;
const MIN_ADAPTIVE_DELETE_STREAM_BATCH_SIZE = 5;
const MAX_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES = 3 * 1024 * 1024;
const UPSCALE_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES = 750 * 1024;

export const collectSelfReferentialLinkFieldIds = (table: Table): ReadonlyArray<FieldId> =>
  table
    .getFields()
    .filter(
      (field): field is LinkField =>
        field instanceof LinkField && field.foreignTableId().equals(table.id())
    )
    .map((field) => field.id());

const collectRequiredSelfReferentialLinkFieldIds = (table: Table): ReadonlyArray<string> =>
  table
    .getFields()
    .filter(
      (field): field is LinkField =>
        field instanceof LinkField &&
        field.foreignTableId().equals(table.id()) &&
        field.notNull().toBoolean()
    )
    .map((field) => field.id().toString());

const extractLinkedRecordIds = (value: unknown): ReadonlyArray<string> => {
  if (!value) {
    return [];
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    const ids: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        ids.push(item);
      } else if (item && typeof item === 'object' && 'id' in item) {
        const id = (item as { id?: unknown }).id;
        if (typeof id === 'string') {
          ids.push(id);
        }
      }
    }
    return ids;
  }
  if (typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === 'string' ? [id] : [];
  }
  return [];
};

export const orderTargetRecordIdsForRequiredSelfLinks = (
  table: Table,
  targetRecordIds: ReadonlyArray<RecordId>,
  selfLinkFieldsById: ReadonlyMap<string, Readonly<Record<string, unknown>>> | undefined
): {
  readonly orderedRecordIds: ReadonlyArray<RecordId>;
  readonly acyclicPrefixLength: number;
  readonly componentEnds: ReadonlyArray<number>;
} => {
  const requiredFieldIds = collectRequiredSelfReferentialLinkFieldIds(table);
  if (requiredFieldIds.length === 0 || !selfLinkFieldsById?.size || targetRecordIds.length <= 1) {
    return {
      orderedRecordIds: targetRecordIds,
      acyclicPrefixLength: targetRecordIds.length,
      componentEnds: [],
    };
  }

  const recordIdByString = new Map<string, RecordId>();
  const inDegree = new Map<string, number>();
  const dependsOn = new Map<string, Set<string>>();

  for (const recordId of targetRecordIds) {
    const idStr = recordId.toString();
    recordIdByString.set(idStr, recordId);
    inDegree.set(idStr, 0);
  }

  for (const recordId of targetRecordIds) {
    const sourceId = recordId.toString();
    const fields = selfLinkFieldsById.get(sourceId);
    if (!fields) continue;
    let targets = dependsOn.get(sourceId);
    for (const fieldId of requiredFieldIds) {
      for (const linkedId of extractLinkedRecordIds(fields[fieldId])) {
        if (linkedId === sourceId || !recordIdByString.has(linkedId)) {
          continue;
        }
        if (!targets) {
          targets = new Set<string>();
          dependsOn.set(sourceId, targets);
        }
        if (!targets.has(linkedId)) {
          targets.add(linkedId);
          inDegree.set(linkedId, (inDegree.get(linkedId) ?? 0) + 1);
        }
      }
    }
  }

  const queue: string[] = [];
  for (const recordId of targetRecordIds) {
    const idStr = recordId.toString();
    if ((inDegree.get(idStr) ?? 0) === 0) {
      queue.push(idStr);
    }
  }

  const orderedRecordIds: RecordId[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    orderedRecordIds.push(recordIdByString.get(current)!);
    const targets = dependsOn.get(current);
    if (!targets) continue;
    for (const target of targets) {
      const nextDegree = (inDegree.get(target) ?? 0) - 1;
      inDegree.set(target, nextDegree);
      if (nextDegree === 0) {
        queue.push(target);
      }
    }
  }

  const acyclicPrefixLength = orderedRecordIds.length;
  const componentEnds =
    acyclicPrefixLength < targetRecordIds.length
      ? appendRemainingDependencyComponents(dependsOn, inDegree, recordIdByString, orderedRecordIds)
      : [];

  return { orderedRecordIds, acyclicPrefixLength, componentEnds };
};

/** Append strongly connected components in source-before-target order. */
const appendRemainingDependencyComponents = (
  dependsOn: ReadonlyMap<string, ReadonlySet<string>>,
  inDegree: ReadonlyMap<string, number>,
  recordIdByString: ReadonlyMap<string, RecordId>,
  orderedRecordIds: RecordId[]
): number[] => {
  // Iterative Kosaraju on Kahn's remainder avoids recursive stacks on large cycles.
  const dependents = new Map<string, string[]>();
  const finished: string[] = [];
  const seen = new Set<string>();
  const stack: Array<{ id: string; targets: Iterator<string, undefined> | undefined }> = [];
  for (const [root, degree] of inDegree) {
    if (degree === 0 || seen.has(root)) continue;
    seen.add(root);
    stack.push({ id: root, targets: dependsOn.get(root)?.values() });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const next = frame.targets?.next();
      if (!next || next.done) {
        finished.push(frame.id);
        stack.pop();
        continue;
      }
      const target = next.value;
      if (inDegree.get(target) === 0) continue;
      const sources = dependents.get(target);
      if (sources) sources.push(frame.id);
      else dependents.set(target, [frame.id]);
      if (!seen.has(target)) {
        seen.add(target);
        stack.push({ id: target, targets: dependsOn.get(target)?.values() });
      }
    }
  }

  // Walk the reversed edges in decreasing finish order. Consume `seen` as we assign rows.
  const componentEnds: number[] = [];
  const pending: string[] = [];
  for (let index = finished.length - 1; index >= 0; index--) {
    const root = finished[index]!;
    if (!seen.delete(root)) continue;
    pending.push(root);
    while (pending.length > 0) {
      const id = pending.pop()!;
      orderedRecordIds.push(recordIdByString.get(id)!);
      const sources = dependents.get(id);
      if (!sources) continue;
      for (const source of sources) {
        if (seen.delete(source)) pending.push(source);
      }
    }
    componentEnds.push(orderedRecordIds.length);
  }
  return componentEnds;
};

export const resolveInitialAdaptiveBatchSize = (
  table: Table,
  planBatchSize: number,
  totalCount: number,
  explicitBatchSize: number | undefined
): number => {
  // Keep lightweight deletes (<= 200 rows) in a single atomic transaction
  // even on wide tables so partial failures roll back cleanly.
  if (explicitBatchSize !== undefined || totalCount <= DEFAULT_DELETE_STREAM_BATCH_SIZE) {
    return planBatchSize;
  }
  const hasWideField = table
    .getFields()
    .some(
      (field) =>
        field.type().equals(FieldType.longText()) || field.type().equals(FieldType.attachment())
    );
  return hasWideField
    ? Math.min(planBatchSize, WIDE_TABLE_INITIAL_DELETE_STREAM_BATCH_SIZE)
    : planBatchSize;
};

export const drainBackgroundTasks = async (
  tasks: ReadonlyArray<ExecutionContextBackgroundTask>
): Promise<void> => {
  if (tasks.length === 0) {
    return;
  }
  await Promise.allSettled(tasks.map((task) => Promise.resolve().then(() => task())));
};

/**
 * Next batch size from the snapshot bytes of the batch just deleted: a batch
 * above 3MB of snapshots shrinks, a small full batch grows, up to `maxBatchSize`
 * (the grid's 200 rows unless the caller sets its own cap).
 */
export const computeNextAdaptiveChunkSize = (
  recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>,
  currentBatchSize: number,
  maxBatchSize: number = DEFAULT_DELETE_STREAM_BATCH_SIZE
): number => {
  if (recordSnapshots.length === 0) {
    return currentBatchSize;
  }
  const snapshotBytes = measureJsonBytes(recordSnapshots);
  const avgRowBytes = Math.max(1, Math.ceil(snapshotBytes / recordSnapshots.length));
  if (snapshotBytes > MAX_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES) {
    const scaled = Math.floor(MAX_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES / avgRowBytes);
    return Math.max(MIN_ADAPTIVE_DELETE_STREAM_BATCH_SIZE, Math.min(maxBatchSize, scaled));
  }
  if (
    snapshotBytes < UPSCALE_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES &&
    currentBatchSize < maxBatchSize &&
    recordSnapshots.length >= currentBatchSize
  ) {
    const scaled = Math.floor(UPSCALE_DELETE_STREAM_CHUNK_SNAPSHOT_BYTES / avgRowBytes);
    return Math.min(maxBatchSize, Math.max(currentBatchSize * 2, scaled));
  }
  return currentBatchSize;
};

export type SelfLinkSnapshotPatch = {
  readonly fieldIds: ReadonlyArray<FieldId>;
  readonly byRecordId?: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
};

export type PreparedDeleteChunk = {
  readonly batchIndex: number;
  readonly recordIds: ReadonlyArray<RecordId>;
  readonly deletedRecordIds: ReadonlyArray<string>;
  readonly recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>;
  /** Loaded rows that remain in the table and must advance later chunk offsets. */
  readonly skippedRowCount: number;
};

export type DeletePluginOrchestration = {
  readonly mode: 'direct' | 'stream';
  readonly scope: 'operation' | 'chunk';
  readonly operationId: string;
  readonly totalRecordCount: number;
  readonly totalChunkCount: number;
  readonly chunkIndex?: number;
};

export type DeletePersistOutcome = {
  readonly recordSnapshots: ReadonlyArray<IDeletedRecordSnapshot>;
  readonly events: ReadonlyArray<IDomainEvent>;
};

export const prepareDeleteChunkFromRecords = (
  table: Table,
  batchIndex: number,
  records: ReadonlyArray<TableRecordReadModel>,
  excludedRecordIds?: ReadonlySet<string>,
  options?: { includeFallbackSnapshots?: boolean }
): Result<PreparedDeleteChunk, DomainError> => {
  const recordIds: RecordId[] = [];
  const deletedRecordIds: string[] = [];
  const recordSnapshots: IDeletedRecordSnapshot[] = [];
  const includeFallbackSnapshots = options?.includeFallbackSnapshots ?? true;
  for (const record of records) {
    if (excludedRecordIds?.has(record.id)) {
      continue;
    }
    const recordIdResult = RecordId.forLookup(record.id);
    if (recordIdResult.isErr()) return err(recordIdResult.error);
    recordIds.push(recordIdResult.value);
    deletedRecordIds.push(record.id);
    if (includeFallbackSnapshots) {
      recordSnapshots.push(buildDeletedRecordSnapshot(table, record));
    }
  }

  return ok({
    batchIndex,
    recordIds,
    deletedRecordIds,
    recordSnapshots,
    skippedRowCount: records.length - recordIds.length,
  });
};

/**
 * Walks target ids ordered by `orderTargetRecordIdsForRequiredSelfLinks` in
 * batches. Ids before the acyclic prefix end are cut at the batch size; a
 * required self-link component after it is never split, even when it is larger
 * than a batch.
 */
export class RecordIdBatchCursor {
  private idCursor = 0;
  private componentCursor = 0;

  constructor(
    private readonly orderedRecordIds: ReadonlyArray<RecordId>,
    private readonly acyclicPrefixLength: number,
    private readonly componentEnds: ReadonlyArray<number>
  ) {}

  static create(
    table: Table,
    targetRecordIds: ReadonlyArray<RecordId>,
    selfLinkFieldsById: ReadonlyMap<string, Readonly<Record<string, unknown>>> | undefined
  ): RecordIdBatchCursor {
    const { orderedRecordIds, acyclicPrefixLength, componentEnds } =
      orderTargetRecordIdsForRequiredSelfLinks(table, targetRecordIds, selfLinkFieldsById);
    return new RecordIdBatchCursor(orderedRecordIds, acyclicPrefixLength, componentEnds);
  }

  hasMore(): boolean {
    return this.idCursor < this.orderedRecordIds.length;
  }

  /** Ids not yet handed out. */
  remaining(): number {
    return this.orderedRecordIds.length - this.idCursor;
  }

  next(batchSize: number): ReadonlyArray<RecordId> {
    const batchEnd = this.idCursor + batchSize;
    let nextSliceEnd: number;
    if (this.idCursor < this.acyclicPrefixLength) {
      nextSliceEnd = Math.min(batchEnd, this.acyclicPrefixLength);
    } else {
      // A required-link component is indivisible, even when it exceeds the batch size.
      nextSliceEnd = this.componentEnds[this.componentCursor++]!;
      while (
        this.componentCursor < this.componentEnds.length &&
        this.componentEnds[this.componentCursor]! <= batchEnd
      ) {
        nextSliceEnd = this.componentEnds[this.componentCursor++]!;
      }
    }
    const slice = this.orderedRecordIds.slice(this.idCursor, nextSliceEnd);
    this.idCursor += slice.length;
    return slice;
  }
}
