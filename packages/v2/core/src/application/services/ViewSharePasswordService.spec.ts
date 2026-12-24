import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { domainError } from '../../domain/shared/DomainError';
import type { ViewShareMetaValue } from '../../domain/table/views/ViewProperties';
import { UnavailableViewSharePasswordHasher } from '../../ports/defaults/UnavailableViewSharePasswordHasher';
import { PlainViewSharePasswordHasher } from '../../ports/memory/PlainViewSharePasswordHasher';
import type { IViewSharePasswordHasher } from '../../ports/ViewSharePasswordHasher';
import { ViewSharePasswordService } from './ViewSharePasswordService';

const shareId = 'shrLink';
const stored = (password: string) => `stored(${password})`;
const storedInUse = (password: string) => `stored(${password}) for ${shareId}`;
const viewWith = (shareMeta: ViewShareMetaValue | undefined) => ({
  shareId: () => shareId,
  shareMeta: () => shareMeta,
});

const buildHasher = () => ({
  hash: vi.fn(async (password: string) => ok(stored(password))),
  hashInUse: vi.fn(async (password: string, link: string | undefined) =>
    ok(`${stored(password)} for ${link}`)
  ),
  isHashed: vi.fn((value: string) => value.startsWith('stored(')),
  matches: vi.fn(async (current: string, typed: string) =>
    ok(current === typed || current.startsWith(stored(typed)))
  ),
});

const setup = (overrides: Partial<IViewSharePasswordHasher> = {}) => {
  const hasher = buildHasher();
  return { hasher, service: new ViewSharePasswordService({ ...hasher, ...overrides }) };
};

describe('ViewSharePasswordService', () => {
  it('stores a new password as its hash and leaves the other settings alone', async () => {
    const { service, hasher } = setup();
    const next = { allowCopy: true, password: 'abcdef', submit: { requireLogin: true } };

    for (const current of [
      undefined,
      viewWith(undefined),
      viewWith({}),
      viewWith({ password: stored('before') }),
      viewWith({ password: 'before' }),
    ]) {
      expect((await service.forMember(current, next))._unsafeUnwrap()).toEqual({
        ...next,
        password: stored('abcdef'),
      });
    }
    // Nobody has entered it yet.
    expect(hasher.hashInUse).not.toHaveBeenCalled();
  });

  it('keeps a hashed one when the same password comes back, as stored or as typed', async () => {
    const { service, hasher } = setup();
    const current = viewWith({ password: stored('abc') });

    for (const password of [stored('abc'), 'abc']) {
      expect(
        (await service.forMember(current, { password, allowCopy: true }))._unsafeUnwrap()
      ).toEqual({ password: stored('abc'), allowCopy: true });
    }
    expect(hasher.hash).not.toHaveBeenCalled();
    expect(hasher.hashInUse).not.toHaveBeenCalled();
  });

  it('hashes one still stored as typed when it comes back, for those who entered it', async () => {
    const { service, hasher } = setup();

    // Shorter than a new one may be.
    expect(
      (
        await service.forMember(viewWith({ password: 'abc' }), { password: 'abc', allowCopy: true })
      )._unsafeUnwrap()
    ).toEqual({ password: storedInUse('abc'), allowCopy: true });
    expect(hasher.hash).not.toHaveBeenCalled();
  });

  it('has nothing to do without a password', async () => {
    const { service, hasher } = setup();
    for (const next of [undefined, {}, { allowCopy: true }]) {
      expect(
        (await service.forMember(viewWith({ password: stored('abcdef') }), next))._unsafeUnwrap()
      ).toEqual(next);
    }
    expect(hasher.matches).not.toHaveBeenCalled();
    expect(hasher.hash).not.toHaveBeenCalled();
  });

  it('asks for six characters in a new password, not in one the View has', async () => {
    const { service } = setup();
    for (const current of [
      undefined,
      viewWith({ password: 'abc' }),
      viewWith({ password: stored('abc') }),
    ]) {
      expect(
        (await service.forMember(current, { password: 'abcde' }))._unsafeUnwrapErr().code
      ).toBe('view.share_password_too_short');
      expect((await service.forMember(current, { password: 'abcdef' })).isOk()).toBe(true);
    }
  });

  it('refuses a new password in the form of a hashed one, not one the View has', async () => {
    const { service } = setup();
    const reserved = 'hashed-share-password:typed by hand';

    expect(
      (await service.forMember(undefined, { password: reserved }))._unsafeUnwrapErr().code
    ).toBe('view.share_password_reserved');
    for (const [password, kept] of [
      [reserved, storedInUse(reserved)],
      [stored(reserved), stored(reserved)],
    ]) {
      expect(
        (await service.forMember(viewWith({ password }), { password: reserved }))._unsafeUnwrap()
      ).toEqual({ password: kept });
    }
  });

  it('knows which metadata has a password to check', () => {
    const { service } = setup();
    const hashed = viewWith({ password: stored('abc') });
    for (const next of [undefined, {}, { allowCopy: true }, { password: stored('abc') }]) {
      expect(service.needsStoring(hashed, next)).toBe(false);
    }
    expect(service.needsStoring(hashed, { password: 'abc' })).toBe(true);
    expect(service.needsStoring(hashed, { password: stored('other') })).toBe(true);
    // The View's own as well: it still has to be hashed, and the answer would tell it is right.
    expect(service.needsStoring(viewWith({ password: 'abc' }), { password: 'abc' })).toBe(true);
    expect(service.needsStoring(undefined, { password: stored('abc') })).toBe(true);
  });

  it('takes the password undo brings back as it was stored, and hashes one kept as typed', async () => {
    const { service, hasher } = setup();
    const current = viewWith({ password: stored('current') });
    const replay = async (view: Parameters<typeof service.forReplay>[0], password: string) =>
      (await service.forReplay(view, { password, allowCopy: true }))._unsafeUnwrap();

    expect(await replay(current, stored('earlier'))).toEqual({
      password: stored('earlier'),
      allowCopy: true,
    });
    expect(hasher.matches).not.toHaveBeenCalled();
    // Taken before the View's own was hashed.
    expect(await replay(current, 'current')).toEqual({
      password: stored('current'),
      allowCopy: true,
    });
    // One used before, for those who entered it on the link the View has.
    for (const view of [current, viewWith({ password: 'abc' })]) {
      expect(await replay(view, 'abc')).toEqual({ password: storedInUse('abc'), allowCopy: true });
    }
    expect(await replay(undefined, 'abc')).toEqual({
      password: 'stored(abc) for undefined',
      allowCopy: true,
    });
    expect((await service.forReplay(current, undefined))._unsafeUnwrap()).toBeUndefined();
    expect(hasher.hash).not.toHaveBeenCalled();
  });

  it('leaves settings undo brings back alone when the View has the same, typed password and all', async () => {
    const { service, hasher } = setup();
    const settings = { password: 'abc', allowCopy: true };

    expect((await service.forReplay(viewWith({ ...settings }), settings))._unsafeUnwrap()).toEqual(
      settings
    );
    expect(hasher.matches).not.toHaveBeenCalled();
    expect(hasher.hashInUse).not.toHaveBeenCalled();
    // A member has to be allowed to share first, or a right guess would show.
    expect(service.needsStoring(viewWith({ ...settings }), settings)).toBe(true);
  });

  it('passes a failure of the hasher on', async () => {
    const failure = domainError.unexpected({ message: 'no memory' });
    const failing = async () => err(failure);
    const hashing = setup({ hash: failing, hashInUse: failing }).service;
    const matching = setup({ matches: failing }).service;
    const plain = viewWith({ password: 'a' });
    const hashed = viewWith({ password: stored('a') });

    for (const result of [
      await hashing.forMember(undefined, { password: 'abcdef' }),
      await hashing.forMember(plain, { password: 'a' }),
      await hashing.forReplay(undefined, { password: 'a' }),
      await matching.forMember(hashed, { password: 'abcdef' }),
      await matching.forReplay(hashed, { password: 'abcdef' }),
    ]) {
      expect(result._unsafeUnwrapErr()).toBe(failure);
    }
  });
});

describe('UnavailableViewSharePasswordHasher', () => {
  const service = new ViewSharePasswordService(new UnavailableViewSharePasswordHasher());
  const record = 'hashed-share-password:v1:rest';

  it('refuses to store a password, typed now or before', async () => {
    for (const current of [
      undefined,
      viewWith({ password: record }),
      viewWith({ password: 'abcdef' }),
    ]) {
      const result = await service.forMember(current, { password: 'abcdef' });
      expect(result._unsafeUnwrapErr().code).toBe('view.share_password_hasher_missing');
    }
    expect((await service.forReplay(undefined, { password: 'abc' })).isErr()).toBe(true);
  });

  it('takes the prefix without a version for something typed', () => {
    const hasher = new UnavailableViewSharePasswordHasher();
    expect(hasher.isHashed(record)).toBe(true);
    expect(hasher.isHashed('hashed-share-password:typed')).toBe(false);
  });

  it('leaves a hashed one where it is', async () => {
    const next = { password: record, allowCopy: true };
    expect((await service.forMember(viewWith({ password: record }), next))._unsafeUnwrap()).toEqual(
      next
    );
  });
});

describe('PlainViewSharePasswordHasher', () => {
  it('keeps a password as typed', async () => {
    const hasher = new PlainViewSharePasswordHasher();
    expect((await hasher.hash('abcdef'))._unsafeUnwrap()).toBe('abcdef');
    expect((await hasher.hashInUse('abcdef'))._unsafeUnwrap()).toBe('abcdef');
    expect((await hasher.matches('abcdef', 'abcdef'))._unsafeUnwrap()).toBe(true);
    expect((await hasher.matches('abcdef', 'abcdeg'))._unsafeUnwrap()).toBe(false);
    expect(hasher.isHashed('abcdef')).toBe(false);
  });
});
