import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import { composeAndSpecs } from '../../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import type { Field } from '../../domain/table/fields/Field';
import {
  type FieldFilterSyncPlan,
  hasFieldReferenceInFilterById,
  hasFieldReferenceInRecordFilter,
  syncFilterByFieldChangesWithId,
  syncRecordFilterByFieldChanges,
} from '../../domain/table/fields/filter-sync';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import type { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import { LinkFieldUpdateSideEffectVisitor } from '../../domain/table/fields/visitors/LinkFieldUpdateSideEffectVisitor';
import { RemoveSymmetricLinkFieldSpec } from '../../domain/table/specs/field-updates/RemoveSymmetricLinkFieldSpec';
import type { ITableSpecVisitor } from '../../domain/table/specs/ITableSpecVisitor';
import { TableRemoveFieldSpec } from '../../domain/table/specs/TableRemoveFieldSpec';
import {
  TableUpdateViewQueryDefaultsSpec,
  type TableViewQueryDefaultsUpdate,
} from '../../domain/table/specs/TableUpdateViewQueryDefaultsSpec';
import type { Table } from '../../domain/table/Table';
import { ViewQueryDefaults } from '../../domain/table/views/ViewQueryDefaults';
import * as ExecutionContextPort from '../../ports/ExecutionContext';
import { v2CoreTokens } from '../../ports/tokens';
import { TraceSpan } from '../../ports/TraceSpan';
import type { UndoRedoRelatedViewQuerySnapshot } from '../../ports/UndoRedoStore';
import { buildUnsupportedViewSortCollationCleanup } from './buildUnsupportedViewSortCollationCleanup';
import { completeFieldSideEffectUpdate } from './completeFieldSideEffectUpdate';
import { TableUpdateFlow } from './TableUpdateFlow';

const removeFieldPlan: FieldFilterSyncPlan = {
  removeReferencedFilterItems: true,
  removeFieldOperands: true,
  renamedSelectOptionValues: new Map(),
  removedSelectOptionValues: new Set(),
};

const buildReciprocalQueryCleanup = (
  table: Table,
  field: Field
): Result<TableUpdateViewQueryDefaultsSpec | undefined, DomainError> => {
  const updates: TableViewQueryDefaultsUpdate[] = [];
  const id = field.id().toString();
  for (const view of table.views()) {
    const previous = view.queryDefaults();
    if (previous.isErr()) return err(previous.error);
    const query = previous.value.toDto();
    const source = previous.value.sourceFilter();
    const removeSort = query.sort?.some((item) => item.fieldId === id);
    const removeGroup = query.group?.some((item) => item.fieldId === id);
    // A draft condition can exist only in the editor's source filter.
    const removeFilter = source
      ? hasFieldReferenceInFilterById(source, id, removeFieldPlan)
      : query.filter != null && hasFieldReferenceInRecordFilter(query.filter, id, removeFieldPlan);
    if (!removeSort && !removeGroup && !removeFilter) continue;

    const sort = removeSort ? query.sort?.filter((item) => item.fieldId !== id) : query.sort;
    const group = removeGroup ? query.group?.filter((item) => item.fieldId !== id) : query.group;
    const sourceFilter =
      source && removeFilter ? syncFilterByFieldChangesWithId(source, id, removeFieldPlan) : source;
    const filter =
      removeFilter && query.filter && !source
        ? syncRecordFilterByFieldChanges(query.filter, id, removeFieldPlan)
        : query.filter;
    const cleaned = ViewQueryDefaults.rehydrate(
      {
        filter: removeFilter && source ? undefined : (filter ?? undefined),
        sort: removeSort && !sort?.length ? undefined : sort,
        manualSort: removeSort && !sort?.length ? undefined : query.manualSort,
        group: removeGroup && !group?.length ? undefined : group,
      },
      { sourceFilter: sourceFilter ?? undefined }
    );
    if (cleaned.isErr()) return err(cleaned.error);
    updates.push({
      viewId: view.id(),
      previousQueryDefaults: previous.value,
      queryDefaults: cleaned.value,
      preserveCanonicalFilter: true,
    });
  }
  return ok(updates.length ? TableUpdateViewQueryDefaultsSpec.create(updates) : undefined);
};

export type LinkFieldUpdateSideEffectServiceInput = {
  /** The table containing the updated link field */
  table: Table;
  /** The updated field (must be a LinkField) */
  updatedField: Field;
  /** The specs that were applied to update the field */
  updateSpecs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>;
  /** Foreign tables that may be affected */
  foreignTables: ReadonlyArray<Table>;
  /** The previous config before update (for detecting oneWay changes) */
  previousConfig?: LinkFieldConfig;
  /** State of foreign tables (for tracking changes across multiple side effects) */
  tableState?: ReadonlyMap<string, Table>;
};

export type LinkFieldViewQuerySnapshotChange = {
  readonly previous: UndoRedoRelatedViewQuerySnapshot;
  readonly next: UndoRedoRelatedViewQuerySnapshot;
};

export type LinkFieldUpdateSideEffectServiceResult = {
  /** Events generated during side effect processing */
  events: ReadonlyArray<IDomainEvent>;
  /** Updated table state (foreign tables may have changed) */
  tableState: ReadonlyMap<string, Table>;
  /** Foreign view queries changed as a consequence of the reciprocal-field update. */
  viewQueryChanges: ReadonlyArray<LinkFieldViewQuerySnapshotChange>;
};

/**
 * Application service: coordinates repositories and update flow for link field update side effects.
 *
 * This service handles:
 * - oneWay → twoWay: Creates symmetric field in foreign table
 * - twoWay → oneWay: Deletes symmetric field from foreign table
 *
 * Domain logic lives in LinkFieldUpdateSideEffectVisitor; this class only orchestrates
 * persistence and events.
 */
@injectable()
export class LinkFieldUpdateSideEffectService {
  constructor(
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow
  ) {}

  @TraceSpan()
  async execute(
    context: ExecutionContextPort.IExecutionContext,
    input: LinkFieldUpdateSideEffectServiceInput
  ): Promise<Result<LinkFieldUpdateSideEffectServiceResult, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<LinkFieldUpdateSideEffectServiceResult, DomainError>(async function* () {
      const { table, updatedField, foreignTables, previousConfig } = input;

      // Only process link fields
      if (!(updatedField instanceof LinkField)) {
        return ok({
          events: [],
          tableState: input.tableState ?? new Map(foreignTables.map((t) => [t.id().toString(), t])),
          viewQueryChanges: [],
        });
      }

      // If no previous config provided, we can't detect oneWay changes
      if (!previousConfig) {
        return ok({
          events: [],
          tableState: input.tableState ?? new Map(foreignTables.map((t) => [t.id().toString(), t])),
          viewQueryChanges: [],
        });
      }

      const foreignTableState = input.tableState
        ? new Map<string, Table>(input.tableState)
        : new Map<string, Table>(foreignTables.map((t) => [t.id().toString(), t]));

      // A self-link's foreign-table snapshot can precede the source mutation.
      // Its symmetric update must retain the source field's current shape.
      if (foreignTableState.has(table.id().toString())) {
        foreignTableState.set(table.id().toString(), table);
      }

      // Check if this update requires symmetric field changes
      const currentConfig = updatedField.config();
      if (
        !LinkFieldUpdateSideEffectVisitor.requiresSymmetricFieldChange(
          previousConfig,
          currentConfig
        )
      ) {
        return ok({ events: [], tableState: foreignTableState, viewQueryChanges: [] });
      }

      // Create visitor to collect side effects
      const visitor = LinkFieldUpdateSideEffectVisitor.create({
        table,
        foreignTables: [...foreignTableState.values()],
      });

      // Collect side effects
      const sideEffects = yield* visitor.collect({
        currentField: updatedField,
        previousConfig,
        nextConfig: currentConfig,
      });

      if (sideEffects.length === 0) {
        return ok({ events: [], tableState: foreignTableState, viewQueryChanges: [] });
      }

      const events: IDomainEvent[] = [];
      const viewQueryChanges: LinkFieldViewQuerySnapshotChange[] = [];

      // Apply each side effect
      for (const sideEffect of sideEffects) {
        const foreignTable = foreignTableState.get(sideEffect.foreignTable.id().toString());
        if (!foreignTable) {
          return err(domainError.notFound({ message: 'Foreign table not found in state' }));
        }

        const updateResult = yield* await service.tableUpdateFlow.execute(
          context,
          { table: foreignTable },
          (candidate) => service.applyReciprocalUpdate(candidate, sideEffect.mutateSpec),
          { publishEvents: false }
        );

        foreignTableState.set(updateResult.table.id().toString(), updateResult.table);
        events.push(...updateResult.events);
        viewQueryChanges.push(
          ...(yield* service.collectViewQueryChanges(foreignTable, updateResult.table))
        );
      }

      return ok({ events, tableState: foreignTableState, viewQueryChanges });
    });
  }

  applyReciprocalUpdate(candidate: Table, spec: ISpecification<Table, ITableSpecVisitor>) {
    return spec.mutate(candidate).andThen((updated) => {
      const cleanup =
        spec instanceof RemoveSymmetricLinkFieldSpec || spec instanceof TableRemoveFieldSpec
          ? buildReciprocalQueryCleanup(updated, spec.field())
          : buildUnsupportedViewSortCollationCleanup(updated);
      return cleanup.andThen((querySpec) => {
        if (!querySpec) return completeFieldSideEffectUpdate(updated, spec);
        return querySpec
          .mutate(updated)
          .andThen((cleaned) =>
            composeAndSpecs([spec, querySpec]).andThen((combined) =>
              completeFieldSideEffectUpdate(cleaned, combined)
            )
          );
      });
    });
  }

  collectViewQueryChanges(
    previousTable: Table,
    nextTable: Table
  ): Result<ReadonlyArray<LinkFieldViewQuerySnapshotChange>, DomainError> {
    const changes: LinkFieldViewQuerySnapshotChange[] = [];
    for (const previousView of previousTable.views()) {
      const nextViewResult = nextTable.getView(previousView.id());
      if (nextViewResult.isErr()) continue;
      const previousQuery = previousView.queryDefaults();
      if (previousQuery.isErr()) return err(previousQuery.error);
      const nextQuery = nextViewResult.value.queryDefaults();
      if (nextQuery.isErr()) return err(nextQuery.error);
      if (previousQuery.value.equals(nextQuery.value)) continue;

      const toSnapshot = (query: typeof previousQuery.value): UndoRedoRelatedViewQuerySnapshot => ({
        tableId: previousTable.id().toString(),
        viewId: previousView.id().toString(),
        query: query.toDto(),
        ...(query.sourceFilter() !== undefined ? { sourceFilter: query.sourceFilter() } : {}),
      });
      changes.push({
        previous: toSnapshot(previousQuery.value),
        next: toSnapshot(nextQuery.value),
      });
    }
    return ok(changes);
  }
}
