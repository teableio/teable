import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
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
};

export interface IFieldDeleteSnapshotSinkCompletion {
  /** The table_trash row this delete wrote, when one was written. */
  readonly trashId?: string;
  /** Persists the snapshot in the data transaction that deletes the fields. */
  complete(context: IExecutionContext): Promise<Result<void, DomainError>>;
}

export interface IFieldDeleteSnapshotSink {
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
