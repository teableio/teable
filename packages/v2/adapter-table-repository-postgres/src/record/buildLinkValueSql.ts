import { FieldType, type Field } from '@teable/v2-core';
import { extractJsonScalarText, formatFieldValueAsStringSql } from '@teable/v2-formula-sql-pg';
import { sql, type RawBuilder } from 'kysely';
import { currencyLinkTitle } from './currencyLinkTitle';

const buildLinkTitleSql = (field: Field, tableAlias: string, columnName: string) => {
  if (field.computed().toBoolean() && field.hasError().isError()) return sql`NULL::text`;
  const columnRef = sql.id(tableAlias, columnName);
  const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
  const qualifiedRef = `${quote(tableAlias)}.${quote(columnName)}`;
  const isMultiple = field
    .isMultipleCellValue()
    .map((multiplicity) => multiplicity.isMultiple())
    .unwrapOr(false);

  if (isMultiple) {
    const columnJson = sql`to_jsonb(${columnRef})`;
    const normalizedColumnJson = sql`(CASE
      WHEN ${columnRef} IS NULL THEN '[]'::jsonb
      WHEN jsonb_typeof(${columnJson}) = 'array' THEN ${columnJson}
      WHEN jsonb_typeof(${columnJson}) = 'null' THEN '[]'::jsonb
      ELSE jsonb_build_array(${columnJson})
    END)`;
    const formattedElemSql = formatFieldValueAsStringSql(
      field,
      `elem #>> '{}'`,
      undefined,
      undefined,
      { normalizeJsonScalar: false }
    );
    // Match v1's formatStringArray and retain the stored value order.
    return sql`(
      SELECT string_agg(
        CASE
          WHEN jsonb_typeof(elem) = 'object' THEN COALESCE(elem->>'title', elem->>'name', elem #>> '{}')
          ELSE ${formattedElemSql ? sql.raw(formattedElemSql) : sql`elem #>> '{}'`}
        END,
        ', '
        ORDER BY ord
      )
      FROM jsonb_array_elements(${normalizedColumnJson}) WITH ORDINALITY AS t(elem, ord)
    )`;
  }

  const currencyTitle = currencyLinkTitle(field, columnRef);
  if (currencyTitle) return currencyTitle;

  const formattedSql = formatFieldValueAsStringSql(field, qualifiedRef, undefined, undefined, {
    normalizeJsonScalar:
      field.type().equals(FieldType.formula()) ||
      field.type().equals(FieldType.conditionalRollup()),
  });
  if (formattedSql) return sql.raw(formattedSql);

  return field
    .dbFieldType()
    .map((type) => type.isJson())
    .unwrapOr(false)
    ? sql.raw(extractJsonScalarText(qualifiedRef))
    : sql`(${columnRef})::text`;
};

export const buildLinkValueSql = (
  titleField: Field,
  tableAlias: string,
  columnName: string
): RawBuilder<unknown> => {
  const title = buildLinkTitleSql(titleField, tableAlias, columnName);
  return sql`jsonb_strip_nulls(jsonb_build_object('id', ${sql.ref(`${tableAlias}.__id`)}, 'title', ${title}))`;
};
