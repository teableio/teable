import {
  getPostgresTransaction,
  pgErrorCode,
  resolvePostgresDbOrTx,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  Field,
  FieldType,
  type FieldCondition,
  FormulaField,
  RecordByIdsSpec,
  RecordId,
  TableByIdSpec,
  TableId,
  domainError,
  generatePrefixedId,
  getUnitOfWorkTransaction,
  hasCode,
  type DomainError,
  type FieldId,
  type IComputedFieldBackfillService,
  type IExecutionContext,
  type IHasher,
  type ILogger,
  type ITableRepository,
  type ComputedFieldBackfillManyResult,
  type LinkField,
  type Table,
  NoopUnitOfWork,
  type IUnitOfWork,
  type UnitOfWorkScope,
  v2CoreTokens,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import {
  analyzeDeterministicScalarFormula,
  checkFormulaSqlBudget,
  formulaSqlPgTokens,
  type IPgTypeValidationStrategy,
  isFormulaCompileBudgetError,
  defaultFormulaCompileBudgetConfig,
  type FormulaCompileBudgetConfig,
} from '@teable/v2-formula-sql-pg';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type CompiledQuery, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import {
  defaultComputedRuntimeConfig,
  type ComputedRuntimeConfig,
} from '../../config/runtimeConfig';
import { PostgresSchemaIntrospector } from '../../schema/rules';
import {
  resolveColumnName,
  resolveColumnType,
} from '../../schema/visitors/PostgresTableSchemaFieldColumn';
import { v2RecordRepositoryPostgresTokens } from '../di/tokens';
import type { DynamicDB } from '../query-builder';
import { ComputedTableRecordQueryBuilder } from '../query-builder/computed';
import type { BackfillStage, BackfillStageQueue } from './BackfillStageQueue';
import {
  assessFieldComputationRisk,
  conditionalRiskSourceTableId,
  isFieldRiskCandidate,
  estimateFieldRiskRowCount,
  readFieldRiskIndexCoverage,
  readFrequentFieldWrites,
  type FieldComputationRisk,
} from './ComputedFieldRisk';
import { isComputedFieldType } from './ComputedUpdatePlanner';
import type { ComputedUpdatePlanner } from './ComputedUpdatePlanner';
import { isPersistedAsGeneratedColumn } from './isPersistedAsGeneratedColumn';
import { buildFieldBackfillTaskInput } from './outbox/FieldBackfillOutboxPayload';
import type { IComputedUpdateOutbox } from './outbox/IComputedUpdateOutbox';
import { buildRecordRowLockQuery } from './recordRowLock';
import { UpdateFromSelectBuilder } from './UpdateFromSelectBuilder';

type ComputedFieldBackfillInput = {
  table: Table;
  field: Field;
};

export type { ComputedFieldBackfillManyResult } from '@teable/v2-core';

const BACKFILL_SYNC_FIELD_CHUNK_SIZE = 1;
const SYSTEM_USER_BACKFILL_BATCH_SIZE = 500;

const isSystemUserField = (field: Field): boolean =>
  field.type().equals(FieldType.createdBy()) || field.type().equals(FieldType.lastModifiedBy());

/**
 * Physical tables a computed completion must lock before it reads: the completed
 * tables plus link storage that belongs to their base. Sorted so multi-table
 * lockers agree on one order.
 *
 * A retained cross-base link stores its FK in the foreign base (for a two-way
 * OneMany, the foreign table). That schema is not part of this base's data plane:
 * locking it would block an unrelated base, and on a split database it may not
 * even exist on this connection. Only link storage in the completed base's
 * schema is added; the completed tables themselves are always included.
 */
export const collectBackfillLockTableNames = (
  tables: ReadonlyArray<Table>
): ReadonlyArray<string> => {
  const names = new Set<string>();
  const schemas = new Set<string>();

  for (const table of tables) {
    const tableName = table.dbTableName().andThen((name) => name.value());
    if (tableName.isErr()) throw new Error(tableName.error.message);
    names.add(tableName.value);
    const dot = tableName.value.indexOf('.');
    if (dot !== -1) schemas.add(tableName.value.slice(0, dot));
  }

  for (const table of tables) {
    for (const field of table.getFields()) {
      if (!field.type().equals(FieldType.link())) continue;
      const fkHost = (field as LinkField).fkHostTableName().value();
      if (fkHost.isErr()) throw new Error(fkHost.error.message);
      const dot = fkHost.value.indexOf('.');
      if (dot !== -1 && !schemas.has(fkHost.value.slice(0, dot))) continue;
      names.add(fkHost.value);
    }
  }

  return [...names].sort();
};

/**
 * Block record writers on every table a computed completion will read and write.
 * EXCLUSIVE still admits readers; it conflicts with the ROW EXCLUSIVE lock an
 * in-flight writer holds, so the completion waits before it takes its snapshot
 * instead of applying stale values after the writer commits.
 */
const lockTablesForWriters = async (db: Kysely<DynamicDB>, tables: ReadonlyArray<Table>) => {
  const targets = collectBackfillLockTableNames(tables).map((name) => sql.table(name));
  await sql`LOCK TABLE ${sql.join(targets)} IN EXCLUSIVE MODE`.execute(db);
};

const backfillCancelledError = () =>
  domainError.conflict({
    code: 'computed.backfill_cancelled',
    message: 'Computed backfill cancelled before it committed',
  });

const isBackfillCancelled = (context: IExecutionContext): boolean =>
  context.abortSignal?.aborted === true;

type FieldChunkStatement = { fields: ReadonlyArray<Field>; query: CompiledQuery };

export type ComputedFieldBackfillBatchResult = ComputedFieldBackfillManyResult & {
  batch?: {
    recordCount: number;
    /** Rows still present when the batch acquired its locks. */
    lockedRecordCount?: number;
    lastRecordId?: string;
    hasMore: boolean;
  };
};

const hasTrackedFieldIds = (
  field: Field
): field is Field & { trackedFieldIds: () => ReadonlyArray<unknown> } => {
  return 'trackedFieldIds' in field && typeof field.trackedFieldIds === 'function';
};

/** Fuse bounded deterministic scalar formulas over stored scalar inputs. Clocks,
 * computed dependencies, arrays, and expensive/unknown calls keep their statement
 * boundary. The syntax analysis is shared with other safe scalar optimizations.
 */
export const planBackfillFieldChunks = (table: Table, fields: ReadonlyArray<Field>): Field[][] => {
  const chunks: Field[][] = [];
  let pending: Field[] = [];
  let expressionBytes = 0;
  let syntaxCost = 0;
  const flush = () => {
    if (pending.length) chunks.push(pending);
    pending = [];
    expressionBytes = 0;
    syntaxCost = 0;
  };
  for (const field of fields) {
    let eligible = false;
    let length = 0;
    let cost = 0;
    if (field instanceof FormulaField) {
      const expression = field.expression().toString();
      length = expression.length;
      const resultType = field.cellValueType();
      const analysis = analyzeDeterministicScalarFormula(expression, {
        requireDateResult: resultType.isOk() && resultType.value.toString() === 'dateTime',
        isStoredDateField: (id) =>
          table
            .getFields((candidate) => candidate.id().toString() === id)[0]
            ?.type()
            .equals(FieldType.date()) === true,
      }).unwrapOr(undefined);
      const multiplicity = field.isMultipleCellValue();
      eligible =
        analysis !== undefined &&
        resultType.isOk() &&
        multiplicity.isOk() &&
        !multiplicity.value.toBoolean() &&
        analysis.fieldReferences.every((id) => {
          const dependency = table.getFields((candidate) => candidate.id().toString() === id)[0];
          return (
            dependency !== undefined &&
            [
              FieldType.number(),
              FieldType.rating(),
              FieldType.singleLineText(),
              FieldType.longText(),
              FieldType.checkbox(),
              FieldType.date(),
            ].some((type) => dependency.type().equals(type))
          );
        });
      cost = analysis?.cost ?? 0;
    }
    if (!eligible) {
      flush();
      chunks.push([field]);
      continue;
    }
    if (
      pending.length >= 8 ||
      expressionBytes + length > 1024 ||
      syntaxCost + cost > 1024 ||
      pending.some((candidate) => candidate.id().equals(field.id()))
    ) {
      flush();
    }
    pending.push(field);
    expressionBytes += length;
    syntaxCost += cost;
  }
  flush();
  return chunks;
};

const normalizePgColumnType = (dataType: string): string => {
  const normalized = dataType.trim().toLowerCase();
  if (normalized === 'timestamp with time zone' || normalized === 'timestamptz') {
    return 'timestamptz';
  }
  if (normalized === 'double precision' || normalized === 'float8') {
    return 'double precision';
  }
  if (normalized === 'character varying' || normalized === 'varchar') {
    return 'text';
  }
  if (normalized === 'json') {
    return 'jsonb';
  }
  return normalized;
};

const hasUnitOfWorkTransaction = (context: IExecutionContext): boolean => {
  const transaction = context.transaction as { kind?: string } | undefined;
  return transaction?.kind === 'unitOfWorkTransaction';
};

/**
 * Configuration for field backfill behavior.
 */
export type FieldBackfillConfig = {
  /**
   * Strategy for backfill execution.
   * - 'sync': Execute immediately in current transaction
   * - 'async': Enqueue to outbox for background processing
   * - 'hybrid': Sync for small tables, async for large tables (default)
   */
  mode: 'sync' | 'async' | 'hybrid';

  /**
   * Row count threshold for hybrid mode.
   * Tables with more rows than this will use async mode.
   * Only applies when mode is 'hybrid'.
   * @default 10000
   */
  hybridThreshold: number;
};

export const defaultFieldBackfillConfig: FieldBackfillConfig = {
  mode: 'hybrid',
  hybridThreshold: 10000,
};

type ForeignComputedField = Field & {
  foreignTableId(): { toString(): string };
  lookupFieldId(): { toString(): string };
};

/** Lookup/rollup shapes read one field of another table through this reference. */
const isForeignComputedField = (field: Field): field is ForeignComputedField => {
  const type = field.type();
  const readsForeignField =
    type.equals(FieldType.lookup()) ||
    type.equals(FieldType.rollup()) ||
    type.equals(FieldType.conditionalLookup()) ||
    type.equals(FieldType.conditionalRollup());
  if (!readsForeignField) return false;
  return (
    'foreignTableId' in field &&
    typeof field.foreignTableId === 'function' &&
    'lookupFieldId' in field &&
    typeof field.lookupFieldId === 'function'
  );
};

type ConditionalForeignField = Field & {
  conditionalLookupOptions?: () => { condition(): FieldCondition };
  config?: () => { condition(): FieldCondition };
};

const getForeignCondition = (field: Field): FieldCondition | undefined => {
  const type = field.type();
  if (type.equals(FieldType.conditionalLookup())) {
    const conditional = field as unknown as ConditionalForeignField;
    return typeof conditional.conditionalLookupOptions === 'function'
      ? conditional.conditionalLookupOptions().condition()
      : undefined;
  }
  if (type.equals(FieldType.conditionalRollup())) {
    const conditional = field as unknown as ConditionalForeignField;
    return typeof conditional.config === 'function' ? conditional.config().condition() : undefined;
  }
  return undefined;
};

/**
 * (table, field) pairs whose values feed a computed field: the foreign lookup
 * target, every foreign field referenced by a conditional filter/sort, and the
 * field's same-table dependencies. A restored dependent must wait for any of
 * those columns that still has queued backfill work (T8884).
 */
const resolveSourceRefs = (
  field: Field,
  hostTableId: string
): ReadonlyArray<{ tableId: string; fieldId: string }> => {
  const refs: Array<{ tableId: string; fieldId: string }> = [];
  if (isForeignComputedField(field)) {
    const foreignTableId = field.foreignTableId().toString();
    refs.push({ tableId: foreignTableId, fieldId: field.lookupFieldId().toString() });
    const condition = getForeignCondition(field);
    if (condition) {
      for (const fieldId of condition.referencedFieldIds()) {
        refs.push({ tableId: foreignTableId, fieldId: fieldId.toString() });
      }
      const sort = condition.sort();
      if (sort) refs.push({ tableId: foreignTableId, fieldId: sort.fieldId().toString() });
    }
  }
  // Same-table computed dependencies (e.g. a formula reading the restored
  // lookup) need the same ordering, or the cascade backfills them from a still
  // empty upstream column. Snapshots restored during undo can carry an empty
  // dependency list, so fall back to the expression's referenced fields.
  const dependencyIds = [...field.dependencies()];
  if (dependencyIds.length === 0 && field.type().equals(FieldType.formula())) {
    dependencyIds.push(
      ...(field as FormulaField).expression().getReferencedFieldIds().unwrapOr([])
    );
  }
  for (const dependencyId of dependencyIds) {
    refs.push({ tableId: hostTableId, fieldId: dependencyId.toString() });
  }
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.tableId}\u0000${ref.fieldId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Service to backfill computed field values when a new computed field is created.
 *
 * When a computed field (formula, lookup, rollup, conditionalLookup, conditionalRollup)
 * is created on a table that already has records, the existing records will have NULL
 * values for the new field. This service computes and stores values for all existing records.
 *
 * Key design decisions:
 * 1. Synchronous callers use set-based SQL; async workers load only one bounded ID batch
 * 2. No dirty table mechanism - updates all records in the table
 * 3. Bounded fusion of independent scalar formulas; other fields update separately
 * 4. Supports sync/async modes for different scale requirements
 *
 * @example
 * ```typescript
 * // Sync mode (explicit)
 * const result = await backfillService.backfill(context, {
 *   table,
 *   field: newFormulaField,
 * });
 *
 * // Async mode (enqueue to outbox)
 * const result = await backfillService.enqueue(context, {
 *   table,
 *   field: newFormulaField,
 * });
 * ```
 */
@injectable()
export class ComputedFieldBackfillService implements IComputedFieldBackfillService {
  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository,
    @inject(v2CoreTokens.logger)
    private readonly logger: ILogger,
    @inject(v2CoreTokens.hasher)
    private readonly hasher: IHasher,
    @inject(v2RecordRepositoryPostgresTokens.db)
    private readonly db: Kysely<V1TeableDatabase>,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutbox)
    private readonly outbox: IComputedUpdateOutbox,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePlanner)
    private readonly computedUpdatePlanner: ComputedUpdatePlanner,
    @inject(v2RecordRepositoryPostgresTokens.fieldBackfillConfig)
    private readonly config: FieldBackfillConfig = defaultFieldBackfillConfig,
    @inject(formulaSqlPgTokens.typeValidationStrategy)
    private readonly typeValidationStrategy: IPgTypeValidationStrategy,
    @inject(formulaSqlPgTokens.compileBudget)
    private readonly formulaCompileBudget: FormulaCompileBudgetConfig = defaultFormulaCompileBudgetConfig,
    @inject(v2RecordRepositoryPostgresTokens.metaDb)
    private readonly metaDb: Kysely<V1TeableDatabase> = db,
    @inject(v2RecordRepositoryPostgresTokens.computedRuntimeConfig)
    private readonly runtimeConfig: ComputedRuntimeConfig = defaultComputedRuntimeConfig,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: IUnitOfWork = new NoopUnitOfWork()
  ) {}

  /**
   * Backfill computed values for a newly created field.
   * Uses the configured mode (sync/async/hybrid) to determine execution strategy.
   *
   * @param context Execution context (may contain transaction)
   * @param input The table and field to backfill
   * @returns Result indicating success or error
   */
  async backfill(
    context: IExecutionContext,
    input: ComputedFieldBackfillInput
  ): Promise<Result<void, DomainError>> {
    // Only computed fields need backfill
    if (!this.needsBackfill(input.field)) {
      return ok(undefined);
    }

    const repairs = await this.enqueueDependentRepairs(context, input.table, [input.field]);
    if (repairs.isErr()) return err(repairs.error);

    // Determine execution mode
    const shouldAsync = await this.shouldUseAsyncMode(context, input.table, [input.field]);

    if (shouldAsync) {
      return this.enqueue(context, input);
    }

    const syncResult = await this.executeSync(context, input);
    if (
      syncResult.isOk() ||
      isFormulaCompileBudgetError(syncResult.error) ||
      hasCode(syncResult.error, 'validation.formula_safety_version_unsupported') ||
      hasCode(syncResult.error, 'db.undefined_column')
    ) {
      return syncResult;
    }

    return this.enqueueAfterSyncFailure(context, input, syncResult.error);
  }

  /**
   * Backfill multiple computed fields at once.
   * Useful when creating multiple fields in a single operation.
   *
   * With a `queue`, fields that cannot be backfilled now are added to it instead of the outbox, and
   * so are fields that read from those. Hand the queue to `enqueueStages` after the last call.
   *
   * @param context Execution context
   * @param input The table and fields to backfill
   * @returns Result indicating success or error
   */
  async backfillMany(
    context: IExecutionContext,
    input: {
      table: Table;
      fields: ReadonlyArray<Field>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
      queue?: BackfillStageQueue;
    }
  ): Promise<Result<ComputedFieldBackfillManyResult, DomainError>> {
    const computedFieldsResult = await this.collectBackfillFields(context, input);
    if (computedFieldsResult.isErr()) {
      return err(computedFieldsResult.error);
    }
    const computedFields = computedFieldsResult.value;
    if (computedFields.length === 0) {
      return ok({ fields: [] });
    }

    // Undo restores queue their gated repairs before the stage queue decides
    // whether this backfill runs now or is deferred to a later stage.
    const repairs = await this.enqueueDependentRepairs(context, input.table, computedFields);
    if (repairs.isErr()) return err(repairs.error);

    const stage: BackfillStage = { table: input.table, fields: computedFields };
    if (input.queue?.blocks(stage)) {
      input.queue.add(stage);
      return ok({ fields: computedFields });
    }

    if (
      hasUnitOfWorkTransaction(context) &&
      computedFields.length > BACKFILL_SYNC_FIELD_CHUNK_SIZE
    ) {
      this.logger.info('computed:backfillMany:transaction_enqueue', {
        tableId: input.table.id().toString(),
        fieldIds: computedFields.map((field) => field.id().toString()),
      });
      const result = await this.deferStage(context, stage, input);
      return result.map(() => ({ fields: computedFields }));
    }

    // Determine execution mode
    const shouldAsync = await this.shouldUseAsyncMode(context, input.table, computedFields);

    if (shouldAsync) {
      const result = await this.deferStage(context, stage, input);
      return result.map(() => ({ fields: computedFields }));
    }

    const syncResult = await this.executeSyncMany(context, {
      table: input.table,
      fields: computedFields,
      skipDistinctFilter: input.skipDistinctFilter,
      includeOneManyTwoWay: input.includeOneManyTwoWay,
    });
    if (syncResult.isOk()) {
      return syncResult;
    }
    if (
      isFormulaCompileBudgetError(syncResult.error) ||
      hasCode(syncResult.error, 'validation.formula_safety_version_unsupported') ||
      hasCode(syncResult.error, 'db.undefined_column')
    ) {
      return err(syncResult.error);
    }

    const fallbackResult = await this.deferStageAfterSyncFailure(
      context,
      stage,
      input,
      syncResult.error
    );
    return fallbackResult.map(() => ({ fields: computedFields }));
  }

  private async deferStage(
    context: IExecutionContext,
    stage: BackfillStage,
    options: { includeOneManyTwoWay?: boolean; queue?: BackfillStageQueue }
  ): Promise<Result<void, DomainError>> {
    if (options.queue) {
      options.queue.add(stage);
      return ok(undefined);
    }
    return this.enqueueMany(context, {
      ...stage,
      includeOneManyTwoWay: options.includeOneManyTwoWay,
    });
  }

  /** After a failed statement a transaction accepts nothing but a rollback. */
  private async canStillWrite(context: IExecutionContext): Promise<boolean> {
    if (!hasUnitOfWorkTransaction(context)) return true;
    try {
      await sql`select 1`.execute(this.resolveDb(context));
      return true;
    } catch {
      return false;
    }
  }

  private async enqueueAfterSyncFailure(
    context: IExecutionContext,
    input: ComputedFieldBackfillInput,
    error: DomainError
  ): Promise<Result<void, DomainError>> {
    this.logger.warn('computed:backfill:sync_failed_enqueue_fallback', {
      tableId: input.table.id().toString(),
      fieldId: input.field.id().toString(),
      error: error.message,
    });

    const enqueueResult = await this.enqueue(context, input);
    if (enqueueResult.isErr()) {
      this.logger.warn('computed:backfill:enqueue_fallback_failed', {
        tableId: input.table.id().toString(),
        fieldId: input.field.id().toString(),
        error: error.message,
        fallbackError: enqueueResult.error.message,
      });
      return err(error);
    }

    return ok(undefined);
  }

  private async deferStageAfterSyncFailure(
    context: IExecutionContext,
    stage: BackfillStage,
    options: { includeOneManyTwoWay?: boolean; queue?: BackfillStageQueue },
    error: DomainError
  ): Promise<Result<void, DomainError>> {
    this.logger.warn('computed:backfillMany:sync_failed_enqueue_fallback', {
      tableId: stage.table.id().toString(),
      fieldIds: stage.fields.map((field) => field.id().toString()),
      error: error.message,
    });

    // A queued stage reaches the outbox only after the rest of the cascade, so find out now whether
    // the transaction has failed. Its retry depends on this error and not on those that follow.
    if (options.queue && !(await this.canStillWrite(context))) return err(error);

    const enqueueResult = await this.deferStage(context, stage, options);
    if (enqueueResult.isErr()) {
      this.logger.warn('computed:backfillMany:enqueue_fallback_failed', {
        tableId: stage.table.id().toString(),
        fieldIds: stage.fields.map((field) => field.id().toString()),
        error: error.message,
        fallbackError: enqueueResult.error.message,
      });
      return err(error);
    }

    return ok(undefined);
  }

  /**
   * Enqueue a backfill task to the outbox for async processing.
   * Use this for large tables where sync execution would be too slow.
   */
  async enqueue(
    context: IExecutionContext,
    input: ComputedFieldBackfillInput
  ): Promise<Result<void, DomainError>> {
    if (!this.needsBackfill(input.field)) {
      return ok(undefined);
    }

    const taskInput = buildFieldBackfillTaskInput({
      baseId: input.table.baseId(),
      tableId: input.table.id(),
      fieldIds: [input.field.id()],
      hasher: this.hasher,
      runId: generatePrefixedId('bfr', 16),
    });

    this.logger.debug('computed:backfill:enqueue', {
      tableId: input.table.id().toString(),
      fieldId: input.field.id().toString(),
      runId: taskInput.runId,
    });

    const result = await this.outbox.enqueueFieldBackfill(taskInput, context);
    if (result.isErr()) {
      return err(result.error);
    }

    this.logger.info('computed:backfill:enqueued', {
      taskId: result.value.taskId,
      tableId: input.table.id().toString(),
      fieldId: input.field.id().toString(),
    });

    return ok(undefined);
  }

  /** Enqueue the stages of a cascade: one task per chain, which starts the next stage when done. */
  async enqueueStages(
    context: IExecutionContext,
    queue: BackfillStageQueue
  ): Promise<Result<void, DomainError>> {
    for (const [first, ...laterStages] of queue.chains) {
      if (!first) continue;
      const result = await this.enqueueMany(context, {
        ...first,
        includeOneManyTwoWay: true,
        laterStages,
      });
      if (result.isErr()) return err(result.error);
    }
    return ok(undefined);
  }

  /**
   * Enqueue a backfill task for multiple fields.
   */
  async enqueueMany(
    context: IExecutionContext,
    input: {
      table: Table;
      fields: ReadonlyArray<Field>;
      includeOneManyTwoWay?: boolean;
      laterStages?: ReadonlyArray<BackfillStage>;
    }
  ): Promise<Result<void, DomainError>> {
    const computedFields = input.fields.filter((f) =>
      this.needsBackfill(f, input.includeOneManyTwoWay)
    );
    if (computedFields.length === 0) {
      return ok(undefined);
    }

    const remainingStages = (input.laterStages ?? []).map((stage) => ({
      baseId: stage.table.baseId().toString(),
      tableId: stage.table.id().toString(),
      fieldIds: stage.fields.map((field) => field.id().toString()),
    }));
    const taskInput = buildFieldBackfillTaskInput({
      baseId: input.table.baseId(),
      tableId: input.table.id(),
      fieldIds: computedFields.map((f) => f.id()),
      hasher: this.hasher,
      runId: generatePrefixedId('bfr', 16),
      ...(remainingStages.length > 0 ? { stageChain: { remainingStages } } : {}),
    });

    this.logger.debug('computed:backfillMany:enqueue', {
      tableId: input.table.id().toString(),
      fieldIds: computedFields.map((f) => f.id().toString()),
      runId: taskInput.runId,
    });

    const result = await this.outbox.enqueueFieldBackfill(taskInput, context);
    if (result.isErr()) {
      return err(result.error);
    }

    this.logger.info('computed:backfillMany:enqueued', {
      taskId: result.value.taskId,
      tableId: input.table.id().toString(),
      fieldCount: computedFields.length,
      laterStageCount: remainingStages.length,
    });

    return ok(undefined);
  }

  /**
   * Execute backfill synchronously (internal method).
   * This is called by the worker when processing async tasks.
   */
  async executeSync(
    context: IExecutionContext,
    input: ComputedFieldBackfillInput
  ): Promise<Result<void, DomainError>> {
    if (!this.needsBackfill(input.field)) {
      return ok(undefined);
    }

    const persistedAsGenerated = isPersistedAsGeneratedColumn(input.field);
    if (persistedAsGenerated.isErr()) return err(persistedAsGenerated.error);
    if (persistedAsGenerated.value) {
      // Generated columns compute automatically; do not backfill via UPDATE...FROM.
      return ok(undefined);
    }

    if (this.db !== this.metaDb && isSystemUserField(input.field)) {
      return (
        await this.executeSyncMany(context, {
          table: input.table,
          fields: [input.field],
        })
      ).map(() => undefined);
    }

    const db = this.resolveDb(context);
    await this.disableJitInTransaction(db, context);
    const fieldId = input.field.id();

    this.logger.debug('computed:backfill:start', {
      tableId: input.table.id().toString(),
      fieldId: fieldId.toString(),
      fieldType: input.field.type().toString(),
    });

    return safeTry<void, DomainError>(
      async function* (this: ComputedFieldBackfillService) {
        yield* await this.ensurePhysicalColumnTypes(context, db, input.table, [input.field]);

        // Build SELECT query for the computed field without dirty filter
        // This will select all records in the table
        const builder = new ComputedTableRecordQueryBuilder(db, {
          typeValidationStrategy: this.typeValidationStrategy,
          formulaCompileBudget: this.formulaCompileBudget,
          forceLookupArrayOutput: true,
          resolveSystemUserSnapshotsFromUsers: true,
          allowFullTableSetBasedRollups: true,
          conditionalQuery: this.runtimeConfig.conditionalQuery,
        })
          .from(input.table)
          .select([fieldId]);
        // Note: NOT calling .withDirtyFilter() - we want all records

        // Prepare may load foreign tables for lookup/rollup fields
        yield* await builder.prepare({
          context,
          tableRepository: this.tableRepository,
        });

        const selectQuery = yield* builder.build();
        this.warnDanglingFieldReferences(builder, {
          tableId: input.table.id().toString(),
          fieldId: fieldId.toString(),
        });

        // Build UPDATE using UpdateFromSelectBuilder
        // Without dirtyFilter, it will update all records
        const updateBuilder = new UpdateFromSelectBuilder(db);
        const compiled = yield* updateBuilder.build({
          table: input.table,
          fieldIds: [fieldId],
          selectQuery,
          // Note: NOT passing dirtyFilter - update all records
        });

        yield* checkFormulaSqlBudget(
          compiled.sql,
          { ...this.formulaCompileBudget, mode: 'observe' },
          0
        );

        this.logger.debug(`computed:backfill:sql\n${compiled.sql}`, {
          tableId: input.table.id().toString(),
          fieldId: fieldId.toString(),
          parameters: compiled.parameters,
        });

        // Execute the UPDATE
        try {
          const { numAffectedRows, numChangedRows } = await db.executeQuery(compiled);

          this.logger.debug('computed:backfill:done', {
            tableId: input.table.id().toString(),
            fieldId: fieldId.toString(),
            numAffectedRows,
            numChangedRows,
          });
        } catch (error) {
          const dbFieldName = input.field.dbFieldName().andThen((n) => n.value());
          return err(
            domainError.infrastructure({
              message: `Failed to backfill computed field ${fieldId.toString()} (dbFieldName=${dbFieldName.isOk() ? dbFieldName.value : 'unknown'}, table=${input.table.id().toString()}): ${error instanceof Error ? error.message : String(error)}`,
            })
          );
        }

        return ok(undefined);
      }.bind(this)
    );
  }

  /**
   * Complete copied tables synchronously in native field dependency order.
   *
   * With `serializeWithWriters` the completion owns a data transaction, locks all
   * copied tables exclusive before reading, and only then computes. A writer that
   * starts meanwhile waits for the completion rather than committing a row version
   * this completion already read (T8883 base duplicate finalization).
   */
  async executeSyncTables(
    context: IExecutionContext,
    input: {
      tables: ReadonlyArray<Table>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
      serializeWithWriters?: boolean;
    }
  ): Promise<Result<void, DomainError>> {
    if (input.tables.length === 0) return ok(undefined);
    if (isBackfillCancelled(context)) return err(backfillCancelledError());
    if (!input.serializeWithWriters) {
      return this.executeSyncTablesInCallerTransaction(context, input);
    }
    return this.unitOfWork.withTransaction(
      context,
      async (transactionContext) => {
        try {
          await lockTablesForWriters(this.resolveDb(transactionContext), input.tables);
        } catch (error) {
          return err(
            domainError.infrastructure({
              code: 'computed.backfill_table_lock_failed',
              message: `Failed to lock copied tables for computed backfill: ${
                error instanceof Error ? error.message : String(error)
              }`,
              cause: error instanceof Error ? error : undefined,
            })
          );
        }
        return this.executeSyncTablesInCallerTransaction(transactionContext, input);
      },
      { scope: 'data' }
    );
  }

  private async executeSyncTablesInCallerTransaction(
    context: IExecutionContext,
    input: {
      tables: ReadonlyArray<Table>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
    }
  ): Promise<Result<void, DomainError>> {
    const firstTable = input.tables[0];
    if (!firstTable) return ok(undefined);

    return safeTry<void, DomainError>(
      async function* (this: ComputedFieldBackfillService) {
        if (isBackfillCancelled(context)) return err(backfillCancelledError());
        const tablesById = new Map(input.tables.map((table) => [table.id().toString(), table]));
        const changedFieldIds: FieldId[] = [];
        for (const table of input.tables) {
          const systemFields: Field[] = [];
          for (const field of table.getFields()) {
            changedFieldIds.push(field.id());
            if (!isComputedFieldType(field.type().toString())) systemFields.push(field);
          }
          // System snapshots can be inputs to formulas. Preserve the existing
          // eligibility/generated-column rules before evaluating their dependents.
          if (isBackfillCancelled(context)) return err(backfillCancelledError());
          yield* await this.executeSyncMany(context, {
            table,
            fields: systemFields,
            skipDistinctFilter: input.skipDistinctFilter,
            includeOneManyTwoWay: input.includeOneManyTwoWay,
          });
          if (isBackfillCancelled(context)) return err(backfillCancelledError());
        }

        // Reuse the native field planner: a valid field DAG can revisit a table
        // (A -> B -> A), so neither source order nor a table-level sort suffices.
        const plan = yield* await this.computedUpdatePlanner.planStage(
          {
            baseId: firstTable.baseId(),
            seedTableId: firstTable.id(),
            seedRecordIds: [],
            extraSeedRecords: [],
            changedFieldIds,
            changeType: 'update',
            cyclePolicy: 'skip',
          },
          context,
          {
            includeComputedSeedFields: true,
            tableProvisionStates: ['ready'],
            scopedPendingTableIds: input.tables.map((table) => table.id()),
          }
        );
        if (isBackfillCancelled(context)) return err(backfillCancelledError());
        for (const step of plan.steps) {
          const table = tablesById.get(step.tableId.toString());
          // Retained cross-base references are read dependencies, never copy targets.
          if (!table) continue;
          const fields: Field[] = [];
          for (const fieldId of step.fieldIds) {
            fields.push(yield* table.getField((field) => field.id().equals(fieldId)));
          }
          if (isBackfillCancelled(context)) return err(backfillCancelledError());
          yield* await this.executeSyncMany(context, {
            table,
            fields,
            skipDistinctFilter: input.skipDistinctFilter,
            includeOneManyTwoWay: input.includeOneManyTwoWay,
          });
          if (isBackfillCancelled(context)) return err(backfillCancelledError());
        }
        return ok(undefined);
      }.bind(this)
    );
  }

  /** Execute backfill for multiple fields synchronously. */
  async executeSyncMany(
    context: IExecutionContext,
    input: {
      table: Table;
      fields: ReadonlyArray<Field>;
      skipDistinctFilter?: boolean;
      includeOneManyTwoWay?: boolean;
      recordBatch?: {
        cursor?: string;
        size: number;
      };
    }
  ): Promise<Result<ComputedFieldBackfillBatchResult, DomainError>> {
    const computedFields = input.fields.filter((f) =>
      this.needsBackfill(f, input.includeOneManyTwoWay)
    );
    if (computedFields.length === 0) {
      return ok({ fields: [] });
    }

    // The async worker resolves task fields from the table snapshot it loaded, so a
    // link field whose storage column was dropped by a concurrent field deletion
    // (DROP COLUMN commits outside the metadata transaction) can still be requested
    // here. Re-probe the physical columns and skip the vanished fields instead of
    // failing the whole backfill with 42703 and dead-lettering the task (T7710).
    const backfillableResult = await this.collectBackfillFields(context, {
      table: input.table,
      fields: computedFields,
      includeOneManyTwoWay: input.includeOneManyTwoWay,
    });
    if (backfillableResult.isErr()) return err(backfillableResult.error);
    const backfillableFields = backfillableResult.value;

    const filtered: Field[] = [];
    for (const field of backfillableFields) {
      const persistedAsGenerated = isPersistedAsGeneratedColumn(field);
      if (persistedAsGenerated.isErr()) return err(persistedAsGenerated.error);
      if (!persistedAsGenerated.value) filtered.push(field);
    }
    if (filtered.length === 0) return ok({ fields: [] });

    if (this.db !== this.metaDb && filtered.some(isSystemUserField) && !input.recordBatch) {
      // Complete each field stage before its dependents can read rows in later batches.
      for (const fields of planBackfillFieldChunks(input.table, filtered)) {
        if (!fields.some(isSystemUserField)) {
          const result = await this.executeSyncMany(context, { ...input, fields });
          if (result.isErr()) return err(result.error);
          continue;
        }
        let cursor: string | undefined;
        let hasMore: boolean;
        do {
          const result = await this.executeSyncMany(context, {
            ...input,
            fields,
            recordBatch: { cursor, size: SYSTEM_USER_BACKFILL_BATCH_SIZE },
          });
          if (result.isErr()) return err(result.error);
          cursor = result.value.batch?.lastRecordId;
          hasMore = result.value.batch?.hasMore ?? false;
        } while (hasMore);
      }
      return ok({ fields: filtered });
    }

    const db = this.resolveDb(context);
    await this.disableJitInTransaction(db, context);
    const fieldIds = filtered.map((f) => f.id());

    this.logger.debug('computed:backfillMany:start', {
      tableId: input.table.id().toString(),
      fieldIds: fieldIds.map((id) => id.toString()),
    });

    return safeTry<ComputedFieldBackfillBatchResult, DomainError>(
      async function* (this: ComputedFieldBackfillService) {
        yield* await this.ensurePhysicalColumnTypes(context, db, input.table, filtered);

        let batchProgress: ComputedFieldBackfillBatchResult['batch'];
        let batchRecordIds: RecordId[] | undefined;
        if (input.recordBatch) {
          const tableName = yield* input.table.dbTableName().andThen((name) => name.value());
          const size = Math.max(1, Math.trunc(input.recordBatch.size));
          try {
            let recordQuery = db
              .selectFrom(`${tableName} as backfill_source` as keyof DynamicDB)
              .select(sql<string>`backfill_source.__id`.as('__id'));
            if (input.recordBatch.cursor) {
              recordQuery = recordQuery.where(
                sql<boolean>`backfill_source.__id > ${input.recordBatch.cursor}`
              );
            }
            const rows = await recordQuery
              .orderBy(sql.ref('backfill_source.__id'))
              .limit(size + 1)
              .execute();
            const hasMore = rows.length > size;
            const recordIdResults = rows
              .slice(0, size)
              .map((row) => RecordId.create(String((row as { __id: unknown }).__id)));
            const invalidRecordId = recordIdResults.find((result) => result.isErr());
            if (invalidRecordId?.isErr()) return err(invalidRecordId.error);
            batchRecordIds = recordIdResults.map((result) => result._unsafeUnwrap());
            batchProgress = {
              recordCount: batchRecordIds.length,
              lockedRecordCount: 0,
              lastRecordId: batchRecordIds.at(-1)?.toString(),
              hasMore,
            };
          } catch (error) {
            return err(
              domainError.infrastructure({
                message: `Failed to select field backfill record batch (table=${input.table.id().toString()}): ${error instanceof Error ? error.message : String(error)}`,
              })
            );
          }

          if (batchRecordIds.length === 0) {
            return ok({ fields: filtered, batch: batchProgress });
          }
        }

        const systemUserSnapshots = yield* await this.loadSystemUserSnapshots(
          context,
          db,
          input.table,
          filtered,
          batchRecordIds
        );

        const fieldChunks = planBackfillFieldChunks(input.table, filtered);
        const batchStatements: FieldChunkStatement[] = [];
        for (let index = 0; index < fieldChunks.length; index += 1) {
          const fields = fieldChunks[index]!;
          const chunkFieldIds = fields.map((f) => f.id());

          const builder = new ComputedTableRecordQueryBuilder(db, {
            typeValidationStrategy: this.typeValidationStrategy,
            formulaCompileBudget: this.formulaCompileBudget,
            forceLookupArrayOutput: true,
            resolveSystemUserSnapshotsFromUsers: true,
            systemUserSnapshots,
            allowFullTableSetBasedRollups: true,
            conditionalQuery: this.runtimeConfig.conditionalQuery,
          })
            .from(input.table)
            .select(chunkFieldIds);
          if (batchRecordIds) {
            builder.where(RecordByIdsSpec.create(batchRecordIds));
          }

          yield* await builder.prepare({
            context,
            tableRepository: this.tableRepository,
          });

          const selectQuery = yield* builder.build();
          this.warnDanglingFieldReferences(builder, {
            tableId: input.table.id().toString(),
            fieldIds: chunkFieldIds.map((id) => id.toString()),
          });

          const updateBuilder = new UpdateFromSelectBuilder(db);
          const compiled = yield* updateBuilder.build({
            table: input.table,
            fieldIds: chunkFieldIds,
            selectQuery,
            skipDistinctFilter: input.skipDistinctFilter,
            countChangedFieldsForVersion: fields.length > 1,
          });
          // Apply the fusion cap to each SQL statement, not to the outbox task's field set.
          yield* checkFormulaSqlBudget(
            compiled.sql,
            { ...this.formulaCompileBudget, mode: 'observe' },
            fields.length > 1 ? undefined : 0
          );

          this.logger.debug('computed:backfillMany:sql', {
            tableId: input.table.id().toString(),
            fieldCount: chunkFieldIds.length,
            chunkIndex: index,
            chunkCount: fieldChunks.length,
            sql: compiled.sql,
          });

          if (batchRecordIds) {
            batchStatements.push({ fields, query: compiled });
          } else {
            yield* await this.runFieldChunk(db, input.table, { fields, query: compiled });
          }
        }

        // A batch runs alongside record writes and takes no computed lock, so a value it
        // overwrites is not computed again. It locks its rows last: the steps above read the
        // metadata database, and record writes should not wait for that. A row changed in the
        // meantime keeps the user its own write stored, which wins over the snapshots.
        if (batchRecordIds && batchProgress) {
          batchProgress.lockedRecordCount = yield* await this.lockRecordBatch(
            db,
            input.table,
            batchRecordIds
          );
          for (const statement of batchStatements) {
            yield* await this.runFieldChunk(db, input.table, statement);
          }
        }

        this.logger.debug('computed:backfillMany:done', {
          tableId: input.table.id().toString(),
          fieldCount: fieldIds.length,
        });

        return ok({ fields: filtered, batch: batchProgress });
      }.bind(this)
    );
  }

  private async lockRecordBatch(
    db: Kysely<DynamicDB>,
    table: Table,
    recordIds: ReadonlyArray<RecordId>
  ): Promise<Result<number, DomainError>> {
    const tableName = table.dbTableName().andThen((name) => name.value());
    if (tableName.isErr()) return err(tableName.error);
    try {
      const { rows } = await db.executeQuery<{ locked: number | string | bigint }>(
        buildRecordRowLockQuery(db, tableName.value, {
          recordIds: recordIds.map((recordId) => recordId.toString()),
        })
      );
      return ok(Number(rows[0]!.locked));
    } catch (error) {
      const pgCode = pgErrorCode(error);
      return err(
        domainError.infrastructure({
          message: `Failed to lock records for field backfill (table=${table.id().toString()}): ${error instanceof Error ? error.message : String(error)}`,
          ...(pgCode ? { details: { pgCode } } : {}),
        })
      );
    }
  }

  private async runFieldChunk(
    db: Kysely<DynamicDB>,
    table: Table,
    { fields, query }: FieldChunkStatement
  ): Promise<Result<void, DomainError>> {
    try {
      await db.executeQuery(query);
      return ok(undefined);
    } catch (error) {
      const fieldDetails = fields
        .map((f) => {
          const dbName = f.dbFieldName().andThen((n) => n.value());
          return `${f.id().toString()}(dbFieldName=${dbName.isOk() ? dbName.value : 'unknown'})`;
        })
        .join(', ');
      const pgCode = pgErrorCode(error);
      return err(
        domainError.infrastructure({
          // 42703 (undefined_column) means the physical schema is behind the
          // metadata, which the idempotent schema operation repair recreates.
          ...(pgCode === '42703' ? { code: 'db.undefined_column' } : {}),
          message: `Failed to backfill computed fields [${fieldDetails}] (table=${table.id().toString()}): ${error instanceof Error ? error.message : String(error)}`,
          ...(pgCode ? { details: { pgCode } } : {}),
        })
      );
    }
  }

  /** Load only profiles referenced by this data-plane batch; users never lives in BYODB. */
  private async loadSystemUserSnapshots(
    context: IExecutionContext,
    db: Kysely<DynamicDB>,
    table: Table,
    fields: ReadonlyArray<Field>,
    recordIds: ReadonlyArray<RecordId> | undefined
  ): Promise<Result<RawBuilder<unknown> | undefined, DomainError>> {
    if (this.db === this.metaDb) return ok(undefined);
    const systemFields = fields.filter(isSystemUserField);
    if (systemFields.length === 0) return ok(undefined);
    if (!recordIds?.length) {
      return err(
        domainError.infrastructure({ message: 'System user backfill requires a record batch' })
      );
    }
    const tableName = table.dbTableName().andThen((name) => name.value());
    if (tableName.isErr()) return err(tableName.error);
    const columns = [
      ...new Set(
        systemFields.map((field) =>
          field.type().equals(FieldType.createdBy()) ? '__created_by' : '__last_modified_by'
        )
      ),
    ];
    try {
      const { rows } = await sql<{ user_id: string | null }>`
        SELECT DISTINCT unnest(ARRAY[${sql.join(columns.map((column) => sql.ref(`s.${column}`)))}]) AS user_id
        FROM ${sql.table(tableName.value)} AS s
        WHERE s.__id IN (${sql.join(recordIds.map((id) => sql`${id.toString()}`))})
      `.execute(db);
      const ids: string[] = [];
      for (const row of rows) {
        if (row.user_id) ids.push(row.user_id);
      }
      const users = ids.length
        ? await resolvePostgresDbOrTx(this.metaDb, context, 'meta')
            .selectFrom('users')
            .select(['id', 'name', 'email'])
            .where('id', 'in', ids)
            .execute()
        : [];
      const snapshots: Record<string, { id: string; title: string; email: string | null }> =
        Object.create(null);
      for (const user of users) {
        snapshots[user.id] = { id: user.id, title: user.name ?? user.id, email: user.email };
      }
      return ok(sql`${JSON.stringify(snapshots)}::jsonb`);
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to load system user snapshots: ${error instanceof Error ? error.message : String(error)}`,
        })
      );
    }
  }

  /**
   * Check if a field requires backfill when added to a table.
   * This includes computed fields (formula, lookup, rollup, etc.) and
   * link fields (which store JSONB values derived from FK/junction relationships).
   */
  private needsBackfill(field: Field, includeOneManyTwoWay = false): boolean {
    if (
      (field.type().equals(FieldType.lastModifiedTime()) ||
        field.type().equals(FieldType.lastModifiedBy())) &&
      hasTrackedFieldIds(field) &&
      field.trackedFieldIds().length > 0
    ) {
      return false;
    }

    // Computed fields (formula, lookup, rollup, conditionalLookup, conditionalRollup)
    const specResult = Field.specs().isComputed().build();
    if (specResult.isOk() && specResult.value.isSatisfiedBy(field)) {
      return true;
    }
    // Link fields store JSONB values computed from FK/junction relationships.
    // When a symmetric link field is created (oneWay -> twoWay), it needs
    // backfill to populate its JSONB column from the existing relationship data.
    if (field.type().equals(FieldType.link())) {
      const linkField = field as unknown as LinkField;
      if (linkField.relationship().toString() === 'oneMany' && !linkField.isOneWay()) {
        return includeOneManyTwoWay;
      }
      return true;
    }
    return false;
  }

  private async collectBackfillFields(
    context: IExecutionContext,
    input: {
      table: Table;
      fields: ReadonlyArray<Field>;
      includeOneManyTwoWay?: boolean;
    }
  ): Promise<Result<Field[], DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<Field[], DomainError>(async function* () {
      const fields: Field[] = [];
      for (const field of input.fields) {
        if (!service.needsBackfill(field, input.includeOneManyTwoWay)) {
          continue;
        }
        if (field.type().toString() !== 'link') {
          fields.push(field);
          continue;
        }

        const linkField = field as unknown as LinkField;
        const relationship = linkField.relationship().toString();
        // The field's own storage column is the UPDATE's SET target. Delete and repair
        // schema paths can drop it independently of the join columns, so probe it too.
        const valueColumnLocation = yield* input.table
          .dbTableName()
          .andThen((dbTableName) => dbTableName.split({ defaultSchema: null }));
        const valueColumn = yield* resolveColumnName(field);
        const valueColumnExists = yield* await service.columnExists(
          context,
          valueColumnLocation.schema,
          valueColumnLocation.tableName,
          valueColumn
        );
        if (!valueColumnExists) {
          service.logger.debug('computed:backfillMany:skip_missing_link_value_column', {
            tableId: input.table.id().toString(),
            fieldId: field.id().toString(),
            valueColumn,
          });
          continue;
        }
        const isTwoWayOneMany = relationship === 'oneMany' && !linkField.isOneWay();
        const usesJunctionTable =
          relationship === 'manyMany' || (relationship === 'oneMany' && linkField.isOneWay());
        const { schema, tableName } = yield* linkField
          .fkHostTableName()
          .split({ defaultSchema: null });
        let resolvedSchema = schema;
        let resolvedTableName = tableName;

        if (usesJunctionTable) {
          const selfKeyColumn = yield* linkField.selfKeyNameString();
          const foreignKeyColumn = yield* linkField.foreignKeyNameString();
          const selfKeyExists = yield* await service.columnExists(
            context,
            resolvedSchema,
            resolvedTableName,
            selfKeyColumn
          );
          const foreignKeyExists = yield* await service.columnExists(
            context,
            resolvedSchema,
            resolvedTableName,
            foreignKeyColumn
          );
          if (!selfKeyExists || !foreignKeyExists) {
            service.logger.debug('computed:backfillMany:skip_missing_junction_columns', {
              tableId: input.table.id().toString(),
              fieldId: field.id().toString(),
              resolvedSchema,
              resolvedTableName,
              selfKeyColumn,
              foreignKeyColumn,
            });
            continue;
          }

          if (linkField.hasOrderColumn()) {
            const orderColumn = yield* linkField.orderColumnName();
            const orderColumnExists = yield* await service.columnExists(
              context,
              resolvedSchema,
              resolvedTableName,
              orderColumn
            );
            if (!orderColumnExists) {
              service.logger.debug('computed:backfillMany:skip_missing_order_column', {
                tableId: input.table.id().toString(),
                fieldId: field.id().toString(),
                orderColumn,
              });
              continue;
            }
          }

          fields.push(field);
          continue;
        }

        if (relationship === 'manyOne' || relationship === 'oneOne') {
          const selfKeyColumn = yield* linkField.selfKeyNameString();
          const foreignKeyColumn = yield* linkField.foreignKeyNameString();
          const joinColumn =
            foreignKeyColumn !== '__id'
              ? foreignKeyColumn
              : selfKeyColumn !== '__id'
                ? selfKeyColumn
                : undefined;

          if (joinColumn) {
            const joinColumnExists = yield* await service.columnExists(
              context,
              resolvedSchema,
              resolvedTableName,
              joinColumn
            );
            if (!joinColumnExists) {
              service.logger.debug('computed:backfillMany:skip_missing_link_join_column', {
                tableId: input.table.id().toString(),
                fieldId: field.id().toString(),
                resolvedSchema,
                resolvedTableName,
                joinColumn,
                relationship,
              });
              continue;
            }
          }

          fields.push(field);
          continue;
        }

        const selfKeyColumn = yield* linkField.selfKeyNameString();
        if (selfKeyColumn !== '__id') {
          let selfKeyExistsResult = yield* await service.columnExists(
            context,
            resolvedSchema,
            resolvedTableName,
            selfKeyColumn
          );

          if (!selfKeyExistsResult && isTwoWayOneMany) {
            let oneManyForeignLocation = {
              schema: (linkField.baseId() ?? input.table.baseId()).toString(),
              tableName: linkField.foreignTableId().toString(),
            };

            const foreignTableSpec = TableByIdSpec.create(linkField.foreignTableId());
            const foreignTableResult = await service.tableRepository.findOne(
              context,
              foreignTableSpec
            );
            if (foreignTableResult.isOk()) {
              const dbTableNameResult = foreignTableResult.value
                .dbTableName()
                .andThen((name) => name.split({ defaultSchema: null }));
              if (dbTableNameResult.isOk()) {
                oneManyForeignLocation = {
                  schema: dbTableNameResult.value.schema ?? oneManyForeignLocation.schema,
                  tableName: dbTableNameResult.value.tableName,
                };
              }
            }

            const isFallbackDifferent =
              oneManyForeignLocation.schema !== resolvedSchema ||
              oneManyForeignLocation.tableName !== resolvedTableName;
            if (isFallbackDifferent) {
              const fallbackExistsResult = yield* await service.columnExists(
                context,
                oneManyForeignLocation.schema,
                oneManyForeignLocation.tableName,
                selfKeyColumn
              );
              if (fallbackExistsResult) {
                selfKeyExistsResult = true;
                resolvedSchema = oneManyForeignLocation.schema;
                resolvedTableName = oneManyForeignLocation.tableName;
              }
            }
          }

          if (!selfKeyExistsResult) {
            service.logger.debug('computed:backfillMany:skip_missing_self_key_column', {
              tableId: input.table.id().toString(),
              fieldId: field.id().toString(),
              selfKeyColumn,
            });
            continue;
          }
        }

        if (isTwoWayOneMany && linkField.hasOrderColumn()) {
          const orderColumn = yield* linkField.orderColumnName();
          const columnExistsResult = yield* await service.columnExists(
            context,
            resolvedSchema,
            resolvedTableName,
            orderColumn
          );
          if (!columnExistsResult) {
            service.logger.debug('computed:backfillMany:skip_missing_order_column', {
              tableId: input.table.id().toString(),
              fieldId: field.id().toString(),
              orderColumn,
            });
            continue;
          }
        }

        if (isTwoWayOneMany) {
          const foreignKeyColumn = yield* linkField.foreignKeyNameString();
          const foreignKeyExistsResult = yield* await service.columnExists(
            context,
            resolvedSchema,
            resolvedTableName,
            foreignKeyColumn
          );
          if (!foreignKeyExistsResult) {
            service.logger.debug('computed:backfillMany:skip_missing_foreign_key_column', {
              tableId: input.table.id().toString(),
              fieldId: field.id().toString(),
              resolvedSchema,
              resolvedTableName,
              foreignKeyColumn,
            });
            continue;
          }
        }

        fields.push(field);
      }

      return ok(fields);
    });
  }

  private async ensurePhysicalColumnTypes(
    _context: IExecutionContext,
    db: Kysely<DynamicDB>,
    table: Table,
    fields: ReadonlyArray<Field>
  ): Promise<Result<void, DomainError>> {
    const locationResult = table
      .dbTableName()
      .andThen((dbTableName) => dbTableName.split({ defaultSchema: null }));
    if (locationResult.isErr()) return err(locationResult.error);
    const { schema, tableName } = locationResult.value;
    const schemaName = schema ?? 'public';
    const introspector = new PostgresSchemaIntrospector(db as unknown as Kysely<V1TeableDatabase>);
    const quoteIdent = (value: string) => `"${value.replaceAll('"', '""')}"`;

    for (const field of fields) {
      if (!field.type().equals(FieldType.formula())) {
        continue;
      }
      const columnNameResult = resolveColumnName(field);
      if (columnNameResult.isErr()) return err(columnNameResult.error);
      const expectedTypeResult = resolveColumnType(field);
      if (expectedTypeResult.isErr()) return err(expectedTypeResult.error);
      const columnName = columnNameResult.value;
      const expectedType = String(expectedTypeResult.value);
      const columnResult = await introspector.getColumn(schema, tableName, columnName);
      if (columnResult.isErr()) return err(columnResult.error);
      const column = columnResult.value;
      if (!column || column.isGenerated) continue;
      const currentType = normalizePgColumnType(column.dataType);
      const expectedNormalized = normalizePgColumnType(expectedType);
      const isNumeric =
        currentType === 'double precision' ||
        currentType === 'float8' ||
        currentType === 'real' ||
        currentType === 'numeric' ||
        currentType === 'integer' ||
        currentType === 'int4' ||
        currentType === 'bigint' ||
        currentType === 'int8';
      if (!isNumeric || expectedNormalized !== 'text') {
        continue;
      }

      const alterSql = `ALTER TABLE ${quoteIdent(schemaName)}.${quoteIdent(tableName)} ALTER COLUMN ${quoteIdent(columnName)} TYPE ${expectedType} USING NULL::${expectedType}`;
      try {
        await sql.raw(alterSql).execute(db);
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to align computed column type [${field.id().toString()}(dbFieldName=${columnName})] (table=${table.id().toString()}): ${error instanceof Error ? error.message : String(error)}`,
          })
        );
      }
    }

    return ok(undefined);
  }

  private async columnExists(
    context: IExecutionContext,
    schema: string | null,
    tableName: string,
    columnName: string
  ): Promise<Result<boolean, DomainError>> {
    const db = this.resolveDb(context);
    try {
      const schemaName = schema ?? 'public';
      const result = await sql<{ exists: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = ${schemaName}
          AND table_name = ${tableName}
          AND column_name = ${columnName}
        ) as exists
      `.execute(db);
      return ok(result.rows[0]?.exists ?? false);
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to check column existence for ${schema ?? 'public'}.${tableName}.${columnName}: ${error instanceof Error ? error.message : String(error)}`,
        })
      );
    }
  }

  /**
   * Undo restores the source field first and its dependent fields afterwards.
   * When the source backfill is deferred to the outbox (table over the hybrid
   * threshold), the dependent's inline backfill reads the still-empty column
   * and nothing recomputes it once the source is written (T8884).
   *
   * Queue a repair of the dependent behind the outstanding source backfill.
   * This runs inside the dependent's restore transaction, so the gated task is
   * invisible until the restore (and its cleared field error) commits, and its
   * claim is held until the source task is gone. Inline work still runs: the
   * repair is what converges the value after the source finishes. A source
   * whose backfill is not deferred schedules nothing, so small tables keep
   * their existing inline behavior.
   */
  private async enqueueDependentRepairs(
    context: IExecutionContext,
    table: Table,
    fields: ReadonlyArray<Field>
  ): Promise<Result<void, DomainError>> {
    // Only the restore side needs this ordering; redo deletes again and can
    // legitimately run while a table is still provisioning.
    if (context.undoRedo?.mode !== 'undo' || fields.length === 0) return ok(undefined);

    const baseId = table.baseId().toString();
    const tableId = table.id().toString();
    for (const field of fields) {
      const gates: Array<{
        runId: string;
        taskId: string;
        sourceTableId: string;
        sourceFieldId: string;
      }> = [];
      let qualifyingSources = 0;
      for (const source of resolveSourceRefs(field, tableId)) {
        const sourceTableIdResult = TableId.create(source.tableId);
        if (sourceTableIdResult.isErr()) continue;
        let sourceTable: Table;
        if (source.tableId === tableId) {
          sourceTable = table;
        } else {
          const sourceTableResult = await this.tableRepository.findOne(
            context,
            TableByIdSpec.create(sourceTableIdResult.value)
          );
          // A table mid-restore or already gone has no deferred backfill to wait for.
          if (sourceTableResult.isErr()) continue;
          sourceTable = sourceTableResult.value;
        }
        const sourceFieldResult = sourceTable.getField(
          (candidate) => candidate.id().toString() === source.fieldId
        );
        // Only a computed source column can be left empty by deferred work.
        if (sourceFieldResult.isErr() || !sourceFieldResult.value.computed().toBoolean()) continue;

        const outstanding = await this.outbox.findOutstandingFieldBackfillTask(
          { baseId, tableId: source.tableId, fieldIds: [source.fieldId] },
          context
        );
        if (outstanding.isErr()) return err(outstanding.error);
        // A queued source row is authoritative even when its table is small: a
        // gated repair of the upstream field is still work that can leave this
        // column empty. The async check only decides whether a source without
        // queued work still needs a fresh repair.
        if (!outstanding.value && !(await this.shouldUseAsyncMode(context, sourceTable))) {
          continue;
        }
        qualifyingSources += 1;
        if (outstanding.value) {
          const taskId = outstanding.value.taskIds[0]!;
          for (const runId of outstanding.value.runIds) {
            gates.push({
              runId,
              taskId,
              sourceTableId: source.tableId,
              sourceFieldId: source.fieldId,
            });
          }
        }
      }

      // A field with no deferred source has nothing to repair; inline restores
      // and redo keep their existing behavior.
      if (qualifyingSources === 0) continue;

      // One repair per restored field: it waits for every source chain it
      // reads, so a multi-source lookup cannot be recomputed while any of its
      // sources is still being rewritten.
      const gateRunIds = [...new Set(gates.map((gate) => gate.runId))];
      const taskInput = buildFieldBackfillTaskInput({
        baseId: table.baseId(),
        tableId: table.id(),
        fieldIds: [field.id()],
        hasher: this.hasher,
        runId: generatePrefixedId('bfr', 16),
        dependentRepair: true,
        ...(gates.length > 0
          ? {
              predecessorTaskId: gates[0]!.taskId,
              dependentGateRunIds: gateRunIds,
            }
          : {}),
      });
      const enqueued = await this.outbox.enqueueFieldBackfill(taskInput, context);
      if (enqueued.isErr()) return err(enqueued.error);
      this.logger.info('computed:backfill:queued_dependent_after_deferred_backfill', {
        taskId: enqueued.value.taskId,
        tableId,
        fieldId: field.id().toString(),
        ...(gates.length > 0
          ? {
              dependentGateRunIds: gateRunIds,
              sources: gates.map(({ sourceTableId, sourceFieldId }) => ({
                sourceTableId,
                sourceFieldId,
              })),
            }
          : {}),
      });
    }
    return ok(undefined);
  }

  async assessComputationRisk(
    context: IExecutionContext,
    table: Table,
    field: Field,
    sourceTable?: Table
  ): Promise<FieldComputationRisk | undefined> {
    return this.assessRisk(context, table, field, sourceTable, async (target) => {
      const estimate = await this.readRiskRowCount(context, target, false);
      if (estimate === undefined) throw new Error('Computed field risk evidence unavailable');
      return estimate ?? undefined;
    });
  }

  private async assessRisk(
    context: IExecutionContext,
    table: Table,
    field: Field,
    sourceTable: Table | undefined,
    estimateRowCount: (table: Table) => Promise<number | undefined>
  ): Promise<FieldComputationRisk | undefined> {
    return assessFieldComputationRisk({
      table,
      field,
      sourceTable,
      strategy: this.config.mode === 'sync' ? 'standard' : 'bounded',
      estimateRowCount,
      readIndexCoverage: (target, columns) =>
        this.tryRiskRead(context, async (readContext) =>
          ok(
            await readFieldRiskIndexCoverage(
              resolvePostgresDbOrTx(this.db, readContext),
              target,
              columns
            )
          )
        ),
      readFrequentWrites: (target, fieldIds) =>
        this.tryRiskRead(context, async (readContext) =>
          ok(
            await readFrequentFieldWrites(
              resolvePostgresDbOrTx(this.db, readContext),
              target,
              fieldIds
            )
          )
        ),
    });
  }

  private async assessBackfillRisk(
    context: IExecutionContext,
    table: Table,
    field: Field,
    estimateRowCount: (table: Table) => Promise<number | undefined>
  ) {
    if (!isFieldRiskCandidate(field.type().toString())) return undefined;
    const sourceId = conditionalRiskSourceTableId(field);
    const sourceTable =
      sourceId && sourceId !== table.id().toString()
        ? await this.tryRiskRead(
            context,
            async (readContext) => {
              const id = TableId.create(sourceId);
              if (id.isErr()) return err(id.error);
              return this.tableRepository.findOne(readContext, TableByIdSpec.create(id.value));
            },
            'meta'
          )
        : undefined;
    return this.assessRisk(context, table, field, sourceTable, estimateRowCount);
  }

  /** Hybrid mode additionally defers expensive per-row calculations below its row threshold. */
  private async shouldUseAsyncMode(
    context: IExecutionContext,
    table: Table,
    fields: ReadonlyArray<Field> = []
  ): Promise<boolean> {
    if (this.config.mode === 'sync') {
      return false;
    }

    if (this.config.mode === 'async') {
      return true;
    }

    const rowCountEstimate = await this.estimateTableRowCount(context, table, true);
    if (rowCountEstimate !== undefined && rowCountEstimate > this.config.hybridThreshold)
      return true;
    if (fields.length) {
      const estimates = new Map([[table.id().toString(), Promise.resolve(rowCountEstimate)]]);
      const estimateRows = (target: Table) => {
        const id = target.id().toString();
        const cached = estimates.get(id);
        if (cached) return cached;
        const pending = this.estimateTableRowCount(context, target);
        estimates.set(id, pending);
        return pending;
      };
      for (const field of fields) {
        if (await this.assessBackfillRisk(context, table, field, estimateRows)) return true;
      }
    }
    if (rowCountEstimate !== undefined) return false;

    const fallbackToAsync = hasUnitOfWorkTransaction(context);
    this.logger.warn('computed:backfill:row_count_estimate_unavailable', {
      tableId: table.id().toString(),
      mode: this.config.mode,
      fallback: fallbackToAsync ? 'async' : 'sync',
      inTransaction: fallbackToAsync,
    });
    return fallbackToAsync;
  }

  private async estimateTableRowCount(
    context: IExecutionContext,
    table: Table,
    unanalyzedTableAsEmpty = false
  ): Promise<number | undefined> {
    return (await this.readRiskRowCount(context, table, unanalyzedTableAsEmpty)) ?? undefined;
  }

  private readRiskRowCount(
    context: IExecutionContext,
    table: Table,
    unanalyzedTableAsEmpty: boolean
  ): Promise<number | null | undefined> {
    // Null is a successful read without statistics. The savepoint returns undefined on failure.
    return this.tryRiskRead(context, async (readContext) => {
      const estimate = await estimateFieldRiskRowCount(
        resolvePostgresDbOrTx(this.db, readContext),
        table,
        unanalyzedTableAsEmpty
      );
      return ok(estimate ?? null);
    });
  }

  private async tryRiskRead<T>(
    context: IExecutionContext,
    read: (context: IExecutionContext) => Promise<Result<T, DomainError>>,
    scope: UnitOfWorkScope = 'data'
  ): Promise<T | undefined> {
    const safeRead = async (readContext: IExecutionContext): Promise<Result<T, DomainError>> => {
      try {
        return await read(readContext);
      } catch {
        return err(
          domainError.infrastructure({ message: 'Computed field risk evidence unavailable' })
        );
      }
    };
    if (
      !getPostgresTransaction(context, scope) &&
      !(scope === 'data' && hasUnitOfWorkTransaction(context))
    ) {
      return (await safeRead(context)).unwrapOr(undefined);
    }

    // The savepoint API targets the data lane. For this metadata-only read,
    // alias the existing metadata transaction locally so a split database
    // uses its own savepoint without opening another connection.
    const meta = scope === 'meta' ? getUnitOfWorkTransaction(context, 'meta') : undefined;
    const savepointContext =
      meta && (context.transactions?.data !== meta || context.transactions?.meta !== meta)
        ? { ...context, transaction: meta, transactions: { data: meta, meta } }
        : context;
    const result = await this.unitOfWork.savepoint?.(savepointContext, safeRead);
    return result?.unwrapOr(undefined);
  }

  /**
   * Resolve the database connection, using transaction if available.
   */
  private resolveDb(context: IExecutionContext): Kysely<DynamicDB> {
    const transaction = context.transaction as
      | { kind: 'unitOfWorkTransaction'; db: Transaction<DynamicDB> }
      | undefined;
    if (transaction?.kind === 'unitOfWorkTransaction' && transaction.db) {
      return transaction.db as unknown as Kysely<DynamicDB>;
    }
    return this.db as unknown as Kysely<DynamicDB>;
  }

  // Backfill joins on computed expressions (e.g. the to_jsonb-wrapped field
  // comparisons of conditional lookups) have no column statistics, so the
  // planner's inflated row estimates push statement cost past
  // jit_optimize_above_cost and each one-shot backfill UPDATE pays a ~400ms
  // LLVM compile that never amortizes. SET LOCAL is transaction-scoped, so
  // only apply it when the backfill runs on a bound transaction.
  private async disableJitInTransaction(
    db: Kysely<DynamicDB>,
    context: IExecutionContext
  ): Promise<void> {
    const transaction = context.transaction as { kind?: string } | undefined;
    if (transaction?.kind !== 'unitOfWorkTransaction') return;
    await db.executeQuery(sql.raw('SET LOCAL jit = off').compile(db));
  }

  private warnDanglingFieldReferences(
    builder: ComputedTableRecordQueryBuilder,
    logContext: Record<string, unknown>
  ): void {
    const dangling = builder.danglingFieldReferences();
    if (dangling.length === 0) return;
    this.logger.warn('computed:backfill:dangling_field_reference_degraded', {
      ...logContext,
      danglingFieldReferences: dangling,
    });
  }
}
