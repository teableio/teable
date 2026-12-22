import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { Table } from '../../domain/table/Table';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import type { ITableSchemaRepository } from '../../ports/TableSchemaRepository';

export const dbTableNameTakenError = (dbTableName: string): DomainError =>
  domainError.validation({
    code: 'validation.table.db_table_name_taken',
    message: `dbTableName ${dbTableName} already exists`,
    details: { dbTableName },
  });

/**
 * Refuse tables whose relation already exists in the data database. Call it
 * before the metadata transaction opens: otherwise creating the relation fails
 * after that commit, and schema repair adopts what is there (another table's
 * rows or a link junction), which the new table then drops when it is deleted.
 * Inside that transaction it would hold one pooled connection while waiting for
 * another.
 */
export const ensureTableRelationsFree = async (
  tableSchemaRepository: ITableSchemaRepository,
  context: IExecutionContext,
  tables: ReadonlyArray<Table>
): Promise<Result<void, DomainError>> => {
  if (!tableSchemaRepository.findExistingRelations || tables.length === 0) return ok(undefined);
  const existing = await tableSchemaRepository.findExistingRelations(context, tables);
  if (existing.isErr()) return err(existing.error);
  const [dbTableName] = existing.value;
  return dbTableName === undefined ? ok(undefined) : err(dbTableNameTakenError(dbTableName));
};
