import type { Result } from 'neverthrow';
import { ok } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { FieldId } from '../../domain/table/fields/FieldId';
import { hasFieldSelectOptionChanges } from '../../domain/table/fields/filter-sync';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { getValidRecordAggregationFunctions } from '../../domain/table/methods/createRecordAggregation';
import {
  getFieldConditionKinds,
  isSameFieldConditionKind,
} from '../../domain/table/records/specs/FieldConditionSpecBuilder';
import { TableUpdateFieldTypeSpec } from '../../domain/table/specs/TableUpdateFieldTypeSpec';
import type { Table } from '../../domain/table/Table';
import type { ViewColumnMetaEntry } from '../../domain/table/views/ViewColumnMeta';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';
import type { UndoRedoFieldSnapshot, UndoRedoFieldViewSnapshot } from '../../ports/UndoRedoStore';
import { canEvaluateRecordFilterCondition } from '../../queries/canEvaluateRecordFilterCondition';
import {
  isRecordFilterFieldReferenceValue,
  type RecordFilterCondition,
} from '../../queries/RecordFilterDto';
import { withoutUnsupportedSortCollations } from './buildUnsupportedViewSortCollationCleanup';

/**
 * The fields a replay brings back to what its snapshot knows them as: its own, the other half of a
 * link within the table, and when it changed a field, the ones computed from it that changed too.
 */
const fieldIdsBack = (before: Table, after: Table, fieldId: FieldId): ReadonlySet<string> => {
  const back = new Set([fieldId.toString()]);
  const field = after.getFields().find((candidate) => candidate.id().equals(fieldId));
  if (field instanceof LinkField && field.foreignTableId().equals(after.id())) {
    const otherHalf = field.symmetricFieldId();
    if (otherHalf) back.add(otherHalf.toString());
  }

  const previousFields = new Map(before.getFields().map((each) => [each.id().toString(), each]));
  if (!previousFields.has(fieldId.toString())) return back;
  for (const candidate of after.getFields()) {
    const id = candidate.id().toString();
    const previous = previousFields.get(id);
    if (!previous || back.has(id)) continue;
    // The changes that take conditions on a field out of the views.
    const change = TableUpdateFieldTypeSpec.create(previous, candidate);
    if (change.isTypeConversion() || hasFieldSelectOptionChanges(candidate, [change])) back.add(id);
  }
  return back;
};

/**
 * Whether a field was there at another moment and took the same conditions as now. For one in a
 * comparison between fields, whether its dates have a time has to be the same too.
 */
type IsSameField = (fieldId: string, isInComparison?: boolean) => boolean;

/** What tells which saved view settings still fit the fields, by the ids of those. */
export type FieldsAfterReplay = {
  readonly back: ReadonlySet<string>;
  /** The replay created the field: what the views say about it are the defaults of a new one. */
  readonly isCreated: boolean;
  /** The replay left the field as it was: a view that names it does so since it is back. */
  readonly isKept?: boolean;
  /** Compared with before the replay. */
  readonly isUnchanged: IsSameField;
  /**
   * Compared with when the view queries were saved. A formula brought back as it was reads another
   * type once another window has converted the field it is computed from. Entries from before the
   * kinds were kept do not say.
   */
  readonly isAsSaved?: IsSameField;
};

export const fieldsAfterReplay = (
  before: Table,
  after: Table,
  fieldId: FieldId,
  conditionKinds: UndoRedoFieldSnapshot['conditionKinds']
): FieldsAfterReplay => {
  const kinds = getFieldConditionKinds(after.getFields());
  const isSameAsIn =
    (others: Readonly<Record<string, string>>): IsSameField =>
    (id, isInComparison = false) => {
      const kind = kinds[id];
      return kind !== undefined && isSameFieldConditionKind(kind, others[id], isInComparison);
    };
  return {
    back: fieldIdsBack(before, after, fieldId),
    isCreated: !before.getFields().some((field) => field.id().equals(fieldId)),
    isUnchanged: isSameAsIn(getFieldConditionKinds(before.getFields())),
    ...(conditionKinds ? { isAsSaved: isSameAsIn(conditionKinds) } : {}),
  };
};

const isComparison = ({ value }: RecordFilterCondition): boolean =>
  isRecordFilterFieldReferenceValue(value);

/**
 * The fields that take other conditions than when the query was saved, told by the conditions
 * themselves: a value does not fit its field any more, or nothing said about the field does. That
 * a comparison does not fit can be due to the other field.
 */
const fieldIdsNotFitting = (table: Table, saved: ViewQueryDefaults): ReadonlySet<string> => {
  const conditions = saved.conditions();
  const fitting = new Set(
    conditions.filter((condition) => canEvaluateRecordFilterCondition(table, condition))
  );
  const fieldIdsFitting = new Set([...fitting].map(({ fieldId }) => fieldId));
  return new Set(
    conditions
      .filter((condition) => !fitting.has(condition))
      .filter((condition) => !isComparison(condition) || !fieldIdsFitting.has(condition.fieldId))
      .map(({ fieldId }) => fieldId)
  );
};

/**
 * The query without the conditions the replay would leave broken: one it brings back, or one that
 * is on a field it changed or compares with it, when it cannot be evaluated on what the fields
 * are now. A condition that is as it was saved, on fields that are too, stays whatever it is.
 */
const withoutBrokenConditions = (
  table: Table,
  fields: FieldsAfterReplay,
  query: ViewQueryDefaults,
  saved?: ViewQueryDefaults
): Result<ViewQueryDefaults, DomainError> => {
  const savedConditions = new Set(saved?.conditions().map((each) => JSON.stringify(each)));
  return query.withoutConditions((condition) => {
    const { fieldId, value } = condition;
    const isOnSame = (isSame: IsSameField): boolean =>
      isRecordFilterFieldReferenceValue(value)
        ? isSame(fieldId, true) && isSame(value.fieldId, true)
        : isSame(fieldId);
    if (!fields.back.has(fieldId) && isOnSame(fields.isUnchanged)) return false;
    const isAsSaved =
      !!fields.isAsSaved &&
      isOnSame(fields.isAsSaved) &&
      savedConditions.has(JSON.stringify(condition));
    return !isAsSaved && !canEvaluateRecordFilterCondition(table, condition);
  });
};

/**
 * What a view shows after a replay: what it does now, with what the saved query says about the
 * fields that are back. A view another window made since has no snapshot, but its filter can
 * compare with what the replay changed.
 */
export const viewQueryAfterReplay = (
  table: Table,
  fields: FieldsAfterReplay,
  now: ViewQueryDefaults,
  snapshot: UndoRedoFieldViewSnapshot | undefined
): Result<ViewQueryDefaults, DomainError> => {
  if (!snapshot) return withoutBrokenConditions(table, fields, now);

  // A view that names a field the table does not have cannot be read. The saved query can name
  // one: deleted in another window, or about to come back after this one, when its own snapshot
  // puts its part back.
  const existing = new Set(table.getFields().map((field) => field.id().toString()));
  const isGone = (id: string) => !existing.has(id);
  const withoutGone = (query: ViewQueryDefaults) =>
    [...query.fieldIds()].some(isGone) ? query.withoutFields(isGone) : ok(query);
  return ViewQueryDefaults.create(snapshot.query ?? {})
    .andThen(withoutGone)
    .andThen((saved) => {
      const { back, isKept, isAsSaved } = fields;
      const named = isKept ? now.fieldIds() : undefined;
      const notFitting = isAsSaved ? undefined : fieldIdsNotFitting(table, saved);
      return withoutGone(now)
        .andThen((current) =>
          current.withSaved(
            saved,
            (id) => back.has(id) && !named?.has(id),
            (id) => isAsSaved?.(id) ?? !notFitting?.has(id)
          )
        )
        .andThen((query) => withoutBrokenConditions(table, fields, query, saved));
    })
    .andThen((query) => withoutUnsupportedSortCollations(table, query));
};

/**
 * The saved settings of a column, without a statistic its field does not have any more: a single
 * one of those fails the statistics of the whole view. The column keeps the one it has now.
 */
export const viewColumnMetaAfterReplay = (
  table: Table,
  { isAsSaved }: FieldsAfterReplay,
  fieldId: FieldId,
  columnMeta: ViewColumnMetaEntry
): ViewColumnMetaEntry => {
  const { statisticFunc, ...settings } = columnMeta;
  if (!statisticFunc || isAsSaved?.(fieldId.toString())) return columnMeta;
  const isSupported = table
    .getField((field) => field.id().equals(fieldId))
    .andThen(getValidRecordAggregationFunctions)
    .map((supported: ReadonlySet<string>) => supported.has(statisticFunc))
    .unwrapOr(true);
  return isSupported ? columnMeta : settings;
};
