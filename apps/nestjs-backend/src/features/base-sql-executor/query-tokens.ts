import { HttpErrorCode } from '@teable/core';
import { CustomHttpException } from '../../custom.exception';

export type QueryToken = {
  readonly kind: 'space' | 'word' | 'quotedName' | 'string' | 'number' | 'parameter' | 'symbol';
  /** The token in the text that runs. */
  readonly text: string;
  /** The name PostgreSQL reads from a word or a quoted name. */
  readonly name: string;
};

export const refuseQuery = (message: string): never => {
  throw new CustomHttpException(
    `An error occurred while checking table access: ${message}`,
    HttpErrorCode.VALIDATION_ERROR,
    {
      localization: {
        i18nKey: 'httpErrors.baseSqlExecutor.whiteListCheckError',
        context: { message },
      },
    }
  );
};

const ONE_SELECT = 'only one SELECT statement is allowed';

// PostgreSQL's identifier characters: any byte above ASCII counts, spaces of other scripts too.
const WORD = /[a-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*/iy;
const SPACE = /[ \t\n\r\f]+/y;
const LINE_COMMENT = /--[^\n\r]*/y;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;
const PARAMETER = /\$\d+/y;
const DOLLAR_TAG = /\$(?:[a-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/iy;
/** What may not follow a number or a parameter: PostgreSQL versions differ in how they split it. */
const JOINED = /[\w$\u0080-\uFFFF]/y;
/** Characters that begin no token, and the backquote, which quotes for some parsers. */
const INVALID = '\\`{}$';

export const isControl = (character: string) => character < ' ' || character === '\u007F';

const matchAt = (pattern: RegExp, sql: string, index: number): string | undefined => {
  pattern.lastIndex = index;
  return pattern.exec(sql)?.[0];
};

/** PostgreSQL folds the ASCII letters of an unquoted name and leaves the others as they are. */
const foldIdentifier = (word: string) => word.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const findCommentEnd = (sql: string, start: number): number => {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length) {
    if (sql.startsWith('/*', i)) {
      depth++;
      i += 2;
    } else if (sql.startsWith('*/', i)) {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else {
      i++;
    }
  }
  return refuseQuery('a comment is not closed');
};

/** Index after the closing quote of the text whose opening `quote` is at `start`. */
const findQuoteEnd = (sql: string, start: number, quote: string, escapes = false): number => {
  let i = start + 1;
  while (i < sql.length) {
    if (escapes && sql[i] === '\\') i += 2;
    else if (sql[i] !== quote) i++;
    else if (sql[i + 1] === quote) i += 2;
    else return i + 1;
  }
  return refuseQuery(quote === '"' ? 'a quoted name is not closed' : 'a string is not closed');
};

const readString = (sql: string, i: number): QueryToken | undefined => {
  const token = (end: number): QueryToken => ({
    kind: 'string',
    text: sql.slice(i, end),
    name: '',
  });
  if (sql[i] === "'") return token(findQuoteEnd(sql, i, "'"));
  // E'...' reads escapes; B'...', X'...' and N'...' do not.
  if (/[ebxn]/i.test(sql[i]) && sql[i + 1] === "'") {
    return token(findQuoteEnd(sql, i + 1, "'", /e/i.test(sql[i])));
  }
  const tag = matchAt(DOLLAR_TAG, sql, i);
  if (!tag) return undefined;
  const end = sql.indexOf(tag, i + tag.length);
  return end === -1 ? refuseQuery('a dollar-quoted string is not closed') : token(end + tag.length);
};

const readName = (sql: string, i: number): QueryToken | undefined => {
  if (sql[i] === '"') {
    const text = sql.slice(i, findQuoteEnd(sql, i, '"'));
    return { kind: 'quotedName', text, name: text.slice(1, -1).replaceAll('""', '"') };
  }
  const text = matchAt(WORD, sql, i);
  if (!text) return undefined;
  if (text.includes('$')) refuseQuery('a name with "$" has to be quoted');
  if (/^u$/i.test(text) && /^&['"]/.test(sql.slice(i + 1, i + 3))) {
    refuseQuery('Unicode escape strings and names are not supported');
  }
  return { kind: 'word', text, name: foldIdentifier(text) };
};

const readNumber = (sql: string, i: number): QueryToken | undefined => {
  const number = matchAt(NUMBER, sql, i);
  const text = number ?? matchAt(PARAMETER, sql, i);
  if (!text) return undefined;
  if (matchAt(JOINED, sql, i + text.length)) refuseQuery(`put a space after ${text}`);
  return { kind: number ? 'number' : 'parameter', text, name: '' };
};

const readToken = (sql: string, i: number): QueryToken => {
  const token = readString(sql, i) ?? readName(sql, i) ?? readNumber(sql, i);
  if (token) return token;
  if (isControl(sql[i]) || INVALID.includes(sql[i]))
    refuseQuery(`unexpected character ${JSON.stringify(sql[i])}`);
  return { kind: 'symbol', text: sql[i], name: '' };
};

/**
 * The tokens of a caller's query as PostgreSQL's lexer reads them (scan.l, with
 * standard_conforming_strings on). A comment is a space, and a semicolon may only end the query.
 * What PostgreSQL would refuse, or read differently from one version to the next, is refused.
 */
export const tokenizeQuery = (sql: string): QueryToken[] => {
  const tokens: QueryToken[] = [];
  let previous: QueryToken | undefined;
  let ended = false;
  let i = 0;
  while (i < sql.length) {
    const space = matchAt(SPACE, sql, i);
    const comment = sql.startsWith('/*', i)
      ? sql.slice(i, findCommentEnd(sql, i))
      : matchAt(LINE_COMMENT, sql, i);
    if (space || comment !== undefined) {
      tokens.push({ kind: 'space', text: space ?? ' ', name: '' });
      i += (space ?? comment ?? '').length;
      continue;
    }
    if (sql[i] === ';') {
      ended = true;
      i++;
      continue;
    }
    if (ended) refuseQuery(ONE_SELECT);
    const token = readToken(sql, i);
    // Across a line break PostgreSQL reads the second as a part of the first.
    if (token.kind === 'string' && previous?.kind === 'string') {
      refuseQuery('put an operator between two strings');
    }
    tokens.push(token);
    previous = token;
    i += token.text.length;
  }
  return tokens;
};
