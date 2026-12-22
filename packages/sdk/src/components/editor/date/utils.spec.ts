import { DateFormattingPreset, TimeFormatting } from '@teable/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertZonedInputToUtc, formatDisplayValue } from './utils';

describe('convertZonedInputToUtc T7825', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores a typed date-only value as field-zone midnight, not the current clock', () => {
    vi.useFakeTimers({ now: new Date('2026-03-15T09:58:55.000Z') });

    expect(
      convertZonedInputToUtc('2026-03-15', {
        date: 'YYYY-MM-DD',
        time: TimeFormatting.None,
        timeZone: 'Asia/Shanghai',
      })
    ).toBe('2026-03-14T16:00:00.000Z');
  });

  it('keeps an explicit clock when the field shows time', () => {
    expect(
      convertZonedInputToUtc('2026-03-15 13:45', {
        date: 'YYYY-MM-DD',
        time: TimeFormatting.Hour24,
        timeZone: 'Asia/Shanghai',
      })
    ).toBe('2026-03-15T05:45:00.000Z');
  });

  it('T16457 formats and parses DD/MM/YYYY without falling back to ISO', () => {
    const formatting = {
      date: DateFormattingPreset.DDMMYYYY,
      time: TimeFormatting.None,
      timeZone: 'Asia/Shanghai',
    };
    expect(formatDisplayValue('2026-01-07T16:00:00.000Z', formatting)).toBe('08/01/2026');
    expect(convertZonedInputToUtc('08/01/2026', formatting)).toBe('2026-01-07T16:00:00.000Z');
  });
});
