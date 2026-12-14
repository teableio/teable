import { describe, expect, it } from 'vitest';

import { generateUuidV7 } from '../../ports/ExecutionContext';
import {
  generatePrefixedId,
  generateUuid,
  getRandomString,
  prefixedIdRegex,
  RandomType,
  uuidV7Time,
} from './IdGenerator';

describe('IdGenerator', () => {
  it('generates alphanumeric strings with the requested length', () => {
    const value = getRandomString(16);
    expect(value).toHaveLength(16);
    expect(value).toMatch(/^[0-9a-z]+$/i);
  });

  it('generates numeric strings when requested', () => {
    const value = getRandomString(12, RandomType.Number);
    expect(value).toHaveLength(12);
    // eslint-disable-next-line regexp/prefer-d
    expect(value).toMatch(/^[0-9]+$/);
  });

  it('generates prefixed ids that match the expected pattern', () => {
    const prefix = 'tbl';
    const length = 16;
    const id = generatePrefixedId(prefix, length);
    expect(id).toMatch(prefixedIdRegex(prefix, length));
  });

  it('embeds the creation time in a UUIDv7 and reads it back', () => {
    const at = new Date('2026-12-09T01:02:03.456Z');
    const id = generateUuidV7(at);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidV7Time(id)?.toISOString()).toBe(at.toISOString());
    expect(generateUuidV7(at)).not.toBe(id);
  });

  it('orders UUIDv7 ids by creation time', () => {
    const earlier = generateUuidV7(new Date('2026-01-01T00:00:00.000Z'));
    const later = generateUuidV7(new Date('2026-01-01T00:00:00.001Z'));
    expect(earlier < later).toBe(true);
  });

  it('reads no time from ids that are not UUIDv7', () => {
    expect(uuidV7Time(generateUuid())).toBeUndefined();
    expect(uuidV7Time('oprAbCdEfGhIjKlMnOpQrS')).toBeUndefined();
    expect(uuidV7Time('V1StGXR8_Z5jdHi6B-myT')).toBeUndefined();
  });
});
