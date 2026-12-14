import { NoopSameTxProjectionDispatcher, v2CoreTokens } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { Lifecycle, container } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import type { Kysely } from 'kysely';

import {
  defaultComputedRuntimeConfig,
  type ComputedRuntimeConfig,
} from '../../config/runtimeConfig';
import type {
  ComputedUpdateLockConfig,
  ComputedUpdateOutboxConfig,
  ComputedUpdateRuntimeConfig,
  FieldBackfillConfig,
  HybridWithOutboxStrategyConfig,
  IComputedOutboxWakeupPublisher,
} from '../computed';
import {
  AsyncWithRetryStrategy,
  ComputedFieldBackfillService,
  ComputedFieldUpdater,
  ComputedUpdateDrainService,
  defaultComputedUpdateRuntimeConfig,
  defaultComputedUpdateLockConfig,
  ComputedActivityProjector,
  PostgresComputedActivityReader,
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
  resolveComputedWorkerLane,
  noopComputedOutboxWakeupPublisher,
  ComputedUpdateWorker,
  UserRenamePropagationService,
} from '../computed';
import { ComputedFieldCascadeAfterSchemaUpdate } from '../computed/ComputedFieldCascadeAfterSchemaUpdate';
import { TableRecordQueryBuilderManager } from '../query-builder';
import {
  PostgresRecordMutationSnapshotCaptureService,
  PostgresTableRecordQueryRepository,
  PostgresTableRecordRepository,
} from '../repository';
import { v2RecordRepositoryPostgresTokens } from './tokens';

export interface IV2RecordRepositoryPostgresConfig {
  /** Kysely database instance for data-plane record storage */
  db: Kysely<V1TeableDatabase>;
  /** Kysely database instance for metadata reads needed by record operations */
  metaDb?: Kysely<V1TeableDatabase>;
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
  /** Explicit computed runtime configuration; supplied by the composition root. */
  runtime?: ComputedRuntimeConfig;
}

export const registerV2RecordRepositoryPostgresAdapter = (
  c: DependencyContainer = container,
  config: IV2RecordRepositoryPostgresConfig
): DependencyContainer => {
  c.registerInstance(v2RecordRepositoryPostgresTokens.db, config.db);
  c.registerInstance(v2RecordRepositoryPostgresTokens.metaDb, config.metaDb ?? config.db);

  c.register(
    v2RecordRepositoryPostgresTokens.recordMutationSnapshotCaptureService,
    PostgresRecordMutationSnapshotCaptureService,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );

  c.register(
    v2RecordRepositoryPostgresTokens.tableRecordQueryBuilderManager,
    TableRecordQueryBuilderManager,
    {
      lifecycle: Lifecycle.Singleton,
    }
  );
  c.register(v2RecordRepositoryPostgresTokens.computedDependencyGraph, FieldDependencyGraph, {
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
  const outboxConfig: ComputedUpdateOutboxConfig = normalizeComputedUpdateOutboxConfig({
    ...defaultComputedUpdateOutboxConfig,
    workerLane: resolveComputedWorkerLane(),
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
      config.runtime ?? defaultComputedRuntimeConfig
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

  c.register(v2CoreTokens.tableRecordRepository, PostgresTableRecordRepository, {
    lifecycle: Lifecycle.Singleton,
  });

  return c;
};
