import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { isNotFoundError, type DomainError } from '../../domain/shared/DomainError';
import type { Field } from '../../domain/table/fields/Field';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { RecordId } from '../../domain/table/records/RecordId';
import { LinkConditionSpec } from '../../domain/table/records/specs/LinkConditionSpec';
import { RecordByIdsSpec } from '../../domain/table/records/specs/RecordByIdsSpec';
import { TableByIdSpec } from '../../domain/table/specs/TableByIdSpec';
import type { Table } from '../../domain/table/Table';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import type { ITableRecordQueryRepository } from '../../ports/TableRecordQueryRepository';
import type { ITableRepository } from '../../ports/TableRepository';

const LINKED_RECORD_QUERY_CHUNK_SIZE = 1000;

type LinkItem = { id: string; title?: string };

const linkItems = (value: unknown): LinkItem[] =>
  (Array.isArray(value) ? value : [value]).flatMap((item: unknown) => {
    if (!item || typeof item !== 'object' || !('id' in item)) return [];
    if (typeof item.id !== 'string') return [];
    return 'title' in item && typeof item.title === 'string'
      ? [{ id: item.id, title: item.title }]
      : [{ id: item.id }];
  });

/** The records the cells of a column link to now. */
const linkedNow = async (
  records: ITableRecordQueryRepository,
  context: IExecutionContext,
  table: Table,
  field: LinkField
): Promise<Result<Set<string>, DomainError>> => {
  const linked = new Set<string>();
  const rows = records.findStream(context, table, LinkConditionSpec.create(field, 'isNotEmpty'), {
    mode: 'stored',
    projectionFieldIds: [field.id()],
    pagination: { cursor: undefined, limit: Number.MAX_SAFE_INTEGER },
  });
  for await (const row of rows) {
    if (row.isErr()) return err(row.error);
    for (const { id } of linkItems(row.value.fields[field.id().toString()])) linked.add(id);
  }
  return ok(linked);
};

/** The values of one column, in the order they are written, as they can be written back. */
export type StoredLinkFilter = (
  context: IExecutionContext,
  values: ReadonlyArray<unknown>
) => Promise<Result<ReadonlyArray<unknown>, DomainError>>;

/**
 * A stored column is written back without the checks a new value goes through. The database still
 * refuses a link to a record that is gone, or to one that another record holds where only one can,
 * and one such cell fails the whole column. So these are left out, as restoring a record does.
 *
 * One filter goes with one column: where only one record can link to another, it remembers those
 * linked so far. `keptIn`: the table when the cells that link a record now stay as they are.
 * `undefined` for a field that is no link.
 */
export const createStoredLinkFilter = (
  ports: { tables: ITableRepository; records: ITableRecordQueryRepository },
  field: Field,
  keptIn?: Table
): StoredLinkFilter | undefined => {
  if (!(field instanceof LinkField)) return undefined;
  const exclusive = field.requiresExclusiveForeignRecord();
  const multiple = field.relationship().isMultipleValue();
  let linked: Set<string> | undefined;
  let foreignTable: Table | null | undefined;

  return async (context, values) =>
    safeTry<ReadonlyArray<unknown>, DomainError>(async function* () {
      const cells = values.map(linkItems);
      const ids = new Map<string, RecordId>();
      for (const { id } of cells.flat()) {
        const recordId = RecordId.forLookup(id);
        if (recordId.isOk()) ids.set(id, recordId.value);
      }
      if (ids.size === 0) return ok(values.map(() => null));

      if (foreignTable === undefined) {
        const found = await ports.tables.findOne(
          context,
          TableByIdSpec.create(field.foreignTableId())
        );
        foreignTable = found.isErr() && isNotFoundError(found.error) ? null : yield* found;
      }

      const live = new Set<string>();
      const recordIds = foreignTable ? [...ids.values()] : [];
      for (let offset = 0; offset < recordIds.length; offset += LINKED_RECORD_QUERY_CHUNK_SIZE) {
        const { records } = yield* await ports.records.find(
          context,
          foreignTable!,
          RecordByIdsSpec.create(recordIds.slice(offset, offset + LINKED_RECORD_QUERY_CHUNK_SIZE)),
          { includeTotal: false, mode: 'stored', idsOnly: true }
        );
        for (const record of records) live.add(record.id);
      }

      if (exclusive) {
        linked ??= keptIn
          ? yield* await linkedNow(ports.records, context, keptIn, field)
          : new Set();
      }
      const taken = linked;
      return ok(
        cells.map((items) => {
          const kept = new Map<string, LinkItem>();
          for (const item of items) {
            if (!live.has(item.id) || kept.has(item.id) || taken?.has(item.id)) continue;
            if (!multiple && kept.size > 0) break;
            kept.set(item.id, item);
            taken?.add(item.id);
          }
          if (kept.size === 0) return null;
          return multiple ? [...kept.values()] : [...kept.values()][0];
        })
      );
    });
};
