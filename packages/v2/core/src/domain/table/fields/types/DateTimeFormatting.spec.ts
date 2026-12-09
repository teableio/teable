import { describe, expect, it } from 'vitest';

import {
  DateFormattingPreset,
  DateTimeFormatting,
  MAX_DATE_FORMATTING_LENGTH,
  TimeFormatting,
} from './DateTimeFormatting';

describe('DateTimeFormatting', () => {
  it('accepts valid formatting values', () => {
    const result = DateTimeFormatting.create({
      date: 'YYYY-MM-DD',
      time: TimeFormatting.Hour24,
      timeZone: 'utc',
    });
    expect(result.isOk()).toBe(true);
  });

  it('rejects invalid time zone', () => {
    const result = DateTimeFormatting.create({
      date: 'YYYY-MM-DD',
      time: TimeFormatting.Hour12,
      timeZone: 'invalid/zone',
    });
    expect(result.isErr()).toBe(true);
  });

  it('supports defaults and dto mapping', () => {
    const defaultFormatting = DateTimeFormatting.default();
    const dto = defaultFormatting.toDto();
    expect(dto.date).toBeTruthy();
    expect(dto.time).toBe(TimeFormatting.None);
    expect(dto.timeZone).toBeTruthy();

    const custom = DateTimeFormatting.create({
      date: 'YYYY/MM/DD',
      time: TimeFormatting.Hour24,
      timeZone: 'utc',
    });
    const customValue = custom._unsafeUnwrap();
    expect(customValue.equals(customValue)).toBe(true);
    expect(customValue.toDto()).toEqual({
      date: 'YYYY/MM/DD',
      time: TimeFormatting.Hour24,
      timeZone: 'utc',
    });
  });

  it('rejects a date pattern over the length limit', () => {
    const formatting = { time: TimeFormatting.None, timeZone: 'utc' };
    expect(
      DateTimeFormatting.create({
        ...formatting,
        date: 'Y'.repeat(MAX_DATE_FORMATTING_LENGTH),
      }).isOk()
    ).toBe(true);
    const result = DateTimeFormatting.create({
      ...formatting,
      date: 'Y'.repeat(MAX_DATE_FORMATTING_LENGTH + 1),
    });
    expect(result._unsafeUnwrapErr().message).toBe(
      `Date formatting must be at most ${MAX_DATE_FORMATTING_LENGTH} characters`
    );
  });

  it('reads a stored date pattern over the length limit as ISO', () => {
    const formatting = DateTimeFormatting.rehydrate({
      date: '['.repeat(MAX_DATE_FORMATTING_LENGTH + 1),
      time: TimeFormatting.Hour24,
      timeZone: 'utc',
    })._unsafeUnwrap();
    expect(formatting.toDto()).toEqual({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.Hour24,
      timeZone: 'utc',
    });
    expect(
      DateTimeFormatting.rehydrate({ date: 'YYYY', time: 'bad', timeZone: 'utc' }).isErr()
    ).toBe(true);
  });

  it('caps and checks raw formatting kept outside the value object', () => {
    const long = { date: 'Y'.repeat(MAX_DATE_FORMATTING_LENGTH + 1), time: 'None' };
    expect(DateTimeFormatting.capStoredDate(long)).toEqual({
      date: DateFormattingPreset.ISO,
      time: 'None',
    });
    const short = { date: 'YYYY' };
    expect(DateTimeFormatting.capStoredDate(short)).toBe(short);
    expect(DateTimeFormatting.capStoredDate(null)).toBeNull();
    expect(DateTimeFormatting.checkDateLength(long).isErr()).toBe(true);
    expect(DateTimeFormatting.checkDateLength(short).isOk()).toBe(true);
    expect(DateTimeFormatting.checkDateLength(undefined).isOk()).toBe(true);
  });
});
