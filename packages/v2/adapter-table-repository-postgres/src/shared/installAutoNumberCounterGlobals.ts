import { sql, type Kysely } from 'kysely';

import { autoNumberCounterGlobalStatements } from './autoNumberCounterGlobalsSql';

/**
 * Installs the migration-owned auto-number counter table into an ephemeral
 * database (test containers, PGlite fixtures, seeds, headless runtime).
 */
export const installAutoNumberCounterGlobals = async (db: Kysely<unknown>): Promise<void> => {
  for (const statement of autoNumberCounterGlobalStatements) {
    await sql.raw(statement).execute(db);
  }
};
