import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  collectFieldCreationSideEffects,
  type FieldOperationSideEffect,
} from '../application/services/FieldOperationSideEffectPluginSupport';
import type { IDomainContext } from '../domain/shared/DomainContext';
import { domainError, type DomainError } from '../domain/shared/DomainError';
import type { Field } from '../domain/table/fields/Field';
import { validateForeignTablesForFields } from '../domain/table/fields/ForeignTableRelatedField';
import { ConditionalLookupField } from '../domain/table/fields/types/ConditionalLookupField';
import { ConditionalRollupField } from '../domain/table/fields/types/ConditionalRollupField';
import { FormulaField } from '../domain/table/fields/types/FormulaField';
import { LinkField } from '../domain/table/fields/types/LinkField';
import { LookupField } from '../domain/table/fields/types/LookupField';
import { RollupField } from '../domain/table/fields/types/RollupField';
import { resolveFormulaFields } from '../domain/table/resolveFormulaFields';
import type { Table } from '../domain/table/Table';

export type ResolveCreateTablesFieldsInput = {
  readonly tablesForValidation: ReadonlyArray<Table>;
  readonly externalTables: ReadonlyArray<Table>;
  readonly domainContext?: IDomainContext;
};

export type ResolveCreateTablesFieldsResult = {
  readonly plannedSideEffectsByTable: ReadonlyMap<string, ReadonlyArray<FieldOperationSideEffect>>;
};

type ComputedFieldEntry = {
  readonly key: string;
  readonly tableId: string;
  readonly field: Field;
  readonly dependencies: ReadonlyArray<string>;
};

const fieldKey = (tableId: string, fieldId: string): string => `${tableId}:${fieldId}`;

const isComputedField = (field: Field): boolean =>
  field instanceof LookupField ||
  field instanceof RollupField ||
  field instanceof ConditionalLookupField ||
  field instanceof ConditionalRollupField ||
  field instanceof FormulaField;

const collectComputedDependencies = (tableId: string, field: Field): ReadonlyArray<string> => {
  const deps = new Set<string>();

  if (field instanceof LookupField) {
    const foreignTableId = field.foreignTableId().toString();
    deps.add(fieldKey(tableId, field.linkFieldId().toString()));
    deps.add(fieldKey(foreignTableId, field.lookupFieldId().toString()));
    for (const refId of field.lookupOptions().condition()?.referencedFieldIds() ?? []) {
      const refStr = refId.toString();
      deps.add(fieldKey(tableId, refStr));
      deps.add(fieldKey(foreignTableId, refStr));
    }
  } else if (field instanceof RollupField) {
    const foreignTableId = field.foreignTableId().toString();
    deps.add(fieldKey(tableId, field.linkFieldId().toString()));
    deps.add(fieldKey(foreignTableId, field.lookupFieldId().toString()));
    for (const refId of field.config().condition()?.referencedFieldIds() ?? []) {
      const refStr = refId.toString();
      deps.add(fieldKey(tableId, refStr));
      deps.add(fieldKey(foreignTableId, refStr));
    }
  } else if (field instanceof ConditionalLookupField) {
    const foreignTableId = field.foreignTableId().toString();
    deps.add(fieldKey(foreignTableId, field.lookupFieldId().toString()));
    for (const refId of field.conditionalLookupOptions().condition().referencedFieldIds()) {
      const refStr = refId.toString();
      deps.add(fieldKey(tableId, refStr));
      deps.add(fieldKey(foreignTableId, refStr));
    }
  } else if (field instanceof ConditionalRollupField) {
    const foreignTableId = field.foreignTableId().toString();
    deps.add(fieldKey(foreignTableId, field.lookupFieldId().toString()));
    for (const refId of field.config().condition().referencedFieldIds()) {
      const refStr = refId.toString();
      deps.add(fieldKey(tableId, refStr));
      deps.add(fieldKey(foreignTableId, refStr));
    }
  } else if (field instanceof FormulaField) {
    const refs = field.expression().getReferencedFieldIds();
    if (refs.isOk()) {
      for (const refId of refs.value) {
        deps.add(fieldKey(tableId, refId.toString()));
      }
    }
  }

  return [...deps];
};

/**
 * Resolves link side effects and multi-hop cross-table computed fields across a batch
 * of newly created tables inside a single CreateTablesCommand.
 *
 * Stage A: Validate all explicit LinkFields against known + new tables.
 * Stage B: Collect link creation side effects and apply symmetric link fields onto an
 *          isolated previewTableState map (without mutating builtTables) so inverse
 *          lookups/rollups on newly created tables can resolve against symmetric links.
 * Stage C: Resolve Lookup / Rollup / ConditionalLookup / ConditionalRollup / Formula
 *          fields in topological waves across tables, rejecting dependency cycles.
 * Stage D: Run full resolveFormulaFields on each resolved table to populate dependents.
 */
export const resolveCreateTablesFields = (
  input: ResolveCreateTablesFieldsInput
): Result<ResolveCreateTablesFieldsResult, DomainError> => {
  const { tablesForValidation, externalTables, domainContext } = input;

  const previewTableState = new Map<string, Table>();
  for (const table of externalTables) {
    previewTableState.set(table.id().toString(), table);
  }
  for (const table of tablesForValidation) {
    previewTableState.set(table.id().toString(), table);
  }

  // Stage A: Validate all explicit LinkFields first so foreign tables and primary fields exist.
  for (const table of tablesForValidation) {
    const linkFields = table.getFields().filter((field) => field instanceof LinkField);
    if (linkFields.length === 0) continue;
    const validationResult = validateForeignTablesForFields(linkFields, {
      hostTable: previewTableState.get(table.id().toString()) ?? table,
      foreignTables: [...previewTableState.values()],
    });
    if (validationResult.isErr()) return err(validationResult.error);
  }

  // Stage B: Plan link creation side effects and materialize symmetric links in previewTableState.
  const plannedSideEffectsByTable = new Map<string, ReadonlyArray<FieldOperationSideEffect>>();
  for (const table of tablesForValidation) {
    const tableId = table.id().toString();
    const hostTable = previewTableState.get(tableId) ?? table;
    const sideEffectsResult = collectFieldCreationSideEffects(
      hostTable,
      table.getFields(),
      [...previewTableState.values()],
      domainContext
    );
    if (sideEffectsResult.isErr()) return err(sideEffectsResult.error);

    plannedSideEffectsByTable.set(tableId, sideEffectsResult.value);

    for (const effect of sideEffectsResult.value) {
      const targetId = effect.foreignTable.id().toString();
      const currentTarget = previewTableState.get(targetId) ?? effect.foreignTable;
      const mutatedResult = effect.mutateSpec.mutate(currentTarget);
      if (mutatedResult.isErr()) return err(mutatedResult.error);
      previewTableState.set(targetId, mutatedResult.value);
    }
  }

  // Stage C: Collect all computed fields created in this batch and resolve them wave-by-wave.
  const computedEntries: ComputedFieldEntry[] = [];
  const unresolvedKeys = new Set<string>();
  for (const table of tablesForValidation) {
    const tableId = table.id().toString();
    for (const field of table.getFields()) {
      if (!isComputedField(field)) continue;
      const key = fieldKey(tableId, field.id().toString());
      unresolvedKeys.add(key);
      computedEntries.push({
        key,
        tableId,
        field,
        dependencies: collectComputedDependencies(tableId, field),
      });
    }
  }

  while (unresolvedKeys.size > 0) {
    const readyEntries = computedEntries.filter(
      (entry) =>
        unresolvedKeys.has(entry.key) &&
        entry.dependencies.every((depKey) => !unresolvedKeys.has(depKey))
    );

    if (readyEntries.length === 0) {
      // Preserve single-table formula cycle diagnostic when a formula cycle exists inside one table.
      const remainingByTable = new Map<string, Set<string>>();
      for (const entry of computedEntries) {
        if (!unresolvedKeys.has(entry.key) || !(entry.field instanceof FormulaField)) continue;
        let ids = remainingByTable.get(entry.tableId);
        if (!ids) {
          ids = new Set<string>();
          remainingByTable.set(entry.tableId, ids);
        }
        ids.add(entry.field.id().toString());
      }
      for (const [tableId, targetFieldIds] of remainingByTable) {
        const previewTable = previewTableState.get(tableId);
        if (!previewTable) continue;
        const probeResult = resolveFormulaFields(previewTable, { targetFieldIds });
        if (probeResult.isErr()) return err(probeResult.error);
      }

      const cycleFields = computedEntries
        .filter((entry) => unresolvedKeys.has(entry.key))
        .map((entry) => `${entry.tableId}.${entry.field.id().toString()}`);
      return err(
        domainError.validation({
          code: 'field.computed_dependency_cycle',
          message: `Computed field dependency cycle detected across tables: ${cycleFields.join(', ')}`,
          details: { cycleFields },
        })
      );
    }

    const readyForeignByTable = new Map<string, Field[]>();
    const readyFormulaIdsByTable = new Map<string, Set<string>>();

    for (const entry of readyEntries) {
      if (entry.field instanceof FormulaField) {
        let ids = readyFormulaIdsByTable.get(entry.tableId);
        if (!ids) {
          ids = new Set<string>();
          readyFormulaIdsByTable.set(entry.tableId, ids);
        }
        ids.add(entry.field.id().toString());
      } else {
        let list = readyForeignByTable.get(entry.tableId);
        if (!list) {
          list = [];
          readyForeignByTable.set(entry.tableId, list);
        }
        list.push(entry.field);
      }
    }

    const allForeignTables = [...previewTableState.values()];
    for (const [tableId, fields] of readyForeignByTable) {
      const hostTable = previewTableState.get(tableId);
      if (!hostTable) {
        return err(domainError.invariant({ message: `Host table ${tableId} missing in state` }));
      }
      const validationResult = validateForeignTablesForFields(fields, {
        hostTable,
        foreignTables: allForeignTables,
      });
      if (validationResult.isErr()) return err(validationResult.error);
    }

    for (const [tableId, targetFieldIds] of readyFormulaIdsByTable) {
      const hostTable = previewTableState.get(tableId);
      if (!hostTable) {
        return err(domainError.invariant({ message: `Host table ${tableId} missing in state` }));
      }
      const resolveResult = resolveFormulaFields(hostTable, { targetFieldIds });
      if (resolveResult.isErr()) return err(resolveResult.error);
    }

    for (const entry of readyEntries) {
      unresolvedKeys.delete(entry.key);
    }
  }

  // Stage D: Full formula pass across each table to finalize all field dependents and validate all formulas.
  for (const table of tablesForValidation) {
    const previewTable = previewTableState.get(table.id().toString()) ?? table;
    const finalResult = resolveFormulaFields(previewTable);
    if (finalResult.isErr()) return err(finalResult.error);
  }

  return ok({ plannedSideEffectsByTable });
};
