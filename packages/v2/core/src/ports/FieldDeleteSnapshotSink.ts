import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { Table } from '../domain/table/Table';
import type { IExecutionContext } from './ExecutionContext';
import type { UndoRedoFieldSnapshot } from './UndoRedoStore';

export type FieldDeleteSnapshotItem = {
  readonly table: Table;
  readonly snapshot: UndoRedoFieldSnapshot;
};

export type FieldDeleteSnapshotSinkInput = {
  readonly baseId: string;
  readonly tableId: string;
  readonly fieldIds: ReadonlyArray<string>;
  readonly snapshots: ReadonlyArray<FieldDeleteSnapshotItem>;
  /** Set when a redo recreates the row an undo consumed; the id is reused. */
  readonly trashId?: string;
  /**
   * The snapshots leave out the cell values: the completion copies them into the trash row, and
   * must expose its `trashId`. Only set for a sink with `storesRecordValues`.
   */
  readonly copyRecordValues?: boolean;
  /**
   * The undo of the delete reads the values from the trash row. True with `copyRecordValues` on
   * a first delete; a redo passes on what the first delete did, however its own row is written.
   */
  readonly undoReadsTrash?: boolean;
  /**
   * Seconds the values of the first delete were to be kept for its undo once out of the trash
   * (see {@link IFieldDeleteSnapshotSinkCompletion.undoHoldSeconds}). A redo passes it on: the
   * undo entry keeps the expiry it got then, though the configuration changed since.
   */
  readonly undoHoldSeconds?: number;
};

export interface IFieldDeleteSnapshotSinkCompletion {
  /** The table_trash row this delete wrote, when one was written. */
  readonly trashId?: string;
  /**
   * Seconds the row keeps the values for the undo once out of the trash, as the completion
   * recorded it. The redo command carries it for the row a redo writes again.
   */
  readonly undoHoldSeconds?: number;
  /**
   * Persists the snapshot in the data transaction that deletes the fields, before their
   * columns are dropped. `earlierUndoHoldSeconds`: how long the undos of earlier deletes need the
   * row, which reads the values from it as well then (see `IFieldTrashRepository.noteDeletedFields`).
   */
  complete(
    context: IExecutionContext,
    earlierUndoHoldSeconds?: number
  ): Promise<Result<void, DomainError>>;
}

export interface IFieldDeleteSnapshotSink {
  /**
   * The completion can copy the deleted fields' cell values into the trash inside the database.
   * Callers then capture snapshots without record values and set `copyRecordValues`, and an undo
   * reads the values back from the trash row (`recordValuesTrashId`) instead of carrying them.
   * May change between two deletes, so read it once per delete.
   */
  readonly storesRecordValues?: boolean;
  /** True only when the matching replay's delete snapshot is present in the data database. */
  hasCompletedReplay?(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<boolean, DomainError>>;
  prepare(
    context: IExecutionContext,
    input: FieldDeleteSnapshotSinkInput
  ): Promise<Result<IFieldDeleteSnapshotSinkCompletion | undefined, DomainError>>;
}

/** The trash row a delete copies the values into. Without one the undo could not restore them. */
export const requireRecordValuesTrashId = (
  completion: IFieldDeleteSnapshotSinkCompletion | undefined
): Result<string, DomainError> =>
  completion?.trashId
    ? ok(completion.trashId)
    : err(
        domainError.invariant({
          message: 'Field delete snapshot sink has no trash row for the values',
        })
      );
