import { createHash } from 'node:crypto';
import { PapaparseCsvParser } from '@teable/v2-adapter-csv-parser-papaparse';
import {
  V2PgTableSchemaCoordination,
  PostgresUnitOfWork,
  registerV2PostgresDataDb,
  registerV2PostgresMetaDb,
  registerV2PostgresDb,
  v2DataDbTokens,
  v2MetaDbTokens,
  v2PostgresDbTokens,
  type IV2PostgresDbDependencies,
} from '@teable/v2-adapter-db-postgres-pg';

import type { IV2PostgresStateAdapterConfig } from '@teable/v2-adapter-repository-postgres';
import {
  SpaceCreditTableRowLimitPolicy,
  registerV2PostgresStateAdapter,
} from '@teable/v2-adapter-repository-postgres';
import {
  registerV2TableOpsPostgresAdapter,
  registerV2TableSearchAccessPathPostgresAdapter,
  type RegisterV2TableOpsPostgresAdapterOptions,
  type TableQueryObservationDatabase,
} from '@teable/v2-adapter-table-query-ops-postgres';
import {
  computedRuntimeConfigFromEnv,
  createTypeValidationStrategy,
  DomainEventOutboxWorker,
  NodeImportEventSpoolFactory,
  registerV2TableRepositoryPostgresAdapter,
  ValidationInboxDurableProjection,
  v2RecordRepositoryPostgresTokens,
  type IV2TableRepositoryPostgresConfig,
  FormulaSourceBudgetCommandBusMiddleware,
} from '@teable/v2-adapter-table-repository-postgres';
import { registerV2VcsPostgresAdapter } from '@teable/v2-adapter-vcs-postgres';
import { registerCommandExplainModule } from '@teable/v2-command-explain';
import {
  AsyncMemoryEventBus,
  BackgroundTaskTracker,
  DEFAULT_CONDITIONAL_RECORD_WRITE_BATCH_SIZE,
  DomainWriteTransaction,
  FieldCreated,
  FieldUpdated,
  MemoryCommandBus,
  MemoryQueryBus,
  NoopLogger,
  NoopProjectionMessageJournal,
  NoopRealtimeEngine,
  NoopTracer,
  ProjectionMessageCodecRegistry,
  RecordCreated,
  RecordReordered,
  RecordsBatchCreated,
  RecordsBatchUpdated,
  RecordsDeleted,
  RecordUpdated,
  SameTxProjectionDispatcher,
  TableCreated,
  TableTrashed,
  tableTrashedProjectionCodec,
  TableImportCompleted,
  TargetedLegacyEventDispatcher,
  ViewDeleted,
  compileDurableSubscriptionCatalog,
  getDurableProjectionRegistrations,
  normalizeSchemaOperationWorkerLane,
  recordProjectionCodecs,
  registerV2CoreServices,
  StaticTableDataSafetyLimitPlugin,
  TableDataSafetyLimitCommandBusMiddleware,
  v2CoreTokens,
  viewDeletedProjectionCodec,
  tableImportCompletedCodec,
  type IConditionalRecordWriteConfig,
  type ICommandBusMiddleware,
  type IComputedOutboxAdmin,
  type IHasher,
  type IDurableProjectionHandler,
  type ProjectionMessageJson,
  type IQueryBusMiddleware,
  type ILogger,
  type TableDataSafetyLimitConfig,
  type ITracer,
  type IViewSharePasswordHasher,
  type ITableQueryObservability,
} from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { Lifecycle, container } from '@teable/v2-di';
import { DotTeaParser } from '@teable/v2-dottea';
import {
  decorateV2TableRecordQueryRepositoryWithTableOps,
  registerV2TableOps,
  type RegisterV2TableOpsOptions,
} from '@teable/v2-table-query-ops';
import { BASE_VCS_TRACKED_EVENTS, registerV2VcsServerModule } from '@teable/v2-vcs/server';

import { resolveTableDataSafetyLimitsFromEnv } from './tableDataSafetyLimits';

/**
 * Node.js crypto-based hasher implementation.
 */
class NodeCryptoHasher implements IHasher {
  sha256(input: string): string {
    return createHash('sha256').update(input).digest('hex');
  }
}

export interface IV2NodePgContainerOptions {
  connectionString?: string;
  metaConnectionString?: string;
  dataConnectionString?: string;
  dataSchema?: string;
  /** Hosts that install teable_try_cast_valid outside public supply its schema here. */
  typeValidationSchema?: string;
  metaDbDependencies?: IV2PostgresDbDependencies;
  dataDbDependencies?: IV2PostgresDbDependencies;
  ensureSchema?: boolean;
  seed?: Partial<IV2PostgresStateAdapterConfig['seed']>;
  tableMaxRowLimit?: number;
  tableDataSafetyLimits?: TableDataSafetyLimitConfig;
  /**
   * Statement budget for record count/aggregate statements, in ms. Falls back to
   * `V2_RECORD_QUERY_STATEMENT_BUDGET_MS`; 0 or unset keeps them unbudgeted.
   */
  recordQueryStatementBudgetMs?: number;
  /**
   * Rows a conditional (filter) record update or delete writes per transaction.
   * Falls back to `V2_CONDITIONAL_RECORD_WRITE_BATCH_SIZE`, then 1,000.
   */
  conditionalRecordWriteBatchSize?: number;
  /**
   * Row-lock wait bound of a batched conditional write's locking statements, in
   * ms. Falls back to `V2_BOUNDED_RECORD_WRITE_LOCK_TIMEOUT_MS`, then 5,000.
   */
  boundedRecordWriteLockTimeoutMs?: number;
  /**
   * Run-time bound of a batched conditional write's locking and rewriting
   * statements, in ms. Falls back to `V2_BOUNDED_RECORD_WRITE_STATEMENT_TIMEOUT_MS`,
   * then 30,000.
   */
  boundedRecordWriteStatementTimeoutMs?: number;
  /** @deprecated Use `tableMaxRowLimit`. */
  maxFreeRowLimit?: number;
  logger?: ILogger;
  tracer?: ITracer;
  tableQueryObservability?: ITableQueryObservability;
  commandBusMiddlewares?: ReadonlyArray<ICommandBusMiddleware>;
  queryBusMiddlewares?: ReadonlyArray<IQueryBusMiddleware>;
  computedUpdate?: IV2TableRepositoryPostgresConfig['computedUpdate'];
  /**
   * Explicit computed-pipeline runtime configuration. Defaults to
   * `computedRuntimeConfigFromEnv(process.env)`, so the process environment is
   * read here — the composition root — and never inside the adapter.
   */
  runtime?: IV2TableRepositoryPostgresConfig['runtime'];
  formulaCompileBudget?: IV2TableRepositoryPostgresConfig['formulaCompileBudget'];
  computedOutboxAdmin?: IComputedOutboxAdmin;
  /**
   * How this host stores View share passwords. Without one the container refuses to store any,
   * rather than keep them as plain text.
   */
  viewSharePasswordHasher?: IViewSharePasswordHasher;
  domainEventWakeupPublisher?: IV2TableRepositoryPostgresConfig['domainEventWakeupPublisher'];
  /**
   * Enable the delete-undo purge guard. Only turn this on when the hosting app
   * writes record_trash markers for v2 deletes (postgres adapter inside the
   * delete transaction); standalone memory containers have no trash sink, and
   * with the guard on every delete-undo would silently restore nothing.
   */
  undoRedoRestorePurgeGuard?: boolean;
  /**
   * Table-scoped schema coordination for record writes versus field deletion.
   * A dedicated pool is opened from the meta DSN unless `false` disables it.
   */
  schemaCoordination?:
    | {
        /** Session application name while a coordination lease is held. */
        applicationName?: string;
        /**
         * Dedicated coordination connections per data-database container. The
         * process total is `containers × maxConnections`, so size it against the
         * meta server budget. Defaults to 8.
         */
        maxConnections?: number;
        /** Milliseconds to establish a coordination connection. Defaults to 10000. */
        connectionTimeoutMillis?: number;
      }
    | false;
  tableQueryOps?: RegisterV2TableOpsOptions &
    Pick<
      RegisterV2TableOpsPostgresAdapterOptions<unknown, unknown, TableQueryObservationDatabase>,
      | 'ensureObservationSchema'
      | 'observationBatch'
      | 'observationBuffer'
      | 'observationDb'
      | 'observationDisabled'
      | 'searchMaintenance'
      | 'observationPublisher'
      | 'observationReader'
      | 'observationSink'
      | 'observationWriterId'
    > & {
      ensureSchema?: boolean;
      /**
       * Maintenance-only deployments execute remediation tasks but keep no observation
       * pipeline, so the record query repository is not wrapped with observation shaping.
       */
      skipRecordQueryObservation?: boolean;
    };
}

/** Before `registerV2CoreServices`, which keeps what is registered and defaults the rest. */
const registerHostPorts = (
  c: DependencyContainer,
  { computedOutboxAdmin, viewSharePasswordHasher }: IV2NodePgContainerOptions
) => {
  if (computedOutboxAdmin) {
    c.registerInstance(v2CoreTokens.computedOutboxAdmin, computedOutboxAdmin);
  }
  if (viewSharePasswordHasher) {
    c.registerInstance(v2CoreTokens.viewSharePasswordHasher, viewSharePasswordHasher);
  }
};

const createEventHandlerLogger = (
  logger: ILogger,
  handlerName: string,
  eventName: string
): ILogger => {
  const baseLogger = logger
    .scope('eventHandler', { name: handlerName })
    .scope('event', { name: eventName });
  if (handlerName.endsWith('Projection')) {
    return baseLogger.scope('projection', { name: handlerName });
  }
  return baseLogger;
};

const canShareMetaAndDataDb = (
  metaConnectionString: string,
  dataConnectionString: string,
  dataSchema: string | undefined
) => metaConnectionString === dataConnectionString && !dataSchema;

const registerPostgresDatabases = async (
  c: DependencyContainer,
  options: IV2NodePgContainerOptions
): Promise<{
  readonly metaDb: IV2PostgresStateAdapterConfig['db'];
  readonly dataDb: IV2PostgresStateAdapterConfig['db'];
  readonly metaConnectionString: string;
}> => {
  const metaConnectionString =
    options.metaConnectionString ??
    options.connectionString ??
    process.env.PRISMA_META_DATABASE_URL ??
    process.env.PRISMA_DATABASE_URL ??
    process.env.DATABASE_URL;
  if (!metaConnectionString) {
    throw new Error(
      'Missing pg meta connectionString (options.metaConnectionString or PRISMA_META_DATABASE_URL)'
    );
  }
  const dataConnectionString = options.dataConnectionString ?? metaConnectionString;

  if (canShareMetaAndDataDb(metaConnectionString, dataConnectionString, options.dataSchema)) {
    const metaPool = options.metaDbDependencies?.pool;
    const dataPool = options.dataDbDependencies?.pool;
    if (metaPool && dataPool && metaPool !== dataPool) {
      throw new Error('Shared V2 meta/data database requires the same PostgreSQL pool');
    }
    await registerV2PostgresDb(
      c,
      { pg: { connectionString: metaConnectionString } },
      options.metaDbDependencies ?? options.dataDbDependencies
    );
  } else {
    await registerV2PostgresMetaDb(
      c,
      { pg: { connectionString: metaConnectionString } },
      options.metaDbDependencies
    );
    await registerV2PostgresDataDb(
      c,
      { pg: { connectionString: dataConnectionString, schema: options.dataSchema } },
      options.dataDbDependencies
    );
    const metaDb = c.resolve(v2MetaDbTokens.db);
    c.registerInstance(v2PostgresDbTokens.db, metaDb);
    c.registerInstance(v2PostgresDbTokens.config, {
      pg: { connectionString: metaConnectionString },
    });
  }

  return {
    metaDb: c.resolve(v2MetaDbTokens.db) as IV2PostgresStateAdapterConfig['db'],
    dataDb: c.resolve(v2DataDbTokens.db) as IV2PostgresStateAdapterConfig['db'],
    metaConnectionString,
  };
};

const registerTableQueryOpsDependencies = async (
  c: DependencyContainer,
  tableQueryOps: IV2NodePgContainerOptions['tableQueryOps'],
  metaDb: IV2PostgresStateAdapterConfig['db'],
  dataDb: IV2PostgresStateAdapterConfig['db'],
  ensureSchema: boolean | undefined
): Promise<void> => {
  // Always register core table-ops DI. Importing @teable/v2-table-query-ops already
  // puts TableSearchVectorSchemaMaintenanceProjection into the global event registry
  // via @ProjectionHandler; without these registrations every Field* event fails DI.
  registerV2TableOps(c, tableQueryOps);
  if (!tableQueryOps) {
    registerV2TableSearchAccessPathPostgresAdapter(c, { metaDb, dataDb });
    return;
  }

  await registerV2TableOpsPostgresAdapter(c, {
    metaDb,
    dataDb,
    observationDb: tableQueryOps.observationDb,
    observationDisabled: tableQueryOps.observationDisabled,
    searchMaintenance: tableQueryOps.searchMaintenance,
    observationPublisher: tableQueryOps.observationPublisher,
    observationReader: tableQueryOps.observationReader,
    observationSink: tableQueryOps.observationSink,
    observationWriterId: tableQueryOps.observationWriterId,
    observationBuffer: tableQueryOps.observationBuffer,
    observationBatch: tableQueryOps.observationBatch,
    ensureObservationSchema: tableQueryOps.ensureObservationSchema,
    ensureSchema: tableQueryOps.ensureSchema ?? ensureSchema,
  });
  if (!tableQueryOps.skipRecordQueryObservation) {
    decorateV2TableRecordQueryRepositoryWithTableOps(c);
  }
};

const registerSchemaCoordination = (
  c: DependencyContainer,
  options: IV2NodePgContainerOptions,
  metaConnectionString: string
): void => {
  if (options.schemaCoordination === false) {
    return;
  }
  const coordinationOptions = options.schemaCoordination;
  c.registerInstance(
    v2CoreTokens.tableSchemaCoordination,
    new V2PgTableSchemaCoordination({
      connectionString: metaConnectionString,
      ...(coordinationOptions?.applicationName !== undefined
        ? { applicationName: coordinationOptions.applicationName }
        : {}),
      ...(coordinationOptions?.maxConnections !== undefined
        ? { maxConnections: coordinationOptions.maxConnections }
        : {}),
      ...(coordinationOptions?.connectionTimeoutMillis !== undefined
        ? { connectionTimeoutMillis: coordinationOptions.connectionTimeoutMillis }
        : {}),
    })
  );
};

export const registerV2NodePgDependencies = async (
  c: DependencyContainer = container,
  options: IV2NodePgContainerOptions
): Promise<DependencyContainer> => {
  const { metaDb, dataDb, metaConnectionString } = await registerPostgresDatabases(c, options);

  registerSchemaCoordination(c, options, metaConnectionString);

  const tableDataSafetyLimits = mergeTableDataSafetyLimits(
    resolveTableDataSafetyLimitsFromEnv(),
    options.tableDataSafetyLimits
  );
  const rowLimitAdapterOptions = createRowLimitAdapterOptions(
    options,
    tableDataSafetyLimits,
    metaDb
  );

  const runtime = options.runtime ?? computedRuntimeConfigFromEnv(process.env);

  await registerV2PostgresStateAdapter(c, {
    db: metaDb,
    recordCountDb: dataDb,
    ensureSchema: options.ensureSchema,
    workerLane: normalizeSchemaOperationWorkerLane(runtime.workerLane),
    seed: options.seed as IV2PostgresStateAdapterConfig['seed'],
    ...rowLimitAdapterOptions,
  });

  const typeValidationStrategy = await createTypeValidationStrategy(
    dataDb,
    options.typeValidationSchema
  );
  registerV2TableRepositoryPostgresAdapter(c, {
    db: dataDb,
    metaDb,
    computedUpdate: options.computedUpdate,
    formulaCompileBudget: options.formulaCompileBudget,
    typeValidationStrategy,
    tableDataSafetyLimits,
    domainEventWakeupPublisher: options.domainEventWakeupPublisher,
    recordQuery: {
      statementBudgetMs:
        options.recordQueryStatementBudgetMs ??
        parsePositiveInteger(process.env.V2_RECORD_QUERY_STATEMENT_BUDGET_MS) ??
        0,
    },
    boundedRecordWrite: resolveBoundedRecordWriteOptions(options),
    runtime,
  });

  c.register(v2CoreTokens.unitOfWork, PostgresUnitOfWork, {
    lifecycle: Lifecycle.Singleton,
  });

  const logger = options.logger ?? new NoopLogger();
  c.registerInstance(v2CoreTokens.logger, logger);

  const commandBusMiddlewares = [
    new FormulaSourceBudgetCommandBusMiddleware(options.formulaCompileBudget),
    new TableDataSafetyLimitCommandBusMiddleware(
      new StaticTableDataSafetyLimitPlugin(tableDataSafetyLimits)
    ),
    ...(options.commandBusMiddlewares ?? []),
  ];
  const commandBus = new MemoryCommandBus(c, commandBusMiddlewares);
  c.registerInstance(v2CoreTokens.commandBus, commandBus);
  c.registerInstance(v2CoreTokens.internalCommandBus, commandBus);
  c.registerInstance(v2CoreTokens.queryBus, new MemoryQueryBus(c, options.queryBusMiddlewares));
  const backgroundTasks = new BackgroundTaskTracker();
  c.registerInstance(
    v2CoreTokens.eventBus,
    new AsyncMemoryEventBus(c, {
      backgroundTasks,
      recordPublishedEvents: false,
      onError: ({ error, event, handlerName }) => {
        const eventName = event.name.toString();
        const scopedLogger = createEventHandlerLogger(logger, handlerName, eventName);
        scopedLogger.error('Async event handler failed', {
          error,
          event: eventName,
          handler: handlerName,
        });
      },
    })
  );

  const catalogResult = compileDurableSubscriptionCatalog(
    Array.from(
      new Set([
        RecordCreated,
        RecordsBatchCreated,
        RecordUpdated,
        RecordsBatchUpdated,
        RecordsDeleted,
        RecordReordered,
        TableCreated,
        TableTrashed,
        TableImportCompleted,
        FieldCreated,
        FieldUpdated,
        ViewDeleted,
        ...BASE_VCS_TRACKED_EVENTS,
      ])
    )
  );
  if (catalogResult.isErr()) {
    throw new Error(catalogResult.error.message);
  }
  const codecResult = ProjectionMessageCodecRegistry.create([
    ...recordProjectionCodecs,
    viewDeletedProjectionCodec,
    tableTrashedProjectionCodec,
    tableImportCompletedCodec,
  ]);
  if (codecResult.isErr()) {
    throw new Error(codecResult.error.message);
  }
  c.registerInstance(v2CoreTokens.durableSubscriptionCatalog, catalogResult.value);
  if (!c.isRegistered(v2CoreTokens.projectionMessageJournal)) {
    c.registerInstance(v2CoreTokens.projectionMessageJournal, new NoopProjectionMessageJournal());
  }
  const sameTxDispatcher = new SameTxProjectionDispatcher(c, logger);
  c.registerInstance(v2CoreTokens.sameTxProjectionDispatcher, sameTxDispatcher);
  c.registerInstance(
    v2CoreTokens.domainWriteTransaction,
    new DomainWriteTransaction(
      c.resolve(v2CoreTokens.unitOfWork),
      codecResult.value,
      catalogResult.value,
      c.resolve(v2CoreTokens.projectionMessageJournal),
      new TargetedLegacyEventDispatcher(c, logger),
      sameTxDispatcher,
      logger,
      backgroundTasks,
      undefined,
      c.resolve(v2CoreTokens.eventBus),
      new NodeImportEventSpoolFactory()
    )
  );
  const validationConsumer = new ValidationInboxDurableProjection(dataDb, options.dataSchema);
  // The metadata worker owns view deletion even when both scopes share a database.
  const dataProjectionRegistrations = getDurableProjectionRegistrations().filter(
    ({ event }) => event !== ViewDeleted && event !== TableTrashed
  );
  c.registerInstance(
    v2RecordRepositoryPostgresTokens.domainEventOutboxWorker,
    new DomainEventOutboxWorker(
      dataDb,
      new Map(
        dataProjectionRegistrations.map((registration) => [
          registration.id,
          registration.id === validationConsumer.consumerId
            ? validationConsumer
            : {
                handle: (
                  ...args: Parameters<IDurableProjectionHandler<ProjectionMessageJson>['handle']>
                ) =>
                  c
                    .resolve<IDurableProjectionHandler<ProjectionMessageJson>>(
                      registration.handler as never
                    )
                    .handle(...args),
                get receiptDestination() {
                  return c.resolve<IDurableProjectionHandler<ProjectionMessageJson>>(
                    registration.handler as never
                  ).receiptDestination;
                },
                verifyReceipt: (
                  ...args: Parameters<
                    NonNullable<IDurableProjectionHandler<ProjectionMessageJson>['verifyReceipt']>
                  >
                ) => {
                  const handler = c.resolve<IDurableProjectionHandler<ProjectionMessageJson>>(
                    registration.handler as never
                  );
                  if (!handler.verifyReceipt)
                    throw new Error('Durable projection receipt verifier is unavailable');
                  return handler.verifyReceipt(...args);
                },
              },
        ])
      ),
      codecResult.value,
      logger,
      options.dataSchema
    )
  );

  if (options.tracer) {
    c.registerInstance(v2CoreTokens.tracer, options.tracer);
  } else {
    c.register(v2CoreTokens.tracer, NoopTracer, {
      lifecycle: Lifecycle.Singleton,
    });
  }

  if (options.tableQueryObservability) {
    c.registerInstance(v2CoreTokens.tableQueryObservability, options.tableQueryObservability);
  }

  if (!c.isRegistered(v2CoreTokens.realtimeEngine)) {
    c.register(v2CoreTokens.realtimeEngine, NoopRealtimeEngine, {
      lifecycle: Lifecycle.Singleton,
    });
  }

  if (!c.isRegistered(v2CoreTokens.csvParser)) {
    c.register(v2CoreTokens.csvParser, PapaparseCsvParser, {
      lifecycle: Lifecycle.Singleton,
    });
  }

  if (!c.isRegistered(v2CoreTokens.dotTeaParser)) {
    c.register(v2CoreTokens.dotTeaParser, DotTeaParser, {
      lifecycle: Lifecycle.Singleton,
    });
  }

  // Register hasher
  if (!c.isRegistered(v2CoreTokens.hasher)) {
    c.register(v2CoreTokens.hasher, NodeCryptoHasher, {
      lifecycle: Lifecycle.Singleton,
    });
  }
  c.registerInstance(v2CoreTokens.tableDataSafetyLimits, tableDataSafetyLimits);

  // The delete-undo purge guard is opt-in: pre-register before the core
  // defaults so registerV2CoreServices keeps the caller's choice.
  c.registerInstance(v2CoreTokens.undoRedoReplayConfig, {
    restorePurgeGuard: Boolean(options.undoRedoRestorePurgeGuard),
  });

  c.registerInstance(
    v2CoreTokens.conditionalRecordWriteConfig,
    resolveConditionalRecordWriteConfig(options)
  );

  registerHostPorts(c, options);

  // Register core services (uses defaults unless already registered)
  registerV2CoreServices(c, { lifecycle: Lifecycle.Singleton });

  // Register command explain module
  registerCommandExplainModule(c);

  registerV2VcsPostgresAdapter(c);
  registerV2VcsServerModule(c);

  await registerTableQueryOpsDependencies(
    c,
    options.tableQueryOps,
    metaDb,
    dataDb,
    options.ensureSchema
  );

  return c;
};

/** Rows per conditional write batch: the option, then the environment, then 1,000. */
const resolveConditionalRecordWriteConfig = (
  options: IV2NodePgContainerOptions
): IConditionalRecordWriteConfig => ({
  batchSize:
    options.conditionalRecordWriteBatchSize ??
    parsePositiveInteger(process.env.V2_CONDITIONAL_RECORD_WRITE_BATCH_SIZE) ??
    DEFAULT_CONDITIONAL_RECORD_WRITE_BATCH_SIZE,
});

/** Bounded record write limits; a missing value keeps the adapter default. */
const resolveBoundedRecordWriteOptions = (
  options: IV2NodePgContainerOptions
): IV2TableRepositoryPostgresConfig['boundedRecordWrite'] => ({
  lockTimeoutMs:
    options.boundedRecordWriteLockTimeoutMs ??
    parsePositiveInteger(process.env.V2_BOUNDED_RECORD_WRITE_LOCK_TIMEOUT_MS),
  statementTimeoutMs:
    options.boundedRecordWriteStatementTimeoutMs ??
    parsePositiveInteger(process.env.V2_BOUNDED_RECORD_WRITE_STATEMENT_TIMEOUT_MS),
});

const resolveTableMaxRowLimit = (value?: number): number | undefined => {
  if (typeof value === 'number' && value > 0) return value;
  return undefined;
};

const createRowLimitAdapterOptions = (
  options: IV2NodePgContainerOptions,
  tableDataSafetyLimits: TableDataSafetyLimitConfig,
  metaDb: IV2PostgresStateAdapterConfig['db']
): Pick<IV2PostgresStateAdapterConfig, 'tableMaxRowLimit' | 'tableRowLimitPolicy'> => {
  const legacyMaxFreeRowLimit =
    options.maxFreeRowLimit ?? parsePositiveInteger(process.env.MAX_FREE_ROW_LIMIT);
  const tableMaxRowLimit = resolveTableMaxRowLimit(
    options.tableMaxRowLimit ??
      legacyMaxFreeRowLimit ??
      tableDataSafetyLimits.tableSchema?.maxRowsPerTable
  );
  if (!tableMaxRowLimit) return {};

  const shouldUseLegacyCreditPolicy =
    !options.tableMaxRowLimit &&
    !tableDataSafetyLimits.tableSchema?.maxRowsPerTable &&
    typeof legacyMaxFreeRowLimit === 'number';

  return {
    tableMaxRowLimit,
    ...(shouldUseLegacyCreditPolicy
      ? { tableRowLimitPolicy: new SpaceCreditTableRowLimitPolicy(metaDb, tableMaxRowLimit) }
      : {}),
  };
};

const parsePositiveInteger = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const mergeTableDataSafetyLimits = (
  base: TableDataSafetyLimitConfig,
  override?: TableDataSafetyLimitConfig
): TableDataSafetyLimitConfig => ({
  fieldOptions: mergeLimitGroup(base.fieldOptions, override?.fieldOptions),
  recordValues: mergeLimitGroup(base.recordValues, override?.recordValues),
  computed: mergeLimitGroup(base.computed, override?.computed),
  tableSchema: mergeLimitGroup(base.tableSchema, override?.tableSchema),
  viewConfig: mergeLimitGroup(base.viewConfig, override?.viewConfig),
  displayText: mergeLimitGroup(base.displayText, override?.displayText),
});

const mergeLimitGroup = <T extends Record<string, unknown>>(
  base: T | undefined,
  override: Partial<T> | undefined
): T => {
  const definedBase = Object.fromEntries(
    Object.entries(base ?? {}).filter(([, value]) => value !== undefined)
  ) as T;
  const definedOverride = Object.fromEntries(
    Object.entries(override ?? {}).filter(([, value]) => value !== undefined)
  ) as Partial<T>;
  return { ...definedBase, ...definedOverride };
};

export const createV2NodePgContainer = async (
  options: IV2NodePgContainerOptions = {}
): Promise<DependencyContainer> => {
  const c = container.createChildContainer();
  try {
    await registerV2NodePgDependencies(c, options);
    return c;
  } catch (error) {
    try {
      await disposeV2NodePgContainer(c);
    } catch (cleanupError) {
      throw new Error(
        `Failed to initialize PostgreSQL container; cleanup also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: error }
      );
    }
    throw error;
  }
};

const disposedContainers = new WeakSet<DependencyContainer>();

/** Destroy coordination first, then each unique Kysely handle. Borrowed pools remain host-owned. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- independent resource teardown plus aggregation
export const disposeV2NodePgContainer = async (c: DependencyContainer): Promise<void> => {
  if (disposedContainers.has(c)) return;
  disposedContainers.add(c);
  const errors: unknown[] = [];
  if (c.isRegistered(v2CoreTokens.tableSchemaCoordination)) {
    try {
      const coordination = c.resolve<{ destroy?: () => Promise<void> }>(
        v2CoreTokens.tableSchemaCoordination
      );
      await coordination.destroy?.();
    } catch (error) {
      errors.push(error);
    }
  }
  const disposals: Array<Promise<void>> = [];
  const handles = new Set<{ destroy(): Promise<void> }>();
  for (const token of [v2MetaDbTokens.db, v2DataDbTokens.db, v2PostgresDbTokens.db]) {
    try {
      if (c.isRegistered(token)) handles.add(c.resolve(token));
    } catch (error) {
      errors.push(error);
    }
  }
  for (const db of handles) {
    try {
      disposals.push(db.destroy());
    } catch (error) {
      errors.push(error);
    }
  }
  const results = await Promise.allSettled(disposals);
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  if (errors.length > 0) {
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'Failed to dispose the PostgreSQL container');
  }
};
