import { describe, expect, it } from 'vitest';

import { buildTableFromInput } from '../../../core/src/commands/TableInputParser';
import { DotTeaParser } from '../index';

const hostTableId = `tbl${'a'.repeat(16)}`;
const foreignTableId = `tbl${'b'.repeat(16)}`;
const primaryFieldId = `fld${'p'.repeat(16)}`;
const foreignPrimaryFieldId = `fld${'q'.repeat(16)}`;
const linkFieldId = `fld${'l'.repeat(16)}`;
const deletedFieldId = `fld${'z'.repeat(16)}`;

const ring = { type: 'ring', color: 'yellowBright', showValue: true, maxValue: 100 };
const bar = { type: 'bar', color: 'yellowBright' };
const url = { type: 'url' };
const decimal = { type: 'decimal', precision: 2 };
const day = { date: 'YYYY-MM-DD', time: 'None', timeZone: 'utc' };
const deletedSource = { foreignTableId, linkFieldId, lookupFieldId: deletedFieldId };

const importField = (field: Record<string, unknown>) => {
  const structure = DotTeaParser.normalizeStructure({
    tables: [
      {
        id: hostTableId,
        name: 'Host',
        fields: [
          { id: primaryFieldId, type: 'singleLineText', name: 'Name', isPrimary: true },
          {
            id: linkFieldId,
            type: 'link',
            name: 'Link',
            options: {
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: foreignPrimaryFieldId,
              isOneWay: true,
            },
          },
          { id: `fld${'x'.repeat(16)}`, name: 'Subject', type: 'singleLineText', ...field },
        ],
      },
      {
        id: foreignTableId,
        name: 'Foreign',
        fields: [
          { id: foreignPrimaryFieldId, type: 'singleLineText', name: 'Name', isPrimary: true },
        ],
      },
    ],
  });
  const [primary, , subject] = structure.tables[0].fields;
  const built = buildTableFromInput({
    baseId: `bse${'a'.repeat(16)}`,
    tableId: hostTableId,
    name: 'Host',
    fields: [primary, subject],
  } as unknown as Parameters<typeof buildTableFromInput>[0]);
  return { subject, error: built.isErr() ? built.error.message : undefined };
};

describe('dropInapplicableOptions', () => {
  it.each([
    {
      name: 'a lookup of a number shown as a ring',
      field: {
        type: 'number',
        isLookup: true,
        cellValueType: 'number',
        options: { formatting: decimal, showAs: ring },
        lookupOptions: deletedSource,
      },
    },
    {
      name: 'a rollup shown as a ring',
      field: {
        type: 'rollup',
        cellValueType: 'number',
        options: { expression: 'sum({values})', formatting: decimal, showAs: ring },
        lookupOptions: deletedSource,
      },
    },
    {
      name: 'a formula shown as a ring',
      field: {
        type: 'formula',
        cellValueType: 'number',
        options: { expression: `{${deletedFieldId}} * 2`, formatting: decimal, showAs: ring },
      },
    },
    {
      name: 'a lookup of a select with default choices',
      field: {
        type: 'multipleSelect',
        isLookup: true,
        isMultipleCellValue: true,
        cellValueType: 'string',
        options: {
          choices: [{ id: 'choA', name: 'A', color: 'blue' }],
          defaultValue: ['A'],
        },
        lookupOptions: deletedSource,
      },
    },
  ])('imports $name as plain text when its source field was deleted', ({ field }) => {
    const { subject, error } = importField(field);

    expect(error).toBeUndefined();
    expect(subject.type).toBe('singleLineText');
    expect(subject.options).not.toHaveProperty('showAs');
    expect(subject.options).not.toHaveProperty('defaultValue');
  });

  it('keeps the link display of a text lookup but not the default value of its source', () => {
    const { subject, error } = importField({
      type: 'singleLineText',
      isLookup: true,
      cellValueType: 'string',
      options: { showAs: url, defaultValue: 'https://teable.ai' },
      lookupOptions: deletedSource,
    });

    expect(error).toBeUndefined();
    expect(subject).toMatchObject({ type: 'singleLineText', options: { showAs: url } });
    expect(subject.options).not.toHaveProperty('defaultValue');
  });

  it.each([
    { type: 'singleLineText', showAs: ring },
    { type: 'longText', showAs: url },
    { type: 'number', showAs: url },
  ])('drops a display left on a $type field by a type conversion', ({ type, showAs }) => {
    const { subject, error } = importField({ type, options: { showAs } });

    expect(error).toBeUndefined();
    expect(subject.type).toBe(type);
    expect(subject.options).not.toHaveProperty('showAs');
  });

  it.each([
    { type: 'number', formatting: day },
    { type: 'date', formatting: decimal },
    { type: 'createdTime', formatting: decimal },
    { type: 'lastModifiedTime', formatting: decimal },
  ])('drops the formatting of another type left on a $type field', ({ type, formatting }) => {
    const { subject, error } = importField({ type, options: { formatting } });

    expect(error).toBeUndefined();
    expect(subject.type).toBe(type);
    expect(subject.options).not.toHaveProperty('formatting');
  });

  it.each([
    { result: 'number', expression: '1 + 1', options: { showAs: url } },
    { result: 'number', expression: '1 + 1', options: { showAs: bar } },
    { result: 'number', expression: '1 + 1', options: { formatting: day } },
    { result: 'string', expression: '"a"', options: { showAs: ring, formatting: decimal } },
    { result: 'dateTime', expression: 'NOW()', options: { showAs: ring, formatting: decimal } },
    { result: 'boolean', expression: '1 > 2', options: { showAs: url, formatting: decimal } },
  ])('drops $options from a formula with a $result result', ({ result, expression, options }) => {
    const { subject, error } = importField({
      type: 'formula',
      cellValueType: result,
      options: { expression, ...options },
    });

    expect(error).toBeUndefined();
    expect(subject).toMatchObject({ type: 'formula', options: { expression } });
    for (const key of Object.keys(options)) expect(subject.options).not.toHaveProperty(key);
  });

  it.each([
    { type: 'singleLineText', options: { showAs: url, defaultValue: 'a' } },
    { type: 'longText', options: { showAs: { type: 'markdown' } } },
    { type: 'number', options: { formatting: decimal, showAs: ring, defaultValue: 3 } },
    { type: 'number', options: { formatting: { ...day, ...decimal } } },
    { type: 'date', options: { formatting: day } },
    { type: 'createdTime', options: { formatting: day } },
    {
      type: 'formula',
      cellValueType: 'number',
      options: { expression: '1 + 1', formatting: decimal, showAs: ring },
    },
    { type: 'formula', cellValueType: 'string', options: { expression: '"a"', showAs: url } },
    {
      type: 'formula',
      cellValueType: 'dateTime',
      options: { expression: 'NOW()', formatting: day },
    },
  ])('keeps the options a $type field can take: $options', (field) => {
    const { subject, error } = importField(field);

    expect(error).toBeUndefined();
    expect(subject.options).toEqual(field.options);
  });

  it('still reports formatting that no result type accepts', () => {
    const { error } = importField({
      type: 'formula',
      cellValueType: 'number',
      options: { expression: '1 + 1', formatting: { precision: 'two' } },
    });

    expect(error).toContain('Invalid FormulaFormatting');
  });

  it.each([
    { type: 'number', formatting: { precision: 'two' }, message: 'Invalid NumberFormatting' },
    { type: 'date', formatting: { date: 1 }, message: 'Invalid DateTimeFormatting' },
  ])('still reports malformed formatting on a $type field', ({ type, formatting, message }) => {
    expect(importField({ type, options: { formatting } }).error).toContain(message);
  });
});
