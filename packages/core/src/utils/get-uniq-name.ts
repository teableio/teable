/** The name without the number at its end, and that number; 2 when there is none to count from. */
const splitTrailingNumber = (name: string, takenCount: number): [string, number] => {
  const match = Number.isNaN(Number(name)) ? /^(.*)(\b\d+)$/.exec(name) : null;
  if (match) {
    const num = Number.parseInt(match[2], 10);
    // Adding 1 changes nothing beyond the safe integers, so a number that could get there while
    // counting past the taken names is kept as a part of the name.
    if (num <= Number.MAX_SAFE_INTEGER - takenCount) {
      return [match[1].trim(), num];
    }
  }
  return [name, 2];
};

/**
 * Returns a function that gives out unique names: a name that is in `existNames` or was given
 * before gets the next free number at its end. Use it instead of repeated `getUniqName` calls to
 * name a list, whose cost would grow with the square of its length.
 */
export const createUniqNamer = (existNames: Iterable<string> = []): ((name: string) => string) => {
  const taken = new Set(existNames);
  // For a taken `<name> <number>`, a later number to go on from. Without it every repeat of a name
  // would count past all the repeats before it.
  const nextNumbers = new Map<string, number>();

  return (name) => {
    let unique = name;
    if (taken.has(name)) {
      const [baseName, start] = splitTrailingNumber(name, taken.size);
      const passed: string[] = [];
      let num = start;
      unique = `${baseName} ${num}`;
      while (taken.has(unique)) {
        passed.push(unique);
        num = nextNumbers.get(unique) ?? num + 1;
        unique = `${baseName} ${num}`;
      }
      for (const candidate of passed) nextNumbers.set(candidate, num);
    }
    taken.add(unique);
    return unique;
  };
};

export function getUniqName(name: string, existNames: string[]) {
  return existNames.includes(name) ? createUniqNamer(existNames)(name) : name;
}
