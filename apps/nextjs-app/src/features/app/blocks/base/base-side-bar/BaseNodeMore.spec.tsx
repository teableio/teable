import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HttpError, Role } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { BaseNodeResourceType } from '@teable/openapi';
import { ReactQueryKeys } from '@teable/sdk/config';
import type * as SdkHooks from '@teable/sdk/hooks';
import type * as NextRouter from 'next/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareContext } from '@/features/app/context/ShareContext';
import { render, screen, userEvent, waitFor } from '@/test-utils';
import { TableOperation } from './BaseNodeMore';

const { api, useBase, useTables } = vi.hoisted(() => ({
  api: {
    getTableActorColumns: vi.fn(),
    getTableSearchAdmission: vi.fn(),
    getTableSearchAccelerationStatus: vi.fn(),
    getTablePermission: vi.fn(),
    getSpaceById: vi.fn(),
    setTableSearchAcceleration: vi.fn(),
  },
  useBase: vi.fn(),
  useTables: vi.fn(),
}));

vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  ...api,
}));
vi.mock('@teable/sdk/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof SdkHooks>()),
  useBase,
  useBaseId: () => 'bse1',
  useIsAnonymous: () => false,
  useTables,
}));
vi.mock('next/router', async (importOriginal) => ({
  ...(await importOriginal<typeof NextRouter>()),
  useRouter: () => ({}),
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/app/hooks/useArchiveUpsell', () => ({
  useArchiveUpsell: () => ({ archiveUnlocked: false, needsUpgrade: false }),
}));
vi.mock('@/features/app/hooks/useBaseUsage', () => ({ useBaseUsage: () => undefined }));

const admissionKey = ['table-search-admission', 'bse1', 'tbl1'];
const label = 'table:searchAcceleration.title';

const setTablePermissions = (canRead: boolean, canUpdate = false) => {
  useTables.mockReturnValue([
    {
      id: 'tbl1',
      name: 'Orders',
      permission: { 'table|read': canRead, 'table|update': canUpdate },
    },
  ]);
};

const setBase = (useV2 = true, switchEnabled = true) => {
  useBase.mockReturnValue({
    id: 'bse1',
    spaceId: 'spc1',
    searchAccelerationSwitchEnabled: switchEnabled,
    v2Status: { useV2 },
  });
};

const setIntent = (intentState: OpenApi.ITableSearchAccelerationStatusVo['intentState']) => {
  api.getTableSearchAccelerationStatus.mockResolvedValue({
    data: { tableId: 'tbl1', intentState, serving: intentState === 'enabled' },
  });
};

const setInapplicable = () => {
  api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: false, required: false } });
};

const setManager = () => {
  setTablePermissions(true, true);
  api.getTablePermission.mockResolvedValue({ data: { table: { 'table|update': true } } });
  api.getSpaceById.mockResolvedValue({ data: { role: Role.Owner } });
};

function renderMenu({ list = true, open = false, urlPrefix = '' } = {}) {
  const queryClient = new QueryClient();
  const onRecordClick = vi.fn();
  const menu = (isOpen: boolean) => (
    <QueryClientProvider client={queryClient}>
      <ShareContext.Provider value={{ urlPrefix }}>
        <TableOperation
          resourceId="tbl1"
          resourceType={BaseNodeResourceType.Table}
          onRecordClick={onRecordClick}
          variant={list ? 'list' : 'dropdown'}
          open={isOpen}
        >
          <button type="button">More</button>
        </TableOperation>
      </ShareContext.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(menu(open));
  return { queryClient, openMenu: () => rerender(menu(true)) };
}

beforeEach(() => {
  vi.resetAllMocks();
  setBase();
  setTablePermissions(true);
  api.getTableActorColumns.mockResolvedValue({
    data: { tableId: 'tbl1', actorStorageVersion: 0, state: 'disabled' },
  });
  api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: false } });
});

describe('table operation search acceleration entry', () => {
  it('offers acceleration when the desktop menu opens on an unflagged base', async () => {
    setBase(false);
    const { openMenu } = renderMenu({ list: false });
    expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
    openMenu();
    expect(await screen.findByRole('menuitem', { name: label })).toBeVisible();
    expect(api.getTableSearchAdmission).toHaveBeenCalledExactlyOnceWith('bse1', 'tbl1');
    expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
  });

  it('waits for a member admission verdict before showing a required table setting', async () => {
    const request = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValue(request.promise);
    renderMenu();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    request.resolve({ data: { applicable: true, required: true } });
    expect(await screen.findByRole('button', { name: label })).toBeVisible();
  });

  it('hides the setting when the table does not meet admission criteria', async () => {
    setInapplicable();
    const { queryClient } = renderMenu();
    await waitFor(() => expect(queryClient.getQueryState(admissionKey)?.status).toBe('success'));
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it.each([403, 503])('hides the setting when the verdict fails with %s', async (code) => {
    api.getTableSearchAdmission.mockRejectedValue(new HttpError('Unavailable', code));
    const { queryClient } = renderMenu();
    await waitFor(() => expect(queryClient.getQueryState(admissionKey)?.status).toBe('error'));
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('does not request member admission when the table is unreadable', () => {
    setTablePermissions(false, true);
    renderMenu();
    expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
    expect(api.getTablePermission).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('does not request member admission from a shared base', () => {
    setManager();
    renderMenu({ urlPrefix: '/share/shr1' });
    expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
    expect(api.getTablePermission).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it.each([true, false])(
    'lets a manager turn off existing acceleration after admission ceases to apply (v2=%s)',
    async (useV2) => {
      setBase(useV2);
      setInapplicable();
      setManager();
      setIntent('enabled');
      api.setTableSearchAcceleration.mockResolvedValue({ data: { intentState: 'disabling' } });
      renderMenu();
      await userEvent.click(await screen.findByRole('button', { name: label }));
      const turnOff = await screen.findByRole('button', {
        name: 'table:searchAcceleration.disable',
      });
      await waitFor(() => expect(turnOff).toBeEnabled());
      setIntent('disabling');
      await userEvent.click(turnOff);
      expect(api.setTableSearchAcceleration).toHaveBeenCalledExactlyOnceWith('bse1', 'tbl1', {
        enabled: false,
      });
      expect(await screen.findByText('table:searchAcceleration.disablingDetail')).toBeVisible();
    }
  );

  it('checks for existing intent only when a manager opens the desktop menu', async () => {
    setBase(false);
    setInapplicable();
    setManager();
    setIntent('enabled');
    const { openMenu } = renderMenu({ list: false });
    expect(api.getTablePermission).not.toHaveBeenCalled();
    expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
    openMenu();
    expect(await screen.findByRole('menuitem', { name: label })).toBeVisible();
    expect(api.getTableSearchAccelerationStatus).toHaveBeenCalledExactlyOnceWith(
      'bse1',
      'tbl1',
      'summary'
    );
  });

  it('keeps existing intent visible with writes unavailable when the switch rollout is off', async () => {
    setBase(false, false);
    setManager();
    setIntent('enabled');
    renderMenu();
    await userEvent.click(await screen.findByRole('button', { name: label }));
    expect(await screen.findByText('table:searchAcceleration.settingsUnavailable')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'table:searchAcceleration.disable' })).toBeNull();
    expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
  });

  it('keeps a rolled back table with disabled intent silent for a manager', async () => {
    setBase(false, false);
    setManager();
    setIntent('disabled');
    const { queryClient } = renderMenu();
    await waitFor(() =>
      expect(queryClient.getQueryState(['table-search-acceleration', 'bse1', 'tbl1'])?.status).toBe(
        'success'
      )
    );
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('does not request existing intent for a table editor without a manager role', async () => {
    setBase(false, false);
    setManager();
    api.getSpaceById.mockResolvedValue({ data: { role: Role.Editor } });
    const { queryClient } = renderMenu();
    await waitFor(() =>
      expect(queryClient.getQueryState(ReactQueryKeys.space('spc1'))?.status).toBe('success')
    );
    expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });
});
