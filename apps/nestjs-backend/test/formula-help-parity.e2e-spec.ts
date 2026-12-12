/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import type { IFieldRo, ILinkFieldOptionsRo, ILookupOptionsRo } from '@teable/core';
import { Colors, FieldKeyType, FieldType, Relationship } from '@teable/core';
import {
  createField,
  createRecords,
  createTable,
  getRecord,
  initApp,
  permanentDeleteTable,
  updateRecord,
} from './utils/init-app';

describe.each(['false', 'true'])('Formula help parity (FORCE_V2_ALL=%s)', (forceV2) => {
  let app: INestApplication;
  const baseId = globalThis.testConfig.baseId;
  let previousForceV2All: string | undefined;
  let previousComputedMode: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    previousComputedMode = process.env.V2_COMPUTED_UPDATE_MODE;
    process.env.FORCE_V2_ALL = forceV2;
    if (forceV2 === 'true') {
      process.env.V2_COMPUTED_UPDATE_MODE = 'sync';
    }
    const appCtx = await initApp();
    app = appCtx.app;
  });

  afterAll(async () => {
    if (previousForceV2All === undefined) {
      delete process.env.FORCE_V2_ALL;
    } else {
      process.env.FORCE_V2_ALL = previousForceV2All;
    }
    if (previousComputedMode === undefined) {
      delete process.env.V2_COMPUTED_UPDATE_MODE;
    } else {
      process.env.V2_COMPUTED_UPDATE_MODE = previousComputedMode;
    }
    await app.close();
  });

  it('evaluates all literal help-parity formulas accurately', async () => {
    let tableId: string | undefined;

    try {
      const table = await createTable(baseId, {
        name: `formula-help-parity-literals-${forceV2}`,
        fields: [{ name: 'Name', type: FieldType.SingleLineText }],
        records: [],
      });
      tableId = table.id;

      const cases = [
        { name: 'ceiling_pos', expression: 'CEILING(2.49, 1)', expected: 2.5, kind: 'float' },
        {
          name: 'ceiling_neg_249',
          expression: 'CEILING(2.49, -1)',
          expected: 10,
          kind: 'exact',
        },
        {
          name: 'ceiling_neg_places',
          expression: 'CEILING(123, -1)',
          expected: 130,
          kind: 'exact',
        },
        { name: 'floor_pos', expression: 'FLOOR(2.49, 1)', expected: 2.4, kind: 'float' },
        { name: 'floor_neg_249', expression: 'FLOOR(2.49, -1)', expected: 0, kind: 'exact' },
        { name: 'floor_neg', expression: 'FLOOR(-2.41, 1)', expected: -2.5, kind: 'float' },
        { name: 'even_pos', expression: 'EVEN(0.1)', expected: 2, kind: 'exact' },
        { name: 'even_neg', expression: 'EVEN(-0.1)', expected: -2, kind: 'exact' },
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
        {
          name: 'week_starts_sunday',
          expression: 'IS_AFTER("2024-05-05", "2024-05-04", "week")',
          expected: true,
          kind: 'exact',
        },
        {
          name: 'monday_same_week',
          expression: 'IS_BEFORE("2023-12-31", "2024-01-01", "week")',
          expected: false,
          kind: 'exact',
        },
        {
          name: 'saturday_and_sunday_different_weeks',
          expression: 'IS_SAME("2024-05-04", "2024-05-05", "week")',
          expected: false,
          kind: 'exact',
        },
        {
          name: 'new_year_same_week',
          expression: 'IS_SAME("2023-12-31", "2024-01-01", "week")',
          expected: true,
          kind: 'exact',
        },
        { name: 't_text', expression: 'T("Hello")', expected: 'Hello', kind: 'exact' },
        { name: 't_num', expression: 'T(100)', expected: null, kind: 'null' },
        {
          name: 'find_miss_start',
          expression: 'FIND("x", "Hello", 2)',
          expected: 0,
          kind: 'exact',
        },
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
        { name: 'mid_codepoint', expression: 'MID("😀A", 2, 1)', expected: 'A', kind: 'exact' },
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
        const created = await createField(tableId, {
          name: c.name,
          type: FieldType.Formula,
          options: {
            expression: c.expression,
            timeZone: 'UTC',
          },
        });
        fieldIds.set(c.name, created.id);
      }

      const primaryId = table.fields[0].id;
      const { records } = await createRecords(tableId, {
        fieldKeyType: FieldKeyType.Id,
        records: [{ fields: { [primaryId]: 'row-1' } }],
      });

      const record = await getRecord(tableId, records[0].id);
      for (const c of cases) {
        const val = record.fields[fieldIds.get(c.name)!];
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
    } finally {
      if (tableId) {
        await permanentDeleteTable(baseId, tableId);
      }
    }
  });

  it('backfills formatted dates, unary counts, and rounding across mixed rows', async () => {
    const table = await createTable(baseId, {
      name: `formula-parity-backfill-${forceV2}`,
      fields: [
        { name: 'Date text', type: FieldType.SingleLineText },
        { name: 'Amount', type: FieldType.Number },
        { name: 'Places', type: FieldType.Number },
      ],
      records: [],
    });

    try {
      const [date, amount, places] = table.fields;
      const { records } = await createRecords(table.id, {
        fieldKeyType: FieldKeyType.Id,
        records: [
          { fields: { [date.id]: '29 Feb 2024 +08:30', [amount.id]: 2.49 } },
          { fields: { [date.id]: '31 Feb 2024 +0530', [places.id]: 1 } },
          { fields: { [date.id]: '1 Jan 2024 -08', [amount.id]: 0 } },
        ],
      });
      const formula = (name: string, expression: string) =>
        createField(table.id, {
          type: FieldType.Formula,
          name,
          options: { expression, timeZone: 'UTC' },
        });
      const z = await formula('Parsed Z', `DATETIME_PARSE({${date.id}}, "D MMM YYYY Z")`);
      const zz = await formula('Parsed ZZ', `DATETIME_PARSE({${date.id}}, "D MMM YYYY ZZ")`);
      const count = await formula('Numeric count', `COUNT(-{${amount.id}})`);
      const ceiling = await formula('Ceiling', `CEILING({${amount.id}}, {${places.id}})`);

      const expected = [
        ['2024-02-28T15:30:00.000Z', 1, 3],
        ['2024-03-01T18:30:00.000Z', 0, null],
        ['2024-01-01T08:00:00.000Z', 1, 0],
      ] as const;
      for (const [index, record] of records.entries()) {
        const { fields } = await getRecord(table.id, record.id);
        const [timestamp, numericCount, rounded] = expected[index];
        for (const parsed of [z, zz]) {
          expect(new Date(String(fields[parsed.id])).toISOString()).toBe(timestamp);
        }
        expect(fields[count.id]).toBe(numericCount);
        expect(fields[ceiling.id] ?? null).toBe(rounded);
      }
    } finally {
      await permanentDeleteTable(baseId, table.id);
    }
  });

  it('keeps ISO time and isolates invalid months during backfill, batch insert, and edit', async () => {
    const table = await createTable(baseId, {
      name: `formula-iso-month-${forceV2}`,
      fields: [
        { name: 'With offset', type: FieldType.SingleLineText },
        { name: 'Without offset', type: FieldType.SingleLineText },
      ],
      records: [],
    });
    try {
      const [zoned, local] = table.fields;
      const input = (date: string, offset: string) => ({
        fields: { [zoned.id]: `${date}${offset}`, [local.id]: date },
      });
      const insert = (...records: { fields: Record<string, string> }[]) =>
        createRecords(table.id, { fieldKeyType: FieldKeyType.Id, records });
      const existing = await insert(
        input('2024-13-01T10:00:00', 'Z'),
        input('2024-03-01T10:00:00', '-0500')
      );
      const parse = (field: string, format: string) =>
        createField(table.id, {
          name: format,
          type: FieldType.Formula,
          options: { expression: `DATETIME_PARSE({${field}}, "${format}")`, timeZone: 'UTC' },
        });
      const withOffset = await parse(zoned.id, 'YYYY-MM-DDTHH:mm:ssZ');
      const withoutOffset = await parse(local.id, 'YYYY-MM-DDTHH:mm:ss');
      const parsed = async (id: string) => {
        const { fields } = await getRecord(table.id, id);
        return [fields[withOffset.id] ?? null, fields[withoutOffset.id] ?? null];
      };
      expect(await parsed(existing.records[0].id)).toEqual([null, null]);
      expect(await parsed(existing.records[1].id)).toEqual([
        '2024-03-01T15:00:00.000Z',
        '2024-03-01T10:00:00.000Z',
      ]);

      const added = await insert(
        input('2024-00-01T10:00:00', 'Z'),
        input('2024-01-15T10:00:00', '+08:00')
      );
      expect(await parsed(added.records[0].id)).toEqual([null, null]);
      expect(await parsed(added.records[1].id)).toEqual([
        '2024-01-15T02:00:00.000Z',
        '2024-01-15T10:00:00.000Z',
      ]);
      await updateRecord(table.id, added.records[1].id, {
        fieldKeyType: FieldKeyType.Id,
        record: input('2024-13-01T10:00:00', 'Z'),
      });
      expect(await parsed(added.records[1].id)).toEqual([null, null]);
    } finally {
      await permanentDeleteTable(baseId, table.id);
    }
  });

  it('evaluates field references for VALUE, DATETIME_PARSE, T, COUNT*, and ARRAY_*', async () => {
    let sourceTableId: string | undefined;
    let hostTableId: string | undefined;

    try {
      const sourceTable = await createTable(baseId, {
        name: `formula-help-parity-source-${forceV2}`,
        fields: [
          { name: 'Item', type: FieldType.SingleLineText },
          { name: 'Score', type: FieldType.Number },
        ],
        records: [],
      });
      sourceTableId = sourceTable.id;

      const srcPrimaryId = sourceTable.fields.find((f) => f.name === 'Item')!.id;
      const srcScoreId = sourceTable.fields.find((f) => f.name === 'Score')!.id;
      const sparseNoteField = await createField(sourceTableId, {
        name: 'SparseNote',
        type: FieldType.Formula,
        options: {
          expression: `SUBSTITUTE({${srcPrimaryId}}, "s3", "")`,
        },
      });
      const srcSparseNoteId = sparseNoteField.id;

      const srcRecords = await createRecords(sourceTableId, {
        fieldKeyType: FieldKeyType.Id,
        records: [
          { fields: { [srcPrimaryId]: 's1', [srcScoreId]: 10 } },
          { fields: { [srcPrimaryId]: 's2', [srcScoreId]: 20 } },
          { fields: { [srcPrimaryId]: 's3' } },
        ],
      });

      const hostTable = await createTable(baseId, {
        name: `formula-help-parity-host-${forceV2}`,
        fields: [
          { name: 'Title', type: FieldType.SingleLineText },
          { name: 'CurrencyText', type: FieldType.SingleLineText },
          { name: 'DateText', type: FieldType.SingleLineText },
          { name: 'Amount', type: FieldType.Number },
          { name: 'Flag', type: FieldType.Checkbox },
          {
            name: 'Tags',
            type: FieldType.MultipleSelect,
            options: {
              choices: [
                { name: 'A', color: Colors.Blue },
                { name: 'B', color: Colors.Green },
                { name: 'C', color: Colors.Red },
              ],
            },
          },
          {
            name: 'Tags2',
            type: FieldType.MultipleSelect,
            options: {
              choices: [
                { name: 'B', color: Colors.Green },
                { name: 'C', color: Colors.Red },
              ],
            },
          },
        ],
        records: [],
      });
      hostTableId = hostTable.id;

      const byName = new Map(hostTable.fields.map((f) => [f.name, f.id]));
      const titleId = byName.get('Title')!;
      const currencyId = byName.get('CurrencyText')!;
      const dateTextId = byName.get('DateText')!;
      const amountId = byName.get('Amount')!;
      const flagId = byName.get('Flag')!;
      const tagsId = byName.get('Tags')!;
      const tags2Id = byName.get('Tags2')!;

      const linkField = await createField(hostTableId, {
        name: 'SourceLinks',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: sourceTableId,
        } as ILinkFieldOptionsRo,
      } as IFieldRo);

      const lookupScores = await createField(hostTableId, {
        name: 'LookupScores',
        type: FieldType.Number,
        isLookup: true,
        lookupOptions: {
          foreignTableId: sourceTableId,
          linkFieldId: linkField.id,
          lookupFieldId: srcScoreId,
        } as ILookupOptionsRo,
      } as IFieldRo);

      const noteLinkField = await createField(hostTableId, {
        name: 'NoteLinks',
        type: FieldType.Link,
        options: {
          relationship: Relationship.ManyMany,
          foreignTableId: sourceTableId,
          isOneWay: true,
        } as ILinkFieldOptionsRo,
      } as IFieldRo);

      const lookupNotes = await createField(hostTableId, {
        name: 'LookupNotes',
        type: FieldType.Formula,
        isLookup: true,
        lookupOptions: {
          foreignTableId: sourceTableId,
          linkFieldId: noteLinkField.id,
          lookupFieldId: srcSparseNoteId,
        } as ILookupOptionsRo,
      } as IFieldRo);

      const formulas = {
        valueCurrency: await createField(hostTableId, {
          name: 'f_value',
          type: FieldType.Formula,
          options: { expression: `VALUE({${currencyId}})` },
        }),
        parseDate: await createField(hostTableId, {
          name: 'f_dt_parse',
          type: FieldType.Formula,
          options: {
            expression: `DATETIME_PARSE({${dateTextId}}, "D/M/YYYY H:m:s")`,
            timeZone: 'UTC',
          },
        }),
        tText: await createField(hostTableId, {
          name: 'f_t_text',
          type: FieldType.Formula,
          options: { expression: `T({${titleId}})` },
        }),
        tNum: await createField(hostTableId, {
          name: 'f_t_num',
          type: FieldType.Formula,
          options: { expression: `T({${amountId}})` },
        }),
        tBool: await createField(hostTableId, {
          name: 'f_t_bool',
          type: FieldType.Formula,
          options: { expression: `T({${flagId}})` },
        }),
        countMixed: await createField(hostTableId, {
          name: 'f_count',
          type: FieldType.Formula,
          options: {
            expression: `COUNT({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScores.id}})`,
          },
        }),
        countAMixed: await createField(hostTableId, {
          name: 'f_counta',
          type: FieldType.Formula,
          options: {
            expression: `COUNTA({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScores.id}})`,
          },
        }),
        countAllMixed: await createField(hostTableId, {
          name: 'f_countall',
          type: FieldType.Formula,
          options: {
            expression: `COUNTALL({${tagsId}}, {${flagId}}, {${amountId}}, {${lookupScores.id}})`,
          },
        }),
        arrayJoin: await createField(hostTableId, {
          name: 'f_array_join',
          type: FieldType.Formula,
          options: { expression: `ARRAY_JOIN({${tagsId}}, "; ")` },
        }),
        arrayUnique: await createField(hostTableId, {
          name: 'f_array_unique',
          type: FieldType.Formula,
          options: { expression: `ARRAY_UNIQUE({${tagsId}}, {${tags2Id}})` },
        }),
        arrayFlatten: await createField(hostTableId, {
          name: 'f_array_flatten',
          type: FieldType.Formula,
          options: { expression: `ARRAY_FLATTEN({${tagsId}}, {${tags2Id}})` },
        }),
        arrayCompact: await createField(hostTableId, {
          name: 'f_array_compact',
          type: FieldType.Formula,
          options: { expression: `ARRAY_COMPACT({${tagsId}})` },
        }),
        lookupNotesJoined: await createField(hostTableId, {
          name: 'f_lookup_notes_joined',
          type: FieldType.Formula,
          options: { expression: `ARRAY_JOIN({${lookupNotes.id}}, "|")` },
        }),
        arrayCompactLookup: await createField(hostTableId, {
          name: 'f_array_compact_lookup',
          type: FieldType.Formula,
          options: { expression: `ARRAY_COMPACT({${lookupNotes.id}})` },
        }),
      };

      const hostRecords = await createRecords(hostTableId, {
        fieldKeyType: FieldKeyType.Id,
        typecast: true,
        records: [
          {
            fields: {
              [titleId]: 'Teable',
              [currencyId]: '$1,000,000',
              [dateTextId]: '5/3/2024 9:05:07',
              [amountId]: 42,
              [flagId]: true,
              [tagsId]: ['A', 'B'],
              [tags2Id]: ['B', 'C'],
              [linkField.id]: [{ id: srcRecords.records[0].id }, { id: srcRecords.records[1].id }],
              [noteLinkField.id]: [
                { id: srcRecords.records[0].id },
                { id: srcRecords.records[2].id },
                { id: srcRecords.records[1].id },
              ],
            },
          },
        ],
      });

      const record = await getRecord(hostTableId, hostRecords.records[0].id);
      expect(record.fields[formulas.valueCurrency.id]).toBe(1000000);
      expect(new Date(String(record.fields[formulas.parseDate.id])).toISOString()).toBe(
        '2024-03-05T09:05:07.000Z'
      );
      expect(record.fields[formulas.tText.id]).toBe('Teable');
      expect(record.fields[formulas.tNum.id] ?? null).toBeNull();
      expect(record.fields[formulas.tBool.id] ?? null).toBeNull();
      expect(record.fields[formulas.countMixed.id]).toBe(3);
      expect(record.fields[formulas.countAMixed.id]).toBe(5);
      expect(record.fields[formulas.countAllMixed.id]).toBe(6);
      expect(record.fields[formulas.arrayJoin.id]).toBe('A; B');
      expect(record.fields[formulas.arrayUnique.id]).toEqual(['A', 'B', 'C']);
      expect(record.fields[formulas.arrayFlatten.id]).toEqual(['A', 'B', 'B', 'C']);
      expect(record.fields[formulas.arrayCompact.id]).toEqual(['A', 'B']);
      expect(record.fields[formulas.lookupNotesJoined.id]).toBe('s1||s2');
      expect(record.fields[formulas.arrayCompactLookup.id]).toEqual(['s1', 's2']);
    } finally {
      if (hostTableId) {
        await permanentDeleteTable(baseId, hostTableId);
      }
      if (sourceTableId) {
        await permanentDeleteTable(baseId, sourceTableId);
      }
    }
  });
});
