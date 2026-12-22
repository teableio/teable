import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type { FieldlessTrashTarget } from '../domain/table/FieldlessTrashTarget';
import type { LinkField } from '../domain/table/fields/types/LinkField';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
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

export type TableSchemaDeleteOptions = TableDeleteOptions & {
  /** Retain authoritative edges for manual reconciliation across an independent data commit. */
  linkRecovery?: { operationId: string; fields: ReadonlyArray<LinkField> };
};

export type ActorColumnsEnablePhase = 'prepare' | 'validate' | 'verify';

export interface ITableSchemaRepository {
  /**
   * The `dbTableName`s of `tables` that already name a relation in the data
   * database. Creation checks this before its metadata commits: creating on an
   * existing relation fails only after that commit, and schema repair would then
   * adopt the relation.
   */
  findExistingRelations?(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<string>, DomainError>>;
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
   * The schema-operation caller publishes capability only after all required phases commit.
   *
   * When coordinated across multiple leases:
   * - `'prepare'`: install missing columns and unvalidated invariants under a short exclusive lease
   *   (no-op if compatible columns and matching invariants are already present).
   * - `'validate'`: validate existing rows online outside the exclusive schema lease
   *   (no-op if invariants are already validated).
   * - `'verify'`: read-only check under the final exclusive lease before capability publication.
   * - omitted: install and validate in the caller's single transaction (empty-table repair).
   */
  ensureActorColumns(
    context: IExecutionContext,
    table: Table,
    phase?: ActorColumnsEnablePhase
  ): Promise<Result<void, DomainError>>;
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
  /** Reapply metadata statements after the data transaction for the same update committed. */
  updateMetadataAfterDataCommit?(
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
    options?: TableSchemaDeleteOptions
  ): Promise<Result<void, DomainError>>;
  /**
   * Whether the data side of a soft deletion committed. Split databases commit the
   * data transaction before the metadata settlement, so a retry uses this receipt to
   * tell an interrupted (rolled back) deletion from an ambiguous one.
   */
  hasDeletionCommitEvidence?(
    context: IExecutionContext,
    table: Table,
    deletionId: string
  ): Promise<Result<boolean, DomainError>>;
}
