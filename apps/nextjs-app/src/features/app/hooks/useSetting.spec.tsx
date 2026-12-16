import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as OpenApi from '@teable/openapi';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useSetting } from './useSetting';

const { getPublicSetting } = vi.hoisted(() => ({ getPublicSetting: vi.fn() }));
vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  getPublicSetting,
}));
vi.mock('@teable/sdk/hooks', () => ({ useSession: () => ({ user: { isAdmin: false } }) }));

/** The hook once the setting request has `status` ('pending' returns at once). */
const settingWhen = async (status: 'pending' | 'success' | 'error') => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useSetting(), { wrapper });
  await waitFor(() => expect(queryClient.getQueryCache().getAll()[0]?.state.status).toBe(status));
  // Let the hook render what the query now holds.
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  return result.current;
};

describe('useSetting', () => {
  it('counts dashboards as disallowed until the setting arrives', async () => {
    getPublicSetting.mockReturnValue(new Promise(() => {}));
    expect((await settingWhen('pending')).disallowDashboard).toBe(true);

    getPublicSetting.mockRejectedValue(new Error('unavailable'));
    expect((await settingWhen('error')).disallowDashboard).toBe(true);
  });

  it('follows the switch once the setting has arrived', async () => {
    getPublicSetting.mockResolvedValue({ data: {} });
    expect((await settingWhen('success')).disallowDashboard).toBe(false);

    getPublicSetting.mockResolvedValue({ data: { disallowDashboard: true } });
    expect((await settingWhen('success')).disallowDashboard).toBe(true);
  });
});
