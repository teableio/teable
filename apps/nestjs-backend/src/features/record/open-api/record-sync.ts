import { createHash } from 'node:crypto';
import { BadRequestException, Logger, PayloadTooLargeException } from '@nestjs/common';
import { maxSyncRows, type ISyncRecordsRo, type ISyncRecordsVo } from '@teable/openapi';
import { resolvePostgresDbOrTx, v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { mapDomainErrorToHttpError, mapDomainErrorToHttpStatus } from '@teable/v2-contract-http';
import {
  CreateRecordsCommand,
  DeleteRecordsCommand,
  FieldType,
  UpdateRecordsCommand,
  domainError,
  resolveTableDataSafetyLimits,
  v2CoreTokens,
  type CreateRecordsResult,
  type DeleteRecordsResult,
  type DomainError,
  type ICommandBus,
  type IDomainWriteTransaction,
  type IExecutionContext,
  type ITableRecordQueryRepository,
  type IUnitOfWork,
  type IUndoRedoStore,
  type UserValueResolverService,
  type Table,
  type TableRecordReadModel,
  type UpdateRecordsResult,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { sql, type Kysely } from 'kysely';
import { err, ok, type Result } from 'neverthrow';
import { throwV2Error } from '../../v2/v2-http-error';
import { groupSyncUpdates, planRecordSync, type IRecordSyncPlan } from './record-sync-plan';
import { normalizeSyncValues } from './record-sync-values';

const maxProjectionBytes = 32 * 1024 * 1024;
type ISnapshot = {
  records: Extract<ISyncRecordsRo, { action: 'start' }>['records'];
  matchFields: string[];
};
interface ISyncOptions {
  container: DependencyContainer;
  context: IExecutionContext;
  table: Table;
  input: Extract<ISyncRecordsRo, { action: 'preview' | 'commit' }>;
  snapshot: ISnapshot;
  admitGrowth?: (increment: number, creates: number) => Promise<void>;
}

function unwrap<T>(result: Result<T, DomainError>): T {
  if (result.isErr()) {
    throwV2Error(mapDomainErrorToHttpError(result.error), mapDomainErrorToHttpStatus(result.error));
  }
  return result.value;
}

const staleMessage = 'Record sync preview is stale. Preview again before committing.';
const stale = () => domainError.conflict({ code: 'record.sync_stale', message: staleMessage });

function syncFields(table: Table, { records, matchFields }: ISnapshot) {
  const keys = new Set(matchFields);
  for (const { fields } of records) {
    const ids = Object.keys(fields);
    if (!ids.length) throw new BadRequestException('A sync row must include at least one field');
    for (const id of ids) keys.add(id);
  }
  const fields = table.getFields().filter((field) => keys.has(field.id().toString()));
  if (
    fields.length !== keys.size ||
    fields.some((field) => field.computed().toBoolean() || field.type().equals(FieldType.button()))
  ) {
    throw new BadRequestException('Sync requires writable field IDs from this table');
  }
  return fields;
}

async function applyPlan(
  context: IExecutionContext,
  bus: ICommandBus,
  tableId: string,
  plan: IRecordSyncPlan,
  updateGroups: IRecordSyncPlan['updates'][]
): Promise<Result<void, DomainError>> {
  const limits = resolveTableDataSafetyLimits(context.config?.tableLimits).recordValues;
  const size = Math.min(1000, limits.maxRecordsPerMutation ?? 1000);
  const deleted = await deleteMissing(context, bus, tableId, plan.deleteIds, size);
  if (deleted.isErr()) return deleted;
  for (const group of updateGroups) {
    const updated = await updateGroup(context, bus, tableId, group, size);
    if (updated.isErr()) return updated;
  }
  return insertNew(context, bus, tableId, plan.creates, size);
}

async function deleteMissing(
  context: IExecutionContext,
  bus: ICommandBus,
  tableId: string,
  ids: IRecordSyncPlan['deleteIds'],
  size: number
): Promise<Result<void, DomainError>> {
  for (let i = 0; i < ids.length; i += size) {
    const recordIds = ids.slice(i, i + size);
    const command = DeleteRecordsCommand.create({ tableId, recordIds });
    if (command.isErr()) return err(command.error);
    const result = await bus.execute<DeleteRecordsCommand, DeleteRecordsResult>(
      context,
      command.value
    );
    if (result.isErr()) return err(result.error);
    if (result.value.deletedRecordIds.length !== recordIds.length) return err(stale());
  }
  return ok(undefined);
}

async function updateGroup(
  context: IExecutionContext,
  bus: ICommandBus,
  tableId: string,
  group: IRecordSyncPlan['updates'],
  size: number
): Promise<Result<void, DomainError>> {
  for (let i = 0; i < group.length; i += size) {
    const records = group.slice(i, i + size);
    const command = UpdateRecordsCommand.create({ tableId, records, fieldKeyType: 'id' });
    if (command.isErr()) return err(command.error);
    const result = await bus.execute<UpdateRecordsCommand, UpdateRecordsResult>(
      context,
      command.value
    );
    if (result.isErr()) return err(result.error);
    if (result.value.updatedCount !== records.length) return err(stale());
  }
  return ok(undefined);
}

async function insertNew(
  context: IExecutionContext,
  bus: ICommandBus,
  tableId: string,
  creates: IRecordSyncPlan['creates'],
  size: number
): Promise<Result<void, DomainError>> {
  for (let i = 0; i < creates.length; i += size) {
    const records = creates.slice(i, i + size);
    const command = CreateRecordsCommand.create({ tableId, records, fieldKeyType: 'id' });
    if (command.isErr()) return err(command.error);
    const result = await bus.execute<CreateRecordsCommand, CreateRecordsResult>(
      context,
      command.value
    );
    if (result.isErr()) return err(result.error);
    if (result.value.records.length !== records.length) return err(stale());
  }
  return ok(undefined);
}

// Diff outside the write lock. Recheck the complete identity/version set under a
// lock that also excludes inserts, so a concurrent arrival cannot be deleted.
async function commitPlan(
  options: ISyncOptions,
  rows: readonly TableRecordReadModel[],
  plan: IRecordSyncPlan,
  groups: IRecordSyncPlan['updates'][]
) {
  const { container, context, table } = options;
  const name = unwrap(table.dbTableName().andThen((value) => value.value()));
  const db = container.resolve<Kysely<unknown>>(v2DataDbTokens.db);
  const bus = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
  const transactions = container.resolve<IDomainWriteTransaction>(
    v2CoreTokens.domainWriteTransaction
  );
  const versions = new Map(rows.map(({ id, version }) => [id, version]));
  // A window-local undo stack is outside the SQL transaction. Never publish
  // independent undo entries for the individual commands of one snapshot.
  const result = await transactions.withBatchTransaction(
    { ...context, windowId: undefined },
    async (tx) => {
      const connection = resolvePostgresDbOrTx(db, tx);
      try {
        await sql`LOCK TABLE ${sql.table(name)} IN EXCLUSIVE MODE NOWAIT`.execute(connection);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '55P03')
          return err(stale());
        throw error;
      }
      const current = await sql<{ id: string; version: number }>`
      SELECT __id AS id, __version AS version FROM ${sql.table(name)} LIMIT ${rows.length + 1}
    `.execute(connection);
      if (
        current.rows.length !== rows.length ||
        current.rows.some(({ id, version }) => versions.get(id) !== Number(version))
      ) {
        return err(stale());
      }
      return applyPlan(tx, bus, table.id().toString(), plan, groups);
    }
  );
  unwrap(result);
}

async function readSnapshot(options: ISyncOptions) {
  const { container, context, table, snapshot } = options;
  const fields = syncFields(table, snapshot);
  const repository = container.resolve<ITableRecordQueryRepository>(
    v2CoreTokens.tableRecordQueryRepository
  );
  const unitOfWork = container.resolve<IUnitOfWork>(v2CoreTokens.unitOfWork);
  const result = await unitOfWork.withTransaction<TableRecordReadModel[]>(
    context,
    async (tx) => {
      const records: TableRecordReadModel[] = [];
      let bytes = 0;
      const stream = repository.findStream(tx, table, undefined, {
        mode: 'stored',
        pagination: { cursor: undefined, limit: maxSyncRows + 1 },
        batchSize: 500,
        projectionFieldIds: fields.map((field) => field.id()),
      });
      for await (const item of stream) {
        if (item.isErr()) return err(item.error);
        bytes += Buffer.byteLength(JSON.stringify(item.value.fields));
        if (records.length >= maxSyncRows || bytes > maxProjectionBytes) {
          return err(
            domainError.validation({
              code: 'record.sync_size',
              message: 'Stored projection exceeds 10,000 rows or 32 MiB',
            })
          );
        }
        records.push(item.value);
      }
      return ok(records);
    },
    { scope: 'data', isolationLevel: 'repeatable read' }
  );
  if (result.isErr() && result.error.code === 'record.sync_size') {
    throw new PayloadTooLargeException(result.error.message);
  }
  return { records: unwrap(result), fields };
}

export async function synchronizeSnapshot(options: ISyncOptions): Promise<ISyncRecordsVo> {
  const { table, input, snapshot, admitGrowth } = options;
  const { sessionId, decisions = [] } = input;
  const { records, fields } = await readSnapshot(options);
  const { restore, users, storedKey } = normalizeSyncValues(
    fields,
    records,
    snapshot.records,
    options.context.actorId.toString()
  );
  if (users.length) {
    const resolver = options.container.resolve<UserValueResolverService>(
      v2CoreTokens.userValueResolverService
    );
    for (let i = 0; i < users.length; i += 1000) {
      unwrap(await resolver.resolveSpecs(options.context, table.id(), users.slice(i, i + 1000)));
    }
  }
  const plan = planRecordSync(
    records,
    snapshot.records,
    snapshot.matchFields,
    decisions,
    storedKey
  );
  const groups = groupSyncUpdates(
    records,
    plan.updates,
    fields.filter((field) => field.unique().toBoolean()).map((field) => field.id().toString())
  );
  const { creates, updates, unchanged, deleteIds, suggestions } = plan;
  const summary = {
    created: creates.length,
    updated: updates.length,
    unchanged,
    deleted: deleteIds.length,
  };
  // Completed uploads are immutable. Bind review to the exact decisions, field
  // types and row versions, including rows outside the submitted snapshot.
  const previewToken = suggestions.length
    ? undefined
    : createHash('sha256')
        .update(
          JSON.stringify([
            sessionId,
            decisions,
            fields.map((field) => [field.id().toString(), field.type().toString()]),
            records.map(({ id, version }) => [id, version]),
            summary,
            deleteIds,
          ])
        )
        .digest('hex');
  if (input.action === 'preview') {
    return { sessionId, summary, suggestions, deleteIds, previewToken };
  }
  if (!previewToken || previewToken !== input.previewToken) {
    const conflict = stale();
    throwV2Error(mapDomainErrorToHttpError(conflict), mapDomainErrorToHttpStatus(conflict));
  }
  if (!snapshot.records.length && !input.confirmEmpty) {
    throw new BadRequestException('An empty snapshot requires confirmEmpty');
  }
  if (creates.length || updates.length || deleteIds.length) {
    await admitGrowth?.(Math.max(0, creates.length - deleteIds.length), creates.length);
    restore(plan);
    await commitPlan(options, records, plan, groups);
    const { actorId, windowId } = options.context;
    if (windowId) {
      // The batch has committed. A cache failure must not invite a retry of the write.
      const store = options.container.resolve<IUndoRedoStore>(v2CoreTokens.undoRedoStore);
      await store
        .discardRedo?.({ actorId, tableId: table.id(), windowId })
        .then((result) => {
          if (result.isErr()) Logger.warn(result.error.message, 'RecordSync');
        })
        .catch((error: unknown) => Logger.warn(error, 'RecordSync'));
    }
  }
  return { sessionId, summary };
}
