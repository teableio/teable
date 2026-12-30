import {
  ActorId,
  startOperationAttribution,
  v2CoreTokens,
  withTableSchemaCoordination,
  type DomainError,
  type ITableSchemaCoordination,
} from '@teable/v2-core';
import { ok, type Result } from 'neverthrow';
import type { V2ContainerService } from '../../v2/v2-container.service';

/**
 * Removes held values while no undo restores fields of the table. One does so field by field, each
 * in a transaction of its own, and can still be at it when the time of the row it reads is up. It
 * holds the lease of the table all along, and this fails while it does.
 */
export const sweepUnderTableLease = async <T>(
  v2ContainerService: Pick<V2ContainerService, 'getContainerForTable'>,
  tableId: string,
  sweep: () => Promise<T>
): Promise<Result<T, DomainError>> => {
  const container = await v2ContainerService.getContainerForTable(tableId);
  return withTableSchemaCoordination(
    {
      actorId: ActorId.create('system')._unsafeUnwrap(),
      operationAttribution: startOperationAttribution(),
    },
    container.resolve<ITableSchemaCoordination>(v2CoreTokens.tableSchemaCoordination),
    [tableId],
    'shared',
    async () => ok(await sweep())
  );
};
