import enSdk from '@teable/common-i18n/src/locales/en/sdk.json';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../../context/app/AppContext';
import { SelectEditorMain } from './EditorMain';

const LIST_HEIGHT = 272;

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `MA-${String(from + i).padStart(2, '0')}`);

const renderEditor = (labels: string[], isMultiple: boolean) => {
  const onChange = vi.fn();
  render(
    <AppContext.Provider value={{ locale: enSdk, lang: 'en' }}>
      <SelectEditorMain
        options={labels.map((label) => ({ label, value: label }))}
        isMultiple={isMultiple}
        onChange={onChange}
      />
    </AppContext.Provider>
  );
  return { onChange, input: screen.getByPlaceholderText(enSdk.common.search.placeholder) };
};

const scrollListTo = async (scrollTop: number, visibleLabel: string) => {
  const list = screen.getByRole('listbox');
  list.scrollTop = scrollTop;
  fireEvent.scroll(list);
  await waitFor(() => expect(screen.getByText(visibleLabel)).toBeInTheDocument());
};

describe('SelectEditorMain search in a scrolled list', () => {
  beforeEach(() => {
    // happy-dom has no layout; the virtual list renders what fits in this height
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(LIST_HEIGHT);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Every option matches, so the number of results stays the same
  const labels = [...numbered(1, 14), 'MA', ...numbered(15, 23)];

  it.each([
    { isMultiple: false, selected: 'MA' },
    { isMultiple: true, selected: ['MA'] },
  ])('picks the closest option on Enter when isMultiple=$isMultiple', async (testCase) => {
    const { onChange, input } = renderEditor(labels, testCase.isMultiple);
    await scrollListTo(496, 'MA-23');

    fireEvent.change(input, { target: { value: 'MA' } });

    expect(screen.getByRole('listbox').scrollTop).toBe(0);
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(/^MA$/);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(testCase.selected);
  });

  it('starts from the top again when the search changes after another scroll', async () => {
    const { onChange, input } = renderEditor(labels, false);
    fireEvent.change(input, { target: { value: 'M' } });
    await scrollListTo(496, 'MA-23');

    fireEvent.change(input, { target: { value: 'MA' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith('MA');
  });

  it('stays where it was scrolled to while options are picked without a search', async () => {
    const { onChange } = renderEditor(labels, true);
    await scrollListTo(496, 'MA-23');

    fireEvent.click(screen.getByText('MA-20'));

    expect(onChange).toHaveBeenCalledWith(['MA-20']);
    expect(screen.getByRole('listbox').scrollTop).toBe(496);
  });
});
