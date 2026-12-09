import { Injectable } from '@nestjs/common';
import { mapFieldToDto } from '@teable/v2-contract-http';
import {
  err,
  FieldOperationKind,
  FieldOperationTargetKind,
  LinkForeignTableReferenceVisitor,
  ok,
  type DomainError,
  type Field,
  type FieldId,
  type FieldOperationPluginContext,
  type IFieldOperationPlugin,
  type Result,
} from '@teable/v2-core';
import { CustomHttpException } from '../../custom.exception';
import type { FieldReferenceAdmissionService } from '../field-reference-admission/field-reference-admission.service';
import {
  isSameReferenceReadSurface,
  type IReferenceFieldShape,
} from '../field-reference-admission/reference-read-surface';
import { toCrossBaseLinkDomainError } from './cross-base-link-access.plugin-support';

export const CROSS_BASE_LINK_ACCESS_FIELD_OPERATION_PLUGIN_NAME =
  'crossBaseLinkAccessFieldOperation';

/**
 * Applies the shared host `FieldReferenceAdmissionService` rule to v2 field
 * create/convert commands, without depending on legacy field execution:
 * - every referenced foreign table must stay in the host table's space;
 * - a foreign table the field did not reference before must also be readable
 *   by the caller when it is in another base.
 *
 * `foreignTables` on an update is the union of the new references and the ones
 * the field already had; the previous field says which is which. Newly
 * referenced tables are checked before the update runs. A reference the field
 * already holds passed this rule when the field was created, so a rename or a
 * conversion away from a legacy cross-space reference is not re-checked; but
 * one now read differently (another column, filter, sort, limit or
 * aggregation) is a new read of that table, and the caller must be able to
 * read it. Only the updated field tells, so that is checked before it persists.
 *
 * Side-effect fields are skipped: the plugin context for those points at the
 * foreign table being touched, and their references come from the direct field
 * checked in this same operation.
 */
@Injectable()
export class CrossBaseLinkAccessFieldOperationPlugin implements IFieldOperationPlugin<undefined> {
  readonly name = CROSS_BASE_LINK_ACCESS_FIELD_OPERATION_PLUGIN_NAME;
  readonly enforce = 'pre' as const;

  constructor(private readonly fieldReferenceAdmission: FieldReferenceAdmissionService) {}

  supports(operation: FieldOperationKind): boolean {
    return operation === FieldOperationKind.create || operation === FieldOperationKind.update;
  }

  async prepare(context: FieldOperationPluginContext): Promise<Result<undefined, DomainError>> {
    if (context.target.kind !== FieldOperationTargetKind.direct) {
      return ok(undefined);
    }

    const tableId = context.table.id().toString();
    const previousForeignTableIds = await this.collectPreviousForeignTableIds(context);
    if (previousForeignTableIds.isErr()) {
      return err(previousForeignTableIds.error);
    }

    try {
      for (const foreignTable of context.payload.foreignTables) {
        const foreignTableId = foreignTable.id().toString();
        if (previousForeignTableIds.value.has(foreignTableId)) {
          continue;
        }
        await this.fieldReferenceAdmission.assertNewForeignTableAllowed(tableId, foreignTableId);
      }
    } catch (error) {
      if (!(error instanceof CustomHttpException)) {
        throw error;
      }

      return err(toCrossBaseLinkDomainError(error, { operation: context.kind, tableId }));
    }

    return ok(undefined);
  }

  async beforePersist(context: FieldOperationPluginContext): Promise<Result<void, DomainError>> {
    if (
      context.kind !== FieldOperationKind.update ||
      context.target.kind !== FieldOperationTargetKind.direct ||
      !context.result
    ) {
      return ok(undefined);
    }

    const { previousField } = context.payload;
    const { updatedField } = context.result;
    const previousIds = await this.collectForeignTableIds(previousField);
    if (previousIds.isErr()) {
      return err(previousIds.error);
    }
    const updatedIds = await this.collectForeignTableIds(updatedField);
    if (updatedIds.isErr()) {
      return err(updatedIds.error);
    }
    const kept = [...updatedIds.value].filter((id) => previousIds.value.has(id));
    const primaryFieldId = context.table.primaryFieldId();
    if (!kept.length || this.readsTheSame(previousField, updatedField, primaryFieldId)) {
      return ok(undefined);
    }

    const tableId = context.table.id().toString();
    try {
      for (const foreignTableId of kept) {
        await this.fieldReferenceAdmission.assertForeignTableReadAllowed(tableId, foreignTableId);
      }
    } catch (error) {
      if (!(error instanceof CustomHttpException)) {
        throw error;
      }

      return err(toCrossBaseLinkDomainError(error, { operation: context.kind, tableId }));
    }

    return ok(undefined);
  }

  /** A field that cannot be described is taken to read something new. */
  private readsTheSame(previous: Field, updated: Field, primaryFieldId: FieldId): boolean {
    const previousDto = mapFieldToDto(previous, primaryFieldId);
    const updatedDto = mapFieldToDto(updated, primaryFieldId);
    return (
      previousDto.isOk() &&
      updatedDto.isOk() &&
      isSameReferenceReadSurface(
        previousDto.value as IReferenceFieldShape,
        updatedDto.value as IReferenceFieldShape
      )
    );
  }

  private async collectForeignTableIds(
    field: Field
  ): Promise<Result<ReadonlySet<string>, DomainError>> {
    const references = await new LinkForeignTableReferenceVisitor().collect([field]);
    if (references.isErr()) {
      return err(references.error);
    }

    return ok(new Set(references.value.map((reference) => reference.foreignTableId.toString())));
  }

  private async collectPreviousForeignTableIds(
    context: FieldOperationPluginContext
  ): Promise<Result<ReadonlySet<string>, DomainError>> {
    if (context.kind !== FieldOperationKind.update) {
      return ok(new Set());
    }

    return this.collectForeignTableIds(context.payload.previousField);
  }
}
