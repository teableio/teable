import { defaultFormulaSourceBudgetLimits } from '@teable/formula';
import {
  NoopSameTxProjectionDispatcher,
  v2CoreTokens,
  registerFieldOperationPlugin,
  tableStorageRepositoryToken,
} from '@teable/v2-core';
import type { TableDataSafetyLimitConfig } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { Lifecycle, container } from '@teable/v2-di';
import {
  formulaSqlPgTokens,
  Pg16TypeValidationStrategy,
  PgLegacyTypeValidationStrategy,
  type IPgTypeValidationStrategy,
  defaultFormulaCompileBudgetConfig,
  assertFormulaCompileBudgetOptions,
  type FormulaCompileBudgetConfig,
} from '@teable/v2-formula-sql-pg';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';

import { defaultComputedRuntimeConfig, type ComputedRuntimeConfig } from '../config/runtimeConfig';
import { PostgresBaseDataBulkCopier } from '../duplicate';
import {
  PostgresTransactionalProjectionMessageJournal,
  noopDomainEventWakeupPublisher,
  type IDomainEventWakeupPublisher,
} from '../projection';
import type {
  ComputedUpdateLockConfig,
  ComputedUpdateOutboxConfig,
  ComputedUpdateRuntimeConfig,
  FieldBackfillConfig,
  HybridWithOutboxStrategyConfig,
  IComputedOutboxWakeupPublisher,
} from '../record/computed';
import {
  AsyncWithRetryStrategy,
  ComputedActivityProjector,
  PostgresComputedActivityReader,
  ComputedFieldBackfillService,
  ComputedFieldUpdater,
  ComputedUpdateDrainService,
  defaultComputedUpdateRuntimeConfig,
  defaultComputedUpdateLockConfig,
  ComputedUpdateOutbox,
  ComputedUpdatePauseRegistry,
  ComputedUpdatePlanner,
  ExternalComputedRefreshService,
  PeriodicFieldRefreshEngine,
  noopPeriodicFieldRefreshLifecycleSink,
  FieldDependencyGraph,
  HybridWithOutboxStrategy,
  SyncInTransactionStrategy,
  defaultComputedUpdateOutboxConfig,
  defaultFieldBackfillConfig,
  defaultHybridWithOutboxStrategyConfig,
  normalizeComputedUpdateOutboxConfig,
  DEFAULT_COMPUTED_WORKER_LANE,
  noopComputedOutboxWakeupPublisher,
  ComputedUpdateWorker,
  UserRenamePropagationService,
} from '../record/computed';
import { ComputedFieldCascadeAfterSchemaUpdate } from '../record/computed/ComputedFieldCascadeAfterSchemaUpdate';
import { v2RecordRepositoryPostgresTokens } from '../record/di/tokens';
import { TableRecordQueryBuilderManager } from '../record/query-builder';
import {
  PostgresRecordMutationSnapshotCaptureService,
  PostgresTableRecordQueryRepository,
  PostgresTableRecordRepository,
  PostgresRecordOrderCalculator,
  PostgresAttachmentLookupService,
  PostgresCollaboratorDirectoryService,
  PostgresUserLookupService,
} from '../record/repository';
import { resolveBoundedRecordWriteConfig } from '../record/repository/recordWriteBudget';
import { FormulaAdmissionFieldOperationPlugin } from '../schema/admission/FormulaAdmissionFieldOperationPlugin';
import { FormulaAdmissionService } from '../schema/admission/FormulaAdmissionService';
import {
  v2PostgresDdlAdapterConfigSchema,
  type IV2PostgresDdlAdapterConfig,
} from '../schema/config';
import { v2PostgresDdlTokens } from '../schema/di/tokens';
import { PostgresTableSchemaRepository } from '../schema/repositories/PostgresTableSchemaRepository';
import { PostgresTableStorageRepository } from '../schema/repositories/PostgresTableStorageRepository';
import { hasPgInputIsValid } from '../utils';

// Combined config for unified table repository postgres adapter
export interface IV2TableRepositoryPostgresConfig {
  /** Kysely database instance for data-plane table and record storage */
  db: Kysely<V1TeableDatabase>;
  /** Kysely database instance for metadata reads needed by record operations */
  metaDb?: Kysely<V1TeableDatabase>;
  /**
   * Type validation strategy for PostgreSQL version compatibility.
   *
   * If not provided, defaults to `Pg16TypeValidationStrategy` (emits `pg_input_is_valid`).
   * For PostgreSQL < 16, callers must provide a legacy strategy (typically created via
   * `createTypeValidationStrategy(db)` after running DB migrations).
   */
  typeValidationStrategy?: IPgTypeValidationStrategy;
  formulaCompileBudget?: FormulaCompileBudgetConfig;
  computedUpdate?: {
    /**
     * Strategy mode for computed field updates.
     * @default 'hybrid'
     */
    mode?: 'sync' | 'hybrid' | 'async';
    hybridConfig?: Partial<HybridWithOutboxStrategyConfig>;
    outboxConfig?: Partial<ComputedUpdateOutboxConfig>;
    runtimeConfig?: Partial<ComputedUpdateRuntimeConfig>;
    lockConfig?: Partial<ComputedUpdateLockConfig>;
    wakeupPublisher?: IComputedOutboxWakeupPublisher;
    /**
     * Field backfill config for computed field initialization.
     * Controls how newly created computed fields are backfilled.
     */
    fieldBackfillConfig?: Partial<FieldBackfillConfig>;
  };
  tableDataSafetyLimits?: TableDataSafetyLimitConfig;
  domainEventWakeupPublisher?: IDomainEventWakeupPublisher;
  /**
   * Statement budget for the record count/aggregate statements, in ms.
   *
   * A positive value runs those statements inside a dedicated transaction whose
   * `statement_timeout` is set to the budget, so a pathological count fails fast
   * instead of holding a pooled connection. 0/undefined (default) leaves them
   * unbudgeted. Transaction-local, so it is safe behind a transaction pooler.
   */
  recordQuery?: {
    statementBudgetMs?: number;
  };
  /**
   * Bounds of bounded record writes (batched conditional updates and deletes),
   * in ms: the row-lock wait and the run time of each locking or rewriting
   * statement. Missing or non-positive values default to 5,000 and 30,000.
   */
  boundedRecordWrite?: {
    lockTimeoutMs?: number;
    statementTimeoutMs?: number;
  };
  /**
   * Explicit runtime configuration for the computed pipeline. The composition
   * root supplies it (Node containers map their environment with
   * `computedRuntimeConfigFromEnv`); adapters never read host globals.
   */
  runtime?: ComputedRuntimeConfig;
}

/**
 * Creates the appropriate type validation strategy based on PostgreSQL version.
 * This should be called once at application startup.
 *
 * For PG 16+, returns Pg16TypeValidationStrategy (uses native pg_input_is_valid).
 * For PG < 16, returns PgLegacyTypeValidationStrategy and asserts the polyfill exists.
 */
export async function createTypeValidationStrategy<DB>(
  db: Kysely<DB>
): Promise<IPgTypeValidationStrategy> {
  const hasPgInputValid = await hasPgInputIsValid(db);
  if (hasPgInputValid) {
    return new Pg16TypeValidationStrategy();
  }
  // PG < 16: require polyfill installed via migrations.
  // await assertTypeValidationPolyfill(db);
  return new PgLegacyTypeValidationStrategy();
}

/**
 * Register unified table repository postgres adapter.
 * This combines both schema (DDL) and record (DML) repositories.
 */
export const registerV2TableRepositoryPostgresAdapter = (
  c: DependencyContainer = container,
  config: IV2TableRepositoryPostgresConfig
): DependencyContainer => {
  // Register schema (DDL) components
  const ddlConfig: IV2PostgresDdlAdapterConfig = { db: config.db };
  const parsed = v2PostgresDdlAdapterConfigSchema.safeParse(ddlConfig);
  if (!parsed.success) {
    throw new Error('Invalid v2 postgres ddl adapter config');
  }
  const formulaCompileBudget = config.formulaCompileBudget ?? defaultFormulaCompileBudgetConfig;
  assertFormulaCompileBudgetOptions({ ...formulaCompileBudget, mode: 'enforce' });
  if (formulaCompileBudget.policyVersion !== 1)
    throw new Error('Unsupported formula safety policy version');
  c.registerInstance(formulaSqlPgTokens.compileBudget, formulaCompileBudget);
  const formulaAdmission = new FormulaAdmissionService(
    config.typeValidationStrategy ?? new Pg16TypeValidationStrategy(),
    formulaCompileBudget
  );
  c.registerInstance(v2CoreTokens.formulaAdmissionService, formulaAdmission);
  registerFieldOperationPlugin(c, new FormulaAdmissionFieldOperationPlugin(formulaAdmission));
  c.registerInstance(
    v2CoreTokens.formulaSourceBudget,
    Object.freeze({
      ...defaultFormulaSourceBudgetLimits,
      policyVersion: formulaCompileBudget.policyVersion,
      check: (metric: 'astDepth' | 'visitedNodes' | 'referenceDepth', attempted: number) =>
        formulaCompileBudget.policy.check(metric, attempted),
    })
  );

  if (config.tableDataSafetyLimits || !c.isRegistered(v2CoreTokens.tableDataSafetyLimits)) {
    c.registerInstance(v2CoreTokens.tableDataSafetyLimits, config.tableDataSafetyLimits ?? {});
  }

  c.registerInstance(v2PostgresDdlTokens.config, parsed.data);
  c.registerInstance(v2PostgresDdlTokens.db, config.db);

  c.register(v2CoreTokens.tableSchemaRepository, PostgresTableSchemaRepository, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(tableStorageRepositoryToken, PostgresTableStorageRepository, {
    lifecycle: Lifecycle.Singleton,
  });

  // Register record (DML) components
  c.registerInstance(v2RecordRepositoryPostgresTokens.db, config.db);
  c.registerInstance(v2RecordRepositoryPostgresTokens.metaDb, config.metaDb ?? config.db);
  const statementBudgetMs = config.recordQuery?.statementBudgetMs;
  c.registerInstance(v2RecordRepositoryPostgresTokens.recordQueryConfig, {
    statementBudgetMs:
      typeof statementBudgetMs === 'number' &&
      Number.isFinite(statementBudgetMs) &&
      statementBudgetMs > 0
        ? Math.floor(statementBudgetMs)
        : 0,
  });
  c.registerInstance(
    v2RecordRepositoryPostgresTokens.boundedRecordWriteConfig,
    resolveBoundedRecordWriteConfig(config.boundedRecordWrite)
  );

  c.register(v2CoreTokens.baseDataBulkCopier, PostgresBaseDataBulkCopier, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(
    v2RecordRepositoryPostgresTokens.recordMutationSnapshotCaptureService,
    PostgresRecordMutationSnapshotCaptureService,
    { lifecycle: Lifecycle.Singleton }
  );

  c.register(
    v2RecordRepositoryPostgresTokens.tableRecordQueryBuilderManager,
    TableRecordQueryBuilderManager,
    { lifecycle: Lifecycle.Singleton }
  );
  c.register(v2CoreTokens.userLookupService, PostgresUserLookupService, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(v2CoreTokens.collaboratorDirectoryService, PostgresCollaboratorDirectoryService, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2CoreTokens.attachmentLookupService, PostgresAttachmentLookupService, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(ExternalComputedRefreshService, ExternalComputedRefreshService, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(v2CoreTokens.userRenamePropagationService, UserRenamePropagationService, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(v2CoreTokens.computedUpdateDrainService, ComputedUpdateDrainService, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2RecordRepositoryPostgresTokens.computedDependencyGraph, FieldDependencyGraph, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2RecordRepositoryPostgresTokens.computedUpdatePlanner, ComputedUpdatePlanner, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2RecordRepositoryPostgresTokens.computedFieldUpdater, ComputedFieldUpdater, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(
    v2RecordRepositoryPostgresTokens.computedFieldBackfillService,
    ComputedFieldBackfillService,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  c.register(v2CoreTokens.computedFieldBackfillService, ComputedFieldBackfillService, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(
    v2RecordRepositoryPostgresTokens.computedFieldCascadeService,
    ComputedFieldCascadeAfterSchemaUpdate,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  c.register(
    v2RecordRepositoryPostgresTokens.periodicFieldRefreshEngine,
    PeriodicFieldRefreshEngine,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.periodicFieldRefreshLifecycleSink, true)) {
    c.registerInstance(
      v2RecordRepositoryPostgresTokens.periodicFieldRefreshLifecycleSink,
      noopPeriodicFieldRefreshLifecycleSink
    );
  }

  const hybridConfig: HybridWithOutboxStrategyConfig = {
    ...defaultHybridWithOutboxStrategyConfig,
    ...config.computedUpdate?.hybridConfig,
  };
  const computedRuntimeConfig = config.runtime ?? defaultComputedRuntimeConfig;
  c.registerInstance(v2RecordRepositoryPostgresTokens.computedRuntimeConfig, computedRuntimeConfig);
  const outboxConfig: ComputedUpdateOutboxConfig = normalizeComputedUpdateOutboxConfig({
    ...defaultComputedUpdateOutboxConfig,
    workerLane: computedRuntimeConfig.workerLane ?? DEFAULT_COMPUTED_WORKER_LANE,
    ...config.computedUpdate?.outboxConfig,
  });
  const lockConfig: ComputedUpdateLockConfig = {
    ...defaultComputedUpdateLockConfig,
    ...config.computedUpdate?.lockConfig,
  };
  const runtimeConfig: ComputedUpdateRuntimeConfig = {
    ...defaultComputedUpdateRuntimeConfig,
    ...config.computedUpdate?.runtimeConfig,
  };

  c.registerInstance(v2RecordRepositoryPostgresTokens.computedUpdateHybridConfig, hybridConfig);
  c.registerInstance(v2RecordRepositoryPostgresTokens.computedUpdateOutboxConfig, outboxConfig);
  c.registerInstance(v2RecordRepositoryPostgresTokens.computedUpdateLockConfig, lockConfig);
  c.registerInstance(v2RecordRepositoryPostgresTokens.computedUpdateRuntimeConfig, runtimeConfig);
  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.computedRuntimeConfig)) {
    c.registerInstance(
      v2RecordRepositoryPostgresTokens.computedRuntimeConfig,
      defaultComputedRuntimeConfig
    );
  }

  const fieldBackfillConfig: FieldBackfillConfig = {
    ...defaultFieldBackfillConfig,
    ...config.computedUpdate?.fieldBackfillConfig,
  };
  c.registerInstance(v2RecordRepositoryPostgresTokens.fieldBackfillConfig, fieldBackfillConfig);

  c.registerInstance(
    v2RecordRepositoryPostgresTokens.computedOutboxWakeupPublisher,
    config.computedUpdate?.wakeupPublisher ?? noopComputedOutboxWakeupPublisher
  );

  c.register(
    v2RecordRepositoryPostgresTokens.computedActivityProjector,
    ComputedActivityProjector,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  c.register(v2CoreTokens.computedActivityReader, PostgresComputedActivityReader, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(v2RecordRepositoryPostgresTokens.computedUpdateOutbox, ComputedUpdateOutbox, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(
    v2RecordRepositoryPostgresTokens.computedUpdatePauseRegistry,
    ComputedUpdatePauseRegistry,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  c.register(v2RecordRepositoryPostgresTokens.computedUpdateWorker, ComputedUpdateWorker, {
    lifecycle: Lifecycle.Singleton,
  });
  const strategyMode = config.computedUpdate?.mode ?? 'hybrid';
  if (strategyMode === 'hybrid') {
    c.register(v2RecordRepositoryPostgresTokens.computedUpdateStrategy, HybridWithOutboxStrategy, {
      lifecycle: Lifecycle.Singleton,
    });
  } else if (strategyMode === 'async') {
    c.register(v2RecordRepositoryPostgresTokens.computedUpdateStrategy, AsyncWithRetryStrategy, {
      lifecycle: Lifecycle.Singleton,
    });
  } else {
    c.register(v2RecordRepositoryPostgresTokens.computedUpdateStrategy, SyncInTransactionStrategy, {
      lifecycle: Lifecycle.Singleton,
    });
  }

  if (!c.isRegistered(v2CoreTokens.sameTxProjectionDispatcher)) {
    c.registerInstance(
      v2CoreTokens.sameTxProjectionDispatcher,
      new NoopSameTxProjectionDispatcher()
    );
  }

  c.register(PostgresTableRecordQueryRepository, PostgresTableRecordQueryRepository, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(v2CoreTokens.tableRecordQueryRepository, {
    useToken: PostgresTableRecordQueryRepository,
  });

  c.register(v2CoreTokens.recordOrderCalculator, PostgresRecordOrderCalculator, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2CoreTokens.recordOrderColumnPreparer, PostgresRecordOrderCalculator, {
    lifecycle: Lifecycle.Singleton,
  });

  c.register(v2CoreTokens.tableRecordRepository, PostgresTableRecordRepository, {
    lifecycle: Lifecycle.Singleton,
  });

  // Register type validation strategy for formula SQL generation
  // If not provided in config, default to Pg16 strategy (works with pglite and PG 16+)
  // For PG < 16, callers should use createTypeValidationStrategy() before registration
  const typeValidationStrategy = config.typeValidationStrategy ?? new Pg16TypeValidationStrategy();
  c.registerInstance(formulaSqlPgTokens.typeValidationStrategy, typeValidationStrategy);

  c.registerInstance(
    v2RecordRepositoryPostgresTokens.domainEventWakeupPublisher,
    config.domainEventWakeupPublisher ?? noopDomainEventWakeupPublisher
  );
  if (!c.isRegistered(v2CoreTokens.projectionMessageJournal)) {
    c.register(
      v2CoreTokens.projectionMessageJournal,
      PostgresTransactionalProjectionMessageJournal,
      { lifecycle: Lifecycle.Singleton }
    );
  }

  return c;
};

// Re-export legacy registration functions for backward compatibility
export type { IV2TableRepositoryPostgresConfig as IV2RecordRepositoryPostgresConfig };
export const registerV2RecordRepositoryPostgresAdapter = registerV2TableRepositoryPostgresAdapter;
export const registerV2PostgresDdlAdapter = registerV2TableRepositoryPostgresAdapter;
