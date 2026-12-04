import type { ScheduledTimingIR, ScheduledWeekday } from './types';

const CRON_PRESETS: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const WEEKDAY_TOKENS: ReadonlyArray<ScheduledWeekday> = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

const WEEKDAY_NAME_MAP: Readonly<Record<string, ScheduledWeekday>> = {
  '0': 'SU',
  '7': 'SU',
  SUN: 'SU',
  SU: 'SU',
  '1': 'MO',
  MON: 'MO',
  MO: 'MO',
  '2': 'TU',
  TUE: 'TU',
  TU: 'TU',
  '3': 'WE',
  WED: 'WE',
  WE: 'WE',
  '4': 'TH',
  THU: 'TH',
  TH: 'TH',
  '5': 'FR',
  FRI: 'FR',
  FR: 'FR',
  '6': 'SA',
  SAT: 'SA',
  SA: 'SA',
};

const MONTH_NAME_MAP: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

function parseCronNumber(
  raw: string,
  min: number,
  max: number,
  nameMap?: Readonly<Record<string, number>>
): number | null {
  const upper = raw.trim().toUpperCase();
  if (nameMap && upper in nameMap) return nameMap[upper]!;
  if (!/^-?\d+$/.test(upper)) return null;
  const n = Number(upper);
  return n >= min && n <= max ? n : null;
}

function buildNumberRange(start: number, end: number, step: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= end; i += step) out.push(i);
  return out;
}

function expandNumericRange(
  rangePart: string,
  step: number,
  min: number,
  max: number,
  nameMap?: Readonly<Record<string, number>>
): number[] | null {
  const [rawStart, rawEnd] = rangePart.split('-');
  const start = parseCronNumber(rawStart ?? '', min, max, nameMap);
  const end = parseCronNumber(rawEnd ?? '', min, max, nameMap);
  if (start === null || end === null || start > end) return null;
  return buildNumberRange(start, end, step);
}

function expandNumericToken(
  part: string,
  min: number,
  max: number,
  nameMap?: Readonly<Record<string, number>>
): number[] | null {
  const trimmed = part.trim();
  if (!trimmed) return null;
  const [rangePart, stepPart] = trimmed.split('/');
  const step = stepPart !== undefined ? Number(stepPart) : 1;
  if (stepPart !== undefined && (!Number.isInteger(step) || step < 1)) return null;

  if (rangePart === '*') return buildNumberRange(min, max, step);
  if (rangePart!.includes('-')) return expandNumericRange(rangePart!, step, min, max, nameMap);
  if (stepPart !== undefined) return null;
  const single = parseCronNumber(rangePart!, min, max, nameMap);
  return single === null ? null : [single];
}

function expandNumericList(
  expr: string,
  min: number,
  max: number,
  nameMap?: Readonly<Record<string, number>>
): number[] | null {
  const out = new Set<number>();
  for (const part of expr.split(',')) {
    const values = expandNumericToken(part, min, max, nameMap);
    if (!values) return null;
    for (const v of values) out.add(v);
  }
  return out.size > 0 ? Array.from(out).sort((a, b) => a - b) : null;
}

function weekdayNumericOrder(token: string): number | null {
  const upper = token.trim().toUpperCase();
  if (/^[0-7]$/.test(upper)) return Number(upper);
  const mapped = WEEKDAY_NAME_MAP[upper];
  return mapped ? WEEKDAY_TOKENS.indexOf(mapped) : null;
}

function expandDowToken(trimmed: string): ScheduledWeekday[] | null {
  if (!trimmed) return null;
  if (trimmed.includes('-')) {
    const [rawA, rawB] = trimmed.split('-');
    const a = weekdayNumericOrder(rawA ?? '');
    const b = weekdayNumericOrder(rawB ?? '');
    if (a === null || b === null) return null;
    const end = a <= b ? b : b + 7;
    const range: ScheduledWeekday[] = [];
    for (let i = a; i <= end; i += 1) range.push(WEEKDAY_TOKENS[i % 7]!);
    return range;
  }
  const direct = WEEKDAY_NAME_MAP[trimmed];
  return direct ? [direct] : null;
}

function expandDowList(expr: string): ScheduledWeekday[] | null {
  const out: ScheduledWeekday[] = [];
  const seen = new Set<ScheduledWeekday>();
  for (const part of expr.split(',')) {
    const days = expandDowToken(part.trim().toUpperCase());
    if (!days) return null;
    for (const day of days) {
      if (!seen.has(day)) {
        seen.add(day);
        out.push(day);
      }
    }
  }
  return out.length > 0 ? out : null;
}

function splitCronFields(rawCron: string): [string, string, string, string, string] | null {
  const normalized = CRON_PRESETS[rawCron.trim().toLowerCase()] ?? rawCron.trim();
  const parts = normalized.split(/\s+/);
  if (parts.length !== 5) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!, parts[4]!];
}

function compileHourlyRrule(
  hourExpr: string,
  minute: number,
  rawCron: string
):
  | { readonly ok: true; readonly rrules: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  const stepHourMatch = /^\*\/(\d+)$/.exec(hourExpr.trim());
  const interval = stepHourMatch ? Number(stepHourMatch[1]) : 1;
  if (interval < 1 || interval > 23) {
    return {
      ok: false,
      error: `Invalid hourly step in cron '${rawCron}': interval must be 1..23.`,
    };
  }
  const rrule =
    interval === 1
      ? `FREQ=HOURLY;BYMINUTE=${minute}`
      : `FREQ=HOURLY;INTERVAL=${interval};BYMINUTE=${minute}`;
  return { ok: true, rrules: [rrule] };
}

function parseOptionalCronField<T>(
  expr: string,
  label: string,
  rawCron: string,
  parser: (v: string) => T | null
):
  | { readonly ok: true; readonly value: T | null }
  | { readonly ok: false; readonly error: string } {
  if (expr === '*') return { ok: true, value: null };
  const parsed = parser(expr);
  return parsed
    ? { ok: true, value: parsed }
    : { ok: false, error: `Invalid ${label} field '${expr}' in cron '${rawCron}'.` };
}

function compileCalendarRrules(params: {
  readonly rawCron: string;
  readonly minute: number;
  readonly hours: number[];
  readonly domExpr: string;
  readonly monthExpr: string;
  readonly dowExpr: string;
}):
  | { readonly ok: true; readonly rrules: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  const { rawCron, minute, hours, domExpr, monthExpr, dowExpr } = params;
  const monthRes = parseOptionalCronField(monthExpr, 'month', rawCron, (e) =>
    expandNumericList(e, 1, 12, MONTH_NAME_MAP)
  );
  if (!monthRes.ok) return monthRes;
  const domRes = parseOptionalCronField(domExpr, 'day-of-month', rawCron, (e) =>
    expandNumericList(e, 1, 31)
  );
  if (!domRes.ok) return domRes;
  const dowRes = parseOptionalCronField(dowExpr, 'day-of-week', rawCron, expandDowList);
  if (!dowRes.ok) return dowRes;

  const months = monthRes.value;
  const doms = domRes.value;
  const dows = dowRes.value;
  const byHour = `BYHOUR=${hours.join(',')}`;
  const byMonthPart = months ? `;BYMONTH=${months.join(',')}` : '';

  if (!doms && !dows) {
    return {
      ok: true,
      rrules: [
        `${months ? 'FREQ=YEARLY' : 'FREQ=DAILY'}${byMonthPart};${byHour};BYMINUTE=${minute}`,
      ],
    };
  }
  const rules: string[] = [];
  if (dows) {
    rules.push(`FREQ=WEEKLY${byMonthPart};BYDAY=${dows.join(',')};${byHour};BYMINUTE=${minute}`);
  }
  if (doms) {
    rules.push(
      `FREQ=${months ? 'YEARLY' : 'MONTHLY'}${byMonthPart};BYMONTHDAY=${doms.join(',')};${byHour};BYMINUTE=${minute}`
    );
  }
  return { ok: true, rrules: rules };
}

export function compileCronToRrules(
  rawCron: string
):
  | { readonly ok: true; readonly rrules: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  const fields = splitCronFields(rawCron);
  if (!fields) {
    return {
      ok: false,
      error: `Invalid cron expression '${rawCron}': expected 5 fields (minute hour dayOfMonth month dayOfWeek).`,
    };
  }
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = fields;

  const mins = expandNumericList(minExpr, 0, 59);
  if (!mins || mins.length !== 1) {
    return {
      ok: false,
      error: `Invalid routine cron '${rawCron}': Teable Routines require >= 1 hour spacing and a single fixed minute (0..59), got minute '${minExpr}'.`,
    };
  }
  const minute = mins[0]!;

  const trimmedHour = hourExpr.trim();
  const isHourlyWildcard = trimmedHour === '*' || /^\*\/\d+$/.test(trimmedHour);
  if (isHourlyWildcard && domExpr === '*' && monthExpr === '*' && dowExpr === '*') {
    return compileHourlyRrule(hourExpr, minute, rawCron);
  }

  const hours = expandNumericList(hourExpr, 0, 23);
  if (!hours) {
    return { ok: false, error: `Invalid hour field '${hourExpr}' in cron '${rawCron}'.` };
  }
  return compileCalendarRrules({ rawCron, minute, hours, domExpr, monthExpr, dowExpr });
}

function tryCompileMinuteTiming(
  minExpr: string,
  hourExpr: string,
  domExpr: string,
  dowExpr: string
): ScheduledTimingIR | null {
  if (hourExpr !== '*' || domExpr !== '*' || dowExpr !== '*') return null;
  if (minExpr !== '*' && !/^\*\/\d+$/.test(minExpr)) return null;
  const interval = minExpr === '*' ? 1 : Number(minExpr.slice(2));
  return interval >= 1 && interval <= 60 ? { type: 'minutes', interval } : null;
}

function tryCompileHourlyTiming(
  hourExpr: string,
  domExpr: string,
  dowExpr: string
): ScheduledTimingIR | null {
  if (domExpr !== '*' || dowExpr !== '*') return null;
  if (hourExpr !== '*' && !/^\*\/\d+$/.test(hourExpr)) return null;
  const interval = hourExpr === '*' ? 1 : Number(hourExpr.slice(2));
  return interval >= 1 && interval <= 24 ? { type: 'hours', interval } : null;
}

function compileCalendarTiming(params: {
  readonly rawCron: string;
  readonly domExpr: string;
  readonly dowExpr: string;
  readonly triggerTime: { readonly hour: number; readonly minute: number };
}):
  | { readonly ok: true; readonly timing: ScheduledTimingIR }
  | { readonly ok: false; readonly error: string } {
  const { rawCron, domExpr, dowExpr, triggerTime } = params;
  if (domExpr === '*' && dowExpr === '*') {
    return { ok: true, timing: { type: 'days', interval: 1, triggerTime } };
  }
  if (domExpr === '*' && dowExpr !== '*') {
    const weekdays = expandDowList(dowExpr);
    return weekdays
      ? { ok: true, timing: { type: 'weeks', interval: 1, weekdays, triggerTime } }
      : { ok: false, error: `Invalid weekday '${dowExpr}' in cron '${rawCron}'.` };
  }
  if (domExpr !== '*' && dowExpr === '*') {
    const daysOfMonth = expandNumericList(domExpr, 1, 31);
    return daysOfMonth
      ? { ok: true, timing: { type: 'months', interval: 1, daysOfMonth, triggerTime } }
      : { ok: false, error: `Invalid day-of-month '${domExpr}' in cron '${rawCron}'.` };
  }
  return {
    ok: false,
    error: `Scheduled workflow cron '${rawCron}' cannot combine both day-of-month and day-of-week; use explicit timing instead.`,
  };
}

export function compileCronToScheduleTiming(
  rawCron: string
):
  | { readonly ok: true; readonly timing: ScheduledTimingIR }
  | { readonly ok: false; readonly error: string } {
  const fields = splitCronFields(rawCron);
  if (!fields) {
    return {
      ok: false,
      error: `Invalid cron expression '${rawCron}': expected 5 fields (minute hour dayOfMonth month dayOfWeek).`,
    };
  }
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = fields;
  if (monthExpr !== '*') {
    return {
      ok: false,
      error: `Scheduled workflow cron '${rawCron}' with month filter '${monthExpr}' is not supported by Teable Workflow timing; use explicit 'timing' or omit month.`,
    };
  }

  const minTiming = tryCompileMinuteTiming(minExpr, hourExpr, domExpr, dowExpr);
  if (minTiming) return { ok: true, timing: minTiming };

  const mins = expandNumericList(minExpr, 0, 59);
  if (!mins || mins.length !== 1) {
    return {
      ok: false,
      error: `Scheduled workflow cron '${rawCron}' must either use '* * * * *' / '*/N * * * *' or specify a single minute.`,
    };
  }

  const hourlyTiming = tryCompileHourlyTiming(hourExpr, domExpr, dowExpr);
  if (hourlyTiming) return { ok: true, timing: hourlyTiming };

  const hours = expandNumericList(hourExpr, 0, 23);
  if (!hours || hours.length !== 1) {
    return {
      ok: false,
      error: `Scheduled workflow cron '${rawCron}' requires a single hour when triggering daily/weekly/monthly (got '${hourExpr}').`,
    };
  }
  return compileCalendarTiming({
    rawCron,
    domExpr,
    dowExpr,
    triggerTime: { hour: hours[0]!, minute: mins[0]! },
  });
}
