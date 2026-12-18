import { describe, expect, it, vi } from 'vitest';

import { FieldId } from '../FieldId';
import { FieldName } from '../FieldName';
import { DateField } from '../types/DateField';
import { DateTimeFormatting } from '../types/DateTimeFormatting';
import { parseDateValue } from './dateValueParser';

const createFieldId = (seed: string) =>
  FieldId.create(`fld${seed.padEnd(16, '0').slice(0, 16)}`)._unsafeUnwrap();
const createFieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();

const createDateField = (timeZone: string) =>
  DateField.create({
    id: createFieldId('date'),
    name: createFieldName(`Date ${timeZone}`),
    formatting: DateTimeFormatting.create({
      date: 'YYYY-MM-DD',
      time: 'None',
      timeZone,
    })._unsafeUnwrap(),
  })._unsafeUnwrap();

describe('parseDateValue', () => {
  it('parses UTC date-only and local datetime values without constructing a formatter', () => {
    const field = createDateField('utc');
    const formatterSpy = vi.spyOn(Intl, 'DateTimeFormat');

    expect(parseDateValue(field, '2024-01-15')).toBe('2024-01-15T00:00:00.000Z');
    expect(parseDateValue(field, '2024-01-15T10:30:45')).toBe('2024-01-15T10:30:45.000Z');
    expect(formatterSpy).not.toHaveBeenCalled();

    formatterSpy.mockRestore();
  });

  it.each([
    ['2024-01-15T10:30:45.1', '2024-01-15T10:30:45.100Z'],
    ['2024-01-15T10:30:45.12', '2024-01-15T10:30:45.120Z'],
    ['2024-01-15T10:30:45.123', '2024-01-15T10:30:45.123Z'],
  ])('preserves millisecond precision for UTC value %s', (input, expected) => {
    expect(parseDateValue(createDateField('utc'), input)).toBe(expected);
  });

  it.each([
    ['America/New_York', '2026-03-15T14:30:15.123', '2026-03-15T18:30:15.123Z'],
    ['Asia/Shanghai', '2026-03-15 14:30:15.5', '2026-03-15T06:30:15.500Z'],
    ['America/New_York', '2026-03-15t14:30:15.5', '2026-03-15T18:30:15.500Z'],
    // Digits past milliseconds are dropped.
    ['Asia/Shanghai', '2026-03-15T14:30:15.123456', '2026-03-15T06:30:15.123Z'],
    ['Asia/Shanghai', '2026-03-15T14:30:15.123456789Z', '2026-03-15T14:30:15.123Z'],
  ])('keeps the milliseconds of %s %s', (zone, input, expected) => {
    expect(parseDateValue(createDateField(zone), input)).toBe(expected);
  });

  // The JavaScript parser reads these as UTC or in the server's zone; the result must
  // not depend on the server's zone.
  it.each([
    ['Asia/Shanghai', 'March 15, 2026', '2026-03-14T16:00:00.000Z'],
    ['Asia/Shanghai', '2026/03/15 14:30', '2026-03-15T06:30:00.000Z'],
    ['America/New_York', '3/15/2026 2:30 PM', '2026-03-15T18:30:00.000Z'],
    ['America/New_York', '12/01/2026', '2026-12-01T05:00:00.000Z'],
    ['America/New_York', 'Dec 1, 2026', '2026-12-01T05:00:00.000Z'],
    ['America/New_York', '12/01/2026 10:00 AM', '2026-12-01T15:00:00.000Z'],
    ['Asia/Shanghai', '2026-03', '2026-02-28T16:00:00.000Z'],
    ['America/New_York', '2026', '2026-01-01T05:00:00.000Z'],
    ['Asia/Shanghai', '2026-03T14:30', '2026-03-01T06:30:00.000Z'],
    ['America/New_York', '2026T14:30', '2026-01-01T19:30:00.000Z'],
    ['Asia/Shanghai', '+002026-03-15T14:30', '2026-03-15T06:30:00.000Z'],
    ['Asia/Shanghai', '+002026-03-15', '2026-03-14T16:00:00.000Z'],
    // Real days past the 28th, and hour 24 as the next day's midnight.
    ['Asia/Shanghai', 'Feb 29, 2028', '2028-02-28T16:00:00.000Z'],
    ['Asia/Shanghai', 'Mar 1, 30', '2030-02-28T16:00:00.000Z'],
    ['Asia/Shanghai', 'Jan 31, 2026 24:00', '2026-01-31T16:00:00.000Z'],
    // Skipped by daylight saving in America/Los_Angeles, not in the field's zone.
    ['Asia/Shanghai', 'March 8, 2026 02:30', '2026-03-07T18:30:00.000Z'],
    // Parenthesized text is not a zone.
    ['Asia/Shanghai', 'March 15, 2026 14:30 (UTC)', '2026-03-15T06:30:00.000Z'],
    ['Asia/Shanghai', 'March 15, 2026 14:30 (a (UTC) b)', '2026-03-15T06:30:00.000Z'],
    // A zone in the text keeps its instant.
    [
      'Asia/Shanghai',
      'Sun Mar 15 2026 14:30:00 GMT+0800 (China Standard Time)',
      '2026-03-15T06:30:00.000Z',
    ],
    ['Asia/Shanghai', 'March 15, 2026 14:30 UTC', '2026-03-15T14:30:00.000Z'],
    ['Asia/Shanghai', '15 Mar 2026 14:30 +0000', '2026-03-15T14:30:00.000Z'],
    ['Asia/Shanghai', '3/15/2026 14:30 -0700', '2026-03-15T21:30:00.000Z'],
    ['Asia/Shanghai', 'March 15, 2026 14:30 EST', '2026-03-15T19:30:00.000Z'],
  ])('reads free-form %s %s in the field zone unless it names a zone', (zone, input, expected) => {
    expect(parseDateValue(createDateField(zone), input)).toBe(expected);
  });

  it('uses explicit offsets directly regardless of the field timezone', () => {
    const field = createDateField('America/New_York');
    const formatterSpy = vi.spyOn(Intl, 'DateTimeFormat');

    expect(parseDateValue(field, '2024-07-15T10:30:45.12+08:00')).toBe('2024-07-15T02:30:45.120Z');
    expect(parseDateValue(field, '2024-07-15T10:30:45.123Z')).toBe('2024-07-15T10:30:45.123Z');
    expect(formatterSpy).not.toHaveBeenCalled();

    formatterSpy.mockRestore();
  });

  it('interprets date-only values in a non-UTC field timezone', () => {
    const field = createDateField('Asia/Singapore');

    expect(parseDateValue(field, '2024-01-15')).toBe('2024-01-14T16:00:00.000Z');
  });

  it('respects daylight-saving offsets in winter and summer', () => {
    const field = createDateField('America/New_York');

    expect(parseDateValue(field, '2024-01-15T10:30:00')).toBe('2024-01-15T15:30:00.000Z');
    expect(parseDateValue(field, '2024-07-15T10:30:00')).toBe('2024-07-15T14:30:00.000Z');
  });

  it.each([
    // Read as UTC, these wall clocks fall on the other side of the change.
    ['America/New_York', '2026-03-08T03:30', '2026-03-08T07:30:00.000Z'],
    ['America/New_York', '2026-11-01T02:30', '2026-11-01T07:30:00.000Z'],
    ['Europe/Berlin', '2026-03-29T01:30', '2026-03-29T00:30:00.000Z'],
    // A date-only value is midnight, which landed on the previous day.
    ['Australia/Sydney', '2026-10-04', '2026-10-03T14:00:00.000Z'],
    ['Pacific/Auckland', '2026-09-27', '2026-09-26T12:00:00.000Z'],
    // A time the change skips moves forward by the gap, east or west of UTC.
    ['America/New_York', '2026-03-08T02:30', '2026-03-08T07:30:00.000Z'],
    ['Australia/Sydney', '2026-10-04T02:30', '2026-10-03T16:30:00.000Z'],
    // A time that happens twice resolves as before: the first occurrence west of UTC,
    // the second east of it.
    ['America/New_York', '2026-11-01T01:30', '2026-11-01T05:30:00.000Z'],
    ['Australia/Sydney', '2026-04-05T02:30', '2026-04-04T16:30:00.000Z'],
  ])(
    'reads %s %s with the offset in effect on a daylight saving change day',
    (zone, input, expected) => {
      expect(parseDateValue(createDateField(zone), input)).toBe(expected);
    }
  );

  it('reuses the formatter for repeated values in the same timezone', () => {
    const field = createDateField('Pacific/Honolulu');
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const formatterSpy = vi
      .spyOn(Intl, 'DateTimeFormat')
      .mockImplementation(function (locales, options) {
        return new OriginalDateTimeFormat(locales, options);
      });

    expect(parseDateValue(field, '2024-01-15T10:30:00')).toBe('2024-01-15T20:30:00.000Z');
    expect(parseDateValue(field, '2024-01-16T10:30:00')).toBe('2024-01-16T20:30:00.000Z');
    expect(formatterSpy).toHaveBeenCalledTimes(1);

    formatterSpy.mockRestore();
  });

  it.each([
    '2026-02-30',
    '2026-02-29',
    '2026-01-32',
    '2026-00-10',
    '2026-13-01',
    '2026-03-01 25:00',
    '2026-03-01 10:61',
    '2026-03-01 10:30:61',
    '2026-02-30T00:00:00Z',
    // The JavaScript parser rolls these into the next month.
    'Feb 30, 2026',
    '2026/02/30',
    '2/29/2026 14:30',
    '31 Apr 2026',
    'Fri, 30 Feb 2026 14:30:00 GMT',
    'Feb 30, 2026 24:00',
    '2026-02-30T14:30:00+0800',
    '+002026-02-30T14:30',
  ])('rejects calendar-invalid date input %s', (input) => {
    expect(parseDateValue(createDateField('utc'), input)).toBeUndefined();
  });

  it.each([
    '20026-04-20',
    '21020-11-11',
    '46332',
    '+020026-04-20T00:00:00.000Z',
    '0000-01-01T00:00:00.000Z',
    '-000001-01-01T00:00:00.000Z',
    '9999-12-31T23:59:59.999-01:00',
    '0001-01-01T00:00:00.000+01:00',
    new Date('+020026-04-20T00:00:00.000Z'),
    new Date('0000-01-01T00:00:00.000Z'),
    new Date('+020026-04-20T00:00:00.000Z').getTime(),
    new Date('0000-01-01T00:00:00.000Z').getTime(),
    new Date(NaN),
    NaN,
  ])('rejects dates outside the supported AD year range: %s', (input) => {
    expect(parseDateValue(createDateField('utc'), input)).toBeUndefined();
  });

  it.each(['275760/09/13', '+275760-09-13T00:00', '-271821/04/20', '10000/01/01'])(
    'rejects a written year outside the supported range in a non-UTC zone: %s',
    (input) => {
      expect(parseDateValue(createDateField('Asia/Shanghai'), input)).toBeUndefined();
    }
  );

  it('rejects an otherwise valid local date when its timezone overflows the supported year', () => {
    expect(
      parseDateValue(createDateField('America/New_York'), '9999-12-31T23:59:59.999')
    ).toBeUndefined();
  });

  it.each([
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['2026-12-31 23:59:59', '2026-12-31T23:59:59.000Z'],
    ['0001-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z'],
    ['9999-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z'],
  ])('accepts valid calendar boundary %s', (input, expected) => {
    expect(parseDateValue(createDateField('utc'), input)).toBe(expected);
  });

  // The zone check strips parenthesized text only when the server's zone reads the
  // value the same way the string does, as on a UTC server. The JavaScript parser
  // skips everything after an unclosed "(".
  it('reads a free-form date followed by many unclosed parentheses in linear time', () => {
    const serverZone = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const input = `2026-03-15 10:00 ${'('.repeat(100_000)}`;
      const startedAt = performance.now();
      expect(parseDateValue(createDateField('Asia/Shanghai'), input)).toBe(
        '2026-03-15T02:00:00.000Z'
      );
      expect(performance.now() - startedAt).toBeLessThan(1000);
    } finally {
      if (serverZone === undefined) delete process.env.TZ;
      else process.env.TZ = serverZone;
    }
  });
});
