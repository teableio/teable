import { sql, type Kysely } from 'kysely';

import { regexpValidationDefinition, regexpValidationSql } from './regexpValidationSql';

export const installRegexpValidation = async <DB>(
  db: Kysely<DB>,
  schema = 'public'
): Promise<void> => {
  if (schema === 'public') {
    await sql.raw(regexpValidationSql).execute(db);
    return;
  }

  // Serialize the existence checks and DDL across simultaneous first starts.
  await db.transaction().execute(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`teable_valid_regex:${schema}`}, 0))`.execute(
      tx
    );
    const { rows } = await sql<{ installed: boolean; schema_exists: boolean }>`
      SELECT to_regprocedure(format('%I.teable_valid_regex(text)', ${schema}::text)) IS NOT NULL AS installed,
        EXISTS (SELECT FROM pg_namespace WHERE nspname = ${schema}) AS schema_exists
    `.execute(tx);
    if (rows[0].installed) return;
    if (!rows[0].schema_exists) await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(tx);
    await sql`CREATE FUNCTION ${sql.id(schema, 'teable_valid_regex')}${sql.raw(regexpValidationDefinition)}`.execute(
      tx
    );
  });
};
