import { Parser, type AST } from 'node-sql-parser';
import { allowedFunctions } from './allowed-functions';
import { isControl, refuseQuery, tokenizeQuery, type QueryToken } from './query-tokens';
import { checkTableAccess, type SqlAccessCheckResult } from './utils';

/**
 * PostgreSQL runs a caller's query, and node-sql-parser reads it for the access checks. The two
 * do not split every text into the same tokens, and what the parser takes for a string or a
 * comment is not checked. So the parser never sees the caller's text: `tokenizeQuery` splits the
 * query as PostgreSQL does, and out of these tokens come
 *
 * - `text`, which runs: the caller's tokens, with a space for each comment;
 * - the text to parse: the same tokens in the same order, none of which can be read in two ways.
 *
 * Function calls are checked on the tokens, whatever the parser makes of them.
 */
export const checkQueryAccess = (
  sql: string,
  options: Parameters<typeof checkTableAccess>[1]
): SqlAccessCheckResult & { readonly text: string } => {
  const tokens = tokenizeQuery(sql);
  assertAllowedCalls(tokens.filter(({ kind }) => kind !== 'space'));
  const access = checkTableAccess(toParserText(tokens), options);
  assertOneSelect(access.ast);
  return { ...access, text: toQueryText(tokens) };
};

/** The query without its comments and its final semicolon, as `checkQueryAccess` returns it. */
export const normalizeQuery = (sql: string): string => toQueryText(tokenizeQuery(sql));

/**
 * The parse of the text that runs, for a message that quotes the caller's spelling: the checked
 * parse has some names folded. It may misread the text, so nothing is checked on it.
 */
export const parseAsWritten = (query: SqlAccessCheckResult & { readonly text: string }) => {
  try {
    return new Parser().parse(query.text, { database: 'postgresql' }).ast;
  } catch {
    return query.ast;
  }
};

const toQueryText = (tokens: readonly QueryToken[]) => tokens.map(({ text }) => text).join('');

const isSymbol = (token: QueryToken | undefined, symbol: string) =>
  token?.kind === 'symbol' && token.text === symbol;
const isWord = (token: QueryToken | undefined, ...words: string[]) =>
  token?.kind === 'word' && words.includes(token.name);

// ── The text to parse ──

/** Marks a name written out in hex. A private-use character, so no name of the caller has it. */
const HEX_NAME = '\uE000';

/** A quoted name of plain characters is kept; any other is one the parser could end elsewhere. */
const quoteName = (name: string): string => {
  if (name.includes(HEX_NAME)) return refuseQuery('a name has an unsupported character');
  const plain = !/["'`$\\;]|--|\/\*|\*\//.test(name) && ![...name].some(isControl);
  return `"${plain ? name : HEX_NAME + Buffer.from(name).toString('hex')}"`;
};

/**
 * The parser ends some keywords before a digit or an accented letter, `or1` for one, and reads
 * `a-b` as a single name.
 */
const writeWord = ({ text, name }: QueryToken, isCall: boolean) =>
  !isCall && /^[a-z]+\d|[\u0080-\uFFFF]/i.test(text) ? quoteName(name) : text;

export const toParserText = (tokens: readonly QueryToken[]): string => {
  const written = tokens.map((token, i) => {
    if (token.kind === 'string') return "'s'";
    if (token.kind === 'quotedName') return quoteName(token.name);
    if (isSymbol(token, '-') && tokens[i - 1]?.kind === 'word') return ' -';
    if (token.kind !== 'word') return token.text;
    return writeWord(
      token,
      isSymbol(
        tokens.slice(i + 1).find(({ kind }) => kind !== 'space'),
        '('
      )
    );
  });
  return written.join('');
};

// ── Function calls ──

/** Harmless functions which the parser does not report as functions, so its check lets them by. */
const functionsWithSyntax = [
  ...['percentile_cont', 'percentile_disc', 'mode'],
  ...['json_to_record', 'json_to_recordset', 'jsonb_to_record', 'jsonb_to_recordset'],
];

/** Words of SQL that may stand before a parenthesis without calling anything. */
const syntaxBeforeParenthesis = new Set([
  ...['all', 'and', 'any', 'array', 'as', 'between', 'by', 'case', 'cube', 'distinct', 'else'],
  ...['escape', 'except', 'exists', 'filter', 'from', 'grouping', 'having', 'ilike', 'in'],
  ...['intersect', 'is', 'join', 'lateral', 'like', 'limit', 'materialized', 'not', 'offset', 'on'],
  ...['or', 'over', 'rollup', 'row', 'select', 'sets', 'some', 'then', 'to', 'union', 'using'],
  ...['values', 'when', 'where', 'within', 'group', 'zone'],
  // Types with a length or a precision.
  ...['bit', 'bpchar', 'char', 'character', 'dec', 'decimal', 'float', 'interval', 'numeric'],
  ...['time', 'timestamp', 'timestamptz', 'timetz', 'varbit', 'varchar', 'varying'],
]);

const assertAllowedCalls = (tokens: readonly QueryToken[]) => {
  const parentheses = matchParentheses(tokens);
  const cteNames = new Set<string>();
  tokens.forEach((token, i) => {
    if (token.kind !== 'word' && token.kind !== 'quotedName') return;
    if (isWord(token, 'into')) refuseQuery('SELECT INTO is not allowed');
    if (isCteName(tokens, parentheses, i)) {
      cteNames.add(token.name);
      return;
    }
    // For the parser `ONLY x` is a table named "only", which a CTE may be named too.
    if (isWord(token, 'only') && !isWord(tokens[i - 1], 'as')) refuseQuery('ONLY is not supported');
    if (!isSymbol(tokens[i + 1], '(')) return;
    if (allowedFunctions.has(token.name) || functionsWithSyntax.includes(token.name)) return;
    if (token.kind === 'word' && syntaxBeforeParenthesis.has(token.name)) return;
    if (isAliasWithColumns(tokens, parentheses, i, cteNames)) return;
    refuseQuery(`function ${token.name} is not allowed`);
  });
};

/** For each parenthesis, the index of the one it pairs with. */
const matchParentheses = (tokens: readonly QueryToken[]): ReadonlyMap<number, number> => {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach((token, i) => {
    if (isSymbol(token, '(')) open.push(i);
    if (!isSymbol(token, ')')) return;
    const start = open.pop();
    if (start === undefined) return refuseQuery('a parenthesis is not opened');
    pairs.set(start, i).set(i, start);
  });
  if (open.length) refuseQuery('a parenthesis is not closed');
  return pairs;
};

/** `name [(columns)] AS [[NOT] MATERIALIZED] (query)`. */
const isCteName = (
  tokens: readonly QueryToken[],
  parentheses: ReadonlyMap<number, number>,
  index: number
): boolean => {
  const listed = isSymbol(tokens[index + 1], '(');
  let i = listed ? (parentheses.get(index + 1) ?? index) + 1 : index + 1;
  if (!isWord(tokens[i], 'as')) return false;
  i++;
  if (isWord(tokens[i], 'not')) i++;
  if (isWord(tokens[i], 'materialized')) i++;
  if (!isSymbol(tokens[i], '(')) return false;
  // `f(...) AS (a int)` defines the columns of a function's rows. No column has a reserved word
  // for its name; VALUES is not reserved, but a list of values is no type.
  const [first, second] = [tokens[i + 1], tokens[i + 2]];
  return (
    isWord(first, 'select', 'with') ||
    isSymbol(first, '(') ||
    (isWord(first, 'values') && isSymbol(second, '('))
  );
};

/** `... AS name (columns)`, or the same without AS after what can only be a FROM item. */
const isAliasWithColumns = (
  tokens: readonly QueryToken[],
  parentheses: ReadonlyMap<number, number>,
  index: number,
  cteNames: ReadonlySet<string>
): boolean => {
  const previous = tokens[index - 1];
  if (isWord(previous, 'as') || previous?.kind === 'quotedName') return true;
  if (isSymbol(previous, ')')) {
    // An expression follows the parenthesis of DISTINCT ON (...).
    const opening = parentheses.get(index - 1) ?? 0;
    return !isWord(tokens[opening - 1], 'on');
  }
  const before = tokens[index - 2];
  return (
    previous?.kind === 'word' &&
    cteNames.has(previous.name) &&
    (isWord(before, 'from', 'join') || isSymbol(before, ','))
  );
};

const assertOneSelect = (ast: AST | AST[]) => {
  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length !== 1 || statements[0]?.type !== 'select') {
    refuseQuery('only one SELECT statement is allowed');
  }
};
