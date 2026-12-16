import { isDeepStrictEqual } from 'node:util';
import { DbFieldType, FieldType } from '@teable/core';
import type { IBaseJson, IFieldJson } from '@teable/openapi';
import { sql, type Kysely } from 'kysely';

export function getLegacyFormulaTables(structure: IBaseJson) {
  const tables = new Map<string, IBaseJson['tables'][number]>();
  if (structure.hasFieldProvenance === true) return tables;
  for (const table of structure.tables ?? []) {
    if (table.fields?.some((field) => field.type === FieldType.Formula && !field.isLookup)) {
      tables.set(`tables/${table.id}.csv`, table);
    }
  }
  return tables;
}

// Both exporters serialize Date to ISO, objects to JSON, and NULL/empty text to an empty cell.
function sameCell(saved: string, actual: unknown, type: string): boolean {
  if (actual == null || actual === '') return saved === '';
  switch (type.toUpperCase()) {
    case DbFieldType.Json:
      try {
        return isDeepStrictEqual(JSON.parse(saved), actual);
      } catch {
        return false;
      }
    case DbFieldType.DateTime:
      return actual instanceof Date && saved === actual.toISOString();
    case DbFieldType.Real:
    case DbFieldType.Integer:
      return saved.trim() !== '' && Number(saved) === Number(actual);
    case DbFieldType.Boolean:
      return actual === true ? /^(?:true|1)$/i.test(saved) : /^(?:false|0)?$/i.test(saved);
    default:
      return saved === String(actual);
  }
}

// PostgreSQL NOW() uses transaction start; the field metadata can be persisted slightly later.
const FIELD_CREATION_CLOCK_SKEW_MS = 1_000;

// A bare clock has no data-dependent branch or operand. Both instants must be possible
// outputs of that clock. A mixed expression needs more evidence than an old archive has.
function changedOnlyWithClock(field: IFieldJson, saved: string, actual: unknown): boolean {
  if (!(actual instanceof Date)) return false;
  const options = field.options as { expression?: string; timeZone?: string };
  // Match the formula lexer's greedy block comment and line comment tokens.
  const expression = (options?.expression ?? '')
    .replace(/\/\*[\s\S]*\*\/|\/\/[^\r\n]*/g, ' ')
    .trim();
  const call = /^((?:\(\s*)*)(NOW|TODAY)\s*\(\s*\)((?:\s*\))*)$/i.exec(expression);
  if (!call || call[1].replace(/\s/g, '').length !== call[3].replace(/\s/g, '').length)
    return false;
  const old = new Date(saved);
  const created = new Date(field.createdTime);
  if (
    !Number.isFinite(created.getTime()) ||
    !Number.isFinite(old.getTime()) ||
    old > actual ||
    old.toISOString() !== saved
  )
    return false;
  if (call[2].toUpperCase() === 'NOW')
    return old.getTime() >= created.getTime() - FIELD_CREATION_CLOCK_SKEW_MS;
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: options.timeZone || 'UTC',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const localDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: options.timeZone || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return (
    localDay.format(old) >= localDay.format(created) &&
    [old, actual].every(
      (date) => date.getUTCMilliseconds() === 0 && localTime.format(date) === '00:00:00'
    )
  );
}

type DestinationColumn = { id: string; dbFieldName: string; dbFieldType: string; type: string };

export async function checkLegacyFormulaCsv(
  table: IBaseJson['tables'][number],
  rows: AsyncIterable<Record<string, string>>,
  db: Kysely<unknown>,
  dbTableName: string,
  columns: ReadonlyMap<string, DestinationColumn>,
  conflicts: Set<string>
) {
  // Known disconnected lookups and dependent formulas intentionally restore as text.
  const formulas = table.fields.flatMap((field) => {
    const column = columns.get(field.id);
    return field.type === FieldType.Formula && !field.isLookup && column?.type === 'formula'
      ? [{ field, column }]
      : [];
  });
  const pending = new Set(formulas);
  const batch: Record<string, string>[] = [];
  const compare = async () => {
    const ids = batch.map((row) => row.__id);
    const result = await sql<Record<string, unknown>>`
      select "__id", ${sql.join([...pending].map(({ column }) => sql.id(column.dbFieldName)))}
      from ${sql.table(dbTableName)} where "__id" = any(${ids}::text[])
    `.execute(db);
    const actualById = new Map(result.rows.map((row) => [row.__id, row]));
    for (const row of batch) {
      const restored = actualById.get(row.__id);
      // Plan-limited imports keep only the admitted rows.
      if (!restored) continue;
      for (const item of pending) {
        const { field, column } = item;
        if (!Object.hasOwn(row, field.dbFieldName)) continue;
        const saved = row[field.dbFieldName];
        const actual = restored[column.dbFieldName];
        if (
          !sameCell(saved, actual, column.dbFieldType) &&
          !changedOnlyWithClock(field, saved, actual)
        ) {
          conflicts.add(`${table.name}.${field.name}`);
          pending.delete(item);
        }
      }
    }
    batch.length = 0;
  };
  for await (const row of rows) {
    if (!pending.size) continue;
    if (!row.__id && [...pending].some(({ field }) => Object.hasOwn(row, field.dbFieldName))) {
      throw new Error(
        `Cannot verify archived formula results without a record ID in ${table.name}`
      );
    }
    batch.push(row);
    if (batch.length === 100) await compare();
  }
  if (batch.length && pending.size) await compare();
}
