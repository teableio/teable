import { sql, type RawBuilder } from 'kysely';

/**
 * Compact JSON.stringify output escapes embedded newlines. Bind one JSON value
 * per line so pg needn't escape every quote and backslash a second time for an
 * array literal. Fall back to an ordinary array for multiline JSON.
 */
export const postgresJsonTextArray = (values: readonly string[]): RawBuilder<string[]> =>
  values.some((value) => value.includes('\n'))
    ? sql<string[]>`${values}::text[]`
    : sql<string[]>`string_to_array(${values.join('\n')}, chr(10))`;
