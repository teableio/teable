/** The name without the number at its end, and that number; 2 when there is none to count from. */
const splitTrailingNumber = (name: string, takenCount: number): [string, number] => {
  const [, baseName, digits] = (Number.isNaN(Number(name)) && /^(.*)(\b\d+)$/.exec(name)) || [];
  if (baseName !== undefined && digits !== undefined) {
    const num = Number.parseInt(digits, 10);
    // Adding 1 changes nothing beyond the safe integers, so a number that could get there while
    // counting past the taken names is kept as a part of the name.
    if (num <= Number.MAX_SAFE_INTEGER - takenCount) {
      return [baseName.trim(), num];
    }
  }
  return [name, 2];
};

/**
 * Returns a function that gives out unique names: a name that is in `existNames` or was given
 * before gets the next free number at its end. One function names a whole list: searching
 * the list again for each name would cost the square of its length.
 *
 * With `keepsNumbers`, a number at the end of a name stays a part of it: a second `Q 7` is `Q 7 2`
 * and not `Q 8`.
 */
export const createUniqueNamer = (
  existNames: Iterable<string> = [],
  { keepsNumbers = false }: { keepsNumbers?: boolean } = {}
): ((name: string) => string) => {
  const taken = new Set(existNames);
  // For a taken `<name> <number>`, a later number to go on from. Without it every repeat of a name
  // would count past all the repeats before it.
  const nextNumbers = new Map<string, number>();

  return (name) => {
    let unique = name;
    if (taken.has(name)) {
      const [baseName, start] = keepsNumbers ? [name, 2] : splitTrailingNumber(name, taken.size);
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
