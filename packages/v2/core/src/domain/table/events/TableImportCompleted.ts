import type { BaseId } from '../../base/BaseId';
import type { IDomainEvent } from '../../shared/DomainEvent';
import { DomainEventName } from '../../shared/DomainEventName';
import { OccurredAt } from '../../shared/OccurredAt';
import type { TableId } from '../TableId';

/** Journaled in the transaction that inserts every row of a newly imported table. */
export class TableImportCompleted implements IDomainEvent {
  readonly name = DomainEventName.tableImportCompleted();
  readonly occurredAt = OccurredAt.now();

  constructor(
    readonly baseId: BaseId,
    readonly tableId: TableId,
    readonly receiptId: string
  ) {}
}
