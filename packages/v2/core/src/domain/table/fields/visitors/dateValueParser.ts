/* eslint-disable regexp/use-ignore-case */
import type { DateField } from '../types/DateField';
import { getTimeZoneOffsetMs } from '../types/timeZoneOffset';

const normalizeTimeZone = (timeZone: string) =>
  timeZone.toLowerCase() === 'utc' ? 'UTC' : timeZone;

const DATE_COMPONENT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(?:[zZ]|[+-]\d{2}:\d{2})?$/;

const CANONICAL_ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// "2026", "2026-03" and six-digit years ("+002026-03-15"): JavaScript reads these ISO
// dates as UTC.
const ISO_DATE_ONLY_PATTERN = /^(?:\d{4}|[+-]\d{6})(?:-\d{2}(?:-\d{2})?)?$/;

const ISO_ZONE_SUFFIX_PATTERN = /(?:z|[+-]\d{2}:?\d{2})$/i;

// A number that can be a day past the 28th: not part of a longer number or a time.
const DAY_PAST_28_PATTERN = /(?<![\d:])(?:29|30|31)(?![\d:])/g;

const HOUR_24_PATTERN = /(?<![\d:])24(?=:)/g;

// Zones the JavaScript date parser applies: UT, UTC, GMT, Z, a US zone abbreviation,
// or a signed offset after the time.
const FREE_FORM_ZONE_PATTERN =
  /(?<![a-z])(?:ut|utc|gmt|z|[ecmp][sd]t)(?![a-z])|\d:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]m)?\s*[+-]\d/i;

const getTimeZoneOffsetMinutes = (ms: number, timeZone: string): number => {
  const offsetMs = getTimeZoneOffsetMs(ms, timeZone);
  if (offsetMs === undefined) throw new RangeError(`Invalid time zone: ${timeZone}`);
  return offsetMs / 60000;
};

/**
 * The offset in effect when a time zone's clocks show `wallClock` (its fields read
 * as UTC). The offset at the wall clock read as UTC can belong to the other side of
 * a daylight saving change, so it is checked at the instant it gives. A time the
 * change skips (02:30 when clocks jump from 02:00 to 03:00) takes the offset from
 * before the change, which moves it forward by the gap.
 */
const getWallClockOffsetMinutes = (wallClock: Date, timeZone: string): number => {
  const wallClockMs = wallClock.getTime();
  const guessed = getTimeZoneOffsetMinutes(wallClockMs, timeZone);
  const atGuess = getTimeZoneOffsetMinutes(wallClockMs - guessed * 60000, timeZone);
  if (atGuess === guessed) return guessed;
  const atRetry = getTimeZoneOffsetMinutes(wallClockMs - atGuess * 60000, timeZone);
  if (atRetry === atGuess) return atGuess;
  return Math.min(atGuess, atRetry);
};

type DateComponents = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

const parseDateComponents = (value: string): DateComponents | undefined => {
  const match = value.match(DATE_COMPONENT_PATTERN);
  if (!match) return undefined;

  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? 0),
    minute: Number(match[5] ?? 0),
    second: Number(match[6] ?? 0),
    // Digits past milliseconds are dropped, as the JavaScript parser does.
    millisecond: Number((match[7] ?? '0').slice(0, 3).padEnd(3, '0')),
  };
};

const isExactUtcDate = (date: Date, components: DateComponents): boolean =>
  !Number.isNaN(date.getTime()) &&
  date.getUTCFullYear() === components.year &&
  date.getUTCMonth() === components.month - 1 &&
  date.getUTCDate() === components.day &&
  date.getUTCHours() === components.hour &&
  date.getUTCMinutes() === components.minute &&
  date.getUTCSeconds() === components.second &&
  date.getUTCMilliseconds() === components.millisecond;

const isValidCalendarComponents = (components: DateComponents): boolean => {
  // Validate the local/wall-clock components themselves. Date.UTC and Date.parse both
  // roll invalid day/time values (2026-02-30 → 2026-03-02), so callers must reject before
  // converting timezones or offsets.
  const probe = new Date(
    Date.UTC(
      components.year,
      components.month - 1,
      components.day,
      components.hour,
      components.minute,
      components.second,
      components.millisecond
    )
  );
  return isExactUtcDate(probe, components);
};
type FieldFormatParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

const matchFieldFormat = (value: string, format: string): Record<string, string> | undefined => {
  let valueIndex = 0;
  let formatIndex = 0;
  const parts: Record<string, string> = {};

  while (formatIndex < format.length) {
    const token = /^(?:YYYY|MM|DD|HH|hh|mm|A|M|D)/.exec(format.slice(formatIndex))?.[0];
    if (token) {
      const rest = value.slice(valueIndex);
      const matched =
        token === 'A'
          ? /^(?:AM|PM)/i.exec(rest)
          : token === 'YYYY'
            ? /^(\d{4})/.exec(rest)
            : token === 'M' || token === 'D'
              ? /^(\d{1,2})/.exec(rest)
              : /^(\d{2})/.exec(rest);
      if (!matched) return undefined;
      parts[token] = matched[0];
      valueIndex += matched[0].length;
      formatIndex += token.length;
      continue;
    }

    if (value[valueIndex] !== format[formatIndex]) return undefined;
    valueIndex += 1;
    formatIndex += 1;
  }

  return valueIndex === value.length ? parts : undefined;
};

const parseFieldFormatting = (
  value: string,
  field: DateField
): FieldFormatParts | null | undefined => {
  const formatting = field.formatting();
  const hasTime = /\d{1,2}:\d{2}(?::\d{2})?/.test(value);
  const timeFormat = hasTime && formatting.time() !== 'None' ? formatting.time() : null;
  const format = timeFormat ? `${formatting.date()} ${timeFormat}` : formatting.date();
  const parts = matchFieldFormat(value, format);
  if (!parts?.YYYY) return undefined;

  let hour = Number(parts.HH ?? parts.hh ?? 0);
  if (parts.A) {
    const meridian = parts.A.toUpperCase();
    if (hour < 1 || hour > 12) return null;
    if (meridian === 'AM') hour = hour === 12 ? 0 : hour;
    if (meridian === 'PM') hour = hour === 12 ? 12 : hour + 12;
  }

  return {
    year: Number(parts.YYYY),
    month: Number(parts.MM ?? parts.M ?? 1),
    day: Number(parts.DD ?? parts.D ?? 1),
    hour,
    minute: Number(parts.mm ?? 0),
    second: 0,
    millisecond: 0,
  };
};

// Teable's date contract uses four-digit AD years. Expanded ISO years and year zero
// can be valid JavaScript Dates but cannot be sent through our timestamptz writes.
const toSupportedDateISOString = (date: Date): string | undefined => {
  const year = date.getUTCFullYear();
  return Number.isNaN(year) || year < 1 || year > 9999 ? undefined : date.toISOString();
};

/** A time zone's clock time (its fields read as UTC) as an instant. */
const wallClockToISOString = (wallClock: Date, timeZone: string): string | undefined => {
  const normalizedTimeZone = normalizeTimeZone(timeZone);
  // A clock outside the supported years is rejected before the offset lookup, which
  // cannot format dates near JavaScript's limits.
  if (!toSupportedDateISOString(wallClock)) return undefined;
  if (normalizedTimeZone === 'UTC') return wallClock.toISOString();

  const offsetMinutes = getWallClockOffsetMinutes(wallClock, normalizedTimeZone);
  return toSupportedDateISOString(new Date(wallClock.getTime() - offsetMinutes * 60000));
};

const readInServerZone = (wallClock: Date) =>
  new Date(
    wallClock.getUTCFullYear(),
    wallClock.getUTCMonth(),
    wallClock.getUTCDate(),
    wallClock.getUTCHours(),
    wallClock.getUTCMinutes(),
    wallClock.getUTCSeconds(),
    wallClock.getUTCMilliseconds()
  );

/**
 * The clock written in a date string, read as UTC. The JavaScript parser applies the
 * last zone it reads, so a trailing " GMT" overrides a zone in the string. An ISO
 * date-time ("2026-03T14:30") takes no zone name after it; its own zone gives way to "Z".
 */
const readWrittenClock = (value: string): Date => {
  const written = new Date(`${value} GMT`);
  if (!Number.isNaN(written.getTime())) return written;
  return new Date(`${value.replace(ISO_ZONE_SUFFIX_PATTERN, '')}Z`);
};

/**
 * The JavaScript parser takes any day up to 31 and rolls it into the next month
 * ("Feb 30" becomes March 2). Read with every 29, 30 and 31 as 28, a real date keeps
 * its month.
 */
const rollsIntoNextMonth = (value: string, written: Date): boolean => {
  const clamped = value.replace(DAY_PAST_28_PATTERN, '28');
  if (clamped === value) return false;
  // Hour 24 moves a reading into the next day; read at 23, both stay on the day written.
  const at23 = value.replace(HOUR_24_PATTERN, '23');
  const writtenDay = at23 === value ? written : readWrittenClock(at23);
  const clampedDay = readWrittenClock(clamped.replace(HOUR_24_PATTERN, '23'));
  return (
    !Number.isNaN(writtenDay.getTime()) &&
    !Number.isNaN(clampedDay.getTime()) &&
    writtenDay.getUTCMonth() !== clampedDay.getUTCMonth()
  );
};

/**
 * The text the JavaScript date parser reads: it skips parenthesized text, nested
 * parentheses included, and an unclosed "(" runs to the end. A single pass keeps this
 * linear in the length of the value.
 */
const withoutParenthesizedText = (value: string): string => {
  let depth = 0;
  let kept = '';
  for (const char of value) {
    if (char === '(') {
      depth += 1;
    } else if (depth > 0) {
      if (char === ')') depth -= 1;
    } else {
      kept += char;
    }
  }
  return kept;
};

/**
 * A date the ISO pattern does not cover ("March 15, 2026 14:30", "2026/03/15",
 * "2026-03") is left to the JavaScript parser, which reads it as UTC or in the
 * server's zone unless it names a zone. Without one, the written clock is read in the
 * field's zone instead.
 */
const parseFreeFormDate = (value: string, timeZone: string): string | undefined => {
  const parsed = new Date(value);
  const written = readWrittenClock(value);
  if (Number.isNaN(parsed.getTime()) || Number.isNaN(written.getTime())) {
    return toSupportedDateISOString(parsed);
  }
  if (rollsIntoNextMonth(value, written)) return undefined;

  const zoneFreeReading = ISO_DATE_ONLY_PATTERN.test(value) ? written : readInServerZone(written);
  // Any other reading came from a zone in the string. A zone equal to the server's
  // gives the same reading and shows only in the text; parenthesized text is ignored.
  const namesZone =
    parsed.getTime() !== zoneFreeReading.getTime() ||
    FREE_FORM_ZONE_PATTERN.test(withoutParenthesizedText(value));
  return namesZone ? toSupportedDateISOString(parsed) : wallClockToISOString(written, timeZone);
};

const parseDateStringWithTimeZone = (value: string, timeZone: string): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const components = parseDateComponents(trimmed);
  if (!components) return parseFreeFormDate(trimmed, timeZone);

  if (!isValidCalendarComponents(components)) {
    return undefined;
  }

  const hasTimeZoneSuffix = /(?:z|[+-]\d{2}:\d{2})$/i.test(trimmed);
  if (hasTimeZoneSuffix) {
    const parsed = new Date(trimmed);
    return toSupportedDateISOString(parsed);
  }

  const utcBase = new Date(
    Date.UTC(
      components.year,
      components.month - 1,
      components.day,
      components.hour,
      components.minute,
      components.second,
      components.millisecond
    )
  );
  return wallClockToISOString(utcBase, timeZone);
};

export const parseDateValue = (field: DateField, value: unknown): string | null | undefined => {
  if (value == null) return null;

  if (value instanceof Date) {
    return toSupportedDateISOString(value);
  }

  if (typeof value === 'number') {
    const parsed = new Date(value);
    return toSupportedDateISOString(parsed);
  }

  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Support "now" keyword for current timestamp
  if (trimmed === 'now') {
    return new Date().toISOString();
  }

  // Fast path for values already in the canonical form this parser emits.
  // Round-trip equality rejects rolled-over invalid dates (2026-02-30 → March).
  if (CANONICAL_ISO_UTC_PATTERN.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (toSupportedDateISOString(parsed) === trimmed) {
      return trimmed;
    }
  }

  const timeZone = field.formatting().timeZone().toString();
  const fieldFormatted = parseFieldFormatting(trimmed, field);
  if (fieldFormatted === null) return undefined;
  if (fieldFormatted) {
    if (!isValidCalendarComponents(fieldFormatted)) return undefined;
    const canonical = [
      String(fieldFormatted.year).padStart(4, '0'),
      '-',
      String(fieldFormatted.month).padStart(2, '0'),
      '-',
      String(fieldFormatted.day).padStart(2, '0'),
      'T',
      String(fieldFormatted.hour).padStart(2, '0'),
      ':',
      String(fieldFormatted.minute).padStart(2, '0'),
      ':',
      String(fieldFormatted.second).padStart(2, '0'),
    ].join('');
    return parseDateStringWithTimeZone(canonical, timeZone);
  }
  return parseDateStringWithTimeZone(trimmed, timeZone);
};
