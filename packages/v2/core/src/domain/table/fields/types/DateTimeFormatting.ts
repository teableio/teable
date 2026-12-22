import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { domainError, type DomainError } from '../../../shared/DomainError';
import { ValueObject } from '../../../shared/ValueObject';
import { TimeZone, type TimeZoneValue } from './TimeZone';

export const DateFormattingPreset = {
  US: 'M/D/YYYY',
  European: 'D/M/YYYY',
  DDMMYYYY: 'DD/MM/YYYY',
  Asian: 'YYYY/MM/DD',
  ISO: 'YYYY-MM-DD',
  YM: 'YYYY-MM',
  MD: 'MM-DD',
  Y: 'YYYY',
  M: 'MM',
  D: 'DD',
} as const;

export type DateFormattingPreset = (typeof DateFormattingPreset)[keyof typeof DateFormattingPreset];

export const TimeFormatting = {
  Hour24: 'HH:mm',
  Hour12: 'hh:mm A',
  None: 'None',
} as const;

export type TimeFormatting = (typeof TimeFormatting)[keyof typeof TimeFormatting];

/**
 * Longest date pattern a field accepts. dayjs reads a pattern with a regex
 * that is quadratic in its length, once for every value it formats.
 * Keep in sync with MAX_DATE_FORMATTING_LENGTH in @teable/core (models/field/formatting/datetime.ts).
 */
export const MAX_DATE_FORMATTING_LENGTH = 100;

const DATE_FORMATTING_TOO_LONG = `Date formatting must be at most ${MAX_DATE_FORMATTING_LENGTH} characters`;

const hasOverlongDate = (raw: unknown): raw is { date: string } => {
  if (typeof raw !== 'object' || raw === null) return false;
  const { date } = raw as { date?: unknown };
  return typeof date === 'string' && date.length > MAX_DATE_FORMATTING_LENGTH;
};

const dateTimeFormattingSchema = z.object({
  date: z.string().max(MAX_DATE_FORMATTING_LENGTH),
  time: z.enum([TimeFormatting.Hour24, TimeFormatting.Hour12, TimeFormatting.None]),
  timeZone: z.string(),
});

export type DateTimeFormattingValue = {
  date: string;
  time: TimeFormatting;
  timeZone: TimeZoneValue;
};

export class DateTimeFormatting extends ValueObject {
  private constructor(
    private readonly dateValue: string,
    private readonly timeValue: TimeFormatting,
    private readonly timeZoneValue: TimeZone
  ) {
    super();
  }

  static create(raw: unknown): Result<DateTimeFormatting, DomainError> {
    const parsed = dateTimeFormattingSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({
          message: hasOverlongDate(raw) ? DATE_FORMATTING_TOO_LONG : 'Invalid DateTimeFormatting',
        })
      );
    }

    return TimeZone.create(parsed.data.timeZone).map(
      (timeZone) => new DateTimeFormatting(parsed.data.date, parsed.data.time, timeZone)
    );
  }

  /**
   * Rebuilds stored formatting. A date pattern over the limit was saved before
   * the limit existed: it reads as ISO instead of failing the whole table, and
   * the next save of the field stores ISO.
   */
  static rehydrate(raw: unknown): Result<DateTimeFormatting, DomainError> {
    return DateTimeFormatting.create(DateTimeFormatting.capStoredDate(raw));
  }

  /**
   * Raw stored formatting with an over-long date pattern replaced by ISO, for
   * stored options kept outside this value object (lookup display overrides).
   * Anything else is returned unchanged.
   */
  static capStoredDate(raw: unknown): unknown {
    return hasOverlongDate(raw) ? { ...raw, date: DateFormattingPreset.ISO } : raw;
  }

  /** Rejects raw formatting input whose date pattern is over the limit. */
  static checkDateLength(raw: unknown): Result<void, DomainError> {
    return hasOverlongDate(raw)
      ? err(domainError.validation({ message: DATE_FORMATTING_TOO_LONG }))
      : ok(undefined);
  }

  static default(): DateTimeFormatting {
    return new DateTimeFormatting(
      DateFormattingPreset.ISO,
      TimeFormatting.None,
      TimeZone.default()
    );
  }

  equals(other: DateTimeFormatting): boolean {
    return (
      this.dateValue === other.dateValue &&
      this.timeValue === other.timeValue &&
      this.timeZoneValue.equals(other.timeZoneValue)
    );
  }

  date(): string {
    return this.dateValue;
  }

  time(): TimeFormatting {
    return this.timeValue;
  }

  timeZone(): TimeZone {
    return this.timeZoneValue;
  }

  toDto(): DateTimeFormattingValue {
    return {
      date: this.dateValue,
      time: this.timeValue,
      timeZone: this.timeZoneValue.toString(),
    };
  }
}
