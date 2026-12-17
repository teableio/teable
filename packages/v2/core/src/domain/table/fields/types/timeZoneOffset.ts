const MAX_CACHED_TIME_ZONES = 1024;
const timeZoneFormatters = new Map<string, Intl.DateTimeFormat | null>();

const getTimeZoneFormatter = (timeZone: string): Intl.DateTimeFormat | null => {
  const existing = timeZoneFormatters.get(timeZone);
  if (existing !== undefined) return existing;
  if (timeZoneFormatters.size >= MAX_CACHED_TIME_ZONES) {
    const oldestKey = timeZoneFormatters.keys().next().value;
    if (oldestKey !== undefined) {
      timeZoneFormatters.delete(oldestKey);
    }
  }
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    timeZoneFormatters.set(timeZone, dtf);
    return dtf;
  } catch {
    timeZoneFormatters.set(timeZone, null);
    return null;
  }
};

/**
 * How far a time zone's clocks are ahead of UTC at `ms`, in milliseconds; undefined when
 * the zone is unknown. The clocks are read to the second, so they are compared with the
 * whole second. Date.UTC reads a year before 100 as 19xx.
 */
export const getTimeZoneOffsetMs = (ms: number, timeZone: string): number | undefined => {
  const dtf = getTimeZoneFormatter(timeZone);
  if (!dtf) return undefined;

  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of dtf.formatToParts(ms)) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }

  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(ms / 1000) * 1000;
};
