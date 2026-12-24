import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import { TableRecord } from '../../domain/table/records/TableRecord';
import type { Table } from '../../domain/table/Table';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import type { RestoreRecordInput } from '../RestoreRecordsCommand';

export const toTableRecord = (
  table: Table,
  readModel: TableRecordReadModel
): Result<TableRecord, DomainError> =>
  TableRecord.fromRawFieldValues({
    id: readModel.id,
    tableId: table.id(),
    fields: readModel.fields,
  });

export const toRestoredTableRecords = (
  table: Table,
  snapshots: ReadonlyArray<RestoreRecordInput>
): Result<ReadonlyArray<TableRecord>, DomainError> => {
  const records: TableRecord[] = [];
  for (const { recordId, fields } of snapshots) {
    const record = TableRecord.fromSnapshot({ id: recordId, tableId: table.id(), fields });
    if (record.isErr()) return err(record.error);
    records.push(record.value);
  }
  return ok(records);
};
