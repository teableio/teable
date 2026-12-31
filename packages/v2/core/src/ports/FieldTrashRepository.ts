import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { IExecutionContext } from './ExecutionContext';
import type { UndoRedoFieldRecordValue } from './UndoRedoStore';

/**
 * Error code of {@link IFieldTrashRepository.getFieldTrashRecordValues} when the trash row is
 * gone for good: emptied from the trash, or restored from it. The undo can never succeed.
 */
export const FIELD_TRASH_VALUES_MISSING = 'undo_redo.field_trash_values_missing';

/** The {@link FIELD_TRASH_VALUES_MISSING} error a repository returns. */
export const fieldTrashValuesMissing = (): DomainError =>
  domainError.conflict({
    message: 'The values of this deleted field are no longer in the trash',
    code: FIELD_TRASH_VALUES_MISSING,
    localization: { i18nKey: 'httpErrors.undoRedo.fieldTrashValuesMissing' },
  });

async function* pagesOf<T>(
  rows: ReadonlyArray<T>,
  pageSize: number
): AsyncGenerator<Result<ReadonlyArray<T>, DomainError>> {
  for (let offset = 0; offset < rows.length; offset += pageSize) {
    yield ok(rows.slice(offset, offset + pageSize));
  }
}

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
  /** None where {@link copyRecords} has them. */
  readonly records: ReadonlyArray<FieldTrashRecordSnapshot>;
  /**
   * Set where the entry has its records apart from the row, which can be more than fit in memory.
   * Copies them to a file: what happens to the entry later does not matter to who reads them.
   * It was whole while they were copied if {@link IFieldTrashRepository.getFieldTrashSnapshotText}
   * still gives the same text after that.
   */
  readonly copyRecords?: (pageSize: number) => Promise<Result<FieldTrashRecordPages, DomainError>>;
}

/** The records of an entry, for one who never has more than a page of them in memory. */
export interface FieldTrashRecordPages {
  /** From the first one each time it is called. */
  pages(): AsyncIterable<Result<ReadonlyArray<FieldTrashRecordSnapshot>, DomainError>>;
  /** Nothing can be read after that. */
  dispose(): Promise<void>;
}

/** Those that are in memory already. */
export const loadedFieldTrashRecords = (
  records: ReadonlyArray<FieldTrashRecordSnapshot>,
  pageSize: number
): FieldTrashRecordPages => ({
  pages: () => pagesOf(records, pageSize),
  dispose: async () => undefined,
});

/**
 * How far an undo got with a field: its values are back, which leaves its constraints, or all of
 * it is.
 */
export type FieldTrashRestoreStep = 'values' | 'field';

/**
 * What an undo finds restored of the fields of its row: what an earlier attempt of it did, or that
 * the field came back `elsewhere` with the same values, by a restore from the trash or the undo of
 * another delete. Of a link that came back with its other half, only the `cells` are. If an undo
 * did that, it is `named` as it was too, with its column in the views, but has no settings of its
 * own. None of it is there once the field was deleted again (see
 * {@link IFieldTrashRepository.noteDeletedFields}).
 */
export type FieldTrashRestored = FieldTrashRestoreStep | 'elsewhere' | 'cells' | 'named';

/**
 * A later delete of a field that was back with its values by then: what it found is what was in
 * the field last, and which of its cells were empty.
 */
export interface FieldTrashLaterDelete {
  /**
   * The row it wrote. That of another table has the other half of a link. None when it is gone:
   * what was in the field last is lost, and the values of the earlier delete are not that.
   */
  readonly trashId?: string;
  /**
   * The field to bring back, as far as the row tells: as stored there, with its `columnMeta` by
   * view and the `symmetricField` that comes back with a link. None when it was computed, but not as
   * at first, or another link by then: what the undo brings back with it, and what reads it, would
   * not fit.
   */
  readonly field?: unknown;
}

/** How many records a page of {@link FieldTrashRecordValues} has at most. */
export const FIELD_TRASH_VALUES_PAGE_SIZE = 500;

export interface FieldTrashRecordValues {
  /** Whether there are any. Records whose value was empty are absent. */
  readonly hasValues: boolean;
  /**
   * Reads them, never more than a page of them at once: a column can be larger than the memory.
   * In the transaction of `context`, which has to stay open until the last page is read. Reads
   * them from the first one again when called again.
   */
  pages(
    context: IExecutionContext
  ): AsyncIterable<Result<ReadonlyArray<UndoRedoFieldRecordValue>, DomainError>>;
  /** The rows of later deletes some of them can be from. */
  readonly laterTrashIds: ReadonlyArray<string>;
}

/** Those that are in memory already. */
export const loadedFieldTrashValues = (
  records: ReadonlyArray<UndoRedoFieldRecordValue>,
  laterTrashIds: ReadonlyArray<string> = []
): FieldTrashRecordValues => ({
  hasValues: records.length > 0,
  pages: () => pagesOf(records, FIELD_TRASH_VALUES_PAGE_SIZE),
  laterTrashIds,
});

export interface IFieldTrashRepository {
  getFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<FieldTrashSnapshot, DomainError>>;

  /**
   * The stored text of {@link FieldTrashSnapshot.snapshot} alone. A restore compares it with the
   * text it planned from, and must not load every cell value a second time for that.
   */
  getFieldTrashSnapshotText(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<string, DomainError>>;

  /**
   * The cell values a delete kept in the trash row for one field, at most one per record, or
   * those of the other half of a link, turned round. When the field came back without them and was
   * deleted again, those that delete copied go over them, where both fit in one field: they were
   * written since. Fails with {@link FIELD_TRASH_VALUES_MISSING} when the row no longer exists.
   */
  getFieldTrashRecordValues(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    fieldId: string
  ): Promise<Result<FieldTrashRecordValues, DomainError>>;

  /**
   * The fields of the row that came back with their values and were deleted again since, by id. An
   * undo brings each back as the last of those deletes found it, except one undone since.
   */
  getFieldTrashLaterDeletes(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashLaterDelete>, DomainError>>;

  /**
   * The fields that were restored before the undo got to them, by id (see
   * {@link markFieldTrashFieldRestored} and {@link deleteFieldTrashIfCurrent}). Reads no value.
   * Fails as {@link getFieldTrashRecordValues} does when the row is gone.
   */
  getFieldTrashRestoredFields(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashRestored>, DomainError>>;

  /**
   * Notes in the row how far an undo got with the field, so a retry of the undo goes on from
   * there instead of writing its values again. `values` is noted in the transaction that writes
   * them: with one and not the other, the retry would put them back over what was written since.
   * For the undo of any other delete of it the field is back `elsewhere`: noted in `laterTrashIds`,
   * the rows of later deletes that had some of the values, and in those of the earlier ones whose
   * last values these are. Does nothing when the row is gone.
   */
  markFieldTrashFieldRestored(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    fieldId: string,
    step: FieldTrashRestoreStep,
    laterTrashIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>>;

  /**
   * Fails as {@link getFieldTrashRecordValues} does when the row no longer exists, without
   * reading any value. An undo checks every row it reads values from before its first write.
   */
  checkFieldTrashRecordValues(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<void, DomainError>>;

  /**
   * Trash restore consumes only the generation it read, even when redo reuses the ID.
   * `restoredFieldIds`: the fields it brought back with their values, not one it found there.
   */
  deleteFieldTrashIfCurrent(
    context: IExecutionContext,
    identity: FieldTrashIdentity,
    restoredFieldIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>>;

  /**
   * These fields leave their table: what the rows an undo reads say is back of them no longer is.
   * In the transaction that drops the columns. A field that comes back under its id later is
   * another column, which can be empty. `trashId`: the row this delete writes. Those that had a
   * field back point to it, as what was in the field last (see {@link getFieldTrashLaterDeletes}).
   * Returns for how many seconds that row is to be kept once out of the trash because the undo of
   * an earlier delete of one of the fields can read it; none when there is no such undo.
   */
  noteDeletedFields(
    context: IExecutionContext,
    fields: ReadonlyArray<{ readonly tableId: string; readonly fieldId: string }>,
    trashId?: string
  ): Promise<Result<number | undefined, DomainError>>;

  /**
   * An undo consumes the row it read. For the undo of an earlier delete that finds the last values
   * of a field there, the field is back `elsewhere`. While one still needs those, the row leaves the
   * trash but is kept.
   */
  deleteFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<void, DomainError>>;
}
