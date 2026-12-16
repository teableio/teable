import { describe, expect, it } from 'vitest';

import {
  getDegradedDotTeaExportFieldIds,
  normalizeDotTeaExportFieldsForSelfContainedBase,
} from './DotTeaExportFieldNormalizer';
import type { DotTeaExportField } from './DotTeaExportFieldNormalizer';

const baseField = (field: Partial<DotTeaExportField> & Pick<DotTeaExportField, 'id'>) => ({
  name: field.id,
  dbFieldName: field.id,
  createdTime: '2026-01-01T00:00:00.000Z',
  order: 0,
  type: 'singleLineText',
  ...field,
});

describe('normalizeDotTeaExportFieldsForSelfContainedBase', () => {
  it('converts cross-base link fields to single line text', () => {
    const fields = [
      baseField({
        id: 'fldLink',
        type: 'link',
        options: {
          baseId: 'bseForeign',
          foreignTableId: 'tblForeign',
          lookupFieldId: 'fldPrimary',
        },
        isMultipleCellValue: true,
      }),
    ];

    const [field] = normalizeDotTeaExportFieldsForSelfContainedBase(fields);

    expect(field?.type).toBe('singleLineText');
    expect(field?.options).toBeUndefined();
    expect(field?.lookupOptions).toBeUndefined();
    expect(field?.isLookup).toBeUndefined();
    expect(field?.isConditionalLookup).toBeUndefined();
    expect(field?.isMultipleCellValue).toBeUndefined();
  });

  it('converts lookup or rollup fields that depend on cross-base link fields', () => {
    const fields = [
      baseField({
        id: 'fldCrossBaseLink',
        type: 'link',
        options: {
          baseId: 'bseForeign',
          foreignTableId: 'tblForeign',
          lookupFieldId: 'fldPrimary',
        },
      }),
      baseField({
        id: 'fldLookup',
        type: 'lookup',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldCrossBaseLink',
          lookupFieldId: 'fldName',
          foreignTableId: 'tblForeign',
        },
      }),
      baseField({
        id: 'fldRollup',
        type: 'rollup',
        options: {
          linkFieldId: 'fldCrossBaseLink',
          lookupFieldId: 'fldAmount',
          foreignTableId: 'tblForeign',
        },
        lookupOptions: {
          linkFieldId: 'fldCrossBaseLink',
          lookupFieldId: 'fldAmount',
          foreignTableId: 'tblForeign',
        },
      }),
    ];

    const [, lookup, rollup] = normalizeDotTeaExportFieldsForSelfContainedBase(fields);

    expect(lookup?.type).toBe('singleLineText');
    expect(lookup?.dbFieldType).toBe('TEXT');
    expect(lookup?.cellValueType).toBe('string');
    expect(lookup?.lookupOptions).toBeUndefined();
    expect(rollup?.type).toBe('singleLineText');
    expect(rollup?.dbFieldType).toBe('TEXT');
    expect(rollup?.cellValueType).toBe('string');
    expect(rollup?.options).toBeUndefined();
  });

  it('converts direct cross-base conditional fields', () => {
    const fields = [
      baseField({
        id: 'fldConditionalLookup',
        type: 'conditionalLookup',
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          baseId: 'bseForeign',
          foreignTableId: 'tblForeign',
          lookupFieldId: 'fldName',
        },
      }),
      baseField({
        id: 'fldConditionalRollup',
        type: 'conditionalRollup',
        options: {
          baseId: 'bseForeign',
          foreignTableId: 'tblForeign',
          lookupFieldId: 'fldAmount',
        },
      }),
    ];

    const normalized = normalizeDotTeaExportFieldsForSelfContainedBase(fields);

    expect(normalized.map((field) => field.type)).toEqual(['singleLineText', 'singleLineText']);
    expect(normalized.every((field) => field.dbFieldType === 'TEXT')).toBe(true);
    expect(normalized.every((field) => field.cellValueType === 'string')).toBe(true);
    expect(normalized.every((field) => field.options === undefined)).toBe(true);
    expect(normalized.every((field) => field.lookupOptions === undefined)).toBe(true);
  });

  it('preserves cross-base field shape when cross-base export is allowed', () => {
    const fields = [
      baseField({
        id: 'fldLink',
        type: 'link',
        options: {
          baseId: 'bseForeign',
        },
      }),
    ];

    const [field] = normalizeDotTeaExportFieldsForSelfContainedBase(fields, {
      allowCrossBase: true,
    });

    expect(field).toEqual(fields[0]);
    expect(field).not.toBe(fields[0]);
  });

  it('converts relations into omitted same-base tables like cross-base ones', () => {
    const fields = [
      baseField({
        id: 'fldOmittedLink',
        type: 'link',
        options: { foreignTableId: 'tblOmitted', lookupFieldId: 'fldName' },
      }),
      baseField({
        id: 'fldOmittedRollup',
        type: 'rollup',
        lookupOptions: {
          linkFieldId: 'fldOmittedLink',
          lookupFieldId: 'fldAmount',
          foreignTableId: 'tblOmitted',
        },
      }),
      baseField({
        id: 'fldOmittedConditionalLookup',
        type: 'singleLineText',
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: { foreignTableId: 'tblOmitted', lookupFieldId: 'fldName' },
      }),
      baseField({
        id: 'fldKeptLink',
        type: 'link',
        options: { foreignTableId: 'tblKept', lookupFieldId: 'fldName' },
      }),
    ];

    const [link, rollup, conditionalLookup, keptLink] =
      normalizeDotTeaExportFieldsForSelfContainedBase(fields, {
        omittedTableIds: new Set(['tblOmitted']),
      });

    expect(link).toMatchObject({ type: 'singleLineText', exportedAsText: true });
    expect(link?.options).toBeUndefined();
    expect(rollup).toMatchObject({ type: 'singleLineText', dbFieldType: 'TEXT' });
    expect(conditionalLookup).toMatchObject({ type: 'singleLineText', dbFieldType: 'TEXT' });
    expect(conditionalLookup?.isLookup).toBeUndefined();
    expect(keptLink).toEqual(fields[3]);
  });

  it('converts omitted-table relations even when cross-base export is allowed', () => {
    const fields = [
      baseField({
        id: 'fldCrossBaseLink',
        type: 'link',
        options: { baseId: 'bseForeign', foreignTableId: 'tblForeign' },
      }),
      baseField({
        id: 'fldOmittedLink',
        type: 'link',
        options: { foreignTableId: 'tblOmitted' },
      }),
    ];

    const [crossBase, omitted] = normalizeDotTeaExportFieldsForSelfContainedBase(fields, {
      allowCrossBase: true,
      omittedTableIds: new Set(['tblOmitted']),
    });

    expect(crossBase).toEqual(fields[0]);
    expect(omitted?.type).toBe('singleLineText');
  });
});

describe('getDegradedDotTeaExportFieldIds', () => {
  it('lists cross-base links, dependent lookups, and conditional fields', () => {
    const fields = [
      baseField({
        id: 'fldCrossBaseLink',
        type: 'link',
        options: { baseId: 'bseForeign', foreignTableId: 'tblForeign', lookupFieldId: 'fldName' },
      }),
      baseField({
        id: 'fldSameBaseLink',
        type: 'link',
        options: { foreignTableId: 'tblLocal', lookupFieldId: 'fldName' },
      }),
      baseField({
        id: 'fldCrossBaseLookup',
        type: 'lookup',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldCrossBaseLink',
          lookupFieldId: 'fldName',
          foreignTableId: 'tblForeign',
        },
      }),
      baseField({
        id: 'fldSameBaseLookup',
        type: 'lookup',
        isLookup: true,
        lookupOptions: {
          linkFieldId: 'fldSameBaseLink',
          lookupFieldId: 'fldName',
          foreignTableId: 'tblLocal',
        },
      }),
      baseField({
        id: 'fldConditionalRollup',
        type: 'conditionalRollup',
        options: { baseId: 'bseForeign', foreignTableId: 'tblForeign' },
      }),
    ];

    expect([...getDegradedDotTeaExportFieldIds(fields)].sort()).toEqual([
      'fldConditionalRollup',
      'fldCrossBaseLink',
      'fldCrossBaseLookup',
    ]);
  });

  it('degrades nothing when cross-base export is allowed', () => {
    const fields = [
      baseField({
        id: 'fldCrossBaseLink',
        type: 'link',
        options: { baseId: 'bseForeign' },
      }),
    ];

    expect(getDegradedDotTeaExportFieldIds(fields, { allowCrossBase: true }).size).toBe(0);
  });

  it('lists relations into omitted same-base tables', () => {
    const fields = [
      baseField({
        id: 'fldOmittedLink',
        type: 'link',
        options: { foreignTableId: 'tblOmitted' },
      }),
      baseField({
        id: 'fldOmittedRollup',
        type: 'rollup',
        lookupOptions: { linkFieldId: 'fldOmittedLink', foreignTableId: 'tblOmitted' },
      }),
      baseField({
        id: 'fldKeptLink',
        type: 'link',
        options: { foreignTableId: 'tblKept' },
      }),
    ];

    expect(
      [
        ...getDegradedDotTeaExportFieldIds(fields, { omittedTableIds: new Set(['tblOmitted']) }),
      ].sort()
    ).toEqual(['fldOmittedLink', 'fldOmittedRollup']);
  });
});
