import { TableRecord, type DomainError, type Result, type Table } from '@teable/v2-core';

export interface IV2TrashRecordSnapshotLike {
  id: string;
  fields: Record<string, unknown>;
}

export const resolveV2TrashRecordDisplayName = (
  table: Table,
  snapshot: IV2TrashRecordSnapshotLike
): Result<string | null, DomainError> => {
  return TableRecord.fromSnapshot({
    id: snapshot.id,
    tableId: table.id(),
    fields: snapshot.fields,
  }).andThen((record) => record.displayName(table));
};
