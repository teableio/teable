import { describe, expect, it } from 'vitest';

import type { ITableFieldInput } from '../schemas/field';
import { sourcesFirst } from './restoreFieldOrder';

const [link, amount, other, total, extra] = ['a', 'b', 'c', 'd', 'e'].map(
  (letter) => `fld${letter.repeat(16)}`
) as [string, string, string, string, string];
const tableId = `tbl${'t'.repeat(16)}`;

const number = (id: string) => ({ id, name: id, type: 'number' as const });
const formula = (id: string, expression: string) => ({
  id,
  name: id,
  type: 'formula' as const,
  options: { expression },
});
const ordered = (fields: ReadonlyArray<ITableFieldInput & { readonly id: string }>) =>
  sourcesFirst(fields, (field) => field).map((field) => field.id);

const filter = (fieldId: string, value?: unknown) => ({
  conjunction: 'and' as const,
  filterSet: [{ fieldId, operator: 'isNotEmpty', ...(value === undefined ? {} : { value }) }],
});
const source = { linkFieldId: link, foreignTableId: tableId, lookupFieldId: other };

describe('sourcesFirst', () => {
  it('keeps the given order of fields that do not need each other', () => {
    expect(ordered([number(other), number(amount), formula(total, '1 + 1')])).toEqual([
      other,
      amount,
      total,
    ]);
  });

  it('puts a formula after the fields its expression reads, through other formulas too', () => {
    expect(
      ordered([
        formula(total, `{${extra}} + 1`),
        number(other),
        formula(extra, `{${amount}} * 2 + {${amount}}`),
        number(amount),
      ])
    ).toEqual([amount, extra, total, other]);
  });

  it.each([
    ['the link', { ...source, linkFieldId: amount }],
    ['the field looked up', { ...source, lookupFieldId: amount }],
    ['a field its filter tests', { ...source, filter: filter(amount) }],
    [
      'a field its filter compares with',
      { ...source, filter: filter(extra, { type: 'field', fieldId: amount }) },
    ],
    [
      'a field its filter compares with, as older filters name it',
      {
        ...source,
        filter: {
          conjunction: 'and' as const,
          filterSet: [{ fieldId: extra, operator: 'is', value: amount, isSymbol: true }],
        },
      },
    ],
    [
      'a field of a filter inside its filter',
      {
        ...source,
        filter: { conjunction: 'or' as const, filterSet: [filter(extra), filter(amount)] },
      },
    ],
    ['the field it sorts by', { ...source, sort: { fieldId: amount, order: 'desc' as const } }],
  ])('puts a lookup and a rollup after %s', (_what, reads) => {
    const lookup = { id: total, name: 'Total', type: 'lookup' as const, options: reads };
    const rollup = {
      id: total,
      name: 'Total',
      type: 'rollup' as const,
      options: { expression: 'sum({values})' },
      config: reads,
    };
    expect(ordered([lookup, number(amount)])).toEqual([amount, total]);
    expect(ordered([rollup, number(amount)])).toEqual([amount, total]);
  });

  it.each([
    ['the field looked up', { filter: filter(extra) }, amount],
    ['a field its filter tests', { filter: filter(amount) }, other],
    [
      'the field it sorts by',
      { filter: filter(extra), sort: { fieldId: amount, order: 'asc' as const } },
      other,
    ],
  ])('puts a conditional lookup and rollup after %s', (_what, condition, lookupFieldId) => {
    const reads = { foreignTableId: tableId, lookupFieldId, condition };
    const lookup = { id: total, name: 'Total', type: 'conditionalLookup' as const, options: reads };
    const rollup = {
      id: total,
      name: 'Total',
      type: 'conditionalRollup' as const,
      options: { expression: 'sum({values})' },
      config: reads,
    };
    expect(ordered([lookup, number(amount)])).toEqual([amount, total]);
    expect(ordered([rollup, number(amount)])).toEqual([amount, total]);
  });

  const shows = (lookupFieldId: string, visibleFieldIds: string[]) => ({
    id: link,
    name: `{${amount}}`,
    type: 'link' as const,
    options: {
      relationship: 'manyMany' as const,
      foreignTableId: tableId,
      lookupFieldId,
      visibleFieldIds,
    },
  });

  it('puts a link after the field it shows its records by', () => {
    expect(ordered([shows(amount, []), number(amount)])).toEqual([amount, link]);
  });

  it('leaves a field where it is for what it only mentions', () => {
    // The fields a link lists, and a name, are not needed to create it.
    expect(ordered([shows(other, [amount]), number(amount)])).toEqual([link, amount]);
    // The lookup through it still comes after it.
    const lookup = { id: total, name: 'Total', type: 'lookup' as const, options: source };
    expect(ordered([lookup, shows(other, [total])])).toEqual([link, total]);
  });

  it('puts a field after the link that brings the other half it reads back', () => {
    const half = `fld${'f'.repeat(16)}`;
    const twoWay = { ...shows(other, []), options: { ...shows(other, []).options } };
    Object.assign(twoWay.options, { symmetricFieldId: half });
    const reads = { ...source, linkFieldId: half };
    const lookup = { id: total, name: 'Total', type: 'lookup' as const, options: reads };
    expect(ordered([lookup, twoWay])).toEqual([link, total]);
    expect(ordered([formula(total, `{${half}}`), twoWay])).toEqual([link, total]);

    const where = {
      id: extra,
      name: 'Extra',
      type: 'conditionalRollup' as const,
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: tableId,
        lookupFieldId: other,
        condition: { filter: filter(total) },
      },
    };
    expect(ordered([where, twoWay, lookup])).toEqual([link, total, extra]);
    // One among the fields itself is enough.
    expect(ordered([lookup, twoWay, { ...shows(other, []), id: half }])).toEqual([
      half,
      total,
      link,
    ]);
  });

  it.each([
    ['given first', (reads: object, reader: object) => [reads, reader]],
    ['given last', (reads: object, reader: object) => [reader, reads]],
  ] as const)('takes a text for a text, even the id of a field: the field %s', (_at, pair) => {
    const text = {
      conjunction: 'and' as const,
      filterSet: [
        { fieldId: extra, operator: 'isNot', value: other, isSymbol: false },
        { fieldId: extra, operator: 'isNot', value: other },
        { fieldId: extra, operator: 'isAnyOf', value: [other] },
      ],
    };
    const reader = formula(other, `{${total}} * 2`);
    const withText = [
      {
        id: total,
        name: 'Total',
        type: 'lookup',
        options: { ...source, lookupFieldId: amount, filter: text },
      },
      {
        id: total,
        name: 'Total',
        type: 'rollup',
        options: { expression: 'sum({values})' },
        config: { ...source, lookupFieldId: amount, filter: text },
      },
      {
        id: total,
        name: 'Total',
        type: 'conditionalLookup',
        options: { foreignTableId: tableId, lookupFieldId: amount, condition: { filter: text } },
      },
      formula(total, `{${amount}} & "{${other}}"`),
      { ...number(total), description: `{${other}}`, options: { defaultValue: 1 } },
    ];
    for (const field of withText) {
      expect(ordered(pair(field, reader) as unknown as Parameters<typeof ordered>[0])).toEqual([
        total,
        other,
      ]);
    }
  });

  it('leaves fields whose definition does not parse where they are', () => {
    const broken = [
      formula(total, `{${amount}} +`),
      {
        id: total,
        name: 'Total',
        type: 'conditionalLookup' as const,
        options: {
          foreignTableId: tableId,
          lookupFieldId: other,
          // No operator.
          condition: { filter: { conjunction: 'and' as const, filterSet: [{ fieldId: amount }] } },
        },
      },
    ];
    for (const field of broken) {
      expect(ordered([field, number(amount)])).toEqual([total, amount]);
    }
  });

  it('puts a field after those it needs where they read each other', () => {
    // A rollup can be sorted by a formula over it, and created before that formula.
    const sorted = (by: string) => ({
      id: total,
      name: 'Total',
      type: 'rollup' as const,
      options: { expression: 'sum({values})' },
      config: { ...source, lookupFieldId: amount, sort: { fieldId: by, order: 'asc' as const } },
    });
    const direct = [sorted(other), formula(other, `{${total}} * 2`)];
    expect(ordered(direct)).toEqual([total, other]);
    expect(ordered([...direct].reverse())).toEqual([total, other]);

    const through = [sorted(extra), formula(extra, `{${other}} + 1`), formula(other, `{${total}}`)];
    expect(ordered(through)).toEqual([total, other, extra]);
    expect(ordered([...through].reverse())).toEqual([total, other, extra]);
    // One outside the circle still comes after all it reads.
    const outside = {
      ...sorted(other),
      id: `fld${'f'.repeat(16)}`,
      config: { ...source, lookupFieldId: amount, filter: filter(total) },
    };
    expect(ordered([outside, ...direct])).toEqual([total, outside.id, other]);
  });

  it('ends at fields that need each other', () => {
    expect(ordered([formula(amount, `{${other}}`), formula(other, `{${amount}}`)])).toHaveLength(2);
    expect(ordered([formula(amount, `{${amount}} + 1`)])).toEqual([amount]);
  });
});
