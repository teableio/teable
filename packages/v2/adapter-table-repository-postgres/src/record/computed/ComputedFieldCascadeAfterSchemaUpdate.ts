import type {
  DomainError,
  Field,
  FieldId,
  IExecutionContext,
  ITableRepository,
  Table,
  TableId,
} from '@teable/v2-core';
import { listTablesInTransactionScope, v2CoreTokens } from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../di/tokens';
import { BackfillStageQueue } from './BackfillStageQueue';
import type {
  ComputedFieldBackfillManyResult,
  ComputedFieldBackfillService,
} from './ComputedFieldBackfillService';
import type { ComputedUpdatePlan, ComputedUpdatePlanner } from './ComputedUpdatePlanner';

export type CascadeInput = {
  table: Table;
  selfBackfillFieldIds: ReadonlyArray<FieldId>;
  valueChangedFieldIds: ReadonlyArray<FieldId>;
  deferredBackfillFieldIds?: ReadonlyArray<FieldId>;
  preserveStoredFieldIds?: ReadonlyArray<FieldId>;
  /**
   * True when a field conversion changed the underlying DB column type
   * (cellValueType or isMultipleCellValue changed).  Dependent computed
   * fields may then have stale column types, so the DISTINCT optimisation
   * in the backfill UPDATE must be skipped to avoid type-mismatch errors.
   */
  hasDbStorageTypeChange?: boolean;
};

/**
 * Orchestrates self-backfill and cascade of computed field updates
 * after a field schema change (type conversion, option rename, formula expression change, etc.).
 *
 * 1. Plan: use ComputedUpdatePlanner to find dependent computed fields in dependency order
 * 2. Self-backfill: recompute fields whose own definition changed (formula, lookup, rollup)
 * 3. Cascade: backfill each dependency level in order
 * 4. Enqueue: hand the backfills that could not run right away, and those that read from them, to
 *    the outbox in the same order
 */
@injectable()
export class ComputedFieldCascadeAfterSchemaUpdate {
  constructor(
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePlanner)
    private readonly planner: ComputedUpdatePlanner,
    @inject(v2RecordRepositoryPostgresTokens.computedFieldBackfillService)
    private readonly backfillService: ComputedFieldBackfillService,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository
  ) {}

  async cascade(
    context: IExecutionContext,
    input: CascadeInput
  ): Promise<Result<void, DomainError>> {
    const deferredFieldIdSet = new Set(
      (input.deferredBackfillFieldIds ?? []).map((fieldId) => fieldId.toString())
    );
    const allChangedFieldIds = dedup(
      [...input.selfBackfillFieldIds, ...input.valueChangedFieldIds].filter(
        (fieldId) => !deferredFieldIdSet.has(fieldId.toString())
      )
    );
    if (allChangedFieldIds.length === 0) return ok(undefined);

    // Tables updated earlier in this transaction (e.g. the foreign side of a link
    // conversion) are still provision_state='pending' and invisible to regular reads.
    const scopedTablesById = new Map(
      listTablesInTransactionScope(context).map((scopedTable) => [
        scopedTable.id().toString(),
        scopedTable,
      ])
    );
    scopedTablesById.set(input.table.id().toString(), input.table);

    const planResult = await this.planner.plan(
      {
        table: input.table,
        changedFieldIds: allChangedFieldIds,
        changedRecordIds: [], // all records affected
        changeType: 'update',
        cyclePolicy: 'skip',
      },
      context,
      {
        tableProvisionStates: ['ready', 'deleting'],
        scopedPendingTableIds: [...scopedTablesById.values()].map((scopedTable) =>
          scopedTable.id()
        ),
        includeComputedSeedFields: true,
      }
    );
    if (planResult.isErr()) return err(planResult.error);

    const queue = new BackfillStageQueue(planResult.value.edges);
    const backfillResult = await this.backfillStages(context, input, {
      plan: planResult.value,
      allChangedFieldIds,
      scopedTablesById,
      queue,
    });
    if (queue.chains.length === 0) return backfillResult;
    // A failed stage rolls the transaction back. Without one, those queued before it still have to run.
    if (backfillResult.isErr() && context.transaction) return backfillResult;
    const enqueueResult = await this.backfillService.enqueueStages(context, queue);
    return backfillResult.andThen(() => enqueueResult);
  }

  private async backfillStages(
    context: IExecutionContext,
    input: CascadeInput,
    cascade: {
      plan: ComputedUpdatePlan;
      allChangedFieldIds: ReadonlyArray<FieldId>;
      scopedTablesById: ReadonlyMap<string, Table>;
      queue: BackfillStageQueue;
    }
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const {
        table,
        selfBackfillFieldIds,
        deferredBackfillFieldIds = [],
        preserveStoredFieldIds = [],
        hasDbStorageTypeChange,
      } = input;
      const { plan, allChangedFieldIds, scopedTablesById, queue } = cascade;
      const backfilledFieldIdSet = new Set<string>();
      // Only explicit same-type configuration changes preserve history. A
      // deferred type-conversion replay must still initialize its new columns.
      const preservedStoredFieldIdSet = new Set(
        preserveStoredFieldIds.map((fieldId) => fieldId.toString())
      );
      const deferredFieldIdSet = new Set(
        deferredBackfillFieldIds.map((fieldId) => fieldId.toString())
      );

      const filterDeferredIds = (fieldIds: ReadonlyArray<FieldId>): FieldId[] =>
        fieldIds.filter((fieldId) => !deferredFieldIdSet.has(fieldId.toString()));

      const filterDeferredFields = (fields: ReadonlyArray<Field>): Field[] =>
        fields.filter((field) => !deferredFieldIdSet.has(field.id().toString()));

      const filterAlreadyBackfilledFields = (fields: ReadonlyArray<Field>): Field[] =>
        fields.filter(
          (field) =>
            !backfilledFieldIdSet.has(field.id().toString()) &&
            !preservedStoredFieldIdSet.has(field.id().toString())
        );

      const markBackfilled = (fields: ReadonlyArray<Field>): void => {
        for (const field of fields) {
          backfilledFieldIdSet.add(field.id().toString());
        }
      };
      const markBackfillResult = (result: ComputedFieldBackfillManyResult): void => {
        markBackfilled(result.fields);
      };

      const eligibleSelfBackfillFieldIds = filterDeferredIds(selfBackfillFieldIds);

      // Step 1: Self-backfill computed fields whose definition changed
      if (eligibleSelfBackfillFieldIds.length > 0) {
        const fields = filterAlreadyBackfilledFields(
          filterDeferredFields(resolveFields(table, eligibleSelfBackfillFieldIds))
        );
        if (fields.length > 0) {
          const backfillResult = yield* await service.backfillService.backfillMany(context, {
            table,
            fields,
            skipDistinctFilter: hasDbStorageTypeChange,
            includeOneManyTwoWay: true,
            queue,
          });
          markBackfillResult(backfillResult);
        }
      }

      const loadTable = async (tableId: TableId): Promise<Table | undefined> => {
        const scopedTable = scopedTablesById.get(tableId.toString());
        if (scopedTable) return scopedTable;
        const { TableByIdSpec } = await import('@teable/v2-core');
        const findResult = await service.tableRepository.findOne(
          context,
          TableByIdSpec.create(tableId)
        );
        return findResult.isOk() ? findResult.value : undefined;
      };

      {
        const changedFieldIdsByString = new Map(
          allChangedFieldIds.map((fieldId) => [fieldId.toString(), fieldId])
        );
        const unresolvedFieldIdSet = new Set(changedFieldIdsByString.keys());

        const collectChangedFields = (targetTable: Table): Field[] => {
          const fields = targetTable
            .getFields()
            .filter((field) => changedFieldIdsByString.has(field.id().toString()));
          for (const field of fields) {
            unresolvedFieldIdSet.delete(field.id().toString());
          }
          return fields;
        };

        const tableFields = filterAlreadyBackfilledFields(
          filterDeferredFields(collectChangedFields(table))
        );
        if (tableFields.length > 0) {
          const backfillResult = yield* await service.backfillService.backfillMany(context, {
            table,
            fields: tableFields,
            skipDistinctFilter: hasDbStorageTypeChange,
            includeOneManyTwoWay: true,
            queue,
          });
          markBackfillResult(backfillResult);
        }

        if (unresolvedFieldIdSet.size > 0) {
          const linkFields = table
            .getFields()
            .filter((field) => field.type().toString() === 'link') as Array<
            Field & {
              symmetricFieldId: () => FieldId | undefined;
              foreignTableId: () => TableId;
            }
          >;

          for (const linkField of linkFields) {
            if (!changedFieldIdsByString.has(linkField.id().toString())) continue;
            const symmetricFieldId = linkField.symmetricFieldId();
            if (!symmetricFieldId) continue;

            const foreignTable = await loadTable(linkField.foreignTableId());
            if (!foreignTable) continue;

            const symmetricFields = filterAlreadyBackfilledFields(
              resolveFieldsByIds(foreignTable, [symmetricFieldId])
            );
            if (symmetricFields.length === 0) continue;

            unresolvedFieldIdSet.delete(symmetricFieldId.toString());
            const backfillResult = yield* await service.backfillService.backfillMany(context, {
              table: foreignTable,
              fields: filterDeferredFields(symmetricFields),
              lockForSync: !foreignTable.id().equals(table.id()),
              skipDistinctFilter: hasDbStorageTypeChange,
              includeOneManyTwoWay: true,
              queue,
            });
            markBackfillResult(backfillResult);
          }
        }
      }

      // Steps-only by design: this cascade executes per-step backfills (no
      // propagation machinery), and its planner always includes the altered
      // table's own step (includeComputedSeedFields) — steps.length === 0 truly
      // means no work, unlike the strategy/worker paths where edge-only plans
      // are executable.
      const sortedSteps = [...plan.steps].sort((a, b) => a.level - b.level);
      for (const step of sortedSteps) {
        const targetTable = await loadTable(step.tableId);
        if (!targetTable) continue;

        const fields = filterAlreadyBackfilledFields(
          filterDeferredFields(resolveFieldsByIds(targetTable, step.fieldIds))
        );
        if (fields.length === 0) continue;

        const backfillResult = yield* await service.backfillService.backfillMany(context, {
          table: targetTable,
          fields,
          lockForSync: !targetTable.id().equals(table.id()),
          skipDistinctFilter: hasDbStorageTypeChange,
          includeOneManyTwoWay: true,
          queue,
        });
        markBackfillResult(backfillResult);
      }

      return ok(undefined);
    });
  }
}

const resolveFields = (table: Table, fieldIds: ReadonlyArray<FieldId>): Field[] => {
  const idSet = new Set(fieldIds.map((id) => id.toString()));
  return table.getFields().filter((f) => idSet.has(f.id().toString()));
};

const resolveFieldsByIds = (table: Table, fieldIds: ReadonlyArray<FieldId>): Field[] => {
  const idSet = new Set(fieldIds.map((id) => id.toString()));
  return table.getFields().filter((f) => idSet.has(f.id().toString()));
};

const dedup = (fieldIds: ReadonlyArray<FieldId>): FieldId[] => {
  const seen = new Map<string, FieldId>();
  for (const id of fieldIds) {
    seen.set(id.toString(), id);
  }
  return [...seen.values()];
};
