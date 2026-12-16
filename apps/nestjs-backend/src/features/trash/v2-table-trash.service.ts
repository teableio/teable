import { Injectable, Logger } from '@nestjs/common';
import type { IRecord } from '@teable/core';
import { generateOperationId } from '@teable/core';
import { ResourceType } from '@teable/openapi';
import {
  resolvePostgresDbOrTx,
  v2DataDbTokens,
  v2MetaDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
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
  type FieldTrashIdentity,
  type FieldTrashSnapshot,
  type IEventHandler,
  type IExecutionContext,
  type IFieldTrashRepository,
  type Result,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';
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
    snapshot: string | object;
    created_by: string;
    created_time: Date;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

type ILegacyRollupSnapshot = {
  id: string;
  name: string;
  type: 'rollup' | 'conditionalRollup';
  dbFieldName: string;
  options: Record<string, unknown>;
  config?: unknown;
  lookupOptions?: unknown;
};

const needsRollupConfig = (value: unknown): value is ILegacyRollupSnapshot => {
  const field = value as Partial<ILegacyRollupSnapshot> | null;
  if (field?.type !== 'rollup' && field?.type !== 'conditionalRollup') return false;
  return (
    typeof field.id === 'string' &&
    typeof field.name === 'string' &&
    typeof field.dbFieldName === 'string' &&
    field.config == null &&
    field.lookupOptions == null &&
    typeof field.options?.expression === 'string' &&
    field.options.foreignTableId == null &&
    field.options.lookupFieldId == null &&
    field.options.filter == null
  );
};

// PostgreSQL assigns a new tuple on both replacement and update, even if the
// snapshot and its timestamp are identical. Keep the token out of the payload.
const fieldTrashGeneration = sql<string>`xmin::text || '/' || ctid::text`;

export class V2FieldTrashRepository implements IFieldTrashRepository {
  constructor(
    private readonly db: Kysely<ITableTrashDataDb>,
    private readonly metaDb: Kysely<V1TeableDatabase>
  ) {}

  // Pre-#4886 v2 snapshots lost the source config. The soft-deleted field still
  // stores it in the v1 shape understood by the regular restore normalizer.
  private async recoverRollupConfig(
    context: IExecutionContext,
    trash: ITableTrashDataDb['table_trash'],
    fields: unknown[]
  ) {
    const missing = fields.filter(needsRollupConfig);
    if (!missing.length) return;

    const ids = missing.map((field) => field.id);
    const rows = await resolvePostgresDbOrTx(this.metaDb, context, 'meta')
      .selectFrom('field')
      .select(['id', 'name', 'type', 'db_field_name', 'lookup_options', 'options'])
      .where('table_id', '=', trash.table_id)
      .where('id', 'in', ids)
      .where('deleted_time', 'is not', null)
      .where('last_modified_by', '=', trash.created_by)
      .execute();
    if (rows.length !== missing.length) return;

    // Compare trash entries on the same data DB. The application clock that stamped
    // field.deleted_time can be ahead of the BYODB clock. Ties are ambiguous too.
    const superseded = await resolvePostgresDbOrTx(this.db, context, 'data')
      .selectFrom('table_trash')
      .select('id')
      .where('table_id', '=', trash.table_id)
      .where('resource_type', '=', ResourceType.Field)
      .where('id', '!=', trash.id)
      .where('created_time', '>=', trash.created_time)
      .where(sql<boolean>`jsonb_exists_any(
        jsonb_path_query_array((snapshot::json -> 'fields')::jsonb, '$[*].id'), ${ids}::text[]
      )`)
      .limit(1)
      .executeTakeFirst();
    if (superseded) return;

    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const field of missing) {
      const row = byId.get(field.id);
      if (
        row?.type !== field.type ||
        row.name !== field.name ||
        row.db_field_name !== field.dbFieldName
      )
        continue;
      if (field.type === 'rollup' && row.lookup_options) {
        field.lookupOptions = JSON.parse(row.lookup_options);
      } else if (field.type === 'conditionalRollup' && row.options) {
        const options = JSON.parse(row.options) as ILegacyRollupSnapshot['options'];
        field.options = { ...options, ...field.options };
      }
    }
  }

  async getFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<FieldTrashSnapshot, DomainError>> {
    const row = await resolvePostgresDbOrTx(this.db, context, 'data')
      .selectFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .select(['id', 'table_id', 'resource_type', 'snapshot', 'created_time', 'created_by'])
      .select(fieldTrashGeneration.as('generation'))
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
      const storedSnapshot =
        typeof row.snapshot === 'string' ? row.snapshot : JSON.stringify(row.snapshot);
      const snapshot = (
        typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot
      ) as
        | (Partial<FieldTrashSnapshot> & {
            restoreAttemptFields?: Array<{
              id: string;
              createdTime: string;
              lastModifiedTime?: string | null;
            }>;
            restoreAttemptFilled?: Record<string, string[]>;
          })
        | null;
      if (!Array.isArray(snapshot?.fields)) {
        return err(
          domainError.validation({
            message: 'Invalid field trash snapshot',
            code: 'restore_field_stream.invalid_snapshot',
          })
        );
      }

      let resumeFields:
        | Map<string, { type: string; filledRecordIds: ReadonlySet<string> }>
        | undefined;
      if (snapshot.restoreAttemptFields?.length) {
        resumeFields = new Map();
        const marks = new Map(snapshot.restoreAttemptFields.map((mark) => [mark.id, mark]));
        const rows = await resolvePostgresDbOrTx(this.metaDb, context, 'meta')
          .selectFrom('field')
          .select(['id', 'type', 'created_time', 'last_modified_time'])
          .where('table_id', '=', tableId)
          .where('deleted_time', 'is', null)
          .where('id', 'in', [...marks.keys()])
          .execute();
        for (const row of rows) {
          const mark = marks.get(row.id)!;
          if (
            new Date(row.created_time).toISOString() !== mark.createdTime ||
            (row.last_modified_time ? new Date(row.last_modified_time).toISOString() : null) !==
              (mark.lastModifiedTime ?? null)
          ) {
            return err(
              domainError.conflict({ message: 'A field changed since the failed restore' })
            );
          }
          resumeFields.set(row.id, {
            type: row.type,
            filledRecordIds: new Set(snapshot.restoreAttemptFilled?.[row.id] ?? []),
          });
        }
      }

      // Enrich the parsed copy only. The original bytes identify the trash generation.
      await this.recoverRollupConfig(context, row, snapshot.fields);

      return ok({
        trashId: row.id,
        tableId: row.table_id,
        snapshot: storedSnapshot,
        ...(resumeFields?.size ? { resumeFields } : {}),
        generation: row.generation,
        fields: snapshot.fields,
        records: Array.isArray(snapshot.records) ? snapshot.records : [],
      });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return err(
        domainError.fromUnknown(error, {
          code: 'restore_field_stream.invalid_snapshot_json',
        })
      );
    }
  }

  async deleteFieldTrashIfCurrent(
    context: IExecutionContext,
    identity: FieldTrashIdentity
  ): Promise<Result<void, DomainError>> {
    return this.deleteFieldTrash(context, identity.tableId, identity.trashId, identity.generation);
  }

  async deleteFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    expectedGeneration?: string
  ): Promise<Result<void, DomainError>> {
    let query = resolvePostgresDbOrTx(this.db, context, 'data')
      .deleteFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', '=', ResourceType.Field);
    // A restore read this row before it replayed; a redo may have recreated it under
    // the same id since. Only consume the generation the restore actually read.
    if (expectedGeneration !== undefined) {
      query = query.where(fieldTrashGeneration, '=', expectedGeneration);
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
    const db = resolvePostgresDbOrTx(
      container.resolve<Kysely<IAttachmentsTableDb>>(v2MetaDbTokens.db),
      context,
      'meta'
    );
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
    const dataDb = resolvePostgresDbOrTx(
      dataContainer.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db),
      context,
      'data'
    );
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
      new V2FieldTrashRepository(
        container.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db),
        container.resolve<Kysely<V1TeableDatabase>>(v2MetaDbTokens.db)
      )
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
