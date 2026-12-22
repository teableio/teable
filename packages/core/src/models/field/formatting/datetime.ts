import { formatInTimeZone } from 'date-fns-tz';
import dayjs from 'dayjs';
import { z } from '../../../zod';
import { timeZoneStringSchema } from './time-zone';

export enum DateFormattingPreset {
  US = 'M/D/YYYY',
  European = 'D/M/YYYY',
  DDMMYYYY = 'DD/MM/YYYY',
  Asian = 'YYYY/MM/DD',
  ISO = 'YYYY-MM-DD',
  YM = 'YYYY-MM',
  MD = 'MM-DD',
  Y = 'YYYY',
  M = 'MM',
  D = 'DD',
}

export enum TimeFormatting {
  Hour24 = 'HH:mm',
  Hour12 = 'hh:mm A',
  None = 'None',
}

/**
 * Longest date pattern a field accepts. dayjs reads a pattern with a regex
 * that is quadratic in its length, once for every value it formats.
 * Keep in sync with MAX_DATE_FORMATTING_LENGTH in @teable/v2-core (DateTimeFormatting.ts).
 */
export const MAX_DATE_FORMATTING_LENGTH = 100;

/**
 * Stored formatting whose date pattern is over the limit (saved before the
 * limit existed) with ISO in its place, so the field still reads, edits and
 * saves. Anything else is returned unchanged.
 */
export const capStoredDateFormatting = (formatting: unknown): unknown => {
  if (formatting === null || typeof formatting !== 'object') return formatting;
  const { date } = formatting as { date?: unknown };
  return typeof date === 'string' && date.length > MAX_DATE_FORMATTING_LENGTH
    ? { ...formatting, date: DateFormattingPreset.ISO }
    : formatting;
};

export const datetimeFormattingSchema = z
  .object({
    date: z
      .string()
      .max(MAX_DATE_FORMATTING_LENGTH)
      .meta({
        description:
          'the display formatting of the date. you can use the following presets: ' +
          Object.values(DateFormattingPreset).join(', '),
      }),
    time: z.enum(TimeFormatting).meta({
      description:
        'the display formatting of the time. you can use the following presets: ' +
        Object.values(TimeFormatting).join(', '),
    }),
    timeZone: timeZoneStringSchema,
  })
  .describe(
    'Only be used in date field (date field or formula / rollup field with cellValueType equals dateTime)'
  )
  .meta({
    description:
      'caveat: the formatting is just a formatter, it dose not effect the storing value of the record',
  });

export type ITimeZoneString = string;

export type IDatetimeFormatting = z.infer<typeof datetimeFormattingSchema>;

export const defaultDatetimeFormatting: IDatetimeFormatting = {
  date: DateFormattingPreset.ISO,
  time: TimeFormatting.None,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
};

export const formatDateToString = (
  cellValue: string | undefined,
  formatting?: IDatetimeFormatting
) => {
  if (cellValue == null) {
    return '';
  }

  const { date, time, timeZone } = formatting ?? defaultDatetimeFormatting;
  // A longer pattern was saved before the limit existed; format it as ISO
  const datePattern =
    (date?.length ?? 0) > MAX_DATE_FORMATTING_LENGTH ? DateFormattingPreset.ISO : date;
  const format = time === TimeFormatting.None ? datePattern : `${datePattern} ${time}`;

  try {
    return dayjs(cellValue).tz(timeZone).format(format);
  } catch {
    // in export service case, crash in dayjs, so use date-fns-tz
    return formatInTimeZone(cellValue, timeZone, format.replaceAll('D', 'd').replaceAll('Y', 'y'));
  }
};

export const normalizeDateFormatting = (dateFormatting: string): string => {
  const validFormats = Object.values(DateFormattingPreset);
  if (validFormats.includes(dateFormatting as DateFormattingPreset)) {
    return dateFormatting;
  }
  return DateFormattingPreset.ISO;
};
