import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('@sentry/nextjs', () => sentry);

// The page reads in English, of which the store holds the trimmed bundle of `common` alone.
const store: Record<string, Record<string, object>> = { en: { common: { onlyInEnglish: 'x' } } };
/** `ns:key`s the page can read again by the time their window closes. */
const readable = new Set<string>();
vi.mock('next-i18next', () => ({
  i18n: {
    language: 'en',
    languages: ['en'],
    exists: (key: string) => readable.has(key),
    hasResourceBundle: (lng: string, ns: string) => Boolean(store[lng]?.[ns]),
    getResourceBundle: (lng: string, ns: string) => store[lng]?.[ns],
  },
}));
const route = '/base/[baseId]/[[...slug]]';
vi.mock('next/router', () => ({
  default: {
    router: {
      route,
      components: { [route]: { props: { pageProps: { _nextI18Next: { initialLocale: 'zh' } } } } },
    },
  },
}));

/** The module keeps what it saw for as long as the document lives: each test starts a new one. */
const load = async () => {
  vi.resetModules();
  const { noteRawKey, RAW_KEYS_TO_REPORT, RAW_KEYS_WINDOW_MS } = await import('./reportRawKeys');
  return {
    RAW_KEYS_TO_REPORT,
    /** i18next found no text for the key: the reader sees the key. */
    raw: (ns: string, key: string) => noteRawKey(['en'], ns, key, key, false, {}),
    withDefault: (ns: string, key: string, text: string) =>
      noteRawKey(['en'], ns, key, text, false, {}),
    plural: (ns: string, key: string) => {
      noteRawKey(['en'], ns, `${key}_one`, key, false, { count: 1 });
      noteRawKey(['en'], ns, `${key}_other`, key, false, { count: 1 });
    },
    closeWindow: () => vi.advanceTimersByTime(RAW_KEYS_WINDOW_MS),
  };
};

describe('noteRawKey', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentry.captureMessage.mockReset();
    readable.clear();
  });
  afterEach(() => vi.useRealTimers());

  it('reports a page gone raw once, with what the store holds of it', async () => {
    const { raw, closeWindow, RAW_KEYS_TO_REPORT } = await load();
    for (let index = 0; index < RAW_KEYS_TO_REPORT; index++) raw('common', `actions.item${index}`);
    raw('table', 'view.addRecord');
    // A label drawn again is the same key.
    raw('table', 'view.addRecord');
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    closeWindow();

    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage).toHaveBeenCalledWith('Page shows raw translation keys', {
      level: 'error',
      tags: { route, language: 'en' },
      extra: expect.objectContaining({
        rawKeys: RAW_KEYS_TO_REPORT + 1,
        sample: expect.arrayContaining(['common:actions.item0']),
        languages: ['en'],
        // The page's own props were Chinese: the language changed under it.
        pageLocale: 'zh',
        bundles: { common: { en: 1 }, table: { en: null } },
      }),
    });

    for (let index = 0; index < RAW_KEYS_TO_REPORT; index++) raw('space', `later.item${index}`);
    closeWindow();
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('leaves a string or two missing from the locale files alone, window after window', async () => {
    const { raw, closeWindow, RAW_KEYS_TO_REPORT } = await load();
    for (let window = 0; window < 3; window++) {
      for (let index = 0; index < RAW_KEYS_TO_REPORT - 1; index++) {
        raw('common', `window${window}.item${index}`);
      }
      closeWindow();
    }
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('passes over keys that read again by the time the window closes', async () => {
    const { raw, closeWindow, RAW_KEYS_TO_REPORT } = await load();
    // The 404 page draws itself in English, then switches back to the language of the reader.
    for (let index = 0; index < RAW_KEYS_TO_REPORT + 5; index++) {
      raw('common', `actions.item${index}`);
      readable.add(`common:actions.item${index}`);
    }
    closeWindow();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('counts a key by what the reader sees: not one with a default text, a counted one once', async () => {
    const { raw, withDefault, plural, closeWindow, RAW_KEYS_TO_REPORT } = await load();
    for (let index = 0; index < RAW_KEYS_TO_REPORT - 1; index++) raw('common', `item${index}`);
    withDefault('common', 'title', 'Untitled');
    closeWindow();
    expect(sentry.captureMessage).not.toHaveBeenCalled();

    for (let index = 0; index < RAW_KEYS_TO_REPORT - 1; index++) raw('common', `item${index}`);
    plural('common', 'rows');
    closeWindow();
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Page shows raw translation keys',
      expect.objectContaining({ extra: expect.objectContaining({ rawKeys: RAW_KEYS_TO_REPORT }) })
    );
  });
});
