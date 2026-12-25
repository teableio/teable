import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { IDomainEvent } from '../../domain/shared/DomainEvent';
import {
  composeAndSpecsOrUndefined,
  flattenAndSpecs,
} from '../../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import type { Field } from '../../domain/table/fields/Field';
import type { FieldId } from '../../domain/table/fields/FieldId';
import {
  buildFieldFilterSyncPlan,
  hasFieldSelectOptionChanges,
  hasFieldFilterSyncPlanChanges,
} from '../../domain/table/fields/filter-sync';
import {
  implementsOnTeableFieldUpdated,
  type FieldUpdateContext,
} from '../../domain/table/fields/OnTeableFieldUpdated';
import { ConditionalLookupField } from '../../domain/table/fields/types/ConditionalLookupField';
import { ConditionalRollupField } from '../../domain/table/fields/types/ConditionalRollupField';
import { FormulaField } from '../../domain/table/fields/types/FormulaField';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import { LookupField } from '../../domain/table/fields/types/LookupField';
import { RollupField } from '../../domain/table/fields/types/RollupField';
import { FieldValueTypeVisitor } from '../../domain/table/fields/visitors/FieldValueTypeVisitor';
import { LinkForeignTableReferenceVisitor } from '../../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import type { ITableSpecVisitor } from '../../domain/table/specs/ITableSpecVisitor';
import { TableUpdateFieldTypeSpec } from '../../domain/table/specs/TableUpdateFieldTypeSpec';
import { Table } from '../../domain/table/Table';
import * as ExecutionContextPort from '../../ports/ExecutionContext';
import type { ITableMapper } from '../../ports/mappers/TableMapper';
import * as TableRepositoryPort from '../../ports/TableRepository';
import { v2CoreTokens } from '../../ports/tokens';
import { TraceSpan } from '../../ports/TraceSpan';
import { buildUnsupportedViewSortCollationCleanup } from './buildUnsupportedViewSortCollationCleanup';
import { TableUpdateFlow } from './TableUpdateFlow';

type FieldCrossTableUpdateSideEffectInput = {
  table: Table;
  updatedField: Field;
  updateSpecs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>;
  cascadedSpecs?: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>;
};

type CrossTableFieldUpdate = {
  table: Table;
  updatedField: Field;
  updateSpecs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>;
};

@injectable()
export class FieldCrossTableUpdateSideEffectService {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableUpdateFlow)
    private readonly tableUpdateFlow: TableUpdateFlow
  ) {}

  @TraceSpan()
  async execute(
    context: ExecutionContextPort.IExecutionContext,
    input: FieldCrossTableUpdateSideEffectInput
  ): Promise<Result<ReadonlyArray<IDomainEvent>, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ReadonlyArray<IDomainEvent>, DomainError>(async function* () {
      const events: IDomainEvent[] = [];
      const pendingUpdates = [service.initialUpdates(input)];
      const processedUpdates = new Set<string>();
      const updatedReferences = new Map<string, Map<string, Table>>();
      const referenceVisitor = new LinkForeignTableReferenceVisitor();

      while (pendingUpdates.length > 0) {
        const updates = service.unprocessedUpdates(pendingUpdates.shift()!, processedUpdates);
        const pending = updates[0];
        if (!pending) continue;

        // Only hydrate tables that actually reference this one. Loading every
        // table in the base is the convert-request hot path on large seeds:
        // SQL is cheap, mapping unused aggregates is not.
        const specResult = Table.specs(pending.table.baseId())
          .byIncomingReferenceToTable(pending.table.id())
          .build();
        if (specResult.isErr()) return err(specResult.error);

        const references = yield* await service.tableRepository.find(context, specResult.value);
        // A different branch can reach a table already marked pending by this transaction.
        // Only reuse tables we updated ourselves, with the same reference predicate.
        const prior = updatedReferences.get(pending.table.id().toString());
        const candidates = prior
          ? [...prior.values(), ...references.filter((table) => !prior.has(table.id().toString()))]
          : references;

        for (const candidateTable of candidates) {
          const cleanupSpecResult = service.buildCleanupSpecs(
            candidateTable,
            pending.table,
            updates
          );
          if (cleanupSpecResult.isErr()) return err(cleanupSpecResult.error);
          const cleanupSpec = cleanupSpecResult.value;
          if (!cleanupSpec) continue;

          const flattenedSpecs = flattenAndSpecs(cleanupSpec);
          const updateResult = yield* await service.tableUpdateFlow.execute(
            context,
            { table: candidateTable },
            (table) => {
              const updatedTable = cleanupSpec.mutate(table);
              if (updatedTable.isErr()) return err(updatedTable.error);
              const sortCleanup = buildUnsupportedViewSortCollationCleanup(updatedTable.value);
              if (sortCleanup.isErr()) return err(sortCleanup.error);
              return table.update((mutator) =>
                mutator.applySpecs([
                  ...flattenedSpecs,
                  ...(sortCleanup.value ? [sortCleanup.value] : []),
                ])
              );
            },
            { publishEvents: false }
          );
          events.push(...updateResult.events);
          const updated = updateResult.table;
          const targets = yield* referenceVisitor.collect(updated.getFields());
          for (const { foreignTableId } of targets) {
            if (foreignTableId.equals(updated.id())) continue;
            const key = foreignTableId.toString();
            const incoming = updatedReferences.get(key) ?? new Map<string, Table>();
            incoming.set(updated.id().toString(), updated);
            updatedReferences.set(key, incoming);
          }
          pendingUpdates.push(service.collectFollowUpUpdates(updateResult.table, flattenedSpecs));
        }
      }

      return ok(events);
    });
  }

  /** The same dependency cleanup rules as execution, applied only to detached metadata. */
  async project(
    context: ExecutionContextPort.IExecutionContext,
    input: FieldCrossTableUpdateSideEffectInput,
    mapper: ITableMapper,
    projectedTables: ReadonlyMap<string, Table>
  ): Promise<Result<ReadonlyMap<string, Table>, DomainError>> {
    const service = this;
    return safeTry(async function* () {
      const tables = new Map(projectedTables);
      const pendingUpdates = [service.initialUpdates(input)];
      const processed = new Set<string>();
      while (pendingUpdates.length > 0) {
        const updates = service.unprocessedUpdates(pendingUpdates.shift()!, processed);
        const pending = updates[0];
        if (!pending) continue;
        const spec = yield* Table.specs(pending.table.baseId())
          .byIncomingReferenceToTable(pending.table.id())
          .build();
        const references = yield* await service.tableRepository.find(context, spec);
        for (const reference of references) {
          const current = tables.get(reference.id().toString()) ?? reference;
          const detached = yield* current.clone(mapper);
          const cleanup = yield* service.buildCleanupSpecs(detached, pending.table, updates);
          if (!cleanup) continue;
          const projected = yield* cleanup.mutate(yield* current.clone(mapper));
          tables.set(projected.id().toString(), projected);
          pendingUpdates.push(service.collectFollowUpUpdates(projected, flattenAndSpecs(cleanup)));
        }
      }
      return ok(tables);
    });
  }

  private unprocessedUpdates(
    batch: ReadonlyArray<CrossTableFieldUpdate>,
    processed: Set<string>
  ): CrossTableFieldUpdate[] {
    return batch.filter((update) => {
      const key = this.buildPendingUpdateKey(update);
      if (processed.has(key)) return false;
      processed.add(key);
      const { updatedField, updateSpecs } = update;
      return (
        this.hasTypeConversion(updateSpecs) ||
        hasFieldFilterSyncPlanChanges(buildFieldFilterSyncPlan(updatedField, updateSpecs)) ||
        hasFieldSelectOptionChanges(updatedField, updateSpecs)
      );
    });
  }

  private hasTypeConversion(
    updateSpecs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>
  ): boolean {
    return updateSpecs.some(
      (spec) => spec instanceof TableUpdateFieldTypeSpec && spec.isTypeConversion()
    );
  }

  private buildCleanupSpecs(
    candidateTable: Table,
    updatedTable: Table,
    updates: ReadonlyArray<CrossTableFieldUpdate>
  ): Result<ISpecification<Table, ITableSpecVisitor> | undefined, DomainError> {
    const allSpecs: Array<ISpecification<Table, ITableSpecVisitor>> = [];
    const changedFieldQueue: Field[] = [];
    let workingTable = candidateTable;
    const applySpecs = (
      specs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>
    ): Result<void, DomainError> => {
      for (const spec of specs) {
        const mutated = spec.mutate(workingTable);
        if (mutated.isErr()) return err(mutated.error);
        workingTable = mutated.value;
        allSpecs.push(spec);
        if (spec instanceof TableUpdateFieldTypeSpec) {
          changedFieldQueue.push(spec.newField());
        }
      }
      return ok(undefined);
    };

    // A schema write can hide this table from subsequent reference queries until commit.
    // Apply all paths from the same source together before inferring dependent formulas.
    for (const update of updates) {
      const updateContext: FieldUpdateContext = {
        table: workingTable,
        foreignTables: [updatedTable],
      };
      for (const field of workingTable.getFields()) {
        if (!this.referencesUpdatedTable(field, updatedTable)) continue;
        if (!implementsOnTeableFieldUpdated(field)) continue;

        const result = field.onDependencyUpdated(
          update.updatedField,
          update.updateSpecs,
          updateContext
        );
        if (result.isErr()) return err(result.error);
        const applied = applySpecs(flattenAndSpecs(result.value));
        if (applied.isErr()) return err(applied.error);
      }
    }

    if (allSpecs.length === 0) return ok(undefined);
    const updateSpecs = updates.flatMap((update) => update.updateSpecs);
    const processedPairs = new Set<string>();
    for (let i = 0; i < changedFieldQueue.length; i++) {
      const triggerField = changedFieldQueue[i]!;
      const fields = workingTable.getFields();

      for (const field of fields) {
        if (!implementsOnTeableFieldUpdated(field)) continue;
        if (field.id().equals(triggerField.id())) continue;
        if (!this.isFieldDependentOn(field, triggerField.id())) continue;

        const pairKey = `${field.id().toString()}::${triggerField.id().toString()}`;
        if (processedPairs.has(pairKey)) continue;
        processedPairs.add(pairKey);

        const cascadeResult = field.onDependencyUpdated(
          triggerField,
          [...updateSpecs, ...allSpecs],
          {
            table: workingTable,
            foreignTables: [updatedTable],
          }
        );
        if (cascadeResult.isErr()) return err(cascadeResult.error);
        const applied = applySpecs(flattenAndSpecs(cascadeResult.value));
        if (applied.isErr()) return err(applied.error);
      }
    }

    return ok(composeAndSpecsOrUndefined(allSpecs));
  }

  private initialUpdates(
    input: FieldCrossTableUpdateSideEffectInput
  ): ReadonlyArray<CrossTableFieldUpdate> {
    const updates: CrossTableFieldUpdate[] = [input];
    // Self-link targets and their dependent formulas were rebuilt before this queue started.
    for (const spec of input.cascadedSpecs ?? []) {
      if (!(spec instanceof TableUpdateFieldTypeSpec)) continue;
      const field = spec.newField();
      if (
        spec.isTypeConversion() &&
        (field instanceof FormulaField ||
          ((field instanceof LookupField || field instanceof RollupField) &&
            field.foreignTableId().equals(input.table.id())))
      ) {
        updates.push({ table: input.table, updatedField: field, updateSpecs: [spec] });
      }
    }
    return updates;
  }

  private collectFollowUpUpdates(
    table: Table,
    specs: ReadonlyArray<ISpecification<Table, ITableSpecVisitor>>
  ): ReadonlyArray<CrossTableFieldUpdate> {
    const updates: CrossTableFieldUpdate[] = [];

    for (const spec of specs) {
      if (!(spec instanceof TableUpdateFieldTypeSpec)) {
        continue;
      }

      const updatedFieldResult = table.getField((field) => field.id().equals(spec.newField().id()));
      if (updatedFieldResult.isErr()) {
        continue;
      }

      updates.push({
        table,
        updatedField: updatedFieldResult.value,
        updateSpecs: [spec],
      });
    }

    return updates;
  }

  private buildPendingUpdateKey(update: CrossTableFieldUpdate): string {
    return [
      update.table.id().toString(),
      update.updatedField.id().toString(),
      ...update.updateSpecs.map((spec) => this.buildSpecKey(spec)),
    ].join('::');
  }

  private buildSpecKey(spec: ISpecification<Table, ITableSpecVisitor>): string {
    if (spec instanceof TableUpdateFieldTypeSpec) {
      // A formula can change result type more than once as different paths converge.
      const shape = spec.newField().accept(new FieldValueTypeVisitor());
      return [
        'TableUpdateFieldTypeSpec',
        spec.oldField().id().toString(),
        spec.oldField().type().toString(),
        spec.newField().type().toString(),
        shape.isOk() ? shape.value.cellValueType.toString() : '',
        shape.isOk() ? shape.value.isMultipleCellValue.toBoolean() : '',
        spec.isTypeConversion() ? 'conversion' : 'shape',
      ].join(':');
    }

    return spec.constructor.name;
  }

  private isFieldDependentOn(field: Field, dependencyFieldId: FieldId): boolean {
    if (field.dependencies().some((depId) => depId.equals(dependencyFieldId))) {
      return true;
    }

    if (field instanceof FormulaField) {
      const referencedFieldIds = field.expression().getReferencedFieldIds();
      if (referencedFieldIds.isOk()) {
        if (referencedFieldIds.value.some((depId) => depId.equals(dependencyFieldId))) {
          return true;
        }
      }
    }

    return false;
  }

  private referencesUpdatedTable(field: Field, updatedTable: Table): boolean {
    if (
      field instanceof LinkField ||
      field instanceof LookupField ||
      field instanceof RollupField ||
      field instanceof ConditionalLookupField ||
      field instanceof ConditionalRollupField
    ) {
      return field.foreignTableId().equals(updatedTable.id());
    }
    return false;
  }
}
