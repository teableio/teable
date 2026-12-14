export type TruncateDateUnit =
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year';

export function normalizeTruncateUnitLiteral(unitLiteral: string): TruncateDateUnit {
  const trimmed = unitLiteral.trim();
  if (trimmed === 'M') {
    return 'month';
  }
  switch (trimmed.toLowerCase()) {
    case 'millisecond':
    case 'milliseconds':
    case 'ms':
      return 'millisecond';
    case 'second':
    case 'seconds':
    case 's':
    case 'sec':
    case 'secs':
      return 'second';
    case 'minute':
    case 'minutes':
    case 'min':
    case 'mins':
    case 'm':
      return 'minute';
    case 'hour':
    case 'hours':
    case 'h':
    case 'hr':
    case 'hrs':
      return 'hour';
    case 'week':
    case 'weeks':
    case 'w':
      return 'week';
    case 'month':
    case 'months':
      return 'month';
    case 'quarter':
    case 'quarters':
    case 'q':
      return 'quarter';
    case 'year':
    case 'years':
    case 'y':
      return 'year';
    case 'day':
    case 'days':
    case 'd':
    default:
      return 'day';
  }
}

export function buildDynamicTruncateUnitSql(unitExpr: string): string {
  const trimmedUnit = `BTRIM((${unitExpr})::text)`;
  const lowerUnit = `LOWER(${trimmedUnit})`;
  return `(CASE
    WHEN ${trimmedUnit} = 'M' THEN 'month'
    WHEN ${lowerUnit} IN ('millisecond', 'milliseconds', 'ms') THEN 'millisecond'
    WHEN ${lowerUnit} IN ('second', 'seconds', 's', 'sec', 'secs') THEN 'second'
    WHEN ${lowerUnit} IN ('minute', 'minutes', 'min', 'mins', 'm') THEN 'minute'
    WHEN ${lowerUnit} IN ('hour', 'hours', 'h', 'hr', 'hrs') THEN 'hour'
    WHEN ${lowerUnit} IN ('week', 'weeks', 'w') THEN 'week'
    WHEN ${lowerUnit} IN ('month', 'months') THEN 'month'
    WHEN ${lowerUnit} IN ('quarter', 'quarters', 'q') THEN 'quarter'
    WHEN ${lowerUnit} IN ('year', 'years', 'y') THEN 'year'
    ELSE 'day'
  END)`;
}

export function buildSundayWeekTruncateSql(dateSql: string): string {
  // PostgreSQL weeks start Monday; shifting local time aligns buckets with Dayjs Sunday weeks.
  return `DATE_TRUNC('week', (${dateSql}) + INTERVAL '1 day')`;
}

export function buildScaledDecimalRoundSql(
  numericValue: string,
  numericPlaces: string | undefined,
  mode: 'ceil' | 'floor' | 'awayFromZero' | 'towardZero'
): string {
  const valNum = `(${numericValue})::numeric`;
  if (numericPlaces === undefined) {
    if (mode === 'ceil') return `CEIL(${numericValue})`;
    if (mode === 'floor') return `FLOOR(${numericValue})`;
    if (mode === 'towardZero')
      return `(CASE WHEN ${valNum} IS NULL THEN NULL ELSE TRUNC(${valNum}, 0)::double precision END)`;
    return `(CASE WHEN ${valNum} IS NULL THEN NULL WHEN ${valNum} >= 0 THEN CEIL(${valNum})::double precision ELSE FLOOR(${valNum})::double precision END)`;
  }

  const rawPlaces = `FLOOR(COALESCE((${numericPlaces})::numeric, 0))`;
  const pInt = `GREATEST(-100::numeric, LEAST(100::numeric, ${rawPlaces}))::integer`;
  if (mode === 'towardZero') {
    return `(CASE WHEN ${valNum} IS NULL THEN NULL ELSE TRUNC(${valNum}, ${pInt})::double precision END)`;
  }

  const absFactor = `POWER(10::numeric, LEAST(ABS(${pInt}), 100))`;
  const scaled = `(CASE WHEN ${pInt} >= 0 THEN ${valNum} * ${absFactor} ELSE ${valNum} / ${absFactor} END)`;
  const roundedScaled =
    mode === 'ceil'
      ? `CEIL(${scaled})`
      : mode === 'floor'
        ? `FLOOR(${scaled})`
        : `(CASE WHEN ${valNum} >= 0 THEN CEIL(${scaled}) ELSE FLOOR(${scaled}) END)`;
  const unscaled = `(CASE WHEN ${pInt} >= 0 THEN ${roundedScaled} / ${absFactor} ELSE ${roundedScaled} * ${absFactor} END)`;
  return `(CASE WHEN ${valNum} IS NULL THEN NULL ELSE (${unscaled})::double precision END)`;
}

export function buildEvenSql(numericValue: string): string {
  const valNum = `(${numericValue})::numeric`;
  return `(CASE WHEN ${valNum} IS NULL THEN NULL WHEN ${valNum} = 0 THEN 0::double precision ELSE (SIGN(${valNum}) * 2 * CEIL(ABS(${valNum}) / 2))::double precision END)`;
}

export function buildFindSql(
  normalizedSearch: string,
  normalizedWithin: string,
  clampedStart?: string
): string {
  if (!clampedStart) {
    return `POSITION(${normalizedSearch} IN ${normalizedWithin})`;
  }
  const pos = `POSITION(${normalizedSearch} IN SUBSTRING(${normalizedWithin} FROM ${clampedStart}))`;
  return `(CASE WHEN ${pos} = 0 THEN 0 ELSE ${pos} + ${clampedStart} - 1 END)`;
}

export function buildSearchSql(
  normalizedSearch: string,
  normalizedWithin: string,
  clampedStart?: string
): string {
  if (!clampedStart) {
    return `NULLIF(POSITION(UPPER(${normalizedSearch}) IN UPPER(${normalizedWithin})), 0)`;
  }
  const pos = `POSITION(UPPER(${normalizedSearch}) IN UPPER(SUBSTRING(${normalizedWithin} FROM ${clampedStart})))`;
  return `(CASE WHEN ${pos} > 0 THEN ${pos} + ${clampedStart} - 1 ELSE NULL END)`;
}
