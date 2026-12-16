import { fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { describe, expect, it, vi } from 'vitest';
import type * as I18n from '../../../context/app/i18n';
import type { LinkField, Record as RecordInstance } from '../../../model';
import type { IEditorProps } from '../../grid/components';
import { GridLinkEditor } from './GridLinkEditor';

vi.mock('../../../context/app/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof I18n>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../editor/link/EditorMain', () => ({
  LinkEditorMain: () => (
    <>
      <input aria-label="search" />
      {createPortal(<input aria-label="dialog" />, document.body)}
    </>
  ),
}));
vi.mock('../../expand-record', () => ({
  ExpandRecorder: () => null,
  ExpandRecordModel: { Modal: 'modal' },
}));

const setup = () => {
  const setEditing = vi.fn();
  const onGridKeyDown = vi.fn();
  render(
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div onKeyDown={onGridKeyDown}>
      <GridLinkEditor
        {...({
          rect: { x: 0, y: 0, width: 100, height: 32, editorId: 'editor' },
          isEditing: true,
          setEditing,
        } as unknown as IEditorProps)}
        field={{ id: 'fldLink', options: { foreignTableId: 'tblForeign' } } as LinkField}
        record={{ id: 'recHost', getCellValue: () => undefined } as unknown as RecordInstance}
      />
    </div>
  );
  return { setEditing, onGridKeyDown };
};

describe('GridLinkEditor', () => {
  it('closes on Escape pressed in its search box, keeping the key from the grid', () => {
    const { setEditing, onGridKeyDown } = setup();

    fireEvent.keyDown(screen.getByLabelText('search'), { key: 'Escape' });

    expect(setEditing.mock.calls).toEqual([[false]]);
    expect(onGridKeyDown).not.toHaveBeenCalled();
  });

  it('stays open for an Escape that belongs to an IME or to a dialog opened from it', () => {
    const { setEditing } = setup();

    fireEvent.keyDown(screen.getByLabelText('search'), { key: 'Escape', isComposing: true });
    fireEvent.keyDown(screen.getByLabelText('dialog'), { key: 'Escape' });

    expect(setEditing).not.toHaveBeenCalled();
  });
});
