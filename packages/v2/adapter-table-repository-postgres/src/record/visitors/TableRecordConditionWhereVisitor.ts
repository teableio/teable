import * as core from '@teable/v2-core';
import type { DomainError } from '@teable/v2-core';
import type { IPgTypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import dayjs, { type Dayjs, type ManipulateType } from 'dayjs';
import timezone from 'dayjs/plugin/timezone.js';
import updateLocale from 'dayjs/plugin/updateLocale.js';
import utc from 'dayjs/plugin/utc.js';
import { sql, type RawBuilder } from 'kysely';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';
import { match } from 'ts-pattern';
import { buildStoredFieldValueExpression } from '../query-builder/stored/storedFieldValueExpression';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(updateLocale);

type Primitive = string | number | boolean;

type ListOperatorKind = 'any' | 'none' | 'all' | 'exact' | 'notExact';

type ComparisonOperator = '>' | '>=' | '<' | '<=';

export type RecordConditionWhere = RawBuilder<unknown>;

type ResolvedConditionColumn = {
  readonly name: string;
  readonly reference: RecordConditionWhere;
};

type PrimitiveOperand =
  | { kind: 'literal'; value: Primitive }
  | { kind: 'field'; column: string; reference: RecordConditionWhere };

const jsonSpecResult = core.Field.specs().isJson().build();

const fieldIsJson = (field: core.Field): boolean => {
  if (jsonSpecResult.isErr()) return false;
  return jsonSpecResult.value.isSatisfiedBy(field);
};

const fieldIsUserOrLink = (field: core.Field): boolean => {
  const type = field.type().toString();
  return type === 'user' || type === 'createdBy' || type === 'lastModifiedBy' || type === 'link';
};

const fieldIsLink = (field: core.Field): boolean => field.type().toString() === 'link';

const fieldIsLookup = (field: core.Field): boolean => field.type().toString() === 'lookup';

const fieldIsConditionalLookup = (field: core.Field): boolean =>
  field.type().toString() === 'conditionalLookup';

const resolveLookupInnerField = (field: core.Field): core.Field | undefined => {
  if (fieldIsLookup(field)) {
    const result = (field as core.LookupField).innerField();
    return result.isOk() ? result.value : undefined;
  }
  if (fieldIsConditionalLookup(field)) {
    const result = (field as core.ConditionalLookupField).innerField();
    return result.isOk() ? result.value : undefined;
  }
  return undefined;
};

const resolveEffectiveLookupField = (field: core.Field): core.Field => {
  const innerField = resolveLookupInnerField(field);
  return innerField ? resolveEffectiveLookupField(innerField) : field;
};

const fieldIsLookupWithUserOrLinkInner = (field: core.Field): boolean => {
  const effectiveField = resolveEffectiveLookupField(field);
  return effectiveField !== field && fieldIsUserOrLink(effectiveField);
};

const fieldHasLinkDisplayValue = (field: core.Field): boolean =>
  fieldIsLink(resolveEffectiveLookupField(field));

/**
 * A lookup persisted in a numeric column holds one value per row. Comparing the
 * bare column keeps equality sargable, so a (lookup, row-order) btree can answer
 * filtered pagination without scanning the table.
 */
const isScalarNumericLookup = (field: core.Field): boolean => {
  if (!fieldIsLookup(field) && !fieldIsConditionalLookup(field)) return false;
  const dbFieldType = field.dbFieldType().andThen((type) => type.value());
  if (dbFieldType.isErr()) return false;
  const type = dbFieldType.value.trim().toUpperCase();
  return type === 'REAL' || type === 'INTEGER';
};

/**
 * Only canonical numeric spellings switch to a bare comparison. Values such as
 * "042" or "1e3" keep the legacy text comparison so results do not change.
 */
const toCanonicalNumericLiteral = (value: Primitive): number | undefined => {
  const numeric = coerceNumericLiteral(value);
  if (numeric.isErr()) return undefined;
  return String(numeric.value) === String(value).trim() ? numeric.value : undefined;
};

// Lookup filters retain array semantics even when persisted as a scalar.
const isArrayLikeOutputField = (field: core.Field, isMultiple: boolean): boolean => {
  return isMultiple || fieldIsLookup(field) || fieldIsConditionalLookup(field);
};

const normalizeToJsonArray = (columnRef: RecordConditionWhere): RecordConditionWhere => {
  return sql`CASE
    WHEN jsonb_typeof(to_jsonb(${columnRef})) = 'array' THEN to_jsonb(${columnRef})
    WHEN to_jsonb(${columnRef}) IS NULL THEN '[]'::jsonb
    ELSE jsonb_build_array(to_jsonb(${columnRef}))
  END`;
};

const escapePostgresRegex = (input: string): string => {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const escapeJsonbRegex = (input: string): string => {
  return input.replace(/[.*+?^${}()|[\]\\"]/g, (match) => {
    if (match === '\\') return '\\\\\\\\';
    if (match === '"') return '\\"';
    return '\\\\' + match;
  });
};

const escapeLikeWildcards = (input: string): string => {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
};

const primitiveLiteralToText = (value: Primitive): string => {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
};

const buildUserLinkIdArray = (
  columnRef: RecordConditionWhere,
  isMultiple: boolean
): RecordConditionWhere => {
  const path = isMultiple ? sql.raw("'$[*].id'") : sql.raw("'$.id'");
  const sourceJson = isMultiple
    ? normalizeToJsonArray(columnRef)
    : sql`COALESCE(to_jsonb(${columnRef}), '{}'::jsonb)`;
  return sql`jsonb_path_query_array(${sourceJson}, ${path})`;
};

const buildJsonbTextArray = (jsonArray: RecordConditionWhere): RecordConditionWhere => {
  return sql`COALESCE((SELECT array_agg(value) FROM jsonb_array_elements_text(${jsonArray}) AS value), ARRAY[]::text[])`;
};

const buildLinkTitleMatchCondition = (
  columnRef: RecordConditionWhere,
  rightColumnRef: RecordConditionWhere
): RecordConditionWhere => {
  const normalizedLinks = sql`CASE
    WHEN jsonb_typeof(to_jsonb(${columnRef})) = 'array' THEN to_jsonb(${columnRef})
    WHEN to_jsonb(${columnRef}) IS NULL THEN '[]'::jsonb
    ELSE jsonb_build_array(to_jsonb(${columnRef}))
  END`;
  return sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements(${normalizedLinks}) AS __link
    WHERE __link->>'title' = (${rightColumnRef})::text
  )`;
};

const buildArrayLikeFieldReferenceIsCondition = (
  leftField: core.Field,
  leftColumnRef: RecordConditionWhere,
  rightField: core.Field,
  rightColumnRef: RecordConditionWhere,
  typeValidationStrategy?: IPgTypeValidationStrategy
): Result<RecordConditionWhere | undefined, DomainError> => {
  return safeTry<RecordConditionWhere | undefined, DomainError>(function* () {
    const leftIsArrayLike = isArrayLikeOutputField(leftField, yield* fieldIsMultiple(leftField));
    const rightIsArrayLike = isArrayLikeOutputField(rightField, yield* fieldIsMultiple(rightField));

    if (!leftIsArrayLike && !rightIsArrayLike) {
      return ok(undefined);
    }

    if (leftIsArrayLike && rightIsArrayLike) {
      const leftArray = normalizeToJsonArray(leftColumnRef);
      const rightArray = normalizeToJsonArray(rightColumnRef);
      // T7653: normalizeToJsonArray folds SQL NULL to '[]' and wraps a JSON null as
      // '[null]', so a bare jsonb equality reports empty = empty as a match. Scalar
      // field-reference equality never matches an empty side; require a real element
      // on the left (equality fixes the right).
      return ok(
        sql`exists (select 1 from jsonb_array_elements(${leftArray}) as elem where jsonb_typeof(elem) <> 'null') and (${leftArray} = ${rightArray})`
      );
    }

    if (leftIsArrayLike) {
      if (fieldIsJson(rightField)) return ok(undefined);
      return ok(sql`EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(${normalizeToJsonArray(leftColumnRef)}) AS elem
        WHERE elem = (${rightColumnRef})::text
      )`);
    }

    if (fieldIsJson(leftField)) return ok(undefined);
    // The foreign scalar must stay bare so a small dirty host batch can probe
    // its btree. EXISTS with scalar::text scans the foreign relation for each
    // host. ANY also keeps duplicate host values from multiplying aggregates.
    const castType = resolveSargableFieldReferenceCast(leftField);
    if (typeValidationStrategy && (castType === 'text' || castType === 'double precision')) {
      const element = sql`__membership.value`;
      const array = normalizeToJsonArray(rightColumnRef);
      const textValues = sql`array_remove(ARRAY(SELECT ${element}
        FROM jsonb_array_elements_text(${array}) AS __membership(value)), NULL)`;
      const typedValues =
        castType === 'text'
          ? textValues
          : sql`array_remove(ARRAY(SELECT CASE
        WHEN ${sql.raw(typeValidationStrategy.isValidForType('__membership.value', 'double precision'))}
          THEN ${element}::double precision END
        FROM jsonb_array_elements_text(${array}) AS __membership(value)), NULL)`;
      const candidateMatch = sql`(${leftColumnRef} IS NOT NULL) AND (${leftColumnRef} = ANY(${typedValues}))`;
      // Numeric equality is an index prefilter, not a replacement for textual
      // equality: "042", "42.0", and even IEEE -0 must retain their old meaning.
      // Only index candidates need this exact text check. NULL-free arrays and
      // the scalar guard also retain EXISTS's two-valued result under NOT.
      return ok(
        castType === 'text'
          ? candidateMatch
          : sql`(${candidateMatch}) AND
        ((${leftColumnRef})::text = ANY(${textValues}))`
      );
    }
    return ok(sql`EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(${normalizeToJsonArray(rightColumnRef)}) AS elem
      WHERE elem = (${leftColumnRef})::text
    )`);
  });
};

const buildArrayLikeFieldReferenceIsNotCondition = (
  leftField: core.Field,
  leftColumnRef: RecordConditionWhere,
  rightField: core.Field,
  rightColumnRef: RecordConditionWhere
): Result<RecordConditionWhere | undefined, DomainError> => {
  return safeTry<RecordConditionWhere | undefined, DomainError>(function* () {
    const leftIsArrayLike = isArrayLikeOutputField(leftField, yield* fieldIsMultiple(leftField));
    const rightIsArrayLike = isArrayLikeOutputField(rightField, yield* fieldIsMultiple(rightField));

    if (!leftIsArrayLike && !rightIsArrayLike) {
      return ok(undefined);
    }

    if (leftIsArrayLike && rightIsArrayLike) {
      const leftArray = normalizeToJsonArray(leftColumnRef);
      const rightArray = normalizeToJsonArray(rightColumnRef);
      // T7653: the same empty normalization as the positive branch - two no-value sides
      // (SQL NULL / '[]' / JSON null) are not "different" from each other, so `isNot`
      // keeps excluding both-empty rows the way scalar `is distinct from` does.
      return ok(
        sql`(exists (select 1 from jsonb_array_elements(${leftArray}) as elem where jsonb_typeof(elem) <> 'null')
          or exists (select 1 from jsonb_array_elements(${rightArray}) as elem where jsonb_typeof(elem) <> 'null'))
          and (${leftArray} is distinct from ${rightArray})`
      );
    }

    if (leftIsArrayLike) {
      if (fieldIsJson(rightField)) return ok(undefined);
      return ok(sql`NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(${normalizeToJsonArray(leftColumnRef)}) AS elem
        WHERE elem = (${rightColumnRef})::text
      )`);
    }

    if (fieldIsJson(leftField)) return ok(undefined);
    return ok(sql`NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(${normalizeToJsonArray(rightColumnRef)}) AS elem
      WHERE elem = (${leftColumnRef})::text
    )`);
  });
};

/**
 * Options for TableRecordConditionWhereVisitor.
 */
export interface TableRecordConditionWhereVisitorOptions {
  /**
   * Optional table alias to prefix column references.
   * When set, column references become `{tableAlias}.{column}` instead of just `{column}`.
   * This is needed for lateral join subqueries where the foreign table uses an alias (e.g. 'f').
   */
  tableAlias?: string;
  /**
   * Optional host table alias for field reference values (when isSymbol is true).
   * When conditional lookups use field references, the referenced field is from the host table (e.g. 't'),
   * while the filter field is from the foreign table (tableAlias, e.g. 'f').
   * This generates SQL like: "f"."Status" = "t"."StatusFilter"
   */
  hostTableAlias?: string;
  /**
   * Enables typed array membership in a computed join whose numeric branch is
   * guarded by extra_float_digits > 0 (roundtrip float output).
   */
  typeValidationStrategy?: IPgTypeValidationStrategy;
}

export class DateUtil {
  constructor(private readonly timeZone: string) {}

  date(value?: dayjs.ConfigType): Dayjs {
    const zoned = dayjs(value).utc().tz(this.timeZone);
    // dayjs's timezone plugin stores the zone offset in a field that later code
    // checks for truthiness, so instances whose current offset is exactly 0
    // (UTC, Etc/GMT, London in winter) fall back to the host-local calendar in
    // startOf/endOf and produce host-timezone-dependent ranges. Pure utc-mode
    // instances share the same day boundaries and are immune.
    if (zoned.utcOffset() === 0) {
      return dayjs(value).utc();
    }
    return zoned;
  }

  offset(dateField: ManipulateType, offset: number, value = this.date()): Dayjs {
    if (offset === 0) return value;
    const shifted = value[offset > 0 ? 'add' : 'subtract'](Math.abs(offset), dateField);
    // Keep the source wall-clock time while recalculating the target date's
    // IANA offset. The outer date() retains the zero-offset dayjs workaround.
    return this.date(shifted.tz(this.timeZone, true));
  }

  offsetDay(offset: number, value = this.date()): Dayjs {
    return this.offset('day', offset, value);
  }

  offsetWeek(offset: number, value = this.date()): Dayjs {
    return this.offset('week', offset, value);
  }

  offsetMonth(offset: number, value = this.date()): Dayjs {
    return this.offset('month', offset, value);
  }

  tomorrow(): Dayjs {
    return this.offsetDay(1);
  }

  yesterday(): Dayjs {
    return this.offsetDay(-1);
  }

  lastWeek(): Dayjs {
    return this.offsetWeek(-1);
  }

  nextWeek(): Dayjs {
    return this.offsetWeek(1);
  }

  lastMonth(): Dayjs {
    return this.offsetMonth(-1);
  }

  nextMonth(): Dayjs {
    return this.offsetMonth(1);
  }
}

const resolveColumn = (
  field: core.Field,
  tableAlias?: string
): Result<ResolvedConditionColumn, DomainError> => {
  return safeTry<ResolvedConditionColumn, DomainError>(function* () {
    const dbFieldName = yield* field.dbFieldName();
    const column = yield* dbFieldName.value();
    return ok({
      name: tableAlias ? `${tableAlias}.${column}` : column,
      reference: (yield* buildStoredFieldValueExpression(field, tableAlias, column)).expression,
    });
  }).mapErr((error) =>
    core.domainError.invariant({
      message: `Missing db field name for field ${field.id().toString()}: ${error.message}`,
      code: 'invariant.missing_db_field_name',
      details: { fieldId: field.id().toString(), cause: error.message },
    })
  );
};

const resolvePrimitiveOperand = (
  value: core.RecordConditionValue,
  tableAlias?: string,
  hostTableAlias?: string
): Result<PrimitiveOperand, DomainError> => {
  if (core.isRecordConditionLiteralValue(value)) {
    return ok({ kind: 'literal', value: value.toValue() });
  }
  if (core.isRecordConditionFieldReferenceValue(value)) {
    return safeTry<PrimitiveOperand, DomainError>(function* () {
      // Field references use hostTableAlias if provided (for conditional lookup cross-table comparisons)
      const alias = hostTableAlias ?? tableAlias;
      const column = yield* resolveColumn(value.field(), alias);
      return ok({ kind: 'field', column: column.name, reference: column.reference });
    });
  }
  return err(core.domainError.unexpected({ message: 'Record condition requires primitive value' }));
};

const expectLiteralOperand = (
  operand: PrimitiveOperand
): Result<Extract<PrimitiveOperand, { kind: 'literal' }>, DomainError> => {
  if (operand.kind === 'literal') {
    return ok(operand);
  }
  return err(
    core.domainError.unexpected({
      message: 'Record condition expected literal operand after field reference routing',
    })
  );
};

type FieldReferenceComparisonKind =
  | 'user'
  | 'link'
  | 'attachment'
  | 'number'
  | 'boolean'
  | 'dateTime'
  | 'string';

type FieldReferenceComparisonRoute =
  | { kind: 'userOrLinkIds' }
  | { kind: 'linkTitle' }
  | { kind: 'date'; compareAsDateOnly: boolean }
  | { kind: 'json' }
  | { kind: 'generic' }
  | { kind: 'incompatible' };

const resolveFieldReferenceComparisonKind = (
  field: core.Field
): Result<FieldReferenceComparisonKind, DomainError> => {
  return safeTry<FieldReferenceComparisonKind, DomainError>(function* () {
    const effectiveField = resolveLookupInnerField(field) ?? field;
    const type = effectiveField.type().toString();

    if (type === 'user' || type === 'createdBy' || type === 'lastModifiedBy') {
      return ok('user');
    }
    if (type === 'link') {
      return ok('link');
    }
    if (type === 'attachment') {
      return ok('attachment');
    }

    const valueType = yield* effectiveField.accept(new core.FieldValueTypeVisitor());
    return ok(valueType.cellValueType.toString() as FieldReferenceComparisonKind);
  });
};

const resolveListValues = (
  value: core.RecordConditionValue
): Result<ReadonlyArray<Primitive>, DomainError> => {
  if (!core.isRecordConditionLiteralListValue(value)) {
    return err(core.domainError.unexpected({ message: 'Record condition requires list value' }));
  }
  return ok(value.toValues());
};

const resolveDateValue = (
  value: core.RecordConditionValue
): Result<core.RecordConditionDateValue, DomainError> => {
  if (!core.isRecordConditionDateValue(value)) {
    return err(core.domainError.unexpected({ message: 'Record condition requires date value' }));
  }
  return ok(value);
};

const fieldIsMultiple = (field: core.Field): Result<boolean, DomainError> => {
  return safeTry<boolean, DomainError>(function* () {
    const multiplicity = yield* field.isMultipleCellValue();
    return ok(multiplicity.isMultiple());
  });
};

const resolveDateFormatting = (field: core.Field): core.DateTimeFormatting | undefined => {
  const fieldType = field.type().toString();
  if (fieldType === 'lookup' || fieldType === 'conditionalLookup') {
    const innerResult =
      fieldType === 'lookup'
        ? (field as core.LookupField).innerField()
        : (field as core.ConditionalLookupField).innerField();
    if (innerResult.isOk()) {
      return resolveDateFormatting(innerResult.value);
    }
  }
  if (fieldType === 'date') {
    return (field as core.DateField).formatting();
  }
  if (fieldType === 'createdTime') {
    return (field as core.CreatedTimeField).formatting();
  }
  if (fieldType === 'lastModifiedTime') {
    return (field as core.LastModifiedTimeField).formatting();
  }
  if (fieldType === 'formula') {
    const formatting = (field as core.FormulaField).formatting();
    return formatting instanceof core.DateTimeFormatting ? formatting : undefined;
  }
  if (fieldType === 'rollup') {
    const formatting = (field as core.RollupField).formatting();
    return formatting instanceof core.DateTimeFormatting ? formatting : undefined;
  }
  return undefined;
};

const shouldCompareAsDateOnly = (field: core.Field): boolean => {
  const formatting = resolveDateFormatting(field);
  return formatting?.time() === core.TimeFormatting.None;
};

const buildDateOnlyComparableExpr = (
  field: core.Field,
  expr: RecordConditionWhere
): RecordConditionWhere => {
  const timeZone = resolveDateFormatting(field)?.timeZone().toString() ?? 'utc';
  return sql`(${expr} AT TIME ZONE ${timeZone})::date`;
};

const buildDateComparableExpr = (
  field: core.Field,
  expr: RecordConditionWhere,
  compareAsDateOnly: boolean
): RecordConditionWhere => {
  return compareAsDateOnly ? buildDateOnlyComparableExpr(field, expr) : expr;
};

// dbFieldType REAL is provisioned as a physical double precision column, so
// the cast must be float8: a float4 cast would truncate values beyond ~7
// significant digits and make equal doubles compare unequal. DATETIME is
// deliberately absent: legacy plain date columns exist as both timestamptz
// and timestamp without time zone (and even text), so no single cast target
// is safe for them.
const SARGABLE_FIELD_REFERENCE_CAST_BY_DB_TYPE: Record<string, string> = {
  TEXT: 'text',
  REAL: 'double precision',
  BOOLEAN: 'boolean',
};

const DRIFT_PRONE_FIELD_TYPES = new Set([
  'formula',
  'rollup',
  'lookup',
  'conditionalLookup',
  'conditionalRollup',
]);

/**
 * Cast type that lets the filtered column stay bare (index-sargable) in a
 * field-reference comparison. Only trusted for directly provisioned columns:
 * computed fields are where v1-era metadata drift (a physical jsonb column
 * behind a scalar-typed field) actually occurs, so they keep the to_jsonb
 * defense. Literal comparisons already compare these columns bare, so this
 * does not widen the drift exposure of non-computed fields.
 */
const resolveSargableFieldReferenceCast = (field: core.Field): string | undefined => {
  if (DRIFT_PRONE_FIELD_TYPES.has(field.type().toString())) return undefined;
  const dbFieldType = field.dbFieldType().andThen((type) => type.value());
  if (dbFieldType.isErr()) return undefined;
  return SARGABLE_FIELD_REFERENCE_CAST_BY_DB_TYPE[dbFieldType.value.trim().toUpperCase()];
};

// Normalizing the reference side through jsonb keeps it drift-tolerant (a
// physical jsonb scalar unwraps instead of raising `operator does not exist`)
// while producing a plain scalar the bare left column can compare against.
const normalizeFieldReferenceScalar = (
  rightColumnRef: RecordConditionWhere,
  castType: string
): RecordConditionWhere => {
  return sql`(to_jsonb(${rightColumnRef}) #>> '{}')::${sql.raw(castType)}`;
};

// When both sides are trusted matching scalars (TEXT/REAL/BOOLEAN), compare
// columns bare so btree equality wins over gin_trgm. Wrap the host side only
// when its physical type is unknown or drift-prone.
const compareTrustedScalarFieldReference = (
  columnRef: RecordConditionWhere,
  rightColumnRef: RecordConditionWhere,
  field: core.Field,
  referenceField: core.Field,
  operator: 'eq' | 'distinct'
): RecordConditionWhere | undefined => {
  const sargableCast = resolveSargableFieldReferenceCast(field);
  if (!sargableCast) return undefined;
  const hostCast = resolveSargableFieldReferenceCast(referenceField);
  const right =
    hostCast === sargableCast
      ? rightColumnRef
      : normalizeFieldReferenceScalar(rightColumnRef, sargableCast);
  return operator === 'eq'
    ? sql`${columnRef} = ${right}`
    : sql`${columnRef} is distinct from ${right}`;
};

const classifyFieldReferenceComparison = (
  field: core.Field,
  referenceField: core.Field,
  hasHostTableAlias: boolean
): Result<FieldReferenceComparisonRoute, DomainError> => {
  return safeTry<FieldReferenceComparisonRoute, DomainError>(function* () {
    const leftIsUserOrLinkLike =
      fieldIsUserOrLink(field) || fieldIsLookupWithUserOrLinkInner(field);
    const rightIsUserOrLinkLike =
      fieldIsUserOrLink(referenceField) || fieldIsLookupWithUserOrLinkInner(referenceField);

    if (leftIsUserOrLinkLike) {
      if (rightIsUserOrLinkLike) {
        return ok({ kind: 'userOrLinkIds' });
      }
      if (fieldHasLinkDisplayValue(field)) {
        return ok({ kind: 'linkTitle' });
      }
      return ok(hasHostTableAlias ? { kind: 'incompatible' } : { kind: 'generic' });
    }

    const compareAsDateOnly =
      shouldCompareAsDateOnly(field) || shouldCompareAsDateOnly(referenceField);
    if (compareAsDateOnly) {
      return ok({ kind: 'date', compareAsDateOnly });
    }

    if (fieldIsJson(field) || fieldIsJson(referenceField)) {
      return ok({ kind: 'json' });
    }

    if (!hasHostTableAlias) {
      return ok({ kind: 'generic' });
    }

    const leftKind = yield* resolveFieldReferenceComparisonKind(field);
    const rightKind = yield* resolveFieldReferenceComparisonKind(referenceField);
    return ok(leftKind === rightKind ? { kind: 'generic' } : { kind: 'incompatible' });
  });
};

const resolveDateRange = (
  value: core.RecordConditionDateValue,
  formatting?: core.DateTimeFormatting
): Result<{ start: string; end: string }, DomainError> => {
  return safeTry<{ start: string; end: string }, DomainError>(function* () {
    const mode = value.mode();
    const numberOfDays = value.numberOfDays();
    const exactDate = value.exactDate();
    const exactDateEnd = value.exactDateEnd();
    const dateUtil = new DateUtil(value.timeZone().toString());

    const requireExactDate = (): Result<string, DomainError> => {
      if (!exactDate) {
        return err(core.domainError.unexpected({ message: 'Date condition requires exactDate' }));
      }
      return ok(exactDate);
    };

    if (mode === 'exactDateTime') {
      // Bind the validated ISO instant directly. A Dayjs round trip drops
      // sub-millisecond digits before PostgreSQL can compare the timestamp.
      const instant = yield* requireExactDate();
      return ok({ start: instant, end: instant });
    }

    const requireNumberOfDays = (): Result<number, DomainError> => {
      if (numberOfDays == null) {
        return err(
          core.domainError.unexpected({ message: 'Date condition requires numberOfDays' })
        );
      }
      return ok(numberOfDays);
    };

    const computeDateRangeForFixedDays = (
      method: 'date' | 'tomorrow' | 'yesterday'
    ): [Dayjs, Dayjs] => {
      const target = dateUtil[method]();
      return [target.startOf('day'), target.endOf('day')];
    };

    const calculateDateRangeForOffsetDays = (
      isPast: boolean
    ): Result<[Dayjs, Dayjs], DomainError> => {
      return requireNumberOfDays().map((days) => {
        const offset = isPast ? -days : days;
        const target = dateUtil.offsetDay(offset);
        return [target.startOf('day'), target.endOf('day')];
      });
    };

    const determineExactDateRange = (): Result<[Dayjs, Dayjs], DomainError> => {
      return requireExactDate().map((raw) => {
        const parsed = dateUtil.date(raw);
        return [parsed.startOf('day'), parsed.endOf('day')];
      });
    };

    const determineDateRangeSpan = (): Result<[Dayjs, Dayjs], DomainError> => {
      return requireExactDate().andThen((rawStart) => {
        if (!exactDateEnd) {
          return err(
            core.domainError.unexpected({ message: 'Date condition requires exactDateEnd' })
          );
        }
        const hasTimeFormat = formatting != null && formatting.time() !== core.TimeFormatting.None;
        const start = dateUtil.date(rawStart);
        const end = dateUtil.date(exactDateEnd);
        return ok<[Dayjs, Dayjs]>([
          hasTimeFormat ? start : start.startOf('day'),
          hasTimeFormat ? end : end.endOf('day'),
        ]);
      });
    };

    const determineDateUnit = (): 'day' | 'month' | 'year' | 'minute' => {
      const dateFormat = formatting?.date() ?? core.DateFormattingPreset.ISO;
      return match(dateFormat)
        .returnType<'day' | 'month' | 'year' | 'minute'>()
        .with(core.DateFormattingPreset.Y, () => 'year')
        .with(core.DateFormattingPreset.YM, core.DateFormattingPreset.M, () => 'month')
        .otherwise(() =>
          (formatting?.time() ?? core.TimeFormatting.None) !== core.TimeFormatting.None
            ? 'minute'
            : 'day'
        );
    };

    const determineExactFormatDateRange = (): Result<[Dayjs, Dayjs], DomainError> => {
      return requireExactDate().map((raw) => {
        const parsed = dateUtil.date(raw);
        const unit = determineDateUnit();
        // DateUtil can use UTC mode at a zero-offset bucket start. Reapply the
        // IANA zone at each boundary so a DST change cannot extend the bucket.
        const timeZone = value.timeZone().toString();
        return [parsed.startOf(unit).tz(timeZone, true), parsed.endOf(unit).tz(timeZone, true)];
      });
    };

    const generateOffsetDateRange = (
      isPast: boolean,
      unit: 'day' | 'week' | 'month' | 'year',
      days?: number
    ): Result<[Dayjs, Dayjs], DomainError> => {
      if (days == null) {
        return err(
          core.domainError.unexpected({ message: 'Date condition requires numberOfDays' })
        );
      }
      const currentDate = dateUtil.date();
      const startOfDay = currentDate.startOf('day');
      const endOfDay = currentDate.endOf('day');
      const startDate = isPast ? dateUtil.offset(unit, -days, endOfDay).startOf('day') : startOfDay;
      const endDate = isPast ? endOfDay : dateUtil.offset(unit, days, startOfDay).endOf('day');
      return ok([startDate, endDate]);
    };

    const generateRelativeDateFromCurrentDateRange = (
      relativeMode: 'current' | 'next' | 'last',
      unit: 'week' | 'month' | 'year'
    ): [Dayjs, Dayjs] => {
      dayjs.updateLocale(dayjs.locale(), {
        weekStart: 1,
      });
      const cursorDate = match(relativeMode)
        .with('next', () => dateUtil.offset(unit, 1))
        .with('last', () => dateUtil.offset(unit, -1))
        .with('current', () => dateUtil.date())
        .exhaustive();
      return [cursorDate.startOf(unit).startOf('day'), cursorDate.endOf(unit).endOf('day')];
    };

    const resolveRange = (): Result<[Dayjs, Dayjs], DomainError> => {
      return match(mode)
        .returnType<Result<[Dayjs, Dayjs], DomainError>>()
        .with('today', () => ok(computeDateRangeForFixedDays('date')))
        .with('tomorrow', () => ok(computeDateRangeForFixedDays('tomorrow')))
        .with('yesterday', () => ok(computeDateRangeForFixedDays('yesterday')))
        .with('oneWeekAgo', () =>
          ok([dateUtil.lastWeek().startOf('day'), dateUtil.lastWeek().endOf('day')])
        )
        .with('oneWeekFromNow', () =>
          ok([dateUtil.nextWeek().startOf('day'), dateUtil.nextWeek().endOf('day')])
        )
        .with('oneMonthAgo', () =>
          ok([dateUtil.lastMonth().startOf('day'), dateUtil.lastMonth().endOf('day')])
        )
        .with('oneMonthFromNow', () =>
          ok([dateUtil.nextMonth().startOf('day'), dateUtil.nextMonth().endOf('day')])
        )
        .with('daysAgo', () => calculateDateRangeForOffsetDays(true))
        .with('daysFromNow', () => calculateDateRangeForOffsetDays(false))
        .with('exactDate', () => determineExactDateRange())
        .with('dateRange', () => determineDateRangeSpan())
        .with('exactFormatDate', () => determineExactFormatDateRange())
        .with('currentWeek', () => ok(generateRelativeDateFromCurrentDateRange('current', 'week')))
        .with('currentMonth', () =>
          ok(generateRelativeDateFromCurrentDateRange('current', 'month'))
        )
        .with('currentYear', () => ok(generateRelativeDateFromCurrentDateRange('current', 'year')))
        .with('lastWeek', () => ok(generateRelativeDateFromCurrentDateRange('last', 'week')))
        .with('lastMonth', () => ok(generateRelativeDateFromCurrentDateRange('last', 'month')))
        .with('lastYear', () => ok(generateRelativeDateFromCurrentDateRange('last', 'year')))
        .with('nextWeekPeriod', () => ok(generateRelativeDateFromCurrentDateRange('next', 'week')))
        .with('nextMonthPeriod', () =>
          ok(generateRelativeDateFromCurrentDateRange('next', 'month'))
        )
        .with('nextYearPeriod', () => ok(generateRelativeDateFromCurrentDateRange('next', 'year')))
        .with('pastWeek', () => generateOffsetDateRange(true, 'week', 1))
        .with('pastMonth', () => generateOffsetDateRange(true, 'month', 1))
        .with('pastYear', () => generateOffsetDateRange(true, 'year', 1))
        .with('nextWeek', () => generateOffsetDateRange(false, 'week', 1))
        .with('nextMonth', () => generateOffsetDateRange(false, 'month', 1))
        .with('nextYear', () => generateOffsetDateRange(false, 'year', 1))
        .with('pastNumberOfDays', () =>
          safeTry<[Dayjs, Dayjs], DomainError>(function* () {
            const days = yield* requireNumberOfDays();
            const range = yield* generateOffsetDateRange(true, 'day', days);
            return ok(range);
          })
        )
        .with('nextNumberOfDays', () =>
          safeTry<[Dayjs, Dayjs], DomainError>(function* () {
            const days = yield* requireNumberOfDays();
            const range = yield* generateOffsetDateRange(false, 'day', days);
            return ok(range);
          })
        )
        .otherwise(() => err(core.domainError.validation({ message: 'Unsupported date mode' })));
    };

    const range = yield* resolveRange();
    return ok({ start: range[0].toISOString(), end: range[1].toISOString() });
  });
};

const buildIsEmptyCondition = (
  field: core.Field,
  tableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    const column = yield* resolveColumn(field, tableAlias);
    const valueType = yield* field.accept(new core.FieldValueTypeVisitor());
    const columnRef = column.reference;
    const isMultiple = valueType.isMultipleCellValue.isMultiple();

    if (isMultiple) {
      // Legacy multi-value auto-number lookups can hold a JSON number.
      return ok(sql`(${columnRef} is null) or (to_jsonb(${columnRef}) = '[]'::jsonb)`);
    }

    if (fieldIsJson(field)) {
      return ok(sql`(${columnRef} is null) or (to_jsonb(${columnRef}) = '{}'::jsonb)`);
    }

    if (valueType.cellValueType.equals(core.CellValueType.string())) {
      return ok(sql`(${columnRef} is null) or (${columnRef} = '')`);
    }

    return ok(sql`${columnRef} is null`);
  });
};

const buildIsNotEmptyCondition = (
  field: core.Field,
  tableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    const column = yield* resolveColumn(field, tableAlias);
    const valueType = yield* field.accept(new core.FieldValueTypeVisitor());
    const columnRef = column.reference;
    const isMultiple = valueType.isMultipleCellValue.isMultiple();

    if (isMultiple) {
      return ok(sql`(${columnRef} is not null) and (to_jsonb(${columnRef}) <> '[]'::jsonb)`);
    }

    if (fieldIsJson(field)) {
      return ok(sql`(${columnRef} is not null) and (to_jsonb(${columnRef}) != '{}'::jsonb)`);
    }

    if (valueType.cellValueType.equals(core.CellValueType.string())) {
      return ok(sql`(${columnRef} is not null) and (${columnRef} != '')`);
    }

    return ok(sql`${columnRef} is not null`);
  });
};

const buildIsCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  tableAlias?: string,
  hostTableAlias?: string,
  typeValidationStrategy?: IPgTypeValidationStrategy
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const columnRef = column.reference;
    const isMultipleRaw = yield* fieldIsMultiple(field);
    const isMultiple = isArrayLikeOutputField(field, isMultipleRaw);
    const isUserOrLinkLike = fieldIsUserOrLink(field) || fieldIsLookupWithUserOrLinkInner(field);
    if (core.isRecordConditionDateValue(value)) {
      const range = yield* resolveDateRange(value, resolveDateFormatting(field));
      // v1 parity: an inverted dateRange (start > end) is skipped, not an error
      if (value.mode() === 'dateRange' && Date.parse(range.start) > Date.parse(range.end)) {
        return ok(sql`true`);
      }
      if (isMultiple || fieldIsJson(field)) {
        const normalizedArray = normalizeToJsonArray(columnRef);
        return ok(sql`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE NULLIF(elem, 'null')::timestamptz BETWEEN ${range.start} AND ${range.end}
        )`);
      }
      return ok(sql`${columnRef} between ${range.start} and ${range.end}`);
    }
    const operand = yield* resolvePrimitiveOperand(value, tableAlias, hostTableAlias);
    if (operand.kind === 'field' && core.isRecordConditionFieldReferenceValue(value)) {
      const referenceField = value.field();
      const rightColumnRef = operand.reference;
      const referenceRoute = yield* classifyFieldReferenceComparison(
        field,
        referenceField,
        Boolean(hostTableAlias)
      );

      if (referenceRoute.kind === 'userOrLinkIds') {
        const rightIsMultiple = isArrayLikeOutputField(
          referenceField,
          yield* fieldIsMultiple(referenceField)
        );

        if (!isMultiple && !rightIsMultiple) {
          return ok(
            sql`jsonb_extract_path_text(to_jsonb(${columnRef}), 'id') = jsonb_extract_path_text(to_jsonb(${rightColumnRef}), 'id')`
          );
        }

        const leftIds = buildUserLinkIdArray(columnRef, isMultiple);
        const rightIds = buildUserLinkIdArray(rightColumnRef, rightIsMultiple);

        if (isMultiple) {
          return ok(sql`(${leftIds} @> ${rightIds}) and (${rightIds} @> ${leftIds})`);
        }

        return ok(sql`jsonb_exists_any(${leftIds}, ${buildJsonbTextArray(rightIds)})`);
      }

      if (referenceRoute.kind === 'linkTitle') {
        return ok(buildLinkTitleMatchCondition(columnRef, rightColumnRef));
      }

      if (referenceRoute.kind === 'date') {
        return ok(
          sql`${buildDateComparableExpr(field, columnRef, referenceRoute.compareAsDateOnly)} = ${buildDateComparableExpr(referenceField, rightColumnRef, referenceRoute.compareAsDateOnly)}`
        );
      }

      if (
        referenceRoute.kind === 'generic' &&
        !isMultipleRaw &&
        !(yield* fieldIsMultiple(referenceField))
      ) {
        // Keep the filtered column bare (T6821). When the host column is the
        // same trusted scalar, skip the jsonb wrap so btree equality is chosen
        // over gin_trgm on large TEXT matches.
        const comparison = compareTrustedScalarFieldReference(
          columnRef,
          rightColumnRef,
          field,
          referenceField,
          'eq'
        );
        if (comparison) {
          return ok(comparison);
        }
        return ok(sql`to_jsonb(${columnRef}) = to_jsonb(${rightColumnRef})`);
      }

      const arrayLikeMatch = yield* buildArrayLikeFieldReferenceIsCondition(
        field,
        columnRef,
        referenceField,
        rightColumnRef,
        typeValidationStrategy
      );
      if (arrayLikeMatch) {
        return ok(arrayLikeMatch);
      }

      if (referenceRoute.kind === 'json') {
        return ok(sql`to_jsonb(${columnRef}) = to_jsonb(${rightColumnRef})`);
      }

      if (referenceRoute.kind === 'incompatible') {
        return ok(sql`1 = 0`);
      }

      // See the generic branch above: metadata drift makes bare `=` unsafe.
      return ok(sql`to_jsonb(${columnRef}) = to_jsonb(${rightColumnRef})`);
    }

    const literalOperand = yield* expectLiteralOperand(operand);

    if (field.type().equals(core.FieldType.button())) {
      return ok(sql`(${columnRef} ->> 'count')::numeric = ${literalOperand.value}`);
    }

    if (isUserOrLinkLike) {
      const rightLiteral = String(literalOperand.value);
      if (!isMultiple) {
        return ok(sql`jsonb_extract_path_text(to_jsonb(${columnRef}), 'id') = ${rightLiteral}`);
      }
      const ids = sql`jsonb_path_query_array(${normalizeToJsonArray(columnRef)}, '$[*].id')`;
      const valuesText = sql`ARRAY[${rightLiteral}]::text[]`;
      return ok(sql`jsonb_exists_any(${ids}, ${valuesText})`);
    }
    if (isScalarNumericLookup(field)) {
      const numeric = toCanonicalNumericLiteral(literalOperand.value);
      if (numeric !== undefined) return ok(sql`${columnRef} = ${numeric}`);
    }

    if (fieldIsJson(field) || isMultiple) {
      if (isMultiple) {
        const normalizedArray = normalizeToJsonArray(columnRef);
        if (typeof literalOperand.value === 'string') {
          const escaped = `^${escapePostgresRegex(String(literalOperand.value))}$`;
          return ok(
            sql`EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
              WHERE elem ~* ${escaped}
            )`
          );
        }
        return ok(
          sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE elem = ${primitiveLiteralToText(literalOperand.value)}
          )`
        );
      }
      return ok(
        sql`jsonb_path_exists(
          to_jsonb(${columnRef}),
          '$[*] ? (@ like_regex $value flag "i")'::jsonpath,
          jsonb_build_object('value', to_jsonb(${String(literalOperand.value)}))
        )`
      );
    }

    return ok(sql`${columnRef} = ${literalOperand.value}`);
  });
};

const buildIsNotCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  tableAlias?: string,
  hostTableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const columnRef = column.reference;
    const isMultipleRaw = yield* fieldIsMultiple(field);
    const isMultiple = isArrayLikeOutputField(field, isMultipleRaw);
    const isUserOrLinkLike = fieldIsUserOrLink(field) || fieldIsLookupWithUserOrLinkInner(field);
    if (core.isRecordConditionDateValue(value)) {
      // v1 parity: dateRange only supports is/isWithIn — with isNot the condition is skipped
      if (value.mode() === 'dateRange') {
        return ok(sql`true`);
      }
      const range = yield* resolveDateRange(value, resolveDateFormatting(field));
      if (isMultiple || fieldIsJson(field)) {
        const normalizedArray = normalizeToJsonArray(columnRef);
        return ok(sql`(
          NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE NULLIF(elem, 'null')::timestamptz BETWEEN ${range.start} AND ${range.end}
          )
          OR ${columnRef} IS NULL
        )`);
      }
      return ok(
        sql`(${columnRef} not between ${range.start} and ${range.end} or ${columnRef} is null)`
      );
    }
    const operand = yield* resolvePrimitiveOperand(value, tableAlias, hostTableAlias);
    if (operand.kind === 'field' && core.isRecordConditionFieldReferenceValue(value)) {
      const referenceField = value.field();
      const rightColumnRef = operand.reference;
      const referenceRoute = yield* classifyFieldReferenceComparison(
        field,
        referenceField,
        Boolean(hostTableAlias)
      );

      if (referenceRoute.kind === 'userOrLinkIds') {
        const rightIsMultiple = isArrayLikeOutputField(
          referenceField,
          yield* fieldIsMultiple(referenceField)
        );

        if (!isMultiple && !rightIsMultiple) {
          return ok(
            sql`jsonb_extract_path_text(to_jsonb(${columnRef}), 'id') IS DISTINCT FROM jsonb_extract_path_text(to_jsonb(${rightColumnRef}), 'id')`
          );
        }

        const leftIds = buildUserLinkIdArray(columnRef, isMultiple);
        const rightIds = buildUserLinkIdArray(rightColumnRef, rightIsMultiple);

        if (isMultiple) {
          return ok(sql`not ((${leftIds} @> ${rightIds}) and (${rightIds} @> ${leftIds}))`);
        }

        return ok(sql`NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${rightIds}) AS ref_id
          WHERE ref_id = jsonb_extract_path_text(to_jsonb(${columnRef}), 'id')
        )`);
      }

      if (referenceRoute.kind === 'date') {
        return ok(
          sql`${buildDateComparableExpr(field, columnRef, referenceRoute.compareAsDateOnly)} is distinct from ${buildDateComparableExpr(referenceField, rightColumnRef, referenceRoute.compareAsDateOnly)}`
        );
      }

      const arrayLikeMismatch = yield* buildArrayLikeFieldReferenceIsNotCondition(
        field,
        columnRef,
        referenceField,
        rightColumnRef
      );
      if (arrayLikeMismatch) {
        return ok(arrayLikeMismatch);
      }

      if (referenceRoute.kind === 'json') {
        return ok(sql`to_jsonb(${columnRef}) is distinct from to_jsonb(${rightColumnRef})`);
      }

      if (referenceRoute.kind === 'incompatible') {
        // Incompatible types can never be equal, so "is not" is always true
        return ok(sql`1 = 1`);
      }

      // See buildIsCondition: metadata drift makes a bare comparison unsafe,
      // but a trusted scalar column stays bare so its index remains usable.
      if (!isMultipleRaw && !(yield* fieldIsMultiple(referenceField))) {
        const comparison = compareTrustedScalarFieldReference(
          columnRef,
          rightColumnRef,
          field,
          referenceField,
          'distinct'
        );
        if (comparison) {
          return ok(comparison);
        }
      }
      return ok(sql`to_jsonb(${columnRef}) is distinct from to_jsonb(${rightColumnRef})`);
    }

    const literalOperand = yield* expectLiteralOperand(operand);

    if (field.type().equals(core.FieldType.button())) {
      return ok(sql`(${columnRef} ->> 'count')::numeric IS DISTINCT FROM ${literalOperand.value}`);
    }

    if (isUserOrLinkLike) {
      const rightLiteral = String(literalOperand.value);
      if (!isMultiple) {
        return ok(
          sql`jsonb_extract_path_text(COALESCE(to_jsonb(${columnRef}), '{}'::jsonb), 'id') IS DISTINCT FROM ${rightLiteral}`
        );
      }
      const ids = sql`jsonb_path_query_array(${normalizeToJsonArray(columnRef)}, '$[*].id')`;
      const valuesText = sql`ARRAY[${rightLiteral}]::text[]`;
      return ok(sql`NOT jsonb_exists_any(${ids}, ${valuesText})`);
    }
    if (isScalarNumericLookup(field)) {
      const numeric = toCanonicalNumericLiteral(literalOperand.value);
      if (numeric !== undefined) {
        return ok(sql`${columnRef} is distinct from ${numeric}`);
      }
    }

    if (fieldIsJson(field) || isMultiple) {
      if (isMultiple) {
        const normalizedArray = normalizeToJsonArray(columnRef);
        if (typeof literalOperand.value === 'string') {
          const escaped = `^${escapePostgresRegex(String(literalOperand.value))}$`;
          return ok(
            sql`NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
              WHERE elem ~* ${escaped}
            )`
          );
        }
        return ok(
          sql`NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE elem = ${primitiveLiteralToText(literalOperand.value)}
          )`
        );
      }
      return ok(
        sql`NOT jsonb_path_exists(
          COALESCE(to_jsonb(${columnRef}), '[]'::jsonb),
          '$[*] ? (@ like_regex $value flag "i")'::jsonpath,
          jsonb_build_object('value', to_jsonb(${String(literalOperand.value)}))
        )`
      );
    }

    return ok(sql`${columnRef} is distinct from ${literalOperand.value}`);
  });
};

const buildContainsCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  isNegative: boolean,
  tableAlias?: string,
  hostTableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const operand = yield* resolvePrimitiveOperand(value, tableAlias, hostTableAlias);
    if (operand.kind === 'literal' && typeof operand.value !== 'string') {
      return err(
        core.domainError.unexpected({ message: 'Record condition requires string value' })
      );
    }
    const columnRef = column.reference;

    const isMultiple = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));
    if (fieldIsJson(field) || isMultiple) {
      const escapedValue = escapeJsonbRegex(
        String(operand.kind === 'field' ? `{${operand.column}}` : operand.value)
      );
      const isLinkField = fieldHasLinkDisplayValue(field);

      const jsonPath = isLinkField
        ? isMultiple
          ? `$[*].title ? (@ like_regex "${escapedValue}" flag "i")`
          : `$.title ? (@ like_regex "${escapedValue}" flag "i")`
        : `$[*] ? (@ like_regex "${escapedValue}" flag "i")`;
      const target = isNegative
        ? sql`COALESCE(to_jsonb(${columnRef}), ${sql.raw(isMultiple ? "'[]'::jsonb" : "'{}'::jsonb")})`
        : isMultiple
          ? normalizeToJsonArray(columnRef)
          : sql`to_jsonb(${columnRef})`;
      const condition = sql`jsonb_path_exists(${target}, ${jsonPath}::jsonpath)`;
      return ok(isNegative ? sql`NOT ${condition}` : condition);
    }

    const pattern =
      operand.kind === 'field'
        ? sql`'%' || ${operand.reference} || '%'`
        : `%${escapeLikeWildcards(String(operand.value))}%`;
    // Use COALESCE for negative match to align with v1:
    // v1 uses `COALESCE(col, '') NOT LIKE ...` so NULL rows pass the "does not contain" check.
    // Without COALESCE, `NULL not like '%val%'` returns NULL (falsy), excluding NULL rows.
    const condition = isNegative
      ? sql`coalesce(${columnRef}, '') not ilike ${pattern} escape '\\'`
      : sql`${columnRef} ilike ${pattern} escape '\\'`;
    return ok(condition);
  });
};

const coerceNumericLiteral = (value: Primitive): Result<number, DomainError> => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return ok(value);
  }
  // v1 filter query uses Number(value) for CellValueType.Number. AutoNumber
  // (and other number-like fields whose filter UI is a text input) send
  // comparison values as strings.
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return ok(parsed);
    }
  }
  return err(core.domainError.unexpected({ message: 'Record condition requires numeric value' }));
};

const buildNumericComparisonCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  operator: ComparisonOperator,
  tableAlias?: string,
  hostTableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  const buildNumericOperand = (expr: RecordConditionWhere): RecordConditionWhere =>
    sql`NULLIF(REGEXP_REPLACE((${expr})::text, '[^0-9.+-]', '', 'g'), '')::double precision`;

  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const operand = yield* resolvePrimitiveOperand(value, tableAlias, hostTableAlias);
    const columnRef = column.reference;
    const isMultiple = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));
    const right =
      operand.kind === 'literal'
        ? sql`${yield* coerceNumericLiteral(operand.value)}`
        : fieldIsConditionalLookup(field) &&
            core.isRecordConditionFieldReferenceValue(value) &&
            value.field().type().toString() === 'number'
          ? operand.reference
          : buildNumericOperand(operand.reference);
    if (isMultiple || fieldIsJson(field)) {
      const normalizedArray = normalizeToJsonArray(columnRef);
      const elementNumeric = sql`NULLIF(REGEXP_REPLACE(elem, '[^0-9.+-]', '', 'g'), '')::double precision`;
      if (operator === '>') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${elementNumeric} > ${right}
        )`);
      }
      if (operator === '>=') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${elementNumeric} >= ${right}
        )`);
      }
      if (operator === '<') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${elementNumeric} < ${right}
        )`);
      }
      return ok(sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
        WHERE ${elementNumeric} <= ${right}
      )`);
    }
    if (operator === '>') return ok(sql`${columnRef} > ${right}`);
    if (operator === '>=') return ok(sql`${columnRef} >= ${right}`);
    if (operator === '<') return ok(sql`${columnRef} < ${right}`);
    return ok(sql`${columnRef} <= ${right}`);
  });
};

const buildDateComparisonCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  operator: ComparisonOperator,
  tableAlias?: string,
  hostTableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const columnRef = column.reference;
    const isMultiple = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));

    if (core.isRecordConditionFieldReferenceValue(value)) {
      const rightColumn = yield* resolveColumn(value.field(), hostTableAlias ?? tableAlias);
      const right = rightColumn.reference;
      const referenceField = value.field();
      const compareAsDateOnly =
        shouldCompareAsDateOnly(field) || shouldCompareAsDateOnly(referenceField);
      const leftExpr: RecordConditionWhere = buildDateComparableExpr(
        field,
        columnRef,
        compareAsDateOnly
      );
      const rightExpr: RecordConditionWhere = buildDateComparableExpr(
        referenceField,
        right,
        compareAsDateOnly
      );
      if (isMultiple || fieldIsJson(field)) {
        const normalizedArray = normalizeToJsonArray(columnRef);
        const leftExprFromArray: RecordConditionWhere = buildDateComparableExpr(
          field,
          sql`NULLIF(elem, 'null')::timestamptz`,
          compareAsDateOnly
        );
        if (operator === '>') {
          return ok(sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE ${leftExprFromArray} > ${rightExpr}
          )`);
        }
        if (operator === '>=') {
          return ok(sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE ${leftExprFromArray} >= ${rightExpr}
          )`);
        }
        if (operator === '<') {
          return ok(sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
            WHERE ${leftExprFromArray} < ${rightExpr}
          )`);
        }
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${leftExprFromArray} <= ${rightExpr}
        )`);
      }
      if (operator === '>') return ok(sql`${leftExpr} > ${rightExpr}`);
      if (operator === '>=') return ok(sql`${leftExpr} >= ${rightExpr}`);
      if (operator === '<') return ok(sql`${leftExpr} < ${rightExpr}`);
      return ok(sql`${leftExpr} <= ${rightExpr}`);
    }

    const dateValue = yield* resolveDateValue(value);
    const range = yield* resolveDateRange(dateValue, resolveDateFormatting(field));
    const boundary = operator === '>' || operator === '<=' ? range.end : range.start;
    const right = sql`${boundary}`;
    if (isMultiple || fieldIsJson(field)) {
      const normalizedArray = normalizeToJsonArray(columnRef);
      const leftExprFromArray: RecordConditionWhere = sql`NULLIF(elem, 'null')::timestamptz`;
      const rightExpr: RecordConditionWhere = right;
      if (operator === '>') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${leftExprFromArray} > ${rightExpr}
        )`);
      }
      if (operator === '>=') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${leftExprFromArray} >= ${rightExpr}
        )`);
      }
      if (operator === '<') {
        return ok(sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
          WHERE ${leftExprFromArray} < ${rightExpr}
        )`);
      }
      return ok(sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
        WHERE ${leftExprFromArray} <= ${rightExpr}
      )`);
    }
    if (operator === '>') return ok(sql`${columnRef} > ${right}`);
    if (operator === '>=') return ok(sql`${columnRef} >= ${right}`);
    if (operator === '<') return ok(sql`${columnRef} < ${right}`);
    return ok(sql`${columnRef} <= ${right}`);
  });
};

const buildIsWithinCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  tableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const dateValue = yield* resolveDateValue(value);
    const range = yield* resolveDateRange(dateValue, resolveDateFormatting(field));
    // v1 parity: an inverted dateRange (start > end) is skipped, not an error
    if (dateValue.mode() === 'dateRange' && Date.parse(range.start) > Date.parse(range.end)) {
      return ok(sql`true`);
    }
    const columnRef = column.reference;
    const isMultiple = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));
    if (isMultiple || fieldIsJson(field)) {
      const normalizedArray = normalizeToJsonArray(columnRef);
      const leftExprFromArray: RecordConditionWhere = sql`NULLIF(elem, 'null')::timestamptz`;
      const startExpr: RecordConditionWhere = sql`${range.start}`;
      const endExpr: RecordConditionWhere = sql`${range.end}`;
      return ok(sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
        WHERE ${leftExprFromArray} BETWEEN ${startExpr} AND ${endExpr}
      )`);
    }
    return ok(sql`${columnRef} between ${range.start} and ${range.end}`);
  });
};

const buildListCondition = (
  field: core.Field,
  value: core.RecordConditionValue | undefined,
  kind: ListOperatorKind,
  tableAlias?: string,
  hostTableAlias?: string
): Result<RecordConditionWhere, DomainError> => {
  return safeTry<RecordConditionWhere, DomainError>(function* () {
    if (!value)
      return err(core.domainError.unexpected({ message: 'Record condition requires value' }));
    const column = yield* resolveColumn(field, tableAlias);
    const isMultiple = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));
    const isUserOrLinkLike = fieldIsUserOrLink(field) || fieldIsLookupWithUserOrLinkInner(field);
    const columnRef = column.reference;

    if (core.isRecordConditionFieldReferenceValue(value)) {
      const referenceField = value.field();
      const referenceColumn = yield* resolveColumn(referenceField, hostTableAlias ?? tableAlias);
      const referenceColumnRef = referenceColumn.reference;
      const referenceIsMultiple = isArrayLikeOutputField(
        referenceField,
        yield* fieldIsMultiple(referenceField)
      );
      const referenceIsUserLike =
        fieldIsUserOrLink(referenceField) || fieldIsLookupWithUserOrLinkInner(referenceField);

      const selfArray = isUserOrLinkLike
        ? buildUserLinkIdArray(columnRef, isMultiple)
        : sql`jsonb_path_query_array(
              ${isMultiple ? normalizeToJsonArray(columnRef) : sql`COALESCE(to_jsonb(${columnRef}), 'null'::jsonb)`},
              ${sql.raw(isMultiple ? "'$[*]'" : "'$'")}
            )`;
      const referenceArray = referenceIsUserLike
        ? buildUserLinkIdArray(referenceColumnRef, referenceIsMultiple)
        : sql`jsonb_path_query_array(
              ${referenceIsMultiple ? normalizeToJsonArray(referenceColumnRef) : sql`COALESCE(to_jsonb(${referenceColumnRef}), 'null'::jsonb)`},
              ${sql.raw(referenceIsMultiple ? "'$[*]'" : "'$'")}
            )`;
      const referenceTextArray = buildJsonbTextArray(referenceArray);

      if (kind === 'any') return ok(sql`jsonb_exists_any(${selfArray}, ${referenceTextArray})`);
      if (kind === 'none')
        return ok(
          sql`NOT jsonb_exists_any(COALESCE(${selfArray}, '[]'::jsonb), ${referenceTextArray})`
        );
      if (kind === 'all') return ok(sql`${selfArray} @> ${referenceArray}`);
      if (kind === 'exact')
        return ok(sql`(${selfArray} @> ${referenceArray}) and (${referenceArray} @> ${selfArray})`);
      return ok(
        sql`NOT ((${selfArray} @> ${referenceArray}) and (${referenceArray} @> ${selfArray}))`
      );
    }

    const values = yield* resolveListValues(value);
    if (values.length === 0)
      return err(core.domainError.unexpected({ message: 'Record condition requires list values' }));
    const textValues = values.map(String);

    if (isUserOrLinkLike) {
      if (!isMultiple) {
        const leftId = sql`jsonb_extract_path_text(COALESCE(to_jsonb(${columnRef}), '{}'::jsonb), 'id')`;
        const list = sql.join(textValues.map((entry) => sql`${entry}`));
        const isNegative = kind === 'none' || kind === 'notExact';
        return ok(
          isNegative ? sql`COALESCE(${leftId}, '') not in (${list})` : sql`${leftId} in (${list})`
        );
      }

      const ids = sql`jsonb_path_query_array(${normalizeToJsonArray(columnRef)}, '$[*].id')`;
      const idsWithFallback = sql`jsonb_path_query_array(${normalizeToJsonArray(columnRef)}, '$[*].id')`;
      const textArray = sql`ARRAY[${sql.join(textValues.map((entry) => sql`${entry}`))}]::text[]`;
      const valueArray = sql`ARRAY[${sql.join(textValues.map((entry) => sql`${entry}`))}]`;
      const jsonbArray = sql`to_jsonb(${valueArray})`;

      if (kind === 'any') return ok(sql`jsonb_exists_any(${ids}, ${textArray})`);
      if (kind === 'none') return ok(sql`NOT jsonb_exists_any(${idsWithFallback}, ${textArray})`);
      if (kind === 'all') return ok(sql`jsonb_exists_all(${ids}, ${textArray})`);
      if (kind === 'exact') return ok(sql`(${ids} @> ${jsonbArray}) and (${jsonbArray} @> ${ids})`);
      return ok(
        sql`(NOT ((${idsWithFallback} @> ${jsonbArray}) and (${jsonbArray} @> ${idsWithFallback})) OR ${columnRef} IS NULL)`
      );
    }

    if (!isMultiple) {
      const list = sql.join(values.map((entry) => sql`${entry}`));
      const isNegative = kind === 'none' || kind === 'notExact';
      if (isNegative) {
        // Use COALESCE to match v1 behavior: NULL values should pass "not in" checks.
        // Without COALESCE, `NULL NOT IN (...)` returns NULL (falsy) and excludes the row,
        // but v1 treats NULL as '' which passes the NOT IN check.
        return ok(sql`coalesce(${columnRef}, '') not in (${list})`);
      }
      return ok(sql`${columnRef} in (${list})`);
    }

    const textArray = sql`array[${sql.join(textValues.map((entry) => sql`${entry}`))}]`;
    const valueArray = sql`array[${sql.join(values.map((entry) => sql`${entry}`))}]`;
    const jsonbColumn = isMultiple ? normalizeToJsonArray(columnRef) : sql`to_jsonb(${columnRef})`;
    const jsonbArray = sql`to_jsonb(${valueArray})`;

    if (kind === 'any') return ok(sql`${jsonbColumn} ?| ${textArray}`);
    if (kind === 'none') {
      // normalizeToJsonArray already maps NULL to [] and works for scalar lookup TEXT columns.
      return ok(sql`not (${jsonbColumn} ?| ${textArray})`);
    }
    if (kind === 'all') return ok(sql`${jsonbColumn} ?& ${textArray}`);
    if (kind === 'exact') {
      return ok(sql`(${jsonbColumn} @> ${jsonbArray}) and (${jsonbColumn} <@ ${jsonbArray})`);
    }
    // notExact: normalized NULL values compare as [] so they remain in negative filter results.
    return ok(sql`not ((${jsonbColumn} @> ${jsonbArray}) and (${jsonbColumn} <@ ${jsonbArray}))`);
  });
};

const HOST_CONDITION_ALIAS = 'hs';

export class TableRecordConditionWhereVisitor
  extends core.AbstractSpecFilterVisitor<RecordConditionWhere>
  implements core.ITableRecordConditionSpecVisitor<RecordConditionWhere>
{
  private readonly tableAlias: string | undefined;
  private readonly hostTableAlias: string | undefined;
  private readonly typeValidationStrategy: IPgTypeValidationStrategy | undefined;

  constructor(options?: TableRecordConditionWhereVisitorOptions) {
    super();
    this.tableAlias = options?.tableAlias;
    this.hostTableAlias = options?.hostTableAlias;
    this.typeValidationStrategy = options?.typeValidationStrategy;
  }

  clone(): this {
    return new TableRecordConditionWhereVisitor({
      tableAlias: this.tableAlias,
      hostTableAlias: this.hostTableAlias,
      typeValidationStrategy: this.typeValidationStrategy,
    }) as this;
  }

  and(left: RecordConditionWhere, right: RecordConditionWhere): RecordConditionWhere {
    return sql`(${left}) and (${right})`;
  }

  or(left: RecordConditionWhere, right: RecordConditionWhere): RecordConditionWhere {
    return sql`(${left}) or (${right})`;
  }

  not(inner: RecordConditionWhere): RecordConditionWhere {
    return sql`not (${inner})`;
  }

  visitRecordById(spec: core.RecordByIdSpec): Result<RecordConditionWhere, DomainError> {
    const column = this.tableAlias ? `${this.tableAlias}.__id` : '__id';
    return this.addCondition(sql`${sql.ref(column)} = ${spec.recordId().toString()}`);
  }

  visitRecordByIds(spec: core.RecordByIdsSpec): Result<RecordConditionWhere, DomainError> {
    const column = this.tableAlias ? `${this.tableAlias}.__id` : '__id';
    const ids = spec.recordIds().map((recordId) => recordId.toString());
    if (ids.length === 0) {
      return this.addCondition(sql`1 = 0`);
    }
    // One array parameter however many ids, so ids joined with a filter's own parameters stay
    // within PostgreSQL's 65,535 parameters per statement.
    return this.addCondition(sql`${sql.ref(column)} = any(${sql.val(ids)}::text[])`);
  }

  visitIncomingLinkSelected(
    spec: core.IncomingLinkSelectedSpec
  ): Result<RecordConditionWhere, DomainError> {
    const currentIdColumn = this.tableAlias ? `${this.tableAlias}.__id` : '__id';
    const currentSelfColumn = this.tableAlias
      ? `${this.tableAlias}.${spec.selfKeyName()}`
      : spec.selfKeyName();
    const hostCondition = spec.hostCondition();
    const hostTableName = spec.hostTableName();

    if (hostCondition && hostTableName) {
      return this.addConditionResult(
        this.buildHostCondition(hostCondition).map((hostWhere) => {
          if (spec.mode() === 'currentColumnNotNull') {
            // the current row's self column holds the referencing host record id
            return sql`exists (
              select 1
              from ${sql.table(hostTableName)} as ${sql.ref(HOST_CONDITION_ALIAS)}
              where ${sql.ref(`${HOST_CONDITION_ALIAS}.__id`)} = ${sql.ref(currentSelfColumn)}
                and (${hostWhere})
            )`;
          }
          // fk host row (host table itself, or a junction row) -> host record via selfKeyName
          return sql`exists (
            select 1
            from ${sql.table(spec.fkHostTableName()!)} as h
            join ${sql.table(hostTableName)} as ${sql.ref(HOST_CONDITION_ALIAS)}
              on ${sql.ref(`${HOST_CONDITION_ALIAS}.__id`)} = ${sql.ref(`h.${spec.selfKeyName()}`)}
            where ${sql.ref(`h.${spec.foreignKeyName()!}`)} = ${sql.ref(currentIdColumn)}
              and (${hostWhere})
          )`;
        })
      );
    }

    if (spec.mode() === 'currentColumnNotNull') {
      return this.addCondition(sql`${sql.ref(currentSelfColumn)} is not null`);
    }

    return this.addCondition(
      sql`exists (
        select 1
        from ${sql.table(spec.fkHostTableName()!)} as h
        where ${sql.ref(`h.${spec.foreignKeyName()!}`)} = ${sql.ref(currentIdColumn)}
      )`
    );
  }

  // Render a host-record condition against the aliased host table of a nested
  // EXISTS; the nested visitor gets its own alias so host and current columns
  // cannot be confused.
  private buildHostCondition(
    hostCondition: core.IncomingLinkHostCondition
  ): Result<RecordConditionWhere, DomainError> {
    const hostVisitor = new TableRecordConditionWhereVisitor({
      tableAlias: HOST_CONDITION_ALIAS,
      typeValidationStrategy: this.typeValidationStrategy,
    });
    return hostCondition.accept(hostVisitor).andThen(() => hostVisitor.where());
  }

  visitIncomingLinkCandidate(
    spec: core.IncomingLinkCandidateSpec
  ): Result<RecordConditionWhere, DomainError> {
    const currentIdColumn = this.tableAlias ? `${this.tableAlias}.__id` : '__id';
    const currentSelfColumn = this.tableAlias
      ? `${this.tableAlias}.${spec.selfKeyName()}`
      : spec.selfKeyName();
    const hostRecordId = spec.hostRecordId()?.toString();

    if (spec.mode() === 'currentColumnAvailable') {
      if (!hostRecordId) {
        return this.addCondition(sql`${sql.ref(currentSelfColumn)} is null`);
      }
      return this.addCondition(
        sql`(${sql.ref(currentSelfColumn)} is null or ${sql.ref(currentSelfColumn)} = ${hostRecordId})`
      );
    }

    const hostRecordExclusion = hostRecordId
      ? sql`and ${sql.ref(`h.${spec.selfKeyName()}`)} <> ${hostRecordId}`
      : sql``;

    if (spec.mode() === 'hostReferenceAvailable') {
      return this.addCondition(
        sql`not exists (
          select 1
          from ${sql.table(spec.fkHostTableName()!)} as h
          where ${sql.ref(`h.${spec.foreignKeyName()!}`)} is not null
            and ${sql.ref(`h.${spec.foreignKeyName()!}`)} = ${sql.ref(currentIdColumn)}
            ${hostRecordExclusion}
        )`
      );
    }

    return this.addCondition(
      sql`not exists (
        select 1
        from ${sql.table(spec.fkHostTableName()!)} as h
        where ${sql.ref(`h.${spec.foreignKeyName()!}`)} = ${sql.ref(currentIdColumn)}
          ${hostRecordExclusion}
      )`
    );
  }

  visitSingleLineTextIs(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitSingleLineTextIsNot(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitSingleLineTextContains(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitSingleLineTextDoesNotContain(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitSingleLineTextIsEmpty(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitSingleLineTextIsNotEmpty(
    spec: core.SingleLineTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitLongTextIs(spec: core.LongTextConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitLongTextIsNot(spec: core.LongTextConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitLongTextContains(
    spec: core.LongTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitLongTextDoesNotContain(
    spec: core.LongTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitLongTextIsEmpty(
    spec: core.LongTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitLongTextIsNotEmpty(
    spec: core.LongTextConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitButtonIs(spec: core.ButtonConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitButtonIsNot(spec: core.ButtonConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitButtonContains(spec: core.ButtonConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitButtonDoesNotContain(
    spec: core.ButtonConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitButtonIsEmpty(spec: core.ButtonConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitButtonIsNotEmpty(spec: core.ButtonConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitNumberIs(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitNumberIsNot(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitNumberIsGreater(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>');
  }

  visitNumberIsGreaterEqual(
    spec: core.NumberConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>=');
  }

  visitNumberIsLess(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<');
  }

  visitNumberIsLessEqual(
    spec: core.NumberConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<=');
  }

  visitNumberIsEmpty(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitNumberIsNotEmpty(spec: core.NumberConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitRatingIs(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitRatingIsNot(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitRatingIsGreater(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>');
  }

  visitRatingIsGreaterEqual(
    spec: core.RatingConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>=');
  }

  visitRatingIsLess(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<');
  }

  visitRatingIsLessEqual(
    spec: core.RatingConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<=');
  }

  visitRatingIsEmpty(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitRatingIsNotEmpty(spec: core.RatingConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitCheckboxIs(spec: core.CheckboxConditionSpec): Result<RecordConditionWhere, DomainError> {
    // Checkbox fields store NULL for unchecked (not false).
    // When filtering for "is false/unchecked", we must match both false AND NULL
    // to align with v1 behavior.
    const value = spec.value();
    if (value && core.isRecordConditionLiteralValue(value) && value.toValue() === false) {
      return this.applyCheckboxUncheckedCondition(spec.field());
    }
    return this.applyIs(spec.field(), spec.value());
  }

  visitDateIs(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitDateIsNot(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitDateIsWithIn(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsWithin(spec.field(), spec.value());
  }

  visitDateIsBefore(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<');
  }

  visitDateIsAfter(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>');
  }

  visitDateIsOnOrBefore(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<=');
  }

  visitDateIsOnOrAfter(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>=');
  }

  visitDateIsEmpty(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitDateIsNotEmpty(spec: core.DateConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitSingleSelectIs(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitSingleSelectIsNot(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitSingleSelectIsAnyOf(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitSingleSelectIsNoneOf(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitSingleSelectIsEmpty(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitSingleSelectIsNotEmpty(
    spec: core.SingleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitMultipleSelectHasAnyOf(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitMultipleSelectHasAllOf(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitMultipleSelectIsExactly(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitMultipleSelectIsNotExactly(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitMultipleSelectHasNoneOf(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitMultipleSelectIsEmpty(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitMultipleSelectIsNotEmpty(
    spec: core.MultipleSelectConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitAttachmentIsEmpty(
    spec: core.AttachmentConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitAttachmentIsNotEmpty(
    spec: core.AttachmentConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitUserIs(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitUserIsNot(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitUserIsAnyOf(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitUserIsNoneOf(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitUserHasAnyOf(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitUserHasAllOf(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitUserIsExactly(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitUserIsNotExactly(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitUserHasNoneOf(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitUserIsEmpty(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitUserIsNotEmpty(spec: core.UserConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitLinkIs(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitLinkIsNot(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitLinkIsAnyOf(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitLinkIsNoneOf(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitLinkHasAnyOf(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitLinkHasAllOf(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitLinkIsExactly(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitLinkIsNotExactly(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitLinkHasNoneOf(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitLinkContains(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitLinkDoesNotContain(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitLinkIsEmpty(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitLinkIsNotEmpty(spec: core.LinkConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitFormulaIs(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitFormulaIsNot(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitFormulaContains(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitFormulaDoesNotContain(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitFormulaIsEmpty(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitFormulaIsNotEmpty(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitFormulaIsGreater(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>');
  }

  visitFormulaIsGreaterEqual(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>=');
  }

  visitFormulaIsLess(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<');
  }

  visitFormulaIsLessEqual(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<=');
  }

  visitFormulaIsAnyOf(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitFormulaIsNoneOf(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitFormulaHasAnyOf(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitFormulaHasAllOf(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitFormulaIsNotExactly(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitFormulaHasNoneOf(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitFormulaIsExactly(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitFormulaIsWithIn(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsWithin(spec.field(), spec.value());
  }

  visitFormulaIsBefore(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<');
  }

  visitFormulaIsAfter(spec: core.FormulaConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>');
  }

  visitFormulaIsOnOrBefore(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<=');
  }

  visitFormulaIsOnOrAfter(
    spec: core.FormulaConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>=');
  }

  visitRollupIs(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitRollupIsNot(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitRollupContains(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitRollupDoesNotContain(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitRollupIsEmpty(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitRollupIsNotEmpty(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitRollupIsGreater(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>');
  }

  visitRollupIsGreaterEqual(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>=');
  }

  visitRollupIsLess(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<');
  }

  visitRollupIsLessEqual(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<=');
  }

  visitRollupIsAnyOf(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitRollupIsNoneOf(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitRollupHasAnyOf(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitRollupHasAllOf(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitRollupIsNotExactly(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitRollupHasNoneOf(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitRollupIsExactly(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitRollupIsWithIn(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyIsWithin(spec.field(), spec.value());
  }

  visitRollupIsBefore(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<');
  }

  visitRollupIsAfter(spec: core.RollupConditionSpec): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>');
  }

  visitRollupIsOnOrBefore(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<=');
  }

  visitRollupIsOnOrAfter(
    spec: core.RollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>=');
  }

  // ConditionalRollup condition specs - same behavior as Rollup
  visitConditionalRollupIs(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIs(spec.field(), spec.value());
  }

  visitConditionalRollupIsNot(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitConditionalRollupContains(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitConditionalRollupDoesNotContain(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitConditionalRollupIsEmpty(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitConditionalRollupIsNotEmpty(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitConditionalRollupIsGreater(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>');
  }

  visitConditionalRollupIsGreaterEqual(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '>=');
  }

  visitConditionalRollupIsLess(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<');
  }

  visitConditionalRollupIsLessEqual(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyNumericComparison(spec.field(), spec.value(), '<=');
  }

  visitConditionalRollupIsAnyOf(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitConditionalRollupIsNoneOf(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitConditionalRollupHasAnyOf(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitConditionalRollupHasAllOf(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitConditionalRollupIsNotExactly(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitConditionalRollupHasNoneOf(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitConditionalRollupIsExactly(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  visitConditionalRollupIsWithIn(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsWithin(spec.field(), spec.value());
  }

  visitConditionalRollupIsBefore(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<');
  }

  visitConditionalRollupIsAfter(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>');
  }

  visitConditionalRollupIsOnOrBefore(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '<=');
  }

  visitConditionalRollupIsOnOrAfter(
    spec: core.ConditionalRollupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDateComparison(spec.field(), spec.value(), '>=');
  }

  // ConditionalLookup condition specs - same behavior as Lookup (multi-select style)
  visitConditionalLookupIs(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    const field = spec.field();
    const value = spec.value();
    if (
      field.type().equals(core.FieldType.conditionalLookup()) &&
      value &&
      core.isRecordConditionLiteralValue(value) &&
      value.toValue() === false
    ) {
      const innerResult = (field as core.ConditionalLookupField).innerField();
      if (innerResult.isOk() && innerResult.value.type().equals(core.FieldType.checkbox())) {
        return this.applyCheckboxUncheckedCondition(field);
      }
    }
    return this.applyIs(field, value);
  }

  visitConditionalLookupIsNot(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNot(spec.field(), spec.value());
  }

  visitConditionalLookupContains(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyContains(spec.field(), spec.value());
  }

  visitConditionalLookupDoesNotContain(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyDoesNotContain(spec.field(), spec.value());
  }

  visitConditionalLookupIsEmpty(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsEmpty(spec.field());
  }

  visitConditionalLookupIsNotEmpty(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyIsNotEmpty(spec.field());
  }

  visitConditionalLookupIsAnyOf(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitConditionalLookupIsNoneOf(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitConditionalLookupHasAnyOf(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'any');
  }

  visitConditionalLookupHasAllOf(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'all');
  }

  visitConditionalLookupIsNotExactly(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'notExact');
  }

  visitConditionalLookupHasNoneOf(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'none');
  }

  visitConditionalLookupIsExactly(
    spec: core.ConditionalLookupConditionSpec
  ): Result<RecordConditionWhere, DomainError> {
    return this.applyListCondition(spec.field(), spec.value(), 'exact');
  }

  private addCondition(condition: RecordConditionWhere): Result<RecordConditionWhere, DomainError> {
    return safeTry<RecordConditionWhere, DomainError>(
      function* (this: TableRecordConditionWhereVisitor) {
        yield* this.addCond(condition);
        return ok(condition);
      }.bind(this)
    );
  }

  private addConditionResult(
    conditionResult: Result<RecordConditionWhere, DomainError>
  ): Result<RecordConditionWhere, DomainError> {
    return safeTry<RecordConditionWhere, DomainError>(
      function* (this: TableRecordConditionWhereVisitor) {
        const condition = yield* conditionResult;
        yield* this.addCond(condition);
        return ok(condition);
      }.bind(this)
    );
  }

  private applyCheckboxUncheckedCondition(
    field: core.Field
  ): Result<RecordConditionWhere, DomainError> {
    const alias = this.tableAlias;
    return this.addConditionResult(
      safeTry<RecordConditionWhere, DomainError>(function* () {
        const column = yield* resolveColumn(field, alias);
        const columnRef = column.reference;
        const isArrayLike = isArrayLikeOutputField(field, yield* fieldIsMultiple(field));
        if (isArrayLike || fieldIsJson(field)) {
          const normalizedArray = normalizeToJsonArray(columnRef);
          return ok(sql`(
            NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(${normalizedArray}) AS elem
              WHERE elem = 'true'
            )
            OR ${columnRef} IS NULL
          )`);
        }
        return ok(sql`(${columnRef} = false or ${columnRef} is null)`);
      })
    );
  }

  private applyIs(
    field: core.Field,
    value: core.RecordConditionValue | undefined
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildIsCondition(
        field,
        value,
        this.tableAlias,
        this.hostTableAlias,
        this.typeValidationStrategy
      )
    );
  }

  private applyIsNot(
    field: core.Field,
    value: core.RecordConditionValue | undefined
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildIsNotCondition(field, value, this.tableAlias, this.hostTableAlias)
    );
  }

  private applyContains(
    field: core.Field,
    value: core.RecordConditionValue | undefined
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildContainsCondition(field, value, false, this.tableAlias, this.hostTableAlias)
    );
  }

  private applyDoesNotContain(
    field: core.Field,
    value: core.RecordConditionValue | undefined
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildContainsCondition(field, value, true, this.tableAlias, this.hostTableAlias)
    );
  }

  private applyIsEmpty(field: core.Field): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(buildIsEmptyCondition(field, this.tableAlias));
  }

  private applyIsNotEmpty(field: core.Field): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(buildIsNotEmptyCondition(field, this.tableAlias));
  }

  private applyNumericComparison(
    field: core.Field,
    value: core.RecordConditionValue | undefined,
    operator: ComparisonOperator
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildNumericComparisonCondition(field, value, operator, this.tableAlias, this.hostTableAlias)
    );
  }

  private applyDateComparison(
    field: core.Field,
    value: core.RecordConditionValue | undefined,
    operator: ComparisonOperator
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildDateComparisonCondition(field, value, operator, this.tableAlias, this.hostTableAlias)
    );
  }

  private applyIsWithin(
    field: core.Field,
    value: core.RecordConditionValue | undefined
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(buildIsWithinCondition(field, value, this.tableAlias));
  }

  private applyListCondition(
    field: core.Field,
    value: core.RecordConditionValue | undefined,
    kind: ListOperatorKind
  ): Result<RecordConditionWhere, DomainError> {
    return this.addConditionResult(
      buildListCondition(field, value, kind, this.tableAlias, this.hostTableAlias)
    );
  }
}
