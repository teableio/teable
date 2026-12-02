import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as OpenApi from '@teable/openapi';
import { render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkViewUnavailable } from '../../components/editor/link/LinkViewUnavailable';
import type * as I18n from '../app/i18n';
import { LinkViewProvider } from './LinkViewProvider';

// What the server answers when the linked table is outside the share the visitor came through.
const refused = {
  status: 403,
  code: 'restricted_resource',
  message: 'Project share access denied',
  data: { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } },
};

const getShareView = vi.hoisted(() => vi.fn());

vi.mock('@teable/openapi', async (importOriginal) => {
  const actual = await importOriginal<typeof OpenApi>();
  return { ...actual, getShareView };
});

vi.mock('../app/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});

const renderProvider = (props: { errorFallback?: (error: unknown) => ReactNode }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LinkViewProvider linkFieldId="fldLink" fallback={<span>placeholder</span>} {...props}>
        <span>records</span>
      </LinkViewProvider>
    </QueryClientProvider>
  );
  return client;
};

describe('LinkViewProvider', () => {
  beforeEach(() => {
    getShareView.mockReset().mockRejectedValue(refused);
  });

  it('says why when the link view is refused', async () => {
    renderProvider({ errorFallback: (error) => <LinkViewUnavailable error={error} /> });

    expect(await screen.findByText('httpErrors.permission.notAllowedOperation')).toBeTruthy();
    expect(screen.queryByText('records')).toBeNull();
    expect(screen.queryByText('placeholder')).toBeNull();
  });

  it('names the error code rather than show a message written for a log', async () => {
    getShareView.mockRejectedValue({ ...refused, data: undefined });
    renderProvider({ errorFallback: (error) => <LinkViewUnavailable error={error} /> });

    expect(await screen.findByText('httpErrors.restrictedResource')).toBeTruthy();
    expect(screen.queryByText(refused.message)).toBeNull();
  });

  it('keeps the plain fallback for a caller that handles no error', async () => {
    const client = renderProvider({});

    await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe('error'));
    expect(screen.getByText('placeholder')).toBeTruthy();
    expect(screen.queryByText('records')).toBeNull();
  });
});
