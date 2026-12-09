import { err, ok } from 'neverthrow';
import { z } from 'zod';

import { domainError } from '../../domain/shared/DomainError';
import { TableImportCompleted } from '../../domain/table/events/TableImportCompleted';
import type { EventType } from '../../ports/EventHandler';
import type { IProjectionMessageCodec } from '../../ports/ProjectionMessage';

export const importReceiptSchema = z
  .object({
    baseId: z.string(),
    tableId: z.string(),
    receiptId: z.string().uuid(),
  })
  .strict();

export const tableImportCompletedCodec: IProjectionMessageCodec<
  TableImportCompleted,
  z.infer<typeof importReceiptSchema>
> = {
  eventType: TableImportCompleted as EventType<TableImportCompleted>,
  messageName: 'table.import.completed.v1',
  schemaVersion: 1,
  encode: (event) =>
    ok({
      baseId: event.baseId.toString(),
      tableId: event.tableId.toString(),
      receiptId: event.receiptId,
    }),
  decode: (payload) => {
    const result = importReceiptSchema.safeParse(payload);
    return result.success
      ? ok(result.data)
      : err(domainError.validation({ message: 'Invalid import receipt' }));
  },
  route: (event) => ({
    transactionScope: 'data',
    baseId: event.baseId.toString(),
    tableId: event.tableId.toString(),
    streamKey: event.tableId.toString(),
  }),
};
