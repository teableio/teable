import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import type { FieldlessTrashTarget } from '../domain/table/FieldlessTrashTarget';
import type { Table } from '../domain/table/Table';
import type { IExecutionContext } from './ExecutionContext';
import type { TableDeleteOptions } from './TableRepository';

export type TableSchemaInsertManyOptions = {
  knownTables?: ReadonlyArray<Table>;
  /**
   * The caller is creating brand-new empty physical tables and will load records afterwards.
   * Adapters may skip data repair/backfill SQL that is only needed for existing rows.
   */
  optimizeForEmptyTables?: boolean;
  /**
   * The caller will perform system/restore writes that do not need undo snapshots while loading.
   * Adapters may defer undo-capture trigger setup until the first normal record mutation.
   */
  skipUndoCaptureSetup?: boolean;
};

export interface ITableSchemaRepository {
  insert(context: IExecutionContext, table: Table): Promise<Result<void, DomainError>>;
  ensureInserted?(context: IExecutionContext, table: Table): Promise<Result<void, DomainError>>;
  /**
   * Create the physical table only when it is missing. Do not replay field
   * schema on an existing relation — that can recreate unique indexes.
   */
  ensurePhysicalTable?(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>>;
  /**
   * Explicitly enable physical actor storage in the caller's data transaction.
   * The schema-operation caller publishes capability only after that transaction commits.
   */
  ensureActorColumns(context: IExecutionContext, table: Table): Promise<Result<void, DomainError>>;
  insertMany(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    options?: TableSchemaInsertManyOptions
  ): Promise<Result<void, DomainError>>;
  ensureInsertedMany?(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>>;
  update(
    context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>>;
  /**
   * Create `__row_<viewId>` columns, backfill them, and build their indexes
   * on the non-transactional handle. Callers must invoke this before opening
   * the request transaction: CREATE INDEX CONCURRENTLY waits for an open
   * snapshot and deadlocks with it.
   */
  prepareViewRowOrderStorage?(
    context: IExecutionContext,
    table: Table,
    viewIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>>;
  delete(
    context: IExecutionContext,
    table: Table | FieldlessTrashTarget,
    options?: TableDeleteOptions
  ): Promise<Result<void, DomainError>>;
}
