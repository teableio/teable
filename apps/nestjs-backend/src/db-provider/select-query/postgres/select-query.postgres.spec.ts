/* eslint-disable sonarjs/no-duplicate-string */
import { DbFieldType } from '@teable/core';
import { describe, expect, it } from 'vitest';

import { getDefaultDatetimeParsePattern } from '../../utils/default-datetime-parse-pattern';
import { SelectQueryPostgres } from './select-query.postgres';

describe('SelectQueryPostgres tzWrap', () => {
  it('sanitizes text-like datetime inputs even when SQL contains timestamp tokens', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ timeZone: 'Asia/Shanghai' } as unknown as never);
    query.setCallMetadata([{ type: 'string', isFieldReference: false }] as unknown as never);

    const expr =
      "CONCAT(TO_CHAR(TIMEZONE('Etc/GMT-8', (col)::timestamptz), 'YYYY-MM-DD'), ' ', col2)";
    const sql = query.datetimeFormat(expr, "'HH:mm:ss'");

    expect(sql).toContain('BTRIM');
    expect(sql).toContain('CASE WHEN');
    expect(sql).toContain(getDefaultDatetimeParsePattern());
  });

  it('does not sanitize trusted datetime inputs', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ timeZone: 'Asia/Shanghai' } as unknown as never);
    query.setCallMetadata([{ type: 'datetime', isFieldReference: false }] as unknown as never);

    const sql = query.datetimeFormat('col', "'HH:mm:ss'");
    expect(sql).not.toContain('BTRIM');
  });

  it('reparses trusted datetime inputs through custom formats instead of returning the original value', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ timeZone: 'Asia/Shanghai' } as unknown as never);
    query.setCallMetadata([{ type: 'datetime', isFieldReference: false }] as unknown as never);

    const sql = query.datetimeParse('col', "'MMYYYY'");

    expect(sql).toContain('TO_CHAR');
    expect(sql).toContain('TO_TIMESTAMP');
    expect(sql).toContain(`AT TIME ZONE 'Asia/Shanghai'`);
    expect(sql).not.toBe('(col)');
  });
});

describe('SelectQueryPostgres truthinessScore', () => {
  it('casts boolean-like expressions before COALESCE to avoid text/boolean type errors', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ timeZone: 'Asia/Shanghai' } as unknown as never);
    query.setCallMetadata([{ type: 'boolean', isFieldReference: false }] as unknown as never);

    const sql = query.if("('true')::text", "'yes'", "'no'");
    expect(sql).toContain("COALESCE((('true')::text)::boolean, FALSE)");
  });

  it('coerces json-like numeric branches in IF to avoid CASE jsonb/integer mismatches', () => {
    const query = new SelectQueryPostgres();
    query.setContext({
      timeZone: 'Asia/Shanghai',
      targetDbFieldType: DbFieldType.Real,
    } as unknown as never);
    query.setCallMetadata([
      { type: 'string', isFieldReference: false },
      {
        type: 'string',
        isFieldReference: true,
        field: {
          id: 'fldJsonNumeric',
          isMultiple: true,
          isLookup: true,
          dbFieldName: '__json_numeric',
          dbFieldType: DbFieldType.Json,
          cellValueType: 'number',
        },
      },
      { type: 'number', isFieldReference: false },
    ] as unknown as never);

    const sql = query.if('__cond', '"__json_numeric"', '0');
    expect(sql).toContain('to_jsonb("__json_numeric")');
    expect(sql).toContain('jsonb_array_elements_text');
    expect(sql).toContain('double precision');
  });
});

describe('SelectQueryPostgres countAll', () => {
  it('counts JSON array length for multi-value field references', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ tableAlias: 't' } as unknown as never);
    query.setCallMetadata([
      {
        type: 'string',
        isFieldReference: true,
        field: {
          id: 'fldUsers',
          isMultiple: true,
          isLookup: false,
          dbFieldName: '__users',
          dbFieldType: DbFieldType.Json,
          cellValueType: 'string',
        },
      },
    ] as unknown as never);

    const sql = query.countAll('(SELECT json_agg(x) FROM x)');
    expect(sql).toContain('jsonb_array_length');
    expect(sql).toContain(`"t"."__users"`);
  });

  it('uses scalar null-check semantics for non-json fields', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ tableAlias: 't' } as unknown as never);
    query.setCallMetadata([
      {
        type: 'number',
        isFieldReference: true,
        field: {
          id: 'fldNum',
          isMultiple: false,
          isLookup: false,
          dbFieldName: '__num',
          dbFieldType: DbFieldType.Real,
          cellValueType: 'number',
        },
      },
    ] as unknown as never);

    expect(query.countAll('"t"."__num"')).toBe('CASE WHEN "t"."__num" IS NULL THEN 0 ELSE 1 END');
  });
});

describe('SelectQueryPostgres FROMNOW/TONOW', () => {
  it('applies unit conversion for FROMNOW', () => {
    const query = new SelectQueryPostgres();

    const daySql = query.fromNow('NOW()', "'day'");
    const hourSql = query.fromNow('NOW()', "'hour'");
    const secondSql = query.fromNow('NOW()', "'second'");

    expect(daySql).toContain('/ 86400');
    expect(hourSql).toContain('/ 3600');
    expect(secondSql).not.toContain('/ 86400');
    expect(secondSql).not.toContain('/ 3600');
  });

  it('keeps TONOW direction as now minus date for past-positive semantics', () => {
    const query = new SelectQueryPostgres();

    const sql = query.toNow('date_col', "'day'");
    expect(sql).toContain('NOW() -');
    expect(sql).not.toContain('date_col::timestamp - NOW()');
  });
});

describe('SelectQueryPostgres workday', () => {
  it('generates CTE-based workday SQL that skips weekends and holidays', () => {
    const query = new SelectQueryPostgres();
    query.setContext({ timeZone: 'Asia/Shanghai' } as unknown as never);
    query.setCallMetadata([
      { type: 'datetime', isFieldReference: true },
      { type: 'number', isFieldReference: true },
    ] as unknown as never);

    const sql = query.workday('"t"."Date"', '"t"."Number"');
    expect(sql).toContain('WITH params AS');
    expect(sql).toContain('generate_series');
    expect(sql).toContain('EXTRACT(DOW FROM c.candidate_date)');
    expect(sql).toContain(`("t"."Number")::double precision`);
  });
});

describe('SelectQueryPostgres formula help parity', () => {
  it('supports optional places on ceiling/floor, away-from-zero even/roundUp, and base-10 log', () => {
    const query = new SelectQueryPostgres();
    const ceilingSql = query.ceiling('1.23', '1');
    const ceilingLargePlacesSql = query.ceiling('1.23', '1e20');
    const floorSql = query.floor('-1.23', '1');
    const evenSql = query.even('-3.1');
    const roundUpSql = query.roundUp('-1.23', '1');
    const roundDownSql = query.roundDown('-1.29', '1');
    const logSql = query.log('100');

    expect(ceilingSql).toContain('CEIL(');
    expect(ceilingLargePlacesSql).toContain('LEAST(100::numeric');
    expect(ceilingLargePlacesSql).toContain('IS NULL THEN NULL');
    expect(floorSql).toContain('FLOOR(');
    expect(evenSql).toContain('SIGN(');
    expect(evenSql).toContain('CEIL(ABS(');
    expect(roundUpSql).toContain('CEIL(');
    expect(roundUpSql).toContain('FLOOR(');
    expect(roundDownSql).toContain('TRUNC(');
    expect(logSql).toContain('LOG(10::numeric');

    for (const sql of [
      ceilingSql,
      ceilingLargePlacesSql,
      floorSql,
      evenSql,
      roundUpSql,
      roundDownSql,
      logSql,
    ]) {
      expect(sql).not.toContain('?');
    }
  });

  it.each(['round', 'roundUp', 'roundDown', 'ceiling', 'floor'] as const)(
    '%s defaults empty places to zero without replacing empty values',
    (method) => {
      const query = new SelectQueryPostgres();
      const sql = query[method]('2.49', 'NULL');
      const emptyValueSql = query[method]('NULL', 'NULL');
      expect(sql).toContain('COALESCE(');
      expect(sql).toContain(', 0)');
      expect(emptyValueSql).toContain('NULL');
      if (method !== 'round') {
        expect(emptyValueSql).toContain('IS NULL THEN NULL');
        expect(sql).not.toContain('IS NULL OR');
      }
    }
  );

  it('clamps startNum >= 1 and distinguishes FIND 0 vs SEARCH NULL on no match', () => {
    const query = new SelectQueryPostgres();
    const findSql = query.find("'z'", "'abc'", '0');
    const searchNoStartSql = query.search("'z'", "'abc'");
    const searchWithStartSql = query.search("'z'", "'abc'", '-2');

    expect(findSql).toContain('GREATEST(');
    expect(findSql).toContain('THEN 0 ELSE');
    expect(searchNoStartSql).toContain('NULLIF(POSITION(UPPER(');
    expect(searchWithStartSql).toContain('GREATEST(');
    expect(searchWithStartSql).toContain('ELSE NULL END');

    for (const sql of [findSql, searchNoStartSql, searchWithStartSql]) {
      expect(sql).not.toContain('?');
    }
  });

  it('returns NULL::text for T on numeric/boolean metadata even if lookup sets type=string', () => {
    const query = new SelectQueryPostgres();
    query.setCallMetadata([
      {
        type: 'string',
        isFieldReference: true,
        isMultiValue: true,
        field: {
          id: 'fldNumLookup',
          cellValueType: 'number',
          dbFieldType: DbFieldType.Json,
          isMultipleCellValue: true,
        },
      },
    ] as unknown as never);
    expect(query.t('"t"."__num_lookup"')).toBe('NULL::text');

    query.setCallMetadata([
      {
        type: 'number',
        isFieldReference: true,
        field: {
          id: 'fldNum',
          cellValueType: 'number',
          dbFieldType: DbFieldType.Real,
          isMultipleCellValue: false,
        },
      },
    ] as unknown as never);
    expect(query.t('"t"."__num"')).toBe('NULL::text');

    query.setCallMetadata([] as unknown as never);
    expect(query.t('TRUE')).toBe('NULL::text');
  });

  it('counts numbers only in COUNT, excludes booleans and empty strings in COUNTA, and supports multi-arg COUNTALL', () => {
    const query = new SelectQueryPostgres();
    query.setCallMetadata([
      { type: 'number', isFieldReference: false },
      { type: 'string', isFieldReference: false },
      { type: 'string', isFieldReference: false },
      { type: 'boolean', isFieldReference: false },
    ] as unknown as never);

    const countSql = query.count(['100', "''", "'Teable'", 'TRUE']);
    const countASql = query.countA(['100', "''", "'Teable'", 'TRUE']);
    const countAllSql = query.countAll('100', "''", "'Teable'", 'TRUE');

    expect(countSql).toContain('CASE WHEN 100 IS NOT NULL THEN 1 ELSE 0 END');
    expect(countSql).toContain('+ 0 + 0 + 0');
    expect(countASql).toContain('+ 0 + CASE WHEN');
    expect(countASql).toContain('+ 0)');
    expect(countAllSql).toContain('CASE WHEN 100 IS NULL THEN 0 ELSE 1 END');
    expect(countAllSql).toContain("CASE WHEN '' IS NULL THEN 0 ELSE 1 END");
    expect(countAllSql).toContain("CASE WHEN 'Teable' IS NULL THEN 0 ELSE 1 END");
    expect(countAllSql).toContain('CASE WHEN TRUE IS NULL THEN 0 ELSE 1 END');

    query.setCallMetadata([
      { type: 'number', isFieldReference: false },
      { type: 'string', isFieldReference: false },
      { type: 'boolean', isFieldReference: false },
    ] as unknown as never);
    expect(query.countA(['100', "''", 'TRUE'])).toBe(
      '(CASE WHEN 100 IS NULL THEN 0 ELSE 1 END + 0 + 0)'
    );

    for (const sql of [countSql, countASql, countAllSql]) {
      expect(sql).not.toContain('?');
    }
  });

  it('supports case-sensitive unit M vs m in IS_AFTER and IS_BEFORE for literals and dynamic units', () => {
    const query = new SelectQueryPostgres();
    const afterMonthSql = query.isAfter("'2024-02-01'", "'2024-01-31'", "'M'");
    const beforeMinuteSql = query.isBefore("'2024-01-01 00:01:00'", "'2024-01-01 00:02:00'", "'m'");
    const dynamicAfterSql = query.isAfter('col_a', 'col_b', 'unit_col');

    expect(afterMonthSql).toContain("DATE_TRUNC('month'");
    expect(afterMonthSql).toContain('>');
    expect(beforeMinuteSql).toContain("DATE_TRUNC('minute'");
    expect(beforeMinuteSql).toContain('<');
    expect(dynamicAfterSql).toContain("WHEN BTRIM((unit_col)::text) = 'M' THEN 'month'");
    expect(dynamicAfterSql).toContain("'minute'");
    expect(dynamicAfterSql).not.toContain('?');
  });

  it.each(['isAfter', 'isBefore', 'isSame'] as const)(
    '%s shifts only week buckets after timezone conversion',
    (method) => {
      const query = new SelectQueryPostgres();
      query.setContext({ timeZone: 'America/Los_Angeles' } as unknown as never);
      query.setCallMetadata([
        { type: 'datetime', isFieldReference: true },
        { type: 'datetime', isFieldReference: true },
      ] as unknown as never);
      const literalSql = query[method]('col_a', 'col_b', "'week'");
      const dynamicSql = query[method]('col_a', 'col_b', 'unit_col');
      expect(literalSql).toContain("DATE_TRUNC('week'");
      expect(literalSql).toContain("AT TIME ZONE 'America/Los_Angeles'");
      expect(literalSql.match(/\+ INTERVAL '1 day'/g)).toHaveLength(2);
      expect(dynamicSql).toContain("= 'week' THEN");
      expect(dynamicSql.match(/\+ INTERVAL '1 day'/g)).toHaveLength(2);
      expect(query[method]('col_a', 'col_b', "'year'")).not.toContain("INTERVAL '1 day'");
    }
  );

  it('parses [at] escaped text and Z timezone in DATETIME_PARSE without ? placeholders', () => {
    const query = new SelectQueryPostgres();
    const escapedSql = query.datetimeParse("'2024-03-15 at 14:30'", "'YYYY-MM-DD [at] HH:mm'");
    const zSql = query.datetimeParse("'2024-03-15T14:30:00Z'", "'YYYY-MM-DD[T]HH:mm:ssZ'");
    const spacedZSql = query.datetimeParse("'2024-12-31 Z'", "'YYYY-MM-DD Z'");

    expect(escapedSql).toContain('TO_TIMESTAMP');
    expect(escapedSql).toContain('"at"');
    expect(zSql).toContain('+00:00');
    expect(zSql).toContain('TZH:TZM');
    expect(spacedZSql).toContain('OVERLAY(SUBSTRING(');
    expect(spacedZSql).toContain('REGEXP_MATCH(');
    expect(spacedZSql).toContain('+00:00');
    expect(escapedSql).not.toContain('?');
    expect(zSql).not.toContain('?');
    expect(spacedZSql).not.toContain('?');
  });
});
