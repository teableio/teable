import { getTableComputedDownstreamHint } from '@teable/v2-adapter-db-postgres-shared';
import {
  createTeableSpanAttributes,
  domainError,
  FieldId,
  TableId,
  TeableSpanAttributes,
} from '@teable/v2-core';
import type {
  BaseId,
  ConditionalLookupField,
  ConditionalRollupField,
  DomainError,
  FormulaField,
  IExecutionContext,
  RecordId,
  Table,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import { extractConditionFieldIds } from '@teable/v2-field-dependency-core';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../di/tokens';
import type { ComputedActivityFieldError } from './activity/IComputedActivityProjector';
import type {
  FieldDependencyEdge,
  FieldDependencyGraph,
  FieldMeta,
  TableProvisionStatesForDependencyGraph,
} from './FieldDependencyGraph';
import { pushAll } from './pushAll';

export type UpdateContext = {
  table: Table;
  changedFieldIds: ReadonlyArray<FieldId>;
  changedRecordIds: ReadonlyArray<RecordId>;
  changeType: 'insert' | 'update' | 'delete';
  impact?: UpdateImpactHint;
  cyclePolicy?: ComputedUpdateCyclePolicy;
};

export type ComputedUpdatePlannerOptions = {
  tableProvisionStates?: TableProvisionStatesForDependencyGraph;
  scopedPendingTableIds?: ReadonlyArray<TableId>;
  /**
   * Schema-update cascades may seed a computed field because they first try to
   * self-backfill it. Keep those fields in the plan so the cascade can still
   * backfill them later when the early self-backfill path skipped them.
   */
  includeComputedSeedFields?: boolean;
  /**
   * Include context-free formulas (no field dependencies, e.g. TODAY()/NOW()) on the seed table.
   * Record mutations keep this enabled so stored reads stay consistent; targeted periodic/manual
   * field refreshes disable it so refreshing one volatile field never pulls in unrelated formulas.
   * @default true
   */
  includeContextFreeFormulas?: boolean;
};

export type ComputedSeedGroup = {
  tableId: TableId;
  recordIds: ReadonlyArray<RecordId>;
};

export type ComputedBeforeImageRecord = {
  recordId: RecordId;
  /**
   * Partial or full row snapshot keyed by physical DB column name.
   * For UPDATE, changed columns are sufficient because execution overlays
   * the snapshot on the current source row.
   * For DELETE, callers should provide the source-side columns needed to
   * reconstruct the old conditional match because no live source row remains
   * to supply unchanged values.
   */
  fieldValuesByDbName: Readonly<Record<string, unknown>>;
  /** Earlier merged writes may have exposed another set of conditional matches. */
  incompleteConditionalHistory?: true;
};

export type ComputedBeforeImageRequirements = {
  needsBeforeImage: boolean;
  requiredFieldIds: ReadonlyArray<FieldId>;
};

export type PlanStageContext = {
  baseId: BaseId;
  seedTableId: TableId;
  seedRecordIds: ReadonlyArray<RecordId>;
  extraSeedRecords: ReadonlyArray<ComputedSeedGroup>;
  /** Parent links whose complete pre-delete membership was collected into extra seeds. */
  capturedDeleteLinkFieldIds?: ReadonlyArray<string>;
  beforeImageRecords?: ReadonlyArray<ComputedBeforeImageRecord>;
  changedFieldIds: ReadonlyArray<FieldId>;
  changeType: 'insert' | 'update' | 'delete';
  impact?: UpdateImpactHint;
  table?: Table;
  cyclePolicy?: ComputedUpdateCyclePolicy;
};

export type UpdateImpactHint = {
  valueFieldIds: ReadonlyArray<FieldId>;
  linkFieldIds: ReadonlyArray<FieldId>;
};

export type UpdateStep = {
  tableId: TableId;
  fieldIds: ReadonlyArray<FieldId>;
  level: number;
};

/**
 * A batch of same-table steps that can be executed together using CTE.
 * All steps in a batch are in the same table and only have same_record dependencies.
 */
export type SameTableBatch = {
  tableId: TableId;
  /** Steps ordered by level (dependency order) */
  steps: ReadonlyArray<UpdateStep>;
  /** The minimum level in this batch */
  minLevel: number;
  /** The maximum level in this batch */
  maxLevel: number;
};

export type DirtyPropagationMode = 'linkTraversal' | 'allTargetRecords' | 'conditionalFiltered';

export const allTargetRecordsReasonValues = [
  'conditional_filter_field_changed',
  'conditional_filter_field_recomputed',
  'conditional_missing_filter',
  'conditional_delete',
  'conditional_filter_fields_not_in_source',
  'filtered_lookup_delete_requires_source_record',
  'symmetric_no_seed_records',
  'conditional_runtime_invalid_filter',
  'conditional_runtime_empty_filter',
  'conditional_runtime_invalid_condition_spec',
  'conditional_runtime_missing_condition_spec',
] as const;

export type AllTargetRecordsReason = (typeof allTargetRecordsReasonValues)[number];

const allTargetRecordsReasonSet = new Set<string>(allTargetRecordsReasonValues);

export const isAllTargetRecordsReason = (value: string): value is AllTargetRecordsReason =>
  allTargetRecordsReasonSet.has(value);

export type ComputedUpdateCyclePolicy = 'error' | 'skip';

/**
 * Filter condition for conditionalFiltered propagation mode.
 * Used to precisely identify which target records need to be marked as dirty.
 */
export type ConditionalFilterCondition = {
  foreignTableId: TableId;
  /** Original filter DTO from the conditional field options */
  filterDto: unknown;
  /**
   * When true, dirty propagation must consider both the current source row and
   * the seed-stage before-image row to catch records leaving the condition.
   */
  includeBeforeImage?: boolean;
};

export type ComputedDependencyEdge = {
  fromFieldId: FieldId;
  toFieldId: FieldId;
  /** Complete source provenance for a deduplicated path. Missing on legacy
   * payloads: fromFieldId alone cannot prove which changes trigger the path. */
  propagationSourceFieldIds?: ReadonlyArray<FieldId>;
  /** The planner saw a leaf same-table conditional lookup in the unsplit field graph. */
  terminalSelfLookup?: true;
  /**
   * Target computed fields covered by this propagation edge. Planner-level deduplication
   * may collapse multiple target fields that share the same dirty-propagation path.
   */
  propagationTargetFieldIds?: ReadonlyArray<FieldId>;
  fromTableId: TableId;
  toTableId: TableId;
  linkFieldId?: FieldId;
  propagationMode?: DirtyPropagationMode;
  /**
   * Planner-side reasons for using allTargetRecords. Equivalent edges may be merged,
   * so more than one reason can be attached to the same propagation path.
   */
  allTargetRecordsReasons?: ReadonlyArray<AllTargetRecordsReason>;
  /** Filter condition for conditionalFiltered mode */
  filterCondition?: ConditionalFilterCondition;
  /** Keep the broad edge executable until every computed source has settled. */
  pendingMatch?: {
    filterDto: unknown;
    inputFieldIds: readonly string[];
    seedChange?: 'insert' | 'update' | 'filter';
    matchedRecordIds?: readonly string[];
  };
  /**
   * When set, this edge's dirty scan is restricted to these source record ids.
   * Empty array skips the edge. Absent means unrestricted (other edges in the
   * same call may still be table-filtered via propagate options).
   */
  restrictDirtySourceRecordIds?: ReadonlyArray<string>;
  order: number;
};

export type ComputedUpdateCycleInfo = {
  readonly mode: 'skip';
  readonly unsortedFieldIds: ReadonlyArray<string>;
  readonly cycle: ReadonlyArray<string> | null;
  readonly sampleFields: ReadonlyArray<string>;
  readonly message: string;
};

export type ComputedUpdatePlan = {
  baseId: BaseId;
  seedTableId: TableId;
  seedRecordIds: ReadonlyArray<RecordId>;
  extraSeedRecords: ReadonlyArray<ComputedSeedGroup>;
  beforeImageRecords?: ReadonlyArray<ComputedBeforeImageRecord>;
  steps: ReadonlyArray<UpdateStep>;
  edges: ReadonlyArray<ComputedDependencyEdge>;
  estimatedComplexity: number;
  changeType: UpdateContext['changeType'];
  /**
   * User-mutated field ids that started this plan. Schema-wide; leftover
   * slices keep the original mutation, not every formula input.
   */
  changedFieldIds?: ReadonlyArray<FieldId>;
  /** Original update inputs for a lock-miss replan, before expanding dependent fields. */
  updateImpact?: UpdateImpactHint;

  cyclePolicy?: ComputedUpdateCyclePolicy;
  /**
   * Same-table batches that can be executed using CTE optimization.
   * Batches are derived from steps by identifying consecutive same-table steps
   * that only have same_record dependencies between them.
   */
  sameTableBatches: ReadonlyArray<SameTableBatch>;
  cycleInfo?: ComputedUpdateCycleInfo;
  /**
   * Table IDs where ALL records should be seeded as dirty.
   * Used to avoid storing/loading individual record IDs when the full table is dirty.
   */
  seedAllTableIds?: ReadonlyArray<TableId>;
  /**
   * Whole-table seeding resume cursors (last seeded __id per table id). O(1)
   * durable state replacing per-row exclusion ledgers for full-table sources;
   * cursors only advance once the seeded slice's propagation completed.
   */
  seedAllCursors?: Readonly<Record<string, string>>;
  /**
   * Stage-ledger scope: the continuation chain's root task id. Keys the durable
   * exclusion ledger + frontier queue in computed_update_stage_ledger. Chains
   * are serial, so the scope has one writer; parallel chunk-split tasks of the
   * same run get distinct scopes.
   */
  ledgerScopeId?: string;
  /** Exact floor partition whose cursors/exclusions are already committed. */
  partialStageBudget?: { maxSteps: number; maxFields: number; maxEdges: number };
  /** Terminal fields stay excluded while a partial stage drains its original partition. */
  terminalFieldErrors?: ReadonlyArray<ComputedActivityFieldError>;
};

const emptyComputedUpdatePlan = (
  context: PlanStageContext,
  beforeImageRecords: ReadonlyArray<ComputedBeforeImageRecord>
): ComputedUpdatePlan => ({
  baseId: context.baseId,
  seedTableId: context.seedTableId,
  seedRecordIds: context.seedRecordIds,
  extraSeedRecords: context.extraSeedRecords,
  beforeImageRecords,
  steps: [],
  edges: [],
  estimatedComplexity: 0,
  changeType: context.changeType,
  cyclePolicy: context.cyclePolicy,
  sameTableBatches: [],
  ...(context.changedFieldIds.length ? { changedFieldIds: context.changedFieldIds } : {}),
});

const withPlannerTraceSpan = async <T>(
  executionContext: IExecutionContext | undefined,
  operation: string,
  extraAttributes: Record<string, string | number | boolean>,
  work: () => T | PromiseLike<T>
): Promise<T> => {
  const tracer = executionContext?.tracer;
  const span = tracer?.startSpan(
    `teable.ComputedUpdatePlanner.${operation}`,
    createTeableSpanAttributes('service', `ComputedUpdatePlanner.${operation}`, {
      [TeableSpanAttributes.HANDLER]: 'ComputedUpdatePlanner',
      ...extraAttributes,
    })
  );

  if (!span || !tracer) {
    return await work();
  }

  return tracer.withSpan(span, async () => {
    try {
      return await work();
    } catch (error) {
      span.recordError(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      span.end();
    }
  });
};

type UpdateImpact = {
  includesLinkRelation: boolean;
  includesValueChange: boolean;
  valueSeedFieldIds: ReadonlyArray<FieldId>;
  linkSeedFieldIds: ReadonlyArray<FieldId>;
};

type UpdateImpactContext = Pick<UpdateContext, 'changedFieldIds' | 'changeType' | 'impact'>;

/**
 * Build an ordered update plan for computed fields (formula/lookup/rollup/link).
 *
 * Example
 * ```typescript
 * const plan = await planner.plan({
 *   table,
 *   changedFieldIds: [nameFieldId],
 *   changedRecordIds: [recordId],
 *   changeType: 'update',
 * });
 * // plan.steps are ordered by dependency level
 * ```
 */
@injectable()
export class ComputedUpdatePlanner {
  constructor(
    @inject(v2RecordRepositoryPostgresTokens.computedDependencyGraph)
    private readonly graph: FieldDependencyGraph
  ) {}

  async plan(
    context: UpdateContext,
    executionContext?: IExecutionContext,
    options: ComputedUpdatePlannerOptions = {}
  ): Promise<Result<ComputedUpdatePlan, DomainError>> {
    return this.planStage(
      {
        baseId: context.table.baseId(),
        seedTableId: context.table.id(),
        seedRecordIds: context.changedRecordIds,
        extraSeedRecords: [],
        beforeImageRecords: [],
        changedFieldIds: context.changedFieldIds,
        changeType: context.changeType,
        impact: context.impact,
        table: context.table,
        cyclePolicy: context.cyclePolicy,
      },
      executionContext,
      options
    );
  }

  async resolveBeforeImageRequirements(
    context: Pick<
      PlanStageContext,
      'baseId' | 'seedTableId' | 'changedFieldIds' | 'changeType' | 'impact'
    >,
    executionContext?: IExecutionContext,
    options: ComputedUpdatePlannerOptions = {}
  ): Promise<Result<ComputedBeforeImageRequirements, DomainError>> {
    return safeTry<ComputedBeforeImageRequirements, DomainError>(
      async function* (this: ComputedUpdatePlanner) {
        const impactSeedFieldIds = collectImpactSeedFieldIds(
          context.changedFieldIds,
          context.impact
        );

        if (context.changeType === 'insert' || impactSeedFieldIds.length === 0) {
          return ok({
            needsBeforeImage: false,
            requiredFieldIds: [],
          });
        }

        const graphData = yield* await this.graph.load(context.baseId, executionContext, {
          requiredFieldIds: impactSeedFieldIds,
          tableProvisionStates: options.tableProvisionStates ?? ['ready'],
          scopedPendingTableIds: options.scopedPendingTableIds,
        });
        const { fieldsById, edges } = graphData;

        const impactResult = resolveUpdateImpact(fieldsById, {
          changedFieldIds: impactSeedFieldIds,
          changeType: context.changeType,
          impact: context.impact,
        });
        if (impactResult.isErr()) return err(impactResult.error);
        const impact = impactResult.value;

        return ok(
          collectConditionalBeforeImageRequirements({
            edges: collectRelevantEdgesForImpact(edges, impact),
            fieldsById,
            seedTableId: context.seedTableId,
            changedFieldIds: impactSeedFieldIds,
            changeType: context.changeType,
          })
        );
      }.bind(this)
    );
  }

  async planStage(
    context: PlanStageContext,
    executionContext?: IExecutionContext,
    options: ComputedUpdatePlannerOptions = {}
  ): Promise<Result<ComputedUpdatePlan, DomainError>> {
    return withPlannerTraceSpan(
      executionContext,
      'planStage',
      {
        'teable.base_id': context.baseId.toString(),
        [TeableSpanAttributes.TABLE_ID]: context.seedTableId.toString(),
        'teable.computed.change_type': context.changeType,
        'teable.computed.seed_record_count': context.seedRecordIds.length,
        'teable.computed.changed_field_count': context.changedFieldIds.length,
      },
      () =>
        safeTry<ComputedUpdatePlan, DomainError>(
          async function* (this: ComputedUpdatePlanner) {
            const beforeImageRecords = context.beforeImageRecords ?? [];

            // For INSERT, we need initial values for all stored computed fields, including those
            // that depend on "unprovided" (implicitly null) inputs, or have no dependencies at all.
            // Seed planning with all table fields so the incremental graph can include every computed field.
            const impactSeedFieldIds = collectImpactSeedFieldIds(
              context.changedFieldIds,
              context.impact
            );
            const planningSeedFieldIds =
              context.changeType === 'insert' && context.table
                ? context.table.getFields().map((field) => field.id())
                : impactSeedFieldIds;

            const hasComputedTargets = yield* await this.hasComputedTargets(
              context,
              executionContext,
              options
            );
            if (!hasComputedTargets) {
              return ok(emptyComputedUpdatePlan(context, beforeImageRecords));
            }

            const graphData = yield* await this.graph.load(context.baseId, executionContext, {
              requiredFieldIds: planningSeedFieldIds,
              tableProvisionStates: options.tableProvisionStates ?? ['ready'],
              scopedPendingTableIds: options.scopedPendingTableIds,
            });
            const { fieldsById, edges } = graphData;

            const impactResult = resolveUpdateImpact(fieldsById, {
              changedFieldIds:
                context.changeType === 'insert' && context.table
                  ? planningSeedFieldIds
                  : impactSeedFieldIds,
              changeType: context.changeType,
              impact: context.impact,
            });
            if (impactResult.isErr()) return err(impactResult.error);
            const impact = impactResult.value;

            const valueSeedFieldIds = new Map<string, FieldId>();
            for (const fieldId of impact.valueSeedFieldIds) {
              valueSeedFieldIds.set(fieldId.toString(), fieldId);
            }

            // For DELETE operations, collect source fields that are depended on by
            // conditionalLookup/conditionalRollup fields in other tables.
            // These fields need to be seeds so the conditional fields get recalculated.
            if (context.changeType === 'delete') {
              for (const edge of edges) {
                // Only cross_record edges from the seed table
                if (edge.kind !== 'cross_record') continue;
                if (!edge.fromTableId.equals(context.seedTableId)) continue;

                // Only conditional field semantics (no linkFieldId)
                if (
                  edge.semantic !== 'conditional_rollup_source' &&
                  edge.semantic !== 'conditional_lookup_source'
                ) {
                  continue;
                }

                // Add the source field as a value seed
                const fromFieldIdStr = edge.fromFieldId.toString();
                if (!valueSeedFieldIds.has(fromFieldIdStr)) {
                  valueSeedFieldIds.set(fromFieldIdStr, edge.fromFieldId);
                }
              }
            }

            const linkSeedFieldIds = new Map<string, FieldId>();
            for (const fieldId of impact.linkSeedFieldIds) {
              linkSeedFieldIds.set(fieldId.toString(), fieldId);
            }

            // Link relation changes should also refresh symmetric link fields and their dependents.
            const symmetricLinkEdges: Array<{
              fromFieldId: FieldId;
              toFieldId: FieldId;
              fromTableId: TableId;
              toTableId: TableId;
            }> = [];

            if (impact.includesLinkRelation) {
              for (const linkFieldId of impact.linkSeedFieldIds) {
                const meta = fieldsById.get(linkFieldId.toString());
                if (!meta || meta.type !== 'link') continue;

                const symmetricFieldId = meta.options?.symmetricFieldId;
                const foreignTableId = meta.options?.foreignTableId;
                if (!symmetricFieldId || !foreignTableId) continue;

                const symmetricFieldResult = FieldId.create(symmetricFieldId);
                if (symmetricFieldResult.isErr()) return err(symmetricFieldResult.error);
                const foreignTableResult = TableId.create(foreignTableId);
                if (foreignTableResult.isErr()) return err(foreignTableResult.error);

                const symmetricKey = symmetricFieldResult.value.toString();

                // For cross-base links, the symmetric field is in a different base
                // and won't be loaded in fieldsById (which only loads current base fields).
                // Create a FieldMeta for it so it can be included in update steps.
                if (!fieldsById.has(symmetricKey)) {
                  // Build symmetric field's options by mirroring the original link field
                  const symmetricOptions = {
                    foreignTableId: meta.tableId.toString(),
                    lookupFieldId: meta.options?.lookupFieldId ?? '',
                    symmetricFieldId: meta.id.toString(),
                    // Keep the same junction table info (symmetric link uses the same junction)
                    fkHostTableName: meta.options?.fkHostTableName,
                    ...(meta.options?.foreignKeyName
                      ? { selfKeyName: meta.options.foreignKeyName }
                      : {}),
                    ...(meta.options?.selfKeyName
                      ? { foreignKeyName: meta.options.selfKeyName }
                      : {}),
                    // Reverse the relationship
                    relationship: reverseRelationship(meta.options?.relationship),
                  };

                  fieldsById.set(symmetricKey, {
                    id: symmetricFieldResult.value,
                    tableId: foreignTableResult.value,
                    type: 'link',
                    isComputed: true,
                    options: symmetricOptions,
                    lookupOptions: null,
                    conditionalOptions: null,
                  });
                }

                symmetricLinkEdges.push({
                  fromFieldId: meta.id,
                  toFieldId: symmetricFieldResult.value,
                  fromTableId: meta.tableId,
                  toTableId: foreignTableResult.value,
                });
              }
            }

            const affectedFieldIds = new Set<string>();

            // For INSERT, include seeds as fallback (even if reference graph is incomplete).
            // For UPDATE/DELETE and follow-up stages, exclude seeds that aren't also dependents.
            const includeSeedsAlways = context.changeType === 'insert';

            if (impact.includesValueChange && valueSeedFieldIds.size > 0) {
              const valueEdges = edges.filter(isEdgeRelevantForValue);
              for (const fieldId of collectDirectAffectedFieldIds(
                valueEdges,
                [...valueSeedFieldIds.values()],
                includeSeedsAlways
              )) {
                affectedFieldIds.add(fieldId);
              }
            }
            if (impact.includesLinkRelation && linkSeedFieldIds.size > 0) {
              const linkEdges = edges.filter(isEdgeRelevantForLink);
              const linkRelationSeedIds: FieldId[] = [];
              for (const fieldId of linkSeedFieldIds.values()) {
                affectedFieldIds.add(fieldId.toString());
                linkRelationSeedIds.push(fieldId);
              }

              const linkRelationValueSeeds: FieldId[] = [...linkRelationSeedIds];
              for (const fieldId of collectDirectAffectedFieldIds(
                linkEdges,
                linkRelationSeedIds,
                includeSeedsAlways
              )) {
                affectedFieldIds.add(fieldId);
                const meta = fieldsById.get(fieldId);
                if (meta) {
                  linkRelationValueSeeds.push(meta.id);
                }
              }

              // Add symmetric link fields and traverse from them to find dependent lookups
              const symmetricFieldIds: FieldId[] = [];
              for (const edge of symmetricLinkEdges) {
                affectedFieldIds.add(edge.toFieldId.toString());
                symmetricFieldIds.push(edge.toFieldId);
                linkRelationValueSeeds.push(edge.toFieldId);
              }

              // Traverse from symmetric link fields to find lookups that depend on them
              // e.g., when setting Parent.Children link, Child.Parent (symmetric) gets updated,
              // and Child.ParentName (lookup via Child.Parent) should also be updated
              if (symmetricFieldIds.length > 0) {
                for (const fieldId of collectDirectAffectedFieldIds(
                  linkEdges,
                  symmetricFieldIds,
                  includeSeedsAlways
                )) {
                  affectedFieldIds.add(fieldId);
                  const meta = fieldsById.get(fieldId);
                  if (meta) {
                    linkRelationValueSeeds.push(meta.id);
                  }
                }
              }

              // Link relation changes can cascade into value-dependent fields (formula/lookup/rollup/etc).
              const valueEdges = edges.filter(isEdgeRelevantForValue);
              for (const fieldId of collectDirectAffectedFieldIds(
                valueEdges,
                linkRelationValueSeeds,
                includeSeedsAlways
              )) {
                affectedFieldIds.add(fieldId);
              }
            }

            // INSERT: conditional fields (conditionalRollup/conditionalLookup) depend only on
            // foreign-table changes and can be "invisible" to same-record dependency scanning.
            // Ensure they're computed for newly inserted records so stored reads are correct.
            if (context.changeType === 'insert' && context.table) {
              for (const field of context.table.getFields()) {
                const fieldType = field.type().toString();
                if (fieldType !== 'conditionalRollup' && fieldType !== 'conditionalLookup')
                  continue;

                const fieldId = field.id().toString();
                if (!fieldsById.has(fieldId)) {
                  const config =
                    fieldType === 'conditionalRollup'
                      ? (field as ConditionalRollupField).configDto()
                      : (field as ConditionalLookupField).conditionalLookupOptionsDto();
                  const filter = config.condition?.filter ?? null;
                  const conditionalOptions = {
                    foreignTableId: config.foreignTableId,
                    lookupFieldId: config.lookupFieldId,
                    conditionFieldIds: extractConditionFieldIds(
                      filter,
                      config.condition?.sort?.fieldId
                    ),
                    filterDto: filter,
                  };

                  fieldsById.set(fieldId, {
                    id: field.id(),
                    tableId: context.seedTableId,
                    type: fieldType,
                    isComputed: field.computed().toBoolean(),
                    options: null,
                    lookupOptions: null,
                    conditionalOptions,
                  });
                }

                affectedFieldIds.add(fieldId);
              }
            }

            // Include context-free formulas (no field dependencies) so stored reads stay consistent.
            if (
              options.includeContextFreeFormulas !== false &&
              context.changeType !== 'delete' &&
              context.table
            ) {
              for (const field of context.table.getFields()) {
                if (field.type().toString() !== 'formula') continue;
                const formulaField = field as FormulaField;
                if (formulaField.dependencies().length > 0) continue;
                const refsResult = formulaField.expression().getReferencedFieldIds();
                if (refsResult.isOk() && refsResult.value.length > 0) continue;
                if (refsResult.isErr()) continue;
                const fieldId = field.id().toString();
                // Add to affectedFieldIds AND ensure fieldsById has metadata for this field
                // (for UPDATE operations, the formula may not have been loaded since it wasn't in changedFieldIds)
                if (!fieldsById.has(fieldId)) {
                  fieldsById.set(fieldId, {
                    id: field.id(),
                    tableId: context.seedTableId,
                    type: 'formula',
                    isComputed: true,
                    options: null,
                    lookupOptions: null,
                    conditionalOptions: null,
                  });
                }
                affectedFieldIds.add(fieldId);
              }
            }

            // Fallback for incomplete dependency graph: schema conversions may temporarily
            // leave reference rows unavailable. Walk same-table formula expressions so
            // formula chains still cascade in dependency order.
            const fallbackFormulaEdges: FieldDependencyEdge[] = [];
            if (context.changeType !== 'delete' && context.table) {
              const reachableFieldIdSet = new Set<string>([
                ...valueSeedFieldIds.keys(),
                ...linkSeedFieldIds.keys(),
              ]);
              let changed = true;

              while (changed) {
                changed = false;
                for (const field of context.table.getFields()) {
                  if (field.type().toString() !== 'formula') continue;
                  const fieldId = field.id().toString();
                  if (reachableFieldIdSet.has(fieldId)) continue;

                  const formulaField = field as FormulaField;
                  const refsResult = formulaField.expression().getReferencedFieldIds();
                  if (refsResult.isErr() || refsResult.value.length === 0) continue;
                  const reachableReferenceIds = refsResult.value.filter((id) =>
                    reachableFieldIdSet.has(id.toString())
                  );
                  if (reachableReferenceIds.length === 0) continue;

                  if (!fieldsById.has(fieldId)) {
                    fieldsById.set(fieldId, {
                      id: field.id(),
                      tableId: context.seedTableId,
                      type: 'formula',
                      isComputed: true,
                      options: null,
                      lookupOptions: null,
                      conditionalOptions: null,
                    });
                  }
                  for (const referenceId of reachableReferenceIds) {
                    fallbackFormulaEdges.push({
                      fromFieldId: referenceId,
                      toFieldId: field.id(),
                      fromTableId: context.seedTableId,
                      toTableId: context.seedTableId,
                      kind: 'same_record',
                      semantic: 'formula_ref',
                    });
                  }
                  affectedFieldIds.add(fieldId);
                  reachableFieldIdSet.add(fieldId);
                  changed = true;
                }
              }
            }

            const includeValueEdges = impact.includesValueChange || impact.includesLinkRelation;
            const graphEdges =
              fallbackFormulaEdges.length > 0 ? [...edges, ...fallbackFormulaEdges] : edges;
            let relevantEdges = graphEdges.filter(
              (edge) =>
                (includeValueEdges && isEdgeRelevantForValue(edge)) ||
                (impact.includesLinkRelation && isEdgeRelevantForLink(edge))
            );
            let computedFieldIds = filterComputedFields(fieldsById, affectedFieldIds);
            if (options.includeComputedSeedFields) {
              for (const fieldId of impactSeedFieldIds) {
                const fieldKey = fieldId.toString();
                const meta = fieldsById.get(fieldKey);
                if (meta && isComputedFieldType(meta.type)) {
                  computedFieldIds.add(fieldKey);
                }
              }
            }
            let cycleInfo: ComputedUpdateCycleInfo | undefined;

            // For INSERT operations, filter out oneMany link fields in the seed table
            // that were NOT explicitly set. These fields have their FK in the foreign table
            // (not the current table), so a newly inserted record cannot have any FK pointing
            // to it yet. This avoids unnecessary null → null computed updates.
            // However, if the user explicitly sets the oneMany link value, we need to compute it.
            if (context.changeType === 'insert') {
              const explicitlyChangedFieldIds = new Set(
                context.changedFieldIds.map((id) => id.toString())
              );
              computedFieldIds = filterOneManyLinksOnInsert(
                fieldsById,
                computedFieldIds,
                context.seedTableId,
                explicitlyChangedFieldIds
              );
            }

            if (computedFieldIds.size === 0) {
              return ok(emptyComputedUpdatePlan(context, beforeImageRecords));
            }

            let { ordered, levels } = topoSort(relevantEdges, computedFieldIds);
            if (ordered.length !== computedFieldIds.size) {
              // Find which fields couldn't be sorted (potential cycle participants)
              const orderedSet = new Set(ordered);
              const unsortedFieldIds = [...computedFieldIds].filter((id) => !orderedSet.has(id));

              // Build adjacency list for unsorted fields to find cycles
              const unsortedSet = new Set(unsortedFieldIds);
              const adjacency = new Map<string, string[]>();
              for (const id of unsortedFieldIds) {
                adjacency.set(id, []);
              }
              for (const edge of relevantEdges) {
                const from = edge.fromFieldId.toString();
                const to = edge.toFieldId.toString();
                if (unsortedSet.has(from) && unsortedSet.has(to)) {
                  adjacency.get(from)!.push(to);
                }
              }

              // Find one cycle using DFS
              const findCycle = (): string[] | null => {
                const visited = new Set<string>();
                const inStack = new Set<string>();
                const parent = new Map<string, string>();

                const dfs = (node: string): string | null => {
                  visited.add(node);
                  inStack.add(node);
                  for (const neighbor of adjacency.get(node) ?? []) {
                    if (!visited.has(neighbor)) {
                      parent.set(neighbor, node);
                      const cycleEnd = dfs(neighbor);
                      if (cycleEnd) return cycleEnd;
                    } else if (inStack.has(neighbor)) {
                      // Found cycle, return the node where cycle starts
                      parent.set(neighbor, node);
                      return neighbor;
                    }
                  }
                  inStack.delete(node);
                  return null;
                };

                for (const node of unsortedFieldIds) {
                  if (!visited.has(node)) {
                    const cycleEnd = dfs(node);
                    if (cycleEnd) {
                      // Reconstruct cycle path
                      const cycle: string[] = [cycleEnd];
                      let current = parent.get(cycleEnd);
                      while (current && current !== cycleEnd) {
                        cycle.push(current);
                        current = parent.get(current);
                      }
                      cycle.push(cycleEnd);
                      return cycle.reverse();
                    }
                  }
                }
                return null;
              };

              const cycle = findCycle();
              const cycleInfoText = cycle
                ? cycle
                    .map((id) => {
                      const meta = fieldsById.get(id);
                      return meta ? `${id}(${meta.type})` : id;
                    })
                    .join(' -> ')
                : 'No direct cycle found (may be disconnected components)';

              // Sample some unsorted fields with details
              const sampleFields = unsortedFieldIds.slice(0, 5).map((id) => {
                const meta = fieldsById.get(id);
                if (!meta) return `${id}(not found)`;
                const symId = meta.options?.symmetricFieldId;
                return `${id}(${meta.type}${symId ? `, sym=${symId}` : ''})`;
              });

              const cycleFieldIds = findCycleParticipantFieldIds(relevantEdges, computedFieldIds);
              const skippedFieldIdSet =
                cycleFieldIds.size > 0 ? cycleFieldIds : new Set(unsortedFieldIds);
              const skippedFieldIds = [...skippedFieldIdSet];
              const message = `Computed field dependency cycle detected. Total unsorted: ${unsortedFieldIds.length}. Skipped cycle fields: ${skippedFieldIds.length}. Cycle: [${cycleInfoText}]. Sample fields: [${sampleFields.join(', ')}]`;
              const allowSkip = context.cyclePolicy === 'skip';
              if (!allowSkip) {
                return err(
                  domainError.conflict({
                    message,
                  })
                );
              }

              computedFieldIds = new Set(
                [...computedFieldIds].filter((id) => !skippedFieldIdSet.has(id))
              );
              relevantEdges = relevantEdges.filter(
                (edge) =>
                  computedFieldIds.has(edge.fromFieldId.toString()) &&
                  computedFieldIds.has(edge.toFieldId.toString())
              );
              ({ ordered, levels } = topoSort(relevantEdges, computedFieldIds));
              cycleInfo = {
                mode: 'skip',
                unsortedFieldIds,
                cycle: cycle ?? null,
                sampleFields,
                message,
              };

              if (computedFieldIds.size === 0) {
                return ok({
                  baseId: context.baseId,
                  seedTableId: context.seedTableId,
                  seedRecordIds: context.seedRecordIds,
                  extraSeedRecords: context.extraSeedRecords,
                  beforeImageRecords,
                  steps: [],
                  edges: [],
                  estimatedComplexity: 0,
                  changeType: context.changeType,
                  cyclePolicy: context.cyclePolicy,
                  sameTableBatches: [],
                  cycleInfo,
                  ...(context.changedFieldIds.length
                    ? { changedFieldIds: context.changedFieldIds }
                    : {}),
                });
              }
            }

            const propagationEdges = yield* buildPropagationEdges(
              relevantEdges,
              fieldsById,
              computedFieldIds,
              levels,
              symmetricLinkEdges,
              context.seedTableId,
              new Set(
                context.extraSeedRecords
                  .filter((group) => group.recordIds.length > 0)
                  .map((group) => group.tableId.toString())
              ),
              context.capturedDeleteLinkFieldIds?.length
                ? new Set(context.capturedDeleteLinkFieldIds)
                : undefined,
              impactSeedFieldIds,
              context.changeType,
              countSeedRecords(context.seedRecordIds, context.extraSeedRecords) > 0,
              beforeImageRecords,
              context.seedRecordIds
            );

            // Splitting can hide outgoing dependencies. Establish this property on the
            // original graph only, after equivalent propagation edges have been merged.
            if (context.changeType === 'update' && !cycleInfo) {
              markTerminalSelfLookups(propagationEdges, graphEdges, fieldsById);
            }

            const steps = yield* buildSteps(ordered, levels, fieldsById);

            // For delete operations, seed-table updates are usually unnecessary because
            // the deleted rows are gone. Keep those steps only when propagation must
            // refresh surviving records in the same table without traversing from the
            // deleted rows, such as same-table conditionalLookup / conditionalRollup.
            const keepSeedTableStepsOnDelete =
              context.changeType === 'delete' &&
              propagationEdges.some((edge) => refreshesSurvivors(edge, context.seedTableId));

            const filteredSteps =
              context.changeType === 'delete'
                ? !keepSeedTableStepsOnDelete
                  ? steps.filter((step) => !step.tableId.equals(context.seedTableId))
                  : (() => {
                      const seedFieldIdsToKeep = collectDeleteSeedTableRetainedFieldIds(
                        propagationEdges,
                        relevantEdges,
                        context.seedTableId
                      );
                      // A surviving row's recomputed key, value or rank can change
                      // another host's result even when the deleted row never matched.
                      // Deleted-row snapshots alone cannot bound that second hop.
                      for (const edge of propagationEdges) {
                        if (
                          !edge.restrictDirtySourceRecordIds ||
                          !edge.toTableId.equals(context.seedTableId) ||
                          !edge.fromTableId.equals(context.seedTableId) ||
                          !(edge.propagationSourceFieldIds ?? [edge.fromFieldId]).some((id) =>
                            seedFieldIdsToKeep.has(id.toString())
                          )
                        )
                          continue;
                        edge.propagationMode = 'allTargetRecords';
                        edge.allTargetRecordsReasons = ['conditional_delete'];
                        delete edge.filterCondition;
                        delete edge.restrictDirtySourceRecordIds;
                      }
                      return steps.flatMap((step) => {
                        if (!step.tableId.equals(context.seedTableId)) {
                          return [step];
                        }

                        const retainedFieldIds = step.fieldIds.filter((fieldId) =>
                          seedFieldIdsToKeep.has(fieldId.toString())
                        );
                        if (retainedFieldIds.length === 0) {
                          return [];
                        }

                        return [{ ...step, fieldIds: retainedFieldIds }];
                      });
                    })()
                : steps;

            // Build same-table batches for CTE optimization
            const sameTableBatches = buildSameTableBatches(filteredSteps, relevantEdges);

            const seedRecordCount = countSeedRecords(
              context.seedRecordIds,
              context.extraSeedRecords
            );
            const estimatedComplexity =
              filteredSteps.length + propagationEdges.length + seedRecordCount;

            return ok({
              baseId: context.baseId,
              seedTableId: context.seedTableId,
              seedRecordIds: context.seedRecordIds,
              extraSeedRecords: context.extraSeedRecords,
              beforeImageRecords,
              steps: filteredSteps,
              edges: propagationEdges,
              estimatedComplexity,
              changeType: context.changeType,
              cyclePolicy: context.cyclePolicy,
              sameTableBatches,
              cycleInfo,
              ...(context.changeType === 'update'
                ? {
                    updateImpact: {
                      valueFieldIds: impact.valueSeedFieldIds,
                      linkFieldIds: impact.linkSeedFieldIds,
                    },
                  }
                : {}),
              ...(context.changedFieldIds.length
                ? { changedFieldIds: context.changedFieldIds }
                : {}),
            });
          }.bind(this)
        )
    );
  }

  /**
   * Whether a plan-free seed would have any computed writes.
   * Write path: in-memory table + hydrate-time outbound-reference hint. No extra SQL.
   */
  hasWritableComputedWork(
    context: Pick<
      PlanStageContext,
      'baseId' | 'table' | 'changedFieldIds' | 'changeType' | 'impact'
    >
  ): boolean {
    const table = context.table;
    if (!table) {
      return true;
    }

    const hasSameTableComputed = tableHasComputedTargetFields(table);
    const hasOutboundReference = getTableComputedDownstreamHint(table) === true;

    if (context.changeType === 'insert') {
      return hasSameTableComputed || hasOutboundReference;
    }

    if ((context.impact?.linkFieldIds.length ?? 0) > 0) {
      return true;
    }

    const seedFieldIds = collectImpactSeedFieldIds(context.changedFieldIds, context.impact);
    if (seedFieldIds.length === 0) {
      return false;
    }

    const changed = new Set(seedFieldIds.map((id) => id.toString()));
    const sameTableDependent = table.getFields().some((field) => {
      const fieldType = field.type().toString();
      const isTarget =
        isComputedFieldType(fieldType) ||
        (field.computed().toBoolean() && !systemComputedFieldTypes.has(fieldType));
      if (!isTarget) {
        return false;
      }
      return field.dependencies().some((depId) => changed.has(depId.toString()));
    });
    if (sameTableDependent) {
      return true;
    }

    if (hasSameTableComputed) {
      return true;
    }
    return hasOutboundReference;
  }

  private async hasComputedTargets(
    context: Pick<PlanStageContext, 'baseId' | 'table'>,
    executionContext: IExecutionContext | undefined,
    options: ComputedUpdatePlannerOptions
  ): Promise<Result<boolean, DomainError>> {
    if (context.table && tableHasComputedTargetFields(context.table)) {
      return ok(true);
    }

    const graph = this.graph as FieldDependencyGraph & {
      hasComputedTargets?: FieldDependencyGraph['hasComputedTargets'];
    };
    if (typeof graph.hasComputedTargets !== 'function') {
      return ok(true);
    }

    return graph.hasComputedTargets(context.baseId, executionContext, {
      tableProvisionStates: options.tableProvisionStates ?? ['ready'],
      scopedPendingTableIds: options.scopedPendingTableIds,
    });
  }
}

const tableHasComputedTargetFields = (table: Table): boolean =>
  table.getFields().some((field) => {
    const fieldType = field.type().toString();
    if (isComputedFieldType(fieldType)) {
      return true;
    }

    return field.computed().toBoolean() && !systemComputedFieldTypes.has(fieldType);
  });

const markTerminalSelfLookups = (
  propagationEdges: ReadonlyArray<ComputedDependencyEdge>,
  graphEdges: ReadonlyArray<FieldDependencyEdge>,
  fieldsById: ReadonlyMap<string, FieldMeta>
): void => {
  let sources: Set<string> | undefined;
  for (const edge of propagationEdges) {
    if (
      edge.propagationMode !== 'allTargetRecords' ||
      !edge.fromTableId.equals(edge.toTableId) ||
      edge.allTargetRecordsReasons?.length !== 1 ||
      edge.allTargetRecordsReasons[0] !== 'conditional_filter_field_recomputed' ||
      edge.propagationTargetFieldIds?.length !== 1
    ) {
      continue;
    }

    const target = edge.toFieldId.toString();
    const field = fieldsById.get(target);
    const options = field?.conditionalOptions;
    if (
      field?.type !== 'conditionalLookup' ||
      options?.foreignTableId !== edge.toTableId.toString() ||
      options.lookupFieldId === target ||
      options.conditionFieldIds.includes(target)
    ) {
      continue;
    }

    if (!sources) {
      sources = new Set<string>();
      for (const dependency of graphEdges) sources.add(dependency.fromFieldId.toString());
    }
    if (!sources.has(target)) {
      edge.terminalSelfLookup = true;
    }
  }
};

const collectImpactSeedFieldIds = (
  changedFieldIds: ReadonlyArray<FieldId>,
  impact?: UpdateImpactHint
): ReadonlyArray<FieldId> => {
  if (!impact) return changedFieldIds;

  const fieldIds = new Map<string, FieldId>();
  for (const fieldId of changedFieldIds) {
    fieldIds.set(fieldId.toString(), fieldId);
  }
  for (const fieldId of impact.valueFieldIds) {
    fieldIds.set(fieldId.toString(), fieldId);
  }
  for (const fieldId of impact.linkFieldIds) {
    fieldIds.set(fieldId.toString(), fieldId);
  }

  return [...fieldIds.values()];
};

const resolveUpdateImpact = (
  fieldsById: Map<string, FieldMeta>,
  context: UpdateImpactContext
): Result<UpdateImpact, DomainError> => {
  if (context.impact) {
    const valueSeedFieldIds = context.impact.valueFieldIds;
    const linkSeedFieldIds = context.impact.linkFieldIds;
    return ok({
      includesLinkRelation: linkSeedFieldIds.length > 0 || context.changeType === 'delete',
      includesValueChange: valueSeedFieldIds.length > 0 || context.changeType === 'delete',
      valueSeedFieldIds,
      linkSeedFieldIds,
    });
  }

  // Split change impact into value changes vs link-relation changes.
  const valueSeedFieldIds: FieldId[] = [];
  const linkSeedFieldIds: FieldId[] = [];
  let includesValueChange = false;
  let includesLinkRelation = false;

  for (const fieldId of context.changedFieldIds) {
    const meta = fieldsById.get(fieldId.toString());
    if (!meta) {
      includesValueChange = true;
      valueSeedFieldIds.push(fieldId);
      continue;
    }
    if (meta.type === 'link') {
      // Note: oneMany link fields are NOT filtered here. They are filtered later in
      // filterOneManyLinksOnInsert which has access to explicitly changed field IDs
      // and can properly distinguish between user-set links vs implicit null links.
      includesLinkRelation = true;
      linkSeedFieldIds.push(meta.id);
      continue;
    }
    includesValueChange = true;
    valueSeedFieldIds.push(fieldId);
  }

  if (context.changeType === 'delete') {
    includesValueChange = true;
    includesLinkRelation = includesLinkRelation || linkSeedFieldIds.length > 0;
  }

  return ok({
    includesLinkRelation,
    includesValueChange,
    valueSeedFieldIds,
    linkSeedFieldIds,
  });
};

/**
 * Value changes propagate through all edges except lookup_link dependencies.
 * lookup_link represents link-relation dependencies, which should only update
 * when the relation changes (not when link titles change).
 */
const isEdgeRelevantForValue = (edge: FieldDependencyEdge): boolean =>
  edge.kind === 'cross_record' || (edge.kind === 'same_record' && edge.semantic !== 'lookup_link');

/**
 * Link relation changes only propagate through edges that depend on the link relationship.
 * This includes:
 * - same_record edges where semantic is 'lookup_link' (lookup depends on which link)
 * - Symmetric link updates (handled separately)
 *
 * Note: For link relation changes, we DON'T propagate through 'link_title' or 'lookup_source'
 * edges because those depend on values, not relationships.
 */
const isEdgeRelevantForLink = (edge: FieldDependencyEdge): boolean =>
  // Only edges that depend on link relationships, not values
  edge.kind === 'same_record' && edge.semantic === 'lookup_link';

const collectRelevantEdgesForImpact = (
  edges: ReadonlyArray<FieldDependencyEdge>,
  impact: UpdateImpact
): ReadonlyArray<FieldDependencyEdge> => {
  const relevantEdges: FieldDependencyEdge[] = [];
  if (impact.includesValueChange) {
    pushAll(relevantEdges, edges.filter(isEdgeRelevantForValue));
  }
  if (impact.includesLinkRelation) {
    pushAll(relevantEdges, edges.filter(isEdgeRelevantForLink));
  }
  return relevantEdges;
};

const collectConditionalBeforeImageRequirements = (params: {
  edges: ReadonlyArray<FieldDependencyEdge>;
  fieldsById: Map<string, FieldMeta>;
  seedTableId: TableId;
  changedFieldIds: ReadonlyArray<FieldId>;
  changeType: 'insert' | 'update' | 'delete';
}): ComputedBeforeImageRequirements => {
  const changedFieldIdSet = new Set(params.changedFieldIds.map((id) => id.toString()));
  const requiredFieldIds = new Map<string, FieldId>();
  let needsBeforeImage = false;
  // Stored generated keys change inside the original UPDATE and never appear
  // in a worker's RETURNING list. Follow same-record dependencies while the
  // previous row is still available to the writer.
  let affected: Set<string> | undefined;

  for (const edge of params.edges) {
    if (edge.kind !== 'cross_record') continue;
    if (!edge.fromTableId.equals(params.seedTableId)) continue;

    const targetMeta = params.fieldsById.get(edge.toFieldId.toString());
    if (!targetMeta) continue;
    if (targetMeta.type !== 'conditionalLookup' && targetMeta.type !== 'conditionalRollup') {
      continue;
    }

    const conditionalOptions = targetMeta.conditionalOptions;
    if (!conditionalOptions?.filterDto) {
      continue;
    }

    const filterFieldIds = conditionalOptions.conditionFieldIds ?? [];
    const filterFieldsChanged = filterFieldIds.some((id) => changedFieldIdSet.has(id));
    const filterFieldsInConditionalTables = filterFieldIds.every((id) => {
      const fieldMeta = params.fieldsById.get(id);
      return (
        fieldMeta?.tableId.equals(edge.fromTableId) || fieldMeta?.tableId.equals(edge.toTableId)
      );
    });
    const requiresOldMatchTracking =
      filterFieldsChanged ||
      params.changeType === 'delete' ||
      !filterFieldsInConditionalTables ||
      filterFieldIds.some((id) => {
        const field = params.fieldsById.get(id);
        if (field?.type !== 'formula' || !field.tableId.equals(params.seedTableId)) return false;
        affected ??= collectDirectAffectedFieldIds(
          params.edges.filter((item) => item.kind === 'same_record'),
          params.changedFieldIds
        );
        return affected.has(id);
      });

    if (!requiresOldMatchTracking) {
      continue;
    }

    needsBeforeImage = true;
    for (const filterFieldId of filterFieldIds) {
      const fieldMeta = params.fieldsById.get(filterFieldId);
      if (!fieldMeta?.tableId.equals(params.seedTableId)) {
        continue;
      }
      requiredFieldIds.set(filterFieldId, fieldMeta.id);
    }
  }

  return {
    needsBeforeImage,
    requiredFieldIds: [...requiredFieldIds.values()],
  };
};

/**
 * Collect all transitively affected field IDs starting from the seed fields.
 *
 * Uses BFS to traverse the dependency graph and find all fields that depend on
 * the seed fields, directly or transitively.
 *
 * @param includeSeedsAlways - If true, all seeds are included in the result (for INSERT).
 *   If false, seeds are only included if they are ALSO found as dependents of other seeds
 *   (for UPDATE/DELETE and follow-up stages). This prevents infinite loops where a
 *   computed field that was just updated gets re-added to the update queue.
 *
 * Example with includeSeedsAlways=false: If seeds=[A, B] and B depends on A:
 * - A is a seed but NOT found as a dependent → excluded
 * - B is a seed AND found as dependent of A → included
 */
const collectDirectAffectedFieldIds = (
  edges: ReadonlyArray<FieldDependencyEdge>,
  seedFieldIds: ReadonlyArray<FieldId>,
  includeSeedsAlways: boolean = false
): Set<string> => {
  // Build adjacency list for efficient traversal
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const from = edge.fromFieldId.toString();
    const to = edge.toFieldId.toString();
    if (!adjacency.has(from)) {
      adjacency.set(from, []);
    }
    adjacency.get(from)!.push(to);
  }

  // Track seeds separately
  const seedSet = new Set<string>(seedFieldIds.map((id) => id.toString()));

  // Track fields that were discovered as dependents (not just added as seeds)
  const foundAsDependents = new Set<string>();

  // BFS to find all transitively affected fields
  // Initialize visited with seeds to prevent cycles
  const visited = new Set<string>();
  const queue: string[] = [...seedSet];
  for (const seed of queue) {
    visited.add(seed);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adjacency.get(current) ?? [];
    for (const neighbor of neighbors) {
      // Mark this field as discovered through traversal
      foundAsDependents.add(neighbor);

      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  // If includeSeedsAlways is true (INSERT), include all visited (seeds + dependents)
  if (includeSeedsAlways) {
    return visited;
  }

  // Otherwise (UPDATE/DELETE and follow-up stages):
  // - All non-seed fields that were visited (dependents)
  // - Seed fields that were ALSO found as dependents of other seeds
  const result = new Set<string>();
  for (const fieldId of visited) {
    // Include if NOT a seed, OR if it was found as a dependent
    if (!seedSet.has(fieldId) || foundAsDependents.has(fieldId)) {
      result.add(fieldId);
    }
  }

  return result;
};

const filterComputedFields = (
  fieldsById: Map<string, FieldMeta>,
  affectedFieldIds: Set<string>
): Set<string> => {
  const computed = new Set<string>();
  for (const fieldId of affectedFieldIds) {
    const meta = fieldsById.get(fieldId);
    if (!meta) continue;
    if (isComputedFieldType(meta.type)) {
      computed.add(fieldId);
    }
  }
  return computed;
};

/**
 * Filter out link fields that cannot have any value for INSERT operations.
 *
 * For INSERT operations, the following link fields are skipped (unless explicitly changed
 * OR they are symmetric links of explicitly changed fields):
 * 1. oneMany link fields in the seed table - the FK is stored in the foreign table,
 *    so a newly inserted record cannot have any FK pointing to it yet.
 * 2. Link fields in OTHER tables that have relationship manyOne or oneOne pointing
 *    TO the seed table, ONLY when:
 *    - The seed table doesn't have a manyOne/oneOne link pointing back, AND
 *    - The link is NOT a symmetric of an explicitly set oneMany link
 *    This handles the case where inserting into the One-side of a
 *    relationship doesn't need to update the Many-side's link titles.
 *
 * This prevents unnecessary null → null computed updates.
 *
 * @param explicitlyChangedFieldIds - Set of field IDs that were explicitly set by the user.
 *   These fields should NOT be filtered out even if they would normally be skipped.
 */
const filterOneManyLinksOnInsert = (
  fieldsById: Map<string, FieldMeta>,
  computedFieldIds: Set<string>,
  seedTableId: TableId,
  explicitlyChangedFieldIds: Set<string>
): Set<string> => {
  // First, check if the seed table has any manyOne/oneOne links (FK holder)
  // If so, we need to allow updates to symmetric links in other tables
  const seedTableHasFkLink = [...fieldsById.values()].some(
    (meta) =>
      meta.tableId.equals(seedTableId) &&
      meta.type === 'link' &&
      (meta.options?.relationship === 'manyOne' || meta.options?.relationship === 'oneOne')
  );

  // Build a set of symmetric field IDs for explicitly changed link fields
  // This ensures that if user sets a oneMany link, its symmetric manyOne is NOT filtered out
  const symmetricFieldIdsOfExplicitLinks = new Set<string>();
  for (const fieldId of explicitlyChangedFieldIds) {
    const meta = fieldsById.get(fieldId);
    if (meta?.type === 'link' && meta.options?.symmetricFieldId) {
      symmetricFieldIdsOfExplicitLinks.add(meta.options.symmetricFieldId);
    }
  }

  const filtered = new Set<string>();
  for (const fieldId of computedFieldIds) {
    const meta = fieldsById.get(fieldId);
    if (!meta) {
      filtered.add(fieldId);
      continue;
    }

    // Never filter out fields that were explicitly changed by the user
    if (explicitlyChangedFieldIds.has(fieldId)) {
      filtered.add(fieldId);
      continue;
    }

    // Never filter out symmetric links of explicitly changed link fields
    if (symmetricFieldIdsOfExplicitLinks.has(fieldId)) {
      filtered.add(fieldId);
      continue;
    }

    // Skip seed-table link fields unless the user explicitly set the link value.
    if (meta.type === 'link' && meta.tableId.equals(seedTableId)) {
      continue;
    }

    // Skip link fields in OTHER tables that point TO the seed table,
    // but ONLY when the seed table doesn't have a manyOne/oneOne link.
    // If the seed table has FK links, we need to update symmetric fields.
    if (!seedTableHasFkLink && meta.type === 'link' && meta.options?.foreignTableId) {
      const foreignTableIdResult = TableId.create(meta.options.foreignTableId);
      if (foreignTableIdResult.isOk() && foreignTableIdResult.value.equals(seedTableId)) {
        // This link field points TO the seed table, and seed table doesn't have FK links
        continue;
      }
    }

    filtered.add(fieldId);
  }
  return filtered;
};

export const computedFieldTypes = new Set([
  'formula',
  'lookup',
  'rollup',
  'link',
  'conditionalLookup',
  'conditionalRollup',
]);

export const isComputedFieldType = (type: string): boolean => computedFieldTypes.has(type);

const systemComputedFieldTypes = new Set([
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'autoNumber',
]);

const countSeedRecords = (
  seedRecordIds: ReadonlyArray<RecordId>,
  extraSeedRecords: ReadonlyArray<ComputedSeedGroup>
): number => {
  let count = seedRecordIds.length;
  for (const group of extraSeedRecords) {
    count += group.recordIds.length;
  }
  return count;
};

export const splitSeedGroupsForPlan = (
  seedGroups: ReadonlyArray<ComputedSeedGroup>,
  preferredTableId?: TableId
): {
  seedTableId: TableId;
  seedRecordIds: ReadonlyArray<RecordId>;
  extraSeedRecords: ReadonlyArray<ComputedSeedGroup>;
} | null => {
  const nonEmpty = seedGroups.filter((group) => group.recordIds.length > 0);
  if (nonEmpty.length === 0) return null;

  const primary =
    preferredTableId === undefined
      ? nonEmpty[0]
      : (nonEmpty.find((group) => group.tableId.equals(preferredTableId)) ?? nonEmpty[0]);

  return {
    seedTableId: primary.tableId,
    seedRecordIds: primary.recordIds,
    extraSeedRecords: nonEmpty.filter((group) => group !== primary),
  };
};

const topoSort = (
  edges: ReadonlyArray<FieldDependencyEdge>,
  fieldIdSet: Set<string>
): { ordered: ReadonlyArray<string>; levels: Map<string, number> } => {
  const adjacency = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  const levels = new Map<string, number>();

  for (const id of fieldIdSet) {
    indegree.set(id, 0);
    adjacency.set(id, []);
    levels.set(id, 0);
  }

  for (const edge of edges) {
    const from = edge.fromFieldId.toString();
    const to = edge.toFieldId.toString();
    if (!fieldIdSet.has(from) || !fieldIdSet.has(to)) continue;
    adjacency.get(from)!.push(to);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, degree] of indegree.entries()) {
    if (degree === 0) queue.push(id);
  }

  const ordered: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(id);
    const nexts = adjacency.get(id) ?? [];
    for (const next of nexts) {
      indegree.set(next, (indegree.get(next) ?? 0) - 1);
      const nextLevel = Math.max(levels.get(next) ?? 0, (levels.get(id) ?? 0) + 1);
      levels.set(next, nextLevel);
      if (indegree.get(next) === 0) {
        queue.push(next);
      }
    }
  }

  return { ordered, levels };
};

const findCycleParticipantFieldIds = (
  edges: ReadonlyArray<FieldDependencyEdge>,
  fieldIdSet: Set<string>
): Set<string> => {
  const adjacency = new Map<string, string[]>();
  for (const id of fieldIdSet) {
    adjacency.set(id, []);
  }

  for (const edge of edges) {
    const from = edge.fromFieldId.toString();
    const to = edge.toFieldId.toString();
    if (!fieldIdSet.has(from) || !fieldIdSet.has(to)) continue;
    adjacency.get(from)?.push(to);
  }

  let index = 0;
  const indexMap = new Map<string, number>();
  const lowLinkMap = new Map<string, number>();
  const stack: string[] = [];
  const inStack = new Set<string>();
  const cycleParticipants = new Set<string>();

  const strongConnect = (node: string): void => {
    indexMap.set(node, index);
    lowLinkMap.set(node, index);
    index += 1;
    stack.push(node);
    inStack.add(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      if (!indexMap.has(neighbor)) {
        strongConnect(neighbor);
        lowLinkMap.set(
          node,
          Math.min(lowLinkMap.get(node) ?? Number.POSITIVE_INFINITY, lowLinkMap.get(neighbor) ?? 0)
        );
      } else if (inStack.has(neighbor)) {
        lowLinkMap.set(
          node,
          Math.min(lowLinkMap.get(node) ?? Number.POSITIVE_INFINITY, indexMap.get(neighbor) ?? 0)
        );
      }
    }

    if (lowLinkMap.get(node) !== indexMap.get(node)) return;

    const component: string[] = [];
    while (stack.length > 0) {
      const candidate = stack.pop()!;
      inStack.delete(candidate);
      component.push(candidate);
      if (candidate === node) break;
    }

    if (component.length > 1) {
      component.forEach((fieldId) => cycleParticipants.add(fieldId));
      return;
    }

    const onlyNode = component[0];
    const hasSelfLoop = (adjacency.get(onlyNode) ?? []).includes(onlyNode);
    if (hasSelfLoop) {
      cycleParticipants.add(onlyNode);
    }
  };

  for (const node of fieldIdSet) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return cycleParticipants;
};

const buildSteps = (
  ordered: ReadonlyArray<string>,
  levels: Map<string, number>,
  fieldsById: Map<string, FieldMeta>
): Result<ReadonlyArray<UpdateStep>, DomainError> => {
  const grouped = new Map<string, { tableId: TableId; level: number; fieldIds: FieldId[] }>();
  for (const fieldId of ordered) {
    const meta = fieldsById.get(fieldId);
    if (!meta) {
      return err(domainError.notFound({ message: `Missing field metadata for ${fieldId}` }));
    }
    const level = levels.get(fieldId) ?? 0;
    const key = `${meta.tableId.toString()}|${level}`;
    const entry = grouped.get(key) ?? {
      tableId: meta.tableId,
      level,
      fieldIds: [],
    };
    entry.fieldIds.push(meta.id);
    grouped.set(key, entry);
  }

  const steps = [...grouped.values()];
  steps.sort((a, b) =>
    a.level === b.level
      ? a.tableId.toString().localeCompare(b.tableId.toString())
      : a.level - b.level
  );

  return ok(steps);
};

const getPropagationTargetFieldIds = (
  edge: Pick<ComputedDependencyEdge, 'toFieldId' | 'propagationTargetFieldIds'>
): ReadonlyArray<FieldId> => edge.propagationTargetFieldIds ?? [edge.toFieldId];

const refreshesSurvivors = (edge: ComputedDependencyEdge, seedTableId: TableId): boolean =>
  edge.toTableId.equals(seedTableId) &&
  (edge.propagationMode === 'allTargetRecords' ||
    (edge.propagationMode === 'conditionalFiltered' &&
      edge.filterCondition?.includeBeforeImage === true));

const collectDeleteSeedTableRetainedFieldIds = (
  propagationEdges: ReadonlyArray<ComputedDependencyEdge>,
  relevantEdges: ReadonlyArray<FieldDependencyEdge>,
  seedTableId: TableId
): Set<string> => {
  const refreshSeedFieldIds = propagationEdges
    .filter((edge) => refreshesSurvivors(edge, seedTableId))
    .flatMap(getPropagationTargetFieldIds);

  const retained = new Set(refreshSeedFieldIds.map((fieldId) => fieldId.toString()));
  if (refreshSeedFieldIds.length === 0) {
    return retained;
  }

  const sameTableRefreshEdges = relevantEdges.filter(
    (edge) => edge.fromTableId.equals(seedTableId) && edge.toTableId.equals(seedTableId)
  );

  // Retain the entire same-table refresh chain for delete, including self-referential
  // cross-record edges. A same-table allTargetRecords refresh can still feed another
  // computed field in the same table through a self-link traversal.
  for (const fieldId of collectDirectAffectedFieldIds(
    sameTableRefreshEdges,
    refreshSeedFieldIds,
    true
  )) {
    retained.add(fieldId);
  }

  return retained;
};

const mergeAllTargetRecordsReasons = (
  existing: ReadonlyArray<AllTargetRecordsReason> | undefined,
  incoming: ReadonlyArray<AllTargetRecordsReason> | undefined
): ReadonlyArray<AllTargetRecordsReason> | undefined => {
  if (!existing?.length && !incoming?.length) return undefined;
  return [...new Set([...(existing ?? []), ...(incoming ?? [])])];
};

const resolveConditionalAllTargetRecordsReason = (params: {
  filterFieldsChanged: boolean;
  filterDto: unknown;
  changeType: 'insert' | 'update' | 'delete';
}): AllTargetRecordsReason => {
  if (params.filterFieldsChanged) {
    return 'conditional_filter_field_changed';
  }
  if (!params.filterDto) {
    return 'conditional_missing_filter';
  }
  if (params.changeType === 'delete') {
    return 'conditional_delete';
  }
  return 'conditional_filter_fields_not_in_source';
};

const buildPropagationEdges = (
  edges: ReadonlyArray<FieldDependencyEdge>,
  fieldsById: Map<string, FieldMeta>,
  computedFieldIds: Set<string>,
  levels: Map<string, number>,
  symmetricLinkEdges: ReadonlyArray<{
    fromFieldId: FieldId;
    toFieldId: FieldId;
    fromTableId: TableId;
    toTableId: TableId;
  }>,
  seedTableId: TableId,
  extraSeedTableIds: ReadonlySet<string>,
  capturedDeleteLinkFieldIds: ReadonlySet<string> | undefined,
  changedFieldIds: ReadonlyArray<FieldId>,
  changeType: 'insert' | 'update' | 'delete',
  hasSeedRecords: boolean,
  beforeImageRecords: ReadonlyArray<ComputedBeforeImageRecord>,
  seedRecordIds: ReadonlyArray<RecordId>
): Result<ReadonlyArray<ComputedDependencyEdge>, DomainError> => {
  const result: ComputedDependencyEdge[] = [];
  const changedFieldIdSet = new Set(changedFieldIds.map((id) => id.toString()));
  const incompleteHistory =
    changeType === 'update' && beforeImageRecords.some((row) => row.incompleteConditionalHistory);
  const captured =
    beforeImageRecords.length && !incompleteHistory
      ? new Set(beforeImageRecords.map((row) => row.recordId.toString()))
      : undefined;
  const completeSnapshots =
    captured &&
    seedRecordIds.length > 0 &&
    seedRecordIds.every((id) => captured.has(id.toString()));
  const edgeIndexByKey = new Map<string, number>();
  const filterConditionKey = (edge: Pick<ComputedDependencyEdge, 'filterCondition'>): string =>
    edge.filterCondition
      ? `${edge.filterCondition.foreignTableId.toString()}:${JSON.stringify(edge.filterCondition.filterDto)}:${edge.filterCondition.includeBeforeImage ? 'before' : 'current'}`
      : '';
  const propagationEdgeKey = (edge: ComputedDependencyEdge): string => {
    const propagationMode =
      edge.propagationMode ?? (edge.linkFieldId ? 'linkTraversal' : 'allTargetRecords');
    const isSelfRefresh =
      propagationMode === 'allTargetRecords' &&
      edge.fromTableId.equals(edge.toTableId) &&
      edge.fromFieldId.equals(edge.toFieldId);

    return [
      propagationMode,
      edge.fromTableId.toString(),
      edge.toTableId.toString(),
      isSelfRefresh ? 'self' : 'gated',
      edge.linkFieldId?.toString() ?? '',
      filterConditionKey(edge),
      // A full refresh used to collapse unrelated predicates. Their evidence
      // and output rows are independent until the fallback is actually taken.
      edge.pendingMatch ? edge.toFieldId.toString() : '',
      edge.restrictDirtySourceRecordIds ? 'restricted' : '',
    ].join('|');
  };
  const addPropagationEdge = (edge: ComputedDependencyEdge): void => {
    const key = propagationEdgeKey(edge);
    const existingIndex = edgeIndexByKey.get(key);
    if (existingIndex == null) {
      result.push({
        ...edge,
        allTargetRecordsReasons: mergeAllTargetRecordsReasons(
          undefined,
          edge.allTargetRecordsReasons
        ),
        propagationTargetFieldIds: [edge.toFieldId],
        propagationSourceFieldIds: [edge.fromFieldId],
      });
      edgeIndexByKey.set(key, result.length - 1);
      return;
    }

    const existing = result[existingIndex];
    const sourceFieldIds = existing.propagationSourceFieldIds ?? [existing.fromFieldId];
    if (!sourceFieldIds.some((fieldId) => fieldId.equals(edge.fromFieldId))) {
      existing.propagationSourceFieldIds = [...sourceFieldIds, edge.fromFieldId];
    }
    const targetFieldIds = existing.propagationTargetFieldIds ?? [existing.toFieldId];
    if (!targetFieldIds.some((fieldId) => fieldId.equals(edge.toFieldId))) {
      existing.propagationTargetFieldIds = [...targetFieldIds, edge.toFieldId];
    }
    existing.allTargetRecordsReasons = mergeAllTargetRecordsReasons(
      existing.allTargetRecordsReasons,
      edge.allTargetRecordsReasons
    );
    if (edge.order < existing.order) {
      existing.order = edge.order;
    }
  };
  // A self-table conditional edge means an insert can change the computed
  // filter values of pre-existing rows of the inserted table, so "only the new
  // rows carry a new value" no longer holds for that plan.
  const seedTableRecomputesOwnConditional = edges.some((candidate) => {
    if (candidate.kind !== 'cross_record') return false;
    if (!candidate.fromTableId.equals(seedTableId)) return false;
    if (!candidate.toTableId.equals(seedTableId)) return false;
    const targetMeta = fieldsById.get(candidate.toFieldId.toString());
    return targetMeta?.type === 'conditionalLookup' || targetMeta?.type === 'conditionalRollup';
  });

  for (const edge of edges) {
    const toId = edge.toFieldId.toString();
    if (!computedFieldIds.has(toId)) continue;

    // Only cross_record edges need dirty record propagation
    // Note: cross_record includes self-referencing links (same table, different records)
    if (edge.kind !== 'cross_record') continue;

    const meta = fieldsById.get(toId);
    if (!meta) continue;

    if (
      changeType === 'delete' &&
      edge.fromTableId.equals(seedTableId) &&
      !edge.toTableId.equals(seedTableId)
    ) {
      const lookup = meta.type === 'lookup' || meta.type === 'rollup' ? meta.lookupOptions : null;
      const linkId = edge.linkFieldId?.toString() ?? lookup?.linkFieldId;
      const link = lookup?.filterFieldIds?.length && linkId ? fieldsById.get(linkId) : undefined;
      if (link?.options?.relationship === 'oneMany' && link.options.isOneWay !== true) {
        // Different links can feed the same parent table. Only this link's capture
        // proves that an empty parent set (or a chunk with no parents) is complete.
        if (
          link.tableId.equals(edge.toTableId) &&
          link.options.foreignTableId === seedTableId.toString() &&
          capturedDeleteLinkFieldIds?.has(link.id.toString())
        ) {
          continue;
        }
      } else if (extraSeedTableIds.has(edge.toTableId.toString())) {
        continue;
      }
    }

    const isConditionalField =
      meta.type === 'conditionalLookup' || meta.type === 'conditionalRollup';

    if (isConditionalField) {
      const conditionalOptions = meta.conditionalOptions;
      const filterFieldIds = new Set(conditionalOptions?.conditionFieldIds ?? []);
      const filterDto = conditionalOptions?.filterDto;
      const sourceTableId = edge.fromTableId.toString();
      const filterFieldsInConditionalTables = [...filterFieldIds].every((id) => {
        const fieldMeta = fieldsById.get(id);
        return (
          fieldMeta?.tableId.toString() === sourceTableId ||
          fieldMeta?.tableId.equals(edge.toTableId)
        );
      });

      // Check if any filter field was changed
      const filterFieldsChanged = [...filterFieldIds].some((id) => changedFieldIdSet.has(id));
      // A source-side filter field that this plan recomputes can enter or leave
      // the match without appearing in `changedFieldIds` (the edit was an input
      // further upstream, e.g. a conditionalLookup over an edited select).
      const recomputedFilterFields = [...filterFieldIds].filter((id) => {
        if (!computedFieldIds.has(id)) return false;
        const fieldMeta = fieldsById.get(id);
        return fieldMeta?.tableId.equals(edge.fromTableId) ?? false;
      });
      // An INSERT only has a "new" side for its own rows: the filter value is
      // computed from the inserted record, so current-value filtering is exact.
      // Upstream inserts that dirty pre-existing rows, extra seed groups, and
      // self-table conditionals (whose recompute rewrites old rows of the same
      // table) keep the full refresh.
      const insertOnlyNewSourceRows =
        changeType === 'insert' &&
        edge.fromTableId.equals(seedTableId) &&
        !extraSeedTableIds.has(edge.fromTableId.toString()) &&
        !seedTableRecomputesOwnConditional;
      const canUseBeforeImage = completeSnapshots && edge.fromTableId.equals(seedTableId);
      const sourceRowsDeleted = changeType === 'delete' && edge.fromTableId.equals(seedTableId);
      const requiresOldMatchTracking =
        sourceRowsDeleted ||
        !filterFieldsInConditionalTables ||
        (changeType !== 'insert' && filterFieldsChanged);
      const isSameTableDelete =
        changeType === 'delete' &&
        edge.fromTableId.equals(seedTableId) &&
        edge.toTableId.equals(seedTableId);
      // A matched target is not another source of this edit. Re-feeding it
      // widens a bounded range into its transitive closure on a self lookup.
      const directSelfEdit =
        edge.fromTableId.equals(seedTableId) &&
        edge.toTableId.equals(seedTableId) &&
        seedRecordIds.length > 0 &&
        !extraSeedTableIds.has(sourceTableId) &&
        !recomputedFilterFields.length &&
        !computedFieldIds.has(conditionalOptions?.lookupFieldId ?? '');

      // Use allTargetRecords only when we need old match tracking but do not have a before image.
      // INSERT only has a "new" side, so current conditional filtering is precise enough even
      // when the inserted field participates in the filter.
      //
      // Note: When only the lookup field changes (but not filter fields), we can use conditionalFiltered
      // because the set of records matching the filter hasn't changed - only their values have.
      if (!filterDto) {
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'allTargetRecords',
          allTargetRecordsReasons: ['conditional_missing_filter'],
          order: levels.get(toId) ?? 0,
        });
      } else if (sourceRowsDeleted && !canUseBeforeImage) {
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'allTargetRecords',
          allTargetRecordsReasons: [
            resolveConditionalAllTargetRecordsReason({
              filterFieldsChanged,
              filterDto,
              changeType,
            }),
          ],
          order: levels.get(toId) ?? 0,
        });
      } else if (isSameTableDelete) {
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'conditionalFiltered',
          filterCondition: {
            foreignTableId: edge.fromTableId,
            filterDto,
            includeBeforeImage: true,
          },
          restrictDirtySourceRecordIds: seedRecordIds.map(String),
          order: levels.get(toId) ?? 0,
        });
      } else if (recomputedFilterFields.length > 0 && !insertOnlyNewSourceRows) {
        // A single condition can combine multiple levels and a ranked value.
        // Wait for the complete set, including any same-record dependencies.
        const inputs = new Set(recomputedFilterFields);
        const lookup = conditionalOptions?.lookupFieldId;
        if (lookup && computedFieldIds.has(lookup)) inputs.add(lookup);
        const fromSeed = edge.fromTableId.equals(seedTableId);
        const seedChange: NonNullable<ComputedDependencyEdge['pendingMatch']>['seedChange'] =
          fromSeed && changeType === 'insert'
            ? 'insert'
            : fromSeed && filterFieldsChanged
              ? 'filter'
              : fromSeed && lookup && changedFieldIdSet.has(lookup)
                ? 'update'
                : undefined;
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'allTargetRecords',
          allTargetRecordsReasons: ['conditional_filter_field_recomputed'],
          ...(hasSeedRecords &&
          filterFieldsInConditionalTables &&
          !sourceRowsDeleted &&
          !(fromSeed && incompleteHistory) &&
          conditionalOptions?.foreignTableId === sourceTableId &&
          [...inputs].every((id) => (levels.get(id) ?? 0) < (levels.get(toId) ?? 0)) &&
          (seedChange !== 'filter' || canUseBeforeImage)
            ? { pendingMatch: { filterDto, inputFieldIds: [...inputs], seedChange } }
            : {}),
          order: levels.get(toId) ?? 0,
        });
      } else if (requiresOldMatchTracking && canUseBeforeImage) {
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'conditionalFiltered',
          filterCondition: {
            foreignTableId: edge.fromTableId,
            filterDto,
            includeBeforeImage: true,
          },
          ...(directSelfEdit ? { restrictDirtySourceRecordIds: seedRecordIds.map(String) } : {}),
          order: levels.get(toId) ?? 0,
        });
      } else if (requiresOldMatchTracking) {
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'allTargetRecords',
          allTargetRecordsReasons: [
            resolveConditionalAllTargetRecordsReason({
              filterFieldsChanged,
              filterDto,
              changeType,
            }),
          ],
          order: levels.get(toId) ?? 0,
        });
      } else {
        // Filter fields not changed - can use precise filtering
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          propagationMode: 'conditionalFiltered',
          filterCondition: {
            foreignTableId: edge.fromTableId,
            filterDto,
          },
          ...(directSelfEdit ? { restrictDirtySourceRecordIds: seedRecordIds.map(String) } : {}),
          order: levels.get(toId) ?? 0,
        });
      }
      continue;
    }

    // For cross_record edges, linkFieldId should be present on the edge
    let linkFieldId = edge.linkFieldId;

    // Fallback: derive linkFieldId from field metadata if not on edge
    if (!linkFieldId) {
      if (meta.type === 'lookup' || meta.type === 'rollup') {
        if (!meta.lookupOptions) {
          return err(
            domainError.validation({ message: `Missing lookupOptions for field ${toId}` })
          );
        }
        const linkFieldResult = FieldId.create(meta.lookupOptions.linkFieldId);
        if (linkFieldResult.isErr()) return err(linkFieldResult.error);
        linkFieldId = linkFieldResult.value;
      } else if (meta.type === 'link') {
        linkFieldId = meta.id;
      }
    }

    if (!linkFieldId) continue;

    // Check if lookup/rollup has filter fields that were changed
    if (meta.type === 'lookup' || meta.type === 'rollup') {
      const lookupOptions = meta.lookupOptions;
      const filterFieldIds = new Set(lookupOptions?.filterFieldIds ?? []);
      const filterDto = lookupOptions?.filterDto;

      // Only sources on the mutation table may have disappeared. Downstream
      // records survive and can still be traversed through their live links.
      if (filterFieldIds.size > 0) {
        const filterMayChange = [...filterFieldIds].some(
          (id) => changedFieldIdSet.has(id) || computedFieldIds.has(id)
        );
        const linkMeta = fieldsById.get(linkFieldId.toString());
        const canTraverseDelete =
          linkMeta != null &&
          !edge.toTableId.equals(seedTableId) &&
          canTraverseFilteredDeleteWithoutSourceRecord(linkMeta);

        if (changeType === 'delete' && edge.fromTableId.equals(seedTableId) && !canTraverseDelete) {
          addPropagationEdge({
            fromFieldId: edge.fromFieldId,
            toFieldId: edge.toFieldId,
            fromTableId: edge.fromTableId,
            toTableId: edge.toTableId,
            linkFieldId,
            propagationMode: 'allTargetRecords',
            allTargetRecordsReasons: ['filtered_lookup_delete_requires_source_record'],
            order: levels.get(toId) ?? 0,
          });
          continue;
        }

        // Traverse both sides of a membership change, including filters computed by this plan.
        addPropagationEdge({
          fromFieldId: edge.fromFieldId,
          toFieldId: edge.toFieldId,
          fromTableId: edge.fromTableId,
          toTableId: edge.toTableId,
          linkFieldId,
          propagationMode: 'linkTraversal',
          filterCondition:
            changeType !== 'delete' && !filterMayChange && filterDto
              ? { foreignTableId: edge.fromTableId, filterDto }
              : undefined,
          order: levels.get(toId) ?? 0,
        });
        continue;
      }
    }

    addPropagationEdge({
      fromFieldId: edge.fromFieldId,
      toFieldId: edge.toFieldId,
      fromTableId: edge.fromTableId,
      toTableId: edge.toTableId,
      linkFieldId,
      propagationMode: 'linkTraversal',
      order: levels.get(toId) ?? 0,
    });
  }

  // edgeIndexByKey still refers to insertion positions. Symmetric traversals
  // must merge before sorting or their sources can land on a conditional edge.
  const symmetricPropagationMode: DirtyPropagationMode = hasSeedRecords
    ? 'linkTraversal'
    : 'allTargetRecords';
  for (const edge of symmetricLinkEdges) {
    if (extraSeedTableIds.has(edge.toTableId.toString())) {
      continue;
    }

    const toId = edge.toFieldId.toString();
    const order = levels.get(toId) ?? 0;
    addPropagationEdge({
      fromFieldId: edge.fromFieldId,
      toFieldId: edge.toFieldId,
      fromTableId: edge.fromTableId,
      toTableId: edge.toTableId,
      linkFieldId: edge.toFieldId,
      propagationMode: symmetricPropagationMode,
      allTargetRecordsReasons:
        symmetricPropagationMode === 'allTargetRecords' ? ['symmetric_no_seed_records'] : undefined,
      order,
    });
  }

  result.sort((a, b) => a.order - b.order);
  return ok(result);
};

/**
 * Build same-table batches from steps and edges.
 *
 * A batch groups consecutive steps for the same table where:
 * 1. All steps are in the same table
 * 2. Dependencies between steps are only same_record (not cross_record)
 *
 * This allows using CTE optimization to compute all fields in a single UPDATE.
 */
const buildSameTableBatches = (
  steps: ReadonlyArray<UpdateStep>,
  edges: ReadonlyArray<FieldDependencyEdge>
): ReadonlyArray<SameTableBatch> => {
  if (steps.length === 0) return [];

  // Build a map of cross_record dependencies for quick lookup
  const hasCrossRecordDependency = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === 'cross_record') {
      // Mark the target field as having a cross_record dependency
      hasCrossRecordDependency.add(edge.toFieldId.toString());
    }
  }

  // Group steps by table
  const stepsByTable = new Map<string, UpdateStep[]>();
  for (const step of steps) {
    const tableId = step.tableId.toString();
    if (!stepsByTable.has(tableId)) {
      stepsByTable.set(tableId, []);
    }
    stepsByTable.get(tableId)!.push(step);
  }

  const batches: SameTableBatch[] = [];

  for (const [, tableSteps] of stepsByTable) {
    // Sort by level
    const sortedSteps = [...tableSteps].sort((a, b) => a.level - b.level);

    // Find consecutive steps that only have same_record dependencies
    let currentBatch: UpdateStep[] = [];
    let batchStartLevel = sortedSteps[0].level;

    for (const step of sortedSteps) {
      // Check if any field in this step has a cross_record dependency
      const hasCrossRecord = step.fieldIds.some((fieldId) =>
        hasCrossRecordDependency.has(fieldId.toString())
      );

      if (hasCrossRecord && currentBatch.length > 0) {
        // Current step has cross_record dependency - finalize current batch
        batches.push({
          tableId: currentBatch[0].tableId,
          steps: currentBatch,
          minLevel: batchStartLevel,
          maxLevel: currentBatch[currentBatch.length - 1].level,
        });
        currentBatch = [step];
        batchStartLevel = step.level;
      } else {
        // Add to current batch
        currentBatch.push(step);
      }
    }

    // Add final batch
    if (currentBatch.length > 0) {
      batches.push({
        tableId: currentBatch[0].tableId,
        steps: currentBatch,
        minLevel: batchStartLevel,
        maxLevel: currentBatch[currentBatch.length - 1].level,
      });
    }
  }

  // Sort batches by minLevel
  batches.sort((a, b) => a.minLevel - b.minLevel);

  return batches;
};

/**
 * Reverse a link relationship type for symmetric field.
 * manyOne <-> oneMany, oneOne <-> oneOne, manyMany <-> manyMany
 */
const reverseRelationship = (
  relationship: string | undefined
): 'oneMany' | 'manyOne' | 'oneOne' | 'manyMany' | undefined => {
  if (!relationship) return undefined;
  switch (relationship) {
    case 'manyOne':
      return 'oneMany';
    case 'oneMany':
      return 'manyOne';
    case 'oneOne':
      return 'oneOne';
    case 'manyMany':
      return 'manyMany';
    default:
      return undefined;
  }
};

const canTraverseFilteredDeleteWithoutSourceRecord = (linkMeta: FieldMeta): boolean => {
  if (linkMeta.type !== 'link' || !linkMeta.options) return false;

  const { relationship, isOneWay, fkHostTableName, foreignKeyName, targetDbTableName } =
    linkMeta.options;
  if (
    relationship === 'manyMany' ||
    relationship === 'manyOne' ||
    (relationship === 'oneMany' && isOneWay === true)
  ) {
    return true;
  }
  if (relationship === 'oneOne') {
    if (typeof foreignKeyName === 'string' && foreignKeyName.length > 0) {
      return foreignKeyName !== '__id';
    }
    if (typeof fkHostTableName === 'string' && fkHostTableName.length > 0) {
      if (typeof targetDbTableName === 'string' && targetDbTableName.length > 0) {
        return fkHostTableName === targetDbTableName;
      }
      const targetTableKey = linkMeta.tableId.toString();
      return fkHostTableName === targetTableKey || fkHostTableName.endsWith(`.${targetTableKey}`);
    }
    return isOneWay === true;
  }
  return false;
};
