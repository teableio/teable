import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { ICellValueSpec } from '../../domain/table/records/specs/values/ICellValueSpecVisitor';
import type { TableId } from '../../domain/table/TableId';
import type { IExecutionContext } from '../../ports/ExecutionContext';

export interface ICellValueSpecResolver<TSpec extends ICellValueSpec = ICellValueSpec> {
  supports(spec: ICellValueSpec): spec is TSpec;
  resolveSpecs(
    context: IExecutionContext,
    tableId: TableId,
    specs: ReadonlyArray<TSpec>,
    /** Returns the stored value of the exact cell targeted by the indexed spec. */
    storedValueAt?: (index: number) => unknown
  ): Promise<Result<ReadonlyArray<ICellValueSpec>, DomainError>>;
}
