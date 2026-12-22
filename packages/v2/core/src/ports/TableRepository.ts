import type { Result } from 'neverthrow';

import type { BaseId } from '../domain/base/BaseId';
import type { DomainError } from '../domain/shared/DomainError';
import type { ISpecification } from '../domain/shared/specification/ISpecification';
import type { FieldlessTrashTarget } from '../domain/table/FieldlessTrashTarget';
import type { FieldId } from '../domain/table/fields/FieldId';
import type { ITableSpecVisitor } from '../domain/table/specs/ITableSpecVisitor';
import type { Table } from '../domain/table/Table';
import type { TableId } from '../domain/table/TableId';
import type { TableSortKey } from '../domain/table/TableSortKey';
import type { IExecutionContext } from './ExecutionContext';
import type { IFindOptions } from './RepositoryQuery';
import type {
  SchemaOperationPhase,
  SchemaOperationStatus,
  SchemaOperationType,
} from './SchemaOperationRepository';

export type TableQueryState =
  | 'active'
  | 'activeWithPending'
  | 'activeAnyProvision'
  | 'deleted'
  | 'all';

export type TableFindOptions = IFindOptions<TableSortKey> & {
  state?: TableQueryState;
  /** Field-deletion reactions operate on active fields. A ready legacy table with none cannot react. */
  omitFieldless?: boolean;
};

export type TableLockMode = 'forUpdate';

export type TableFindOneOptions = Pick<TableFindOptions, 'state'> & {
  /**
   * Requires a transaction-bound execution context. The repository locks the
   * aggregate root row before hydrating its current child collection.
   */
  lock?: TableLockMode;
  /** Zero probes once without waiting; omitted uses the repository default. */
  provisionWaitMs?: number;
  /** Omit legacy fields awaiting physical storage when reading a pending table for record I/O. */
  excludePendingFields?: boolean;
  /** Read-only recovery candidate used only for a deleted table with no fields in its trash batch. */
  fieldlessRestoreOnly?: true;
};

export type FieldVersionChange = {
  fieldId: string;
  oldVersion: number;
  newVersion: number;
};

export type ViewVersionChange = {
  viewId: string;
  oldVersion: number;
  newVersion: number;
};

export type TableUpdatePersistResult = {
  fieldVersionChanges?: ReadonlyArray<FieldVersionChange>;
  viewVersionChanges?: ReadonlyArray<ViewVersionChange>;
};

export type TableDeleteMode = 'soft' | 'permanent';
export type TableProvisionState = 'pending' | 'ready' | 'error' | 'deleting';

export type TableProvisionOperationOptions = {
  operationId?: string;
  idempotencyKey?: string;
  operationType?: SchemaOperationType;
  phase?: SchemaOperationPhase;
  status?: SchemaOperationStatus;
  payload?: unknown;
  result?: unknown;
  lastError?: string | null;
  maxAttempts?: number;
  nextRunAt?: Date;
  /** Publish only after the physical CREATE transaction has confirmed its commit. */
  publishActorStorageVersion?: 1;
};

export type TableDeleteOptions = {
  mode?: TableDeleteMode;
};

/**
 * A `table.delete` intent still recorded on a table left in `deleting`, used to decide
 * whether a retry may safely start a new deletion. Pre-upgrade intents carry no
 * `deletionId`; newer ones do, and their data-side receipt decides the outcome.
 */
export type InterruptedTableDeletion = {
  operationId: string | null;
  idempotencyKey: string | null;
  deletionId: string | null;
};

export type SchemaUpdateLock =
  | { kind: 'backfill'; tableId: TableId }
  | { kind: 'conversion'; host: Table; reciprocal: Table };

/** What already stores its rows in a relation a table is about to take. */
export type DbTableNameOwner = { kind: 'table' | 'link'; id: string };

export interface ITableRepository {
  /**
   * Another table (in any state, trash included) or a link field's junction
   * that already stores its rows in `dbTableName`. `exceptTableId` itself, and
   * the links it hosts or that point at it, are not owners. Schema repair must
   * not adopt an owned relation: the table would read the owner's rows and drop
   * them when it is deleted.
   */
  findDbTableNameOwner?(
    context: IExecutionContext,
    input: { dbTableName: string; exceptTableId: string }
  ): Promise<Result<DbTableNameOwner | undefined, DomainError>>;
  findFieldlessTrashTarget?(
    context: IExecutionContext,
    baseId: BaseId,
    tableId: TableId,
    options?: { state: 'trashed'; lock?: 'forUpdate' }
  ): Promise<
    Result<
      | {
          table: FieldlessTrashTarget;
          references: ReadonlyArray<{ tableId: string; id: string; name: string }>;
        }
      | undefined,
      DomainError
    >
  >;
  /** Readiness only: never hydrate fields/views. Optional for non-persistent adapters. */
  waitForReady?(
    context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    options?: Pick<TableFindOneOptions, 'provisionWaitMs'>
  ): Promise<Result<void, DomainError>>;
  insert(context: IExecutionContext, table: Table): Promise<Result<Table, DomainError>>;
  insertMany(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>>;
  findOne(
    context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    options?: TableFindOneOptions
  ): Promise<Result<Table, DomainError>>;
  find(
    context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    options?: TableFindOptions
  ): Promise<Result<ReadonlyArray<Table>, DomainError>>;
  count?(
    context: IExecutionContext,
    spec: ISpecification<Table, ITableSpecVisitor>,
    options?: Pick<TableFindOptions, 'state'>
  ): Promise<Result<number, DomainError>>;
  /**
   * The table of the field row under each ID, removed fields included; an ID no row has is
   * left out. Optional for adapters that keep no removed fields.
   */
  findFieldTableIds?(
    context: IExecutionContext,
    fieldIds: ReadonlyArray<FieldId>
  ): Promise<Result<ReadonlyMap<string, string>, DomainError>>;
  // table identifies the row, mutateSpec drives update values via visitors.
  updateOne(
    context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<TableUpdatePersistResult | void, DomainError>>;
  /**
   * Locks and validates selected persisted View versions against a hydrated table snapshot.
   * Requires a transaction-bound context. Replay code uses it to keep cross-table snapshots
   * from overwriting a concurrent View update between state validation and mutation.
   */
  lockViewVersions?(
    context: IExecutionContext,
    table: Table,
    viewIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>>;
  /** Reserve roots before data locks. Prepared conversions must also validate their field snapshots. */
  tryLockSchemaUpdates?(
    context: IExecutionContext,
    lock: SchemaUpdateLock
  ): Promise<Result<void, DomainError>>;
  restore(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<{ deletedTime: Date } | void, DomainError>>;
  delete(
    context: IExecutionContext,
    table: Pick<Table, 'id' | 'baseId'>,
    options?: TableDeleteOptions
  ): Promise<Result<void, DomainError>>;
  setProvisionState?(
    context: IExecutionContext,
    table: Pick<Table, 'id' | 'baseId'>,
    state: TableProvisionState,
    operation?: TableProvisionOperationOptions
  ): Promise<Result<void, DomainError>>;
  setProvisionStateMany?(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    state: TableProvisionState,
    operation?: TableProvisionOperationOptions
  ): Promise<Result<void, DomainError>>;
  /**
   * Reads the recorded `table.delete` intent for a table whose provision state is
   * `deleting`; `null` when the table is not mid-deletion. Optional so non-persistent
   * adapters keep their current behaviour.
   */
  getInterruptedTableDeletion?(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<InterruptedTableDeletion | null, DomainError>>;
}
