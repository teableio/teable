import { BadRequestException } from '@nestjs/common';

type IRow = { fields: Record<string, unknown> };
type IStoredRow = IRow & { id: string };
type IDecision = { index: number; recordId: string | null };

export interface IRecordSyncPlan {
  creates: IRow[];
  updates: IStoredRow[];
  deleteIds: string[];
  unchanged: number;
  suggestions: IDecision[];
}

const isEmptyCell = (value: unknown) =>
  value == null ||
  (typeof value === 'string' && !value.trim()) ||
  (typeof value === 'object' && Object.keys(value).length === 0);

// Native cells are JSON. Compare object properties independently of insertion order,
// but preserve array order and distinguish numbers, booleans and strings.
const cellKey = (value: unknown): string => {
  if (value == null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(cellKey).join(',')}]`;
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${cellKey(object[key])}`);
  return `{${entries.join(',')}}`;
};

type StoredKey = (id: string, value: unknown) => unknown;
const rowKey = ({ fields }: IRow, ids: string[], keyed: boolean, storedKey?: StoredKey) => {
  const cells = ids.map((id) => {
    const value = keyed && storedKey ? storedKey(id, fields[id]) : fields[id];
    if (keyed && isEmptyCell(value)) {
      throw new BadRequestException(`Empty sync key field: ${id}`);
    }
    return cellKey(value);
  });
  return `[${cells.join(',')}]`;
};

// A non-deferrable unique index checks each statement. A row must release its
// previous value before a different row can claim it, even across upload parts.
export function groupSyncUpdates(
  existing: readonly IStoredRow[],
  updates: IStoredRow[],
  uniqueFields: string[]
): IStoredRow[][] {
  if (updates.length < 2 || !uniqueFields.length) return [updates];
  const byId = new Map(updates.map((row) => [row.id, row]));
  const dependents = new Map<string, string[]>();
  const outstanding = new Map<string, number>();
  for (const field of uniqueFields) {
    const releasing = new Map<string, string>();
    for (const row of existing) {
      const update = byId.get(row.id);
      if (update && Object.hasOwn(update.fields, field) && row.fields[field] != null) {
        releasing.set(cellKey(row.fields[field]), row.id);
      }
    }
    for (const { id, fields } of updates) {
      if (fields[field] == null) continue;
      const owner = releasing.get(cellKey(fields[field]));
      if (!owner || owner === id) continue;
      const waiting = dependents.get(owner) ?? [];
      waiting.push(id);
      dependents.set(owner, waiting);
      outstanding.set(id, (outstanding.get(id) ?? 0) + 1);
    }
  }
  if (!outstanding.size) return [updates];
  const groups: IStoredRow[][] = [];
  let ready = updates.filter(({ id }) => !outstanding.has(id));
  while (ready.length) {
    if (groups.length >= 32) {
      throw new BadRequestException('Sync exceeds 32 sequential unique value transfer groups');
    }
    groups.push(ready);
    const next: IStoredRow[] = [];
    for (const { id } of ready) {
      for (const target of dependents.get(id) ?? []) {
        const count = outstanding.get(target)! - 1;
        if (count) outstanding.set(target, count);
        else {
          outstanding.delete(target);
          next.push(byId.get(target)!);
        }
      }
    }
    ready = next;
  }
  if (outstanding.size)
    throw new BadRequestException('Cyclic unique value transfers require a separate update');
  return groups;
}

const projection = (incoming: IRow[]) => {
  if (!incoming.length) return [];
  const ids = Object.keys(incoming[0].fields).sort();
  if (
    !ids.length ||
    incoming.some(
      ({ fields }) =>
        Object.keys(fields).length !== ids.length || ids.some((id) => !Object.hasOwn(fields, id))
    )
  ) {
    throw new BadRequestException(
      'Unkeyed sync requires the same non-empty field set on every row'
    );
  }
  return ids;
};

// Index only remaining rows. Each posting is popped at most once, even when
// every row shares a value. Suggestions reserve candidates, not write targets.
const suggest = (
  remaining: Map<string, IStoredRow>,
  incoming: IRow[],
  ids: string[],
  unresolved: Set<number>
) => {
  const postings = new Map<string, Map<string, string[]>>();
  for (const field of ids) {
    const byValue = new Map<string, string[]>();
    for (const { id, fields } of remaining.values()) {
      const value = fields[field];
      if (isEmptyCell(value)) continue;
      const key = cellKey(value);
      const matches = byValue.get(key);
      if (matches) matches.push(id);
      else byValue.set(key, [id]);
    }
    if (byValue.size) postings.set(field, byValue);
  }

  const suggested = new Set<string>();
  return Array.from(unresolved, (index) => {
    let best: string[] | undefined;
    for (const [field, byValue] of postings) {
      const value = incoming[index].fields[field];
      if (isEmptyCell(value)) continue;
      const matches = byValue.get(cellKey(value));
      if (!matches) continue;
      while (matches.length && suggested.has(matches[matches.length - 1])) matches.pop();
      if (!matches.length) continue;
      if (
        !best ||
        matches.length < best.length ||
        (matches.length === best.length && matches[matches.length - 1] < best[best.length - 1])
      ) {
        best = matches;
      }
    }
    const recordId = best?.pop() ?? null;
    if (recordId !== null) suggested.add(recordId);
    return { index, recordId };
  });
};

export const planRecordSync = (
  existing: readonly IStoredRow[],
  incoming: IRow[],
  matchFields: string[],
  decisions: IDecision[],
  storedKey?: StoredKey
): IRecordSyncPlan => {
  const keyed = matchFields.length > 0;
  if (keyed && (decisions.length || new Set(matchFields).size !== matchFields.length)) {
    throw new BadRequestException('Keyed sync requires distinct match fields and no decisions');
  }
  const ids = keyed ? matchFields : projection(incoming);
  // Descending order lets duplicate projections consume the lowest record ID first.
  const rows = keyed
    ? existing
    : [...existing].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const remaining = new Map<string, IStoredRow>();
  const buckets = new Map<string, IStoredRow[]>();
  for (const record of rows) {
    remaining.set(record.id, record);
    if (!ids.length) continue;
    const key = rowKey(record, ids, keyed, storedKey);
    const bucket = buckets.get(key);
    if (!bucket) buckets.set(key, [record]);
    else if (keyed) throw new BadRequestException('Duplicate sync key in stored records');
    else bucket.push(record);
  }

  const creates: IRow[] = [];
  const updates: IStoredRow[] = [];
  const unresolved = new Set<number>();
  const seenKeys = new Set<string>();
  let unchanged = 0;
  const patch = (record: IStoredRow, row: IRow) => {
    const fields: IRow['fields'] = {};
    for (const [id, value] of Object.entries(row.fields)) {
      if (cellKey(value) !== cellKey(record.fields[id])) fields[id] = value;
    }
    if (Object.keys(fields).length) updates.push({ id: record.id, fields });
    else unchanged++;
  };

  incoming.forEach((row, index) => {
    const key = rowKey(row, ids, keyed);
    if (keyed) {
      if (seenKeys.has(key))
        throw new BadRequestException('Duplicate sync key in incoming records');
      seenKeys.add(key);
    }
    const record = buckets.get(key)?.pop();
    if (record) {
      remaining.delete(record.id);
      if (keyed) patch(record, row);
      else unchanged++;
    } else if (keyed) {
      creates.push(row);
    } else {
      unresolved.add(index);
    }
  });

  // Reserve all exact matches before processing any explicit decision.
  for (const { index, recordId } of decisions) {
    if (!unresolved.delete(index)) {
      throw new BadRequestException(`Invalid or duplicate sync decision for row ${index}`);
    }
    if (recordId === null) {
      creates.push(incoming[index]);
      continue;
    }
    const record = remaining.get(recordId);
    if (!record) throw new BadRequestException(`Unavailable sync decision target: ${recordId}`);
    remaining.delete(recordId);
    patch(record, incoming[index]);
  }

  const deleteIds = [...remaining.keys()];
  if (keyed) deleteIds.sort();
  else deleteIds.reverse();
  return {
    creates,
    updates,
    deleteIds,
    unchanged,
    suggestions: unresolved.size ? suggest(remaining, incoming, ids, unresolved) : [],
  };
};
