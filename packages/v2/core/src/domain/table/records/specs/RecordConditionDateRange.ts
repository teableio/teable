import dayjs, { type Dayjs, type ManipulateType } from 'dayjs';
import timezone from 'dayjs/plugin/timezone.js';
import updateLocale from 'dayjs/plugin/updateLocale.js';
import utc from 'dayjs/plugin/utc.js';

import type { Field } from '../../fields/Field';
import type { ConditionalLookupField } from '../../fields/types/ConditionalLookupField';
import type { CreatedTimeField } from '../../fields/types/CreatedTimeField';
import type { DateField } from '../../fields/types/DateField';
import {
  DateFormattingPreset,
  DateTimeFormatting,
  TimeFormatting,
} from '../../fields/types/DateTimeFormatting';
import type { FormulaField } from '../../fields/types/FormulaField';
import type { LastModifiedTimeField } from '../../fields/types/LastModifiedTimeField';
import type { LookupField } from '../../fields/types/LookupField';
import type { RollupField } from '../../fields/types/RollupField';
import type { RecordConditionDateValue } from './RecordConditionValues';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(updateLocale);

/**
 * Resolves a date condition to the same absolute day boundaries the SQL date
 * compiler (`TableRecordConditionWhereVisitor`) uses, so in-memory evaluation
 * for field masks and write scopes applies each date mode's boundaries instead
 * of only comparing `exactDate`.
 */
export type RecordConditionDateRange = {
  start: bigint;
  end: bigint;
};

/**
 * Mirrors the adapter-side DateUtil: anchor the instant in UTC, then apply the
 * IANA zone. Instances whose current offset is exactly 0 must stay in UTC mode,
 * otherwise dayjs startOf/endOf fall back to the host-local calendar.
 */
class ConditionDateUtil {
  constructor(private readonly timeZone: string) {}

  date(value?: dayjs.ConfigType): Dayjs {
    const zoned = dayjs(value).utc().tz(this.timeZone);
    if (zoned.utcOffset() === 0) {
      return dayjs(value).utc();
    }
    return zoned;
  }

  offset(dateField: ManipulateType, offset: number, value = this.date()): Dayjs {
    if (offset === 0) return value;
    const shifted = value[offset > 0 ? 'add' : 'subtract'](Math.abs(offset), dateField);
    return this.date(shifted.tz(this.timeZone, true));
  }

  offsetDay(offset: number, value = this.date()): Dayjs {
    return this.offset('day', offset, value);
  }

  offsetWeek(offset: number, value = this.date()): Dayjs {
    return this.offset('week', offset, value);
  }

  offsetMonth(offset: number, value = this.date()): Dayjs {
    return this.offset('month', offset, value);
  }

  tomorrow(): Dayjs {
    return this.offsetDay(1);
  }

  yesterday(): Dayjs {
    return this.offsetDay(-1);
  }

  lastWeek(): Dayjs {
    return this.offsetWeek(-1);
  }

  nextWeek(): Dayjs {
    return this.offsetWeek(1);
  }

  lastMonth(): Dayjs {
    return this.offsetMonth(-1);
  }

  nextMonth(): Dayjs {
    return this.offsetMonth(1);
  }
}

export const resolveRecordConditionDateFormatting = (
  field: Field
): DateTimeFormatting | undefined => {
  const fieldType = field.type().toString();
  if (fieldType === 'lookup' || fieldType === 'conditionalLookup') {
    const innerResult =
      fieldType === 'lookup'
        ? (field as LookupField).innerField()
        : (field as ConditionalLookupField).innerField();
    if (innerResult.isOk()) {
      return resolveRecordConditionDateFormatting(innerResult.value);
    }
    return undefined;
  }
  if (fieldType === 'date') {
    return (field as DateField).formatting();
  }
  if (fieldType === 'createdTime') {
    return (field as CreatedTimeField).formatting();
  }
  if (fieldType === 'lastModifiedTime') {
    return (field as LastModifiedTimeField).formatting();
  }
  if (fieldType === 'formula') {
    const formatting = (field as FormulaField).formatting();
    return formatting instanceof DateTimeFormatting ? formatting : undefined;
  }
  if (fieldType === 'rollup') {
    const formatting = (field as RollupField).formatting();
    return formatting instanceof DateTimeFormatting ? formatting : undefined;
  }
  return undefined;
};

const MICROSECONDS_PER_MILLISECOND = 1000n;

// PostgreSQL timestamptz keeps microseconds, while Date.parse truncates to
// milliseconds. Compare both record values and exact boundaries at that precision.
export const parseTimestamp = (value: unknown): bigint | undefined => {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp)
      ? BigInt(timestamp) * MICROSECONDS_PER_MILLISECOND
      : undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    const whole = Math.trunc(value);
    const fraction = Math.round((value - whole) * 1000);
    return BigInt(whole) * MICROSECONDS_PER_MILLISECOND + BigInt(fraction);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) return undefined;
    const fraction = /T\d{2}:\d{2}:\d{2}\.(\d+)/.exec(value);
    const microseconds = fraction ? BigInt(fraction[1].padEnd(6, '0').slice(0, 6)) : 0n;
    return (
      BigInt(parsed) * MICROSECONDS_PER_MILLISECOND + (microseconds % MICROSECONDS_PER_MILLISECOND)
    );
  }
  return undefined;
};

const toRange = (start: Dayjs, end: Dayjs): RecordConditionDateRange | undefined => {
  const startValue = start.valueOf();
  const endValue = end.valueOf();
  if (!Number.isFinite(startValue) || !Number.isFinite(endValue)) {
    return undefined;
  }
  // Compare at the PostgreSQL timestamptz precision used by the SQL compiler.
  return {
    start: BigInt(Math.trunc(startValue)) * MICROSECONDS_PER_MILLISECOND,
    end: BigInt(Math.trunc(endValue)) * MICROSECONDS_PER_MILLISECOND,
  };
};

export const resolveRecordConditionDateRange = (
  value: RecordConditionDateValue,
  formatting?: DateTimeFormatting
): RecordConditionDateRange | undefined => {
  const mode = value.mode();
  const numberOfDays = value.numberOfDays();
  const exactDate = value.exactDate();
  const exactDateEnd = value.exactDateEnd();
  const dateUtil = new ConditionDateUtil(value.timeZone().toString());

  const fixedDayRange = (method: 'date' | 'tomorrow' | 'yesterday') => {
    const target = dateUtil[method]();
    return toRange(target.startOf('day'), target.endOf('day'));
  };

  const offsetDayRange = (isPast: boolean, days: number | undefined) => {
    if (days == null) return undefined;
    const target = dateUtil.offsetDay(isPast ? -days : days);
    return toRange(target.startOf('day'), target.endOf('day'));
  };

  const exactDayRange = () => {
    if (!exactDate) return undefined;
    const parsed = dateUtil.date(exactDate);
    return toRange(parsed.startOf('day'), parsed.endOf('day'));
  };

  const dateRangeSpan = () => {
    if (!exactDate || !exactDateEnd) return undefined;
    const hasTimeFormat = formatting != null && formatting.time() !== TimeFormatting.None;
    const start = dateUtil.date(exactDate);
    const end = dateUtil.date(exactDateEnd);
    return toRange(
      hasTimeFormat ? start : start.startOf('day'),
      hasTimeFormat ? end : end.endOf('day')
    );
  };

  const exactFormatDateRange = () => {
    if (!exactDate) return undefined;
    const parsed = dateUtil.date(exactDate);
    const dateFormat = formatting?.date() ?? DateFormattingPreset.ISO;
    const unit: 'day' | 'month' | 'year' | 'minute' =
      dateFormat === DateFormattingPreset.Y
        ? 'year'
        : dateFormat === DateFormattingPreset.YM || dateFormat === DateFormattingPreset.M
          ? 'month'
          : (formatting?.time() ?? TimeFormatting.None) !== TimeFormatting.None
            ? 'minute'
            : 'day';
    // Reapply the IANA zone at each boundary so a DST change cannot extend the bucket.
    const timeZone = value.timeZone().toString();
    return toRange(parsed.startOf(unit).tz(timeZone, true), parsed.endOf(unit).tz(timeZone, true));
  };

  const offsetUnitRange = (
    isPast: boolean,
    unit: 'day' | 'week' | 'month' | 'year',
    days: number | undefined
  ) => {
    if (days == null) return undefined;
    const currentDate = dateUtil.date();
    const startOfDay = currentDate.startOf('day');
    const endOfDay = currentDate.endOf('day');
    const startDate = isPast ? dateUtil.offset(unit, -days, endOfDay).startOf('day') : startOfDay;
    const endDate = isPast ? endOfDay : dateUtil.offset(unit, days, startOfDay).endOf('day');
    return toRange(startDate, endDate);
  };

  const relativePeriodRange = (
    relativeMode: 'current' | 'next' | 'last',
    unit: 'week' | 'month' | 'year'
  ) => {
    dayjs.updateLocale(dayjs.locale(), { weekStart: 1 });
    const cursorDate =
      relativeMode === 'next'
        ? dateUtil.offset(unit, 1)
        : relativeMode === 'last'
          ? dateUtil.offset(unit, -1)
          : dateUtil.date();
    return toRange(cursorDate.startOf(unit).startOf('day'), cursorDate.endOf(unit).endOf('day'));
  };

  switch (mode) {
    case 'today':
      return fixedDayRange('date');
    case 'tomorrow':
      return fixedDayRange('tomorrow');
    case 'yesterday':
      return fixedDayRange('yesterday');
    case 'currentWeek':
      return relativePeriodRange('current', 'week');
    case 'currentMonth':
      return relativePeriodRange('current', 'month');
    case 'currentYear':
      return relativePeriodRange('current', 'year');
    case 'lastWeek':
      return relativePeriodRange('last', 'week');
    case 'lastMonth':
      return relativePeriodRange('last', 'month');
    case 'lastYear':
      return relativePeriodRange('last', 'year');
    case 'nextWeekPeriod':
      return relativePeriodRange('next', 'week');
    case 'nextMonthPeriod':
      return relativePeriodRange('next', 'month');
    case 'nextYearPeriod':
      return relativePeriodRange('next', 'year');
    case 'oneWeekAgo': {
      const target = dateUtil.lastWeek();
      return toRange(target.startOf('day'), target.endOf('day'));
    }
    case 'oneWeekFromNow': {
      const target = dateUtil.nextWeek();
      return toRange(target.startOf('day'), target.endOf('day'));
    }
    case 'oneMonthAgo': {
      const target = dateUtil.lastMonth();
      return toRange(target.startOf('day'), target.endOf('day'));
    }
    case 'oneMonthFromNow': {
      const target = dateUtil.nextMonth();
      return toRange(target.startOf('day'), target.endOf('day'));
    }
    case 'daysAgo':
      return offsetDayRange(true, numberOfDays);
    case 'daysFromNow':
      return offsetDayRange(false, numberOfDays);
    case 'exactDate':
      return exactDayRange();
    case 'dateRange':
      return dateRangeSpan();
    case 'exactDateTime': {
      const instant = parseTimestamp(exactDate);
      return instant == null ? undefined : { start: instant, end: instant };
    }
    case 'exactFormatDate':
      return exactFormatDateRange();
    case 'pastWeek':
      return offsetUnitRange(true, 'week', 1);
    case 'pastMonth':
      return offsetUnitRange(true, 'month', 1);
    case 'pastYear':
      return offsetUnitRange(true, 'year', 1);
    case 'nextWeek':
      return offsetUnitRange(false, 'week', 1);
    case 'nextMonth':
      return offsetUnitRange(false, 'month', 1);
    case 'nextYear':
      return offsetUnitRange(false, 'year', 1);
    case 'pastNumberOfDays':
      return offsetUnitRange(true, 'day', numberOfDays);
    case 'nextNumberOfDays':
      return offsetUnitRange(false, 'day', numberOfDays);
    default:
      return undefined;
  }
};
