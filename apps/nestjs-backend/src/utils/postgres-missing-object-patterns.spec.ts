import { describe, expect, it } from 'vitest';
import {
  PG_MISSING_COLUMN_PATTERN,
  PG_MISSING_DATABASE_PATTERN,
  PG_MISSING_RELATION_PATTERN,
  PG_MISSING_SCHEMA_PATTERN,
} from './postgres-missing-object-patterns';

const cases = [
  [PG_MISSING_DATABASE_PATTERN, 'database "tenant_db" does not exist', 'database "'],
  [PG_MISSING_RELATION_PATTERN, 'relation "bse1.tbl1" does not exist', 'relation "'],
  [PG_MISSING_COLUMN_PATTERN, 'column "Status" does not exist', 'column "'],
  [PG_MISSING_SCHEMA_PATTERN, 'schema "bse1" does not exist', 'schema "'],
] as const;

describe('postgres missing-object patterns', () => {
  it.each(cases)('%s matches the Postgres message', (pattern, message) => {
    expect(pattern.test(`error: ${message}`)).toBe(true);
    expect(pattern.test(message.replace(' does not exist', ' already exists'))).toBe(false);
  });

  it.each(cases)('%s stays linear on a message repeating its prefix', (pattern, _, prefix) => {
    const start = performance.now();
    expect(pattern.test(prefix.repeat(20_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
