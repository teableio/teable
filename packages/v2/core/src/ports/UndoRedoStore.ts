import type { Result } from 'neverthrow';

import type { ActorId } from '../domain/shared/ActorId';
import type { DomainError } from '../domain/shared/DomainError';
import type { SymmetricFieldRestore } from '../domain/table/fields/visitors/FieldCreationSideEffectVisitor';
import type { TableId } from '../domain/table/TableId';
import type { ViewColumnMetaValue } from '../domain/table/views/ViewColumnMeta';
import type { ViewQueryDefaultsDTO } from '../domain/table/views/ViewQueryDefaults';
import type { ViewSnapshotValue } from '../domain/table/views/ViewSnapshot';
import type { ITableFieldInput } from '../schemas/field';
import type { IExecutionContext } from './ExecutionContext';

/**
 * Identifies a single user interaction stack.
 *
 * Undo/redo history is isolated per actor + table + browser window instead of
 * being a global persistence log.
 */
export type UndoScope = {
  readonly actorId: ActorId;
  readonly tableId: TableId;
  readonly windowId: string;
};

export type UndoRedoUpdateRecordPayload = {
  readonly tableId: string;
  readonly recordId: string;
  readonly fields: Record<string, unknown>;
  readonly fieldKeyType: 'id';
  readonly typecast: boolean;
};

export type UndoRedoSetButtonValuePayload = {
  readonly tableId: string;
  readonly recordId: string;
  readonly fieldId: string;
  readonly value: { readonly count: number } | null;
};

export type UndoRedoUpdateRecordsPayload = {
  readonly tableId: string;
  readonly records: ReadonlyArray<{
    readonly id: string;
    readonly fields: Record<string, unknown>;
  }>;
  readonly fieldKeyType: 'id';
  readonly typecast: boolean;
};

export type UndoRedoDeleteRecordsPayload = {
  readonly tableId: string;
  readonly recordIds: ReadonlyArray<string>;
};

export type UndoRedoRestoreRecord = {
  readonly recordId: string;
  readonly fields: Record<string, unknown>;
  readonly version?: number;
  readonly orders?: Record<string, number>;
  readonly autoNumber?: number;
  readonly createdTime?: string;
  readonly createdBy?: string;
  readonly createdByActorType?: NonNullable<IExecutionContext['initiator']>['type'] | null;
  readonly createdByActorId?: string | null;
  readonly lastModifiedTime?: string;
  readonly lastModifiedBy?: string;
};

export type UndoRedoRestoreRecordsPayload = {
  readonly tableId: string;
  /** Identifies the removal whose members this history entry may restore. */
  readonly deletionOperationId?: string;
  readonly records: ReadonlyArray<UndoRedoRestoreRecord>;
};

export type UndoRedoApplyRecordOrdersPayload = {
  readonly tableId: string;
  readonly viewId: string;
  /** Record-update orders retain their write semantics; absent means a view reorder. */
  readonly source?: 'recordUpdate';
  readonly records: ReadonlyArray<{
    readonly recordId: string;
    readonly order?: number | null;
  }>;
};

export type UndoRedoDeleteFieldPayload = {
  readonly baseId: string;
  readonly tableId: string;
  readonly fieldId: string;
  /** The trash row to recreate on redo; trusted replay metadata. */
  readonly trashId?: string;
  /** The undo of this delete reads the values from that row (`recordValuesTrashId`). */
  readonly undoReadsTrash?: boolean;
  /** See `FieldDeleteSnapshotSinkInput.undoHoldSeconds`. */
  readonly undoHoldSeconds?: number;
};

export type UndoRedoDeleteFieldsPayload = {
  readonly baseId: string;
  readonly tableId: string;
  readonly fieldIds: ReadonlyArray<string>;
  /** The trash row to recreate on redo; trusted replay metadata. */
  readonly trashId?: string;
  /** The undo of this delete reads the values from that row (`recordValuesTrashId`). */
  readonly undoReadsTrash?: boolean;
  /** See `FieldDeleteSnapshotSinkInput.undoHoldSeconds`. */
  readonly undoHoldSeconds?: number;
};

export type UndoRedoFieldViewSnapshot = {
  readonly viewId: string;
  readonly columnMeta?: ViewColumnMetaValue[string] | null;
  readonly query?: ViewQueryDefaultsDTO;
  readonly orderedFieldIds?: ReadonlyArray<string>;
  /** Present only on the deleted boundary. A number denotes the grid's count fallback. */
  readonly frozenBoundaryAfterDelete?: string | number;
};

export type UndoRedoFieldRecordValue = {
  readonly recordId: string;
  // Absent for an empty cell: snapshots are stored with undefined values stripped.
  readonly value?: unknown;
};

export type UndoRedoFieldSnapshot = {
  readonly field: ITableFieldInput & { readonly id: string };
  readonly symmetricField?: SymmetricFieldRestore;
  readonly hasError?: boolean;
  readonly views: ReadonlyArray<UndoRedoFieldViewSnapshot>;
  /**
   * What the conditions on each field of the table depended on (`getFieldConditionKind`), kept
   * when a view has a filter: the saved conditions fit only the fields that are still like that.
   */
  readonly conditionKinds?: Readonly<Record<string, string>>;
  readonly records?: ReadonlyArray<UndoRedoFieldRecordValue>;
  /** Candidate IDs only. Undo must respect edits made in the other base since deletion. */
  readonly crossBaseDependentFieldIds?: ReadonlyArray<string>;
};

export type UndoRedoRelatedViewQuerySnapshot = {
  readonly tableId: string;
  readonly viewId: string;
  readonly query: ViewQueryDefaultsDTO;
  readonly sourceFilter?: unknown;
};

export type UndoRedoRelatedViewQueryReplay = {
  readonly snapshot: UndoRedoRelatedViewQuerySnapshot;
  readonly expected: UndoRedoRelatedViewQuerySnapshot;
};

export type UndoRedoApplyFieldSnapshotPayload = {
  readonly baseId: string;
  readonly tableId: string;
  readonly snapshot: UndoRedoFieldSnapshot;
  /** The table_trash row the delete wrote; undo consumes it after restoring the field. */
  readonly trashId?: string;
  readonly expectedSnapshot?: UndoRedoFieldSnapshot;
  readonly relatedViewQueries?: ReadonlyArray<UndoRedoRelatedViewQueryReplay>;
};

/**
 * Brings back the fields of one delete whose values are in the trash row it wrote. A redo of the
 * delete writes that row again and records this anew: another window may have changed the fields
 * since, and the values in the row fit them as the redo deleted them.
 */
export type UndoRedoApplyFieldSnapshotsPayload = {
  readonly baseId: string;
  readonly tableId: string;
  /** The fields as the delete found them, each after the fields it is computed from. */
  readonly snapshots: ReadonlyArray<UndoRedoFieldSnapshot>;
  /** Of all the snapshots: it is about the whole table, and they were taken together. */
  readonly conditionKinds?: UndoRedoFieldSnapshot['conditionKinds'];
  /** The trash row the delete wrote. The leaf leaves it in place; ConsumeFieldTrash removes it. */
  readonly recordValuesTrashId: string;
  /** The fields with values in the row. Without any, the undo does not need the row. */
  readonly valueFieldIds: ReadonlyArray<string>;
};

/**
 * Removes the trash row a field undo read its values from. A leaf of its own, the last of the
 * undo, so that the only copy of the values goes after everything else is done: an undo whose
 * progress was not recorded, or was dropped after a later leaf failed, can run again from the
 * start and finds in the row which fields are back.
 */
export type UndoRedoConsumeFieldTrashPayload = {
  readonly tableId: string;
  readonly trashId: string;
};

export type UndoRedoReplayFieldTypeConversionPayload = UndoRedoApplyFieldSnapshotPayload;

export type ClearedViewLinkFilters = {
  readonly tableId: string;
  readonly fieldIds: ReadonlyArray<string>;
};

export type UndoRedoApplyViewSnapshotPayload = {
  readonly tableId: string;
  readonly snapshot: ViewSnapshotValue;
  readonly clearedLinkFilters?: ReadonlyArray<ClearedViewLinkFilters>;
};

export type UndoRedoDeleteViewPayload = {
  readonly tableId: string;
  readonly viewId: string;
};

export type UndoRedoViewShareLifecyclePayload = {
  readonly tableId: string;
  readonly viewId: string;
};

export type UndoRedoCommandLeafType =
  | 'UpdateRecord'
  | 'SetButtonValue'
  | 'UpdateRecords'
  | 'DeleteRecords'
  | 'RestoreRecords'
  | 'ArchiveRecords'
  | 'RestoreArchivedRecords'
  | 'ApplyRecordOrders'
  | 'DeleteField'
  | 'DeleteFields'
  | 'ApplyFieldSnapshot'
  | 'ApplyFieldSnapshots'
  | 'ConsumeFieldTrash'
  | 'ReplayFieldTypeConversion'
  | 'ApplyViewSnapshot'
  | 'DeleteView'
  | 'EnableViewShare'
  | 'DisableViewShare';

export type UndoRedoCommandType = UndoRedoCommandLeafType | 'Batch';

export const undoRedoCommandVersions = {
  UpdateRecord: 1,
  SetButtonValue: 1,
  UpdateRecords: 1,
  DeleteRecords: 1,
  RestoreRecords: 1,
  ArchiveRecords: 1,
  RestoreArchivedRecords: 1,
  ApplyRecordOrders: 1,
  DeleteField: 2,
  DeleteFields: 2,
  ApplyFieldSnapshot: 3,
  ApplyFieldSnapshots: 1,
  ConsumeFieldTrash: 1,
  ReplayFieldTypeConversion: 1,
  ApplyViewSnapshot: 1,
  DeleteView: 1,
  EnableViewShare: 1,
  DisableViewShare: 1,
  Batch: 1,
} as const satisfies Record<UndoRedoCommandType, number>;

// A record_trash row (reason 'archived') carried inside the undo entry so redo can
// re-persist the archive snapshot (write-ahead) before deleting the records again.
// Snapshots are the normalized cellValue form produced at original archive time —
// v2 cannot rebuild them, which is why they travel with the entry. Dates are ISO strings
// (entries are JSON).
export type UndoRedoArchiveTrashRow = {
  readonly recordId: string;
  readonly snapshot: string;
  readonly createdBy: string;
  readonly createdTime: string;
  readonly operationId?: string;
  readonly recordCreatedTime?: string;
  readonly recordCreatedBy?: string;
  readonly recordLastModifiedTime?: string;
  readonly recordLastModifiedBy?: string;
};

export type UndoRedoArchiveRecordsPayload = {
  readonly tableId: string;
  readonly recordIds: ReadonlyArray<string>;
  readonly archiveRows: ReadonlyArray<UndoRedoArchiveTrashRow>;
};

// Same shape as a plain restore; the dedicated type makes the replay clean up the
// attachment reference rows kept at archive time before re-inserting the records.
export type UndoRedoRestoreArchivedRecordsPayload = UndoRedoRestoreRecordsPayload;

export type UndoRedoUpdateCommandData = {
  readonly type: 'UpdateRecord';
  readonly version: number;
  readonly payload: UndoRedoUpdateRecordPayload;
};

export type UndoRedoSetButtonValueCommandData = {
  readonly type: 'SetButtonValue';
  readonly version: number;
  readonly payload: UndoRedoSetButtonValuePayload;
};

export type UndoRedoUpdateRecordsCommandData = {
  readonly type: 'UpdateRecords';
  readonly version: number;
  readonly payload: UndoRedoUpdateRecordsPayload;
};

export type UndoRedoDeleteRecordsCommandData = {
  readonly type: 'DeleteRecords';
  readonly version: number;
  readonly payload: UndoRedoDeleteRecordsPayload;
};

export type UndoRedoRestoreRecordsCommandData = {
  readonly type: 'RestoreRecords';
  readonly version: number;
  readonly payload: UndoRedoRestoreRecordsPayload;
};

export type UndoRedoArchiveRecordsCommandData = {
  readonly type: 'ArchiveRecords';
  readonly version: number;
  readonly payload: UndoRedoArchiveRecordsPayload;
};

export type UndoRedoRestoreArchivedRecordsCommandData = {
  readonly type: 'RestoreArchivedRecords';
  readonly version: number;
  readonly payload: UndoRedoRestoreArchivedRecordsPayload;
};

export type UndoRedoApplyRecordOrdersCommandData = {
  readonly type: 'ApplyRecordOrders';
  readonly version: number;
  readonly payload: UndoRedoApplyRecordOrdersPayload;
};

export type UndoRedoDeleteFieldCommandData = {
  readonly type: 'DeleteField';
  readonly version: number;
  readonly payload: UndoRedoDeleteFieldPayload;
};

export type UndoRedoDeleteFieldsCommandData = {
  readonly type: 'DeleteFields';
  readonly version: number;
  readonly payload: UndoRedoDeleteFieldsPayload;
};

export type UndoRedoApplyFieldSnapshotCommandData = {
  readonly type: 'ApplyFieldSnapshot';
  readonly version: number;
  readonly payload: UndoRedoApplyFieldSnapshotPayload;
};

export type UndoRedoApplyFieldSnapshotsCommandData = {
  readonly type: 'ApplyFieldSnapshots';
  readonly version: number;
  readonly payload: UndoRedoApplyFieldSnapshotsPayload;
};

export type UndoRedoConsumeFieldTrashCommandData = {
  readonly type: 'ConsumeFieldTrash';
  readonly version: number;
  readonly payload: UndoRedoConsumeFieldTrashPayload;
};

export type UndoRedoReplayFieldTypeConversionCommandData = {
  readonly type: 'ReplayFieldTypeConversion';
  readonly version: number;
  readonly payload: UndoRedoReplayFieldTypeConversionPayload;
};

export type UndoRedoApplyViewSnapshotCommandData = {
  readonly type: 'ApplyViewSnapshot';
  readonly version: number;
  readonly payload: UndoRedoApplyViewSnapshotPayload;
};

export type UndoRedoDeleteViewCommandData = {
  readonly type: 'DeleteView';
  readonly version: number;
  readonly payload: UndoRedoDeleteViewPayload;
};

export type UndoRedoEnableViewShareCommandData = {
  readonly type: 'EnableViewShare';
  readonly version: number;
  readonly payload: UndoRedoViewShareLifecyclePayload;
};

export type UndoRedoDisableViewShareCommandData = {
  readonly type: 'DisableViewShare';
  readonly version: number;
  readonly payload: UndoRedoViewShareLifecyclePayload;
};

export type UndoRedoCommandLeafData =
  | UndoRedoUpdateCommandData
  | UndoRedoSetButtonValueCommandData
  | UndoRedoUpdateRecordsCommandData
  | UndoRedoDeleteRecordsCommandData
  | UndoRedoRestoreRecordsCommandData
  | UndoRedoArchiveRecordsCommandData
  | UndoRedoRestoreArchivedRecordsCommandData
  | UndoRedoApplyRecordOrdersCommandData
  | UndoRedoDeleteFieldCommandData
  | UndoRedoDeleteFieldsCommandData
  | UndoRedoApplyFieldSnapshotCommandData
  | UndoRedoApplyFieldSnapshotsCommandData
  | UndoRedoConsumeFieldTrashCommandData
  | UndoRedoReplayFieldTypeConversionCommandData
  | UndoRedoApplyViewSnapshotCommandData
  | UndoRedoDeleteViewCommandData
  | UndoRedoEnableViewShareCommandData
  | UndoRedoDisableViewShareCommandData;

export type UndoRedoBatchCommandData = {
  readonly type: 'Batch';
  readonly version: number;
  readonly payload: ReadonlyArray<UndoRedoCommandLeafData>;
};

export type UndoRedoCommandData = UndoRedoCommandLeafData | UndoRedoBatchCommandData;

export type UndoRedoCommandPayloadByType = {
  UpdateRecord: UndoRedoUpdateRecordPayload;
  SetButtonValue: UndoRedoSetButtonValuePayload;
  UpdateRecords: UndoRedoUpdateRecordsPayload;
  DeleteRecords: UndoRedoDeleteRecordsPayload;
  RestoreRecords: UndoRedoRestoreRecordsPayload;
  ArchiveRecords: UndoRedoArchiveRecordsPayload;
  RestoreArchivedRecords: UndoRedoRestoreArchivedRecordsPayload;
  ApplyRecordOrders: UndoRedoApplyRecordOrdersPayload;
  DeleteField: UndoRedoDeleteFieldPayload;
  DeleteFields: UndoRedoDeleteFieldsPayload;
  ApplyFieldSnapshot: UndoRedoApplyFieldSnapshotPayload;
  ApplyFieldSnapshots: UndoRedoApplyFieldSnapshotsPayload;
  ConsumeFieldTrash: UndoRedoConsumeFieldTrashPayload;
  ReplayFieldTypeConversion: UndoRedoReplayFieldTypeConversionPayload;
  ApplyViewSnapshot: UndoRedoApplyViewSnapshotPayload;
  DeleteView: UndoRedoDeleteViewPayload;
  EnableViewShare: UndoRedoViewShareLifecyclePayload;
  DisableViewShare: UndoRedoViewShareLifecyclePayload;
  Batch: ReadonlyArray<UndoRedoCommandLeafData>;
};

export type UndoRedoCommandDataByType = {
  UpdateRecord: UndoRedoUpdateCommandData;
  SetButtonValue: UndoRedoSetButtonValueCommandData;
  UpdateRecords: UndoRedoUpdateRecordsCommandData;
  DeleteRecords: UndoRedoDeleteRecordsCommandData;
  RestoreRecords: UndoRedoRestoreRecordsCommandData;
  ArchiveRecords: UndoRedoArchiveRecordsCommandData;
  RestoreArchivedRecords: UndoRedoRestoreArchivedRecordsCommandData;
  ApplyRecordOrders: UndoRedoApplyRecordOrdersCommandData;
  DeleteField: UndoRedoDeleteFieldCommandData;
  DeleteFields: UndoRedoDeleteFieldsCommandData;
  ApplyFieldSnapshot: UndoRedoApplyFieldSnapshotCommandData;
  ApplyFieldSnapshots: UndoRedoApplyFieldSnapshotsCommandData;
  ConsumeFieldTrash: UndoRedoConsumeFieldTrashCommandData;
  ReplayFieldTypeConversion: UndoRedoReplayFieldTypeConversionCommandData;
  ApplyViewSnapshot: UndoRedoApplyViewSnapshotCommandData;
  DeleteView: UndoRedoDeleteViewCommandData;
  EnableViewShare: UndoRedoEnableViewShareCommandData;
  DisableViewShare: UndoRedoDisableViewShareCommandData;
  Batch: UndoRedoBatchCommandData;
};

const normalizeUpdateRecordFields = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(fields).map(([fieldId, value]) => [fieldId, value === undefined ? null : value])
  );
const normalizeUpdateRecordsPayload = (
  payload: UndoRedoUpdateRecordsPayload
): UndoRedoUpdateRecordsPayload => ({
  ...payload,
  records: payload.records.map((record) => ({
    ...record,
    fields: normalizeUpdateRecordFields(record.fields),
  })),
});

const isTrashBearingPayload = (payload: unknown): payload is { trashId?: unknown } =>
  typeof payload === 'object' && payload !== null && 'trashId' in payload;

export const createUndoRedoCommand = <TType extends UndoRedoCommandType>(
  type: TType,
  payload: UndoRedoCommandPayloadByType[TType]
): UndoRedoCommandDataByType[TType] => {
  const normalizedPayload =
    type === 'UpdateRecord'
      ? ({
          ...(payload as UndoRedoUpdateRecordPayload),
          fields: normalizeUpdateRecordFields((payload as UndoRedoUpdateRecordPayload).fields),
        } as UndoRedoCommandPayloadByType[TType])
      : type === 'UpdateRecords'
        ? (normalizeUpdateRecordsPayload(
            payload as UndoRedoUpdateRecordsPayload
          ) as UndoRedoCommandPayloadByType[TType])
        : payload;

  const payloadTrashId = isTrashBearingPayload(normalizedPayload)
    ? normalizedPayload.trashId
    : undefined;

  // Older workers strip unknown snapshot keys. Require v3 only for reciprocal replay,
  // keeping the v1 (plain) and v2 (trash-aware) wire versions for other entries.
  let version: number = undoRedoCommandVersions[type];
  if (type === 'ApplyFieldSnapshot' || type === 'DeleteField' || type === 'DeleteFields') {
    const reciprocal =
      type === 'ApplyFieldSnapshot' &&
      (normalizedPayload as UndoRedoApplyFieldSnapshotPayload).snapshot.symmetricField;
    if (!reciprocal) version = typeof payloadTrashId === 'string' ? 2 : 1;
  }

  return { type, version, payload: normalizedPayload } as UndoRedoCommandDataByType[TType];
};

export const isSupportedUndoRedoCommandVersion = (command: unknown): boolean => {
  if (
    !isObject(command) ||
    typeof command.type !== 'string' ||
    !(command.type in undoRedoCommandVersions)
  ) {
    return false;
  }
  if (
    (command.type === 'DeleteField' ||
      command.type === 'DeleteFields' ||
      command.type === 'ApplyFieldSnapshot') &&
    command.version === 1
  ) {
    return true;
  }
  if (command.type === 'ApplyFieldSnapshot' && command.version === 2) return true;
  return command.version === undoRedoCommandVersions[command.type as UndoRedoCommandType];
};

export const composeUndoRedoCommands = (
  commands: ReadonlyArray<UndoRedoCommandLeafData>
): UndoRedoCommandData =>
  commands.length === 1 ? commands[0]! : createUndoRedoCommand('Batch', commands);

export const flattenUndoRedoCommands = (
  command: UndoRedoCommandData
): ReadonlyArray<UndoRedoCommandLeafData> =>
  command.type === 'Batch' ? command.payload : [command];

export type UndoEntry = {
  readonly scope: UndoScope;
  readonly undoCommand: UndoRedoCommandData;
  readonly redoCommand: UndoRedoCommandData;
  readonly groupId?: string;
  readonly recordVersionBefore?: number;
  readonly recordVersionAfter?: number;
  readonly createdAt: string;
  readonly requestId?: string;
};

/**
 * Recording intent only; stored/read entries retain the existing wire shape.
 * A start admits a fresh interaction. A continuation requires its retained,
 * applied start; an unknown group must never silently become a new interaction.
 */
export type UndoEntryGroupInput =
  | { readonly groupId?: undefined; readonly groupPosition?: never }
  | { readonly groupId: string; readonly groupPosition: 'start' | 'continue' };

export type UndoEntryInput = Omit<UndoEntry, 'groupId'> & UndoEntryGroupInput;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type UndoRedoListOptions = {
  readonly offset?: number;
  readonly limit?: number;
};

/**
 * Storage for the per-window undo/redo interaction stack.
 *
 * Repository adapters capture record snapshots separately; this port only
 * stores and replays already-built stack entries.
 *
 * `undo`/`redo` explicitly materialize a group for store-level inspection.
 * Replay reserves metadata, reads each entry separately, then commits or aborts
 * the cursor so a failed command does not skip the entry.
 */
export type UndoRedoReplayMode = 'undo' | 'redo';

export type UndoRedoReservationExecutionStatus = 'reserved' | 'succeeded';

export type UndoRedoReservation = {
  readonly token: string;
  readonly mode: UndoRedoReplayMode;
  /** Number of entries in the reserved logical interaction, without payloads. */
  readonly entryCount: number;
  readonly operationId: string;
  readonly executionStatus: UndoRedoReservationExecutionStatus;
  /** Completed command leaves across all entries, in replay order. */
  readonly executedLeafIndex: number;
};

/**
 * The interaction the next undo or redo would consume, reduced to the time it
 * completed. A v2 streamed interaction is several entries grouped together and
 * may straddle a legacy entry in the same window, so both replay directions
 * rank it by its last entry; the host orders the two engines with this time.
 */
export type UndoRedoStackTop = {
  readonly createdAt: string;
};

export interface IUndoRedoStore {
  /** Branch after a committed write that has no replayable undo entry. */
  discardRedo?(scope: UndoScope): Promise<Result<void, DomainError>>;
  append(
    scope: UndoScope,
    entry: UndoEntryInput,
    expectedRevision?: number
  ): Promise<Result<void, DomainError>>;
  undo(scope: UndoScope): Promise<Result<UndoEntry | null, DomainError>>;
  redo(scope: UndoScope): Promise<Result<UndoEntry | null, DomainError>>;
  list(
    scope: UndoScope,
    options?: UndoRedoListOptions
  ): Promise<Result<ReadonlyArray<UndoEntry>, DomainError>>;
  readRevision?(scope: UndoScope): Promise<Result<number, DomainError>>;
  readHistoryVersion?(
    scope: UndoScope
  ): Promise<Result<{ revision: number; generation: string | null }, DomainError>>;
  /** Reconcile a durable completion with its remaining undo reservation under the scope lock. */
  finishReadyUndo?(
    scope: UndoScope,
    revision: number | null,
    token: string | null,
    entryCount: number
  ): Promise<Result<void, DomainError>>;
  /**
   * Read when the interaction the next undo or redo would consume completed,
   * without reserving it or moving the cursor. Skips expired groups exactly as
   * `reserve` does and never drops a redo branch.
   */
  peek(
    scope: UndoScope,
    mode: UndoRedoReplayMode
  ): Promise<Result<UndoRedoStackTop | null, DomainError>>;
  reserve(
    scope: UndoScope,
    mode: UndoRedoReplayMode,
    expectedRevision?: number,
    expectedGeneration?: string | null
  ): Promise<Result<UndoRedoReservation | null, DomainError>>;
  /**
   * Read one entry in replay order (undo newest first, redo oldest first).
   * Reject stale tokens, invalid indices and missing payloads; never skip holes.
   */
  readReservedEntry(
    scope: UndoScope,
    token: string,
    entryIndex: number
  ): Promise<Result<UndoEntry, DomainError>>;
  replaceReservedInverse(
    scope: UndoScope,
    token: string,
    entryIndex: number,
    inverse: UndoRedoCommandData
  ): Promise<Result<void, DomainError>>;
  markSucceeded(
    scope: UndoScope,
    token: string,
    checkpoint?: () => Promise<void>
  ): Promise<Result<void, DomainError>>;
  /**
   * Checkpoint the matching reservation's progress and extend its lease to the store's
   * current time plus its lease duration in the same reservation update.
   * Reject stale tokens without changing progress or lease; preserve all other state.
   */
  markProgress(
    scope: UndoScope,
    token: string,
    executedLeafIndex: number
  ): Promise<Result<void, DomainError>>;
  renew(scope: UndoScope, token: string): Promise<Result<void, DomainError>>;
  commit(scope: UndoScope, token: string): Promise<Result<void, DomainError>>;
  /**
   * Release the reservation. If a trash-backed field redo may have committed before its first
   * checkpoint, keep its operation ID available for retry while the cursor and history stay put.
   */
  abort(
    scope: UndoScope,
    token: string,
    keepRedoOperationId?: boolean
  ): Promise<Result<void, DomainError>>;
  /**
   * Release the reservation and drop its group from the history, in both directions: what the
   * group needs is permanently gone, and keeping it would block every older entry. Reject a
   * group that has completed a leaf. `withOlder` also drops every entry recorded before the
   * group: they were written for a table that the group can no longer bring back.
   */
  discard(scope: UndoScope, token: string, withOlder?: boolean): Promise<Result<void, DomainError>>;
}
