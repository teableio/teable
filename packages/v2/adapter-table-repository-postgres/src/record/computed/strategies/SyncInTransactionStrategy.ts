import {
  v2CoreTokens,
  type DomainError,
  type FieldId,
  type IExecutionContext,
  type ITableRepository,
  type TableId,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../../di/tokens';
import { planTargetFieldIds } from '../activity/resolveFieldTargets';
import { resolveDeferredMatches } from '../ComputedConditionalMatch';
import { collectContinuationFieldIds } from '../ComputedContinuationFields';
import type {
  ComputedFieldUpdater,
  ComputedUpdateResult,
  StepChangeData,
} from '../ComputedFieldUpdater';
import {
  buildDeferredStagePlan,
  splitComputedPlanForStageBudget,
} from '../ComputedStagePlanSplitter';
import type {
  ComputedSeedGroup,
  ComputedUpdatePlan,
  ComputedUpdatePlanner,
} from '../ComputedUpdatePlanner';
import { splitSeedGroupsForPlan } from '../ComputedUpdatePlanner';
import { createComputedUpdateRun, toRunLogContext } from '../ComputedUpdateRun';
import {
  defaultComputedUpdateRuntimeConfig,
  type ComputedUpdateRuntimeConfig,
} from '../ComputedUpdateRuntimeConfig';
import { withInlineComputedStatementTimeout } from '../ComputedUpdateTransactionSettings';
import {
  defaultComputedUpdateOutboxConfig,
  type ComputedUpdateOutboxConfig,
} from '../outbox/IComputedUpdateOutbox';
import { pushAll } from '../pushAll';
import type { IComputedUpdatePauseRegistry } from '../pause/IComputedUpdatePauseRegistry';
import {
  computedPausedWriteBlockedError,
  noopComputedUpdatePauseRegistry,
} from '../pause/IComputedUpdatePauseRegistry';
import type {
  IUpdateStrategy,
  UpdateStrategyExecuteOptions,
  UpdateStrategyMode,
} from './IUpdateStrategy';

/**
 * Synchronous strategy: execute computed updates in the current transaction.
 */
@injectable()
export class SyncInTransactionStrategy implements IUpdateStrategy {
  readonly name = 'sync';
  readonly mode: UpdateStrategyMode = 'sync';

  constructor(
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePlanner)
    private readonly planner: ComputedUpdatePlanner,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateRuntimeConfig)
    private readonly runtimeConfig: ComputedUpdateRuntimeConfig = defaultComputedUpdateRuntimeConfig,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePauseRegistry)
    private readonly pauseRegistry: IComputedUpdatePauseRegistry = noopComputedUpdatePauseRegistry,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutboxConfig)
    private readonly outboxConfig: ComputedUpdateOutboxConfig = defaultComputedUpdateOutboxConfig
  ) {}

  async execute(
    updater: ComputedFieldUpdater,
    plan: ComputedUpdatePlan,
    context: IExecutionContext,
    _options?: UpdateStrategyExecuteOptions
  ): Promise<Result<ComputedUpdateResult | undefined, DomainError>> {
    return withInlineComputedStatementTimeout(context, this.runtimeConfig, () =>
      this.executeInner(updater, plan, context)
    );
  }

  private async executeInner(
    updater: ComputedFieldUpdater,
    plan: ComputedUpdatePlan,
    context: IExecutionContext
  ): Promise<Result<ComputedUpdateResult | undefined, DomainError>> {
    // Edge-only plans (delete/orphan propagation: edges but no steps) are real
    // executable work, and seed-all tables are real seed input — neither may be
    // dropped as a no-op here or the propagation never reaches the fixed lower
    // layers.
    if (
      (plan.steps.length === 0 && plan.edges.length === 0) ||
      (plan.seedRecordIds.length === 0 &&
        plan.extraSeedRecords.length === 0 &&
        (plan.seedAllTableIds ?? []).length === 0)
    ) {
      return ok(undefined);
    }

    const admitted = await this.pauseRegistry.admitComputedWrite(
      {
        tableId: plan.seedTableId.toString(),
        baseId: plan.baseId.toString(),
      },
      context
    );
    if (admitted.isErr()) return err(admitted.error);

    let currentPlan = plan;
    let completedSteps = 0;
    let totalSteps = currentPlan.steps.length;
    const baseRun = createComputedUpdateRun({
      totalSteps,
      completedStepsBefore: 0,
      phase: 'full',
    });
    const runId = baseRun.runId;
    const originRunIds = baseRun.originRunIds;

    // Track already-updated fields to prevent duplicate updates across stages.
    // Without this, computed fields in the dependency chain would be updated multiple times
    // because actual field changes pass them as changedFieldIds to the next stage.
    const updatedFieldIds = new Set<string>();

    // Accumulate changes from all stages
    const allChangesByStep: StepChangeData[] = [];

    while (currentPlan.steps.length > 0 || currentPlan.edges.length > 0) {
      // A synchronous transaction has no outbox to preserve deferred work.
      const pause = await this.pauseRegistry.getActiveFieldPause(
        planTargetFieldIds(currentPlan),
        context
      );
      if (pause.isErr()) return err(pause.error);
      if (pause.value) {
        const { id, scopeType, scopeId, reason, resumeAt } = pause.value;
        return err(
          computedPausedWriteBlockedError({
            leaseId: id,
            scopeType,
            scopeId,
            reason,
            retryAt: resumeAt?.toISOString() ?? null,
          })
        );
      }
      const run = createComputedUpdateRun({
        runId,
        originRunIds,
        totalSteps,
        completedStepsBefore: completedSteps,
        phase: 'full',
      });
      const lockResult = await updater.acquireLocks(currentPlan, context, {
        logContext: toRunLogContext(run),
      });
      if (lockResult.isErr()) return err(lockResult.error);

      // Preserve the same old/new boundary as the worker, without committing
      // or dispatching the remainder outside this synchronous transaction.
      const { stagePlan, deferred } = splitBeforeConditionalTargets(currentPlan);
      const stageResult = await updater.execute(stagePlan, context, run, {
        collectChanges: true,
      });
      if (stageResult.isErr()) return err(stageResult.error);

      // Accumulate changes from this stage
      pushAll(allChangesByStep, stageResult.value.changesByStep);

      completedSteps += stagePlan.steps.length;

      // Record updated fields to avoid re-updating them in subsequent stages
      for (const step of stagePlan.steps) {
        for (const fieldId of step.fieldIds) {
          updatedFieldIds.add(fieldId.toString());
        }
      }

      const tableIds = collectStepTableIds(stagePlan);
      const seedGroupsResult = await updater.collectDirtySeedGroups(context, tableIds);
      if (seedGroupsResult.isErr()) return err(seedGroupsResult.error);

      const { groups: seedGroups, seedAllTableIds } = seedGroupsResult.value;
      if (deferred) {
        const resolved = await resolveDeferredMatches({
          plan: currentPlan,
          stage: stagePlan,
          deferred,
          result: stageResult.value,
          context,
          repository: this.tableRepository,
          limit:
            this.outboxConfig.stageMaxCollectedSeedIds -
            seedGroups.reduce((n, group) => n + group.recordIds.length, 0),
        });
        if (resolved.isErr()) return err(resolved.error);
        if (resolved.value.skip) break;
        currentPlan = buildDeferredStagePlan({
          plan: currentPlan,
          deferred: resolved.value.deferred,
          dirtySeedGroups: resolved.value.targets.length
            ? [...seedGroups, ...resolved.value.targets]
            : seedGroups,
          dirtySeedAllTableIds: seedAllTableIds,
        });
        continue;
      }

      const nextSeedFieldIds = collectContinuationFieldIds(
        currentPlan,
        stageResult.value.changesByStep
      );
      const nextPlanResult = await this.planNextStage(
        currentPlan,
        context,
        nextSeedFieldIds,
        seedGroups
      );
      if (nextPlanResult.isErr()) return err(nextPlanResult.error);

      // Carry seedAllTableIds through to next plan
      if (seedAllTableIds.length > 0 && nextPlanResult.isOk()) {
        nextPlanResult.value.seedAllTableIds = seedAllTableIds;
      }

      // Filter out already-updated fields from the next plan's steps
      const filteredSteps = nextPlanResult.value.steps
        .map((step) => ({
          ...step,
          fieldIds: step.fieldIds.filter((id) => !updatedFieldIds.has(id.toString())),
        }))
        .filter((step) => step.fieldIds.length > 0);

      if (filteredSteps.length === 0 && nextPlanResult.value.edges.length === 0) break;

      currentPlan = { ...nextPlanResult.value, steps: filteredSteps };
      totalSteps += currentPlan.steps.length;
    }

    return ok({ changesByStep: allChangesByStep });
  }

  scheduleDispatch(_context: IExecutionContext): void {
    // No-op: Sync strategy does not use outbox
  }

  private async planNextStage(
    plan: ComputedUpdatePlan,
    context: IExecutionContext,
    seedFieldIds: ReadonlyArray<FieldId>,
    seedGroups: ReadonlyArray<ComputedSeedGroup>
  ): Promise<Result<ComputedUpdatePlan, DomainError>> {
    if (seedFieldIds.length === 0) return ok({ ...plan, steps: [], edges: [] });

    const seedSplit = splitSeedGroupsForPlan(seedGroups, plan.seedTableId);
    if (!seedSplit) return ok({ ...plan, steps: [], edges: [] });

    return this.planner.planStage(
      {
        baseId: plan.baseId,
        seedTableId: seedSplit.seedTableId,
        seedRecordIds: seedSplit.seedRecordIds,
        extraSeedRecords: seedSplit.extraSeedRecords,
        changedFieldIds: seedFieldIds,
        changeType:
          plan.changeType === 'insert' || plan.changeType === 'delete' ? 'update' : plan.changeType,
        cyclePolicy: plan.cyclePolicy,
        impact: {
          valueFieldIds: seedFieldIds,
          linkFieldIds: [],
        },
      },
      context
    );
  }
}

const splitBeforeConditionalTargets = (plan: ComputedUpdatePlan) => {
  if (plan.steps.length < 2) return { stagePlan: plan, deferred: null };
  // Propagation reads stored values before any step writes. Even an insert
  // with only a current-side filter must wait for its computed key to exist.
  const firstLevel = plan.steps[0].level;
  if (
    !plan.edges.some(
      (edge) =>
        edge.pendingMatch ||
        (edge.propagationMode === 'conditionalFiltered' && edge.order > firstLevel)
    )
  ) {
    return { stagePlan: plan, deferred: null };
  }
  return splitComputedPlanForStageBudget(plan, {
    maxSteps: plan.steps.filter((step) => step.level === firstLevel).length,
    maxFields: 0,
    maxEdges: 0,
  });
};

/** Output tables of a plan: step tables plus propagation edge target tables. */
const collectStepTableIds = (plan: ComputedUpdatePlan): TableId[] => {
  const ids = new Map<string, TableId>();
  for (const step of plan.steps) {
    ids.set(step.tableId.toString(), step.tableId);
  }
  // Edge-only stages produce their outputs solely in edge target tables; those
  // dirty rows must still feed next-stage planning.
  for (const edge of plan.edges) {
    ids.set(edge.toTableId.toString(), edge.toTableId);
  }
  return [...ids.values()];
};
