/* eslint-disable sonarjs/cognitive-complexity */
/* eslint-disable sonarjs/no-duplicate-string */
import {
  DateTimeFormatting,
  FieldType,
  TimeFormatting,
  type ConditionalLookupField,
  type LookupField,
  type Field,
} from '@teable/v2-core';

import { formatFieldValueAsStringSql } from './FieldFormattingSql';
import { buildFieldSqlMetadata } from './FieldSqlCoercionVisitor';
import { FormulaCompileBudget } from './FormulaCompileBudget';
import type { FormulaSqlPgBindings } from './FormulaSqlPgBindings';
import type { FormulaSqlPgTranslator } from './FormulaSqlPgTranslator';
import {
  buildErrorLiteral,
  extractFirstJsonScalarTextWithStrategy,
  extractJsonScalarText,
  normalizeToJsonArrayWithStrategy,
  safeJsonbWithStrategy,
  sqlStringLiteral,
  stringifyNormalizedJsonArray,
} from './PgSqlHelpers';
import type { IPgTypeValidationStrategy } from './PgTypeValidationStrategy';
import {
  buildErrorMessageSql,
  combineErrorConditions,
  guardValueSql,
  makeExpr,
  type SqlExpr,
  type SqlValueType,
  type SqlStorageKind,
} from './SqlExpression';
import { mapTimeZoneToPg } from './TimeZonePgMapping';

export interface CoercedSwitchResults {
  results: SqlExpr[];
  defaultResult?: SqlExpr;
  type: SqlValueType;
  isArray: boolean;
  storageKind?: SqlStorageKind;
}

type DateAddUnit =
  | 'millisecond'
  | 'year'
  | 'quarter'
  | 'month'
  | 'week'
  | 'day'
  | 'hour'
  | 'minute'
  | 'second';
type DatetimeDiffUnit =
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year';
type IsSameUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute' | 'second';
type DateCompareUnit =
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year';

export const DATE_ADD_UNIT_ALIASES: Record<string, DateAddUnit> = {
  millisecond: 'millisecond',
  milliseconds: 'millisecond',
  ms: 'millisecond',
  year: 'year',
  years: 'year',
  quarter: 'quarter',
  quarters: 'quarter',
  month: 'month',
  months: 'month',
  week: 'week',
  weeks: 'week',
  day: 'day',
  days: 'day',
  hour: 'hour',
  hours: 'hour',
  minute: 'minute',
  minutes: 'minute',
  min: 'minute',
  mins: 'minute',
  second: 'second',
  seconds: 'second',
  s: 'second',
  sec: 'second',
  secs: 'second',
  h: 'hour',
  hr: 'hour',
  hrs: 'hour',
};

export const DATETIME_DIFF_UNIT_ALIASES: Record<string, DatetimeDiffUnit> = {
  millisecond: 'millisecond',
  milliseconds: 'millisecond',
  ms: 'millisecond',
  second: 'second',
  seconds: 'second',
  s: 'second',
  sec: 'second',
  secs: 'second',
  minute: 'minute',
  minutes: 'minute',
  min: 'minute',
  mins: 'minute',
  m: 'minute',
  hour: 'hour',
  hours: 'hour',
  h: 'hour',
  hr: 'hour',
  hrs: 'hour',
  day: 'day',
  days: 'day',
  week: 'week',
  weeks: 'week',
  month: 'month',
  months: 'month',
  quarter: 'quarter',
  quarters: 'quarter',
  year: 'year',
  years: 'year',
};

export const DATE_COMPARE_UNIT_ALIASES: Record<string, DateCompareUnit> = {
  millisecond: 'millisecond',
  milliseconds: 'millisecond',
  ms: 'millisecond',
  second: 'second',
  seconds: 'second',
  s: 'second',
  sec: 'second',
  secs: 'second',
  minute: 'minute',
  minutes: 'minute',
  min: 'minute',
  mins: 'minute',
  m: 'minute',
  hour: 'hour',
  hours: 'hour',
  h: 'hour',
  hr: 'hour',
  hrs: 'hour',
  day: 'day',
  days: 'day',
  d: 'day',
  week: 'week',
  weeks: 'week',
  w: 'week',
  month: 'month',
  months: 'month',
  quarter: 'quarter',
  quarters: 'quarter',
  q: 'quarter',
  year: 'year',
  years: 'year',
  y: 'year',
};

export const DATE_COMPARE_UNIT_SQL = Object.keys(DATE_COMPARE_UNIT_ALIASES)
  .map((unit) => `'${unit}'`)
  .join(', ');

export const IS_SAME_UNIT_ALIASES: Record<string, IsSameUnit> = {
  year: 'year',
  years: 'year',
  month: 'month',
  months: 'month',
  week: 'week',
  weeks: 'week',
  day: 'day',
  days: 'day',
  hour: 'hour',
  hours: 'hour',
  h: 'hour',
  hr: 'hour',
  hrs: 'hour',
  minute: 'minute',
  minutes: 'minute',
  min: 'minute',
  mins: 'minute',
  second: 'second',
  seconds: 'second',
  s: 'second',
  sec: 'second',
  secs: 'second',
};

const JSON_OBJECT_FIELD_TYPES = new Set(['button', 'link']);
const JSON_ARRAY_OBJECT_FIELD_TYPES = new Set(['user', 'attachment']);
const JSON_ARRAY_SCALAR_FIELD_TYPES = new Set(['multipleSelect']);
const SCALAR_STRING_FIELD_TYPES = new Set([
  'singleLineText',
  'longText',
  'singleSelect',
  'createdBy',
  'lastModifiedBy',
  'formula',
]);
const NON_DATETIME_FIELD_TYPES = new Set([
  'singleSelect',
  'multipleSelect',
  'createdBy',
  'lastModifiedBy',
  'user',
  'attachment',
  'button',
  'link',
]);

const DATE_ADD_INTERVALS: Record<DateAddUnit, string> = {
  millisecond: "INTERVAL '1 millisecond'",
  year: "INTERVAL '1 year'",
  quarter: "INTERVAL '3 month'",
  month: "INTERVAL '1 month'",
  week: "INTERVAL '1 week'",
  day: "INTERVAL '1 day'",
  hour: "INTERVAL '1 hour'",
  minute: "INTERVAL '1 minute'",
  second: "INTERVAL '1 second'",
};

export const DATE_ADD_UNIT_SQL = Object.keys(DATE_ADD_UNIT_ALIASES)
  .map((unit) => `'${unit}'`)
  .join(', ');
export const DATETIME_DIFF_UNIT_SQL = Object.keys(DATETIME_DIFF_UNIT_ALIASES)
  .map((unit) => `'${unit}'`)
  .join(', ');
export const IS_SAME_UNIT_SQL = Object.keys(IS_SAME_UNIT_ALIASES)
  .map((unit) => `'${unit}'`)
  .join(', ');

export class FormulaSqlPgExpressionBuilder {
  protected readonly typeValidation: IPgTypeValidationStrategy;
  protected readonly budget: FormulaCompileBudget;

  constructor(
    protected readonly translator: FormulaSqlPgTranslator,
    private readonly bindings?: FormulaSqlPgBindings
  ) {
    this.typeValidation = translator.typeValidationStrategy;
    this.budget = bindings?.budget ?? new FormulaCompileBudget();
  }

  protected guardTextAllocation(
    maxBytes: number,
    valueSql: string,
    bytesSql: string,
    fromSql: string
  ): string {
    // Keep the size and error arguments row-dependent. An unselected CASE branch
    // must never fail during planning, even when all of its inputs are constants.
    // PostgreSQL reports 54000 before allocating the sentinel REPEAT result.
    return this.budget.sql`(SELECT CASE WHEN _text_size.bytes > ${maxBytes}
      THEN REPEAT('xx', CASE WHEN _text_size.bytes IS NOT NULL THEN 2147483647 ELSE 0 END)
      ELSE ${valueSql}
    END FROM ${fromSql}
    CROSS JOIN LATERAL (SELECT ${bytesSql} AS bytes OFFSET 0) AS _text_size)`;
  }

  protected budgetedConcat(parts: readonly string[], maxBytes: number): string {
    const columns = parts.map((part, index) => this.budget.sql`(${part})::text AS p${index}`);
    const values = parts.map((_, index) => this.budget.sql`_concat.p${index}`);
    const sizes = values.map(
      (value) => this.budget.sql`COALESCE(OCTET_LENGTH(${value}), 0)::bigint`
    );
    const args = this.budget.join(values, ', ');
    // PostgreSQL accepts at most 100 ordinary function arguments.
    const concatArgs = values.length > 100 ? this.budget.sql`VARIADIC ARRAY[${args}]` : args;
    return this.guardTextAllocation(
      maxBytes,
      this.budget.sql`CONCAT(${concatArgs})`,
      this.budget.join(sizes, ' + '),
      this.budget.sql`(SELECT ${this.budget.join(columns, ', ')} OFFSET 0) AS _concat`
    );
  }

  private internScalarExtract(expr: SqlExpr, buildExtractSql: () => string): string {
    // Field extracts are correlated with the input row. Element-local extracts
    // inside an aggregate must remain in that aggregate's scope.
    return this.bindings && expr.field ? this.bindings.bind(buildExtractSql()) : buildExtractSql();
  }

  protected formulaTimeZone(): string {
    return this.translator.timeZone ?? 'utc';
  }

  protected formulaTimeZoneSql(): string {
    return sqlStringLiteral(mapTimeZoneToPg(this.formulaTimeZone()), this.budget);
  }

  protected applyFormulaTimeZone(valueSql: string): string {
    return this.budget.sql`(${valueSql}) AT TIME ZONE ${this.formulaTimeZoneSql()}`;
  }

  protected interpretTimestampInFormulaTimeZone(valueSql: string): string {
    return this.budget.sql`(${valueSql})::timestamp AT TIME ZONE ${this.formulaTimeZoneSql()}`;
  }

  protected isLocalDatetimeText(textSql: string): string {
    // A trailing -DD belongs to the date. For local clock text, require the
    // clock to follow the date directly, with no intervening or trailing zone.
    const dateOnly = this.budget
      .sql`(${textSql} ~ '^[[:space:]]*([0-9]{8}|[0-9]{1,4}[-./][0-9]{1,2}[-./][0-9]{1,4})[[:space:]]*$')`;
    const localClock = this.budget
      .sql`(${textSql} ~* '[0-9][[:space:]T]+[0-9]{1,2}:[0-9]{2}(:[0-9]{1,2})?([.][0-9]+)?( *[AP]M)?[[:space:]]*$')`;
    return this.budget.sql`(${dateOnly} OR ${localClock})`;
  }

  public applyUnaryOp(kind: 'minus' | 'not', operand: SqlExpr): SqlExpr {
    if (kind === 'minus') {
      const numeric = this.coerceToNumber(operand, 'unary_minus');
      const errorCondition = numeric.errorConditionSql;
      const valueSql = guardValueSql(
        this.budget.sql`(-(${numeric.valueSql}))`,
        errorCondition,
        this.budget
      );
      return makeExpr(
        valueSql,
        'number',
        false,
        errorCondition,
        numeric.errorMessageSql,
        numeric.field
      );
    }
    if (kind === 'not') {
      const boolExpr = this.coerceToBoolean(operand);
      const valueSql = guardValueSql(
        this.budget.sql`(NOT ${boolExpr.valueSql})`,
        boolExpr.errorConditionSql,
        this.budget
      );
      return makeExpr(
        valueSql,
        'boolean',
        false,
        boolExpr.errorConditionSql,
        boolExpr.errorMessageSql,
        boolExpr.field
      );
    }
    return makeExpr(
      'NULL',
      'unknown',
      false,
      'TRUE',
      buildErrorLiteral('INTERNAL', 'unexpected', this.budget)
    );
  }

  public applyBinaryOp(operator: string, left: SqlExpr, right: SqlExpr): SqlExpr {
    switch (operator) {
      case '+':
        return this.handlePlus(left, right);
      case '-':
        return this.handleMinus(left, right);
      case '*':
        return this.handleNumericOp('*', left, right, 'multiply');
      case '/':
        return this.handleDivision(left, right);
      case '%':
        return this.handleModulo(left, right);
      case '=':
        return this.handleComparison('=', left, right);
      case '<>':
        return this.handleComparison('<>', left, right);
      case '>':
        return this.handleComparison('>', left, right);
      case '>=':
        return this.handleComparison('>=', left, right);
      case '<':
        return this.handleComparison('<', left, right);
      case '<=':
        return this.handleComparison('<=', left, right);
      case 'OR':
        return this.handleLogicalOp('OR', left, right);
      case 'AND':
        return this.handleLogicalOp('AND', left, right);
      case '&':
        return this.applyStringConcat([left, right]);
      default:
        return makeExpr(
          'NULL',
          'unknown',
          false,
          'TRUE',
          buildErrorLiteral('INTERNAL', 'unexpected', this.budget)
        );
    }
  }
  protected handlePlus(left: SqlExpr, right: SqlExpr): SqlExpr {
    const leftScalar = this.unwrapArrayToScalar(left);
    const rightScalar = this.unwrapArrayToScalar(right);

    // Handle date + number = date (add days)
    if (leftScalar.valueType === 'datetime' && rightScalar.valueType === 'number') {
      return this.handleDatePlusDays(leftScalar, rightScalar);
    }
    if (leftScalar.valueType === 'number' && rightScalar.valueType === 'datetime') {
      return this.handleDatePlusDays(rightScalar, leftScalar);
    }

    if (leftScalar.valueType === 'number' && rightScalar.valueType === 'number') {
      return this.handleNumericOp('+', leftScalar, rightScalar, 'add');
    }

    return this.applyStringConcat([leftScalar, rightScalar]);
  }

  protected handleMinus(left: SqlExpr, right: SqlExpr): SqlExpr {
    const leftScalar = this.unwrapArrayToScalar(left);
    const rightScalar = this.unwrapArrayToScalar(right);

    // Handle date - number = date (subtract days)
    if (leftScalar.valueType === 'datetime' && rightScalar.valueType === 'number') {
      return this.handleDateMinusDays(leftScalar, rightScalar);
    }

    // Handle date - date = number (difference in days)
    if (leftScalar.valueType === 'datetime' && rightScalar.valueType === 'datetime') {
      return this.handleDateDiff(leftScalar, rightScalar);
    }

    return this.handleNumericOp('-', leftScalar, rightScalar, 'subtract');
  }

  protected handleDatePlusDays(dateExpr: SqlExpr, daysExpr: SqlExpr): SqlExpr {
    const dateDt = this.coerceToDatetime(dateExpr);
    const daysNum = this.coerceToNumber(daysExpr, 'date_arithmetic');

    const errorCondition = combineErrorConditions([dateDt, daysNum], this.budget);
    const errorMessage = buildErrorMessageSql(
      [dateDt, daysNum],
      buildErrorLiteral('TYPE', 'invalid_date_arithmetic', this.budget),
      this.budget
    );

    const valueSql = guardValueSql(
      this.budget.sql`(${dateDt.valueSql} + (${daysNum.valueSql}) * INTERVAL '1 day')`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'datetime', false, errorCondition, errorMessage);
  }

  protected handleDateMinusDays(dateExpr: SqlExpr, daysExpr: SqlExpr): SqlExpr {
    const dateDt = this.coerceToDatetime(dateExpr);
    const daysNum = this.coerceToNumber(daysExpr, 'date_arithmetic');

    const errorCondition = combineErrorConditions([dateDt, daysNum], this.budget);
    const errorMessage = buildErrorMessageSql(
      [dateDt, daysNum],
      buildErrorLiteral('TYPE', 'invalid_date_arithmetic', this.budget),
      this.budget
    );

    const valueSql = guardValueSql(
      this.budget.sql`(${dateDt.valueSql} - (${daysNum.valueSql}) * INTERVAL '1 day')`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'datetime', false, errorCondition, errorMessage);
  }

  protected handleDateDiff(leftDate: SqlExpr, rightDate: SqlExpr): SqlExpr {
    const leftDt = this.coerceToDatetime(leftDate);
    const rightDt = this.coerceToDatetime(rightDate);
    const errorCondition = combineErrorConditions([leftDt, rightDt], this.budget);
    const errorMessage = buildErrorMessageSql(
      [leftDt, rightDt],
      buildErrorLiteral('TYPE', 'invalid_date_arithmetic', this.budget),
      this.budget
    );

    // Return difference in days
    const valueSql = guardValueSql(
      this.budget.sql`(EXTRACT(EPOCH FROM ${leftDt.valueSql} - ${rightDt.valueSql}) / 86400)`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'number', false, errorCondition, errorMessage);
  }

  protected handleNumericOp(
    operator: string,
    left: SqlExpr,
    right: SqlExpr,
    reason: string
  ): SqlExpr {
    const leftNumber = this.coerceToNumber(left, reason);
    const rightNumber = this.coerceToNumber(right, reason);
    const errorCondition = combineErrorConditions([leftNumber, rightNumber], this.budget);
    const errorMessage = buildErrorMessageSql(
      [leftNumber, rightNumber],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );

    const leftValue = this.budget.sql`COALESCE(${leftNumber.valueSql}, 0)`;
    const rightValue = this.budget.sql`COALESCE(${rightNumber.valueSql}, 0)`;
    const valueSql = guardValueSql(
      this.budget.sql`(${leftValue} ${operator} ${rightValue})`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'number', false, errorCondition, errorMessage);
  }

  protected handleDivision(left: SqlExpr, right: SqlExpr): SqlExpr {
    const leftNumber = this.coerceToNumber(left, 'divide');
    const rightNumber = this.coerceToNumber(right, 'divide');

    const divZeroCondition = this.budget.sql`(${rightNumber.valueSql}) = 0`;
    const errorCondition = combineErrorConditions(
      [
        leftNumber,
        rightNumber,
        makeExpr(
          'NULL',
          'number',
          false,
          divZeroCondition,
          buildErrorLiteral('DIV0', 'division_by_zero', this.budget)
        ),
      ],
      this.budget
    );
    const errorMessage = buildErrorMessageSql(
      [
        leftNumber,
        rightNumber,
        makeExpr(
          'NULL',
          'number',
          false,
          divZeroCondition,
          buildErrorLiteral('DIV0', 'division_by_zero', this.budget)
        ),
      ],
      buildErrorLiteral('DIV0', 'division_by_zero', this.budget),
      this.budget
    );
    const numerator = this.budget.sql`COALESCE(${leftNumber.valueSql}, 0)`;
    const valueSql = guardValueSql(
      this.budget.sql`(${numerator} / ${rightNumber.valueSql})`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'number', false, errorCondition, errorMessage);
  }

  protected handleModulo(left: SqlExpr, right: SqlExpr): SqlExpr {
    const leftNumber = this.coerceToNumber(left, 'modulo');
    const rightNumber = this.coerceToNumber(right, 'modulo');
    const errorCondition = combineErrorConditions([leftNumber, rightNumber], this.budget);
    const errorMessage = buildErrorMessageSql(
      [leftNumber, rightNumber],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );

    const dividend = this.budget.sql`COALESCE(${leftNumber.valueSql}, 0)`;
    const divisor = rightNumber.valueSql;
    const valueSql = guardValueSql(
      this.budget
        .sql`(CASE WHEN ${divisor} IS NULL OR ${divisor} = 0 THEN NULL ELSE MOD((${dividend})::numeric, (${divisor})::numeric)::double precision END)`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'number', false, errorCondition, errorMessage);
  }

  public applyStringConcat(operands: readonly SqlExpr[]): SqlExpr {
    const parts = operands.map((operand) => this.coerceToStringForConcat(operand));
    const errorCondition = combineErrorConditions(parts, this.budget);
    const errorMessage = buildErrorMessageSql(
      parts,
      buildErrorLiteral('TYPE', 'cannot_cast_to_text', this.budget),
      this.budget
    );
    const maxBytes = this.translator.maxIntermediateTextBytes;
    const emptyText = sqlStringLiteral('', this.budget);
    const valueSql =
      maxBytes === undefined
        ? this.budget.sql`(${this.budget.join(
            parts.map(
              (part) => this.budget.sql`COALESCE(((${part.valueSql})::text), ${emptyText})`
            ),
            ' || '
          )})`
        : this.budgetedConcat(
            parts.map((part) => part.valueSql),
            maxBytes
          );
    return makeExpr(
      guardValueSql(valueSql, errorCondition, this.budget),
      'string',
      false,
      errorCondition,
      errorMessage
    );
  }

  protected coerceToStringForConcat(expr: SqlExpr): SqlExpr {
    if (expr.isArray) {
      return this.coerceToString(expr, false);
    }
    const treatAsDatetime = expr.valueType === 'datetime' || this.isDatetimeField(expr);
    if (!treatAsDatetime) {
      return this.coerceToString(expr, false);
    }
    return this.coerceDatetimeToStringForConcat(expr);
  }

  protected coerceDatetimeToStringForConcat(expr: SqlExpr): SqlExpr {
    const formatting = this.resolveDateTimeFormatting(expr.field);
    const timeZone = this.formulaTimeZone();
    const formattedSql = formatting
      ? formatFieldValueAsStringSql(
          expr.field,
          expr.valueSql,
          'datetime',
          timeZone,
          undefined,
          this.budget
        )
      : undefined;
    const fallbackSql = formattedSql ?? this.formatDatetimeForConcat(expr.valueSql, timeZone);
    return makeExpr(
      fallbackSql,
      'string',
      false,
      expr.errorConditionSql,
      expr.errorMessageSql,
      expr.field,
      'scalar'
    );
  }

  protected formatDatetimeForConcat(valueSql: string, timeZone: string): string {
    const tzSql = sqlStringLiteral(mapTimeZoneToPg(timeZone), this.budget);
    const maskSql = sqlStringLiteral('YYYY-MM-DD HH24:MI', this.budget);
    return this.budget.sql`TO_CHAR((${valueSql})::timestamptz AT TIME ZONE ${tzSql}, ${maskSql})`;
  }

  protected resolveDateTimeFormatting(field: Field | undefined): DateTimeFormatting | undefined {
    if (!field) return undefined;
    const formatting = (field as { formatting?: () => unknown }).formatting?.();
    if (formatting instanceof DateTimeFormatting) {
      return formatting;
    }
    const innerField = this.resolveLookupInnerFieldForFormatting(field);
    if (!innerField) return undefined;
    const innerFormatting = (innerField as { formatting?: () => unknown }).formatting?.();
    if (innerFormatting instanceof DateTimeFormatting) {
      return innerFormatting;
    }
    return undefined;
  }

  private resolveLookupInnerFieldForFormatting(field: Field): Field | null {
    if (field.type().equals(FieldType.lookup())) {
      const lookupField = field as LookupField;
      const innerFieldResult = lookupField.innerField();
      return innerFieldResult.isOk() ? innerFieldResult.value : null;
    }
    if (field.type().equals(FieldType.conditionalLookup())) {
      const conditionalField = field as ConditionalLookupField;
      const innerFieldResult = conditionalField.innerField();
      return innerFieldResult.isOk() ? innerFieldResult.value : null;
    }
    return null;
  }

  protected handleLogicalOp(operator: 'AND' | 'OR', left: SqlExpr, right: SqlExpr): SqlExpr {
    const leftBool = this.coerceToBoolean(left);
    const rightBool = this.coerceToBoolean(right);
    const errorCondition = combineErrorConditions([leftBool, rightBool], this.budget);
    const errorMessage = buildErrorMessageSql(
      [leftBool, rightBool],
      buildErrorLiteral('TYPE', 'cannot_cast_to_boolean', this.budget),
      this.budget
    );
    const valueSql = guardValueSql(
      this.budget.sql`(${leftBool.valueSql} ${operator} ${rightBool.valueSql})`,
      errorCondition,
      this.budget
    );
    return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
  }

  protected handleComparison(operator: string, left: SqlExpr, right: SqlExpr): SqlExpr {
    if (left.isArray || right.isArray) {
      const leftScalar = this.unwrapArrayToScalar(left);
      const rightScalar = this.unwrapArrayToScalar(right);
      return this.handleComparison(operator, leftScalar, rightScalar);
    }

    const leftType = left.valueType;
    const rightType = right.valueType;
    const errorCondition = combineErrorConditions([left, right], this.budget);
    const errorMessage = buildErrorMessageSql(
      [left, right],
      buildErrorLiteral('TYPE', 'invalid_comparison', this.budget),
      this.budget
    );

    // Handle boolean vs number comparison: coerce boolean to number (true=1, false=0)
    // This ensures {checkbox} = 1 works correctly (checkbox true -> 1, false -> 0)
    if (
      (leftType === 'boolean' && rightType === 'number') ||
      (leftType === 'number' && rightType === 'boolean')
    ) {
      const leftNum = this.coerceToNumber(left, 'comparison');
      const rightNum = this.coerceToNumber(right, 'comparison');
      const valueSql = guardValueSql(
        this.budget.sql`(${leftNum.valueSql} ${operator} ${rightNum.valueSql})`,
        combineErrorConditions([leftNum, rightNum, left, right], this.budget),
        this.budget
      );
      return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
    }

    if (leftType === 'number' && rightType === 'number') {
      const numericComparison = this.buildStrictNumericComparison(left, right, operator);
      const valueSql = guardValueSql(numericComparison, errorCondition, this.budget);
      return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
    }

    if (leftType === 'number' || rightType === 'number') {
      const numericComparison = this.buildLooseNumericComparison(left, right, operator);
      const valueSql = guardValueSql(numericComparison, errorCondition, this.budget);
      return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
    }

    if (leftType === 'datetime' || rightType === 'datetime') {
      const datetimeComparison = this.buildLooseDatetimeComparison(left, right, operator);
      const valueSql = guardValueSql(datetimeComparison, errorCondition, this.budget);
      return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
    }

    const leftText = this.coerceToString(left, false);
    const rightText = this.coerceToString(right, false);
    const emptyText = sqlStringLiteral('', this.budget);
    const leftValue = this.budget.sql`COALESCE(${leftText.valueSql}, ${emptyText})`;
    const rightValue = this.budget.sql`COALESCE(${rightText.valueSql}, ${emptyText})`;
    const valueSql = guardValueSql(
      this.budget.sql`(${leftValue} ${operator} ${rightValue})`,
      combineErrorConditions([leftText, rightText, left, right], this.budget),
      this.budget
    );
    return makeExpr(valueSql, 'boolean', false, errorCondition, errorMessage);
  }

  protected normalizeArrayExpr(expr: SqlExpr): string {
    // Optimize for lookup fields: they are always stored as JSON
    const innerFieldType = this.getLookupInnerFieldType(expr);
    if ((innerFieldType || this.isLookupArrayField(expr)) && expr.storageKind === 'array') {
      return this.normalizeLookupArrayExpr(expr);
    }

    // Nested ARRAY_* results already produce jsonb arrays. Re-running
    // normalizeToJsonArrayWithStrategy inlines the inner SQL through
    // pg_typeof / pg_input_is_valid and explodes statement size.
    if (
      expr.isArray &&
      expr.storageKind === 'json' &&
      (expr.field == null || expr.field.type().equals(FieldType.formula()))
    ) {
      return this.budget.sql`COALESCE((${expr.valueSql}), '[]'::jsonb)`;
    }

    // For known JSON storage array fields (attachment, user, multipleSelect, etc.),
    // check if this is a direct field reference (simple column access).
    // Direct references can use simplified cast; computed expressions need type validation.
    if (
      expr.storageKind === 'json' &&
      expr.isArray &&
      (this.isJsonArrayObjectField(expr) || this.isJsonArrayScalarField(expr))
    ) {
      // If valueSql is a simple column reference like "t"."ColName", use direct cast
      // These fields are stored as JSONB arrays in the database
      if (this.isDirectColumnReference(expr.valueSql)) {
        return this.budget
          .sql`COALESCE(NULLIF((${expr.valueSql})::jsonb, 'null'::jsonb), '[]'::jsonb)`;
      }
      // For computed expressions, need full type validation
      return normalizeToJsonArrayWithStrategy(expr.valueSql, this.typeValidation, this.budget);
    }
    const fieldType = this.getFieldTypeName(expr);
    if (
      expr.storageKind === 'scalar' &&
      expr.valueType !== 'string' &&
      expr.valueType !== 'unknown'
    ) {
      return this.budget.sql`(CASE
        WHEN ${expr.valueSql} IS NULL THEN '[]'::jsonb
        ELSE jsonb_build_array(to_jsonb(${expr.valueSql}))
      END)`;
    }
    if (
      expr.storageKind === 'scalar' &&
      expr.valueType === 'string' &&
      !expr.isArray &&
      fieldType &&
      SCALAR_STRING_FIELD_TYPES.has(fieldType)
    ) {
      return this.budget.sql`(CASE
        WHEN ${expr.valueSql} IS NULL THEN '[]'::jsonb
        ELSE jsonb_build_array(to_jsonb(${expr.valueSql}))
      END)`;
    }
    if (expr.storageKind === 'array' || expr.storageKind === 'json') {
      // For known JSON storage fields (attachment, user, etc.), use direct cast
      // safeJsonbWithStrategy is only needed for unknown/text columns
      const jsonValue =
        expr.storageKind === 'array'
          ? this.budget.sql`to_jsonb(${expr.valueSql})`
          : this.budget.sql`(${expr.valueSql})::jsonb`;
      return this.budget.sql`(CASE
        WHEN ${expr.valueSql} IS NULL THEN '[]'::jsonb
        WHEN jsonb_typeof(${jsonValue}) = 'array' THEN ${jsonValue}
        WHEN jsonb_typeof(${jsonValue}) = 'null' THEN '[]'::jsonb
        ELSE jsonb_build_array(${jsonValue})
      END)`;
    }
    return normalizeToJsonArrayWithStrategy(expr.valueSql, this.typeValidation, this.budget);
  }

  protected extractArrayScalarText(expr: SqlExpr): string {
    return this.internScalarExtract(expr, () => this.buildArrayScalarTextSql(expr));
  }

  private buildArrayScalarTextSql(expr: SqlExpr): string {
    if (expr.storageKind === 'array' || expr.storageKind === 'json') {
      const normalized = this.normalizeArrayExpr(expr);

      // For lookup fields, prefer innerField-aware extraction when available.
      if (this.isLookupArrayField(expr)) {
        const innerField = this.getLookupInnerField(expr);
        if (innerField) {
          if (innerField.type().equals(FieldType.formula())) {
            const metadataResult = buildFieldSqlMetadata(innerField);
            if (metadataResult.isOk()) {
              return this.extractProxiedLookupScalarText(
                normalized,
                metadataResult.value.valueType
              );
            }
          }
          return this.extractLookupScalarText(normalized, innerField.type().toString());
        }
        return this.extractProxiedLookupScalarText(normalized, expr.valueType);
      }

      if (this.isJsonArrayObjectField(expr)) {
        return this.buildFirstElementText(normalized, this.buildJsonObjectText('fe.elem'));
      }
      if (this.isJsonArrayScalarField(expr)) {
        return this.buildFirstElementText(normalized, "fe.elem #>> '{}'");
      }
      return this.budget.sql`(SELECT CASE
        WHEN fe.elem IS NULL OR jsonb_typeof(fe.elem) = 'null' THEN NULL
        ELSE ${extractJsonScalarText('fe.elem', this.budget)}
      END
      FROM (SELECT (${normalized} -> 0) AS elem) AS fe)`;
    }
    return extractFirstJsonScalarTextWithStrategy(expr.valueSql, this.typeValidation, this.budget);
  }

  /**
   * Extract scalar text from a proxied lookup field based on its valueType.
   * The valueType comes from the innerField, so we can use it directly without
   * additional type checking.
   */
  private extractProxiedLookupScalarText(normalizedJson: string, valueType: string): string {
    // Use 'lkp' alias to avoid conflicts with 'v' used in withValueAlias
    switch (valueType) {
      case 'number':
        return this.budget.sql`(SELECT CASE
          WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
          ELSE (lkp.elem #>> '{}')::numeric
        END
        FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
      case 'boolean':
        return this.budget.sql`(SELECT CASE
          WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
          WHEN (lkp.elem #>> '{}')::boolean THEN TRUE
          ELSE FALSE
        END
        FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
      case 'datetime':
      case 'string':
        // For datetime, extract as text - the actual conversion happens in coerceToDatetime
        return this.budget.sql`(SELECT CASE
          WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
          ELSE lkp.elem #>> '{}'
        END
        FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
      default:
        // For unknown types, detect JSON type at runtime and extract appropriately
        // This handles cases where innerField is not yet resolved (pending lookup fields)
        return this.budget.sql`(SELECT CASE
          WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
          WHEN jsonb_typeof(lkp.elem) = 'number' THEN (lkp.elem #>> '{}')::numeric::text
          WHEN jsonb_typeof(lkp.elem) = 'boolean' THEN (lkp.elem #>> '{}')
          ELSE lkp.elem #>> '{}'
        END
        FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }
  }

  /**
   * Extract scalar text from a lookup field based on its innerField type.
   * This optimizes SQL generation by using type-specific extraction logic.
   */
  protected extractLookupScalarText(normalizedJson: string, innerFieldType: string): string {
    // Use 'lkp' alias to avoid conflicts with 'v' used in withValueAlias
    // Button, link, and attachment types cannot be converted to scalar values
    if (
      innerFieldType === 'button' ||
      innerFieldType === 'link' ||
      innerFieldType === 'attachment'
    ) {
      return this.budget.sql`(SELECT NULL FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }

    // Number types: extract as numeric
    if (
      innerFieldType === 'number' ||
      innerFieldType === 'rating' ||
      innerFieldType === 'autoNumber'
    ) {
      return this.budget.sql`(SELECT CASE
        WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
        ELSE (lkp.elem #>> '{}')::numeric
      END
      FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }

    // Date types: extract as text (for unwrapArrayToScalar which always returns string type)
    // The actual datetime conversion happens in coerceToDatetime
    if (
      innerFieldType === 'date' ||
      innerFieldType === 'createdTime' ||
      innerFieldType === 'lastModifiedTime'
    ) {
      return this.budget.sql`(SELECT CASE
        WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
        ELSE lkp.elem #>> '{}'
      END
      FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }

    // Text types: extract as text
    if (
      innerFieldType === 'singleLineText' ||
      innerFieldType === 'longText' ||
      innerFieldType === 'singleSelect' ||
      innerFieldType === 'multipleSelect'
    ) {
      return this.budget.sql`(SELECT CASE
        WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
        ELSE lkp.elem #>> '{}'
      END
      FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }

    // Boolean type: extract as boolean
    if (innerFieldType === 'checkbox') {
      return this.budget.sql`(SELECT CASE
        WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
        WHEN (lkp.elem #>> '{}')::boolean THEN TRUE
        ELSE FALSE
      END
      FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
    }

    // User type: extract using object text extraction
    if (
      innerFieldType === 'user' ||
      innerFieldType === 'createdBy' ||
      innerFieldType === 'lastModifiedBy'
    ) {
      return this.buildFirstElementText(
        normalizedJson,
        this.buildJsonObjectText('lkp.elem'),
        'lkp'
      );
    }

    // Default: use generic extraction logic
    return this.budget.sql`(SELECT CASE
      WHEN lkp.elem IS NULL OR jsonb_typeof(lkp.elem) = 'null' THEN NULL
      ELSE ${extractJsonScalarText('lkp.elem', this.budget)}
    END
    FROM (SELECT (${normalizedJson} -> 0) AS elem) AS lkp)`;
  }

  protected stringifyArrayExpr(expr: SqlExpr, separator = ', '): string {
    const normalized = this.normalizeArrayExpr(expr);

    // Check if this is a lookup field with a known innerField type
    const innerField = this.getLookupInnerField(expr);
    if (innerField) {
      return this.stringifyLookupArrayExpr(normalized, innerField, separator);
    }

    if (this.isJsonArrayObjectField(expr)) {
      return this.stringifyNormalizedJsonArrayWithElement(
        normalized,
        this.buildJsonObjectText('elem'),
        separator
      );
    }
    if (this.isJsonArrayScalarField(expr)) {
      return this.stringifyNormalizedJsonArrayWithElement(normalized, "elem #>> '{}'", separator);
    }
    return stringifyNormalizedJsonArray(normalized, separator, this.budget);
  }

  /**
   * Stringify a lookup field array based on its innerField type.
   * This optimizes SQL generation by using type-specific extraction logic.
   */
  protected stringifyLookupArrayExpr(
    normalizedJson: string,
    innerField: Field,
    separator = ', '
  ): string {
    const innerFieldType = innerField.type().toString();

    // Button, link, and attachment types: extract as object text
    if (
      innerFieldType === 'button' ||
      innerFieldType === 'link' ||
      innerFieldType === 'attachment'
    ) {
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        this.buildJsonObjectText('elem'),
        separator
      );
    }

    // User types: extract as object text
    if (
      innerFieldType === 'user' ||
      innerFieldType === 'createdBy' ||
      innerFieldType === 'lastModifiedBy'
    ) {
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        this.buildJsonObjectText('elem'),
        separator
      );
    }

    // Text types: extract as text
    if (
      innerFieldType === 'singleLineText' ||
      innerFieldType === 'longText' ||
      innerFieldType === 'singleSelect' ||
      innerFieldType === 'multipleSelect'
    ) {
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        "elem #>> '{}'",
        separator
      );
    }

    // Number types: extract as text (for stringification)
    if (
      innerFieldType === 'number' ||
      innerFieldType === 'rating' ||
      innerFieldType === 'autoNumber'
    ) {
      const formatted = formatFieldValueAsStringSql(
        innerField,
        "elem #>> '{}'",
        'number',
        this.formulaTimeZone(),
        undefined,
        this.budget
      );
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        formatted ?? "(elem #>> '{}')::text",
        separator
      );
    }

    // Date types: extract as text (for stringification)
    // Note: For date types, we extract as text directly since stringification needs text
    if (
      innerFieldType === 'date' ||
      innerFieldType === 'createdTime' ||
      innerFieldType === 'lastModifiedTime'
    ) {
      const formatted = formatFieldValueAsStringSql(
        innerField,
        "elem #>> '{}'",
        'datetime',
        this.formulaTimeZone(),
        undefined,
        this.budget
      );
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        formatted ?? "elem #>> '{}'",
        separator
      );
    }

    // Boolean type: extract as text
    if (innerFieldType === 'checkbox') {
      return this.stringifyNormalizedJsonArrayWithElement(
        normalizedJson,
        "(elem #>> '{}')::text",
        separator
      );
    }

    // Default: use generic extraction logic
    return stringifyNormalizedJsonArray(normalizedJson, separator, this.budget);
  }

  protected unwrapArrayToScalar(expr: SqlExpr): SqlExpr {
    if (!expr.isArray) return expr;
    const scalarText = this.extractArrayScalarText(expr);
    const lookupValueType = this.resolveLookupScalarValueType(expr);
    const valueType =
      lookupValueType ??
      (expr.valueType === 'number' || expr.valueType === 'boolean' || expr.valueType === 'datetime'
        ? expr.valueType
        : 'string');
    return makeExpr(
      scalarText,
      valueType,
      false,
      expr.errorConditionSql,
      expr.errorMessageSql,
      expr.field,
      'scalar'
    );
  }

  protected coerceToString(
    expr: SqlExpr,
    applyFormatting = true,
    timeZoneOverride?: string
  ): SqlExpr {
    if (expr.isArray) {
      return makeExpr(
        this.stringifyArrayExpr(expr),
        'string',
        false,
        expr.errorConditionSql,
        expr.errorMessageSql,
        expr.field,
        'scalar'
      );
    }
    if (expr.storageKind === 'json') {
      const jsonbValue = this.budget.sql`to_jsonb(${expr.valueSql})`;
      const valueSql = this.internScalarExtract(expr, () =>
        this.isStructuredJsonField(expr)
          ? this.buildJsonObjectText(jsonbValue)
          : extractJsonScalarText(jsonbValue, this.budget)
      );
      return makeExpr(
        valueSql,
        'string',
        false,
        expr.errorConditionSql,
        expr.errorMessageSql,
        expr.field,
        'scalar'
      );
    }
    if (expr.valueType === 'string') return expr;
    if (applyFormatting) {
      const formattedSql = this.formatScalarForString(expr, timeZoneOverride);
      if (formattedSql) {
        return makeExpr(
          formattedSql,
          'string',
          false,
          expr.errorConditionSql,
          expr.errorMessageSql,
          expr.field,
          'scalar'
        );
      }
    }
    const valueSql = this.budget.sql`(${expr.valueSql})::text`;
    return makeExpr(
      valueSql,
      'string',
      false,
      expr.errorConditionSql,
      expr.errorMessageSql,
      expr.field,
      'scalar'
    );
  }

  protected formatScalarForString(expr: SqlExpr, timeZoneOverride?: string): string | undefined {
    const normalizeJsonScalar = expr.valueType === 'number' && expr.storageKind === 'json';
    return formatFieldValueAsStringSql(
      expr.field,
      expr.valueSql,
      expr.valueType,
      timeZoneOverride ?? this.formulaTimeZone(),
      { normalizeJsonScalar },
      this.budget
    );
  }

  private jsonScalarText(valueSql: string): string {
    const jsonValue = this.budget.sql`to_jsonb(${valueSql})`;
    return this.budget.sql`(CASE
      WHEN ${valueSql} IS NULL THEN NULL
      WHEN jsonb_typeof(${jsonValue}) = 'array' THEN ${jsonValue} ->> 0
      WHEN jsonb_typeof(${jsonValue}) = 'null' THEN NULL
      ELSE ${jsonValue} #>> '{}'
    END)`;
  }

  private jsonScalarNumber(valueSql: string): string {
    return this.budget.sql`(NULLIF(${this.jsonScalarText(valueSql)}, '')::double precision)`;
  }

  private jsonScalarBoolean(valueSql: string): string {
    return this.budget.sql`(NULLIF(${this.jsonScalarText(valueSql)}, '')::boolean)`;
  }

  private jsonScalarDatetime(valueSql: string): string {
    return this.budget.sql`(NULLIF(${this.jsonScalarText(valueSql)}, '')::timestamptz)`;
  }

  protected coerceToBoolean(expr: SqlExpr): SqlExpr {
    if (expr.isArray) {
      const normalizedArray = this.normalizeArrayExpr(expr);
      const valueSql = guardValueSql(
        this.budget.sql`(CASE
          WHEN ${normalizedArray} IS NULL OR jsonb_typeof(${normalizedArray}) = 'null' THEN FALSE
          WHEN jsonb_typeof(${normalizedArray}) = 'array' THEN jsonb_array_length(${normalizedArray}) > 0
          ELSE TRUE
        END)`,
        expr.errorConditionSql,
        this.budget
      );
      return makeExpr(
        valueSql,
        'boolean',
        false,
        expr.errorConditionSql,
        expr.errorMessageSql,
        expr.field
      );
    }
    const base = this.unwrapArrayToScalar(expr);
    if (base.valueType === 'boolean') {
      const booleanSql =
        base.storageKind === 'json' ? this.jsonScalarBoolean(base.valueSql) : base.valueSql;
      const valueSql = this.budget.sql`COALESCE(${booleanSql}, FALSE)`;
      return makeExpr(
        valueSql,
        'boolean',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    if (base.valueType === 'number') {
      const numberSql =
        base.storageKind === 'json' ? this.jsonScalarNumber(base.valueSql) : base.valueSql;
      const valueSql = this.budget
        .sql`(CASE WHEN ${numberSql} IS NULL THEN FALSE WHEN ${numberSql} <> 0 THEN TRUE ELSE FALSE END)`;
      return makeExpr(
        valueSql,
        'boolean',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    const textValue = this.coerceToString(base);
    const textSql = this.budget.sql`(${textValue.valueSql})::text`;
    const trimmed = this.budget.sql`BTRIM(${textSql})`;
    const valueSql = this.budget.sql`(CASE
      WHEN ${textValue.valueSql} IS NULL THEN FALSE
      WHEN ${trimmed} = '' THEN FALSE
      WHEN LOWER(${trimmed}) IN ('false','0','no','off','null') THEN FALSE
      ELSE TRUE
    END)`;
    return makeExpr(
      valueSql,
      'boolean',
      false,
      textValue.errorConditionSql,
      textValue.errorMessageSql,
      base.field
    );
  }

  protected coerceToNumber(expr: SqlExpr, reason: string): SqlExpr {
    const base = this.unwrapArrayToScalar(expr);

    // Compile-time short-circuit: Check lookup field's innerField type for early error detection
    // Only button and link are truly non-convertible; attachment/user can extract name for text->number
    const innerFieldType = this.getLookupInnerFieldType(base);
    if (innerFieldType === 'button' || innerFieldType === 'link') {
      return makeExpr(
        'NULL::double precision',
        'number',
        false,
        'TRUE',
        buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
        base.field
      );
    }

    // Compile-time short-circuit: button and link JSON object fields can never be converted to numbers
    // (they don't have meaningful numeric representations)
    if (this.isJsonObjectField(base)) {
      return makeExpr(
        'NULL::double precision',
        'number',
        false,
        'TRUE',
        buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
        base.field
      );
    }

    if (base.valueType === 'number') {
      if (this.isNullSqlLiteral(base.valueSql) || base.valueSql.trim() === "''") {
        return makeExpr(
          'NULL::double precision',
          'number',
          false,
          base.errorConditionSql,
          base.errorMessageSql,
          base.field
        );
      }
      if (base.storageKind === 'json') {
        return makeExpr(
          this.jsonScalarNumber(base.valueSql),
          'number',
          false,
          base.errorConditionSql,
          base.errorMessageSql,
          base.field
        );
      }
      return makeExpr(
        this.budget.sql`(${base.valueSql})::double precision`,
        'number',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    if (base.valueType === 'boolean') {
      const booleanSql =
        base.storageKind === 'json' ? this.jsonScalarBoolean(base.valueSql) : base.valueSql;
      const valueSql = this.budget
        .sql`(CASE WHEN ${booleanSql} IS NULL THEN NULL WHEN ${booleanSql} THEN 1 ELSE 0 END)::double precision`;
      return makeExpr(
        valueSql,
        'number',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    if (base.valueType === 'datetime') {
      return makeExpr(
        'NULL::double precision',
        'number',
        false,
        'TRUE',
        buildErrorLiteral(
          'TYPE',
          this.budget.sql`cannot_cast_datetime_to_number_${reason}`,
          this.budget
        ),
        base.field
      );
    }

    const textValue = this.coerceToString(base);
    const numericTextSql = this.nullifyBlankCaseBranches(textValue.valueSql);
    const numericCast = this.buildLooseNumericCast(numericTextSql, {
      allowCurrency: reason === 'value',
    });
    const valueSql = numericCast.valueSql;
    const errorCondition = numericCast.invalidSql;
    const combinedErrorCondition = combineErrorConditions(
      [
        textValue,
        makeExpr(
          'NULL',
          'number',
          false,
          errorCondition,
          buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget)
        ),
      ],
      this.budget
    );
    const errorMessage = buildErrorMessageSql(
      [
        textValue,
        makeExpr(
          'NULL',
          'number',
          false,
          errorCondition,
          buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget)
        ),
      ],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );
    const guardedValue = guardValueSql(valueSql, combinedErrorCondition, this.budget);
    return makeExpr(
      guardedValue,
      'number',
      false,
      combinedErrorCondition,
      errorMessage,
      base.field
    );
  }

  protected coerceToDatetime(expr: SqlExpr): SqlExpr {
    const base = this.unwrapArrayToScalar(expr);

    // Check lookup field's innerField type for early error detection
    const innerFieldType = this.getLookupInnerFieldType(base);
    if (
      innerFieldType === 'button' ||
      innerFieldType === 'link' ||
      innerFieldType === 'attachment'
    ) {
      return makeExpr(
        'NULL::timestamptz',
        'datetime',
        false,
        'TRUE',
        buildErrorLiteral('TYPE', 'cannot_cast_to_datetime', this.budget),
        base.field
      );
    }

    if (this.isStructuredJsonField(base) || this.isNonDatetimeField(base)) {
      return makeExpr(
        'NULL::timestamptz',
        'datetime',
        false,
        'TRUE',
        buildErrorLiteral('TYPE', 'cannot_cast_to_datetime', this.budget),
        base.field
      );
    }
    if (base.valueType === 'datetime') {
      const valueSql =
        base.storageKind === 'json'
          ? this.jsonScalarDatetime(base.valueSql)
          : this.budget.sql`(${base.valueSql})::timestamptz`;
      return makeExpr(
        valueSql,
        'datetime',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    if (base.valueType === 'number') {
      const valueSql = this.budget.sql`to_timestamp((${base.valueSql})::double precision)`;
      return makeExpr(
        valueSql,
        'datetime',
        false,
        base.errorConditionSql,
        base.errorMessageSql,
        base.field
      );
    }
    if (base.valueType === 'boolean') {
      return makeExpr(
        'NULL::timestamptz',
        'datetime',
        false,
        'TRUE',
        buildErrorLiteral('TYPE', 'cannot_cast_boolean_to_datetime', this.budget)
      );
    }

    const textValue = this.coerceToString(base);
    const textLiteral = this.getStringLiteralValue(textValue);
    if (textLiteral && /^\d{4}-\d{2}-\d{2}$/.test(textLiteral)) {
      const valueSql = this.interpretTimestampInFormulaTimeZone(textValue.valueSql);
      return makeExpr(
        valueSql,
        'datetime',
        false,
        textValue.errorConditionSql,
        textValue.errorMessageSql,
        textValue.field
      );
    }
    const valueSql = this.withValueAlias(textValue.valueSql, (ref) => {
      const textSql = this.budget.sql`(${ref})::text`;
      const validTimestamptz = this.typeValidation.isValidForType(
        textSql,
        'timestamptz',
        this.budget
      );
      const validTimestampNoTz = this.typeValidation.isValidForType(
        textSql,
        'timestamp',
        this.budget
      );
      return this.budget.sql`(CASE
        WHEN ${ref} IS NULL THEN NULL::timestamptz
        WHEN ${validTimestampNoTz} AND ${this.isLocalDatetimeText(textSql)} THEN ${this.interpretTimestampInFormulaTimeZone(textSql)}
        WHEN ${validTimestamptz} THEN (${textSql})::timestamptz
        WHEN ${validTimestampNoTz} THEN ${this.interpretTimestampInFormulaTimeZone(textSql)}
        ELSE NULL::timestamptz
      END)`;
    });
    const errorCondition = this.withValueAlias(textValue.valueSql, (ref) => {
      const textSql = this.budget.sql`(${ref})::text`;
      const validTimestamptz = this.typeValidation.isValidForType(
        textSql,
        'timestamptz',
        this.budget
      );
      const validTimestampNoTz = this.typeValidation.isValidForType(
        textSql,
        'timestamp',
        this.budget
      );
      return this.budget
        .sql`(${ref} IS NOT NULL AND NOT (${validTimestamptz} OR ${validTimestampNoTz}))`;
    });
    const combinedErrorCondition = combineErrorConditions(
      [
        textValue,
        makeExpr(
          'NULL',
          'datetime',
          false,
          errorCondition,
          buildErrorLiteral('TYPE', 'cannot_cast_to_datetime', this.budget)
        ),
      ],
      this.budget
    );
    const errorMessage = buildErrorMessageSql(
      [
        textValue,
        makeExpr(
          'NULL',
          'datetime',
          false,
          errorCondition,
          buildErrorLiteral('TYPE', 'cannot_cast_to_datetime', this.budget)
        ),
      ],
      buildErrorLiteral('TYPE', 'cannot_cast_to_datetime', this.budget),
      this.budget
    );
    const guardedValue = guardValueSql(valueSql, combinedErrorCondition, this.budget);
    return makeExpr(
      guardedValue,
      'datetime',
      false,
      combinedErrorCondition,
      errorMessage,
      base.field
    );
  }

  protected buildLooseNumericComparison(left: SqlExpr, right: SqlExpr, operator: string): string {
    const leftText = this.coerceToString(left, false);
    const rightText = this.coerceToString(right, false);
    const leftNumeric = this.buildLooseNumericCast(leftText.valueSql);
    const rightNumeric = this.buildLooseNumericCast(rightText.valueSql);
    const leftNull = this.budget.sql`(${leftText.valueSql} IS NULL)`;
    const rightNull = this.budget.sql`(${rightText.valueSql} IS NULL)`;
    const numericCondition = this.budget
      .sql`(${leftNumeric.castableSql} OR ${leftNull}) AND (${rightNumeric.castableSql} OR ${rightNull})`;
    const emptyText = sqlStringLiteral('', this.budget);
    const leftValue = this.budget.sql`COALESCE(${leftText.valueSql}, ${emptyText})`;
    const rightValue = this.budget.sql`COALESCE(${rightText.valueSql}, ${emptyText})`;
    const shouldCompareNullsAsBlanks =
      (operator === '=' || operator === '<>') &&
      (this.isNullSqlLiteral(left.valueSql) || this.isNullSqlLiteral(right.valueSql));
    const numericValueComparison = shouldCompareNullsAsBlanks
      ? this.budget.sql`(CASE
          WHEN ${leftNull} OR ${rightNull} THEN (${leftNull} ${operator} ${rightNull})
          ELSE (${leftNumeric.valueSql} ${operator} ${rightNumeric.valueSql})
        END)`
      : this.budget
          .sql`(COALESCE(${leftNumeric.valueSql}, 0) ${operator} COALESCE(${rightNumeric.valueSql}, 0))`;
    return this.budget.sql`(CASE
      WHEN ${numericCondition} THEN ${numericValueComparison}
      ELSE (${leftValue} ${operator} ${rightValue})
    END)`;
  }

  protected buildStrictNumericComparison(left: SqlExpr, right: SqlExpr, operator: string): string {
    const leftNumber = this.coerceToNumber(left, 'comparison');
    const rightNumber = this.coerceToNumber(right, 'comparison');
    const leftValue = leftNumber.valueSql;
    const rightValue = rightNumber.valueSql;
    const leftNull = this.budget.sql`(${leftValue} IS NULL)`;
    const rightNull = this.budget.sql`(${rightValue} IS NULL)`;
    const shouldCompareNullsAsBlanks =
      (operator === '=' || operator === '<>') &&
      (this.isNullSqlLiteral(left.valueSql) || this.isNullSqlLiteral(right.valueSql));

    if (shouldCompareNullsAsBlanks) {
      return this.budget.sql`(CASE
        WHEN ${leftNull} OR ${rightNull} THEN (${leftNull} ${operator} ${rightNull})
        ELSE (${leftValue} ${operator} ${rightValue})
      END)`;
    }

    return this.budget.sql`(COALESCE(${leftValue}, 0) ${operator} COALESCE(${rightValue}, 0))`;
  }

  private isNullSqlLiteral(valueSql: string): boolean {
    let normalized = valueSql.trim();
    while (normalized.startsWith('(') && normalized.endsWith(')')) {
      normalized = normalized.slice(1, -1).trim();
    }
    return /^NULL(?:::[\w ]+)?$/i.test(normalized);
  }

  protected buildLooseDatetimeComparison(left: SqlExpr, right: SqlExpr, operator: string): string {
    const leftText = this.coerceToString(left);
    const rightText = this.coerceToString(right);
    const leftDatetime = this.buildLooseDatetimeCast(left, leftText.valueSql);
    const rightDatetime = this.buildLooseDatetimeCast(right, rightText.valueSql);
    const datetimeCondition = this.budget
      .sql`(${leftDatetime.castableSql} AND ${rightDatetime.castableSql})`;
    const emptyText = sqlStringLiteral('', this.budget);
    const leftValue = this.budget.sql`COALESCE(${leftText.valueSql}, ${emptyText})`;
    const rightValue = this.budget.sql`COALESCE(${rightText.valueSql}, ${emptyText})`;
    return this.budget.sql`(CASE
      WHEN ${datetimeCondition} THEN (${leftDatetime.valueSql} ${operator} ${rightDatetime.valueSql})
      ELSE (${leftValue} ${operator} ${rightValue})
    END)`;
  }

  protected buildLooseNumericCast(
    valueSql: string,
    opts?: { allowCurrency?: boolean }
  ): {
    valueSql: string;
    castableSql: string;
    invalidSql: string;
  } {
    if (this.isNullSqlLiteral(valueSql)) {
      return {
        valueSql: 'NULL::double precision',
        castableSql: 'FALSE',
        invalidSql: 'FALSE',
      };
    }

    // Extract numeric prefix from text (matches v1 VALUE() function behavior).
    // Examples: "42" → 42, "10天" → 10, "3.14pi" → 3.14, "-5meters" → -5
    // Intentionally disallow scientific notation (e.g. "3.7e+35") so that SUM/AVERAGE over
    // multi-value lookups can safely ignore such strings instead of coercing them into malformed numerics.
    const numericPattern = sqlStringLiteral('^([+-]?\\d+\\.?\\d*|[+-]?\\d*\\.\\d+)', this.budget);
    const exponentPattern = sqlStringLiteral(
      '^([+-]?\\d+\\.?\\d*|[+-]?\\d*\\.\\d+)[eE][+-]?\\d+',
      this.budget
    );
    const normalizeNumericInputSql = (ref: string): string => {
      const textSql = this.budget.sql`(${ref})::text`;
      const trimmed = this.budget.sql`BTRIM(${textSql})`;
      if (!opts?.allowCurrency) {
        return this.budget.sql`NULLIF(REGEXP_REPLACE(${trimmed}, '[,\\s]', '', 'g'), '')`;
      }
      const currencyStripped = this.budget
        .sql`REGEXP_REPLACE(${trimmed}, '^([$€£¥￥₹₩]\\s*([+-]){0,1}|([+-]){0,1}\\s*[$€£¥￥₹₩])\\s*([0-9.])', '\\2\\3\\4')`;
      return this.budget.sql`NULLIF(REGEXP_REPLACE(${currencyStripped}, '[,\\s]', '', 'g'), '')`;
    };
    const valueExpr = this.withValueAlias(valueSql, (ref) => {
      const normalized = normalizeNumericInputSql(ref);
      // Extract numeric prefix instead of requiring exact match
      const extracted = this.budget.sql`SUBSTRING(${normalized} FROM ${numericPattern})`;
      const hasExponent = this.budget
        .sql`(${normalized} IS NOT NULL AND ${normalized} ~ ${exponentPattern})`;
      const validExtracted = this.budget
        .sql`(${extracted} IS NOT NULL AND NOT ${hasExponent} AND ${this.typeValidation.isValidForType(extracted, 'numeric', this.budget)})`;
      return this.budget.sql`(CASE
        WHEN ${normalized} IS NULL THEN NULL
        WHEN ${validExtracted} THEN (${extracted})::double precision
        ELSE NULL
      END)`;
    });
    const castableExpr = this.withValueAlias(valueSql, (ref) => {
      const normalized = normalizeNumericInputSql(ref);
      const extracted = this.budget.sql`SUBSTRING(${normalized} FROM ${numericPattern})`;
      const hasExponent = this.budget
        .sql`(${normalized} IS NOT NULL AND ${normalized} ~ ${exponentPattern})`;
      return this.budget
        .sql`(${extracted} IS NOT NULL AND NOT ${hasExponent} AND ${this.typeValidation.isValidForType(extracted, 'numeric', this.budget)})`;
    });
    const invalidExpr = this.withValueAlias(valueSql, (ref) => {
      const normalized = normalizeNumericInputSql(ref);
      const extracted = this.budget.sql`SUBSTRING(${normalized} FROM ${numericPattern})`;
      const hasExponent = this.budget
        .sql`(${normalized} IS NOT NULL AND ${normalized} ~ ${exponentPattern})`;
      const validExtracted = this.budget
        .sql`(${extracted} IS NOT NULL AND NOT ${hasExponent} AND ${this.typeValidation.isValidForType(extracted, 'numeric', this.budget)})`;
      return this.budget.sql`(${normalized} IS NOT NULL AND NOT ${validExtracted})`;
    });
    return { valueSql: valueExpr, castableSql: castableExpr, invalidSql: invalidExpr };
  }

  protected buildLooseDatetimeCast(
    expr: SqlExpr,
    valueSql: string
  ): { valueSql: string; castableSql: string } {
    if (expr.valueType === 'datetime') {
      const instant = this.coerceToDatetime(expr).valueSql;
      const formatting = this.resolveDateTimeFormatting(expr.field);
      // Compare visible calendar days in the formula zone. Truncating minutes
      // in UTC keeps the two occurrences of a repeated local hour distinct.
      let comparable = instant;
      if (formatting) {
        comparable =
          formatting.time() === TimeFormatting.None
            ? this.budget.sql`DATE_TRUNC('day', ${instant}, ${this.formulaTimeZoneSql()})`
            : this.budget.sql`DATE_TRUNC('minute', ${instant}, 'UTC')`;
      }
      return { valueSql: comparable, castableSql: this.budget.sql`(${instant} IS NOT NULL)` };
    }
    const valueExpr = this.withValueAlias(valueSql, (ref) => {
      const textSql = this.budget.sql`(${ref})::text`;
      const validTimestamp = this.typeValidation.isValidForType(
        textSql,
        'timestamptz',
        this.budget
      );
      const validTimestampNoTz = this.typeValidation.isValidForType(
        textSql,
        'timestamp',
        this.budget
      );
      return this.budget.sql`(CASE
        WHEN ${validTimestampNoTz} AND ${this.isLocalDatetimeText(textSql)} THEN ${this.interpretTimestampInFormulaTimeZone(textSql)}
        WHEN ${validTimestamp} THEN (${textSql})::timestamptz
        WHEN ${validTimestampNoTz} THEN ${this.interpretTimestampInFormulaTimeZone(textSql)}
        ELSE NULL
      END)`;
    });
    const castableExpr = this.withValueAlias(valueSql, (ref) => {
      const textSql = this.budget.sql`(${ref})::text`;
      return this.budget
        .sql`(${this.typeValidation.isValidForType(textSql, 'timestamptz', this.budget)} OR ${this.typeValidation.isValidForType(textSql, 'timestamp', this.budget)})`;
    });
    return { valueSql: valueExpr, castableSql: castableExpr };
  }

  protected getStringLiteralValue(expr: SqlExpr): string | undefined {
    if (expr.isArray || expr.valueType !== 'string') return undefined;
    const trimmed = expr.valueSql.trim();
    if (trimmed.length < 2 || !trimmed.startsWith("'") || !trimmed.endsWith("'")) {
      return undefined;
    }
    this.budget.allocate(Math.max(0, this.budget.bytes(trimmed) - 2));
    const inner = trimmed.slice(1, -1);
    let bytes = this.budget.bytes(inner);
    for (let index = 0; index < inner.length - 1; index++) {
      if (inner.codePointAt(index) === 39 && inner.codePointAt(index + 1) === 39) {
        bytes--;
        index++;
      }
    }
    this.budget.allocate(bytes);
    return inner.replaceAll("''", "'");
  }

  protected isBlankStringLiteral(expr: SqlExpr | undefined): boolean {
    if (!expr) return false;
    if (this.getStringLiteralValue(expr) === '') return true;
    return expr.valueType === 'string' && !expr.isArray && this.isNullSqlLiteral(expr.valueSql);
  }

  private nullIfBlankText(expr: SqlExpr): SqlExpr {
    if (expr.isArray || expr.valueType !== 'string') return expr;
    const textValue = this.budget.sql`(${expr.valueSql})::text`;
    const trimmedValue = this.budget.sql`BTRIM(${textValue})`;
    const valueSql = this.budget.sql`(CASE
      WHEN ${expr.valueSql} IS NULL THEN NULL
      WHEN ${trimmedValue} = '' THEN NULL
      ELSE ${expr.valueSql}
    END)`;
    return makeExpr(
      valueSql,
      'string',
      false,
      expr.errorConditionSql,
      expr.errorMessageSql,
      expr.field,
      expr.storageKind
    );
  }

  private nullifyBlankCaseBranches(valueSql: string): string {
    let bytes = this.budget.bytes(valueSql);
    const pattern = /\b(THEN|ELSE)\s+''(?=\s|$)/g;
    let changed = false;
    for (const match of valueSql.matchAll(pattern)) {
      changed = true;
      bytes += match[1].length + 5 - this.budget.bytes(match[0]);
    }
    if (!changed) return valueSql;
    this.budget.allocate(bytes);
    return valueSql.replace(pattern, '$1 NULL');
  }

  protected getFieldTypeName(expr: SqlExpr): string | undefined {
    return expr.field?.type().toString();
  }

  private isLookupArrayField(expr: SqlExpr): boolean {
    if (!expr.field) return false;
    return (
      expr.field.type().equals(FieldType.lookup()) ||
      expr.field.type().equals(FieldType.conditionalLookup())
    );
  }

  private normalizeLookupArrayExpr(expr: SqlExpr): string {
    if (expr.valueSql.trim().toUpperCase() === 'NULL') {
      return "'[]'::jsonb";
    }

    const base = this.budget.sql`(${expr.valueSql})`;
    // Lookup fields may come from various sources. Use safeJsonbWithStrategy for type safety.
    if (expr.field && this.isLookupArrayField(expr)) {
      const jsonbBase = safeJsonbWithStrategy(base, this.typeValidation, this.budget);
      // Use subquery to cache jsonbBase, avoiding repeated evaluation
      return this.budget.sql`(SELECT CASE
        WHEN _lkp.v IS NULL THEN '[]'::jsonb
        WHEN jsonb_typeof(_lkp.v) = 'null' THEN '[]'::jsonb
        WHEN jsonb_typeof(_lkp.v) = 'array' THEN _lkp.v
        ELSE jsonb_build_array(_lkp.v)
      END FROM (SELECT ${jsonbBase} AS v) AS _lkp)`;
    }
    const jsonbBase = this.budget.sql`${base}::jsonb`;
    const jsonbStringValue = this.budget.sql`(${jsonbBase} #>> '{}')`;
    const jsonbStringTrimmed = this.budget.sql`BTRIM(${jsonbStringValue})`;
    const jsonbStringLooksJson = this.budget.sql`(LEFT(${jsonbStringTrimmed}, 1) IN ('[', '{'))`;
    const jsonbStringValid = this.typeValidation.isValidForType(
      jsonbStringValue,
      'jsonb',
      this.budget
    );
    const parsedJsonb = this.budget.sql`(CASE
      WHEN pg_typeof(${base}) = 'jsonb'::regtype THEN
        CASE
          WHEN jsonb_typeof(${jsonbBase}) = 'string' AND ${jsonbStringLooksJson} AND ${jsonbStringValid}
            THEN (${jsonbStringValue})::jsonb
          ELSE ${jsonbBase}
        END
      WHEN pg_typeof(${base}) = 'json'::regtype THEN ${base}::jsonb
      ELSE to_jsonb(${base})
    END)`;
    // Use subquery to cache parsedJsonb, avoiding repeated evaluation
    return this.budget.sql`(SELECT CASE
      WHEN ${base} IS NULL THEN '[]'::jsonb
      WHEN jsonb_typeof(_pj.v) = 'array' THEN _pj.v
      WHEN jsonb_typeof(_pj.v) = 'null' THEN '[]'::jsonb
      ELSE jsonb_build_array(_pj.v)
    END FROM (SELECT ${parsedJsonb} AS v) AS _pj)`;
  }

  /**
   * Get the inner field type of a lookup field, if applicable.
   * Returns null if the field is not a lookup field or if the inner field is not resolved.
   */
  protected getLookupInnerFieldType(expr: SqlExpr): string | null {
    const innerField = this.getLookupInnerField(expr);
    return innerField?.type().toString() ?? null;
  }

  private getLookupInnerField(expr: SqlExpr): Field | null {
    if (!expr.field) return null;
    const field = expr.field;

    if (field.type().equals(FieldType.lookup())) {
      const lookupField = field as LookupField;
      const innerFieldResult = lookupField.innerField();
      if (innerFieldResult.isErr()) return null;
      return innerFieldResult.value;
    }

    if (field.type().equals(FieldType.conditionalLookup())) {
      const conditionalField = field as ConditionalLookupField;
      const innerFieldResult = conditionalField.innerField();
      if (innerFieldResult.isErr()) return null;
      return innerFieldResult.value;
    }

    return null;
  }

  private resolveLookupScalarValueType(expr: SqlExpr): SqlValueType | null {
    const innerField = this.getLookupInnerField(expr);
    if (!innerField) return null;
    if (innerField.type().equals(FieldType.formula())) {
      const metadataResult = buildFieldSqlMetadata(innerField);
      if (metadataResult.isOk()) {
        return metadataResult.value.valueType;
      }
      return null;
    }
    const innerFieldType = innerField.type().toString();
    if (innerFieldType === 'checkbox') return 'boolean';
    if (
      innerFieldType === 'number' ||
      innerFieldType === 'rating' ||
      innerFieldType === 'autoNumber'
    ) {
      return 'number';
    }
    if (
      innerFieldType === 'date' ||
      innerFieldType === 'createdTime' ||
      innerFieldType === 'lastModifiedTime'
    ) {
      return 'datetime';
    }
    return 'string';
  }

  protected isStructuredJsonField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    if (!type) return false;
    return JSON_OBJECT_FIELD_TYPES.has(type) || JSON_ARRAY_OBJECT_FIELD_TYPES.has(type);
  }

  protected isJsonObjectField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    return Boolean(type && JSON_OBJECT_FIELD_TYPES.has(type));
  }

  protected isJsonArrayObjectField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    return Boolean(type && JSON_ARRAY_OBJECT_FIELD_TYPES.has(type));
  }

  protected isJsonArrayScalarField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    return Boolean(type && JSON_ARRAY_SCALAR_FIELD_TYPES.has(type));
  }

  /**
   * Check if valueSql is a simple column reference like "alias"."column"
   * These are safe for direct ::jsonb cast without runtime type checks.
   */
  protected isDirectColumnReference(valueSql: string): boolean {
    // Match patterns like "t"."ColName" or "alias"."col_name"
    const trimmed = valueSql.trim();
    // Simple pattern: "identifier"."identifier" (with optional parentheses)
    const columnRefPattern = /^\(?"\w+"\."\w+"\)?$/;
    return columnRefPattern.test(trimmed);
  }

  protected isNonDatetimeField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    return Boolean(type && NON_DATETIME_FIELD_TYPES.has(type));
  }

  protected isDatetimeField(expr: SqlExpr): boolean {
    const type = this.getFieldTypeName(expr);
    return type === 'date' || type === 'createdTime' || type === 'lastModifiedTime';
  }

  protected isUnitStringCompatibleField(expr: SqlExpr): boolean {
    // 检查字段类型是否可能包含有效的单位字符串
    if (!expr.field) {
      if (expr.isArray) return false;
      if (expr.valueType === 'string' || expr.valueType === 'unknown') return true;
      return false;
    }

    const fieldType = this.getFieldTypeName(expr);
    if (!fieldType) return true; // 无法确定类型，需要运行时检查

    // Formula字段在解析时会被展开，但作为单位参数，formula字段的值类型是动态的
    // 在编译期无法确定其值类型，因此不应该被视为单位字符串兼容字段
    if (fieldType === 'formula') {
      return false;
    }

    // 字符串类型字段可能包含有效的单位字符串
    if (fieldType === 'singleLineText' || fieldType === 'longText') {
      return true;
    }

    // 其他类型字段不可能包含有效的单位字符串
    return false;
  }

  protected canFieldBeDatetimeString(expr: SqlExpr): boolean {
    // 检查字段是否可能包含有效的日期时间字符串
    if (!expr.field) {
      if (expr.isArray) return false;
      if (
        expr.valueType === 'string' ||
        expr.valueType === 'datetime' ||
        expr.valueType === 'unknown'
      ) {
        return true;
      }
      return false;
    }

    // 如果是非日期时间兼容字段，不可能包含有效的日期时间字符串
    if (this.isNonDatetimeField(expr) || this.isStructuredJsonField(expr)) {
      return false;
    }

    return true;
  }

  protected buildJsonObjectText(ref: string): string {
    return this.budget.sql`COALESCE(${ref}->>'title', ${ref}->>'name', ${ref} #>> '{}')`;
  }

  protected stringifyNormalizedJsonArrayWithElement(
    normalizedJson: string,
    elementSql: string,
    separator = ', '
  ): string {
    const sepLiteral = sqlStringLiteral(separator, this.budget);
    return this.budget.sql`(
      SELECT string_agg(${elementSql}, ${sepLiteral} ORDER BY ord)
      FROM jsonb_array_elements(${normalizedJson}) WITH ORDINALITY AS _jae(elem, ord)
    )`;
  }

  protected buildFirstElementText(
    normalizedJson: string,
    elementSql: string,
    tableAlias = 'fe'
  ): string {
    return this.budget.sql`(SELECT CASE
      WHEN ${tableAlias}.elem IS NULL OR jsonb_typeof(${tableAlias}.elem) = 'null' THEN NULL
      ELSE ${elementSql}
    END
    FROM (SELECT (${normalizedJson} -> 0) AS elem) AS ${tableAlias})`;
  }

  protected normalizeUnitLiteral<T extends string>(
    literal: string | undefined,
    aliases: Record<string, T>
  ): T | undefined {
    if (!literal) return undefined;
    return aliases[literal.trim().toLowerCase()];
  }

  protected buildDateAddSql(unit: DateAddUnit, dateSql: string, countSql: string): string {
    return this.budget.sql`${dateSql} + (${countSql}) * ${DATE_ADD_INTERVALS[unit]}`;
  }

  protected buildDateAddCaseSql(unitSql: string, dateSql: string, countSql: string): string {
    return this.budget.sql`(CASE
      WHEN ${unitSql} IN ('millisecond', 'milliseconds', 'ms') THEN ${this.buildDateAddSql(
        'millisecond',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('year', 'years') THEN ${this.buildDateAddSql('year', dateSql, countSql)}
      WHEN ${unitSql} IN ('quarter', 'quarters') THEN ${this.buildDateAddSql(
        'quarter',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('month', 'months') THEN ${this.buildDateAddSql(
        'month',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('week', 'weeks') THEN ${this.buildDateAddSql('week', dateSql, countSql)}
      WHEN ${unitSql} IN ('day', 'days') THEN ${this.buildDateAddSql('day', dateSql, countSql)}
      WHEN ${unitSql} IN ('hour', 'hours') THEN ${this.buildDateAddSql('hour', dateSql, countSql)}
      WHEN ${unitSql} IN ('minute', 'minutes') THEN ${this.buildDateAddSql(
        'minute',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('min', 'mins') THEN ${this.buildDateAddSql('minute', dateSql, countSql)}
      WHEN ${unitSql} IN ('second', 'seconds') THEN ${this.buildDateAddSql(
        'second',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('s', 'sec', 'secs') THEN ${this.buildDateAddSql(
        'second',
        dateSql,
        countSql
      )}
      WHEN ${unitSql} IN ('h', 'hr', 'hrs') THEN ${this.buildDateAddSql('hour', dateSql, countSql)}
      ELSE NULL::timestamptz
    END)`;
  }

  protected buildDatetimeDiffSql(
    unit: DatetimeDiffUnit,
    diffSeconds: string,
    diffMonths: string,
    diffYears: string,
    diffDays = this.buildDatetimeDiffDaySql(diffSeconds)
  ): string {
    const sqlByUnit: Record<DatetimeDiffUnit, string> = {
      millisecond: this.budget.sql`((${diffSeconds}) * 1000)`,
      second: this.budget.sql`((${diffSeconds}))`,
      minute: this.budget.sql`((${diffSeconds}) / 60)`,
      hour: this.budget.sql`((${diffSeconds}) / 3600)`,
      day: diffDays,
      week: this.budget.sql`((${diffSeconds}) / (86400 * 7))`,
      month: this.budget.sql`${diffMonths}`,
      quarter: this.budget.sql`((${diffMonths}) / 3.0)`,
      year: this.budget.sql`${diffYears}`,
    };
    return sqlByUnit[unit];
  }

  protected buildDatetimeDiffDaySql(diffSeconds: string): string {
    // Align with v1 behavior for fresh inserts where NOW() and created-time can differ by sub-second jitter.
    return this.budget
      .sql`(CASE WHEN ABS((${diffSeconds})) < 1 THEN 0::double precision ELSE ((${diffSeconds}) / 86400) END)`;
  }

  protected buildDatetimeDiffCaseSql(
    unitSql: string,
    diffSeconds: string,
    diffMonths: string,
    diffYears: string,
    diffDays = this.buildDatetimeDiffDaySql(diffSeconds)
  ): string {
    return this.budget.sql`(CASE
      WHEN ${unitSql} IN ('millisecond', 'milliseconds', 'ms') THEN ((${diffSeconds}) * 1000)
      WHEN ${unitSql} IN ('second', 'seconds', 's', 'sec', 'secs') THEN ((${diffSeconds}))
      WHEN ${unitSql} IN ('minute', 'minutes', 'min', 'mins', 'm') THEN ((${diffSeconds}) / 60)
      WHEN ${unitSql} IN ('hour', 'hours', 'h', 'hr', 'hrs') THEN ((${diffSeconds}) / 3600)
      WHEN ${unitSql} IN ('week', 'weeks') THEN ((${diffSeconds}) / (86400 * 7))
      WHEN ${unitSql} IN ('month', 'months') THEN ${diffMonths}
      WHEN ${unitSql} IN ('quarter', 'quarters') THEN ((${diffMonths}) / 3.0)
      WHEN ${unitSql} IN ('year', 'years') THEN ${diffYears}
      WHEN ${unitSql} IN ('day', 'days') THEN ${diffDays}
      ELSE NULL::double precision
    END)`;
  }

  protected buildIsSameSql(unit: IsSameUnit, leftSql: string, rightSql: string): string {
    // Reuse IS_AFTER/IS_BEFORE truncation so week buckets start on Sunday too.
    return this.buildDateCompareSql('=', unit, leftSql, rightSql);
  }

  protected buildIsSameCaseSql(unitSql: string, leftSql: string, rightSql: string): string {
    return this.budget.sql`(CASE
      WHEN ${unitSql} IN ('year', 'years') THEN ${this.buildIsSameSql('year', leftSql, rightSql)}
      WHEN ${unitSql} IN ('month', 'months') THEN ${this.buildIsSameSql('month', leftSql, rightSql)}
      WHEN ${unitSql} IN ('week', 'weeks') THEN ${this.buildIsSameSql('week', leftSql, rightSql)}
      WHEN ${unitSql} IN ('day', 'days') THEN ${this.buildIsSameSql('day', leftSql, rightSql)}
      WHEN ${unitSql} IN ('hour', 'hours', 'h', 'hr', 'hrs') THEN ${this.buildIsSameSql(
        'hour',
        leftSql,
        rightSql
      )}
      WHEN ${unitSql} IN ('minute', 'minutes', 'min', 'mins') THEN ${this.buildIsSameSql(
        'minute',
        leftSql,
        rightSql
      )}
      WHEN ${unitSql} IN ('second', 'seconds', 's', 'sec', 'secs') THEN ${this.buildIsSameSql(
        'second',
        leftSql,
        rightSql
      )}
      ELSE NULL
    END)`;
  }

  protected normalizeDateCompareUnitLiteral(
    literal: string | undefined
  ): DateCompareUnit | undefined {
    if (!literal) return undefined;
    const trimmed = literal.trim();
    if (trimmed === 'M') return 'month';
    return DATE_COMPARE_UNIT_ALIASES[trimmed.toLowerCase()];
  }

  protected buildDateCompareSql(
    operator: '>' | '<' | '=',
    unit: DateCompareUnit,
    leftSql: string,
    rightSql: string
  ): string {
    const left = this.applyFormulaTimeZone(leftSql);
    const right = this.applyFormulaTimeZone(rightSql);
    if (unit === 'week') {
      // Shift localized timestamps before truncation to use Dayjs Sunday week boundaries.
      return this.budget
        .sql`DATE_TRUNC('week', (${left}) + INTERVAL '1 day') ${operator} DATE_TRUNC('week', (${right}) + INTERVAL '1 day')`;
    }
    return this.budget
      .sql`DATE_TRUNC('${unit}', ${left}) ${operator} DATE_TRUNC('${unit}', ${right})`;
  }

  protected buildDateCompareCaseSql(
    operator: '>' | '<',
    trimmedUnitSql: string,
    lowerUnitSql: string,
    leftSql: string,
    rightSql: string
  ): string {
    return this.budget.sql`(CASE
      WHEN ${trimmedUnitSql} = 'M' THEN ${this.buildDateCompareSql(operator, 'month', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('millisecond', 'milliseconds', 'ms') THEN ${this.buildDateCompareSql(operator, 'millisecond', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('second', 'seconds', 's', 'sec', 'secs') THEN ${this.buildDateCompareSql(operator, 'second', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('minute', 'minutes', 'min', 'mins', 'm') THEN ${this.buildDateCompareSql(operator, 'minute', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('hour', 'hours', 'h', 'hr', 'hrs') THEN ${this.buildDateCompareSql(operator, 'hour', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('day', 'days', 'd') THEN ${this.buildDateCompareSql(operator, 'day', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('week', 'weeks', 'w') THEN ${this.buildDateCompareSql(operator, 'week', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('month', 'months') THEN ${this.buildDateCompareSql(operator, 'month', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('quarter', 'quarters', 'q') THEN ${this.buildDateCompareSql(operator, 'quarter', leftSql, rightSql)}
      WHEN ${lowerUnitSql} IN ('year', 'years', 'y') THEN ${this.buildDateCompareSql(operator, 'year', leftSql, rightSql)}
      ELSE NULL
    END)`;
  }

  protected shortCircuitOnError(
    expr: SqlExpr,
    valueSql: string,
    valueType: SqlValueType,
    fallbackErrorMessage: string
  ): SqlExpr | undefined {
    if (expr.errorConditionSql !== 'TRUE') return undefined;
    return makeExpr(
      valueSql,
      valueType,
      false,
      'TRUE',
      expr.errorMessageSql ?? fallbackErrorMessage,
      expr.field
    );
  }

  protected withValueAlias(valueSql: string, buildBody: (ref: string) => string): string {
    const column = 'val';
    const tableAlias = 'v';
    const ref = this.budget.sql`${tableAlias}.${column}`;
    return this.budget
      .sql`(SELECT ${buildBody(ref)} FROM (SELECT ${valueSql} AS ${column}) AS ${tableAlias})`;
  }

  protected coerceArrayElementToNumber(
    arrayExpr: SqlExpr,
    elementRef: string,
    reason: string
  ): SqlExpr {
    const elemExpr = makeExpr(
      extractJsonScalarText(elementRef, this.budget),
      arrayExpr.valueType ?? 'unknown',
      false,
      arrayExpr.errorConditionSql,
      arrayExpr.errorMessageSql,
      arrayExpr.field
    );

    // Fast path for numeric arrays (for example lookup<number>) to avoid
    // generating deeply nested regex guards for every element.
    if (arrayExpr.valueType === 'number') {
      const textSql = this.budget.sql`(${elemExpr.valueSql})::text`;
      const castable = this.typeValidation.isValidForType(textSql, 'numeric', this.budget);
      const errorCondition = this.budget
        .sql`(${elementRef} IS NOT NULL AND jsonb_typeof(${elementRef}) <> 'null' AND NOT (${castable}))`;
      const valueSql = this.budget.sql`(CASE
        WHEN ${elementRef} IS NULL OR jsonb_typeof(${elementRef}) = 'null' THEN NULL::double precision
        WHEN ${castable} THEN (${textSql})::double precision
        ELSE NULL::double precision
      END)`;
      return makeExpr(
        valueSql,
        'number',
        false,
        errorCondition,
        buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
        arrayExpr.field
      );
    }

    return this.coerceToNumber(elemExpr, reason);
  }

  protected vectorizeArrayScalar(
    arrayExpr: SqlExpr,
    scalarExpr: SqlExpr,
    op: (leftSql: string, rightSql: string) => string,
    reason: string
  ): SqlExpr {
    const normalizedArray = this.normalizeArrayExpr(arrayExpr);
    const scalarNumber = this.coerceToNumber(scalarExpr, reason);
    const elementNumber = this.coerceArrayElementToNumber(arrayExpr, 'elem', reason);
    const elementErrorCondition = combineErrorConditions(
      [elementNumber, scalarNumber],
      this.budget
    );
    const elementErrorMessage = buildErrorMessageSql(
      [elementNumber, scalarNumber],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );
    const elementValueSql = guardValueSql(
      op(elementNumber.valueSql, scalarNumber.valueSql),
      elementErrorCondition,
      this.budget
    );
    const elementValueJson = this.budget.sql`to_jsonb(${elementValueSql})`;
    const elementErrorJson = this.budget
      .sql`to_jsonb(${elementErrorMessage ?? buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget)})`;
    const elementSql = elementErrorCondition
      ? this.budget
          .sql`CASE WHEN ${elementErrorCondition} THEN ${elementErrorJson} ELSE ${elementValueJson} END`
      : elementValueSql;

    const valueSql = this.budget.sql`(SELECT jsonb_agg(${elementSql} ORDER BY ord)
      FROM jsonb_array_elements(${normalizedArray}) WITH ORDINALITY AS _jae(elem, ord)
    )`;
    const errorCondition = combineErrorConditions([scalarNumber, arrayExpr], this.budget);
    const errorMessage = buildErrorMessageSql(
      [scalarNumber, arrayExpr],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );
    return makeExpr(valueSql, 'number', true, errorCondition, errorMessage, undefined, 'json');
  }

  protected vectorizeUnaryNumeric(expr: SqlExpr, op: (valueSql: string) => string): SqlExpr {
    const normalizedArray = this.normalizeArrayExpr(expr);
    const elementNumber = this.coerceArrayElementToNumber(expr, 'elem', 'unary');
    const elementErrorCondition = elementNumber.errorConditionSql;
    const elementErrorMessage =
      elementNumber.errorMessageSql ??
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget);
    const elementValueSql = guardValueSql(
      op(elementNumber.valueSql),
      elementErrorCondition,
      this.budget
    );
    const elementValueJson = this.budget.sql`to_jsonb(${elementValueSql})`;
    const elementErrorJson = this.budget.sql`to_jsonb(${elementErrorMessage})`;
    const elementSql = elementErrorCondition
      ? this.budget
          .sql`CASE WHEN ${elementErrorCondition} THEN ${elementErrorJson} ELSE ${elementValueJson} END`
      : elementValueSql;

    const valueSql = this.budget.sql`(SELECT jsonb_agg(${elementSql} ORDER BY ord)
      FROM jsonb_array_elements(${normalizedArray}) WITH ORDINALITY AS _jae(elem, ord)
    )`;
    const errorCondition = combineErrorConditions([expr, elementNumber], this.budget);
    const errorMessage = buildErrorMessageSql(
      [expr, elementNumber],
      buildErrorLiteral('TYPE', 'cannot_cast_to_number', this.budget),
      this.budget
    );
    return makeExpr(valueSql, 'number', true, errorCondition, errorMessage, undefined, 'json');
  }

  private normalizeArrayBranch(expr: SqlExpr): SqlExpr {
    // CASE branches must agree on their physical SQL type, not just their
    // logical element type. Normalize before dropping the source field metadata.
    if (expr.storageKind === 'json' && expr.field == null) {
      return expr;
    }
    const valueSql =
      expr.storageKind === 'array' && expr.field == null
        ? this.budget.sql`to_jsonb(${expr.valueSql})`
        : this.budget
            .sql`(CASE WHEN ${expr.valueSql} IS NULL THEN NULL ELSE ${this.normalizeArrayExpr(expr)} END)`;
    return makeExpr(
      valueSql,
      expr.valueType,
      true,
      expr.errorConditionSql,
      expr.errorMessageSql,
      undefined,
      'json'
    );
  }

  protected coerceBranches(
    left: SqlExpr,
    right: SqlExpr
  ): {
    left: SqlExpr;
    right: SqlExpr;
    type: SqlValueType;
    isArray: boolean;
    storageKind?: SqlStorageKind;
  } {
    const leftBlank = this.isBlankStringLiteral(left);
    const rightBlank = this.isBlankStringLiteral(right);

    if (left.isArray && right.isArray && left.valueType === right.valueType) {
      return {
        left: this.normalizeArrayBranch(left),
        right: this.normalizeArrayBranch(right),
        type: left.valueType,
        isArray: true,
        storageKind: 'json',
      };
    }

    if (leftBlank && !rightBlank && right.valueType !== 'string') {
      const blankExpr = makeExpr(
        'NULL',
        right.valueType,
        right.isArray,
        left.errorConditionSql,
        left.errorMessageSql
      );
      return {
        left: blankExpr,
        right: right.isArray ? this.normalizeArrayBranch(right) : right,
        type: right.valueType,
        isArray: right.isArray,
        storageKind: right.isArray ? 'json' : right.storageKind,
      };
    }
    if (rightBlank && !leftBlank && left.valueType !== 'string') {
      const blankExpr = makeExpr(
        'NULL',
        left.valueType,
        left.isArray,
        right.errorConditionSql,
        right.errorMessageSql
      );
      return {
        left: left.isArray ? this.normalizeArrayBranch(left) : left,
        right: blankExpr,
        type: left.valueType,
        isArray: left.isArray,
        storageKind: left.isArray ? 'json' : left.storageKind,
      };
    }

    const needsJsonScalarCoercion =
      left.valueType === right.valueType &&
      left.isArray === right.isArray &&
      !left.isArray &&
      (left.storageKind === 'json' || right.storageKind === 'json');
    if (needsJsonScalarCoercion) {
      switch (left.valueType) {
        case 'number': {
          const numericLeft = this.coerceToNumber(left, 'if');
          const numericRight = this.coerceToNumber(right, 'if');
          return { left: numericLeft, right: numericRight, type: 'number', isArray: false };
        }
        case 'boolean': {
          const boolLeft = this.coerceToBoolean(left);
          const boolRight = this.coerceToBoolean(right);
          return { left: boolLeft, right: boolRight, type: 'boolean', isArray: false };
        }
        case 'datetime': {
          const datetimeLeft = this.coerceToDatetime(left);
          const datetimeRight = this.coerceToDatetime(right);
          return { left: datetimeLeft, right: datetimeRight, type: 'datetime', isArray: false };
        }
        case 'string':
        case 'unknown':
        default: {
          const textLeft = this.coerceToString(left);
          const textRight = this.coerceToString(right);
          return { left: textLeft, right: textRight, type: 'string', isArray: false };
        }
      }
    }

    if (left.valueType === right.valueType && left.isArray === right.isArray) {
      return { left, right, type: left.valueType, isArray: left.isArray };
    }

    if (left.isArray !== right.isArray) {
      const arrayExpr = left.isArray ? left : right;
      const scalarExpr = left.isArray ? right : left;
      const arrayScalar = this.unwrapArrayToScalar(arrayExpr);

      if (left.valueType === 'number' || right.valueType === 'number') {
        const numericLeft = this.coerceToNumber(left.isArray ? arrayScalar : left, 'if');
        const numericRight = this.coerceToNumber(left.isArray ? right : arrayScalar, 'if');
        return { left: numericLeft, right: numericRight, type: 'number', isArray: false };
      }

      if (left.valueType === 'datetime' || right.valueType === 'datetime') {
        const datetimeLeft = this.coerceToDatetime(left.isArray ? arrayScalar : left);
        const datetimeRight = this.coerceToDatetime(left.isArray ? right : arrayScalar);
        return { left: datetimeLeft, right: datetimeRight, type: 'datetime', isArray: false };
      }

      if (left.valueType === 'boolean' || right.valueType === 'boolean') {
        const boolLeft = this.coerceToBoolean(left.isArray ? arrayScalar : left);
        const boolRight = this.coerceToBoolean(left.isArray ? right : arrayScalar);
        return { left: boolLeft, right: boolRight, type: 'boolean', isArray: false };
      }

      const normalizedScalar = this.nullIfBlankText(scalarExpr);
      const normalizedLeft = left.isArray ? left : normalizedScalar;
      const normalizedRight = left.isArray ? normalizedScalar : right;
      const textLeft = this.coerceToString(normalizedLeft);
      const textRight = this.coerceToString(normalizedRight);
      return { left: textLeft, right: textRight, type: 'string', isArray: false };
    }

    if (left.valueType === 'number' || right.valueType === 'number') {
      const numericLeft = this.coerceToNumber(left, 'if');
      const numericRight = this.coerceToNumber(right, 'if');
      return { left: numericLeft, right: numericRight, type: 'number', isArray: false };
    }

    if (left.valueType === 'datetime' || right.valueType === 'datetime') {
      const datetimeLeft = this.coerceToDatetime(left);
      const datetimeRight = this.coerceToDatetime(right);
      return { left: datetimeLeft, right: datetimeRight, type: 'datetime', isArray: false };
    }

    if (left.valueType === 'boolean' || right.valueType === 'boolean') {
      const boolLeft = this.coerceToBoolean(left);
      const boolRight = this.coerceToBoolean(right);
      return { left: boolLeft, right: boolRight, type: 'boolean', isArray: false };
    }

    const textLeft = this.coerceToString(left);
    const textRight = this.coerceToString(right);
    return { left: textLeft, right: textRight, type: 'string', isArray: false };
  }

  protected coerceSwitchResults(results: SqlExpr[], defaultResult?: SqlExpr): CoercedSwitchResults {
    if (results.length === 0) {
      return { results, defaultResult, type: 'string', isArray: false };
    }

    const nonBlankResults = results.filter((result) => !this.isBlankStringLiteral(result));
    const typeSeed = nonBlankResults[0] ?? defaultResult ?? results[0];
    const type: SqlValueType = typeSeed?.valueType ?? 'string';
    const isArray = typeSeed?.isArray ?? false;
    const hasJsonStorage =
      results.some((result) => result.storageKind === 'json') ||
      defaultResult?.storageKind === 'json';
    if (type === 'string' && !isArray && hasJsonStorage) {
      const casted = results.map((result) => this.coerceToString(result));
      return {
        results: casted,
        type: 'string',
        isArray: false,
        defaultResult: defaultResult && this.coerceToString(defaultResult),
      };
    }

    const nonBlankConsistent = nonBlankResults.every(
      (result) => result.valueType === type && result.isArray === isArray
    );
    const defaultConsistent =
      !defaultResult ||
      this.isBlankStringLiteral(defaultResult) ||
      (defaultResult.valueType === type && defaultResult.isArray === isArray);

    if (
      isArray &&
      nonBlankConsistent &&
      defaultConsistent &&
      (type !== 'string' || results.every((result) => result.isArray))
    ) {
      const normalize = (result: SqlExpr): SqlExpr =>
        this.isBlankStringLiteral(result)
          ? makeExpr('NULL', type, true, undefined, undefined, undefined, 'json')
          : this.normalizeArrayBranch(result);
      return {
        results: results.map(normalize),
        defaultResult: defaultResult && normalize(defaultResult),
        type,
        isArray: true,
        storageKind: 'json',
      };
    }

    // Mirror IF branch normalization (coerceBranches): a scalar branch carrying
    // JSON storage (single-value lookup refs emit jsonb even for number/date inner
    // fields) must be normalized to the seed scalar type, otherwise the emitted
    // CASE mixes jsonb with scalar column types and Postgres rejects it.
    if (!isArray && hasJsonStorage && nonBlankConsistent && defaultConsistent) {
      const nullifyBlank = (result: SqlExpr): SqlExpr | undefined =>
        this.isBlankStringLiteral(result) ? makeExpr('NULL', type, isArray, undefined) : undefined;
      const coerceDefault = (coerce: (expr: SqlExpr) => SqlExpr): SqlExpr | undefined =>
        defaultResult && (nullifyBlank(defaultResult) ?? coerce(defaultResult));
      switch (type) {
        case 'number': {
          const coerced = results.map(
            (result) => nullifyBlank(result) ?? this.coerceToNumber(result, 'switch')
          );
          return {
            results: coerced,
            type,
            isArray,
            defaultResult: coerceDefault((expr) => this.coerceToNumber(expr, 'switch')),
          };
        }
        case 'boolean': {
          const coerced = results.map(
            (result) => nullifyBlank(result) ?? this.coerceToBoolean(result)
          );
          return {
            results: coerced,
            type,
            isArray,
            defaultResult: coerceDefault((expr) => this.coerceToBoolean(expr)),
          };
        }
        case 'datetime': {
          const coerced = results.map(
            (result) => nullifyBlank(result) ?? this.coerceToDatetime(result)
          );
          return {
            results: coerced,
            type,
            isArray,
            defaultResult: coerceDefault((expr) => this.coerceToDatetime(expr)),
          };
        }
        default:
          break;
      }
    }

    // The raw early-return is only safe when the default branch merges into the
    // same CASE type; a mismatched default (e.g. a multi-value link jsonb column
    // or a text title under numeric results) must fall through to coercion.
    if (
      results.every((result) => result.valueType === type && result.isArray === isArray) &&
      defaultConsistent
    ) {
      return { results, type, isArray, defaultResult };
    }

    const shouldNullifyBlank = type !== 'string' && nonBlankConsistent && defaultConsistent;
    if (shouldNullifyBlank) {
      const coercedResults = results.map((result) =>
        this.isBlankStringLiteral(result) ? makeExpr('NULL', type, isArray, undefined) : result
      );
      const coercedDefault = this.isBlankStringLiteral(defaultResult)
        ? makeExpr('NULL', type, isArray, undefined)
        : defaultResult;
      return { results: coercedResults, type, isArray, defaultResult: coercedDefault };
    }

    const casted = results.map((result) => this.coerceToString(result));
    return {
      results: casted,
      type: 'string',
      isArray: false,
      defaultResult: defaultResult && this.coerceToString(defaultResult),
    };
  }
}
