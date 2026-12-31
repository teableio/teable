/* eslint-disable @typescript-eslint/naming-convention */
import type { ITrackEventRo } from '@teable/openapi';

// Events also come from the public pages of published apps, so what one may add to a span is bounded.
const maxProperties = 32;
const maxKeyLength = 64;
const maxValueLength = 1024;

/** The span attributes of an event: its scalar properties, long values cut. */
export const trackAttributes = ({ event, properties = {} }: ITrackEventRo) => {
  const attributes: Record<string, string | number | boolean> = { 'teable.track.event': event };
  let count = 0;
  for (const [key, value] of Object.entries(properties)) {
    if (count === maxProperties) break;
    if (key === 'event' || key.length > maxKeyLength) continue;
    if (typeof value === 'string') {
      attributes[`teable.track.${key}`] = value.slice(0, maxValueLength);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      attributes[`teable.track.${key}`] = value;
    } else {
      continue;
    }
    count++;
  }
  return attributes;
};
