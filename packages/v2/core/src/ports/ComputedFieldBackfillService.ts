import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';
import type { Field } from '../domain/table/fields/Field';
import type { FieldId } from '../domain/table/fields/FieldId';
import type { Table } from '../domain/table/Table';
import type { IExecutionContext } from './ExecutionContext';

/** The computed fields that were actually backfilled (after filtering). */
export type ComputedFieldBackfillManyResult = {
  readonly fields: ReadonlyArray<Field>;
};

export interface IComputedFieldBackfillService {
  /** Check whether a projected computed rewrite can proceed under the current backfill policy. */
  assertCanBackfill(
    context: IExecutionContext,
    input: { table: Table; field: Field }
  ): Promise<Result<void, DomainError>>;

  /**
   * Complete stored computed values for tables in the same base, in dependency order.
   *
   * `serializeWithWriters` makes the completion exclusive with record writers: the
   * adapter locks every table it will complete, in one transaction, before it reads.
   * Without it a writer that commits while the backfill is waiting leaves the stale
   * value it computed from the older row version (T8883: base duplicate finalization).
   * Callers that already hold those locks keep the default and must not nest it.
   */
  executeSyncTables(
    context: IExecutionContext,
    input: {
      tables: ReadonlyArray<Table>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
      serializeWithWriters?: boolean;
      lockTimeoutMs?: number;
      seedFieldIds?: ReadonlyArray<FieldId>;
    }
  ): Promise<Result<void, DomainError>>;
}
