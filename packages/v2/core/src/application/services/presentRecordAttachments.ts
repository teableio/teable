import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import { resolveEffectiveField } from '../../domain/table/fields/effectiveField';
import type { Field } from '../../domain/table/fields/Field';
import { FieldKeyType } from '../../domain/table/fields/FieldKeyType';
import { AttachmentField } from '../../domain/table/fields/types/AttachmentField';
import type { Table } from '../../domain/table/Table';
import type { IAttachmentUrlSignerService } from '../../ports/AttachmentUrlSignerService';
import { isPublicAttachment } from './applyAttachmentPublicLinks';
import { FieldKeyResolverService } from './FieldKeyResolverService';
import { presentAttachmentCells, type AttachmentCellToPresent } from './presentAttachmentCells';

type RecordLike = { readonly id?: string; readonly fields: Record<string, unknown> };

/** Whether the field holds attachments; a lookup holds what it looks up. */
export const holdsAttachments = (field: Field): boolean =>
  resolveEffectiveField(field) instanceof AttachmentField;

/** The attachment cells of the rows, and how to put their presented values back. */
const collectCells = <T extends RecordLike>(
  table: Table,
  records: ReadonlyArray<T>,
  fieldKeyType: FieldKeyType
) => {
  const tableId = table.id().toString();
  const fields = table
    .getFields()
    .filter(holdsAttachments)
    .map((field) => ({
      key: FieldKeyResolverService.getFieldKey(field, fieldKeyType),
      fieldId: field.id().toString(),
      isPublic: isPublicAttachment(field),
    }));
  const cells: Array<AttachmentCellToPresent & { index: number; key: string }> = records.flatMap(
    (record, index) =>
      fields.flatMap(({ key, fieldId, isPublic }) => {
        const value = Object.hasOwn(record.fields, key) ? record.fields[key] : undefined;
        if (value == null) return [];
        const publicAt =
          isPublic && record.id ? { tableId, recordId: record.id, fieldId } : undefined;
        return [{ index, key, value, publicAt }];
      })
  );
  const rebuild = (values: ReadonlyArray<unknown>): T[] => {
    const presented = records.map((record) => ({ ...record.fields }));
    cells.forEach(({ index, key }, i) => {
      presented[index]![key] = values[i];
    });
    return records.map((record, index) => ({ ...record, fields: presented[index]! }));
  };
  return { cells, rebuild };
};

/**
 * Presents the attachments of records read from a table, lookups of attachments included: signed
 * URLs, and the public links of fields with public links on. A stored cell keeps no URL that
 * lasts, so a read that skips this hands out none or one that expires. A row without an id, such
 * as a group header or a paste preview, names no record, so it gets no public links.
 */
export const presentRecordAttachments = async <T extends RecordLike>(
  table: Table,
  records: ReadonlyArray<T>,
  fieldKeyType: FieldKeyType,
  signer: IAttachmentUrlSignerService
): Promise<Result<T[], DomainError>> => {
  const { cells, rebuild } = collectCells(table, records, fieldKeyType);
  if (!cells.length) return ok([...records]);
  return (await presentAttachmentCells(cells, signer)).map(rebuild);
};

/**
 * `presentRecordAttachments` for a list read: the records and their group headers in one signer
 * call. Group headers are keyed by field id whatever the read's key type.
 */
export const presentRecordListAttachments = async <T extends RecordLike, G extends RecordLike>(
  table: Table,
  list: { readonly records: ReadonlyArray<T>; readonly groups?: ReadonlyArray<G> },
  fieldKeyType: FieldKeyType,
  signer: IAttachmentUrlSignerService
): Promise<Result<{ records: T[]; groups?: G[] }, DomainError>> => {
  const records = collectCells(table, list.records, fieldKeyType);
  const groups = list.groups && collectCells(table, list.groups, FieldKeyType.Id);
  const cells = [...records.cells, ...(groups?.cells ?? [])];
  if (!cells.length)
    return ok({ records: [...list.records], groups: list.groups && [...list.groups] });
  return (await presentAttachmentCells(cells, signer)).map((values) => ({
    records: records.rebuild(values.slice(0, records.cells.length)),
    groups: groups?.rebuild(values.slice(records.cells.length)),
  }));
};
