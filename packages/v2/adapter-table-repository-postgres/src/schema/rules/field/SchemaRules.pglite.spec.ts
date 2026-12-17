/* eslint-disable @typescript-eslint/no-empty-function */
/**
 * Unit tests for Schema Rules using PGlite.
 *
 * These tests verify that:
 * 1. up() creates the expected schema elements and isValid() returns true
 * 2. down() removes the schema elements and isValid() returns false (for most rules)
 */
import { PGlite } from '@electric-sql/pglite';
import type { DomainError, Field, LinkField } from '@teable/v2-core';
import {
  BaseId,
  createConditionalLookupFieldPending,
  createCreatedTimeField,
  createLinkField,
  createMultipleSelectField,
  createLookupFieldPending,
  createSingleSelectField,
  createSingleLineTextField,
  ConditionalLookupOptions,
  DbFieldName,
  DbTableName,
  FieldId,
  LinkFieldConfig,
  LinkFieldMeta,
  FieldName,
  FieldNotNull,
  FieldUnique,
  GeneratedColumnMeta,
  LookupOptions,
  SelectOption,
  Table,
  TableId,
  TableName,
} from '@teable/v2-core';
import { Pg16TypeValidationStrategy } from '@teable/v2-formula-sql-pg';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Dialect, QueryResult } from 'kysely';
import {
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { ComputedFieldBackfillService } from '../../../record/computed/ComputedFieldBackfillService';
import { executeTableSchemaStatements } from '../../../shared/db';
import { PostgresTableSchemaFieldCreateVisitor } from '../../visitors/PostgresTableSchemaFieldCreateVisitor';
import { createSchemaChecker } from '../checker/SchemaChecker';
import type { SchemaCheckResult } from '../checker/SchemaCheckResult';
import { PostgresSchemaIntrospector } from '../context/PostgresSchemaIntrospector';
import type { SchemaIntrospector } from '../context/SchemaIntrospector';
import type { SchemaRuleContext } from '../context/SchemaRuleContext';
import type { TableSchemaStatementBuilder } from '../core/ISchemaRule';
import { createSchemaRepairer } from '../repairer/SchemaRepairer';
import type { SchemaRepairResult } from '../repairer/SchemaRepairResult';
import { SYSTEM_RULE_FIELD_ID, SYSTEM_TABLE_EXISTS_RULE_ID } from '../table/SystemTableRules';
import { ColumnExistsRule } from './ColumnExistsRule';
import { ColumnUniqueConstraintRule } from './ColumnUniqueConstraintRule';
import { ConditionalMatchIndexRule } from './ConditionalMatchIndexRule';
import { FieldMetaRule } from './FieldMetaRule';
import { createFieldSchemaRules } from './FieldSchemaRulesFactory';
import { FkColumnRule } from './FkColumnRule';
import { ForeignKeyRule } from './ForeignKeyRule';
import { GeneratedColumnMetaRule } from './GeneratedColumnMetaRule';
import { GeneratedColumnRule } from './GeneratedColumnRule';
import { IndexRule } from './IndexRule';
import type { JunctionTableConfig } from './JunctionTableRule';
import {
  JunctionTableExistsRule,
  JunctionTableForeignKeyRule,
  JunctionTableIndexRule,
  JunctionTableUniqueConstraintRule,
} from './JunctionTableRule';
import {
  completeManyManyBackfill,
  LinkManyManySharedJunctionRule,
} from './LinkManyManySharedJunctionRule';
import { LinkSymmetricFieldRule } from './LinkSymmetricFieldRule';
import { LinkValueColumnRule } from './LinkValueColumnRule';
import { NotNullConstraintRule } from './NotNullConstraintRule';
import { OrderColumnRule } from './OrderColumnRule';
import { ReferenceRule } from './ReferenceRule';
import { SelectOptionsMetaRule } from './SelectOptionsMetaRule';
import { UniqueIndexRule } from './UniqueIndexRule';

const TEST_SCHEMA = 'test_schema';

// PGlite Kysely dialect implementation
class PGliteDriver {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  async acquireConnection() {
    return new PGliteConnection(this.#client);
  }

  async beginTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('BEGIN'));
  }

  async commitTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('COMMIT'));
  }

  async rollbackTransaction(connection: PGliteConnection) {
    await connection.executeQuery(CompiledQuery.raw('ROLLBACK'));
  }

  async destroy() {
    await this.#client.close();
  }

  async init() {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async releaseConnection(_connection: PGliteConnection) {}
}

class PGliteConnection {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const result = await this.#client.query<R>(compiledQuery.sql, [...compiledQuery.parameters]);
    return {
      rows: result.rows,
      numAffectedRows: result.affectedRows ? BigInt(result.affectedRows) : undefined,
    };
  }

  // eslint-disable-next-line require-yield
  async *streamQuery(): AsyncGenerator<never> {
    throw new Error('PGlite does not support streaming.');
  }
}

class KyselyPGliteDialect implements Dialect {
  #client: PGlite;

  constructor(client: PGlite) {
    this.#client = client;
  }

  createAdapter() {
    return new PostgresAdapter();
  }

  createDriver() {
    return new PGliteDriver(this.#client);
  }

  createIntrospector(db: Kysely<unknown>) {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler() {
    return new PostgresQueryCompiler();
  }
}

/**
 * Create a valid field ID (format: fld + 16 chars)
 */
// eslint-disable-next-line regexp/use-ignore-case
const sanitizeIdSeed = (seed: string): string => seed.replace(/[^0-9a-zA-Z]/g, '0');
const createValidFieldId = (seed: string): string =>
  `fld${sanitizeIdSeed(seed).padEnd(16, '0').slice(0, 16)}`;
const createValidTableId = (seed: string): string =>
  `tbl${sanitizeIdSeed(seed).padEnd(16, '0').slice(0, 16)}`;

/**
 * Helper to create a real field with dbFieldName set
 */
const createRealField = (
  id: string,
  name: string,
  dbFieldName: string,
  options: { notNull?: boolean; unique?: boolean } = {}
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const notNull = options.notNull ? FieldNotNull.required() : FieldNotNull.optional();
  const unique = options.unique ? FieldUnique.enabled() : FieldUnique.disabled();

  const fieldResult = createSingleLineTextField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    notNull,
    unique,
  });

  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createRealFieldWithFieldId = (
  id: string,
  name: string,
  dbFieldName: string
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(id);
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const fieldResult = createSingleLineTextField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    notNull: FieldNotNull.optional(),
    unique: FieldUnique.disabled(),
  });

  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createCreatedTimeFieldWithGeneratedMeta = (
  id: string,
  name: string,
  dbFieldName: string,
  persistedAsGeneratedColumn: boolean
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const metaResult = GeneratedColumnMeta.rehydrate({ persistedAsGeneratedColumn });
  if (metaResult.isErr()) return err(metaResult.error);

  const fieldResult = createCreatedTimeField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    meta: metaResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createSelectOptions = (
  choices: ReadonlyArray<{ id: string; name: string; color: string }>
): Result<ReadonlyArray<SelectOption>, DomainError> => {
  const options: SelectOption[] = [];

  for (const choice of choices) {
    const optionResult = SelectOption.create(choice);
    if (optionResult.isErr()) {
      return err(optionResult.error);
    }
    options.push(optionResult.value);
  }

  return ok(options);
};

const createRealSingleSelectField = (params: {
  id: string;
  name: string;
  dbFieldName: string;
  choices: ReadonlyArray<{ id: string; name: string; color: string }>;
}): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(params.id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(params.name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(params.dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const optionsResult = createSelectOptions(params.choices);
  if (optionsResult.isErr()) return err(optionsResult.error);

  const fieldResult = createSingleSelectField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    options: optionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createRealMultipleSelectField = (params: {
  id: string;
  name: string;
  dbFieldName: string;
  choices: ReadonlyArray<{ id: string; name: string; color: string }>;
}): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(params.id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(params.name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(params.dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const optionsResult = createSelectOptions(params.choices);
  if (optionsResult.isErr()) return err(optionsResult.error);

  const fieldResult = createMultipleSelectField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    options: optionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createLookupField = (
  id: string,
  name: string,
  dbFieldName: string
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const lookupOptionsResult = LookupOptions.create({
    linkFieldId: createValidFieldId(`link_${id}`),
    lookupFieldId: createValidFieldId(`lookup_${id}`),
    foreignTableId: createValidTableId(`table_${id}`),
  });
  if (lookupOptionsResult.isErr()) return err(lookupOptionsResult.error);

  const fieldResult = createLookupFieldPending({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    lookupOptions: lookupOptionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createSelfLookupField = (
  id: string,
  name: string,
  dbFieldName: string
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const sharedDependencyFieldId = createValidFieldId(`dep_${id}`);
  const lookupOptionsResult = LookupOptions.create({
    linkFieldId: sharedDependencyFieldId,
    lookupFieldId: sharedDependencyFieldId,
    foreignTableId: createValidTableId(`table_${id}`),
  });
  if (lookupOptionsResult.isErr()) return err(lookupOptionsResult.error);

  const fieldResult = createLookupFieldPending({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    lookupOptions: lookupOptionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createConditionalLookupField = (
  id: string,
  name: string,
  dbFieldName: string
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const lookupOptionsResult = ConditionalLookupOptions.create({
    foreignTableId: createValidTableId(`table_${id}`),
    lookupFieldId: createValidFieldId(`lookup_${id}`),
    condition: {
      filter: {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: createValidFieldId(`cond_${id}`),
            operator: 'is',
            value: 'ok',
          },
        ],
      },
    },
  });
  if (lookupOptionsResult.isErr()) return err(lookupOptionsResult.error);

  const fieldResult = createConditionalLookupFieldPending({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    conditionalLookupOptions: lookupOptionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createConditionalLookupFieldWithFieldRefFilter = (
  id: string,
  name: string,
  dbFieldName: string,
  params: { foreignTableId: string; matchFieldId: string; hostFieldId: string }
): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const lookupOptionsResult = ConditionalLookupOptions.create({
    foreignTableId: params.foreignTableId,
    lookupFieldId: createValidFieldId(`lookup_${id}`),
    condition: {
      filter: {
        conjunction: 'and',
        filterSet: [
          {
            fieldId: params.matchFieldId,
            operator: 'is',
            value: { type: 'field', fieldId: params.hostFieldId },
          },
        ],
      },
    },
  });
  if (lookupOptionsResult.isErr()) return err(lookupOptionsResult.error);

  const fieldResult = createConditionalLookupFieldPending({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    conditionalLookupOptions: lookupOptionsResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const dbFieldResult = DbFieldName.rehydrate(dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

const createRealLinkField = (params: {
  id: string;
  name: string;
  dbFieldName: string;
  relationship: 'manyMany' | 'oneMany' | 'manyOne' | 'oneOne';
  foreignTableId: string;
  fkHostTableName: string;
  selfKeyName: string;
  foreignKeyName: string;
  isOneWay?: boolean;
  hasOrderColumn?: boolean;
  symmetricFieldId?: string;
}): Result<Field, DomainError> => {
  const fieldIdResult = FieldId.create(createValidFieldId(params.id));
  if (fieldIdResult.isErr()) return err(fieldIdResult.error);

  const fieldNameResult = FieldName.create(params.name);
  if (fieldNameResult.isErr()) return err(fieldNameResult.error);

  const dbFieldResult = DbFieldName.rehydrate(params.dbFieldName);
  if (dbFieldResult.isErr()) return err(dbFieldResult.error);

  const configResult = LinkFieldConfig.create({
    relationship: params.relationship,
    foreignTableId: params.foreignTableId,
    lookupFieldId: createValidFieldId(`lookup_${params.id}`),
    fkHostTableName: params.fkHostTableName,
    selfKeyName: params.selfKeyName,
    foreignKeyName: params.foreignKeyName,
    isOneWay: params.isOneWay,
    symmetricFieldId: params.symmetricFieldId,
  });
  if (configResult.isErr()) return err(configResult.error);

  const metaResult = LinkFieldMeta.create({ hasOrderColumn: params.hasOrderColumn ?? false });
  if (metaResult.isErr()) return err(metaResult.error);

  const fieldResult = createLinkField({
    id: fieldIdResult.value,
    name: fieldNameResult.value,
    config: configResult.value,
    meta: metaResult.value,
  });
  if (fieldResult.isErr()) return err(fieldResult.error);

  const setResult = fieldResult.value.setDbFieldName(dbFieldResult.value);
  if (setResult.isErr()) return err(setResult.error);

  return fieldResult;
};

/**
 * Create a mock LinkField for junction table tests.
 */
const createMockLinkField = (
  id: string,
  name: string,
  options: {
    relationship?: 'manyMany' | 'oneMany' | 'manyOne' | 'oneOne';
    isOneWay?: boolean;
    dbFieldName?: string;
  } = {}
): LinkField => {
  return {
    id: () => ({ toString: () => createValidFieldId(id) }),
    name: () => ({ toString: () => name }),
    relationship: () => ({ toString: () => options.relationship ?? 'manyMany' }),
    isOneWay: () => options.isOneWay ?? false,
    symmetricFieldId: () => undefined,
    dbFieldName: () =>
      ok({
        value: () => ok(options.dbFieldName ?? 'link_value'),
      }),
  } as unknown as LinkField;
};

describe('Schema Rules Unit Tests with PGlite', () => {
  let pglite: PGlite;
  let db: Kysely<V1TeableDatabase>;
  let introspector: SchemaIntrospector;

  beforeAll(async () => {
    pglite = new PGlite();
    await pglite.waitReady;

    db = new Kysely<V1TeableDatabase>({
      dialect: new KyselyPGliteDialect(pglite),
    });

    introspector = new PostgresSchemaIntrospector(db);

    // Create test schema
    await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(TEST_SCHEMA)}`.execute(db);

    // Create field and reference tables for FieldMetaRule and ReferenceRule tests
    await sql`CREATE TABLE IF NOT EXISTS field (
      id TEXT PRIMARY KEY,
      name TEXT,
      description TEXT,
      type TEXT,
      options TEXT,
      table_id TEXT,
      tableId TEXT,
      db_field_name TEXT,
      db_field_type TEXT,
      is_computed BOOLEAN,
      deleted_time TIMESTAMPTZ,
      is_lookup BOOLEAN,
      is_conditional_lookup BOOLEAN,
      meta TEXT
    )`.execute(db);

    await sql`CREATE TABLE IF NOT EXISTS table_meta (
      id TEXT PRIMARY KEY,
      base_id TEXT,
      db_table_name TEXT,
      search_index JSONB,
      version INTEGER NOT NULL DEFAULT 1,
      deleted_time TIMESTAMPTZ
    )`.execute(db);

    await sql`CREATE TABLE IF NOT EXISTS reference (
      id TEXT PRIMARY KEY,
      to_field_id TEXT NOT NULL,
      from_field_id TEXT NOT NULL,
      UNIQUE(to_field_id, from_field_id)
    )`.execute(db);
  });

  afterAll(async () => {
    await sql`DROP SCHEMA IF EXISTS ${sql.id(TEST_SCHEMA)} CASCADE`.execute(db);
    await sql`DROP TABLE IF EXISTS field CASCADE`.execute(db);
    await sql`DROP TABLE IF EXISTS table_meta CASCADE`.execute(db);
    await sql`DROP TABLE IF EXISTS reference CASCADE`.execute(db);
    await db.destroy();
  });

  afterEach(async () => {
    // Drop all tables in test schema after each test
    const result = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${TEST_SCHEMA}
    `.execute(db);

    for (const row of result.rows) {
      await sql`DROP TABLE IF EXISTS ${sql.id(TEST_SCHEMA)}.${sql.id(row.table_name)} CASCADE`.execute(
        db
      );
    }

    await sql`DELETE FROM table_meta`.execute(db);
  });

  const createTestTable = async (tableName: string, columns: string[] = []) => {
    let query = `CREATE TABLE ${TEST_SCHEMA}.${tableName} (__id TEXT PRIMARY KEY`;
    for (const col of columns) {
      query += `, ${col}`;
    }
    query += ')';
    await sql.raw(query).execute(db);
  };

  const createExplicitTestTable = async (tableName: string, columns: string[]) => {
    const query = `CREATE TABLE ${TEST_SCHEMA}.${tableName} (${columns.join(', ')})`;
    await sql.raw(query).execute(db);
  };

  /**
   * Runs with the metadata tables in a schema other than `public`, reached through search_path
   * as on the metadata connection of a deployment that configures another schema.
   */
  const withMetadataOutsidePublic = async (run: () => Promise<void>) => {
    const metaSchema = sql.id('meta_elsewhere');
    await sql`CREATE SCHEMA ${metaSchema}`.execute(db);
    await sql`ALTER TABLE table_meta SET SCHEMA ${metaSchema}`.execute(db);
    await sql`ALTER TABLE field SET SCHEMA ${metaSchema}`.execute(db);
    await sql`SET search_path TO ${metaSchema}, public`.execute(db);
    try {
      await run();
    } finally {
      await sql`SET search_path TO public`.execute(db);
      await sql`ALTER TABLE ${metaSchema}.table_meta SET SCHEMA public`.execute(db);
      await sql`ALTER TABLE ${metaSchema}.field SET SCHEMA public`.execute(db);
      await sql`DROP SCHEMA ${metaSchema}`.execute(db);
    }
  };

  const createContext = (tableName: string, field: Field): SchemaRuleContext => ({
    db,
    metaDb: db,
    introspector,
    schema: TEST_SCHEMA,
    tableName,
    tableId: tableName,
    field,
  });

  const applyStatements = async (
    statements: ReadonlyArray<TableSchemaStatementBuilder>,
    options?: { enforceRelationAccess?: boolean }
  ) => {
    await executeTableSchemaStatements(db, statements, {
      dataDb: db,
      metaDb: db,
      enforceRelationAccess: options?.enforceRelationAccess ?? true,
    });
  };

  const createTableAggregate = (tableName: string, field: Field): Table => {
    const tableIdResult = TableId.create(createValidTableId(`table_${tableName}`));
    if (tableIdResult.isErr()) {
      throw new Error(tableIdResult.error.message);
    }

    const baseIdResult = BaseId.create(`base_${tableName}`);
    if (baseIdResult.isErr()) {
      throw new Error(baseIdResult.error.message);
    }

    const tableNameResult = TableName.create(tableName);
    if (tableNameResult.isErr()) {
      throw new Error(tableNameResult.error.message);
    }

    const dbTableNameResult = DbTableName.rehydrate(`${TEST_SCHEMA}.${tableName}`);
    if (dbTableNameResult.isErr()) {
      throw new Error(dbTableNameResult.error.message);
    }

    const tableResult = Table.rehydrate({
      id: tableIdResult.value,
      baseId: baseIdResult.value,
      name: tableNameResult.value,
      fields: [field],
      views: [],
      primaryFieldId: field.id(),
      dbTableName: dbTableNameResult.value,
    });

    if (tableResult.isErr()) {
      throw new Error(tableResult.error.message);
    }

    return tableResult.value;
  };

  const createTableAggregateWithId = (
    tableId: string,
    tableName: string,
    fields: ReadonlyArray<Field>,
    primaryFieldId = fields[0]?.id()
  ): Table => {
    const tableIdResult = TableId.create(tableId);
    if (tableIdResult.isErr()) {
      throw new Error(tableIdResult.error.message);
    }

    const baseIdSeed = sanitizeIdSeed(tableName).padEnd(16, '0').slice(0, 16);
    const baseIdResult = BaseId.create(`bse${baseIdSeed}`);
    if (baseIdResult.isErr()) {
      throw new Error(baseIdResult.error.message);
    }

    const tableNameResult = TableName.create(tableName);
    if (tableNameResult.isErr()) {
      throw new Error(tableNameResult.error.message);
    }

    const dbTableNameResult = DbTableName.rehydrate(`${TEST_SCHEMA}.${tableName}`);
    if (dbTableNameResult.isErr()) {
      throw new Error(dbTableNameResult.error.message);
    }

    if (!primaryFieldId) {
      throw new Error('primaryFieldId is required');
    }

    const tableResult = Table.rehydrate({
      id: tableIdResult.value,
      baseId: baseIdResult.value,
      name: tableNameResult.value,
      fields,
      views: [],
      primaryFieldId,
      dbTableName: dbTableNameResult.value,
    });

    if (tableResult.isErr()) {
      throw new Error(tableResult.error.message);
    }

    return tableResult.value;
  };

  const createComputedBackfillService = (foreignTables: ReadonlyArray<Table>) =>
    new ComputedFieldBackfillService(
      {
        find: async () => ok(foreignTables),
        findOne: async () => ok(foreignTables[0]),
      } as never,
      {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      } as never,
      { hash: () => 'hash' } as never,
      db,
      { enqueueFieldBackfill: async () => ok({ taskId: 'task' }) } as never,
      {} as never,
      { mode: 'sync', hybridThreshold: 5000 },
      new Pg16TypeValidationStrategy()
    );

  const collectFinalResults = async (
    generator: AsyncGenerator<SchemaCheckResult, void, unknown>
  ): Promise<SchemaCheckResult[]> => {
    const results: SchemaCheckResult[] = [];
    for await (const result of generator) {
      if (result.status === 'running' || result.status === 'pending') {
        continue;
      }
      results.push(result);
    }
    return results;
  };

  const collectFinalRepairResults = async (
    generator: AsyncGenerator<SchemaRepairResult, void, unknown>
  ): Promise<SchemaRepairResult[]> => {
    const results: SchemaRepairResult[] = [];
    for await (const result of generator) {
      if (result.status === 'running' || result.status === 'pending') {
        continue;
      }
      results.push(result);
    }
    return results;
  };

  const constraintExists = async (tableName: string, constraintName: string): Promise<boolean> => {
    const result = await sql<{ cnt: string }>`
      SELECT count(*)::text AS cnt
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = ${TEST_SCHEMA}
        AND t.relname = ${tableName}
        AND c.conname = ${constraintName}
    `.execute(db);
    return result.rows[0]?.cnt === '1';
  };

  const tableExists = async (tableName: string): Promise<boolean> => {
    const result = await sql<{ cnt: string }>`
      SELECT count(*)::text AS cnt
      FROM information_schema.tables
      WHERE table_schema = ${TEST_SCHEMA}
        AND table_name = ${tableName}
    `.execute(db);
    return result.rows[0]?.cnt === '1';
  };

  describe('ColumnExistsRule', () => {
    const TABLE_NAME = 'test_column_rule';

    it('should return invalid when column does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('col001', 'Name', 'name_col');
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      const rule = new ColumnExistsRule(field);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.length).toBeGreaterThan(0);
    });

    it('should create column with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('col002', 'Name', 'name_col');
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      const rule = new ColumnExistsRule(field);
      const ctx = createContext(TABLE_NAME, field);

      // Before up: should be invalid
      const beforeResult = await rule.isValid(ctx);
      expect(beforeResult._unsafeUnwrap().valid).toBe(false);

      // Execute up
      const upResult = rule.up(ctx);
      expect(upResult.isOk()).toBe(true);
      for (const stmt of upResult._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      // After up: should be valid
      const afterResult = await rule.isValid(ctx);
      expect(afterResult._unsafeUnwrap().valid).toBe(true);
    });

    it('should drop column with down() and validate it no longer exists', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('col003', 'Name', 'name_col');
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      const rule = new ColumnExistsRule(field);
      const ctx = createContext(TABLE_NAME, field);

      // Before down: should be valid
      const beforeResult = await rule.isValid(ctx);
      expect(beforeResult._unsafeUnwrap().valid).toBe(true);

      // Execute down
      const downResult = rule.down(ctx);
      expect(downResult.isOk()).toBe(true);
      for (const stmt of downResult._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      // After down: should be invalid
      const afterResult = await rule.isValid(ctx);
      expect(afterResult._unsafeUnwrap().valid).toBe(false);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('col004', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();
      const rule = new ColumnExistsRule(field);
      const ctx = createContext(TABLE_NAME, field);

      // Initial state: invalid
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      // up
      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      // down
      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it.each([
      {
        label: 'lookup',
        factory: () => createLookupField('lookup001', 'ParentName', 'parent_name'),
      },
      {
        label: 'conditionalLookup',
        factory: () =>
          createConditionalLookupField('clookup001', 'FilteredParentName', 'parent_name'),
      },
    ])('creates $label column as jsonb', async ({ factory }) => {
      await createTestTable(TABLE_NAME);

      const fieldResult = factory();
      if (fieldResult.isErr()) {
        throw new Error(`Failed to create field: ${fieldResult.error.message}`);
      }
      const field = fieldResult._unsafeUnwrap();

      const rule = new ColumnExistsRule(field);
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const columnResult = await introspector.getColumn(TEST_SCHEMA, TABLE_NAME, 'parent_name');
      expect(columnResult.isOk()).toBe(true);
      expect(columnResult._unsafeUnwrap()?.dataType).toBe('jsonb');
    });
  });

  describe('ColumnUniqueConstraintRule', () => {
    const TABLE_NAME = 'test_unique_constraint_rule';

    it('should return invalid when unique index does not exist', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uniq001', 'Email', 'email_col', { unique: true });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create unique index with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uniq002', 'Email', 'email_col', { unique: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      // Before up: should be invalid
      const beforeResult = await rule.isValid(ctx);
      expect(beforeResult._unsafeUnwrap().valid).toBe(false);

      // Execute up
      const upResult = rule.up(ctx);
      expect(upResult.isOk()).toBe(true);
      for (const stmt of upResult._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      // After up: should be valid
      const afterResult = await rule.isValid(ctx);
      expect(afterResult._unsafeUnwrap().valid).toBe(true);
    });

    it('should require manual repair when existing values violate uniqueness', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "email_col")
        VALUES ('rec001', 'duplicate'), ('rec002', 'duplicate'), ('rec003', 'unique')
      `.execute(db);

      const fieldResult = createRealField('uniqdupe', 'Email', 'email_col', { unique: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('column_unique_duplicate_values');
      expect(repairHint?.available).toBe(true);
      expect(repairHint?.mode).toBe('manual');
      expect(repairHint?.manualRepairSchema?.properties.resolution).toBeDefined();
    });

    it('should manually rewrite duplicate text values and create unique index', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "email_col")
        VALUES ('rec001', 'duplicate'), ('rec002', 'duplicate'), ('rec003', 'unique')
      `.execute(db);

      const fieldResult = createRealField('uniqdupefix', 'Email', 'email_col', { unique: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      const repairResult = await rule.manualRepair(ctx, {
        resolution: 'append_record_id_to_duplicates',
      });

      expect(repairResult.isOk()).toBe(true);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      const duplicateResult = await sql<{ duplicates: number }>`
        SELECT COUNT(*)::int AS duplicates
        FROM (
          SELECT "email_col"
          FROM ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)}
          WHERE "email_col" IS NOT NULL
          GROUP BY "email_col"
          HAVING COUNT(*) > 1
        ) duplicated
      `.execute(db);
      expect(duplicateResult.rows[0]?.duplicates).toBe(0);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uniq003', 'Email', 'email_col', { unique: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('down should remove a constraint-backed unique created by constraint updates', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uniq004', 'Email', 'email_col', { unique: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new ColumnUniqueConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      await db.executeQuery(
        sql`ALTER TABLE ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ADD CONSTRAINT ${sql.ref(
          `${TABLE_NAME}_email_col_unique`
        )} UNIQUE (${sql.ref('email_col')})`.compile(db)
      );

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('NotNullConstraintRule', () => {
    const TABLE_NAME = 'test_not_null_rule';

    it('should detect missing NOT NULL constraint', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('nn001', 'Name', 'name_col', { notNull: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new NotNullConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('NOT NULL'))).toBe(true);
    });

    it('should return valid when NOT NULL constraint exists', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT NOT NULL']);

      const fieldResult = createRealField('nn002', 'Name', 'name_col', { notNull: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new NotNullConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(true);
    });

    it('should not advertise automatic repair when existing NULL values block NOT NULL', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "name_col")
        VALUES ('rec001', NULL), ('rec002', 'ready')
      `.execute(db);

      const fieldResult = createRealField('nnnulls', 'Name', 'name_col', { notNull: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new NotNullConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('not_null_existing_nulls');
      expect(repairHint).toMatchObject({
        available: false,
        mode: 'auto',
      });
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME, ["name_col TEXT DEFAULT ''"]);

      const fieldResult = createRealField('nn003', 'Name', 'name_col', { notNull: true });
      const field = fieldResult._unsafeUnwrap();

      const columnRule = new ColumnExistsRule(field);
      const rule = new NotNullConstraintRule(field, columnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should backfill FK values from the persisted link JSON column', async () => {
      await createTestTable(TABLE_NAME, ['link_value JSONB']);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${TABLE_NAME} (__id, link_value)
          VALUES
            ('rec_alpha', '{"id":"rec_target_a","title":"Target A"}'::jsonb),
            ('rec_beta', '{"id":"rec_target_b","title":"Target B"}'::jsonb),
            ('rec_empty', NULL)
        `
        )
        .execute(db);

      const fieldResult = createRealField('fkc004', 'Link', 'link_value');
      const field = fieldResult._unsafeUnwrap();

      const rule = FkColumnRule.forField(field, '__fk_link', 'target_table');
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const rows = await sql<{ record_id: string; fk: string | null }>`
        SELECT __id AS record_id, "__fk_link" AS fk
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(TABLE_NAME)}
        ORDER BY __id
      `.execute(db);

      expect(rows.rows).toEqual([
        { record_id: 'rec_alpha', fk: 'rec_target_a' },
        { record_id: 'rec_beta', fk: 'rec_target_b' },
        { record_id: 'rec_empty', fk: null },
      ]);
    });
  });

  describe('FkColumnRule', () => {
    const TABLE_NAME = 'test_fk_column_rule';

    it('should return invalid when FK column does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fkc001', 'Link', 'fk_link');
      const field = fieldResult._unsafeUnwrap();

      const rule = FkColumnRule.forField(field, 'fk_link', 'target_table');
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create FK column with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fkc002', 'Link', 'fk_link');
      const field = fieldResult._unsafeUnwrap();

      const rule = FkColumnRule.forField(field, 'fk_link', 'target_table');
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fkc003', 'Link', 'fk_link');
      const field = fieldResult._unsafeUnwrap();

      const rule = FkColumnRule.forField(field, 'fk_link', 'target_table');
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('IndexRule', () => {
    const TABLE_NAME = 'test_index_rule';

    it('should return invalid when index does not exist', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('idx001', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create index with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('idx002', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should return invalid when an existing FK index is unique', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);
      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${TABLE_NAME}
           ADD CONSTRAINT index_name_col UNIQUE (name_col)`
        )
        .execute(db);

      const fieldResult = createRealField('idx004', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap()).toMatchObject({
        valid: false,
        missing: ['non-unique index index_name_col'],
        extra: ['unique constraint or index index_name_col'],
      });
    });

    it('should replace a stale unique FK constraint with a non-unique index', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);
      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${TABLE_NAME}
           ADD CONSTRAINT index_name_col UNIQUE (name_col)`
        )
        .execute(db);

      const fieldResult = createRealField('idx005', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
      await expect(constraintExists(TABLE_NAME, 'index_name_col')).resolves.toBe(true);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const index = (await introspector.getIndex(TEST_SCHEMA, 'index_name_col'))._unsafeUnwrap();
      expect(index).toMatchObject({ isUnique: false, columnNames: ['name_col'] });
      await expect(constraintExists(TABLE_NAME, 'index_name_col')).resolves.toBe(false);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('idx003', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('down() drops the unique constraint a link changed from one-to-one kept from v1', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);
      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${TABLE_NAME}
           ADD CONSTRAINT index_name_col UNIQUE (name_col)`
        )
        .execute(db);

      const field = createRealField('idx006', 'Name', 'name_col')._unsafeUnwrap();
      const fkColumnRule = FkColumnRule.forField(field, 'name_col', 'other_table');
      const rule = IndexRule.forFkColumn(field, 'name_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      await expect(constraintExists(TABLE_NAME, 'index_name_col')).resolves.toBe(false);
      expect((await rule.isValid(ctx))._unsafeUnwrap()).toEqual({
        valid: false,
        missing: ['index index_name_col'],
      });
    });
  });

  describe('ConditionalMatchIndexRule', () => {
    const HOST_TABLE = 'cond_match_host';
    const FOREIGN_TABLE = 'cond_match_foreign';

    const seedMatchFieldMeta = async (params: {
      fieldId: string;
      foreignTableId: string;
      dbFieldName?: string;
      dbFieldType?: string;
      isComputed?: boolean;
    }) => {
      await sql`DELETE FROM field WHERE id = ${params.fieldId}`.execute(db);
      await sql`INSERT INTO field (id, name, type, db_field_name, db_field_type, is_computed)
        VALUES (${params.fieldId}, 'Match', 'number', ${params.dbFieldName ?? 'wooid'},
                ${params.dbFieldType ?? 'REAL'}, ${params.isComputed ?? null})`.execute(db);
      await sql`INSERT INTO table_meta (id, db_table_name)
        VALUES (${params.foreignTableId}, ${`${TEST_SCHEMA}.${FOREIGN_TABLE}`})
        ON CONFLICT (id) DO NOTHING`.execute(db);
    };

    it('creates the foreign match column index resolved from metadata', async () => {
      await createTestTable(FOREIGN_TABLE, ['wooid DOUBLE PRECISION']);
      const matchFieldId = createValidFieldId('condmatch1');
      const foreignTableId = createValidTableId('condforeign1');
      await seedMatchFieldMeta({ fieldId: matchFieldId, foreignTableId });

      const field = createConditionalLookupField(
        'condm1',
        'CondLookup',
        'cond_lookup_col'
      )._unsafeUnwrap();
      const rule = ConditionalMatchIndexRule.forMatchColumn(field, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      await applyStatements(rule.up(ctx)._unsafeUnwrap());

      const index = (
        await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
      )._unsafeUnwrap();
      expect(index).toMatchObject({ isUnique: false, columnNames: ['wooid'] });
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('creates the match column index when the metadata tables are not in public', async () => {
      await createTestTable(FOREIGN_TABLE, ['wooid DOUBLE PRECISION']);
      const matchFieldId = createValidFieldId('condmatchnopub');
      const foreignTableId = createValidTableId('condforeignnopub');
      await seedMatchFieldMeta({ fieldId: matchFieldId, foreignTableId });

      const field = createConditionalLookupField(
        'condmnp',
        'CondLookup',
        'cond_lookup_col'
      )._unsafeUnwrap();
      const rule = ConditionalMatchIndexRule.forMatchColumn(field, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, field);

      await withMetadataOutsidePublic(async () => {
        await applyStatements(rule.up(ctx)._unsafeUnwrap());

        const index = (
          await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
        )._unsafeUnwrap();
        expect(index).toMatchObject({ isUnique: false, columnNames: ['wooid'] });
        expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
      });
    });

    it('applies match-index statements without reading table_meta or field on the data plane', async () => {
      await createTestTable(FOREIGN_TABLE, ['wooid DOUBLE PRECISION']);
      const matchFieldId = createValidFieldId('condmatchbyodb');
      const foreignTableId = createValidTableId('condforeignbyodb');
      await seedMatchFieldMeta({ fieldId: matchFieldId, foreignTableId });

      const field = createConditionalLookupField(
        'condmbyodb',
        'CondLookup',
        'cond_lookup_col'
      )._unsafeUnwrap();
      const rule = ConditionalMatchIndexRule.forMatchColumn(field, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, field);
      const statements = rule.up(ctx)._unsafeUnwrap();

      for (const stmt of statements) {
        const compiledSql = stmt.compile(db).sql;
        expect(compiledSql).not.toMatch(/\btable_meta\b/i);
        expect(compiledSql).not.toMatch(/\bfrom\s+(?:public\.)?field\b/i);
      }

      await applyStatements(statements);
      const index = (
        await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
      )._unsafeUnwrap();
      expect(index).toMatchObject({ isUnique: false, columnNames: ['wooid'] });
    });

    it('skips non-scalar match columns instead of indexing them', async () => {
      await createTestTable(FOREIGN_TABLE, ['tags JSONB']);
      const matchFieldId = createValidFieldId('condmatch2');
      const foreignTableId = createValidTableId('condforeign2');
      await seedMatchFieldMeta({
        fieldId: matchFieldId,
        foreignTableId,
        dbFieldName: 'tags',
        dbFieldType: 'JSON',
      });

      const field = createConditionalLookupField(
        'condm2',
        'CondLookup',
        'cond_lookup_col'
      )._unsafeUnwrap();
      const rule = ConditionalMatchIndexRule.forMatchColumn(field, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      await applyStatements(rule.up(ctx)._unsafeUnwrap());

      const index = (
        await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
      )._unsafeUnwrap();
      expect(index).toBeNull();
    });

    it('skips computed match fields where metadata types can drift', async () => {
      await createTestTable(FOREIGN_TABLE, ['wooid DOUBLE PRECISION']);
      const matchFieldId = createValidFieldId('condmatch3');
      const foreignTableId = createValidTableId('condforeign3');
      await seedMatchFieldMeta({ fieldId: matchFieldId, foreignTableId, isComputed: true });

      const field = createConditionalLookupField(
        'condm3',
        'CondLookup',
        'cond_lookup_col'
      )._unsafeUnwrap();
      const rule = ConditionalMatchIndexRule.forMatchColumn(field, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      await applyStatements(rule.up(ctx)._unsafeUnwrap());

      const index = (
        await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
      )._unsafeUnwrap();
      expect(index).toBeNull();
    });

    it('shares one index between conditional fields matching the same column and keeps it on down()', async () => {
      await createTestTable(FOREIGN_TABLE, ['wooid DOUBLE PRECISION']);
      const matchFieldId = createValidFieldId('condmatch4');
      const foreignTableId = createValidTableId('condforeign4');
      await seedMatchFieldMeta({ fieldId: matchFieldId, foreignTableId });

      const fieldA = createConditionalLookupField(
        'condm4a',
        'CondLookupA',
        'cond_lookup_a'
      )._unsafeUnwrap();
      const fieldB = createConditionalLookupField(
        'condm4b',
        'CondLookupB',
        'cond_lookup_b'
      )._unsafeUnwrap();
      const ruleA = ConditionalMatchIndexRule.forMatchColumn(fieldA, matchFieldId, foreignTableId);
      const ruleB = ConditionalMatchIndexRule.forMatchColumn(fieldB, matchFieldId, foreignTableId);
      const ctx = createContext(HOST_TABLE, fieldA);

      for (const rule of [ruleA, ruleB]) {
        await applyStatements(rule.up(ctx)._unsafeUnwrap());
      }

      expect(ruleA.id).not.toBe(ruleB.id);
      expect((await ruleA.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
      expect((await ruleB.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of ruleA.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      const index = (
        await introspector.getIndex(TEST_SCHEMA, `index_cond_${matchFieldId}`)
      )._unsafeUnwrap();
      expect(index).not.toBeNull();
    });

    it('is emitted by the schema rules factory only for field-reference filters', async () => {
      const foreignTableId = createValidTableId('condforeign5');
      const matchFieldId = createValidFieldId('condmatch5');
      const hostFieldId = createValidFieldId('condhost5');

      const fieldWithRef = createConditionalLookupFieldWithFieldRefFilter(
        'condm5a',
        'CondLookupRef',
        'cond_lookup_ref',
        { foreignTableId, matchFieldId, hostFieldId }
      )._unsafeUnwrap();
      const fieldWithLiteral = createConditionalLookupField(
        'condm5b',
        'CondLookupLit',
        'cond_lookup_lit'
      )._unsafeUnwrap();

      const factoryCtx = { schema: TEST_SCHEMA, tableName: HOST_TABLE, tableId: HOST_TABLE };
      const refRules = createFieldSchemaRules(fieldWithRef, factoryCtx)._unsafeUnwrap();
      const literalRules = createFieldSchemaRules(fieldWithLiteral, factoryCtx)._unsafeUnwrap();

      expect(
        refRules.some(
          (rule) => rule.id === `cond_match_index:${fieldWithRef.id().toString()}:${matchFieldId}`
        )
      ).toBe(true);
      expect(literalRules.some((rule) => rule.id.startsWith('cond_match_index:'))).toBe(false);
    });
  });

  describe('UniqueIndexRule', () => {
    const TABLE_NAME = 'test_unique_index_rule';

    it('should return invalid when unique index does not exist', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uidx001', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should return invalid when index exists but is not unique', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql
        .raw(`CREATE INDEX index_email_col ON ${TEST_SCHEMA}.${TABLE_NAME}(email_col)`)
        .execute(db);

      const fieldResult = createRealField('uidx002', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('not unique'))).toBe(true);
    });

    it('should create unique index with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uidx003', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should replace an existing non-unique index with a unique index in up()', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql
        .raw(`CREATE INDEX index_email_col ON ${TEST_SCHEMA}.${TABLE_NAME}(email_col)`)
        .execute(db);

      const fieldResult = createRealField('uidx004', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should require manual repair when duplicate values exist behind a non-unique index', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "email_col")
        VALUES ('rec001', 'target'), ('rec002', 'target'), ('rec003', 'other')
      `.execute(db);
      await sql
        .raw(`CREATE INDEX index_email_col ON ${TEST_SCHEMA}.${TABLE_NAME}(email_col)`)
        .execute(db);

      const fieldResult = createRealField('uidx005', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('unique_index_duplicate_values');
      expect(repairHint?.mode).toBe('manual');
    });

    it('should require manual repair when duplicate values block a unique index', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "email_col")
        VALUES ('rec001', 'target'), ('rec002', 'target'), ('rec003', 'other')
      `.execute(db);

      const fieldResult = createRealField('uidxdupe', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('unique_index_duplicate_values');
      expect(repairHint?.available).toBe(true);
      expect(repairHint?.mode).toBe('manual');
      expect(repairHint?.manualRepairSchema?.properties.resolution).toBeDefined();
    });

    it('should manually clear duplicate values and create a unique index', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql`
        INSERT INTO ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)} ("__id", "email_col")
        VALUES ('rec001', 'target'), ('rec002', 'target'), ('rec003', 'other')
      `.execute(db);

      const fieldResult = createRealField('uidxdupefix', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      const repairResult = await rule.manualRepair(ctx, {
        resolution: 'clear_duplicate_values',
      });

      expect(repairResult.isOk()).toBe(true);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      const duplicateResult = await sql<{ duplicates: number }>`
        SELECT COUNT(*)::int AS duplicates
        FROM (
          SELECT "email_col"
          FROM ${sql.ref(TEST_SCHEMA)}.${sql.ref(TABLE_NAME)}
          WHERE "email_col" IS NOT NULL
          GROUP BY "email_col"
          HAVING COUNT(*) > 1
        ) duplicated
      `.execute(db);
      expect(duplicateResult.rows[0]?.duplicates).toBe(0);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);

      const fieldResult = createRealField('uidx004', 'Email', 'email_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('down() drops the unique constraint v1 created in place of the index', async () => {
      await createTestTable(TABLE_NAME, ['email_col TEXT']);
      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${TABLE_NAME} ADD CONSTRAINT index_email_col UNIQUE (email_col)`
        )
        .execute(db);

      const field = createRealField('uidx006', 'Email', 'email_col')._unsafeUnwrap();
      const fkColumnRule = FkColumnRule.forField(field, 'email_col', 'other_table');
      const rule = UniqueIndexRule.forFkColumn(field, 'email_col', fkColumnRule);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
      const constraints = await sql<{ count: number }>`
        SELECT COUNT(*)::int AS count
        FROM pg_constraint
        WHERE conrelid = ${`${TEST_SCHEMA}.${TABLE_NAME}`}::regclass
          AND conname = 'index_email_col'
      `.execute(db);
      expect(constraints.rows[0]?.count).toBe(0);
    });
  });

  describe('ForeignKeyRule', () => {
    const SOURCE_TABLE = 'test_fk_source';
    const TARGET_TABLE = 'test_fk_target';

    it('should return invalid when FK constraint does not exist', async () => {
      await createTestTable(TARGET_TABLE);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);

      const fieldResult = createRealField('fk001', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', TARGET_TABLE);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        fkColumnRule,
        TARGET_TABLE
      );
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create FK constraint with up() and validate it exists', async () => {
      await createTestTable(TARGET_TABLE);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);

      const fieldResult = createRealField('fk002', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', TARGET_TABLE);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        fkColumnRule,
        TARGET_TABLE
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should create FK constraint against resolved physical table name', async () => {
      const targetTableMetaId = createValidTableId('logical_target');
      const targetPhysicalTableName = 'students_custom';

      await createTestTable(targetPhysicalTableName);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);
      await sql`
        INSERT INTO table_meta (id, db_table_name, deleted_time)
        VALUES (${targetTableMetaId}, ${`${TEST_SCHEMA}.${targetPhysicalTableName}`}, NULL)
      `.execute(db);

      const fieldResult = createRealField('fkmeta01', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', targetTableMetaId);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: targetPhysicalTableName },
        fkColumnRule,
        'Students',
        'CASCADE',
        undefined,
        targetTableMetaId
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      await applyStatements(rule.up(ctx)._unsafeUnwrap());

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('resolves the FK target through table_meta when the metadata tables are not in public', async () => {
      const targetTableMetaId = createValidTableId('logical_nonpublic');
      const targetPhysicalTableName = 'students_nonpublic';

      await createTestTable(targetPhysicalTableName);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);
      await sql`
        INSERT INTO table_meta (id, db_table_name, deleted_time)
        VALUES (${targetTableMetaId}, ${`${TEST_SCHEMA}.${targetPhysicalTableName}`}, NULL)
      `.execute(db);

      const field = createRealField('fkmetanopub', 'Link', 'fk_col')._unsafeUnwrap();
      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', targetTableMetaId);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: targetTableMetaId },
        fkColumnRule,
        'Students',
        'CASCADE',
        undefined,
        targetTableMetaId
      );
      const ctx = createContext(SOURCE_TABLE, field);

      await withMetadataOutsidePublic(async () => {
        await applyStatements(rule.up(ctx)._unsafeUnwrap());

        expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
      });
    });

    it('applies meta-resolved FK statements without reading table_meta on the data plane', async () => {
      const targetTableMetaId = createValidTableId('logical_byodb_target');
      const targetPhysicalTableName = 'students_byodb';

      await createTestTable(targetPhysicalTableName);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);
      await sql`
        INSERT INTO table_meta (id, db_table_name, deleted_time)
        VALUES (${targetTableMetaId}, ${`${TEST_SCHEMA}.${targetPhysicalTableName}`}, NULL)
      `.execute(db);

      const fieldResult = createRealField('fkmetabydb', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();
      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', targetTableMetaId);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: targetTableMetaId },
        fkColumnRule,
        'Students',
        'CASCADE',
        undefined,
        targetTableMetaId
      );
      const ctx = createContext(SOURCE_TABLE, field);
      const statements = rule.up(ctx)._unsafeUnwrap();

      for (const stmt of statements) {
        expect(stmt.compile(db).sql).not.toMatch(/\btable_meta\b/i);
      }

      await applyStatements(statements);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should repair FK constraint when logical target table resolves to a physical table', async () => {
      const targetTableMetaId = createValidTableId('logical_fk_target');
      const targetPhysicalTableName = 'students_physical';

      await createTestTable(targetPhysicalTableName);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);
      await sql`
        INSERT INTO table_meta (id, db_table_name, deleted_time)
        VALUES (${targetTableMetaId}, ${`${TEST_SCHEMA}.${targetPhysicalTableName}`}, NULL)
      `.execute(db);

      const fieldResult = createRealField('fkmeta02', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', targetTableMetaId);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: targetTableMetaId },
        fkColumnRule,
        'Students',
        'CASCADE',
        undefined,
        targetTableMetaId
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      await applyStatements(rule.up(ctx)._unsafeUnwrap());

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TARGET_TABLE);
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);

      const fieldResult = createRealField('fk003', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', TARGET_TABLE);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        fkColumnRule,
        TARGET_TABLE
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should mark repair as unavailable when the target table is missing', async () => {
      await createTestTable(SOURCE_TABLE, ['fk_col TEXT']);

      const fieldResult = createRealField('fk004', 'Link', 'fk_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'fk_col', TARGET_TABLE);
      const rule = ForeignKeyRule.forField(
        field,
        'fk_col',
        { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        fkColumnRule,
        TARGET_TABLE
      );
      const ctx = createContext(SOURCE_TABLE, field);

      const validation = await rule.isValid(ctx);
      expect(validation.isOk()).toBe(true);
      expect(
        validation
          ._unsafeUnwrap()
          .missingItems?.some((item) => item.code === 'foreign_key_target_table_missing')
      ).toBe(true);

      const repairHint = rule.getRepairHint(ctx, validation._unsafeUnwrap());
      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toEqual({
        available: false,
        mode: 'auto',
        reason: {
          key: 'table:table.integrity.v2.repairMeta.reason.foreignKeyTargetTableMissing',
          values: {
            fieldName: 'Link',
            targetTableName: TARGET_TABLE,
          },
          fallback:
            'Automatic repair is unavailable because the linked table for "Link" is missing.',
        },
        description: {
          key: 'table:table.integrity.v2.repairMeta.description.foreignKeyTargetTableMissing',
          values: {
            fieldName: 'Link',
            targetTableName: TARGET_TABLE,
            targetPhysicalTableName: TARGET_TABLE,
          },
          fallback: `Check whether the linked table "${TARGET_TABLE}" was deleted or renamed. Recreate the table, or update/remove the link field configuration for "Link", then run the check again.`,
        },
      });
    });
  });

  describe('OrderColumnRule', () => {
    const TABLE_NAME = 'test_order_column_rule';

    it('should return invalid when order column does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ord001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'link_col', 'target_table');
      const rule = OrderColumnRule.forField(
        field,
        'order_fld001',
        { schema: TEST_SCHEMA, tableName: TABLE_NAME },
        fkColumnRule
      );
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create order column with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ord002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'link_col', 'target_table');
      const rule = OrderColumnRule.forField(
        field,
        'order_fld002',
        { schema: TEST_SCHEMA, tableName: TABLE_NAME },
        fkColumnRule
      );
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ord003', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const fkColumnRule = FkColumnRule.forField(field, 'link_col', 'target_table');
      const rule = OrderColumnRule.forField(
        field,
        'order_fld003',
        { schema: TEST_SCHEMA, tableName: TABLE_NAME },
        fkColumnRule
      );
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('LinkValueColumnRule', () => {
    const TABLE_NAME = 'test_link_value_column_rule';

    it('should return invalid when link value column does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('lvc001', 'Link', 'link_value_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = LinkValueColumnRule.forField(field, 'oneWay');
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create link value column with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('lvc002', 'Link', 'link_value_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = LinkValueColumnRule.forField(field, 'oneWay');
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('lvc003', 'Link', 'link_value_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = LinkValueColumnRule.forField(field, 'oneWay');
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('GeneratedColumnRule', () => {
    const TABLE_NAME = 'test_generated_column_rule';

    it('should return invalid when generated column does not exist', async () => {
      await createTestTable(TABLE_NAME, ['__created_time TIMESTAMPTZ DEFAULT NOW()']);

      const fieldResult = createRealField('gen001', 'CreatedTime', 'created_time_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = GeneratedColumnRule.forCreatedTime(field);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('should create generated column with up() and validate it exists', async () => {
      await createTestTable(TABLE_NAME, ['__created_time TIMESTAMPTZ DEFAULT NOW()']);

      const fieldResult = createRealField('gen002', 'CreatedTime', 'created_time_col');
      const field = fieldResult._unsafeUnwrap();

      // Insert a field record for the GeneratedColumnRule (it updates field meta)
      await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'CreatedTime', '{}') ON CONFLICT (id) DO NOTHING`.execute(
        db
      );

      const rule = GeneratedColumnRule.forCreatedTime(field);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME, ['__created_time TIMESTAMPTZ DEFAULT NOW()']);

      const fieldResult = createRealField('gen003', 'CreatedTime', 'created_time_col');
      const field = fieldResult._unsafeUnwrap();

      await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'CreatedTime', '{}') ON CONFLICT (id) DO NOTHING`.execute(
        db
      );

      const rule = GeneratedColumnRule.forCreatedTime(field);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('GeneratedColumnMetaRule', () => {
    const TABLE_NAME = 'test_generated_column_meta_rule';

    it('should return invalid when field meta expects a stored column but db column is generated', async () => {
      await createTestTable(TABLE_NAME, [
        '__created_time TIMESTAMPTZ DEFAULT NOW()',
        'created_time_col TIMESTAMPTZ GENERATED ALWAYS AS (__created_time) STORED',
      ]);

      const field = createCreatedTimeFieldWithGeneratedMeta(
        'genm001',
        'CreatedTime',
        'created_time_col',
        false
      )._unsafeUnwrap();

      const generatedRule = GeneratedColumnRule.forCreatedTime(field);
      const rule = new GeneratedColumnMetaRule(field, generatedRule, new ColumnExistsRule(field));
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().extra?.[0]).toContain('persistedAsGeneratedColumn is false');
    });

    it('up then down should switch between stored and generated column states', async () => {
      await createTestTable(TABLE_NAME, [
        '__created_time TIMESTAMPTZ DEFAULT NOW()',
        'created_time_col TIMESTAMPTZ GENERATED ALWAYS AS (__created_time) STORED',
      ]);

      const field = createCreatedTimeFieldWithGeneratedMeta(
        'genm002',
        'CreatedTime',
        'created_time_col',
        false
      )._unsafeUnwrap();

      const generatedRule = GeneratedColumnRule.forCreatedTime(field);
      const rule = new GeneratedColumnMetaRule(field, generatedRule, new ColumnExistsRule(field));
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      const storedColumnResult = await introspector.getColumn(
        TEST_SCHEMA,
        TABLE_NAME,
        'created_time_col'
      );
      expect(storedColumnResult._unsafeUnwrap()?.isGenerated).toBe(false);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
      expect((await generatedRule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });
  });

  describe('JunctionTableExistsRule', () => {
    const SOURCE_TABLE = 'test_junction_source';
    const TARGET_TABLE = 'test_junction_target';
    const JUNCTION_TABLE = 'junction_test';

    const createJunctionConfig = (): JunctionTableConfig => ({
      junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
      selfKeyName: 'self_key',
      foreignKeyName: 'foreign_key',
      orderColumnName: 'order_col',
      sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
      foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
      withIndexes: true,
    });

    it('should return invalid when junction table does not exist', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      const fieldResult = createRealField('jct001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jct001', 'Link');
      const rule = new JunctionTableExistsRule(linkField, createJunctionConfig());
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('junction table'))).toBe(true);
    });

    it('should require manual repair when the junction table host schema is missing', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      const fieldResult = createRealField('jctmissing', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jctmissing', 'Link');
      const rule = new JunctionTableExistsRule(linkField, {
        ...createJunctionConfig(),
        junctionTable: { schema: 'missing_base_schema', tableName: JUNCTION_TABLE },
      });
      const ctx = createContext(SOURCE_TABLE, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('junction_table_host_schema_missing');
      expect(repairHint?.available).toBe(true);
      expect(repairHint?.mode).toBe('manual');
      expect(repairHint?.manualRepairSchema?.properties.resolution).toBeDefined();
    });

    it('should manually create missing host schema and rebuild the junction table', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      const fieldResult = createRealField('jctmissingmanual', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const missingSchema = 'missing_base_schema_manual';
      const linkField = createMockLinkField('jctmissingmanual', 'Link');
      const rule = new JunctionTableExistsRule(linkField, {
        ...createJunctionConfig(),
        junctionTable: { schema: missingSchema, tableName: JUNCTION_TABLE },
      });
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      const repairResult = await rule.manualRepair(ctx, {
        resolution: 'create_missing_host_schema',
      });

      expect(repairResult.isOk()).toBe(true);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      await sql`DROP SCHEMA IF EXISTS ${sql.id(missingSchema)} CASCADE`.execute(db);
    });

    it('should not auto repair a missing junction table when the foreign table is missing', async () => {
      await createTestTable(SOURCE_TABLE);

      const fieldResult = createRealField('jcttargetmissing', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const missingTargetTable = 'deleted_foreign_table';
      const linkField = createMockLinkField('jcttargetmissing', 'Link');
      const rule = new JunctionTableExistsRule(linkField, {
        ...createJunctionConfig(),
        foreignTable: { schema: TEST_SCHEMA, tableName: missingTargetTable },
        foreignTableMetaId: createValidTableId('missing_target_meta'),
      });
      const ctx = createContext(SOURCE_TABLE, field);

      const validation = (await rule.isValid(ctx))._unsafeUnwrap();
      const repairHint = rule.getRepairHint(ctx, validation)._unsafeUnwrap();

      expect(validation.valid).toBe(false);
      expect(validation.missingItems?.[0]?.code).toBe('junction_table_foreign_target_missing');
      expect(repairHint?.available).toBe(false);
    });

    it('should create junction table with up() and validate it exists', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      const fieldResult = createRealField('jct002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jct002', 'Link');
      const rule = new JunctionTableExistsRule(linkField, createJunctionConfig());
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      const fieldResult = createRealField('jct003', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jct003', 'Link');
      const rule = new JunctionTableExistsRule(linkField, createJunctionConfig());
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should allow junction table without order column when config omits it', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);

      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jct004', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jct004', 'Link');
      const config = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: true,
      } as unknown as JunctionTableConfig;

      const rule = new JunctionTableExistsRule(linkField, config);
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(true);
    });

    it('should backfill junction rows from the persisted link JSON column', async () => {
      await createTestTable(SOURCE_TABLE, ['link_value JSONB']);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${SOURCE_TABLE} (__id, link_value)
          VALUES
            (
              'rec_source_1',
              '[{"id":"rec_foreign_1","title":"Foreign 1"},{"id":"rec_foreign_2","title":"Foreign 2"}]'::jsonb
            ),
            (
              'rec_source_2',
              '[{"id":"rec_foreign_3","title":"Foreign 3"}]'::jsonb
            )
        `
        )
        .execute(db);

      const fieldResult = createRealField('jct005', 'Link', 'link_value');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jct005', 'Link', { dbFieldName: 'link_value' });
      const rule = new JunctionTableExistsRule(linkField, createJunctionConfig());
      const ctx = createContext(SOURCE_TABLE, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const rows = await sql<{
        self_key: string;
        foreign_key: string;
        order_col: number;
      }>`
        SELECT self_key, foreign_key, order_col
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(JUNCTION_TABLE)}
        ORDER BY self_key, order_col
      `.execute(db);

      expect(rows.rows).toEqual([
        { self_key: 'rec_source_1', foreign_key: 'rec_foreign_1', order_col: 1 },
        { self_key: 'rec_source_1', foreign_key: 'rec_foreign_2', order_col: 2 },
        { self_key: 'rec_source_2', foreign_key: 'rec_foreign_3', order_col: 1 },
      ]);
    });
  });

  describe('reciprocal junction repair', () => {
    const sourceTable = 'reciprocal_source';
    const targetTable = 'reciprocal_target';
    const sourceTableId = createValidTableId(sourceTable);
    const targetTableId = createValidTableId(targetTable);
    const sourceFieldSeed = 'reciprocalSource';
    const sourceFieldId = createValidFieldId(sourceFieldSeed);
    const mirrorFieldId = createValidFieldId('reciprocalMirror');
    const collisionFieldId = createValidFieldId('mirrorCollision');
    const junctionTable = 'reciprocal_junction';
    const missingHostSchema = 'reciprocal_missing_host';
    const sourceRows = [
      { self_id: 'source_1', foreign_id: 'target_1', order_value: 1 },
      { self_id: 'source_1', foreign_id: 'target_2', order_value: 2 },
    ];
    const unionRows = [
      ...sourceRows,
      { self_id: 'source_2', foreign_id: 'target_1', order_value: 1 },
    ];

    const setup = async (opts?: {
      hostSchema?: string;
      mirrorColumnType?: 'JSONB' | 'TEXT';
      mirrorOptions?: Record<string, unknown>;
      mirrorTableId?: string;
      sourceIsOneWay?: boolean;
      sharedMirrorColumn?: boolean;
    }) => {
      const hostSchema = opts?.hostSchema ?? TEST_SCHEMA;
      const fkHostTableName = `${hostSchema}.${junctionTable}`;
      const mirrorOwnerTable = opts?.mirrorTableId ? 'unrelated_mirror' : targetTable;
      await createTestTable(sourceTable, ['link_value JSONB']);
      await createTestTable(mirrorOwnerTable, [
        `mirror_value ${opts?.mirrorColumnType ?? 'JSONB'}`,
      ]);
      if (opts?.mirrorTableId) {
        await createTestTable(targetTable);
        await sql`
          INSERT INTO table_meta (id, db_table_name)
          VALUES (${opts.mirrorTableId}, ${`${TEST_SCHEMA}.${mirrorOwnerTable}`})
        `.execute(db);
      }
      await sql`
        INSERT INTO ${sql.id(TEST_SCHEMA, sourceTable)} (__id, link_value)
        VALUES ('source_1', '[{"id":"target_1"},{"id":"target_2"}]'), ('source_2', NULL)
      `.execute(db);
      await sql`
        INSERT INTO ${sql.id(TEST_SCHEMA, mirrorOwnerTable)} (__id, mirror_value)
        VALUES ('target_1', '{"id":"source_2"}'), ('target_2', '[{"id":"source_1"}]')
      `.execute(db);
      await sql`
        INSERT INTO table_meta (id, db_table_name)
        VALUES (${targetTableId}, ${`${TEST_SCHEMA}.${targetTable}`})
      `.execute(db);
      await sql`
        INSERT INTO field (id, type, table_id, db_field_name, options)
        VALUES (${mirrorFieldId}, 'link', ${opts?.mirrorTableId ?? targetTableId}, 'mirror_value',
          ${JSON.stringify({
            relationship: 'manyMany',
            symmetricFieldId: sourceFieldId,
            foreignTableId: sourceTableId,
            fkHostTableName,
            selfKeyName: 'foreign_id',
            foreignKeyName: 'self_id',
            ...opts?.mirrorOptions,
          })})
      `.execute(db);
      if (opts?.sharedMirrorColumn) {
        await sql`
          INSERT INTO field (id, type, table_id, db_field_name)
          VALUES (${collisionFieldId}, 'singleLineText', ${targetTableId}, 'mirror_value')
        `.execute(db);
      }

      const field = createRealLinkField({
        id: sourceFieldSeed,
        name: 'Link',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableId,
        fkHostTableName,
        selfKeyName: 'self_id',
        foreignKeyName: 'foreign_id',
        isOneWay: opts?.sourceIsOneWay,
        symmetricFieldId: mirrorFieldId,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const table = createTableAggregateWithId(sourceTableId, sourceTable, [field]);
      const ruleId = `junction_table:${sourceFieldId}`;
      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      return {
        repair: async (manualRepairValues?: { resolution: string }) =>
          (
            await collectFinalRepairResults(
              repairer.repairRule(table, sourceFieldId, ruleId, { manualRepairValues })
            )
          ).find((result) => result.ruleId === ruleId),
        readRows: async () =>
          (
            await sql`
              SELECT self_id, foreign_id, "__order" AS order_value
              FROM ${sql.id(hostSchema, junctionTable)}
              ORDER BY self_id, foreign_id
            `.execute(db)
          ).rows,
      };
    };

    afterEach(async () => {
      await sql`DELETE FROM field WHERE id IN (${mirrorFieldId}, ${collisionFieldId})`.execute(db);
      await sql`DROP SCHEMA IF EXISTS ${sql.id(missingHostSchema)} CASCADE`.execute(db);
    });

    it.each(['missing', 'incomplete'])('merges both payloads for a %s junction', async (status) => {
      const { repair, readRows } = await setup();
      if (status === 'incomplete') {
        await createExplicitTestTable(junctionTable, [
          '__id SERIAL PRIMARY KEY',
          'self_id TEXT',
          'foreign_id TEXT',
        ]);
      }

      expect(await repair()).toMatchObject({ status: 'success', outcome: 'repaired' });
      expect(await readRows()).toEqual(unionRows);

      await sql`
        UPDATE ${sql.id(TEST_SCHEMA, targetTable)}
        SET mirror_value = '[{"id":"source_1"},{"id":"source_2"}]'
        WHERE __id = 'target_2'
      `.execute(db);
      expect(await repair()).toMatchObject({ status: 'success', outcome: 'unchanged' });
      expect(await readRows()).toEqual(unionRows);
    });

    it('merges both payloads when manually creating the junction host schema', async () => {
      const { repair, readRows } = await setup({ hostSchema: missingHostSchema });

      expect(await repair({ resolution: 'create_missing_host_schema' })).toMatchObject({
        status: 'success',
        outcome: 'repaired',
      });
      expect(await readRows()).toEqual(unionRows);
    });

    it.each([
      {
        reason: 'a split host',
        options: { mirrorOptions: { fkHostTableName: `another_schema.${junctionTable}` } },
      },
      {
        reason: 'a different owning table',
        options: { mirrorTableId: createValidTableId('unrelated') },
      },
      {
        reason: 'a different target table',
        options: { mirrorOptions: { foreignTableId: createValidTableId('unrelated') } },
      },
      {
        reason: 'a nonreciprocal field',
        options: { mirrorOptions: { symmetricFieldId: createValidFieldId('unrelated') } },
      },
      {
        reason: 'unswapped keys',
        options: { mirrorOptions: { selfKeyName: 'self_id', foreignKeyName: 'foreign_id' } },
      },
      { reason: 'a one-way source', options: { sourceIsOneWay: true } },
      { reason: 'a one-way mirror', options: { mirrorOptions: { isOneWay: true } } },
      { reason: 'a shared mirror column', options: { sharedMirrorColumn: true } },
    ])('keeps the source backfill and skips mirror evidence with $reason', async ({ options }) => {
      const { repair, readRows } = await setup(options);

      expect(await repair()).toMatchObject({ status: 'success', outcome: 'repaired' });
      expect(await readRows()).toEqual(sourceRows);
    });

    it('rolls back automatic junction DDL and source rows when mirror backfill fails', async () => {
      const { repair } = await setup({ mirrorColumnType: 'TEXT' });
      await createExplicitTestTable(junctionTable, [
        '__id SERIAL PRIMARY KEY',
        'self_id TEXT',
        'foreign_id TEXT',
      ]);

      expect(await repair()).toMatchObject({
        status: 'error',
        message: expect.stringContaining('jsonb_typeof'),
      });
      const orderColumn = await introspector.columnExists(TEST_SCHEMA, junctionTable, '__order');
      expect(orderColumn._unsafeUnwrap()).toBe(false);
      const rows = await sql`
        SELECT self_id, foreign_id FROM ${sql.id(TEST_SCHEMA, junctionTable)}
      `.execute(db);
      expect(rows.rows).toEqual([]);
    });

    it('rolls back the manually created host schema when mirror backfill fails', async () => {
      const { repair } = await setup({ hostSchema: missingHostSchema, mirrorColumnType: 'TEXT' });

      expect(await repair({ resolution: 'create_missing_host_schema' })).toMatchObject({
        status: 'error',
        message: expect.stringContaining('jsonb_typeof'),
      });
      const schemas = await sql`
        SELECT schema_name FROM information_schema.schemata WHERE schema_name = ${missingHostSchema}
      `.execute(db);
      expect(schemas.rows).toEqual([]);
    });
  });

  describe('JunctionTableUniqueConstraintRule', () => {
    const SOURCE_TABLE = 'test_jct_unique_source';
    const TARGET_TABLE = 'test_jct_unique_target';
    const JUNCTION_TABLE = 'junction_unique_test';

    it('should return invalid when unique constraint does not exist', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jctu001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jctu001', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: false,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableUniqueConstraintRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        'foreign_key',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jctu002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jctu002', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: false,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableUniqueConstraintRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        'foreign_key',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('JunctionTableIndexRule', () => {
    const SOURCE_TABLE = 'test_jct_index_source';
    const TARGET_TABLE = 'test_jct_index_target';
    const JUNCTION_TABLE = 'junction_index_test';

    it.each(['manyMany', 'oneMany'] as const)(
      'should create directional indexes for a new one-way %s junction',
      async (relationship) => {
        const targetTableId = createValidTableId('junction_create_target');
        await createTestTable(SOURCE_TABLE);
        await createTestTable(TARGET_TABLE);

        const field = createRealLinkField({
          id: `jctcreate_${relationship}`,
          name: 'One-way link',
          dbFieldName: 'link_value',
          relationship,
          isOneWay: true,
          foreignTableId: targetTableId,
          fkHostTableName: `${TEST_SCHEMA}.${JUNCTION_TABLE}`,
          selfKeyName: 'self_key',
          foreignKeyName: 'foreign_key',
        })._unsafeUnwrap();
        const visitor = PostgresTableSchemaFieldCreateVisitor.forSchemaUpdate({
          db,
          schema: TEST_SCHEMA,
          tableName: SOURCE_TABLE,
          tableId: createValidTableId('junction_create_source'),
          tableLocationsById: new Map([
            [targetTableId, { schema: TEST_SCHEMA, tableName: TARGET_TABLE }],
          ]),
        });

        await applyStatements(visitor.apply([field])._unsafeUnwrap());

        expect(
          (await introspector.getIndex(TEST_SCHEMA, 'index_foreign_key'))._unsafeUnwrap()
        ).toMatchObject({ columnNames: ['foreign_key'], isUnique: false });
        const selfIndex = (
          await introspector.getIndex(TEST_SCHEMA, 'index_self_key')
        )._unsafeUnwrap();
        if (relationship === 'manyMany') {
          expect(selfIndex).toMatchObject({ columnNames: ['self_key'], isUnique: false });
        } else {
          expect(selfIndex).toBeNull();
        }
        expect(
          (await introspector.getIndex(TEST_SCHEMA, 'uniq_self_key_foreign_key'))._unsafeUnwrap()
        ).toMatchObject({ columnNames: ['self_key', 'foreign_key'], isUnique: true });
      }
    );

    it('should return invalid when index does not exist', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jcti001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jcti001', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: true,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableIndexRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        'self',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jcti002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jcti002', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: true,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableIndexRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        'self',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });
  });

  describe('JunctionTableForeignKeyRule', () => {
    const SOURCE_TABLE = 'test_jct_fk_source';
    const TARGET_TABLE = 'test_jct_fk_target';
    const JUNCTION_TABLE = 'junction_fk_test';
    const FOREIGN_TABLE_META_ID = 'tbljctfkmeta000001';

    it('should return invalid when FK does not exist', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jctfk001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jctfk001', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: false,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableForeignKeyRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        'self',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(SOURCE_TABLE);
      await createTestTable(TARGET_TABLE);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      const fieldResult = createRealField('jctfk002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const linkField = createMockLinkField('jctfk002', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: TARGET_TABLE },
        withIndexes: false,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableForeignKeyRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'self_key',
        { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        'self',
        junctionRule
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should create junction FK against resolved physical table name', async () => {
      const physicalTargetTableName = 'test_jct_fk_target_legacy';

      await createTestTable(SOURCE_TABLE);
      await createTestTable(physicalTargetTableName);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${JUNCTION_TABLE} (
          __id SERIAL PRIMARY KEY,
          self_key TEXT,
          foreign_key TEXT,
          order_col DOUBLE PRECISION
        )`
        )
        .execute(db);

      await sql`
        INSERT INTO table_meta (id, db_table_name, deleted_time)
        VALUES (${FOREIGN_TABLE_META_ID}, ${`${TEST_SCHEMA}.${physicalTargetTableName}`}, NULL)
      `.execute(db);

      const fieldResult = createRealField('jctfk003', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();
      const linkField = createMockLinkField('jctfk003', 'Link');
      const config: JunctionTableConfig = {
        junctionTable: { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        selfKeyName: 'self_key',
        foreignKeyName: 'foreign_key',
        orderColumnName: 'order_col',
        sourceTable: { schema: TEST_SCHEMA, tableName: SOURCE_TABLE },
        foreignTable: { schema: TEST_SCHEMA, tableName: physicalTargetTableName },
        foreignTableMetaId: FOREIGN_TABLE_META_ID,
        withIndexes: false,
      };
      const junctionRule = new JunctionTableExistsRule(linkField, config);
      const rule = new JunctionTableForeignKeyRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: JUNCTION_TABLE },
        'foreign_key',
        { schema: TEST_SCHEMA, tableName: physicalTargetTableName },
        'foreign',
        junctionRule,
        FOREIGN_TABLE_META_ID
      );
      const ctx = createContext(SOURCE_TABLE, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      const statements = rule.up(ctx)._unsafeUnwrap();
      for (const stmt of statements) {
        expect(stmt.compile(db).sql).not.toMatch(/\btable_meta\b/i);
      }
      await applyStatements(statements);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });
  });

  describe('metadata schema routing', () => {
    it('keeps metadata statements outside the scoped data schema', () => {
      const dataDb = db.withSchema(TEST_SCHEMA);

      const field = createRealField('meta_scope_001', 'Link', 'link_col')._unsafeUnwrap();
      const fieldCtx = {
        ...createContext('test_metadata_schema_routing', field),
        db: dataDb,
      };
      const fieldMetaStatement = FieldMetaRule.forOrderColumn(field)
        .up(fieldCtx)
        ._unsafeUnwrap()[0];
      expect(fieldMetaStatement?.compile(db).sql).toContain('update "field"');
      expect(fieldMetaStatement?.compile(db).sql).not.toContain(`"${TEST_SCHEMA}"."field"`);

      const referenceStatement = ReferenceRule.single(field, 'fld_source_field_001')
        .up(fieldCtx)
        ._unsafeUnwrap()[0];
      expect(referenceStatement?.compile(db).sql).toContain('insert into "reference"');
      expect(referenceStatement?.compile(db).sql).not.toContain(`"${TEST_SCHEMA}"."reference"`);

      const selectField = createRealSingleSelectField({
        id: 'meta_scope_002',
        name: 'Status',
        dbFieldName: 'status_col',
        choices: [{ id: 'choKeep', name: 'Keep', color: 'blueBright' }],
      })._unsafeUnwrap();
      const selectCtx = {
        ...createContext('test_metadata_schema_routing', selectField),
        db: dataDb,
      };
      const selectMetaStatement = new SelectOptionsMetaRule(selectField)
        .up(selectCtx)
        ._unsafeUnwrap()
        .find((statement) => statement.scope === 'meta');
      expect(selectMetaStatement?.compile(db).sql).toContain('update "field"');
      expect(selectMetaStatement?.compile(db).sql).not.toContain(`"${TEST_SCHEMA}"."field"`);
    });
  });

  describe('FieldMetaRule', () => {
    const TABLE_NAME = 'test_field_meta_rule';

    it('should return invalid when field record does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fmr001', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = FieldMetaRule.forOrderColumn(field);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('not found'))).toBe(true);
    });

    it('should return invalid when meta is missing expected keys', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fmr002', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      // Insert field record with empty meta
      await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'Link', '{}') ON CONFLICT (id) DO NOTHING`.execute(
        db
      );

      const rule = FieldMetaRule.forOrderColumn(field);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('hasOrderColumn'))).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fmr003', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      // Insert field record with empty meta
      await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'Link', '{}') ON CONFLICT (id) DO NOTHING`.execute(
        db
      );

      const rule = FieldMetaRule.forOrderColumn(field);
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      // After down, meta is set to {} which doesn't have hasOrderColumn
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should merge metadata updates instead of overwriting unrelated keys', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fmr004', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'Link', '{"foo":"bar","nested":{"keep":true}}') ON CONFLICT (id) DO NOTHING`.execute(
        db
      );

      const rule = FieldMetaRule.forOrderColumn(field);
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const row = await db
        .selectFrom('field')
        .select('meta')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const meta =
        typeof row.meta === 'string' ? JSON.parse(row.meta) : (row.meta as Record<string, unknown>);

      expect(meta).toMatchObject({
        foo: 'bar',
        nested: { keep: true },
        hasOrderColumn: true,
      });

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const revertedRow = await db
        .selectFrom('field')
        .select('meta')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const revertedMeta =
        typeof revertedRow.meta === 'string'
          ? JSON.parse(revertedRow.meta)
          : (revertedRow.meta as Record<string, unknown>);

      expect(revertedMeta).toMatchObject({
        foo: 'bar',
        nested: { keep: true },
      });
      expect(revertedMeta).not.toHaveProperty('hasOrderColumn');
    });

    it('should repair text-backed field meta columns', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('fmr005', 'Link', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      try {
        await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'Link', ${JSON.stringify({ foo: 'bar' })})`.execute(
          db
        );

        const rule = FieldMetaRule.forOrderColumn(field);
        const ctx = createContext(TABLE_NAME, field);

        for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
          await db.executeQuery(stmt.compile(db));
        }

        const row = await db
          .selectFrom('field')
          .select('meta')
          .where('id', '=', field.id().toString())
          .executeTakeFirstOrThrow();

        expect(typeof row.meta).toBe('string');
        expect(JSON.parse(row.meta as string)).toMatchObject({
          foo: 'bar',
          hasOrderColumn: true,
        });
      } finally {
        await sql`DELETE FROM field WHERE id = ${field.id().toString()}`.execute(db);
      }
    });

    it('should skip metadata repair statements when optimizing brand-new empty tables', () => {
      const fieldResult = createRealField('fmr006', 'Link Empty Table', 'link_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = FieldMetaRule.forOrderColumn(field);
      const ctx = createContext(TABLE_NAME, field);

      expect(
        rule
          .up(ctx)
          ._unsafeUnwrap()
          .map((statement) => statement.scope)
      ).toEqual(['meta']);
      expect(
        rule
          .up({
            ...ctx,
            optimizeForEmptyTables: true,
          })
          ._unsafeUnwrap()
      ).toEqual([]);
    });
  });

  describe('SelectOptionsMetaRule', () => {
    const TABLE_NAME = 'test_select_options_rule';
    const expectedChoices = [
      { id: 'choKeep', name: 'Keep', color: 'blueBright' },
      { id: 'choDone', name: 'Done', color: 'greenBright' },
    ] as const;

    it('should validate and repair select option choices without rewriting stored record values', async () => {
      await createTestTable(TABLE_NAME, ['status_col TEXT']);

      const fieldResult = createRealSingleSelectField({
        id: 'som001',
        name: 'Status',
        dbFieldName: 'status_col',
        choices: expectedChoices,
      });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      await sql
        .raw(
          `INSERT INTO ${TEST_SCHEMA}.${TABLE_NAME} (__id, status_col) VALUES ('rec_status_1', 'choKeep')`
        )
        .execute(db);
      await sql`INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Status',
          'singleSelect',
          ${JSON.stringify({
            choices: [
              { id: 'choDup', name: 'Legacy', color: 'redBright' },
              { id: 'choDup', name: 'Legacy Duplicate', color: 'yellowBright' },
            ],
            defaultValue: 'choKeep',
            preventAutoNewOptions: true,
          })},
          ${TABLE_NAME}
        )`.execute(db);

      const rule = new SelectOptionsMetaRule(field);
      const ctx = createContext(TABLE_NAME, field);

      const invalidResult = await rule.isValid(ctx);
      expect(invalidResult.isOk()).toBe(true);
      expect(invalidResult._unsafeUnwrap().valid).toBe(false);
      expect(invalidResult._unsafeUnwrap().missing).toContain(
        'options.choices does not match the field definition'
      );

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      const fieldRow = await db
        .selectFrom('field')
        .select('options')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const options =
        typeof fieldRow.options === 'string'
          ? JSON.parse(fieldRow.options)
          : (fieldRow.options as Record<string, unknown>);

      expect(options).toMatchObject({
        choices: expectedChoices,
        defaultValue: 'choKeep',
        preventAutoNewOptions: true,
      });

      const recordRow = await sql<{ status_col: string }>`
        SELECT status_col
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(TABLE_NAME)}
        WHERE __id = 'rec_status_1'
      `.execute(db);
      expect(recordRow.rows[0]?.status_col).toBe('choKeep');
    });

    it('should remove empty select option names from field metadata', async () => {
      await createTestTable(TABLE_NAME, ['status_col TEXT']);

      const fieldResult = createRealSingleSelectField({
        id: 'som008',
        name: 'Status Empty Choice',
        dbFieldName: 'status_col',
        choices: expectedChoices,
      });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      await sql`INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Status Empty Choice',
          'singleSelect',
          ${JSON.stringify({
            choices: [
              { id: 'choEmpty', name: '', color: 'redBright' },
              { id: 'choKeep', name: 'Keep', color: 'blueBright' },
              { id: 'choBlank', name: '   ', color: 'yellowBright' },
              { id: 'choDone', name: 'Done', color: 'greenBright' },
            ],
          })},
          ${TABLE_NAME}
        )`.execute(db);

      const rule = new SelectOptionsMetaRule(field);
      const ctx = createContext(TABLE_NAME, field);

      const invalidResult = await rule.isValid(ctx);
      expect(invalidResult._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const fieldRow = await db
        .selectFrom('field')
        .select('options')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const options = JSON.parse(fieldRow.options as string) as {
        choices: ReadonlyArray<{ id: string; name: string; color: string }>;
      };
      expect(options.choices).toEqual(expectedChoices);
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should remap single-select values that point to removed duplicate choices', async () => {
      await createTestTable(TABLE_NAME, ['status_col TEXT']);

      const fieldResult = createRealSingleSelectField({
        id: 'som006',
        name: 'Status Duplicate Choices',
        dbFieldName: 'status_col',
        choices: [
          { id: 'choDup', name: 'Legacy', color: 'blueBright' },
          { id: 'choDup', name: 'Legacy Duplicate', color: 'yellowBright' },
          { id: 'choKeep', name: 'Keep', color: 'greenBright' },
        ],
      });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      await sql
        .raw(
          `INSERT INTO ${TEST_SCHEMA}.${TABLE_NAME} (__id, status_col) VALUES
            ('rec_duplicate_name', 'Legacy Duplicate'),
            ('rec_canonical_name', 'Legacy'),
            ('rec_keep', 'Keep')`
        )
        .execute(db);
      await sql`INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Status Duplicate Choices',
          'singleSelect',
          ${JSON.stringify({
            choices: [
              { id: 'choDup', name: 'Legacy', color: 'blueBright' },
              { id: 'choDup', name: 'Legacy Duplicate', color: 'yellowBright' },
              { id: 'choKeep', name: 'Keep', color: 'greenBright' },
            ],
          })},
          ${TABLE_NAME}
        )`.execute(db);

      const rule = new SelectOptionsMetaRule(field);
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const rows = await sql<{ __id: string; status_col: string }>`
        SELECT __id, status_col
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(TABLE_NAME)}
        ORDER BY __id
      `.execute(db);
      expect(rows.rows).toEqual([
        { __id: 'rec_canonical_name', status_col: 'Legacy' },
        { __id: 'rec_duplicate_name', status_col: 'Legacy' },
        { __id: 'rec_keep', status_col: 'Keep' },
      ]);

      const fieldRow = await db
        .selectFrom('field')
        .select('options')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const options = JSON.parse(fieldRow.options as string) as {
        choices: ReadonlyArray<{ id: string; name: string; color: string }>;
      };
      expect(options.choices).toEqual([
        { id: 'choDup', name: 'Legacy', color: 'blueBright' },
        { id: 'choKeep', name: 'Keep', color: 'greenBright' },
      ]);
    });

    it('should remap and dedupe multiple-select values that point to removed duplicate choices', async () => {
      await createTestTable(TABLE_NAME, ['tags_col JSONB']);

      const fieldResult = createRealMultipleSelectField({
        id: 'som007',
        name: 'Tags Duplicate Choices',
        dbFieldName: 'tags_col',
        choices: [
          { id: 'choDup', name: 'Legacy', color: 'blueBright' },
          { id: 'choDup', name: 'Legacy Duplicate', color: 'yellowBright' },
          { id: 'choKeep', name: 'Keep', color: 'greenBright' },
        ],
      });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      await sql
        .raw(
          `INSERT INTO ${TEST_SCHEMA}.${TABLE_NAME} (__id, tags_col) VALUES
            ('rec_tags', '["Legacy Duplicate","Legacy","Keep"]'::jsonb)`
        )
        .execute(db);
      await sql`INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Tags Duplicate Choices',
          'multipleSelect',
          ${JSON.stringify({
            choices: [
              { id: 'choDup', name: 'Legacy', color: 'blueBright' },
              { id: 'choDup', name: 'Legacy Duplicate', color: 'yellowBright' },
              { id: 'choKeep', name: 'Keep', color: 'greenBright' },
            ],
          })},
          ${TABLE_NAME}
        )`.execute(db);

      const rule = new SelectOptionsMetaRule(field);
      const ctx = createContext(TABLE_NAME, field);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }

      const recordRow = await sql<{ tags_col: unknown }>`
        SELECT tags_col
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(TABLE_NAME)}
        WHERE __id = 'rec_tags'
      `.execute(db);
      expect(recordRow.rows[0]?.tags_col).toEqual(['Legacy', 'Keep']);
    });

    it('should repair text-backed field options columns', async () => {
      await createTestTable(TABLE_NAME, ['status_col TEXT']);

      const fieldResult = createRealSingleSelectField({
        id: 'som005',
        name: 'Status Text Options',
        dbFieldName: 'status_col',
        choices: expectedChoices,
      });
      expect(fieldResult.isOk()).toBe(true);
      const field = fieldResult._unsafeUnwrap();

      try {
        await sql`INSERT INTO field (id, name, type, options, table_id)
          VALUES (
            ${field.id().toString()},
            'Status Text Options',
            'singleSelect',
            ${JSON.stringify({
              choices: [{ id: 'choLegacy', name: 'Legacy', color: 'redBright' }],
              defaultValue: 'choKeep',
            })},
            ${TABLE_NAME}
          )`.execute(db);

        const rule = new SelectOptionsMetaRule(field);
        const ctx = createContext(TABLE_NAME, field);

        for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
          await db.executeQuery(stmt.compile(db));
        }

        const row = await db
          .selectFrom('field')
          .select('options')
          .where('id', '=', field.id().toString())
          .executeTakeFirstOrThrow();

        expect(typeof row.options).toBe('string');
        expect(JSON.parse(row.options as string)).toMatchObject({
          choices: expectedChoices,
          defaultValue: 'choKeep',
        });
      } finally {
        await sql`DELETE FROM field WHERE id = ${field.id().toString()}`.execute(db);
      }
    });

    it('should surface display impact in the repair hint', () => {
      const field = createRealSingleSelectField({
        id: 'som002',
        name: 'Status',
        dbFieldName: 'status_col',
        choices: expectedChoices,
      })._unsafeUnwrap();
      const rule = new SelectOptionsMetaRule(field);

      const repairHint = rule.getRepairHint({} as SchemaRuleContext, { valid: false });

      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toMatchObject({
        available: true,
        mode: 'auto',
        description: {
          fallback: expect.stringContaining(
            'migrates cells that point at removed duplicate choice'
          ),
        },
      });
      expect(repairHint._unsafeUnwrap()?.description?.fallback).toContain('display');
    });

    it('should skip repair statements when optimizing brand-new empty tables', () => {
      const field = createRealSingleSelectField({
        id: 'som009',
        name: 'Status Empty Table',
        dbFieldName: 'status_col',
        choices: expectedChoices,
      })._unsafeUnwrap();
      const rule = new SelectOptionsMetaRule(field);
      const ctx = createContext(TABLE_NAME, field);

      expect(
        rule
          .up(ctx)
          ._unsafeUnwrap()
          .map((statement) => statement.scope)
      ).toEqual(['data', 'meta']);
      expect(
        rule
          .up({
            ...ctx,
            optimizeForEmptyTables: true,
          })
          ._unsafeUnwrap()
      ).toEqual([]);
    });

    it('should register the select options rule for both single and multiple select fields', () => {
      const singleField = createRealSingleSelectField({
        id: 'som003',
        name: 'Single Status',
        dbFieldName: 'single_status_col',
        choices: expectedChoices,
      })._unsafeUnwrap();
      const multipleField = createRealMultipleSelectField({
        id: 'som004',
        name: 'Multiple Status',
        dbFieldName: 'multiple_status_col',
        choices: expectedChoices,
      })._unsafeUnwrap();

      const singleRules = createFieldSchemaRules(singleField, {
        schema: TEST_SCHEMA,
        tableName: TABLE_NAME,
        tableId: TABLE_NAME,
      })._unsafeUnwrap();
      const multipleRules = createFieldSchemaRules(multipleField, {
        schema: TEST_SCHEMA,
        tableName: TABLE_NAME,
        tableId: TABLE_NAME,
      })._unsafeUnwrap();

      expect(
        singleRules.some((rule) => rule.id === `select_options:${singleField.id().toString()}`)
      ).toBe(true);
      expect(
        multipleRules.some((rule) => rule.id === `select_options:${multipleField.id().toString()}`)
      ).toBe(true);
    });
  });

  describe('ReferenceRule', () => {
    const TABLE_NAME = 'test_reference_rule';

    it('should return valid when no references expected', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ref001', 'Text', 'text_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = new ReferenceRule(field, []);
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(true);
    });

    it('should return invalid when reference entry does not exist', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ref002', 'Formula', 'formula_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = ReferenceRule.single(field, 'fld_source_field_001', { fieldType: 'formula' });
      const ctx = createContext(TABLE_NAME, field);

      const result = await rule.isValid(ctx);
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missing?.some((m) => m.includes('reference entry'))).toBe(true);
    });

    it('up then down should return to original state', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ref003', 'Formula', 'formula_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = ReferenceRule.single(field, 'fld_source_field_001', { fieldType: 'formula' });
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should handle multiple references', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('ref004', 'Rollup', 'rollup_col');
      const field = fieldResult._unsafeUnwrap();

      const rule = ReferenceRule.multiple(field, ['fld_link_field_001', 'fld_value_field_001'], {
        fieldType: 'rollup',
      });
      const ctx = createContext(TABLE_NAME, field);

      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);

      for (const stmt of rule.up(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);

      for (const stmt of rule.down(ctx)._unsafeUnwrap()) {
        await db.executeQuery(stmt.compile(db));
      }
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(false);
    });

    it('should deduplicate self-lookup reference rules when link and lookup ids match', () => {
      const field = createSelfLookupField(
        'self_lookup001',
        'SelfLookup',
        'self_lookup_col'
      )._unsafeUnwrap();
      const rulesResult = createFieldSchemaRules(field, {
        schema: TEST_SCHEMA,
        tableName: 'self_lookup_table',
        tableId: 'self_lookup_table',
      });

      expect(rulesResult.isOk()).toBe(true);

      const referenceRules = rulesResult
        ._unsafeUnwrap()
        .filter((rule) => rule instanceof ReferenceRule);
      expect(referenceRules).toHaveLength(1);
      expect(referenceRules[0].id).toBe(
        `reference:${field.id().toString()}:${createValidFieldId('dep_self_lookup001')}`
      );
    });
  });

  describe('SchemaChecker', () => {
    const TABLE_NAME = 'test_schema_checker_rule';

    it('should report error when required column is missing', async () => {
      await createTestTable(TABLE_NAME);

      const fieldResult = createRealField('chk001', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();
      const table = createTableAggregate(TABLE_NAME, field);

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkField(table, field.id().toString()));

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('error');
      expect(results[0].ruleId).toBe(`column:${field.id().toString()}`);
    });

    it('should report success when required column exists', async () => {
      await createTestTable(TABLE_NAME, ['name_col TEXT']);

      const fieldResult = createRealField('chk002', 'Name', 'name_col');
      const field = fieldResult._unsafeUnwrap();
      const table = createTableAggregate(TABLE_NAME, field);

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkField(table, field.id().toString()));

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('success');
      expect(results[0].ruleId).toBe(`column:${field.id().toString()}`);
    });

    it('should report generated-column metadata drift when field meta expects a stored column', async () => {
      await createTestTable(TABLE_NAME, [
        '__created_time TIMESTAMPTZ DEFAULT NOW()',
        'created_time_col TIMESTAMPTZ GENERATED ALWAYS AS (__created_time) STORED',
      ]);

      const field = createCreatedTimeFieldWithGeneratedMeta(
        'chk003',
        'CreatedTime',
        'created_time_col',
        false
      )._unsafeUnwrap();
      const table = createTableAggregate(TABLE_NAME, field);

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkField(table, field.id().toString()));

      expect(
        results.find((result) => result.ruleId === `generated_meta:${field.id().toString()}`)
          ?.status
      ).toBe('error');
      expect(
        results.find((result) => result.ruleId === `column:${field.id().toString()}`)?.status
      ).toBe('success');
    });
  });

  describe('LinkSymmetricFieldRule', () => {
    const TABLE_NAME = createValidTableId('symrule_current');
    const FOREIGN_TABLE_NAME = createValidTableId('symrule_foreign');

    it('ignores one-way fields when checking duplicate symmetric usage', async () => {
      await createTestTable(TABLE_NAME);
      await createTestTable(FOREIGN_TABLE_NAME);

      const field = createRealLinkField({
        id: 'symcurr1',
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: FOREIGN_TABLE_NAME,
        fkHostTableName: FOREIGN_TABLE_NAME,
        selfKeyName: '__fk_symcurr1',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symback1'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      expect(symmetricFieldId).toBeTruthy();

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${symmetricFieldId!},
          'Back Link',
          'link',
          ${JSON.stringify({ symmetricFieldId: field.id().toString() })},
          ${FOREIGN_TABLE_NAME}
        )
      `.execute(db);
      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${createValidFieldId('symdup01')},
          'Legacy One Way',
          'link',
          ${JSON.stringify({ symmetricFieldId, isOneWay: true })},
          ${TABLE_NAME}
        )
      `.execute(db);

      const rule = LinkSymmetricFieldRule.forField(field as LinkField);
      expect(rule).toBeDefined();
      if (!rule) {
        return;
      }

      const result = await rule.isValid(createContext(TABLE_NAME, field));
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(true);
    });

    it('returns duplicate conflict values using the keys expected by the UI', async () => {
      await createTestTable(TABLE_NAME);
      await createTestTable(FOREIGN_TABLE_NAME);

      const field = createRealLinkField({
        id: 'symcurr2',
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: FOREIGN_TABLE_NAME,
        fkHostTableName: FOREIGN_TABLE_NAME,
        selfKeyName: '__fk_symcurr2',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symback2'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      expect(symmetricFieldId).toBeTruthy();

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${symmetricFieldId!},
          'Back Link',
          'link',
          ${JSON.stringify({ symmetricFieldId: field.id().toString() })},
          ${FOREIGN_TABLE_NAME}
        )
      `.execute(db);
      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${createValidFieldId('symdup02')},
          'Competing Link',
          'link',
          ${JSON.stringify({ symmetricFieldId })},
          ${TABLE_NAME}
        )
      `.execute(db);

      const rule = LinkSymmetricFieldRule.forField(field as LinkField);
      expect(rule).toBeDefined();
      if (!rule) {
        return;
      }

      const result = await rule.isValid(createContext(TABLE_NAME, field));
      expect(result.isOk()).toBe(true);
      expect(result._unsafeUnwrap().valid).toBe(false);
      expect(result._unsafeUnwrap().missingItems?.[0]?.message.values).toEqual({
        symmetricFieldId,
        conflictFieldName: 'Competing Link',
      });

      const repairHint = rule.getRepairHint(
        createContext(TABLE_NAME, field),
        result._unsafeUnwrap()
      );
      expect(repairHint._unsafeUnwrap()?.available).toBe(true);
      expect(repairHint._unsafeUnwrap()?.mode).toBe('manual');
      expect(repairHint._unsafeUnwrap()?.manualRepairSchema).toBeDefined();
    });
  });

  describe('repair hints for high-risk rules', () => {
    it('explains fk-column repair uses the stored link value column as recovery source', () => {
      const field = createRealField('fkhint1', 'Link', 'link_col')._unsafeUnwrap();
      const rule = FkColumnRule.forField(field, 'fk_link_col', 'target_table');

      const repairHint = rule.getRepairHint({} as SchemaRuleContext, { valid: false });

      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toMatchObject({
        available: true,
        mode: 'auto',
        description: {
          fallback: expect.stringContaining('underlying table as the recovery source'),
        },
      });
    });

    it('explains junction-table repair only reconstructs relations that still exist in stored link values', () => {
      const field = createRealLinkField({
        id: 'jhint01',
        name: 'Projects',
        dbFieldName: 'projects_link',
        relationship: 'manyMany',
        foreignTableId: createValidTableId('projects'),
        fkHostTableName: 'projects_junction',
        selfKeyName: 'task_id',
        foreignKeyName: 'project_id',
      })._unsafeUnwrap() as LinkField;

      const rule = new JunctionTableExistsRule(field, {
        junctionTable: { schema: TEST_SCHEMA, tableName: 'projects_junction' },
        selfKeyName: 'task_id',
        foreignKeyName: 'project_id',
        sourceTable: { schema: TEST_SCHEMA, tableName: 'tasks' },
        foreignTable: { schema: TEST_SCHEMA, tableName: 'projects' },
        withIndexes: true,
      });

      const repairHint = rule.getRepairHint({} as SchemaRuleContext, { valid: false });

      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toMatchObject({
        available: true,
        mode: 'auto',
        description: {
          fallback: expect.stringContaining('Missing historical links cannot be recovered'),
        },
      });
    });

    it('explains link-value-column repair may still leave display values empty or stale', () => {
      const field = createRealField('lvhint1', 'Link Display', 'link_display_col')._unsafeUnwrap();
      const rule = LinkValueColumnRule.forField(field, 'twoWay');

      const repairHint = rule.getRepairHint({} as SchemaRuleContext, { valid: false });

      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toMatchObject({
        available: true,
        mode: 'auto',
        description: {
          fallback: expect.stringContaining('display empty or stale values'),
        },
      });
    });

    it('explains generated-column-meta repair discards old generated display values when recreating a stored column', () => {
      const field = createCreatedTimeFieldWithGeneratedMeta(
        'gchint1',
        'Created At',
        'created_at_copy',
        true
      )._unsafeUnwrap();
      const generatedRule = GeneratedColumnRule.forCreatedTime(field);
      const rule = new GeneratedColumnMetaRule(field, generatedRule, generatedRule);

      const repairHint = rule.getRepairHint({} as SchemaRuleContext, { valid: false });

      expect(repairHint.isOk()).toBe(true);
      expect(repairHint._unsafeUnwrap()).toMatchObject({
        available: true,
        mode: 'auto',
        description: {
          fallback: expect.stringContaining('old generated display values'),
        },
      });
    });
  });

  describe('SchemaRepairer', () => {
    const expectRuleRepairLifecycle = async (params: {
      table: Table;
      fieldId: string;
      ruleId: string;
      expectedStatus?: 'warn' | 'error';
      manualRepairValues?: Record<string, string | boolean>;
      tableLocationsById?: ReadonlyMap<string, { schema: string | null; tableName: string }>;
      verifyAfterRepair?: () => Promise<void>;
    }) => {
      const {
        table,
        fieldId,
        ruleId,
        expectedStatus = 'error',
        manualRepairValues,
        tableLocationsById,
        verifyAfterRepair,
      } = params;

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
        tableLocationsById,
      });
      const initialCheckResults = await collectFinalResults(checker.checkField(table, fieldId));

      expect(initialCheckResults.find((result) => result.ruleId === ruleId)?.status).toBe(
        expectedStatus
      );

      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
        tableLocationsById,
      });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, fieldId, ruleId, {
          manualRepairValues,
        })
      );

      expect(repairResults.find((result) => result.ruleId === ruleId)?.status).toBe('success');
      expect(repairResults.find((result) => result.ruleId === ruleId)?.outcome).toBe('repaired');

      const repairedCheckResults = await collectFinalResults(checker.checkField(table, fieldId));
      expect(repairedCheckResults.find((result) => result.ruleId === ruleId)?.status).toBe(
        'success'
      );

      if (verifyAfterRepair) {
        await verifyAfterRepair();
      }
    };

    it('should keep manual rules in manual state until repair values are provided', async () => {
      const tableName = createValidTableId('smreq_current');
      const foreignTableName = createValidTableId('smreq_foreign');
      await createTestTable(tableName);
      await createTestTable(foreignTableName);

      const field = createRealLinkField({
        id: createValidFieldId('symmreq1'),
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: foreignTableName,
        fkHostTableName: foreignTableName,
        selfKeyName: '__fk_symmreq1',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symmreq2'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      const table = createTableAggregate(tableName, field);

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${symmetricFieldId!},
          'Back Link',
          'link',
          ${JSON.stringify({ symmetricFieldId: field.id().toString() })},
          ${foreignTableName}
        )
      `.execute(db);
      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${createValidFieldId('symmreq3')},
          'Competing Link',
          'link',
          ${JSON.stringify({ symmetricFieldId })},
          ${table.id().toString()}
        )
      `.execute(db);
      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const ruleId = `symmetric_field:${field.id().toString()}`;
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId)
      );

      expect(repairResults.find((result) => result.ruleId === ruleId)?.status).toBe('warn');
      expect(repairResults.find((result) => result.ruleId === ruleId)?.outcome).toBe('manual');
    });

    it('should execute manual repair through the rule for symmetric field conflicts', async () => {
      const tableName = createValidTableId('smrun_current');
      const foreignTableName = createValidTableId('smrun_foreign');
      await createTestTable(tableName);
      await createTestTable(foreignTableName);

      const field = createRealLinkField({
        id: createValidFieldId('symmrun1'),
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: foreignTableName,
        fkHostTableName: foreignTableName,
        selfKeyName: '__fk_symmrun1',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symmrun2'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      const duplicateFieldId = createValidFieldId('symmrun3');
      const table = createTableAggregate(tableName, field);

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${symmetricFieldId!},
          'Back Link',
          'link',
          ${JSON.stringify({ symmetricFieldId: field.id().toString() })},
          ${foreignTableName}
        )
      `.execute(db);
      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${duplicateFieldId},
          'Competing Link',
          'link',
          ${JSON.stringify({ symmetricFieldId })},
          ${table.id().toString()}
        )
      `.execute(db);
      const ruleId = `symmetric_field:${field.id().toString()}`;

      await expectRuleRepairLifecycle({
        table,
        fieldId: field.id().toString(),
        ruleId,
        manualRepairValues: {
          resolution: 'keep_current_link',
        },
        verifyAfterRepair: async () => {
          const duplicateField = await db
            .selectFrom('field')
            .select(['options'])
            .where('id', '=', duplicateFieldId)
            .executeTakeFirstOrThrow();

          const parsedOptions =
            typeof duplicateField.options === 'string'
              ? JSON.parse(duplicateField.options)
              : duplicateField.options;

          expect(parsedOptions).toMatchObject({
            symmetricFieldId,
            isOneWay: true,
          });
        },
      });
    });

    it('should manually repair a missing symmetric target by converting the current link to one-way', async () => {
      const tableName = createValidTableId('smmiss_current');
      const foreignTableName = createValidTableId('smmiss_foreign');
      await createTestTable(tableName);
      await createTestTable(foreignTableName);

      const field = createRealLinkField({
        id: createValidFieldId('symmiss1'),
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: foreignTableName,
        fkHostTableName: foreignTableName,
        selfKeyName: '__fk_symmiss1',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symmiss2'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      expect(symmetricFieldId).toBeTruthy();
      const table = createTableAggregate(tableName, field);

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Current Link',
          'link',
          ${JSON.stringify({
            symmetricFieldId,
            relationship: 'oneMany',
            foreignTableId: foreignTableName,
          })},
          ${table.id().toString()}
        )
      `.execute(db);

      const rule = LinkSymmetricFieldRule.forField(field as LinkField);
      expect(rule).toBeDefined();
      if (!rule) {
        return;
      }

      const ctx = createContext(tableName, field);
      const validation = await rule.isValid(ctx);
      expect(validation._unsafeUnwrap().valid).toBe(false);
      const repairHint = rule.getRepairHint(ctx, validation._unsafeUnwrap());
      expect(repairHint._unsafeUnwrap()?.available).toBe(true);
      expect(repairHint._unsafeUnwrap()?.manualRepairSchema).toBeDefined();

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const ruleId = `symmetric_field:${field.id().toString()}`;
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId, {
          manualRepairValues: {
            resolution: 'convert_current_to_one_way',
          },
        })
      );

      expect(repairResults.find((result) => result.ruleId === ruleId)?.status).toBe('success');
      expect(repairResults.find((result) => result.ruleId === ruleId)?.outcome).toBe('repaired');

      const fieldRow = await db
        .selectFrom('field')
        .select('options')
        .where('id', '=', field.id().toString())
        .executeTakeFirstOrThrow();
      const options =
        typeof fieldRow.options === 'string'
          ? JSON.parse(fieldRow.options)
          : (fieldRow.options as Record<string, unknown>);

      expect(options).toMatchObject({
        symmetricFieldId,
        isOneWay: true,
      });
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should manually repair a broken symmetric back reference by converting the current link to one-way', async () => {
      const tableName = createValidTableId('smbroken_current');
      const foreignTableName = createValidTableId('smbroken_foreign');
      await createTestTable(tableName);
      await createTestTable(foreignTableName);

      const field = createRealLinkField({
        id: createValidFieldId('symbroken1'),
        name: 'Current Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: foreignTableName,
        fkHostTableName: foreignTableName,
        selfKeyName: '__fk_symbroken1',
        foreignKeyName: '__id',
        symmetricFieldId: createValidFieldId('symbroken2'),
      })._unsafeUnwrap();
      const symmetricFieldId = field.symmetricFieldId()?.toString();
      expect(symmetricFieldId).toBeTruthy();
      const table = createTableAggregate(tableName, field);

      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${field.id().toString()},
          'Current Link',
          'link',
          ${JSON.stringify({
            symmetricFieldId,
            relationship: 'oneMany',
            foreignTableId: foreignTableName,
          })},
          ${table.id().toString()}
        )
      `.execute(db);
      await sql`
        INSERT INTO field (id, name, type, options, table_id)
        VALUES (
          ${symmetricFieldId!},
          'Broken Back Link',
          'link',
          ${JSON.stringify({ symmetricFieldId: createValidFieldId('symbroken3') })},
          ${foreignTableName}
        )
      `.execute(db);

      const rule = LinkSymmetricFieldRule.forField(field as LinkField);
      expect(rule).toBeDefined();
      if (!rule) {
        return;
      }

      const ctx = createContext(tableName, field);
      const validation = await rule.isValid(ctx);
      expect(validation._unsafeUnwrap().valid).toBe(false);
      expect(validation._unsafeUnwrap().missingItems?.[0]?.code).toBe(
        'symmetric_field_wrong_back_reference'
      );
      const repairHint = rule.getRepairHint(ctx, validation._unsafeUnwrap());
      expect(repairHint._unsafeUnwrap()?.available).toBe(true);
      expect(repairHint._unsafeUnwrap()?.manualRepairSchema).toBeDefined();

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const ruleId = `symmetric_field:${field.id().toString()}`;
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId, {
          manualRepairValues: {
            resolution: 'convert_current_to_one_way',
          },
        })
      );

      expect(repairResults.find((result) => result.ruleId === ruleId)?.status).toBe('success');
      expect(repairResults.find((result) => result.ruleId === ruleId)?.outcome).toBe('repaired');
      expect((await rule.isValid(ctx))._unsafeUnwrap().valid).toBe(true);
    });

    it('should report missing system __id uniqueness when checking system rules', async () => {
      const tableName = 'test_schema_system_rule_check';
      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL',
        '__auto_number SERIAL PRIMARY KEY',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        'name_col TEXT',
      ]);

      const field = createRealField('sys001', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkField(table, SYSTEM_RULE_FIELD_ID));
      const uniqueRule = results.find((result) => result.ruleId === 'system_unique:__id');

      expect(uniqueRule?.status).toBe('error');
      expect(uniqueRule?.details?.missing).toContain(
        'system column "__id" should have UNIQUE index'
      );
    });

    it('should error when system __auto_number primary key is missing', async () => {
      const tableName = 'test_schema_system_primary_key_warn';
      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL UNIQUE',
        '__auto_number INTEGER',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        'name_col TEXT',
      ]);

      const field = createRealField('sys001b', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkField(table, SYSTEM_RULE_FIELD_ID));
      const primaryKeyRule = results.find(
        (result) => result.ruleId === 'system_primary_key:__auto_number'
      );

      expect(primaryKeyRule?.status).toBe('error');
      expect(primaryKeyRule?.details?.missing).toContain(
        'system column "__auto_number" should be PRIMARY KEY'
      );
    });

    it('should repair system columns when repairing the system rule scope', async () => {
      const tableName = 'test_schema_system_repair_scope';
      await createExplicitTestTable(tableName, [
        '__id TEXT',
        '__auto_number INTEGER',
        '__created_time TIMESTAMPTZ',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT',
        '__last_modified_by TEXT',
        '__version INTEGER',
        'name_col TEXT',
      ]);

      const field = createRealField('sys002', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const repairResults = await collectFinalRepairResults(
        repairer.repairField(table, SYSTEM_RULE_FIELD_ID)
      );

      expect(
        repairResults.some(
          (result) => result.ruleId === 'system_unique:__id' && result.outcome === 'repaired'
        )
      ).toBe(true);
      expect(
        repairResults.some(
          (result) =>
            result.ruleId === 'system_primary_key:__auto_number' && result.outcome === 'repaired'
        )
      ).toBe(true);

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });
      const checkResults = await collectFinalResults(
        checker.checkField(table, SYSTEM_RULE_FIELD_ID)
      );
      expect(checkResults.every((result) => result.status === 'success')).toBe(true);
    });

    it('should repair a single system rule using the system scope id', async () => {
      const tableName = 'test_schema_system_rule_repair';
      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL',
        '__auto_number SERIAL PRIMARY KEY',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        'title_col TEXT',
      ]);

      const field = createRealField('sys003', 'Title', 'title_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, SYSTEM_RULE_FIELD_ID, 'system_unique:__id')
      );

      expect(repairResults.find((result) => result.ruleId === 'system_unique:__id')?.outcome).toBe(
        'repaired'
      );

      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });
      const checkResults = await collectFinalResults(
        checker.checkField(table, SYSTEM_RULE_FIELD_ID)
      );
      expect(checkResults.find((result) => result.ruleId === 'system_unique:__id')?.status).toBe(
        'success'
      );
    });

    it('should repair orphaned junction link storage in the system repair path', async () => {
      const tableName = 'test_schema_orphaned_link_target';
      const junctionTableName = 'junction_fldorphanedrepair';
      const orphanedFkColumnName = '__fk_fldorphanedrepair';

      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL UNIQUE',
        '__auto_number SERIAL PRIMARY KEY',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        'title_col TEXT',
      ]);
      await sql`
        CREATE TABLE ${sql.id(TEST_SCHEMA)}.${sql.id(junctionTableName)} (
          "__id" TEXT PRIMARY KEY,
          ${sql.id(orphanedFkColumnName)} TEXT REFERENCES ${sql.id(TEST_SCHEMA)}.${sql.id(
            tableName
          )}("__id"),
          "__fk_source" TEXT
        )
      `.execute(db);

      const field = createRealField('orphan001', 'Title', 'title_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });

      const beforeCheckResults = await collectFinalResults(
        checker.checkField(table, SYSTEM_RULE_FIELD_ID)
      );
      expect(
        beforeCheckResults.find((result) => result.ruleId === 'system_orphaned_link_storage')
          ?.status
      ).toBe('warn');

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, SYSTEM_RULE_FIELD_ID, 'system_orphaned_link_storage', {
          targetStatuses: ['warn'],
        })
      );

      expect(
        repairResults.find((result) => result.ruleId === 'system_orphaned_link_storage')?.outcome
      ).toBe('repaired');
      expect(await tableExists(junctionTableName)).toBe(false);

      const afterCheckResults = await collectFinalResults(
        checker.checkField(table, SYSTEM_RULE_FIELD_ID)
      );
      expect(
        afterCheckResults.find((result) => result.ruleId === 'system_orphaned_link_storage')?.status
      ).toBe('success');
    });

    it('should keep active junction link storage during system repair', async () => {
      const tableName = 'test_schema_active_link_target';
      const junctionTableName = 'junction_fldactiverepair';
      const targetFkColumnName = '__fk_fldactiverepair_target';
      const sourceFkColumnName = '__fk_fldactiverepair_source';

      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL UNIQUE',
        '__auto_number SERIAL PRIMARY KEY',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        'title_col TEXT',
      ]);
      await sql`
        CREATE TABLE ${sql.id(TEST_SCHEMA)}.${sql.id(junctionTableName)} (
          "__id" TEXT PRIMARY KEY,
          ${sql.id(targetFkColumnName)} TEXT REFERENCES ${sql.id(TEST_SCHEMA)}.${sql.id(
            tableName
          )}("__id"),
          ${sql.id(sourceFkColumnName)} TEXT
        )
      `.execute(db);

      await sql`
        INSERT INTO field (id, name, type, options, table_id, deleted_time, is_lookup)
        VALUES (
          'fld_active_link_repair',
          'Active Link',
          'link',
          ${JSON.stringify({
            fkHostTableName: `${TEST_SCHEMA}.${junctionTableName}`,
            selfKeyName: sourceFkColumnName,
            foreignKeyName: targetFkColumnName,
          })},
          'tbl_source_link_repair',
          NULL,
          NULL
        )
      `.execute(db);

      const field = createRealField('active001', 'Title', 'title_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, SYSTEM_RULE_FIELD_ID)
      );

      expect(
        checkResults.find((result) => result.ruleId === 'system_orphaned_link_storage')?.status
      ).toBe('success');

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, SYSTEM_RULE_FIELD_ID, 'system_orphaned_link_storage', {
          targetStatuses: ['warn'],
        })
      );

      expect(
        repairResults.find((result) => result.ruleId === 'system_orphaned_link_storage')?.outcome
      ).toBe('unchanged');
      expect(await tableExists(junctionTableName)).toBe(true);
    });

    it('should repair a missing column when repairing a table', async () => {
      const tableName = 'test_schema_repair_table';
      await createTestTable(tableName);

      const field = createRealField('rpt001', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalRepairResults(repairer.repairTable(table));

      expect(
        results.find((result) => result.ruleId === `column:${field.id().toString()}`)?.status
      ).toBe('success');
      expect(
        results.find((result) => result.ruleId === `column:${field.id().toString()}`)?.outcome
      ).toBe('repaired');

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      expect(checkResults.every((result) => result.status === 'success')).toBe(true);
    });

    it('reports table_exists before column rules when the physical table is missing', async () => {
      const tableName = 'test_schema_missing_relation';
      const field = createRealField('tblmiss001', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalResults(checker.checkTable(table));
      const tableExistsResult = results.find(
        (result) => result.ruleId === SYSTEM_TABLE_EXISTS_RULE_ID
      );
      const columnResult = results.find(
        (result) => result.ruleId === `column:${field.id().toString()}`
      );

      expect(tableExistsResult?.status).toBe('error');
      expect(tableExistsResult?.details?.missingItems?.[0]?.code).toBe(SYSTEM_TABLE_EXISTS_RULE_ID);
      expect(columnResult?.status).toBe('error');
    });

    it('repairs a missing physical table then applies current field columns', async () => {
      const tableName = 'test_schema_create_missing_table';
      const field = createRealField('tblmiss002', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalRepairResults(repairer.repairTable(table));
      expect(results.find((result) => result.ruleId === SYSTEM_TABLE_EXISTS_RULE_ID)?.outcome).toBe(
        'repaired'
      );
      expect(
        results.find((result) => result.ruleId === `column:${field.id().toString()}`)?.outcome
      ).toBe('repaired');
      expect(await tableExists(tableName)).toBe(true);

      const rowCount = await sql<{ cnt: string }>`
        SELECT count(*)::text AS cnt
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(tableName)}
      `.execute(db);
      expect(rowCount.rows[0]?.cnt).toBe('0');

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(checker.checkTable(table));
      expect(
        checkResults.find((result) => result.ruleId === SYSTEM_TABLE_EXISTS_RULE_ID)?.status
      ).toBe('success');
      expect(
        checkResults.find((result) => result.ruleId === `column:${field.id().toString()}`)?.status
      ).toBe('success');
    });

    it('should include repair hint metadata in check results for failing auto-repair rules', async () => {
      const tableName = 'test_schema_check_repair_hint';
      await createTestTable(tableName);

      const field = createRealField('hint001', 'Name', 'name_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });

      const results = await collectFinalResults(checker.checkField(table, field.id().toString()));
      const columnRule = results.find(
        (result) => result.ruleId === `column:${field.id().toString()}`
      );

      expect(columnRule?.status).toBe('error');
      expect(columnRule?.repair).toMatchObject({
        available: true,
        mode: 'auto',
        reason: {
          fallback: 'Automatic repair will recreate the missing physical column for "Name".',
        },
      });
    });

    it('should repair a missing column when repairing a field', async () => {
      const tableName = 'test_schema_repair_field';
      await createTestTable(tableName);

      const field = createRealField('rpf001', 'Title', 'title_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('success');
      expect(results[0].outcome).toBe('repaired');
      expect(results[0].ruleId).toBe(`column:${field.id().toString()}`);
    });

    it('should skip error repairs when targetStatuses only includes warnings', async () => {
      const tableName = 'test_schema_repair_target_status';
      await createTestTable(tableName);

      const field = createRealField('target001', 'Title', 'title_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), `column:${field.id().toString()}`, {
          targetStatuses: ['warn'],
        })
      );

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('skipped');
      expect(results[0].outcome).toBe('skipped');

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      expect(
        checkResults.find((result) => result.ruleId === `column:${field.id().toString()}`)?.status
      ).toBe('error');
    });

    it('should expose unrecoverable foreign key issues during check and skip repair', async () => {
      const sourceTableName = 'test_schema_fk_unavailable_source';
      const targetTableName = createValidTableId('tgt_fk_unavailable');
      const fkColumnName = '__fk_unavailable_rule';

      await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);

      const field = createRealLinkField({
        id: 'fkunava1',
        name: 'Unavailable FK Rule',
        dbFieldName: 'link_value',
        relationship: 'manyOne',
        foreignTableId: targetTableName,
        fkHostTableName: sourceTableName,
        selfKeyName: '__id',
        foreignKeyName: fkColumnName,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const checkResult = checkResults.find(
        (result) => result.ruleId === `fk:${field.id().toString()}:${fkColumnName}`
      );

      expect(checkResult?.status).toBe('warn');
      expect(checkResult?.repair).toEqual({
        available: false,
        mode: 'auto',
        reason: {
          key: 'table:table.integrity.v2.repairMeta.reason.foreignKeyTargetTableMissing',
          values: {
            fieldName: 'Unavailable FK Rule',
            targetTableName: targetTableName,
          },
          fallback:
            'Automatic repair is unavailable because the linked table for "Unavailable FK Rule" is missing.',
        },
        description: {
          key: 'table:table.integrity.v2.repairMeta.description.foreignKeyTargetTableMissing',
          values: {
            fieldName: 'Unavailable FK Rule',
            targetTableName: targetTableName,
            targetPhysicalTableName: targetTableName,
          },
          fallback: `Check whether the linked table "${targetTableName}" was deleted or renamed. Recreate the table, or update/remove the link field configuration for "Unavailable FK Rule", then run the check again.`,
        },
      });

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(
          table,
          field.id().toString(),
          `fk:${field.id().toString()}:${fkColumnName}`
        )
      );
      const repairResult = repairResults.find(
        (result) => result.ruleId === `fk:${field.id().toString()}:${fkColumnName}`
      );

      expect(repairResult?.status).toBe('skipped');
      expect(repairResult?.outcome).toBe('skipped');
      expect(repairResult?.message).toBe('Skipped: repair unavailable');
      expect(repairResult?.repair?.available).toBe(false);
    });

    it('should manually repair orphaned foreign key rows after confirmation', async () => {
      const sourceTableName = 'test_schema_fk_orphan_source';
      const targetTableName = createValidTableId('tgt_fk_orphan');
      const fkColumnName = '__fk_orphan_rule';

      await createTestTable(targetTableName);
      await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);
      await sql
        .raw(
          `INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, "${fkColumnName}") VALUES ('src_001', 'missing_target_001')`
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'fkorphan1',
        name: 'Orphan FK Rule',
        dbFieldName: 'link_value',
        relationship: 'manyOne',
        foreignTableId: targetTableName,
        fkHostTableName: sourceTableName,
        selfKeyName: '__id',
        foreignKeyName: fkColumnName,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);
      const ruleId = `fk:${field.id().toString()}:${fkColumnName}`;

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const checkResult = checkResults.find((result) => result.ruleId === ruleId);

      expect(checkResult?.status).toBe('warn');
      expect(checkResult?.repair).toMatchObject({
        available: true,
        mode: 'manual',
        reason: expect.objectContaining({
          key: 'table:table.integrity.v2.repairMeta.reason.foreignKeyOrphanRows',
          values: {
            fieldName: 'Orphan FK Rule',
            targetTableName: targetTableName,
            count: 1,
          },
        }),
        description: expect.objectContaining({
          key: 'table:table.integrity.v2.repairMeta.description.foreignKeyOrphanRows',
          values: {
            fieldName: 'Orphan FK Rule',
            targetTableName: targetTableName,
            count: 1,
          },
        }),
        manualRepairSchema: expect.objectContaining({
          properties: expect.objectContaining({
            resolution: expect.objectContaining({
              defaultValue: 'clear_orphan_values',
            }),
          }),
        }),
      });

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const pendingRepairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId)
      );
      const pendingRepairResult = pendingRepairResults.find((result) => result.ruleId === ruleId);

      expect(pendingRepairResult?.status).toBe('warn');
      expect(pendingRepairResult?.outcome).toBe('manual');
      expect(pendingRepairResult?.message).toBe('Rule requires manual repair');

      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId, {
          manualRepairValues: {
            resolution: 'clear_orphan_values',
          },
        })
      );
      const repairResult = repairResults.find((result) => result.ruleId === ruleId);

      expect(repairResult?.status).toBe('success');
      expect(repairResult?.outcome).toBe('repaired');
      expect(await constraintExists(sourceTableName, `fk_${fkColumnName}`)).toBe(true);

      const orphanRows = await sql
        .raw<{
          cnt: string;
        }>(
          `SELECT count(*)::text AS cnt FROM ${TEST_SCHEMA}.${sourceTableName} WHERE "${fkColumnName}" = 'missing_target_001'`
        )
        .execute(db);
      expect(orphanRows.rows[0]?.cnt).toBe('0');
    });

    it('should manually repair orphaned junction foreign key rows after confirmation', async () => {
      const sourceTableName = createValidTableId('src_junction_unavail');
      const targetTableName = createValidTableId('tgt_junction_unavail');
      const junctionTableName = 'junction_unavailable_rule';
      const selfKeyName = '__fk_unavailable_self';
      const foreignKeyName = '__fk_unavailable_foreign';

      await createTestTable(sourceTableName);
      await createTestTable(targetTableName);
      await createExplicitTestTable(junctionTableName, [
        '__id SERIAL PRIMARY KEY',
        `"${selfKeyName}" TEXT`,
        `"${foreignKeyName}" TEXT`,
        '__order DOUBLE PRECISION',
      ]);
      await sql
        .raw(`INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id) VALUES ('src_001')`)
        .execute(db);
      await sql
        .raw(
          `INSERT INTO ${TEST_SCHEMA}.${junctionTableName} ("${selfKeyName}", "${foreignKeyName}") VALUES ('src_001', 'missing_target_001')`
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'jctorphan1',
        name: 'Orphan Junction FK Rule',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableName,
        fkHostTableName: junctionTableName,
        selfKeyName,
        foreignKeyName,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const checkResult = checkResults.find(
        (result) => result.ruleId === `junction_fk:${field.id().toString()}:foreign`
      );

      expect(checkResult?.status).toBe('warn');
      expect(checkResult?.repair?.available).toBe(true);
      expect(checkResult?.repair?.mode).toBe('manual');
      expect(checkResult?.repair?.manualRepairSchema).toBeDefined();
      expect(checkResult?.repair?.reason).toEqual({
        key: 'table:table.integrity.v2.repairMeta.reason.junctionForeignKeyOrphanRows',
        values: {
          fieldName: 'Orphan Junction FK Rule',
          targetTableName: targetTableName,
          count: 1,
        },
        fallback:
          'The junction rows for "Orphan Junction FK Rule" contain invalid references and need confirmation before cleanup.',
      });

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const pendingManualRepairResults = await collectFinalRepairResults(
        repairer.repairRule(
          table,
          field.id().toString(),
          `junction_fk:${field.id().toString()}:foreign`
        )
      );
      const pendingManualRepairResult = pendingManualRepairResults.find(
        (result) => result.ruleId === `junction_fk:${field.id().toString()}:foreign`
      );

      expect(pendingManualRepairResult?.status).toBe('warn');
      expect(pendingManualRepairResult?.outcome).toBe('manual');
      expect(pendingManualRepairResult?.message).toBe('Rule requires manual repair');
      expect(pendingManualRepairResult?.repair?.manualRepairSchema).toBeDefined();

      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(
          table,
          field.id().toString(),
          `junction_fk:${field.id().toString()}:foreign`,
          {
            manualRepairValues: {
              resolution: 'delete_orphan_rows',
            },
          }
        )
      );
      const repairResult = repairResults.find(
        (result) => result.ruleId === `junction_fk:${field.id().toString()}:foreign`
      );
      expect(repairResult?.status).toBe('success');
      expect(repairResult?.outcome).toBe('repaired');

      const orphanRows = await sql
        .raw<{
          cnt: string;
        }>(
          `SELECT count(*)::text AS cnt FROM ${TEST_SCHEMA}.${junctionTableName} WHERE "${foreignKeyName}" = 'missing_target_001'`
        )
        .execute(db);
      expect(orphanRows.rows[0]?.cnt).toBe('0');
      expect(await constraintExists(junctionTableName, `fk_${foreignKeyName}`)).toBe(true);
    });

    it('should repair generated-column metadata drift for stored columns', async () => {
      const tableName = 'test_schema_repair_generated_meta';
      await createTestTable(tableName, [
        '__created_time TIMESTAMPTZ DEFAULT NOW()',
        'created_time_col TIMESTAMPTZ GENERATED ALWAYS AS (__created_time) STORED',
      ]);

      const field = createCreatedTimeFieldWithGeneratedMeta(
        'rpg001',
        'CreatedTime',
        'created_time_col',
        false
      )._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const results = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(
        results.find((result) => result.ruleId === `generated_meta:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      expect(checkResults.every((result) => result.status === 'success')).toBe(true);
    });

    it('should repair a many-one link FK index that is incorrectly unique', async () => {
      const sourceTableName = createValidTableId('src_many_one_unique_idx');
      const targetTableName = createValidTableId('tgt_many_one_unique_idx');
      const fkColumnName = '__fk_many_one_unique_idx';
      const indexRuleName = `index_${fkColumnName}`;

      await createTestTable(targetTableName);
      await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);
      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${sourceTableName}
           ADD CONSTRAINT "${indexRuleName}" UNIQUE ("${fkColumnName}")`
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'rpuniqueidx1',
        name: 'ManyOne Link',
        dbFieldName: 'link_value',
        relationship: 'manyOne',
        foreignTableId: targetTableName,
        fkHostTableName: sourceTableName,
        selfKeyName: '__id',
        foreignKeyName: fkColumnName,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);
      const ruleId = `index:${field.id().toString()}:${fkColumnName}`;

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const initialCheckResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const initialIndexResult = initialCheckResults.find((result) => result.ruleId === ruleId);

      expect(initialIndexResult?.status).toBe('warn');
      expect(initialIndexResult?.details).toMatchObject({
        missing: [`non-unique index ${indexRuleName}`],
        extra: [`unique constraint or index ${indexRuleName}`],
      });
      await expect(constraintExists(sourceTableName, indexRuleName)).resolves.toBe(true);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId)
      );
      const repairResult = repairResults.find((result) => result.ruleId === ruleId);

      expect(repairResult?.status).toBe('success');
      expect(repairResult?.outcome).toBe('repaired');
      await expect(constraintExists(sourceTableName, indexRuleName)).resolves.toBe(false);

      const repairedIndex = (
        await introspector.getIndex(TEST_SCHEMA, indexRuleName)
      )._unsafeUnwrap();
      expect(repairedIndex).toMatchObject({
        columnNames: [fkColumnName],
        isUnique: false,
      });

      const repairedCheckResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      expect(repairedCheckResults.find((result) => result.ruleId === ruleId)?.status).toBe(
        'success'
      );
    });

    it.each([
      {
        label: 'manyOne',
        relationship: 'manyOne' as const,
        fieldSeed: 'rplink_many_one',
        fkColumnName: '__fk_many_one',
        expectUnique: false,
      },
      {
        label: 'oneOne',
        relationship: 'oneOne' as const,
        fieldSeed: 'rplink_one_one',
        fkColumnName: '__fk_one_one',
        expectUnique: true,
      },
    ])(
      'should repair a dropped FK column and backfill persisted link values for $label links',
      async ({ fieldSeed, relationship, fkColumnName, expectUnique }) => {
        const sourceTableName = createValidTableId(`src_${fieldSeed}`);
        const targetTableName = createValidTableId(`tgt_${fieldSeed}`);

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `${fkColumnName} TEXT`]);

        await sql
          .raw(
            `
            INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id)
            VALUES ('rec_target_a'), ('rec_target_b')
          `
          )
          .execute(db);
        await sql
          .raw(
            `
            INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value, "${fkColumnName}")
            VALUES
              ('rec_source_a', '{"id":"rec_target_a","title":"Target A"}'::jsonb, 'rec_target_a'),
              ('rec_source_b', '{"id":"rec_target_b","title":"Target B"}'::jsonb, 'rec_target_b')
          `
          )
          .execute(db);

        const field = createRealLinkField({
          id: fieldSeed,
          name: `${relationship} Link`,
          dbFieldName: 'link_value',
          relationship,
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${sourceTableName} DROP COLUMN "${fkColumnName}" CASCADE`
          )
          .execute(db);

        const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
        const repairResults = await collectFinalRepairResults(
          repairer.repairField(table, field.id().toString())
        );

        expect(
          repairResults.find((result) => result.ruleId === `fk_column:${field.id().toString()}`)
            ?.outcome
        ).toBe('repaired');

        const repairedRows = await sql<{ record_id: string; fk_value: string | null }>`
          SELECT __id AS record_id, ${sql.id(fkColumnName)} AS fk_value
          FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
          ORDER BY __id
        `.execute(db);

        expect(repairedRows.rows).toEqual([
          { record_id: 'rec_source_a', fk_value: 'rec_target_a' },
          { record_id: 'rec_source_b', fk_value: 'rec_target_b' },
        ]);

        const sourceRows = await sql<{ record_id: string; link_value: unknown }>`
          SELECT __id AS record_id, link_value
          FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
          ORDER BY __id
        `.execute(db);

        expect(sourceRows.rows).toEqual([
          {
            record_id: 'rec_source_a',
            link_value: { id: 'rec_target_a', title: 'Target A' },
          },
          {
            record_id: 'rec_source_b',
            link_value: { id: 'rec_target_b', title: 'Target B' },
          },
        ]);

        const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
        const checkResults = await collectFinalResults(
          checker.checkField(table, field.id().toString())
        );

        expect(
          checkResults.find((result) => result.ruleId === `fk_column:${field.id().toString()}`)
            ?.status
        ).toBe('success');
        expect(
          checkResults.find(
            (result) => result.ruleId === `fk:${field.id().toString()}:${fkColumnName}`
          )?.status
        ).toBe('success');

        const expectedIndexRuleId = expectUnique
          ? `unique_index:${field.id().toString()}:${fkColumnName}`
          : `index:${field.id().toString()}:${fkColumnName}`;
        expect(checkResults.find((result) => result.ruleId === expectedIndexRuleId)?.status).toBe(
          'success'
        );
      }
    );

    it('should repair the FK host column for two-way oneMany links from the source link JSON copy', async () => {
      const sourceTableName = createValidTableId('src_one_many_two_way');
      const targetTableName = createValidTableId('tgt_one_many_two_way');
      const hostFkColumnName = '__fk_one_many_host';

      await createTestTable(sourceTableName, ['link_value JSONB']);
      await createTestTable(targetTableName, [`${hostFkColumnName} TEXT`]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
          VALUES
            ('rec_source_a', '[{"id":"rec_target_a","title":"Target A"},{"id":"rec_target_b","title":"Target B"}]'::jsonb),
            ('rec_source_b', '[{"id":"rec_target_c","title":"Target C"}]'::jsonb)
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id, "${hostFkColumnName}")
          VALUES
            ('rec_target_a', 'rec_source_a'),
            ('rec_target_b', 'rec_source_a'),
            ('rec_target_c', 'rec_source_b')
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'rplink_one_many_two_way',
        name: 'OneMany Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: targetTableName,
        fkHostTableName: targetTableName,
        selfKeyName: hostFkColumnName,
        foreignKeyName: '__id',
        isOneWay: false,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);

      await sql
        .raw(
          `ALTER TABLE ${TEST_SCHEMA}.${targetTableName} DROP COLUMN "${hostFkColumnName}" CASCADE`
        )
        .execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `fk_column:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const repairedRows = await sql<{ record_id: string; fk_value: string | null }>`
        SELECT __id AS record_id, ${sql.id(hostFkColumnName)} AS fk_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(targetTableName)}
        ORDER BY __id
      `.execute(db);

      expect(repairedRows.rows).toEqual([
        { record_id: 'rec_target_a', fk_value: 'rec_source_a' },
        { record_id: 'rec_target_b', fk_value: 'rec_source_a' },
        { record_id: 'rec_target_c', fk_value: 'rec_source_b' },
      ]);

      const sourceRows = await sql<{ record_id: string; link_value: unknown }>`
        SELECT __id AS record_id, link_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
        ORDER BY __id
      `.execute(db);

      expect(sourceRows.rows).toEqual([
        {
          record_id: 'rec_source_a',
          link_value: [
            { id: 'rec_target_a', title: 'Target A' },
            { id: 'rec_target_b', title: 'Target B' },
          ],
        },
        {
          record_id: 'rec_source_b',
          link_value: [{ id: 'rec_target_c', title: 'Target C' }],
        },
      ]);

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      expect(
        checkResults.find(
          (result) => result.ruleId === `fk:${field.id().toString()}:${hostFkColumnName}`
        )?.status
      ).toBe('success');
      expect(
        checkResults.find(
          (result) => result.ruleId === `index:${field.id().toString()}:${hostFkColumnName}`
        )?.status
      ).toBe('success');
    });

    it('should repair a dropped junction table and backfill one-way oneMany link rows', async () => {
      const sourceTableName = createValidTableId('src_one_many_one_way');
      const targetTableName = createValidTableId('tgt_one_many_one_way');
      const junctionTableName = 'junction_one_many_one_way';
      const selfKeyName = '__fk_one_way_self';
      const foreignKeyName = '__fk_one_way_foreign';

      await createTestTable(sourceTableName, ['link_value JSONB']);
      await createTestTable(targetTableName);
      await createExplicitTestTable(junctionTableName, [
        '__id SERIAL PRIMARY KEY',
        `${selfKeyName} TEXT`,
        `${foreignKeyName} TEXT`,
      ]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
          VALUES
            ('rec_source_a', '[{"id":"rec_target_a","title":"Target A"},{"id":"rec_target_b","title":"Target B"}]'::jsonb)
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id)
          VALUES ('rec_target_a'), ('rec_target_b')
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${junctionTableName} (${selfKeyName}, ${foreignKeyName})
          VALUES ('rec_source_a', 'rec_target_a'), ('rec_source_a', 'rec_target_b')
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'rplink_one_many_one_way',
        name: 'OneWay OneMany Link',
        dbFieldName: 'link_value',
        relationship: 'oneMany',
        foreignTableId: targetTableName,
        fkHostTableName: junctionTableName,
        selfKeyName,
        foreignKeyName,
        isOneWay: true,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);

      await sql.raw(`DROP TABLE ${TEST_SCHEMA}.${junctionTableName}`).execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `junction_table:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const junctionRows = await sql<{ self_id: string; foreign_id: string }>`
        SELECT ${sql.id(selfKeyName)} AS self_id, ${sql.id(foreignKeyName)} AS foreign_id
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(junctionTableName)}
        ORDER BY ${sql.id(selfKeyName)}, ${sql.id(foreignKeyName)}
      `.execute(db);

      expect(junctionRows.rows).toEqual([
        { self_id: 'rec_source_a', foreign_id: 'rec_target_a' },
        { self_id: 'rec_source_a', foreign_id: 'rec_target_b' },
      ]);

      const sourceRows = await sql<{ link_value: unknown }>`
        SELECT link_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
        WHERE __id = 'rec_source_a'
      `.execute(db);

      expect(sourceRows.rows[0]?.link_value).toEqual([
        { id: 'rec_target_a', title: 'Target A' },
        { id: 'rec_target_b', title: 'Target B' },
      ]);
    });

    it('should repair a dropped junction table and backfill manyMany link rows with order', async () => {
      const sourceTableName = createValidTableId('src_many_many_repair');
      const targetTableName = createValidTableId('tgt_many_many_repair');
      const junctionTableName = 'junction_many_many_repair';
      const selfKeyName = '__fk_many_many_self';
      const foreignKeyName = '__fk_many_many_foreign';

      await createTestTable(sourceTableName, ['link_value JSONB']);
      await createTestTable(targetTableName);
      await createExplicitTestTable(junctionTableName, [
        '__id SERIAL PRIMARY KEY',
        `${selfKeyName} TEXT`,
        `${foreignKeyName} TEXT`,
        '__order DOUBLE PRECISION',
      ]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
          VALUES
            ('rec_source_a', '[{"id":"rec_target_b","title":"Target B"},{"id":"rec_target_a","title":"Target A"}]'::jsonb)
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id)
          VALUES ('rec_target_a'), ('rec_target_b')
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${junctionTableName} (${selfKeyName}, ${foreignKeyName}, "__order")
          VALUES ('rec_source_a', 'rec_target_b', 1), ('rec_source_a', 'rec_target_a', 2)
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'rplink_many_many',
        name: 'ManyMany Link',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableName,
        fkHostTableName: junctionTableName,
        selfKeyName,
        foreignKeyName,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const table = createTableAggregate(sourceTableName, field);

      await sql.raw(`DROP TABLE ${TEST_SCHEMA}.${junctionTableName}`).execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `junction_table:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const junctionRows = await sql<{ self_id: string; foreign_id: string; order_value: number }>`
        SELECT
          ${sql.id(selfKeyName)} AS self_id,
          ${sql.id(foreignKeyName)} AS foreign_id,
          "__order" AS order_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(junctionTableName)}
        ORDER BY "__order"
      `.execute(db);

      expect(junctionRows.rows).toEqual([
        { self_id: 'rec_source_a', foreign_id: 'rec_target_b', order_value: 1 },
        { self_id: 'rec_source_a', foreign_id: 'rec_target_a', order_value: 2 },
      ]);

      const sourceRows = await sql<{ link_value: unknown }>`
        SELECT link_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
        WHERE __id = 'rec_source_a'
      `.execute(db);

      expect(sourceRows.rows[0]?.link_value).toEqual([
        { id: 'rec_target_b', title: 'Target B' },
        { id: 'rec_target_a', title: 'Target A' },
      ]);
    });

    it('should not backfill a repaired junction table from an ambiguous shared link value column', async () => {
      const sourceTableName = createValidTableId('src_many_many_ambiguous');
      const targetTableName = createValidTableId('tgt_many_many_ambiguous');
      const junctionTableName = 'junction_many_many_ambiguous';
      const selfKeyName = '__fk_many_many_ambiguous_self';
      const foreignKeyName = '__fk_many_many_ambiguous_foreign';

      await createTestTable(sourceTableName, ['link_value JSONB']);
      await createTestTable(targetTableName);
      await createExplicitTestTable(junctionTableName, [
        '__id SERIAL PRIMARY KEY',
        `${selfKeyName} TEXT`,
        `${foreignKeyName} TEXT`,
        '__order DOUBLE PRECISION',
      ]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
          VALUES ('rec_source_a', '[{"id":"rec_target_a","title":"Target A"}]'::jsonb)
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id)
          VALUES ('rec_target_a')
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: 'ambiguousA',
        name: 'ManyMany Ambiguous Link',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableName,
        fkHostTableName: junctionTableName,
        selfKeyName,
        foreignKeyName,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const otherField = createRealLinkField({
        id: 'otherLinkB',
        name: 'Other Link',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableName,
        fkHostTableName: junctionTableName,
        selfKeyName,
        foreignKeyName,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const table = createTableAggregateWithId(
        createValidTableId(`table_${sourceTableName}`),
        sourceTableName,
        [field, otherField]
      );
      const sourceTableId = table.id().toString();

      await sql`
        INSERT INTO field (id, name, type, table_id, db_field_name)
        VALUES
          (${field.id().toString()}, 'ManyMany Ambiguous Link', 'link', ${sourceTableId}, 'link_value'),
          (${otherField.id().toString()}, 'Other Link', 'link', ${sourceTableId}, 'link_value')
      `.execute(db);

      await sql.raw(`DROP TABLE ${TEST_SCHEMA}.${junctionTableName}`).execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(table, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `junction_table:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const junctionRows = await sql<{ self_id: string; foreign_id: string }>`
        SELECT
          ${sql.id(selfKeyName)} AS self_id,
          ${sql.id(foreignKeyName)} AS foreign_id
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(junctionTableName)}
      `.execute(db);

      expect(junctionRows.rows).toEqual([]);

      await sql`DELETE FROM field WHERE table_id = ${sourceTableId}`.execute(db);
    });

    it('should preserve FK-backed link values after repair and computed backfill', async () => {
      const sourceTableName = createValidTableId('src_fk_recompute');
      const targetTableName = createValidTableId('tgt_fk_recompute');
      const fkColumnName = '__fk_recompute_link';
      const fieldSeed = 'rpfkrecompute';
      const lookupFieldId = createValidFieldId(`lookup_${fieldSeed}`);

      await createTestTable(targetTableName, [
        '__version INTEGER DEFAULT 1',
        '__auto_number INTEGER',
        'title_col TEXT',
      ]);
      await createTestTable(sourceTableName, [
        '__version INTEGER DEFAULT 1',
        'link_value JSONB',
        `"${fkColumnName}" TEXT`,
      ]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id, __auto_number, title_col)
          VALUES ('rec_target_a', 1, 'Target A'), ('rec_target_b', 2, 'Target B')
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value, "${fkColumnName}")
          VALUES
            ('rec_source_a', '{"id":"rec_target_a","title":"Target A"}'::jsonb, 'rec_target_a'),
            ('rec_source_b', '{"id":"rec_target_b","title":"Target B"}'::jsonb, 'rec_target_b')
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: fieldSeed,
        name: 'FK Recompute Link',
        dbFieldName: 'link_value',
        relationship: 'manyOne',
        foreignTableId: targetTableName,
        fkHostTableName: `${TEST_SCHEMA}.${sourceTableName}`,
        selfKeyName: '__id',
        foreignKeyName: fkColumnName,
        hasOrderColumn: false,
      })._unsafeUnwrap();
      const titleField = createRealFieldWithFieldId(
        lookupFieldId,
        'Title',
        'title_col'
      )._unsafeUnwrap();
      const sourceTable = createTableAggregateWithId(sourceTableName, sourceTableName, [field]);
      const targetTable = createTableAggregateWithId(
        targetTableName,
        targetTableName,
        [titleField],
        titleField.id()
      );

      await sql
        .raw(`ALTER TABLE ${TEST_SCHEMA}.${sourceTableName} DROP COLUMN "${fkColumnName}" CASCADE`)
        .execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(sourceTable, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `fk_column:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const backfillService = createComputedBackfillService([targetTable]);
      const backfillResult = await backfillService.backfillMany({} as never, {
        table: sourceTable,
        fields: [field],
      });

      expect(backfillResult.isOk()).toBe(true);

      const sourceRows = await sql<{ record_id: string; link_value: unknown }>`
        SELECT __id AS record_id, link_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
        ORDER BY __id
      `.execute(db);

      expect(sourceRows.rows).toEqual([
        {
          record_id: 'rec_source_a',
          link_value: { id: 'rec_target_a', title: 'Target A' },
        },
        {
          record_id: 'rec_source_b',
          link_value: { id: 'rec_target_b', title: 'Target B' },
        },
      ]);

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(sourceTable, field.id().toString())
      );
      expect(
        checkResults.find((result) => result.ruleId === `fk_column:${field.id().toString()}`)
          ?.status
      ).toBe('success');
      expect(
        checkResults.find(
          (result) => result.ruleId === `fk:${field.id().toString()}:${fkColumnName}`
        )?.status
      ).toBe('success');
    });

    it('should preserve junction-backed link values after repair and computed backfill', async () => {
      const sourceTableName = createValidTableId('src_junction_recompute');
      const targetTableName = createValidTableId('tgt_junction_recompute');
      const junctionTableName = 'junction_recompute_link';
      const selfKeyName = '__fk_recompute_self';
      const foreignKeyName = '__fk_recompute_foreign';
      const fieldSeed = 'rpjctrecompute';
      const lookupFieldId = createValidFieldId(`lookup_${fieldSeed}`);

      await createTestTable(sourceTableName, ['__version INTEGER DEFAULT 1', 'link_value JSONB']);
      await createTestTable(targetTableName, [
        '__version INTEGER DEFAULT 1',
        '__auto_number INTEGER',
        'title_col TEXT',
      ]);
      await createExplicitTestTable(junctionTableName, [
        '__id SERIAL PRIMARY KEY',
        `"${selfKeyName}" TEXT`,
        `"${foreignKeyName}" TEXT`,
        '__order DOUBLE PRECISION',
      ]);

      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
          VALUES
            ('rec_source_a', '[{"id":"rec_target_b","title":"Target B"},{"id":"rec_target_a","title":"Target A"}]'::jsonb)
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id, __auto_number, title_col)
          VALUES ('rec_target_a', 1, 'Target A'), ('rec_target_b', 2, 'Target B')
        `
        )
        .execute(db);
      await sql
        .raw(
          `
          INSERT INTO ${TEST_SCHEMA}.${junctionTableName} ("${selfKeyName}", "${foreignKeyName}", "__order")
          VALUES ('rec_source_a', 'rec_target_b', 1), ('rec_source_a', 'rec_target_a', 2)
        `
        )
        .execute(db);

      const field = createRealLinkField({
        id: fieldSeed,
        name: 'Junction Recompute Link',
        dbFieldName: 'link_value',
        relationship: 'manyMany',
        foreignTableId: targetTableName,
        fkHostTableName: `${TEST_SCHEMA}.${junctionTableName}`,
        selfKeyName,
        foreignKeyName,
        hasOrderColumn: true,
      })._unsafeUnwrap();
      const titleField = createRealFieldWithFieldId(
        lookupFieldId,
        'Title',
        'title_col'
      )._unsafeUnwrap();
      const sourceTable = createTableAggregateWithId(sourceTableName, sourceTableName, [field]);
      const targetTable = createTableAggregateWithId(
        targetTableName,
        targetTableName,
        [titleField],
        titleField.id()
      );

      await sql.raw(`DROP TABLE ${TEST_SCHEMA}.${junctionTableName}`).execute(db);

      const repairer = createSchemaRepairer({ db, introspector, schema: TEST_SCHEMA });
      const repairResults = await collectFinalRepairResults(
        repairer.repairField(sourceTable, field.id().toString())
      );

      expect(
        repairResults.find((result) => result.ruleId === `junction_table:${field.id().toString()}`)
          ?.outcome
      ).toBe('repaired');

      const backfillService = createComputedBackfillService([targetTable]);
      const backfillResult = await backfillService.backfillMany({} as never, {
        table: sourceTable,
        fields: [field],
      });

      expect(backfillResult.isOk()).toBe(true);

      const sourceRows = await sql<{ link_value: unknown }>`
        SELECT link_value
        FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
        WHERE __id = 'rec_source_a'
      `.execute(db);

      expect(sourceRows.rows[0]?.link_value).toEqual([
        { id: 'rec_target_b', title: 'Target B' },
        { id: 'rec_target_a', title: 'Target A' },
      ]);

      const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
      const checkResults = await collectFinalResults(
        checker.checkField(sourceTable, field.id().toString())
      );
      expect(
        checkResults.find((result) => result.ruleId === `junction_table:${field.id().toString()}`)
          ?.status
      ).toBe('success');
      expect(
        checkResults.find((result) => result.ruleId === `junction_fk:${field.id().toString()}:self`)
          ?.status
      ).toBe('success');
      expect(
        checkResults.find(
          (result) => result.ruleId === `junction_fk:${field.id().toString()}:foreign`
        )?.status
      ).toBe('success');
    });

    it('should repair a single reference rule using a checker-provided rule id', async () => {
      const tableName = 'test_schema_repair_rule';
      await createTestTable(tableName, ['lookup_col TEXT']);

      const field = createLookupField('rpr001', 'Lookup', 'lookup_col')._unsafeUnwrap();
      const table = createTableAggregate(tableName, field);
      const checker = createSchemaChecker({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });

      const checkResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const ruleId = checkResults.find(
        (result) =>
          result.ruleId ===
          `reference:${field.id().toString()}:${createValidFieldId('lookup_rpr001')}`
      )?.ruleId;

      expect(ruleId).toBeDefined();

      const repairer = createSchemaRepairer({
        db,
        introspector,
        schema: TEST_SCHEMA,
      });
      const repairResults = await collectFinalRepairResults(
        repairer.repairRule(table, field.id().toString(), ruleId!)
      );

      expect(repairResults).toHaveLength(1);
      expect(repairResults[0].status).toBe('success');
      expect(repairResults[0].outcome).toBe('repaired');
      expect(repairResults[0].ruleId).toBe(ruleId);

      const repairedCheckResults = await collectFinalResults(
        checker.checkField(table, field.id().toString())
      );
      const repairedRule = repairedCheckResults.find((result) => result.ruleId === ruleId);
      expect(repairedRule?.status).toBe('success');
    });

    describe('rule-specific auto repair coverage', () => {
      it('should repair a missing system column through repairRule', async () => {
        const tableName = 'test_schema_system_column_rule';
        await createExplicitTestTable(tableName, [
          '__id TEXT NOT NULL UNIQUE',
          '__auto_number SERIAL PRIMARY KEY',
          '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
          '__created_by TEXT NOT NULL',
          '__last_modified_by TEXT',
          '__version INTEGER NOT NULL',
          'name_col TEXT',
        ]);

        const field = createRealField('syscol001', 'Name', 'name_col')._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: SYSTEM_RULE_FIELD_ID,
          ruleId: 'system_column:__last_modified_time',
        });
      });

      it('should repair a missing system NOT NULL constraint through repairRule', async () => {
        const tableName = 'test_schema_system_not_null_rule';
        await createExplicitTestTable(tableName, [
          '__id TEXT NOT NULL UNIQUE',
          '__auto_number SERIAL PRIMARY KEY',
          '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
          '__last_modified_time TIMESTAMPTZ',
          '__created_by TEXT NOT NULL',
          '__last_modified_by TEXT',
          '__version INTEGER',
          'name_col TEXT',
        ]);

        const field = createRealField('sysnn001', 'Name', 'name_col')._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: SYSTEM_RULE_FIELD_ID,
          ruleId: 'system_not_null:__version',
        });
      });

      it('should repair a missing system default through repairRule', async () => {
        const tableName = 'test_schema_system_default_rule';
        await createExplicitTestTable(tableName, [
          '__id TEXT NOT NULL UNIQUE',
          '__auto_number SERIAL PRIMARY KEY',
          '__created_time TIMESTAMPTZ NOT NULL',
          '__last_modified_time TIMESTAMPTZ',
          '__created_by TEXT NOT NULL',
          '__last_modified_by TEXT',
          '__version INTEGER NOT NULL',
          'name_col TEXT',
        ]);

        const field = createRealField('sysdef001', 'Name', 'name_col')._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: SYSTEM_RULE_FIELD_ID,
          ruleId: 'system_default:__created_time',
        });
      });

      it('should repair a missing optional column unique rule through repairRule', async () => {
        const tableName = 'test_schema_column_unique_rule';
        await createTestTable(tableName, ['email_col TEXT']);

        const field = createRealField('coluniq01', 'Email', 'email_col', {
          unique: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `column_unique:${field.id().toString()}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair a missing NOT NULL rule through repairRule', async () => {
        const tableName = 'test_schema_not_null_rule';
        await createTestTable(tableName, ['name_col TEXT']);

        const field = createRealField('notnull01', 'Name', 'name_col', {
          notNull: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `not_null:${field.id().toString()}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair a missing generated column through repairRule', async () => {
        const tableName = 'test_schema_generated_column_rule';
        await createTestTable(tableName, ['__created_time TIMESTAMPTZ DEFAULT NOW()']);

        const field = createCreatedTimeFieldWithGeneratedMeta(
          'gencol01',
          'CreatedTime',
          'created_time_col',
          true
        )._unsafeUnwrap();
        const table = createTableAggregate(tableName, field);

        await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'CreatedTime', '{}') ON CONFLICT (id) DO NOTHING`.execute(
          db
        );

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `generated_column:${field.id().toString()}`,
        });
      });

      it('should repair a missing link value column through repairRule', async () => {
        const sourceTableName = createValidTableId('src_link_value_rule');
        const targetTableName = createValidTableId('tgt_link_value_rule');

        await createTestTable(sourceTableName);
        await createTestTable(targetTableName);

        const field = createRealLinkField({
          id: 'lnkval001',
          name: 'Link Value Rule',
          dbFieldName: 'link_value',
          relationship: 'oneMany',
          foreignTableId: targetTableName,
          fkHostTableName: 'junction_link_value_rule',
          selfKeyName: '__fk_link_value_self',
          foreignKeyName: '__fk_link_value_foreign',
          isOneWay: true,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `link_value_column:${field.id().toString()}`,
        });
      });

      it('should repair a missing foreign key column through repairRule', async () => {
        const sourceTableName = createValidTableId('src_fk_column_rule');
        const targetTableName = createValidTableId('tgt_fk_column_rule');
        const fkColumnName = '__fk_column_rule';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB']);
        await sql
          .raw(
            `
            INSERT INTO ${TEST_SCHEMA}.${sourceTableName} (__id, link_value)
            VALUES ('rec_source_a', '{"id":"rec_target_a","title":"Target A"}'::jsonb)
          `
          )
          .execute(db);
        await sql
          .raw(
            `
            INSERT INTO ${TEST_SCHEMA}.${targetTableName} (__id)
            VALUES ('rec_target_a')
          `
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'fkcol001',
          name: 'FK Column Rule',
          dbFieldName: 'link_value',
          relationship: 'manyOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `fk_column:${field.id().toString()}`,
          expectedStatus: 'warn',
          verifyAfterRepair: async () => {
            const rows = await sql<{ fk_value: string | null }>`
              SELECT ${sql.id(fkColumnName)} AS fk_value
              FROM ${sql.id(TEST_SCHEMA)}.${sql.id(sourceTableName)}
              WHERE __id = 'rec_source_a'
            `.execute(db);

            expect(rows.rows[0]?.fk_value).toBe('rec_target_a');
          },
        });
      });

      it('should repair a missing index rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_index_rule');
        const targetTableName = createValidTableId('tgt_index_rule');
        const fkColumnName = '__fk_index_rule';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);

        const field = createRealLinkField({
          id: 'index001',
          name: 'Index Rule',
          dbFieldName: 'link_value',
          relationship: 'manyOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `index:${field.id().toString()}:${fkColumnName}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair a missing unique index rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_unique_index_rule');
        const targetTableName = createValidTableId('tgt_unique_index_rule');
        const fkColumnName = '__fk_unique_index_rule';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);

        const field = createRealLinkField({
          id: 'uidxrl01',
          name: 'Unique Index Rule',
          dbFieldName: 'link_value',
          relationship: 'oneOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `unique_index:${field.id().toString()}:${fkColumnName}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair an existing non-unique index rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_non_unique_index_rule');
        const targetTableName = createValidTableId('tgt_non_unique_index_rule');
        const fkColumnName = '__fk_non_unique_index_rule';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);
        await sql
          .raw(
            `CREATE INDEX index_${fkColumnName} ON ${TEST_SCHEMA}.${sourceTableName}("${fkColumnName}")`
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'nuidx01',
          name: 'Non Unique Index Rule',
          dbFieldName: 'link_value',
          relationship: 'oneOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `unique_index:${field.id().toString()}:${fkColumnName}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair a missing foreign key constraint rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_foreign_key_rule');
        const targetTableName = createValidTableId('tgt_foreign_key_rule');
        const fkColumnName = '__fk_foreign_key_rule';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);

        const field = createRealLinkField({
          id: 'fkcnst01',
          name: 'Foreign Key Rule',
          dbFieldName: 'link_value',
          relationship: 'manyOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `fk:${field.id().toString()}:${fkColumnName}`,
          expectedStatus: 'warn',
        });
      });

      it('should repair a missing order column rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_order_rule');
        const targetTableName = createValidTableId('tgt_order_rule');
        const fkColumnName = '__fk_order_rule';
        const orderColumnName = '__fk_order_rule_order';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, ['link_value JSONB', `"${fkColumnName}" TEXT`]);

        const field = createRealLinkField({
          id: 'order001',
          name: 'Order Rule',
          dbFieldName: 'link_value',
          relationship: 'manyOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `order_column:${field.id().toString()}`,
          verifyAfterRepair: async () => {
            const column = await introspector.getColumn(
              TEST_SCHEMA,
              sourceTableName,
              orderColumnName
            );
            expect(column._unsafeUnwrap()).toBeTruthy();
          },
        });
      });

      it('should repair missing field metadata through repairRule', async () => {
        const sourceTableName = createValidTableId('src_field_meta_rule');
        const targetTableName = createValidTableId('tgt_field_meta_rule');
        const fkColumnName = '__fk_field_meta_rule';
        const orderColumnName = '__fk_field_meta_rule_order';

        await createTestTable(targetTableName);
        await createTestTable(sourceTableName, [
          'link_value JSONB',
          `"${fkColumnName}" TEXT`,
          `"${orderColumnName}" DOUBLE PRECISION`,
        ]);

        const field = createRealLinkField({
          id: 'fldmeta01',
          name: 'Field Meta Rule',
          dbFieldName: 'link_value',
          relationship: 'manyOne',
          foreignTableId: targetTableName,
          fkHostTableName: sourceTableName,
          selfKeyName: '__id',
          foreignKeyName: fkColumnName,
          hasOrderColumn: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await sql`INSERT INTO field (id, name, meta) VALUES (${field.id().toString()}, 'Field Meta Rule', '{}') ON CONFLICT (id) DO UPDATE SET meta = '{}'`.execute(
          db
        );

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `field_meta:${field.id().toString()}`,
          verifyAfterRepair: async () => {
            const record = await sql<{ meta: string | Record<string, unknown> }>`
              SELECT meta
              FROM field
              WHERE id = ${field.id().toString()}
            `.execute(db);
            const meta =
              typeof record.rows[0]?.meta === 'string'
                ? JSON.parse(record.rows[0].meta)
                : record.rows[0]?.meta;

            expect(meta).toMatchObject({ hasOrderColumn: true });
          },
        });
      });

      it('should repair a missing junction table unique rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_junction_unique_rule');
        const targetTableName = createValidTableId('tgt_junction_unique_rule');
        const junctionTableName = 'junction_unique_rule';
        const selfKeyName = '__fk_junction_unique_self';
        const foreignKeyName = '__fk_junction_unique_foreign';

        await createTestTable(sourceTableName, ['link_value JSONB']);
        await createTestTable(targetTableName);
        await createExplicitTestTable(junctionTableName, [
          '__id SERIAL PRIMARY KEY',
          `${selfKeyName} TEXT`,
          `${foreignKeyName} TEXT`,
        ]);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${selfKeyName}
             FOREIGN KEY (${selfKeyName}) REFERENCES ${TEST_SCHEMA}.${sourceTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${foreignKeyName}
             FOREIGN KEY (${foreignKeyName}) REFERENCES ${TEST_SCHEMA}.${targetTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'jctuniq01',
          name: 'Junction Unique Rule',
          dbFieldName: 'link_value',
          relationship: 'oneMany',
          foreignTableId: targetTableName,
          fkHostTableName: junctionTableName,
          selfKeyName,
          foreignKeyName,
          isOneWay: true,
          hasOrderColumn: false,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `junction_unique:${field.id().toString()}`,
          expectedStatus: 'warn',
        });
      });

      it.each([
        { relationship: 'manyMany' as const, side: 'self', isOneWay: false },
        { relationship: 'oneMany' as const, side: 'foreign', isOneWay: true },
      ])(
        'should repair a missing $side junction index for $relationship links',
        async ({ relationship, side, isOneWay }) => {
          const sourceTableName = createValidTableId('src_junction_index_rule');
          const targetTableName = createValidTableId('tgt_junction_index_rule');
          const junctionTableName = 'junction_index_rule';
          const selfKeyName = '__fk_junction_index_self';
          const foreignKeyName = '__fk_junction_index_foreign';

          await createTestTable(sourceTableName, ['link_value JSONB']);
          await createTestTable(targetTableName);
          await createExplicitTestTable(junctionTableName, [
            '__id SERIAL PRIMARY KEY',
            `${selfKeyName} TEXT`,
            `${foreignKeyName} TEXT`,
            '__order DOUBLE PRECISION',
          ]);
          await sql
            .raw(
              `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT uniq_${selfKeyName}_${foreignKeyName} UNIQUE (${selfKeyName}, ${foreignKeyName})`
            )
            .execute(db);
          await sql
            .raw(
              `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${selfKeyName}
             FOREIGN KEY (${selfKeyName}) REFERENCES ${TEST_SCHEMA}.${sourceTableName}(__id) ON DELETE CASCADE`
            )
            .execute(db);
          await sql
            .raw(
              `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${foreignKeyName}
             FOREIGN KEY (${foreignKeyName}) REFERENCES ${TEST_SCHEMA}.${targetTableName}(__id) ON DELETE CASCADE`
            )
            .execute(db);
          await sql`INSERT INTO ${sql.id(TEST_SCHEMA, sourceTableName)} (__id) VALUES ('source')`.execute(
            db
          );
          await sql`INSERT INTO ${sql.id(TEST_SCHEMA, targetTableName)} (__id) VALUES ('target')`.execute(
            db
          );
          await sql`
          INSERT INTO ${sql.id(TEST_SCHEMA, junctionTableName)}
            (${sql.id(selfKeyName)}, ${sql.id(foreignKeyName)})
          VALUES ('source', 'target')
        `.execute(db);

          const field = createRealLinkField({
            id: 'jctidx001',
            name: 'Junction Index Rule',
            dbFieldName: 'link_value',
            relationship,
            isOneWay,
            foreignTableId: targetTableName,
            fkHostTableName: junctionTableName,
            selfKeyName,
            foreignKeyName,
            hasOrderColumn: true,
          })._unsafeUnwrap();
          const table = createTableAggregate(sourceTableName, field);

          await expectRuleRepairLifecycle({
            table,
            fieldId: field.id().toString(),
            ruleId: `junction_index:${field.id().toString()}:${side}`,
            expectedStatus: 'warn',
            verifyAfterRepair: async () => {
              const columnName = side === 'self' ? selfKeyName : foreignKeyName;
              expect(
                (await introspector.getIndex(TEST_SCHEMA, `index_${columnName}`))._unsafeUnwrap()
              ).toMatchObject({ columnNames: [columnName], isUnique: false });
              const rows = await sql<{ source_id: string; target_id: string }>`
              SELECT ${sql.id(selfKeyName)} AS source_id, ${sql.id(foreignKeyName)} AS target_id
              FROM ${sql.id(TEST_SCHEMA, junctionTableName)}
            `.execute(db);
              expect(rows.rows).toEqual([{ source_id: 'source', target_id: 'target' }]);
              if (relationship === 'oneMany') {
                expect(
                  (
                    await introspector.indexExists(TEST_SCHEMA, `index_${selfKeyName}`)
                  )._unsafeUnwrap()
                ).toBe(false);
                const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });
                const results = await collectFinalResults(
                  checker.checkField(table, field.id().toString())
                );
                expect(
                  results.find(
                    (result) => result.ruleId === `junction_index:${field.id().toString()}:self`
                  )
                ).toBeUndefined();
              }
            },
          });
        }
      );

      it('should repair a missing junction foreign key rule through repairRule', async () => {
        const sourceTableName = createValidTableId('src_junction_fk_rule');
        const targetTableName = createValidTableId('tgt_junction_fk_rule');
        const junctionTableName = 'junction_fk_rule';
        const selfKeyName = '__fk_junction_fk_self';
        const foreignKeyName = '__fk_junction_fk_foreign';

        await createTestTable(sourceTableName, ['link_value JSONB']);
        await createTestTable(targetTableName);
        await createExplicitTestTable(junctionTableName, [
          '__id SERIAL PRIMARY KEY',
          `${selfKeyName} TEXT`,
          `${foreignKeyName} TEXT`,
          '__order DOUBLE PRECISION',
        ]);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT uniq_${selfKeyName}_${foreignKeyName} UNIQUE (${selfKeyName}, ${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${selfKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${selfKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${foreignKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${foreignKeyName}
             FOREIGN KEY (${foreignKeyName}) REFERENCES ${TEST_SCHEMA}.${targetTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'jctfk001',
          name: 'Junction Foreign Key Rule',
          dbFieldName: 'link_value',
          relationship: 'manyMany',
          foreignTableId: targetTableName,
          fkHostTableName: junctionTableName,
          selfKeyName,
          foreignKeyName,
          hasOrderColumn: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `junction_fk:${field.id().toString()}:self`,
          expectedStatus: 'warn',
        });
      });

      it('should accept an equivalent junction foreign key with a legacy constraint name', async () => {
        const sourceTableName = createValidTableId('src_junction_fk_legacy');
        const targetTableName = createValidTableId('tgt_junction_fk_legacy');
        const junctionTableName = 'junction_fk_rule_legacy';
        const selfKeyName = '__fk_junction_fk_legacy_self';
        const foreignKeyName = '__fk_junction_fk_legacy_foreign';

        await createTestTable(sourceTableName, ['link_value JSONB']);
        await createTestTable(targetTableName);
        await createExplicitTestTable(junctionTableName, [
          '__id SERIAL PRIMARY KEY',
          `${selfKeyName} TEXT`,
          `${foreignKeyName} TEXT`,
          '__order DOUBLE PRECISION',
        ]);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT uniq_${selfKeyName}_${foreignKeyName} UNIQUE (${selfKeyName}, ${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${selfKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${selfKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${foreignKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${selfKeyName}
             FOREIGN KEY (${selfKeyName}) REFERENCES ${TEST_SCHEMA}.${sourceTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT legacy_${foreignKeyName}
             FOREIGN KEY (${foreignKeyName}) REFERENCES ${TEST_SCHEMA}.${targetTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'jctfklegacy001',
          name: 'Junction Legacy Foreign Key',
          dbFieldName: 'link_value',
          relationship: 'manyMany',
          foreignTableId: targetTableName,
          fkHostTableName: junctionTableName,
          selfKeyName,
          foreignKeyName,
          hasOrderColumn: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);
        const checker = createSchemaChecker({ db, introspector, schema: TEST_SCHEMA });

        const results = await collectFinalResults(checker.checkField(table, field.id().toString()));

        expect(
          results.find((result) => result.ruleId === `junction_fk:${field.id().toString()}:foreign`)
            ?.status
        ).toBe('success');
      });

      it('should repair a missing junction foreign key when the logical target resolves to a physical table', async () => {
        const sourceTableName = createValidTableId('src_junction_fk_meta');
        const logicalTargetTableId = createValidTableId('logical_junction_fk');
        const physicalTargetTableName = createValidTableId('physical_junction_fk');
        const junctionTableName = 'junction_fk_rule_meta';
        const selfKeyName = '__fk_junction_fk_meta_self';
        const foreignKeyName = '__fk_junction_fk_meta_foreign';

        await createTestTable(sourceTableName, ['link_value JSONB']);
        await createTestTable(physicalTargetTableName);
        await createExplicitTestTable(junctionTableName, [
          '__id SERIAL PRIMARY KEY',
          `${selfKeyName} TEXT`,
          `${foreignKeyName} TEXT`,
          '__order DOUBLE PRECISION',
        ]);
        await sql`
          INSERT INTO table_meta (id, db_table_name, deleted_time)
          VALUES (${logicalTargetTableId}, ${`${TEST_SCHEMA}.${physicalTargetTableName}`}, NULL)
        `.execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT uniq_${selfKeyName}_${foreignKeyName} UNIQUE (${selfKeyName}, ${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${selfKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${selfKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${foreignKeyName} ON ${TEST_SCHEMA}.${junctionTableName}(${foreignKeyName})`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${junctionTableName}
             ADD CONSTRAINT fk_${selfKeyName}
             FOREIGN KEY (${selfKeyName}) REFERENCES ${TEST_SCHEMA}.${sourceTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);

        const field = createRealLinkField({
          id: 'jctfkmeta001',
          name: 'Junction Foreign Key Meta Rule',
          dbFieldName: 'link_value',
          relationship: 'manyMany',
          foreignTableId: logicalTargetTableId,
          fkHostTableName: junctionTableName,
          selfKeyName,
          foreignKeyName,
          hasOrderColumn: true,
        })._unsafeUnwrap();
        const table = createTableAggregate(sourceTableName, field);

        await expectRuleRepairLifecycle({
          table,
          fieldId: field.id().toString(),
          ruleId: `junction_fk:${field.id().toString()}:foreign`,
          expectedStatus: 'warn',
          tableLocationsById: new Map([
            [logicalTargetTableId, { schema: TEST_SCHEMA, tableName: physicalTargetTableName }],
          ]),
        });
      });
    });
  });

  describe('required manyOne link FK action', () => {
    it('uses RESTRICT when the link field is required', () => {
      const field = createRealLinkField({
        id: 'reqmanyone00001',
        name: 'Status',
        dbFieldName: 'Status',
        relationship: 'manyOne',
        foreignTableId: createValidTableId('foreignprofiles'),
        fkHostTableName: `${TEST_SCHEMA}.host_required_link`,
        selfKeyName: '__id',
        foreignKeyName: '__fk_status',
        isOneWay: true,
      })._unsafeUnwrap();
      field.setNotNull(FieldNotNull.required())._unsafeUnwrap();

      const rules = createFieldSchemaRules(field, {
        schema: TEST_SCHEMA,
        tableName: 'host_required_link',
        tableId: 'host_required_link',
      })._unsafeUnwrap();

      const fkRule = rules.find((rule) => rule instanceof ForeignKeyRule) as ForeignKeyRule;
      expect(fkRule).toBeDefined();
      expect(fkRule.description).toContain('ON DELETE RESTRICT');
    });

    it('keeps SET NULL when the link field is optional', () => {
      const field = createRealLinkField({
        id: 'optmanyone00001',
        name: 'Optional Status',
        dbFieldName: 'OptionalStatus',
        relationship: 'manyOne',
        foreignTableId: createValidTableId('foreignprofiles'),
        fkHostTableName: `${TEST_SCHEMA}.host_optional_link`,
        selfKeyName: '__id',
        foreignKeyName: '__fk_optional_status',
        isOneWay: true,
      })._unsafeUnwrap();

      const rules = createFieldSchemaRules(field, {
        schema: TEST_SCHEMA,
        tableName: 'host_optional_link',
        tableId: 'host_optional_link',
      })._unsafeUnwrap();

      const fkRule = rules.find((rule) => rule instanceof ForeignKeyRule) as ForeignKeyRule;
      expect(fkRule).toBeDefined();
      expect(fkRule.description).toContain('ON DELETE SET NULL');
    });

    it('keeps SET NULL for a required two-way oneMany link (FK protects the other side)', () => {
      const field = createRealLinkField({
        id: 'reqonemany00001',
        name: 'Required Children',
        dbFieldName: 'RequiredChildren',
        relationship: 'oneMany',
        foreignTableId: createValidTableId('foreignchildren'),
        fkHostTableName: `${TEST_SCHEMA}.foreign_children_host`,
        selfKeyName: '__fk_required_children',
        foreignKeyName: '__id',
        isOneWay: false,
        symmetricFieldId: createValidFieldId('symmanyone00001'),
      })._unsafeUnwrap();
      field.setNotNull(FieldNotNull.required())._unsafeUnwrap();

      const rules = createFieldSchemaRules(field, {
        schema: TEST_SCHEMA,
        tableName: 'host_required_children',
        tableId: 'host_required_children',
      })._unsafeUnwrap();

      const fkRule = rules.find((rule) => rule instanceof ForeignKeyRule) as ForeignKeyRule;
      expect(fkRule).toBeDefined();
      expect(fkRule.description).toContain('ON DELETE SET NULL');
    });

    it('emits no FK structure rules for the non-hosting side of a two-way oneOne link', () => {
      // The non-hosting side's keyName is `__id`: it does not own a physical FK
      // column, so it must not manage columns, indexes, or constraints on the
      // FK host table (doing so dropped `__id` when this side was deleted).
      const field = createRealLinkField({
        id: 'reqoneonesym001',
        name: 'Required Twin',
        dbFieldName: 'RequiredTwin',
        relationship: 'oneOne',
        foreignTableId: createValidTableId('foreigntwin'),
        fkHostTableName: `${TEST_SCHEMA}.foreign_twin_host`,
        selfKeyName: '__fk_required_twin',
        foreignKeyName: '__id',
        isOneWay: false,
        symmetricFieldId: createValidFieldId('symoneone000001'),
      })._unsafeUnwrap();
      field.setNotNull(FieldNotNull.required())._unsafeUnwrap();

      const rules = createFieldSchemaRules(field, {
        schema: TEST_SCHEMA,
        tableName: 'host_required_twin',
        tableId: 'host_required_twin',
      })._unsafeUnwrap();

      expect(rules.find((rule) => rule instanceof ForeignKeyRule)).toBeUndefined();
      expect(rules.find((rule) => rule instanceof FkColumnRule)).toBeUndefined();
      expect(rules.find((rule) => rule instanceof UniqueIndexRule)).toBeUndefined();
    });
  });

  describe('LinkManyManySharedJunctionRule', () => {
    const createFullSystemTable = async (tableName: string, extraColumns: string[] = []) => {
      await createExplicitTestTable(tableName, [
        '__id TEXT NOT NULL UNIQUE',
        '__auto_number SERIAL PRIMARY KEY',
        '__created_time TIMESTAMPTZ NOT NULL DEFAULT NOW()',
        '__last_modified_time TIMESTAMPTZ',
        '__created_by TEXT NOT NULL',
        '__last_modified_by TEXT',
        '__version INTEGER NOT NULL',
        ...extraColumns,
      ]);
    };

    const seedSplitManyManyFixture = async (params: {
      suffix: string;
      mainTableName: string;
      refTableName: string;
      selfLink?: boolean;
      createMainJunction?: boolean;
      createRefJunction?: boolean;
      mainPairs?: ReadonlyArray<readonly [string, string, number?]>;
      refPairs?: ReadonlyArray<readonly [string, string, number?]>;
    }) => {
      const mainTableId = createValidTableId(`mm_main_${params.suffix}`);
      const refTableId = params.selfLink
        ? mainTableId
        : createValidTableId(`mm_ref_${params.suffix}`);
      const mainFieldId = createValidFieldId(`mm_a_${params.suffix}`);
      const refFieldId = createValidFieldId(`mm_b_${params.suffix}`);
      const mainPrimaryId = createValidFieldId(`mm_pk1_${params.suffix}`);
      const refPrimaryId = createValidFieldId(`mm_pk2_${params.suffix}`);
      const mainJunction = `junction_${mainFieldId}_${refFieldId}`;
      const refJunction = `junction_${refFieldId}_${mainFieldId}`;

      await createFullSystemTable(params.mainTableName, [
        'title TEXT',
        'col_main_link JSONB',
        ...(params.selfLink ? ['col_ref_link JSONB'] : []),
      ]);
      if (!params.selfLink) {
        await createFullSystemTable(params.refTableName, ['title TEXT', 'col_ref_link JSONB']);
      }

      await sql`
        INSERT INTO table_meta (id, base_id, db_table_name, version)
        VALUES (${mainTableId}, ${TEST_SCHEMA}, ${`${TEST_SCHEMA}.${params.mainTableName}`}, 1)
      `.execute(db);
      if (!params.selfLink) {
        await sql`
          INSERT INTO table_meta (id, base_id, db_table_name, version)
          VALUES (${refTableId}, ${TEST_SCHEMA}, ${`${TEST_SCHEMA}.${params.refTableName}`}, 1)
        `.execute(db);
      }

      const mainOptions = {
        relationship: 'manyMany',
        foreignTableId: refTableId,
        lookupFieldId: refPrimaryId,
        symmetricFieldId: refFieldId,
        fkHostTableName: `${TEST_SCHEMA}.${mainJunction}`,
        selfKeyName: `__fk_${refFieldId}`,
        foreignKeyName: `__fk_${mainFieldId}`,
      };
      const refOptions = {
        relationship: 'manyMany',
        foreignTableId: mainTableId,
        lookupFieldId: mainPrimaryId,
        symmetricFieldId: mainFieldId,
        fkHostTableName: `${TEST_SCHEMA}.${refJunction}`,
        selfKeyName: `__fk_${mainFieldId}`,
        foreignKeyName: `__fk_${refFieldId}`,
      };

      await sql`
        INSERT INTO field (id, name, type, options, table_id, db_field_name, db_field_type, is_computed, meta)
        VALUES
          (${mainPrimaryId}, 'Title', 'singleLineText', '{}', ${mainTableId}, 'title', 'TEXT', false, '{}'),
          (${mainFieldId}, 'Related', 'link', ${JSON.stringify(mainOptions)}, ${mainTableId}, 'col_main_link', 'JSONB', false, '{"hasOrderColumn":true}'),
          (${refFieldId}, 'Leaves', 'link', ${JSON.stringify(refOptions)}, ${refTableId}, 'col_ref_link', 'JSONB', true, '{"hasOrderColumn":true}')
      `.execute(db);
      if (!params.selfLink) {
        await sql`
          INSERT INTO field (id, name, type, options, table_id, db_field_name, db_field_type, is_computed, meta)
          VALUES (${refPrimaryId}, 'Title', 'singleLineText', '{}', ${refTableId}, 'title', 'TEXT', false, '{}')
        `.execute(db);
      }

      if (params.createMainJunction !== false) {
        await sql
          .raw(
            `CREATE TABLE ${TEST_SCHEMA}.${mainJunction} (
              __id SERIAL PRIMARY KEY,
              __fk_${refFieldId} TEXT,
              __fk_${mainFieldId} TEXT,
              __order DOUBLE PRECISION,
              CONSTRAINT uniq___fk_${refFieldId}___fk_${mainFieldId} UNIQUE (__fk_${refFieldId}, __fk_${mainFieldId})
            )`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index___fk_${refFieldId} ON ${TEST_SCHEMA}.${mainJunction}(__fk_${refFieldId})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index___fk_${mainFieldId} ON ${TEST_SCHEMA}.${mainJunction}(__fk_${mainFieldId})`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${mainJunction}
             ADD CONSTRAINT fk___fk_${refFieldId} FOREIGN KEY (__fk_${refFieldId}) REFERENCES ${TEST_SCHEMA}.${params.mainTableName}(__id) ON DELETE CASCADE,
             ADD CONSTRAINT fk___fk_${mainFieldId} FOREIGN KEY (__fk_${mainFieldId}) REFERENCES ${TEST_SCHEMA}.${params.refTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);
        for (const [mainRec, refRec, ord = 1] of params.mainPairs ?? []) {
          await sql
            .raw(
              `INSERT INTO ${TEST_SCHEMA}.${mainJunction} (__fk_${refFieldId}, __fk_${mainFieldId}, __order)
               VALUES ('${mainRec}', '${refRec}', ${ord})`
            )
            .execute(db);
        }
      }

      if (params.createRefJunction !== false) {
        await sql
          .raw(
            `CREATE TABLE ${TEST_SCHEMA}.${refJunction} (
              __id SERIAL PRIMARY KEY,
              __fk_${mainFieldId} TEXT,
              __fk_${refFieldId} TEXT,
              __order DOUBLE PRECISION,
              CONSTRAINT uniq___fk_${mainFieldId}___fk_${refFieldId} UNIQUE (__fk_${mainFieldId}, __fk_${refFieldId})
            )`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX IF NOT EXISTS index___fk_${mainFieldId} ON ${TEST_SCHEMA}.${refJunction}(__fk_${mainFieldId})`
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX IF NOT EXISTS index___fk_${refFieldId} ON ${TEST_SCHEMA}.${refJunction}(__fk_${refFieldId})`
          )
          .execute(db);
        await sql
          .raw(
            `ALTER TABLE ${TEST_SCHEMA}.${refJunction}
             ADD CONSTRAINT fk___fk_${mainFieldId} FOREIGN KEY (__fk_${mainFieldId}) REFERENCES ${TEST_SCHEMA}.${params.refTableName}(__id) ON DELETE CASCADE,
             ADD CONSTRAINT fk___fk_${refFieldId} FOREIGN KEY (__fk_${refFieldId}) REFERENCES ${TEST_SCHEMA}.${params.mainTableName}(__id) ON DELETE CASCADE`
          )
          .execute(db);
        for (const [refRec, mainRec, ord = 1] of params.refPairs ?? []) {
          await sql
            .raw(
              `INSERT INTO ${TEST_SCHEMA}.${refJunction} (__fk_${mainFieldId}, __fk_${refFieldId}, __order)
               VALUES ('${refRec}', '${mainRec}', ${ord})`
            )
            .execute(db);
        }
      }

      const mainField = createRealLinkField({
        id: `mm_a_${params.suffix}`,
        name: 'Related',
        dbFieldName: 'col_main_link',
        relationship: 'manyMany',
        foreignTableId: refTableId,
        fkHostTableName: `${TEST_SCHEMA}.${mainJunction}`,
        selfKeyName: `__fk_${refFieldId}`,
        foreignKeyName: `__fk_${mainFieldId}`,
        hasOrderColumn: true,
        symmetricFieldId: refFieldId,
      })._unsafeUnwrap();
      const refField = createRealLinkField({
        id: `mm_b_${params.suffix}`,
        name: 'Leaves',
        dbFieldName: 'col_ref_link',
        relationship: 'manyMany',
        foreignTableId: mainTableId,
        fkHostTableName: `${TEST_SCHEMA}.${refJunction}`,
        selfKeyName: `__fk_${mainFieldId}`,
        foreignKeyName: `__fk_${refFieldId}`,
        hasOrderColumn: true,
        symmetricFieldId: mainFieldId,
      })._unsafeUnwrap();

      await sql`
        INSERT INTO reference (id, to_field_id, from_field_id)
        VALUES
          (${`ref_a_${params.suffix}`}, ${mainFieldId}, ${(mainField as LinkField).lookupFieldId().toString()}),
          (${`ref_b_${params.suffix}`}, ${refFieldId}, ${(refField as LinkField).lookupFieldId().toString()})
      `.execute(db);

      return {
        mainTableId,
        refTableId,
        mainFieldId,
        refFieldId,
        mainPrimaryId,
        refPrimaryId,
        mainJunction,
        refJunction,
        mainField,
        refField,
        cleanupFieldRows: async () => {
          await sql`DELETE FROM field WHERE id IN (${mainFieldId}, ${refFieldId}, ${mainPrimaryId}, ${refPrimaryId})`.execute(
            db
          );
          await sql`DELETE FROM reference WHERE to_field_id IN (${mainFieldId}, ${refFieldId})`.execute(
            db
          );
        },
      };
    };

    const seedRecords = async (tableName: string, ids: ReadonlyArray<string>) => {
      for (const id of ids) {
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${tableName}`)} (__id, __created_by, __version, title)
          VALUES (${id}, 'usrTest', 1, ${id})
        `.execute(db);
      }
    };

    it('accepts reversed unique constraint order on a shared junction table', async () => {
      const sourceTable = 'test_jct_rev_src';
      const targetTable = 'test_jct_rev_dst';
      const junctionTable = 'junction_shared_rev_test';
      await createTestTable(sourceTable);
      await createTestTable(targetTable);
      await sql
        .raw(
          `CREATE TABLE ${TEST_SCHEMA}.${junctionTable} (
            __id SERIAL PRIMARY KEY,
            __fk_a TEXT,
            __fk_b TEXT,
            CONSTRAINT uniq___fk_b___fk_a UNIQUE (__fk_b, __fk_a)
          )`
        )
        .execute(db);

      const linkField = createMockLinkField('jctrev01', 'Reversed Link');
      const junctionRule = new JunctionTableExistsRule(linkField, {
        junctionTable: { schema: TEST_SCHEMA, tableName: junctionTable },
        selfKeyName: '__fk_a',
        foreignKeyName: '__fk_b',
        sourceTable: { schema: TEST_SCHEMA, tableName: sourceTable },
        foreignTable: { schema: TEST_SCHEMA, tableName: targetTable },
      });
      const uniqueRule = new JunctionTableUniqueConstraintRule(
        linkField,
        { schema: TEST_SCHEMA, tableName: junctionTable },
        '__fk_a',
        '__fk_b',
        junctionRule
      );

      const field = createRealField('jctrev01', 'Reversed Link', 'col_link')._unsafeUnwrap();
      const validation = await uniqueRule.isValid(createContext(sourceTable, field));
      expect(validation.isOk()).toBe(true);
      expect(validation._unsafeUnwrap().valid).toBe(true);
    });

    it('returns empty up() and down() statements so normal table/field DDL never emits convergence SQL', () => {
      const field = createRealLinkField({
        id: 'mmupdown01',
        name: 'Links',
        dbFieldName: 'col_links',
        relationship: 'manyMany',
        foreignTableId: createValidTableId('mmupdown_target'),
        fkHostTableName: `${TEST_SCHEMA}.junction_a_b`,
        selfKeyName: '__fk_b',
        foreignKeyName: '__fk_a',
        symmetricFieldId: createValidFieldId('mmupdown02'),
      })._unsafeUnwrap() as LinkField;

      const rule = LinkManyManySharedJunctionRule.forField(field)!;
      expect(rule).toBeDefined();
      const ctx = createContext('mm_updown_src', field);
      expect(rule.up(ctx)._unsafeUnwrap()).toEqual([]);
      expect(rule.down(ctx)._unsafeUnwrap()).toEqual([]);
    });

    it('detects undiverged split junctions, respects dryRun, converges to canonical junction, and leaves both tables valid', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'ident01',
        mainTableName: 'mm_ident_main',
        refTableName: 'mm_ident_ref',
      });
      try {
        await seedRecords('mm_ident_main', ['recMain1', 'recMain2']);
        await seedRecords('mm_ident_ref', ['recRef1', 'recRef2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.mainJunction} (__fk_${fixture.refFieldId}, __fk_${fixture.mainFieldId}, __order)
             VALUES ('recMain1', 'recRef1', 1), ('recMain2', 'recRef2', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.refJunction} (__fk_${fixture.mainFieldId}, __fk_${fixture.refFieldId}, __order)
             VALUES ('recRef1', 'recMain1', 1), ('recRef2', 'recMain2', 1)`
          )
          .execute(db);

        const mainPrimary = createRealField('mm_pk1_ident01', 'Title', 'title')._unsafeUnwrap();
        const refPrimary = createRealField('mm_pk2_ident01', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_ident_main',
          [mainPrimary, fixture.mainField],
          mainPrimary.id()
        );

        const checker = createSchemaChecker({ db, metaDb: db, introspector, schema: TEST_SCHEMA });
        const checkResults = await collectFinalResults(
          checker.checkField(mainTable, fixture.mainFieldId)
        );
        const sharedRuleId = `many_many_shared_junction:${fixture.mainFieldId}`;
        const sharedCheck = checkResults.find((r) => r.ruleId === sharedRuleId);
        expect(sharedCheck?.status).toBe('error');
        expect(sharedCheck?.details?.missingItems?.[0]?.code).toBe(
          'many_many_split_junction_identical'
        );
        expect(sharedCheck?.repair).toMatchObject({ available: true, mode: 'auto' });

        const sessionCache = new Map<string, unknown>();
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
          sessionCache,
        });

        const dryResults = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fixture.mainFieldId, sharedRuleId, { dryRun: true })
        );
        expect(dryResults.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.refJunction))._unsafeUnwrap()
        ).toBe(true);

        const repairResults = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fixture.mainFieldId, sharedRuleId)
        );
        expect(repairResults.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });

        const canonicalJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.mainJunction : fixture.refJunction;
        const droppedJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.refJunction : fixture.mainJunction;
        expect(
          (await introspector.tableExists(TEST_SCHEMA, canonicalJunction))._unsafeUnwrap()
        ).toBe(true);
        expect((await introspector.tableExists(TEST_SCHEMA, droppedJunction))._unsafeUnwrap()).toBe(
          false
        );

        const updatedRows = await db
          .selectFrom('field')
          .select(['id', 'options'])
          .where('id', 'in', [fixture.mainFieldId, fixture.refFieldId])
          .execute();
        const optsById = new Map(updatedRows.map((r) => [r.id, JSON.parse(r.options as string)]));
        expect(optsById.get(fixture.mainFieldId).fkHostTableName).toBe(
          `${TEST_SCHEMA}.${canonicalJunction}`
        );
        expect(optsById.get(fixture.refFieldId).fkHostTableName).toBe(
          `${TEST_SCHEMA}.${canonicalJunction}`
        );
        expect(optsById.get(fixture.refFieldId).selfKeyName).toBe(
          optsById.get(fixture.mainFieldId).foreignKeyName
        );

        // Re-hydrate the repointed ref field and verify all rules (including reversed unique constraint) pass.
        const convergedRefField = createRealLinkField({
          id: `mm_b_ident01`,
          name: 'Leaves',
          dbFieldName: 'col_ref_link',
          relationship: 'manyMany',
          foreignTableId: fixture.mainTableId,
          fkHostTableName: optsById.get(fixture.refFieldId).fkHostTableName,
          selfKeyName: optsById.get(fixture.refFieldId).selfKeyName,
          foreignKeyName: optsById.get(fixture.refFieldId).foreignKeyName,
          hasOrderColumn: true,
          symmetricFieldId: fixture.mainFieldId,
        })._unsafeUnwrap();
        const refTable = createTableAggregateWithId(
          fixture.refTableId,
          'mm_ident_ref',
          [refPrimary, convergedRefField],
          refPrimary.id()
        );
        const incomplete = await collectFinalResults(
          checker.checkField(refTable, fixture.refFieldId)
        );
        expect(
          incomplete.find((r) => r.ruleId === `many_many_shared_junction:${fixture.refFieldId}`)
        ).toMatchObject({
          status: 'error',
          details: { missingItems: [{ code: 'many_many_backfill_pending' }] },
        });
        await completeManyManyBackfill(db, sessionCache, [
          fixture.mainField.id(),
          fixture.refField.id(),
        ]);
        const refChecks = await collectFinalResults(
          checker.checkField(refTable, fixture.refFieldId)
        );
        expect(refChecks.filter((r) => r.status === 'error' || r.status === 'warn')).toEqual([]);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('rejects autoRepair when split junctions diverge concurrently before lock acquisition', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'race01',
        mainTableName: 'mm_race_main',
        refTableName: 'mm_race_ref',
      });
      try {
        await seedRecords('mm_race_main', ['recRaceM1']);
        await seedRecords('mm_race_ref', ['recRaceR1', 'recRaceR2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.mainJunction} (__fk_${fixture.refFieldId}, __fk_${fixture.mainFieldId}, __order)
             VALUES ('recRaceM1', 'recRaceR1', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.refJunction} (__fk_${fixture.mainFieldId}, __fk_${fixture.refFieldId}, __order)
             VALUES ('recRaceR1', 'recRaceM1', 1)`
          )
          .execute(db);

        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = createContext('mm_race_main', fixture.mainField);
        const validation = (await rule.isValid(ctx))._unsafeUnwrap();
        expect(validation.missingItems?.[0]?.code).toBe('many_many_split_junction_identical');

        // Confirm inspectPair passes before lock acquisition, then inject a concurrent edit
        // right as db.transaction() starts so the in-lock diff check catches it.
        let injectedConcurrentEdit = false;
        const dbWithConcurrentWriter = new Proxy(db, {
          get(target, prop) {
            if (prop === 'transaction') {
              return () => ({
                execute: async <T>(fn: (trx: typeof db) => Promise<T>): Promise<T> => {
                  if (!injectedConcurrentEdit) {
                    injectedConcurrentEdit = true;
                    await sql
                      .raw(
                        `INSERT INTO ${TEST_SCHEMA}.${fixture.mainJunction} (__fk_${fixture.refFieldId}, __fk_${fixture.mainFieldId}, __order)
                         VALUES ('recRaceM1', 'recRaceR2', 2)`
                      )
                      .execute(db);
                  }
                  return db.transaction().execute(fn);
                },
              });
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const raceCtx = {
          ...ctx,
          db: dbWithConcurrentWriter,
        };

        const repairResult = await rule.autoRepair(raceCtx);
        expect(injectedConcurrentEdit).toBe(true);
        expect(repairResult.isErr()).toBe(true);
        if (repairResult.isErr()) {
          expect(repairResult.error.message).toContain('diverged concurrently');
        }
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.mainJunction))._unsafeUnwrap()
        ).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.refJunction))._unsafeUnwrap()
        ).toBe(true);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    const readJunctionRows = async (tableName: string) =>
      (
        await sql`SELECT * FROM ${sql.table(`${TEST_SCHEMA}.${tableName}`)} ORDER BY __id`.execute(
          db
        )
      ).rows;

    const readSplitLinkOptions = (fixture: { mainFieldId: string; refFieldId: string }) =>
      db
        .selectFrom('field')
        .select(['id', 'options'])
        .where('id', 'in', [fixture.mainFieldId, fixture.refFieldId])
        .orderBy('id')
        .execute();

    it('reports a missing key on an existing split junction and refuses manual union without dropping either table', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'badkey1',
        mainTableName: 'mm_badkey_main',
        refTableName: 'mm_badkey_ref',
      });
      try {
        await sql`
          ALTER TABLE ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)}
          DROP COLUMN ${sql.id(`__fk_${fixture.mainFieldId}`)}
        `.execute(db);

        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = createContext('mm_badkey_main', fixture.mainField);
        const validation = (await rule.isValid(ctx))._unsafeUnwrap();
        expect(validation.valid).toBe(false);
        expect(validation.missingItems?.[0]?.code).toBe('many_many_split_junction_missing_columns');
        expect(rule.getRepairHint(ctx, validation)._unsafeUnwrap()).toMatchObject({
          available: false,
        });

        const originalOptions = await readSplitLinkOptions(fixture);
        const result = await rule.manualRepair(ctx, { resolution: 'union' });
        expect(result.isErr()).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.mainJunction))._unsafeUnwrap()
        ).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.refJunction))._unsafeUnwrap()
        ).toBe(true);
        expect(await readSplitLinkOptions(fixture)).toEqual(originalOptions);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it.each(['auto', 'union', 'keep_current', 'keep_symmetric'] as const)(
      'preserves both junctions when %s would keep duplicate pairs',
      async (strategy) => {
        const fixture = await seedSplitManyManyFixture({
          suffix: 'dupkeep',
          mainTableName: 'mm_dup_main',
          refTableName: 'mm_dup_ref',
        });
        try {
          await seedRecords('mm_dup_main', ['m']);
          await seedRecords('mm_dup_ref', ['r1', 'r2']);
          const main = sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`);
          const ref = sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`);
          const src = sql.id(`__fk_${fixture.refFieldId}`);
          const dst = sql.id(`__fk_${fixture.mainFieldId}`);
          const unique = sql.id(`uniq___fk_${fixture.refFieldId}___fk_${fixture.mainFieldId}`);
          await sql`ALTER TABLE ${main} DROP CONSTRAINT ${unique}`.execute(db);
          await sql`INSERT INTO ${main} (${src}, ${dst}, __order) VALUES ('m', 'r1', 1), ('m', 'r1', 8)`.execute(
            db
          );
          await sql`INSERT INTO ${ref} (${src}, ${dst}, __order) VALUES ('m', ${strategy === 'auto' ? 'r1' : 'r2'}, 2)`.execute(
            db
          );
          const original = await readSplitLinkOptions(fixture);
          const field = strategy === 'keep_symmetric' ? fixture.refField : fixture.mainField;
          const rule = LinkManyManySharedJunctionRule.forField(field as LinkField)!;
          const ctx = createContext(
            strategy === 'keep_symmetric' ? 'mm_dup_ref' : 'mm_dup_main',
            field
          );
          const result =
            strategy === 'auto'
              ? await rule.autoRepair(ctx)
              : await rule.manualRepair(ctx, { resolution: strategy });
          expect(result._unsafeUnwrapErr().message).toContain('duplicate pairs');
          expect(await readSplitLinkOptions(fixture)).toEqual(original);
          expect(await readJunctionRows(fixture.mainJunction)).toHaveLength(2);
          expect(await readJunctionRows(fixture.refJunction)).toHaveLength(1);
        } finally {
          await fixture.cleanupFieldRows();
        }
      }
    );

    it('requires manual repair when equal edge sets produce differently ordered link lists', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'orddiff1',
        mainTableName: 'mm_orddiff_main',
        refTableName: 'mm_orddiff_ref',
      });
      try {
        await seedRecords('mm_orddiff_main', ['recMain1']);
        await seedRecords('mm_orddiff_ref', ['recRef1', 'recRef2']);
        const mainKey = sql.id(`__fk_${fixture.refFieldId}`);
        const refKey = sql.id(`__fk_${fixture.mainFieldId}`);
        // Both lists tie on __order, so junction row IDs break the tie in opposite directions.
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`)} (__id, ${mainKey}, ${refKey}, __order)
          VALUES (1, 'recMain1', 'recRef1', 1), (2, 'recMain1', 'recRef2', 1)
        `.execute(db);
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)} (__id, ${refKey}, ${mainKey}, __order)
          VALUES (1, 'recRef2', 'recMain1', 1), (2, 'recRef1', 'recMain1', 1)
        `.execute(db);

        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = createContext('mm_orddiff_main', fixture.mainField);
        const validation = (await rule.isValid(ctx))._unsafeUnwrap();
        expect(validation.valid).toBe(false);
        expect(validation.missingItems?.[0]?.code).toBe('many_many_split_junction_order_mismatch');
        expect(rule.getRepairHint(ctx, validation)._unsafeUnwrap()).toMatchObject({
          available: true,
          mode: 'manual',
        });

        const result = await rule.autoRepair(ctx);
        expect(result.isErr()).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.mainJunction))._unsafeUnwrap()
        ).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.refJunction))._unsafeUnwrap()
        ).toBe(true);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('uses insertion order for legacy unordered links and ranks only the first copy of a pair', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'oldorder',
        mainTableName: 'mm_old_main',
        refTableName: 'mm_old_ref',
      });
      try {
        await seedRecords('mm_old_main', ['m']);
        await seedRecords('mm_old_ref', ['r1', 'r2']);
        const main = sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`);
        const ref = sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`);
        const src = sql.id(`__fk_${fixture.refFieldId}`);
        const dst = sql.id(`__fk_${fixture.mainFieldId}`);
        await sql`UPDATE field SET meta = NULL WHERE id IN (${fixture.mainFieldId}, ${fixture.refFieldId})`.execute(
          db
        );
        await sql`INSERT INTO ${main} (${src}, ${dst}, __order) VALUES ('m', 'r1', 1), ('m', 'r2', 2)`.execute(
          db
        );
        await sql`INSERT INTO ${ref} (${src}, ${dst}, __order) VALUES ('m', 'r2', 2), ('m', 'r1', 1)`.execute(
          db
        );
        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = createContext('mm_old_main', fixture.mainField);
        expect((await rule.isValid(ctx))._unsafeUnwrap().missingItems?.[0]?.code).toBe(
          'many_many_split_junction_order_mismatch'
        );
        await sql`TRUNCATE ${ref}`.execute(db);
        await sql`ALTER TABLE ${ref} DROP CONSTRAINT ${sql.id(`uniq___fk_${fixture.mainFieldId}___fk_${fixture.refFieldId}`)}`.execute(
          db
        );
        await sql`INSERT INTO ${ref} (${src}, ${dst}, __order) VALUES ('m', 'r1', 1), ('m', 'r2', 2), ('m', 'r1', 3)`.execute(
          db
        );
        expect((await rule.isValid(ctx))._unsafeUnwrap().missingItems?.[0]?.code).toBe(
          'many_many_split_junction_identical'
        );
        await sql`ALTER TABLE ${main} DROP COLUMN __order`.execute(db);
        (await rule.autoRepair(ctx))._unsafeUnwrap({ withStackTrace: true });
        const saved = await db
          .selectFrom('field')
          .select('meta')
          .where('id', '=', fixture.refFieldId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(saved.meta as string)).toMatchObject({
          hasOrderColumn: false,
          pendingManyManyBackfill: expect.any(String),
        });
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('skips targeted junction table repair when that side of a split junction is absent', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'target1',
        mainTableName: 'mm_target_main',
        refTableName: 'mm_target_ref',
        createMainJunction: false,
      });
      try {
        await seedRecords('mm_target_main', ['recMain1']);
        await seedRecords('mm_target_ref', ['recRef1']);
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)}
            (${sql.id(`__fk_${fixture.mainFieldId}`)}, ${sql.id(`__fk_${fixture.refFieldId}`)}, __order)
          VALUES ('recRef1', 'recMain1', 1)
        `.execute(db);
        const originalRows = await readJunctionRows(fixture.refJunction);
        const originalOptions = await readSplitLinkOptions(fixture);

        const primary = createRealField('mm_pk1_target1', 'Title', 'title')._unsafeUnwrap();
        const table = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_target_main',
          [primary, fixture.mainField],
          primary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });
        const junctionRuleId = `junction_table:${fixture.mainFieldId}`;
        const results = await collectFinalRepairResults(
          repairer.repairRule(table, fixture.mainFieldId, junctionRuleId)
        );
        expect(results.find((result) => result.ruleId === junctionRuleId)).toMatchObject({
          status: 'skipped',
          outcome: 'skipped',
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fixture.mainJunction))._unsafeUnwrap()
        ).toBe(false);
        expect(await readJunctionRows(fixture.refJunction)).toEqual(originalRows);
        expect(await readSplitLinkOptions(fixture)).toEqual(originalOptions);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('reports the planned union insert in a manual dry run without changing either junction or its metadata', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'dryunion',
        mainTableName: 'mm_dryunion_main',
        refTableName: 'mm_dryunion_ref',
      });
      try {
        await seedRecords('mm_dryunion_main', ['recMain1']);
        await seedRecords('mm_dryunion_ref', ['recRef1', 'recRef2']);
        const mainKey = sql.id(`__fk_${fixture.refFieldId}`);
        const refKey = sql.id(`__fk_${fixture.mainFieldId}`);
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`)} (${mainKey}, ${refKey}, __order)
          VALUES ('recMain1', 'recRef1', 1)
        `.execute(db);
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)} (${refKey}, ${mainKey}, __order)
          VALUES ('recRef2', 'recMain1', 2)
        `.execute(db);
        const originalMainRows = await readJunctionRows(fixture.mainJunction);
        const originalRefRows = await readJunctionRows(fixture.refJunction);
        const originalOptions = await readSplitLinkOptions(fixture);

        const primary = createRealField('mm_pk1_dryunion', 'Title', 'title')._unsafeUnwrap();
        const table = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_dryunion_main',
          [primary, fixture.mainField],
          primary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });
        const sharedRuleId = `many_many_shared_junction:${fixture.mainFieldId}`;
        const results = await collectFinalRepairResults(
          repairer.repairRule(table, fixture.mainFieldId, sharedRuleId, {
            dryRun: true,
            manualRepairValues: { resolution: 'union' },
          })
        );
        const result = results.find((item) => item.ruleId === sharedRuleId);
        expect(result).toMatchObject({ status: 'success', outcome: 'repaired' });
        expect(result?.details?.statements).toContainEqual(
          expect.objectContaining({
            sql: expect.stringContaining(`INSERT INTO "${TEST_SCHEMA}"."${fixture.mainJunction}"`),
          })
        );
        expect(await readJunctionRows(fixture.mainJunction)).toEqual(originalMainRows);
        expect(await readJunctionRows(fixture.refJunction)).toEqual(originalRefRows);
        expect(await readSplitLinkOptions(fixture)).toEqual(originalOptions);
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('requires manual strategy on diverged junctions and supports union, keep_current, and keep_symmetric', async () => {
      const fUnion = await seedSplitManyManyFixture({
        suffix: 'divu01',
        mainTableName: 'mm_divu_main',
        refTableName: 'mm_divu_ref',
      });
      try {
        await seedRecords('mm_divu_main', ['recU_M1', 'recU_M2']);
        await seedRecords('mm_divu_ref', ['recU_R1', 'recU_R2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fUnion.mainJunction} (__fk_${fUnion.refFieldId}, __fk_${fUnion.mainFieldId}, __order)
             VALUES ('recU_M1', 'recU_R1', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fUnion.refJunction} (__fk_${fUnion.mainFieldId}, __fk_${fUnion.refFieldId}, __order)
             VALUES ('recU_R2', 'recU_M2', 1)`
          )
          .execute(db);

        const mainPrimary = createRealField('mm_pk1_divu01', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fUnion.mainTableId,
          'mm_divu_main',
          [mainPrimary, fUnion.mainField],
          mainPrimary.id()
        );
        const sharedRuleId = `many_many_shared_junction:${fUnion.mainFieldId}`;
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });

        // Without manualRepairValues, repairer returns manual status and touches nothing.
        const autoAttempt = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fUnion.mainFieldId, sharedRuleId)
        );
        expect(autoAttempt.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'warn',
          outcome: 'manual',
          repair: { available: true, mode: 'manual' },
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fUnion.refJunction))._unsafeUnwrap()
        ).toBe(true);

        const unionRepair = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fUnion.mainFieldId, sharedRuleId, {
            manualRepairValues: { resolution: 'union' },
          })
        );
        expect(unionRepair.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });
        const keepJunction =
          fUnion.mainFieldId < fUnion.refFieldId ? fUnion.mainJunction : fUnion.refJunction;
        const dropJunction =
          fUnion.mainFieldId < fUnion.refFieldId ? fUnion.refJunction : fUnion.mainJunction;
        expect((await introspector.tableExists(TEST_SCHEMA, dropJunction))._unsafeUnwrap()).toBe(
          false
        );
        const merged = await sql
          .raw(
            `SELECT __fk_${fUnion.refFieldId} AS m, __fk_${fUnion.mainFieldId} AS r FROM ${TEST_SCHEMA}.${keepJunction} ORDER BY 1, 2`
          )
          .execute(db);
        expect(merged.rows).toEqual([
          { m: 'recU_M1', r: 'recU_R1' },
          { m: 'recU_M2', r: 'recU_R2' },
        ]);
      } finally {
        await fUnion.cleanupFieldRows();
      }

      const fKeepSym = await seedSplitManyManyFixture({
        suffix: 'divk01',
        mainTableName: 'mm_divk_main',
        refTableName: 'mm_divk_ref',
      });
      try {
        await seedRecords('mm_divk_main', ['recK_M1', 'recK_M2']);
        await seedRecords('mm_divk_ref', ['recK_R1', 'recK_R2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fKeepSym.mainJunction} (__fk_${fKeepSym.refFieldId}, __fk_${fKeepSym.mainFieldId}, __order)
             VALUES ('recK_M1', 'recK_R1', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fKeepSym.refJunction} (__fk_${fKeepSym.mainFieldId}, __fk_${fKeepSym.refFieldId}, __order)
             VALUES ('recK_R2', 'recK_M2', 1)`
          )
          .execute(db);

        const mainPrimary = createRealField('mm_pk1_divk01', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fKeepSym.mainTableId,
          'mm_divk_main',
          [mainPrimary, fKeepSym.mainField],
          mainPrimary.id()
        );
        const sharedRuleId = `many_many_shared_junction:${fKeepSym.mainFieldId}`;
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });

        const symRepair = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fKeepSym.mainFieldId, sharedRuleId, {
            manualRepairValues: { resolution: 'keep_symmetric' },
          })
        );
        expect(symRepair.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fKeepSym.mainJunction))._unsafeUnwrap()
        ).toBe(false);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fKeepSym.refJunction))._unsafeUnwrap()
        ).toBe(true);
        const keptRows = await sql
          .raw(
            `SELECT __fk_${fKeepSym.refFieldId} AS m, __fk_${fKeepSym.mainFieldId} AS r FROM ${TEST_SCHEMA}.${fKeepSym.refJunction}`
          )
          .execute(db);
        expect(keptRows.rows).toEqual([{ m: 'recK_M2', r: 'recK_R2' }]);
      } finally {
        await fKeepSym.cleanupFieldRows();
      }

      const fKeepCur = await seedSplitManyManyFixture({
        suffix: 'divc01',
        mainTableName: 'mm_divc_main',
        refTableName: 'mm_divc_ref',
      });
      try {
        await seedRecords('mm_divc_main', ['recC_M1', 'recC_M2']);
        await seedRecords('mm_divc_ref', ['recC_R1', 'recC_R2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fKeepCur.mainJunction} (__fk_${fKeepCur.refFieldId}, __fk_${fKeepCur.mainFieldId}, __order)
             VALUES ('recC_M1', 'recC_R1', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fKeepCur.refJunction} (__fk_${fKeepCur.mainFieldId}, __fk_${fKeepCur.refFieldId}, __order)
             VALUES ('recC_R2', 'recC_M2', 1)`
          )
          .execute(db);

        const mainPrimary = createRealField('mm_pk1_divc01', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fKeepCur.mainTableId,
          'mm_divc_main',
          [mainPrimary, fKeepCur.mainField],
          mainPrimary.id()
        );
        const sharedRuleId = `many_many_shared_junction:${fKeepCur.mainFieldId}`;
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });

        const curRepair = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fKeepCur.mainFieldId, sharedRuleId, {
            manualRepairValues: { resolution: 'keep_current' },
          })
        );
        expect(curRepair.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fKeepCur.mainJunction))._unsafeUnwrap()
        ).toBe(true);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fKeepCur.refJunction))._unsafeUnwrap()
        ).toBe(false);
        const keptRows = await sql
          .raw(
            `SELECT __fk_${fKeepCur.refFieldId} AS m, __fk_${fKeepCur.mainFieldId} AS r FROM ${TEST_SCHEMA}.${fKeepCur.mainJunction}`
          )
          .execute(db);
        expect(keptRows.rows).toEqual([{ m: 'recC_M1', r: 'recC_R1' }]);
      } finally {
        await fKeepCur.cleanupFieldRows();
      }
    });

    it('repairs a self-link manyMany table cleanly without recreating the dropped junction', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'self01',
        mainTableName: 'mm_self_tbl',
        refTableName: 'mm_self_tbl',
        selfLink: true,
      });
      try {
        await seedRecords('mm_self_tbl', ['recS1', 'recS2']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.mainJunction} (__fk_${fixture.refFieldId}, __fk_${fixture.mainFieldId}, __order)
             VALUES ('recS1', 'recS2', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.refJunction} (__fk_${fixture.mainFieldId}, __fk_${fixture.refFieldId}, __order)
             VALUES ('recS2', 'recS1', 1)`
          )
          .execute(db);

        const primary = createRealField('mm_pk1_self01', 'Title', 'title')._unsafeUnwrap();
        const selfTable = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_self_tbl',
          [primary, fixture.mainField, fixture.refField],
          primary.id()
        );
        const sessionCache = new Map<string, unknown>();
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
          sessionCache,
        });

        const results = await collectFinalRepairResults(repairer.repairTable(selfTable));
        expect(results.filter((r) => r.status === 'error')).toEqual([]);

        const keepJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.mainJunction : fixture.refJunction;
        const dropJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.refJunction : fixture.mainJunction;
        expect((await introspector.tableExists(TEST_SCHEMA, keepJunction))._unsafeUnwrap()).toBe(
          true
        );
        expect((await introspector.tableExists(TEST_SCHEMA, dropJunction))._unsafeUnwrap()).toBe(
          false
        );
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('supports split metaDb and dataDb planes (BYODB)', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'byodb1',
        mainTableName: 'mm_byodb_main',
        refTableName: 'mm_byodb_ref',
      });
      // Move metadata tables into a separate Kysely PGlite instance to verify zero cross-plane leaks.
      const metaPglite = new PGlite();
      await metaPglite.waitReady;
      const metaOnlyDb = new Kysely<V1TeableDatabase>({
        dialect: new KyselyPGliteDialect(metaPglite),
      });
      try {
        await sql`CREATE TABLE field (
          id TEXT PRIMARY KEY,
          name TEXT,
          type TEXT,
          options TEXT,
          table_id TEXT,
          deleted_time TIMESTAMPTZ,
          is_lookup BOOLEAN,
          meta TEXT
        )`.execute(metaOnlyDb);
        await sql`CREATE TABLE table_meta (
          id TEXT PRIMARY KEY,
          base_id TEXT,
          db_table_name TEXT,
          deleted_time TIMESTAMPTZ
        )`.execute(metaOnlyDb);

        const fieldRows = await db
          .selectFrom('field')
          .select(['id', 'name', 'type', 'options', 'table_id', 'is_lookup', 'meta'])
          .where('id', 'in', [fixture.mainFieldId, fixture.refFieldId])
          .execute();
        for (const row of fieldRows) {
          await sql`
            INSERT INTO field (id, name, type, options, table_id, is_lookup, meta)
            VALUES (${row.id}, ${row.name}, ${row.type}, ${row.options}, ${row.table_id}, ${row.is_lookup}, ${row.meta})
          `.execute(metaOnlyDb);
        }
        await sql`
          INSERT INTO table_meta (id, base_id, db_table_name)
          VALUES
            (${fixture.mainTableId}, ${TEST_SCHEMA}, ${`${TEST_SCHEMA}.mm_byodb_main`}),
            (${fixture.refTableId}, ${TEST_SCHEMA}, ${`${TEST_SCHEMA}.mm_byodb_ref`})
        `.execute(metaOnlyDb);

        // Remove the metadata rows from dataDb (`db`) so any accidental cross-plane read fails.
        await db
          .deleteFrom('field')
          .where('id', 'in', [fixture.mainFieldId, fixture.refFieldId])
          .execute();
        await db
          .deleteFrom('table_meta')
          .where('id', 'in', [fixture.mainTableId, fixture.refTableId])
          .execute();

        await seedRecords('mm_byodb_main', ['recB_M1']);
        await seedRecords('mm_byodb_ref', ['recB_R1']);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.mainJunction} (__fk_${fixture.refFieldId}, __fk_${fixture.mainFieldId}, __order)
             VALUES ('recB_M1', 'recB_R1', 1)`
          )
          .execute(db);
        await sql
          .raw(
            `INSERT INTO ${TEST_SCHEMA}.${fixture.refJunction} (__fk_${fixture.mainFieldId}, __fk_${fixture.refFieldId}, __order)
             VALUES ('recB_R1', 'recB_M1', 1)`
          )
          .execute(db);

        // Commit a deletion on the kept side between durable preparation and cutover.
        // The old late-union replay resurrected this edge instead of reporting a conflict.
        await seedRecords('mm_byodb_ref', ['recB_R2']);
        await sql`
          INSERT INTO ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)}
            (${sql.id(`__fk_${fixture.mainFieldId}`)}, ${sql.id(`__fk_${fixture.refFieldId}`)}, __order)
          VALUES ('recB_R2', 'recB_M1', 2)
        `.execute(db);
        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = { ...createContext('mm_byodb_main', fixture.mainField), metaDb: metaOnlyDb };
        const main = sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`);
        const src = sql.id(`__fk_${fixture.refFieldId}`);
        const dst = sql.id(`__fk_${fixture.mainFieldId}`);
        const unique = sql.id(`uniq___fk_${fixture.refFieldId}___fk_${fixture.mainFieldId}`);
        await sql`ALTER TABLE ${main} DROP CONSTRAINT ${unique}`.execute(db);
        const duplicate = sql`INSERT INTO ${main} (${src}, ${dst}, __order) VALUES ('recB_M1', 'recB_R1', 8)`;
        await duplicate.execute(db);
        const blocked = await rule.manualRepair(ctx, { resolution: 'union' });
        expect(blocked._unsafeUnwrapErr().message).toContain('duplicate pairs');
        // Preparation must not have durably added R2.
        expect(await readJunctionRows(fixture.mainJunction)).toHaveLength(2);
        await sql`DELETE FROM ${main} WHERE __order = 8`.execute(db);

        let deleted = false;
        let injectDuplicate = true;
        const withConcurrentWrite = new Proxy(db, {
          get(target, prop) {
            if (prop === 'transaction') {
              return () => ({
                execute: async <T>(fn: (trx: typeof db) => Promise<T>) => {
                  const result = await db.transaction().execute(fn);
                  if (injectDuplicate) {
                    await duplicate.execute(db);
                  } else if (!deleted) {
                    const removed = await sql`
                      DELETE FROM ${sql.table(`${TEST_SCHEMA}.${fixture.mainJunction}`)}
                      WHERE ${sql.id(`__fk_${fixture.mainFieldId}`)} = 'recB_R2' RETURNING __id
                    `.execute(db);
                    deleted = removed.rows.length === 1;
                  }
                  return result;
                },
              });
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const concurrentCtx = { ...ctx, db: withConcurrentWrite };
        const lateDuplicate = await rule.manualRepair(concurrentCtx, { resolution: 'union' });
        expect(lateDuplicate._unsafeUnwrapErr().message).toContain('duplicate pairs');
        expect(await readJunctionRows(fixture.mainJunction)).toHaveLength(3);
        expect(await readJunctionRows(fixture.refJunction)).toHaveLength(2);
        await sql`DELETE FROM ${main} WHERE __order = 8 OR ${dst} = 'recB_R2'`.execute(db);
        await sql`ALTER TABLE ${main} ADD CONSTRAINT ${unique} UNIQUE (${src}, ${dst})`.execute(db);
        injectDuplicate = false;
        const conflict = await rule.manualRepair(concurrentCtx, { resolution: 'union' });
        expect(deleted).toBe(true);
        expect(conflict.isErr()).toBe(true);
        expect(await readJunctionRows(fixture.mainJunction)).toHaveLength(1);
        expect(await readJunctionRows(fixture.refJunction)).toHaveLength(2);
        const stillSplit = await metaOnlyDb
          .selectFrom('field')
          .select('options')
          .where('id', '=', fixture.refFieldId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(stillSplit.options as string).fkHostTableName).toBe(
          `${TEST_SCHEMA}.${fixture.refJunction}`
        );
        // Resolve the divergence and retry automatic repair from a fresh session.
        await sql`
          DELETE FROM ${sql.table(`${TEST_SCHEMA}.${fixture.refJunction}`)}
          WHERE ${sql.id(`__fk_${fixture.mainFieldId}`)} = 'recB_R2'
        `.execute(db);

        const mainPrimary = createRealField('mm_pk1_byodb1', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_byodb_main',
          [mainPrimary, fixture.mainField],
          mainPrimary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: metaOnlyDb,
          introspector,
          schema: TEST_SCHEMA,
        });
        const sharedRuleId = `many_many_shared_junction:${fixture.mainFieldId}`;
        const repairResults = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fixture.mainFieldId, sharedRuleId)
        );
        expect(repairResults.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });

        const updatedMeta = await metaOnlyDb
          .selectFrom('field')
          .select(['id', 'options'])
          .where('id', '=', fixture.refFieldId)
          .executeTakeFirstOrThrow();
        const keepJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.mainJunction : fixture.refJunction;
        expect(JSON.parse(updatedMeta.options as string).fkHostTableName).toBe(
          `${TEST_SCHEMA}.${keepJunction}`
        );
      } finally {
        await metaOnlyDb.destroy();
        await fixture.cleanupFieldRows();
      }
    });

    it('recreates directional indexes on the kept junction when the dropped table previously owned those schema-scoped index names', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'idxown1',
        mainTableName: 'mm_idxown_main',
        refTableName: 'mm_idxown_ref',
        createMainJunction: false,
        createRefJunction: false,
      });
      try {
        const keepJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.mainJunction : fixture.refJunction;
        const dropJunction =
          fixture.mainFieldId < fixture.refFieldId ? fixture.refJunction : fixture.mainJunction;
        const keepSelf =
          fixture.mainFieldId < fixture.refFieldId
            ? `__fk_${fixture.refFieldId}`
            : `__fk_${fixture.mainFieldId}`;
        const keepForeign =
          fixture.mainFieldId < fixture.refFieldId
            ? `__fk_${fixture.mainFieldId}`
            : `__fk_${fixture.refFieldId}`;

        // Create dropJunction FIRST with schema-scoped index names, and create keepJunction WITHOUT indexes.
        await sql
          .raw(
            `CREATE TABLE ${TEST_SCHEMA}.${dropJunction} (
              __id SERIAL PRIMARY KEY,
              ${keepForeign} TEXT,
              ${keepSelf} TEXT,
              __order DOUBLE PRECISION,
              CONSTRAINT uniq_${keepForeign}_${keepSelf} UNIQUE (${keepForeign}, ${keepSelf})
            )`
          )
          .execute(db);
        await sql
          .raw(`CREATE INDEX index_${keepSelf} ON ${TEST_SCHEMA}.${dropJunction}(${keepSelf})`)
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX index_${keepForeign} ON ${TEST_SCHEMA}.${dropJunction}(${keepForeign})`
          )
          .execute(db);

        await sql
          .raw(
            `CREATE TABLE ${TEST_SCHEMA}.${keepJunction} (
              __id SERIAL PRIMARY KEY,
              ${keepSelf} TEXT,
              ${keepForeign} TEXT,
              __order DOUBLE PRECISION,
              CONSTRAINT uniq_${keepSelf}_${keepForeign} UNIQUE (${keepSelf}, ${keepForeign})
            )`
          )
          .execute(db);

        const mainPrimary = createRealField('mm_pk1_idxown1', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fixture.mainTableId,
          'mm_idxown_main',
          [mainPrimary, fixture.mainField],
          mainPrimary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });
        const sharedRuleId = `many_many_shared_junction:${fixture.mainFieldId}`;
        const repairResults = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fixture.mainFieldId, sharedRuleId)
        );
        expect(repairResults.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'success',
          outcome: 'repaired',
        });

        expect((await introspector.tableExists(TEST_SCHEMA, dropJunction))._unsafeUnwrap()).toBe(
          false
        );
        expect(
          (await introspector.getIndex(TEST_SCHEMA, `index_${keepSelf}`))._unsafeUnwrap()
        ).toMatchObject({ columnNames: [keepSelf], isUnique: false });
        expect(
          (await introspector.getIndex(TEST_SCHEMA, `index_${keepForeign}`))._unsafeUnwrap()
        ).toMatchObject({ columnNames: [keepForeign], isUnique: false });
      } finally {
        await fixture.cleanupFieldRows();
      }
    });

    it('skips unrepairable shared junction states instead of failing, and prevents JunctionTableExistsRule from recreating a missing split table before manual resolution', async () => {
      const fBothMissing = await seedSplitManyManyFixture({
        suffix: 'miss2a',
        mainTableName: 'mm_miss2_main',
        refTableName: 'mm_miss2_ref',
        createMainJunction: false,
        createRefJunction: false,
      });
      try {
        const mainPrimary = createRealField('mm_pk1_miss2a', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fBothMissing.mainTableId,
          'mm_miss2_main',
          [mainPrimary, fBothMissing.mainField],
          mainPrimary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });
        const sharedRuleId = `many_many_shared_junction:${fBothMissing.mainFieldId}`;
        const results = await collectFinalRepairResults(
          repairer.repairRule(mainTable, fBothMissing.mainFieldId, sharedRuleId)
        );
        expect(results.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'skipped',
          outcome: 'skipped',
        });
      } finally {
        await fBothMissing.cleanupFieldRows();
      }

      const fMissingOne = await seedSplitManyManyFixture({
        suffix: 'miss1a',
        mainTableName: 'mm_miss1_main',
        refTableName: 'mm_miss1_ref',
        createMainJunction: false,
        createRefJunction: true,
      });
      try {
        const mainPrimary = createRealField('mm_pk1_miss1a', 'Title', 'title')._unsafeUnwrap();
        const mainTable = createTableAggregateWithId(
          fMissingOne.mainTableId,
          'mm_miss1_main',
          [mainPrimary, fMissingOne.mainField],
          mainPrimary.id()
        );
        const repairer = createSchemaRepairer({
          db,
          metaDb: db,
          introspector,
          schema: TEST_SCHEMA,
        });
        const results = await collectFinalRepairResults(
          repairer.repairTable(mainTable, { targetStatuses: ['error'] })
        );
        const sharedRuleId = `many_many_shared_junction:${fMissingOne.mainFieldId}`;
        const junctionRuleId = `junction_table:${fMissingOne.mainFieldId}`;

        expect(results.find((r) => r.ruleId === sharedRuleId)).toMatchObject({
          status: 'warn',
          outcome: 'manual',
          repair: { available: true, mode: 'manual' },
        });
        expect(results.find((r) => r.ruleId === junctionRuleId)).toMatchObject({
          status: 'skipped',
          outcome: 'skipped',
        });
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fMissingOne.mainJunction))._unsafeUnwrap()
        ).toBe(false);
        expect(
          (await introspector.tableExists(TEST_SCHEMA, fMissingOne.refJunction))._unsafeUnwrap()
        ).toBe(true);
      } finally {
        await fMissingOne.cleanupFieldRows();
      }
    });

    it('rolls back metadata and junction changes atomically in single-DB mode if DROP TABLE RESTRICT fails', async () => {
      const fixture = await seedSplitManyManyFixture({
        suffix: 'rback1',
        mainTableName: 'mm_rback_main',
        refTableName: 'mm_rback_ref',
      });
      const dropJunction =
        fixture.mainFieldId < fixture.refFieldId ? fixture.refJunction : fixture.mainJunction;
      const dropFieldId =
        fixture.mainFieldId < fixture.refFieldId ? fixture.refFieldId : fixture.mainFieldId;
      const depViewName = 'v_block_rback1';

      try {
        // Create a dependent view referencing dropJunction so DROP TABLE ... RESTRICT fails.
        await sql
          .raw(
            `CREATE VIEW ${TEST_SCHEMA}.${depViewName} AS SELECT __id FROM ${TEST_SCHEMA}.${dropJunction}`
          )
          .execute(db);

        const rule = LinkManyManySharedJunctionRule.forField(fixture.mainField as LinkField)!;
        const ctx = createContext('mm_rback_main', fixture.mainField);
        const failedRepair = await rule.autoRepair(ctx);
        expect(failedRepair.isErr()).toBe(true);

        // Single-DB transaction rolled back field.options update too, so state remains split & retryable.
        const fieldRow = await db
          .selectFrom('field')
          .select(['options'])
          .where('id', '=', dropFieldId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(fieldRow.options as string).fkHostTableName).toBe(
          `${TEST_SCHEMA}.${dropJunction}`
        );

        await sql.raw(`DROP VIEW IF EXISTS ${TEST_SCHEMA}.${depViewName}`).execute(db);
        const retried = await rule.autoRepair(ctx);
        expect(retried.isOk()).toBe(true);
        expect((await introspector.tableExists(TEST_SCHEMA, dropJunction))._unsafeUnwrap()).toBe(
          false
        );
      } finally {
        await sql.raw(`DROP VIEW IF EXISTS ${TEST_SCHEMA}.${depViewName}`).execute(db);
        await fixture.cleanupFieldRows();
      }
    });
  });
});
