import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HttpError, HttpErrorCode, Role, type FieldType, type IRole } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED, TableIndex } from '@teable/openapi';
import type * as Sdk from '@teable/sdk';
import { LocalStorageKeys } from '@teable/sdk';
import { ReactQueryKeys } from '@teable/sdk/config';
import { AnchorContext, RowCountProvider, ShareViewContext } from '@teable/sdk/context';
import { ConnectionContext } from '@teable/sdk/context/app/ConnectionContext';
import { SearchProvider } from '@teable/sdk/context/query';
import type * as SdkHooks from '@teable/sdk/hooks';
import { useRowCount } from '@teable/sdk/hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, userEvent, waitFor, within } from '@/test-utils';
import { SearchButton } from './SearchButton';

const api = vi.hoisted(() => ({
  getShareSearchAccelerationStatus: vi.fn(),
  getShareSearchAdmission: vi.fn(),
  getTableSearchAdmission: vi.fn(),
  getTableSearchAccelerationQuotaPreview: vi.fn(),
  getTableAbnormalIndex: vi.fn(),
  getTableActivatedIndex: vi.fn(),
  toggleTableIndex: vi.fn(),
  repairTableIndex: vi.fn(),
  getTableSearchAccelerationStatus: vi.fn(),
  getTablePermission: vi.fn(),
  getSpaceById: vi.fn(),
  setTableSearchAcceleration: vi.fn(),
  getRowCount: vi.fn(),
  getShareViewRowCount: vi.fn(),
  getSearchIndex: vi.fn(),
  getShareViewSearchIndex: vi.fn(),
  getSearchMatches: vi.fn(),
  getSearchCellCount: vi.fn(),
}));
vi.mock('@teable/openapi', async (original) => ({ ...(await original<typeof OpenApi>()), ...api }));
const grid = vi.hoisted(() => ({
  shared: false,
  canUpdate: true,
  switchEnabled: true,
  useV2: true,
  view: { id: 'viw1', type: 'grid', shareId: 'shr1' },
  fields: [{ id: 'fld1', name: 'Name', type: 'singleLineText' as FieldType }],
}));
vi.mock('@teable/sdk', async (original) => ({
  ...(await original<typeof Sdk>()),
  useView: (): Sdk.GridView => grid.view as Sdk.GridView,
}));
vi.mock('@teable/sdk/hooks', async (original) => {
  const sdk = await original<typeof SdkHooks>();
  return {
    ...sdk,
    useBase: () => ({
      id: 'bse1',
      spaceId: 'spc1',
      v2Status: { useV2: grid.useV2 },
      searchAccelerationSwitchEnabled: grid.switchEnabled,
    }),
    useTable: () => {
      if (grid.shared) throw new Error('Public share has no TableProvider');
      return { id: 'tbl1', name: 'Orders' };
    },
    useIsAnonymous: () => grid.shared,
    useIsReadOnlyPreview: () => false,
    useBaseId: () => 'bse1',
    useTableId: () => 'tbl1',
    useTablePermission: () => ({ 'table|read': true, 'table|update': grid.canUpdate }),
    useView: () => grid.view,
    useFields: () => grid.fields,
  };
});
vi.mock('@/features/app/hooks/useEnv', () => ({ useEnv: () => ({}) }));
vi.mock('../tool-bar/ToolBarButton', () => ({
  ToolBarButton: ({ onClick }: { onClick: () => void }) => (
    <button onClick={onClick}>Search</button>
  ),
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const accelerationRequired = {
  status: 403,
  code: HttpErrorCode.RESTRICTED_RESOURCE,
  data: { feature: 'searchAcceleration', reason: 'search_requires_acceleration' },
};

function LiveRowCount() {
  return <span data-testid="live-row-count">{useRowCount()}</span>;
}

function toolbar(open: boolean, shared = false, shareStatusEnabled = true) {
  return (
    <AnchorContext.Provider value={{ baseId: 'bse1', tableId: 'tbl1', viewId: 'viw1' }}>
      <ShareViewContext.Provider
        value={
          (shared
            ? { shareId: 'shr1', searchAccelerationStatusEnabled: shareStatusEnabled }
            : {}) as OpenApi.ShareViewGetVo
        }
      >
        <SearchProvider>
          <ConnectionContext.Provider value={{ connected: false }}>
            <RowCountProvider>
              {open && <SearchButton shareView={shared} />}
              <LiveRowCount />
            </RowCountProvider>
          </ConnectionContext.Provider>
        </SearchProvider>
      </ShareViewContext.Provider>
    </AnchorContext.Provider>
  );
}

async function typeSearch(text: string) {
  await userEvent.click(screen.getByRole('button', { name: 'Search' }));
  await userEvent.type(screen.getByRole('textbox'), text);
}

beforeEach(() => {
  vi.resetAllMocks();
  grid.shared = false;
  grid.canUpdate = true;
  grid.switchEnabled = true;
  grid.useV2 = true;
  window.localStorage.clear();
  api.getShareSearchAdmission.mockResolvedValue({ data: { required: false } });
  api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: false, required: false } });
  api.getTableSearchAccelerationQuotaPreview.mockResolvedValue({ data: { quota: null } });
  api.getTableActivatedIndex.mockResolvedValue({ data: [] });
  api.toggleTableIndex.mockResolvedValue({});
  api.getRowCount.mockResolvedValue({ data: { rowCount: 1 } });
  api.getShareViewRowCount.mockResolvedValue({ data: { rowCount: 1 } });
  api.getSearchIndex.mockResolvedValue({ data: [] });
  api.getShareViewSearchIndex.mockResolvedValue({ data: [] });
  api.getSearchMatches.mockResolvedValue({ data: { matches: [], nextSkip: null } });
  api.getSearchCellCount.mockResolvedValue({ data: { matchedCellCount: 0 } });
  api.getTablePermission.mockImplementation(async () => ({
    data: { table: { 'table|update': grid.canUpdate } },
  }));
  api.getSpaceById.mockResolvedValue({ data: { role: Role.Creator } });
  api.getTableSearchAccelerationStatus.mockResolvedValue({
    data: { intentState: 'disabled', serving: false },
  });
});

const continueLabel = 'table:searchAcceleration.continueSearch';
const enableLabel = 'table:searchAcceleration.enableForSearch';
const confirmLabel = 'table:searchAcceleration.confirm';

async function openConfirmation(dialog: HTMLElement) {
  const enable = await within(dialog).findByRole('button', {
    name: 'table:searchAcceleration.enable',
  });
  await waitFor(() => expect(enable).toBeEnabled());
  await userEvent.click(enable);
  const confirm = await within(dialog).findByRole('button', { name: confirmLabel });
  await waitFor(() => expect(confirm).toBeEnabled());
  return confirm;
}

describe('grid search preflight', () => {
  it('keeps the legacy index toggle and repair available when admission is inapplicable', async () => {
    grid.useV2 = false;
    window.localStorage.setItem(LocalStorageKeys.SearchIndexAlert, 'false');
    api.getTableActivatedIndex.mockResolvedValue({ data: [TableIndex.search] });
    api.getTableAbnormalIndex.mockResolvedValue({ data: [{ indexName: 'legacy_index' }] });
    api.repairTableIndex.mockResolvedValue({});
    render(toolbar(true));

    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await userEvent.click(await screen.findByText('noun.global'));
    const repair = await screen.findByText('table:table.index.repair', { selector: 'button' });
    expect(repair).toBeVisible();
    expect(screen.getByRole('switch', { name: /actions\.tableIndex/ })).toBeChecked();
    api.getTableAbnormalIndex.mockResolvedValue({ data: [] });
    await userEvent.click(repair);
    await waitFor(() => {
      expect(api.repairTableIndex).toHaveBeenCalledWith('bse1', 'tbl1', TableIndex.search);
      expect(repair).not.toBeInTheDocument();
    });
    expect(api.toggleTableIndex).not.toHaveBeenCalled();
  });

  it.each([
    { role: Role.Owner, useV2: false },
    { role: Role.Creator, useV2: true },
  ])(
    'prompts space $role before input and continues in the same search bar (v2=$useV2)',
    async ({ role, useV2 }) => {
      grid.useV2 = useV2;
      api.getSpaceById.mockResolvedValue({ data: { role } });
      api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: true } });
      api.setTableSearchAcceleration.mockImplementation(async () => {
        api.getTableSearchAdmission.mockResolvedValue({
          data: { applicable: true, required: false },
        });
        api.getTableSearchAccelerationStatus.mockResolvedValue({
          data: { intentState: 'enabled', serving: true },
        });
        return { data: {} };
      });
      render(toolbar(true));
      expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Search' }));
      const entry = await screen.findByRole('button', { name: enableLabel });
      expect(screen.getByText('table:searchAcceleration.largeTableRequired')).toBeVisible();
      expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
      await userEvent.type(screen.getByRole('textbox'), 'blocked');
      expect(screen.getByRole('textbox')).toHaveValue('');
      const inlineContinue = screen.getByRole('button', { name: continueLabel });
      expect(api.getSearchIndex).not.toHaveBeenCalled();
      await userEvent.click(entry);
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Orders');
      expect(inlineContinue).not.toBeInTheDocument();
      const confirm = await openConfirmation(dialog);
      expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
      await userEvent.click(confirm);
      const proceed = await within(dialog).findByRole('button', { name: continueLabel });
      expect(screen.getAllByRole('button', { name: continueLabel })).toEqual([proceed]);
      await userEvent.click(proceed);
      const input = screen.getByRole('textbox');
      await waitFor(() => expect(input).toHaveFocus());
      expect(input).not.toHaveAttribute('readonly');
      expect(api.getSearchIndex).not.toHaveBeenCalled();
      await userEvent.type(input, 'needle');
      await waitFor(() =>
        expect(api.getSearchIndex).toHaveBeenCalledWith(
          'tbl1',
          expect.objectContaining({ search: ['needle', '', true] })
        )
      );
    }
  );

  it.each([
    { shared: false, canUpdate: false, role: Role.Owner },
    { shared: false, canUpdate: true, role: Role.Editor },
    { shared: true, canUpdate: false, role: Role.Viewer },
  ])(
    'offers contact guidance before input for $role (share=$shared, update=$canUpdate)',
    async ({ shared, canUpdate, role }) => {
      grid.shared = shared;
      grid.canUpdate = canUpdate;
      api.getSpaceById.mockResolvedValue({ data: { role } });
      api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: true } });
      api.getShareSearchAdmission.mockResolvedValue({ data: { required: true } });
      render(toolbar(true, shared));
      await userEvent.click(screen.getByRole('button', { name: 'Search' }));
      const title = shared ? 'shareSearchUnavailable' : 'tableSearchUnavailable';
      const guidance = shared ? 'requiredShare' : 'contactAdmin';
      expect(await screen.findByText(`table:searchAcceleration.${title}`)).toBeVisible();
      expect(await screen.findByText(`table:searchAcceleration.${guidance}`)).toBeVisible();
      expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('button', { name: enableLabel })).toBeNull();
      const requirement = shared ? api.getShareSearchAdmission : api.getTableSearchAdmission;
      expect(requirement).toHaveBeenCalledTimes(1);
      requirement.mockResolvedValue({ data: { applicable: true, required: false } });
      await userEvent.click(screen.getByRole('button', { name: continueLabel }));
      await waitFor(() => expect(screen.getByRole('textbox')).not.toHaveAttribute('readonly'));
      expect(requirement).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(api.getSearchIndex).not.toHaveBeenCalled();
      expect(api.getShareViewSearchIndex).not.toHaveBeenCalled();
      expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
      if (shared) {
        expect(api.getShareSearchAdmission).toHaveBeenCalledWith('shr1');
        expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
        expect(api.getTablePermission).not.toHaveBeenCalled();
        expect(api.getSpaceById).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['small', 'outside', 'unknown', 'serving', 'share'] as const)(
    'keeps %s search quiet',
    async (scenario) => {
      const shared = scenario === 'share';
      grid.shared = shared;
      grid.switchEnabled = scenario !== 'outside';
      if (scenario === 'unknown') {
        api.getTableSearchAdmission.mockRejectedValue(new HttpError('Unavailable', 503));
      } else if (scenario === 'serving') {
        api.getTableSearchAdmission.mockResolvedValue({
          data: { applicable: true, required: false },
        });
      }
      render(toolbar(true, shared));
      await typeSearch('needle');
      const index = shared ? api.getShareViewSearchIndex : api.getSearchIndex;
      await waitFor(() => expect(index).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('textbox')).not.toHaveAttribute('readonly');
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('button', { name: enableLabel })).toBeNull();
      expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
      expect(api.getShareSearchAccelerationStatus).not.toHaveBeenCalled();
      expect(api.getTablePermission).not.toHaveBeenCalled();
      expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(
        shared || scenario === 'outside' ? 0 : 1
      );
      expect(api.getShareSearchAdmission).toHaveBeenCalledTimes(shared ? 1 : 0);
      if (scenario === 'serving') {
        await userEvent.click(screen.getByText('noun.global'));
        expect(await screen.findByText('actions.fieldSearch')).toBeVisible();
        expect(screen.queryByRole('switch', { name: /actions\.tableIndex/ })).toBeNull();
      }
    }
  );

  it('cannot replace a typed term with a late positive preflight', async () => {
    const firstCheck = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValueOnce(firstCheck.promise);
    render(toolbar(true));
    await typeSearch('needle');
    await act(async () => {
      firstCheck.resolve({ data: { applicable: true, required: true } });
    });
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('needle');
    expect(input).not.toHaveAttribute('readonly');
    await waitFor(() =>
      expect(api.getSearchIndex).toHaveBeenCalledWith(
        'tbl1',
        expect.objectContaining({ search: ['needle', '', true] })
      )
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
  });

  it('ignores a preflight if input was typed and cleared while it was pending', async () => {
    const firstCheck = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValueOnce(firstCheck.promise);
    render(toolbar(true));
    await typeSearch('discarded');
    await userEvent.clear(screen.getByRole('textbox'));
    await act(async () => {
      firstCheck.resolve({ data: { applicable: true, required: true } });
    });
    expect(screen.getByRole('textbox')).not.toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: enableLabel })).toBeNull();
  });

  it('ignores a positive preview that resolves after the search bar is closed', async () => {
    const firstCheck = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValueOnce(firstCheck.promise);
    render(toolbar(true));
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'actions.close' }));
    await act(async () => {
      firstCheck.resolve({ data: { applicable: true, required: true } });
    });
    expect(screen.queryByRole('textbox')).toBeNull();
    await typeSearch('new');
    await waitFor(() =>
      expect(api.getSearchIndex).toHaveBeenCalledWith(
        'tbl1',
        expect.objectContaining({ search: ['new', '', true] })
      )
    );
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(2);
    expect(api.getTablePermission).not.toHaveBeenCalled();
  });
});

describe('grid search admission', () => {
  it('configures acceleration and retries the same field and filter-mode query after readiness', async () => {
    window.localStorage.setItem(LocalStorageKeys.EnableGlobalSearch, 'false');
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    api.getRowCount.mockImplementation(async (_tableId, { search }) => {
      if (search && api.setTableSearchAcceleration.mock.calls.length === 0) {
        throw accelerationRequired;
      }
      return { data: { rowCount: search ? 2 : 1 } };
    });
    api.setTableSearchAcceleration.mockImplementation(async () => {
      api.getTableSearchAccelerationStatus.mockResolvedValue({
        data: { intentState: 'enabled', serving: true },
      });
      return { data: {} };
    });

    render(toolbar(true));
    await typeSearch('needle');
    expect(await screen.findByRole('alert')).toHaveTextContent('table:searchAcceleration.required');
    expect(api.getSearchIndex).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole('button', { name: enableLabel }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await openConfirmation(dialog));
    await userEvent.click(await within(dialog).findByRole('button', { name: continueLabel }));

    const params = expect.objectContaining({ search: ['needle', 'fld1', true], viewId: 'viw1' });
    await waitFor(() => {
      expect(api.getSearchIndex).toHaveBeenCalledTimes(2);
      expect(api.getRowCount).toHaveBeenLastCalledWith('tbl1', params, expect.anything());
    });
    expect(api.getSearchIndex).toHaveBeenNthCalledWith(1, 'tbl1', params);
    expect(api.getSearchIndex).toHaveBeenNthCalledWith(2, 'tbl1', params);
    expect(screen.getByRole('textbox')).toHaveValue('needle');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.getSearchMatches).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'refreshes the normal total while search is denied (share=%s)',
    async (shared) => {
      grid.shared = shared;
      grid.canUpdate = false;
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 10_000 } },
      });
      const rowCount = shared ? api.getShareViewRowCount : api.getRowCount;
      const searchIndex = shared ? api.getShareViewSearchIndex : api.getSearchIndex;
      let ordinaryCount = 9_999;
      let searchAllowed = false;
      rowCount.mockImplementation(async (_id, { search }) => {
        if (search && !searchAllowed) throw accelerationRequired;
        return { data: { rowCount: search ? 2 : ordinaryCount } };
      });
      searchIndex.mockRejectedValueOnce(accelerationRequired);
      render(<QueryClientProvider client={client}>{toolbar(true, shared)}</QueryClientProvider>);
      const visibleCount = screen.getByTestId('live-row-count');
      await waitFor(() => expect(visibleCount).toHaveTextContent('9999'));

      ordinaryCount = 10_000;
      await typeSearch('needle');
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'table:searchAcceleration.required'
      );
      await waitFor(() => expect(visibleCount).toHaveTextContent('10000'));
      expect(screen.getByRole('textbox')).toHaveValue('needle');
      expect(searchIndex).toHaveBeenCalledTimes(1);

      searchAllowed = true;
      await userEvent.click(screen.getByRole('button', { name: continueLabel }));
      await waitFor(() => expect(visibleCount).toHaveTextContent('2'));
      expect(searchIndex).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('textbox')).toHaveValue('needle');
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it('reports a failed build with a management action and no refresh action', async () => {
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'failed', serving: false },
    });
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    render(toolbar(true));
    await typeSearch('needle');
    expect(await screen.findByText('table:searchAcceleration.failedDetail')).toBeVisible();
    await userEvent.click(
      await screen.findByRole('button', { name: 'table:searchAcceleration.manageForSearch' })
    );
    expect(
      await screen.findByRole('button', { name: 'table:searchAcceleration.resetOff' })
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'common:actions.refresh' })).toBeNull();
  });

  it('names a failed status check and offers an explicit status retry', async () => {
    api.getTableSearchAccelerationStatus.mockRejectedValueOnce(new HttpError('Unavailable', 503));
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    render(toolbar(true));
    await typeSearch('needle');
    expect(await screen.findByText('table:searchAcceleration.statusError')).toBeVisible();
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'enabled', serving: true },
    });
    await userEvent.click(
      screen.getByRole('button', { name: 'table:searchAcceleration.retryStatus' })
    );
    await userEvent.click(await screen.findByRole('button', { name: continueLabel }));
    await waitFor(() => expect(api.getSearchIndex).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('textbox')).toHaveValue('needle');
  });

  it('keeps the large-table confirmation open and suspends writes during permission refresh', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tablePermission = Promise.withResolvers<{
      data: { table: { 'table|update': boolean } };
    }>();
    const spaceRole = Promise.withResolvers<{ data: { role: IRole } }>();
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    api.setTableSearchAcceleration.mockRejectedValueOnce(
      new HttpError('Confirmation required', 409, {
        reason: SEARCH_ACCELERATION_LARGE_TABLE_CONFIRMATION_REQUIRED,
      })
    );
    api.setTableSearchAcceleration.mockResolvedValue({ data: {} });
    render(<QueryClientProvider client={client}>{toolbar(true)}</QueryClientProvider>);
    await typeSearch('needle');
    await userEvent.click(await screen.findByRole('button', { name: enableLabel }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await openConfirmation(dialog));
    expect(await within(dialog).findByText('table:searchAcceleration.confirmTitle')).toBeVisible();
    const confirm = within(dialog).getByRole('button', { name: confirmLabel });
    api.getTablePermission.mockReturnValueOnce(tablePermission.promise);
    api.getSpaceById.mockReturnValueOnce(spaceRole.promise);
    act(() => {
      void client.invalidateQueries({
        queryKey: ReactQueryKeys.getTablePermission('bse1', 'tbl1'),
      });
      void client.invalidateQueries({ queryKey: ReactQueryKeys.space('spc1') });
    });
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(dialog).toBeVisible();
    expect(within(dialog).getByText('table:searchAcceleration.confirmTitle')).toBeVisible();
    await userEvent.click(confirm);
    expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(1);

    tablePermission.resolve({ data: { table: { 'table|update': true } } });
    spaceRole.resolve({ data: { role: Role.Creator } });
    await waitFor(() => expect(confirm).toBeEnabled());
    await userEvent.click(confirm);
    await waitFor(() => expect(api.setTableSearchAcceleration).toHaveBeenCalledTimes(2));
    expect(api.setTableSearchAcceleration).toHaveBeenLastCalledWith('bse1', 'tbl1', {
      enabled: true,
      confirmLargeTable: true,
    });
  });

  it('waits for serving readiness, then retries highlight matches and exact count', async () => {
    window.localStorage.setItem(LocalStorageKeys.SearchHideNotMatchRow, 'false');
    api.getSearchCellCount.mockRejectedValueOnce(accelerationRequired);
    api.getSearchCellCount.mockResolvedValue({ data: { matchedCellCount: 1 } });
    api.getSearchMatches.mockResolvedValue({
      data: {
        matches: [{ recordId: 'rec1', fieldId: 'fld1', index: 1 }],
        nextSkip: null,
      },
    });
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'enabled', serving: false },
    });
    api.getTableSearchAdmission
      .mockResolvedValueOnce({ data: { applicable: false, required: false } })
      .mockResolvedValue({ data: { applicable: true, required: true } });
    render(toolbar(true));
    await typeSearch('needle');
    expect(await screen.findByText('table:searchAcceleration.enabledNotReady')).toBeVisible();
    expect(screen.queryByText(continueLabel)).toBeNull();
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'enabled', serving: true },
    });
    api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: false } });

    await userEvent.click(
      await screen.findByRole('button', { name: continueLabel }, { timeout: 6500 })
    );
    const params = expect.objectContaining({ search: ['needle', '', false], viewId: 'viw1' });
    await waitFor(() => {
      expect(api.getSearchMatches).toHaveBeenCalledTimes(2);
      expect(api.getSearchCellCount).toHaveBeenCalledTimes(2);
    });
    expect(api.getSearchMatches).toHaveBeenLastCalledWith('tbl1', params);
    expect(api.getSearchCellCount).toHaveBeenLastCalledWith('tbl1', params);
    expect(await screen.findByText('1/1')).toBeVisible();
    expect(api.getSearchIndex).not.toHaveBeenCalled();
    expect(api.getRowCount).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('needle');
    expect(screen.queryByRole('alert')).toBeNull();
  }, 9000);

  it.each([
    { shared: false, canUpdate: false, role: Role.Owner },
    { shared: false, canUpdate: true, role: Role.Editor },
    { shared: true, canUpdate: false, role: Role.Viewer },
  ])(
    'offers continued search and contact instructions for $role (share=$shared, update=$canUpdate)',
    async ({ shared, canUpdate, role }) => {
      grid.shared = shared;
      grid.canUpdate = canUpdate;
      api.getSpaceById.mockResolvedValue({ data: { role } });
      const searchIndex = shared ? api.getShareViewSearchIndex : api.getSearchIndex;
      searchIndex.mockRejectedValue(accelerationRequired);
      render(toolbar(true, shared, false));
      await typeSearch('needle');
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'table:searchAcceleration.required'
      );
      const instruction = shared ? 'requiredShare' : 'contactAdmin';
      expect(await screen.findByText(`table:searchAcceleration.${instruction}`)).toBeVisible();
      expect(screen.queryByRole('button', { name: enableLabel })).toBeNull();
      expect(screen.getByRole('button', { name: continueLabel })).toBeEnabled();
      expect(screen.queryByText('common:actions.refresh')).toBeNull();
      expect(screen.getByRole('textbox')).toHaveValue('needle');
      expect(api.setTableSearchAcceleration).not.toHaveBeenCalled();
      expect(api.getShareSearchAccelerationStatus).not.toHaveBeenCalled();
      expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
      if (shared) {
        expect(api.getTablePermission).not.toHaveBeenCalled();
        expect(api.getSpaceById).not.toHaveBeenCalled();
      }
    }
  );

  it.each([false, true])(
    'checks admission on demand and continues the rejected term after external enablement (share=%s)',
    async (shared) => {
      grid.shared = shared;
      grid.canUpdate = false;
      const searchIndex = shared ? api.getShareViewSearchIndex : api.getSearchIndex;
      searchIndex.mockRejectedValueOnce(accelerationRequired);
      render(toolbar(true, shared));
      await typeSearch('needle');
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'table:searchAcceleration.required'
      );
      const requirement = shared ? api.getShareSearchAdmission : api.getTableSearchAdmission;
      const guidance = shared ? 'requiredShare' : 'contactAdmin';
      expect(requirement).toHaveBeenCalledTimes(1);

      requirement.mockResolvedValue({ data: { applicable: true, required: true } });
      await userEvent.click(screen.getByRole('button', { name: continueLabel }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: continueLabel })).toBeEnabled()
      );
      expect(requirement).toHaveBeenCalledTimes(2);
      expect(searchIndex).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('textbox')).toHaveValue('needle');
      expect(screen.getByText(`table:searchAcceleration.${guidance}`)).toBeVisible();

      requirement.mockResolvedValue({ data: { applicable: true, required: false } });
      await userEvent.click(screen.getByRole('button', { name: continueLabel }));
      await waitFor(() => expect(searchIndex).toHaveBeenCalledTimes(2));
      expect(requirement).toHaveBeenCalledTimes(3);
      expect(searchIndex).toHaveBeenLastCalledWith(
        shared ? 'shr1' : 'tbl1',
        expect.objectContaining({ search: ['needle', '', true] })
      );
      expect(screen.queryByRole('alert')).toBeNull();
      expect(api.getTableSearchAccelerationStatus).not.toHaveBeenCalled();
      expect(api.getShareSearchAccelerationStatus).not.toHaveBeenCalled();
      if (shared) {
        expect(api.getTableSearchAdmission).not.toHaveBeenCalled();
        expect(api.getTablePermission).not.toHaveBeenCalled();
        expect(api.getSpaceById).not.toHaveBeenCalled();
      }
    }
  );

  it('lets a manager continue after another tab enables acceleration while the summary shows Off', async () => {
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    render(toolbar(true));
    await typeSearch('needle');
    const proceed = await screen.findByRole('button', { name: continueLabel });
    expect(screen.getByRole('button', { name: enableLabel })).toBeEnabled();
    expect(api.getTableSearchAccelerationStatus).toHaveBeenCalledTimes(1);
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(1);

    api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: true } });
    await userEvent.click(proceed);
    await waitFor(() => expect(proceed).toBeEnabled());
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(2);
    expect(api.getSearchIndex).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('needle');

    api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: false } });
    await userEvent.click(proceed);
    await waitFor(() => expect(api.getSearchIndex).toHaveBeenCalledTimes(2));
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(3);
    expect(api.getSearchIndex).toHaveBeenLastCalledWith(
      'tbl1',
      expect.objectContaining({ search: ['needle', '', true] })
    );
  });

  it('retains the term when a ready summary is followed by another denial', async () => {
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'enabled', serving: true },
    });
    render(toolbar(true));
    await typeSearch('needle');
    const proceed = await screen.findByRole('button', { name: continueLabel });
    api.getTableSearchAdmission.mockResolvedValue({ data: { applicable: true, required: true } });
    api.getTableSearchAccelerationStatus.mockResolvedValue({
      data: { intentState: 'failed', serving: false },
    });
    await userEvent.click(proceed);
    expect(await screen.findByText('table:searchAcceleration.failedDetail')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('table:searchAcceleration.required');
    expect(screen.getByRole('textbox')).toHaveValue('needle');
    expect(api.getSearchIndex).toHaveBeenCalledTimes(1);
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(2);
  });

  it('offers a retry after an admission check fails and ignores a late result after closing', async () => {
    grid.canUpdate = false;
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    render(toolbar(true));
    await typeSearch('needle');
    const proceed = await screen.findByRole('button', { name: continueLabel });
    api.getTableSearchAdmission.mockRejectedValueOnce(new HttpError('Unavailable', 503));
    await userEvent.click(proceed);
    const retry = await screen.findByRole('button', {
      name: 'table:searchAcceleration.retryStatus',
    });
    expect(screen.getByText('table:searchAcceleration.unavailable')).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('needle');
    const pending = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValueOnce(pending.promise);
    await userEvent.click(retry);
    expect(retry).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'actions.close' }));
    await act(async () => {
      pending.resolve({ data: { applicable: true, required: false } });
    });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(api.getSearchIndex).toHaveBeenCalledTimes(1);
    expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(3);
  });

  it('cannot resume an earlier search when a new term replaces it during the check', async () => {
    grid.canUpdate = false;
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    render(toolbar(true));
    await typeSearch('old');
    const pending = Promise.withResolvers<{ data: OpenApi.ITableSearchAdmissionVo }>();
    api.getTableSearchAdmission.mockReturnValueOnce(pending.promise);
    await userEvent.click(await screen.findByRole('button', { name: continueLabel }));
    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'new');
    await act(async () => {
      pending.resolve({ data: { applicable: true, required: false } });
    });
    await waitFor(() => expect(api.getSearchIndex).toHaveBeenCalledTimes(2));
    expect(api.getSearchIndex).toHaveBeenLastCalledWith(
      'tbl1',
      expect.objectContaining({ search: ['new', '', true] })
    );
    expect(screen.getByRole('textbox')).toHaveValue('new');
  });

  it('does not poll admission while a read-only member sees the blocked hint', async () => {
    grid.canUpdate = false;
    api.getSearchIndex.mockRejectedValueOnce(accelerationRequired);
    const { unmount } = render(toolbar(true));
    await typeSearch('needle');
    expect(await screen.findByRole('button', { name: continueLabel })).toBeVisible();
    vi.useFakeTimers();
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(api.getTableSearchAdmission).toHaveBeenCalledTimes(1);
      expect(api.getSearchIndex).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('ignores a denial for a previous input even if it arrives after the new search', async () => {
    const oldSearch = Promise.withResolvers<never>();
    api.getSearchIndex.mockReturnValueOnce(oldSearch.promise);
    render(toolbar(true));
    await typeSearch('old');
    await waitFor(() => expect(api.getSearchIndex).toHaveBeenCalledTimes(1));
    await userEvent.clear(screen.getByRole('textbox'));
    await userEvent.type(screen.getByRole('textbox'), 'new');
    await waitFor(() =>
      expect(api.getSearchIndex).toHaveBeenLastCalledWith(
        'tbl1',
        expect.objectContaining({ search: ['new', '', true] })
      )
    );
    await act(async () => {
      oldSearch.reject(accelerationRequired);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('new');
  });
});
