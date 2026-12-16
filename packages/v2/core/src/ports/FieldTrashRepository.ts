import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { IExecutionContext } from './ExecutionContext';
export interface FieldTrashRecordSnapshot {
  readonly id: string;
  readonly fields?: Readonly<Record<string, unknown>> | null;
}

export interface FieldTrashIdentity {
  readonly trashId: string;
  readonly tableId: string;
  readonly generation: string;
}

export interface FieldTrashSnapshot extends FieldTrashIdentity {
  /**
   * Raw stored snapshot text. A redo recreates the row under the same id with a
   * new payload, so restore validation compares this text before writing.
   */
  readonly snapshot: string;
  /** Live rows that still match a historical restore checkpoint. */
  readonly resumeFields?: ReadonlyMap<
    string,
    { type: string; filledRecordIds: ReadonlySet<string> }
  >;
  readonly fields: ReadonlyArray<unknown>;
  readonly records: ReadonlyArray<FieldTrashRecordSnapshot>;
}

export interface IFieldTrashRepository {
  getFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<FieldTrashSnapshot, DomainError>>;

  // Trash restore consumes only the generation it read, even when redo reuses the ID.
  deleteFieldTrashIfCurrent(
    context: IExecutionContext,
    identity: FieldTrashIdentity
  ): Promise<Result<void, DomainError>>;

  // Physical undo consumes the trash ID embedded in the undo command.
  deleteFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    expectedGeneration?: string
  ): Promise<Result<void, DomainError>>;
}
