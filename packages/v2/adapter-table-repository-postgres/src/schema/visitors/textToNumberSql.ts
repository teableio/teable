/**
 * Builds the PostgreSQL expression that converts a text column expression to
 * `double precision` (or `NULL` when the value cannot be parsed).
 *
 * Shared between `TextFieldConversionVisitor.visitNumberField` and conversion
 * preview nullification counting so both use identical semantics.
 */
export const buildTextToNumberSqlExpression = (col: string): string => {
  const text = `(${col})::text`;
  const strict = String.raw`${text} ~ '^-?[0-9]+(\.[0-9]+)?$'`;
  const formatted = String.raw`${text} ~ '^-?[0-9]{1,3}(,[0-9]{3})+(\.[0-9]+)?$'`;
  const currency = String.raw`${text} ~ '^-?\$([0-9]+|[0-9]{1,3}(,[0-9]{3})+)(\.[0-9]+)?$'`;
  const mixed = String.raw`${text} ~ '^[A-Za-z]+[0-9]+(\.[0-9]+)?$'`;
  const percent = String.raw`${text} ~ '^[0-9]+(\.[0-9]+)?%$'`;
  return String.raw`CASE WHEN ${strict} THEN ${col}::double precision WHEN ${formatted} THEN replace(${text}, ',', '')::double precision WHEN ${currency} THEN replace(replace(${text}, '$', ''), ',', '')::double precision WHEN ${mixed} THEN regexp_replace(${text}, '^[A-Za-z]+', '')::double precision WHEN ${percent} THEN regexp_replace(${text}, '%$', '')::double precision / 100 ELSE NULL END`;
};
