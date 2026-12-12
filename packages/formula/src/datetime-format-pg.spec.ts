import { describe, expect, it } from 'vitest';

import {
  DATETIME_FORMAT_TOKEN_TO_POSTGRES,
  buildDatetimeFormatSql,
  buildDatetimeParseGuardRegex,
  buildDatetimeParseSql,
  expandLocalizedDatetimeFormat,
  hasDatetimeTimezoneToken,
  normalizeDatetimeFormatExpression,
  normalizeDatetimeParseFormatExpression,
  resolveDatetimeTimezoneToken,
  type IDatetimeFormatWriter,
} from './datetime-format-pg';

class DatetimeAllocationExceeded extends Error {}

const limitedWriter = (maxBytes: number): IDatetimeFormatWriter => {
  const writer: IDatetimeFormatWriter = {
    bytes: (value) => Buffer.byteLength(value, 'utf8'),
    allocate: (bytes) => {
      if (bytes > maxBytes) throw new DatetimeAllocationExceeded();
    },
    sql: (parts, ...values) => {
      const strings = values.map(String);
      writer.allocate(
        parts.reduce((bytes, part) => bytes + writer.bytes(part), 0) +
          strings.reduce((bytes, value) => bytes + writer.bytes(value), 0)
      );
      let result = parts[0];
      for (let i = 0; i < strings.length; i++) result += strings[i] + parts[i + 1];
      return result;
    },
    join(values, separator) {
      this.allocate(
        values.reduce((bytes, value) => bytes + this.bytes(value), 0) +
          Math.max(0, values.length - 1) * this.bytes(separator)
      );
      return values.join(separator);
    },
  };
  return writer;
};

describe('datetime-format-pg', () => {
  it('keeps the MMYYYY token sequence type-safe and intact for PostgreSQL parsing', () => {
    expect(DATETIME_FORMAT_TOKEN_TO_POSTGRES.MM).toBe('MM');
    expect(DATETIME_FORMAT_TOKEN_TO_POSTGRES.YYYY).toBe('YYYY');
    expect(normalizeDatetimeFormatExpression("'MMYYYY'")).toBe("'MMYYYY'");
  });

  it('builds SQL fragments for composite format literals without collapsing adjacent tokens', () => {
    expect(buildDatetimeFormatSql('event_time', "'MMYYYY'")).toBe(
      "TO_CHAR(event_time, 'MM') || TO_CHAR(event_time, 'YYYY')"
    );
  });

  it('expands localized tokens before scanning specifiers', () => {
    expect(expandLocalizedDatetimeFormat('LLL')).toBe('MMMM D, YYYY h:mm A');
  });

  it('detects timezone-bearing format tokens only when they are real specifiers', () => {
    expect(hasDatetimeTimezoneToken("'YYYY-MM-DD Z'")).toBe(true);
    expect(hasDatetimeTimezoneToken("'MMYYYY'")).toBe(false);
    expect(hasDatetimeTimezoneToken('format_column')).toBeNull();
  });

  it('bounds MM to real months in the MMYYYY reparse guard', () => {
    const guardRegex = new RegExp(buildDatetimeParseGuardRegex("'MMYYYY'") as string);

    expect(buildDatetimeParseGuardRegex("'MMYYYY'")).toBe('^(0[1-9]|1[0-2])(\\d{4}).*$');
    expect(guardRegex.test('122024')).toBe(true);
    expect(guardRegex.test('002024')).toBe(false);
    expect(guardRegex.test('132024')).toBe(false);
  });

  it('allows trailing characters after a valid custom-format prefix', () => {
    const guardRegex = new RegExp(buildDatetimeParseGuardRegex("'YYYY-MM-DD'") as string);

    expect(guardRegex.test('2024-06-15T00:00:00Z')).toBe(true);
    expect(guardRegex.test('2024-06-15 xxx')).toBe(true);
    expect(guardRegex.test('abc')).toBe(false);
  });

  it.each([
    {
      format: "'YYYY-MM-DD'",
      valid: ['2024-01-15', '2024-12-31'],
      invalid: ['2024-00-15', '2024-13-15'],
    },
    {
      format: "'MM/DD/YYYY'",
      valid: ['01/15/2024', '12/31/2024'],
      invalid: ['00/15/2024', '13/15/2024'],
    },
    {
      format: "'YYYYMMDD'",
      valid: ['20240115', '20241231'],
      invalid: ['20240015', '20241315'],
    },
    {
      format: "'YYYY-MM-DDTHH:mm:ssZ'",
      valid: ['2024-01-15T10:00:00Z', '2024-12-31T10:00:00+08:00'],
      invalid: ['2024-00-15T10:00:00Z', '2024-13-15T10:00:00Z'],
    },
    {
      format: "'YYYY-MM-DD HH:mm Z'",
      valid: ['2024-01-15 10:00 Z', '2024-12-31 10:00 -0530'],
      invalid: ['2024-00-15 10:00 Z', '2024-13-15 10:00 +08:00'],
    },
    {
      format: "'MM/DD/YYYY Z'",
      valid: ['01/15/2024 Z', '12/31/2024 +08:00'],
      invalid: ['00/15/2024 Z', '13/15/2024 Z'],
    },
    {
      format: "'YYYYMMDD Z'",
      valid: ['20240115 Z', '20241231 +0800'],
      invalid: ['20240015 Z', '20241315 Z'],
    },
  ])(
    'rejects month 00 and 13 in $format before PostgreSQL evaluates the row',
    ({ format, valid, invalid }) => {
      const guardRegex = new RegExp(buildDatetimeParseGuardRegex(format) as string);

      for (const value of valid) {
        expect(guardRegex.test(value), `${format} should match ${value}`).toBe(true);
      }
      for (const value of invalid) {
        expect(guardRegex.test(value), `${format} should reject ${value}`).toBe(false);
      }

      const parseSql = buildDatetimeParseSql('source', format, "'UTC'");
      expect(parseSql).toContain('(0[1-9]|1[0-2])');
      expect(parseSql).not.toContain('?');
    }
  );

  it('quotes literal letters so a date-time T is not read as a PostgreSQL ordinal suffix', () => {
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DDTHH:mm:ss'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SS'`
    );
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DDTHH:mm:ssZ'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SSTZH:TZM'`
    );
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD[T]HH:mm:ss'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SS'`
    );
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD[T]HH:mm:ssZ'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SSTZH:TZM'`
    );

    const withOffsetSql = buildDatetimeParseSql('source', "'YYYY-MM-DDTHH:mm:ssZ'", "'UTC'");
    const withoutOffsetSql = buildDatetimeParseSql('source', "'YYYY-MM-DDTHH:mm:ss'", "'UTC'");
    expect(withOffsetSql).toContain(`'YYYY-MM-DD"T"HH24:MI:SSTZH:TZM'`);
    expect(withoutOffsetSql).toContain(`'YYYY-MM-DD"T"HH24:MI:SS'`);
    expect(withOffsetSql).not.toContain('DDTHH');
    expect(withoutOffsetSql).not.toContain('DDTHH');
    expect(buildDatetimeParseSql('source', "'YYYY-MM-DD[T]HH:mm:ssZ'", "'UTC'")).toBe(
      withOffsetSql
    );
    expect(buildDatetimeParseSql('source', "'YYYY-MM-DD[T]HH:mm:ss'", "'UTC'")).toBe(
      withoutOffsetSql
    );

    const guardRegex = new RegExp(buildDatetimeParseGuardRegex("'YYYY-MM-DDTHH:mm:ssZ'") as string);
    expect(guardRegex.test('2024-03-01T10:00:00Z')).toBe(true);
    expect(guardRegex.test('2024-03-01X10:00:00Z')).toBe(false);
  });

  it('bounds repeated datetime SQL before constructing the combined fragment', () => {
    const datetimeSql = 'event_time'.repeat(20);
    expect(() =>
      buildDatetimeFormatSql(datetimeSql, "'MMYYYY'", undefined, limitedWriter(300))
    ).toThrow(DatetimeAllocationExceeded);
    expect(buildDatetimeFormatSql(datetimeSql, "'MMYYYY'", undefined, limitedWriter(1024))).toBe(
      buildDatetimeFormatSql(datetimeSql, "'MMYYYY'")
    );
  });

  it('bounds localized expansion in UTF-8 without splitting surrogate pairs', () => {
    const expected = 'MMMM D, YYYY😀';
    const bytes = Buffer.byteLength(expected, 'utf8');
    expect(() => expandLocalizedDatetimeFormat('LL😀', limitedWriter(bytes - 1))).toThrow(
      DatetimeAllocationExceeded
    );
    expect(expandLocalizedDatetimeFormat('LL😀', limitedWriter(bytes))).toBe(expected);
  });

  it('preserves quoted Unicode formatting, timezone tokens and parse guards with a writer', () => {
    const writer = limitedWriter(8192);
    const format = "'YYYY-MM-DD 😀 Z'";
    expect(buildDatetimeFormatSql('event_time', format, "'+08:00'", writer)).toBe(
      buildDatetimeFormatSql('event_time', format, "'+08:00'")
    );
    expect(normalizeDatetimeFormatExpression(format, writer)).toBe(
      normalizeDatetimeFormatExpression(format)
    );
    expect(hasDatetimeTimezoneToken(format, writer)).toBe(true);
    expect(buildDatetimeParseGuardRegex("'YYYY-MM-DD😀'", writer)).toBe(
      buildDatetimeParseGuardRegex("'YYYY-MM-DD😀'")
    );
  });

  it('supports single-digit, month/day names, meridian, timezone, and bracketed literals in DATETIME_PARSE guards without ? placeholders', () => {
    const cases = [
      {
        format: "'D MMM YYYY HH:mm'",
        valid: ['8 Sep 2023 18:00', '15 Jan 2024 09:05'],
        invalid: ['8 Foo 2023 18:00', '32 Sep 2023 18:00', '8 Sep 2023 25:00'],
      },
      {
        format: "'YYYY/M/D H:m:s'",
        valid: ['2023/9/8 6:5:4', '2023/12/31 23:59:59'],
        invalid: ['2023/13/8 6:5:4', '2023/9/8 24:5:4', '2023/9/8 6:5:99'],
      },
      {
        format: "'MMM DD, YYYY hh:mm a'",
        valid: ['Sep 08, 2023 06:00 pm'],
        invalid: ['Sep 08, 2023 13:00 pm'],
      },
      {
        format: "'YYYY-MM-DD[T]HH:mm:ss[Z]'",
        valid: ['2024-12-31T00:00:00Z'],
        invalid: ['2024-12-31X00:00:00Z'],
      },
      {
        format: "'YYYY-MM-DD Z'",
        valid: ['2024-12-31 +08:00', '2024-12-31 Z'],
        invalid: ['2024-12-31 UTC', '2024-12-31 Zone'],
      },
      {
        format: "'YYYY-MM-DD[T]HH:mm:ssZ'",
        valid: [
          '2024-03-15T14:30:00Z',
          '2024-03-15T14:30:00+08:00',
          '2024-03-15T14:30:00Z1',
          '2024-03-15T14:30:00Z 2z',
        ],
        invalid: ['2024-03-15T14:30:00Zfoo'],
      },
    ];

    for (const item of cases) {
      const pattern = buildDatetimeParseGuardRegex(item.format);
      expect(pattern).toBeTruthy();
      expect(pattern).not.toContain('?');
      const regex = new RegExp(pattern as string);
      for (const value of item.valid) {
        expect(regex.test(value), `${item.format} should match ${value}`).toBe(true);
      }
      for (const value of item.invalid) {
        expect(regex.test(value), `${item.format} should reject ${value}`).toBe(false);
      }
    }

    expect(normalizeDatetimeParseFormatExpression("'D MMM YYYY HH:mm'")).toBe(
      "'FMDD FMMon YYYY HH24:MI'"
    );
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD[T]HH:mm:ss[Z]'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SS"Z"'`
    );
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD Z'")).toBe("'YYYY-MM-DD TZH:TZM'");
    expect(normalizeDatetimeFormatExpression("'YYYY''MM''DD'")).toBe("'YYYY''''MM''''DD'");
    expect(resolveDatetimeTimezoneToken("'YYYY-MM-DD Z'")).toBe('Z');
    expect(resolveDatetimeTimezoneToken("'YYYY-MM-DD[T]HH:mm:ssZ'")).toBe('Z');
    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD[T]HH:mm:ssZ'")).toBe(
      `'YYYY-MM-DD"T"HH24:MI:SSTZH:TZM'`
    );
    expect(resolveDatetimeTimezoneToken("'YYYY-MM-DD ZZ'")).toBe('ZZ');
    expect(hasDatetimeTimezoneToken("'YYYY-MM-DD[T]HH:mm:ss[Z]'")).toBe(false);

    const escapedZoneInputSql = buildDatetimeParseSql(
      "'2024-12-31 zone Z'",
      "'YYYY-MM-DD [zone] Z'",
      "'UTC'"
    );
    expect(escapedZoneInputSql).toContain('SUBSTRING(');
    expect(escapedZoneInputSql).toContain('REGEXP_MATCH(');
    expect(escapedZoneInputSql).toContain('OVERLAY(');
    expect(escapedZoneInputSql).toContain("'+00:00'");
    expect(escapedZoneInputSql).not.toContain('?');
  });

  it.each(['Z', 'ZZ'])('accepts every offset spelling for %s at every position', (token) => {
    for (const offset of ['+08', '-0530', '+08:30', '+20:00', 'Z', 'z']) {
      for (const [format, value] of [
        [`${token} D MMM YYYY`, `${offset} 31 Feb 2024`],
        [`D MMM ${token} YYYY`, `31 Feb ${offset} 2024`],
        [`D MMM YYYY ${token}`, `31 Feb 2024 ${offset}`],
      ]) {
        const pattern = buildDatetimeParseGuardRegex(`'${format}'`) as string;
        expect(pattern).not.toContain('?');
        expect(new RegExp(pattern).test(value), `${format}: ${value}`).toBe(true);
        const expression = buildDatetimeParseSql('source', `'${format}'`, "'UTC'");
        expect(expression).not.toContain('?');
        expect(expression).toContain("INTERVAL '1 day'");
        expect(expression).toContain("INTERVAL '1 minute'");
        expect(expression).toContain("PLACING '+00:00'");
      }
    }
    expect(normalizeDatetimeParseFormatExpression(`'D MMM YYYY ${token}'`)).toBe(
      "'FMDD FMMon YYYY TZH:TZM'"
    );
  });

  it('compiles long formats within budget regardless of the rewritten token position', () => {
    const years = Array.from({ length: 128 }, () => 'YYYY').join(' ');
    for (const format of [years, `${years} D Z`]) {
      const literal = `'${format}'`;
      expect(buildDatetimeParseSql('source', literal, "'UTC'", limitedWriter(65536))).toBe(
        buildDatetimeParseSql('source', literal, "'UTC'")
      );
    }
  });

  it('meters calendar rollover and offset arithmetic through the supplied writer', () => {
    const format = "'Z D MMM YYYY HH:mm'";
    expect(buildDatetimeParseSql('source', format, "'UTC'", limitedWriter(65536))).toBe(
      buildDatetimeParseSql('source', format, "'UTC'")
    );
    expect(() => buildDatetimeParseSql('source', format, "'UTC'", limitedWriter(512))).toThrow(
      DatetimeAllocationExceeded
    );
  });

  it('tightens dd/d parse guards, escapes trailing backslashes in brackets, and scans unclosed brackets linearly', () => {
    const ddRegex = new RegExp(buildDatetimeParseGuardRegex("'dd YYYY-MM-DD'") as string);
    expect(ddRegex.test('Mon 2024-03-01')).toBe(true);
    expect(ddRegex.test('Mo 2024-03-01')).toBe(false);
    expect(ddRegex.test('XY 2024-03-01')).toBe(false);

    const dRegex = new RegExp(buildDatetimeParseGuardRegex("'d YYYY-MM-DD'") as string);
    expect(dRegex.test('1 2024-03-01')).toBe(true);
    expect(dRegex.test('7 2024-03-01')).toBe(true);
    expect(dRegex.test('0 2024-03-01')).toBe(false);

    expect(normalizeDatetimeParseFormatExpression("'YYYY-MM-DD [a\\] HH:mm'")).toBe(
      `'YYYY-MM-DD "a\\\\" HH24:MI'`
    );

    const repeatedUnclosed = `${'['.repeat(5000)}YYYY`;
    expect(expandLocalizedDatetimeFormat(repeatedUnclosed)).toBe(repeatedUnclosed);
    expect(buildDatetimeParseGuardRegex(`'${repeatedUnclosed}'`)).toContain('(\\d{4})');
  });
});
