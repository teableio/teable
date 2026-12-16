import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as OpenApi from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DashboardPage } from './Pages';

const { getPublicSetting } = vi.hoisted(() => ({ getPublicSetting: vi.fn() }));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  getPublicSetting,
  getDashboardList: async () => ({ data: [{ id: 'dsh1', name: 'Sales' }] }),
}));
vi.mock('@teable/sdk/hooks', () => ({
  useBaseId: () => 'bse1',
  useIsReadOnlyPreview: () => true,
  useSession: () => ({ user: { isAdmin: false } }),
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../hooks/useBaseResource', () => ({ useBaseResource: () => ({ dashboardId: 'dsh1' }) }));
vi.mock('../hooks/useInitializationZodI18n', () => ({ useInitializationZodI18n: () => undefined }));
vi.mock('./DashboardHeader', () => ({ DashboardHeader: () => null }));
vi.mock('./DashboardMain', () => ({ DashboardMain: () => <p>dashboard</p> }));
vi.mock('./EmptyDashboard', () => ({ EmptyDashboard: () => null }));

const NOTICE = 'dashboard:deprecation.title';

/** The page on a dashboard, once the setting request has `status`. */
const renderPage = async (status: 'pending' | 'success' | 'error') => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <DashboardPage />
    </QueryClientProvider>
  );
  await screen.findByText('dashboard');
  await waitFor(() =>
    expect(queryClient.getQueryState(ReactQueryKeys.getPublicSetting())?.status).toBe(status)
  );
  return unmount;
};

describe('DashboardPage', () => {
  it('says dashboards are being discontinued only once the setting has arrived and says so', async () => {
    getPublicSetting.mockReturnValue(new Promise(() => {}));
    const unmountPending = await renderPage('pending');
    expect(screen.queryByText(NOTICE)).toBeNull();
    unmountPending();

    getPublicSetting.mockRejectedValue(new Error('unavailable'));
    const unmountFailed = await renderPage('error');
    expect(screen.queryByText(NOTICE)).toBeNull();
    unmountFailed();

    getPublicSetting.mockResolvedValue({ data: { disallowDashboard: true } });
    await renderPage('success');
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });
});
