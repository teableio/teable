import { Injectable } from '@nestjs/common';
import { PrismaService } from '@teable/db-main-prisma';
import {
  DurableProjectionHandler,
  TableImportCompleted,
  importReceiptSchema,
  type IDurableProjectionContext,
  type IDurableProjectionHandler,
  type ProjectionDeliveryError,
  type ProjectionDeliveryOutcome,
  type ProjectionMessageJson,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { err, ok, type Result } from 'neverthrow';
import { DataDbClientManager } from '../../global/data-db-client-manager.service';
import { PerformanceCacheService } from '../../performance-cache';
import { generateBaseNodeListCacheKey } from '../../performance-cache/generate-keys';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from './v2-projection-registrar';

const messageName = 'table.import.completed.v1';
export const importPublicationAudit = Symbol('importPublicationAudit');
export type ImportPublicationAudit = (
  tx: Pick<PrismaService, '$executeRaw'>,
  context: IDurableProjectionContext,
  table: { baseId: string; tableId: string; name: string; spaceId: string }
) => Promise<void>;

@DurableProjectionHandler(TableImportCompleted, messageName, {
  id: 'table.import.publish.v1',
  idempotency: 'convergent',
})
export class V2ImportReceiptProjection implements IDurableProjectionHandler<ProjectionMessageJson> {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routes: DataDbClientManager,
    private readonly cache: PerformanceCacheService,
    private readonly container: DependencyContainer
  ) {}

  async handle(
    context: IDurableProjectionContext,
    message: ProjectionMessageJson
  ): Promise<Result<ProjectionDeliveryOutcome, ProjectionDeliveryError>> {
    const parsed = importReceiptSchema.safeParse(message);
    if (!parsed.success) {
      return err({
        code: 'import.invalid_receipt',
        message: 'Invalid import receipt',
        retryability: 'terminal',
      });
    }
    const { baseId, tableId, receiptId } = parsed.data;
    const publication = await this.prisma.$tx(async (tx) => {
      // Freeze the owning base and its binding through the metadata publication. A worker
      // draining a retired database must prove the same receipt on the current route.
      type PublicationTable = { space_id: string; name: string };
      const [pending] = await tx.$queryRaw<PublicationTable[]>`
        SELECT b.space_id, COALESCE(o.payload->>'tableName', t.name) AS name
        FROM base b JOIN table_meta t ON t.base_id = b.id
        JOIN schema_operation o ON o.table_id = t.id AND o.base_id = b.id
        WHERE b.id = ${baseId} AND t.id = ${tableId} AND b.deleted_time IS NULL
          AND t.deleted_time IS NULL AND t.provision_state = 'pending'
          AND o.type = 'table.import' AND o.status = 'pending'
          AND o.idempotency_key = ${`table.import:${receiptId}`}
          AND o.payload->>'receiptId' = ${receiptId}
        FOR SHARE OF b FOR UPDATE OF t, o`;
      // A completed operation remains proof of publication after rename, trash or purge.
      // Older receipts lack a name snapshot and can still use surviving metadata.
      const table =
        pending ??
        (
          await tx.$queryRaw<PublicationTable[]>`
        SELECT b.space_id, COALESCE(o.payload->>'tableName', t.name) AS name
        FROM schema_operation o JOIN base b ON b.id = o.base_id
        LEFT JOIN table_meta t ON t.id = o.table_id AND t.base_id = b.id
        WHERE b.id = ${baseId} AND b.deleted_time IS NULL AND o.table_id = ${tableId}
          AND o.type = 'table.import' AND o.status = 'ready'
          AND o.idempotency_key = ${`table.import:${receiptId}`} AND o.payload->>'receiptId' = ${receiptId}
          AND COALESCE(o.payload->>'tableName', t.name) IS NOT NULL
        FOR SHARE OF b`
        )[0];
      if (!table) return 'unrelated';
      const [binding] = await tx.$queryRaw<
        {
          data_db_connection_id: string | null;
          mode: string;
          state: string;
        }[]
      >`
        SELECT data_db_connection_id, mode, state FROM space_data_db_binding
        WHERE space_id = ${table.space_id} FOR SHARE`;
      if (binding?.mode === 'byodb') {
        if (binding.state !== 'ready') return 'route-unavailable';
        const connections = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM data_db_connection WHERE id = ${binding.data_db_connection_id}
          AND status = 'ready' FOR SHARE`;
        if (!connections.length) return 'route-unavailable';
      } else if (pending) {
        return 'route-unavailable';
      }
      // A connection reset or schema migration can also fail the read with an exception.
      // Only a successful lookup can establish the absence of this receipt.
      let payload: unknown;
      try {
        const data = await this.routes.dataPrismaForBasePreviewReadOnly(baseId);
        if (!data) return 'route-unavailable';
        const evidence = await data.domainEventOutbox.findFirst({
          where: { id: context.eventId, baseId, tableId, messageName },
          select: { payload: true },
        });
        payload = evidence?.payload;
      } catch {
        return 'route-unavailable';
      }
      const verified = importReceiptSchema.safeParse(payload);
      if (
        !verified.success ||
        verified.data.receiptId !== receiptId ||
        verified.data.baseId !== baseId ||
        verified.data.tableId !== tableId
      )
        return 'unrelated';
      if (this.container.isRegistered(importPublicationAudit, true)) {
        await this.container.resolve<ImportPublicationAudit>(importPublicationAudit)(tx, context, {
          baseId,
          tableId,
          name: table.name,
          spaceId: table.space_id,
        });
      }
      if (!pending) return 'published';

      // Same lock order as request-side publication: table metadata, then schema operation.
      const updated = await tx.$queryRaw<{ id: string }[]>`
        WITH published AS (
          UPDATE table_meta SET provision_state = 'ready', actor_storage_version = 1,
            last_modified_time = now(), last_modified_by = ${context.actorId}
          WHERE id = ${tableId} AND base_id = ${baseId} AND deleted_time IS NULL
            AND provision_state = 'pending' AND actor_storage_version = 0
            AND EXISTS (SELECT 1 FROM schema_operation WHERE table_id = ${tableId}
              AND base_id = ${baseId} AND type = 'table.import' AND status = 'pending'
              AND payload->>'receiptId' = ${receiptId}) RETURNING id
        ) UPDATE schema_operation SET status = 'ready', phase = 'ready',
          last_modified_time = now(), last_modified_by = ${context.actorId}, last_error = NULL
        WHERE table_id IN (SELECT id FROM published) AND base_id = ${baseId}
          AND type = 'table.import' AND status = 'pending' AND payload->>'receiptId' = ${receiptId}
        RETURNING id`;
      if (updated.length !== 1) throw new Error('Import publication did not update its receipt');
      return 'published';
    });
    if (publication === 'route-unavailable') {
      return err({
        code: 'import.route_unavailable',
        message: 'Cannot verify the import on its current data route',
        retryability: 'deferred',
      });
    }
    if (publication === 'unrelated')
      return ok({ kind: 'noop', reasonCode: 'import-receipt-unmatched' });
    // Redelivery after a committed publication must finish invalidating the directory.
    await this.cache.del(generateBaseNodeListCacheKey(baseId), { throwOnError: true });
    return ok({ kind: 'applied', effectReceipt: { kind: 'convergent', identity: receiptId } });
  }
}

@V2ProjectionRegistrar()
@Injectable()
export class V2ImportReceiptRegistrar implements IV2ProjectionRegistrar {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routes: DataDbClientManager,
    private readonly cache: PerformanceCacheService
  ) {}

  registerProjections(container: DependencyContainer): void {
    container.registerInstance(
      V2ImportReceiptProjection,
      new V2ImportReceiptProjection(this.prisma, this.routes, this.cache, container)
    );
  }
}
