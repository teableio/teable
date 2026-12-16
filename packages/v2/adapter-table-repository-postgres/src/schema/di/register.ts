import { v2CoreTokens, tableStorageRepositoryToken } from '@teable/v2-core';
import type { DependencyContainer } from '@teable/v2-di';
import { Lifecycle, container } from '@teable/v2-di';
import { ok } from 'neverthrow';

import { v2RecordRepositoryPostgresTokens } from '../../record/di/tokens';
import type { IV2PostgresDdlAdapterConfig } from '../config';
import { v2PostgresDdlAdapterConfigSchema } from '../config';
import { PostgresTableSchemaRepository } from '../repositories/PostgresTableSchemaRepository';
import { PostgresTableStorageRepository } from '../repositories/PostgresTableStorageRepository';
import { v2PostgresDdlTokens } from './tokens';

class NoopComputedFieldBackfillService {
  async assertCanBackfill() {
    return ok(undefined);
  }

  async executeSyncTables() {
    return ok(undefined);
  }
  async backfill() {
    return ok(undefined);
  }

  async backfillMany() {
    return ok({ fields: [] });
  }

  async executeSync() {
    return ok(undefined);
  }

  async executeSyncMany() {
    return ok({ fields: [] });
  }
}

class NoopComputedFieldCascadeService {
  async cascade() {
    return ok(undefined);
  }
}

class NoopComputedUpdateOutbox {
  async discardBySeedTable() {
    return ok({ discardedTaskIds: [], discardedDeadLetterTaskIds: [] });
  }

  async discardFieldBackfills() {
    return ok({ discardedTaskIds: [], trimmedTaskIds: [], discardedDeadLetterTaskIds: [] });
  }
}

export const registerV2PostgresDdlAdapter = async (
  c: DependencyContainer = container,
  rawConfig: Partial<IV2PostgresDdlAdapterConfig> = {}
): Promise<DependencyContainer> => {
  const parsed = v2PostgresDdlAdapterConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    throw new Error('Invalid v2 postgres ddl adapter config');
  }

  const config = parsed.data;
  const db = config.db;

  c.registerInstance(v2PostgresDdlTokens.config, config);
  c.registerInstance(v2PostgresDdlTokens.db, db);

  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.metaDb)) {
    c.registerInstance(v2RecordRepositoryPostgresTokens.metaDb, db);
  }

  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.computedFieldBackfillService)) {
    c.registerInstance(
      v2RecordRepositoryPostgresTokens.computedFieldBackfillService,
      new NoopComputedFieldBackfillService()
    );
  }
  if (!c.isRegistered(v2CoreTokens.computedFieldBackfillService)) {
    c.registerInstance(
      v2CoreTokens.computedFieldBackfillService,
      c.resolve(v2RecordRepositoryPostgresTokens.computedFieldBackfillService)
    );
  }

  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.computedFieldCascadeService)) {
    c.registerInstance(
      v2RecordRepositoryPostgresTokens.computedFieldCascadeService,
      new NoopComputedFieldCascadeService()
    );
  }

  if (!c.isRegistered(v2RecordRepositoryPostgresTokens.computedUpdateOutbox)) {
    c.registerInstance(
      v2RecordRepositoryPostgresTokens.computedUpdateOutbox,
      new NoopComputedUpdateOutbox()
    );
  }

  c.register(v2CoreTokens.tableSchemaRepository, PostgresTableSchemaRepository, {
    lifecycle: Lifecycle.Singleton,
  });
  c.register(tableStorageRepositoryToken, PostgresTableStorageRepository, {
    lifecycle: Lifecycle.Singleton,
  });

  return c;
};
