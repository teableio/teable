import type { i18n as I18n } from 'i18next';
import type { SSRConfig } from 'next-i18next';
import { I18nContext } from 'next-i18next';
import { useContext, useMemo } from 'react';

/** `en|common`: the bundles a store may hold trimmed, kept with the store they describe. */
const trimmedBundles = new WeakMap<I18n, Set<string>>();

/**
 * The server sends the fallback language trimmed down to what the page's own language lacks (see
 * pruneFallbackStore), and next-i18next adds a bundle only where the store has none, so a trimmed
 * bundle is never replaced. Once page props bring that language as their own (the reader chose it
 * in another tab, or the 404 page drew itself in it), the whole bundle goes over the trimmed one:
 * the page then reads in that language instead of showing raw keys.
 *
 * Called in `_app`, under next-i18next's provider, and done while rendering, as next-i18next adds
 * its own bundles: the page below is then drawn with the bundle whole. An effect would be too
 * late for a page that arrives in the language the app is already in, which nothing draws again.
 */
export const useCompleteTrimmedBundles = (translations: SSRConfig['_nextI18Next']) => {
  const { i18n } = useContext(I18nContext);

  useMemo(() => {
    // The server's instances share one store across requests, and none of them holds a trimmed
    // bundle: the store there is read whole from disk.
    if (typeof window === 'undefined' || !translations) return;
    let trimmed = trimmedBundles.get(i18n);
    if (!trimmed) {
      trimmed = new Set();
      trimmedBundles.set(i18n, trimmed);
    }
    const { initialLocale, initialI18nStore } = translations;
    for (const [lng, bundles] of Object.entries(initialI18nStore ?? {})) {
      for (const [ns, bundle] of Object.entries(bundles as Record<string, object>)) {
        const key = `${lng}|${ns}`;
        if (lng !== initialLocale) {
          trimmed.add(key);
        } else if (trimmed.delete(key)) {
          i18n.addResourceBundle(lng, ns, bundle, true, true);
        }
      }
    }
  }, [translations, i18n]);
};
