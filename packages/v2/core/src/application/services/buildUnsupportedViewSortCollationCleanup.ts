import { err, ok, type Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import { TableUpdateViewQueryDefaultsSpec } from '../../domain/table/specs/TableUpdateViewQueryDefaultsSpec';
import type { TableViewQueryDefaultsUpdate } from '../../domain/table/specs/TableUpdateViewQueryDefaultsSpec';
import type { Table } from '../../domain/table/Table';
import { validateViewSortCollations } from '../../domain/table/views/validateViewSortCollations';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';

const COLLATION_REFUSED = new Set(['sort.unsupported_collation', 'sort.collation_group_conflict']);

/** Field conversion changes collation eligibility, not the user's sort priority or direction. */
export const withoutUnsupportedSortCollations = (
  table: Table,
  queryDefaults: ViewQueryDefaults
): Result<ViewQueryDefaults, DomainError> => {
  let changed = false;
  const sort = queryDefaults.sort()?.map((item) => {
    if (item.collation !== 'zh-pinyin') return item;
    const validation = validateViewSortCollations(
      table,
      [item],
      queryDefaults.group(),
      queryDefaults.manualSort()
    );
    if (validation.isOk() || !COLLATION_REFUSED.has(validation.error.code)) return item;
    changed = true;
    const { collation: _collation, ...preservedSort } = item;
    return preservedSort;
  });
  if (!changed) return ok(queryDefaults);
  return ViewQueryDefaults.rehydrate(
    { ...queryDefaults.toDto(), sort },
    { sourceFilter: queryDefaults.sourceFilter() }
  );
};

export const buildUnsupportedViewSortCollationCleanup = (
  table: Table
): Result<TableUpdateViewQueryDefaultsSpec | undefined, DomainError> => {
  const updates: TableViewQueryDefaultsUpdate[] = [];
  for (const view of table.views()) {
    const defaultsResult = view.queryDefaults();
    if (defaultsResult.isErr()) return err(defaultsResult.error);
    const previousQueryDefaults = defaultsResult.value;
    const nextDefaults = withoutUnsupportedSortCollations(table, previousQueryDefaults);
    if (nextDefaults.isErr()) return err(nextDefaults.error);
    if (nextDefaults.value === previousQueryDefaults) continue;
    updates.push({ viewId: view.id(), previousQueryDefaults, queryDefaults: nextDefaults.value });
  }
  return ok(updates.length ? TableUpdateViewQueryDefaultsSpec.create(updates) : undefined);
};
