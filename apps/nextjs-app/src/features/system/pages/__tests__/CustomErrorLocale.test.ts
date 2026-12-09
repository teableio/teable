import type { NextPageContext } from 'next';
import { describe, expect, it, vi } from 'vitest';
import CustomError from '@/pages/_error';

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), flush: vi.fn() }));
// The page that is up reads in Chinese.
vi.mock('next-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  i18n: { language: 'zh' },
}));

describe('the error page drawn in the browser', () => {
  it('keeps the language of the page, which no request is there to tell', async () => {
    // An exception while the page is up: Next asks the error page for its props without a request.
    const props = await CustomError.getInitialProps?.({
      err: new Error('boom'),
      pathname: '/base/[baseId]/[[...slug]]',
      query: {},
      asPath: '/base/bseOrders',
    } as unknown as NextPageContext);
    expect(props).toMatchObject({ _nextI18Next: { initialLocale: 'zh', ns: ['common'] } });
  });
});
