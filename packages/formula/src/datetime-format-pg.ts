/* eslint-disable sonarjs/cognitive-complexity */
/* eslint-disable @typescript-eslint/naming-convention */
export const DEFAULT_DATETIME_FORMAT_EXPR = "'YYYY-MM-DD'";

export const DEFAULT_DATETIME_FORMAT_LITERAL = 'YYYY-MM-DD';

export const LOCALIZED_DATETIME_FORMAT_MAP = {
  LT: 'h:mm A',
  LTS: 'h:mm:ss A',
  L: 'MM/DD/YYYY',
  LL: 'MMMM D, YYYY',
  LLL: 'MMMM D, YYYY h:mm A',
  LLLL: 'dddd, MMMM D, YYYY h:mm A',
  l: 'M/D/YYYY',
  ll: 'MMM D, YYYY',
  lll: 'MMM D, YYYY h:mm A',
  llll: 'ddd, MMM D, YYYY h:mm A',
} as const;

export type ILocalizedDatetimeFormatToken = keyof typeof LOCALIZED_DATETIME_FORMAT_MAP;

export interface IDatetimeFormatWriter {
  sql(parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>): string;
  join(values: ReadonlyArray<string>, separator: string): string;
  bytes(value: string): number;
  allocate(bytes: number): void;
}

const unmeteredSql = (parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>): string => {
  let result = parts[0];
  for (let i = 0; i < values.length; i++) result += String(values[i]) + parts[i + 1];
  return result;
};

type IDatetimeFormatSqlBuilder = (
  datetimeSql: string,
  timezoneOffsetSql: string,
  writer?: IDatetimeFormatWriter
) => string;

export const DATETIME_FORMAT_SQL_BUILDERS = {
  HH24: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'HH24')`,
  HH12: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'HH12')`,
  MI: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'MI')`,
  MS: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'MS')`,
  SS: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'SS')`,
  Month: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMonth')`,
  MONTH: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMONTH')`,
  month: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMmonth')`,
  Day: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMDay')`,
  DAY: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMDAY')`,
  day: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMday')`,
  YYYY: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'YYYY')`,
  MMMM: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMonth')`,
  dddd: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMDay')`,
  ddd: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMDy')`,
  dd: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`LEFT(TO_CHAR(${valueSql}, 'FMDy'), 2)`,
  d: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`EXTRACT(DOW FROM ${valueSql})::int::text`,
  MMM: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMon')`,
  YY: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'YY')`,
  MM: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'MM')`,
  M: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMM')`,
  DD: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'DD')`,
  D: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMDD')`,
  HH: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'HH24')`,
  H: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMHH24')`,
  hh: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'HH12')`,
  h: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMHH12')`,
  mm: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'MI')`,
  m: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMMI')`,
  ss: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'SS')`,
  s: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'FMSS')`,
  SSS: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'MS')`,
  ZZ: (_valueSql, timezoneOffsetSql, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`REPLACE(${timezoneOffsetSql}, ':', '')`,
  Z: (_valueSql, timezoneOffsetSql, _writer?: IDatetimeFormatWriter) => timezoneOffsetSql,
  A: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`TO_CHAR(${valueSql}, 'AM')`,
  a: (valueSql, _offset?: string, writer?: IDatetimeFormatWriter) =>
    (writer?.sql ?? unmeteredSql)`LOWER(TO_CHAR(${valueSql}, 'AM'))`,
} as const satisfies Record<string, IDatetimeFormatSqlBuilder>;

export type ISupportedDatetimeFormatToken = keyof typeof DATETIME_FORMAT_SQL_BUILDERS;

export const DATETIME_FORMAT_TOKEN_TO_POSTGRES = {
  HH24: 'HH24',
  HH12: 'HH12',
  MI: 'MI',
  MS: 'MS',
  SS: 'SS',
  Month: 'FMMonth',
  MONTH: 'FMMONTH',
  month: 'FMmonth',
  Day: 'FMDay',
  DAY: 'FMDAY',
  day: 'FMday',
  dddd: 'FMDay',
  ddd: 'FMDy',
  dd: 'FMDy',
  d: 'D',
  YYYY: 'YYYY',
  YY: 'YY',
  MMMM: 'FMMonth',
  MMM: 'FMMon',
  MM: 'MM',
  M: 'FMMM',
  DD: 'DD',
  D: 'FMDD',
  HH: 'HH24',
  H: 'FMHH24',
  hh: 'HH12',
  h: 'FMHH12',
  mm: 'MI',
  m: 'FMMI',
  ss: 'SS',
  s: 'FMSS',
  SSS: 'MS',
  Z: 'OF',
  ZZ: 'OF',
  A: 'AM',
  a: 'am',
} as const satisfies Record<ISupportedDatetimeFormatToken, string>;

export const DATETIME_FORMAT_TOKEN_TO_POSTGRES_PARSE = {
  ...DATETIME_FORMAT_TOKEN_TO_POSTGRES,
  // Both tokens accept `+HH`, `+HHMM` and `+HH:MM`; buildDatetimeParseSql rewrites the offset to
  // a colon form before parsing and applies the offset itself.
  Z: 'TZH:TZM',
  ZZ: 'TZH:TZM',
} as const satisfies Record<ISupportedDatetimeFormatToken, string>;

const sortedLocalizedDatetimeFormatTokens = (
  Object.keys(LOCALIZED_DATETIME_FORMAT_MAP) as ILocalizedDatetimeFormatToken[]
).sort((a, b) => b.length - a.length);

const sortedSupportedDatetimeFormatTokens = (
  Object.keys(DATETIME_FORMAT_SQL_BUILDERS) as ISupportedDatetimeFormatToken[]
).sort((a, b) => b.length - a.length);

const timezoneFormatTokens = new Set<ISupportedDatetimeFormatToken>(['Z', 'ZZ']);

const CASE_INSENSITIVE_SHORT_MONTH_REGEX =
  '([Jj][Aa][Nn]|[Ff][Ee][Bb]|[Mm][Aa][Rr]|[Aa][Pp][Rr]|[Mm][Aa][Yy]|[Jj][Uu][Nn]|[Jj][Uu][Ll]|[Aa][Uu][Gg]|[Ss][Ee][Pp]|[Oo][Cc][Tt]|[Nn][Oo][Vv]|[Dd][Ee][Cc])';
const CASE_INSENSITIVE_FULL_MONTH_REGEX =
  '([Jj][Aa][Nn][Uu][Aa][Rr][Yy]|[Ff][Ee][Bb][Rr][Uu][Aa][Rr][Yy]|[Mm][Aa][Rr][Cc][Hh]|[Aa][Pp][Rr][Ii][Ll]|[Mm][Aa][Yy]|[Jj][Uu][Nn][Ee]|[Jj][Uu][Ll][Yy]|[Aa][Uu][Gg][Uu][Ss][Tt]|[Ss][Ee][Pp][Tt][Ee][Mm][Bb][Ee][Rr]|[Oo][Cc][Tt][Oo][Bb][Ee][Rr]|[Nn][Oo][Vv][Ee][Mm][Bb][Ee][Rr]|[Dd][Ee][Cc][Ee][Mm][Bb][Ee][Rr])';
const CASE_INSENSITIVE_SHORT_DAY_REGEX =
  '([Ss][Uu][Nn]|[Mm][Oo][Nn]|[Tt][Uu][Ee]|[Ww][Ee][Dd]|[Tt][Hh][Uu]|[Ff][Rr][Ii]|[Ss][Aa][Tt])';
const CASE_INSENSITIVE_FULL_DAY_REGEX =
  '([Ss][Uu][Nn][Dd][Aa][Yy]|[Mm][Oo][Nn][Dd][Aa][Yy]|[Tt][Uu][Ee][Ss][Dd][Aa][Yy]|[Ww][Ee][Dd][Nn][Ee][Ss][Dd][Aa][Yy]|[Tt][Hh][Uu][Rr][Ss][Dd][Aa][Yy]|[Ff][Rr][Ii][Dd][Aa][Yy]|[Ss][Aa][Tt][Uu][Rr][Dd][Aa][Yy])';

const VARIABLE_WIDTH_NUMERIC_PARSE_TOKENS = new Set<ISupportedDatetimeFormatToken>([
  'M',
  'D',
  'H',
  'h',
  'm',
  's',
  'MS',
  'SSS',
]);

// Note: Never put '?' inside these regex strings because v1 Knex raw bindings treat '?' as placeholders.
// Every token contributes exactly one capture group, so a token's capture index is its token
// position plus one. buildDatetimeParseSql uses those captures to locate and normalize the
// day-of-month numeral and to read the numeric timezone offset.
const DATETIME_PARSE_SOURCE_TOKEN_PATTERNS: Record<ISupportedDatetimeFormatToken, string> = {
  HH24: '([01]\\d|2[0-3])',
  HH12: '(0[1-9]|1[0-2])',
  MI: '([0-5]\\d)',
  MS: '(\\d{1,3})',
  SS: '([0-5]\\d)',
  Month: CASE_INSENSITIVE_FULL_MONTH_REGEX,
  MONTH: CASE_INSENSITIVE_FULL_MONTH_REGEX,
  month: CASE_INSENSITIVE_FULL_MONTH_REGEX,
  Day: CASE_INSENSITIVE_FULL_DAY_REGEX,
  DAY: CASE_INSENSITIVE_FULL_DAY_REGEX,
  day: CASE_INSENSITIVE_FULL_DAY_REGEX,
  YYYY: '(\\d{4})',
  MMMM: CASE_INSENSITIVE_FULL_MONTH_REGEX,
  dddd: CASE_INSENSITIVE_FULL_DAY_REGEX,
  ddd: CASE_INSENSITIVE_SHORT_DAY_REGEX,
  dd: CASE_INSENSITIVE_SHORT_DAY_REGEX,
  d: '([1-7])',
  MMM: CASE_INSENSITIVE_SHORT_MONTH_REGEX,
  YY: '(\\d{2})',
  // Reject invalid calendar months before they can reach PostgreSQL's parser.
  MM: '(0[1-9]|1[0-2])',
  M: '(0[1-9]|1[0-2]|[1-9])',
  DD: '(0[1-9]|[12]\\d|3[01])',
  D: '(0{0,1}[1-9]|[12]\\d|3[01])',
  HH: '([01]\\d|2[0-3])',
  H: '([01]\\d|2[0-3]|\\d)',
  hh: '(0[1-9]|1[0-2])',
  h: '(0[1-9]|1[0-2]|[1-9])',
  mm: '([0-5]\\d)',
  m: '([0-5]\\d|\\d)',
  ss: '([0-5]\\d)',
  s: '([0-5]\\d|\\d)',
  SSS: '(\\d{1,3})',
  // Keep a single capture per token and avoid '?' (Knex raw binding placeholders).
  Z: '([+-]\\d{2}:\\d{2}|[+-]\\d{4}|[+-]\\d{2}|[Zz])',
  ZZ: '([+-]\\d{2}:\\d{2}|[+-]\\d{4}|[+-]\\d{2}|[Zz])',
  A: '([AaPp][Mm])',
  a: '([AaPp][Mm])',
};

const DEFAULT_TIMEZONE_OFFSET_SQL = "'+00:00'";

const toSqlStringLiteral = (literal: string, writer?: IDatetimeFormatWriter): string => {
  if (writer) {
    let quotes = 0;
    for (const char of literal) if (char === "'") quotes++;
    writer.allocate(writer.bytes(literal) + quotes);
  }
  const escaped = literal.replaceAll("'", "''");
  return (writer?.sql ?? unmeteredSql)`'${escaped}'`;
};

const parseSqlStringLiteral = (expr: string): string | null => {
  const trimmed = expr.trim();
  if (!trimmed.startsWith("'") || !trimmed.endsWith("'")) {
    return null;
  }

  return trimmed.slice(1, -1).replaceAll("''", "'");
};

const shouldMatchSingleCharToken = (literal: string, index: number): boolean => {
  const prevChar = index > 0 ? literal[index - 1] : '';
  const nextChar = index + 1 < literal.length ? literal[index + 1] : '';
  const prevIsAlpha = /[A-Z]/i.test(prevChar);
  const nextIsAlpha = /[A-Z]/i.test(nextChar);
  return !prevIsAlpha && !nextIsAlpha;
};

export const expandLocalizedDatetimeFormat = (
  literal: string,
  writer?: IDatetimeFormatWriter
): string => {
  const parts: string[] = [];
  let start = 0;
  let noClosingBracket = false;
  for (let i = 0; i < literal.length;) {
    if (literal[i] === '[' && !noClosingBracket) {
      const closeIndex = literal.indexOf(']', i + 1);
      if (closeIndex !== -1) {
        i = closeIndex + 1;
        continue;
      }
      noClosingBracket = true;
    }
    const token = sortedLocalizedDatetimeFormatTokens.find((candidate) =>
      literal.startsWith(candidate, i)
    );
    if (token && (token.length !== 1 || shouldMatchSingleCharToken(literal, i))) {
      parts.push(literal.slice(start, i), LOCALIZED_DATETIME_FORMAT_MAP[token]);
      i += token.length;
      start = i;
    } else {
      i++;
    }
  }
  if (start === 0) return literal;
  parts.push(literal.slice(start));
  return writer ? writer.join(parts, '') : parts.join('');
};

const forEachSupportedDatetimeFormatToken = (
  literal: string,
  options: {
    onToken: (token: ISupportedDatetimeFormatToken) => void;
    onLiteralChar: (char: string, isEscaped?: boolean) => void;
  },
  writer?: IDatetimeFormatWriter
) => {
  const expandedLiteral = expandLocalizedDatetimeFormat(literal, writer);
  let lastTokenEnd = -1;
  let noClosingBracket = false;

  for (let i = 0; i < expandedLiteral.length;) {
    if (expandedLiteral[i] === '[' && !noClosingBracket) {
      const closeIndex = expandedLiteral.indexOf(']', i + 1);
      if (closeIndex !== -1) {
        const escapedText = expandedLiteral.slice(i + 1, closeIndex);
        for (let j = 0; j < escapedText.length;) {
          const width = (escapedText.codePointAt(j) ?? 0) > 0xffff ? 2 : 1;
          options.onLiteralChar(escapedText.slice(j, j + width), true);
          j += width;
        }
        i = closeIndex + 1;
        continue;
      }
      noClosingBracket = true;
    }

    const token = sortedSupportedDatetimeFormatTokens.find((candidate) =>
      expandedLiteral.startsWith(candidate, i)
    );

    if (token) {
      const isAdjacentTrailingTimezone =
        token === 'Z' && lastTokenEnd === i && !/[a-z]/i.test(expandedLiteral[i + 1] ?? '');
      if (
        token.length === 1 &&
        !shouldMatchSingleCharToken(expandedLiteral, i) &&
        !isAdjacentTrailingTimezone
      ) {
        options.onLiteralChar(expandedLiteral[i], false);
        i += 1;
        continue;
      }

      options.onToken(token);
      i += token.length;
      lastTokenEnd = i;
      continue;
    }

    const width = (expandedLiteral.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
    options.onLiteralChar(expandedLiteral.slice(i, i + width), false);
    i += width;
  }
};

const buildDatetimeFormatSqlFromLiteral = (
  datetimeSql: string,
  formatLiteral: string,
  timezoneOffsetSql: string,
  writer?: IDatetimeFormatWriter
): string => {
  const sqlParts: string[] = [];
  const literalParts: string[] = [];

  const flushLiteral = () => {
    if (!literalParts.length) {
      return;
    }

    const literal = writer ? writer.join(literalParts, '') : literalParts.join('');
    sqlParts.push(toSqlStringLiteral(literal, writer));
    literalParts.length = 0;
  };

  forEachSupportedDatetimeFormatToken(
    formatLiteral,
    {
      onToken: (token) => {
        flushLiteral();
        sqlParts.push(DATETIME_FORMAT_SQL_BUILDERS[token](datetimeSql, timezoneOffsetSql, writer));
      },
      onLiteralChar: (char) => {
        literalParts.push(char);
      },
    },
    writer
  );

  flushLiteral();

  if (!sqlParts.length) {
    return "''";
  }

  return writer ? writer.join(sqlParts, ' || ') : sqlParts.join(' || ');
};

const resolveFormatLiteral = (formatExpr?: string | null): string | null => {
  if (typeof formatExpr !== 'string') {
    return DEFAULT_DATETIME_FORMAT_LITERAL;
  }

  const trimmed = formatExpr.trim();
  if (!trimmed) {
    return DEFAULT_DATETIME_FORMAT_LITERAL;
  }

  return parseSqlStringLiteral(trimmed);
};

// PostgreSQL templates read bare letters as pattern keys, so a literal `T` between `DD` and `HH`
// turns into the `DDTH` ordinal suffix. Quote literal letters the way bracketed text is quoted.
const POSTGRES_TEMPLATE_LETTER_REGEX = /^[a-z]$/i;

const normalizeDatetimeFormatLiteral = (
  literal: string,
  writer: IDatetimeFormatWriter | undefined,
  tokenMap: Record<ISupportedDatetimeFormatToken, string>,
  forParsing: boolean
): string => {
  const parts: string[] = [];
  const escapedParts: string[] = [];

  const flushEscaped = () => {
    if (!escapedParts.length) {
      return;
    }
    const escapedText = writer ? writer.join(escapedParts, '') : escapedParts.join('');
    parts.push('"' + escapedText.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"');
    escapedParts.length = 0;
  };

  forEachSupportedDatetimeFormatToken(
    literal,
    {
      onToken: (token) => {
        flushEscaped();
        parts.push(tokenMap[token]);
      },
      onLiteralChar: (char, isEscaped) => {
        if (isEscaped || (forParsing && POSTGRES_TEMPLATE_LETTER_REGEX.test(char))) {
          escapedParts.push(char);
        } else {
          flushEscaped();
          parts.push(char);
        }
      },
    },
    writer
  );

  flushEscaped();

  return writer ? writer.join(parts, '') : parts.join('');
};

export const buildDatetimeFormatSql = (
  datetimeSql: string,
  formatExpr?: string | null,
  timezoneOffsetSql: string = DEFAULT_TIMEZONE_OFFSET_SQL,
  writer?: IDatetimeFormatWriter
): string => {
  const formatLiteral = resolveFormatLiteral(formatExpr);
  if (formatLiteral == null) {
    const normalizedFormatSql = normalizeDatetimeFormatExpression(formatExpr, writer);
    return (writer?.sql ?? unmeteredSql)`TO_CHAR(${datetimeSql}, ${normalizedFormatSql})`;
  }

  const effectiveFormat = formatLiteral || DEFAULT_DATETIME_FORMAT_LITERAL;
  return buildDatetimeFormatSqlFromLiteral(datetimeSql, effectiveFormat, timezoneOffsetSql, writer);
};

const normalizeDatetimeFormatExpressionWithMap = (
  formatExpr: string | null | undefined,
  tokenMap: Record<ISupportedDatetimeFormatToken, string>,
  writer?: IDatetimeFormatWriter,
  forParsing = false
): string => {
  if (typeof formatExpr !== 'string') {
    return DEFAULT_DATETIME_FORMAT_EXPR;
  }

  const trimmed = formatExpr.trim();
  if (!trimmed) {
    return DEFAULT_DATETIME_FORMAT_EXPR;
  }

  if (!trimmed.startsWith("'") || !trimmed.endsWith("'")) {
    return formatExpr;
  }

  const rawLiteral = trimmed.slice(1, -1);
  const literal = forParsing ? rawLiteral.replaceAll("''", "'") : rawLiteral;
  const normalizedLiteral = normalizeDatetimeFormatLiteral(literal, writer, tokenMap, forParsing);
  return toSqlStringLiteral(normalizedLiteral, writer);
};

export const normalizeDatetimeFormatExpression = (
  formatExpr?: string | null,
  writer?: IDatetimeFormatWriter
): string =>
  normalizeDatetimeFormatExpressionWithMap(formatExpr, DATETIME_FORMAT_TOKEN_TO_POSTGRES, writer);

export const normalizeDatetimeParseFormatExpression = (
  formatExpr?: string | null,
  writer?: IDatetimeFormatWriter
): string =>
  normalizeDatetimeFormatExpressionWithMap(
    formatExpr,
    DATETIME_FORMAT_TOKEN_TO_POSTGRES_PARSE,
    writer,
    true
  );

export const resolveDatetimeTimezoneToken = (
  formatExpr?: string | null,
  writer?: IDatetimeFormatWriter
): 'Z' | 'ZZ' | null => {
  const formatLiteral = resolveFormatLiteral(formatExpr);
  if (formatLiteral == null) {
    return null;
  }

  let detected: 'Z' | 'ZZ' | null = null;
  forEachSupportedDatetimeFormatToken(
    formatLiteral,
    {
      onToken: (token) => {
        if (timezoneFormatTokens.has(token)) {
          detected = token as 'Z' | 'ZZ';
        }
      },
      onLiteralChar: () => {
        return;
      },
    },
    writer
  );

  return detected;
};

export const hasDatetimeTimezoneToken = (
  formatExpr?: string | null,
  writer?: IDatetimeFormatWriter
): boolean | null => {
  const formatLiteral = resolveFormatLiteral(formatExpr);
  if (formatLiteral == null) {
    return null;
  }

  return resolveDatetimeTimezoneToken(formatExpr, writer) !== null;
};

export const buildDatetimeParseGuardRegex = (
  formatExpr?: string | null,
  writer?: IDatetimeFormatWriter
): string | null => {
  const formatLiteral = resolveFormatLiteral(formatExpr);
  if (formatLiteral == null) {
    return null;
  }

  const parts = ['^'];
  let lastToken: ISupportedDatetimeFormatToken | null = null;

  forEachSupportedDatetimeFormatToken(
    formatLiteral,
    {
      onToken: (token) => {
        parts.push(DATETIME_PARSE_SOURCE_TOKEN_PATTERNS[token]);
        lastToken = token;
      },
      onLiteralChar: (char) => {
        lastToken = null;
        if (/\s/.test(char)) {
          parts.push('\\s');
        } else {
          parts.push(char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        }
      },
    },
    writer
  );

  // Dayjs accepts trailing characters once the expected tokens match. Require a non-letter
  // boundary after standalone Z/z and a non-digit boundary after variable-width numbers.
  if (lastToken === 'Z' || lastToken === 'ZZ') {
    parts[parts.length - 1] = '([+-]\\d{2}(:{0,1}\\d{2}){0,1}.*$|[Zz]($|[^A-Za-z].*$))';
  } else {
    parts.push(
      lastToken && VARIABLE_WIDTH_NUMERIC_PARSE_TOKENS.has(lastToken) ? '($|[^0-9].*$)' : '.*$'
    );
  }
  return writer ? writer.join(parts, '') : parts.join('');
};

/**
 * Parse the first matching custom-format prefix. Parse the first day of the month and then
 * add the day offset, matching Dayjs calendar rollover without PostgreSQL rejecting a row.
 * Explicit offsets are applied arithmetically, including offsets outside PostgreSQL's limit.
 */
export const buildDatetimeParseSql = (
  textSql: string,
  formatExpr: string | null | undefined,
  timeZoneSql: string,
  writer?: IDatetimeFormatWriter
): string => {
  const sql = writer?.sql ?? unmeteredSql;
  const normalizedFormatSql = normalizeDatetimeParseFormatExpression(formatExpr, writer);
  const formatLiteral = resolveFormatLiteral(formatExpr);
  if (formatLiteral == null) {
    return sql`TO_TIMESTAMP(${textSql}::text, ${normalizedFormatSql})`;
  }

  const patternParts: string[] = ['^'];
  type TokenPosition = { group: number; part: number };
  const days: TokenPosition[] = [];
  const offsets: TokenPosition[] = [];
  let group = 0;
  forEachSupportedDatetimeFormatToken(
    formatLiteral,
    {
      onToken: (token) => {
        group++;
        if (token === 'D' || token === 'DD') days.push({ group, part: patternParts.length });
        if (timezoneFormatTokens.has(token)) offsets.push({ group, part: patternParts.length });
        patternParts.push(DATETIME_PARSE_SOURCE_TOKEN_PATTERNS[token]);
      },
      onLiteralChar: (char) => {
        patternParts.push(/\s/.test(char) ? '\\s' : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      },
    },
    writer
  );
  const joinPattern = (parts: string[]) => (writer ? writer.join(parts, '') : parts.join(''));
  const pattern = joinPattern(patternParts);
  const capturesSql = sql`REGEXP_MATCH(${textSql}::text, ${toSqlStringLiteral(pattern, writer)})`;
  const startOf = ({ part }: TokenPosition) => {
    if (part === 1) return '1';
    // Capture the prefix and match the suffix too so adjacent variable-width tokens stay aligned.
    const before = joinPattern(patternParts.slice(1, part));
    const after = joinPattern(patternParts.slice(part));
    const prefix = toSqlStringLiteral(sql`^(${before})${after}`, writer);
    return sql`1 + LENGTH(SUBSTRING(${textSql}::text FROM ${prefix}))`;
  };

  const prefixPatternSql = toSqlStringLiteral(sql`^(${pattern.slice(1)})`, writer);
  let parseTextSql = sql`SUBSTRING(${textSql}::text FROM ${prefixPatternSql})`;
  const day = days.length === 1 ? days[0] : null;
  const offset = offsets.length === 1 ? offsets[0] : null;
  const daySql = day ? sql`(${capturesSql})[${day.group}]` : null;
  if (day && daySql) {
    parseTextSql = sql`OVERLAY(${parseTextSql} PLACING LPAD('1', LENGTH(${daySql}), '0') FROM (${startOf(day)}) FOR LENGTH(${daySql}))`;
  }
  const offsetSql = offset ? sql`(${capturesSql})[${offset.group}]` : null;
  if (offset && offsetSql) {
    parseTextSql = sql`OVERLAY(${parseTextSql} PLACING '+00:00' FROM (${startOf(offset)}) FOR LENGTH(${offsetSql}))`;
  }

  const timestampSql = sql`TO_TIMESTAMP(${parseTextSql}, ${normalizedFormatSql})`;
  const wallClockSql = offset
    ? sql`(${timestampSql} AT TIME ZONE 'UTC')`
    : sql`(${timestampSql})::timestamp`;
  const dayAdjustedSql = daySql
    ? sql`(${wallClockSql} + (${daySql}::int - 1) * INTERVAL '1 day')`
    : wallClockSql;
  if (!offsetSql) {
    return sql`(${dayAdjustedSql}) AT TIME ZONE ${timeZoneSql}`;
  }

  const offsetDigitsSql = sql`REPLACE(${offsetSql}, ':', '')`;
  const offsetMinutesSql = sql`(CASE WHEN UPPER(${offsetSql}) = 'Z' THEN 0 ELSE (CASE WHEN LEFT(${offsetSql}, 1) = '-' THEN -1 ELSE 1 END) * (SUBSTRING(${offsetDigitsSql} FROM 2 FOR 2)::int * 60 + COALESCE(NULLIF(SUBSTRING(${offsetDigitsSql} FROM 4 FOR 2), ''), '0')::int) END)`;
  return sql`((${dayAdjustedSql} - ${offsetMinutesSql} * INTERVAL '1 minute') AT TIME ZONE 'UTC')`;
};
