import type * as OpenApi from '@teable/openapi';
import { cleanup, renderHook } from '@testing-library/react';
import ms from 'ms';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_TAB_CHECK_INTERVAL,
  STALE_TAB_MIN_AGE,
  STALE_TAB_MIN_IDLE,
  STALE_TAB_RELOADED_FOR_KEY,
  useReloadStaleTab,
} from './useReloadStaleTab';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  embedMode: false,
  uploading: false,
  router: { pathname: '', query: {} as Record<string, unknown> },
}));

vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  axios: { get: mocks.get },
}));
vi.mock('@teable/sdk/store/use-attachment-upload-store', () => ({
  useCellAttachmentUploadStore: { getState: () => ({ hasActiveUploads: () => mocks.uploading }) },
}));
vi.mock('next/router', () => ({ useRouter: () => mocks.router }));
vi.mock('./useEmbedMode', () => ({ useEmbedMode: () => mocks.embedMode }));

const TABLE_PAGE = {
  pathname: '/base/[baseId]/[[...slug]]',
  query: { baseId: 'bseTest', slug: ['table', 'tblTest', 'viwTest'] },
};

describe('useReloadStaleTab', () => {
  const reload = vi.fn();
  const serve = (buildVersion?: string) => mocks.get.mockResolvedValue({ data: { buildVersion } });
  const pass = (time: number) => vi.advanceTimersByTimeAsync(time);
  /** Old enough to be checked, and checked twice since. */
  const passLongEnough = () => pass(STALE_TAB_MIN_AGE + STALE_TAB_CHECK_INTERVAL);
  const add = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attributes = {},
    parent: Element = document.body
  ) => {
    const element = document.createElement(tag);
    Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, `${value}`));
    return parent.appendChild(element);
  };
  const setLoadedVersion = (buildVersion?: string) => vi.stubGlobal('__TE__', { buildVersion });
  /** The editor the grid keeps focused for the selected cell; seen only while the cell is edited. */
  const selectCell = (value: string, isEditing = false) => {
    const box = add('div', { style: isEditing ? '' : 'opacity: 0' }, grid);
    const editor = add('input', {}, box);
    editor.value = value;
    editor.focus();
  };
  let grid: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ reload } as unknown as Location);
    reload.mockReset();
    mocks.get.mockReset();
    setLoadedVersion('v1');
    vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(Date.now());
    grid = add('div', { 'data-t-grid-container': '' });
    vi.spyOn(grid, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    mocks.embedMode = false;
    mocks.uploading = false;
    mocks.router = TABLE_PAGE;
    sessionStorage.clear();
    serve('v2');
  });
  afterEach(() => {
    cleanup();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reloads an idle table page a day old once two checks agree on another version', async () => {
    renderHook(() => useReloadStaleTab());
    await pass(STALE_TAB_MIN_AGE - 1);
    expect(mocks.get).not.toHaveBeenCalled();

    await pass(1);
    expect(mocks.get).toHaveBeenCalledWith('/admin/setting/public', {
      params: { clientVersion: 'v1' },
    });
    expect(reload).not.toHaveBeenCalled();

    await pass(STALE_TAB_CHECK_INTERVAL);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads once for a version, and again for the next one', async () => {
    renderHook(() => useReloadStaleTab());
    await passLongEnough();
    await pass(ms('1d'));
    expect(reload).toHaveBeenCalledTimes(1);

    serve('v3');
    await pass(2 * STALE_TAB_CHECK_INTERVAL);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('waits while a release rolls out and the servers disagree', async () => {
    renderHook(() => useReloadStaleTab());
    for (const version of ['v2', 'v1', 'v2', 'v1']) {
      mocks.get.mockResolvedValueOnce({ data: { buildVersion: version } });
    }
    await pass(STALE_TAB_MIN_AGE + 3 * STALE_TAB_CHECK_INTERVAL);
    expect(mocks.get).toHaveBeenCalledTimes(4);
    expect(reload).not.toHaveBeenCalled();
  });

  it('counts the age of the page, not of the table opened last', async () => {
    const { unmount } = renderHook(() => useReloadStaleTab());
    await pass(STALE_TAB_MIN_AGE);
    unmount();
    renderHook(() => useReloadStaleTab());
    await pass(STALE_TAB_MIN_IDLE);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('drops a check whose grid was left before the server answered', async () => {
    const { unmount } = renderHook(() => useReloadStaleTab());
    await pass(STALE_TAB_MIN_AGE);
    let answer = (_: unknown) => {};
    mocks.get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await pass(STALE_TAB_CHECK_INTERVAL);
    unmount();
    renderHook(() => useReloadStaleTab());
    window.dispatchEvent(new Event('pointermove'));
    answer({ data: { buildVersion: 'v2' } });
    await pass(0);
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(STALE_TAB_RELOADED_FOR_KEY)).toBeNull();
  });

  it.each(['pointermove', 'keydown', 'wheel', 'focus'])(
    'waits out the idle time after %s',
    async (type) => {
      renderHook(() => useReloadStaleTab());
      await pass(STALE_TAB_MIN_AGE);
      window.dispatchEvent(new Event(type));
      await pass(STALE_TAB_MIN_IDLE - 1);
      expect(reload).not.toHaveBeenCalled();
      await pass(1);
      expect(reload).toHaveBeenCalledTimes(1);
    }
  );

  it.each<[string, () => void]>([
    ['a cell is selected, its editor out of sight', () => selectCell('one')],
    ['the message box has the focus and is empty', () => add('textarea').focus()],
    [
      'a tab in the background holds text',
      () => (add('textarea', {}, add('div', { style: 'display: none' })).value = 'saved'),
    ],
    [
      'the closed chat holds text',
      () =>
        (add(
          'div',
          { contenteditable: 'true' },
          add('div', { style: 'visibility: hidden' })
        ).textContent = 'saved'),
    ],
    ['a box is ticked', () => (add('input', { type: 'checkbox' }).checked = true)],
    [
      'a closed dialog is still mounted',
      () => add('div', { role: 'dialog', 'data-state': 'closed' }),
    ],
  ])('reloads when %s', async (_case, arrange) => {
    renderHook(() => useReloadStaleTab());
    arrange();
    await passLongEnough();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => void]>([
    ['the version is the same', () => serve('v1')],
    ['the server does not say its version', () => serve(undefined)],
    ['the server does not answer', () => mocks.get.mockRejectedValue(new Error('offline'))],
    ['the page does not know its own version', () => setLoadedVersion(undefined)],
    ['the native app shows the page', () => (mocks.embedMode = true)],
    ['a file is uploading', () => (mocks.uploading = true)],
    ['a dialog is open', () => add('div', { role: 'dialog', 'data-state': 'open' })],
    ['a confirmation is open', () => add('div', { role: 'alertdialog' })],
    ['a new record is not submitted yet', () => add('div', { 'data-keep-tab-open': '' })],
    ['a cell is being edited', () => selectCell('half', true)],
    ['a cell is being emptied', () => selectCell('', true)],
    ['another kind of view is shown', () => grid.remove()],
    [
      'the grid is in a hidden tab',
      () => vi.mocked(grid.getClientRects).mockReturnValue([] as unknown as DOMRectList),
    ],
    [
      'a plugin has the focus',
      () =>
        vi
          .spyOn(document, 'activeElement', 'get')
          .mockReturnValue(document.createElement('iframe')),
    ],
    ['a search is on', () => (add('input', { type: 'search' }).value = 'half')],
    [
      'a text is half typed in a part that is shown inside of a hidden one',
      () =>
        (add(
          'input',
          { style: 'visibility: visible' },
          add('div', { style: 'visibility: hidden' })
        ).value = 'half'),
    ],
    [
      'something in a tab in the background is not saved',
      () => add('div', { 'data-keep-tab-open': '' }, add('div', { style: 'display: none' })),
    ],
    ['a message is half typed', () => (add('textarea').value = 'half')],
    [
      'a message to the chat is half typed',
      () => (add('div', { contenteditable: 'true' }).textContent = 'half'),
    ],
    [
      'an automation is open',
      () =>
        (mocks.router = {
          ...TABLE_PAGE,
          query: { baseId: 'bseTest', slug: ['automation', 'wflTest'] },
        }),
    ],
    [
      'the page is a share',
      () =>
        (mocks.router = { ...TABLE_PAGE, pathname: '/share/[shareId]/base/[baseId]/[[...slug]]' }),
    ],
    [
      'the reload cannot be remembered',
      () =>
        vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
          throw new Error('denied');
        }),
    ],
    [
      'it came back old from a reload for this version',
      () => sessionStorage.setItem(STALE_TAB_RELOADED_FOR_KEY, 'v2'),
    ],
  ])('leaves the page alone when %s', async (_case, arrange) => {
    arrange();
    renderHook(() => useReloadStaleTab());
    await passLongEnough();
    await pass(STALE_TAB_MIN_IDLE);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads once the dialog that held it back is closed', async () => {
    const dialog = add('div', { role: 'dialog', 'data-state': 'open' });
    renderHook(() => useReloadStaleTab());
    await passLongEnough();
    expect(reload).not.toHaveBeenCalled();
    dialog.dataset.state = 'closed';
    await pass(STALE_TAB_CHECK_INTERVAL);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
