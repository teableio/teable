import { CellValueType, DbFieldType, FieldType } from '@teable/core';
import type { IFieldVo } from '@teable/core';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createFieldInstance } from '../../model/field/factory';
import { CellValue } from './CellValue';

const multiValueText = createFieldInstance({
  id: 'fldSites',
  name: 'Sites',
  type: FieldType.SingleLineText,
  dbFieldName: 'sites',
  dbFieldType: DbFieldType.Json,
  cellValueType: CellValueType.String,
  isMultipleCellValue: true,
  options: {},
} as IFieldVo);

const markdownText = createFieldInstance({
  id: 'fldNotes',
  name: 'Notes',
  type: FieldType.LongText,
  dbFieldName: 'notes',
  dbFieldType: DbFieldType.Text,
  cellValueType: CellValueType.String,
  options: { showAs: { type: 'markdown' } },
} as IFieldVo);

describe('CellValue text links', () => {
  it('joins multi-value text before detecting links', () => {
    const { container } = render(
      <CellValue field={multiValueText} value={['https://a.io/1', 'https://b.io/2']} />
    );
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://a.io/1', 'https://b.io/2']);
    expect(container.textContent).toBe('https://a.io/1, https://b.io/2');
  });
});

describe('CellValue markdown preview links', () => {
  it('links the labels of markdown links in the plain preview', () => {
    const { container } = render(
      <CellValue
        field={markdownText}
        value={'- [官网](https://teable.ai)\n  - [https://a.io](https://a.io) https://b.io'}
        plainLongText
      />
    );
    const links = [...container.querySelectorAll('a')].map((a) => [
      a.textContent,
      a.getAttribute('href'),
    ]);
    expect(links).toEqual([
      ['官网', 'https://teable.ai/'],
      ['https://a.io', 'https://a.io/'],
      ['https://b.io', 'https://b.io/'],
    ]);
    expect(container.textContent).toBe('官网 https://a.io https://b.io');
  });
});
