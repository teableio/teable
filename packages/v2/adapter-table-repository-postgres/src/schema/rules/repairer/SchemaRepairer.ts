import type { Table } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely, Transaction } from 'kysely';

import { executeTableSchemaStatements } from '../../../shared/db';
import type { SchemaRuleContext } from '../context/SchemaRuleContext';
import type {
  ISchemaRule,
  SchemaRuleManualRepairValues,
  TableSchemaStatementBuilder,
} from '../core';
import { getRuleRepairHint } from '../core/RuleRepairMetadata';
import { getRepointedLinkStorageOverrides } from '../field/LinkManyManySharedJunctionRule';
import {
  createSchemaRulePlanner,
  getSchemaRulePlanningStageDescription,
  type SchemaRulePlannerParams,
} from '../planner/SchemaRulePlanner';
import {
  type SchemaRepairResult,
  type SchemaRepairSqlStatement,
  pendingResult,
  runningResult,
  successResult,
  warnResult,
  skippedResult,
  errorResult,
  domainErrorResult,
} from './SchemaRepairResult';

export interface SchemaRepairerParams extends SchemaRulePlannerParams {}

export interface SchemaRepairOptions {
  readonly dryRun?: boolean;
  /** Values for the rule named in repairRule. */
  readonly manualRepairValues?: SchemaRuleManualRepairValues;
  readonly targetStatuses?: ReadonlyArray<'warn' | 'error'>;
}

const compileRepairStatements = (
  dataDb: SchemaRepairerParams['db'],
  metaDb: SchemaRepairerParams['db'],
  statements: ReadonlyArray<TableSchemaStatementBuilder>
): ReadonlyArray<SchemaRepairSqlStatement> =>
  statements.map((statement) => {
    const compiled = statement.compile(statement.scope === 'meta' ? metaDb : dataDb);

    return {
      sql: compiled.sql,
      parameters: compiled.parameters ?? [],
    };
  });

const getRuleValidationCtx = (ctx: SchemaRuleContext, rule: ISchemaRule): SchemaRuleContext =>
  rule.validationScope === 'meta'
    ? {
        ...ctx,
        db: ctx.metaDb,
      }
    : ctx;

const executeScopedRepairStatements = async (
  dataDb: Kysely<V1TeableDatabase> | Transaction<V1TeableDatabase>,
  metaDb: Kysely<V1TeableDatabase> | Transaction<V1TeableDatabase>,
  statements: ReadonlyArray<TableSchemaStatementBuilder>
): Promise<void> => {
  let currentScope: 'data' | 'meta' | undefined;
  let batch: TableSchemaStatementBuilder[] = [];

  const flush = async () => {
    if (!currentScope || batch.length === 0) {
      return;
    }
    const targetDb = currentScope === 'meta' ? metaDb : dataDb;
    await executeTableSchemaStatements(targetDb, batch, {
      dataDb: dataDb as Kysely<unknown> | Transaction<unknown>,
      metaDb: metaDb as Kysely<unknown> | Transaction<unknown>,
    });
    batch = [];
  };

  for (const statement of statements) {
    if (currentScope && currentScope !== statement.scope) {
      await flush();
    }
    currentScope = statement.scope;
    batch.push(statement);
  }

  await flush();
};

export class SchemaRepairer {
  constructor(private readonly params: SchemaRepairerParams) {}

  async *repairTable(
    table: Table,
    options?: SchemaRepairOptions
  ): AsyncGenerator<SchemaRepairResult, void, unknown> {
    yield* this.repairInternal(table, {}, options);
  }

  async *repairField(
    table: Table,
    fieldId: string,
    options?: SchemaRepairOptions
  ): AsyncGenerator<SchemaRepairResult, void, unknown> {
    yield* this.repairInternal(table, { fieldId }, options);
  }

  async *repairRule(
    table: Table,
    fieldId: string,
    ruleId: string,
    options?: SchemaRepairOptions
  ): AsyncGenerator<SchemaRepairResult, void, unknown> {
    yield* this.repairInternal(table, { fieldId, ruleId }, options);
  }

  private async *repairInternal(
    table: Table,
    target: { fieldId?: string; ruleId?: string },
    options?: SchemaRepairOptions
  ): AsyncGenerator<SchemaRepairResult, void, unknown> {
    const planner = createSchemaRulePlanner(this.params);

    for (const planEntry of planner.planTable(table, target)) {
      if (planEntry.type === 'error') {
        yield errorResult(
          pendingResult(
            planEntry.fieldId,
            planEntry.fieldName,
            planEntry.stage,
            getSchemaRulePlanningStageDescription(planEntry.stage),
            true,
            [],
            0
          ),
          planEntry.message
        );
        continue;
      }

      // If an earlier rule in this same repairTable pass (e.g., self-link convergence)
      // repointed this field's junction storage, re-plan this field so its JunctionTable*
      // rules inspect/repair the converged junction instead of recreating the dropped one.
      const repointedOverrides = getRepointedLinkStorageOverrides(this.params.sessionCache);
      const activePlanEntry = repointedOverrides?.has(planEntry.fieldId)
        ? (planner.planTable(table, {
            fieldId: planEntry.fieldId,
            ruleId: target.ruleId,
          })[0] ?? planEntry)
        : planEntry;
      if (activePlanEntry.type === 'error') {
        yield errorResult(
          pendingResult(
            activePlanEntry.fieldId,
            activePlanEntry.fieldName,
            activePlanEntry.stage,
            getSchemaRulePlanningStageDescription(activePlanEntry.stage),
            true,
            [],
            0
          ),
          activePlanEntry.message
        );
        continue;
      }

      const { fieldId, fieldName } = activePlanEntry;
      const sharedRuleId = `many_many_shared_junction:${fieldId}`;
      const junctionRuleId = `junction_table:${fieldId}`;
      const sharedRule = activePlanEntry.selectedRules.find((rule) => rule.id === sharedRuleId);
      const sharedJunctionPrerequisites = sharedRule
        ? new Set([...sharedRule.dependencies, sharedRuleId])
        : undefined;
      const orderFieldRulesForRepair = (rules: ReadonlyArray<ISchemaRule>): ISchemaRule[] => {
        if (!sharedJunctionPrerequisites || !rules.some((rule) => rule.id === junctionRuleId)) {
          return [...rules];
        }
        return [
          ...rules.filter((rule) => sharedJunctionPrerequisites.has(rule.id)),
          ...rules.filter((rule) => !sharedJunctionPrerequisites.has(rule.id)),
        ];
      };

      let currentCtx = activePlanEntry.ctx;
      let currentRuleDepths = activePlanEntry.ruleDepths;
      const ruleQueue = orderFieldRulesForRepair(activePlanEntry.selectedRules);
      const selectedRuleIds = new Set(ruleQueue.map((rule) => rule.id));
      const repairedRules = new Map<string, boolean>();
      const processedRuleIds = new Set<string>();
      let hadRepointOverride = Boolean(
        getRepointedLinkStorageOverrides(this.params.sessionCache)?.has(fieldId)
      );

      const maybeReplanAfterRepoint = (ruleId: string) => {
        if (
          ruleId !== sharedRuleId ||
          hadRepointOverride ||
          !getRepointedLinkStorageOverrides(this.params.sessionCache)?.has(fieldId)
        ) {
          return;
        }
        hadRepointOverride = true;
        const replanned = planner.planTable(table, {
          fieldId,
          ruleId: target.ruleId,
        })[0];
        if (replanned?.type !== 'plan') {
          return;
        }
        currentCtx = replanned.ctx;
        currentRuleDepths = replanned.ruleDepths;
        const nextRules = orderFieldRulesForRepair(replanned.selectedRules).filter(
          (r) => !processedRuleIds.has(r.id)
        );
        ruleQueue.length = 0;
        ruleQueue.push(...nextRules);
        for (const nextRule of nextRules) {
          selectedRuleIds.add(nextRule.id);
        }
      };

      while (ruleQueue.length > 0) {
        const rule = ruleQueue.shift()!;
        if (processedRuleIds.has(rule.id)) {
          continue;
        }
        processedRuleIds.add(rule.id);

        const pending = pendingResult(
          fieldId,
          fieldName,
          rule.id,
          rule.description,
          rule.required,
          rule.dependencies,
          currentRuleDepths.get(rule.id) ?? 0
        );

        if (rule.id === junctionRuleId && sharedRule && repairedRules.get(sharedRuleId) !== true) {
          yield skippedResult(pending, 'Skipped: requires shared junction resolution first', {
            missing: [sharedRuleId],
          });
          repairedRules.set(rule.id, false);
          continue;
        }

        const dependenciesSatisfied = rule.dependencies.every((depId) => {
          if (!selectedRuleIds.has(depId)) {
            return true;
          }

          return repairedRules.get(depId) === true;
        });

        yield runningResult(pending);

        try {
          const currentStatus: 'warn' | 'error' = rule.required ? 'error' : 'warn';
          const statusSelected =
            !options?.targetStatuses?.length || options.targetStatuses.includes(currentStatus);
          const isSharedJunctionPrerequisite = sharedJunctionPrerequisites?.has(rule.id);
          // A warning-only run must still check the junction prerequisites before repairing an
          // optional index, unique constraint, or foreign key.
          const checkRegardlessOfStatus =
            sharedRule &&
            selectedRuleIds.has(junctionRuleId) &&
            (isSharedJunctionPrerequisite || rule.id === junctionRuleId);

          if (!statusSelected && !checkRegardlessOfStatus) {
            yield skippedResult(pending, 'Skipped: status not selected for repair');
            repairedRules.set(rule.id, false);
            continue;
          }

          const validationCtx = getRuleValidationCtx(currentCtx, rule);
          const validationResult = await rule.isValid(validationCtx);
          if (validationResult.isErr()) {
            yield domainErrorResult(pending, validationResult.error);
            repairedRules.set(rule.id, false);
            continue;
          }

          const validation = validationResult.value;
          if (validation.valid) {
            yield statusSelected
              ? successResult(pending, 'Schema already valid', 'unchanged')
              : skippedResult(pending, 'Skipped: status not selected for repair');
            repairedRules.set(rule.id, true);
            continue;
          }

          if (!dependenciesSatisfied) {
            const missingDeps = rule.dependencies.filter(
              (depId) => repairedRules.get(depId) !== true
            );
            yield skippedResult(pending, 'Skipped: dependencies not repaired', {
              missing: missingDeps,
            });
            repairedRules.set(rule.id, false);
            continue;
          }

          const details = {
            missing: validation.missing,
            missingItems: validation.missingItems,
            extra: validation.extra,
            extraItems: validation.extraItems,
          };
          if (!statusSelected) {
            yield skippedResult(pending, 'Skipped: status not selected for repair', details);
            repairedRules.set(rule.id, false);
            continue;
          }

          const repairResult = getRuleRepairHint(rule, validationCtx, validation);
          const repair = repairResult.isOk() ? repairResult.value : undefined;
          const shouldUseManualRepair =
            rule.repairMode === 'manual' ||
            Boolean(repair?.mode === 'manual' && repair.manualRepairSchema);

          if (shouldUseManualRepair) {
            const manualRepairValues =
              target.ruleId === rule.id ? options?.manualRepairValues : undefined;
            if (!manualRepairValues) {
              yield {
                ...warnResult(pending, 'Rule requires manual repair', 'manual', details),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            if (!rule.manualRepair) {
              yield {
                ...errorResult(pending, 'Manual repair executor is not implemented', details),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            const manualRepairResult = await rule.manualRepair(validationCtx, manualRepairValues, {
              dryRun: options?.dryRun,
            });

            if (manualRepairResult.isErr()) {
              yield {
                ...domainErrorResult(pending, manualRepairResult.error, details),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            if (options?.dryRun) {
              const statements = manualRepairResult.value?.statements;
              yield {
                ...successResult(
                  pending,
                  statements?.length
                    ? `Dry run: ${statements.length} statements ready`
                    : 'Dry run: manual repair ready',
                  'repaired',
                  {
                    ...details,
                    ...(statements ? { statementCount: statements.length, statements } : {}),
                  }
                ),
                repair,
              };
              repairedRules.set(rule.id, rule.id !== sharedRuleId);
              continue;
            }

            const revalidationResult = await rule.isValid(validationCtx);
            if (revalidationResult.isErr()) {
              yield {
                ...domainErrorResult(pending, revalidationResult.error, details),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            if (!revalidationResult.value.valid) {
              yield {
                ...errorResult(pending, 'Repair executed but schema is still invalid', {
                  missing: revalidationResult.value.missing,
                  missingItems: revalidationResult.value.missingItems,
                  extra: revalidationResult.value.extra,
                  extraItems: revalidationResult.value.extraItems,
                }),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            yield {
              ...successResult(pending, 'Schema repaired successfully', 'repaired'),
              repair,
            };
            repairedRules.set(rule.id, true);
            maybeReplanAfterRepoint(rule.id);
            continue;
          }

          if (repair && !repair.available) {
            yield {
              ...skippedResult(pending, 'Skipped: repair unavailable', details),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          // A targeted physical repair may inspect sharing, but convergence can drop a
          // junction table and needs its own repair request (or a field/table repair).
          if (isSharedJunctionPrerequisite && target.ruleId != null && rule.id !== target.ruleId) {
            yield {
              ...skippedResult(pending, 'Skipped: repair this prerequisite separately', details),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          if (rule.autoRepair) {
            const autoRepairResult = await rule.autoRepair(validationCtx, {
              dryRun: options?.dryRun,
            });
            if (autoRepairResult.isErr()) {
              yield {
                ...domainErrorResult(pending, autoRepairResult.error, details),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            const autoStatements = autoRepairResult.value?.statements;
            if (options?.dryRun) {
              yield {
                ...successResult(
                  pending,
                  autoStatements?.length
                    ? `Dry run: ${autoStatements.length} statements ready`
                    : 'Dry run: auto repair ready',
                  'repaired',
                  {
                    ...details,
                    ...(autoStatements
                      ? {
                          statementCount: autoStatements.length,
                          statements: autoStatements,
                        }
                      : {}),
                  }
                ),
                repair,
              };
              // Previewing convergence has not made the old physical rule targets safe.
              repairedRules.set(rule.id, rule.id !== sharedRuleId);
              continue;
            }

            const revalidationResult = await rule.isValid(validationCtx);
            if (revalidationResult.isErr()) {
              yield {
                ...domainErrorResult(pending, revalidationResult.error, {
                  ...details,
                  ...(autoStatements ? { statementCount: autoStatements.length } : {}),
                }),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            if (!revalidationResult.value.valid) {
              yield {
                ...errorResult(pending, 'Repair executed but schema is still invalid', {
                  missing: revalidationResult.value.missing,
                  missingItems: revalidationResult.value.missingItems,
                  extra: revalidationResult.value.extra,
                  extraItems: revalidationResult.value.extraItems,
                  ...(autoStatements ? { statementCount: autoStatements.length } : {}),
                }),
                repair,
              };
              repairedRules.set(rule.id, false);
              continue;
            }

            yield {
              ...successResult(pending, 'Schema repaired successfully', 'repaired', {
                ...(autoStatements ? { statementCount: autoStatements.length } : {}),
              }),
              repair,
            };
            repairedRules.set(rule.id, true);
            maybeReplanAfterRepoint(rule.id);
            continue;
          }

          const statementsResult = rule.prepareRepair
            ? await rule.prepareRepair(validationCtx)
            : rule.up(validationCtx);
          if (statementsResult.isErr()) {
            yield {
              ...domainErrorResult(pending, statementsResult.error, details),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          const statements = statementsResult.value;
          if (statements.length === 0) {
            yield {
              ...warnResult(pending, 'No repair statements available', 'manual', details),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          if (options?.dryRun) {
            const compiledStatements = compileRepairStatements(
              currentCtx.db,
              currentCtx.metaDb,
              statements
            );
            yield {
              ...successResult(
                pending,
                `Dry run: ${statements.length} statements ready`,
                'repaired',
                {
                  ...details,
                  statementCount: statements.length,
                  statements: compiledStatements,
                }
              ),
              repair,
            };
            repairedRules.set(rule.id, true);
            continue;
          }

          if (rule.transactionalDataRepair && !currentCtx.db.isTransaction) {
            await currentCtx.db
              .transaction()
              .execute((transaction) =>
                executeScopedRepairStatements(transaction, currentCtx.metaDb, statements)
              );
          } else {
            await executeScopedRepairStatements(currentCtx.db, currentCtx.metaDb, statements);
          }

          const revalidationResult = await rule.isValid(validationCtx);
          if (revalidationResult.isErr()) {
            yield {
              ...domainErrorResult(pending, revalidationResult.error, {
                ...details,
                statementCount: statements.length,
              }),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          if (!revalidationResult.value.valid) {
            yield {
              ...errorResult(pending, 'Repair executed but schema is still invalid', {
                missing: revalidationResult.value.missing,
                missingItems: revalidationResult.value.missingItems,
                extra: revalidationResult.value.extra,
                extraItems: revalidationResult.value.extraItems,
                statementCount: statements.length,
              }),
              repair,
            };
            repairedRules.set(rule.id, false);
            continue;
          }

          yield {
            ...successResult(pending, 'Schema repaired successfully', 'repaired', {
              statementCount: statements.length,
            }),
            repair,
          };
          repairedRules.set(rule.id, true);
        } catch (error) {
          yield {
            ...errorResult(
              pending,
              error instanceof Error ? error.message : 'Unknown error during repair'
            ),
            repair: undefined,
          };
          repairedRules.set(rule.id, false);
        }
      }
    }
  }
}

export const createSchemaRepairer = (params: SchemaRepairerParams): SchemaRepairer =>
  new SchemaRepairer({
    ...params,
    sessionCache: params.sessionCache ?? new Map<string, unknown>(),
  });
