import { describe, expect, it } from 'vitest';

import { createUniqueNamer } from './uniqueName';

const nameAll = (names: string[], existNames: string[] = []) =>
  names.map(createUniqueNamer(existNames));

describe('createUniqueNamer', () => {
  it('numbers a taken name from 2, or from the number at its end', () => {
    expect(nameAll(['Name', 'Name', 'Name', 'Name 2', 'Q 7', 'Q 7', '5', '5'], ['Name'])).toEqual([
      'Name 2',
      'Name 3',
      'Name 4',
      'Name 5',
      'Q 7',
      'Q 8',
      '5',
      '5 2',
    ]);
  });

  it('keeps a number that is too large to count up from as a part of the name', () => {
    expect(nameAll(['Q 9007199254740992', 'Q 9007199254740992'])).toEqual([
      'Q 9007199254740992',
      'Q 9007199254740992 2',
    ]);
    expect(nameAll(['Q 9007199254740991'], ['Q 9007199254740991', 'Q 9007199254740992'])).toEqual([
      'Q 9007199254740991 2',
    ]);
  });

  it('adds a number to a name that ends in one when asked to keep it', () => {
    const toUniqueName = createUniqueNamer(['Q 7'], { keepsNumbers: true });
    expect(['Q 7', 'Q 7', 'Q 7 2', 'Q 8', '5', '5'].map(toUniqueName)).toEqual([
      'Q 7 2',
      'Q 7 3',
      'Q 7 2 2',
      'Q 8',
      '5',
      '5 2',
    ]);
  });

  it('names a long list of repeated names without counting from the start each time', () => {
    const names = nameAll(Array<string>(200_000).fill('a'));
    expect(names.at(-1)).toBe('a 200000');
    expect(new Set(names).size).toBe(names.length);
  });
});
