import { CellValueType, DbFieldType, FieldType, getDefaultFormatting } from '@teable/core';
import { DateTimeFormatting, NumberFormatting } from '@teable/v2-core';

/** The field types a copy keeps a field's values in once it stops computing them. */
export const DUPLICATE_SNAPSHOT_FIELD_TYPES: ReadonlySet<string> = new Set([
  FieldType.SingleLineText,
  FieldType.Number,
  FieldType.Date,
]);

/** The field a copy keeps any value in that it does not keep as a number or a date. */
export const DUPLICATE_TEXT_SNAPSHOT = {
  type: FieldType.SingleLineText,
  dbFieldType: DbFieldType.Text,
  cellValueType: CellValueType.String,
} as const;

type DuplicateSnapshotSource = {
  readonly dbFieldType?: string | null;
  readonly cellValueType?: string | null;
  readonly options?: unknown;
};

/**
 * The field a copy keeps a field's values in once it stops computing them. A single number or
 * date keeps a field of its own kind on the same column type, so its values copy as they are and
 * the views that filter, sort or group on it still compare them as before. Any other value is
 * kept as text: a list (a JSON column), and a boolean too, as "true" or "false", since a checkbox
 * cannot be a primary field and its "is unchecked" also matches an empty cell, unlike a formula's
 * "is false". A formula takes either kind of formatting whatever its value, so a formatting that
 * does not fit the kept field gives way to the default one.
 */
export const toDuplicateSnapshotType = (field: DuplicateSnapshotSource) => {
  const formatting = (field.options as { formatting?: unknown } | null | undefined)?.formatting;
  const storedAs = (dbFieldType: DbFieldType, cellValueType: CellValueType) =>
    field.dbFieldType === dbFieldType && field.cellValueType === cellValueType;
  if (storedAs(DbFieldType.Real, CellValueType.Number)) {
    const fits = formatting != null && NumberFormatting.create(formatting).isOk();
    return {
      type: FieldType.Number,
      dbFieldType: DbFieldType.Real,
      cellValueType: CellValueType.Number,
      options: { formatting: fits ? formatting : getDefaultFormatting(CellValueType.Number) },
    };
  }
  if (storedAs(DbFieldType.DateTime, CellValueType.DateTime)) {
    const fits = formatting != null && DateTimeFormatting.rehydrate(formatting).isOk();
    return {
      type: FieldType.Date,
      dbFieldType: DbFieldType.DateTime,
      cellValueType: CellValueType.DateTime,
      options: { formatting: fits ? formatting : getDefaultFormatting(CellValueType.DateTime) },
    };
  }
  return DUPLICATE_TEXT_SNAPSHOT;
};

/** The column type Teable creates for a number or a date, the one a kept value copies from. */
const SNAPSHOT_COLUMN_TYPES: Readonly<Record<string, string>> = {
  [FieldType.Number]: 'double precision',
  [FieldType.Date]: 'timestamp with time zone',
};

/**
 * Whether a copy can keep a field as the number or date its settings give. The copy reads the
 * value from the field's column as it is, and a field an older version computed can keep its
 * values in a column of another type, such as jsonb, which a number or date column does not take.
 * Such a field is kept as text, as any other value is.
 */
export const columnHoldsSnapshotType = (snapshotType: string, columnType: string) =>
  SNAPSHOT_COLUMN_TYPES[snapshotType] === undefined ||
  SNAPSHOT_COLUMN_TYPES[snapshotType] === columnType;

/**
 * The type of each column in $2 on the table of the same position in $1 (quoted `schema.table`
 * names), for the columns that exist.
 */
export const columnTypesSql = `
  SELECT c.table_name AS "tableName", c.column_name AS "columnName",
    a.atttypid::regtype::text AS "type"
  FROM unnest($1::text[], $2::text[]) AS c(table_name, column_name)
  JOIN pg_attribute a ON a.attrelid = to_regclass(c.table_name)
    AND a.attname = c.column_name
    AND NOT a.attisdropped`;
