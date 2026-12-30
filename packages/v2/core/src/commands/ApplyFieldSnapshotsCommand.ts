import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { TableId } from '../domain/table/TableId';
import {
  fieldConditionKindsSchema,
  fieldSnapshotSchema,
  resolveFieldSnapshotForeignTableReferences,
} from './ApplyFieldSnapshotCommand';
import { TableUpdateCommand } from './TableUpdateCommand';

export const applyFieldSnapshotsInputSchema = z.object({
  baseId: z.string(),
  tableId: z.string(),
  snapshots: z.array(fieldSnapshotSchema).min(1),
  conditionKinds: fieldConditionKindsSchema.optional(),
  recordValuesTrashId: z.string().min(1),
  valueFieldIds: z.array(z.string()),
});

export type IApplyFieldSnapshotsCommandInput = z.input<typeof applyFieldSnapshotsInputSchema>;

/** The undo of a delete that copied the values of its fields into a trash row. */
export class ApplyFieldSnapshotsCommand extends TableUpdateCommand {
  private constructor(
    readonly baseId: BaseId,
    readonly tableId: TableId,
    readonly snapshots: ReadonlyArray<z.output<typeof fieldSnapshotSchema>>,
    readonly recordValuesTrashId: string,
    readonly valueFieldIds: ReadonlySet<string>
  ) {
    super(baseId, tableId);
  }

  static create(raw: unknown): Result<ApplyFieldSnapshotsCommand, DomainError> {
    const parsed = applyFieldSnapshotsInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid ApplyFieldSnapshotsCommand input',
          details: z.formatError(parsed.error),
        })
      );
    }

    // Each is replayed on its own, with the kinds they share, or its own from an older entry.
    const { conditionKinds } = parsed.data;
    const snapshots = parsed.data.snapshots.map((snapshot) => ({
      ...(conditionKinds ? { conditionKinds } : {}),
      ...snapshot,
    }));

    return BaseId.create(parsed.data.baseId).andThen((baseId) =>
      TableId.create(parsed.data.tableId).map(
        (tableId) =>
          new ApplyFieldSnapshotsCommand(
            baseId,
            tableId,
            snapshots,
            parsed.data.recordValuesTrashId,
            new Set(parsed.data.valueFieldIds)
          )
      )
    );
  }

  foreignTableReferences(): Result<ReadonlyArray<LinkForeignTableReference>, DomainError> {
    const references: LinkForeignTableReference[] = [];
    for (const snapshot of this.snapshots) {
      const result = resolveFieldSnapshotForeignTableReferences(snapshot.field);
      if (result.isErr()) return err(result.error);
      references.push(...result.value);
    }
    return ok(references);
  }
}
