import { captureMessage } from '@sentry/nextjs';
import Router from 'next/router';
import type { UserConfig } from 'next-i18next';
import { i18n } from 'next-i18next';

/**
 * How many different keys must come out raw within one window for the page to be reported. A
 * string or two missing from the locale files stays below it: what is looked for is a page whose
 * labels turned into keys, which misses them by the dozen.
 */
export const RAW_KEYS_TO_REPORT = 10;
/** The window: long enough for a page to finish drawing after the first key came out raw. */
export const RAW_KEYS_WINDOW_MS = 2000;
const SAMPLE_SIZE = 10;

/** The keys that came out raw in the open window, as `common:actions.more`, each with its count. */
const rawKeys = new Map<string, number | undefined>();
let windowTimer: ReturnType<typeof setTimeout> | undefined;
/** One report for as long as the document lives: what it says does not change with repeating. */
let reported = false;

/** How many top-level keys the store holds for each language the page reads the namespace in. */
const bundleSizes = (ns: string) =>
  Object.fromEntries(
    (i18n?.languages ?? []).map((lng) => [
      lng,
      i18n?.hasResourceBundle(lng, ns) ? Object.keys(i18n.getResourceBundle(lng, ns)).length : null,
    ])
  );

const closeWindow = () => {
  windowTimer = undefined;
  // A language that switched and switched back (the 404 page draws itself in English first) leaves
  // keys that read again by now: what counts is what the reader is still looking at.
  const keys = [...rawKeys]
    .filter(([key, count]) => !i18n?.exists(key, { count }))
    .map(([key]) => key);
  rawKeys.clear();
  if (keys.length < RAW_KEYS_TO_REPORT) return;
  reported = true;

  const route = Router.router?.route;
  // What the page's own props said: no translations at all, or which language.
  const pageTranslations = route
    ? Router.router?.components[route]?.props?.pageProps?._nextI18Next
    : undefined;
  const namespaces = [...new Set(keys.map((key) => key.slice(0, key.indexOf(':'))))];
  captureMessage('Page shows raw translation keys', {
    level: 'error',
    tags: { route, language: i18n?.language },
    extra: {
      rawKeys: keys.length,
      sample: keys.slice(0, SAMPLE_SIZE),
      language: i18n?.language,
      languages: i18n?.languages,
      documentLanguage: document.documentElement.lang,
      pageLocale: pageTranslations ? pageTranslations.initialLocale : null,
      bundles: Object.fromEntries(
        namespaces.slice(0, SAMPLE_SIZE).map((ns) => [ns, bundleSizes(ns)])
      ),
      buildId: window.__NEXT_DATA__?.buildId,
    },
  });
};

/**
 * i18next's `missingKeyHandler`, for the browser. It is told of every key no language of the page
 * resolved; one that has a default text is left alone, since the reader sees words. Enough keys
 * still raw when their window closes are reported once, with what the store holds, so that the
 * next page gone raw says why.
 */
export const noteRawKey = (
  _lngs: readonly string[],
  ns: string,
  key: string,
  fallbackValue: string,
  _updateMissing: boolean,
  options?: { count?: number }
) => {
  if (reported) return;
  // Without a default text the fallback is the key itself, less the plural suffix of a counted one.
  const raw = key === fallbackValue || key.startsWith(`${fallbackValue}_`);
  if (!raw) return;
  rawKeys.set(`${ns}:${fallbackValue}`, options?.count);
  windowTimer ??= setTimeout(closeWindow, RAW_KEYS_WINDOW_MS);
};

/**
 * The next-i18next config with the report on. Only in the browser: there i18next tells of every
 * key that comes out raw; the server renders with the config as it is.
 */
export const withRawKeyReport = (config: UserConfig): UserConfig =>
  typeof window === 'undefined'
    ? config
    : { ...config, saveMissing: true, missingKeyHandler: noteRawKey };
