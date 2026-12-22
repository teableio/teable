import type { Result } from 'neverthrow';

import type { IDomainContext } from '../../shared/DomainContext';
import type { DomainError } from '../../shared/DomainError';
import { MutateOnlySpec } from '../../shared/specification/MutateOnlySpec';
import type { Field } from '../fields/Field';
import type { Table } from '../Table';
import type { TableId } from '../TableId';
import type { ITableSpecVisitor } from './ITableSpecVisitor';

export interface TableAddFieldOptions {
  domainContext?: IDomainContext;
  requireFreshId?: boolean;
  /**
   * The table the field leaves in the same update: only the symmetric field of a link pointed at
   * another table moves. Never set from what a caller sends.
   */
  movesFromTableId?: TableId;
}

export class TableAddFieldSpec<
  V extends ITableSpecVisitor = ITableSpecVisitor,
> extends MutateOnlySpec<Table, V> {
  private constructor(
    private readonly fieldValue: Field,
    private readonly options?: TableAddFieldOptions
  ) {
    super();
  }

  static create(field: Field, options?: TableAddFieldOptions): TableAddFieldSpec {
    return new TableAddFieldSpec(field, options);
  }

  requiresFreshId(): boolean {
    return this.options?.requireFreshId === true;
  }

  movesFromTableId(): TableId | undefined {
    return this.options?.movesFromTableId;
  }

  field(): Field {
    return this.fieldValue;
  }

  mutate(t: Table): Result<Table, DomainError> {
    return t.addField(this.fieldValue, {
      domainContext: this.options?.domainContext,
    });
  }

  accept(v: V): Result<void, DomainError> {
    return v.visitTableAddField(this).map(() => undefined);
  }
}
