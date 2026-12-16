import { err, ok } from 'neverthrow';
import { z } from 'zod';

import { domainError } from '../../domain/shared/DomainError';
import { TableTrashed } from '../../domain/table/events/TableTrashed';
import type { EventType } from '../../ports/EventHandler';
import type { IProjectionMessageCodec } from '../../ports/ProjectionMessage';

export const tableTrashedMessage = z.object({ baseId: z.string(), tableId: z.string() }).strict();
export const tableTrashedProjectionCodec: IProjectionMessageCodec<
  TableTrashed,
  z.infer<typeof tableTrashedMessage>
> = {
  eventType: TableTrashed as EventType<TableTrashed>,
  messageName: 'table.trashed.v1',
  schemaVersion: 1,
  encode: (event) => ok({ baseId: event.baseId.toString(), tableId: event.tableId.toString() }),
  decode: (payload) => {
    const parsed = tableTrashedMessage.safeParse(payload);
    return parsed.success
      ? ok(parsed.data)
      : err(domainError.validation({ message: 'Invalid table trash receipt' }));
  },
  route: (event) => ({
    transactionScope: 'meta',
    baseId: event.baseId.toString(),
    tableId: event.tableId.toString(),
    streamKey: event.tableId.toString(),
  }),
};
