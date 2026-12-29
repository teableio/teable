import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../shared/DomainError';
import type { Table } from '../Table';
import type { TableId } from '../TableId';
import type { Field } from './Field';
import { LinkField } from './types/LinkField';
import type { LinkFieldConfig } from './types/LinkFieldConfig';

type LinkEnd = { tableId: TableId; field: LinkField };

/** Check a candidate on the configured foreign table, using the old config for cleanup. */
export const isOtherEndOfLink = (
  field: LinkField,
  tableId: TableId,
  candidate: Field,
  config = field.config()
): candidate is LinkField =>
  candidate instanceof LinkField &&
  !field.id().equals(candidate.id()) &&
  !config.isOneWay() &&
  !candidate.isOneWay() &&
  config.symmetricFieldId()?.equals(candidate.id()) === true &&
  candidate.foreignTableId().equals(tableId) &&
  candidate.symmetricFieldId()?.equals(field.id()) === true &&
  config.relationship().equals(candidate.relationship().reverse());

export const symmetricFieldIdConflict = (): DomainError =>
  domainError.validation({
    code: 'table.id_conflict',
    message: 'The symmetric field ID belongs to a different field',
  });

/** A stale pointer to another link may also name its FK. Stop before any schema changes. */
export const resolveLinkForRemoval = (
  field: LinkField,
  tableId: TableId,
  foreignTable: Table,
  config = field.config()
): Result<LinkField | undefined, DomainError> => {
  const otherId = config.symmetricFieldId();
  if (!otherId) return ok(undefined);
  const found = foreignTable.getField((candidate) => candidate.id().equals(otherId));
  if (found.isOk() && found.value instanceof LinkField) {
    return isOtherEndOfLink(field, tableId, found.value, config)
      ? ok(found.value)
      : err(symmetricFieldIdConflict());
  }

  if (hasOtherForeignKeyOwner(field, foreignTable, config)) return err(symmetricFieldIdConflict());
  return ok(undefined);
};

// Old ID-only edits could leave the original foreign key in storage after the pointer changed.
export const hasOtherForeignKeyOwner = (
  field: LinkField,
  foreignTable: Table,
  config: LinkFieldConfig
): boolean => {
  if (!config.hasDbConfig() || config.foreignKeyNameString().unwrapOr('') !== '__id') return false;
  const owner = foreignTable.getField(
    (candidate) =>
      candidate instanceof LinkField &&
      !candidate.id().equals(field.id()) &&
      candidate.fkHostTableName().equals(config.fkHostTableName()) &&
      candidate.foreignKeyName().equals(config.selfKeyName())
  );
  return owner.isOk();
};

const linkEndsOf = (table: Table): ReadonlyArray<LinkEnd> =>
  table
    .getFields()
    .filter((field): field is LinkField => field instanceof LinkField)
    .map((field) => ({ tableId: table.id(), field }));

/** The field of `foreignTable` that already is the other end of `field`, if there is one. */
export const findOtherEndOfLink = (
  field: LinkField,
  tableId: TableId,
  foreignTable: Table
): LinkField | undefined => {
  const otherId = field.symmetricFieldId();
  if (!otherId || !field.foreignTableId().equals(foreignTable.id())) return undefined;
  const found = foreignTable.getField((candidate) => candidate.id().equals(otherId));
  return found.isOk() && isOtherEndOfLink(field, tableId, found.value) ? found.value : undefined;
};

/**
 * Gives the two ends of every two-way link in `tables` one storage.
 *
 * Fields are built one by one, and each works out its storage on its own. For a many-to-many or a
 * one-to-one link that makes two storages, so what one end writes the other never shows. One end
 * keeps its own here and the other takes it over. The ends of a one-to-many link need nothing:
 * both already name the key column of the "many" side.
 *
 * `keepsKeyColumn` says which end of a one-to-one link has the key column, where that matters.
 */
export const shareStorageOfReciprocalLinks = (
  tables: ReadonlyArray<Table>,
  keepsKeyColumn: (field: LinkField) => boolean = () => false
): Result<void, DomainError> => {
  const ends = new Map(
    tables.flatMap(linkEndsOf).map((end) => [end.field.id().toString(), end] as const)
  );
  for (const [id, end] of ends) {
    const relationship = end.field.relationship().toString();
    if (relationship !== 'manyMany' && relationship !== 'oneOne') continue;
    const other = ends.get(end.field.symmetricFieldId()?.toString() ?? '');
    // Every pair is met from both ends; the one with the smaller id handles it.
    if (!other || id >= other.field.id().toString()) continue;
    if (!end.field.foreignTableId().equals(other.tableId)) continue;
    if (!isOtherEndOfLink(end.field, end.tableId, other.field)) continue;
    const otherKeeps = keepsKeyColumn(other.field) && !keepsKeyColumn(end.field);
    const result = otherKeeps
      ? end.field.shareStorageOf(other.field)
      : other.field.shareStorageOf(end.field);
    if (result.isErr()) return result;
  }
  return ok(undefined);
};
