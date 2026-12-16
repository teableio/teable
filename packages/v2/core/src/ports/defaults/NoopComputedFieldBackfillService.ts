import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { Field } from '../../domain/table/fields/Field';
import type { FieldId } from '../../domain/table/fields/FieldId';
import type { Table } from '../../domain/table/Table';
import type { IComputedFieldBackfillService } from '../ComputedFieldBackfillService';
import type { IExecutionContext } from '../ExecutionContext';

export class NoopComputedFieldBackfillService implements IComputedFieldBackfillService {
  async assertCanBackfill(
    _context: IExecutionContext,
    _input: { table: Table; field: Field }
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }

  async executeSyncTables(
    _context: IExecutionContext,
    _input: {
      tables: ReadonlyArray<Table>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
      serializeWithWriters?: boolean;
      lockTimeoutMs?: number;
      seedFieldIds?: ReadonlyArray<FieldId>;
    }
  ): Promise<Result<void, DomainError>> {
    return ok(undefined);
  }
}
