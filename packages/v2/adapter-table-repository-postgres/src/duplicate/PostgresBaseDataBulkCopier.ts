import { PostgresUnitOfWorkTransaction } from '@teable/v2-adapter-db-postgres-shared';
import type {
  BaseDataBulkCopyPlan,
  BaseDataBulkCopyProgress,
  BaseDataBulkCopyResult,
  BulkCopyTableInput,
  DomainError,
  IBaseDataBulkCopier,
  IExecutionContext,
  IDurableSubscriptionCatalog,
  ITransactionalProjectionMessageJournal,
} from '@teable/v2-core';
import {
  BaseId,
  TableId,
  bindUnitOfWorkTransaction,
  createRecordCreateOperationProjectionDraft,
  domainError,
  isDomainError,
  v2CoreTokens,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../record/di/tokens';
import type { DynamicDB } from '../record/query-builder';
import { syncAutoNumberCounterValue } from '../shared/autoNumberCounter';
import { isForeignKeyViolation } from '../shared/errors';

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;

const ROW_ORDER_COLUMN_PREFIX = '__row_';
const FK_COLUMN_PREFIX = '__fk_fld';
const FK_ORDER_COLUMN_SUFFIX = '_order';
const LINK_COLUMN_PREFIX = '__fk_';
const AUTO_NUMBER_COLUMN = '__auto_number';

// Never copied verbatim: auto number and audit columns are regenerated on the
// target (auto number sequencing, creation timestamps), matching the legacy
// host copier.
const SYSTEM_COLUMNS: Record<string, true> = {
  __auto_number: true,
  __created_time: true,
  __last_modified_time: true,
  __last_modified_by: true,
};

const ACTOR_COLUMNS = [
  '__created_by_actor_type',
  '__created_by_actor_id',
  '__last_modified_by_actor_type',
  '__last_modified_by_actor_id',
] as const;

type DbTableNameParts = { schema: string | null; tableName: string };
type CopySummary = { recordCount: number; recordIds: string[] };

const splitDbTableName = (dbTableName: string): DbTableNameParts => {
  const dotIndex = dbTableName.indexOf('.');
  if (dotIndex === -1) {
    return { schema: null, tableName: dbTableName };
  }
  return { schema: dbTableName.slice(0, dotIndex), tableName: dbTableName.slice(dotIndex + 1) };
};

const qualifiedTableName = (dbTableName: string): string => {
  const { schema, tableName } = splitDbTableName(dbTableName);
  return schema
    ? `${quoteIdentifier(schema)}.${quoteIdentifier(tableName)}`
    : quoteIdentifier(tableName);
};

type ForeignKeyRow = {
  constraint_name: string;
  column_name: string;
  referenced_table_schema: string;
  referenced_table_name: string;
  referenced_column_name: string;
  delete_rule: string;
  validated: boolean;
};

type PlannedForeignKey = ForeignKeyRow & { dbTableName: string };

/**
 * Same-database physical base copier. Rows, link storage columns and junction
 * tables are cloned verbatim with INSERT…SELECT inside one transaction; the
 * foreign keys of every source and target table are dropped first and rebuilt
 * afterwards with their original ON DELETE action and validation state so bulk
 * inserts never pay per-row FK checks.
 *
 * The FK introspection anchors on pg_constraint.conrelid (the exact
 * constrained table): constraint names are unique per table, not per schema,
 * so information_schema joins on (constraint_name, table_schema) fan out
 * whenever two tables in one schema hold a same-named FK (e.g. v2's
 * `fk_{column}` naming) — the drop phase then issued the same DROP CONSTRAINT
 * twice and died with PG 42704 (T6990). Teable FKs are single-column, so
 * conkey[1]/confkey[1] keep the one-row-per-constraint contract.
 *
 * A NOT VALID FK (the import paths create link FKs that way to skip validating
 * existing data) legitimately covers rows whose link value has no record. Source
 * tables therefore get their FKs back in the state they had, and a target FK —
 * which now covers the copied rows — is added validated when those rows satisfy
 * it and falls back to NOT VALID when the source's dangling link values came
 * along inside a savepoint. Rebuilding either as a plain validated constraint
 * re-checks those dangling rows with PG 23503 and aborts the whole copy (T7655).
 */
@injectable()
export class PostgresBaseDataBulkCopier implements IBaseDataBulkCopier {
  constructor(
    @inject(v2RecordRepositoryPostgresTokens.db)
    private readonly db: Kysely<V1TeableDatabase>,
    @inject(v2CoreTokens.durableSubscriptionCatalog)
    private readonly subscriptionCatalog: IDurableSubscriptionCatalog,
    @inject(v2CoreTokens.projectionMessageJournal)
    private readonly projectionJournal: ITransactionalProjectionMessageJournal
  ) {}

  async isSupported(
    _context: IExecutionContext,
    plan: BaseDataBulkCopyPlan
  ): Promise<Result<boolean, DomainError>> {
    try {
      const sourceRelations = [
        ...new Set([
          ...plan.tables.map((table) => table.sourceDbTableName),
          ...plan.junctions.map((junction) => junction.sourceJunctionDbTableName),
        ]),
      ].map(qualifiedTableName);
      if (!sourceRelations.length) {
        return ok(true);
      }
      // A database move can leave an empty source schema behind. Bulk copying
      // requires every source relation, not just its schema, on this connection.
      const result = await sql<{ supported: boolean }>`
        SELECT NOT EXISTS (
          SELECT 1
          FROM unnest(${sourceRelations}::text[]) AS source(relation_name)
          WHERE to_regclass(source.relation_name) IS NULL
        ) AS supported
      `.execute(this.db);
      return ok(result.rows[0]?.supported ?? false);
    } catch (error) {
      return err(
        domainError.fromUnknown(error, { code: 'duplicate_base.bulk_copy_preflight_failed' })
      );
    }
  }

  async copyBaseData(
    context: IExecutionContext,
    plan: BaseDataBulkCopyPlan,
    onProgress?: (progress: BaseDataBulkCopyProgress) => void
  ): Promise<Result<BaseDataBulkCopyResult, DomainError>> {
    const operationContext: IExecutionContext = {
      ...context,
      initiator: context.initiator ? Object.freeze({ ...context.initiator }) : undefined,
      operationAttribution: Object.freeze({ ...context.operationAttribution }),
    };
    const catalog = this.subscriptionCatalog.snapshot(operationContext);
    if (catalog.isErr()) return err(catalog.error);
    const baseId = BaseId.create(plan.targetBaseId);
    if (baseId.isErr()) return err(baseId.error);
    let transaction: PostgresUnitOfWorkTransaction<V1TeableDatabase> | undefined;
    try {
      const recordsLength = await this.db.transaction().execute(async (trx) => {
        transaction = new PostgresUnitOfWorkTransaction(trx, 'data');
        const transactionContext = bindUnitOfWorkTransaction(operationContext, transaction);
        const foreignKeys: PlannedForeignKey[] = [];
        // Tables the copy only reads from. Their FKs come back exactly as they
        // were; only a NOT VALID FK may cover rows whose link value has no
        // record, so re-validating one would fail and would also change
        // constraints the copy must leave alone (T7655).
        const sourceDbTableNames = new Set(plan.tables.map((table) => table.sourceDbTableName));
        for (const table of plan.tables) {
          for (const row of await this.listForeignKeys(trx, table.sourceDbTableName)) {
            foreignKeys.push({ ...row, dbTableName: table.sourceDbTableName });
          }
          for (const row of await this.listForeignKeys(trx, table.targetDbTableName)) {
            foreignKeys.push({ ...row, dbTableName: table.targetDbTableName });
          }
        }
        for (const foreignKey of foreignKeys) {
          await sql
            .raw(
              `ALTER TABLE ${qualifiedTableName(foreignKey.dbTableName)} DROP CONSTRAINT ${quoteIdentifier(foreignKey.constraint_name)}`
            )
            .execute(trx);
        }

        let totalRows = 0;
        for (const table of plan.tables) {
          totalRows += await this.countRows(trx, table.sourceDbTableName);
        }
        onProgress?.({ phase: 'table_data_start', processedRows: 0, totalRows });

        const progressState = { processedRows: 0, currentBatch: 0 };
        let copiedRecordCount = 0;
        for (const table of plan.tables) {
          const summary = await this.copyTable(
            trx,
            plan,
            table,
            totalRows,
            progressState,
            onProgress
          );
          copiedRecordCount += summary.recordCount;
          const tableId = TableId.create(table.targetTableId);
          if (tableId.isErr()) throw tableId.error;
          const draft = createRecordCreateOperationProjectionDraft(
            operationContext,
            {
              baseId: baseId.value,
              tableId: tableId.value,
              recordCount: summary.recordCount,
              recordIds: summary.recordIds,
              source: { type: 'tableDuplicate' },
            },
            catalog.value
          );
          if (draft.isErr()) throw draft.error;
          if (draft.value) {
            const appended = await this.projectionJournal.append(transactionContext, [draft.value]);
            if (appended.isErr()) throw appended.error;
          }
        }

        for (const junction of plan.junctions) {
          await sql
            .raw(
              `INSERT INTO ${qualifiedTableName(junction.targetJunctionDbTableName)} (${quoteIdentifier(junction.targetSelfKeyName)}, ${quoteIdentifier(junction.targetForeignKeyName)}) SELECT ${quoteIdentifier(junction.sourceSelfKeyName)}, ${quoteIdentifier(junction.sourceForeignKeyName)} FROM ${qualifiedTableName(junction.sourceJunctionDbTableName)}`
            )
            .execute(trx);
        }

        let rebuiltForeignKeyCount = 0;
        for (const foreignKey of foreignKeys) {
          const referenced = `${quoteIdentifier(foreignKey.referenced_table_schema)}.${quoteIdentifier(foreignKey.referenced_table_name)}`;
          const addConstraintSql = `ALTER TABLE ${qualifiedTableName(foreignKey.dbTableName)} ADD CONSTRAINT ${quoteIdentifier(foreignKey.constraint_name)} FOREIGN KEY (${quoteIdentifier(foreignKey.column_name)}) REFERENCES ${referenced} (${quoteIdentifier(foreignKey.referenced_column_name)}) ON DELETE ${foreignKey.delete_rule}`;
          if (sourceDbTableNames.has(foreignKey.dbTableName)) {
            await sql
              .raw(`${addConstraintSql}${foreignKey.validated ? '' : ' NOT VALID'}`)
              .execute(trx);
            continue;
          }
          rebuiltForeignKeyCount += 1;
          await this.addConstraintValidatedOrNotValid(
            trx,
            addConstraintSql,
            rebuiltForeignKeyCount
          );
        }

        onProgress?.({
          phase: 'table_data_done',
          processedRows: totalRows,
          totalRows,
        });
        return copiedRecordCount;
      });
      await transaction?.runAfterCommitHandlers();
      return ok({ recordsLength });
    } catch (error) {
      await transaction?.runAfterRollbackHandlers();
      return err(
        isDomainError(error)
          ? error
          : domainError.fromUnknown(error, { code: 'duplicate_base.bulk_copy_failed' })
      );
    }
  }

  /**
   * Rebuilds a target FK on rows that were just copied: validated when the copy
   * satisfies it, NOT VALID when the source's dangling link values came along.
   * The failed attempt runs inside a savepoint, so the 23503 that PostgreSQL
   * raises while validating does not abort the copy transaction.
   */
  private async addConstraintValidatedOrNotValid(
    trx: Transaction<V1TeableDatabase>,
    addConstraintSql: string,
    index: number
  ): Promise<void> {
    const savepointName = `fk_rebuild_${index}`;
    await sql.raw(`SAVEPOINT ${savepointName}`).execute(trx);
    try {
      await sql.raw(addConstraintSql).execute(trx);
    } catch (error) {
      if (!isForeignKeyViolation(error)) throw error;
      await sql.raw(`ROLLBACK TO SAVEPOINT ${savepointName}`).execute(trx);
      await sql.raw(`${addConstraintSql} NOT VALID`).execute(trx);
    }
    await sql.raw(`RELEASE SAVEPOINT ${savepointName}`).execute(trx);
  }

  private async listForeignKeys(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string
  ): Promise<ForeignKeyRow[]> {
    const { schema, tableName } = splitDbTableName(dbTableName);
    const result = await sql<ForeignKeyRow>`
      SELECT con.conname    AS constraint_name,
             src_att.attname AS column_name,
             ref_nsp.nspname AS referenced_table_schema,
             ref_rel.relname AS referenced_table_name,
             ref_att.attname AS referenced_column_name,
             con.convalidated AS validated,
             CASE con.confdeltype
               WHEN 'a' THEN 'NO ACTION'
               WHEN 'r' THEN 'RESTRICT'
               WHEN 'c' THEN 'CASCADE'
               WHEN 'n' THEN 'SET NULL'
               WHEN 'd' THEN 'SET DEFAULT'
             END AS delete_rule
      FROM pg_constraint con
           JOIN pg_class src_rel ON src_rel.oid = con.conrelid
           JOIN pg_namespace src_nsp ON src_nsp.oid = src_rel.relnamespace
           JOIN pg_attribute src_att
                ON src_att.attrelid = con.conrelid AND src_att.attnum = con.conkey[1]
           JOIN pg_class ref_rel ON ref_rel.oid = con.confrelid
           JOIN pg_namespace ref_nsp ON ref_nsp.oid = ref_rel.relnamespace
           JOIN pg_attribute ref_att
                ON ref_att.attrelid = con.confrelid AND ref_att.attnum = con.confkey[1]
      WHERE con.contype = 'f'
        AND src_nsp.nspname = ${schema ?? 'public'}
        AND src_rel.relname = ${tableName}
    `.execute(trx);
    return result.rows;
  }

  private async listColumnTypes(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string
  ): Promise<ReadonlyMap<string, string>> {
    const { schema, tableName } = splitDbTableName(dbTableName);
    const result = await sql<{ name: string; type: string }>`
      SELECT column_name AS name, data_type AS type
      FROM information_schema.columns
      WHERE table_schema = ${schema ?? 'public'} AND table_name = ${tableName}
    `.execute(trx);
    return new Map(result.rows.map(({ name, type }) => [name, type]));
  }

  private async columnExists(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string,
    columnName: string
  ): Promise<boolean> {
    const { schema, tableName } = splitDbTableName(dbTableName);
    const result = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema ?? 'public'}
          AND table_name = ${tableName}
          AND column_name = ${columnName}
      ) AS "exists"
    `.execute(trx);
    return Boolean(result.rows[0]?.exists);
  }

  private async countRows(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string
  ): Promise<number> {
    const result = await sql<{ count: string }>`
      SELECT COUNT(*) AS count FROM ${sql.raw(qualifiedTableName(dbTableName))}
    `.execute(trx);
    return Number(result.rows[0]?.count ?? 0);
  }

  private async copyTable(
    trx: Transaction<V1TeableDatabase>,
    plan: BaseDataBulkCopyPlan,
    table: BulkCopyTableInput,
    totalRows: number,
    progressState: { processedRows: number; currentBatch: number },
    onProgress?: (progress: BaseDataBulkCopyProgress) => void
  ): Promise<CopySummary> {
    const sourceTypes = await this.listColumnTypes(trx, table.sourceDbTableName);
    const targetTypes = await this.listColumnTypes(trx, table.targetDbTableName);
    const sourceColumns = [...sourceTypes.keys()];
    const sourceHasCreatedActor =
      sourceTypes.has('__created_by_actor_type') && sourceTypes.has('__created_by_actor_id');

    // Exclude only the physical __fk_ (and companion __fk_*_order) columns
    // belonging to degraded cross-base / disconnected links; keep all other
    // internal __fk_ / __fk_*_order columns and every view __row_ order column
    // on the table intact.
    const degradedFkColumns = new Set(
      table.linkValueColumns.flatMap((column) =>
        [column.foreignKeyName, column.selfKeyName]
          .filter((keyName): keyName is string =>
            Boolean(keyName && keyName.startsWith(FK_COLUMN_PREFIX))
          )
          .flatMap((keyName) => [keyName, `${keyName}${FK_ORDER_COLUMN_SUFFIX}`])
      )
    );

    const titleDowngradeByColumn = new Map(
      table.linkValueColumns.map((column) => [column.dbFieldName, column.isMultipleCellValue])
    );

    const excludedTargetColumns = new Set(table.excludedTargetColumns);
    const copyableFieldColumns = [...targetTypes.keys()].filter(
      (name) =>
        !name.startsWith(ROW_ORDER_COLUMN_PREFIX) &&
        !name.startsWith(FK_COLUMN_PREFIX) &&
        !excludedTargetColumns.has(name) &&
        sourceTypes.has(name)
    );

    const oldRowColumns = sourceColumns.filter((name) => name.startsWith(ROW_ORDER_COLUMN_PREFIX));
    const newRowColumns = oldRowColumns.map((name) => {
      const sourceViewId = name.slice(ROW_ORDER_COLUMN_PREFIX.length);
      const targetViewId = plan.viewIdMap[sourceViewId];
      return targetViewId ? `${ROW_ORDER_COLUMN_PREFIX}${targetViewId}` : name;
    });

    const oldFkColumns = sourceColumns.filter(
      (name) => name.startsWith(FK_COLUMN_PREFIX) && !degradedFkColumns.has(name)
    );
    const textOrderSources = new Set<string>();
    const newFkColumns = oldFkColumns.map((name) => {
      const isOrderColumn = name.endsWith(FK_ORDER_COLUMN_SUFFIX);
      const baseName = isOrderColumn ? name.slice(0, -FK_ORDER_COLUMN_SUFFIX.length) : name;
      const sourceFieldId = baseName.slice(LINK_COLUMN_PREFIX.length);
      const targetFieldId = plan.fieldIdMap[sourceFieldId];
      const target = targetFieldId
        ? `${LINK_COLUMN_PREFIX}${targetFieldId}${isOrderColumn ? FK_ORDER_COLUMN_SUFFIX : ''}`
        : name;
      const sourceType = sourceTypes.get(name);
      // ensureFkColumn creates missing order columns as double precision. A pre-existing
      // text column with the same naming pattern can be an ordinary user field.
      if (
        isOrderColumn &&
        (sourceType === 'text' || sourceType === 'character varying') &&
        (!targetTypes.has(target) || targetTypes.get(target) === 'double precision')
      ) {
        textOrderSources.add(name);
      }
      return target;
    });

    for (const name of newRowColumns) {
      await this.ensureRowOrderColumn(trx, table.targetDbTableName, name);
    }
    for (const name of newFkColumns) {
      await this.ensureFkColumn(trx, table.targetDbTableName, name);
    }

    const finalExcludes = new Set([
      ...Object.keys(SYSTEM_COLUMNS),
      ...ACTOR_COLUMNS,
      ...excludedTargetColumns,
    ]);
    const oldColumns = copyableFieldColumns
      .concat(oldRowColumns)
      .concat(oldFkColumns)
      .filter((name) => !finalExcludes.has(name));
    const newColumns = copyableFieldColumns
      .concat(newRowColumns)
      .concat(newFkColumns)
      .filter((name) => !finalExcludes.has(name));

    const tableRowCount = await this.countRows(trx, table.sourceDbTableName);
    if (!onProgress || tableRowCount === 0 || oldColumns.length === 0) {
      const summary =
        oldColumns.length > 0
          ? await this.executeCopy(
              trx,
              table,
              newColumns,
              oldColumns,
              titleDowngradeByColumn,
              textOrderSources,
              sourceHasCreatedActor,
              0
            )
          : { recordCount: 0, recordIds: [] };
      if (summary.recordCount > 0) {
        await this.syncTargetAutoNumberState(trx, table.targetDbTableName, summary.recordCount);
      }
      progressState.processedRows += summary.recordCount;
      return summary;
    }

    let lastAutoNumber = 0;
    let copiedRows = 0;
    const summary: CopySummary = { recordCount: 0, recordIds: [] };
    while (copiedRows < tableRowCount) {
      const batch = await sql<{ autoNumber: number | string }>`
        SELECT ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))} AS "autoNumber"
        FROM ${sql.raw(qualifiedTableName(table.sourceDbTableName))}
        WHERE ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))} > ${lastAutoNumber}
        ORDER BY ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))} ASC
        LIMIT ${plan.batchSize}
      `.execute(trx);
      if (batch.rows.length === 0) break;

      const batchLastAutoNumber = Number(batch.rows[batch.rows.length - 1]!.autoNumber);
      const inserted = await this.executeCopy(
        trx,
        table,
        newColumns,
        oldColumns,
        titleDowngradeByColumn,
        textOrderSources,
        sourceHasCreatedActor,
        summary.recordCount,
        {
          minAutoNumberExclusive: lastAutoNumber,
          maxAutoNumberInclusive: batchLastAutoNumber,
        }
      );
      summary.recordCount += inserted.recordCount;
      summary.recordIds.push(...inserted.recordIds.slice(0, 200 - summary.recordIds.length));

      copiedRows += batch.rows.length;
      progressState.processedRows += batch.rows.length;
      progressState.currentBatch += 1;
      onProgress({
        phase: 'table_data_progress',
        tableId: table.targetTableId,
        tableName: table.targetTableName,
        processedRows: progressState.processedRows,
        batchProcessedRows: batch.rows.length,
        currentBatch: progressState.currentBatch,
        totalRows,
      });
      lastAutoNumber = batchLastAutoNumber;
    }
    if (summary.recordCount > 0) {
      await this.syncTargetAutoNumberState(trx, table.targetDbTableName, summary.recordCount);
    }
    return summary;
  }

  private async syncTargetAutoNumberState(
    trx: Transaction<V1TeableDatabase>,
    targetDbTableName: string,
    recordCount: number
  ): Promise<void> {
    const dynamicTrx = trx as unknown as Kysely<DynamicDB>;
    await syncAutoNumberCounterValue(dynamicTrx, dynamicTrx, targetDbTableName, recordCount);
    const sequenceResult = await sql<{ seq_name: string | null }>`
      SELECT pg_get_serial_sequence(${qualifiedTableName(targetDbTableName)}, '__auto_number') AS seq_name
    `.execute(trx);
    const sequenceName = sequenceResult.rows[0]?.seq_name;
    if (sequenceName) {
      await sql`SELECT setval(${sequenceName}, ${recordCount}::bigint, true)`.execute(trx);
    }
  }

  private async ensureRowOrderColumn(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string,
    columnName: string
  ): Promise<void> {
    if (!(await this.columnExists(trx, dbTableName, columnName))) {
      await sql
        .raw(
          `ALTER TABLE ${qualifiedTableName(dbTableName)} ADD COLUMN ${quoteIdentifier(columnName)} double precision`
        )
        .execute(trx);
    }
    await sql
      .raw(
        `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`idx_${columnName}`)} ON ${qualifiedTableName(dbTableName)} (${quoteIdentifier(columnName)})`
      )
      .execute(trx);
  }

  private async ensureFkColumn(
    trx: Transaction<V1TeableDatabase>,
    dbTableName: string,
    columnName: string
  ): Promise<void> {
    if (!(await this.columnExists(trx, dbTableName, columnName))) {
      const columnType = columnName.endsWith(FK_ORDER_COLUMN_SUFFIX) ? 'double precision' : 'text';
      await sql
        .raw(
          `ALTER TABLE ${qualifiedTableName(dbTableName)} ADD COLUMN ${quoteIdentifier(columnName)} ${columnType}`
        )
        .execute(trx);
    }
  }

  private async executeCopy(
    trx: Transaction<V1TeableDatabase>,
    table: BulkCopyTableInput,
    newColumns: ReadonlyArray<string>,
    oldColumns: ReadonlyArray<string>,
    titleDowngradeByColumn: ReadonlyMap<string, boolean>,
    textOrderSources: ReadonlySet<string>,
    sourceHasCreatedActor: boolean,
    autoNumberOffset: number,
    range?: { minAutoNumberExclusive?: number; maxAutoNumberInclusive?: number }
  ): Promise<CopySummary> {
    const actorColumns = table.targetActorStorageVersion === 1 ? ACTOR_COLUMNS : [];
    const newColumnList = [AUTO_NUMBER_COLUMN, ...newColumns, ...actorColumns]
      .map(quoteIdentifier)
      .join(', ');
    const dateConversions = new Map(
      table.dateTimeZoneConversions?.map((conversion) => [conversion.dbFieldName, conversion])
    );
    const oldColumnList = oldColumns.map((column) => {
      if (column === '__version') {
        return sql.raw('1 AS "__version"');
      }
      // Older snapshots stored link order as text, including entirely NULL columns.
      if (textOrderSources.has(column)) {
        return sql`${sql.ref(column)}::double precision`;
      }
      const dateConversion = dateConversions.get(column);
      if (dateConversion) {
        return sql`timezone(${dateConversion.targetTimeZone}, timezone(${dateConversion.sourceTimeZone}, ${sql.ref(column)}))`;
      }
      const isMultipleCellValue = titleDowngradeByColumn.get(column);
      if (isMultipleCellValue === undefined) {
        return sql.ref(column);
      }
      // Cross-base/disconnected links were downgraded to text fields on the
      // target: their json cell values degrade to the linked record title.
      if (!isMultipleCellValue) {
        return sql.raw(`CASE
        WHEN ${quoteIdentifier(column)} IS NULL THEN NULL
        WHEN jsonb_typeof(CAST(${quoteIdentifier(column)} AS jsonb)) = 'object' THEN CAST(${quoteIdentifier(column)} AS jsonb) ->> 'title'
        WHEN jsonb_typeof(CAST(${quoteIdentifier(column)} AS jsonb)) = 'array' THEN (SELECT elem ->> 'title' FROM jsonb_array_elements(CAST(${quoteIdentifier(column)} AS jsonb)) AS elem LIMIT 1)
        ELSE CAST(${quoteIdentifier(column)} AS text)
      END AS ${quoteIdentifier(column)}`);
      }
      return sql.raw(`CASE
        WHEN ${quoteIdentifier(column)} IS NULL THEN NULL
        WHEN jsonb_typeof(CAST(${quoteIdentifier(column)} AS jsonb)) = 'array' THEN (SELECT string_agg(elem ->> 'title', ', ')
              FROM jsonb_array_elements(CAST(${quoteIdentifier(column)} AS jsonb)) AS elem)
        WHEN jsonb_typeof(CAST(${quoteIdentifier(column)} AS jsonb)) = 'object' THEN CAST(${quoteIdentifier(column)} AS jsonb) ->> 'title'
        ELSE CAST(${quoteIdentifier(column)} AS text)
      END AS ${quoteIdentifier(column)}`);
    });

    const whereClauses: string[] = [];
    if (range?.minAutoNumberExclusive != null) {
      whereClauses.push(
        `${quoteIdentifier(AUTO_NUMBER_COLUMN)} > ${Number(range.minAutoNumberExclusive)}`
      );
    }
    if (range?.maxAutoNumberInclusive != null) {
      whereClauses.push(
        `${quoteIdentifier(AUTO_NUMBER_COLUMN)} <= ${Number(range.maxAutoNumberInclusive)}`
      );
    }
    const whereSql = whereClauses.length ? ` WHERE ${whereClauses.join(' AND ')}` : '';

    const actorValues = actorColumns.map((column) =>
      sourceHasCreatedActor &&
      (column === '__created_by_actor_type' || column === '__created_by_actor_id')
        ? sql.ref(column)
        : sql`NULL::text`
    );
    const autoNumberExpr = sql`(${autoNumberOffset}::bigint + row_number() OVER (ORDER BY ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))}))::integer AS ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))}`;
    const selectValues = sql.join([autoNumberExpr, ...oldColumnList, ...actorValues]);
    const result = await sql<{ recordCount: string; recordIds: string[] }>`WITH inserted AS (
      INSERT INTO ${sql.raw(qualifiedTableName(table.targetDbTableName))}
      (${sql.raw(newColumnList)}) SELECT ${selectValues}
      FROM ${sql.raw(qualifiedTableName(table.sourceDbTableName))}${sql.raw(whereSql)}
      ORDER BY ${sql.raw(quoteIdentifier(AUTO_NUMBER_COLUMN))} RETURNING "__id"
    ) SELECT count(*) AS "recordCount",
      ARRAY(SELECT "__id" FROM inserted LIMIT 200) AS "recordIds" FROM inserted`.execute(trx);
    const inserted = result.rows[0];
    if (!inserted) throw new Error('Bulk copy insert did not return its operation summary');
    return { recordCount: Number(inserted.recordCount), recordIds: inserted.recordIds };
  }
}
