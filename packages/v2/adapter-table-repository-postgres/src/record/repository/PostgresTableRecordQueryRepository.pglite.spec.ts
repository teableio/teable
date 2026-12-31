/* eslint-disable require-yield */
import { PGlite } from '@electric-sql/pglite';
import {
  ActorId,
  createDateField,
  NumberField,
  BaseId,
  CellValueMultiplicity,
  CellValueType,
  DbFieldName,
  DateFormattingPreset,
  DateTimeFormatting,
  DbFieldType,
  FieldHasError,
  FieldKeyType,
  FieldId,
  FieldName,
  FormulaExpression,
  ListTableRecordsHandler,
  ListTableRecordsQuery,
  LookupOptions,
  MemoryTableRepository,
  OffsetPagination,
  NoopTracer,
  PageLimit,
  PageOffset,
  RecordSearch,
  RecordByIdsSpec,
  RecordId,
  SelectOption,
  Table,
  TableId,
  TableName,
  TimeFormatting,
  UserMultiplicity,
  createUserField,
  buildRecordConditionSpec,
  type ILogger,
  type IRecordSearchAccessPath,
  type ITableRepository,
  startOperationAttribution,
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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { TableRecordQueryBuilderManager } from '../query-builder';
import { PostgresCollaboratorDirectoryService } from './PostgresCollaboratorDirectoryService';
import { PostgresTableRecordQueryRepository } from './PostgresTableRecordQueryRepository';

class RecordingDriver {
  constructor(private readonly client: PGlite) {}

  readonly queries: CompiledQuery[] = [];
  readonly rowSnapshots: Array<ReadonlyArray<Record<string, unknown>>> = [];

  /**
   * Test probe (T7308): records the `statement_timeout` a `count(*)` statement
   * runs under, or makes that statement fail with the given SQLSTATE.
   *
   * PGlite does not enforce `statement_timeout` (the in-process WASM engine
   * cannot interrupt a running statement), so the budget is asserted where it is
   * observable here and the cancellation is asserted through its SQLSTATE.
   */
  countProbe: { setting: string | null; failWithSqlState: string | null } = {
    setting: null,
    failWithSqlState: null,
  };

  statementFailureProbe: {
    matches: (sql: string) => boolean;
    error: Error;
  } | null = null;

  /**
   * Test probe (T7323): records the `statement_timeout` in force for every
   * statement, so a test can assert that a budget reached a whole read path
   * instead of a single query. Off by default: every recorded statement costs an
   * extra roundtrip.
   */
  recordStatements = false;
  readonly statements: Array<{ sql: string; setting: string }> = [];

  async acquireConnection() {
    return new RecordingConnection(this.client, this.queries, this.rowSnapshots, (sql) =>
      this.beforeStatement(sql)
    );
  }

  private async beforeStatement(sql: string): Promise<void> {
    const failureProbe = this.statementFailureProbe;
    if (failureProbe?.matches(sql)) {
      throw failureProbe.error;
    }
    const isCount = /count\(\*\)/i.test(sql);
    if (isCount && this.countProbe.failWithSqlState) {
      const error = new Error('canceling statement due to statement timeout');
      Object.assign(error, { code: this.countProbe.failWithSqlState });
      throw error;
    }
    if (!this.recordStatements && !isCount) {
      return;
    }
    const result = await this.client.query<{ v: string }>(
      `select current_setting('statement_timeout') as v`
    );
    const setting = result.rows[0]?.v ?? null;
    if (isCount) {
      this.countProbe.setting = setting;
    }
    if (this.recordStatements) {
      this.statements.push({ sql, setting: setting ?? '' });
    }
  }

  async beginTransaction(connection: RecordingConnection) {
    await connection.executeQuery(CompiledQuery.raw('BEGIN'));
  }

  async commitTransaction(connection: RecordingConnection) {
    await connection.executeQuery(CompiledQuery.raw('COMMIT'));
  }

  async rollbackTransaction(connection: RecordingConnection) {
    await connection.executeQuery(CompiledQuery.raw('ROLLBACK'));
  }

  async destroy() {
    await this.client.close();
  }

  async init() {}

  async releaseConnection() {}
}

class RecordingConnection {
  constructor(
    private readonly client: PGlite,
    private readonly queries: CompiledQuery[],
    private readonly rowSnapshots: Array<ReadonlyArray<Record<string, unknown>>>,
    private readonly onStatement: (sql: string) => Promise<void> = async () => {}
  ) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    this.queries.push(compiledQuery);
    await this.onStatement(compiledQuery.sql);
    const result = await this.client.query<R>(compiledQuery.sql, [...compiledQuery.parameters]);
    const rows = result.rows as unknown as Record<string, unknown>[];
    this.rowSnapshots.push(rows.map((row) => ({ ...row })));
    return {
      rows: result.rows,
      numAffectedRows: result.affectedRows ? BigInt(result.affectedRows) : undefined,
    };
  }

  async *streamQuery(): AsyncGenerator<never> {
    throw new Error('PGlite does not support streaming.');
  }
}

class KyselyPGliteDialect implements Dialect {
  constructor(private readonly driver: RecordingDriver) {}

  createAdapter() {
    return new PostgresAdapter();
  }

  createDriver() {
    return this.driver;
  }

  createIntrospector(db: Kysely<unknown>) {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler() {
    return new PostgresQueryCompiler();
  }
}

const sanitizeIdSeed = (seed: string): string => seed.replace(/[^0-9a-z]/gi, '0');
const createId = (prefix: string, seed: string): string =>
  `${prefix}${sanitizeIdSeed(seed).padEnd(16, '0').slice(0, 16)}`;

const createLogger = (): ILogger => {
  const logger: ILogger = {
    child: () => logger,
    scope: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger;
};

/** Statements that are not reads of user data, so the budget does not cover them. */
const budgetProbeExcludedSql = /^(?:BEGIN|COMMIT|ROLLBACK)$|set_config\(|information_schema/i;

/** Surfaces the domain error message instead of neverthrow's opaque unwrap failure. */
const unwrapOrThrow = <T>(result: unknown): T => {
  const candidate = result as {
    isErr(): boolean;
    _unsafeUnwrap(): T;
    _unsafeUnwrapErr(): { code?: string; message?: string };
  };
  if (candidate.isErr()) {
    const error = candidate._unsafeUnwrapErr();
    throw new Error(`unexpected Err: ${error?.code ?? ''} ${error?.message ?? ''}`.trim());
  }
  return candidate._unsafeUnwrap();
};

/**
 * Runs `run` with the statement probe on and returns the `statement_timeout` every
 * data statement ran under, so a test can assert a whole read path is budgeted
 * rather than a single query.
 */
const probeDataStatements = async <T>(
  driver: RecordingDriver,
  run: () => Promise<T>
): Promise<{ value: T; settings: ReadonlyArray<string>; statements: ReadonlyArray<string> }> => {
  driver.recordStatements = true;
  driver.statements.length = 0;
  try {
    const value = await run();
    const data = driver.statements.filter(
      (statement) => !budgetProbeExcludedSql.test(statement.sql)
    );
    return {
      value,
      settings: data.map((statement) => statement.setting),
      statements: data.map((statement) => statement.sql),
    };
  } finally {
    driver.recordStatements = false;
  }
};

type SeededRow = {
  id?: string;
  name: string;
  age: number;
  status?: string | null;
  staleComputed?: string | null;
  date?: string | null;
};

const setupRepositoryFixture = async ({
  db,
  createdSchemas,
  seed,
  rows,
  statusOptions,
  includeErroredFormula,
  dateFieldTimeZone,
}: {
  db: Kysely<V1TeableDatabase>;
  createdSchemas: string[];
  seed: string;
  rows: ReadonlyArray<SeededRow>;
  statusOptions?: ReadonlyArray<string>;
  includeErroredFormula?: boolean;
  dateFieldTimeZone?: string;
}) => {
  const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
  const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
  const nameFieldId = FieldId.create(createId('fld', `n-${seed}`))._unsafeUnwrap();
  const ageFieldId = FieldId.create(createId('fld', `a-${seed}`))._unsafeUnwrap();
  const statusFieldId = FieldId.create(createId('fld', `s-${seed}`))._unsafeUnwrap();
  const formulaFieldId = FieldId.create(createId('fld', `f-${seed}`))._unsafeUnwrap();
  const dateFieldId = FieldId.create(createId('fld', `d-${seed}`))._unsafeUnwrap();

  const builder = Table.builder()
    .withBaseId(baseId)
    .withId(tableId)
    .withName(TableName.create(`${seed} Table`)._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(nameFieldId)
    .withName(FieldName.create('Name')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .number()
    .withId(ageFieldId)
    .withName(FieldName.create('Age')._unsafeUnwrap())
    .done();
  if (statusOptions?.length) {
    builder
      .field()
      .singleSelect()
      .withId(statusFieldId)
      .withName(FieldName.create('Status')._unsafeUnwrap())
      .withOptions(
        statusOptions.map((name) => SelectOption.create({ name, color: 'blue' })._unsafeUnwrap())
      )
      .done();
  }
  if (dateFieldTimeZone) {
    builder
      .field()
      .date()
      .withId(dateFieldId)
      .withName(FieldName.create('Due')._unsafeUnwrap())
      .withFormatting(
        DateTimeFormatting.create({
          date: 'YYYY-MM-DD',
          time: TimeFormatting.None,
          timeZone: dateFieldTimeZone,
        })._unsafeUnwrap()
      )
      .done();
  }
  if (includeErroredFormula) {
    builder
      .field()
      .formula()
      .withId(formulaFieldId)
      .withName(FieldName.create('Broken formula')._unsafeUnwrap())
      .withExpression(FormulaExpression.create(`{${nameFieldId.toString()}}`)._unsafeUnwrap())
      .withResultType({
        cellValueType: CellValueType.string(),
        isMultipleCellValue: CellValueMultiplicity.single(),
      })
      .done();
  }
  builder.view().defaultGrid().done();

  const table = builder.build()._unsafeUnwrap();
  table
    .getField((field) => field.id().equals(nameFieldId))
    ._unsafeUnwrap()
    .setDbFieldName(DbFieldName.rehydrate('col_name')._unsafeUnwrap())
    ._unsafeUnwrap();
  table
    .getField((field) => field.id().equals(ageFieldId))
    ._unsafeUnwrap()
    .setDbFieldName(DbFieldName.rehydrate('col_age')._unsafeUnwrap())
    ._unsafeUnwrap();
  if (statusOptions?.length) {
    table
      .getField((field) => field.id().equals(statusFieldId))
      ._unsafeUnwrap()
      .setDbFieldName(DbFieldName.rehydrate('col_status')._unsafeUnwrap())
      ._unsafeUnwrap();
  }
  if (dateFieldTimeZone) {
    table
      .getField((field) => field.id().equals(dateFieldId))
      ._unsafeUnwrap()
      .setDbFieldName(DbFieldName.rehydrate('col_date')._unsafeUnwrap())
      ._unsafeUnwrap();
  }
  if (includeErroredFormula) {
    const formulaField = table
      .getField((field) => field.id().equals(formulaFieldId))
      ._unsafeUnwrap();
    formulaField
      .setDbFieldName(DbFieldName.rehydrate('col_broken_formula')._unsafeUnwrap())
      ._unsafeUnwrap();
    formulaField.setDbFieldType(DbFieldType.rehydrate('TEXT')._unsafeUnwrap())._unsafeUnwrap();
    formulaField.setHasError(FieldHasError.error());
  }

  const schemaName = baseId.toString();
  const tableName = tableId.toString();
  const fullTableName = `${schemaName}.${tableName}`;
  createdSchemas.push(schemaName);

  await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
  await sql`
    CREATE TABLE ${sql.table(fullTableName)} (
      __id text PRIMARY KEY,
      __version integer NOT NULL,
      __auto_number integer,
      __created_time timestamptz,
      __created_by text,
      __last_modified_time timestamptz,
      __last_modified_by text,
      col_name text,
      col_age integer,
      col_status text,
      col_broken_formula text,
      col_date timestamptz
    )
  `.execute(db);

  const insertedRecordIds: string[] = [];
  for (const [index, row] of rows.entries()) {
    const recordId = row.id ?? createId('rec', `${index}-${seed}`);
    insertedRecordIds.push(recordId);
    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __version,
        __auto_number,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        col_name,
        col_age,
        col_status,
        col_broken_formula,
        col_date
      )
      VALUES (
        ${recordId},
        1,
        ${index + 1},
        ${'2025-01-01T00:00:00.000Z'},
        ${'usr_creator'},
        ${'2025-01-02T00:00:00.000Z'},
        ${'usr_modifier'},
        ${row.name},
        ${row.age},
        ${row.status ?? null},
        ${row.staleComputed ?? null},
        ${row.date ?? null}
      )
    `.execute(db);
  }

  const manager = new TableRecordQueryBuilderManager(
    db,
    {} as unknown as ITableRepository,
    new Pg16TypeValidationStrategy()
  );
  const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
  const context = {
    operationAttribution: startOperationAttribution(),
    actorId: ActorId.create('tester')._unsafeUnwrap(),
  };

  return {
    repository,
    context,
    table,
    nameFieldId,
    ageFieldId,
    statusFieldId,
    formulaFieldId,
    dateFieldId,
    insertedRecordIds,
    fullTableName,
  };
};

describe('PostgresTableRecordQueryRepository projection (pglite)', () => {
  let db: Kysely<V1TeableDatabase>;
  let driver: RecordingDriver;
  const createdSchemas: string[] = [];

  beforeAll(async () => {
    const pglite = await PGlite.create();
    driver = new RecordingDriver(pglite);
    db = new Kysely<V1TeableDatabase>({
      dialect: new KyselyPGliteDialect(driver),
    });
  });

  afterEach(async () => {
    driver.statementFailureProbe = null;
    for (const schemaName of createdSchemas) {
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schemaName)} CASCADE`.execute(db);
    }
    createdSchemas.length = 0;
    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;
  });

  afterAll(async () => {
    await db.destroy();
  });

  // T7306: `includeTotal` defaults off. Omitting it must not add a second
  // count(*) statement, and the documented fallback is the page length.
  it('skips the count statement unless includeTotal is requested', async () => {
    const { repository, context, table } = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'count-default',
      rows: [
        { name: 'Alpha', age: 1 },
        { name: 'Beta', age: 2 },
        { name: 'Gamma', age: 3 },
      ],
    });

    const pagination = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.zero()
    );

    driver.queries.length = 0;
    const defaulted = await repository.find(context, table, undefined, {
      mode: 'stored',
      pagination,
    });
    expect(defaulted.isOk()).toBe(true);
    if (defaulted.isErr()) return;

    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0].sql).not.toContain('count(*)');
    expect(defaulted.value.records).toHaveLength(1);
    expect(defaulted.value.total).toBe(1);

    driver.queries.length = 0;
    const requested = await repository.find(context, table, undefined, {
      mode: 'stored',
      pagination,
      includeTotal: true,
    });
    expect(requested.isOk()).toBe(true);
    if (requested.isErr()) return;

    expect(driver.queries).toHaveLength(2);
    expect(requested.value.total).toBe(3);
  });

  // T7339: a standalone count *is* the request for a total, and
  // `ITableRecordCountOptions` has no `includeTotal` option to report, so both count
  // spans must say a total was computed instead of echoing the find-only option.
  it('reports the total it computes rather than the find-only includeTotal option', async () => {
    const { repository, context, table } = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'count-trace',
      rows: [
        { name: 'Alpha', age: 1 },
        { name: 'Beta', age: 2 },
        { name: 'Gamma', age: 3 },
      ],
    });
    const tracer = new NoopTracer();
    const span = {
      setAttribute: vi.fn(),
      setAttributes: vi.fn(),
      recordError: vi.fn(),
      end: vi.fn(),
    };
    vi.spyOn(tracer, 'startSpan').mockReturnValue(span);

    const result = await repository.count({ ...context, tracer }, table);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toBe(3);
    for (const spanName of ['teable.repository.record.count', 'teable.table.query.db.count']) {
      expect(tracer.startSpan).toHaveBeenCalledWith(
        spanName,
        expect.objectContaining({
          'teable.query.source': 'repository.record_count',
          'teable.query.include_total': true,
        })
      );
    }
  });

  // T7308: counts are unbudgeted by default. A configured budget runs them in
  // their own transaction with a transaction-local `statement_timeout`, so a
  // pathological count fails fast instead of holding a pooled connection.
  describe('count statement budget', () => {
    const buildRepository = (statementBudgetMs: number) =>
      new PostgresTableRecordQueryRepository(
        new TableRecordQueryBuilderManager(
          db,
          {} as unknown as ITableRepository,
          new Pg16TypeValidationStrategy()
        ),
        db,
        createLogger(),
        { statementBudgetMs }
      );

    const runCount = async (seed: string, statementBudgetMs: number, failWithSqlState?: string) => {
      const { table, context } = await setupRepositoryFixture({
        db,
        createdSchemas,
        seed,
        rows: [
          { name: 'Alpha', age: 1 },
          { name: 'Beta', age: 2 },
          { name: 'Gamma', age: 3 },
        ],
      });
      driver.countProbe = { setting: null, failWithSqlState: failWithSqlState ?? null };
      driver.queries.length = 0;

      try {
        const result = await buildRepository(statementBudgetMs).count(context, table);
        return { result, setting: driver.countProbe.setting };
      } finally {
        driver.countProbe = { setting: null, failWithSqlState: null };
      }
    };

    it('leaves the count unbudgeted when no budget is configured', async () => {
      const { result, setting } = await runCount('budget-off', 0);

      expect(result.isOk()).toBe(true);
      if (result.isErr()) return;
      expect(result.value).toBe(3);
      expect(setting).toBe('0');
      expect(driver.queries.some((query) => query.sql.includes('statement_timeout'))).toBe(false);
    });

    it('arms the budget for the count statement when one is configured', async () => {
      const { result, setting } = await runCount('budget-armed', 2_000);

      expect(result.isOk()).toBe(true);
      if (result.isErr()) return;
      expect(result.value).toBe(3);
      expect(setting).toMatch(/^(2000ms|2s)$/);
    });

    it('classifies a cancelled count as a statement timeout', async () => {
      const { result } = await runCount('budget-exceeded', 2_000, '57014');

      expect(result.isErr()).toBe(true);
      if (result.isOk()) return;
      expect(result.error.code).toBe('db.statement_timeout');
      expect((result.error.details as { pgCode?: string } | undefined)?.pgCode).toBe('57014');
    });
  });

  // T7323: the budget is not a count-only knob. Every statement these read paths
  // issue against user data runs under it, and with no budget configured none of
  // them opens the extra transaction.
  describe('statement budget coverage', () => {
    const budgetedRepository = (statementBudgetMs: number) =>
      new PostgresTableRecordQueryRepository(
        new TableRecordQueryBuilderManager(
          db,
          {} as unknown as ITableRepository,
          new Pg16TypeValidationStrategy()
        ),
        db,
        createLogger(),
        { statementBudgetMs }
      );

    /**
     * One call per read path the budget covers: the page query with and without its
     * companion count, the grouped read, the search match flags, the view index, a
     * single record, an explicit count and the stream batches. Ids are returned as
     * fixture row indexes so two runs with different schemas stay comparable.
     */
    const runReadPaths = async (seed: string, statementBudgetMs: number) => {
      const fixture = await setupRepositoryFixture({
        db,
        createdSchemas,
        seed,
        statusOptions: ['open', 'closed'],
        rows: [
          { name: 'Alpha', age: 10, status: 'open' },
          { name: 'Beta', age: 20, status: 'closed' },
          { name: 'Gamma', age: 30, status: 'open' },
        ],
      });
      const repository = budgetedRepository(statementBudgetMs);
      const { context, table } = fixture;
      const rowIndex = (recordId: string) => fixture.insertedRecordIds.indexOf(recordId);
      const rowIndexes = (records: ReadonlyArray<{ id: string }>) =>
        records.map((record) => rowIndex(record.id));
      const page = () =>
        OffsetPagination.create(
          PageLimit.create(2)._unsafeUnwrap(),
          PageOffset.create(0)._unsafeUnwrap()
        );
      const search = {
        search: RecordSearch.fromTuple(['Alpha', fixture.nameFieldId.toString(), true]),
        visibleFieldIds: [fixture.nameFieldId],
      };

      driver.queries.length = 0;
      const { value, settings, statements } = await probeDataStatements(driver, async () => {
        const paged = await repository.find(context, table, undefined, {
          mode: 'stored',
          pagination: page(),
          includeTotal: true,
          orderBy: [{ fieldId: fixture.ageFieldId, direction: 'asc' }],
        });
        const grouped = await repository.find(context, table, undefined, {
          mode: 'stored',
          includeTotal: false,
          groupBy: [{ fieldId: fixture.statusFieldId, direction: 'asc' }],
          groupLimit: 10,
        });
        const matched = await repository.find(context, table, undefined, {
          mode: 'stored',
          pagination: page(),
          search,
          includeSearchFieldMatches: true,
          searchIndexMode: 'matched',
        });
        const viewIndexed = await repository.find(context, table, undefined, {
          mode: 'stored',
          pagination: page(),
          search,
          includeSearchFieldMatches: true,
          searchIndexMode: 'view',
        });
        const single = await repository.findOne(
          context,
          table,
          RecordId.create(fixture.insertedRecordIds[1]!)._unsafeUnwrap()
        );
        const counted = await repository.count(context, table);
        // Two stream shapes on purpose: the offset strategy reads through find(), the
        // cursor strategy has its own page statement.
        const offsetStreamIds: string[] = [];
        for await (const row of repository.findStream(context, table, undefined, {
          mode: 'stored',
          batchSize: 2,
          pagination: { offset: 0, limit: 3 },
        })) {
          offsetStreamIds.push(unwrapOrThrow(row).id);
        }
        const cursorStreamIds: string[] = [];
        for await (const row of repository.findStream(context, table, undefined, {
          mode: 'stored',
          pagination: { cursor: '1', limit: 2 },
        })) {
          cursorStreamIds.push(unwrapOrThrow(row).id);
        }

        return {
          pageIds: rowIndexes(unwrapOrThrow(paged).records),
          total: unwrapOrThrow(paged).total,
          groupCounts: unwrapOrThrow(grouped).groups?.map((group) => group.count),
          matchedIds: rowIndexes(unwrapOrThrow(matched).records),
          matchedSearchCount: unwrapOrThrow(matched).searchMatches?.length ?? 0,
          viewIndexedIds: rowIndexes(unwrapOrThrow(viewIndexed).records),
          singleId: rowIndex(unwrapOrThrow(single).id),
          counted: unwrapOrThrow(counted),
          offsetStreamIds: offsetStreamIds.map(rowIndex),
          cursorStreamIds: cursorStreamIds.map(rowIndex),
        };
      });

      return {
        result: value,
        settings,
        statements,
        setConfigs: driver.queries.filter((query) =>
          query.sql.includes("set_config('statement_timeout'")
        ),
        transactions: driver.queries.filter((query) => query.sql === 'BEGIN'),
      };
    };

    it('runs every read path statement under the budget', async () => {
      const { result, settings, statements } = await runReadPaths('budget-coverage-armed', 1_500);

      expect(result.pageIds).toEqual([0, 1]);
      expect(result.total).toBe(3);
      expect(result.counted).toBe(3);
      expect(result.groupCounts).toEqual([2, 1]);
      expect(result.matchedSearchCount).toBe(1);
      expect(result.offsetStreamIds).toEqual([0, 1, 2]);
      expect(result.cursorStreamIds).toEqual([1, 2]);
      // 14 data statements: page + companion count, grouped page + group query, search
      // page + match flags, view page + match flags + row_number, findOne, count, two
      // offset stream batches, one cursor stream page. An exact count so a path that
      // stops issuing its query fails here, and settings so one that drops the budget
      // fails on the line below.
      expect(statements).toHaveLength(14);
      expect(new Set(settings)).toEqual(new Set(['1500ms']));
    });

    it('runs the same paths untouched when no budget is configured', async () => {
      const armed = await runReadPaths('budget-diff-on', 1_500);
      const unbudgeted = await runReadPaths('budget-diff-off', 0);

      expect(unbudgeted.setConfigs).toEqual([]);
      expect(unbudgeted.transactions).toEqual([]);
      expect(unbudgeted.settings).toEqual(armed.settings.map(() => '0'));
      expect(unbudgeted.statements).toHaveLength(armed.statements.length);
      expect(unbudgeted.result).toEqual(armed.result);
    });
  });

  it('selects and returns only projected field columns (plus system columns)', async () => {
    const baseId = BaseId.create(createId('bse', 'projection'))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', 'projection'))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', 'name'))._unsafeUnwrap();
    const ageFieldId = FieldId.create(createId('fld', 'age'))._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Projection Table')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .number()
      .withId(ageFieldId)
      .withName(FieldName.create('Age')._unsafeUnwrap())
      .done();
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    table
      .getField((field) => field.id().equals(nameFieldId))
      ._unsafeUnwrap()
      .setDbFieldName(DbFieldName.rehydrate('col_name')._unsafeUnwrap())
      ._unsafeUnwrap();
    table
      .getField((field) => field.id().equals(ageFieldId))
      ._unsafeUnwrap()
      .setDbFieldName(DbFieldName.rehydrate('col_age')._unsafeUnwrap())
      ._unsafeUnwrap();

    const schemaName = baseId.toString();
    const tableName = tableId.toString();
    const fullTableName = `${schemaName}.${tableName}`;
    createdSchemas.push(schemaName);

    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_age integer
      )
    `.execute(db);
    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id,
        __version,
        __auto_number,
        __created_time,
        __created_by,
        __last_modified_time,
        __last_modified_by,
        col_name,
        col_age
      )
      VALUES (
        ${createId('rec', 'projection')},
        1,
        1,
        ${'2025-01-01T00:00:00.000Z'},
        ${'usr_creator'},
        ${'2025-01-02T00:00:00.000Z'},
        ${'usr_modifier'},
        ${'Alice'},
        ${18}
      )
    `.execute(db);

    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const result = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: [nameFieldId],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(driver.queries).toHaveLength(1);
    expect({
      sql: driver.queries[0].sql,
      parameters: driver.queries[0].parameters,
    }).toMatchInlineSnapshot(`
      {
        "parameters": [],
        "sql": "select "t"."__id" as "__id", "t"."__version" as "__version", "t"."__auto_number" as "__auto_number", "t"."__created_time" as "__created_time", "t"."__created_by" as "__created_by", "t"."__last_modified_time" as "__last_modified_time", "t"."__last_modified_by" as "__last_modified_by", "t"."col_name" as "col_name" from "bseprojection000000"."tblprojection000000" as "t" order by "t"."__auto_number" asc",
      }
    `);
    expect(driver.queries[0].sql).not.toContain('"col_age"');

    const firstRow = driver.rowSnapshots[0]?.[0];
    expect(firstRow).toBeDefined();
    expect(Object.keys(firstRow ?? {}).sort()).toEqual(
      [
        '__id',
        '__version',
        '__auto_number',
        '__created_time',
        '__created_by',
        '__last_modified_time',
        '__last_modified_by',
        'col_name',
      ].sort()
    );
    expect(firstRow).toMatchObject({
      col_name: 'Alice',
    });
    expect(firstRow).not.toHaveProperty('col_age');

    const record = result.value.records[0];
    expect(Object.keys(record.fields)).toEqual([nameFieldId.toString()]);
    expect(record.fields[nameFieldId.toString()]).toBe('Alice');
    expect(record.fields).not.toHaveProperty(ageFieldId.toString());
  });

  it('counts matching rows with count(*) and does not select record columns', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'count-only',
      rows: [
        { name: 'Alice', age: 10 },
        { name: 'Bob', age: 20 },
        { name: 'Cara', age: 30 },
      ],
    });

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const result = await fixture.repository.count(fixture.context, fixture.table, undefined, {
      mode: 'stored',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value).toBe(3);
    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0].sql).toContain('count(*)');
    expect(driver.queries[0].sql).not.toContain('col_name');
    expect(driver.queries[0].sql).not.toContain('__auto_number');
  });

  it('counts each matching cell and excludes cells hidden by field masks', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cell-match-count',
      rows: [
        { name: '10', age: 10 },
        { name: 'no match', age: 20 },
      ],
    });
    const search = {
      search: RecordSearch.fromTuple(['10', '', true]),
      visibleFieldIds: [fixture.nameFieldId, fixture.ageFieldId],
    };

    const unmasked = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      { mode: 'stored', search }
    );
    const masked = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        search,
        fieldMasks: [
          {
            fieldId: fixture.ageFieldId.toString(),
            visibleWhen: RecordByIdsSpec.create([]),
          },
        ],
      }
    );

    expect(unmasked._unsafeUnwrap()).toBe(2);
    expect(masked._unsafeUnwrap()).toBe(1);
  });

  it('prefilters cell match counting through the generated search document only with complete coverage', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cell-match-prefilter',
      rows: [
        { name: '100', age: 100 },
        { name: 'no match', age: 20 },
      ],
    });
    const search = {
      search: RecordSearch.fromTuple(['100', '', true]),
      visibleFieldIds: [fixture.nameFieldId, fixture.ageFieldId],
    };
    const accessPath = (coveredFieldIds: FieldId[]): IRecordSearchAccessPath => ({
      kind: 'generated_text',
      searchScope: 'all_fields',
      fieldIds: coveredFieldIds,
      document: {
        generatedColumnName: '__tqops_search_document',
        provider: 'pg_trgm',
        coveredFieldIds,
        ready: true,
      },
    });

    await sql`
      ALTER TABLE ${sql.table(fixture.fullTableName)}
      ADD COLUMN __tqops_search_document text GENERATED ALWAYS AS (
        lower(coalesce(col_name, '') || ' ' || coalesce(col_age::text, ''))
      ) STORED
    `.execute(db);

    driver.queries.length = 0;
    const covered = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        search,
        searchAccessPath: accessPath([fixture.nameFieldId, fixture.ageFieldId]),
      }
    );

    expect(covered._unsafeUnwrap()).toBe(2);
    const coveredSql = driver.queries.at(-1)?.sql.toLowerCase() ?? '';
    expect(coveredSql).toContain('"t"."__tqops_search_document" like lower(');
    expect(coveredSql).toContain('ilike');

    driver.queries.length = 0;
    const partial = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        search,
        searchAccessPath: accessPath([fixture.nameFieldId]),
      }
    );

    expect(partial._unsafeUnwrap()).toBe(2);
    expect(driver.queries.at(-1)?.sql.toLowerCase() ?? '').not.toContain('__tqops_search_document');

    driver.queries.length = 0;
    const masked = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        search,
        searchAccessPath: accessPath([fixture.nameFieldId, fixture.ageFieldId]),
        fieldMasks: [
          {
            fieldId: fixture.ageFieldId.toString(),
            visibleWhen: RecordByIdsSpec.create([]),
          },
        ],
      }
    );

    expect(masked._unsafeUnwrap()).toBe(1);
    expect(driver.queries.at(-1)?.sql.toLowerCase() ?? '').toContain(
      '"t"."__tqops_search_document" like lower('
    );
  });

  it('keeps counting cells beyond the twentieth searched field and skips hidden ones', async () => {
    const seed = 'cell-match-wide';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const fieldIds = Array.from({ length: 21 }, (_, index) =>
      FieldId.create(createId('fld', `w${index}-${seed}`))._unsafeUnwrap()
    );
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Wide search table')._unsafeUnwrap());
    fieldIds.forEach((fieldId, index) => {
      const fieldBuilder = builder
        .field()
        .singleLineText()
        .withId(fieldId)
        .withName(FieldName.create(`F${index}`)._unsafeUnwrap());
      if (index === 0) {
        fieldBuilder.primary();
      }
      fieldBuilder.done();
    });
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    fieldIds.forEach((fieldId, index) => {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(`col_f${index}`)._unsafeUnwrap())
        ._unsafeUnwrap();
    });

    const schemaName = baseId.toString();
    const tableName = tableId.toString();
    const fullTableName = `${schemaName}.${tableName}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    const columnDefinitions = sql.join(
      fieldIds.map((_, index) => sql`${sql.id(`col_f${index}`)} text`),
      sql`, `
    );
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        ${columnDefinitions}
      )
    `.execute(db);

    for (const [index, matchIndex] of [20, -1].entries()) {
      const values = sql.join(
        fieldIds.map(
          (_, fieldIndex) => sql`${fieldIndex === matchIndex ? 'needle' : `cell-${fieldIndex}`}`
        ),
        sql`, `
      );
      const columns = sql.join(
        fieldIds.map((_, fieldIndex) => sql`${sql.id(`col_f${fieldIndex}`)}`),
        sql`, `
      );
      await sql`
        INSERT INTO ${sql.table(fullTableName)}
          (__id, __version, __auto_number, __created_time, __created_by, __last_modified_time, __last_modified_by, ${columns})
        VALUES (${createId('rec', `${index}-${seed}`)}, 1, ${index + 1},
          ${'2025-01-01T00:00:00.000Z'}, ${'usr_creator'},
          ${'2025-01-02T00:00:00.000Z'}, ${'usr_modifier'}, ${values})
      `.execute(db);
    }

    const documentParts = sql.join(
      fieldIds.map((_, index) => sql`coalesce(${sql.id(`col_f${index}`)}, '')`),
      sql` || ' ' || `
    );
    await sql`
      ALTER TABLE ${sql.table(fullTableName)}
      ADD COLUMN __tqops_search_document text GENERATED ALWAYS AS (lower(${documentParts})) STORED
    `.execute(db);

    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const accessPath: IRecordSearchAccessPath = {
      kind: 'generated_text',
      searchScope: 'selected_fields',
      fieldIds: fieldIds,
      document: {
        generatedColumnName: '__tqops_search_document',
        provider: 'pg_trgm',
        coveredFieldIds: fieldIds,
        ready: true,
      },
    };
    const searchWith = (visibleFieldIds: FieldId[]) => ({
      search: RecordSearch.fromTuple(['needle', '', true]),
      visibleFieldIds,
    });

    driver.queries.length = 0;
    const allFields = await repository.countSearchMatches(context, table, undefined, {
      mode: 'stored',
      search: searchWith(fieldIds),
      searchAccessPath: accessPath,
    });

    expect(allFields._unsafeUnwrap()).toBe(1);
    const allFieldsSql = driver.queries.at(-1)?.sql.toLowerCase() ?? '';
    expect(allFieldsSql).toContain('"t"."__tqops_search_document" like lower(');
    expect(allFieldsSql).toContain('"t"."col_f20"');

    driver.queries.length = 0;
    const hidden = await repository.countSearchMatches(context, table, undefined, {
      mode: 'stored',
      search: searchWith(fieldIds.slice(0, 20)),
      searchAccessPath: accessPath,
    });

    expect(hidden._unsafeUnwrap()).toBe(0);
    expect(driver.queries.at(-1)?.sql.toLowerCase() ?? '').not.toContain('"t"."col_f20"');
  });

  it('drops the cell count prefilter once too many rows match the document', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cell-match-selectivity',
      rows: [{ name: 'rare-token', age: 1 }],
    });
    await sql`
      ALTER TABLE ${sql.table(fixture.fullTableName)}
      ADD COLUMN __tqops_search_document text GENERATED ALWAYS AS (
        lower(coalesce(col_name, '') || ' ' || coalesce(col_age::text, ''))
      ) STORED
    `.execute(db);
    // 2_401 matching rows exceed the 2_000-candidate cap, so the document recheck
    // would read more than the plain scan on a wide table.
    await sql`
      INSERT INTO ${sql.table(fixture.fullTableName)} (
        __id, __version, __auto_number, __created_time, __created_by,
        __last_modified_time, __last_modified_by, col_name, col_age
      )
      SELECT 'recbulk' || g, 1, 100 + g, now(), 'usr_creator', now(), 'usr_modifier',
        'common', g
      FROM generate_series(1, 2_400) AS g
    `.execute(db);
    const accessPath: IRecordSearchAccessPath = {
      kind: 'generated_text',
      searchScope: 'selected_fields',
      fieldIds: [fixture.nameFieldId, fixture.ageFieldId],
      document: {
        generatedColumnName: '__tqops_search_document',
        provider: 'pg_trgm',
        coveredFieldIds: [fixture.nameFieldId, fixture.ageFieldId],
        ready: true,
      },
    };
    const searchAll = (value: string) => ({
      search: RecordSearch.fromTuple([value, '', true]),
      visibleFieldIds: [fixture.nameFieldId, fixture.ageFieldId],
    });

    driver.queries.length = 0;
    const commonWord = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      { mode: 'stored', search: searchAll('common'), searchAccessPath: accessPath }
    );

    expect(commonWord._unsafeUnwrap()).toBe(2_400);
    expect(driver.queries).toHaveLength(2);
    expect(driver.queries[0]?.sql.toLowerCase() ?? '').toContain('limit');
    expect(driver.queries.at(-1)?.sql.toLowerCase() ?? '').not.toContain('__tqops_search_document');

    driver.queries.length = 0;
    const rareWord = await fixture.repository.countSearchMatches(
      fixture.context,
      fixture.table,
      undefined,
      { mode: 'stored', search: searchAll('rare-token'), searchAccessPath: accessPath }
    );

    expect(rareWord._unsafeUnwrap()).toBe(1);
    expect(driver.queries).toHaveLength(2);
    expect(driver.queries.at(-1)?.sql.toLowerCase() ?? '').toContain(
      '"t"."__tqops_search_document" like lower('
    );
  });

  it('orders by auto_number once when the view row column is missing', async () => {
    const baseId = BaseId.create(createId('bse', 'row-order-fallback'))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', 'row-order-fallback'))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', 'row-name'))._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Row order fallback')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    table
      .getField((field) => field.id().equals(nameFieldId))
      ._unsafeUnwrap()
      .setDbFieldName(DbFieldName.rehydrate('col_name')._unsafeUnwrap())
      ._unsafeUnwrap();

    const schemaName = baseId.toString();
    const tableName = tableId.toString();
    const fullTableName = `${schemaName}.${tableName}`;
    createdSchemas.push(schemaName);

    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text
      )
    `.execute(db);
    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id, __version, __auto_number, __created_time, __created_by,
        __last_modified_time, __last_modified_by, col_name
      )
      VALUES (
        ${createId('rec', 'row-order-fallback')},
        1,
        1,
        ${'2025-01-01T00:00:00.000Z'},
        ${'usr_creator'},
        ${'2025-01-02T00:00:00.000Z'},
        ${'usr_modifier'},
        ${'Alice'}
      )
    `.execute(db);

    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const viewId = table.views()[0]!.id().toString();

    driver.queries.length = 0;

    const result = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: [nameFieldId],
      orderBy: [
        { column: `__row_${viewId}`, direction: 'asc' },
        { column: '__auto_number', direction: 'asc' },
      ],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    const selectQuery = driver.queries.find(
      (query) => query.sql.includes('from "') && query.sql.includes('order by')
    );
    expect(selectQuery).toBeDefined();
    expect(selectQuery?.sql).toContain('order by "t"."__auto_number" asc');
    expect(selectQuery?.sql).not.toContain('"t"."__auto_number" is null');
    expect(selectQuery?.sql.match(/"t"."__auto_number" asc/g)).toEqual(['"t"."__auto_number" asc']);
  });

  it('extracts distinct IDs from single and multiple User Fields within the Record scope', async () => {
    const seed = 'collaborators';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', 'collab-name'))._unsafeUnwrap();
    const ownerFieldId = FieldId.create(createId('fld', 'collab-owner'))._unsafeUnwrap();
    const teamFieldId = FieldId.create(createId('fld', 'collab-team'))._unsafeUnwrap();
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Collaborator records')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .user()
      .withId(ownerFieldId)
      .withName(FieldName.create('Owner')._unsafeUnwrap())
      .done();
    builder
      .field()
      .user()
      .withId(teamFieldId)
      .withName(FieldName.create('Team')._unsafeUnwrap())
      .withMultiplicity(UserMultiplicity.multiple())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    for (const [fieldId, dbFieldName] of [
      [nameFieldId, 'col_name'],
      [ownerFieldId, 'col_owner'],
      [teamFieldId, 'col_team'],
    ] as const) {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(dbFieldName)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const schemaName = baseId.toString();
    const fullTableName = `${schemaName}.${tableId.toString()}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_owner jsonb,
        col_team jsonb
      )
    `.execute(db);
    const firstRecordId = createId('rec', 'collab-first');
    const secondRecordId = createId('rec', 'collab-second');
    await sql`
      INSERT INTO ${sql.table(fullTableName)} (
        __id, __version, col_name, col_owner, col_team
      ) VALUES
        (
          ${firstRecordId}, 1, 'First',
          ${JSON.stringify({ id: 'usr1', title: 'Alice' })}::jsonb,
          ${JSON.stringify([
            { id: 'usr1', title: 'Alice' },
            { id: 'usr2', title: 'Bob' },
          ])}::jsonb
        ),
        (
          ${secondRecordId}, 1, 'Second',
          ${JSON.stringify({ id: 'usr1', title: 'Alice' })}::jsonb,
          ${JSON.stringify([
            { id: 'usr2', title: 'Bob' },
            { id: 'usr3', title: 'Carol' },
          ])}::jsonb
        )
    `.execute(db);
    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const ownerField = table
      .getField((field) => field.id().equals(ownerFieldId))
      ._unsafeUnwrap() as Parameters<typeof repository.findDistinctUserIds>[2];
    const teamField = table
      .getField((field) => field.id().equals(teamFieldId))
      ._unsafeUnwrap() as Parameters<typeof repository.findDistinctUserIds>[2];
    const firstRecordSpec = RecordByIdsSpec.create([
      RecordId.create(firstRecordId)._unsafeUnwrap(),
    ]);

    expect(
      [...(await repository.findDistinctUserIds(context, table, ownerField))._unsafeUnwrap()].sort()
    ).toEqual(['usr1']);
    expect(
      [
        ...(
          await repository.findDistinctUserIds(context, table, teamField, firstRecordSpec)
        )._unsafeUnwrap(),
      ].sort()
    ).toEqual(['usr1', 'usr2']);

    expect(driver.queries.at(-1)?.sql).toContain('jsonb_array_elements');

    // T7323: this read is budgeted like the rest of the repository's data statements.
    const withBudget = await probeDataStatements(driver, async () => {
      const repositoryWithBudget = new PostgresTableRecordQueryRepository(
        manager,
        db,
        createLogger(),
        { statementBudgetMs: 2_000 }
      );
      return unwrapOrThrow(
        await repositoryWithBudget.findDistinctUserIds(context, table, teamField, firstRecordSpec)
      );
    });
    expect([...withBudget.value].sort()).toEqual(['usr1', 'usr2']);
    expect(withBudget.settings).toEqual(
      ['2000ms'].map(() => expect.stringMatching(/^(2000ms|2s)$/))
    );
  });

  it('lists Base/Space collaborators by name only and excludes system users', async () => {
    await sql`
      CREATE TABLE users (
        id text PRIMARY KEY,
        name text NOT NULL,
        email text,
        avatar text,
        is_system boolean
      )
    `.execute(db);
    await sql`
      CREATE TABLE "base" (
        id text PRIMARY KEY,
        space_id text NOT NULL
      )
    `.execute(db);
    await sql`
      CREATE TABLE collaborator (
        id text PRIMARY KEY,
        resource_type text NOT NULL,
        resource_id text NOT NULL,
        principal_id text NOT NULL,
        principal_type text NOT NULL,
        created_time timestamptz NOT NULL
      )
    `.execute(db);
    const baseId = BaseId.create(createId('bse', 'directory'))._unsafeUnwrap();
    const spaceId = createId('spc', 'directory');
    await sql`
      INSERT INTO "base" (id, space_id) VALUES (${baseId.toString()}, ${spaceId})
    `.execute(db);
    await sql`
      INSERT INTO users (id, name, email, avatar, is_system) VALUES
        ('usr-alice', 'Alice', 'private-alice@example.com', 'alice.png', false),
        ('usr-bob', 'Bob', 'private-bob@example.com', NULL, NULL),
        ('usr-system', 'System', 'system@example.com', NULL, true)
    `.execute(db);
    await sql`
      INSERT INTO collaborator (
        id, resource_type, resource_id, principal_id, principal_type, created_time
      ) VALUES
        ('clb-alice', 'base', ${baseId.toString()}, 'usr-alice', 'user', '2025-01-03'),
        ('clb-bob', 'space', ${spaceId}, 'usr-bob', 'user', '2025-01-02'),
        ('clb-system', 'space', ${spaceId}, 'usr-system', 'user', '2025-01-01')
    `.execute(db);
    const service = new PostgresCollaboratorDirectoryService(db);
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const firstPage = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const defaultPage = OffsetPagination.create(
      PageLimit.create(50)._unsafeUnwrap(),
      PageOffset.zero()
    );

    expect(
      (await service.listBaseUsers(context, baseId, { pagination: firstPage }))._unsafeUnwrap()
    ).toEqual([{ id: 'usr-alice', name: 'Alice', avatar: 'alice.png' }]);
    expect(
      (
        await service.listBaseUsers(context, baseId, {
          pagination: defaultPage,
          search: 'private-alice@example.com',
        })
      )._unsafeUnwrap()
    ).toEqual([]);
    expect(
      (
        await service.listUsersByIds(context, ['usr-alice', 'usr-bob', 'usr-alice'], {
          pagination: defaultPage,
          search: 'Bob',
        })
      )._unsafeUnwrap()
    ).toEqual([{ id: 'usr-bob', name: 'Bob', avatar: null }]);
  });

  it('keeps an empty projection as id-only instead of falling back to all fields', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'empty-projection',
      rows: [{ name: 'A', age: 10 }],
    });

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      projectionFieldIds: [],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0].sql).not.toContain('"col_name"');
    expect(driver.queries[0].sql).not.toContain('"col_age"');
    expect(result.value.records[0]?.fields).toEqual({});
  });

  it('matches persisted record IDs exactly inside the scoped id-only list query', async () => {
    const prefixedId = "rec-imported_o'brien";
    const unprefixedId = 'legacy.imported-2';
    const deniedByFilter = 'rec-imported-3';
    const deniedByScope = 'rec-imported-4';
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'persisted-ids',
      rows: [
        { id: prefixedId, name: 'Visible', age: 10 },
        { id: unprefixedId, name: 'Visible', age: 10 },
        { id: deniedByFilter, name: 'Other', age: 10 },
        { id: deniedByScope, name: 'Visible', age: 20 },
        { id: "rec-importedXo'brien", name: 'Visible', age: 10 },
      ],
    });
    const selectedRecordIds = [prefixedId, unprefixedId, deniedByFilter, deniedByScope];
    const rowScope = buildRecordConditionSpec(fixture.table, {
      fieldId: fixture.ageFieldId.toString(),
      operator: 'is',
      value: 10,
    })._unsafeUnwrap();
    const query = ListTableRecordsQuery.create(
      {
        tableId: fixture.table.id().toString(),
        selectedRecordIds,
        filter: { fieldId: fixture.nameFieldId.toString(), operator: 'is', value: 'Visible' },
        projection: [],
        limit: selectedRecordIds.length,
        includeTotal: false,
        ignoreViewQuery: true,
        fieldKeyType: FieldKeyType.Id,
      },
      { table: fixture.table, idsOnly: true, queryScope: { recordSpec: rowScope } }
    )._unsafeUnwrap();
    const handler = new ListTableRecordsHandler(
      new MemoryTableRepository(),
      fixture.repository,
      createLogger()
    );

    driver.queries.length = 0;
    const result = await handler.handle(fixture.context, query);

    expect(new Set(result._unsafeUnwrap().records.map((record) => record.id))).toEqual(
      new Set([prefixedId, unprefixedId])
    );
    const membershipQuery = driver.queries.find(({ sql }) => sql.includes('"t"."__id" = any('));
    expect(membershipQuery?.parameters).toContainEqual(selectedRecordIds);
    expect(membershipQuery?.sql).not.toContain(prefixedId);
    expect(RecordId.create(prefixedId).isErr()).toBe(true);
  });

  it('preserves explicit recordIdsOrder in SQL before pagination', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'ordered-ids',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 30 },
      ],
    });
    const orderedIds = [
      RecordId.create(fixture.insertedRecordIds[2]!)._unsafeUnwrap(),
      RecordId.create(fixture.insertedRecordIds[0]!)._unsafeUnwrap(),
    ];

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const result = await fixture.repository.find(
      fixture.context,
      fixture.table,
      RecordByIdsSpec.create(orderedIds),
      {
        mode: 'stored',
        includeTotal: false,
        recordIdsOrder: orderedIds,
      }
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(result.value.records.map((record) => record.id)).toEqual(
      orderedIds.map((recordId) => recordId.toString())
    );
    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0].sql).toContain('"t"."__id" = any($1::text[])');
    expect(driver.queries[0].sql).toContain('order by array_position($2::text[], "t"."__id")');
    expect(driver.queries[0].sql).not.toContain('order by "t"."__auto_number"');
    expect(driver.queries[0].parameters).toEqual([
      orderedIds.map((recordId) => recordId.toString()),
      orderedIds.map((recordId) => recordId.toString()),
    ]);
  });

  it('aggregates ordered group counts inside the filtered record scope', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'group-counts',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 20 },
        { name: 'D', age: 30 },
      ],
    });
    const allowedIds = fixture.insertedRecordIds.slice(1);
    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const result = await fixture.repository.find(
      fixture.context,
      fixture.table,
      RecordByIdsSpec.create(allowedIds.map((id) => RecordId.create(id)._unsafeUnwrap())),
      {
        mode: 'stored',
        includeTotal: true,
        groupBy: [{ fieldId: fixture.ageFieldId, direction: 'desc' }],
        groupLimit: 1,
      }
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.total).toBe(3);
    expect(result.value.groups).toEqual([
      { fields: { [fixture.ageFieldId.toString()]: 30 }, count: 1 },
    ]);
    expect(driver.queries).toHaveLength(2);
    const groupQuery = driver.queries.find((query) => query.sql.includes('group by'));
    expect(groupQuery?.sql).toContain('sum(count(*)) over ()');
  });

  it('groups parameterized masked values through the outer group alias (T6997)', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'masked-group-counts',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 20 },
        { name: 'D', age: 30 },
      ],
    });
    const visibleIds = fixture.insertedRecordIds
      .slice(0, 2)
      .map((id) => RecordId.create(id)._unsafeUnwrap());

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: true,
      groupBy: [{ fieldId: fixture.ageFieldId, direction: 'asc' }],
      groupLimit: 10,
      fieldMasks: [
        {
          fieldId: fixture.ageFieldId.toString(),
          visibleWhen: RecordByIdsSpec.create(visibleIds),
        },
      ],
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.total).toBe(4);
    expect(result.value.groups).toHaveLength(3);
    expect(result.value.groups).toEqual(
      expect.arrayContaining([
        { fields: { [fixture.ageFieldId.toString()]: null }, count: 2 },
        { fields: { [fixture.ageFieldId.toString()]: 10 }, count: 1 },
        { fields: { [fixture.ageFieldId.toString()]: 20 }, count: 1 },
      ])
    );
  });

  it('groups errored computed fields as null instead of stale stored values', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'errored-group',
      includeErroredFormula: true,
      rows: [
        { name: 'A', age: 10, staleComputed: 'stale-a' },
        { name: 'B', age: 20, staleComputed: 'stale-b' },
      ],
    });

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      groupBy: [{ fieldId: fixture.formulaFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.groups).toEqual([
      { fields: { [fixture.formulaFieldId.toString()]: null }, count: 2 },
    ]);
    const groupQuery = driver.queries.find((query) => query.sql.includes('group by'));
    expect(groupQuery?.sql).toContain('NULL::text');
    expect(groupQuery?.sql).not.toContain('"t"."col_broken_formula"');
  });

  it('orders single-select groups by configured option order with v1 null semantics', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'group-select-order',
      statusOptions: ['Done', 'Blocked', 'Open'],
      rows: [
        { name: 'A', age: 10, status: 'Open' },
        { name: 'B', age: 20, status: null },
        { name: 'C', age: 30, status: 'Done' },
        { name: 'D', age: 40, status: 'Blocked' },
      ],
    });

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      groupBy: [{ fieldId: fixture.statusFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.total).toBe(4);
    expect(
      result.value.groups?.map((group) => group.fields[fixture.statusFieldId.toString()])
    ).toEqual([null, 'Done', 'Blocked', 'Open']);
  });

  it.each([
    [100, false],
    [18_000, false],
    [100, true],
    [18_000, true],
  ] as const)(
    'counts %i invalid date values among 20,000 inputs (distinct timestamps: %s)',
    async (invalid, distinct) => {
      const { repository, context, table, nameFieldId, fullTableName } =
        await setupRepositoryFixture({
          db,
          createdSchemas,
          seed: `loss-date-${distinct}-${invalid}`,
          rows: [],
        });
      await sql`INSERT INTO ${sql.table(fullTableName)} (__id, __version, col_name)
      SELECT 'rec' || lpad(i::text, 16, '0'), 1,
        CASE WHEN i > ${20_000 - invalid} THEN '02/30/2026' ELSE '01/01/2026' END ||
        CASE WHEN ${distinct} THEN to_char(i * interval '1 second', ' HH24:MI:SS') ELSE '' END
      FROM generate_series(1, 20000) i`.execute(db);
      const target = createDateField({
        id: nameFieldId,
        name: FieldName.create('Converted')._unsafeUnwrap(),
      })._unsafeUnwrap();
      const aggregation = table
        .createRecordAggregation({
          viewId: table.defaultView()._unsafeUnwrap().id().toString(),
          fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'filled' }],
          groupBy: [],
        })
        ._unsafeUnwrap();
      const result = await repository.aggregate(context, table, aggregation, undefined, {
        conversionTarget: target,
      });
      expect(result._unsafeUnwrap()).toMatchObject([{ value: 20_000, clearedCellCount: invalid }]);
    }
  );

  it.each([TimeFormatting.None, TimeFormatting.Hour24, TimeFormatting.Hour12])(
    'previews day-first dates independently of %s clock display',
    async (time) => {
      const { repository, context, table, nameFieldId } = await setupRepositoryFixture({
        db,
        createdSchemas,
        seed: `preview-clock-${time.replace(/[^a-z]/gi, '')}`,
        rows: [
          '03/04/2026',
          '03/04/2026 14:30',
          '03/04/2026 2:30 PM',
          '03/20/2026 14:30',
          '03/20/2026 2:30 PM',
          '03/04/2026 14:30:60',
          '2026-04-03 24:00',
          '2026-04-03T24:00:00Z',
          '2026-04-03T24:00:00+08:00',
          '2026-04-04 00:00',
          '03/04/2026 24:00',
          '2026-04-03T24:00:00.000Z',
          '2026-04-03 24:01',
          '2026-04-03T24:00:01Z',
          '2026-04-03T24:00:00.001Z',
          '2026-04-03 23:59:60',
        ].map((name) => ({ name, age: 10 })),
      });
      const target = createDateField({
        id: nameFieldId,
        name: FieldName.create('Converted')._unsafeUnwrap(),
        formatting: DateTimeFormatting.create({
          date: DateFormattingPreset.European,
          time,
          timeZone: 'Asia/Shanghai',
        })._unsafeUnwrap(),
      })._unsafeUnwrap();
      const aggregation = table
        .createRecordAggregation({
          viewId: table.defaultView()._unsafeUnwrap().id().toString(),
          fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'filled' }],
          groupBy: [],
        })
        ._unsafeUnwrap();
      const result = await repository.aggregate(context, table, aggregation, undefined, {
        conversionTarget: target,
      });
      expect(result._unsafeUnwrap()).toMatchObject([{ value: 16, clearedCellCount: 7 }]);
    }
  );

  it('counts only populated text lost when converting to date', async () => {
    const { repository, context, table, nameFieldId } = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'preview-date',
      rows: ['03/20/2026', 'Dec 1, 2026', '20 Dec 2026', '02/30/2026', ''].map((name) => ({
        name,
        age: 10,
      })),
    });
    const target = createDateField({
      id: nameFieldId,
      name: FieldName.create('Converted')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const aggregation = table
      .createRecordAggregation({
        viewId: table.defaultView()._unsafeUnwrap().id().toString(),
        fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'filled' }],
        groupBy: [],
      })
      ._unsafeUnwrap();
    const result = await repository.aggregate(context, table, aggregation, undefined, {
      conversionTarget: target,
    });
    expect(result._unsafeUnwrap()).toMatchObject([{ value: 5, clearedCellCount: 1 }]);
  });

  it.each([
    { shape: 'repeated', invalid: 100 },
    { shape: 'repeated', invalid: 18_000 },
    { shape: 'distinct', invalid: 100 },
    { shape: 'distinct', invalid: 18_000 },
    { shape: 'long text', invalid: 20_000 },
  ])(
    'counts $invalid invalid number values among 20,000 $shape inputs',
    async ({ shape, invalid }) => {
      const { repository, context, table, nameFieldId, fullTableName } =
        await setupRepositoryFixture({
          db,
          createdSchemas,
          seed: 'loss-number-' + invalid,
          rows: [],
        });
      const valid = shape === 'repeated' ? sql`'1,250.00'` : sql`to_char(i + 1000, 'FM99,999.00')`;
      const rejected = {
        repeated: sql`'12abc'`,
        distinct: sql`i::text || 'abc'`,
        'long text': sql`repeat('not an amount ', 20) || i::text`,
      }[shape];
      await sql`INSERT INTO ${sql.table(fullTableName)} (__id, __version, col_name)
      SELECT 'rec' || lpad(i::text, 16, '0'), 1,
        CASE WHEN i > ${20_000 - invalid} THEN ${rejected} ELSE ${valid} END
      FROM generate_series(1, 20000) i`.execute(db);
      const target = NumberField.create({
        id: nameFieldId,
        name: FieldName.create('Converted')._unsafeUnwrap(),
      })._unsafeUnwrap();
      const aggregation = table
        .createRecordAggregation({
          viewId: table.defaultView()._unsafeUnwrap().id().toString(),
          fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'filled' }],
          groupBy: [],
        })
        ._unsafeUnwrap();
      const result = await repository.aggregate(context, table, aggregation, undefined, {
        conversionTarget: target,
      });
      expect(result._unsafeUnwrap()).toMatchObject([{ value: 20_000, clearedCellCount: invalid }]);
    }
  );

  it.each([
    { storage: 'text', values: ['1,250.00', '-$20', '1.5E+06', '12abc', ''], cleared: 1 },
    { storage: 'double precision', values: ['12.5', '-2', '3'], cleared: 0 },
  ])(
    'counts text conversion losses with $storage storage',
    async ({ storage, values, cleared }) => {
      const { repository, context, table, nameFieldId, fullTableName } =
        await setupRepositoryFixture({
          db,
          createdSchemas,
          seed: 'preview-number',
          rows: values.map((name) => ({ name, age: 10 })),
        });
      if (storage === 'double precision') {
        await sql`ALTER TABLE ${sql.table(fullTableName)} ALTER COLUMN col_name
        TYPE double precision USING col_name::double precision`.execute(db);
      }
      await sql`INSERT INTO ${sql.table(fullTableName)} (__id, __version, col_name)
      VALUES ('rec_null', 1, NULL)`.execute(db);
      const target = NumberField.create({
        id: nameFieldId,
        name: FieldName.create('Converted')._unsafeUnwrap(),
      })._unsafeUnwrap();
      const aggregation = table
        .createRecordAggregation({
          viewId: table.defaultView()._unsafeUnwrap().id().toString(),
          fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'filled' }],
          groupBy: [],
        })
        ._unsafeUnwrap();
      const result = await repository.aggregate(context, table, aggregation, undefined, {
        conversionTarget: target,
      });
      expect(result._unsafeUnwrap()).toMatchObject([
        { value: values.length, clearedCellCount: cleared },
      ]);
    }
  );
  it('buckets date groups at the field formatting granularity in its time zone', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'group-date-bucket',
      dateFieldTimeZone: 'Asia/Shanghai',
      rows: [
        // 2026-06-02 02:00 and 10:00 local (+08): same local day, one bucket.
        { name: 'A', age: 10, date: '2026-06-01T18:00:00.000Z' },
        { name: 'B', age: 20, date: '2026-06-02T02:00:00.000Z' },
        // 2026-06-03 04:00 local: next day.
        { name: 'C', age: 30, date: '2026-06-02T20:00:00.000Z' },
        { name: 'D', age: 40, date: null },
      ],
    });

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      groupBy: [{ fieldId: fixture.dateFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    const groups = result.value.groups?.map((group) => {
      const value = group.fields[fixture.dateFieldId.toString()];
      return {
        value: value == null ? null : new Date(value as string).toISOString(),
        count: group.count,
      };
    });
    // Day buckets keyed as timestamptz of local midnight (V1 parity).
    expect(groups).toEqual([
      { value: null, count: 1 },
      { value: '2026-06-01T16:00:00.000Z', count: 2 },
      { value: '2026-06-02T16:00:00.000Z', count: 1 },
    ]);
    const groupQuery = driver.queries.find((query) => query.sql.includes('group by'));
    expect(groupQuery?.sql).toContain('date_trunc');
  });

  it('aggregates date groups at the same formatting granularity as list grouping', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'agg-date-bucket',
      dateFieldTimeZone: 'Asia/Shanghai',
      rows: [
        { name: 'A', age: 10, date: '2026-06-01T18:00:00.000Z' },
        { name: 'B', age: 20, date: '2026-06-02T02:00:00.000Z' },
        { name: 'C', age: 30, date: '2026-06-02T20:00:00.000Z' },
        { name: 'D', age: 40, date: null },
      ],
    });
    const aggregation = fixture.table
      .createRecordAggregation({
        viewId: fixture.table.defaultView()._unsafeUnwrap().id().toString(),
        fields: [{ fieldId: fixture.ageFieldId.toString(), statisticFunc: 'sum' }],
        groupBy: [{ fieldId: fixture.dateFieldId.toString(), order: 'asc' }],
      })
      ._unsafeUnwrap();

    const result = await fixture.repository.aggregate(fixture.context, fixture.table, aggregation);

    expect(result.isOk()).toBe(true);
    const grouped = result
      ._unsafeUnwrap()
      .filter((value) => value.groupValues !== undefined)
      .map(({ value, groupValues }) => ({
        value,
        groupValue:
          groupValues?.[0] == null ? null : new Date(groupValues[0] as string).toISOString(),
      }));
    expect(grouped).toHaveLength(3);
    expect(grouped).toEqual(
      expect.arrayContaining([
        { value: 40, groupValue: null },
        { value: 30, groupValue: '2026-06-01T16:00:00.000Z' },
        { value: 30, groupValue: '2026-06-02T16:00:00.000Z' },
      ])
    );
    const groupQuery = driver.queries.find(
      (query) => query.sql.includes('date_trunc') && query.sql.includes('record_aggregation_scope')
    );
    expect(groupQuery?.sql).toContain('date_trunc');
  });

  it('merges user group buckets across stored collaborator snapshot variants', async () => {
    const seed = 'group-user-snapshot';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', `n-${seed}`))._unsafeUnwrap();
    const ownerFieldId = FieldId.create(createId('fld', `o-${seed}`))._unsafeUnwrap();
    const teamFieldId = FieldId.create(createId('fld', `t-${seed}`))._unsafeUnwrap();
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('User group snapshots')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .user()
      .withId(ownerFieldId)
      .withName(FieldName.create('Owner')._unsafeUnwrap())
      .done();
    builder
      .field()
      .user()
      .withId(teamFieldId)
      .withName(FieldName.create('Team')._unsafeUnwrap())
      .withMultiplicity(UserMultiplicity.multiple())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    for (const [fieldId, dbFieldName] of [
      [nameFieldId, 'col_name'],
      [ownerFieldId, 'col_owner'],
      [teamFieldId, 'col_team'],
    ] as const) {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(dbFieldName)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const schemaName = baseId.toString();
    const fullTableName = `${schemaName}.${tableId.toString()}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_owner jsonb,
        col_team jsonb
      )
    `.execute(db);
    // The same collaborator persisted with different write-time snapshots
    // (email/avatar drift) must land in one group bucket, not one per variant.
    const rows = [
      {
        name: 'A',
        owner: { id: 'usr1', title: 'Alice', email: 'alice@old.example' },
        team: [
          { id: 'usr1', title: 'Alice', email: 'alice@old.example' },
          { id: 'usr2', title: 'Bob' },
        ],
      },
      {
        name: 'B',
        owner: { id: 'usr1', title: 'Alice', email: 'alice@new.example', avatarUrl: 'https://x' },
        team: [
          { id: 'usr1', title: 'Alice', avatarUrl: 'https://x' },
          { id: 'usr2', title: 'Bob', email: 'bob@x.example' },
        ],
      },
      { name: 'C', owner: { id: 'usr2', title: 'Bob' }, team: null },
      { name: 'D', owner: null, team: null },
      // legacy scalar shape: a bare user id stored as the whole cell
      { name: 'E', owner: 'usr3', team: ['usr1', 'usr2'] },
      // non-array multi cells left behind by a single->multiple conversion
      { name: 'F', owner: null, team: { id: 'usr9', title: 'Zoe' } },
      { name: 'G', owner: null, team: 'usr7' },
      // two distinct collaborators sharing a display name, interleaved by
      // insertion order: the identity tiebreak must cluster each user's rows
      { name: 'H', owner: { id: 'usr4', title: 'Sam' }, team: null },
      { name: 'I', owner: { id: 'usr5', title: 'Sam' }, team: null },
      { name: 'J', owner: { id: 'usr4', title: 'Sam' }, team: null },
    ];
    const recordIds: string[] = [];
    for (const [index, row] of rows.entries()) {
      const recordId = createId('rec', `${index}-${seed}`);
      recordIds.push(recordId);
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (__id, __version, __auto_number, col_name, col_owner, col_team)
        VALUES (
          ${recordId},
          1,
          ${index + 1},
          ${row.name},
          ${row.owner == null ? null : JSON.stringify(row.owner)}::jsonb,
          ${row.team == null ? null : JSON.stringify(row.team)}::jsonb
        )
      `.execute(db);
    }
    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };

    const singleResult = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      // mirrors resolveGroupByToOrderBy: group-derived sort entries carry the
      // group-identity collation mark
      orderBy: [
        { fieldId: ownerFieldId, direction: 'asc', groupIdentityCollation: true },
        { column: '__auto_number', direction: 'asc' },
      ],
      groupBy: [{ fieldId: ownerFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });
    expect(singleResult.isOk()).toBe(true);
    if (singleResult.isErr()) return;
    // records must collate exactly like the group buckets below, or the
    // positional row blocks would land on the wrong rows; same-titled
    // collaborators cluster by the identity tiebreak instead of interleaving
    expect(singleResult.value.records.map((record) => record.id)).toEqual([
      recordIds[3], // null owner
      recordIds[5],
      recordIds[6],
      recordIds[0], // Alice
      recordIds[1],
      recordIds[2], // Bob
      recordIds[7], // Sam usr4
      recordIds[9],
      recordIds[8], // Sam usr5
      recordIds[4], // scalar usr3
    ]);
    expect(singleResult.value.groups).toMatchObject([
      { fields: { [ownerFieldId.toString()]: null }, count: 3 },
      { fields: { [ownerFieldId.toString()]: { id: 'usr1', title: 'Alice' } }, count: 2 },
      { fields: { [ownerFieldId.toString()]: { id: 'usr2', title: 'Bob' } }, count: 1 },
      { fields: { [ownerFieldId.toString()]: { id: 'usr4', title: 'Sam' } }, count: 2 },
      { fields: { [ownerFieldId.toString()]: { id: 'usr5', title: 'Sam' } }, count: 1 },
      { fields: { [ownerFieldId.toString()]: { id: 'usr3', title: 'usr3' } }, count: 1 },
    ]);

    // range-resolving reads (paste/clear/delete-by-range) pass only the
    // merged orderBy without groupBy metadata — their group-derived entries
    // carry the same collation mark, so the order must be identical or
    // offset-based writes hit the wrong records
    const ungroupedResult = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: ownerFieldId, direction: 'asc', groupIdentityCollation: true },
        { column: '__auto_number', direction: 'asc' },
      ],
    });
    expect(ungroupedResult.isOk()).toBe(true);
    if (ungroupedResult.isErr()) return;
    expect(ungroupedResult.value.records.map((record) => record.id)).toEqual(
      singleResult.value.records.map((record) => record.id)
    );

    // a plain sort (no group mark) keeps the V1 collation: scalar cells sort
    // in the null-title zone and same-title ties follow insertion order
    const plainSortResult = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: ownerFieldId, direction: 'asc' },
        { column: '__auto_number', direction: 'asc' },
      ],
    });
    expect(plainSortResult.isOk()).toBe(true);
    if (plainSortResult.isErr()) return;
    expect(plainSortResult.value.records.map((record) => record.id)).toEqual([
      recordIds[3], // null-title zone: empty cells and the legacy scalar
      recordIds[4],
      recordIds[5],
      recordIds[6],
      recordIds[0], // Alice
      recordIds[1],
      recordIds[2], // Bob
      recordIds[7], // Sam ties interleave by insertion order
      recordIds[8],
      recordIds[9],
    ]);

    const multipleResult = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: teamFieldId, direction: 'asc', groupIdentityCollation: true },
        { column: '__auto_number', direction: 'asc' },
      ],
      groupBy: [{ fieldId: teamFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });
    expect(multipleResult.isOk()).toBe(true);
    if (multipleResult.isErr()) return;
    expect(multipleResult.value.records.map((record) => record.id)).toEqual([
      recordIds[0], // [Alice, Bob]
      recordIds[1],
      recordIds[5], // object cell {Zoe}
      recordIds[4], // scalar elements [usr1, usr2]
      recordIds[6], // scalar cell usr7
      recordIds[2], // null
      recordIds[3],
      recordIds[7],
      recordIds[8],
      recordIds[9],
    ]);
    // NULL multi-user cells order via the title expression's '[]' fallback
    // (after titled buckets), matching the raw column's stored order semantics.
    expect(multipleResult.value.groups).toMatchObject([
      {
        fields: {
          [teamFieldId.toString()]: [
            { id: 'usr1', title: 'Alice' },
            { id: 'usr2', title: 'Bob' },
          ],
        },
        count: 2,
      },
      { fields: { [teamFieldId.toString()]: [{ id: 'usr9', title: 'Zoe' }] }, count: 1 },
      {
        fields: {
          [teamFieldId.toString()]: [
            { id: 'usr1', title: 'usr1' },
            { id: 'usr2', title: 'usr2' },
          ],
        },
        count: 1,
      },
      { fields: { [teamFieldId.toString()]: [{ id: 'usr7', title: 'usr7' }] }, count: 1 },
      { fields: { [teamFieldId.toString()]: null }, count: 5 },
    ]);

    // The aggregate path buckets by the same identity, so per-group stats
    // cover the whole collaborator instead of one snapshot generation.
    const aggregation = table
      .createRecordAggregation({
        viewId: table.defaultView()._unsafeUnwrap().id().toString(),
        fields: [{ fieldId: nameFieldId.toString(), statisticFunc: 'count' }],
        groupBy: [{ fieldId: ownerFieldId.toString(), order: 'asc' }],
      })
      ._unsafeUnwrap();
    const aggregateResult = await repository.aggregate(context, table, aggregation);
    expect(aggregateResult.isOk()).toBe(true);
    if (aggregateResult.isErr()) return;
    // aggregate buckets follow the same title+identity collation as the
    // record queries (null title first for asc), so share-view group points
    // line up with their record pages
    expect(aggregateResult.value.map(({ value, groupValues }) => ({ value, groupValues }))).toEqual(
      [
        { value: 10, groupValues: undefined },
        { value: 3, groupValues: [null] },
        { value: 2, groupValues: [expect.objectContaining({ id: 'usr1', title: 'Alice' })] },
        { value: 1, groupValues: [expect.objectContaining({ id: 'usr2', title: 'Bob' })] },
        { value: 2, groupValues: [expect.objectContaining({ id: 'usr4', title: 'Sam' })] },
        { value: 1, groupValues: [expect.objectContaining({ id: 'usr5', title: 'Sam' })] },
        { value: 1, groupValues: [expect.objectContaining({ id: 'usr3', title: 'usr3' })] },
      ]
    );
  });

  it('collates lookup-of-user groups by identity so date sort spans snapshot variants', async () => {
    const seed = 'group-lookup-user-date';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', `n-${seed}`))._unsafeUnwrap();
    const ownerLookupFieldId = FieldId.create(createId('fld', `o-${seed}`))._unsafeUnwrap();
    const dateFieldId = FieldId.create(createId('fld', `d-${seed}`))._unsafeUnwrap();
    const innerUserField = createUserField({
      id: FieldId.create(createId('fld', `u-${seed}`))._unsafeUnwrap(),
      name: FieldName.create('Owner')._unsafeUnwrap(),
    })._unsafeUnwrap();
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Lookup user date sort')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .lookup()
      .withId(ownerLookupFieldId)
      .withName(FieldName.create('Owner Lookup')._unsafeUnwrap())
      .withInnerField(innerUserField)
      .withLookupOptions(
        LookupOptions.create({
          linkFieldId: createId('fld', `l-${seed}`),
          lookupFieldId: innerUserField.id().toString(),
          foreignTableId: createId('tbl', `f-${seed}`),
        })._unsafeUnwrap()
      )
      .withIsMultipleCellValue(false)
      .done();
    builder
      .field()
      .date()
      .withId(dateFieldId)
      .withName(FieldName.create('Payment Date')._unsafeUnwrap())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    for (const [fieldId, dbFieldName] of [
      [nameFieldId, 'col_name'],
      [ownerLookupFieldId, 'col_owner_lookup'],
      [dateFieldId, 'col_date'],
    ] as const) {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(dbFieldName)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const schemaName = baseId.toString();
    const fullTableName = `${schemaName}.${tableId.toString()}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_owner_lookup jsonb,
        col_date timestamptz
      )
    `.execute(db);

    const ownerId = 'usr1';
    const rows = [
      {
        name: 'd-2025-07',
        owner: { id: ownerId, title: 'Alice', email: 'a@example.com' },
        date: '2025-07-31T00:00:00.000Z',
      },
      {
        name: 'd-2025-04',
        owner: { id: ownerId, title: 'Alice', email: 'a@example.com' },
        date: '2025-04-29T00:00:00.000Z',
      },
      {
        name: 'd-2024-11',
        owner: { id: ownerId, title: 'Alice', email: 'a@example.com' },
        date: '2024-11-14T00:00:00.000Z',
      },
      {
        name: 'd-2026-02',
        owner: { id: ownerId, title: 'Alice', email: 'z@example.com', avatarUrl: 'https://x' },
        date: '2026-02-04T00:00:00.000Z',
      },
      {
        name: 'd-2026-01',
        owner: { id: ownerId, title: 'Alice', email: 'z@example.com', avatarUrl: 'https://x' },
        date: '2026-01-29T00:00:00.000Z',
      },
    ];
    const recordIds: string[] = [];
    for (const [index, row] of rows.entries()) {
      const recordId = createId('rec', `${index}-${seed}`);
      recordIds.push(recordId);
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __version, __auto_number, col_name, col_owner_lookup, col_date
        )
        VALUES (
          ${recordId},
          1,
          ${index + 1},
          ${row.name},
          ${JSON.stringify(row.owner)}::jsonb,
          ${row.date}::timestamptz
        )
      `.execute(db);
    }

    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };

    const result = await repository.find(context, table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: ownerLookupFieldId, direction: 'asc', groupIdentityCollation: true },
        { fieldId: dateFieldId, direction: 'desc' },
        { column: '__auto_number', direction: 'asc' },
      ],
      groupBy: [{ fieldId: ownerLookupFieldId, direction: 'asc' }],
      groupLimit: 5_000,
    });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;

    expect(result.value.records.map((record) => record.fields[nameFieldId.toString()])).toEqual([
      'd-2026-02',
      'd-2026-01',
      'd-2025-07',
      'd-2025-04',
      'd-2024-11',
    ]);
    expect(result.value.groups).toMatchObject([
      {
        fields: {
          [ownerLookupFieldId.toString()]: { id: ownerId, title: 'Alice' },
        },
        count: 5,
      },
    ]);
  });

  it('re-checks view row order column existence after it is created', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'row-order',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 30 },
      ],
    });
    const viewId = fixture.table.views()[0]!.id().toString();
    const orderColumn = `__row_${viewId}` as const;

    const firstResult = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [{ column: orderColumn, direction: 'asc' }],
    });
    expect(firstResult.isOk()).toBe(true);
    if (firstResult.isErr()) return;
    expect(firstResult.value.records.map((record) => record.id)).toEqual(fixture.insertedRecordIds);

    await sql`
      ALTER TABLE ${sql.table(`${fixture.table.baseId().toString()}.${fixture.table.id().toString()}`)}
      ADD COLUMN ${sql.id(orderColumn)} double precision
    `.execute(db);
    await sql`
      UPDATE ${sql.table(`${fixture.table.baseId().toString()}.${fixture.table.id().toString()}`)}
      SET ${sql.id(orderColumn)} =
        CASE __auto_number
          WHEN 1 THEN 2
          WHEN 2 THEN 3
          ELSE 1
        END
    `.execute(db);

    const secondResult = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [{ column: orderColumn, direction: 'asc' }],
    });
    expect(secondResult.isOk()).toBe(true);
    if (secondResult.isErr()) return;
    expect(secondResult.value.records.map((record) => record.id)).toEqual([
      fixture.insertedRecordIds[2],
      fixture.insertedRecordIds[0],
      fixture.insertedRecordIds[1],
    ]);
  });

  it('locates a target in the same row-scoped, searched and masked order as record reads', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'record-index-mask',
      rows: [
        { name: 'Alpha first', age: 10 },
        { name: 'Alpha masked', age: 20 },
        { name: 'Alpha last', age: 30 },
        { name: 'Alpha hidden', age: 0 },
        { name: 'Alpha excluded', age: 50 },
      ],
    });
    const ids = fixture.insertedRecordIds.map((id) => RecordId.create(id)._unsafeUnwrap());
    const scope = RecordByIdsSpec.create(ids.slice(0, 4));
    const options = {
      orderBy: [{ fieldId: fixture.ageFieldId, direction: 'asc' as const }],
      search: {
        search: RecordSearch.fromTuple(['Alpha', fixture.nameFieldId.toString(), true]),
        visibleFieldIds: [fixture.nameFieldId],
      },
      fieldMasks: [
        {
          fieldId: fixture.nameFieldId.toString(),
          visibleWhen: RecordByIdsSpec.create(ids.slice(0, 3)),
        },
        {
          fieldId: fixture.ageFieldId.toString(),
          visibleWhen: RecordByIdsSpec.create([ids[0], ids[2]]),
        },
      ],
    };
    const listed = (
      await fixture.repository.find(fixture.context, fixture.table, scope, options)
    )._unsafeUnwrap();
    const expectedIndex = listed.records.findIndex((record) => record.id === ids[1].toString());
    expect(expectedIndex).not.toBe(1);

    const indexed = (
      await fixture.repository.find(fixture.context, fixture.table, scope, {
        ...options,
        recordIndexId: ids[1].toString(),
        pagination: OffsetPagination.create(
          PageLimit.create(1)._unsafeUnwrap(),
          PageOffset.create(99)._unsafeUnwrap()
        ),
      })
    )._unsafeUnwrap();
    expect(indexed.recordIndex).toBe(expectedIndex);
    expect(indexed.records).toEqual([]);

    const hidden = (
      await fixture.repository.find(fixture.context, fixture.table, scope, {
        ...options,
        recordIndexId: ids[3].toString(),
      })
    )._unsafeUnwrap();
    expect(hidden.recordIndex).toBeNull();

    const linkOrdered = (
      await fixture.repository.find(fixture.context, fixture.table, scope, {
        ...options,
        recordIndexId: ids[0].toString(),
        recordIdsOrder: [ids[2], ids[1], ids[0]],
      })
    )._unsafeUnwrap();
    expect(linkOrdered.recordIndex).toBe(2);
  });

  it('maps only a missing pinyin collation while locating a record index', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'record-index-missing-collation',
      rows: [{ name: '张三', age: 10 }],
    });
    const options = {
      mode: 'stored' as const,
      recordIndexId: fixture.insertedRecordIds[0],
      orderBy: [
        {
          fieldId: fixture.nameFieldId,
          direction: 'asc' as const,
          collation: 'zh-pinyin' as const,
        },
      ],
    };
    const failIndexQueryWith = (error: Error) => {
      driver.statementFailureProbe = {
        matches: (statement) =>
          /row_number\(\) over \(\)/i.test(statement) && /collate\s+"zh-x-icu"/i.test(statement),
        error,
      };
    };

    failIndexQueryWith(
      Object.assign(new Error('collation "zh-x-icu" for encoding "UTF8" does not exist'), {
        code: '42704',
      })
    );
    const missingCollation = await fixture.repository.find(
      fixture.context,
      fixture.table,
      undefined,
      options
    );

    expect(missingCollation.isErr()).toBe(true);
    if (missingCollation.isOk()) return;
    expect(missingCollation.error.code).toBe('db.missing_collation');
    expect((missingCollation.error.details as { pgCode?: string } | undefined)?.pgCode).toBe(
      '42704'
    );

    const unrelatedFailure = Object.assign(new Error('forced index query failure'), {
      code: 'XX000',
    });
    failIndexQueryWith(unrelatedFailure);
    await expect(
      fixture.repository.find(fixture.context, fixture.table, undefined, options)
    ).rejects.toBe(unrelatedFailure);
  });

  it('projects matched fields with search-result row numbering', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'search-match-index',
      rows: [
        { name: 'Alpha', age: 10 },
        { name: 'Beta', age: 20 },
        { name: 'Alpha two', age: 30 },
      ],
    });
    const search = {
      search: RecordSearch.fromTuple(['Alpha', fixture.nameFieldId.toString(), true]),
      visibleFieldIds: [fixture.nameFieldId],
    };
    const pagination = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.create(1)._unsafeUnwrap()
    );

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      pagination,
      search,
      includeSearchFieldMatches: true,
      searchIndexMode: 'matched',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.searchMatches).toEqual([
      {
        index: 2,
        fieldId: fixture.nameFieldId,
        recordId: RecordId.create(fixture.insertedRecordIds[2]!)._unsafeUnwrap(),
      },
    ]);
    expect(driver.queries.some((query) => query.sql.includes('__search_match_0'))).toBe(true);
    expect(
      driver.queries.some(
        (query) =>
          query.sql.includes('as "__search_match_0"') && query.sql.includes('as "col_name"')
      )
    ).toBe(false);
  });

  it('projects complete filtered/sorted row numbers for search matches', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'search-view-index',
      rows: [
        { name: 'Alpha', age: 10 },
        { name: 'Beta', age: 20 },
        { name: 'Alpha two', age: 30 },
      ],
    });
    const search = {
      search: RecordSearch.fromTuple(['Alpha', fixture.nameFieldId.toString(), true]),
      visibleFieldIds: [fixture.nameFieldId],
    };
    const pagination = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.create(1)._unsafeUnwrap()
    );

    const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      pagination,
      search,
      includeSearchFieldMatches: true,
      searchIndexMode: 'view',
    });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.searchMatches).toEqual([
      {
        index: 3,
        fieldId: fixture.nameFieldId,
        recordId: RecordId.create(fixture.insertedRecordIds[2]!)._unsafeUnwrap(),
      },
    ]);
    expect(driver.queries.some((query) => query.sql.includes('row_number() over ()'))).toBe(true);
    const viewIndexSql = driver.queries
      .map((query) => query.sql)
      .filter((sql) => sql.includes('row_number() over ()'));
    expect(viewIndexSql.length).toBeGreaterThan(0);
    expect(viewIndexSql.some((sql) => sql.includes('as "col_name"'))).toBe(false);
  });

  it('matches offset pages with cursor under field group and sort order', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-group-sort',
      rows: [
        { name: 'keep-a', age: 2 },
        { name: 'drop-z', age: 9 },
        { name: 'keep-a', age: 8 },
        { name: 'keep-b', age: 1 },
        { name: 'keep-b', age: 7 },
        { name: 'keep-c', age: 3 },
      ],
    });
    const orderBy = [
      { fieldId: fixture.nameFieldId, direction: 'asc' as const },
      { fieldId: fixture.ageFieldId, direction: 'desc' as const },
      { column: '__auto_number' as const, direction: 'asc' as const },
    ];
    const pageSize = OffsetPagination.create(
      PageLimit.create(2)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const offsetPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: OffsetPagination.create(
        PageLimit.create(2)._unsafeUnwrap(),
        PageOffset.create(2)._unsafeUnwrap()
      ),
    });
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    expect(offsetPage.isOk()).toBe(true);
    if (firstPage.isErr() || offsetPage.isErr()) {
      return;
    }
    expect(firstPage.value.nextCursor).toBeTruthy();
    const cursorPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      cursor: firstPage.value.nextCursor,
      pagination: pageSize,
    });
    expect(cursorPage.isOk()).toBe(true);

    if (cursorPage.isErr()) {
      return;
    }
    expect(cursorPage.value.records.map((record) => record.id.toString())).toEqual(
      offsetPage.value.records.map((record) => record.id.toString())
    );
  });

  it('keeps paging when the row the cursor was issued from is deleted', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-anchor-deleted',
      rows: [
        { name: 'a', age: 1 },
        { name: 'b', age: 2 },
        { name: 'c', age: 3 },
        { name: 'd', age: 4 },
        { name: 'e', age: 5 },
      ],
    });
    const orderBy = [
      { fieldId: fixture.ageFieldId, direction: 'asc' as const },
      { column: '__auto_number' as const, direction: 'asc' as const },
    ];
    const pageSize = OffsetPagination.create(
      PageLimit.create(2)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    const cursor = firstPage.value.nextCursor;
    expect(cursor).toBeTruthy();

    // The cursor points at the last row of page one; a collaborator removes it while the
    // next page is in flight.
    await sql`DELETE FROM ${sql.table(fixture.fullTableName)} WHERE __id = ${fixture.insertedRecordIds[1]}`.execute(
      db
    );

    const cursorPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      cursor,
      pagination: pageSize,
    });
    expect(cursorPage.isOk()).toBe(true);
    if (cursorPage.isErr()) {
      return;
    }
    expect(cursorPage.value.records.map((record) => record.id.toString())).toEqual(
      fixture.insertedRecordIds.slice(2, 4)
    );
  });

  it('matches offset pages with cursor over a nullable order key under v1 null ordering', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-nulls',
      rows: [
        { name: 'a', age: 3 },
        { name: 'b', age: null as unknown as number },
        { name: 'c', age: 1 },
        { name: 'd', age: null as unknown as number },
        { name: 'e', age: 2 },
      ],
    });

    const walkCursorPages = async (
      orderBy: ReadonlyArray<
        | { fieldId: typeof fixture.ageFieldId; direction: 'asc' | 'desc' }
        | {
            column: '__auto_number';
            direction: 'asc';
          }
      >,
      pageSize: number
    ): Promise<string[]> => {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
          mode: 'stored',
          includeTotal: false,
          orderBy: orderBy as never,
          pagination: OffsetPagination.create(
            PageLimit.create(pageSize)._unsafeUnwrap(),
            PageOffset.zero()
          ),
          ...(cursor ? { cursor } : {}),
        });
        expect(result.isOk()).toBe(true);
        if (result.isErr()) {
          return ids;
        }
        ids.push(...result.value.records.map((record) => record.id.toString()));
        cursor = result.value.nextCursor;
        if (!cursor) {
          break;
        }
      }
      return ids;
    };

    for (const direction of ['asc', 'desc'] as const) {
      const orderBy = [
        { fieldId: fixture.ageFieldId, direction },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ];
      const baseline = await fixture.repository.find(fixture.context, fixture.table, undefined, {
        mode: 'stored',
        includeTotal: false,
        orderBy,
        pagination: OffsetPagination.create(
          PageLimit.create(100)._unsafeUnwrap(),
          PageOffset.zero()
        ),
      });
      expect(baseline.isOk()).toBe(true);
      if (baseline.isErr()) {
        return;
      }
      const expected = baseline.value.records.map((record) => record.id.toString());
      // Independent of the repository's own ORDER BY: v1 puts nulls first on ASC and
      // last on DESC, tie-broken by __auto_number (rows are a:3, b:null, c:1, d:null, e:2).
      const expectedByDirection = { asc: [1, 3, 2, 4, 0], desc: [0, 4, 2, 1, 3] } as const;
      expect(expected).toEqual(
        expectedByDirection[direction].map((index) => fixture.insertedRecordIds[index])
      );
      // 2 walks across the null boundary, 4 lands the first page's boundary on a null row
      // under DESC NULLS LAST.
      for (const pageSize of [2, 4]) {
        expect(await walkCursorPages(orderBy, pageSize)).toEqual(expected);
      }
    }
  });

  it('rejects a cursor that was issued for a different order', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-stale',
      rows: [
        { name: 'a', age: 1 },
        { name: 'b', age: 2 },
        { name: 'c', age: 3 },
      ],
    });
    const pageSize = OffsetPagination.create(
      PageLimit.create(2)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: fixture.nameFieldId, direction: 'asc' as const },
        { fieldId: fixture.ageFieldId, direction: 'asc' as const },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ],
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    const cursor = firstPage.value.nextCursor;
    expect(cursor).toBeTruthy();

    const reuse = (
      orderBy: ReadonlyArray<
        | {
            fieldId: typeof fixture.nameFieldId | typeof fixture.ageFieldId;
            direction: 'asc' | 'desc';
          }
        | { column: '__auto_number'; direction: 'asc' }
      >
    ) =>
      fixture.repository.find(fixture.context, fixture.table, undefined, {
        mode: 'stored',
        includeTotal: false,
        orderBy: orderBy as never,
        cursor,
        pagination: pageSize,
      });

    // Both of these orders are cursor-eligible, so the rejection has to come from the
    // token: another direction, and a narrower order than the one it was issued for.
    for (const orderBy of [
      [
        { fieldId: fixture.nameFieldId, direction: 'asc' as const },
        { fieldId: fixture.ageFieldId, direction: 'desc' as const },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ],
      [
        { fieldId: fixture.nameFieldId, direction: 'asc' as const },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ],
    ]) {
      const reused = await reuse(orderBy);
      expect(reused.isErr()).toBe(true);
      expect(reused.isErr() && reused.error.code).toBe('validation.invalid');
      expect(reused.isErr() && reused.error.message).toContain('different order shape');
    }

    // An order that cannot seek at all reports the older, distinct error.
    const unsupported = await reuse([{ fieldId: fixture.nameFieldId, direction: 'desc' as const }]);
    expect(unsupported.isErr()).toBe(true);
    expect(unsupported.isErr() && unsupported.error.code).toBe('validation.invalid');
    expect(unsupported.isErr() && unsupported.error.message).toContain(
      'Cursor pagination supports stored scalar order keys'
    );

    // A raw-column token from the default collation must never resume an ICU
    // expression order. Pinyin pages deliberately stay on offset pagination.
    const pinyinReuse = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        {
          fieldId: fixture.nameFieldId,
          direction: 'asc',
          collation: 'zh-pinyin',
        },
        { column: '__auto_number', direction: 'asc' },
      ],
      cursor,
      pagination: pageSize,
    });
    expect(pinyinReuse.isErr()).toBe(true);
    expect(pinyinReuse.isErr() && pinyinReuse.error.message).toContain(
      'Cursor pagination supports stored scalar order keys'
    );
  });

  it('does not advertise a cursor it would refuse to parse', async () => {
    const longName = 'L'.repeat(3100);
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-oversized',
      rows: [
        { name: longName, age: 1 },
        { name: longName, age: 2 },
        { name: longName, age: 3 },
      ],
    });
    const orderBy = [
      { fieldId: fixture.nameFieldId, direction: 'asc' as const },
      { fieldId: fixture.ageFieldId, direction: 'asc' as const },
      { column: '__auto_number' as const, direction: 'asc' as const },
    ];
    const pageSize = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    // Carrying this sort value would push the token past the size the parser accepts, so
    // no cursor may be handed out: the client keeps paging by offset instead of following
    // a cursor that answers "Invalid list records cursor". The page is still full, so
    // `hasMore` must not report the list as finished.
    expect(firstPage.value.nextCursor).toBeUndefined();
    expect(firstPage.value.hasMore).toBe(true);

    const shortPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: OffsetPagination.create(PageLimit.create(10)._unsafeUnwrap(), PageOffset.zero()),
    });
    expect(shortPage.isOk()).toBe(true);
    if (shortPage.isErr()) {
      return;
    }
    expect(shortPage.value.records).toHaveLength(3);
    expect(shortPage.value.hasMore).toBe(false);

    const offsetPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: OffsetPagination.create(
        PageLimit.create(2)._unsafeUnwrap(),
        PageOffset.create(1)._unsafeUnwrap()
      ),
    });
    expect(offsetPage.isOk()).toBe(true);
    if (offsetPage.isErr()) {
      return;
    }
    expect(offsetPage.value.records.map((record) => record.id.toString())).toEqual(
      fixture.insertedRecordIds.slice(1, 3)
    );
  });

  it('rejects a cursor when the same keys are ordered differently', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-reordered',
      rows: [
        { name: 'a', age: 3 },
        { name: 'b', age: 1 },
        { name: 'c', age: 2 },
      ],
    });
    const pageSize = OffsetPagination.create(
      PageLimit.create(1)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: fixture.nameFieldId, direction: 'asc' as const },
        { fieldId: fixture.ageFieldId, direction: 'asc' as const },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ],
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    const cursor = firstPage.value.nextCursor;
    expect(cursor).toBeTruthy();

    // Same columns, same directions, different precedence: the position the cursor
    // carries does not exist in this order.
    const reused = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy: [
        { fieldId: fixture.ageFieldId, direction: 'asc' as const },
        { fieldId: fixture.nameFieldId, direction: 'asc' as const },
        { column: '__auto_number' as const, direction: 'asc' as const },
      ],
      cursor,
      pagination: pageSize,
    });
    expect(reused.isErr()).toBe(true);
    expect(reused.isErr() && reused.error.code).toBe('validation.invalid');
    expect(reused.isErr() && reused.error.message).toContain('different order shape');
  });

  it('keeps the cursor usable when the order key is not projected', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-projection',
      rows: [
        { name: 'a', age: 1 },
        { name: 'b', age: 2 },
        { name: 'c', age: 3 },
        { name: 'd', age: 4 },
      ],
    });
    const orderBy = [
      { fieldId: fixture.nameFieldId, direction: 'asc' as const },
      { column: '__auto_number' as const, direction: 'asc' as const },
    ];
    const pageSize = OffsetPagination.create(
      PageLimit.create(2)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      projectionFieldIds: [fixture.ageFieldId],
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    expect(Object.keys(firstPage.value.records[0]!.fields)).toEqual([
      fixture.ageFieldId.toString(),
    ]);

    const cursorPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      projectionFieldIds: [fixture.ageFieldId],
      cursor: firstPage.value.nextCursor,
      pagination: pageSize,
    });
    expect(cursorPage.isOk()).toBe(true);
    if (cursorPage.isErr()) {
      return;
    }
    expect(cursorPage.value.records.map((record) => record.id.toString())).toEqual(
      fixture.insertedRecordIds.slice(2, 4)
    );
  });

  it('treats an exactly full final page as the end of the list', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'has-more-boundary',
      rows: [
        { name: 'A', age: 1 },
        { name: 'B', age: 2 },
        { name: 'C', age: 3 },
      ],
    });

    const find = (limit: number, offset: number) =>
      fixture.repository.find(fixture.context, fixture.table, undefined, {
        mode: 'stored',
        includeTotal: false,
        pagination: OffsetPagination.create(
          PageLimit.create(limit)._unsafeUnwrap(),
          PageOffset.create(offset)._unsafeUnwrap()
        ),
      });

    const exact = await find(3, 0);
    expect(exact.isOk()).toBe(true);
    if (exact.isErr()) return;
    expect(exact.value.records).toHaveLength(3);
    expect(exact.value.hasMore).toBe(false);
    expect(exact.value.nextCursor).toBeUndefined();

    const partial = await find(2, 0);
    expect(partial.isOk()).toBe(true);
    if (partial.isErr()) return;
    expect(partial.value.records).toHaveLength(2);
    expect(partial.value.hasMore).toBe(true);
    expect(partial.value.nextCursor).toBeTruthy();

    const lastOffsetPage = await find(2, 2);
    expect(lastOffsetPage.isOk()).toBe(true);
    if (lastOffsetPage.isErr()) return;
    expect(lastOffsetPage.value.records).toHaveLength(1);
    expect(lastOffsetPage.value.hasMore).toBe(false);
    expect(lastOffsetPage.value.nextCursor).toBeUndefined();

    const cursorPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      cursor: partial.value.nextCursor,
      pagination: OffsetPagination.create(PageLimit.create(2)._unsafeUnwrap(), PageOffset.zero()),
    });
    expect(cursorPage.isOk()).toBe(true);
    if (cursorPage.isErr()) return;
    expect(cursorPage.value.records.map((record) => record.id.toString())).toEqual(
      fixture.insertedRecordIds.slice(2)
    );
    expect(cursorPage.value.hasMore).toBe(false);
    expect(cursorPage.value.nextCursor).toBeUndefined();
  });

  it('pages the view row order with a cursor, including after the anchor row is deleted', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'cursor-view-order',
      rows: [
        { name: 'a', age: 1 },
        { name: 'b', age: 2 },
        { name: 'c', age: 3 },
        { name: 'd', age: 4 },
        { name: 'e', age: 5 },
      ],
    });
    const viewId = fixture.table.views()[0]!.id().toString();
    const orderColumn = `__row_${viewId}` as `__row_${string}`;
    await sql`ALTER TABLE ${sql.table(fixture.fullTableName)} ADD COLUMN ${sql.id(orderColumn)} double precision`.execute(
      db
    );
    // Fractional manual-order values, as a reorder would write them.
    const orders = [1, 2.5, 2.6, 3, 4];
    for (const [index, order] of orders.entries()) {
      await sql`UPDATE ${sql.table(fixture.fullTableName)} SET ${sql.id(orderColumn)} = ${order} WHERE __id = ${fixture.insertedRecordIds[index]}`.execute(
        db
      );
    }

    const orderBy = [
      { column: orderColumn, direction: 'asc' as const },
      { column: '__auto_number' as const, direction: 'asc' as const },
    ];
    const baseline = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: OffsetPagination.create(PageLimit.create(100)._unsafeUnwrap(), PageOffset.zero()),
    });
    expect(baseline.isOk()).toBe(true);
    if (baseline.isErr()) {
      return;
    }
    const expected = baseline.value.records.map((record) => record.id.toString());
    expect(expected).toEqual(fixture.insertedRecordIds);

    const pageSize = OffsetPagination.create(
      PageLimit.create(2)._unsafeUnwrap(),
      PageOffset.zero()
    );
    const walked: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = await fixture.repository.find(fixture.context, fixture.table, undefined, {
        mode: 'stored',
        includeTotal: false,
        orderBy,
        pagination: pageSize,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isOk()).toBe(true);
      if (result.isErr()) {
        return;
      }
      walked.push(...result.value.records.map((record) => record.id.toString()));
      cursor = result.value.nextCursor;
      if (!cursor) {
        break;
      }
    }
    expect(walked).toEqual(expected);

    // Re-run page two after the row the cursor points at is gone.
    const firstPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      pagination: pageSize,
    });
    expect(firstPage.isOk()).toBe(true);
    if (firstPage.isErr()) {
      return;
    }
    const anchorCursor = firstPage.value.nextCursor;
    expect(anchorCursor).toBeTruthy();
    await sql`DELETE FROM ${sql.table(fixture.fullTableName)} WHERE __id = ${fixture.insertedRecordIds[1]}`.execute(
      db
    );
    const cursorPage = await fixture.repository.find(fixture.context, fixture.table, undefined, {
      mode: 'stored',
      includeTotal: false,
      orderBy,
      cursor: anchorCursor,
      pagination: pageSize,
    });
    expect(cursorPage.isOk()).toBe(true);
    if (cursorPage.isErr()) {
      return;
    }
    expect(cursorPage.value.records.map((record) => record.id.toString())).toEqual(
      fixture.insertedRecordIds.slice(2, 4)
    );
  });

  it('streams correct pages for cursor pagination and respects projection', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'stream-cursor',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 30 },
        { name: 'D', age: 40 },
        { name: 'E', age: 50 },
      ],
    });

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const streamedRecordIds: string[] = [];
    const streamedNames: string[] = [];
    for await (const rowResult of fixture.repository.findStream(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        batchSize: 2,
        pagination: {
          cursor: '2',
          limit: 3,
        },
        projectionFieldIds: [fixture.nameFieldId],
      }
    )) {
      expect(rowResult.isOk()).toBe(true);
      if (rowResult.isErr()) {
        continue;
      }
      streamedRecordIds.push(rowResult.value.id);
      streamedNames.push(rowResult.value.fields[fixture.nameFieldId.toString()] as string);
      expect(Object.keys(rowResult.value.fields)).toEqual([fixture.nameFieldId.toString()]);
    }

    expect(streamedRecordIds).toEqual(fixture.insertedRecordIds.slice(2, 5));
    expect(streamedNames).toEqual(['C', 'D', 'E']);

    // Two batched reads:
    // 1) cursor=2 with limit=min(batch=2, remaining=3) => where auto_number > 2 limit 2
    // 2) next cursor from page1 tail is 4 => where auto_number > 4 limit 1
    expect(driver.queries).toHaveLength(2);
    expect(driver.queries.map((q) => q.parameters)).toEqual([
      [2, 2],
      [4, 1],
    ]);
    expect(driver.queries[0].sql).toContain(' limit ');
    expect(driver.queries[0].sql).not.toContain(' offset ');
    expect(driver.queries[0].sql).toContain('"__auto_number" >');
    expect(driver.queries[0].sql).toContain('"col_name"');
    expect(driver.queries[0].sql).not.toContain('"col_age"');
  });

  it('falls back to offset 0 when cursor is invalid', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'stream-invalid-cursor',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'C', age: 30 },
      ],
    });

    driver.queries.length = 0;
    driver.rowSnapshots.length = 0;

    const streamedRecordIds: string[] = [];
    for await (const rowResult of fixture.repository.findStream(
      fixture.context,
      fixture.table,
      undefined,
      {
        mode: 'stored',
        batchSize: 5,
        pagination: {
          cursor: 'not-a-number',
          limit: 2,
        },
        projectionFieldIds: [fixture.ageFieldId],
      }
    )) {
      expect(rowResult.isOk()).toBe(true);
      if (rowResult.isErr()) {
        continue;
      }
      streamedRecordIds.push(rowResult.value.id);
      expect(Object.keys(rowResult.value.fields)).toEqual([fixture.ageFieldId.toString()]);
    }

    expect(streamedRecordIds).toEqual(fixture.insertedRecordIds.slice(0, 2));
    expect(driver.queries).toHaveLength(1);
    expect(driver.queries[0].parameters).toEqual([2]);
    expect(driver.queries[0].sql).not.toContain(' offset ');
    expect(driver.queries[0].sql).not.toContain('"__auto_number" >');
  });

  it('aggregates totals through the existing Table Record repository', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'aggregate-total',
      rows: [
        { name: 'A', age: 10 },
        { name: 'B', age: 20 },
        { name: 'B', age: 20 },
      ],
    });
    const viewId = fixture.table.defaultView()._unsafeUnwrap().id().toString();
    const aggregation = fixture.table
      .createRecordAggregation({
        viewId,
        fields: [
          { fieldId: fixture.nameFieldId.toString(), statisticFunc: 'unique' },
          { fieldId: fixture.ageFieldId.toString(), statisticFunc: 'count' },
          { fieldId: fixture.ageFieldId.toString(), statisticFunc: 'sum' },
          { fieldId: fixture.ageFieldId.toString(), statisticFunc: 'average' },
        ],
      })
      ._unsafeUnwrap();

    const result = await fixture.repository.aggregate(fixture.context, fixture.table, aggregation);

    expect(result.isOk()).toBe(true);
    expect(
      result._unsafeUnwrap().map(({ fieldId, statisticFunc, value, groupValues }) => ({
        fieldId: fieldId.toString(),
        statisticFunc,
        value,
        groupValues,
      }))
    ).toEqual([
      {
        fieldId: fixture.nameFieldId.toString(),
        statisticFunc: 'unique',
        value: 2,
        groupValues: undefined,
      },
      {
        fieldId: fixture.ageFieldId.toString(),
        statisticFunc: 'count',
        value: 3,
        groupValues: undefined,
      },
      {
        fieldId: fixture.ageFieldId.toString(),
        statisticFunc: 'sum',
        value: 50,
        groupValues: undefined,
      },
      {
        fieldId: fixture.ageFieldId.toString(),
        statisticFunc: 'average',
        value: 50 / 3,
        groupValues: undefined,
      },
    ]);
    expect(driver.queries.at(-1)?.sql).toContain('with "record_aggregation_scope" as');
  });

  it('returns every requested group prefix and respects the record condition spec', async () => {
    const fixture = await setupRepositoryFixture({
      db,
      createdSchemas,
      seed: 'aggregate-group',
      rows: [
        { name: 'A', age: 10 },
        { name: 'A', age: 20 },
        { name: 'B', age: 30 },
      ],
    });
    const aggregation = fixture.table
      .createRecordAggregation({
        viewId: fixture.table.defaultView()._unsafeUnwrap().id().toString(),
        fields: [{ fieldId: fixture.ageFieldId.toString(), statisticFunc: 'sum' }],
        groupBy: [
          { fieldId: fixture.nameFieldId.toString(), order: 'asc' },
          { fieldId: fixture.ageFieldId.toString(), order: 'asc' },
        ],
      })
      ._unsafeUnwrap();
    const selectedIds = [
      RecordId.create(fixture.insertedRecordIds[0]!)._unsafeUnwrap(),
      RecordId.create(fixture.insertedRecordIds[1]!)._unsafeUnwrap(),
    ];

    const result = await fixture.repository.aggregate(
      fixture.context,
      fixture.table,
      aggregation,
      RecordByIdsSpec.create(selectedIds)
    );

    expect(result.isOk()).toBe(true);
    expect(
      result._unsafeUnwrap().map(({ statisticFunc, value, groupValues }) => ({
        statisticFunc,
        value,
        groupValues,
      }))
    ).toEqual([
      { statisticFunc: 'sum', value: 30, groupValues: undefined },
      { statisticFunc: 'sum', value: 30, groupValues: ['A'] },
      { statisticFunc: 'sum', value: 10, groupValues: ['A', 10] },
      { statisticFunc: 'sum', value: 20, groupValues: ['A', 20] },
    ]);
  });

  it.each(['default', 'generated_text', 'fallback'] as const)(
    'orders group rows and applies %s search before aggregation',
    async (accessMode) => {
      const fixture = await setupRepositoryFixture({
        db,
        createdSchemas,
        seed: 'aggregate-search',
        rows: [
          { name: 'Alpha', age: 10 },
          { name: 'Alpine', age: 20 },
          { name: 'Beta', age: 30 },
        ],
      });
      const aggregation = fixture.table
        .createRecordAggregation({
          viewId: fixture.table.defaultView()._unsafeUnwrap().id().toString(),
          fields: [{ fieldId: fixture.ageFieldId.toString(), statisticFunc: 'count' }],
          groupBy: [{ fieldId: fixture.nameFieldId.toString(), order: 'desc' }],
        })
        ._unsafeUnwrap();

      if (accessMode === 'generated_text') {
        await sql`
        ALTER TABLE ${sql.table(fixture.fullTableName)}
        ADD COLUMN __tqops_search_document text GENERATED ALWAYS AS (lower(coalesce(col_name, ''))) STORED
      `.execute(db);
      }
      const searchAccessPath: IRecordSearchAccessPath | undefined =
        accessMode === 'default'
          ? undefined
          : {
              kind: 'generated_text',
              searchScope: 'selected_fields',
              fieldIds: [accessMode === 'fallback' ? fixture.ageFieldId : fixture.nameFieldId],
              document: {
                generatedColumnName: '__tqops_search_document',
                provider: 'pg_trgm',
                coveredFieldIds: [
                  accessMode === 'fallback' ? fixture.ageFieldId : fixture.nameFieldId,
                ],
                ready: true,
              },
            };
      const tracer = new NoopTracer();
      const span = {
        setAttribute: vi.fn(),
        setAttributes: vi.fn(),
        recordError: vi.fn(),
        end: vi.fn(),
      };
      vi.spyOn(tracer, 'startSpan').mockReturnValue(span);

      const result = await fixture.repository.aggregate(
        { ...fixture.context, tracer },
        fixture.table,
        aggregation,
        undefined,
        {
          search: {
            search: RecordSearch.fromTuple(['Alp', fixture.nameFieldId.toString(), true]),
            visibleFieldIds: [fixture.nameFieldId],
          },
          searchAccessPath,
        }
      );

      expect(
        result._unsafeUnwrap().map(({ value, groupValues }) => ({ value, groupValues }))
      ).toEqual([
        { value: 2, groupValues: undefined },
        { value: 1, groupValues: ['Alpine'] },
        { value: 1, groupValues: ['Alpha'] },
      ]);
      expect(driver.queries.at(-1)?.sql).toContain('order by "a"."col_name" desc');
      const compiled = driver.queries.at(-1)?.sql.toLowerCase() ?? '';
      expect(compiled.includes('"t"."__tqops_search_document" like')).toBe(
        accessMode === 'generated_text'
      );
      expect(compiled).toContain('ilike');
      expect(span.setAttributes).toHaveBeenCalledWith(
        expect.objectContaining({
          'teable.query.source': 'repository.record_aggregate',
          'teable.search.access_path':
            accessMode === 'generated_text'
              ? 'generated_text_trigram'
              : accessMode === 'fallback'
                ? 'fallback'
                : 'default_ilike',
          ...(accessMode === 'fallback'
            ? { 'teable.search.fallback_reason': 'generated_text_coverage_mismatch' }
            : {}),
        })
      );
    }
  );

  it('aggregates flattened multiple values and attachment sizes without a legacy query adapter', async () => {
    const seed = 'aggregate-json';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', `n-${seed}`))._unsafeUnwrap();
    const tagsFieldId = FieldId.create(createId('fld', `t-${seed}`))._unsafeUnwrap();
    const filesFieldId = FieldId.create(createId('fld', `f-${seed}`))._unsafeUnwrap();
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('JSON Aggregation')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .multipleSelect()
      .withId(tagsFieldId)
      .withName(FieldName.create('Tags')._unsafeUnwrap())
      .done();
    builder
      .field()
      .attachment()
      .withId(filesFieldId)
      .withName(FieldName.create('Files')._unsafeUnwrap())
      .done();
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();
    for (const [fieldId, dbFieldName] of [
      [nameFieldId, 'col_name'],
      [tagsFieldId, 'col_tags'],
      [filesFieldId, 'col_files'],
    ] as const) {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(dbFieldName)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const schemaName = baseId.toString();
    const fullTableName = `${schemaName}.${tableId.toString()}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_tags jsonb,
        col_files jsonb
      )
    `.execute(db);
    const rows = [
      { name: 'A', tags: ['A', 'B'], files: [{ size: 10 }, { size: 20 }] },
      { name: 'B', tags: ['B'], files: [{ size: 5 }] },
      { name: 'C', tags: null, files: null },
    ];
    for (const [index, row] of rows.entries()) {
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __version, __auto_number, __created_time, __created_by,
          __last_modified_time, __last_modified_by, col_name, col_tags, col_files
        ) VALUES (
          ${createId('rec', `${index}-${seed}`)}, 1, ${index + 1},
          ${'2025-01-01T00:00:00.000Z'}, ${'usr_creator'},
          ${'2025-01-02T00:00:00.000Z'}, ${'usr_modifier'},
          ${row.name}, ${row.tags ? JSON.stringify(row.tags) : null}::jsonb,
          ${row.files ? JSON.stringify(row.files) : null}::jsonb
        )
      `.execute(db);
    }
    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const aggregation = table
      .createRecordAggregation({
        viewId: table.defaultView()._unsafeUnwrap().id().toString(),
        fields: [
          { fieldId: tagsFieldId.toString(), statisticFunc: 'unique' },
          { fieldId: tagsFieldId.toString(), statisticFunc: 'percentUnique' },
          { fieldId: filesFieldId.toString(), statisticFunc: 'totalAttachmentSize' },
        ],
      })
      ._unsafeUnwrap();

    const result = await repository.aggregate(context, table, aggregation);

    expect(
      result._unsafeUnwrap().map(({ statisticFunc, value }) => ({ statisticFunc, value }))
    ).toEqual([
      { statisticFunc: 'unique', value: 2 },
      { statisticFunc: 'percentUnique', value: 200 / 3 },
      { statisticFunc: 'totalAttachmentSize', value: 35 },
    ]);
  });

  it('collects inclusive calendar days with timezone, null-end fallback, search, and top-ten ids', async () => {
    const seed = 'calendar-daily';
    const baseId = BaseId.create(createId('bse', seed))._unsafeUnwrap();
    const tableId = TableId.create(createId('tbl', seed))._unsafeUnwrap();
    const nameFieldId = FieldId.create(createId('fld', `n-${seed}`))._unsafeUnwrap();
    const startFieldId = FieldId.create(createId('fld', `s-${seed}`))._unsafeUnwrap();
    const endFieldId = FieldId.create(createId('fld', `e-${seed}`))._unsafeUnwrap();
    const formatting = DateTimeFormatting.create({
      date: DateFormattingPreset.ISO,
      time: TimeFormatting.Hour24,
      timeZone: 'Asia/Singapore',
    })._unsafeUnwrap();
    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Calendar Daily')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(nameFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .date()
      .withId(startFieldId)
      .withName(FieldName.create('Start')._unsafeUnwrap())
      .withFormatting(formatting)
      .done();
    builder
      .field()
      .date()
      .withId(endFieldId)
      .withName(FieldName.create('End')._unsafeUnwrap())
      .withFormatting(formatting)
      .done();
    builder.view().calendar().defaultName().done();
    const table = builder.build()._unsafeUnwrap();
    for (const [fieldId, dbFieldName] of [
      [nameFieldId, 'col_name'],
      [startFieldId, 'col_start'],
      [endFieldId, 'col_end'],
    ] as const) {
      table
        .getField((field) => field.id().equals(fieldId))
        ._unsafeUnwrap()
        .setDbFieldName(DbFieldName.rehydrate(dbFieldName)._unsafeUnwrap())
        ._unsafeUnwrap();
    }

    const schemaName = baseId.toString();
    const fullTableName = `${schemaName}.${tableId.toString()}`;
    createdSchemas.push(schemaName);
    await sql`CREATE SCHEMA ${sql.id(schemaName)}`.execute(db);
    await sql`
      CREATE TABLE ${sql.table(fullTableName)} (
        __id text PRIMARY KEY,
        __version integer NOT NULL,
        __auto_number integer,
        __created_time timestamptz,
        __created_by text,
        __last_modified_time timestamptz,
        __last_modified_by text,
        col_name text,
        col_start timestamptz,
        col_end timestamptz
      )
    `.execute(db);
    const rows = [
      {
        name: 'Alpha span',
        start: '2024-12-31T16:30:00.000Z',
        end: '2025-01-02T16:30:00.000Z',
      },
      { name: 'Alpha null', start: '2025-01-01T17:00:00.000Z', end: null },
      { name: 'Beta excluded', start: '2025-01-01T18:00:00.000Z', end: null },
      ...Array.from({ length: 9 }, (_, index) => ({
        name: `Alpha ${index}`,
        start: new Date(
          Date.parse('2025-01-01T19:00:00.000Z') + index * 60 * 60 * 1000
        ).toISOString(),
        end: null,
      })),
    ];
    for (const [index, row] of rows.entries()) {
      await sql`
        INSERT INTO ${sql.table(fullTableName)} (
          __id, __version, __auto_number, __created_time, __created_by,
          __last_modified_time, __last_modified_by, col_name, col_start, col_end
        ) VALUES (
          ${createId('rec', `${index}-${seed}`)}, 1, ${index + 1},
          ${'2025-01-01T00:00:00.000Z'}, ${'usr_creator'},
          ${'2025-01-02T00:00:00.000Z'}, ${'usr_modifier'},
          ${row.name}, ${row.start}, ${row.end}
        )
      `.execute(db);
    }
    const manager = new TableRecordQueryBuilderManager(
      db,
      {} as unknown as ITableRepository,
      new Pg16TypeValidationStrategy()
    );
    const repository = new PostgresTableRecordQueryRepository(manager, db, createLogger());
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('tester')._unsafeUnwrap(),
    };
    const calendar = table
      .createRecordCalendarDailyCollection({
        viewId: table.defaultView()._unsafeUnwrap().id().toString(),
        startFieldId: startFieldId.toString(),
        endFieldId: endFieldId.toString(),
      })
      ._unsafeUnwrap();

    const result = await repository.calendarDailyCollection(
      context,
      table,
      calendar,
      {
        startDate: '2025-01-01T00:00:00+08:00',
        endDate: '2025-01-03T00:00:00+08:00',
      },
      undefined,
      {
        search: {
          search: RecordSearch.fromTuple(['Alpha', nameFieldId.toString(), true]),
          visibleFieldIds: [nameFieldId],
        },
      }
    );

    expect(
      result._unsafeUnwrap().map((entry) => ({
        date: entry.date,
        count: entry.count,
        recordIds: entry.recordIds.length,
      }))
    ).toEqual([
      { date: '2025-01-01', count: 1, recordIds: 1 },
      { date: '2025-01-02', count: 11, recordIds: 10 },
      { date: '2025-01-03', count: 1, recordIds: 1 },
    ]);
    const firstRecordId = RecordId.create(createId('rec', `0-${seed}`))._unsafeUnwrap();
    const secondRecordId = RecordId.create(createId('rec', `1-${seed}`))._unsafeUnwrap();
    const calendarRange = {
      startDate: '2025-01-01T00:00:00+08:00',
      endDate: '2025-01-03T00:00:00+08:00',
    };
    const rowScope = RecordByIdsSpec.create([firstRecordId, secondRecordId]);
    const startMasked = await repository.calendarDailyCollection(
      context,
      table,
      calendar,
      calendarRange,
      rowScope,
      {
        fieldMasks: [
          {
            fieldId: startFieldId.toString(),
            visibleWhen: RecordByIdsSpec.create([firstRecordId]),
          },
        ],
      }
    );
    expect(startMasked._unsafeUnwrap()).toEqual([
      { date: '2025-01-01', count: 1, recordIds: [firstRecordId] },
      { date: '2025-01-02', count: 1, recordIds: [firstRecordId] },
      { date: '2025-01-03', count: 1, recordIds: [firstRecordId] },
    ]);

    const endMasked = await repository.calendarDailyCollection(
      context,
      table,
      calendar,
      calendarRange,
      rowScope,
      { fieldMasks: [{ fieldId: endFieldId.toString(), visibleWhen: RecordByIdsSpec.create([]) }] }
    );
    expect(endMasked._unsafeUnwrap()).toEqual([
      { date: '2025-01-01', count: 1, recordIds: [firstRecordId] },
      { date: '2025-01-02', count: 1, recordIds: [secondRecordId] },
    ]);

    const searchMasked = await repository.calendarDailyCollection(
      context,
      table,
      calendar,
      calendarRange,
      rowScope,
      {
        search: {
          search: RecordSearch.fromTuple(['Alpha', nameFieldId.toString(), true]),
          visibleFieldIds: [nameFieldId],
        },
        fieldMasks: [
          { fieldId: nameFieldId.toString(), visibleWhen: RecordByIdsSpec.create([firstRecordId]) },
        ],
      }
    );
    expect(searchMasked._unsafeUnwrap()).toEqual([
      { date: '2025-01-01', count: 1, recordIds: [firstRecordId] },
      { date: '2025-01-02', count: 1, recordIds: [firstRecordId] },
      { date: '2025-01-03', count: 1, recordIds: [firstRecordId] },
    ]);

    // T7323: this read is budgeted like the rest of the repository's data statements.
    const withBudget = await probeDataStatements(driver, async () => {
      const repositoryWithBudget = new PostgresTableRecordQueryRepository(
        manager,
        db,
        createLogger(),
        { statementBudgetMs: 2_000 }
      );
      return unwrapOrThrow(
        await repositoryWithBudget.calendarDailyCollection(
          context,
          table,
          calendar,
          {
            startDate: '2025-01-01T00:00:00+08:00',
            endDate: '2025-01-03T00:00:00+08:00',
          },
          undefined,
          {
            search: {
              search: RecordSearch.fromTuple(['Alpha', nameFieldId.toString(), true]),
              visibleFieldIds: [nameFieldId],
            },
          }
        )
      );
    });
    expect(withBudget.value).toHaveLength(3);
    expect(withBudget.settings).toEqual(
      ['2000ms'].map(() => expect.stringMatching(/^(2000ms|2s)$/))
    );
  });
});
