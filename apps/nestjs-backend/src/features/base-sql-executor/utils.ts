import { DriverClient, HttpErrorCode } from '@teable/core';
import type { AST } from 'node-sql-parser';
import { Parser } from 'node-sql-parser';
import { CustomHttpException } from '../../custom.exception';
import { allowedFunctions } from './allowed-functions';
export type SqlAccessCheckResult = {
  readonly ast: AST | AST[];
  readonly tableNames: ReadonlyArray<string>;
};

const whiteListCheckErrorKey = 'httpErrors.baseSqlExecutor.whiteListCheckError';

export const validateRoleOperations = (sql: string) => {
  const removeQuotedContent = (sql: string) => {
    return sql.replace(/'[^']*'|"[^"]*"/g, ' ');
  };

  const normalizedSql = sql.toLowerCase().replace(/\s+/g, ' ');
  const sqlWithoutQuotes = removeQuotedContent(normalizedSql);

  const roleOperationPatterns = [
    /set\s+(?:local\s+|session\s+)?role/,
    /reset\s+role/,
    /set\s+session/,
  ];

  for (const pattern of roleOperationPatterns) {
    if (pattern.test(sqlWithoutQuotes)) {
      throw new CustomHttpException(
        `not allowed to execute sql with keyword ${pattern.source}`,
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.baseSqlExecutor.notAllowedToExecuteSqlWithKeyword',
            context: {
              keyword: pattern.source,
            },
          },
        }
      );
    }
  }
};

const databaseTypeMap = {
  [DriverClient.Pg]: 'postgresql',
};

const getFunctionName = (node: unknown): string | null => {
  const functionNode = node as {
    type?: unknown;
    name?: { name?: Array<{ value?: unknown }> };
  };
  if (functionNode.type !== 'function') {
    return null;
  }

  const nameParts = functionNode.name?.name;
  const lastNamePart = nameParts?.[nameParts.length - 1]?.value;
  return typeof lastNamePart === 'string' ? lastNamePart.toLowerCase() : null;
};

const findUnallowedFunctionInArray = (values: unknown[]): string | null => {
  for (const value of values) {
    const unallowed = findUnallowedFunction(value);
    if (unallowed) {
      return unallowed;
    }
  }

  return null;
};

const findUnallowedFunctionInValue = (value: unknown): string | null => {
  if (Array.isArray(value)) {
    return findUnallowedFunctionInArray(value);
  }

  return findUnallowedFunction(value);
};

function findUnallowedFunction(node: unknown): string | null {
  if (!node || typeof node !== 'object') {
    return null;
  }

  const functionName = getFunctionName(node);
  if (functionName && !allowedFunctions.has(functionName)) {
    return functionName;
  }

  for (const value of Object.values(node)) {
    const unallowed = findUnallowedFunctionInValue(value);
    if (unallowed) {
      return unallowed;
    }
  }

  return null;
}

const validateFunctionCalls = (ast: AST | AST[]) => {
  const unallowed = findUnallowedFunction(ast);
  if (!unallowed) {
    return;
  }

  throw new CustomHttpException(
    `not allowed to execute sql with function ${unallowed}`,
    HttpErrorCode.VALIDATION_ERROR,
    {
      localization: {
        i18nKey: whiteListCheckErrorKey,
        context: {
          function: unallowed,
        },
      },
    }
  );
};

type TableRef = { readonly db: string | null; readonly table: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object';

const tableRefKey = ({ db, table }: TableRef) => JSON.stringify([db, table]);

// The name PostgreSQL gives a CTE: an unquoted name is folded to lower case.
// PostgreSQL folds the ASCII letters of an unquoted name and leaves the others as they are.
const foldIdentifier = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const cteName = (withItem: unknown): string | null => {
  if (!isRecord(withItem) || !isRecord(withItem.name)) return null;
  const { type, value } = withItem.name;
  if (typeof value !== 'string') return null;
  return type === 'double_quote_string' ? value : foldIdentifier(value);
};

const IDENT_START = /[a-z_\u0080-\uFFFF]/i;
const IDENT_PART = /[\w$\u0080-\uFFFF]/;
const DOLLAR_TAG = /^\$(?:[a-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/i;

// Index after a string literal whose opening quote is at `start - 1`. Only an
// E'' string treats a backslash as an escape (standard_conforming_strings).
const skipStringLiteral = (sql: string, start: number, backslashEscapes: boolean) => {
  let i = start;
  while (i < sql.length) {
    if (backslashEscapes && sql[i] === '\\') {
      i += 2;
    } else if (sql[i] === "'" && sql[i + 1] === "'") {
      i += 2;
    } else if (sql[i] === "'") {
      return i + 1;
    } else {
      i++;
    }
  }
  return i;
};

// The value of a quoted identifier whose opening quote is at `start - 1`, and the index after it.
const readQuotedIdentifier = (sql: string, start: number): [string, number] => {
  let value = '';
  let i = start;
  while (i < sql.length) {
    if (sql[i] === '"' && sql[i + 1] === '"') {
      value += '"';
      i += 2;
    } else if (sql[i] === '"') {
      return [value, i + 1];
    } else {
      value += sql[i];
      i++;
    }
  }
  return [value, i];
};

// Index after a word starting at `start` that opens a string literal, or null.
const skipPrefixedString = (sql: string, start: number, word: string): number | null => {
  const end = start + word.length;
  if (sql[end] !== "'") return null;
  if (/^e$/i.test(word)) return skipStringLiteral(sql, end + 1, true);
  if (/^[bxn]$/i.test(word)) return skipStringLiteral(sql, end + 1, false);
  return null;
};

type Word = { readonly value: string; readonly quoted: boolean };
type IdentifierTokens = {
  readonly quoted: Set<string>;
  readonly bare: Set<string>;
  /** Identifiers and dots in order; null for any other token, which ends a dotted name. */
  readonly sequence: Array<Word | '.' | null>;
};

// A line comment ends at a carriage return as well as a newline, and block comments nest,
// both as in PostgreSQL's lexer.
const skipComment = (sql: string, i: number): number | null => {
  if (sql.startsWith('--', i)) {
    let end = i + 2;
    while (end < sql.length && sql[end] !== '\n' && sql[end] !== '\r') end++;
    return Math.min(end + 1, sql.length);
  }
  if (sql.startsWith('/*', i)) {
    let depth = 1;
    let end = i + 2;
    while (end < sql.length && depth > 0) {
      if (sql.startsWith('/*', end)) {
        depth++;
        end += 2;
      } else if (sql.startsWith('*/', end)) {
        depth--;
        end += 2;
      } else {
        end++;
      }
    }
    return end;
  }
  return null;
};

const skipDollarQuoted = (sql: string, i: number): number | null => {
  const tag = DOLLAR_TAG.exec(sql.slice(i))?.[0];
  if (!tag) return null;
  const end = sql.indexOf(tag, i + tag.length);
  return end === -1 ? sql.length : end + tag.length;
};

/**
 * The identifiers of a statement as PostgreSQL's lexer reads them: a quoted one
 * by its value, a bare one as written. Literals, comments and dollar-quoted
 * bodies are skipped. Where this reading may part from PostgreSQL's, it finds a
 * bare word too many rather than one too few, which only makes a check stricter.
 */
const lexIdentifiers = (sql: string): IdentifierTokens => {
  const tokens: IdentifierTokens = { quoted: new Set(), bare: new Set(), sequence: [] };
  let i = 0;
  while (i < sql.length) i = readToken(sql, i, tokens);
  return tokens;
};

// Reads the token at `i`, records it if it is an identifier, and returns the index after it.
function readToken(sql: string, i: number, tokens: IdentifierTokens): number {
  const ch = sql[i];
  const comment = skipComment(sql, i);
  if (comment !== null) return comment;
  const literal =
    (ch === "'" ? skipStringLiteral(sql, i + 1, false) : null) ??
    (ch === '$' ? skipDollarQuoted(sql, i) : null);
  if (literal !== null) {
    tokens.sequence.push(null);
    return literal;
  }
  if (ch === '"') {
    const [value, end] = readQuotedIdentifier(sql, i + 1);
    tokens.quoted.add(value);
    tokens.sequence.push({ value, quoted: true });
    return end;
  }
  if (!IDENT_START.test(ch)) {
    if (!/\s/.test(ch)) tokens.sequence.push(ch === '.' ? '.' : null);
    return i + 1;
  }
  let end = i + 1;
  while (end < sql.length && IDENT_PART.test(sql[end])) end++;
  const word = sql.slice(i, end);
  const afterString = skipPrefixedString(sql, i, word);
  if (afterString !== null) {
    tokens.sequence.push(null);
    return afterString;
  }
  tokens.bare.add(word);
  tokens.sequence.push({ value: word, quoted: false });
  return end;
}

// The names PostgreSQL may give a bare table reference the parser reports as
// `table`: as written when it was quoted, folded to lower case when it was not.
// The parser does not say which, so the statement's own tokens decide; when
// they cannot, both are possible.
const possibleNames = (table: string, tokens: IdentifierTokens): string[] => {
  const quoted = tokens.quoted.has(table);
  const bare = tokens.bare.has(table);
  if (quoted && !bare) return [table];
  if (bare && !quoted) return [foldIdentifier(table)];
  return [table, foldIdentifier(table)];
};

const isWord = (token: Word | '.' | null | undefined): token is Word =>
  typeof token === 'object' && token !== null;

// Every two-part dotted name the statement writes, `schema.table`, each part with its quoting.
const qualifiedPairs = ({ sequence }: IdentifierTokens): Array<readonly [Word, Word]> => {
  const pairs: Array<readonly [Word, Word]> = [];
  sequence.forEach((first, i) => {
    const second = sequence[i + 2];
    const twoParts = sequence[i + 1] === '.' && sequence[i - 1] !== '.' && sequence[i + 3] !== '.';
    if (twoParts && isWord(first) && isWord(second)) pairs.push([first, second]);
  });
  return pairs;
};

// The names PostgreSQL may give a schema-qualified reference: each part as written
// when quoted, folded to lower case when not, read from where the statement writes
// that pair. When the tokens show no such pair, every reading is possible.
const possibleQualifiedNames = (ref: TableRef & { db: string }, tokens: IdentifierTokens) => {
  const read = ({ value, quoted }: Word) => (quoted ? value : foldIdentifier(value));
  const written = qualifiedPairs(tokens).filter(
    ([db, table]) => db.value === ref.db && table.value === ref.table
  );
  if (written.length) return written.map(([db, table]) => ({ db: read(db), table: read(table) }));
  return [ref.db, foldIdentifier(ref.db)].flatMap((db) =>
    [ref.table, foldIdentifier(ref.table)].map((table) => ({ db, table }))
  );
};

const fromItemRef = (item: unknown): TableRef | null => {
  if (!isRecord(item) || typeof item.table !== 'string') return null;
  const db = typeof item.db === 'string' ? item.db : null;
  // A three-part name keeps its middle part in `schema`; no allowed table has one.
  const schema = typeof item.schema === 'string' ? item.schema : null;
  return { db: schema ? `${db}.${schema}` : db, table: item.table };
};

type VisitTableRef = (ref: TableRef, scope: ReadonlySet<string>) => void;

const visitFromClause = (from: unknown, scope: ReadonlySet<string>, visit: VisitTableRef) => {
  if (!Array.isArray(from)) return;
  for (const ref of from.map(fromItemRef)) {
    if (ref) visit(ref, scope);
  }
};

// Visits the CTEs of a WITH and returns the names its statement can read.
const visitWithClause = (
  withItems: readonly unknown[],
  scope: ReadonlySet<string>,
  visit: VisitTableRef
): ReadonlySet<string> => {
  const names = withItems.map(cteName);
  const all = new Set([...scope, ...names.filter((name): name is string => name !== null)]);
  const recursive = withItems.some((item) => isRecord(item) && item.recursive === true);
  let preceding: ReadonlySet<string> = scope;
  withItems.forEach((item, index) => {
    visitTableRefs(isRecord(item) ? item.stmt : undefined, recursive ? all : preceding, visit);
    const name = names[index];
    if (name !== null) preceding = new Set([...preceding, name]);
  });
  return all;
};

/**
 * Calls `visit` for every table a FROM clause references, with the CTE names in
 * scope there. A CTE is visible to the statement that declares it and to later
 * CTEs of the same WITH; under WITH RECURSIVE, to every CTE of that WITH. A CTE
 * declared inside another one is not visible outside it, nor is one declared in a
 * parenthesized operand of UNION, INTERSECT or EXCEPT to what follows the parenthesis.
 */
function visitTableRefs(node: unknown, scope: ReadonlySet<string>, visit: VisitTableRef): void {
  if (Array.isArray(node)) {
    node.forEach((item) => visitTableRefs(item, scope, visit));
    return;
  }
  if (!isRecord(node)) return;

  const inner =
    Array.isArray(node.with) && node.with.length ? visitWithClause(node.with, scope, visit) : scope;
  visitFromClause(node.from, inner, visit);
  // `FROM (a JOIN b)`: the parser keeps the tables in parentheses apart, and leaves them out of
  // its table list as well.
  if (node.type === 'tables') visitFromClause(node.expr, inner, visit);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'with') continue;
    // What follows the closing parenthesis of `(WITH ... SELECT ...)` is hung on this node too, under
    // a key that starts with an underscore: `_next`, `_orderby`, `_limit`.
    const outside = node.parentheses_symbol === true && key.startsWith('_');
    visitTableRefs(value, outside ? scope : inner, visit);
  }
}

const throwTableAccessError = (message: string): never => {
  throw new CustomHttpException(
    `An error occurred while checking table access: ${message}`,
    HttpErrorCode.VALIDATION_ERROR,
    {
      localization: {
        i18nKey: whiteListCheckErrorKey,
        context: {
          message,
        },
      },
    }
  );
};

const parseTableListEntry = (entry: string): { action: string; ref: TableRef } => {
  const [action = '', db = 'null', ...rest] = entry.split('::');
  return { action, ref: { db: db === 'null' ? null : db, table: rest.join('::') } };
};

export const checkTableAccess = (
  sql: string,
  {
    tableNames,
    database,
    collectDetails = false,
  }: {
    tableNames: string[];
    database: DriverClient;
    collectDetails?: boolean;
  }
): SqlAccessCheckResult => {
  const parser = new Parser();
  const opt = {
    database: databaseTypeMap[database],
  };
  const { ast } = (() => {
    try {
      return parser.parse(sql, opt);
    } catch {
      throw new CustomHttpException(
        'SQL syntax error, please check your query',
        HttpErrorCode.VALIDATION_ERROR,
        {
          localization: {
            i18nKey: 'httpErrors.baseSqlExecutor.sqlSyntaxError',
          },
        }
      );
    }
  })();
  validateFunctionCalls(ast);

  // Without a table of its own the caller may read nothing, whatever its CTEs are named.
  if (!tableNames.length) {
    throwTableAccessError('no accessible tables');
  }

  const allowedTables = new Set<string>();
  const allowedBareNames = new Set<string>();
  for (const name of tableNames) {
    const [schema, table] = name.includes('.') ? name.split('.') : [null, name];
    allowedTables.add(tableRefKey({ db: schema, table }));
    if (schema === null) allowedBareNames.add(table);
  }

  // A bare reference must reach a CTE in scope or an allowed table whichever way
  // PostgreSQL reads it, so it cannot fall through to another table of that name.
  const tokens = lexIdentifiers(sql);
  const checkedRefs = new Set<string>();
  const invalidTableNames = new Set<string>();
  visitTableRefs(ast, new Set(), (ref, scope) => {
    checkedRefs.add(tableRefKey(ref));
    // Unquoted parts are folded to lower case; every reading must be allowed.
    const allowed =
      ref.db === null
        ? possibleNames(ref.table, tokens).every(
            (name) => scope.has(name) || allowedBareNames.has(name)
          )
        : possibleQualifiedNames({ db: ref.db, table: ref.table }, tokens).every((name) =>
            allowedTables.has(tableRefKey(name))
          );
    if (!allowed) invalidTableNames.add(ref.table);
  });

  // Every table the statement touches must be read in a FROM clause checked above.
  const tableList = parser.tableList(sql, opt);
  for (const entry of tableList) {
    const { action, ref } = parseTableListEntry(entry);
    if (action !== 'select' || !checkedRefs.has(tableRefKey(ref))) {
      invalidTableNames.add(ref.table);
    }
  }

  if (invalidTableNames.size) {
    const names = [...invalidTableNames];
    throwTableAccessError(
      `Table ${names.map((n) => `'${n}'`).join(', ')} not found. ` +
        `dbTableName from table get is already \`schema.table\` (e.g. \`bseXXX.tblYYY\`); ` +
        `use it in SQL as \`FROM "bseXXX"."tblYYY"\`.`
    );
  }

  return { ast, tableNames: collectDetails ? tableList : [] };
};

export const getTableNames = (sql: string) => {
  const parser = new Parser();
  const opt = {
    database: databaseTypeMap[DriverClient.Pg],
  };
  return parser.tableList(sql, opt);
};
