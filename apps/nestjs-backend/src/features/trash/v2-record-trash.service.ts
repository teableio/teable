/* eslint-disable @typescript-eslint/naming-convention */
import { Injectable } from '@nestjs/common';
import { getRandomString, IdPrefix } from '@teable/core';
import { getPostgresTransaction, v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  RECORD_TRASH_MEMBER_SNAPSHOT,
  survivingRecordTrashMembers,
  type TrashMemberReader,
} from '@teable/v2-adapter-table-repository-postgres';
import { DELETED_RECORD_TRASH_MARKER_SNAPSHOT, type IExecutionContext } from '@teable/v2-core';
import { sql, type RawBuilder } from 'kysely';
import type { IDeleteRecordsPayload } from '../../event-emitter/events/delete-records-payload';
import { postgresJsonTextArray } from '../../utils/postgres-json-text-array';
import { V2ContainerService } from '../v2/v2-container.service';
import { recordTrashResetLockKey } from './record-trash-row';

interface ITableTrashInsert {
  id: string;
  table_id: string;
  resource_type: string;
  snapshot: string;
  created_by: string;
  created_time: string;
}

type IRecordTrashInsertColumn =
  | 'id'
  | 'table_id'
  | 'record_id'
  | 'snapshot'
  | 'created_by'
  | 'created_time'
  | 'operation_id'
  | 'record_created_time'
  | 'record_created_by'
  | 'record_last_modified_time'
  | 'record_last_modified_by';

type TrashRecordTrashUpdate = {
  from(expression: unknown): TrashRecordTrashUpdate;
  set(values: Record<string, unknown>): TrashRecordTrashUpdate;
  where(
    columnOrExpr: unknown,
    operator?: string,
    value?: string | ReadonlyArray<string>
  ): TrashRecordTrashUpdate;
  returning(column: 'record_id'): {
    execute(): Promise<ReadonlyArray<{ record_id: string }>>;
  };
};

type TrashTableTrashUpdate = {
  set(values: { snapshot: string; created_time: string }): TrashTableTrashUpdate;
  where(columnOrExpr: unknown, operator?: string, value?: string): TrashTableTrashUpdate;
  executeTakeFirst(): Promise<unknown>;
};

type TrashTableTrashQuery = {
  select(columns: ReadonlyArray<'id' | 'snapshot' | 'created_time'>): TrashTableTrashQuery;
  where(columnOrExpr: unknown, operator?: string, value?: string): TrashTableTrashQuery;
  orderBy(column: 'created_time' | 'id', direction: 'asc' | 'desc'): TrashTableTrashQuery;
  limit(limit: number): TrashTableTrashQuery;
  offset(offset: number): TrashTableTrashQuery;
  forUpdate(): TrashTableTrashQuery;
  execute(): Promise<ReadonlyArray<{ id?: string; snapshot: unknown; created_time?: unknown }>>;
  executeTakeFirst(): Promise<
    { id?: string; snapshot: unknown; created_time?: unknown } | undefined
  >;
};

type TrashRecordTrashProbeQuery = {
  select(column: 'record_id'): TrashRecordTrashProbeQuery;
  where(
    columnOrExpr: unknown,
    operator?: string,
    value?: string | ReadonlyArray<string>
  ): TrashRecordTrashProbeQuery;
  limit(limit: number): TrashRecordTrashProbeQuery;
  execute(): Promise<ReadonlyArray<{ record_id: string }>>;
};

type TrashDbTransaction = {
  insertInto(table: 'table_trash'): {
    values(value: ITableTrashInsert): {
      executeTakeFirst(): Promise<unknown>;
    };
  };
  insertInto(table: 'record_trash'): {
    columns(columns: ReadonlyArray<IRecordTrashInsertColumn>): {
      expression(expression: RawBuilder<unknown>): {
        execute(): Promise<unknown>;
      };
    };
  };
  updateTable(table: 'record_trash'): TrashRecordTrashUpdate;
  updateTable(table: 'table_trash'): TrashTableTrashUpdate;
  selectFrom(table: 'table_trash'): TrashTableTrashQuery;
  selectFrom(table: 'record_trash'): TrashRecordTrashProbeQuery;
} & Parameters<RawBuilder<unknown>['execute']>[0] &
  TrashMemberReader;

type TrashDbClient = {
  transaction(): {
    execute<T>(callback: (trx: TrashDbTransaction) => Promise<T>): Promise<T>;
  };
};

const MAX_RECORD_TRASH_BATCH_ROWS = 250;
const MAX_RECORD_TRASH_BATCH_BYTES = 1 * 1024 * 1024;
const MAX_TABLE_TRASH_FALLBACK_PAGE_SIZE = 50;
const MAX_TABLE_TRASH_FALLBACK_PAGES = 20;
const RECORD_TRASH_RESOURCE_TYPE = 'record';

type TrashRecord = IDeleteRecordsPayload['records'][number];

const withoutNul = (value: string | undefined) => value?.replaceAll('\u0000', '') ?? null;

const stringifyTrashJson = (value: unknown): string => {
  const json = JSON.stringify(value);
  if (!json.includes('\\u0000')) return json;
  // Strip actual NULs in values while preserving literal backslash-u sequences.
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'string' ? withoutNul(item) : item
  );
};

const deduplicateTrashRecordsById = <T extends { id: string }>(
  records: ReadonlyArray<T>
): ReadonlyArray<T> => {
  if (records.length <= 1) {
    return records;
  }
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const record of records) {
    if (seen.has(record.id)) {
      continue;
    }
    seen.add(record.id);
    unique.push(record);
  }
  return unique;
};

// Prepare only the surviving rows and retain at most one batch of encoded snapshots.
function* splitTrashRecordBatches(records: ReadonlyArray<TrashRecord>) {
  let batch: Array<{ record: TrashRecord; snapshot: string }> = [];
  let bytes = 0;
  for (const record of records) {
    const snapshot = stringifyTrashJson(record);
    const estimatedBytes = Buffer.byteLength(snapshot, 'utf8') + 256;
    if (
      batch.length >= MAX_RECORD_TRASH_BATCH_ROWS ||
      (batch.length > 0 && bytes + estimatedBytes > MAX_RECORD_TRASH_BATCH_BYTES)
    ) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push({ record, snapshot });
    bytes += estimatedBytes;
  }
  if (batch.length) yield batch;
}

const toIsoTimestamp = (value: unknown): string | undefined => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
  }
  return undefined;
};

const parseTableTrashRecordIds = (snapshot: unknown): string[] => {
  const parsed =
    typeof snapshot === 'string'
      ? (() => {
          try {
            return JSON.parse(snapshot) as unknown;
          } catch {
            return undefined;
          }
        })()
      : snapshot;
  return Array.isArray(parsed)
    ? parsed.filter((recordId): recordId is string => typeof recordId === 'string')
    : [];
};

@Injectable()
export class V2RecordTrashService {
  constructor(private readonly v2ContainerService: V2ContainerService) {}

  async persistDeletedRecords(
    payload: IDeleteRecordsPayload,
    context?: IExecutionContext,
    options?: { fillExistingMarkers?: boolean; matchOperationIdOnly?: boolean }
  ): Promise<void> {
    const { operationId, tableId, userId, records } = payload;
    const uniqueRecords = deduplicateTrashRecordsById(records);
    if (uniqueRecords.length === 0) {
      return;
    }

    const recordIds = uniqueRecords.map((record) => record.id);
    const createdTime = new Date().toISOString();

    await this.runInSpan(
      context,
      'teable.V2RecordTrashService.persistDeletedRecords',
      {
        'teable.table_id': tableId,
        'teable.record_count': uniqueRecords.length,
      },
      async () =>
        this.withTrashTransaction(tableId, context, async (trx) => {
          let recordsToInsert = uniqueRecords;
          let recordTrashCreatedTime = createdTime;
          if (options?.fillExistingMarkers) {
            const matched = await this.handleFillExistingMarkers(trx, {
              tableId,
              operationId,
              userId,
              createdTime,
              uniqueRecords,
              recordIds,
              matchOperationIdOnly: options?.matchOperationIdOnly,
            });
            if (!matched) {
              return;
            }
            recordTrashCreatedTime = matched.createdTime;
            recordsToInsert = matched.records;
          } else {
            await trx
              .insertInto('table_trash')
              .values({
                id: operationId,
                table_id: tableId,
                resource_type: RECORD_TRASH_RESOURCE_TYPE,
                snapshot: JSON.stringify(recordIds),
                created_by: userId,
                created_time: createdTime,
              })
              .executeTakeFirst();
          }

          await this.insertRecordTrashBatches(trx, {
            tableId,
            userId,
            operationId,
            createdTime: recordTrashCreatedTime,
            records: recordsToInsert,
          });
        })
    );
  }

  private async withTrashTransaction(
    tableId: string,
    context: IExecutionContext | undefined,
    persist: (trx: TrashDbTransaction) => Promise<void>
  ): Promise<void> {
    if (context?.sameTxProjection) {
      const trx = getPostgresTransaction(context, 'data');
      if (!trx) throw new Error('Record trash requires the active data transaction');
      // The data transaction carries the same schema-rewriting Kysely client as the container.
      const trashDb = trx as unknown as TrashDbTransaction;
      return persist(trashDb);
    }

    // Standalone writes and late projections must lock the surviving index in their own transaction.
    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const db = container.resolve(v2DataDbTokens.db) as TrashDbClient;
    return db.transaction().execute(persist);
  }

  private async handleFillExistingMarkers(
    trx: TrashDbTransaction,
    params: {
      tableId: string;
      operationId: string;
      userId: string;
      createdTime: string;
      uniqueRecords: ReadonlyArray<TrashRecord>;
      recordIds: ReadonlyArray<string>;
      matchOperationIdOnly?: boolean;
    }
  ): Promise<{ createdTime: string; records: ReadonlyArray<TrashRecord> } | undefined> {
    const updatedRecordIds = await this.fillPendingMarkerRows(trx, params);
    if (updatedRecordIds.size > 0) {
      await this.upsertTableTrashIndex(trx, params);
      if (updatedRecordIds.size < params.uniqueRecords.length) {
        const missingRecords = params.uniqueRecords.filter(
          (record) => !updatedRecordIds.has(record.id)
        );
        await this.insertRecordTrashBatches(trx, {
          tableId: params.tableId,
          userId: params.userId,
          operationId: params.operationId,
          createdTime: params.createdTime,
          records: missingRecords,
        });
      }
      return undefined;
    }

    const lockedIndex = await this.lockMatchingTableTrashIndex(trx, params);
    if (!lockedIndex) {
      return undefined;
    }

    const activeTrashIdSet =
      lockedIndex.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT && lockedIndex.id
        ? await survivingRecordTrashMembers(trx, lockedIndex.id, params.recordIds)
        : new Set(parseTableTrashRecordIds(lockedIndex.snapshot));
    const survivingRecords = params.uniqueRecords.filter((record) =>
      activeTrashIdSet.has(record.id)
    );
    if (survivingRecords.length === 0) {
      return undefined;
    }

    return {
      createdTime: toIsoTimestamp(lockedIndex.created_time) ?? params.createdTime,
      records: survivingRecords,
    };
  }

  private async fillPendingMarkerRows(
    trx: TrashDbTransaction,
    params: {
      tableId: string;
      operationId: string;
      recordIds: ReadonlyArray<string>;
      uniqueRecords: ReadonlyArray<TrashRecord>;
      matchOperationIdOnly?: boolean;
    }
  ): Promise<Set<string>> {
    const { operationId, matchOperationIdOnly } = params;
    const legacyOperationId = operationId.startsWith('opr') ? operationId.slice(3) : operationId;
    const markers = trx
      .selectFrom('record_trash')
      .select('record_id')
      .where('table_id', '=', params.tableId)
      .where('reason', '=', 'deleted')
      .where('snapshot', '=', DELETED_RECORD_TRASH_MARKER_SNAPSHOT);
    const markerProbe = await (
      matchOperationIdOnly
        ? markers.where('operation_id', 'in', [operationId, legacyOperationId])
        : markers
    )
      .where(sql<boolean>`${sql.ref('record_trash.record_id')} = ANY(${params.recordIds}::text[])`)
      .limit(1)
      .execute();

    const updatedRecordIds = new Set<string>();
    if (markerProbe.length === 0) {
      return updatedRecordIds;
    }

    // Legacy markers can predate their operation index. Serialize this path
    // with reset even when there is no index row to lock yet.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${recordTrashResetLockKey(params.tableId)}, 0))`.execute(
      trx
    );

    // Legacy marker filling also writes the operation index. Acquire its lock
    // before touching record_trash, just like the current projection path.
    const head = await this.lockTableTrashRowById(trx, params.tableId, params.operationId);
    // Membership for these heads is admitted only by the original delete transaction.
    // Use the normal projection path to filter the event against its surviving members.
    if (head?.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT) return updatedRecordIds;

    for (const batch of splitTrashRecordBatches(params.uniqueRecords)) {
      const rows = batch.map(({ record }) => ({
        record_id: record.id,
        snapshot: record,
        record_created_time: toIsoTimestamp(record.createdTime) ?? null,
        record_created_by: record.createdBy ?? null,
        record_last_modified_time: toIsoTimestamp(record.lastModifiedTime) ?? null,
        record_last_modified_by: record.lastModifiedBy ?? null,
      }));
      const serializedRows = stringifyTrashJson(rows);
      const batchRecordIds = batch.map(({ record }) => record.id);
      // Bind serializedRows once via FROM jsonb_array_elements and join in
      // WHERE; repeating the payload in 5 correlated subqueries causes
      // PostgreSQL O(N^2) JSONB expansion and backend OOM on wide rows.
      const updateMarkers = trx
        .updateTable('record_trash')
        .from(sql`jsonb_array_elements(${serializedRows}::jsonb) as r`)
        .set({
          snapshot: sql`(r -> 'snapshot')::text`,
          operation_id: params.operationId,
          record_created_time: sql`(r ->> 'record_created_time')::timestamptz`,
          record_created_by: sql`r ->> 'record_created_by'`,
          record_last_modified_time: sql`(r ->> 'record_last_modified_time')::timestamptz`,
          record_last_modified_by: sql`r ->> 'record_last_modified_by'`,
        })
        .where('table_id', '=', params.tableId)
        .where('reason', '=', 'deleted')
        .where('snapshot', '=', DELETED_RECORD_TRASH_MARKER_SNAPSHOT);
      const updated = await (
        matchOperationIdOnly
          ? updateMarkers.where('operation_id', 'in', [operationId, legacyOperationId])
          : updateMarkers
      )
        .where(sql<boolean>`${sql.ref('record_trash.record_id')} = ANY(${batchRecordIds}::text[])`)
        .where(sql<boolean>`r ->> 'record_id' = ${sql.ref('record_trash.record_id')}`)
        .returning('record_id')
        .execute();
      for (const row of updated) {
        updatedRecordIds.add(row.record_id);
      }
    }

    return updatedRecordIds;
  }

  private async lockTableTrashRowById(
    trx: TrashDbTransaction,
    tableId: string,
    tableTrashId: string
  ) {
    return trx
      .selectFrom('table_trash')
      .select(['id', 'snapshot', 'created_time'])
      .where('id', '=', tableTrashId)
      .where('table_id', '=', tableId)
      .where('resource_type', '=', RECORD_TRASH_RESOURCE_TYPE)
      .forUpdate()
      .executeTakeFirst();
  }

  private async findMatchingTableTrashId(
    trx: TrashDbTransaction,
    tableId: string,
    recordIds: ReadonlyArray<string>
  ): Promise<string | undefined> {
    const recordIdSet = new Set(recordIds);
    for (
      let page = 0, offset = 0;
      page < MAX_TABLE_TRASH_FALLBACK_PAGES;
      page += 1, offset += MAX_TABLE_TRASH_FALLBACK_PAGE_SIZE
    ) {
      const indexRows = await trx
        .selectFrom('table_trash')
        .select(['id', 'snapshot', 'created_time'])
        .where('table_id', '=', tableId)
        .where('resource_type', '=', RECORD_TRASH_RESOURCE_TYPE)
        .orderBy('created_time', 'desc')
        .orderBy('id', 'desc')
        .limit(MAX_TABLE_TRASH_FALLBACK_PAGE_SIZE)
        .offset(offset)
        .execute();
      const matchingIndex = indexRows.find((row) =>
        parseTableTrashRecordIds(row.snapshot).some((recordId) => recordIdSet.has(recordId))
      );
      if (matchingIndex?.id) {
        return matchingIndex.id;
      }
      if (indexRows.length < MAX_TABLE_TRASH_FALLBACK_PAGE_SIZE) {
        return undefined;
      }
    }
    return undefined;
  }

  private async lockMatchingTableTrashIndex(
    trx: TrashDbTransaction,
    params: {
      tableId: string;
      operationId: string;
      recordIds: ReadonlyArray<string>;
      matchOperationIdOnly?: boolean;
    }
  ) {
    const tableTrashId = params.operationId
      ? params.operationId.startsWith('opr')
        ? params.operationId
        : `opr${params.operationId}`
      : undefined;

    // Fast path: lock the delete operation's table_trash row FOR UPDATE so
    // concurrent undo cleanup serializes with this projection and late events
    // only write record_trash rows for records still present in table_trash.
    if (tableTrashId) {
      const directMatch = await this.lockTableTrashRowById(trx, params.tableId, tableTrashId);
      if (directMatch) {
        return directMatch;
      }
    }

    if (params.matchOperationIdOnly) {
      return undefined;
    }

    const matchedId = await this.findMatchingTableTrashId(trx, params.tableId, params.recordIds);
    if (!matchedId) {
      return undefined;
    }

    return this.lockTableTrashRowById(trx, params.tableId, matchedId);
  }

  private async upsertTableTrashIndex(
    trx: TrashDbTransaction,
    params: {
      tableId: string;
      operationId: string;
      userId: string;
      createdTime: string;
      recordIds: ReadonlyArray<string>;
    }
  ): Promise<void> {
    const existingTableTrash = await trx
      .selectFrom('table_trash')
      .select(['id', 'snapshot'])
      .where('id', '=', params.operationId)
      .where('table_id', '=', params.tableId)
      .forUpdate()
      .executeTakeFirst();

    if (existingTableTrash?.snapshot === RECORD_TRASH_MEMBER_SNAPSHOT) {
      // Only the original delete transaction can admit members for this generation.
      return;
    }
    if (existingTableTrash) {
      const mergedIds = Array.from(
        new Set([...parseTableTrashRecordIds(existingTableTrash.snapshot), ...params.recordIds])
      );
      await trx
        .updateTable('table_trash')
        .set({
          snapshot: JSON.stringify(mergedIds),
          created_time: params.createdTime,
        })
        .where('id', '=', params.operationId)
        .where('table_id', '=', params.tableId)
        .executeTakeFirst();
      return;
    }

    await trx
      .insertInto('table_trash')
      .values({
        id: params.operationId,
        table_id: params.tableId,
        resource_type: RECORD_TRASH_RESOURCE_TYPE,
        snapshot: JSON.stringify(params.recordIds),
        created_by: params.userId,
        created_time: params.createdTime,
      })
      .executeTakeFirst();
  }

  private async insertRecordTrashBatches(
    trx: TrashDbTransaction,
    params: {
      tableId: string;
      userId: string;
      operationId?: string;
      createdTime: string;
      records: ReadonlyArray<TrashRecord>;
    }
  ): Promise<void> {
    for (const batch of splitTrashRecordBatches(params.records)) {
      // Share just three random characters within a bounded insert so the primary
      // key index does not need a different cold leaf page for every snapshot.
      const idPrefix = IdPrefix.RecordTrash + getRandomString(3);
      const ids = batch.map(() => idPrefix + getRandomString(13));
      // insertInto() keeps the table node on the Kysely AST so BYODB
      // internal-schema rewriting still applies; raw SQL would resolve
      // "record_trash" against the connection default schema instead.
      await trx
        .insertInto('record_trash')
        .columns([
          'id',
          'table_id',
          'record_id',
          'snapshot',
          'created_by',
          'created_time',
          'operation_id',
          'record_created_time',
          'record_created_by',
          'record_last_modified_time',
          'record_last_modified_by',
        ])
        .expression(
          // snapshot is a text column. Avoid decoding and re-encoding the whole
          // record as JSONB in Postgres after it was already serialized for sizing.
          sql`select
            r.id,
            ${params.tableId},
            r.record_id,
            r.snapshot,
            ${params.userId},
            ${params.createdTime}::timestamptz,
            ${params.operationId ?? null},
            r.record_created_time,
            r.record_created_by,
            r.record_last_modified_time,
            r.record_last_modified_by
          from unnest(
            ${ids}::text[],
            ${batch.map(({ record }) => record.id)}::text[],
            ${postgresJsonTextArray(batch.map(({ snapshot }) => snapshot))},
            ${batch.map(({ record }) => toIsoTimestamp(record.createdTime) ?? null)}::timestamptz[],
            ${batch.map(({ record }) => withoutNul(record.createdBy))}::text[],
            ${batch.map(({ record }) => toIsoTimestamp(record.lastModifiedTime) ?? null)}::timestamptz[],
            ${batch.map(({ record }) => withoutNul(record.lastModifiedBy))}::text[]
          ) as r(id, record_id, snapshot, record_created_time, record_created_by,
                 record_last_modified_time, record_last_modified_by)`
        )
        .execute();
    }
  }

  private async runInSpan<T>(
    context: Pick<IExecutionContext, 'tracer'> | undefined,
    name: `teable.${string}`,
    attributes: Record<string, string | number | boolean>,
    callback: () => Promise<T>
  ): Promise<T> {
    const tracer = context?.tracer;
    const span = tracer?.startSpan(name, {
      'teable.version': 'v2',
      'teable.component': 'service',
      'teable.operation': name.replace(/^teable\./, ''),
      ...attributes,
    });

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
