import {
  domainError,
  TableByIdSpec,
  TableId,
  type DomainError,
  type IExecutionContext,
  type ITableRepository,
} from '@teable/v2-core';
import type {
  ExecutablePhase1RemediationKind,
  ReconcileTableSearchVectorInput,
  TableQueryRemediationExecutor,
  TableQueryRemediationTask,
  TableSearchVectorReconciler,
} from '@teable/v2-table-query-ops';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { executeComputedIndex } from './computedIndexExecutor';
import {
  getTablePhysicalName,
  makePhysicalTableSql,
  quoteIdentifier,
  toInfrastructureError,
} from './helpers';
import { PostgresTableSearchVectorExecutor, toSearchGenerationError } from './searchVector';
import type { UnknownPostgresDatabase } from './types';

type TableMetaRow = {
  readonly base_id: string;
  readonly db_table_name: string;
};

const manualSearchVectorTaskKinds: Partial<Record<ExecutablePhase1RemediationKind, true>> = {
  create_search_access_path: true,
  rebuild_search_access_path: true,
  create_search_vector: true,
  rebuild_search_vector: true,
};
const PRODUCT_SEARCH_LARGE_TABLE_ROWS = 50_000;

export class PostgresTableQueryRemediationExecutor implements TableQueryRemediationExecutor {
  constructor(
    private readonly metaDb: Kysely<UnknownPostgresDatabase>,
    private readonly dataDb: Kysely<UnknownPostgresDatabase>,
    private readonly tableRepository?: ITableRepository,
    private readonly searchVectorReconciler?: TableSearchVectorReconciler,
    private readonly isConnectionUnavailable?: (error: unknown) => boolean
  ) {}

  async execute(
    context: IExecutionContext,
    input: {
      readonly task: TableQueryRemediationTask;
      readonly allowManualIndexExecution: boolean;
    }
  ): Promise<Result<unknown, DomainError>> {
    const task = input.task.snapshot();
    if (task.payload && typeof task.payload === 'object' && 'computedIndex' in task.payload) {
      return executeComputedIndex(this.metaDb, this.dataDb, task, input.allowManualIndexExecution);
    }
    let result: Result<unknown, DomainError>;
    try {
      result = await this.executeTask(context, input);
    } catch (error) {
      result = err(
        ((task.kind === 'rebuild_search_access_path' || task.kind === 'rebuild_search_vector') &&
          isSchemaMaintenancePayload(task.payload) &&
          this.coverageConnectionError(error)) ||
          toSearchGenerationError(error)
      );
    }
    if (
      result.isErr() &&
      manualSearchVectorTaskKinds[task.kind] &&
      result.error.code !== 'table_query_ops.search_maintenance_deferred' &&
      (result.error.code === 'table_query_ops.search_target_changed' ||
        task.attempts >= task.maxAttempts)
    ) {
      try {
        await new PostgresTableSearchVectorExecutor(this.metaDb, this.dataDb).reclaimFailedTask(
          task.tableId,
          this.searchExecutionOwner(input.task)
        );
      } catch (cleanupError) {
        return err({
          ...result.error,
          message: `${result.error.message}; task-owned search cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        });
      }
    }
    return result;
  }

  private coverageConnectionError(error: unknown): DomainError | undefined {
    if (!this.isConnectionUnavailable?.(error)) return undefined;
    const message =
      typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof error.message === 'string'
        ? error.message
        : String(error);
    return domainError.conflict({
      code: 'table_query_ops.search_maintenance_deferred',
      message: `Search coverage connection unavailable: ${message}`,
      cause: error,
    });
  }

  private async executeTask(
    context: IExecutionContext,
    input: { readonly task: TableQueryRemediationTask; readonly allowManualIndexExecution: boolean }
  ): Promise<Result<unknown, DomainError>> {
    const task = input.task.snapshot();
    const adminPayload = readAdminSearchPayload(task.payload);
    if (adminPayload) {
      const { largeTableConfirmed, ...options } = adminPayload;
      return this.executeAdminSearchReconciliation(
        context,
        task.tableId,
        {
          ...options,
          execution: options.mode === 'drop' ? undefined : this.searchExecutionOwner(input.task),
        },
        largeTableConfirmed
      );
    }
    if (task.kind === 'manual_investigation') {
      return ok({ skipped: true, reason: 'manual investigation task' });
    }
    if (
      (task.kind === 'rebuild_search_access_path' || task.kind === 'rebuild_search_vector') &&
      isSchemaMaintenancePayload(task.payload)
    ) {
      return this.executeSearchVectorSchemaMaintenance(context, input.task);
    }
    // Policy-driven reclaim: drops only advisor-managed objects (the reconciler
    // enforces the __tqops_search_* naming contract), so it runs without the
    // manual-index-execution gate, like schema maintenance.
    if (task.kind === 'drop_search_access_path') {
      return this.executeSearchAccessPathDrop(context, input.task);
    }
    if (
      !input.allowManualIndexExecution &&
      !(
        typeof task.payload === 'object' &&
        task.payload !== null &&
        'trigger' in task.payload &&
        task.payload.trigger === 'admin_index'
      )
    ) {
      return err(
        domainError.forbidden({
          code: 'table_query_ops.index_execution_disabled',
          message: 'Table query index execution is disabled',
        })
      );
    }
    if (manualSearchVectorTaskKinds[task.kind]) {
      try {
        const executor = new PostgresTableSearchVectorExecutor(this.metaDb, this.dataDb);
        return ok(
          await executor.execute({
            tableId: task.tableId,
            execution: this.searchExecutionOwner(input.task),
            payload: task.payload as Parameters<
              PostgresTableSearchVectorExecutor['execute']
            >[0]['payload'],
          })
        );
      } catch (error) {
        return err(toSearchGenerationError(error));
      }
    }
    return this.executeGenericIndexTask(task);
  }

  private searchExecutionOwner(value: TableQueryRemediationTask) {
    const task = value.snapshot();
    if (!task.lockedBy || !task.lockedAt || task.status !== 'running')
      throw new Error('Search execution requires running task ownership');
    return { taskId: task.id, workerId: task.lockedBy, lockedAt: task.lockedAt };
  }

  private async executeAdminSearchReconciliation(
    context: IExecutionContext,
    rawTableId: string,
    adminPayload: Omit<ReconcileTableSearchVectorInput, 'table'>,
    largeTableConfirmed: boolean
  ): Promise<Result<unknown, DomainError>> {
    if (!this.tableRepository || !this.searchVectorReconciler)
      return err(
        domainError.infrastructure({
          message: 'Search reconciliation dependencies are not registered',
        })
      );
    const tableId = TableId.create(rawTableId);
    if (tableId.isErr()) return err(tableId.error);
    const table = await this.tableRepository.findOne(context, TableByIdSpec.create(tableId.value));
    if (table.isErr())
      return err(
        table.error.tags.includes('not-found')
          ? { ...table.error, code: 'table_query_ops.search_target_changed' }
          : table.error
      );
    if (
      adminPayload.productSwitch === true &&
      adminPayload.mode !== 'drop' &&
      !largeTableConfirmed
    ) {
      const physical = getTablePhysicalName(table.value);
      if (physical.isErr()) return err(physical.error);
      const tableSql = makePhysicalTableSql(physical.value.schema, physical.value.tableName);
      const large = await sql<{ large: boolean }>`SELECT EXISTS (
        SELECT 1 FROM ${sql.raw(tableSql)} OFFSET ${PRODUCT_SEARCH_LARGE_TABLE_ROWS - 1} LIMIT 1
      ) AS large`.execute(this.dataDb);
      if (large.rows[0]?.large) {
        return err(
          domainError.conflict({
            code: 'table_query_ops.search_confirmation_required',
            message: 'Confirmation is required for tables with 50000 or more records',
          })
        );
      }
    }
    const result = await this.searchVectorReconciler.reconcile(context, {
      table: table.value,
      ...adminPayload,
    });
    if (result.isOk() && result.value.status !== 'ready' && result.value.action !== 'dropped')
      return err(
        domainError.validation({
          message: `Search reconciliation did not produce a ready index: ${JSON.stringify(result.value)}`,
        })
      );
    return result;
  }

  private async executeGenericIndexTask(
    task: ReturnType<TableQueryRemediationTask['snapshot']>
  ): Promise<Result<unknown, DomainError>> {
    const payload = task.payload as {
      readonly fieldDbName?: string;
      readonly fieldId?: string;
      readonly fields?: ReadonlyArray<{
        readonly fieldId?: string;
        readonly fieldDbName?: string;
        readonly direction?: 'asc' | 'desc';
      }>;
      readonly indexKind?: 'btree' | 'gin_trgm';
    };
    const fields =
      payload.fields?.filter((field) => field.fieldDbName) ??
      (payload.fieldDbName ? [{ fieldId: payload.fieldId, fieldDbName: payload.fieldDbName }] : []);
    if (fields.length === 0 || !payload.indexKind) {
      return err(
        domainError.validation({
          code: 'table_query_ops.invalid_index_task_payload',
          message: 'Index remediation task payload must include index fields and indexKind',
        })
      );
    }
    try {
      const tableMeta = await this.findTableMeta(task.tableId);
      if (!tableMeta) {
        return err(domainError.notFound({ message: 'Table meta not found for remediation task' }));
      }
      const physical = splitPhysicalName(tableMeta.db_table_name, tableMeta.base_id);
      const indexName = buildIndexName(
        task.tableId,
        fields.map((field) => field.fieldDbName ?? '').join('_'),
        payload.indexKind
      );
      if (payload.indexKind === 'gin_trgm') {
        await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`.execute(this.dataDb);
      }
      const using = payload.indexKind === 'gin_trgm' ? 'gin' : 'btree';
      const fieldSql = buildIndexFieldSql(fields, payload.indexKind);
      await sql
        .raw(
          `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${makePhysicalTableSql(
            physical.schema,
            physical.tableName
          )} USING ${using} (${fieldSql})`
        )
        .execute(this.dataDb);
      const physicalIndex = await sql<{
        valid: boolean;
      }>`SELECT i.indisvalid AND i.indisready AS valid
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${physical.schema} AND c.relname = ${indexName}`.execute(this.dataDb);
      if (!physicalIndex.rows[0]?.valid)
        return err(
          domainError.infrastructure({
            message: `Index ${indexName} is missing or invalid after execution`,
          })
        );
      return ok({
        createdOrVerified: true,
        indexName,
        indexKind: payload.indexKind,
        fieldId: payload.fieldId,
        fieldDbName: payload.fieldDbName,
        fields,
      });
    } catch (error) {
      return err(toInfrastructureError(error, 'Failed to execute table query remediation task'));
    }
  }

  private async executeSearchAccessPathDrop(
    context: IExecutionContext,
    value: TableQueryRemediationTask
  ): Promise<Result<unknown, DomainError>> {
    const task = value.snapshot();
    if (!this.tableRepository || !this.searchVectorReconciler) {
      return err(
        domainError.infrastructure({
          message: 'Search access path drop dependencies are not registered',
        })
      );
    }
    const tableId = TableId.create(task.tableId);
    if (tableId.isErr()) return err(tableId.error);
    const table = await this.tableRepository.findOne(context, TableByIdSpec.create(tableId.value));
    if (table.isErr()) return err(table.error);
    const scopeKey = reclaimScopeKey(task.payload);
    if (!scopeKey) {
      return err(
        domainError.validation({
          code: 'table_query_ops.invalid_reclaim_task_payload',
          message: 'Search access path reclaim task must include its scope key',
        })
      );
    }
    return this.searchVectorReconciler.reconcile(context, {
      table: table.value,
      mode: 'drop',
      expectedDefinitionKey: scopeKey,
      reclaim: true,
      execution: this.searchExecutionOwner(value),
    });
  }

  private async executeSearchVectorSchemaMaintenance(
    context: IExecutionContext,
    value: TableQueryRemediationTask
  ): Promise<Result<unknown, DomainError>> {
    const task = value.snapshot();
    if (!this.tableRepository || !this.searchVectorReconciler) {
      return err(
        domainError.infrastructure({
          message: 'Search vector schema maintenance dependencies are not registered',
        })
      );
    }
    const current = await sql<{ version: number }>`SELECT version FROM table_meta
      WHERE id = ${task.tableId} AND deleted_time IS NULL`.execute(this.metaDb);
    if (!current.rows[0])
      return err(
        domainError.conflict({
          code: 'table_query_ops.search_target_changed',
          message: 'Search maintenance table no longer exists',
        })
      );

    const tableId = TableId.create(task.tableId);
    if (tableId.isErr()) return err(tableId.error);
    const table = await this.tableRepository.findOne(context, TableByIdSpec.create(tableId.value));
    if (table.isErr())
      return err(
        this.coverageConnectionError(table.error) ??
          (table.error.tags.includes('not-found')
            ? { ...table.error, code: 'table_query_ops.search_target_changed' }
            : table.error)
      );

    const payload = task.payload as {
      readonly configKey?: string;
      readonly configScope?: 'all_fields' | 'selected_fields';
    };
    return this.searchVectorReconciler.maintainAfterSchemaChange(
      context,
      table.value,
      this.searchExecutionOwner(value),
      {
        definitionKey: payload.configKey,
        searchScope: payload.configScope,
        tableVersion: current.rows[0].version,
      }
    );
  }

  private async findTableMeta(tableId: string): Promise<TableMetaRow | undefined> {
    const result = await sql<TableMetaRow>`
      SELECT base_id, db_table_name
      FROM table_meta
      WHERE id = ${tableId}
      LIMIT 1
    `.execute(this.metaDb);
    return result.rows[0];
  }
}

const readAdminSearchPayload = (
  payload: unknown
):
  | (Omit<ReconcileTableSearchVectorInput, 'table'> & { largeTableConfirmed: boolean })
  | undefined => {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('trigger' in payload) ||
    payload.trigger !== 'admin_search_access_path'
  )
    return undefined;
  const value = payload as Record<string, unknown>;
  if (value.productSwitch === true && value.mode === 'drop' && !value.productDropSnapshot)
    throw new Error('Product search drop requires an admitted snapshot');
  if (!['create', 'rebuild', 'drop'].includes(String(value.mode)))
    throw new Error('Invalid queued search operation');
  if (
    value.mode !== 'drop' &&
    (typeof value.expectedDefinitionKey !== 'string' ||
      !['pg_bigm', 'pg_trgm'].includes(String(value.provider)) ||
      (value.searchProbe !== undefined && typeof value.searchProbe !== 'string') ||
      value.validationMode !== 'real_ddl')
  )
    throw new Error('Invalid queued search validation payload');
  if (
    value.fieldIds !== undefined &&
    (!Array.isArray(value.fieldIds) || !value.fieldIds.every((id) => typeof id === 'string'))
  )
    throw new Error('Invalid queued search field IDs');
  return {
    mode: value.mode as 'create' | 'rebuild' | 'drop',
    largeTableConfirmed: value.largeTableConfirmed === true,
    ...(value.productSwitch === true ? { productSwitch: true } : {}),
    ...(value.productSwitch === true && value.mode === 'drop'
      ? { productDropSnapshot: value.productDropSnapshot }
      : {}),
    expectedDefinitionKey: value.expectedDefinitionKey as string | undefined,
    provider: value.provider as 'pg_bigm' | 'pg_trgm' | undefined,
    fieldIds: value.fieldIds as string[] | undefined,
    searchProbe: value.searchProbe as string | undefined,
    validationMode: 'real_ddl',
    requirePlanImprovement: false,
    allowLargeTableRewrite: value.allowLargeTableRewrite === true,
  };
};

const isSchemaMaintenancePayload = (payload: unknown): boolean =>
  typeof payload === 'object' &&
  payload !== null &&
  'trigger' in payload &&
  payload.trigger === 'schema_change';

const reclaimScopeKey = (payload: unknown): string | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  if (!('trigger' in payload) || payload.trigger !== 'reclaim') return undefined;
  if (!('scopeKey' in payload) || typeof payload.scopeKey !== 'string') return undefined;
  return payload.scopeKey;
};

const splitPhysicalName = (
  dbTableName: string,
  defaultSchema: string
): { readonly schema: string; readonly tableName: string } => {
  const dotIndex = dbTableName.indexOf('.');
  if (dotIndex === -1) {
    return { schema: defaultSchema, tableName: dbTableName };
  }
  return { schema: dbTableName.slice(0, dotIndex), tableName: dbTableName.slice(dotIndex + 1) };
};

const buildIndexFieldSql = (
  fields: ReadonlyArray<{
    readonly fieldDbName?: string;
    readonly direction?: 'asc' | 'desc';
  }>,
  indexKind: 'btree' | 'gin_trgm'
): string => {
  if (indexKind === 'gin_trgm') {
    return `${quoteIdentifier(fields[0]?.fieldDbName ?? '')} gin_trgm_ops`;
  }
  return fields
    .map((field) => {
      const direction = field.direction ? ` ${field.direction.toUpperCase()}` : '';
      return `${quoteIdentifier(field.fieldDbName ?? '')}${direction}`;
    })
    .join(', ');
};

const buildIndexName = (tableId: string, fieldDbName: string, indexKind: string): string => {
  const safeField = fieldDbName.replace(/\W/g, '_').slice(0, 24);
  return `tqops_${tableId}_${safeField}_${indexKind}`.slice(0, 60);
};
