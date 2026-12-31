import { Injectable, Logger } from '@nestjs/common';
import {
  CellValueType,
  DbFieldType,
  FieldType,
  generateOperationId,
  getDbFieldType,
  type IFieldVo,
} from '@teable/core';
import { ResourceType } from '@teable/openapi';
import {
  getPostgresTransaction,
  resolvePostgresDbOrTx,
  v2DataDbTokens,
  v2MetaDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
import { domainError, ok, v2CoreTokens } from '@teable/v2-core';
import type {
  DomainError,
  FieldDeleteSnapshotSinkInput,
  FieldDeleteSnapshotItem,
  IExecutionContext,
  IFieldDeleteSnapshotSink,
  IFieldDeleteSnapshotSinkCompletion,
  ITableFieldPersistenceDTO,
  ITableMapper,
  ITablePersistenceDTO,
  Result,
  UndoRedoFieldSnapshot,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Generated, type Kysely } from 'kysely';
import { pick } from 'lodash';
import { err } from 'neverthrow';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import {
  copyFieldTrashRecordValues,
  deleteFieldTrashRecordValues,
  existingColumns,
  FIELD_TRASH_RECORD_TABLE,
  FIELD_TRASH_UNDO_HOLD_KEY,
  FIELD_TRASH_UNDO_READS_KEY,
  FIELD_TRASH_UNDO_TYPE,
  fieldTrashRecordWritesEnabled,
  fieldTrashUndoHoldSeconds,
  heldFieldTrashExpired,
  removeFieldTrashRecordFields,
  type IFieldTrashRecordColumn,
  type IFieldTrashRecordDb,
} from '../trash/field-trash-record';
import { V2ContainerService } from './v2-container.service';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from './v2-projection-registrar';

/* eslint-disable @typescript-eslint/naming-convention */
type IV2FieldDeleteCompatDb = V1TeableDatabase & {
  table_trash: {
    id: string;
    table_id: string;
    resource_type: string;
    snapshot: string;
    created_by: string;
    created_time: Generated<Date>;
  };
};
/* eslint-enable @typescript-eslint/naming-convention */

type IReferenceRow = Pick<IV2FieldDeleteCompatDb['reference'], 'from_field_id' | 'to_field_id'>;

type ILegacyColumnMeta = NonNullable<UndoRedoFieldSnapshot['views'][number]['columnMeta']>;

type ILegacyDeletedField = Omit<IFieldVo, 'columnMeta'> & {
  config?: unknown;
  columnMeta?: Record<string, ILegacyColumnMeta>;
  /** What the delete saved of the other half of a link. */
  symmetricField?: UndoRedoFieldSnapshot['symmetricField'];
  references?: string[];
};

type ILegacyDeleteFieldsPayloadSnapshot = {
  fields: ILegacyDeletedField[];
  records?: Array<{ id: string; fields: Record<string, unknown> }>;
  /** The values were copied into this table instead of `records`. */
  recordValues?: typeof FIELD_TRASH_RECORD_TABLE;
  /** See `FIELD_TRASH_UNDO_READS_KEY`. */
  [FIELD_TRASH_UNDO_READS_KEY]?: true;
  /** See `FIELD_TRASH_UNDO_HOLD_KEY`. */
  [FIELD_TRASH_UNDO_HOLD_KEY]?: number;
};

type ILegacyLookupOptions = NonNullable<IFieldVo['lookupOptions']>;
type ILegacyConditionalLookupOptions = Extract<ILegacyLookupOptions, { filter: unknown }>;

type ISnapshotFieldExtra = {
  isMultipleCellValue?: boolean;
  isLookup?: boolean;
  isConditionalLookup?: boolean;
  lookupOptions?: IFieldVo['lookupOptions'];
};

type IFieldDtoExtra = {
  cellValueType?: string;
  isMultipleCellValue?: boolean;
  isLookup?: boolean;
  isConditionalLookup?: boolean;
  meta?: unknown;
  options?: unknown;
  config?: unknown;
  aiConfig?: unknown;
  lookupOptions?: unknown;
};

type IV2FieldDeleteCompatCompletionInput = {
  tableId: string;
  userId: string;
  operationId: string;
  replayOperationId?: string;
  copyRecordValues?: boolean;
  undoReadsTrash?: boolean;
  /** See `fieldTrashUndoHoldSeconds`. */
  undoHoldSeconds?: number;
  snapshots: ReadonlyArray<FieldDeleteSnapshotItem>;
  referencesByFieldId: ReadonlyMap<string, ReadonlyArray<string>>;
};

const cellValueTypeFromFieldType = (fieldType: string, fallback?: string): CellValueType => {
  if (Object.values(CellValueType).includes(fallback as CellValueType)) {
    return fallback as CellValueType;
  }

  switch (fieldType) {
    case FieldType.Number:
    case FieldType.Rating:
    case FieldType.AutoNumber:
      return CellValueType.Number;
    case FieldType.Checkbox:
      return CellValueType.Boolean;
    case FieldType.Date:
    case FieldType.CreatedTime:
    case FieldType.LastModifiedTime:
      return CellValueType.DateTime;
    default:
      return CellValueType.String;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const fieldDtoExtra = (fieldDto: ITableFieldPersistenceDTO): IFieldDtoExtra =>
  fieldDto as IFieldDtoExtra;

const snapshotFieldExtra = (snapshot: UndoRedoFieldSnapshot): ISnapshotFieldExtra =>
  snapshot.field as ISnapshotFieldExtra;

const fieldDescription = (fieldDto: ITableFieldPersistenceDTO): string | undefined =>
  fieldDto.description ?? undefined;

const fieldOptions = (fieldDto: ITableFieldPersistenceDTO): IFieldVo['options'] => {
  const options = fieldDtoExtra(fieldDto).options;
  return (isRecord(options) ? options : {}) as IFieldVo['options'];
};

const fieldMeta = (fieldDto: ITableFieldPersistenceDTO): IFieldVo['meta'] =>
  fieldDtoExtra(fieldDto).meta as IFieldVo['meta'];

const fieldAiConfig = (fieldDto: ITableFieldPersistenceDTO): IFieldVo['aiConfig'] =>
  fieldDtoExtra(fieldDto).aiConfig as IFieldVo['aiConfig'];

const fieldLookupOptions = (fieldDto: ITableFieldPersistenceDTO): IFieldVo['lookupOptions'] => {
  const lookupOptions = fieldDtoExtra(fieldDto).lookupOptions;
  return isRecord(lookupOptions) ? (lookupOptions as IFieldVo['lookupOptions']) : undefined;
};

const rollupLegacyLookupOptions = (config: unknown): IFieldVo['lookupOptions'] => {
  if (!isRecord(config)) {
    return undefined;
  }

  const lookupOptions = {
    ...(typeof config.linkFieldId === 'string' ? { linkFieldId: config.linkFieldId } : {}),
    ...(typeof config.foreignTableId === 'string' ? { foreignTableId: config.foreignTableId } : {}),
    ...(typeof config.lookupFieldId === 'string' ? { lookupFieldId: config.lookupFieldId } : {}),
    ...(config.filter !== undefined ? { filter: config.filter } : {}),
    ...(config.sort !== undefined ? { sort: config.sort } : {}),
    ...(typeof config.limit === 'number' ? { limit: config.limit } : {}),
  };

  return Object.keys(lookupOptions).length > 0
    ? (lookupOptions as IFieldVo['lookupOptions'])
    : undefined;
};

const conditionalRollupLegacyOptions = (
  options: IFieldVo['options'],
  config: unknown
): IFieldVo['options'] => {
  if (!isRecord(config)) {
    return options;
  }

  const condition = isRecord(config.condition) ? config.condition : undefined;
  return {
    ...(isRecord(options) ? options : {}),
    ...(typeof config.baseId === 'string' ? { baseId: config.baseId } : {}),
    ...(typeof config.foreignTableId === 'string' ? { foreignTableId: config.foreignTableId } : {}),
    ...(typeof config.lookupFieldId === 'string' ? { lookupFieldId: config.lookupFieldId } : {}),
    ...(condition?.filter !== undefined ? { filter: condition.filter } : {}),
    ...(condition?.sort !== undefined ? { sort: condition.sort } : {}),
    ...(typeof condition?.limit === 'number' ? { limit: condition.limit } : {}),
  } as IFieldVo['options'];
};

const conditionalLookupLegacyOptions = (
  options: Record<string, unknown>
): IFieldVo['lookupOptions'] => {
  const condition = isRecord(options.condition) ? options.condition : undefined;
  const lookupOptions = {
    ...(typeof options.isUnique === 'boolean' ? { isUnique: options.isUnique } : {}),
    ...(typeof options.baseId === 'string' ? { baseId: options.baseId } : {}),
    ...(typeof options.foreignTableId === 'string'
      ? { foreignTableId: options.foreignTableId }
      : {}),
    ...(typeof options.lookupFieldId === 'string' ? { lookupFieldId: options.lookupFieldId } : {}),
    ...(condition?.filter !== undefined
      ? { filter: condition.filter as ILegacyConditionalLookupOptions['filter'] }
      : {}),
    ...(condition?.sort !== undefined
      ? { sort: condition.sort as ILegacyConditionalLookupOptions['sort'] }
      : {}),
    ...(typeof condition?.limit === 'number' ? { limit: condition.limit } : {}),
  };

  return Object.keys(lookupOptions).length > 0
    ? (lookupOptions as ILegacyLookupOptions)
    : undefined;
};

const legacyFieldFromDto = (
  fieldDto: ITableFieldPersistenceDTO,
  snapshot: UndoRedoFieldSnapshot
): ILegacyDeletedField => {
  if (fieldDto.type === 'conditionalLookup') {
    const options = isRecord(fieldDto.options) ? fieldDto.options : {};
    const innerType = (fieldDto.innerType ?? FieldType.SingleLineText) as IFieldVo['type'];
    return legacyFieldFromDto(
      {
        ...fieldDto,
        type: innerType as ITableFieldPersistenceDTO['type'],
        options: fieldDto.innerOptions as ITableFieldPersistenceDTO['options'],
      } as ITableFieldPersistenceDTO,
      {
        ...snapshot,
        field: {
          ...snapshot.field,
          type: innerType,
          isLookup: true,
          isConditionalLookup: true,
          lookupOptions: conditionalLookupLegacyOptions(options),
        } as unknown as UndoRedoFieldSnapshot['field'],
      }
    );
  }

  const type = fieldDto.type as FieldType;
  const extra = fieldDtoExtra(fieldDto);
  const snapshotExtra = snapshotFieldExtra(snapshot);
  const cellValueType = cellValueTypeFromFieldType(fieldDto.type, extra.cellValueType);
  const isMultipleCellValue = extra.isMultipleCellValue ?? snapshotExtra.isMultipleCellValue;
  const dbFieldType = Object.values(DbFieldType).includes(fieldDto.dbFieldType as DbFieldType)
    ? (fieldDto.dbFieldType as DbFieldType)
    : getDbFieldType(type, cellValueType, isMultipleCellValue);
  const rawOptions = fieldOptions(fieldDto);
  const options =
    fieldDto.type === 'conditionalRollup'
      ? conditionalRollupLegacyOptions(rawOptions, extra.config)
      : rawOptions;
  const lookupOptions =
    snapshotExtra.lookupOptions ??
    fieldLookupOptions(fieldDto) ??
    (fieldDto.type === 'rollup' ? rollupLegacyLookupOptions(extra.config) : undefined);

  return {
    id: fieldDto.id,
    name: fieldDto.name,
    type,
    description: fieldDescription(fieldDto),
    options,
    ...(isRecord(extra.config) ? { config: extra.config } : {}),
    meta: fieldMeta(fieldDto),
    aiConfig: fieldAiConfig(fieldDto),
    isLookup: snapshotExtra.isLookup ?? extra.isLookup,
    isConditionalLookup: snapshotExtra.isConditionalLookup ?? extra.isConditionalLookup,
    lookupOptions,
    notNull: fieldDto.notNull,
    unique: fieldDto.unique,
    isPrimary: snapshot.field.isPrimary,
    isComputed: fieldDto.isComputed,
    hasError: fieldDto.hasError,
    cellValueType,
    isMultipleCellValue,
    dbFieldType,
    dbFieldName: fieldDto.dbFieldName ?? fieldDto.id,
  };
};

const legacyRecordsFromSnapshots = (
  snapshots: ReadonlyArray<FieldDeleteSnapshotItem>
): ILegacyDeleteFieldsPayloadSnapshot['records'] => {
  const recordsById = new Map<string, { id: string; fields: Record<string, unknown> }>();

  for (const { snapshot } of snapshots) {
    const fieldId = snapshot.field.id;
    for (const record of snapshot.records ?? []) {
      const item = recordsById.get(record.recordId) ?? { id: record.recordId, fields: {} };
      item.fields[fieldId] = record.value;
      recordsById.set(record.recordId, item);
    }
  }

  return recordsById.size > 0 ? [...recordsById.values()] : undefined;
};

const legacyPayloadFromSnapshots = (
  tableMapper: ITableMapper,
  snapshots: ReadonlyArray<FieldDeleteSnapshotItem>,
  referencesByFieldId: ReadonlyMap<string, ReadonlyArray<string>>
): Result<ILegacyDeleteFieldsPayloadSnapshot, DomainError> => {
  const fields: ILegacyDeleteFieldsPayloadSnapshot['fields'] = [];
  const fieldIds = snapshots.map(({ snapshot }) => snapshot.field.id);
  const tableDtoByTable = new WeakMap<FieldDeleteSnapshotItem['table'], ITablePersistenceDTO>();

  for (const { table, snapshot } of snapshots) {
    let tableDto = tableDtoByTable.get(table);
    if (!tableDto) {
      const tableDtoResult = tableMapper.toDTO(table);
      if (tableDtoResult.isErr()) {
        return err(tableDtoResult.error);
      }
      tableDto = tableDtoResult.value;
      tableDtoByTable.set(table, tableDto);
    }

    const fieldDto = tableDto.fields.find((candidate) => candidate.id === snapshot.field.id);
    if (!fieldDto) {
      return err(domainError.notFound({ message: 'Field snapshot source not found' }));
    }

    const columnMeta: Record<string, ILegacyColumnMeta> = Object.fromEntries(
      snapshot.views.flatMap((view) =>
        view.columnMeta == null ? [] : [[view.viewId, view.columnMeta]]
      )
    );

    fields.push({
      ...legacyFieldFromDto(fieldDto, snapshot),
      ...(Object.keys(columnMeta).length > 0 ? { columnMeta } : {}),
      ...(snapshot.symmetricField ? { symmetricField: snapshot.symmetricField } : {}),
      references: [...fieldIds, ...(referencesByFieldId.get(snapshot.field.id) ?? [])],
    });
  }

  return ok({
    fields,
    records: legacyRecordsFromSnapshots(snapshots),
  });
};

const getReferencesByFieldId = (
  references: ReadonlyArray<IReferenceRow>
): ReadonlyMap<string, ReadonlyArray<string>> => {
  const referencesByFieldId = new Map<string, string[]>();
  for (const reference of references) {
    const values = referencesByFieldId.get(reference.from_field_id) ?? [];
    values.push(reference.to_field_id);
    referencesByFieldId.set(reference.from_field_id, values);
  }
  return referencesByFieldId;
};

const replayOperationIdExpression = sql<string>`cast(table_trash.snapshot as jsonb) ->> 'replayOperationId'`;

/** The fields of the entry a redo wrote, if it wrote one; `undefined` if it did not. */
const replaySnapshotFieldIds = async (
  db: Kysely<IV2FieldDeleteCompatDb>,
  tableId: string,
  trashId: string,
  replayOperationId: string
): Promise<string[] | undefined> => {
  // The field definitions alone: a row written with the values inline holds whole columns.
  const row = await db
    .selectFrom('table_trash')
    .select(sql<unknown>`snapshot::json -> 'fields'`.as('fields'))
    .where('id', '=', trashId)
    .where('table_id', '=', tableId)
    // The trash may have been emptied since: the entry is then held, or kept as a mark.
    .where('resource_type', 'in', [ResourceType.Field, FIELD_TRASH_UNDO_TYPE])
    .where(replayOperationIdExpression, '=', replayOperationId)
    .executeTakeFirst();
  if (!row) return undefined;
  return Array.isArray(row.fields)
    ? row.fields.flatMap((field: { id?: unknown } | null) =>
        typeof field?.id === 'string' ? [field.id] : []
      )
    : [];
};

type ILegacyTrashSnapshot = {
  payload: ILegacyDeleteFieldsPayloadSnapshot;
  replayOperationId?: string;
};

const parseLegacyTrashSnapshot = (raw: string | undefined): ILegacyTrashSnapshot | undefined => {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ILegacyDeleteFieldsPayloadSnapshot> & {
      replayOperationId?: string;
    };
    if (!Array.isArray(parsed.fields)) return undefined;
    return {
      payload: {
        fields: parsed.fields,
        records: parsed.records,
        ...(parsed.recordValues === FIELD_TRASH_RECORD_TABLE
          ? { recordValues: FIELD_TRASH_RECORD_TABLE }
          : {}),
        ...(parsed[FIELD_TRASH_UNDO_READS_KEY] ? { [FIELD_TRASH_UNDO_READS_KEY]: true } : {}),
        ...(typeof parsed[FIELD_TRASH_UNDO_HOLD_KEY] === 'number'
          ? { [FIELD_TRASH_UNDO_HOLD_KEY]: parsed[FIELD_TRASH_UNDO_HOLD_KEY] }
          : {}),
      },
      ...(parsed.replayOperationId ? { replayOperationId: parsed.replayOperationId } : {}),
    };
  } catch {
    return undefined;
  }
};

/** The payload with the longest of its hold and those of `others`. */
const withLongerHold = (
  payload: ILegacyDeleteFieldsPayloadSnapshot,
  ...others: ReadonlyArray<ILegacyDeleteFieldsPayloadSnapshot | undefined>
): ILegacyDeleteFieldsPayloadSnapshot => {
  const hold = Math.max(
    payload[FIELD_TRASH_UNDO_HOLD_KEY] ?? 0,
    ...others.map((other) => other?.[FIELD_TRASH_UNDO_HOLD_KEY] ?? 0)
  );
  return hold ? { ...payload, [FIELD_TRASH_UNDO_HOLD_KEY]: hold } : payload;
};

// A redo runs one DeleteField leaf per field, all sharing the batch's trash id;
// merge their snapshots so the recreated entry still holds the whole batch. The values of
// `replacedFieldIds` in `existing` give way to those of `incoming`, empty cells included.
const mergeLegacyPayload = (
  existing: ILegacyDeleteFieldsPayloadSnapshot,
  incoming: ILegacyDeleteFieldsPayloadSnapshot,
  replacedFieldIds: ReadonlyArray<string>
): ILegacyDeleteFieldsPayloadSnapshot => {
  const fields = new Map(existing.fields.map((field) => [field.id, field]));
  for (const field of incoming.fields) {
    fields.set(field.id, field);
  }
  const replaced = new Set(replacedFieldIds);
  const records = new Map<string, { id: string; fields: Record<string, unknown> }>();
  for (const record of existing.records ?? []) {
    const kept = Object.entries(record.fields).filter(([fieldId]) => !replaced.has(fieldId));
    if (kept.length) records.set(record.id, { id: record.id, fields: Object.fromEntries(kept) });
  }
  for (const record of incoming.records ?? []) {
    const prior = records.get(record.id);
    records.set(record.id, {
      id: record.id,
      fields: { ...(prior?.fields ?? {}), ...record.fields },
    });
  }
  return withLongerHold(
    {
      fields: [...fields.values()],
      ...(records.size ? { records: [...records.values()] } : {}),
      ...((existing.recordValues ?? incoming.recordValues)
        ? { recordValues: FIELD_TRASH_RECORD_TABLE }
        : {}),
      ...((existing[FIELD_TRASH_UNDO_READS_KEY] ?? incoming[FIELD_TRASH_UNDO_READS_KEY])
        ? { [FIELD_TRASH_UNDO_READS_KEY]: true }
        : {}),
    },
    existing,
    incoming
  );
};

/**
 * Stored columns of the deleted fields. Computed fields have no values to keep, as when the
 * snapshot reads them.
 */
const recordValueColumns = (
  snapshots: ReadonlyArray<FieldDeleteSnapshotItem>
): Result<{ dbTableName: string; columns: IFieldTrashRecordColumn[] } | undefined, DomainError> => {
  let dbTableName: string | undefined;
  const columns: IFieldTrashRecordColumn[] = [];
  for (const { table, snapshot } of snapshots) {
    const fieldId = snapshot.field.id;
    const field = table.getField((candidate) => candidate.id().toString() === fieldId);
    if (field.isErr()) return err(field.error);
    if (field.value.computed().toBoolean()) continue;
    const tableName = table.dbTableName().andThen((name) => name.value());
    if (tableName.isErr()) return err(tableName.error);
    if (dbTableName !== undefined && dbTableName !== tableName.value) {
      return err(domainError.invariant({ message: 'Field delete snapshots span tables' }));
    }
    dbTableName = tableName.value;
    // The snapshot reads a field without a physical name from its id, as does this copy.
    const column = field.value.dbFieldName().andThen((name) => name.value());
    columns.push({
      fieldId,
      column: column.isOk() ? column.value : fieldId,
      ...(snapshot.field.type === 'link' ? { field: field.value } : {}),
    });
  }
  return ok(dbTableName === undefined ? undefined : { dbTableName, columns });
};

const serializeLegacyTrashSnapshot = (
  payload: ILegacyDeleteFieldsPayloadSnapshot,
  replayOperationId?: string
): string =>
  JSON.stringify({
    // In front of the values that may be inline: see FIELD_TRASH_UNDO_READS_START.
    ...pick(payload, FIELD_TRASH_UNDO_READS_KEY),
    ...payload,
    ...(replayOperationId ? { replayOperationId } : {}),
  });

export class V2FieldDeleteCompatCompletion implements IFieldDeleteSnapshotSinkCompletion {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly input: IV2FieldDeleteCompatCompletionInput
  ) {}

  /** The table_trash row this completion writes; undo consumes it after restoring fields. */
  get trashId(): string {
    return this.input.operationId;
  }

  /** See `FIELD_TRASH_UNDO_HOLD_KEY`; the redo command carries it. */
  get undoHoldSeconds(): number | undefined {
    return this.input.undoHoldSeconds || undefined;
  }

  private buildPayload(tableMapper: ITableMapper, earlierUndoHoldSeconds = 0) {
    const { snapshots, referencesByFieldId, copyRecordValues, undoReadsTrash } = this.input;
    const undoHoldSeconds = Math.max(this.input.undoHoldSeconds ?? 0, earlierUndoHoldSeconds);
    return legacyPayloadFromSnapshots(tableMapper, snapshots, referencesByFieldId).andThen(
      (payload) =>
        (copyRecordValues ? recordValueColumns(snapshots) : ok(undefined)).map((valueColumns) => {
          const legacyPayload: ILegacyDeleteFieldsPayloadSnapshot = {
            ...payload,
            ...(valueColumns ? { recordValues: FIELD_TRASH_RECORD_TABLE } : {}),
            ...(undoReadsTrash || earlierUndoHoldSeconds
              ? { [FIELD_TRASH_UNDO_READS_KEY]: true }
              : {}),
            ...(undoHoldSeconds ? { [FIELD_TRASH_UNDO_HOLD_KEY]: undoHoldSeconds } : {}),
          };
          return { legacyPayload, valueColumns };
        })
    );
  }

  async complete(
    context: IExecutionContext,
    earlierUndoHoldSeconds?: number
  ): Promise<Result<void, DomainError>> {
    const transaction = getPostgresTransaction<IV2FieldDeleteCompatDb>(context, 'data');
    if (this.input.replayOperationId && !transaction) {
      return err(
        domainError.invariant({ message: 'Field trash replay requires a data transaction' })
      );
    }
    const container = await this.v2ContainerService.getContainerForTable(this.input.tableId);
    const db: Kysely<IV2FieldDeleteCompatDb> =
      transaction ?? container.resolve<Kysely<IV2FieldDeleteCompatDb>>(v2DataDbTokens.db);
    const built = this.buildPayload(
      container.resolve<ITableMapper>(v2CoreTokens.tableMapper),
      earlierUndoHoldSeconds
    );
    if (built.isErr()) return err(built.error);
    const { legacyPayload, valueColumns } = built.value;
    const { operationId, tableId, userId, replayOperationId } = this.input;
    // Runs before the columns are dropped, in the same data transaction as the trash row.
    // A data database may not have the table while writes are disabled, so it is touched
    // only for a copy, or for a row that already has one.
    const copyRecordValues = async () => {
      if (!valueColumns) return;
      await copyFieldTrashRecordValues(db.withTables<IFieldTrashRecordDb>(), {
        trashId: operationId,
        tableId,
        ...valueColumns,
      });
    };

    if (!replayOperationId) {
      await db
        .insertInto('table_trash')
        .values({
          id: operationId,
          table_id: tableId,
          created_by: userId,
          resource_type: ResourceType.Field,
          snapshot: serializeLegacyTrashSnapshot(legacyPayload),
        })
        .execute();
      await copyRecordValues();
      const { undoHoldSeconds } = this.input;
      if (undoHoldSeconds) {
        await db
          .deleteFrom('table_trash')
          .where('table_id', '=', tableId)
          .where('resource_type', '=', FIELD_TRASH_UNDO_TYPE)
          .where(heldFieldTrashExpired(undoHoldSeconds))
          .execute();
      }
      return ok(undefined);
    }

    return this.writeReplay(db, legacyPayload, copyRecordValues);
  }

  private async writeReplay(
    db: Kysely<IV2FieldDeleteCompatDb>,
    legacyPayload: ILegacyDeleteFieldsPayloadSnapshot,
    copyRecordValues: () => Promise<void>
  ): Promise<Result<void, DomainError>> {
    const { operationId, tableId, userId, replayOperationId } = this.input;
    // An undo consumes the entry it read, in the trash or held after it left the trash.
    // One whose consume was lost may still be there: the redo takes it over either way.
    const existing = await db
      .selectFrom('table_trash')
      .where('id', '=', operationId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', [ResourceType.Field, FIELD_TRASH_UNDO_TYPE])
      .select(['snapshot'])
      .executeTakeFirst();
    const existingSnapshot = parseLegacyTrashSnapshot(existing?.snapshot);
    // Merge across the leaves of one batch redo, including a retry that took a new
    // reservation id; a row written by an original delete is replaced instead. The
    // callers hold the exclusive table lease, so this read-then-write is serialized.
    const mergesReplay = existingSnapshot?.replayOperationId != null;
    // A field that has its column again was brought back since this redo kept its values: the
    // values it has now replace them. One without its column keeps them; its capture read none.
    // A field this redo deletes as computed has no values, whatever it was when they were kept.
    const replaced = mergesReplay ? await this.replacedFields(db) : ok([]);
    if (replaced.isErr()) return err(replaced.error);
    const { payload, createdTime } = mergesReplay
      ? {
          payload: mergeLegacyPayload(existingSnapshot.payload, legacyPayload, replaced.value),
          createdTime: {},
        }
      : {
          payload: withLongerHold(legacyPayload, existingSnapshot?.payload),
          createdTime: { created_time: sql<Date>`now()` },
        };
    const snapshot = serializeLegacyTrashSnapshot(payload, replayOperationId);

    if (existing) {
      await db
        .updateTable('table_trash')
        .set({
          snapshot,
          created_by: userId,
          resource_type: ResourceType.Field,
          ...createdTime,
        })
        .where('id', '=', operationId)
        .where('table_id', '=', tableId)
        .where('resource_type', 'in', [ResourceType.Field, FIELD_TRASH_UNDO_TYPE])
        .execute();
      if (existingSnapshot?.payload.recordValues) {
        const values = db.withTables<IFieldTrashRecordDb>();
        await (mergesReplay
          ? removeFieldTrashRecordFields(values, operationId, replaced.value)
          : deleteFieldTrashRecordValues(values, operationId));
      }
      await copyRecordValues();
    } else {
      const idTaken = await db
        .selectFrom('table_trash')
        .select('id')
        .where('id', '=', operationId)
        .executeTakeFirst();
      if (idTaken) {
        return err(domainError.conflict({ message: 'Field trash replay id is already in use' }));
      }
      await db
        .insertInto('table_trash')
        .values({
          id: operationId,
          table_id: tableId,
          created_by: userId,
          resource_type: ResourceType.Field,
          snapshot,
        })
        .execute();
      await copyRecordValues();
    }

    return ok(undefined);
  }

  /** The deleted fields whose stored column the table has, and those it deletes as computed. */
  private async replacedFields(
    db: Kysely<IV2FieldDeleteCompatDb>
  ): Promise<Result<string[], DomainError>> {
    const stored = recordValueColumns(this.input.snapshots);
    if (stored.isErr()) return err(stored.error);
    const storedIds = new Set(stored.value?.columns.map(({ fieldId }) => fieldId));
    const computed = this.input.snapshots
      .map(({ snapshot }) => snapshot.field.id)
      .filter((fieldId) => !storedIds.has(fieldId));
    if (!stored.value) return ok(computed);
    const { dbTableName, columns } = stored.value;
    const present = await existingColumns(
      db,
      dbTableName,
      columns.map(({ column }) => column)
    );
    return ok([
      ...columns.filter(({ column }) => present.has(column)).map(({ fieldId }) => fieldId),
      ...computed,
    ]);
  }
}

export class V2FieldDeleteSnapshotSink implements IFieldDeleteSnapshotSink {
  constructor(
    private readonly metaDb: Kysely<IV2FieldDeleteCompatDb>,
    private readonly v2ContainerService: V2ContainerService,
    private readonly undoHoldSeconds = 0
  ) {}

  /**
   * Without an end to the undo history there is no telling when a row out of the trash has served
   * its last undo. The undo entry then carries the values, as while copies are not written.
   */
  get storesRecordValues(): boolean {
    return fieldTrashRecordWritesEnabled() && this.undoHoldSeconds > 0;
  }

  async hasCompletedReplay(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<boolean, DomainError>> {
    const operationId = context.undoRedo?.operationId;
    if (!operationId) return ok(false);

    const container = await this.v2ContainerService.getContainerForTable(tableId);
    const db = resolvePostgresDbOrTx(
      container.resolve<Kysely<IV2FieldDeleteCompatDb>>(v2DataDbTokens.db),
      context,
      'data'
    );
    const fieldIds = await replaySnapshotFieldIds(db, tableId, trashId, operationId);
    if (!fieldIds) return ok(false);
    // An undo in another window may have brought a field back since, column and all. The
    // delete then has to run again; only a field still without its column waits for metadata.
    return ok(!(await this.hasFieldColumns(context, db, tableId, fieldIds)));
  }

  private async hasFieldColumns(
    context: IExecutionContext,
    db: Kysely<IV2FieldDeleteCompatDb>,
    tableId: string,
    fieldIds: ReadonlyArray<string>
  ): Promise<boolean> {
    if (!fieldIds.length) return false;
    const live = await resolvePostgresDbOrTx(this.metaDb, context, 'meta')
      .selectFrom('field')
      .innerJoin('table_meta', 'table_meta.id', 'field.table_id')
      .select(['field.db_field_name as column', 'table_meta.db_table_name as dbTableName'])
      .where('field.table_id', '=', tableId)
      .where('field.id', 'in', [...fieldIds])
      .where('field.deleted_time', 'is', null)
      .execute();
    if (!live.length) return false;
    const present = await existingColumns(
      db,
      live[0]!.dbTableName,
      live.map(({ column }) => column)
    );
    return present.size > 0;
  }

  async prepare(
    context: IExecutionContext,
    input: FieldDeleteSnapshotSinkInput
  ): Promise<Result<IFieldDeleteSnapshotSinkCompletion | undefined, DomainError>> {
    if (input.trashId && (context.undoRedo?.mode !== 'redo' || !context.undoRedo.operationId)) {
      return err(
        domainError.validation({ message: 'Field trash replay requires a redo operation' })
      );
    }

    const references = await resolvePostgresDbOrTx(this.metaDb, context, 'meta')
      .selectFrom('reference')
      .select(['from_field_id', 'to_field_id'])
      .where('from_field_id', 'in', [...input.fieldIds])
      .execute();

    return ok(
      new V2FieldDeleteCompatCompletion(this.v2ContainerService, {
        tableId: input.tableId,
        userId: context.actorId.toString(),
        operationId: input.trashId ?? generateOperationId(),
        replayOperationId: input.trashId ? context.undoRedo?.operationId : undefined,
        copyRecordValues: input.copyRecordValues,
        undoReadsTrash: input.undoReadsTrash,
        // The undo entry of the first delete keeps the expiry it got then.
        undoHoldSeconds: Math.max(this.undoHoldSeconds, input.undoHoldSeconds ?? 0),
        snapshots: [...input.snapshots],
        referencesByFieldId: getReferencesByFieldId(references),
      })
    );
  }
}

@V2ProjectionRegistrar()
@Injectable()
export class V2FieldDeleteCompatService implements IV2ProjectionRegistrar {
  private readonly logger = new Logger(V2FieldDeleteCompatService.name);

  constructor(
    private readonly v2ContainerService: V2ContainerService,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig
  ) {}

  registerProjections(container: DependencyContainer): void {
    this.logger.debug('Registering V2 field delete compatibility projections');
    const metaDb = container.resolve<Kysely<IV2FieldDeleteCompatDb>>(v2MetaDbTokens.db);
    container.registerInstance(
      v2CoreTokens.fieldDeleteSnapshotSink,
      new V2FieldDeleteSnapshotSink(
        metaDb,
        this.v2ContainerService,
        fieldTrashUndoHoldSeconds(this.thresholdConfig.undoExpirationTime)
      )
    );
  }
}
