/* eslint-disable @typescript-eslint/no-explicit-any */
import type { IDatetimeFormatting } from './datetime';
import {
  capStoredDateFormatting,
  datetimeFormattingSchema,
  DateFormattingPreset,
  formatDateToString,
  MAX_DATE_FORMATTING_LENGTH,
  normalizeDateFormatting,
  TimeFormatting,
} from './datetime';

const timeZone = 'utc';
const sampleDateStr = '2023-07-12T14:30:00Z';

describe('formatDateToString', () => {
  it('should correctly format date string', () => {
    const formatting: IDatetimeFormatting = {
      time: TimeFormatting.None,
      date: DateFormattingPreset.European,
      timeZone: timeZone,
    };
    expect(formatDateToString(sampleDateStr, formatting)).toBe('12/7/2023');
  });

  it('should format DD/MM/YYYY with leading zeros while keeping European unchanged', () => {
    const sample = '2026-01-08T14:30:00Z';
    expect(
      formatDateToString(sample, {
        date: DateFormattingPreset.DDMMYYYY,
        time: TimeFormatting.None,
        timeZone,
      })
    ).toBe('08/01/2026');
    expect(
      formatDateToString(sample, {
        date: DateFormattingPreset.European,
        time: TimeFormatting.None,
        timeZone,
      })
    ).toBe('8/1/2026');
    expect(normalizeDateFormatting(DateFormattingPreset.DDMMYYYY)).toBe('DD/MM/YYYY');
  });

  it('should return empty string for null', () => {
    const dateStr = null;
    expect(
      formatDateToString(dateStr as any, {
        time: TimeFormatting.None,
        date: DateFormattingPreset.European,
        timeZone: timeZone,
      })
    ).toBe('');
  });

  it('should correctly format date and time string', () => {
    const formatting: IDatetimeFormatting = {
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.Hour24,
      timeZone: timeZone,
    };
    expect(formatDateToString(sampleDateStr, formatting)).toBe('2023-07-12 14:30');
  });

  it('should fallback to default formatting when formatting is undefined', () => {
    const formatted = formatDateToString(sampleDateStr);
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('should validate time zone', () => {
    expect(
      datetimeFormattingSchema.safeParse({
        date: DateFormattingPreset.ISO,
        time: TimeFormatting.Hour24,
        timeZone: timeZone,
      }).success
    ).toBeTruthy();

    expect(
      datetimeFormattingSchema.safeParse({
        date: DateFormattingPreset.ISO,
        time: TimeFormatting.Hour24,
        timeZone: 'xxx/xxx',
      }).success
    ).toBeFalsy();
  });

  it('limits the date pattern length', () => {
    const isValid = (date: string) =>
      datetimeFormattingSchema.safeParse({ date, time: TimeFormatting.None, timeZone }).success;
    expect(isValid('Y'.repeat(MAX_DATE_FORMATTING_LENGTH))).toBe(true);
    expect(isValid('Y'.repeat(MAX_DATE_FORMATTING_LENGTH + 1))).toBe(false);
  });

  it('reads a stored pattern over the length limit as ISO', () => {
    const long = { date: 'Y'.repeat(MAX_DATE_FORMATTING_LENGTH + 1), time: TimeFormatting.None };
    expect(capStoredDateFormatting(long)).toEqual({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.None,
    });
    const short = { date: 'YYYY', time: TimeFormatting.None };
    expect(capStoredDateFormatting(short)).toBe(short);
    expect(capStoredDateFormatting({ type: 'decimal', precision: 2 })).toEqual({
      type: 'decimal',
      precision: 2,
    });
    expect(capStoredDateFormatting(undefined)).toBeUndefined();
  });

  it('formats a stored pattern over the length limit as ISO', () => {
    const formatting: IDatetimeFormatting = {
      date: '['.repeat(MAX_DATE_FORMATTING_LENGTH + 1),
      time: TimeFormatting.Hour24,
      timeZone,
    };
    expect(formatDateToString(sampleDateStr, formatting)).toBe('2023-07-12 14:30');
  });
});
