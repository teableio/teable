/* eslint-disable sonarjs/no-duplicate-string */
import { DriverClient } from '@teable/core';
import { CustomHttpException } from '../../custom.exception';
import { validateRoleOperations, checkTableAccess } from './utils';

describe('base sql executor utils', () => {
  describe('validateRoleOperations', () => {
    it('should throw an error if the sql contains set role', () => {
      expect(() => validateRoleOperations('set role xxx')).toThrow();
    });

    it('should throw an error if the sql contains set role with semicolon', () => {
      expect(() => validateRoleOperations('set role xxx;')).toThrow();
    });

    it('should throw an error if the sql contains set local role', () => {
      expect(() => validateRoleOperations('set local role xxx')).toThrow();
    });

    it('should throw an error if the sql contains set session role', () => {
      expect(() => validateRoleOperations('set session role xxx')).toThrow();
    });

    it('should throw an error if the sql contains set role with line break', () => {
      expect(() =>
        validateRoleOperations(`set 
        role xxx`)
      ).toThrow();
    });

    it('should throw an error if the sql contains set role with line break', () => {
      expect(() =>
        validateRoleOperations(`set 
        
          \t role xxx`)
      ).toThrow();
    });

    it('should throw an error if the sql contains reset role', () => {
      expect(() => validateRoleOperations('reset role')).toThrow();
    });

    it('should throw an error if the sql contains set session', () => {
      expect(() => validateRoleOperations('set session')).toThrow();
    });

    it('should not throw an error if the sql does not contain set role', () => {
      expect(() => validateRoleOperations('select * from users')).not.toThrow();
    });

    it('should not throw an error if the sql contains set role in the beginning and end with whitespace', () => {
      expect(() =>
        validateRoleOperations("select * from users where name = 'set role'")
      ).not.toThrow();
    });
  });

  describe('checkTableAccess', () => {
    it('check table access', () => {
      const sql = 'with a as (select * from b) select * from a where name = (select * from c)';
      checkTableAccess(sql, {
        tableNames: ['b', 'c'],
        database: DriverClient.Pg,
      });
      checkTableAccess(sql, {
        tableNames: ['a', 'b', 'c'],
        database: DriverClient.Pg,
      });
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['a', 'c'],
          database: DriverClient.Pg,
        })
      ).toThrow();
    });

    it('check table access with pg schema', () => {
      const sql = 'select * from "bsexxXxxxxx"."shop_order"';
      checkTableAccess(sql, {
        tableNames: ['bsexxXxxxxx.shop_order'],
        database: DriverClient.Pg,
      });
    });

    it('deep with', () => {
      const sql = 'with a as (with b as (select * from c) select * from b) select * from a';
      checkTableAccess(sql, {
        tableNames: ['c'],
        database: DriverClient.Pg,
      });
    });

    describe('names a query may read', () => {
      const tableNames = ['bseXXX.tblYYY'];
      const check =
        (sql: string, names: string[] = tableNames) =>
        () =>
          checkTableAccess(sql, { tableNames: names, database: DriverClient.Pg });

      it.each([
        ['a CTE name with regex syntax', 'WITH "x|" AS (SELECT 1) SELECT * FROM pg_class'],
        ['a CTE name matching anything', 'WITH ".*" AS (SELECT 1) SELECT * FROM pg_class'],
        [
          'a CTE declared inside another CTE',
          'WITH a AS (WITH pg_class AS (SELECT 1) SELECT 1) SELECT * FROM pg_class',
        ],
        [
          'a later sibling CTE',
          'WITH a AS (SELECT * FROM pg_class), pg_class AS (SELECT 1) SELECT * FROM a',
        ],
        ['a quoted CTE read without quotes', 'WITH "Users" AS (SELECT 1) SELECT * FROM users'],
        ['a CTE whose case may not match', 'WITH users AS (SELECT 1) SELECT * FROM "Users"'],
        [
          'a quoted CTE read with the same case unquoted',
          'WITH "Users" AS (SELECT 1) SELECT * FROM Users',
        ],
        [
          'a bare name next to its quoted form in a literal',
          `WITH "Users" AS (SELECT 1) SELECT * FROM Users WHERE '"Users"' = 'x'`,
        ],
        [
          'a bare name next to its quoted form in a comment',
          'WITH "Users" AS (SELECT 1) SELECT * FROM /* "Users" */ Users',
        ],
        [
          'a table of another base in a union',
          'SELECT * FROM "bseXXX"."tblYYY" UNION SELECT * FROM "bseZZZ"."tblYYY"',
        ],
        ['a write', 'INSERT INTO "bseXXX"."tblYYY" SELECT 1'],
        [
          'a name after a line comment that a carriage return ends',
          'WITH "Pg_class" AS (SELECT 1) -- \r SELECT relname::text FROM Pg_class',
        ],
        [
          'a quoted name after a line comment that a carriage return ends',
          'WITH users AS (SELECT 1) SELECT 1 AS Users -- \r UNION SELECT id FROM "Users"',
        ],
        [
          'a name after a nested block comment and a quote',
          `WITH "Pg_class" AS (SELECT 1) SELECT relname::text FROM /* /* */ ' */ Pg_class /* ' */`,
        ],
        [
          'a name after a nested block comment and a dollar quote',
          'WITH "Pg_class" AS (SELECT 1) SELECT relname::text FROM /* /* */ $x$ */ Pg_class /* $x$ */',
        ],
        [
          'a CTE of a parenthesized union operand in the next operand',
          '(WITH pg_class AS (SELECT 1 AS relname) SELECT relname FROM pg_class) UNION SELECT relname::text FROM pg_class',
        ],
        [
          'a CTE of a parenthesized intersect operand in the next operand',
          '(WITH pg_class AS (SELECT 1 AS relname) SELECT relname FROM pg_class) INTERSECT SELECT relname::text FROM pg_class',
        ],
        [
          'a CTE of a parenthesized except operand in the next operand',
          '(WITH pg_class AS (SELECT 1 AS relname) SELECT relname FROM pg_class) EXCEPT SELECT relname::text FROM pg_class',
        ],
        [
          'a CTE of a parenthesized middle operand in the last one',
          'SELECT 1 UNION (WITH pg_class AS (SELECT 1) SELECT 1 FROM pg_class) UNION SELECT 1 FROM pg_class',
        ],
        [
          'a CTE of a parenthesized operand inside a subquery',
          'SELECT * FROM ((WITH pg_class AS (SELECT 1) SELECT 1 FROM pg_class) UNION SELECT 1 FROM pg_class) s',
        ],
        [
          'a CTE of a parenthesized operand inside a CTE',
          'WITH a AS ((WITH pg_class AS (SELECT 1) SELECT 1 FROM pg_class) UNION SELECT 1 FROM pg_class) SELECT * FROM a',
        ],
        ['an unquoted schema-qualified name PostgreSQL folds', 'SELECT * FROM bseXXX.tblYYY'],
        ['a schema-qualified name with one part unquoted', 'SELECT * FROM "bseXXX".tblYYY'],
        [
          'an unquoted schema-qualified name next to its quoted form',
          'SELECT * FROM "bseXXX"."tblYYY" UNION SELECT * FROM bseXXX.tblYYY',
        ],
      ])('refuses %s', (_label, sql) => {
        expect(check(sql)).toThrow(CustomHttpException);
      });

      // Every place a query can name a table in, with one the caller may not read.
      it.each([
        'SELECT * FROM (pg_class)',
        'SELECT * FROM ((pg_class)) x',
        'SELECT * FROM ({t} CROSS JOIN pg_class)',
        'SELECT * FROM (({t} CROSS JOIN pg_class) JOIN {t} u ON true)',
        'SELECT * FROM {t}, (pg_class)',
        'SELECT * FROM {t} LEFT JOIN (pg_class CROSS JOIN {t} u) ON true',
        'SELECT * FROM {t} JOIN pg_class ON true',
        'SELECT * FROM {t} NATURAL JOIN pg_class',
        'SELECT * FROM {t}, LATERAL (SELECT * FROM (pg_class)) s',
        'SELECT (SELECT 1 FROM (pg_class)) FROM {t}',
        'SELECT * FROM {t} WHERE x IN (SELECT 1 FROM (pg_class))',
        'SELECT * FROM {t} ORDER BY (SELECT 1 FROM (pg_class))',
        'SELECT * FROM {t} LIMIT (SELECT 1 FROM (pg_class))',
        'SELECT x FROM {t} GROUP BY x HAVING (SELECT true FROM (pg_class))',
        'SELECT sum(x) OVER (ORDER BY (SELECT 1 FROM (pg_class))) FROM {t}',
        'SELECT * FROM {t} UNION SELECT * FROM (pg_class)',
        'WITH a AS (SELECT * FROM (pg_class)) SELECT * FROM a',
      ])('refuses the table in %s', (sql) => {
        expect(check(sql.replaceAll('{t}', '"bseXXX"."tblYYY"'))).toThrow(/pg_class/);
      });

      // What follows `(WITH pg_class AS ... SELECT ...)` is outside the WITH.
      const operand = '(WITH pg_class AS (SELECT 1 AS c) SELECT c FROM pg_class)';
      it.each([
        `${operand} UNION ALL (SELECT 2) LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} INTERSECT (SELECT 2) LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} EXCEPT (SELECT 2) LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} UNION ALL (SELECT 2) ORDER BY (SELECT 1 FROM pg_class)`,
        `${operand} UNION ALL SELECT 2 LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} UNION ALL (SELECT 2) UNION ALL (SELECT 3) LIMIT (SELECT 1 FROM pg_class)`,
        `(SELECT 2) UNION ALL ${operand} LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} LIMIT (SELECT 1 FROM pg_class)`,
        `${operand} ORDER BY (SELECT 1 FROM pg_class)`,
        `SELECT * FROM (${operand} UNION ALL (SELECT 2) LIMIT (SELECT 1 FROM pg_class)) s`,
        `WITH a AS (${operand} UNION ALL (SELECT 2) LIMIT (SELECT 1 FROM pg_class)) SELECT * FROM a`,
      ])('refuses the table after the parenthesis in %s', (sql) => {
        expect(check(sql)).toThrow(/pg_class/);
      });

      // PostgreSQL folds ASCII letters only: CAFÉ is cafÉ, not café.
      it.each([
        ['WITH CAFÉ AS (SELECT 1) SELECT * FROM café', tableNames],
        ['WITH CAFÉ AS (SELECT 1) SELECT * FROM "café"', tableNames],
        ['WITH "café" AS (SELECT 1) SELECT * FROM cafÉ', tableNames],
        ['SELECT * FROM "bseXXX".cafÉ', ['bseXXX.café']],
        ['SELECT * FROM cafÉ', ['café']],
      ])('refuses the name with other letters in %s', (sql, names) => {
        expect(check(sql, names)).toThrow(/caf/i);
      });

      it.each([
        'WITH CAFÉ AS (SELECT 1) SELECT * FROM cafÉ',
        'WITH a AS (SELECT 1 AS c) SELECT c FROM a UNION ALL (SELECT 2) LIMIT (SELECT 1 FROM a)',
        '(WITH a AS (SELECT 1 AS c) SELECT c FROM a LIMIT (SELECT 1 FROM a)) UNION ALL (SELECT 2)',
      ])('keeps the CTE in scope in %s', (sql) => {
        expect(check(sql)).not.toThrow();
      });

      it('reads a bare allowed name only in the case it was given', () => {
        const names = ['cte_name_viwAbC'];
        expect(check('SELECT * FROM "cte_name_viwAbC"', names)).not.toThrow();
        expect(check('SELECT * FROM cte_name_viwAbC', names)).toThrow(CustomHttpException);
      });

      it.each([
        'SELECT Orders.id FROM "bseXXX"."Orders" AS Orders',
        'SELECT tblYYY.id FROM "bseXXX"."tblYYY" tblYYY',
        'SELECT count(*) AS Orders FROM "bseXXX"."Orders"',
      ])('reads a quoted schema-qualified name as written next to a bare alias: %s', (sql) => {
        expect(check(sql, ['bseXXX.Orders', 'bseXXX.tblYYY'])).not.toThrow();
      });

      it('refuses a CTE alone when the caller has no table', () => {
        expect(check('WITH a AS (SELECT 1) SELECT * FROM a', [])).toThrow(/no accessible tables/);
      });

      it.each([
        'WITH a AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM a',
        'WITH Sales AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM sales',
        'WITH Sales AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM Sales',
        'WITH "MonthlySales" AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM "MonthlySales"',
        'WITH a AS (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM b JOIN "bseXXX"."tblYYY" t ON true',
        'WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r',
        'SELECT * FROM (WITH c AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM c) s',
        'SELECT * FROM ("bseXXX"."tblYYY" a JOIN "bseXXX"."tblYYY" b ON true)',
        'WITH c AS (SELECT 1) SELECT * FROM "bseXXX"."tblYYY", (c)',
        'WITH a AS (SELECT * FROM "bseXXX"."tblYYY") SELECT * FROM a UNION SELECT * FROM a',
        '(SELECT * FROM "bseXXX"."tblYYY") UNION SELECT * FROM "bseXXX"."tblYYY"',
        'SELECT * FROM "bseXXX"."tblYYY" -- a note\rWHERE true',
        'SELECT * FROM "bseXXX"."tblYYY" /* a /* nested */ note */ WHERE true',
      ])('allows %s', (sql) => {
        expect(check(sql)).not.toThrow();
      });
    });

    it('should report invalid table names when using display name instead of db table name', () => {
      const sql = 'SELECT "Biao_Ti" FROM "bseXXX"."xxx" ORDER BY "Ri_Qi" DESC LIMIT 1';
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['bseXXX.actual_db_table_name'],
          database: DriverClient.Pg,
        })
      ).toThrow(/Table 'xxx' not found/);
    });

    it('error message shows the correct "schema"."table" example when dbTableName was misused', () => {
      const sql = 'SELECT count(*) FROM "bseXXX"."bseXXX.tblYYY"';
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['bseXXX.tblYYY'],
          database: DriverClient.Pg,
        })
      ).toThrow(/FROM "bseXXX"\."tblYYY"/);
    });

    it('error message does not enumerate valid table refs (avoid leaking base table list)', () => {
      const sql = 'SELECT count(*) FROM "bseXXX"."bseXXX.tblYYY"';
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['bseXXX.tblYYY', 'bseXXX.Biao_Ge_5', 'bseXXX.Issue_20management'],
          database: DriverClient.Pg,
        })
      ).toThrow(
        // Should NOT leak the other table names in the base
        expect.objectContaining({
          message: expect.not.stringContaining('Biao_Ge_5'),
        })
      );
    });

    it('should throw CustomHttpException for SQL syntax errors instead of SyntaxError', () => {
      const invalidSql = 'SELEC * FORM users';
      expect(() =>
        checkTableAccess(invalidSql, {
          tableNames: ['users'],
          database: DriverClient.Pg,
        })
      ).toThrow(CustomHttpException);
    });

    it('correctly-split "schema"."table" form passes the whitelist', () => {
      const sql = 'SELECT count(*) FROM "bseXXX"."tblYYY"';
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['bseXXX.tblYYY'],
          database: DriverClient.Pg,
        })
      ).not.toThrow();
    });

    it.each([
      'SELECT count(*) FROM "bseXXX"."tblYYY"',
      'SELECT sum("amount") FROM "bseXXX"."tblYYY"',
      'SELECT abs("amount") FROM "bseXXX"."tblYYY"',
      'SELECT round("amount", 2) FROM "bseXXX"."tblYYY"',
      'SELECT floor("amount") FROM "bseXXX"."tblYYY"',
      'SELECT ceil("amount") FROM "bseXXX"."tblYYY"',
      'SELECT ceiling("amount") FROM "bseXXX"."tblYYY"',
      'SELECT lower("name") FROM "bseXXX"."tblYYY"',
      'SELECT replace("name", \'a\', \'b\') FROM "bseXXX"."tblYYY"',
      'SELECT regexp_replace("name", \'a\', \'b\') FROM "bseXXX"."tblYYY"',
      'SELECT substring("name" from 1 for 3) FROM "bseXXX"."tblYYY"',
      'SELECT substr("name", 1, 3) FROM "bseXXX"."tblYYY"',
      'SELECT concat("first_name", "last_name") FROM "bseXXX"."tblYYY"',
      'SELECT concat_ws(\' \', "first_name", "last_name") FROM "bseXXX"."tblYYY"',
      'SELECT split_part("name", \'/\', 1) FROM "bseXXX"."tblYYY"',
      'SELECT coalesce("name", \'unknown\') FROM "bseXXX"."tblYYY"',
      'SELECT to_char("created_time", \'YYYY-MM-DD\') FROM "bseXXX"."tblYYY"',
      'SELECT extract(year from "created_time") FROM "bseXXX"."tblYYY"',
      'SELECT json_extract_path_text("payload"::json, \'name\') FROM "bseXXX"."tblYYY"',
    ])('allows explicitly permitted function in %s', (sql) => {
      expect(() =>
        checkTableAccess(sql, {
          tableNames: ['bseXXX.tblYYY'],
          database: DriverClient.Pg,
        })
      ).not.toThrow();
    });

    it.each([
      [
        "SELECT query_to_xml('SELECT rolname FROM pg_catalog.pg_roles', true, false, '')",
        'query_to_xml',
      ],
      [
        "SELECT query_to_xmlschema('SELECT relname FROM pg_catalog.pg_class', true, false, '')",
        'query_to_xmlschema',
      ],
      [
        "SELECT query_to_xml_and_xmlschema('SELECT table_name FROM information_schema.tables', true, false, '')",
        'query_to_xml_and_xmlschema',
      ],
      ["SELECT ts_stat('SELECT to_tsvector(''simple'', ''abc'')')", 'ts_stat'],
      ["SELECT set_config('statement_timeout','0',true)", 'set_config'],
      ['SELECT lo_create(0)', 'lo_create'],
      ["SELECT lo_from_bytea(0, decode('414243','hex'))", 'lo_from_bytea'],
      ['SELECT pg_try_advisory_lock(123456789)', 'pg_try_advisory_lock'],
      ['SELECT pg_advisory_unlock_all()', 'pg_advisory_unlock_all'],
      [
        "WITH n AS (SELECT pg_notify('cuppy_probe', 'blackbox')) SELECT 'ok' AS result FROM n",
        'pg_notify',
      ],
      ["SELECT pg_logical_emit_message(false, 'cuppy_probe', 'hello')", 'pg_logical_emit_message'],
      ['SELECT pg_export_snapshot()', 'pg_export_snapshot'],
      ['SELECT pg_lock_status()', 'pg_lock_status'],
      ['SELECT pg_control_system()', 'pg_control_system'],
      ['SELECT pg_current_wal_lsn()', 'pg_current_wal_lsn'],
      ['SELECT pg_database_size(current_database())', 'pg_database_size'],
      ['SELECT version()', 'version'],
      ["SELECT pg_catalog.pg_notify('cuppy_probe', 'blackbox')", 'pg_notify'],
    ])('blocks unapproved function %s', (sql, functionName) => {
      expect(() =>
        checkTableAccess(sql, {
          tableNames: [],
          database: DriverClient.Pg,
        })
      ).toThrow(new RegExp(`function ${functionName}`));
    });
  });
});
