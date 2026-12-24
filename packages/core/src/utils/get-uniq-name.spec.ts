import { createUniqNamer, getUniqName } from './get-uniq-name';

describe('getUniqName', () => {
  it('should start with 2', () => {
    const existNames = ['Field'];
    const name = 'Field';
    expect(getUniqName(name, existNames)).toBe('Field 2');
  });

  it('should return the original name if it does not exist in the list', () => {
    const existNames = ['Field 1', 'Field 2', 'Field 3'];
    const name = 'Field 4';
    expect(getUniqName(name, existNames)).toBe('Field 4');
  });

  it('should increment the number at the end of the name if the name exists in the list', () => {
    const existNames = ['Field 1', 'Field 2', 'Field 3'];
    const name = 'Field 3';
    expect(getUniqName(name, existNames)).toBe('Field 4');
  });

  it('should add a number at the end of the name if the name exists in the list and does not have a number', () => {
    const existNames = ['Field', 'Field 1', 'Field 2'];
    const name = 'Field';
    expect(getUniqName(name, existNames)).toBe('Field 3');
  });

  it('should increment the number at the end of the name even if there are other names with higher numbers', () => {
    const existNames = ['Field 1', 'Field 3', 'Field 4'];
    const name = 'Field 3';
    expect(getUniqName(name, existNames)).toBe('Field 5');
  });

  it('should correctly handle names with numbers in the middle', () => {
    const existNames = ['Field 1 1', 'Field 1 2', 'Field 1 3'];
    const name = 'Field 1 3';
    expect(getUniqName(name, existNames)).toBe('Field 1 4');
  });

  it('keeps a number that is too large to count up from as a part of the name', () => {
    expect(getUniqName('Field 9007199254740992', ['Field 9007199254740992'])).toBe(
      'Field 9007199254740992 2'
    );
    expect(
      getUniqName('Field 9007199254740991', ['Field 9007199254740991', 'Field 9007199254740992'])
    ).toBe('Field 9007199254740991 2');
  });
});

describe('createUniqNamer', () => {
  it('gives each name of a list the name getUniqName would', () => {
    const list = ['a', 'a', 'a 2', 'a', 'a 5', 'a 5', 'a', 'a 2', '7', '7', 'b 1', 'a', 'a 5', ''];
    const names = ['a 3'];
    const toUniqName = createUniqNamer(names);
    for (const name of list) {
      const expected = getUniqName(name, names);
      expect(toUniqName(name)).toBe(expected);
      names.push(expected);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('names a long list of repeated names without counting from the start each time', () => {
    const toUniqName = createUniqNamer();
    const names = Array.from({ length: 200_000 }, () => toUniqName('a'));
    expect(names.at(-1)).toBe('a 200000');
    expect(new Set(names).size).toBe(names.length);
  });
});
