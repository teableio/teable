import { err } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import type { RefreshFieldDeletionInverse } from '../application/services/FieldDeletionUndo';
import { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldId } from '../domain/table/fields/FieldId';
import { TableId } from '../domain/table/TableId';
import { TableUpdateCommand } from './TableUpdateCommand';

export const deleteFieldInputSchema = z.object({
  baseId: z.string(),
  tableId: z.string(),
  fieldId: z.string(),
  trashId: z.string().optional(),
});

export type IDeleteFieldCommandInput = z.input<typeof deleteFieldInputSchema>;

export class DeleteFieldCommand extends TableUpdateCommand {
  private constructor(
    readonly baseId: BaseId,
    readonly tableId: TableId,
    readonly fieldId: FieldId,
    readonly trashId: string | undefined,
    private readonly skipUndoRedoValue = false,
    private readonly skipTargetSnapshotValue = false,
    private readonly skipDeleteSnapshotSinkValue = false,
    readonly replayTrashId?: string,
    readonly undoReadsTrash?: boolean,
    readonly undoHoldSeconds?: number,
    readonly refreshInverse?: RefreshFieldDeletionInverse
  ) {
    super(baseId, tableId);
  }

  static create(
    raw: unknown,
    options?: {
      skipUndoRedo?: boolean;
      skipTargetSnapshot?: boolean;
      skipDeleteSnapshotSink?: boolean;
      replayTrashId?: string;
      undoReadsTrash?: boolean;
      undoHoldSeconds?: number;
      refreshInverse?: RefreshFieldDeletionInverse;
    }
  ): Result<DeleteFieldCommand, DomainError> {
    const parsed = deleteFieldInputSchema.safeParse(raw);
    if (!parsed.success)
      return err(
        domainError.validation({
          message: 'Invalid DeleteFieldCommand input',
          details: z.formatError(parsed.error),
        })
      );
    if (options?.skipTargetSnapshot === true && options?.skipUndoRedo !== true) {
      return err(
        domainError.validation({
          message: 'skipTargetSnapshot requires skipUndoRedo',
        })
      );
    }

    return BaseId.create(parsed.data.baseId).andThen((baseId) =>
      TableId.create(parsed.data.tableId).andThen((tableId) =>
        FieldId.create(parsed.data.fieldId).map(
          (fieldId) =>
            new DeleteFieldCommand(
              baseId,
              tableId,
              fieldId,
              parsed.data.trashId,
              options?.skipUndoRedo === true,
              options?.skipTargetSnapshot === true,
              options?.skipDeleteSnapshotSink === true,
              options?.replayTrashId,
              options?.undoReadsTrash,
              options?.undoHoldSeconds,
              options?.refreshInverse
            )
        )
      )
    );
  }

  skipUndoRedo(): boolean {
    return this.skipUndoRedoValue;
  }

  skipTargetSnapshot(): boolean {
    return this.skipTargetSnapshotValue;
  }

  skipDeleteSnapshotSink(): boolean {
    return this.skipDeleteSnapshotSinkValue;
  }
}
