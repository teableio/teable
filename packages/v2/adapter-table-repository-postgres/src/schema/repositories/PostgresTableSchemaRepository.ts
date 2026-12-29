import { pgErrorCode } from '@teable/v2-adapter-db-postgres-shared';
import type {
  TableId,
  BaseId,
  FieldId,
  IExecutionContext,
  ISpecification,
  ITableRepository,
  ITableSchemaRepository,
  Field,
  LinkField,
  ITableSpecVisitor,
  Table,
  DomainError,
  ITracer,
  SpanAttributes,
  TableSchemaInsertManyOptions,
  TableSchemaDeleteOptions,
  RecordUpdateDTO,
  ActorColumnsEnablePhase,
} from '@teable/v2-core';
import {
  TraceSpan,
  TeableSpanAttributes,
  DbFieldName,
  DbTableName,
  FieldlessTrashTarget,
  TableByIdSpec,
  domainError,
  isDomainError,
  isUndoRedoReplay,
  listTablesInTransactionScope,
  resolveLatestTableInTransactionScope,
  scheduleTableUpdateDeferredTask,
  v2CoreTokens,
  SelectOption,
  RecordsBatchUpdated,
  ConditionalLookupField,
} from '@teable/v2-core';
import { inject, injectable } from '@teable/v2-di';
import {
  formulaSqlPgTokens,
  Pg16TypeValidationStrategy,
  type IPgTypeValidationStrategy,
  defaultFormulaCompileBudgetConfig,
  type FormulaCompileBudgetConfig,
} from '@teable/v2-formula-sql-pg';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql } from 'kysely';
import type {
  Kysely,
  ColumnDefinitionBuilder,
  CreateTableBuilder,
  CompiledQuery,
  Transaction,
} from 'kysely';
import { err, ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { ComputedUpdatePlanner } from '../../record/computed/ComputedUpdatePlanner';
import type { FieldDependencyGraph } from '../../record/computed/FieldDependencyGraph';
import type { IComputedUpdateOutbox } from '../../record/computed/outbox/IComputedUpdateOutbox';
import { v2RecordRepositoryPostgresTokens } from '../../record/di/tokens';
import type { DynamicDB } from '../../record/query-builder';
import { deleteAutoNumberCounter } from '../../shared/autoNumberCounter';
import {
  executeCompiledQueries,
  executeTableSchemaStatements,
  resolvePostgresDbOrTx,
} from '../../shared/db';
import {
  ensureRowOrderColumnOnline,
  hasOpenDataTransaction,
  markTableCreatedInCurrentTransaction,
  rowOrderIndexName,
} from '../../shared/ensureRowOrderColumnOnline';
import {
  createSchemaNotNullViolationError,
  createSchemaUniqueViolationError,
  isNotNullViolation,
  isUniqueViolation,
} from '../../shared/errors';
import { toQualifiedIdentifierLiteral } from '../../shared/sqlIdentifiers';
import {
  ensureUndoCaptureInfrastructure,
  invalidateUndoCaptureTableCache,
} from '../../shared/undoCapture';
import { FormulaAdmissionService } from '../admission/FormulaAdmissionService';
import { v2PostgresDdlTokens } from '../di/tokens';
import {
  ActorColumnsIncompatibleSchemaError,
  addActorColumnsToCreateTable,
  ensureActorColumnsInTransaction,
  validateActorColumnsInTransaction,
  verifyActorColumnsReadyInTransaction,
} from '../helpers/ActorColumns';
import { detectCircularDependency } from '../helpers/detectCircularDependency';
import {
  createFieldSchemaRules,
  createSchemaRuleContext,
  PostgresSchemaIntrospector,
} from '../rules';
import type { TableSchemaStatementBuilder } from '../rules/core';
import { DependencyChangeDetectorVisitor } from '../visitors/DependencyChangeDetectorVisitor';
import { FieldValueChangeCollectorVisitor } from '../visitors/FieldValueChangeCollectorVisitor';
import type { ICreateTableBuilderRef } from '../visitors/PostgresTableSchemaFieldCreateVisitor';
import {
  buildTableLocationsById,
  PostgresTableSchemaFieldCreateVisitor,
} from '../visitors/PostgresTableSchemaFieldCreateVisitor';
import { TableAddFieldCollectorVisitor } from '../visitors/TableAddFieldCollectorVisitor';
import { TableSchemaUpdateVisitor } from '../visitors/TableSchemaUpdateVisitor';

type ComputedFieldBackfillService = {
  backfillMany(
    context: IExecutionContext,
    input: {
      table: Table;
      fields: ReadonlyArray<Field>;
      includeOneManyTwoWay?: boolean;
      skipDistinctFilter?: boolean;
    }
  ): Promise<Result<{ fields: ReadonlyArray<Field> }, DomainError>>;
};

type ComputedFieldCascadeService = {
  cascade(
    context: IExecutionContext,
    input: {
      table: Table;
      selfBackfillFieldIds: ReadonlyArray<FieldId>;
      valueChangedFieldIds: ReadonlyArray<FieldId>;
      deferredBackfillFieldIds?: ReadonlyArray<FieldId>;
      preserveStoredFieldIds?: ReadonlyArray<FieldId>;
      hasDbStorageTypeChange?: boolean;
    }
  ): Promise<Result<void, DomainError>>;
};

type FieldValueChangeSet = {
  selfBackfillFieldIds: ReadonlyArray<FieldId>;
  valueChangedFieldIds: ReadonlyArray<FieldId>;
  deferredBackfillFieldIds: ReadonlyArray<FieldId>;
  preserveStoredFieldIds: ReadonlyArray<FieldId>;
  removedFieldIds: ReadonlyArray<FieldId>;
  hasDbStorageTypeChange: boolean;
};

type SchemaStatementTraceOptions = {
  readonly tracer?: ITracer;
  readonly attributes?: SpanAttributes;
};

const reservedActorColumns: Readonly<Record<string, true | undefined>> = {
  __created_by_actor_type: true,
  __created_by_actor_id: true,
  __last_modified_by_actor_type: true,
  __last_modified_by_actor_id: true,
};

const ensureDbFieldNames = (fields: ReadonlyArray<Field>): Result<void, DomainError> => {
  for (const field of fields) {
    if (field.dbFieldName().isOk()) continue;
    const dbFieldNameResult = DbFieldName.rehydrate(field.id().toString());
    if (dbFieldNameResult.isErr()) return err(dbFieldNameResult.error);
    const setResult = field.setDbFieldName(dbFieldNameResult.value);
    if (setResult.isErr()) return err(setResult.error);
  }
  return ok(undefined);
};

const noopComputedUpdateOutbox: Pick<
  IComputedUpdateOutbox,
  'discardBySeedTable' | 'discardFieldBackfills'
> = {
  discardBySeedTable: async () => ok({ discardedTaskIds: [], discardedDeadLetterTaskIds: [] }),
  discardFieldBackfills: async () =>
    ok({ discardedTaskIds: [], trimmedTaskIds: [], discardedDeadLetterTaskIds: [] }),
};

@injectable()
export class PostgresTableSchemaRepository implements ITableSchemaRepository {
  constructor(
    @inject(v2PostgresDdlTokens.db)
    private readonly db: Kysely<V1TeableDatabase>,
    @inject(v2CoreTokens.tableRepository)
    private readonly tableRepository: ITableRepository,
    @inject(v2RecordRepositoryPostgresTokens.computedFieldBackfillService)
    private readonly computedFieldBackfillService: ComputedFieldBackfillService,
    @inject(v2RecordRepositoryPostgresTokens.computedFieldCascadeService)
    private readonly cascadeService: ComputedFieldCascadeService,
    @inject(v2RecordRepositoryPostgresTokens.computedUpdatePlanner)
    private readonly computedUpdatePlanner: ComputedUpdatePlanner,
    @inject(v2RecordRepositoryPostgresTokens.computedDependencyGraph)
    private readonly fieldDependencyGraph: FieldDependencyGraph,
    @inject(v2RecordRepositoryPostgresTokens.metaDb)
    private readonly metaDb: Kysely<V1TeableDatabase> = db,
    @inject(formulaSqlPgTokens.typeValidationStrategy)
    private readonly typeValidationStrategy: IPgTypeValidationStrategy = new Pg16TypeValidationStrategy(),
    @inject(v2RecordRepositoryPostgresTokens.computedUpdateOutbox)
    private readonly computedUpdateOutbox: Pick<
      IComputedUpdateOutbox,
      'discardBySeedTable' | 'discardFieldBackfills'
    > = noopComputedUpdateOutbox,
    @inject(formulaSqlPgTokens.compileBudget)
    private readonly formulaCompileBudget: FormulaCompileBudgetConfig = defaultFormulaCompileBudgetConfig
  ) {}

  private get formulaAdmission(): FormulaAdmissionService {
    return new FormulaAdmissionService(this.typeValidationStrategy, this.formulaCompileBudget);
  }

  private resolveMetaDb(
    context: IExecutionContext
  ): Kysely<V1TeableDatabase> | Transaction<V1TeableDatabase> {
    const scope = this.db === this.metaDb ? 'data' : 'meta';
    return resolvePostgresDbOrTx(this.metaDb, context, scope);
  }

  private parseTableIdentifier(dbTableName: string): { schema: string | null; tableName: string } {
    const [schema, ...rest] = dbTableName.split('.');
    if (rest.length === 0) {
      return { schema: null, tableName: schema ?? dbTableName };
    }

    return { schema: schema ?? null, tableName: rest.join('.') };
  }

  private async loadTableLocationsForUpdate(
    context: IExecutionContext,
    table: Table
  ): Promise<
    Result<ReadonlyMap<string, { schema: string | null; tableName: string }>, DomainError>
  > {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ReadonlyMap<string, { schema: string | null; tableName: string }>, DomainError>(
      async function* () {
        const locations = new Map(yield* buildTableLocationsById([table]));
        const metaDb = repository.resolveMetaDb(context);
        const introspector = new PostgresSchemaIntrospector(metaDb as Kysely<V1TeableDatabase>);
        const tableMetaExists = yield* await introspector.relationVisible('table_meta');

        if (!tableMetaExists) {
          return ok(locations);
        }

        const rows = await metaDb
          .selectFrom('table_meta')
          .select(['id', 'db_table_name'])
          .where('base_id', '=', table.baseId().toString())
          .where('deleted_time', 'is', null)
          .where('db_table_name', 'is not', null)
          .execute();

        for (const row of rows) {
          if (!row.db_table_name) {
            continue;
          }
          locations.set(row.id, repository.parseTableIdentifier(row.db_table_name));
        }

        return ok(locations);
      }
    );
  }

  private async executeScopedTableSchemaStatements(
    context: IExecutionContext,
    db: Kysely<V1TeableDatabase> | Transaction<V1TeableDatabase>,
    statements: ReadonlyArray<TableSchemaStatementBuilder>,
    trace?: SchemaStatementTraceOptions,
    metadataOnly = false
  ): Promise<void> {
    let currentScope: 'data' | 'meta' | undefined;
    let batch: TableSchemaStatementBuilder[] = [];

    const flush = async () => {
      if (!currentScope || batch.length === 0) return;
      const targetDb = currentScope === 'meta' ? this.resolveMetaDb(context) : db;
      await executeTableSchemaStatements(targetDb, batch, {
        ...trace,
        dataDb: db as Kysely<unknown> | Transaction<unknown>,
        metaDb: this.resolveMetaDb(context) as Kysely<unknown> | Transaction<unknown>,
        enforceRelationAccess: this.db !== this.metaDb,
      });
      batch = [];
    };

    for (const statement of statements) {
      const statementScope = statement.scope;
      if (metadataOnly && statementScope === 'data') continue;
      if (currentScope && currentScope !== statementScope) {
        await flush();
      }
      currentScope = statementScope;
      batch.push(statement);
    }

    await flush();
  }

  private async ensureDeferredForeignKeys(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    options?: Pick<TableSchemaInsertManyOptions, 'optimizeForEmptyTables'>
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const db = resolvePostgresDbOrTx(repository.db, context) as Kysely<V1TeableDatabase>;
      const metaDb = repository.resolveMetaDb(context) as Kysely<V1TeableDatabase>;
      const introspector = new PostgresSchemaIntrospector(db);

      for (const table of tables) {
        yield* ensureDbFieldNames(table.getFields());

        const { schema, tableName } = yield* table
          .dbTableName()
          .andThen((name) => name.split({ defaultSchema: null }));

        for (const field of table.getFields()) {
          const rulesResult = createFieldSchemaRules(field, {
            schema,
            tableName,
            tableId: table.id().toString(),
          });
          const rules = yield* rulesResult;

          const ctx = createSchemaRuleContext({
            db,
            metaDb,
            introspector,
            schema,
            tableName,
            tableId: table.id().toString(),
            field,
            table,
            optimizeForEmptyTables: options?.optimizeForEmptyTables,
          });

          const deferredFkRules = rules.filter(
            (rule) => rule.id.startsWith('fk:') || rule.id.startsWith('junction_fk:')
          );

          if (deferredFkRules.length === 0) continue;

          for (const rule of deferredFkRules) {
            const statements = yield* rule.up(ctx);
            await executeTableSchemaStatements(db, statements, {
              tracer: context.tracer,
              dataDb: db as Kysely<unknown> | Transaction<unknown>,
              metaDb: metaDb as Kysely<unknown> | Transaction<unknown>,
              attributes: {
                [TeableSpanAttributes.TABLE_ID]: table.id().toString(),
                'teable.base_id': table.baseId().toString(),
                'teable.table_name': tableName,
                'teable.schema': schema ?? 'public',
                'teable.schema.statement.source': 'deferred_foreign_key',
              },
            });
          }
        }
      }

      return ok(undefined);
    });
  }

  private async insertTableSkeleton(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      yield* ensureDbFieldNames(table.getFields());

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const db = resolvePostgresDbOrTx(repository.db, context);

      const schemaBuilder = schema ? db.schema.withSchema(schema) : db.schema;
      const builder = addActorColumnsToCreateTable(
        schemaBuilder
          .createTable(tableName)
          .addColumn('__id', 'text', (col: ColumnDefinitionBuilder) => col.notNull().unique())
          .addColumn('__auto_number', 'serial', (col: ColumnDefinitionBuilder) => col.primaryKey())
          .addColumn('__created_time', 'timestamptz', (col: ColumnDefinitionBuilder) =>
            col.notNull().defaultTo(sql`now()`)
          )
          .addColumn('__last_modified_time', 'timestamptz')
          .addColumn('__created_by', 'text', (col: ColumnDefinitionBuilder) => col.notNull())
          .addColumn('__last_modified_by', 'text')
          .addColumn('__version', 'integer', (col: ColumnDefinitionBuilder) => col.notNull())
      );

      try {
        const compiledStatements: CompiledQuery[] = [];
        if (schema && schema !== 'public') {
          compiledStatements.push(db.schema.createSchema(schema).ifNotExists().compile());
        }
        compiledStatements.push(builder.compile());

        await executeCompiledQueries(db, compiledStatements);
        await markTableCreatedInCurrentTransaction(
          db as unknown as Kysely<DynamicDB>,
          schema ? `${schema}.${tableName}` : tableName
        );
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to insert table schema: ${describeError(error)}`,
          })
        );
      }

      return ok(undefined);
    });
  }

  private async insertTableFieldSchemas(
    context: IExecutionContext,
    table: Table,
    knownTables: ReadonlyArray<Table> = [table],
    options?: Pick<TableSchemaInsertManyOptions, 'optimizeForEmptyTables'>
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      yield* ensureDbFieldNames(table.getFields());

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const tableLocationsById = yield* buildTableLocationsById(knownTables);
      const db = resolvePostgresDbOrTx(repository.db, context);

      const visitor = PostgresTableSchemaFieldCreateVisitor.forSchemaUpdate({
        db,
        schema,
        tableName,
        tableId: table.id().toString(),
        tableLocationsById,
        optimizeForEmptyTables: options?.optimizeForEmptyTables,
      });
      const statements = yield* visitor.apply(table);

      if (statements.length === 0) {
        return ok(undefined);
      }

      try {
        await repository.executeScopedTableSchemaStatements(context, db, statements, {
          tracer: context.tracer,
          attributes: {
            [TeableSpanAttributes.TABLE_ID]: table.id().toString(),
            'teable.base_id': table.baseId().toString(),
            'teable.table_name': tableName,
            'teable.schema': schema ?? 'public',
            'teable.schema.statement.source': 'table_schema_insert_fields',
          },
        });
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to insert table schema: ${describeError(error)}`,
          })
        );
      }

      return ok(undefined);
    });
  }

  private async ensureUndoCaptureForTable(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const db = resolvePostgresDbOrTx(repository.db, context);

      try {
        await ensureUndoCaptureInfrastructure(
          repository.db,
          db,
          toQualifiedIdentifierLiteral(schema, tableName),
          `${schema ?? 'public'}.${tableName}`
        );
      } catch {
        // Snapshot capture wiring is best-effort and must not block table creation.
      }

      return ok(undefined);
    });
  }

  private async insertTableSchema(
    context: IExecutionContext,
    table: Table,
    knownTables: ReadonlyArray<Table> = [table],
    options?: Pick<
      TableSchemaInsertManyOptions,
      'optimizeForEmptyTables' | 'skipUndoCaptureSetup'
    > & {
      skipSchemaCreate?: boolean;
    }
  ): Promise<
    Result<
      {
        schema: string | null;
        tableName: string;
        fieldStatements: ReadonlyArray<TableSchemaStatementBuilder>;
      },
      DomainError
    >
  > {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<
      {
        schema: string | null;
        tableName: string;
        fieldStatements: ReadonlyArray<TableSchemaStatementBuilder>;
      },
      DomainError
    >(async function* () {
      yield* ensureDbFieldNames(table.getFields());

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const db = resolvePostgresDbOrTx(repository.db, context);

      type ICreateTableBuilder = CreateTableBuilder<string, string>;
      const schemaBuilder = schema ? db.schema.withSchema(schema) : db.schema;
      let builder = schemaBuilder.createTable(tableName) as unknown as ICreateTableBuilder;

      builder = builder
        .addColumn('__id', 'text', (col: ColumnDefinitionBuilder) => col.notNull().unique())
        .addColumn('__auto_number', 'serial', (col: ColumnDefinitionBuilder) => col.primaryKey())
        .addColumn('__created_time', 'timestamptz', (col: ColumnDefinitionBuilder) =>
          col.notNull().defaultTo(sql`now()`)
        )
        .addColumn('__last_modified_time', 'timestamptz')
        .addColumn('__created_by', 'text', (col: ColumnDefinitionBuilder) => col.notNull())
        .addColumn('__last_modified_by', 'text')
        .addColumn('__version', 'integer', (col: ColumnDefinitionBuilder) => col.notNull());
      builder = addActorColumnsToCreateTable(builder);

      const builderRef: ICreateTableBuilderRef = { builder };
      const visitor = PostgresTableSchemaFieldCreateVisitor.forTableCreation({
        builderRef,
        db,
        schema,
        tableName,
        tableId: table.id().toString(),
        tableLocationsById: yield* buildTableLocationsById(knownTables),
        optimizeForEmptyTables: options?.optimizeForEmptyTables,
      });
      const fieldStatements = yield* visitor.apply(table);

      try {
        const compiledStatements: CompiledQuery[] = [];
        if (!options?.skipSchemaCreate && schema && schema !== 'public') {
          compiledStatements.push(db.schema.createSchema(schema).ifNotExists().compile());
        }
        compiledStatements.push(builderRef.builder.compile());

        await executeCompiledQueries(db, compiledStatements);
        await markTableCreatedInCurrentTransaction(
          db as unknown as Kysely<DynamicDB>,
          schema ? `${schema}.${tableName}` : tableName
        );
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to insert table schema: ${describeError(error)}`,
          })
        );
      }

      if (!options?.skipUndoCaptureSetup) {
        try {
          await ensureUndoCaptureInfrastructure(
            repository.db,
            db,
            toQualifiedIdentifierLiteral(schema, tableName),
            `${schema ?? 'public'}.${tableName}`
          );
        } catch {
          // Snapshot capture wiring is best-effort and must not block table creation.
        }
      }

      return ok({ schema, tableName, fieldStatements });
    });
  }

  private async ensureSchemas(
    context: IExecutionContext,
    schemas: ReadonlyArray<string | null>
  ): Promise<Result<void, DomainError>> {
    const schemaNames = [
      ...new Set(
        schemas.filter((schema): schema is string => schema != null && schema !== 'public')
      ),
    ];
    if (schemaNames.length === 0) {
      return ok(undefined);
    }

    const db = resolvePostgresDbOrTx(this.db, context);
    try {
      await executeCompiledQueries(
        db,
        schemaNames.map((schema) => db.schema.createSchema(schema).ifNotExists().compile())
      );
      return ok(undefined);
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to create table schemas: ${describeError(error)}`,
        })
      );
    }
  }

  @TraceSpan()
  async findExistingRelations(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<ReadonlyArray<string>, DomainError>> {
    const entries: Array<{ dbTableName: string; schema: string; relation: string }> = [];
    for (const table of tables) {
      // A table without a name gets one from its new id when it is inserted.
      const name = table.dbTableName();
      if (name.isErr()) continue;
      const dbTableName = name.value.value();
      if (dbTableName.isErr()) continue;
      const parts = name.value.split({ defaultSchema: 'public' });
      if (parts.isErr()) return err(parts.error);
      entries.push({
        dbTableName: dbTableName.value,
        schema: parts.value.schema ?? 'public',
        relation: parts.value.tableName,
      });
    }
    if (entries.length === 0) return ok([]);
    try {
      const db = resolvePostgresDbOrTx(this.db, context) as Kysely<V1TeableDatabase>;
      const values = sql.join(
        entries.map(
          (entry, index) => sql`(${index}::int, ${entry.schema}::text, ${entry.relation}::text)`
        )
      );
      // Any relation kind: CREATE TABLE fails on a view, index or sequence of
      // the same name just as on a table.
      const result = await sql<{ idx: number }>`
        select t.idx from (values ${values}) as t(idx, schema_name, relation_name)
        where exists (
          select 1 from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = t.schema_name and c.relname = t.relation_name
        )
        order by t.idx
      `.execute(db);
      return ok(result.rows.map((row) => entries[Number(row.idx)]!.dbTableName));
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to check existing table relations: ${describeError(error)}`,
        })
      );
    }
  }

  @TraceSpan()
  async insert(context: IExecutionContext, table: Table): Promise<Result<void, DomainError>> {
    const admission = this.formulaAdmission.admitNew(table);
    if (admission.isErr()) return err(admission.error);
    return this.insertAdmittedTableSchema(context, table);
  }

  private async insertAdmittedTableSchema(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>> {
    const result = await this.insertTableSchema(context, table);
    if (result.isErr()) {
      return err(result.error);
    }

    const { schema, tableName, fieldStatements } = result.value;
    const db = resolvePostgresDbOrTx(this.db, context);
    try {
      await this.executeScopedTableSchemaStatements(context, db, fieldStatements, {
        tracer: context.tracer,
        attributes: {
          [TeableSpanAttributes.TABLE_ID]: table.id().toString(),
          'teable.base_id': table.baseId().toString(),
          'teable.table_name': tableName,
          'teable.schema': schema ?? 'public',
          'teable.schema.statement.source': 'table_schema_insert',
        },
      });
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to insert table schema: ${describeError(error)}`,
        })
      );
    }

    return ok(undefined);
  }

  @TraceSpan()
  async insertMany(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>,
    options?: TableSchemaInsertManyOptions
  ): Promise<Result<void, DomainError>> {
    for (const table of tables) {
      const admission = this.formulaAdmission.admitNew(table);
      if (admission.isErr()) return err(admission.error);
    }
    const knownTables = options?.knownTables ?? tables;
    const fieldStatementGroups: Array<{
      table: Table;
      schema: string | null;
      tableName: string;
      fieldStatements: ReadonlyArray<TableSchemaStatementBuilder>;
    }> = [];

    const tableLocations: Array<{ schema: string | null; tableName: string }> = [];
    for (const table of tables) {
      const tableLocation = table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      if (tableLocation.isErr()) return err(tableLocation.error);
      tableLocations.push(tableLocation.value);
    }
    const ensureSchemasResult = await this.ensureSchemas(
      context,
      tableLocations.map((tableLocation) => tableLocation.schema)
    );
    if (ensureSchemasResult.isErr()) return err(ensureSchemasResult.error);

    for (const table of tables) {
      const result = await this.insertTableSchema(context, table, knownTables, {
        ...options,
        skipSchemaCreate: true,
      });
      if (result.isErr()) return err(result.error);
      fieldStatementGroups.push({ table, ...result.value });
    }

    const db = resolvePostgresDbOrTx(this.db, context);
    for (const { table, schema, tableName, fieldStatements } of fieldStatementGroups) {
      try {
        await this.executeScopedTableSchemaStatements(context, db, fieldStatements, {
          tracer: context.tracer,
          attributes: {
            [TeableSpanAttributes.TABLE_ID]: table.id().toString(),
            'teable.base_id': table.baseId().toString(),
            'teable.table_name': tableName,
            'teable.schema': schema ?? 'public',
            'teable.schema.statement.source': 'table_schema_insert_fields',
          },
        });
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to insert table schema: ${describeError(error)}`,
          })
        );
      }
    }

    // Some FK constraints are conditionally created only if the target table already exists.
    // In batch table creation, referenced tables might be created later, so we do a second pass
    // to (idempotently) add any missing FK constraints once all tables exist.
    const ensureFkResult = await this.ensureDeferredForeignKeys(context, tables, options);
    if (ensureFkResult.isErr()) return err(ensureFkResult.error);

    return ok(undefined);
  }

  @TraceSpan()
  async ensureInserted(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>> {
    return this.ensureInsertedWithKnownTables(context, table, [table]);
  }

  private assertNoReservedActorColumnCollision(table: Table): Result<void, DomainError> {
    for (const field of table.getFields()) {
      const fieldName = field.dbFieldName().andThen((name) => name.value());
      if (fieldName.isOk() && Object.hasOwn(reservedActorColumns, fieldName.value)) {
        return err(
          domainError.conflict({
            code: 'actor_columns.business_collision',
            message:
              'Cannot enable actor storage: a business field occupies a reserved actor column',
          })
        );
      }
    }
    return ok(undefined);
  }

  private mapActorColumnsError(error: unknown, fallbackMessage: string): DomainError {
    if (error instanceof ActorColumnsIncompatibleSchemaError || pgErrorCode(error) === '23514') {
      return domainError.conflict({
        code: 'actor_columns.incompatible_schema',
        message:
          error instanceof ActorColumnsIncompatibleSchemaError
            ? error.message
            : 'Existing actor values violate the actor pair check constraint',
        cause: error,
      });
    }
    return domainError.infrastructure({
      code: 'actor_columns.storage_failure',
      message: fallbackMessage,
      cause: error,
    });
  }

  /** Explicit enable-job entry point; never invoked by legacy ensure or record CRUD. */
  @TraceSpan()
  async ensureActorColumns(
    context: IExecutionContext,
    table: Table,
    phase?: ActorColumnsEnablePhase
  ): Promise<Result<void, DomainError>> {
    const tableNameResult = table
      .dbTableName()
      .andThen((name) => name.split({ defaultSchema: null }));
    if (tableNameResult.isErr()) return err(tableNameResult.error);
    if (phase !== 'validate') {
      const collision = this.assertNoReservedActorColumnCollision(table);
      if (collision.isErr()) return collision;
    }
    if (!hasOpenDataTransaction(this.db as unknown as Kysely<DynamicDB>, context)) {
      return err(
        domainError.infrastructure({
          message: 'Enabling actor columns requires the caller data transaction',
        })
      );
    }
    const { schema, tableName } = tableNameResult.value;
    const db = resolvePostgresDbOrTx(this.db, context);
    try {
      switch (phase) {
        case 'prepare':
          await ensureActorColumnsInTransaction(db, schema, tableName, { validate: false });
          break;
        case 'validate':
          await validateActorColumnsInTransaction(db, schema, tableName);
          break;
        case 'verify':
          await verifyActorColumnsReadyInTransaction(db, schema, tableName);
          break;
        default:
          await ensureActorColumnsInTransaction(db, schema, tableName);
          break;
      }
      return ok(undefined);
    } catch (error) {
      const fallback =
        phase === 'validate'
          ? 'Failed to validate actor columns'
          : phase === 'verify'
            ? 'Failed to verify actor columns'
            : 'Failed to enable actor columns';
      return err(this.mapActorColumnsError(error, fallback));
    }
  }

  @TraceSpan()
  async ensurePhysicalTable(
    context: IExecutionContext,
    table: Table
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const db = resolvePostgresDbOrTx(repository.db, context) as Kysely<V1TeableDatabase>;
      const introspector = new PostgresSchemaIntrospector(db);
      const exists = yield* await introspector.tableExists(schema, tableName);
      if (exists) {
        return ok(undefined);
      }
      yield* repository.formulaAdmission.admitRoots(
        table,
        new Set(),
        new Set(table.fieldIds().map((id) => id.toString()))
      );
      yield* await repository.insertAdmittedTableSchema(context, table);
      return ok(undefined);
    });
  }

  private async ensureInsertedWithKnownTables(
    context: IExecutionContext,
    table: Table,
    knownTables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      yield* ensureDbFieldNames(table.getFields());
      yield* repository.formulaAdmission.admitRoots(
        table,
        new Set(),
        new Set(table.fieldIds().map((id) => id.toString()))
      );

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const db = resolvePostgresDbOrTx(repository.db, context) as Kysely<V1TeableDatabase>;
      const introspector = new PostgresSchemaIntrospector(db);
      const exists = yield* await introspector.tableExists(schema, tableName);

      if (!exists) {
        yield* await repository.insertAdmittedTableSchema(context, table);
        return ok(undefined);
      }

      yield* await repository.insertTableFieldSchemas(context, table, knownTables);
      yield* await repository.ensureUndoCaptureForTable(context, table);

      return ok(undefined);
    });
  }

  @TraceSpan()
  async ensureInsertedMany(
    context: IExecutionContext,
    tables: ReadonlyArray<Table>
  ): Promise<Result<void, DomainError>> {
    for (const table of tables) {
      const result = await this.ensureInsertedWithKnownTables(context, table, tables);
      if (result.isErr()) return err(result.error);
    }

    const ensureFkResult = await this.ensureDeferredForeignKeys(context, tables);
    if (ensureFkResult.isErr()) return err(ensureFkResult.error);

    return ok(undefined);
  }

  /**
   * T7541: create grid-view row-order columns on the non-transactional data
   * handle before TableUpdateFlow / ViewManualSortService open the request
   * transaction. Never resolve the caller's transaction here.
   */
  async prepareViewRowOrderStorage(
    context: IExecutionContext,
    table: Table,
    viewIds: ReadonlyArray<string>
  ): Promise<Result<void, DomainError>> {
    const skipConcurrentIndex = hasOpenDataTransaction(
      this.db as unknown as Kysely<DynamicDB>,
      context
    );
    const repository = this;
    return safeTry<void, DomainError>(async function* () {
      const seen = new Set<string>();
      const ids = viewIds.filter((viewId) => {
        if (!viewId || seen.has(viewId)) return false;
        seen.add(viewId);
        return true;
      });
      if (ids.length === 0) return ok(undefined);

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));
      const qualifiedName = schema ? `${schema}.${tableName}` : tableName;
      const nonTxDb = repository.db as unknown as Kysely<DynamicDB>;
      try {
        for (const viewId of ids) {
          await ensureRowOrderColumnOnline(
            nonTxDb,
            qualifiedName,
            viewId,
            rowOrderIndexName(qualifiedName, viewId),
            { skipConcurrentIndex }
          );
        }
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to prepare view row-order storage: ${describeError(error)}`,
          })
        );
      }
      return ok(undefined);
    });
  }

  @TraceSpan()
  async update(
    context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    return this.updateSchema(context, table, mutateSpec, false);
  }

  async updateMetadataAfterDataCommit(
    context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Promise<Result<Table, DomainError>> {
    return this.updateSchema(context, table, mutateSpec, true);
  }

  private async updateSchema(
    context: IExecutionContext,
    table: Table,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>,
    metadataOnly: boolean
  ): Promise<Result<Table, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<Table, DomainError>(async function* () {
      yield* ensureDbFieldNames(table.getFields());
      yield* repository.formulaAdmission.admitUpdate(table, mutateSpec);

      const { schema, tableName } = yield* table
        .dbTableName()
        .andThen((name) => name.split({ defaultSchema: null }));

      const db = resolvePostgresDbOrTx(repository.db, context);
      const tableLocationsById = yield* await repository.loadTableLocationsForUpdate(
        context,
        table
      );
      const backfillVisitor = new TableAddFieldCollectorVisitor();
      if (!metadataOnly) yield* mutateSpec.accept(backfillVisitor);
      const fields = backfillVisitor.fields();
      if (isUndoRedoReplay(context)) {
        // The table aggregate checks live owners. ADD COLUMN IF NOT EXISTS would also
        // accept an orphaned text column, which the link backfill then treats as JSONB.
        for (const field of fields) {
          if (field.type().toString() !== 'link') continue;
          const dbFieldName = yield* field.dbFieldName().andThen((name) => name.value());
          const column = yield* await new PostgresSchemaIntrospector(db).getColumn(
            schema,
            tableName,
            dbFieldName
          );
          if (column && (column.dataType !== 'jsonb' || column.isGenerated)) {
            return err(
              domainError.conflict({
                code: 'field.link_column_conflict',
                message: `Cannot restore link field: incompatible column ${dbFieldName} already exists`,
                localization: {
                  i18nKey: 'httpErrors.field.dbFieldNameAlreadyExists',
                  context: { dbFieldName },
                },
              })
            );
          }
        }
      }
      const recordUpdates: RecordUpdateDTO[] = [];
      const visitor = new TableSchemaUpdateVisitor({
        db,
        schema,
        tableName,
        tableId: table.id().toString(),
        table,
        context,
        tableLocationsById,
        recordUpdateCollector: {
          add: (update) => {
            recordUpdates.push(update);
          },
        },
        typeValidationStrategy: repository.typeValidationStrategy,
      });
      yield* mutateSpec.accept(visitor);
      const statements = yield* visitor.where();
      if (statements.length > 0) {
        try {
          await repository.executeScopedTableSchemaStatements(
            context,
            db,
            statements,
            {
              tracer: context.tracer,
              attributes: {
                [TeableSpanAttributes.TABLE_ID]: table.id().toString(),
                'teable.base_id': table.baseId().toString(),
                'teable.table_name': tableName,
                'teable.schema': schema ?? 'public',
                'teable.schema.statement.source': 'table_schema_update',
              },
            },
            metadataOnly
          );
        } catch (error) {
          if (error instanceof Error) {
            const attachedDomainError = (error as Error & { domainError?: unknown }).domainError;
            if (isDomainError(attachedDomainError)) {
              return err(attachedDomainError);
            }
          }

          if (isUniqueViolation(error)) {
            return err(createSchemaUniqueViolationError(error, tableName, table.getFields()));
          }

          if (isNotNullViolation(error)) {
            return err(createSchemaNotNullViolationError(error, table.getFields()));
          }

          const pgCode = pgErrorCode(error);
          return err(
            domainError.infrastructure({
              // 42703 (undefined_column) means the physical schema is behind the
              // metadata, which the idempotent schema operation repair recreates.
              ...(pgCode === '42703' ? { code: 'db.undefined_column' } : {}),
              message: `Failed to update table schema: ${describeError(error)}`,
              ...(pgCode ? { details: { pgCode } } : {}),
            })
          );
        }
      }

      // Check for circular dependencies if the spec involves dependency changes
      const dependencyDetector = new DependencyChangeDetectorVisitor();
      yield* mutateSpec.accept(dependencyDetector);
      if (dependencyDetector.needsCheck()) {
        const dependencyChangedFieldIds = dependencyDetector.dependencyChangedFieldIds();
        const graphResult = yield* await repository.fieldDependencyGraph.load(
          table.baseId(),
          context,
          dependencyChangedFieldIds.length > 0
            ? { requiredFieldIds: dependencyChangedFieldIds }
            : undefined
        );
        const cycleCheckResult = detectCircularDependency(graphResult.edges);
        if (cycleCheckResult.isErr()) {
          return err(cycleCheckResult.error);
        }
      }

      const valueChanges = yield* repository.collectFieldValueChanges(context, mutateSpec);
      if (metadataOnly) {
        const nextTable = yield* await repository.refreshInMemoryTableAfterUpdate(
          context,
          table,
          valueChanges.valueChangedFieldIds
        );
        yield* await repository.recordPostPersistActionTriggers(context, nextTable, valueChanges);
        return ok(nextTable);
      }
      const selfBackfillFieldIds = await repository.filterReplayConditionalLookupBackfills(
        context,
        table,
        valueChanges.selfBackfillFieldIds
      );

      if (fields.length > 0) {
        yield* await repository.computedFieldBackfillService.backfillMany(context, {
          table,
          fields,
          // Newly added fields have no prior stored values, so we can skip the
          // expensive DISTINCT comparison and backfill every existing row directly.
          skipDistinctFilter: true,
          includeOneManyTwoWay: fields.some((field) => {
            if (field.type().toString() !== 'link') {
              return false;
            }
            const linkField = field as unknown as LinkField;
            return linkField.relationship().toString() === 'oneMany' && !linkField.isOneWay();
          }),
        });
      }

      // Cascade value changes to dependent computed fields
      // Re-ensure dbFieldNames after mutation: specs like TableUpdateFieldNameSpec
      // replace fields via duplicate() which drops the dbFieldName.
      yield* ensureDbFieldNames(table.getFields());
      if (selfBackfillFieldIds.length > 0 || valueChanges.valueChangedFieldIds.length > 0) {
        yield* await repository.cascadeService.cascade(context, {
          table,
          selfBackfillFieldIds,
          valueChangedFieldIds: valueChanges.valueChangedFieldIds,
          deferredBackfillFieldIds: valueChanges.deferredBackfillFieldIds,
          preserveStoredFieldIds: valueChanges.preserveStoredFieldIds,
          hasDbStorageTypeChange: valueChanges.hasDbStorageTypeChange,
        });
      }

      const nextTable = yield* await repository.refreshInMemoryTableAfterUpdate(
        context,
        table,
        valueChanges.valueChangedFieldIds
      );
      if (recordUpdates.length > 0) {
        nextTable.recordDomainEvents([
          RecordsBatchUpdated.create({
            tableId: nextTable.id(),
            baseId: nextTable.baseId(),
            updates: recordUpdates,
            source: 'user',
          }),
        ]);
      }
      yield* await repository.recordPostPersistActionTriggers(context, nextTable, valueChanges);
      yield* await repository.scheduleDeferredBackfillAfterUpdate(context, nextTable, valueChanges);

      // Removed fields take their physical columns with them, so any queued or
      // running backfill chunk that still targets them can only fail on the
      // missing column. Discard that work in the same transaction as the drop,
      // as late as possible so the scan also sees chunks committed while this
      // update ran (a chunk finishing concurrently enqueues its continuation
      // from its own transaction).
      if (valueChanges.removedFieldIds.length > 0) {
        yield* await repository.computedUpdateOutbox.discardFieldBackfills(
          {
            baseId: table.baseId().toString(),
            seedTableId: table.id().toString(),
            fieldIds: valueChanges.removedFieldIds.map((fieldId) => fieldId.toString()),
          },
          context
        );
      }

      return ok(nextTable);
    });
  }

  private collectFieldValueChanges(
    context: IExecutionContext,
    mutateSpec: ISpecification<Table, ITableSpecVisitor>
  ): Result<FieldValueChangeSet, DomainError> {
    const valueChangeVisitor = new FieldValueChangeCollectorVisitor({
      undoRedoReplay: isUndoRedoReplay(context),
    });
    const acceptResult = mutateSpec.accept(valueChangeVisitor);
    if (acceptResult.isErr()) return err(acceptResult.error);

    return ok({
      selfBackfillFieldIds: valueChangeVisitor.selfBackfillFields(),
      valueChangedFieldIds: valueChangeVisitor.valueChangedFields(),
      deferredBackfillFieldIds: valueChangeVisitor.deferredBackfillFields(),
      preserveStoredFieldIds: valueChangeVisitor.preservedStoredFields(),
      removedFieldIds: valueChangeVisitor.removedFields(),
      hasDbStorageTypeChange: valueChangeVisitor.hasDbStorageTypeChange(),
    });
  }

  /**
   * A replay rebuild can clear a conditional lookup's stored error while a field
   * its condition reads is still missing. Backfilling such a lookup makes the
   * computed SQL drop the unresolved predicate and persist unfiltered values, so
   * keep it out of this replay until the dependency is restored (T8887).
   */
  private async filterReplayConditionalLookupBackfills(
    context: IExecutionContext,
    hostTable: Table,
    fieldIds: ReadonlyArray<FieldId>
  ): Promise<ReadonlyArray<FieldId>> {
    if (!isUndoRedoReplay(context) || fieldIds.length === 0) {
      return fieldIds;
    }

    const scopedTables = listTablesInTransactionScope(context);
    const kept: FieldId[] = [];
    for (const fieldId of fieldIds) {
      const field = hostTable.getFields().find((candidate) => candidate.id().equals(fieldId));
      if (!(field instanceof ConditionalLookupField)) {
        kept.push(fieldId);
        continue;
      }

      const foreignTable = await this.loadConditionalLookupForeignTable(
        context,
        field.foreignTableId(),
        scopedTables
      );
      // Unverifiable metadata (for example a cross-base foreign table) keeps the
      // existing replay behavior instead of blocking a valid recovery.
      if (!foreignTable || field.hasResolvableReferences(hostTable, foreignTable)) {
        kept.push(fieldId);
      }
    }
    return kept;
  }

  private async loadConditionalLookupForeignTable(
    context: IExecutionContext,
    foreignTableId: TableId,
    scopedTables: ReadonlyArray<Table>
  ): Promise<Table | undefined> {
    const scopedTable = scopedTables.find((table) => table.id().equals(foreignTableId));
    if (scopedTable) {
      return scopedTable;
    }
    const result = await this.tableRepository.findOne(
      context,
      TableByIdSpec.create(foreignTableId),
      { state: 'activeWithPending' }
    );
    return result.isOk() ? result.value : undefined;
  }

  @TraceSpan()
  private async refreshInMemoryTableAfterUpdate(
    context: IExecutionContext,
    table: Table,
    valueChangedFieldIds: ReadonlyArray<FieldId>
  ): Promise<Result<Table, DomainError>> {
    try {
      const selectFieldIds = this.collectChangedSelectFieldIds(table, valueChangedFieldIds);
      if (selectFieldIds.length === 0) {
        return ok(table);
      }

      const db = this.resolveMetaDb(context);
      const rows = await db
        .selectFrom('field')
        .select(['id', 'options'])
        .where(
          'id',
          'in',
          selectFieldIds.map((fieldId) => fieldId.toString())
        )
        .execute();

      if (rows.length === 0) {
        return ok(table);
      }

      const optionsByFieldId = new Map<string, ReadonlyArray<SelectOption>>();
      for (const row of rows) {
        const optionsResult = this.parseSelectOptions(row.options);
        if (optionsResult.isErr()) return err(optionsResult.error);
        optionsByFieldId.set(row.id, optionsResult.value);
      }

      let nextTable = table;
      for (const fieldId of selectFieldIds) {
        const selectOptions = optionsByFieldId.get(fieldId.toString());
        if (!selectOptions) continue;
        const nextTableResult = nextTable.addSelectOptions(fieldId, selectOptions);
        if (nextTableResult.isErr()) return err(nextTableResult.error);
        nextTable = nextTableResult.value;
      }

      return ok(nextTable);
    } catch (error) {
      return err(
        domainError.infrastructure({
          message: `Failed to refresh in-memory table after schema update: ${describeError(error)}`,
        })
      );
    }
  }

  @TraceSpan()
  private async recordPostPersistActionTriggers(
    context: IExecutionContext,
    table: Table,
    valueChanges: FieldValueChangeSet
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<void, DomainError>(async function* () {
      const changedFieldIds = dedupeFieldIds([
        ...valueChanges.selfBackfillFieldIds,
        ...valueChanges.valueChangedFieldIds,
        ...valueChanges.deferredBackfillFieldIds,
      ]);
      if (changedFieldIds.length === 0) {
        return ok(undefined);
      }

      const actionTriggerTargets = new Map<
        string,
        { tableId: TableId; baseId?: BaseId; fieldIds: Set<string> }
      >();

      const addActionTriggerTarget = (
        tableId: TableId,
        fieldIds: ReadonlyArray<FieldId>,
        baseId?: BaseId
      ) => {
        const key = tableId.toString();
        const target = actionTriggerTargets.get(key) ?? {
          tableId,
          baseId,
          fieldIds: new Set<string>(),
        };
        if (baseId) {
          target.baseId = baseId;
        }
        for (const fieldId of fieldIds) {
          target.fieldIds.add(fieldId.toString());
        }
        actionTriggerTargets.set(key, target);
      };

      addActionTriggerTarget(table.id(), changedFieldIds, table.baseId());

      const scopedTablesById = new Map(
        listTablesInTransactionScope(context).map((scopedTable) => [
          scopedTable.id().toString(),
          scopedTable,
        ])
      );
      scopedTablesById.set(table.id().toString(), table);

      const planResult = yield* await repository.computedUpdatePlanner.plan(
        {
          table,
          changedFieldIds,
          changedRecordIds: [],
          changeType: 'update',
          cyclePolicy: 'skip',
        },
        context,
        {
          tableProvisionStates: ['ready', 'deleting'],
          scopedPendingTableIds: [...scopedTablesById.values()].map((scopedTable) =>
            scopedTable.id()
          ),
        }
      );

      for (const step of planResult.steps) {
        addActionTriggerTarget(
          step.tableId,
          step.fieldIds,
          scopedTablesById.get(step.tableId.toString())?.baseId()
        );
      }

      for (const target of actionTriggerTargets.values()) {
        let targetBaseId = target.baseId;
        if (!targetBaseId) {
          const targetTableResult = await repository.tableRepository.findOne(
            context,
            TableByIdSpec.create(target.tableId)
          );
          if (targetTableResult.isOk()) {
            targetBaseId = targetTableResult.value.baseId();
          }
        }

        const [firstFieldId] = target.fieldIds;
        table.requestActionTrigger({
          tableId: target.tableId,
          baseId: targetBaseId ?? table.baseId(),
          // Schema-driven computed refresh should not masquerade as a record write.
          // Emit a setField-compatible hint instead so UI record queries can refresh
          // without downstream consumers treating this as a user/data mutation.
          actionKey: 'setField',
          payload: {
            tableId: target.tableId.toString(),
            fieldIds: [...target.fieldIds],
            ...(firstFieldId ? { field: { id: firstFieldId } } : {}),
          },
        });
      }

      return ok(undefined);
    });
  }

  @TraceSpan()
  private async scheduleDeferredBackfillAfterUpdate(
    context: IExecutionContext,
    table: Table,
    valueChanges: FieldValueChangeSet
  ): Promise<Result<void, DomainError>> {
    if (valueChanges.deferredBackfillFieldIds.length === 0) {
      return ok(undefined);
    }

    scheduleTableUpdateDeferredTask(context, async () =>
      this.replayDeferredBackfillAfterUpdate(
        context,
        resolveLatestTableInTransactionScope(context, table.id(), table),
        valueChanges
      )
    );

    return ok(undefined);
  }

  @TraceSpan()
  private async replayDeferredBackfillAfterUpdate(
    context: IExecutionContext,
    table: Table,
    valueChanges: FieldValueChangeSet
  ): Promise<Result<void, DomainError>> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      yield* await repository.cascadeService.cascade(context, {
        table,
        selfBackfillFieldIds: [],
        valueChangedFieldIds: valueChanges.deferredBackfillFieldIds,
        hasDbStorageTypeChange: valueChanges.hasDbStorageTypeChange,
      });

      return ok(undefined);
    });
  }

  private buildOwnedLinkRelationDropStatements(
    context: IExecutionContext,
    db: Kysely<V1TeableDatabase> | Transaction<V1TeableDatabase>,
    table: Table,
    schema: string | null,
    tableName: string
  ): Result<ReadonlyArray<TableSchemaStatementBuilder>, DomainError> {
    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return safeTry<ReadonlyArray<TableSchemaStatementBuilder>, DomainError>(function* () {
      const statements: TableSchemaStatementBuilder[] = [];
      const relationTables = new Set<string>();

      for (const field of table.getFields()) {
        if (field.type().toString() !== 'link') continue;

        const linkField = field as LinkField;
        const relationship = linkField.relationship().toString();
        const usesJunctionTable =
          relationship === 'manyMany' || (relationship === 'oneMany' && linkField.isOneWay());
        if (!usesJunctionTable) continue;

        const relationTableName = yield* linkField.fkHostTableNameString();
        if (relationTables.has(relationTableName)) continue;

        const rules = yield* createFieldSchemaRules(linkField, {
          schema,
          tableName,
          tableId: table.id().toString(),
        });
        const junctionRule = rules.find(
          (rule) => rule.id === `junction_table:${linkField.id().toString()}`
        );
        if (!junctionRule) {
          return err(
            domainError.unexpected({
              message: `Missing junction schema rule for link field ${linkField.id().toString()}`,
            })
          );
        }

        const ruleContext = createSchemaRuleContext({
          db: db as Kysely<V1TeableDatabase>,
          metaDb: repository.resolveMetaDb(context) as Kysely<V1TeableDatabase>,
          introspector: new PostgresSchemaIntrospector(db as Kysely<V1TeableDatabase>),
          schema,
          tableName,
          tableId: table.id().toString(),
          field: linkField,
          table,
          mode: 'delete',
        });
        statements.push(...(yield* junctionRule.down(ruleContext)));
        relationTables.add(relationTableName);
      }

      return ok(statements);
    });
  }

  @TraceSpan()
  async delete(
    context: IExecutionContext,
    table: Table | FieldlessTrashTarget,
    options?: TableSchemaDeleteOptions
  ): Promise<Result<void, DomainError>> {
    if ((options?.mode ?? 'soft') !== 'permanent') {
      const recovery = options?.linkRecovery;
      if (!recovery) return ok(undefined);
      const db = resolvePostgresDbOrTx(this.db, context, 'data');
      const targetId = table.id().toString();
      const actor = context.actorId.toString();
      try {
        // One receipt per deletion proves the data transaction committed even when the
        // table has no inbound links. A retry uses it to tell a rolled-back deletion
        // from one whose data side survived a failed metadata settlement.
        await sql`INSERT INTO table_trash (id, table_id, resource_type, snapshot, created_by)
          VALUES (gen_random_uuid()::text, ${targetId}, 'deleteLinkRecovery',
            jsonb_build_object('deletionId', ${recovery.operationId}::text)::text, ${actor})`.execute(
          db
        );
        for (const field of recovery.fields) {
          const host = field.fkHostTableNameString();
          const source = field.selfKeyNameString();
          const target = field.foreignKeyNameString();
          if (host.isErr()) return err(host.error);
          if (source.isErr()) return err(source.error);
          if (target.isErr()) return err(target.error);
          const { schema, tableName } = this.parseTableIdentifier(host.value);
          const relation = schema ? sql.id(schema, tableName) : sql.id(tableName);
          const sourceId = sql.id(source.value);
          const targetRecordId = sql.id(target.value);
          const order = field.orderColumnName();
          if (field.hasOrderColumn() && order.isErr()) return err(order.error);
          const position = field.hasOrderColumn() && order.isOk() ? sql.id(order.value) : sql`NULL`;
          // Preserve FK/junction identities, including order, before any conversion can drop them.
          // One row per edge keeps both the SQL and the largest snapshot bounded.
          await sql`INSERT INTO table_trash (id, table_id, resource_type, snapshot, created_by)
            SELECT gen_random_uuid()::text, ${targetId}, 'deleteLinkRecovery',
              jsonb_build_object('deletionId', ${recovery.operationId}::text,
                'fieldId', ${field.id().toString()}::text, 'sourceId', ${sourceId},
                'targetId', ${targetRecordId}, 'position', ${position})::text, ${actor}
            FROM ${relation} WHERE ${sourceId} IS NOT NULL AND ${targetRecordId} IS NOT NULL`.execute(
            db
          );
        }
        return ok(undefined);
      } catch (error) {
        return err(domainError.fromUnknown(error));
      }
    }

    const repository = this; // NOSONAR typescript:S7740 -- generator functions cannot be arrow functions, so `this` must be captured
    return await safeTry<void, DomainError>(async function* () {
      const physical = yield* table instanceof FieldlessTrashTarget
        ? DbTableName.rehydrate(table.dbTableName)
        : table.dbTableName();
      const { schema, tableName } = yield* physical.split({ defaultSchema: null });
      const db = resolvePostgresDbOrTx(repository.db, context);

      try {
        if (!(table instanceof FieldlessTrashTarget)) {
          const drops = yield* repository.buildOwnedLinkRelationDropStatements(
            context,
            db,
            table,
            schema,
            tableName
          );
          await repository.executeScopedTableSchemaStatements(context, db, drops);
        }
        const schemaBuilder = schema ? db.schema.withSchema(schema) : db.schema;
        await schemaBuilder.dropTable(tableName).ifExists().execute();
        const qualifiedCounterKey = `${schema ?? 'public'}.${tableName}`;
        invalidateUndoCaptureTableCache(qualifiedCounterKey, repository.db);
        await deleteAutoNumberCounter(
          repository.db as unknown as Kysely<DynamicDB>,
          db as unknown as Kysely<DynamicDB>,
          qualifiedCounterKey
        );
      } catch (error) {
        return err(
          domainError.infrastructure({
            message: `Failed to delete table schema: ${describeError(error)}`,
          })
        );
      }

      // Pending computed tasks seeded from this table can only fail ("Table not
      // found") once the drop commits, and dead letters replayed after it die
      // the same way; discard both in the same transaction.
      // Soft deletes keep their tasks: a restore makes them replayable.
      yield* await repository.computedUpdateOutbox.discardBySeedTable(
        {
          baseId: table.baseId().toString(),
          seedTableId: table.id().toString(),
        },
        context
      );

      return ok(undefined);
    });
  }

  @TraceSpan()
  async hasDeletionCommitEvidence(
    context: IExecutionContext,
    table: Table,
    deletionId: string
  ): Promise<Result<boolean, DomainError>> {
    const db = resolvePostgresDbOrTx(this.db, context, 'data');
    try {
      const receipt = await db
        .withTables<{
          table_trash: { table_id: string; resource_type: string; snapshot: string };
        }>()
        .selectFrom('table_trash')
        .select('table_id')
        .where('table_id', '=', table.id().toString())
        .where('resource_type', '=', 'deleteLinkRecovery')
        .where(sql<string>`snapshot::jsonb ->> 'deletionId'`, '=', deletionId)
        .limit(1)
        .executeTakeFirst();
      return ok(receipt !== undefined);
    } catch (error) {
      return err(domainError.fromUnknown(error));
    }
  }

  private collectChangedSelectFieldIds(
    table: Table,
    fieldIds: ReadonlyArray<FieldId>
  ): ReadonlyArray<FieldId> {
    if (fieldIds.length === 0) return [];
    const selectFieldIds: FieldId[] = [];
    for (const fieldId of fieldIds) {
      const fieldResult = table.getField((field) => field.id().equals(fieldId));
      if (fieldResult.isErr()) continue;
      const fieldType = fieldResult.value.type().toString();
      if (fieldType === 'singleSelect' || fieldType === 'multipleSelect') {
        selectFieldIds.push(fieldId);
      }
    }

    return selectFieldIds;
  }

  private parseSelectOptions(raw: unknown): Result<ReadonlyArray<SelectOption>, DomainError> {
    if (raw == null) {
      return ok([]);
    }

    let parsedRaw: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsedRaw = JSON.parse(raw);
      } catch {
        return ok([]);
      }
    }

    if (typeof parsedRaw !== 'object' || parsedRaw == null) {
      return ok([]);
    }

    const choices = (parsedRaw as { choices?: unknown }).choices;
    if (!Array.isArray(choices)) {
      return ok([]);
    }

    const options: SelectOption[] = [];
    for (const choice of choices) {
      if (typeof choice !== 'object' || choice == null) {
        continue;
      }
      const optionResult = SelectOption.create(choice);
      if (optionResult.isErr()) {
        continue;
      }
      options.push(optionResult.value);
    }

    return ok(options);
  }
}

const dedupeFieldIds = (fieldIds: ReadonlyArray<FieldId>): FieldId[] => {
  const seen = new Map<string, FieldId>();
  for (const fieldId of fieldIds) {
    seen.set(fieldId.toString(), fieldId);
  }
  return [...seen.values()];
};

const describeError = (error: unknown): string => {
  if (isDomainError(error)) return error.message;
  if (error instanceof Error) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }
  if (typeof error === 'string') return error;
  try {
    const json = JSON.stringify(error);
    return json ?? String(error);
  } catch {
    return String(error);
  }
};
