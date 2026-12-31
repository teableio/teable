import { Injectable, Logger } from '@nestjs/common';
import type { ILinkFieldOptions, IRecord } from '@teable/core';
import { FieldType, generateOperationId, isMultiValueLink, RelationshipRevert } from '@teable/core';
import { ResourceType } from '@teable/openapi';
import {
  resolvePostgresDbOrTx,
  v2DataDbTokens,
  v2MetaDbTokens,
} from '@teable/v2-adapter-db-postgres-pg';
import {
  deleteAttachmentTableRefsByRecordIds,
  NodeFileSpool,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  FIELD_TRASH_VALUES_PAGE_SIZE,
  ProjectionHandler,
  SameTxProjectionHandler,
  RecordsDeleted,
  TableRestored,
  TableTrashed,
  domainError,
  err,
  fieldTrashValuesMissing,
  loadedFieldTrashValues,
  ok,
  type DomainError,
  type FieldTrashIdentity,
  type FieldTrashLaterDelete,
  type FieldTrashRecordPages,
  type FieldTrashRecordValues,
  type FieldTrashRestored,
  type FieldTrashRestoreStep,
  type FieldTrashSnapshot,
  type IEventHandler,
  type IExecutionContext,
  type IFieldTrashRepository,
  type Result,
  type UndoRedoFieldRecordValue,
  type UndoRedoFieldSnapshot,
  v2CoreTokens,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { castArray, isEqual, omit, pick } from 'lodash';
import { nanoid } from 'nanoid';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import type { IDeleteRecordsPayload } from '../../event-emitter/events/delete-records-payload';
import { V2ContainerService } from '../v2/v2-container.service';
import { V2ProjectionRegistrar, type IV2ProjectionRegistrar } from '../v2/v2-projection-registrar';
import { FieldTrashUndoCleanupService } from './cleanup/field-trash-undo-cleanup.service';
import {
  FIELD_TRASH_DELETED_AGAIN_KEY,
  FIELD_TRASH_EMPTIED_KEY,
  FIELD_TRASH_RECORD_TABLE,
  FIELD_TRASH_GENERATION_SQL,
  FIELD_TRASH_RESTORED_KEY,
  FIELD_TRASH_RESTORED_START,
  FIELD_TRASH_UNDO_READS_KEY,
  FIELD_TRASH_UNDO_READS_START,
  FIELD_TRASH_UNDO_TYPE,
  fieldTrashMayHaveUndo,
  fieldTrashUndoHoldSeconds,
  hasFieldTrashRecordValues,
  heldFieldTrashExpired,
  heldFieldTrashSeconds,
  mergeFieldTrashRecords,
  readFieldTrashRecordPages,
  readFieldTrashRecords,
  readFieldTrashRecordValuePages,
  readFieldTrashRecordValues,
  type IFieldTrashRecord,
  type IFieldTrashRecordDb,
  type IFieldTrashRecordsSource,
  type IFieldTrashRecordValuesSource,
} from './field-trash-record';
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

// Keep the token out of the payload.
const fieldTrashGeneration = sql.raw<string>(FIELD_TRASH_GENERATION_SQL);

type IStoredFieldTrashSnapshot = {
  fields?: unknown;
  records?: unknown;
  recordValues?: unknown;
};

const storedFieldId = (field: unknown) =>
  field && typeof field === 'object' && 'id' in field ? String(field.id) : undefined;

// A date cell is a UTC ISO string in the API; the copy kept PostgreSQL's notation.
const isDateField = (field: unknown) =>
  Boolean(
    field &&
    typeof field === 'object' &&
    'cellValueType' in field &&
    field.cellValueType === 'dateTime'
  );

type IStoredField = {
  id: string;
  type?: string;
  options?: object | null;
  unique?: boolean | null;
  isComputed?: boolean | null;
  config?: unknown;
  isLookup?: boolean | null;
  isConditionalLookup?: boolean | null;
  lookupOptions?: unknown;
  /** What the views of its table said about its column, by view. */
  columnMeta?: Record<string, UndoRedoFieldSnapshot['views'][number]['columnMeta']>;
  /** What the delete saved of the other half of a link, which comes back with it. */
  symmetricField?: UndoRedoFieldSnapshot['symmetricField'];
};

const storedFields = (fields: unknown): IStoredField[] =>
  Array.isArray(fields) ? fields.filter((field) => storedFieldId(field) !== undefined) : [];

const findStoredField = (fields: unknown, fieldId: string) =>
  storedFields(fields).find(({ id }) => id === fieldId);

/** What a field says about the values it takes. */
const valueRules = ({ type, options }: IStoredField) => ({
  type,
  ...pick(options, ['choices', 'isMultiple', 'max']),
});

/**
 * Whether the values a later entry has of a field can go over those of an earlier one. Not where
 * the cells of two records can exclude each other: such values only go with those of their copy.
 */
const takesValuesOf = (earlier: IStoredField, later: IStoredField) =>
  earlier.type !== FieldType.Link &&
  !earlier.unique &&
  isEqual(valueRules(earlier), valueRules(later));

const linkOptions = ({ type, options, isComputed }: IStoredField) =>
  type === FieldType.Link && !isComputed ? (options as ILinkFieldOptions) : undefined;

/** What makes a link the same one: the other half and the other table know it by that. */
const linkOf = (field: IStoredField) => {
  const options = linkOptions(field);
  return (
    options && pick(options, ['relationship', 'foreignTableId', 'symmetricFieldId', 'isOneWay'])
  );
};

/** What makes a computed field the same one: where its cells come from, not how they are shown. */
const computationOf = (field: IStoredField) => {
  if (!field.isComputed) return undefined;
  const { type, options, config, isLookup, isConditionalLookup, lookupOptions } = field;
  return isLookup
    ? { isConditionalLookup, lookupOptions }
    : { type, config, lookupOptions, options: omit(options, ['formatting', 'showAs']) };
};

/** The field a link has as its other half, in the table it leads to. */
const otherHalfOf = (field: IStoredField) => {
  const { symmetricFieldId, foreignTableId } = linkOptions(field) ?? {};
  return symmetricFieldId && foreignTableId
    ? { tableId: foreignTableId, fieldId: symmetricFieldId }
    : undefined;
};

/** Those with an entry that can have one of these fields, or its other half. */
const tablesOf = (tableId: string, fields: ReadonlyArray<IStoredField>) => [
  ...new Set([tableId, ...fields.flatMap((field) => otherHalfOf(field)?.tableId ?? [])]),
];

const findOtherHalf = (fields: unknown, fieldId: string) =>
  storedFields(fields).find((field) => otherHalfOf(field)?.fieldId === fieldId);

/** How a link looks from its other half. */
const relationshipFrom = (half: IStoredField) => {
  const relationship = linkOptions(half)?.relationship;
  return relationship && RelationshipRevert[relationship];
};

const namesOf = (field: object) => pick(field, ['name', 'dbFieldName', 'description']);

/** A link with what a later delete of its other half says about the two: their names and columns. */
const asKnownFrom = (half: IStoredField, link: IStoredField): IStoredField => {
  const saved = half.symmetricField;
  if (!saved) return link;
  return {
    ...link,
    ...namesOf(saved),
    columnMeta: Object.fromEntries(
      saved.views.flatMap(({ viewId, columnMeta }) => (columnMeta ? [[viewId, columnMeta]] : []))
    ),
    symmetricField: link.symmetricField && {
      ...link.symmetricField,
      ...namesOf(half),
      views: link.symmetricField.views.map((view) => ({
        ...view,
        columnMeta: half.columnMeta?.[view.viewId] ?? null,
      })),
    },
  };
};

/**
 * What an undo of the earlier delete of a field brings back as the later one found it, given the
 * fields that one has. The other half of the link alone does not tell all: the other settings are
 * those of the earlier delete.
 */
const asLastFound = (field: IStoredField, laterFields: unknown) => {
  const later = findStoredField(laterFields, field.id);
  if (later) {
    const isSame = later.isComputed
      ? isEqual(computationOf(field), computationOf(later))
      : isEqual(linkOf(field), linkOf(later));
    return isSame ? later : undefined;
  }
  const half = findOtherHalf(laterFields, field.id);
  return half &&
    otherHalfOf(field)?.fieldId === half.id &&
    linkOptions(field)?.relationship === relationshipFrom(half)
    ? asKnownFrom(half, field)
    : undefined;
};

/** The links in the cells of a field, from those of its other half. */
const turnedRound = (
  half: IStoredField,
  records: ReadonlyArray<{ recordId: string; value: unknown }>
) => {
  type Link = { id: string; __linkOrder?: number };
  const links = new Map<string, Link[]>();
  for (const { recordId, value } of records) {
    for (const { id, __linkOrder: order } of castArray(value as Link | Link[])) {
      const item = order == null ? { id: recordId } : { id: recordId, __linkOrder: order };
      const linked = links.get(id);
      if (linked) linked.push(item);
      else links.set(id, [item]);
    }
  }
  const relationship = relationshipFrom(half);
  const isMultiple = relationship !== undefined && isMultiValueLink(relationship);
  return [...links].map(([recordId, linked]) => {
    if (isMultiple && linked.some((item) => item.__linkOrder != null)) {
      linked.sort((a, b) => (a.__linkOrder ?? Infinity) - (b.__linkOrder ?? Infinity));
    }
    return { recordId, value: isMultiple ? linked : linked[0] };
  });
};

const parseSnapshot = (stored: string | object): Result<IStoredFieldTrashSnapshot, DomainError> => {
  try {
    return ok(typeof stored === 'string' ? JSON.parse(stored) : stored);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return err(
      domainError.fromUnknown(error, { code: 'restore_field_stream.invalid_snapshot_json' })
    );
  }
};

const inlineFieldTrashRecords = (snapshot: IStoredFieldTrashSnapshot) =>
  Array.isArray(snapshot.records)
    ? (snapshot.records as Array<{ id: string; fields?: Record<string, unknown> | null }>).map(
        (record) => ({ id: record.id, fields: { ...(record.fields ?? {}) } })
      )
    : [];

const recordsSourceOf = (
  trashId: string,
  { fields }: IStoredFieldTrashSnapshot
): IFieldTrashRecordsSource => ({
  trashId,
  dateFieldIds: new Set(
    storedFields(fields).flatMap((field) => (isDateField(field) ? field.id : []))
  ),
  hasLinks: storedFields(fields).some(({ type }) => type === FieldType.Link),
});

const fieldTrashNotFound = (trashId: string) =>
  domainError.notFound({
    message: `The table trash ${trashId} not found`,
    code: 'restore_field_stream.trash_not_found',
  });

const fieldTrashTypeError = (resourceType: string, trashId: string) => {
  if (resourceType === ResourceType.Field) return undefined;
  // It left the trash: only an undo of the delete still reads it.
  if (resourceType === FIELD_TRASH_UNDO_TYPE) return fieldTrashNotFound(trashId);
  return domainError.validation({
    message: `Invalid resource type ${resourceType}`,
    code: 'restore_field_stream.invalid_resource_type',
  });
};

/** What an undo of a field delete may read: the entry in the trash, or held after it left. */
const UNDO_FIELD_TRASH_TYPES = [ResourceType.Field, FIELD_TRASH_UNDO_TYPE];

const snapshotText = (snapshot: string | object) =>
  typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);

const marksOf = (key: string) =>
  sql<unknown>`coalesce(snapshot::jsonb -> ${sql.lit(key)}, '{}'::jsonb)`;
const restoredFields = marksOf(FIELD_TRASH_RESTORED_KEY);
const deletedAgainIn = marksOf(FIELD_TRASH_DELETED_AGAIN_KEY);

/** The snapshot with these marks, in front of all else. */
const withMarks = (marks: {
  readonly restored: RawBuilder<unknown>;
  readonly deletedAgain?: RawBuilder<unknown>;
  readonly without?: ReadonlyArray<string>;
}) => sql<string>`
  ${sql.lit(FIELD_TRASH_RESTORED_START)} || (${marks.restored})::text
    || ${sql.lit(`,"${FIELD_TRASH_DELETED_AGAIN_KEY}":`)}
    || (${marks.deletedAgain ?? deletedAgainIn})::text || ','
    || substr((snapshot::jsonb - ${[
      FIELD_TRASH_RESTORED_KEY,
      FIELD_TRASH_DELETED_AGAIN_KEY,
      ...(marks.without ?? []),
    ]}::text[])::text, 2)`;

/**
 * A condition on what an entry is marked with. One in the trash that does not start with any of
 * `starts` is not read any further: a CASE keeps the order.
 */
const whereMarked = (
  condition: RawBuilder<boolean>,
  starts: ReadonlyArray<string> = [FIELD_TRASH_RESTORED_START]
) => sql<boolean>`
  CASE WHEN resource_type = ${ResourceType.Field}
      AND ${sql.join(
        starts.map((start) => sql`left(snapshot, ${sql.lit(start.length)}) <> ${sql.lit(start)}`),
        sql` AND `
      )}
    THEN false ELSE ${condition} END`;

/** The entry of the last delete a field of this one was deleted again in. */
const lastOf = (trashIds: RawBuilder<unknown>) => sql<string | null>`${trashIds} ->> -1`;

/** The field definitions alone: a row written with the values inline holds whole columns. */
const fieldDefinitions = sql<unknown>`snapshot::json -> 'fields'`;

export class V2FieldTrashRepository implements IFieldTrashRepository {
  private readonly logger = new Logger(V2FieldTrashRepository.name);

  constructor(
    private readonly db: Kysely<ITableTrashDataDb>,
    private readonly metaDb: Kysely<V1TeableDatabase>,
    /** See `fieldTrashUndoHoldSeconds`. */
    private readonly undoHoldSeconds = 0,
    /** Told of a table whose values a restore held for an undo, and for how many seconds. */
    private readonly onHeld?: (tableId: string, holdSeconds: number) => void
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

    if (!row) return err(fieldTrashNotFound(trashId));
    const invalid = fieldTrashTypeError(row.resource_type, trashId);
    if (invalid) return err(invalid);

    try {
      const storedSnapshot = snapshotText(row.snapshot);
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
        ...(await this.recordsOf(context, row.id, snapshot, resumeFields !== undefined)),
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

  async getFieldTrashSnapshotText(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<string, DomainError>> {
    const row = await resolvePostgresDbOrTx(this.db, context, 'data')
      .selectFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .select(['resource_type', 'snapshot'])
      .executeTakeFirst();
    if (!row) return err(fieldTrashNotFound(trashId));
    const invalid = fieldTrashTypeError(row.resource_type, trashId);
    return invalid ? err(invalid) : ok(snapshotText(row.snapshot));
  }

  /** The records of an entry, or how to copy them where they are apart from it. */
  private async recordsOf(
    context: IExecutionContext,
    trashId: string,
    snapshot: IStoredFieldTrashSnapshot,
    isResumed: boolean
  ): Promise<Pick<FieldTrashSnapshot, 'records' | 'copyRecords'>> {
    const inline = inlineFieldTrashRecords(snapshot);
    if (snapshot.recordValues !== FIELD_TRASH_RECORD_TABLE) return { records: inline };
    const source = recordsSourceOf(trashId, snapshot);
    if (!inline.length && !isResumed) {
      return {
        records: [],
        copyRecords: (pageSize) => this.copyRecords(context, source, pageSize),
      };
    }
    // Those of two places are put together in memory, and a failed restore goes on from there.
    const db = resolvePostgresDbOrTx(this.db, context, 'data').withTables<IFieldTrashRecordDb>();
    return { records: mergeFieldTrashRecords(inline, await readFieldTrashRecords(db, source)) };
  }

  /** To a temporary file, in one short transaction: writing them back takes many. */
  private async copyRecords(
    context: IExecutionContext,
    source: IFieldTrashRecordsSource,
    pageSize: number
  ): Promise<Result<FieldTrashRecordPages, DomainError>> {
    let file: NodeFileSpool<IFieldTrashRecord[]> | undefined;
    const failed = (code: string, cause: unknown) => {
      // Such as a full disk, which the user can do nothing about.
      this.logger.error(`${code} ${source.trashId}: ${cause}`);
      const message = 'The values of the field could not be copied out of the trash';
      return err(domainError.infrastructure({ code, message, cause }));
    };
    const dispose = async () => {
      // The restore is done or has failed for another reason by then.
      await file
        ?.dispose()
        .catch((error) => this.logger.warn(`Leftover field trash copy: ${error}`));
    };
    try {
      const copy = await NodeFileSpool.create<IFieldTrashRecord[]>('teable-field-trash-');
      file = copy;
      const db = resolvePostgresDbOrTx(this.db, context, 'data');
      const read = async (trx: Kysely<ITableTrashDataDb>) => {
        const records = trx.withTables<IFieldTrashRecordDb>();
        for await (const page of readFieldTrashRecordPages(records, source, pageSize)) {
          await copy.append(page);
        }
      };
      await (db.isTransaction ? read(db) : db.transaction().execute(read));
      return ok({
        pages: async function* () {
          try {
            for await (const page of copy.read()) yield ok(page);
          } catch (error) {
            yield failed('restore_field_stream.read_failed', error);
          }
        },
        dispose,
      });
    } catch (error) {
      await dispose();
      return failed('restore_field_stream.copy_failed', error);
    }
  }

  async checkFieldTrashRecordValues(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<void, DomainError>> {
    const row = await resolvePostgresDbOrTx(this.db, context, 'data')
      .selectFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .select('id')
      .executeTakeFirst();
    return row ? ok(undefined) : err(fieldTrashValuesMissing());
  }

  async getFieldTrashRecordValues(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    fieldId: string
  ): Promise<Result<FieldTrashRecordValues, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    const row = await db
      .selectFrom('table_trash')
      .where('id', '=', trashId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .select(['table_id', 'snapshot'])
      .executeTakeFirst();
    // It left the trash and outlived every undo of the delete, or was not held at all.
    if (!row) return err(fieldTrashValuesMissing());

    const parsed = parseSnapshot(row.snapshot);
    if (parsed.isErr()) return err(parsed.error);
    const snapshot = parsed.value;
    const own = findStoredField(snapshot.fields, fieldId);
    const half = own ? undefined : findOtherHalf(snapshot.fields, fieldId);
    const field = own ?? half;
    const storedId = field?.id ?? fieldId;
    const values = new Map(
      inlineFieldTrashRecords(snapshot).flatMap(({ id, fields }) =>
        fields[storedId] == null ? [] : [[id, fields[storedId]] as const]
      )
    );
    const loaded = (laterTrashIds?: string[]) => {
      const records = [...values].map(([recordId, value]) => ({ recordId, value }));
      return loadedFieldTrashValues(half ? turnedRound(half, records) : records, laterTrashIds);
    };
    if (snapshot.recordValues !== FIELD_TRASH_RECORD_TABLE) return ok(loaded());

    const later = await this.laterFieldTrash(db, trashId, storedId, field);
    const laterTrashIds = later.map(({ id }) => id);
    const source: IFieldTrashRecordValuesSource = {
      trashIds: [trashId, ...laterTrashIds],
      outdated: later.flatMap(({ id, isOutdated }) => (isOutdated ? [id] : [])),
      fieldId: storedId,
      isDate: isDateField(field),
      isLink: field?.type === FieldType.Link,
    };
    const copies = db.withTables<IFieldTrashRecordDb>();
    let read: FieldTrashRecordValues;
    // The links in one cell of the other half can be from anywhere in the column.
    if (half || values.size) {
      for (const { recordId, value } of await readFieldTrashRecordValues(copies, source)) {
        if (value == null) values.delete(recordId);
        else values.set(recordId, value);
      }
      read = loaded(laterTrashIds);
    } else {
      read = {
        hasValues: await hasFieldTrashRecordValues(copies, source),
        pages: (transactionContext) =>
          this.fieldTrashValuePages(transactionContext, row.table_id, trashId, source),
        laterTrashIds,
      };
    }
    // A row that went in between took them along: that is not a column without values.
    const stillThere = await this.checkFieldTrashRecordValues(context, row.table_id, trashId);
    return stillThere.map(() => read);
  }

  private async *fieldTrashValuePages(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    source: IFieldTrashRecordValuesSource
  ): AsyncGenerator<Result<UndoRedoFieldRecordValue[], DomainError>> {
    const pages = readFieldTrashRecordValuePages(
      resolvePostgresDbOrTx(this.db, context, 'data').withTables<IFieldTrashRecordDb>(),
      source,
      FIELD_TRASH_VALUES_PAGE_SIZE
    );
    for await (const page of pages) yield ok(page);
    // As above: the row can also go after that.
    const stillThere = await this.checkFieldTrashRecordValues(context, tableId, trashId);
    if (stillThere.isErr()) yield err(stillThere.error);
  }

  /**
   * The entries of later deletes that copied values of the field which go over those of this one,
   * the last one last. The copies tell the order: an entry that leaves the trash gets that as its
   * time. An outdated one is back, or deleted again as a whole: what the field has or had since
   * replaces it, and a cell that was emptied then stays empty.
   */
  private async laterFieldTrash(
    db: Kysely<ITableTrashDataDb>,
    trashId: string,
    fieldId: string,
    field: IStoredField | undefined
  ): Promise<Array<{ id: string; isOutdated: boolean }>> {
    const markIn = (key: string) =>
      sql<unknown>`${sql.ref('later.snapshot')}::json -> ${sql.lit(key)} -> ${fieldId}`;
    const rows = await db
      .withTables<IFieldTrashRecordDb>()
      .selectFrom('table_trash as own')
      .innerJoin('table_trash as later', 'later.table_id', 'own.table_id')
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom(FIELD_TRASH_RECORD_TABLE)
            .whereRef('trash_id', '=', 'later.id')
            .select('created_time')
            .limit(1)
            .as('copy'),
        (join) => join.onTrue()
      )
      .leftJoin('table_trash as again', (join) =>
        join.on('again.id', '=', lastOf(markIn(FIELD_TRASH_DELETED_AGAIN_KEY)))
      )
      .where('own.id', '=', trashId)
      .where('later.resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .where('copy.created_time', '>', (eb) =>
        eb.fn.coalesce(
          eb
            .selectFrom(FIELD_TRASH_RECORD_TABLE)
            .whereRef('trash_id', '=', 'own.id')
            .select('created_time')
            .limit(1),
          'own.created_time'
        )
      )
      .orderBy('copy.created_time')
      .select([
        'later.id',
        'again.id as againIn',
        markIn(FIELD_TRASH_RESTORED_KEY).as('restored'),
        sql<unknown>`${sql.ref('later.snapshot')}::json -> 'fields'`.as('fields'),
      ])
      .execute();
    return rows.flatMap(({ id, againIn, restored, fields }) => {
      const deletedAgain = findStoredField(fields, fieldId);
      return field && deletedAgain && takesValuesOf(field, deletedAgain)
        ? [{ id, isOutdated: againIn !== null || restored !== null }]
        : [];
    });
  }

  async getFieldTrashLaterDeletes(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashLaterDelete>, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    const own = await db
      .selectFrom('table_trash')
      .select([
        fieldDefinitions.as('fields'),
        sql<Record<string, string[]> | null>`
          snapshot::json -> ${sql.lit(FIELD_TRASH_DELETED_AGAIN_KEY)}`.as('deletedAgainIn'),
      ])
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .executeTakeFirst();
    const deletedAgain = Object.entries(own?.deletedAgainIn ?? {}).flatMap(([fieldId, ids]) => {
      const last = ids.at(-1);
      return last ? [[fieldId, last] as const] : [];
    });
    if (!deletedAgain.length) return ok(new Map());

    // That of a delete of the other half of a link can be one of another table.
    const rows = await db
      .selectFrom('table_trash')
      .select(['id', fieldDefinitions.as('fields')])
      .where('id', 'in', [...new Set(deletedAgain.map(([, id]) => id))])
      // One that is held only as the mark of a redo has the fields without their values.
      .where((eb) =>
        eb.or([
          eb('resource_type', '=', ResourceType.Field),
          eb('resource_type', '=', FIELD_TRASH_UNDO_TYPE).and(
            sql<string>`snapshot::json ->> ${sql.lit(FIELD_TRASH_UNDO_READS_KEY)}`,
            '=',
            'true'
          ),
        ])
      )
      .execute();
    const fieldsById = new Map(rows.map(({ id, fields }) => [id, fields]));
    return ok(
      new Map(
        deletedAgain.flatMap(([fieldId, id]) => {
          const field = findStoredField(own?.fields, fieldId);
          if (!field) return [];
          const later = fieldsById.has(id)
            ? { trashId: id, field: asLastFound(field, fieldsById.get(id)) }
            : {};
          return [[fieldId, later] as const];
        })
      )
    );
  }

  async getFieldTrashRestoredFields(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<ReadonlyMap<string, FieldTrashRestored>, DomainError>> {
    // Not the whole snapshot: a row written with the values inline holds whole columns.
    const row = await resolvePostgresDbOrTx(this.db, context, 'data')
      .selectFrom('table_trash')
      .select(
        sql<Record<string, FieldTrashRestored> | null>`
          snapshot::json -> ${sql.lit(FIELD_TRASH_RESTORED_KEY)}`.as('restored')
      )
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .executeTakeFirst();
    return row ? ok(new Map(Object.entries(row.restored ?? {}))) : err(fieldTrashValuesMissing());
  }

  async markFieldTrashFieldRestored(
    context: IExecutionContext,
    tableId: string,
    trashId: string,
    fieldId: string,
    step: FieldTrashRestoreStep,
    laterTrashIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    const own = await db
      .updateTable('table_trash')
      .set({
        snapshot: withMarks({
          restored: sql`${restoredFields} || jsonb_build_object(${fieldId}::text, ${step}::text)`,
        }),
      })
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .returning(fieldDefinitions.as('fields'))
      .executeTakeFirst();
    const field = findStoredField(own?.fields, fieldId);
    if (field) {
      await this.markBack(db, tableId, [field], {
        trashIds: [trashId, ...laterTrashIds],
        half: 'named',
        isUndone: !laterTrashIds.length,
      });
    }
    return ok(undefined);
  }

  /**
   * These fields are back, with the last values there are of them, from the entries `trashIds`:
   * noted in those and in the ones of earlier deletes that point to one of them. The other half of
   * a link came back with it: for those that point here as `half` says. An entry of `trashIds` that
   * has it as well still knows more of it. `isUndone`: the undo of the delete of the only one did
   * that, from there alone. Those that did not have the field back yet no longer point to it.
   */
  private async markBack(
    db: Kysely<ITableTrashDataDb>,
    tableId: string,
    fields: ReadonlyArray<IStoredField>,
    {
      trashIds,
      half,
      isUndone,
    }: {
      readonly trashIds: ReadonlyArray<string>;
      readonly half: 'cells' | 'named';
      readonly isUndone?: boolean;
    }
  ) {
    if (!fields.length) return;
    const halves = fields.flatMap((field) => otherHalfOf(field) ?? []);
    const stepsWith = (step: FieldTrashRestored) => {
      const steps = {
        ...Object.fromEntries(halves.map(({ fieldId }) => [fieldId, step])),
        ...Object.fromEntries(fields.map(({ id }) => [id, 'elsewhere'])),
      } satisfies Record<string, FieldTrashRestored>;
      return sql`${JSON.stringify(steps)}::jsonb`;
    };
    const all = stepsWith('cells');
    const isOneOf = (id: RawBuilder<unknown>) =>
      sql<boolean>`${id} = ANY(${[...trashIds]}::text[])`;
    const isFrom = isOneOf(sql.ref('id'));
    // Those of the fields that an entry has in one of them.
    const isPointed = sql`${isOneOf(lastOf(sql.ref('again.value')))} AND ${all} ? again.key`;
    const pointed = sql`(SELECT jsonb_object_agg(again.key, ${stepsWith(half)} -> again.key)
      FROM jsonb_each(${deletedAgainIn}) AS again WHERE ${isPointed})`;
    const withoutUndone = sql`${deletedAgainIn} || coalesce((
      SELECT jsonb_object_agg(again.key, again.value - (-1))
      FROM jsonb_each(${deletedAgainIn}) AS again
      WHERE ${isPointed} AND NOT ${restoredFields} ? again.key), '{}'::jsonb)`;
    await db
      .updateTable('table_trash')
      .set({
        snapshot: withMarks({
          restored: sql`CASE WHEN ${isFrom} THEN ${all} ELSE ${pointed} END || ${restoredFields}`,
          ...(isUndone ? { deletedAgain: withoutUndone } : {}),
        }),
      })
      .where('table_id', 'in', tablesOf(tableId, fields))
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .where(sql<boolean>`(${isFrom} OR ${whereMarked(sql<boolean>`${pointed} IS NOT NULL`)})`)
      .execute();
  }

  /**
   * A restore takes the entry out of the trash. The undo entry of the delete still points at
   * it, and undoing the restore removes the field without a trash entry: for as long as that
   * undo entry can live this row is the only copy of the values, so it is held, not deleted.
   */
  async deleteFieldTrashIfCurrent(
    context: IExecutionContext,
    identity: FieldTrashIdentity,
    restoredFieldIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    const { tableId, trashId, generation } = identity;
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    await db
      .deleteFrom('table_trash')
      .where('table_id', '=', tableId)
      .where('resource_type', '=', FIELD_TRASH_UNDO_TYPE)
      .where(heldFieldTrashExpired(this.undoHoldSeconds))
      .execute();
    // It can have been emptied from the trash since the restore read it.
    const held = await this.hold(
      db,
      tableId,
      trashId,
      sql<boolean>`(resource_type = ${ResourceType.Field} AND ${fieldTrashGeneration} = ${generation}
        OR resource_type = ${FIELD_TRASH_UNDO_TYPE}
          AND snapshot::json ->> ${sql.lit(FIELD_TRASH_EMPTIED_KEY)} = ${generation})`
    );
    // A redo may have recreated the row under the same id since the restore read it. Only
    // consume the generation the restore actually read; a held row no longer matches.
    const consumed = await db
      .deleteFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', '=', ResourceType.Field)
      .where(fieldTrashGeneration, '=', generation)
      .returning(fieldDefinitions.as('fields'))
      .executeTakeFirst();
    const restored = storedFields((held ?? consumed)?.fields).filter(({ id }) =>
      restoredFieldIds.includes(id)
    );
    await this.markBack(db, tableId, restored, { trashIds: [trashId], half: 'cells' });
    return ok(undefined);
  }

  /**
   * Takes an entry whose fields are back out of the trash, for the undos that may still read it.
   * None when there are none, or it is not as in `isIt`.
   */
  private async hold(
    db: Kysely<ITableTrashDataDb>,
    tableId: string,
    trashId: string,
    isIt: RawBuilder<boolean>
  ) {
    const held = await db
      .updateTable('table_trash')
      .set({
        resource_type: FIELD_TRASH_UNDO_TYPE,
        created_time: sql<Date>`now()`,
        // The fields are back: a redo that had deleted them is no longer done.
        snapshot: withMarks({ restored: restoredFields, without: ['replayOperationId'] }),
      })
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where(isIt)
      .where(this.mayBeRead())
      .returning([
        fieldDefinitions.as('fields'),
        sql<number>`ceil(${heldFieldTrashSeconds(this.undoHoldSeconds)})::int`.as('holdSeconds'),
      ])
      .executeTakeFirst();
    if (held) this.onHeld?.(tableId, held.holdSeconds);
    return held;
  }

  /** An undo reads the values from the entry, and there may still be one. */
  private mayBeRead() {
    return sql<boolean>`(snapshot::json ->> ${sql.lit(FIELD_TRASH_UNDO_READS_KEY)} = 'true'
      AND ${fieldTrashMayHaveUndo(this.undoHoldSeconds)})`;
  }

  /** For how many seconds an undo may read one of the entries like this; none when there are none. */
  private async longestHold(
    db: Kysely<ITableTrashDataDb>,
    tableIds: ReadonlyArray<string>,
    isLike: RawBuilder<boolean>
  ) {
    const read = await db
      .selectFrom('table_trash')
      .select(
        sql<number | null>`max(${heldFieldTrashSeconds(this.undoHoldSeconds)})`.as('holdSeconds')
      )
      .where('table_id', 'in', tableIds)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .where(
        whereMarked(sql<boolean>`(${this.mayBeRead()} AND ${isLike})`, [
          FIELD_TRASH_RESTORED_START,
          FIELD_TRASH_UNDO_READS_START,
        ])
      )
      .executeTakeFirst();
    return read?.holdSeconds ?? undefined;
  }

  async noteDeletedFields(
    context: IExecutionContext,
    fields: ReadonlyArray<{ readonly tableId: string; readonly fieldId: string }>,
    trashId?: string
  ): Promise<Result<number | undefined, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    const fieldIds = fields.map(({ fieldId }) => fieldId);
    const tableIds = [...new Set(fields.map(({ tableId }) => tableId))];
    await db
      .updateTable('table_trash')
      .set({
        snapshot: withMarks({
          restored: sql`${restoredFields} - ${fieldIds}::text[]`,
          ...(trashId
            ? {
                deletedAgain: sql`${deletedAgainIn} || (
                  SELECT jsonb_object_agg(field_id,
                    (coalesce(${deletedAgainIn} -> field_id, '[]'::jsonb) - ${trashId}::text)
                      || to_jsonb(${trashId}::text))
                  FROM unnest(${fieldIds}::text[]) AS field_id
                  WHERE ${restoredFields} ? field_id)`,
              }
            : {}),
        }),
      })
      .where('table_id', 'in', tableIds)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .where(whereMarked(sql<boolean>`${restoredFields} ?| ${fieldIds}::text[]`))
      .execute();
    if (!trashId) return ok(undefined);
    // Not only those that point to it now: an undo that failed before it brought the values of a
    // field back takes the ones written since from there.
    return ok(
      await this.longestHold(
        db,
        tableIds,
        sql<boolean>`id <> ${trashId} AND
          jsonb_path_query_array((${fieldDefinitions})::jsonb, '$[*].id') ?| ${fieldIds}::text[]`
      )
    );
  }

  /**
   * The entry in the trash, or the one held for the undo. It stays for the undos of earlier deletes
   * that still point to it: something else had brought a field back before, so what was in it last
   * is here if it goes without an entry of its own.
   */
  async deleteFieldTrash(
    context: IExecutionContext,
    tableId: string,
    trashId: string
  ): Promise<Result<void, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    const consumed = await db
      .selectFrom('table_trash')
      .select(fieldDefinitions.as('fields'))
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .executeTakeFirst();
    if (!consumed) return ok(undefined);
    const fields = storedFields(consumed.fields);
    const isPointedTo = () =>
      this.longestHold(
        db,
        tablesOf(tableId, fields),
        sql<boolean>`EXISTS (SELECT FROM jsonb_each(${deletedAgainIn}) AS again
          WHERE again.value ? ${trashId})`
      );
    if (await isPointedTo()) {
      await this.markBack(db, tableId, fields, {
        trashIds: [trashId],
        half: 'named',
        isUndone: true,
      });
      const isHeld =
        (await isPointedTo()) && (await this.hold(db, tableId, trashId, sql<boolean>`true`));
      if (isHeld) return ok(undefined);
    }
    await db
      .deleteFrom('table_trash')
      .where('id', '=', trashId)
      .where('table_id', '=', tableId)
      .where('resource_type', 'in', UNDO_FIELD_TRASH_TYPES)
      .execute();
    return ok(undefined);
  }
}

// Each stream batch must commit its snapshots together with the DELETE and table_trash index.
@SameTxProjectionHandler(RecordsDeleted, { id: 'record.trash.snapshot' })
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
    private readonly v2ContainerService: V2ContainerService,
    private readonly fieldTrashUndoCleanup: FieldTrashUndoCleanupService,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig
  ) {}

  registerProjections(container: DependencyContainer): void {
    this.logger.log('Registering V2 trash projections');
    const undoHoldSeconds = fieldTrashUndoHoldSeconds(this.thresholdConfig.undoExpirationTime);
    container.registerInstance(
      v2CoreTokens.fieldTrashRepository,
      new V2FieldTrashRepository(
        container.resolve<Kysely<ITableTrashDataDb>>(v2DataDbTokens.db),
        container.resolve<Kysely<V1TeableDatabase>>(v2MetaDbTokens.db),
        undoHoldSeconds,
        (tableId, holdSeconds) => this.fieldTrashUndoCleanup.schedule(tableId, holdSeconds)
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
