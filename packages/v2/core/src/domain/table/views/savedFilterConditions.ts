import type {
  RecordFilter,
  RecordFilterCondition,
  RecordFilterNode,
} from '../../../queries/RecordFilterDto';

type FieldPredicate = (fieldId: string) => boolean;
type ConditionPredicate = (condition: RecordFilterCondition) => boolean;

const isSame = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** The conditions of a filter, whatever the groups they are in. */
export const conditionsOf = (node: RecordFilterNode): RecordFilterCondition[] => {
  if ('fieldId' in node) return [node];
  return ('items' in node ? node.items : [node.not]).flatMap(conditionsOf);
};

/** What stays of a filter once the conditions are gone, without the groups they leave empty. */
export const withoutConditions = (
  node: RecordFilterNode,
  isGone: ConditionPredicate
): RecordFilterNode | null => {
  if ('fieldId' in node) return isGone(node) ? null : { ...node };
  if ('items' in node) {
    const items = node.items
      .map((item) => withoutConditions(item, isGone))
      .filter((item) => item != null);
    return items.length ? { conjunction: node.conjunction, items } : null;
  }
  const next = withoutConditions(node.not, isGone);
  return next && { not: next };
};

/**
 * Puts what is back of the saved items among the ones there now: in the place `placeOf` finds for
 * a saved item, else before the one it stood before, or last when none of those is left.
 */
export const withSavedPlaces = <T>(
  now: ReadonlyArray<T>,
  saved: ReadonlyArray<T>,
  placeOf: (savedIndex: number) => number | undefined,
  backOf: (item: T, inPlace: T | undefined) => T | null
): T[] => {
  const items = [...now];
  const before: T[][] = [...now, undefined].map(() => []);
  let next = now.length;
  for (let index = saved.length - 1; index >= 0; index--) {
    const place = placeOf(index);
    const back = backOf(saved[index]!, place === undefined ? undefined : now[place]);
    if (place === undefined) {
      if (back) before[next]!.unshift(back);
      continue;
    }
    if (back) items[place] = back;
    next = place;
  }
  return before.flatMap((back, index) => [...back, ...items.slice(index, index + 1)]);
};

/** An item without the operators and values of its conditions: its groups and the fields in them. */
const shapeOf = (node: RecordFilterNode | null): string =>
  JSON.stringify(node, (key, value) => (key === 'operator' || key === 'value' ? undefined : value));

const kindOf = (node: RecordFilterNode): string =>
  'items' in node ? node.conjunction : 'not' in node ? 'not' : 'condition';

/** What two items have in common: whether they are the same, or else how many whole conditions. */
const likenessOf = (now: RecordFilterNode, saved: RecordFilterNode, rest: RecordFilterNode) => {
  const isExact = isSame(now, rest);
  // What is in a NOT means the opposite outside of one, and there is nothing in that place to go
  // down into.
  const canShare = !('fieldId' in saved) && (!('not' in saved) || 'not' in now);
  const kept = new Set(conditionsOf(rest).map((condition) => JSON.stringify(condition)));
  const shared = conditionsOf(now).filter((condition) => kept.has(JSON.stringify(condition)));
  return { isExact, shared: isExact || canShare ? shared.length : 0 };
};

/** What it takes to add a condition: its field, its operator and its value. */
const STEPS_TO_ADD = 3;

/** How many steps it takes to make the conditions there are now of those left of an item. */
const stepsBetween = (
  rest: ReadonlyArray<RecordFilterCondition>,
  now: ReadonlyArray<RecordFilterCondition>
): number => {
  // Those of the conditions of `rest` so far, by how many of `now` they are made into.
  let steps = [0, ...now].map((_, count) => count * STEPS_TO_ADD);
  for (const from of rest) {
    const next = [steps[0]! + 1];
    for (const [index, to] of now.entries()) {
      const added = next[index]! + STEPS_TO_ADD;
      const removed = steps[index + 1]! + 1;
      const changed =
        from.fieldId === to.fieldId
          ? steps[index]! +
            Number(from.operator !== to.operator) +
            Number(!isSame(from.value, to.value))
          : Infinity;
      next.push(Math.min(added, removed, changed));
    }
    steps = next;
  }
  return steps[now.length]!;
};

/**
 * How many steps less it takes to change a saved item into one there now than to remove the one
 * and add the other. A condition cannot have become a group, and what is in a NOT was in one.
 */
const stepsSaved = (now: RecordFilterNode, saved: RecordFilterNode, rest: RecordFilterNode) => {
  if ('not' in now !== 'not' in saved || ('fieldId' in saved && !('fieldId' in now))) return 0;
  const conditions = conditionsOf(now);
  return (
    1 +
    Number(!('fieldId' in now)) +
    conditions.length * STEPS_TO_ADD -
    stepsBetween(conditionsOf(rest), conditions) -
    Number(kindOf(now) !== kindOf(saved))
  );
};

/**
 * Whether an item there now is none of the saved ones, and a saved one is not there. Otherwise all
 * there is to tell is which of them are gone, new or in another place.
 */
const isAnyChanged = (
  now: ReadonlyArray<RecordFilterNode>,
  rests: ReadonlyArray<RecordFilterNode | null>
): boolean => {
  const added = now.map((item) => JSON.stringify(item));
  const gone = rests.filter((rest) => {
    const at = added.indexOf(JSON.stringify(rest));
    if (at >= 0) added.splice(at, 1);
    return rest && at < 0;
  });
  return gone.length > 0 && added.length > 0;
};

/**
 * The saved items paired with the ones there now, in the order both stand in, so that the pairs
 * weigh the most: of two groups that are alike now, each is the one in its place.
 */
const pairsInOrder = (
  weights: ReadonlyArray<ReadonlyArray<number>>,
  nowCount: number
): ReadonlyMap<number, number> => {
  const best = [...weights, []].map(() => new Array<number>(nowCount + 1).fill(0));
  const paired = (index: number, at: number) =>
    weights[index]![at]! && weights[index]![at]! + best[index + 1]![at + 1]!;
  for (let index = weights.length - 1; index >= 0; index--) {
    for (let at = nowCount - 1; at >= 0; at--) {
      best[index]![at] = Math.max(paired(index, at), best[index]![at + 1]!, best[index + 1]![at]!);
    }
  }
  const pairs = new Map<number, number>();
  for (let index = 0, at = 0; index < weights.length && at < nowCount;) {
    if (paired(index, at) && paired(index, at) === best[index]![at]) pairs.set(index++, at++);
    else if (best[index]![at] === best[index]![at + 1]) at++;
    else index++;
  }
  return pairs;
};

/**
 * Where the saved items of a sort or a group are among the ones there now. A field can be in there
 * more than once: each of its items is one of those, the same one if there is.
 */
export const placesByField = <T extends { readonly fieldId: string }>(
  now: ReadonlyArray<T>,
  saved: ReadonlyArray<T>
): ReadonlyMap<number, number> => {
  const indexesOf = (items: ReadonlyArray<T>, fieldId: string) =>
    [...items.keys()].filter((index) => items[index]!.fieldId === fieldId);
  return new Map(
    [...new Set(saved.map((item) => item.fieldId))].flatMap((fieldId) => {
      const [before, after] = [indexesOf(saved, fieldId), indexesOf(now, fieldId)];
      const weights = before.map((index) =>
        after.map((at) => (isSame(saved[index], now[at]) ? 2 : 1))
      );
      return [...pairsInOrder(weights, after.length)].map(
        ([index, at]) => [before[index]!, after[at]!] as const
      );
    })
  );
};

/** Where the saved items of a group are among the ones there now, `without` what comes back. */
const placesOf = (
  now: ReadonlyArray<RecordFilterNode>,
  saved: ReadonlyArray<RecordFilterNode>,
  without: (node: RecordFilterNode) => RecordFilterNode | null,
  isAsSaved: FieldPredicate
): ReadonlyMap<number, number> => {
  const places = new Map<number, number>();
  const place = (index: number, matches: (item: RecordFilterNode, at: number) => boolean) => {
    if (places.has(index)) return;
    const taken = new Set(places.values());
    const found = now.findIndex((item, at) => !taken.has(at) && matches(item, at));
    if (found >= 0) places.set(index, found);
  };
  const isInPlace = (index: number, at: number): boolean =>
    kindOf(now[at]!) === kindOf(saved[index]!) &&
    [...places].every(([other, taken]) => other < index === taken < at);

  const rests = saved.map(without);
  const likeness = rests.map((rest, index) =>
    now.map((item) => (rest ? likenessOf(item, saved[index]!, rest) : undefined))
  );
  // Where some were changed, that a group is now as another one was says little: it can have got
  // the value of that one. With the same groups and fields as before each is in its place, else
  // the saved ones became those there now in the fewest steps.
  const isChanged = isAnyChanged(now, rests);
  const left = [...rests.keys()].filter((index) => rests[index]);
  const isShapeKept =
    now.map(shapeOf).join() === left.map((index) => shapeOf(rests[index]!)).join();
  const weightOf = (index: number, at: number): number => {
    const { isExact, shared } = likeness[index]![at] ?? { isExact: false, shared: 0 };
    if (!isChanged || !rests[index]) return Number(isExact);
    if (isShapeKept) return Number(left[at] === index);
    return Math.max(0, stepsSaved(now[at]!, saved[index]!, rests[index]!)) * 1000 + shared;
  };
  const inOrder = pairsInOrder(
    rests.map((_, index) => now.map((__, at) => weightOf(index, at))),
    now.length
  );
  const paired = new Set(inOrder.values());
  // One that shares no condition with the item in its place can have been moved instead, when it
  // stands as it was where nothing else belongs.
  const isMoved = (index: number, at: number) =>
    !likeness[index]![at]!.shared &&
    likeness[index]!.some((each, other) => each?.isExact && !paired.has(other));
  for (const [index, at] of inOrder) if (!isMoved(index, at)) places.set(index, at);
  for (const index of saved.keys()) place(index, (_, at) => !!likeness[index]![at]?.isExact);
  /** The more of its conditions an item still has, the more it is the saved one. */
  const sharing = likeness.flatMap((row, index) =>
    row.map((each, at) => ({ index, at, shared: each?.shared ?? 0 }))
  );
  for (const { index, at, shared } of sharing.sort((left, right) => right.shared - left.shared)) {
    if (shared) place(index, (_, each) => each === at);
  }

  // A group with nothing left of what it said is the one in its place. When nothing had to be left,
  // that can be one another undo put back there: all of it is about fields that were not there, or
  // not as they are now, when this one was saved. Nothing says so for sure; a group of a single
  // condition is what is left of a larger one.
  for (const [index, group] of saved.entries()) {
    if ('fieldId' in group) continue;
    place(
      index,
      (item, at) =>
        isInPlace(index, at) &&
        (rests[index] !== null ||
          ((conditionsOf(item).length === 1 || conditionsOf(group).length === 1) &&
            conditionsOf(item).every(({ fieldId }) => !isAsSaved(fieldId))))
    );
  }
  return places;
};

/**
 * The filter there is now with the saved conditions on the fields that are back, each in the group
 * it was in: taken out of its group, a condition of an OR would narrow the filter down.
 */
export const withSavedConditions = (
  now: RecordFilter | undefined,
  saved: RecordFilter | undefined,
  isBack: FieldPredicate,
  isAsSaved: FieldPredicate
): RecordFilter | undefined => {
  const fits: ConditionPredicate = ({ fieldId }) => isBack(fieldId) && isAsSaved(fieldId);
  const without = (node: RecordFilterNode) => withoutConditions(node, fits);
  const only = (node: RecordFilterNode) => withoutConditions(node, (each) => !fits(each));

  const merge = (current: RecordFilterNode, node: RecordFilterNode): RecordFilterNode => {
    if (!only(node)) return current;
    if (isSame(current, without(node))) return node;
    if ('not' in current && 'not' in node) return { not: merge(current.not, node.not) };
    const { conjunction, items } =
      'items' in node ? node : { conjunction: 'and' as const, items: [node] };
    const there =
      'items' in current && current.conjunction === conjunction ? current.items : [current];
    const places = placesOf(there, items, without, isAsSaved);
    return {
      conjunction,
      items: withSavedPlaces(
        there,
        items,
        (index) => places.get(index),
        (item, inPlace) => (inPlace ? merge(inPlace, item) : only(item))
      ),
    };
  };

  const rest = now ? without(now) : null;
  if (isSame(rest, saved ? without(saved) : null)) return saved;
  const back = saved ? only(saved) : null;
  if (!saved || !back) return now && only(now) ? rest : now;
  return rest ? merge(rest, saved) : back;
};
