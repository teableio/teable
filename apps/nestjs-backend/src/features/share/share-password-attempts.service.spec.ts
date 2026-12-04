import { HttpErrorCode } from '@teable/core';
import { describe, expect, it, vi } from 'vitest';
import {
  GUESSING_THRESHOLD,
  MAX_ATTEMPTS_PER_VISITOR,
  MAX_ATTEMPTS_UNDER_GUESSING,
  SharePasswordAttemptsService,
  visitorOf,
} from './share-password-attempts.service';

const setup = () => {
  const counters = new Map<string, number>();
  const values = new Map<string, unknown>();
  const cache = {
    get: vi.fn(async (key: string) => values.get(key)),
    set: vi.fn(async (key: string, value: unknown) => void values.set(key, value)),
    del: vi.fn(async (key: string) => counters.delete(key)),
    incr: vi.fn(async (key: string) => {
      counters.set(key, (counters.get(key) ?? 0) + 1);
      return counters.get(key);
    }),
  };
  let ip = '203.0.113.1';
  const service = new SharePasswordAttemptsService(
    cache as never,
    { get: () => ({ ip }) } as never
  );
  const guess = (right = false, shareId = 'shrFixture') => {
    const matches = vi.fn(() => right);
    return { matches, result: service.attempt('view', shareId, matches) };
  };
  return { guess, cache, from: (next: string) => void (ip = next), forget: () => values.clear() };
};

const tooMany = { code: HttpErrorCode.TOO_MANY_REQUESTS };

describe('SharePasswordAttemptsService', () => {
  it('refuses a visitor past the limit without comparing, the right password included', async () => {
    const { guess, from } = setup();
    for (let i = 0; i < MAX_ATTEMPTS_PER_VISITOR; i++) {
      await expect(guess().result).resolves.toBe(false);
    }
    const right = guess(true);
    await expect(right.result).rejects.toMatchObject(tooMany);
    expect(right.matches).not.toHaveBeenCalled();

    // Another visitor, and the same visitor on another share, go on.
    await expect(guess(true, 'shrOther').result).resolves.toBe(true);
    from('203.0.113.2');
    await expect(guess(true).result).resolves.toBe(true);
  });

  it('compares no more than the limit when the guesses come in parallel', async () => {
    const { guess } = setup();
    const guesses = Array.from({ length: 50 }, () => guess());
    await Promise.allSettled(guesses.map(({ result }) => result));
    const compared = guesses.filter(({ matches }) => matches.mock.calls.length);
    expect(compared).toHaveLength(MAX_ATTEMPTS_PER_VISITOR);
  });

  it('gives the attempts back after the right password', async () => {
    const { guess } = setup();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < MAX_ATTEMPTS_PER_VISITOR - 1; i++) await guess().result;
      await expect(guess(true).result).resolves.toBe(true);
    }
  });

  it('gives each visitor fewer tries while a share is being guessed, and shuts nobody out', async () => {
    const { guess, from, forget } = setup();
    for (let i = 0; i < GUESSING_THRESHOLD * 3; i++) {
      from(`198.51.${i % 250}.${i}`);
      await expect(guess().result).resolves.toBe(false);
    }
    // Someone who was not there before still gets in, also after mistyping.
    from('203.0.113.9');
    await guess().result;
    await expect(guess(true).result).resolves.toBe(true);

    from('203.0.113.10');
    for (let i = 0; i < MAX_ATTEMPTS_UNDER_GUESSING; i++) {
      await expect(guess().result).resolves.toBe(false);
    }
    await expect(guess(true).result).rejects.toMatchObject(tooMany);
    forget();
    await expect(guess(true).result).resolves.toBe(true);
  });

  it('does not take visitors who enter the right password for guessing', async () => {
    const { guess, from, cache } = setup();
    for (let i = 0; i < GUESSING_THRESHOLD * 2; i++) {
      from(`198.51.100.${i}`);
      await expect(guess(true).result).resolves.toBe(true);
    }
    expect(cache.set).not.toHaveBeenCalled();
  });
});

describe('visitorOf', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2'],
    ['2001:0db8:1:2::1', '2001:db8:1:2'],
    ['2001:db8::1', '2001:db8:0:0'],
    ['::1', '::1'],
    ['::ffff:cb00:7107', '::ffff:cb00:7107'],
    ['', 'unknown'],
    [undefined, 'unknown'],
  ])('takes %s for %s', (ip, visitor) => {
    expect(visitorOf(ip)).toBe(visitor);
  });
});
