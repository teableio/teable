/* eslint-disable sonarjs/cognitive-complexity */
/* eslint-disable sonarjs/no-identical-functions */
/* eslint-disable @typescript-eslint/naming-convention */
import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { ISelectFieldOptions } from '@teable/core';
import { FieldType as CoreFieldType, IdPrefix } from '@teable/core';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  FieldId,
  FieldValueTypeVisitor,
  SameTxProjectionHandler,
  RecordUpdated,
  RecordsBatchCreated,
  RecordsBatchUpdated,
  TableQueryService,
  domainError,
  err,
  getUnitOfWorkTransaction,
  ok,
  registerAfterCommit,
  v2CoreTokens,
} from '@teable/v2-core';
import type {
  DomainError,
  Field,
  IEventHandler,
  IExecutionContext,
  IFieldVisitor,
  LinkField,
  MultipleSelectField,
  Result,
  SingleSelectField,
  Table,
  RecordInitiator,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely } from 'kysely';
import { isEqual, isString } from 'lodash';
import { BaseConfig, IBaseConfig } from '../../configs/base.config';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events } from '../../event-emitter/events';
import { postgresJsonTextArray } from '../../utils/postgres-json-text-array';
import { V2ContainerService } from './v2-container.service';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from './v2-projection-registrar';

const SELECT_FIELD_TYPE_SET = new Set([CoreFieldType.SingleSelect, CoreFieldType.MultipleSelect]);
const HISTORY_INSERT_BATCH_SIZE = 200;
const HISTORY_BULK_INSERT_MIN_ROWS = 16;
const recordHistoryProjectionLogger = new Logger('V2RecordHistoryProjection');

const stableRecordHistoryId = (parts: {
  eventId: string;
  tableId: string;
  recordId: string;
  fieldId: string;
  batchPrefix?: string;
}): string => {
  const prefix = parts.batchPrefix ?? '';
  const digest = createHash('sha256')
    .update(`${parts.eventId}\0${parts.tableId}\0${parts.recordId}\0${parts.fieldId}`)
    .digest('hex')
    .slice(0, 24 - prefix.length);
  return `${IdPrefix.RecordHistory}${prefix}${digest}`;
};

const resolveHistoryTable = async (
  context: IExecutionContext,
  tableQueryService: TableQueryService,
  tableId: Parameters<TableQueryService['getById']>[1]
): Promise<Table | undefined> => {
  const bound = context.sameTxProjection?.tables.get(tableId.toString()) as Table | undefined;
  if (bound) {
    return bound;
  }
  const tableResult = await tableQueryService.getById(context, tableId);
  if (tableResult.isErr()) {
    recordHistoryProjectionLogger.warn('record_history:table_unavailable', {
      tableId: tableId.toString(),
      errorCode: tableResult.error.code,
    });
    return undefined;
  }
  return tableResult.value;
};

const emitRecordHistoryCreated = (
  context: IExecutionContext,
  eventEmitterService: EventEmitterService,
  recordIds: string[]
): void => {
  if (recordIds.length === 0) {
    return;
  }
  const emit = () => {
    eventEmitterService.emit(Events.RECORD_HISTORY_CREATE, { recordIds });
  };
  if (registerAfterCommit(context, async () => emit())) {
    return;
  }
  emit();
};

interface IRecordHistoryCell {
  id: string;
  record_id: string;
  field_id: string;
  before: string;
  after: string;
}

interface IRecordHistoryMetadata {
  table_id: string;
  created_by: string;
  actor_type: RecordInitiator['type'] | null;
  actor_id: string | null;
  // record_history uses timestamp without time zone; bind UTC text, never a driver-local Date.
  created_time: string;
}

interface IFieldHistoryMeta {
  type: string;
  name: string;
  options: Record<string, unknown> | null | undefined;
  cellValueType: string;
  isComputed: boolean;
}

type IRecordHistoryDb = Omit<V1TeableDatabase, 'record_history'> & {
  record_history: IRecordHistoryCell & IRecordHistoryMetadata;
};

const getRecordHistoryDb = async (
  context: IExecutionContext,
  v2ContainerService: V2ContainerService,
  tableId: string
): Promise<Kysely<IRecordHistoryDb>> => {
  const transaction = getUnitOfWorkTransaction(context, 'data') as
    | { db?: Kysely<IRecordHistoryDb> }
    | undefined;
  if (transaction?.db) {
    return transaction.db;
  }
  if (context.sameTxProjection) {
    throw new Error('Record history requires the active data transaction');
  }
  const container = await v2ContainerService.getContainerForTable(tableId);
  return container.resolve<Kysely<IRecordHistoryDb>>(v2DataDbTokens.db);
};

const historyMetadata = (
  context: IExecutionContext,
  tableId: string,
  occurredAt: Date
): IRecordHistoryMetadata => ({
  table_id: tableId,
  created_by: context.actorId.toString(),
  actor_type: context.initiator?.type ?? null,
  actor_id: context.initiator?.id ?? null,
  created_time: occurredAt.toISOString(),
});

const insertRecordHistoryEntries = async (
  db: Kysely<IRecordHistoryDb>,
  cells: ReadonlyArray<IRecordHistoryCell>,
  metadata: IRecordHistoryMetadata
): Promise<void> => {
  for (let offset = 0; offset < cells.length; offset += HISTORY_INSERT_BATCH_SIZE) {
    const batch = cells.slice(offset, offset + HISTORY_INSERT_BATCH_SIZE);
    const insert = db.insertInto('record_history');
    // Keep small edits on VALUES. A full batch otherwise binds 2,000 parameters,
    // including the same event metadata 200 times, inside the business transaction.
    const query =
      batch.length < HISTORY_BULK_INSERT_MIN_ROWS
        ? insert.values(batch.map((cell) => ({ ...cell, ...metadata })))
        : insert.columns([
            'id',
            'record_id',
            'field_id',
            'before',
            'after',
            'table_id',
            'created_by',
            'actor_type',
            'actor_id',
            'created_time',
          ]).expression(sql`select r.id, r.record_id, r.field_id, r.before, r.after,
            ${metadata.table_id}, ${metadata.created_by}, ${metadata.actor_type},
            ${metadata.actor_id}, ${metadata.created_time}::timestamp
            from unnest(
              ${batch.map((cell) => cell.id)}::text[],
              ${batch.map((cell) => cell.record_id)}::text[],
              ${batch.map((cell) => cell.field_id)}::text[],
              ${postgresJsonTextArray(batch.map((cell) => cell.before))},
              ${postgresJsonTextArray(batch.map((cell) => cell.after))}
            ) as r(id, record_id, field_id, before, after)`);
    await query.onConflict((oc) => oc.column('id').doNothing()).execute();
  }
};

/**
 * Visitor to extract field options for record history.
 * Returns options in a format compatible with V1 record history.
 */
class FieldOptionsVisitor implements IFieldVisitor<Record<string, unknown> | null> {
  visitSingleLineTextField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitLongTextField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitNumberField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitRatingField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitFormulaField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitRollupField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitSingleSelectField(
    field: SingleSelectField
  ): Result<Record<string, unknown> | null, DomainError> {
    const choices = field.selectOptions().map((opt) => ({
      id: opt.id().toString(),
      name: opt.name().toString(),
      color: opt.color().toString(),
    }));
    return ok({ choices });
  }
  visitMultipleSelectField(
    field: MultipleSelectField
  ): Result<Record<string, unknown> | null, DomainError> {
    const choices = field.selectOptions().map((opt) => ({
      id: opt.id().toString(),
      name: opt.name().toString(),
      color: opt.color().toString(),
    }));
    return ok({ choices });
  }
  visitCheckboxField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitAttachmentField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitDateField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitCreatedTimeField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitLastModifiedTimeField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitUserField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitCreatedByField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitLastModifiedByField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitAutoNumberField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitButtonField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitLinkField(field: LinkField): Result<Record<string, unknown> | null, DomainError> {
    // foreignTableId keeps the row self-contained for read-time deleted-link marking
    return ok({ foreignTableId: field.foreignTableId().toString() });
  }
  visitLookupField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitConditionalRollupField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
  visitConditionalLookupField(): Result<Record<string, unknown> | null, DomainError> {
    return ok(null);
  }
}

/**
 * Extracts field metadata from V2 Field domain object.
 */
const extractFieldMeta = (field: Field): IFieldHistoryMeta => {
  const type = field.type().toString();
  const name = field.name().toString();
  const isComputed = field.computed().toBoolean();

  // Get cellValueType via visitor
  const valueTypeResult = field.accept(new FieldValueTypeVisitor());
  const cellValueType = valueTypeResult.isOk()
    ? valueTypeResult.value.cellValueType.toString()
    : 'string';

  // Get options via visitor
  const optionsResult = field.accept(new FieldOptionsVisitor());
  const options = optionsResult.isOk() ? optionsResult.value : null;

  return { type, name, options, cellValueType, isComputed };
};

/**
 * Minimizes field options for select fields to only include choices that match the value.
 */
const minimizeFieldOptions = (
  value: unknown,
  meta: IFieldHistoryMeta
): Record<string, unknown> | null | undefined => {
  const { type, options: _options } = meta;

  if (SELECT_FIELD_TYPE_SET.has(type as CoreFieldType) && _options) {
    const options = _options as ISelectFieldOptions;
    const { choices } = options;

    if (value == null) {
      return { ...options, choices: [] };
    }

    if (isString(value)) {
      return { ...options, choices: choices.filter(({ name }) => name === value) };
    }

    if (Array.isArray(value)) {
      const valueSet = new Set(value);
      return { ...options, choices: choices.filter(({ name }) => valueSet.has(name)) };
    }
  }

  return _options;
};

/**
 * Builds the history entry JSON structure for before/after values.
 */
const buildHistoryValue = (
  value: unknown,
  meta: IFieldHistoryMeta
): { meta: object; data: unknown } => ({
  meta: {
    type: meta.type,
    name: meta.name,
    options: minimizeFieldOptions(value, meta),
    cellValueType: meta.cellValueType,
  },
  data: value,
});

/**
 * RecordCreated / RecordsDeleted history is intentionally not migrated:
 * v1 had no handlers for those events. Do not treat them as same-tx durable.
 *
 * V2 projection handler that writes record history for individual record update events.
 */
@SameTxProjectionHandler(RecordUpdated, {
  id: 'teable.host.record-history.record-updated',
})
export class V2RecordUpdatedHistoryProjection implements IEventHandler<RecordUpdated> {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly baseConfig: IBaseConfig,
    private readonly tableQueryService: TableQueryService,
    private readonly eventEmitterService: EventEmitterService
  ) {}

  async handle(
    context: IExecutionContext,
    event: RecordUpdated
  ): Promise<Result<void, DomainError>> {
    if (this.baseConfig.recordHistoryDisabled) {
      return ok(undefined);
    }

    if (event.source === 'computed') {
      return ok(undefined);
    }

    if (event.changes.length === 0) {
      return ok(undefined);
    }

    return this.writeRecordUpdatedHistory(context, event);
  }

  private async writeRecordUpdatedHistory(
    context: IExecutionContext,
    event: RecordUpdated
  ): Promise<Result<void, DomainError>> {
    const tableIdStr = event.tableId.toString();
    const recordId = event.recordId.toString();
    const eventId = context.sameTxProjection?.eventId ?? `${tableIdStr}:${recordId}`;
    const metadata = historyMetadata(context, tableIdStr, event.occurredAt.toDate());

    const table = await resolveHistoryTable(context, this.tableQueryService, event.tableId);
    if (!table) {
      return err(
        domainError.infrastructure({
          code: 'record_history.table_unavailable',
          message: 'Cannot write record history without table metadata',
        })
      );
    }

    const fieldMetaMap = new Map<string, IFieldHistoryMeta>();
    for (const change of event.changes) {
      const fieldIdResult = FieldId.create(change.fieldId);
      if (fieldIdResult.isErr()) continue;

      const fieldResult = table.getField((f) => f.id().equals(fieldIdResult.value));
      if (fieldResult.isOk()) {
        fieldMetaMap.set(change.fieldId, extractFieldMeta(fieldResult.value));
      }
    }

    const recordHistoryList: IRecordHistoryCell[] = [];

    for (const change of event.changes) {
      const meta = fieldMetaMap.get(change.fieldId);
      if (!meta) continue;
      if (isEqual(change.oldValue, change.newValue)) continue;
      if (meta.isComputed) continue;

      recordHistoryList.push({
        id: stableRecordHistoryId({
          eventId,
          tableId: tableIdStr,
          recordId,
          fieldId: change.fieldId,
        }),
        record_id: recordId,
        field_id: change.fieldId,
        before: JSON.stringify(buildHistoryValue(change.oldValue, meta)),
        after: JSON.stringify(buildHistoryValue(change.newValue, meta)),
      });
    }

    try {
      const db = await getRecordHistoryDb(context, this.v2ContainerService, tableIdStr);
      await insertRecordHistoryEntries(db, recordHistoryList, metadata);
    } catch (error) {
      return err(
        domainError.infrastructure({
          code: 'record_history.insert_failed',
          message: error instanceof Error ? error.message : 'Failed to insert record history',
        })
      );
    }

    emitRecordHistoryCreated(context, this.eventEmitterService, [recordId]);
    return ok(undefined);
  }
}

/**
 * V2 projection handler that writes record history for batch record creation events.
 * Paste and API batch creates write history to the routed v2 data DB. Import and
 * table-duplicate batches are skipped: created cells carry no information beyond the
 * record itself (`__created_by`/`__created_time` already cover attribution), and large
 * batches would otherwise write rows × non-empty-cells history entries. For duplicate
 * this also keeps the hydrated fallback path consistent with the physical bulk path,
 * which emits empty field payloads and never wrote history.
 */
@SameTxProjectionHandler(RecordsBatchCreated, {
  id: 'teable.host.record-history.records-batch-created',
})
export class V2RecordsBatchCreatedHistoryProjection implements IEventHandler<RecordsBatchCreated> {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly baseConfig: IBaseConfig,
    private readonly tableQueryService: TableQueryService,
    private readonly eventEmitterService: EventEmitterService
  ) {}

  async handle(
    context: IExecutionContext,
    event: RecordsBatchCreated
  ): Promise<Result<void, DomainError>> {
    if (this.baseConfig.recordHistoryDisabled) {
      return ok(undefined);
    }

    if (event.source.type === 'import' || event.source.type === 'tableDuplicate') {
      return ok(undefined);
    }

    const fieldIdSet = new Set<string>();
    for (const record of event.records) {
      for (const field of record.fields) {
        fieldIdSet.add(field.fieldId);
      }
    }

    if (fieldIdSet.size === 0) {
      return ok(undefined);
    }

    return this.writeRecordsBatchCreatedHistory(context, event, fieldIdSet);
  }

  private async writeRecordsBatchCreatedHistory(
    context: IExecutionContext,
    event: RecordsBatchCreated,
    fieldIdSet: Set<string>
  ): Promise<Result<void, DomainError>> {
    const tableIdStr = event.tableId.toString();
    const eventId = context.sameTxProjection?.eventId ?? tableIdStr;
    const metadata = historyMetadata(context, tableIdStr, event.occurredAt.toDate());

    const table = await resolveHistoryTable(context, this.tableQueryService, event.tableId);
    if (!table) {
      return err(
        domainError.infrastructure({
          code: 'record_history.table_unavailable',
          message: 'Cannot write record history without table metadata',
        })
      );
    }

    const fieldMetaMap = new Map<string, IFieldHistoryMeta>();
    for (const fieldIdStr of fieldIdSet) {
      const fieldIdResult = FieldId.create(fieldIdStr);
      if (fieldIdResult.isErr()) continue;

      const fieldResult = table.getField((f) => f.id().equals(fieldIdResult.value));
      if (fieldResult.isOk()) {
        fieldMetaMap.set(fieldIdStr, extractFieldMeta(fieldResult.value));
      }
    }

    const recordHistoryList: IRecordHistoryCell[] = [];
    const recordIds: string[] = [];

    for (const record of event.records) {
      recordIds.push(record.recordId);

      for (const field of record.fields) {
        const value = field.value;
        if (value === '' || value == null) continue;

        const meta = fieldMetaMap.get(field.fieldId);
        if (!meta || meta.isComputed) continue;

        recordHistoryList.push({
          id: stableRecordHistoryId({
            eventId,
            tableId: tableIdStr,
            recordId: record.recordId,
            fieldId: field.fieldId,
          }),
          record_id: record.recordId,
          field_id: field.fieldId,
          before: JSON.stringify(buildHistoryValue(null, meta)),
          after: JSON.stringify(buildHistoryValue(value, meta)),
        });
      }
    }

    try {
      const db = await getRecordHistoryDb(context, this.v2ContainerService, tableIdStr);
      await insertRecordHistoryEntries(db, recordHistoryList, metadata);
    } catch (error) {
      return err(
        domainError.infrastructure({
          code: 'record_history.insert_failed',
          message: error instanceof Error ? error.message : 'Failed to insert record history',
        })
      );
    }

    emitRecordHistoryCreated(context, this.eventEmitterService, recordIds);
    return ok(undefined);
  }
}

/**
 * V2 projection handler that writes record history for batch record update events.
 * RecordsBatchUpdated is used by paste operations.
 */
@SameTxProjectionHandler(RecordsBatchUpdated, {
  id: 'teable.host.record-history.records-batch-updated',
})
export class V2RecordsBatchUpdatedHistoryProjection implements IEventHandler<RecordsBatchUpdated> {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly baseConfig: IBaseConfig,
    private readonly tableQueryService: TableQueryService,
    private readonly eventEmitterService: EventEmitterService
  ) {}

  async handle(
    context: IExecutionContext,
    event: RecordsBatchUpdated
  ): Promise<Result<void, DomainError>> {
    if (this.baseConfig.recordHistoryDisabled) {
      return ok(undefined);
    }

    if (event.source === 'computed') {
      return ok(undefined);
    }

    const fieldIdSet = new Set<string>();
    for (const update of event.updates) {
      for (const change of update.changes) {
        fieldIdSet.add(change.fieldId);
      }
    }

    if (fieldIdSet.size === 0) {
      return ok(undefined);
    }

    return this.writeRecordsBatchUpdatedHistory(context, event, fieldIdSet);
  }

  private async writeRecordsBatchUpdatedHistory(
    context: IExecutionContext,
    event: RecordsBatchUpdated,
    fieldIdSet: Set<string>
  ): Promise<Result<void, DomainError>> {
    const tableIdStr = event.tableId.toString();
    const eventId = context.sameTxProjection?.eventId ?? tableIdStr;
    // Same-tx events get a fresh ID in the write transaction. Group their cells on
    // nearby primary-key pages without depending on input order or SQL chunk size.
    // Keep the original IDs for callers without an event identity.
    const batchPrefix = context.sameTxProjection
      ? createHash('sha256').update(eventId).digest('hex').slice(0, 4)
      : undefined;
    const metadata = historyMetadata(context, tableIdStr, event.occurredAt.toDate());

    const table = await resolveHistoryTable(context, this.tableQueryService, event.tableId);
    if (!table) {
      return err(
        domainError.infrastructure({
          code: 'record_history.table_unavailable',
          message: 'Cannot write record history without table metadata',
        })
      );
    }

    const fieldMetaMap = new Map<string, IFieldHistoryMeta>();
    for (const fieldIdStr of fieldIdSet) {
      const fieldIdResult = FieldId.create(fieldIdStr);
      if (fieldIdResult.isErr()) continue;

      const fieldResult = table.getField((f) => f.id().equals(fieldIdResult.value));
      if (fieldResult.isOk()) {
        fieldMetaMap.set(fieldIdStr, extractFieldMeta(fieldResult.value));
      }
    }

    const recordHistoryList: IRecordHistoryCell[] = [];
    const recordIds: string[] = [];

    for (const update of event.updates) {
      const recordId = update.recordId;
      recordIds.push(recordId);

      for (const change of update.changes) {
        const meta = fieldMetaMap.get(change.fieldId);
        if (!meta) continue;
        if (isEqual(change.oldValue, change.newValue)) continue;
        if (meta.isComputed) continue;

        recordHistoryList.push({
          id: stableRecordHistoryId({
            eventId,
            batchPrefix,
            tableId: tableIdStr,
            recordId,
            fieldId: change.fieldId,
          }),
          record_id: recordId,
          field_id: change.fieldId,
          before: JSON.stringify(buildHistoryValue(change.oldValue, meta)),
          after: JSON.stringify(buildHistoryValue(change.newValue, meta)),
        });
      }
    }

    try {
      const db = await getRecordHistoryDb(context, this.v2ContainerService, tableIdStr);
      await insertRecordHistoryEntries(db, recordHistoryList, metadata);
    } catch (error) {
      return err(
        domainError.infrastructure({
          code: 'record_history.insert_failed',
          message: error instanceof Error ? error.message : 'Failed to insert record history',
        })
      );
    }

    emitRecordHistoryCreated(context, this.eventEmitterService, recordIds);
    return ok(undefined);
  }
}

/**
 * Service that registers V2 record history projections with the V2 container.
 * These projections write record history to the database when records are updated.
 */
@V2ProjectionRegistrar()
@Injectable()
export class V2RecordHistoryService implements IV2ProjectionRegistrar {
  private readonly logger = new Logger(V2RecordHistoryService.name);

  constructor(
    private readonly v2ContainerService: V2ContainerService,
    @BaseConfig() private readonly baseConfig: IBaseConfig,
    private readonly eventEmitterService: EventEmitterService
  ) {}

  /**
   * Register record history projections with the V2 container.
   */
  registerProjections(container: DependencyContainer): void {
    this.logger.log('Registering V2 record history projections');

    // Resolve TableQueryService from V2 container
    const tableQueryService = container.resolve<TableQueryService>(v2CoreTokens.tableQueryService);

    // Register projection instances with services
    container.registerInstance(
      V2RecordUpdatedHistoryProjection,
      new V2RecordUpdatedHistoryProjection(
        this.v2ContainerService,
        this.baseConfig,
        tableQueryService,
        this.eventEmitterService
      )
    );

    container.registerInstance(
      V2RecordsBatchCreatedHistoryProjection,
      new V2RecordsBatchCreatedHistoryProjection(
        this.v2ContainerService,
        this.baseConfig,
        tableQueryService,
        this.eventEmitterService
      )
    );

    container.registerInstance(
      V2RecordsBatchUpdatedHistoryProjection,
      new V2RecordsBatchUpdatedHistoryProjection(
        this.v2ContainerService,
        this.baseConfig,
        tableQueryService,
        this.eventEmitterService
      )
    );
  }
}
