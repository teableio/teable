import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { BaseId } from '../domain/base/BaseId';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import { FieldId } from '../domain/table/fields/FieldId';
import type { LinkForeignTableReference } from '../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { TableId } from '../domain/table/TableId';
import type { ViewColumnMetaEntry } from '../domain/table/views/ViewColumnMeta';
import { ViewId } from '../domain/table/views/ViewId';
import { tableFieldInputSchema } from '../schemas/field';
import { fieldSnapshotSchema } from './ApplyFieldSnapshotCommand';
import {
  parseTableFieldSpec,
  resolveTableFieldInputName,
  type LinkStorageMode,
} from './TableFieldSpecs';
import { TableUpdateCommand } from './TableUpdateCommand';

export const createFieldsInputSchema = z.object({
  baseId: z.string(),
  tableId: z.string(),
  fields: z.array(tableFieldInputSchema).min(1),
});

export type ICreateFieldsCommandInput = z.input<typeof createFieldsInputSchema>;

const restoreViewColumnMetaEntrySchema: z.ZodType<ViewColumnMetaEntry> = z.looseObject({
  order: z.number().finite().nullable().optional(),
  visible: z.boolean().optional(),
  hidden: z.boolean().optional(),
  width: z.number().finite().optional(),
  required: z.boolean().optional(),
  statisticFunc: z.string().nullable().optional(),
});

// Internal aggregate-creation metadata, deliberately separate from transport input.
// - `columnMeta` (paste expansion): must cover every batch field and table view with
//   an exact order-only entry; reciprocal fields append without inheriting visibility.
// - `restoreColumnMeta` (trash restore): optional per batch field and view; restores
//   full column metadata (order, hidden, visible, width, required, statisticFunc, ...)
//   for matching live views while keeping defaults for newly added views and ignoring
//   deleted views.
// - `linkStorageMode` (trash restore): keeps the storage a deleted link had.
// - `undoEntry` (trash restore): `returned` leaves it to the caller to record it, once the values
//   are back too. When that fails the fields are taken back, and there is nothing to undo.
const createFieldsOptionsSchema = z.object({
  columnMeta: z
    .record(z.string(), z.record(z.string(), z.object({ order: z.number().finite() }).strict()))
    .optional(),
  restoreColumnMeta: z
    .record(z.string(), z.record(z.string(), restoreViewColumnMetaEntrySchema))
    .optional(),
  // Only trusted trash snapshots can supply implicit self-link fields needed in this batch.
  selfLinkRestores: z
    .record(z.string(), fieldSnapshotSchema.shape.symmetricField.unwrap())
    .optional(),
  linkStorageMode: z.enum(['derive', 'trustedRehydrate']).optional(),
  undoEntry: z.enum(['recorded', 'returned']).optional(),
});

const dedupeForeignTableReferences = (
  references: ReadonlyArray<LinkForeignTableReference>
): ReadonlyArray<LinkForeignTableReference> => {
  const seen = new Set<string>();
  const deduped: LinkForeignTableReference[] = [];

  for (const reference of references) {
    const baseKey = reference.baseId ? reference.baseId.toString() : 'local';
    const key = `${baseKey}:${reference.foreignTableId.toString()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(reference);
  }

  return deduped;
};

const collectDuplicateFieldIds = (
  fields: ReadonlyArray<z.output<typeof tableFieldInputSchema>>
): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const field of fields) {
    if (!field.id) {
      continue;
    }
    if (seen.has(field.id)) {
      duplicates.add(field.id);
      continue;
    }
    seen.add(field.id);
  }

  return [...duplicates];
};

export class CreateFieldsCommand extends TableUpdateCommand {
  private constructor(
    readonly baseId: BaseId,
    readonly tableId: TableId,
    readonly fields: ReadonlyArray<z.output<typeof tableFieldInputSchema>>,
    readonly columnMeta:
      | Readonly<Record<string, Readonly<Record<string, { order: number }>>>>
      | undefined,
    readonly restoreColumnMeta:
      | Readonly<Record<string, Readonly<Record<string, ViewColumnMetaEntry>>>>
      | undefined,
    readonly selfLinkRestores: z.output<typeof createFieldsOptionsSchema>['selfLinkRestores'],
    readonly linkStorageMode: LinkStorageMode,
    readonly returnsUndoEntry: boolean
  ) {
    super(baseId, tableId);
  }

  static create(
    raw: unknown,
    options?: z.input<typeof createFieldsOptionsSchema>
  ): Result<CreateFieldsCommand, DomainError> {
    const parsed = createFieldsInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: 'Invalid CreateFieldsCommand input',
          details: z.formatError(parsed.error),
        })
      );
    }

    if (parsed.data.fields.some((field) => field.isPrimary === true)) {
      return err(
        domainError.unexpected({
          message: 'CreateFieldsCommand does not support primary field updates',
        })
      );
    }

    const duplicateFieldIds = collectDuplicateFieldIds(parsed.data.fields);
    if (duplicateFieldIds.length > 0) {
      return err(
        domainError.validation({
          message: 'Duplicate fieldId in CreateFieldsCommand input',
          details: { duplicateFieldIds },
        })
      );
    }

    const parsedOptions = createFieldsOptionsSchema.safeParse(options ?? {});
    if (!parsedOptions.success) {
      return err(
        domainError.validation({
          message: 'Invalid CreateFieldsCommand options',
          details: z.formatError(parsedOptions.error),
        })
      );
    }
    if (parsedOptions.data.columnMeta && parsedOptions.data.restoreColumnMeta) {
      return err(
        domainError.validation({
          message: 'CreateFieldsCommand cannot combine columnMeta and restoreColumnMeta',
        })
      );
    }
    const explicitIds = new Set(parsed.data.fields.map((field) => field.id));
    for (const columnMetaMap of [
      parsedOptions.data.columnMeta,
      parsedOptions.data.restoreColumnMeta,
    ]) {
      for (const [fieldId, views] of Object.entries(columnMetaMap ?? {})) {
        const fieldIdResult = FieldId.create(fieldId);
        if (fieldIdResult.isErr()) return err(fieldIdResult.error);
        if (!explicitIds.has(fieldId)) {
          return err(
            domainError.validation({ message: 'Column metadata field is not in the batch' })
          );
        }
        for (const viewId of Object.keys(views)) {
          const viewIdResult = ViewId.create(viewId);
          if (viewIdResult.isErr()) return err(viewIdResult.error);
        }
      }
    }

    return BaseId.create(parsed.data.baseId).andThen((baseId) =>
      TableId.create(parsed.data.tableId).map(
        (tableId) =>
          new CreateFieldsCommand(
            baseId,
            tableId,
            [...parsed.data.fields],
            parsedOptions.data.columnMeta,
            parsedOptions.data.restoreColumnMeta,
            parsedOptions.data.selfLinkRestores,
            parsedOptions.data.linkStorageMode ?? 'derive',
            parsedOptions.data.undoEntry === 'returned'
          )
      )
    );
  }

  foreignTableReferences(): Result<ReadonlyArray<LinkForeignTableReference>, DomainError> {
    const references: LinkForeignTableReference[] = [];

    for (const field of this.fields) {
      if (field.type === 'link') {
        const baseIdRaw = field.options.baseId;
        const foreignTableIdResult = TableId.create(field.options.foreignTableId);
        if (foreignTableIdResult.isErr()) {
          return err(foreignTableIdResult.error);
        }

        if (baseIdRaw) {
          const baseIdResult = BaseId.create(baseIdRaw);
          if (baseIdResult.isErr()) {
            return err(baseIdResult.error);
          }
          references.push({
            foreignTableId: foreignTableIdResult.value,
            baseId: baseIdResult.value,
          });
        } else {
          references.push({
            foreignTableId: foreignTableIdResult.value,
          });
        }
        continue;
      }

      const resolvedResult = resolveTableFieldInputName(field, []);
      if (resolvedResult.isErr()) {
        return err(resolvedResult.error);
      }

      const specResult = parseTableFieldSpec(resolvedResult.value, { isPrimary: false });
      if (specResult.isErr()) {
        return err(specResult.error);
      }

      const fieldReferences = specResult.value.foreignTableReferences();
      if (fieldReferences.isErr()) {
        return err(fieldReferences.error);
      }
      references.push(...fieldReferences.value);
    }

    return ok(dedupeForeignTableReferences(references));
  }

  explicitFieldIds(): Result<ReadonlyArray<FieldId>, DomainError> {
    const fieldIds: FieldId[] = [];
    for (const field of this.fields) {
      if (!field.id) {
        continue;
      }
      const fieldIdResult = FieldId.create(field.id);
      if (fieldIdResult.isErr()) {
        return err(fieldIdResult.error);
      }
      fieldIds.push(fieldIdResult.value);
    }
    return ok(fieldIds);
  }
}
