// Postgres "<kind> "<name>" does not exist" messages. Error text can echo user
// data (a BYODB server controls it entirely), so the quoted name is matched with
// `"[^"]+"`: `".+"` backtracks quadratically on a message that repeats the prefix.
export const PG_MISSING_DATABASE_PATTERN = /database "[^"]+" does not exist/i;
export const PG_MISSING_RELATION_PATTERN = /relation "[^"]+" does not exist/i;
export const PG_MISSING_COLUMN_PATTERN = /column "[^"]+" does not exist/i;
export const PG_MISSING_SCHEMA_PATTERN = /schema "[^"]+" does not exist/i;
