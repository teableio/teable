/* eslint-disable sonarjs/no-duplicate-string */
import { beforeAll, describe, expect, it } from 'vitest';
import { getSharedTestContext, type SharedTestContext } from './shared/globalTestContext';

describe('v2 formula help parity (e2e)', () => {
  let ctx: SharedTestContext;

  const uniqueName = (prefix: string) =>
    `${prefix} ${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const getFieldIdByName = (fields: Array<{ id: string; name: string }>, name: string) => {
    const fieldId = fields.find((field) => field.name === name)?.id;
    if (!fieldId) {
      throw new Error(`Missing field id for: ${name}`);
    }
    return fieldId;
  };

  beforeAll(async () => {
    ctx = await getSharedTestContext();
  }, 30000);

  it('evaluates all literal help-parity formulas accurately', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: uniqueName('v2 formula help parity literals'),
      fields: [{ type: 'singleLineText', name: 'Name', isPrimary: true }],
      views: [{ type: 'grid' }],
    });

    const cases = [
      { name: 'ceiling_pos', expression: 'CEILING(2.49, 1)', expected: 2.5, kind: 'float' },
      { name: 'ceiling_neg_249', expression: 'CEILING(2.49, -1)', expected: 10, kind: 'exact' },
      { name: 'ceiling_neg_places', expression: 'CEILING(123, -1)', expected: 130, kind: 'exact' },
      { name: 'floor_pos', expression: 'FLOOR(2.49, 1)', expected: 2.4, kind: 'float' },
      { name: 'floor_neg_249', expression: 'FLOOR(2.49, -1)', expected: 0, kind: 'exact' },
      { name: 'floor_neg', expression: 'FLOOR(-2.41, 1)', expected: -2.5, kind: 'float' },
      { name: 'even_pos', expression: 'EVEN(0.1)', expected: 2, kind: 'exact' },
      { name: 'even_neg', expression: 'EVEN(-0.1)', expected: -2, kind: 'exact' },
      { name: 'odd_decimal', expression: 'ODD(1.5)', expected: 3, kind: 'exact' },
      { name: 'roundup_neg', expression: 'ROUNDUP(-1.1, 0)', expected: -2, kind: 'exact' },
      { name: 'roundup_dec', expression: 'ROUNDUP(-1.23, 1)', expected: -1.3, kind: 'float' },
      { name: 'rounddown_neg', expression: 'ROUNDDOWN(-1.9, 0)', expected: -1, kind: 'exact' },
      { name: 'rounddown_dec', expression: 'ROUNDDOWN(-1.29, 1)', expected: -1.2, kind: 'float' },
      { name: 'log_default_10', expression: 'LOG(100)', expected: 2, kind: 'float' },
      {
        name: 'count_mixed',
        expression: 'COUNT(100, 200, 300, "", "Teable", TRUE)',
        expected: 3,
        kind: 'exact',
      },
      {
        name: 'counta_mixed',
        expression: 'COUNTA(100, 200, 300, "", "Teable", TRUE)',
        expected: 4,
        kind: 'exact',
      },
      {
        name: 'countall_multi',
        expression: 'COUNTALL(100, 200, "", "Teable", TRUE)',
        expected: 5,
        kind: 'exact',
      },
      {
        name: 'is_after_month',
        expression: 'IS_AFTER("2023-09-10", "2023-09-08", "month")',
        expected: false,
        kind: 'exact',
      },
      {
        name: 'is_after_M',
        expression: 'IS_AFTER("2023-10-01", "2023-09-30", "M")',
        expected: true,
        kind: 'exact',
      },
      {
        name: 'is_before_m',
        expression: 'IS_BEFORE("2023-09-08 10:01:10", "2023-09-08 10:01:50", "m")',
        expected: false,
        kind: 'exact',
      },
      {
        name: 'is_before_month',
        expression: 'IS_BEFORE("2023-09-08", "2023-09-10", "month")',
        expected: false,
        kind: 'exact',
      },
      { name: 't_text', expression: 'T("Hello")', expected: 'Hello', kind: 'exact' },
      { name: 't_num', expression: 'T(100)', expected: null, kind: 'null' },
      { name: 'find_miss_start', expression: 'FIND("x", "Hello", 2)', expected: 0, kind: 'exact' },
      {
        name: 'find_miss_10',
        expression: 'FIND("Teable", "Hello Teable", 10)',
        expected: 0,
        kind: 'exact',
      },
      {
        name: 'find_clamp_start',
        expression: 'FIND("H", "Hello", -2)',
        expected: 1,
        kind: 'exact',
      },
      { name: 'search_miss', expression: 'SEARCH("x", "Hello")', expected: null, kind: 'null' },
      {
        name: 'search_miss_10',
        expression: 'SEARCH("Teable", "Hello Teable", 10)',
        expected: null,
        kind: 'null',
      },
      {
        name: 'search_hit_5',
        expression: 'SEARCH("teable", "Hello Teable", 5)',
        expected: 7,
        kind: 'exact',
      },
      {
        name: 'search_ci',
        expression: 'SEARCH("teable", "Hello Teable")',
        expected: 7,
        kind: 'exact',
      },
      {
        name: 'value_currency',
        expression: 'VALUE("$1,000,000")',
        expected: 1000000,
        kind: 'exact',
      },
      { name: 'value_suffix', expression: 'VALUE("20分钟")', expected: 20, kind: 'exact' },
      {
        name: 'mid_1_based',
        expression: 'MID("Hello Teable", 7, 6)',
        expected: 'Teable',
        kind: 'exact',
      },
      {
        name: 'regexp_replace_hello',
        expression: 'REGEXP_REPLACE("Hello Teable", "H.* ", "")',
        expected: 'Teable',
        kind: 'exact',
      },
      {
        name: 'dt_parse_dm',
        expression: 'DATETIME_PARSE("5/3/2024 9:05:07", "D/M/YYYY H:m:s")',
        expected: '2024-03-05T09:05:07.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_escaped',
        expression: 'DATETIME_PARSE("Mar 15, 2024 at 02:30 PM", "MMM DD, YYYY [at] hh:mm A")',
        expected: '2024-03-15T14:30:00.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_d_mmm_yyyy',
        expression: 'DATETIME_PARSE("8 Sep 2023 18:00", "D MMM YYYY HH:mm")',
        expected: '2023-09-08T18:00:00.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_spaced_z',
        expression: 'DATETIME_PARSE("2024-12-31 Z", "YYYY-MM-DD Z")',
        expected: '2024-12-31T00:00:00.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_zulu',
        expression: 'DATETIME_PARSE("2024-03-15T14:30:00Z", "YYYY-MM-DD[T]HH:mm:ssZ")',
        expected: '2024-03-15T14:30:00.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_z_trailing_digit',
        expression: 'DATETIME_PARSE("2024-03-15T14:30:00Z1", "YYYY-MM-DD[T]HH:mm:ssZ")',
        expected: '2024-03-15T14:30:00.000Z',
        kind: 'datetime',
      },
      {
        name: 'dt_parse_escaped_zone_z',
        expression: 'DATETIME_PARSE("2024-12-31 zone Z", "YYYY-MM-DD [zone] Z")',
        expected: '2024-12-31T00:00:00.000Z',
        kind: 'datetime',
      },
    ] as const;

    const fieldIds = new Map<string, string>();
    for (const c of cases) {
      const updated = await ctx.createField({
        baseId: ctx.baseId,
        tableId: table.id,
        field: {
          type: 'formula',
          name: c.name,
          options: {
            expression: c.expression,
            timeZone: 'UTC',
          },
        },
      });
      fieldIds.set(c.name, getFieldIdByName(updated.fields, c.name));
    }

    const primaryId = getFieldIdByName(table.fields, 'Name');
    const created = await ctx.createRecord(table.id, { [primaryId]: 'row-1' });
    await ctx.drainOutbox(3);

    const rows = await ctx.listRecords(table.id);
    const row = rows.find((r) => r.id === created.id);
    expect(row).toBeDefined();
    if (!row) return;

    for (const c of cases) {
      const val = row.fields[fieldIds.get(c.name)!];
      if (c.kind === 'float') {
        expect(Number(val)).toBeCloseTo(c.expected, 6);
      } else if (c.kind === 'null') {
        expect(val ?? null).toBeNull();
      } else if (c.kind === 'datetime') {
        expect(new Date(String(val)).toISOString()).toBe(c.expected);
      } else {
        expect(val).toEqual(c.expected);
      }
    }
  });

  it('rounds ODD away from zero on field backfill and record updates', async () => {
    const table = await ctx.createTable({
      baseId: ctx.baseId,
      name: uniqueName('ODD rounding'),
      fields: [{ type: 'number', name: 'Value', isPrimary: true }],
      views: [{ type: 'grid' }],
    });
    const valueId = getFieldIdByName(table.fields, 'Value');
    const cases = [
      [1.2, 3],
      [3.5, 5],
      [-1.2, -3],
      [-2, -3],
      [0, 1],
      [3, 3],
      [-3, -3],
      [2, 3],
      [0.1, 1],
      [-0.1, -1],
      [2.5, 3],
    ] as const;
    const records = await ctx.createRecords(
      table.id,
      cases.map(([value]) => ({ fields: { [valueId]: value } }))
    );
    const updated = await ctx.createField({
      baseId: ctx.baseId,
      tableId: table.id,
      field: { type: 'formula', name: 'Odd', options: { expression: `ODD({${valueId}})` } },
    });
    const oddId = getFieldIdByName(updated.fields, 'Odd');
    const withDependent = await ctx.createField({
      baseId: ctx.baseId,
      tableId: table.id,
      field: { type: 'formula', name: 'Twice', options: { expression: `{${oddId}} * 2` } },
    });
    const twiceId = getFieldIdByName(withDependent.fields, 'Twice');
    const readValues = async () => {
      const rows = await ctx.listRecords(table.id);
      for (const { fields } of rows) {
        expect(fields[twiceId]).toBe(Number(fields[oddId]) * 2);
      }
      return new Map(rows.map(({ fields }) => [fields[valueId], fields[oddId]]));
    };
    expect(await readValues()).toEqual(new Map(cases));

    // Seed the old results, then refresh the existing field without editing source rows.
    const changeExpression = (expression: string) =>
      ctx.updateField({
        tableId: table.id,
        fieldId: oddId,
        field: { type: 'formula', options: { expression } },
      });
    await changeExpression(`2 * FLOOR({${valueId}} / 2) + 1`);
    const previous = await readValues();
    expect([previous.get(1.2), previous.get(-2)]).toEqual([1, -1]);
    await changeExpression(`(ODD({${valueId}}))`);
    expect(await readValues()).toEqual(new Map(cases));

    await ctx.updateRecord(table.id, records[0].id, { [valueId]: -4 });
    const refreshed = await ctx.listRecords(table.id);
    expect(refreshed.find((row) => row.id === records[0].id)?.fields[oddId]).toBe(-5);
  });

  it('evaluates field references for VALUE, DATETIME_PARSE, T, COUNT*, and ARRAY_*', async () => {
    const sourceTable = await ctx.createTable({
      baseId: ctx.baseId,
      name: uniqueName('v2 parity source'),
      fields: [
        { type: 'singleLineText', name: 'Item', isPrimary: true },
        { type: 'number', name: 'Score' },
      ],
      views: [{ type: 'grid' }],
    });
    const srcPrimaryId = getFieldIdByName(sourceTable.fields, 'Item');
    const srcScoreId = getFieldIdByName(sourceTable.fields, 'Score');
    const withSparseNote = await ctx.createField({
      baseId: ctx.baseId,
      tableId: sourceTable.id,
      field: {
        type: 'formula',
        name: 'SparseNote',
        options: {
          expression: `SUBSTITUTE({${srcPrimaryId}}, "s3", "")`,
        },
      },
    });
    const srcSparseNoteId = getFieldIdByName(withSparseNote.fields, 'SparseNote');

    const srcRec1 = await ctx.createRecord(sourceTable.id, {
      [srcPrimaryId]: 's1',
      [srcScoreId]: 10,
    });
    const srcRec2 = await ctx.createRecord(sourceTable.id, {
      [srcPrimaryId]: 's2',
      [srcScoreId]: 20,
    });
    const srcRec3 = await ctx.createRecord(sourceTable.id, {
      [srcPrimaryId]: 's3',
    });

    const hostTable = await ctx.createTable({
      baseId: ctx.baseId,
      name: uniqueName('v2 parity host'),
      fields: [
        { type: 'singleLineText', name: 'Title', isPrimary: true },
        { type: 'singleLineText', name: 'CurrencyText' },
        { type: 'singleLineText', name: 'DateText' },
        { type: 'number', name: 'Amount' },
        { type: 'checkbox', name: 'Flag' },
        {
          type: 'multipleSelect',
          name: 'Tags',
          options: {
            choices: [
              { id: 'choA1', name: 'A', color: 'blueBright' },
              { id: 'choB1', name: 'B', color: 'greenBright' },
              { id: 'choC1', name: 'C', color: 'redBright' },
            ],
          },
        },
        {
          type: 'multipleSelect',
          name: 'Tags2',
          options: {
            choices: [
              { id: 'choB2', name: 'B', color: 'greenBright' },
              { id: 'choC2', name: 'C', color: 'redBright' },
            ],
          },
        },
      ],
      views: [{ type: 'grid' }],
    });

    const titleId = getFieldIdByName(hostTable.fields, 'Title');
    const currencyId = getFieldIdByName(hostTable.fields, 'CurrencyText');
    const dateTextId = getFieldIdByName(hostTable.fields, 'DateText');
    const amountId = getFieldIdByName(hostTable.fields, 'Amount');
    const flagId = getFieldIdByName(hostTable.fields, 'Flag');
    const tagsId = getFieldIdByName(hostTable.fields, 'Tags');
    const tags2Id = getFieldIdByName(hostTable.fields, 'Tags2');

    const withLink = await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTable.id,
      field: {
        type: 'link',
        name: 'SourceLinks',
        options: {
          relationship: 'manyMany',
          foreignTableId: sourceTable.id,
          lookupFieldId: srcPrimaryId,
          isOneWay: true,
        },
      },
    });
    const linkFieldId = getFieldIdByName(withLink.fields, 'SourceLinks');

    const withLookup = await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTable.id,
      field: {
        type: 'lookup',
        name: 'LookupScores',
        options: {
          linkFieldId,
          foreignTableId: sourceTable.id,
          lookupFieldId: srcScoreId,
        },
      },
    });
    const lookupScoresId = getFieldIdByName(withLookup.fields, 'LookupScores');

    const withNoteLink = await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTable.id,
      field: {
        type: 'link',
        name: 'NoteLinks',
        options: {
          relationship: 'manyMany',
          foreignTableId: sourceTable.id,
          lookupFieldId: srcPrimaryId,
          isOneWay: true,
        },
      },
    });
    const noteLinkFieldId = getFieldIdByName(withNoteLink.fields, 'NoteLinks');

    const withLookupNotes = await ctx.createField({
      baseId: ctx.baseId,
      tableId: hostTable.id,
      field: {
        type: 'lookup',
        name: 'LookupNotes',
        options: {
          linkFieldId: noteLinkFieldId,
          foreignTableId: sourceTable.id,
          lookupFieldId: srcSparseNoteId,
        },
      },
    });
    const lookupNotesId = getFieldIdByName(withLookupNotes.fields, 'LookupNotes');

    const createFormula = async (name: string, expression: string) => {
      const updated = await ctx.createField({
        baseId: ctx.baseId,
        tableId: hostTable.id,
        field: {
          type: 'formula',
          name,
          options: {
            expression,
            timeZone: 'UTC',
          },
        },
      });
      return getFieldIdByName(updated.fields, name);
    };

    const fValue = await createFormula('f_value', `VALUE({${currencyId}})`);
    const fDtParse = await createFormula(
      'f_dt_parse',
      `DATETIME_PARSE({${dateTextId}}, "D/M/YYYY H:m:s")`
    );
    const fTText = await createFormula('f_t_text', `T({${titleId}})`);
    const fTNum = await createFormula('f_t_num', `T({${amountId}})`);
    const fTBool = await createFormula('f_t_bool', `T({${flagId}})`);
    const fCount = await createFormula(
      'f_count',
      `COUNT({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScoresId}})`
    );
    const fCountA = await createFormula(
      'f_counta',
      `COUNTA({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScoresId}})`
    );
    const fCountAll = await createFormula(
      'f_countall',
      `COUNTALL({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScoresId}})`
    );
    const fArrayJoin = await createFormula('f_array_join', `ARRAY_JOIN({${tagsId}}, "; ")`);
    const fArrayUnique = await createFormula(
      'f_array_unique',
      `ARRAY_UNIQUE({${tagsId}}, {${tags2Id}})`
    );
    const fArrayFlatten = await createFormula(
      'f_array_flatten',
      `ARRAY_FLATTEN({${tagsId}}, {${tags2Id}})`
    );
    const fArrayCompact = await createFormula('f_array_compact', `ARRAY_COMPACT({${tagsId}})`);
    const fLookupNotesJoined = await createFormula(
      'f_lookup_notes_joined',
      `ARRAY_JOIN({${lookupNotesId}}, "|")`
    );
    const fArrayCompactLookup = await createFormula(
      'f_array_compact_lookup',
      `ARRAY_COMPACT({${lookupNotesId}})`
    );

    const hostRecord = await ctx.createRecord(hostTable.id, {
      [titleId]: 'Teable',
      [currencyId]: '$1,000,000',
      [dateTextId]: '5/3/2024 9:05:07',
      [amountId]: 42,
      [flagId]: true,
      [tagsId]: ['A', 'B'],
      [tags2Id]: ['B', 'C'],
      [linkFieldId]: [{ id: srcRec1.id }, { id: srcRec2.id }],
      [noteLinkFieldId]: [{ id: srcRec1.id }, { id: srcRec3.id }, { id: srcRec2.id }],
    });

    await ctx.drainOutbox(3);

    const rows = await ctx.listRecords(hostTable.id);
    const row = rows.find((r) => r.id === hostRecord.id);
    expect(row).toBeDefined();
    if (!row) return;

    expect(row.fields[fValue]).toBe(1000000);
    expect(new Date(String(row.fields[fDtParse])).toISOString()).toBe('2024-03-05T09:05:07.000Z');
    expect(row.fields[fTText]).toBe('Teable');
    expect(row.fields[fTNum] ?? null).toBeNull();
    expect(row.fields[fTBool] ?? null).toBeNull();
    expect(row.fields[fCount]).toBe(3);
    expect(row.fields[fCountA]).toBe(5);
    expect(row.fields[fCountAll]).toBe(6);
    expect(row.fields[fArrayJoin]).toBe('A; B');
    expect(row.fields[fArrayUnique]).toEqual(['A', 'B', 'C']);
    expect(row.fields[fArrayFlatten]).toEqual(['A', 'B', 'B', 'C']);
    expect(row.fields[fArrayCompact]).toEqual(['A', 'B']);
    expect(row.fields[fLookupNotesJoined]).toBe('s1||s2');
    expect(row.fields[fArrayCompactLookup]).toEqual(['s1', 's2']);
  });
});
