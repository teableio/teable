import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import { createV2PostgresPgliteDb } from '@teable/v2-adapter-db-postgres-pglite';
import { MemoryUndoRedoStore, v2CoreTokens } from '@teable/v2-core';
import { sql } from 'kysely';

export interface UndoAdmissionFixture {
  close(): Promise<void>;
  clear(): Promise<void>;
  container(stack: unknown, store?: MemoryUndoRedoStore): { resolve(token: symbol): unknown };
}

/** Exercise the real data-store admission alongside the host's permission and transport fixtures. */
export async function createUndoAdmissionFixture(): Promise<UndoAdmissionFixture> {
  const db = await createV2PostgresPgliteDb({ pg: { connectionString: 'memory://' } });
  try {
    const migration = await readFile(
      resolve(
        __dirname,
        '../../../../packages/db-data-prisma/prisma/migrations/20261127133500_ordered_record_trash/migration.sql'
      ),
      'utf8'
    );
    for (const statement of migration.split(';')) {
      if (statement.trim()) await sql.raw(statement).execute(db);
    }
    return {
      close: () => db.destroy(),
      async clear() {
        await sql`TRUNCATE record_trash_action, record_trash_receipt`.execute(db);
      },
      container(stack: unknown, store = new MemoryUndoRedoStore()) {
        const services = new Map<symbol, unknown>([
          [v2CoreTokens.undoRedoService, stack],
          [v2CoreTokens.undoRedoStore, store],
          [v2DataDbTokens.db, db],
          [v2DataDbTokens.config, { pg: { schema: 'public' } }],
        ]);
        return { resolve: (token: symbol) => services.get(token) };
      },
    };
  } catch (error) {
    await db.destroy();
    throw error;
  }
}
