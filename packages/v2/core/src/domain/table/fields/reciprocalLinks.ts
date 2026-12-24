import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../shared/DomainError';
import type { Table } from '../Table';
import type { TableId } from '../TableId';
import { LinkField } from './types/LinkField';

type LinkEnd = { tableId: TableId; field: LinkField };

const pointsAt = (from: LinkEnd, to: LinkEnd): boolean =>
  !from.field.isOneWay() &&
  from.field.foreignTableId().equals(to.tableId) &&
  from.field.symmetricFieldId()?.equals(to.field.id()) === true;

/** The two fields of one two-way link name each other, across the tables they link. */
const areTwoEnds = (a: LinkEnd, b: LinkEnd): boolean =>
  !a.field.id().equals(b.field.id()) &&
  pointsAt(a, b) &&
  pointsAt(b, a) &&
  a.field.relationship().equals(b.field.relationship().reverse());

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
  if (!otherId) return undefined;
  const found = foreignTable.getField((candidate) => candidate.id().equals(otherId));
  if (found.isErr() || !(found.value instanceof LinkField)) return undefined;
  const other = found.value;
  return areTwoEnds({ tableId, field }, { tableId: foreignTable.id(), field: other })
    ? other
    : undefined;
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
    if (!other || id >= other.field.id().toString() || !areTwoEnds(end, other)) continue;
    const otherKeeps = keepsKeyColumn(other.field) && !keepsKeyColumn(end.field);
    const result = otherKeeps
      ? end.field.shareStorageOf(other.field)
      : other.field.shareStorageOf(end.field);
    if (result.isErr()) return result;
  }
  return ok(undefined);
};
