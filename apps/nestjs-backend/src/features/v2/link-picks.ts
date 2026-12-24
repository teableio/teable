import { FieldKeyType } from '@teable/core';
import {
  err,
  ListTableRecordsQuery,
  type DomainError,
  type IExecutionContext,
  type IQueryBus,
  type ListTableRecordsResult,
} from '@teable/v2-core';

const linkedRecordsBatchSize = 200;

/** The records a write puts into one link field. */
export interface ILinkPicks {
  readonly recordIds: ReadonlySet<string>;
  /** Some cell names its records by title, which the write looks up in the linked table. */
  readonly byTitle: boolean;
}

export type ILinkPicksByField = ReadonlyMap<string, ILinkPicks>;

/** Reads the host table as the caller, on the engine that runs the write. */
export interface ILinkedRecordReader {
  readonly queryBus: IQueryBus;
  readonly context: IExecutionContext;
}

const cellItems = (cell: unknown): unknown[] => {
  if (cell == null || (typeof cell === 'string' && !cell.trim())) return [];
  return Array.isArray(cell) ? cell : [cell];
};

const itemRecordId = (item: unknown): string | undefined => {
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? id : undefined;
};

/**
 * What the cells of a write pick, by field key; an emptied cell picks nothing. The keys are not
 * filtered by field type, so they may name fields of any type. In the `fieldsByTitle` the write
 * goes by the title of a cell even when it carries a record id.
 */
export const collectLinkPicks = (
  rows: Iterable<Iterable<readonly [string, unknown]>>,
  fieldsByTitle: ReadonlySet<string> = new Set()
): ILinkPicksByField => {
  const itemsByField = new Map<string, unknown[]>();
  for (const row of rows) {
    for (const [fieldKey, cell] of row) {
      const items = itemsByField.get(fieldKey) ?? [];
      itemsByField.set(fieldKey, items);
      items.push(...cellItems(cell));
    }
  }
  const picks = new Map<string, ILinkPicks>();
  itemsByField.forEach((items, fieldKey) => {
    if (!items.length) return;
    const ids = items.map(itemRecordId);
    const recordIds = new Set(ids.filter((id) => id !== undefined));
    picks.set(fieldKey, {
      recordIds,
      byTitle: fieldsByTitle.has(fieldKey) || ids.includes(undefined),
    });
  });
  return picks;
};

/** Whether rows of the table that the caller may read already link to all of the records. */
export const areRecordsLinked = async (
  { queryBus, context }: ILinkedRecordReader,
  field: { tableId: string; id: string; isMultiple: boolean },
  recordIds: ReadonlySet<string>
): Promise<boolean> => {
  const missing = new Set(recordIds);
  while (missing.size) {
    const batch = [...missing].slice(0, linkedRecordsBatchSize);
    const query = ListTableRecordsQuery.create({
      tableId: field.tableId,
      filter: {
        fieldId: field.id,
        operator: field.isMultiple ? 'hasAnyOf' : 'isAnyOf',
        value: batch,
      },
      projection: [field.id],
      ignoreViewQuery: true,
      includeTotal: false,
      limit: batch.length,
      fieldKeyType: FieldKeyType.Id,
    });
    const result = query.isErr()
      ? err<ListTableRecordsResult, DomainError>(query.error)
      : await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(context, query.value);
    if (result.isErr()) {
      throw new Error(`Failed to read linked records: ${result.error.message}`);
    }
    const missingBefore = missing.size;
    for (const { fields } of result.value.records) {
      cellItems(fields[field.id]).forEach((item) => missing.delete(itemRecordId(item) ?? ''));
    }
    // Every row found links to a missing record, so a page without one means the rest is nowhere.
    if (missing.size === missingBefore) return false;
  }
  return true;
};
