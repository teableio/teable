import { DriverClient } from '@teable/core';
import { Parser } from 'node-sql-parser';
import { describe, expect, it } from 'vitest';
import { CustomHttpException } from '../../custom.exception';
import { buildMissingColumnHint } from './column-case-folding';
import { checkQueryAccess, normalizeQuery, parseAsWritten, toParserText } from './query-text';
import { tokenizeQuery } from './query-tokens';

const table = '"bseXXX"."tblYYY"';
const check = (sql: string) =>
  checkQueryAccess(sql, { tableNames: ['bseXXX.tblYYY'], database: DriverClient.Pg });
const parserText = (sql: string) => toParserText(tokenizeQuery(sql));

describe('normalizeQuery', () => {
  it.each([
    `SELECT "a", count(*) FROM ${table} WHERE "b" = 'it''s' GROUP BY 1`,
    `SELECT '\\', 'a\\''b', E'a\\'b\\\\', $$it's$$, $q$a\\b $$ c$q$, x'1f' FROM ${table}`,
    `SELECT "a" ->> 'k', "b" #> '{x,y}', "c" @> '[1]'::jsonb, $1::int, 1.5e3, .5 FROM ${table}`,
    `SELECT '名称' AS "列" FROM ${table}`,
  ])('keeps %s', (sql) => {
    expect(normalizeQuery(sql)).toBe(sql);
  });

  it.each([
    ['a line comment', 'SELECT 1 -- note\nFROM t', 'SELECT 1  \nFROM t'],
    ['a line comment ended by a carriage return', 'SELECT 1 -- note\rFROM t', 'SELECT 1  \rFROM t'],
    ['a nested comment', "SELECT /* a /* b */ ' */ 1", 'SELECT   1'],
    ['a comment between two words', 'SELECT/**/1', 'SELECT 1'],
    ['a trailing semicolon', 'SELECT 1; -- done', 'SELECT 1  '],
  ])('takes out %s', (_label, sql, expected) => {
    expect(normalizeQuery(sql)).toBe(expected);
    expect(normalizeQuery(expected)).toBe(expected);
  });

  it.each([
    ['a second statement', 'SELECT 1; SELECT 2'],
    ['a second statement after a comment', 'SELECT 1; /* x */ COMMIT'],
    ['an open string', "SELECT 'a"],
    ['an open escape string', "SELECT E'a\\'"],
    ['an open comment', 'SELECT 1 /* a /* b */'],
    ['an open dollar quote', 'SELECT $a$ b $$'],
    ['an open name', 'SELECT "a'],
    ['two strings in a row', "SELECT 'a'\n'b'"],
    ['an escape string continued on the next line', "SELECT E'a'\n'\\', 1 -- '"],
    ['a Unicode escape string', "SELECT U&'\\0061'"],
    ['a Unicode escape name', 'SELECT U&"\\0061"'],
    ['a dollar sign in a name', 'SELECT 1 or$$, 2, 3 x$$'],
    ['a dollar sign that starts nothing', 'SELECT $a-b$ , 1 , $a-b$'],
    ['a parameter with letters after it', 'SELECT $1a'],
    ['a number with letters after it', 'SELECT 1or 2'],
    ['a backquote', 'SELECT ` , 1 , `'],
    ['a backslash outside a string', 'SELECT \\ 1'],
    ['a control character', 'SELECT 1\u0000'],
  ])('refuses %s', (_label, sql) => {
    expect(() => normalizeQuery(sql)).toThrow(CustomHttpException);
  });
});

describe('toParserText', () => {
  it('shows the parser no text of a string', () => {
    expect(parserText(`SELECT '/* \\', E'-- ', $$/* \\$$, N'x', 'it''s'`)).toBe(
      `SELECT 's', 's', 's', 's', 's'`
    );
  });

  it.each([
    ['SELECT 1 or1, limit2, md5(a1)', 'SELECT 1 "or1", "limit2", md5("a1")'],
    ['SELECT CAFÉ, a-b, a->b', 'SELECT "cafÉ", a -b, a ->b'],
    ['SELECT __fk_fldAb1 FROM t', 'SELECT __fk_fldAb1 FROM t'],
  ])('writes the names of %s so that they end where they end', (sql, expected) => {
    expect(parserText(sql)).toBe(expected);
  });

  it('writes any quoted name as one plain name, and two names apart', () => {
    const [a, b, plain] = [`"a ' /* b"`, `"a ' -- b"`, '"a - b (c)"'].map(parserText);
    expect(plain).toBe('"a - b (c)"');
    expect(a).toMatch(/^"\uE000[0-9a-f]+"$/);
    expect(a).not.toBe(b);
    expect(() => parserText('"\uE000"')).toThrow(CustomHttpException);
  });
});

describe('checkQueryAccess', () => {
  const hidden = "set_config('role', 'none', true)";
  // What PostgreSQL runs here, the parser on its own takes for a part of a string or a comment.
  it.each([
    `SELECT '\\', ${hidden} -- ' FROM ${table}`,
    `SELECT '\\', ${hidden} -- '\n FROM ${table}`,
    `SELECT 'a\\''b', ${hidden} -- '\n FROM ${table}`,
    `SELECT 1 /* /* */ ' */ , ${hidden} /* ' */ FROM ${table}`,
    `SELECT $$ ' $$, ${hidden}, $$ ' $$ FROM ${table}`,
    `SELECT '\\' FROM ${table}; COMMIT; SELECT 1 -- '\n FROM ${table}`,
    `SELECT 1 or$$, ${hidden}, 2 x$$ FROM ${table}`,
    `SELECT 1 and$t$, ${hidden}, 2 x$t$ FROM ${table}`,
    `SELECT E'/* ', ${hidden}, ' */' FROM ${table}`,
    `SELECT e'\n -- ', ${hidden}, '\n' FROM ${table}`,
    `SELECT '/* \\', ${hidden}, ' */' FROM ${table}`,
    `SELECT $$/* \\$$, ${hidden}, ' */' FROM ${table}`,
    `SELECT \` , ${hidden} , \` FROM ${table}`,
  ])('refuses %j', (sql) => {
    expect(() => check(sql)).toThrow(CustomHttpException);
  });

  it.each([
    `SELECT ${hidden} FROM ${table}`,
    `SELECT pg_catalog.${hidden} FROM ${table}`,
    `SELECT "set_config"('role', 'none', true) FROM ${table}`,
    `SELECT set_config /* x */ ('role', 'none', true) FROM ${table}`,
    `SELECT DISTINCT ON (1) ${hidden} FROM ${table}`,
    `SELECT now() AT TIME ZONE ${hidden} FROM ${table}`,
    `SELECT * FROM ${table}, dblink('x') AS (a int)`,
    `SELECT * FROM ${table}, dblink('x') AS (values int)`,
    `WITH zone AS (SELECT 1) SELECT now() AT TIME ZONE ${hidden} FROM ${table}`,
    `SELECT 1 OPERATOR(pg_catalog.+) ${hidden} FROM ${table}`,
  ])('refuses the function of %s on its own reading', (sql) => {
    expect(() => check(sql)).toThrow(/function \S+ is not allowed/);
  });

  it.each(['COMMIT', 'SET statement_timeout = 0', 'SHOW role', 'EXECUTE x', 'BEGIN'])(
    'refuses the statement %s',
    (sql) => {
      expect(() => check(sql)).toThrow('only one SELECT statement is allowed');
    }
  );

  it.each([
    `SELECT 1 INTO x FROM ${table}`,
    'WITH "only" AS (SELECT 1) SELECT * FROM ONLY pg_class',
  ])('refuses %s', (sql) => {
    expect(() => check(sql)).toThrow(/not (allowed|supported)/);
  });

  it.each([
    `SELECT 'abc\\' AS d, $$abc\\$$ AS e, 'C:\\' || 'dir' AS f, E'x\\ty' AS g FROM ${table}`,
    `SELECT split_part("p", '\\', 1), '%' || $1 || '%' FROM ${table} WHERE "p" LIKE '%\\%'`,
    `SELECT "Name", sum1, date1, "Qty"-1, qty-1 AS only FROM (SELECT "Name", 1 AS sum1, 2 AS date1, 3 AS "Qty", 4 AS qty FROM ${table}) t1`,
    `SELECT "it's ""5"" /* a */ $" FROM ${table}`,
    `WITH t1(a, b) AS (SELECT 1, 2), t2 AS (SELECT 3) SELECT * FROM t1 x(c, d) JOIN t2 ON true`,
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY "a"), mode() WITHIN GROUP (ORDER BY "b") FROM ${table}`,
    `SELECT * FROM (VALUES (1, 'a')) v(id, name), ${table} "t" LEFT JOIN LATERAL (SELECT 1) l(x) ON true`,
    `SELECT count(*) FILTER (WHERE "a" IN (1, 2)), sum("b") OVER (PARTITION BY "c" ORDER BY ("d")) FROM ${table}`,
    `SELECT CAST("a" AS numeric(10, 2)), "a"::varchar(3), "b"::int4, extract(year FROM "c") FROM ${table}`,
    `SELECT CASE WHEN ("a" > 1) THEN ("b") ELSE (3) END FROM ${table} GROUP BY ("a"), "b" HAVING (count(*) > 1)`,
    `SELECT * FROM ${table} WHERE ("a", "b") IN ((1, 2)) AND ("c") ORDER BY 1 LIMIT 10 OFFSET 5`,
    `SELECT * FROM jsonb_to_recordset('[]'::jsonb) AS x`,
    `SELECT имя FROM (SELECT 1 AS имя FROM ${table}) q`,
  ])('allows %s', (sql) => {
    expect(check(sql).text).toBe(sql);
  });

  it('leaves no pair of symbols that hides a call', () => {
    const symbols = [...`!#$%&*+-/:<=>?@\\^\`|~"'`];
    const passed: string[] = [];
    for (const a of symbols) {
      for (const b of ['', ...symbols]) {
        for (const sql of [
          `SELECT ${a}${b} pg_sleep(1) FROM ${table}`,
          `SELECT 1 ${a}${b}, pg_sleep(1) ${a}${b}\n FROM ${table}`,
          `SELECT 1 x${a}${b}, pg_sleep(1), 2 x${a}${b} FROM ${table}`,
          `SELECT E${a}${b}, pg_sleep(1), ${a}${b} FROM ${table}`,
        ]) {
          try {
            const { text } = check(sql);
            if (/pg_sleep(?=\(1\)[^'"]*$)/.test(text)) passed.push(text);
          } catch {
            // Refused: nothing runs.
          }
        }
      }
    }
    expect(passed.filter((text) => !/["'][^"']*pg_sleep/.test(text))).toEqual([]);
  }, 20_000);

  it('keeps the spelling of a name for the hint about its case', () => {
    const query = check(`SELECT Field2 FROM ${table}`);
    expect(
      buildMissingColumnHint('column "field2" does not exist', parseAsWritten(query))
    ).toContain('"Field2"');
  });

  it('gives the parser as many statements as PostgreSQL reads', () => {
    const { ast } = new Parser().parse(parserText(`SELECT 'a;b' FROM ${table};`), {
      database: 'postgresql',
    });
    expect([ast].flat()).toHaveLength(1);
  });
});
