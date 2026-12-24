import type { ILinkFieldOptions } from '@teable/core';
import { Relationship } from '@teable/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type * as I18n from '../../../context/app/i18n';
import { LinkEditor } from './Editor';

const onReset = vi.hoisted(() => vi.fn());

vi.mock('../../../context/app/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof I18n>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./EditorMain', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    LinkEditorMain: forwardRef((_props, ref) => {
      useImperativeHandle(ref, () => ({ onReset }));
      return <input aria-label="search" />;
    }),
  };
});
vi.mock('../../expand-record', () => ({
  ExpandRecorder: () => null,
  isLinkedRecordOpen: () => false,
}));

const openPicker = () => {
  onReset.mockClear();
  render(
    <LinkEditor
      fieldId="fldLink"
      options={
        {
          foreignTableId: 'tblForeign',
          relationship: Relationship.ManyMany,
        } as ILinkFieldOptions
      }
    />
  );
  fireEvent.click(screen.getByRole('button'));
  return screen.getByLabelText('search');
};

describe('LinkEditor dialog', () => {
  it('closes on Escape', () => {
    fireEvent.keyDown(openPicker(), { key: 'Escape', keyCode: 27 });

    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['while composing', { isComposing: true, keyCode: 27 }],
    ['as Safari sends it, after the composition ended', { isComposing: false, keyCode: 229 }],
  ])('leaves an Escape to the IME %s', (_name, init) => {
    fireEvent.keyDown(openPicker(), { key: 'Escape', ...init });

    expect(onReset).not.toHaveBeenCalled();
  });
});
