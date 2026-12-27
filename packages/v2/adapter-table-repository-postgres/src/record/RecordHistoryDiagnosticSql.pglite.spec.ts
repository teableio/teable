import { existsSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

// The standalone community repository does not ship the EE operations scripts.
const root = new URL('../../../../../../', import.meta.url);

it.skipIf(!existsSync(new URL('enterprise/backend-ee', root)))(
  'counts recent history for one mixed-case table without returning record data',
  async () => {
    const sql = readFileSync(
      new URL('docs/operations/t16708-record-history-diagnostic.sql', root),
      'utf8'
    );
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE SCHEMA "BaseMixed";
        CREATE TABLE "BaseMixed"."Table.WithDot" (id text);
        CREATE TABLE table_meta (id text, db_table_name text, deleted_time timestamp);
        INSERT INTO table_meta VALUES ('target', 'BaseMixed.Table.WithDot', NULL);
        CREATE TABLE record_history (table_id text, record_id text, created_time timestamp);
        INSERT INTO record_history VALUES
          ('target', 'a', now() AT TIME ZONE 'UTC'),
          ('target', 'a', now() AT TIME ZONE 'UTC'),
          ('target', 'b', (now() AT TIME ZONE 'UTC') - interval '2 hours'),
          ('other', 'c', now() AT TIME ZONE 'UTC');
        SET teable.table_id = 'target';
      `);
      expect((await db.query(sql)).rows).toEqual([
        {
          report: { relationExists: true, historyRowsLastHour: 2, recordsWithHistoryLastHour: 1 },
        },
      ]);
    } finally {
      await db.close();
    }
  }
);
