import { cleanup, render, screen } from '@testing-library/react';
import type { AppProps } from 'next/app';
import type { SSRConfig, UserConfig } from 'next-i18next';
import { appWithTranslation, useTranslation } from 'next-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RAW_KEYS_TO_REPORT, RAW_KEYS_WINDOW_MS, withRawKeyReport } from './reportRawKeys';

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('@sentry/nextjs', () => sentry);

const config = {
  i18n: { defaultLocale: 'en', locales: ['en', 'zh'] },
  fallbackLng: 'en',
  react: { useSuspense: false },
} as UserConfig;

/** A page none of whose labels the store can answer. */
const RawPage = () => {
  const t = useTranslation('common').t as unknown as (key: string) => string;
  return (
    <ul>
      {Array.from({ length: RAW_KEYS_TO_REPORT }, (_, index) => (
        <li key={index}>{t(`gone.label${index}`)}</li>
      ))}
    </ul>
  );
};

/** `_app` as the apps have it: next-i18next's own wrapper, given the config with the report on. */
const App = appWithTranslation(
  ({ Component, pageProps }: AppProps) => <Component {...pageProps} />,
  withRawKeyReport(config)
);

const pageProps: SSRConfig = {
  _nextI18Next: {
    initialLocale: 'zh',
    initialI18nStore: { zh: { common: { name: '名称' } } },
    ns: ['common'],
    userConfig: null,
  },
};

describe('withRawKeyReport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sentry.captureMessage.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('has next-i18next report a page whose labels come out as their keys', () => {
    render(
      <App
        Component={RawPage}
        pageProps={pageProps}
        router={{ route: '/base/[baseId]/[[...slug]]' } as AppProps['router']}
      />
    );
    expect(screen.getByText('gone.label0')).toBeInTheDocument();
    vi.advanceTimersByTime(RAW_KEYS_WINDOW_MS);

    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Page shows raw translation keys',
      expect.objectContaining({
        extra: expect.objectContaining({ rawKeys: RAW_KEYS_TO_REPORT, language: 'zh' }),
      })
    );
  });
});
