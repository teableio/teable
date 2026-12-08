import { FieldType } from '@teable/core';
import { describe, expect, it } from 'vitest';
import { isSameReferenceReadSurface } from './reference-read-surface';

const filterOn = (fieldId: string) => ({
  conjunction: 'and',
  filterSet: [{ fieldId, operator: 'isNotEmpty', value: null }],
});

const lookup = {
  type: FieldType.Number,
  isLookup: true,
  options: { formatting: { type: 'decimal', precision: 2 } },
  lookupOptions: {
    foreignTableId: 'tblPayroll',
    linkFieldId: 'fldLead',
    lookupFieldId: 'fldSalary',
    relationship: 'manyOne',
    fkHostTableName: 'bseA.junction',
  },
};

const rollup = {
  type: FieldType.Rollup,
  options: { expression: 'countall({values})', formatting: { type: 'decimal', precision: 0 } },
  lookupOptions: {
    foreignTableId: 'tblPayroll',
    linkFieldId: 'fldLead',
    lookupFieldId: 'fldSalary',
  },
};

const link = {
  type: FieldType.Link,
  options: {
    foreignTableId: 'tblPayroll',
    lookupFieldId: 'fldName',
    relationship: 'manyMany',
    fkHostTableName: 'bseA.junction',
    symmetricFieldId: 'fldBack',
  },
};

describe('isSameReferenceReadSurface', () => {
  it('ignores a rename, formatting and the link bookkeeping a lookup copies', () => {
    expect(
      isSameReferenceReadSurface(lookup, {
        ...lookup,
        name: 'Renamed',
        options: { formatting: { type: 'decimal', precision: 0 } },
        lookupOptions: { ...lookup.lookupOptions, relationship: 'manyMany', fkHostTableName: 'x' },
      } as typeof lookup)
    ).toBe(true);
    expect(
      isSameReferenceReadSurface(rollup, {
        ...rollup,
        options: { ...rollup.options, formatting: { type: 'decimal', precision: 2 } },
      })
    ).toBe(true);
    expect(
      isSameReferenceReadSurface(link, {
        ...link,
        options: { ...link.options, relationship: 'manyOne', fkHostTableName: 'y' },
      })
    ).toBe(true);
  });

  it('sees a lookup read another column, other rows or through another link', () => {
    const reads = [
      { ...lookup, lookupOptions: { ...lookup.lookupOptions, lookupFieldId: 'fldSsn' } },
      { ...lookup, lookupOptions: { ...lookup.lookupOptions, linkFieldId: 'fldOther' } },
      { ...lookup, lookupOptions: { ...lookup.lookupOptions, filter: filterOn('fldSsn') } },
      {
        ...lookup,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: 'tblPayroll',
          lookupFieldId: 'fldSalary',
          filter: filterOn('fldSalary'),
        },
      },
    ];
    for (const next of reads) {
      expect(isSameReferenceReadSurface(lookup, next)).toBe(false);
    }
  });

  it('sees a rollup aggregate differently, a lookup become a rollup and a link show another column', () => {
    expect(
      isSameReferenceReadSurface(rollup, {
        ...rollup,
        options: { ...rollup.options, expression: 'array_join({values})' },
      })
    ).toBe(false);
    expect(isSameReferenceReadSurface(lookup, rollup)).toBe(false);
    expect(
      isSameReferenceReadSurface(link, {
        ...link,
        options: { ...link.options, lookupFieldId: 'fldSsn' },
      })
    ).toBe(false);
    expect(
      isSameReferenceReadSurface(link, {
        ...link,
        options: { ...link.options, filter: filterOn('fldSsn') },
      })
    ).toBe(false);
  });

  it('reads stored JSON and the v2 shape the same way', () => {
    expect(
      isSameReferenceReadSurface(
        { ...lookup, lookupOptions: JSON.stringify(lookup.lookupOptions) },
        { ...lookup, lookupOptions: { ...lookup.lookupOptions, filter: null } }
      )
    ).toBe(true);

    const conditionalRollup = {
      type: 'conditionalRollup',
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: 'tblPayroll',
        lookupFieldId: 'fldSalary',
        condition: { filter: filterOn('fldSalary') },
      },
    };
    expect(
      isSameReferenceReadSurface(conditionalRollup, {
        ...conditionalRollup,
        config: {
          ...conditionalRollup.config,
          condition: {
            filter: filterOn('fldSalary'),
            sort: { fieldId: 'fldSalary', order: 'desc' },
            limit: 1,
          },
        },
      })
    ).toBe(false);

    const conditionalLookup = {
      type: FieldType.Number,
      isLookup: true,
      conditionalLookupOptions: {
        foreignTableId: 'tblPayroll',
        lookupFieldId: 'fldSalary',
        condition: { filter: filterOn('fldSalary') },
      },
    };
    expect(
      isSameReferenceReadSurface(conditionalLookup, {
        ...conditionalLookup,
        options: { formatting: { type: 'decimal', precision: 1 } },
      } as typeof conditionalLookup)
    ).toBe(true);
    expect(
      isSameReferenceReadSurface(conditionalLookup, {
        ...conditionalLookup,
        conditionalLookupOptions: {
          ...conditionalLookup.conditionalLookupOptions,
          lookupFieldId: 'fldSsn',
        },
      })
    ).toBe(false);
  });
});
