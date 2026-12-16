import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as I18n from '../../context/app/i18n';
import { SearchInput } from './SearchInput';

const search = vi.hoisted(() => ({
  fieldId: 'all_fields',
  value: undefined as string | undefined,
  setFieldId: vi.fn(),
  setValue: vi.fn(),
  reset: vi.fn(),
  setHideNotMatchRow: vi.fn(),
}));

vi.mock('../../hooks/use-search', () => ({ useSearch: () => search }));
vi.mock('../../hooks/use-fields', () => ({ useFields: () => [] }));
vi.mock('../../hooks/use-field-static-getter', () => ({ useFieldStaticGetter: () => vi.fn() }));
vi.mock('../../context/app/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof I18n>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const input = () => screen.getByPlaceholderText<HTMLInputElement>('editor.link.searchPlaceholder');
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe('SearchInput', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    search.setValue.mockClear();
  });

  it('searches for the composed text, never for the keystrokes of an IME', () => {
    render(<SearchInput />);
    wait(500);
    search.setValue.mockClear();

    fireEvent.compositionStart(input());
    type('hongshan');
    wait(2000);
    expect(search.setValue).not.toHaveBeenCalled();

    type('红杉');
    fireEvent.compositionEnd(input());
    wait(500);
    expect(search.setValue.mock.calls).toEqual([['红杉']]);
  });

  it('searches again after a composition that focus moving away cut short', () => {
    render(<SearchInput />);
    act(() => input().focus());
    fireEvent.compositionStart(input());
    type('hong');
    act(() => input().blur());
    wait(500);
    search.setValue.mockClear();

    type('teable');
    wait(500);
    expect(search.setValue.mock.calls).toEqual([['teable']]);
  });

  it('takes the focus when it appears, and only then', () => {
    render(<SearchInput focusOnMount />);
    expect(document.activeElement).toBe(input());

    act(() => input().blur());
    wait(0);
    expect(document.activeElement).not.toBe(input());
  });

  it('leaves the focus alone unless asked', () => {
    render(<SearchInput />);
    expect(document.activeElement).not.toBe(input());
  });

  it('drops its undo history once focus moves elsewhere in the page', () => {
    render(<SearchInput />);
    act(() => input().focus());
    type('teable');
    const before = input();
    act(() => input().blur());
    // Removed while the focus is still on its way, it would leave the focus to the dialog around it.
    expect(input()).toBe(before);

    wait(0);
    expect(input()).not.toBe(before);
    expect(input().value).toBe('teable');
  });

  it('stays in place while the window is in the background', () => {
    render(<SearchInput focusOnMount />);
    const before = input();
    // A window losing focus blurs the input but keeps it the active element.
    fireEvent.blur(before);
    wait(0);

    expect(input()).toBe(before);
    expect(document.activeElement).toBe(before);
  });
});
