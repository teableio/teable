import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BillingProductLevel } from '@teable/openapi';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SpaceSubscriptionModal } from './SpaceSubscriptionModal';
import { useSpaceSubscriptionMonitor } from './useSpaceSubscriptionMonitor';
import { useSpaceSubscriptionStore } from './useSpaceSubscriptionStore';

const { getSpaceList, router } = vi.hoisted(() => ({
  getSpaceList: vi.fn(),
  router: { pathname: '/space', query: {} as Record<string, string>, push: vi.fn() },
}));
vi.mock('@teable/openapi', async () => ({
  ...(await vi.importActual<object>('@teable/openapi')),
  getSpaceList,
}));
vi.mock('next/router', () => ({ useRouter: () => router }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useUpgradeCtaEnabled', () => ({ useUpgradeCtaEnabled: () => true }));

describe('SpaceSubscriptionModal', () => {
  beforeEach(() => {
    getSpaceList.mockReset().mockResolvedValue({ data: [] });
    router.push.mockClear();
    router.query = {};
    useSpaceSubscriptionStore.getState().closeModal();
  });

  it('loads the space list only once the modal opens', async () => {
    // The sidebar footer keeps the modal mounted while it is closed.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <SpaceSubscriptionModal />
      </QueryClientProvider>
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getSpaceList).not.toHaveBeenCalled();

    act(() => useSpaceSubscriptionStore.getState().openModal(BillingProductLevel.Pro));
    await waitFor(() => expect(getSpaceList).toHaveBeenCalledTimes(1));
  });

  it('carries the pricing period through space selection after clearing the URL', async () => {
    router.query = { subscribeLevel: 'pro', billing: 'month', host: 'cloud' };
    getSpaceList.mockResolvedValue({ data: [{ id: 'spcDemo', name: 'Demo', role: 'owner' }] });
    renderHook(useSpaceSubscriptionMonitor);
    expect(router.push).toHaveBeenCalledWith('/space', undefined, { shallow: true });
    router.query = {};
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SpaceSubscriptionModal />
      </QueryClientProvider>
    );
    await screen.findByText('Demo');
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.confirm' }));
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/space/[spaceId]/setting/plan',
      query: { spaceId: 'spcDemo', subscribeLevel: 'pro', billing: 'month' },
    });
  });
});
