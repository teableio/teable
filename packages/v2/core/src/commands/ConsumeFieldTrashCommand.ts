import { err } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import { TableId } from '../domain/table/TableId';
import { PublicCommand } from './PublicCommand';

export const consumeFieldTrashInputSchema = z.object({
  tableId: z.string(),
  trashId: z.string().min(1),
});

export type IConsumeFieldTrashCommandInput = z.input<typeof consumeFieldTrashInputSchema>;

/** The last step of a field undo that read its values from the trash. */
export class ConsumeFieldTrashCommand extends PublicCommand {
  private constructor(
    readonly tableId: TableId,
    readonly trashId: string
  ) {
    super();
  }

  static create(raw: unknown): Result<ConsumeFieldTrashCommand, DomainError> {
    const parsed = consumeFieldTrashInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid ConsumeFieldTrashCommand input',
          details: z.formatError(parsed.error),
        })
      );
    }
    return TableId.create(parsed.data.tableId).map(
      (tableId) => new ConsumeFieldTrashCommand(tableId, parsed.data.trashId)
    );
  }
}
