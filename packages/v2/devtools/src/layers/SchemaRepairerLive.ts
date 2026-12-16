import { v2DataDbTokens, v2MetaDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  completeManyManyBackfill,
  createSchemaRepairer,
  getRepairedManyManyFieldIds,
  getRepairedManyManyTableIds,
  PostgresSchemaIntrospector,
  type SchemaRepairResult,
} from '@teable/v2-adapter-table-repository-postgres';
import {
  ActorId,
  v2CoreTokens,
  TableByBaseIdSpec,
  TableId,
  TableByIdSpec,
  type FieldId,
  type IComputedFieldBackfillService,
  type IExecutionContext,
  type ITableRepository,
  type Table,
  startOperationAttribution,
} from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { Effect, Layer } from 'effect';
import type { Kysely } from 'kysely';
import { CliError } from '../errors/CliError';
import { Database } from '../services/Database';
import {
  SchemaRepairer,
  type SchemaRepairOptions,
  type SchemaRepairSummary,
} from '../services/SchemaRepairer';

const summarizeRepairResults = (
  results: ReadonlyArray<SchemaRepairResult>
): Omit<SchemaRepairSummary, 'results'> => {
  let repaired = 0;
  let unchanged = 0;
  let manual = 0;
  let skipped = 0;
  let errors = 0;

  for (const result of results) {
    if (result.status === 'error') {
      errors++;
      continue;
    }

    if (result.status === 'skipped') {
      skipped++;
      continue;
    }

    if (result.outcome === 'repaired') {
      repaired++;
    } else if (result.outcome === 'unchanged') {
      unchanged++;
    } else if (result.outcome === 'manual') {
      manual++;
    }
  }

  return {
    total: results.length,
    repaired,
    unchanged,
    manual,
    skipped,
    errors,
  };
};

export const SchemaRepairerLive = Layer.effect(
  SchemaRepairer,
  Effect.gen(function* () {
    const { container } = yield* Database;

    const loadTableWithContext = async (tableId: string) => {
      const tableRepo = container.resolve(v2CoreTokens.tableRepository) as ITableRepository;
      const actorIdResult = ActorId.create('cli-schema-repairer');
      if (actorIdResult.isErr()) throw actorIdResult.error;
      const context: IExecutionContext = {
        operationAttribution: startOperationAttribution(),
        actorId: actorIdResult.value,
      };

      const tableIdResult = TableId.create(tableId);
      if (tableIdResult.isErr()) throw tableIdResult.error;

      const tableSpec = TableByIdSpec.create(tableIdResult.value);
      const tableResult = await tableRepo.findOne(context, tableSpec);
      if (tableResult.isErr()) throw tableResult.error;
      const table = tableResult.value;
      if (!table) throw new Error(`Table "${tableId}" not found`);

      return { table, tableRepo, context };
    };

    const collectAffectedTables = (
      baseTables: ReadonlyArray<Table>,
      seedTableIds: ReadonlySet<string>
    ): ReadonlyArray<Table> => {
      const affectedIds = new Set<string>(seedTableIds);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const candidate of baseTables) {
          const candidateId = candidate.id().toString();
          if (affectedIds.has(candidateId)) continue;
          const referencesAffected = candidate.getFields().some((field) => {
            const fn = (field as unknown as { foreignTableId?: () => { toString(): string } })
              .foreignTableId;
            const foreignTableId = typeof fn === 'function' ? fn.call(field).toString() : undefined;
            return foreignTableId != null && affectedIds.has(foreignTableId);
          });
          if (referencesAffected) {
            affectedIds.add(candidateId);
            expanded = true;
          }
        }
      }
      return baseTables.filter((candidate) => affectedIds.has(candidate.id().toString()));
    };

    const executeRepair = async (
      tableId: string,
      runner: (
        repairer: ReturnType<typeof createSchemaRepairer>,
        table: Table
      ) => AsyncGenerator<SchemaRepairResult, void, unknown>,
      options?: SchemaRepairOptions
    ): Promise<SchemaRepairSummary> => {
      const { table, tableRepo, context } = await loadTableWithContext(tableId);
      const schema = table.baseId().toString();
      const db = container.resolve(v2DataDbTokens.db) as Kysely<V1TeableDatabase>;
      const metaDb = container.resolve(v2MetaDbTokens.db) as Kysely<V1TeableDatabase>;
      const introspector = new PostgresSchemaIntrospector(db);
      const sessionCache = new Map<string, unknown>();
      const repairer = createSchemaRepairer({
        db,
        metaDb,
        introspector,
        schema,
        sessionCache,
      });

      const results: SchemaRepairResult[] = [];
      for await (const result of runner(repairer, table)) {
        if (result.status === 'pending' || result.status === 'running') {
          continue;
        }

        results.push(result);
      }

      if (!options?.dryRun) {
        const repairedTableIds = getRepairedManyManyTableIds(sessionCache);
        if (repairedTableIds && repairedTableIds.size > 0) {
          const baseTablesResult = await tableRepo.find(
            context,
            TableByBaseIdSpec.create(table.baseId())
          );
          if (baseTablesResult.isErr()) {
            throw baseTablesResult.error;
          }
          const tablesToBackfill = collectAffectedTables(baseTablesResult.value, repairedTableIds);
          const repairedFieldIds = getRepairedManyManyFieldIds(sessionCache);
          const seedFieldIds: FieldId[] = [];
          for (const candidate of tablesToBackfill) {
            for (const field of candidate.getFields()) {
              if (repairedFieldIds?.has(field.id().toString())) seedFieldIds.push(field.id());
            }
          }
          if (!seedFieldIds.length) {
            throw new Error('No repaired link fields found for computed backfill');
          }
          const backfill = container.resolve(
            v2CoreTokens.computedFieldBackfillService
          ) as IComputedFieldBackfillService;
          const backfillResult = await backfill.executeSyncTables(context, {
            tables: tablesToBackfill,
            includeOneManyTwoWay: true,
            serializeWithWriters: true,
            lockTimeoutMs: 5000,
            seedFieldIds,
          });
          if (backfillResult.isErr()) throw backfillResult.error;
          await completeManyManyBackfill(metaDb, sessionCache, seedFieldIds);
        }
      }

      return {
        ...summarizeRepairResults(results),
        results,
      };
    };

    return {
      repairTable: (
        tableId: string,
        options?: SchemaRepairOptions
      ): Effect.Effect<SchemaRepairSummary, CliError> =>
        Effect.tryPromise({
          try: async () =>
            executeRepair(
              tableId,
              (repairer, table) => repairer.repairTable(table, options),
              options
            ),
          catch: (e) => CliError.fromUnknown(e),
        }),

      repairField: (
        tableId: string,
        fieldId: string,
        options?: SchemaRepairOptions
      ): Effect.Effect<SchemaRepairSummary, CliError> =>
        Effect.tryPromise({
          try: async () =>
            executeRepair(
              tableId,
              (repairer, table) => repairer.repairField(table, fieldId, options),
              options
            ),
          catch: (e) => CliError.fromUnknown(e),
        }),

      repairRule: (
        tableId: string,
        fieldId: string,
        ruleId: string,
        options?: SchemaRepairOptions
      ): Effect.Effect<SchemaRepairSummary, CliError> =>
        Effect.tryPromise({
          try: async () =>
            executeRepair(
              tableId,
              (repairer, table) => repairer.repairRule(table, fieldId, ruleId, options),
              options
            ),
          catch: (e) => CliError.fromUnknown(e),
        }),
    };
  })
);
