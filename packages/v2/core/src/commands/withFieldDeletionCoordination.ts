import { err, type Result } from 'neverthrow';

import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { TableId } from '../domain/table/TableId';
import { getUnitOfWorkTransaction, type IExecutionContext } from '../ports/ExecutionContext';
import {
  resolveScopedTableSchemaLease,
  type ITableSchemaCoordination,
} from '../ports/TableSchemaCoordination';

const FIELD_DELETION_WAIT_MS = 15_000;
const MAX_ACQUISITIONS = 5;

export async function withFieldDeletionCoordination<T>(
  context: IExecutionContext,
  tableId: TableId,
  coordination: ITableSchemaCoordination,
  execute: () => Promise<Result<T, DomainError>>
): Promise<Result<T, DomainError>> {
  const tableIds = [tableId.toString()];
  const scoped = resolveScopedTableSchemaLease(context, tableIds, 'exclusive');
  const nested =
    context.batchTransaction ||
    getUnitOfWorkTransaction(context, 'meta') ||
    getUnitOfWorkTransaction(context, 'data');
  const deadline = new AbortController();
  const signal = context.abortSignal
    ? AbortSignal.any([context.abortSignal, deadline.signal])
    : deadline.signal;
  const expiresAt = performance.now() + FIELD_DELETION_WAIT_MS;
  const timer = setTimeout(() => deadline.abort(), FIELD_DELETION_WAIT_MS);
  try {
    // Rejoin at the back of the queue between ordinary lock waits. A single long
    // exclusive waiter would block later record writes behind a running computation.
    for (let attempt = 1; ; attempt++) {
      const lease = scoped ?? (await coordination.acquire(context, tableIds, 'exclusive', signal));
      // A grant can resume before the timer callback after an event-loop stall.
      if (signal.aborted || performance.now() >= expiresAt) {
        if (lease.isOk()) await lease.value.release();
        if (context.abortSignal?.aborted) {
          return err(
            domainError.infrastructure({
              code: 'schema_coordination.cancelled',
              message: 'Table schema coordination acquisition cancelled',
            })
          );
        }
        return err(
          domainError.conflict({
            code: 'schema_coordination.busy',
            message: 'Field deletion is waiting for an active operation; retry the request',
            details: { tableIds, mode: 'exclusive' },
          })
        );
      }
      if (lease.isErr()) {
        // An uncovered parent lease cannot expand, and an open transaction may
        // already hold locks the other operation needs in order to finish.
        if (
          scoped ||
          nested ||
          attempt >= MAX_ACQUISITIONS ||
          lease.error.code !== 'schema_coordination.busy'
        ) {
          return err(lease.error);
        }
        continue;
      }
      clearTimeout(timer);
      try {
        return await execute();
      } finally {
        await lease.value.release();
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
