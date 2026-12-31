import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { hasCode, domainError, type DomainError } from '../../domain/shared/DomainError';
import { DbFieldName } from '../../domain/table/fields/DbFieldName';
import type { Field } from '../../domain/table/fields/Field';
import type { FieldId } from '../../domain/table/fields/FieldId';
import { findOtherEndOfLink } from '../../domain/table/fields/reciprocalLinks';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { RecordId } from '../../domain/table/records/RecordId';
import { getFieldConditionKinds } from '../../domain/table/records/specs/FieldConditionSpecBuilder';
import { LinkConditionSpec } from '../../domain/table/records/specs/LinkConditionSpec';
import { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import type { Table } from '../../domain/table/Table';
import {
  orderedViewColumns,
  type OrderedViewColumn,
  type ViewColumnMetaValue,
} from '../../domain/table/views/ViewColumnMeta';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import type {
  ITableFieldPersistenceDTO,
  ITableMapper,
  ITableViewPersistenceDTO,
} from '../../ports/mappers/TableMapper';
import type { ITableRecordQueryRepository } from '../../ports/TableRecordQueryRepository';
import type { TableRecordReadModel } from '../../ports/TableRecordReadModel';
import { v2CoreTokens } from '../../ports/tokens';
import { TraceSpan } from '../../ports/TraceSpan';
import type { UndoRedoFieldSnapshot } from '../../ports/UndoRedoStore';
import { tableFieldInputSchema } from '../../schemas/field';

type SnapshotRecordValues = NonNullable<UndoRedoFieldSnapshot['records']>;
type SnapshotRecordValue = SnapshotRecordValues[number];
type MutableSnapshotRecordValues = SnapshotRecordValue[];

type CaptureOptions = {
  includeRecords?: boolean;
  tablesBeforeDeletionById?: ReadonlyMap<string, Table>;
};

type SnapshotSource = {
  readonly field: Field;
  readonly fieldId: string;
  readonly snapshotField: UndoRedoFieldSnapshot['field'];
  readonly symmetricField?: UndoRedoFieldSnapshot['symmetricField'];
  readonly views: UndoRedoFieldSnapshot['views'];
  readonly conditionKinds?: UndoRedoFieldSnapshot['conditionKinds'];
};

const stripUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedDeep);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (nested === undefined) {
      continue;
    }
    result[key] = stripUndefinedDeep(nested);
  }
  return result;
};

// The persisted/realtime lookupOptions is enriched with derived data (relationship, and the
// parent link field's physical metadata: fkHostTableName/selfKeyName/foreignKeyName, baseId,
// filterByViewId, visibleFieldIds, isOneWay). The undo/redo snapshot must reduce it back to the
// canonical create-field input accepted by `lookupOptionsSchema` (.strict()), so we keep only the
// input keys rather than stripping a denylist that can drift as enrichment grows.
const LOOKUP_INPUT_OPTION_KEYS = [
  'isUnique',
  'linkFieldId',
  'foreignTableId',
  'lookupFieldId',
  'filter',
  'sort',
  'limit',
] as const;

const normalizeLookupOptions = (
  options: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  if (!options) {
    return undefined;
  }

  const result: Record<string, unknown> = {};
  for (const key of LOOKUP_INPUT_OPTION_KEYS) {
    if (options[key] !== undefined) {
      result[key] = options[key];
    }
  }
  return result;
};

const toFieldSnapshotInput = (
  field: Field,
  fieldDto: ITableFieldPersistenceDTO
): Result<UndoRedoFieldSnapshot['field'], DomainError> => {
  const fieldDbFieldNameResult = field.dbFieldName();
  const fieldDbFieldName = fieldDbFieldNameResult.isOk()
    ? fieldDbFieldNameResult.value.value()._unsafeUnwrap()
    : fieldDto.dbFieldName;
  const common = {
    id: fieldDto.id,
    name: fieldDto.name,
    ...(fieldDbFieldName ? { dbFieldName: fieldDbFieldName } : {}),
    ...(fieldDto.description !== undefined ? { description: fieldDto.description } : {}),
    ...(fieldDto.aiConfig !== undefined ? { aiConfig: fieldDto.aiConfig } : {}),
    ...(fieldDto.notNull !== undefined ? { notNull: fieldDto.notNull } : {}),
    ...(fieldDto.unique !== undefined ? { unique: fieldDto.unique } : {}),
  } satisfies Record<string, unknown>;

  const raw: Record<string, unknown> = (() => {
    // Before the types: a stored lookup has the type of the field it shows, a rollup included.
    if (fieldDto.isLookup === true && fieldDto.lookupOptions) {
      return {
        ...common,
        type: 'lookup',
        options: normalizeLookupOptions(fieldDto.lookupOptions as Record<string, unknown>),
        ...(fieldDto.options ? { innerOptions: fieldDto.options } : {}),
        ...(fieldDto.isMultipleCellValue !== undefined
          ? { isMultipleCellValue: fieldDto.isMultipleCellValue }
          : {}),
      };
    }

    if (fieldDto.type === 'rollup') {
      return {
        ...common,
        type: 'rollup',
        options: fieldDto.options,
        config: fieldDto.config,
        ...(fieldDto.cellValueType ? { cellValueType: fieldDto.cellValueType } : {}),
        ...(fieldDto.isMultipleCellValue !== undefined
          ? { isMultipleCellValue: fieldDto.isMultipleCellValue }
          : {}),
      };
    }

    if (fieldDto.type === 'conditionalRollup') {
      return {
        ...common,
        type: 'conditionalRollup',
        options: fieldDto.options,
        config: fieldDto.config,
        ...(fieldDto.cellValueType ? { cellValueType: fieldDto.cellValueType } : {}),
        ...(fieldDto.isMultipleCellValue !== undefined
          ? { isMultipleCellValue: fieldDto.isMultipleCellValue }
          : {}),
      };
    }

    if (fieldDto.type === 'conditionalLookup') {
      return {
        ...common,
        type: 'conditionalLookup',
        options: fieldDto.options,
        ...(fieldDto.innerOptions ? { innerOptions: fieldDto.innerOptions } : {}),
        ...(fieldDto.isMultipleCellValue !== undefined
          ? { isMultipleCellValue: fieldDto.isMultipleCellValue }
          : {}),
      };
    }

    return {
      ...common,
      type: fieldDto.type,
      ...(fieldDto.options ? { options: fieldDto.options } : {}),
    };
  })();

  const parsed = tableFieldInputSchema.safeParse(stripUndefinedDeep(raw));
  if (!parsed.success) {
    return err(
      domainError.validation({
        message: 'Invalid field undo/redo snapshot input',
        details: z.formatError(parsed.error),
      })
    );
  }

  if (!parsed.data.id) {
    return err(domainError.validation({ message: 'Field undo/redo snapshot requires field id' }));
  }

  return ok(parsed.data as UndoRedoFieldSnapshot['field']);
};

@injectable()
export class FieldUndoRedoSnapshotService {
  constructor(
    @inject(v2CoreTokens.tableMapper)
    private readonly tableMapper: ITableMapper,
    @inject(v2CoreTokens.tableRecordQueryRepository)
    private readonly tableRecordQueryRepository: ITableRecordQueryRepository
  ) {}

  @TraceSpan()
  async capture(
    context: IExecutionContext,
    table: Table,
    fieldId: FieldId,
    options?: CaptureOptions
  ): Promise<Result<UndoRedoFieldSnapshot, DomainError>> {
    const snapshotsResult = await this.captureMany(context, table, [fieldId], options);
    return snapshotsResult.map((snapshots) => snapshots[0]!);
  }

  @TraceSpan()
  async captureMany(
    context: IExecutionContext,
    table: Table,
    fieldIds: ReadonlyArray<FieldId>,
    options?: CaptureOptions
  ): Promise<Result<ReadonlyArray<UndoRedoFieldSnapshot>, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ReadonlyArray<UndoRedoFieldSnapshot>, DomainError>(async function* () {
      const tableDto = yield* service.tableMapper.toDTO(table);
      const orderedFieldIdsByViewId = yield* service.captureOrderedFieldIdsByView(table);
      const conditionKinds = tableDto.views.some((view) => view.query?.filter)
        ? getFieldConditionKinds(table.getFields())
        : undefined;

      const sources: SnapshotSource[] = [];
      const restoringLater = new Set<string>();
      const viewColumns = new Map<
        string,
        {
          columns: ViewColumnMetaValue;
          ordered: ReadonlyArray<OrderedViewColumn>;
        }
      >();
      // Undo replays targets in request order. Walk backwards so each anchor points to
      // a field that will already exist, even when adjacent links were deleted together.
      for (let index = fieldIds.length - 1; index >= 0; index--) {
        const source = {
          ...(yield* service.buildSnapshotSource(
            table,
            tableDto,
            orderedFieldIdsByViewId,
            fieldIds[index]!
          )),
          conditionKinds,
        };
        sources[index] = source;
        const link = source.field;
        if (!(link instanceof LinkField) || link.isOneWay() || !options?.tablesBeforeDeletionById) {
          continue;
        }
        const foreign = options.tablesBeforeDeletionById.get(link.foreignTableId().toString());
        const other = foreign && findOtherEndOfLink(link, table.id(), foreign);
        if (!foreign || !other) continue;

        const id = other.id().toString();
        const dbFieldName = other.dbFieldName().andThen((name) => name.value());
        const views = [];
        for (const view of foreign.views()) {
          const viewId = view.id().toString();
          let saved = viewColumns.get(viewId);
          if (!saved) {
            const columns = (yield* view.columnMeta()).toDto();
            saved = {
              columns,
              ordered: orderedViewColumns(foreign.getFields(), foreign.primaryFieldId(), columns),
            };
            viewColumns.set(viewId, saved);
          }
          let previousFieldId: string | undefined;
          let nextFieldId: string | undefined;
          let position = 0;
          let found = false;
          for (const column of saved.ordered) {
            if (restoringLater.has(column.id)) continue;
            if (found) {
              nextFieldId = column.id;
              break;
            }
            if (column.id === id) {
              found = true;
              continue;
            }
            previousFieldId = column.id;
            position++;
          }
          views.push({
            viewId,
            columnMeta: saved.columns[id] ?? null,
            previousFieldId,
            nextFieldId,
            position,
          });
        }
        restoringLater.add(id);
        sources[index] = {
          ...source,
          symmetricField: {
            id,
            name: other.name().toString(),
            ...(dbFieldName.isOk() ? { dbFieldName: dbFieldName.value } : {}),
            description: other.description(),
            views,
          },
        };
      }

      const recordsByFieldId =
        options?.includeRecords === false
          ? new Map<string, SnapshotRecordValues | undefined>()
          : yield* await service.captureRecordsForFields(
              context,
              table,
              sources.map((source) => source.field),
              options?.tablesBeforeDeletionById !== undefined
            );

      return ok(
        sources.map((source) => service.toSnapshot(source, recordsByFieldId.get(source.fieldId)))
      );
    });
  }

  private buildSnapshotSource(
    table: Table,
    tableDto: {
      fields: ReadonlyArray<ITableFieldPersistenceDTO>;
      views: ReadonlyArray<ITableViewPersistenceDTO>;
    },
    orderedFieldIdsByViewId: ReadonlyMap<string, ReadonlyArray<string>>,
    fieldId: FieldId
  ): Result<SnapshotSource, DomainError> {
    const field = table.getField((candidate) => candidate.id().equals(fieldId));
    if (field.isErr()) {
      return err(field.error);
    }

    const fieldIdText = fieldId.toString();
    const fieldDto = tableDto.fields.find((candidate) => candidate.id === fieldIdText);
    if (!fieldDto) {
      return err(domainError.notFound({ message: 'Field snapshot source not found' }));
    }

    return toFieldSnapshotInput(field.value, fieldDto).map((snapshotField) => ({
      field: field.value,
      fieldId: fieldIdText,
      snapshotField,
      views: tableDto.views.map((view) =>
        this.toViewSnapshot(
          view,
          fieldIdText,
          orderedFieldIdsByViewId.get(view.id) ??
            table.getFields().map((field) => field.id().toString())
        )
      ),
    }));
  }

  private toSnapshot(
    source: SnapshotSource,
    records: SnapshotRecordValues | undefined
  ): UndoRedoFieldSnapshot {
    return {
      field: source.snapshotField,
      ...(source.symmetricField ? { symmetricField: source.symmetricField } : {}),
      hasError: source.field.hasError().toBoolean(),
      views: source.views,
      ...(source.conditionKinds ? { conditionKinds: source.conditionKinds } : {}),
      ...(records ? { records } : {}),
    };
  }

  private toViewSnapshot(
    view: ITableViewPersistenceDTO,
    fieldId: string,
    orderedFieldIds: ReadonlyArray<string>
  ): UndoRedoFieldSnapshot['views'][number] {
    const columnMeta = view.columnMeta[fieldId] ?? null;
    return {
      viewId: view.id,
      columnMeta,
      query: view.query ?? {},
      orderedFieldIds,
    };
  }

  private captureOrderedFieldIdsByView(
    table: Table
  ): Result<ReadonlyMap<string, ReadonlyArray<string>>, DomainError> {
    const orderedFieldIdsByViewId = new Map<string, ReadonlyArray<string>>();
    const tableFieldIds = table.getFields().map((field, index) => ({
      fieldId: field.id().toString(),
      index,
    }));

    for (const view of table.views()) {
      const columnMetaResult = view.columnMeta();
      if (columnMetaResult.isErr()) {
        return err(columnMetaResult.error);
      }

      const columnMeta = columnMetaResult.value.toDto();
      const orderedFieldIds = [...tableFieldIds]
        .sort((left, right) => {
          const leftOrder = columnMeta[left.fieldId]?.order ?? Number.POSITIVE_INFINITY;
          const rightOrder = columnMeta[right.fieldId]?.order ?? Number.POSITIVE_INFINITY;
          if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
          }
          return left.index - right.index;
        })
        .map((entry) => entry.fieldId);

      orderedFieldIdsByViewId.set(view.id().toString(), orderedFieldIds);
    }

    return ok(orderedFieldIdsByViewId);
  }

  private ensureFieldDbFieldName(field: Field): void {
    if (field.dbFieldName().isOk()) {
      return;
    }

    const fallbackResult = DbFieldName.rehydrate(field.id().toString()).andThen((dbFieldName) =>
      field.setDbFieldName(dbFieldName)
    );
    if (fallbackResult.isErr()) {
      return;
    }
  }

  async captureMultipleLinks(
    context: IExecutionContext,
    table: Table,
    field: Field
  ): Promise<Result<SnapshotRecordValues, DomainError>> {
    const fieldId = field.id().toString();
    const records: MutableSnapshotRecordValues = [];
    const rows = this.tableRecordQueryRepository.findStream(
      context,
      table,
      LinkConditionSpec.create(field, 'isNotEmpty'),
      {
        mode: 'stored',
        projectionFieldIds: [field.id()],
        pagination: { cursor: undefined, limit: Number.MAX_SAFE_INTEGER },
      }
    );
    for await (const row of rows) {
      if (row.isErr()) return err(row.error);
      const value = row.value.fields[fieldId];
      if (Array.isArray(value) && value.length > 1) {
        records.push({ recordId: row.value.id, value });
      }
    }
    return ok(records);
  }

  async captureSurvivingLinks(
    context: IExecutionContext,
    table: Table,
    fieldId: FieldId,
    truncated: SnapshotRecordValues
  ): Promise<Result<SnapshotRecordValues, DomainError>> {
    const records: MutableSnapshotRecordValues = [];
    const batchSize = 500;
    for (let offset = 0; offset < truncated.length; offset += batchSize) {
      const ids: RecordId[] = [];
      const end = Math.min(offset + batchSize, truncated.length);
      for (let index = offset; index < end; index++) {
        const id = RecordId.forLookup(truncated[index]!.recordId);
        if (id.isErr()) return err(id.error);
        ids.push(id.value);
      }
      const rows = this.tableRecordQueryRepository.findStream(
        context,
        table,
        RecordByIdsSpec.create(ids),
        { mode: 'computed', projectionFieldIds: [fieldId] }
      );
      for await (const row of rows) {
        if (row.isErr()) return err(row.error);
        records.push(this.toRecordSnapshot(row.value, fieldId.toString()));
      }
    }
    return ok(records);
  }

  private async captureRecords(
    context: IExecutionContext,
    table: Table,
    field: Field,
    snapshotLinkOrders: boolean
  ): Promise<Result<NonNullable<UndoRedoFieldSnapshot['records']> | undefined, DomainError>> {
    if (field.computed().toBoolean()) {
      return ok(undefined);
    }

    this.ensureFieldDbFieldName(field);
    const fieldId = field.id().toString();
    const queryResult = await this.tableRecordQueryRepository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: [field.id()],
      valuesOnly: true,
      ...(snapshotLinkOrders ? { snapshotLinkOrders } : {}),
    });
    if (queryResult.isErr()) {
      if (this.isMissingColumnError(queryResult.error)) {
        return ok([]);
      }
      return err(queryResult.error);
    }

    return ok(queryResult.value.records.map((row) => this.toRecordSnapshot(row, fieldId)));
  }

  private async captureRecordsForFields(
    context: IExecutionContext,
    table: Table,
    fields: ReadonlyArray<Field>,
    snapshotLinkOrders: boolean
  ): Promise<Result<ReadonlyMap<string, SnapshotRecordValues | undefined>, DomainError>> {
    const recordsByFieldId = new Map<string, SnapshotRecordValues | undefined>();
    const storedFields = fields.filter((field) => !field.computed().toBoolean());

    for (const field of fields) {
      if (field.computed().toBoolean()) {
        recordsByFieldId.set(field.id().toString(), undefined);
      }
    }

    if (!storedFields.length) {
      return ok(recordsByFieldId);
    }

    for (const field of storedFields) {
      this.ensureFieldDbFieldName(field);
    }

    const queryResult = await this.tableRecordQueryRepository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: storedFields.map((field) => field.id()),
      valuesOnly: true,
      ...(snapshotLinkOrders ? { snapshotLinkOrders } : {}),
    });
    if (queryResult.isErr()) {
      if (!this.isMissingColumnError(queryResult.error)) {
        return err(queryResult.error);
      }

      if (storedFields.length === 1) {
        recordsByFieldId.set(storedFields[0]!.id().toString(), []);
        return ok(recordsByFieldId);
      }

      for (const field of storedFields) {
        const fieldRecordsResult = await this.captureRecords(
          context,
          table,
          field,
          snapshotLinkOrders
        );
        if (fieldRecordsResult.isErr()) {
          return err(fieldRecordsResult.error);
        }
        recordsByFieldId.set(field.id().toString(), fieldRecordsResult.value);
      }
      return ok(recordsByFieldId);
    }

    const storedFieldIds = storedFields.map((field) => field.id().toString());
    const mutableRecordsByFieldId = new Map<string, MutableSnapshotRecordValues>();
    for (const fieldId of storedFieldIds) {
      const records: MutableSnapshotRecordValues = [];
      mutableRecordsByFieldId.set(fieldId, records);
      recordsByFieldId.set(fieldId, records);
    }

    for (const row of queryResult.value.records) {
      for (const fieldId of storedFieldIds) {
        mutableRecordsByFieldId.get(fieldId)!.push(this.toRecordSnapshot(row, fieldId));
      }
    }

    return ok(recordsByFieldId);
  }

  private toRecordSnapshot(
    row: TableRecordReadModel,
    fieldId: string
  ): NonNullable<UndoRedoFieldSnapshot['records']>[number] {
    return {
      recordId: row.id,
      value: Object.hasOwn(row.fields, fieldId) ? row.fields[fieldId] : null,
    };
  }

  private isMissingColumnError(error: DomainError): boolean {
    if (hasCode(error, 'db.undefined_column')) {
      return true;
    }

    return error.details?.pgCode === '42703';
  }
}
