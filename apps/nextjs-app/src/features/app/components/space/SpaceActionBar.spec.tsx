import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IGetSpaceVo } from '@teable/openapi';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SpaceActionBar } from './SpaceActionBar';

const { createBase, router } = vi.hoisted(() => ({
  createBase: vi.fn(),
  router: {
    pathname: '/space/[spaceId]',
    query: {} as Record<string, string>,
    replace: vi.fn(),
  },
}));

vi.mock('next/router', () => ({ useRouter: () => router }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@teable/openapi', () => ({ createBase, BASE_RUNTIME_NEXT: 'next' }));
vi.mock('@teable/sdk/hooks', () => ({ useIsMobile: () => false }));
vi.mock('@/components/Guide', () => ({ GUIDE_CREATE_BASE: 'guide' }));
vi.mock('../../blocks/space/component/SpaceActionTrigger', () => ({}));
vi.mock('../../blocks/space/component/upload-panel', () => ({ ImportBaseDialog: () => null }));
vi.mock('../collaborator/space/InviteSpacePopover', () => ({}));
vi.mock('./create-base', () => ({
  CreateBaseDialog: () => null,
  useCreateBaseChooserEnabled: () => false,
}));

const spaceId = 'spc0123456789abcDEF';

const show = (role = 'owner') => {
  const space = { id: spaceId, name: 'Inventory', role } as IGetSpaceVo;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SpaceActionBar variant="projects" space={space} invQueryFilters={[]} />
    </QueryClientProvider>
  );
};

describe('Creating a project in its own space', () => {
  it('ignores a stale China creation URL and only creates locally on a click', async () => {
    router.query = { spaceId, view: 'projects', newProject: 'cn' };
    createBase.mockRejectedValueOnce(new Error('unavailable'));
    show();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(createBase).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'space:action.createBase' }));
    await waitFor(() => expect(createBase).toHaveBeenCalledTimes(1));
    expect(createBase.mock.calls[0][0]).toEqual({ spaceId });
  });
  it('preserves local create permissions', () => {
    show('viewer');
    expect(screen.getByRole('button', { name: 'space:action.createBase' })).toBeDisabled();
  });
});
