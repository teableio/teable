import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HttpError, HttpErrorCode } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { AccessTokenFormEdit } from './AccessTokenFormEdit';

const api = vi.hoisted(() => ({ getAccessToken: vi.fn() }));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  ...api,
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('./AccessTokenForm', () => ({
  AccessTokenForm: ({ defaultData }: { defaultData?: { name: string } }) => (
    <form aria-label="token">{defaultData?.name}</form>
  ),
}));

const renderEdit = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AccessTokenFormEdit type="edit" accessTokenId="accA" />
    </QueryClientProvider>
  );
};

describe('AccessTokenFormEdit', () => {
  beforeEach(() => {
    api.getAccessToken.mockReset();
  });

  it('fills the form with the token', async () => {
    api.getAccessToken.mockResolvedValue({ data: { id: 'accA', name: 'ci' } });
    renderEdit();

    expect(await screen.findByRole('form')).toHaveTextContent('ci');
  });

  it('says so, instead of an empty form, when the token is gone', async () => {
    api.getAccessToken.mockRejectedValue(
      new HttpError({ message: 'Access token not found', code: HttpErrorCode.NOT_FOUND }, 404)
    );
    renderEdit();

    expect(await screen.findByText('sdk:httpErrors.notFound')).toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });
});
