import { cleanup, render, screen } from '@testing-library/react';
import type { AppProps } from 'next/app';
import type { SSRConfig, UserConfig } from 'next-i18next';
import { appWithTranslation, i18n, useTranslation } from 'next-i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { pruneFallbackI18nStore } from './pruneFallbackStore';
import { useCompleteTrimmedBundles } from './useCompleteTrimmedBundles';

const config = {
  i18n: { defaultLocale: 'en', locales: ['en', 'zh'] },
  fallbackLng: 'en',
  react: { useSuspense: false },
} as UserConfig;

const bundles = {
  en: { common: { name: 'Name' }, table: { addRecord: 'Add record' } },
  zh: { common: { name: '名称' }, table: { addRecord: '添加记录' } },
};
type INamespace = 'common' | 'table';

/** What a page's props carry, as the server sends it: the fallback language trimmed. */
const translations = (initialLocale: 'en' | 'zh', namespaces: INamespace[]) => {
  const of = (lng: 'en' | 'zh') =>
    Object.fromEntries(namespaces.map((ns) => [ns, bundles[lng][ns]]));
  return pruneFallbackI18nStore({
    _nextI18Next: {
      initialLocale,
      initialI18nStore: initialLocale === 'en' ? { en: of('en') } : { zh: of('zh'), en: of('en') },
      ns: namespaces,
      userConfig: null,
    },
  } as SSRConfig);
};

/** A page that reads `common` alone, as a space's page does. */
const SpacePage = () => {
  const { t, i18n } = useTranslation('common');
  return (
    <p data-testid="page" lang={i18n.language}>
      {t('name')}
    </p>
  );
};

/** A page that reads `table` too, as a project's page does. */
const BasePage = () => {
  const { t, i18n } = useTranslation(['common', 'table']);
  const label = t as unknown as (key: string) => string;
  return (
    <p data-testid="page" lang={i18n.language}>
      {label('common:name')} {label('table:addRecord')}
    </p>
  );
};

/** `_app` as the apps have it: next-i18next's own wrapper, around an app that calls the hook. */
const App = appWithTranslation(({ Component, pageProps }: AppProps<SSRConfig>) => {
  useCompleteTrimmedBundles(pageProps._nextI18Next);
  return <Component {...pageProps} />;
}, config);

const router = { route: '/base/[baseId]/[[...slug]]' } as AppProps['router'];
const app = (Component: AppProps['Component'], pageProps: SSRConfig) => (
  <App Component={Component} pageProps={pageProps} router={router} />
);

describe('useCompleteTrimmedBundles', () => {
  afterEach(() => {
    cleanup();
    // Outside a browser next-i18next keeps one store for every app it mounts: without this a
    // bundle one test completed would still be whole in the next.
    for (const lng of ['en', 'zh']) {
      for (const ns of ['common', 'table']) i18n?.removeResourceBundle(lng, ns);
    }
  });

  it('reads in a language in full once it becomes the page own, though it first came trimmed', () => {
    const { rerender } = render(app(BasePage, translations('zh', ['common', 'table'])));
    expect(screen.getByTestId('page')).toHaveTextContent('名称 添加记录');

    // The reader chose English in another tab: the next page comes in English.
    rerender(app(BasePage, translations('en', ['common', 'table'])));
    const page = screen.getByTestId('page');
    expect(page).toHaveAttribute('lang', 'en');
    expect(page).toHaveTextContent('Name Add record');
  });

  it('completes a bundle that comes back after the language has already changed', () => {
    const { rerender } = render(app(BasePage, translations('zh', ['common', 'table'])));
    // The language changes on a page that brings `common` alone: `table` stays trimmed.
    rerender(app(SpacePage, translations('en', ['common'])));
    expect(screen.getByTestId('page')).toHaveTextContent('Name');

    // Back on a page that reads `table`, in the same language: nothing changes the language
    // again, so the bundle has to be whole before the page draws.
    rerender(app(BasePage, translations('en', ['common', 'table'])));
    expect(screen.getByTestId('page')).toHaveTextContent('Name Add record');
  });
});
