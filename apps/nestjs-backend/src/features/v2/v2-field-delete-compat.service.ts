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
import { err } from 'neverthrow';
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
  references?: string[];
};

type ILegacyDeleteFieldsPayloadSnapshot = {
  fields: ILegacyDeletedField[];
  records?: Array<{ id: string; fields: Record<string, unknown> }>;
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

const hasReplaySnapshot = async (
  db: Kysely<IV2FieldDeleteCompatDb>,
  tableId: string,
  trashId: string,
  replayOperationId: string
): Promise<boolean> => {
  const row = await db
    .selectFrom('table_trash')
    .select('id')
    .where('id', '=', trashId)
    .where('table_id', '=', tableId)
    .where('resource_type', '=', ResourceType.Field)
    .where(replayOperationIdExpression, '=', replayOperationId)
    .executeTakeFirst();
  return row !== undefined;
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
      payload: { fields: parsed.fields, records: parsed.records },
      ...(parsed.replayOperationId ? { replayOperationId: parsed.replayOperationId } : {}),
    };
  } catch {
    return undefined;
  }
};

// A redo runs one DeleteField leaf per field, all sharing the batch's trash id;
// merge their snapshots so the recreated entry still holds the whole batch.
const mergeLegacyPayload = (
  existing: ILegacyDeleteFieldsPayloadSnapshot,
  incoming: ILegacyDeleteFieldsPayloadSnapshot
): ILegacyDeleteFieldsPayloadSnapshot => {
  const fields = new Map(existing.fields.map((field) => [field.id, field]));
  for (const field of incoming.fields) {
    fields.set(field.id, field);
  }
  const records = new Map(
    (existing.records ?? []).map((record) => [
      record.id,
      { id: record.id, fields: { ...record.fields } },
    ])
  );
  for (const record of incoming.records ?? []) {
    const prior = records.get(record.id);
    records.set(record.id, {
      id: record.id,
      fields: { ...(prior?.fields ?? {}), ...record.fields },
    });
  }
  return {
    fields: [...fields.values()],
    ...(records.size ? { records: [...records.values()] } : {}),
  };
};

const serializeLegacyTrashSnapshot = (
  payload: ILegacyDeleteFieldsPayloadSnapshot,
  replayOperationId?: string
): string => JSON.stringify({ ...payload, ...(replayOperationId ? { replayOperationId } : {}) });

export class V2FieldDeleteCompatCompletion implements IFieldDeleteSnapshotSinkCompletion {
  constructor(
    private readonly v2ContainerService: V2ContainerService,
    private readonly input: IV2FieldDeleteCompatCompletionInput
  ) {}

  /** The table_trash row this completion writes; undo consumes it after restoring fields. */
  get trashId(): string {
    return this.input.operationId;
  }

  async complete(context: IExecutionContext): Promise<Result<void, DomainError>> {
    const transaction = getPostgresTransaction<IV2FieldDeleteCompatDb>(context, 'data');
    if (this.input.replayOperationId && !transaction) {
      return err(
        domainError.invariant({ message: 'Field trash replay requires a data transaction' })
      );
    }
    const container = await this.v2ContainerService.getContainerForTable(this.input.tableId);
    const db = transaction ?? container.resolve<Kysely<IV2FieldDeleteCompatDb>>(v2DataDbTokens.db);
    const tableMapper = container.resolve<ITableMapper>(v2CoreTokens.tableMapper);
    const legacyPayloadResult = legacyPayloadFromSnapshots(
      tableMapper,
      this.input.snapshots,
      this.input.referencesByFieldId
    );
    if (legacyPayloadResult.isErr()) {
      return err(legacyPayloadResult.error);
    }
    const legacyPayload = legacyPayloadResult.value;
    const { operationId, tableId, userId, replayOperationId } = this.input;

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
      return ok(undefined);
    }

    const existing = await db
      .selectFrom('table_trash')
      .where('id', '=', operationId)
      .where('table_id', '=', tableId)
      .where('resource_type', '=', ResourceType.Field)
      .select(['snapshot'])
      .executeTakeFirst();
    const existingSnapshot = parseLegacyTrashSnapshot(existing?.snapshot);
    // Merge across the leaves of one batch redo, including a retry that took a new
    // reservation id; a row written by an original delete is replaced instead. The
    // callers hold the exclusive table lease, so this read-then-write is serialized.
    const payloadToWrite =
      existingSnapshot?.replayOperationId != null
        ? mergeLegacyPayload(existingSnapshot.payload, legacyPayload)
        : legacyPayload;
    const snapshot = serializeLegacyTrashSnapshot(payloadToWrite, replayOperationId);

    if (existing) {
      await db
        .updateTable('table_trash')
        .set({ snapshot, created_by: userId })
        .where('id', '=', operationId)
        .where('table_id', '=', tableId)
        .where('resource_type', '=', ResourceType.Field)
        .execute();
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
    }

    return ok(undefined);
  }
}

export class V2FieldDeleteSnapshotSink implements IFieldDeleteSnapshotSink {
  constructor(
    private readonly metaDb: Kysely<IV2FieldDeleteCompatDb>,
    private readonly v2ContainerService: V2ContainerService
  ) {}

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
    return ok(await hasReplaySnapshot(db, tableId, trashId, operationId));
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

  constructor(private readonly v2ContainerService: V2ContainerService) {}

  registerProjections(container: DependencyContainer): void {
    this.logger.debug('Registering V2 field delete compatibility projections');
    const metaDb = container.resolve<Kysely<IV2FieldDeleteCompatDb>>(v2MetaDbTokens.db);
    container.registerInstance(
      v2CoreTokens.fieldDeleteSnapshotSink,
      new V2FieldDeleteSnapshotSink(metaDb, this.v2ContainerService)
    );
  }
}
