import {
  managedSearchDocumentColumnPrefixes,
  managedSearchPrefixLikePattern,
} from '@teable/v2-adapter-db-postgres-shared';
import {
  AbstractSpecFilterVisitor,
  DbFieldName,
  domainError,
  FieldType,
  FieldValueTypeVisitor,
  FormulaField,
  LookupField,
  resolveSearchFieldTextShape,
  TableAddViewSpec,
} from '@teable/v2-core';
import type {
  LinkField,
  TableAddFieldSpec,
  TableAddFieldsSpec,
  TableEnsureViewRowOrderSpec,
  TableRemoveViewSpec,
  TableRenameViewSpec,
  TableUpdateViewDescriptionSpec,
  TableUpdateViewLockedSpec,
  TableUpdateViewOrderSpec,
  TableUpdateViewOptionsSpec,
  TableUpdateViewShareIdSpec,
  TableUpdateViewShareMetaSpec,
  TableUpdateViewShareStateSpec,
  TableAddSelectOptionsSpec,
  TableDuplicateFieldSpec,
  TableRemoveFieldSpec,
  TableByBaseIdSpec,
  TableByIdSpec,
  TableByViewIdSpec,
  TableWithViewIdsSpec,
  TableWithPrimaryFieldSpec,
  TableWithFieldIdsSpec,
  TableByIncomingReferenceToTableSpec,
  TableByIdsSpec,
  TableByNameLikeSpec,
  TableByNameSpec,
  TableUpdateViewColumnMetaSpec,
  TableUpdateViewQueryDefaultsSpec,
  ITableSpecVisitor,
  DomainError,
  TableRenameSpec,
  TableUpdatePropertiesSpec,
  // Common field update specs
  TableUpdateFieldNameSpec,
  TableUpdateFieldDbFieldNameSpec,
  TableUpdateFieldTypeSpec,
  TableUpdateFieldConstraintsSpec,
  TableUpdateFieldAiConfigSpec,
  TableUpdateFieldDescriptionSpec,
  TableUpdateFieldHasErrorSpec,
  // Field-type-specific update specs
  UpdateSingleLineTextShowAsSpec,
  UpdateSingleLineTextDefaultValueSpec,
  UpdateLongTextDefaultValueSpec,
  UpdateLongTextShowAsSpec,
  UpdateNumberFormattingSpec,
  UpdateNumberShowAsSpec,
  UpdateNumberDefaultValueSpec,
  UpdateDateFormattingSpec,
  UpdateDateDefaultValueSpec,
  UpdateCheckboxDefaultValueSpec,
  UpdateRatingMaxSpec,
  UpdateRatingIconSpec,
  UpdateRatingColorSpec,
  UpdateUserMultiplicitySpec,
  UpdateAttachmentPublicAccessSpec,
  UpdateUserNotificationSpec,
  UpdateUserDefaultValueSpec,
  UpdateButtonLabelSpec,
  UpdateButtonColorSpec,
  UpdateButtonMaxCountSpec,
  UpdateButtonResetCountSpec,
  UpdateButtonWorkflowSpec,
  UpdateSingleSelectOptionsSpec,
  UpdateSingleSelectDefaultValueSpec,
  UpdateSingleSelectAutoNewOptionsSpec,
  UpdateMultipleSelectOptionsSpec,
  UpdateMultipleSelectDefaultValueSpec,
  UpdateMultipleSelectAutoNewOptionsSpec,
  UpdateFormulaExpressionSpec,
  UpdateFormulaFormattingSpec,
  UpdateFormulaShowAsSpec,
  UpdateFormulaTimeZoneSpec,
  UpdateLinkConfigSpec,
  UpdateLinkRelationshipSpec,
  UpdateLookupOptionsSpec,
  UpdateRollupConfigSpec,
  UpdateRollupExpressionSpec,
  UpdateRollupFormattingSpec,
  UpdateRollupShowAsSpec,
  UpdateRollupTimeZoneSpec,
  RemoveSymmetricLinkFieldSpec,
  FieldId,
  Table,
  Field,
  RecordUpdateDTO,
  SearchFieldTextShape,
} from '@teable/v2-core';
import type { IPgTypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely, QueryExecutorProvider } from 'kysely';
import { sql } from 'kysely';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';
import { insertCopiedAttachmentRefs } from '../../record/attachments/attachmentTableMutations';
import { isPersistedAsGeneratedColumn } from '../../record/computed';
import type { DynamicDB } from '../../record/query-builder';
import { PostgresSchemaIntrospector } from '../rules/context/PostgresSchemaIntrospector';
import { createSchemaRuleContext } from '../rules/context/SchemaRuleContext';
import type { TableSchemaStatementBuilder } from '../rules/core';
import type { TableSchemaStatementExecutorProvider } from '../rules/core/ISchemaRule';
import { createFieldSchemaRules } from '../rules/field/FieldSchemaRulesFactory';
import { ForeignKeyRule } from '../rules/field/ForeignKeyRule';
import { GeneratedColumnRule } from '../rules/field/GeneratedColumnRule';
import { ReferenceRule } from '../rules/field/ReferenceRule';
import { dataStatement, type TableIdentifier } from '../rules/helpers';
import { quoteIdentifier, quoteLiteral } from '../rules/helpers/StatementBuilders';
import {
  generateFieldConversionStatements,
  type FieldConversionParams,
} from './FieldTypeConversionVisitor';
import { FieldValueDuplicateVisitor } from './FieldValueDuplicateVisitor';
import { isLinkTextConversionBatchField, type IExecutionContext } from '@teable/v2-core';
import { resolveColumnType } from './PostgresTableSchemaFieldColumn';
import { PostgresTableSchemaFieldCreateVisitor } from './PostgresTableSchemaFieldCreateVisitor';
import { PostgresTableSchemaFieldDeleteVisitor } from './PostgresTableSchemaFieldDeleteVisitor';

type TableSchemaUpdateVisitorParams = {
  db: Kysely<V1TeableDatabase>;
  schema: string | null;
  tableName: string;
  tableId: string;
  table: Table;
  context?: IExecutionContext;
  tableLocationsById?: ReadonlyMap<string, TableIdentifier>;
  recordUpdateCollector?: {
    add(update: RecordUpdateDTO): void;
  };
  typeValidationStrategy?: IPgTypeValidationStrategy;
};

type SelectOptionRecordUpdateRow = {
  recordId: string;
  oldVersion: number | string | bigint;
  newVersion: number | string | bigint;
  oldValue: unknown;
  newValue: unknown;
};

const toRecordVersionNumber: (value: number | string | bigint) => number = Number;

const quoteSqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const formulaStorageTypeChanged = (
  previousField: FormulaField,
  nextField: FormulaField
): boolean => {
  const visitor = new FieldValueTypeVisitor();
  const previousType = previousField.accept(visitor);
  const nextType = nextField.accept(visitor);
  if (previousType.isErr() || nextType.isErr()) return true;

  return (
    !previousType.value.cellValueType.equals(nextType.value.cellValueType) ||
    !previousType.value.isMultipleCellValue.equals(nextType.value.isMultipleCellValue)
  );
};

export class TableSchemaUpdateVisitor
  extends AbstractSpecFilterVisitor<ReadonlyArray<TableSchemaStatementBuilder>>
  implements ITableSpecVisitor<ReadonlyArray<TableSchemaStatementBuilder>>
{
  constructor(private readonly params: TableSchemaUpdateVisitorParams) {
    super();
  }

  /**
   * One schema update can emit both managed-search statements for the same
   * field; they must agree, so the retire decision is read once per update.
   */
  private readonly managedSearchRetireDecisions = new Map<string, Promise<boolean>>();

  // ============ Search index (GIN trigram) helpers ============

  /**
   * Compute the GIN trigram search index name for a field.
   * Must match the v1 naming convention in IndexBuilderPostgres.getIndexName.
   */
  private static getSearchIndexName(
    tableName: string,
    fieldId: string,
    dbFieldName: string
  ): string {
    const prefix = 'idx_trgm';
    const maxLen = 63;
    const delimiterLen = 3; // three underscores between parts
    const maxTableDbNameLen = maxLen - fieldId.length - prefix.length - delimiterLen;
    const tableDbNameLen = Math.min(maxTableDbNameLen, tableName.length);
    const dbFieldNameLen =
      maxTableDbNameLen < tableName.length
        ? 0
        : maxLen - fieldId.length - prefix.length - tableDbNameLen - delimiterLen;
    const abbDbFieldName = dbFieldName.slice(0, dbFieldNameLen);
    return `${prefix}_${tableName.slice(0, tableDbNameLen)}_${abbDbFieldName}_${fieldId}`;
  }

  /** Field types that should never participate in search indexing. */
  private static readonly SEARCH_INDEX_UNSUPPORTED_TYPES = new Set(['checkbox', 'button']);

  /**
   * Whether a field type supports search indexes.
   */
  private static fieldSupportsSearchIndex(fieldType: string): boolean {
    return !TableSchemaUpdateVisitor.SEARCH_INDEX_UNSUPPORTED_TYPES.has(fieldType);
  }

  /**
   * Whether a conversion provably leaves every search artifact valid: the
   * generated search-document projection and the trigram/btree index
   * expression both derive from the field's search text shape (plus index
   * support and multiplicity), so equality on those means the stored document
   * and index keep matching what query time builds. Errors resolve to
   * "changed" so uncertainty always triggers maintenance.
   */
  private static searchProjectionUnchanged(oldField: Field, newField: Field): boolean {
    const oldShape = resolveSearchFieldTextShape(oldField);
    const newShape = resolveSearchFieldTextShape(newField);
    if (oldShape.isErr() || newShape.isErr()) return false;

    if (
      TableSchemaUpdateVisitor.fieldSupportsSearchIndex(oldField.type().toString()) !==
      TableSchemaUpdateVisitor.fieldSupportsSearchIndex(newField.type().toString())
    ) {
      return false;
    }

    const oldMultiple = oldField.isMultipleCellValue();
    const newMultiple = newField.isMultipleCellValue();
    if (oldMultiple.isErr() || newMultiple.isErr()) return false;
    if (oldMultiple.value.toBoolean() !== newMultiple.value.toBoolean()) return false;

    const precisionOf = (shape: SearchFieldTextShape): number | undefined =>
      'precision' in shape ? shape.precision : undefined;
    return (
      oldShape.value.kind === newShape.value.kind &&
      precisionOf(oldShape.value) === precisionOf(newShape.value)
    );
  }

  /**
   * Build a DROP INDEX IF EXISTS statement for a field's search index.
   */
  private dropSearchIndexStatement(
    fieldId: string,
    dbFieldName: string
  ): TableSchemaStatementBuilder {
    const { db, schema, tableName } = this.params;
    const indexName = TableSchemaUpdateVisitor.getSearchIndexName(tableName, fieldId, dbFieldName);
    const qualifiedIndex = schema ? `"${schema}"."${indexName}"` : `"${indexName}"`;
    return {
      scope: 'data',
      compile: () => sql`DROP INDEX IF EXISTS ${sql.raw(qualifiedIndex)}`.compile(db),
    };
  }

  /**
   * Whether the managed search documents must be retired before a field schema
   * change. PostgreSQL rejects ALTER COLUMN TYPE / DROP COLUMN while a stored
   * generated document still references the source column, so the documents are
   * only kept when the recorded search contract can PROVE the field belongs to
   * no document at all (for example a field created after the document was
   * built, which the document never searched). Anything unreadable or
   * inconclusive retires, exactly as before this gate existed.
   *
   * The contract lives on the metadata plane while the documents live on the
   * data plane, and those are different databases for byodb spaces. The
   * decision therefore reads the contract through the metadata executor instead
   * of assuming the data handle can see the management tables.
   */
  private managedSearchRetireDecision(
    metaDb: TableSchemaStatementExecutorProvider,
    fieldId: string
  ): Promise<boolean> {
    const cached = this.managedSearchRetireDecisions.get(fieldId);
    if (cached) return cached;

    const decision = this.readManagedSearchRetireDecision(metaDb, fieldId);
    this.managedSearchRetireDecisions.set(fieldId, decision);
    return decision;
  }

  private async readManagedSearchRetireDecision(
    metaDb: TableSchemaStatementExecutorProvider,
    fieldId: string
  ): Promise<boolean> {
    const { tableId } = this.params;
    const relation = await metaDb.executeQuery<{ relationName: string | null }>(
      sql<{ relationName: string | null }>`
        SELECT to_regclass('table_query_search_vector_config')::text AS "relationName"
      `.compile(metaDb)
    );
    if (!relation.rows[0]?.relationName) {
      // No contract to read: keep retiring, as the unconditional path did.
      return true;
    }

    // Only a contract with recorded, non-empty coverage that excludes the field
    // proves the field belongs to no document. Unknown shapes (no row, null
    // ids, an empty id list) count as covering. The empty list is compared by
    // value, not by jsonb_array_length, so a non-array value can never raise
    // 22023 regardless of how PostgreSQL orders the FILTER operands.
    const coverage = await metaDb.executeQuery<{ rows: number; covering: number }>(
      sql<{ rows: number; covering: number }>`
        SELECT
          count(*)::int AS "rows",
          count(*) FILTER (
            WHERE CASE WHEN (to_jsonb(config)->'serving_snapshot')->'version' = '2'::jsonb
              THEN coalesce((to_jsonb(config)->'serving_snapshot')->'document'->'fields', '[]'::jsonb) @> ${JSON.stringify([{ fieldId }])}::jsonb
              ELSE field_ids IS NULL OR jsonb_typeof(field_ids) <> 'array'
                OR field_ids = '[]'::jsonb OR field_ids @> ${JSON.stringify([fieldId])}::jsonb END
          )::int AS "covering"
        FROM table_query_search_vector_config config
        WHERE table_id = ${tableId}
      `.compile(metaDb)
    );
    const row = coverage.rows[0];
    if (!row || Number(row.rows) === 0) {
      return true;
    }

    return Number(row.covering) > 0;
  }

  /**
   * A managed stored search document depends on its source columns, so PostgreSQL
   * rejects ALTER COLUMN TYPE until the managed column is removed. Drop every
   * matching generated column in one ALTER TABLE so field-delete / conversion
   * takes the AccessExclusive lock and relcache invalidation once instead of
   * once per search document (DROP COLUMN itself is catalog-only; the heap
   * rewrite happens when the post-schema projection re-adds the stored
   * generated columns from the latest Table aggregate).
   *
   * The column list is aggregated into its own variable first: an aggregate
   * query always returns one row, and format() renders a NULL %s as the empty
   * string, so testing the fully-formatted statement for NULL would EXECUTE a
   * bare "ALTER TABLE" (syntax error) on tables with no managed columns.
   *
   * The statement owns the data plane while the document contract lives on the
   * metadata plane, so the retire decision is read from the metadata executor
   * and only its SQL runs on the data handle.
   */
  private dropManagedSearchVectorColumnsStatement(fieldId: string): TableSchemaStatementBuilder {
    const visitor = this;
    const { db, schema, tableName } = this.params;
    const pgSchema = schema ?? 'public';
    const statement = `
      DO $teable_search_vector$
      DECLARE drop_actions text;
      BEGIN
        SELECT string_agg(format('DROP COLUMN IF EXISTS %I', a.attname), ', ')
        INTO drop_actions
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${quoteSqlLiteral(pgSchema)}
          AND c.relname = ${quoteSqlLiteral(tableName)}
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND a.attgenerated = 's'
          AND (
            ${managedSearchDocumentColumnPrefixes
              .map(
                (prefix) =>
                  String.raw`a.attname LIKE ${quoteSqlLiteral(managedSearchPrefixLikePattern(prefix))} ESCAPE '\'`
              )
              .join('\n            OR ')}
          );
        IF drop_actions IS NOT NULL THEN
          EXECUTE format(
            'ALTER TABLE %I.%I %s',
            ${quoteSqlLiteral(pgSchema)},
            ${quoteSqlLiteral(tableName)},
            drop_actions
          );
        END IF;
      END
      $teable_search_vector$;
    `;
    return {
      scope: 'data',
      compile: () => sql.raw(statement).compile(db),
      execute: async ({ scopedDb, metaDb }) => {
        if (!(await visitor.managedSearchRetireDecision(metaDb, fieldId))) {
          return;
        }

        await scopedDb.executeQuery(sql.raw(statement).compile(scopedDb));
      },
    };
  }

  /**
   * Retiring a document also unpublishes it, so the runtime stops resolving an
   * access path whose managed column is going away. Both effects belong to the
   * same decision as the column drop above, read from the metadata plane.
   */
  private markSearchVectorConfigRebuildPendingStatement(
    reason: string,
    fieldId: string
  ): TableSchemaStatementBuilder {
    const visitor = this;
    const { db, tableId } = this.params;
    const member = quoteSqlLiteral(JSON.stringify([{ fieldId }]));
    const ids = quoteSqlLiteral(JSON.stringify([fieldId]));
    const statement = `
      DO $teable_search_vector$
      DECLARE retire_document boolean := true;
      BEGIN
        IF to_regclass('table_query_search_vector_config') IS NOT NULL THEN
          SELECT coalesce(bool_or(CASE WHEN (to_jsonb(config)->'serving_snapshot')->'version' = '2'::jsonb
            THEN coalesce((to_jsonb(config)->'serving_snapshot')->'document'->'fields', '[]'::jsonb) @> ${member}::jsonb
            ELSE field_ids IS NULL OR jsonb_typeof(field_ids) <> 'array'
              OR field_ids = '[]'::jsonb OR field_ids @> ${ids}::jsonb END), true)
          INTO retire_document FROM table_query_search_vector_config config WHERE table_id = ${quoteSqlLiteral(tableId)};
        END IF;
        UPDATE table_meta SET search_index = jsonb_build_object(
          'version', 2, 'dbTableName', search_index->'dbTableName',
          'definitionKey', search_index->'definitionKey', 'searchScope', search_index->'searchScope',
          'fieldIds', coalesce((SELECT jsonb_agg(value->'fieldId') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(search_index->'fields') = 'array' THEN search_index->'fields' ELSE '[]'::jsonb END)), '[]'::jsonb),
          'document', jsonb_build_object('generatedColumnName', search_index->'generatedColumnName',
            'indexName', search_index->'indexName', 'provider', search_index->'provider',
            'ready', false, 'fields', search_index->'fields'))
        WHERE id = ${quoteSqlLiteral(tableId)} AND search_index->'version' = '1'::jsonb
          AND jsonb_typeof(search_index->'fields') = 'array'
          AND jsonb_typeof(search_index->'dbTableName') = 'string'
          AND jsonb_typeof(search_index->'definitionKey') = 'string'
          AND jsonb_typeof(search_index->'generatedColumnName') = 'string'
          AND jsonb_typeof(search_index->'indexName') = 'string';
        UPDATE table_meta
        SET search_index = CASE WHEN search_index->'version' = '2'::jsonb THEN
          CASE WHEN search_index->'residual'->'fields' @> ${member}::jsonb
            THEN jsonb_set(
              CASE WHEN retire_document AND search_index ? 'document'
                THEN jsonb_set(search_index, '{document,ready}', 'false'::jsonb) ELSE search_index END,
              '{residual,ready}', 'false'::jsonb)
            ELSE CASE WHEN retire_document AND search_index ? 'document'
              THEN jsonb_set(search_index, '{document,ready}', 'false'::jsonb) ELSE search_index END END
          ELSE NULL END,
          version = version + 1
        WHERE id = ${quoteSqlLiteral(tableId)};
        IF to_regclass('table_query_search_vector_config') IS NOT NULL THEN
          UPDATE table_query_search_vector_config SET status = 'rebuild_pending',
            last_inspection = jsonb_build_object('state', 'rebuild_pending',
              'staleReasons', jsonb_build_array(${quoteSqlLiteral(reason)})), last_modified_time = now()
          WHERE table_id = ${quoteSqlLiteral(tableId)} AND status IN ('ready', 'rebuild_pending')
            AND (field_ids @> ${ids}::jsonb OR field_ids IS NULL
              OR jsonb_typeof(field_ids) <> 'array' OR field_ids = '[]'::jsonb);
        END IF;
      END
      $teable_search_vector$;
    `;
    return {
      scope: 'meta',
      compile: () => sql.raw(statement).compile(db),
      execute: async ({ scopedDb, metaDb }) => {
        if (!(await visitor.managedSearchRetireDecision(metaDb, fieldId))) {
          const residual = await metaDb.executeQuery<{ affected: boolean }>(
            sql`
            SELECT coalesce(search_index->'residual'->'fields' @> ${JSON.stringify([{ fieldId }])}::jsonb, false) AS affected
            FROM table_meta WHERE id = ${tableId}
          `.compile(metaDb)
          );
          if (residual.rows[0]?.affected !== true) return;
        }
        await scopedDb.executeQuery(sql.raw(statement).compile(scopedDb));
      },
    };
  }

  /**
   * Build a conditional CREATE INDEX statement for a field's search index.
   * Only creates the index if any idx_trgm indexes already exist on the table
   * (i.e., the table has search indexing enabled).
   */
  private createSearchIndexStatement(
    field: Field,
    dbFieldName: string
  ): TableSchemaStatementBuilder | null {
    const fieldType = field.type().toString();
    if (!TableSchemaUpdateVisitor.fieldSupportsSearchIndex(fieldType)) {
      return null;
    }

    const valueTypeResult = field.accept(new FieldValueTypeVisitor());
    let useBtree = false;
    if (valueTypeResult.isOk()) {
      const cellValueType = valueTypeResult.value.cellValueType.toString();
      const isMultiple = valueTypeResult.value.isMultipleCellValue.isMultiple();
      if (cellValueType === 'boolean') {
        return null;
      }
      if (cellValueType === 'dateTime') {
        if (isMultiple) {
          return null;
        }
        useBtree = true;
      }
    }

    const { db, schema, tableName } = this.params;
    const fieldId = field.id().toString();
    const indexName = TableSchemaUpdateVisitor.getSearchIndexName(tableName, fieldId, dbFieldName);
    const pgSchema = schema ?? 'public';

    // Keep search index expressions text-compatible across field storage types
    // (e.g. numeric/jsonb), matching v1's text-oriented trigram indexing behavior.
    const isMultipleResult = field.isMultipleCellValue();
    const isMultiple = isMultipleResult.isOk() && isMultipleResult.value.toBoolean();
    const column = quoteIdentifier(dbFieldName);
    let expression = `${column}::text`;
    if (useBtree) {
      expression = column;
    } else if (!isMultiple && fieldType === 'longText') {
      expression = `REPLACE(REPLACE(REPLACE(${column}::text, CHR(13), ' '::text), CHR(10), ' '::text), CHR(9), ' '::text)`;
    }
    const createIndexSql = `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(indexName)} ON ${quoteIdentifier(pgSchema)}.${quoteIdentifier(tableName)} ${useBtree ? `USING btree (${expression})` : `USING gin ((${expression}) gin_trgm_ops)`}`;

    // Wrap in a DO block that only executes if search indexes are enabled for this table
    const body = `
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_indexes
          WHERE schemaname = ${quoteLiteral(pgSchema)}
            AND tablename = ${quoteLiteral(tableName)}
            AND indexname LIKE 'idx_trgm%'
        ) THEN
          EXECUTE ${quoteLiteral(createIndexSql)};
        END IF;
      END
    `;
    // A tag the body does not contain, so no name written into it can close the block.
    let tag = '$do$';
    for (let attempt = 0; body.includes(tag); attempt++) tag = `$do${attempt}$`;
    const createSql = `DO ${tag}${body}${tag};`;

    return {
      scope: 'data',
      compile: () => sql.raw(createSql).compile(db),
    };
  }

  private resolveDbFieldNameText(field: Field): Result<string, DomainError> {
    const dbFieldNameResult = field.dbFieldName().andThen((name) => name.value());
    if (dbFieldNameResult.isOk()) {
      return ok(dbFieldNameResult.value);
    }

    return DbFieldName.rehydrate(field.id().toString()).andThen((name) => name.value());
  }

  /**
   * Rebuilds a system column when its stored form flips between a GENERATED
   * column and a plain stored column.
   *
   * `trackedFieldIds` is what decides the stored form (`[]` means "track all",
   * persisted as GENERATED; a non-empty list is written by the mutation path),
   * so a tracking-list edit with an otherwise unchanged field type still needs
   * DDL. Without this the old generated expression keeps stamping the column on
   * every write and the tracking list has no effect.
   *
   * GENERATED → plain uses `DROP EXPRESSION`, which converts the column in place
   * and keeps the timestamps already stored for existing rows. plain → GENERATED
   * rebuilds from the system source column, which always holds the authoritative
   * instant.
   */
  private migrateGeneratedColumnState(
    oldField: Field,
    newField: Field
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName, tableId } = this.params;

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const wasGenerated = yield* isPersistedAsGeneratedColumn(oldField);
      const becomesGenerated = yield* isPersistedAsGeneratedColumn(newField);
      if (wasGenerated === becomesGenerated) return ok([]);

      const dbFieldName = yield* visitor.resolveDbFieldNameText(newField);

      if (!becomesGenerated) {
        const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
        const statement: TableSchemaStatementBuilder = {
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullTableName)} ALTER COLUMN ${sql.ref(
              dbFieldName
            )} DROP EXPRESSION`.compile(db),
        };
        return ok([statement]);
      }

      const rulesContext = { schema, tableName, tableId };
      const ctx = createSchemaRuleContext({
        db,
        metaDb: db.withoutPlugins(),
        introspector: new PostgresSchemaIntrospector(db),
        schema,
        tableName,
        tableId,
        field: newField,
      });
      const rules = yield* createFieldSchemaRules(newField, rulesContext);
      const statements: TableSchemaStatementBuilder[] = [];
      for (const rule of rules) {
        if (rule instanceof GeneratedColumnRule) {
          statements.push(...(yield* rule.up(ctx)));
        }
      }
      return ok(statements);
    });
  }

  private resolveSpecDbFieldNameText(
    fieldId: FieldId,
    dbFieldName: DbFieldName
  ): Result<string, DomainError> {
    const specDbFieldNameResult = dbFieldName.value();
    if (specDbFieldNameResult.isOk()) {
      return ok(specDbFieldNameResult.value);
    }

    const tableFieldResult = this.params.table.getField((candidate) =>
      candidate.id().equals(fieldId)
    );
    if (tableFieldResult.isErr()) {
      return err(tableFieldResult.error);
    }

    return this.resolveDbFieldNameText(tableFieldResult.value);
  }

  private addSelectOptionRecordUpdates(
    fieldId: FieldId,
    rows: ReadonlyArray<SelectOptionRecordUpdateRow>
  ): void {
    const collector = this.params.recordUpdateCollector;
    if (!collector) {
      return;
    }

    for (const row of rows) {
      collector.add({
        recordId: row.recordId,
        oldVersion: toRecordVersionNumber(row.oldVersion),
        newVersion: toRecordVersionNumber(row.newVersion),
        changes: [
          {
            fieldId: fieldId.toString(),
            oldValue: row.oldValue,
            newValue: row.newValue,
          },
        ],
      });
    }
  }

  private buildCurrentTableFieldMetadataById(): Result<
    ReadonlyMap<string, { dbFieldName: string; tableId: string }>,
    DomainError
  > {
    return safeTry<ReadonlyMap<string, { dbFieldName: string; tableId: string }>, DomainError>(
      function* (this: TableSchemaUpdateVisitor) {
        const fieldsById = new Map<string, { dbFieldName: string; tableId: string }>();
        for (const field of this.params.table.getFields()) {
          fieldsById.set(field.id().toString(), {
            dbFieldName: yield* this.resolveDbFieldNameText(field),
            tableId: this.params.tableId,
          });
        }
        return ok(fieldsById);
      }.bind(this)
    );
  }

  /**
   * Build a conditional ALTER INDEX RENAME statement for a field's search index.
   * Only executes if the old index exists.
   */
  private renameSearchIndexStatement(
    fieldId: string,
    oldDbFieldName: string,
    newDbFieldName: string
  ): TableSchemaStatementBuilder {
    const { db, schema, tableName } = this.params;
    const oldIndexName = TableSchemaUpdateVisitor.getSearchIndexName(
      tableName,
      fieldId,
      oldDbFieldName
    );
    const newIndexName = TableSchemaUpdateVisitor.getSearchIndexName(
      tableName,
      fieldId,
      newDbFieldName
    );
    const pgSchema = schema ?? 'public';
    return {
      scope: 'data',
      compile: () =>
        sql`ALTER INDEX IF EXISTS ${sql.raw(`"${pgSchema}"."${oldIndexName}"`)} RENAME TO ${sql.raw(`"${newIndexName}"`)}`.compile(
          db
        ),
    };
  }

  /**
   * Regenerate reference table entries for a field whose config changed
   * without a type conversion. Deletes old references and inserts new ones.
   */
  private regenerateFieldReferences(
    oldField: Field,
    newField: Field
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(
      function* (this: TableSchemaUpdateVisitor) {
        const rulesContext = {
          schema: this.params.schema,
          tableName: this.params.tableName,
          tableId: this.params.tableId,
        };
        const ctx = createSchemaRuleContext({
          db: this.params.db,
          metaDb: this.params.db.withoutPlugins(),
          introspector: new PostgresSchemaIntrospector(this.params.db),
          schema: rulesContext.schema,
          tableName: rulesContext.tableName,
          tableId: rulesContext.tableId,
          field: newField,
        });

        const statements: TableSchemaStatementBuilder[] = [];

        // Delete old references for this field
        const oldRules = yield* createFieldSchemaRules(oldField, rulesContext);
        for (const rule of oldRules) {
          if (rule instanceof ReferenceRule) {
            const downResult = rule.down(ctx);
            if (downResult.isOk()) {
              statements.push(...downResult.value);
            }
          }
        }

        // Insert new references based on updated field config
        const newRules = yield* createFieldSchemaRules(newField, rulesContext);
        for (const rule of newRules) {
          if (rule instanceof ReferenceRule) {
            const upResult = rule.up(ctx);
            if (upResult.isOk()) {
              statements.push(...upResult.value);
            }
          }
        }

        return ok(statements);
      }.bind(this)
    );
  }

  private buildFormulaFieldWithExpression(
    sourceField: FormulaField,
    expression: ReturnType<UpdateFormulaExpressionSpec['nextExpression']>
  ): Result<FormulaField, DomainError> {
    const valueTypeVisitor = new FieldValueTypeVisitor();
    const fieldValueTypes = this.params.table
      .getFields()
      .filter((candidate) => !candidate.id().equals(sourceField.id()))
      .flatMap((candidate) => {
        const valueTypeResult = candidate.accept(valueTypeVisitor);
        if (valueTypeResult.isErr()) return [];
        return [{ id: candidate.id(), valueType: valueTypeResult.value }];
      });

    const inferredResultType = expression.getParsedValueType(fieldValueTypes);
    const tryBuild = (clearStyle: boolean) =>
      FormulaField.create({
        id: sourceField.id(),
        name: sourceField.name(),
        expression,
        timeZone: sourceField.timeZone(),
        formatting: clearStyle ? undefined : sourceField.formatting(),
        showAs: clearStyle ? undefined : sourceField.showAs(),
        meta: sourceField.meta(),
        resultType: inferredResultType.isOk() ? inferredResultType.value : undefined,
        dependencies: sourceField.dependencies(),
      });

    let nextFieldResult = tryBuild(false);
    if (nextFieldResult.isErr()) {
      nextFieldResult = tryBuild(true);
      if (nextFieldResult.isErr()) return err(nextFieldResult.error);
    }

    const dbFieldNameResult = sourceField.dbFieldName();
    if (dbFieldNameResult.isOk()) {
      const setDbFieldNameResult = nextFieldResult.value.setDbFieldName(dbFieldNameResult.value);
      if (setDbFieldNameResult.isErr()) return err(setDbFieldNameResult.error);
    }

    return ok(nextFieldResult.value);
  }

  private buildFormulaConversionStatements(
    spec: UpdateFormulaExpressionSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const fieldResult = this.params.table.getField((field) => field.id().equals(spec.fieldId()));
    if (fieldResult.isErr()) return err(fieldResult.error);
    const field = fieldResult.value;
    if (!(field instanceof FormulaField)) {
      return ok([]);
    }

    const previousFieldResult = this.buildFormulaFieldWithExpression(
      field,
      spec.previousExpression()
    );
    if (previousFieldResult.isErr()) return err(previousFieldResult.error);
    const nextFieldResult = this.buildFormulaFieldWithExpression(field, spec.nextExpression());
    if (nextFieldResult.isErr()) return err(nextFieldResult.error);
    const storageTypeChanged = formulaStorageTypeChanged(
      previousFieldResult.value,
      nextFieldResult.value
    );
    spec.markDbStorageTypeChanged(storageTypeChanged);
    const generated = field.isPersistedAsGeneratedColumn();
    if (generated.isErr()) return err(generated.error);
    if (!storageTypeChanged && !generated.value) {
      return this.regenerateFieldReferences(previousFieldResult.value, nextFieldResult.value);
    }

    const dbFieldNameResult = this.resolveDbFieldNameText(field);
    if (dbFieldNameResult.isErr()) return err(dbFieldNameResult.error);

    return generateFieldConversionStatements(
      {
        db: this.params.db,
        schema: this.params.schema,
        tableName: this.params.tableName,
        tableId: this.params.tableId,
        dbFieldName: dbFieldNameResult.value,
        fieldId: field.id().toString(),
        typeValidationStrategy: this.params.typeValidationStrategy,
      },
      previousFieldResult.value,
      nextFieldResult.value
    );
  }

  private buildLookupConversionStatements(
    spec: UpdateLookupOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    if (spec.previousOptions().lookupFieldId().equals(spec.nextOptions().lookupFieldId())) {
      return ok([]);
    }

    const fieldResult = this.params.table.getField((field) => field.id().equals(spec.fieldId()));
    if (fieldResult.isErr()) return err(fieldResult.error);
    const field = fieldResult.value;
    if (!(field instanceof LookupField)) return ok([]);

    const columnTypeResult = resolveColumnType(field);
    if (columnTypeResult.isErr()) return err(columnTypeResult.error);
    const columnType = String(columnTypeResult.value);
    const expectedDataType = columnType === 'timestamptz' ? 'timestamp with time zone' : columnType;

    const dbFieldNameResult = this.resolveDbFieldNameText(field);
    if (dbFieldNameResult.isErr()) return err(dbFieldNameResult.error);
    const dbFieldName = dbFieldNameResult.value;
    const { schema, tableName } = this.params;
    const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
    const compileAlter = (executorProvider: QueryExecutorProvider) =>
      sql`ALTER TABLE ${sql.raw(fullTableName)} ALTER COLUMN ${sql.ref(dbFieldName)} TYPE ${sql.raw(columnType)} USING NULL::${sql.raw(columnType)}`.compile(
        executorProvider
      );

    return ok([
      {
        scope: 'data',
        compile: compileAlter,
        execute: async ({ scopedDb }) => {
          const introspector = new PostgresSchemaIntrospector(
            scopedDb as unknown as Kysely<unknown>
          );
          const currentColumnResult = await introspector.getColumn(schema, tableName, dbFieldName);
          if (currentColumnResult.isErr()) {
            throw new Error(currentColumnResult.error.message);
          }
          const currentColumn = currentColumnResult.value;
          if (!currentColumn) {
            throw new Error(`Lookup column not found: ${dbFieldName}`);
          }
          if (currentColumn.dataType === expectedDataType) return;

          await scopedDb.executeQuery(compileAlter(scopedDb));
        },
      },
    ]);
  }

  visitTableRename(
    _spec: TableRenameSpec
  ): Result<readonly TableSchemaStatementBuilder[], DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateProperties(
    _spec: TableUpdatePropertiesSpec
  ): Result<readonly TableSchemaStatementBuilder[], DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableAddField(
    spec: TableAddFieldSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const fieldVisitor = PostgresTableSchemaFieldCreateVisitor.forSchemaUpdate(this.params);
    const addCond = this.addCond.bind(this);
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      // Existing generated-text documents intentionally keep their configured
      // field set when a new field is added. The new field becomes searchable
      // only after an explicit search access-path reconfiguration.
      const statements = [...(yield* spec.field().accept(fieldVisitor))];
      const dbFieldName = yield* visitor.resolveDbFieldNameText(spec.field());
      const createSearchIdx = visitor.createSearchIndexStatement(spec.field(), dbFieldName);
      if (createSearchIdx) {
        statements.push(createSearchIdx);
      }
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableAddFields(
    spec: TableAddFieldsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const fieldVisitor = PostgresTableSchemaFieldCreateVisitor.forSchemaUpdate(this.params);
    const addCond = this.addCond.bind(this);
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const statements: TableSchemaStatementBuilder[] = [];
      for (const field of spec.fields()) {
        statements.push(...(yield* field.accept(fieldVisitor)));
        const dbFieldName = yield* visitor.resolveDbFieldNameText(field);
        const createSearchIdx = visitor.createSearchIndexStatement(field, dbFieldName);
        if (createSearchIdx) {
          statements.push(createSearchIdx);
        }
      }
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableAddView(
    _spec: TableAddViewSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    // Adding a view creates no `__row_<viewId>` storage (T7569): a missing
    // column reads as `__auto_number` order. Writes that need a manual order
    // create it online before their transaction (ensureRowOrderColumnOnline,
    // or ITableSchemaRepository.prepareViewRowOrderStorage for
    // TableEnsureViewRowOrderSpec). Emitting ALTER/UPDATE/CREATE INDEX here
    // would hold AccessExclusiveLock through a full-table backfill until the
    // request transaction commits (T7251, T7541).
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableEnsureViewRowOrder(
    spec: TableEnsureViewRowOrderSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return this.visitTableAddView(TableAddViewSpec.create(spec.view()));
  }

  visitTableRemoveView(
    _spec: TableRemoveViewSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableRenameView(
    _spec: TableRenameViewSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewDescription(
    _spec: TableUpdateViewDescriptionSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewLocked(
    _spec: TableUpdateViewLockedSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewOrder(
    _spec: TableUpdateViewOrderSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableRemoveField(
    spec: TableRemoveFieldSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const addCond = this.addCond.bind(this);
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      // Another live field can map to the same physical column when db field
      // name de-duplication raced; the column must survive this field's removal.
      const removedDbFieldName = yield* visitor.resolveDbFieldNameText(spec.field());
      const preserveSharedColumn = visitor.params.table.getFields().some(
        (candidate) =>
          !candidate.id().equals(spec.field().id()) &&
          visitor
            .resolveDbFieldNameText(candidate)
            .map((candidateDbFieldName) => candidateDbFieldName === removedDbFieldName)
            .unwrapOr(false)
      );
      const fieldVisitor = PostgresTableSchemaFieldDeleteVisitor.forSchemaUpdate(visitor.params, {
        preserveSharedColumn,
      });
      const removedFieldId = spec.field().id().toString();
      const statements = [
        visitor.markSearchVectorConfigRebuildPendingStatement(
          'source_field_removed',
          removedFieldId
        ),
        visitor.dropManagedSearchVectorColumnsStatement(removedFieldId),
        ...(yield* spec.field().accept(fieldVisitor)),
      ];
      if (spec.discardCellReferences && spec.field().type().equals(FieldType.attachment())) {
        const db = visitor.params.db as unknown as Kysely<DynamicDB>;
        statements.push(
          dataStatement(
            db
              .deleteFrom('attachments_table')
              .where('table_id', '=', visitor.params.tableId)
              .where('field_id', '=', removedFieldId)
          )
        );
      }
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableUpdateViewColumnMeta(
    _: TableUpdateViewColumnMetaSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewOptions(
    _: TableUpdateViewOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewShareMeta(
    _spec: TableUpdateViewShareMetaSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewShareId(
    _spec: TableUpdateViewShareIdSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewShareState(
    _spec: TableUpdateViewShareStateSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateViewQueryDefaults(
    _: TableUpdateViewQueryDefaultsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableAddSelectOptions(
    _spec: TableAddSelectOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableDuplicateField(
    spec: TableDuplicateFieldSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const fieldVisitor = PostgresTableSchemaFieldCreateVisitor.forSchemaUpdate(this.params);
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      // 1. Create the new column schema (like addField)
      const schemaStatements = yield* spec.newField().accept(fieldVisitor);

      // 2. If includeRecordValues, add value duplication statements
      if (spec.includeRecordValues()) {
        const sourceField = spec.sourceField();
        const newField = spec.newField();

        const sourceDbFieldName = yield* visitor.resolveDbFieldNameText(sourceField);
        const targetDbFieldName = yield* visitor.resolveDbFieldNameText(newField);

        const valueVisitor = FieldValueDuplicateVisitor.create(visitor.params.db, {
          schema: visitor.params.schema,
          tableName: visitor.params.tableName,
          sourceDbFieldName,
          targetDbFieldName,
          newField,
        });
        const valueStatements = yield* sourceField.accept(valueVisitor);
        const valueDuplicationStatements: TableSchemaStatementBuilder[] = valueStatements.map(
          (query) => ({
            scope: 'data',
            compile: () => query,
          })
        );

        if (newField.type().equals(FieldType.attachment())) {
          const { context, db, schema, tableName, tableId } = visitor.params;
          if (!context)
            return err(domainError.invariant({ message: 'Missing field copy context' }));
          const target = schema ? sql.id(schema, tableName) : sql.id(tableName);
          const refs = insertCopiedAttachmentRefs(
            db as unknown as Kysely<DynamicDB>,
            target,
            [{ column: targetDbFieldName, fieldId: newField.id().toString() }],
            tableId,
            context.actorId.toString()
          ).compile();
          valueDuplicationStatements.push({ scope: 'data', compile: () => refs });
        }
        const allStatements = [...schemaStatements, ...valueDuplicationStatements];
        yield* addCond(allStatements);
        return ok(allStatements);
      }

      yield* addCond(schemaStatements);
      return ok(schemaStatements);
    });
  }

  visitTableByBaseId(
    _: TableByBaseIdSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableByBaseIdSpec is not supported for table schema updates',
      })
    );
  }

  visitTableById(
    _: TableByIdSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({ message: 'TableByIdSpec is not supported for table schema updates' })
    );
  }

  visitTableByViewId(
    _: TableByViewIdSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableByViewIdSpec is not supported for table schema updates',
      })
    );
  }

  visitTableWithViewIds(
    _: TableWithViewIdsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableWithViewIdsSpec is not supported for table schema updates',
      })
    );
  }

  visitTableWithPrimaryField(
    _: TableWithPrimaryFieldSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableWithPrimaryFieldSpec is not supported for table schema updates',
      })
    );
  }

  visitTableWithFieldIds(
    _: TableWithFieldIdsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableWithFieldIdsSpec is not supported for table schema updates',
      })
    );
  }

  visitTableByIncomingReferenceToTable(
    _: TableByIncomingReferenceToTableSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableByIncomingReferenceToTableSpec is not supported for table schema updates',
      })
    );
  }

  visitTableByIds(
    _: TableByIdsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableByIdsSpec is not supported for table schema updates',
      })
    );
  }

  visitTableByName(
    _: TableByNameSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableByNameLike(
    _: TableByNameLikeSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    return err(
      domainError.validation({
        message: 'TableByNameLikeSpec is not supported for table schema updates',
      })
    );
  }

  // ============ Common Field Update specs ============
  // These don't change the database schema, only metadata

  visitTableUpdateFieldName(
    _spec: TableUpdateFieldNameSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    // Field name changes don't affect schema - db_field_name stays the same
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateFieldDbFieldName(
    spec: TableUpdateFieldDbFieldNameSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const previousName = yield* spec.previousDbFieldName().value();
      const nextName = yield* spec.nextDbFieldName().value();
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
      const fieldId = spec.fieldId().toString();

      const statements: TableSchemaStatementBuilder[] = [
        {
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullTableName)} RENAME COLUMN ${sql.ref(previousName)} TO ${sql.ref(nextName)}`.compile(
              db
            ),
        },
        // Rename the search index to match the new db field name
        visitor.renameSearchIndexStatement(fieldId, previousName, nextName),
      ];

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableUpdateFieldType(
    spec: TableUpdateFieldTypeSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      if (!spec.isTypeConversion()) {
        // Even without a type conversion, references may have changed
        // (e.g., ConditionalRollup filter/config changed). Regenerate reference entries.
        const referenceStatements = yield* visitor.regenerateFieldReferences(
          spec.oldField(),
          spec.newField()
        );
        // A system field's stored form is decided by its configuration, not by
        // its type: LastModifiedTime/LastModifiedBy switch between a GENERATED
        // column and a plain stored column when trackedFieldIds changes. That
        // transition has the same field type on both sides, so it must be
        // handled here or the generated expression keeps stamping every write.
        const generatedColumnStatements = yield* visitor.migrateGeneratedColumnState(
          spec.oldField(),
          spec.newField()
        );
        const statements: TableSchemaStatementBuilder[] = [
          ...referenceStatements,
          ...generatedColumnStatements,
        ];
        yield* addCond(statements);
        return ok(statements);
      }

      const oldField = spec.oldField();
      const newField = spec.newField();

      // Get the db field name from the old field
      const dbFieldNameResult = visitor.resolveDbFieldNameText(oldField);
      if (dbFieldNameResult.isErr()) {
        return err(dbFieldNameResult.error);
      }
      const dbFieldName = dbFieldNameResult.value;

      // A type conversion rebuilds the field definition, which resets the
      // unique/notNull flags in the domain model (matching v1's contract:
      // conversion clears validation constraints). The in-place ALTER TYPE
      // keeps the underlying constraint/index alive, so drop them explicitly —
      // otherwise a ghost constraint keeps rejecting writes that the field
      // metadata says are allowed. Dropping before the conversion also lets
      // casts that collapse values (e.g. '42'/'042' → 42) succeed like v1.
      const constraintCleanupStatements: TableSchemaStatementBuilder[] = [];
      const { schema, tableName } = visitor.params;
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;
      if (oldField.unique().toBoolean() && !newField.unique().toBoolean()) {
        const constraintName = `${tableName}_${dbFieldName}_unique`;
        const quotedIndexName = schema ? `"${schema}"."${constraintName}"` : `"${constraintName}"`;
        constraintCleanupStatements.push(
          {
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullTableName)} DROP CONSTRAINT IF EXISTS ${sql.ref(constraintName)}`.compile(
                visitor.params.db
              ),
          },
          {
            scope: 'data',
            compile: () =>
              sql`DROP INDEX IF EXISTS ${sql.raw(quotedIndexName)}`.compile(visitor.params.db),
          }
        );
      }
      if (oldField.notNull().toBoolean() && !newField.notNull().toBoolean()) {
        constraintCleanupStatements.push({
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullTableName)} ALTER COLUMN ${sql.ref(dbFieldName)} DROP NOT NULL`.compile(
              visitor.params.db
            ),
        });
      }

      // Generate conversion statements
      const conversionParams: FieldConversionParams = {
        db: visitor.params.db,
        schema: visitor.params.schema,
        tableName: visitor.params.tableName,
        tableId: visitor.params.tableId,
        dbFieldName,
        fieldId: newField.id().toString(),
        tableLocationsById: visitor.params.tableLocationsById,
        fieldsById: yield* visitor.buildCurrentTableFieldMetadataById(),
        typeValidationStrategy: visitor.params.typeValidationStrategy,
        preserveLinkStorage: isLinkTextConversionBatchField(
          visitor.params.context,
          visitor.params.tableId,
          newField.id().toString()
        ),
      };

      const conversionStatements = yield* generateFieldConversionStatements(
        conversionParams,
        oldField,
        newField
      );

      // Regenerate reference entries so the reference table reflects the new
      // field type's dependencies (e.g., ConditionalRollup filter field refs).
      const referenceStatements = yield* visitor.regenerateFieldReferences(oldField, newField);

      // PostgreSQL rejects ALTER COLUMN TYPE while a generated search document
      // still depends on the source column. Skip that rewrite — and the matching
      // GIN index drop/create — only when conversion is metadata-only (empty
      // DDL) AND the search text shape is unchanged, e.g. singleSelect → text
      // keeps the text column, every cell value, and the plain projection.
      // Empty DDL alone is not enough: singleLineText → longText emits no DDL
      // yet flips the projection to multiline, which invalidates both the
      // stored document and the trigram index expression.
      const fieldId = newField.id().toString();
      const needsSearchMaintenance =
        conversionStatements.length > 0 ||
        !TableSchemaUpdateVisitor.searchProjectionUnchanged(oldField, newField);
      const statements: TableSchemaStatementBuilder[] = [];
      if (needsSearchMaintenance) {
        statements.push(
          visitor.markSearchVectorConfigRebuildPendingStatement(
            'source_field_type_changed',
            fieldId
          ),
          visitor.dropManagedSearchVectorColumnsStatement(fieldId),
          visitor.dropSearchIndexStatement(fieldId, dbFieldName)
        );
      }
      statements.push(
        ...constraintCleanupStatements,
        ...conversionStatements,
        ...referenceStatements
      );
      if (needsSearchMaintenance) {
        const createSearchIdx = visitor.createSearchIndexStatement(newField, dbFieldName);
        if (createSearchIdx) statements.push(createSearchIdx);
      }
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableUpdateFieldConstraints(
    spec: TableUpdateFieldConstraintsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const dbFieldName = yield* visitor.resolveSpecDbFieldNameText(
        spec.fieldId(),
        spec.dbFieldName()
      );
      const statements: TableSchemaStatementBuilder[] = [];

      const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;
      const fullTableName = schema
        ? `${quoteIdentifier(schema)}.${quoteIdentifier(tableName)}`
        : quoteIdentifier(tableName);
      const quoteLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

      // Handle NOT NULL constraint changes
      if (spec.isNotNullChanging()) {
        if (spec.nextNotNull().toBoolean()) {
          // Add NOT NULL constraint
          statements.push({
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullTableName)} ALTER COLUMN ${sql.ref(dbFieldName)} SET NOT NULL`.compile(
                db
              ),
          });
        } else {
          // Remove NOT NULL constraint
          statements.push({
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullTableName)} ALTER COLUMN ${sql.ref(dbFieldName)} DROP NOT NULL`.compile(
                db
              ),
          });
        }

        // Toggling required on a link that hosts its own FK column changes the FK's
        // ON DELETE action (RESTRICT vs SET NULL). Rebuild the constraint through the
        // same schema rules that created it so host table, target resolution
        // (including cross-base via table_meta) and naming stay in one place.
        const fieldResult = visitor.params.table.getField((candidate) =>
          candidate.id().equals(spec.fieldId())
        );
        if (fieldResult.isOk() && fieldResult.value.type().equals(FieldType.link())) {
          const linkField = fieldResult.value as LinkField;
          const relationship = linkField.relationship().toString();
          // Only the FK-hosting side (manyOne, or the oneOne side whose FK column is
          // its own; the symmetric side reports '__id') owns the constraint action.
          const hostsFkColumn =
            (relationship === 'manyOne' || relationship === 'oneOne') &&
            linkField.foreignKeyNameString().unwrapOr('__id') !== '__id';
          if (hostsFkColumn) {
            yield* linkField.setNotNull(spec.nextNotNull());
            const ruleCtx = createSchemaRuleContext({
              db: visitor.params.db,
              metaDb: visitor.params.db.withoutPlugins(),
              introspector: new PostgresSchemaIntrospector(visitor.params.db),
              schema: visitor.params.schema,
              tableName: visitor.params.tableName,
              tableId: visitor.params.tableId,
              field: linkField,
            });
            const rules = yield* createFieldSchemaRules(linkField, {
              schema: visitor.params.schema,
              tableName: visitor.params.tableName,
              tableId: visitor.params.tableId,
              tableLocationsById: visitor.params.tableLocationsById,
            });
            for (const rule of rules) {
              if (!(rule instanceof ForeignKeyRule)) continue;
              statements.push(...(yield* rule.down(ruleCtx)), ...(yield* rule.up(ruleCtx)));
            }
          }
        }
      }

      // Handle UNIQUE constraint changes
      if (spec.isUniqueChanging()) {
        // Generate constraint name based on table and column
        const constraintName = `${tableName}_${dbFieldName}_unique`;

        if (spec.nextUnique().toBoolean()) {
          // Add UNIQUE constraint
          statements.push({
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullTableName)} ADD CONSTRAINT ${sql.ref(constraintName)} UNIQUE (${sql.ref(dbFieldName)})`.compile(
                db
              ),
          });
        } else {
          // Resolve ownership from the catalog: names may be truncated by PostgreSQL
          // or left unchanged by a column rename, and another column can share a prefix.
          statements.push({
            scope: 'data',
            compile: () =>
              sql
                .raw(
                  `DO $teable_unique$
DECLARE
  target_table oid := to_regclass(${quoteLiteral(fullTableName)});
  target_column smallint;
  owned record;
BEGIN
  SELECT attnum INTO target_column FROM pg_attribute
    WHERE attrelid = target_table AND attname = ${quoteLiteral(dbFieldName)} AND NOT attisdropped;
  FOR owned IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = target_table AND contype = 'u'
      AND conkey = ARRAY[target_column]::smallint[]
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target_table::regclass, owned.conname);
  END LOOP;
  FOR owned IN
    SELECT indexrelid FROM pg_index
    WHERE indrelid = target_table AND indisunique AND NOT indisprimary
      AND indnkeyatts = 1 AND indkey[0] = target_column
      AND indexprs IS NULL AND indpred IS NULL
      AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conindid = indexrelid)
  LOOP
    EXECUTE format('DROP INDEX %s', owned.indexrelid::regclass);
  END LOOP;
END
$teable_unique$`
                )
                .compile(db),
          });
        }
      }

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableUpdateFieldHasError(
    spec: TableUpdateFieldHasErrorSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const addCond = this.addCond.bind(this);
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const statements: TableSchemaStatementBuilder[] = [];
      const field = yield* visitor.params.table.getField((candidate) =>
        candidate.id().equals(spec.fieldId())
      );
      const ctx = createSchemaRuleContext({
        db: visitor.params.db,
        metaDb: visitor.params.db.withoutPlugins(),
        introspector: new PostgresSchemaIntrospector(visitor.params.db),
        schema: visitor.params.schema,
        tableName: visitor.params.tableName,
        tableId: visitor.params.tableId,
        field,
      });
      const rules = yield* createFieldSchemaRules(field, {
        schema: visitor.params.schema,
        tableName: visitor.params.tableName,
        tableId: visitor.params.tableId,
      });

      for (const rule of rules) {
        if (!(rule instanceof ReferenceRule)) {
          continue;
        }
        const downResult = rule.down(ctx);
        if (downResult.isOk()) {
          statements.push(...downResult.value);
        }
      }

      if (spec.isSettingError()) {
        const dbFieldName = yield* visitor.resolveDbFieldNameText(field);
        const fullTableName = visitor.params.schema
          ? `"${visitor.params.schema}"."${visitor.params.tableName}"`
          : `"${visitor.params.tableName}"`;
        // Keep errored computed fields aligned with query behavior (undefined/null)
        // by clearing any stale persisted values.
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = NULL`.compile(
              visitor.params.db
            ),
        });
      } else {
        for (const rule of rules) {
          if (!(rule instanceof ReferenceRule)) {
            continue;
          }
          const upResult = rule.up(ctx);
          if (upResult.isOk()) {
            statements.push(...upResult.value);
          }
        }
      }
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitTableUpdateFieldAiConfig(
    _spec: TableUpdateFieldAiConfigSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitTableUpdateFieldDescription(
    _spec: TableUpdateFieldDescriptionSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ SingleLineText Update specs ============

  visitUpdateSingleLineTextShowAs(
    _spec: UpdateSingleLineTextShowAsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateSingleLineTextDefaultValue(
    _spec: UpdateSingleLineTextDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ LongText Update specs ============

  visitUpdateLongTextShowAs(
    _spec: UpdateLongTextShowAsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateLongTextDefaultValue(
    _spec: UpdateLongTextDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Number Update specs ============

  visitUpdateNumberFormatting(
    _spec: UpdateNumberFormattingSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateNumberShowAs(
    _spec: UpdateNumberShowAsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateNumberDefaultValue(
    _spec: UpdateNumberDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Date Update specs ============

  visitUpdateDateFormatting(
    _spec: UpdateDateFormattingSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateDateDefaultValue(
    _spec: UpdateDateDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Checkbox Update specs ============

  visitUpdateCheckboxDefaultValue(
    _spec: UpdateCheckboxDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Rating Update specs ============

  visitUpdateRatingMax(
    spec: UpdateRatingMaxSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    // Only clamp values if max is being reduced
    if (!spec.isMaxReducing()) {
      const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
      return this.addCond(statements).map(() => statements);
    }

    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const dbFieldName = yield* visitor.resolveSpecDbFieldNameText(
        spec.fieldId(),
        spec.dbFieldName()
      );
      const newMax = spec.nextMax().toNumber();

      // Build schema-qualified table name
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;

      // Clamp values: UPDATE records SET col = newMax WHERE col > newMax
      const statements: TableSchemaStatementBuilder[] = [
        {
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = ${newMax} WHERE ${sql.ref(dbFieldName)} > ${newMax}`.compile(
              db
            ),
        },
      ];

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitUpdateRatingIcon(
    _spec: UpdateRatingIconSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateRatingColor(
    _spec: UpdateRatingColorSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ User Update specs ============

  visitUpdateUserMultiplicity(
    spec: UpdateUserMultiplicitySpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    // Only process if multiplicity is actually changing
    if (!spec.isMultipleToSingle() && !spec.isSingleToMultiple()) {
      const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
      return this.addCond(statements).map(() => statements);
    }

    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const dbFieldName = yield* visitor.resolveSpecDbFieldNameText(
        spec.fieldId(),
        spec.dbFieldName()
      );
      const statements: TableSchemaStatementBuilder[] = [];

      // Build schema-qualified table name
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;

      if (spec.isMultipleToSingle()) {
        // Array → Single: Extract first element from jsonb array
        // User field stores as jsonb, so we extract the first element
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = (${sql.ref(dbFieldName)}->0) WHERE ${sql.ref(dbFieldName)} IS NOT NULL AND jsonb_array_length(${sql.ref(dbFieldName)}) > 0`.compile(
              db
            ),
        });
      } else if (spec.isSingleToMultiple()) {
        // Single → Array: Wrap in jsonb array
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = jsonb_build_array(${sql.ref(dbFieldName)}) WHERE ${sql.ref(dbFieldName)} IS NOT NULL`.compile(
              db
            ),
        });
      }

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitUpdateAttachmentPublicAccess(
    _spec: UpdateAttachmentPublicAccessSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateUserNotification(
    _spec: UpdateUserNotificationSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateUserDefaultValue(
    _spec: UpdateUserDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Button Update specs ============

  visitUpdateButtonLabel(
    _spec: UpdateButtonLabelSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateButtonColor(
    _spec: UpdateButtonColorSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateButtonMaxCount(
    _spec: UpdateButtonMaxCountSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateButtonResetCount(
    _spec: UpdateButtonResetCountSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateButtonWorkflow(
    spec: UpdateButtonWorkflowSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const statements: TableSchemaStatementBuilder[] = [];

      const workflowChanged =
        spec.previousWorkflow()?.toDto().id !== spec.nextWorkflow()?.toDto().id;
      if (workflowChanged) {
        // Clear click counts when the workflow identity changes so they cannot be
        // attributed to a different workflow.
        const field = yield* visitor.params.table.getField((candidate) =>
          candidate.id().equals(spec.fieldId())
        );
        const dbFieldName = yield* visitor.resolveDbFieldNameText(field);
        const fullTableName = visitor.params.schema
          ? `"${visitor.params.schema}"."${visitor.params.tableName}"`
          : `"${visitor.params.tableName}"`;

        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = NULL WHERE ${sql.ref(dbFieldName)} IS NOT NULL`.compile(
              visitor.params.db
            ),
        });
      }

      yield* addCond(statements);
      return ok(statements);
    });
  }

  // ============ SingleSelect Update specs ============

  visitUpdateSingleSelectOptions(
    spec: UpdateSingleSelectOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const dbFieldName = yield* visitor.resolveSpecDbFieldNameText(
        spec.fieldId(),
        spec.dbFieldName()
      );
      const statements: TableSchemaStatementBuilder[] = [];

      // Build schema-qualified table name
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;

      // Handle renamed options: UPDATE records SET col = 'new_name' WHERE col = 'old_name'
      for (const { previous, next } of spec.renamedOptions()) {
        const oldName = previous.name().toString();
        const newName = next.name().toString();
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullTableName)} SET ${sql.ref(dbFieldName)} = ${newName} WHERE ${sql.ref(dbFieldName)} = ${oldName}`.compile(
              db
            ),
        });
      }

      // Handle removed options: UPDATE records SET col = NULL WHERE col = 'deleted_name'
      for (const removed of spec.removedOptions()) {
        const deletedName = removed.name().toString();
        const compile = () =>
          sql<SelectOptionRecordUpdateRow>`
            UPDATE ${sql.raw(fullTableName)}
            SET ${sql.ref(dbFieldName)} = NULL,
                ${sql.ref('__version')} = ${sql.ref('__version')} + 1
            WHERE ${sql.ref(dbFieldName)} = ${deletedName}
            RETURNING ${sql.ref('__id')} AS "recordId",
              (${sql.ref('__version')} - 1) AS "oldVersion",
              ${sql.ref('__version')} AS "newVersion",
              ${deletedName} AS "oldValue",
              NULL AS "newValue"
          `.compile(db);
        statements.push({
          scope: 'data',
          compile,
          execute: async ({ scopedDb }) => {
            const result = await scopedDb.executeQuery<SelectOptionRecordUpdateRow>(compile());
            visitor.addSelectOptionRecordUpdates(spec.fieldId(), result.rows);
          },
        });
      }

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitUpdateSingleSelectDefaultValue(
    _spec: UpdateSingleSelectDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateSingleSelectAutoNewOptions(
    _spec: UpdateSingleSelectAutoNewOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ MultipleSelect Update specs ============

  visitUpdateMultipleSelectOptions(
    spec: UpdateMultipleSelectOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const dbFieldName = yield* visitor.resolveSpecDbFieldNameText(
        spec.fieldId(),
        spec.dbFieldName()
      );
      const statements: TableSchemaStatementBuilder[] = [];

      // Build schema-qualified table name
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;

      // Handle renamed options: replace JSONB array values
      for (const { previous, next } of spec.renamedOptions()) {
        const oldName = previous.name().toString();
        const newName = next.name().toString();
        statements.push({
          scope: 'data',
          compile: () =>
            sql`
              UPDATE ${sql.raw(fullTableName)}
              SET ${sql.ref(dbFieldName)} = (
                SELECT jsonb_agg(CASE WHEN value = ${oldName} THEN ${newName} ELSE value END)
                FROM jsonb_array_elements_text(${sql.ref(dbFieldName)}) AS value
              )
              WHERE jsonb_typeof(${sql.ref(dbFieldName)}) = 'array'
                AND ${sql.ref(dbFieldName)} ? ${oldName}
            `.compile(db),
        });
      }

      // Handle removed options: filter JSONB array values
      for (const removed of spec.removedOptions()) {
        const deletedName = removed.name().toString();
        const compile = () =>
          sql<SelectOptionRecordUpdateRow>`
            WITH candidates AS (
              SELECT ${sql.ref('__id')} AS "recordId",
                ${sql.ref('__version')} AS "oldVersion",
                ${sql.ref(dbFieldName)} AS "oldValue",
                (
                  SELECT jsonb_agg(value)
                  FROM jsonb_array_elements_text(${sql.ref(dbFieldName)}) AS value
                  WHERE value <> ${deletedName}
                ) AS "newValue"
              FROM ${sql.raw(fullTableName)}
              WHERE jsonb_typeof(${sql.ref(dbFieldName)}) = 'array'
                AND ${sql.ref(dbFieldName)} ? ${deletedName}
            )
            UPDATE ${sql.raw(fullTableName)} AS t
            SET ${sql.ref(dbFieldName)} = candidates."newValue",
                ${sql.ref('__version')} = t.${sql.ref('__version')} + 1
            FROM candidates
            WHERE t.${sql.ref('__id')} = candidates."recordId"
            RETURNING t.${sql.ref('__id')} AS "recordId",
              candidates."oldVersion" AS "oldVersion",
              t.${sql.ref('__version')} AS "newVersion",
              candidates."oldValue" AS "oldValue",
              candidates."newValue" AS "newValue"
          `.compile(db);
        statements.push({
          scope: 'data',
          compile,
          execute: async ({ scopedDb }) => {
            const result = await scopedDb.executeQuery<SelectOptionRecordUpdateRow>(compile());
            visitor.addSelectOptionRecordUpdates(spec.fieldId(), result.rows);
          },
        });
      }

      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitUpdateMultipleSelectDefaultValue(
    _spec: UpdateMultipleSelectDefaultValueSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateMultipleSelectAutoNewOptions(
    _spec: UpdateMultipleSelectAutoNewOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Formula Update specs ============

  visitUpdateFormulaExpression(
    spec: UpdateFormulaExpressionSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    const addCond = this.addCond.bind(this);
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const statements = yield* visitor.buildFormulaConversionStatements(spec);
      yield* addCond(statements);
      return ok(statements);
    });
  }

  visitUpdateFormulaFormatting(
    _spec: UpdateFormulaFormattingSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateFormulaShowAs(
    _spec: UpdateFormulaShowAsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateFormulaTimeZone(
    _spec: UpdateFormulaTimeZoneSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Link Update specs ============

  visitUpdateLinkConfig(
    _spec: UpdateLinkConfigSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    // Link config changes (relationship type, oneWay↔twoWay) may require junction table updates
    // Deferred to link relationship implementation phase - currently only metadata is updated
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateLinkRelationship(
    spec: UpdateLinkRelationshipSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const { db } = this.params;
    const addCond = this.addCond.bind(this);
    const fullHostTableName = this.params.schema
      ? `"${this.params.schema}"."${this.params.tableName}"`
      : `"${this.params.tableName}"`;
    const dbFieldNameResult = this.resolveSpecDbFieldNameText(spec.fieldId(), spec.dbFieldName());
    if (dbFieldNameResult.isErr()) {
      return err(dbFieldNameResult.error);
    }
    const dbFieldName = dbFieldNameResult.value;
    const previousIsMultiple = spec.previousRelationship().isMultipleValue();
    const nextIsMultiple = spec.nextRelationship().isMultipleValue();

    const buildLinkValueShapeRewriteStatements = (): TableSchemaStatementBuilder[] => {
      if (previousIsMultiple === nextIsMultiple) {
        return [];
      }

      if (nextIsMultiple) {
        return [
          {
            scope: 'data',
            compile: () =>
              sql`UPDATE ${sql.raw(fullHostTableName)}
                  SET ${sql.ref(dbFieldName)} = CASE
                    WHEN ${sql.ref(dbFieldName)} IS NULL THEN NULL
                    WHEN jsonb_typeof(${sql.ref(dbFieldName)}::jsonb) = 'array'
                      THEN ${sql.ref(dbFieldName)}::jsonb
                    ELSE jsonb_build_array(${sql.ref(dbFieldName)}::jsonb)
                  END`.compile(db),
          },
        ];
      }

      return [
        {
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullHostTableName)}
                SET ${sql.ref(dbFieldName)} = CASE
                  WHEN ${sql.ref(dbFieldName)} IS NULL THEN NULL
                  WHEN jsonb_typeof(${sql.ref(dbFieldName)}::jsonb) = 'array' THEN
                    CASE
                      WHEN jsonb_array_length(${sql.ref(dbFieldName)}::jsonb) > 0
                        THEN (${sql.ref(dbFieldName)}::jsonb -> 0)
                      ELSE NULL
                    END
                  ELSE ${sql.ref(dbFieldName)}::jsonb
                END`.compile(db),
        },
      ];
    };

    // Helper to build fully-qualified table name from fkHostTableName (which is "baseId.tableName")
    const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;
    const quoteLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;
    const sqlNullableLiteral = (value: string | null | undefined): string =>
      value == null ? 'NULL' : quoteLiteral(value);
    const quoteTableName = (name: string): string => {
      if (!name.includes('.')) return quoteIdentifier(name);
      const [s, t] = name.split('.');
      return `${quoteIdentifier(s)}.${quoteIdentifier(t)}`;
    };
    const quoteColumn = (name: string): string => quoteIdentifier(name);
    const currentTableDbName = this.params.schema
      ? `${this.params.schema}.${this.params.tableName}`
      : this.params.tableName;
    const normalizeCurrentTableHostName = (rawName: string): string => {
      if (rawName.includes('.')) {
        const [schemaPart, tablePart] = rawName.split('.');
        const sameSchema = (schemaPart || null) === (this.params.schema || null);
        if (sameSchema && tablePart === this.params.tableId) {
          return currentTableDbName;
        }
        return rawName;
      }
      if (!this.params.schema && rawName === this.params.tableId) {
        return currentTableDbName;
      }
      return rawName;
    };
    const quoteIndexNameForTable = (tableName: string, indexName: string): string => {
      const normalizedTableName = normalizeCurrentTableHostName(tableName);
      if (!normalizedTableName.includes('.')) {
        return quoteIdentifier(indexName);
      }

      const [schemaName] = normalizedTableName.split('.');
      return `${quoteIdentifier(schemaName)}.${quoteIdentifier(indexName)}`;
    };
    const buildFkIndexExclusivityStatements = (params: {
      fkHostTableName: string;
      fkColumnName: string;
      previousRelationship: string;
      nextRelationship: string;
    }): TableSchemaStatementBuilder[] => {
      const previousUnique = params.previousRelationship === 'oneOne';
      const nextUnique = params.nextRelationship === 'oneOne';
      if (previousUnique === nextUnique) {
        return [];
      }

      const normalizedHostTableName = normalizeCurrentTableHostName(params.fkHostTableName);
      const fullHostTableName = quoteTableName(normalizedHostTableName);
      const indexName = `index_${params.fkColumnName}`;
      const fullIndexName = quoteIndexNameForTable(normalizedHostTableName, indexName);
      const createIndexName = quoteIdentifier(indexName);
      const indexKind = nextUnique ? 'UNIQUE ' : '';

      return [
        {
          scope: 'data',
          compile: () =>
            sql
              .raw(
                `ALTER TABLE ${fullHostTableName} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(indexName)}`
              )
              .compile(db),
        },
        {
          scope: 'data',
          compile: () => sql`DROP INDEX IF EXISTS ${sql.raw(fullIndexName)}`.compile(db),
        },
        {
          scope: 'data',
          compile: () =>
            sql
              .raw(
                `CREATE ${indexKind}INDEX IF NOT EXISTS ${createIndexName} ON ${fullHostTableName} (${quoteColumn(params.fkColumnName)})`
              )
              .compile(db),
        },
      ];
    };
    // A oneOne link's key column is unique and a manyOne link's is not. A change between them
    // that keeps the key in the same column switches that uniqueness, v1's unique constraint of
    // the index's name included.
    const buildFkUniquenessStatements = (): Result<TableSchemaStatementBuilder[], DomainError> => {
      const previousRelationship = spec.previousRelationship().toString();
      const nextRelationship = spec.nextRelationship().toString();
      if ((previousRelationship === 'oneOne') === (nextRelationship === 'oneOne')) {
        return ok([]);
      }
      const previousConfig = spec.previousConfig();
      const nextConfig = spec.computedNextConfig() ?? spec.nextConfig();
      if (!previousConfig.hasDbConfig() || !nextConfig.hasDbConfig()) {
        return ok([]);
      }
      return safeTry<TableSchemaStatementBuilder[], DomainError>(function* () {
        const fkHostTableName = normalizeCurrentTableHostName(
          yield* previousConfig.fkHostTableNameString()
        );
        const oldSelfKeyName = yield* previousConfig.selfKeyNameString();
        const oldForeignKeyName = yield* previousConfig.foreignKeyNameString();
        const fkColumnName = oldSelfKeyName === '__id' ? oldForeignKeyName : oldSelfKeyName;
        const newSelfKeyName = yield* nextConfig.selfKeyNameString();
        const newForeignKeyName = yield* nextConfig.foreignKeyNameString();
        const newFkColumnName = newSelfKeyName === '__id' ? newForeignKeyName : newSelfKeyName;
        const keepsColumn =
          normalizeCurrentTableHostName(yield* nextConfig.fkHostTableNameString()) ===
            fkHostTableName && newFkColumnName === fkColumnName;
        return ok(
          keepsColumn
            ? buildFkIndexExclusivityStatements({
                fkHostTableName,
                fkColumnName,
                previousRelationship,
                nextRelationship,
              })
            : []
        );
      });
    };
    const parseTableIdentifier = (dbTableName: string): TableIdentifier => {
      const [schemaName, ...rest] = dbTableName.split('.');
      if (rest.length === 0) {
        return { schema: null, tableName: schemaName ?? dbTableName };
      }
      return { schema: schemaName ?? null, tableName: rest.join('.') };
    };
    const fallbackForeignTableIdentifier = (tableId: string): TableIdentifier =>
      this.params.tableLocationsById?.get(tableId) ?? {
        schema: this.params.schema,
        tableName: tableId,
      };
    const buildForeignTableDeclarations = (table: TableIdentifier | null): string => {
      const schemaName = table?.schema ?? (table ? 'public' : null);
      return [
        `  foreign_schema text := ${sqlNullableLiteral(schemaName)};`,
        `  foreign_name text := ${sqlNullableLiteral(table?.tableName)};`,
      ].join('\n');
    };
    const resolveCurrentTableFieldDbName = (fieldId: string): string | null => {
      const field = this.params.table
        ?.getFields()
        .find((candidate) => candidate.id().toString() === fieldId);
      if (!field) {
        return null;
      }
      const dbFieldNameResult = this.resolveDbFieldNameText(field);
      return dbFieldNameResult.isOk() ? dbFieldNameResult.value : null;
    };
    const fetchFieldDbName = async (
      ctx: Parameters<NonNullable<TableSchemaStatementBuilder['execute']>>[0],
      fieldId: string
    ): Promise<string | null> => {
      const rows = await sql<{ db_field_name: string | null }>`
        SELECT db_field_name
        FROM field
        WHERE id = ${fieldId} AND deleted_time IS NULL
        LIMIT 1
      `.execute(ctx.metaDb);
      return rows.rows[0]?.db_field_name ?? null;
    };
    const fetchTableIdentifier = async (
      ctx: Parameters<NonNullable<TableSchemaStatementBuilder['execute']>>[0],
      tableId: string
    ): Promise<TableIdentifier | null> => {
      const rows = await sql<{ db_table_name: string | null }>`
        SELECT db_table_name
        FROM table_meta
        WHERE id = ${tableId} AND deleted_time IS NULL
        LIMIT 1
      `.execute(ctx.metaDb);
      const dbTableName = rows.rows[0]?.db_table_name;
      return dbTableName ? parseTableIdentifier(dbTableName) : null;
    };
    const customDataStatement = (
      previewSql: string,
      resolveSql: (
        ctx: Parameters<NonNullable<TableSchemaStatementBuilder['execute']>>[0]
      ) => Promise<string | null>
    ): TableSchemaStatementBuilder => ({
      scope: 'data',
      compile: () => sql.raw(previewSql).compile(db),
      execute: async (ctx) => {
        const sqlText = await resolveSql(ctx);
        if (!sqlText) {
          return;
        }
        await sql.raw(sqlText).execute(ctx.dataDb);
      },
    });

    // For oneWay conversions that don't change storage type
    // (both manyMany and oneMany oneWay use junction table, or both manyOne and oneOne use FK):
    // handle junction layout changes (e.g., adding/removing __order column).
    if (
      spec.previousIsOneWay() &&
      spec.nextIsOneWay() &&
      !spec.isJunctionToFkConversion() &&
      !spec.isFkToJunctionConversion()
    ) {
      // Check if junction __order column needs to change.
      // ManyMany junction has __order; OneMany OneWay junction does not.
      const prevRel = spec.previousRelationship().toString();
      const nextRel = spec.nextRelationship().toString();
      const prevHasOrder = prevRel === 'manyMany';
      const nextHasOrder = nextRel === 'manyMany';

      if (prevHasOrder !== nextHasOrder) {
        return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
          const previousConfig = spec.previousConfig();
          const oldFkHostTableName = yield* previousConfig.fkHostTableNameString();
          const fullJunctionTableName = quoteTableName(oldFkHostTableName);

          const statements: TableSchemaStatementBuilder[] = [];
          if (nextHasOrder && !prevHasOrder) {
            // Add __order column to junction table
            statements.push({
              scope: 'data',
              compile: () =>
                sql`ALTER TABLE ${sql.raw(fullJunctionTableName)} ADD COLUMN IF NOT EXISTS "__order" double precision`.compile(
                  db
                ),
            });
          } else if (prevHasOrder && !nextHasOrder) {
            // Drop __order column from junction table
            statements.push({
              scope: 'data',
              compile: () =>
                sql`ALTER TABLE ${sql.raw(fullJunctionTableName)} DROP COLUMN IF EXISTS "__order"`.compile(
                  db
                ),
            });
          }
          statements.push(...buildLinkValueShapeRewriteStatements());
          yield* addCond(statements);
          return ok(statements);
        });
      }

      // No junction layout changes needed. Between oneOne and manyOne both keep the key in the
      // host table's column.
      return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
        const statements = yield* buildFkUniquenessStatements();
        yield* addCond(statements);
        return ok(statements);
      });
    }

    // TwoWay FK host-switch conversion (manyOne/oneOne ↔ oneMany twoWay).
    // Both sides use FK storage, but the FK host table moves between host/foreign tables.
    if (
      spec.isRelationshipTypeChanging() &&
      !spec.previousIsOneWay() &&
      !spec.nextIsOneWay() &&
      !spec.isJunctionToFkConversion() &&
      !spec.isFkToJunctionConversion()
    ) {
      return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
        const previousConfig = spec.previousConfig();
        const nextConfig = spec.computedNextConfig() ?? spec.nextConfig();
        if (!previousConfig.hasDbConfig() || !nextConfig.hasDbConfig()) {
          const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
          yield* addCond(statements);
          return ok(statements);
        }

        const oldFkHostTableName = normalizeCurrentTableHostName(
          yield* previousConfig.fkHostTableNameString()
        );
        const newFkHostTableName = normalizeCurrentTableHostName(
          yield* nextConfig.fkHostTableNameString()
        );

        const oldSelfKeyName = yield* previousConfig.selfKeyNameString();
        const oldForeignKeyName = yield* previousConfig.foreignKeyNameString();
        const oldFkColumnName = oldSelfKeyName === '__id' ? oldForeignKeyName : oldSelfKeyName;
        const oldOrderColumnName = `${oldFkColumnName}_order`;

        const newSelfKeyName = yield* nextConfig.selfKeyNameString();
        const newForeignKeyName = yield* nextConfig.foreignKeyNameString();
        const newFkColumnName = newSelfKeyName === '__id' ? newForeignKeyName : newSelfKeyName;
        const newOrderColumnName = `${newFkColumnName}_order`;

        // No FK host movement; only value shape rewrite may be needed.
        if (oldFkHostTableName === newFkHostTableName) {
          const statements = [
            ...(oldFkColumnName === newFkColumnName
              ? buildFkIndexExclusivityStatements({
                  fkHostTableName: oldFkHostTableName,
                  fkColumnName: oldFkColumnName,
                  previousRelationship: spec.previousRelationship().toString(),
                  nextRelationship: spec.nextRelationship().toString(),
                })
              : []),
            ...buildLinkValueShapeRewriteStatements(),
          ];
          yield* addCond(statements);
          return ok(statements);
        }

        const fullOldHostTableName = quoteTableName(oldFkHostTableName);
        const fullNewHostTableName = quoteTableName(newFkHostTableName);

        const statements: TableSchemaStatementBuilder[] = [];

        // 1. Create FK columns on the new host table.
        statements.push(
          {
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullNewHostTableName)} ADD COLUMN IF NOT EXISTS ${sql.ref(newFkColumnName)} text`.compile(
                db
              ),
          },
          {
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullNewHostTableName)} ADD COLUMN IF NOT EXISTS ${sql.ref(newOrderColumnName)} double precision`.compile(
                db
              ),
          }
        );

        // 2. Move relationships from old host FK to new host FK.
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullNewHostTableName)} AS n
                SET ${sql.ref(newFkColumnName)} = (
                  SELECT o."__id"
                  FROM ${sql.raw(fullOldHostTableName)} AS o
                  WHERE o.${sql.ref(oldFkColumnName)} = n."__id"
                  ORDER BY o.${sql.ref(oldOrderColumnName)} NULLS LAST, o."__auto_number" NULLS LAST, o."__id"
                  LIMIT 1
                )
                WHERE EXISTS (
                  SELECT 1
                  FROM ${sql.raw(fullOldHostTableName)} AS o
                  WHERE o.${sql.ref(oldFkColumnName)} = n."__id"
                )`.compile(db),
        });

        // 3. Drop old FK columns from the old host table.
        statements.push(
          {
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullOldHostTableName)} DROP COLUMN IF EXISTS ${sql.ref(oldFkColumnName)}`.compile(
                db
              ),
          },
          {
            scope: 'data',
            compile: () =>
              sql`ALTER TABLE ${sql.raw(fullOldHostTableName)} DROP COLUMN IF EXISTS ${sql.ref(oldOrderColumnName)}`.compile(
                db
              ),
          }
        );

        statements.push(...buildLinkValueShapeRewriteStatements());

        yield* addCond(statements);
        return ok(statements);
      });
    }

    // Junction → FK conversion (manyMany/oneMany oneWay → manyOne/oneOne or oneMany twoWay)
    if (spec.isJunctionToFkConversion()) {
      return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
        const previousConfig = spec.previousConfig();
        const nextConfig = spec.computedNextConfig() ?? spec.nextConfig();
        if (!nextConfig.hasDbConfig()) {
          // No computed config available, skip
          const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
          yield* addCond(statements);
          return ok(statements);
        }

        // Old storage: junction table
        const oldFkHostTableName = yield* previousConfig.fkHostTableNameString();
        const oldSelfKeyName = yield* previousConfig.selfKeyNameString();
        const oldForeignKeyName = yield* previousConfig.foreignKeyNameString();
        // OneMany OneWay junction tables don't have __order column;
        // ManyMany junction tables do.
        const prevRel = spec.previousRelationship().toString();
        const junctionHasOrder = prevRel === 'manyMany';

        // New storage: FK column on FK host table
        const newFkHostTableName = yield* nextConfig.fkHostTableNameString();
        const normalizedNewFkHostTableName = normalizeCurrentTableHostName(newFkHostTableName);
        const newSelfKeyName = yield* nextConfig.selfKeyNameString();
        const newForeignKeyName = yield* nextConfig.foreignKeyNameString();
        const newFkColumnName = newSelfKeyName === '__id' ? newForeignKeyName : newSelfKeyName;
        const newOrderColumnName = `${newFkColumnName}_order`;

        const fullJunctionTableName = quoteTableName(oldFkHostTableName);
        const fullFkHostTableName = quoteTableName(normalizedNewFkHostTableName);
        const isFkHostCurrentTable = normalizedNewFkHostTableName === currentTableDbName;
        const hostRowIdKey = isFkHostCurrentTable ? oldSelfKeyName : oldForeignKeyName;
        const targetFkValueKey = isFkHostCurrentTable ? oldForeignKeyName : oldSelfKeyName;

        const statements: TableSchemaStatementBuilder[] = [];

        // 1. Add FK column to FK host table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullFkHostTableName)} ADD COLUMN IF NOT EXISTS ${sql.ref(newFkColumnName)} text`.compile(
              db
            ),
        });

        // 2. Add order column to FK host table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullFkHostTableName)} ADD COLUMN IF NOT EXISTS ${sql.ref(newOrderColumnName)} double precision`.compile(
              db
            ),
        });

        // 3. Migrate data from junction table to FK column
        // Use __order for ordering only if the junction table has it (manyMany).
        // OneMany OneWay junction tables don't have __order column.
        const orderByClause = junctionHasOrder
          ? `ORDER BY j."__order", j."__id"`
          : `ORDER BY j."__id"`;
        statements.push({
          scope: 'data',
          compile: () =>
            sql`UPDATE ${sql.raw(fullFkHostTableName)} AS h
                SET ${sql.ref(newFkColumnName)} = (
                  SELECT j.${sql.ref(targetFkValueKey)}
                  FROM ${sql.raw(fullJunctionTableName)} AS j
                  WHERE j.${sql.ref(hostRowIdKey)} = h."__id"
                  ${sql.raw(orderByClause)}
                  LIMIT 1
                )
                WHERE EXISTS (
                  SELECT 1
                  FROM ${sql.raw(fullJunctionTableName)} AS j
                  WHERE j.${sql.ref(hostRowIdKey)} = h."__id"
                )`.compile(db),
        });

        // 4. Drop junction table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`DROP TABLE IF EXISTS ${sql.raw(fullJunctionTableName)} CASCADE`.compile(db),
        });

        const symmetricFieldId = nextConfig.symmetricFieldId();
        if (symmetricFieldId) {
          const nextRelationship = spec.nextRelationship().toString();
          const symmetricIsMultiple = nextRelationship === 'manyOne';
          const symmetricFieldIdString = symmetricFieldId.toString();
          const foreignTableIdString = nextConfig.foreignTableId().toString();
          const previewSymmetricColumn = resolveCurrentTableFieldDbName(symmetricFieldIdString);
          const previewForeignTable = fallbackForeignTableIdentifier(foreignTableIdString);
          const buildTrimSymmetricSql = (
            symmetricColumnName: string | null,
            foreignTable: TableIdentifier | null
          ): string | null => {
            if (!symmetricColumnName || !foreignTable) {
              return null;
            }

            return `
DO $v2_link_trim$
DECLARE
  sym_col text := ${quoteLiteral(symmetricColumnName)};
${buildForeignTableDeclarations(foreignTable)}
BEGIN
  IF sym_col IS NULL OR foreign_schema IS NULL OR foreign_name IS NULL THEN
    RETURN;
  END IF;

  IF ${symmetricIsMultiple ? 'TRUE' : 'FALSE'} THEN
    EXECUTE format(
      'UPDATE %I.%I AS f
       SET %I = (
         SELECT CASE
           WHEN filtered.value IS NULL OR jsonb_array_length(filtered.value) = 0 THEN NULL
           ELSE filtered.value
         END
         FROM (
           SELECT jsonb_agg(elem) AS value
           FROM jsonb_array_elements(
             CASE
               WHEN f.%I IS NULL THEN ''[]''::jsonb
               WHEN jsonb_typeof(f.%I::jsonb) = ''array'' THEN f.%I::jsonb
               ELSE jsonb_build_array(f.%I::jsonb)
             END
           ) AS elem
           WHERE EXISTS (
             SELECT 1
             FROM ${fullFkHostTableName} AS h
             WHERE h.%I = f.__id
               AND h.__id = elem->>''id''
           )
         ) AS filtered
       )',
      foreign_schema,
      foreign_name,
      sym_col,
      sym_col,
      sym_col,
      sym_col,
      sym_col,
      ${quoteLiteral(newFkColumnName)}
    );
  ELSE
    EXECUTE format(
      'UPDATE %I.%I AS f
       SET %I = (
         SELECT filtered.elem
         FROM (
           SELECT elem
           FROM jsonb_array_elements(
             CASE
               WHEN f.%I IS NULL THEN ''[]''::jsonb
               WHEN jsonb_typeof(f.%I::jsonb) = ''array'' THEN f.%I::jsonb
               ELSE jsonb_build_array(f.%I::jsonb)
             END
           ) AS elem
           WHERE EXISTS (
             SELECT 1
             FROM ${fullFkHostTableName} AS h
             WHERE h.%I = f.__id
               AND h.__id = elem->>''id''
           )
           LIMIT 1
         ) AS filtered
       )',
      foreign_schema,
      foreign_name,
      sym_col,
      sym_col,
      sym_col,
      sym_col,
      sym_col,
      ${quoteLiteral(newFkColumnName)}
    );
  END IF;
END
$v2_link_trim$;`;
          };
          const previewTrimSql =
            buildTrimSymmetricSql(previewSymmetricColumn, previewForeignTable) ??
            `DO $v2_link_trim$ BEGIN RETURN; END $v2_link_trim$;`;

          statements.push(
            customDataStatement(previewTrimSql, async (ctx) =>
              buildTrimSymmetricSql(
                await fetchFieldDbName(ctx, symmetricFieldIdString),
                (await fetchTableIdentifier(ctx, foreignTableIdString)) ?? previewForeignTable
              )
            )
          );
        }

        statements.push(...buildLinkValueShapeRewriteStatements());

        yield* addCond(statements);
        return ok(statements);
      });
    }

    // FK → junction conversion (manyOne/oneOne/oneMany twoWay → manyMany or oneMany oneWay)
    if (spec.isFkToJunctionConversion()) {
      return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
        const previousConfig = spec.previousConfig();
        const nextConfig = spec.computedNextConfig() ?? spec.nextConfig();
        if (!nextConfig.hasDbConfig()) {
          const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
          yield* addCond(statements);
          return ok(statements);
        }

        // Old storage: FK column on one table (host differs by relationship):
        // - oneMany: FK is on foreign table
        // - manyOne/oneOne: FK is on current table
        const oldFkHostTableName = yield* previousConfig.fkHostTableNameString();
        const normalizedOldFkHostTableName = normalizeCurrentTableHostName(oldFkHostTableName);
        const oldSelfKeyName = yield* previousConfig.selfKeyNameString();
        const oldForeignKeyName = yield* previousConfig.foreignKeyNameString();
        const oldFkColumnName = oldSelfKeyName === '__id' ? oldForeignKeyName : oldSelfKeyName;
        const oldOrderColumnName = `${oldFkColumnName}_order`;
        const previousRelationship = spec.previousRelationship().toString();
        const isFkOnCurrentTable =
          previousRelationship === 'manyOne' || previousRelationship === 'oneOne';

        // New storage: junction table
        const newFkHostTableName = yield* nextConfig.fkHostTableNameString();
        const newSelfKeyName = yield* nextConfig.selfKeyNameString();
        const newForeignKeyName = yield* nextConfig.foreignKeyNameString();
        // ManyMany junction tables have __order; OneMany OneWay junction tables do not.
        const nextRel = spec.nextRelationship().toString();
        const junctionNeedsOrder = nextRel === 'manyMany';

        const fullForeignTableName = quoteTableName(normalizedOldFkHostTableName);
        const fullJunctionTableName = quoteTableName(newFkHostTableName);
        const linkJsonIdExpr = `CASE
              WHEN ${quoteColumn(dbFieldName)} IS NULL THEN NULL
              WHEN jsonb_typeof(${quoteColumn(dbFieldName)}::jsonb) = 'array' THEN (${quoteColumn(dbFieldName)}::jsonb -> 0 ->> 'id')
              ELSE (${quoteColumn(dbFieldName)}::jsonb ->> 'id')
            END`;
        const sourceLinkedIdExpr = isFkOnCurrentTable
          ? `COALESCE(${quoteColumn(oldFkColumnName)}, ${linkJsonIdExpr})`
          : quoteColumn(oldFkColumnName);
        const junctionSelfSourceExpr = isFkOnCurrentTable ? `"__id"` : quoteColumn(oldFkColumnName);
        const junctionForeignSourceExpr = isFkOnCurrentTable ? sourceLinkedIdExpr : `"__id"`;

        const statements: TableSchemaStatementBuilder[] = [];

        // 1. Create junction table, with or without __order column depending on target relationship
        if (junctionNeedsOrder) {
          statements.push({
            scope: 'data',
            compile: () =>
              sql`CREATE TABLE IF NOT EXISTS ${sql.raw(fullJunctionTableName)} ("__id" serial PRIMARY KEY, ${sql.ref(newSelfKeyName)} text, ${sql.ref(newForeignKeyName)} text, "__order" double precision)`.compile(
                db
              ),
          });
        } else {
          statements.push({
            scope: 'data',
            compile: () =>
              sql`CREATE TABLE IF NOT EXISTS ${sql.raw(fullJunctionTableName)} ("__id" serial PRIMARY KEY, ${sql.ref(newSelfKeyName)} text, ${sql.ref(newForeignKeyName)} text)`.compile(
                db
              ),
          });
        }

        // 2. Migrate data from FK column to junction table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`INSERT INTO ${sql.raw(fullJunctionTableName)} (${sql.ref(newSelfKeyName)}, ${sql.ref(newForeignKeyName)}) SELECT ${sql.raw(junctionSelfSourceExpr)}, ${sql.raw(junctionForeignSourceExpr)} FROM ${sql.raw(fullForeignTableName)} WHERE ${sql.raw(sourceLinkedIdExpr)} IS NOT NULL`.compile(
              db
            ),
        });

        // 3. Drop FK column from foreign table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullForeignTableName)} DROP COLUMN IF EXISTS ${sql.ref(oldFkColumnName)}`.compile(
              db
            ),
        });

        // 4. Drop order column from foreign table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullForeignTableName)} DROP COLUMN IF EXISTS ${sql.ref(oldOrderColumnName)}`.compile(
              db
            ),
        });

        statements.push(...buildLinkValueShapeRewriteStatements());

        yield* addCond(statements);
        return ok(statements);
      });
    }

    // Junction-to-junction migration when oneWay flag changes
    // (e.g., ManyMany OneWay → ManyMany TwoWay).
    // Both use junction storage but the junction table name and key names change
    // because oneWay uses a generated symmetricFieldId for naming.
    if (
      spec.isOneWayChanging() &&
      !spec.isJunctionToFkConversion() &&
      !spec.isFkToJunctionConversion()
    ) {
      return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
        const previousConfig = spec.previousConfig();
        const nextConfig = spec.computedNextConfig() ?? spec.nextConfig();
        if (!previousConfig.hasDbConfig() || !nextConfig.hasDbConfig()) {
          const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
          yield* addCond(statements);
          return ok(statements);
        }

        const oldFkHostTableName = yield* previousConfig.fkHostTableNameString();
        const newFkHostTableName = yield* nextConfig.fkHostTableNameString();

        // The same host table: a junction kept its name, or the key stays in its FK column, as
        // between oneOne and manyOne. Only the key's uniqueness and the value shape can change.
        if (oldFkHostTableName === newFkHostTableName) {
          const statements = [
            ...(yield* buildFkUniquenessStatements()),
            ...buildLinkValueShapeRewriteStatements(),
          ];
          yield* addCond(statements);
          return ok(statements);
        }

        const oldSelfKeyName = yield* previousConfig.selfKeyNameString();
        const oldForeignKeyName = yield* previousConfig.foreignKeyNameString();

        const newSelfKeyName = yield* nextConfig.selfKeyNameString();
        const newForeignKeyName = yield* nextConfig.foreignKeyNameString();

        const fullOldJunctionTableName = quoteTableName(oldFkHostTableName);
        const fullNewJunctionTableName = quoteTableName(newFkHostTableName);

        const prevRel = spec.previousRelationship().toString();
        const nextRel = spec.nextRelationship().toString();
        const prevHasOrder = prevRel === 'manyMany';
        const nextHasOrder = nextRel === 'manyMany';

        const statements: TableSchemaStatementBuilder[] = [];

        // 1. Create new junction table with proper columns
        const newOrderCol = nextHasOrder ? `, "__order" double precision` : '';
        statements.push({
          scope: 'data',
          compile: () =>
            sql`CREATE TABLE IF NOT EXISTS ${sql.raw(fullNewJunctionTableName)} (
                "__id" serial PRIMARY KEY,
                ${sql.ref(newSelfKeyName)} text NOT NULL,
                ${sql.ref(newForeignKeyName)} text NOT NULL${sql.raw(newOrderCol)}
              )`.compile(db),
        });

        // 2. Copy data from old junction table to new junction table
        const selectColumns: string[] = [];
        const insertColumns: string[] = [];

        selectColumns.push(quoteColumn(oldSelfKeyName));
        insertColumns.push(quoteColumn(newSelfKeyName));
        selectColumns.push(quoteColumn(oldForeignKeyName));
        insertColumns.push(quoteColumn(newForeignKeyName));

        if (prevHasOrder && nextHasOrder) {
          selectColumns.push('"__order"');
          insertColumns.push('"__order"');
        }

        statements.push({
          scope: 'data',
          compile: () =>
            sql`INSERT INTO ${sql.raw(fullNewJunctionTableName)} (${sql.raw(insertColumns.join(', '))})
                SELECT ${sql.raw(selectColumns.join(', '))}
                FROM ${sql.raw(fullOldJunctionTableName)}`.compile(db),
        });

        // 3. Drop old junction table
        statements.push({
          scope: 'data',
          compile: () =>
            sql`DROP TABLE IF EXISTS ${sql.raw(fullOldJunctionTableName)} CASCADE`.compile(db),
        });

        statements.push(...buildLinkValueShapeRewriteStatements());

        yield* addCond(statements);
        return ok(statements);
      });
    }

    // For other changes, no schema changes needed
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  // ============ Lookup Update specs ============

  visitUpdateLookupOptions(
    spec: UpdateLookupOptionsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements = this.buildLookupConversionStatements(spec);
    if (statements.isErr()) return err(statements.error);
    return this.addCond(statements.value).map(() => statements.value);
  }

  // ============ Rollup Update specs ============

  visitUpdateRollupConfig(
    _spec: UpdateRollupConfigSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateRollupExpression(
    _spec: UpdateRollupExpressionSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateRollupFormatting(
    _spec: UpdateRollupFormattingSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateRollupShowAs(
    _spec: UpdateRollupShowAsSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  visitUpdateRollupTimeZone(
    _spec: UpdateRollupTimeZoneSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const statements: ReadonlyArray<TableSchemaStatementBuilder> = [];
    return this.addCond(statements).map(() => statements);
  }

  /**
   * Remove a symmetric link field during twoWay → oneWay conversion.
   * This only drops the JSONB column, NOT the shared junction table.
   */
  visitRemoveSymmetricLinkField(
    spec: RemoveSymmetricLinkFieldSpec
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const { db, schema, tableName } = this.params;
    const addCond = this.addCond.bind(this);
    const visitor = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured

    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const field = spec.field();
      const dbFieldNameResult = visitor.resolveDbFieldNameText(field);
      if (dbFieldNameResult.isErr()) {
        return err(dbFieldNameResult.error);
      }
      const dbFieldName = dbFieldNameResult.value;

      // Build schema-qualified table name
      const fullTableName = schema ? `"${schema}"."${tableName}"` : `"${tableName}"`;

      // Only drop the JSONB column, NOT the junction table
      const statements: TableSchemaStatementBuilder[] = [
        {
          scope: 'data',
          compile: () =>
            sql`ALTER TABLE ${sql.raw(fullTableName)} DROP COLUMN IF EXISTS ${sql.ref(dbFieldName)}`.compile(
              db
            ),
        },
      ];

      yield* addCond(statements);
      return ok(statements);
    });
  }

  clone(): this {
    return new TableSchemaUpdateVisitor(this.params) as this;
  }

  and(
    left: ReadonlyArray<TableSchemaStatementBuilder>,
    right: ReadonlyArray<TableSchemaStatementBuilder>
  ): ReadonlyArray<TableSchemaStatementBuilder> {
    return [...left, ...right];
  }

  or(
    left: ReadonlyArray<TableSchemaStatementBuilder>,
    right: ReadonlyArray<TableSchemaStatementBuilder>
  ): ReadonlyArray<TableSchemaStatementBuilder> {
    return [...left, ...right];
  }

  not(
    inner: ReadonlyArray<TableSchemaStatementBuilder>
  ): ReadonlyArray<TableSchemaStatementBuilder> {
    return [...inner];
  }
}
