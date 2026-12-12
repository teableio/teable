import { Injectable, Logger } from '@nestjs/common';
import type { IRecord } from '@teable/core';
import { generateOperationId } from '@teable/core';
import { ResourceType } from '@teable/openapi';
import { resolvePostgresDbOrTx, v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { deleteAttachmentTableRefsByRecordIds } from '@teable/v2-adapter-table-repository-postgres';
import {
  ProjectionHandler,
  SameTxProjectionHandler,
  RecordsDeleted,
  TableRestored,
  TableTrashed,
  domainError,
  err,
  ok,
  type DomainError,
  type IEventHandler,
  type IExecutionContext,
  type IFieldTrashRepository,
  type Result,
  type FieldTrashSnapshot,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';
import { nanoid } from 'nanoid';
import type { IDeleteRecordsPayload } from '../../event-emitter/events/delete-records-payload';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from '../v2/v2-projection-registrar';
import { V2RecordTrashService } from './v2-record-trash.service';

/* eslint-disable @typescript-eslint/naming-convention */
type IAttachmentsTableDb = V1TeableDatabase & {
  attachments_table: {
    table_id: string;
    record_id: string;
  };
  table_meta: {
    id: string;
    base_id: string;
    deleted_time: Date | null;
  };
  trash: {
    id: string;
    resource_id: string;
    resource_type: string;
    parent_id: string | null;
    deleted_time: Date;
    deleted_by: string;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

/* eslint-disable @typescript-eslint/naming-convention */
type ITableTrashDataDb = V1TeableDatabase & {
  table_trash: {
    id: string;
    table_id: string;
    resource_type: string;
    snapshot: string;
    created_by: string;
    created_time: Date;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

export class V2FieldTrashRepository implements IFieldTrashRepository {
  constructor(private readonly db: Kysely<ITableTrashDataDb>) {}

  async getFieldTrash(
    _context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<FieldTrashSnapshot, DomainError>> {
    const row = await this.db
      .selectFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .select(['id', 'table_id', 'resource_type', 'snapshot'])
      .executeTakeFirst();

    if (!row) {
      return err(
        domainError.notFound({
          message: `The table trash ${trashId} not found`,
          code: 'restore_field_stream.trash_not_found',
        })
      );
    }

    if (row.resource_type !== ResourceType.Field) {
      return err(
        domainError.validation({
          message: `Invalid resource type ${row.resource_type}`,
          code: 'restore_field_stream.invalid_resource_type',
        })
      );
    }

    try {
      const snapshot = JSON.parse(row.snapshot) as Partial<FieldTrashSnapshot>;
      if (!Array.isArray(snapshot.fields)) {
        return err(
          domainError.validation({
            message: 'Invalid field trash snapshot',
            code: 'restore_field_stream.invalid_snapshot',
          })
        );
      }

      return ok({
        trashId: row.id,
        tableId: row.table_id,
        fields: snapshot.fields,
        records: Array.isArray(snapshot.records) ? snapshot.records : [],
        generation: row.snapshot,
      });
    } catch (error) {
      return err(
        domainError.fromUnknown(error, {
          code: 'restore_field_stream.invalid_snapshot_json',
        })
      );
    }
  }

  async deleteFieldTrash(
    _context: IExecutionContext,
    tableId: string,
    trashId: string,
    expectedGeneration?: string
  ): Promise<Result<void, DomainError>> {
    let query = this.db
      .deleteFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId);
    // A restore read this row before it replayed; a redo may have recreated it under
    // the same id since. Only consume the generation the restore actually read.
    if (expectedGeneration !== undefined) {
      query = query.where('snapshot', '=', expectedGeneration);
    }
    await query.execute();

    return ok(undefined);
  }
}

@ProjectionHandler(RecordsDeleted)
export class V2RecordsDeletedTableTrashProjection implements IEventHandler<RecordsDeleted> {
  constructor(private readonly v2RecordTrashService: V2RecordTrashService) {}

  async handle(
    context: IExecutionContext,
    event: RecordsDeleted
  ): Promise<Result<void, DomainError>> {
    if (event.recordSnapshots.length === 0) {
      return ok(undefined);
    }
    // Archive removals persist their own snapshot (with reason='archived') before deleting.
    // Deleted removals persist a one-row table_trash index in the delete transaction;
    // this projection inserts recycle-bin JSON without blocking the delete response.
    if (event.removalReason === 'archived') {
      return ok(undefined);
    }

    const buildPayloadAttributes = {
      teableTableId: event.tableId.toString(),
      teableRecordCount: event.recordSnapshots.length,
    } satisfies Record<string, string | number | boolean>;

    const records = await this.runInSpan(
      context,
      'teable.V2RecordsDeletedTableTrashProjection.buildTrashPayload',
      buildPayloadAttributes,
      async () =>
        event.recordSnapshots.map((snapshot) => {
          const record: IDeleteRecordsPayload['records'][number] = {
            id: snapshot.id,
            fields: snapshot.fields as IRecord['fields'],
            version: snapshot.version,
            autoNumber: snapshot.autoNumber,
            createdTime: snapshot.createdTime,
            createdBy: snapshot.createdBy,
            lastModifiedTime: snapshot.lastModifiedTime,
            lastModifiedBy: snapshot.lastModifiedBy,
            order: snapshot.orders,
          };

          if (snapshot.displayName) {
            record.name = snapshot.displayName;
          }

          return record;
        })
    );

    const persistAttributes = {
      teableTableId: event.tableId.toString(),
      teableRecordCount: records.length,
    } satisfies Record<string, string | number | boolean>;

    const rawOperationId = event.orchestration?.operationId;
    const operationId = rawOperationId
      ? rawOperationId.startsWith('opr')
        ? rawOperationId
        : `opr${rawOperationId}`
      : generateOperationId();

    await this.runInSpan(
      context,
      'teable.V2RecordsDeletedTableTrashProjection.persistDeletedRecords',
      persistAttributes,
      async () =>
        this.v2RecordTrashService.persistDeletedRecords(
          {
            operationId,
            windowId: context.windowId,
            tableId: event.tableId.toString(),
            userId: context.actorId.toString(),
            records,
          },
          context,
          {
            fillExistingMarkers: true,
            ...(rawOperationId ? { matchOperationIdOnly: true } : {}),
          }
        )
    );

    return ok(undefined);
  }

  private async runInSpan<T>(
    context: IExecutionContext,
    name: `teable.${string}`,
    attributes: Record<string, string | number | boolean>,
    callback: () => Promise<T>
  ): Promise<T> {
    const tracer = context.tracer;
    const spanAttributes: Record<string, string | number | boolean> = {
      teableVersion: 'v2',
      teableComponent: 'projection',
      teableOperation: name.replace(/^teable\./, ''),
      ...attributes,
    };
    const span = tracer?.startSpan(name, spanAttributes);

    if (!tracer || !span) {
      return callback();
    }

    return tracer.withSpan(span, async () => {
      try {
        return await callback();
      } finally {
        span.end();
      }
    });
  }
}

@ProjectionHandler(RecordsDeleted)
export class V2RecordsDeletedAttachmentProjection implements IEventHandler<RecordsDeleted> {
  constructor(private readonly v2ContainerService: V2ContainerService) {}

  async handle(
    _context: IExecutionContext,
    event: RecordsDeleted
  ): Promise<Result<void, DomainError>> {
    if (event.recordIds.length === 0) {
      return ok(undefined);
    }
    // Archived records keep their attachment reference rows (see AttachmentListener).
    if (event.removalReason === 'archived') {
      return ok(undefined);
    }

    // BYODB spaces keep attachment reference rows in the table's data db.
    // getContainer() is the meta-fallback container, where the data and meta
    // connections are the same handle, so the split-db delete would only touch
    // meta and leave the data-db rows billing the space forever.
    const container = await this.v2ContainerService.getContainerForTable(event.tableId.toString());
    const dataDb = container.resolve<Kysely<IAttachmentsTableDb>>(v2DataDbTokens.db);
    const metaDb = container.resolve<Kysely<IAttachmentsTableDb>>(v2MetaDbTokens.db);

    await deleteAttachmentTableRefsByRecordIds(
      dataDb as never,
      metaDb as never,
      event.tableId.toString(),
      event.recordIds.map((id) => id.toString())
    );

    return ok(undefined);
  }
}

@SameTxProjectionHandler(TableTrashed, { id: 'table.trash.snapshot' })
export class V2TableTrashedProjection implements IEventHandler<TableTrashed> {
  constructor(private readonly v2ContainerService: V2ContainerService) {}

  async handle(
    context: IExecutionContext,
    event: TableTrashed
  ): Promise<Result<void, DomainError>> {
    const container = await this.v2ContainerService.getContainer();
    const db = resolvePostgresDbOrTx(container.resolve<Kysely<IAttachmentsTableDb>>(v2MetaDbTokens.db), context, 'meta');
    const table = await db
      .selectFrom('table_meta')
      .where('id', '=', event.tableId.toString())
      .select(['base_id', 'deleted_time'])
      .executeTakeFirst();

    if (!table?.deleted_time) {
      return ok(undefined);
    }

    const existingTrash = await db
      .selectFrom('trash')
      .where('resource_id', '=', event.tableId.toString())
      .where('resource_type', '=', ResourceType.Table)
      .select(['id'])
      .executeTakeFirst();

    if (!existingTrash) {
      await db
        .insertInto('trash')
        .values({
          id: nanoid(),
          resource_id: event.tableId.toString(),
          resource_type: ResourceType.Table,
          parent_id: table.base_id,
          deleted_time: table.deleted_time,
          deleted_by: context.actorId.toString(),
        })
        .execute();
    }

    const dataContainer = await this.v2ContainerService.getContainerForTable(
      event.tableId.toString()
    );
    const dataDb = resolvePostgresDbOrTx(dataContainer.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db), context, 'data');
    await dataDb
      .deleteFrom('table_trash')
      .where('table_id', '=', event.tableId.toString())
      .where('resource_type', '=', ResourceType.Table)
      .execute();

    await dataDb
      .insertInto('table_trash')
      .values({
        id: nanoid(),
        table_id: event.tableId.toString(),
        resource_type: ResourceType.Table,
        snapshot: JSON.stringify({
          tableId: event.tableId.toString(),
          baseId: event.baseId.toString(),
          name: event.tableName.toString(),
          fieldIds: event.fieldIds.map((fieldId) => fieldId.toString()),
          viewIds: event.viewIds.map((viewId) => viewId.toString()),
        }),
        created_by: context.actorId.toString(),
        created_time: table.deleted_time,
      })
      .execute();

    return ok(undefined);
  }
}

@ProjectionHandler(TableRestored)
export class V2TableRestoredProjection implements IEventHandler<TableRestored> {
  constructor(private readonly v2ContainerService: V2ContainerService) {}

  async handle(
    _context: IExecutionContext,
    event: TableRestored
  ): Promise<Result<void, DomainError>> {
    const container = await this.v2ContainerService.getContainer();
    const db = container.resolve<Kysely<IAttachmentsTableDb>>(v2MetaDbTokens.db);
    let trash = db
      .deleteFrom('trash')
      .where('resource_id', '=', event.tableId.toString())
      .where('resource_type', '=', ResourceType.Table);
    if (event.restoredDeletionTime)
      trash = trash.where('deleted_time', '=', event.restoredDeletionTime);
    await trash.execute();

    const dataContainer = await this.v2ContainerService.getContainerForTable(
      event.tableId.toString()
    );
    const dataDb = dataContainer.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db);
    let snapshots = dataDb
      .deleteFrom('table_trash')
      .where('table_id', '=', event.tableId.toString())
      .where('resource_type', '=', ResourceType.Table);
    if (event.restoredDeletionTime)
      snapshots = snapshots.where('created_time', '=', event.restoredDeletionTime);
    await snapshots.execute();

    return ok(undefined);
  }
}

@V2ProjectionRegistrar()
@Injectable()
export class V2TableTrashService implements IV2ProjectionRegistrar {
  private readonly logger = new Logger(V2TableTrashService.name);

  constructor(
    private readonly v2RecordTrashService: V2RecordTrashService,
    private readonly v2ContainerService: V2ContainerService
  ) {}

  registerProjections(container: DependencyContainer): void {
    this.logger.log('Registering V2 trash projections');
    container.registerInstance(
      v2CoreTokens.fieldTrashRepository,
      new V2FieldTrashRepository(container.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db))
    );

    container.registerInstance(
      V2RecordsDeletedTableTrashProjection,
      new V2RecordsDeletedTableTrashProjection(this.v2RecordTrashService)
    );

    container.registerInstance(
      V2RecordsDeletedAttachmentProjection,
      new V2RecordsDeletedAttachmentProjection(this.v2ContainerService)
    );
    container.registerInstance(
      V2TableTrashedProjection,
      new V2TableTrashedProjection(this.v2ContainerService)
    );
    container.registerInstance(
      V2TableRestoredProjection,
      new V2TableRestoredProjection(this.v2ContainerService)
    );
  }
}
