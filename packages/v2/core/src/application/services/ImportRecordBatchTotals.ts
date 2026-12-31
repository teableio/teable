import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import {
  isRecordsBatchCreatedEvent,
  RecordsBatchCreated,
} from '../../domain/table/events/RecordsBatchCreated';
import {
  isRecordsBatchUpdatedEvent,
  RecordsBatchUpdated,
} from '../../domain/table/events/RecordsBatchUpdated';

/**
 * Counts only metadata while the request-owned spool holds complete record snapshots: the chunks of
 * an import, and those of an update whose size is known when its last page is written.
 */
export class ImportRecordBatchTotals {
  private readonly totals = new Map<
    string,
    { totalRecordCount: number; totalChunkCount: number }
  >();

  observe(events: ReadonlyArray<IDomainEvent>): void {
    for (const event of events) {
      const key = this.key(event);
      if (key === undefined) continue;
      const total = this.totals.get(key) ?? { totalRecordCount: 0, totalChunkCount: 0 };
      if (isRecordsBatchCreatedEvent(event)) total.totalRecordCount += event.records.length;
      if (isRecordsBatchUpdatedEvent(event)) total.totalRecordCount += event.updates.length;
      total.totalChunkCount++;
      this.totals.set(key, total);
    }
  }

  finalize(event: IDomainEvent): IDomainEvent {
    const key = this.key(event);
    const total = key === undefined ? undefined : this.totals.get(key);
    if (!total) return event;
    if (isRecordsBatchCreatedEvent(event) && event.orchestration) {
      const finalized = RecordsBatchCreated.create({
        baseId: event.baseId,
        tableId: event.tableId,
        records: event.records,
        source: event.source,
        auditSource: event.auditSource,
        orchestration: { ...event.orchestration, ...total },
      });
      return Object.assign(finalized, { occurredAt: event.occurredAt, requestId: event.requestId });
    }
    if (isRecordsBatchUpdatedEvent(event) && event.orchestration) {
      const finalized = RecordsBatchUpdated.create({
        baseId: event.baseId,
        tableId: event.tableId,
        updates: event.updates,
        source: event.source,
        auditSource: event.auditSource,
        orchestration: { ...event.orchestration, ...total },
      });
      return Object.assign(finalized, { occurredAt: event.occurredAt, requestId: event.requestId });
    }
    return event;
  }

  private key(event: IDomainEvent): string | undefined {
    const isImport = isRecordsBatchCreatedEvent(event) && event.source.type === 'import';
    if (!isImport && !isRecordsBatchUpdatedEvent(event)) return undefined;
    if (event.orchestration?.scope !== 'chunk') return undefined;
    const { operationId, groupId } = event.orchestration;
    return `${event.name.toString()}:${event.tableId.toString()}:${operationId ?? groupId ?? ''}`;
  }
}
