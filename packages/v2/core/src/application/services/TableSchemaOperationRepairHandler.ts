import { inject, injectable } from '@teable/v2-di';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { composeAndSpecs } from '../../domain/shared/specification/composeAndSpecs';
import type { ISpecification } from '../../domain/shared/specification/ISpecification';
import { LinkField } from '../../domain/table/fields/types/LinkField';
import type { LinkFieldConfig } from '../../domain/table/fields/types/LinkFieldConfig';
import { LookupField } from '../../domain/table/fields/types/LookupField';
import { RollupField } from '../../domain/table/fields/types/RollupField';
import type { LinkForeignTableReference } from '../../domain/table/fields/visitors/LinkForeignTableReferenceVisitor';
import { UpdateLinkConfigSpec } from '../../domain/table/specs/field-updates/UpdateLinkConfigSpec';
import { UpdateLookupOptionsSpec } from '../../domain/table/specs/field-updates/UpdateLookupOptionsSpec';
import { UpdateRollupConfigSpec } from '../../domain/table/specs/field-updates/UpdateRollupConfigSpec';
import type { ITableSpecVisitor } from '../../domain/table/specs/ITableSpecVisitor';
import type { Table } from '../../domain/table/Table';
import { Table as TableAggregate } from '../../domain/table/Table';
import { TableId } from '../../domain/table/TableId';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import type { SchemaOperationRecord } from '../../ports/SchemaOperationRepository';
import * as TableRepositoryPort from '../../ports/TableRepository';
import * as TableSchemaRepositoryPort from '../../ports/TableSchemaRepository';
import { v2CoreTokens } from '../../ports/tokens';
import * as UnitOfWorkPort from '../../ports/UnitOfWork';
import { FieldCreationSideEffectService } from './FieldCreationSideEffectService';
import { ForeignTableLoaderService } from './ForeignTableLoaderService';
import type {
  ISchemaOperationHandler,
  SchemaOperationHandlerResult,
} from './SchemaOperationRunnerService';
import {
  completeTableSchemaOperation,
  completeTablesSchemaOperation,
  failRecoverableTableSchemaOperation,
} from './TableSchemaOperationLifecycleService';

const repairTypes = [
  'table.create',
  'table.create_many',
  'table.duplicate',
  'table.import',
  'table.update',
] as const;

type PayloadRecord = Record<string, unknown>;

const payloadRecord = (payload: unknown): PayloadRecord =>
  payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as PayloadRecord)
    : {};

const tableIdsFromOperation = (
  operation: SchemaOperationRecord
): Result<ReadonlyArray<TableId>, DomainError> => {
  const payload = payloadRecord(operation.payload);
  const rawTableIds = Array.isArray(payload.tableIds)
    ? payload.tableIds
    : operation.target.tableId
      ? [operation.target.tableId]
      : [];
  if (rawTableIds.length === 0) {
    return err(
      domainError.invariant({
        code: 'schema_operation.table_id_missing',
        message: 'Schema operation does not identify a table to repair',
        details: { operationId: operation.id },
      })
    );
  }

  const tableIds: TableId[] = [];
  for (const rawTableId of rawTableIds) {
    const tableId = TableId.create(rawTableId);
    if (tableId.isErr()) return err(tableId.error);
    tableIds.push(tableId.value);
  }
  return ok(tableIds);
};

const tableOperationIdFromKey = (idempotencyKey: string, tableId: string): string | undefined => {
  const suffix = `:table:${tableId}`;
  return idempotencyKey.endsWith(suffix)
    ? idempotencyKey.slice(0, idempotencyKey.length - suffix.length)
    : undefined;
};

const uniqueForeignTableReferences = (
  refs: ReadonlyArray<LinkForeignTableReference>
): ReadonlyArray<LinkForeignTableReference> => {
  const unique: LinkForeignTableReference[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const baseKey = ref.baseId ? ref.baseId.toString() : 'local';
    const key = `${baseKey}:${ref.foreignTableId.toString()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
};

const externalReferences = (
  tables: ReadonlyArray<Table>,
  refs: ReadonlyArray<LinkForeignTableReference>
): ReadonlyArray<LinkForeignTableReference> => {
  const internalTableIds = new Set(tables.map((table) => table.id().toString()));
  return refs.filter((ref) => {
    const foreignTableId = ref.foreignTableId.toString();
    if (!internalTableIds.has(foreignTableId)) return true;
    const internalTable = tables.find((table) => table.id().toString() === foreignTableId);
    if (!internalTable) return true;
    if (ref.baseId && !ref.baseId.equals(internalTable.baseId())) return true;
    return false;
  });
};

const hasPositiveRecordCount = (
  operation: SchemaOperationRecord,
  tableIds: ReadonlyArray<TableId>
): boolean | 'unknown' => {
  const payload = payloadRecord(operation.payload);

  if (operation.type === 'table.create') {
    return typeof payload.recordCount === 'number' ? payload.recordCount > 0 : 'unknown';
  }

  if (operation.type === 'table.create_many') {
    const counts = payloadRecord(payload.recordCountByTableId);
    if (Object.keys(counts).length === 0) return 'unknown';
    return tableIds.some((tableId) => {
      const count = counts[tableId.toString()];
      return typeof count !== 'number' || count > 0;
    });
  }

  return false;
};

const unsupportedRepair = (message: string, details?: PayloadRecord): DomainError =>
  domainError.notImplemented({
    code: 'schema_operation.repair_not_supported',
    message,
    details,
  });

const tableUpdateFailureCode = (result: unknown): string | undefined => {
  const failure = payloadRecord(result).tableUpdateFailure;
  const code = payloadRecord(failure).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
};

const isMissingColumnTableUpdate = (operation: SchemaOperationRecord): boolean => {
  if (operation.type !== 'table.update') return false;
  const failureCode = tableUpdateFailureCode(operation.result);
  if (failureCode === 'db.undefined_column') {
    return true;
  }
  if (failureCode && failureCode !== 'transaction.parent_rolled_back') {
    return false;
  }
  const lastError = operation.lastError;
  return lastError != null && /\bcolumn\b.+does not exist\b/i.test(lastError);
};

const isRepairableTableUpdate = (operation: SchemaOperationRecord): boolean => {
  if (operation.type !== 'table.update') return true;
  const lastError = operation.lastError;
  // No recorded error means the update was interrupted before its finalization
  // write (crash, restart, lost after-commit hook), not rejected: the idempotent
  // schema ensure reconciles any half-applied DDL and completes the operation
  // instead of marking it dead.
  if (lastError == null || lastError.trim().length === 0) return true;
  // Recorded failures are auto-repairable only when the idempotent schema ensure
  // can reconcile them safely. Missing columns need recreation. A parent rollback
  // either rolled metadata and DDL back together (a no-op repair) or, on split
  // databases, committed metadata while rolling data DDL back (a required repair).
  const failureCode = tableUpdateFailureCode(operation.result);
  if (failureCode) {
    return (
      failureCode === 'db.undefined_column' || failureCode === 'transaction.parent_rolled_back'
    );
  }
  // Rows written before failures carried structured codes only have the
  // Postgres prose; keep the message heuristic for those.
  return isMissingColumnTableUpdate(operation);
};

// beginTableSchemaOperation always persists a tableId payload. If the
// settlement record has no payload, that begin write rolled back with the
// parent transaction (connection timeout, parent rollback, etc.), so its
// metadata and transactional DDL also rolled back and only settlement remains.
// Missing-column failures are the exception: DROP COLUMN is committed outside
// the update transaction, so schema ensure must still recreate the column even
// when the begin payload was lost.
const isFullyRolledBackTableUpdate = (operation: SchemaOperationRecord): boolean =>
  operation.type === 'table.update' &&
  operation.payload == null &&
  isMissingColumnTableUpdate(operation) === false;

@injectable()
export class TableSchemaOperationRepairHandler implements ISchemaOperationHandler {
  readonly type = repairTypes;

  constructor(
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: TableRepositoryPort.ITableRepository,
    @inject(v2CoreTokens.tableSchemaRepository)
    private readonly tableSchemaRepository: TableSchemaRepositoryPort.ITableSchemaRepository,
    @inject(v2CoreTokens.fieldCreationSideEffectService)
    private readonly fieldCreationSideEffectService: FieldCreationSideEffectService,
    @inject(v2CoreTokens.foreignTableLoaderService)
    private readonly foreignTableLoaderService: ForeignTableLoaderService,
    @inject(v2CoreTokens.unitOfWork)
    private readonly unitOfWork: UnitOfWorkPort.IUnitOfWork
  ) {}

  async run(
    context: IExecutionContext,
    operation: SchemaOperationRecord
  ): Promise<Result<SchemaOperationHandlerResult, DomainError>> {
    const handler = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<SchemaOperationHandlerResult, DomainError>(async function* () {
      const payload = payloadRecord(operation.payload);
      if (operation.type === 'table.import' && payload.source !== 'dottea') {
        return err(
          unsupportedRepair('Only structure-only DotTea imports can be repaired automatically', {
            operationType: operation.type,
            source: payload.source,
          })
        );
      }
      const tableIds = yield* tableIdsFromOperation(operation);
      if (isFullyRolledBackTableUpdate(operation)) {
        return ok({
          result: {
            repaired: 'transaction_rollback',
            tableIds: tableIds.map((tableId) => tableId.toString()),
          },
        });
      }
      if (!isRepairableTableUpdate(operation)) {
        const tables = yield* await handler.loadTables(context, tableIds);
        yield* await handler.restoreTableUpdateAvailability(context, operation, tables[0]!);
        return err(
          unsupportedRepair('Only missing-column table updates can be repaired automatically', {
            operationType: operation.type,
            operationId: operation.id,
            lastError: operation.lastError ?? undefined,
          })
        );
      }

      const recordCount = hasPositiveRecordCount(operation, tableIds);
      if (recordCount === 'unknown') {
        return err(
          unsupportedRepair('Schema operation payload is missing record-count repair metadata', {
            operationType: operation.type,
            operationId: operation.id,
          })
        );
      }
      if (recordCount) {
        return err(
          unsupportedRepair(
            'Schema operation with records requires durable record replay payload',
            {
              operationType: operation.type,
              operationId: operation.id,
            }
          )
        );
      }

      if (!handler.tableSchemaRepository.ensureInsertedMany) {
        return err(
          unsupportedRepair('Table schema repository does not support idempotent schema repair', {
            operationType: operation.type,
          })
        );
      }

      const tables = yield* await handler.loadTables(context, tableIds);
      if (operation.type !== 'table.update') {
        yield* await handler.ensureRelationsUnowned(context, operation, tables);
      }
      const publishActorStorageVersion = operation.type === 'table.update' ? undefined : 1;
      const references = yield* handler.collectReferences(tables);
      const foreignTables = yield* await handler.foreignTableLoaderService.load(context, {
        references: externalReferences(tables, references),
        // Table updates can race with table.delete, which marks related tables
        // deleting/not-found. Missing-column repair only needs host DDL.
        allowMissing: operation.type === 'table.update',
      });

      yield* await handler.normalizeForeignHostLinkConfigs(context, tables, foreignTables);

      yield* await handler.unitOfWork.withTransaction(
        context,
        async (dataContext) =>
          safeTry<void, DomainError>(async function* () {
            yield* await handler.tableSchemaRepository.ensureInsertedMany!(dataContext, tables);
            if (publishActorStorageVersion === 1) {
              for (const table of tables) {
                yield* await handler.tableSchemaRepository.ensureActorColumns(dataContext, table);
              }
            }
            // Repair-only: recreate missing foreign relations before replaying
            // two-way link side effects. Do not do this on the create/update hot path.
            for (const foreignTable of foreignTables) {
              if (handler.tableSchemaRepository.ensurePhysicalTable) {
                yield* await handler.tableSchemaRepository.ensurePhysicalTable(
                  dataContext,
                  foreignTable
                );
              }
            }
            yield* await handler.replayFieldCreationSideEffects(dataContext, tables, foreignTables);
            return ok(undefined);
          }),
        { scope: 'data' }
      );

      if (tables.length === 1) {
        yield* await completeTableSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          tables[0]!,
          {
            type: operation.type,
            idempotencyKey: operation.idempotencyKey,
            publishActorStorageVersion,
          }
        );
      } else {
        const operationTableId = operation.target.tableId ?? tables[0]!.id().toString();
        const operationId = tableOperationIdFromKey(operation.idempotencyKey, operationTableId);
        if (!operationId) {
          return err(
            unsupportedRepair('Batch schema operation idempotency key is not repairable', {
              operationId: operation.id,
              idempotencyKey: operation.idempotencyKey,
            })
          );
        }
        yield* await completeTablesSchemaOperation(
          handler.unitOfWork,
          handler.tableRepository,
          context,
          tables,
          {
            type: operation.type,
            operationId,
            publishActorStorageVersion,
          }
        );
      }

      return ok({
        result: {
          repaired: 'table_schema',
          tableIds: tables.map((table) => table.id().toString()),
        },
      });
    });
  }

  /**
   * Repair adopts a relation that already exists, which is right when it is
   * this table's own from an earlier attempt. Refuse when another table or a
   * link junction owns it: the new table would read the owner's rows and drop
   * them when it is deleted.
   */
  private async ensureRelationsUnowned(
    context: IExecutionContext,
    operation: SchemaOperationRecord,
    tables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    const findOwner = this.tableRepository.findDbTableNameOwner?.bind(this.tableRepository);
    if (!findOwner) return ok(undefined);
    for (const table of tables) {
      const dbTableName = table.dbTableName().andThen((name) => name.value());
      if (dbTableName.isErr()) return err(dbTableName.error);
      const tableId = table.id().toString();
      const owner = await findOwner(context, {
        dbTableName: dbTableName.value,
        exceptTableId: tableId,
      });
      if (owner.isErr()) return err(owner.error);
      if (owner.value) {
        return err(
          unsupportedRepair('Table storage belongs to another table or link', {
            operationType: operation.type,
            operationId: operation.id,
            tableId,
            dbTableName: dbTableName.value,
            ownerKind: owner.value.kind,
            ownerId: owner.value.id,
          })
        );
      }
    }
    return ok(undefined);
  }

  private async loadTables(
    context: IExecutionContext,
    tableIds: ReadonlyArray<TableId>
  ): Promise<Result<ReadonlyArray<Table>, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ReadonlyArray<Table>, DomainError>(async function* () {
      const spec = yield* TableAggregate.specs().byIds(tableIds).build();
      // Schema ensure must not replay soft-deleted children. `state: 'all'` hydrates
      // deleted oneMany links whose fkHostTableName still points at a dropped
      // foreign relation; ALTER then fails with "relation does not exist" and the
      // runner marks the table.update dead (T7062 / BACKEND-CN-172).
      const tables = yield* await service.tableRepository.find(context, spec, {
        state: 'activeAnyProvision',
      });
      const tablesById = new Map(tables.map((table) => [table.id().toString(), table] as const));
      const orderedTables: Table[] = [];
      for (const tableId of tableIds) {
        const table = tablesById.get(tableId.toString());
        if (!table) {
          return err(
            domainError.notFound({
              code: 'table.not_found',
              message: 'Table not found for schema operation repair',
              details: { tableId: tableId.toString() },
            })
          );
        }
        orderedTables.push(table);
      }
      return ok(orderedTables);
    });
  }

  private async restoreTableUpdateAvailability(
    context: IExecutionContext,
    operation: SchemaOperationRecord,
    table: Table
  ): Promise<Result<void, DomainError>> {
    return failRecoverableTableSchemaOperation(
      this.unitOfWork,
      this.tableRepository,
      context,
      table,
      {
        type: operation.type,
        idempotencyKey: operation.idempotencyKey,
        lastError: operation.lastError ?? 'Unsupported table update schema repair',
      }
    );
  }

  private collectReferences(
    tables: ReadonlyArray<Table>
  ): Result<ReadonlyArray<LinkForeignTableReference>, DomainError> {
    const refs: LinkForeignTableReference[] = [];
    for (const table of tables) {
      const tableRefs = table.foreignTableReferences();
      if (tableRefs.isErr()) return err(tableRefs.error);
      refs.push(...tableRefs.value);
    }
    return ok(uniqueForeignTableReferences(refs));
  }

  private async normalizeForeignHostLinkConfigs(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    foreignTables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const tablesById = new Map(
        [...foreignTables, ...tables].map((table) => [table.id().toString(), table] as const)
      );
      const updates = new Map<Table, Array<ISpecification<Table, ITableSpecVisitor>>>();
      const repairedLinks = new Set<string>();

      const recordNormalizedLink = (
        ownerTable: Table,
        linkField: LinkField,
        previousConfig: LinkFieldConfig
      ) => {
        const key = `${ownerTable.id().toString()}:${linkField.id().toString()}`;
        if (repairedLinks.has(key)) return;
        repairedLinks.add(key);
        const specs = updates.get(ownerTable) ?? [];
        specs.push(UpdateLinkConfigSpec.create(linkField.id(), previousConfig, linkField.config()));
        // Refresh lookup_options on resolved dependent lookup/rollup fields in
        // the same metadata transaction so stored fkHostTableName stays aligned.
        // Skip pending lookups so a broken lookup is never rewritten as text.
        for (const candidate of ownerTable.getFields()) {
          if (
            candidate instanceof LookupField &&
            !candidate.isPending() &&
            candidate.linkFieldId().equals(linkField.id())
          ) {
            specs.push(
              UpdateLookupOptionsSpec.create(
                candidate.id(),
                candidate.lookupOptions(),
                candidate.lookupOptions()
              )
            );
          } else if (
            candidate instanceof RollupField &&
            candidate.linkFieldId().equals(linkField.id())
          ) {
            specs.push(
              UpdateRollupConfigSpec.create(candidate.id(), candidate.config(), candidate.config())
            );
          }
        }
        updates.set(ownerTable, specs);
      };

      for (const table of tables) {
        const hostTableDbTableNameResult = table.dbTableName();
        const hostTableDbTableName = hostTableDbTableNameResult.isOk()
          ? hostTableDbTableNameResult.value
          : undefined;
        for (const field of table.getFields()) {
          if (!(field instanceof LinkField)) {
            continue;
          }
          const relationship = field.relationship().toString();
          if (relationship === 'manyMany' || (relationship === 'oneMany' && field.isOneWay())) {
            continue;
          }
          const foreignTable = tablesById.get(field.foreignTableId().toString());
          const foreignTableDbTableNameResult = foreignTable?.dbTableName();
          const foreignTableDbTableName = foreignTableDbTableNameResult?.isOk()
            ? foreignTableDbTableNameResult.value
            : undefined;
          if (!hostTableDbTableName && !foreignTableDbTableName) continue;
          const previousConfig = field.config();
          yield* field.ensureDbConfig({
            baseId: table.baseId(),
            hostTableId: table.id(),
            hostTableDbTableName,
            foreignTableDbTableName,
          });
          if (field.config() !== previousConfig) {
            recordNormalizedLink(table, field, previousConfig);
          }

          // When a two-way reciprocal field already exists on the foreign table,
          // side-effect replay skips it; normalize it in the same transaction so
          // reverse writes and exclusivity checks target the real physical table.
          const symmetricFieldId = field.symmetricFieldId();
          if (symmetricFieldId && foreignTable) {
            const reciprocalResult = foreignTable.getField((candidate) =>
              candidate.id().equals(symmetricFieldId)
            );
            if (reciprocalResult.isOk() && reciprocalResult.value instanceof LinkField) {
              const reciprocalField = reciprocalResult.value;
              const prevReciprocalConfig = reciprocalField.config();
              yield* reciprocalField.ensureDbConfig({
                baseId: foreignTable.baseId(),
                hostTableId: foreignTable.id(),
                hostTableDbTableName: foreignTableDbTableName,
                foreignTableDbTableName: hostTableDbTableName,
                previousFkHostTableName:
                  field.config() !== previousConfig && previousConfig.hasDbConfig()
                    ? previousConfig.fkHostTableName()
                    : undefined,
              });
              if (reciprocalField.config() !== prevReciprocalConfig) {
                recordNormalizedLink(foreignTable, reciprocalField, prevReciprocalConfig);
              }
            }
          }
        }
      }
      if (updates.size === 0) return ok(undefined);

      // Persist the corrected host as well as using it for DDL: record queries
      // and the reciprocal field must use the same physical relation after repair.
      yield* await service.unitOfWork.withTransaction(
        context,
        async (metaContext) =>
          safeTry<void, DomainError>(async function* () {
            for (const [table, specs] of updates) {
              yield* await service.tableRepository.updateOne(
                metaContext,
                table,
                yield* composeAndSpecs(specs)
              );
            }
            return ok(undefined);
          }),
        { scope: 'meta' }
      );
      return ok(undefined);
    });
  }

  private async replayFieldCreationSideEffects(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    foreignTables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    const service = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      let tableState = new Map<string, Table>(
        [...foreignTables, ...tables].map((table) => [table.id().toString(), table] as const)
      );

      for (const table of tables) {
        const sideEffectResult = yield* await service.fieldCreationSideEffectService.execute(
          context,
          {
            table,
            fields: table.getFields(),
            foreignTables: [...tableState.values()],
            tableState,
          }
        );
        tableState = new Map(sideEffectResult.tableState);
      }

      return ok(undefined);
    });
  }
}
